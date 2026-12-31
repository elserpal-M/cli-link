import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { startCodexInboxMonitor } from "../src/terminals.mjs";

async function fixture(t, { recover = false, legacy = false, windows = 1 } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-idle-inbox-"));
  const root = path.join(base, "store"), project = "idle-inbox", homeDirectory = path.join(base, "home");
  let clock = Date.parse("2026-11-11T00:00:00Z");
  const record = { schemaVersion: 1, project, id: randomUUID(), runId: randomUUID(), agentId: "idle-cli",
    agentType: "codex", nativeSessionId: randomUUID(), status: "running", autoReceive: true, recover,
    runnerPid: 101, cliPid: 102, revision: 1, history: [], requests: [], homeDirectory, cwd: base,
    launchRequestedAt: new Date(clock - 10000).toISOString(), lastHeartbeatAt: new Date(clock).toISOString(),
    recoverySettings: { intervalSeconds: 1, maxMinutes: 0 } };
  const recordFile = path.join(root, ".runtime", "terminals", project, record.id + ".json");
  const workflowFile = path.join(root, project, "workflow-state.json");
  await fs.mkdir(path.dirname(recordFile), { recursive: true });
  await fs.mkdir(path.dirname(workflowFile), { recursive: true }); await fs.mkdir(homeDirectory);
  await fs.writeFile(recordFile, JSON.stringify(record));
  const records = [record];
  for (let index = 1; index < windows; index++) {
    const other = { ...record, id: randomUUID(), runId: randomUUID(), agentId: "idle-cli-" + index,
      nativeSessionId: randomUUID(), homeDirectory: path.join(base, "home-" + index) };
    await fs.mkdir(other.homeDirectory);
    await fs.writeFile(path.join(path.dirname(recordFile), other.id + ".json"), JSON.stringify(other));
    records.push(other);
  }
  const state = { schemaVersion: 2, revision: 0, agents: [], tasks: [], messages: [], packets: [] };
  if (!legacy) await fs.writeFile(workflowFile, JSON.stringify(state));
  const original = { readFile: fs.readFile, lstat: fs.lstat };
  const counts = { workflowReads: 0, alive: 0, activity: 0, native: 0, sends: 0 };
  const control = { activity: null, alive: true, statFailure: false, afterRead: null, onSend: null };
  const sent = [];
  fs.readFile = async (...args) => {
    const workflow = String(args[0]) === workflowFile;
    if (workflow) counts.workflowReads++;
    const value = await original.readFile(...args);
    if (workflow && control.afterRead) await control.afterRead();
    return value;
  };
  fs.lstat = async (...args) => {
    if (String(args[0]) === workflowFile && control.statFailure)
      throw Object.assign(new Error("Synthetic metadata failure"), { code: "EACCES" });
    return original.lstat(...args);
  };
  syncBuiltinESMExports();
  const deps = { now: () => clock,
    isAlive: () => { counts.alive++; return control.alive; },
    readProcessStartTimes: async () => [],
    readActivity: async () => { counts.activity++; return control.activity; },
    readCodexTurn: async () => { counts.native++; return { id: "turn-current", status: recover ? "inProgress" : "completed" }; },
    codexQueueAvailable: true,
    queueCodexMessage: async (record, content) => {
      counts.sends++; sent.push({ agentId: record.agentId, content });
      await control.onSend?.(record); return { state: "queued" };
    } };
  let tick, monitor;
  const start = () => {
    const timer = t.mock.method(globalThis, "setInterval", (callback, interval) => {
      assert.equal(interval, 3000); tick = callback; return { unref() {} };
    });
    monitor = startCodexInboxMonitor(root, deps); timer.mock.restore();
  };
  start();
  t.after(async () => {
    await monitor.close(); Object.assign(fs, original); syncBuiltinESMExports();
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.match(path.basename(base), /^cli-link-idle-inbox-/);
    await fs.rm(base, { recursive: true, force: true });
  });
  const read = () => original.readFile(recordFile, "utf8").then(JSON.parse);
  const patch = async value => fs.writeFile(recordFile, JSON.stringify({ ...await read(), ...value }));
  const writeState = async ({ preserveMtime = false } = {}) => {
    const previous = preserveMtime ? await fs.stat(workflowFile) : null;
    const temporary = workflowFile + "." + randomUUID();
    await fs.writeFile(temporary, JSON.stringify(state)); await fs.rename(temporary, workflowFile);
    if (previous) await fs.utimes(workflowFile, previous.atime, previous.mtime);
  };
  return { root, project, record, records, sent, recordFile, workflowFile, state, counts, control, read, patch, writeState,
    tick: async () => { clock += 3000; await tick(); }, restart: async () => { await monitor.close(); start(); },
    message: id => ({ id, project, toAgentId: record.agentId, fromAgentId: "controller", kind: "handoff",
      taskId: null, status: "unread", createdAt: new Date(clock).toISOString(), body: "Synthetic mailbox message" }) };
}

test("an unchanged empty inbox skips only workflow reads and keeps native recovery and activity checks", async t => {
  const f = await fixture(t, { recover: true });
  await f.tick();
  assert.equal(f.counts.workflowReads, 1);
  const before = { ...f.counts };
  await f.tick(); await f.tick();
  assert.equal(f.counts.workflowReads, 1);
  assert.equal(f.counts.native, before.native + 2);
  assert.ok(f.counts.alive > before.alive); assert.ok(f.counts.activity > before.activity);
  assert.equal(f.counts.sends, 0);
  assert.equal((await f.read()).codexRecovery.state, "running");
});

test("new messages invalidate an idle observation and uncertain receipts are not resent", async t => {
  const f = await fixture(t);
  await f.tick(); await f.tick(); assert.equal(f.counts.workflowReads, 1);
  f.state.messages.push(f.message("message-one")); await f.writeState({ preserveMtime: true });
  await f.tick(); assert.equal(f.counts.sends, 1); assert.equal(f.counts.workflowReads, 2);
  const saved = await f.read();
  assert.equal(saved.codexInbox.deliveries["message:message-one"], "queued");
  saved.codexInbox.deliveries["message:message-one"] = "unconfirmed";
  await f.patch({ codexInbox: saved.codexInbox });
  await f.tick(); await f.tick();
  assert.equal(f.counts.sends, 1); assert.equal(f.counts.workflowReads, 2, "a receipt change reselects current metadata without decoding unchanged history");
  f.state.messages[0].status = "acked"; await f.writeState(); await f.tick();
  assert.deepEqual((await f.read()).codexInbox.deliveries, {});
  assert.equal(f.counts.sends, 1);
});

test("an empty monitor inbox avoids delivery locks until work, a hold or an outstanding receipt is visible", async t => {
  const f = await fixture(t);
  let locks = 0;
  const mkdir = fs.mkdir;
  fs.mkdir = async (file, ...args) => {
    if (String(file).endsWith(".recovery.lock") || String(file) === path.join(path.dirname(f.recordFile), ".lock")) locks++;
    return mkdir(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.mkdir = mkdir; syncBuiltinESMExports(); });
  await f.tick(); assert.ok(locks >= 2);
  locks = 0;
  const activity = f.counts.activity;
  await f.tick(); assert.equal(locks, 0); assert.ok(f.counts.activity > activity);
  f.control.activity = { phase: "needs_input" };
  await f.tick(); assert.ok(locks >= 2); assert.equal(f.counts.sends, 0);
  locks = 0;
  await f.tick(); assert.equal(locks, 0);
  f.control.activity = { phase: "error" };
  await f.tick(); assert.ok(locks >= 2); assert.equal(f.counts.sends, 0);
  f.control.activity = null;
  await f.tick(); locks = 0;
  f.state.messages.push(f.message("after-idle")); await f.writeState(); await f.tick();
  assert.ok(locks >= 2); assert.equal(f.counts.sends, 1);
  const { codexInbox } = await f.read();
  codexInbox.deliveries["message:after-idle"] = "unconfirmed";
  await f.patch({ codexInbox }); await f.tick();
  locks = 0; await f.tick(); assert.ok(locks >= 2); assert.equal(f.counts.sends, 1);
});

test("same-sized atomic workflow replacement with preserved mtime invalidates the idle result", async t => {
  const f = await fixture(t);
  f.state.messages.push({ ...f.message("message-one"), toAgentId: "else-cli" }); await f.writeState();
  await f.tick(); await f.tick(); assert.equal(f.counts.workflowReads, 1);
  const size = (await fs.stat(f.workflowFile)).size;
  f.state.messages[0].toAgentId = "idle-cli"; await f.writeState({ preserveMtime: true });
  assert.equal((await fs.stat(f.workflowFile)).size, size);
  await f.tick(); assert.equal(f.counts.sends, 1); assert.equal(f.counts.workflowReads, 2);
});

test("changed window identity or receipts reselect unchanged metadata with fresh process and activity gates", async t => {
  for (const field of ["runId", "nativeSessionId", "revision", "runnerPid", "cliPid", "codexInbox"])
    await t.test(field, async t => {
      const f = await fixture(t); await f.tick(); await f.tick();
      const changes = { runId: randomUUID(), nativeSessionId: randomUUID(), revision: 2, runnerPid: 201, cliPid: 202,
        codexInbox: { runId: f.record.runId, deliveries: { "message:old-one": "unconfirmed" } } };
      const before = { ...f.counts };
      await f.patch({ [field]: changes[field] }); await f.tick();
      assert.equal(f.counts.workflowReads, 1); assert.equal(f.counts.sends, 0);
      assert.ok(f.counts.alive > before.alive); assert.ok(f.counts.activity > before.activity);
    });
});

test("permission, interruption and process-exit gates remain fresh after an idle observation", async t => {
  const f = await fixture(t); await f.tick();
  for (const activity of [{ phase: "needs_input" }, { phase: "working", event: "Interrupt" }]) {
    f.control.activity = activity; await f.tick();
    assert.equal(f.counts.workflowReads, 1); assert.equal(f.counts.sends, 0);
  }
  const before = { ...f.counts };
  f.control.activity = null; await f.tick(); assert.equal(f.counts.workflowReads, 1);
  f.control.alive = false; await f.tick(); assert.equal(f.counts.workflowReads, 1);
  f.control.alive = true; await f.tick(); assert.equal(f.counts.workflowReads, 1);
  assert.ok(f.counts.alive > before.alive); assert.ok(f.counts.activity > before.activity);
  assert.equal(f.counts.sends, 0);
});

test("legacy storage and unreadable metadata never reuse an idle observation", async t => {
  await t.test("legacy", async t => {
    const f = await fixture(t, { legacy: true }); await f.tick(); await f.tick();
    assert.equal(f.counts.workflowReads, 2); assert.equal(f.counts.sends, 0);
  });
  await t.test("metadata failure", async t => {
    const f = await fixture(t); await f.tick(); f.control.statFailure = true;
    await f.tick(); await f.tick();
    assert.equal(f.counts.workflowReads, 3); assert.equal(f.counts.sends, 0);
  });
});

test("a workflow change during a read is observed next pass and cannot seed stale idle reuse", async t => {
  const f = await fixture(t);
  f.control.afterRead = async () => {
    f.control.afterRead = null;
    f.state.messages.push(f.message("message-raced")); await f.writeState();
  };
  await f.tick(); assert.equal(f.counts.sends, 0);
  await f.tick(); assert.equal(f.counts.sends, 1); assert.equal(f.counts.workflowReads, 2);
});

test("restarting a monitor rechecks native gates while compact workflow metadata remains file-verified", async t => {
  const f = await fixture(t); await f.tick(); await f.tick(); assert.equal(f.counts.workflowReads, 1);
  const before = { ...f.counts };
  await f.restart(); await f.tick(); assert.equal(f.counts.workflowReads, 1);
  assert.ok(f.counts.alive > before.alive); assert.ok(f.counts.activity > before.activity);
  f.state.messages.push(f.message("after-restart")); await f.writeState(); await f.tick();
  assert.equal(f.counts.workflowReads, 2); assert.equal(f.counts.sends, 1);
});

test("six live windows share one workflow read while each receives its own task, instruction and message", async t => {
  const f = await fixture(t, { windows: 6 });
  for (const [index, record] of f.records.entries()) {
    f.state.tasks.push({ id: "task-" + index, project: f.project, status: index % 2 ? "in_progress" : "pending",
      kind: "research", priority: 3, createdAt: new Date().toISOString(), revision: 2, attempts: index % 2,
      maxAttempts: 2, workflowId: "workflow-" + index, targetAgentId: record.agentId, assignedAgentId: record.agentId,
      execution: { agentId: record.agentId, attempt: 1 },
      instructions: [{ requestId: "instruction-" + index, status: "queued", body: "PRIVATE_INSTRUCTION" }],
      goal: "PRIVATE_GOAL", lastResult: { summary: "PRIVATE_RESULT" } });
    f.state.messages.push({ ...f.message("message-" + index), toAgentId: record.agentId, body: "PRIVATE_MAIL" });
  }
  f.state.packets.push({ body: "PRIVATE_PACKET" });
  await f.writeState(); await f.tick();
  assert.equal(f.counts.workflowReads, 1); assert.equal(f.sent.length, 6);
  for (const [index, record] of f.records.entries()) {
    const notice = f.sent.find(item => item.agentId === record.agentId);
    assert.ok(notice); assert.match(notice.content, new RegExp("message-" + index));
    assert.match(notice.content, new RegExp("task-" + index));
    assert.doesNotMatch(notice.content, /PRIVATE_/);
    for (let other = 0; other < 6; other++) if (other !== index)
      assert.doesNotMatch(notice.content, new RegExp("(?:task|message)-" + other));
  }
  await f.tick();
  assert.equal(f.counts.workflowReads, 1, "a new pass releases its raw bytes and reuses only compact file-verified metadata");
  await f.tick(); assert.equal(f.counts.workflowReads, 1, "existing empty-inbox reuse still applies");
  assert.equal(f.sent.length, 6, "receipts prevent duplicate delivery");
});

test("a change between windows refreshes the shared observation before later delivery", async t => {
  const f = await fixture(t, { windows: 6 });
  const order = [...f.records].sort((a, b) => a.id.localeCompare(b.id));
  f.state.messages.push({ ...f.message("first-message"), toAgentId: order[0].agentId });
  await f.writeState();
  f.control.onSend = async record => {
    assert.equal(record.agentId, order[0].agentId);
    f.control.onSend = null;
    f.state.messages.push({ ...f.message("later-message"), toAgentId: order.at(-1).agentId });
    await f.writeState({ preserveMtime: true });
  };
  await f.tick();
  assert.equal(f.counts.workflowReads, 2);
  assert.deepEqual(f.sent.map(item => item.agentId), [order[0].agentId, order.at(-1).agentId]);
  assert.match(f.sent.at(-1).content, /later-message/);
  await f.tick(); assert.equal(f.sent.length, 2);
});

test("six windows do not share a workflow observation when its generation cannot be read", async t => {
  const f = await fixture(t, { windows: 6 }); f.control.statFailure = true;
  await f.tick(); assert.equal(f.counts.workflowReads, 6);
  await f.tick(); assert.equal(f.counts.workflowReads, 12); assert.equal(f.counts.sends, 0);
});
