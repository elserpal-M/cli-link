import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { schedulePass } from "../src/coordinator.mjs";
import { selectInboxEvents } from "../src/channel-inbox.mjs";
import { claimTask, createWorkflow, getTask, leaseRevision, listTasks, readMessages, registerAgent, sendMessage, updateTask } from "../src/workflow.mjs";

const done = { ok: true, result: { outcome: "done", summary: "implemented", verification: "Synthetic check", reviewedSnapshot: "" } };

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-reply-transfer-"));
  const source = await mkdtemp(path.join(os.tmpdir(), "bridge-reply-source-"));
  t.after(() => Promise.all([root, source].map(dir => rm(dir, { recursive: true, force: true }))));
  const git = (...args) => assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", ...args], { encoding: "utf8" }).status, 0);
  git("init", "--quiet"); git("commit", "--allow-empty", "-m", "baseline", "--quiet");
  await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex" });
  for (const agentId of ["old-controller", "new-controller"]) await registerAgent(root, { project: "demo", agentId, agentType: "claude", runtime: "external" });
  const workflow = await createWorkflow(root, { project: "demo", title: "transfer", goal: "synthetic", cwd: source, checks: [], replyToAgentId: "old-controller" });
  return { root, taskId: workflow.implementation.id };
}

test("a reply transfer during a coordinator run keeps the worker's result and routes it to the new controller", async t => {
  const { root, taskId } = await setup(t);
  const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
    runWorker: async ({ task }) => {
      const current = await getTask(root, "demo", task.id);
      const moved = (await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: current.revision, replyToAgentId: "new-controller" })).task;
      assert.equal(moved.revision, current.revision + 1, "the transfer still takes a revision for other callers");
      assert.equal(leaseRevision(moved), current.revision);
      return done;
    },
  });
  assert.equal(result.action, "completed");
  const task = await getTask(root, "demo", taskId);
  assert.deepEqual([task.status, task.replyToAgentId], ["completed", "new-controller"]);
  const fresh = await readMessages(root, { project: "demo", toAgentId: "new-controller", taskId });
  assert.ok(fresh.some(message => message.taskStatus === "completed"));
  const old = await readMessages(root, { project: "demo", toAgentId: "old-controller", taskId });
  assert.equal(old.some(message => message.taskStatus === "completed"), false);
});

test("any other change during a coordinator run still invalidates the worker's claim", async t => {
  const { root, taskId } = await setup(t);
  const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
    runWorker: async ({ task }) => {
      const current = await getTask(root, "demo", task.id);
      await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: current.revision, replyToAgentId: "new-controller", nextAction: "changed scope" });
      return done;
    },
  });
  assert.equal(result.code, "task_changed_during_run");
  assert.equal((await getTask(root, "demo", taskId)).status, "in_progress");
});

test("only the lease holder may report at the claim revision after a transfer", async t => {
  const { root, taskId } = await setup(t);
  let claimRevision;
  await schedulePass({ root, project: "demo", execute: true, native: false }, {
    runWorker: async ({ task }) => {
      claimRevision = task.revision;
      await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, replyToAgentId: "new-controller" });
      await assert.rejects(updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claimRevision, status: "blocked" }), /revision conflict/);
      await assert.rejects(updateTask(root, { project: "demo", taskId: task.id, expectedRevision: claimRevision, status: "blocked", leaseRunnerPid: process.pid + 1 }), /revision conflict/);
      return done;
    },
  });
  assert.equal((await getTask(root, "demo", taskId)).status, "completed");
});

test("after a transfer, the old controller is no longer woken for the task's coordinator notices", async t => {
  const { root, taskId } = await setup(t);
  await registerAgent(root, { project: "demo", agentId: "executor", agentType: "claude", runtime: "external" });
  let task = await getTask(root, "demo", taskId);
  task = (await updateTask(root, { project: "demo", taskId, expectedRevision: task.revision, targetAgentId: "executor" })).task;
  task = await claimTask(root, { project: "demo", taskId, agentId: "executor", expectedRevision: task.revision });
  task = (await updateTask(root, { project: "demo", taskId, agentId: "executor", expectedRevision: task.revision, status: "blocked", needsInput: true, summary: "Which option?" })).task;
  await sendMessage(root, { project: "demo", fromAgentId: "executor", toAgentId: "old-controller", taskId, body: "direct note" });
  const events = async agentId => selectInboxEvents({ tasks: await listTasks(root, "demo"), agentId,
    messages: await readMessages(root, { project: "demo", toAgentId: agentId, includeBroadcast: false }) });
  assert.equal((await events("old-controller")).length, 2, "only the current question and direct note before the transfer");
  assert.ok((await readMessages(root, { project: "demo", toAgentId: "old-controller" }))
    .some(message => message.taskStatus === "pending" && message.status === "unread"));
  await updateTask(root, { project: "demo", taskId, expectedRevision: task.revision, replyToAgentId: "new-controller" });
  const old = await events("old-controller");
  assert.equal(old.length, 1, "only the direct note still wakes the old controller");
  const unread = await readMessages(root, { project: "demo", toAgentId: "old-controller", includeBroadcast: false });
  assert.ok(unread.some(message => message.event === "question" && message.status === "unread"), "history is kept");
  assert.ok((await events("new-controller")).length >= 1, "the new controller receives the regenerated question");
});
