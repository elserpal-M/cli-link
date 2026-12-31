import * as zlib from "node:zlib";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = value => typeof value === "string" && value.length > 0;

export function isCompletedWebSearch(item) {
  if (!object(item) || item.type !== "web_search_call" || item.status !== "completed" || !object(item.action)) return false;
  const action = item.action;
  switch (action.type) {
    case "search": return text(action.query) || Array.isArray(action.queries) && action.queries.length > 0 && action.queries.every(text);
    case "open_page": return text(action.url);
    case "find_in_page": return text(action.url) && text(action.pattern);
    default: return false;
  }
}

// Named, unsolicited function results need no call_id. Never mistake a storage
// ID alone for a tool association, even during an encrypted-output repair.
export function isInlineToolOutput(item) {
  return object(item) && Object.hasOwn(item, "output") && (
    item.type === "function_call_output" && (text(item.call_id) || text(item.name))
    || item.type === "custom_tool_call_output" && text(item.call_id));
}

// An inline item carries its own content. Reference-only items still need their
// identity, and call_id links a tool result to its call rather than to storage.
function inlineItem(item) {
  if (!object(item) || !text(item.id)) return false;
  switch (item.type ?? (item.role ? "message" : undefined)) {
    case "message": return text(item.role) && (text(item.content) || Array.isArray(item.content) && item.content.length > 0);
    case "reasoning": return text(item.encrypted_content);
    case "web_search_call": return isCompletedWebSearch(item);
    case "function_call": return text(item.call_id) && text(item.name) && typeof item.arguments === "string";
    case "custom_tool_call": return text(item.call_id) && text(item.name) && typeof item.input === "string";
    case "function_call_output":
    case "custom_tool_call_output": return isInlineToolOutput(item);
    default: return false;
  }
}

export function stripReplayItemIds(request) {
  if (!object(request) || !Array.isArray(request.input)) return { request, removedIds: 0 };
  let removedIds = 0;
  const input = request.input.map(item => {
    if (!inlineItem(item)) return item;
    const copy = { ...item };
    delete copy.id;
    removedIds++;
    return copy;
  });
  return { request: removedIds ? { ...request, input } : request, removedIds };
}

export function decodeReplayText(raw, encoding, maxBytes) {
  let decoded = raw;
  const codec = String(encoding ?? "identity").trim().toLowerCase();
  if (codec && codec !== "identity") {
    const decode = ({ __proto__: null, gzip: zlib.gunzipSync, deflate: zlib.inflateSync,
      br: zlib.brotliDecompressSync, zstd: zlib.zstdDecompressSync })[codec];
    if (!decode) return { skipped: "unsupported_encoding" };
    try { decoded = decode(raw, { maxOutputLength: maxBytes }); }
    catch { return { skipped: "body_not_decoded" }; }
  }
  if (decoded.length > maxBytes) return { skipped: "body_not_decoded" };
  return { text: decoded.toString("utf8") };
}

export function decodeReplayJson(raw, encoding, maxBytes) {
  const { text, skipped } = decodeReplayText(raw, encoding, maxBytes);
  if (skipped) return { skipped };
  let value;
  try { value = JSON.parse(text); }
  catch { return { skipped: "body_not_json" }; }
  return { value };
}

// Parsed content stays in memory only while an unexposed compatibility retry is
// possible. Logs and snapshots contain only allowlisted metadata projections.
export function prepareReplayRequest(raw, encoding, maxBytes) {
  const unchanged = { body: raw, changed: false, removedIds: 0 };
  const { value, skipped } = decodeReplayJson(raw, encoding, maxBytes);
  if (skipped) return { ...unchanged, skipped };
  const { request, removedIds } = stripReplayItemIds(value);
  return removedIds ? { body: Buffer.from(JSON.stringify(request)), changed: true, removedIds, request } : { ...unchanged, request };
}

export async function readReplayRequest(request, maxBytes) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBytes) {
      const error = new Error("The compatibility request exceeds the supported body size.");
      error.code = "replay_request_too_large";
      request.resume();
      throw error;
    }
    chunks.push(chunk);
  }
  return prepareReplayRequest(Buffer.concat(chunks), request.headers["content-encoding"], maxBytes);
}
