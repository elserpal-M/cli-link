import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { heartbeatAgent, invalidateWorkflowProjections, listAgents, registerAgent, withProjectLock } from "../src/workflow.mjs";

async function until(check) {
  const end = performance.now() + 10000;
  while (!await check()) { assert.ok(performance.now() < end, "monitor did not reach the expected boundary"); await delay(5); }
}

async function fixture(t, names = ["a", "b", "c"]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-heartbeat-tick-"));
  const root = path.join(directory, "data"), project = "heartbeat-tick", native = { ...fs };
  const f = { root, project, time: Date.parse("2026-11-07T12:00:00Z"), rows: [], writes: 0, writtenBytes: 0, attempts: 0, monitors: [], gates: [] };
  f.file = path.join(root, project, "workflow-state.json");
  f.historyReads = 0;
  fs.readFile = async (file, ...args) => {
    if (file === f.file) { f.historyReads++; f.onReadHistory?.(); }
    return native.readFile(file, ...args);
  };
  f.snapshot = async () => JSON.parse(await native.readFile(f.file, "utf8"));
  f.gate = () => { const value = Promise.withResolvers(); f.gates.push(value); return value; };
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await native.readFile(sourceUrl, "utf8");
  const marker = "  const lifecycleChecked = new Map();";
  assert.equal(source.split(marker).length - 1, 1);
  source = "export const observedMonitors = [];\n" + source.replace(marker, marker +
    "\n  observedMonitors.push({ pending, get running() { return running; }, get heartbeatWork() { return typeof heartbeatWork === 'undefined' ? new Set() : heartbeatWork; } });");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g,
    (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const file = path.join(directory, "instrumented.mjs");
  await native.writeFile(file, source);
  const product = await import(pathToFileURL(file).href);
  const deps = { now: () => f.time, pollMs: 0, env: {},
    readDesktopLifecycle: async () => ({ state: "present" }),
    connectApp: async context => {
      const row = f.rows.find(row => row.context.threadId === context.threadId); assert.ok(row);
      return { context: row.connection ?? context, readThread: async () => {
        row.reads++; await row.onRead?.();
        if (row.thread) return { id: context.threadId, archived: false, ...row.thread };
        return { id: context.threadId, state: "active", archived: false, latestTurn: { id: "turn-1", status: "inProgress" } };
      }, send: async () => assert.fail("an active target must not receive a message"), close: async () => { row.closes++; } };
    },
  };
  f.addBinding = async (project, agentId) => {
    const context = { threadId: `11111111-1111-4111-8111-${String(f.rows.length + 1).padStart(12, "0")}`, pipePath: "SYNTHETIC_ONLY" };
    const row = { agentId, context, reads: 0, closes: 0, file: path.join(root, ".runtime/desktop-wake", project, agentId + ".json") };
    f.rows.push(row);
    await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
    const binding = await product.configureDesktopWake(root, { project, agentId, enabled: false, expectedRevision: 0 }, { ...deps, context });
    await product.configureDesktopRecovery(root, { project, agentId, enabled: true, expectedRevision: binding.revision, resumeGoal: false }, deps);
    const saved = JSON.parse(await native.readFile(row.file, "utf8"));
    saved.agentHeartbeatCheckedAt = new Date(f.time - 600000).toISOString();
    await native.writeFile(row.file, JSON.stringify(saved));
  };
  for (const agentId of names) await f.addBinding(project, agentId);
  await withProjectLock(root, project, state => {
    for (const agent of state.agents) {
      agent.lastSeenAt = new Date(f.time - 600000).toISOString();
      Object.assign(agent, { status: "unavailable", quality: "degraded", note: "User choice", failureCount: 3 });
    }
    state.tasks.push({ id: "retained-task", status: "blocked", revision: 7, attempts: 1, maxAttempts: 2 });
  });
  f.initial = await f.snapshot();
  for (const row of f.rows) { row.reads = 0; row.closes = 0; }
  t.mock.method(Date, "now", () => f.time);
  const schedules = [];
  t.mock.method(globalThis, "setInterval", (callback, ms) => { assert.equal(ms, 1000); schedules.push(callback); return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  fs.rename = async (from, to) => {
    const binding = f.rows.find(row => row.file === to);
    if (binding) binding.saves = (binding.saves ?? 0) + 1;
    if (path.resolve(to) !== f.file) return native.rename(from, to);
    f.attempts++;
    if (f.failWrite) throw Object.assign(new Error("Synthetic commit failure"), { code: "EIO" });
    const { size } = await native.stat(from);
    await native.rename(from, to);
    f.writes++;
    f.writtenBytes += size;
  };
  syncBuiltinESMExports();
  f.settle = (pending = 0) => until(() => product.observedMonitors.length && product.observedMonitors.every(row => !row.running && row.pending.size === pending));
  f.drain = () => until(() => product.observedMonitors.every(row => row.heartbeatWork.size === 0));
  f.start = () => { const monitor = product.startDesktopWakeMonitor(root, deps); f.monitors.push(monitor); return monitor; };
  f.tick = async (advance = 1000, pending = 0) => { f.time += advance; schedules.at(-1)(); await f.settle(pending); await f.drain(); };
  f.edit = operation => withProjectLock(root, project, operation);
  t.after(async () => {
    for (const gate of f.gates) gate.resolve();
    for (const monitor of f.monitors) await monitor.close();
    fs.rename = native.rename; fs.readFile = native.readFile; syncBuiltinESMExports();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.equal((await native.lstat(directory)).isSymbolicLink(), false);
    await native.rm(directory, { recursive: true, force: true });
  });
  return f;
}

async function seedDueTimes(f, offsets) {
  const previous = ms => new Date(f.time - 60000 + ms).toISOString();
  for (const [i, row] of f.rows.entries()) {
    const binding = JSON.parse(await fs.readFile(row.file, "utf8"));
    binding.agentHeartbeatCheckedAt = previous(offsets[i]);
    await fs.writeFile(row.file, JSON.stringify(binding));
  }
  await f.edit(state => {
    for (const [i, row] of f.rows.entries()) {
      const agent = state.agents.find(agent => agent.agentId === row.agentId);
      agent.registeredAt = previous(-60000);
      agent.lastSeenAt = previous(offsets[i]);
    }
    state.messages.push({ id: "keep-message", body: "received", state: "acked" });
    state.packets.push({ id: "keep-report", body: "retained evidence" });
  });
}

test("heartbeats due on different monitor ticks share one project write", async t => {
  const f = await fixture(t), start = f.time;
  await seedDueTimes(f, [1000, 6000, 12000]);
  const before = await f.snapshot(), writesBefore = f.writes, bytesBefore = f.writtenBytes;
  f.start(); await f.settle();
  for (let second = 1; second <= 16; second++) {
    const reads = f.rows.map(row => row.reads);
    await f.tick();
    assert.ok(f.rows.every((row, i) => row.reads > reads[i]), "each guard still reads its native thread on every tick");
  }
  const writes = f.writes - writesBefore, bytes = f.writtenBytes - bytesBefore;
  t.diagnostic(`staggered desktop heartbeats: ${writes} project writes, ${bytes} bytes`);
  assert.equal(writes, 1);
  assert.equal(bytes, (await fs.stat(f.file)).size);
  const expected = structuredClone(before); expected.revision++;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(start + 15000).toISOString();
  assert.deepEqual(await f.snapshot(), expected);

  await f.tick(58000); await f.tick();
  assert.equal(f.writes - writesBefore, 1);
  await f.tick();
  expected.revision++;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(start + 75000).toISOString();
  assert.equal(f.writes - writesBefore, 2);
  assert.deepEqual(await f.snapshot(), expected);
});

test("large histories combine background writes and retry a failed update at the next observation", async context => {
  const sample = await fixture(context, ["one"]);
  await sample.edit(state => { state.packets = [{ id: "report", body: "a".repeat(8 * 1024 * 1024) }]; });
  const before = await sample.snapshot(), writes = sample.writes;
  sample.start(); await sample.settle(); await sample.tick();
  assert.equal(sample.writes - writes, 1);
  const reads = sample.rows[0].reads;
  await sample.tick(59000); await sample.tick();
  assert.ok(sample.rows[0].reads > reads);
  assert.equal(sample.writes - writes, 1);
  sample.failWrite = true;
  const attempts = sample.attempts;
  await sample.tick(59000); await sample.tick();
  assert.equal(sample.attempts - attempts, 1);
  assert.equal(sample.writes - writes, 1);
  sample.failWrite = false;
  await sample.tick(59000); await sample.tick();
  assert.equal(sample.writes - writes, 2);
  const saved = await sample.snapshot();
  assert.equal(saved.revision, before.revision + 2);
  assert.equal(saved.agents[0].lastSeenAt, new Date(sample.time - 1000).toISOString());
  assert.deepEqual(saved.packets, before.packets);
  assert.deepEqual(saved.tasks, before.tasks);
});

async function staggeredProject(context) {
  const sample = await fixture(context);
  await seedDueTimes(sample, [-1000, 16000, 54000]);
  await sample.edit(state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    for (const agent of state.agents) agent.lastSeenAt = new Date(Date.parse(agent.lastSeenAt) - 75000).toISOString();
  });
  return sample;
}

test("large Desktop projects converge across slots and keep the original delayed observation times", async context => {
  const sample = await staggeredProject(context), origin = sample.time;
  const expected = await sample.snapshot(), writes = sample.writes;
  sample.start(); await sample.settle();
  await sample.tick(5000);
  assert.equal(sample.writes - writes, 1);
  expected.revision++;
  expected.agents[0].lastSeenAt = new Date(origin).toISOString();
  await sample.tick(10000); await sample.tick(5000);
  assert.deepEqual(await sample.snapshot(), expected);
  await sample.tick(10000); await sample.tick(5000);
  expected.revision++;
  expected.agents[1].lastSeenAt = new Date(origin + 30000).toISOString();
  assert.deepEqual(await sample.snapshot(), expected);
  await sample.tick(25000); await sample.tick(5000);
  expected.revision++;
  expected.agents[2].lastSeenAt = new Date(origin + 60000).toISOString();
  assert.deepEqual(await sample.snapshot(), expected);
  for (const offset of [90000, 120000, 150000, 180000, 210000]) {
    await sample.tick(origin + offset - sample.time);
    await sample.tick(5000);
  }
  assert.deepEqual(await sample.snapshot(), expected);
  const slow = sample.rows[2], gate = sample.gate();
  slow.onRead = () => gate.promise;
  const previous = slow.reads;
  const waiting = sample.tick(25000);
  await until(() => slow.reads > previous);
  await until(async () => (await Promise.all(sample.rows.slice(0, 2).map(async row =>
    JSON.parse(await fs.readFile(row.file, "utf8")).recovery.checkedAt))).every(value => Date.parse(value) === origin + 240000));
  sample.time += 3000;
  gate.resolve(); await waiting;
  await sample.tick(1000);
  assert.equal(sample.writes - writes, 3);
  await sample.tick(1000);
  expected.revision++;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(origin + 240000).toISOString();
  assert.deepEqual(await sample.snapshot(), expected);
  assert.equal(sample.writes - writes, 4);
  await sample.tick(205000); await sample.tick(5000);
  assert.deepEqual(await sample.snapshot(), expected);
  await sample.tick(25000); await sample.tick(5000);
  expected.revision++;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(origin + 480000).toISOString();
  assert.deepEqual(await sample.snapshot(), expected);
  assert.ok(sample.rows.every(row => row.reads >= 15));
});

for (const delayed of ["late", "stalled"]) for (const missedTick of [false, true])
test("large Desktop heartbeat gather with a " + delayed + " peer" + (missedTick ? " after a missed tick" : ""), async context => {
  const sample = await fixture(context), origin = sample.time;
  await sample.edit(state => { state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) }); });
  const before = await sample.snapshot(), writes = sample.writes, bytes = sample.writtenBytes;
  const peer = sample.rows[2], gate = sample.gate();
  const binding = JSON.parse(await fs.readFile(peer.file, "utf8"));
  binding.recovery.checkedAt = new Date(origin - 60000).toISOString();
  await fs.writeFile(peer.file, JSON.stringify(binding));
  peer.onRead = () => gate.promise;
  const monitor = sample.start();
  await until(() => peer.reads);
  await sample.settle(1);
  if (missedTick) await sample.tick(4900, 1);
  await sample.tick(missedTick ? 1218 : 5000, 1);
  assert.equal(sample.writes, writes);
  if (delayed === "late") {
    sample.time += 200;
    gate.resolve();
    await sample.settle();
    await sample.tick(1000);
  } else {
    await sample.tick(1000, 1);
    assert.equal(sample.writes - writes, 1);
    const closing = monitor.close();
    gate.resolve();
    await closing;
  }
  context.diagnostic(delayed + " peer: " + (sample.writes - writes) + " writes, " + (sample.writtenBytes - bytes) + " bytes");
  assert.equal(sample.writes - writes, 1);
  before.revision++;
  for (const agent of before.agents) {
    if (delayed === "late" || agent.agentId !== peer.agentId) agent.lastSeenAt = new Date(origin).toISOString();
  }
  assert.deepEqual(await sample.snapshot(), before);
});

test("a slow Desktop heartbeat never extends another large project's gather window", async context => {
  const sample = await fixture(context), other = "other-project", gate = sample.gate();
  const peer = sample.rows[2];
  await sample.addBinding(other, "a");
  await sample.addBinding(other, "b");
  for (const project of [sample.project, other]) await withProjectLock(sample.root, project, state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    for (const agent of state.agents) agent.lastSeenAt = new Date(sample.time - 600000).toISOString();
  });
  const writes = sample.writes, observed = new Date(sample.time).toISOString();
  peer.onRead = () => gate.promise;
  const monitor = sample.start();
  await until(() => peer.reads);
  await sample.settle(1);
  await sample.tick(5000, 1);
  assert.equal(sample.writes, writes);
  const saved = JSON.parse(await fs.readFile(path.join(sample.root, other, "workflow-state.json"), "utf8"));
  assert.deepEqual(saved.agents.map(agent => agent.lastSeenAt), [observed, observed]);
  const closing = monitor.close();
  gate.resolve();
  await closing;
  assert.equal(sample.writes - writes, 1);
});

test("aligned large Desktop registrations save once in four minutes and retry before expiry", async context => {
  const sample = await fixture(context);
  await sample.edit(state => { state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) }); });
  const expected = await sample.snapshot(), writes = sample.writes, attempts = sample.attempts;
  invalidateWorkflowProjections(sample.root);
  const origin = sample.time;
  sample.start(); await sample.settle(); await sample.tick(5000);
  const nextSlot = async () => { await sample.tick(25000); await sample.tick(5000); };
  const reads = sample.historyReads;
  for (let slot = 1; slot < 16; slot++) {
    const observations = sample.rows.map(row => row.reads);
    await nextSlot();
    assert.ok(sample.rows.every((row, index) => row.reads > observations[index]));
    assert.equal(sample.writes - writes, slot < 8 ? 1 : 2);
    assert.equal(sample.historyReads - reads, slot < 8 ? 0 : 1);
  }
  sample.failWrite = true;
  await nextSlot();
  assert.equal(sample.attempts - attempts, 3);
  assert.equal(sample.writes - writes, 2);
  sample.failWrite = false;
  await sample.tick(25000);
  const previous = await sample.snapshot();
  assert.ok(previous.agents.every(agent => sample.time - Date.parse(agent.lastSeenAt) === 270000));
  await sample.tick(5000);
  assert.equal(sample.writes - writes, 3);
  expected.revision += 3;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(origin + 510000).toISOString();
  assert.deepEqual(await sample.snapshot(), expected);
  await sample.tick(205000); await sample.tick(5000);
  assert.equal(sample.writes - writes, 4);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === origin + 720000));
});

test("a failed large batch never holds back a previous monitor's next check", async context => {
  const sample = await fixture(context), origin = sample.time;
  await sample.edit(state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    for (const agent of state.agents) agent.lastSeenAt = new Date(origin - 240000).toISOString();
  });
  const before = await sample.snapshot(), attempts = sample.attempts;
  sample.failWrite = true;
  sample.start(); await sample.settle(); await sample.tick(5000);
  sample.failWrite = false;
  await sample.tick(1000);
  assert.equal(sample.attempts, attempts + 1);
  assert.deepEqual(await sample.snapshot(), before);
  for (const row of sample.rows) {
    const binding = JSON.parse(await fs.readFile(row.file, "utf8"));
    assert.ok(Date.parse(binding.agentHeartbeatCheckedAt) < origin - 67500);
    assert.equal(Date.parse(binding.recovery.checkedAt), origin);
  }
  await sample.tick(24000); await sample.tick(5000);
  assert.equal(sample.attempts, attempts + 2);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === origin + 30000));
});

test("large heartbeat discovery follows a same-size replacement without reviving absent or non-Desktop registrations", async context => {
  const sample = await fixture(context), origin = sample.time;
  await sample.edit(state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    state.agents[1].runtime = "external";
    state.agents.pop();
    state.agents[0].lastSeenAt = new Date(origin - 5000).toISOString();
  });
  invalidateWorkflowProjections(sample.root);
  const reads = sample.historyReads, writes = sample.writes;
  sample.start(); await sample.settle(); await sample.tick(5000);
  await sample.tick(25000); await sample.tick(5000);
  assert.equal(sample.historyReads, reads + 1);
  assert.equal(sample.writes, writes);
  const changed = await sample.snapshot();
  changed.agents[0].lastSeenAt = new Date(origin - 220000).toISOString();
  changed.packets[0].body = "z" + changed.packets[0].body.slice(1);
  const replacement = sample.file + ".next";
  await fs.writeFile(replacement, JSON.stringify(changed) + "\n");
  assert.equal((await fs.stat(sample.file)).size, (await fs.stat(replacement)).size);
  await fs.rename(replacement, sample.file);
  await sample.tick(25000); await sample.tick(5000);
  changed.revision++;
  changed.agents[0].lastSeenAt = new Date(origin + 60000).toISOString();
  assert.deepEqual(await sample.snapshot(), changed);
  await sample.tick(25000); await sample.tick(5000);
  assert.equal(sample.historyReads, reads + 2);
  assert.equal(sample.writes, writes + 2);
});

async function recentGuards(context, offset, age) {
  const sample = await fixture(context);
  const origin = sample.time;
  sample.time += offset;
  await sample.edit(state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    for (const agent of state.agents) agent.lastSeenAt = new Date(origin - age).toISOString();
  });
  for (const row of sample.rows) {
    const binding = JSON.parse(await fs.readFile(row.file, "utf8"));
    Object.assign(binding.recovery, { state: "running", code: null, checkedAt: new Date(sample.time - 4000).toISOString() });
    Object.assign(binding, { enabled: true, messageWakeVersion: 1, observation: { state: "ready", pendingCount: 0 } });
    await fs.writeFile(row.file, JSON.stringify(binding));
    row.saved = () => fs.readFile(row.file, "utf8").then(JSON.parse);
    row.before = binding;
  }
  invalidateWorkflowProjections(sample.root);
  return sample;
}

test("cold result discovery supplies recent registrations without relocking every guard before the next cycle", async context => {
  const sample = await recentGuards(context, -6000, 240000), start = sample.time;
  const receiver = sample.rows[0];
  Object.assign(receiver.before.recovery, { state: "watching", lastAttempt: null });
  await fs.writeFile(receiver.file, JSON.stringify(receiver.before));
  receiver.thread = { state: "idle", latestTurn: { id: "done", status: "completed", finalReplyRecorded: true } };
  const reads = sample.historyReads, writes = sample.writes;
  sample.start(); await sample.settle(); await sample.tick();
  assert.equal(sample.historyReads, reads + 1);
  for (const row of sample.rows) {
    assert.equal(row.reads, 2);
    assert.deepEqual(await row.saved(), row.before);
  }
  await sample.tick(5000); await sample.tick(5000);
  assert.equal(sample.writes, writes + 1);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === start + 6000));
  await sample.tick(14999);
  assert.deepEqual(sample.rows.map(row => row.saves ?? 0), [0, 0, 0]);
  await sample.tick(1);
  assert.deepEqual(sample.rows.map(row => row.saves), [1, 1, 1]);
  for (const row of sample.rows) assert.equal(Date.parse((await row.saved()).recovery.checkedAt), sample.time);
});

test("a locked heartbeat keeps active receivers quiet but persists a changed connection and a stopped turn", async context => {
  const sample = await recentGuards(context, 0, 240000), observed = sample.time;
  const [active, changed, stopped] = sample.rows;
  changed.connection = { ...changed.context, pipePath: "SYNTHETIC_REFRESH" };
  stopped.thread = { state: "idle", latestTurn: { id: "stopped", status: "interrupted" } };
  const locked = [];
  active.onRead = async () => locked.push(await fs.stat(active.file + ".lock").then(() => true, () => false));
  const reads = sample.historyReads;
  sample.start(); await sample.settle();
  assert.deepEqual(locked, [false, true]);
  assert.deepEqual(await active.saved(), active.before);
  assert.equal((await changed.saved()).context.pipePath, changed.connection.pipePath);
  assert.equal((await stopped.saved()).recovery.heldTurnId, "stopped");
  await sample.tick(5000);
  assert.equal(sample.historyReads, reads + 2);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === observed));
  assert.deepEqual(sample.rows.map(row => row.saves ?? 0), [0, 1, 1]);
});

test("a cold result hint without a workflow read only defers a locked heartbeat by one tick", async context => {
  const sample = await recentGuards(context, 0, 240000), start = sample.time;
  const receiver = sample.rows[0];
  receiver.before.recovery.state = "watching";
  await fs.writeFile(receiver.file, JSON.stringify(receiver.before));
  const writes = sample.writes;
  sample.start(); await sample.settle(); await sample.tick(); await sample.tick(4000);
  assert.equal(sample.writes, writes + 1);
  assert.deepEqual((await sample.snapshot()).agents.map(agent => Date.parse(agent.lastSeenAt) - start), [0, 1000, 1000]);
  assert.deepEqual(sample.rows.map(row => row.saves ?? 0), [1, 0, 0]);
});

for (const offset of [4000, 9000, 28000]) test("late cold peers share one write at offset " + offset, async context => {
  const sample = await recentGuards(context, offset, 240000), start = sample.time;
  const [receiver] = sample.rows;
  receiver.before.recovery.state = "watching";
  await fs.writeFile(receiver.file, JSON.stringify(receiver.before));
  const writes = sample.writes, bytes = sample.writtenBytes;
  sample.start(); await sample.settle();
  for (let tick = 0; tick < 6; tick++) await sample.tick();
  context.diagnostic((sample.writes - writes) + " writes, " + (sample.writtenBytes - bytes) + " bytes");
  assert.equal(sample.writes - writes, 1);
  assert.ok((await sample.snapshot()).agents.every(agent => [start, start + 1000].includes(Date.parse(agent.lastSeenAt))));
  assert.deepEqual(sample.rows.map(row => row.saves ?? 0), [1, 0, 0]);
});

test("a peer crossing the slot boundary keeps the original batch deadline", async context => {
  const sample = await recentGuards(context, 29000, 240000), observed = sample.time;
  const writes = sample.writes, bytes = sample.writtenBytes;
  const slow = sample.rows[2], gate = sample.gate();
  slow.onRead = () => slow.reads === 2 ? gate.promise : undefined;
  sample.start(); await until(() => slow.reads === 2); await sample.settle(1);
  await sample.tick(1000, 1);
  sample.time += 500; gate.resolve(); await sample.settle();
  await sample.tick(500); await sample.tick(4000);
  context.diagnostic((sample.writes - writes) + " writes, " + (sample.writtenBytes - bytes) + " bytes");
  assert.equal(sample.writes - writes, 1);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === observed));
});

for (const latency of [14500, 16000]) test("a slow native read cannot spend the whole large slot on expired evidence: " + latency, async context => {
  const sample = await recentGuards(context, 0, 240000);
  const slow = sample.rows[2], gate = sample.gate();
  slow.onRead = () => slow.reads === 2 ? gate.promise : undefined;
  sample.start(); await until(() => slow.reads === 2); await sample.settle(1);
  await sample.tick(5000, 1); await sample.tick(1000, 1);
  sample.time += latency - 6000;
  gate.resolve(); await sample.settle();
  await sample.tick();
  const fresh = sample.time;
  assert.ok(Date.parse((await sample.snapshot()).agents[2].lastSeenAt) < fresh - 240000);
  await sample.tick();
  assert.equal(Date.parse((await sample.snapshot()).agents[2].lastSeenAt), fresh);
});

test("a cold heartbeat does not restore settings invalidated during its locked read", async context => {
  const sample = await fixture(context);
  await sample.edit(state => { state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) }); });
  invalidateWorkflowProjections(sample.root);
  const reads = sample.historyReads;
  sample.onReadHistory = () => invalidateWorkflowProjections(sample.root);
  const results = await Promise.all(sample.rows.map(({ agentId }) => heartbeatAgent(sample.root,
    { agentId, project: sample.project }, { desktopObservedAt: sample.time, now: () => sample.time, background: true, slotStart: sample.time })));
  sample.onReadHistory = null;
  assert.ok(results.every(agent => Date.parse(agent.lastSeenAt) === sample.time));
  assert.equal(sample.historyReads, reads + 1);
  await listAgents(sample.root, sample.project);
  assert.equal(sample.historyReads, reads + 2);
});

test("a late first observation near the cycle boundary retries with fresh evidence before expiry", async context => {
  const sample = await fixture(context), origin = sample.time;
  await sample.edit(state => {
    state.packets.push({ id: "large", body: "p".repeat(8 * 1024 * 1024) });
    for (const agent of state.agents) agent.lastSeenAt = new Date(origin - 14999).toISOString();
  });
  const writes = sample.writes;
  sample.time += 28000;
  sample.start(); await sample.settle(); await sample.tick(1000);
  for (const offset of [30000, 120000, 210000]) {
    await sample.tick(origin + offset - sample.time); await sample.tick(5000);
  }
  assert.equal(sample.writes, writes);
  sample.failWrite = true;
  await sample.tick(25999); await sample.tick(5000);
  sample.failWrite = false;
  await sample.tick(25000);
  assert.ok((await listAgents(sample.root, sample.project)).every(agent => !agent.stale && agent.ageMs === 285998));
  await sample.tick(5000);
  assert.equal(sample.writes, writes + 1);
  assert.ok((await sample.snapshot()).agents.every(agent => Date.parse(agent.lastSeenAt) === origin + 270999));
});

test("large Desktop batches retry failed writes, drain on close and discard expired evidence", async context => {
  const sample = await staggeredProject(context), writes = sample.writes, attempts = sample.attempts;
  const monitor = sample.start(); await sample.settle();
  sample.failWrite = true;
  await sample.tick(5000);
  assert.equal(sample.attempts - attempts, 1);
  sample.failWrite = false;
  await sample.tick(25000); await sample.tick(16000);
  assert.equal(sample.writes, writes);
  await sample.tick(14000);
  const observed = sample.time;
  await monitor.close();
  assert.equal(sample.writes - writes, 1);
  const state = await sample.snapshot();
  assert.ok(state.agents.every(agent => Date.parse(agent.lastSeenAt) === observed));
});

test("a missed large Desktop registration recovers on the intervening tick without refreshing recent peers", async context => {
  const sample = await staggeredProject(context), origin = sample.time, writes = sample.writes;
  sample.start(); await sample.settle();
  sample.failWrite = true;
  await sample.tick(5000);
  sample.failWrite = false;
  await sample.tick(25000); await sample.tick(5000);
  const saved = await sample.snapshot();
  assert.equal(sample.writes - writes, 1);
  assert.deepEqual(saved.agents.map(agent => Date.parse(agent.lastSeenAt) - origin), [30000, 30000, -81000]);
  await sample.tick(25000); await sample.tick(5000);
  assert.deepEqual((await sample.snapshot()).agents.map(agent => Date.parse(agent.lastSeenAt) - origin), [30000, 30000, 60000]);
  assert.ok((await sample.snapshot()).agents.every(agent => sample.time - Date.parse(agent.lastSeenAt) < 300000));
});

test("one enabled binding keeps its own minute even with disabled peers", async t => {
  const f = await fixture(t, ["a", "b"]), start = f.time;
  await seedDueTimes(f, [6000, 1000]);
  const peer = f.rows[1], binding = JSON.parse(await fs.readFile(peer.file, "utf8"));
  binding.recovery.enabled = false;
  await fs.writeFile(peer.file, JSON.stringify(binding));
  const expected = await f.snapshot(), writes = f.writes;
  f.start(); await f.settle();
  await f.tick(5000); await f.tick();
  assert.equal(f.writes, writes);
  await f.tick();
  expected.revision++;
  expected.agents.find(agent => agent.agentId === "a").lastSeenAt = new Date(start + 6000).toISOString();
  assert.deepEqual(await f.snapshot(), expected);
  assert.equal(peer.reads, 0);
});

test("staggered native observations commit once on the existing next tick", async t => {
  const f = await fixture(t), observedAt = f.time;
  for (const row of f.rows) { const gate = f.gate(); row.gate = gate; row.onRead = () => gate.promise; }
  f.start();
  for (const row of f.rows) {
    await until(() => row.reads > 0); row.gate.resolve();
    await until(() => row.closes > 0);
  }
  await f.settle();
  assert.equal(f.writes, 0, "optional heartbeat does not commit separately after each native response");
  assert.deepEqual(await f.snapshot(), f.initial);
  await f.tick();
  assert.equal(f.writes, 1);
  const expected = structuredClone(f.initial); expected.revision++;
  for (const agent of expected.agents) agent.lastSeenAt = new Date(observedAt).toISOString();
  assert.deepEqual(await f.snapshot(), expected, "only original observation timestamps change");
});

test("a slow target does not hold completed guards or their binding locks", async t => {
  const f = await fixture(t), slow = f.rows[2], gate = f.gate(); slow.onRead = () => gate.promise;
  const monitor = f.start();
  await until(() => f.rows.slice(0, 2).every(row => row.closes > 0));
  for (const row of f.rows.slice(0, 2)) await until(async () => !(await fs.stat(row.file + ".lock").catch(error => error.code === "ENOENT" ? null : Promise.reject(error))));
  assert.equal(f.writes, 0);
  f.time += 1000;
  // Closing drains completed observations even when one native read finishes later.
  const closing = monitor.close(); gate.resolve(); await closing;
  assert.equal(f.writes, 1);
  const after = await f.snapshot();
  for (const agent of after.agents) {
    const expected = agent.agentId === slow.agentId ? f.initial.agents.find(row => row.agentId === agent.agentId).lastSeenAt : new Date(f.time - 1000).toISOString();
    assert.equal(agent.lastSeenAt, expected);
  }
});

for (const mode of ["expired", "future", "registration", "policy"]) test(`queued heartbeat rechecks ${mode} before committing`, async t => {
  const f = await fixture(t, ["a"]); f.start(); await f.settle();
  if (mode === "registration") await f.edit(state => { state.agents[0].runtime = "external"; });
  if (mode === "policy") await f.edit(state => { Object.assign(state.agents[0], { note: "New user choice", failureCount: 9 }); });
  const before = await f.snapshot(), writes = f.writes, observedAt = f.time;
  await f.tick(mode === "expired" ? 16000 : mode === "future" ? -1000 : 1000);
  const after = await f.snapshot();
  if (mode === "policy") {
    before.revision++; before.agents[0].lastSeenAt = new Date(observedAt).toISOString();
    assert.equal(f.writes, writes + 1);
  } else assert.equal(f.writes, writes);
  assert.deepEqual(after, before);
});

test("waiting behind the real project lock expires old evidence without holding a guard", async t => {
  const f = await fixture(t, ["a"]); f.start(); await f.settle();
  const held = f.gate(), release = f.gate();
  const holder = f.edit(async () => { held.resolve(); await release.promise; });
  await held.promise;
  const ticking = f.tick();
  await until(() => f.rows[0].closes >= 2);
  await until(async () => !(await fs.stat(f.rows[0].file + ".lock").catch(error => error.code === "ENOENT" ? null : Promise.reject(error))));
  f.time += 16000;
  release.resolve(); await holder; await ticking;
  const expected = structuredClone(f.initial); expected.revision++;
  assert.deepEqual(await f.snapshot(), expected, "only the explicit lock holder committed");
});

test("a failed heartbeat batch neither alters guards nor retries before their saved throttle", async t => {
  const f = await fixture(t); f.start(); await f.settle(); f.failWrite = true;
  await f.tick();
  assert.equal(f.attempts, 1); assert.equal(f.writes, 0);
  assert.deepEqual(await f.snapshot(), f.initial);
  f.failWrite = false; await f.tick();
  assert.equal(f.attempts, 1, "a failed optional heartbeat does not create a hot retry loop");
  await f.tick(59000); await f.tick();
  assert.equal(f.writes, 1);
});

test("monitor close flushes and awaits its already observed heartbeat batch", async t => {
  const f = await fixture(t), monitor = f.start(); await f.settle();
  assert.equal(f.writes, 0); await monitor.close();
  assert.equal(f.writes, 1);
  assert.ok((await f.snapshot()).agents.every(agent => agent.lastSeenAt === new Date(f.time).toISOString()));
});
