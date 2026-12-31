import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";
import { createTask, listTasks, withProjectLock } from "../src/workflow.mjs";
import { request } from "../web/client.js";
import { updatePanelState } from "../src/panel-state.mjs";

async function fixture(t, { configure } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-records-cache-")), project = "records";
  let server;
  t.after(async () => { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  const privateText = "Synthetic private full task content. ".repeat(400);
  await createTask(root, { project, taskId: "task", title: "Task", goal: privateText });
  await withProjectLock(root, project, state => {
    Object.assign(state.tasks[0], { summary: "Complete searchable summary", nextAction: "Complete next action", verification: privateText });
    state.tasks[0].instructions = [{ status: "queued", body: privateText }];
    state.messages.push({ id: "message", body: privateText });
    state.packets.push({ id: "current", project, title: "Result", kind: "result", sender: "codex", createdAt: "2026-12-02T00:00:00.000Z",
      body: "Preview ".repeat(1000), metadata: { taskId: "task", summary: "Full report summary", verification: "Full report verification" } });
    state.workDeletions = [{ requestId: "deleted", state: "complete", packetIds: ["retired"] }];
  });
  await fs.mkdir(path.join(root, project, "packets"));
  const legacy = path.join(root, project, "packets/legacy.json");
  const legacyValue = { id: "legacy", project, title: "Legacy", kind: "result", sender: "codex", createdAt: "2026-12-01T00:00:00.000Z", body: "Legacy preview" };
  await fs.writeFile(legacy, JSON.stringify(legacyValue));
  await fs.writeFile(path.join(root, project, "packets/retired.json"), JSON.stringify({ ...legacyValue, id: "retired" }));
  const noop = { monitor: () => ({ close: async () => {} }), list: async () => [] };
  server = createDashboard({ root, project, readOnly: !configure, terminalService: { list: async () => ({ terminals: [] }), configure },
    desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = route => fetch(origin + route).then(async response => ({ status: response.status, body: await response.json() }));
  return { root, project, privateText, file: path.join(root, project, "workflow-state.json"), legacy, legacyValue, origin, get,
    route: "/api/snapshot?includeTerminals=false&includeTaskText=summary&includeExecutionObservations=false" };
}
function traceReads(file) {
  const original = fs.readFile; let reads = 0;
  fs.readFile = async function(target, ...args) { if (String(target) === file) reads++; return original.call(this, target, ...args); };
  syncBuiltinESMExports(); return { count: () => reads, restore() { fs.readFile = original; syncBuiltinESMExports(); } };
}

test("recent dashboard requests omit old reports and completed work while exact details and explicit history remain available", async t => {
  const f = await fixture(t);
  const old = new Date(Date.now() - 120 * 86400000).toISOString();
  const tenDays = new Date(Date.now() - 10 * 86400000).toISOString();
  await withProjectLock(f.root, f.project, state => {
    const original = state.tasks[0];
    Object.assign(original, { lastPacketId: "current", status: "completed", createdAt: old, updatedAt: old });
    state.tasks.push({ ...original, id: "current-task", createdAt: tenDays, updatedAt: tenDays });
    state.tasks.push({ ...original, id: "pending-review", kind: "review", status: "pending", parentTaskId: "task" });
    state.tasks.push({ ...original, id: "old-finished", instructions: [] });
  });
  const originals = { readFile: fs.readFile, readdir: fs.readdir }, reads = [];
  const folder = path.join(f.root, f.project, "packets");
  for (const name of Object.keys(originals)) fs[name] = function(file, ...args) {
    if (String(file) === folder || path.dirname(String(file)) === folder) reads.push([name, path.basename(String(file))]);
    return originals[name].call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const route = "/api/snapshot?includeTerminals=false&includeTaskText=records&includeExecutionObservations=false&taskRange=recent";
    const recent = await f.get(route);
    assert.equal(recent.status, 200); assert.equal(recent.body.recordsIncluded, true); assert.equal(recent.body.packetsIncluded, false);
    assert.equal(recent.body.recentDays, 30); assert.equal(recent.body.tasks.some(row => row.id === "old-finished"), false);
    assert.ok(recent.body.tasks.some(row => row.id === "task"), "old parent remains with unfinished review");
    assert.deepEqual(reads, [], "first recent read never enumerates or reads any legacy report");
    const linked = await f.get("/api/task?id=task&includeRelatedReports=linked");
    assert.equal(linked.status, 200); assert.equal(linked.body.related.historyIncluded, false);
    assert.deepEqual(linked.body.related.reports.map(row => row.id), ["current"]);
    assert.equal(reads.some(row => row[0] === "readdir" || row[1] === "legacy.json"), false);
    await updatePanelState(f.root, { scope: "work", action: "range", days: 7 });
    const short = await f.get(route);
    assert.equal(short.body.recentDays, 7);
    // The queued instruction intentionally protects this ten-day task.
    assert.ok(short.body.tasks.some(row => row.id === "current-task"));
    await withProjectLock(f.root, f.project, state => { state.tasks.find(row => row.id === "current-task").instructions = []; });
    assert.equal((await f.get(route)).body.tasks.some(row => row.id === "current-task"), false);
    const historical = await f.get(f.route.replace("includeTaskText=summary", "includeTaskText=records"));
    assert.ok(historical.body.tasks.some(row => row.id === "old-finished"));
    assert.ok(historical.body.packets.some(row => row.id === "legacy"));
    assert.ok(reads.some(row => row[0] === "readdir"));
    const exact = await f.get("/api/task?id=old-finished"); assert.equal(exact.body.goal, f.privateText);
    for (const suffix of ["&taskRange=unknown", "&taskRange=recent&includeTaskText=true"])
      assert.equal((await f.get("/api/snapshot?includeTerminals=false" + suffix)).status, 400);
  } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
});

test("recent record reads reuse the workflow after preferences unrelated to their membership change", async t => {
  const f = await fixture(t), trace = traceReads(f.file);
  const route = "/api/snapshot?includeTerminals=false&includeTaskText=records&includeExecutionObservations=false&taskRange=recent";
  const terminal = `terminal:${f.project}:11111111-2222-4333-8444-555555555555`, usedAt = new Date().toISOString();
  try {
    const first = await f.get(route); assert.equal(trace.count(), 1);
    for (const change of [
      { scope: "terminals", action: "order", order: [terminal] },
      { scope: "terminals", action: "touch", key: terminal, usedAt },
      { scope: "work", action: "order", order: [`task:${f.project}:task`] },
      { scope: "work", action: "archive", key: `task:${f.project}:task`, archived: true },
      { scope: "work", action: "touch", key: "task:other:task", usedAt },
      { scope: "work", action: "touch", key: `packet:${f.project}:current`, usedAt },
    ]) {
      await updatePanelState(f.root, change);
      const current = await f.get(route);
      assert.deepEqual(current.body.tasks, first.body.tasks);
      assert.equal(trace.count(), 1, JSON.stringify(change) + " must not re-read workflow bodies");
    }
    t.diagnostic(JSON.stringify({ initialWorkflowReads: 1, totalReadsAfterSixPreferenceChanges: trace.count(),
      syntheticWorkflowBytes: (await fs.stat(f.file)).size }));
  } finally { trace.restore(); }
});

test("recent record reuse still tracks work use-times, range, page size and committed workflow changes", async t => {
  const f = await fixture(t), ago = days => new Date(Date.now() - days * 86400000).toISOString();
  await withProjectLock(f.root, f.project, state => {
    Object.assign(state.tasks[0], { status: "completed", instructions: [], createdAt: ago(1), updatedAt: ago(1) });
    for (const [id, days] of [["middle", 15], ["old", 90]]) state.tasks.push({ ...state.tasks[0], id, createdAt: ago(days), updatedAt: ago(days) });
  });
  const trace = traceReads(f.file), route = "/api/snapshot?includeTerminals=false&includeTaskText=records&includeExecutionObservations=false&taskRange=recent";
  const ids = async suffix => (await f.get(route + suffix)).body.tasks.map(task => task.id).sort();
  try {
    assert.deepEqual(await ids(""), ["middle", "task"]); assert.equal(trace.count(), 1);
    await updatePanelState(f.root, { scope: "work", action: "touch", key: `task:${f.project}:old`, usedAt: new Date().toISOString() });
    assert.deepEqual(await ids(""), ["middle", "old", "task"]); assert.equal(trace.count(), 1);
    await updatePanelState(f.root, { scope: "work", action: "range", days: 7 });
    assert.deepEqual(await ids(""), ["old", "task"]); assert.equal(trace.count(), 1);
    assert.deepEqual(await ids("&recentLimit=1"), ["old"]); assert.equal(trace.count(), 1);
    assert.deepEqual(await ids(""), ["old", "task"]); assert.equal(trace.count(), 1, "ranges share the verified metadata");
    await withProjectLock(f.root, f.project, state => { state.tasks.find(task => task.id === "middle").status = "blocked"; });
    const written = trace.count();
    assert.deepEqual(await ids(""), ["middle", "old", "task"]); assert.equal(trace.count(), written, "the local writer refreshed the committed projection");
    assert.deepEqual(await ids(""), ["middle", "old", "task"]); assert.equal(trace.count(), written);
    await f.get("/api/task?id=old"); assert.equal(trace.count(), written + 1, "selected detail always reads current state");
  } finally { trace.restore(); }
});

test("recent pages cap completed rows before response and larger reads do not poison the small projection", async t => {
  const f = await fixture(t), stamp = Date.now() - 86400000;
  await withProjectLock(f.root, f.project, state => {
    const seed = state.tasks[0];
    state.tasks = Array.from({ length: 120 }, (_, index) => ({ ...seed, id: `done-${index}`, instructions: [], status: "completed",
      updatedAt: new Date(stamp + index * 1000).toISOString(), summary: `Result ${index}` }));
    state.tasks.push({ ...seed, id: "blocked", status: "blocked", updatedAt: "2020-01-01T00:00:00.000Z", nextAction: "Needs user" });
  });
  const route = "/api/snapshot?includeTerminals=false&includeTaskText=records&includeExecutionObservations=false&taskRange=recent";
  const first = await f.get(route); assert.equal(first.body.tasks.length, 51); assert.equal(first.body.recentHasMore, true);
  assert.ok(first.body.tasks.some(task => task.id === "blocked"));
  const more = await f.get(route + "&recentLimit=150"); assert.equal(more.body.tasks.length, 121); assert.equal(more.body.recentHasMore, false);
  assert.deepEqual((await f.get(route)).body.tasks, first.body.tasks);
  assert.equal((await f.get(route + "&recentLimit=2001")).status, 400);
  assert.equal((await f.get(route + "&recentLimit=0")).status, 400);
});

test("records and legacy summaries add their fields only on demand and later windows reuse them", async t => {
  const f = await fixture(t), trace = traceReads(f.file);
  const home = f.route.replace("includeTaskText=summary", "includeTaskText=false&includePackets=false");
  const records = f.route.replace("includeTaskText=summary", "includeTaskText=records");
  try {
    const first = await f.get(home);
    assert.equal(first.status, 200);
    assert.equal(Object.hasOwn(first.body, "packets"), false);
    assert.equal(Object.hasOwn(first.body.tasks[0], "summary"), false);
    const second = await f.get(records);
    assert.equal(second.status, 200); assert.equal(trace.count(), 2, "a settled home read retained only window metadata");
    assert.equal(second.body.tasks[0].summary, "Complete searchable summary");
    assert.deepEqual(second.body.packets.map(row => row.id), ["current", "legacy"]);
    assert.equal(Object.hasOwn(second.body.packets[0], "verification"), false);
    assert.equal(JSON.stringify(second.body).includes(f.privateText), false);
    const legacy = await f.get(f.route);
    assert.equal(legacy.body.tasks[0].nextAction, "Complete next action");
    assert.equal(legacy.body.packets[0].verification, "Full report verification");
    assert.equal(trace.count(), 3, "the richer legacy projection is loaded on demand");
    assert.deepEqual((await f.get(records)).body.tasks, second.body.tasks);
    assert.deepEqual((await f.get(records)).body.packets, second.body.packets);
    assert.deepEqual((await f.get(home)).body.tasks, first.body.tasks);
    assert.equal(trace.count(), 3);
  } finally { trace.restore(); }
});

test("a report missing its body does not block a full or window-only request that excludes reports", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, state => { delete state.packets[0].body; });
  const home = f.route.replace("includeTaskText=summary", "includeTaskText=false&includePackets=false");
  const full = home.replace("includeTaskText=false", "includeTaskText=true");
  assert.equal((await f.get(full)).body.tasks[0].goal, f.privateText);
  assert.equal((await f.get(home)).body.tasks[0].title, "Task");
});

test("a Windows reader queued behind a writer caches the generation it actually read",
  { skip: process.platform !== "win32", timeout: 15000 }, async t => {
  const f = await fixture(t), locked = Promise.withResolvers(), release = Promise.withResolvers(), waiting = Promise.withResolvers();
  const writer = withProjectLock(f.root, f.project, async state => {
    state.tasks[0].summary = "Committed while queued"; locked.resolve(); await release.promise;
  });
  await locked.promise;
  const original = fs.mkdir, lock = path.join(path.dirname(f.file), ".workflow.lock");
  fs.mkdir = async (dir, ...args) => {
    try { return await original(dir, ...args); }
    catch (error) { if (String(dir) === lock && error.code === "EEXIST") waiting.resolve(); throw error; }
  };
  const trace = traceReads(f.file);
  let timer;
  try {
    const records = f.route.replace("includeTaskText=summary", "includeTaskText=records");
    const queued = f.get(records);
    await Promise.race([waiting.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("records reader did not reach the held project lock")), 5000);
    })]);
    release.resolve(); await writer;
    assert.equal((await queued).status, 200);
    const home = await f.get(f.route.replace("includeTaskText=summary", "includeTaskText=false&includePackets=false"));
    assert.equal(home.status, 200);
    const next = await f.get(records);
    assert.equal(next.body.tasks[0].summary, "Committed while queued");
    assert.equal(trace.count(), 1, "records reuse the post-write snapshot");
  } finally { clearTimeout(timer); release.resolve(); await writer; fs.mkdir = original; trace.restore(); }
});

test("unchanged records reuse only the display projection and preserve exact task details and retired reports", async t => {
  const f = await fixture(t), trace = traceReads(f.file);
  try {
    const results = await Promise.all([f.get(f.route), f.get(f.route)]);
    assert.deepEqual(results.map(r => r.status), [200, 200]);
    assert.equal(trace.count(), 1);
    const first = results[0].body, second = (await f.get(f.route)).body;
    assert.deepEqual(second.tasks, first.tasks); assert.deepEqual(second.packets, first.packets);
    assert.equal(trace.count(), 1);
    assert.equal(second.tasks[0].summary, "Complete searchable summary");
    assert.equal(second.tasks[0].nextAction, "Complete next action"); assert.equal(second.tasks[0].queuedInstructions, 1);
    assert.equal(JSON.stringify(second).includes(f.privateText), false);
    assert.deepEqual(second.packets.map(p => p.id), ["current", "legacy"]);
    assert.equal(second.packets[0].verification, "Full report verification"); assert.equal(second.packets[0].bodyPreview.length, 240);
    const detail = await f.get("/api/task?id=task");
    assert.equal(detail.body.goal, f.privateText); assert.equal(detail.body.verification, f.privateText);
    assert.equal(trace.count(), 2, "exact detail remains a complete fresh read");
    const full = await f.get("/api/snapshot?includeTerminals=false&includeExecutionObservations=false");
    assert.equal(full.body.tasks[0].goal, f.privateText); assert.equal(trace.count(), 3);
  } finally { trace.restore(); }
});

test("workflow generations and independently edited legacy reports remain fresh", async t => {
  const f = await fixture(t); await f.get(f.route);
  await withProjectLock(f.root, f.project, state => { state.tasks[0].summary = "New summary"; state.tasks[0].revision++; });
  const trace = traceReads(f.file);
  try {
    const changed = await f.get(f.route); assert.equal(changed.body.tasks[0].summary, "New summary"); assert.equal(trace.count(), 1);
    await fs.writeFile(f.legacy, JSON.stringify({ ...f.legacyValue, body: "Fresh legacy preview" }));
    const legacy = await f.get(f.route);
    assert.equal(legacy.body.packets.find(p => p.id === "legacy").bodyPreview, "Fresh legacy preview");
    assert.equal(trace.count(), 1, "legacy discovery is independent of the unchanged workflow projection");
    await fs.unlink(f.legacy);
    assert.deepEqual((await f.get(f.route)).body.packets.map(p => p.id), ["current"]);
  } finally { trace.restore(); }
});

test("record rows keep searchable text, fallback actions and ownership while exact reads supply current detail", async t => {
  const f = await fixture(t);
  const summary = "Searchable text ".repeat(120) + "needle-at-end";
  const action = "Next action for detail ".repeat(200), verification = "Report evidence ".repeat(300);
  const at = "2026-12-02T00:00:00.000Z";
  await withProjectLock(f.root, f.project, state => {
    const task = state.tasks[0];
    Object.assign(task, { summary, nextAction: action, status: "blocked", lastPacketId: "current",
      execution: { agentId: "owner", agentType: "codex", runtime: "external", model: "gpt-5", modelSource: "channel",
        channel: { name: "recorded channel" }, settings: { effort: "high" } },
      run: { terminalId: "window", runId: "run" },
      progress: { schemaVersion: 1, stage: "verifying", startedAt: at, updatedAt: at, reportedModel: "gpt-5" } });
    state.tasks.push({ ...task, id: "fallback", summary: "", nextAction: "Full fallback ".repeat(80) });
    Object.assign(state.packets[0].metadata, { summary, verification, execution: task.execution });
  });
  const route = f.route.replace("includeTaskText=summary", "includeTaskText=records"), trace = traceReads(f.file);
  try {
    const old = await f.get(f.route), list = await f.get(route);
    assert.equal(list.status, 200);
    assert.equal(trace.count(), 1, "both lists use the same workflow generation");
    const row = list.body.tasks.find(task => task.id === "task"), report = list.body.packets.find(packet => packet.id === "current");
    assert.equal(row.summary, summary); assert.equal(report.summary, summary);
    assert.equal(row.lastPacketId, report.id); assert.equal(report.taskId, row.id);
    assert.deepEqual(report.execution, row.execution); assert.equal(row.execution.channel.name, "recorded channel");
    assert.equal(row.execution.agentId, "owner"); assert.equal(row.execution.runtime, "external");
    assert.deepEqual(row.run, { terminalId: "window", runId: "run" });
    assert.deepEqual(row.progress, { stage: "verifying", updatedAt: at, reportedModel: "gpt-5" });
    assert.equal(row.executionObservation.state, "unknown");
    assert.equal(list.body.tasks.find(task => task.id === "fallback").nextAction, "Full fallback ".repeat(80));
    assert.equal(report.bodyPreview, old.body.packets[0].bodyPreview);
    assert.equal(list.body.packets.find(packet => packet.id === "legacy").bodyPreview, "Legacy preview");
    const bytes = value => Buffer.byteLength(JSON.stringify(value));
    assert.ok(bytes(old.body) - bytes(list.body) >= bytes(action) + bytes(verification) - 4);
    assert.equal(row.nextAction, undefined); assert.equal(report.verification, undefined);
    assert.equal(old.body.tasks.find(task => task.id === "task").nextAction, action);
    assert.equal(old.body.packets[0].verification, verification);
    await withProjectLock(f.root, f.project, state => {
      state.tasks[0].nextAction = "Newest action"; state.packets[0].metadata.verification = "Newest report evidence";
    });
    const detail = await f.get("/api/task?id=task&includeRelatedReports=true"), packet = await f.get("/api/packet?id=current");
    assert.equal(detail.body.nextAction, "Newest action"); assert.equal(detail.body.verification, f.privateText);
    assert.equal(detail.body.related.reports[0].id, "current"); assert.equal(packet.body.verification, "Newest report evidence");
  } finally { trace.restore(); }
});

test("a control reads complete state and invalidates records even after a cached list", async t => {
  let controls = 0;
  const f = await fixture(t, { configure: async (root, input) => {
    const tasks = await listTasks(root, input.project); controls++;
    assert.ok(tasks[0].goal.startsWith("Synthetic private full task content"));
    await withProjectLock(root, input.project, state => { state.tasks[0].nextAction = "After control"; });
    return { action: "configured", terminal: { id: "window", project: input.project } };
  } });
  await f.get(f.route); await f.get(f.route);
  const token = (await f.get("/api/session")).body.controlToken;
  const response = await fetch(f.origin + "/api/terminals/window/configure", { method: "POST",
    headers: { Origin: f.origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ project: f.project, requestId: "control", expectedRevision: 1, title: "Task" }) });
  assert.equal(response.status, 202); assert.equal(controls, 1);
  assert.equal((await f.get(f.route)).body.tasks[0].nextAction, "After control");
});

test("the dashboard reuses legacy report previews without caching exact packet detail", async t => {
  const f = await fixture(t), trace = traceReads(f.legacy);
  try {
    await f.get(f.route); await f.get(f.route); assert.equal(trace.count(), 1);
    const detail = await f.get("/api/packet?id=legacy");
    assert.equal(detail.status, 200); assert.equal(detail.body.body, f.legacyValue.body); assert.equal(trace.count(), 2);
  } finally { trace.restore(); }
});

test("list-only active observations skip historical processes and exact details still observe them", async t => {
  const f = await fixture(t), completedPid = 410101, activePid = 410102, checks = [];
  await withProjectLock(f.root, f.project, state => {
    Object.assign(state.tasks[0], { status: "completed", run: { runnerPid: completedPid } });
    state.tasks.push({ ...state.tasks[0], id: "active", status: "in_progress", run: { runnerPid: activePid } });
  });
  t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0); checks.push(pid);
    throw Object.assign(new Error("synthetic exited process"), { code: "ESRCH" });
  });
  const route = f.route.replace("includeExecutionObservations=false", "includeExecutionObservations=active");
  const first = await f.get(route); assert.equal(first.status, 200);
  assert.deepEqual(checks, [activePid]);
  const complete = first.body.tasks.find(row => row.id === "task"), active = first.body.tasks.find(row => row.id === "active");
  assert.equal(complete.status, "completed"); assert.equal(complete.executionObservation.state, "unknown");
  assert.equal(complete.executionObservation.runner.alive, null); assert.equal(complete.executionObservation.observedAt, null);
  assert.equal(active.executionObservation.state, "interrupted"); assert.equal(first.body.executionObservationsIncluded, false);
  checks.length = 0;
  const detail = await f.get("/api/task?id=task"); assert.equal(detail.status, 200);
  assert.equal(detail.body.executionObservation.state, "idle"); assert.deepEqual(checks, [completedPid]);
  checks.length = 0;
  const full = await f.get(f.route.replace("includeExecutionObservations=false", "includeExecutionObservations=true"));
  assert.equal(full.body.executionObservationsIncluded, true); assert.deepEqual(checks.sort(), [completedPid, activePid]);
  await withProjectLock(f.root, f.project, state => { state.tasks.find(row => row.id === "task").status = "in_progress"; });
  checks.length = 0;
  const changed = await f.get(route); assert.equal(changed.body.tasks.find(row => row.id === "task").executionObservation.state, "interrupted");
  assert.deepEqual(checks.sort(), [completedPid, activePid]);
  assert.equal((await f.get(f.route.replace("includeExecutionObservations=false", "includeExecutionObservations=unsupported"))).status, 400);
});

test("one negotiated snapshot supplies searchable rows followed by observations for its own active tasks", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, state => {
    Object.assign(state.tasks[0], { status: "completed" });
    for (const [id, pid] of [["active-one", 410101], ["active-two", 410102]]) {
      state.tasks.push({ ...state.tasks[0], id, status: "in_progress", run: { runnerPid: pid } });
    }
  });
  t.mock.method(process, "kill", (_pid, signal) => {
    assert.equal(signal, 0);
    throw Object.assign(new Error("exited fixture process"), { code: "ESRCH" });
  });
  const route = f.origin + f.route.replace("includeTaskText=summary", "includeTaskText=records")
    .replace("includeExecutionObservations=false", "includeExecutionObservations=active");
  const trace = traceReads(f.file);
  let early;
  try {
    const complete = await request(route, { onSnapshot: data => { early = data; } });
    assert.equal(trace.count(), 1);
    assert.ok(early.tasks.every(row => row.executionObservation.state === "unknown"));
    assert.deepEqual(complete.packets, early.packets);
    assert.deepEqual(complete.tasks.map(row => row.id), early.tasks.map(row => row.id));
    assert.equal(complete.tasks.find(row => row.id === "active-two").executionObservation.runner.pid, 410102);
    assert.equal(complete.tasks.find(row => row.id === "active-one").executionObservation.state, "interrupted");
    assert.equal(complete.tasks.find(row => row.id === "task").executionObservation.state, "unknown");
    assert.equal(early.tasks[0].summary, "Complete searchable summary");
    assert.ok(!JSON.stringify(early).includes(f.privateText));
    const normal = await fetch(route);
    assert.match(normal.headers.get("content-type"), /application\/json/);
    assert.deepEqual((await normal.json()).tasks.map(row => row.executionObservation.state),
      complete.tasks.map(row => row.executionObservation.state));
    await withProjectLock(f.root, f.project, state => { for (const task of state.tasks) task.status = "completed"; });
    const idle = await request(route, { onSnapshot: () => assert.fail("no process checks require an early frame") });
    assert.equal(idle.tasks.length, complete.tasks.length);
  } finally { trace.restore(); }
});

test("split UTF-8 frames can paint before a delayed observation and a truncated stream cannot confirm it", async t => {
  let writer;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ start(value) { writer = value; } }),
    { headers: { "Content-Type": "application/x-ndjson" } }));
  const text = new TextEncoder(), pending = { state: "unknown" }, active = { state: "running" };
  const task = { id: "任务", status: "in_progress", executionObservation: pending };
  const first = text.encode(JSON.stringify({ tasks: [task] }) + "\n");
  for (const ending of [JSON.stringify([active]), "[]", "", "["]) {
    const shown = Promise.withResolvers();
    const result = request("http://fixture.invalid", { onSnapshot: shown.resolve });
    for (let i = 0; i < first.length; i += 2) writer.enqueue(first.slice(i, i + 2));
    const initial = await shown.promise;
    assert.deepEqual(initial.tasks, [task]);
    writer.enqueue(text.encode(ending)); writer.close();
    if (ending === JSON.stringify([active])) assert.deepEqual((await result).tasks[0].executionObservation, active);
    else await assert.rejects(result);
    assert.deepEqual(initial.tasks, [task]);
  }
});
