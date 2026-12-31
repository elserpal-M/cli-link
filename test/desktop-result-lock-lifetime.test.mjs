import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs, { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { configureDesktopWake, deliverDesktopResults } from "../src/desktop-wake.mjs";
import { acknowledgeMessage, claimTask, createTask, getTask, registerAgent, sendMessage, updateTask } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-result-lock-lifetime-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.equal((await lstat(root)).isSymbolicLink(), false);
    await rm(root, { recursive: true, force: true });
  });
  const project = "result-locks", agentId = "desktop", worker = "worker";
  for (const [id, type, runtime] of [[agentId, "codex", "desktop"], [worker, "claude", "external"], ["other", "codex", "desktop"]])
    await registerAgent(root, { project, agentId: id, agentType: type, runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_PIPE" };
  const f = { root, project, agentId, context, reads: 0, connections: 0, closes: 0, sends: [],
    thread: { id: context.threadId, state: "idle", latestTurn: { id: "turn-0", status: "completed" } } };
  f.file = path.join(root, ".runtime", "desktop-wake", project, agentId + ".json");
  f.bindingLock = f.file + ".lock";
  f.targetLock = path.join(root, ".runtime", "desktop-wake", ".targets", context.threadId + ".json.lock");
  f.saved = async () => JSON.parse(await readFile(f.file, "utf8"));
  f.connectApp = async () => {
    f.connections++;
    if (f.failConnect) throw new Error("Synthetic connection failure");
    return {
      readThread: async () => { f.reads++; await f.onRead?.(f.reads); return structuredClone(f.thread); },
      send: async prompt => { f.sends.push(prompt); if (f.failSend) throw new Error("Synthetic send failure"); },
      close: async () => { f.closes++; },
    };
  };
  f.pump = () => deliverDesktopResults(root, { project, agentId }, { connectApp: f.connectApp, retryMs: 0 });
  f.message = () => sendMessage(root, { project, fromAgentId: worker, toAgentId: agentId, kind: "status", body: "Synthetic message" });
  f.ack = message => acknowledgeMessage(root, { project, agentId, messageId: message.id });
  f.result = async () => {
    const task = await createTask(root, { project, taskId: "result", title: "Synthetic result", goal: "Lock lifetime test",
      targetAgentId: worker, replyToAgentId: agentId, maxAttempts: 1 });
    const claimed = await claimTask(root, { project, taskId: task.id, agentId: worker, expectedRevision: task.revision });
    await updateTask(root, { project, taskId: task.id, expectedRevision: claimed.revision, status: "blocked", summary: "Synthetic result" });
  };
  f.transfer = async () => updateTask(root, { project, taskId: "result", expectedRevision: (await getTask(root, project, "result")).revision,
    replyToAgentId: "other" });
  await configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, { context, connectApp: f.connectApp });
  return f;
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function withinDeadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for the filesystem barrier")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function assertLockBusy(lock) {
  await assert.rejects(async () => {
    const release = await acquireDirectoryLock(lock, { waitMs: 0 });
    await release();
  }, { code: "LOCK_BUSY" }, "the real lock must remain owned while its observation is not durable");
}

async function verifyObservationLocks(f, scenario) {
  const originalRename = fs.rename, originalMkdir = fs.mkdir;
  const originalRemoval = { rm: fs.rm, rmdir: fs.rmdir, unlink: fs.unlink };
  const reachedSave = deferred(), maySave = deferred(), repeatedContention = deferred(), earlyRelease = deferred();
  const before = await f.saved();
  let pausedRecord, persisted = false, releasedBeforeSave = false, configStarted = false, contentions = 0;
  let configuring, pumping, configured = false;
  fs.rename = async (source, destination) => {
    if (destination === f.file && !pausedRecord) {
      pausedRecord = JSON.parse(await readFile(source, "utf8"));
      reachedSave.resolve();
      await maySave.promise;
      const result = await originalRename(source, destination);
      persisted = true;
      return result;
    }
    return originalRename(source, destination);
  };
  fs.mkdir = async (...args) => {
    try { return await originalMkdir(...args); }
    catch (error) {
      if (configStarted && args[0] === f.bindingLock && error.code === "EEXIST" && ++contentions === 2)
        repeatedContention.resolve();
      throw error;
    }
  };
  for (const [method, remove] of Object.entries(originalRemoval)) fs[method] = async (file, ...args) => {
    const lock = method === "unlink" && path.basename(file) === "owner.json" ? path.dirname(file) : file;
    if ([f.bindingLock, f.targetLock].includes(lock) && !persisted) {
      releasedBeforeSave = true;
      earlyRelease.resolve();
    }
    return remove(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    pumping = f.pump();
    await withinDeadline(Promise.race([reachedSave.promise, pumping]));
    assert.ok(pausedRecord, "the observation must reach an actual binding-file atomic replacement");
    assert.equal(pausedRecord.observation.state, scenario.state);
    assert.equal(pausedRecord.observation.code ?? null, scenario.code ?? null);
    assert.deepEqual(await f.saved(), before, "the old binding remains intact until rename is allowed");
    await assertLockBusy(f.bindingLock);
    if (scenario.target !== false) await assertLockBusy(f.targetLock);
    assert.equal(f.closes, 0, "the app must not close before its observation becomes durable");

    configStarted = true;
    configuring = configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: false,
      expectedRevision: before.revision }).then(result => { configured = true; return result; });
    // Observe a real configure retry, or catch early release, without slowing or faking the lock implementation.
    await withinDeadline(Promise.race([repeatedContention.promise, earlyRelease.promise, configuring]));
    configStarted = false;
    assert.equal(releasedBeforeSave, false, "neither finally release may overtake the pending atomic save");
    assert.equal(configured, false, "a settings change must wait for the observation to commit");
    assert.equal(persisted, false);
    assert.ok(contentions >= 2, "configure actually waited on the same binding lock");
    await assertLockBusy(f.bindingLock);
    if (scenario.target !== false) await assertLockBusy(f.targetLock);

    maySave.resolve();
    const observation = await pumping;
    assert.equal(observation.state, scenario.state);
    assert.equal(observation.code, scenario.code ?? null);
    assert.equal((await configuring).revision, before.revision + 1);
    const saved = await f.saved();
    assert.equal(saved.enabled, false);
    assert.equal(saved.revision, before.revision + 1);
    assert.deepEqual(saved.observation, { state: "paused", pendingCount: 0 }, "no late observation may overwrite the new settings");
    assert.deepEqual(saved.deliveries, before.deliveries, "early exits must not create or alter a delivery reservation");
    assert.equal(f.sends.length, 0);
    assert.equal(f.reads, scenario.reads ?? 1);
    assert.equal(f.connections, scenario.target === false ? 0 : 1);
    assert.equal(f.closes, scenario.target === false || scenario.noApp ? 0 : 1);
    const releaseBinding = await acquireDirectoryLock(f.bindingLock, { waitMs: 0 });
    await releaseBinding();
    if (scenario.target !== false) {
      const releaseTarget = await acquireDirectoryLock(f.targetLock, { waitMs: 0 });
      await releaseTarget();
    }
  } finally {
    maySave.resolve();
    await Promise.allSettled([pumping, configuring]);
    fs.rename = originalRename;
    fs.mkdir = originalMkdir;
    Object.assign(fs, originalRemoval);
    syncBuiltinESMExports();
  }
}

const scenarios = [
  { name: "empty discovery changes the previous observation without a target lock", state: "ready", target: false, reads: 0,
    prepare: async f => {
      const message = await f.message();
      f.thread.state = "active";
      assert.equal((await f.pump()).state, "waiting_for_desktop");
      await f.ack(message);
      f.thread.state = "idle";
    } },
  { name: "a previous uncertain result still belongs to the same native turn", state: "uncertain", code: "desktop_delivery_unconfirmed",
    prepare: async f => {
      await f.message(); f.failSend = true;
      assert.equal((await f.pump()).state, "uncertain");
      f.failSend = false; await f.message();
    } },
  { name: "initial app connection fails", state: "unavailable", code: "desktop_connection_unavailable", reads: 0, noApp: true,
    prepare: async f => { await f.message(); f.failConnect = true; } },
];

for (const read of [1, 2]) {
  for (const [name, change, state, code] of [
    ["native turn is active", f => { f.thread.state = "active"; }, "waiting_for_desktop"],
    ["native turn needs attention", f => { f.thread.needsAttention = true; }, "waiting_for_user", "desktop_attention_required"],
    ["native target is unavailable", f => { f.thread.state = "systemError"; }, "unavailable", "desktop_target_unavailable"],
    ["ordinary mail cannot continue a failed turn", f => { f.thread.latestTurn.status = "failed"; }, "waiting_for_user", "desktop_attention_required"],
    ["native read throws", () => { throw new Error("Synthetic thread read failure"); }, "unavailable", "desktop_connection_unavailable"],
  ]) {
    scenarios.push({ name: `${name} on read ${read}`, state, code, reads: read,
      prepare: async f => { await f.message(); f.onRead = async count => { if (count === read) change(f); }; } });
  }
}

for (const read of [1, 2]) {
  scenarios.push({ name: `result transfer before ${read === 1 ? "preflight" : "workflow-locked reservation"}`, state: "ready", reads: read,
    prepare: async f => {
      await f.result();
      f.onRead = async count => { if (count === read) await f.transfer(); };
    } });
}
scenarios.push({ name: "message acknowledged before preflight", state: "ready",
  prepare: async f => {
    const message = await f.message();
    f.onRead = async count => { if (count === 1) await f.ack(message); };
  } });

for (const scenario of scenarios) {
  test(`result observation retains locks: ${scenario.name}`, { concurrency: false, timeout: 10000 }, async t => {
    const f = await fixture(t);
    await scenario.prepare(f);
    f.reads = 0; f.connections = 0; f.closes = 0; f.sends = [];
    await verifyObservationLocks(f, scenario);
  });
}
