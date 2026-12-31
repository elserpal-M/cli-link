import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import nativeFs from "node:fs";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { configureTerminalRecovery, listTerminals } from "../src/terminals.mjs";
import { configureRecoverySessions, listRecoverySessions } from "../src/recovery-guard.mjs";
import { claudeMetadataKey } from "../src/claude-display-metadata.mjs";
import { inspectClaudeSession } from "../src/claude-history.mjs";

const at = "2026-12-02T00:00:00.000Z", now = Date.parse(at);
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-recovery-projection-"));
  const root = path.join(directory, "bridge"), installationRoot = path.join(directory, "installation");
  const user = path.join(directory, "user"), sharedProjects = path.join(user, ".claude/projects");
  await fs.mkdir(path.join(sharedProjects, "synthetic"), { recursive: true });
  await fs.mkdir(path.join(user, ".claude/sessions"), { recursive: true });
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    await fs.rm(directory, { recursive: true, force: true });
  });
  const live = new Set(), records = [], activities = new Map(), workers = [];
  const preferenceFiles = new Set(), metadataFiles = new Set(), sessionFiles = new Map();
  const counts = { preferences: 0, metadata: 0, contact: 0, tasks: 0, workers: 0, processStarts: 0 };
  const deps = { installationRoot, baseEnv: { USERPROFILE: user }, now: () => now,
    isAlive: pid => live.has(pid), codexQueueAvailable: true,
    readActivity: async record => activities.get(record.id) ?? null,
    readProcessStartTimes: async () => { counts.processStarts++; return []; },
    listTasks: async (_root, project) => { counts.tasks++; return workers.filter(task => task.project === project); },
    readWorkerProcesses: async () => { counts.workers++; return []; },
    nativeContactFs: Object.fromEntries(["lstat", "stat", "realpath", "opendir", "readlink", "readdir"].map(method =>
      [method, async (...args) => { counts.contact++; return fs[method](...args); }])),
  };
  const save = async record => {
    const folder = path.join(root, ".runtime/terminals", record.project);
    await fs.mkdir(folder, { recursive: true });
    await fs.mkdir(path.join(root, record.project), { recursive: true });
    await fs.writeFile(path.join(folder, record.id + ".json"), JSON.stringify(record));
  };
  const add = async (agentType, { state = "saved", sessionId = randomUUID(), ...extra } = {}) => {
    const id = randomUUID(), homeDirectory = path.join(installationRoot, "homes/terminals", id);
    const channel = { id: "channel-" + agentType, name: "Synthetic " + agentType, agentType };
    const record = { schemaVersion: 1, id, project: "projection", agentType, agentId: "synthetic-" + id,
      installationRoot, homeDirectory, nativeSessionId: sessionId, runId: randomUUID(), revision: 3,
      title: "Synthetic " + agentType, titleSource: "manual", cwd: directory, status: "created",
      createdAt: at, updatedAt: at, requests: [], history: [], recover: true,
      selectedChannelId: channel.id, recordedChannel: channel,
      recoverySettings: { settingsSource: "custom", intervalSeconds: 2, maxMinutes: 0 }, ...extra };
    await fs.mkdir(homeDirectory, { recursive: true });
    const preferenceFile = agentType === "antigravity" ? path.join(homeDirectory, ".gemini/antigravity-cli/settings.json")
      : path.join(homeDirectory, agentType === "claude" ? "settings.json" : "config.toml");
    await fs.mkdir(path.dirname(preferenceFile), { recursive: true });
    await fs.writeFile(preferenceFile, agentType === "codex" ? 'model = "native-codex"\nmodel_reasoning_effort = "high"\n'
      : JSON.stringify({ model: "native-" + agentType, effort: "low" }));
    preferenceFiles.add(preferenceFile);
    if (agentType === "claude") {
      if (state === "unshared") await fs.mkdir(path.join(homeDirectory, "projects"));
      else await fs.symlink(sharedProjects, path.join(homeDirectory, "projects"), process.platform === "win32" ? "junction" : "dir");
    }
    if (sessionId && !["missing", "unshared", "unavailable"].includes(state)) {
      const file = agentType === "claude" ? path.join(sharedProjects, "synthetic", sessionId + ".jsonl" + (state === "archived" ? ".bridge-archive" : ""))
        : agentType === "codex" ? path.join(homeDirectory, state === "archived" ? "archived_sessions" : "sessions", "rollout-" + sessionId + ".jsonl")
        : path.join(homeDirectory, ".gemini/antigravity-cli/conversations", sessionId + ".db");
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, agentType === "codex" ? JSON.stringify({ type: "session_meta", payload: { id: sessionId, source: "cli", cwd: directory } }) + "\n"
        : agentType === "claude" ? JSON.stringify({ type: "user", sessionId, cwd: directory, message: { role: "user", content: [] } }) + "\n" : "synthetic");
      sessionFiles.set(id, file);
      if (agentType !== "antigravity") metadataFiles.add(file);
    }
    if (state === "unavailable") record.homeDirectory = path.join(directory, "unowned", id);
    records.push(record); await save(record); return record;
  };
  return { root, directory, installationRoot, user, records, activities, workers, counts, deps, live,
    preferenceFiles, metadataFiles, sessionFiles, add, save };
}

function observePreferences(t, f) {
  const readFile = fs.readFile, stat = fs.stat;
  fs.readFile = async (file, ...args) => {
    if (f.preferenceFiles.has(String(file))) f.counts.preferences++;
    return readFile(file, ...args);
  };
  fs.stat = async (file, ...args) => {
    if (f.metadataFiles.has(String(file))) f.counts.metadata++;
    return stat(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFile = readFile; fs.stat = stat; syncBuiltinESMExports(); });
}
const running = (f, runnerPid, cliPid) => {
  f.live.add(runnerPid); f.live.add(cliPid);
  return { status: "running", runnerPid, cliPid, lastHeartbeatAt: at };
};

test("global activity keeps identities and approvals without opening native files", async t => {
  const f = await fixture(t);
  const cc = await f.add("claude", running(f, 7001, 7002));
  await f.add("codex", { state: "unavailable" });
  await f.add("antigravity");
  const approval = { id: randomUUID(), sessionId: cc.nativeSessionId, state: "pending", expiresAt: "2026-12-02T00:10:00.000Z" };
  f.activities.set(cc.id, { phase: "needs_input", event: "PermissionRequest", updatedAt: at, approval });
  observePreferences(t, f);
  const opened = [], original = nativeFs.createReadStream;
  nativeFs.createReadStream = function(file, ...args) { opened.push(String(file)); return original.call(this, file, ...args); };
  syncBuiltinESMExports();
  try {
    const result = await listTerminals(f.root, null, f.deps, { projection: "activity" });
    assert.equal(result.terminals.length, 3);
    const row = result.terminals.find(item => item.id === cc.id);
    assert.equal(row.observation.state, "running"); assert.deepEqual(row.activity.approval, approval);
    assert.equal(row.runId, cc.runId); assert.equal(row.agentId, cc.agentId);
    assert.equal(Object.hasOwn(row, "session"), false, "metadata does not assert native-session validity");
    assert.equal(Object.hasOwn(row, "canOpen"), false, "activity cannot authorize a launch");
    assert.equal(Object.hasOwn(row, "recoverySettings"), false);
    assert.equal(JSON.stringify(result).includes(f.installationRoot), false);
    assert.deepEqual(opened, []);
    assert.deepEqual(f.counts, { preferences: 0, metadata: 0, contact: 0, tasks: 1, workers: 0, processStarts: 0 });
    f.live.clear();
    const exited = (await listTerminals(f.root, null, f.deps, { projection: "activity" })).terminals.find(item => item.id === cc.id);
    assert.equal(exited.observation.state, "exited", "process evidence is refreshed independently of unchanged metadata");
  } finally { nativeFs.createReadStream = original; syncBuiltinESMExports(); }
});

test("one guard toggle reads only its target and returns a receipt without launch preferences or contact scans", async t => {
  const f = await fixture(t), first = await f.add("codex", running(f, 901, 902));
  const other = await f.add("codex", running(f, 903, 904));
  observePreferences(t, f);
  const inspected = [], readActivity = f.deps.readActivity;
  f.deps.readActivity = async record => { inspected.push(record.id); return readActivity(record); };
  const id = `codex-cli:${first.nativeSessionId}`;
  const result = await configureRecoverySessions(f.root, { project: first.project, sessionIds: [id], enabled: false,
    expectedRevisions: { [id]: first.revision } }, f.deps);
  assert.equal(result.results[0].ok, true); assert.equal(result.results[0].enabled, false);
  assert.deepEqual([...new Set(inspected)], [first.id]);
  for (const key of ["preferences", "metadata", "contact", "tasks", "workers"]) assert.equal(f.counts[key], 0, key);
  const saved = JSON.parse(await fs.readFile(path.join(f.root, ".runtime/terminals", first.project, first.id + ".json")));
  assert.equal(saved.runId, first.runId); assert.equal(saved.nativeSessionId, first.nativeSessionId);
  assert.equal(saved.revision, first.revision + 1); assert.equal(saved.recover, false);
  const untouched = JSON.parse(await fs.readFile(path.join(f.root, ".runtime/terminals", other.project, other.id + ".json")));
  assert.deepEqual(untouched, other);
});

test("building a full saved response cannot keep another window's guard toggle behind the project lock", { timeout: 10000 }, async t => {
  const f = await fixture(t), first = await f.add("codex", running(f, 911, 912)), second = await f.add("codex", running(f, 913, 914));
  const ready = Promise.withResolvers(), gate = Promise.withResolvers();
  const input = record => ({ project: record.project, terminalId: record.id, expectedRevision: record.revision,
    requestId: randomUUID(), expectedSessionId: record.nativeSessionId, expectedRunId: record.runId, enabled: false });
  const pending = configureTerminalRecovery(f.root, input(first), { ...f.deps,
    readActivity: async () => { ready.resolve(); await gate.promise; return null; } });
  try {
    await ready.promise;
    const saved = await configureTerminalRecovery(f.root, input(second), f.deps, { receiptOnly: true });
    assert.equal(saved.terminal.recover, false); assert.equal(saved.terminal.revision, second.revision + 1);
    assert.equal(saved.terminal.runId, second.runId);
  } finally { gate.resolve(); await pending; }
});

test("recovery projection skips native preferences, contact and workers while full cards retain them", async t => {
  const f = await fixture(t);
  for (const agentType of ["codex", "claude", "antigravity"]) await f.add(agentType);
  f.workers.push({ id: "synthetic-background", project: "projection", revision: 1, title: "Synthetic worker",
    cwd: f.directory, status: "in_progress", updatedAt: at, execution: { runtime: "cli", agentId: "background-only", agentType: "codex", startedAt: at },
    run: { runnerPid: 701, workerPid: 702, startedAt: at }, progress: { updatedAt: at } });
  observePreferences(t, f);
  const recovery = await listTerminals(f.root, null, f.deps, { projection: "recovery" });
  assert.equal(recovery.terminals.length, 3);
  assert.deepEqual(recovery.terminals.map(row => row.session.state).sort(), ["saved", "saved", "shared"]);
  assert.ok(recovery.terminals.every(row => !Object.hasOwn(row, "model") && !Object.hasOwn(row, "nativeContact")));
  assert.deepEqual(f.counts, { preferences: 0, metadata: 0, contact: 0, tasks: 0, workers: 0, processStarts: 0 });
  const full = await listTerminals(f.root, null, f.deps);
  assert.equal(full.terminals.length, 4);
  assert.equal(f.counts.preferences, 3);
  assert.equal(f.counts.metadata, 2);
  assert.ok(f.counts.contact > 0);
  assert.equal(f.counts.tasks, 1); assert.equal(f.counts.workers, 1);
  for (const record of f.records) {
    const row = full.terminals.find(row => row.id === record.id);
    assert.equal(row.model, "native-" + record.agentType);
    assert.equal(row.settingsSource, "native_preferences");
    assert.ok(Object.hasOwn(row, "nativeContact"));
  }
  assert.equal(full.terminals.find(row => row.kind === "background").nativeSessionId, null);
  const codex = f.records.find(record => record.agentType === "codex");
  await fs.writeFile(path.join(codex.homeDirectory, "config.toml"), 'model = "native-edited"\n');
  assert.equal((await listTerminals(f.root, null, f.deps, { projection: "full" })).terminals.find(row => row.id === codex.id).model, "native-edited");
});

test("both projections share native identity, run observation and recovery fields and a new request reads fresh", async t => {
  const f = await fixture(t), first = await f.add("codex", running(f, 101, 102));
  const reused = await f.add("codex", { status: "running", runnerPid: 103, lastHeartbeatAt: "2026-12-01T23:58:00.000Z" });
  const unknown = await f.add("codex", { status: "running", runnerPid: 104, lastHeartbeatAt: "2026-12-01T23:58:00.000Z" });
  await f.add("codex", { state: "archived", status: "exited" });
  f.live.add(103); f.live.add(104);
  reused.history.push({ event: "runner_started", at: reused.lastHeartbeatAt, runId: reused.runId, runnerPid: 103 });
  const current = { id: "current-channel", name: "Current", agentType: "codex" };
  first.selectedChannelId = current.id;
  first.channelSwitch = { runId: first.runId, channel: current, mode: "live", requestedAt: at };
  first.recoverySettings = { settingsSource: "default", intervalSeconds: 4, maxMinutes: 30,
    retryableErrors: ["rate_limit"], errorRules: { builtin: ["rate_limit"], custom: [] }, restartOnResourceMismatch: false };
  first.recoveryPolicyMemory = { channelKeys: ["codex:record-memory"] };
  first.codexRecovery = { runId: first.runId, state: "watching", code: "confirmed", attempts: 2, checkedAt: at, lastSentAt: at };
  first.sessionRecovery = { state: "requested", requestId: "synthetic-recovery", fromSessionId: first.nativeSessionId,
    toSessionId: randomUUID(), requestedAt: at, contextReadAt: at, code: "pending", claim: "private-claim" };
  reused.channelSwitch = { runId: randomUUID(), channel: current };
  reused.codexRecovery = { runId: randomUUID(), state: "stale-run" };
  f.activities.set(first.id, { recoveryPolicyMemory: { channelKeys: ["codex:ignored-memory"] } });
  f.activities.set(reused.id, { recovery: { state: "stopped", code: "manual_stop", checkedAt: at } });
  f.activities.set(unknown.id, { recoveryPolicyMemory: { channelKeys: ["codex:activity-memory"] } });
  for (const record of [first, reused]) await f.save(record);
  f.deps.readProcessStartTimes = async () => { f.counts.processStarts++; return [{ pid: 103, startedAt: at }]; };
  const full = await listTerminals(f.root, null, f.deps), recovery = await listTerminals(f.root, null, f.deps, { projection: "recovery" });
  for (const row of recovery.terminals) {
    const original = full.terminals.find(item => item.id === row.id);
    assert.deepEqual(row, Object.fromEntries(Object.keys(row).map(key => [key, original[key]])));
  }
  const rows = new Map(recovery.terminals.map(row => [row.id, row]));
  assert.equal(rows.get(first.id).observation.state, "running");
  assert.equal(rows.get(reused.id).observation.state, "exited");
  assert.equal(rows.get(unknown.id).observation.state, "unknown");
  assert.deepEqual(rows.get(first.id).channel, current);
  assert.deepEqual(rows.get(reused.id).channel, reused.recordedChannel);
  assert.equal(rows.get(reused.id).channelSwitch, null);
  assert.equal(rows.get(first.id).recoverySettings.restartOnResourceMismatch, false);
  assert.deepEqual(rows.get(first.id).recoverySettings.policyMemory, first.recoveryPolicyMemory);
  assert.deepEqual(rows.get(unknown.id).recoverySettings.policyMemory, f.activities.get(unknown.id).recoveryPolicyMemory);
  assert.equal(rows.get(first.id).recovery.state, "watching");
  assert.deepEqual(rows.get(reused.id).recovery, f.activities.get(reused.id).recovery);
  assert.equal(Object.hasOwn(rows.get(first.id).sessionRecovery, "claim"), false);
  assert.equal(f.counts.processStarts, 2, "each listing performs its own one shared PID identity query");
  const file = f.sessionFiles.get(first.id), archived = path.join(first.homeDirectory, "archived_sessions", path.basename(file));
  await fs.mkdir(path.dirname(archived), { recursive: true }); await fs.rename(file, archived);
  first.runId = randomUUID(); first.revision++; first.recover = false;
  await f.save(first); f.live.delete(101); f.live.delete(102); f.deps.codexQueueAvailable = false;
  const refreshed = (await listTerminals(f.root, null, f.deps, { projection: "recovery" })).terminals.find(row => row.id === first.id);
  assert.equal(refreshed.revision, first.revision); assert.equal(refreshed.runId, first.runId);
  assert.equal(refreshed.session.state, "archived"); assert.equal(refreshed.observation.state, "exited");
  assert.equal(refreshed.recover, false); assert.equal(refreshed.canRecover, false);
  assert.equal(refreshed.channelSwitch, null); assert.equal(refreshed.recovery, null);
});

test("the final recovery catalog keeps lifecycle, owner ambiguity and effective policy identical to full cards", async t => {
  const f = await fixture(t);
  const owner = await f.add("codex", { ...running(f, 201, 202), recoverySettings: { settingsSource: "default", restartOnResourceMismatch: false } });
  const copy = await f.add("codex", { sessionId: owner.nativeSessionId, project: "other", recover: false });
  const archived = await f.add("codex", { state: "archived" }), missing = await f.add("codex", { state: "missing" });
  const unavailable = await f.add("codex", { state: "unavailable", selectedChannelId: "unknown-channel" });
  await f.add("claude"); await f.add("claude", { state: "unshared" }); await f.add("antigravity");
  f.activities.set(unavailable.id, { recoveryPolicyMemory: { channelKeys: ["codex:channel-codex"] } });
  await fs.writeFile(path.join(f.root, ".runtime/recovery-policy.json"), JSON.stringify({ schemaVersion: 1, revision: 1,
    defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true }, rules: [{ id: "synthetic-limit", enabled: true,
      channelKeys: ["codex:channel-codex"], intervalSeconds: 7, maxMinutes: 20, disableGoal: false }] }));
  const catalog = [...new Map(f.records.map(record => {
    const client = record.agentType === "codex" ? "codex-cli" : record.agentType, id = `${client}:${record.nativeSessionId}`;
    return [id, { id, client, sessionId: record.nativeSessionId, title: record.title, archived: false }];
  })).values()];
  const read = projection => listRecoverySessions(f.root, { project: "projection", client: "all" }, { ...f.deps,
    catalog: async () => ({ sessions: catalog, sources: [], truncated: false }), listAppConnections: async () => [],
    recoveryChannel: async ({ terminal }) => terminal.channel?.id === terminal.selectedChannelId ? terminal.channel : null,
    listTerminals: (root, project, deps, options) => listTerminals(root, project, deps, { ...options, projection }),
  });
  const compare = async () => {
    const full = await read("full"), recovery = await read("recovery");
    assert.deepEqual(recovery, full);
    return new Map(recovery.sessions.map(row => [row.id, row]));
  };
  let rows = await compare(), id = `codex-cli:${owner.nativeSessionId}`;
  assert.equal(rows.get(id).canEnable, true); assert.equal(rows.get(id).revision, owner.revision);
  assert.equal(rows.get(id).restartOnResourceMismatch, false);
  assert.equal(rows.get(id).effectiveSettings.intervalSeconds, 7); assert.equal(rows.get(id).effectiveSettings.maxMinutes, 20);
  assert.equal(rows.has(`codex-cli:${archived.nativeSessionId}`), false);
  assert.equal(rows.has(`codex-cli:${missing.nativeSessionId}`), false);
  for (const record of f.records.filter(record => record.agentType !== "codex"))
    assert.equal(rows.has(`${record.agentType}:${record.nativeSessionId}`), true, "shared/unshared Claude and saved Antigravity sessions remain visible");
  const uncertain = rows.get(`codex-cli:${unavailable.nativeSessionId}`);
  assert.equal(uncertain.channelKnown, false); assert.equal(uncertain.effectiveSettings.intervalSeconds, 7);
  copy.recover = true; await f.save(copy);
  rows = await compare();
  assert.equal(rows.get(id).reason, "cli_session_ambiguous");
  assert.equal(rows.get(id).canEnable, false, "an idle copy with a residual guard still prevents choosing another owner");
  Object.assign(copy, running(f, 203, 204)); await f.save(copy);
  rows = await compare(); assert.equal(rows.get(id).reason, "cli_session_ambiguous");
});

test("invalid projections fail before terminal, preference or worker reads", async () => {
  await assert.rejects(listTerminals("unused", "projection", {}, { projection: "other" }), error => error.code === "invalid_request");
});

test("registered CC window and recovery cards reuse versioned titles while preferences and controls remain fresh", async t => {
  const f = await fixture(t), record = await f.add("claude"), file = f.sessionFiles.get(record.id);
  await fs.appendFile(file, JSON.stringify({ type: "assistant", text: "SYNTHETIC_BODY_".repeat(100000) }) + "\n"
    + JSON.stringify({ type: "user", sessionId: record.nativeSessionId, permissionMode: "plan" }) + "\n"
    + JSON.stringify({ type: "assistant", sessionId: record.nativeSessionId, message: { model: "synthetic-reported" }, effort: "high" }) + "\n"
    + JSON.stringify({ type: "custom-title", sessionId: record.nativeSessionId, customTitle: "Native renamed title" }) + "\n");
  const info = await fs.lstat(file), version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  await fs.writeFile(path.join(f.root, ".runtime/claude-recovery-metadata.json"), JSON.stringify({ schemaVersion: 1, entries: [{
    key: claudeMetadataKey(file), sessionId: record.nativeSessionId, version, valid: true,
    title: "Native renamed title", titleSource: "custom", cwd: f.directory.slice(0, 160) }] }));
  const original = nativeFs.createReadStream; let bytes = 0;
  nativeFs.createReadStream = function(target, ...args) {
    const stream = original.call(this, target, ...args); if (String(target) === file) stream.on("data", chunk => { bytes += chunk.length; });return stream;
  };
  syncBuiltinESMExports();
  try {
    const recovery = (await listTerminals(f.root, null, f.deps, { client: "claude", projection: "recovery" })).terminals[0];
    assert.equal(recovery.title, "Native renamed title");assert.equal(recovery.session.state, "shared");assert.ok(bytes > 0 && bytes < info.size / 4);
    bytes = 0;
    const full = (await listTerminals(f.root, null, f.deps, { client: "claude" })).terminals[0];
    assert.equal(full.title, recovery.title);assert.deepEqual(full.session, recovery.session);
    assert.ok(bytes > 0 && bytes < info.size / 4, "window cards must not rescan a complete unchanged transcript for its title");
    assert.equal(full.permissionMode, "plan");assert.equal(full.effort, "high");
    assert.equal(full.reportedModel, "synthetic-reported");assert.equal(full.model, "native-claude");
    bytes = 0;
    const control = await inspectClaudeSession({ homeDirectory: record.homeDirectory, userHomeDirectory: f.user, sessionId: record.nativeSessionId });
    assert.equal(control.title, full.title);assert.equal(bytes, info.size, "display reuse must not seed or bypass the native control reader");
    await fs.appendFile(file, JSON.stringify({ type: "custom-title", sessionId: record.nativeSessionId, customTitle: "Later native title" }) + "\n");
    bytes = 0;
    const changed = (await listTerminals(f.root, null, f.deps, { client: "claude" })).terminals[0];
    assert.equal(changed.title, "Later native title");assert.ok(bytes > info.size, "changed native files must bypass the stale display entry");
  } finally { nativeFs.createReadStream = original;syncBuiltinESMExports(); }
});
