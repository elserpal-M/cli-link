import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTask, heartbeatAgent, listAgents, registerAgent, sendMessage, withProjectLock } from "../src/workflow.mjs";
import { configureDesktopRecovery, configureDesktopWake, deliverDesktopRecovery, deliverDesktopResults } from "../src/desktop-wake.mjs";

const otherThread = "22222222-2222-4222-8222-222222222222";
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t, { recovery = true, wake = false } = {}) {
  const parent = path.resolve(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "desktop-heartbeat-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  const project = "heartbeat", agentId = "desktop";
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_PIPE" };
  const f = { root, project, agentId, context, time: Date.now(), reads: 0, sends: [], input: { project, agentId },
    thread: { id: context.threadId, state: "active", archived: false, latestTurn: { id: "active-turn", status: "inProgress" } } };
  f.deps = { now: () => f.time, pollMs: 0, retryMs: 0, env: {}, connectApp: async () => {
    if (f.connectFails) throw new Error("Synthetic connection failure");
    return { context: f.appContext ?? context, readThread: async () => {
      f.reads++; await f.onRead?.();
      if (f.readFails) throw new Error("Synthetic read failure");
      return structuredClone(f.thread);
    }, send: async prompt => { f.sends.push(prompt); }, close: async () => {} };
  } };
  f.file = path.join(root, project, "workflow-state.json");
  f.bytes = () => readFile(f.file, "utf8");
  f.snapshot = async () => JSON.parse(await f.bytes());
  f.agent = state => state.agents.find(agent => agent.agentId === agentId);
  f.edit = operation => withProjectLock(root, project, operation);
  f.pump = () => deliverDesktopRecovery(root, f.input, f.deps);
  f.results = () => deliverDesktopResults(root, f.input, f.deps);
  f.advance = seconds => { f.time += seconds * 1000; };
  for (const [id, runtime] of [[agentId, "desktop"], ["other-desktop", "desktop"], ["cli", "cli"]])
    await registerAgent(root, { project, agentId: id, agentType: "codex", runtime, quality: "normal" });
  await registerAgent(root, { project: "other-project", agentId, agentType: "codex", runtime: "desktop" });
  await createTask(root, { project, taskId: "retained-task", title: "Synthetic task", goal: "Keep attempt and budget", maxAttempts: 2 });
  const binding = await configureDesktopWake(root, { ...f.input, enabled: wake, expectedRevision: 0 }, { ...f.deps, context });
  await configureDesktopRecovery(root, { ...f.input, enabled: recovery, expectedRevision: binding.revision, resumeGoal: false }, f.deps);
  await f.edit(state => { for (const agent of state.agents) agent.lastSeenAt = new Date(f.time - 6 * 60 * 1000).toISOString(); });
  f.reads = 0;
  return f;
}

test("a fresh native observation refreshes only the bound Desktop and persists a shared one-minute throttle", async t => {
  const f = await fixture(t, { wake: true });
  const otherFile = path.join(f.root, "other-project", "workflow-state.json"), otherBytes = await readFile(otherFile, "utf8");
  const before = await f.snapshot();
  assert.equal((await listAgents(f.root, f.project)).find(agent => agent.agentId === f.agentId).stale, true);
  assert.equal((await f.pump()).recovery.state, "running");
  const expected = structuredClone(before);
  expected.revision++;
  f.agent(expected).lastSeenAt = new Date(f.time).toISOString();
  assert.deepEqual(await f.snapshot(), expected);
  assert.equal((await listAgents(f.root, f.project)).find(agent => agent.agentId === f.agentId).stale, false);
  assert.equal((await listAgents(f.root, f.project)).find(agent => agent.agentId === "cli").stale, true);
  for (let second = 1; second < 60; second++) { f.advance(1); await f.pump(); }
  assert.deepEqual(await f.snapshot(), expected, "guard ticks do not rewrite workflow state or bump its revision");
  f.advance(1); await f.pump();
  expected.revision++; f.agent(expected).lastSeenAt = new Date(f.time).toISOString();
  assert.deepEqual(await f.snapshot(), expected);
  await sendMessage(f.root, { project: f.project, fromAgentId: "other-desktop", toAgentId: f.agentId, body: "Synthetic pending work" });
  const bytes = await f.bytes();
  assert.equal((await f.results()).state, "waiting_for_desktop");
  assert.equal(await f.bytes(), bytes, "result wake shares the durable binding throttle");
  assert.equal(await readFile(otherFile, "utf8"), otherBytes);
  assert.deepEqual(f.sends, []);
});

for (const state of ["active", "idle", "notLoaded"]) test(`fresh ${state} observations retain manual policy and failure fields`, async t => {
  const f = await fixture(t);
  f.thread.state = state; f.thread.latestTurn = { id: "finished", status: "completed" };
  await f.edit(snapshot => Object.assign(f.agent(snapshot), { status: "unavailable", quality: "degraded", failureCount: 3,
    cooldownUntil: new Date(f.time + 300000).toISOString(), lastFailureCode: "retained", note: "User pause", revision: 17 }));
  const expected = await f.snapshot(); expected.revision++;
  f.agent(expected).lastSeenAt = new Date(f.time).toISOString();
  await f.pump();
  assert.deepEqual(await f.snapshot(), expected);
  const agent = (await listAgents(f.root, f.project)).find(item => item.agentId === f.agentId);
  assert.equal(agent.effectiveStatus, "unavailable"); assert.equal(agent.coolingDown, true);
  assert.deepEqual(f.sends, []);
});

for (const mode of ["connect-failed", "read-failed", "archived", "wrong-thread", "missing-thread-id", "wrong-context", "unknown-state", "system-error", "slow-read", "aborted", "disabled"])
  test(`${mode} cannot refresh an agent from saved or unusable evidence`, async t => {
    const f = await fixture(t, { recovery: mode !== "disabled" });
    if (mode === "connect-failed") f.connectFails = true;
    if (mode === "read-failed") f.readFails = true;
    if (mode === "archived") f.thread.archived = true;
    if (mode === "wrong-thread") f.thread.id = otherThread;
    if (mode === "missing-thread-id") delete f.thread.id;
    if (mode === "wrong-context") f.appContext = { ...f.context, threadId: otherThread };
    if (mode === "unknown-state") f.thread.state = "unknown";
    if (mode === "system-error") f.thread.state = "systemError";
    if (mode === "slow-read") f.onRead = () => f.advance(16);
    if (mode === "aborted") { const controller = new AbortController(); f.deps.signal = controller.signal; f.onRead = () => controller.abort(); }
    const before = await f.bytes();
    await f.pump();
    assert.equal(await f.bytes(), before);
    if (mode === "disabled") assert.equal(f.reads, 0);
    assert.deepEqual(f.sends, []);
  });

for (const mode of ["removed", "changed-runtime", "changed-agent-type"]) test(`registration ${mode} during a native read is not recreated or refreshed`, async t => {
  const f = await fixture(t);
  let expected;
  f.onRead = async () => {
    await f.edit(state => {
      if (mode === "removed") state.agents = state.agents.filter(agent => agent.agentId !== f.agentId);
      if (mode === "changed-runtime") f.agent(state).runtime = "external";
      if (mode === "changed-agent-type") f.agent(state).agentType = "claude";
    });
    expected = await f.bytes();
  };
  await f.pump();
  assert.equal(await f.bytes(), expected);
  assert.deepEqual(f.sends, []);
});

test("result-only wake refreshes on its existing native read, not empty inbox polling", async t => {
  const f = await fixture(t, { recovery: false, wake: true });
  const before = await f.bytes();
  await f.results();
  assert.equal(f.reads, 0); assert.equal(await f.bytes(), before);
  await sendMessage(f.root, { project: f.project, fromAgentId: "other-desktop", toAgentId: f.agentId, body: "Synthetic pending work" });
  const expected = await f.snapshot(); expected.revision++; f.agent(expected).lastSeenAt = new Date(f.time).toISOString();
  assert.equal((await f.results()).state, "waiting_for_desktop");
  assert.deepEqual(await f.snapshot(), expected); assert.deepEqual(f.sends, []);
});

test("the binding throttle avoids taking the workflow lock on one-second recovery polls", { timeout: 5000 }, async t => {
  const f = await fixture(t); await f.pump(); f.advance(1);
  const before = await f.bytes(), ready = deferred(), release = deferred();
  const holder = f.edit(async () => { ready.resolve(); await release.promise; });
  await ready.promise;
  let timer;
  try {
    const result = await Promise.race([f.pump(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Heartbeat waited for a throttled workflow lock")), 1000); })]);
    assert.equal(result.recovery.state, "running");
  } finally { clearTimeout(timer); release.resolve(); await holder; }
  const expected = JSON.parse(before); expected.revision++;
  assert.deepEqual(await f.snapshot(), expected, "only the explicit holder transaction committed");
});

test("a fresh read that ages while waiting for the project lock cannot update lastSeenAt", { timeout: 5000 }, async t => {
  const f = await fixture(t), ready = deferred(), release = deferred(), observed = deferred();
  const before = await f.snapshot();
  const holder = f.edit(async () => { ready.resolve(); await release.promise; });
  await ready.promise;
  f.onRead = () => observed.resolve();
  const poll = f.pump();
  try { await observed.promise; f.advance(16); }
  finally { release.resolve(); await holder; }
  assert.equal((await poll).recovery.state, "running");
  before.revision++;
  assert.deepEqual(await f.snapshot(), before);
});

test("ordinary CLI heartbeat and five-minute stale detection remain unchanged", async t => {
  const f = await fixture(t);
  const before = await f.snapshot(), input = { project: f.project, agentId: "cli" };
  const cli = await heartbeatAgent(f.root, input);
  assert.equal(cli.stale, false); assert.equal(cli.runtime, "cli");
  const expected = structuredClone(before); expected.revision++;
  expected.agents.find(agent => agent.agentId === "cli").lastSeenAt = cli.lastSeenAt;
  assert.deepEqual(await f.snapshot(), expected);
  assert.equal((await listAgents(f.root, f.project)).find(agent => agent.agentId === f.agentId).stale, true);
  await assert.rejects(heartbeatAgent(f.root, { project: f.project, agentId: "missing" }), /not registered/);
});
