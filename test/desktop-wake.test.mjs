import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { registerAgent, createTask, claimTask, updateTask, getTask, readMessages, acknowledgeMessage, sendMessage, notifySessionRecovery } from "../src/workflow.mjs";
import { configureDesktopWake, configureDesktopWakeFromMcp, listDesktopWake, desktopDisplayOwners, deliverDesktopResults, reconcileDesktopLifecycle,
  readDesktopDelivery, startDesktopWakeMonitor } from "../src/desktop-wake.mjs";
import { connectCodexApp, desktopCallerThreadId, discoverCodexAppContext } from "../src/codex-app-client.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-wake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "wake", agentId = "desktop-owner", worker = "claude-worker";
  for (const [id, type, runtime] of [[agentId, "codex", "desktop"], [worker, "claude", "external"], ["other-desktop", "codex", "desktop"]])
    await registerAgent(root, { project, agentId: id, agentType: type, runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "PRIVATE_PIPE", nodePath: "PRIVATE_NODE", serverPath: "PRIVATE_ADAPTER" };
  const f = { root, project, agentId, worker, context, state: "idle", sends: [], connections: 0, onRead: null, failSend: false };
  f.connectApp = async (target = context) => {
    f.connections++;
    return { readThread: async () => { await f.onRead?.(); return { id: target.threadId, title: "Synthetic Desktop", state: f.state }; },
      send: async text => { f.sends.push(text); if (f.failSend) throw new Error("PRIVATE_ERROR"); }, close: async () => {} };
  };
  f.configure = async (enabled = true, extra = {}) => {
    const previous = (await listDesktopWake(root, project))[0];
    return configureDesktopWake(root, { project, agentId, enabled, expectedRevision: previous?.revision ?? 0, ...extra },
      { context, connectApp: f.connectApp });
  };
  f.create = async (taskId, overrides = {}) => {
    const task = await createTask(root, { project, taskId, title: taskId, goal: "Synthetic wakeup test only", replyToAgentId: agentId,
      targetAgentId: worker, maxAttempts: 3, ...overrides });
    return claimTask(root, { project, taskId, agentId: overrides.targetAgentId || worker, expectedRevision: task.revision });
  };
  f.finish = async (taskId, status = "completed") => {
    const task = await getTask(root, project, taskId);
    return (await updateTask(root, { project, taskId, agentId: task.assignedAgentId, sender: "claude", expectedRevision: task.revision,
      status, summary: "Synthetic result", verification: "No model or external action" })).task;
  };
  f.pump = (extra = {}) => deliverDesktopResults(root, { project, agentId }, { connectApp: f.connectApp, retryMs: 0, ...extra });
  f.messages = taskId => readMessages(root, { project, taskId, toAgentId: agentId, includeBroadcast: false });
  return f;
}

test("display grouping freshly reads only an existing duplicate thread's exact owner", async t => {
  const f = await fixture(t), threadId = f.context.threadId;
  const file = path.join(f.root, ".runtime", "desktop-wake", ".targets", threadId + ".json");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const a = { project: "wake", agentId: "a", threadId }, b = { project: "other", agentId: "b", threadId };
  const owner = value => JSON.stringify({ schemaVersion: 1, ...value, privateExtra: "PRIVATE_CONTEXT" });
  await writeFile(file, owner(a));
  assert.deepEqual(await desktopDisplayOwners(f.root, [a]), []);
  assert.deepEqual(await desktopDisplayOwners(f.root, [a, b]), [a]);
  assert.equal(await readFile(file, "utf8"), owner(a), "display lookup does not migrate or rewrite bindings");
  await writeFile(file, owner(b));
  assert.deepEqual(await desktopDisplayOwners(f.root, [a, b]), [b]);
  await writeFile(file, owner({ ...a, agentId: "missing" }));
  assert.deepEqual(await desktopDisplayOwners(f.root, [a, b]), []);
  await fs.unlink(file);
  assert.deepEqual(await desktopDisplayOwners(f.root, [a, b]), []);
});

test("each empty result discovery reads workflow state once without retaining it between passes", async t => {
  const f = await fixture(t); await f.configure();
  const statePath = path.join(f.root, f.project, "workflow-state.json"), originalRead = fs.readFile;
  let reads = 0;
  fs.readFile = async (file, ...args) => {
    if (file === statePath) reads++;
    return originalRead(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const connections = f.connections;
    assert.equal((await f.pump()).state, "ready"); assert.equal(reads, 1);
    assert.equal((await f.pump()).state, "ready"); assert.equal(reads, 2);
    assert.equal(f.connections, connections); assert.equal(f.sends.length, 0);
    await sendMessage(f.root, { project: f.project, fromAgentId: f.worker, toAgentId: f.agentId,
      kind: "status", body: "New synthetic message after an empty pass" });
    assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
  } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("one discovery snapshot preserves priority ordering and the ten-result batch limit", async t => {
  const f = await fixture(t); await f.configure();
  for (let index = 0; index < 12; index++) {
    await f.create(`batch-${index}`, { priority: index < 10 ? 1 : 2 }); await f.finish(`batch-${index}`);
  }
  const statePath = path.join(f.root, f.project, "workflow-state.json"), originalRead = fs.readFile;
  let reads = 0, appReads = 0;
  fs.readFile = async (file, ...args) => {
    if (file === statePath) reads++;
    return originalRead(file, ...args);
  };
  f.onRead = () => { if (++appReads === 1) assert.equal(reads, 1, "all initial candidates share one workflow read"); };
  syncBuiltinESMExports();
  try {
    f.state = "active";
    const busy = await f.pump(); assert.equal(busy.state, "waiting_for_desktop"); assert.equal(busy.pendingCount, 10);
    assert.equal(f.sends.length, 0);
    f.state = "idle"; reads = 0; appReads = 0;
    assert.equal((await f.pump()).state, "sent");
    assert.deepEqual([...f.sends[0].matchAll(/^Task (batch-\d+):/gm)].map(match => match[1]),
      ["batch-10", "batch-11", ...Array.from({ length: 8 }, (_, index) => `batch-${index}`)]);
    assert.equal(reads, 2, "only discovery and the final transaction need full reads, ownership uses the checked metadata projection");
    reads = 0; appReads = 0;
    assert.equal((await f.pump()).state, "sent");
    assert.deepEqual([...f.sends[1].matchAll(/^Task (batch-\d+):/gm)].map(match => match[1]), ["batch-8", "batch-9"]);
    await f.pump(); assert.equal(f.sends.length, 2);
  } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("a failed discovery releases its lock and the next pass reads newly committed results", async t => {
  const f = await fixture(t); await f.configure();
  const statePath = path.join(f.root, f.project, "workflow-state.json"), originalRead = fs.readFile;
  let failOnce = true;
  fs.readFile = async (file, ...args) => {
    if (file === statePath && failOnce) { failOnce = false; throw Object.assign(new Error("Synthetic read failure"), { code: "EIO" }); }
    return originalRead(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.pump(), { code: "EIO" }); assert.equal(f.sends.length, 0);
    await f.create("after-error"); await f.finish("after-error");
    assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
    assert.match(f.sends[0], /Task after-error: completed/);
    await f.pump(); assert.equal(f.sends.length, 1);
  } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("session migration wakes only its current controller once per durable state without completing work", async t => {
  const f = await fixture(t); await f.configure();
  const task = await f.create("migrating");
  const oldThread = randomUUID(), selectedThread = randomUUID();
  for (const id of [oldThread, selectedThread]) await registerAgent(f.root, { project: f.project, agentId: `codex-desktop-${id}`, agentType: "codex", runtime: "desktop" });
  for (let index = 0; index < 101; index++) await sendMessage(f.root, { project: f.project, fromAgentId: "bridge-coordinator",
    toAgentId: f.agentId, kind: "status", body: "Existing public progress" });
  const record = { project: f.project, id: randomUUID(), launchTaskId: task.id,
    desktopSources: [{ threadId: oldThread }, { threadId: selectedThread }], desktopSource: { threadId: selectedThread },
    sessionRecovery: { requestId: randomUUID(), state: "continued", fromSessionId: randomUUID(), toSessionId: randomUUID(), claim: { id: task.id, attempts: 1 } } };
  const ids = await notifySessionRecovery(f.root, record);
  assert.equal(ids.length, 1); assert.deepEqual(await notifySessionRecovery(f.root, record), []);
  assert.deepEqual(await readMessages(f.root, { project: f.project, toAgentId: "other-desktop" }), []);
  for (const id of [oldThread, selectedThread]) assert.deepEqual(await readMessages(f.root, { project: f.project, toAgentId: `codex-desktop-${id}` }), []);
  f.state = "active"; assert.equal((await f.pump()).state, "waiting_for_desktop"); assert.equal(f.sends.length, 0);
  f.state = "idle"; assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /CLI session recovery continued/); assert.doesNotMatch(f.sends[0], /Task migrating: completed/);
  assert.equal((await getTask(f.root, f.project, task.id)).status, "in_progress");
  await f.pump(); assert.equal(f.sends.length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId, messageIds: ids }))[0].status, "unread");
  record.sessionRecovery.state = "failed"; await notifySessionRecovery(f.root, record); f.failSend = true;
  assert.equal((await f.pump()).state, "uncertain"); await f.pump(); assert.equal(f.sends.length, 2);
});

test("taskless recovery uses only its selected Desktop and a cleared task reply does not fall back to history", async t => {
  const f = await fixture(t), selected = randomUUID(), historical = randomUUID();
  for (const id of [selected, historical]) await registerAgent(f.root, { project: f.project, agentId: `codex-desktop-${id}`, agentType: "codex", runtime: "desktop" });
  const record = { project: f.project, id: randomUUID(), desktopSource: { threadId: selected },
    desktopSources: [{ threadId: historical }, { threadId: selected }],
    sessionRecovery: { requestId: randomUUID(), state: "continued", fromSessionId: randomUUID() } };
  assert.equal((await notifySessionRecovery(f.root, record)).length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: `codex-desktop-${historical}` })).length, 0);
  const task = await f.create("unowned", { replyToAgentId: null });
  record.launchTaskId = task.id; record.sessionRecovery.requestId = randomUUID();
  assert.deepEqual(await notifySessionRecovery(f.root, record), []);
  delete record.launchTaskId; record.desktopSource = null;
  assert.deepEqual(await notifySessionRecovery(f.root, record), []);
});

for (const transferAtRead of [0, 2]) test(`recovery notices stay as history after reply transfer at read ${transferAtRead}`, async t => {
  const f = await fixture(t); await f.configure();
  const task = await f.create("recovery-transfer");
  const record = { project: f.project, id: randomUUID(), launchTaskId: task.id,
    sessionRecovery: { requestId: randomUUID(), state: "continued", fromSessionId: randomUUID() } };
  const ids = await notifySessionRecovery(f.root, record);
  const transfer = async () => {
    const current = await getTask(f.root, f.project, task.id);
    await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: current.revision, replyToAgentId: "other-desktop" });
  };
  let reads = 0;
  if (!transferAtRead) await transfer();
  else f.onRead = async () => { if (++reads === transferAtRead) await transfer(); };
  assert.equal((await f.pump()).state, "ready"); assert.equal(f.sends.length, 0);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId, messageIds: ids }))[0].status, "unread");
  assert.deepEqual(await readMessages(f.root, { project: f.project, toAgentId: f.agentId, messageIds: ids, excludeStaleReplyNotices: true }), []);
  const newIds = await notifySessionRecovery(f.root, record);
  assert.equal(newIds.length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: "other-desktop", messageIds: newIds }))[0].event, "session_recovery");
  const saved = JSON.parse(await readFile(path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json"), "utf8"));
  assert.equal(saved.deliveries[`notice:${ids[0]}`], undefined);
});

test("enabling is not held back by a failed background scan", async t => {
  const f = await fixture(t);
  const options = [], connect = f.connectApp;
  f.connectApp = async (context, opts) => { options.push(opts); return connect(); };
  await f.configure(true);
  assert.equal(options[0]?.scanBackoffMs, 0);
});

test("previously delivered recovery notices cannot hide a later notice behind a mailbox page", async t => {
  const f = await fixture(t); await f.configure();
  const file = path.join(f.root, ".runtime/desktop-wake", f.project, `${f.agentId}.json`);
  const binding = JSON.parse(await readFile(file, "utf8"));
  for (let index = 0; index < 100; index++) {
    const message = await sendMessage(f.root, { project: f.project, fromAgentId: "bridge-recovery", toAgentId: f.agentId,
      kind: "status", event: "session_recovery", body: "Previously delivered recovery notice" });
    binding.deliveries[`notice:${message.id}`] = { state: "sent" };
  }
  await writeFile(file, JSON.stringify(binding));
  const task = await f.create("later-migration");
  const fresh = await notifySessionRecovery(f.root, { project: f.project, id: randomUUID(), launchTaskId: task.id,
    sessionRecovery: { requestId: randomUUID(), state: "continued", fromSessionId: randomUUID() } });
  assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], new RegExp(fresh[0]));
});

test("an idle controller receives one result; a busy controller spends no new turn", async t => {
  const f = await fixture(t);
  await f.configure();
  await f.create("first");
  await f.finish("first");
  f.state = "active";
  assert.equal((await f.pump()).state, "waiting_for_desktop");
  assert.equal(f.sends.length, 0);
  f.state = "idle";
  assert.equal((await f.pump()).state, "sent");
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /Task first: completed/);
  assert.ok((await f.messages("first")).length, "delivery must not acknowledge the receiver's messages");
  await f.finish("first");
  await f.pump();
  assert.equal(f.sends.length, 1, "review summary updates must not wake the controller again");
});

test("connections preserve identity, hide runtime details, and reject stale configuration writes", async t => {
  const f = await fixture(t);
  await assert.rejects(configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 0 }),
    { code: "desktop_connection_required" });
  const bound = await f.configure();
  assert.equal(bound.threadId, f.context.threadId);
  assert.doesNotMatch(JSON.stringify(await listDesktopWake(f.root, f.project)), /PRIVATE|pipePath|serverPath|nodePath/);
  await assert.rejects(f.configure(false, { expectedRevision: 0 }), { code: "desktop_wake_revision_conflict" });
  await assert.rejects(configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 1 },
    { context: { ...f.context, threadId: "22222222-2222-4222-8222-222222222222" }, connectApp: f.connectApp }),
    { code: "desktop_target_mismatch" });
  await assert.rejects(f.configure(true, { agentId: f.worker, expectedRevision: 0 }), { code: "desktop_agent_required" });
});

test("ready-for-review and final completion each wake once within the same attempt", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("reviewed");
  await f.finish("reviewed", "awaiting_review");
  await f.pump();
  assert.match(f.sends[0], /Task reviewed: awaiting_review \(attempt 1\)/);
  await f.finish("reviewed");
  await f.pump();
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1], /Task reviewed: completed \(attempt 1\)/);
  await f.finish("reviewed");
  await f.pump();
  assert.equal(f.sends.length, 2);
});

test("skipped historical, paused, self-owned and other-controller results never generate a turn", async t => {
  const f = await fixture(t);
  await f.create("old"); await f.finish("old");
  await configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: true, skipUnread: true, expectedRevision: 0 },
    { context: f.context, connectApp: f.connectApp });
  await f.create("other", { replyToAgentId: "other-desktop" }); await f.finish("other");
  await f.create("self", { targetAgentId: f.agentId }); await f.finish("self");
  await f.pump(); assert.equal(f.sends.length, 0);
  await f.configure(false);
  await f.create("paused"); await f.finish("paused");
  const before = f.connections;
  await f.pump(); assert.equal(f.connections, before);
  await configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: true, skipUnread: true, expectedRevision: 2 },
    { context: f.context, connectApp: f.connectApp });
  await f.pump();
  assert.equal(f.sends.length, 0, "reenabling with skipUnread does not replay results from the pause");
});

test("already acknowledged results and non-result broadcasts do not wake Desktop", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("read"); await f.finish("read");
  for (const message of await f.messages("read")) await acknowledgeMessage(f.root, { project: f.project, agentId: f.agentId, messageId: message.id });
  await sendMessage(f.root, { project: f.project, fromAgentId: f.worker, body: "A broadcast is not a result receipt." });
  await f.pump(); assert.equal(f.sends.length, 0);
});

test("old progress messages cannot hide a final receipt behind a page limit", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("paged");
  for (let i = 0; i < 110; i++) await sendMessage(f.root, { project: f.project, taskId: "paged", fromAgentId: f.worker,
    toAgentId: f.agentId, kind: "status", body: `Synthetic progress ${i}` });
  await f.finish("paged");
  await f.pump(); assert.equal(f.sends.length, 1);
});

test("blocked work can wake the controller, and a later attempt has its own receipt", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("retry"); const blocked = await f.finish("retry", "blocked");
  await f.pump(); assert.match(f.sends[0], /blocked \(attempt 1\)/);
  const reset = await updateTask(f.root, { project: f.project, taskId: "retry", expectedRevision: blocked.revision, status: "pending" });
  await claimTask(f.root, { project: f.project, taskId: "retry", agentId: f.worker, expectedRevision: reset.task.revision });
  await f.finish("retry"); await f.pump();
  assert.equal(f.sends.length, 2); assert.match(f.sends[1], /completed \(attempt 2\)/);
});

test("work blocked before any executor claimed it still wakes its controller, but not work reserved to the controller", async t => {
  const f = await fixture(t); await f.configure();
  for (const [taskId, targetAgentId, dispatchBlocked] of [["unclaimed", f.worker, true], ["released", undefined, true],
    ["self-reserved", f.agentId, true], ["self-parked", undefined, false]]) {
    const task = await createTask(f.root, { project: f.project, taskId, title: taskId, goal: "Synthetic wakeup test only",
      replyToAgentId: f.agentId, ...(targetAgentId ? { targetAgentId } : {}) });
    await updateTask(f.root, { project: f.project, taskId, expectedRevision: task.revision, status: "blocked", needsInput: true,
      dispatchBlocked, summary: "Synthetic window never started" });
  }
  await f.pump();
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /unclaimed/); assert.match(f.sends[0], /released/);
  assert.doesNotMatch(f.sends[0], /self-reserved/, "work the controller would execute itself is not its result");
  assert.doesNotMatch(f.sends[0], /self-parked/, "a block the controller made on its own unassigned task is not a result");
  // The controller reopens the task; a second window fails the same way and spends no attempt either.
  let task = await getTask(f.root, f.project, "released");
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", expectedRevision: task.revision, status: "pending" }));
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", expectedRevision: task.revision, status: "blocked", needsInput: true,
    dispatchBlocked: true, summary: "Synthetic second window never started" }));
  assert.deepEqual([task.attempts, task.dispatchBlocks], [0, 2]);
  await f.pump();
  assert.equal(f.sends.length, 2, "each block before a claim is its own result");
  assert.match(f.sends[1], /released/); assert.doesNotMatch(f.sends[1], /unclaimed/);
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", expectedRevision: task.revision, nextAction: "Synthetic note" }));
  await f.pump();
  assert.equal(f.sends.length, 2, "a note on the blocked task is not a new result");
  // After a worker returns it, a block the controller makes itself is still not a result.
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", expectedRevision: task.revision, status: "pending" }));
  task = await claimTask(f.root, { project: f.project, taskId: "released", agentId: f.worker, expectedRevision: task.revision });
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", agentId: f.worker, expectedRevision: task.revision, status: "pending" }));
  ({ task } = await updateTask(f.root, { project: f.project, taskId: "released", expectedRevision: task.revision, status: "blocked", needsInput: true,
    summary: "Synthetic controller hold" }));
  assert.deepEqual([task.assignedAgentId, task.attempts, task.dispatchBlocked], [null, 1, false]);
  await f.pump();
  assert.equal(f.sends.length, 2, "an earlier block before a claim does not make the controller's own block a result");
});

test("two listeners and a lost response never duplicate a chargeable continuation", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("once"); await f.finish("once");
  f.failSend = true;
  await Promise.all([f.pump(), f.pump()]);
  assert.equal(f.sends.length, 1);
  assert.equal((await f.pump()).state, "uncertain");
  assert.equal(f.sends.length, 1);
  const publicState = JSON.stringify(await listDesktopWake(f.root, f.project));
  assert.doesNotMatch(publicState, /PRIVATE_ERROR|PRIVATE_PIPE/);
  const record = JSON.parse(await readFile(path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json"), "utf8"));
  assert.equal(record.deliveries["once:1:completed"].state, "uncertain");
});

test("explicit attempt resets preserve legacy receipts and wake each newly authorized execution", async t => {
  for (const state of ["historical", "sent", "sending", "uncertain"]) await t.test(state, async t => {
    const f = await fixture(t); await f.configure();
    await f.create("reset", { maxAttempts: 1 });
    let task = await f.finish("reset", "blocked");
    const file = path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json");
    const record = JSON.parse(await readFile(file, "utf8"));
    const legacy = { state, receiptId: "legacy-receipt" };
    record.deliveries["reset:1:blocked"] = legacy;
    await writeFile(file, JSON.stringify(record));
    await f.pump();
    assert.equal(f.sends.length, 0, "existing receipts must not replay after upgrading");
    for (let generation = 1; generation <= 2; generation++) {
      const reset = await updateTask(f.root, { project: f.project, taskId: task.id,
        expectedRevision: task.revision, status: "pending", resetAttempts: true });
      await claimTask(f.root, { project: f.project, taskId: task.id, agentId: f.worker, expectedRevision: reset.task.revision });
      task = await f.finish(task.id, "blocked");
      assert.equal(task.attempts, 1);
      assert.equal(task.attemptGeneration, generation);
      await f.pump(); await f.pump();
      assert.equal(f.sends.length, generation, "each explicit reset authorizes a distinct result notification");
      assert.match(f.sends.at(-1), /reset: blocked \(attempt 1\)/);
    }
    const persisted = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(persisted.deliveries["reset:1:blocked"], legacy);
  });
});

test("a budget reset during the status read cannot send the new result as the old generation", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("reset-during-read", { maxAttempts: 1 });
  const blocked = await f.finish("reset-during-read", "blocked");
  f.onRead = async () => {
    f.onRead = null;
    const reset = await updateTask(f.root, { project: f.project, taskId: blocked.id,
      expectedRevision: blocked.revision, status: "pending", resetAttempts: true });
    await claimTask(f.root, { project: f.project, taskId: blocked.id, agentId: f.worker, expectedRevision: reset.task.revision });
    await f.finish(blocked.id, "blocked");
  };
  await f.pump();
  assert.equal(f.sends.length, 0, "the pending snapshot belongs to the old execution");
  await f.pump(); await f.pump();
  assert.equal(f.sends.length, 1);
  const record = JSON.parse(await readFile(path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json"), "utf8"));
  assert.equal(record.deliveries["reset-during-read:1:blocked"], undefined);
  assert.equal(record.deliveries["reset-during-read:1:blocked:generation-1"].state, "sent");
});

test("same-task reconnection recovers pending results without replaying durable deliveries", async t => {
  const f = await fixture(t);
  let livePipe = f.context.pipePath;
  const mockConnect = f.connectApp;
  f.connectApp = async context => {
    if (context.pipePath !== livePipe) throw new Error("Synthetic stale endpoint");
    return mockConnect(context);
  };
  await f.configure();
  await f.create("before-restart"); await f.finish("before-restart"); await f.pump();
  livePipe = "FRESH_PRIVATE_PIPE";
  await f.create("after-restart"); await f.finish("after-restart");
  assert.equal((await f.pump()).state, "unavailable");
  assert.equal(f.sends.length, 1);
  const previous = (await listDesktopWake(f.root, f.project))[0];
  await configureDesktopWake(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: previous.revision },
    { context: { ...f.context, pipePath: livePipe }, connectApp: f.connectApp });
  await f.pump(); await f.pump();
  assert.equal(f.sends.length, 2);
  assert.match(f.sends[1], /after-restart: completed/);
  assert.doesNotMatch(f.sends[1], /before-restart/);
});

test("a task resumed during the app status read is no longer eligible for the old wakeup", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("moved"); const blocked = await f.finish("moved", "blocked");
  f.onRead = async () => {
    await updateTask(f.root, { project: f.project, taskId: "moved", expectedRevision: blocked.revision, status: "pending" });
    f.onRead = null;
  };
  await f.pump(); assert.equal(f.sends.length, 0);
});

test("host failure remains actionable and a paused connection can be saved without a working app", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("offline"); await f.finish("offline");
  f.onRead = async () => { throw new Error("PRIVATE_HOST_ERROR"); };
  assert.equal((await f.pump()).state, "unavailable");
  assert.equal((await f.configure(false)).state, "paused");
  assert.equal(f.sends.length, 0);
});

test("the local monitor dispatches a result without a model waiting loop", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("monitored");
  const monitor = startDesktopWakeMonitor(f.root, { intervalMs: 10, connectApp: f.connectApp });
  t.after(() => monitor.close());
  await f.finish("monitored");
  const deadline = Date.now() + 2000;
  while (!f.sends.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  await monitor.close();
  assert.equal(f.sends.length, 1);
});

test("target failures remain distinct and shutdown does not persist a connection failure", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("target"); await f.finish("target");
  f.onRead = async () => { throw Object.assign(new Error("unavailable"), { code: "desktop_target_unavailable" }); };
  assert.equal((await f.pump()).code, "desktop_target_unavailable");
  await f.configure(false);
  f.onRead = null; await f.configure();
  await f.create("shutdown"); await f.finish("shutdown");
  const controller = new AbortController();
  f.onRead = async () => { controller.abort(); throw new Error("closed"); };
  assert.equal((await f.pump({ signal: controller.signal })).state, "ready");
  assert.equal(f.sends.length, 0);
});

test("native CLI identity cannot bind a Desktop callback by inheriting its parent environment", async () => {
  await assert.rejects(discoverCodexAppContext({ CODEX_THREAD_ID: "11111111-1111-4111-8111-111111111111",
    CODEX_APP_TOOLS_PIPE_PATH: "fixture", KELIVO_BRIDGE_AGENT_ID: "terminal-claude-example" }), { code: "desktop_connection_required" });
  await assert.rejects(discoverCodexAppContext({}), { code: "desktop_connection_required" });
});

test("the dashboard and MCP inspect only activity following the exact notification in its receiving turn", async t => {
  const f = await fixture(t);
  const { threadId } = f.context, other = randomUUID(), preceding = randomUUID(), receiving = randomUUID(), later = randomUUID();
  const home = path.join(f.root, "desktop-home");
  await fs.mkdir(home);
  f.context.serverPath = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/fixture/server.mjs");
  const target = { project: f.project, agentId: f.agentId, threadId };
  await f.configure();
  assert.deepEqual(await readDesktopDelivery(f.root, target), { state: "none", turn: null });
  await f.create("delivery-check"); await f.finish("delivery-check");
  const connectApp = async () => ({ readThread: async () => ({ id: threadId, state: "idle", latestTurn: { id: preceding, status: "completed" } }),
    send: async prompt => f.sends.push(prompt), close: async () => {} });
  await f.pump({ connectApp });
  assert.equal(f.sends.length, 1);
  assert.equal((await readDesktopDelivery(f.root, target)).turn, null, "an older install without the history index remains unconfirmed");
  const stateFile = path.join(f.root, ".runtime/desktop-wake", f.project, f.agentId + ".json");
  const before = await readFile(stateFile, "utf8");
  const db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  try {
    db.exec(`CREATE TABLE thread_turns (thread_id, turn_id, status, completed_at, rollout_end_ordinal, final_agent_item_id, rollout_ordinal, PRIMARY KEY(thread_id,turn_id));
      CREATE INDEX turns_page ON thread_turns(thread_id,rollout_ordinal);
      CREATE TABLE thread_items (thread_id, turn_id, item_id, rollout_ordinal, item_type, created_at_ms, item_json, PRIMARY KEY(thread_id,turn_id,item_id));
      CREATE INDEX items_page ON thread_items(thread_id,rollout_ordinal);
      CREATE INDEX items_turn ON thread_items(thread_id,turn_id,rollout_ordinal);
      CREATE TABLE thread_history_projection_state (thread_id PRIMARY KEY, next_rollout_ordinal);`);
    const addTurn = db.prepare("INSERT INTO thread_turns VALUES (?,?,'completed',1700000002,?,NULL,?)");
    addTurn.run(threadId, preceding, 10, 1); addTurn.run(threadId, receiving, 300, 11); addTurn.run(threadId, later, 740, 410);
    addTurn.run(other, receiving, 300, 11);
    db.prepare("INSERT INTO thread_history_projection_state VALUES (?,451)").run(threadId);
    const item = (thread, turn, ordinal, type, payload) => db.prepare("INSERT INTO thread_items (thread_id,turn_id,item_id,rollout_ordinal,item_type,created_at_ms,item_json) VALUES (?,?,?,?,?,?,?)")
      .run(thread, turn, "item-" + ordinal, ordinal, type, 1700000000000 + ordinal, JSON.stringify({ type, ...payload }));
    const delegated = (text, from = threadId) => ({ name: "send_message_to_thread", namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${from}</source_thread_id>\n  <input>${text}</input>\n</codex_delegation>` });
    const exact = delegated(f.sends[0]);
    item(other, receiving, 21, "functionCallOutput", exact);
    item(threadId, receiving, 17, "agentMessage", { text: "PRIVATE earlier answer" });
    item(threadId, receiving, 18, "functionCallOutput", delegated(f.sends[0], other));
    item(threadId, receiving, 19, "functionCallOutput", delegated(f.sends[0].replace("Project: " + f.project, "Project: elsewhere")));
    item(threadId, receiving, 20, "functionCallOutput", delegated(f.sends[0].replace(/Delivery receipt: .+$/, "Delivery receipt: " + randomUUID())));
    item(threadId, later, 410, "agentMessage", { text: "PRIVATE manual continuation" });
    assert.equal((await readDesktopDelivery(f.root, target)).turn, null);
    item(threadId, receiving, 21, "functionCallOutput", exact);
    item(threadId, receiving, 22, "functionCallOutput", delegated("PRIVATE incoming instruction", other));
    item(threadId, receiving, 23, "agentMessage", { text: "  \n\t" });
    // Many later items must not hide a receipt directly after the anchored turn.
    for (let i = 500; i < 635; i++) item(threadId, later, i, "reasoning", {});
    const server = createDashboard({ root: f.root, project: "elsewhere", readOnly: true });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = new URL("/api/desktop-wake", `http://127.0.0.1:${server.address().port}`);
    url.search = new URLSearchParams(target).toString();
    const response = await fetch(url); assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.state, "sent");
    assert.deepEqual(receipt.turn, { id: receiving, status: "completed", activity: "none_recorded",
      receivedAt: new Date(1700000000021).toISOString(), completedAt: new Date(1700000002000).toISOString() });
    assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE|CLI Link root|\.sqlite|desktop-home/);
    url.searchParams.set("threadId", other); assert.equal((await fetch(url)).status, 404);
    url.searchParams.delete("threadId"); assert.equal((await fetch(url)).status, 400);
    const client = new Client({ name: "desktop-receipt-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
        env: { KELIVO_BRIDGE_ROOT: f.root } }));
      const call = args => client.callTool({ name: "cli_link_get_desktop_wake", arguments: args });
      assert.deepEqual((await call(target)).structuredContent.result, receipt);
      assert.equal((await call({ ...target, source: "direct", turnId: receiving })).structuredContent.result.turn.id, receiving);
      const selected = (await call({ ...target, source: "direct", turnId: receiving, itemId: "item-18" })).structuredContent.result.turn;
      assert.equal(selected.itemId, "item-18");
      assert.equal(selected.senderThreadId, other);
      assert.equal(selected.nextInputAt, new Date(1700000000019).toISOString());
      assert.equal((await call({ ...target, source: "direct", itemId: "item-18" })).isError, true);
      assert.equal((await call({ ...target, turnId: receiving })).isError, true);
      assert.equal((await call({ ...target, threadId: other })).isError, true);
      assert.equal((await call({ project: f.project })).structuredContent.result[0].threadId, threadId);
    } finally { await client.close(); }
    const activity = async () => (await readDesktopDelivery(f.root, target)).turn?.activity;
    db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=300");
    assert.equal(await activity(), "unconfirmed", "an incomplete projection cannot prove an empty turn");
    db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=636");
    db.prepare("UPDATE thread_turns SET status='inProgress' WHERE thread_id=? AND turn_id=?").run(threadId, receiving);
    assert.equal(await activity(), "unconfirmed", "a live turn can still produce output");
    db.prepare("UPDATE thread_turns SET status='completed' WHERE thread_id=? AND turn_id=?").run(threadId, receiving);
    item(threadId, receiving, 24, "futureItem", {});
    assert.equal(await activity(), "unconfirmed");
    item(threadId, receiving, 25, "mcpToolCall", { tool: "PRIVATE tool" });
    assert.equal(await activity(), "action");
    item(threadId, receiving, 26, "agentMessage", { text: "PRIVATE recorded answer" });
    assert.equal(await activity(), "reply");
    item(threadId, receiving, 27, "functionCallOutput", exact);
    assert.equal((await readDesktopDelivery(f.root, target)).turn, null, "two copies cannot identify one receipt");
    db.prepare("DELETE FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal>=24").run(threadId, receiving);
    for (let i = 40; i < 173; i++) item(threadId, receiving, i, "reasoning", {});
    assert.equal(await activity(), "unconfirmed", "a bounded page cannot prove inactivity past its end");
    assert.equal(await readFile(stateFile, "utf8"), before); assert.equal(f.sends.length, 1);

    // A later notification advances the binding's lastResultTurnId. Version
    // 108 deliveries lack the per-receipt anchor and must still be selectable.
    db.prepare("DELETE FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal>=40").run(threadId, receiving);
    const firstAt = Math.floor(Date.parse(receipt.at) / 1000);
    const setTime = db.prepare("UPDATE thread_turns SET completed_at=? WHERE thread_id=? AND turn_id=?");
    setTime.run(firstAt - 2, threadId, preceding); setTime.run(firstAt + 6, threadId, receiving);
    setTime.run(firstAt + 15, threadId, later);
    await f.create("next-delivery"); await f.finish("next-delivery");
    await f.pump({ connectApp: async () => ({ ...await connectApp(),
      readThread: async () => ({ id: threadId, state: "idle", latestTurn: { id: later, status: "completed" } }) }) });
    assert.equal(f.sends.length, 2);
    const afterSend = JSON.parse(await readFile(stateFile, "utf8"));
    const first = Object.values(afterSend.deliveries).find(row => row.receiptId === receipt.receiptId);
    assert.equal(first.sourceTurnId, preceding);
    delete first.sourceTurnId;
    await writeFile(stateFile, JSON.stringify(afterSend));
    const another = randomUUID(); addTurn.run(threadId, another, 760, 741);
    setTime.run(firstAt + 30, threadId, another);
    item(threadId, another, 742, "functionCallOutput", delegated(f.sends[1]));
    item(threadId, another, 743, "commandExecution", {});
    db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=761");
    const newest = await readDesktopDelivery(f.root, target);
    assert.equal(newest.previousReceiptId, receipt.receiptId); assert.equal(newest.turn.activity, "action");
    url.search = new URLSearchParams({ ...target, receiptId: newest.previousReceiptId }).toString();
    const firstAgain = await (await fetch(url)).json();
    assert.equal(firstAgain.turn.id, receiving); assert.equal(firstAgain.turn.activity, "none_recorded");
    assert.equal(firstAgain.previousReceiptId, null);
    url.searchParams.set("receiptId", randomUUID()); assert.equal((await fetch(url)).status, 404);
    // A direct chat message has a different sender. A later manual message
    // and self-originated bridge receipt cannot supply evidence for its turn.
    const direct = { ...target, source: "direct" };
    const checkDirect = () => readDesktopDelivery(f.root, direct);
    const latest = await checkDirect();
    assert.equal(latest.turn.id, receiving); assert.equal(latest.turn.activity, "none_recorded");
    assert.equal(latest.turn.clientError, undefined);
    const errorLog = new DatabaseSync(path.join(home, "logs_2.sqlite"));
    try {
      errorLog.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, thread_id, ts, ts_nanos, level, target, feedback_log_body)");
      const note = errorLog.prepare("INSERT INTO logs (thread_id, ts, ts_nanos, level, target, feedback_log_body) VALUES (?,1700000000,?,'ERROR','codex_core::util',?)");
      const diagnostic = id => `turn.id="${id}": OutputTextDelta without active item`;
      note.run(other, 24000000, diagnostic(receiving)); note.run(threadId, 25000000, diagnostic(later));
      note.run(threadId, 21999999, diagnostic(receiving));
      assert.equal((await checkDirect()).turn.clientError, undefined);
      note.run(threadId, 22000001, diagnostic(receiving));
      url.search = new URLSearchParams(direct).toString();
      const checked = await (await fetch(url)).json();
      assert.equal(checked.turn.clientError, "output_text_delta_without_active_item");
      assert.doesNotMatch(JSON.stringify(checked), /PRIVATE|feedback_log_body|\.sqlite/);
      url.searchParams.set("receiptId", newest.receiptId); assert.equal((await fetch(url)).status, 400);
      url.searchParams.delete("receiptId"); url.searchParams.set("threadId", other); assert.equal((await fetch(url)).status, 404);
      await t.test("a worked turn without a final reply can have a closing stream error", async () => {
        const worked = randomUUID();
        addTurn.run(threadId, worked, 759, 744); setTime.run(1700000000, threadId, worked);
        item(threadId, worked, 745, "functionCallOutput", delegated("PRIVATE instruction", other));
        item(threadId, worked, 746, "mcpToolCall", {});
        const read = async () => (await checkDirect()).turn;
        note.run(threadId, 860000000, diagnostic(worked));
        let result = await read();
        assert.equal(result.activity, "action"); assert.equal(result.finalReplyRecorded, false);
        assert.equal(result.previousDirectTurnId, receiving);
        const previousQuery = { ...direct, turnId: receiving };
        url.search = new URLSearchParams(previousQuery).toString();
        assert.equal((await (await fetch(url)).json()).turn.id, receiving);
        assert.equal((await readDesktopDelivery(f.root, { ...direct, turnId: later })).turn, null);
        assert.equal((await readDesktopDelivery(f.root, { ...direct, turnId: randomUUID() })).turn, null);
        url.searchParams.delete("source"); assert.equal((await fetch(url)).status, 400);
        assert.equal((await readDesktopDelivery(f.root, previousQuery)).turn.previousDirectTurnId, undefined);
        assert.equal(result.clientError, undefined, "old indexes do not establish when the tool finished");
        db.exec("ALTER TABLE thread_items ADD COLUMN completed_at_ms INTEGER");
        const endItem = db.prepare("UPDATE thread_items SET completed_at_ms=? WHERE thread_id=? AND turn_id=? AND rollout_ordinal=?");
        endItem.run(1700000000875, threadId, worked, 746);
        note.run(other, 877000000, diagnostic(worked)); note.run(threadId, 878000000, diagnostic(later));
        note.run(threadId, 875999999, diagnostic(worked));
        assert.equal((await read()).clientError, undefined, "an error during tool execution or the same millisecond is ambiguous");
        note.run(threadId, 890000000, diagnostic(worked));
        assert.equal((await read()).clientError, "output_text_delta_without_active_item");
        setTime.run(1700000001, threadId, worked);
        assert.equal((await read()).clientError, undefined, "an earlier second is not positive evidence of a closing error");
        setTime.run(1700000000, threadId, worked);
        item(threadId, worked, 747, "agentMessage", { text: "PRIVATE progress", phase: "commentary" });
        endItem.run(1700000000910, threadId, worked, 747);
        assert.equal((await read()).clientError, undefined, "later work supersedes the earlier error");
        note.run(threadId, 950000000, diagnostic(worked));
        item(threadId, later, 760, "agentMessage", { text: "PRIVATE manual reply", phase: "final_answer" });
        result = await read();
        assert.equal(result.id, worked); assert.equal(result.activity, "reply"); assert.equal(result.finalReplyRecorded, false);
        assert.equal(result.clientError, "output_text_delta_without_active_item"); assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
        const noDiagnosis = async () => {
          const row = await read();
          assert.equal(row.finalReplyRecorded, undefined); assert.equal(row.clientError, undefined);
        };
        const setStatus = db.prepare("UPDATE thread_turns SET status=?,final_agent_item_id=? WHERE thread_id=? AND turn_id=?");
        for (const status of ["inProgress", "failed", "interrupted"]) {
          setStatus.run(status, null, threadId, worked); await noDiagnosis();
        }
        setStatus.run("completed", "saved-final", threadId, worked); await noDiagnosis();
        setStatus.run("completed", null, threadId, worked);
        db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=759"); await noDiagnosis();
        db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=761");
        item(threadId, worked, 748, "agentMessage", { text: "PRIVATE unphased" }); await noDiagnosis();
        db.prepare("DELETE FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal=748").run(threadId, worked);
        item(threadId, worked, 749, "agentMessage", { text: "PRIVATE final", phase: "final_answer" }); await noDiagnosis();
      });
      await t.test("long turns retain the latest direct message, its closing error and previous turn", async () => {
        const previous = (await checkDirect()).turn.id, long = randomUUID();
        addTurn.run(threadId, long, 1100, 780);
        item(threadId, long, 781, "functionCallOutput", delegated("PRIVATE first instruction", other));
        item(threadId, long, 782, "functionCallOutput", delegated("PRIVATE later instruction", other));
        for (let i = 783; i < 1060; i++) item(threadId, long, i, "reasoning", {});
        item(threadId, long, 1060, "contextCompaction", {});
        item(threadId, long, 1061, "mcpToolCall", {});
        db.prepare("UPDATE thread_items SET completed_at_ms=created_at_ms WHERE thread_id=? AND turn_id=?").run(threadId, long);
        db.prepare("UPDATE thread_history_projection_state SET next_rollout_ordinal=1101 WHERE thread_id=?").run(threadId);
        errorLog.prepare("INSERT INTO logs (thread_id,ts,ts_nanos,level,target,feedback_log_body) VALUES (?,1700000002,1000000,'ERROR','codex_core::util',?)")
          .run(threadId, diagnostic(long));
        const result = (await checkDirect()).turn;
        assert.equal(result.id, long); assert.equal(result.receivedAt, new Date(1700000000782).toISOString());
        assert.equal(result.activity, "action"); assert.equal(result.finalReplyRecorded, false);
        assert.equal(result.clientError, "output_text_delta_without_active_item");
        assert.equal(result.previousDirectTurnId, previous);
        const exact = async () => (await readDesktopDelivery(f.root, { ...direct, turnId: long })).turn;
        assert.deepEqual(await exact(), result);
        item(threadId, long, 1062, "futureItem", {});
        const unknown = await exact(); assert.equal(unknown.clientError, undefined); assert.equal(unknown.finalReplyRecorded, undefined);
        for (let i = 0; i < 64; i++) {
          const turn = randomUUID(), start = 1101 + i * 3;
          addTurn.run(threadId, turn, start + 2, start);
          item(threadId, turn, start + 1, "userMessage", {});
        }
        assert.deepEqual(await checkDirect(), { source: "direct", state: "unconfirmed", turn: null });
        assert.equal((await exact()).id, long, "explicit history starts at the selected turn");
      });
      await t.test("each incoming message in one turn has an exact, bounded activity interval", async () => {
        const group = randomUUID(), secondSender = randomUUID();
        addTurn.run(threadId, group, 2020, 2000);
        item(threadId, group, 2001, "functionCallOutput", delegated("PRIVATE first", other));
        item(threadId, group, 2002, "functionCallOutput", delegated("PRIVATE second", secondSender));
        item(threadId, group, 2003, "commandExecution", {});
        item(threadId, group, 2004, "functionCallOutput", delegated("继续"));
        item(threadId, group, 2005, "agentMessage", { text: "PRIVATE later reply" });
        item(threadId, group, 2006, "functionCallOutput", delegated("PRIVATE third", other));
        item(threadId, group, 2007, "userMessage", {});
        item(threadId, group, 2008, "mcpToolCall", {});
        db.prepare("UPDATE thread_history_projection_state SET next_rollout_ordinal=? WHERE thread_id=?").run(2021, threadId);
        const exact = async itemId => (await readDesktopDelivery(f.root, { ...direct, turnId: group, itemId })).turn;
        const latest = await exact(undefined);
        assert.equal(latest.itemId, "item-2006"); assert.equal(latest.arrival, "after_tool_activity");
        assert.equal(latest.activity, "none_recorded", "the manual input owns the later tool");
        assert.equal(latest.nextInputAt, new Date(1700000002007).toISOString());
        assert.equal(latest.finalReplyRecorded, undefined);
        const middle = await exact(latest.previousDirectItemId);
        assert.equal(middle.itemId, "item-2002"); assert.equal(middle.senderThreadId, secondSender);
        assert.equal(middle.activity, "action", "the self-sent continuation owns the later reply");
        assert.equal(middle.nextInputAt, new Date(1700000002004).toISOString());
        const first = await exact(middle.previousDirectItemId);
        assert.equal(first.itemId, "item-2001"); assert.equal(first.arrival, "first_recorded_item");
        assert.equal(first.activity, "none_recorded"); assert.equal(first.previousDirectItemId, undefined);
        assert.equal(first.clientError, undefined); assert.doesNotMatch(JSON.stringify([first, middle, latest]), /PRIVATE/);
        assert.equal(await exact("item-2004"), null, "a self notification is not a direct receipt");
        assert.equal(await exact("item-22"), null, "a receipt from a different turn cannot be substituted");
        db.prepare("UPDATE thread_history_projection_state SET next_rollout_ordinal=? WHERE thread_id=?").run(2002, threadId);
        assert.equal((await exact("item-2001")).activity, "unconfirmed", "a partial projection cannot prove an empty interval");
      });
    } finally { errorLog.close(); }
    assert.equal(await readFile(stateFile, "utf8"), JSON.stringify(afterSend));
  } finally { db.close(); }
});

test("panel wakeup controls require same-origin authorization and cannot rebind a task", async t => {
  const f = await fixture(t); await f.configure();
  const service = { list: listDesktopWake, configure: (root, input) => configureDesktopWake(root, input, { connectApp: f.connectApp }), monitor: () => ({ close() {} }) };
  const server = createDashboard({ root: f.root, project: f.project, desktopWakeService: service });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(origin + "/api/session")).json();
  const post = (input, headers = {}) => fetch(origin + "/api/desktop-wake", { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken, ...headers }, body: JSON.stringify(input) });
  const input = { agentId: f.agentId, enabled: false, expectedRevision: 1 };
  assert.equal((await post(input, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await post({ ...input, threadId: "another-task" })).status, 400);
  assert.equal((await post(input)).status, 200);
  const response = await (await fetch(origin + "/api/desktop-wake")).json();
  assert.equal(response[0].state, "paused");
  assert.doesNotMatch(JSON.stringify(response), /PRIVATE|context|pipePath/);
});

test("read-only panels never start a wakeup monitor", async t => {
  const f = await fixture(t); let starts = 0;
  const server = createDashboard({ root: f.root, project: f.project, readOnly: true,
    desktopWakeService: { list: listDesktopWake, monitor: () => { starts++; return { close() {} }; } } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(starts, 0);
});

test("the app adapter checks paged archive membership and preserves the destination settings", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-app-adapter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fixtureFile = path.join(root, "app.json"), traceFile = path.join(root, "calls.jsonl");
  const serverPath = path.join(root, "app.mjs");
  const threadId = "11111111-1111-4111-8111-111111111111";
  await writeFile(serverPath, `
import { readFile, appendFile } from 'node:fs/promises';
import { Server } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/index.js"))};
import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/types.js"))};
const server = new Server({ name: 'synthetic-app', version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['read_thread', 'list_archived_threads', 'send_message_to_thread']
  .map(name => ({ name, inputSchema: { type: 'object' } })) }));
server.setRequestHandler(CallToolRequestSchema, async request => {
  // Match the installed App Tools contract; a permissive stub hid the idle failure.
  if (request.params.name === 'list_archived_threads' && request.params.arguments.limit > 50)
    return { isError: true, content: [{ type: 'text', text: 'limit must be <=50' }] };
  const data = JSON.parse(await readFile(process.env.CODEX_APP_TOOLS_PIPE_PATH, 'utf8'));
  await appendFile(${JSON.stringify(traceFile)}, JSON.stringify(request.params) + '\\n');
  const result = request.params.name === 'read_thread'
    ? { thread: { id: data.threadId, kind: 'codex', hostId: 'local', status: { type: data.state } } }
    : request.params.name === 'list_archived_threads'
    ? request.params.arguments.cursor ? { threads: data.archived ? [{ id: data.threadId }] : [], nextCursor: null }
      : { threads: [{ id: 'other-archived-task' }], nextCursor: 'page-two' }
    : { sent: true };
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
await server.connect(new StdioServerTransport());
`);
  const context = { threadId, serverPath, nodePath: process.execPath, pipePath: fixtureFile };
  await writeFile(fixtureFile, JSON.stringify({ threadId, state: "notLoaded", archived: true }));
  const app = await connectCodexApp(context);
  try {
    assert.equal((await app.readThread()).archived, true, "notLoaded alone does not mean an eligible idle task");
    await writeFile(fixtureFile, JSON.stringify({ threadId, state: "idle", archived: false }));
    assert.equal((await app.readThread()).archived, false);
    await app.send("Synthetic result");
    const calls = (await readFile(traceFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.equal(calls.filter(call => call.name === "list_archived_threads").length, 4);
    assert.ok(calls.every(call => call._meta["openai/threadId"] === threadId));
    assert.deepEqual(calls.at(-1).arguments, { threadId, prompt: "Synthetic result" });
  } finally { await app.close(); }
});

test("an archived target never receives a result even when it reports notLoaded", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("archived"); await f.finish("archived");
  const connectApp = async () => ({ readThread: async () => ({ state: "notLoaded", archived: true }),
    send: async text => f.sends.push(text), close: async () => {} });
  const state = await f.pump({ connectApp });
  assert.equal(state.state, "paused"); assert.equal(state.code, "desktop_archived");
  assert.equal(state.enabled, false); assert.equal(state.recovery.enabled, false);
  assert.equal(f.sends.length, 0);
});

test("a reply transfer during the final thread read notifies only the new recipient", async t => {
  const f = await fixture(t);
  await f.configure();
  const newSends = [], connectNew = async context => ({ readThread: async () => ({ id: context.threadId, state: "idle" }),
    send: async text => newSends.push(text), close: async () => {} });
  await configureDesktopWake(f.root, { project: f.project, agentId: "other-desktop", enabled: true, expectedRevision: 0 },
    { context: { ...f.context, threadId: "22222222-2222-4222-8222-222222222222" }, connectApp: connectNew });
  await f.create("moved");
  await f.finish("moved", "blocked");
  let reads = 0;
  f.onRead = async () => {
    if (++reads !== 2) return;
    const task = await getTask(f.root, f.project, "moved");
    await updateTask(f.root, { project: f.project, taskId: "moved", expectedRevision: task.revision, replyToAgentId: "other-desktop" });
  };
  assert.equal((await f.pump()).state, "ready");
  assert.equal(reads, 2);
  assert.equal(f.sends.length, 0, "the old controller is not woken for a transferred result");
  const previous = JSON.parse(await readFile(path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json"), "utf8"));
  assert.equal(previous.deliveries["moved:1:blocked"], undefined, "a transfer committed first leaves no old-recipient reservation");
  await deliverDesktopResults(f.root, { project: f.project, agentId: "other-desktop" }, { connectApp: connectNew });
  assert.equal(newSends.length, 1);
  assert.match(newSends[0], /Task moved: blocked/);
});

test("a reply transfer cannot commit between final validation and the durable sending reservation", async t => {
  const f = await fixture(t); await f.configure();
  await f.create("reserved"); const task = await f.finish("reserved", "blocked");
  const file = path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json");
  const workflowFile = path.join(f.root, f.project, "workflow-state.json");
  const workflowRevision = JSON.parse(await readFile(workflowFile, "utf8")).revision;
  const lockPath = path.join(f.root, f.project, ".workflow.lock");
  const originalRename = fs.rename, originalMkdir = fs.mkdir;
  let reachedReservation, allowReservation, reachedContention;
  const reservation = new Promise(resolve => { reachedReservation = resolve; });
  const mayPersist = new Promise(resolve => { allowReservation = resolve; });
  const contention = new Promise(resolve => { reachedContention = resolve; });
  let reserving = false, persisted = false, transferred = false, transfer, pumping;
  fs.rename = async (source, destination) => {
    if (destination === file && !reserving) {
      const record = JSON.parse(await readFile(source, "utf8"));
      if (record.deliveries["reserved:1:blocked"]?.state === "sending") {
        reserving = true;
        reachedReservation();
        await mayPersist;
        const result = await originalRename(source, destination);
        persisted = true;
        return result;
      }
    }
    return originalRename(source, destination);
  };
  fs.mkdir = async (...args) => {
    try { return await originalMkdir(...args); }
    catch (error) {
      if (args[0] === lockPath && reserving && !persisted && error.code === "EEXIST") reachedContention();
      throw error;
    }
  };
  syncBuiltinESMExports();
  try {
    pumping = f.pump({ connectApp: async context => {
      const app = await f.connectApp(context);
      return { ...app, send: async text => {
        assert.equal(persisted, true, "the sending receipt must already be durable");
        await transfer;
        assert.equal((await getTask(f.root, f.project, task.id)).replyToAgentId, "other-desktop",
          "the project lock must be released before the app call finishes");
        await app.send(text);
      } };
    } });
    await Promise.race([reservation, pumping]);
    assert.equal(reserving, true);
    transfer = updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision,
      replyToAgentId: "other-desktop" }).then(result => { transferred = true; return result; });
    await Promise.race([contention, transfer]);
    assert.equal(transferred, false, "a transfer attempted during reservation must wait for it to persist");
    const before = JSON.parse(await readFile(file, "utf8"));
    assert.equal(before.deliveries["reserved:1:blocked"], undefined);
    allowReservation();
    assert.equal((await pumping).state, "sent");
    await transfer;
    assert.equal(f.sends.length, 1, "a later transfer permits the one already-reserved old-recipient send");
    await f.pump();
    assert.equal(f.sends.length, 1);
    const after = JSON.parse(await readFile(file, "utf8"));
    assert.equal(after.deliveries["reserved:1:blocked"].state, "sent");
    assert.equal(JSON.parse(await readFile(workflowFile, "utf8")).revision, workflowRevision + 1,
      "reserving a wake receipt does not mutate workflow state");
  } finally {
    allowReservation();
    await Promise.allSettled([pumping, transfer]);
    fs.rename = originalRename;
    fs.mkdir = originalMkdir;
    syncBuiltinESMExports();
  }
});

test("a Desktop caller is identified only by its request metadata or command environment", () => {
  const thread = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
  assert.equal(desktopCallerThreadId({}, { "openai/threadId": thread }), thread);
  assert.equal(desktopCallerThreadId({}, { "x-codex-turn-metadata": JSON.stringify({ thread_id: thread }) }), thread);
  assert.equal(desktopCallerThreadId({}, { "x-codex-turn-metadata": { thread_id: thread } }), thread);
  assert.equal(desktopCallerThreadId({ CODEX_THREAD_ID: thread }), thread);
  assert.equal(desktopCallerThreadId({ CODEX_THREAD_ID: other }, { "openai/threadId": thread }), thread, "request metadata names the caller first");
  for (const metadata of [{}, { "x-codex-turn-metadata": "{not json" }, { "openai/threadId": "not-a-thread" }])
    assert.equal(desktopCallerThreadId({}, metadata), null);
  assert.equal(desktopCallerThreadId({ CODEX_THREAD_ID: thread, KELIVO_BRIDGE_AGENT_ID: "terminal-claude-example" }), null,
    "a native CLI window cannot inherit its Desktop parent's identity");
});

test("an MCP controller can resume saved Desktop connections across windows while still blocking workers, stale revisions and unbound targets", async t => {
  const f = await fixture(t), second = "22222222-2222-4222-8222-222222222222";
  await registerAgent(f.root, { project: f.project, agentId: "unbound-desktop", agentType: "codex", runtime: "desktop" });
  await f.configure(); await f.configure(false);
  await configureDesktopWake(f.root, { project: f.project, agentId: "other-desktop", enabled: false, expectedRevision: 0 },
    { context: { ...f.context, threadId: second } });
  const directory = path.join(f.root, ".runtime", "desktop-wake", f.project);
  const ownFile = path.join(directory, f.agentId + ".json"), otherFile = path.join(directory, "other-desktop.json");
  const ownBefore = await readFile(ownFile, "utf8"), otherBefore = await readFile(otherFile, "utf8");
  const used = [], connectApp = async (context, options) => { used.push(context); return f.connectApp(context, options); };
  const request = (metadata, input = {}, env = {}) => configureDesktopWakeFromMcp(f.root,
    { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 2, ...input }, { env, metadata, connectApp });
  const caller = { "openai/threadId": f.context.threadId };
  // Subordinate CLI workers, stale revisions, non-desktop agents, mismatched threadId, unbound agents and broken Codex App envs are still blocked.
  await assert.rejects(request(caller, {}, { KELIVO_BRIDGE_AGENT_ID: "terminal-claude-example" }), { code: "desktop_connection_required" });
  await assert.rejects(request(caller, { threadId: second }), { code: "desktop_target_mismatch" });
  await assert.rejects(request(caller, { expectedRevision: 1 }), { code: "desktop_wake_revision_conflict" });
  await assert.rejects(request(caller, { agentId: f.worker, expectedRevision: 0 }), { code: "desktop_connection_required" });
  await assert.rejects(request(caller, { agentId: "unbound-desktop", expectedRevision: 0 }), { code: "desktop_connection_required" });
  await assert.rejects(request(caller, {}, { CODEX_HOME: path.join(f.root, "no-app"), CODEX_APP_TOOLS_PIPE_PATH: "SYNTHETIC_PIPE" }),
    { code: "desktop_app_tools_missing" }, "a present but incomplete app environment is reported, not replaced by the saved pipe");
  assert.equal(used.length, 0, "no rejected request reaches the app");
  assert.equal(await readFile(ownFile, "utf8"), ownBefore); assert.equal(await readFile(otherFile, "utf8"), otherBefore);
  // External controller (e.g. Antigravity App without Codex thread metadata) can resume an already-bound Desktop chat using its saved connection.
  const crossResumed = await request({});
  assert.equal(crossResumed.enabled, true); assert.equal(crossResumed.revision, 3); assert.equal(crossResumed.threadId, f.context.threadId);
  assert.deepEqual(used, [f.context], "the saved connection is reconnected, never guessed");
  assert.equal(await readFile(otherFile, "utf8"), otherBefore);
  assert.doesNotMatch(JSON.stringify(crossResumed), /PRIVATE|pipePath|serverPath|nodePath/);
  // Another Codex Desktop chat can also enable other-desktop using other-desktop's own saved connection without overwriting it.
  const otherEnabled = await request(caller, { agentId: "other-desktop", expectedRevision: 1 });
  assert.equal(otherEnabled.enabled, true); assert.equal(otherEnabled.revision, 2); assert.equal(otherEnabled.threadId, second);
  assert.equal(used.at(-1).threadId, second);
  assert.equal((await configureDesktopWakeFromMcp(f.root, { project: f.project, agentId: f.agentId, enabled: false, expectedRevision: 3 },
    { env: {}, metadata: {} })).enabled, false, "pausing never needs an app connection");
  assert.equal((await request({ "x-codex-turn-metadata": JSON.stringify({ thread_id: f.context.threadId }) }, { expectedRevision: 4 })).revision, 5);
  await f.configure(false);
  assert.equal((await request({}, { expectedRevision: 6 }, { CODEX_THREAD_ID: f.context.threadId })).revision, 7);
  assert.equal(used.length, 4);
  assert.equal(f.sends.length, 0);
});

test("resuming through a saved connection keeps archive and manual pauses until requested again, and honors skipUnread", async t => {
  const f = await fixture(t), file = path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json");
  const reconcile = state => reconcileDesktopLifecycle(f.root, { project: f.project, agentId: f.agentId },
    { readDesktopLifecycle: async () => ({ state }) });
  const resume = (expectedRevision, extra = {}) => configureDesktopWakeFromMcp(f.root, { project: f.project, agentId: f.agentId, enabled: true,
    expectedRevision, ...extra }, { env: {}, metadata: { "openai/threadId": f.context.threadId }, connectApp: f.connectApp });
  await f.configure();
  const archived = (await reconcile("archived")).binding;
  assert.equal(archived.enabled, false); assert.equal(archived.recovery.enabled, false); assert.equal(archived.code, "desktop_archived");
  const connectArchived = async () => ({ readThread: async () => ({ id: f.context.threadId, state: "notLoaded", archived: true }),
    send: async text => f.sends.push(text), close: async () => {} });
  const beforeArchived = await readFile(file, "utf8");
  await assert.rejects(configureDesktopWakeFromMcp(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 2 },
    { env: {}, metadata: { "openai/threadId": f.context.threadId }, connectApp: connectArchived }), { code: "desktop_target_unavailable" });
  assert.equal(await readFile(file, "utf8"), beforeArchived, "an archived task cannot be resumed through its saved connection");
  const restored = (await reconcile("present")).binding;
  assert.equal(restored.enabled, false, "restoring history never restores result wakeup");
  assert.equal(restored.recovery.enabled, false); assert.equal(restored.revision, 3);
  await f.create("while-paused"); await f.finish("while-paused");
  assert.equal((await f.pump()).enabled, false); assert.equal(f.sends.length, 0);
  const again = await resume(3, { skipUnread: true });
  assert.equal(again.enabled, true); assert.equal(again.recovery.enabled, false, "resuming wakeup does not enable recovery");
  assert.equal((await f.pump()).state, "ready"); assert.equal(f.sends.length, 0, "results from the pause are historical when skipUnread=true");
  await f.create("after-resume"); await f.finish("after-resume");
  assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /Task after-resume: completed/); assert.doesNotMatch(f.sends[0], /while-paused/);
  await f.configure(false);
  await reconcile("archived"); await reconcile("present");
  await f.create("after-pause"); await f.finish("after-pause");
  assert.equal((await f.pump()).enabled, false);
  assert.equal(f.sends.length, 1, "a manual pause survives an archive and restore");
  assert.equal((await listDesktopWake(f.root, f.project))[0].enabled, false);
});
test("resuming through a saved connection never replays a sent or unconfirmed result", async t => {
  const f = await fixture(t), file = path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json");
  await f.configure();
  await f.create("delivered"); await f.finish("delivered");
  assert.equal((await f.pump()).state, "sent");
  await f.create("lost"); await f.finish("lost");
  f.failSend = true;
  assert.equal((await f.pump()).state, "uncertain");
  assert.equal(f.sends.length, 2);
  f.failSend = false;
  await f.configure(false);
  const revision = (await listDesktopWake(f.root, f.project))[0].revision;
  assert.equal((await configureDesktopWakeFromMcp(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: revision },
    { env: {}, metadata: { "openai/threadId": f.context.threadId }, connectApp: f.connectApp })).enabled, true);
  for (let index = 0; index < 2; index++) assert.equal((await f.pump()).code, "desktop_delivery_unconfirmed");
  assert.equal(f.sends.length, 2, "neither the sent nor the unconfirmed result is sent again");
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.deliveries["delivered:1:completed"].state, "sent");
  assert.equal(saved.deliveries["lost:1:completed"].state, "uncertain");
});

test("a resumed saved connection reconnects only through a pipe that answers for the same task", async t => {
  const f = await fixture(t), file = path.join(f.root, ".runtime", "desktop-wake", f.project, f.agentId + ".json");
  await f.configure(); await f.configure(false);
  let pipes = ["OTHER_PIPE"];
  const opened = [];
  const connect = async context => {
    opened.push(context.pipePath);
    // The saved endpoint went away with the previous app process.
    if (context.pipePath === f.context.pipePath) throw new Error("PRIVATE_ERROR");
    const id = context.pipePath === "FRESH_PIPE" ? f.context.threadId : "33333333-3333-4333-8333-333333333333";
    return { readThread: async () => ({ id, title: "Synthetic Desktop", state: "idle", archived: false }), send: async () => {}, close: async () => {} };
  };
  const connectApp = (context, options) => connectCodexApp(context, { ...options, findPipes: async () => pipes, connect });
  const resume = () => configureDesktopWakeFromMcp(f.root, { project: f.project, agentId: f.agentId, enabled: true, expectedRevision: 2 },
    { env: {}, metadata: { "openai/threadId": f.context.threadId }, connectApp });
  const before = await readFile(file, "utf8");
  await assert.rejects(resume(), { code: "desktop_connection_unavailable" });
  assert.ok(opened.includes("OTHER_PIPE"));
  assert.equal(await readFile(file, "utf8"), before, "a pipe for another task is never saved");
  pipes = ["OTHER_PIPE", "FRESH_PIPE"];
  const resumed = await resume();
  assert.equal(resumed.enabled, true); assert.equal(resumed.threadId, f.context.threadId);
  assert.doesNotMatch(JSON.stringify(resumed), /PIPE|PRIVATE|pipePath/);
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.threadId, f.context.threadId); assert.equal(saved.context.threadId, f.context.threadId);
  assert.equal(saved.context.pipePath, "FRESH_PIPE");
  assert.equal(f.sends.length, 0);
});
test("a refreshed or cross-window Bridge MCP process without App Tools variables resumes a saved Desktop connection safely", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-mcp-rebind-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = "wake", agentId = "desktop-owner", threadId = "11111111-1111-4111-8111-111111111111";
  const fixtureFile = path.join(root, "app.json"), traceFile = path.join(root, "calls.jsonl"), adapter = path.join(root, "app.mjs");
  const sdk = name => JSON.stringify(import.meta.resolve(`@modelcontextprotocol/sdk/${name}`));
  await writeFile(adapter, [
    `import { readFile, appendFile } from 'node:fs/promises';`,
    `import { Server } from ${sdk("server/index.js")};`,
    `import { StdioServerTransport } from ${sdk("server/stdio.js")};`,
    `import { ListToolsRequestSchema, CallToolRequestSchema } from ${sdk("types.js")};`,
    `const server = new Server({ name: 'synthetic-app', version: '1' }, { capabilities: { tools: {} } });`,
    `server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['read_thread', 'list_archived_threads', 'send_message_to_thread']`,
    `  .map(name => ({ name, inputSchema: { type: 'object' } })) }));`,
    `server.setRequestHandler(CallToolRequestSchema, async request => {`,
    `  const data = JSON.parse(await readFile(process.env.CODEX_APP_TOOLS_PIPE_PATH, 'utf8'));`,
    `  await appendFile(${JSON.stringify(traceFile)}, JSON.stringify(request.params) + String.fromCharCode(10));`,
    `  const result = request.params.name === 'read_thread'`,
    `    ? { thread: { id: data.threadId, title: 'Synthetic Desktop', kind: 'codex', hostId: 'local', status: { type: data.state } } }`,
    `    : request.params.name === 'list_archived_threads' ? { threads: [], nextCursor: null } : { sent: true };`,
    `  return { content: [{ type: 'text', text: JSON.stringify(result) }] };`,
    `});`,
    `await server.connect(new StdioServerTransport());`].join(String.fromCharCode(10)));
  await writeFile(fixtureFile, JSON.stringify({ threadId, state: "idle" }));
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: "unbound-owner", agentType: "codex", runtime: "desktop" });
  // The binding was saved through an earlier connection, before the MCP process refreshed.
  await configureDesktopWake(root, { project, agentId, enabled: false, expectedRevision: 0 },
    { context: { threadId, serverPath: adapter, nodePath: process.execPath, pipePath: fixtureFile } });
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:CODEX_|KELIVO_BRIDGE_)/i.test(name)));
  const client = new Client({ name: "bridge-rebind-test", version: "0.1.0" });
  const call = (args, meta) => client.callTool({ name: "cli_link_configure_desktop_wake",
    arguments: { project, agentId, enabled: true, expectedRevision: 1, ...args }, ...(meta ? { _meta: meta } : {}) });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
      env: { ...env, KELIVO_BRIDGE_ROOT: root } }));
    const unbound = await call({ agentId: "unbound-owner", expectedRevision: 0 });
    assert.equal(unbound.isError, true);
    assert.match(unbound.content[0].text, /^desktop_connection_required: .*CLI Link panel.*connect:desktop/);
    const mismatch = await call({ threadId: "22222222-2222-4222-8222-222222222222" });
    assert.equal(mismatch.isError, true); assert.equal(mismatch.content[0].text, "desktop_target_mismatch");
    // Cross-window controller without Desktop _meta can resume the already-bound Desktop chat safely.
    const resumed = await call({});
    assert.notEqual(resumed.isError, true, resumed.content[0]?.text);
    assert.equal(resumed.structuredContent.result.enabled, true); assert.equal(resumed.structuredContent.result.revision, 2);
    assert.equal(resumed.structuredContent.result.threadTitle, "Synthetic Desktop");
    assert.doesNotMatch(resumed.content[0].text, /pipePath|serverPath|nodePath|app[.]json|app[.]mjs/);
    const calls = (await readFile(traceFile, "utf8")).trim().split(String.fromCharCode(10)).map(line => JSON.parse(line));
    assert.deepEqual(calls.map(item => item.name), ["read_thread", "list_archived_threads"], "resuming reads status and sends nothing");
    assert.ok(calls.every(item => item._meta["openai/threadId"] === threadId));
  } finally { await client.close(); }
});
