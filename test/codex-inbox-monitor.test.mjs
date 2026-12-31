import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { startCodexInboxMonitor } from "../src/terminals.mjs";
import { observeTerminalEvent } from "../src/terminal-activity.mjs";
import { readMessages, registerAgent } from "../src/workflow.mjs";

async function fixture(t, overrides = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-inbox-monitor-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    await fs.rm(base, { recursive: true, force: true });
  });
  const root = path.join(base, "data"), homeDirectory = path.join(base, "home"), project = "monitor";
  let clock = Date.parse("2026-11-02T00:00:00Z");
  const record = { schemaVersion: 1, id: randomUUID(), runId: randomUUID(), project, agentType: "codex",
    agentId: "monitor-cli", homeDirectory, cwd: base, installationRoot: base, nativeSessionId: randomUUID(),
    revision: 1, recover: true, autoReceive: true, status: "exited", runnerPid: 1001, cliPid: 1002,
    history: [], requests: [], startup: { mode: "saved", panelApprovals: true },
    launchRequestedAt: new Date(clock - 10000).toISOString(), lastHeartbeatAt: new Date(clock).toISOString(),
    updatedAt: new Date(clock).toISOString(), recoverySettings: { intervalSeconds: 1, maxMinutes: 0 }, ...overrides };
  const file = path.join(root, ".runtime", "terminals", project, record.id + ".json");
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(homeDirectory);
  await fs.writeFile(file, JSON.stringify(record));
  const read = () => fs.readFile(file, "utf8").then(JSON.parse);
  const patch = async value => fs.writeFile(file, JSON.stringify({ ...await read(), ...value }));
  const deps = { now: () => clock, isAlive: () => false, readProcessStartTimes: async () => [],
    codexQueueAvailable: false, listTasks: async () => [], readMessages: async () => [],
    readCodexTurn: async () => { throw new Error("unexpected native read"); },
    queueCodexMessage: async () => { throw new Error("unexpected native send"); } };
  // startCodexInboxMonitor copies dependency properties at creation; mutable
  // delegates let the real timer callback observe each test's new process state.
  let tick;
  const delegate = Object.fromEntries(Object.entries(deps).map(([key, value]) => [key,
    typeof value === "function" ? (...args) => deps[key](...args) : value]));
  const timer = t.mock.method(globalThis, "setInterval", (callback, interval) => {
    assert.equal(interval, 3000); tick = callback; return { unref() {} };
  });
  const active = startCodexInboxMonitor(root, delegate);
  timer.mock.restore(); t.after(() => active.close());
  const settle = async () => {
    const current = await read();
    await patch({ codexRecovery: { runId: current.runId, sessionId: current.nativeSessionId,
      state: "unavailable", code: "terminal_not_ready", checkedAt: new Date(clock - 3000).toISOString(), attempts: 0 } });
  };
  return { root, file, record, deps, read, patch, settle, tick: () => tick(), close: () => active.close(), advance: ms => { clock += ms; } };
}

function traceIO(t, f) {
  const counts = { recordReads: 0, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 };
  const original = Object.fromEntries(["readFile", "rename", "mkdir"].map(key => [key, fs[key]]));
  const projectLock = path.join(path.dirname(f.file), ".lock"), recoveryLock = f.file.replace(/\.json$/, ".recovery.lock");
  fs.readFile = async (...args) => { if (String(args[0]) === f.file) counts.recordReads++; return original.readFile(...args); };
  fs.rename = async (...args) => { if (String(args[1]) === f.file) counts.recordWrites++; return original.rename(...args); };
  fs.mkdir = async (...args) => {
    if (String(args[0]) === projectLock) counts.projectLocks++;
    if (String(args[0]) === recoveryLock) counts.recoveryLocks++;
    return original.mkdir(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { Object.assign(fs, original); syncBuiltinESMExports(); });
  return { counts, reset() { for (const key of Object.keys(counts)) counts[key] = 0; } };
}

test("the real monitor records the first stopped observation, then avoids delivery locks and rewrites", async t => {
  const f = await fixture(t), io = traceIO(t, f);
  await f.tick();
  assert.deepEqual(io.counts, { recordReads: 4, recordWrites: 1, projectLocks: 2, recoveryLocks: 2 });
  const saved = await f.read(), before = await fs.readFile(f.file, "utf8"), modified = (await fs.stat(f.file)).mtimeMs;
  assert.equal(saved.codexRecovery.code, "terminal_not_ready");
  io.reset(); f.advance(3000); await f.tick();
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before); assert.equal((await fs.stat(f.file)).mtimeMs, modified);
  io.reset(); f.advance(3000); await f.tick();
  assert.deepEqual(io.counts, { recordReads: 0, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
});

test("autoReceive alone skips a stopped window without inventing a recovery state", async t => {
  const f = await fixture(t, { recover: false }), io = traceIO(t, f), before = await fs.readFile(f.file, "utf8");
  io.reset(); await f.tick();
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before); assert.equal((await f.read()).codexRecovery, undefined);
});

test("a deferred Codex window stays quiet after its first observation and starts monitoring on launch", async t => {
  const window = await fixture(t, { status: "created", runId: null, nativeSessionId: null, runnerPid: null, cliPid: null,
    launchRequestedAt: null, lastHeartbeatAt: null });
  const trace = traceIO(t, window);
  await window.tick();
  const before = await window.read();
  assert.equal(before.codexRecovery.code, "terminal_not_ready");
  trace.reset();
  for (let pass = 0; pass < 16; pass++) { window.advance(3000); await window.tick(); }
  assert.deepEqual(trace.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.deepEqual(await window.read(), before);
  await window.patch({ status: "starting", runId: randomUUID(), launchRequestedAt: new Date(window.deps.now()).toISOString() });
  await window.tick();
  assert.equal((await window.read()).codexRecovery.code, "codex_startup_wait");
  assert.ok(trace.counts.projectLocks > 0 && trace.counts.recoveryLocks > 0);
});

test("a dead runner with a saved running status records its first stop only once", async t => {
  const f = await fixture(t, { status: "running" }), io = traceIO(t, f);
  await f.tick();
  assert.deepEqual(io.counts, { recordReads: 4, recordWrites: 1, projectLocks: 2, recoveryLocks: 2 });
  const saved = await f.read(), before = await fs.readFile(f.file, "utf8");
  assert.equal(saved.status, "running", "the optimization does not rewrite the launch history");
  assert.equal(saved.codexRecovery.code, "terminal_not_ready");
  io.reset(); f.advance(3000); await f.tick();
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before);
});

test("an unclaimed saved launch avoids repeated locks after its registration window and accepts a late runner", async t => {
  const f = await fixture(t, { status: "starting", runnerPid: null, cliPid: null }), io = traceIO(t, f);
  await f.tick();
  assert.equal((await f.read()).codexRecovery.code, "terminal_not_ready");
  f.advance(19000); io.reset(); await f.tick();
  assert.ok(io.counts.projectLocks > 0, "normal startup observation continues during the registration window");
  const before = await fs.readFile(f.file, "utf8");
  f.advance(3000); io.reset(); await f.tick();
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before);
  f.advance(3000);
  await f.patch({ status: "running", runnerPid: 2001, cliPid: 2002, lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
  f.deps.isAlive = () => true;
  f.deps.readCodexTurn = async () => ({ id: "late-turn", status: "inProgress" });
  await f.tick();
  const resumed = await f.read();
  assert.equal(resumed.runId, f.record.runId);
  assert.equal(resumed.codexRecovery.state, "running");
});

test("a healthy guard keeps checking on schedule, saves at 30s and rechecks a change under lock", async t => {
  const window = await fixture(t, { status: "running", autoReceive: false });
  const trace = traceIO(t, window);
  window.deps.isAlive = () => true;
  let status = "inProgress", checks = 0;
  window.deps.readCodexTurn = async () => { checks++; return { status }; };
  await window.tick();
  const first = await window.read();
  assert.equal(first.codexRecovery.state, "running");
  trace.reset();
  for (let pass = 0; pass < 9; pass++) { window.advance(3000); await window.tick(); }
  assert.equal(checks, 10);
  assert.equal(trace.counts.projectLocks + trace.counts.recoveryLocks + trace.counts.recordWrites, 0);
  assert.deepEqual(await window.read(), first);
  window.advance(3000); await window.tick();
  assert.equal(trace.counts.recordWrites, 1);
  assert.equal((await window.read()).codexRecovery.checkedAt, new Date(window.deps.now()).toISOString());
  status = "completed";
  window.advance(3000); await window.tick();
  assert.equal((await window.read()).codexRecovery.state, "watching");
  assert.equal(checks, 13);
  assert.equal(trace.counts.recoveryLocks, 2);
  window.advance(12000); await window.tick();
  assert.equal((await window.read()).codexRecovery.code, "terminal_not_ready");
});

test("an untouched first-input wait stays quiet for 48 seconds and detects a new session", async t => {
  const window = await fixture(t, { status: "running", nativeSessionId: null });
  const trace = traceIO(t, window);
  window.deps.isAlive = () => true;
  await window.tick();
  trace.reset();
  for (let pass = 1; pass <= 16; pass++) {
    window.advance(3000);
    if (pass % 5 === 0) await window.patch({ lastHeartbeatAt: new Date(window.deps.now()).toISOString() });
    await window.tick();
  }
  assert.equal(trace.counts.recordWrites, 1);
  assert.equal(trace.counts.projectLocks, 1);
  assert.equal(trace.counts.recoveryLocks, 1);
  await window.patch({ nativeSessionId: randomUUID() });
  window.deps.readCodexTurn = async () => ({ status: "inProgress" });
  window.advance(3000); await window.tick();
  assert.equal((await window.read()).codexRecovery.state, "running");
  assert.equal(trace.counts.recoveryLocks, 3);
});

test("a launch awaiting its first native session still reaches the startup timeout", async t => {
  const f = await fixture(t, { status: "starting", runnerPid: null, cliPid: null, nativeSessionId: null });
  await f.tick();
  assert.equal((await f.read()).codexRecovery.code, "codex_startup_wait");
  f.advance(110000); await f.tick();
  assert.equal((await f.read()).codexRecovery.code, "codex_startup_timeout");
});

test("a missing session cannot clear this run's user hold and a real session resumes observation", async context => {
  const sample = await fixture(context, { status: "running", nativeSessionId: null });
  sample.deps.isAlive = () => true;
  const held = { runId: sample.record.runId, state: "waiting_for_user", code: "codex_interrupted", attempts: 2 };
  await sample.patch({ codexRecovery: held });
  const trace = traceIO(context, sample);
  await sample.tick();
  sample.advance(125000);
  await sample.patch({ lastHeartbeatAt: new Date(sample.deps.now()).toISOString() });
  await sample.tick();
  assert.deepEqual((await sample.read()).codexRecovery, held);
  assert.equal(trace.counts.recordWrites, 0);
  sample.deps.readCodexTurn = async () => ({ id: randomUUID(), status: "inProgress" });
  await sample.patch({ nativeSessionId: randomUUID() });
  await sample.tick();
  assert.equal((await sample.read()).codexRecovery.state, "running");
});

test("a live empty window does not turn into a failed startup solely because no first input was saved", async t => {
  const f = await fixture(t, { status: "running", nativeSessionId: null });
  f.deps.isAlive = () => true;
  await f.tick();
  assert.equal((await f.read()).codexRecovery.code, "codex_initial_input_unconfirmed");
  f.advance(180000); await f.patch({ lastHeartbeatAt: new Date(f.deps.now()).toISOString() }); await f.tick();
  const waiting = await f.read();
  assert.equal(waiting.codexRecovery.state, "waiting_for_session");
  assert.equal(waiting.codexRecovery.code, "codex_initial_input_unconfirmed");
  assert.equal(waiting.codexRecovery.attempts, 0);
  assert.equal(waiting.codexRecovery.lastAttempt, undefined);
  assert.equal(waiting.codexInbox, undefined);
  await f.patch({ nativeSessionId: randomUUID() });
  f.advance(3000);
  f.deps.readCodexTurn = async () => ({ id: randomUUID(), status: "inProgress" });
  await f.tick();
  assert.equal((await f.read()).codexRecovery.state, "running");
});

test("task launches and past native identity retain their missing-session timeout", async t => {
  for (const patch of [{ launchTaskId: "first-task" }, { taskResume: { taskId: "old-task" } },
    { previousNativeSessionIds: [randomUUID()] }, { nativeSessionSource: "owned_session_meta" }]) {
    await t.test(Object.keys(patch)[0], async t => {
      const f = await fixture(t, { status: "running", nativeSessionId: null, ...patch });
      f.deps.isAlive = () => true;
      f.advance(180000); await f.patch({ lastHeartbeatAt: new Date(f.deps.now()).toISOString() }); await f.tick();
      assert.equal((await f.read()).codexRecovery.code, "codex_startup_timeout");
      assert.equal((await f.read()).codexRecovery.attempts, 0);
    });
  }
});

test("inbox-only stale running records also avoid locks after both processes exited", async t => {
  const f = await fixture(t, { status: "running", recover: false }), io = traceIO(t, f);
  const before = await fs.readFile(f.file, "utf8"); io.reset();
  await f.tick();
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before);
});

test("a running record without a confirmed runner PID retains normal observation", async t => {
  for (const runnerPid of [null, 0]) await t.test(String(runnerPid), async t => {
    const f = await fixture(t, { status: "running", runnerPid }); await f.settle();
    const io = traceIO(t, f); await f.tick();
    assert.ok(io.counts.recoveryLocks > 0); assert.ok(io.counts.projectLocks > 0);
  });
});

test("live and unknown PIDs keep the original delivery path", async t => {
  for (const mode of ["live", "undefined", "exception"]) await t.test(mode, async t => {
    const f = await fixture(t); await f.settle();
    let calls = 0;
    f.deps.isAlive = () => { if (mode === "exception" && calls++ === 0) throw new Error("unknown PID");
      return mode === "undefined" ? undefined : mode !== "exception"; };
    const io = traceIO(t, f); await f.tick();
    assert.ok(io.counts.recoveryLocks > 0); assert.ok(io.counts.projectLocks > 0);
  });
});

test("a stopped stale run stays quiet if a short-lived process reuses a PID between polls", async context => {
  const sample = await fixture(context, { status: "running" });
  await sample.settle();
  await sample.patch({ history: ["runner", "cli"].map(role => ({ event: role + "_started", runId: sample.record.runId,
    [role + "Pid"]: sample.record[role + "Pid"], at: sample.record.launchRequestedAt })) });
  sample.advance(60000);
  const trace = traceIO(context, sample);
  await sample.tick();
  const before = await sample.read();
  let queries = 0, transientPid;
  sample.deps.isAlive = pid => pid === transientPid;
  sample.deps.readProcessStartTimes = async () => { queries++; transientPid = null; return []; };
  trace.reset();
  for (let pass = 0; pass < 16; pass++) {
    transientPid = pass % 2 ? sample.record.runnerPid : sample.record.cliPid;
    sample.advance(3000); await sample.tick();
  }
  context.diagnostic(JSON.stringify({ queries, ...trace.counts }));
  assert.equal(queries, 0);
  assert.deepEqual(trace.counts, { recordReads: 0, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.deepEqual(await sample.read(), before);
  sample.deps.isAlive = () => true;
  sample.deps.readCodexTurn = async () => ({ id: randomUUID(), status: "inProgress" });
  await sample.patch({ lastHeartbeatAt: new Date(sample.deps.now()).toISOString() });
  await sample.tick();
  assert.equal((await sample.read()).codexRecovery.state, "running");
});

test("one occupied PID on a stale unavailable run is rechecked without delivery or exit caching", async context => {
  for (const occupied of ["runner", "cli"]) await context.test(occupied, async scope => {
    const sample = await fixture(scope, { status: "running" });
    await sample.settle();
    await sample.patch({ history: ["runner", "cli"].map(role => ({ event: role + "_started", runId: sample.record.runId,
      [role + "Pid"]: sample.record[role + "Pid"], at: sample.record.launchRequestedAt })) });
    sample.advance(60000);
    const before = await sample.read(), trace = traceIO(scope, sample);
    let queries = 0, probes = 0;
    sample.deps.isAlive = pid => { probes++; return pid === sample.record[occupied + "Pid"]; };
    sample.deps.readProcessStartTimes = async () => { queries++; return []; };
    await sample.tick();
    trace.reset(); probes = 0; queries = 0;
    for (let poll = 0; poll < 100; poll++) { sample.advance(3000); await sample.tick(); }
    scope.diagnostic(JSON.stringify({ occupied, probes, queries, ...trace.counts }));
    assert.equal(probes, 200);
    assert.equal(queries, 0);
    assert.deepEqual(trace.counts, { recordReads: 0, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
    assert.deepEqual(await sample.read(), before);
    sample.deps.isAlive = () => true;
    await sample.tick();
    assert.ok(queries > 0 && trace.counts.projectLocks > 0);
    await sample.patch({ lastHeartbeatAt: new Date(sample.deps.now()).toISOString() });
    sample.deps.readCodexTurn = async () => ({ id: randomUUID(), status: "inProgress" });
    sample.advance(3000); await sample.tick();
    assert.equal((await sample.read()).codexRecovery.state, "running");
  });
});

test("stopped observations require stale heartbeats and both PIDs, and expire on a new launch", async context => {
  for (const mode of ["recent", "missing-heartbeat", "missing-cli", "reopened", "new-spawn"]) {
    await context.test(mode, async scope => {
      const sample = await fixture(scope, { status: "running" });
      await sample.settle();
      if (mode !== "recent") sample.advance(60000);
      if (mode === "missing-heartbeat") await sample.patch({ lastHeartbeatAt: null });
      if (mode === "missing-cli") await sample.patch({ cliPid: null });
      await sample.tick();
      if (mode === "reopened") await sample.patch({ runId: randomUUID(), nativeSessionId: randomUUID(),
        revision: 2, runnerPid: 2001, cliPid: 2002, lastHeartbeatAt: new Date(sample.deps.now()).toISOString() });
      if (mode === "new-spawn") await sample.patch({ history: [{ event: "runner_started", runId: sample.record.runId,
        runnerPid: sample.record.runnerPid, at: new Date(sample.deps.now()).toISOString() }] });
      const trace = traceIO(scope, sample);
      sample.deps.isAlive = () => true;
      sample.deps.readCodexTurn = async () => ({ id: randomUUID(), status: "inProgress" });
      sample.advance(3000); await sample.tick();
      assert.ok(trace.counts.projectLocks > 0);
      if (mode === "recent" || mode === "reopened") assert.equal((await sample.read()).codexRecovery.state, "running");
    });
  }
});

test("confirmed recycled PIDs stop repeated process queries and delivery locks", async t => {
  const f = await fixture(t); await f.settle();
  await f.patch({ lastHeartbeatAt: new Date(f.deps.now() - 60000).toISOString(), history: ["runner", "cli"].map(role => ({ event: role + "_started", runId: f.record.runId,
    [role + "Pid"]: f.record[role + "Pid"], at: new Date(f.deps.now() - 20000).toISOString() })) });
  let queries = 0;
  f.deps.isAlive = () => true;
  f.deps.readProcessStartTimes = async pids => { queries++; return pids.map(pid => ({ pid, startedAt: new Date(f.deps.now()).toISOString() })); };
  const io = traceIO(t, f), before = await fs.readFile(f.file, "utf8"); io.reset();
  await f.tick(); assert.equal(queries, 1);
  assert.deepEqual(io.counts, { recordReads: 1, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  io.reset(); f.advance(3000); await f.tick();
  assert.equal(queries, 1); assert.deepEqual(io.counts, { recordReads: 0, recordWrites: 0, projectLocks: 0, recoveryLocks: 0 });
  assert.equal(await fs.readFile(f.file, "utf8"), before);
});

test("recycled-process evidence expires for a changed generation or spawn receipt", async t => {
  for (const field of ["runId", "revision", "runnerPid", "cliPid", "spawnReceipt"]) await t.test(field, async t => {
    const f = await fixture(t); await f.settle();
    const history = ["runner", "cli"].map(role => ({ event: role + "_started", runId: f.record.runId,
      [role + "Pid"]: f.record[role + "Pid"], at: new Date(f.deps.now() - 20000).toISOString() }));
    await f.patch({ history, lastHeartbeatAt: new Date(f.deps.now() - 60000).toISOString() }); let queries = 0;
    f.deps.isAlive = () => true;
    f.deps.readProcessStartTimes = async pids => { queries++; return pids.map(pid => ({ pid, startedAt: new Date(f.deps.now()).toISOString() })); };
    await f.tick(); assert.equal(queries, 1);
    const change = { runId: randomUUID(), revision: 2, runnerPid: 2001, cliPid: 2002 };
    await f.patch(field === "spawnReceipt" ? { history: history.map(e => ({ ...e, at: new Date(f.deps.now()).toISOString() })) } : { [field]: change[field] });
    f.deps.readProcessStartTimes = async () => { queries++; return []; };
    const io = traceIO(t, f); f.advance(3000); await f.tick();
    assert.ok(io.counts.projectLocks > 0); assert.ok(io.counts.recoveryLocks > 0);
  });
});

test("missing or inconclusive creation times never become stopped-process evidence", async t => {
  for (const mode of ["missing", "same-start", "throws"]) await t.test(mode, async t => {
    const f = await fixture(t); await f.settle();
    const startedAt = new Date(f.deps.now() - 20000).toISOString();
    await f.patch({ lastHeartbeatAt: new Date(f.deps.now() - 60000).toISOString(), history: ["runner", "cli"].map(role => ({ event: role + "_started", runId: f.record.runId,
      [role + "Pid"]: f.record[role + "Pid"], at: startedAt })) });
    f.deps.isAlive = () => true; let queries = 0;
    f.deps.readProcessStartTimes = async pids => { queries++; if (mode === "throws") throw new Error("unavailable");
      return mode === "missing" ? [] : pids.map(pid => ({ pid, startedAt })); };
    const io = traceIO(t, f); await f.tick(); const first = queries;
    assert.ok(io.counts.projectLocks > 0); io.reset(); f.advance(3000); await f.tick();
    assert.ok(queries > first); assert.ok(io.counts.projectLocks > 0);
  });
});

test("a later unknown PID observation cannot be cached as proof of exit", async t => {
  const f = await fixture(t); await f.settle();
  await f.patch({ lastHeartbeatAt: new Date(f.deps.now() - 60000).toISOString(),
    history: ["runner", "cli"].map(role => ({ event: role + "_started", runId: f.record.runId,
      [role + "Pid"]: f.record[role + "Pid"], at: new Date(f.deps.now() - 20000).toISOString() })) });
  let probes = 0, queries = 0;
  f.deps.isAlive = () => ++probes <= 2 ? true : undefined;
  f.deps.readProcessStartTimes = async () => { queries++; return []; };
  const io = traceIO(t, f); await f.tick();
  assert.equal(queries, 1); assert.ok(io.counts.projectLocks > 0);
  io.reset(); f.advance(3000); await f.tick();
  assert.ok(io.counts.projectLocks > 0, "an unknown process must still reach the original locked checks");
});

test("a change during process-creation lookup cannot populate stopped evidence for a new run", async t => {
  for (const field of ["runId", "spawnReceipt", "sessionRecovery"]) await t.test(field, async t => {
    const f = await fixture(t); await f.settle();
    const history = ["runner", "cli"].map(role => ({ event: role + "_started", runId: f.record.runId,
      [role + "Pid"]: f.record[role + "Pid"], at: new Date(f.deps.now() - 20000).toISOString() }));
    await f.patch({ history, lastHeartbeatAt: new Date(f.deps.now() - 60000).toISOString() });
    f.deps.isAlive = () => true; let first = true;
    f.deps.readProcessStartTimes = async pids => {
      if (first) {
        first = false;
        await f.patch(field === "runId" ? { runId: randomUUID(), revision: 2 }
          : field === "spawnReceipt" ? { history: history.map(e => ({ ...e, at: new Date(f.deps.now()).toISOString() })) }
            : { sessionRecovery: { state: "failed", code: "synthetic_failed" } });
      }
      return pids.map(pid => ({ pid, startedAt: new Date(f.deps.now()).toISOString() }));
    };
    const io = traceIO(t, f); await f.tick();
    assert.ok(io.counts.projectLocks > 0); assert.ok(io.counts.recoveryLocks > 0);
  });
});

test("fresh records cannot skip a replacement generation discovered during PID inspection", async t => {
  for (const field of ["runId", "nativeSessionId", "revision", "runnerPid", "cliPid", "recover", "autoReceive", "recoverySettings", "reopen"])
    await t.test(field, async t => {
      const f = await fixture(t, field === "reopen" ? { status: "running" } : {}); await f.settle();
      const changes = { runId: randomUUID(), nativeSessionId: randomUUID(), revision: 2, runnerPid: 2001, cliPid: 2002,
        recover: false, autoReceive: false, recoverySettings: { intervalSeconds: 2, maxMinutes: 0 } };
      let first = true, reads = 0;
      f.deps.readCodexTurn = async () => { reads++; return { id: "new-turn", status: "inProgress" }; };
      f.deps.isAlive = async pid => {
        if (first) {
          first = false;
          await f.patch(field === "reopen" ? { runId: randomUUID(), nativeSessionId: randomUUID(), status: "running",
            revision: 2, runnerPid: 2001, cliPid: 2002 } : { [field]: changes[field] });
        }
        return field === "reopen" && [2001, 2002].includes(pid);
      };
      const io = traceIO(t, f); await f.tick();
      assert.ok(io.counts.projectLocks > 0, "a fresh generation must reach the original locked path");
      if (field === "reopen") { assert.ok(reads > 0); assert.equal((await f.read()).codexRecovery.state, "running"); }
    });
});

test("fresh semantic changes and unsettled stop states retain normal observation", async t => {
  const patches = [
    { lastError: "termination_unconfirmed" }, { status: "starting" }, { status: "launch_unknown", runnerPid: null },
    { sessionRecovery: { state: "unknown" } }, { sessionRecovery: { state: "failed", code: "synthetic_failed" } },
    { sessionRecovery: { state: "requested", deadlineAt: Date.parse("2026-11-02T00:01:00Z") } },
  ];
  for (const [index, patch] of patches.entries()) await t.test(String(index), async t => {
    const f = await fixture(t); await f.settle(); let first = true;
    f.deps.isAlive = async () => { if (first) { first = false; await f.patch(patch); } return false; };
    const io = traceIO(t, f); await f.tick();
    assert.ok(io.counts.recoveryLocks > 0); assert.ok(io.counts.recordWrites > 0);
    if (patch.sessionRecovery?.state === "failed") assert.equal((await f.read()).codexRecovery.code, "synthetic_failed");
  });
});

test("all pending recovery states still expire and notify through the real monitor", async t => {
  for (const state of ["requested", "stopping", "starting", "ready"]) await t.test(state, async t => {
    const f = await fixture(t); await f.settle();
    const threadId = randomUUID(), agentId = "codex-desktop-" + threadId;
    await registerAgent(f.root, { project: f.record.project, agentId, agentType: "codex", runtime: "desktop" });
    await f.patch({ desktopSource: { threadId }, sessionRecovery: { state, requestId: randomUUID(),
      fromSessionId: f.record.nativeSessionId, deadlineAt: f.deps.now() + 3000 } });
    const io = traceIO(t, f); await f.tick();
    assert.equal((await f.read()).codexRecovery.code, "codex_session_recovery_pending");
    f.advance(3000); await f.tick();
    assert.equal((await f.read()).sessionRecovery.code, "codex_session_recovery_timeout");
    assert.equal((await readMessages(f.root, { project: f.record.project, toAgentId: agentId })).length, 1);
    assert.ok(io.counts.recoveryLocks >= 2);
  });
});

test("skipping stopped delivery still clears old approvals and preserves a live old hook", async t => {
  for (const mode of ["dead-hook", "expired", "live-hook"]) await t.test(mode, async t => {
    const f = await fixture(t, { status: "running" });
    const oldRunId = f.record.runId, oldSessionId = f.record.nativeSessionId;
    await observeTerminalEvent(f.root, { project: f.record.project, terminalId: f.record.id, runId: oldRunId },
      { hook_event_name: "PermissionRequest", session_id: oldSessionId, cwd: f.record.cwd,
        tool_name: "Bash", tool_input: { command: "git status --short", description: "Synthetic approval" } },
      { ...f.deps, hookPid: 9000 });
    await f.patch({ status: "error", runId: randomUUID(), nativeSessionId: randomUUID() }); await f.settle();
    if (mode === "expired") f.advance(600001);
    f.deps.isAlive = pid => pid === 9000 && mode !== "dead-hook";
    const activityFile = path.join(f.record.homeDirectory, "bridge-activity.json"), before = await fs.readFile(activityFile, "utf8");
    assert.match(before, /Synthetic approval/);
    const io = traceIO(t, f); await f.tick();
    assert.equal(io.counts.recoveryLocks, 0); assert.equal(io.counts.projectLocks, 0); assert.equal(io.counts.recordWrites, 0);
    const after = await fs.readFile(activityFile, "utf8");
    if (mode === "live-hook") assert.equal(after, before);
    else {
      const activity = JSON.parse(after);
      assert.equal(activity.runId, oldRunId); assert.equal(activity.sessionId, oldSessionId);
      assert.equal(activity.approval.state, "native"); assert.equal(activity.approval.canAllow, false);
      assert.equal(activity.approval.preview, undefined);
    }
  });
});

test("closing an inbox monitor waits for its in-flight observation and prevents later passes", { timeout: 10000 }, async t => {
  const f = await fixture(t); await f.settle();
  let release, entered, probes = 0;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  f.deps.isAlive = async () => { probes++; entered(); await gate; return false; };
  const pass = f.tick(); await started;
  const closing = f.close(); assert.equal(f.close(), closing);
  let finished = false; Promise.resolve(closing).then(() => { finished = true; });
  try {
    await new Promise(setImmediate); assert.equal(finished, false);
  } finally { release(); await pass; await closing; }
  const before = await fs.readFile(f.file, "utf8"), previousProbes = probes;
  await f.tick(); await f.close();
  assert.equal(probes, previousProbes); assert.equal(await fs.readFile(f.file, "utf8"), before);
});
