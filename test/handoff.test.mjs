import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { buildTaskHandoff, observeExecution } from "../src/handoff.mjs";
import {
  addTaskInstruction, claimTask, createTask, getTask, getTaskContinuationOptions, getTaskHandoff, prepareTaskWorkspace,
  recordTaskProgress, recordTaskRun, recoverInterruptedTasks, registerAgent, saveTaskCheckpoint,
  sendMessage, updateTask,
} from "../src/workflow.mjs";
import { snapshotWorkspace } from "../src/worker.mjs";

const project = "demo";
const deadPid = 2147483647;
const startSnapshot = "a".repeat(64);

test("the observer's reused PID cannot prove an older execution is still running", async () => {
  const old = new Date(Date.now() - (process.uptime() + 3600) * 1000).toISOString();
  for (const role of ["runner", "worker"]) {
    const run = { [role + "Pid"]: process.pid, startedAt: old, workerRecordedAt: old };
    const observed = await observeExecution({ status: "in_progress", run }, {
      isAlive: pid => pid === process.pid,
      readProcessStartTimes: async () => assert.fail("the current process has a local start-time observation"),
    });
    assert.equal(observed.state, "interrupted"); assert.equal(observed[role].alive, false);
  }
  assert.equal((await observeExecution({ status: "in_progress", run: { runnerPid: process.pid, startedAt: new Date().toISOString() } })).state, "running");
});

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-handoff-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "shared");
  await registerAgent(root, { project, agentId: "codex", agentType: "codex", model: "gpt-5.5" });
  await registerAgent(root, { project, agentId: "claude", agentType: "claude", model: "claude-opus-5" });
  const task = await createTask(root, { project, title: "Continue local work", goal: "Preserve the existing changes.", maxAttempts: 1, ...options });
  const statePath = path.join(root, project, "workflow-state.json");
  return { directory, root, task, statePath };
}

const leaseFor = (task) => ({ project, taskId: task.id, agentId: task.assignedAgentId,
  expectedRevision: task.revision, attempt: task.attempts, runnerPid: process.pid });

const progressFor = (task, checkpoint) => ({
  schemaVersion: 1, startedAt: task.execution.startedAt, updatedAt: new Date().toISOString(),
  stage: "tool_use", assistantMessages: 1, toolCalls: 1, resultSeen: false, events: [],
  ...(checkpoint === undefined ? {} : { checkpoint }),
});

test("execution observation preserves live owners and distinguishes missing leases from stopped processes", async (t) => {
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === 101) return true;
    throw Object.assign(new Error("Synthetic process observation"), { code: pid === 103 ? "EPERM" : "ESRCH" });
  });
  const inspect = (status, run) => observeExecution({ status, run });
  assert.equal((await inspect("in_progress", { runnerPid: 101, workerPid: 102 })).state, "running");
  assert.equal((await inspect("blocked", { runnerPid: 102, workerPid: 101 })).state, "running");
  assert.equal((await inspect("in_progress", { runnerPid: 102, workerPid: 103 })).state, "running");
  assert.equal((await inspect("in_progress", { runnerPid: 102, workerPid: 104 })).state, "interrupted");
  assert.equal((await inspect("in_progress", { runnerPid: 102, workerPid: null })).state, "interrupted");
  for (const run of [null, {}, { runnerPid: 0, workerPid: -1 }]) {
    const observation = await inspect("in_progress", run);
    assert.equal(observation.state, "unknown");
    assert.equal(observation.runner.alive, null);
    assert.equal(observation.worker.alive, null);
  }
  assert.equal((await inspect("completed", null)).state, "idle");
});

test("reading handoffs leaves task state, messages and budgets byte-for-byte unchanged", async (t) => {
  const { root, task, statePath } = await fixture(t);
  await sendMessage(root, { project, fromAgentId: "codex", toAgentId: "claude", taskId: task.id, body: "Private mailbox text must not enter a handoff." });
  let current = (await addTaskInstruction(root, { project, taskId: task.id, expectedRevision: task.revision,
    requestId: "preserve-constraint", body: "Keep the existing verification." })).task;
  const assertReadOnly = async (expectedObservation) => {
    const before = await readFile(statePath);
    const state = JSON.parse(before);
    for (let count = 0; count < 2; count++) {
      const handoff = await getTaskHandoff(root, project, task.id);
      assert.equal(handoff.stateRevision, state.revision);
      assert.equal(handoff.task.revision, current.revision);
      assert.equal(handoff.execution.observation.state, expectedObservation);
      assert.equal(handoff.task.attempts, current.attempts);
      assert.equal(handoff.task.maxAttempts, current.maxAttempts);
      assert.ok(!JSON.stringify(handoff).includes("Private mailbox text"));
      assert.deepEqual(await readFile(statePath), before);
    }
  };
  await assertReadOnly("idle");
  current = await claimTask(root, { project, taskId: task.id, expectedRevision: current.revision, agentId: "codex", runnerPid: process.pid });
  await assertReadOnly("running");
  current = (await updateTask(root, { ...leaseFor(current), status: "blocked", summary: "The owner has paused this task." })).task;
  await assertReadOnly("running");
});

test("one handoff shares the same process observation; a later continuation checks again", async t => {
  const { root, task, statePath } = await fixture(t);
  const state = JSON.parse(await readFile(statePath));
  const row = state.tasks.find(item => item.id === task.id);
  row.status = "in_progress";
  row.run = { runnerPid: 301, startedAt: new Date().toISOString() };
  state.tasks.push({ ...row, id: "sibling", run: { runnerPid: 302, startedAt: row.run.startedAt } });
  await writeFile(statePath, JSON.stringify(state));
  const seen = [], queries = [];
  const deps = {
    isAlive: pid => { seen.push(pid); return seen.filter(value => value === pid).length === 1; },
    readProcessStartTimes: async pids => { queries.push(pids); return []; },
  };
  const running = await getTaskHandoff(root, project, task.id, deps);
  assert.equal(running.execution.observation.state, "running");
  assert.equal(running.continuation.reason, "execution_running");
  assert.equal(running.code.currentSnapshot.reason, "execution_running");
  assert.deepEqual(seen.sort(), [301, 302]);
  assert.deepEqual(queries, [[301, 302]]);
  const later = await getTaskContinuationOptions(root, project, task.id, deps);
  assert.equal(later.allowed, true);
  assert.deepEqual(seen.sort(), [301, 301, 302, 302]);
  for (const alive of [true, null]) {
    const busy = await getTaskContinuationOptions(root, project, task.id, { ...deps, isAlive: pid => pid === 302 ? alive : false });
    assert.equal(busy.reason, "workflow_busy");
  }
  row.status = "completed";
  await writeFile(statePath, JSON.stringify(state));
  seen.length = 0;
  const done = await getTaskHandoff(root, project, task.id, deps);
  assert.equal(done.continuation.reason, "task_not_continuable");
  assert.deepEqual(seen, [301]);
});

test("continuation choices use the same read-only snapshot and expose only eligible redacted registrations", async (t) => {
  const { root, task, statePath } = await fixture(t);
  await registerAgent(root, { project, agentId: "desktop", agentType: "codex", runtime: "desktop", model: "gpt-5.5" });
  await registerAgent(root, { project, agentId: "external", agentType: "claude", runtime: "external" });
  await registerAgent(root, { project, agentId: "unavailable", agentType: "codex", status: "unavailable" });
  await registerAgent(root, { project, agentId: "degraded", agentType: "claude", quality: "degraded" });
  await registerAgent(root, { project, agentId: "stale", agentType: "claude" });
  await registerAgent(root, { project, agentId: "system", agentType: "system" });
  const state = JSON.parse(await readFile(statePath));
  state.agents.find((agent) => agent.agentId === "stale").lastSeenAt = "2020-01-01T00:00:00.000Z";
  const selected = state.agents.find((agent) => agent.agentId === "claude");
  selected.displayName = "Claude api_key=synthetic-private-value";
  selected.model = "Bearer synthetic-private-model";
  selected.note = "Private registration note must stay out of handoffs.";
  await writeFile(statePath, JSON.stringify(state));
  const before = await readFile(statePath);
  const handoff = await getTaskHandoff(root, project, task.id);
  const options = await getTaskContinuationOptions(root, project, task.id);
  assert.deepEqual(handoff.continuation, options);
  assert.equal(handoff.stateRevision, state.revision);
  assert.equal(options.allowed, true);
  assert.equal(options.reason, null);
  assert.equal(options.requiresAdditionalAttempt, false);
  assert.deepEqual(options.agents.map((agent) => agent.agentId), ["claude", "codex", "desktop", "external"]);
  assert.equal(options.agents[0].displayName, "Claude api_key=[redacted]");
  assert.equal(options.agents[0].model, "Bearer [redacted]");
  assert.deepEqual(Object.keys(options.agents[0]).sort(), ["agentId", "agentType", "channel", "displayName", "model", "revision", "runtime"]);
  assert.ok(!JSON.stringify(handoff).includes("synthetic-private"));
  assert.ok(!JSON.stringify(handoff).includes(selected.note));
  assert.deepEqual(await readFile(statePath), before);
});

test("current blocked reasons stay separate from historical worker results", async (t) => {
  const { root, task, statePath } = await fixture(t);
  const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  await saveTaskCheckpoint(root, { ...leaseFor(claimed), summary: "The preserved partial work.", nextAction: "Inspect the current files." });
  const blocked = (await updateTask(root, { ...leaseFor(claimed), status: "blocked", summary: "Earlier worker diagnosis.", verification: "Earlier verification." })).task;
  const changed = (await updateTask(root, { project, taskId: task.id, expectedRevision: blocked.revision, summary: "The controller needs a current decision." })).task;
  const before = await readFile(statePath);
  const handoff = await getTaskHandoff(root, project, task.id);
  assert.equal(handoff.task.blockedReason, "The controller needs a current decision.");
  assert.equal(handoff.latestResult.summary, "Earlier worker diagnosis.");
  assert.equal(handoff.latestResult.execution.agentType, "codex");
  assert.equal(handoff.latestResult.execution.startedAt, blocked.execution.startedAt);
  assert.equal(handoff.latestResult.packetId, blocked.resultHistory.at(-1).packetId);
  assert.deepEqual(changed.resultHistory, blocked.resultHistory);
  assert.deepEqual(await readFile(statePath), before);
  for (const status of ["pending", "in_progress"]) {
    const continuing = await buildTaskHandoff({ ...changed, status });
    assert.equal(continuing.task.blockedReason, null);
    assert.equal(continuing.latestResult.summary, "Earlier worker diagnosis.");
    assert.equal(continuing.checkpoint.summary, "The preserved partial work.");
  }
  const long = await buildTaskHandoff({ ...changed, summary: "b".repeat(1700) });
  assert.equal(long.task.blockedReason.length, 1600);
  assert.ok(long.truncatedPaths.includes("task.blockedReason"));
  assert.equal(long.requiresFullTaskBeforeAction, true);
});

test("checkpoint ownership survives failure and a different agent claiming the next attempt", async (t) => {
  const { root, task, statePath } = await fixture(t);
  const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "codex", runnerPid: process.pid });
  const lease = leaseFor(claimed);
  await recordTaskRun(root, { ...lease, beforeSnapshot: startSnapshot });
  const before = JSON.parse(await readFile(statePath));
  const saved = await saveTaskCheckpoint(root, { ...lease, summary: "The parser is implemented.", verification: "Local fixture prepared.", nextAction: "Run the targeted verification." });
  assert.equal(saved.revision, claimed.revision);
  assert.equal(saved.attempts, 1);
  assert.equal(saved.maxAttempts, 1);
  assert.deepEqual(JSON.parse(await readFile(statePath)).messages, before.messages);
  assert.equal(saved.checkpoint.execution.agentType, "codex");
  assert.equal(saved.checkpoint.execution.model, "gpt-5.5");
  assert.equal(saved.checkpoint.attemptStartSnapshot, startSnapshot);
  const checkpoint = saved.checkpoint;
  for (const changed of [{ expectedRevision: claimed.revision - 1 }, { attempt: 2 }, { agentId: "claude" }, { summary: "" }, { summary: "x".repeat(1601) }]) {
    const bytes = await readFile(statePath);
    await assert.rejects(saveTaskCheckpoint(root, { ...lease, summary: "Cannot replace the owner checkpoint.", ...changed }), /checkpoint/i);
    assert.deepEqual(await readFile(statePath), bytes);
  }
  const stopped = (await updateTask(root, { ...lease, status: "blocked", summary: "Generic channel failure." })).task;
  assert.deepEqual(stopped.checkpoint, checkpoint);
  const reopened = (await addTaskInstruction(root, { project, taskId: task.id, expectedRevision: stopped.revision,
    requestId: "authorized-followup", body: "Continue this same task once." })).task;
  const reassigned = (await updateTask(root, { project, taskId: task.id, expectedRevision: reopened.revision, targetAgentId: "claude" })).task;
  const next = await claimTask(root, { project, taskId: task.id, expectedRevision: reassigned.revision, agentId: "claude", runnerPid: process.pid });
  assert.deepEqual(next.checkpoint, checkpoint);
  assert.equal(next.execution.agentType, "claude");
  assert.equal(next.attempts, 2);
  const handoff = await getTaskHandoff(root, project, task.id);
  assert.equal(handoff.checkpoint.attempt, 1);
  assert.equal(handoff.checkpoint.execution.agentType, "codex");
  assert.equal(handoff.execution.recorded.agentType, "claude");
  assert.equal(handoff.latestResult.status, "blocked");
  const bytes = await readFile(statePath);
  await assert.rejects(saveTaskCheckpoint(root, { ...lease, summary: "Old owner cannot write the new attempt." }), /lease is stale/);
  assert.deepEqual(await readFile(statePath), bytes);
  const recorded = await recordTaskProgress(root, { ...leaseFor(next), progress: progressFor(next, { summary: "New attempt checkpoint.", sequence: 1, at: new Date().toISOString() }) });
  assert.equal(recorded.checkpoint.attempt, 2);
  assert.equal(recorded.checkpoint.sequence, 1);
  assert.equal(recorded.checkpoint.execution.agentType, "claude");
});

test("worker checkpoints share the progress lease and only advance the current attempt sequence", async (t) => {
  const { root, task, statePath } = await fixture(t);
  const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "codex", runnerPid: process.pid });
  const lease = leaseFor(claimed);
  await recordTaskRun(root, { ...lease, beforeSnapshot: startSnapshot });
  const writeCheckpoint = (sequence, summary, at = new Date().toISOString()) => recordTaskProgress(root, {
    ...lease, progress: progressFor(claimed, { summary, sequence, at, rawOutput: "must-not-store" }),
  });
  const first = await writeCheckpoint(2, "Worker checkpoint.");
  assert.equal(first.checkpoint.source, "worker");
  assert.equal(first.revision, claimed.revision);
  const direct = await saveTaskCheckpoint(root, { ...lease, summary: "Owner checkpoint after worker progress." });
  assert.equal(direct.checkpoint.sequence, 3);
  const duplicate = await writeCheckpoint(3, "Same sequence must not replace the owner.");
  assert.deepEqual(duplicate.checkpoint, direct.checkpoint);
  const newer = await writeCheckpoint(4, "Later worker checkpoint.");
  assert.equal(newer.checkpoint.summary, "Later worker checkpoint.");
  assert.equal(newer.checkpoint.source, "worker");
  assert.deepEqual((await writeCheckpoint(2, "Older checkpoint.")).checkpoint, newer.checkpoint);
  assert.deepEqual((await recordTaskProgress(root, { ...lease, progress: progressFor(claimed) })).checkpoint, newer.checkpoint);
  for (const changed of [{ expectedRevision: claimed.revision - 1 }, { attempt: claimed.attempts + 1 }, { runnerPid: process.pid + 1 }]) {
    const bytes = await readFile(statePath);
    await assert.rejects(recordTaskProgress(root, { ...lease, ...changed, progress: progressFor(claimed, { summary: "Stale checkpoint.", sequence: 5 }) }), /lease is stale/);
    assert.deepEqual(await readFile(statePath), bytes);
  }
  for (const checkpoint of [{ summary: "", sequence: 5 }, { summary: "Invalid sequence.", sequence: 0 }, { summary: "x".repeat(1601), sequence: 5 }]) {
    const bytes = await readFile(statePath);
    await assert.rejects(recordTaskProgress(root, { ...lease, progress: progressFor(claimed, checkpoint) }), /Invalid task checkpoint/);
    assert.deepEqual(await readFile(statePath), bytes);
  }
  const fallback = await writeCheckpoint(5, "Safe timestamp fallback.", "untrusted-invalid-time");
  assert.match(fallback.checkpoint.at, /^\d{4}-\d\d-\d\dT/);
  assert.ok(!String(await readFile(statePath)).includes("untrusted-invalid-time"));
  assert.ok(!String(await readFile(statePath)).includes("must-not-store"));
});

test("single-task recovery preserves other work and never grants a new attempt", async (t) => {
  const { root, task, statePath } = await fixture(t, { kind: "review", maxAttempts: 3 });
  const start = async (item, runnerPid, workerPid) => {
    const claimed = await claimTask(root, { project, taskId: item.id, expectedRevision: item.revision, agentId: "codex", runnerPid });
    return recordTaskRun(root, { project, taskId: item.id, agentId: "codex", expectedRevision: claimed.revision, runnerPid, workerPid, beforeSnapshot: startSnapshot });
  };
  const review = await start(task, deadPid, deadPid - 1);
  const other = await createTask(root, { project, title: "Other orphan", goal: "Preserve this separate task.", maxAttempts: 3 });
  await start(other, deadPid, deadPid - 1);
  const live = await createTask(root, { project, title: "Live owner", goal: "Leave this run alone." });
  await start(live, deadPid, process.pid);
  const unknown = await createTask(root, { project, title: "Unknown owner", goal: "No PID evidence." });
  const unknownRun = await start(unknown, null, null);
  const canary = await createTask(root, { project, title: "Completed canary", goal: "Already done." });
  const canaryClaim = await claimTask(root, { project, taskId: canary.id, expectedRevision: canary.revision, agentId: "codex" });
  await updateTask(root, { project, taskId: canary.id, expectedRevision: canaryClaim.revision, status: "completed", summary: "Canary complete." });
  const before = JSON.parse(await readFile(statePath));
  const recovered = await recoverInterruptedTasks(root, project, { taskId: task.id });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].task.status, "blocked");
  assert.equal(recovered[0].task.attempts, review.attempts);
  assert.equal(recovered[0].task.maxAttempts, review.maxAttempts);
  const after = JSON.parse(await readFile(statePath));
  assert.deepEqual(after.tasks.filter((item) => item.id !== task.id), before.tasks.filter((item) => item.id !== task.id));
  assert.deepEqual(after.agents, before.agents);
  assert.deepEqual(after.messages, before.messages);
  const bytes = await readFile(statePath);
  assert.deepEqual(await recoverInterruptedTasks(root, project, { taskId: unknown.id }), []);
  await assert.rejects(updateTask(root, { project, taskId: unknown.id, expectedRevision: unknownRun.revision,
    status: "pending", interruptedRun: unknownRun.run }), /Interrupted task lease is stale/);
  assert.deepEqual(await readFile(statePath), bytes);
  assert.deepEqual(await recoverInterruptedTasks(root, project, { taskId: "not-a-task" }), []);
  assert.deepEqual(await readFile(statePath), bytes);
  const remaining = await recoverInterruptedTasks(root, project);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].task.id, other.id);
  assert.equal(remaining[0].task.status, "pending");
  assert.equal(remaining[0].task.attempts, 1);
  assert.equal(remaining[0].task.maxAttempts, 3);
  assert.equal((await getTask(root, project, canary.id)).revision, 3);
});

test("interrupted recovery preserves observed progress time instead of counting the recovery delay", async (t) => {
  const startedAt = "2020-01-01T10:00:00.000Z";
  const lastProgressAt = "2020-01-01T10:02:00.000Z";
  for (const [kind, status, hasProgress] of [["implementation", "pending", true], ["review", "blocked", true], ["implementation", "pending", false]]) {
    const { root, task, statePath } = await fixture(t, { kind, maxAttempts: 3 });
    const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "codex", runnerPid: deadPid });
    const state = JSON.parse(await readFile(statePath));
    const interrupted = state.tasks.find((item) => item.id === task.id);
    interrupted.execution.startedAt = startedAt;
    interrupted.run.startedAt = lastProgressAt;
    interrupted.updatedAt = hasProgress ? lastProgressAt : startedAt;
    interrupted.progress = hasProgress ? {
      ...progressFor(interrupted), startedAt, updatedAt: lastProgressAt,
      events: [{ sequence: 1, at: lastProgressAt, category: "tool_use" }],
    } : null;
    await writeFile(statePath, JSON.stringify(state));
    const recoveryStartedAt = Date.now();
    const [{ task: recovered }] = await recoverInterruptedTasks(root, project, { taskId: task.id });
    assert.equal(recovered.status, status);
    assert.equal(recovered.attempts, claimed.attempts);
    assert.equal(recovered.maxAttempts, claimed.maxAttempts);
    assert.equal(recovered.progress.startedAt, startedAt);
    assert.equal(recovered.progress.updatedAt, hasProgress ? lastProgressAt : startedAt);
    assert.equal(recovered.progress.elapsedMs, hasProgress ? 120000 : 0);
    assert.equal(recovered.progress.stage, "interrupted");
    assert.equal(recovered.progress.events.at(-1).category, "interrupted");
    assert.equal(recovered.progress.events.at(-1).at, recovered.progress.updatedAt);
    assert.ok(Date.parse(recovered.updatedAt) >= recoveryStartedAt);
    assert.ok(Date.parse(recovered.updatedAt) <= Date.now());
  }
});

test("checkpoint sequences and received instructions distinguish a new claim when an explicit reset reuses its attempt number", async (t) => {
  const { root, task, statePath } = await fixture(t);
  const instructed = (await addTaskInstruction(root, { project, taskId: task.id, expectedRevision: task.revision,
    requestId: "first-claim-constraint", body: "Preserve this instruction from the first claim." })).task;
  const first = await claimTask(root, { project, taskId: task.id, expectedRevision: instructed.revision, agentId: "codex", runnerPid: process.pid });
  const firstHandoff = await getTaskHandoff(root, project, task.id);
  assert.equal(firstHandoff.instructions[0].group, "received_current_attempt");
  assert.equal(firstHandoff.instructions[0].receivedAt, first.execution.startedAt);
  const saved = await recordTaskProgress(root, { ...leaseFor(first), progress: progressFor(first, { summary: "Earlier claim.", sequence: 8 }) });
  const stopped = (await updateTask(root, { ...leaseFor(first), status: "blocked", summary: "The owner stopped this attempt." })).task;
  const reset = (await updateTask(root, { project, taskId: task.id, expectedRevision: stopped.revision, status: "pending", resetAttempts: true })).task;
  await new Promise((resolve) => setTimeout(resolve, 2));
  const next = await claimTask(root, { project, taskId: task.id, expectedRevision: reset.revision, agentId: "claude", runnerPid: process.pid });
  assert.equal(next.attempts, first.attempts);
  assert.notEqual(next.execution.startedAt, saved.checkpoint.execution.startedAt);
  assert.deepEqual(next.checkpoint, saved.checkpoint);
  const nextHandoff = await getTaskHandoff(root, project, task.id);
  assert.equal(nextHandoff.instructions[0].receivedAttempt, next.attempts);
  assert.equal(nextHandoff.instructions[0].receivedAt, first.execution.startedAt);
  assert.equal(nextHandoff.instructions[0].group, "received_previous_attempt");
  const renewed = await recordTaskProgress(root, { ...leaseFor(next), progress: progressFor(next, { summary: "New claim starts its own sequence.", sequence: 1 }) });
  assert.equal(renewed.checkpoint.sequence, 1);
  assert.equal(renewed.checkpoint.execution.startedAt, next.execution.startedAt);
  assert.equal(renewed.checkpoint.execution.agentType, "claude");
  const state = JSON.parse(await readFile(statePath));
  const legacyTask = state.tasks.find((item) => item.id === task.id);
  delete legacyTask.checkpoint.execution.startedAt;
  delete legacyTask.instructions[0].receivedAt;
  await writeFile(statePath, JSON.stringify(state));
  const legacyHandoff = await getTaskHandoff(root, project, task.id);
  assert.equal(legacyHandoff.instructions[0].receivedAt, null);
  assert.equal(legacyHandoff.instructions[0].group, "received_previous_attempt");
  const legacy = await saveTaskCheckpoint(root, { ...leaseFor(next), summary: "A checkpoint without a recorded claim start is treated as older context." });
  assert.equal(legacy.checkpoint.sequence, 1);
  assert.equal(legacy.checkpoint.execution.startedAt, next.execution.startedAt);
});

test("a revised completed result uses its current packet instead of the earlier same-attempt history", async (t) => {
  const { root, task, statePath } = await fixture(t);
  const claimed = await claimTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: "codex" });
  const first = (await updateTask(root, { ...leaseFor(claimed), status: "completed", summary: "First recorded result.", verification: "First verification.", workspaceSnapshot: startSnapshot })).task;
  const revised = (await updateTask(root, { project, taskId: task.id, expectedRevision: first.revision, status: "completed",
    summary: "Corrected result.", verification: "Corrected verification.", workspaceSnapshot: "b".repeat(64) })).task;
  assert.notEqual(revised.lastPacketId, first.lastPacketId);
  assert.equal(revised.resultHistory.at(-1).packetId, first.lastPacketId);
  const before = await readFile(statePath);
  const handoff = await getTaskHandoff(root, project, task.id);
  assert.equal(handoff.latestResult.summary, "Corrected result.");
  assert.equal(handoff.latestResult.verification, "Corrected verification.");
  assert.equal(handoff.latestResult.packetId, revised.lastPacketId);
  assert.equal(handoff.latestResult.workspaceSnapshot, handoff.code.resultSnapshot);
  assert.equal(handoff.task.updatedAt, revised.updatedAt);
  assert.deepEqual(await readFile(statePath), before);
});

test("handoff truncation identifies incomplete constraints and keeps every instruction reference", async () => {
  const task = {
    id: "task-bounds", project, workflowId: "task-bounds", kind: "review", status: "pending", revision: 7,
    title: "Scoped handoff", goal: "g".repeat(2450) + " preserve the final constraint", attempts: 2, maxAttempts: 3,
    instructions: [
      { requestId: "first", status: "received", receivedAttempt: 1, receivedBy: "codex", body: "a".repeat(2200) },
      { requestId: "second", status: "queued", body: "b".repeat(1900) + " preserve this later constraint" },
    ],
    summary: "Duplicate current summary must not be copied.", terminalOutput: { raw: "private-terminal" },
    resultHistory: [{ attempt: 1, status: "completed", superseded: true, summary: "s".repeat(1700), verification: "v".repeat(1100), reviewDecision: "approved", packetId: "prior-result" }],
    lastPacketId: null,
  };
  const before = structuredClone(task);
  const handoff = await buildTaskHandoff(task, { stateRevision: 42 });
  assert.deepEqual(task, before);
  assert.equal(handoff.stateRevision, 42);
  assert.equal(handoff.task.goal.length, 2400);
  assert.equal(handoff.instructions.length, 2);
  assert.equal(handoff.instructions.reduce((total, item) => total + item.body.length, 0), 3000);
  for (const field of ["task.goal", "instructions[1].body", "latestResult.summary", "latestResult.verification"]) assert.ok(handoff.truncatedPaths.includes(field));
  assert.equal(handoff.requiresFullTaskBeforeAction, true);
  assert.deepEqual(handoff.fullTask, { tool: "cli_link_get_task", arguments: { project, taskId: task.id } });
  assert.equal(handoff.instructions[0].group, "received_previous_attempt");
  assert.equal(handoff.instructions[1].group, "queued");
  assert.equal(handoff.latestResult.attempt, 1);
  assert.equal(handoff.latestResult.superseded, true);
  assert.equal(handoff.task.status, "pending");
  for (const omitted of ["Duplicate current summary", "private-terminal", "resultHistory"]) assert.ok(!JSON.stringify(handoff).includes(omitted));
  const currentStartedAt = "2020-01-01T10:00:00.000Z";
  const complete = await buildTaskHandoff({ ...task, execution: { attempt: 2, startedAt: currentStartedAt }, goal: "Keep all constraints.", instructions: [
    { requestId: "earlier", status: "received", receivedAttempt: 1, body: "Keep the tests." },
    { requestId: "current", status: "received", receivedAttempt: 2, receivedAt: currentStartedAt, body: "Preserve the source files." },
  ], resultHistory: [] });
  assert.deepEqual(complete.truncatedPaths, []);
  assert.equal(complete.requiresFullTaskBeforeAction, false);
  assert.equal(complete.instructions[0].body, "Keep the tests.");
  assert.equal(complete.instructions[1].body, "Preserve the source files.");
  assert.equal(complete.instructions[1].group, "received_current_attempt");
});

test("handoff observes existing worktree content without rebuilding it or changing its index", async (t) => {
  const { directory, root, task, statePath } = await fixture(t);
  const source = path.join(directory, "source");
  await mkdir(source);
  const git = (cwd, args) => {
    const result = spawnSync("git", ["-c", "core.autocrlf=false", "-C", cwd, ...args], { encoding: "utf8", windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(source, ["init", "--quiet"]);
  await writeFile(path.join(source, "source.mjs"), "export const value = 1;\n");
  git(source, ["add", "source.mjs"]);
  git(source, ["-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--quiet", "-m", "baseline"]);
  const repoTask = await createTask(root, { project, title: "Existing worktree", goal: "Preserve partial work.", cwd: source });
  const prepared = await prepareTaskWorkspace(root, { project, taskId: repoTask.id });
  await writeFile(path.join(prepared.cwd, "source.mjs"), "export const value = 2;\n");
  await writeFile(path.join(prepared.cwd, "partial.txt"), "Retain this untracked partial result.\n");
  const indexPath = path.resolve(prepared.cwd, git(prepared.cwd, ["rev-parse", "--git-path", "index"]));
  const stateBefore = await readFile(statePath);
  const indexBefore = await readFile(indexPath);
  const snapshot = await snapshotWorkspace(prepared);
  const handoff = await getTaskHandoff(root, project, repoTask.id);
  assert.equal(handoff.code.cwd, prepared.cwd);
  assert.equal(handoff.code.baseCommit, prepared.baseCommit);
  assert.equal(handoff.code.currentSnapshot.status, "available");
  assert.equal(handoff.code.currentSnapshot.value, snapshot);
  assert.equal(handoff.code.currentSnapshot.atomicWithTaskState, false);
  assert.equal(handoff.latestResult, null);
  assert.deepEqual(await readFile(statePath), stateBefore);
  assert.deepEqual(await readFile(indexPath), indexBefore);
  assert.equal(await readFile(path.join(prepared.cwd, "partial.txt"), "utf8"), "Retain this untracked partial result.\n");
  const claimed = await claimTask(root, { project, taskId: repoTask.id, expectedRevision: prepared.revision, agentId: "codex", runnerPid: process.pid });
  const active = await getTaskHandoff(root, project, repoTask.id);
  assert.equal(active.code.currentSnapshot.status, "unavailable");
  assert.equal(active.code.currentSnapshot.reason, "execution_running");
  await updateTask(root, { ...leaseFor(claimed), status: "completed", summary: "Preserved work verified.", workspaceSnapshot: snapshot });
  const completedBytes = await readFile(statePath);
  const completed = await getTaskHandoff(root, project, repoTask.id);
  assert.equal(completed.task.status, "completed");
  assert.equal(completed.code.currentSnapshot.matchesResult, true);
  assert.match(completed.nextStep, /do not claim/);
  assert.deepEqual(await readFile(statePath), completedBytes);
  assert.equal((await getTask(root, project, task.id)).attempts, 0);
});
