import { executeCodexHandoffPlan, inspectHandoffDelivery } from "./codex-handoff-executor.mjs";
import { createCodexRelayJournal } from "./codex-relay-journal.mjs";
import { createHandoffReceipts, handoffAttemptKey, handoffTaskPrompt, hasUnindexedHandoff } from "./codex-handoff-receipts.mjs";
import { localHandoffOwner } from "./codex-handoff-parity.mjs";
import { codexRelayReview, readCodexRelayHandoff } from "./codex-relay-observer.mjs";
import { evaluateCodexRelayError, nextCodexRelayTitle } from "./codex-relay-rules.mjs";
import { evaluateSessionHandoffThreshold } from "./codex-session-metrics.mjs";

const blocked = (stage, reason) => Object.freeze({ status: "blocked", stage, reason, retryable: false });
const attemptKey = expected => handoffAttemptKey({ ...expected, sourceRunId: expected.runId });

// Explicit read-only review of one source turn. It does not take the
// executor lock, advance the journal, repair receipts or call the sender.
export async function reviewCodexHandoff(deps, { expected, initialPrompt, sourceSnapshot } = {}) {
  const unavailable = blocked("review", "receipt_unconfirmed");
  expected = { ...expected };
  if (!deps?.journalRoot
    || ![expected?.sessionId, expected?.turnId, expected?.runId, expected?.terminalId, expected?.sessionVersion]
      .every(value => typeof value === "string" && value.length)) return unavailable;
  const requestId = `auto-handoff-${expected.sessionId.toLowerCase()}`;
  try {
    const journal = createCodexRelayJournal(deps.journalRoot);
    const local = createHandoffReceipts(deps.journalRoot);
    const taskKey = attemptKey(expected);
    let row = await journal.lookupSource(requestId, expected.turnId, taskKey);
    // Ownership can change after an attempt. Preserve both journal fences,
    // even if the previous process died before it could write a full receipt.
    if (!row && expected.handoffOwner === "codex-relay") {
      const incomplete = async () => await local.readReceipt(requestId)
        || taskKey && await hasUnindexedHandoff(deps.journalRoot, await journal.recover());
      if (await incomplete() || await journal.lookupSource(requestId, expected.turnId, taskKey)) return unavailable;
      const report = await readCodexRelayHandoff(expected, { fetch: deps.codexRelayFetch, signal: deps.signal });
      // The query yields to other writers. Prefer any local receipt that
      // appeared meanwhile, even on timeout or an apparent external success.
      const hasDetails = await incomplete();
      row = await journal.lookupSource(requestId, expected.turnId, taskKey);
      // Keep the unverified target identity inside the adapter. No binding
      // change, claim, or acknowledgement follows from an external report.
      if (!row && hasDetails) return unavailable;
      if (!row) return codexRelayReview(report);
    }
    if (!row || row.sourceTurnId !== expected.turnId.toLowerCase()
      || !["claimed", "waiting", "not_sent", "unknown", "confirmed"].includes(row.state)) return unavailable;
    // A bare reservation cannot authorize a host lookup. Only a matching
    // local terminal failure can prove the pre-stop cancellation.
    const receipt = ["claimed", "not_sent"].includes(row.state) || !deps.readReceipt
      ? await local.readReceipt(requestId) : await deps.readReceipt(requestId);
    if (receipt?.requestId !== requestId || receipt.sourceSessionId !== expected.sessionId || receipt.sourceTurnId !== expected.turnId
      || receipt.terminalId !== expected.terminalId || receipt.sourceRunId !== expected.runId || receipt.sourceVersion !== expected.sessionVersion
      || row.taskKey !== undefined && row.taskKey !== handoffAttemptKey(receipt)
      || ["project", "agentId", "terminalRevision", "claimId", "claimAttempt", "claimRevision", "claimStartedAt", "claimCheckpointSequence"]
        .some(key => receipt[key] !== expected[key])) return unavailable;
    if (row.state === "claimed" && receipt.stage === "stop_source" && receipt.status === "failed"
      && receipt.targetSessionId === null && (await journal.get(requestId))?.state === "claimed")
      return Object.freeze({ delivery: "not_sent", firstTurn: "not_started", settings: "unknown",
        journalState: row.state, recordedDelivery: "failed", needsReview: true, retryable: false });
    if (row.state === "not_sent" && receipt.stage === "submit" && receipt.status === "failed" && receipt.targetSessionId)
      return Object.freeze({ delivery: "not_sent", firstTurn: "unknown", settings: "unknown",
        journalState: row.state, recordedDelivery: "failed", needsReview: true, retryable: false });
    if (["claimed", "not_sent"].includes(row.state) || typeof deps.readbackTargetSession !== "function"
      || !["submit", "readback"].includes(receipt.stage) || !["unknown", "in_progress", "confirmed"].includes(receipt.status)
      || row.state !== "waiting" && row.state !== receipt.status
      || receipt.status === "confirmed" && (receipt.stage !== "readback" || !["first_message", "first_turn_queued"].includes(receipt.proof)))
      return unavailable;
    const prompt = receipt.promptKind === "task_v1" ? handoffTaskPrompt(receipt) : initialPrompt;
    if (receipt.promptKind === "task_v1" && initialPrompt !== undefined && initialPrompt !== prompt) return unavailable;
    const review = await inspectHandoffDelivery(deps, { receipt, initialPrompt: prompt, sourceSnapshot });
    if (row.state === "waiting" && (await journal.get(requestId))?.state !== row.state) return unavailable;
    return Object.freeze({ ...review, journalState: row.state, recordedDelivery: receipt.status,
      needsReview: row.state !== "confirmed" || review.needsReview });
  } catch { return unavailable; }
}

function relayTrigger(error, metrics, expected) {
  // A supplied error is authoritative. In particular, a 429 or transport
  // failure must never fall through to a coincidentally high turn count.
  if (error != null) return evaluateCodexRelayError(error);
  // No raw error text crosses the host boundary. This is a nomination only:
  // the locked executor reopens the owned file and reclassifies the stop.
  if (expected.limitStop) {
    const { id, limit } = expected.limitStop;
    if (!limit || id !== expected.turnId || metrics?.stoppedTurnId !== id || metrics.sessionId !== expected.sessionId
      || metrics.reason !== "turn_interrupted") return null;
    return { shouldRelay: true, ruleId: limit.ruleId, category: limit.category, matchedBy: "rollout.stop" };
  }
  if (!metrics?.sessionId || metrics.sessionId !== expected.sessionId
    || !metrics.lastCompletedTurnId || metrics.lastCompletedTurnId !== expected.turnId) return null;
  // Only the turn rule is executable here. A missing limit is off, and an
  // independent token warning must not accidentally act as a turn limit.
  try {
    const { shouldHandoff, turns, maxTurns } = evaluateSessionHandoffThreshold(metrics, { maxTurns: expected.maxTurns });
    if (!shouldHandoff) return null;
    return { shouldRelay: true, ruleId: "session_turn_limit", category: "turn_limit", matchedBy: "metrics.turns",
      turnCheck: { turns, maxTurns } };
  } catch { return null; }
}

// Both built-in errors are hard session limits. Their rule IDs/categories
// are not native breaker codes. Never infer relay progress from a title or
// the triggering session's metrics; only use the locked observation.
function observation(current, isError) {
  const first = current?.firstTurn;
  if (!isError || first?.relayed !== true || first.completedTurns !== 0) return current;
  return { ...current, firstTurn: { relayed: true, completedTurns: 0, failureKind: "limit" } };
}

// Keep the executor's detailed receipts (including message ID and proof).
// The smaller .relay log is a second, cross-restart fence, not a replacement
// for those receipts. Only the winner of claim may reserve, stop or send.
function adapters(deps, journal, title, isError) {
  return {
    ...deps,
    withSourceLock: (expected, run) => deps.withSourceLock(expected, current => run(observation(current, isError))),
    readLockedSource: async expected => observation(await deps.readLockedSource(expected), isError),
    startTargetSession: input => deps.startTargetSession({ ...input, title }),
    async prepareReceipt(row) {
      try {
        const claim = await journal.claim({ relayId: row.requestId, sourceTurnId: row.sourceTurnId.toLowerCase(),
          taskKey: handoffAttemptKey(row) });
        if (!claim.claimed) return false;
      } catch (error) {
        // A concurrent turn in the same session can win the request ID.
        if (error.code === "relay_id_conflict") return false;
        throw error;
      }
      return deps.prepareReceipt(row);
    },
    async commitReservation(requestId) {
      // The post-reservation check can still veto. Until this write, recovery
      // can establish that nothing was sent, without releasing the claim.
      await journal.transition(requestId, "submitting");
      return true;
    },
    async recordReceipt(row) {
      if (await deps.recordReceipt(row) !== true) return false;
      // Write ahead of launch and dispatch, including ambiguous submit exits.
      // A failed stop/start has no later milestones: leave the interrupted
      // switch for review rather than inventing a wake, wait or delivery.
      if (row.status === "in_progress") {
        if (row.stage === "start_target") await journal.transition(row.requestId, "waking");
        if (row.stage === "submit") await journal.transition(row.requestId, "waiting");
      } else if (row.status === "failed" && row.stage === "submit") {
        await journal.transition(row.requestId, "not_sent");
      } else if (row.status === "confirmed" || row.status === "unknown") {
        await journal.transition(row.requestId, row.status);
      }
      return true;
    },
  };
}

/**
 * Executor dependencies plus a caller-owned journalRoot. No live defaults.
 * Request: executor plan (enabled defaults to false), source title, and either
 * error (the entire upstream envelope) or a session-metrics projection.
 * The generated title is passed to startTargetSession, never into the prompt.
 */
export async function runCodexHandoffPipeline(deps, request) {
  if (Object.getOwnPropertyDescriptor(request ?? {}, "enabled")?.value !== true) return blocked("enabled", "handoff_disabled");
  const { error, metrics, initialPrompt, title: sourceTitle } = request;
  const expected = { ...request.expected };
  if (!localHandoffOwner(expected.handoffOwner)) return blocked("enabled", "external_handoff");
  const trigger = relayTrigger(error, metrics, expected);
  if (!trigger?.shouldRelay) return blocked("rules", "relay_not_applicable");
  const title = nextCodexRelayTitle(sourceTitle);
  const root = deps?.journalRoot;
  if (typeof root !== "string" || !root.trim()) return blocked("recovery", "journal_unavailable");
  const journal = createCodexRelayJournal(root);
  let recovered;
  try { recovered = await journal.recover(); }
  catch (error) {
    return blocked("recovery", error.code === "corrupt_relay_journal" ? error.code : "journal_unavailable");
  }

  // Probe before taking the lock: a crashed source may no longer be live.
  // Never advance a prior writer's log, even if it appears to be abandoned.
  const requestId = typeof expected.sessionId === "string" ? `auto-handoff-${expected.sessionId.toLowerCase()}` : null;
  const turnId = typeof expected.turnId === "string" ? expected.turnId.toLowerCase() : null;
  const taskKey = attemptKey(expected);
  if (taskKey && recovered.some(row => row.taskKey === taskKey && row.relayId !== requestId))
    return blocked("recovery", "handoff_review_required");
  const matches = recovered.filter(row => row.relayId === requestId || row.sourceTurnId.toLowerCase() === turnId);
  const prior = matches.find(row => row.needsReview);
  if (prior) return Object.freeze({ status: "unknown", stage: "recovery", reason: "delivery_unconfirmed",
    retryable: false, needsReview: true, requestId: prior.relayId, sourceTurnId: prior.sourceTurnId });
  if (matches.length) return blocked("recovery", "already_requested");
  // If only the detailed log survived, recreating a claim would obscure the
  // interrupted attempt. Leave both stores untouched for recovery.
  try {
    if (await createHandoffReceipts(root).readReceipt(requestId) || taskKey && await hasUnindexedHandoff(root, recovered))
      return blocked("recovery", "receipt_unconfirmed");
  } catch { return blocked("recovery", "receipt_unconfirmed"); }

  // Wrapping a missing adapter would hide it from the executor's preflight.
  if (typeof deps.withSourceLock !== "function") return blocked("lock", "lock_unavailable");
  if (![deps.prepareReceipt, deps.recordReceipt, deps.readLockedSource, deps.stopSource, deps.startTargetSession].every(fn => typeof fn === "function"))
    return blocked("prepare", "invalid_handoff_plan");
  const result = await executeCodexHandoffPlan(adapters(deps, journal, title, error != null || !!expected.limitStop),
    { enabled: true, expected, initialPrompt, turnCheck: trigger.turnCheck });
  return Object.freeze({ ...result, title, ruleId: trigger.ruleId, category: trigger.category, matchedBy: trigger.matchedBy });
}
