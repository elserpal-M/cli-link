import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createDashboard } from "../src/dashboard.mjs";
import { createTask, listTasks, readWorkflowProjection, registerAgent, withProjectLock } from "../src/workflow.mjs";
import { updatePanelState } from "../src/panel-state.mjs";

const deferred = () => Promise.withResolvers();
async function fixture(t, { readOnly = true, configure, mutateView = false, listChannels = async () => [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-workflow-display-"));
  await createTask(root, { project: "panel", taskId: "task", title: "Before", goal: "Synthetic task" });
  const noop = { monitor: () => ({ close: async () => {} }), list: async () => [] }, reads = [];
  const server = createDashboard({ root, project: "panel", readOnly, listChannels,
    terminalService: { readGeneration: async () => "synthetic-terminal-generation", configure,
      list: async (store, project, deps, { client }) => {
        const tasks = await deps.listTasks(store, project ?? "panel");
        const title = tasks[0].title; reads.push({ client, title, taskIds: tasks.map(task => task.id) });
        if (mutateView) tasks[0].title = "A private terminal projection";
        return { terminals: [{ id: client, project: "panel", agentType: client, title }] };
      } }, desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop,
    updateService: { getStatus: () => ({}), close() {} },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = route => fetch(origin + route).then(async response => ({ status: response.status, body: await response.json() }));
  return { root, server, origin, reads, get, file: path.join(root, "panel/workflow-state.json"),
    snapshot: "/api/snapshot?includeTerminals=false&includePackets=false", cli: client => `/api/terminals?client=${client}&limit=20` };
}

// Hold after the reader has closed its file and removed the shared lock name.
// The original read remains pending, but another genuine writer may proceed.
function holdFirstRead(f, { failRead = false } = {}) {
  const originals = { readFile: fs.readFile, rmdir: fs.rmdir, stat: fs.stat };
  const gate = deferred(), started = deferred(); let armed = false, held = false, count = 0, generations = 0;
  const waiting = [];
  fs.readFile = async function(file, ...args) {
    if (String(file) !== f.file) return originals.readFile.call(this, file, ...args);
    count++; const value = await originals.readFile.call(this, file, ...args);
    if (count === 1) {
      armed = true;
      if (failRead) throw Object.assign(new Error("Synthetic read failed"), { code: "EIO" });
    }
    return value;
  };
  fs.rmdir = async function(file, ...args) {
    const result = await originals.rmdir.call(this, file, ...args);
    if (armed && !held && String(file).startsWith(path.join(f.root, "panel/.workflow.lock.release-"))) {
      held = true; started.resolve(); await gate.promise;
    }
    return result;
  };
  fs.stat = async function(file, ...args) {
    const result = await originals.stat.call(this, file, ...args);
    // Only count requests arriving after the first read reached the gate.
    if (held && String(file) === f.file && args[0]?.bigint) {
      generations++;
      for (const item of waiting) if (generations >= item.count) item.gate.resolve();
    }
    return result;
  };
  syncBuiltinESMExports();
  return { started: started.promise, release: () => gate.resolve(), count: () => count,
    async generation(count) { const ready = deferred(); waiting.push({ count, gate: ready }); if (generations >= count) ready.resolve(); await ready.promise; await nextTurn(); },
    restore() { gate.resolve(); Object.assign(fs, originals); syncBuiltinESMExports(); } };
}

test("overlapping home and client lists share one fresh workflow read without sharing client projections", { timeout: 10000 }, async t => {
  const f = await fixture(t, { mutateView: true }), trace = holdFirstRead(f);
  const first = f.get(f.snapshot);
  try {
    await trace.started;
    const others = [f.get(f.cli("claude")), f.get(f.cli("codex"))];
    await trace.generation(2); assert.equal(trace.count(), 1);
    trace.release(); const results = await Promise.all([first, ...others]);
    assert.deepEqual(results.map(row => row.status), [200, 200, 200]);
    assert.equal(results[0].body.tasks[0].title, "Before");
    assert.deepEqual(results.slice(1).map(row => row.body.terminals[0].title), ["Before", "Before"]);
    assert.deepEqual(results.slice(1).map(row => row.body.terminals[0].agentType), ["claude", "codex"]);
    assert.equal((await f.get(f.snapshot)).status, 200); assert.equal(trace.count(), 2, "settled reads are not cached");
  } finally { trace.release(); await first; trace.restore(); }
});

test("channel catalogs share the pending window read while provider discovery runs independently", { timeout: 10000 }, async t => {
  const catalogStarted = deferred();
  let name = "First catalog", catalogReads = 0;
  const f = await fixture(t, { listChannels: async () => {
    catalogReads++; catalogStarted.resolve();
    return [{ id: "provider", agentType: "codex", name, host: "fixture.invalid", protocol: "responses" }];
  } });
  await withProjectLock(f.root, "panel", state => {
    state.cliChannelSettings = { revision: 4, selections: { codex: "provider", claude: null, antigravity: "agy" },
      lastRequest: { requestId: "private-receipt", payload: { privateField: "private-channel-history" } } };
  });
  const trace = holdFirstRead(f), first = f.get(f.snapshot + "&includeTaskText=false");
  let channels;
  try {
    await trace.started;
    channels = f.get("/api/cli-channels");
    await catalogStarted.promise;
    await trace.generation(1);
    assert.equal(trace.count(), 1);
    trace.release();
    const [home, catalog] = await Promise.all([first, channels]);
    assert.equal(home.status, 200); assert.equal(catalog.status, 200);
    assert.equal(catalog.body.revision, 4);
    assert.deepEqual(catalog.body.selections, { codex: "provider", claude: null, antigravity: "agy" });
    assert.equal(JSON.stringify(catalog.body).includes("private-channel-history"), false);
    name = "Changed provider catalog";
    const current = await f.get("/api/cli-channels");
    assert.equal(current.body.channels[0].name, name);
    assert.equal(catalogReads, 2, "provider discovery stays fresh even when workflow metadata is unchanged");
    assert.equal(trace.count(), 1, "channel refresh reuses the same file-verified display metadata");
  } finally { trace.release(); await Promise.allSettled([first, channels]); trace.restore(); }
});

test("background discovery and panel requests share a pending workflow decode without retaining task bodies", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = holdFirstRead(f), first = f.get(f.snapshot + "&includeTaskText=false");
  let discovery;
  try {
    await trace.started;
    const original = fs.lstat, inspected = deferred();
    fs.lstat = async (file, ...args) => {
      const value = await original(file, ...args);
      if (String(file) === f.file) inspected.resolve();
      return value;
    };
    syncBuiltinESMExports();
    try {
      discovery = readWorkflowProjection(f.root, "panel", state => ({ tasks: state.tasks.map(({ id, status }) => ({ id, status })) }));
      await inspected.promise; await nextTurn();
    } finally { fs.lstat = original; syncBuiltinESMExports(); }
    trace.release();
    const [panel, background] = await Promise.all([first, discovery]);
    assert.equal(trace.count(), 1);
    assert.equal(panel.status, 200); assert.equal(background.tasks[0].id, "task");
    assert.equal(Object.hasOwn(background.tasks[0], "goal"), false);
    background.tasks[0].id = "caller-only";
    assert.equal((await f.get(f.snapshot + "&includeTaskText=false")).body.tasks[0].id, "task");
  } finally { trace.release(); await Promise.allSettled([first, discovery]); trace.restore(); }
});

test("changed channel selections cannot join an older pending window generation", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, "panel", state => {
    state.cliChannelSettings = { revision: 1, selections: { codex: "old" } };
  });
  const trace = holdFirstRead(f), first = f.get(f.snapshot + "&includeTaskText=false");
  try {
    await trace.started;
    await withProjectLock(f.root, "panel", state => {
      state.cliChannelSettings = { revision: 2, selections: { codex: "new" } };
    });
    const changed = await f.get("/api/cli-channels");
    assert.equal(changed.status, 200);
    assert.equal(changed.body.revision, 2);
    assert.equal(changed.body.selections.codex, "new");
    trace.release(); await first;
    assert.equal((await f.get("/api/cli-channels")).body.selections.codex, "new");
    assert.equal(trace.count(), 3, "the late old read cannot replace the current compact channel selection");
  } finally { trace.release(); await first; trace.restore(); }
});

test("cached default channels keep revision-checked saves and external changes fresh", async t => {
  const f = await fixture(t, { readOnly: false, listChannels: async () => [
    { id: "provider", name: "Fixture", agentType: "codex", host: "fixture.invalid", protocol: "responses" },
  ] });
  const token = (await f.get("/api/session")).body.controlToken;
  const save = (expectedRevision, requestId) => fetch(f.origin + "/api/cli-channels", { method: "POST",
    headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ agentType: "codex", channelId: "provider", expectedRevision, requestId }) });
  const defaults = (await f.get("/api/cli-channels")).body;
  assert.equal(defaults.revision, 0);
  assert.deepEqual(defaults.selections, { codex: null, claude: null, antigravity: null });
  assert.equal((await save(0, "first")).status, 202);
  assert.equal((await f.get("/api/cli-channels")).body.selections.codex, "provider");
  await withProjectLock(f.root, "panel", state => {
    state.cliChannelSettings.revision = 2;
    state.cliChannelSettings.selections.codex = null;
  });
  const stale = await save(1, "stale");
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).errorCode, "channel_revision_conflict");
  const current = (await f.get("/api/cli-channels")).body;
  assert.equal(current.revision, 2);
  assert.equal(current.selections.codex, null);
});

test("changed workflow bytes cannot join an earlier pending generation", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = holdFirstRead(f);
  const first = f.get(f.snapshot);
  try {
    await trace.started;
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "Changed by a separate writer"; });
    const fresh = await f.get(f.cli("codex"));
    assert.equal(fresh.status, 200); assert.equal(fresh.body.terminals[0].title, "Changed by a separate writer");
    trace.release(); assert.equal((await first).body.tasks[0].title, "Before");
    assert.equal(trace.count(), 3, "writer and new display each read afresh");
    assert.equal((await f.get(f.cli("claude"))).body.terminals[0].title, "Changed by a separate writer");
    assert.equal(trace.count(), 3, "late completion cannot replace the new compact generation");
  } finally { trace.release(); await first; trace.restore(); }
});

test("a shared read rejection releases every waiter and the next display retries", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = holdFirstRead(f, { failRead: true });
  const first = f.get(f.snapshot);
  try {
    await trace.started; const second = f.get(f.cli("claude"));
    await trace.generation(1); assert.equal(trace.count(), 1); trace.release();
    assert.deepEqual((await Promise.all([first, second])).map(row => row.status), [500, 500]);
    assert.equal((await f.get(f.snapshot)).status, 200); assert.equal(trace.count(), 2);
  } finally { trace.release(); await first; trace.restore(); }
});

test("an overlapping records projection can fail without losing the shared window view", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, "panel", state => {
    state.packets.push({ id: "old", createdAt: "2026-01-01T00:00:00.000Z" });
  });
  const trace = holdFirstRead(f), home = f.snapshot + "&includeTaskText=false";
  const records = f.get("/api/snapshot?includeTerminals=false&includeTaskText=records");
  try {
    await trace.started;
    const window = f.get(home);
    await trace.generation(1); trace.release();
    const [report, list] = await Promise.all([records, window]);
    assert.equal(report.status, 500); assert.equal(list.status, 200);
    assert.equal(list.body.tasks[0].title, "Before");
    assert.equal((await f.get(home)).status, 200);
    assert.equal(trace.count(), 1);
  } finally { trace.release(); await records; trace.restore(); }
});

test("a control precheck and subsequent display never reuse an older pending workflow read", { timeout: 10000 }, async t => {
  let controlReads = 0;
  const f = await fixture(t, { readOnly: false, configure: async (root, input) => {
    const tasks = await listTasks(root, input.project); controlReads++;
    assert.equal(tasks[0].title, "Before"); return { action: "configured", terminal: { id: "window", project: "panel" } };
  } });
  const token = (await f.get("/api/session")).body.controlToken;
  const trace = holdFirstRead(f), first = f.get(f.snapshot);
  try {
    await trace.started;
    const response = await fetch(f.origin + "/api/terminals/window/configure", { method: "POST",
      headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ project: "panel", requestId: "control", expectedRevision: 1, title: "Before" }) });
    assert.equal(response.status, 202); assert.equal(controlReads, 1);
    assert.equal((await f.get(f.cli("codex"))).status, 200); assert.equal(trace.count(), 3);
    trace.release(); assert.equal((await first).status, 200);
  } finally { trace.release(); await first; trace.restore(); }
});

test("legacy collections with no workflow file remain fresh", async t => {
  const f = await fixture(t);
  const stored = JSON.parse(await fs.readFile(f.file, "utf8"));
  await fs.mkdir(path.join(f.root, "panel/tasks"));
  const legacyFile = path.join(f.root, "panel/tasks/task.json");
  await fs.writeFile(legacyFile, JSON.stringify(stored.tasks[0])); await fs.unlink(f.file);
  assert.equal((await f.get(f.snapshot)).body.tasks[0].title, "Before");
  stored.tasks[0].title = "Fresh legacy title"; await fs.writeFile(legacyFile, JSON.stringify(stored.tasks[0]));
  assert.equal((await f.get(f.cli("claude"))).body.terminals[0].title, "Fresh legacy title");
});

test("a new read during a control also bypasses an unchanged pending display", { timeout: 10000 }, async t => {
  const controlStarted = deferred(), finishControl = deferred();
  const f = await fixture(t, { readOnly: false, configure: async () => {
    controlStarted.resolve(); await finishControl.promise;
    return { action: "configured", terminal: { id: "window", project: "panel" } };
  } });
  const token = (await f.get("/api/session")).body.controlToken;
  const trace = holdFirstRead(f), first = f.get(f.snapshot);
  let control;
  try {
    await trace.started;
    control = fetch(f.origin + "/api/terminals/window/configure", { method: "POST",
      headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ project: "panel", requestId: "control", expectedRevision: 1, title: "Before" }) });
    await controlStarted.promise;
    assert.equal((await f.get(f.snapshot)).status, 200); assert.equal(trace.count(), 2);
    finishControl.resolve(); assert.equal((await control).status, 202);
    trace.release(); assert.equal((await first).status, 200);
  } finally { finishControl.resolve(); trace.release(); await control; await first; trace.restore(); }
});

test("different projects and dashboard instances never share workflow content", async t => {
  const a = await fixture(t), b = await fixture(t);
  await createTask(a.root, { project: "other", taskId: "task", title: "Other project", goal: "Synthetic" });
  await withProjectLock(b.root, "panel", state => { state.tasks[0].title = "Other installation"; });
  const results = await Promise.all([a.get(a.snapshot), a.get(a.snapshot + "&project=other"), b.get(b.snapshot)]);
  assert.deepEqual(results.map(row => row.body.tasks[0].title), ["Before", "Other project", "Other installation"]);
});

test("unchanged compact refreshes reuse metadata, keep complete detail and refresh agent age", async t => {
  const f = await fixture(t, { mutateView: true });
  const timestamp = "2026-01-01T00:00:00.000Z", text = "Synthetic private result. ".repeat(20000);
  await registerAgent(f.root, { project: "panel", agentId: "desktop", agentType: "codex", runtime: "desktop" });
  await withProjectLock(f.root, "panel", state => {
    state.agents[0].lastSeenAt = timestamp;
    Object.assign(state.tasks[0], { goal: text, summary: text, checkpoint: { body: text },
      history: [{ summary: text }], instructions: [{ status: "queued", body: text }, { status: "received", body: text }],
      progress: { schemaVersion: 1, startedAt: timestamp, updatedAt: timestamp, stage: "tool_use",
        assistantMessages: 2, toolCalls: 3, events: [], reportedModel: "test-model" } });
    state.messages.push({ id: "message", body: text });
    state.packets.push({ id: "packet", body: text });
    state.workDeletions = [{ requestId: "delete", state: "cleanup_pending", target: { kind: "packet", id: "old" },
      token: "fixture", taskIds: [], packetIds: ["old"], messageIds: [], deletedAt: timestamp }];
  });
  const before = await fs.readFile(f.file), original = fs.readFile, realNow = Date.now;
  let reads = 0, bytes = 0, clock = Date.parse(timestamp);
  fs.readFile = async function(file, ...args) {
    const value = await original.call(this, file, ...args);
    if (String(file) === f.file) { reads++; bytes += Buffer.byteLength(value); }
    return value;
  };
  Date.now = () => clock;
  syncBuiltinESMExports();
  try {
    const route = f.snapshot + "&includeTaskText=false&includeExecutionObservations=false";
    const first = await f.get(route);
    assert.equal(first.status, 200); assert.equal(first.body.agents[0].stale, false);
    assert.equal(first.body.tasks[0].instructionCount, 2); assert.equal(first.body.tasks[0].queuedInstructions, 1);
    assert.equal(first.body.tasks[0].progress.toolCalls, 3);
    assert.equal(first.body.pendingWorkDeletions.length, 1);
    assert.equal(JSON.stringify(first.body).includes(text), false);
    for (let index = 0; index < 5; index++) {
      const refreshed = await f.get(route);
      assert.deepEqual(refreshed.body.tasks, first.body.tasks);
      assert.equal((await f.get(f.cli(index % 2 ? "claude" : "codex"))).body.terminals[0].title, "Before");
    }
    assert.equal(reads, 1, "ten later compact/list requests do not reload unchanged task/message/packet history");
    assert.equal(bytes, before.length);
    clock += 5 * 60 * 1000 + 1;
    const aged = await f.get(route);
    assert.equal(aged.body.agents[0].stale, true, "agent health is recalculated rather than cached");
    assert.equal(reads, 1);
    assert.equal((await f.get(f.snapshot)).body.tasks[0].goal, text);
    assert.equal(reads, 2, "full snapshot always reads complete records");
    assert.equal((await f.get("/api/task?id=task")).body.goal, text);
    assert.equal(reads, 3, "task details bypass the compact view");
    assert.deepEqual(await original.call(fs, f.file), before);
    t.diagnostic(JSON.stringify({ workflowBytes: before.length, unchangedCompactRequests: 12,
      fullHistoryReadsForCompactRequests: 1, avoidedReadBytes: before.length * 11,
      scope: "Synthetic HTTP read count; not production RAM or token savings" }));
  } finally { Date.now = realNow; fs.readFile = original; syncBuiltinESMExports(); }
});

test("compact metadata notices an equal-size replacement and cannot conceal a missing or corrupt workflow", async t => {
  const f = await fixture(t), route = f.snapshot + "&includeTaskText=false&includeExecutionObservations=false";
  assert.equal((await f.get(route)).body.tasks[0].title, "Before");
  const stored = await fs.readFile(f.file, "utf8"), replacement = stored.replace('"Before"', '"After!"');
  assert.equal(Buffer.byteLength(stored), Buffer.byteLength(replacement));
  const next = f.file + ".fixture"; await fs.writeFile(next, replacement); await fs.rename(next, f.file);
  assert.equal((await f.get(route)).body.tasks[0].title, "After!");
  await fs.writeFile(f.file, "invalid JSON");
  assert.equal((await f.get(route)).status, 500);
  await fs.unlink(f.file);
  assert.deepEqual((await f.get(route)).body.tasks, []);
  await fs.writeFile(f.file, stored);
  assert.equal((await f.get(route)).body.tasks[0].title, "Before");
});

test("window preferences retain unchanged task history while a live channel switch invalidates it", async t => {
  let controlReads = 0;
  const f = await fixture(t, { readOnly: false, configure: async (root, input) => {
    const tasks = await listTasks(root, input.project); controlReads++;
    assert.equal(tasks[0].goal, "Synthetic task");
    return { action: "configured", terminal: { id: "window", project: "panel" } };
  } });
  const route = f.snapshot + "&includeTaskText=false&includeExecutionObservations=false";
  const original = fs.readFile; let reads = 0;
  fs.readFile = async function(file, ...args) {
    if (String(file) === f.file) reads++;
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await f.get(route)).status, 200); assert.equal((await f.get(route)).status, 200);
    assert.equal(reads, 1);
    const token = (await f.get("/api/session")).body.controlToken;
    const configure = input => fetch(f.origin + "/api/terminals/window/configure", { method: "POST",
      headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ project: "panel", expectedRevision: 1, ...input }) });
    assert.equal((await configure({ requestId: "rename", title: "Saved name" })).status, 202);
    assert.equal(controlReads, 1); assert.equal(reads, 2, "the control precheck reads full current work");
    assert.equal((await f.get(route)).body.tasks[0].title, "Before");
    assert.equal(reads, 2, "refreshing after a rename reuses the same verified file generation");
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "New work"; });
    assert.equal((await f.get(route)).body.tasks[0].title, "New work");
    const beforeSwitch = reads;
    assert.equal((await configure({ requestId: "switch", channelId: "next", applyToRunning: true })).status, 202);
    assert.equal(controlReads, 2); assert.equal(reads, beforeSwitch + 1);
    assert.equal((await f.get(route)).body.tasks[0].title, "New work");
    assert.equal(reads, beforeSwitch + 2, "switching the live channel also changes the workflow registration");
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("guard policy and panel preferences preserve unchanged workflow projections and return current settings", async t => {
  const f = await fixture(t, { readOnly: false });
  const token = (await f.get("/api/session")).body.controlToken;
  const post = (route, input) => fetch(f.origin + route, { method: "POST",
    headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify(input) }).then(async response => ({ status: response.status, body: await response.json() }));
  const routes = [f.snapshot + "&includeTaskText=records&includeExecutionObservations=false",
    f.snapshot + "&includeTaskText=false&includeExecutionObservations=false", f.cli("codex")];
  const original = fs.readFile; let reads = 0, bytesRead = 0;
  fs.readFile = async function(file, ...args) {
    const value = await original.call(this, file, ...args);
    if (String(file) === f.file) { reads++; bytesRead += Buffer.byteLength(value); }
    return value;
  };
  syncBuiltinESMExports();
  try {
    for (const route of routes) assert.equal((await f.get(route)).status, 200);
    const warmReads = reads;
    assert.equal(warmReads, 1);
    const saved = await post("/api/recovery-policy", { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } });
    assert.equal(saved.status, 200); assert.equal(saved.body.revision, 1);
    assert.deepEqual(saved.body.defaults, { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
    for (const route of routes) assert.equal((await f.get(route)).status, 200);
    assert.equal(reads, warmReads, "saving guard policy cannot force another task-history decode");
    const ordered = await post("/api/panel-state", { scope: "work", action: "order", order: ["task:panel:task"] });
    assert.equal(ordered.status, 200); assert.equal(ordered.body.work.sortMode, "manual");
    for (const route of routes) assert.equal((await f.get(route)).status, 200);
    assert.equal(reads, warmReads, "presentation preferences cannot invalidate workflow metadata");
    const conflict = await post("/api/recovery-policy", { expectedRevision: 0, defaults: { intervalSeconds: 1 } });
    assert.equal(conflict.status, 409); assert.equal(conflict.body.errorCode, "recovery_policy_conflict");
    assert.equal((await f.get(routes[0])).status, 200);
    assert.equal(reads, warmReads, "a rejected preference save also leaves unchanged task data reusable");
    const policy = await f.get("/api/recovery-policy");
    assert.equal(policy.body.revision, 1); assert.equal(policy.body.defaults.intervalSeconds, 180);
    t.diagnostic(JSON.stringify({ scenario: "preference-save-reuse", warmWorkflowReads: warmReads, followingWorkflowReads: reads - warmReads,
      workflowBytesRead: bytesRead, successfulPreferenceWrites: 2, rejectedStaleWrites: 1, laterDisplayRequests: 7 }));
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("a pending guard preference save permits display reuse but concurrent workflow writes stay fresh", { timeout: 10000 }, async t => {
  const validationStarted = deferred(), finishValidation = deferred();
  const f = await fixture(t, { readOnly: false, listChannels: async () => {
    validationStarted.resolve(); await finishValidation.promise;
    return [{ id: "provider", agentType: "codex", name: "Synthetic provider" }];
  } });
  const token = (await f.get("/api/session")).body.controlToken;
  const route = f.snapshot + "&includeTaskText=records&includeExecutionObservations=false";
  const original = fs.readFile; let reads = 0, pending;
  fs.readFile = async function(file, ...args) { if (String(file) === f.file) reads++; return original.call(this, file, ...args); };
  syncBuiltinESMExports();
  try {
    assert.equal((await f.get(route)).body.tasks[0].title, "Before"); assert.equal(reads, 1);
    pending = fetch(f.origin + "/api/recovery-policy", { method: "POST",
      headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ expectedRevision: 0, rules: [{ id: "rule", enabled: true, disableGoal: false,
        channelKeys: ["codex:provider"], intervalSeconds: 180, maxMinutes: 30 }] }) });
    await validationStarted.promise;
    assert.equal((await f.get(route)).body.tasks[0].title, "Before"); assert.equal(reads, 1);
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "Changed by another writer"; state.tasks[0].revision++; });
    const afterWriter = reads;
    assert.equal((await f.get(route)).body.tasks[0].title, "Changed by another writer");
    assert.equal(reads, afterWriter + 1, "file identity still invalidates stale metadata while preferences are saving");
    finishValidation.resolve(); assert.equal((await pending).status, 200);
    const afterSave = reads;
    assert.equal((await f.get(route)).body.tasks[0].title, "Changed by another writer"); assert.equal(reads, afterSave);
  } finally { finishValidation.resolve(); await pending; fs.readFile = original; syncBuiltinESMExports(); }
});

test("reused compact work still observes an exited process without a workflow rewrite", async t => {
  const f = await fixture(t), child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.stdin.end(); await exited; });
  await withProjectLock(f.root, "panel", state => {
    Object.assign(state.tasks[0], { status: "in_progress", execution: { runtime: "external" },
      run: { terminalId: randomUUID(), runId: randomUUID(), workerPid: child.pid, startedAt: new Date().toISOString() } });
  });
  const route = f.snapshot + "&includeTaskText=false", original = fs.readFile;
  let reads = 0;
  fs.readFile = async function(file, ...args) {
    if (String(file) === f.file) reads++;
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const running = await f.get(route);
    assert.equal(running.body.tasks[0].executionObservation.state, "running");
    child.stdin.end(); await exited;
    const stopped = await f.get(route);
    assert.equal(stopped.body.tasks[0].executionObservation.state, "interrupted");
    assert.equal(reads, 1, "process observation is not stored in the reused work metadata");
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("recent home and later window discovery reuse one compact workflow across range and day changes", async t => {
  const f = await fixture(t), realNow = Date.now;
  let clock = Date.parse("2026-12-04T12:00:00Z");
  const at = days => new Date(clock - days * 86400000).toISOString();
  await withProjectLock(f.root, "panel", state => {
    const task = state.tasks[0], finished = (id, days, extra = {}) => ({ ...task, id, status: "completed",
      createdAt: at(days), updatedAt: at(days), ...extra });
    state.tasks = [finished("recent-one", 10), finished("recent-two", 11), finished("old", 120),
      finished("question", 120), finished("instruction", 120, { instructions: [{ status: "queued", body: "private instruction" }] }),
      finished("parent", 120, { reviewTaskId: "review" }), finished("review", 120, { kind: "review", status: "pending", parentTaskId: "parent" })];
    state.messages.push({ id: "question", kind: "question", status: "unread", taskId: "question", body: "private question" });
  });
  const bytes = await fs.readFile(f.file), original = fs.readFile; let reads = 0, readBytes = 0;
  fs.readFile = async function(file, ...args) {
    const value = await original.call(this, file, ...args);
    if (String(file) === f.file) { reads++; readBytes += Buffer.byteLength(value); }
    return value;
  };
  Date.now = () => clock; syncBuiltinESMExports();
  const route = f.snapshot + "&includeTaskText=false&includeExecutionObservations=false&taskRange=recent";
  const ids = result => result.body.tasks.map(task => task.id).sort();
  const protectedIds = ["instruction", "parent", "question", "review"];
  try {
    const recent = await f.get(route + "&recentLimit=1");
    assert.deepEqual(ids(recent), [...protectedIds, "recent-one"].sort());
    assert.equal(recent.body.recentHasMore, true);
    assert.equal(JSON.stringify(recent.body).includes("private"), false);
    await f.get(f.cli("codex"));
    assert.equal(f.reads.at(-1).taskIds.length, 7, "a recent home must not truncate worker discovery or related work");
    assert.equal((await f.get("/api/cli-channels")).status, 200);
    assert.deepEqual(ids(await f.get(route)), [...protectedIds, "recent-one", "recent-two"].sort());
    await updatePanelState(f.root, { scope: "work", action: "range", days: 7 });
    assert.deepEqual(ids(await f.get(route)), protectedIds);
    await updatePanelState(f.root, { scope: "work", action: "range", days: 30 });
    clock += 30 * 86400000;
    assert.deepEqual(ids(await f.get(route)), protectedIds, "the day boundary is applied to the current range, not retained in metadata");
    assert.equal(reads, 1); assert.equal(readBytes, bytes.length);
    assert.deepEqual(await original.call(fs, f.file), bytes);
    t.diagnostic(JSON.stringify({ workflowBytes: bytes.length, sequentialDisplayRequests: 6, workflowReads: reads,
      fullHistoryReadBytes: readBytes, scope: "Synthetic same-generation home/discovery/channel/range reads; not production timing" }));
  } finally { Date.now = realNow; fs.readFile = original; syncBuiltinESMExports(); }
});

test("an existing richer view keeps old unresolved questions in recent home and notices their resolution", async t => {
  const f = await fixture(t), old = "2020-01-01T00:00:00.000Z";
  await withProjectLock(f.root, "panel", state => {
    Object.assign(state.tasks[0], { status: "completed", createdAt: old, updatedAt: old, summary: "Completed" });
    state.messages.push({ id: "question", kind: "question", status: "unread", taskId: "task", body: "Not public" });
  });
  assert.equal((await f.get(f.snapshot + "&includeTaskText=records&includeExecutionObservations=false")).status, 200);
  const recent = f.snapshot + "&includeTaskText=false&includeExecutionObservations=false&taskRange=recent";
  const first = await f.get(recent);
  assert.deepEqual(first.body.tasks.map(task => task.id), ["task"]);
  assert.equal(Object.hasOwn(first.body.tasks[0], "summary"), false);
  await withProjectLock(f.root, "panel", state => { state.messages[0].status = "acknowledged"; });
  assert.deepEqual((await f.get(recent)).body.tasks, []);
});
