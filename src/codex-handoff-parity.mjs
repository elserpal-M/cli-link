import { isDeepStrictEqual } from "node:util";

const fingerprint = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const profileIds = { "read-only": ":read-only", "workspace-write": ":workspace", "danger-full-access": ":danger-full-access" };

// Only plain data records. In particular, don't infer a missing setting from a
// prototype, or compare objects with unexamined overrides or dynamic getters.
function onlyFields(value, names) {
  return value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return names.includes(key) && descriptor.enumerable && Object.hasOwn(descriptor, "value");
    });
}

function policy(value, modes) {
  return onlyFields(value, ["mode", "fingerprint"]) && modes.includes(value.mode) && fingerprint(value.fingerprint);
}

// Seven-field projection of the resolved settings in codex-handoff-preferences.
// Keep the profile with its sandbox and the approval rules with their mode.
// Fingerprints cover the complete effective rules, not just profile names.
const validators = {
  model: value => typeof value === "string" && value.length > 0 && value.length <= 120 && value.trim() === value
    && !/^(?:unknown|null|undefined|default)$/i.test(value) && !/^-|[\x00-\x1f\x7f]/.test(value),
  effort: value => ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(value),
  sandbox_policy: value => onlyFields(value, ["type", "profileId"]) && typeof value.type === "string"
    && Object.hasOwn(profileIds, value.type) && profileIds[value.type] === value.profileId,
  approval_policy: value => policy(value, ["on-request", "never"]),
  approvals_reviewer: value => value === "user" || value === "auto_review",
  file_system: (value, sandbox) => policy(value, [sandbox === "danger-full-access" ? "unrestricted" : "restricted"]),
  network: value => policy(value, ["restricted", "enabled"]),
};
const fields = Object.keys(validators);

// Each side carries the seven values and a sources map keyed by those same
// names. A blanket label cannot promote an individual config fallback to proof.
// Binding the observations to the live turn and exact launch remains the job of
// checkCodexHandoffPreferences; parity alone is not authorization to switch.
function attested(config, source) {
  const supported = onlyFields(config, [...fields, "sources"]) && Object.hasOwn(config, "sources")
    && onlyFields(config.sources, fields);
  const sandbox = supported && validators.sandbox_policy(config.sandbox_policy) ? config.sandbox_policy.type : null;
  return field => supported && Object.hasOwn(config.sources, field) && config.sources[field] === source
    && Object.hasOwn(config, field) && validators[field](config[field], sandbox);
}

function compareSettings(sourceEffective, target, provenance) {
  const effective = attested(sourceEffective, "owned_live_effective_settings");
  const resolved = attested(target, provenance);
  const diffs = [];
  for (const field of fields) {
    // Report every differing dimension, never the model, roots or policy data.
    if (!effective(field)) diffs.push({ field, reason: "source_unconfirmed" });
    else if (!resolved(field)) diffs.push({ field, reason: "target_unconfirmed" });
    else if (!isDeepStrictEqual(sourceEffective[field], target[field])) diffs.push({ field, reason: "mismatch" });
  }
  return { ok: diffs.length === 0, reasons: [...new Set(diffs.map(diff => diff.reason))], diffs };
}

export function verifyHandoffConfigParity(input) {
  const { sourceEffective, targetLaunch } = input ?? {};
  return compareSettings(sourceEffective, targetLaunch, "native_resolved_launch_settings");
}

export function verifyFirstTurnParity(sourceEffective, firstTurnEffective) {
  return compareSettings(sourceEffective, firstTurnEffective, "owned_live_effective_settings");
}

const relayFailures = new Set([
  "limit", "rate_limit", "quota", "quota_exhausted", "contextWindowExceeded", "sessionBudgetExceeded",
  "rateLimitExceeded", "usageLimitExceeded", "imageLimitExceeded", "auth", "unauthorized", "authentication_failed",
  "startup", "terminal_runner_failed", "native_control_start_failed", "diagnostics_start_failed",
  "executable_missing", "terminal_host_missing", "invalid_cli_configuration", "unsupported_approval_policy",
]);

// Count successful turns in the *new* session, not relay attempts or messages.
// A startup failure can occur before a turn ID exists. Only use classified
// failure kinds (or native error codes), never search transcript/error text.
export function evaluateFirstTurnCircuitBreaker(input) {
  const { relayed, completedTurns, failureKind } = input ?? {};
  if (relayed === true && relayFailures.has(failureKind)) {
    if (completedTurns === 0) return { stop: true, reason: "first_turn_relay_failure" };
    if (!Number.isSafeInteger(completedTurns) || completedTurns < 0) return { stop: true, reason: "relay_progress_unconfirmed" };
  }
  return { stop: false, reason: null };
}

const uuid = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const deny = reason => ({ ok: false, reason });

// Existing plans without a provider are local. A newly selected provider
// must also be present in the locked observation. Never fail over on silence.
export const localHandoffOwner = owner => owner === undefined || owner === "cli-link";

// Reopening the same conversation keeps its choice. An ID change in the
// same run cannot authorize either an external lookup or a local takeover.
export function terminalHandoffOwner(record) {
  const sessions = record?.externalHandoffSessions;
  if (sessions === undefined) return record?.handoffOwner;
  if (!localHandoffOwner(record.handoffOwner) || !sessions || typeof sessions !== "object" || Array.isArray(sessions)
    || !Object.entries(sessions).every(([key, run]) => uuid(key) && key === key.toLowerCase() && uuid(run))) return null;
  if (uuid(record.nativeSessionId) && Object.hasOwn(sessions, record.nativeSessionId.toLowerCase())) return "codex-relay";
  if (Object.values(sessions).includes(record.runId)) return null;
  return record.handoffOwner;
}

export const ownsLocalHandoff = record => localHandoffOwner(terminalHandoffOwner(record));

// A stopped turn is not a completed turn. Only a matching, dated native
// failure and a separately verified rollout end can take this path.
export function settledHandoffTurn(turn, stop) {
  if (!stop) return turn?.status === "completed";
  return ["failed", "interrupted"].includes(stop.status) && stop.id === turn?.id && stop.status === turn.status
    && Number.isFinite(stop.completedAt) && Math.abs(stop.completedAt - turn.completedAt) < 1000
    && ["compaction_unsupported", "turn_limit", "context_limit"].includes(stop.limit?.category);
}

export function quietHandoffActivity(activity, stop) {
  if (activity.approval) return false;
  // Rejected compaction can leave PreCompact without a PostCompact hook.
  if (activity.compaction?.state === "started" && !(stop && Date.parse(activity.compaction.updatedAt) < stop.completedAt))
    return false;
  if (activity.phase === "idle" && ["Stop", "SessionStart", "PostCompact", "Notification"].includes(activity.event)) return true;
  // Some failed turns have no Stop hook. Never accept an interrupt, approval,
  // or a user action which could have arrived after the settled turn.
  return !!stop && activity.phase === "working" && ["UserPromptSubmit", "PreCompact", "PostToolUse"].includes(activity.event)
    && activity.nativeEventId === stop.id && Date.parse(activity.updatedAt) < stop.completedAt;
}

// expected = candidate.evidence + terminalId, live controlId and saved sessionVersion.
// Read all current evidence under the caller's final commit locks and keep
// them through the transition. A reconciled in-memory receipt is not durable.
export function evaluatePreStopGuard(input) {
  const { expected, session, activity, native, pendingEvents, unconfirmedMessages, receiptsPersisted } = input ?? {};
  if (!localHandoffOwner(input?.handoffOwner) || input?.handoffOwner !== expected?.handoffOwner)
    return deny("handoff_owner_changed");
  if (!uuid(expected?.sessionId) || session?.id !== expected.sessionId || session.state !== "saved"
    || !fingerprint(expected.sessionVersion) || session.version !== expected.sessionVersion) return deny("session_changed");
  if (![expected.terminalId, expected.runId, expected.turnId, expected.controlId].every(uuid)
    || ![native, activity].every(row => row?.terminalId === expected.terminalId && row.runId === expected.runId
      && row.sessionId === expected.sessionId)) return deny("identity_changed");
  if (activity.source !== "codex_hook" || !quietHandoffActivity(activity, expected.limitStop)
    || typeof expected.activityAt !== "string" || !Number.isFinite(Date.parse(expected.activityAt)) || activity.updatedAt !== expected.activityAt
    || activity.event !== expected.activityEvent || (activity.nativeEventId ?? null) !== expected.nativeEventId)
    return deny("activity_changed");
  if (native.queueEmpty !== true || !Array.isArray(pendingEvents) || pendingEvents.length || unconfirmedMessages !== 0)
    return deny("queue_unconfirmed");
  const turn = native.turn;
  if (turn?.source !== "owned_live_server" || turn.controlId !== expected.controlId || turn.threadId !== expected.sessionId
    || turn.threadStatus !== "idle" || !settledHandoffTurn(turn, expected.limitStop) || turn.id !== expected.turnId
    || !Number.isFinite(turn.completedAt)) return deny("turn_changed");
  if (receiptsPersisted !== true) return deny("receipts_not_persisted");
  return { ok: true, reason: null };
}
