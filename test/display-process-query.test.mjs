import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createDisplayProcessQuery, createDisplayProcessStartReader } from "../src/process-observation.mjs";
import { createTerminalDisplayObserver } from "../src/terminals.mjs";
import { createDisplayExecutionObserver } from "../src/handoff.mjs";

const deferred = () => Promise.withResolvers();
const nextTurn = () => new Promise(resolve => setImmediate(resolve));
const stamp = "2026-12-06T00:00:00.000Z";

function processFixture(overrides = {}) {
  const children = [], writes = [];
  const service = createDisplayProcessQuery({ platform: "win32", env: {}, clock: () => 0,
    launch(shell, args, options) {
      const child = Object.assign(new EventEmitter(), { pid: children.length + 1, exitCode: null,
        stdin: new PassThrough(), stdout: new PassThrough(), shell, args, options,
        kill() { this.killed = true; setImmediate(() => this.emit("close")); } });
      child.stdin.on("data", data => writes.push(data.toString()));
      children.push(child);
      return child;
    }, ...overrides });
  return { ...service, children, writes };
}

test("display reads reuse the shell but query fresh numeric IDs with separate reply boundaries", async t => {
  const view = processFixture();
  t.after(view.close);
  assert.deepEqual(await view.read([null, -1, "untrusted", 2 ** 40]), []);
  assert.equal(view.children.length, 0);
  const one = view.read([101, 101, 102, "untrusted"]), two = view.read([102]);
  assert.equal(view.children.length, 1);
  const [child] = view.children;
  assert.equal(child.options.windowsHide, true);
  assert.doesNotMatch(child.args.join(" "), /101|untrusted|CommandLine|Environment|Invoke-Expression/);
  assert.deepEqual(view.writes, ["101,102\n", "102\n"]);
  child.stdout.write(`101|${stamp}\r\n.\r\n999|${stamp}\n102|`);
  child.stdout.write(`${stamp}\n.\n`);
  assert.deepEqual(await one, [{ pid: 101, startedAt: stamp }]);
  assert.deepEqual(await two, [{ pid: 102, startedAt: stamp }]);
  const again = view.read([101]);
  child.stdout.write(".\n");
  assert.deepEqual(await again, []);
  assert.equal(view.writes.length, 3);
  assert.equal(view.children.length, 1);
});

test("shutdown discards incomplete observations and waits for the owned reader to close", async () => {
  const view = processFixture();
  const first = view.read([101]), second = view.read([102]);
  const [child] = view.children;
  child.stdout.write(`101|${stamp}\n`);
  let reaped = false;
  child.once("close", () => { reaped = true; });
  await Promise.all([view.close(), view.close()]);
  assert.equal(reaped, true);
  assert.deepEqual(await Promise.all([first, second, view.read([103])]), [[], [], []]);
  assert.equal(view.children.length, 1);
});

test("a stalled reader expires once and late output cannot enter a new batch", async t => {
  const view = processFixture({ timeoutMs: 60, env: { Path: "D:\\Tools" }, exists: async () => true });
  t.after(view.close);
  assert.deepEqual(await Promise.all([view.read([101]), view.read([102])]), [[], []]);
  assert.equal(view.children.length, 1);
  const [stalled] = view.children;
  assert.equal(stalled.killed, true);
  const fresh = view.read([101]);
  await nextTurn();
  stalled.stdout.write(`101|${stamp}\n.\n`);
  view.children[1].stdout.write(".\n");
  assert.deepEqual(await fresh, []);
  assert.equal(view.children.length, 2);
});

test("a broken input falls back within budget and an idle query is reaped", async t => {
  const view = processFixture({ idleMs: 25, env: { Path: "D:\\Tools" }, exists: async () => true });
  t.after(view.close);
  const result = view.read([301]);
  await nextTurn();
  view.children[0].stdin.emit("error", new Error("broken pipe"));
  await nextTurn();
  const fallback = view.children[1];
  assert.match(fallback.shell, /WindowsPowerShell/);
  const closed = once(fallback, "close");
  fallback.stdout.write(`301|${stamp}\n.\n`);
  assert.deepEqual(await result, [{ pid: 301, startedAt: stamp }]);
  await closed;
  assert.equal(fallback.killed, true);
});

test("Windows display helper observes a real child exit without caching birth or liveness", { skip: process.platform !== "win32" }, async t => {
  const readers = [];
  const view = createDisplayProcessQuery({ launch(...args) {
    const reader = spawn(...args); readers.push(reader); return reader;
  } });
  t.after(view.close);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child, "spawn");
  const first = await view.read([process.pid, child.pid]);
  assert.deepEqual(first.map(row => row.pid), [process.pid, child.pid]);
  const exited = once(child, "exit");
  child.kill(); await exited;
  assert.deepEqual(await view.read([child.pid, process.pid]), [first[0]]);
  assert.equal(readers.length, 1);
  await view.close();
  assert.ok(readers[0].exitCode !== null || readers[0].signalCode);
});

test("overlapping window and task lists share pending PIDs and retain no completed birth times", async () => {
  const gate = deferred(), calls = [];
  const read = createDisplayProcessStartReader(async pids => {
    calls.push(pids); await gate.promise;
    return pids.map(pid => ({ pid, startedAt: stamp }));
  });
  const a = read([101, 102, 101, -1, null]), b = read([102]), c = read([102, 103]);
  await nextTurn();
  assert.deepEqual(calls, [[101, 102], [103]]);
  gate.resolve();
  const [first, subset, mixed] = await Promise.all([a, b, c]);
  assert.deepEqual(first.map(row => row.pid), [101, 102]);
  assert.deepEqual(subset.map(row => row.pid), [102]);
  assert.deepEqual(mixed.map(row => row.pid), [102, 103]);
  first[1].startedAt = "changed";
  assert.equal(subset[0].startedAt, stamp);
  await read([102]); assert.deepEqual(calls.at(-1), [102]);
  assert.equal(calls.length, 3, "later reads must observe process reuse afresh");
});

test("failed and missing observations never survive the next display read", async () => {
  const gate = deferred(); let calls = 0;
  const read = createDisplayProcessStartReader(async () => {
    const call = ++calls;
    if (call === 1) { await gate.promise; throw new Error("query unavailable"); }
    return call === 2 ? [] : [{ pid: 201, startedAt: stamp }];
  });
  const first = read([201]), joined = read([201]);
  const results = Promise.allSettled([first, joined]); gate.resolve();
  assert.deepEqual((await results).map(result => result.status), ["rejected", "rejected"]);
  assert.equal(calls, 1);
  assert.deepEqual(await read([201]), []);
  assert.deepEqual(await read([201]), [{ pid: 201, startedAt: stamp }]);
  assert.equal(calls, 3);
});

test("a fresh display reader cannot reuse a query from a prior control epoch", async () => {
  const gate = deferred(); let calls = 0;
  const native = async pids => { const call = ++calls; if (call === 1) await gate.promise;
    return pids.map(pid => ({ pid, startedAt: call === 1 ? stamp : "2026-12-06T01:00:00.000Z" })); };
  const before = createDisplayProcessStartReader(native)([301]);
  const after = await createDisplayProcessStartReader(native)([301]);
  assert.equal(calls, 2); gate.resolve(); await before;
  assert.equal(after[0].startedAt, "2026-12-06T01:00:00.000Z");
});

test("window and task observers share a query without merging liveness or PID reuse decisions", async () => {
  const gate = deferred(); let queries = 0, alive = true;
  const read = createDisplayProcessStartReader(async pids => {
    queries++; await gate.promise;
    return pids.map(pid => ({ pid, startedAt: "2026-12-06T01:00:00.000Z" }));
  });
  const deps = { now: () => Date.parse(stamp) + 7200000, isAlive: () => alive, readProcessStartTimes: read };
  const record = { project: "fixture", id: "window", runId: "run", status: "exited", runnerPid: 410001, cliPid: 410002,
    lastHeartbeatAt: stamp, history: [
      { event: "runner_started", runId: "run", runnerPid: 410001, at: stamp },
      { event: "cli_started", runId: "run", cliPid: 410002, at: stamp } ] };
  const task = { project: "fixture", id: "task", status: "in_progress", attempts: 1,
    execution: { runtime: "external" }, run: { terminalId: "window", runId: "run", runnerPid: 410001, workerPid: 410002, startedAt: stamp } };
  const windowObserver = createTerminalDisplayObserver(), taskObserver = createDisplayExecutionObserver(deps);
  const window = windowObserver(record, deps), work = taskObserver([task]);
  await nextTurn(); assert.equal(queries, 1); gate.resolve();
  assert.equal((await window).state, "exited");
  assert.equal((await work)[0].state, "interrupted");
  alive = false;
  assert.equal((await windowObserver(record, deps)).state, "exited");
  assert.equal((await taskObserver([task]))[0].state, "interrupted");
  assert.equal(queries, 1, "existing negative evidence is preserved by the observers, not this reader");
});
