import { stat } from "node:fs/promises";

import { isProcessAlive } from "./lock.mjs";
import { readWindowsProcessStartTimes, processStartedAfter } from "./process-observation.mjs";
import { projectCheckpoint, projectProgress, redact } from "./progress.mjs";

export async function observeExecutions(tasks, deps = {}) {
  return observeExecutionBatch(tasks, deps);
}

export async function observeTaskExecutions(root, tasks, deps = {}, observe = observeExecutions) {
  const results = await observe(tasks, deps);
  const stopped = results.flatMap((result, index) => result.state === "interrupted" && tasks[index].run?.terminalId ? [index] : []);
  if (!stopped.length) return results;
  const { terminalTaskInTransition } = await import("./terminals.mjs");
  for (const index of stopped) {
    if (await terminalTaskInTransition(root, tasks[index], deps)) results[index].state = "unknown";
  }
  return results;
}

export async function blockingClaims(root, claims, deps = {}) {
  if (!claims.length) return [];
  const observations = await observeTaskExecutions(root, claims, deps);
  return claims.filter((task, index) => observations[index].state !== "interrupted");
}

// Display lists may remember that a specific recorded run has already exited:
// a later process with the same PID cannot become that original run again.
// Do not retain positive liveness, missing evidence or control observations.
export function createDisplayExecutionObserver(deps = {}) {
  const replacedRuns = new Set();
  return tasks => observeExecutionBatch(tasks, deps, replacedRuns);
}

async function observeExecutionBatch(tasks, deps, replacedRuns = null) {
  const alive = deps.isAlive ?? isProcessAlive;
  const aliveByPid = new Map();
  const observePid = async (value) => {
    const pid = Number.isInteger(value) && value > 0 ? value : null;
    if (pid !== null && !aliveByPid.has(pid)) aliveByPid.set(pid, Promise.resolve().then(() => alive(pid)));
    return { pid, alive: pid === null ? null : await aliveByPid.get(pid) };
  };
  const observations = await Promise.all(tasks.map(async task => ({
    runner: await observePid(task.run?.runnerPid), worker: await observePid(task.run?.workerPid),
  })));
  const candidates = tasks.flatMap((task, index) => ["runner", "worker"].flatMap(role => {
    const process = observations[index][role];
    // Native workers already exist at claim time. Background workers and later
    // check processes need their own receipt; the initial run can precede them.
    const recordedAt = role === "runner" ? task.run?.runnerRecordedAt ?? task.run?.startedAt
      : task.run?.workerRecordedAt ?? (task.run?.terminalId || task.execution?.runtime === "external" ? task.run?.startedAt : null);
    const key = JSON.stringify([task.project, task.id, task.run?.runId, task.run?.terminalId,
      task.execution?.attempt ?? task.attempts, task.run?.startedAt, role, process.pid, recordedAt]);
    return process.alive && Number.isFinite(Date.parse(recordedAt)) ? [{ ...process, role, index, recordedAt, key }] : [];
  }));
  const pids = [...new Set(candidates.filter(entry => entry.pid !== process.pid && !replacedRuns?.has(entry.key)).map(entry => entry.pid))];
  const starts = pids.length ? await (deps.readProcessStartTimes ?? readWindowsProcessStartTimes)(pids).catch(() => []) : [];
  starts.push({ pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() });
  for (const entry of candidates) {
    if (!replacedRuns?.has(entry.key) && !processStartedAfter(entry.pid, entry.recordedAt, starts)) continue;
    observations[entry.index][entry.role].alive = false;
    if (replacedRuns) {
      replacedRuns.add(entry.key);
      if (replacedRuns.size > 512) replacedRuns.delete(replacedRuns.values().next().value);
    }
  }
  return tasks.map((task, index) => {
    const { runner, worker } = observations[index];
    const state = runner.alive || worker.alive ? "running"
      : task.status !== "in_progress" ? "idle"
        : [runner, worker].some(item => item.pid !== null && item.alive !== false) ? "unknown"
        : runner.pid !== null || worker.pid !== null ? "interrupted" : "unknown";
    return { state, observedAt: new Date().toISOString(), runner, worker };
  });
}

export async function observeExecution(task, deps = {}) {
  return (await observeExecutions([task], deps))[0];
}

function executionIdentity(execution) {
  return execution ? {
    agentId: execution.agentId, agentType: execution.agentType, runtime: execution.runtime,
    model: typeof execution.model === "string" ? redact(execution.model) : null,
    modelSource: execution.modelSource ?? null,
    channel: execution.channel ? Object.fromEntries(["id", "name", "agentType", "host", "model", "protocol"].map((key) =>
      [key, typeof execution.channel[key] === "string" ? redact(execution.channel[key]) : null])) : null,
    attempt: execution.attempt,
    ...(execution.startedAt ? { startedAt: execution.startedAt } : {}),
  } : null;
}

async function observeSnapshot(task, observation) {
  const result = { status: "unavailable", observedAt: new Date().toISOString(), atomicWithTaskState: false };
  if (observation.state === "running" || observation.state === "unknown") {
    return { ...result, reason: observation.state === "running" ? "execution_running" : "execution_unknown" };
  }
  if (!task.cwd || !task.baseCommit) return { ...result, reason: "workspace_not_recorded" };
  try {
    if (!(await stat(task.cwd)).isDirectory()) return { ...result, reason: "workspace_unavailable" };
    const { snapshotWorkspace } = await import("./worker.mjs");
    const value = await snapshotWorkspace(task);
    return {
      ...result, status: "available", value,
      matchesAttemptStart: task.run?.beforeSnapshot ? value === task.run.beforeSnapshot : null,
      matchesResult: task.workspaceSnapshot ? value === task.workspaceSnapshot : null,
    };
  } catch {
    return { ...result, reason: "workspace_snapshot_unavailable" };
  }
}

// Interactive windows are never stopped for time. The elapsed limit is reported
// so the controller can inspect the window and decide.
export function elapsedLimit(task, now = Date.now()) {
  const startedAt = Date.parse(task.execution?.startedAt ?? "");
  if (!task.timeoutMs || task.status !== "in_progress" || !Number.isFinite(startedAt)) return null;
  const deadlineAt = new Date(startedAt + task.timeoutMs).toISOString();
  return { timeoutMs: task.timeoutMs, deadlineAt, overdue: now > startedAt + task.timeoutMs };
}

function nextStep(task, observation) {
  if (observation.state === "running" && elapsedLimit(task)?.overdue) return "Overdue and still running. Inspect its window and latest checkpoint before messaging or acting; do not reclaim while live.";
  if (observation.state === "running") return "Follow the recorded run; do not reclaim while either process lives.";
  if (task.status === "completed") return "Use the result for its recorded code snapshot; do not claim again.";
  if (task.status === "awaiting_review" && task.settlement?.state === "checks_pending") return "The controller runs scripts/settle-native-task.mjs for this task's configured checks before completion.";
  if (task.status === "awaiting_review" && task.externalResult) return "External artifacts have no native claim. The reply coordinator reviews evidence and configured checks before completion; do not rerun the work.";
  if (observation.state === "interrupted") return "Inspect saved work and queued instructions. Use cli_link_continue_task to hand off this task once. "
    + (task.attempts >= task.maxAttempts ? "Budget spent; get explicit continuation authorization without resetting attempts."
      : "Recovery grants no extra attempt.");
  if (observation.state === "unknown") return "Verify the original owner and processes; missing or stale progress cannot authorize takeover.";
  if (task.status === "cancelled") return "Cancelled tasks cannot reopen through a new claim.";
  if (task.attempts >= task.maxAttempts) return "Budget spent. Get explicit continuation authorization; do not reset attempts.";
  if (task.status === "waiting_on_implementation") return "Wait for the current implementation result before review.";
  if (task.status === "blocked") return "Check nextAction and resolve required input before explicitly continuing.";
  if (task.status === "awaiting_review") return "Follow the review task; do not repeat implementation.";
  if (task.status === "pending") return "Verify workspace and constraints; claim as the registered agent using fresh task and agent revisions.";
  return "Inspect the task state before acting.";
}

export function taskInstructionRows(task) {
  if (typeof task.instructions === "string") return [{ status: "historical", body: task.instructions }];
  return task.instructions ?? [];
}

export async function buildTaskHandoff(task, { stateRevision = null, continuation = null, observation = null,
  processObservationDeps = {}, unconfirmed = [] } = {}) {
  const truncatedPaths = [];
  const bounded = (value, limit, field) => {
    if (typeof value !== "string") return "";
    const text = redact(value);
    if (text.length <= limit) return text;
    truncatedPaths.push(field);
    return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  };
  observation ??= await observeExecution(task, processObservationDeps);
  const currentSnapshot = await observeSnapshot(task, observation);
  let instructionBudget = 3000;
  const instructions = taskInstructionRows(task).map((instruction, index) => {
    const body = bounded(instruction.body, instructionBudget, `instructions[${index}].body`);
    instructionBudget -= body.length;
    return {
      requestId: instruction.requestId, status: instruction.status,
      receivedAttempt: instruction.receivedAttempt ?? null, receivedBy: instruction.receivedBy ?? null,
      receivedAt: instruction.receivedAt ?? null,
      group: instruction.status === "historical" ? "historical"
        : task.externalResult?.reviewedInstructionIds?.includes(instruction.requestId) ? "reviewed_external"
        : instruction.status === "queued" ? "queued"
        : instruction.receivedAttempt === task.attempts && task.execution?.startedAt
          && (instruction.receivedExecutionStartedAt ?? instruction.receivedAt) === task.execution.startedAt
          ? "received_current_attempt" : "received_previous_attempt",
      body,
    };
  });
  const currentResult = (
    ["completed", "blocked", "awaiting_review"].includes(task.status) && (task.summary || task.verification || task.lastPacketId)
      ? { attempt: task.execution?.attempt ?? task.attempts, status: task.status, summary: task.summary,
        verification: task.verification, reviewDecision: task.reviewDecision, packetId: task.lastPacketId,
        workspaceSnapshot: task.workspaceSnapshot, execution: task.execution, superseded: false }
      : null
  );
  const previous = task.status === "completed" && currentResult ? currentResult : task.resultHistory?.at(-1) ?? currentResult;
  const latestResult = previous ? {
    attempt: previous.attempt, status: previous.status, superseded: previous.superseded === true,
    ...(unconfirmed.length && { unconfirmed }),
    summary: unconfirmed.includes("summary") ? "" : bounded(previous.summary, 1600, "latestResult.summary"),
    verification: unconfirmed.includes("verification") ? "" : bounded(previous.verification, 1000, "latestResult.verification"),
    reviewDecision: previous.reviewDecision ?? null, packetId: previous.packetId ?? null,
    workspaceSnapshot: previous.workspaceSnapshot ?? null, execution: executionIdentity(previous.execution),
  } : null;
  const checkpointContent = projectCheckpoint(task.checkpoint);
  const checkpoint = checkpointContent ? {
    ...checkpointContent, attempt: task.checkpoint.attempt, agentId: task.checkpoint.agentId,
    source: task.checkpoint.source, sequence: task.checkpoint.sequence, at: task.checkpoint.at,
    execution: executionIdentity(task.checkpoint.execution), reportedModel: task.checkpoint.reportedModel ?? null,
    attemptStartSnapshot: task.checkpoint.attemptStartSnapshot ?? null,
  } : null;
  const progress = projectProgress(task.progress);
  const taskContext = {
    id: task.id, project: task.project, workflowId: task.workflowId,
    title: bounded(task.title, 160, "task.title"), kind: task.kind, status: task.status, revision: task.revision,
    updatedAt: task.updatedAt ?? null,
    attempts: task.attempts, maxAttempts: task.maxAttempts, needsInput: task.needsInput === true,
    assignedAgentId: task.assignedAgentId ?? null, targetAgentId: task.targetAgentId ?? null,
    parentTaskId: task.parentTaskId ?? null, dependsOnTaskId: task.dependsOnTaskId ?? null,
    reviewTaskId: task.reviewTaskId ?? null, requireCrossReview: task.requireCrossReview === true,
    goal: bounded(task.goal, 2400, "task.goal"),
    nextAction: unconfirmed.includes("nextAction") ? "" : bounded(task.nextAction, 700, "task.nextAction"),
    blockedReason: task.status === "blocked" && !unconfirmed.includes("summary") ? bounded(task.summary, 1600, "task.blockedReason") : null,
    settlement: task.settlement ?? null, elapsedLimit: elapsedLimit(task),
    ...(task.externalResult ? { externalResult: Object.fromEntries(["agentType", "sessionId", "controllerAgentId", "receivedAt", "evidencePath", "evidenceSha256", "nativeManaged", "reviewedInstructionIds"]
      .map(key => [key, task.externalResult[key]])) } : {}),
  };
  return {
    schemaVersion: 1, stateRevision, task: taskContext,
    execution: { recorded: executionIdentity(task.execution), observation },
    code: {
      cwd: task.cwd ?? null, sourceCwd: task.sourceCwd ?? null, baseCommit: task.baseCommit ?? null,
      attemptStartSnapshot: task.run?.beforeSnapshot ?? task.desktopReviewSnapshot ?? null,
      resultSnapshot: task.workspaceSnapshot ?? null, currentSnapshot,
    },
    progress: progress ? {
      stage: progress.stage, startedAt: progress.startedAt, updatedAt: progress.updatedAt,
      elapsedMs: progress.elapsedMs, assistantMessages: progress.assistantMessages, toolCalls: progress.toolCalls,
      resultSeen: progress.resultSeen, reportedModel: progress.reportedModel ?? null,
    } : null,
    checkpoint, latestResult, instructions, continuation,
    packetRefs: {
      sourcePacketId: task.sourcePacketId ?? null, implementationPacketId: task.implementationPacketId ?? null,
      lastPacketId: task.lastPacketId ?? null,
    },
    nextStep: continuation?.allowed && continuation.resumeCurrentAttempt
      ? "Use cli_link_continue_task with the original executor and native window. Keep its claim, attempt and workspace; do not claim it again."
      : nextStep(task, observation), truncatedPaths,
    requiresFullTaskBeforeAction: truncatedPaths.length > 0,
    fullTask: { tool: "cli_link_get_task", arguments: { project: task.project, taskId: task.id } },
  };
}
