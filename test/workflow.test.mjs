import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink } from "node:fs/promises";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";

import {
  acknowledgeMessage,
  addTaskInstruction,
  claimTask,
  createTask,
  createWorkflow,
  getTask,
  getTaskContinuationOptions,
  getTaskHandoff,
  getNextWork,
  listTaskPage,
  waitForMessage,
  listTasks,
  readMessages,
  receiveTaskInstructions,
  recommendAgent,
  registerAgent,
  sendMessage,
  setAgentStatus,
  updateTask,
  unconfirmedResultFields,
  prepareTaskWorkspace,
  queueDesktopTask,
  queueTaskContinuation,
  recordTaskRun,
  recordTaskProgress,
  recoverInterruptedTasks,
  withProjectLock,
} from "../src/workflow.mjs";

test("a missing task is distinct from a stored task with a foreign project identity", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-task-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(getTask(root, "demo", "missing"), /Task missing does not exist/);
  const task = await createTask(root, { project: "demo", taskId: "foreign", title: "Fixture", goal: "Fixture" });
  await withProjectLock(root, "demo", state => { state.tasks.find(item => item.id === task.id).project = "another-project"; });
  await assert.rejects(getTask(root, "demo", task.id), /Task identity does not match its path/);
});

test("implementation completion activates a dependent review and records a packet", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-workflow-"));
  try {
    await registerAgent(root, {
      project: "demo",
      agentId: "codex-main",
      agentType: "codex",
      displayName: "Codex",
      capabilities: ["implement"],
    });
    await registerAgent(root, {
      project: "demo",
      agentId: "claude-review",
      agentType: "claude",
      displayName: "Claude",
      capabilities: ["review"],
    });
    const workflow = await createWorkflow(root, {
      project: "demo",
      title: "Bridge workflow",
      goal: "Implement a bounded change and leave evidence for review.",
      cwd: "D:/workspace/demo",
    });
    const claimed = await claimTask(root, {
      project: "demo",
      taskId: workflow.implementation.id,
      agentId: "codex-main",
      expectedRevision: 1,
    });
    const completed = await updateTask(root, {
      project: "demo",
      taskId: claimed.id,
      expectedRevision: claimed.revision,
      status: "completed",
      agentId: "codex-main",
      sender: "codex",
      summary: "Implementation finished with a narrow diff.",
      verification: "node --check and focused tests passed.",
    });
    assert.equal(completed.task.status, "completed");
    assert.equal(completed.packet.kind, "implementation_result");
    assert.equal(completed.activatedReview.status, "pending");
    assert.equal(completed.activatedReview.implementationPacketId, completed.packet.id);

    const review = await claimTask(root, {
      project: "demo",
      taskId: workflow.review.id,
      agentId: "claude-review",
      expectedRevision: completed.activatedReview.revision,
    });
    assert.equal(review.status, "in_progress");
    const tasks = await listTasks(root, "demo");
    assert.deepEqual(tasks.map(({ kind, status }) => ({ kind, status })), [
      { kind: "implementation", status: "completed" },
      { kind: "review", status: "in_progress" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dependent reviews reject premature activation and resume only their current implementation result", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-review-activation-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex" });
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude" });
    const workflow = await createWorkflow(root, { project: "demo", title: "Review activation", goal: "Review only the completed implementation result" });
    const statePath = path.join(root, "demo", "workflow-state.json");
    const before = await readFile(statePath);
    await assert.rejects(updateTask(root, {
      project: "demo", taskId: workflow.review.id, expectedRevision: workflow.review.revision, status: "pending",
    }), /Review is not current for the latest implementation result/);
    assert.deepEqual(await readFile(statePath), before);
    assert.deepEqual(await getTask(root, "demo", workflow.review.id), workflow.review);

    const implementation = await claimTask(root, {
      project: "demo", taskId: workflow.implementation.id, expectedRevision: workflow.implementation.revision, agentId: "codex",
    });
    const completed = await updateTask(root, {
      project: "demo", taskId: implementation.id, expectedRevision: implementation.revision, status: "completed", summary: "Implementation ready",
    });
    assert.equal(completed.activatedReview.status, "pending");
    assert.equal(completed.activatedReview.implementationPacketId, completed.packet.id);
    const blocked = await updateTask(root, {
      project: "demo", taskId: workflow.review.id, expectedRevision: completed.activatedReview.revision, status: "blocked",
    });
    const resumed = await updateTask(root, {
      project: "demo", taskId: workflow.review.id, expectedRevision: blocked.task.revision, status: "pending",
    });
    const review = await claimTask(root, {
      project: "demo", taskId: workflow.review.id, expectedRevision: resumed.task.revision, agentId: "claude",
    });
    const approved = await updateTask(root, {
      project: "demo", taskId: review.id, expectedRevision: review.revision,
      status: "completed", reviewDecision: "approved", summary: "Current implementation approved",
    });
    assert.equal(approved.task.status, "completed");
    assert.equal(approved.task.attempts, 1);
    assert.equal(approved.packet.parentId, completed.packet.id);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("health-aware assignment prefers a healthy reviewer and degrades without losing work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-routing-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", displayName: "Claude" });
    const recommendation = await recommendAgent(root, { project: "demo", role: "reviewer", excludeAgentType: "codex" });
    assert.equal(recommendation.selected.agentId, "claude");
    await setAgentStatus(root, { project: "demo", agentId: "claude", status: "unavailable", quality: "degraded", note: "channel down" });
    const next = await getNextWork(root, { project: "demo" });
    assert.equal(next.recommendations.reviewer.selected.agentId, "codex");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("targeted messages are durable, unread until acknowledged, and cursor-readable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-messages-"));
  try {
    const sent = await sendMessage(root, {
      project: "demo",
      fromAgentId: "codex",
      toAgentId: "claude",
      kind: "handoff",
      body: "Review the completed implementation packet.",
    });
    let messages = await readMessages(root, { project: "demo", toAgentId: "claude" });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].status, "unread");
    await assert.rejects(acknowledgeMessage(root, { project: "demo", messageId: sent.id, agentId: "other" }), /addressed agent/);
    await acknowledgeMessage(root, { project: "demo", messageId: sent.id, agentId: "claude" });
    messages = await readMessages(root, { project: "demo", toAgentId: "claude" });
    assert.equal(messages.length, 0);
    const all = await readMessages(root, { project: "demo", toAgentId: "claude", includeAcked: true, afterCreatedAt: "1970-01-01T00:00:00.000Z" });
    assert.equal(all[0].ackedBy, "claude");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("external ready notices are bounded and coordinator workers use their own queue", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-task-ready-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "native", agentType: "codex", runtime: "external" });
    await registerAgent(root, { project: "demo", agentId: "worker", agentType: "codex", runtime: "cli" });
    const nativeTask = await createTask(root, { project: "demo", taskId: "native-task", title: "Native handoff", goal: "Keep this goal private to the task", targetAgentId: "native" });
    const nativeMessages = await readMessages(root, { project: "demo", toAgentId: "native" });
    assert.equal(nativeMessages.length, 1);
    assert.equal(nativeMessages[0].event, "task_ready");
    assert.equal(nativeMessages[0].kind, "status");
    assert.equal(nativeMessages[0].taskId, nativeTask.id);
    assert.match(nativeMessages[0].body, /cli_link_get_task/);
    assert.doesNotMatch(nativeMessages[0].body, /Keep this goal private|cli_link_get_handoff/);
    await createTask(root, { project: "demo", taskId: "worker-task", title: "Worker queue", goal: "No mailbox copy", targetAgentId: "worker" });
    assert.equal((await readMessages(root, { project: "demo", toAgentId: "worker" })).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Desktop ready notices request another handoff read only for prior execution", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-desktop-ready-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "demo";
  for (const agentId of ["receiver", "controller"]) await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  for (const previous of [false, true]) {
    // The new-chat entry reserves an initially untargeted task before the new
    // Desktop connects. Its ready notice is enqueued after that connection.
    const draft = await createTask(root, { project, title: "Work", goal: "Read the saved scope.", replyToAgentId: "controller", maxAttempts: 2 });
    const { task } = await updateTask(root, { project, taskId: draft.id, expectedRevision: draft.revision, targetAgentId: "receiver" });
    if (previous) {
      const saved = path.join(root, project, "workflow-state.json");
      const state = JSON.parse(await readFile(saved));
      state.tasks.find(row => row.id === task.id).attempts = 1;
      await writeFile(saved, JSON.stringify(state));
    }
    const notice = await queueDesktopTask(root, { project, taskId: task.id, agentId: "receiver", expectedRevision: task.revision });
    assert.match(notice.body, /Read cli_link_get_task/);
    assert.equal(notice.body.includes("cli_link_get_handoff"), previous);
    assert.match(notice.body, /claim its current revision/);
  }
});

test("repeated acknowledgement preserves the first receipt and the workflow revision", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-ack-repeat-"));
  const project = "demo", agentId = "worker", targetSessionId = "abcdabcd-1111-2222-3333-222233334444";
  const file = path.join(root, project, "workflow-state.json");
  try {
    const sent = await sendMessage(root, { project, fromAgentId: "desktop", toAgentId: agentId, targetSessionId, body: "Directed" });
    const input = { project, agentId, messageId: sent.id, targetSessionId };
    const first = await acknowledgeMessage(root, input);
    const saved = await readFile(file);
    await assert.rejects(acknowledgeMessage(root, { ...input, agentId: "other" }), /addressed agent/);
    await assert.rejects(acknowledgeMessage(root, { ...input, targetSessionId: null }), /addressed native session/);
    assert.deepEqual(await acknowledgeMessage(root, input), first);
    assert.deepEqual(await readFile(file), saved);
    const broadcast = await sendMessage(root, { project, fromAgentId: "desktop", body: "Shared" });
    await acknowledgeMessage(root, { project, agentId, messageId: broadcast.id });
    const latest = await acknowledgeMessage(root, { project, agentId: "peer", messageId: broadcast.id });
    const both = await readFile(file);
    assert.deepEqual(latest.ackedByAgents, [agentId, "peer"]);
    assert.deepEqual(await acknowledgeMessage(root, { project, agentId, messageId: broadcast.id }), latest);
    assert.deepEqual(await readFile(file), both);
    assert.equal((await readMessages(root, { project, toAgentId: "third" })).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("one task commit records its worker inputs without consuming other messages", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-worker-acks-"));
  const project = "demo", agentId = "worker", taskId = "task";
  const file = path.join(root, project, "workflow-state.json");
  try {
    await registerAgent(root, { project, agentId, agentType: "codex", runtime: "cli" });
    const task = await createTask(root, { project, taskId, title: "Work", goal: "Return once" });
    const claimed = await claimTask(root, { project, agentId, taskId: task.id, expectedRevision: task.revision, runnerPid: process.pid });
    const send = extra => sendMessage(root, { project, taskId: task.id, fromAgentId: "desktop", toAgentId: agentId, body: "Input", ...extra });
    const first = await send({}), second = await send({}), late = await send({});
    const peer = await send({ toAgentId: "peer" }), unrelated = await send({ taskId: "other" });
    const session = await send({ targetSessionId: "abcdabcd-1111-2222-3333-222233334444" });
    const options = { workerMessageIds: [first.id, second.id, peer.id, unrelated.id, session.id] };
    const input = { project, taskId: task.id, agentId, expectedRevision: claimed.revision, status: "completed", summary: "Done" };
    const before = await readFile(file, "utf8");
    await assert.rejects(updateTask(root, input, options), /current task runner/);
    assert.equal(await readFile(file, "utf8"), before);
    await updateTask(root, { ...input, leaseRunnerPid: process.pid, finishedRunnerPid: process.pid }, options);
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.equal(saved.revision, JSON.parse(before).revision + 1);
    assert.equal(saved.tasks.find(item => item.id === task.id).attempts, 1);
    assert.equal(saved.packets.length, 1);
    assert.deepEqual(saved.messages.filter(message => message.ackedBy === agentId).map(message => message.id), [first.id, second.id]);
    for (const message of [late, peer, unrelated, session]) assert.deepEqual(saved.messages.find(item => item.id === message.id), message);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("broadcast acknowledgements remain independent for each receiving agent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-broadcast-"));
  try {
    const sent = await sendMessage(root, { project: "demo", fromAgentId: "desktop", body: "Shared project constraint." });
    await acknowledgeMessage(root, { project: "demo", messageId: sent.id, agentId: "codex" });
    assert.equal((await readMessages(root, { project: "demo", toAgentId: "codex" })).length, 0);
    assert.equal((await readMessages(root, { project: "demo", toAgentId: "claude" })).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("legacy workflow folders migrate without dropping tasks or agents", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-migration-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex" });
    const workflow = await createWorkflow(root, { project: "demo", title: "legacy", goal: "retain workflow" });
    const statePath = path.join(root, "demo", "workflow-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    for (const collection of ["agents", "tasks", "messages"]) {
      await mkdir(path.join(root, "demo", collection));
      for (const item of state[collection]) await writeFile(path.join(root, "demo", collection, (item.id ?? item.agentId) + ".json"), JSON.stringify(item));
    }
    await unlink(statePath);
    assert.equal((await listTasks(root, "demo")).length, 2);
    await claimTask(root, { project: "demo", taskId: workflow.implementation.id, agentId: "codex", expectedRevision: 1 });
    const migrated = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(migrated.tasks.length, 2);
    assert.equal(migrated.agents.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("unattended tasks get an isolated worktree from the requested commit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-workspace-"));
  const source = await mkdtemp(path.join(os.tmpdir(), "kelivo-source-"));
  try {
    assert.equal(spawnSync("git", ["-C", source, "init", "--quiet"], { encoding: "utf8" }).status, 0);
    assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline"], { encoding: "utf8" }).status, 0);
    const workflow = await createWorkflow(root, { project: "demo", title: "isolated", goal: "prepare an isolated workspace", cwd: source });
    const prepared = await prepareTaskWorkspace(root, { project: "demo", taskId: workflow.implementation.id });
    assert.notEqual(prepared.cwd, source);
    assert.equal(prepared.workspacePath, prepared.cwd);
    assert.equal(prepared.baseCommit.length, 40);
    assert.equal((await listTasks(root, "demo")).find((task) => task.id === workflow.review.id).cwd, prepared.cwd);
    assert.equal(spawnSync("git", ["-C", source, "worktree", "remove", "--force", prepared.workspacePath], { encoding: "utf8" }).status, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("isolated worktrees accept Windows short-path aliases while preserving the commit boundary", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo workspace aliases "));
  const source = path.join(directory, "source");
  const git = (...args) => {
    const result = spawnSync("git", ["-C", source, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    const alias = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $bridgeFileSystem = New-Object -ComObject Scripting.FileSystemObject; $bridgeFolder = $bridgeFileSystem.GetFolder($env:BRIDGE_TEST_ALIAS_DIRECTORY); $bridgeFolder.ShortPath"], {
      encoding: "utf8", windowsHide: true, env: { ...process.env, BRIDGE_TEST_ALIAS_DIRECTORY: directory },
    });
    assert.equal(alias.status, 0, alias.stderr);
    const aliasPath = alias.stdout.trim();
    assert.ok(aliasPath, alias.stderr);
    assert.equal(await realpath(aliasPath), await realpath(directory));
    const root = path.join(aliasPath, "shared");
    await mkdir(source);
    git("init", "--quiet");
    git("-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline");
    const baseline = git("rev-parse", "HEAD");
    const task = await createTask(root, { project: "demo", taskId: "aliases", title: "aliases", goal: "prepare via a Windows path alias", cwd: source });
    const workspace = path.join(root, ".workspaces", "demo-aliases");
    await mkdir(path.dirname(workspace), { recursive: true });
    // A real worktree at the wrong commit must still be rejected.
    git("-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "new baseline");
    git("worktree", "add", "--detach", workspace, baseline);
    await assert.rejects(prepareTaskWorkspace(root, { project: "demo", taskId: task.id }), /identity does not match/);
    git("worktree", "remove", "--force", workspace);
    const prepared = await prepareTaskWorkspace(root, { project: "demo", taskId: task.id });
    assert.equal(prepared.baseCommit, git("rev-parse", "HEAD"));
    assert.equal(await realpath(prepared.workspacePath), await realpath(workspace));
    git("worktree", "remove", "--force", workspace);
  } finally {
    const target = await realpath(directory);
    const relative = path.relative(await realpath(os.tmpdir()), target);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await rm(target, { recursive: true, force: true });
  }
});

test("isolated worktrees check out deep Windows paths without changing source Git configuration", { skip: process.platform !== "win32" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-longpath-"));
  const source = path.join(directory, "source"), root = path.join(directory, "shared-" + "s".repeat(70));
  const relativeFile = path.join("nested-" + "n".repeat(60), "deeper-" + "d".repeat(60), "file-" + "f".repeat(60) + ".txt");
  const git = (...args) => {
    const result = spawnSync("git", ["-C", source, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    await mkdir(path.dirname(path.join(source, relativeFile)), { recursive: true });
    await writeFile(path.join(source, relativeFile), "tracked baseline\n");
    git("init", "--quiet");
    git("config", "core.longpaths", "false");
    git("config", "core.autocrlf", "false");
    git("-c", "core.longpaths=true", "add", ".");
    git("-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "-m", "baseline");
    const task = await createTask(root, { project: "demo", taskId: "longpath", title: "deep path", goal: "check out tracked files", cwd: source });
    const prepared = await prepareTaskWorkspace(root, { project: "demo", taskId: task.id });
    const checkedOut = path.join(prepared.workspacePath, relativeFile);
    assert.ok(checkedOut.length > 260);
    assert.equal(await readFile(checkedOut, "utf8"), "tracked baseline\n");
    assert.equal(prepared.baseCommit, git("rev-parse", "HEAD"));
    assert.equal(prepared.attempts, 0); assert.equal(prepared.status, "pending");
    assert.equal(git("config", "--local", "--get", "core.longpaths"), "false");
    const again = await prepareTaskWorkspace(root, { project: "demo", taskId: task.id });
    assert.equal(again.revision, prepared.revision); assert.equal(again.workspacePath, prepared.workspacePath);
    git("-c", "core.longpaths=true", "worktree", "remove", "--force", prepared.workspacePath);
  } finally {
    const target = await realpath(directory);
    const relative = path.relative(await realpath(os.tmpdir()), target);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await rm(target, { recursive: true, force: true });
  }
});

test("workflow state keeps completion packets visible through the legacy packet reader", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-packets-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    const workflow = await createWorkflow(root, { project: "demo", title: "packet", goal: "record packet", cwd: "D:/workspace/demo" });
    const claimed = await claimTask(root, { project: "demo", taskId: workflow.implementation.id, agentId: "codex", expectedRevision: workflow.implementation.revision });
    const result = await updateTask(root, { project: "demo", taskId: claimed.id, expectedRevision: claimed.revision, status: "completed", agentId: "codex", sender: "codex", summary: "done", verification: "checked" });
    const { listPackets } = await import("../src/store.mjs");
    const packets = await listPackets(root, "demo", { kind: "implementation_result" });
    assert.equal(packets[0].id, result.packet.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an orphaned implementation lease is recoverable after a coordinator restart", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-recovery-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    const workflow = await createWorkflow(root, { project: "demo", title: "recover", goal: "recover", cwd: "D:/workspace/demo" });
    const claimed = await claimTask(root, { project: "demo", taskId: workflow.implementation.id, agentId: "codex", expectedRevision: workflow.implementation.revision });
    await recordTaskRun(root, { project: "demo", taskId: claimed.id, agentId: "codex", expectedRevision: claimed.revision, runnerPid: 999991, workerPid: 999992, beforeSnapshot: "snapshot" });
    const recovered = await recoverInterruptedTasks(root, "demo");
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].task.status, "pending");
    assert.equal(recovered[0].task.progress.stage, "interrupted");
    assert.equal(recovered[0].task.progress.events.at(-1).category, "interrupted");
    await assert.rejects(recordTaskProgress(root, { project: "demo", taskId: claimed.id, expectedRevision: claimed.revision, attempt: claimed.attempts, runnerPid: 999991, progress: { stage: "tool_use" } }), /lease is stale/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function progressSnapshot(extra = {}) {
  return {
    schemaVersion: 1, startedAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.100Z",
    elapsedMs: 100, stage: "tool_use", assistantMessages: 1, toolCalls: 1, resultSeen: false,
    events: [{ sequence: 1, at: "2026-09-08T00:00:00.100Z", category: "command", command: "private-command-body" }],
    reportedModel: "gpt-5.5", rawPrompt: "private-progress-body", ...extra,
  };
}

test("progress is scoped to the current claim and execution metadata survives agent changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-progress-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "worker", agentType: "codex", runtime: "cli", model: "model-a" });
    const queued = await createTask(root, { project: "demo", title: "progress", goal: "synthetic local task", replyToAgentId: "worker" });
    const task = await claimTask(root, { project: "demo", taskId: queued.id, expectedRevision: queued.revision, agentId: "worker", runnerPid: process.pid });
    const lease = { project: "demo", taskId: task.id, expectedRevision: task.revision, attempt: task.attempts, runnerPid: process.pid };
    await recordTaskRun(root, { ...lease, agentId: "worker" });
    await recordTaskProgress(root, { ...lease, progress: progressSnapshot({ terminalOutput: { entries: [{ sequence: 1, at: "2026-09-08T00:00:00.100Z", category: "assistant", text: "private-terminal-body" }] } }) });
    let current = await getTask(root, "demo", task.id);
    assert.equal(current.revision, task.revision);
    assert.equal(current.progress.toolCalls, 1);
    assert.equal(current.terminalOutput, null);
    assert.deepEqual(await readMessages(root, { project: "demo", toAgentId: "worker" }), []);
    const state = await readFile(path.join(root, "demo", "workflow-state.json"), "utf8");
    for (const body of ["private-progress-body", "private-command-body", "private-terminal-body"]) assert.ok(!state.includes(body));
    for (const stale of [{ expectedRevision: task.revision - 1 }, { attempt: task.attempts + 1 }, { runnerPid: process.pid + 1 }]) {
      await assert.rejects(recordTaskProgress(root, { ...lease, ...stale, progress: progressSnapshot() }), /lease is stale/);
    }
    await registerAgent(root, { project: "demo", agentId: "worker", agentType: "claude", runtime: "cli", model: "model-b" });
    const done = await updateTask(root, { ...lease, status: "completed", summary: "First result", verification: "Synthetic verification" });
    assert.equal(done.task.execution.agentType, "codex");
    assert.equal(done.task.execution.model, "model-a");
    assert.equal(done.task.progress.stage, "completed");
    assert.equal(done.packet.metadata.execution.model, "model-a");
    assert.equal(done.packet.metadata.reportedModel, "gpt-5.5");
    await assert.rejects(recordTaskProgress(root, { ...lease, progress: progressSnapshot() }), /lease is stale/);
    const reopened = await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: done.task.revision, requestId: "next-pass", body: "Add one bounded follow-up." });
    current = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: reopened.task.revision, agentId: "worker", runnerPid: process.pid });
    assert.equal(current.execution.model, "model-b");
    assert.equal(current.execution.agentType, "claude");
    assert.equal(current.progress, null);
    assert.equal(current.terminalOutput, null);
    assert.equal(current.resultHistory[0].execution.model, "model-a");
    await assert.rejects(recordTaskProgress(root, { ...lease, progress: progressSnapshot() }), /lease is stale/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("terminal excerpts are persisted only for a claim with output enabled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-output-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude" });
    const queued = await createTask(root, { project: "demo", title: "output", goal: "synthetic excerpt" });
    const task = await claimTask(root, { project: "demo", taskId: queued.id, expectedRevision: queued.revision, agentId: "claude", runnerPid: process.pid });
    const lease = { project: "demo", taskId: task.id, expectedRevision: task.revision, attempt: task.attempts, runnerPid: process.pid };
    await recordTaskRun(root, { ...lease, terminalOutput: true });
    const recorded = await recordTaskProgress(root, { ...lease, progress: progressSnapshot({ terminalOutput: { schemaVersion: 1, rawOutput: "private-raw-stream", entries: [{ sequence: 1, at: "2026-09-08T00:00:00.100Z", category: "assistant", text: "Short public progress. password=private-value" }] } }) });
    assert.equal(recorded.execution.outputEnabled, true);
    assert.equal(recorded.progress.terminalOutput, undefined);
    assert.match(recorded.terminalOutput.entries[0].text, /Short public progress/);
    assert.ok(!JSON.stringify(recorded).includes("private-value"));
    assert.ok(!JSON.stringify(recorded).includes("private-raw-stream"));
    const done = await updateTask(root, { ...lease, status: "completed", summary: "Done" });
    assert.deepEqual(done.task.terminalOutput, recorded.terminalOutput);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("instructions added during a run are idempotent and atomically defer final completion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-instructions-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex" });
    const queued = await createTask(root, { project: "demo", title: "instructions", goal: "bounded follow-up", maxAttempts: 1, replyToAgentId: "codex" });
    const task = await claimTask(root, { project: "demo", taskId: queued.id, expectedRevision: queued.revision, agentId: "codex", runnerPid: process.pid });
    const input = { project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "human-one", body: "Also include the model name." };
    const added = await addTaskInstruction(root, input);
    const duplicate = await addTaskInstruction(root, input);
    assert.equal(duplicate.duplicate, true);
    assert.equal(added.task.revision, task.revision);
    assert.equal(added.task.attempts, 1);
    assert.equal(added.task.maxAttempts, 2);
    assert.equal(added.instruction.status, "queued");
    assert.equal(added.task.instructions.length, 1);
    assert.deepEqual(await readMessages(root, { project: "demo", toAgentId: "codex" }), []);
    await assert.rejects(addTaskInstruction(root, { ...input, body: "Different request" }), /different body/);
    await assert.rejects(addTaskInstruction(root, { ...input, requestId: "stale", expectedRevision: task.revision - 1 }), /revision conflict/);
    const concurrent = await Promise.allSettled([
      addTaskInstruction(root, { ...input, requestId: "human-two", body: "Keep the result brief." }),
      updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "completed", summary: "Result before the new instructions" }),
    ]);
    assert.equal(concurrent[1].status, "fulfilled");
    if (concurrent[0].status === "rejected") assert.match(concurrent[0].reason.message, /revision conflict/);
    const current = await getTask(root, "demo", task.id);
    assert.equal(current.status, "pending");
    assert.equal(current.maxAttempts, 2);
    assert.equal(current.instructions.length, concurrent[0].status === "fulfilled" ? 2 : 1);
    assert.equal(concurrent[1].value.packet, null);
    assert.equal(current.lastPacketId, null);
    assert.equal(current.resultHistory[0].summary, "Result before the new instructions");
    assert.equal(current.resultHistory[0].superseded, true);
    const next = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: current.revision, agentId: "codex" });
    assert.equal(next.attempts, 2);
    assert.ok(next.instructions.every((instruction) => instruction.status === "received" && instruction.receivedAttempt === 2 && instruction.receivedBy === "codex"));
    const replay = await addTaskInstruction(root, input);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.task.maxAttempts, 2);
    const done = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: next.revision, status: "completed", summary: "Follow-up result" });
    assert.equal(done.task.status, "completed");
    assert.equal(done.task.resultHistory.length, 2);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reopening an implementation invalidates old approval and review instructions require a fresh verdict", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-review-instructions-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "implementer", agentType: "codex", model: "implementation-model" });
    await registerAgent(root, { project: "demo", agentId: "reviewer", agentType: "claude", model: "review-model" });
    const workflow = await createWorkflow(root, { project: "demo", title: "fresh review", goal: "synthetic follow-up", maxAttempts: 1, requireCrossReview: true });
    const first = await claimTask(root, { project: "demo", taskId: workflow.implementation.id, expectedRevision: workflow.implementation.revision, agentId: "implementer" });
    const initial = await updateTask(root, { project: "demo", taskId: first.id, expectedRevision: first.revision, status: "completed", summary: "Initial implementation" });
    const review = await claimTask(root, { project: "demo", taskId: workflow.review.id, expectedRevision: initial.activatedReview.revision, agentId: "reviewer" });
    await assert.rejects(addTaskInstruction(root, { project: "demo", taskId: first.id, expectedRevision: initial.task.revision, requestId: "during-review", body: "Change the implementation." }), /running review/);
    const approved = await updateTask(root, { project: "demo", taskId: review.id, expectedRevision: review.revision, status: "completed", reviewDecision: "approved", summary: "First approval" });
    const reopened = await addTaskInstruction(root, { project: "demo", taskId: first.id, expectedRevision: initial.task.revision, requestId: "change-implementation", body: "Include a second result." });
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.task.attempts, 1);
    assert.equal(reopened.task.maxAttempts, 2);
    let currentReview = await getTask(root, "demo", review.id);
    assert.equal(currentReview.status, "waiting_on_implementation");
    assert.equal(currentReview.reviewDecision, null);
    assert.equal(currentReview.implementationPacketId, null);
    assert.equal(currentReview.lastPacketId, null);
    assert.equal(currentReview.resultHistory[0].reviewDecision, "approved");
    assert.equal(currentReview.resultHistory[0].superseded, true);
    await assert.rejects(updateTask(root, { project: "demo", taskId: review.id, expectedRevision: approved.task.revision, status: "completed", reviewDecision: "approved" }), /revision conflict/);
    const followup = await claimTask(root, { project: "demo", taskId: first.id, expectedRevision: reopened.task.revision, agentId: "implementer" });
    const newer = await updateTask(root, { project: "demo", taskId: first.id, expectedRevision: followup.revision, status: "completed", summary: "Updated implementation" });
    assert.notEqual(newer.packet.id, initial.packet.id);
    assert.equal(newer.activatedReview.implementationPacketId, newer.packet.id);
    // The same registration ID can change later; cross-review uses the
    // implementation's recorded provider, not its current registration.
    await registerAgent(root, { project: "demo", agentId: "implementer", agentType: "claude", model: "later-model" });
    const reviewReady = await addTaskInstruction(root, { project: "demo", taskId: review.id, expectedRevision: newer.activatedReview.revision, requestId: "review-new-result", body: "Review the updated result." });
    const second = await claimTask(root, { project: "demo", taskId: review.id, expectedRevision: reviewReady.task.revision, agentId: "reviewer" });
    const queuedInstruction = await addTaskInstruction(root, { project: "demo", taskId: review.id, expectedRevision: second.revision, requestId: "review-followup", body: "Also verify the failure path." });
    assert.equal(queuedInstruction.task.revision, second.revision);
    const deferred = await updateTask(root, { project: "demo", taskId: review.id, expectedRevision: second.revision, status: "completed", reviewDecision: "approved", summary: "Approval before the extra review check" });
    assert.equal(deferred.task.status, "pending");
    assert.equal(deferred.task.reviewDecision, null);
    assert.equal(deferred.packet, null);
    assert.equal(deferred.task.resultHistory.at(-1).reviewDecision, "approved");
    assert.equal(deferred.task.resultHistory.at(-1).superseded, true);
    currentReview = await claimTask(root, { project: "demo", taskId: review.id, expectedRevision: deferred.task.revision, agentId: "reviewer" });
    assert.equal(currentReview.instructions.at(-1).receivedAttempt, 3);
    const final = await updateTask(root, { project: "demo", taskId: review.id, expectedRevision: currentReview.revision, status: "completed", reviewDecision: "approved", summary: "All current checks approved" });
    assert.equal(final.task.reviewDecision, "approved");
    assert.equal(final.packet.parentId, newer.packet.id);
    assert.equal(final.packet.metadata.execution.agentType, "claude");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a blocked review with a live worker keeps its implementation closed until the worker exits", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-blocked-review-lease-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "implementer", agentType: "codex" });
    await registerAgent(root, { project: "demo", agentId: "reviewer", agentType: "claude" });
    const workflow = await createWorkflow(root, { project: "demo", title: "Review termination", goal: "Preserve the active review lease", maxAttempts: 1 });
    const instructed = await addTaskInstruction(root, { project: "demo", taskId: workflow.implementation.id, expectedRevision: workflow.implementation.revision, requestId: "original-constraint", body: "Preserve the original implementation constraint." });
    const implementation = await claimTask(root, { project: "demo", taskId: workflow.implementation.id, expectedRevision: instructed.task.revision, agentId: "implementer" });
    const completed = await updateTask(root, { project: "demo", taskId: implementation.id, expectedRevision: implementation.revision, status: "completed", summary: "Implementation is ready for review." });
    const review = await claimTask(root, { project: "demo", taskId: workflow.review.id, expectedRevision: completed.activatedReview.revision, agentId: "reviewer", runnerPid: process.pid });
    await recordTaskRun(root, { project: "demo", taskId: review.id, expectedRevision: review.revision, agentId: "reviewer", runnerPid: process.pid, workerPid: process.pid });
    await recordTaskProgress(root, { project: "demo", taskId: review.id, expectedRevision: review.revision, attempt: review.attempts, runnerPid: process.pid, progress: progressSnapshot({ stage: "interrupted" }) });
    await addTaskInstruction(root, { project: "demo", taskId: review.id, expectedRevision: review.revision, requestId: "queued-review-focus", body: "Retain this focus for the next review attempt." });
    const blocked = await updateTask(root, {
      project: "demo", taskId: review.id, expectedRevision: review.revision, status: "blocked",
      summary: "Worker did not return a valid completed result. Code: termination_unconfirmed",
      nextAction: "Inspect the saved work and stopped worker before explicitly resuming this task.",
    });
    assert.equal(blocked.task.progress.stage, "interrupted");
    const before = await listTasks(root, "demo");
    const statePath = path.join(root, "demo", "workflow-state.json");
    const beforeBytes = await readFile(statePath);
    const input = { project: "demo", taskId: implementation.id, expectedRevision: completed.task.revision, requestId: "implementation-followup", body: "Make one additional implementation change." };
    await assert.rejects(addTaskInstruction(root, input), /running review/);
    assert.deepEqual(await listTasks(root, "demo"), before);
    assert.deepEqual(await readFile(statePath), beforeBytes);
    const stillBlocked = await getTask(root, "demo", review.id);
    assert.equal(stillBlocked.status, "blocked");
    assert.equal(stillBlocked.run.workerPid, process.pid);
    assert.equal(stillBlocked.instructions[0].status, "queued");

    // Model the worker having exited without stopping any process. The
    // coordinator PID may remain alive while its previous worker is gone.
    const state = JSON.parse(beforeBytes.toString("utf8"));
    state.tasks.find((task) => task.id === review.id).run.workerPid = null;
    await writeFile(statePath, JSON.stringify(state));
    const reopened = await addTaskInstruction(root, input);
    assert.equal(reopened.reopened, true);
    assert.equal(reopened.task.status, "pending");
    assert.equal(reopened.task.attempts, completed.task.attempts);
    assert.equal(reopened.task.maxAttempts, 2);
    assert.equal(reopened.task.instructions[0].status, "received");
    assert.equal(reopened.task.instructions[1].requestId, input.requestId);
    const waitingReview = await getTask(root, "demo", review.id);
    assert.equal(waitingReview.status, "waiting_on_implementation");
    assert.equal(waitingReview.run, null);
    assert.deepEqual(waitingReview.instructions, stillBlocked.instructions);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("claim rejects changed agent configuration before consuming an attempt or queued instructions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-agent-claim-revision-"));
  try {
    const selected = await registerAgent(root, { project: "demo", agentId: "worker", agentType: "codex", runtime: "cli", model: "gpt-5.5" });
    const task = await createTask(root, { project: "demo", title: "Agent revision", goal: "Bind the claim to its selected execution configuration", targetAgentId: "worker" });
    const queued = await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "initial-focus", body: "Keep this instruction queued until a current agent claim succeeds." });
    const current = await registerAgent(root, { project: "demo", agentId: "worker", agentType: "claude", runtime: "cli", model: "claude-opus-4-6" });
    const statePath = path.join(root, "demo", "workflow-state.json");
    const before = await readFile(statePath);
    const input = { project: "demo", taskId: task.id, expectedRevision: queued.task.revision, agentId: "worker", expectedAgentRevision: selected.revision };
    await assert.rejects(claimTask(root, input), /Agent revision conflict/);
    assert.deepEqual(await getTask(root, "demo", task.id), queued.task);
    assert.deepEqual(await readFile(statePath), before);
    const claimed = await claimTask(root, { ...input, expectedAgentRevision: current.revision });
    assert.equal(claimed.status, "in_progress");
    assert.equal(claimed.attempts, 1);
    assert.equal(claimed.execution.agentType, "claude");
    assert.equal(claimed.execution.runtime, "cli");
    assert.equal(claimed.execution.model, "claude-opus-4-6");
    assert.equal(claimed.instructions[0].status, "received");
    assert.equal(claimed.instructions[0].receivedAttempt, 1);
    assert.equal(claimed.instructions[0].receivedBy, "worker");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a human follow-up grants only one next attempt without resetting a blocked task", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-instruction-budget-"));
  try {
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude" });
    const queued = await createTask(root, { project: "demo", title: "blocked", goal: "bounded retry", maxAttempts: 1 });
    const first = await claimTask(root, { project: "demo", taskId: queued.id, expectedRevision: queued.revision, agentId: "claude" });
    const blocked = await updateTask(root, { project: "demo", taskId: first.id, expectedRevision: first.revision, status: "blocked", summary: "Need clarification", needsInput: true });
    const input = { project: "demo", taskId: first.id, expectedRevision: blocked.task.revision, requestId: "answer", body: "Use the existing local helper." };
    const resumed = await addTaskInstruction(root, input);
    assert.equal(resumed.task.status, "pending");
    assert.equal(resumed.task.needsInput, false);
    assert.equal(resumed.task.attempts, 1);
    assert.equal(resumed.task.maxAttempts, 2);
    const another = await addTaskInstruction(root, { ...input, expectedRevision: resumed.task.revision, requestId: "clarify", body: "Keep the patch narrow." });
    assert.equal(another.task.maxAttempts, 2);
    const second = await claimTask(root, { project: "demo", taskId: first.id, expectedRevision: another.task.revision, agentId: "claude" });
    const failed = await updateTask(root, { project: "demo", taskId: first.id, expectedRevision: second.revision, status: "pending", summary: "The follow-up did not finish" });
    await assert.rejects(claimTask(root, { project: "demo", taskId: first.id, expectedRevision: failed.task.revision, agentId: "claude" }), /attempt budget exhausted/);
    const replay = await addTaskInstruction(root, input);
    assert.equal(replay.task.maxAttempts, 2);
    assert.equal(replay.task.attempts, 2);
    assert.equal(replay.task.resultHistory[0].summary, "Need clarification");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("instruction storage is bounded and a duplicate remains safe after the limit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-instruction-limits-"));
  try {
    let task = await createTask(root, { project: "demo", title: "limits", goal: "bounded local instructions" });
    const input = { project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "first", body: "Preserve this request." };
    await assert.rejects(addTaskInstruction(root, { ...input, body: " " }), /non-empty string/);
    await assert.rejects(addTaskInstruction(root, { ...input, body: "x".repeat(4001) }), /at most 4000/);
    task = (await addTaskInstruction(root, input)).task;
    for (let index = 1; index < 32; index++) {
      task = (await addTaskInstruction(root, { ...input, requestId: `request-${index}`, expectedRevision: task.revision, body: `Instruction ${index}` })).task;
    }
    await assert.rejects(addTaskInstruction(root, { ...input, requestId: "overflow", expectedRevision: task.revision }), /instruction limit reached/);
    const replay = await addTaskInstruction(root, input);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.task.instructions.length, 32);
    assert.equal(replay.task.instructions[0].body, "Preserve this request.");
    const cancelled = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "cancelled" });
    await assert.rejects(addTaskInstruction(root, { ...input, requestId: "after-cancel", expectedRevision: cancelled.task.revision }), /Cancelled tasks/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function continuationFixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-continuation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codex = await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", runtime: "cli", model: "gpt-5.5" });
  const claude = await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", runtime: "cli", model: "claude-opus-5" });
  const task = await createTask(root, { project: "demo", title: "Continue the same work", goal: "Preserve partial changes and existing constraints.", maxAttempts: 2, ...options });
  const statePath = path.join(root, "demo", "workflow-state.json");
  const input = { project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "continue-once", targetAgentId: claude.agentId, expectedAgentRevision: claude.revision };
  return { root, task, statePath, codex, claude, input };
}

test("an exited claim no longer blocks sibling work, while a surviving worker or unknown owner still does", async context => {
  const { root, task, statePath } = await continuationFixture(context);
  const project = "demo", taskId = task.id;
  const claimed = await claimTask(root, { project, taskId, agentId: "codex", expectedRevision: task.revision, runnerPid: 2147483647 });
  const sibling = await createTask(root, { project, title: "Second", goal: "Independent work", targetAgentId: "claude" });
  await withProjectLock(root, project, state => {
    state.tasks.find(row => row.id === sibling.id).workflowId = claimed.workflowId;
    state.tasks.find(row => row.id === taskId).run.workerPid = 2147483646;
  });
  const before = await readFile(statePath);
  const second = { project, taskId: sibling.id, agentId: "claude", expectedRevision: sibling.revision };
  for (const alive of [true, null]) {
    const deps = { isAlive: pid => pid === 2147483646 ? alive : false };
    await assert.rejects(claimTask(root, second, { processObservationDeps: deps }), /already in progress/);
    assert.equal((await getNextWork(root, { project, agentId: "claude" }, deps)).tasks.length, 0);
  }
  assert.equal((await listTaskPage(root, project, { taskIds: [taskId] })).tasks[0].executionState, "interrupted");
  const available = await getNextWork(root, { project, agentId: "claude" });
  assert.deepEqual(available.tasks.map(item => item.id), [sibling.id]);
  assert.deepEqual(available.interruptedTasks.map(item => item.id), [taskId]);
  assert.equal((await waitForMessage(root, { project, toAgentId: "codex", taskId, timeoutMs: 0 })).status, "task_interrupted");
  assert.deepEqual(await readFile(statePath), before);
  assert.equal((await claimTask(root, second)).attempts, 1);
  assert.equal((await getTaskContinuationOptions(root, project, taskId)).reason, "workflow_busy");
  assert.equal((await getTask(root, project, taskId)).revision, claimed.revision);
});

test("handoff rejects a late report even when the former agent read the new revision", async context => {
  const { root, task, input } = await continuationFixture(context);
  const project = "demo", taskId = task.id;
  const first = await claimTask(root, { project, taskId, agentId: "codex", expectedRevision: task.revision, runnerPid: 2147483647 });
  const queued = await queueTaskContinuation(root, { ...input, expectedRevision: first.revision });
  const late = expectedRevision => updateTask(root, { project, taskId, agentId: "codex", expectedRevision, status: "blocked" });
  await assert.rejects(late(queued.task.revision), /no longer belongs/);
  const claimed = await claimTask(root, { project, taskId, agentId: "claude", expectedRevision: queued.task.revision });
  await assert.rejects(late(claimed.revision), /no longer belongs/);
  assert.deepEqual(await getTask(root, project, taskId), claimed);
});

test("returning a pending task to the same agent only wakes it for the latest assignment", async context => {
  const { root } = await continuationFixture(context);
  const project = "demo";
  const first = await registerAgent(root, { project, agentId: "first", agentType: "codex", runtime: "external" });
  const second = await registerAgent(root, { project, agentId: "second", agentType: "claude", runtime: "external" });
  const task = await createTask(root, { project, title: "Handoff", goal: "Synthetic", targetAgentId: first.agentId });
  const transfer = (agent, expectedRevision, requestId) => queueTaskContinuation(root, { project, taskId: task.id,
    targetAgentId: agent.agentId, expectedRevision, expectedAgentRevision: agent.revision, requestId });
  const away = await transfer(second, task.revision, "away");
  const back = await transfer(first, away.task.revision, "back");
  assert.equal((await transfer(first, away.task.revision, "back")).duplicate, true);
  const filter = { project, toAgentId: first.agentId, event: "task_ready" };
  const messages = await readMessages(root, filter);
  assert.equal(messages.length, 2);
  assert.deepEqual((await readMessages(root, { ...filter, excludeStaleReplyNotices: true })).map(row => row.taskRevision), [back.task.revision]);
  assert.deepEqual(await readMessages(root, { ...filter, toAgentId: second.agentId, excludeStaleReplyNotices: true }), []);
  assert.equal(back.task.attempts, 0);
});

test("legacy instruction text stays historical through listing, handoff and a new assignment", async context => {
  const { root, task, statePath, input } = await continuationFixture(context);
  const legacy = "Keep the existing test fixture.";
  await withProjectLock(root, task.project, state => {
    state.tasks.find(item => item.id === task.id).instructions = legacy;
  });
  const before = await readFile(statePath);
  const page = () => listTaskPage(root, task.project, { taskIds: [task.id] });
  assert.equal((await page()).tasks[0].queuedInstructions, 0);
  const handoff = await getTaskHandoff(root, task.project, task.id);
  assert.equal(handoff.instructions.length, 1);
  assert.equal(handoff.instructions[0].group, "historical");
  assert.equal(handoff.instructions[0].body, legacy);
  assert.deepEqual(await readFile(statePath), before);
  const next = await queueTaskContinuation(root, { ...input, body: "Check the result." });
  assert.equal((await page()).tasks[0].queuedInstructions, 1);
  const claimed = await claimTask(root, { project: task.project, taskId: task.id,
    agentId: input.targetAgentId, expectedRevision: next.task.revision });
  assert.deepEqual(claimed.instructions[0], { status: "historical", body: legacy });
  assert.equal(claimed.instructions[1].requestId, input.requestId);
  assert.equal(claimed.instructions[1].status, "received");
});

test("explicitly resuming an expired assignment wakes the same window once and preserves its current notice", async context => {
  const { root } = await continuationFixture(context);
  const project = "demo", agentId = "recipient";
  const agent = await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  const task = await createTask(root, { project, title: "Expired", goal: "Synthetic", targetAgentId: agentId });
  const before = new Date(Date.now() - 86400001).toISOString();
  await withProjectLock(root, project, state => {
    state.tasks.find(item => item.id === task.id).pendingSince = before;
    state.messages.find(item => item.taskId === task.id).createdAt = before;
  });
  const resume = (expectedRevision, requestId) => queueTaskContinuation(root, { project, taskId: task.id,
    targetAgentId: agentId, expectedRevision, expectedAgentRevision: agent.revision, requestId });
  const unread = () => readMessages(root, { project, toAgentId: agentId, automaticAfter: Date.now() - 86400000 });
  assert.deepEqual(await unread(), []);
  const renewed = await resume(task.revision, "renew");
  assert.equal((await resume(task.revision, "renew")).duplicate, true);
  const same = await resume(renewed.task.revision, "same");
  assert.equal(same.task.pendingSince, renewed.task.pendingSince);
  assert.equal(same.task.attempts, 0);
  assert.deepEqual((await unread()).map(message => message.taskRevision), [renewed.task.revision]);
  assert.equal((await readMessages(root, { project, toAgentId: agentId })).length, 2);
});

test("background recovery cannot turn a day-old claim into a fresh dispatch", async context => {
  const { root, task, statePath } = await continuationFixture(context);
  const project = "demo", taskId = task.id;
  await claimTask(root, { project, taskId, agentId: "codex", expectedRevision: task.revision, runnerPid: 2147483647 });
  const before = await readFile(statePath);
  const deps = { now: () => Date.now() + 86400001 };
  assert.deepEqual(await recoverInterruptedTasks(root, project, { automatic: true }, deps), []);
  assert.deepEqual(await readFile(statePath), before);
  assert.equal((await recoverInterruptedTasks(root, project, { taskId }, deps)).length, 1);
  assert.equal((await getTask(root, project, taskId)).attempts, 1);
});

test("queueing a continuation commits once, preserves prior work, and replays safely after a new claim", async (t) => {
  const { root, task, statePath, input } = await continuationFixture(t);
  const workspace = path.join(root, "existing-workspace");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "partial.txt"), "Keep these unfinished changes.\n");
  const original = (await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "old-constraint", body: "Keep the current behavior." })).task;
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: original.revision, agentId: "codex" });
  const blocked = (await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision, status: "blocked", summary: "Previous result.", verification: "Earlier local verification." })).task;
  await createTask(root, { project: "demo", taskId: "completed-canary", title: "Completed canary", goal: "Preserve this record." });
  await createTask(root, { project: "demo", taskId: "completed-review", kind: "review", title: "Completed review", goal: "Preserve the prior approval." });
  const state = JSON.parse(await readFile(statePath));
  const beforeTask = state.tasks.find((item) => item.id === task.id);
  Object.assign(beforeTask, { cwd: workspace, workspacePath: workspace, sourceCwd: "unchanged-source", baseCommit: "a".repeat(40), reviewTaskId: "completed-review",
    checkpoint: { summary: "Preserved checkpoint.", verification: "Saved evidence.", nextAction: "Continue the parser.", attempt: 1, execution: structuredClone(blocked.execution) } });
  state.tasks.find((item) => item.id === "completed-canary").status = "completed";
  Object.assign(state.tasks.find((item) => item.id === "completed-review"), { status: "completed", reviewDecision: "approved", lastPacketId: "approved-packet" });
  await writeFile(statePath, JSON.stringify(state));
  const request = { ...input, expectedRevision: blocked.revision, body: "Continue in the existing workspace." };
  const submissions = await Promise.all([queueTaskContinuation(root, request), queueTaskContinuation(root, request)]);
  assert.deepEqual(submissions.map((result) => result.duplicate).sort(), [false, true]);
  const queued = submissions.find((result) => !result.duplicate);
  assert.equal(queued.duplicate, false);
  assert.equal(queued.recovered, false);
  assert.equal(queued.budgetAdded, 0);
  assert.equal(queued.task.status, "pending");
  assert.equal(queued.task.targetAgentId, "claude");
  assert.equal(queued.task.assignedAgentId, null);
  assert.equal(queued.task.attempts, 1);
  assert.equal(queued.task.maxAttempts, 2);
  assert.equal(queued.task.revision, beforeTask.revision + 1);
  for (const key of ["cwd", "workspacePath", "sourceCwd", "baseCommit", "checkpoint", "execution", "progress", "summary", "verification"]) {
    assert.deepEqual(queued.task[key], beforeTask[key], key);
  }
  assert.equal(beforeTask.resultHistory[0].superseded, false);
  assert.deepEqual(queued.task.resultHistory, [{ ...beforeTask.resultHistory[0], superseded: true }]);
  assert.deepEqual(queued.task.instructions[0], beforeTask.instructions[0]);
  assert.equal(queued.task.instructions[1].body, request.body);
  assert.equal(queued.task.instructions[1].status, "queued");
  const after = JSON.parse(await readFile(statePath));
  assert.equal(after.revision, state.revision + 1);
  for (const key of ["agents", "messages", "packets"]) assert.deepEqual(after[key], state[key]);
  assert.deepEqual(after.tasks.filter((item) => item.id !== task.id), state.tasks.filter((item) => item.id !== task.id));
  assert.equal(await readFile(path.join(workspace, "partial.txt"), "utf8"), "Keep these unfinished changes.\n");
  const next = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: queued.task.revision, agentId: "claude", runnerPid: process.pid });
  const bytes = await readFile(statePath);
  const duplicate = await queueTaskContinuation(root, request);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.task.status, "in_progress");
  assert.equal(duplicate.task.attempts, next.attempts);
  assert.deepEqual(await readFile(statePath), bytes);
  for (const changed of [{ body: "Different scope." }, { targetAgentId: "codex" }, { expectedRevision: next.revision }, { expectedAgentRevision: input.expectedAgentRevision + 1 }, { allowAdditionalAttempt: true }]) {
    await assert.rejects(queueTaskContinuation(root, { ...request, ...changed }), { code: "continuation_request_conflict" });
    assert.deepEqual(await readFile(statePath), bytes);
  }
});

test("continuation budgets require an explicit single-attempt grant and preserve every spent attempt", async (t) => {
  const { root, task, statePath, input } = await continuationFixture(t, { maxAttempts: 1 });
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  const blocked = (await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision, status: "blocked", summary: "The original budget is spent." })).task;
  const request = { ...input, expectedRevision: blocked.revision };
  const bytes = await readFile(statePath);
  assert.equal((await getTaskContinuationOptions(root, "demo", task.id)).requiresAdditionalAttempt, true);
  await assert.rejects(queueTaskContinuation(root, request), { code: "attempt_budget_exhausted" });
  assert.deepEqual(await readFile(statePath), bytes);
  const granted = await queueTaskContinuation(root, { ...request, allowAdditionalAttempt: true });
  assert.equal(granted.budgetAdded, 1);
  assert.equal(granted.task.attempts, 1);
  assert.equal(granted.task.maxAttempts, 2);
  assert.deepEqual(granted.task.instructions, blocked.instructions);
  const receipt = granted.task.continuationRequests[0];
  assert.equal(receipt.maxAttemptsBefore, 1);
  assert.equal(receipt.maxAttemptsAfter, 2);
  assert.equal(receipt.attempts, 1);
  const another = await queueTaskContinuation(root, { ...request, requestId: "same-next-attempt", expectedRevision: granted.task.revision, allowAdditionalAttempt: true });
  assert.equal(another.budgetAdded, 0);
  assert.equal(another.task.maxAttempts, 2);
  const second = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: another.task.revision, agentId: "claude" });
  const stopped = (await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: second.revision, status: "blocked", summary: "The authorized next attempt also stopped." })).task;
  assert.equal(stopped.resultHistory.at(-1).superseded, false);
  const latest = await readFile(statePath);
  const duplicate = await queueTaskContinuation(root, { ...request, allowAdditionalAttempt: true });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.task.attempts, 2);
  assert.equal(duplicate.task.maxAttempts, 2);
  assert.deepEqual(duplicate.task.resultHistory, stopped.resultHistory);
  assert.deepEqual(await readFile(statePath), latest);
});

test("a retry keeps handoff context but only publishes fields reported by the new execution", async t => {
  const { root, task, input } = await continuationFixture(t);
  const common = { project: "demo", taskId: task.id };
  const first = await claimTask(root, { ...common, agentId: "codex", expectedRevision: task.revision });
  const { task: blocked } = await updateTask(root, { ...common, expectedRevision: first.revision, status: "blocked",
    summary: "First run", verification: "Old check", nextAction: "Old question" });
  const { task: queued } = await queueTaskContinuation(root, { ...input, expectedRevision: blocked.revision });
  const claim = await claimTask(root, { ...common, agentId: "claude", expectedRevision: queued.revision });
  assert.equal(claim.summary, blocked.summary);
  assert.equal(claim.verification, blocked.verification);
  const { task: routed } = await updateTask(root, { ...common, expectedRevision: claim.revision, replyToAgentId: "codex" });
  assert.equal(routed.verification, blocked.verification);
  const { task: done, packet } = await updateTask(root, { ...common, expectedRevision: routed.revision,
    status: "completed", summary: "New run" });
  assert.equal(done.verification, null);
  assert.equal(done.nextAction, null);
  assert.deepEqual(unconfirmedResultFields(done), []);
  assert.equal(done.resultHistory[0].verification, blocked.verification);
  assert.equal(done.resultHistory[0].superseded, true);
  assert.equal(done.resultHistory[1].verification, null);
  assert.equal(packet.body, "New run");
  const messages = await readMessages(root, { ...common, toAgentId: "codex" });
  assert.ok(messages.some(m => m.body.includes("New run")));
  assert.ok(!messages.some(m => /Old check|Old question/.test(m.body)));
  const { task: reopened } = await addTaskInstruction(root, { ...common, expectedRevision: done.revision,
    requestId: "another", body: "Verify again" });
  const third = await claimTask(root, { ...common, agentId: "claude", expectedRevision: reopened.revision });
  const { task: partial } = await updateTask(root, { ...common, expectedRevision: third.revision, verification: "Old check" });
  assert.equal(partial.summary, null);
  const { task: result } = await updateTask(root, { ...common, expectedRevision: partial.revision, status: "completed",
    summary: "Final result" });
  assert.equal(result.verification, "Old check", "an explicit new check survives later updates even with identical text");
});

test("an old claim keeps its handoff on transfer and an explicit repeat across partial reports", async t => {
  const { root, task, input } = await continuationFixture(t);
  const base = { project: "demo", taskId: task.id };
  const run = await claimTask(root, { ...base, expectedRevision: task.revision, agentId: "codex" });
  const first = (await updateTask(root, { ...base, expectedRevision: run.revision, status: "blocked",
    summary: "Earlier", verification: "Passed" })).task;
  const queued = (await queueTaskContinuation(root, { ...input, expectedRevision: first.revision })).task;
  const retry = await claimTask(root, { ...base, expectedRevision: queued.revision, agentId: "claude" });
  await withProjectLock(root, "demo", state => { delete state.tasks[0].resultOrigin; });
  const change = async (task, fields) => (await updateTask(root, { ...base, expectedRevision: task.revision, ...fields })).task;
  const routed = await change(retry, { replyToAgentId: "codex" });
  assert.equal(routed.verification, "Passed");
  assert.doesNotMatch((await readMessages(root, { ...base, toAgentId: "codex" }))[0].body, /Earlier|Passed/);
  const partial = await change(routed, { verification: "Passed" });
  assert.equal(partial.summary, null);
  assert.deepEqual(unconfirmedResultFields(partial), ["summary"]);
  const review = await change(partial, { status: "awaiting_review", summary: "Earlier" });
  const transferred = await change(review, { replyToAgentId: null });
  assert.deepEqual(unconfirmedResultFields(transferred), []);
  const final = await updateTask(root, { ...base, expectedRevision: transferred.revision, status: "completed" });
  assert.equal(final.packet.body, "Earlier\n\nVerification: Passed");
  assert.deepEqual(unconfirmedResultFields(final.task), []);
  assert.deepEqual(final.task.resultHistory[0], { ...first.resultHistory[0], superseded: true });
});

test("a legacy partial update does not lose new text or publish inherited fields on settlement", async t => {
  const { root, task, input } = await continuationFixture(t);
  const base = { project: "demo", taskId: task.id };
  const run = await claimTask(root, { ...base, expectedRevision: task.revision, agentId: "codex" });
  const first = (await updateTask(root, { ...base, expectedRevision: run.revision, status: "blocked",
    summary: "First", verification: "Previous check", nextAction: "Previous question" })).task;
  const queued = (await queueTaskContinuation(root, { ...input, expectedRevision: first.revision })).task;
  const retry = await claimTask(root, { ...base, expectedRevision: queued.revision, agentId: "claude" });
  // R191 writes the new field but cannot update the claim's provenance.
  await withProjectLock(root, "demo", state => {
    state.tasks[0].summary = "Latest";
    state.tasks[0].revision++;
  });
  const report = await updateTask(root, { ...base, expectedRevision: retry.revision + 1, status: "awaiting_review" });
  assert.deepEqual(unconfirmedResultFields(report.task), ["verification", "nextAction"]);
  const done = await updateTask(root, { ...base, expectedRevision: report.task.revision, status: "completed",
    nextAction: "Previous question" });
  assert.equal(done.packet.body, "Latest");
  assert.equal(done.task.nextAction, "Previous question");
  assert.equal(done.task.verification, null);
  assert.deepEqual(unconfirmedResultFields(done.task), ["verification"]);
  assert.equal(done.task.resultHistory[0].verification, "Previous check");
  assert.equal(done.task.resultHistory[1].summary, "Latest");
});

test("continuing an interrupted next attempt keeps the previous result attached to its original execution", async (t) => {
  const { root, task, input, codex } = await continuationFixture(t, { maxAttempts: 3 });
  const first = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  const blocked = (await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: first.revision,
    status: "blocked", summary: "Only the first execution produced this result.", verification: "First execution evidence." })).task;
  const previousResult = blocked.resultHistory[0];
  const queued = await queueTaskContinuation(root, { ...input, expectedRevision: blocked.revision });
  const missingPid = 2147483647;
  const originalKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== missingPid) return originalKill(pid, signal);
    throw Object.assign(new Error("Synthetic interrupted worker"), { code: "ESRCH" });
  });
  const second = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: queued.task.revision,
    agentId: "claude", runnerPid: missingPid });
  assert.equal(second.attempts, 2);
  assert.equal(second.execution.agentId, "claude");
  assert.equal(second.summary, previousResult.summary);
  const continued = await queueTaskContinuation(root, { ...input, requestId: "continue-after-interruption",
    expectedRevision: second.revision, targetAgentId: codex.agentId, expectedAgentRevision: codex.revision });
  assert.equal(continued.recovered, true);
  assert.deepEqual(continued.task.resultHistory, [{ ...previousResult, superseded: true }]);
  const handoff = await getTaskHandoff(root, "demo", task.id);
  assert.equal(handoff.latestResult.superseded, true);
  assert.equal(handoff.latestResult.attempt, first.attempts);
  assert.equal(handoff.latestResult.execution.agentId, "codex");
  assert.equal(handoff.latestResult.execution.startedAt, first.execution.startedAt);
  assert.equal(handoff.latestResult.summary, previousResult.summary);
});

test("continuation rejects stale selection and live, unknown, completed or waiting execution without writes", async (t) => {
  const { root, task, statePath, input, codex } = await continuationFixture(t);
  const initial = JSON.parse(await readFile(statePath));
  const check = async (change, code, request = input) => {
    const state = structuredClone(initial);
    change(state, state.tasks.find((item) => item.id === task.id));
    await writeFile(statePath, JSON.stringify(state));
    const before = await readFile(statePath);
    await assert.rejects(queueTaskContinuation(root, request), { code });
    assert.deepEqual(await readFile(statePath), before);
  };
  for (const status of ["completed", "cancelled", "awaiting_review", "waiting_on_implementation"]) {
    await check((_, current) => { current.status = status; }, "task_not_continuable");
  }
  for (const status of ["pending", "blocked", "in_progress"]) {
    for (const owner of ["runnerPid", "workerPid"]) {
      await check((_, current) => { current.status = status; current.run = { [owner]: process.pid }; }, "execution_running");
    }
  }
  await check((_, current) => { current.status = "in_progress"; current.run = null; }, "execution_unknown");
  await check((_, current) => { current.revision += 1; }, "task_revision_conflict");
  await check((state) => { state.agents.find((agent) => agent.agentId === "claude").revision += 1; }, "agent_revision_conflict");
  await check((state) => { state.agents.find((agent) => agent.agentId === "claude").lastSeenAt = "2020-01-01T00:00:00.000Z"; }, "agent_not_eligible");
  await check(() => {}, "agent_not_eligible", { ...input, targetAgentId: "unregistered" });
  await check((state, current) => { state.tasks.push({ ...current, id: "active-sibling", status: "blocked", run: { runnerPid: process.pid } }); }, "workflow_busy");
  await check((state, current) => { state.tasks.push({ ...current, id: "unknown-sibling", status: "in_progress", run: null }); }, "workflow_busy");
  await check(() => {}, "invalid_continuation_request", { ...input, resetAttempts: true });
  await check(() => {}, "invalid_continuation_request", { ...input, allowAdditionalAttempt: "yes" });
  await check(() => {}, "invalid_continuation_request", { ...input, expectedAgentRevision: undefined });
  await check(() => {}, "invalid_continuation_request", { ...input, body: " " });
  await check(() => {}, "invalid_continuation_request", { ...input, body: "x".repeat(4001) });
  const asReview = (state, current) => {
    current.status = "blocked";
    current.kind = "review";
    current.parentTaskId = "implementation";
    current.dependsOnTaskId = "implementation";
    current.implementationPacketId = "latest-result";
    current.requireCrossReview = true;
    state.tasks.push({ id: "implementation", status: "completed", lastPacketId: "latest-result", execution: { agentType: "codex" } });
  };
  await check(asReview, "agent_not_eligible", { ...input, targetAgentId: codex.agentId, expectedAgentRevision: codex.revision });
  await check((state, current) => { asReview(state, current); state.tasks.at(-1).status = "blocked"; }, "implementation_not_ready");
  await check((state, current) => { asReview(state, current); current.implementationPacketId = "stale-result"; }, "review_not_current");
  await check((state, current) => { asReview(state, current); state.tasks.at(-1).execution = null; }, "missing_execution_metadata");
});

test("continuation rechecks process ownership after a read and atomically recovers only the selected interrupted task", async (t) => {
  const { root, task, statePath, input } = await continuationFixture(t);
  const pid = 2147483647;
  const startedAt = "2020-01-01T10:00:00.000Z";
  const updatedAt = "2020-01-01T10:02:00.000Z";
  const initial = JSON.parse(await readFile(statePath));
  const current = initial.tasks.find((item) => item.id === task.id);
  Object.assign(current, { status: "in_progress", attempts: 1, assignedAgentId: "codex",
    execution: { agentId: "codex", agentType: "codex", runtime: "cli", model: "gpt-5.5", attempt: 1, startedAt },
    run: { runnerPid: pid, workerPid: null, startedAt },
    progress: { schemaVersion: 1, startedAt, updatedAt, stage: "tool_use", elapsedMs: 120000, events: [{ sequence: 1, at: updatedAt, category: "read" }] },
  });
  initial.tasks.push({ ...structuredClone(current), id: "other-interruption", workflowId: "other-workflow" });
  await writeFile(statePath, JSON.stringify(initial));
  let alive = false;
  t.mock.method(process, "kill", (value) => {
    assert.equal(value, pid);
    if (alive) return true;
    throw Object.assign(new Error("Synthetic missing process"), { code: "ESRCH" });
  });
  assert.equal((await getTaskContinuationOptions(root, "demo", task.id)).allowed, true);
  alive = true;
  const before = await readFile(statePath);
  await assert.rejects(queueTaskContinuation(root, input), { code: "execution_running" });
  assert.deepEqual(await readFile(statePath), before);
  alive = false;
  const recovered = await queueTaskContinuation(root, input);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.task.status, "pending");
  assert.equal(recovered.task.run, null);
  assert.equal(recovered.task.attempts, 1);
  assert.equal(recovered.task.maxAttempts, 2);
  assert.deepEqual(recovered.task.execution, current.execution);
  assert.equal(recovered.task.progress.stage, "interrupted");
  assert.equal(recovered.task.progress.updatedAt, updatedAt);
  assert.equal(recovered.task.progress.elapsedMs, 120000);
  const after = JSON.parse(await readFile(statePath));
  assert.equal(after.revision, initial.revision + 1);
  assert.deepEqual(after.tasks.find((item) => item.id === "other-interruption"), initial.tasks.find((item) => item.id === "other-interruption"));
});

test("continuation receipt and instruction limits reject new requests without discarding old idempotency keys", async (t) => {
  const { root, task, statePath, input } = await continuationFixture(t);
  const first = await queueTaskContinuation(root, input);
  const state = JSON.parse(await readFile(statePath));
  const current = state.tasks.find((item) => item.id === task.id);
  current.continuationRequests = Array.from({ length: 40 }, (_, index) => index ? { ...first.task.continuationRequests[0], requestId: `earlier-${index}` } : first.task.continuationRequests[0]);
  await writeFile(statePath, JSON.stringify(state));
  const before = await readFile(statePath);
  assert.equal((await getTaskContinuationOptions(root, "demo", task.id)).reason, "continuation_request_limit");
  await assert.rejects(queueTaskContinuation(root, { ...input, requestId: "overflow", expectedRevision: current.revision }), { code: "continuation_request_limit" });
  assert.equal((await queueTaskContinuation(root, input)).duplicate, true);
  assert.deepEqual(await readFile(statePath), before);
  current.continuationRequests = first.task.continuationRequests;
  current.instructions = Array.from({ length: 32 }, (_, index) => ({ requestId: `instruction-${index}`, body: "Retain this constraint.", status: "queued" }));
  await writeFile(statePath, JSON.stringify(state));
  const full = await readFile(statePath);
  await assert.rejects(queueTaskContinuation(root, { ...input, requestId: "instruction-0", expectedRevision: current.revision, body: "A different request with an existing instruction id." }), { code: "instruction_request_conflict" });
  assert.deepEqual(await readFile(statePath), full);
  await assert.rejects(queueTaskContinuation(root, { ...input, requestId: "with-body", expectedRevision: current.revision, body: "A new constraint." }), { code: "instruction_limit_reached" });
  assert.deepEqual(await readFile(statePath), full);
  const noBody = await queueTaskContinuation(root, { ...input, requestId: "without-body", expectedRevision: current.revision });
  assert.equal(noBody.task.instructions.length, 32);
  assert.equal(noBody.task.continuationRequests.length, 2);
});

for (const maxAttempts of [1, 3]) {
  test(`implementation continuation refreshes a blocked review without authorizing it (attempt budget ${maxAttempts})`, async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-continuation-review-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const implementer = await registerAgent(root, { project: "demo", agentId: "implementer", agentType: "codex", runtime: "cli", model: "implementation-model" });
    const reviewer = await registerAgent(root, { project: "demo", agentId: "reviewer", agentType: "claude", runtime: "cli", model: "review-model" });
    const controller = await registerAgent(root, { project: "demo", agentId: "controller", agentType: "codex", runtime: "desktop" });
    const workflow = await createWorkflow(root, {
      project: "demo", title: "Resume after exhausted review rounds", goal: "Keep implementation and review authorizations separate.",
      implementationAgentId: implementer.agentId, reviewAgentId: reviewer.agentId, requireCrossReview: true, maxAttempts, maxReviewRounds: 1,
      replyToAgentId: controller.agentId,
    });
    const claim = (task, agent) => claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: agent.agentId });
    const finish = (task, summary, extra = {}) => updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "completed", summary, ...extra });
    const initial = await finish(await claim(workflow.implementation, implementer), "Initial implementation");
    const rejected = await finish(await claim(initial.activatedReview, reviewer), "The first implementation needs changes", {
      reviewDecision: "changes_requested", verification: "Findings apply only to the first implementation packet.",
    });
    const parent = await getTask(root, "demo", workflow.implementation.id);
    assert.equal(parent.status, "blocked");
    assert.equal(parent.revision, initial.task.revision + 2, "the pending and blocked transitions each advance the revision");
    const blockedReceipts = (await readMessages(root, { project: "demo", taskId: parent.id, toAgentId: controller.agentId }))
      .filter(message => message.taskStatus === "blocked");
    assert.equal(blockedReceipts.length, 1);
    assert.equal(blockedReceipts[0].taskRevision, parent.revision);
    assert.ok(Date.parse(blockedReceipts[0].createdAt) >= Date.parse(parent.updatedAt));
    assert.equal(rejected.task.status, "blocked");
    assert.equal(rejected.packet.parentId, initial.packet.id);
    const statePath = path.join(root, "demo", "workflow-state.json");
    const before = JSON.parse(await readFile(statePath));
    const queued = await queueTaskContinuation(root, {
      project: "demo", taskId: parent.id, expectedRevision: parent.revision, requestId: "continue-implementation",
      targetAgentId: implementer.agentId, expectedAgentRevision: implementer.revision, allowAdditionalAttempt: maxAttempts === 1,
    });
    assert.deepEqual(await getTask(root, "demo", rejected.task.id), rejected.task);
    const newer = await finish(await claim(queued.task, implementer), "Implementation with the review findings addressed");
    const currentReview = await getTask(root, "demo", rejected.task.id);
    assert.notEqual(newer.packet.id, initial.packet.id);
    assert.equal(currentReview.status, "blocked");
    assert.equal(currentReview.dependsOnTaskId, parent.id);
    assert.equal(currentReview.implementationPacketId, newer.packet.id);
    assert.equal(currentReview.lastPacketId, null);
    assert.equal(currentReview.reviewDecision, null);
    for (const key of ["attempts", "maxAttempts", "maxReviewRounds", "reviewAttempts", "execution", "summary", "verification"]) {
      assert.deepEqual(currentReview[key], rejected.task[key], key);
    }
    assert.deepEqual(currentReview.resultHistory, [{ ...rejected.task.resultHistory[0], superseded: true }]);
    assert.equal(currentReview.resultHistory[0].implementationPacketId, initial.packet.id);
    const after = JSON.parse(await readFile(statePath));
    assert.deepEqual(after.packets.filter((packet) => before.packets.some((old) => old.id === packet.id)), before.packets);
    assert.deepEqual(after.messages.filter((message) => message.event === "review_ready"), before.messages.filter((message) => message.event === "review_ready"));
    assert.equal((await getNextWork(root, { project: "demo", agentId: reviewer.agentId })).tasks.length, 0);
    const options = await getTaskContinuationOptions(root, "demo", currentReview.id);
    assert.equal(options.allowed, true);
    assert.equal(options.requiresAdditionalAttempt, maxAttempts === 1);
    const reviewRequest = {
      project: "demo", taskId: currentReview.id, expectedRevision: currentReview.revision, requestId: "continue-review",
      targetAgentId: reviewer.agentId, expectedAgentRevision: reviewer.revision, body: "Review the new implementation result.",
    };
    if (options.requiresAdditionalAttempt) {
      const bytes = await readFile(statePath);
      await assert.rejects(queueTaskContinuation(root, reviewRequest), { code: "attempt_budget_exhausted" });
      assert.deepEqual(await readFile(statePath), bytes);
    }
    const reviewQueued = await queueTaskContinuation(root, { ...reviewRequest, allowAdditionalAttempt: options.requiresAdditionalAttempt });
    assert.equal(reviewQueued.task.status, "pending");
    assert.equal(reviewQueued.task.attempts, 1);
    assert.equal(reviewQueued.task.maxAttempts, Math.max(maxAttempts, 2));
    assert.equal(reviewQueued.task.maxReviewRounds, 1);
    const approved = await finish(await claim(reviewQueued.task, reviewer), "The new implementation is approved", { reviewDecision: "approved" });
    assert.equal(approved.packet.parentId, newer.packet.id);
    assert.equal(approved.task.attempts, 2);
    assert.equal(approved.task.maxReviewRounds, 1);
    assert.deepEqual(approved.task.reviewAttempts[0], rejected.task.reviewAttempts[0]);
    if (maxAttempts === 3) {
      const reopened = await addTaskInstruction(root, {
        project: "demo", taskId: parent.id, expectedRevision: newer.task.revision,
        requestId: "implementation-followup", body: "Address one more implementation requirement.",
      });
      assert.equal((await getTask(root, "demo", currentReview.id)).status, "waiting_on_implementation");
      const final = await finish(await claim(reopened.task, implementer), "Follow-up implementation result");
      assert.equal(final.activatedReview.implementationPacketId, final.packet.id);
      assert.equal(final.activatedReview.status, "blocked");
      assert.equal(final.activatedReview.maxReviewRounds, 1);
      assert.equal(final.activatedReview.attempts, 2);
      assert.equal(final.activatedReview.maxAttempts, 3);
      assert.equal((await getNextWork(root, { project: "demo", agentId: reviewer.agentId })).tasks.length, 0);
    }
  });
}

test("only the finishing runner can release a blocked attempt, and a live worker keeps its lease", async (t) => {
  const { root, task, statePath, input } = await continuationFixture(t);
  const workerPid = 2147483647;
  t.mock.method(process, "kill", (pid) => {
    if (pid === workerPid) throw Object.assign(new Error("Synthetic exited worker"), { code: "ESRCH" });
    assert.equal(pid, process.pid);
    return true;
  });
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex", runnerPid: process.pid });
  await recordTaskRun(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision, runnerPid: process.pid, workerPid });
  const completion = { project: "demo", taskId: task.id, expectedRevision: claimed.revision, status: "blocked", summary: "The worker completed and needs input.", finishedRunnerPid: process.pid };
  const before = await readFile(statePath);
  await assert.rejects(updateTask(root, { ...completion, finishedRunnerPid: workerPid }), /Finished task runner lease is stale/);
  await assert.rejects(updateTask(root, { ...completion, status: "in_progress" }), /Finished task runner lease is stale/);
  await assert.rejects(updateTask(root, { ...completion, expectedRevision: task.revision }), /revision conflict/);
  assert.deepEqual(await readFile(statePath), before);
  const finished = (await updateTask(root, completion)).task;
  assert.equal(finished.status, "blocked");
  assert.equal(finished.run, null);
  assert.deepEqual(finished.execution, claimed.execution);
  assert.equal(finished.attempts, claimed.attempts);
  assert.equal(finished.maxAttempts, claimed.maxAttempts);
  assert.equal((await getTaskContinuationOptions(root, "demo", task.id)).allowed, true);
  const queued = await queueTaskContinuation(root, { ...input, expectedRevision: finished.revision });
  const next = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: queued.task.revision, agentId: "claude", runnerPid: process.pid });
  await recordTaskRun(root, { project: "demo", taskId: task.id, expectedRevision: next.revision, runnerPid: process.pid, workerPid: process.pid });
  const live = (await updateTask(root, { ...completion, expectedRevision: next.revision })).task;
  assert.equal(live.status, "blocked");
  assert.equal(live.run.workerPid, process.pid);
  assert.equal(live.run.runnerPid, process.pid);
  assert.equal((await getTaskContinuationOptions(root, "demo", task.id)).reason, "execution_running");
  const retained = await readFile(statePath);
  await assert.rejects(updateTask(root, { ...completion, expectedRevision: live.revision }), /Finished task runner lease is stale/);
  assert.deepEqual(await readFile(statePath), retained);
});

test("the current owner receives only selected instructions without changing the lease and can finish the same attempt", async (t) => {
  const { root, task, statePath } = await continuationFixture(t, { maxAttempts: 1 });
  const initial = await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
    requestId: "initial", body: "Retain the original constraint." });
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: initial.task.revision,
    agentId: "codex", runnerPid: process.pid });
  const lease = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: claimed.revision,
    attempt: claimed.attempts, runnerPid: process.pid };
  await recordTaskRun(root, { ...lease, beforeSnapshot: "a".repeat(64) });
  await recordTaskProgress(root, { ...lease, progress: progressSnapshot({ checkpoint: {
    sequence: 1, at: new Date().toISOString(), summary: "A useful checkpoint.", verification: "Local inspection only.", nextAction: "Finish this attempt.",
  } }) });
  for (const requestId of ["first", "second"]) {
    await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
      requestId, body: `Handle the ${requestId} follow-up.` });
  }
  const other = await createTask(root, { project: "demo", title: "Unrelated task", goal: "Preserve this task." });
  await addTaskInstruction(root, { project: "demo", taskId: other.id, expectedRevision: other.revision,
    requestId: "first", body: "This same instruction ID belongs to another task." });
  await sendMessage(root, { project: "demo", fromAgentId: "claude", toAgentId: "codex", taskId: task.id,
    body: "Receiving instructions must not acknowledge this separate message." });
  const before = JSON.parse(await readFile(statePath));
  const previous = before.tasks.find((item) => item.id === task.id);
  const request = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: claimed.revision,
    expectedAttempt: claimed.attempts, instructionIds: ["initial", "first", "first"] };
  const startedAt = Date.now();
  const received = await receiveTaskInstructions(root, request);
  assert.equal(received.duplicate, false);
  assert.deepEqual(received.instructions.map((instruction) => instruction.requestId), ["initial", "first"]);
  assert.deepEqual(received.task.instructions[0], previous.instructions[0]);
  const first = received.task.instructions.find((instruction) => instruction.requestId === "first");
  assert.equal(first.status, "received");
  assert.equal(first.receivedAttempt, claimed.attempts);
  assert.equal(first.receivedBy, "codex");
  assert.equal(first.receivedExecutionStartedAt, claimed.execution.startedAt);
  assert.ok(Date.parse(first.receivedAt) >= startedAt && Date.parse(first.receivedAt) <= Date.now());
  assert.deepEqual(received.task.instructions[2], previous.instructions[2]);
  assert.equal(received.task.instructions[2].status, "queued");
  assert.deepEqual({ ...received.task, instructions: previous.instructions, updatedAt: previous.updatedAt }, previous);
  const after = JSON.parse(await readFile(statePath));
  for (const key of ["agents", "messages", "packets"]) assert.deepEqual(after[key], before[key]);
  assert.deepEqual(after.tasks.filter((item) => item.id !== task.id), before.tasks.filter((item) => item.id !== task.id));
  const handoff = await getTaskHandoff(root, "demo", task.id);
  assert.equal(handoff.instructions.find((instruction) => instruction.requestId === "first").group, "received_current_attempt");
  const bytes = await readFile(statePath);
  const duplicate = await receiveTaskInstructions(root, request);
  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(duplicate.instructions, received.instructions);
  assert.deepEqual(await readFile(statePath), bytes);
  const remaining = await receiveTaskInstructions(root, { ...request, instructionIds: ["second"] });
  assert.equal(remaining.duplicate, false);
  const completed = await updateTask(root, { ...lease, status: "completed", summary: "Both follow-ups were handled in the current attempt." });
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.task.attempts, claimed.attempts);
  assert.equal(completed.task.maxAttempts, previous.maxAttempts);
  assert.equal(completed.packet.kind, "implementation_result");
  const completedBytes = await readFile(statePath);
  await assert.rejects(receiveTaskInstructions(root, { ...request, expectedRevision: completed.task.revision }), /currently assigned.*in-progress/);
  assert.deepEqual(await readFile(statePath), completedBytes);
});

test("receiving a known instruction commutes with a concurrent human addition without receiving the new instruction", async (t) => {
  const { root, task, statePath } = await continuationFixture(t);
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
    requestId: "known", body: "This instruction has been read by the current owner." });
  const request = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: claimed.revision,
    expectedAttempt: claimed.attempts, instructionIds: ["known"] };
  const before = JSON.parse(await readFile(statePath));
  const results = await Promise.allSettled([
    addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
      requestId: "concurrent", body: "A new instruction the owner has not read yet." }),
    receiveTaskInstructions(root, request),
  ]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled"]);
  const current = await getTask(root, "demo", task.id);
  assert.equal(current.revision, claimed.revision);
  assert.equal(current.attempts, claimed.attempts);
  assert.equal(current.maxAttempts, before.tasks.find((item) => item.id === task.id).maxAttempts);
  assert.equal(current.instructions.find((instruction) => instruction.requestId === "known").status, "received");
  assert.equal(current.instructions.find((instruction) => instruction.requestId === "concurrent").status, "queued");
  const bytes = await readFile(statePath);
  assert.equal((await receiveTaskInstructions(root, request)).duplicate, true);
  assert.deepEqual(await readFile(statePath), bytes);
  const deferred = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
    status: "completed", summary: "The unseen concurrent instruction must still defer completion." });
  assert.equal(deferred.task.status, "pending");
  assert.equal(deferred.packet, null);
});

test("instruction receipt rejects stale claims, mismatched owners and invalid ID selections without writes", async (t) => {
  const { root, task, statePath } = await continuationFixture(t);
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
    requestId: "queued", body: "Keep this instruction queued on rejected receipt." });
  const request = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: claimed.revision,
    expectedAttempt: claimed.attempts, instructionIds: ["queued"] };
  const bytes = await readFile(statePath);
  for (const [changed, error] of [
    [{ agentId: "claude" }, /currently assigned/],
    [{ expectedRevision: claimed.revision - 1 }, /revision conflict/],
    [{ expectedAttempt: claimed.attempts + 1 }, /attempt conflict/],
    [{ expectedRevision: undefined }, /revision and attempt are required/],
    [{ expectedAttempt: undefined }, /revision and attempt are required/],
    [{ instructionIds: [] }, /between 1 and 32/],
    [{ instructionIds: Array.from({ length: 33 }, (_, index) => `request-${index}`) }, /between 1 and 32/],
    [{ instructionIds: "queued" }, /between 1 and 32/],
    [{ instructionIds: ["../invalid"] }, /instruction ID/],
    [{ instructionIds: ["x".repeat(1000)] }, /instruction ID/],
    [{ instructionIds: ["queued", "missing"] }, /does not exist on this task/],
  ]) {
    await assert.rejects(receiveTaskInstructions(root, { ...request, ...changed }), error);
    assert.deepEqual(await readFile(statePath), bytes);
  }
  const initial = JSON.parse(bytes);
  for (const change of [
    (current) => { current.assignedAgentId = "claude"; },
    (current) => { current.execution.agentId = "claude"; },
    (current) => { current.execution.attempt += 1; },
    (current) => { current.status = "blocked"; },
  ]) {
    const state = structuredClone(initial);
    change(state.tasks.find((item) => item.id === task.id));
    await writeFile(statePath, JSON.stringify(state));
    const before = await readFile(statePath);
    await assert.rejects(receiveTaskInstructions(root, request), /currently assigned|attempt conflict/);
    assert.deepEqual(await readFile(statePath), before);
  }
});

for (const resetAttempts of [false, true]) {
  test(`instruction receipt rejects a previous claim even when attempt numbers ${resetAttempts ? "are reused" : "advance"}`, async (t) => {
    const { root, task, statePath } = await continuationFixture(t, { maxAttempts: 3 });
    const first = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
    await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: first.revision,
      requestId: "previous", body: "This instruction was received in the earlier claim." });
    const request = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: first.revision,
      expectedAttempt: first.attempts, instructionIds: ["previous"] };
    const received = await receiveTaskInstructions(root, request);
    const stopped = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: first.revision,
      status: "blocked", summary: "The first claim stopped." });
    const pending = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: stopped.task.revision,
      status: "pending", resetAttempts });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const next = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: pending.task.revision, agentId: "codex" });
    assert.equal(next.attempts, resetAttempts ? first.attempts : first.attempts + 1);
    assert.notEqual(next.execution.startedAt, first.execution.startedAt);
    await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: next.revision,
      requestId: "current", body: "Only this new instruction belongs to the current claim." });
    const currentRequest = { ...request, expectedRevision: next.revision, expectedAttempt: next.attempts };
    const bytes = await readFile(statePath);
    await assert.rejects(receiveTaskInstructions(root, { ...currentRequest, instructionIds: ["current", "previous"] }), /different attempt or agent/);
    assert.deepEqual(await readFile(statePath), bytes);
    const current = await receiveTaskInstructions(root, { ...currentRequest, instructionIds: ["current"] });
    assert.deepEqual(current.task.instructions[0], received.task.instructions[0]);
    assert.equal(current.task.instructions[1].receivedExecutionStartedAt, next.execution.startedAt);
    const handoff = await getTaskHandoff(root, "demo", task.id);
    assert.equal(handoff.instructions[0].group, "received_previous_attempt");
    assert.equal(handoff.instructions[1].group, "received_current_attempt");
  });
}

test("instruction receipt accepts the full bounded set and replays it without another write", async (t) => {
  const { root, task, statePath } = await continuationFixture(t);
  const claimed = await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  const instructionIds = Array.from({ length: 32 }, (_, index) => `instruction-${index}`);
  for (const requestId of instructionIds) {
    await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claimed.revision,
      requestId, body: `Receive ${requestId} in this attempt.` });
  }
  const request = { project: "demo", taskId: task.id, agentId: "codex", expectedRevision: claimed.revision,
    expectedAttempt: claimed.attempts, instructionIds };
  const received = await receiveTaskInstructions(root, request);
  assert.equal(received.duplicate, false);
  assert.equal(received.instructions.length, 32);
  assert.ok(received.instructions.every((instruction) => instruction.status === "received" && instruction.receivedBy === "codex"
    && instruction.receivedAttempt === claimed.attempts && instruction.receivedExecutionStartedAt === claimed.execution.startedAt));
  const bytes = await readFile(statePath);
  assert.equal((await receiveTaskInstructions(root, request)).duplicate, true);
  assert.deepEqual(await readFile(statePath), bytes);
});
