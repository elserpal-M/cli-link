import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addTaskInstruction, claimTask, createTask, getTask, getTaskHandoff, queueTaskContinuation,
  registerAgent, updateTask } from "../src/workflow.mjs";
import { handoffBlocksRecovery } from "../src/codex-handoff-recovery.mjs";

async function blockedTask(external) {
  const root = await mkdtemp(path.join(os.tmpdir(), "handoff-blocked-"));
  const project = "fixture", agentId = "window", terminalId = randomUUID(), runId = randomUUID();
  const terminalRun = { agentType: "codex", agentId, terminalId, runId, runnerPid: 701, workerPid: 702 };
  const folder = path.join(root, ".runtime", "terminals", project);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, terminalId + ".json"), JSON.stringify({ schemaVersion: 1, project, id: terminalId,
    agentType: "codex", agentId, runId, status: "running", runnerPid: 701, cliPid: 702,
    nativeSessionId: randomUUID(), ...(external && { handoffOwner: "codex-relay" }) }));
  const agent = await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  const task = await createTask(root, { project, title: "Fixture", goal: "Test continuation", targetAgentId: agentId });
  const claim = await claimTask(root, { project, taskId: task.id, agentId, expectedRevision: task.revision }, { terminalRun });
  const { task: blocked } = await updateTask(root, { project, taskId: task.id, expectedRevision: claim.revision, status: "blocked" });
  const input = { project, taskId: task.id, expectedRevision: blocked.revision };
  const resume = deps => queueTaskContinuation(root, { ...input, requestId: randomUUID(), targetAgentId: agentId,
    expectedAgentRevision: agent.revision, allowAdditionalAttempt: true }, deps);
  return { root, input, blocked, resume };
}

const running = { isAlive: () => true, readProcessStartTimes: async () => [] };
const stopped = { ...running, isAlive: () => false };

test("blocking an external handoff holds the claim across requeue, reopen and same-run continuation", async () => {
  const { root, input, blocked, resume } = await blockedTask(true);
  const held = { code: "handoff_review_required" };
  for (const deps of [running, stopped]) {
    const view = await getTaskHandoff(root, input.project, input.taskId, deps);
    assert.equal(view.autoHandoff.reason, "external_handoff");
    assert.equal(view.continuation.reason, held.code);
    assert.equal(view.continuation.resumeCurrentAttempt, undefined);
    await assert.rejects(resume(deps), held);
  }
  await assert.rejects(updateTask(root, { ...input, status: "pending" }, { processObservationDeps: stopped }), held);
  await assert.rejects(addTaskInstruction(root, { ...input, requestId: randomUUID(), body: "Reopen" }), held);
  assert.deepEqual(await getTask(root, input.project, input.taskId), blocked);
  const { task } = await updateTask(root, { ...input, status: "cancelled" });
  assert.equal(await handoffBlocksRecovery(root, task), false);
});

test("ordinary blocked native work can still resume on the exact same run and attempt", async () => {
  const { blocked, resume } = await blockedTask(false);
  const result = await resume(running);
  assert.equal(result.resumedCurrentAttempt, true);
  assert.deepEqual(result.task.run, blocked.run);
  assert.equal(result.task.attempts, blocked.attempts);
});
