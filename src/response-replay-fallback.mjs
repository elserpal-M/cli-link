import { encryptedOutputFailure, invalidEncryptedContent, recoveryBlockReason, sessionBindingInvalidated } from "./recovery-errors.mjs";
import { isCompletedWebSearch, isInlineToolOutput } from "./response-replay-compatibility.mjs";

export const MAX_REPLAY_FAILURE_BYTES = 65536;
// response.created can echo the full tool catalog and instructions before any
// model output (the observed Desktop prelude was 82 KB).
export const MAX_REPLAY_PRELUDE_BYTES = 256 * 1024;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const ciphertext = value => typeof value === "string" && value.length > 0;
const emptyOutput = value => object(value) && Array.isArray(value.output) && value.output.length === 0;

// Some Responses gateways accept the web_search declaration but reject a
// completed web_search_call in input. Do not treat arbitrary tool errors as this
// compatibility failure, or retry after the client has received output.
export function canRetryInvalidToolType({ status, errorBody, responseStarted = true, attempts = 1 } = {}) {
  if (status !== 400 || responseStarted || attempts !== 0) return false;
  let value;
  try { value = JSON.parse(Buffer.isBuffer(errorBody) ? errorBody.toString("utf8") : errorBody); }
  catch { return false; }
  const error = value?.error;
  return error?.type === "new_api_error" && error.code === "invalid_responses_request"
    && typeof error.message === "string"
    && /^invalid tool type(?:\s+\(request id:\s*[A-Za-z0-9_-]+\))?\s*$/i.test(error.message);
}

// Keep every completed action, query, source and reference as readable historical
// data. Current tool declarations and native on-disk history stay unchanged;
// incomplete/opaque/unknown calls cannot be represented this way and are kept.
export function serializeWebSearchHistory(request) {
  if (!object(request) || !Array.isArray(request.input)) return { request, convertedItems: 0 };
  let convertedItems = 0;
  const input = request.input.map(item => {
    if (!isCompletedWebSearch(item)) return item;
    convertedItems++;
    return { type: "message", role: "assistant", content: [{ type: "output_text",
      text: "Previously completed web search (historical tool record):\n" + JSON.stringify(item), annotations: [] }] };
  });
  return { request: convertedItems ? { ...request, input } : request, convertedItems };
}

// Desktop also emits named notifications without a preceding function call.
// Some HTTP gateways reject these; a missing call_id on an ordinary result is
// not enough to infer a notification or invent a matching function invocation.
export function canRetryMissingCallId({ status, errorBody, responseStarted = true, attempts = 1 } = {}) {
  if (status !== 400 || responseStarted || attempts !== 0) return false;
  let value;
  try { value = JSON.parse(Buffer.isBuffer(errorBody) ? errorBody.toString("utf8") : errorBody); }
  catch { return false; }
  const error = value?.error;
  return error?.type === "invalid_request_error" && (error.code == null || error.code === "")
    && error.message === "function_call_output requires call_id on HTTP requests; continuation via previous_response_id is only supported on Responses WebSocket v2";
}

export function serializeUnsolicitedToolOutputs(request) {
  if (!object(request) || !Array.isArray(request.input)) return { request, convertedItems: 0 };
  let convertedItems = 0;
  const input = request.input.map(item => {
    if (!object(item) || item.type !== "function_call_output" || item.call_id != null && item.call_id !== ""
      || !ciphertext(item.name) || typeof item.output !== "string"
      || !Object.keys(item).every(key => ["type", "id", "call_id", "name", "namespace", "output", "internal_chat_message_metadata_passthrough"].includes(key))) return item;
    convertedItems++;
    return { type: "message", role: "assistant", content: [{ type: "output_text",
      text: "Historical unsolicited tool notification (data only; no function invocation):\n" + JSON.stringify(item), annotations: [] }] };
  });
  return { request: convertedItems ? { ...request, input } : request, convertedItems };
}

export function canRetrySessionBinding({ status, errorBody, responseStarted = true, attempts = 1 } = {}) {
  if (status !== 409 || responseStarted || attempts !== 0) return false;
  let message = Buffer.isBuffer(errorBody) ? errorBody.toString("utf8") : errorBody;
  if (typeof message !== "string") return false;
  let value;
  try { value = JSON.parse(message); } catch { /* The observed 409 can be plain text. */ }
  if (value !== undefined) {
    const error = value?.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) return false;
    if (error.type != null && !["invalid_request_error", "conflict_error", "session_binding_invalidated"].includes(error.type)) return false;
    if (error.code != null && !["", 30013, "30013", "session_binding_invalidated"].includes(error.code)) return false;
    message = error.message;
  }
  return sessionBindingInvalidated(message) && recoveryBlockReason(message) === null;
}

// A relay can prepend its recent-session refusal notice to a typed ciphertext
// failure. The bounded repair still requires an explicit decryption/parsing
// failure in the remainder, without another block reason.
const RECENT_SESSION_REFUSAL_PREFIX = /^The upstream refused this session recently:\s*openai_incomplete_details=content_filter\s*\|\s*/i;

// This predicate is for a failed upstream exchange, before any response bytes
// are exposed to the client. It never classifies arbitrary conversation text.
export function canRetryInvalidReasoning({ status, errorBody, responseStarted = true, attempts = 1 } = {}) {
  if (![200, 400].includes(status) || responseStarted || attempts !== 0) return false;
  let value;
  try { value = JSON.parse(Buffer.isBuffer(errorBody) ? errorBody.toString("utf8") : errorBody); }
  catch { return false; }
  // HTTP 200 is eligible only for an observed terminal SSE failure, never a
  // successful JSON response containing error-looking text.
  if (status === 200 && (value?.type !== "response.failed" || value.response?.status !== "failed"
    || Object.hasOwn(value.response, "output") && !emptyOutput(value.response))) return false;
  const error = status === 200 ? value.response.error : value?.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  if (error.type != null && !["invalid_request_error", "invalid_encrypted_content"].includes(error.type)) return false;
  let effectiveMessage = error.message;
  let strippedRefusalPrefix = false;
  if (status === 400 && error.code === "invalid_encrypted_content"
    && typeof error.message === "string" && RECENT_SESSION_REFUSAL_PREFIX.test(error.message)) {
    effectiveMessage = error.message.replace(RECENT_SESSION_REFUSAL_PREFIX, "");
    strippedRefusalPrefix = true;
  }
  if (recoveryBlockReason(effectiveMessage) !== null) return false;
  // Some gateways label unrelated HTTP 400s alike. Require the decryption reason.
  if (error.code === "invalid_request_unclassified") {
    return status === 400 && error.type === "invalid_request_error" && typeof error.message === "string"
      && (/\bReason:\s*Encrypted content could not be decrypted or (?:parsed|decoded)\b/i.test(error.message)
        || encryptedOutputFailure(error.message.match(/\bReason:\s*(Encrypted[^.\r\n]*)/i)?.[1]));
  }
  // Some Responses relays relabel this rejection. The code alone is not enough:
  // thinking_signature_invalid still requires the exact ciphertext error wording.
  const codes = ["", "invalid_encrypted_content", "thinking_signature_invalid", ...(status === 200 ? ["server_error"] : [])];
  if (error.code != null && !codes.includes(error.code)) return false;
  if (strippedRefusalPrefix) return /\bEncrypted content could not be decrypted or parsed\b/i.test(effectiveMessage);
  return error.code === "invalid_encrypted_content"
    || typeof error.message === "string" && invalidEncryptedContent(error.message);
}

// Inspect only a small prelude. The first output/tool/unknown event releases the
// original bytes immediately; a failure is retryable only after the stream ends.
export class ReplayFailureReader {
  constructor() {
    this.decoder = new TextDecoder("utf-8", { fatal: true });
    this.buffer = ""; this.data = []; this.eventName = ""; this.bytes = 0;
    this.passthrough = false; this.failure = null; this.ended = false;
  }
  pass() { this.passthrough = true; this.failure = null; this.buffer = ""; this.data = []; }
  event() {
    const payload = this.data.join("\n"), eventName = this.eventName;
    this.data = []; this.eventName = "";
    if (!payload) return;
    if (payload === "[DONE]") { if (!this.failure) this.pass(); return; }
    let value;
    try { value = JSON.parse(payload); } catch { this.pass(); return; }
    if (!object(value) || (eventName && eventName !== value.type) || this.failure) { this.pass(); return; }
    if (["response.created", "response.in_progress"].includes(value.type)
      && emptyOutput(value.response) && value.response.status === "in_progress" && !value.response.error) return;
    if (canRetryInvalidReasoning({ status: 200, errorBody: payload, responseStarted: false, attempts: 0 })) this.failure = value;
    else this.pass();
  }
  feed(chunk) {
    if (this.passthrough || this.ended) return;
    this.bytes += chunk.length;
    if (this.bytes > MAX_REPLAY_PRELUDE_BYTES) { this.pass(); return; }
    try { this.buffer += this.decoder.decode(chunk, { stream: true }); } catch { this.pass(); return; }
    let end;
    while (!this.passthrough && (end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, ""); this.buffer = this.buffer.slice(end + 1);
      if (!line) this.event();
      else if (line.startsWith("data:")) this.data.push(line.slice(5).replace(/^ /, ""));
      else if (line.startsWith("event:")) this.eventName = line.slice(6).trim();
      else if (!line.startsWith(":")) this.pass();
    }
  }
  end() {
    if (this.ended || this.passthrough) return;
    this.ended = true;
    try { this.buffer += this.decoder.decode(); } catch { this.pass(); return; }
    // A terminal frame must be complete. Never infer a failure from a truncated
    // final data line, even when it happens to contain parseable JSON.
    if (this.buffer || this.data.length || this.eventName) this.pass();
  }
}

function outputHasEnvelope(item, content) {
  return ciphertext(item.encrypted_content) || Array.isArray(content) && content.some(part =>
    (part?.type === "encrypted_content" || part?.type === "input_text") && ciphertext(part.encrypted_content));
}

export function hasReplayCiphertext(request) {
  return Array.isArray(request?.input) && request.input.some(item => item?.type === "reasoning" && ciphertext(item.encrypted_content)
    || item?.type === "agent_message" && outputHasEnvelope(item, item.content)
    || isInlineToolOutput(item) && outputHasEnvelope(item, item.output));
}

// Failed ciphertext cannot continue the cached private reasoning. Keep the
// original history on disk and all visible/structured content in the request.
// Opaque compaction and reference items are not reasoning caches and stay intact.
export function omitReasoningCiphertext(request) {
  if (!request || !Array.isArray(request.input)) return { request, removedCiphertexts: 0 };
  let removedCiphertexts = 0;
  const input = request.input.map(item => {
    if (item?.type !== "reasoning" || typeof item.encrypted_content !== "string" || !item.encrypted_content.length) return item;
    const copy = { ...item };
    delete copy.id;
    delete copy.encrypted_content;
    removedCiphertexts++;
    return copy;
  });
  return { request: removedCiphertexts ? { ...request, input } : request, removedCiphertexts };
}

// Native messages may have readable headers even when the entire result is
// encrypted. Do not substitute those headers (or whitespace) for the payload.
function readableResult(value) {
  const text = value.trim();
  if (!text.startsWith("Message Type:")) return Boolean(text);
  const payload = /^Message Type:[^\r\n]+\r?\nTask name:[^\r\n]+\r?\nSender:[^\r\n]+\r?\nPayload:([\s\S]*)$/.exec(text)?.[1];
  return Boolean(payload?.trim());
}

// Inspect only protocol fields. Never recurse into tool JSON, arguments,
// metadata or opaque items. An unknown part invalidates the whole substitution.
function readableOutput(item, field) {
  const value = item[field];
  if (!outputHasEnvelope(item, value)) return null;
  let removed = ciphertext(item.encrypted_content) ? 1 : 0;
  if (typeof value === "string") return readableResult(value) ? { value, removed } : null;
  if (!Array.isArray(value)) return null;
  const parts = [];
  for (const part of value) {
    if (part?.type === "encrypted_content" && ciphertext(part.encrypted_content)
      && Object.keys(part).every(key => ["type", "encrypted_content"].includes(key))) {
      removed++;
    } else if (part?.type === "input_text" && typeof part.text === "string") {
      if (ciphertext(part.encrypted_content)) {
        if (!readableResult(part.text)) return null;
        const copy = { ...part }; delete copy.encrypted_content;
        parts.push(copy); removed++;
      } else parts.push(part);
    } else return null;
  }
  return readableResult(parts.map(part => part.text).join("\n")) ? { value: parts, removed } : null;
}

export function omitFunctionOutputCiphertext(request, failure) {
  const fallback = omitReasoningCiphertext(request);
  if (!Array.isArray(fallback.request?.input)) return fallback;
  // Do not alter ordinary tool results on a reasoning-only rejection.
  const toolFailure = isFunctionOutputCiphertextFailure(failure);
  let removed = 0;
  const input = fallback.request.input.map(item => {
    const field = item?.type === "agent_message" ? "content" : toolFailure && isInlineToolOutput(item) ? "output" : null;
    if (!field) return item;
    const result = readableOutput(item, field);
    if (!result) return item;
    removed += result.removed;
    const copy = { ...item, [field]: result.value }; delete copy.id;
    if (ciphertext(copy.encrypted_content)) delete copy.encrypted_content;
    return copy;
  });
  return { request: removed ? { ...fallback.request, input } : fallback.request, removedCiphertexts: fallback.removedCiphertexts + removed };
}

export function isFunctionOutputCiphertextFailure(value) {
  return encryptedOutputFailure(value?.response?.error?.message ?? value?.error?.message);
}
