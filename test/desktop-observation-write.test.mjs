import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { registerAgent, sendMessage, acknowledgeMessage } from "../src/workflow.mjs";

async function until(check) {
  const deadline = performance.now() + 10000;
  while (!check()) {
    assert.ok(performance.now() < deadline, "observation did not settle");
    await delay(5);
  }
}

async function fixture(t, state = "active", wake = false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-observation-write-"));
  const root = path.join(directory, "data"), project = "observation-write", agentId = "desktop";
  const native = { ...fs }, restores = [], gates = [], monitors = [], schedules = [];
  const f = { root, project, agentId, reads: 0, sends: [], writes: 0, locks: 0,
    time: Date.parse("2026-11-07T00:00:00Z") };
  f.file = path.join(root, ".runtime/desktop-wake", project, agentId + ".json");
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_ONLY" };
  f.context = context;
  f.target = path.join(root, ".runtime/desktop-wake/.targets", context.threadId + ".json.lock");
  f.thread = { id: context.threadId, state, latestTurn: { id: "turn-1", status: state === "active" ? "inProgress" : "completed" } };
  f.saved = async () => JSON.parse(await native.readFile(f.file, "utf8"));
  f.gate = () => { const value = Promise.withResolvers(); gates.push(value); return value; };

  // Observe completion of real monitor passes without introducing a product API.
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await native.readFile(sourceUrl, "utf8");
  const marker = "  const lifecycleChecked = new Map();";
  assert.equal(source.split(marker).length - 1, 1);
  source = "export const observedMonitors = [];\n" + source.replace(marker,
    marker + "\n  observedMonitors.push({ pending, get running() { return running; } });");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g,
    (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const instrumented = path.join(directory, "instrumented.mjs");
  await native.writeFile(instrumented, source);
  const product = await import(pathToFileURL(instrumented).href);
  const deps = { now: () => f.time, pollMs: 0, env: {},
    readDesktopLifecycle: async () => ({ state: "present" }),
    openGoalClient: async () => assert.fail("this fixture must not open a Goal client"),
    connectApp: async () => ({
      get context() { return f.context; },
      readThread: async () => { f.reads++; await f.onRead?.(); return structuredClone(f.thread); },
      send: async prompt => {
        for (const lock of [f.file + ".lock", f.target]) {
          const owner = JSON.parse(await native.readFile(path.join(lock, "owner.json"), "utf8"));
          assert.equal(owner.pid, process.pid, "every send retains both real locks");
        }
        f.sends.push(prompt);
        if (f.failSend) throw new Error("Synthetic uncertain send");
      },
      close: async () => {},
    }),
  };
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    for (const monitor of monitors) await monitor.close();
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.equal((await native.lstat(directory)).isSymbolicLink(), false);
    await native.rm(directory, { recursive: true, force: true });
  });
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const binding = await product.configureDesktopWake(root, { project, agentId, enabled: wake, expectedRevision: 0 }, { ...deps, context });
  await product.configureDesktopRecovery(root, { project, agentId, enabled: true, expectedRevision: binding.revision, resumeGoal: false }, deps);
  await product.deliverDesktopRecovery(root, { project, agentId }, deps);
  f.reads = 0;
  t.mock.method(Date, "now", () => f.time);
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    assert.equal(ms, 1000, "native checks retain the one-second interval");
    schedules.push(callback); return { unref() {} };
  });
  t.mock.method(globalThis, "clearInterval", () => {});
  for (const method of ["mkdir", "rename"]) {
    const original = fs[method];
    fs[method] = async (...args) => {
      if (method === "mkdir" && [f.file + ".lock", f.target].includes(args[0])) f.locks++;
      if (method === "rename" && args[1] === f.file) {
        f.writes++;
        const owner = JSON.parse(await native.readFile(path.join(f.file + ".lock", "owner.json"), "utf8"));
        assert.equal(owner.pid, process.pid, "every persistence still holds the binding lock");
      }
      return original(...args);
    };
    restores.push(() => { fs[method] = original; });
  }
  syncBuiltinESMExports();
  f.settle = () => until(() => product.observedMonitors.every(item => !item.running && item.pending.size === 0));
  f.start = async () => { const monitor = product.startDesktopWakeMonitor(root, deps); monitors.push(monitor); await f.settle(); return monitor; };
  f.tick = async (advance = 1000) => { f.time += advance; for (const schedule of schedules) schedule(); await f.settle(); };
  f.configure = input => product.configureDesktopRecovery(root, { project, agentId, ...input }, deps);
  f.message = async () => {
    await registerAgent(root, { project, agentId: "worker", agentType: "codex", runtime: "external" });
    return sendMessage(root, { project, fromAgentId: "worker", toAgentId: agentId, kind: "status", body: "Synthetic result notice" });
  };
  f.acknowledge = messageId => acknowledgeMessage(root, { project, agentId, messageId });
  f.edit = async edit => { const saved = await f.saved(); edit(saved); await native.writeFile(f.file, JSON.stringify(saved)); };
  await f.start(); f.reads = 0; f.locks = 0; f.writes = 0;
  return f;
}

for (const state of ["active", "idle"]) test(`unchanged ${state} recovery reads every tick without repeated writes or locks`, async t => {
  const f = await fixture(t, state), before = await f.saved();
  for (let i = 0; i < 5; i++) await f.tick();
  assert.equal(f.reads, 5);
  assert.equal(f.writes, 0);
  assert.equal(f.locks, 0);
  assert.deepEqual(await f.saved(), before);
  assert.deepEqual(f.sends, []);
});

for (const wake of [false, true]) test(`disconnected Desktop persists only transitions and 30s refreshes (wake=${wake})`, async t => {
  const window = await fixture(t, "idle", wake);
  window.onRead = () => { throw new Error("offline"); };
  await window.tick();
  assert.equal((await window.saved()).recovery.code, "desktop_connection_unavailable");
  window.reads = window.locks = window.writes = 0;
  for (let pass = 0; pass < 48; pass++) await window.tick();
  assert.equal(window.reads, 48);
  assert.equal(window.writes, 1);
  assert.ok(window.locks <= 3);
  window.onRead = null;
  await window.tick();
  assert.equal((await window.saved()).recovery.state, "watching");
  assert.equal(window.writes, 2);
  assert.deepEqual(window.sends, []);
});

test("an unchanged observation persists its timestamp at thirty seconds", async t => {
  const f = await fixture(t), before = await f.saved();
  await f.tick(29999);
  assert.equal(f.writes, 0);
  assert.equal((await f.saved()).recovery.checkedAt, before.recovery.checkedAt);
  await f.tick(1);
  assert.equal(f.writes, 1);
  assert.equal((await f.saved()).recovery.checkedAt, new Date(f.time).toISOString());
  assert.equal((await f.saved()).revision, before.revision);
  assert.deepEqual(f.sends, []);
});

async function waitingForRetry(context, wake = false) {
  const desktop = await fixture(context, "idle", wake);
  await desktop.configure({ expectedRevision: (await desktop.saved()).revision, intervalSeconds: 60 });
  desktop.thread.latestTurn = { id: "first-failure", status: "failed", failureKind: "rate_limit" };
  await desktop.tick();
  assert.deepEqual(desktop.sends, ["继续"]);
  desktop.thread.latestTurn = { id: "next-failure", status: "failed", failureKind: "rate_limit" };
  await desktop.tick();
  const saved = await desktop.saved();
  assert.equal(saved.recovery.state, "waiting_for_retry");
  assert.equal(saved.recovery.lastFailure.turnId, "next-failure");
  assert.equal(Date.parse(saved.recovery.nextAttemptAt), desktop.time + 59000);
  desktop.reads = desktop.writes = desktop.locks = 0;
  return desktop;
}

test("retry cooldown keeps polling without repeated locks and rechecks the due turn once", async context => {
  const desktop = await waitingForRetry(context);
  const before = await desktop.saved();
  for (let pass = 0; pass < 48; pass++) await desktop.tick();
  assert.equal(desktop.reads, 48);
  assert.equal(desktop.writes, 1);
  assert.ok(desktop.locks <= 2);
  before.recovery.checkedAt = new Date(desktop.time - 18000).toISOString();
  assert.deepEqual(await desktop.saved(), before);
  await desktop.tick(10999);
  assert.deepEqual(desktop.sends, ["继续"]);
  await desktop.tick(1);
  const retried = await desktop.saved();
  assert.equal(retried.recovery.attempts, 2);
  assert.equal(retried.recovery.lastAttempt.turnId, "next-failure");
  assert.equal(retried.recovery.lastAttempt.state, "sent");
  await desktop.tick();
  assert.deepEqual(desktop.sends, ["继续", "继续"]);
});

test("retry cooldown immediately records a manual interruption and preserves the previous receipt", async context => {
  const desktop = await waitingForRetry(context, true);
  const before = await desktop.saved();
  await desktop.tick();
  assert.equal(desktop.writes, 0);
  desktop.thread.latestTurn = { id: "next-failure", status: "interrupted" };
  await desktop.tick();
  const held = await desktop.saved();
  assert.equal(held.recovery.code, "desktop_interrupted");
  assert.equal(held.recovery.heldTurnId, "next-failure");
  assert.equal(held.recovery.attempts, 1);
  assert.deepEqual(held.recovery.lastAttempt, before.recovery.lastAttempt);
  await desktop.tick(60000);
  assert.deepEqual(desktop.sends, ["继续"]);
});

test("an interruption visible only to discovery vetoes a stale locked retry for the same turn and revision", async t => {
  for (const change of ["none", "turn", "revision"]) await t.test(change, async t => {
    const f = await fixture(t, "idle");
    f.onRead = async () => {
      if (f.reads === 1) {
        f.thread.latestTurn = { id: "stopped", status: "interrupted" };
        if (change === "revision") await f.edit(binding => binding.revision++);
      } else {
        f.thread.latestTurn = { id: change === "turn" ? "new" : "stopped", status: "failed", failureKind: "rate_limit" };
      }
    };
    await f.tick(); await f.tick();
    const { recovery } = await f.saved();
    if (change === "none") {
      assert.equal(recovery.code, "desktop_interrupted"); assert.equal(recovery.heldTurnId, "stopped");
      assert.equal(recovery.attempts, 0); assert.deepEqual(f.sends, []);
    } else assert.deepEqual(f.sends, ["继续"]);
  });
});

test("a rule change during cooldown stops the pending retry without losing its receipt", async context => {
  const desktop = await waitingForRetry(context);
  const before = await desktop.saved();
  await desktop.configure({ expectedRevision: before.revision, errorRules: { builtin: [], custom: [] } });
  await desktop.tick();
  const held = await desktop.saved();
  assert.equal(held.recovery.code, "recovery_rule_disabled");
  assert.equal(held.recovery.nextAttemptAt, null);
  assert.deepEqual(held.recovery.lastAttempt, before.recovery.lastAttempt);
  await desktop.tick(60000);
  assert.deepEqual(desktop.sends, ["继续"]);
});

test("cooldown stops at the recovery limit even when the next retry is still in the future", async context => {
  const desktop = await waitingForRetry(context);
  const before = await desktop.saved();
  await desktop.configure({ expectedRevision: before.revision, maxMinutes: 1, intervalSeconds: 180 });
  await desktop.tick(58999);
  assert.equal((await desktop.saved()).recovery.state, "waiting_for_retry");
  await desktop.tick(1);
  const held = await desktop.saved();
  assert.equal(held.recovery.code, "desktop_rate_limit_limit");
  assert.equal(held.recovery.heldTurnId, "next-failure");
  assert.deepEqual(held.recovery.lastAttempt, before.recovery.lastAttempt);
  assert.deepEqual(desktop.sends, ["继续"]);
});

test("a due observation compacts an indented binding without changing its receipts or ownership", async context => {
  const desktop = await fixture(context);
  const saved = await desktop.saved();
  saved.deliveries["message:retained"] = { state: "uncertain", at: new Date(desktop.time).toISOString() };
  saved.threadTitle = "未确认  message\nsecond line";
  const indented = JSON.stringify(saved, null, 2) + "\n";
  await fs.writeFile(desktop.file, indented);
  await desktop.tick();
  assert.equal(desktop.writes, 0);
  await desktop.tick(29000);
  assert.equal(desktop.writes, 1);
  const compact = await fs.readFile(desktop.file, "utf8");
  assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(indented));
  saved.recovery.checkedAt = new Date(desktop.time).toISOString();
  assert.deepEqual(JSON.parse(compact), saved);
  assert.deepEqual(desktop.sends, []);
});

test("a new retryable failure reacquires real locks and rereads before sending once", async t => {
  const f = await fixture(t);
  f.thread.state = "idle";
  f.thread.latestTurn = { id: "turn-2", status: "failed", failureKind: "rate_limit" };
  await f.tick();
  assert.equal(f.reads, 3, "speculative status, locked discovery and full send recheck");
  assert.deepEqual(f.sends, ["继续"]);
  const saved = await f.saved();
  assert.equal(saved.recovery.attempts, 1);
  assert.equal(saved.recovery.lastAttempt.state, "sent");
  await f.tick();
  assert.deepEqual(f.sends, ["继续"]);
});

for (const wake of [false, true]) test(`an active/failed discrepancy is retained through the speculative monitor, wake=${wake}`, async t => {
  const f = await fixture(t, "active", wake);
  f.thread.latestTurn = { id: "failed-while-active", status: "failed", failureKind: "rate_limit" };
  await f.tick();
  const failure = (await f.saved()).recovery.lastFailure;
  assert.equal(failure.turnId, "failed-while-active");
  assert.equal(failure.observation.threadState, "active");
  assert.equal(failure.observation.state, "running");
  assert.equal(f.writes, 1, "new evidence is saved without waiting thirty seconds");
  f.writes = 0; f.locks = 0;
  await f.tick();
  assert.equal(f.writes, 0); assert.equal(f.locks, 0);
  f.thread.latestTurn = { id: "manual-continuation", status: "inProgress" };
  await f.tick();
  assert.deepEqual((await f.saved()).recovery.lastFailure, failure);
  assert.deepEqual(f.sends, [], "an active native task is never overridden by the diagnostic change");
});

for (const [status, failureKind, code] of [["interrupted", null, "desktop_interrupted"], ["failed", "quota_exhausted", "desktop_quota_exhausted"]])
  test(`${code} is saved immediately and stays held during later checks`, async t => {
    const f = await fixture(t);
    f.thread.state = "idle"; f.thread.latestTurn = { id: "held-turn", status, failureKind };
    await f.tick();
    const saved = await f.saved();
    assert.equal(saved.recovery.code, code);
    assert.equal(saved.recovery.heldTurnId, "held-turn");
    assert.equal(saved.recovery.checkedAt, new Date(f.time).toISOString());
    assert.equal(f.writes, 1);
    f.writes = 0; f.reads = 0; f.locks = 0;
    await f.tick();
    assert.equal(f.reads, 1); assert.equal(f.writes, 0); assert.equal(f.locks, 0);
    assert.deepEqual(f.sends, []);
  });

test("disabling during a speculative failure read wins before the locked recheck", async t => {
  const f = await fixture(t), reached = f.gate(), resume = f.gate();
  f.thread.state = "idle"; f.thread.latestTurn = { id: "new-failure", status: "failed", failureKind: "rate_limit" };
  f.onRead = async () => { f.onRead = null; reached.resolve(); await resume.promise; };
  const pumping = f.tick(); await reached.promise;
  const revision = (await f.saved()).revision;
  await f.configure({ enabled: false, expectedRevision: revision });
  const disabled = await f.saved();
  resume.resolve(); await pumping;
  assert.deepEqual(await f.saved(), disabled);
  assert.equal(disabled.recovery.enabled, false);
  assert.equal(disabled.revision, revision + 1);
  assert.deepEqual(f.sends, []);
});

test("a refreshed connection is persisted immediately even when status is unchanged", async t => {
  const f = await fixture(t);
  f.context = { ...f.context, pipePath: "SYNTHETIC_REPLACEMENT" };
  await f.tick();
  assert.equal(f.writes, 1);
  assert.equal((await f.saved()).context.pipePath, "SYNTHETIC_REPLACEMENT");
  assert.deepEqual(f.sends, []);
});

test("an overdue agent heartbeat retains the locked persistence path", async t => {
  const f = await fixture(t);
  await f.edit(saved => { saved.agentHeartbeatCheckedAt = "2026-11-06T00:00:00Z"; });
  await f.tick();
  assert.equal(f.writes, 1);
  assert.equal((await f.saved()).agentHeartbeatCheckedAt, new Date(f.time).toISOString());
  assert.deepEqual(f.sends, []);
});

test("uncertain delivery is still durable and cannot be retried by a later observation", async t => {
  const f = await fixture(t); f.failSend = true;
  f.thread.state = "idle"; f.thread.latestTurn = { id: "uncertain-turn", status: "failed", failureKind: "rate_limit" };
  await f.tick();
  const saved = await f.saved();
  assert.equal(saved.recovery.enabled, false);
  assert.equal(saved.recovery.lastAttempt.state, "uncertain");
  assert.equal(saved.recovery.code, "desktop_delivery_unconfirmed");
  await f.tick();
  assert.deepEqual(await f.saved(), saved);
  assert.deepEqual(f.sends, ["继续"]);
});

test("active receivers with result wakeup read every tick without repeated locks or writes", async t => {
  const f = await fixture(t, "active", true), before = await f.saved();
  await f.message();
  for (let i = 0; i < 5; i++) await f.tick();
  assert.equal(f.reads, 5); assert.equal(f.writes, 0); assert.equal(f.locks, 0);
  assert.deepEqual(await f.saved(), before); assert.deepEqual(f.sends, []);
});

test("empty result checks leave an idle receiver untouched until new mail requires both locks", async t => {
  const receiver = await fixture(t, "idle", true), before = await receiver.saved();
  for (let pass = 0; pass < 10; pass++) await receiver.tick();
  assert.equal(receiver.reads, 10);
  assert.equal(receiver.locks, 0);
  assert.equal(receiver.writes, 0);
  assert.deepEqual(await receiver.saved(), before);
  const message = await receiver.message();
  await receiver.tick();
  assert.ok(receiver.locks >= 2);
  assert.equal(receiver.sends.length, 1);
  assert.match(receiver.sends[0], new RegExp(message.id));
  await receiver.tick();
  assert.equal((await receiver.saved()).observation.state, "ready");
  receiver.locks = 0;
  await receiver.tick();
  assert.equal(receiver.locks, 0);
  assert.equal(receiver.sends.length, 1);
});

test("a ready receiver with a pending receipt still records uncertainty under lock", async t => {
  const receiver = await fixture(t, "idle", true);
  await receiver.edit(binding => { binding.deliveries["message:unknown"] = { state: "uncertain" }; });
  await receiver.tick();
  assert.equal((await receiver.saved()).observation.state, "uncertain");
  assert.ok(receiver.locks > 0);
  assert.deepEqual(receiver.sends, []);
});

test("an active result receiver saves its observation at thirty seconds", async t => {
  const f = await fixture(t, "active", true), before = await f.saved();
  await f.tick(29999); assert.equal(f.writes, 0);
  await f.tick(1); assert.equal(f.writes, 1);
  const current = await f.saved();
  assert.equal(current.recovery.checkedAt, new Date(f.time).toISOString());
  assert.equal(current.revision, before.revision); assert.equal(current.enabled, true);
  assert.deepEqual(f.sends, []);
});

test("a receiver that finishes discovers queued messages and sends once under both locks", async t => {
  const f = await fixture(t, "active", true), message = await f.message();
  await f.tick(); assert.deepEqual(f.sends, []);
  f.thread.state = "idle"; f.thread.latestTurn.status = "completed";
  await f.tick();
  assert.equal(f.sends.length, 1); assert.match(f.sends[0], new RegExp(message.id));
  const saved = await f.saved();
  assert.equal(saved.deliveries["message:" + message.id].state, "sent");
  await f.tick(); assert.equal(f.sends.length, 1);
});

test("result-only windows still inspect queued messages with recovery disabled", async t => {
  const f = await fixture(t, "active", true), message = await f.message();
  await f.configure({ enabled: false, expectedRevision: (await f.saved()).revision });
  f.thread.state = "idle"; f.thread.latestTurn.status = "completed";
  await f.tick();
  assert.equal(f.sends.length, 1); assert.match(f.sends[0], new RegExp(message.id));
  assert.equal((await f.saved()).recovery.enabled, false);
});

test("acknowledgement during the active-to-idle observation prevents stale delivery", async t => {
  const f = await fixture(t, "active", true), message = await f.message(), reached = f.gate(), resume = f.gate();
  f.thread.state = "idle"; f.thread.latestTurn.status = "completed";
  f.onRead = async () => { f.onRead = null; reached.resolve(); await resume.promise; };
  const pumping = f.tick(); await reached.promise;
  await f.acknowledge(message.id); resume.resolve(); await pumping;
  assert.deepEqual(f.sends, []);
  assert.equal((await f.saved()).deliveries["message:" + message.id], undefined);
});

for (const change of ["attention", "interrupted", "quota", "archive"]) test(`active result receivers retain the ${change} boundary`, async t => {
  const f = await fixture(t, "active", true); await f.message();
  if (change === "attention") f.thread.needsAttention = true;
  else if (change === "archive") f.thread.archived = true;
  else {
    f.thread.state = "idle";
    f.thread.latestTurn = { id: "held-turn", status: change === "interrupted" ? "interrupted" : "failed", failureKind: "quota_exhausted" };
  }
  await f.tick();
  const saved = await f.saved();
  assert.equal(saved.recovery.code, ({ attention: "desktop_attention_required", interrupted: "desktop_interrupted",
    quota: "desktop_quota_exhausted", archive: "desktop_archived" })[change]);
  if (change === "archive") { assert.equal(saved.enabled, false); assert.equal(saved.recovery.enabled, false); }
  assert.ok(f.writes > 0); assert.deepEqual(f.sends, []);
});

test("active result receivers save changed connections and due heartbeats immediately", async t => {
  const f = await fixture(t, "active", true);
  f.context = { ...f.context, pipePath: "SYNTHETIC_REFRESHED" };
  await f.tick(); assert.equal(f.writes, 1);
  assert.equal((await f.saved()).context.pipePath, "SYNTHETIC_REFRESHED");
  await f.edit(saved => { saved.agentHeartbeatCheckedAt = "2026-11-06T00:00:00Z"; });
  await f.tick(); assert.equal(f.writes, 2);
  assert.equal((await f.saved()).agentHeartbeatCheckedAt, new Date(f.time).toISOString());
  assert.deepEqual(f.sends, []);
});

test("a retryable failure of an active result receiver still sends a single continuation", async t => {
  const f = await fixture(t, "active", true); await f.message();
  f.thread.state = "idle"; f.thread.latestTurn = { id: "failed-turn", status: "failed", failureKind: "rate_limit" };
  await f.tick();
  assert.deepEqual(f.sends, ["继续"]);
  assert.equal((await f.saved()).recovery.lastAttempt.state, "sent");
  await f.tick(); assert.deepEqual(f.sends, ["继续"]);
});
