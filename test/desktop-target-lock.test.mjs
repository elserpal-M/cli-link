import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureDesktopWake, configureDesktopRecovery, deliverDesktopRecovery, deliverDesktopResults } from "../src/desktop-wake.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { registerAgent, sendMessage } from "../src/workflow.mjs";

async function fixture(t, { configured = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-target-lock-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = "target-lock", agentId = "desktop";
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_ONLY" };
  const parent = path.join(root, ".runtime", "desktop-wake", ".targets");
  const targetFile = path.join(parent, context.threadId + ".json");
  const f = { root, project, agentId, context, parent, targetFile, lockPath: targetFile + ".lock", reads: 0, sends: [],
    time: Date.parse("2026-11-02T00:00:00Z"),
    thread: { id: context.threadId, state: "idle", latestTurn: { id: "completed-turn", status: "completed" } },
    file: path.join(root, ".runtime", "desktop-wake", project, agentId + ".json") };
  f.connectApp = async () => ({
    context,
    readThread: async options => {
      f.reads++;
      await f.onRead?.(options);
      return structuredClone(f.thread);
    },
    send: async prompt => { f.sends.push(prompt); await f.onSend?.(prompt); },
    close: async () => {},
  });
  f.deps = { connectApp: f.connectApp, pollMs: 0, now: () => f.time };
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const binding = await configureDesktopWake(root, { project, agentId, enabled: false, expectedRevision: 0 },
    { context, connectApp: f.connectApp });
  f.configure = () => configureDesktopRecovery(root, { project, agentId, enabled: true,
    resumeGoal: false, expectedRevision: binding.revision }, f.deps);
  f.pump = (extra = {}) => deliverDesktopRecovery(root, { project, agentId, ...extra }, f.deps);
  if (configured) await f.configure();
  return f;
}

function watchTargetMkdir(t, f, fault) {
  const original = fs.mkdir, calls = { locks: 0, parents: 0 };
  fs.mkdir = async (file, ...args) => {
    if (file === f.parent) calls.parents++;
    if (file === f.lockPath) {
      calls.locks++;
      const code = fault?.(calls.locks);
      if (code) throw Object.assign(new Error("Synthetic lock creation failure"), { code });
    }
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.mkdir = original; syncBuiltinESMExports(); });
  return calls;
}

function watchBindingSave(t, f, onSave) {
  const original = fs.rename;
  fs.rename = async (source, destination) => {
    if (destination === f.file) await onSave();
    return original(source, destination);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.rename = original; syncBuiltinESMExports(); });
}

test("a recovery state change holds both real locks through persistence without another target parent mkdir", async t => {
  const f = await fixture(t), calls = watchTargetMkdir(t, f);
  const before = JSON.parse(await fs.readFile(f.file, "utf8"));
  let saved = 0;
  watchBindingSave(t, f, async () => {
    saved++;
    const owner = JSON.parse(await fs.readFile(path.join(f.lockPath, "owner.json"), "utf8"));
    assert.equal(owner.pid, process.pid);
    assert.equal(typeof owner.token, "string");
    await assert.rejects(acquireDirectoryLock(f.lockPath, { waitMs: 0 }), { code: "LOCK_BUSY" });
    await assert.rejects(acquireDirectoryLock(f.file + ".lock", { waitMs: 0 }), { code: "LOCK_BUSY" });
  });
  const result = await f.pump();
  assert.equal(result.recovery.state, "watching");
  assert.equal(result.recovery.checkedAt, new Date(f.deps.now()).toISOString());
  const after = JSON.parse(await fs.readFile(f.file, "utf8"));
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.deliveries, before.deliveries);
  assert.equal(saved, 1);
  assert.deepEqual(f.sends, []);
  assert.equal(calls.parents, 0);
  assert.equal(calls.locks, 2, "one real acquisition plus the rejected competitor");
  await assert.rejects(fs.stat(f.lockPath), { code: "ENOENT" });
});

test("first-time recovery configuration creates a missing target directory and preserves its owner", async t => {
  const f = await fixture(t, { configured: false });
  await assert.rejects(fs.stat(f.parent), { code: "ENOENT" });
  const calls = watchTargetMkdir(t, f);
  await f.configure();
  assert.equal(calls.locks, 2, "initial ENOENT and one successful retry");
  assert.deepEqual(JSON.parse(await fs.readFile(f.targetFile, "utf8")), {
    schemaVersion: 1, project: f.project, agentId: f.agentId,
  });
  await assert.rejects(fs.stat(f.lockPath), { code: "ENOENT" });
  const reads = f.reads;
  const other = { project: "another-project", agentId: "another-desktop" };
  await registerAgent(f.root, { ...other, agentType: "codex", runtime: "desktop" });
  const binding = await configureDesktopWake(f.root, { ...other, enabled: false, expectedRevision: 0 },
    { context: f.context, connectApp: f.connectApp });
  await assert.rejects(configureDesktopRecovery(f.root, { ...other, enabled: true,
    expectedRevision: binding.revision }, f.deps), { code: "desktop_recovery_already_bound" });
  assert.equal(f.reads, reads, "another recovery owner is rejected before connecting");
});

test("an acquisition ENOENT repairs the parent once and does not change recovery observation", async t => {
  const f = await fixture(t), calls = watchTargetMkdir(t, f, attempt => attempt === 1 ? "ENOENT" : null);
  const result = await f.pump();
  assert.equal(result.recovery.state, "watching");
  assert.equal(result.recovery.checkedAt, new Date(f.deps.now()).toISOString());
  assert.deepEqual(calls, { locks: 2, parents: 1 });
  await assert.rejects(fs.stat(f.lockPath), { code: "ENOENT" });
});

test("a second acquisition ENOENT propagates without another repair or observation", async t => {
  const f = await fixture(t), calls = watchTargetMkdir(t, f, () => "ENOENT");
  const before = await fs.readFile(f.file, "utf8"), reads = f.reads;
  await assert.rejects(f.pump(), { code: "ENOENT" });
  assert.deepEqual(calls, { locks: 2, parents: 1 });
  assert.equal(f.reads, reads + 1, "automatic discovery may run before target acquisition");
  assert.equal(await fs.readFile(f.file, "utf8"), before);
  await assert.rejects(fs.stat(f.file + ".lock"), { code: "ENOENT" });
});

for (const code of ["EPERM", "EACCES"]) {
  test(`an acquisition ${code} propagates without parent repair or retry`, async t => {
    const f = await fixture(t), calls = watchTargetMkdir(t, f, () => code);
    const reads = f.reads;
    await assert.rejects(f.pump(), { code });
    assert.deepEqual(calls, { locks: 1, parents: 0 });
    assert.equal(f.reads, reads + 1);
    await assert.rejects(fs.stat(f.file + ".lock"), { code: "ENOENT" });
  });
}

test("a busy target discards a staged state change and preserves the saved observation and other lock owner", async t => {
  const f = await fixture(t), release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
  try {
    const owner = await fs.readFile(path.join(f.lockPath, "owner.json"), "utf8");
    const calls = watchTargetMkdir(t, f), reads = f.reads;
    const before = await fs.readFile(f.file, "utf8");
    const result = await f.pump();
    assert.deepEqual(calls, { locks: 1, parents: 0 });
    assert.equal(f.reads, reads + 1);
    assert.equal(result.recovery.checkedAt, JSON.parse(before).recovery.checkedAt);
    assert.equal(await fs.readFile(f.file, "utf8"), before);
    assert.equal(await fs.readFile(path.join(f.lockPath, "owner.json"), "utf8"), owner);
  } finally { await release(); }
});

test("a busy target retains failure evidence without saving staged control state or disturbing its owner", async t => {
  const f = await fixture(t); await f.pump();
  f.thread.latestTurn = { id: "retry-blocked-by-lock", status: "failed", failureKind: "rate_limit" };
  const before = JSON.parse(await fs.readFile(f.file, "utf8"));
  const release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
  try {
    const owner = await fs.readFile(path.join(f.lockPath, "owner.json"), "utf8");
    f.time += 1000;
    const result = await f.pump(), after = JSON.parse(await fs.readFile(f.file, "utf8"));
    assert.equal(result.recovery.lastFailure.observation.code, "desktop_target_busy");
    assert.equal(result.recovery.lastFailure.turnId, "retry-blocked-by-lock");
    delete after.recovery.lastFailure;
    assert.deepEqual(after, before, "only the failure evidence can change while the target is owned elsewhere");
    assert.equal(await fs.readFile(path.join(f.lockPath, "owner.json"), "utf8"), owner);
    const recorded = await fs.readFile(f.file, "utf8");
    f.time += 1000; await f.pump();
    assert.equal(await fs.readFile(f.file, "utf8"), recorded, "repeated contention does not produce a write every second");
    assert.deepEqual(f.sends, []);
  } finally { await release(); }
  await f.pump(); assert.deepEqual(f.sends, ["继续"]);
});

test("unchanged automatic observations keep one-second checks and real binding locks while another sender owns the target", async t => {
  const cases = {
    running: { state: "active", latestTurn: { id: "active", status: "inProgress" } },
    completed: { state: "idle", latestTurn: { id: "done", status: "completed" } },
    interrupted: { state: "idle", latestTurn: { id: "stop", status: "interrupted" } },
    quota: { state: "idle", latestTurn: { id: "quota", status: "failed", failureKind: "quota_exhausted" } },
    other: { state: "idle", latestTurn: { id: "other", status: "failed", failureKind: "other" } },
    attention: { state: "idle", needsAttention: true, latestTurn: { id: "attention", status: "inProgress" } },
  };
  for (const [label, thread] of Object.entries(cases)) await t.test(label, async t => {
    const f = await fixture(t);
    f.thread = { id: f.context.threadId, ...thread };
    await f.pump();
    const before = JSON.parse(await fs.readFile(f.file, "utf8"));
    const release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
    const calls = watchTargetMkdir(t, f);
    let saved = 0;
    watchBindingSave(t, f, async () => {
      saved++;
      await assert.rejects(acquireDirectoryLock(f.file + ".lock", { waitMs: 0 }), { code: "LOCK_BUSY" });
    });
    try {
      f.time += 1000;
      const reads = f.reads;
      const result = await f.pump();
      assert.equal(result.recovery.checkedAt, new Date(f.time).toISOString());
      assert.equal(f.reads, reads + 1);
      assert.deepEqual(calls, { locks: 0, parents: 0 });
      assert.equal(saved, 1);
      const after = JSON.parse(await fs.readFile(f.file, "utf8"));
      after.recovery.checkedAt = before.recovery.checkedAt;
      assert.deepEqual(after, before, "all budgets, receipts, holds and settings remain unchanged");
      assert.deepEqual(f.sends, []);
    } finally { await release(); }
  });
});

test("unchanged connection failures stay observable without acquiring a target, but a changed code must acquire it", async t => {
  const f = await fixture(t);
  f.deps.connectApp = async () => { throw new Error("Synthetic unavailable connection"); };
  await f.pump();
  const before = await fs.readFile(f.file, "utf8");
  const release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
  const calls = watchTargetMkdir(t, f);
  try {
    f.time += 1000;
    assert.equal((await f.pump()).recovery.checkedAt, new Date(f.time).toISOString());
    assert.equal(calls.locks, 0);
    const settled = await fs.readFile(f.file, "utf8");
    f.deps.connectApp = f.connectApp;
    assert.equal((await f.pump()).recovery.code, "desktop_connection_unavailable");
    assert.equal(calls.locks, 1);
    assert.equal(await fs.readFile(f.file, "utf8"), settled);
    assert.notEqual(settled, before);
  } finally { await release(); }
});

test("receipt and budget changes require a target lock even when the displayed state stays watching", async t => {
  const f = await fixture(t); await f.pump();
  const record = JSON.parse(await fs.readFile(f.file, "utf8"));
  Object.assign(record.recovery, { attempts: 7, startedAt: new Date(f.time - 10000).toISOString(),
    lastAttempt: { turnId: "older", state: "sent", at: new Date(f.time - 1000).toISOString() } });
  await fs.writeFile(f.file, JSON.stringify(record));
  const before = await fs.readFile(f.file, "utf8");
  const release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
  try {
    f.time += 1000;
    const result = await f.pump();
    assert.equal(result.recovery.attempts, 7, "busy returns saved state, not uncommitted reset");
    assert.equal(result.recovery.checkedAt, record.recovery.checkedAt);
    assert.equal(await fs.readFile(f.file, "utf8"), before);
  } finally { await release(); }
  await f.pump();
  const after = JSON.parse(await fs.readFile(f.file, "utf8"));
  assert.equal(after.recovery.attempts, 0);
  assert.equal(after.recovery.lastAttempt, null);
});

test("a retry acquires the target before the full native recheck and durable send receipt", async t => {
  for (const changed of [false, true]) await t.test(String(changed), async t => {
    const f = await fixture(t); await f.pump();
    f.thread.latestTurn = { id: "rate-limited", status: "failed", failureKind: "rate_limit" };
    let fullReads = 0;
    f.onRead = async options => {
      if (options.deferArchiveLookup) { await assert.rejects(fs.stat(f.lockPath), { code: "ENOENT" }); return; }
      fullReads++;
      await assert.rejects(acquireDirectoryLock(f.lockPath, { waitMs: 0 }), { code: "LOCK_BUSY" });
      if (changed) f.thread.latestTurn = { id: "new-completed", status: "completed" };
    };
    f.onSend = async () => {
      await assert.rejects(acquireDirectoryLock(f.lockPath, { waitMs: 0 }), { code: "LOCK_BUSY" });
      const r = JSON.parse(await fs.readFile(f.file, "utf8")).recovery;
      assert.equal(r.lastAttempt.state, "sending");
      assert.equal(r.attempts, 1);
    };
    const result = await f.pump();
    assert.equal(fullReads, 1);
    assert.deepEqual(f.sends, changed ? [] : ["继续"]);
    assert.equal(result.recovery.state, changed ? "watching" : "waiting_for_turn");
  });
});

test("manual continuation still acquires its target before native observation", async t => {
  const f = await fixture(t), record = JSON.parse(await fs.readFile(f.file, "utf8"));
  const release = await acquireDirectoryLock(f.lockPath, { waitMs: 0 });
  try {
    const reads = f.reads;
    await assert.rejects(f.pump({ manualRevision: record.revision }), { code: "LOCK_BUSY" });
    assert.equal(f.reads, reads);
    assert.deepEqual(JSON.parse(await fs.readFile(f.file, "utf8")), record);
  } finally { await release(); }
});

test("another binding's result reservation can coexist with a passive check but excludes a retry until it releases the target", async t => {
  const f = await fixture(t); await f.pump();
  const other = { project: "other-project", agentId: "result-desktop" };
  await registerAgent(f.root, { ...other, agentType: "codex", runtime: "desktop" });
  await registerAgent(f.root, { project: other.project, agentId: "worker", agentType: "claude", runtime: "external" });
  await configureDesktopWake(f.root, { ...other, enabled: true, expectedRevision: 0 }, { context: f.context, connectApp: f.connectApp });
  await sendMessage(f.root, { project: other.project, fromAgentId: "worker", toAgentId: other.agentId,
    kind: "status", body: "Synthetic result ready" });
  f.onSend = async () => {
    f.time += 1000;
    assert.equal((await f.pump()).recovery.checkedAt, new Date(f.time).toISOString());
    const before = await fs.readFile(f.file, "utf8");
    f.thread.latestTurn = { id: "failed-during-result-send", status: "failed", failureKind: "rate_limit" };
    assert.equal((await f.pump()).recovery.attempts, 0);
    const after = JSON.parse(await fs.readFile(f.file, "utf8"));
    assert.equal(after.recovery.lastFailure.observation.code, "desktop_target_busy");
    delete after.recovery.lastFailure;
    assert.deepEqual(after, JSON.parse(before), "only diagnostic evidence is saved while another sender owns the target");
    f.thread = { id: f.context.threadId, state: "active", latestTurn: { id: "result-started-turn", status: "inProgress" } };
  };
  assert.equal((await deliverDesktopResults(f.root, other, { ...f.deps, retryMs: 0 })).state, "sent");
  f.onSend = null;
  await f.pump();
  assert.equal(f.sends.length, 1);
  f.thread = { id: f.context.threadId, state: "idle", latestTurn: { id: "result-started-turn", status: "failed", failureKind: "rate_limit" } };
  f.time += 1000;
  await Promise.all([f.pump(), f.pump()]);
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1], "继续");
  await f.pump();
  assert.equal(f.sends.length, 2, "the saved retry receipt still prevents duplicate continuation");
});

test("a target release ENOENT propagates without reacquiring or repairing the parent", async t => {
  const f = await fixture(t), calls = watchTargetMkdir(t, f), original = fs.rename;
  // Failure to detach the owned directory must not re-enter acquisition.
  fs.rename = async (file, ...args) => {
    if (file === f.lockPath) throw Object.assign(new Error("Synthetic release failure"), { code: "ENOENT" });
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.pump(), { code: "ENOENT" });
    assert.deepEqual(calls, { locks: 1, parents: 0 });
  } finally { fs.rename = original; syncBuiltinESMExports(); }
});
