import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { registerAgent } from "../src/workflow.mjs";

async function until(check) {
  const deadline = performance.now() + 10000;
  while (!check()) {
    assert.ok(performance.now() < deadline, "monitor did not settle");
    await delay(5);
  }
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-lifecycle-cache-"));
  const root = path.join(directory, "data"), project = "lifecycle-cache";
  let now = Date.parse("2026-11-04T00:00:00Z"), schedule, cleared = false, monitor;
  const bindings = [], gates = [], calls = [];
  // Observe the private retention container in a test-only module. The product
  // does not expose diagnostics or replace its real file/lock implementations.
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await readFile(sourceUrl, "utf8");
  const marker = "  const lifecycleChecked = new Map();";
  assert.equal(source.split(marker).length - 1, 1);
  source = "export const observedMonitors = [];\n" + source.replace(marker, marker
    + "\n  observedMonitors.push({ lifecycleChecked, pending, get running() { return running; } });");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g, (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const instrumented = path.join(directory, "instrumented.mjs");
  await writeFile(instrumented, source);
  const product = await import(pathToFileURL(instrumented).href);
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 1000, "guard interval stays unchanged");
    assert.equal(schedule, undefined, "no extra timer");
    schedule = callback;
    return { unref() {} };
  });
  t.mock.method(globalThis, "clearInterval", () => { cleared = true; });
  const deps = {
    now: () => now, pollMs: 0, retryMs: 0, env: {},
    connectApp: async context => {
      const binding = bindings.find(row => row.context.threadId === context.threadId);
      assert.ok(binding, "only the synthetic target can be read");
      return {
        readThread: async () => ({ id: context.threadId, state: "active", title: "Synthetic lifecycle target",
          latestTurn: { id: "active-turn", status: "inProgress" } }),
        send: async () => assert.fail("lifecycle checks must not send"),
        close: async () => {},
      };
    },
    readDesktopLifecycle: async id => {
      const binding = bindings.find(row => row.context.threadId === id);
      assert.ok(binding);
      calls.push({ agentId: binding.agentId, at: now });
      await binding.lifecycle?.();
      return { state: "present" };
    },
  };
  await mkdir(root);
  const add = async agentId => {
    await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
    const context = { threadId: randomUUID(), pipePath: "SYNTHETIC_PIPE" };
    const binding = { agentId, context, file: path.join(root, ".runtime", "desktop-wake", project, agentId + ".json") };
    bindings.push(binding);
    await product.configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, { ...deps, context });
    calls.length = 0;
    return binding;
  };
  const state = () => product.observedMonitors[0];
  const settle = () => until(() => state() && !state().running && state().pending.size === 0);
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    await monitor?.close();
    if (monitor) assert.equal(cleared, true);
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.equal((await lstat(directory)).isSymbolicLink(), false);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    root, project, bindings, calls, add, state,
    setTime: value => { now = value; }, time: () => now,
    gate: () => { const gate = Promise.withResolvers(); gates.push(gate); return gate; },
    start: () => { monitor = product.startDesktopWakeMonitor(root, deps); return monitor; },
    settle,
    tick: async () => { schedule(); await settle(); },
  };
}

test("removed lifecycle targets expire at the existing thirty-second boundary", async t => {
  const f = await fixture(t), removed = await f.add("removed"), kept = await f.add("kept");
  const initial = f.time();
  f.start(); await f.settle();
  assert.equal(f.state().lifecycleChecked.size, 2);
  assert.equal(f.calls.length, 2);
  assert.equal(path.dirname(removed.file), path.join(f.root, ".runtime", "desktop-wake", f.project));
  await rm(removed.file);
  f.setTime(initial + 29999); await f.tick();
  assert.equal(f.state().lifecycleChecked.size, 2);
  assert.equal(f.calls.length, 2);
  f.setTime(initial + 30000); await f.tick();
  assert.deepEqual([...f.state().lifecycleChecked], [[f.project + ":" + kept.agentId, initial + 30000]]);
  assert.deepEqual(f.calls.slice(0, 2).map(row => row.agentId).sort(), ["kept", "removed"]);
  assert.deepEqual(f.calls.slice(2), [{ agentId: "kept", at: initial + 30000 }]);
});

test("lifecycle expiry keeps the check cadence through forward and backward clock changes", async t => {
  const f = await fixture(t); await f.add("kept");
  const initial = f.time(); f.start(); await f.settle();
  for (const offset of [1000, 29999, 30000, 50000, 10000, 59999, 60000]) {
    f.setTime(initial + offset); await f.tick();
  }
  assert.deepEqual(f.calls.map(row => row.at - initial), [0, 30000, 60000]);
  assert.equal(f.state().lifecycleChecked.size, 1);
});

test("monitor close drains pending lifecycle work before releasing retained timestamps", async t => {
  const f = await fixture(t), binding = await f.add("pending"), gate = f.gate();
  binding.lifecycle = () => gate.promise;
  const monitor = f.start();
  await until(() => f.calls.length === 1);
  assert.equal(f.state().lifecycleChecked.size, 1);
  let finished = false;
  const closing = monitor.close().then(() => { finished = true; });
  await delay(10);
  assert.equal(finished, false);
  gate.resolve(); await closing;
  assert.equal(f.state().pending.size, 0);
  assert.equal(f.state().lifecycleChecked.size, 0);
});
