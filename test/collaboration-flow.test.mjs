import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createTask, registerAgent } from "../src/workflow.mjs";
import { observeTerminalEvent, waitForTerminalInbox } from "../src/terminal-activity.mjs";
import { deliverCodexInbox } from "../src/terminals.mjs";
import { configureDesktopWake, deliverDesktopResults } from "../src/desktop-wake.mjs";

const project = "collaboration-flow", owner = "desktop-owner", observer = "desktop-observer";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-collaboration-"));
  const clients = [], sends = [], contexts = new Map();
  t.after(async () => {
    try { await Promise.all(clients.map(client => client.close())); }
    finally {
      assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
      await rm(root, { recursive: true, force: true });
    }
  });
  // The real sender is never used; the saved bindings point only to these fixtures.
  const connectApp = async context => ({
    readThread: async () => ({ id: context.threadId, title: "Synthetic Desktop", state: "idle" }),
    send: async text => { sends.push({ threadId: context.threadId, text }); },
    close: async () => {},
  });
  for (const agentId of [owner, observer]) {
    await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
    const context = { threadId: randomUUID(), pipePath: "fixture-pipe", nodePath: "fixture-node", serverPath: "fixture-adapter" };
    contexts.set(agentId, context);
    await configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, { context, connectApp });
  }
  const connect = async (agentId, record) => {
    const client = new Client({ name: agentId, version: "0.1.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.resolve("src/server.mjs")],
      env: { KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_AUTO_RECEIVE: "0", ...(record ? {
        KELIVO_BRIDGE_PROJECT: project, KELIVO_BRIDGE_AGENT_ID: agentId,
        KELIVO_BRIDGE_TERMINAL_ID: record.id, KELIVO_BRIDGE_RUN_ID: record.runId,
      } : {}) },
    }));
    return client;
  };
  const controller = await connect(owner);
  const worker = async agentType => {
    const agentId = `${agentType}-worker`;
    await registerAgent(root, { project, agentId, agentType, runtime: "external" });
    const record = { schemaVersion: 1, root, project, agentId, agentType, id: randomUUID(), runId: randomUUID(),
      nativeSessionId: randomUUID(), cwd: root, homeDirectory: path.join(root, agentId), autoReceive: true,
      // Only lease/liveness guards are exercised; these are not native CLI launches.
      status: "running", runnerPid: process.pid, cliPid: process.pid,
      lastHeartbeatAt: new Date().toISOString(), revision: 1, history: [], requests: [] };
    const file = path.join(root, ".runtime", "terminals", project, `${record.id}.json`);
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(record.homeDirectory);
    await writeFile(file, JSON.stringify(record));
    return { record, client: await connect(agentId, record) };
  };
  const create = (taskId, record) => createTask(root, { project, taskId, title: taskId,
    kind: "coordination", goal: "Synthetic local combination", targetAgentId: record.agentId, replyToAgentId: owner });
  const deliver = agentId => deliverDesktopResults(root, { project, agentId }, { connectApp, retryMs: 0 });
  return { root, controller, worker, create, deliver, sends, contexts };
}

async function call(client, name, input = {}) {
  const result = await client.callTool({ name, arguments: { project, ...input } });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return result.structuredContent.result;
}
const claim = (worker, task) => call(worker.client, "cli_link_claim_task", {
  taskId: task.id, agentId: worker.record.agentId, expectedRevision: task.revision,
});
const report = (worker, task) => call(worker.client, "cli_link_update_task", {
  taskId: task.id, expectedRevision: task.revision, status: "completed",
  summary: `Synthetic result for ${task.id}`, verification: "Local fixture only",
});
const resultMessages = async (client, agentId = owner) => (await call(client, "cli_link_read_messages", { toAgentId: agentId }))
  .filter(message => message.taskStatus === "completed");

for (const agentType of ["claude", "codex"]) {
  test(`C2 ${agentType} idle notice reaches MCP claim/report and only the owning Desktop result`, async t => {
    const f = await fixture(t), worker = await f.worker(agentType), { record } = worker;
    const taskId = `idle-${agentType}`;
    let pending, notice;
    if (agentType === "claude") {
      const identity = { project, terminalId: record.id, runId: record.runId };
      const event = { hook_event_name: "Stop", cwd: f.root, session_id: record.nativeSessionId };
      await observeTerminalEvent(f.root, identity, event);
      let clock = 0;
      notice = await waitForTerminalInbox(f.root, identity, event, {
        waitMs: 10, now: () => clock,
        sleep: async () => { clock++; pending ??= await f.create(taskId, record); },
      });
    } else {
      const notices = [];
      const deps = { codexQueueAvailable: true, readCodexTurn: async () => null, queueCodexMessage: async (target, prompt) => {
        assert.equal(target.runId, record.runId);
        assert.equal(target.nativeSessionId, record.nativeSessionId);
        notices.push(prompt); return { state: "queued" };
      } };
      const input = { project, terminalId: record.id };
      assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "idle");
      pending = await f.create(taskId, record);
      assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "queued");
      assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "idle");
      assert.equal(notices.length, 1);
      [notice] = notices;
    }
    assert.match(notice, new RegExp(taskId));
    assert.deepEqual(await call(f.controller, "cli_link_get_task", { taskId }), pending,
      "a reminder neither claims the task nor spends its attempt");
    assert.equal(pending.attempts, 0);
    const claimed = await claim(worker, pending);
    assert.equal(claimed.attempts, 1);
    assert.equal(claimed.run.terminalId, record.id);
    assert.equal(claimed.run.runId, record.runId);
    const completed = await report(worker, claimed);
    assert.equal(completed.task.status, "completed");
    assert.equal(completed.task.attempts, 1);
    assert.equal(completed.task.lastPacketId, completed.packet.id);
    assert.equal((await f.deliver(owner)).state, "sent");
    await f.deliver(observer);
    await f.deliver(owner);
    assert.equal(f.sends.length, 1);
    assert.equal(f.sends[0].threadId, f.contexts.get(owner).threadId);
    assert.match(f.sends[0].text, new RegExp(`Task ${taskId}: completed \\(attempt 1\\)`));
    const messages = await resultMessages(f.controller);
    assert.deepEqual(messages.map(message => [message.taskId, message.packetId, message.toAgentId]),
      [[taskId, completed.packet.id, owner]]);
    assert.deepEqual(await resultMessages(f.controller, observer), []);
    assert.deepEqual(await call(f.controller, "cli_link_get_packet", { packetId: messages[0].packetId }), completed.packet);
    assert.equal(completed.packet.sender, agentType);
  });
}

test("Claude /clear keeps the same MCP claim through new instructions and one owning Desktop result", async t => {
  const f = await fixture(t), worker = await f.worker("claude"), { record } = worker;
  const pending = await f.create("clear-continuity", record);
  const claimed = await claim(worker, pending);
  const identity = { project, terminalId: record.id, runId: record.runId };
  const oldSession = record.nativeSessionId, nextSession = randomUUID();
  await observeTerminalEvent(f.root, identity, { hook_event_name: "SessionEnd", reason: "clear", cwd: f.root, session_id: oldSession });
  const start = { hook_event_name: "SessionStart", source: "clear", cwd: f.root, session_id: nextSession };
  const adopted = await observeTerminalEvent(f.root, identity, start);
  const context = adopted.output.hookSpecificOutput.additionalContext;
  assert.match(context, /task context after native \/clear/);
  assert.ok(context.includes(`cli_link_get_task(${JSON.stringify({ project, taskId: pending.id })})`));
  assert.match(context, /attempt 1\b.*do not claim again/);
  assert.equal(adopted.resume, null);
  assert.deepEqual(await call(worker.client, "cli_link_get_task", { taskId: pending.id }), claimed,
    "adoption preserves the existing task, claim, attempt and execution");
  const current = JSON.parse(await readFile(path.join(f.root, ".runtime", "terminals", project, record.id + ".json"), "utf8"));
  assert.equal(current.nativeSessionId, nextSession);
  assert.equal(current.runId, record.runId);
  assert.deepEqual(current.previousNativeSessionIds, [oldSession]);

  const appended = await call(f.controller, "cli_link_add_task_instruction", { taskId: pending.id,
    requestId: "after-clear", expectedRevision: claimed.revision, body: "Synthetic follow-up after clearing." });
  const notification = await observeTerminalEvent(f.root, identity, { hook_event_name: "PostToolUse", tool_name: "Bash", cwd: f.root, session_id: nextSession });
  assert.match(notification.output.hookSpecificOutput.additionalContext, /after-clear/);
  assert.deepEqual(await observeTerminalEvent(f.root, identity, { ...start, session_id: oldSession }), { output: {}, resume: null });
  const receipt = await call(worker.client, "cli_link_receive_task_instructions", { taskId: pending.id, agentId: record.agentId,
    expectedRevision: appended.task.revision, expectedAttempt: claimed.attempts, instructionIds: ["after-clear"] });
  const received = await call(worker.client, "cli_link_get_task", { taskId: pending.id });
  assert.equal(received.instructions[0].status, "received");
  assert.equal(receipt.task.attempts, claimed.attempts);
  assert.deepEqual(received.run, claimed.run);
  const completed = await report(worker, received);
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.task.attempts, 1);
  assert.equal(completed.task.execution.startedAt, claimed.execution.startedAt);
  assert.equal((await f.deliver(owner)).state, "sent");
  await f.deliver(owner); await f.deliver(observer);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0].threadId, f.contexts.get(owner).threadId);
  assert.deepEqual((await resultMessages(f.controller)).map(message => [message.taskId, message.packetId]),
    [[pending.id, completed.packet.id]]);
  assert.deepEqual(await resultMessages(f.controller, observer), []);
});

test("C6 the owner reads both planned task/attempt/packet results only after both workers finish", async t => {
  const f = await fixture(t);
  const workers = [await f.worker("claude"), await f.worker("codex")];
  const taskIds = ["parallel-claude", "parallel-codex"];
  const pending = await Promise.all(workers.map((worker, index) => f.create(taskIds[index], worker.record)));
  const claimed = await Promise.all(workers.map((worker, index) => claim(worker, pending[index])));
  assert.deepEqual(claimed.map(task => [task.id, task.status, task.attempts]),
    [[taskIds[0], "in_progress", 1], [taskIds[1], "in_progress", 1]]);
  const first = await report(workers[0], claimed[0]);
  assert.equal((await f.deliver(owner)).state, "sent");
  const partial = await Promise.all(taskIds.map(taskId => call(f.controller, "cli_link_get_task", { taskId })));
  assert.deepEqual(partial.map(task => [task.id, task.status, task.attempts, task.lastPacketId]),
    [[taskIds[0], "completed", 1, first.packet.id], [taskIds[1], "in_progress", 1, null]]);
  assert.deepEqual((await resultMessages(f.controller)).map(message => [message.taskId, message.packetId]),
    [[taskIds[0], first.packet.id]], "the first notification does not supply the other planned result");
  assert.doesNotMatch(f.sends[0].text, new RegExp(taskIds[1]));
  assert.deepEqual(await call(f.controller, "cli_link_get_packet", { packetId: first.packet.id }), first.packet);
  const second = await report(workers[1], claimed[1]);
  assert.equal((await f.deliver(owner)).state, "sent");
  await f.deliver(owner);
  await f.deliver(observer);
  assert.equal(f.sends.length, 2);
  assert.ok(f.sends.every(send => send.threadId === f.contexts.get(owner).threadId));
  const complete = await Promise.all(taskIds.map(taskId => call(f.controller, "cli_link_get_task", { taskId })));
  const expected = [[taskIds[0], "completed", 1, first.packet.id], [taskIds[1], "completed", 1, second.packet.id]];
  assert.deepEqual(complete.map(task => [task.id, task.status, task.attempts, task.lastPacketId]), expected);
  assert.notEqual(first.packet.id, second.packet.id);
  const messages = await resultMessages(f.controller);
  assert.deepEqual(messages.map(message => [message.taskId, message.packetId]).sort(),
    [[taskIds[0], first.packet.id], [taskIds[1], second.packet.id]].sort());
  const packets = await Promise.all(complete.map(task => call(f.controller, "cli_link_get_packet", { packetId: task.lastPacketId })));
  assert.deepEqual(packets, [first.packet, second.packet]);
  assert.deepEqual(packets.map(packet => packet.sender), ["claude", "codex"]);
  assert.deepEqual(await resultMessages(f.controller, observer), []);
});
