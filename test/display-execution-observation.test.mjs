import assert from "node:assert/strict";
import test from "node:test";
import { createDisplayExecutionObserver, observeExecution } from "../src/handoff.mjs";

const at = "2026-12-01T00:00:00.000Z", later = "2026-12-01T00:01:00.000Z";
const task = { id: "task", project: "fixture", status: "in_progress", attempts: 1,
  execution: { runtime: "external", attempt: 1 },
  run: { runId: "original", terminalId: "window", startedAt: at, workerPid: 410002 } };

test("display refresh reuses only proven replacement of the same recorded run", async () => {
  let queries = 0, aliveQueries = 0;
  const deps = { isAlive: () => { aliveQueries++; return true; }, readProcessStartTimes: async pids => {
    queries++; assert.deepEqual(pids, [410002]); return [{ pid: 410002, startedAt: later }];
  } };
  const observe = createDisplayExecutionObserver(deps), before = structuredClone(task);
  for (let i = 0; i < 3; i++) {
    const [row] = await observe([task]); assert.equal(row.state, "interrupted"); assert.equal(row.worker.alive, false);
  }
  assert.equal(queries, 1); assert.equal(aliveQueries, 3, "liveness itself is never cached");
  assert.deepEqual(task, before);
  await observeExecution(task, deps); assert.equal(queries, 2, "detail and control use fresh process evidence");
  await createDisplayExecutionObserver(deps)([task]); assert.equal(queries, 3, "separate dashboards do not share evidence");
});

test("current processes, missing evidence, query failures and tolerance are checked each time", async t => {
  for (const scenario of ["current", "missing", "failed", "tolerance"]) await t.test(scenario, async () => {
    let queries = 0;
    const observe = createDisplayExecutionObserver({ isAlive: () => true, readProcessStartTimes: async () => {
      queries++; if (scenario === "failed") throw new Error("synthetic inaccessible process");
      return scenario === "missing" ? [] : [{ pid: 410002, startedAt: scenario === "tolerance" ? "2026-12-01T00:00:02.000Z" : at }];
    } });
    assert.equal((await observe([task]))[0].state, "running");
    assert.equal((await observe([task]))[0].state, "running"); assert.equal(queries, 2);
  });
});

test("a new run or receipt using the same PID cannot inherit a historical negative", async () => {
  let queries = 0;
  const observe = createDisplayExecutionObserver({ isAlive: () => true, readProcessStartTimes: async () => {
    queries++; return queries === 1 ? [{ pid: 410002, startedAt: later }] : [];
  } });
  assert.equal((await observe([task]))[0].state, "interrupted");
  const changedRuns = [
    { ...task, run: { ...task.run, runId: "new-run" } },
    { ...task, run: { ...task.run, workerRecordedAt: later } },
    { ...task, run: { ...task.run, startedAt: later } },
    { ...task, execution: { ...task.execution, attempt: 2 } },
    { ...task, project: "other-project" },
    { ...task, id: "another-task" },
  ];
  for (const next of changedRuns) assert.equal((await observe([next]))[0].state, "running");
  assert.equal(queries, 1 + changedRuns.length);
  assert.equal((await observe([task]))[0].state, "interrupted");
  assert.equal(queries, 1 + changedRuns.length);
});

test("mixed original and later runs compare each receipt separately and keep missing timestamps conservative", async () => {
  let queries = 0;
  const observe = createDisplayExecutionObserver({ isAlive: () => true, readProcessStartTimes: async () => {
    queries++; return [{ pid: 410002, startedAt: later }];
  } });
  const newer = { ...task, run: { ...task.run, startedAt: "2026-12-01T00:02:00.000Z" } };
  const unknown = { ...task, run: { ...task.run, startedAt: null } };
  for (let i = 0; i < 2; i++) assert.deepEqual((await observe([task, newer, unknown])).map(row => row.state), ["interrupted", "running", "running"]);
  assert.equal(queries, 2, "a surviving run sharing a reused PID still needs a fresh query");
});

test("display evidence is bounded and eviction triggers a fresh check", async () => {
  let queries = 0;
  const observe = createDisplayExecutionObserver({ isAlive: () => true, readProcessStartTimes: async () => {
    queries++; return [{ pid: 410002, startedAt: later }];
  } });
  for (let i = 0; i < 513; i++) await observe([{ ...task, id: "historical-" + i }]);
  assert.equal(queries, 513);
  await observe([{ ...task, id: "historical-512" }]); assert.equal(queries, 513);
  await observe([{ ...task, id: "historical-0" }]); assert.equal(queries, 514);
});
