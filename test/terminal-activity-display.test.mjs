import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTerminalActivityDisplayReader, readTerminalActivity } from "../src/terminal-activity.mjs";

const deferred = () => Promise.withResolvers();
async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-display-activity-"));
  const record = { agentType: "claude", id: randomUUID(), runId: randomUUID(), nativeSessionId: randomUUID(),
    candidateSessionId: null, previousNativeSessionIds: [], homeDirectory: base };
  const time = Date.parse("2026-12-04T00:00:00.000Z");
  const value = { schemaVersion: 1, source: "claude_hook", terminalId: record.id, runId: record.runId,
    sessionId: record.nativeSessionId, phase: "working", event: "PostToolUse", tool: "Read", updatedAt: new Date(time).toISOString(),
    pendingMessageIds: ["message-one"], recoveryPolicyMemory: { channel: { id: "channel-one" } },
    privateBody: "Synthetic raw hook input, not for retention" };
  const file = path.join(base, "bridge-activity.json");
  await fs.writeFile(file, JSON.stringify(value));
  const original = { open: fs.open, lstat: fs.lstat };
  const counts = { opens: 0, reads: 0, closes: 0, stats: 0, bytes: 0, allocatedReadBytes: 0 };
  const control = { now: time, readError: false, metadata: "known", afterRead: null, afterClose: null, afterStat: null };
  fs.open = async function(target, ...args) {
    if (path.dirname(String(target)) !== base) return original.open.call(this, target, ...args);
    counts.opens++;
    if (control.readError) throw Object.assign(new Error("Synthetic read failure"), { code: "EACCES" });
    const handle = await original.open.call(this, target, ...args), read = handle.read.bind(handle), close = handle.close.bind(handle);
    handle.read = async (...readArgs) => {
      counts.reads++; counts.allocatedReadBytes += readArgs[0].byteLength;
      const result = await read(...readArgs); counts.bytes += result.bytesRead;
      await control.afterRead?.(); return result;
    };
    handle.close = async () => { counts.closes++; await close(); await control.afterClose?.(); };
    return handle;
  };
  fs.lstat = async function(target, ...args) {
    if (path.dirname(String(target)) !== base) return original.lstat.call(this, target, ...args);
    counts.stats++;
    if (control.metadata === "failed") throw Object.assign(new Error("Synthetic metadata failure"), { code: "EACCES" });
    const result = await original.lstat.call(this, target, ...args);
    await control.afterStat?.();
    return control.metadata === "unknown" ? { ...result, ino: 0n, isFile: () => true } : result;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    Object.assign(fs, original); syncBuiltinESMExports();
    assert.equal(path.dirname(base), path.resolve(os.tmpdir())); await fs.rm(base, { recursive: true, force: true });
  });
  const display = createTerminalActivityDisplayReader(), deps = { now: () => control.now };
  return { base, file, record, value, time, control, counts, deps, display,
    read: (target = record) => display(target, deps),
    fresh: (target = record) => readTerminalActivity(target, deps),
    write: next => fs.writeFile(file, typeof next === "string" ? next : JSON.stringify(next)),
    async replace(next) {
      const stamp = await fs.stat(file), temporary = file + ".next";
      await fs.writeFile(temporary, JSON.stringify(next)); await fs.rename(temporary, file); await fs.utimes(file, stamp.atime, stamp.mtime);
    } };
}

test("overlapping displays and later refreshes reuse one unchanged receipt with independent public results", async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), secondStat = deferred();
  f.control.afterRead = async () => { entered.resolve(); await release.promise; };
  const first = f.read(); await entered.promise;
  f.control.afterStat = () => secondStat.resolve();
  const second = f.read(); await secondStat.promise;
  release.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b); assert.notEqual(a, b);
  assert.equal(JSON.stringify(a).includes("Synthetic raw"), false);
  a.pendingMessageIds.length = 0; a.recoveryPolicyMemory.channel.id = "changed by caller";
  assert.equal(b.recoveryPolicyMemory.channel.id, "channel-one");
  for (let i = 0; i < 3; i++) assert.deepEqual(await f.read(), b);
  assert.equal(f.counts.opens, 1); assert.equal(f.counts.reads, 1); assert.equal(f.counts.closes, 1);
  assert.equal(f.counts.allocatedReadBytes, 65537);
  const displayCounts = { displayCalls: 5, fileOpens: f.counts.opens, fileReads: f.counts.reads,
    bytesRead: f.counts.bytes, allocatedReadBytes: f.counts.allocatedReadBytes, metadataChecks: f.counts.stats,
    scope: "Synthetic unchanged activity receipt; not production time or retained heap" };
  for (let i = 0; i < 5; i++) await f.fresh();
  assert.equal(f.counts.opens, 6, "control/monitor reader never uses display retention");
  t.diagnostic(JSON.stringify({ display: displayCounts, baseline: { calls: 5, fileOpens: f.counts.opens - displayCounts.fileOpens,
    fileReads: f.counts.reads - displayCounts.fileReads, bytesRead: f.counts.bytes - displayCounts.bytesRead,
    allocatedReadBytes: f.counts.allocatedReadBytes - displayCounts.allocatedReadBytes } }));
});

test("cached failure history is filtered against each caller's clock including future entries and clock reversal", async t => {
  const f = await fixture(t);
  const failure = offset => ({ at: new Date(f.time + offset).toISOString(), error: "rate_limit", recovery: "transient", privateText: "drop this" });
  await f.write({ ...f.value, event: "StopFailure", phase: "error", failure: { error: "rate_limit", recovery: "blocked" },
    recentFailures: [failure(-130000), failure(-100000), failure(-80000), failure(-60000), failure(-40000), failure(-20000), failure(10000)] });
  for (const offset of [0, 20000, 140000, -50000, 0]) {
    f.control.now = f.time + offset;
    assert.deepEqual(await f.read(), await f.fresh(), `clock offset ${offset}`);
  }
  assert.equal(f.counts.opens, 6, "one display read plus five uncached controls");
  assert.equal((await f.read()).recentFailures.length, 5);
  assert.equal((await f.read()).failure.recovery, "blocked");
});

test("run, terminal, session and native discovery identities cannot reuse another observation", async t => {
  const f = await fixture(t);
  assert.ok(await f.read());
  for (const field of ["id", "runId", "nativeSessionId"]) assert.equal(await f.read({ ...f.record, [field]: randomUUID() }), null);
  assert.equal(await f.read({ ...f.record, agentType: "antigravity" }), null);
  assert.ok(await f.read());
  await f.write({ ...f.value, source: "codex_hook", event: "UserPromptSubmit" });
  const discovering = { ...f.record, agentType: "codex", nativeSessionId: null, candidateSessionId: null };
  assert.ok(await f.read(discovering));
  assert.equal(await f.read({ ...discovering, previousNativeSessionIds: [f.value.sessionId] }), null);
  assert.ok(await f.read(discovering));
  assert.equal(await f.read({ ...f.record, homeDirectory: path.join(f.base, "missing-home") }), null);
});

test("same-size atomic replacement and changes during read cannot seed a stale display cache", async t => {
  const f = await fixture(t); assert.equal((await f.read()).tool, "Read");
  const oldSize = (await fs.stat(f.file)).size;
  await f.replace({ ...f.value, tool: "Edit" }); assert.equal((await fs.stat(f.file)).size, oldSize);
  assert.equal((await f.read()).tool, "Edit"); assert.equal(f.counts.opens, 2);
  await f.replace(f.value);
  // Replace after the Windows handle is closed but before the display's second
  // version check; renaming an open handle tests OS sharing, not cache admission.
  f.control.afterClose = async () => { f.control.afterClose = null; await f.replace({ ...f.value, tool: "Glob" }); };
  assert.equal((await f.read()).tool, "Read");
  assert.equal((await f.read()).tool, "Glob"); assert.equal(f.counts.opens, 4);
  assert.equal((await f.read()).tool, "Glob"); assert.equal(f.counts.opens, 4);
});

test("failed and unknown metadata, invalid JSON, oversized receipts and missing files never keep old success", async t => {
  const f = await fixture(t); assert.ok(await f.read());
  for (const state of ["failed", "unknown"]) {
    f.control.metadata = state;
    const before = f.counts.opens; assert.ok(await f.read()); assert.ok(await f.read()); assert.equal(f.counts.opens, before + 2);
  }
  f.control.metadata = "known";
  f.control.readError = true; assert.equal(await f.read(), null);
  f.control.readError = false; assert.ok(await f.read());
  await f.write("not JSON"); assert.equal(await f.read(), null); assert.equal(await f.read(), null);
  await f.write(" ".repeat(65537)); assert.equal(await f.read(), null);
  await fs.unlink(f.file);
  const opens = f.counts.opens;
  assert.equal(await f.read(), null);
  assert.equal(f.counts.opens, opens);
  await f.write(f.value); assert.ok(await f.read());
  assert.equal(f.counts.reads, f.counts.closes);
});

test("display retention is bounded and unusually large public projections remain uncached", async t => {
  const f = await fixture(t), records = [];
  // Separate home paths exercise the capacity limit; reused-home identity
  // changes are covered above.
  const display = createTerminalActivityDisplayReader();
  for (let i = 0; i < 257; i++) {
    const home = path.join(f.base, String(i)); await fs.mkdir(home);
    const record = { ...f.record, homeDirectory: home }, file = path.join(home, "bridge-activity.json");
    await fs.writeFile(file, JSON.stringify(f.value)); records.push({ record, file });
    assert.ok(await display(record, f.deps));
  }
  const first = records[0];
  const open = fs.open; let opened = false;
  fs.open = async function(file, ...args) { if (String(file) === first.file) opened = true; return open.call(this, file, ...args); };
  syncBuiltinESMExports();
  try { assert.ok(await display(first.record, f.deps)); assert.equal(opened, true, "oldest display entry evicted"); }
  finally { fs.open = open; syncBuiltinESMExports(); }
  const large = { ...f.value, recoveryPolicyMemory: { restriction: "x".repeat(9000) } };
  await f.write(large); const before = f.counts.opens;
  assert.deepEqual(await f.read(), await f.fresh()); await f.read(); assert.equal(f.counts.opens, before + 3);
});
