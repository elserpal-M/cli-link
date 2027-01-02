import { controlledCodexRun, manualStopHeld, ownedIdleHandoffTurn } from "./codex-live-control.mjs";
import { ownsLocalHandoff, terminalHandoffOwner, quietHandoffActivity, settledHandoffTurn } from "./codex-handoff-parity.mjs";
import { currentCheckpointSequence } from "./workflow-metadata.mjs";
import { evaluateSessionHandoffThreshold, nativeHandoffMetrics, normalizeHandoffSettings, normalizeHandoffThresholds } from "./codex-session-metrics.mjs";

// Separate commit-time checks: discovering a candidate never authorizes a stop.
export { verifyHandoffConfigParity, evaluateFirstTurnCircuitBreaker, evaluatePreStopGuard } from "./codex-handoff-parity.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTO_REQUEST = /^auto-handoff-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AUTO_LIMIT = 8;
const waitStates = new Set(["running", "waiting_for_retry", "waiting_for_turn", "waiting_for_user", "waiting_for_session", "unavailable"]);
const transitionStates = new Set(["queued", "stopping", "starting"]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const deny = reason => ({ eligible: false, reason });
const sameSession = (proof, record) => proof?.terminalId === record.id && proof.runId === record.runId
  && proof.sessionId === record.nativeSessionId;

function unresolvedDelivery(record) {
  const inbox = record.codexInbox;
  const received = new Set();
  for (const [id, receipt] of Object.entries(inbox?.receipts ?? {})) {
    if (inbox.sessionId !== record.nativeSessionId || !UUID.test(id) || id !== receipt?.clientUserMessageId
      || receipt.receiptProtocol !== "native_client_id" || receipt.state !== "received"
      || !UUID.test(receipt.receivedTurnId ?? "") || !UUID.test(receipt.receivedItemId ?? "")
      || !Array.isArray(receipt.eventKeys) || !receipt.eventKeys.length) return true;
    for (const key of receipt.eventKeys) received.add(key);
  }
  if (Object.entries(inbox?.deliveries ?? {}).some(([key, state]) => state !== "not_sent"
    && (state !== "queued" || !received.has(key)))) return true;
  const recovery = record.codexRecovery, attempt = recovery?.lastAttempt;
  // Recovery stores its confirmed native receipt on the queued attempt itself.
  return Boolean(attempt && attempt.state !== "not_sent" && (attempt.state !== "queued"
    || recovery.runId !== record.runId || recovery.sessionId !== record.nativeSessionId
    || attempt.receiptProtocol !== "native_client_id" || !UUID.test(attempt.clientUserMessageId ?? "")
    || !UUID.test(attempt.turnId ?? "") || attempt.turnId === attempt.receivedTurnId
    || !UUID.test(attempt.receivedTurnId ?? "") || !UUID.test(attempt.receivedItemId ?? "")));
}

function taskHandoff(record, work, turn) {
  if (work?.project !== record.project || !Array.isArray(work.tasks) || work.claim === undefined)
    return deny("claim_unconfirmed");
  const tasks = work.tasks.filter(task => task?.project === record.project);
  const bound = tasks.filter(task => record.launchTaskId && task.id === record.launchTaskId
    || task.run?.terminalId === record.id && task.run.runId === record.runId);
  const active = bound.filter(task => task.status === "in_progress");
  const unboundActive = tasks.some(task => task.status === "in_progress"
    && (task.assignedAgentId === record.agentId || task.execution?.agentId === record.agentId)
    && (!task.run?.terminalId || !task.run?.runId));
  if (unboundActive) return deny("claim_unconfirmed");
  const claim = work.claim;
  if (claim === null) {
    if (active.length || record.launchTaskId && !bound.some(task => task.id === record.launchTaskId))
      return deny("claim_unconfirmed");
    // A launch task remains on the window after settlement. Never switch on
    // its closing turn. Only a new completed turn can retire that binding.
    const retired = task => task.status === "completed" && task.run === null && !task.needsInput
      && (task.instructions == null || Array.isArray(task.instructions) && !task.instructions.some(row => row?.status === "queued"))
      && Number.isFinite(turn?.startedAt) && turn.startedAt > Date.parse(task.outcomeAt) && turn.startedAt <= turn.completedAt;
    return bound.every(retired) ? { claim: null } : deny("bound_task_inactive");
  }

  if (active.length !== 1 || !positive(claim?.attempts)) return deny("claim_unconfirmed");
  const task = active[0], execution = task.execution, run = task.run;
  if (typeof task.id !== "string" || !task.id || task.id !== claim.id || !positive(task.revision)
    || task.attempts !== claim.attempts || task.assignedAgentId !== record.agentId
    || execution?.runtime !== "external" || execution.agentType !== "codex" || execution.agentId !== record.agentId
    || execution.attempt !== claim.attempts || !Number.isFinite(Date.parse(execution.startedAt))
    || run?.startedAt !== execution.startedAt || run.terminalId !== record.id || run.runId !== record.runId
    || run.runnerPid !== record.runnerPid || run.workerPid !== record.cliPid)
    return deny("claim_unconfirmed");
  if (task.instructions != null && !Array.isArray(task.instructions)) return deny("claim_unconfirmed");
  if (task.needsInput || task.instructions?.some(row => row?.status === "queued")) return deny("work_waiting");
  const claimCheckpointSequence = currentCheckpointSequence(task);
  if (claimCheckpointSequence !== null && !positive(claimCheckpointSequence)) return deny("claim_unconfirmed");
  return { claim: { id: claim.id, attempts: claim.attempts }, claimRevision: task.revision,
    claimStartedAt: execution.startedAt, claimCheckpointSequence };
}

// Capture only immutable scalars. In particular, absence of a claim is a
// positive observation. Omitting a field cannot mean "any task may run".
function binding(record, current) {
  return { project: record.project, agentId: record.agentId, terminalRevision: record.revision,
    runnerPid: record.runnerPid, workerPid: record.cliPid, launchTaskId: record.launchTaskId ?? null,
    claimId: current.claim?.id ?? null, claimAttempt: current.claim?.attempts ?? null,
    claimRevision: current.claimRevision ?? null, claimStartedAt: current.claimStartedAt ?? null,
    ...(current.claim ? { claimCheckpointSequence: current.claimCheckpointSequence } : {}) };
}

export function stableHandoffSource(record) {
  return record.agentType === "codex" && record.kind !== "background"
    && ["running", "exited"].includes(record.status) && !manualStopHeld(record) && !record.taskResume
    && (!record.sessionRecovery || record.sessionRecovery.state === "continued") && !unresolvedDelivery(record)
    && [record.runnerPid, record.cliPid, record.revision].every(positive)
    && [record.id, record.runId, record.nativeSessionId].every(id => typeof id === "string" && UUID.test(id));
}

// The source may have exited. Require the original claim and all its delivery
// evidence, without requiring a live controller or initiating a new handoff.
export function externalHandoffBinding(record, task, tasks) {
  if (terminalHandoffOwner(record) !== "codex-relay" || !stableHandoffSource(record)) return null;
  const current = taskHandoff(record, { project: task.project, tasks, claim: { id: task.id, attempts: task.attempts } });
  if (!current.claim) return null;
  return { ...binding(record, current), terminalId: record.id, runId: record.runId,
    sessionId: record.nativeSessionId, handoffOwner: "codex-relay" };
}

// Run on the actual locked window and current workflow projection. Never
// substitute the successful discovery result for the live claim or receipts.
export function recheckCodexHandoffWork(expected, { record, activity, native, work }) {
  if (!record || record.id !== expected.terminalId || record.runId !== expected.runId
    || record.nativeSessionId !== expected.sessionId || !controlledCodexRun(record)
    || !ownedIdleHandoffTurn(record, native?.turn)) return deny("identity_changed");
  const ready = codexHandoffReadiness(record, activity, expected.limitStop);
  if (ready.eligible === false) return ready;
  if (unresolvedDelivery(record)) return deny("queue_unconfirmed");
  return recheckHandoffClaim(expected, record, work, native.turn);
}

// After the source stops, the last owned turn is historical evidence only.
// Recheck current work separately, without asserting the old CLI is live.
export function recheckHandoffClaim(expected, record, work, turn) {
  const current = taskHandoff(record, work, turn);
  if (current.eligible === false) return current;
  if (Object.entries(binding(record, current)).some(([key, value]) => expected[key] !== value))
    return deny("claim_changed");
  return { eligible: true };
}

export function codexHandoffConfiguration(record) {
  if (!ownsLocalHandoff(record)) return deny("external_handoff");
  try {
    if (Object.hasOwn(record.handoffSettings ?? {}, "enabled")) {
      const { enabled, maxTurns, onLimitError } = normalizeHandoffSettings(record.handoffSettings);
      return enabled && (maxTurns !== null || onLimitError) ? { maxTurns, maxInputTokens: null, onLimitError }
        : deny("thresholds_disabled");
    }
    const settings = normalizeHandoffThresholds(record.handoffSettings);
    return settings.maxTurns === null && settings.maxInputTokens === null ? deny("thresholds_disabled") : settings;
  } catch (error) {
    if (!["invalid_handoff_thresholds", "invalid_request"].includes(error.code)) throw error;
    return deny("thresholds_invalid");
  }
}

// Check cheap eligibility first, before opening a rollout or the live server.
export function codexHandoffReadiness(record, activity, limitStop) {
  if (record?.agentType !== "codex" || record.status !== "running") return deny("terminal_unavailable");
  if (!record.project || !record.agentId || ![record.id, record.runId, record.nativeSessionId].every(id => UUID.test(id ?? ""))
    || !positive(record.revision) || !positive(record.runnerPid) || !positive(record.cliPid))
    return deny("terminal_unconfirmed");
  const requestId = `auto-handoff-${record.nativeSessionId}`;
  if (!Array.isArray(record.requests)) return deny("requests_unconfirmed");
  if (record.requests.some(request => request?.id === requestId)
    || record.sessionRecovery?.fromSessionId === record.nativeSessionId) return deny("already_requested");
  const automatic = new Set(record.requests.filter(request => request?.action === "session_handoff_requested"
    && AUTO_REQUEST.test(request.id ?? "")).map(request => request.id));
  if (automatic.size >= AUTO_LIMIT) return deny("auto_handoff_limit");

  if (manualStopHeld(record)) return deny("manual_stop");
  const recovery = record.codexRecovery;
  const settledRecovery = limitStop && recovery?.sessionId === record.nativeSessionId && !recovery.nextAttemptAt
    && (recovery.state === "running" || recovery.state === "waiting_for_user"
      && (recovery.code === "codex_failure_requires_user" && recovery.failureTurnId === limitStop.id
        || recovery.code === "codex_interrupted" && limitStop.status === "interrupted"));
  if (record.taskResume || record.sessionRecovery && record.sessionRecovery.state !== "continued"
    || [record.compactionChange, record.initialTask].some(change => change?.runId === record.runId && transitionStates.has(change.state))
    || record.recover && record.codexRecovery?.runId === record.runId && waitStates.has(record.codexRecovery.state) && !settledRecovery)
    return deny("work_waiting");

  if (!sameSession(activity, record) || activity.source !== "codex_hook" || !Number.isFinite(Date.parse(activity.updatedAt)))
    return deny("activity_unconfirmed");
  if (!quietHandoffActivity(activity, limitStop))
    return deny("not_idle");

  return { requestId };
}

export function codexHandoffThreshold(record, metrics, limitStop) {
  const settings = codexHandoffConfiguration(record);
  if (settings.eligible === false) return settings;
  if (limitStop) {
    if (!settings.onLimitError || metrics?.source !== "codex_rollout" || metrics.reason !== "turn_interrupted"
      || metrics.sessionId !== record.nativeSessionId || metrics.stoppedTurnId !== limitStop.id) return deny("metrics_unconfirmed");
    return { reason: "limit_error", maxTurns: settings.maxTurns };
  }
  const evaluation = evaluateSessionHandoffThreshold(metrics, { maxTurns: settings.maxTurns, maxInputTokens: settings.maxInputTokens });
  if (metrics?.sessionId !== record.nativeSessionId || !nativeHandoffMetrics(metrics)) return deny("metrics_unconfirmed");
  if (!evaluation.shouldHandoff && settings.maxTurns !== null && metrics.turnsConfidence !== "verified")
    return deny("metrics_unconfirmed");
  if (!evaluation.shouldHandoff) return deny("below_threshold");
  return evaluation;
}

const handoffThresholdReasons = new Set(["turn_threshold", "token_threshold", "turn_and_token_threshold"]);
const handoffBlockReasons = new Set([
  "thresholds_disabled", "thresholds_invalid", "below_threshold", "token_usage_unavailable", "external_handoff",
  "unsupported_terminal_type", "terminal_unavailable", "terminal_unconfirmed", "requests_unconfirmed",
  "already_requested", "auto_handoff_limit", "manual_stop", "work_waiting", "activity_unconfirmed", "not_idle",
  "metrics_unconfirmed", "metrics_changed", "queue_unconfirmed", "queue_pending", "claim_unconfirmed",
  "bound_task_inactive", "native_unconfirmed", "observation_changed",
]);
const handoffMetricsReasons = new Set([
  "session_unavailable", "rollout_unavailable", "rollout_changed", "rollout_too_large",
  "turn_in_progress", "turn_interrupted", "turn_unconfirmed",
]);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// Keep executable candidates and owned-session metadata behind the service.
export function projectTerminalAutoHandoffDiagnostics(value) {
  const metricsReason = value?.metrics?.reason;
  const knownMetricsReason = metricsReason === null || handoffMetricsReasons.has(metricsReason) ? metricsReason : "rollout_unavailable";
  const hasTurnCount = knownMetricsReason === null || knownMetricsReason === "turn_in_progress" || knownMetricsReason === "turn_interrupted";
  const turnsConfidence = hasTurnCount && ["verified", "estimated", "incomplete"].includes(value?.metrics?.turnsConfidence)
    ? value.metrics.turnsConfidence : null;
  const turns = turnsConfidence === "verified" || turnsConfidence === "estimated" ? count(value.metrics.turns) : null;
  const lastInputTokens = knownMetricsReason === null ? count(value?.metrics?.lastInputTokens) : null;
  const eligible = value?.eligible === true && value.reason === "limit_error" && knownMetricsReason === "turn_interrupted"
    || value?.eligible === true && handoffThresholdReasons.has(value.reason) && knownMetricsReason === null
    && (value.reason === "token_threshold" || turnsConfidence === "verified" && turns !== null)
    && (value.reason === "turn_threshold" || lastInputTokens !== null);
  const reason = eligible || handoffBlockReasons.has(value?.reason) ? value.reason : "diagnostics_unavailable";
  return { eligible, reason,
    thresholds: { maxTurns: count(value?.thresholds?.maxTurns), maxInputTokens: count(value?.thresholds?.maxInputTokens) },
    metrics: { turns, turnsConfidence, lastInputTokens, reason: knownMetricsReason } };
}

// Only a candidate. The caller must revalidate before reserving or stopping.
export function evaluateCodexAutoHandoff(record, { activity, metrics, native, work, limitStop } = {}) {
  const readiness = codexHandoffReadiness(record, activity, limitStop);
  if (readiness.eligible === false) return readiness;
  const evaluation = codexHandoffThreshold(record, metrics, limitStop);
  if (evaluation.eligible === false) return evaluation;
  if (!Array.isArray(work?.pendingEvents)) return deny("queue_unconfirmed");
  if (work.pendingEvents.length || unresolvedDelivery(record)) return deny("queue_pending");
  const current = taskHandoff(record, work, native?.turn);
  if (current.eligible === false) return current;

  if (!sameSession(native, record) || !controlledCodexRun(record)) return deny("native_unconfirmed");
  if (native.queueEmpty === false) return deny("queue_pending");
  if (native.queueEmpty !== true || !ownedIdleHandoffTurn(record, native.turn))
    return deny("native_unconfirmed");
  if (!settledHandoffTurn(native.turn, limitStop)) return deny("not_idle");
  if (!Number.isFinite(native.turn.completedAt)) return deny("native_unconfirmed");
  if (native.turn.id !== (limitStop?.id ?? metrics.lastCompletedTurnId)) return deny("metrics_changed");

  const handoffOwner = terminalHandoffOwner(record);
  return {
    eligible: true,
    reason: evaluation.reason,
    request: { project: record.project, terminalId: record.id, expectedRevision: record.revision,
      requestId: readiness.requestId, reason: evaluation.reason, expectedClaim: current.claim },
    evidence: { ...binding(record, current), terminalId: record.id, runId: record.runId, sessionId: record.nativeSessionId,
      controlId: native.turn.controlId,
      maxTurns: evaluation.maxTurns, ...(limitStop && { limitStop }),
      ...(handoffOwner === undefined ? {} : { handoffOwner }),
      activityAt: activity.updatedAt, activityEvent: activity.event, nativeEventId: activity.nativeEventId ?? null,
      turnId: native.turn.id },
  };
}
