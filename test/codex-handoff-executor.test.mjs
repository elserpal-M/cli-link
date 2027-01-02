import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { executeCodexHandoffPlan } from "../src/codex-handoff-executor.mjs";

const settings = {
  model: "fixture-model", effort: "high", sandbox_policy: { type: "workspace-write", profileId: ":workspace" },
  approval_policy: { mode: "on-request", fingerprint: "a".repeat(64) }, approvals_reviewer: "user",
  file_system: { mode: "restricted", fingerprint: "b".repeat(64) }, network: { mode: "restricted", fingerprint: "c".repeat(64) },
};
const config = source => ({ ...structuredClone(settings), sources: Object.fromEntries(Object.keys(settings).map(key => [key, source])) });
const transport = ["stopSource", "startTargetSession", "applyTargetSettings", "submitInitialPrompt", "readbackTargetSession"];
const fail = () => { throw new Error("fixture interruption"); };

function fixture() {
  const identity = { terminalId: randomUUID(), runId: randomUUID(), sessionId: randomUUID() };
  const turnId = randomUUID(), controlId = randomUUID(), at = "2026-12-30T04:00:00Z";
  const expected = { ...identity, turnId, controlId, sessionVersion: "f".repeat(64),
    project: "fixture", agentId: "fixture-agent", terminalRevision: 5, runnerPid: 302, workerPid: 303,
    launchTaskId: null, claimId: null, claimAttempt: null, claimRevision: null, claimStartedAt: null,
    activityAt: at, activityEvent: "Stop", nativeEventId: turnId };
  const request = { enabled: true, expected, initialPrompt: "Continue the fixture task." };
  const current = {
    record: { project: expected.project, id: identity.terminalId, agentId: expected.agentId, agentType: "codex",
      runId: identity.runId, nativeSessionId: identity.sessionId, runnerPid: 302, cliPid: 303, status: "running", revision: 5,
      requests: [], nativeControlEnabled: true, nativeControl: { id: controlId, state: "ready", runId: identity.runId, pid: 303 } },
    work: { project: expected.project, claim: null, tasks: [], pendingEvents: [] },
    sourceEffective: config("owned_live_effective_settings"), targetLaunch: config("native_resolved_launch_settings"),
    firstTurn: { relayed: false }, session: { id: identity.sessionId, state: "saved", version: expected.sessionVersion },
    activity: { ...identity, source: "codex_hook", phase: "idle", updatedAt: at, event: "Stop", nativeEventId: turnId },
    native: { ...identity, queueEmpty: true, turn: { id: turnId, threadId: identity.sessionId, controlId,
      source: "owned_live_server", threadStatus: "idle", status: "completed", completedAt: Date.parse(at) } },
    unconfirmedMessages: 0, receiptsPersisted: true,
  };
  const calls = [], receipts = [], trace = [], sessionId = randomUUID();
  const row = { current, request, calls, receipts, trace, sessionId };
  const adapters = {
    stopSource: () => true,
    startTargetSession: () => ({ started: true, sessionId }),
    applyTargetSettings: () => true,
    submitInitialPrompt({ clientUserMessageId, prompt }) {
      row.message = { id: randomUUID(), type: "userMessage", clientUserMessageId, text: prompt };
      return true;
    },
    readbackTargetSession: () => ({ source: "owned_live_server", sessionId, firstTurn: { id: randomUUID(), items: [row.message] } }),
  };
  const deps = {
    readLockedSource: async () => structuredClone(current),
    async withSourceLock(bound, run) {
      trace.push("lock");
      try {
        row.onLock?.(bound);
        return await run(current);
      } finally { trace.push("unlock"); }
    },
    async prepareReceipt(receipt) {
      trace.push("prepare");
      if (receipts.some(item => item.requestId === receipt.requestId)) return false;
      receipts.push(receipt);
      return true;
    },
    async recordReceipt(receipt) {
      trace.push(`${receipt.stage}:${receipt.status}`);
      receipts.push(receipt);
      return true;
    },
  };
  for (const name of transport) deps[name] = async input => {
    calls.push({ name, input });
    trace.push(name);
    return adapters[name](input);
  };
  return Object.assign(row, { adapters, deps, run: () => executeCodexHandoffPlan(deps, request) });
}

function assertCalls(row, count) {
  assert.deepEqual(row.calls.map(call => call.name), transport.slice(0, count));
}

async function assertBlocked(row, reason) {
  const result = await row.run();
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, reason);
  assert.equal(result.retryable, false);
  assertCalls(row, 0);
  assert.deepEqual(row.receipts, []);
  return result;
}

function queued(row) {
  return { source: "owned_live_server", sessionId: row.sessionId, firstTurn: null,
    firstQueuedTurn: { status: "queued", id: randomUUID(), clientUserMessageId: row.message.clientUserMessageId } };
}

test("disabled by default; only an explicit boolean enables even the lock adapter", async () => {
  const row = fixture();
  for (const input of [undefined, null, {}, Object.create({ enabled: true }), { get enabled() { fail(); } },
    ...[false, null, 1, "true"].map(enabled => ({ enabled }))]) {
    assert.deepEqual(await executeCodexHandoffPlan(row.deps, input),
      { status: "blocked", stage: "enabled", reason: "handoff_disabled", retryable: false });
  }
  assert.deepEqual(row.trace, []);
});

test("every dimension and its provenance must match before the breaker or any reservation", async () => {
  const changes = { model: "different", effort: "low", sandbox_policy: { type: "read-only", profileId: ":read-only" },
    approval_policy: { ...settings.approval_policy, mode: "never" }, approvals_reviewer: "auto_review",
    file_system: { ...settings.file_system, fingerprint: "e".repeat(64) }, network: { ...settings.network, mode: "enabled" } };
  for (const [field, value] of Object.entries(changes)) {
    for (const reason of ["mismatch", "source_unconfirmed", "target_unconfirmed"]) {
      const row = fixture();
      if (reason === "mismatch") row.current.targetLaunch[field] = value;
      else if (reason === "source_unconfirmed") row.current.sourceEffective.sources[field] = "config_default";
      else delete row.current.targetLaunch.sources[field];
      row.current.firstTurn = { relayed: true, completedTurns: 0, failureKind: "limit" };
      const result = await assertBlocked(row, "config_parity_failed");
      assert.deepEqual(result.diffs, [{ field, reason }]);
      assert.deepEqual(row.trace, ["lock", "unlock"]);
    }
  }
  const row = fixture();
  Object.defineProperty(row.current.targetLaunch, "effort", { get: fail });
  await assertBlocked(row, "config_parity_failed");
});

test("first-turn relay failures and missing progress fail closed ahead of the pre-stop guard", async () => {
  for (const failureKind of ["limit", "quota", "unauthorized", "startup"]) {
    const row = fixture();
    row.current.firstTurn = { relayed: true, completedTurns: 0, failureKind };
    row.current.activity.phase = "working";
    await assertBlocked(row, "first_turn_relay_failure");
  }
  for (const firstTurn of [null, {}, { relayed: true, failureKind: "startup" }, { relayed: true, completedTurns: 0 }]) {
    const row = fixture();
    row.current.firstTurn = firstTurn;
    await assertBlocked(row, "relay_progress_unconfirmed");
  }
});

test("rechecks fresh state inside the lock against the original plan, not a replacement expected value", async () => {
  for (const [reason, change] of [
    ["session_changed", state => { state.session.version = "e".repeat(64); }],
    ["identity_changed", state => { state.native.runId = randomUUID(); }],
    ["activity_changed", state => { state.activity.phase = "working"; }],
    ["queue_unconfirmed", state => { state.native.queueEmpty = false; }],
    ["queue_unconfirmed", state => { state.work.pendingEvents.push({ kind: "instruction" }); }],
    ["queue_unconfirmed", state => { state.unconfirmedMessages = 1; }],
    ["turn_changed", state => { state.native.turn.id = randomUUID(); }],
    ["receipts_not_persisted", state => { state.receiptsPersisted = false; }],
  ]) {
    const row = fixture();
    row.onLock = () => {
      change(row.current);
      row.request.expected.sessionVersion = row.current.session.version;
      row.current.expected = row.request.expected;
    };
    await assertBlocked(row, reason);
    assert.deepEqual(row.trace, ["lock", "unlock"]);
  }
});

function assign(row, bind = true) {
  const { record, work } = row.current, startedAt = "2026-12-30T03:00:00Z";
  work.claim = { id: "task-a", attempts: 2 };
  work.tasks = [{ id: "task-a", revision: 4, project: record.project, status: "in_progress", attempts: 2,
    assignedAgentId: record.agentId, execution: { runtime: "external", agentId: record.agentId, agentType: "codex",
      attempt: 2, startedAt }, run: { terminalId: record.id, runId: record.runId, runnerPid: 302, workerPid: 303, startedAt } }];
  if (bind) Object.assign(row.request.expected, { claimId: "task-a", claimAttempt: 2, claimRevision: 4,
    claimStartedAt: startedAt, claimCheckpointSequence: null });
}

test("a stale handoff cannot stop a newly claimed, released, reassigned or revised attempt", async () => {
  for (const change of [
    row => { row.current.work.claim = null; row.current.work.tasks = []; },
    row => { row.current.work.claim.id = row.current.work.tasks[0].id = "task-b"; },
    row => { const task = row.current.work.tasks[0]; task.attempts = task.execution.attempt = row.current.work.claim.attempts = 3; },
    row => { row.current.work.tasks[0].revision++; },
    row => { const task = row.current.work.tasks[0]; task.run.startedAt = task.execution.startedAt = "2026-12-30T03:30:00Z"; },
    row => { row.current.work.tasks[0].assignedAgentId = "another"; },
    row => { row.current.work.tasks[0].needsInput = true; },
    row => { row.current.work.tasks[0].instructions = [{ status: "queued" }]; },
    row => { row.current.work.tasks.push({ ...row.current.work.tasks[0], id: "task-b" }); },
    row => { delete row.current.work; },
    row => { delete row.request.expected.claimAttempt; },
    row => { delete row.current.record; },
    row => { row.current.record.cliPid++; },
    row => { row.current.record.revision++; },
    row => { row.current.record.nativeControl.id = randomUUID(); },
    row => { row.current.record.launchTaskId = "task-b"; },
    row => { row.current.record.manualStop = { hold: true, runId: row.current.record.runId, sessionId: row.current.session.id }; },
  ]) {
    const row = fixture();
    assign(row); change(row);
    const result = await row.run();
    assert.equal(result.status, "blocked");
    assert.equal(result.stage, "pre_stop");
    assert.equal(result.retryable, false);
    assert.deepEqual(row.receipts, []);
    assertCalls(row, 0);
  }
  const newlyClaimed = fixture();
  assign(newlyClaimed, false);
  await assertBlocked(newlyClaimed, "claim_changed");
  const noEvidence = fixture();
  delete noEvidence.request.expected.claimId;
  await assertBlocked(noEvidence, "claim_changed");
});

test("a stale handoff is checked again after receipt I/O, before the first effect", async () => {
  for (const change of [
    current => { current.work.tasks[0].revision++; },
    current => { current.work.pendingEvents.push({ key: "message:new" }); },
    current => { current.record.codexInbox = { deliveries: { message: "unconfirmed" } }; },
    current => { current.native.queueEmpty = false; },
    current => { current.record.handoffOwner = "codex-relay"; },
    current => { current.activity.phase = "working"; },
    current => { current.activity.approval = {}; },
    current => { current.session.version = "0".repeat(64); },
    current => { current.sourceEffective.model = current.targetLaunch.model = "other-model"; },
    current => { current.sourceEffective.network.mode = current.targetLaunch.network.mode = "enabled"; },
    current => { current.targetLaunch.effort = "low"; },
    current => { current.firstTurn = { relayed: true, completedTurns: 0, failureKind: "quota" }; },
    () => { throw new Error("private cause"); },
  ]) {
    const row = fixture();
    assign(row);
    let reads = 0;
    row.deps.readLockedSource = async expected => {
      assert.ok(Object.isFrozen(expected));
      assert.equal(row.receipts.length, 1);
      reads++;
      const fresh = structuredClone(row.current);
      change(fresh);
      return fresh;
    };
    const result = await row.run();
    assert.equal(reads, 1);
    assert.equal(result.status, "failed");
    assert.equal(result.stage, "stop_source");
    assert.equal(result.retryable, false);
    assert.deepEqual(row.receipts.at(-1), result);
    assert.doesNotMatch(JSON.stringify(result), /private cause|other-model/);
    assertCalls(row, 0);
  }
});

test("absent lock, incomplete transport and invalid plan cannot strand the source", async () => {
  for (const withSourceLock of [undefined, fail, () => ({ status: "confirmed" })]) {
    const row = fixture();
    row.deps.withSourceLock = withSourceLock;
    await assertBlocked(row, withSourceLock ? "lock_unconfirmed" : "lock_unavailable");
  }
  for (const name of [...transport, "prepareReceipt", "recordReceipt", "readLockedSource"]) {
    const row = fixture();
    delete row.deps[name];
    await assertBlocked(row, "invalid_handoff_plan");
  }
  for (const change of [row => { row.request.initialPrompt = " "; }, row => { row.deps.timeoutMs = 0; }]) {
    const row = fixture();
    change(row);
    await assertBlocked(row, "invalid_handoff_plan");
  }
});

test("a late lock callback cannot run, and a repeated callback cannot dispatch twice", async () => {
  const late = fixture();
  let callback;
  late.deps.withSourceLock = (_, run) => { callback = run; fail(); };
  await assertBlocked(late, "lock_unconfirmed");
  assert.equal((await callback(late.current)).reason, "lock_unconfirmed");
  assertCalls(late, 0);
  assert.deepEqual(late.receipts, []);

  const row = fixture();
  row.deps.withSourceLock = async (_, run) => {
    await Promise.all([run(row.current), run(row.current)]);
    fail(); // Releasing the lock fails after a durable decision.
  };
  assert.equal((await row.run()).status, "confirmed");
  assert.equal(row.trace.filter(item => item === "prepare").length, 1);
  assertCalls(row, 5);
});

test("reservation requires an explicit durable create, never a duplicate or ambiguous write", async () => {
  for (const value of [fail, undefined, {}, false]) {
    const row = fixture();
    row.deps.prepareReceipt = value === fail ? fail : () => value;
    await assertBlocked(row, value === false ? "already_requested" : "receipt_not_persisted");
  }
});

test("locks through confirmation, journaling each stage and correlating the first native message", async () => {
  const row = fixture();
  const before = structuredClone({ request: row.request, current: row.current });
  const result = await row.run();
  assert.deepEqual(row.trace, ["lock", "prepare", "stopSource", "start_target:in_progress", "startTargetSession",
    "apply_settings:in_progress", "applyTargetSettings", "submit:in_progress", "submitInitialPrompt",
    "readback:in_progress", "readbackTargetSession", "readback:confirmed", "unlock"]);
  assert.deepEqual({ request: row.request, current: row.current }, before);
  const [stop, start, apply, send, read] = row.calls.map(call => call.input);
  const [prepared] = row.receipts;
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.requestId, `auto-handoff-${row.current.session.id}`);
  assert.deepEqual(stop, row.request.expected);
  assert.deepEqual(start, { requestId: prepared.requestId, expected: stop, settings: row.current.targetLaunch });
  assert.deepEqual(apply, { sessionId: row.sessionId, settings: row.current.targetLaunch });
  assert.equal(send.clientUserMessageId, prepared.clientUserMessageId);
  assert.equal(send.prompt, row.request.initialPrompt);
  assert.equal(send.sessionId, row.sessionId);
  assert.equal(read.sessionId, row.sessionId);
  assert.deepEqual(Object.keys(read).sort(), ["sessionId", "signal"]);
  assert.equal(result.status, "confirmed");
  assert.equal(result.proof, "first_message");
  assert.equal(result.receivedItemId, row.message.id);
  assert.equal(result.targetSessionId, row.sessionId);
  assert.deepEqual(row.receipts.at(-1), result);
  assert.deepEqual(result.review, { delivery: "received", firstTurn: "unknown", settings: "unknown", needsReview: true, retryable: false });
  assert.ok(row.receipts.every(r => r.requestId === prepared.requestId && r.clientUserMessageId === prepared.clientUserMessageId
    && r.sourceVersion === row.current.session.version && r.retryable === false));
  assert.doesNotMatch(JSON.stringify(row.receipts), /fixture-model|Continue the fixture/);
  assert.equal((await row.run()).reason, "already_requested");
  assertCalls(row, 5);
});

test("after a successful relayed turn a matching first queue entry is independent confirmation", async () => {
  const row = fixture();
  row.current.firstTurn = { relayed: true, completedTurns: 1, failureKind: "limit" };
  row.adapters.readbackTargetSession = () => queued(row);
  const result = await row.run();
  assert.equal(result.status, "confirmed");
  assert.equal(result.proof, "first_turn_queued");
  assert.ok(result.queueId);
  assertCalls(row, 5);
});

async function assertUnknown(row, stage = "readback") {
  const result = await row.run();
  assert.equal(result.status, "unknown");
  assert.equal(result.stage, stage);
  assert.equal(result.retryable, false);
  assert.equal(result.proof, undefined);
  assert.deepEqual(row.receipts.at(-1), result);
  assert.doesNotMatch(JSON.stringify(result), /fixture interruption|Continue the fixture/);
  assert.equal((await row.run()).reason, "already_requested");
  assertCalls(row, stage === "submit" ? 4 : 5);
  return result;
}

test("a send acknowledgement, unrelated turn, later match or unbound queue cannot confirm delivery", async () => {
  for (const change of [
    () => null, () => ({ confirmed: true, queued: true }),
    proof => ({ ...proof, source: "persisted_history" }),
    proof => ({ ...proof, sessionId: randomUUID() }),
    proof => { delete proof.firstTurn.id; return proof; },
    proof => { delete proof.firstTurn.items[0].id; return proof; },
    proof => { proof.firstTurn.items[0].type = "agentMessage"; return proof; },
    proof => { proof.firstTurn.items[0].clientUserMessageId = randomUUID(); return proof; },
    proof => { proof.firstTurn.items[0].text += " changed"; return proof; },
    proof => { proof.firstTurn.items.unshift({ type: "userMessage" }); return proof; },
    (_, row) => ({ ...queued(row), sessionId: row.current.session.id }),
    (_, row) => ({ ...queued(row), firstTurn: undefined }),
    (_, row) => ({ ...queued(row), firstTurn: { id: randomUUID(), items: [] } }),
    (_, row) => { const proof = queued(row); proof.firstQueuedTurn.status = "pending"; return proof; },
    (_, row) => { const proof = queued(row); delete proof.firstQueuedTurn.id; return proof; },
    (_, row) => { const proof = queued(row); proof.firstQueuedTurn.clientUserMessageId = randomUUID(); return proof; },
  ]) {
    const row = fixture(), read = row.adapters.readbackTargetSession;
    row.adapters.readbackTargetSession = () => change(read(), row);
    assert.equal((await assertUnknown(row)).reason, "readback_unconfirmed");
  }
});

test("interruption or ambiguous submit is unknown, never an automatic resend", async () => {
  for (const [name, adapter] of [["readbackTargetSession", fail], ["submitInitialPrompt", fail],
    ["submitInitialPrompt", () => undefined], ["submitInitialPrompt", () => ({ status: "unknown" })]]) {
    const row = fixture();
    row.adapters[name] = adapter;
    await assertUnknown(row, name === "submitInitialPrompt" ? "submit" : "readback");
  }
});

test("deadlines bound even an uncooperative send or read; late success cannot amend unknown", async () => {
  for (const name of ["submitInitialPrompt", "readbackTargetSession"]) {
    const row = fixture(), original = row.adapters[name];
    row.deps.timeoutMs = 10;
    let release;
    row.adapters[name] = input => new Promise(resolve => { release = () => resolve(original(input)); });
    const result = await assertUnknown(row, name === "submitInitialPrompt" ? "submit" : "readback");
    assert.equal(row.calls.at(-1).input.signal.aborted, true);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(row.receipts.at(-1), result);
    assertCalls(row, name === "submitInitialPrompt" ? 4 : 5);
  }
});

test("stop, launch and apply failures retain the saved source and never clean up by relaunching", async () => {
  for (const [name, stage, count, adapter] of [
    ["stopSource", "stop_source", 1, fail], ["stopSource", "stop_source", 1, () => undefined],
    ["startTargetSession", "start_target", 2, fail],
    ["startTargetSession", "start_target", 2, () => ({ started: false, sessionId: randomUUID() })],
    ["startTargetSession", "start_target", 2, () => ({ started: true })],
    ["startTargetSession", "start_target", 2, ({ expected }) => ({ started: true, sessionId: expected.sessionId.toUpperCase() })],
    ["applyTargetSettings", "apply_settings", 3, fail], ["applyTargetSettings", "apply_settings", 3, () => false],
  ]) {
    const row = fixture(), before = structuredClone({ request: row.request, current: row.current });
    row.adapters[name] = adapter;
    const result = await row.run();
    assert.equal(result.status, "failed");
    assert.equal(result.stage, stage);
    assert.equal(result.retryable, false);
    assert.equal(result.sourceSessionId, before.current.session.id);
    assert.equal(result.sourceVersion, before.current.session.version);
    assert.equal(result.targetSessionId, count === 3 ? row.sessionId : null);
    assert.deepEqual({ request: row.request, current: row.current }, before);
    assert.deepEqual(row.receipts.at(-1), result);
    assert.doesNotMatch(JSON.stringify(result), /fixture interruption/);
    assert.equal((await row.run()).reason, "already_requested");
    assertCalls(row, count);
  }
});

test("a failed or uncertain journal write stops at its stage and preserves the reservation", async () => {
  for (const count of [1, 2, 3, 4, 5]) {
    const row = fixture(), record = row.deps.recordReceipt;
    row.deps.recordReceipt = receipt => {
      if (row.receipts.length === count) return count % 2 === 0 ? false : fail();
      return record(receipt);
    };
    const result = await row.run();
    assert.equal(result.status, count >= 4 ? "unknown" : "failed");
    assert.equal(result.reason, "receipt_not_persisted");
    assert.equal(result.proof, undefined);
    assert.equal(result.retryable, false);
    assert.equal((await row.run()).reason, "already_requested");
    assertCalls(row, count);
  }
});

test("the exact settings and prompt are pinned before a delayed reservation completes", async () => {
  const row = fixture(), prepare = row.deps.prepareReceipt;
  const original = structuredClone(row.current.targetLaunch), prompt = row.request.initialPrompt;
  // The caller's first observation is mutable, but the independent locked
  // readback still confirms the original effective settings.
  const observed = structuredClone(row.current);
  row.deps.readLockedSource = async () => observed;
  row.deps.prepareReceipt = async receipt => {
    row.current.targetLaunch.network.mode = "enabled";
    row.request.initialPrompt = "replacement";
    return prepare(receipt);
  };
  assert.equal((await row.run()).status, "confirmed");
  const launch = row.calls[1].input.settings;
  assert.deepEqual(launch, original);
  assert.throws(() => { launch.model = "changed-by-launcher"; }, TypeError);
  assert.throws(() => { launch.network.mode = "enabled"; }, TypeError);
  assert.equal(row.calls[2].input.settings, launch);
  assert.equal(row.calls[3].input.prompt, prompt);
});

test("an adapter releasing its lock during reservation cannot trigger a late stop", async () => {
  const row = fixture(), release = Promise.withResolvers();
  row.deps.withSourceLock = (_, run) => { run(row.current); };
  row.deps.prepareReceipt = async () => { await release.promise; return true; };
  const pending = row.run();
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  const result = await pending;
  assert.equal(result.reason, "lock_unconfirmed");
  assertCalls(row, 0);
});

test("one create-only receipt fences concurrent calls and a fresh executor after uncertain delivery", async t => {
  const row = fixture(), other = fixture(), restart = fixture();
  const folder = await mkdtemp(path.resolve(".handoff-executor-test-"));
  const file = path.join(folder, `auto-handoff-${row.current.session.id}`);
  t.after(async () => { await unlink(file); await rmdir(folder); });
  for (const runner of [row, other, restart]) {
    Object.assign(runner.request, structuredClone(row.request));
    Object.assign(runner.current, structuredClone(row.current));
    runner.deps.prepareReceipt = async receipt => {
      if (path.basename(file) !== receipt.requestId) throw new Error("unexpected request");
      try {
        await writeFile(file, JSON.stringify(receipt), { flag: "wx", flush: true });
        return true;
      } catch (error) {
        if (error.code === "EEXIST") return false;
        throw error;
      }
    };
    runner.adapters.readbackTargetSession = fail;
  }
  const results = await Promise.all([row.run(), other.run()]);
  assert.deepEqual(results.map(item => item.status).sort(), ["blocked", "unknown"]);
  const marker = JSON.parse(await readFile(file, "utf8"));
  assert.equal(marker.status, "prepared");
  assert.equal(marker.clientUserMessageId, results.find(item => item.status === "unknown").clientUserMessageId);
  restart.request.initialPrompt = "different retry prompt";
  assert.equal((await restart.run()).reason, "already_requested");
  assert.deepEqual([...row.calls, ...other.calls, ...restart.calls].map(call => call.name), transport);
});
