import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readCodexRolloutEnd } from "./codex-recovery.mjs";
import { codexHandoffConfiguration, recheckCodexHandoffWork } from "./codex-auto-handoff.mjs";
import { handoffTaskPrompt } from "./codex-handoff-receipts.mjs";
import { evaluateSessionHandoffThreshold, inspectCodexSessionMetrics } from "./codex-session-metrics.mjs";
import { evaluateFirstTurnCircuitBreaker, evaluatePreStopGuard, terminalHandoffOwner, verifyFirstTurnParity, verifyHandoffConfigParity } from "./codex-handoff-parity.mjs";

const uuid = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const result = (status, stage, reason, fields) => Object.freeze({ ...fields, status, stage, reason, retryable: false });
const blocked = (stage, reason, fields) => result("blocked", stage, reason, fields);
const requiredAdapters = ["prepareReceipt", "recordReceipt", "readLockedSource", "stopSource", "startTargetSession", "applyTargetSettings",
  "submitInitialPrompt", "readbackTargetSession"];

// A transport might ignore abort or finish after the deadline. Neither a late
// completion nor a timeout may cause a second submit or change a final receipt.
async function bounded(timeoutMs, operation, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const deadline = Promise.withResolvers();
  const cancel = () => { controller.abort(); deadline.resolve(); };
  const timer = setTimeout(cancel, timeoutMs);
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    const result = await Promise.race([deadline.promise, operation(controller.signal)]);
    controller.signal.throwIfAborted();
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

const targetIdentity = (terminalId, runId, sessionId, controlId) => Object.freeze({ terminalId, runId, sessionId, controlId });
const matchesTarget = (value, target) => value?.terminalId === target.terminalId && value.runId === target.runId
  && value.sessionId === target.sessionId && value.controlId === target.controlId;

function launchedTarget(target, expected, requestId) {
  const control = target.nativeControl;
  if (target.terminalId !== expected.terminalId || target.requestId !== requestId
    || control?.state !== "ready" || !uuid(control.id) || !uuid(control.runId)
    || control.id.toLowerCase() === expected.controlId.toLowerCase()
    || !Number.isSafeInteger(control.pid) || control.pid <= 0) return null;
  return Object.freeze({ terminalId: expected.terminalId, runId: control.runId, sessionId: target.sessionId,
    controlId: control.id, pid: control.pid });
}

// The adapter reads the *oldest* turn, not a search hit. A queued entry
// counts only if the live server also attests that no turn has started yet.
function deliveryProof(readback, sessionId, clientUserMessageId, prompt, target) {
  if (readback?.source !== "owned_live_server" || readback.sessionId !== sessionId || readback.partial === true) return null;
  if (target && !matchesTarget(readback, target)) return null;
  const { firstTurn, firstQueuedTurn } = readback;
  if (firstTurn === null) {
    if (firstQueuedTurn?.status !== "queued" || !uuid(firstQueuedTurn.id)
      || firstQueuedTurn.threadId != null && firstQueuedTurn.threadId !== sessionId
      || firstQueuedTurn.clientUserMessageId !== clientUserMessageId
      || Object.hasOwn(firstQueuedTurn, "text") && firstQueuedTurn.text !== prompt) return null;
    return { proof: "first_turn_queued", queueId: firstQueuedTurn.id };
  }
  const message = Array.isArray(firstTurn?.items) && firstTurn.items[0];
  if (!uuid(firstTurn?.id) || firstTurn.threadId != null && firstTurn.threadId !== sessionId
    || firstQueuedTurn?.clientUserMessageId === clientUserMessageId
    || message?.type !== "userMessage" || !uuid(message.id)
    || firstTurn.items.slice(1).some(item => item?.clientUserMessageId === clientUserMessageId)
    || message.clientUserMessageId !== clientUserMessageId || message.text !== prompt) return null;
  return { proof: "first_message", receivedTurnId: firstTurn.id, receivedItemId: message.id };
}

const unknownReview = Object.freeze({ delivery: "unknown", firstTurn: "unknown", settings: "unknown", needsReview: true, retryable: false });
function observation(proof, readback, sourceEffective, target) {
  if (!proof) return unknownReview;
  if (proof.proof === "first_turn_queued") return Object.freeze({
    delivery: "queued", firstTurn: "not_started", settings: "unknown", needsReview: true, retryable: false,
  });
  const turn = readback.firstTurn;
  const state = ["inProgress", "completed", "failed", "interrupted"].includes(turn.status) ? turn.status : "unknown";
  const actual = turn.effectiveSettings;
  const bound = actual?.sessionId === readback.sessionId && actual.turnId === turn.id && (!target || matchesTarget(actual, target));
  if (!bound || !sourceEffective || !actual.settings)
    return Object.freeze({ delivery: "received", firstTurn: state, settings: "unknown", needsReview: true, retryable: false });
  const { ok, diffs } = verifyFirstTurnParity(sourceEffective, actual.settings);
  const settings = ok ? "matched" : diffs.some(d => d.reason === "mismatch") ? "mismatch" : "unknown";
  return Object.freeze({ delivery: "received", firstTurn: state, settings, diffs,
    needsReview: !ok || !["inProgress", "completed"].includes(state), retryable: false });
}

// Cold review is observational. The caller supplies the original prompt in memory
// and a saved receipt. Never infer a failed delivery from a missing queue entry.
export async function inspectHandoffDelivery(deps, { receipt, initialPrompt, sourceSnapshot }) {
  const { targetSessionId, clientUserMessageId } = receipt;
  const timeout = deps.timeoutMs ?? 10_000;
  if (!uuid(targetSessionId) || !uuid(receipt.sourceSessionId) || targetSessionId.toLowerCase() === receipt.sourceSessionId.toLowerCase()
    || !uuid(clientUserMessageId) || typeof initialPrompt !== "string" || !initialPrompt.trim()
    || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2_147_483_647) return unknownReview;
  try {
    const target = receipt.targetControlId
      ? targetIdentity(receipt.terminalId, receipt.targetRunId, targetSessionId, receipt.targetControlId) : null;
    const readback = await bounded(timeout, signal => deps.readbackTargetSession({ sessionId: targetSessionId,
      ...(target && { target }), signal }), deps.signal);
    const proof = deliveryProof(readback, targetSessionId, clientUserMessageId, initialPrompt, target);
    if (receipt.proof === "first_message" && (proof?.receivedTurnId !== receipt.receivedTurnId
      || proof?.receivedItemId !== receipt.receivedItemId || proof?.proof !== receipt.proof)) return unknownReview;
    if (proof?.proof === "first_turn_queued" && receipt.proof === proof.proof && proof.queueId !== receipt.queueId)
      return unknownReview;
    const source = sourceSnapshot?.sessionId === receipt.sourceSessionId && sourceSnapshot.turnId === receipt.sourceTurnId
      && (!target || sourceSnapshot.terminalId === receipt.terminalId && sourceSnapshot.runId === receipt.sourceRunId)
      ? sourceSnapshot.settings : null;
    return observation(proof, readback, source, target);
  } catch { return unknownReview; }
}

async function transition(deps, expected, settings, prompt, timeoutMs, prepared, sourceEffective, turnCheck, locked, launchIdentity) {
  const { requestId, clientUserMessageId } = prepared;
  let stage = "stop_source", targetSessionId = null, boundTarget = null, dispatched = false;
  const receipt = (status, reason, proof) => result(status, stage, reason, { ...prepared, targetSessionId,
    ...(boundTarget && { targetControlId: boundTarget.controlId, targetRunId: boundTarget.runId, targetControlPid: boundTarget.pid }), ...proof });
  const failure = reason => receipt(dispatched ? "unknown" : "failed", reason);
  const stopped = () => failure(deps.signal?.aborted ? "handoff_cancelled" : "lock_unconfirmed");
  async function persist(row) {
    try {
      if (await deps.recordReceipt(row) === true) return row;
    } catch { /* A lost write acknowledgement is not permission to continue. */ }
    return failure("receipt_not_persisted");
  }
  async function enter(next) {
    stage = next;
    const saved = await persist(receipt("in_progress", null));
    return saved.status === "in_progress";
  }

  // Check before committing the reservation (still provably unsent), then
  // again after the submitting write. Neither durable write freezes new mail.
  let latest;
  async function refreshSource() {
    if (!locked()) return stopped();
    try {
      latest = await deps.readLockedSource(expected);
      const denied = checkSource(expected, latest, turnCheck);
      if (denied) return failure(denied.reason);
      if (launchIdentity !== latest.launchIdentity || !isDeepStrictEqual(sourceEffective, latest.sourceEffective)
        || !isDeepStrictEqual(settings, latest.targetLaunch)) return failure("settings_changed");
    } catch { return failure("observation_unconfirmed"); }
  }
  let denied = await refreshSource();
  if (denied) return persist(denied);
  if (deps.commitReservation) {
    if (!locked()) return persist(stopped());
    try {
      if (await deps.commitReservation(requestId) !== true) return blocked("prepare", "receipt_not_persisted");
    } catch { return blocked("prepare", "receipt_not_persisted"); }
    denied = await refreshSource();
    if (denied) return persist(denied);
  }
  try {
    if (!locked()) return persist(stopped());
    if (await deps.stopSource(expected) !== true) return persist(failure("stop_unconfirmed"));
    if (deps.submitInitialPrompt === "managed") {
      if (!locked()) return persist(stopped());
      if (await deps.confirmSourceExit(expected, latest) !== true) return persist(failure("stop_unconfirmed"));
    }
    if (!await enter("start_target")) return failure("receipt_not_persisted");
    if (!locked()) return persist(stopped());
    // Durability of waking is not permission to launch. Managed hosts use
    // saved exit evidence, never a connection to the stopped native server.
    if (deps.confirmSourceExit) {
      if (await deps.confirmSourceExit(expected, latest) !== true) return persist(failure("observation_changed"));
    } else if (deps.commitReservation) {
      // Injected pipelines without an exit adapter must still prove that
      // the same locked observation survived the write.
      const changed = await refreshSource();
      if (changed) return persist(changed);
    }
    if (!locked()) return persist(stopped());
    const target = await deps.startTargetSession({ requestId, expected, settings, ...(launchIdentity ? { launchIdentity } : {}) });
    const sessionId = target?.sessionId;
    if (target?.started !== true || !uuid(sessionId) || sessionId.toLowerCase() === expected.sessionId.toLowerCase()
      || launchIdentity !== undefined && target.launchIdentity !== launchIdentity)
      return persist(failure("start_unconfirmed"));
    if (launchIdentity !== undefined) {
      boundTarget = launchedTarget(target, expected, requestId);
      if (!boundTarget) return persist(failure("target_unconfirmed"));
    }
    targetSessionId = sessionId;
    const destination = boundTarget
      ? { target: targetIdentity(boundTarget.terminalId, boundTarget.runId, sessionId, boundTarget.controlId) } : {};
    const verifyTarget = dispatch => bounded(timeoutMs, signal => deps.inspectHandoffTarget({
      target: boundTarget, record: latest.record, stage, sourceEffective, launchIdentity, signal,
      ...(dispatch && { dispatch: queue => dispatch(queue, signal) }),
    }), deps.signal);

    if (!await enter("apply_settings")) return failure("receipt_not_persisted");
    if (!locked()) return persist(stopped());
    if (boundTarget && await verifyTarget() !== true) return persist(failure("target_unconfirmed"));
    if (!locked()) return persist(stopped());
    if (await deps.applyTargetSettings({ ...destination, sessionId, settings }) !== true) return persist(failure("settings_unconfirmed"));
    if (!await enter("submit")) return failure("receipt_not_persisted");
    if (!locked()) return persist(stopped());
    // Keep the managed connection open across the last workflow check and
    // queue/add. The host's return value cannot stand in for an actual add.
    const managed = deps.submitInitialPrompt === "managed";
    let accepted = false, closed = false, denied = "target_unconfirmed", queueId;
    const dispatch = async (send, signal) => {
      if (closed || dispatched || !locked() || signal.aborted) return false;
      if (deps.confirmHandoffDispatch && await deps.confirmHandoffDispatch(expected, latest, signal) !== true) {
        denied = "observation_changed";
        return false;
      }
      if (closed || dispatched || !locked() || signal.aborted) return false;
      dispatched = true;
      const response = await send({ ...destination, sessionId, clientUserMessageId, prompt, signal });
      if (managed) queueId = response?.queueId;
      accepted = managed ? uuid(queueId) : response === true;
      return accepted;
    };
    try {
      if (managed) await verifyTarget(dispatch);
      else {
        if (boundTarget && await verifyTarget() !== true) return persist(failure("target_unconfirmed"));
        await bounded(timeoutMs, signal => dispatch(input => deps.submitInitialPrompt(input), signal), deps.signal);
      }
    } finally { closed = true; }
    if (!dispatched) return persist(locked() ? failure(denied) : stopped());
    if (!accepted) return persist(failure("submit_unconfirmed"));

    if (!await enter("readback")) return failure("receipt_not_persisted");
    const readback = await bounded(timeoutMs, signal => deps.readbackTargetSession({ ...destination, sessionId, signal }), deps.signal);
    const proof = deliveryProof(readback, sessionId, clientUserMessageId, prompt, boundTarget);
    if (!proof || managed && proof.proof === "first_turn_queued" && proof.queueId !== queueId)
      return persist(failure("readback_unconfirmed"));
    const review = observation(proof, readback, sourceEffective, boundTarget);
    const snapshot = boundTarget && proof.proof === "first_message"
      ? { firstTurnAtReadback: review.firstTurn, settingsAtReadback: review.settings } : {};
    return persist(receipt("confirmed", null, { ...proof, ...snapshot, review }));
  } catch {
    return persist(deps.signal?.aborted ? stopped() : failure(`${stage}_failed`));
  }
}

function checkSource(expected, current, turnCheck) {
  if (current?.eligible === false) return blocked("pre_stop", "observation_changed");
  const { sourceEffective, targetLaunch } = current ?? {};
  const parity = verifyHandoffConfigParity({ sourceEffective, targetLaunch });
  if (!parity.ok) return blocked("parity", "config_parity_failed", { diffs: parity.diffs });
  const { relayed, completedTurns, failureKind } = current.firstTurn ?? {};
  const breaker = evaluateFirstTurnCircuitBreaker({ relayed, completedTurns, failureKind });
  if (breaker.stop) return blocked("first_turn", breaker.reason);
  if (typeof relayed !== "boolean" || relayed && (!Number.isSafeInteger(completedTurns) || completedTurns < 0
    || failureKind !== null && (typeof failureKind !== "string" || !failureKind.trim())))
    return blocked("first_turn", "relay_progress_unconfirmed");

  const { session, activity, native, record, work, unconfirmedMessages, receiptsPersisted } = current;
  const guard = evaluatePreStopGuard({ expected, session, activity, native, pendingEvents: work?.pendingEvents, unconfirmedMessages,
    receiptsPersisted, handoffOwner: terminalHandoffOwner(record) });
  if (!guard.ok) return blocked("pre_stop", guard.reason);
  const checked = recheckCodexHandoffWork(expected, current);
  if (!checked.eligible) return blocked("pre_stop", checked.reason);
  if (turnCheck) {
    const settings = codexHandoffConfiguration(record);
    if (settings.reason === "thresholds_invalid") return blocked("pre_stop", "thresholds_invalid");
    if (settings.maxTurns == null || settings.maxTurns !== turnCheck.maxTurns)
      return blocked("pre_stop", "thresholds_changed");
  }
  return null;
}

async function executeLocked(deps, expected, prompt, current, turnCheck, locked) {
  const denied = checkSource(expected, current, turnCheck);
  if (denied) return denied;
  // Clone only after parity: cloning first would turn accessors into evidence.
  const launchIdentity = current.launchIdentity;
  const settings = Object.freeze(structuredClone(current.targetLaunch));
  const snapshot = structuredClone(current.sourceEffective);
  for (const value of Object.values(settings)) if (typeof value === "object") Object.freeze(value);
  if (expected.limitStop) {
    const end = await readCodexRolloutEnd(current.session);
    if (turnCheck || !codexHandoffConfiguration(current.record).onLimitError || !end?.limit
      || !isDeepStrictEqual(end, expected.limitStop) || !(end.completedAt >= Date.parse(current.record.launchRequestedAt))
      || end.completedAt > (deps.now ?? Date.now)()) return blocked("pre_stop", "metrics_changed");
  }
  if (turnCheck) {
    // Verify the owned file once. The second guard checks its saved version.
    const metrics = await inspectCodexSessionMetrics(current.session);
    if (metrics.sessionId !== expected.sessionId || metrics.lastCompletedTurnId !== expected.turnId
      || metrics.turns !== turnCheck.turns || !evaluateSessionHandoffThreshold(metrics, { maxTurns: turnCheck.maxTurns }).shouldHandoff)
      return blocked("pre_stop", "metrics_changed");
  }
  const timeoutMs = deps.timeoutMs ?? 10_000;
  if (typeof prompt !== "string" || !prompt.trim() || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647
    || launchIdentity !== undefined && typeof deps.inspectHandoffTarget !== "function"
    || !requiredAdapters.every(name => typeof deps[name] === "function"
      || name === "submitInitialPrompt" && deps[name] === "managed" && launchIdentity !== undefined
        && typeof deps.confirmSourceExit === "function" && typeof deps.confirmHandoffDispatch === "function"))
    return blocked("prepare", "invalid_handoff_plan");

  const prepared = result("prepared", "stop_source", null, {
    requestId: `auto-handoff-${expected.sessionId.toLowerCase()}`, terminalId: expected.terminalId,
    project: expected.project, agentId: expected.agentId, terminalRevision: expected.terminalRevision,
    claimId: expected.claimId, claimAttempt: expected.claimAttempt, claimRevision: expected.claimRevision,
    claimStartedAt: expected.claimStartedAt,
    ...(expected.claimId ? { claimCheckpointSequence: expected.claimCheckpointSequence } : {}),
    ...(prompt === handoffTaskPrompt(expected) ? { promptKind: "task_v1" } : {}),
    sourceSessionId: expected.sessionId, sourceVersion: expected.sessionVersion, sourceRunId: expected.runId,
    sourceTurnId: expected.turnId, targetSessionId: null, clientUserMessageId: randomUUID(),
  });
  if (!locked()) return blocked("lock", deps.signal?.aborted ? "handoff_cancelled" : "lock_unconfirmed");
  let created;
  try { created = await deps.prepareReceipt(prepared); }
  catch { return blocked("prepare", "receipt_not_persisted"); }
  if (created !== true) return blocked("prepare", created === false ? "already_requested" : "receipt_not_persisted");
  return transition(deps, expected, settings, prompt, timeoutMs, prepared, snapshot, turnCheck, locked, launchIdentity);
}

/**
 * No default live adapters. request = { enabled, expected, initialPrompt };
 * expected is saved candidate evidence for evaluatePreStopGuard.
 * withSourceLock(expected, run) must await run(current) under the final commit
 * locks. readLockedSource(expected) must refresh that observation after reservation:
 * record, work (claim, metadata, pendingEvents), owned session and activity, live
 * turn, queue, durable receipts, firstTurn, sourceEffective and targetLaunch.
 * A managed host must supply confirmSourceExit to check the stopped window
 * both before and after the durable launch reservation. Otherwise a journaled
 * adapter must still be able to refresh its observation before launch.
 * The lock owner must keep the transition exclusive through stop and submission.
 * No implicit retries.
 *
 * prepareReceipt must atomically insert by requestId (true = newly durable,
 * false = already exists). recordReceipt must durably advance that same row,
 * never release the key, including on failure. Stop, apply, submit and record
 * require literal true. Managed launches must also return the terminal and
 * request IDs, pinned launch identity and fresh nativeControl public record.
 * Every target adapter must use the bound target, never a focused tab. The source
 * stays saved; stopping a process never authorizes replacing its saved state.
 * Submit and independent live readback each get a signal and deps.timeoutMs
 * deadline. Only deliveryProof can promote a submit acknowledgement to confirmed.
 */
export async function executeCodexHandoffPlan(deps, request) {
  if (Object.getOwnPropertyDescriptor(request ?? {}, "enabled")?.value !== true) return blocked("enabled", "handoff_disabled");
  if (typeof deps?.withSourceLock !== "function") return blocked("lock", "lock_unavailable");
  if (deps.signal?.aborted) return blocked("lock", "handoff_cancelled");
  let execution, closed = false;
  try {
    const expected = Object.freeze({ ...request.expected }), prompt = request.initialPrompt;
    const turnCheck = request.turnCheck && Object.freeze({ ...request.turnCheck });
    await deps.withSourceLock(expected, current => {
      if (closed) return blocked("lock", "lock_unconfirmed");
      execution ??= executeLocked(deps, expected, prompt, current, turnCheck, () => !closed && !deps.signal?.aborted);
      return execution;
    });
  } catch { /* A failure to unlock must not discard an already settled receipt. */ }
  finally { closed = true; }
  if (!execution) return blocked("lock", "lock_unconfirmed");
  try { return await execution; }
  catch { return blocked("lock", "observation_unconfirmed"); }
}
