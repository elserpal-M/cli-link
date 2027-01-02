import assert from "node:assert/strict";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateCodexAutoHandoff } from "../src/codex-auto-handoff.mjs";
import { inspectCodexSessionMetrics } from "../src/codex-session-metrics.mjs";

const terminalId = "c95436f5-bf09-4203-9786-8d8112e98e15";
const runId = "e010de64-cdfb-4a73-aa5c-c26fa4a7d09b";
const sessionId = "17bba430-3a6e-45e8-aa2a-d290398875c7";
const turnId = "3bf301a1-3496-4b7a-8ea7-7377278f8e32";
const oldId = "01059b8d-a969-4d4d-bab7-7f88e04de45d";
const at = "2026-12-29T04:10:00.000Z";

function fixture() {
  const identity = { terminalId, runId, sessionId };
  return {
    record: { id: terminalId, runId, nativeSessionId: sessionId, agentType: "codex", agentId: "cli-agent",
      project: "project", status: "running", revision: 14, runnerPid: 301, cliPid: 302,
      nativeControlEnabled: true, nativeControl: { state: "ready", runId, id: terminalId, pid: 302 }, requests: [],
      handoffSettings: { maxTurns: 5, maxInputTokens: 20_000 } },
    activity: { ...identity, source: "codex_hook", event: "Stop", phase: "idle", updatedAt: at, nativeEventId: turnId },
    metrics: { sessionId, available: true, reason: null, source: "codex_rollout", turnsConfidence: "verified",
      turns: 5, lastInputTokens: 20_000, lastCompletedTurnId: turnId },
    native: { ...identity, queueEmpty: true, turn: { id: turnId, source: "owned_live_server", status: "completed",
      controlId: terminalId, threadId: sessionId, threadStatus: "idle", completedAt: Date.parse(at) } },
    work: { project: "project", claim: null, tasks: [], pendingEvents: [] },
  };
}

function decide(fixture) { return evaluateCodexAutoHandoff(fixture.record, fixture); }
function assertDenied(reason, change) {
  const row = fixture();
  change(row);
  assert.deepEqual(decide(row), { eligible: false, reason });
}

function currentTask(row, changes = {}) {
  return {
    project: row.record.project, id: "task-a", revision: 7, status: "in_progress", assignedAgentId: row.record.agentId, attempts: 2,
    execution: { runtime: "external", agentId: row.record.agentId, agentType: "codex", attempt: 2, startedAt: at },
    run: { terminalId, runId, runnerPid: row.record.runnerPid, workerPid: row.record.cliPid, startedAt: at },
    instructions: [], ...changes,
  };
}

test("builds the same candidate from the same evidence and does not mutate inputs", () => {
  const row = fixture(), before = structuredClone(row);
  const actual = decide(row);
  assert.deepEqual(actual, {
    eligible: true, reason: "turn_and_token_threshold",
    request: { project: "project", terminalId, expectedRevision: 14, requestId: "auto-handoff-" + sessionId,
      reason: "turn_and_token_threshold", expectedClaim: null },
    evidence: { project: "project", agentId: "cli-agent", terminalId, terminalRevision: 14, controlId: terminalId,
      launchTaskId: null, claimId: null, claimAttempt: null, claimRevision: null,
      runId, sessionId, maxTurns: 5, runnerPid: 301, workerPid: 302, activityAt: at,
      activityEvent: "Stop", nativeEventId: turnId, turnId, claimStartedAt: null },
  });
  assert.deepEqual(decide(row), actual);
  assert.deepEqual(row, before);
});

test("current hook proof is required and busy, interrupted, waiting, or approved activity cannot qualify", () => {
  for (const change of [
    row => { row.activity = null; },
    row => { row.activity.terminalId = oldId; },
    row => { row.activity.runId = oldId; },
    row => { row.activity.sessionId = oldId; },
    row => { row.activity.source = "history"; },
    row => { row.activity.updatedAt = null; },
  ]) assertDenied("activity_unconfirmed", change);
  for (const phase of ["working", "running", "waiting", "needs_input", "exited", "error"])
    assertDenied("not_idle", row => { row.activity.phase = phase; });
  for (const attrs of [{ event: "Interrupt" }, { approval: { id: "approval" } }, { compaction: { state: "started" } }])
    assertDenied("not_idle", row => { Object.assign(row.activity, attrs); });
  assertDenied("manual_stop", row => { row.record.manualStop = { hold: true, runId, sessionId }; });
  for (const record of [
    { recover: true, codexRecovery: { runId, state: "waiting_for_turn" } },
    { compactionChange: { runId, state: "starting" } },
    { initialTask: { runId, state: "queued" } },
    { sessionRecovery: { state: "ready", fromSessionId: oldId } },
  ]) assertDenied("work_waiting", row => { Object.assign(row.record, record); });
});

test("live native idle and empty queue proof must be explicit and belong to the same run", () => {
  for (const change of [
    row => { row.native = null; },
    row => { row.native.queueEmpty = undefined; },
    row => { row.native.runId = oldId; },
    row => { row.native.sessionId = oldId; },
    row => { row.native.turn = null; },
    row => { row.native.turn.source = "persisted_history"; },
    row => { row.native.turn.threadId = oldId; },
    row => { row.native.turn.controlId = oldId; },
    row => { row.native.turn.threadStatus = "active"; },
    row => { row.record.nativeControl.pid++; },
    row => { row.native.turn.completedAt = null; },
    row => { row.record.nativeControlEnabled = false; },
    row => { row.record.nativeControl.runId = oldId; },
  ]) assertDenied("native_unconfirmed", change);
  for (const status of ["inProgress", "interrupted", "failed"])
    assertDenied("not_idle", row => { Object.assign(row.native.turn, { status, completedAt: null }); });
  assertDenied("queue_pending", row => { row.native.queueEmpty = false; });
});

test("current inbox selection, uncertain receipts and a queued delivery without a matching receipt block", () => {
  assertDenied("queue_unconfirmed", row => { row.work.pendingEvents = null; });
  assertDenied("queue_pending", row => { row.work.pendingEvents = [{ kind: "instruction" }]; });
  assertDenied("queue_pending", row => { row.record.codexInbox = { deliveries: { "message:old": "queued" } }; });
  assertDenied("queue_pending", row => { row.record.codexInbox = { receipts: { one: { state: "queued" } } }; });
  assertDenied("queue_pending", row => { row.record.codexRecovery = { lastAttempt: { state: "unconfirmed" } }; });
  const row = fixture();
  row.record.codexInbox = { sessionId, receipts: { [oldId]: { clientUserMessageId: oldId, receiptProtocol: "native_client_id",
    state: "received", eventKeys: ["message:one"], receivedTurnId: oldId, receivedItemId: turnId } },
    deliveries: { "message:one": "queued", "message:retired": "not_sent" } };
  assert.equal(decide(row).eligible, true);
  row.record.codexInbox.receipts[oldId].state = "queued";
  assert.equal(decide(row).reason, "queue_pending");
  row.record.codexInbox.receipts[oldId].state = "received";
  row.record.codexInbox.sessionId = oldId;
  assert.equal(decide(row).reason, "queue_pending");
  delete row.record.codexInbox;
  row.record.codexRecovery = { runId, sessionId, lastAttempt: { state: "queued", receiptProtocol: "native_client_id",
    clientUserMessageId: terminalId, turnId, receivedTurnId: oldId } };
  assert.equal(decide(row).reason, "queue_pending");
  row.record.codexRecovery.lastAttempt.receivedItemId = turnId;
  assert.equal(decide(row).eligible, true);
  const recovery = row.record.codexRecovery;
  for (const change of [{ sessionId: oldId }, { runId: oldId }, { runId: undefined }, { sessionId: undefined },
    { lastAttempt: { ...recovery.lastAttempt, receiptProtocol: undefined } }]) {
    row.record.codexRecovery = { ...recovery, ...change };
    assert.equal(decide(row).reason, "queue_pending");
  }
  row.record.codexRecovery = recovery;
  row.record.codexRecovery.lastAttempt.receivedTurnId = turnId;
  assert.equal(decide(row).reason, "queue_pending");
});

test("old ownership by the same member does not count as a current run or launch binding", () => {
  const row = fixture();
  row.work.tasks = [currentTask(row, { status: "completed", run: null }), currentTask(row, {
    id: "task-past", status: "completed", run: { terminalId, runId: oldId },
  })];
  assert.equal(decide(row).eligible, true);
  row.record.launchTaskId = "task-a";
  assert.equal(decide(row).reason, "bound_task_inactive");
  delete row.record.launchTaskId;
  row.work.tasks[1].run.runId = runId;
  assert.equal(decide(row).reason, "bound_task_inactive");
});

test("an old launch binding retires only after a new turn following a successful settlement", () => {
  const row = fixture();
  row.record.launchTaskId = "task-a";
  const outcomeAt = Date.parse(at) - 2000;
  const task = currentTask(row, { status: "completed", run: null, outcomeAt: new Date(outcomeAt).toISOString() });
  row.work.tasks = [task];
  for (const startedAt of [undefined, outcomeAt - 1, outcomeAt, Date.parse(at) + 1]) {
    row.native.turn.startedAt = startedAt;
    assert.equal(decide(row).reason, "bound_task_inactive");
  }
  row.native.turn.startedAt = outcomeAt + 1000;
  assert.equal(decide(row).request.expectedClaim, null);
  for (const change of [{ status: "cancelled" }, { status: "awaiting_review" }, { status: "pending" },
    { run: { terminalId, runId } }, { needsInput: true }, { instructions: [{ status: "queued" }] }]) {
    row.work.tasks = [{ ...task, ...change }];
    assert.equal(decide(row).reason, "bound_task_inactive");
  }
});

test("an active native claim keeps its current task, attempt and exact lease", () => {
  const row = fixture();
  row.record.launchTaskId = "task-earlier";
  row.work.tasks = [
    currentTask(row, { id: "task-earlier", status: "completed", run: { terminalId, runId } }),
    currentTask(row),
  ];
  row.work.claim = { id: "task-a", attempts: 2 };
  assert.deepEqual(decide(row).request.expectedClaim, row.work.claim);
  assert.equal(decide(row).evidence.claimStartedAt, at);
  assert.equal(decide(row).evidence.claimId, "task-a");
  assert.equal(decide(row).evidence.claimAttempt, 2);
  assert.equal(decide(row).evidence.claimRevision, 7);

  const active = row.work.tasks[1];
  for (const [object, key, value] of [
    [row.work.claim, "attempts", 1], [active, "attempts", 3], [active, "assignedAgentId", "another-agent"],
    [active.execution, "attempt", 1], [active.execution, "agentId", "another-agent"],
    [active.execution, "runtime", "desktop"], [active.execution, "agentType", "claude"],
    [active.run, "runnerPid", 400], [active.run, "workerPid", 400],
    [active.run, "runId", oldId], [active.run, "terminalId", oldId], [active.run, "startedAt", "2026-12-29T02:00:00Z"],
  ]) {
    const old = object[key];
    object[key] = value;
    assert.equal(decide(row).reason, "claim_unconfirmed", key);
    object[key] = old;
  }
  row.work.claim = undefined;
  assert.equal(decide(row).reason, "claim_unconfirmed");
  row.work.claim = null;
  assert.equal(decide(row).reason, "claim_unconfirmed");
});

test("uncertain task evidence, new instructions and tasks awaiting input are not eligible", () => {
  assertDenied("claim_unconfirmed", row => { row.work.project = "another-project"; });
  assertDenied("claim_unconfirmed", row => { row.record.launchTaskId = "task-missing"; });
  assertDenied("claim_unconfirmed", row => { row.work.tasks = [currentTask(row, { run: null })]; });
  for (const changes of [{ needsInput: {} }, { instructions: [{ status: "queued" }] }]) {
    assertDenied("work_waiting", row => {
      row.work.claim = { id: "task-a", attempts: 2 };
      row.work.tasks = [currentTask(row, changes)];
    });
  }
});

test("a missing, stale, interrupted or below-limit metric can't authorize a change", () => {
  assertDenied("thresholds_disabled", row => { delete row.record.handoffSettings; });
  assertDenied("thresholds_invalid", row => { row.record.handoffSettings = { maxTurns: 1 }; });
  assertDenied("below_threshold", row => { Object.assign(row.metrics, { turns: 4, lastInputTokens: 19_999 }); });
  assertDenied("metrics_unconfirmed", row => { row.metrics.sessionId = oldId; });
  assertDenied("metrics_unconfirmed", row => { row.metrics.available = false; });
  assertDenied("metrics_changed", row => { row.metrics.lastCompletedTurnId = oldId; });
  assertDenied("metrics_changed", row => { delete row.metrics.lastCompletedTurnId; });
  const row = fixture();
  row.metrics.lastInputTokens = null;
  assert.equal(decide(row).reason, "turn_threshold");
  row.metrics.turns = 4;
  row.metrics.lastInputTokens = 20_000;
  assert.equal(decide(row).reason, "token_threshold");
});

test("only a local owner and a verified total can make a turn candidate", () => {
  for (const owner of ["codex-relay", "other", null])
    assertDenied("external_handoff", row => { row.record.handoffOwner = owner; });
  for (const change of [{ turnsConfidence: "incomplete" }, { turnsConfidence: "estimated" }, { turnsConfidence: undefined },
    { source: "codex-relay" }, { source: undefined }, { reason: "turn_interrupted" }])
    assertDenied("metrics_unconfirmed", row => { Object.assign(row.metrics, { turns: 10000, lastInputTokens: null }, change); });
  const row = fixture();
  row.record.handoffOwner = "cli-link";
  row.metrics.turnsConfidence = "incomplete";
  assert.equal(decide(row).reason, "token_threshold");
  assert.equal(decide(row).evidence.handoffOwner, "cli-link");
});

test("deduplicates the current source session and limits only recorded auto handoffs", () => {
  assertDenied("requests_unconfirmed", row => { delete row.record.requests; });
  assertDenied("already_requested", row => { row.record.requests = [{ id: "auto-handoff-" + sessionId }]; });
  assertDenied("already_requested", row => { row.record.sessionRecovery = { fromSessionId: sessionId, state: "failed" }; });
  const row = fixture();
  for (let i = 0; i < 8; i++) {
    row.record.requests.push({ id: "manual-" + i, action: "session_handoff_requested" });
    row.record.previousNativeSessionIds ??= [];
    row.record.previousNativeSessionIds.push(oldId);
  }
  assert.equal(decide(row).eligible, true);
  for (let i = 0; i < 8; i++) {
    const id = "auto-handoff-" + oldId.slice(0, -1) + i;
    row.record.requests.push({ id, action: "session_handoff_requested" });
  }
  assert.equal(decide(row).reason, "auto_handoff_limit");
});

test("pairs W1's final identified completion with the current live completion", async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cli-link-w6-test-"));
  const file = path.join(folder, "rollout.jsonl");
  t.after(async () => { await unlink(file); await rmdir(folder); });
  const jsonl = [
    { type: "session_meta", payload: { id: sessionId } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 20_000 } } } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ].map(JSON.stringify).join("\n");
  await writeFile(file, jsonl);
  const row = fixture();
  row.metrics = await inspectCodexSessionMetrics({ id: sessionId, state: "saved", files: [{ file }] });
  assert.equal(decide(row).reason, "token_threshold");
  row.native.turn.id = oldId;
  assert.equal(decide(row).reason, "metrics_changed");
});
