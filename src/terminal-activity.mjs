import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDirectoryLock, isProcessAlive } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { requireHookTime } from "./hook-budget.mjs";
import { automaticDeliveryAfter } from "./workflow-messages.mjs";
import { blockedHandoffForRun } from "./codex-handoff-recovery.mjs";
import { observeTerminalEvent as observeActivity, activityLockPath, activityVersion,
  UUID, ID, TOOL, phases, events, codexEvents, notificationTypes, supported, object, valid, absolute, pathKey,
  inObservedDirectory, activityPath, expectedSession, ids, timestamp, array, validIdentity, validRecord, ownedSession,
  readRecord, readActivityFile, pendingInstructions, publicCompaction, compactedSession, completedCompaction,
  terminalTasks, inPreparedTaskDirectory } from "./terminal-observation.mjs";
export { activityFileName, activityLockPath, supportsRecovery } from "./terminal-observation.mjs";
import { APPROVAL_HOOK_TIMEOUT_S, approvalError, newApproval, panelApprovalsEnabled, publicApproval } from "./native-approvals.mjs";
import { accountConcurrencyLimit, customRetryRule, failureHttpStatus, imageCountLimit, incompleteStream, overloadedStream, peakLoadCapacityLimit, recoveryBlockReason, serviceTemporarilyUnavailable, sseIdleTimeout, upstreamRequestFailed } from "./recovery-errors.mjs";
import { policyRejection, policyReason, safePolicyReason, explicitQuotaExhausted } from "./recovery-errors.mjs";
import { recoveryRulePhrases, normalizeRecoveryRules, recoveryRuleEvidence, recoveryRuleAllowed, sharedRecoveryFailure } from "./recovery-rules.mjs";

const hookScript = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
// Leave Windows process creation headroom outside the short in-process budget.
const LIFECYCLE_TIMEOUT_S = 15;
// SessionEnd and Interrupt allow at most a three second hook timeout.
const codexFastEvents = new Set(["SessionEnd", "Interrupt"]);
const MAX_RECENT_FAILURES = 5;
// The threshold for "interruptions keep recurring" is the user's own: one to two minutes.
const RECENT_FAILURE_WINDOW_MS = 120000;
// A StopFailure hook fires when a turn ends on an API error and carries an `error` type from a
// closed enum. https://code.claude.com/docs/en/hooks#stopfailure documents the field. It reports an
// API failure of any kind, not evidence that the stream itself was interrupted. The record keeps
// only that enum, never `error_details` or `last_assistant_message` (free text / the raw API error
// string), and labels it for observation. The label says what was seen, not what anyone may do
// next: nothing here resumes, retries, compacts or wakes, and no label grants permission to.
// Ordinary rate limits are recoverable under the saved guard settings. Explicit billing,
// authentication, permission and policy refusals take precedence, including in provider text.
// Only the classification is persisted; raw error details never leave this function.
const FAILURE_RECOVERY = new Map([
  ["rate_limit", "transient"], ["overloaded", "transient"], ["server_error", "transient"],
  ["authentication_failed", "blocked"], ["oauth_org_not_allowed", "blocked"], ["account_on_hold", "blocked"],
  ["billing_error", "blocked"], ["cloud_credential_error", "blocked"],
  ["invalid_request", "rejected"], ["model_not_found", "rejected"], ["max_output_tokens", "rejected"],
  ["unknown", "unknown"],
]);
const ERROR_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
// The enum is closed, so a member outside it — a future addition, or a value edited into the record
// on disk — becomes the documented `unknown` member instead of being kept. Ingestion and public
// reads share this one function so they cannot drift apart, and anything that is not shaped like an
// enum member is dropped, so no free text reaches the record or the panel.
export function classifyFailure(error, message, rules) {
  const selected = rules && !Array.isArray(rules) ? rules : null;
  let failure = hookFailure(error, message, selected ? recoveryRulePhrases(selected) : rules);
  if (failure?.recovery === "blocked" && failureHttpStatus(message) !== 401 && !failure.policyCode && ["billing_error", "rate_limit", "server_error", "unknown"].includes(failure.error)
    && explicitQuotaExhausted(message)) failure = { ...failure, fallbackReason: "quota_exhausted", category: "quota" };
  return failure && selected ? { ...failure, ...recoveryRuleEvidence(failure, message, selected) } : failure;
}

function hookFailure(error, message, rules) {
  if (!valid(error, ERROR_TYPE)) return null;
  const policyCode = policyRejection(error, message);
  const member = FAILURE_RECOVERY.has(error) ? error : "unknown";
  if (policyCode) {
    const reason = policyReason(error, message);
    return { error: member, recovery: "blocked", policyCode, ...(reason ? { policyReason: reason } : {}) };
  }
  const recovery = FAILURE_RECOVERY.get(member);
  if (["blocked", "rejected"].includes(recovery)) return { error: member, recovery };
  const status = failureHttpStatus(message);
  if ([401, 402, 403].includes(status) || recoveryBlockReason(message) !== null)
    return { error: member, recovery: "blocked" };
  if (imageCountLimit(message)) return { error: "invalid_request", recovery: "rejected" };
  if (status >= 400 && status < 500 && ![408, 429].includes(status)) return { error: member, recovery: "rejected" };
  if (["unknown", "rate_limit"].includes(member)) {
    if (accountConcurrencyLimit(message)) return { error: "overloaded", recovery: "transient" };
    if (status === 429 || sseIdleTimeout(message) || peakLoadCapacityLimit(message)) return { error: "rate_limit", recovery: "transient" };
    if (status === 408 || status >= 500 || !status && (incompleteStream(message) || upstreamRequestFailed(message)) || serviceTemporarilyUnavailable(message))
      return { error: "server_error", recovery: "transient" };
    if (!status && overloadedStream(message)) return { error: "overloaded", recovery: "transient" };
    const rule = customRetryRule(message, rules);
    if (member === "unknown" && rule !== null) return { error: "custom", recovery: "transient", rule };
  }
  return { error: member, recovery };
}
function recordedFailure(value) {
  const failure = value?.error === "custom" && Number.isInteger(value.rule) && value.rule >= 0 && value.rule < 20
    ? { error: "custom", recovery: "transient", rule: value.rule } : classifyFailure(value?.error);
  // Reading a sanitized record may retain a stricter refusal, never promote an unknown error.
  // Legacy ambiguous rate limits also stay inert because their original details are unavailable.
  if (!failure) return null;
  return { ...failure,
    ...(["blocked", "rejected", "ambiguous"].includes(value?.recovery) ? { recovery: value.recovery } : {}),
    ...(policyRejection(value.policyCode) ? { policyCode: policyRejection(value.policyCode) } : {}),
    ...(policyRejection(value.policyCode) && safePolicyReason(value.policyReason) ? { policyReason: value.policyReason } : {}),
    ...(["rate_limit", "capacity", "connection", "server", "request", "session", "quota", "custom"].includes(value?.category) ? { category: value.category } : {}),
    ...(value?.fallbackReason === "quota_exhausted" && !value.policyCode ? { fallbackReason: value.fallbackReason } : {}),
    ...(/^[a-f0-9]{64}$/.test(value?.ruleKey ?? "") ? { ruleKey: value.ruleKey } : {}) };
}
// Recurrence only means something while it is recent, so the window is measured against the clock
// of whoever is looking rather than against the last hook alone. A window that stops reporting
// therefore stops claiming recent failures instead of holding an old one open forever. Entries
// stamped in the future are dropped rather than trusted.
function recordedRecentFailure(item) {
  if (!object(item) || !timestamp(item.at)) return null;
  const failure = recordedFailure(item);
  return failure ? { ...failure, at: item.at } : null;
}
function recentFailures(value, now) {
  return array(value).map(recordedRecentFailure).filter(item => {
    if (!item) return false;
    const age = now - Date.parse(item.at);
    return !(age < 0 || age >= RECENT_FAILURE_WINDOW_MS);
  }).slice(-MAX_RECENT_FAILURES);
}
// Opt-in recovery. Verified against Claude Code 2.1.270 on Windows: a command hook carrying
// `asyncRewake: true` that exits 2 makes the same native session start a next turn after it has
// gone idle, and it does so from StopFailure as well, whose own documentation only says the output
// and ordinary exit code are ignored. Evidence is in .local/probe (mode: --print with stream-json
// input; the interactive-TTY variant of the same wake is not verified, and if it does not fire the
// reminder simply waits for the next turn, which is what happens today).
//
// Native auto-compaction follows the CLI's context window, independently of API-error recovery.
// Pre/PostCompact are receipts, never requests to compact or wake the model. Repeated API failures
// do not establish that context is full. Bridge never injects /compact into a live terminal.
const MAX_RESUME_WAIT_MS = 3600000;
const recoveryWaitMs = settings => (settings?.intervalSeconds ?? 1) * 1000;
const RESUME_HOOK_TIMEOUT_S = MAX_RESUME_WAIT_MS / 1000 + 5;
export const INBOX_HOOK_TIMEOUT_S = 86430;
const CLEAR_ADOPTION_WINDOW_MS = 60000;

// Pure, so the boundaries are testable without a window: decides from the failure just recorded,
// the failures still inside the recurrence window, what the previous record carried, and whether
// this event was a passive notice rather than something that actually moved the window on.
export function planRecovery({ enabled, failure, recent, previous, sameRun, passive, planId, waitMs = 1000 }) {
  if (!enabled) return undefined;
  const observed = sameRun && object(previous?.recovery) ? previous.recovery : null;
  // An idle notice is neither the user continuing nor a completed turn, so it observes a pending
  // plan instead of replacing it, identity and all. Everything else — a prompt, a permission
  // request, a tool, a Stop, a newer failure, a session that ended — still falls through and
  // replaces the plan, which is what abandons it.
  if (passive && observed?.state === "waiting") return observed;
  // Keep a recent attempt count for observation; neither it nor recurrence caps recovery.
  const carried = recent.length > 0 ? observed : null;
  const attempts = Number.isInteger(carried?.attempts) && carried.attempts >= 0 ? carried.attempts : 0;
  // Classification decides first. A refusal is not a context problem and must not be retried.
  if (failure && failure.recovery !== "transient") return { state: "idle", attempts };
  if (!failure) return { state: "idle", attempts };
  return { state: "waiting", attempts: attempts + 1, waitMs, error: failure.error,
    ...(failure.fallbackReason ? { fallbackReason: failure.fallbackReason } : {}),
    ...(failure.category ? { category: failure.category } : {}), ...(failure.ruleKey ? { ruleKey: failure.ruleKey } : {}),
    ...(failure.error === "custom" ? { rule: failure.rule } : {}),
    // The identity of this plan. It is written with the plan and consumed once, so the process that
    // actually waits is the only one that can act on it.
    ...(valid(planId, UUID) ? { planId } : {}) };
}

// Opt-in recovery reports a state and how many resumes it has spent, never a wait, an error string
// or anything free-text. A window that did not opt in carries no key and reports none.
const recoveryStates = new Set(["idle", "waiting", "manual_compaction"]);
function publicRecovery(value) {
  if (!object(value) || !recoveryStates.has(value.state)) return null;
  const attempts = Number.isInteger(value.attempts) && value.attempts >= 0 ? value.attempts : 0;
  return { state: value.state, attempts, ...(["recovery_time_limit", "recovery_rule_disabled", "shared_fallback_exhausted", "shared_fallback_requires_runner"].includes(value.code) ? { code: value.code } : {}) };
}

function publicActivity(value, agent, now) {
  if (!value || !phases.has(value.phase) || !agent.events.includes(value.event) || !timestamp(value.updatedAt)
    || (value.source !== undefined && value.source !== agent.source)) return null;
  return {
    source: agent.source, terminalId: value.terminalId, runId: value.runId, sessionId: value.sessionId,
    phase: value.phase, event: value.event, updatedAt: value.updatedAt,
    ...(valid(value.nativeEventId, UUID) ? { nativeEventId: value.nativeEventId } : {}),
    ...(timestamp(value.nativeStartAt) ? { nativeStartAt: value.nativeStartAt } : {}),
    ...(timestamp(value.modelProgressAt) ? { modelProgressAt: value.modelProgressAt } : {}),
    tool: valid(value.tool, TOOL) ? value.tool : null,
    ...(value.approval ? { approval: publicApproval(value.approval) } : {}),
    // The current failure belongs to the last observed turn, so it follows the lifecycle event
    // rather than the clock; only the recurrence history below expires while nothing happens.
    ...(agent.failures ? { failure: (value.event === "StopFailure" || value.event === "Notification" && value.phase === "error") && object(value.failure) ? recordedFailure(value.failure) : null,
      recentFailures: recentFailures(value.recentFailures, now) } : {}),
    ...(agent.failures && value.recovery !== undefined ? { recovery: publicRecovery(value.recovery) } : {}),
    ...(agent.failures ? { recoveryPolicyMemory: value.recoveryPolicyMemory ?? null } : {}),
    ...(value.compaction !== undefined ? { compaction: publicCompaction(value.compaction) } : {}),
    pendingMessageIds: ids(value.pendingMessageIds), pendingInstructionIds: pendingInstructions(value.pendingInstructionIds),
    mailboxCheckedAt: timestamp(value.mailboxCheckedAt), lastReminderAt: timestamp(value.lastReminderAt),
    reminderEmitted: value.reminderEmitted === true,
  };
}

function readableActivityAgent(record) {
  const agent = supported(record);
  if (!agent || !absolute(record.homeDirectory) || !valid(record.id, UUID) || !valid(record.runId, UUID)
    || (expectedSession(record) !== null && !valid(expectedSession(record), UUID))
    || (expectedSession(record) === null && !["codex", "antigravity"].includes(record.agentType))) return null;
  return agent;
}

export async function readTerminalActivity(record, deps = {}) {
  const agent = readableActivityAgent(record);
  if (!agent) return null;
  // Activity is the last observed event; elapsed time alone says nothing about API health, so only
  // the recurrence window is judged against this clock. It is injectable for deterministic tests.
  const now = (deps.now ?? Date.now)();
  try { return publicActivity(await readActivityFile(record), agent, now); } catch { return null; }
}

// Private transition evidence. Keep these versions out of dashboard activity.
export async function readHandoffActivity(record, deps) {
  const agent = readableActivityAgent(record);
  if (record.agentType !== "codex" || !agent) return null;
  const value = await readActivityFile(record);
  const activity = publicActivity(value, agent, (deps.now ?? Date.now)());
  return activity && { activity, version: activityVersion(value), previous: value.previousActivityVersion };
}

// Dashboard display only. Control/monitor readers keep the uncached function
// above. A refresh checks the file identity, not a timer or a stored status.
export function createTerminalActivityDisplayReader() {
  const cache = new Map(), pending = new Map();
  const version = async file => {
    const s = await lstat(file, { bigint: true }).catch(error => error.code === "ENOENT" ? false : null);
    if (s === false) return false;
    return s?.isFile() && s.ino > 0n && typeof s.mtimeNs === "bigint" && typeof s.ctimeNs === "bigint"
      ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":") : null;
  };
  return async (record, deps = {}) => {
    const agent = readableActivityAgent(record);
    if (!agent) return null;
    const now = (deps.now ?? Date.now)();
    const file = activityPath(record), key = pathKey(file);
    const identity = JSON.stringify([record.agentType, record.id, record.runId, expectedSession(record), record.previousNativeSessionIds]);
    const present = view => view ? structuredClone({ ...view,
      ...(agent.failures ? { recentFailures: recentFailures(view.recentFailures, now) } : {}) }) : null;
    try {
      const before = await version(file), cached = cache.get(key);
      if (before && cached?.version === before && cached.identity === identity) return present(cached.view);
      cache.delete(key);
      if (before === false) return null;
      const read = async () => {
        const value = await readActivityFile(record), view = publicActivity(value, agent, now);
        if (!view) return null;
        // Keep all sanitized timestamps until presentation: a future event can
        // become current, and the reader's clock can move in either direction.
        if (agent.failures) view.recentFailures = array(value.recentFailures).map(recordedRecentFailure).filter(Boolean);
        // Retain only the existing public projection, never the raw hook body.
        // Large policy/history projections still work but do not occupy the cache.
        if (before && Buffer.byteLength(JSON.stringify(view)) <= 8192 && before === await version(file)) {
          cache.set(key, { version: before, identity, view });
          if (cache.size > 256) cache.delete(cache.keys().next().value);
        }
        return view;
      };
      if (!before) return present(await read());
      const generation = JSON.stringify([key, identity, before]);
      if (!pending.has(generation)) pending.set(generation, read().finally(() => pending.delete(generation)));
      return present(await pending.get(generation));
    } catch { return null; }
  };
}

// The Bridge claim this window was executing when the plan was made, if any. A window a person is
// driving by hand holds none and is not restricted by this at all.
function claimOf(recovery) {
  const claim = recovery?.claim;
  return object(claim) && valid(claim.id, ID) && Number.isInteger(claim.attempts) && claim.attempts > 0
    ? { id: claim.id, attempts: claim.attempts } : null;
}

// One reader for a stored plan, shared by the hook that just wrote one and by any later read, so the
// two cannot drift apart. A plan that has already been consumed is gone: `claimedAt` is the mark.
function planFrom(record, activity) {
  if (!record || record.recover !== true || !supported(record)?.failures) return null;
  const recovery = activity?.recovery;
  if (!object(recovery) || recovery.state !== "waiting" || recovery.claimedAt !== undefined
    || activity.runId !== record.runId || !valid(activity.sessionId, UUID) || !timestamp(activity.updatedAt)) return null;
  const waitMs = Number.isInteger(recovery.waitMs) && recovery.waitMs > 0 && recovery.waitMs <= MAX_RESUME_WAIT_MS
    ? recovery.waitMs : null;
  const attempt = Number.isInteger(recovery.attempts) && recovery.attempts > 0
    ? recovery.attempts : null;
  if ((recovery.channelMode === "shared-fallback" || record.channelMode === "shared-fallback") && (record.channelMode !== recovery.channelMode
    || record.selectedChannelId !== recovery.channelId && record.channelFallback?.eventId !== recovery.planId)) return null;
  const failure = sharedRecoveryFailure(record, recordedFailure(recovery));
  if (!waitMs || !attempt || !valid(recovery.planId, UUID) || failure?.recovery !== "transient") return null;
  return { waitMs, attempt, error: failure.error, planId: recovery.planId, sessionId: activity.sessionId,
    updatedAt: activity.updatedAt, claim: claimOf(recovery) };
}

// The hook that recorded the failure is also the process that waits and resumes, so counting and
// waiting stay local: nothing polls, nothing schedules, and no model call decides anything. Reading
// a plan back from disk observes it; only the hook that created it is given one to act on.
export async function readResumePlan(root, identity) {
  const record = await readRecord(root, identity).catch(() => null);
  if (!record) return null;
  return planFrom(record, await readActivityFile(record).catch(() => null));
}

// The recorded claim must still be the same claim on the same attempt. A task that completed, was
// cancelled, reassigned or moved to another attempt while this hook waited takes its resume with it,
// and a store that cannot be read is treated as moved on rather than as permission to continue.
async function claimHolds(root, record, claim, deps) {
  if (claim === null) return true;
  const current = await windowClaim(root, record, deps);
  return current?.id === claim.id && current?.attempts === claim.attempts;
}

function recoveryLimitReached(record, startedAt, time, settings = record.recoverySettings) {
  const maxMinutes = settings?.maxMinutes ?? 0;
  return maxMinutes > 0 && timestamp(startedAt) && time - Date.parse(startedAt) >= maxMinutes * 60000;
}

function recoveryEpisodeStart(record, previous, sameRun, failure, event, at) {
  if (record.recover !== true || ["Stop", "SessionEnd", "PreToolUse"].includes(event)) return null;
  // Older pending plans have only the activity timestamp. Preserve that origin on the
  // first new hook; passive notices and the short recurrence window must not extend it.
  const prior = sameRun && timestamp(previous?.recoveryStartedAt
    ?? (previous?.recovery?.state === "waiting" ? previous.updatedAt : null));
  const enabledAt = timestamp(record.recoverySettings?.enabledAt);
  return prior && (!enabledAt || prior >= enabledAt) ? prior : failure?.recovery === "transient" ? at : null;
}

// Re-read after the wait instead of trusting the decision that was made before it, and consume the
// plan in the same locked step, so exactly one process can ever act on one plan. A person who
// continued the window, a newer failure, a session that ended, a run that was replaced, an opt-out
// and a Bridge claim that moved on all abandon this attempt.
export async function confirmResume(root, identity, plan, deps = {}) {
  if (!object(plan) || !valid(plan.planId, UUID)) return false;
  const found = await readRecord(root, identity).catch(() => null);
  if (!found) return false;
  if (found.channelMode === "shared-fallback" && !deps.sharedFallbackOwned) {
    const { confirmSharedFallbackResume } = await import("./terminals.mjs");
    return confirmSharedFallbackResume(root, identity, plan, deps);
  }
  const release = await acquireDirectoryLock(activityLockPath(found), { waitMs: 1500 })
    .catch(() => null);
  if (!release) return false;
  try {
    const record = await readRecord(root, identity).catch(() => null);
    if (!record || !["starting", "running"].includes(record.status)) return false;
    const activity = await readActivityFile(record).catch(() => null);
    const current = planFrom(record, activity);
    if (!current || current.planId !== plan.planId || current.sessionId !== plan.sessionId
      || current.attempt !== plan.attempt || !await claimHolds(root, record, current.claim, deps)) return false;
    const time = (deps.now ?? Date.now)();
    const policy = await hookRecoveryPolicy(root, record, activity, deps, true);
    if (policy.fallback?.code) { await cancelRecoveryPlan(record, activity, policy.fallback.code); return false; }
    if (!recoveryRuleAllowed(sharedRecoveryFailure(record, recordedFailure(activity.recovery)), policy.effective.errorRules, record.recoverySettings?.retryableErrors)) {
      await cancelRecoveryPlan(record, activity); return false;
    }
    if (recoveryLimitReached(record, activity.recoveryStartedAt ?? activity.updatedAt, time, policy.effective)) {
      await atomicWrite(activityPath(record), JSON.stringify({ ...activity,
        recovery: { state: "idle", attempts: current.attempt, code: "recovery_time_limit" } }) + "\n");
      return false;
    }
    // The owning hook already waited plan.waitMs. Recheck an extension made
    // after that plan was created, including a change between wait and consume.
    if (policy.effective.intervalSeconds * 1000 > plan.waitMs && resumeDelay(activity, policy.effective, time) > 0) return false;
    const claimedAt = new Date(time).toISOString();
    if (policy.fallback && !await deps.commitSharedFallback?.(record, policy.fallback)) return false;
    // The consumption mark, next to the plan it consumes. `updatedAt` stays where the last observed
    // event left it, so claiming a plan never reports activity that did not happen.
    await atomicWrite(activityPath(record), JSON.stringify({ ...activity,
      recoveryPolicyMemory: policy.memory,
      recovery: { ...activity.recovery, claimedAt } }) + "\n");
    return true;
  } finally { await release(); }
}

async function hookRecoveryPolicy(root, record, activity, deps, includeFallback = false) {
  // Ordinary command hooks only record activity. Load channel/config readers
  // when a failure actually needs a recovery decision.
  const { readRecoveryPolicy, effectiveRecoverySettings } = await import("./recovery-policy.mjs");
  const policy = await readRecoveryPolicy(root);
  const selected = record.channelSwitch?.runId === record.runId ? record.channelSwitch.channel : record.channel ?? record.recordedChannel;
  const channel = deps.recoveryChannel || (selected && selected.id === record.selectedChannelId)
    ? await (await import("./recovery-channel.mjs")).recoveryChannel(root, { terminal: record }, deps) : null;
  const current = effectiveRecoverySettings(record.recoverySettings, policy,
    channel, activity?.recoveryPolicyMemory);
  if (!includeFallback || record.channelMode !== "shared-fallback") return current;
  const { planSharedFallback } = await import("./shared-fallback.mjs");
  const fallback = await planSharedFallback(record, policy, current, { id: activity.recovery.planId,
    episodeStartedAt: activity.recoveryStartedAt ?? activity.updatedAt, at: new Date((deps.now ?? Date.now)()).toISOString() }, deps);
  return { ...current, effective: fallback?.effective ?? current.effective, fallback };
}
const resumeDelay = (activity, settings, time) => Math.max(0,
  Date.parse(activity.updatedAt) + Math.max(activity.recovery.waitMs, settings.intervalSeconds * 1000) - time);

async function cancelRecoveryPlan(record, activity, code = "recovery_rule_disabled") {
  await atomicWrite(activityPath(record), JSON.stringify({ ...activity,
    recovery: { state: "idle", attempts: activity.recovery.attempts, code } }) + "\n");
}

// Only the original failure hook owns this plan. Policy edits can extend its wait,
// but never consume a second attempt or replace the saved failure episode.
export async function remainingResumeWait(root, identity, plan, deps = {}) {
  const record = await readRecord(root, identity).catch(() => null);
  if (!record) return null;
  const release = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
  try {
    const currentRecord = await readRecord(root, identity), activity = await readActivityFile(currentRecord).catch(() => null), current = planFrom(currentRecord, activity);
    if (!current || current.planId !== plan.planId || current.sessionId !== plan.sessionId) return null;
    const time = (deps.now ?? Date.now)(), policy = await hookRecoveryPolicy(root, currentRecord, activity, deps, true);
    if (policy.fallback?.code) { await cancelRecoveryPlan(currentRecord, activity, policy.fallback.code); return null; }
    if (!recoveryRuleAllowed(sharedRecoveryFailure(currentRecord, recordedFailure(activity.recovery)), policy.effective.errorRules, currentRecord.recoverySettings?.retryableErrors)) {
      await cancelRecoveryPlan(currentRecord, activity); return null;
    }
    const waitMs = Math.max(activity.recovery.waitMs, policy.effective.intervalSeconds * 1000);
    if (JSON.stringify(activity.recoveryPolicyMemory) !== JSON.stringify(policy.memory) || waitMs !== activity.recovery.waitMs) {
      activity.recoveryPolicyMemory = policy.memory; activity.recovery.waitMs = waitMs;
      await atomicWrite(activityPath(currentRecord), JSON.stringify(activity) + "\n");
    }
    if (recoveryLimitReached(currentRecord, activity.recoveryStartedAt ?? activity.updatedAt, time, policy.effective)) return 0;
    return resumeDelay(activity, policy.effective, time);
  } finally { await release(); }
}

// The confirmed plan carries the checks and counters; the prompt carries no private input.
export const resumeReminder = () => "继续";

function portableHookScript(value) {
  const scripts = path.dirname(value), app = path.dirname(scripts), release = path.dirname(app);
  return path.basename(value) === "terminal-hook.mjs" && path.basename(scripts) === "scripts"
    && path.basename(app) === "app" && /^[0-9a-f]{20}$/i.test(path.basename(release))
    && path.basename(path.dirname(release)) === "releases";
}

async function sourceHookScript(value) {
  const scripts = path.dirname(value);
  if (path.basename(value) !== "terminal-hook.mjs" || path.basename(scripts) !== "scripts"
    || /^[\\/]{2}/.test(value) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(value))) return false;
  const manifest = path.join(path.dirname(scripts), "package.json");
  try {
    for (const file of [manifest, value]) {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > 65536 || pathKey(await realpath(file)) !== pathKey(file)) return false;
    }
    if (JSON.parse(await readFile(manifest, "utf8"))?.name !== "kelivo-project-context-mcp") return false;
    const source = await readFile(value, "utf8");
    return source.includes("../src/terminal-activity.mjs") && source.includes("observeTerminalEvent");
  } catch { return false; }
}

// Codex declares one shell-style command line instead of an argument array, so every
// path is quoted. Separators are normalized to avoid a trailing backslash escaping the quote.
function quoted(value) {
  const normalized = path.resolve(value).replaceAll("\\", "/");
  if (/["`$\x00-\x1f]/.test(normalized)) throw new Error("CLI Link Codex hooks require quotable absolute paths.");
  return `"${normalized}"`;
}

function codexCommand(record, script, executable) {
  return [quoted(executable), "--no-warnings", quoted(script), "--root", quoted(record.root),
    "--project", record.project, "--terminal-id", record.id].join(" ");
}

export async function trustCodexApprovalHooks(record, deps = {}) {
  // Lifecycle/inbox/recovery hooks also require native trust, including Full Access
  // launches. Only the exact handlers installed in this isolated home are trusted.
  if (record.agentType !== "codex") return;
  const command = codexCommand(record, deps.hookScript ?? hookScript, deps.nodeExecutable ?? process.execPath);
  const { trustCodexHooks } = await import("./codex-hook-trust.mjs");
  return trustCodexHooks(record, [command, `& ${command}`], deps);
}

const commandTokens = (command) => typeof command === "string"
  ? [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((token) => token[1] ?? token[2]) : [];

function registeredHookScript(hook, record, executable) {
  if (hook?.type !== "command") return null;
  const codex = record.agentType === "codex";
  const tokens = codex ? commandTokens(hook.command) : null;
  const command = codex ? tokens[0] : hook.command;
  const args = codex ? tokens.slice(1) : hook.args;
  if (!Array.isArray(args) || args[0] !== "--no-warnings" || !absolute(args[1]) || !absolute(command)
    || (pathKey(command) !== pathKey(executable) && !/^node(?:\.exe)?$/i.test(path.basename(command)))) return null;
  if (codex) {
    if (args.length !== 8 || hook.commandWindows !== "& " + hook.command || hook.args !== undefined) return null;
    try { return hook.command === codexCommand(record, args[1], command) ? args[1] : null; }
    catch { return null; }
  }
  if (args[2] !== "--root" || !absolute(args[3]) || pathKey(args[3]) !== pathKey(record.root)
    || args[4] !== "--project" || args[5] !== record.project || args[6] !== "--terminal-id" || args[7] !== record.id
    || args[8] !== "--run-id" || !valid(args[9], UUID)) return null;
  return args.length === 10 || (args.length === 11 && ["--inbox", "--image"].includes(args[10])) ? args[1] : null;
}

async function removeWindowHooks(hooks, record, script, executable) {
  const sources = new Map();
  for (const [name, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      const agent = record.agentType === "codex" ? "Codex" : "Claude";
      throw new Error(`Invalid ${agent} hook event settings.`);
    }
    const remaining = [];
    for (const group of groups) {
      if (!Array.isArray(group?.hooks)) { remaining.push(group); continue; }
      const kept = [];
      for (const hook of group.hooks) {
        const candidate = registeredHookScript(hook, record, executable);
        if (candidate) {
          if (pathKey(candidate) === pathKey(script) || portableHookScript(candidate)) continue;
          if (!sources.has(candidate)) sources.set(candidate, await sourceHookScript(candidate));
          if (sources.get(candidate)) continue;
        }
        kept.push(hook);
      }
      if (kept.length) remaining.push({ ...group, hooks: kept });
    }
    hooks[name] = remaining;
  }
}

async function installCodexHooks(record, script, executable) {
  const command = codexCommand(record, script, executable);
  await mkdir(record.homeDirectory, { recursive: true });
  const release = await acquireDirectoryLock(path.join(record.homeDirectory, ".bridge-hook-settings.lock"), { waitMs: 3000 });
  try {
    // Bridge owns only this isolated CODEX_HOME. User and project hooks live in their own
    // layers and are never read or rewritten here.
    const hooksPath = path.join(record.homeDirectory, "hooks.json");
    const original = await readFile(hooksPath, "utf8").catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    const document = original === null ? {} : JSON.parse(original);
    if (!object(document) || (document.hooks !== undefined && !object(document.hooks))) throw new Error("Invalid Codex hook settings.");
    const hooks = { ...(document.hooks ?? {}) };
    await removeWindowHooks(hooks, record, script, executable);
    for (const event of codexEvents) {
      hooks[event] = [...(hooks[event] ?? []), { hooks: [{ type: "command", command, statusMessage: `CLI Link · ${event}`,
        commandWindows: `& ${command}`, timeout: event === "PermissionRequest" && panelApprovalsEnabled(record)
          ? APPROVAL_HOOK_TIMEOUT_S : codexFastEvents.has(event) ? 3 : LIFECYCLE_TIMEOUT_S }] }];
    }
    const content = JSON.stringify({ ...document, hooks }, null, 2) + "\n";
    if (content !== original) await atomicWrite(hooksPath, content);
    return { installed: true, settingsPath: hooksPath, events: [...codexEvents] };
  } finally { await release(); }
}

export async function installTerminalHooks(record, deps = {}) {
  const agent = supported(record);
  if (!agent) return { installed: false, reason: "unsupported_agent" };
  const identity = { project: record.project, terminalId: record.id, runId: record.runId };
  if (!validIdentity(identity) || !validRecord(record, identity) || !absolute(record.root)) {
    throw new Error("Invalid CLI Link terminal hook identity.");
  }
  const script = deps.hookScript ?? hookScript;
  const executable = deps.nodeExecutable ?? process.execPath;
  if (!absolute(script) || !absolute(executable)) throw new Error("CLI Link terminal hooks require absolute executable and script paths.");
  if (record.agentType === "codex") return installCodexHooks(record, script, executable);
  if (record.agentType === "antigravity") {
    const { installAntigravityHooks } = await import("./antigravity-terminal.mjs");
    return installAntigravityHooks(record, { hookScript: script, nodeExecutable: executable });
  }
  await mkdir(record.homeDirectory, { recursive: true });
  const release = await acquireDirectoryLock(path.join(record.homeDirectory, ".bridge-hook-settings.lock"), { waitMs: 3000 });
  try {
    const settingsPath = path.join(record.homeDirectory, "settings.json");
    const original = await readFile(settingsPath, "utf8").catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    const settings = original === null ? {} : JSON.parse(original);
    if (!object(settings) || (settings.hooks !== undefined && !object(settings.hooks))) throw new Error("Invalid Claude hook settings.");
    const hooks = { ...(settings.hooks ?? {}) };
    await removeWindowHooks(hooks, record, script, executable);
    const base = { type: "command", command: executable, args: ["--no-warnings", script,
      "--root", path.resolve(record.root), "--project", record.project, "--terminal-id", record.id, "--run-id", record.runId] };
    // Only the failure event can ever resume, and only when this window opted in. That one handler
    // needs `asyncRewake`, and a timeout that outlasts the wait because Claude Code still enforces
    // `timeout` on an asyncRewake hook. Activity handlers stay synchronous; the separate SessionStart
    // helper below can finish /clear adoption after a short handler loses the terminal lock.
    const handlerFor = (event) => event === "StopFailure" && record.recover === true
      ? { ...base, asyncRewake: true, timeout: Math.max(RESUME_HOOK_TIMEOUT_S, recoveryWaitMs(record.recoverySettings) / 1000 + 5) }
      : { ...base, timeout: event === "PermissionRequest" && panelApprovalsEnabled(record) ? APPROVAL_HOOK_TIMEOUT_S : LIFECYCLE_TIMEOUT_S };
    for (const event of events) {
      const group = { ...(event === "Notification" ? { matcher: [...notificationTypes].join("|") } : {}), hooks: [handlerFor(event)] };
      hooks[event] = [...(hooks[event] ?? []), group];
    }
    // Image processing has its own Read-only handler and budget. Ordinary activity
    // hooks keep their short foreground budget and never load a native image codec.
    hooks.PostToolUse.push({ matcher: "^Read$", hooks: [{ ...base, args: [...base.args, "--image"], timeout: 15 }] });
    const receiving = record.autoReceive === true;
    for (const event of ["SessionStart", ...(receiving ? ["Stop"] : [])]) hooks[event].push({ hooks: [{ ...base,
      args: [...base.args, "--inbox"], ...(receiving
        ? { asyncRewake: true, timeout: INBOX_HOOK_TIMEOUT_S }
        : { async: true, timeout: CLEAR_ADOPTION_WINDOW_MS / 1000 + 5 }) }] });
    if (receiving) {
      // Native settings reload can rearm a lost idle listener in the same run.
      // The usual singleton and wake receipts still suppress duplicate delivery.
      hooks.ConfigChange = [...(hooks.ConfigChange ?? []), { matcher: "user_settings", hooks: [{ ...base,
        args: [...base.args, "--inbox"], asyncRewake: true, timeout: INBOX_HOOK_TIMEOUT_S }] }];
    }
    const content = JSON.stringify({ ...settings, hooks }, null, 2) + "\n";
    if (content !== original) await atomicWrite(settingsPath, content);
    return { installed: true, settingsPath, events: [...events, ...(record.autoReceive === true ? ["ConfigChange"] : [])] };
  } finally { await release(); }
}

export const workflowReadFailureCode = error => error?.code === "LOCK_BUSY" ? "workflow_locked" : "workflow_unavailable";

// The claim to pin a resume to: the one Bridge task this window is executing right now. No claim is
// the ordinary case for a CLI someone is using by hand. Only a successful read can establish that
// case (null); unreadable or inconsistent claims return undefined and cannot authorize a resume.
export async function windowClaim(root, record, deps, known, onFailure) {
  const { readWorkflowProjection, selectTasks } = await import("./workflow.mjs");
  const { inboxTasks } = await import("./channel-inbox.mjs");
  let tasks;
  try { tasks = known ?? await terminalTasks(root, record, { ...deps,
    listTasks: deps.listTasks ?? ((root, project) => readWorkflowProjection(root, project, state => selectTasks(state.tasks), { metadataOnly: true, readOnlySelection: true })) }); }
  catch (error) {
    onFailure?.(workflowReadFailureCode(error));
    return undefined;
  }
  if (await blockedHandoffForRun(root, record, tasks, deps.journalRoot)) {
    onFailure?.("handoff_review_required");
    return undefined;
  }
  const assigned = tasks.filter(task => task.status === "in_progress" && task.assignedAgentId === record.agentId);
  const mine = (await inboxTasks(root, assigned, record, deps)).filter(task => task.status === "in_progress");
  if (mine.length === 0) return null;
  const task = mine[0];
  if (mine.length !== 1 || task.execution?.agentId !== record.agentId || task.execution.attempt !== task.attempts
    || !Number.isInteger(task.attempts) || task.attempts <= 0
    || task.run && (task.run.terminalId !== record.id || task.run.runId !== record.runId)) {
    onFailure?.("claim_inconsistent");
    return undefined;
  }
  return { id: task.id, attempts: task.attempts };
}

async function contextAfterSessionReset(root, record, event, tasks, deps) {
  const cleared = record.agentType === "claude" && event.hook_event_name === "SessionStart"
    && event.source === "clear" && record.nativeSessionSource === "claude_clear";
  if (!compactedSession(event) && !cleared) return null;
  const claim = await windowClaim(root, record, deps, tasks);
  if (!claim) return null;
  const task = tasks.find((item) => item.id === claim.id);
  if (task.run && (task.run.terminalId !== record.id || task.run.runId !== record.runId)) return null;
  const input = JSON.stringify({ project: record.project, taskId: claim.id });
  return `CLI Link task context after native ${cleared ? "/clear" : "compaction"}. Read cli_link_get_task(${input}). `
    + `Continue in its saved workspace only while in_progress for ${record.agentId} on attempt ${claim.attempts}. `
    + "Use cli_link_get_handoff if the run or checkpoint is unclear. Receive queued instructions, keep the attempt budget and do not claim again.";
}

export async function handleTerminalHook(root, identity, event, deps = {}) {
  return (await observeTerminalEvent(root, identity, event, deps)).output;
}

// PostToolUse runs after the original Read permission check. Transform its returned
// bytes only, keeping file access, native session ownership and activity independent.
export async function transformTerminalImage(root, identity, event, deps = {}) {
  if (!absolute(root) || !validIdentity(identity) || !object(event) || event.agent_id || event.agent_transcript_path
    || !absolute(event.cwd) || event.hook_event_name !== "PostToolUse" || event.tool_name !== "Read"
    || event.tool_response?.type !== "image") return {};
  const record = await readRecord(root, identity);
  if (record?.agentType !== "claude" || !ownedSession(record, event.session_id)) return {};
  if (!await inObservedDirectory(event.cwd, record.cwd)) {
    let tasks;
    try {
      tasks = await terminalTasks(root, record, deps.listTasks ? deps : {
        listTasks: async () => (await lifecycle.readWorkflowSnapshot(root, record.project, { waitMs: 750, metadataOnly: true })).tasks });
    } catch { return {}; }
    if (!await inPreparedTaskDirectory(event.cwd, tasks)) return {};
  }
  const { compressClaudeReadImage } = await import("./claude-image-hook.mjs");
  const updatedToolOutput = await compressClaudeReadImage(event.tool_response);
  if (!updatedToolOutput) return {};
  const current = await readRecord(root, identity);
  if (current?.agentType !== "claude" || !ownedSession(current, event.session_id)
    || pathKey(current.cwd) !== pathKey(record.cwd)) return {};
  return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput } };
}

// On Windows every workflow read waits for the writer lock, so LOCK_BUSY is ordinary contention.
// Only the reads and lock waits made before a wake is requested are tagged; a tagged LOCK_BUSY
// returns the wait to its next poll. Any other error, or a failed receipt write, still ends the wait.
const BUSY = Symbol("busy");
const busy = error => { throw error?.code === "LOCK_BUSY" ? BUSY : error; };

// Runs inside Claude's own hook. With autoReceive off, SessionStart has a non-waking async
// helper solely for /clear adoption. Waiting spends no model turns and never types into a TUI,
// claims work, acknowledges mail, or retries an API failure.
export async function waitForTerminalInbox(root, identity, event, deps = {}) {
  const { listTasks, readMessages } = await import("./workflow.mjs");
  const { composeChannelNotification, inboxTasks, selectInboxEvents } = await import("./channel-inbox.mjs");
  if (!absolute(root) || !validIdentity(identity) || !object(event) || event.agent_id || event.agent_transcript_path
    || !["SessionStart", "Stop", "ConfigChange"].includes(event.hook_event_name) || !absolute(event.cwd)) return null;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const starting = await readRecord(root, identity);
  if (!starting || starting.agentType !== "claude") return null;
  const adoptionOnly = starting.autoReceive !== true;
  if (adoptionOnly && (event.hook_event_name !== "SessionStart" || event.source !== "clear")) return null;
  const deadline = now() + (adoptionOnly
    ? Math.min(deps.waitMs ?? CLEAR_ADOPTION_WINDOW_MS, CLEAR_ADOPTION_WINDOW_MS)
    : deps.waitMs ?? 86400000);
  // Attempts share one deadline and interval and each starts from fresh reads.
  // An attempt that returns undefined polls again; any other result settles the wait.
  const poll = async attempt => {
    while (now() < deadline) {
      const result = await attempt().catch(error => { if (error === BUSY) return undefined; throw error; });
      if (result !== undefined) return result;
      await sleep(deps.pollMs ?? 3000);
    }
    return null;
  };
  const cwd = pathKey(event.cwd);
  const initial = await poll(async () => {
    // Either SessionStart hook may run first after /clear; adoption is idempotent under the terminal lock.
    await adoptClearedSession(root, identity, event, deps).catch(busy);
    if (adoptionOnly) return null;
    const record = await readRecord(root, identity);
    if (!record || record.agentType !== "claude" || record.autoReceive !== true || !ownedSession(record, event.session_id)) return null;
    if (event.hook_event_name === "ConfigChange" && (event.source !== "user_settings"
      || event.file_path !== undefined && (!absolute(event.file_path)
        || pathKey(event.file_path) !== pathKey(path.join(record.homeDirectory, "settings.json"))))) return null;
    if (!await inObservedDirectory(cwd, record.cwd)
      && !await inPreparedTaskDirectory(cwd, await terminalTasks(root, record, deps).catch(busy))) return null;
    if (event.hook_event_name === "SessionStart" && record.launchTaskId) {
      const startup = (await (deps.listTasks ?? listTasks)(root, record.project).catch(busy)).find(task => task.id === record.launchTaskId);
      if (startup?.status === "pending") return null; // The launch prompt already delivers this task.
    }
    return record;
  });
  if (!initial) return null;
  const release = await acquireDirectoryLock(path.join(initial.homeDirectory, `.bridge-inbox-${identity.runId}.lock`), { waitMs: 0 })
    .catch(error => { if (error.code === "LOCK_BUSY") return null; throw error; });
  if (!release) return null;
  const receiptPath = path.join(initial.homeDirectory, "bridge-inbox-wake.json");
  const read = deps.readMessages ?? readMessages;
  try {
    const saved = await readFile(receiptPath, "utf8").then(JSON.parse).catch(error => {
      if (error.code === "ENOENT") return null; throw error;
    });
    const notified = new Set(saved?.runId === identity.runId && saved?.sessionId === event.session_id ? saved.keys : []);
    return await poll(async () => {
      const record = await readRecord(root, identity);
      if (!record || record.autoReceive !== true || !ownedSession(record, event.session_id)
        || !["starting", "running"].includes(record.status)) return null;
      if (record.status === "running" && !(deps.isAlive ?? isProcessAlive)(record.cliPid)) return null;
      const activity = await readActivityFile(record);
      if (activity && ["error", "needs_input", "exited"].includes(activity.phase)) return null;
      if (activity?.phase === "idle") {
        const tasks = await inboxTasks(root, await (deps.listTasks ?? listTasks)(root, record.project).catch(busy), record, deps);
        const automaticAfter = automaticDeliveryAfter(now());
        const scope = { project: record.project, toAgentId: record.agentId, includeBroadcast: false, automaticAfter,
          excludeStaleReplyNotices: true, targetSessionId: event.session_id };
        const ids = [...notified].filter(key => key.startsWith("message:")).map(key => key.slice(8));
        const remembered = [];
        for (let i = 0; i < ids.length; i += 100) remembered.push(...await read(root, { ...scope, messageIds: ids.slice(i, i + 100), limit: 100 }).catch(busy));
        const messages = [...remembered, ...await read(root, { ...scope, excludeMessageIds: ids, limit: 50 }).catch(busy)];
        const eligible = selectInboxEvents({ tasks, messages, agentId: record.agentId, automaticAfter });
        const liveKeys = new Set(eligible.map(item => item.key));
        for (const key of notified) if (!liveKeys.has(key)) notified.delete(key);
        const fresh = eligible.filter(item => !notified.has(item.key)).slice(0, 512 - notified.size);
        if (fresh.length) {
          const notice = composeChannelNotification(fresh, { ...identity, agentId: record.agentId });
          const activityLock = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 }).catch(busy);
          try {
            const current = await readRecord(root, identity);
            const latest = current && await readActivityFile(current);
            if (!current || current.autoReceive !== true || !ownedSession(current, event.session_id)
              || current.status !== "running" || !(deps.isAlive ?? isProcessAlive)(current.cliPid)
              || latest?.phase !== "idle" || latest.updatedAt !== activity.updatedAt) return null;
            // A completed task may still own this cwd; a later reassignment must not keep its hook armed.
            if (!await inObservedDirectory(cwd, current.cwd)
              && !await inPreparedTaskDirectory(cwd, await terminalTasks(root, current, deps).catch(busy))) return null;
            for (const item of notice.events) notified.add(item.key);
            await atomicWrite(receiptPath, JSON.stringify({ runId: identity.runId, sessionId: event.session_id,
              keys: [...notified], requestedAt: new Date(now()).toISOString() }) + "\n");
            return notice.content + `\nUse project ${record.project}, your agentId ${record.agentId}. Only read and act within the user's existing authorization. New result mail does not transfer product ownership. Acknowledge after reading; do not send an acknowledgement message back just to acknowledge one.`;
          } finally { await activityLock(); }
        }
      }
    });
  } finally { await release(); }
}

function matchesApproval(activity, input) {
  return activity?.runId === input.runId && activity?.sessionId === input.sessionId
    && activity?.approval?.id === input.approvalId && activity.approval.sessionId === input.sessionId;
}

function approvalStillWaiting(record, activity, deps) {
  const approval = activity?.approval, alive = deps.isAlive ?? isProcessAlive;
  return record && panelApprovalsEnabled(record) && ["starting", "running"].includes(record.status)
    && activity?.phase === "needs_input" && activity?.event === "PermissionRequest"
    && ownedSession(record, activity.sessionId) && publicApproval(approval)
    && Date.parse(approval.expiresAt) > (deps.now ?? Date.now)()
    && alive(approval.hookPid) && alive(record.cliPid);
}

function validateApprovalInput(root, input) {
  if (!absolute(root) || !validIdentity(input) || !valid(input.sessionId, UUID) || !valid(input.approvalId, UUID))
    throw approvalError("invalid_approval_request");
}

export async function readNativeApproval(root, input, deps = {}) {
  validateApprovalInput(root, input);
  const record = await readRecord(root, input);
  const activity = record && await readActivityFile(record);
  if (!matchesApproval(activity, input) || !approvalStillWaiting(record, activity, deps)
    || activity.approval.state !== "pending") throw approvalError();
  return { ...publicApproval(activity.approval), terminalId: record.id, runId: record.runId,
    tool: activity.tool, cwd: activity.approval.cwd, preview: activity.approval.preview,
    canAllow: activity.approval.canAllow === true };
}

export async function respondNativeApproval(root, input, deps = {}) {
  validateApprovalInput(root, input);
  if (!valid(input.requestId, ID) || !["allow", "deny", "native"].includes(input.choice))
    throw approvalError("invalid_approval_request");
  const found = await readRecord(root, input);
  if (!found) throw approvalError();
  const release = await acquireDirectoryLock(activityLockPath(found), { waitMs: 1500 });
  try {
    const record = await readRecord(root, input), activity = record && await readActivityFile(record);
    if (!matchesApproval(activity, input)) throw approvalError();
    const approval = activity.approval;
    if (approval.state !== "pending") {
      if (approval.requestId === input.requestId && approval.choice === input.choice)
        return { action: "decision_saved", duplicate: true };
      throw approvalError("approval_already_answered");
    }
    if (!approvalStillWaiting(record, activity, deps)) throw approvalError();
    if (input.choice === "allow" && !approval.canAllow) throw approvalError("approval_native_required");
    approval.state = "decided"; approval.choice = input.choice; approval.requestId = input.requestId;
    // The panel records only a decision. It is not an execution or delivery receipt.
    delete approval.preview;
    await atomicWrite(activityPath(record), JSON.stringify(activity) + "\n");
    return { action: "decision_saved", duplicate: false };
  } finally { await release(); }
}

async function releaseApprovalPreview(record, input, deps, onlyStale = false) {
  const release = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
  try {
    const activity = await readActivityFile(record, { includePreviousIdentities: onlyStale });
    if (!matchesApproval(activity, input) || !["pending", "decided"].includes(activity.approval.state)
      || !onlyStale && activity.approval.hookPid !== (deps.hookPid ?? process.pid)
      || onlyStale && !staleApproval(activity, deps)) return;
    delete activity.approval.preview;
    activity.approval.canAllow = false;
    activity.approval.state = "native";
    await atomicWrite(activityPath(record), JSON.stringify(activity) + "\n");
  } finally { await release(); }
}

function staleApproval(activity, deps) {
  if (!publicApproval(activity?.approval)) return false;
  const alive = deps.isAlive ?? isProcessAlive;
  // A monitor can hold an older launch record. Only this request's deadline or dead
  // hook proves it abandoned; live hooks handle lifecycle changes in their finally.
  return Date.parse(activity.approval.expiresAt) <= (deps.now ?? Date.now)() || !alive(activity.approval.hookPid);
}

// The existing local monitor also cleans previews if a hook was killed before its finally ran,
// including when a subsequent launch failed before replacing the old activity file.
async function approvalFileVersion(file) {
  const value = await lstat(file, { bigint: true }).catch(error => error.code === "ENOENT" ? "missing" : null);
  if (value === "missing") return value;
  return value?.isFile() && value.ino > 0n && typeof value.mtimeNs === "bigint" && typeof value.ctimeNs === "bigint"
    ? [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":") : null;
}

export async function clearStaleNativeApproval(record, deps = {}, quietFiles = null) {
  const file = activityPath(record), key = `${record.project}:${record.id}`;
  const before = quietFiles ? await approvalFileVersion(file) : null, cached = quietFiles?.get(key);
  if (before === "missing") { quietFiles.delete(key); return; }
  if (before && cached?.file === file && cached.version === before) return;
  quietFiles?.delete(key);
  const activity = await readActivityFile(record, { includePreviousIdentities: true });
  if (!activity?.approval || !["pending", "decided"].includes(activity.approval.state)) {
    // Retain only the version of a validated file without a waiting approval.
    // Pending/decided requests, their deadlines and hook processes stay fresh;
    // no approval preview or activity payload is retained by the monitor.
    if (activity && before && before === await approvalFileVersion(file)) {
      quietFiles.set(key, { file, version: before });
      if (quietFiles.size > 512) quietFiles.delete(quietFiles.keys().next().value);
    }
    return;
  }
  if (!staleApproval(activity, deps)) return;
  await releaseApprovalPreview(record, { runId: activity.runId, sessionId: activity.sessionId,
    approvalId: activity.approval.id }, deps, true);
}

// The synchronous PermissionRequest hook is the only process that can consume its decision.
// Every new lifecycle event replaces it; timeouts/errors return {} to the native approval UI.
export async function waitForNativeApproval(root, identity, pending, deps = {}) {
  const input = { ...identity, sessionId: pending.sessionId, approvalId: pending.id };
  validateApprovalInput(root, input);
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const found = await readRecord(root, input);
  if (!found) return {};
  try {
    while ((deps.now ?? Date.now)() < Date.parse(pending.expiresAt)) {
      const release = await acquireDirectoryLock(activityLockPath(found), { waitMs: 1500 });
      try {
        const record = await readRecord(root, input), activity = record && await readActivityFile(record);
        if (!matchesApproval(activity, input) || !approvalStillWaiting(record, activity, deps)
          || activity.approval.hookPid !== (deps.hookPid ?? process.pid)) return {};
        const approval = activity.approval;
        if (["consumed", "native"].includes(approval.state)) return {};
        if (approval.state === "decided") {
          approval.state = approval.choice === "native" ? "native" : "consumed";
          await atomicWrite(activityPath(record), JSON.stringify(activity) + "\n");
          if (!["allow", "deny"].includes(approval.choice)) return {};
          return { hookSpecificOutput: { hookEventName: "PermissionRequest",
            decision: { behavior: approval.choice, ...(approval.choice === "deny" ? { message: "Denied in CLI Link." } : {}) } } };
        }
      } finally { await release(); }
      await sleep(deps.pollMs ?? 300);
    }
    return {};
  } finally {
    // Keep the original run/session/request binding. A later request or lifecycle event
    // must survive this hook returning, including after a timeout, read error or run change.
    await releaseApprovalPreview(found, input, deps).catch(() => {});
  }
}

// Claude's /clear ends the current native session and starts a new one in the same process: the
// old session's SessionEnd (reason "clear") and the new session's SessionStart (source "clear")
// arrive in that order, under a session ID this record has never seen. Without this step every
// later hook from the new session is rejected as foreign, so the window stays "exited" and loses
// reminders, inbox wakes and recovery. Only that exact, recent pair from this run moves the record
// to the new session; the old ID stays listed as a previous conversation of this window.
async function adoptClearedSession(root, identity, event, deps) {
  if (event.hook_event_name !== "SessionStart" || event.source !== "clear" || !valid(event.session_id, UUID)) return false;
  const found = await readRecord(root, identity);
  if (!found || found.agentType !== "claude") return false;
  if (expectedSession(found) === event.session_id) return true;
  if (array(found.previousNativeSessionIds).includes(event.session_id)) return false;
  const release = await acquireDirectoryLock(path.join(root, ".runtime", "terminals", identity.project, ".lock"), { waitMs: 1500 });
  try {
    const record = await readRecord(root, identity);
    if (!record || record.agentType !== "claude") return false;
    const old = expectedSession(record);
    if (old === event.session_id) return true;
    if (array(record.previousNativeSessionIds).includes(event.session_id)) return false;
    const previous = await readActivityFile(record, { includePreviousIdentities: true });
    const nowMs = (deps.now ?? Date.now)();
    const endedAt = timestamp(previous?.updatedAt) ? Date.parse(previous.updatedAt) : NaN;
    if (previous?.runId !== record.runId || previous.sessionId !== old || previous.event !== "SessionEnd"
      || previous.endReason !== "clear" || !(nowMs - endedAt >= 0 && nowMs - endedAt < CLEAR_ADOPTION_WINDOW_MS)) return false;
    const cwd = pathKey(event.cwd);
    if (!await inObservedDirectory(cwd, record.cwd)
      && !await inPreparedTaskDirectory(cwd, await terminalTasks(root, record, deps))) return false;
    const at = new Date(nowMs).toISOString();
    record.previousNativeSessionIds = [...new Set([...array(record.previousNativeSessionIds), old])];
    record.nativeSessionId = event.session_id;
    record.nativeSessionSource = "claude_clear";
    record.history = [...array(record.history), { event: "native_session_cleared", at, previousNativeSessionId: old }];
    record.revision = Number.isInteger(record.revision) ? record.revision + 1 : 1;
    record.updatedAt = at;
    await atomicWrite(path.join(root, ".runtime", "terminals", record.project, `${record.id}.json`), JSON.stringify(record) + "\n");
    return true;
  } finally { await release(); }
}

// The hook entry records the event and returns only the plans this call created.
// A rejected event returns no plan, so nothing it does can pick up a plan that
// belongs to another run, session, subagent or directory.
export function observeTerminalEvent(root, identity, event, deps = {}) {
  return observeActivity(root, identity, event, deps, () => lifecycle);
}

async function observeLifecycle({ root, record, agent, event, previous, at, nativeEventId, sameRun,
  deps, feedbackAvailable, feedbackDeps, tasks }) {
  // Only a StopFailure carries an API-error type, and only an agent that has that event can ever
  // record one. Earlier failures are carried through the same window the reader applies, so the
  // panel can see that interruptions keep recurring rather than only the latest one.
  const policy = agent.failures && event.hook_event_name === "StopFailure"
    ? await hookRecoveryPolicy(root, record, previous, deps) : null;
  requireHookTime();
  const effectiveSettings = policy?.effective ?? record.recoverySettings;
  const failure = agent.failures && event.hook_event_name === "StopFailure"
    ? classifyFailure(event.error, event.error_details, normalizeRecoveryRules(effectiveSettings?.errorRules, record.recoverySettings?.retryableErrors)) : null;
  const passiveIdle = event.hook_event_name === "Notification" && event.notification_type === "idle_prompt";
  const priorNonRetryableFailure = agent.failures && passiveIdle && sameRun && previous?.phase === "error" && object(previous.failure)
    ? recordedFailure(previous.failure) : null;
  const retainedFailure = priorNonRetryableFailure && priorNonRetryableFailure.recovery !== "transient" ? priorNonRetryableFailure : null;
  const activeFailure = failure ?? retainedFailure;
  const repeatedPolicyHook = event.turn_id == null && event.executionNum == null
    && previous?.runId === record.runId && previous.sessionId === event.session_id && previous.event === "StopFailure"
    && previous.failure?.policyCode === failure?.policyCode;
  const policyIncidentId = failure?.policyCode ? repeatedPolicyHook && previous.policyIncidentId
    || `${event.session_id}:${event.turn_id ?? event.executionNum ?? at}:${failure.policyCode}` : null;
  if (policyIncidentId) {
    const policyChannel = policy?.channel ?? null;
    const { recordGuardIncident } = await import("./guard-incidents.mjs");
    await recordGuardIncident(root, {
      client: record.agentType === "claude" ? "claude" : "antigravity-cli", windowId: record.id, title: record.title,
      sessionId: event.session_id, sourceId: policyIncidentId, nativeEventId,
      turnId: typeof event.turn_id === "string" ? event.turn_id : null, at, code: failure.policyCode, reason: failure.policyReason,
      channel: policyChannel, channelSource: "observed" }, deps);
  }
  const carried = agent.failures ? recentFailures(previous?.recentFailures, Date.parse(at)) : [];
  const recent = (failure ? [...carried, { ...failure, at }] : carried).slice(-MAX_RECENT_FAILURES);
  // Recovery is opt-in per window. A record that never asked for it gains no key here and behaves
  // exactly as before, and an old run's counters are never inherited by the run that replaced it.
  const planId = failure && record.recover === true ? (deps.planId ?? randomUUID)() : null;
  const retryFailure = sharedRecoveryFailure(record, failure);
  const recoveryStartedAt = agent.failures ? recoveryEpisodeStart(record, previous, sameRun, retryFailure, event.hook_event_name, at) : null;
  let recovery = agent.failures ? planRecovery({ enabled: record.recover === true, failure: retryFailure, recent, previous,
    sameRun, waitMs: recoveryWaitMs(effectiveSettings),
    passive: passiveIdle, planId }) : undefined;
  if (recovery?.state === "waiting" && failure && !recoveryRuleAllowed(retryFailure, effectiveSettings?.errorRules, record.recoverySettings?.retryableErrors))
    recovery = { state: "idle", attempts: recovery.attempts - 1, code: "recovery_rule_disabled" };
  if (recovery?.state === "waiting" && recovery.planId === planId && record.channelMode === "shared-fallback")
    Object.assign(recovery, { channelMode: record.channelMode, channelId: record.selectedChannelId });
  if (recovery && event.hook_event_name === "PreToolUse") recovery = { state: "idle", attempts: 0 };
  // Compaction only reports lifecycle; it never creates a wake or resets the recovery deadline.
  // PreCompact already abandons a pending plan through the ordinary event path.
  if (completedCompaction(event) && recovery) recovery = { state: "idle", attempts: recovery.attempts };
  if (recovery && (!retryFailure || retryFailure.recovery === "transient") && recoveryLimitReached(record, recoveryStartedAt, Date.parse(at), effectiveSettings))
    recovery = { state: "idle", attempts: recovery.attempts - (planId && recovery.planId === planId ? 1 : 0), code: "recovery_time_limit" };
  // A plan is new only when this event created it; a carried-through plan keeps its own identity.
  const planned = Boolean(planId) && recovery?.state === "waiting" && recovery.planId === planId;
  const claim = planned ? feedbackAvailable ? await windowClaim(root, record, feedbackDeps, tasks) : undefined : null;
  // Keep the failure observation, but a plan whose ownership could not be established neither
  // waits nor spends a resume. A later event may try again after the store or claim is repaired.
  if (planned && claim === undefined) recovery = { state: "idle", attempts: recovery.attempts - 1 };
  const approval = event.hook_event_name === "PermissionRequest" && panelApprovalsEnabled(record)
    ? newApproval(event, at, deps) : null;
  return {
    planned, retainedFailure, approval: approval ? publicApproval(approval) : null,
    fields: {
      ...(policyIncidentId ? { policyIncidentId } : {}),
      ...(agent.failures ? { failure: activeFailure, recentFailures: recent,
        recoveryPolicyMemory: policy?.memory ?? previous?.recoveryPolicyMemory ?? null,
        ...(recoveryStartedAt ? { recoveryStartedAt } : {}),
        ...(recovery ? { recovery: claim ? { ...recovery, claim } : recovery } : {}) } : {}),
      ...(approval ? { approval } : {}),
    },
  };
}

export const lifecycle = { adoptClearedSession, contextAfterSessionReset, observeLifecycle, planFrom,
  readWorkflowSnapshot: async (...args) => (await import("./workflow.mjs")).readWorkflowSnapshot(...args) };

// Convert the native camelCase contract before entering the shared activity and
// recovery path. The process token excludes late hooks from a replaced process.
export async function observeAntigravityEvent(root, identity, name, input, deps = {}) {
  if (!absolute(root) || !validIdentity(identity)) return { output: {}, resume: null };
  const record = await readRecord(root, identity);
  if (record?.agentType !== "antigravity" || !record.nativeProcessToken
    || record.nativeProcessToken !== (deps.nativeProcessToken ?? process.env.CLI_LINK_NATIVE_PROCESS_TOKEN)) return { output: {}, resume: null };
  const { antigravityHookEvent, antigravityHookOutput } = await import("./antigravity-terminal.mjs");
  const event = antigravityHookEvent(record, name, input);
  if (!event) return { output: {}, resume: null };
  event.nativeStartAt = record.nativeProcessStartedAt;
  event.nativeProcessToken = record.nativeProcessToken;
  const result = await observeTerminalEvent(root, identity, event, deps);
  return { ...result, output: antigravityHookOutput(name, result.output) };
}
