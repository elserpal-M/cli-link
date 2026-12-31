import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { makePackage, archivePackage, temporary } from "../fixtures/portable-package.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { runPortableHost } from "../src/portable-host.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

function gate() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

async function fixture(t, { failClose = false } = {}) {
  const root = await temporary(t), installRoot = path.join(root, "installed");
  await makePackage(installRoot);
  const names = ["wake", "inbox", "diagnostics", "schedule", "updates"], calls = [], exits = [];
  const gates = Object.fromEntries(names.map(name => [name, gate()])), started = gate();
  const service = name => ({ close() {
    calls.push(name); if (calls.length === names.length) started.resolve();
    return gates[name].promise.then(() => { if (failClose && name === "wake") throw new Error("synthetic drain failure"); });
  } });
  const state = { configured: false, status: "not_configured" };
  const updateService = { getStatus: () => state, ...service("updates") };
  let portable;
  const options = { installRoot, port: 0, updateServiceFactory: () => updateService, exit: code => { exits.push(code); },
    dashboardFactory: input => {
      portable = input.portable;
      return createDashboard({ ...input,
        desktopWakeService: { monitor: () => service("wake") }, terminalService: { monitor: () => service("inbox") },
        diagnosticsService: { monitor: () => service("diagnostics") }, scheduleService: { monitor: () => service("schedule") },
      });
    },
  };
  const release = () => { for (const current of Object.values(gates)) current.resolve(); };
  const events = async () => (await readFile(path.join(installRoot, "state/lifecycle.jsonl"), "utf8").catch(error => error.code === "ENOENT" ? "" : Promise.reject(error)))
    .trim().split("\n").filter(Boolean).map(JSON.parse);
  const assertOwned = async instance => {
    if (instance) assert.deepEqual(JSON.parse(await readFile(path.join(installRoot, "state/instance.json"), "utf8")), instance);
    await assert.rejects(acquireDirectoryLock(path.join(installRoot, "state/host.lock"), { waitMs: 0 }), { code: "LOCK_BUSY" });
    assert.equal((await events()).some(row => row.event === "stopped"), false); assert.deepEqual(exits, []);
  };
  return { root, installRoot, options, names, calls, gates, started: started.promise, release, state, exits, events, assertOwned, portable: () => portable };
}

for (const action of ["close", "stop", "update-handoff"]) test(`portable ${action} keeps its instance and lock until all background work drains`, { timeout: 15000 }, async t => {
  const f = await fixture(t);
  let unrefs = 0, launches = 0, originalSpawn;
  if (action === "update-handoff") {
    const source = path.join(f.root, "next"); await makePackage(source, "1.1.0");
    const { bytes, asset } = await archivePackage(source, path.join(f.root, "next.zip"), "1.1.0");
    Object.assign(f.state, { status: "update_available", release: { version: "1.1.0", package: asset } });
    f.options.fetchImpl = async () => new Response(bytes);
    originalSpawn = childProcess.spawn;
    childProcess.spawn = (exe, args, options) => {
      launches++; assert.equal(exe, process.execPath); assert.match(args[0], /apply-portable-update\.mjs$/);
      assert.equal(options.cwd, f.installRoot); assert.equal(options.windowsHide, true);
      const child = Object.assign(new EventEmitter(), { pid: 990001, exitCode: null, signalCode: null,
        unref() { unrefs++; }, kill() { assert.fail("synthetic prepared helper must not be killed"); } });
      setImmediate(() => child.emit("message", { type: "prepared", id: args.at(-1) })); return child;
    };
    syncBuiltinESMExports();
  }
  let host, closing;
  try {
    host = await runPortableHost(f.options);
    if (action === "close") closing = host.close();
    else if (action === "stop") f.portable().stop();
    else await f.portable().installer.install("1.1.0");
    await f.started;
    await f.assertOwned(host.instance); assert.deepEqual(f.calls, f.names);
    // Repeated shutdown must share the drain and cannot duplicate monitor closes.
    closing ??= host.close(); let finished = false; closing.then(() => { finished = true; });
    for (const name of f.names.slice(0, -1)) {
      f.gates[name].resolve(); await new Promise(setImmediate);
      assert.equal(finished, false); await f.assertOwned(host.instance);
    }
    f.gates.updates.resolve(); await closing; await new Promise(setImmediate);
    await assert.rejects(readFile(path.join(f.installRoot, "state/instance.json")), { code: "ENOENT" });
    const unlock = await acquireDirectoryLock(path.join(f.installRoot, "state/host.lock"), { waitMs: 0 }); await unlock();
    assert.deepEqual(f.calls, f.names);
    assert.deepEqual((await f.events()).map(row => row.event), ["ready", action === "update-handoff" ? "update_handoff" : "stop_requested", "stopped"]);
    assert.deepEqual(f.exits, action === "close" ? [] : [0]);
    if (action === "update-handoff") { assert.equal(launches, 1); assert.equal(unrefs, 1); }
  } finally {
    f.release(); await closing?.catch(() => {}); await host?.close().catch(() => {});
    if (originalSpawn) { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); }
  }
});

test("failed startup waits for background drains before releasing the unpublished host", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const starting = runPortableHost({ ...f.options, startupDeadline: Date.now() - 1000 });
  const rejected = assert.rejects(starting, { code: "host_not_ready" });
  try {
    await f.started; await f.assertOwned();
    await assert.rejects(readFile(path.join(f.installRoot, "state/instance.json")), { code: "ENOENT" });
    f.release(); await rejected;
    const unlock = await acquireDirectoryLock(path.join(f.installRoot, "state/host.lock"), { waitMs: 0 }); await unlock();
    assert.deepEqual(await f.events(), []); assert.deepEqual(f.calls, f.names);
  } finally { f.release(); await rejected; }
});

test("a failed stop waits for other drains and exits with failure without reporting a successful handoff", { timeout: 10000 }, async t => {
  const f = await fixture(t, { failClose: true });
  const host = await runPortableHost(f.options);
  try {
    f.portable().stop(); await f.started;
    f.gates.wake.resolve(); await new Promise(setImmediate); await f.assertOwned(host.instance);
    f.release(); await assert.rejects(host.close(), AggregateError); await new Promise(setImmediate);
    assert.deepEqual(f.exits, [1]); assert.deepEqual(f.calls, f.names);
    assert.deepEqual((await f.events()).map(row => row.event), ["ready", "stop_requested"]);
    // A rejected drain cannot release ownership to a successor before exit.
    assert.equal(JSON.parse(await readFile(path.join(f.installRoot, "state/instance.json"), "utf8")).instanceId, host.instance.instanceId);
    await assert.rejects(acquireDirectoryLock(path.join(f.installRoot, "state/host.lock"), { waitMs: 0 }), { code: "LOCK_BUSY" });
  } finally { f.release(); await host.close().catch(() => {}); }
});

test("startup cleanup releases its lock even when one drain fails after the others settle", { timeout: 10000 }, async t => {
  const f = await fixture(t, { failClose: true });
  const starting = runPortableHost({ ...f.options, startupDeadline: Date.now() - 1000 });
  const rejected = assert.rejects(starting, AggregateError);
  try {
    await f.started; f.gates.wake.resolve(); await new Promise(setImmediate); await f.assertOwned();
    f.release(); await rejected;
    const unlock = await acquireDirectoryLock(path.join(f.installRoot, "state/host.lock"), { waitMs: 0 }); await unlock();
    assert.deepEqual(f.calls, f.names); assert.deepEqual(await f.events(), []);
  } finally { f.release(); await rejected; }
});
