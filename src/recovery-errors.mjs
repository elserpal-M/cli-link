// User supplied rules are literal, case-insensitive substrings of failed-turn metadata.
// Only a rule number/classification leaves the classifier; never retain the provider error.
export function normalizeRetryableErrors(value) {
  if (!Array.isArray(value) || value.length > 20 || value.some(item => typeof item !== "string"
    || !item.trim() || item.length > 300 || /[\x00-\x1f\x7f]/.test(item)))
    throw Object.assign(new Error("Invalid retryable error rules."), { code: "invalid_recovery_rules" });
  return [...new Map(value.map(item => [item.trim().toLowerCase(), item.trim()])).values()];
}

export function* failureHttpStatuses(message) {
  if (typeof message !== "string") return;
  for (const match of message.matchAll(/\b(?:HTTP(?:\/\d(?:\.\d)?)?\s*[:=]?\s*|(?:unexpected\s+)?status(?:\s+code)?\s*[:=]?\s*)([1-5]\d{2})\b|\b(429)\s*(?:[:(-]\s*)?too many requests\b|\b(402)\s*(?:[:(-]\s*)?payment required\b/ig))
    yield Number(match[1] ?? match[2] ?? match[3]);
}

export function failureHttpStatus(message) {
  return failureHttpStatuses(message).next().value ?? null;
}
export const incompleteStream = message => typeof message === "string"
  && (/\bstream\s+disconnected\s+before\s+completion:\s*(?:stream\s+closed\s+before\s+response\.completed|Transport\s+error:\s*network\s+error:\s*error\s+decoding\s+response\s+body|error\s+sending\s+request\s+for\s+url)\b/i.test(message)
    || upstreamResponseTimeout(message));
export const upstreamRequestFailed = message => typeof message === "string"
  && message.trim().toLowerCase() === "stream disconnected before completion: upstream request failed";
const errorText = message => typeof message === "string" ? message.replace(/\\[rn]/g, " ") : "";
const jsonEscape = /\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})/g, hiddenJsonEscape = /\\(?:[bfnrt]|u[\dA-Fa-f]{4})/;
// JSON's own decoder reads each legal escape once, so wrapped metadata is read as its actual text.
const jsonText = message => message.replace(jsonEscape, escape => JSON.parse(`"${escape}"`));
// This complete failed-response timeout uses the existing connection category.
// A generic generation interruption or timeout still needs its own evidence/rule.
const upstreamResponseTimeout = message => {
  const text = jsonText(message);
  const match = text.match(/\bstream\s+disconnected\s+before\s+completion:\s*Generation\s+did\s+not\s+complete:\s*waiting\s+for\s+the\s+upstream\s+response\s+timed\s+out(?:\.|$)/i);
  return !hiddenJsonEscape.test(text) && Boolean(match) && customRetryRule(text, [match[0]]) !== null;
};
// A smaller file or another identical request does not lower an image count.
export const imageCountLimit = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  return !hiddenJsonEscape.test(text) && /\btoo_many_images\b|\bexceeded\s+maximum\s+number\s+of\s+images\s*\(\d+\)\s+allowed\s+in\s+(?:the\s+)?request\b/i.test(text);
};
// The same disconnect prefix followed by the standalone word "overloaded", unless that decoded text has
// an HTTP status or quota/authentication/policy wording. A letter or space still escaped after one
// decode means nested encoding this cannot read reliably, so it stays unknown. Callers keep structured classes first.
export const overloadedStream = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  return !hiddenJsonEscape.test(text) && /\bstream\s+disconnected\s+before\s+completion:[\s\S]*?\boverloaded\b/i.test(text)
    && !failureHttpStatus(text) && customRetryRule(text, ["overloaded"]) !== null;
};
// This account-capacity response explicitly asks for a retry. A generic account
// or usage limit still needs its existing classification and never matches here.
export const accountConcurrencyLimit = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  const match = text.match(/\bconcurrency\s+limit\s+exceeded\s+for\s+(?:account|user),\s*please\s+retry\s+later\b/i);
  return !hiddenJsonEscape.test(text) && Boolean(match) && customRetryRule(text, [match[0]]) !== null;
};
// This specific SSE inactivity timeout uses the same saved retry policy as 429s.
export const sseIdleTimeout = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  const match = text.match(/\bstream\s+disconnected\s+before\s+completion:\s*idle\s+timeout\s+waiting\s+for\s+SSE\b/i);
  return !hiddenJsonEscape.test(text) && Boolean(match) && customRetryRule(text, [match[0]]) !== null;
};
// Azure Responses can return this no_capacity error inside an already-open stream.
// Match its complete peak-load explanation, not generic usage or request-size limits.
export const peakLoadCapacityLimit = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  const match = text.match(/\bthe\s+system\s+is\s+currently\s+experiencing\s+high\s+demand\s+and\s+cannot\s+process\s+your\s+request\.\s+your\s+request\s+exceeds\s+the\s+maximum\s+usage\s+size\s+allowed\s+during\s+peak\s+load\./i);
  return !hiddenJsonEscape.test(text) && Boolean(match) && customRetryRule(text, [match[0]]) !== null;
};
// This complete service error explicitly requests a retry; generic unavailability does not.
export const serviceTemporarilyUnavailable = message => {
  const text = typeof message === "string" ? jsonText(message) : "";
  const match = text.match(/\bservice\s+temporarily\s+unavailable,\s*please\s+retry\s+later\b/i)
    ?? text.trim().match(/^stream disconnected before completion:\s*站点出错了，请稍后重试；多次出现请联系管理员。[（(]请求ID[：:]\s*[a-z0-9_-]{1,128}[）)]$/i);
  return !hiddenJsonEscape.test(text) && Boolean(match) && customRetryRule(text, [match[0]]) !== null;
};
export const azureResourceMismatch = message =>
  /The requested item was created under a different Azure OpenAI resource\.\s*Use the same resource that created the item to access it\./i.test(errorText(message));
// AgentRouter's hub returns this HTTP 400 when the pooled account behind a chat's reasoning ciphertext is gone.
// A relay comparison on 2026-11-01 confirmed this error category.
const hubAccountUnavailable = /\bupstream\s+account\s+bound\s+to\s+this\s+conversation\s+is\s+unavailable;\s*start\s+a\s+new\s+conversation\s+without\s+previous\s+encrypted\s+reasoning\s+items\b/i;
// A channel switch can also mix ciphertext from several pooled upstream accounts.
const hubMultipleAccounts = /\bhistorical\s+encrypted\s+reasoning\s+belongs\s+to\s+multiple\s+upstream\s+accounts;\s*start\s+a\s+new\s+conversation\s+without\s+previous\s+encrypted\s+reasoning\s+items\b/i;
// These are session failures, not ordinary disconnects. Match known Responses
// item labels, not arbitrary encrypted files or generic decoder errors.
export const encryptedOutputFailure = message => /\bencrypted (?:function|(?:custom )?tool)(?: call)? output content could not be decrypted or (?:decoded|parsed)\b/i
  .test(errorText(message).replace(/[\s_]+/g, " "));
export const invalidEncryptedContent = message => {
  const text = errorText(message);
  return /\binvalid_encrypted_content\b|\bThe encrypted content for item\s+\S+\s+could not be\s+verified\b|\bEncrypted\s+(?:reasoning\s+)?content\s+could\s+not\s+be\s+decrypted\s+or\s+(?:parsed|decoded)\b/i.test(text)
    || encryptedOutputFailure(text) || hubAccountUnavailable.test(text) || hubMultipleAccounts.test(text);
};
export const upstreamInvalidRequest = message => /\bUpstream rejected the request as invalid\b/i.test(errorText(message));
// This is a stale upstream model binding, not an ordinary HTTP conflict.
export const sessionBindingInvalidated = message => /\bsession\s+binding\s+invalidated:\s*the\s+model\s+this\s+session\s+is\s+bound\s+to\s+can\s+no\s+longer\s+serve\s+it;\s*restart\s+the\s+task\s+with\s+a\s+new\s+session\s+id\b/i.test(errorText(message));
// 中转自己回 502/504 时 message 末尾的固定标记：类型字样加错误码。中转写、守护认，共用这一处。
export const relayFailureTag = code => `（channel_diagnostics_transport_error: ${code}）`;
// 只认完整的超时标记；只提到类型字样、别的错误码、上游自己的 504 正文都不算。
export const relayUpstreamTimeout = message => errorText(message).includes(relayFailureTag("upstream_timeout"));

// Only inspect failed-turn metadata. A 429 can carry a hard billing/auth/policy refusal;
// decode wrapped provider text once and never retain it in recovery state.
export function explicitQuotaExhausted(message) {
  const text = typeof message === "string" ? jsonText(message) : "";
  if (hiddenJsonEscape.test(text) || policyRejection(null, text)
    || /\b(?:authentication[\s_-]+failed|unauthori[sz]ed|invalid[\s_-]+api[\s_-]+key|permission[\s_-]+denied|access[\s_-]+denied|forbidden|account[\s_-]+(?:on[\s_-]+hold|suspended|disabled)|policy[\s_-]+violation)\b/i.test(text)) return false;
  return /\binsufficient[\s_-]+(?:quota|balance|credits)\b|\bquota[\s_-]+exhausted\b|余额不足|额度(?:不足|耗尽)/i.test(text);
}

export function recoveryBlockReason(message) {
  const text = typeof message === "string" ? jsonText(message) : "";
  if (hiddenJsonEscape.test(text)) return "other";
  if (/\b(?:agy_sign_in_required|authentication[\s_-]+required|(?:sign[\s_-]*in|login)[\s_-]+required|invalid_grant)\b/i.test(text)) return "other";
  if (policyRejection(null, text)) return "other";
  const payload = policyPayload(message) ?? policyPayload(text);
  if (payload?.error?.type === "proxy_error" && payload.error.message === "未配置供应商"
    || /\b(?:cc_switch_no_providers_configured|channel_route_unavailable)\b/.test(text)) return "other";
  if (/\byou(?:\s+have)?\s+exceeded\s+your\s+(?:current\s+)?quota\b/i.test(text)) return "quota_exhausted";
  if (/\b(?:insufficient_quota|quota[\s_-]+(?:exhausted|exceeded)|(?:usage|session)[\s_-]+limit[\s_-]+exceeded|payment[\s_-]+required|insufficient[\s_-]+(?:balance|credits)|billing[\s_-]+error)\b|余额不足|额度(?:不足|耗尽)|欠费/i.test(text)) return "quota_exhausted";
  if (/\b(?:authentication[\s_-]+failed|unauthori[sz]ed|invalid[\s_-]+api[\s_-]+key|permission[\s_-]+denied|access[\s_-]+denied|forbidden|policy[\s_-]+violation)\b/i.test(text)) return "other";
  return null;
}

const POLICY_REASONS = new Set(["content_filter", "refusal", "SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "RECITATION", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"]);
export const safePolicyReason = value => POLICY_REASONS.has(value) ? value : null;
function policyPayload(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || value.length > 65536) return null;
  // Native errors may prefix a JSON response with an HTTP status. Parse that
  // object only; never search output text or keep a provider's free-form reason.
  const start = value.indexOf("{"), end = value.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try { return JSON.parse(value.slice(start, end + 1)); } catch { return null; }
}
export function policyReason(info, message) {
  for (const input of [info, message]) {
    const parsed = policyPayload(input), value = parsed?.response ?? parsed;
    if (!value || typeof value !== "object") continue;
    const reason = safePolicyReason(value.promptFeedback?.blockReason)
      ?? safePolicyReason(value.incomplete_details?.reason)
      ?? safePolicyReason(value.delta?.stop_reason ?? value.stop_reason)
      ?? (Array.isArray(value.candidates) ? value.candidates.map(row => safePolicyReason(row?.finishReason)).find(Boolean) : null)
      ?? (Array.isArray(value.choices) ? value.choices.map(row => safePolicyReason(row?.finish_reason)).find(Boolean) : null);
    if (reason) return reason;
  }
  return null;
}

export function policyRejection(info, message) {
  const code = typeof info === "string" ? info : info && typeof info === "object" && Object.keys(info).length === 1 ? Object.keys(info)[0] : "";
  const normalized = code.replace(/[^a-z]/gi, "").toLowerCase();
  const known = { cyberpolicy: "cyber_policy", misalignmentpolicy: "misalignment_policy", misalignmentpolicyviolation: "misalignment_policy",
    contentfilter: "content_filter", contentpolicyviolation: "policy_violation", safetypolicy: "safety_policy", safetyviolation: "safety_policy", policyviolation: "policy_violation" };
  if (known[normalized]) return known[normalized];
  const reason = policyReason(info, message);
  if (reason) return reason === "refusal" ? "policy_violation" : /SAFETY/.test(reason) ? "safety_policy" : "content_filter";
  const value = typeof message === "string" ? jsonText(message) : "";
  if (hiddenJsonEscape.test(value)) return null;
  if (/\bcyber[\s_-]*policy\b/i.test(value)) return "cyber_policy";
  if (/\bmisalignment[\s_-]*policy(?:[\s_-]*violation)?\b/i.test(value)) return "misalignment_policy";
  if (/\bcontent[\s_-]*(?:filter(?:ed)?|policy[\s_-]*violation)\b/i.test(value)) return "content_filter";
  if (/\bsafety[\s_-]*(?:policy|violation|filter)\b/i.test(value)) return "safety_policy";
  if (/\byour\s+prompt\s+was\s+flagged\s+as\s+potentially\s+violating\s+our\s+usage\s+polic(?:y|ies)\b/i.test(value)) return "policy_violation";
  if (/\bpolicy[\s_-]*violation\b/i.test(value)) return "policy_violation";
  return null;
}

export function customRetryRule(message, rules = []) {
  if (typeof message !== "string") return null;
  const status = failureHttpStatus(jsonText(message));
  // Rules never turn authentication, billing, policy refusals or a resource-bound item
  // into an ordinary retry. Resource/encryption failures use the fresh-session preference.
  if (status >= 400 && status < 500 && ![408, 429].includes(status) || imageCountLimit(message) || azureResourceMismatch(message) || invalidEncryptedContent(message) || sessionBindingInvalidated(message)
    || recoveryBlockReason(message) !== null) return null;
  const index = rules.findIndex(rule => message.toLowerCase().includes(rule.toLowerCase()));
  return index < 0 ? null : index;
}
