import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { configureDesktopWake, deliverDesktopResults, listDesktopWake } from "../src/desktop-wake.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { startCodexInboxMonitor } from "../src/terminals.mjs";
import { atomicWrite } from "../src/store.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { registerAgent, createTask, claimTask, updateTask, getTask, sendMessage, acknowledgeMessage, invalidateWorkflowProjections } from "../src/workflow.mjs";
import { previewWorkDeletion, deleteWork } from "../src/work-deletion.mjs";

const nativeRead = fs.readFile, nativeRm = fs.rm, nativeRmdir = fs.rmdir, nativeLstat = fs.lstat;
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!await check()) { assert.ok(Date.now() < deadline, "monitor boundary was not reached"); await delay(5); }
  await nextTurn();
}

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-wake-round-"));
  const f = { base, root: path.join(base, "one"), otherRoot: path.join(base, "two"), now: Date.now(),
    bindings: [], timers: [], monitors: [], gates: [], reads: [], projects: new Set() };
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  const source = await nativeRead(sourceUrl, "utf8"), marker = "pending.delete(key)";
  assert.equal(source.split(marker).length, 2);
  const instrumented = path.join(base, "monitor.mjs");
  await fs.writeFile(instrumented, source.replace(marker, "(pending.delete(key), deps.passFinished(root, key))")
    .replace(/from (["'])\.\/([^"']+)\1/g, (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href)));
  const { startDesktopWakeMonitor } = await import(pathToFileURL(instrumented).href);
  f.gate = () => { const gate = Promise.withResolvers(); f.gates.push(gate); return gate; };
  t.mock.method(globalThis, "setInterval", (callback, milliseconds) => {
    assert.equal(milliseconds, 1000);
    const timer = { callback, cleared: false, unref() {} }; f.timers.push(timer); return timer;
  });
  t.mock.method(globalThis, "clearInterval", timer => { if (timer) timer.cleared = true; });
  fs.readFile = async (file, ...args) => {
    const key = path.resolve(file);
    if (key.startsWith(base + path.sep)) f.onRead?.(key);
    if (key.startsWith(base + path.sep) && path.basename(key) === "workflow-state.json") {
      f.reads.push(key); await f.beforeRead?.(key);
    }
    const result = await nativeRead(file, ...args);
    if (key.startsWith(base + path.sep) && path.basename(key) === "workflow-state.json") await f.afterRead?.(key, result);
    return result;
  };
  fs.lstat = async (file, ...args) => {
    const result = await nativeLstat(file, ...args), key = path.resolve(file);
    return key.startsWith(base + path.sep) && path.basename(key) === "workflow-state.json" && f.afterStat
      ? f.afterStat(key, result) : result;
  };
  for (const [method, remove] of Object.entries({ rm: nativeRm, rmdir: nativeRmdir })) fs[method] = async (file, ...args) => {
    const result = await remove(file, ...args);
    const key = path.resolve(file);
    const binding = f.bindings.find(item => key === item.file + ".lock" || key.startsWith(item.file + ".lock.release-"));
    if (binding) binding.releases++;
    return result;
  };
  syncBuiltinESMExports();
  f.connectApp = async context => {
    const b = f.bindings.find(item => item.context.threadId === context.threadId);
    assert.ok(b, "only synthetic targets are connected"); b.opens++;
    return {
      readThread: async () => { b.appReads++; await b.onRead?.(b.appReads); return structuredClone(b.thread); },
      send: async prompt => { b.sends.push(prompt); }, close: async () => { b.closes++; },
    };
  };
  f.deps = { connectApp: f.connectApp, now: () => f.now, pollMs: 0, retryMs: 0, env: {},
    passFinished(root, key) {
      const target = f.bindings.find(item => item.root === root && `${item.project}:${item.agentId}` === key);
      if (target) target.passes++;
    },
    readDesktopLifecycle: async id => {
      const b = f.bindings.find(item => item.context.threadId === id);
      assert.ok(b); b.lifecycleCalls++; return await b.lifecycle?.() ?? { state: "present" };
    } };
  f.saved = b => nativeRead(b.file, "utf8").then(JSON.parse);
  f.add = async (agentId, { project = "wake", root = f.root, enabled = true, recovery = false, active = false } = {}) => {
    const scope = root + ":" + project;
    if (!f.projects.has(scope)) {
      await registerAgent(root, { project, agentId: "worker", agentType: "codex", runtime: "external" }); f.projects.add(scope);
    }
    await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
    const context = { threadId: randomUUID(), pipePath: "SYNTHETIC_PIPE" };
    const b = { root, project, agentId, context, passes: 0, releases: 0, appReads: 0, lifecycleCalls: 0, opens: 0, closes: 0, sends: [],
      file: path.join(root, ".runtime", "desktop-wake", project, agentId + ".json"),
      thread: { id: context.threadId, title: "Synthetic target", state: active ? "active" : "idle",
        latestTurn: { id: randomUUID(), status: active ? "inProgress" : "completed" } } };
    f.bindings.push(b);
    await configureDesktopWake(root, { project, agentId, enabled, expectedRevision: 0 }, { ...f.deps, context });
    invalidateWorkflowProjections(root);
    const saved = await f.saved(b);
    saved.agentHeartbeatCheckedAt = new Date(f.now).toISOString();
    Object.assign(saved.recovery, { enabled: recovery, resumeGoal: false });
    await fs.writeFile(b.file, JSON.stringify(saved)); b.releases = 0; b.appReads = 0;
    return b;
  };
  f.start = (root = f.root) => {
    const monitor = startDesktopWakeMonitor(root, f.deps); f.monitors.push(monitor); return monitor;
  };
  f.tick = async (index = 0) => { f.timers[index].callback(); await nextTurn(); };
  f.done = (binding, pass = 1) => until(() => binding.passes >= pass);
  f.readCount = (b = { root: f.root, project: "wake" }) => f.reads.filter(file => file === path.join(b.root, b.project, "workflow-state.json")).length;
  f.message = b => sendMessage(b.root, { project: b.project, fromAgentId: "worker", toAgentId: b.agentId, kind: "status", body: "Synthetic message" });
  f.result = async (b, taskId, status = "completed") => {
    const task = await createTask(b.root, { project: b.project, taskId, title: taskId, goal: "Synthetic result",
      targetAgentId: "worker", replyToAgentId: b.agentId, maxAttempts: 1 });
    const claimed = await claimTask(b.root, { project: b.project, taskId, agentId: "worker", expectedRevision: task.revision });
    return updateTask(b.root, { project: b.project, taskId, expectedRevision: claimed.revision, status, summary: "Synthetic" });
  };
  t.after(async () => {
    for (const gate of f.gates) gate.resolve();
    try {
      await Promise.all(f.monitors.map(monitor => monitor.close()));
      assert.ok(f.timers.every(timer => timer.cleared));
      for (const b of f.bindings) {
        assert.equal(b.opens, b.closes, "all synthetic app connections close");
        await assert.rejects(fs.stat(b.file + ".lock"), { code: "ENOENT" });
      }
    } finally {
      fs.readFile = nativeRead; fs.rm = nativeRm; fs.rmdir = nativeRmdir; fs.lstat = nativeLstat; syncBuiltinESMExports();
      assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
      assert.equal((await fs.lstat(base)).isSymbolicLink(), false);
      await nativeRm(base, { recursive: true, force: true });
    }
  });
  return f;
}

test("snapshot reuses only the monitor's unchanged disabled views and sees changed bindings before the next pass", async t => {
  const f = await fixture(t);
  const disabled = await f.add("disabled", { enabled: false });
  const removed = await f.add("removed", { enabled: false });
  const active = await f.add("active", { recovery: true, active: true });
  const server = createDashboard({
    root: f.root, project: active.project,
    desktopWakeService: { list: listDesktopWake, monitor: () => f.start() },
    terminalService: {}, diagnosticsService: {}, scheduleService: {},
    updateService: { getStatus: () => ({ configured: false }), close() {} },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const read = async route => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + route);
    assert.equal(response.status, 200);
    return response.json();
  };
  const snapshot = () => read("/api/snapshot?includeTerminals=false&includePackets=false&includeTaskText=false&includeExecutionObservations=false");
  const reads = [];
  try {
    await f.done(active);
    f.onRead = file => reads.push(file);
    assert.equal((await snapshot()).desktopWake.length, 3);
    assert.equal(reads.includes(disabled.file), false);
    assert.equal(reads.includes(removed.file), false);
    assert.equal(reads.includes(active.file), true);

    reads.length = 0;
    await read("/api/desktop-wake");
    assert.equal(reads.includes(disabled.file), true);
    assert.equal(reads.includes(removed.file), true);

    const original = await f.saved(disabled);
    const added = path.join(path.dirname(disabled.file), "added.json");
    await Promise.all([
      atomicWrite(disabled.file, JSON.stringify({ ...original, revision: original.revision + 1,
        recovery: { ...original.recovery, enabled: true } })),
      nativeRm(removed.file),
      atomicWrite(added, JSON.stringify({ ...original, agentId: "added", threadId: randomUUID() })),
    ]);
    for (const result of await Promise.all([snapshot(), snapshot()])) {
      assert.deepEqual(result.desktopWake.map(binding => binding.agentId).sort(), ["active", "added", "disabled"]);
      const changed = result.desktopWake.find(binding => binding.agentId === "disabled");
      assert.equal(changed.recovery.enabled, true);
      assert.equal(changed.revision, original.revision + 1);
    }
  } finally {
    f.onRead = undefined;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await server.closeBackground();
    f.monitors.length = 0;
  }
});

test("panel, Desktop discovery and CLI inbox share a pending read and reuse unchanged metadata", { timeout: 10000 }, async t => {
  const f = await fixture(t), desktop = await f.add("desktop");
  const homeDirectory = path.join(f.base, "synthetic-cli-home"), record = {
    schemaVersion: 1, project: desktop.project, id: randomUUID(), runId: randomUUID(), agentId: "synthetic-cli",
    agentType: "codex", nativeSessionId: randomUUID(), status: "running", autoReceive: true, recover: false,
    runnerPid: 101, cliPid: 102, revision: 1, history: [], requests: [], homeDirectory, cwd: f.base,
    launchRequestedAt: new Date(f.now - 10000).toISOString(), lastHeartbeatAt: new Date(f.now).toISOString(),
  };
  const recordFile = path.join(f.root, ".runtime", "terminals", desktop.project, record.id + ".json");
  await fs.mkdir(path.dirname(recordFile), { recursive: true }); await fs.mkdir(homeDirectory);
  await fs.writeFile(recordFile, JSON.stringify(record));
  let cliSends = 0;
  const server = createDashboard({ root: f.root, project: desktop.project, readOnly: true,
    terminalService: {}, desktopWakeService: { list: listDesktopWake }, diagnosticsService: {}, scheduleService: {},
    updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const read = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/snapshot?includeTerminals=false&includePackets=false&includeTaskText=false&includeExecutionObservations=false`);
    assert.equal(response.status, 200); return response.json();
  };
  const started = f.gate(), held = f.gate();
  f.reads = [];
  f.afterRead = async () => { started.resolve(); await held.promise; };
  let panel, cliTick, inbox;
  try {
    panel = read(); await started.promise;
    let checks = 0;
    f.afterStat = (_file, value) => { checks++; return value; };
    f.start();
    inbox = startCodexInboxMonitor(f.root, { intervalMs: 1000, now: () => f.now,
      isAlive: () => true, readProcessStartTimes: async () => [], readActivity: async () => null,
      codexQueueAvailable: true, readCodexTurn: async () => ({ id: "synthetic-turn", status: "completed" }),
      queueCodexMessage: async () => { cliSends++; return { state: "queued" }; } });
    f.monitors.push(inbox);
    cliTick = f.timers[1].callback();
    // Both monitors inspect the generation and enter their projection read.
    await until(() => checks >= 4);
    held.resolve(); f.afterRead = null;
    const [snapshot] = await Promise.all([panel, cliTick]); await f.done(desktop);
    assert.deepEqual(snapshot.tasks, []);
    assert.equal(f.readCount(), 1, "the actual monitor paths share the panel's pending decode");
    await f.tick(0); await f.timers[1].callback(); await f.done(desktop, 2);
    await read();
    assert.equal(f.readCount(), 1, "later display/discovery reuse still checks unchanged metadata");
    assert.equal(cliSends, 0); assert.deepEqual(desktop.sends, []);
  } finally {
    held.resolve(); f.afterRead = null; f.afterStat = null;
    await Promise.allSettled([panel, cliTick]); await inbox?.close();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground();
  }
});

test("monitor rounds share an unchanged discovery without rereading its body", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
  b.lifecycle = () => gate.promise;
  f.reads = []; f.start();
  await f.done(a); assert.equal(f.readCount(), 1);
  gate.resolve(); await f.done(b); assert.equal(f.readCount(), 1, "second discovery joins after the first read settled");
  const locks = [a.releases, b.releases];
  await f.tick(); await f.done(a, 2); await f.done(b, 2);
  assert.deepEqual([a.releases, b.releases], locks);
  assert.equal(f.readCount(), 1); assert.deepEqual(a.sends.concat(b.sends), []);
});

test("a busy receiver avoids binding locks until retry and still notices mail withdrawn during the wait", async t => {
  const fixtureState = await fixture(t);
  fixtureState.deps.retryMs = 30000;
  const receiver = await fixtureState.add("busy", { active: true });
  const message = await fixtureState.message(receiver);
  fixtureState.start();
  await fixtureState.done(receiver);
  const releases = receiver.releases, reads = receiver.appReads;
  assert.equal((await fixtureState.saved(receiver)).observation.state, "waiting_for_desktop");
  fixtureState.now += 29000;
  await fixtureState.tick(); await fixtureState.done(receiver, 2);
  assert.equal(receiver.releases, releases);
  assert.equal(receiver.appReads, reads);
  await acknowledgeMessage(receiver.root, { project: receiver.project, agentId: receiver.agentId, messageId: message.id });
  await fixtureState.tick(); await fixtureState.done(receiver, 3);
  assert.equal((await fixtureState.saved(receiver)).observation.state, "ready");
  await fixtureState.message(receiver);
  await fixtureState.tick(); await fixtureState.done(receiver, 4);
  assert.equal((await fixtureState.saved(receiver)).observation.state, "waiting_for_desktop");
  receiver.thread.state = "idle";
  receiver.thread.latestTurn.status = "completed";
  fixtureState.now += 30000;
  await fixtureState.tick(); await fixtureState.done(receiver, 5);
  assert.equal(receiver.sends.length, 1);
});

for (const state of ["sending", "uncertain"]) {
  test("idle receipts avoid locks without replaying a " + state + " result", async context => {
    const monitor = await fixture(context), receiver = await monitor.add("receiver");
    await monitor.result(receiver, "old-result");
    const current = await monitor.saved(receiver);
    const receipt = { state, receiptId: randomUUID(), at: new Date(monitor.now).toISOString() };
    current.deliveries["old-result:1:completed"] = receipt;
    current.observation = { state: "uncertain", code: "desktop_delivery_unconfirmed", pendingCount: 1 };
    await fs.writeFile(receiver.file, JSON.stringify(current));
    monitor.start(); await monitor.done(receiver);
    const saved = await monitor.saved(receiver), releases = receiver.releases;
    assert.equal(saved.observation.pendingCount, 0);
    assert.equal(saved.observation.code, "desktop_delivery_unconfirmed");
    await monitor.tick(); await monitor.done(receiver, 2);
    assert.equal(receiver.releases, releases);
    assert.equal(receiver.appReads, 0);
    await monitor.result(receiver, "fresh-result");
    await monitor.tick(); await monitor.done(receiver, 3);
    await monitor.tick(); await monitor.done(receiver, 4);
    assert.equal(receiver.sends.length, 1);
    assert.match(receiver.sends[0], /fresh-result/);
    assert.doesNotMatch(receiver.sends[0], /old-result/);
    const latest = await monitor.saved(receiver);
    assert.deepEqual(latest.deliveries["old-result:1:completed"], receipt);
    assert.equal(latest.observation.state, "uncertain");
    latest.deliveries["old-result:1:completed"].state = "sent";
    await fs.writeFile(receiver.file, JSON.stringify(latest));
    await monitor.tick(); await monitor.done(receiver, 5);
    assert.equal((await monitor.saved(receiver)).observation.state, "ready");
  });
}

test("idle receipts respect a message hold, new results and legacy migration", async context => {
  const monitor = await fixture(context), receiver = await monitor.add("held");
  const current = await monitor.saved(receiver);
  current.messageWakeHold = { code: "desktop_message_loop_paused", at: new Date(monitor.now).toISOString() };
  current.observation = { state: "waiting_for_user", code: "desktop_attention_required", pendingCount: 0 };
  current.deliveries["old:1:completed"] = { state: "uncertain" };
  await fs.writeFile(receiver.file, JSON.stringify(current));
  monitor.start(); await monitor.done(receiver);
  assert.equal((await monitor.saved(receiver)).observation.code, current.messageWakeHold.code);
  const releases = receiver.releases, message = await monitor.message(receiver);
  await monitor.tick(); await monitor.done(receiver, 2);
  assert.equal(receiver.releases, releases);
  assert.equal(receiver.appReads, 0);
  await monitor.result(receiver, "held-result");
  await monitor.tick(); await monitor.done(receiver, 3);
  await monitor.tick(); await monitor.done(receiver, 4);
  assert.equal(receiver.sends.length, 1);
  assert.match(receiver.sends[0], /held-result/);
  assert.ok(!receiver.sends[0].includes(message.id));
  const held = await monitor.saved(receiver);
  assert.deepEqual(held.messageWakeHold, current.messageWakeHold);
  delete held.messageWakeVersion;
  await fs.writeFile(receiver.file, JSON.stringify(held));
  await monitor.tick(); await monitor.done(receiver, 5);
  const migrated = await monitor.saved(receiver);
  assert.equal(migrated.messageWakeHold, undefined);
  assert.equal(migrated.observation.state, "uncertain");
  assert.equal(migrated.deliveries["message:" + message.id].state, "historical");
  assert.equal(receiver.sends.length, 1);
});

for (const state of ["sending", "uncertain"]) {
  test("unchanged turn avoids repeated observation writes for state " + state, async context => {
    const monitor = await fixture(context), receiver = await monitor.add("waiting");
    await monitor.result(receiver, "old");
    await monitor.result(receiver, "new");
    const binding = await monitor.saved(receiver);
    binding.lastResultTurnId = receiver.thread.latestTurn.id;
    const receipt = { state, receiptId: randomUUID(), at: new Date(monitor.now).toISOString() };
    binding.deliveries["old:1:completed"] = receipt;
    await fs.writeFile(receiver.file, JSON.stringify(binding));
    monitor.start(); await monitor.done(receiver);
    const waiting = await monitor.saved(receiver);
    assert.equal(waiting.observation.pendingCount, 1);
    assert.equal(waiting.observation.code, "desktop_delivery_unconfirmed");
    const reads = receiver.appReads;
    monitor.now += 29999;
    await monitor.tick(); await monitor.done(receiver, 2);
    assert.equal(receiver.appReads, reads + 1);
    assert.deepEqual(await monitor.saved(receiver), waiting);
    monitor.now++;
    await monitor.tick(); await monitor.done(receiver, 3);
    assert.equal((await monitor.saved(receiver)).observation.checkedAt, new Date(monitor.now).toISOString());
    await monitor.result(receiver, "later");
    monitor.now += 1000;
    await monitor.tick(); await monitor.done(receiver, 4);
    assert.equal((await monitor.saved(receiver)).observation.pendingCount, 2);
    assert.equal(receiver.sends.length, 0);
    receiver.thread.latestTurn.id = randomUUID();
    monitor.now += 1000;
    await monitor.tick(); await monitor.done(receiver, 5);
    assert.equal(receiver.sends.length, 1);
    assert.match(receiver.sends[0], /Task new:/);
    assert.match(receiver.sends[0], /Task later:/);
    assert.doesNotMatch(receiver.sends[0], /Task old:/);
    assert.deepEqual((await monitor.saved(receiver)).deliveries["old:1:completed"], receipt);
  });
}

test("unchanged turn still saves a connection refresh, policy event and due heartbeat", async context => {
  const monitor = await fixture(context), receiver = await monitor.add("refresh");
  await monitor.result(receiver, "fresh");
  const binding = await monitor.saved(receiver);
  binding.lastResultTurnId = receiver.thread.latestTurn.id;
  binding.deliveries["prior:1:completed"] = { state: "uncertain" };
  await fs.writeFile(receiver.file, JSON.stringify(binding));
  const refreshed = { ...receiver.context, pipePath: "REFRESHED_PIPE" };
  let connection = receiver.context;
  monitor.deps.connectApp = async target => ({ ...await monitor.connectApp(target), context: connection });
  monitor.start(); await monitor.done(receiver);
  connection = refreshed;
  monitor.now += 1000;
  await monitor.tick(); await monitor.done(receiver, 2);
  assert.deepEqual((await monitor.saved(receiver)).context, refreshed);
  receiver.thread.policyEvents = [{ id: "notice", status: "failed", policyCode: "cyber_policy" }];
  monitor.now += 1000;
  await monitor.tick(); await monitor.done(receiver, 3);
  assert.deepEqual((await monitor.saved(receiver)).policyIncidentKeys, ["notice:cyber_policy"]);
  const saved = await monitor.saved(receiver);
  saved.agentHeartbeatCheckedAt = new Date(monitor.now - 3600000).toISOString();
  await fs.writeFile(receiver.file, JSON.stringify(saved));
  monitor.now += 1000;
  await monitor.tick(); await monitor.done(receiver, 4);
  const updated = await monitor.saved(receiver);
  assert.equal(updated.agentHeartbeatCheckedAt, new Date(monitor.now).toISOString());
  assert.equal(updated.observation.state, "uncertain");
  assert.equal(receiver.sends.length, 0);
});

test("unchanged turn persists a different message even when the count stays fixed", async context => {
  const monitor = await fixture(context), receiver = await monitor.add("replaced");
  const binding = await monitor.saved(receiver);
  binding.lastResultTurnId = receiver.thread.latestTurn.id;
  binding.deliveries["prior:1:completed"] = { state: "uncertain" };
  await fs.writeFile(receiver.file, JSON.stringify(binding));
  const old = await monitor.message(receiver);
  monitor.start(); await monitor.done(receiver);
  const initial = await monitor.saved(receiver);
  assert.equal(initial.observation.pendingCount, 1);
  await acknowledgeMessage(receiver.root, { project: receiver.project, agentId: receiver.agentId, messageId: old.id });
  const replacement = await monitor.message(receiver);
  monitor.now += 1000;
  await monitor.tick(); await monitor.done(receiver, 2);
  const changed = await monitor.saved(receiver);
  assert.equal(changed.observation.pendingCount, 1);
  assert.equal(changed.observation.checkedAt, new Date(monitor.now).toISOString());
  assert.equal(receiver.sends.length, 0);
  monitor.now += 1000;
  await monitor.tick(); await monitor.done(receiver, 3);
  assert.deepEqual(await monitor.saved(receiver), changed);
  receiver.thread.latestTurn.id = randomUUID();
  await monitor.tick(); await monitor.done(receiver, 4);
  assert.equal(receiver.sends.length, 1);
  assert.ok(receiver.sends[0].includes(replacement.id));
  assert.ok(!receiver.sends[0].includes(old.id));
});

test("projects and monitor roots never share workflow snapshots", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b", { project: "other" }),
    c = await f.add("c", { root: f.otherRoot });
  f.reads = []; f.start(); f.start(f.otherRoot);
  await Promise.all([f.done(a), f.done(b), f.done(c)]);
  assert.deepEqual([f.readCount(a), f.readCount(b), f.readCount(c)], [1, 1, 1]);
});

test("idle guards share this pass's policy, keep native observations and deliver newly arrived work", async t => {
  const f = await fixture(t), a = await f.add("a", { recovery: true }), b = await f.add("b", { recovery: true });
  f.start(); await f.done(a); await f.done(b);
  const saved = await f.saved(a), reads = [a.appReads, b.appReads];
  let policies = 0;
  f.onRead = key => { if (path.basename(key) === "recovery-policy.json") policies++; };
  f.now += 1000;
  await f.tick(); await f.done(a, 2); await f.done(b, 2);
  assert.equal(policies, 1); assert.deepEqual([a.appReads, b.appReads], reads.map(n => n + 1));
  assert.equal((await f.saved(a)).recovery.checkedAt, saved.recovery.checkedAt);
  const message = await f.message(a);
  f.now += 1000; await f.tick(); await f.done(a, 3); await f.done(b, 3);
  assert.equal(a.sends.length, 1); assert.match(a.sends[0], new RegExp(message.id)); assert.equal(b.sends.length, 0);
  b.thread.needsAttention = true;
  f.now += 1000; await f.tick(); await f.done(b, 4);
  assert.equal((await f.saved(b)).recovery.code, "desktop_attention_required");
});

test("a late old-round binding reads fresh without delaying the next round", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
  b.lifecycle = () => gate.promise;
  f.reads = []; f.start(); await f.done(a);
  const message = await f.message(b); f.reads = [];
  await f.tick(); await f.done(a, 2);
  assert.equal(b.releases, 0, "the slow binding does not block its peer's next pass");
  assert.equal(f.readCount(), 0, "the local message commit refreshed current compact discovery");
  gate.resolve(); await f.done(b);
  assert.equal(b.sends.length, 1); assert.match(b.sends[0], new RegExp(message.id));
  assert.equal(f.readCount(), 1, "ownership uses checked metadata and only the reservation reads the full transaction");
  assert.equal((await f.saved(b)).deliveries["message:" + message.id].state, "sent");
});

test("a late idle binding reuses current compact discovery after its round closes", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
  b.lifecycle = () => gate.promise;
  f.reads = []; f.start(); await f.done(a); assert.equal(f.readCount(), 1);
  await f.tick(); await f.done(a, 2); assert.equal(f.readCount(), 1);
  gate.resolve(); await f.done(b);
  assert.equal(f.readCount(), 1, "late discovery does not reparse an unchanged full history");
  assert.equal(a.sends.length + b.sends.length, 0);
});

test("a candidate arriving after shared discovery waits for a new pass and sends once", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
  b.lifecycle = () => gate.promise;
  f.start(); await f.done(a);
  await f.result(b, "arrived-after-snapshot"); f.reads = [];
  gate.resolve(); await f.done(b);
  assert.equal(f.readCount(), 0); assert.equal(b.sends.length, 0);
  await f.tick(); await f.done(a, 2); await f.done(b, 2);
  assert.equal(b.sends.length, 1); assert.match(b.sends[0], /Task arrived-after-snapshot: completed/);
  await f.tick(); await f.done(a, 3); await f.done(b, 3); assert.equal(b.sends.length, 1);
});

for (const change of ["transfer", "ack", "deletion", "generation"]) for (const atRead of [1, 2])
  test(`${change} after shared discovery at app read ${atRead} prevents a stale send`, async t => {
    const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
    b.lifecycle = () => gate.promise;
    let message;
    if (change === "ack") message = await f.message(b);
    else await f.result(b, "owned", change === "generation" ? "blocked" : "completed");
    f.reads = []; f.start(); await f.done(a); assert.equal(f.readCount(), 1);
    b.onRead = async count => {
      if (count !== atRead) return;
      if (change === "ack") await acknowledgeMessage(b.root, { project: b.project, agentId: b.agentId, messageId: message.id });
      else if (change === "transfer") await updateTask(b.root, { project: b.project, taskId: "owned", replyToAgentId: a.agentId,
        expectedRevision: (await getTask(b.root, b.project, "owned")).revision });
      else if (change === "deletion") {
        const target = { kind: "task", id: "owned" }, plan = await previewWorkDeletion(b.root, { project: b.project, target });
        await deleteWork(b.root, { project: b.project, target, requestId: "delete-before-reservation", token: plan.token });
      } else {
        const previous = await getTask(b.root, b.project, "owned");
        const reset = await updateTask(b.root, { project: b.project, taskId: "owned", expectedRevision: previous.revision,
          status: "pending", resetAttempts: true });
        const claimed = await claimTask(b.root, { project: b.project, taskId: "owned", agentId: "worker", expectedRevision: reset.task.revision });
        await updateTask(b.root, { project: b.project, taskId: "owned", expectedRevision: claimed.revision, status: "blocked", summary: "Synthetic new generation" });
      }
    };
    gate.resolve(); await f.done(b);
    assert.equal(b.appReads, atRead); assert.equal(b.sends.length, 0);
    assert.deepEqual((await f.saved(b)).deliveries, {});
    if (change === "generation") {
      b.onRead = null; await f.tick(); await f.done(a, 2); await f.done(b, 2);
      assert.equal(b.sends.length, 1);
      const saved = await f.saved(b);
      assert.equal(saved.deliveries["owned:1:blocked"], undefined);
      assert.equal(saved.deliveries["owned:1:blocked:generation-1"].state, "sent");
    }
  });

test("failed reads are removed within a round and are never retained by the next pass", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), gate = f.gate();
  b.lifecycle = () => gate.promise;
  let fail = true;
  f.beforeRead = () => { if (fail) { fail = false; throw Object.assign(new Error("Synthetic failure"), { code: "EIO" }); } };
  f.reads = []; f.start(); await f.done(a); assert.equal(f.readCount(), 1);
  gate.resolve(); await f.done(b); assert.equal(f.readCount(), 2);
  await f.tick(); await f.done(a, 2); await f.done(b, 2); assert.equal(f.readCount(), 2);
  assert.equal(a.sends.length + b.sends.length, 0);
});

test("an old in-flight failure cannot clear the next round's snapshot", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), c = await f.add("c"), old = f.gate(), late = f.gate();
  // Configure first so enabling this synthetic binding never waits on the held workflow read.
  const saved = await f.saved(c); saved.enabled = false; await fs.writeFile(c.file, JSON.stringify(saved));
  b.lifecycle = () => late.promise;
  let first = true;
  f.beforeRead = async () => { if (first) { first = false; await old.promise; throw Object.assign(new Error("Synthetic old failure"), { code: "EIO" }); } };
  f.reads = []; f.start(); await until(() => f.readCount() === 1 && b.lifecycleCalls === 1);
  // The newer file generation must start its own read. An unchanged generation
  // now intentionally shares pending reads (and failures) across monitor rounds.
  const workflow = path.join(f.root, a.project, "workflow-state.json");
  await atomicWrite(workflow, await nativeRead(workflow, "utf8"));
  saved.enabled = true; await fs.writeFile(c.file, JSON.stringify(saved)); f.reads = [];
  await f.tick(); await until(() => c.lifecycleCalls === 1);
  old.resolve(); await f.done(a); await f.done(c);
  assert.equal(f.readCount(), 1);
  late.resolve(); await f.done(b); assert.equal(f.readCount(), 1, "late work checks current identity and reuses the newer snapshot");
  f.reads = [];
  await f.tick(); await f.done(a, 2); await f.done(b, 2); await f.done(c, 2);
  assert.equal(f.readCount(), 0, "old rejection did not discard the newer unchanged snapshot");
});

test("an unchanged read failure shared across rounds is retried on the next pass", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), held = f.gate();
  const saved = await f.saved(b); saved.enabled = false; await fs.writeFile(b.file, JSON.stringify(saved));
  const message = await f.message(b);
  let first = true;
  f.beforeRead = async () => { if (first) { first = false; await held.promise; throw Object.assign(new Error("Synthetic shared failure"), { code: "EIO" }); } };
  f.reads = []; f.start(); await until(() => f.readCount() === 1);
  let checks = 0;
  f.afterStat = (_file, value) => { checks++; return value; };
  saved.enabled = true; await fs.writeFile(b.file, JSON.stringify(saved));
  await f.tick(); await until(() => checks >= 2);
  held.resolve(); await f.done(a); await f.done(b);
  assert.equal(f.readCount(), 1); assert.equal(b.sends.length, 0);
  f.afterStat = null;
  await f.tick(); await f.done(a, 2); await f.done(b, 2);
  assert.equal(b.sends.length, 1); assert.match(b.sends[0], new RegExp(message.id));
  assert.ok(f.readCount() > 1, "a rejected shared read is never an unchanged cached result");
});

test("an unchanged lifecycle avoids a binding lock on each thirty-second check", async t => {
  const f = await fixture(t), b = await f.add("ready");
  t.mock.method(Date, "now", () => f.now);
  const before = await nativeRead(b.file);
  f.start(); await f.done(b);
  f.now += 29999; await f.tick(); await f.done(b, 2);
  assert.equal(b.lifecycleCalls, 1);
  f.now++; await f.tick(); await f.done(b, 3);
  assert.equal(b.lifecycleCalls, 2);
  assert.equal(b.releases, 0);
  assert.deepEqual(await nativeRead(b.file), before);
});

for (const state of ["archived", "deleted"]) test(`monitor confirms ${state} under lock before queued delivery`, async t => {
  const f = await fixture(t), b = await f.add("paused", { recovery: true });
  await f.message(b);
  const owners = [];
  b.lifecycle = async () => {
    const owner = await nativeRead(path.join(b.file + ".lock", "owner.json"), "utf8")
      .catch(error => { if (error.code !== "ENOENT") throw error; });
    owners.push(owner && JSON.parse(owner).pid);
    return { state };
  };
  f.start(); await f.done(b);
  assert.deepEqual(owners, [undefined, process.pid]);
  const saved = await f.saved(b);
  assert.equal(saved.lifecycle.state, state);
  assert.equal(saved.enabled, false); assert.equal(saved.recovery.enabled, false);
  assert.equal(b.releases, 1); assert.equal(b.appReads, 0); assert.deepEqual(b.sends, []);
});

test("a busy pause retries on the next tick before queued mail can wake a deleted thread", async t => {
  const f = await fixture(t), b = await f.add("busy");
  await f.message(b);
  b.lifecycle = () => ({ state: "deleted" });
  const release = await acquireDirectoryLock(b.file + ".lock");
  try {
    f.start(); await f.done(b);
    assert.equal(b.lifecycleCalls, 1); assert.equal((await f.saved(b)).enabled, true);
  } finally { await release(); }
  await f.tick(); await f.done(b, 2);
  assert.equal(b.lifecycleCalls, 3);
  assert.equal((await f.saved(b)).lifecycle.state, "deleted");
  assert.equal(b.appReads, 0); assert.deepEqual(b.sends, []);
});

test("a stale archive hint cannot override a concurrent manual pause", async t => {
  const f = await fixture(t), b = await f.add("manual"), gate = f.gate();
  await f.message(b);
  b.lifecycle = async () => {
    if (b.lifecycleCalls === 1) { await gate.promise; return { state: "archived" }; }
    return { state: "present" };
  };
  f.start(); await until(() => b.lifecycleCalls === 1);
  await configureDesktopWake(b.root, { project: b.project, agentId: b.agentId, enabled: false,
    expectedRevision: 1 }, { ...f.deps, context: b.context });
  const paused = await nativeRead(b.file);
  gate.resolve(); await f.done(b);
  assert.equal(b.lifecycleCalls, 2); assert.deepEqual(await nativeRead(b.file), paused);
  assert.equal((await f.saved(b)).enabled, false); assert.deepEqual(b.sends, []);
});

test("disabled and freshly observed active targets add no initial workflow read", async t => {
  const f = await fixture(t), a = await f.add("a", { enabled: false }), b = await f.add("b", { active: true, recovery: true });
  // Only recovery and result checking share a lock.
  f.reads = []; f.start(); await f.done(b);
  assert.equal(b.releases, 1);
  assert.equal(a.releases, 0); assert.equal(f.readCount(), 0); assert.equal(b.appReads, 1);
  assert.equal((await f.saved(b)).recovery.state, "running"); assert.equal(b.sends.length, 0);
});

test("close aborts in-flight discovery and prevents late work from reading or sending", async t => {
  const f = await fixture(t), a = await f.add("a"), b = await f.add("b"), read = f.gate(), late = f.gate();
  b.lifecycle = () => late.promise;
  await f.result(a, "must-not-send");
  f.beforeRead = () => read.promise; f.reads = [];
  const monitor = f.start(); await until(() => f.readCount() === 1 && b.lifecycleCalls === 1);
  const closing = monitor.close(); assert.equal(f.timers[0].cleared, true);
  read.resolve(); late.resolve(); await closing;
  assert.equal(f.readCount(), 1); assert.equal(a.sends.length + b.sends.length, 0);
  const count = f.readCount(); await f.tick(); await nextTurn(); assert.equal(f.readCount(), count);
});

test("direct result delivery keeps fresh reads after a monitor round settles", async t => {
  const f = await fixture(t), a = await f.add("a");
  f.start(); await f.done(a); f.reads = [];
  await deliverDesktopResults(a.root, a, f.deps); await deliverDesktopResults(a.root, a, f.deps);
  assert.equal(f.readCount(), 2);
  const message = await f.message(a);
  await deliverDesktopResults(a.root, a, f.deps);
  assert.equal(a.sends.length, 1); assert.match(a.sends[0], new RegExp(message.id));
});

test("atomic replacement invalidates discovery even with the same contents and mtime", async t => {
  const f = await fixture(t), a = await f.add("a");
  f.start(); await f.done(a); f.reads = [];
  const file = path.join(a.root, a.project, "workflow-state.json"), stat = await fs.stat(file);
  const replacement = file + ".replacement"; await fs.writeFile(replacement, await nativeRead(file));
  await fs.utimes(replacement, stat.atime, stat.mtime); await fs.rename(replacement, file);
  await f.tick(); await f.done(a, 2); assert.equal(f.readCount(), 1); assert.equal(a.sends.length, 0);
});

test("a workflow replaced during the body read is not cached under its new identity", async t => {
  const f = await fixture(t), a = await f.add("a"); let changed = false, message;
  f.afterRead = async () => {
    if (changed) return; changed = true;
    // Force a replacement between the body read and its final identity check.
    const file = path.join(a.root, a.project, "workflow-state.json");
    const state = JSON.parse(await nativeRead(file, "utf8"));
    message = { schemaVersion: 1, id: "late-message", project: a.project, fromAgentId: "worker", toAgentId: a.agentId,
      taskId: null, kind: "status", body: "Synthetic late arrival", status: "unread", createdAt: new Date(Date.now() + 1).toISOString(), ackedBy: null };
    state.messages.push(message); state.revision++;
    await fs.writeFile(file + ".replacement", JSON.stringify(state)); await fs.rename(file + ".replacement", file);
  };
  f.start(); await f.done(a); assert.equal(a.sends.length, 0);
  f.afterRead = null; await f.tick(); await f.done(a, 2);
  assert.equal(a.sends.length, 1); assert.match(a.sends[0], /late-message/);
});

test("missing or unusable file identity never reuses a workflow snapshot", async t => {
  for (const mode of ["missing", "unknown-inode", "no-nanoseconds"]) await t.test(mode, async t => {
    const f = await fixture(t), a = await f.add("a"); f.start(); await f.done(a); f.reads = [];
    const file = path.join(a.root, a.project, "workflow-state.json");
    if (mode === "missing") await fs.unlink(file);
    else f.afterStat = (_file, stats) => ({ isFile: () => true, dev: stats.dev, ino: mode === "unknown-inode" ? 0n : stats.ino,
      size: stats.size, mtimeNs: mode === "no-nanoseconds" ? undefined : stats.mtimeNs, ctimeNs: stats.ctimeNs });
    await f.tick(); await f.done(a, 2); await f.tick(); await f.done(a, 3);
    assert.equal(f.readCount(), 2); assert.equal(a.sends.length, 0);
  });
});

test("metadata errors do not use stale discovery and a later change is observed", async t => {
  const f = await fixture(t), a = await f.add("a"); f.start(); await f.done(a); f.reads = [];
  f.afterStat = () => { throw Object.assign(new Error("Synthetic metadata failure"), { code: "EIO" }); };
  await f.tick(); await f.done(a, 2); assert.equal(f.readCount(), 0); assert.equal(a.sends.length, 0);
  f.afterStat = null; const message = await f.message(a); f.reads = [];
  await f.tick(); await f.done(a, 3); assert.equal(a.sends.length, 1); assert.match(a.sends[0], new RegExp(message.id));
});

test("an unchanged discovery cannot send a result transferred after its metadata check", async t => {
  const f = await fixture(t), a = await f.add("a", { active: true });
  await f.add("other", { enabled: false }); await f.result(a, "transfer-after-stat");
  f.start(); await f.done(a); assert.equal(a.sends.length, 0);
  a.thread.state = "idle"; a.thread.latestTurn = { id: randomUUID(), status: "completed" };
  let transfer = true;
  f.afterStat = async (_file, stats) => {
    if (transfer) { transfer = false; const current = await getTask(a.root, a.project, "transfer-after-stat");
      await updateTask(a.root, { project: a.project, taskId: current.id, expectedRevision: current.revision, replyToAgentId: "other" }); }
    return stats;
  };
  await f.tick(); await f.done(a, 2);
  assert.equal(transfer, false); assert.equal(a.sends.length, 0); assert.deepEqual((await f.saved(a)).deliveries, {});
});

test("a new monitor rechecks native state and can reuse file-verified compact workflow metadata", async t => {
  const f = await fixture(t), a = await f.add("a"), monitor = f.start();
  await f.done(a); await monitor.close(); f.reads = []; a.passes = 0;
  f.start(); await f.done(a); assert.equal(f.readCount(), 0); assert.equal(a.sends.length, 0);
  const message = await f.message(a); f.reads = [];
  await f.tick(1); await f.done(a, 2); assert.equal(a.sends.length, 1);
  assert.match(a.sends[0], new RegExp(message.id)); assert.ok(f.readCount() > 0);
});
