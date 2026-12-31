import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { deliverCodexInbox, readTerminalDelivery, startCodexInboxMonitor } from "../src/terminals.mjs";
import { queueCodexInboxMessage, readCodexInboxReceipt } from "../src/codex-recovery-delivery.mjs";

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "cli-link-inbox-receipts-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.match(path.basename(base), /^cli-link-inbox-receipts-/);
    await rm(base, { recursive: true, force: true });
  });
  const root = path.join(base, "store"), project = "inbox-receipts", homeDirectory = path.join(base, "home");
  let time = Date.parse("2026-11-30T00:00:00Z"), turn = { id: randomUUID(), status: "completed" };
  const record = { schemaVersion: 1, project, id: randomUUID(), runId: randomUUID(), agentId: "inbox-cli",
    agentType: "codex", nativeSessionId: randomUUID(), revision: 1, history: [], requests: [],
    autoReceive: true, recover: false, status: "running", runnerPid: 101, cliPid: 102, homeDirectory, cwd: base,
    launchRequestedAt: new Date(time - 10000).toISOString(), lastHeartbeatAt: new Date(time).toISOString() };
  const file = path.join(root, ".runtime", "terminals", project, record.id + ".json");
  const workflowFile = path.join(root, project, "workflow-state.json");
  await mkdir(path.dirname(file), { recursive: true }); await mkdir(path.dirname(workflowFile), { recursive: true }); await mkdir(homeDirectory);
  await writeFile(file, JSON.stringify(record));
  const workflow = { schemaVersion: 2, revision: 0, agents: [], tasks: [], messages: [], packets: [] };
  const writeWorkflow = () => writeFile(workflowFile, JSON.stringify(workflow));
  await writeWorkflow();
  const read = () => readFile(file, "utf8").then(JSON.parse);
  const patch = async input => writeFile(file, JSON.stringify({ ...await read(), ...input }));
  const control = { phase: null, alive: true, pending: [], received: [], calls: [], add: null, beforeRead: null };
  const deps = { now: () => time, isAlive: () => control.alive, readProcessStartTimes: async () => [], codexQueueAvailable: true,
    readActivity: async () => control.phase,
    readCodexTurn: async () => { await control.beforeRead?.(); return { ...turn }; },
    withMetadataClient: async (window, read) => read(async (method, params) => {
      control.calls.push({ method, params });
      await control.beforeMetadata?.(method);
      if (method === "thread/read") return { thread: { id: window.nativeSessionId, cwd: window.cwd, source: "cli" } };
      if (method === "thread/queue/list") return { data: control.pending, nextCursor: null };
      if (method === "thread/turns/list") return { data: params.itemsView === "summary" ? control.received : [{ ...turn,
        startedAt: Number.isFinite(turn.startedAt) ? turn.startedAt / 1000 : null,
        completedAt: Number.isFinite(turn.completedAt) ? turn.completedAt / 1000 : null,
        items: [], itemsView: "notLoaded" }], nextCursor: null };
      assert.equal(method, "thread/queue/add");
      const saved = await readFile(file, "utf8").then(JSON.parse);
      assert.equal(saved.codexInbox.receipts[params.clientUserMessageId].state, "unconfirmed");
      if (control.add) return control.add(params);
      return { queuedSubmission: { id: randomUUID(), clientUserMessageId: params.clientUserMessageId } };
    }) };
  return { root, project, record, file, read, patch, deps, control, workflow, writeWorkflow,
    inspect: (input = {}) => readTerminalDelivery(root, { project, terminalId: record.id, ...input }, deps),
    pass: () => deliverCodexInbox(root, { project, terminalId: record.id }, deps),
    advance: ms => { time += ms; }, turn: value => { turn = { ...turn, ...value }; },
    send: async (id, targetSessionId) => {
      workflow.messages.push({ id, project, fromAgentId: "controller", toAgentId: record.agentId, taskId: null,
        kind: "handoff", status: "unread", createdAt: new Date(time).toISOString(), body: "PRIVATE synthetic message body",
        ...(targetSessionId ? { targetSessionId } : {}) });
      await writeWorkflow(); return "message:" + id;
    } };
}

test("empty-window diagnostics explain the first-task limit without inventing readiness or delivering pending mail", async t => {
  const f = await fixture(t);
  await f.patch({ nativeSessionId: null }); await f.send("first-task-notice");
  const before = await readFile(f.file);
  const inspected = await f.inspect();
  assert.deepEqual(inspected.startup, { state: "initial_input_unconfirmed", nativeReady: false,
    automaticFirstTask: false, supportedEntry: "launch_with_task_or_enter_task_in_window" });
  assert.equal(inspected.inbox.holdReason, "native_session_unconfirmed");
  assert.equal(inspected.nativeTurn.state, "unavailable");
  assert.equal((await f.pass()).state, "inactive");
  assert.deepEqual(await readFile(f.file), before);
  assert.equal(f.control.calls.length, 0);
  assert.equal(f.workflow.messages[0].status, "unread");
  await f.patch({ launchTaskId: "real-first-task" });
  assert.equal((await f.inspect()).startup, undefined);
});

test("delivery inspection relates native receipt to its exact message without writes or another send", async t => {
  const f = await fixture(t);
  await f.send("inspect-message"); await f.pass();
  const saved = await f.read(), attempt = Object.values(saved.codexInbox.receipts)[0];
  const turnId = randomUUID(), itemId = randomUUID();
  f.control.received.push({ id: turnId, itemsView: "summary",
    items: [{ type: "userMessage", id: itemId, clientId: attempt.clientUserMessageId, content: "PRIVATE native prompt" }] });
  const before = await readFile(f.file);
  const inspected = await f.inspect({ messageId: "inspect-message" });
  assert.equal(inspected.process.state, "running");
  assert.equal(inspected.claim.state, "none");
  assert.equal(inspected.message.status, "unread");
  assert.equal(inspected.inbox.recordedState, "queued");
  assert.equal(inspected.inbox.pendingEvents[0].key, "message:inspect-message");
  assert.equal(inspected.inbox.receipts[0].recorded.state, "queued");
  assert.deepEqual(inspected.inbox.receipts[0].native, { state: "received", clientUserMessageId: attempt.clientUserMessageId, turnId, itemId });
  assert.deepEqual(await readFile(f.file), before);
  assert.equal(f.workflow.messages[0].status, "unread");
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 1);
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE/);
});

test("delivery diagnostics project metadata without whole-history decoding and preserve claim and receipt semantics", async t => {
  const f = await fixture(t), file = path.join(f.root, f.project, "workflow-state.json");
  f.workflow.tasks.push({ id: "current-work", kind: "implementation", priority: 0, status: "in_progress", revision: 3,
    createdAt: "2026-11-30T00:00:00Z", attempts: 1, maxAttempts: 1, assignedAgentId: f.record.agentId,
    execution: { agentId: f.record.agentId, attempt: 1 }, run: { terminalId: f.record.id, runId: f.record.runId },
    instructions: [{ requestId: "new-instruction", status: "queued", body: "PRIVATE_INSTRUCTION" }], goal: "PRIVATE_GOAL" });
  f.workflow.packets = Array.from({ length: 80 }, (_, i) => ({ id: `history-${i}`, body: "PRIVATE_OLD_REPORT ".repeat(1000) }));
  await f.send("scoped-question", f.record.nativeSessionId);
  const before = await readFile(file), originalRead = fs.readFile, decoded = [];
  fs.readFile = async (name, ...args) => {
    const value = await originalRead(name, ...args);
    if (path.resolve(String(name)) === file && Buffer.isBuffer(value)) {
      const toString = value.toString;
      value.toString = function (...args) { decoded.push((args[2] ?? this.length) - (args[1] ?? 0)); return toString.apply(this, args); };
    }
    return value;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFile = originalRead; syncBuiltinESMExports(); });
  const inspected = await f.inspect({ messageId: "scoped-question" });
  const full = await readTerminalDelivery(f.root, { project: f.project, terminalId: f.record.id, messageId: "scoped-question" },
    { ...f.deps, readWorkflowSnapshot: async () => structuredClone(f.workflow) });
  assert.deepEqual(inspected, full);
  assert.deepEqual(inspected.claim, { state: "claimed", taskId: "current-work", attempt: 1 });
  assert.equal(inspected.message.status, "unread");
  assert.ok(inspected.inbox.pendingEvents.some(event => event.key === "instruction:current-work:new-instruction"));
  assert.ok(Math.max(...decoded) < before.length / 50, "diagnostics cannot construct one complete history string");
  assert.deepEqual(await originalRead(file), before); assert.equal(f.control.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE/);
});

test("delivery inspection retains uncertainty and distinguishes a pending queue from an acknowledgement", async t => {
  const f = await fixture(t); await f.send("receipt"); await f.pass();
  const attempt = Object.values((await f.read()).codexInbox.receipts)[0];
  assert.equal((await f.inspect()).inbox.receipts[0].native.state, "unconfirmed");
  f.control.pending.push({ id: randomUUID(), clientUserMessageId: attempt.clientUserMessageId });
  assert.equal((await f.inspect()).inbox.receipts[0].native.state, "pending");
  f.workflow.messages[0].status = "acked";
  f.workflow.messages[0].ackedAt = "2026-11-30T00:01:00Z";
  await f.writeWorkflow(); await f.pass();
  const inspected = await f.inspect({ messageId: "receipt" });
  assert.equal(inspected.message.status, "acked");
  assert.equal(inspected.message.ackedAt, f.workflow.messages[0].ackedAt);
  assert.equal(inspected.inbox.pendingEvents.length, 0);
  assert.deepEqual(inspected.inbox.receipts, []);
});

test("delivery identifies only this window's pending reviews that need workspace preparation", async t => {
  const f = await fixture(t);
  const pending = { id: "pending-review", kind: "review", targetAgentId: f.record.agentId, status: "pending",
    workflowId: "review", revision: 1, attempts: 0, maxAttempts: 1, priority: 3, createdAt: "2026-11-30T00:00:00Z", goal: "PRIVATE_REVIEW" };
  f.workflow.tasks.push(pending,
    { ...pending, id: "other-window", targetAgentId: "another-agent" },
    { ...pending, id: "past-review", status: "completed" });
  await f.writeWorkflow();
  const first = await f.inspect();
  assert.deepEqual(first.workflow.preparationRequiredTasks, [{ id: pending.id, revision: 1 }]);
  assert.deepEqual(first.inbox.pendingEvents, []);
  assert.deepEqual(first.claim, { state: "none" });
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_REVIEW|other-window|past-review/);
  pending.workspacePath = f.root;
  pending.revision++;
  await f.writeWorkflow();
  const ready = await f.inspect();
  assert.equal(ready.workflow.preparationRequiredTasks, undefined);
  assert.ok(ready.inbox.pendingEvents.some(event => event.kind === "task_ready" && event.taskId === pending.id));
  for (let i = 0; i < 21; i++) f.workflow.tasks.push({ ...pending, id: "waiting-" + i, workspacePath: null });
  await f.writeWorkflow();
  const many = await f.inspect();
  assert.equal(many.workflow.preparationRequiredTasks.length, 20);
  assert.equal(many.workflow.hasMorePreparationRequiredTasks, true);
  assert.equal(f.control.calls.length, 0);
});

test("delivery identifies a stranded legacy activity reservation without disturbing the window, claim or messages", async t => {
  const f = await fixture(t);
  const lock = path.join(f.record.homeDirectory, ".bridge-activity.lock"), reservation = path.join(lock, ".recovery");
  await mkdir(reservation, { recursive: true });
  const at = new Date(f.deps.now() - 120000);
  await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 999991, token: "PRIVATE", createdAt: at.toISOString() }));
  await fs.utimes(reservation, at, at);
  await f.send("later");
  const before = await readFile(f.file);
  const result = await f.inspect();
  assert.equal(result.inbox.holdReason, "activity_lock_recovery_pending");
  assert.equal(result.inbox.activityLock.ownerExited, true);
  assert.equal(result.claim.state, "none");
  assert.equal(result.activity, null);
  assert.equal(result.inbox.receipts.length, 0);
  assert.deepEqual(await readFile(f.file), before);
  assert.doesNotMatch(JSON.stringify(result.inbox.activityLock), /PRIVATE|owner\.json|999991/);
  await writeFile(path.join(reservation, "unrecognized"), "preserve");
  await fs.utimes(reservation, at, at);
  assert.equal((await f.inspect()).inbox.activityLock, undefined);
});

test("delivery inspection explains native and guard holds while retaining failure classification", async t => {
  for (const state of ["disabled", "exited", "no-session", "compaction", "permission", "interrupt", "retry", "turn", "user", "guard-unavailable", "failed", "read-failed"])
    await t.test(state, async t => {
      const f = await fixture(t); await f.send("waiting");
      const reasons = { disabled: "automatic_receive_disabled", exited: "terminal_not_running", "no-session": "native_session_unconfirmed",
        compaction: "compaction_reload_pending", permission: "native_needs_input", interrupt: "native_interrupted", retry: "recovery_waiting_for_retry",
        turn: "recovery_waiting_for_turn", user: "recovery_waiting_for_user", "guard-unavailable": "recovery_unavailable",
        failed: "native_failed", "read-failed": "native_turn_unavailable" };
      if (state === "disabled") await f.patch({ autoReceive: false });
      if (state === "exited") f.control.alive = false;
      if (state === "no-session") await f.patch({ nativeSessionId: null });
      if (state === "compaction") await f.patch({ compactionChange: { runId: f.record.runId, state: "starting" } });
      if (state === "permission") f.control.phase = { phase: "needs_input" };
      if (state === "interrupt") f.control.phase = { phase: "working", event: "Interrupt" };
      if (["retry", "turn", "user", "guard-unavailable"].includes(state)) await f.patch({ recover: true, codexRecovery: {
        runId: f.record.runId, state: state === "guard-unavailable" ? "unavailable" : `waiting_for_${state}`,
        code: state === "guard-unavailable" ? "codex_claim_unconfirmed" : null, nextAttemptAt: "2026-11-30T00:03:00Z" } });
      if (state === "failed") f.turn({ status: "failed", failure: { error: "rateLimitExceeded", recovery: "transient", category: "capacity", message: "PRIVATE upstream error" } });
      if (state === "read-failed") f.control.beforeRead = () => { throw new Error("PRIVATE native failure"); };
      const inspected = await f.inspect();
      assert.equal(inspected.inbox.holdReason, reasons[state]);
      assert.equal(inspected.inbox.pendingEvents.length, 1);
      if (state === "failed") assert.equal(inspected.nativeTurn.failure.category, "capacity");
      if (state === "retry") assert.equal(inspected.recovery.nextAttemptAt, "2026-11-30T00:03:00Z");
      assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
      assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE/);
    });
});

test("matching working hooks let an unfinished persisted turn receive ordinary mail once", async t => {
  const f = await fixture(t);
  const time = f.deps.now(), startedAt = time - 60000;
  f.turn({ status: "interrupted", startedAt, completedAt: null, failure: null });
  f.control.phase = { source: "codex_hook", runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: "working", event: "PostToolUse", updatedAt: new Date(time - 500).toISOString() };
  await f.send("pending-while-working");
  await f.patch({ recover: true, codexRecovery: { runId: f.record.runId, state: "running", checkedAt: new Date(time - 1000).toISOString() } });
  const before = await readFile(f.file), workflowBefore = await readFile(path.join(f.root, f.project, "workflow-state.json"));
  const value = await f.inspect();
  assert.equal(value.nativeTurn.status, "interrupted");
  assert.equal(value.nativeTurn.source, "persisted_history");
  assert.equal(value.nativeTurn.interpretation, "working_confirmed_by_hook");
  assert.equal(value.activity.ageMs, 500);
  assert.equal(value.nativeTurn.observedAt, new Date(time).toISOString());
  assert.equal(value.recovery.state, "running");
  assert.equal(value.inbox.holdReason, null);
  assert.equal(value.inbox.holdSource, null);
  assert.equal(value.inbox.holdScope, "automatic_inbox_delivery");
  assert.equal(value.inbox.pendingEvents.length, 1);
  assert.deepEqual(await readFile(f.file), before);
  assert.deepEqual(await readFile(path.join(f.root, f.project, "workflow-state.json")), workflowBefore);
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
  assert.equal((await f.pass()).state, "queued");
  assert.equal((await f.pass()).state, "idle");
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 1);
  const saved = await f.read();
  assert.equal(saved.revision, 1); assert.equal(saved.runId, f.record.runId); assert.equal(saved.nativeSessionId, f.record.nativeSessionId);
  assert.equal(saved.codexInbox.deliveries['message:pending-while-working'], 'queued');
});

async function coldStartFixture(t) {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: "interrupted", startedAt: time - 60000, completedAt: null, failure: null });
  await f.patch({ recover: true, codexRecovery: { runId: f.record.runId, state: "unavailable", code: "codex_hook_unconfirmed", attempts: 0 } });
  f.workflow.tasks.push({ id: "new-task", kind: "implementation", workflowId: "new-task", priority: 0,
    status: "pending", attempts: 0, maxAttempts: 1, revision: 2, assignedAgentId: null, targetAgentId: f.record.agentId,
    createdAt: new Date(time - 30000).toISOString(), updatedAt: new Date(time).toISOString(),
    instructions: [{ requestId: "dispatch-after-reopen", status: "queued", createdAt: new Date(time).toISOString(), body: "PRIVATE new work" }] });
  await f.send("old-mail");
  return f;
}

test("the real inbox monitor retains dispatch time and past execution identity in its compact projection", async t => {
  for (const previousRun of [false, true]) await t.test(previousRun ? "past-run-held" : "new-dispatch-queued", async t => {
    const f = await coldStartFixture(t);
    await f.patch({ recover: false });
    if (previousRun) { f.workflow.tasks[0].run = { runId: randomUUID() }; await f.writeWorkflow(); }
    let tick;
    const timer = t.mock.method(globalThis, "setInterval", callback => { tick = callback; return { unref() {} }; });
    const monitor = startCodexInboxMonitor(f.root, f.deps);
    timer.mock.restore(); t.after(() => monitor.close());
    await tick();
    const saved = await f.read(), adds = f.control.calls.filter(call => call.method === "thread/queue/add");
    assert.equal(adds.length, previousRun ? 0 : 1);
    if (!previousRun) {
      assert.deepEqual(saved.codexInbox.deliveries, { "task:new-task:0": "queued" });
      assert.doesNotMatch(adds[0].params.input[0].text, /old-mail|PRIVATE/);
    }
    assert.equal(f.workflow.tasks[0].attempts, 0);
    assert.equal(f.workflow.messages[0].status, "unread");
  });
});

test("the monitor rechecks an exited sibling without a workflow write and only delivers the current assignment", async context => {
  const state = await fixture(context), agentId = state.record.agentId;
  const createdAt = new Date(state.deps.now() - 86400001).toISOString(), pendingSince = new Date(state.deps.now()).toISOString();
  const task = { id: "current", project: state.project, workflowId: "shared", priority: 1, attempts: 0, maxAttempts: 1,
    createdAt, pendingSince, status: "pending", revision: 4, readyRevision: 4, targetAgentId: agentId };
  state.workflow.tasks.push(task, { ...task, id: "previous", status: "in_progress", assignedAgentId: "previous-agent",
    run: { terminalId: randomUUID(), runId: randomUUID(), workerPid: 300, startedAt: createdAt } });
  for (const revision of [1, 4]) state.workflow.messages.push({ id: "assignment-" + revision, project: state.project,
    taskId: task.id, taskRevision: revision, taskStatus: "pending", kind: "status", event: "task_ready", fromAgentId: "bridge-coordinator",
    toAgentId: agentId, status: "unread", createdAt: pendingSince });
  await state.writeWorkflow();
  let tick, alive = true;
  const timer = context.mock.method(globalThis, "setInterval", callback => { tick = callback; return { unref() {} }; });
  let identityChecks = 0;
  const monitor = startCodexInboxMonitor(state.root, { ...state.deps, isAlive: pid => pid !== 300 || alive,
    readProcessStartTimes: async pids => { if (pids.includes(300)) identityChecks++; return []; } });
  timer.mock.restore(); context.after(() => monitor.close());
  await tick();
  const initialChecks = identityChecks;
  assert.ok(initialChecks > 0);
  await tick();
  assert.equal(identityChecks, initialChecks);
  assert.equal(state.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
  alive = false;
  await tick(); await tick();
  const adds = state.control.calls.filter(call => call.method === "thread/queue/add");
  assert.equal(adds.length, 1);
  assert.match(adds[0].params.input[0].text, /claim pending work once/);
  assert.match(adds[0].params.input[0].text, /Message IDs: assignment-4\./);
  assert.doesNotMatch(adds[0].params.input[0].text, /assignment-1/);
});

test("a fresh dispatch breaks the deferred SessionStart cycle without delivering old mail or continuing old work", async t => {
  const f = await coldStartFixture(t), before = await f.read();
  const inspected = await f.inspect();
  assert.equal(inspected.nativeTurn.interpretation, "unfinished_turn_unconfirmed");
  assert.equal(inspected.recovery.code, "codex_hook_unconfirmed");
  assert.equal(inspected.inbox.holdReason, null);
  assert.equal(inspected.inbox.deliveryScope, "new_task_after_reopen");
  assert.deepEqual(inspected.inbox.eligibleTaskIds, ["new-task"]);
  assert.equal((await f.pass()).state, "queued");
  const adds = f.control.calls.filter(call => call.method === "thread/queue/add");
  assert.equal(adds.length, 1);
  assert.match(adds[0].params.input[0].text, /new-task.*claim pending work once/);
  assert.doesNotMatch(adds[0].params.input[0].text, /old-mail|unread message|PRIVATE/);
  const saved = await f.read();
  assert.deepEqual(saved.codexRecovery, before.codexRecovery);
  assert.deepEqual(saved.codexInbox.deliveries, { "task:new-task:0": "queued" });
  assert.equal((await f.pass()).state, "held");
  assert.equal(f.workflow.tasks[0].attempts, 0); assert.equal(f.workflow.tasks[0].status, "pending");
  assert.equal(f.workflow.messages[0].status, "unread");
  assert.equal((await f.inspect()).inbox.deliveryScope, undefined);
});

test("cold reopening never bypasses a stop, failure, existing claim or uncertain delivery", async t => {
  const cases = {
    "dispatch before reopen": async f => { f.workflow.tasks[0].instructions[0].createdAt = new Date(f.deps.now() - 20000).toISOString(); },
    "future dispatch": async f => { f.workflow.tasks[0].instructions[0].createdAt = new Date(f.deps.now() + 1000).toISOString(); },
    "ordinary edit without dispatch": async f => { f.workflow.tasks[0].instructions = []; },
    "old task continuation": async f => { f.workflow.tasks[0].attempts = 1; f.workflow.tasks[0].maxAttempts = 2; },
    "another owner": async f => { f.workflow.tasks[0].targetAgentId = "other-cli"; },
    "current claim": async f => { f.workflow.tasks.push({ ...f.workflow.tasks[0], id: "working", workflowId: "working", status: "in_progress", assignedAgentId: f.record.agentId }); },
    "permission wait": async f => { f.control.phase = { phase: "needs_input", event: "PermissionRequest" }; },
    "manual interrupt": async f => { f.control.phase = { phase: "idle", event: "Interrupt" }; },
    "current idle hook": async f => { f.control.phase = { phase: "idle", event: "Stop" }; },
    "completed interrupted turn": async f => f.turn({ completedAt: f.deps.now() - 20000 }),
    "turn after reopen": async f => f.turn({ startedAt: f.deps.now() - 5000 }),
    "native failure": async f => f.turn({ failure: { error: "other", recovery: "blocked" } }),
    "quota hold": async f => f.patch({ codexRecovery: { runId: f.record.runId, state: "waiting_for_user", code: "codex_quota_exhausted" } }),
    "unconfirmed recovery": async f => f.patch({ codexRecovery: { ...((await f.read()).codexRecovery), lastAttempt: { state: "unconfirmed" } } }),
    "unconfirmed inbox": async f => f.patch({ codexInbox: { runId: f.record.runId, sessionId: f.record.nativeSessionId, deliveries: { "message:prior": "unconfirmed" }, receipts: {} } }),
    "disabled inbox": async f => f.patch({ autoReceive: false }),
    "process exited": async f => { f.control.alive = false; },
  };
  for (const [name, change] of Object.entries(cases)) await t.test(name, async t => {
    const f = await coldStartFixture(t); await change(f); await f.writeWorkflow();
    assert.notEqual((await f.pass()).state, "queued");
    assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
    assert.notEqual((await f.inspect()).inbox.holdReason, null);
  });
});

test("creating a targeted task after reopening also starts it without a redundant continue instruction", async t => {
  const f = await coldStartFixture(t);
  f.workflow.tasks[0].createdAt = new Date(f.deps.now()).toISOString();
  f.workflow.tasks[0].instructions = [];
  await f.writeWorkflow();
  assert.equal((await f.pass()).state, "queued");
  assert.deepEqual((await f.read()).codexInbox.deliveries, { "task:new-task:0": "queued" });
});

test("new-task startup eligibility is checked again immediately before native insertion", async t => {
  for (const stage of ["history", "queue"]) await t.test(stage, async t => {
    const f = await coldStartFixture(t);
    const revoke = async () => { f.workflow.tasks[0].status = "cancelled"; await f.writeWorkflow(); };
    if (stage === "history") f.control.beforeRead = revoke;
    else f.control.beforeMetadata = async method => { if (method === "thread/queue/list") await revoke(); };
    assert.notEqual((await f.pass()).state, "queued");
    assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
  });
});

test("a lost startup queue response remains uncertain and cannot send the new task twice", async t => {
  const f = await coldStartFixture(t);
  f.control.add = async () => { throw new Error("lost response"); };
  assert.equal((await f.pass()).state, "unconfirmed");
  assert.equal((await f.pass()).state, "held");
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 1);
  assert.equal(f.workflow.tasks[0].attempts, 0);
});

test("delivery inspection only confirms unfinished work for matching, timely working hooks", async t => {
  const f = await fixture(t), time = f.deps.now();
  const hook = { source: "codex_hook", runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: "working", event: "PreToolUse", updatedAt: new Date(time - 1000).toISOString() };
  const cases = [
    { name: "other run", hook: { runId: randomUUID() } },
    { name: "other session", hook: { sessionId: randomUUID() } },
    { name: "other source", hook: { source: "claude_hook" } },
    { name: "before turn", hook: { updatedAt: new Date(time - 61000).toISOString() } },
    { name: "future hook", hook: { updatedAt: new Date(time + 1).toISOString() } },
    { name: "manual interrupt", hook: { event: "Interrupt" } },
    { name: "permission wait", hook: { phase: "needs_input" } },
    { name: "old idle", hook: { phase: "idle", event: "Stop" } },
    { name: "no hook", missing: true },
    { name: "no start", turn: { startedAt: null } },
    { name: "completed interrupt", turn: { completedAt: time - 2000 }, noInterpretation: true },
    { name: "failure", turn: { status: "failed", failure: { error: "rateLimitExceeded", recovery: "transient" } }, noInterpretation: true },
  ];
  for (const item of cases) {
    f.turn({ status: "interrupted", startedAt: time - 60000, completedAt: null, failure: null, ...item.turn });
    f.control.phase = item.missing ? null : { ...hook, ...item.hook };
    const value = await f.inspect();
    assert.equal(value.nativeTurn.interpretation, item.noInterpretation ? undefined : "unfinished_turn_unconfirmed", item.name);
    assert.notEqual(value.inbox.holdReason, null, item.name);
    if (item.name === "future hook") assert.equal(value.activity.ageMs, null);
    if (item.name === "failure") assert.equal(value.nativeTurn.failure.error, "rateLimitExceeded");
    await f.send('held-' + cases.indexOf(item));
    assert.equal((await f.pass()).state, 'held', item.name);
  }
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
});

test("delivery inspection reads the latest hook after a slow native snapshot", async t => {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: "interrupted", startedAt: time - 60000, completedAt: null });
  f.control.phase = { source: "codex_hook", runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: "working", event: "PreToolUse", updatedAt: new Date(time - 1000).toISOString() };
  f.control.beforeRead = () => {
    f.advance(2000);
    f.control.phase = { ...f.control.phase, event: "Interrupt", phase: "idle", updatedAt: new Date(f.deps.now()).toISOString() };
  };
  let activityReads = 0;
  f.deps.readActivity = async () => { activityReads++; return { ...f.control.phase }; };
  const value = await f.inspect();
  assert.equal(activityReads, 1);
  assert.equal(value.activity.event, "Interrupt");
  assert.equal(value.nativeTurn.interpretation, "unfinished_turn_unconfirmed");
  assert.equal(value.inbox.holdReason, "native_interrupted");
  assert.equal(value.inbox.holdSource, "window_or_hook");
  assert.equal(Date.parse(value.readCompletedAt) - Date.parse(value.observedAt), 2000);
  assert.equal(value.activity.ageMs, 0);
});

test("unfinished working inbox delivery stays independent of the recovery preference", async t => {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: 'interrupted', startedAt: time - 60000, completedAt: null, failure: null });
  f.control.phase = { source: 'codex_hook', runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: 'working', event: 'PostToolUse', updatedAt: new Date(time - 500).toISOString() };
  await f.send('ordinary-mail');
  assert.equal((await f.read()).recover, false);
  assert.equal((await f.pass()).state, 'queued');
  assert.equal((await f.read()).recover, false);
  assert.equal(f.control.calls.filter(call => call.method === 'thread/queue/add').length, 1);
});

test("unfinished working inbox rechecks native status and exact Hook at queue insertion", async t => {
  for (const change of ['manual', 'permission', 'other-run', 'other-session', 'idle', 'new-start', 'finished-interrupt', 'failed', 'new-turn', 'error']) {
    await t.test(change, async t => {
      const f = await fixture(t), time = f.deps.now();
      f.turn({ status: 'interrupted', startedAt: time - 60000, completedAt: null, failure: null });
      f.control.phase = { source: 'codex_hook', runId: f.record.runId, sessionId: f.record.nativeSessionId,
        phase: 'working', event: 'PostToolUse', updatedAt: new Date(time - 500).toISOString() };
      await f.send('racing-mail');
      f.control.beforeMetadata = method => {
        if (method !== 'thread/turns/list') return;
        if (change === 'manual') f.control.phase = { ...f.control.phase, phase: 'idle', event: 'Interrupt' };
        if (change === 'permission') f.control.phase = { ...f.control.phase, phase: 'needs_input', event: 'PermissionRequest' };
        if (change === 'other-run') f.control.phase = { ...f.control.phase, runId: randomUUID() };
        if (change === 'other-session') f.control.phase = { ...f.control.phase, sessionId: randomUUID() };
        if (change === 'idle') f.control.phase = { ...f.control.phase, phase: 'idle', event: 'Stop' };
        if (change === 'new-start') f.turn({ startedAt: time });
        if (change === 'finished-interrupt') f.turn({ completedAt: time });
        if (change === 'failed') f.turn({ status: 'failed', failure: { error: 'rateLimitExceeded', recovery: 'transient' } });
        if (change === 'new-turn') f.turn({ id: randomUUID() });
        if (change === 'error') f.turn({ error: { codexErrorInfo: 'cyberPolicy' } });
      };
      assert.equal((await f.pass()).state, 'not_sent');
      assert.equal(f.control.calls.filter(call => call.method === 'thread/queue/add').length, 0);
      const saved = await f.read();
      assert.equal(saved.codexInbox.deliveries['message:racing-mail'], 'not_sent');
      assert.equal(saved.revision, 1); assert.equal(saved.nativeSessionId, f.record.nativeSessionId);
    });
  }
});

test("unfinished working inbox cannot reuse its earlier Hook after metadata I/O", async t => {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: 'interrupted', startedAt: time - 60000, completedAt: null, failure: null });
  f.control.phase = { source: 'codex_hook', runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: 'working', event: 'PostToolUse', updatedAt: new Date(time - 500).toISOString() };
  await f.send('stopped-before-reservation');
  f.control.beforeRead = () => { f.control.phase = { ...f.control.phase, phase: 'idle', event: 'Stop' }; };
  assert.equal((await f.pass()).state, 'held');
  assert.equal((await f.read()).codexInbox, undefined);
  assert.equal(f.control.calls.length, 0);
});

test("unfinished working inbox preserves unknown send receipts rather than retrying", async t => {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: 'interrupted', startedAt: time - 60000, completedAt: null, failure: null });
  f.control.phase = { source: 'codex_hook', runId: f.record.runId, sessionId: f.record.nativeSessionId,
    phase: 'working', event: 'PreToolUse', updatedAt: new Date(time - 500).toISOString() };
  await f.send('uncertain-working-mail'); f.control.add = () => { throw Error('lost reply'); };
  assert.equal((await f.pass()).state, 'unconfirmed');
  const before = (await f.read()).codexInbox.receipts;
  f.advance(31000);
  assert.equal((await f.pass()).state, 'unconfirmed');
  assert.equal(f.control.calls.filter(call => call.method === 'thread/queue/add').length, 1);
  assert.deepEqual(Object.keys((await f.read()).codexInbox.receipts), Object.keys(before));
});

test("a direct native queue call cannot bypass unfinished-turn Hook validation", async t => {
  const f = await fixture(t), time = f.deps.now();
  f.turn({ status: 'interrupted', startedAt: time - 60000, completedAt: null });
  const turn = await f.deps.readCodexTurn();
  const result = await queueCodexInboxMessage(f.record, 'notice', { turnId: turn.id, clientUserMessageId: randomUUID() }, f.deps);
  assert.equal(result.state, 'not_sent');
  assert.equal(result.code, 'codex_inbox_superseded');
  assert.equal(f.control.calls.filter(call => call.method === 'thread/queue/add').length, 0);
});

test("delivery inspection distinguishes a current claim from a prior guard observation and unreadable workflow", async t => {
  const f = await fixture(t);
  const task = { id: "review", project: f.project, status: "in_progress", revision: 3, attempts: 1, maxAttempts: 1,
    assignedAgentId: f.record.agentId, execution: { agentId: f.record.agentId, attempt: 1 },
    run: { terminalId: f.record.id, runId: f.record.runId }, goal: "PRIVATE task body" };
  f.workflow.tasks.push(task); await f.writeWorkflow();
  await f.patch({ recover: true, codexRecovery: { runId: f.record.runId, state: "unavailable", code: "codex_claim_unconfirmed" } });
  const inspected = await f.inspect();
  assert.deepEqual(inspected.claim, { state: "claimed", taskId: "review", attempt: 1 });
  assert.equal(inspected.recovery.code, "codex_claim_unconfirmed");
  assert.equal(Object.hasOwn(inspected.recovery, "claimCheckCode"), false);
  assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE/);
  task.run.runId = randomUUID(); await f.writeWorkflow();
  assert.equal((await f.inspect()).claim.code, "claim_inconsistent");
  f.deps.readWorkflowSnapshot = async () => { throw new Error("PRIVATE workflow read failure"); };
  const unavailable = await f.inspect({ messageId: "unknown" });
  assert.equal(unavailable.claim.code, "workflow_unavailable");
  assert.deepEqual(unavailable.workflow, { state: "unavailable", revision: null, code: "workflow_unavailable" });
  assert.equal(unavailable.inbox.pendingEvents, null);
  assert.equal(unavailable.message.status, "unknown");
  f.deps.readWorkflowSnapshot = async () => { throw Object.assign(new Error("PRIVATE lock detail"), { code: "LOCK_BUSY" }); };
  const locked = await f.inspect({ messageId: "unknown" });
  assert.deepEqual(locked.workflow, { state: "unavailable", revision: null, code: "workflow_locked" });
  assert.deepEqual(locked.claim, { state: "unconfirmed", code: "workflow_locked" });
  assert.equal(locked.message.status, "unknown");
  assert.doesNotMatch(JSON.stringify(locked), /PRIVATE/);
});

test("delivery inspection bounds metadata, filters message ownership, and rejects a replaced native identity", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 55; i++) await f.send(`message-${i}`);
  f.workflow.messages.push({ id: "foreign", project: f.project, toAgentId: "someone-else", status: "unread", body: "PRIVATE" });
  await f.writeWorkflow();
  const inspected = await f.inspect({ messageId: "foreign" });
  assert.equal(inspected.message.status, "not_found");
  assert.equal(inspected.inbox.pendingEvents.length, 50);
  assert.equal(inspected.inbox.hasMoreEvents, true);
  const receipts = {};
  for (let i = 0; i < 6; i++) {
    const clientUserMessageId = randomUUID();
    receipts[clientUserMessageId] = { clientUserMessageId, receiptProtocol: "legacy", state: "unconfirmed", eventKeys: [`message:message-${i}`] };
  }
  await f.patch({ codexInbox: { runId: f.record.runId, state: "unconfirmed", deliveries: {}, receipts } });
  const bounded = await f.inspect();
  assert.equal(bounded.inbox.receipts.length, 5);
  assert.equal(bounded.inbox.hasMoreReceipts, true);
  assert.ok(bounded.inbox.receipts.every(receipt => receipt.native.state === "unconfirmed"));
  assert.equal((await f.inspect({ messageId: "message-0" })).inbox.receipts.length, 1);
  f.control.beforeRead = () => f.patch({ runId: randomUUID() });
  await assert.rejects(f.inspect(), { code: "terminal_identity_changed" });
  assert.equal(f.control.calls.filter(call => call.method === "thread/queue/add").length, 0);
});

test("ordinary inbox reserves a native receipt, queues once, and retains no message content", async t => {
  const f = await fixture(t), key = await f.send("first");
  assert.equal((await f.pass()).state, "queued");
  assert.equal((await f.pass()).state, "idle");
  const inbox = (await f.read()).codexInbox, attempt = Object.values(inbox.receipts)[0];
  assert.equal(inbox.deliveries[key], "queued");
  assert.equal(attempt.receiptProtocol, "native_client_id");
  assert.deepEqual(attempt.eventKeys, [key]);
  assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 1);
  assert.equal(f.control.calls.at(-1).params.clientUserMessageId, attempt.clientUserMessageId);
  assert.doesNotMatch(JSON.stringify(inbox), /PRIVATE|synthetic message body/);
});

test("lost add responses are reconciled by exact client ID without resending", async t => {
  for (const state of ["pending", "received", "same-turn", "missing", "wrong-client"]) await t.test(state, async t => {
    const f = await fixture(t), key = await f.send("lost");
    f.control.add = async () => { throw new Error("PRIVATE lost response"); };
    assert.equal((await f.pass()).state, "unconfirmed");
    const attempt = Object.values((await f.read()).codexInbox.receipts)[0];
    const clientId = state === "wrong-client" ? randomUUID() : attempt.clientUserMessageId;
    if (state === "pending") f.control.pending.push({ id: randomUUID(), clientUserMessageId: clientId });
    if (["received", "same-turn", "wrong-client"].includes(state)) f.control.received.push({
      id: state === "same-turn" ? attempt.turnId : randomUUID(), itemsView: "summary",
      items: [{ type: "userMessage", id: randomUUID(), clientId, content: "PRIVATE" }] });
    const calls = f.control.calls.length;
    f.advance(29999); await f.pass(); assert.equal(f.control.calls.length, calls, "no per-tick native receipt polling");
    f.advance(1); const result = await f.pass();
    const matched = ["pending", "received", "same-turn"].includes(state);
    assert.equal(result.state, state === "pending" ? "queued" : matched ? "received" : "unconfirmed");
    assert.equal((await f.read()).codexInbox.deliveries[key], matched ? "queued" : "unconfirmed");
    assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 1);
    assert.doesNotMatch(JSON.stringify((await f.read()).codexInbox), /PRIVATE/);
  });
});

test("confirmed preflight failure retries after local backoff and can coexist with old uncertainty", async t => {
  const f = await fixture(t);
  await f.patch({ codexInbox: { runId: f.record.runId, deliveries: { "message:legacy": "unconfirmed" }, state: "unconfirmed" } });
  await f.send("legacy"); const key = await f.send("retry");
  f.control.pending.push({ id: randomUUID() });
  assert.equal((await f.pass()).state, "not_sent");
  assert.equal((await f.read()).codexInbox.deliveries[key], "not_sent");
  f.control.pending = [];
  f.advance(1000); assert.equal((await f.pass()).state, "idle");
  await f.send("newer"); assert.equal((await f.pass()).state, "queued");
  assert.ok((await f.read()).codexInbox.retryAt, "newer work must not erase the older retry deadline");
  f.advance(29000); assert.equal((await f.pass()).state, "queued");
  assert.equal((await f.read()).codexInbox.deliveries[key], "queued");
  assert.equal((await f.read()).codexInbox.deliveries["message:legacy"], "unconfirmed");
  assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 2);
});

test("receipts survive a same-session run replacement; old unidentified uncertainty is not replayed", async t => {
  for (const legacy of [false, true]) await t.test(String(legacy), async t => {
    const f = await fixture(t), key = await f.send("kept");
    if (legacy) await f.patch({ codexInbox: { runId: f.record.runId, deliveries: { [key]: "unconfirmed" }, state: "unconfirmed" } });
    else { f.control.add = async () => { throw new Error("lost"); }; await f.pass(); }
    await f.patch({ runId: randomUUID() });
    f.advance(30001); await f.pass();
    assert.equal((await f.read()).codexInbox.deliveries[key], "unconfirmed");
    assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, legacy ? 0 : 1);
  });
});

test("fresh sessions keep queued and unknown agent-wide work without looking up receipts in another chat", async context => {
  for (const delivery of ["queued", "unconfirmed"]) await context.test(delivery, async subtest => {
    const state = await fixture(subtest), agentId = state.record.agentId;
    const createdAt = new Date(state.deps.now()).toISOString();
    state.workflow.tasks.push({ id: "pending", workflowId: "waiting", status: "pending", targetAgentId: agentId,
      attempts: 0, maxAttempts: 1, createdAt }, { id: "claimed", workflowId: "working", status: "in_progress",
      assignedAgentId: agentId, revision: 1, attempts: 1, execution: { agentId, attempt: 1 }, createdAt,
      instructions: [{ requestId: "queued", status: "queued", createdAt }] });
    const general = await state.send("wide");
    if (delivery === "unconfirmed") state.control.add = async () => { throw new Error("lost response"); };
    assert.equal((await state.pass()).state, delivery);
    const keys = ["task:pending:0", "instruction:claimed:queued", general];
    assert.deepEqual(Object.keys((await state.read()).codexInbox.deliveries).sort(), keys.sort());
    state.control.add = null;
    await state.patch({ nativeSessionId: randomUUID(), runId: randomUUID() });
    state.advance(31000); state.control.calls.length = 0;
    assert.equal((await state.pass()).state, "idle"); assert.equal(state.control.calls.length, 0);
    const fresh = await state.send("fresh");
    assert.equal((await state.pass()).state, "queued");
    const inbox = (await state.read()).codexInbox;
    for (const key of keys) assert.equal(inbox.deliveries[key], delivery);
    assert.deepEqual(Object.values(inbox.receipts).map(receipt => receipt.eventKeys), [[fresh]]);
  });
});

test("automatic pickup excludes day-old tasks and mail before paging, retaining unresolved receipts", async context => {
  const state = await fixture(context), agentId = state.record.agentId;
  const old = await state.send("kept"); await state.pass();
  const createdAt = new Date(state.deps.now()).toISOString();
  for (let index = 0; index < 105; index++) state.workflow.messages.push({ ...state.workflow.messages[0], id: "old-" + index });
  state.advance(86400001);
  const updatedAt = new Date(state.deps.now()).toISOString();
  await state.patch({ lastHeartbeatAt: updatedAt });
  const task = { id: "untouched", createdAt, updatedAt, attempts: 0, maxAttempts: 1, targetAgentId: agentId, status: "pending" };
  state.workflow.tasks.push(task, { ...task, id: "explicit", pendingSince: updatedAt }, { ...task, id: "instructed",
    instructions: [{ status: "queued", requestId: "delivery", createdAt: updatedAt }] });
  const fresh = await state.send("fresh");
  await state.pass();
  const inbox = (await state.read()).codexInbox;
  assert.deepEqual(Object.keys(inbox.deliveries).sort(), [old, fresh, "task:explicit:0", "task:instructed:0"].sort());
  assert.equal(Object.keys(inbox.receipts).length, 2);
  assert.equal(state.workflow.messages[0].status, "unread");
});

test("messages for another conversation cannot fill a native inbox page", async t => {
  const f = await fixture(t), previous = randomUUID();
  await f.send("previous-message", previous);
  for (let i = 0; i < 100; i++) f.workflow.messages.push({ ...f.workflow.messages[0], id: "previous-" + i });
  const current = await f.send("this-conversation", f.record.nativeSessionId), general = await f.send("agent-wide");
  const old = await f.inspect({ messageId: "previous-message" });
  assert.equal(old.message.status, "unread");
  assert.equal(old.inbox.pendingEvents.some(e => e.key === "message:previous-message"), false, "old mail occupied the current native page");
  assert.deepEqual(old.inbox.pendingEvents.map(e => e.key), [current, general]);
  assert.deepEqual(old.inbox.receipts, []);
  assert.equal(old.message.code, "target_session_mismatch");
  await f.pass();
  const [attempt] = Object.values((await f.read()).codexInbox.receipts);
  assert.deepEqual(attempt.eventKeys, [current, general]);
  await f.patch({ nativeSessionId: null });
  assert.equal((await f.inspect({ messageId: "previous-message" })).message.code, "native_session_unconfirmed");
});

test("switching conversations preserves scoped delivery without reading or repeating the old native request", async t => {
  for (const firstState of ["queued", "unconfirmed"]) await t.test(firstState, async t => {
    const f = await fixture(t), first = f.record.nativeSessionId, second = randomUUID();
    const a = await f.send("for-first", first);
    if (firstState === "unconfirmed") f.control.add = async () => { throw new Error("lost response"); };
    assert.equal((await f.pass()).state, firstState);
    f.control.add = null;
    const b = await f.send("for-second", second);
    await f.patch({ nativeSessionId: second, ...(firstState === "queued" ? { runId: randomUUID() } : {}) });
    f.advance(31000);
    const calls = f.control.calls.length;
    const old = await f.inspect({ messageId: "for-first" });
    assert.equal(f.control.calls.length, calls, "the new conversation was queried for an earlier native receipt");
    assert.equal(old.inbox.pendingEvents.some(e => e.key === a), false, "the first conversation's delivery was offered to the second");
    assert.deepEqual(old.inbox.receipts, []);
    assert.equal(old.message.code, "target_session_mismatch");
    assert.equal((await f.pass()).state, "queued");
    const secondInbox = (await f.read()).codexInbox;
    assert.deepEqual(secondInbox.deliveries, { [a]: firstState, [b]: "queued" });
    assert.deepEqual(Object.values(secondInbox.receipts).map(r => r.eventKeys), [[b]]);
    f.advance(31000);
    await f.patch({ nativeSessionId: first, lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
    assert.equal((await f.pass()).state, "idle");
    assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 2);
    f.workflow.messages[0].status = "acked"; await f.writeWorkflow();
    assert.equal((await f.pass()).state, "idle");
    assert.deepEqual((await f.read()).codexInbox.deliveries, { [b]: "queued" });
  });
});

test("native I/O releases the project lock and withdrawal during metadata read cancels delivery", async t => {
  const f = await fixture(t); await f.send("withdrawn");
  const unlocked = async () => {
    const release = await acquireDirectoryLock(path.join(path.dirname(f.file), ".lock"), { waitMs: 0 }); await release();
  };
  f.control.beforeRead = async () => { await unlocked(); f.workflow.messages[0].status = "acked"; await f.writeWorkflow(); };
  assert.equal((await f.pass()).state, "idle");
  assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 0);
  f.control.beforeRead = unlocked;
  await f.send("send"); f.control.add = async params => { await unlocked(); return { queuedSubmission: { id: randomUUID(), clientUserMessageId: params.clientUserMessageId } }; };
  assert.equal((await f.pass()).state, "queued");
});

test("withdrawal during native preflight cancels the batch and preserves remaining unread work", async t => {
  const f = await fixture(t), withdrawn = await f.send("withdrawn"), kept = await f.send("kept");
  const original = f.deps.withMetadataClient;
  f.deps.withMetadataClient = (record, read) => original(record, request => read(async (method, params) => {
    if (method === "thread/queue/list") {
      f.workflow.messages[0].status = "acked"; await f.writeWorkflow();
    }
    return request(method, params);
  }));
  assert.equal((await f.pass()).state, "not_sent");
  assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 0);
  f.advance(30000); assert.equal((await f.pass()).state, "queued");
  const inbox = (await f.read()).codexInbox;
  assert.equal(inbox.deliveries[withdrawn], undefined); assert.equal(inbox.deliveries[kept], "queued");
  assert.deepEqual(Object.values(inbox.receipts)[0].eventKeys, [kept]);
});

test("a native preflight wait cannot bypass interruption, permissions, disable, run replacement or failure", async t => {
  for (const state of ["interrupt", "permission", "disable", "new-run", "failed", "exit"]) await t.test(state, async t => {
    const f = await fixture(t); await f.send("blocked");
    const original = f.deps.withMetadataClient;
    f.deps.withMetadataClient = (record, read) => original(record, request => read(async (method, params) => {
      if (method === "thread/queue/list") {
        if (state === "interrupt") f.control.phase = { phase: "working", event: "Interrupt" };
        if (state === "permission") f.control.phase = { phase: "needs_input" };
        if (state === "disable") await f.patch({ autoReceive: false });
        if (state === "new-run") await f.patch({ runId: randomUUID() });
        if (state === "failed") f.turn({ status: "failed" });
        if (state === "exit") f.control.alive = false;
      }
      return request(method, params);
    }));
    assert.notEqual((await f.pass()).state, "queued");
    assert.equal(f.control.calls.filter(c => c.method === "thread/queue/add").length, 0);
  });
});

test("an acknowledged event prunes its receipt without acknowledging any other message", async t => {
  const f = await fixture(t); const key = await f.send("acked"); await f.pass();
  f.workflow.messages[0].status = "acked"; await f.writeWorkflow(); await f.pass();
  const inbox = (await f.read()).codexInbox;
  assert.equal(inbox.deliveries[key], undefined); assert.deepEqual(inbox.receipts, {}); assert.equal(inbox.state, "idle");
});

test("legacy inbox fallback preserves uncertainty and rechecks the final lifecycle gate", async () => {
  const record = { nativeSessionId: randomUUID(), cwd: path.resolve("fixture") }, attempt = { clientUserMessageId: randomUUID(), turnId: null };
  let sends = 0;
  const deps = { withMetadataClient: async (_record, read) => read(async method => {
    if (method === "thread/read") return { thread: { id: record.nativeSessionId, source: "cli", cwd: record.cwd } };
    throw Object.assign(new Error("PRIVATE unsupported"), { rpcCode: -32601 });
  }), queueLegacyMessage: async () => { sends++; throw new Error("PRIVATE lost response"); } };
  assert.equal((await queueCodexInboxMessage(record, "test", attempt, { ...deps, beforeInboxAdd: async () => false })).state, "not_sent");
  assert.equal(sends, 0);
  const result = await queueCodexInboxMessage(record, "test", attempt, deps);
  assert.equal(result.state, "unconfirmed"); assert.equal(result.receiptProtocol, "legacy"); assert.equal(sends, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.equal((await readCodexInboxReceipt(record, {}, deps)).state, "unconfirmed");
});
