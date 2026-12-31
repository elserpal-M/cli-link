import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createTerminalDisplayObserver } from "../src/terminals.mjs";

const at = "2026-12-01T00:00:00.000Z", now = Date.parse(at) + 60000;
const record = (changes = {}) => ({ project: "display", id: "02e2bd70-7d3b-41a7-9dfc-0704690ebc41",
  runId: "1ef761a1-e8c2-4163-bb2b-2105da149c06", status: "exited", runnerPid: 410001, cliPid: 410002,
  lastHeartbeatAt: at, history: [
    { event: "runner_started", runId: "1ef761a1-e8c2-4163-bb2b-2105da149c06", runnerPid: 410001, at },
    { event: "cli_started", runId: "1ef761a1-e8c2-4163-bb2b-2105da149c06", cliPid: 410002, at },
  ], ...changes });
const births = pids => pids.map(pid => ({ pid, startedAt: new Date(now).toISOString() }));

test("a confirmed replaced run is shared across display refreshes without remembering live PIDs", async () => {
  const observe = createTerminalDisplayObserver(), row = record(), before = structuredClone(row);
  let queries = 0, liveness = 0;
  const deps = { now: () => now, isAlive: () => { liveness++; return true; },
    readProcessStartTimes: async pids => { queries++; return births(pids); } };
  assert.equal((await observe(row, deps)).state, "exited");
  assert.equal((await observe(row, deps)).state, "exited");
  assert.equal(queries, 1); assert.equal(liveness, 4);
  assert.deepEqual(row, before, "display does not rewrite the saved process lease");
  const fresh = createTerminalDisplayObserver();
  assert.equal((await fresh(row, { ...deps, readProcessStartTimes: async () => { queries++; return []; } })).state, "unknown");
  assert.equal(queries, 2, "a new display epoch starts with no old proof");
});

test("positive, missing, failed and within-tolerance creation evidence always gets a fresh query", async t => {
  for (const sample of ["original", "missing", "failed", "tolerance"]) await t.test(sample, async () => {
    const observe = createTerminalDisplayObserver(); let queries = 0;
    const deps = { now: () => now, isAlive: () => true, readProcessStartTimes: async pids => {
      queries++;
      if (sample === "failed") throw new Error("Synthetic unavailable process query");
      if (sample === "missing") return [];
      return pids.map(pid => ({ pid, startedAt: new Date(Date.parse(at) + (sample === "tolerance" ? 2000 : -1000)).toISOString() }));
    } };
    for (let i = 0; i < 2; i++) assert.equal((await observe(record(), deps)).state, "unknown");
    assert.equal(queries, 2);
  });
});

test("replacement proof belongs to the exact project, window, run, role, PID and spawn timestamp", async t => {
  for (const change of ["project", "window", "run", "pid", "role", "timestamp"]) await t.test(change, async () => {
    const observe = createTerminalDisplayObserver(), first = record();
    await observe(first, { now: () => now, isAlive: () => true, readProcessStartTimes: async pids => births(pids) });
    const next = structuredClone(first);
    if (change === "project") next.project = "other";
    if (change === "window") next.id = randomUUID();
    if (change === "run") { next.runId = randomUUID(); next.history.forEach(event => { event.runId = next.runId; }); }
    if (change === "pid") { next.runnerPid = 420001; next.cliPid = 420002; next.history[0].runnerPid = next.runnerPid; next.history[1].cliPid = next.cliPid; }
    if (change === "role") {
      [next.runnerPid, next.cliPid] = [next.cliPid, next.runnerPid];
      next.history[0].runnerPid = next.runnerPid; next.history[1].cliPid = next.cliPid;
    }
    if (change === "timestamp") next.history.forEach(event => { event.at = new Date(now + 1000).toISOString(); });
    let queries = 0;
    const result = await observe(next, { now: () => now + 120000, isAlive: () => true, readProcessStartTimes: async () => { queries++; return []; } });
    assert.equal(result.state, "unknown"); assert.equal(queries, 1);
  });
});

test("one replaced role cannot hide an unconfirmed survivor and dead PIDs are checked again", async () => {
  const observe = createTerminalDisplayObserver(), row = record(); let queries = 0;
  const deps = { now: () => now, isAlive: () => true, readProcessStartTimes: async pids => {
    queries++; return pids.includes(row.runnerPid) ? births([row.runnerPid]) : [];
  } };
  assert.equal((await observe(row, deps)).state, "unknown");
  assert.equal((await observe(row, deps)).state, "unknown"); assert.equal(queries, 2);
  assert.equal((await observe(row, { ...deps, isAlive: () => false })).state, "exited");
  assert.equal(queries, 2);
});

test("live heartbeats and a later process death are evaluated on every display", async () => {
  const observe = createTerminalDisplayObserver(); let live = true, checks = 0;
  const row = record({ status: "running", lastHeartbeatAt: new Date(now).toISOString() });
  const deps = { now: () => now, isAlive: () => { checks++; return live; },
    readProcessStartTimes: async () => { throw new Error("fresh heartbeat must not query process metadata"); } };
  assert.equal((await observe(row, deps)).state, "running");
  live = false;
  assert.equal((await observe(row, deps)).state, "exited");
  assert.equal(checks, 4);
});

test("an explicit unconfirmed stop and records without spawn evidence retain their existing semantics", async () => {
  const observe = createTerminalDisplayObserver(), deps = { now: () => now, isAlive: () => true,
    readProcessStartTimes: async pids => births(pids) };
  await observe(record(), deps);
  assert.equal((await observe(record({ lastError: "termination_unconfirmed" }), deps)).code, "termination_unconfirmed");
  assert.equal((await observe(record({ history: [] }), deps)).state, "unknown");
  assert.equal((await observe(record({ status: "running", lastHeartbeatAt: new Date(now).toISOString() }), { ...deps, isAlive: () => false })).state, "exited");
});

test("the bounded display proof set may evict old entries but never turns missing evidence into an exit", async () => {
  const observe = createTerminalDisplayObserver(), deps = { now: () => now, isAlive: () => true,
    readProcessStartTimes: async pids => births(pids) };
  const first = record(); await observe(first, deps);
  for (let i = 0; i < 256; i++) await observe(record({ id: randomUUID() }), deps);
  let queried = false;
  assert.equal((await observe(first, { ...deps, readProcessStartTimes: async () => { queried = true; return []; } })).state, "unknown");
  assert.equal(queried, true);
});
