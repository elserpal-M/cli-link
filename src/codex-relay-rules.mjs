import { failureHttpStatuses, policyRejection, recoveryBlockReason } from "./recovery-errors.mjs";

const MAX_RULES = 32;
const MAX_PATTERN = 256;
const MAX_FIELD = 2048;
const fields = new Set(["error.message", "error.code", "status"]);

const defaults = [
  {
    id: "session_turn_limit",
    category: "turn_limit",
    code: /^session_(?:turn|call)s?_limit(?:_reached|_exceeded)?$/i,
    messages: [
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:当前|本|该|此)?(?:单)?(?:会话|对话)\s*(?:(?:累计调用|调用次数|助手轮数|轮数|轮次)\s*)?已(?:经)?(?:达到?|超过?)\s*[1-9]\d*\s*(?:轮|次)(?:调用)?\s*的?上限(?=[，。！：；,.!:;]|$)/iu,
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:(?:this|the|current) )?session (?:turn|call) limit (?:has been )?(?:reached|exceeded)(?=[.!:,;]|$)/i,
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:(?:this|the|current) )?session (?:has )?(?:reached|exceeded) (?:its |the )?(?:limit of [1-9]\d* (?:turns|calls)|[1-9]\d*[- ](?:turns?|calls?) limit)(?=[.!:,;]|$)/i,
    ],
  },
  {
    id: "unsupported_compact",
    category: "compact_unsupported",
    code: /^(?:unsupported_(?:context_)?compact(?:ion)?|(?:context_)?compact(?:ion)?_(?:un|not_)supported)$/i,
    messages: [
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:(?:本|该|当前)(?:站点?|模型|渠道|服务|接口|会话))?(?:(?:暂时?)?不支持\s*(?:上下文压缩|compact)|上下文压缩\s*(?:暂时?)?不支持)(?=[，。！：；,.!:;]|$)/iu,
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?unsupported (?:context )?compact(?:ion)?(?=[.!:,;]|$)/i,
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:context )?compact(?:ion)? (?:is )?(?:unsupported|not supported)(?=[.!:,;]|$)/i,
      /^(?:(?:GPT|Codex|Claude|Gemini)\s+)?(?:(?:this|the) (?:site|model|provider|endpoint|server|channel) )?(?:does not|doesn't) support (?:context )?compact(?:ion)?(?=[.!:,;]|$)/i,
    ],
  },
];

// A transient error wins even when an upstream response quotes another error.
const rateLimit = /(?:^|[^a-z0-9])429\b(?!\s*(?:次|轮|turns?|calls?))|rate[ _-]?limit|too[ _-]many[ _-]requests|限流|请求过于频繁/i;
const transport = /timed?[ _-]?out|ECONN(?:RESET|REFUSED|ABORTED)|EAI_(?:AGAIN|FAIL|NODATA)|ENOTFOUND|EPIPE|E(?:HOST|NET)(?:UNREACH|DOWN)|connection[ _-]reset|network[ _-]error|channel_diagnostics_transport_error|upstream_(?:connection_failed|interrupted)|stream disconnected before completion|超时|连接重置/i;
const badRequestPrefix = /^(?:HTTP(?:\/\d(?:\.\d)?)?|unexpected status) 400(?: Bad Request)?:\s*/i;
const statusFields = ["status", "status_code", "statusCode", "httpStatusCode", "http_status_code", "http_status", "relay_status"];
const checkedFields = [...statusFields, "transport_error", "policy_code", "policy_reason", "type", "code", "node_code", "message"];

function veto(text, field) {
  // A non-vetoing wrapper (notably HTTP 400) must not hide a later failure.
  const statuses = [...failureHttpStatuses(statusFields.includes(field) ? "status " + text : text)];
  if (/^[1-5]\d{2}$/.test(text)) statuses.push(Number(text));
  if (statuses.includes(429) || rateLimit.test(text)) return "rate_limit";
  if (statuses.includes(408) || statuses.includes(504) || transport.test(text) || field === "transport_error" || field === "node_code")
    return "transport";
  if (statuses.some(status => status >= 500) || /\b(?:bad gateway|service unavailable)\b/i.test(text)) return "upstream";
  if (statuses.includes(402) || /^(?:quota|usageLimitExceeded|sessionBudgetExceeded)$/i.test(text)) return "quota";
  if (statuses.some(status => [401, 403, 407].includes(status)) || field === "policy_code" || field === "policy_reason") return "access";
  const reason = recoveryBlockReason(text);
  if (reason === "quota_exhausted") return "quota";
  if (reason || policyRejection(text) || /authentication_error|invalid_token|无效的令牌|鉴权失败|权限不足/i.test(text)) return "access";
  return null;
}

function errorFields(input, allowWrapper = true) {
  if (typeof input === "string") {
    if (input.length > 65536) return { reason: "too_long" };
    const text = input.trim();
    if (text.startsWith("{") || text.startsWith("[")) {
      try { input = JSON.parse(text); } catch { return { reason: "invalid_error" }; }
    } else input = { message: text };
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return { reason: "invalid_error" };
  const error = input.error ?? input;
  if (typeof error !== "object" || Array.isArray(error)) return { reason: "invalid_error" };
  // A wrapper can veto a quoted cause, but only the selected typed fields
  // can trigger a handoff. Never search the transcript, URL, or diagnostics.
  for (const layer of error === input ? [input] : [input, error]) {
    for (const field of checkedFields) {
      const value = layer[field];
      if (value == null) continue;
      if (typeof value !== "string" && (field === "message" || !Number.isSafeInteger(value))) return { reason: "invalid_error" };
      const text = String(value);
      if (text.length > MAX_FIELD) return { reason: "too_long" };
      const reason = text.trim() && veto(text.trim(), field);
      if (reason) return { reason };
    }
  }
  const values = { "error.message": error.message?.trim(), "error.code": String(error.code ?? input.code ?? "").trim(),
    status: String(input.status ?? error.status ?? "").trim() };
  // Native error.message may be a bare JSON body or a complete HTTP 400
  // wrapper. Only unwrap once, after checking the outer failure for vetoes.
  const message = values["error.message"] ?? "";
  if (allowWrapper && message.startsWith("{") && message.endsWith("}")) {
    const nested = errorFields(message, false);
    if (!nested.values) return nested;
    return { values: { ...nested.values, status: values.status } };
  }
  if (allowWrapper && badRequestPrefix.test(message)) {
    const body = message.replace(badRequestPrefix, "");
    if (body.startsWith("{")) {
      const end = body.lastIndexOf("}");
      if (end < 0 || !/^(?:,\s*url:\s*https?:\/\/\S+)?$/i.test(body.slice(end + 1))) return { reason: "invalid_error" };
      const nested = errorFields(body.slice(0, end + 1), false);
      if (!nested.values) return nested;
      // A wrapped body carries a message and code, never replaces the HTTP status.
      return { values: { ...nested.values, status: values.status || "400" } };
    }
  }
  return { values };
}

// Deliberately small regex dialect. After native Unicode syntax validation,
// mask escapes and classes so literal brackets/quantifiers can't hide a group.
// No references, assertions with subexpressions, or repeated groups. Bound the
// remaining backtracking choices, including adjacent variable-width atoms.
function safePattern(source) {
  if (/\\(?:[1-9]|k<)/u.test(source)) return false;
  const shape = source.replace(/\\(?:[pP]\{[^}]+\}|u\{[\da-fA-F]+\}|[\s\S])/gu, "_")
    .replace(/\[[^\]]*\]/gu, "_").replaceAll("(?:", "(");
  if (shape.includes("(?") || /\)[*+?{]/u.test(shape)) return false;
  let unbounded = 0, choices = 1;
  for (const [token, min, max] of shape.matchAll(/\{(\d+)(?:,(\d*))?\}|[+*?|]/gu)) {
    if (Number(min) > 128 || Number(max) > 128) return false;
    if (token === "+" || token === "*" || max === "") unbounded++;
    else if (min === undefined) choices *= 2;
    else if (max !== undefined) choices *= Number(max) - Number(min) + 1;
  }
  return unbounded <= 1 && choices <= 32;
}

function compileRule(rule, ids) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)
    || Object.keys(rule).some(key => !["id", "field", "pattern", "flags"].includes(key))) return "invalid_rule";
  const { id, field = "error.message", pattern, flags = "i" } = rule;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(id) || ids.has(id)
    || !fields.has(field) || typeof pattern !== "string") return "invalid_rule";
  if (pattern.length > MAX_PATTERN) return "regex_too_long";
  if (!pattern.trim()) return "invalid_rule";
  if (!["", "i", "u", "iu", "ui"].includes(flags)) return "invalid_flags";
  try {
    const regex = new RegExp(pattern, flags.includes("i") ? "iu" : "u");
    if (!safePattern(pattern)) return "unsafe_regex";
    if (regex.test("")) return "empty_match";
    ids.add(id);
    return { id, field, regex };
  } catch { return "invalid_regex"; }
}

/** Custom rules: { id, field?: 'error.message' | 'error.code' | 'status', pattern, flags? }.
 * Unicode matching is always on; omit flags for case-insensitive matching or use
 * "u" for case-sensitive matching. Use at most one unbounded atom and no repeated
 * groups. Diagnostics contain only a zero-based rule index and stable reason code. */
export function previewCodexRelayError(input, customRules = []) {
  const diagnostics = [], compiled = [];
  const ids = new Set(defaults.map(rule => rule.id));
  if (!Array.isArray(customRules)) diagnostics.push({ index: null, code: "invalid_rules" });
  else {
    if (customRules.length > MAX_RULES) diagnostics.push({ index: MAX_RULES, code: "too_many_rules" });
    for (let index = 0; index < Math.min(customRules.length, MAX_RULES); index++) {
      const rule = compileRule(customRules[index], ids);
      if (typeof rule === "string") diagnostics.push({ index, code: rule });
      else compiled.push(rule);
    }
  }

  const { values, reason } = errorFields(input);
  const no = { shouldRelay: false, ruleId: null, category: null, matchedBy: null, diagnostics, reason: reason ?? "no_match" };
  if (!values) return no;
  const match = (ruleId, category, matchedBy) => ({ shouldRelay: true, ruleId, category, matchedBy, diagnostics, reason: "matched" });
  // Strip only the native bad-request prefix after checking the full envelope.
  // A quoted sentence or arbitrary JSON embedded in a log is not a new error.
  const message = (values["error.message"] ?? "").replace(badRequestPrefix, "");
  for (const { id, category, code, messages } of defaults) {
    if (code.test(values["error.code"] ?? "")) return match(id, category, "error.code");
    if (messages.some(regex => regex.test(message))) return match(id, category, "error.message");
  }
  for (const { id, field, regex } of compiled) {
    if (values[field] && regex.test(values[field])) return match(id, "custom", field);
  }
  return no;
}

export function evaluateCodexRelayError(input, customRules) {
  const { reason, ...result } = previewCodexRelayError(input, customRules);
  return result;
}

// Native terminal alerts also recognize an explicit context-window code. This
// does not add another automatic handoff trigger or match generic context text.
const contextRule = { id: "context_limit", field: "error.code",
  pattern: "^(contextWindowExceeded|context_window_exceeded|context_length_exceeded|context_limit)$" };
export function classifyCodexLimit(error, ...envelopes) {
  // A serialized envelope must retain its native type and status vetoes too.
  if (typeof error === "string" && error.length <= 65536 && error.trimStart().startsWith("{")) {
    try { error = JSON.parse(error); } catch { return null; }
  }
  let contextExceeded = false;
  for (const layer of [...envelopes, error, error?.error]) {
    if (!layer || typeof layer !== "object") continue;
    // An outer HTTP status or native transport failure can only veto a match.
    const info = layer.codex_error_info ?? layer.codexErrorInfo;
    const kind = typeof info === "string" ? info : Object.keys(info ?? {})[0];
    if (["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "rateLimitExceeded", "serverOverloaded",
      "internalServerError", "cyberPolicy", "misalignmentPolicyViolation"].includes(kind)) return null;
    if (kind === "contextWindowExceeded") contextExceeded = true;
    if (typeof info === "object" && info?.[kind] && errorFields(info[kind]).reason) return null;
    if (errorFields({ ...layer, error: undefined }).reason) return null;
  }
  const match = previewCodexRelayError(error, [contextRule]);
  if (match.shouldRelay) return { ruleId: match.ruleId, category: match.ruleId === contextRule.id ? "context_limit"
    : match.category === "compact_unsupported" ? "compaction_unsupported" : match.category };
  return contextExceeded && match.reason === "no_match" ? { ruleId: contextRule.id, category: "context_limit" } : null;
}

export function nextCodexRelayTitle(title, { maxBytes = 160 } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("Invalid relay title byte limit.");
  const text = typeof title === "string" ? title.trim() : "";
  const prefix = /^续\s*(\d{1,32})\s*[·•・]\s*/u.exec(text);
  const number = prefix ? BigInt(prefix[1]) + 1n : 1n;
  const base = text.slice(prefix?.[0].length ?? 0) || "未命名";
  let result = "", bytes = 0;
  for (const character of `续${String(number).padStart(2, "0")} · ${base}`.toWellFormed()) {
    bytes += Buffer.byteLength(character);
    if (bytes > maxBytes) break;
    result += character;
  }
  return result.trimEnd();
}

// Count completed model responses, not user echoes, turn IDs, or partial output.
// Accept a JSONL string or an iterable of parsed records / individual JSON lines.
export function countCodexRelayTurns(entries) {
  if (typeof entries === "string") entries = entries.split("\n");
  if (typeof entries?.[Symbol.iterator] !== "function") return 0;
  const seen = new Set();
  let sessionId;
  for (let entry of entries) {
    if (typeof entry === "string") {
      try { entry = JSON.parse(entry); } catch { continue; }
    }
    if (!entry || typeof entry !== "object") continue;
    const payload = entry.payload ?? entry;
    if (entry.type === "session_meta") {
      if (sessionId && payload.id !== sessionId) break;
      sessionId = payload.id;
      continue;
    }
    const threadId = payload.thread_id ?? entry.thread_id;
    if (sessionId && threadId && sessionId !== threadId) continue;
    const type = entry.type === "event_msg" || entry.type === "response_item" ? payload.type : entry.type;
    const assistant = type === "message" && payload.role === "assistant" || type === "agent_message";
    if (!assistant && !["task_complete", "response.completed", "response_completed"].includes(type)) continue;
    const status = payload.status ?? entry.status;
    if (payload.phase === "commentary" || payload.error || entry.error || status && status !== "completed") continue;
    const id = payload.response_id ?? entry.response_id;
    if (typeof id === "string" && id.trim()) seen.add(id.trim());
  }
  return seen.size;
}
