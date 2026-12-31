// Adapted from the user's Any Router capture tool v4. Only allowlisted metadata
// leaves this observer; request/output text and reasoning deltas are never retained.
import { policyReason, policyRejection, safePolicyReason } from "./recovery-errors.mjs";
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "ultracode"]);
export const MAX_CAPTURE_BODY = 32 * 1024 * 1024;
export const safeCaptureId = value => typeof value === "string" && /^[\w.:/@+-]{1,160}$/.test(value) ? value : undefined;
const effort = value => typeof value === "string" && EFFORTS.has(value) ? value : value == null ? undefined : "[unrecognized]";
const number = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const fields = (value, names, accept) => Object.fromEntries(names.flatMap(name => {
  const found = accept(value?.[name]);
  return found === undefined ? [] : [[name, found]];
}));
const bool = value => typeof value === "boolean" ? value : undefined;
const eventName = value => value === "[DONE]" ? value : safeCaptureId(value);
const MESSAGE_EVENTS = new Set(["response.output_item.added", "response.output_text.delta", "response.output_item.done"]);
const MAX_MESSAGE_EVENTS = 32;
const eventPosition = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const responseState = value => ["completed", "failed", "incomplete", "in_progress", "queued", "cancelled"].includes(value) ? value : undefined;
const transportError = value => ["client_disconnected", "upstream_interrupted", "upstream_timeout",
  "upstream_connection_failed", "window_closed"].includes(value) ? value : undefined;
// 中转连不上上游时的归类和卡住的步骤，只认固定取值，不留原始错误文字。
const transportReason = value => ["refused", "dns_failed", "unreachable", "timeout", "reset", "tls_failed", "unknown"].includes(value) ? value : undefined;
const transportPhase = value => ["connect", "tls", "awaiting_response", "response"].includes(value) ? value : undefined;
// 中转自己回给客户端的状态码；上游真实回的只记在 http_status。
const relayStatus = value => value === 502 || value === 504 ? value : undefined;
// 能原样给前端看的 Node 错误码。其他码可能带实现细节，一律不记。
const TRANSPORT_NODE_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "EAI_NODATA", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "EHOSTDOWN", "EADDRNOTAVAIL",
  "EPROTO", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_PACKET_LENGTH_TOO_LONG", "ERR_TLS_CERT_ALTNAME_INVALID", "ERR_TLS_HANDSHAKE_TIMEOUT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"]);
export const transportNodeCode = value => typeof value === "string" && TRANSPORT_NODE_CODES.has(value) ? value : undefined;
const snapshot = value => ({ ...fields(value, ["event"], eventName), ...fields(value, ["model"], safeCaptureId),
  ...fields(value, ["event_index", "elapsed_ms"], number), ...fields(value, ["effort"], effort) });
const usage = value => fields(value, ["input_tokens", "output_tokens", "total_tokens", "reasoning_tokens", "cached_input_tokens", "cache_creation_input_tokens"], number);
const CHAT_STOP_REASONS = new Set(["stop", "length", "tool_calls", "content_filter", "function_call"]);
const STOP_REASONS = new Set([...CHAT_STOP_REASONS, "end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded",
  "STOP", "MAX_TOKENS", "SAFETY", "RECITATION", "LANGUAGE", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "MALFORMED_FUNCTION_CALL",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_OTHER", "NO_IMAGE", "IMAGE_RECITATION", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS"]);
const stopReason = value => STOP_REASONS.has(value) ? value : undefined;
const stoppedState = value => ["length", "max_tokens", "model_context_window_exceeded", "MAX_TOKENS"].includes(value) ? "incomplete"
  : ["stop", "tool_calls", "function_call", "end_turn", "stop_sequence", "tool_use", "pause_turn", "STOP"].includes(value) ? "completed" : STOP_REASONS.has(value) ? "failed" : undefined;
const POLICY_CODES = new Set(["cyber_policy", "misalignment_policy", "content_filter", "safety_policy", "policy_violation"]);
function capturePolicy(value, result) {
  const reason = policyReason(value);
  if (reason) result.policy_reason = reason;
  const error = value?.error;
  // Inspect the error envelope only, never generated text. Keep the category,
  // not the provider's message, credentials or a guessed detailed reason.
  const code = policyRejection(value) || (error && typeof error === "object"
    ? policyRejection(error.code) || policyRejection(error.type)
      || policyRejection(null, typeof error.message === "string" && error.message.length <= 65536 ? error.message : "") : null);
  if (code) result.policy_code = code;
}

const HISTORY_COUNTS = ["user_inputs", "assistant_groups", "tool_calls", "tool_results", "tool_definitions"];
const HISTORY_FLAGS = ["instructions_present", "server_context", "compacted"];
const RESPONSE_CALLS = new Set(["function_call", "custom_tool_call", "local_shell_call", "computer_call", "web_search_call",
  "file_search_call", "tool_search_call", "code_interpreter_call", "image_generation_call", "mcp_call"]);
const RESPONSE_RESULTS = new Set(["function_call_output", "custom_tool_call_output", "local_shell_call_output", "computer_call_output"]);
const hasText = value => typeof value === "string" ? Boolean(value.trim())
  : Array.isArray(value) && value.some(part => typeof part?.text === "string" && Boolean(part.text.trim()));
const ownInput = (value, protocol) => typeof value === "string" ? Boolean(value.trim()) : Array.isArray(value) && value.some(part => {
  if (!part || part.type === "tool_result" || part.functionResponse || part.functionCall) return false;
  if (typeof part.text === "string") return Boolean(part.text.trim());
  return protocol === "gemini" ? Boolean(part.inlineData || part.fileData)
    : ["image", "image_url", "input_image", "input_audio", "input_file", "document", "audio"].includes(part.type);
});
function projectHistory(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const result = { ...fields(value, HISTORY_COUNTS, eventPosition), ...fields(value, HISTORY_FLAGS, bool) };
  return Object.keys(result).length ? result : undefined;
}
// Counts describe this request's visible history, not a provider's accumulated
// calls or a quality verdict. In Responses, adjacent model items form one group;
// parallel tool results do not become user inputs. Never retain text or IDs.
function requestHistory(value, protocol) {
  if (!["responses", "messages", "chat-completions", "gemini"].includes(protocol)) return undefined;
  const raw = protocol === "responses" ? value?.input : protocol === "gemini" ? value?.contents : value?.messages;
  const items = protocol === "responses" && typeof raw === "string" ? [{ role: "user", content: raw }] : raw;
  if (!Array.isArray(items)) return undefined;
  const history = { user_inputs: 0, assistant_groups: 0, tool_calls: 0, tool_results: 0, tool_definitions: 0,
    instructions_present: hasText(protocol === "gemini" ? value.systemInstruction?.parts
      : protocol === "responses" ? value.instructions : value.system),
    server_context: protocol === "responses" ? Boolean(value.previous_response_id || value.conversation)
      : protocol === "gemini" && Boolean(value.cachedContent), compacted: false };
  for (const tool of Array.isArray(value.tools) ? value.tools : [])
    history.tool_definitions += protocol === "gemini" && Array.isArray(tool?.functionDeclarations) ? tool.functionDeclarations.length : 1;
  if (protocol === "chat-completions" && Array.isArray(value.functions)) history.tool_definitions += value.functions.length;
  let modelGroup = false;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const role = item.role ?? (protocol === "gemini" ? "user" : undefined);
    if (role === "system" || role === "developer") {
      history.instructions_present ||= hasText(item.content);
      continue;
    }
    if (protocol === "responses") {
      if (item.type === "additional_tools" && Array.isArray(item.tools)) history.tool_definitions += item.tools.length;
      if (item.type === "item_reference") history.server_context = true;
      if (item.type === "compaction") history.compacted = true;
      if (RESPONSE_CALLS.has(item.type)) history.tool_calls++;
      if (RESPONSE_RESULTS.has(item.type)) history.tool_results++;
      const model = role === "assistant" || RESPONSE_CALLS.has(item.type)
        || ["reasoning", "mcp_list_tools", "mcp_approval_request"].includes(item.type);
      if (model) { if (!modelGroup) history.assistant_groups++; modelGroup = true; }
      else if (role === "user" || RESPONSE_RESULTS.has(item.type)) modelGroup = false;
    } else {
      if (role === "assistant" || protocol === "gemini" && role === "model") history.assistant_groups++;
      const parts = protocol === "gemini" ? item.parts : item.content;
      for (const part of Array.isArray(parts) ? parts : []) {
        if (protocol === "gemini" ? part?.functionCall : ["tool_use", "server_tool_use"].includes(part?.type)) history.tool_calls++;
        if (protocol === "gemini" ? part?.functionResponse : part?.type === "tool_result" || /_tool_result$/.test(part?.type ?? "")) history.tool_results++;
      }
      if (protocol === "chat-completions") {
        if (Array.isArray(item.tool_calls)) history.tool_calls += item.tool_calls.length;
        if (item.function_call) history.tool_calls++;
        if (role === "tool" || role === "function") history.tool_results++;
      }
    }
    if (role === "user" && ownInput(protocol === "gemini" ? item.parts : item.content, protocol)) history.user_inputs++;
  }
  return history;
}

export function projectRequestMetadata(value) {
  const history = projectHistory(value?.history);
  return { ...fields(value, ["model"], safeCaptureId), ...fields(value, ["reasoning_effort"], effort),
    ...(history ? { history } : {}),
    ...(value?.reasoning?.effort != null ? { reasoning: { effort: effort(value.reasoning.effort) } } : {}),
    ...fields(value, ["thinking_mode"], item => ["enabled", "disabled", "adaptive", "dynamic"].includes(item) ? item : undefined),
    ...fields(value, ["thinking_budget_tokens"], number),
    ...fields(value, ["json", "stream", "authorization_present", "metadata_truncated", "metadata_unavailable", "replay_session_rebound", "outbound_redaction_applied"], bool),
    ...fields(value, ["body_bytes", "max_output_tokens", "max_completion_tokens", "input_items", "message_count", "replay_item_ids_removed", "replay_ciphertexts_removed", "replay_web_search_items_converted", "replay_notifications_converted", "replay_fallback_attempts", "outbound_redactions"], number),
    ...fields(value, ["replay_compatibility_skipped"], item => ["unsupported_encoding", "body_not_decoded", "body_not_json"].includes(item) ? item : undefined) };
}
export function projectResponseMetadata(value) {
  const messageEvents = Array.isArray(value?.response_message_events) ? value.response_message_events : [];
  return {
    ...fields(value, ["http_status", "first_byte_ms", "elapsed_ms", "reasoning_delta_events", "unparsed_events"], number),
    ...fields(value, ["request_id", "response_model"], safeCaptureId),
    ...fields(value, ["terminal_event", "response_final_event"], eventName),
    ...fields(value, ["response_state"], responseState),
    ...fields(value, ["stop_reason"], stopReason),
    ...fields(value, ["policy_reason"], item => safePolicyReason(item) ?? undefined),
    ...fields(value, ["policy_code"], item => POLICY_CODES.has(item) ? item : undefined),
    ...fields(value, ["transport_error"], transportError),
    ...fields(value, ["relay_status"], relayStatus),
    ...fields(value, ["transport_reason"], transportReason),
    ...fields(value, ["transport_phase"], transportPhase),
    ...fields(value, ["transport_node_code"], transportNodeCode),
    ...fields(value, ["response_first_reasoning_effort", "response_final_reasoning_effort", "response_latest_reasoning_effort"], effort),
    ...fields(value, ["response_terminal_received", "response_text_repaired", "response_reasoning_effort_changed", "response_effort_conflict",
      "metadata_truncated", "metadata_unavailable", "stream_done", "upstream_error", "effort_sequence_truncated"], bool),
    ...(value?.usage ? { usage: usage(value.usage) } : {}),
    ...(messageEvents.length ? { response_message_events: messageEvents.slice(0, MAX_MESSAGE_EVENTS)
      .filter(row => MESSAGE_EVENTS.has(row?.event) && eventPosition(row.event_index) !== undefined)
      .map(row => ({ event: row.event, ...fields(row, ["event_index", "output_index", "last_event_index"], eventPosition) })) } : {}),
    ...(value?.message_events_truncated === true || messageEvents.length > MAX_MESSAGE_EVENTS ? { message_events_truncated: true } : {}),
    ...(Array.isArray(value?.response_effort_sequence)
      ? { response_effort_sequence: value.response_effort_sequence.slice(0, 64).map(snapshot) } : {}),
  };
}
export function requestMetadata(body, authorizationPresent = false, protocol = "responses", modelHint) {
  let value;
  try { value = JSON.parse(body.toString("utf8")); }
  catch { return { body_bytes: body.length, json: false, authorization_present: authorizationPresent }; }
  if (protocol === "gemini") {
    const config = value?.generationConfig, thinking = config?.thinkingConfig;
    return projectRequestMetadata({ json: true, body_bytes: body.length, authorization_present: authorizationPresent, model: modelHint,
      history: requestHistory(value, protocol),
      message_count: Array.isArray(value?.contents) ? value.contents.length : undefined, max_output_tokens: config?.maxOutputTokens,
      reasoning_effort: typeof thinking?.thinkingLevel === "string" ? thinking.thinkingLevel.toLowerCase() : undefined,
      thinking_mode: thinking?.thinkingBudget === -1 ? "dynamic" : undefined, thinking_budget_tokens: thinking?.thinkingBudget });
  }
  return projectRequestMetadata({ ...value, history: requestHistory(value, protocol), ...(protocol === "messages" ? { reasoning_effort: value?.output_config?.effort,
    max_output_tokens: value?.max_tokens, thinking_mode: value?.thinking?.type, thinking_budget_tokens: value?.thinking?.budget_tokens } : {}),
    json: true, body_bytes: body.length, authorization_present: authorizationPresent,
    input_items: Array.isArray(value?.input) ? value.input.length : typeof value?.input === "string" ? 1 : undefined,
    message_count: Array.isArray(value?.messages) ? value.messages.length : undefined });
}

export class CaptureResponseReader {
  constructor(contentType, result, elapsed = () => 0, protocol = "responses", recordMessageEvents = false) {
    this.protocol = protocol;
    this.sse = /text\/event-stream/i.test(contentType || "");
    this.recordMessageEvents = recordMessageEvents && this.sse && protocol === "responses";
    this.result = result;
    this.elapsed = elapsed;
    this.decoder = new TextDecoder();
    this.buffer = "";
    this.data = [];
    this.eventName = "";
    this.eventIndex = 0;
    this.eventBytes = 0;
    this.bytes = 0;
    result.response_terminal_received = false;
    result.response_reasoning_effort_changed = false;
  }
  accept(value, eventName) {
    if (this.protocol === "messages") return this.acceptMessages(value, eventName);
    if (this.protocol === "gemini") return this.acceptGemini(value);
    const response = value?.response && typeof value.response === "object" ? value.response : value;
    if (!response || typeof response !== "object") return;
    const result = this.result;
    capturePolicy(response, result);
    if (response !== value && value.error) capturePolicy(value, result);
    const model = safeCaptureId(response.model);
    if (model) result.response_model = model;
    const event = this.sse ? safeCaptureId(value.type) || safeCaptureId(eventName) || "sse" : "json";
    const nested = effort(response.reasoning?.effort), flat = effort(response.reasoning_effort);
    const item = { event, event_index: ++this.eventIndex, elapsed_ms: this.elapsed(), model, effort: nested ?? flat };
    if (this.recordMessageEvents && MESSAGE_EVENTS.has(event)) this.observeMessageEvent(event, value);
    this.lastSnapshot = item;
    if (Array.isArray(response.choices)) this.chatStream = true;
    if (this.protocol === "chat-completions" && Array.isArray(response.choices)) {
      this.choices ??= new Map();
      for (const choice of response.choices) {
        const index = choice?.index;
        if (!Number.isSafeInteger(index) || index < 0 || index >= 64) continue;
        this.choices.set(index, CHAT_STOP_REASONS.has(choice.finish_reason) ? choice.finish_reason : this.choices.get(index) ?? null);
      }
    }
    const terminal = !this.sse || /^response\.(completed|failed|incomplete)$/.test(event);
    if (item.effort || terminal) {
      const sequence = result.response_effort_sequence ??= [];
      if (sequence.length < 64) sequence.push(item);
      else result.effort_sequence_truncated = true;
      if (nested && flat && nested !== flat) result.response_effort_conflict = true;
      if (item.effort) {
        result.response_first_reasoning_effort ??= item.effort;
        if (this.lastEffort && this.lastEffort !== item.effort) result.response_reasoning_effort_changed = true;
        this.lastEffort = item.effort;
        result.response_latest_reasoning_effort = item.effort;
      }
    }
    if (terminal) this.terminal(item);
    if (responseState(response.status)) result.response_state = response.status;
    if (/^response\.(completed|failed|incomplete)$/.test(event)) {
      result.terminal_event = event;
      result.response_state = responseState(response.status) || event.slice("response.".length);
    }
    const u = response.usage;
    if (u && typeof u === "object") result.usage = { ...result.usage, ...usage({
      input_tokens: u.input_tokens ?? u.prompt_tokens, output_tokens: u.output_tokens ?? u.completion_tokens,
      total_tokens: u.total_tokens, reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens,
      cached_input_tokens: u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens,
    }) };
    if (response.error || value.error) {
      result.upstream_error = true;
      if (this.protocol === "chat-completions") {
        result.response_state = "failed"; result.terminal_event = this.sse ? "error" : "json";
        this.terminal({ ...item, event: result.terminal_event });
      }
    }
    if (typeof value.type === "string" && /^response\.reasoning.*\.delta$/.test(value.type))
      result.reasoning_delta_events = (result.reasoning_delta_events || 0) + 1;
  }
  observeMessageEvent(event, value) {
    const delta = event === "response.output_text.delta";
    if (!delta && (value.item?.type !== "message" || value.item.role !== "assistant")) return;
    const result = this.result;
    if (result.message_events_truncated) return;
    const events = result.response_message_events ??= [];
    const outputIndex = eventPosition(value.output_index), last = events.at(-1);
    // A run of text fragments for the same output needs only its first and last positions.
    if (delta && outputIndex !== undefined && last?.event === event && last.output_index === outputIndex
      && (last.last_event_index ?? last.event_index) === this.eventIndex - 1) {
      last.last_event_index = this.eventIndex;
    } else if (events.length < MAX_MESSAGE_EVENTS) {
      events.push({ event, event_index: this.eventIndex, output_index: outputIndex });
    } else {
      result.message_events_truncated = true;
    }
  }
  acceptMessages(value, eventName) {
    if (!value || typeof value !== "object") return;
    const event = this.sse ? value.type ?? eventName : "message", message = event === "message_start" ? value.message : value;
    const result = this.result, model = safeCaptureId(message?.model);
    capturePolicy(value, result);
    if (model) result.response_model = model;
    if (message?.usage) result.usage = { ...result.usage, ...usage({ input_tokens: message.usage.input_tokens,
      output_tokens: message.usage.output_tokens, cached_input_tokens: message.usage.cache_read_input_tokens,
      cache_creation_input_tokens: message.usage.cache_creation_input_tokens }) };
    const reason = stopReason(value.delta?.stop_reason ?? message?.stop_reason);
    if (reason) { result.stop_reason = reason; result.response_state = stoppedState(reason); }
    if (value.delta?.type === "thinking_delta") result.reasoning_delta_events = (result.reasoning_delta_events || 0) + 1;
    if (event === "error" || value.error) { result.upstream_error = true; result.response_state = "failed"; }
    if (event === "message_stop" || event === "error" || !this.sse && (value.type === "message" || value.error)) {
      result.terminal_event = this.sse ? event === "error" ? "error" : "message_stop" : "json";
      this.terminal({ event: result.terminal_event });
    }
  }
  acceptGemini(value) {
    if (Array.isArray(value)) { for (const chunk of value) this.acceptGemini(chunk); return; }
    if (!value || typeof value !== "object") return;
    const result = this.result, model = safeCaptureId(value.modelVersion);
    capturePolicy(value, result);
    if (model) result.response_model = model;
    result.request_id ??= safeCaptureId(value.responseId);
    const u = value.usageMetadata;
    if (u && typeof u === "object") result.usage = { ...result.usage, ...usage({ input_tokens: u.promptTokenCount,
      output_tokens: u.candidatesTokenCount, total_tokens: u.totalTokenCount, reasoning_tokens: u.thoughtsTokenCount,
      cached_input_tokens: u.cachedContentTokenCount }) };
    if (value.error) { result.upstream_error = true; result.response_state = "failed"; result.terminal_event = "error"; this.terminal({ event: "error" }); }
    const blocked = value.promptFeedback?.blockReason;
    if (["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_SAFETY", "OTHER"].includes(blocked)) {
      result.stop_reason = blocked; result.response_state = "failed"; result.upstream_error = true;
      result.terminal_event = "prompt_blocked"; this.terminal({ event: "prompt_blocked" });
    }
    this.candidates ??= new Map();
    for (const candidate of Array.isArray(value.candidates) ? value.candidates : []) {
      const index = candidate.index ?? 0;
      if (!Number.isSafeInteger(index) || index < 0 || index >= 64) continue;
      this.candidates.set(index, stopReason(candidate.finishReason) ?? this.candidates.get(index) ?? null);
    }
  }
  terminal(item) {
    this.result.response_terminal_received = true;
    this.result.response_final_event = item.event;
    this.result.response_final_reasoning_effort = item.effort;
  }
  event() {
    const payload = this.data.join("\n"), eventName = this.eventName;
    this.data = []; this.eventName = ""; this.eventBytes = 0;
    if (payload === "[DONE]") {
      this.result.stream_done = true;
      if (this.chatStream && !this.result.response_terminal_received && this.lastSnapshot)
        this.terminal({ ...this.lastSnapshot, event: "[DONE]" });
      return;
    }
    if (!payload) return;
    try { this.accept(JSON.parse(payload), eventName); }
    catch { this.result.unparsed_events = (this.result.unparsed_events || 0) + 1; }
  }
  feed(chunk) {
    if (this.oversized) return;
    this.bytes += chunk.length;
    if (this.bytes > MAX_CAPTURE_BODY) return this.truncate();
    this.buffer += this.decoder.decode(chunk, { stream: true });
    if (this.sse) {
      let end;
      while ((end = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, end).replace(/\r$/, "");
        this.buffer = this.buffer.slice(end + 1);
        if (!line) this.event();
        else if (line.startsWith("data:")) {
          const data = line.slice(5).replace(/^ /, "");
          this.data.push(data); this.eventBytes += data.length;
        } else if (line.startsWith("event:")) this.eventName = line.slice(6).trim();
        if (this.eventBytes > MAX_CAPTURE_BODY) return this.truncate();
      }
    }
  }
  truncate() {
    this.oversized = true; this.result.metadata_truncated = true;
    this.buffer = ""; this.data = [];
  }
  end() {
    if (this.ended || this.oversized) return;
    this.ended = true;
    this.buffer += this.decoder.decode();
    if (this.sse) {
      if (this.buffer.startsWith("data:")) this.data.push(this.buffer.slice(5).replace(/^ /, "").replace(/\r$/, ""));
      this.event();
    } else {
      try { this.accept(JSON.parse(this.buffer)); }
      catch { this.result.metadata_unavailable = true; }
    }
    const finishes = this.protocol === "gemini" ? this.candidates
      : this.protocol === "chat-completions" && this.result.response_terminal_received ? this.choices : null;
    if (!this.result.upstream_error && finishes?.size && [...finishes.values()].every(Boolean)) {
      const reasons = [...finishes.values()];
      const reason = reasons.find(value => stoppedState(value) === "failed") ?? reasons.find(value => stoppedState(value) === "incomplete") ?? reasons[0];
      this.result.stop_reason = reason; this.result.response_state = stoppedState(reason);
      if (this.protocol === "gemini") {
        this.result.terminal_event = "generate_content_finished"; this.terminal({ event: "generate_content_finished" });
      } else this.result.terminal_event = this.result.response_final_event;
    }
    this.buffer = ""; this.data = [];
  }
}
