#!/usr/bin/env node
// Controller-side settlement for a native executor's reported result. It runs the
// task's configured checks with the coordinator's check runner, never stops the
// executor window, and records the outcome at the task's current revision.
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDirectoryLock, isProcessAlive } from "../src/lock.mjs";
import { getTask, recordSettlementCheck, unconfirmedResultFields, updateTask } from "../src/workflow.mjs";
import { runChecks, snapshotWorkspace } from "../src/worker.mjs";

const NEXT_ACTION = {
  report_snapshot_missing: "The executor's report has no code snapshot to verify against. Ask it to report again, then explicitly continue this task.",
  checks_termination_unconfirmed: "A check process may still be running. Wait until it has exited before explicitly continuing this task.",
  workspace_changed_after_report: "The worktree changed after the executor reported. Ask it to report again, then explicitly continue this task.",
  checks_changed_workspace: "A configured check modified the worktree. Inspect the change before explicitly continuing this task.",
  verification_error: "The checks could not be run. Inspect the worktree and check configuration before explicitly continuing this task.",
  checks_failed: "Fix the failing configured checks in the executor window, then explicitly continue this task.",
};

export async function settleNativeTask(root, input, deps = {}) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.project ?? "") || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.taskId ?? "")) throw new Error("Explicit project and taskId are required.");
  const directory = path.join(path.resolve(root), ".runtime", "native-settlements", input.project);
  await mkdir(directory, { recursive: true });
  // One settlement per task at a time; a second caller fails instead of running checks twice.
  const unlock = await acquireDirectoryLock(path.join(directory, input.taskId + ".lock"), { waitMs: 0 });
  try {
    const task = await getTask(root, input.project, input.taskId);
    if (!task) throw new Error("The task does not exist.");
    if (task.status !== "awaiting_review" || task.settlement?.state !== "checks_pending" || task.execution?.runtime !== "external") {
      throw new Error(`The task is ${task.status}; only a native result awaiting checks can be settled.`);
    }
    if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) {
      throw new Error(`Task revision conflict: expected ${input.expectedRevision}, current ${task.revision}`);
    }
    // A crashed controller can release its lock while its check process survives.
    // Keep that process's lease intact until it exits before trying checks again.
    if (isProcessAlive(task.run?.workerPid)) throw new Error("The previous check process is still running; wait for it to exit before settling this task again.");
    const snapshot = task.baseCommit ? (deps.snapshotWorkspace ?? snapshotWorkspace) : async () => null;
    let before = null, after = null, checks = [], code = null;
    // Each check process is recorded on the task so an unconfirmed exit blocks continuation.
    const onSpawn = workerPid => recordSettlementCheck(root, { project: input.project, taskId: task.id,
      expectedRevision: task.revision, runnerPid: process.pid, workerPid });
    try {
      before = await snapshot(task);
      if (task.baseCommit && !task.workspaceSnapshot) code = "report_snapshot_missing";
      else if (before !== task.workspaceSnapshot && task.baseCommit) code = "workspace_changed_after_report";
      else {
        checks = await (deps.runChecks ?? runChecks)(task, deps.signal, { onSpawn });
        after = await snapshot(task);
        if (after !== before) code = "checks_changed_workspace";
      }
    } catch { code = "verification_error"; }
    if (checks.some(check => check.code === "termination_unconfirmed")) code = "checks_termination_unconfirmed";
    else if (!code && !checks.every(check => check.exitCode === 0 && check.code === "ok")) code = "checks_failed";
    const verification = [
      task.verification && !unconfirmedResultFields(task).includes("verification") ? task.verification.slice(0, 9000) : "",
      "Controller checks: " + (checks.length ? JSON.stringify(checks) : "not run"),
      code ? "Settlement: " + code : "",
      "Workspace snapshot: " + (after ?? before ?? "not recorded"),
    ].filter(Boolean).join("\n").slice(0, 12000);
    const { task: settled } = await updateTask(root, { project: input.project, taskId: task.id, expectedRevision: task.revision,
      status: code ? "blocked" : "completed", sender: task.execution.agentType, verification,
      ...(!code && after ? { workspaceSnapshot: after } : {}), nextAction: code ? NEXT_ACTION[code] : "" });
    return { project: input.project, taskId: task.id, status: settled.status, revision: settled.revision, code, checks };
  } finally { await unlock(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  try {
    const [root, project, taskId, revision] = process.argv.slice(2);
    if (!root || !project || !taskId || process.argv.length > 6) throw new Error("Usage: node settle-native-task.mjs <absolute CLI Link root> <project> <taskId> [expectedRevision]");
    const result = await settleNativeTask(root, { project, taskId, ...(revision ? { expectedRevision: Number(revision) } : {}) }, { signal: controller.signal });
    console.log(JSON.stringify(result));
    if (result.code) process.exitCode = 2;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
