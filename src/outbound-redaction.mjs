import { createSecretRedactor } from "./output-redaction.mjs";
import { decodeReplayJson, stripReplayItemIds } from "./response-replay-compatibility.mjs";

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function isRedactableEndpoint(pathname, protocol) {
  if (protocol === "responses") return pathname === "/responses" || pathname === "/responses/compact";
  if (protocol === "chat-completions") return /^\/(?:v1\/)?chat\/completions$/.test(pathname);
  if (protocol === "messages") return /^\/(?:v1\/)?messages(?:\/count_tokens)?$/.test(pathname);
  if (protocol === "gemini") return /^\/(?:v1(?:beta|alpha)?\/)?models\/[^/]+:(?:generateContent|streamGenerateContent|countTokens)$/.test(pathname);
  return false;
}

function mapArray(items, transform) {
  let changed = false;
  let redactions = 0;
  const out = items.map(item => {
    const res = transform(item);
    if (res.changed) changed = true;
    redactions += res.redactions;
    return res.value;
  });
  return { value: changed ? out : items, changed, redactions };
}

export function createOutboundRedactor({ hmacKey, maxTextBytes = 32 * 1024 * 1024 } = {}) {
  const redactor = createSecretRedactor({ deterministic: true, hmacKey, maxTextBytes });

  const cleanText = text => {
    const res = redactor.redactText(text);
    return { value: res.value, changed: res.redactions > 0, redactions: res.redactions };
  };

  const cleanTextOrJson = text => {
    const res = redactor.redactTextOrJson(text);
    return { value: res.value, changed: res.redactions > 0, redactions: res.redactions };
  };

  const cleanStructured = value => {
    const res = redactor.redactValue(value);
    return { value: res.value, changed: res.redactions > 0, redactions: res.redactions };
  };

  function redactTextParts(parts, clean = cleanText) {
    return mapArray(parts, part => {
      if (!isObject(part) || typeof part.text !== "string") return { value: part, changed: false, redactions: 0 };
      const res = clean(part.text);
      return res.changed ? { value: { ...part, text: res.value }, changed: true, redactions: res.redactions }
        : { value: part, changed: false, redactions: 0 };
    });
  }

  function redactResponsesItem(item) {
    if (!isObject(item)) return { value: item, changed: false, redactions: 0 };
    const type = item.type ?? (item.role ? "message" : undefined);
    // Never touch reasoning ciphertext or opaque signatures.
    if (type === "reasoning") return { value: item, changed: false, redactions: 0 };
    if (type === "message") {
      if (typeof item.content === "string") {
        const res = cleanText(item.content);
        return res.changed ? { value: { ...item, content: res.value }, changed: true, redactions: res.redactions }
          : { value: item, changed: false, redactions: 0 };
      }
      if (Array.isArray(item.content)) {
        const res = redactTextParts(item.content);
        return res.changed ? { value: { ...item, content: res.value }, changed: true, redactions: res.redactions }
          : { value: item, changed: false, redactions: 0 };
      }
      return { value: item, changed: false, redactions: 0 };
    }
    if (type === "function_call_output" || type === "custom_tool_call_output") {
      if (typeof item.output === "string") {
        const res = cleanTextOrJson(item.output);
        return res.changed ? { value: { ...item, output: res.value }, changed: true, redactions: res.redactions }
          : { value: item, changed: false, redactions: 0 };
      }
      if (Array.isArray(item.output)) {
        const res = redactTextParts(item.output, cleanTextOrJson);
        return res.changed ? { value: { ...item, output: res.value }, changed: true, redactions: res.redactions }
          : { value: item, changed: false, redactions: 0 };
      }
      return { value: item, changed: false, redactions: 0 };
    }
    if (type === "function_call" && typeof item.arguments === "string") {
      const res = cleanTextOrJson(item.arguments);
      return res.changed ? { value: { ...item, arguments: res.value }, changed: true, redactions: res.redactions }
        : { value: item, changed: false, redactions: 0 };
    }
    if (type === "custom_tool_call" && typeof item.input === "string") {
      const res = cleanTextOrJson(item.input);
      return res.changed ? { value: { ...item, input: res.value }, changed: true, redactions: res.redactions }
        : { value: item, changed: false, redactions: 0 };
    }
    return { value: item, changed: false, redactions: 0 };
  }

  function redactResponses(request) {
    let changed = false, redactions = 0;
    let next = request;
    const ensureClone = () => { if (next === request) next = { ...request }; };
    if (typeof request.instructions === "string") {
      const res = cleanText(request.instructions);
      if (res.changed) { ensureClone(); next.instructions = res.value; changed = true; redactions += res.redactions; }
    }
    if (typeof request.input === "string") {
      const res = cleanText(request.input);
      if (res.changed) { ensureClone(); next.input = res.value; changed = true; redactions += res.redactions; }
    } else if (Array.isArray(request.input)) {
      const res = mapArray(request.input, redactResponsesItem);
      if (res.changed) { ensureClone(); next.input = res.value; changed = true; redactions += res.redactions; }
    }
    return { request: next, changed, redactions };
  }

  function redactChatCompletions(request) {
    if (!Array.isArray(request.messages)) return { request, changed: false, redactions: 0 };
    const res = mapArray(request.messages, message => {
      if (!isObject(message)) return { value: message, changed: false, redactions: 0 };
      let changed = false, redactions = 0, next = message;
      const ensureClone = () => { if (next === message) next = { ...message }; };
      if (typeof message.content === "string") {
        const r = message.role === "tool" ? cleanTextOrJson(message.content) : cleanText(message.content);
        if (r.changed) { ensureClone(); next.content = r.value; changed = true; redactions += r.redactions; }
      } else if (Array.isArray(message.content)) {
        const r = redactTextParts(message.content, message.role === "tool" ? cleanTextOrJson : cleanText);
        if (r.changed) { ensureClone(); next.content = r.value; changed = true; redactions += r.redactions; }
      }
      if (Array.isArray(message.tool_calls)) {
        const r = mapArray(message.tool_calls, call => {
          if (!isObject(call) || !isObject(call.function) || typeof call.function.arguments !== "string") {
            return { value: call, changed: false, redactions: 0 };
          }
          const argRes = cleanTextOrJson(call.function.arguments);
          return argRes.changed
            ? { value: { ...call, function: { ...call.function, arguments: argRes.value } }, changed: true, redactions: argRes.redactions }
            : { value: call, changed: false, redactions: 0 };
        });
        if (r.changed) { ensureClone(); next.tool_calls = r.value; changed = true; redactions += r.redactions; }
      }
      return { value: next, changed, redactions };
    });
    return res.changed
      ? { request: { ...request, messages: res.value }, changed: true, redactions: res.redactions }
      : { request, changed: false, redactions: 0 };
  }

  function redactAnthropicBlock(block) {
    if (!isObject(block)) return { value: block, changed: false, redactions: 0 };
    if (block.type === "thinking" || block.type === "redacted_thinking") return { value: block, changed: false, redactions: 0 };
    if (block.type === "text" && typeof block.text === "string") {
      const r = cleanText(block.text);
      return r.changed ? { value: { ...block, text: r.value }, changed: true, redactions: r.redactions }
        : { value: block, changed: false, redactions: 0 };
    }
    if (block.type === "tool_result") {
      if (typeof block.content === "string") {
        const r = cleanTextOrJson(block.content);
        return r.changed ? { value: { ...block, content: r.value }, changed: true, redactions: r.redactions }
          : { value: block, changed: false, redactions: 0 };
      }
      if (Array.isArray(block.content)) {
        const r = redactTextParts(block.content, cleanTextOrJson);
        return r.changed ? { value: { ...block, content: r.value }, changed: true, redactions: r.redactions }
          : { value: block, changed: false, redactions: 0 };
      }
      return { value: block, changed: false, redactions: 0 };
    }
    if (block.type === "tool_use" && isObject(block.input)) {
      const r = cleanStructured(block.input);
      return r.changed ? { value: { ...block, input: r.value }, changed: true, redactions: r.redactions }
        : { value: block, changed: false, redactions: 0 };
    }
    return { value: block, changed: false, redactions: 0 };
  }

  function redactMessages(request) {
    let changed = false, redactions = 0, next = request;
    const ensureClone = () => { if (next === request) next = { ...request }; };
    if (typeof request.system === "string") {
      const r = cleanText(request.system);
      if (r.changed) { ensureClone(); next.system = r.value; changed = true; redactions += r.redactions; }
    } else if (Array.isArray(request.system)) {
      const r = redactTextParts(request.system);
      if (r.changed) { ensureClone(); next.system = r.value; changed = true; redactions += r.redactions; }
    }
    if (Array.isArray(request.messages)) {
      const r = mapArray(request.messages, message => {
        if (!isObject(message)) return { value: message, changed: false, redactions: 0 };
        if (typeof message.content === "string") {
          const c = cleanText(message.content);
          return c.changed ? { value: { ...message, content: c.value }, changed: true, redactions: c.redactions }
            : { value: message, changed: false, redactions: 0 };
        }
        if (Array.isArray(message.content)) {
          const c = mapArray(message.content, redactAnthropicBlock);
          return c.changed ? { value: { ...message, content: c.value }, changed: true, redactions: c.redactions }
            : { value: message, changed: false, redactions: 0 };
        }
        return { value: message, changed: false, redactions: 0 };
      });
      if (r.changed) { ensureClone(); next.messages = r.value; changed = true; redactions += r.redactions; }
    }
    return { request: next, changed, redactions };
  }

  function redactGeminiPart(part) {
    if (!isObject(part) || part.thought === true) return { value: part, changed: false, redactions: 0 };
    let changed = false, redactions = 0, next = part;
    const ensureClone = () => { if (next === part) next = { ...part }; };
    if (typeof part.text === "string") {
      const r = cleanText(part.text);
      if (r.changed) { ensureClone(); next.text = r.value; changed = true; redactions += r.redactions; }
    }
    if (isObject(part.functionCall) && isObject(part.functionCall.args)) {
      const r = cleanStructured(part.functionCall.args);
      if (r.changed) { ensureClone(); next.functionCall = { ...part.functionCall, args: r.value }; changed = true; redactions += r.redactions; }
    }
    if (isObject(part.functionResponse) && isObject(part.functionResponse.response)) {
      const r = cleanStructured(part.functionResponse.response);
      if (r.changed) { ensureClone(); next.functionResponse = { ...part.functionResponse, response: r.value }; changed = true; redactions += r.redactions; }
    }
    return { value: next, changed, redactions };
  }

  function redactGemini(request) {
    let changed = false, redactions = 0, next = request;
    const ensureClone = () => { if (next === request) next = { ...request }; };
    if (isObject(request.systemInstruction) && Array.isArray(request.systemInstruction.parts)) {
      const r = mapArray(request.systemInstruction.parts, redactGeminiPart);
      if (r.changed) { ensureClone(); next.systemInstruction = { ...request.systemInstruction, parts: r.value }; changed = true; redactions += r.redactions; }
    }
    if (Array.isArray(request.contents)) {
      const r = mapArray(request.contents, content => {
        if (!isObject(content) || !Array.isArray(content.parts)) return { value: content, changed: false, redactions: 0 };
        const p = mapArray(content.parts, redactGeminiPart);
        return p.changed ? { value: { ...content, parts: p.value }, changed: true, redactions: p.redactions }
          : { value: content, changed: false, redactions: 0 };
      });
      if (r.changed) { ensureClone(); next.contents = r.value; changed = true; redactions += r.redactions; }
    }
    return { request: next, changed, redactions };
  }

  return {
    redactRequest(request, protocol) {
      if (!isObject(request)) {
        const error = new Error("Outbound redaction requires a JSON object request body.");
        error.code = "outbound_redaction_failed";
        throw error;
      }
      if (protocol === "responses") return redactResponses(request);
      if (protocol === "chat-completions") return redactChatCompletions(request);
      if (protocol === "messages") return redactMessages(request);
      if (protocol === "gemini") return redactGemini(request);
      return { request, changed: false, redactions: 0 };
    },
  };
}

export async function readOutboundRequest(request, { maxBytes, protocol, stripReplay = false, redactor }) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      const error = new Error("The outbound request exceeds the supported body size.");
      error.code = redactor ? "outbound_redaction_too_large" : "replay_request_too_large";
      request.resume();
      throw error;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const { value, skipped } = decodeReplayJson(raw, request.headers["content-encoding"], maxBytes);
  if (skipped) {
    if (redactor) {
      const error = new Error("Outbound redaction could not decode the request body.");
      error.code = "outbound_redaction_failed";
      throw error;
    }
    return { body: raw, changed: false, removedIds: 0, skipped };
  }
  let current = value;
  let changed = false;
  let removedIds = 0;
  if (stripReplay) {
    const stripped = stripReplayItemIds(current);
    current = stripped.request;
    removedIds = stripped.removedIds;
    if (removedIds > 0) changed = true;
  }
  let outboundRedactions = 0;
  if (redactor) {
    try {
      const redacted = redactor.redactRequest(current, protocol);
      current = redacted.request;
      outboundRedactions = redacted.redactions;
      if (redacted.changed) changed = true;
    } catch (error) {
      const wrapped = new Error("Outbound credential redaction failed.");
      wrapped.code = "outbound_redaction_failed";
      throw wrapped;
    }
  }
  return {
    body: changed ? Buffer.from(JSON.stringify(current)) : raw,
    changed,
    ...(stripReplay ? { removedIds, request: current } : {}),
    ...(redactor ? { outboundRedactionApplied: true, outboundRedactions } : {}),
  };
}
