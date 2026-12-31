import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { configureDesktopWake, listDesktopWake } from "../src/desktop-wake.mjs";
import { registerAgent } from "../src/workflow.mjs";
import { atomicWrite } from "../src/store.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

const native = { readFile: fs.readFile, lstat: fs.lstat, rm: fs.rm, rmdir: fs.rmdir };
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!await check()) { assert.ok(Date.now() < deadline, "monitor did not reach the expected boundary"); await delay(5); }
  await nextTurn();
}
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-inactive-discovery-"));
  const f = { root, project: "inactive", now: Date.now(), rows: [], monitors: [], timers: [], reads: new Map(), metadata: new Map(), releases: 0 };
  // Observe completion, not lock releases: unchanged active receivers no longer
  // need a write lock. Instrument only the isolated monitor module for the test.
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await native.readFile(sourceUrl, "utf8");
  const marker = "  const lifecycleChecked = new Map();";
  assert.equal(source.split(marker).length - 1, 1);
  source = "export const observedMonitors = [];\n" + source.replace(marker,
    marker + "\n  observedMonitors.push({ pending, get running() { return running; } });");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g,
    (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const instrumented = path.join(root, "instrumented.mjs");
  await fs.writeFile(instrumented, source);
  const product = await import(pathToFileURL(instrumented).href);
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 1000); const timer = { callback, unref() {}, cleared: false }; f.timers.push(timer); return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => { timer.cleared = true; });
  f.saved = row => native.readFile(row.file, "utf8").then(JSON.parse);
  f.write = (row, value) => atomicWrite(row.file, JSON.stringify(value) + "\n");
  f.deps = { now: () => f.now, pollMs: 0,
    connectApp: async context => {
      const row = f.rows.find(item => item.id === context.threadId); assert.ok(row); row.opens++;
      return { readThread: async () => ({ id: row.id, state: "active", latestTurn: { id: row.id, status: "inProgress" } }),
        send: async () => { throw new Error("no real or synthetic sends expected"); }, close: async () => { row.closes++; } };
    },
    readDesktopLifecycle: async id => { const row = f.rows.find(item => item.id === id); assert.ok(row); row.lifecycle++; return { state: "present" }; },
  };
  f.add = async (agentId, recovery = false) => {
    const row = { id: randomUUID(), agentId, file: path.join(root, ".runtime/desktop-wake", f.project, agentId + ".json"), opens: 0, closes: 0, lifecycle: 0 };
    f.rows.push(row);
    await registerAgent(root, { project: f.project, agentId, agentType: "codex", runtime: "desktop" });
    // Exercise both active native checks and disabled discovery in one pass.
    await configureDesktopWake(root, { project: f.project, agentId, enabled: recovery, expectedRevision: 0 },
      { ...f.deps, context: { threadId: row.id, pipePath: "SYNTHETIC_PIPE" } });
    const value = await f.saved(row);
    value.recovery.enabled = recovery; value.agentHeartbeatCheckedAt = new Date(f.now).toISOString();
    value.threadTitle = "Dormant"; await f.write(row, value); return row;
  };
  f.target = await f.add("a-dormant"); f.sentinel = await f.add("z-active", true);
  fs.readFile = async (file, ...args) => {
    const key = path.resolve(file), bytes = await native.readFile(file, ...args);
    if (f.rows.some(row => row.file === key)) { f.reads.set(key, (f.reads.get(key) ?? 0) + 1); await f.afterRead?.(key); }
    return bytes;
  };
  fs.lstat = async (file, ...args) => {
    const key = path.resolve(file);
    if (f.rows.some(row => row.file === key)) f.metadata.set(key, (f.metadata.get(key) ?? 0) + 1);
    const value = await native.lstat(file, ...args);
    return path.resolve(file) === f.target.file && f.untrustedIdentity
      ? { ...value, ino: 0n, isFile: () => true } : value;
  };
  for (const method of ["rm", "rmdir"]) fs[method] = async (file, ...args) => {
    const result = await native[method](file, ...args);
    const key = path.resolve(file), lock = f.sentinel.file + ".lock";
    if (key === lock || key.startsWith(lock + ".release-")) f.releases++;
    return result;
  };
  syncBuiltinESMExports();
  f.count = row => f.reads.get(row.file) ?? 0;
  f.settle = () => until(() => product.observedMonitors.every(item => !item.running && item.pending.size === 0));
  f.start = async () => {
    const monitor = product.startDesktopWakeMonitor(root, f.deps); f.monitors.push(monitor);
    await f.settle(); return monitor;
  };
  f.tick = async () => {
    f.now += 1000; f.timers.at(-1).callback(); await f.settle();
  };
  t.after(async () => {
    try {
      await Promise.all(f.monitors.map(monitor => monitor.close()));
      for (const row of f.rows) assert.equal(row.opens, row.closes);
      assert.ok(f.timers.every(timer => timer.cleared));
    } finally {
      Object.assign(fs, native); syncBuiltinESMExports();
      assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
      assert.equal((await native.lstat(root)).isSymbolicLink(), false);
      await native.rm(root, { recursive: true, force: true });
    }
  });
  return f;
}

test("unchanged disabled records avoid body reads while active guards and public listings stay fresh", async t => {
  const f = await fixture(t); await f.start();
  const activeReads = f.count(f.sentinel);
  await f.tick(); await f.tick(); await f.tick();
  assert.equal(f.count(f.target), 1);
  assert.ok(f.count(f.sentinel) > activeReads);
  const age = f.now - Date.parse((await f.saved(f.sentinel)).recovery.checkedAt);
  assert.ok(age >= 0 && age < 30000, "saved observations retain their thirty-second bound");
  await listDesktopWake(f.root, f.project); await listDesktopWake(f.root, f.project);
  assert.equal(f.count(f.target), 3, "public reads never use the monitor's disabled discovery cache");
});

for (const kind of ["results", "recovery"]) test(`enabling ${kind} is discovered on the next one-second pass`, async t => {
  const f = await fixture(t); await f.start(); await f.tick();
  const value = await f.saved(f.target);
  if (kind === "results") value.enabled = true; else value.recovery.enabled = true;
  await f.write(f.target, value); await f.tick(); await until(() => f.target.lifecycle === 1);
  assert.ok(f.count(f.target) > 1);
  if (kind === "recovery") await until(async () => (await f.saved(f.target)).recovery.state === "running");
});

test("atomic replacement is detected even when size and modification time match", async t => {
  const f = await fixture(t), fixed = new Date("2020-01-01T00:00:00.000Z");
  await fs.utimes(f.target.file, fixed, fixed); await f.start(); await f.tick();
  const before = await native.lstat(f.target.file, { bigint: true }), value = await f.saved(f.target);
  value.threadTitle = "Changed"; await f.write(f.target, value); await fs.utimes(f.target.file, fixed, fixed);
  const after = await native.lstat(f.target.file, { bigint: true });
  assert.equal(after.size, before.size); assert.equal(after.mtimeNs, before.mtimeNs);
  assert.notEqual(after.ino, before.ino);
  await f.tick(); assert.equal(f.count(f.target), 2);
});

test("a replacement during a disabled read cannot hide the enabled record on the next pass", async t => {
  const f = await fixture(t), value = await f.saved(f.target); value.recovery.enabled = true;
  let changed = false;
  f.afterRead = async file => { if (file === f.target.file && !changed) { changed = true; await f.write(f.target, value); } };
  await f.start(); await f.tick();
  await until(async () => (await f.saved(f.target)).recovery.state === "running");
  assert.ok(f.count(f.target) > 1); assert.equal(f.target.lifecycle, 1);
});

test("unusable file identities fall back to body reads on every pass", async t => {
  const f = await fixture(t); f.untrustedIdentity = true;
  await f.start(); await f.tick(); await f.tick();
  assert.equal(f.count(f.target), 3);
});

test("closing and starting a monitor discards its disabled discovery state", async t => {
  const f = await fixture(t), first = await f.start(); await f.tick();
  assert.equal(f.count(f.target), 1); await first.close(); await f.start();
  assert.equal(f.count(f.target), 2);
});

test("disabling recovery after discovery is still enforced by the locked fresh read", async t => {
  const f = await fixture(t), enabled = await f.saved(f.target);
  enabled.recovery.enabled = true; await f.write(f.target, enabled);
  const opens = f.target.opens;
  let disabled = false;
  f.afterRead = async file => {
    if (file === f.target.file && !disabled) {
      disabled = true; await f.write(f.target, { ...enabled, recovery: { ...enabled.recovery, enabled: false } });
    }
  };
  await f.start(); await f.tick();
  assert.equal(f.target.opens, opens, "a stale enabled discovery cannot connect after disable");
  assert.equal((await f.saved(f.target)).recovery.enabled, false);
});

for (const kind of ["results", "recovery"]) test(`known ${kind} discovery reads fresh bodies without unused metadata checks`, async t => {
  const f = await fixture(t), value = await f.saved(f.target);
  if (kind === "results") value.enabled = true; else value.recovery.enabled = true;
  await f.write(f.target, value); await f.start();
  const metadata = f.metadata.get(f.target.file), reads = f.count(f.target);
  assert.ok(metadata > 0);
  const release = await acquireDirectoryLock(f.target.file + ".lock");
  try {
    const next = await f.saved(f.target); next.threadTitle = "Updated active binding";
    await f.write(f.target, next);
  } finally { await release(); }
  await f.tick(); await f.tick();
  assert.equal(f.metadata.get(f.target.file), metadata);
  assert.ok(f.count(f.target) > reads);
  assert.equal((await f.saved(f.target)).threadTitle, "Updated active binding");
});

test("an active marker never caches a disabled body across an atomic re-enable", async t => {
  const f = await fixture(t), value = await f.saved(f.target); value.recovery.enabled = true;
  await f.write(f.target, value); await f.start(); await f.tick();
  const disabled = await f.saved(f.target); disabled.recovery.enabled = false;
  await f.write(f.target, disabled); await f.tick();
  const reads = f.count(f.target);
  await f.tick(); assert.equal(f.count(f.target), reads + 1, "disabled transition needs a new verified identity before reuse");
  await f.tick(); assert.equal(f.count(f.target), reads + 1);
  const opens = f.target.opens; disabled.recovery.enabled = true;
  await f.write(f.target, disabled); await f.tick(); await until(() => f.target.opens > opens);
  assert.equal((await f.saved(f.target)).recovery.state, "running");
});

test("a known active binding disabled after discovery cannot authorize a connection", async t => {
  const f = await fixture(t), value = await f.saved(f.target); value.recovery.enabled = true;
  await f.write(f.target, value); await f.start(); await f.tick();
  const opens = f.target.opens; let disabled = false;
  f.afterRead = async file => {
    if (file === f.target.file && !disabled) {
      disabled = true; const current = await f.saved(f.target); current.recovery.enabled = false;
      await f.write(f.target, current);
    }
  };
  await f.tick(); await f.tick();
  assert.equal(f.target.opens, opens);
  assert.equal((await f.saved(f.target)).recovery.enabled, false);
});

test("removal and recreation discard a previously active path marker", async t => {
  const f = await fixture(t), value = await f.saved(f.target); value.recovery.enabled = true;
  await f.write(f.target, value); await f.start(); await f.tick();
  await fs.unlink(f.target.file); await f.tick();
  const reads = f.count(f.target), metadata = f.metadata.get(f.target.file), opens = f.target.opens;
  value.recovery.enabled = false; await f.write(f.target, value); await f.tick(); await f.tick();
  assert.equal(f.count(f.target), reads + 1);
  assert.ok(f.metadata.get(f.target.file) > metadata);
  assert.equal(f.target.opens, opens);
});
