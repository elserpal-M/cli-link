// The verified AnyRouter Neon entries require a JSON upstream response. Keep the
// native CLI and its runner: only this exact host/model/protocol pair is adapted.
import { decodeReplayJson } from "./response-replay-compatibility.mjs";
import { policyRejection } from "./recovery-errors.mjs";

export function neonTransport(agentType, channel, model = channel?.model) {
  const protocol = agentType === "claude" ? "messages" : agentType === "antigravity" ? "gemini" : null;
  const expected = protocol === "messages" ? "gemini-4-neon-cc-format" : "gemini-4-neon";
  return protocol && channel?.host === "anyrouter.top" && channel.protocol === protocol && model === expected
    ? { protocol, model: expected } : null;
}

export function neonClaudeSettings(adapter) {
  if (adapter?.protocol !== "messages") return null;
  const env = { ANTHROPIC_MODEL: adapter.model, CLAUDE_CODE_SUBAGENT_MODEL: adapter.model,
    ENABLE_TOOL_SEARCH: "false", CLAUDE_CODE_DISABLE_ARTIFACT: "1", API_TIMEOUT_MS: "330000" };
  for (const role of ["OPUS", "SONNET", "FABLE", "HAIKU"]) env[`ANTHROPIC_DEFAULT_${role}_MODEL`] = adapter.model;
  return { model: adapter.model, env };
}

export function neonModelCatalog(adapter) {
  return { models: [{ name: `models/${adapter.model}`, displayName: adapter.model, inputTokenLimit: 1048576,
    outputTokenLimit: 8192, thinking: true, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }],
    data: [{ id: adapter.model, object: "model" }] };
}

export async function prepareNeonRequest(req, suffix, adapter, maxBytes) {
  const chunks = []; let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) { req.resume(); throw Object.assign(new Error("Native request is too large."), { code: "replay_request_too_large" }); }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const decoded = decodeReplayJson(raw, req.headers["content-encoding"], maxBytes);
  const request = decoded.value;
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Invalid Neon request.");
  let stream = false, pathname = suffix.pathname, search = suffix.search;
  if (adapter.protocol === "messages") {
    if (!/^\/(?:v1\/)?messages(?:\/count_tokens)?$/.test(pathname)) throw new Error("Unsupported Neon request.");
    if (request.model !== adapter.model) return { body: raw, changed: false };
    if (pathname.endsWith("/messages")) { stream = request.stream === true; request.stream = false; }
  } else {
    const match = /^\/(?:v1(?:beta|alpha)?\/)?models\/([^/]+):(generateContent|streamGenerateContent|countTokens)$/.exec(pathname);
    if (!match) throw new Error("Unsupported Neon request.");
    if (match[1] !== adapter.model) return { body: raw, changed: false };
    stream = match[2] === "streamGenerateContent";
    if (stream) {
      pathname = pathname.replace(/:streamGenerateContent$/, ":generateContent");
      const query = new URLSearchParams(search); query.delete("alt");
      search = query.size ? "?" + query : "";
    }
  }
  return { body: Buffer.from(JSON.stringify(request)), changed: true, nonstream: { ...adapter, stream, pathname, search } };
}

export function* claudeMessageEvents(message) {
  if (message?.type !== "message" || !Array.isArray(message.content) || !message.stop_reason)
    throw new Error("Incomplete upstream message.");
  const { content, stop_reason, stop_sequence, usage, ...start } = message;
  yield ["message_start", { type: "message_start", message: { ...start, content: [], stop_reason: null,
    stop_sequence: null, usage: { ...usage, output_tokens: 0 } } }];
  for (const [index, block] of content.entries()) {
    const initial = { ...block };
    if (block.type === "text") initial.text = "";
    else if (block.type === "tool_use") initial.input = {};
    else if (block.type === "thinking") { initial.thinking = ""; initial.signature = ""; }
    yield ["content_block_start", { type: "content_block_start", index, content_block: initial }];
    const delta = block.type === "text" ? { type: "text_delta", text: block.text }
      : block.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) }
        : block.type === "thinking" ? { type: "thinking_delta", thinking: block.thinking } : null;
    if (delta) yield ["content_block_delta", { type: "content_block_delta", index, delta }];
    if (block.type === "thinking" && block.signature)
      yield ["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } }];
    yield ["content_block_stop", { type: "content_block_stop", index }];
  }
  yield ["message_delta", { type: "message_delta", delta: { stop_reason, stop_sequence: stop_sequence ?? null }, usage }];
  yield ["message_stop", { type: "message_stop" }];
}

// Never retry here. A ping is already a response; a failure remains a failure,
// with no fake message_stop or successful empty generation.
export function startNeonStream(res, adapter, { heartbeatMs = 5000 } = {}) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
  const ping = () => { if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(": waiting for upstream\n\n"); };
  ping();
  const timer = setInterval(ping, heartbeatMs); timer.unref?.();
  const close = () => clearInterval(timer);
  res.once("close", close);
  const event = (type, value) => { if (!res.destroyed && !res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`); };
  const error = (status, code, message) => {
    close();
    // The heartbeat has already committed HTTP 200. Native clients may expose
    // only the error message, so retain the upstream status and refusal code in
    // that text as well as the protocol fields used by the existing guard.
    const detail = `HTTP ${status} (${code}): ${message}`;
    const type = ({ 401: "authentication_error", 403: "permission_error", 429: "rate_limit_error", 529: "overloaded_error" })[status] ?? "api_error";
    const value = adapter.protocol === "messages"
      ? { type: "error", error: { type, code, message: detail } }
      : { error: { code: status, status: code, message: detail } };
    event("error", value); res.end();
  };
  return { close, error, end(value, status) {
    close();
    if (status < 200 || status >= 300 || value?.error) {
      const reason = value?.error;
      const code = policyRejection(reason?.code, JSON.stringify(value)) ?? reason?.type ?? reason?.status ?? reason?.code ?? "upstream_error";
      error(status >= 400 ? status : 502, code,
        typeof reason?.message === "string" ? reason.message : "Upstream generation failed.");
      return;
    }
    try {
      if (adapter.protocol === "messages") {
        // Validate and serialize all blocks before publishing any tool call.
        const events = [...claudeMessageEvents(value)];
        for (const [type, data] of events) event(type, data);
      } else {
        if (value?.promptFeedback?.blockReason) {
          res.write(`data: ${JSON.stringify(value)}\n\n`); res.end(); return;
        }
        if (!Array.isArray(value?.candidates) || !value.candidates.length
          || value.candidates.some(candidate => !candidate.finishReason)) throw new Error("Incomplete upstream generation.");
        res.write(`data: ${JSON.stringify(value)}\n\n`);
      }
      res.end();
    } catch { error(502, "invalid_upstream_response", "The upstream response was incomplete; no tool call was forwarded."); }
  } };
}
