import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";
import { addTaskInstruction, claimTask, createTask, getTask, prepareTaskWorkspace, queueTaskContinuation, readMessages, registerAgent, saveTaskCheckpoint, sendMessage, updateTask } from "../src/workflow.mjs";
import { publishPacket, atomicWrite } from "../src/store.mjs";
import { taskWindowStatus } from "../web/terminal-status.js";
import { scheduleSend, listScheduledSends, getScheduledSend, cancelScheduledSend } from "../src/scheduled-sends.mjs";

test("scheduled-send HTTP controls require local authorization and isolate projects and message detail", async t => {
  let monitorStarts = 0;
  const service = { create: (root, input) => scheduleSend(root, input, {
    listTerminals: async () => ({ terminals: [{ id: "11111111-2222-4333-8444-555555555555", nativeSessionId: "22222222-2222-4333-8444-555555555555" }] }) }),
    list: listScheduledSends, get: getScheduledSend, cancel: cancelScheduledSend,
    monitor: () => { monitorStarts++; return { close: async () => {} }; } };
  const { root, project, url } = await panelFixture(t, { scheduleService: service });
  const readOnly = await panelFixture(t, { readOnly: true, scheduleService: service });
  assert.equal(monitorStarts, 1);
  await registerAgent(root, { project, agentId: "human", agentType: "codex", runtime: "external" });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { requestId: "manual-send", title: "Manual timer", fromAgentId: "human", scheduledAt: new Date(Date.now() + 3600000).toISOString(),
    action: { type: "message", terminalId: "11111111-2222-4333-8444-555555555555", nativeSessionId: "22222222-2222-4333-8444-555555555555", body: "Private synthetic instruction" } };
  const route = "/api/schedules";
  for (const headers of [{ "X-Bridge-Token": null }, { Origin: "https://outside.invalid" }, { "Content-Type": "text/plain" }])
    assert.ok([403, 415].includes((await postInstruction(url, token, input, { route, headers })).status));
  const readOnlyToken = (await (await fetch(readOnly.url + "/api/session")).json()).controlToken;
  assert.equal((await postInstruction(readOnly.url, readOnlyToken, input, { route })).status, 403);
  assert.equal((await postInstruction(url, token, { ...input, project: "other" }, { route })).status, 400);
  const response = await postInstruction(url, token, input, { route }); assert.equal(response.status, 202);
  const { schedule } = await response.json();
  assert.doesNotMatch(await (await fetch(url + route)).text(), /Private synthetic/);
  assert.deepEqual(await (await fetch(url + route + "?project=other")).json(), { schedules: [] });
  assert.equal((await fetch(url + "/api/schedule?project=other&id=" + schedule.id)).status, 404);
  assert.equal((await (await fetch(url + "/api/schedule?id=" + schedule.id)).json()).action.body, input.action.body);
  assert.equal((await postInstruction(url, token, { scheduleId: schedule.id, expectedRevision: 5 }, { route: "/api/schedules/cancel" })).status, 409);
  assert.equal((await postInstruction(url, token, { scheduleId: schedule.id, expectedRevision: 1 }, { route: "/api/schedules/cancel" })).status, 200);
});

test("work snapshot distinguishes saved approval decisions without exposing request details or claiming execution", async t => {
  const now = Date.now();
  const terminal = { id: "approval-window", project: "fixture", observation: { state: "running" },
    activity: { phase: "needs_input", event: "PermissionRequest", updatedAt: new Date(now).toISOString(),
      tool: "unpublished-tool", approval: { state: "pending", input: "unpublished-command", sessionId: "unpublished-session" } } };
  const { url } = await panelFixture(t, { terminalService: { list: async () => ({ terminals: [terminal] }) } });
  for (const state of ["pending", "decided", "consumed"]) {
    terminal.activity.approval.state = state;
    const response = await fetch(url + "/api/snapshot");
    assert.equal(response.status, 200);
    const { terminals: [item] } = await response.json();
    assert.deepEqual(item.activity, { phase: "needs_input", event: "PermissionRequest",
      updatedAt: terminal.activity.updatedAt, approval: { state } });
    const shown = taskWindowStatus({ status: "pending" }, item, now);
    assert.equal(shown.label, state === "pending" ? "CLI is waiting for permission or input"
      : "Approval decision recorded; execution unconfirmed");
    assert.equal(shown.receipt, "This task has no pickup receipt yet.");
    assert.doesNotMatch(JSON.stringify(item), /unpublished-/);
  }
});

test("task startup is an explicit authenticated window request and remains project scoped", async t => {
  const calls = [];
  const { url } = await panelFixture(t, { terminalService: { open: async (root, input) => {
    calls.push(input);
    return { action: "launched", terminal: { id: input.terminalId, project: input.project, revision: 3, launchTaskId: input.taskId } };
  } } });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { project: "other-project", expectedRevision: 2, requestId: "startup-request", taskId: "pending-task" };
  const route = "/api/terminals/stopped-window/open";
  const response = await postInstruction(url, token, input, { route });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).terminal.launchTaskId, input.taskId);
  assert.equal(calls[0].project, input.project);
  assert.equal(calls[0].taskId, input.taskId);
  for (const taskId of ["../escape", "task\ninstruction", 12])
    assert.equal((await postInstruction(url, token, { ...input, taskId }, { route })).status, 400);
  assert.equal(calls.length, 1);
});

test("failed-task inspection is scoped and the authenticated open forwards its exact selected target", async t => {
  const id = "00000000-0000-4000-8000-000000000001";
  const failedTask = { runId: "00000000-0000-4000-8000-000000000002", sessionId: "00000000-0000-4000-8000-000000000003",
    turnId: "00000000-0000-4000-8000-000000000004", taskId: "test-task", attempt: 1 };
  const reads = [], opens = [];
  const { url } = await panelFixture(t, { terminalService: {
    failedTask: async (_root, input) => {
      reads.push(input);
      if (input.project !== "original") throw Object.assign(new Error("private fixture details"), { code: "codex_session_recovery_changed" });
      return { state: "ready", revision: 4, failedTask };
    },
    open: async (_root, input) => { opens.push(input); return { action: "launched", terminal: { id, project: input.project } }; },
  } });
  const base = "/api/terminals/" + id;
  const result = await (await fetch(url + base + "/failed-task?project=original")).json();
  assert.deepEqual(result, { state: "ready", revision: 4, failedTask });
  assert.deepEqual(reads[0], { project: "original", terminalId: id }); assert.equal(opens.length, 0);
  const refusal = await fetch(url + base + "/failed-task?project=another");
  assert.equal(refusal.status, 409); assert.doesNotMatch(await refusal.text(), /private fixture/);
  const input = { project: "original", expectedRevision: result.revision, requestId: "exact-handoff", allowNewSession: true, failedTask };
  const route = base + "/open";
  assert.notEqual((await postInstruction(url, "invalid", input, { route })).status, 202);
  assert.equal(opens.length, 0);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  assert.equal((await postInstruction(url, token, input, { route })).status, 202);
  assert.deepEqual(opens[0], { ...input, terminalId: id });
});

test("empty-window first-task HTTP request is explicit, authorized and returns only a bounded receipt", async t => {
  const calls = [];
  const initialTask = { requestId: "first-request", runId: "11111111-2222-4333-8444-555555555555", taskId: "first-task",
    taskRevision: 2, state: "queued", requestedAt: new Date().toISOString(), cliPid: 123, privateInput: "never-expose" };
  const { url } = await panelFixture(t, { terminalService: { open: async (root, input) => {
    calls.push(input); return { action: "initial_task_requested", terminal: { id: input.terminalId, project: input.project, initialTask } };
  } } });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { project: "other-project", expectedRevision: 3, requestId: initialTask.requestId, restartEmpty: true,
    expectedRunId: initialTask.runId, expectedTaskRevision: initialTask.taskRevision, taskId: initialTask.taskId };
  const route = "/api/terminals/empty-window/open";
  for (const headers of [{ "X-Bridge-Token": null }, { Origin: "https://outside.invalid" }])
    assert.equal((await postInstruction(url, token, input, { route, headers })).status, 403);
  for (const change of [{ restartEmpty: "true" }, { expectedTaskRevision: 0 }, { expectedTaskRevision: "2" }])
    assert.equal((await postInstruction(url, token, { ...input, ...change }, { route })).status, 400);
  const response = await postInstruction(url, token, input, { route });
  assert.equal(response.status, 202); assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { ...input, terminalId: "empty-window" });
  const body = await response.json();
  assert.equal(body.action, "initial_task_requested"); assert.equal(body.terminal.initialTask.state, "queued");
  assert.equal(body.terminal.initialTask.taskRevision, 2);
  assert.doesNotMatch(JSON.stringify(body), /never-expose|privateInput|cliPid/);
});

test("continuation controls require local authorization and queue an idempotent, scoped handoff", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-continue-http-"));
  const project = "continue-panel";
  const server = createDashboard({ root, project });
  const readOnlyServer = createDashboard({ root, project, readOnly: true });
  try {
    await registerAgent(root, { project, agentId: "desktop", agentType: "codex", runtime: "desktop" });
    const agent = await registerAgent(root, { project, agentId: "next-cli", agentType: "claude", runtime: "cli", model: "fixture-model" });
    let task = await createTask(root, { project, taskId: "stopped", title: "Continue this task", goal: "Keep the scope", kind: "research", maxAttempts: 1 });
    task = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "desktop" });
    const checkpoint = await saveTaskCheckpoint(root, { project, taskId: task.id, expectedRevision: task.revision, attempt: 1, agentId: "desktop", summary: "Useful progress is retained." });
    task = (await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", summary: "An explicit continuation is required." })).task;
    await createTask(root, { project: "unrelated", taskId: "stopped", title: "Other task", goal: "Leave untouched" });
    const statePath = path.join(root, project, "workflow-state.json");
    const otherPath = path.join(root, "unrelated", "workflow-state.json");
    const original = await readFile(statePath);
    const otherOriginal = await readFile(otherPath);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await new Promise((resolve) => readOnlyServer.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const readOnlyUrl = `http://127.0.0.1:${readOnlyServer.address().port}`;
    const session = await (await fetch(url + "/api/session")).json();
    const headers = { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
    const input = { taskId: task.id, expectedRevision: task.revision, requestId: "explicit-continuation", targetAgentId: agent.agentId,
      expectedAgentRevision: agent.revision, body: "Continue from the saved finding.", allowAdditionalAttempt: true };
    const post = (body, customHeaders = headers, base = url) => fetch(base + "/api/continue", { method: "POST", headers: customHeaders, body: JSON.stringify(body) });
    const handoff = await (await fetch(url + "/api/handoff?id=" + task.id)).json();
    assert.equal(handoff.continuation.requiresAdditionalAttempt, true);
    assert.equal(handoff.continuation.agents.find((item) => item.agentId === agent.agentId).model, agent.model);
    assert.deepEqual(await readFile(statePath), original, "Reading continuation choices is strictly read-only");
    assert.equal((await post(input, { Origin: url, "Content-Type": "application/json" })).status, 403);
    assert.equal((await post(input, { ...headers, Origin: "https://outside.invalid" })).status, 403);
    assert.equal((await post(input, { ...headers, "Content-Type": "text/plain" })).status, 415);
    assert.equal((await post(input, { ...headers, Origin: readOnlyUrl }, readOnlyUrl)).status, 403);
    assert.equal((await post({ ...input, project: "unrelated" })).status, 400);
    assert.equal((await post({ ...input, expectedAgentRevision: 1.5 })).status, 400);
    assert.equal((await post({ ...input, allowAdditionalAttempt: "true" })).status, 400);
    const refusedBudget = await post({ ...input, allowAdditionalAttempt: false });
    assert.equal(refusedBudget.status, 409);
    assert.equal((await refusedBudget.json()).errorCode, "attempt_budget_exhausted");
    const staleAgent = await post({ ...input, expectedAgentRevision: agent.revision + 1 });
    assert.equal(staleAgent.status, 409);
    assert.equal((await staleAgent.json()).errorCode, "agent_revision_conflict");
    assert.deepEqual(await readFile(statePath), original, "Rejected controls cannot mutate state or budget");
    const replies = await Promise.all([post(input), post(input)]);
    const outcomes = await Promise.all(replies.map((response) => response.json()));
    assert.deepEqual(replies.map((response) => response.status).sort(), [200, 202], JSON.stringify(outcomes));
    assert.deepEqual(outcomes.map((result) => result.duplicate).sort(), [false, true]);
    const queued = await getTask(root, project, task.id);
    assert.equal(queued.status, "pending");
    assert.equal(queued.targetAgentId, agent.agentId);
    assert.equal(queued.attempts, 1);
    assert.equal(queued.maxAttempts, 2);
    assert.equal(queued.instructions.length, 1);
    assert.equal(queued.instructions[0].body, input.body);
    assert.deepEqual(queued.checkpoint, checkpoint.checkpoint);
    assert.equal(queued.run, null);
    const after = await readFile(statePath);
    assert.equal((await post({ ...input, body: "Different request content." })).status, 409);
    assert.deepEqual(await readFile(statePath), after);
    assert.deepEqual(await readFile(otherPath), otherOriginal);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => readOnlyServer.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard serves only its selected project, redacts known secrets, and never mutates task state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-dashboard-"));
  const project = "panel";
  const server = createDashboard({ root, project });
  try {
    await registerAgent(root, {
      project,
      agentId: "desktop",
      agentType: "codex",
      runtime: "desktop",
    });
    await createTask(root, {
      project,
      title: "Review <script>alert(1)</script>",
      goal: "secret=private-fixture-value",
      taskId: "review-one",
      kind: "review",
    });
    await createTask(root, {
      project: "unrelated",
      title: "Other project",
      goal: "Do not expose",
      taskId: "private-task",
    });
    await sendMessage(root, {
      project,
      fromAgentId: "desktop",
      body: "private-mailbox-content",
    });
    const packet = await publishPacket(root, {
      project,
      title: "Review result",
      kind: "review_result",
      body: "Bearer secret-fixture-token",
      sender: "claude",
      metadata: {
        taskId: "review-one",
        reviewDecision: "approved",
        privateContext: "private-metadata-content",
      },
    });
    await atomicWrite(
      path.join(root, ".coordinator.lock/owner.json"),
      JSON.stringify({ pid: process.pid, project: "unrelated" }),
    );
    const statePath = path.join(root, project, "workflow-state.json");
    const before = await readFile(statePath);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const snapshot = await fetch(url + "/api/snapshot");
    assert.equal(snapshot.status, 200);
    const body = await snapshot.json();
    assert.equal(body.tasks.length, 1);
    assert.equal(body.project, project);
    assert.match(body.tasks[0].title, /<script>/);
    assert.doesNotMatch(
      JSON.stringify(body),
      /private-fixture|private-task|private-mailbox-content|private-metadata-content/,
    );
    assert.equal(body.coordinator.running, false);
    assert.equal(body.packets[0].taskId, "review-one");
    assert.equal(body.packets[0].reviewDecision, "approved");
    assert.equal(body.tasks[0].goal, "secret=[redacted]");
    const detail = await (
      await fetch(url + "/api/packet?id=" + packet.id)
    ).json();
    assert.equal(detail.body, "Bearer [redacted]");
    assert.equal(
      (await fetch(url + "/api/snapshot", { method: "POST" })).status,
      405,
    );
    assert.equal(
      (
        await fetch(url + "/api/snapshot", {
          headers: { Origin: "https://outside.invalid" },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(url + "/api/packet?id=../outside")).status, 400);
    assert.equal((await fetch(url + "/src/worker.mjs")).status, 404);
    const rebound = await new Promise((resolve, reject) => {
      const call = request(
        url + "/api/snapshot",
        { headers: { Host: "outside.invalid" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      call.on("error", reject);
      call.end();
    });
    assert.equal(rebound, 403);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(
      page.headers.get("content-security-policy"),
      /frame-ancestors 'none'/,
    );
    assert.match(await page.text(), /CLI Link/);
    assert.equal((await fetch(url + "/icons.js")).status, 200);
    const head = await fetch(url + "/api/snapshot", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.deepEqual(await readFile(statePath), before);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

async function panelFixture(t, { readOnly = false, ...options } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-panel-api-"));
  const project = "panel";
  const server = createDashboard({ root, project, readOnly, ...options });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { root, project, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

function postInstruction(url, token, input, { headers = {}, rawBody, route = "/api/instructions" } = {}) {
  const requestHeaders = Object.fromEntries(Object.entries({
    Origin: url, "X-Bridge-Token": token, "Content-Type": "application/json", ...headers,
  }).filter(([, value]) => value !== null));
  return fetch(url + route, {
    method: "POST", headers: requestHeaders,
    body: rawBody === undefined ? JSON.stringify(input) : rawBody,
  });
}

test("overview, selected task, and terminal expose only their permitted detail", async (t) => {
  const { root, project, url } = await panelFixture(t);
  await registerAgent(root, { project, agentId: "worker", agentType: "claude", model: "claude-current-model" });
  const task = await createTask(root, { project, taskId: "visible-task", title: "Visible result", goal: "Local fixture" });
  await addTaskInstruction(root, {
    project, taskId: task.id, expectedRevision: task.revision, requestId: "private-instruction",
    body: "Keep the result compact. password=instruction-fixture-secret",
  });
  await createTask(root, { project, taskId: "disabled-output", title: "Output disabled", goal: "Local fixture" });
  await createTask(root, { project: "other", taskId: "foreign-task", title: "Foreign task", goal: "Do not expose" });
  const statePath = path.join(root, project, "workflow-state.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const at = "2026-09-08T00:00:00.000Z";
  const stored = state.tasks.find((item) => item.id === task.id);
  // Deliberately bypass the workflow projection in this fixture so the HTTP
  // boundary has to filter persisted fields again, including legacy state.
  stored.execution = {
    agentId: "worker", agentType: "claude", runtime: "cli", model: "claude-previous-model",
    attempt: 1, startedAt: at, outputEnabled: true, privateConfig: "unpublished-execution-field",
  };
  stored.progress = {
    schemaVersion: 1, startedAt: at, updatedAt: at, elapsedMs: 0, stage: "tool_use",
    assistantMessages: 1, toolCalls: 1, resultSeen: false, rawPrompt: "unpublished-progress-prompt",
    events: [
      { sequence: 1, at, category: "command", command: "unpublished-command-body" },
      { sequence: 2, at, category: "untrusted-category", body: "unpublished-progress-event" },
    ],
  };
  stored.terminalOutput = {
    schemaVersion: 1, rawStdout: "unpublished-raw-stdout",
    entries: [
      { sequence: 1, at, category: "assistant", text: "Public output excerpt. password=output-fixture-secret", arguments: "unpublished-tool-arguments" },
      { sequence: 2, at, category: "tool", text: "unpublished-tool-output" },
    ],
  };
  stored.resultHistory = [{
    attempt: 1, status: "completed", summary: "Prior result. password=history-fixture-secret",
    verification: "Fixture checked", reviewDecision: null, createdAt: at,
    execution: stored.execution, privateHistory: "unpublished-history-field",
  }];
  const disabled = state.tasks.find((item) => item.id === "disabled-output");
  disabled.execution = { ...stored.execution, outputEnabled: false };
  disabled.terminalOutput = { schemaVersion: 1, entries: [{ sequence: 1, at, category: "assistant", text: "unpublished-disabled-output" }] };
  await atomicWrite(statePath, JSON.stringify(state));
  const before = await readFile(statePath);

  const overview = await (await fetch(url + "/api/snapshot")).json();
  const summary = overview.tasks.find((item) => item.id === task.id);
  assert.equal(overview.readOnly, false);
  assert.equal(summary.instructionCount, 1);
  assert.equal(summary.queuedInstructions, 1);
  assert.equal(summary.execution.model, "claude-previous-model");
  assert.equal(summary.execution.privateConfig, undefined);
  assert.equal(summary.progress.events, undefined);
  for (const field of ["instructions", "resultHistory", "terminalOutput"]) assert.equal(summary[field], undefined);
  assert.doesNotMatch(JSON.stringify(overview), /Keep the result compact|Public output excerpt|Prior result|foreign-task|unpublished-/);

  const detailResponse = await fetch(url + "/api/task?id=" + task.id);
  assert.equal(detailResponse.status, 200);
  const detail = await detailResponse.json();
  assert.equal(detail.instructions[0].body, "Keep the result compact. password=[redacted]");
  assert.equal(detail.resultHistory[0].summary, "Prior result. password=[redacted]");
  assert.equal(detail.resultHistory[0].execution.model, "claude-previous-model");
  assert.deepEqual(detail.progress.events, [{ sequence: 1, at, category: "command" }]);
  assert.equal(detail.terminalOutput, undefined);
  assert.doesNotMatch(JSON.stringify(detail), /instruction-fixture-secret|history-fixture-secret|Public output excerpt|unpublished-/);

  const terminalResponse = await fetch(url + "/api/terminal?id=" + task.id);
  assert.equal(terminalResponse.status, 200);
  const terminal = await terminalResponse.json();
  assert.deepEqual(terminal.output.entries, [{ sequence: 1, at, category: "assistant", text: "Public output excerpt. password=[redacted]" }]);
  assert.equal(terminal.task.execution.model, "claude-previous-model");
  assert.doesNotMatch(JSON.stringify(terminal), /Keep the result compact|output-fixture-secret|unpublished-/);
  const hidden = await (await fetch(url + "/api/terminal?id=disabled-output")).json();
  assert.equal(hidden.output, null);
  assert.doesNotMatch(JSON.stringify(hidden), /unpublished-disabled-output/);
  for (const endpoint of ["/api/task", "/api/terminal", "/api/handoff"]) {
    assert.equal((await fetch(url + endpoint + "?id=foreign-task")).status, 404);
    assert.equal((await fetch(url + endpoint + "?id=foreign-task&project=other")).status, 200);
    assert.equal((await fetch(url + endpoint + "?id=../outside")).status, 400);
  }
  assert.deepEqual(await readFile(statePath), before);
});

test("instruction HTTP controls bind local authorization, revisions, and idempotency to one project", async (t) => {
  const { root, project, url, port } = await panelFixture(t);
  await registerAgent(root, { project, agentId: "worker", agentType: "codex" });
  const task = await createTask(root, { project, taskId: "followup-task", title: "Follow-up", goal: "Local fixture", maxAttempts: 1 });
  const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "worker" });
  const completed = await updateTask(root, { project, taskId: task.id, expectedRevision: claimed.revision, status: "completed", summary: "First result" });
  await createTask(root, { project: "other", taskId: task.id, title: "Same ID, other project", goal: "Must stay unchanged" });
  await createTask(root, { project: "other", taskId: "foreign-only", title: "Foreign-only task", goal: "Must stay unchanged" });
  const queuedCancellation = await createTask(root, { project, taskId: "cancelled-task", title: "Cancelled", goal: "Local fixture" });
  const cancelled = await updateTask(root, { project, taskId: queuedCancellation.id, expectedRevision: queuedCancellation.revision, status: "cancelled" });
  const statePath = path.join(root, project, "workflow-state.json");
  const otherStatePath = path.join(root, "other", "workflow-state.json");
  const before = await readFile(statePath);
  const otherBefore = await readFile(otherStatePath);
  const session = await (await fetch(url + "/api/session")).json();
  assert.equal(session.readOnly, false);
  assert.match(session.controlToken, /^[a-f0-9]{64}$/);
  const input = { taskId: task.id, expectedRevision: completed.task.revision, requestId: "human-followup", body: "Include the model in the final result." };

  const denied = [
    ["missing token", { "X-Bridge-Token": null }],
    ["wrong token", { "X-Bridge-Token": (session.controlToken[0] === "0" ? "1" : "0") + session.controlToken.slice(1) }],
    ["missing origin", { Origin: null }],
    ["foreign origin", { Origin: "https://outside.invalid" }],
    ["cross-site request", { "Sec-Fetch-Site": "cross-site" }],
    ["different loopback origin", { Origin: `http://localhost:${port}` }],
  ];
  for (const [label, headers] of denied) {
    const response = await postInstruction(url, session.controlToken, input, { headers });
    assert.equal(response.status, 403, label);
    await response.text();
  }
  const rebound = await new Promise((resolve, reject) => {
    const call = request(url + "/api/instructions", {
      method: "POST", headers: { Host: "outside.invalid", Origin: url, "X-Bridge-Token": session.controlToken, "Content-Type": "application/json" },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    call.on("error", reject);
    call.end(JSON.stringify(input));
  });
  assert.equal(rebound, 403);

  const invalid = [
    ["non-JSON content type", input, { headers: { "Content-Type": "text/plain" } }, 415],
    ["malformed JSON", input, { rawBody: "{" }, 400],
    ["array payload", [], {}, 400],
    ["noninteger revision", { ...input, expectedRevision: String(input.expectedRevision) }, {}, 400],
    ["project override", { ...input, project: "other" }, {}, 400],
    ["unlisted command field", { ...input, command: "node" }, {}, 400],
    ["oversized instruction", { ...input, body: "x".repeat(4001) }, {}, 400],
    ["oversized HTTP body", { ...input, body: "x".repeat(20000) }, {}, 413],
    ["foreign task", { ...input, taskId: "foreign-only", expectedRevision: 1 }, {}, 404],
    ["stale task revision", { ...input, expectedRevision: input.expectedRevision - 1 }, {}, 409],
    ["cancelled task", { ...input, taskId: cancelled.task.id, expectedRevision: cancelled.task.revision }, {}, 409],
  ];
  for (const [label, payload, options, status] of invalid) {
    const response = await postInstruction(url, session.controlToken, payload, options);
    assert.equal(response.status, status, label);
    await response.text();
  }
  assert.deepEqual(await readFile(statePath), before);
  assert.deepEqual(await readFile(otherStatePath), otherBefore);

  // Explicit project selection keeps that project's revision check. It must not
  // fall back to the default project's same-ID task when the revision differs.
  const wrongProjectResponse = await postInstruction(url, session.controlToken, input, { route: "/api/instructions?project=other" });
  assert.equal(wrongProjectResponse.status, 409);
  assert.deepEqual(await readFile(statePath), before);
  assert.deepEqual(await readFile(otherStatePath), otherBefore);
  const acceptedResponse = await postInstruction(url, session.controlToken, input);
  assert.equal(acceptedResponse.status, 202);
  const accepted = await acceptedResponse.json();
  assert.equal(accepted.reopened, true);
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.task.status, "pending");
  assert.equal(accepted.task.attempts, 1);
  assert.equal(accepted.task.maxAttempts, 2);
  assert.equal(accepted.task.instructions.length, 1);
  const replayResponse = await postInstruction(url, session.controlToken, input);
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json();
  assert.equal(replay.duplicate, true);
  assert.equal(replay.task.revision, accepted.task.revision);
  assert.equal(replay.task.maxAttempts, 2);
  assert.equal(replay.task.instructions.length, 1);
  const conflict = await postInstruction(url, session.controlToken, { ...input, body: "A different instruction with the same request ID." });
  assert.equal(conflict.status, 409);
  await conflict.text();
  const second = await postInstruction(url, session.controlToken, { ...input, requestId: "human-followup-two", expectedRevision: accepted.task.revision, body: "Keep it concise." });
  assert.equal(second.status, 202);
  const latest = (await second.json()).task;
  assert.equal(latest.instructions.length, 2);
  assert.equal(latest.maxAttempts, 2);
  assert.equal((await getTask(root, project, task.id)).attempts, 1);
  assert.deepEqual(await readFile(otherStatePath), otherBefore);
});

test("read-only mode supplies no control token and rejects instruction writes", async (t) => {
  const { root, project, url } = await panelFixture(t, { readOnly: true });
  const task = await createTask(root, { project, title: "Read only", goal: "Visible local result" });
  const statePath = path.join(root, project, "workflow-state.json");
  const before = await readFile(statePath);
  const session = await (await fetch(url + "/api/session")).json();
  assert.deepEqual(session, { readOnly: true, controlToken: null });
  assert.equal((await (await fetch(url + "/api/snapshot")).json()).readOnly, true);
  assert.equal((await fetch(url + "/api/task?id=" + task.id)).status, 200);
  assert.equal((await fetch(url + "/api/handoff?id=" + task.id)).status, 200);
  const response = await postInstruction(url, "a".repeat(64), {
    taskId: task.id, expectedRevision: task.revision, requestId: "read-only-write", body: "This must not be queued.",
  });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /read.only/i);
  assert.deepEqual(await readFile(statePath), before);
});

test("handoff HTTP reads preserve state and expose explicit checkpoints without terminal output", async (t) => {
  const { root, project, url } = await panelFixture(t, { readOnly: true });
  await registerAgent(root, { project, agentId: "desktop", agentType: "claude", runtime: "desktop", model: "fixture-model" });
  const created = await createTask(root, { project, taskId: "handoff-task", title: "Takeover", goal: "Inspect local evidence", kind: "research" });
  const task = await claimTask(root, { project, taskId: created.id, agentId: "desktop", expectedRevision: created.revision });
  await saveTaskCheckpoint(root, { project, taskId: task.id, agentId: "desktop", expectedRevision: task.revision, attempt: task.attempts,
    summary: "Partial evidence is ready. password=handoff-fixture-secret", verification: "Only synthetic checks.", nextAction: "Read the next reference." });
  await sendMessage(root, { project, fromAgentId: "desktop", taskId: task.id, body: "private-handoff-mailbox-content" });
  const statePath = path.join(root, project, "workflow-state.json");
  const before = await readFile(statePath);
  const response = await fetch(url + "/api/handoff?id=" + task.id);
  assert.equal(response.status, 200);
  const packet = await response.json();
  assert.equal(packet.task.id, task.id);
  assert.equal(packet.checkpoint.summary, "Partial evidence is ready. password=[redacted]");
  assert.equal(packet.execution.observation.state, "unknown");
  assert.equal(packet.checkpoint.execution.model, "fixture-model");
  assert.doesNotMatch(JSON.stringify(packet), /handoff-fixture-secret|private-handoff-mailbox-content/);
  const snapshot = await (await fetch(url + "/api/snapshot")).json();
  assert.equal(snapshot.tasks[0].executionObservation.state, "unknown");
  assert.equal(snapshot.tasks[0].checkpoint, undefined);
  const terminal = await (await fetch(url + "/api/terminal?id=" + task.id)).json();
  assert.equal(terminal.output, null);
  assert.equal(terminal.task.executionObservation.state, "unknown");
  for (const headers of [{ Origin: "https://outside.invalid" }, { "Sec-Fetch-Site": "cross-site" }])
    assert.equal((await fetch(url + "/api/handoff?id=" + task.id, { headers })).status, 403);
  assert.equal((await fetch(url + "/api/handoff?id=" + task.id, { method: "POST" })).status, 405);
  assert.deepEqual(await readFile(statePath), before);
});

test("CLI channel controls are scoped, credential-free, and idempotent without reopening the catalog", async (t) => {
  const channels = [
    { id: "saved-any", name: "Any", agentType: "codex", host: "any.invalid", model: "fixture-model", protocol: "responses", apiKey: "unpublished-channel-key" },
    { id: "示例渠道", name: "示例", agentType: "codex", host: "fixture.invalid", model: "fixture-model", protocol: "responses" },
    { id: "saved-claude", name: "CC channel", agentType: "claude", host: "claude.invalid", model: "fixture-review-model", protocol: "messages" },
  ];
  let catalogAvailable = true;
  const listChannels = async ({ agentType } = {}) => {
    if (!catalogAvailable) throw new Error("unpublished-private-catalog-error");
    return channels.filter((channel) => !agentType || channel.agentType === agentType);
  };
  const { root, project, url } = await panelFixture(t, { listChannels });
  await registerAgent(root, { project, agentId: "existing-cli", agentType: "codex", runtime: "cli" });
  const created = await createTask(root, { project, taskId: "existing-task", title: "Preserve this attempt", goal: "Local fixture", kind: "research" });
  await claimTask(root, { project, taskId: created.id, expectedRevision: created.revision, agentId: "existing-cli" });
  const taskBefore = await getTask(root, project, created.id);
  const statePath = path.join(root, project, "workflow-state.json");
  const before = await readFile(statePath);
  const catalogResponse = await fetch(url + "/api/cli-channels");
  assert.equal(catalogResponse.status, 200);
  const catalog = await catalogResponse.json();
  assert.deepEqual(catalog.selections, { codex: null, claude: null, antigravity: null });
  assert.equal(catalog.revision, 0);
  assert.equal(catalog.channels.length, 3);
  assert.doesNotMatch(JSON.stringify(catalog), /apiKey|unpublished-/);
  assert.deepEqual(await readFile(statePath), before, "Loading saved choices must not alter workflow state");
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { agentType: "codex", channelId: "示例渠道", expectedRevision: catalog.revision, requestId: "choose-example" };
  const post = (payload, options = {}) => postInstruction(url, token, payload, { ...options, route: "/api/cli-channels?project=other" });
  for (const [payload, options, expected] of [
    [input, { headers: { "X-Bridge-Token": null } }, 403],
    [input, { headers: { Origin: "https://outside.invalid" } }, 403],
    [{ ...input, project: "other" }, {}, 400],
    [{ ...input, command: "unpublished-shell-command" }, {}, 400],
    [{ ...input, agentId: "existing-cli" }, {}, 400],
    [{ ...input, expectedRevision: 0.5 }, {}, 400],
    [{ ...input, channelId: "saved-claude" }, {}, 400],
  ]) assert.equal((await post(payload, options)).status, expected);
  assert.deepEqual(await readFile(statePath), before);
  const changed = await post(input);
  assert.equal(changed.status, 202);
  const result = await changed.json();
  assert.equal(result.selections.codex, "示例渠道");
  assert.equal(result.selections.claude, null);
  assert.equal(result.duplicate, false);
  assert.equal(result.channels, undefined, "A write response does not re-read a potentially unavailable catalog");
  assert.deepEqual(await getTask(root, project, created.id), taskBefore, "Changing a default must not rewrite a running attempt");
  const after = await readFile(statePath);
  catalogAvailable = false;
  const repeated = await post(input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).duplicate, true);
  assert.deepEqual(await readFile(statePath), after);
  const conflict = await post({ ...input, channelId: "saved-any" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).errorCode, "channel_request_conflict");
  catalogAvailable = true;
  const stale = await post({ ...input, requestId: "stale-choice", channelId: "saved-any" });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).errorCode, "channel_revision_conflict");
  const clear = await post({ ...input, requestId: "use-environment", expectedRevision: result.revision, channelId: null });
  assert.equal(clear.status, 202);
  assert.equal((await clear.json()).selections.codex, null);
  assert.deepEqual(await getTask(root, project, created.id), taskBefore);
});

test("the panel API publishes a bounded failure summary and leaves a client that reports none unchanged", async (t) => {
  const base = { project: "", title: "My CLI", cwd: "D:/fixture-project", selectedChannelId: null, model: null,
    revision: 1, agentId: "window-agent", status: "running", nativeSessionId: "native-session", canOpen: true,
    canConfigure: false, recordedModel: null, modelSource: "saved_channel", observation: { state: "running" } };
  // A Claude window after two failed turns, shaped the way terminal-activity publishes it locally.
  const failing = { ...base, id: "window-claude", agentType: "claude",
    activity: { source: "claude_hook", phase: "error", event: "StopFailure", updatedAt: "2026-09-12T12:00:00.000Z", tool: null,
      failure: { error: "rate_limit", recovery: "ambiguous", details: "unpublished-provider-message" },
      recentFailures: [{ error: "overloaded", recovery: "transient", at: "2026-09-12T11:59:10.000Z" },
        { error: "rate_limit", recovery: "ambiguous", at: "2026-09-12T12:00:00.000Z" }],
      pendingMessageIds: [], pendingInstructionIds: [] } };
  // A Codex window never gains those keys, so its published activity keeps exactly the shape it had.
  const quiet = { ...base, id: "window-codex", agentType: "codex",
    activity: { source: "codex_notify", phase: "idle", event: "agent-turn-complete", updatedAt: "2026-09-12T12:00:00.000Z",
      tool: null, pendingMessageIds: [], pendingInstructionIds: [] } };
  const { url, project } = await panelFixture(t, { terminalService: { list: async (root, scope) => ({ project: scope, terminals: [failing, quiet] }) } });
  failing.project = project;
  quiet.project = project;
  const { terminals } = await (await fetch(url + "/api/terminals")).json();
  assert.deepEqual(terminals[0].activity.failure, { error: "rate_limit", recovery: "ambiguous" });
  // The recurrence crosses as a count; the per-turn log and any free text stay behind the boundary.
  assert.equal(terminals[0].activity.recentFailureCount, 2);
  assert.equal(terminals[0].activity.recentFailures, undefined);
  assert.doesNotMatch(JSON.stringify(terminals), /unpublished-/);
  assert.deepEqual(Object.keys(terminals[1].activity).sort(),
    ["event", "lastReminderAt", "mailboxCheckedAt", "pendingFeedbackCount", "phase", "source", "tool", "updatedAt"]);
  // A window that has the capability but is not currently failing still reports the keys, as null and zero.
  failing.activity = { ...failing.activity, phase: "idle", event: "Stop", failure: null, recentFailures: [] };
  const settled = (await (await fetch(url + "/api/terminals")).json()).terminals[0].activity;
  assert.equal(settled.failure, null);
  assert.equal(settled.recentFailureCount, 0);
});

test("every failure label the panel can show has a translation and says nothing about recovering", async () => {
  const controls = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
  const translations = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
  const labels = [...controls.matchAll(/^\s+(transient|ambiguous|blocked|rejected|unknown): "([^"]+)",$/gm)];
  assert.deepEqual(labels.map(([, key]) => key), ["transient", "ambiguous", "blocked", "rejected", "unknown"]);
  for (const [, , english] of labels) {
    assert.match(translations, new RegExp(`^\\s*"${english}": "[^"]+",$`, "m"), english);
    // The panel reports what happened; it may not promise the window will come back by itself.
    assert.doesNotMatch(english, /retry|retrying|will resume|resuming|automatic/i);
  }
  for (const tooltip of ["Reported as {error}", "{count} failed turns in the last two minutes"]) {
    assert.match(controls, new RegExp(`t\\("${tooltip.replace(/[{}]/g, "\\$&")}"`), tooltip);
    assert.match(translations, new RegExp(`^\\s*"${tooltip.replace(/[{}]/g, "\\$&")}": "[^"]*\\{(error|count)\\}[^"]*",$`, "m"), tooltip);
  }
  assert.match(translations, /"Run failed: rate limited or out of quota": "本轮未完成：触发限流或额度已用尽"/);
});

test("the recovery opt-in and its bounded state cross the panel boundary without the wait or the error", async (t) => {
  const calls = [];
  const base = { project: "panel", agentType: "claude", status: "running", revision: 3, canConfigure: true,
    cwd: "D:/fixture-project", observation: { state: "running" } };
  const waiting = { ...base, id: "recovering-window", recover: true, canRecover: true,
    activity: { source: "claude_hook", phase: "error", event: "StopFailure", updatedAt: "2026-09-12T12:00:00.000Z", tool: null,
      failure: { error: "overloaded", recovery: "transient" }, recentFailures: [{ error: "overloaded", recovery: "transient", at: "2026-09-12T12:00:00.000Z" }],
      // The local record also carries how long the hook waits and which error it saw.
      recovery: { state: "waiting", attempts: 1, waitMs: 30000, error: "overloaded" },
      pendingMessageIds: [], pendingInstructionIds: [] } };
  const manual = { ...base, id: "held-window", agentType: "codex", recover: false, canRecover: false,
    activity: { source: "codex_hook", phase: "idle", event: "Stop", updatedAt: "2026-09-12T12:00:00.000Z", tool: null,
      pendingMessageIds: [], pendingInstructionIds: [] } };
  const guarded = { ...manual, id: "guarded-codex", recover: true, canRecover: true,
    recovery: { state: "waiting_for_user", code: "codex_failure_requires_user", attempts: 0,
      checkedAt: "2026-10-01T04:11:00.000Z", privateError: "unpublished-native-error" } };
  const terminalService = {
    list: async (root, project) => ({ project, terminals: [waiting, manual, guarded] }),
    create: async (root, input) => {
      calls.push(["create", input]);
      if (input.recover && input.agentType !== "claude") {
        throw Object.assign(new Error("unpublished-service-detail"), { code: "recovery_unsupported" });
      }
      return { terminal: waiting, duplicate: false, action: "launched" };
    },
    configure: async (root, input) => { calls.push(["configure", input]); return { terminal: { ...waiting, recover: input.recover ?? true }, duplicate: false, action: "configured" }; },
  };
  const { url, project } = await panelFixture(t, { terminalService });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (payload, route) => postInstruction(url, token, payload, { route });

  const { terminals } = await (await fetch(url + "/api/terminals")).json();
  assert.equal(terminals[0].recover, true);
  assert.equal(terminals[0].canRecover, true);
  // Only the bounded state and the attempt count. The wait and the error stay in the hook process.
  assert.deepEqual(terminals[0].activity.recovery, { state: "waiting", attempts: 1 });
  assert.equal(terminals[1].recover, false);
  assert.equal(terminals[1].canRecover, false);
  assert.equal("recovery" in terminals[1].activity, false, "a client without the option keeps its old shape");
  assert.deepEqual(terminals[2].recovery, { state: "waiting_for_user", code: "codex_failure_requires_user", attempts: 0,
    checkedAt: "2026-10-01T04:11:00.000Z", lastSentAt: null });
  assert.doesNotMatch(JSON.stringify(terminals), /unpublished-native-error/);

  const create = { agentType: "claude", channelId: "claude-a", cwd: "D:/fixture-project", requestId: "create-recovering" };
  for (const payload of [{ ...create, recover: "yes" }, { ...create, recover: 1 }, { ...create, recover: null }]) {
    assert.equal((await post(payload, "/api/terminals")).status, 400, "only a boolean opt-in reaches the service");
  }
  assert.equal(calls.length, 0);
  assert.equal((await post({ ...create, recover: true }, "/api/terminals")).status, 202);
  assert.equal(calls[0][1].recover, true);
  assert.equal((await post({ ...create, requestId: "create-plain-recovery" }, "/api/terminals")).status, 202);
  assert.equal(calls[1][1].recover, undefined, "the panel never invents an opt-in");
  const configured = await post({ project, expectedRevision: 3, requestId: "recovery-opt-out", recover: false }, "/api/terminals/recovering-window/configure");
  assert.equal(configured.status, 202);
  assert.equal((await configured.json()).terminal.recover, false);

  const unsupported = await post({ ...create, agentType: "codex", recover: true, requestId: "create-codex-recovery" }, "/api/terminals");
  assert.equal(unsupported.status, 409);
  const body = await unsupported.json();
  assert.equal(body.errorCode, "recovery_unsupported");
  assert.equal(body.error, "Native recovery is unavailable for this CLI version.");
  assert.doesNotMatch(JSON.stringify(body), /unpublished-/);

  // Recovery limits remain explicit in both languages; repeated errors alone do not identify a
  // context problem or authorize forcing a native compaction.
  const shared = (await readFile(new URL("../web/recovery-guard.js", import.meta.url), "utf8"))
    .replace(/^import .*;\r?\n/gm, "");
  const { recoveryMessages, recoveryTranslations } = await import(`data:text/javascript;base64,${Buffer.from(shared).toString("base64")}`);
  const held = "Continuous recovery time limit reached; waiting for your action.";
  for (const code of ["recovery_time_limit", "desktop_rate_limit_limit", "codex_retry_limit"])
    assert.equal(recoveryMessages[code], held);
  assert.equal(recoveryTranslations[held], "已达到连续恢复时限，等待你操作。");
});

test("native compaction settings and receipts cross the panel boundary without summary text", async (t) => {
  const calls = [];
  const compacted = { project: "panel", id: "compact-window", agentType: "claude", revision: 1, autoCompactTokens: 200000, canConfigureCompaction: true,
    activity: { source: "claude_hook", phase: "working", event: "PostCompact", updatedAt: "2026-09-20T12:00:00.000Z",
      compaction: { state: "completed", trigger: "auto", updatedAt: "2026-09-20T12:00:00.000Z",
        compact_summary: "unpublished-summary", custom_instructions: "unpublished-instructions" } } };
  const terminalService = {
    list: async (root, project) => ({ project, terminals: [compacted] }),
    create: async (root, input) => {
      calls.push(input);
      return { terminal: compacted, action: "launched", duplicate: false };
    },
    configure: async (root, input) => {
      calls.push(input);
      return { terminal: { ...compacted, autoCompactTokens: input.autoCompactTokens }, action: "configured", duplicate: false };
    },
  };
  const { url, project } = await panelFixture(t, { terminalService });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (payload, route) => postInstruction(url, token, payload, { route });
  const listing = await fetch(url + "/api/terminals");
  const list = await listing.json();
  assert.equal(listing.status, 200, JSON.stringify(list));
  assert.equal(list.terminals[0].autoCompactTokens, 200000);
  assert.equal(list.terminals[0].canConfigureCompaction, true);
  assert.deepEqual(list.terminals[0].activity.compaction,
    { state: "completed", trigger: "auto", updatedAt: "2026-09-20T12:00:00.000Z" });
  assert.doesNotMatch(JSON.stringify(list), /unpublished-/);
  const create = { agentType: "claude", channelId: "claude-a", cwd: "D:/fixture-project", requestId: "create-compact" };
  for (const value of ["200000", 99999, 1000001, 200000.5, true, {}]) {
    assert.equal((await post({ ...create, autoCompactTokens: value }, "/api/terminals")).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await post({ ...create, autoCompactTokens: 200000 }, "/api/terminals")).status, 202);
  assert.equal(calls[0].autoCompactTokens, 200000);
  const configured = await post({ project, requestId: "clear-compact", expectedRevision: 1, autoCompactTokens: null }, "/api/terminals/compact-window/configure");
  assert.equal(configured.status, 202);
  assert.equal((await configured.json()).terminal.autoCompactTokens, null);
  assert.equal(calls[1].autoCompactTokens, null);
  const codex = await post({ ...create, agentType: "codex", autoCompactTokens: 200000 }, "/api/terminals");
  assert.equal(codex.status, 202);
  assert.equal(calls.at(-1).autoCompactTokens, 200000);
});

test("startup choices cross local HTTP controls with scoped replay and a bounded public projection", async t => {
  const calls = [], startup = { mode: "saved", trustWorkspace: true, skipWelcome: false, useWindowsSandbox: true, confirmFullAccess: false };
  const terminalService = {
    list: async () => ({ terminals: [{ id: "window", project: "panel", startup: { ...startup, privateFixture: "never-show" } }] }),
    create: async (root, input) => { calls.push(input); return { action: "launched", terminal: { id: "window", revision: 1, ...input } }; },
    configure: async (root, input) => { calls.push(input); return { action: "configured", terminal: { id: "window", revision: 2, ...input } }; },
  };
  const { url, project } = await panelFixture(t, { terminalService, listChannels: async () => [] });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const catalog = await (await fetch(url + "/api/cli-channels")).json();
  assert.match(catalog.terminalRequestScope, /^[a-f0-9]{64}$/);
  const input = { agentType: "codex", cwd: "D:/fixture", requestId: "startup-create", startup, requestScope: catalog.terminalRequestScope };
  const created = await postInstruction(url, token, input, { route: "/api/terminals" });
  assert.equal(created.status, 202); assert.deepEqual((await created.json()).terminal.startup, startup);
  assert.equal(calls[0].requestScope, undefined, "routing identity is checked before the terminal service");
  const saved = await postInstruction(url, token, { project, requestId: "startup-configure", expectedRevision: 1, startup, requestScope: catalog.terminalRequestScope }, { route: "/api/terminals/window/configure" });
  assert.equal(saved.status, 202); assert.deepEqual(calls[1].startup, startup);
  assert.equal((await postInstruction(url, token, { ...input, requestScope: "b".repeat(64) }, { route: "/api/terminals" })).status, 409);
  for (const malformed of [null, "saved", []]) assert.equal((await postInstruction(url, token, { ...input, startup: malformed }, { route: "/api/terminals" })).status, 400);
  assert.equal(calls.length, 2);
  const listing = await (await fetch(url + "/api/terminals")).json();
  assert.deepEqual(listing.terminals[0].startup, startup); assert.doesNotMatch(JSON.stringify(listing), /privateFixture|never-show/);
  for (const route of ["/startup-options.js", "/terminal-pending.js"]) assert.equal((await fetch(url + route)).status, 200);
  const readonly = await panelFixture(t, { readOnly: true, terminalService, listChannels: async () => [] });
  assert.equal((await postInstruction(readonly.url, token, input, { route: "/api/terminals" })).status, 403);
  assert.equal(calls.length, 2);
});

for (const action of ["open", "session", "native-contact"]) {
  test(`persisted ${action} requests cross HTTP only in their authorized panel scope`, async t => {
    const calls = [], sessionId = "11111111-2222-4333-8444-555555555555";
    const terminalService = { [action]: async (root, input) => {
      calls.push(input);
      return { action: action === "session" ? "session_deleted" : "configured", terminal: { id: input.terminalId, project: input.project, revision: 2 } };
    } };
    const { url, project } = await panelFixture(t, { terminalService, listChannels: async () => [] });
    const token = (await (await fetch(url + "/api/session")).json()).controlToken;
    const { terminalRequestScope } = await (await fetch(url + "/api/cli-channels")).json();
    const route = `/api/terminals/window/${action}`;
    const input = { project, expectedRevision: 1, requestId: `saved-${action}`, requestScope: terminalRequestScope,
      ...(action === "native-contact" ? { enabled: true, expectedNativeSessionId: sessionId, expectedRunId: null, expectedNativeContactVersion: "c".repeat(64) }
        : { sessionId, expectedSessionVersion: "selected-version", ...(action === "session" ? { action: "delete", confirmSessionId: sessionId } : {}) }) };
    const response = await postInstruction(url, token, input, { route });
    assert.equal(response.status, 202, await response.text());
    const { requestScope, ...forwarded } = input;
    assert.deepEqual(calls, [{ ...forwarded, terminalId: "window" }], "scope is checked then stripped before any native action");

    const conflict = await postInstruction(url, token, { ...input, requestScope: "other-panel" }, { route });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, "terminal_scope_conflict");
    for (const headers of [{ "X-Bridge-Token": null }, { "X-Bridge-Token": "0".repeat(64) }, { Origin: "https://outside.invalid" }])
      assert.equal((await postInstruction(url, token, input, { route, headers })).status, 403);
    assert.equal((await postInstruction(url, token, { ...input, unexpectedField: true }, { route })).status, 400);
    const readonly = await panelFixture(t, { readOnly: true, terminalService, listChannels: async () => [] });
    const readonlyToken = (await (await fetch(readonly.url + "/api/session")).json()).controlToken;
    const readonlyScope = (await (await fetch(readonly.url + "/api/cli-channels")).json()).terminalRequestScope;
    assert.equal((await postInstruction(readonly.url, readonlyToken, { ...input, requestScope: readonlyScope }, { route })).status, 403);
    assert.equal(calls.length, 1, "refused requests never reach the native service");
    assert.equal((await postInstruction(url, token, forwarded, { route })).status, 202, "existing callers without a persisted scope remain compatible");
    assert.equal(calls.length, 2);
  });
}

test("CCS current metadata and explicit launch access cross the HTTP boundary without secrets or implicit legacy writes", async t => {
  const calls = [];
  const terminalService = {
    create: async (root, input) => { calls.push(input); return { action: "launched", terminal: { id: "new", ...input } }; },
    configure: async (root, input) => { calls.push(input); return { action: "configured", terminal: { id: "new", ...input } }; },
  };
  const { url, project } = await panelFixture(t, { terminalService, listChannels: async () => [
    { id: "current", name: "CCS current", agentType: "codex", isCurrent: true, model: "ccs-model", apiKey: "secret-fixture" },
  ] });
  const catalog = await (await fetch(url + "/api/cli-channels")).json();
  assert.equal(catalog.channels[0].isCurrent, true);
  assert.equal(catalog.channels[0].model, "ccs-model");
  assert.doesNotMatch(JSON.stringify(catalog), /secret-fixture/);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const payload = { agentType: "codex", cwd: "D:/fixture", requestId: "access" };
  for (const fullAccess of [null, 1, "true", {}]) {
    assert.equal((await postInstruction(url, token, { ...payload, fullAccess }, { route: "/api/terminals" })).status, 400);
  }
  assert.equal(calls.length, 0);
  for (const fullAccess of [false, true]) {
    const response = await postInstruction(url, token, { ...payload, fullAccess }, { route: "/api/terminals" });
    assert.equal(response.status, 202);
    assert.equal((await response.json()).terminal.fullAccess, fullAccess);
    assert.equal(calls.at(-1).fullAccess, fullAccess);
  }
  const response = await postInstruction(url, token, { project, requestId: "legacy-rename", expectedRevision: 1, title: "Rename" }, { route: "/api/terminals/new/configure" });
  assert.equal(response.status, 202);
  assert.equal(Object.hasOwn(calls.at(-1), "fullAccess"), false);
});

test("native window routes expose public identity and accept only explicit local window controls", async (t) => {
  const calls = [];
  const originalChannel = { id: "old-channel", name: "Old channel", agentType: "codex", host: "old.invalid", model: "old-model", protocol: "responses", apiKey: "unpublished-terminal-key" };
  const terminal = {
    id: "window-one", title: "My CLI", agentType: "codex", cwd: "D:/fixture-project", selectedChannelId: "old-channel",
    model: null, revision: 1, agentId: "window-agent", status: "running", nativeSessionId: "native-session",
    canOpen: true, canConfigure: false, channel: originalChannel, recordedChannel: originalChannel, recordedModel: "old-model",
    modelSource: "saved_channel", observation: { state: "running", privateProcess: "unpublished-process-detail" }, privateConfig: "unpublished-config",
    activity: { source: "claude_hook", phase: "working", event: "PostToolUse", updatedAt: "2026-09-12T12:00:00.000Z", tool: "Read",
      pendingMessageIds: ["message-one"], pendingInstructionIds: [{ taskId: "task-one", instructionId: "instruction-one", body: "unpublished-instruction" }],
      privatePrompt: "unpublished-prompt" },
  };
  const terminalService = {
    list: async (root, project) => ({ project, terminals: [terminal] }),
    create: async (root, input) => { calls.push(["create", input]); return { terminal, duplicate: false, action: "launched" }; },
    open: async (root, input) => { calls.push(["open", input]); return { terminal, duplicate: false, action: "focused" }; },
    configure: async (root, input) => {
      calls.push(["configure", input]);
      if (terminal.status === "running") throw Object.assign(new Error("unpublished-private-process-error"), { code: "terminal_running" });
      return { terminal: { ...terminal, selectedChannelId: input.channelId, model: input.model }, duplicate: false, action: "configured" };
    },
    connection: async (root, input) => {
      calls.push(["connection", input]);
      return { ...input, configs: { codexToml: "public-codex-config", claudeJson: "public-claude-config", privateKey: "unpublished-config-key" },
        context: "Join this project", instructions: ["Register through MCP. password=unpublished-connection-secret"], privateMailbox: "unpublished-mailbox" };
    },
  };
  const { root, project, url } = await panelFixture(t, { terminalService });
  terminal.project = project;
  const created = await createTask(root, { project, title: "Preserved task", goal: "Local fixture" });
  const statePath = path.join(root, project, "workflow-state.json");
  const before = await readFile(statePath);
  const snapshot = await (await fetch(url + "/api/terminals")).json();
  assert.equal(snapshot.terminals[0].channel.name, "Old channel");
  assert.equal(snapshot.terminals[0].recordedModel, "old-model");
  assert.equal(snapshot.terminals[0].canConfigure, false);
  assert.equal(snapshot.terminals[0].activity.phase, "working");
  assert.equal(snapshot.terminals[0].activity.pendingFeedbackCount, 2);
  assert.equal(snapshot.terminals[0].activity.pendingMessageIds, undefined);
  assert.equal(snapshot.terminals[0].activity.pendingInstructionIds, undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /unpublished-|apiKey|privateConfig/);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { agentType: "codex", channelId: "new-channel", cwd: "D:/fixture-project", requestId: "create-window" };
  const post = (payload, route = "/api/terminals", options = {}) => postInstruction(url, token, payload, { ...options, route });
  for (const [payload, route, options, expected] of [
    [input, "/api/terminals", { headers: { Origin: null } }, 403],
    [input, "/api/terminals", { headers: { "X-Bridge-Token": null } }, 403],
    [{ ...input, project: "other" }, "/api/terminals", {}, 400],
    [{ ...input, command: "unpublished-shell-command" }, "/api/terminals", {}, 400],
    [{ ...input, prompt: "Do work now" }, "/api/terminals", {}, 400],
    [{ ...input, agentType: "desktop" }, "/api/terminals", {}, 400],
    [{ expectedRevision: 1, requestId: "open-window", channelId: "new-channel" }, "/api/terminals/window-one/open", {}, 400],
    [{ expectedRevision: 1, requestId: "open-window", allowNewSession: "true" }, "/api/terminals/window-one/open", {}, 400],
    [{ expectedRevision: 1, requestId: "move-window", cwd: "D:/different-project" }, "/api/terminals/window-one/configure", {}, 400],
    [{ expectedRevision: 1, requestId: "bad-live-mode", applyToRunning: "true" }, "/api/terminals/window-one/configure", {}, 400],
  ]) assert.equal((await post(payload, route, options)).status, expected);
  assert.equal(calls.length, 0, "Rejected requests cannot invoke the native window service");
  const createResponse = await post(input, "/api/terminals?project=other");
  assert.equal(createResponse.status, 202);
  assert.equal((await createResponse.json()).action, "launched");
  assert.deepEqual(calls[0], ["create", { ...input, project }]);
  const opened = await post({ expectedRevision: 1, requestId: "show-window" }, "/api/terminals/window-one/open");
  assert.equal(opened.status, 202);
  assert.equal((await opened.json()).action, "focused");
  assert.deepEqual(calls[1], ["open", { expectedRevision: 1, requestId: "show-window", project, terminalId: "window-one" }]);
  const configureInput = { expectedRevision: 1, requestId: "change-channel", channelId: "new-channel", model: "next-model" };
  const running = await post(configureInput, "/api/terminals/window-one/configure");
  assert.equal(running.status, 409);
  assert.doesNotMatch(await running.text(), /unpublished-/);
  terminal.status = "exited";
  terminal.canConfigure = true;
  const configured = await post(configureInput, "/api/terminals/window-one/configure");
  assert.equal(configured.status, 202);
  const configuredBody = await configured.json();
  assert.equal(configuredBody.terminal.selectedChannelId, "new-channel");
  assert.equal(configuredBody.terminal.channel.name, "Old channel", "Next-launch settings cannot relabel the recorded run");
  assert.equal(configuredBody.terminal.recordedModel, "old-model");
  const explicitNew = await post({ expectedRevision: 1, requestId: "new-conversation", allowNewSession: true }, "/api/terminals/window-one/open");
  assert.equal(explicitNew.status, 202);
  assert.equal(calls.at(-1)[1].allowNewSession, true);
  const connection = await (await fetch(url + "/api/terminals/connection?agentType=desktop&project=other")).json();
  assert.equal(connection.project, project);
  assert.equal(connection.agentType, "desktop");
  assert.equal(connection.configs.codexToml, "public-codex-config");
  assert.equal(connection.instructions[0], "Register through MCP. password=[redacted]");
  assert.doesNotMatch(JSON.stringify(connection), /unpublished-|privateMailbox/);
  assert.equal((await fetch(url + "/api/terminals/connection?agentType=shell")).status, 400);
  assert.equal((await fetch(url + "/cli-controls.js")).status, 200);
  assert.equal((await fetch(url + "/icon-render.js")).status, 200);
  assert.equal((await fetch(url + "/terminal-status.js")).status, 200);
  assert.deepEqual(await readFile(statePath), before, "Window endpoints cannot modify unrelated tasks");
  assert.equal((await getTask(root, project, created.id)).revision, created.revision);
});

test("the live-channel HTTP action stays origin/token scoped and exposes no connection secrets", async (t) => {
  const calls = [];
  const terminal = { id: "live-claude", agentType: "claude", status: "running", canHotSwitch: true,
    channel: { id: "next", name: "Next", agentType: "claude", host: "next.invalid", apiKey: "private-live-key" },
    channelSwitch: { mode: "settings_reload", requestedAt: "2026-09-13T00:00:00Z", secret: "private-live-key" },
    nativeSessionId: "unchanged-session", revision: 2 };
  const service = { configure: async (root, input) => { calls.push(input); return { terminal, action: "channel_reload_requested" }; } };
  const { url, project } = await panelFixture(t, { terminalService: service });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { expectedRevision: 1, requestId: "live-switch", channelId: "next", applyToRunning: true };
  const route = "/api/terminals/live-claude/configure";
  for (const headers of [{ Origin: null }, { "X-Bridge-Token": null }]) {
    assert.equal((await postInstruction(url, token, input, { route, headers })).status, 403);
  }
  assert.equal(calls.length, 0);
  const response = await postInstruction(url, token, input, { route });
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.deepEqual(calls, [{ ...input, project, terminalId: terminal.id }]);
  assert.equal(result.action, "channel_reload_requested");
  assert.equal(result.terminal.canHotSwitch, true);
  assert.equal(result.terminal.nativeSessionId, terminal.nativeSessionId);
  assert.deepEqual(result.terminal.channelSwitch, { mode: "settings_reload", requestedAt: terminal.channelSwitch.requestedAt });
  assert.doesNotMatch(JSON.stringify(result), /private-live-key|apiKey|secret/);
});

test("Magpie channel errors expose reopening guidance without leaking private error details", async t => {
  let code = "magpie_restart_required";
  const { url } = await panelFixture(t, { terminalService: { configure: async () => {
    throw Object.assign(new Error("private-model-catalog http://private/connection?token=secret"), { code });
  } }, listChannels: async () => { throw new Error("private-config-path"); } });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  for (const candidate of ["magpie_restart_required", "magpie_unavailable", "magpie_route_unsupported"]) {
    code = candidate;
    const response = await postInstruction(url, token, { expectedRevision: 1, requestId: candidate, channelId: "magpie:fixture", applyToRunning: true },
      { route: "/api/terminals/magpie-window/configure" });
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.errorCode, candidate); assert.match(result.error, /reopen/i);
    assert.doesNotMatch(JSON.stringify(result), /private-|token=secret/);
  }
  const catalog = await fetch(url + "/api/cli-channels");
  assert.equal(catalog.status, 503);
  const result = await catalog.json();
  assert.match(result.error, /CC Switch.*Magpie/);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test("the automatic pickup option is a validated pass-through the panel never invents", async (t) => {
  const calls = [];
  const claude = { id: "inbox-window", project: "panel", agentType: "claude", status: "exited", revision: 3,
    autoReceive: true, canAutoReceive: true, canConfigure: true,
    channel: { id: "claude-a", name: "Saved Claude", agentType: "claude", host: "claude.invalid", apiKey: "private-window-key" } };
  const codex = { id: "manual-window", project: "panel", agentType: "codex", status: "exited", revision: 1,
    autoReceive: false, canAutoReceive: false, canConfigure: true };
  const terminalService = {
    list: async (root, project) => ({ project, terminals: [claude, codex] }),
    create: async (root, input) => {
      calls.push(["create", input]);
      if (input.autoReceive && input.agentType !== "claude") {
        throw Object.assign(new Error("unpublished-service-detail"), { code: "auto_receive_unsupported" });
      }
      return { terminal: claude, duplicate: false, action: "launched" };
    },
    configure: async (root, input) => { calls.push(["configure", input]); return { terminal: { ...claude, autoReceive: input.autoReceive ?? claude.autoReceive }, duplicate: false, action: "configured" }; },
  };
  const { url, project } = await panelFixture(t, { terminalService });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (payload, route) => postInstruction(url, token, payload, { route });

  const snapshot = await (await fetch(url + "/api/terminals")).json();
  assert.equal(snapshot.terminals[0].autoReceive, true, "a saved choice is visible to the panel");
  assert.equal(snapshot.terminals[0].canAutoReceive, true);
  assert.equal(snapshot.terminals[1].autoReceive, false);
  assert.equal(snapshot.terminals[1].canAutoReceive, false, "other clients stay manual in the panel too");
  assert.doesNotMatch(JSON.stringify(snapshot), /private-window-key|apiKey/);

  const create = { agentType: "claude", channelId: "claude-a", cwd: "D:/fixture-project", requestId: "create-inbox" };
  for (const payload of [{ ...create, autoReceive: "yes" }, { ...create, autoReceive: 1 }, { ...create, autoReceive: null }]) {
    assert.equal((await post(payload, "/api/terminals")).status, 400, "only a boolean opt-in reaches the service");
  }
  assert.equal((await post({ project, expectedRevision: 3, requestId: "bad-opt-in", autoReceive: "no" }, "/api/terminals/inbox-window/configure")).status, 400);
  assert.equal(calls.length, 0, "a rejected opt-in never invokes the native window service");

  assert.equal((await post({ ...create, autoReceive: true }, "/api/terminals")).status, 202);
  assert.equal(calls[0][1].autoReceive, true, "the chosen opt-in is passed through unchanged");
  assert.equal((await post({ ...create, requestId: "create-plain" }, "/api/terminals")).status, 202);
  assert.equal(calls[1][1].autoReceive, undefined, "the panel never invents an opt-in");

  const configured = await post({ project, expectedRevision: 3, requestId: "opt-out", autoReceive: false }, "/api/terminals/inbox-window/configure");
  assert.equal(configured.status, 202);
  assert.equal((await configured.json()).terminal.autoReceive, false);

  const unsupported = await post({ ...create, agentType: "codex", autoReceive: true, requestId: "create-codex-inbox" }, "/api/terminals");
  assert.equal(unsupported.status, 409);
  const body = await unsupported.json();
  assert.equal(body.errorCode, "auto_receive_unsupported");
  assert.equal(body.error, "This client has no native inbox yet. Pick up its work manually.");
  assert.doesNotMatch(JSON.stringify(body), /unpublished-/);
});

test("unified window controls keep their own project while tasks remain project scoped", async (t) => {
  const windows = [
    { id: "same-id", project: "panel", agentType: "claude", nativeSessionId: "panel-session", revision: 1 },
    { id: "same-id", project: "neighbor", agentType: "claude", nativeSessionId: "neighbor-session", revision: 1 },
    { id: "foreign-only", project: "neighbor", agentType: "claude", nativeSessionId: "other-session", revision: 1 },
  ];
  const calls = [];
  const selected = (input) => {
    const item = windows.find((window) => window.id === input.terminalId && window.project === input.project);
    if (!item) throw Object.assign(new Error("No window in this project"), { code: "terminal_not_found" });
    return item;
  };
  const terminalService = {
    list: async (root, project) => ({ terminals: windows.filter((item) => project == null || item.project === project) }),
    open: async (root, input) => { calls.push(input); return { terminal: selected(input), action: "focused" }; },
    configure: async (root, input) => { calls.push(input); const item = selected(input); item.selectedChannelId = input.channelId; return { terminal: item, action: "channel_reload_requested" }; },
  };
  const { root, project, url } = await panelFixture(t, { terminalService });
  windows[0].project = project;
  await createTask(root, { project, taskId: "preserved", title: "Current task", goal: "Retain current scope" });
  await createTask(root, { project: "neighbor", taskId: "preserved", title: "Other task", goal: "Retain neighbor scope" });
  const taskPaths = [project, "neighbor"].map((value) => path.join(root, value, "workflow-state.json"));
  const before = await Promise.all(taskPaths.map((file) => readFile(file)));
  const all = await (await fetch(url + "/api/terminals?scope=all")).json();
  assert.equal(all.scope, "all");
  assert.equal(all.terminals.length, 3);
  assert.deepEqual(all.terminals.filter((item) => item.id === "same-id").map((item) => item.project), [project, "neighbor"]);
  const scoped = await (await fetch(url + "/api/terminals?project=neighbor")).json();
  assert.deepEqual(scoped.terminals.map((item) => item.project), [project]);
  assert.equal((await fetch(url + "/api/terminals?scope=invalid")).status, 400);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { project: "neighbor", expectedRevision: 1, requestId: "neighbor-channel", channelId: "next-channel", applyToRunning: true };
  const route = "/api/terminals/same-id/configure";
  for (const badProject of ["../neighbor", "", null, 2]) {
    assert.equal((await postInstruction(url, token, { ...input, project: badProject }, { route })).status, 400);
  }
  assert.equal((await postInstruction(url, token, input, { route, headers: { Origin: null } })).status, 403);
  assert.equal(calls.length, 0);
  const response = await postInstruction(url, token, input, { route });
  assert.equal(response.status, 202);
  const switched = await response.json();
  assert.equal(switched.action, "channel_reload_requested");
  assert.equal(switched.terminal.project, "neighbor");
  assert.equal(switched.terminal.nativeSessionId, "neighbor-session");
  assert.equal(windows[0].selectedChannelId, undefined);
  assert.equal(windows[1].selectedChannelId, "next-channel");
  const opened = await postInstruction(url, token, { project: "neighbor", expectedRevision: 1, requestId: "neighbor-focus" }, { route: "/api/terminals/same-id/open" });
  assert.equal((await opened.json()).terminal.nativeSessionId, "neighbor-session");
  assert.equal(calls.at(-1).project, "neighbor");
  assert.equal((await postInstruction(url, token, { ...input, project: "missing" }, { route })).status, 404);
  const dispatch = { requestId: "wrong-task-project", title: "Keep scope", goal: "Do not dispatch across projects", cwd: root, terminalId: "foreign-only" };
  assert.equal((await postInstruction(url, token, dispatch, { route: "/api/tasks" })).status, 404);
  assert.deepEqual(await Promise.all(taskPaths.map((file) => readFile(file))), before);
});

test("terminal HTTP projections expose only known startup failures, with no private error or path", async t => {
  const candidates = ["executable_missing", "terminal_host_missing", "invalid_cli_configuration", "unsupported_approval_policy", "terminal_task_resume_changed", "private-error-path", { code: "executable_missing", path: "private-file-path" }, null];
  const terminals = candidates.map((startupFailure, index) => ({ id: `fixture-${index}`, project: "fixture", title: "Synthetic CLI",
    agentType: "codex", status: "error", observation: { state: "exited" }, startupFailure, lastError: "private-raw-error" }));
  terminals.push({ ...terminals[0], id: "fixture-running", observation: { state: "running" } });
  const failureOrigin = { turnId: "original-turn", at: "2026-12-07T10:20:36.000Z", timeSource: "native", historical: true, category: "misalignment_policy",
    channel: { id: "original", name: "Original" }, channelSource: "observed" };
  terminals[0].recovery = { state: "waiting_for_user", code: "codex_failure_requires_user", failureOrigin: { ...failureOrigin,
    raw: "private-raw-error", channel: { ...failureOrigin.channel, secret: "private-channel" } } };
  const { url } = await panelFixture(t, { terminalService: { list: async () => ({ terminals }) } });
  for (const route of ["/api/terminals", "/api/snapshot"]) {
    const response = await fetch(url + route);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.terminals.map(item => item.startupFailure), route === "/api/terminals"
      ? ["executable_missing", "terminal_host_missing", "invalid_cli_configuration", "unsupported_approval_policy", "terminal_task_resume_changed", null, null, null, null]
      : terminals.map(() => undefined), "the compact work snapshot keeps its existing narrower shape");
    if (route === "/api/terminals") assert.deepEqual(body.terminals[0].recovery.failureOrigin, failureOrigin);
    assert.doesNotMatch(JSON.stringify(body.terminals), /private-|lastError/);
  }
});

test("terminal HTTP reports changed resume bindings as a confirmed refusal", async t => {
  const { url } = await panelFixture(t, { terminalService: { open: async () => {
    throw Object.assign(new Error("private-task-path"), { code: "terminal_task_resume_changed" });
  } } });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const response = await postInstruction(url, token, { expectedRevision: 1, requestId: "task-resume-refused" },
    { route: "/api/terminals/resume-window/open" });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.errorCode, "terminal_task_resume_changed");
  assert.match(body.error, /Refresh before reopening/);
  assert.doesNotMatch(JSON.stringify(body), /private-task-path/);
});

test("shared conversation controls preserve project identity, protect writes and expose only name metadata", async (t) => {
  const calls = [];
  const terminal = { id: "session-window", project: "neighbor", agentId: "native-agent", agentType: "claude", title: "Readable title", titleSource: "custom", revision: 2,
    nativeSessionId: "native-session", canManageSession: true, session: { state: "shared", title: "Readable title", titleSource: "custom", version: "v1",
      file: "unpublished-private-path", body: "unpublished-private-content" } };
  const terminalService = { list: async () => ({ terminals: [terminal] }), session: async (root, input) => {
    calls.push(input);
    return { terminal: { ...terminal, session: { ...terminal.session, state: "archived" } }, action: "session_archived" };
  } };
  const { url } = await panelFixture(t, { terminalService });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const route = "/api/terminals/session-window/session";
  const input = { project: "neighbor", expectedRevision: 2, requestId: "archive-exact", action: "archive", expectedSessionVersion: "v1" };
  for (const headers of [{ Origin: null }, { "X-Bridge-Token": null }]) assert.equal((await postInstruction(url, token, input, { route, headers })).status, 403);
  for (const change of [{ action: "delete-everything" }, { file: "unpublished-private-path" }, { expectedSessionVersion: [] }]) {
    assert.equal((await postInstruction(url, token, { ...input, ...change }, { route })).status, 400);
  }
  assert.equal(calls.length, 0);
  const response = await postInstruction(url, token, input, { route });
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.action, "session_archived");
  assert.equal(body.terminal.session.state, "archived");
  assert.equal(body.terminal.titleSource, "custom");
  assert.equal(body.terminal.session.titleSource, "custom");
  assert.doesNotMatch(JSON.stringify(body), /unpublished-/);
  assert.deepEqual(calls, [{ ...input, terminalId: terminal.id }]);
  const snapshot = await (await fetch(url + "/api/snapshot")).json();
  assert.equal(snapshot.terminals[0].title, terminal.title);
  assert.equal(snapshot.terminals[0].titleSource, "custom");
  assert.equal(snapshot.terminals[0].nativeSessionId, terminal.nativeSessionId);
  assert.doesNotMatch(JSON.stringify(snapshot.terminals), /unpublished-|session.*body/);
});

test("work snapshot keeps exact run identities, pickup capability and work whose original window is gone", async t => {
  const windows = [
    { id: "current-window", project: "panel", agentId: "shared-executor", agentType: "codex", runId: "new-run",
      observation: { state: "running" }, autoReceive: false, canAutoReceive: true, homeDirectory: "private-home" },
    { id: "manual-window", project: "panel", agentId: "manual-executor", agentType: "claude", runId: null,
      observation: { state: "exited" }, autoReceive: true, canAutoReceive: false },
  ];
  const { root, project, url } = await panelFixture(t, { terminalService: { list: async () => ({ terminals: windows }) } });
  for (const taskId of ["current-work", "older-work", "orphan-work"])
    await createTask(root, { project, taskId, title: taskId, goal: "Keep work reachable", kind: "research" });
  const statePath = path.join(root, project, "workflow-state.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const expectedRuns = {
    "current-work": { terminalId: "current-window", runId: "new-run" },
    "older-work": { terminalId: "current-window", runId: "old-run" },
    "orphan-work": { terminalId: "removed-window", runId: "removed-run" },
  };
  for (const task of state.tasks) {
    task.status = "in_progress";
    task.assignedAgentId = "shared-executor";
    task.replyToAgentId = "nonstandard-desktop-agent";
    task.run = { ...expectedRuns[task.id], beforeSnapshot: "private-snapshot", privateResumePath: "private-file" };
  }
  await atomicWrite(statePath, JSON.stringify(state));
  const before = await readFile(statePath);
  const snapshot = await (await fetch(url + "/api/snapshot")).json();
  assert.deepEqual(snapshot.tasks.map(task => task.id).sort(), Object.keys(expectedRuns).sort());
  for (const [id, run] of Object.entries(expectedRuns)) {
    const task = snapshot.tasks.find(item => item.id === id);
    assert.deepEqual(task.run, { ...run, startedAt: null, workerPid: null });
    assert.equal(task.replyToAgentId, "nonstandard-desktop-agent");
    const detailResponse = await fetch(url + "/api/task?id=" + id);
    assert.equal(detailResponse.status, 200);
    const detail = await detailResponse.json();
    assert.deepEqual(detail.run, { ...run, startedAt: null, workerPid: null });
  }
  const current = snapshot.terminals.find(item => item.id === "current-window");
  assert.equal(current.runId, "new-run");
  assert.notEqual(snapshot.tasks.find(item => item.id === "older-work").run.runId, current.runId);
  assert.equal(current.agentType, "codex");
  assert.equal(current.autoReceive, false);
  assert.equal(current.canAutoReceive, true);
  assert.equal(snapshot.terminals.find(item => item.id === "manual-window").canAutoReceive, false);
  assert.equal(snapshot.terminals.some(item => item.id === "removed-window"), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-home|private-snapshot|private-file/);
  assert.deepEqual(await readFile(statePath), before, "association reads do not rewrite tasks or their former execution");
});

test("read-only dashboards reject channel and native-window writes before invoking services", async (t) => {
  let calls = 0;
  const terminalService = {
    list: async () => ({ terminals: [] }),
    create: async () => { calls++; throw new Error("must not launch"); },
    open: async () => { calls++; throw new Error("must not focus"); },
    configure: async () => { calls++; throw new Error("must not configure"); },
  };
  const { url } = await panelFixture(t, { readOnly: true, listChannels: async () => [], terminalService,
    pickDirectory: async () => { calls++; throw new Error("must not open folder dialog"); },
  });
  assert.equal((await (await fetch(url + "/api/cli-channels")).json()).readOnly, true);
  assert.equal((await (await fetch(url + "/api/terminals")).json()).readOnly, true);
  for (const route of ["/api/cli-channels", "/api/terminals", "/api/terminals/window-one/open", "/api/terminals/window-one/configure", "/api/terminals/window-one/session", "/api/directories/pick"])
    assert.equal((await postInstruction(url, "a".repeat(64), {}, { route })).status, 403);
  assert.equal(calls, 0);
});

test("folder dialogs require local control authorization and never mutate workflow state", async (t) => {
  const calls = [];
  let result;
  const { root, project, url } = await panelFixture(t, { pickDirectory: async (input) => {
    calls.push(input);
    if (result instanceof Error) throw result;
    return result;
  } });
  await createTask(root, { project, title: "Preserved task", goal: "Folder selection must not start work" });
  const statePath = path.join(root, project, "workflow-state.json");
  const before = await readFile(statePath);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { initialPath: root, language: "zh" };
  const post = (payload = input, options = {}) => postInstruction(url, token, payload, { ...options, route: "/api/directories/pick" });
  for (const [payload, options, expected] of [
    [input, { headers: { Origin: null } }, 403],
    [input, { headers: { Origin: "https://outside.invalid" } }, 403],
    [input, { headers: { "X-Bridge-Token": null } }, 403],
    [input, { headers: { "X-Bridge-Token": "f".repeat(64) } }, 403],
    [input, { headers: { "Sec-Fetch-Site": "cross-site" } }, 403],
    [input, { headers: { "Content-Type": "text/plain" } }, 415],
    [{ ...input, command: "unpublished-shell-command" }, {}, 400],
    [{ ...input, initialPath: 3 }, {}, 400],
    [{ ...input, initialPath: "x".repeat(501) }, {}, 400],
    [{ ...input, initialPath: "bad\u0000path" }, {}, 400],
    [{ ...input, language: "untrusted-title" }, {}, 400],
    [input, { rawBody: "{" }, 400],
  ]) {
    const response = await post(payload, options);
    assert.equal(response.status, expected);
    await response.text();
  }
  const get = await fetch(url + "/api/directories/pick");
  assert.equal(get.status, 404);
  await get.text();
  assert.equal(calls.length, 0, "Rejected or GET requests cannot open a native dialog");
  result = { cancelled: false, path: root, privateOutput: "unpublished-native-output" };
  const selected = await post();
  assert.equal(selected.status, 200);
  assert.deepEqual(await selected.json(), { cancelled: false, path: root });
  assert.equal(calls[0].initialPath, root);
  assert.equal(calls[0].language, "zh");
  assert.ok(calls[0].signal instanceof AbortSignal);
  result = { cancelled: true, path: null };
  assert.deepEqual(await (await post()).json(), result);
  for (const [code, status] of [["directory_picker_busy", 409], ["directory_picker_timeout", 503], ["directory_picker_unavailable", 503], ["UNKNOWN", 503]]) {
    result = Object.assign(new Error("unpublished-native-error"), { code });
    const response = await post();
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /unpublished-/);
  }
  assert.deepEqual(await readFile(statePath), before);
});

test("disconnecting a folder request aborts only that picker", { timeout: 5000 }, async (t) => {
  let markStarted;
  let markAborted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const aborted = new Promise((resolve) => { markAborted = resolve; });
  const { url } = await panelFixture(t, { pickDirectory: ({ signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { markAborted(); resolve({ cancelled: true, path: null }); }, { once: true });
    markStarted();
  }) });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const pending = request(url + "/api/directories/pick", {
    method: "POST", headers: { Origin: url, "X-Bridge-Token": token, "Content-Type": "application/json" },
  });
  pending.on("error", () => {});
  pending.end("{}");
  await started;
  pending.destroy();
  await aborted;
});

test("task panel creates a CLI-targeted task or workflow with idempotent request IDs", async (t) => {
  const terminals = [
    { id: "implementation-window", agentId: "implementation-agent", agentType: "codex" },
    { id: "review-window", agentId: "review-agent", agentType: "claude" },
    { id: "unconnected-window", agentId: null, agentType: "codex" },
    { id: "exited-window", agentId: "exited-agent", agentType: "codex", observation: { state: "exited" } },
    { id: "unknown-window", agentId: "unknown-agent", agentType: "claude", observation: { state: "unknown" } },
  ];
  const terminalService = { list: async () => ({ project: "panel", terminals }) };
  const { root, project, url } = await panelFixture(t, { terminalService });
  await registerAgent(root, { project, agentId: "implementation-agent", agentType: "codex", runtime: "external" });
  await registerAgent(root, { project, agentId: "review-agent", agentType: "claude", runtime: "external" });
  terminals.push({ id: "stale-agent-window", agentId: "stale-agent", agentType: "codex", observation: { state: "running" } });
  await registerAgent(root, { project, agentId: "stale-agent", agentType: "codex", runtime: "external" });
  const staleStatePath = path.join(root, project, "workflow-state.json");
  const staleState = JSON.parse(await readFile(staleStatePath, "utf8"));
  staleState.agents.find((agent) => agent.agentId === "stale-agent").lastSeenAt = "2020-01-01T00:00:00.000Z";
  await atomicWrite(staleStatePath, JSON.stringify(staleState, null, 2) + "\n");
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (input, options = {}) => postInstruction(url, token, input, { ...options, route: "/api/tasks" });
  const input = {
    requestId: "panel-task-one", title: "Panel task", goal: "Inspect the bridge panel", cwd: root,
    terminalId: "implementation-window",
  };
  const createdResponse = await post(input);
  assert.equal(createdResponse.status, 202);
  const created = await createdResponse.json();
  assert.equal(created.duplicate, false);
  assert.equal(created.review, null);
  assert.equal(created.task.title, input.title);
  assert.equal(created.task.goal, input.goal);
  assert.equal(created.task.cwd, root);
  assert.equal(created.task.targetAgentId, "implementation-agent");
  assert.equal(created.task.kind, "implementation");
  assert.equal(created.workflowId, created.task.workflowId);
  const initialMessages = await readMessages(root, { project, toAgentId: "implementation-agent", taskId: created.task.id });
  assert.equal(initialMessages.length, 1);
  assert.equal(initialMessages[0].event, "task_ready");

  const repeated = await post(input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).duplicate, true);
  assert.equal((await readMessages(root, { project, toAgentId: "implementation-agent", taskId: created.task.id })).length, 1);

  terminals[0].observation = { state: "exited" };
  const duplicateAfterExit = await post(input);
  assert.equal(duplicateAfterExit.status, 200);
  assert.equal((await duplicateAfterExit.json()).duplicate, true, "Idempotent retry remains confirmable after the window exits");
  const staleAgentResponse = await post({ ...input, requestId: "stale-agent-window-request", terminalId: "stale-agent-window" });
  assert.equal(staleAgentResponse.status, 409);
  assert.equal((await staleAgentResponse.json()).errorCode, "terminal_agent_unavailable");
  terminals[0].observation = undefined;
  const conflict = await post({ ...input, goal: "A different goal" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).errorCode, "task_request_conflict");

  const workflowInput = {
    requestId: "panel-workflow-one", title: "Panel workflow", goal: "Implement and inspect", cwd: root,
    terminalId: "implementation-window", reviewerTerminalId: "review-window", reviewGoal: "Review the implementation",
  };
  const workflowResponse = await post(workflowInput);
  assert.equal(workflowResponse.status, 202);
  const workflow = await workflowResponse.json();
  assert.equal(workflow.duplicate, false);
  assert.equal(workflow.task.targetAgentId, "implementation-agent");
  assert.equal(workflow.review.targetAgentId, "review-agent");
  assert.equal(workflow.review.status, "waiting_on_implementation");
  assert.equal(workflow.task.workflowId, workflow.workflowId);
  const workflowMessages = await readMessages(root, { project, toAgentId: "implementation-agent", taskId: workflow.task.id });
  assert.equal(workflowMessages.length, 1);
  assert.equal(workflowMessages[0].event, "task_ready");
  assert.equal((await post(workflowInput)).status, 200);
  assert.equal((await readMessages(root, { project, toAgentId: "implementation-agent", taskId: workflow.task.id })).length, 1);
  const workflowConflict = await post({ ...workflowInput, reviewGoal: "A different review focus" });
  assert.equal(workflowConflict.status, 409);
  assert.equal((await workflowConflict.json()).errorCode, "task_request_conflict");

  const missingWindow = await post({ ...input, requestId: "missing-window", terminalId: "missing" });
  assert.equal(missingWindow.status, 404);
  assert.equal((await missingWindow.json()).errorCode, "terminal_not_found");
  const disconnected = await post({ ...input, requestId: "disconnected-window", terminalId: "unconnected-window" });
  assert.equal(disconnected.status, 409);
  assert.equal((await disconnected.json()).errorCode, "terminal_agent_unavailable");
  for (const terminalId of ["exited-window", "unknown-window"]) {
    const unavailable = await post({ ...input, requestId: `${terminalId}-request`, terminalId });
    assert.equal(unavailable.status, 409);
    assert.equal((await unavailable.json()).errorCode, "terminal_not_ready");
  }
  const sameWindow = await post({ ...workflowInput, requestId: "same-window", reviewerTerminalId: "implementation-window" });
  assert.equal(sameWindow.status, 400);
  assert.equal((await sameWindow.json()).errorCode, "terminal_selection_conflict");
  const invalid = await post({ ...input, requestId: "invalid-directory", cwd: path.join(root, "missing") });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).errorCode, "invalid_workspace");
  assert.equal((await post(input, { headers: { "X-Bridge-Token": null } })).status, 403);
});

test("panel request receipts survive workspace preparation, reassignment and missing windows", async (t) => {
  for (const withReview of [false, true]) await t.test(withReview ? "implementation and review" : "single task", async (t) => {
    const terminals = [
      { id: "original-window", agentId: "original", agentType: "codex", observation: { state: "running" } },
      { id: "review-window", agentId: "reviewer", agentType: "claude", observation: { state: "running" } },
    ];
    const { root, project, url } = await panelFixture(t, { terminalService: { list: async () => ({ terminals }) } });
    await registerAgent(root, { project, agentId: "original", agentType: "codex", runtime: "external" });
    await registerAgent(root, { project, agentId: "reviewer", agentType: "claude", runtime: "external" });
    const successor = await registerAgent(root, { project, agentId: "successor", agentType: "codex", runtime: "external" });
    const source = path.join(root, "source");
    const sourceChild = path.join(source, "nested");
    await mkdir(sourceChild, { recursive: true });
    assert.equal(spawnSync("git", ["init", "--quiet", source], { windowsHide: true }).status, 0);
    assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline"], { windowsHide: true }).status, 0);
    const token = (await (await fetch(url + "/api/session")).json()).controlToken;
    const post = (input) => postInstruction(url, token, input, { route: "/api/tasks" });
    const input = {
      requestId: "stable-panel-request", title: "Keep the original request", goal: "Work from this source subdirectory",
      cwd: sourceChild, terminalId: "original-window",
      ...(withReview ? { reviewerTerminalId: "review-window" } : {}),
    };
    const responses = await Promise.all([post(input), post(input)]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 202]);
    const outcomes = await Promise.all(responses.map((response) => response.json()));
    const created = outcomes.find((outcome) => !outcome.duplicate);
    assert.equal(outcomes[0].task.id, outcomes[1].task.id);
    assert.equal(created.task.panelRequestFingerprint, undefined, "Internal confirmation evidence is not a panel field");
    const prepared = await prepareTaskWorkspace(root, { project, taskId: created.task.id });
    assert.notEqual(path.resolve(prepared.cwd), path.resolve(input.cwd));
    assert.notEqual(path.resolve(prepared.sourceCwd), path.resolve(input.cwd));
    assert.match(prepared.panelRequestFingerprint, /^[a-f0-9]{64}$/);
    const queued = await queueTaskContinuation(root, {
      project, taskId: prepared.id, expectedRevision: prepared.revision, requestId: "move-to-successor",
      targetAgentId: successor.agentId, expectedAgentRevision: successor.revision,
    });
    assert.equal(queued.task.targetAgentId, successor.agentId);
    terminals.length = 0;
    await rm(sourceChild, { recursive: true, force: true });
    const statePath = path.join(root, project, "workflow-state.json");
    const before = await readFile(statePath);
    const repeated = await post(input);
    assert.equal(repeated.status, 200);
    const confirmed = await repeated.json();
    assert.equal(confirmed.duplicate, true);
    assert.equal(confirmed.task.id, created.task.id);
    assert.equal(confirmed.task.targetAgentId, successor.agentId, "Confirmation cannot move the task back to its old executor");
    assert.equal(confirmed.task.revision, queued.task.revision);
    assert.equal(confirmed.review?.id, created.review?.id);
    for (const changed of [
      { goal: "Different work" },
      { terminalId: "different-window" },
      withReview ? { reviewGoal: "Different review" } : { reviewerTerminalId: "review-window" },
    ]) {
      const conflict = await post({ ...input, ...changed });
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).errorCode, "task_request_conflict");
    }
    assert.deepEqual(await readFile(statePath), before, "Confirmations and conflicts leave the entire workflow untouched");
    const state = JSON.parse(before);
    assert.equal(state.tasks.length, withReview ? 2 : 1);
    const notices = state.messages.filter(message => message.event === "task_ready");
    assert.deepEqual(notices.map(message => message.toAgentId), ["original", "successor"]);
    assert.equal(notices[1].taskRevision, queued.task.revision);
  });
});

test("older panel requests stay unconfirmed when mutable fields no longer prove their identity", async (t) => {
  const terminals = [{ id: "legacy-window", agentId: "original", agentType: "codex", observation: { state: "running" } }];
  const { root, project, url } = await panelFixture(t, { terminalService: { list: async () => ({ terminals }) } });
  await registerAgent(root, { project, agentId: "original", agentType: "codex", runtime: "external" });
  const successor = await registerAgent(root, { project, agentId: "successor", agentType: "codex", runtime: "external" });
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (input) => postInstruction(url, token, input, { route: "/api/tasks" });
  const input = { requestId: "old-panel-request", title: "Older request", goal: "Preserve existing work", cwd: root, terminalId: "legacy-window" };
  const created = await (await post(input)).json();
  const statePath = path.join(root, project, "workflow-state.json");
  const legacy = JSON.parse(await readFile(statePath, "utf8"));
  delete legacy.tasks.find((task) => task.id === created.task.id).panelRequestFingerprint;
  await atomicWrite(statePath, JSON.stringify(legacy, null, 2) + "\n");
  assert.equal((await post(input)).status, 200, "Unchanged legacy requests remain confirmable");
  await queueTaskContinuation(root, {
    project, taskId: created.task.id, expectedRevision: created.task.revision, requestId: "legacy-move",
    targetAgentId: successor.agentId, expectedAgentRevision: successor.revision,
  });
  const before = await readFile(statePath);
  terminals.push({ id: "successor-window", agentId: successor.agentId, agentType: "codex", observation: { state: "running" } });
  for (const retry of [input, { ...input, terminalId: "successor-window" }]) {
    const repeated = await post(retry);
    assert.equal(repeated.status, 409);
    assert.equal((await repeated.json()).errorCode, "task_confirmation_unavailable");
  }
  assert.deepEqual(await readFile(statePath), before);
});

test("one panel request ID cannot create both a single task and a review workflow", async (t) => {
  for (const delayedReview of [false, true]) await t.test(delayedReview ? "single task wins" : "review workflow wins", async (t) => {
    const terminals = [
      { id: "implementation-window", agentId: "implementation", agentType: "codex", observation: { state: "running" } },
      { id: "review-window", agentId: "reviewer", agentType: "claude", observation: { state: "running" } },
    ];
    let unblock;
    let observedFirst;
    const gate = new Promise((resolve) => { unblock = resolve; });
    const entered = new Promise((resolve) => { observedFirst = resolve; });
    let listing = 0;
    const terminalService = { list: async () => {
      if (++listing === 1) { observedFirst(); await gate; }
      return { terminals };
    } };
    const { root, project, url } = await panelFixture(t, { terminalService });
    await registerAgent(root, { project, agentId: "implementation", agentType: "codex", runtime: "external" });
    await registerAgent(root, { project, agentId: "reviewer", agentType: "claude", runtime: "external" });
    const token = (await (await fetch(url + "/api/session")).json()).controlToken;
    const input = { requestId: "mixed-request", title: "One operation", goal: "Create exactly one work item", cwd: root, terminalId: "implementation-window" };
    const body = (review) => ({ ...input, ...(review ? { reviewerTerminalId: "review-window" } : {}) });
    const post = (review) => postInstruction(url, token, body(review), { route: "/api/tasks" });
    const delayed = post(delayedReview);
    await entered;
    try {
      const winner = await post(!delayedReview);
      assert.equal(winner.status, 202);
      await winner.json();
    } finally { unblock(); }
    const refused = await delayed;
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).errorCode, "task_request_conflict");
    const state = JSON.parse(await readFile(path.join(root, project, "workflow-state.json"), "utf8"));
    assert.equal(state.tasks.length, delayedReview ? 1 : 2);
    assert.equal(state.messages.filter((message) => message.event === "task_ready").length, 1);
  });
});

test("auto-handoff HTTP mutations require local authorization, validate and save only safe settings", async t => {
  const { createTerminal, configureTerminal } = await import("../src/terminals.mjs");
  const deps = { listChannels: async () => [{ id: "test", agentType: "codex", name: "Test", protocol: "responses" }],
    registerAgent: async () => {}, isAlive: () => false };
  const terminalService = { create: (root, value) => createTerminal(root, value, { ...deps, installationRoot: root }),
    configure: (root, value) => configureTerminal(root, value, deps) };
  const { root, project, url } = await panelFixture(t, { terminalService });
  const readOnly = await panelFixture(t, { terminalService, readOnly: true });
  const { controlToken } = await (await fetch(url + "/api/session")).json();
  const create = { agentType: "codex", channelId: "test", cwd: root, requestId: "create", recover: false, autoReceive: false,
    deferOpen: true, handoffSettings: { enabled: true, maxTurns: null } };
  const made = await postInstruction(url, controlToken, create, { route: "/api/terminals" });
  assert.equal(made.status, 202);
  const { terminal } = await made.json();
  assert.deepEqual(terminal.handoffSettings, { enabled: true, maxTurns: null, onLimitError: true });
  assert.equal(terminal.handoffOwner, "cli-link");
  const route = "/api/terminals/" + terminal.id;
  const input = { project, expectedRevision: terminal.revision, requestId: "save", handoffSettings: { enabled: true, maxTurns: 111, onLimitError: false } };
  assert.equal((await postInstruction(readOnly.url, controlToken, input, { route })).status, 403);
  assert.equal((await postInstruction(url, null, input, { route })).status, 403);
  for (const handoffSettings of [false, { enabled: true, maxTurns: -1 }, { enabled: true, extra: 1 }]) {
    const invalid = await postInstruction(url, controlToken, { ...input, handoffSettings }, { route });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).errorCode, "invalid_request");
  }
  const saved = await postInstruction(url, controlToken, input, { route });
  assert.equal(saved.status, 202);
  assert.deepEqual((await saved.json()).terminal.handoffSettings, input.handoffSettings);
  assert.equal((await postInstruction(url, controlToken, input, { route: route + "/configure" })).status, 200);
  assert.equal((await postInstruction(url, controlToken, { ...input, requestId: "stale" }, { route })).status, 409);
});
