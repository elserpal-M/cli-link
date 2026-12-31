import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { schedulePass } from "../src/coordinator.mjs";
import { executeWorker } from "../src/worker.mjs";
import {
  acknowledgeMessage, claimTask, createTask, createWorkflow, getTask, heartbeatAgent, listAgents,
  readMessages, recommendAgent, registerAgent, sendMessage, setAgentStatus,
  updateTask, waitForMessage,
} from "../src/workflow.mjs";

const project = "desktop-fixture";
const desktopId = "codex-desktop-conversation-a";
const otherDesktopId = "codex-desktop-conversation-b";
const claudeId = "claude-code";

async function connect(root, name) {
  const client = new Client({ name, version: "0.1.0" });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("src/server.mjs")],
    env: { ...process.env, KELIVO_BRIDGE_ROOT: root },
  }));
  return client;
}

async function call(client, name, input = {}) {
  const result = await client.callTool({ name, arguments: { project, ...input } });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  return result.structuredContent.result;
}

async function registerParticipants(root) {
  await registerAgent(root, { project, agentId: desktopId, agentType: "codex", runtime: "desktop", quality: "normal" });
  await registerAgent(root, { project, agentId: claudeId, agentType: "claude", runtime: "cli" });
}

test("Desktop MCP delegates to a fixture CLI, answers its question, and performs the reserved review", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-roundtrip-"));
  const root = path.join(directory, "shared");
  const source = path.join(directory, "source");
  const oldClaude = process.env.CLAUDE_BIN;
  const clients = [];
  try {
    assert.equal(spawnSync("git", ["init", "--quiet", source], { windowsHide: true }).status, 0);
    assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline"], { windowsHide: true }).status, 0);
    const fixture = path.join(directory, "desktop-worker.mjs");
    await writeFile(fixture, await readFile(new URL("../fixtures/desktop-worker.mjs", import.meta.url)));
    const command = path.join(directory, process.platform === "win32" ? "fixture-claude.cmd" : "fixture-claude");
    const quoteSh = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(command, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0desktop-worker.mjs"\r\n`
      : `#!/bin/sh\nexec ${quoteSh(process.execPath)} ${quoteSh(fixture)}\n`, { mode: 0o700 });
    process.env.CLAUDE_BIN = command;
    const desktop = await connect(root, "desktop-owner-fixture");
    clients.push(desktop);
    const observer = await connect(root, "other-desktop-fixture");
    clients.push(observer);
    await call(desktop, "cli_link_register_agent", { agentId: desktopId, agentType: "codex", runtime: "desktop" });
    await call(desktop, "cli_link_register_agent", { agentId: claudeId, agentType: "claude", runtime: "cli" });
    const workflow = await call(desktop, "cli_link_create_workflow", {
      title: "Desktop owns the review", goal: "Create one output after asking Desktop for the file and content.",
      cwd: source, implementationAgentId: claudeId, reviewAgentId: desktopId, replyToAgentId: desktopId,
    });
    // Workspace setup has its own contract; do not spend the message wait's
    // deadline checking out Git files before the synthetic worker can start.
    await call(desktop, "cli_link_prepare_task", { taskId: workflow.implementation.id });
    const waiting = { toAgentId: desktopId, taskId: workflow.implementation.id, timeoutMs: 10000 };
    const run = (onResult) => schedulePass({ root, project, execute: true, native: false, timeoutMs: 10000 }, {
      runWorker: async (input) => {
        assert.equal(input.agent.agentId, claudeId, "Only the local fixture CLI may run");
        const result = await executeWorker(input);
        onResult?.();
        return result;
      },
    });
    const runAndWait = async () => {
      // Start the message clock after the worker returns, before verification publishes its reply.
      // Also surface a pass that ended before it could launch the fixture.
      const returned = Promise.withResolvers();
      const pass = run(returned.resolve);
      await Promise.race([returned.promise, pass]);
      return Promise.all([call(desktop, "cli_link_wait_for_message", waiting), pass]);
    };
    const [question, first] = await runAndWait();
    assert.equal(first.action, "blocked");
    assert.equal(question.status, "messages", JSON.stringify({ action: first.action, code: first.code,
      waitStatus: question.status, taskStatus: question.task?.status }));
    assert.equal(question.messages[0].kind, "question", JSON.stringify({ action: first.action, code: first.code,
      taskStatus: question.task.status, attempts: question.task.attempts, event: question.messages[0].event }));
    assert.equal(question.task.needsInput, true);
    assert.match(question.messages[0].body, /Which output file/);
    assert.equal((await call(observer, "cli_link_wait_for_message", { toAgentId: otherDesktopId, timeoutMs: 0 })).status, "timeout");
    assert.equal((await listAgents(root, project)).find((agent) => agent.agentId === claudeId).failureCount, 0);
    await call(desktop, "cli_link_ack_message", { messageId: question.messages[0].id, agentId: desktopId });
    await call(desktop, "cli_link_send_message", {
      fromAgentId: desktopId, toAgentId: claudeId, taskId: workflow.implementation.id,
      body: "Use result.txt with the content desktop handoff.",
    });
    await call(desktop, "cli_link_update_task", { taskId: workflow.implementation.id, expectedRevision: question.task.revision, status: "pending" });
    const resumed = await call(desktop, "cli_link_wait_for_message", { ...waiting, timeoutMs: 0 });
    for (const message of resumed.messages) await call(desktop, "cli_link_ack_message", { messageId: message.id, agentId: desktopId });
    const [completed, second] = await runAndWait();
    assert.equal(second.action, "completed");
    assert.equal(completed.status, "messages", "completion wait ended with task " + completed.task?.status);
    assert.equal(completed.task.status, "completed");
    assert.equal(completed.messages[0].packetId, completed.task.lastPacketId);
    const implementation = await call(desktop, "cli_link_get_task", { taskId: workflow.implementation.id });
    assert.equal(await readFile(path.join(implementation.cwd, "result.txt"), "utf8"), "desktop handoff\n");
    assert.equal(spawnSync("git", ["-C", source, "status", "--porcelain"], { encoding: "utf8", windowsHide: true }).stdout, "");
    assert.equal((await readMessages(root, { project, toAgentId: claudeId, taskId: implementation.id })).length, 0);
    await call(desktop, "cli_link_ack_message", { messageId: completed.messages[0].id, agentId: desktopId });
    const ready = await call(desktop, "cli_link_wait_for_message", { toAgentId: desktopId, taskId: workflow.review.id, timeoutMs: 0 });
    assert.equal(ready.messages.length, 1, "Owner and assigned reviewer receive one copy when they are the same agent");
    assert.equal(ready.messages[0].event, "review_ready");
    assert.equal((await run()).action, "waiting_for_channel", "The coordinator must leave Desktop review to the current conversation");
    const review = await call(desktop, "cli_link_claim_task", { taskId: workflow.review.id, agentId: desktopId, expectedRevision: ready.task.revision });
    const changedByReviewer = path.join(implementation.cwd, "reviewer-change.txt");
    await writeFile(changedByReviewer, "Review must preserve the implementation snapshot.\n");
    const rejected = await desktop.callTool({ name: "cli_link_update_task", arguments: {
      project, taskId: review.id, expectedRevision: review.revision, status: "completed", reviewDecision: "approved",
    } });
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0].text, /review snapshot/i);
    await rm(changedByReviewer);
    await call(desktop, "cli_link_update_task", {
      taskId: review.id, expectedRevision: review.revision, agentId: desktopId, sender: "codex",
      status: "completed", reviewDecision: "approved", summary: "Desktop fixture checked the exact result.txt content.", verification: "The source repository stayed clean.",
    });
    const packet = await call(desktop, "cli_link_get_packet", { packetId: implementation.lastPacketId });
    assert.equal(packet.sender, "claude");
    assert.equal((await call(desktop, "cli_link_get_task", { taskId: review.id })).reviewDecision, "approved");
    await call(desktop, "cli_link_ack_message", { messageId: ready.messages[0].id, agentId: desktopId });
    await desktop.close();
    const reconnected = await connect(root, "desktop-reconnected-fixture");
    clients.push(reconnected);
    const retained = await call(reconnected, "cli_link_wait_for_message", { toAgentId: desktopId, taskId: review.id, timeoutMs: 0 });
    assert.equal(retained.messages[0].taskStatus, "completed");
  } finally {
    for (const client of clients) await client.close();
    if (oldClaude === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = oldClaude;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Desktop MCP idle waits return before the 30-second transport deadline, including legacy requests", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-wait-deadline-"));
  let client;
  try {
    await registerParticipants(root);
    client = await connect(root, "desktop-wait-deadline-fixture");
    const contract = (await client.listTools()).tools.find(tool => tool.name === "cli_link_wait_for_message");
    assert.equal(contract.inputSchema.properties.timeoutMs.default, 20000);
    const results = await Promise.all([{}, { timeoutMs: 45000 }].map(input => client.callTool({
      name: "cli_link_wait_for_message", arguments: { project, toAgentId: desktopId, ...input },
    }, undefined, { timeout: 30000 })));
    for (const result of results) {
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      assert.deepEqual(result.structuredContent.result, { status: "timeout", messages: [], task: null });
    }
  } finally {
    await client?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Desktop identities never become CLI candidates and task reservations also guard direct claims", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-routing-"));
  try {
    await registerParticipants(root);
    await registerAgent(root, { project, agentId: desktopId, agentType: "codex" });
    await heartbeatAgent(root, { project, agentId: desktopId });
    assert.equal((await recommendAgent(root, { project, cliOnly: true })).selected.agentId, claudeId);
    const task = await createTask(root, { project, title: "reserved", goal: "Desktop work", targetAgentId: desktopId, replyToAgentId: desktopId });
    await assert.rejects(claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: claudeId }), /reserved/);
    await assert.rejects(createTask(root, { project, title: "bad route", goal: "unused", replyToAgentId: "missing" }), /not registered/);
    await setAgentStatus(root, { project, agentId: claudeId, status: "unavailable" });
    assert.equal((await recommendAgent(root, { project, cliOnly: true })).selected, null);
    const rerouted = await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, targetAgentId: claudeId });
    assert.equal(rerouted.task.targetAgentId, claudeId);
    assert.equal((await recommendAgent(root, { project, cliOnly: true, targetAgentId: claudeId })).selected, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a review reassigned to CLI after Desktop requests changes uses the new implementation snapshot", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-rereview-"));
  const root = path.join(directory, "shared");
  const source = path.join(directory, "source");
  try {
    assert.equal(spawnSync("git", ["init", "--quiet", source], { windowsHide: true }).status, 0);
    assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline"], { windowsHide: true }).status, 0);
    await registerParticipants(root);
    const workflow = await createWorkflow(root, {
      project, title: "review reassignment", goal: "Implement a bounded fixture.", cwd: source,
      implementationAgentId: claudeId, reviewAgentId: desktopId, replyToAgentId: desktopId,
    });
    let version = 0;
    const dependencies = { runWorker: async ({ task, prompt }) => {
      const context = JSON.parse(prompt.slice(prompt.indexOf("{")));
      if (task.kind === "implementation") await writeFile(path.join(task.cwd, "result.txt"), "Version " + ++version);
      return { ok: true, result: {
        outcome: task.kind === "review" ? "approved" : "done", summary: "Fixture completed.", verification: "Offline fixture.",
        reviewedSnapshot: task.kind === "review" ? context.snapshot : "",
      } };
    } };
    const run = () => schedulePass({ root, project, execute: true, native: false }, dependencies);
    const implemented = await run();
    assert.equal(implemented.action, "completed", JSON.stringify({ action: implemented.action, code: implemented.code }));
    const ready = await getTask(root, project, workflow.review.id);
    const claimed = await claimTask(root, { project, taskId: ready.id, expectedRevision: ready.revision, agentId: desktopId });
    await updateTask(root, { project, taskId: claimed.id, expectedRevision: claimed.revision, status: "completed", reviewDecision: "changes_requested", summary: "Revise the fixture." });
    await run();
    const next = await getTask(root, project, workflow.review.id);
    await updateTask(root, { project, taskId: next.id, expectedRevision: next.revision, targetAgentId: claudeId });
    assert.equal((await run()).action, "completed");
    assert.equal((await getTask(root, project, next.id)).reviewDecision, "approved");
    assert.equal(version, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("message waits isolate recipients and tasks and drain timestamp ties using acknowledgement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-mailbox-"));
  try {
    await registerParticipants(root);
    const task = await createTask(root, { project, title: "mailbox", goal: "wait for exact task" });
    await sendMessage(root, { project, fromAgentId: claudeId, body: "Project broadcast" });
    await sendMessage(root, { project, fromAgentId: claudeId, toAgentId: otherDesktopId, taskId: task.id, body: "Other conversation" });
    await sendMessage(root, { project, fromAgentId: claudeId, toAgentId: desktopId, body: "General handoff" });
    for (let index = 0; index < 3; index++) await sendMessage(root, { project, fromAgentId: claudeId, toAgentId: desktopId, taskId: task.id, body: "Reply " + index });
    const statePath = path.join(root, project, "workflow-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    const tie = new Date().toISOString();
    for (const message of state.messages) message.createdAt = tie;
    state.messages.unshift({ ...state.messages.at(-1), id: "old-reply", body: "History", createdAt: new Date(Date.now() - 86400000).toISOString() });
    await writeFile(statePath, JSON.stringify(state));
    const input = { project, toAgentId: desktopId, taskId: task.id, timeoutMs: 0, limit: 1 };
    for (let index = 0; index < 3; index++) {
      const result = await waitForMessage(root, input);
      assert.equal(result.messages[0].body, "Reply " + index);
      assert.equal((await waitForMessage(root, input)).messages[0].id, result.messages[0].id);
      await acknowledgeMessage(root, { project, messageId: result.messages[0].id, agentId: desktopId });
    }
    assert.equal((await waitForMessage(root, input)).status, "timeout");
    assert.deepEqual((await readMessages(root, { project, taskId: task.id, toAgentId: desktopId, includeBroadcast: false }))
      .map(message => message.id), ["old-reply"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("cancelling a message wait preserves the task and late result; terminal tasks do not keep waiting", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-cancel-"));
  try {
    await registerParticipants(root);
    const task = await createTask(root, { project, title: "cancel wait", goal: "preserve task", replyToAgentId: desktopId });
    const input = { project, toAgentId: desktopId, taskId: task.id, timeoutMs: 45000 };
    const controller = new AbortController();
    const waiting = waitForMessage(root, input, { signal: controller.signal });
    controller.abort();
    await assert.rejects(waiting, { name: "AbortError" });
    assert.equal((await getTask(root, project, task.id)).status, "pending");
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", nextAction: "Inspect the stopped channel." });
    const failed = await waitForMessage(root, input);
    assert.equal(failed.task.status, "blocked");
    assert.equal(failed.task.needsInput, false);
    assert.equal(failed.messages[0].event, "task_updated");
    await acknowledgeMessage(root, { project, messageId: failed.messages[0].id, agentId: desktopId });
    assert.equal((await waitForMessage(root, input)).status, "task_terminal");
  } finally { await rm(root, { recursive: true, force: true }); }
});
