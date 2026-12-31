import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { terminalConnectionInfo } from "../src/terminals.mjs";
import { configureDesktopWake, deliverDesktopResults } from "../src/desktop-wake.mjs";
import { connectAntigravityApp, deliverAntigravityAppInbox } from "../src/antigravity-app.mjs";
import {
  claimTask, createTask, getTask, getTaskContinuationOptions, queueTaskContinuation,
  recommendAgent, registerAgent, updateTask,
} from "../src/workflow.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-antigravity-"));
  const clients = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, async connect(kind) {
    const info = await terminalConnectionInfo(root, { project: "demo", agentType: kind });
    const configs = JSON.parse(info.configs.antigravityJson ?? info.configs.claudeJson);
    const config = configs.mcpServers.cli_link;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KELIVO_BRIDGE_|CLI_LINK_CLIENT$)/.test(key)));
    const client = new Client({ name: `fixture-${kind}`, version: "1.0.0" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ ...config, cwd: root, env: { ...env, ...config.env } }));
    return { client, async call(name, args = {}) {
      const response = await client.callTool({ name: `cli_link_${name}`, arguments: { project: "demo", ...args } });
      assert.notEqual(response.isError, true, response.content?.[0]?.text);
      return response.structuredContent.result;
    } };
  } };
}

test("Antigravity MCP completes a targeted task and returns its exact result to a Codex peer", async t => {
  const f = await fixture(t);
  const agy = await f.connect("antigravity");
  const peer = await f.connect("desktop");
  assert.match(agy.client.getInstructions(), /agentType=antigravity and runtime=external/);
  assert.match(agy.client.getInstructions(), /project=demo/);
  const catalog = (await agy.client.listTools()).tools;
  assert.ok(catalog.find(tool => tool.name === "cli_link_register_agent").inputSchema.properties.agentType.enum.includes("antigravity"));
  await peer.call("register_agent", { agentId: "controller", agentType: "codex", runtime: "desktop" });
  await peer.call("register_agent", { agentId: "other", agentType: "claude", runtime: "external" });
  const agent = await agy.call("register_agent", { agentId: "agy-app-chat", agentType: "antigravity", model: "fixture-model" });
  assert.equal(agent.runtime, "external");
  const task = await peer.call("create_task", { taskId: "agy-roundtrip", title: "Synthetic MCP collaboration", goal: "Return a bounded fixture result.",
    kind: "research", targetAgentId: agent.agentId, replyToAgentId: "controller", maxAttempts: 1 });
  const wrongClaim = await peer.client.callTool({ name: "cli_link_claim_task", arguments: { project: "demo", taskId: task.id,
    expectedRevision: task.revision, agentId: "other" } });
  assert.equal(wrongClaim.isError, true);
  assert.match(wrongClaim.content[0].text, /reserved for another agent/);
  assert.equal((await agy.call("get_handoff", { taskId: task.id })).task.targetAgentId, agent.agentId);
  const claimed = await agy.call("claim_task", { taskId: task.id, agentId: agent.agentId, expectedRevision: task.revision, expectedAgentRevision: agent.revision });
  assert.equal(claimed.execution.agentType, "antigravity");
  assert.equal(claimed.execution.runtime, "external");
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.run, null);

  const added = await peer.call("add_task_instruction", { taskId: task.id, expectedRevision: claimed.revision,
    requestId: "scope-1", body: "Retain the synthetic verification boundary.", preserveAttemptBudget: true });
  await agy.call("receive_task_instructions", { taskId: task.id, agentId: agent.agentId,
    expectedRevision: claimed.revision, expectedAttempt: 1, instructionIds: [added.instruction.requestId] });
  await agy.call("save_checkpoint", { taskId: task.id, agentId: agent.agentId, expectedRevision: claimed.revision,
    attempt: 1, summary: "Fixture inspected; original claim preserved." });

  // Reconnecting the client and changing its reported model must not create another task/attempt.
  await agy.client.close();
  const resumed = await f.connect("antigravity");
  await resumed.call("register_agent", { agentId: agent.agentId, agentType: "antigravity", model: "other-fixture-model" });
  const current = await resumed.call("get_task", { taskId: task.id });
  assert.equal(current.attempts, 1);
  assert.equal(current.maxAttempts, 1);
  assert.equal(current.replyToAgentId, "controller");
  assert.equal(current.checkpoint.summary, "Fixture inspected; original claim preserved.");
  assert.equal(current.execution.model, "fixture-model");
  const result = await resumed.call("update_task", { taskId: task.id, agentId: agent.agentId, expectedRevision: current.revision,
    status: "completed", sender: "antigravity", summary: "Synthetic result returned.", verification: "MCP fixture only; no model request." });
  assert.equal(result.task.status, "completed");
  assert.equal(result.packet.sender, "antigravity");
  const packet = await peer.call("get_packet", { packetId: result.packet.id });
  assert.equal(packet.metadata.execution.agentType, "antigravity");
  const receipts = await peer.call("read_messages", { toAgentId: "controller", taskId: task.id });
  const completed = receipts.filter(message => message.taskStatus === "completed");
  assert.equal(completed.length, 1);
  assert.equal(completed[0].packetId, result.packet.id);
  assert.equal(completed[0].toAgentId, "controller");
  await peer.call("ack_message", { messageId: completed[0].id, agentId: "controller" });
  assert.ok(!(await peer.call("read_messages", { toAgentId: "controller", taskId: task.id })).some(message => message.id === completed[0].id));
  const note = await resumed.call("publish_packet", { kind: "note", title: "Fixture note", body: "Standard sender contract.", sender: "antigravity" });
  assert.equal((await peer.call("get_packet", { packetId: note.id })).sender, "antigravity");
});

test("Antigravity App and CLI controllers dispatch to an existing Desktop and receive their own result once", async t => {
  const f = await fixture(t), project = "demo";
  const agy = await f.connect("antigravity"), desktop = await f.connect("desktop");
  const worker = "desktop-worker", desktopSends = [], appSends = [];
  const context = { threadId: randomUUID(), pipePath: "fixture-pipe", nodePath: process.execPath, serverPath: "fixture-adapter" };
  const connectApp = async () => ({
    readThread: async () => ({ id: context.threadId, state: "idle", title: "Fixture worker" }),
    send: async text => { desktopSends.push(text); }, close: async () => {},
  });
  await desktop.call("register_agent", { agentId: worker, agentType: "codex", runtime: "desktop", status: "available" });
  await configureDesktopWake(f.root, { project, agentId: worker, expectedRevision: 0, enabled: true }, { context, connectApp });
  const pump = () => deliverDesktopResults(f.root, { project, agentId: worker }, { connectApp, retryMs: 0 });

  const conversationId = randomUUID();
  const appClient = {
    readConversation: async () => ({ id: conversationId, title: "Fixture controller", runState: "RUN_STATE_IDLE", updateTime: new Date(0).toISOString() }),
    readExecution: async () => ({ reason: "NO_TOOL_CALL" }),
    send: async (id, text) => { assert.equal(id, conversationId); appSends.push(text); },
  };
  const appDeps = { env: { ANTIGRAVITY_CONVERSATION_ID: conversationId }, client: appClient, configurationDirectory: path.join(f.root, "fixture-app-config") };
  const app = await connectAntigravityApp(f.root, { project, conversationId, enabled: true, autoWake: true, expectedRevision: 0 }, appDeps);
  const cli = await agy.call("register_agent", { agentId: "terminal-antigravity-fixture", agentType: "antigravity", runtime: "external" });
  for (const controller of [app.agentId, cli.agentId]) {
    const other = controller === app.agentId ? cli.agentId : app.agentId;
    const task = await agy.call("create_task", { title: "Read-only fixture", goal: "Return the fixture result.", kind: "research",
      targetAgentId: worker, replyToAgentId: controller, maxAttempts: 1 });
    const notices = await desktop.call("read_messages", { toAgentId: worker, taskId: task.id });
    assert.equal(notices.length, 1);
    assert.equal(notices[0].event, "desktop_task_ready");
    assert.equal(notices[0].fromAgentId, controller);
    const sendsBefore = desktopSends.length;
    await pump(); await pump();
    assert.equal(desktopSends.length, sendsBefore + 1);
    assert.ok(desktopSends.at(-1).includes(notices[0].id));
    assert.equal((await desktop.call("get_task", { taskId: task.id })).attempts, 0);
    const claim = await desktop.call("claim_task", { taskId: task.id, agentId: worker, expectedRevision: task.revision });
    assert.equal(claim.attempts, 1);
    await desktop.call("ack_message", { messageId: notices[0].id, agentId: worker });
    const result = await desktop.call("update_task", { taskId: task.id, agentId: worker, expectedRevision: claim.revision,
      status: "completed", sender: "codex", summary: "Fixture complete", verification: "Local MCP round trip" });
    const addressed = { toAgentId: controller, taskId: task.id };
    const receipts = (await agy.call("read_messages", addressed)).filter(row => row.taskStatus === "completed");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].packetId, result.packet.id);
    assert.equal((await agy.call("get_packet", { packetId: result.packet.id })).metadata.execution.runtime, "desktop");
    assert.deepEqual(await agy.call("read_messages", { ...addressed, toAgentId: other }), []);
    if (controller === app.agentId) {
      const deliver = () => deliverAntigravityAppInbox(f.root, { project, conversationId, expectedRevision: app.revision }, { ...appDeps, automatic: true });
      assert.equal((await deliver()).state, "sent");
      assert.equal((await deliver()).state, "empty");
      assert.equal(appSends.length, 1);
    }
    await agy.call("ack_message", { messageId: receipts[0].id, agentId: controller });
    assert.deepEqual(await agy.call("read_messages", addressed), []);
  }
});

test("Antigravity stays external and is excluded from coordinator CLI selection", async t => {
  const { root } = await fixture(t);
  const agent = await registerAgent(root, { project: "demo", agentId: "agy", agentType: "antigravity" });
  for (const runtime of ["cli", "desktop"]) {
    await assert.rejects(registerAgent(root, { project: "demo", agentId: "agy", agentType: "antigravity", runtime }), /runtime=external/);
  }
  assert.equal((await recommendAgent(root, { project: "demo", targetAgentId: "agy" })).selected.agentId, agent.agentId);
  assert.equal((await recommendAgent(root, { project: "demo", cliOnly: true, targetAgentId: "agy" })).selected, null);
  const native = await registerAgent(root, { project: "demo", agentId: "codex-cli", agentType: "codex", runtime: "cli" });
  assert.equal((await recommendAgent(root, { project: "demo", cliOnly: true })).selected.agentId, native.agentId);
});

test("Antigravity accepts one JSON object string from call_mcp_tool and still validates its contents", async t => {
  const f = await fixture(t);
  const agy = await f.connect("antigravity"), desktop = await f.connect("desktop");
  const task = await desktop.call("create_task", { taskId: "format-check", title: "Fixture", goal: "Read this task" });
  const raw = (client, name, args) => client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
  const args = { project: "demo", taskId: task.id }, text = JSON.stringify(args);
  for (const name of ["cli_link_get_task", "bridge_get_task"]) {
    const response = await raw(agy.client, name, text);
    assert.equal(response.structuredContent.result.id, task.id);
  }
  assert.equal((await raw(desktop.client, "cli_link_get_task", args)).structuredContent.result.id, task.id);
  const invalidRecord = /received string|expected (?:record|object)|invalid params/i;
  await assert.rejects(raw(desktop.client, "cli_link_get_task", text), invalidRecord);
  for (const invalid of ["not-json", "null", "[]", "1", JSON.stringify(text)]) {
    await assert.rejects(raw(agy.client, "cli_link_get_task", invalid), invalidRecord);
  }
  const wrong = await raw(agy.client, "cli_link_get_task", JSON.stringify({ project: "demo", taskId: [task.id] }));
  assert.equal(wrong.isError, true);
  assert.equal((await desktop.call("get_task", args)).attempts, 0);
});

test("Antigravity continuation retains checkpoints, routing and the explicit attempt budget", async t => {
  const { root } = await fixture(t);
  const agent = await registerAgent(root, { project: "demo", agentId: "agy", agentType: "antigravity" });
  await registerAgent(root, { project: "demo", agentId: "controller", agentType: "codex", runtime: "desktop" });
  const task = await createTask(root, { project: "demo", taskId: "continue-agy", title: "Synthetic continuation", goal: "Preserve budgets.",
    kind: "research", targetAgentId: agent.agentId, replyToAgentId: "controller", maxAttempts: 1 });
  const claim = await claimTask(root, { project: "demo", taskId: task.id, agentId: agent.agentId, expectedRevision: task.revision });
  const stopped = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claim.revision, status: "blocked", summary: "Needs a controller decision." });
  const choices = await getTaskContinuationOptions(root, "demo", task.id);
  assert.equal(choices.allowed, true);
  assert.equal(choices.requiresAdditionalAttempt, true);
  assert.equal(choices.agents.find(item => item.agentId === "agy").runtime, "external");
  const request = { project: "demo", taskId: task.id, requestId: "continue-1", expectedRevision: stopped.task.revision,
    targetAgentId: agent.agentId, expectedAgentRevision: agent.revision };
  const before = await readFile(path.join(root, "demo", "workflow-state.json"));
  await assert.rejects(queueTaskContinuation(root, request), /attempt|budget/i);
  assert.deepEqual(await readFile(path.join(root, "demo", "workflow-state.json")), before);
  const continued = await queueTaskContinuation(root, { ...request, allowAdditionalAttempt: true });
  assert.equal(continued.task.attempts, 1);
  assert.equal(continued.task.maxAttempts, 2);
  assert.equal(continued.task.replyToAgentId, "controller");
  assert.equal((await queueTaskContinuation(root, { ...request, allowAdditionalAttempt: true })).duplicate, true);
  const next = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: continued.task.revision, agentId: agent.agentId });
  assert.equal(next.attempts, 2);
  assert.equal(next.maxAttempts, 2);
  assert.equal(next.execution.agentType, "antigravity");
});

test("Antigravity review still requires the isolated workspace", async t => {
  const { root } = await fixture(t);
  await registerAgent(root, { project: "demo", agentId: "agy", agentType: "antigravity" });
  const task = await createTask(root, { project: "demo", title: "Synthetic review", goal: "Keep isolation.", kind: "review", targetAgentId: "agy" });
  await assert.rejects(claimTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision }), /isolated review workspace/);
  assert.equal((await getTask(root, "demo", task.id)).attempts, 0);
});

test("Antigravity configuration shares no conversation identity or native run lease", async t => {
  const { root } = await fixture(t);
  const info = await terminalConnectionInfo(root, { project: "demo", agentType: "antigravity" });
  const config = JSON.parse(info.configs.antigravityJson).mcpServers.cli_link;
  assert.deepEqual(config.env, { KELIVO_BRIDGE_ROOT: path.resolve(root), KELIVO_BRIDGE_PROJECT: "demo", CLI_LINK_CLIENT: "antigravity" });
  assert.equal(config.command, process.execPath);
  assert.match(info.context, /unique agentId/);
  assert.match(info.context, /sender=antigravity/);
  assert.doesNotMatch(info.context, /no automatic idle wakeup/i);
  assert.match(info.appConnectCommand, /connect-antigravity-app\.mjs.*--auto-receive on --auto-wake on/);
  assert.match(info.scripts.connectApp, /connect-antigravity-app\.mjs$/);
  assert.match(info.scripts.openAppTask, /open-antigravity-app-task\.mjs$/);
  assert.ok(info.instructions.some(line => line.includes("connect-antigravity-app.mjs")));
  assert.ok(info.instructions.some(line => line.includes("open-antigravity-app-task.mjs")));
  for (const kind of ["desktop", "claude", "codex"]) {
    const previous = await terminalConnectionInfo(root, { project: "demo", agentType: kind });
    assert.ok(previous.configs.codexToml);
    assert.ok(previous.configs.claudeJson);
    assert.equal(previous.configs.antigravityJson, undefined);
    assert.equal(JSON.parse(previous.configs.claudeJson).mcpServers.cli_link.env.CLI_LINK_CLIENT, undefined);
  }
});
