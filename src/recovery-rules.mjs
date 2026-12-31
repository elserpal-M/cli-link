import { createHash } from "node:crypto";
import { normalizeRetryableErrors, accountConcurrencyLimit, peakLoadCapacityLimit, overloadedStream,
  sseIdleTimeout, incompleteStream, serviceTemporarilyUnavailable, relayUpstreamTimeout, failureHttpStatus,
  upstreamInvalidRequest, upstreamRequestFailed } from "./recovery-errors.mjs";

export const builtinRecoveryErrors = Object.freeze(["rate_limit", "capacity", "connection", "server", "request", "session", "quota"]);
const invalid = () => Object.assign(new Error("Invalid recovery error rules."), { code: "invalid_recovery_rules" });
const phraseKey = text => createHash("sha256").update(text.trim().toLowerCase()).digest("hex");

export const sharedRecoveryFailure = (record, failure) => record.channelMode === "shared-fallback"
  && failure?.fallbackReason === "quota_exhausted" && !failure.policyCode
  ? { ...failure, recovery: "transient", category: "quota" } : failure;

export function normalizeRecoveryRules(value, legacy = []) {
  if (value === undefined) return { builtin: [...builtinRecoveryErrors],
    custom: normalizeRetryableErrors(legacy).map(text => ({ text, enabled: true })) };
  if (!value || !Array.isArray(value.builtin) || value.builtin.length > builtinRecoveryErrors.length
    || value.builtin.some(key => !builtinRecoveryErrors.includes(key)) || new Set(value.builtin).size !== value.builtin.length
    || !Array.isArray(value.custom) || value.custom.length > 20
    || value.custom.some(row => !row || typeof row.enabled !== "boolean")) throw invalid();
  const phrases = normalizeRetryableErrors(value.custom.map(row => row.text));
  if (phrases.length !== value.custom.length) throw invalid();
  return { builtin: builtinRecoveryErrors.filter(key => value.builtin.includes(key)),
    custom: value.custom.map((row, index) => ({ text: phrases[index], enabled: row.enabled })) };
}

// Disabled phrases still identify the failure; authorization is checked separately at send time.
export const recoveryRulePhrases = rules => normalizeRecoveryRules(rules).custom.map(row => row.text);

// Unresolved routes and multiple candidate policies only share already allowed rules.
export function restrictRecoveryRules(base, restriction) {
  const saved = normalizeRecoveryRules(base), limit = normalizeRecoveryRules(restriction);
  const allowed = new Set(limit.custom.filter(row => row.enabled).map(row => phraseKey(row.text)));
  return { builtin: saved.builtin.filter(key => limit.builtin.includes(key)),
    custom: saved.custom.map(row => ({ ...row, enabled: row.enabled && allowed.has(phraseKey(row.text)) })) };
}

// An explicitly selected channel may define its own phrases. Explicit window
// disables still win, and built-in categories remain an intersection.
export function applyChannelRecoveryRules(base, channel) {
  const saved = normalizeRecoveryRules(base), selected = normalizeRecoveryRules(channel);
  const disabled = new Set(saved.custom.filter(row => !row.enabled).map(row => phraseKey(row.text)));
  return { builtin: saved.builtin.filter(key => selected.builtin.includes(key)),
    custom: selected.custom.map(row => ({ ...row, enabled: row.enabled && !disabled.has(phraseKey(row.text)) })) };
}

const categories = {
  rateLimitExceeded: "rate_limit", rate_limit: "rate_limit",
  serverOverloaded: "capacity", overloaded: "capacity", high_demand: "capacity",
  internalServerError: "server", server_error: "server",
  httpConnectionFailed: "connection", responseStreamConnectionFailed: "connection",
  responseStreamDisconnected: "connection", responseTooManyFailedAttempts: "connection", stream_disconnected: "connection",
  upstreamRequestFailed: "connection",
  upstreamInvalidRequest: "request", azureResourceMismatch: "session", invalidEncryptedContent: "session",
  sessionBindingInvalidated: "session", azure_resource_mismatch: "session", invalid_encrypted_content: "session", session_binding_invalidated: "session",
};

// Keep just a category and a stable phrase identity; no provider error text is stored.
export function recoveryRuleEvidence(failure, message, rules, structuredStatus) {
  if (!failure || !["transient", "new_session"].includes(failure.recovery)) return {};
  if (failure.error === "custom") {
    const phrase = recoveryRulePhrases(rules)[failure.rule];
    return phrase ? { category: "custom", ruleKey: phraseKey(phrase) } : {};
  }
  const status = failureHttpStatus(message) ?? structuredStatus;
  const category = failure.recovery === "new_session" ? "session"
    : upstreamRequestFailed(message) ? "connection"
    : upstreamInvalidRequest(message) ? "request"
      : sseIdleTimeout(message) || incompleteStream(message) || relayUpstreamTimeout(message) || [408, 524].includes(status) ? "connection"
        : accountConcurrencyLimit(message) || peakLoadCapacityLimit(message) || overloadedStream(message) || failure.highDemand ? "capacity"
          : status === 429 ? "rate_limit" : status >= 500 || serviceTemporarilyUnavailable(message) ? "server"
            : categories[failure.error];
  return category ? { category } : {};
}

export function recoveryRuleAllowed(failure, rules, legacy = []) {
  if (!failure || !["transient", "new_session"].includes(failure.recovery)) return false;
  if (rules === undefined) return true; // An untouched legacy configuration retains its existing classification.
  const selected = normalizeRecoveryRules(rules);
  if (failure.error === "custom" || failure.category === "custom") {
    const key = failure.ruleKey ?? (legacy[failure.rule] ? phraseKey(legacy[failure.rule]) : null);
    return Boolean(key && selected.custom.some(row => row.enabled && phraseKey(row.text) === key));
  }
  // Old pending hooks lack the finer category (e.g. a timeout recorded as rate_limit).
  // Narrowed rules cannot safely reuse that ambiguous plan; the next real failure supplies it.
  if (!failure.category) return selected.builtin.length === builtinRecoveryErrors.length;
  return selected.builtin.includes(failure.category);
}

export function desktopRecoveryRuleAllowed(turn, rules, legacy = []) {
  const kind = turn?.failureKind;
  const recovery = ["azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated"].includes(kind) ? "new_session"
    : ["rate_limit", "stream_disconnected", "high_demand", "custom_retry", "output_text_delta_without_active_item"].includes(kind) ? "transient" : "blocked";
  return recoveryRuleAllowed({ recovery, error: kind === "custom_retry" && turn?.category === "custom" ? "custom" : kind,
    category: turn?.category, ruleKey: turn?.ruleKey, rule: turn?.rule }, rules, legacy);
}
