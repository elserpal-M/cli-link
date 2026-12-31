import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { registerAgent, createTask, claimTask, updateTask, getTask, sendMessage } from "../src/workflow.mjs";
import { configureDesktopWake, configureDesktopRecovery, deliverDesktopRecovery, deliverDesktopResults,
  startDesktopWakeMonitor } from "../src/desktop-wake.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-active-discovery-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = "active-discovery", agentId = "desktop-owner", worker = "worker";
  for (const [id, runtime] of [[agentId, "desktop"], [worker, "external"]])
    await registerAgent(root, { project, agentId: id, agentType: "codex", runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_ONLY" };
  const f = { root, project, agentId, worker, context, reads: 0, sends: [],
    thread: { id: context.threadId, state: "active", latestTurn: { id: "busy-turn", status: "inProgress" } } };
  f.file = path.join(root, ".runtime/desktop-wake", project, agentId + ".json");
  f.saved = async () => JSON.parse(await fs.readFile(f.file, "utf8"));
  f.connectApp = async () => ({ context, readThread: async () => {
    f.reads++;
    if (f.failRead) throw new Error("Synthetic connection failure");
    return structuredClone(f.thread);
  }, send: async value => { f.sends.push(value); }, close: async () => {} });
  const binding = await configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, { context, connectApp: f.connectApp });
  await configureDesktopRecovery(root, { project, agentId, enabled: true, expectedRevision: binding.revision, resumeGoal: false }, { connectApp: f.connectApp });
  const saved = await f.saved();
  saved.agentHeartbeatCheckedAt = new Date().toISOString();
  await fs.writeFile(f.file, JSON.stringify(saved));
  f.observe = async (extra = {}) => {
    let activeObservation;
    const result = await deliverDesktopRecovery(root, { project, agentId }, { connectApp: f.connectApp, pollMs: 0,
      onActiveObservation: value => { activeObservation = value; }, ...extra });
    return { result, activeObservation };
  };
  f.results = activeObservation => deliverDesktopResults(root, { project, agentId }, { connectApp: f.connectApp, retryMs: 0, activeObservation });
  f.finish = async () => {
    let task = await createTask(root, { project, taskId: "result", title: "Synthetic", goal: "Synthetic only", targetAgentId: worker, replyToAgentId: agentId });
    task = await claimTask(root, { project, taskId: task.id, agentId: worker, expectedRevision: task.revision });
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "completed", summary: "Synthetic result" });
  };
  f.idle = () => { f.thread.state = "idle"; f.thread.latestTurn = { id: "idle-turn", status: "completed" }; };
  return f;
}

function countWorkflowReads(t, f) {
  const original = fs.readFile, statePath = path.join(f.root, f.project, "workflow-state.json"), counts = { reads: 0 };
  fs.readFile = async (file, ...args) => { if (file === statePath) counts.reads++; return original(file, ...args); };
  syncBuiltinESMExports();
  t.after(() => { fs.readFile = original; syncBuiltinESMExports(); });
  return counts;
}

test("a fresh active recovery skips result discovery and idle on the next pass delivers once", async t => {
  const f = await fixture(t); await f.finish();
  const observed = await f.observe(); assert.ok(observed.activeObservation);
  const before = await f.saved(), counts = countWorkflowReads(t, f), appReads = f.reads;
  await f.results(observed.activeObservation);
  assert.equal(counts.reads, 0); assert.equal(f.reads, appReads); assert.equal(f.sends.length, 0);
  assert.deepEqual((await f.saved()).deliveries, before.deliveries);
  assert.equal(JSON.stringify(await f.saved()).includes("activeObservation"), false);
  f.idle(); const idle = await f.observe(); assert.equal(idle.activeObservation, undefined);
  assert.equal((await f.results(idle.activeObservation)).state, "sent"); assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /Task result: completed/);
  await f.results(); assert.equal(f.sends.length, 1);
});

for (const condition of ["poll-throttle", "binding-lock-busy", "connection-failure", "attention"]) {
  test(`${condition} cannot turn saved running state into a fresh active observation`, async t => {
    const f = await fixture(t); await f.finish(); await f.observe();
    let release;
    if (condition === "binding-lock-busy") release = await acquireDirectoryLock(f.file + ".lock");
    if (condition === "connection-failure") f.failRead = true;
    if (condition === "attention") f.thread.needsAttention = true;
    let observed;
    try { observed = await f.observe(condition === "poll-throttle" ? { pollMs: 60000 } : {}); }
    finally { await release?.(); }
    assert.equal(observed.activeObservation, undefined);
    f.failRead = false; f.thread.needsAttention = false; f.idle();
    const counts = countWorkflowReads(t, f);
    assert.equal((await f.results(observed.activeObservation)).state, "sent");
    assert.ok(counts.reads >= 1); assert.equal(f.sends.length, 1);
  });
}

for (const change of ["revision", "checked-at", "recovery-off", "thread"]) {
  test(`a ${change} change invalidates the active discovery hint under the binding lock`, async t => {
    const f = await fixture(t); await f.finish();
    const { activeObservation } = await f.observe(), saved = await f.saved();
    if (change === "revision") saved.revision++;
    if (change === "checked-at") saved.recovery.checkedAt = new Date(Date.parse(saved.recovery.checkedAt) + 1).toISOString();
    if (change === "recovery-off") saved.recovery.enabled = false;
    if (change === "thread") {
      saved.threadId = "22222222-2222-4222-8222-222222222222";
      saved.context.threadId = saved.threadId; f.context.threadId = saved.threadId; f.thread.id = saved.threadId;
    }
    await fs.writeFile(f.file, JSON.stringify(saved)); f.idle();
    const counts = countWorkflowReads(t, f);
    assert.equal((await f.results(activeObservation)).state, "sent");
    assert.ok(counts.reads >= 1); assert.equal(f.sends.length, 1);
  });
}

test("an active hint migrates a legacy binding without swallowing recent unread mail", async t => {
  const f = await fixture(t);
  const message = await sendMessage(f.root, { project: f.project, fromAgentId: f.worker, toAgentId: f.agentId,
    kind: "status", body: "Synthetic historical message" });
  const saved = await f.saved(); delete saved.messageWakeVersion;
  await fs.writeFile(f.file, JSON.stringify(saved));
  const { activeObservation } = await f.observe(); await f.results(activeObservation);
  const migrated = await f.saved();
  assert.equal(migrated.messageWakeVersion, 1);
  assert.equal(migrated.deliveries["message:" + message.id], undefined);
  assert.equal(f.sends.length, 0);
  f.idle(); await f.results();
  assert.equal((await f.saved()).deliveries["message:" + message.id].state, "sent");
  assert.ok(f.sends[0].includes(message.id));
  f.thread.latestTurn.id = "next-turn";
  await f.results(); assert.equal(f.sends.length, 1);
});

test("the monitor uses only the current pass observation and keeps active guards polling", async t => {
  const f = await fixture(t); await f.finish();
  const counts = countWorkflowReads(t, f), initialReads = f.reads;
  const monitor = startDesktopWakeMonitor(f.root, { intervalMs: 10, pollMs: 0, retryMs: 0,
    connectApp: f.connectApp, readDesktopLifecycle: async () => ({ state: "present" }) });
  const until = async predicate => {
    const deadline = Date.now() + 3000;
    while (!predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(predicate(), "synthetic monitor did not finish its bounded observation");
  };
  try {
    await until(() => f.reads >= initialReads + 2);
    assert.equal(counts.reads, 0); assert.equal(f.sends.length, 0);
    f.idle(); await until(() => f.sends.length === 1);
  } finally { await monitor.close(); }
  assert.equal(f.sends.length, 1); assert.ok(counts.reads >= 1);
  assert.equal((await getTask(f.root, f.project, "result")).status, "completed");
});
