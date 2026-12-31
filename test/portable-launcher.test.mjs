import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { temporary } from "../fixtures/portable-package.mjs";
import * as locks from "../src/lock.mjs";
import { runBootstrap, runLauncher } from "../portable/launcher.mjs";
import { tryOpenAppWindow } from "../src/portable-browser.mjs";
import { main as startPortable } from "../scripts/start-portable.mjs";

async function setup(t) {
  const root = await temporary(t);
  const identity = { installationId: randomUUID(), instanceId: randomUUID(), releaseId: "abcdef01234567890123" };
  const instance = { ...identity, pid: process.pid, port: 53187 };
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: identity.releaseId }));
  await writeFile(path.join(root, "config.json"), JSON.stringify({ installationId: identity.installationId, port: 4318 }));
  const logs = [], opened = [], launches = [];
  let health = null;
  const publish = async () => {
    await writeFile(path.join(root, "state/instance.json"), JSON.stringify(instance));
    health = identity;
  };
  const deps = { locks, log: message => logs.push(message),
    fetchImpl: async () => ({ ok: Boolean(health), json: async () => health }),
    openBrowser: async port => { opened.push(port); },
    launch: async (...args) => { launches.push(args); await publish(); },
  };
  return { root, instance, identity, logs, opened, launches, publish, deps, setHealth: value => { health = value; } };
}

test("concurrent double-clicks start one host and open its confirmed port", async t => {
  const f = await setup(t);
  const [first, second] = await Promise.all([runBootstrap(f.root, [], f.deps), runBootstrap(f.root, [], f.deps)]);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.opened, [53187, 53187]);
  assert.equal(first.instanceId, second.instanceId);
  assert.ok(f.launches[0][2].includes("--no-open"));
});

test("app mode tries installed Edge then Chrome with one literal argument and no shell", async t => {
  const root = await temporary(t);
  const env = { ProgramFiles: path.join(root, "Program Files"), LOCALAPPDATA: path.join(root, "Local") };
  const edge = path.win32.join(env.ProgramFiles, "Microsoft/Edge/Application/msedge.exe");
  const chrome = path.win32.join(env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe");
  const calls = [], released = [];
  const options = { platform: "win32", env, exists: file => [edge, chrome].includes(file),
    spawnImpl(file, args, options) {
      calls.push({ file, args, options });
      const child = new EventEmitter();
      child.unref = () => released.push(file);
      queueMicrotask(() => child.emit(file === edge ? "error" : "spawn"));
      return child;
    },
  };
  assert.equal(await tryOpenAppWindow(53187, options), true);
  assert.deepEqual(calls.map(call => call.file), [edge, chrome]);
  for (const { args, options } of calls) {
    assert.deepEqual(args, ["--app=http://127.0.0.1:53187/"]);
    assert.ok(!options.shell);
    assert.equal(options.stdio, "ignore");
  }
  assert.deepEqual(released, [chrome]);
  assert.equal(await tryOpenAppWindow(53187, { ...options, exists: () => false }), false);
  assert.equal(await tryOpenAppWindow(53187, { ...options, platform: "linux" }), false);
  assert.equal(await tryOpenAppWindow(65536, options), false);
  assert.equal(calls.length, 2);
});

test("app windows use the confirmed port once on cold start or reuse; no-open and stop win", async t => {
  const f = await setup(t), apps = [];
  const deps = { ...f.deps, tryOpenAppWindow: async port => { apps.push(port); return true; } };
  await runLauncher(f.root, ["--app"], deps);
  await runBootstrap(f.root, ["--app"], deps);
  await runBootstrap(f.root, ["--app", "--no-open"], deps);
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.launches[0][2], ["--no-open"]);
  await runBootstrap(f.root, ["--app", "--stop"], deps);
  assert.deepEqual(apps, [f.instance.port, f.instance.port]);
  assert.deepEqual(f.opened, []);
});

test("the stable launcher resolves the app opener from the active release", async t => {
  const f = await setup(t);
  await f.publish();
  const src = path.join(f.root, "releases", f.identity.releaseId, "app/src");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "portable-browser.mjs"), `export const tryOpenAppWindow = port => port === ${f.instance.port};`);
  await runBootstrap(f.root, ["--app"], f.deps);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.launches, []);
});

test("a missing app browser or an older release falls back to the default browser", async t => {
  const f = await setup(t);
  await f.publish();
  await runBootstrap(f.root, ["--app"], { ...f.deps, tryOpenAppWindow: async () => false });
  await runBootstrap(f.root, ["--app"], f.deps); // fixture has no versioned browser module
  assert.deepEqual(f.opened, [f.instance.port, f.instance.port]);
  assert.deepEqual(f.launches, []);
});

test("an already starting host is waited for, without starting another", async t => {
  const f = await setup(t);
  await mkdir(path.join(f.root, "state/host.lock"));
  await writeFile(path.join(f.root, "state/host.lock/owner.json"), JSON.stringify({ pid: process.pid }));
  await runBootstrap(f.root, [], { ...f.deps, sleep: f.publish });
  assert.equal(f.launches.length, 0);
  assert.deepEqual(f.opened, [53187]);
});

test("a recycled PID in a stale host lock cannot stall Open or block the versioned launcher", async t => {
  const f = await setup(t);
  const old = new Date(Date.now() - process.uptime() * 1000 - 120000).toISOString();
  const lock = path.join(f.root, "state/host.lock");
  await mkdir(lock);
  await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: old, token: randomUUID() }));
  const stop = () => startPortable(["--install-root", f.root, "--no-open", "--stop"]);
  assert.equal(await stop(), null);
  const existing = path.join(f.root, "state/instance.json");
  const save = startedAt => writeFile(existing, JSON.stringify({ ...f.instance, port: 0, startedAt }));
  await save(new Date().toISOString());
  await assert.rejects(stop(), { code: "host_not_ready" });
  await save(old);
  assert.equal(await stop(), null);
  await runBootstrap(f.root, ["--no-open"], { ...f.deps, sleep: () => assert.fail("must not wait for a different process"),
    launch: async (...args) => {
      const unlock = await locks.acquireDirectoryLock(lock, { waitMs: 0 });
      try { await f.deps.launch(...args); } finally { await unlock(); }
    } });
  assert.equal(f.launches.length, 1);
  assert.equal(locks.isProcessAlive(process.pid), true);
});

test("a live lock protects a starting host with current and rollback lock modules", async t => {
  for (const module of [locks, { acquireDirectoryLock: locks.acquireDirectoryLock, isProcessAlive: locks.isProcessAlive }]) {
    const f = await setup(t);
    const unlock = await locks.acquireDirectoryLock(path.join(f.root, "state/host.lock"));
    try {
      await assert.rejects(startPortable(["--install-root", f.root, "--stop"]), { code: "host_not_ready" });
      await runBootstrap(f.root, ["--no-open"], { ...f.deps, locks: module, sleep: f.publish });
      assert.equal(f.launches.length, 0);
    } finally { await unlock(); }
  }
});

test("no-open reuses a healthy host and browser failure keeps a usable address", async t => {
  const f = await setup(t);
  await f.publish();
  await runBootstrap(f.root, ["--no-open"], f.deps);
  assert.deepEqual(f.opened, []);
  await runBootstrap(f.root, [], { ...f.deps, openBrowser: async () => { throw new Error("private-system-error"); } });
  assert.equal(f.launches.length, 0);
  assert.ok(f.logs.some(line => line.includes("浏览器未能自动打开") && line.includes(":53187/")));
  assert.ok(!f.logs.join("\n").includes("private-system-error"));
});

test("configuration overrides and stop retain versioned validation", async t => {
  const f = await setup(t);
  await f.publish();
  await runBootstrap(f.root, ["--port", "53187", "--no-open"], f.deps);
  assert.deepEqual(f.launches[0][2], ["--port", "53187", "--no-open"]);
  const stopped = await runBootstrap(f.root, ["--stop"], f.deps);
  assert.equal(stopped, null);
  assert.deepEqual(f.launches[1][2], ["--stop", "--no-open"]);
  assert.deepEqual(f.opened, []);
});

test("wrong server identity is not treated as ready and startup failure never opens a URL", async t => {
  const f = await setup(t);
  await f.publish();
  f.setHealth({ ...f.identity, installationId: randomUUID() });
  await assert.rejects(runBootstrap(f.root, [], { ...f.deps, launch: async () => { throw new Error("start_failed"); } }));
  assert.deepEqual(f.opened, []);
});

test("a live host that never becomes ready times out without being killed or duplicated", async t => {
  const f = await setup(t);
  await mkdir(path.join(f.root, "state/host.lock"));
  await writeFile(path.join(f.root, "state/host.lock/owner.json"), JSON.stringify({ pid: process.pid }));
  let at = 0;
  await assert.rejects(runBootstrap(f.root, [], { ...f.deps, now: () => at, sleep: async () => { at += 90001; } }), /existing_host_not_ready/);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(f.opened, []);
});

test("the window waits only when an interactive open could not start the browser", async t => {
  const f = await setup(t);
  await f.publish();
  let waits = 0;
  const waitForEnter = async () => { waits++; };
  const failBrowser = async () => { throw new Error("browser_open_failed"); };
  assert.equal(await runLauncher(f.root, [], { ...f.deps, interactive: true, waitForEnter }), 0);
  assert.equal(waits, 0);
  assert.equal(await runLauncher(f.root, [], { ...f.deps, openBrowser: failBrowser, interactive: false, waitForEnter }), 0);
  assert.equal(waits, 0);
  assert.ok(f.logs.some(line => line.includes("浏览器未能自动打开") && line.includes("http://127.0.0.1:53187/")));
  assert.equal(await runLauncher(f.root, ["--no-open"], { ...f.deps, openBrowser: failBrowser, interactive: true, waitForEnter }), 0);
  assert.equal(waits, 0);
  assert.equal(await runLauncher(f.root, [], { ...f.deps, openBrowser: failBrowser, interactive: true, waitForEnter }), 0);
  assert.equal(waits, 1);
});

test("a launch failure prints diagnostics and exits nonzero without waiting in the launcher", async t => {
  const f = await setup(t);
  const errors = [];
  let waits = 0;
  const code = await runLauncher(f.root, [], { ...f.deps, interactive: true, error: line => errors.push(line),
    waitForEnter: async () => { waits++; }, launch: async () => { throw new Error("start_failed"); } });
  assert.equal(code, 1);
  assert.equal(waits, 0);
  assert.deepEqual(f.opened, []);
  assert.ok(errors.some(line => line.includes("面板未能就绪") && line.includes("lifecycle.jsonl")));
  // Start.cmd keeps a double-clicked console open after any nonzero exit.
  assert.match(await readFile(new URL("../portable/Start.cmd", import.meta.url), "utf8"), /if not "%AGENT_BRIDGE_EXIT_CODE%"=="0" pause/);
});
