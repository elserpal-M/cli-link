import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { listTerminals, listTerminalSessions, createTerminalDisplayObserver } from "../src/terminals.mjs";
import { createTask, registerAgent } from "../src/workflow.mjs";

test("brief windows retain ranked identities and live observations without worker, history or summary details", async t => {
  const f = await fixture(t, { count: 4 }), e = f.entries[1];
  const updatedAt = new Date(Date.parse(e.record.createdAt) + 1000).toISOString();
  await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, updatedAt }));
  const deny = () => { throw new Error("Unexpected worker or history read"); };
  const deps = { listTasks: deny, readWorkerProcesses: deny, readHistoryMetadata: deny, readHistoryDirectory: deny, readNativePreferences: deny };
  const brief = await f.list({ projection: "brief", limit: 2 }, deps);
  const summary = await f.list({ projection: "summary", limit: 2 }, deps);
  assert.deepEqual(brief.terminals.map(row => row.id), summary.terminals.map(row => row.id));
  assert.deepEqual(brief, { project: f.project, terminals: brief.terminals, total: 4, limit: 2, hasMore: true });
  assert.equal(brief.terminals.length, 2); assert.equal(brief.terminals[0].id, e.record.id);
  assert.equal(brief.terminals[0].lastUsedAt, updatedAt); assert.equal(brief.terminals[0].observation.state, "running");
  const fields = ["id", "project", "agentId", "agentType", "title", "revision", "status", "nativeSessionId", "runId",
    "autoReceive", "launchTaskId", "createdAt", "updatedAt", "lastUsedAt", "observation"];
  assert.deepEqual(brief.terminals, summary.terminals.map(row => Object.fromEntries(fields.map(key => [key, row[key]]))));
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) < Buffer.byteLength(JSON.stringify(summary)) * 0.6);
  const exact = await f.list({ projection: "brief", terminalIds: [e.record.id], limit: 1 }, deps);
  assert.deepEqual(exact, { project: f.project, terminals: [brief.terminals[0]], total: 1, limit: 1, hasMore: false });
});

test("exact window summaries avoid unrelated registry/history reads and expose group, task and uncertain receipt metadata", async t => {
  const f = await fixture(t, { count: 3 }), e = f.entries[0], owner = randomUUID();
  e.record.windowKey = `bridge-${e.record.id}-${e.record.runId.slice(0, 8)}`;
  e.record.nativeWindowGroup = { schemaVersion: 1, key: "bridge-desktop-" + "a".repeat(32), ownerKind: "desktop_thread", ownerId: owner, source: "task_reply", taskId: "old-task" };
  e.record.recover = true;
  e.record.codexRecovery = { runId: e.record.runId, state: "stopped", code: "delivery_unconfirmed", lastAttempt: { at: e.record.updatedAt, state: "unconfirmed", body: "Private delivery" } };
  await fs.writeFile(e.file, JSON.stringify(e.record));
  await registerAgent(f.root, { project: f.project, agentId: e.record.agentId, runtime: "external", agentType: "codex" });
  await registerAgent(f.root, { project: f.project, agentId: "new-controller", runtime: "desktop", agentType: "codex" });
  await createTask(f.root, { project: f.project, taskId: "waiting", title: "Assigned", goal: "Private task body",
    targetAgentId: e.record.agentId, replyToAgentId: "new-controller" });
  await fs.writeFile(f.entries[1].file, "unrelated malformed record");
  const deny = () => { throw new Error("Summary touched native history/config"); };
  const result = await listTerminals(f.root, f.project, { ...f.deps, readNativePreferences: deny, readHistoryMetadata: deny,
    readHistoryDirectory: deny, readWorkerProcesses: deny }, { terminalIds: [e.record.id], projection: "summary", limit: 20 });
  assert.equal(result.terminals.length, 1); assert.equal(f.counts.records, 1);
  const row = result.terminals[0];
  assert.equal(row.nativeSessionId, e.record.nativeSessionId); assert.equal(row.observation.state, "running");
  assert.equal(row.nativeWindow.group.ownerId, owner);
  assert.equal(row.recovery.lastAttempt.state, "unconfirmed");
  assert.deepEqual(row.work.pendingTaskIds, ["waiting"]); assert.equal(row.work.pendingTasks, 1);
  assert.doesNotMatch(JSON.stringify(row), /Private|homeDirectory|mcp|requests/);
  await assert.rejects(listTerminals(f.root, null, f.deps, { terminalIds: [e.record.id], projection: "summary" }), /one project/);
});

test("exact native lookup never inherits a previous or candidate session's window", async t => {
  const f = await fixture(t, { count: 2 }), e = f.entries[1];
  const old = randomUUID(), candidate = randomUUID();
  await f.replace(e, { ...e.record, previousNativeSessionIds: [old], candidateSessionId: candidate });
  for (const projection of ["brief", "summary", "full"]) {
    const options = { client: "claude", projection, limit: 1 };
    const empty = await f.list({ ...options, sessionIds: [old, candidate] });
    assert.deepEqual(empty, { project: f.project, terminals: [], limit: 1, total: 0, hasMore: false });
    const found = await f.list({ ...options, sessionIds: [old, e.record.nativeSessionId.toUpperCase()] });
    assert.deepEqual(found.terminals.map(row => row.id), [e.record.id]);
  }
});

test("exact native lookup signals a changed binding during ranking or observation", async t => {
  const f = await fixture(t), e = f.entries[0];
  for (const projection of ["brief", "summary", "full"]) {
    const options = { projection, sessionIds: [e.record.nativeSessionId], limit: 1 };
    const replace = () => f.replace(e, { ...e.record, revision: 2, nativeSessionId: randomUUID() });
    for (const change of [
      { readPanelState: async () => { await replace(); return { terminals: { items: {} } }; } },
      { observeDisplayTerminal: async () => { await replace(); return { state: "running" }; } },
      { observeDisplayTerminal: async () => { await f.replace(e, { ...e.record, runId: randomUUID() }); return { state: "running" }; } },
    ]) {
      await f.replace(e, e.record);
      await assert.rejects(f.list(options, change), { code: "terminal_binding_changed" });
    }
  }
});

test("summary claim requires one matching run, owner, client and attempt", async t => {
  const f = await fixture(t), e = f.entries[0], r = e.record;
  await registerAgent(f.root, { project: f.project, agentId: r.agentId, runtime: "external", agentType: r.agentType });
  const file = path.join(f.root, f.project, "workflow-state.json");
  const state = JSON.parse(await fs.readFile(file, "utf8"));
  const task = { project: f.project, id: "claim", status: "in_progress", revision: 2, attempts: 1,
    assignedAgentId: r.agentId, targetAgentId: r.agentId,
    execution: { runtime: "external", agentType: r.agentType, agentId: r.agentId, startedAt: r.createdAt, attempt: 1 },
    run: { terminalId: r.id, runId: r.runId, startedAt: r.createdAt, runnerPid: r.runnerPid, workerPid: r.cliPid } };
  const work = async tasks => {
    const snapshot = JSON.stringify({ ...state, tasks });
    await fs.writeFile(file, snapshot);
    const row = (await f.list({ projection: "summary", sessionIds: [r.nativeSessionId] })).terminals[0];
    assert.equal(await fs.readFile(file, "utf8"), snapshot);
    return row.work;
  };
  assert.equal((await work([task])).current.taskId, task.id);
  for (const rows of [
    [task, { ...task, id: "another" }], [{ ...task, project: "other" }], [{ ...task, assignedAgentId: "other" }],
    [{ ...task, attempts: 2 }], [{ ...task, execution: null }], [{ ...task, assignedAgentId: "other", targetAgentId: "other" }],
    ...[{ agentId: "other" }, { agentType: "claude" }, { runtime: "desktop" }, { startedAt: "2020-01-01T00:00:00Z" }]
      .map(fields => [{ ...task, execution: { ...task.execution, ...fields } }]),
  ]) {
    const observed = await work(rows);
    assert.equal(observed.current, null);
    assert.equal(observed.state, "unknown");
    assert.equal(observed.code, "claim_inconsistent");
  }
  const otherRun = await work([{ ...task, run: { ...task.run, runId: randomUUID() } }]);
  assert.equal(otherRun.current, null);
  assert.equal(otherRun.state, "observed");
});

test("record-search identities do not inspect live processes, activities or native preferences", async t => {
  const f = await fixture(t, { count: 3 });
  const deny = () => { throw new Error("Identity-only search touched native runtime"); };
  const result = await listTerminals(f.root, f.project, { ...f.deps, isAlive: deny, readActivity: deny,
    readWorkerProcesses: deny, readProcessStartTimes: deny, readNativePreferences: deny }, { projection: "identity" });
  assert.equal(result.terminals.length, 3);
  for (const [index, row] of result.terminals.entries()) {
    const source = f.entries.find(entry => entry.record.id === row.id)?.record;
    assert.ok(source, `Unknown identity ${index}`);
    assert.equal(row.title, source.title); assert.equal(row.nativeSessionId, source.nativeSessionId);
    assert.equal(Object.hasOwn(row, "homeDirectory"), false); assert.equal(Object.hasOwn(row, "activity"), false);
  }
  assert.equal(f.counts.alive, 0);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, { count = 1 } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-display-records-"));
  const root = path.join(base, "store"), project = "display", folder = path.join(root, ".runtime/terminals", project);
  await fs.mkdir(folder, { recursive: true });
  const stamp = new Date().toISOString(), entries = [];
  for (let i = 0; i < count; i++) {
    const agentType = ["codex", "claude", "antigravity"][i % 3];
    const record = { schemaVersion: 1, id: randomUUID(), project, agentId: `window-${i}`, agentType,
      runId: randomUUID(), nativeSessionId: randomUUID(), candidateSessionId: null, previousNativeSessionIds: [],
      title: `Window ${i}`, revision: 1, status: "running", homeDirectory: path.join(base, `home-${i}`),
      createdAt: stamp, updatedAt: stamp, lastUsedAt: stamp, launchRequestedAt: stamp, lastHeartbeatAt: stamp,
      runnerPid: 1001 + i * 2, cliPid: 1002 + i * 2, autoReceive: true, launchTaskId: "task",
      desktopSource: { threadId: randomUUID(), title: "Controller", linkedAt: stamp, privateField: "Private source" },
      history: [{ event: "old", detail: "Private history".repeat(2000) }], requests: [{ body: "Private request".repeat(1000) }] };
    record.history.push(...["runner", "cli"].map(role => ({ event: `${role}_started`, runId: record.runId, at: stamp,
      [`${role}Pid`]: record[`${role}Pid`] })));
    const file = path.join(folder, record.id + ".json"), activityFile = path.join(record.homeDirectory, "bridge-activity.json");
    const activity = { schemaVersion: 1, source: `${agentType === "antigravity" ? "antigravity" : agentType}_hook`, terminalId: record.id,
      runId: record.runId, sessionId: record.nativeSessionId, phase: "working", event: agentType === "antigravity" ? "PreInvocation" : "UserPromptSubmit", updatedAt: stamp };
    await fs.mkdir(record.homeDirectory); await fs.writeFile(file, JSON.stringify(record)); await fs.writeFile(activityFile, JSON.stringify(activity));
    entries.push({ record, file, activityFile, activity });
  }
  const original = { readFile: fs.readFile, lstat: fs.lstat }, counts = { records: 0, bytes: 0, alive: 0, files: [] };
  const control = { live: true, metadataError: null, afterRead: null, afterStat: null, processStarts: [] };
  fs.readFile = async function(file, ...args) {
    const result = await original.readFile.call(this, file, ...args);
    if (entries.some(entry => entry.file === String(file))) {
      counts.records++; counts.bytes += Buffer.byteLength(result); counts.files.push(String(file)); await control.afterRead?.(String(file));
    }
    return result;
  };
  fs.lstat = async function(file, ...args) {
    if (String(file) === control.metadataError) throw Object.assign(new Error("Synthetic metadata error"), { code: "EACCES" });
    const result = await original.lstat.call(this, file, ...args);
    if (entries.some(entry => entry.file === String(file))) await control.afterStat?.(String(file));
    return result;
  };
  syncBuiltinESMExports();
  const deps = { isAlive: () => { counts.alive++; return control.live; }, now: () => Date.parse(stamp),
    installationRoot: path.join(base, "installation"), baseEnv: { USERPROFILE: path.join(base, "user") },
    listTasks: async () => [], readWorkerProcesses: async () => [], readProcessStartTimes: async () => control.processStarts,
    codexQueueAvailable: false };
  t.after(async () => {
    Object.assign(fs, original); syncBuiltinESMExports();
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
    await fs.rm(base, { recursive: true, force: true });
  });
  return { root, base, project, folder, entries, counts, control, deps, original,
    list: (options = {}, extra = {}) => listTerminals(root, project, { ...deps, ...extra }, { projection: "activity", ...options }),
    async replace(entry, value, { preserveTime = false } = {}) {
      const before = await fs.stat(entry.file), temporary = entry.file + ".replace";
      await fs.writeFile(temporary, JSON.stringify(value)); await fs.rename(temporary, entry.file);
      if (preserveTime) await fs.utimes(entry.file, before.atime, before.mtime);
    } };
}

test("unchanged global activity reuses compact records but observes every process and activity afresh", async t => {
  const f = await fixture(t, { count: 3 });
  const protectedBytes = await Promise.all(f.entries.map(e => f.original.readFile(e.file)));
  const first = await f.list(); assert.equal(first.terminals.length, 3);
  assert.ok(first.terminals.every(row => row.observation.state === "running" && row.activity.phase === "working"));
  const cold = { ...f.counts };
  for (let i = 0; i < 3; i++) assert.deepEqual((await f.list()).terminals, first.terminals);
  assert.equal(f.counts.records, 3); assert.equal(f.counts.bytes, cold.bytes);
  assert.equal(f.counts.alive, cold.alive * 4);
  assert.equal(JSON.stringify(first).includes("Private"), false);
  f.control.live = false;
  for (const e of f.entries) await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, phase: "idle", event: "Stop" }));
  const stopped = await f.list();
  assert.ok(stopped.terminals.every(row => row.status === "exited" && row.observation.state === "exited" && row.activity.phase === "idle"));
  assert.equal(f.counts.records, 3);
  for (const [i, e] of f.entries.entries()) assert.deepEqual(await f.original.readFile(e.file), protectedBytes[i]);
  t.diagnostic(JSON.stringify({ registryFiles: 3, displayRequests: 5, coldRecordReads: cold.records, coldRecordBytes: cold.bytes,
    laterRecordReads: f.counts.records - cold.records, processChecks: f.counts.alive,
    scope: "Synthetic display reads; activity/PID checks remain fresh, no production timing or memory claim" }));
});

test("brief cards retain startup errors and never advertise stale or reused processes as running", async t => {
  const f = await fixture(t), e = f.entries[0];
  const first = async () => (await f.list({ projection: "brief" })).terminals[0];
  const stale = new Date(Date.parse(e.record.createdAt) - 120000).toISOString();
  await f.replace(e, { ...e.record, lastHeartbeatAt: stale });
  assert.equal((await first()).status, "unknown");
  f.control.processStarts = [e.record.runnerPid, e.record.cliPid].map(pid =>
    ({ pid, startedAt: new Date(Date.parse(e.record.createdAt) + 60000).toISOString() }));
  assert.equal((await first()).status, "exited");
  f.control.live = false;
  await f.replace(e, { ...e.record, status: "error", lastError: "executable_missing" });
  assert.equal((await first()).status, "error");
  await f.replace(e, { ...e.record, status: "starting" });
  assert.equal((await first()).status, "exited");
});

test("same-size replacement and in-place changes refresh activity identity; bad metadata cannot authorize reuse", async t => {
  const f = await fixture(t), e = f.entries[0];
  await f.list();
  await f.replace(e, { ...e.record, title: "Edited 0" }, { preserveTime: true });
  assert.equal((await f.list()).terminals[0].title, "Edited 0");
  await fs.writeFile(e.file, JSON.stringify({ ...e.record, title: "Edited 1" }));
  assert.equal((await f.list()).terminals[0].title, "Edited 1");
  f.control.metadataError = e.file;
  const count = f.counts.records;
  await f.list(); await f.list(); assert.equal(f.counts.records, count + 2);
  f.control.metadataError = null;
  await fs.writeFile(e.file, "invalid JSON"); await assert.rejects(f.list(), SyntaxError);
  await fs.unlink(e.file); assert.deepEqual((await f.list()).terminals, []);
  await fs.writeFile(e.file, JSON.stringify(e.record));
  assert.equal((await f.list()).terminals[0].title, "Window 0");
});

test("a record replaced during reading is returned once but never seeds a reusable old projection", async t => {
  const f = await fixture(t), e = f.entries[0];
  f.control.afterRead = async () => { f.control.afterRead = null; await f.replace(e, { ...e.record, title: "New run" }); };
  assert.equal((await f.list()).terminals[0].title, "Window 0");
  assert.equal((await f.list()).terminals[0].title, "New run");
  assert.equal((await f.list()).terminals[0].title, "New run");
  assert.equal(f.counts.records, 2);
});

test("cached activity metadata keeps exact process start evidence and never treats stored exited as proof", async t => {
  const f = await fixture(t), e = f.entries[0], at = new Date(Date.parse(e.record.createdAt) - 60000).toISOString();
  await f.replace(e, { ...e.record, status: "exited", lastHeartbeatAt: at });
  assert.equal((await f.list()).terminals[0].observation.state, "unknown");
  f.control.processStarts = ["runner", "cli"].map(role => ({ pid: e.record[`${role}Pid`],
    startedAt: new Date(Date.parse(e.record.createdAt) + 60000).toISOString() }));
  assert.equal((await f.list()).terminals[0].observation.state, "exited", "fresh PID reuse evidence changes the observation");
  assert.equal(f.counts.records, 1);
});

test("full and activity cards reuse exact replacement proof while session management still observes afresh", async t => {
  const f = await fixture(t), e = f.entries[0], at = new Date(Date.parse(e.record.createdAt) - 60000).toISOString();
  const installationRoot = path.join(f.base, "installation"), homeDirectory = path.join(installationRoot, "homes", "terminals", e.record.id);
  await fs.mkdir(homeDirectory, { recursive: true });
  await f.replace(e, { ...e.record, installationRoot, homeDirectory, status: "exited", lastHeartbeatAt: at });
  const before = await f.original.readFile(e.file);
  let queries = 0;
  const deps = { ...f.deps, observeDisplayTerminal: createTerminalDisplayObserver(),
    readProcessStartTimes: async pids => {
      queries++;
      return queries === 1 ? pids.map(pid => ({ pid, startedAt: new Date(Date.parse(e.record.createdAt) + 60000).toISOString() })) : [];
    } };
  for (const projection of ["full", "activity", "full", "activity"]) {
    const result = await listTerminals(f.root, f.project, deps, { projection });
    assert.equal(result.terminals[0].observation.state, "exited");
  }
  assert.equal(queries, 1, "four displays share one definitive process identity observation");
  const control = await listTerminalSessions(f.root, { project: f.project, terminalId: e.record.id }, deps);
  assert.equal(control.canManage, false, "the control cannot inherit a display-only exited decision");
  assert.equal(queries, 2);
  assert.deepEqual(await f.original.readFile(e.file), before);
  t.diagnostic(JSON.stringify({ displayRequests: 4, processIdentityQueries: 1, controlQueries: 1,
    scope: "Synthetic immutable run evidence; controls remain fresh, no production latency or memory claim" }));
});

test("cached activity reads preserve candidate and abandoned session ownership", async t => {
  const f = await fixture(t), e = f.entries[0];
  await f.replace(e, { ...e.record, nativeSessionId: null, candidateSessionId: e.record.nativeSessionId });
  assert.equal((await f.list()).terminals[0].activity.sessionId, e.record.nativeSessionId);
  await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, sessionId: randomUUID() }));
  assert.equal((await f.list()).terminals[0].activity, null);
  await f.replace(e, { ...e.record, nativeSessionId: null, candidateSessionId: null, previousNativeSessionIds: [e.record.nativeSessionId] });
  await fs.writeFile(e.activityFile, JSON.stringify(e.activity));
  assert.equal((await f.list()).terminals[0].activity, null);
  const newSession = randomUUID();
  await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, sessionId: newSession }));
  assert.equal((await f.list()).terminals[0].activity.sessionId, newSession);
  await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, runId: randomUUID(), sessionId: newSession }));
  assert.equal((await f.list()).terminals[0].activity, null);
  assert.equal(f.counts.records, 2);
});

test("activity readers own their small projection and roots with identical record IDs remain isolated", async t => {
  const f = await fixture(t), e = f.entries[0];
  await f.list({}, { readActivity: async record => {
    assert.equal(Object.hasOwn(record, "requests"), false);
    assert.equal(record.history.length, 2); record.history.length = 0;
    record.previousNativeSessionIds.push("private-mutation"); record.desktopSources[0].title = "Private mutation";
    return null;
  } });
  const next = await f.list({}, { readActivity: async record => {
    assert.equal(record.history.length, 2); assert.deepEqual(record.previousNativeSessionIds, []); return null;
  } });
  assert.equal(next.terminals[0].desktopSources[0].title, "Controller");
  const other = path.join(f.base, "other"), folder = path.join(other, ".runtime/terminals", f.project);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, e.record.id + ".json"), JSON.stringify({ ...e.record, title: "Other root" }));
  assert.equal((await listTerminals(other, f.project, f.deps, { projection: "activity" })).terminals[0].title, "Other root");
  assert.equal((await f.list()).terminals[0].title, "Window 0");
});

test("a client page and one recovery form read only their selected full records after discovery", async t => {
  const f = await fixture(t, { count: 9 });
  await f.list();
  const cold = { records: f.counts.records, bytes: f.counts.bytes };
  f.counts.files.length = 0;
  const page = await f.list({ projection: "full", client: "claude", limit: 1 });
  assert.equal(page.terminals.length, 1); assert.equal(page.total, 3); assert.equal(page.hasMore, true);
  assert.deepEqual(f.counts.files, [path.join(f.folder, page.terminals[0].id + ".json")]);
  const session = f.entries[0].record.nativeSessionId;
  f.counts.files.length = 0;
  const recovery = await f.list({ projection: "recovery", client: "codex", sessionIds: [session] });
  assert.equal(recovery.terminals.length, 1); assert.equal(recovery.terminals[0].nativeSessionId, session);
  assert.deepEqual(f.counts.files, [f.entries[0].file]);
  assert.equal(f.counts.records - cold.records, 2);
  assert.equal(JSON.stringify(recovery).includes("Private"), false);
  t.diagnostic(JSON.stringify({ registeredWindows:9, coldMetadataReads:cold.records, coldMetadataBytes:cold.bytes,
    laterClientAndSingleSessionReads:f.counts.records-cold.records, laterBytes:f.counts.bytes-cold.bytes,
    scope:'Synthetic I/O counts. Cold metadata still reads registry once; no production latency claim.' }));
});

test("selected full cards re-read changed settings and unfiltered callers keep the direct read", async t => {
  const f = await fixture(t), e = f.entries[0];
  await f.list();
  await f.replace(e, { ...e.record, revision: 2, recover: true, recoverySettings: { intervalSeconds: 180, maxMinutes: 30 } });
  const selected = await f.list({ projection: "recovery", client: "codex", sessionIds: [e.record.nativeSessionId] });
  assert.equal(selected.terminals[0].revision, 2); assert.equal(selected.terminals[0].recoverySettings.intervalSeconds, 180);
  f.counts.files.length = 0;
  await f.list({ projection: "recovery" });
  assert.deepEqual(f.counts.files, [e.file]);
});

test("selected full read rejects a changed native session and refreshes activity after a run replacement", async t => {
  const f = await fixture(t), e = f.entries[0];
  await f.list();
  const replacement = { ...e.record, runId: randomUUID(), nativeSessionId: randomUUID(), revision: 2 };
  const replaceDuringRank = async () => {
    await f.replace(e, replacement);
    await fs.writeFile(e.activityFile, JSON.stringify({ ...e.activity, runId: replacement.runId, sessionId: replacement.nativeSessionId }));
    return { terminals: { items: {} } };
  };
  const oldSession = await f.list({ projection: "recovery", client: "codex", sessionIds:[e.record.nativeSessionId], limit:1 }, {readPanelState:replaceDuringRank});
  assert.equal(oldSession.terminals.length, 0);
  await f.replace(e,e.record); await fs.writeFile(e.activityFile,JSON.stringify(e.activity));
  await f.list();
  const page = await f.list({ projection: "full", client: "codex", limit:1 }, {readPanelState:replaceDuringRank});
  assert.equal(page.terminals[0].runId,replacement.runId);
  assert.equal(page.terminals[0].activity.sessionId,replacement.nativeSessionId);
});

test("overlapping global activity and a client page share cold metadata but keep their own cards", { timeout: 10000 }, async t => {
  const f = await fixture(t, { count: 6 }), started = deferred(), overlap = deferred(), release = deferred();
  t.after(() => release.resolve());
  let scanned = 0;
  f.control.afterRead = async () => { if (f.counts.records === 6) started.resolve(); await release.promise; };
  const global = f.list(); await started.promise;
  f.control.afterStat = () => { if (++scanned === 6) overlap.resolve(); };
  const client = f.list({ projection: "full", client: "codex", limit: 1 });
  await overlap.promise; await nextTurn();
  try { assert.equal(f.counts.records, 6, "the second display joins the existing registry reads"); }
  finally { f.control.afterRead = null; f.control.afterStat = null; release.resolve(); }
  const [all, selected] = await Promise.all([global, client]);
  assert.equal(all.terminals.length, 6);
  assert.equal(selected.terminals.length, 1); assert.equal(selected.terminals[0].agentType, "codex");
  assert.equal(selected.total, 2); assert.equal(selected.hasMore, true);
  assert.equal(f.counts.records, 7, "only the selected full record is read again");
  assert.equal(JSON.stringify([all, selected]).includes("Private"), false);
  t.diagnostic(JSON.stringify({ registeredWindows: 6, overlappingDisplays: 2, metadataReads: 6,
    selectedFullReads: 1, totalRecordReads: f.counts.records, recordBytes: f.counts.bytes,
    scope: "Synthetic concurrent read counts; no production latency or memory claim" }));
});

test("a replaced generation never joins an older in-flight display or loses the new cache", { timeout: 10000 }, async t => {
  const f = await fixture(t), e = f.entries[0], started = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.control.afterRead = async () => { if (f.counts.records === 1) { started.resolve(); await release.promise; } };
  const old = f.list(); await started.promise;
  await f.replace(e, { ...e.record, title: "Edited 0" }, { preserveTime: true });
  const fresh = await f.list({ client: "codex" });
  assert.equal(fresh.terminals[0].title, "Edited 0");
  release.resolve(); assert.equal((await old).terminals[0].title, "Window 0");
  assert.equal((await f.list()).terminals[0].title, "Edited 0");
  assert.equal(f.counts.records, 2);
});

test("a failed shared display read is removed so unchanged files can retry", { timeout: 10000 }, async t => {
  const f = await fixture(t), started = deferred(), overlap = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.control.afterRead = async () => { started.resolve(); await release.promise; throw new Error("Synthetic display failure"); };
  const first = f.list(); await started.promise;
  f.control.afterStat = () => overlap.resolve();
  const second = f.list({ client: "codex" }), results = Promise.allSettled([first, second]);
  await overlap.promise; await nextTurn();
  try { assert.equal(f.counts.records, 1); }
  finally { release.resolve(); }
  const failures = await results;
  assert.ok(failures.every(result => result.status === "rejected" && result.reason.message === "Synthetic display failure"));
  f.control.afterRead = null; f.control.afterStat = null;
  assert.equal((await f.list()).terminals.length, 1); assert.equal(f.counts.records, 2);
});

test("unknown file identity and direct full reads cannot join pending display metadata", { timeout: 10000 }, async t => {
  const f = await fixture(t), e = f.entries[0], started = deferred(), overlap = deferred(), release = deferred();
  t.after(() => release.resolve());
  f.control.metadataError = e.file;
  f.control.afterRead = async () => {
    if (f.counts.records === 1) started.resolve();
    if (f.counts.records === 3) overlap.resolve();
    await release.promise;
  };
  const first = f.list(); await started.promise;
  const second = f.list({ client: "codex" });
  const direct = f.list({ projection: "recovery" });
  await overlap.promise; assert.equal(f.counts.records, 3); release.resolve();
  assert.ok((await Promise.all([first, second, direct])).every(result => result.terminals.length === 1));
});
