import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { claimTerminalTask, sendTerminalMessage } from "../src/terminals.mjs";
import { createTask, getTask, readMessages, registerAgent } from "../src/workflow.mjs";

async function fixture(t, agentType = "codex") {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-message-sender-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const project = "sender-fixture", agentId = `terminal-${agentType}-${randomUUID()}`;
  const record = { schemaVersion: 1, project, id: randomUUID(), runId: randomUUID(), agentId, agentType,
    status: "running", runnerPid: 300020, cliPid: 300021, autoReceive: false };
  const directory = path.join(root, ".runtime", "terminals", project);
  await mkdir(directory, { recursive: true });
  const recordFile = path.join(directory, record.id + ".json");
  const save = value => writeFile(recordFile, JSON.stringify(value));
  await save(record);
  const agent = await registerAgent(root, { project, agentId, agentType, runtime: "external" });
  const task = await createTask(root, { project, title: "Unclaimed fixture work", goal: "No model request", kind: "research", targetAgentId: agentId });
  const alive = new Set([record.runnerPid, record.cliPid]);
  const env = { KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: project, KELIVO_BRIDGE_AGENT_ID: agentId,
    KELIVO_BRIDGE_TERMINAL_ID: record.id, KELIVO_BRIDGE_RUN_ID: record.runId };
  return { root, project, agentId, record, agent, task, directory, recordFile, save, alive, env,
    stateFile: path.join(root, project, "workflow-state.json"),
    input: { project, fromAgentId: agentId, toAgentId: "controller", taskId: task.id, kind: "question", body: "Synthetic question" },
    deps: { env, isAlive: pid => alive.has(pid), readProcessStartTimes: async () => [] } };
}

test("App wake hints are scoped to an offline opt-in and never change or retry the queued message", async context => {
  const sender = await fixture(context), conversationId = randomUUID(), agentId = "agy-app-" + conversationId;
  const base = path.join(sender.root, ".runtime", "antigravity-app"), project = sender.project;
  const file = path.join(base, project, agentId + ".json");
  await mkdir(path.dirname(file), { recursive: true });
  const binding = { project, conversationId, agentId, enabled: true, autoWake: true };
  const send = () => sendTerminalMessage(sender.root, { ...sender.input, toAgentId: agentId }, sender.deps);
  await writeFile(file, JSON.stringify(binding));
  assert.match((await send()).deliveryHint, /Queued.*Open the App/);
  await writeFile(file, JSON.stringify({ ...binding, autoWake: false }));
  assert.equal((await send()).deliveryHint, undefined);
  await writeFile(file, JSON.stringify(binding));
  await writeFile(path.join(base, "service.json"), JSON.stringify({ checkedAt: new Date().toISOString() }));
  assert.equal((await send()).deliveryHint, undefined);
  await writeFile(file, "invalid");
  assert.equal((await send()).status, "unread");
  const messages = await readMessages(sender.root, { project, toAgentId: agentId });
  assert.equal(messages.length, 4);
  assert.ok(messages.every(message => message.deliveryHint === undefined && message.status === "unread"));
});

for (const agentType of ["codex", "claude", "antigravity"]) test(agentType + " messages keep their live sender without requiring a claim or inbox opt-in", async t => {
  const f = await fixture(t, agentType), beforeRecord = await readFile(f.recordFile);
  const peer = await createTask(f.root, { project: f.project, title: "Peer work", goal: "Synthetic related discussion", kind: "research" });
  const sent = await sendTerminalMessage(f.root, { ...f.input, taskId: peer.id }, f.deps);
  assert.equal(sent.fromAgentId, f.agentId); assert.equal(sent.toAgentId, "controller"); assert.equal(sent.taskId, peer.id);
  const broadcast = await sendTerminalMessage(f.root, { ...f.input, toAgentId: undefined, taskId: undefined }, f.deps);
  assert.equal(broadcast.fromAgentId, f.agentId); assert.equal(broadcast.toAgentId, null);
  const messages = await readMessages(f.root, { project: f.project, toAgentId: "controller" });
  assert.deepEqual(messages.map(item => item.id), [sent.id, broadcast.id]);
  assert.deepEqual(await getTask(f.root, f.project, f.task.id), f.task);
  assert.deepEqual(await getTask(f.root, f.project, peer.id), peer);
  assert.deepEqual(await readFile(f.recordFile), beforeRecord);
});

test("a bound sender mismatch or incomplete launch binding is refused without writing a message or revision", async t => {
  const f = await fixture(t), before = await readFile(f.stateFile);
  for (const change of [{ fromAgentId: "terminal-codex-fake" }, { fromAgentId: "bridge-coordinator" },
    { fromAgentId: "controller" }, { fromAgentId: undefined }, { project: "other-project" }]) {
    await assert.rejects(sendTerminalMessage(f.root, { ...f.input, ...change }, f.deps), { code: "terminal_identity_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before);
  }
  for (const [key, value] of [["KELIVO_BRIDGE_ROOT", path.join(f.root, "other")], ["KELIVO_BRIDGE_ROOT", undefined],
    ["KELIVO_BRIDGE_PROJECT", "other-project"], ["KELIVO_BRIDGE_AGENT_ID", "other-agent"],
    ["KELIVO_BRIDGE_TERMINAL_ID", undefined], ["KELIVO_BRIDGE_RUN_ID", undefined], ["KELIVO_BRIDGE_RUN_ID", ""]]) {
    await assert.rejects(sendTerminalMessage(f.root, f.input, { ...f.deps, env: { ...f.env, [key]: value } }),
      { code: "terminal_identity_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before);
  }
});

test("obsolete runs, changed record owners, exited processes and reused PIDs cannot send", async t => {
  const f = await fixture(t), before = await readFile(f.stateFile);
  for (const change of [{ runId: randomUUID() }, { agentId: "other-agent" }, { agentType: "system" }]) {
    await f.save({ ...f.record, ...change });
    await assert.rejects(sendTerminalMessage(f.root, f.input, f.deps), { code: "terminal_identity_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before);
  }
  for (const change of [{ status: "starting" }, { status: "exited" }, { runnerPid: null }, { cliPid: 300023 }]) {
    await f.save({ ...f.record, ...change });
    await assert.rejects(sendTerminalMessage(f.root, f.input, f.deps), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before);
  }
  await f.save(f.record);
  for (const pid of [f.record.runnerPid, f.record.cliPid]) {
    f.alive.delete(pid);
    await assert.rejects(sendTerminalMessage(f.root, f.input, f.deps), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before); f.alive.add(pid);
  }
  const at = "2026-12-06T00:00:00.000Z";
  for (const role of ["runner", "cli"]) {
    const pid = f.record[role + "Pid"];
    await f.save({ ...f.record, history: [{ event: role + "_started", runId: f.record.runId, [role + "Pid"]: pid, at }] });
    await assert.rejects(sendTerminalMessage(f.root, f.input, { ...f.deps,
      readProcessStartTimes: async () => [{ pid, startedAt: "2026-12-06T00:00:03.000Z" }] }), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(f.stateFile), before);
  }
});

test("a recovery-context question may be sent while task pickup still requires the handoff", async t => {
  const f = await fixture(t);
  await f.save({ ...f.record, sessionRecovery: { state: "ready" } });
  const recordBefore = await readFile(f.recordFile);
  const claim = { project: f.project, taskId: f.task.id, agentId: f.agentId,
    expectedRevision: f.task.revision, expectedAgentRevision: f.agent.revision };
  await assert.rejects(claimTerminalTask(f.root, claim, f.deps), { code: "recovery_context_required" });
  const sent = await sendTerminalMessage(f.root, f.input, f.deps);
  assert.equal(sent.fromAgentId, f.agentId);
  await assert.rejects(claimTerminalTask(f.root, claim, f.deps), { code: "recovery_context_required" });
  assert.deepEqual(await getTask(f.root, f.project, f.task.id), f.task);
  assert.deepEqual(await readFile(f.recordFile), recordBefore);
});

test("sending holds the existing terminal lock through the workflow commit, then releases both", { timeout: 10000 }, async t => {
  const f = await fixture(t), checked = Promise.withResolvers();
  const workflowLock = path.join(f.root, f.project, ".workflow.lock");
  const terminalLock = path.join(f.directory, ".lock");
  const releaseWorkflow = await acquireDirectoryLock(workflowLock);
  const sending = sendTerminalMessage(f.root, f.input, { ...f.deps, isAlive: pid => {
    if (pid === f.record.cliPid) checked.resolve();
    return f.alive.has(pid);
  } });
  try {
    await checked.promise;
    await assert.rejects(acquireDirectoryLock(terminalLock, { waitMs: 40 }), { code: "LOCK_BUSY" });
    assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).messages.length, 1, "only the existing task-ready notice exists before commit");
  } finally { await releaseWorkflow(); }
  const sent = await sending;
  const releaseTerminal = await acquireDirectoryLock(terminalLock, { waitMs: 100 }); await releaseTerminal();
  const after = JSON.parse(await readFile(f.stateFile, "utf8"));
  assert.equal(after.messages.filter(message => message.id === sent.id).length, 1);
  assert.deepEqual(await getTask(f.root, f.project, f.task.id), f.task);
});

test("Desktop and independently connected clients retain the unbound message path", async t => {
  const f = await fixture(t);
  for (const fromAgentId of ["desktop-controller", "independent-cc"]) {
    const result = await sendTerminalMessage(f.root, { ...f.input, fromAgentId }, { env: {}, isAlive: () => { throw new Error("No native lease to inspect"); } });
    assert.equal(result.fromAgentId, fromAgentId);
  }
});
