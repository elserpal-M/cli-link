import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { addTaskInstruction, registerAgent, resumeTerminalTaskRun, sendMessage } from "../src/workflow.mjs";
import { scheduleSend } from "../src/scheduled-sends.mjs";
import { createTerminal } from "../src/terminals.mjs";

test("serves the bridge contract over stdio", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-bridge-mcp-"));
  const serverPath = path.resolve("src/server.mjs");
  // This fixture is an independent client, even when run inside a managed CLI.
  const env = { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: "", KELIVO_BRIDGE_AGENT_ID: "", CLI_LINK_CLIENT: "" };
  delete env.KELIVO_BRIDGE_TERMINAL_ID;
  delete env.KELIVO_BRIDGE_RUN_ID;
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverPath], cwd: root, env });
  const client = new Client({ name: "bridge-smoke", version: "0.1.0" });

  try {
    await client.connect(transport);
    const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.deepEqual(client.getServerVersion(), { name: "cli-link", version: metadata.version });
    const tools = await client.listTools();
    const instructions = client.getInstructions();
    assert.ok(instructions.length <= 340, "MCP clients may repeat the shared instructions per tool");
    assert.match(instructions, /assigned tasks in their saved workspace/);
    assert.match(instructions, /read the task and receive queued instructions/i);
    assert.match(instructions, /keep the claim and attempt on resume/i);
    assert.match(instructions, /no secrets or private transcripts/);
    assert.match(instructions, /unique agentId per conversation/);
    assert.match(instructions, /runtime=desktop for Desktop, external for interactive clients/);
    assert.ok(tools.tools.every(({ description }) => !description?.includes(instructions)));
    const descriptionChars = tools.tools.reduce((sum, tool) => sum + tool.description.length, 0);
    t.diagnostic(`${tools.tools.length} MCP tools, ${descriptionChars} description characters`);
    assert.ok(descriptionChars <= 7000);
    assert.deepEqual(
      tools.tools.map(({ name }) => name).sort(),
      [
        "cli_link_accept_state_update",
        "cli_link_ack_message",
        "cli_link_add_task_instruction",
        "cli_link_cancel_scheduled_send",
        "cli_link_claim_task",
        "cli_link_configure_antigravity_app",
        "cli_link_configure_desktop_wake",
        "cli_link_configure_recovery_sessions",
        "cli_link_continue_task",
        "cli_link_create_task",
        "cli_link_create_workflow",
        "cli_link_get_connection",
        "cli_link_get_desktop_wake",
        "cli_link_get_handoff",
        "cli_link_get_next_work",
        "cli_link_get_packet",
        "cli_link_get_project_state",
        "cli_link_get_scheduled_send",
        "cli_link_get_task",
        "cli_link_get_terminal_delivery",
        "cli_link_heartbeat_agent",
        "cli_link_list_agents",
        "cli_link_list_packets",
        "cli_link_list_recovery_sessions",
        "cli_link_list_scheduled_sends",
        "cli_link_list_sessions",
        "cli_link_list_tasks",
        "cli_link_list_terminals",
        "cli_link_prepare_images",
        "cli_link_prepare_task",
        "cli_link_propose_state_update",
        "cli_link_publish_packet",
        "cli_link_read_desktop_context",
        "cli_link_read_messages",
        "cli_link_read_session",
        "cli_link_read_session_handoff",
        "cli_link_receive_external_result",
        "cli_link_receive_task_instructions",
        "cli_link_recommend_agent",
        "cli_link_record_agent_failure",
        "cli_link_recover_tasks",
        "cli_link_register_agent",
        "cli_link_save_checkpoint",
        "cli_link_schedule_send",
        "cli_link_send_message",
        "cli_link_set_agent_status",
        "cli_link_update_task",
        "cli_link_wait_for_message",
      ],
    );

    await client.callTool({
      name: "cli_link_publish_packet",
      arguments: {
        project: "smoke",
        kind: "review_request",
        title: "Review smoke",
        body: "Test packet",
        sender: "codex",
      },
    });
    const listed = await client.callTool({
      name: "cli_link_list_packets",
      arguments: { project: "smoke", limit: 10 },
    });
    assert.equal(listed.isError, undefined);
    assert.match(listed.content[0].text, /Review smoke/);
    assert.deepEqual(JSON.parse(listed.content[0].text), listed.structuredContent.result);
    const legacy = await client.callTool({ name: "bridge_list_packets", arguments: { project: "smoke", limit: 10 } });
    assert.deepEqual(legacy, listed, "cached tool names share the same handler without a second advertised catalog");
    const invalidLegacy = await client.callTool({ name: "bridge_list_packets", arguments: { limit: -1 } });
    assert.equal(invalidLegacy.isError, true, "legacy names retain schema validation");
    const unknownLegacy = await client.callTool({ name: "bridge_missing_tool", arguments: {} });
    assert.equal(unknownLegacy.isError, true);

    const call = async (name, input = {}) => {
      const response = await client.callTool({ name, arguments: { project: "smoke", ...input } });
      assert.notEqual(response.isError, true, response.content?.[0]?.text);
      return response.structuredContent.result;
    };
    await call("cli_link_register_agent", { agentId: "desktop", agentType: "codex", runtime: "desktop" });
    const registrations = await call("cli_link_list_agents");
    assert.deepEqual(registrations, { project: "smoke", agents: [registrations.agents[0]], total: 1, limit: 50, hasMore: false });
    assert.equal(registrations.agents[0].runtime, "desktop");
    assert.ok(!Object.hasOwn(registrations.agents[0], "channel"));
    assert.equal(tools.tools.find(tool => tool.name === "cli_link_list_agents").annotations.readOnlyHint, true);
    for (const options of [{ status: "offline" }, { limit: 501 }, { lastSeenAfter: "2026-02-30T00:00:00Z" }, { compact: "false" }])
      assert.equal((await client.callTool({ name: "cli_link_list_agents", arguments: { project: "smoke", ...options } })).isError, true);
    const connection = await call("cli_link_get_connection", { agentType: "claude" });
    assert.ok(JSON.parse(connection.configs.claudeJson).mcpServers);
    assert.match(connection.context, /runtime=external/);
    for (const toolName of ["cli_link_list_sessions", "cli_link_read_session"]) {
      const clients = tools.tools.find(({ name }) => name === toolName).inputSchema.properties.client.enum;
      assert.ok(clients.includes("antigravity-cli") && clients.includes("all"));
    }
    const readSessionLimitDesc = tools.tools.find(({ name }) => name === "cli_link_read_session").inputSchema.properties.limit.description;
    assert.match(readSessionLimitDesc, /50.*messages.*200.*outline/i);
    const unknownReadMessagesArg = await client.callTool({ name: "cli_link_read_messages", arguments: { project: "smoke", agentId: "desktop" } });
    assert.equal(unknownReadMessagesArg.isError, true, "unknown keys like agentId must be rejected instead of silently dumping project history");
    const windowId = randomUUID(), alias = `controller-${windowId}`, canonical = `codex-desktop-${windowId}`;
    const other = `codex-desktop-${randomUUID()}`;
    for (const agentId of [alias, canonical, other])
      await call("cli_link_register_agent", { agentId, agentType: "codex", runtime: "desktop" });
    const filters = { nameContains: "CODEX-desktop", status: "available", lastSeenAfter: "2000-01-01T00:00:00Z", limit: 1, compact: false };
    const firstPage = await call("cli_link_list_agents", filters);
    assert.equal(firstPage.total, 2); assert.equal(firstPage.hasMore, true);
    const nextPage = await call("cli_link_list_agents", { ...filters, cursor: firstPage.nextCursor });
    assert.equal(nextPage.hasMore, false); assert.ok(!Object.hasOwn(nextPage, "nextCursor"));
    assert.equal(nextPage.agents[0].revision, 1);
    assert.deepEqual([firstPage.agents[0].agentId, nextPage.agents[0].agentId].sort(), [canonical, other].sort());
    const inbox = (toAgentId, options = {}) => client.callTool({
      name: "cli_link_read_messages", arguments: { project: "smoke", toAgentId, ...options },
    });
    const send = toAgentId => call("cli_link_send_message", { fromAgentId: "desktop", toAgentId, kind: "handoff", body: "PRIVATE_HANDOFF" });
    assert.equal((await inbox(canonical)).structuredContent.latestAcked, undefined);
    const first = await send(canonical);
    const mail = await send(alias);
    const foreign = await send(other);
    const ack = (agentId, messageId) => call("cli_link_ack_message", { agentId, messageId });
    await ack(other, foreign.id);
    const receipt = await ack(canonical, mail.id);
    const pending = await inbox(alias);
    assert.deepEqual(pending.structuredContent.result.map(row => row.id), [first.id]);
    assert.equal(pending.structuredContent.latestAcked, undefined);
    await ack(alias, first.id);
    for (const toAgentId of [alias, canonical]) {
      const empty = await inbox(toAgentId, { limit: 1 });
      assert.deepEqual(empty.structuredContent.result, []);
      assert.deepEqual(JSON.parse(empty.content[0].text), []);
      assert.deepEqual(empty.structuredContent.latestAcked, { id: mail.id, createdAt: mail.createdAt, ackedAt: receipt.ackedAt });
      assert.deepEqual(JSON.parse(empty.content[1].text), { latestAcked: empty.structuredContent.latestAcked });
      assert.doesNotMatch(JSON.stringify(empty), /PRIVATE_HANDOFF/);
      assert.equal((await inbox(toAgentId, { messageIds: [foreign.id] })).structuredContent.latestAcked, undefined);
      assert.equal((await inbox(toAgentId, { afterCreatedAt: mail.createdAt })).structuredContent.latestAcked, undefined);
      const history = await inbox(toAgentId, { messageIds: [mail.id, foreign.id], includeAcked: true });
      assert.deepEqual(history.structuredContent.result.map(row => [row.id, row.status, row.ackedAt]), [[mail.id, "acked", receipt.ackedAt]]);
      assert.equal(history.structuredContent.latestAcked, undefined);
    }
    const external = await call("cli_link_create_task", { taskId: "external-intake", title: "External artifact", goal: "Receive without rerunning", replyToAgentId: "desktop" });
    const externalReceived = await call("cli_link_receive_external_result", { taskId: external.id, expectedRevision: external.revision,
      requestId: "intake-one", controllerAgentId: "desktop", agentType: "claude", sessionId: randomUUID(),
      evidencePath: path.join(root, "manifest.json"), evidenceSha256: "a".repeat(64), summary: "Artifact received", verification: "Synthetic evidence only; no model or native execution." });
    assert.equal(externalReceived.task.status, "awaiting_review");
    assert.equal(externalReceived.task.attempts, 0);
    const page = await call("cli_link_list_tasks", { taskIds: [external.id], limit: 1 });
    assert.equal(page.tasks[0].externalResult.nativeManaged, false);
    assert.equal(page.tasks[0].id, external.id);
    assert.equal(page.requiresFullTaskBeforeAction, true);
    const terminals = await call("cli_link_list_terminals");
    assert.deepEqual(terminals, { project: "smoke", terminals: [], limit: 20, total: 0, hasMore: false });
    const allTerminals = await client.callTool({ name: "cli_link_list_terminals", arguments: {} });
    assert.notEqual(allTerminals.isError, true);
    assert.deepEqual(allTerminals.structuredContent.result, { project: null, terminals: [], limit: 20, total: 0, hasMore: false });
    assert.equal(tools.tools.find(({ name }) => name === "cli_link_list_terminals").annotations.readOnlyHint, true);
    const timedInput = { project: "smoke", requestId: "timed-contract", title: "Scheduled contract", fromAgentId: "desktop",
      scheduledAt: new Date(Date.now() + 3600000).toISOString(),
      action: { type: "message", terminalId: randomUUID(), nativeSessionId: randomUUID(), body: "Private synthetic scheduled content" } };
    const { schedule } = await scheduleSend(root, timedInput, { listTerminals: async () => ({ terminals: [{ id: timedInput.action.terminalId, nativeSessionId: timedInput.action.nativeSessionId }] }) });
    assert.equal((await call("cli_link_schedule_send", timedInput)).duplicate, true);
    assert.doesNotMatch(JSON.stringify(await call("cli_link_list_scheduled_sends")), /Private synthetic/);
    assert.equal((await call("cli_link_get_scheduled_send", { scheduleId: schedule.id })).action.body, timedInput.action.body);
    assert.equal((await call("cli_link_cancel_scheduled_send", { scheduleId: schedule.id, expectedRevision: 1 })).schedule.status, "cancelled");
    const invalidSchedule = await client.callTool({ name: "cli_link_schedule_send", arguments: { ...timedInput, requestId: "bad-time", scheduledAt: "2000-01-01T00:00:00Z" } });
    assert.equal(invalidSchedule.isError, true); assert.equal(invalidSchedule.content[0].text, "schedule_time_not_future");
    const task = await call("cli_link_create_task", { taskId: "handoff", title: "Handoff contract", goal: "Continue a local inspection", kind: "research" });
    const claimed = await call("cli_link_claim_task", { taskId: task.id, agentId: "desktop", expectedRevision: task.revision });
    const saved = await call("cli_link_save_checkpoint", { taskId: task.id, agentId: "desktop", expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "The local scope is established.", verification: "No files changed.", nextAction: "Inspect the result references." });
    assert.equal(saved.revision, claimed.revision);
    assert.equal(saved.checkpoint.summary, "The local scope is established.");
    const before = await readFile(path.join(root, "smoke", "workflow-state.json"));
    const handoff = await call("cli_link_get_handoff", { taskId: task.id });
    assert.equal(handoff.checkpoint.summary, saved.checkpoint.summary);
    assert.equal(handoff.task.attempts, 1);
    assert.equal(handoff.execution.observation.state, "unknown");
    assert.deepEqual(await readFile(path.join(root, "smoke", "workflow-state.json")), before);
    assert.equal(tools.tools.find(({ name }) => name === "cli_link_get_handoff").annotations.readOnlyHint, true);
    assert.ok(tools.tools.find(({ name }) => name === "cli_link_recover_tasks").inputSchema.properties.taskId);

    const nextAgent = await call("cli_link_register_agent", { agentId: "next-cli", agentType: "claude", runtime: "cli", model: "fixture-model" });
    const resumable = await call("cli_link_create_task", { taskId: "continue-contract", title: "Continue contract", goal: "Preserve the work and constraints", kind: "research", maxAttempts: 1 });
    const previousRun = await call("cli_link_claim_task", { taskId: resumable.id, agentId: "desktop", expectedRevision: resumable.revision });
    await call("cli_link_save_checkpoint", { taskId: resumable.id, agentId: "desktop", expectedRevision: previousRun.revision, attempt: 1, summary: "A useful finding was saved." });
    const stopped = await call("cli_link_update_task", { taskId: resumable.id, expectedRevision: previousRun.revision, status: "blocked", summary: "Waiting for a new executor." });
    const context = await call("cli_link_get_handoff", { taskId: resumable.id });
    assert.equal(context.continuation.allowed, true);
    assert.equal(context.continuation.requiresAdditionalAttempt, true);
    assert.equal(context.continuation.agents.find((agent) => agent.agentId === "next-cli").revision, nextAgent.revision);
    const continuation = { taskId: resumable.id, expectedRevision: stopped.task.revision, requestId: "continue-once", targetAgentId: "next-cli",
      expectedAgentRevision: nextAgent.revision, body: "Keep the recorded scope.", allowAdditionalAttempt: true };
    const continued = await call("cli_link_continue_task", continuation);
    assert.equal(continued.task.status, "pending");
    assert.equal(continued.task.targetAgentId, "next-cli");
    assert.equal(continued.task.attempts, 1);
    assert.equal(continued.task.maxAttempts, 2);
    assert.equal(continued.task.checkpoint.summary, "A useful finding was saved.");
    assert.equal(continued.budgetAdded, 1);
    const afterContinue = await readFile(path.join(root, "smoke", "workflow-state.json"));
    assert.equal((await call("cli_link_continue_task", continuation)).duplicate, true);
    assert.deepEqual(await readFile(path.join(root, "smoke", "workflow-state.json")), afterContinue);
    const conflict = await client.callTool({ name: "cli_link_continue_task", arguments: { project: "smoke", ...continuation, body: "A different instruction." } });
    assert.equal(conflict.isError, true);
    assert.deepEqual(await readFile(path.join(root, "smoke", "workflow-state.json")), afterContinue);
    assert.equal(tools.tools.find(({ name }) => name === "cli_link_continue_task").annotations.idempotentHint, true);

    const liveTask = await call("cli_link_create_task", { taskId: "live-instructions", title: "Live instruction receipt",
      goal: "Handle a human follow-up in the current execution.", kind: "research", maxAttempts: 1 });
    const initial = await addTaskInstruction(root, { project: "smoke", taskId: liveTask.id, expectedRevision: liveTask.revision,
      requestId: "initial", body: "Retain the original constraint." });
    const liveClaim = await call("cli_link_claim_task", { taskId: liveTask.id, agentId: "desktop", expectedRevision: initial.task.revision });
    for (const requestId of ["selected", "unseen"]) {
      await addTaskInstruction(root, { project: "smoke", taskId: liveTask.id, expectedRevision: liveClaim.revision,
        requestId, body: `Handle the ${requestId} follow-up.` });
    }
    const receiptRequest = { taskId: liveTask.id, agentId: "desktop", expectedRevision: liveClaim.revision,
      expectedAttempt: liveClaim.attempts, instructionIds: ["initial", "selected", "selected"] };
    const received = await call("cli_link_receive_task_instructions", receiptRequest);
    assert.equal(received.duplicate, false);
    assert.equal(received.task.revision, liveClaim.revision);
    assert.equal(received.task.attempts, 1);
    assert.equal(received.task.maxAttempts, 2);
    assert.deepEqual(received.instructions.map((instruction) => instruction.requestId), ["initial", "selected"]);
    assert.equal(received.task.instructions[1].status, "received");
    assert.equal(received.task.instructions[1].receivedBy, "desktop");
    assert.equal(received.task.instructions[1].receivedExecutionStartedAt, liveClaim.execution.startedAt);
    assert.equal(received.task.instructions[2].status, "queued");
    const statePath = path.join(root, "smoke", "workflow-state.json");
    const receiptBytes = await readFile(statePath);
    assert.equal((await call("cli_link_receive_task_instructions", receiptRequest)).duplicate, true);
    assert.deepEqual(await readFile(statePath), receiptBytes);
    for (const [change, error] of [[{ agentId: "next-cli" }, /currently assigned/], [{ expectedAttempt: liveClaim.attempts + 1 }, /attempt conflict/]]) {
      const rejected = await client.callTool({ name: "cli_link_receive_task_instructions",
        arguments: { project: "smoke", ...receiptRequest, ...change, instructionIds: ["unseen"] } });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, error);
      assert.deepEqual(await readFile(statePath), receiptBytes);
    }
    await call("cli_link_receive_task_instructions", { ...receiptRequest, instructionIds: ["unseen"] });
    const finished = await call("cli_link_update_task", { taskId: liveTask.id, expectedRevision: liveClaim.revision,
      agentId: "desktop", status: "completed", summary: "Handled the live instructions without another claim." });
    assert.equal(finished.task.status, "completed");
    assert.equal(finished.task.attempts, 1);
    assert.equal(finished.packet.kind, "implementation_result");

    const budgetTask = await call("cli_link_create_task", { taskId: "instruction-budget", title: "Preserve the allowance",
      goal: "Keep an explicitly bounded attempt", kind: "research", maxAttempts: 1 });
    const budgetClaim = await call("cli_link_claim_task", { taskId: budgetTask.id, agentId: "desktop", expectedRevision: budgetTask.revision });
    const budgetRequest = { taskId: budgetTask.id, expectedRevision: budgetClaim.revision };
    const preserved = await call("cli_link_add_task_instruction", { ...budgetRequest, requestId: "preserved",
      body: "Read a handoff in this attempt.", preserveAttemptBudget: true });
    assert.equal(preserved.task.maxAttempts, 1);
    await call("cli_link_add_task_instruction", { ...budgetRequest, requestId: "legacy", body: "Keep legacy opt-in behavior." });
    const capped = await call("cli_link_update_task", { ...budgetRequest, maxAttempts: 1 });
    assert.equal(capped.task.maxAttempts, 1);
    assert.equal(capped.task.attempts, 1);
    assert.deepEqual(capped.task.execution, budgetClaim.execution);
    const cappedBytes = await readFile(statePath);
    const increase = await client.callTool({ name: "cli_link_update_task", arguments: { project: "smoke", ...budgetRequest,
      expectedRevision: capped.task.revision, maxAttempts: 2 } });
    assert.equal(increase.isError, true);
    assert.deepEqual(await readFile(statePath), cappedBytes);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("MCP window queries bound recent results and expand history within the selected client", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-mcp-windows-"));
  const client = new Client({ name: "window-query", version: "1.0.0" });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  const channels = ["codex", "claude", "antigravity"].map(agentType => ({ agentType, id: agentType,
    name: "Fixture", host: "example.invalid", model: null, protocol: agentType === "claude" ? "messages" : "responses" }));
  let now = Date.parse("2026-01-01T00:00:00Z");
  const deps = { installationRoot: path.join(root, "installation"), baseEnv: { USERPROFILE: path.join(root, "profile") },
    listChannels: async ({ agentType }) => channels.filter(row => row.agentType === agentType),
    isAlive: () => false, codexQueueAvailable: false, now: () => now };
  const records = [];
  for (let i = 0; i < 23; i++) {
    const agentType = i < 21 ? "codex" : i === 21 ? "claude" : "antigravity";
    const project = i === 22 ? "other" : "windows";
    records.push((await createTerminal(root, { project, agentType, channelId: agentType, cwd: root,
      title: `Window ${i}`, requestId: `create-${i}`, deferOpen: true, recover: false, autoReceive: false }, deps)).terminal);
    now += 1000;
  }
  const recordPath = path.join(root, ".runtime", "terminals", "windows", records[0].id + ".json");
  const stored = JSON.parse(await readFile(recordPath, "utf8"));
  stored.runId = randomUUID();
  stored.nativeSessionId = randomUUID();
  stored.codexRecovery = { runId: stored.runId, state: "unavailable", code: "codex_claim_unconfirmed",
    claimCheck: { sessionId: stored.nativeSessionId, code: "workflow_locked" } };
  await writeFile(recordPath, JSON.stringify(stored));
  const before = await readFile(recordPath);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
    cwd: root, env: { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_CLI_HOME: deps.installationRoot } }));
  const call = async (args, name = "cli_link_list_terminals") => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return result.structuredContent.result;
  };
  const recent = await call({});
  assert.deepEqual(Object.keys(recent).sort(), ["project", "terminals", "limit", "total", "hasMore"].sort());
  assert.equal(recent.limit, 20); assert.equal(recent.project, null);
  assert.deepEqual(recent, await call({ projection: "brief" }));
  assert.equal(recent.terminals[0].launchTaskId, null);
  const summary = await call({ projection: "summary" });
  assert.deepEqual(recent.terminals.map(row => row.id), summary.terminals.map(row => row.id));
  assert.ok(summary.terminals.every(row => row.nativeWindow && row.work && row.recovery && Object.hasOwn(row, "activity")));
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  t.diagnostic(`20 fixture windows: brief ${bytes(recent)} bytes, summary ${bytes(summary)} bytes`);
  assert.ok(bytes(recent) < bytes(summary) * 0.6);
  const full = await call({ project: "windows", terminalIds: [records[20].id], projection: "full" });
  assert.equal(full.terminals[0].id, records[20].id);
  assert.ok(full.terminals[0].recoverySettings && full.terminals[0].preferenceSources);
  assert.equal(recent.terminals.length, 20); assert.equal(recent.total, 23); assert.equal(recent.hasMore, true);
  assert.equal(recent.terminals[0].id, records[22].id); assert.equal(recent.terminals[0].project, "other");
  const selected = await call({ project: "windows", client: "codex", limit: 1 });
  assert.deepEqual(selected.terminals.map(row => row.id), [records[20].id]);
  assert.equal(selected.total, 21); assert.equal(selected.hasMore, true);
  const expanded = await call({ project: "windows", client: "codex", limit: 30 }, "bridge_list_terminals");
  assert.equal(expanded.terminals.length, 21); assert.equal(expanded.hasMore, false);
  assert.ok(expanded.terminals.every(row => row.agentType === "codex" && row.project === "windows"));
  const exact = { project: "windows", client: "codex", sessionIds: [stored.nativeSessionId.toUpperCase()], limit: 1 };
  for (const name of ["cli_link_list_terminals", "bridge_list_terminals"]) {
    const matched = await call(exact, name);
    assert.deepEqual(matched.terminals.map(row => row.id), [stored.id]);
    assert.equal(matched.total, 1); assert.equal(matched.hasMore, false);
    for (const selection of [{ project: "other" }, { client: "claude" }, { terminalIds: [records[1].id] },
      { sessionIds: [randomUUID()], projection: "summary" }]) {
      const absent = await call({ ...exact, ...selection }, name);
      assert.deepEqual(absent.terminals.map(row => row.id), []);
      assert.equal(absent.total, 0); assert.equal(absent.hasMore, false);
    }
    for (const args of [{ sessionId: stored.nativeSessionId }, { nativeSessionIds: exact.sessionIds },
      { sessionIds: [] }, { sessionIds: ["invalid"] }, { sessionIds: Array.from({ length: 21 }, () => randomUUID()) }])
      assert.equal((await client.callTool({ name, arguments: args })).isError, true);
  }
  assert.deepEqual(await readFile(recordPath), before);
  const delivery = await call({ project: "windows", terminalId: records[0].id }, "cli_link_get_terminal_delivery");
  assert.equal(delivery.terminalId, records[0].id);
  assert.equal(delivery.inbox.holdReason, "automatic_receive_disabled");
  assert.equal(delivery.claim.state, "none");
  assert.equal(delivery.recovery.claimCheckCode, "workflow_locked");
  const deliveryTool = (await client.listTools()).tools.find(tool => tool.name === "cli_link_get_terminal_delivery");
  assert.equal(deliveryTool.annotations.readOnlyHint, true);
  for (const args of [{ project: "windows", terminalId: "invalid" }, { project: "other", terminalId: records[0].id },
    { project: "windows", terminalId: records[21].id }, { project: "windows", terminalId: records[0].id, messageId: "../other" }])
    assert.equal((await client.callTool({ name: "cli_link_get_terminal_delivery", arguments: args })).isError, true);
  assert.deepEqual((await call({ client: "antigravity", limit: 1 })).terminals.map(row => row.id), [records[22].id]);
  for (const args of [{ limit: 0 }, { limit: 2001 }, { limit: 1.5 }, { client: "desktop" }, { projection: "activity" }])
    assert.equal((await client.callTool({ name: "cli_link_list_terminals", arguments: args })).isError, true);
  const committed = await sendMessage(root, { project: "windows", fromAgentId: "coordinator",
    toAgentId: stored.agentId, body: "Check the committed receipt." });
  const inspect = () => call({ project: "windows", terminalId: stored.id, messageId: committed.id }, "cli_link_get_terminal_delivery");
  const workflowPath = path.join(root, "windows", "workflow-state.json");
  const snapshot = await readFile(workflowPath);
  // Delivery inspection observes the last commit even while a writer owns the lock.
  const unlock = await acquireDirectoryLock(path.join(root, "windows", ".workflow.lock"));
  try {
    const locked = await inspect();
    assert.equal(locked.workflow.state, "observed");
    assert.deepEqual(locked.claim, { state: "none" });
    assert.equal(locked.message.id, committed.id);
    assert.equal(locked.message.status, committed.status);
    assert.equal(Object.hasOwn(locked.message, "body"), false);
    assert.equal(locked.recovery.claimCheckCode, "workflow_locked");
    assert.deepEqual(await readFile(workflowPath), snapshot);
  } finally { await unlock(); }
  await writeFile(workflowPath, "");
  const unavailable = await inspect();
  assert.deepEqual(unavailable.claim, { state: "unconfirmed", code: "workflow_unavailable" });
  assert.equal(unavailable.recovery.claimCheckCode, "workflow_locked");
  assert.equal(unavailable.message.status, "unknown");
  assert.equal(await readFile(workflowPath, "utf8"), "");
  assert.deepEqual(await readFile(recordPath), before, "queries do not change native window state");
});

// Both MCP clients outlive the original synthetic runner and CLI. A client
// that reads the latest revision must still own that specific native run.
for (const operation of ["save_checkpoint", "receive_task_instructions"]) {
  test(`native progress binds ${operation} across a terminal restart, including the legacy alias`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "native-progress-"));
    const project = "fixture", agentId = "worker", terminalId = randomUUID(), source = randomUUID(), target = randomUUID();
    const directory = path.join(root, ".runtime", "terminals", project);
    await mkdir(directory, { recursive: true });
    const registry = path.join(directory, terminalId + ".json"), workflow = path.join(root, project, "workflow-state.json");
    const save = record => writeFile(registry, JSON.stringify(record));
    const pair = [], clients = [];
    const stopPair = async () => Promise.all(pair.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, "exit");
      child.stdin.end();
      await exit;
    }));
    t.after(async () => {
      await stopPair();
      await Promise.all(clients.map(client => client.close()));
    });
    for (let i = 0; i < 2; i++) {
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
      pair.push(child);
      await once(child, "spawn");
    }
    const record = { schemaVersion: 1, id: terminalId, project, agentId, agentType: "codex", status: "running",
      runId: source, runnerPid: pair[0].pid, cliPid: pair[1].pid };
    await save(record);
    const connect = async (runId, childId) => {
      const client = new Client({ name: "native-progress", version: "0.1.0" });
      clients.push(client);
      const env = { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: project,
        KELIVO_BRIDGE_AGENT_ID: agentId, KELIVO_BRIDGE_TERMINAL_ID: terminalId, KELIVO_BRIDGE_RUN_ID: runId };
      if (childId) env.KELIVO_BRIDGE_CHILD_ID = childId;
      delete env.KELIVO_BRIDGE_AUTO_RECEIVE;
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], cwd: root, env }));
      return async (name, args, error) => {
        const result = await client.callTool({ name, arguments: { project, ...args } });
        if (error) {
          assert.equal(result.isError, true, name);
          assert.match(result.content[0].text, error);
        } else {
          assert.notEqual(result.isError, true, result.content[0]?.text);
          return result.structuredContent.result;
        }
      };
    };
    const old = await connect(source);
    await old("cli_link_register_agent", { agentId, agentType: "codex", runtime: "external" });
    const task = await old("cli_link_create_task", { title: "Native progress", kind: "research", goal: "Keep one claim.",
      targetAgentId: agentId, maxAttempts: 1 });
    const ids = { taskId: task.id, agentId };
    const claimed = await old("cli_link_claim_task", { ...ids, expectedRevision: task.revision });
    await old("cli_link_save_checkpoint", { ...ids, attempt: 1, expectedRevision: claimed.revision, summary: "Previous work" });
    await addTaskInstruction(root, { project, taskId: task.id, requestId: "extra", expectedRevision: claimed.revision, body: "Follow up" });
    const args = expectedRevision => ({ ...ids, expectedRevision, ...(operation === "save_checkpoint"
      ? { attempt: 1, summary: "Next work" } : { expectedAttempt: 1, instructionIds: ["extra"] }) });
    const rejectBoth = async (client, revision, error) => {
      const before = await readFile(workflow);
      for (const prefix of ["cli_link_", "bridge_"]) await client(prefix + operation, args(revision), error);
      assert.deepEqual(await readFile(workflow), before);
    };
    await stopPair();
    const unread = await sendMessage(root, { project, fromAgentId: "sender", toAgentId: agentId, body: "After exit" });
    const beforeAck = await readFile(workflow);
    await old("cli_link_ack_message", { agentId, messageId: unread.id }, /runner and CLI are running/);
    assert.deepEqual(await readFile(workflow), beforeAck);
    await rejectBoth(old, claimed.revision, /runner and CLI are running/);
    const next = { ...record, runId: target, runnerPid: process.ppid, cliPid: process.pid };
    await save(next);
    const current = await connect(target);
    await rejectBoth(current, claimed.revision, /not owned by the current/);
    const resumed = await resumeTerminalTaskRun(root, { project, ...ids, expectedRevision: claimed.revision,
      attempt: 1, previousRun: claimed.run, terminalRun: { terminalId, runId: target, runnerPid: next.runnerPid, workerPid: next.cliPid } });
    assert.equal(resumed.execution.startedAt, claimed.execution.startedAt);
    assert.equal(resumed.checkpoint.sequence, 1);
    const revision = (await old("cli_link_get_task", ids)).revision;
    assert.equal(revision, resumed.revision);
    await rejectBoth(old, revision, /launch is no longer current/);
    await save({ ...next, cliPid: next.runnerPid, runnerPid: next.cliPid });
    await rejectBoth(current, revision, /not owned by the current/);
    await save({ ...next, sessionRecovery: { state: "ready" } });
    await rejectBoth(current, revision, /read_session_handoff/);
    // Even when the window, run, task and recorded PIDs all match, the old
    // MCP server must not adopt the next child of the same runner.
    const childId = randomUUID();
    await save({ ...next, mcpChildId: childId });
    await rejectBoth(current, revision, /launch is no longer current/);
    const afterReload = await readFile(workflow);
    await current("cli_link_read_messages", { toAgentId: agentId }, /no longer current/);
    await current("bridge_ack_message", { agentId, messageId: unread.id }, /launch is no longer current/);
    assert.deepEqual(await readFile(workflow), afterReload);
    const replacement = await connect(target, childId);
    assert.equal((await replacement("cli_link_ack_message", { agentId, messageId: unread.id })).status, "acked");
    const result = await replacement("bridge_" + operation, args(revision));
    if (operation === "save_checkpoint") {
      assert.equal(result.checkpoint.sequence, 2);
      assert.equal(result.checkpoint.summary, "Next work");
    } else {
      assert.equal(result.duplicate, false);
      assert.equal((await replacement("cli_link_" + operation, args(revision))).duplicate, true);
    }
    const saved = await replacement("cli_link_get_task", ids);
    assert.deepEqual(saved.run, resumed.run);
    assert.equal(saved.attempts, 1);
    assert.equal(saved.revision, revision);
    assert.equal(saved.instructions[0].status, operation === "save_checkpoint" ? "queued" : "received");
  });
}

test("native MCP claims, results and messages bind their launch without spending another attempt", async (t) => {
  for (const agentType of ["claude", "codex", "antigravity"]) await t.test(agentType, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-native-claim-mcp-"));
    const project = "native-claim", agentId = `native-${agentType}`, terminalId = randomUUID(), runId = randomUUID();
    // An inert process supplies a live CLI PID; no native client or provider is started.
    const cli = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    const env = { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: project,
      KELIVO_BRIDGE_AGENT_ID: agentId, KELIVO_BRIDGE_TERMINAL_ID: terminalId, KELIVO_BRIDGE_RUN_ID: runId };
    delete env.KELIVO_BRIDGE_AUTO_RECEIVE;
    const client = new Client({ name: "native-claim-smoke", version: "0.1.0" });
    try {
      await once(cli, "spawn");
      const directory = path.join(root, ".runtime", "terminals", project);
      await mkdir(directory, { recursive: true });
      const record = { schemaVersion: 1, id: terminalId, project, agentId, agentType, runId,
        status: "running", runnerPid: process.pid, cliPid: cli.pid };
      const file = path.join(directory, `${terminalId}.json`);
      await writeFile(file, JSON.stringify(record));
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], env }));
      const call = async (name, input) => {
        const response = await client.callTool({ name, arguments: { project, ...input } });
        assert.notEqual(response.isError, true, response.content?.[0]?.text);
        return response.structuredContent.result;
      };
      const agent = await call("cli_link_register_agent", { agentId, agentType, runtime: "external" });
      for (const id of ["controller", "other-controller"]) {
        await registerAgent(root, { project, agentId: id, agentType: "codex", runtime: "desktop" });
      }
      const task = await call("cli_link_create_task", { taskId: "bound", title: "Bind the native claim", goal: "Inspect a local fixture.",
        kind: "research", targetAgentId: agentId, replyToAgentId: "controller" });
      const message = { project, fromAgentId: agentId, toAgentId: "controller", taskId: task.id, kind: "question", body: "Synthetic sender check" };
      const beforeMessages = await readFile(path.join(root, project, "workflow-state.json"));
      for (const name of ["cli_link_send_message", "bridge_send_message"]) {
        const wrongSender = await client.callTool({ name, arguments: { ...message, fromAgentId: "terminal-codex-fake" } });
        assert.equal(wrongSender.isError, true); assert.match(wrongSender.content[0].text, /does not match this native terminal launch/);
        assert.deepEqual(await readFile(path.join(root, project, "workflow-state.json")), beforeMessages);
      }
      for (const name of ["cli_link_send_message", "bridge_send_message"])
        assert.equal((await call(name, message)).fromAgentId, agentId);
      assert.equal((await call("cli_link_get_task", { taskId: task.id })).attempts, 0, "messages do not claim work");
      const claimed = await call("cli_link_claim_task", { taskId: task.id, agentId, expectedRevision: task.revision, expectedAgentRevision: agent.revision });
      assert.equal(claimed.attempts, 1);
      assert.deepEqual(claimed.run, { terminalId, runId, runnerPid: process.pid, workerPid: cli.pid,
        beforeSnapshot: null, startedAt: claimed.execution.startedAt });
      const progress = await call("cli_link_update_task", { taskId:task.id, expectedRevision:claimed.revision,
        summary:"Progress in the same native launch." });
      assert.deepEqual(progress.task.run,claimed.run);
      const next = await call("cli_link_create_task", { taskId: "stale", title: "Reject the stale native claim", goal: "Preserve its attempt budget.", kind: "research", targetAgentId: agentId });
      const stateFile = path.join(root, project, "workflow-state.json");
      const before = await readFile(stateFile);
      await writeFile(file, JSON.stringify({ ...record, runId: randomUUID() }));
      const rejected = await client.callTool({ name: "cli_link_claim_task", arguments: { project, taskId: next.id,
        agentId, expectedRevision: next.revision, expectedAgentRevision: agent.revision } });
      assert.equal(rejected.isError, true);
      assert.match(rejected.content[0].text, /native terminal launch is no longer current/);
      assert.deepEqual(await readFile(stateFile), before);
      const staleResult = await client.callTool({ name:"cli_link_update_task", arguments:{ project, taskId:task.id,
        expectedRevision:progress.task.revision,status:"completed",summary:"Obsolete launch." } });
      assert.equal(staleResult.isError,true);
      assert.match(staleResult.content[0].text,/native terminal launch is no longer current/);
      assert.deepEqual(await readFile(stateFile),before);
      const staleMessage = await client.callTool({ name: "cli_link_send_message", arguments: message });
      assert.equal(staleMessage.isError, true); assert.match(staleMessage.content[0].text, /native terminal launch is no longer current/);
      assert.deepEqual(await readFile(stateFile), before);
      await writeFile(file,JSON.stringify(record));
      const unclaimedResult = await client.callTool({name:"cli_link_update_task",arguments:{project,taskId:next.id,
        expectedRevision:next.revision,status:"completed",summary:"Cannot claim through the result endpoint."}});
      assert.equal(unclaimedResult.isError,true);
      assert.match(unclaimedResult.content[0].text,/not owned by the current native terminal run/);
      assert.deepEqual(await readFile(stateFile),before);
      const report = { taskId: task.id, expectedRevision: progress.task.revision, agentId, sender: agentType,
        status: "completed", summary: "The same native window reported the result." };
      for (const replyToAgentId of ["other-controller", null]) {
        const changed = await client.callTool({ name: "cli_link_update_task", arguments: { project, ...report, replyToAgentId } });
        assert.equal(changed.isError, true); assert.match(changed.content[0].text, /Only the controller can change replyToAgentId/);
        assert.deepEqual(await readFile(stateFile), before);
      }
      const finished = await call("cli_link_update_task", { ...report, replyToAgentId: "controller" });
      assert.equal(finished.task.status,"completed");
      assert.equal(finished.task.attempts,1);
      assert.equal(finished.packet.sender,agentType);
      assert.equal(finished.task.replyToAgentId, "controller");
      const finalState = JSON.parse(await readFile(stateFile, "utf8"));
      assert.deepEqual(finalState.packets.filter(row => row.metadata?.taskId === task.id).map(row => row.id), [finished.packet.id]);
      assert.deepEqual(finalState.messages.filter(row => row.packetId === finished.packet.id).map(row => row.toAgentId), ["controller"]);
    } finally {
      await client.close();
      if (cli.exitCode === null && cli.signalCode === null) {
        const closed = once(cli, "close");
        cli.kill();
        await closed;
      }
      await rm(root, { recursive: true, force: true });
    }
  });
});
