import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { observeExecution, observeExecutions } from "../src/handoff.mjs";
import { claimTask, createTask, getTask, getTaskHandoff, recordTaskRun, recordTaskWorker, recoverInterruptedTasks, registerAgent } from "../src/workflow.mjs";

const at = "2026-09-25T00:00:00.000Z";
const later = offset => new Date(Date.parse(at) + offset).toISOString();
const native = { status: "in_progress", execution: { runtime: "external" }, run: { runnerPid: 410001, workerPid: 410002, startedAt: at } };

test("execution recovery excludes reused PIDs only when their creation disproves the original run", async t => {
  const cases = [
    { name: "orphan worker PID reused", alive: [410002], births: [[410002, 10000]], state: "interrupted" },
    { name: "runner PID reused", alive: [410001], births: [[410001, 10000]], state: "interrupted" },
    { name: "both PIDs reused", alive: [410001, 410002], births: [[410001, 10000], [410002, 10000]], state: "interrupted" },
    { name: "original runner survives", alive: [410001, 410002], births: [[410001, -1000], [410002, 10000]], state: "running" },
    { name: "original orphan worker survives", alive: [410002], births: [[410002, -1000]], state: "running" },
    { name: "creation tolerance stays protected", alive: [410002], births: [[410002, 2000]], state: "running" },
    { name: "creation beyond tolerance", alive: [410002], births: [[410002, 2001]], state: "interrupted" },
    { name: "missing metadata stays protected", alive: [410002], births: [], state: "running" },
    { name: "failed query stays protected", alive: [410002], error: true, state: "running" },
    { name: "missing claim time stays protected", alive: [410002], startedAt: null, births: [[410002, 10000]], state: "running" },
    { name: "legacy background spawn may follow claim", runtime: "cli", alive: [410002], births: [[410002, 10000]], state: "running" },
    { name: "late background worker has its own receipt", runtime: "cli", workerRecordedAt: later(11000), alive: [410002], births: [[410002, 10000]], state: "running" },
    { name: "later background PID reuse", runtime: "cli", workerRecordedAt: later(11000), alive: [410002], births: [[410002, 20000]], state: "interrupted" },
  ];
  for (const sample of cases) await t.test(sample.name, async () => {
    const task = structuredClone(native);
    task.execution.runtime = sample.runtime ?? "external";
    if ("startedAt" in sample) task.run.startedAt = sample.startedAt;
    if (sample.workerRecordedAt) task.run.workerRecordedAt = sample.workerRecordedAt;
    const before = structuredClone(task);
    const observed = await observeExecution(task, { isAlive: pid => sample.alive.includes(pid), readProcessStartTimes: async pids => {
      assert.ok(pids.every(pid => sample.alive.includes(pid)));
      if (sample.error) throw new Error("Synthetic permission failure");
      return (sample.births ?? []).map(([pid, offset]) => ({ pid, startedAt: later(offset) }));
    } });
    assert.equal(observed.state, sample.state);
    assert.deepEqual(task, before, "Observations do not clear PIDs, leases or attempts");
  });
});

test("EPERM proves neither identity nor original liveness when Windows reports a later birth", async t => {
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0, "Observation must never terminate any process");
    throw Object.assign(new Error("Synthetic process status"), { code: pid === native.run.workerPid ? "EPERM" : "ESRCH" });
  });
  const observed = await observeExecution(native, { readProcessStartTimes: async () => [{ pid: native.run.workerPid, startedAt: later(60000) }] });
  assert.equal(observed.state, "interrupted");
  assert.equal(observed.worker.alive, false);
});

test("a report batches process metadata and compares each recorded run separately", async () => {
  const newer = { ...native, run: { ...native.run, startedAt: later(20000) } };
  let reads = 0;
  const aliveReads = [];
  const rows = await observeExecutions([native, newer], { isAlive: pid => { aliveReads.push(pid); return pid === native.run.workerPid; }, readProcessStartTimes: async pids => {
    reads++;
    assert.deepEqual(pids, [native.run.workerPid]);
    return [{ pid: native.run.workerPid, startedAt: later(10000) }];
  } });
  assert.equal(reads, 1);
  assert.deepEqual(aliveReads.sort(), [native.run.runnerPid, native.run.workerPid], "each PID is checked once in this batch, not once per historical task");
  assert.deepEqual(rows.map(row => row.state), ["interrupted", "running"]);
  const fresh = await observeExecutions([newer], { isAlive: () => false });
  assert.equal(fresh[0].state, "interrupted", "no process observation survives into a later request");
});

async function fixture(t, maxAttempts = 3) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-process-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await registerAgent(root, { project: "fixture", agentId: "executor", agentType: "codex" });
  const queued = await createTask(root, { project: "fixture", title: "Preserve an interrupted attempt", goal: "Synthetic recovery", maxAttempts });
  const claimed = await claimTask(root, { project: "fixture", taskId: queued.id, expectedRevision: queued.revision, agentId: "executor", runnerPid: native.run.runnerPid });
  await recordTaskRun(root, { project: "fixture", taskId: queued.id, expectedRevision: claimed.revision, runnerPid: native.run.runnerPid, workerPid: native.run.workerPid });
  const file = path.join(root, "fixture", "workflow-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  const task = state.tasks.find(task => task.id === queued.id);
  task.run.startedAt = at;
  task.run.workerRecordedAt = at;
  task.checkpoint = { summary: "Retain partial work", attempt: task.attempts };
  await writeFile(file, JSON.stringify(state));
  const deps = { isAlive: pid => pid === native.run.workerPid, readProcessStartTimes: async () => [{ pid: native.run.workerPid, startedAt: later(60000) }] };
  return { root, file, task, deps };
}

test("handoff and recovery agree on reused workers without resetting attempts or losing the checkpoint", async t => {
  for (const maxAttempts of [1, 3]) await t.test(`attempt budget ${maxAttempts}`, async t => {
    const { root, file, task, deps } = await fixture(t, maxAttempts);
    const before = await readFile(file);
    const handoff = await getTaskHandoff(root, "fixture", task.id, deps);
    assert.equal(handoff.execution.observation.state, "interrupted");
    assert.equal(handoff.continuation.allowed, true);
    assert.equal(handoff.continuation.requiresAdditionalAttempt, maxAttempts === 1);
    assert.deepEqual(await readFile(file), before);
    const recovered = await recoverInterruptedTasks(root, "fixture", { taskId: task.id }, deps);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].task.status, maxAttempts === 1 ? "blocked" : "pending");
    assert.equal(recovered[0].task.attempts, task.attempts);
    assert.equal(recovered[0].task.maxAttempts, maxAttempts);
    assert.deepEqual(recovered[0].task.checkpoint, task.checkpoint);
    assert.deepEqual(recovered[0].task.execution, task.execution);
  });
});

test("recovery rechecks original-process evidence inside the workflow transaction", async t => {
  const { root, file, task, deps } = await fixture(t);
  const before = await readFile(file);
  let reads = 0;
  const changed = { ...deps, readProcessStartTimes: async () => ++reads === 1 ? [{ pid: native.run.workerPid, startedAt: later(60000) }] : [] };
  await assert.rejects(recoverInterruptedTasks(root, "fixture", { taskId: task.id }, changed), /Interrupted task lease is stale/);
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(await recoverInterruptedTasks(root, "fixture", { taskId: task.id }, { ...deps, readProcessStartTimes: async () => [] }), []);
  assert.deepEqual(await readFile(file), before);
});

test("a replacement worker records when its PID was observed without changing the claim", async t => {
  const { root, task } = await fixture(t);
  const lower = Date.now();
  const updated = await recordTaskWorker(root, { project: "fixture", taskId: task.id, expectedRevision: task.revision, runnerPid: task.run.runnerPid, workerPid: 410003 });
  assert.ok(Date.parse(updated.run.workerRecordedAt) >= lower);
  assert.equal(updated.run.startedAt, at);
  assert.equal(updated.run.workerPid, 410003);
  assert.equal(updated.revision, task.revision);
  assert.equal(updated.attempts, task.attempts);
  assert.equal((await getTask(root, "fixture", task.id)).run.workerRecordedAt, updated.run.workerRecordedAt);
});
