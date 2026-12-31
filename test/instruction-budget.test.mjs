import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addTaskInstruction, claimTask, createTask, getTask, receiveTaskInstructions, registerAgent, updateTask } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-instruction-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "fixture";
  await registerAgent(root, { project, agentId: "author", agentType: "codex", runtime: "external" });
  const created = await createTask(root, { project, taskId: "same-attempt", title: "Preserve the current run", goal: "Synthetic handoff", maxAttempts: 1, targetAgentId: "author" });
  const task = await claimTask(root, { project, taskId: created.id, expectedRevision: created.revision, agentId: "author" });
  return { root, project, task, request: { project, taskId: task.id, expectedRevision: task.revision }, statePath: path.join(root, project, "workflow-state.json") };
}

test("a budget-preserving handoff is received and completed in the original attempt", async t => {
  const f = await fixture(t);
  const input = { ...f.request, requestId: "handoff", body: "Read the new controller binding.", preserveAttemptBudget: true };
  const added = await addTaskInstruction(f.root, input);
  assert.equal(added.task.maxAttempts, 1);
  assert.equal(added.task.attempts, 1);
  assert.equal(added.task.revision, f.task.revision);
  assert.deepEqual(added.task.execution, f.task.execution);
  const bytes = await readFile(f.statePath);
  assert.equal((await addTaskInstruction(f.root, input)).duplicate, true);
  assert.deepEqual(await readFile(f.statePath), bytes);
  await assert.rejects(addTaskInstruction(f.root, { ...input, preserveAttemptBudget: false }), /different attempt budget policy/);
  assert.deepEqual(await readFile(f.statePath), bytes);
  await receiveTaskInstructions(f.root, { ...f.request, agentId: "author", expectedAttempt: 1, instructionIds: ["handoff"] });
  const completed = await updateTask(f.root, { ...f.request, status: "completed", summary: "The handoff was incorporated." });
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.task.attempts, 1);
  assert.equal(completed.task.maxAttempts, 1);
});

test("a controller cannot lower a limit below a spent attempt or change completed history", async t => {
  const f = await fixture(t);
  await addTaskInstruction(f.root, { ...f.request, requestId: "another-attempt", body: "Authorize one more attempt." });
  const blocked = (await updateTask(f.root, { ...f.request, status: "blocked" })).task;
  const pending = (await updateTask(f.root, { ...f.request, expectedRevision: blocked.revision, status: "pending" })).task;
  const second = await claimTask(f.root, { ...f.request, expectedRevision: pending.revision, agentId: "author" });
  assert.equal(second.attempts, 2);
  const bytes = await readFile(f.statePath);
  await assert.rejects(updateTask(f.root, { ...f.request, expectedRevision: second.revision, maxAttempts: 1 }), /discarding attempts/);
  assert.deepEqual(await readFile(f.statePath), bytes);
  const finished = (await updateTask(f.root, { ...f.request, expectedRevision: second.revision, status: "completed" })).task;
  assert.equal(finished.status, "completed");
  await assert.rejects(updateTask(f.root, { ...f.request, expectedRevision: finished.revision, maxAttempts: 2 }), /unfinished/);
});

test("the controller can retract an unused instruction allowance without erasing its receipt", async t => {
  const f = await fixture(t);
  const added = await addTaskInstruction(f.root, { ...f.request, requestId: "legacy-handoff", body: "Retain this receipt." });
  assert.equal(added.task.maxAttempts, 2);
  const reduced = (await updateTask(f.root, { ...f.request, maxAttempts: 1 })).task;
  assert.equal(reduced.maxAttempts, 1);
  for (const key of ["attempts", "execution", "run", "assignedAgentId", "instructions", "checkpoint", "resultHistory"])
    assert.deepEqual(reduced[key], added.task[key], key);
  const request = { ...f.request, expectedRevision: reduced.revision };
  const bytes = await readFile(f.statePath);
  for (const patch of [{ maxAttempts: 2 }, { maxAttempts: 0 }, { maxAttempts: 1.5 }, { maxAttempts: 1, resetAttempts: true }]) {
    await assert.rejects(updateTask(f.root, { ...request, ...patch }), /attempt/i);
    assert.deepEqual(await readFile(f.statePath), bytes);
  }
  await assert.rejects(updateTask(f.root, { ...f.request, maxAttempts: 1 }), /revision conflict/);
  assert.deepEqual(await readFile(f.statePath), bytes);
  assert.equal((await getTask(f.root, f.project, f.task.id)).attempts, 1);
});
