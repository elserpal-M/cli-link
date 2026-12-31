import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createDashboard } from "../src/dashboard.mjs";
import { createTask, registerAgent, withProjectLock, readWorkflowSnapshot } from "../src/workflow.mjs";
import { listPackets } from "../src/store.mjs";
import { listTerminals } from "../src/terminals.mjs";
import { readTerminalActivity } from "../src/terminal-activity.mjs";

const deferred = () => Promise.withResolvers();
const empty = () => ({ terminals: [] });
async function fixture(t, terminalService, { readOnly = true, root: existingRoot, listChannels } = {}) {
  const root = existingRoot ?? await mkdtemp(path.join(os.tmpdir(), "bridge-read-sharing-"));
  const noop = { monitor: () => ({ close: async () => {} }), list: async () => [] };
  const server = createDashboard({ root, project: "panel", readOnly, terminalService, listChannels, desktopWakeService: noop,
    diagnosticsService: noop, scheduleService: noop });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (!existingRoot) { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); }
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { root, url, server, get: route => fetch(url + route).then(async response => ({ status: response.status, body: await response.json() })) };
}

test("activity projection is separate from complete cards and excludes control data and unrelated work reads", async t => {
  const calls = [], id = randomUUID();
  const f = await fixture(t, { list: async (_root, _project, deps, options) => {
    calls.push(options);
    return { terminals: [{ id, project: "panel", agentId: "cli", agentType: "codex", title: "Synthetic window", revision: 3,
      runId: randomUUID(), nativeSessionId: randomUUID(), observation: { state: "running" },
      canOpen: true, cwd: "PRIVATE_WORKSPACE", model: "PRIVATE_CONFIGURATION", session: { state: "saved" },
      activity: { phase: "needs_input", event: "PermissionRequest", updatedAt: "2026-12-03T00:00:00.000Z", tool: "Read" } }] };
  } });
  await mkdir(path.join(f.root, "panel"), { recursive: true });
  await writeFile(path.join(f.root, "panel/workflow-state.json"), "synthetic unreadable workflow");
  const response = await f.get("/api/terminals?scope=all&projection=activity");
  assert.equal(response.status, 200); assert.equal(calls[0].projection, "activity");
  assert.equal(response.body.terminals[0].activity.phase, "needs_input");
  for (const field of ["cwd", "model", "session", "canOpen", "canConfigure", "relatedWork"])
    assert.equal(Object.hasOwn(response.body.terminals[0], field), false, field);
  assert.equal(JSON.stringify(response.body).includes("PRIVATE_"), false);
  assert.equal((await f.get("/api/terminals?projection=invalid")).status, 400);
  assert.equal(calls.length, 1);
});

test("channel menus and guard catalogs share pending discovery but later requests read afresh", { timeout: 15000 }, async t => {
  const started = deferred(), release = deferred(); let reads = 0;
  const channel = name => [{ id: "fixture-channel", name, agentType: "codex", available: true }];
  const f = await fixture(t, { list: empty }, { listChannels: async () => {
    const count = ++reads;
    if (count === 1) { started.resolve(); await release.promise; }
    return channel(count === 1 ? "Initial catalog" : "Changed catalog");
  } });
  const first = f.get("/api/cli-channels"); await started.promise;
  const policyRead = deferred(), originalRead = fs.readFile;
  fs.readFile = function(file, ...args) {
    const reading = originalRead.call(this, file, ...args);
    return String(file) === path.join(f.root, ".runtime/recovery-policy.json")
      ? reading.finally(() => policyRead.resolve()) : reading;
  };
  syncBuiltinESMExports();
  const second = f.get("/api/recovery-policy");
  try {
    await policyRead.promise; await nextTurn();
    assert.equal(reads, 1);
    release.resolve();
    const [menu, guard] = await Promise.all([first, second]);
    assert.equal(menu.status, 200); assert.equal(guard.status, 200);
    assert.equal(menu.body.channels[0].name, "Initial catalog");
    assert.equal(guard.body.channels[0].name, "Initial catalog");
    assert.equal((await f.get("/api/recovery-policy")).body.channels[0].name, "Changed catalog");
    assert.equal(reads, 2, "completed catalogs are not retained");
  } finally { release.resolve(); await Promise.allSettled([first, second]); fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("failed catalog discovery is cleared for the next explicit refresh", { timeout: 10000 }, async t => {
  let reads = 0;
  const f = await fixture(t, { list: empty }, { listChannels: async () => {
    if (++reads === 1) throw new Error("Synthetic catalog failure");
    return [{ id: "available", name: "Available", agentType: "codex" }];
  } });
  const failed = await f.get("/api/recovery-policy");
  assert.equal(failed.body.channelsAvailable, false);
  const retried = await f.get("/api/recovery-policy");
  assert.equal(retried.body.channelsAvailable, true); assert.equal(retried.body.channels[0].name, "Available");
  assert.equal(reads, 2);
});

test("controls never join an older channel catalog and its completion cannot poison later reads", { timeout: 15000 }, async t => {
  const started = deferred(), release = deferred(); let reads = 0;
  const f = await fixture(t, { list: empty }, { readOnly: false, listChannels: async () => {
    const count = ++reads;
    if (count === 1) { started.resolve(); await release.promise; }
    return [{ id: count === 1 ? "old" : "new", name: count === 1 ? "Old" : "New", agentType: "codex" }];
  } });
  await createTask(f.root, { project: "panel", taskId: "fixture", title: "Fixture", goal: "Synthetic catalog test" });
  const token = (await f.get("/api/session")).body.controlToken;
  const old = f.get("/api/recovery-policy"); await started.promise;
  try {
    const response = await fetch(f.url + "/api/cli-channels", { method: "POST",
      headers: { Origin: f.url, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ agentType: "codex", channelId: "new", expectedRevision: 0, requestId: "fresh-catalog" }) });
    assert.equal(response.status, 202); assert.equal(reads, 2);
    const fresh = await f.get("/api/recovery-policy");
    assert.equal(fresh.body.channels[0].name, "New"); assert.equal(reads, 3);
  } finally { release.resolve(); await old; }
  assert.equal((await f.get("/api/recovery-policy")).body.channels[0].name, "New");
  assert.equal(reads, 4);
});

test("one task detail reads its project once and retains all kinds of related report links", async t => {
  const f = await fixture(t, { list: async () => { assert.fail("unrelated windows must not be discovered"); } });
  await createTask(f.root, { project: "panel", taskId: "parent", title: "Parent", goal: "fixture" });
  await createTask(f.root, { project: "elsewhere", taskId: "parent", title: "Unrelated", goal: "fixture" });
  const packet = (id, metadata = {}) => ({ id, project: "panel", title: id, kind: "result", createdAt: "2026-12-01T00:00:00Z",
    body: "PRIVATE_FULL_BODY", metadata });
  await withProjectLock(f.root, "panel", state => {
    const parent = state.tasks[0];
    parent.reviewTaskId = "review"; parent.lastPacketId = "by-last-packet";
    state.tasks.push({ ...parent, id: "review", title: "Review", kind: "review", parentTaskId: "parent", reviewTaskId: null, lastPacketId: null });
    state.packets.push(packet("by-parent", { taskId: "parent" }), packet("by-review", { taskId: "review" }), packet("by-last-packet"),
      packet("retired", { taskId: "parent" }), packet("unrelated", { taskId: "other" }));
    state.workDeletions = [{ requestId: "deleted", state: "deleted", packetIds: ["retired"], taskIds: [], messageIds: [] }];
  });
  await mkdir(path.join(f.root, "panel", "packets"), { recursive: true });
  await writeFile(path.join(f.root, "panel", "packets", "legacy.json"), JSON.stringify(packet("legacy", { taskId: "parent" })));
  const originalRead = fs.readFile, reads = [];
  fs.readFile = async (file, ...args) => { reads.push(String(file)); return originalRead(file, ...args); };
  syncBuiltinESMExports();
  try {
    const result = await f.get("/api/task?id=review&includeRelatedReports=true");
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.related.members.map(value => value.id), ["parent", "review"]);
    assert.deepEqual(result.body.related.reports.map(value => value.id).sort(), ["by-last-packet", "by-parent", "by-review", "legacy"]);
    assert.doesNotMatch(JSON.stringify(result.body.related), /PRIVATE_FULL_BODY|bodyPreview/);
    assert.equal(reads.filter(file => file === path.join(f.root, "panel", "workflow-state.json")).length, 1);
    assert.ok(!reads.some(file => file.includes("elsewhere")), "another project's history is never opened");
    assert.equal((await f.get("/api/task?id=review&includeRelatedReports=maybe")).status, 400);
    assert.equal((await f.get("/api/task?id=missing&includeRelatedReports=true")).status, 404);
  } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("window links and task details use the first matching legacy parent and preserve each window's work order", async t => {
  const row = (id, agentId) => ({ id, agentId, project: "panel", agentType: "codex" });
  const f = await fixture(t, { list: async (root, project, deps) => {
    const tasks = await deps.listTasks(root, "panel");
    tasks.find(task => task.id === "first").title = "Discovery-only title";
    return { terminals: [row("one", "a"), row("two", "a"), row("three", "b"), row("unowned")] };
  } });
  const seed = await createTask(f.root, { project: "panel", taskId: "seed", title: "Seed", goal: "Private test goal." });
  const at = day => new Date(Date.UTC(2026, 11, day)).toISOString();
  const task = (id, priority, day, extra) => ({ ...seed, id, title: id, priority, updatedAt: at(day), ...extra });
  await withProjectLock(f.root, "panel", state => {
    state.tasks = [
      task("first", 5, 1, { reviewTaskId: "conflict" }), task("direct", 4, 3, { reviewTaskId: "other" }),
      task("other", 2, 2, { kind: "review", parentTaskId: "first", targetAgentId: "a" }),
      task("conflict", 1, 6, { kind: "review", parentTaskId: "direct", targetAgentId: "a", assignedAgentId: "a", execution: { agentId: "b" } }),
      task("orphan", 1, 4, { kind: "review", parentTaskId: "missing", assignedAgentId: "a" }),
      task("detached", 1, 6, { targetAgentId: "a" }),
    ];
  });
  const response = await f.get("/api/terminals?scope=all");
  assert.equal(response.status, 200);
  const keys = work => work.map(item => [item.id, item.updatedAt]);
  const first = [["detached", at(6)], ["first", at(6)], ["orphan", at(4)]];
  assert.deepEqual(response.body.terminals.map(terminal => keys(terminal.relatedWork)), [first, first, [["first", at(6)]], []]);
  assert.equal(response.body.terminals[0].relatedWork[1].title, "first");
  assert.doesNotMatch(JSON.stringify(response.body), /Private test goal/);
  const members = async id => {
    const result = await f.get("/api/task?id=" + id + "&includeRelatedReports=true");
    assert.equal(result.status, 200);
    return result.body.related.members.map(member => member.id);
  };
  assert.deepEqual(await members("conflict"), ["first", "other", "conflict"]);
  assert.deepEqual(await members("direct"), ["direct"]);
  assert.deepEqual(await members("orphan"), ["orphan"]);
});

test("the App catalog reuses visible project tasks, notices edits and skips archived-only projects", async t => {
  const f = await fixture(t, { list: empty });
  const conversationId = randomUUID(), agentId = "agy-app-" + conversationId;
  for (const project of ["panel", "archived"]) {
    const dir = path.join(f.root, ".runtime", "antigravity-app", project);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, agentId + ".json"), JSON.stringify({ project, agentId, conversationId,
      title: project, revision: 1, lifecycle: { state: project === "panel" ? "active" : "archived" } }));
    await registerAgent(f.root, { project, agentId, agentType: "antigravity", runtime: "external" });
    await createTask(f.root, { project, taskId: "task", targetAgentId: agentId, title: project, goal: "private" });
  }
  await withProjectLock(f.root, "panel", state => { state.tasks.push(null); });
  const file = project => path.join(f.root, project, "workflow-state.json");
  const original = fs.readFile, reads = [];
  fs.readFile = async (target, ...args) => { reads.push(String(target)); return original(target, ...args); };
  syncBuiltinESMExports();
  try {
    const titles = async () => {
      const response = await f.get("/api/antigravity-app");
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.connections.map(row => row.project), ["panel"]);
      return response.body.connections[0].relatedWork.map(item => item.title);
    };
    assert.deepEqual(await titles(), ["panel"]);
    assert.deepEqual(await titles(), ["panel"]);
    assert.equal(reads.filter(name => name === file("panel")).length, 1);
    assert.equal(reads.includes(file("archived")), false);
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "Updated"; });
    reads.length = 0;
    assert.deepEqual(await titles(), ["Updated"]);
    assert.equal(reads.filter(name => name === file("panel")).length, 0, "local commit already refreshed the compact projection");
    assert.equal(reads.includes(file("archived")), false);
    const changed = JSON.parse(await original(file("panel"), "utf8"));
    changed.tasks[0].title = "Changed by another process"; changed.revision++;
    await writeFile(file("panel"), JSON.stringify(changed));
    reads.length = 0;
    assert.deepEqual(await titles(), ["Changed by another process"]);
    assert.equal(reads.filter(name => name === file("panel")).length, 1, "external generations still require a fresh read");
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("overlapping snapshot and terminals display reads share once and settled results are not cached", { timeout: 10000 }, async t => {
  const started = deferred(), overlap = deferred(), release = deferred();
  let reads = 0, generations = 0;
  const f = await fixture(t, { readGeneration: async () => { if (++generations === 2) overlap.resolve(); return "same"; },
    list: async () => { reads++; started.resolve(); await release.promise; return empty(); } });
  const first = f.get("/api/snapshot?scope=all"); await started.promise;
  const second = f.get("/api/terminals?scope=all"); await overlap.promise; await nextTurn();
  assert.equal(reads, 1); release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(x => x.status), [200, 200]);
  assert.equal((await f.get("/api/terminals?scope=all")).status, 200); assert.equal(reads, 2);
});

test("home cards and activity share a pending generation check within their project scope", { timeout: 10000 }, async t => {
  const started = deferred(), release = deferred(), projects = [], lists = [];
  const f = await fixture(t, {
    readGeneration: async (_root, project) => {
      projects.push(project);
      if (project === null) { started.resolve(); await release.promise; }
      return "same";
    },
    list: async (_root, project, _deps, options) => {
      lists.push([project, options.client, options.limit, options.projection ?? "full"]);
      return empty();
    },
  });
  const cards = f.get("/api/terminals?scope=all&client=codex&limit=20"); await started.promise;
  const arrival = once(f.server, "request");
  const activity = f.get("/api/terminals?scope=all&projection=activity");
  try {
    await arrival;
    assert.equal((await f.get("/api/terminals?projection=activity")).status, 200);
    assert.deepEqual(projects, [null, "panel"]);
  } finally { release.resolve(); await Promise.allSettled([cards, activity]); }
  assert.deepEqual((await Promise.all([cards, activity])).map(row => row.status), [200, 200]);
  assert.deepEqual(lists[0], ["panel", "all", null, "activity"]);
  assert.deepEqual(lists.slice(1).sort((a, b) => a[1].localeCompare(b[1])),
    [[null, "all", null, "activity"], [null, "codex", 20, "full"]]);
  assert.equal((await f.get("/api/terminals?scope=all&projection=activity")).status, 200);
  assert.deepEqual(projects, [null, "panel", null]);
});

test("a failed shared read is cleared so the next request can retry", { timeout: 10000 }, async t => {
  const started = deferred(), overlap = deferred(), release = deferred();
  let reads = 0, generations = 0;
  const f = await fixture(t, { readGeneration: async () => { if (++generations === 2) overlap.resolve(); return "same"; },
    list: async () => { if (++reads === 1) { started.resolve(); await release.promise; throw new Error("synthetic failure"); } return empty(); } });
  const first = f.get("/api/snapshot?scope=all"); await started.promise;
  const second = f.get("/api/terminals?scope=all"); await overlap.promise; await nextTurn(); release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(x => x.status), [500, 500]);
  assert.equal((await f.get("/api/snapshot?scope=all")).status, 200); assert.equal(reads, 2);
});

test("project, all-project and dashboard roots do not share display work", { timeout: 10000 }, async t => {
  const release = deferred(), started = deferred(); let reads = 0;
  const service = { readGeneration: async () => "same", list: async () => { if (++reads === 4) started.resolve(); await release.promise; return empty(); } };
  const a = await fixture(t, service), b = await fixture(t, service);
  const requests = [a.get("/api/snapshot?project=one"), a.get("/api/snapshot?project=two"), a.get("/api/terminals?scope=all"), b.get("/api/terminals?scope=all")];
  await started.promise; assert.equal(reads, 4); release.resolve();
  assert.ok((await Promise.all(requests)).every(result => result.status === 200));
});

test("client scopes cannot join another client's pending window read", { timeout: 10000 }, async t => {
  const release = deferred(), started = deferred(), clients = [];
  const f = await fixture(t, { readGeneration: async () => "same", list: async (_root, _project, _deps, { client }) => {
    clients.push(client); if (clients.length === 3) started.resolve();
    await release.promise;
    return { terminals: client === "desktop" ? [] : [{ id: client, project: "panel", agentType: client }] };
  } });
  const requests = ["claude", "codex", "desktop"].map(client => f.get("/api/terminals?scope=all&client=" + client));
  await started.promise;
  assert.deepEqual([...clients].sort(), ["claude", "codex", "desktop"]);
  release.resolve();
  const results = await Promise.all(requests);
  assert.deepEqual(results.map(row => row.body.client), ["claude", "codex", "desktop"]);
  assert.deepEqual(results.map(row => row.body.terminals.map(terminal => terminal.agentType)), [["claude"], ["codex"], []]);
  assert.equal((await f.get("/api/terminals?client=unknown")).status, 400);
  assert.equal(clients.length, 3);
});

test("recent and full window reads keep independent limits, totals and in-flight work", { timeout: 10000 }, async t => {
  const release = deferred(), started = deferred(), joined = deferred(), limits = [];
  let checkingDuplicate = false;
  const f = await fixture(t, { readGeneration: async () => { if (checkingDuplicate) joined.resolve(); return "same"; },
    list: async (_root, _project, _deps, { limit }) => {
      limits.push(limit); if (limits.length === 3) started.resolve(); await release.promise;
      return { terminals: [], ...(limit === null ? {} : { limit, total: 37, hasMore: true }) };
    } });
  const requests = ["&limit=20", "&limit=5", ""].map(suffix => f.get("/api/terminals?scope=all&client=claude" + suffix));
  await started.promise;
  checkingDuplicate = true;
  const same = f.get("/api/terminals?scope=all&client=claude&limit=20");
  await joined.promise; await nextTurn(); assert.equal(limits.length, 3); release.resolve();
  const results = await Promise.all([...requests, same]);
  assert.ok(results.every(result => result.status === 200));
  assert.deepEqual(results.map(result => [result.body.limit, result.body.total, result.body.hasMore]),
    [[20, 37, true], [5, 37, true], [null, 0, false], [20, 37, true]]);
  for (const value of ["", "0", "-1", "1.5", "2e1", "2001", "NaN", " 20", "20x"])
    assert.equal((await f.get("/api/terminals?limit=" + encodeURIComponent(value))).status, 400);
  assert.equal(limits.length, 3, "bad limits never reach the terminal reader");
});

test("external terminal record and workflow changes prevent joining an older read", { timeout: 10000 }, async t => {
  const releases = [deferred(), deferred(), deferred()], starts = [deferred(), deferred(), deferred()]; let reads = 0;
  const f = await fixture(t, { list: async () => { const index = reads++; starts[index].resolve(); await releases[index].promise; return empty(); } });
  const first = f.get("/api/terminals?scope=all"); await starts[0].promise;
  const directory = path.join(f.root, ".runtime", "terminals", "panel"); await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, randomUUID() + ".json"), JSON.stringify({ revision: 1 }));
  const second = f.get("/api/terminals?scope=all"); await starts[1].promise;
  await mkdir(path.join(f.root, "panel"), { recursive: true });
  await writeFile(path.join(f.root, "panel", "workflow-state.json"), JSON.stringify({ schemaVersion: 2, revision: 1, tasks: [], agents: [], messages: [], packets: [] }));
  const third = f.get("/api/terminals?scope=all"); await starts[2].promise;
  assert.equal(reads, 3); releases.forEach(value => value.resolve());
  assert.ok((await Promise.all([first, second, third])).every(result => result.status === 200));
});

async function dashboardRecord(t) {
  const panel = await fixture(t, { list: listTerminals });
  const folder = path.join(panel.root, ".runtime", "terminals", "panel");
  const record = { schemaVersion: 1, id: randomUUID(), project: "panel", agentId: "window", agentType: "codex",
    revision: 1, status: "exited", title: "old", runId: randomUUID(), nativeSessionId: randomUUID(),
    homeDirectory: path.join(panel.root, "home"), createdAt: new Date().toISOString(), history: [], requests: [] };
  const file = path.join(folder, record.id + ".json");
  await mkdir(folder, { recursive: true });
  await writeFile(file, JSON.stringify(record));
  const replace = async title => {
    await writeFile(file + ".tmp", JSON.stringify({ ...record, title }));
    await fs.rename(file + ".tmp", file);
  };
  return { ...panel, file, record, replace, route: "/api/terminals?scope=all&projection=activity" };
}

test("a warm activity list checks each terminal once, skips Desktop and falls back on missing evidence", async t => {
  const panel = await dashboardRecord(t);
  const original = { stat: fs.stat, lstat: fs.lstat, readFile: fs.readFile, readdir: fs.readdir };
  let checks = 0, reads = 0, scans = 0, fail = false;
  for (const method of Object.keys(original)) fs[method] = function(target, ...args) {
    if (method === "readdir" && target === path.dirname(panel.file)) scans++;
    if (target === panel.file) {
      if (method === "readFile") reads++;
      else {
        checks++;
        if (fail) return Promise.reject(new Error("Synthetic version failure"));
      }
    }
    return original[method].call(this, target, ...args);
  };
  syncBuiltinESMExports();
  try {
    const title = async () => (await panel.get(panel.route)).body.terminals[0].title;
    assert.equal(await title(), "old");
    assert.deepEqual([checks, reads], [2, 1]);
    assert.equal(await title(), "old");
    assert.deepEqual([checks, reads, scans], [3, 1, 2]);
    assert.deepEqual((await panel.get(panel.route + "&client=desktop")).body.terminals, []);
    assert.deepEqual([checks, reads, scans], [3, 1, 2]);
    await panel.replace("new");
    assert.equal(await title(), "new");
    assert.deepEqual([checks, reads], [5, 2]);
    fail = true;
    await panel.replace("end");
    assert.equal(await title(), "end");
    assert.equal(await title(), "end");
    assert.equal(reads, 4);
  } finally { Object.assign(fs, original); syncBuiltinESMExports(); }
});

test("a later view discovers a new project with the same terminal id during another scan", { timeout: 10000 }, async t => {
  const panel = await dashboardRecord(t);
  const scanned = deferred(), release = deferred(), original = fs.lstat;
  let hold = true;
  fs.lstat = async function(target, ...args) {
    const result = await original.call(this, target, ...args);
    if (target === panel.file && hold) { hold = false; scanned.resolve(); await release.promise; }
    return result;
  };
  syncBuiltinESMExports();
  const first = panel.get(panel.route);
  const rows = response => response.body.terminals.map(row => [row.project, row.title]).sort();
  try {
    await scanned.promise;
    const folder = path.join(panel.root, ".runtime", "terminals", "second");
    await mkdir(folder);
    await writeFile(path.join(folder, path.basename(panel.file)), JSON.stringify({ ...panel.record, project: "second", title: "other" }));
    const arrival = once(panel.server, "request");
    const later = panel.get(panel.route + "&client=codex");
    await arrival;
    release.resolve();
    assert.deepEqual(rows(await later), [["panel", "old"], ["second", "other"]]);
    assert.deepEqual(rows(await panel.get("/api/terminals?projection=activity")), [["panel", "old"]]);
    assert.deepEqual(rows(await panel.get(panel.route)), [["panel", "old"], ["second", "other"]]);
  } finally {
    release.resolve(); fs.lstat = original; syncBuiltinESMExports();
    await first;
  }
});

test("a repeat display during its first scan checks replacements independently", { timeout: 10000 }, async t => {
  const panel = await dashboardRecord(t);
  assert.equal((await panel.get(panel.route)).body.terminals[0].title, "old");
  const scanned = deferred(), release = deferred(), original = fs.lstat;
  let hold = true;
  fs.lstat = async function(target, ...args) {
    const result = await original.call(this, target, ...args);
    if (target === panel.file && hold) { hold = false; scanned.resolve(); await release.promise; }
    return result;
  };
  syncBuiltinESMExports();
  const first = panel.get(panel.route);
  try {
    await scanned.promise;
    await panel.replace("new");
    const response = await fetch(panel.url + panel.route, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).terminals[0].title, "new");
  } finally {
    release.resolve(); fs.lstat = original; syncBuiltinESMExports();
    await first;
  }
  assert.equal((await panel.get(panel.route)).body.terminals[0].title, "new");
});

test("a later card request sees an atomic replacement while an activity scan holds the old file version", { timeout: 10000 }, async t => {
  const oldCard = deferred(), releaseCard = deferred(), oldVersion = deferred(), releaseVersion = deferred();
  const id = randomUUID();
  let cardReads = 0;
  const f = await fixture(t, { list: async (_root, _project, _deps, options) => {
    const row = JSON.parse(await fs.readFile(file, "utf8"));
    if (options.projection !== "activity" && ++cardReads === 1) { oldCard.resolve(); await releaseCard.promise; }
    return { terminals: [row] };
  } });
  const folder = path.join(f.root, ".runtime", "terminals", "panel"), file = path.join(folder, id + ".json");
  const row = title => JSON.stringify({ id, project: "panel", title });
  await mkdir(folder, { recursive: true }); await writeFile(file, row("old"));
  const cards = "/api/terminals?scope=all&client=codex&limit=20";
  const first = f.get(cards); await oldCard.promise;
  const original = fs.lstat;
  let hold = true;
  fs.lstat = async function(target, ...args) {
    const value = await original.call(this, target, ...args);
    if (target === file && hold) { hold = false; oldVersion.resolve(); await releaseVersion.promise; }
    return value;
  };
  syncBuiltinESMExports();
  const activity = f.get("/api/terminals?scope=all&projection=activity");
  try {
    await oldVersion.promise;
    await writeFile(file + ".tmp", row("new")); await fs.rename(file + ".tmp", file);
    const fresh = await fetch(f.url + cards, { signal: AbortSignal.timeout(5000) });
    assert.equal(fresh.status, 200); assert.equal((await fresh.json()).terminals[0].title, "new");
  } finally {
    releaseVersion.resolve(); releaseCard.resolve(); fs.lstat = original; syncBuiltinESMExports();
    await Promise.allSettled([first, activity]);
  }
  assert.equal((await first).body.terminals[0].title, "old");
  assert.equal((await activity).body.terminals[0].title, "new");
});

test("a control invalidates a pending generation scan and a failed replacement scan can retry", { timeout: 10000 }, async t => {
  const old = deferred(), started = deferred(), current = deferred();
  let checks = 0;
  const f = await fixture(t, {
    readGeneration: async () => {
      if (++checks === 1) { started.resolve(); await old.promise; }
      else if (checks === 2) { await current.promise; throw new Error("Synthetic generation failure"); }
      return "same";
    },
    list: empty, configure: async () => ({ action: "configured", terminal: { id: "synthetic", project: "panel" } }),
  }, { readOnly: false });
  const token = (await f.get("/api/session")).body.controlToken;
  const route = "/api/terminals?scope=all", requests = [f.get(route)];
  try {
    await started.promise;
    const edit = await fetch(f.url + "/api/terminals/synthetic/configure", { method: "POST",
      headers: { Origin: f.url, "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ project: "panel", requestId: "edit", expectedRevision: 1, title: "After" }) });
    assert.equal(edit.status, 202);
    let arrival = once(f.server, "request");
    requests.push(f.get(route + "&projection=activity")); await arrival;
    assert.equal(checks, 2, "a new request starts a scan after the control");
    old.resolve(); assert.equal((await requests[0]).status, 200);
    arrival = once(f.server, "request");
    requests.push(f.get(route + "&client=codex&limit=20")); await arrival;
    assert.equal(checks, 2, "the old scan cannot clear the pending replacement");
  } finally { old.resolve(); current.resolve(); await Promise.allSettled(requests); }
  assert.ok((await Promise.all(requests)).every(row => row.status === 200), "failed checks fall back to direct reads");
  assert.equal((await f.get(route)).status, 200); assert.equal(checks, 3);
});

test("management prechecks bypass shared reads and writes invalidate pending display work", { timeout: 10000 }, async t => {
  const releaseOld = deferred(), oldStarted = deferred(); let reads = 0, title = "Before";
  const terminal = () => ({ id: "synthetic", project: "panel", title });
  const service = { readGeneration: async () => "same", list: async () => {
    const snapshot = { terminals: [terminal()] }; if (++reads === 1) { oldStarted.resolve(); await releaseOld.promise; } return snapshot;
  }, configure: async (root, input) => {
    const precheck = await service.list(root, input.project); assert.equal(precheck.terminals[0].title, "Before");
    title = "After"; return { action: "configured", terminal: terminal() };
  } };
  const f = await fixture(t, service, { readOnly: false });
  const token = (await f.get("/api/session")).body.controlToken;
  const first = f.get("/api/terminals?scope=all"); await oldStarted.promise;
  const response = await fetch(f.url + "/api/terminals/synthetic/configure", { method: "POST", headers: { Origin: f.url, "X-Bridge-Token": token, "Content-Type": "application/json" }, body: JSON.stringify({ project: "panel", requestId: "edit", expectedRevision: 1, title: "After" }) });
  assert.equal(response.status, 202);
  const fresh = await f.get("/api/terminals?scope=all"); assert.equal(fresh.body.terminals[0].title, "After"); assert.equal(reads, 3);
  releaseOld.resolve(); assert.equal((await first).body.terminals[0].title, "Before");
});

test("an older completion cannot evict a newer generation's in-flight read", { timeout: 10000 }, async t => {
  const releases = [deferred(), deferred()], starts = [deferred(), deferred()], joined = deferred();
  let generation = "old", generations = 0, reads = 0;
  const f = await fixture(t, { readGeneration: async () => { if (++generations === 3) joined.resolve(); return generation; },
    list: async () => { const index = reads++; starts[index]?.resolve(); await releases[index]?.promise; return empty(); } });
  const first = f.get("/api/terminals?scope=all"); await starts[0].promise;
  generation = "new"; const second = f.get("/api/terminals?scope=all"); await starts[1].promise;
  releases[0].resolve(); await first;
  const third = f.get("/api/snapshot?scope=all"); await joined.promise; await nextTurn();
  assert.equal(reads, 2); releases[1].resolve();
  assert.ok((await Promise.all([second, third])).every(result => result.status === 200));
});

test("work snapshot returns Desktop data while the separate CLI read is still pending", { timeout: 10000 }, async t => {
  const started = deferred(), release = deferred(); let reads = 0;
  const f = await fixture(t, { readGeneration: async () => "same", list: async () => {
    reads++; started.resolve(); await release.promise;
    return { terminals: [{ id: "window", project: "window-only", agentType: "codex" }] };
  } });
  await registerAgent(f.root, { project: "panel", agentId: "desktop", agentType: "codex", runtime: "desktop" });
  await mkdir(path.join(f.root, ".runtime", "terminals", "window-only"), { recursive: true });
  const listing = f.get("/api/terminals?scope=all"); await started.promise;
  try {
    const response = await fetch(f.url + "/api/snapshot?scope=all&includeTerminals=false", { signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(body, "terminals"), false, "omitted cards are not a confirmed empty list");
    assert.deepEqual(body.agents.map(agent => agent.agentId), ["desktop"]);
    assert.deepEqual(body.projects, ["panel", "window-only"]);
    assert.equal(reads, 1, "the snapshot must not start or await another CLI list");
    const scoped = await f.get("/api/snapshot?includeTerminals=false");
    assert.deepEqual(scoped.body.projects, ["panel"]);
  } finally { release.resolve(); }
  assert.equal((await listing).body.terminals[0].id, "window");
  const legacy = await f.get("/api/snapshot?scope=all");
  assert.equal(legacy.body.terminals[0].id, "window", "default API callers still receive CLI cards");
  assert.equal(reads, 2);
});

test("omitting CLI cards preserves fresh work reads even when native history fails", { timeout: 10000 }, async t => {
  let reads = 0;
  const f = await fixture(t, { list: async () => { reads++; throw new Error("synthetic native history failure"); } });
  const route = "/api/snapshot?scope=all&includeTerminals=false";
  assert.deepEqual((await f.get(route)).body.agents, []);
  await registerAgent(f.root, { project: "panel", agentId: "new-desktop", agentType: "codex", runtime: "desktop" });
  const fresh = await f.get(route);
  assert.equal(fresh.status, 200); assert.equal(fresh.body.agents[0].agentId, "new-desktop");
  assert.equal(reads, 0);
  assert.equal((await f.get("/api/snapshot?includeTerminals=unknown")).status, 400);
  assert.equal(reads, 0);
  assert.equal((await f.get("/api/snapshot?includeTerminals=true")).status, 500);
  assert.equal(reads, 1);
});

test("one workflow read per displayed project retains project identity and refreshes the next request", { timeout: 10000 }, async t => {
  const f = await fixture(t, { list: async () => empty() });
  for (const project of ["panel", "other"]) {
    await registerAgent(f.root, { project, agentId: "same-agent", agentType: "codex", runtime: "desktop" });
    await createTask(f.root, { project, taskId: "same-task", title: project + " task", goal: "Synthetic goal" });
  }
  const files = new Map(["panel", "other"].map(project => [path.join(f.root, project, "workflow-state.json"), project]));
  const reads = new Map(), original = fs.readFile;
  fs.readFile = async function(file, ...args) {
    const project = files.get(String(file));
    if (project) reads.set(project, (reads.get(project) ?? 0) + 1);
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const first = await f.get("/api/snapshot?scope=all&includeTerminals=false");
    assert.equal(first.status, 200);
    assert.deepEqual(Object.fromEntries(reads), { other: 1, panel: 1 });
    assert.deepEqual(first.body.tasks.map(task => [task.project, task.id]).sort(), [["other", "same-task"], ["panel", "same-task"]]);
    assert.deepEqual(first.body.agents.map(agent => [agent.project, agent.agentId]).sort(), [["other", "same-agent"], ["panel", "same-agent"]]);
    await withProjectLock(f.root, "panel", state => {
      state.tasks[0].title = "Changed after first HTTP response";
      state.agents[0].lastSeenAt = "2000-01-01T00:00:00.000Z";
    });
    reads.clear();
    const second = await f.get("/api/snapshot?includeTerminals=false");
    assert.equal(second.status, 200);
    assert.deepEqual(Object.fromEntries(reads), { panel: 1 });
    assert.deepEqual(second.body.projects, ["panel"]);
    assert.equal(second.body.tasks[0].title, "Changed after first HTTP response");
    assert.equal(second.body.agents[0].stale, true);
    assert.equal(first.body.tasks.find(task => task.project === "panel").title, "panel task");
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("shared display workflow retains legacy packets, tombstones and pending deletion projection", async t => {
  const f = await fixture(t, { list: async () => empty() });
  const packet = (id, stamp) => ({ id, project: "panel", kind: "note", title: id, body: "Synthetic " + id,
    sender: "codex", createdAt: stamp });
  await withProjectLock(f.root, "panel", state => {
    state.packets = [packet("modern", "2026-01-02T00:00:00.000Z"), packet("modern-retired", "2026-01-03T00:00:00.000Z")];
    state.workDeletions = [
      { requestId: "pending", state: "cleanup_pending", target: { kind: "packet", id: "modern-retired" }, token: "synthetic",
        taskIds: [], packetIds: ["modern-retired", "legacy-retired"], messageIds: [], deletedAt: "2026-01-04T00:00:00.000Z", internalOnly: "not public" },
      { requestId: "finished", state: "deleted", packetIds: [] },
    ];
  });
  const folder = path.join(f.root, "panel", "packets"); await mkdir(folder);
  for (const id of ["legacy", "legacy-retired"]) await writeFile(path.join(folder, id + ".json"), JSON.stringify(packet(id, "2026-01-01T00:00:00.000Z")));
  const response = await f.get("/api/snapshot?includeTerminals=false");
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.packets.map(row => row.id), ["modern", "legacy"]);
  assert.deepEqual(response.body.packets.map(row => row.bodyPreview), ["Synthetic modern", "Synthetic legacy"]);
  assert.equal(response.body.pendingWorkDeletions.length, 1);
  assert.equal(response.body.pendingWorkDeletions[0].requestId, "pending");
  assert.equal(response.body.pendingWorkDeletions[0].project, "panel");
  assert.equal(Object.hasOwn(response.body.pendingWorkDeletions[0], "internalOnly"), false);
  await withProjectLock(f.root, "panel", state => { state.workDeletions[0].state = "deleted"; state.workDeletions[0].packetIds.push("legacy"); });
  assert.deepEqual((await listPackets(f.root, "panel")).map(row => row.id), ["modern"], "ordinary packet reads still use current tombstones");
  const refreshed = await f.get("/api/snapshot?includeTerminals=false");
  assert.deepEqual(refreshed.body.packets.map(row => row.id), ["modern"]);
  assert.deepEqual(refreshed.body.pendingWorkDeletions, []);
});

test("a legacy-only project still supplies agents and packets without a consolidated workflow file", async t => {
  const f = await fixture(t, { list: async () => empty() });
  const directory = path.join(f.root, "legacy");
  await mkdir(path.join(directory, "packets"), { recursive: true });
  await mkdir(path.join(directory, "agents"));
  await writeFile(path.join(directory, "agents", "desktop.json"), JSON.stringify({ agentId: "desktop", agentType: "codex", runtime: "desktop",
    status: "available", quality: "normal", lastSeenAt: new Date().toISOString() }));
  await writeFile(path.join(directory, "packets", "legacy-note.json"), JSON.stringify({ id: "legacy-note", project: "legacy", kind: "note",
    title: "Legacy", body: "Synthetic legacy", sender: "codex", createdAt: "2026-01-01T00:00:00.000Z" }));
  const response = await f.get("/api/snapshot?project=legacy&includeTerminals=false");
  assert.equal(response.status, 200);
  assert.equal(response.body.agents[0].agentId, "desktop");
  assert.equal(response.body.agents[0].project, "legacy");
  assert.deepEqual(response.body.packets.map(row => row.id), ["legacy-note"]);
  assert.deepEqual(response.body.pendingWorkDeletions, []);
});

test("window snapshots omit report IO while default records retain current reports and tombstones", async t => {
  const f = await fixture(t, { list: async () => empty() });
  await createTask(f.root, { project: "panel", taskId: "task", title: "Task", goal: "Synthetic goal" });
  const folder = path.join(f.root, "panel", "packets");
  await mkdir(folder);
  const file = path.join(folder, "legacy.json");
  await writeFile(file, "not valid JSON");
  const original = fs.readFile;
  let reportReads = 0;
  fs.readFile = async function(candidate, ...args) {
    if (String(candidate) === file) reportReads++;
    return original.call(this, candidate, ...args);
  };
  syncBuiltinESMExports();
  try {
    const route = "/api/snapshot?includeTerminals=false&includePackets=false";
    const home = await f.get(route);
    assert.equal(home.status, 200);
    assert.equal(home.body.tasks[0].id, "task");
    assert.equal(home.body.packetsIncluded, false);
    assert.equal(Object.hasOwn(home.body, "packets"), false, "not loaded is not an empty report collection");
    assert.equal(Object.hasOwn(home.body, "packetLimit"), false);
    assert.equal(reportReads, 0);
    assert.equal((await f.get("/api/snapshot?includeTerminals=false")).status, 500, "record reads still report corrupt legacy input");
    const packet = { id: "legacy", project: "panel", kind: "note", title: "Legacy", body: "Synthetic report",
      sender: "codex", createdAt: "2026-01-01T00:00:00.000Z" };
    await writeFile(file, JSON.stringify(packet));
    const records = await f.get("/api/snapshot?includeTerminals=false&includePackets=true");
    assert.equal(records.status, 200);
    assert.equal(records.body.packetsIncluded, true);
    assert.deepEqual(records.body.packets.map(row => row.id), ["legacy"]);
    await withProjectLock(f.root, "panel", state => {
      state.workDeletions = [{ requestId: "deleted", state: "deleted", packetIds: ["legacy"], taskIds: [], messageIds: [] }];
    });
    assert.deepEqual((await f.get("/api/snapshot?includeTerminals=false")).body.packets, [], "later report reads honor current tombstones");
    const readsBefore = reportReads;
    assert.equal((await f.get("/api/snapshot?includePackets=maybe")).status, 400);
    assert.equal(reportReads, readsBefore);
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("window snapshots omit only task text while records and details retain fresh project-scoped text", async t => {
  const f = await fixture(t, { list: async () => empty() });
  const textKeys = ["goal", "summary", "verification", "nextAction"];
  const projects = ["panel", "other"];
  for (const project of projects) {
    await createTask(f.root, { project, taskId: "same-task", title: project + " task", goal: project + " goal" });
    await withProjectLock(f.root, project, state => {
      Object.assign(state.tasks[0], {
        status: "blocked", needsInput: true, attempts: 2, revision: 3,
        assignedAgentId: "same-worker", targetAgentId: "same-worker", replyToAgentId: "controller",
        summary: project + " result", verification: project + " checks", nextAction: project + " follow-up",
        execution: { agentId: "same-worker", agentType: "claude", runtime: "external", attempt: 2 },
        run: { terminalId: project + "-window", runId: project + "-run", startedAt: state.tasks[0].createdAt },
        instructions: [{ requestId: project + "-instruction", status: "queued", body: "Fixture instruction" }],
      });
    });
  }
  const files = projects.map(project => path.join(f.root, project, "workflow-state.json"));
  const bytes = () => Promise.all(files.map(file => fs.readFile(file)));
  const before = await bytes();
  const route = "/api/snapshot?scope=all&includeTerminals=false&includePackets=false";
  const full = await f.get(route);
  const home = await f.get(route + "&includeTaskText=false");
  const summaries = await f.get(route + "&includeTaskText=summary");
  assert.equal(summaries.status, 200);
  assert.equal(full.status, 200); assert.equal(home.status, 200);
  assert.equal(full.body.taskTextIncluded, true); assert.equal(home.body.taskTextIncluded, false);
  assert.equal(full.body.tasks.length, 2); assert.equal(home.body.tasks.length, 2);
  for (const task of full.body.tasks) {
    const row = home.body.tasks.find(item => item.project === task.project && item.id === task.id);
    assert.ok(row);
    for (const key of textKeys) {
      assert.equal(typeof task[key], "string");
      assert.equal(Object.hasOwn(row, key), false, "omitted text is not a freshly empty field");
    }
    const identityAndStatus = value => {
      const copy = structuredClone(value);
      for (const key of textKeys) delete copy[key];
      delete copy.executionObservation.observedAt;
      return copy;
    };
    assert.deepEqual(identityAndStatus(row), identityAndStatus(task), "all identity, status and control fields survive");
    const summary = summaries.body.tasks.find(item => item.project === task.project && item.id === task.id);
    assert.deepEqual(identityAndStatus(summary), identityAndStatus(task));
    for (const key of ["summary", "nextAction"]) assert.equal(summary[key], task[key], "list previews and summary search remain complete");
    for (const key of ["goal", "verification"]) assert.equal(Object.hasOwn(summary, key), false, "detail-only text is not serialized for every list row");
    assert.equal(row.run.terminalId, task.project + "-window");
    assert.equal(row.queuedInstructions, 1);
    const detail = await f.get("/api/task?id=same-task&project=" + task.project + "&includeTaskText=false");
    assert.equal(detail.status, 200);
    for (const key of textKeys) assert.equal(detail.body[key], task[key]);
    assert.equal(detail.body.instructions[0].requestId, task.project + "-instruction");
  }
  assert.equal((await f.get(route + "&includeTaskText=true")).body.taskTextIncluded, true);
  assert.equal((await f.get(route + "&includeTaskText=maybe")).status, 400);
  assert.deepEqual(await bytes(), before, "display requests do not rewrite persisted workflow state");
  await withProjectLock(f.root, "panel", state => {
    for (const key of textKeys) state.tasks[0][key] = "Updated panel " + key;
    state.tasks[0].revision++;
  });
  const afterEdit = await bytes();
  const records = await f.get(route);
  const detail = await f.get("/api/task?id=same-task&project=panel");
  for (const key of textKeys) {
    assert.equal(records.body.tasks.find(task => task.project === "panel")[key], "Updated panel " + key);
    assert.equal(detail.body[key], "Updated panel " + key);
    assert.equal(records.body.tasks.find(task => task.project === "other")[key], full.body.tasks.find(task => task.project === "other")[key]);
  }
  assert.deepEqual(await bytes(), afterEdit, "fresh record and detail reads remain read-only");
});

test("window discovery and related work share each project's task read without exposing private task fields", async t => {
  const f = await fixture(t, { list: listTerminals });
  for (const project of ["panel", "other"]) {
    await createTask(f.root, { project, taskId: "same-task", title: project + " task", goal: "private fixture goal" });
    await withProjectLock(f.root, project, state => {
      state.tasks[0].execution = { agentId: "same-worker", runtime: "cli", agentType: "claude", startedAt: state.tasks[0].createdAt };
    });
  }
  const files = new Map(["panel", "other"].map(project => [path.join(f.root, project, "workflow-state.json"), project]));
  const reads = new Map(), original = fs.readFile;
  fs.readFile = async function(file, ...args) {
    const project = files.get(String(file));
    if (project) reads.set(project, (reads.get(project) ?? 0) + 1);
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    const first = await f.get("/api/terminals?scope=all&client=claude&limit=20");
    assert.equal(first.status, 200);
    assert.deepEqual(Object.fromEntries(reads), { other: 1, panel: 1 });
    assert.deepEqual(first.body.terminals.map(row => [row.project, row.relatedWork[0].title]).sort(), [["other", "other task"], ["panel", "panel task"]]);
    assert.equal(JSON.stringify(first.body).includes("private fixture goal"), false);
    assert.equal(Object.hasOwn(first.body, "readTasks"), false);
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "Changed on next request"; });
    reads.clear();
    const next = await f.get("/api/terminals?client=claude&limit=20");
    assert.equal(next.status, 200);
    // The one retained project depends on parallel read completion order.
    // A local commit refreshes it; external changes still trigger a new read.
    assert.ok((reads.get("panel") ?? 0) <= 1);
    assert.equal(reads.has("other"), false);
    assert.deepEqual(next.body.terminals.map(row => [row.project, row.taskTitle, row.relatedWork[0].title]), [["panel", "Changed on next request", "Changed on next request"]]);
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
});

test("window metadata drops task bodies while preserving worker settings, status and complete task details", async t => {
  let captured, displayed;
  const started = new Date(Date.now() - 1000).toISOString();
  const processDeps = { isAlive: () => true, readWorkerProcesses: async pids => pids.map(pid => ({
    pid, parentPid: 8000, startedAt: started, name: "codex.exe", settings: { model: "observed-model" },
  })) };
  const f = await fixture(t, { list: async (root, project, deps, options) => {
    captured = await deps.listTasks(root, project);
    displayed = await listTerminals(root, project, { ...processDeps, listTasks: async () => captured }, options);
    return displayed;
  } });
  const longText = "Private task details. ".repeat(12000);
  for (const [index, state] of ["working", "waiting", "completed"].entries()) {
    await createTask(f.root, { project: "panel", taskId: "metadata-" + state, title: state, goal: "Fixture goal" });
    await withProjectLock(f.root, "panel", snapshot => {
      const task = snapshot.tasks.find(task => task.id === "metadata-" + state);
      Object.assign(task, { goal: longText, status: state === "completed" ? "completed" : "in_progress",
        needsInput: state === "waiting" ? { question: longText } : null,
        execution: { agentId: "worker-" + state, agentType: "codex", runtime: "cli", startedAt: started,
          model: "requested-model", modelSource: "requested", channel: { id: "route", name: "Route" },
          settings: { model: "launch-model", effort: "high", sandbox: "workspace-write", approvalPolicy: "on-request" } },
        run: { workerPid: 9000 + index, runnerPid: 8000, workerRole: "implementation", startedAt: started, workerRecordedAt: started },
        progress: { reportedModel: "reported-model", updatedAt: started, summary: longText },
        checkpoint: { body: longText }, history: [{ summary: longText }],
      });
    });
  }
  const file = path.join(f.root, "panel/workflow-state.json"), before = await fs.readFile(file);
  const originalTasks = (await readWorkflowSnapshot(f.root, "panel")).tasks;
  const expected = await listTerminals(f.root, "panel", { ...processDeps, listTasks: async () => originalTasks }, { client: "codex", limit: 20 });
  const response = await f.get("/api/terminals?client=codex&limit=20");
  assert.equal(response.status, 200);
  assert.deepEqual(displayed, expected, "metadata produces the same windows as the full records");
  assert.deepEqual(response.body.terminals.map(row => row.activity.phase).sort(), ["exited", "needs_input", "working"]);
  assert.ok(response.body.terminals.every(row => row.recordedModel === "reported-model" && row.selectedChannelId === "route"));
  assert.equal(JSON.stringify(captured).includes("Private task details"), false);
  const windowMetadataBytes = Buffer.byteLength(JSON.stringify(captured)), completeTaskBytes = Buffer.byteLength(JSON.stringify(originalTasks));
  assert.ok(windowMetadataBytes < completeTaskBytes / 100);
  t.diagnostic(JSON.stringify({ windowMetadataBytes, completeTaskBytes, scope: "Synthetic task view, not process memory" }));
  const detail = await f.get("/api/task?id=metadata-working");
  assert.equal(detail.status, 200); assert.equal(detail.body.goal, longText);
  assert.deepEqual(await fs.readFile(file), before, "display projection does not rewrite or truncate stored work");
});

test("initial window projection preserves identity while leaving process liveness unobserved", async t => {
  const f = await fixture(t, { list: async () => empty() });
  await createTask(f.root, { project: "panel", taskId: "running-task", title: "Current work", goal: "Fixture goal" });
  await withProjectLock(f.root, "panel", state => {
    Object.assign(state.tasks[0], { status: "in_progress", assignedAgentId: "owner", attempts: 1,
      execution: { agentId: "owner", agentType: "codex", runtime: "external", attempt: 1 },
      run: { terminalId: "window", runId: "run", runnerPid: process.pid, workerPid: process.pid,
        startedAt: new Date().toISOString() } });
  });
  const file = path.join(f.root, "panel", "workflow-state.json"), before = await fs.readFile(file);
  const route = "/api/snapshot?includeTerminals=false&includePackets=false&includeTaskText=false";
  const initial = await f.get(route + "&includeExecutionObservations=false");
  const full = await f.get(route);
  assert.equal(initial.status, 200); assert.equal(full.status, 200);
  assert.equal(initial.body.executionObservationsIncluded, false);
  assert.equal(full.body.executionObservationsIncluded, true);
  const earlyTask = initial.body.tasks[0], observedTask = full.body.tasks[0];
  assert.deepEqual(earlyTask.executionObservation, { state: "unknown", observedAt: null,
    runner: { pid: process.pid, alive: null }, worker: { pid: process.pid, alive: null } });
  assert.equal(observedTask.executionObservation.state, "running");
  const withoutObservation = task => { const { executionObservation, ...rest } = task; return rest; };
  assert.deepEqual(withoutObservation(earlyTask), withoutObservation(observedTask));
  assert.equal(earlyTask.status, "in_progress"); assert.equal(earlyTask.attempts, 1);
  const detail = await f.get("/api/task?id=running-task&includeExecutionObservations=false");
  assert.equal(detail.body.executionObservation.state, "running", "a display hint cannot skip detail or control observations");
  assert.equal((await f.get(route + "&includeExecutionObservations=maybe")).status, 400);
  assert.deepEqual(await fs.readFile(file), before);
});

test("workflow changes during a pending window read give the next request a new related-work observation", async t => {
  const started = deferred(), release = deferred();
  let reads = 0;
  const f = await fixture(t, { list: async (root, project, deps) => {
    const tasks = await deps.listTasks(root, project);
    if (++reads === 1) { started.resolve(); await release.promise; }
    return { terminals: [{ id: "window", project, agentType: "claude", agentId: "worker", taskTitle: tasks[0].title }] };
  } });
  await registerAgent(f.root, { project: "panel", agentId: "worker", agentType: "claude", runtime: "external" });
  await createTask(f.root, { project: "panel", taskId: "task", title: "Before", goal: "Fixture goal", targetAgentId: "worker" });
  const first = f.get("/api/terminals"); await started.promise;
  try {
    await withProjectLock(f.root, "panel", state => { state.tasks[0].title = "After"; });
    const next = await f.get("/api/terminals");
    assert.equal(next.status, 200);
    assert.equal(reads, 2);
    assert.equal(next.body.terminals[0].relatedWork[0].title, "After");
  } finally { release.resolve(); }
  const previous = await first;
  assert.equal(previous.body.terminals[0].taskTitle, "Before");
  assert.equal(previous.body.terminals[0].relatedWork[0].title, "Before", "one display read does not mix task generations");
});

test("client/global displays share activity reads while controls and concurrent prechecks stay fresh", async t => {
  const record = { id: randomUUID(), project: "panel", agentId: "reader", agentType: "claude", runId: randomUUID(),
    nativeSessionId: randomUUID(), candidateSessionId: null, previousNativeSessionIds: [], title: "Display fixture" };
  const controlStarted = deferred(), finishControl = deferred(), calls = [], observers = [], processReaders = [];
  let controlRead = false;
  const f = await fixture(t, { readGeneration: async () => "fixture", list: async (_root, _project, deps = {}) => {
    calls.push(deps.readActivity);
    observers.push(deps.observeDisplayTerminal);
    processReaders.push(deps.readProcessStartTimes);
    const activity = await (deps.readActivity ?? readTerminalActivity)(record);
    if (controlRead && !deps.readActivity) { controlRead = false; controlStarted.resolve(); await finishControl.promise; }
    return { terminals: [{ ...record, activity, observation: { state: "idle" } }] };
  } }, { readOnly: false });
  record.homeDirectory = path.join(f.root, "home"); await mkdir(record.homeDirectory);
  const file = path.join(record.homeDirectory, "bridge-activity.json");
  await writeFile(file, JSON.stringify({ schemaVersion: 1, source: "claude_hook", terminalId: record.id, runId: record.runId,
    sessionId: record.nativeSessionId, phase: "idle", event: "Stop", updatedAt: new Date().toISOString() }));
  const originalOpen = fs.open; let opens = 0;
  fs.open = function(target, ...args) { if (String(target) === file) opens++; return originalOpen.call(this, target, ...args); };
  syncBuiltinESMExports();
  let post;
  try {
    const route = "/api/terminals?projection=activity";
    assert.equal((await f.get(route + "&client=claude")).status, 200);
    assert.equal((await f.get(route + "&scope=all")).status, 200);
    assert.equal(opens, 1); assert.equal(calls[0], calls[1]);
    assert.equal(typeof observers[0], "function"); assert.equal(observers[0], observers[1]);
    assert.equal(typeof processReaders[0], "function"); assert.equal(processReaders[0], processReaders[1]);
    const token = (await f.get("/api/session")).body.controlToken;
    controlRead = true;
    post = fetch(f.url + "/api/panel-state", { method: "POST", headers: { Origin: f.url,
      "X-Bridge-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "terminals", action: "archive", key: `terminal:panel:${record.id}`, archived: true }) });
    await controlStarted.promise;
    assert.equal((await f.get(route)).status, 200);
    assert.equal(calls[2], undefined); assert.equal(calls[3], undefined); assert.equal(opens, 3);
    assert.equal(observers[2], undefined, "control prechecks receive no display process evidence");
    assert.equal(observers[3], undefined, "reads during a control do not reuse earlier process evidence");
    assert.equal(processReaders[2], undefined); assert.equal(processReaders[3], undefined);
    finishControl.resolve(); assert.equal((await post).status, 200);
    assert.equal((await f.get(route)).status, 200); assert.equal(opens, 4);
    assert.notEqual(calls[4], calls[0], "control completion discards display retention");
    assert.notEqual(observers[4], observers[0], "control completion starts a fresh process-evidence epoch");
    assert.notEqual(processReaders[4], processReaders[0]);
    assert.equal((await f.get(route + "&scope=all")).status, 200); assert.equal(opens, 4);
    assert.equal(observers[5], observers[4]);
    assert.equal(processReaders[5], processReaders[4]);
  } finally { finishControl.resolve(); await post?.catch(() => {}); fs.open = originalOpen; syncBuiltinESMExports(); }
});
