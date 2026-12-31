import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { registerAgent, createTask, claimTask, updateTask } from "../src/workflow.mjs";
import { configureDesktopWake, configureDesktopRecovery, deliverDesktopResults, startDesktopWakeMonitor } from "../src/desktop-wake.mjs";

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline, "binding pass did not reach its boundary"); await delay(5); }
}

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-binding-pass-"));
  const f = { root: directory, project: "binding-pass", agentId: "desktop", worker: "worker", reads: 0, sends: [],
    monitors: [], gates: [], restores: [], pending: [] };
  const nativeRead = fs.readFile;
  f.file = path.join(directory, ".runtime/desktop-wake", f.project, f.agentId + ".json");
  f.ownerFile = path.join(f.file + ".lock", "owner.json");
  f.saved = async () => JSON.parse(await nativeRead(f.file, "utf8"));
  f.owner = async () => JSON.parse(await nativeRead(f.ownerFile, "utf8"));
  f.gate = () => { const gate = Promise.withResolvers(); f.gates.push(gate); return gate; };
  f.patch = (name, replacement) => { const previous = fs[name]; fs[name] = replacement; f.restores.push(() => { fs[name] = previous; }); syncBuiltinESMExports(); return previous; };
  t.after(async () => {
    for (const gate of f.gates) gate.resolve();
    for (const monitor of f.monitors) await monitor.close();
    await Promise.allSettled(f.pending);
    for (const restore of f.restores.reverse()) restore(); syncBuiltinESMExports();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  for (const [agentId, runtime] of [[f.agentId, "desktop"], [f.worker, "external"]])
    await registerAgent(directory, { project: f.project, agentId, agentType: "codex", runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_ONLY" };
  f.thread = { id: context.threadId, state: "active", latestTurn: { id: "active-turn", status: "inProgress" } };
  f.connectApp = async () => ({ context, readThread: async () => {
    f.reads++; await f.onRead?.(); return structuredClone(f.thread);
  }, send: async prompt => { f.sends.push(prompt); }, close: async () => { await f.onClose?.(); } });
  const binding = await configureDesktopWake(directory, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 0 }, { context, connectApp: f.connectApp });
  await configureDesktopRecovery(directory, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: binding.revision, resumeGoal: false }, { connectApp: f.connectApp });
  const saved = await f.saved(); saved.agentHeartbeatCheckedAt = new Date().toISOString();
  await fs.writeFile(f.file, JSON.stringify(saved)); f.reads = 0;
  t.mock.method(globalThis, "setInterval", (_callback, interval) => { assert.equal(interval, 1000); return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  f.start = () => { const monitor = startDesktopWakeMonitor(directory, { pollMs: 0, retryMs: 0, connectApp: f.connectApp,
    readDesktopLifecycle: async () => ({ state: "present" }) }); f.monitors.push(monitor); return monitor; };
  f.finishTask = async () => {
    let task = await createTask(directory, { project: f.project, taskId: "result", title: "Synthetic", goal: "Synthetic only", targetAgentId: f.worker, replyToAgentId: f.agentId });
    task = await claimTask(directory, { project: f.project, taskId: task.id, agentId: f.worker, expectedRevision: task.revision });
    await updateTask(directory, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: "completed", summary: "Synthetic result" });
  };
  f.idle = () => { f.thread.state = "idle"; f.thread.latestTurn = { id: "idle-turn", status: "completed" }; };
  return f;
}

test("one monitor pass keeps the same owner across recovery and the fresh result-binding read", { timeout: 15000 }, async t => {
  const f = await fixture(t), resultRead = f.gate(), allowRead = f.gate();
  let recoveryOwner, resultOwner, recoveryClosed = false, captured = false, resultBinding;
  f.onRead = async () => { recoveryOwner = await f.owner(); };
  f.onClose = async () => { recoveryClosed = true; };
  const read = f.patch("readFile", async (file, ...args) => {
    if (file === f.file && recoveryClosed && !captured) {
      captured = true; resultOwner = await f.owner(); resultBinding = JSON.parse(await read(file, ...args));
      resultRead.resolve(); await allowRead.promise;
    }
    return read(file, ...args);
  });
  const monitor = f.start(); await resultRead.promise;
  assert.equal(resultOwner.token, recoveryOwner.token, "recovery and results retain one real binding owner");
  assert.equal(resultBinding.recovery.state, "running", "result checking re-reads the persisted recovery observation");
  await assert.rejects(acquireDirectoryLock(f.file + ".lock", { waitMs: 0 }), { code: "LOCK_BUSY" });
  const change = configureDesktopRecovery(f.root, { project: f.project, agentId: f.agentId, enabled: false, expectedRevision: 2 }); f.pending.push(change);
  assert.equal((await f.saved()).recovery.enabled, true);
  allowRead.resolve(); await change; await monitor.close();
  assert.equal((await f.saved()).revision, 3); assert.equal((await f.saved()).recovery.enabled, false);
  assert.equal(f.sends.length, 0); await assert.rejects(fs.lstat(f.file + ".lock"), { code: "ENOENT" });
});

test("the shared pass holds its owner through result persistence and monitor shutdown", { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.finishTask(); f.idle();
  const persisting = f.gate(), allowSave = f.gate(); let recoveryOwner, resultOwner, paused = false;
  f.onRead = async () => { const owner = await f.owner(); if (!recoveryOwner) recoveryOwner = owner; else resultOwner = owner; };
  const rename = f.patch("rename", async (from, to) => {
    if (to === f.file && f.sends.length && !paused) { paused = true; persisting.resolve(); await allowSave.promise; }
    return rename(from, to);
  });
  const monitor = f.start(); await persisting.promise;
  assert.equal(resultOwner.token, recoveryOwner.token);
  await assert.rejects(acquireDirectoryLock(f.file + ".lock", { waitMs: 0 }), { code: "LOCK_BUSY" });
  await deliverDesktopResults(f.root, { project: f.project, agentId: f.agentId }, { connectApp: f.connectApp });
  assert.equal(f.sends.length, 1, "a competing delivery cannot enter during result persistence");
  let closed = false; const closing = monitor.close().then(() => { closed = true; }); f.pending.push(closing);
  await nextTurn(); assert.equal(closed, false);
  allowSave.resolve(); await closing;
  assert.equal(Object.values((await f.saved()).deliveries).filter(value => value.state === "sent").length, 1);
  await assert.rejects(fs.lstat(f.file + ".lock"), { code: "ENOENT" });
});

test("a recovery read failure still checks results and releases the shared binding lock", { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.finishTask(); f.idle();
  f.onRead = async () => { if (f.reads === 1) throw new Error("Synthetic recovery read failure"); };
  const monitor = f.start(); await until(() => f.sends.length === 1); await monitor.close();
  const saved = await f.saved(); assert.equal(saved.recovery.state, "unavailable"); assert.equal(saved.recovery.attempts, 0);
  assert.equal(Object.values(saved.deliveries).filter(value => value.state === "sent").length, 1);
  await assert.rejects(fs.lstat(f.file + ".lock"), { code: "ENOENT" });
});
