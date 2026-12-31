import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { startCodexInboxMonitor } from "../src/terminals.mjs";
import { clearStaleNativeApproval } from "../src/terminal-activity.mjs";

async function fixture(t, { windows = 1 } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-monitor-discovery-"));
  const root = path.join(base, "store"), project = "discovery";
  const folder = path.join(root, ".runtime", "terminals", project);
  let clock = Date.parse("2026-12-04T00:00:00Z"), tick, monitor;
  await fs.mkdir(folder, { recursive: true });
  const entries = [];
  for (let i = 0; i < windows; i++) {
    const record = { schemaVersion: 1, project, id: randomUUID(), runId: randomUUID(), nativeSessionId: randomUUID(),
      agentType: ["codex", "claude", "antigravity"][i % 3], agentId: "discovery-" + i,
      homeDirectory: path.join(base, "home-" + i), cwd: base, installationRoot: base,
      recover: false, autoReceive: true, revision: 1, status: "exited", runnerPid: 1001, cliPid: 1002,
      launchRequestedAt: new Date(clock - 60000).toISOString(), lastHeartbeatAt: new Date(clock).toISOString(),
      history: [{ event: "old_synthetic", detail: "x".repeat(32768) }], requests: [{ body: "y".repeat(8192) }] };
    const file = path.join(folder, record.id + ".json"), activityFile = path.join(record.homeDirectory, "bridge-activity.json");
    const activity = { schemaVersion: 1, terminalId: record.id, runId: record.runId,
      sessionId: record.nativeSessionId, phase: "idle" };
    await fs.mkdir(record.homeDirectory); await fs.writeFile(file, JSON.stringify(record));
    await fs.writeFile(activityFile, JSON.stringify(activity));
    entries.push({ record, file, activityFile, activity });
  }
  const counts = { records: 0, recordBytes: 0, activity: 0, processes: 0, native: 0 };
  const control = { alive: false, metadataError: null, afterRead: null, afterActivityClose: null };
  const original = Object.fromEntries(["readFile", "open", "lstat"].map(key => [key, fs[key]]));
  fs.readFile = async (...args) => {
    const target = entries.some(e => e.file === String(args[0]));
    const value = await original.readFile(...args);
    if (target) { counts.records++; counts.recordBytes += Buffer.byteLength(value); await control.afterRead?.(String(args[0])); }
    return value;
  };
  fs.open = async (...args) => {
    const handle = await original.open(...args);
    if (entries.some(e => e.activityFile === String(args[0]))) {
      counts.activity++;
      const close = handle.close.bind(handle);
      handle.close = async () => { const result = await close(); await control.afterActivityClose?.(); return result; };
    }
    return handle;
  };
  fs.lstat = async (...args) => {
    if (control.metadataError === String(args[0])) throw Object.assign(new Error("Synthetic metadata unavailable"), { code: "EACCES" });
    return original.lstat(...args);
  };
  syncBuiltinESMExports();
  const deps = { now: () => clock, isAlive: pid => { counts.processes++; return typeof control.alive === "function" ? control.alive(pid) : control.alive; },
    readProcessStartTimes: async () => [], codexQueueAvailable: false,
    readCodexTurn: async () => { counts.native++; return { id: "synthetic-turn", status: "inProgress" }; },
    queueCodexMessage: async () => { throw new Error("Unexpected delivery"); }, listTasks: async () => [], readMessages: async () => [] };
  const start = () => {
    const timer = t.mock.method(globalThis, "setInterval", callback => { tick = callback; return { unref() {} }; });
    monitor = startCodexInboxMonitor(root, deps); timer.mock.restore();
  };
  start();
  t.after(async () => {
    await monitor.close(); Object.assign(fs, original); syncBuiltinESMExports();
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    await fs.rm(base, { recursive: true, force: true });
  });
  const atomic = async (file, value, { sameSize = false, preserveMtime = false } = {}) => {
    const before = await fs.stat(file), temporary = file + ".replace";
    let text = typeof value === "string" ? value : JSON.stringify(value);
    if (sameSize) { assert.ok(Buffer.byteLength(text) <= before.size); text += " ".repeat(before.size - Buffer.byteLength(text)); }
    await fs.writeFile(temporary, text); await fs.rename(temporary, file);
    if (preserveMtime) await fs.utimes(file, before.atime, before.mtime);
  };
  return { root, entries, counts, control, deps, atomic,
    tick: () => tick(), restart: async () => { await monitor.close(); start(); },
    advance: ms => { clock += ms; }, reset: () => { for (const key of Object.keys(counts)) counts[key] = 0; },
    read: file => original.readFile(file, "utf8").then(JSON.parse) };
}

test("unchanged discovery reuses compact window records and quiet approvals while checking dead PIDs", async t => {
  const f = await fixture(t, { windows: 6 });
  await f.tick(); assert.equal(f.counts.records, 6); assert.equal(f.counts.activity, 6);
  const initialBytes = f.counts.recordBytes;
  f.reset(); await f.tick(); await f.tick();
  assert.equal(f.counts.records, 0); assert.equal(f.counts.recordBytes, 0); assert.equal(f.counts.activity, 0);
  assert.equal(f.counts.processes, 8); assert.equal(f.counts.native, 0);
  t.diagnostic(JSON.stringify({ windows: 6, initialRecordBytes: initialBytes, unchangedPasses: 2, ...f.counts }));
  const changed = f.entries[2];
  await f.atomic(changed.file, { ...changed.record, revision: 2 });
  await f.atomic(changed.activityFile, { ...changed.activity, phase: "working" });
  f.reset(); await f.tick(); assert.equal(f.counts.records, 1); assert.equal(f.counts.activity, 1);
});

test("same-sized atomic records with preserved mtime cannot hide a reopened window", async t => {
  const f = await fixture(t), entry = f.entries[0];
  // Keep a spare byte so false -> true plus exited -> running remains exactly the same size.
  await fs.appendFile(entry.file, " "); await f.tick(); await f.tick();
  const updated = { ...entry.record, runId: randomUUID(), nativeSessionId: randomUUID(), status: "running", recover: true };
  await f.atomic(entry.file, updated, { sameSize: true, preserveMtime: true });
  f.control.alive = true; f.reset(); await f.tick();
  assert.ok(f.counts.records > 0); assert.equal(f.counts.native, 1);
  const saved = await f.read(entry.file);
  assert.equal(saved.codexRecovery.state, "running"); assert.equal(saved.runId, updated.runId);
});

test("unreadable record metadata falls back to fresh reads and never reuses a prior generation", async t => {
  const f = await fixture(t), entry = f.entries[0]; await f.tick(); await f.tick();
  f.control.metadataError = entry.file; f.reset(); await f.tick(); await f.tick();
  assert.equal(f.counts.records, 4, "both discovery and the stopped-generation recheck read afresh");
  f.control.metadataError = null; f.reset(); await f.tick(); assert.equal(f.counts.records, 1);
  f.reset(); await f.tick(); assert.equal(f.counts.records, 0);
});

test("discovery changes during a read cannot seed the next pass with an obsolete window", async t => {
  const f = await fixture(t), entry = f.entries[0];
  // No delivery candidate: the next pass itself must see a freshly enabled guard.
  await fs.writeFile(entry.file, JSON.stringify({ ...entry.record, autoReceive: false }));
  f.control.afterRead = async file => {
    f.control.afterRead = null;
    await f.atomic(file, { ...entry.record, status: "running", recover: true });
  };
  await f.tick(); assert.equal(f.counts.native, 0);
  f.control.alive = true; f.reset(); await f.tick();
  assert.equal(f.counts.native, 1); assert.equal((await f.read(entry.file)).codexRecovery.state, "running");
});

test("malformed or identity-mismatched records are retried after repair", async t => {
  const f = await fixture(t), entry = f.entries[0]; await f.tick(); await f.tick();
  for (const invalid of ["{", JSON.stringify({ ...entry.record, id: randomUUID() })]) {
    await fs.writeFile(entry.file, invalid); f.reset(); await f.tick(); await f.tick();
    assert.equal(f.counts.records, 2); assert.equal(f.counts.processes, 0);
    await fs.writeFile(entry.file, JSON.stringify(entry.record)); f.reset(); await f.tick();
    assert.equal(f.counts.records, 1); assert.equal(f.counts.processes, 2);
  }
});

test("removed windows and a closed monitor release discovery and approval observations", async t => {
  const f = await fixture(t), entry = f.entries[0]; await f.tick(); await f.tick();
  await fs.rename(entry.file, entry.file + ".hold"); await f.tick();
  await fs.rename(entry.file + ".hold", entry.file); f.reset(); await f.tick();
  assert.equal(f.counts.records, 1); assert.equal(f.counts.activity, 1);
  await f.restart(); f.reset(); await f.tick();
  assert.equal(f.counts.records, 1); assert.equal(f.counts.activity, 1);
});

test("a quiet activity file becoming pending is fresh even at the same size and mtime", async t => {
  const f = await fixture(t), entry = f.entries[0];
  const approval = { id: randomUUID(), sessionId: entry.activity.sessionId, state: "native", hookPid: 9000,
    expiresAt: new Date(f.deps.now() + 600000).toISOString(), preview: "Synthetic preview", canAllow: true };
  const activity = { ...entry.activity, approval };
  await fs.writeFile(entry.activityFile, JSON.stringify(activity) + " "); await f.tick(); await f.tick();
  await f.atomic(entry.activityFile, { ...activity, approval: { ...approval, state: "pending" } }, { sameSize: true, preserveMtime: true });
  f.reset(); await f.tick();
  const saved = await f.read(entry.activityFile);
  assert.equal(saved.approval.state, "native"); assert.equal(saved.approval.preview, undefined);
  assert.equal(saved.approval.canAllow, false); assert.equal(f.counts.activity, 2);
});

test("pending and decided approvals are never reused and expire even when their file is unchanged", async t => {
  for (const state of ["pending", "decided"]) await t.test(state, async t => {
    const f = await fixture(t), entry = f.entries[0];
    const previous = { ...entry.activity, runId: randomUUID(), sessionId: randomUUID(), approval: { id: randomUUID(),
      sessionId: randomUUID(), state, hookPid: 9000, expiresAt: new Date(f.deps.now() + 3000).toISOString(), preview: "Synthetic old run" } };
    previous.approval.sessionId = previous.sessionId;
    await fs.writeFile(entry.activityFile, JSON.stringify(previous)); f.control.alive = pid => pid === 9000;
    await f.tick(); f.reset(); await f.tick(); assert.equal(f.counts.activity, 1);
    assert.equal((await f.read(entry.activityFile)).approval.state, state);
    f.advance(3000); await f.tick();
    const saved = await f.read(entry.activityFile);
    assert.equal(saved.runId, previous.runId); assert.equal(saved.approval.state, "native");
    assert.equal(saved.approval.preview, undefined);
  });
});

test("missing activity files are checked without allocating a read buffer and new requests are discovered", async t => {
  const f = await fixture(t), entry = f.entries[0];
  await fs.unlink(entry.activityFile); await f.tick(); f.reset(); await f.tick();
  assert.equal(f.counts.activity, 0);
  await fs.writeFile(entry.activityFile, JSON.stringify({ ...entry.activity, approval: { id: randomUUID(),
    sessionId: entry.activity.sessionId, state: "pending", hookPid: 9000,
    expiresAt: new Date(f.deps.now() + 3000).toISOString(), preview: "New request" } }));
  await f.tick(); assert.equal((await f.read(entry.activityFile)).approval.state, "native");
});

test("failed metadata or invalid activity never creates a quiet-file observation", async t => {
  const f = await fixture(t), entry = f.entries[0], quiet = new Map();
  await clearStaleNativeApproval(entry.record, f.deps, quiet); assert.equal(quiet.size, 1);
  f.control.metadataError = entry.activityFile; f.reset();
  await clearStaleNativeApproval(entry.record, f.deps, quiet); await clearStaleNativeApproval(entry.record, f.deps, quiet);
  assert.equal(f.counts.activity, 2); assert.equal(quiet.size, 0);
  f.control.metadataError = null;
  for (const invalid of ["{", JSON.stringify({ ...entry.activity, terminalId: randomUUID() })]) {
    await fs.writeFile(entry.activityFile, invalid); f.reset();
    await clearStaleNativeApproval(entry.record, f.deps, quiet); await clearStaleNativeApproval(entry.record, f.deps, quiet);
    assert.equal(f.counts.activity, 2); assert.equal(quiet.size, 0);
  }
  await fs.writeFile(entry.activityFile, JSON.stringify(entry.activity));
  await clearStaleNativeApproval(entry.record, f.deps, quiet); assert.equal(quiet.size, 1);
  assert.doesNotMatch(JSON.stringify([...quiet.values()]), /phase|approval|sessionId/);
});

test("an activity replacement during its read cannot cache the preceding quiet state", async t => {
  const f = await fixture(t), entry = f.entries[0], quiet = new Map();
  // Windows cannot replace this file while its read handle is open. Replace it
  // after close, before the caller can sample the post-read version.
  f.control.afterActivityClose = async () => {
    f.control.afterActivityClose = null;
    await f.atomic(entry.activityFile, { ...entry.activity, approval: { id: randomUUID(), sessionId: entry.activity.sessionId,
      state: "pending", hookPid: 9000, expiresAt: new Date(f.deps.now() + 3000).toISOString(), preview: "Replaced request" } });
  };
  await clearStaleNativeApproval(entry.record, f.deps, quiet); assert.equal(quiet.size, 0);
  await clearStaleNativeApproval(entry.record, f.deps, quiet);
  assert.equal((await f.read(entry.activityFile)).approval.state, "native");
});
