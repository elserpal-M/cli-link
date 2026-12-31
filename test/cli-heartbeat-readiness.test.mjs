import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { createTerminal, runOwnedTerminal, deliverCodexRecovery, configureTerminalRecovery, listTerminals } from "../src/terminals.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { registerAgent } from "../src/workflow.mjs";

const deferred = () => Promise.withResolvers();
const stamp = value => new Date(value).toISOString();
const context = (at, model = "fresh-model", sandbox = "read-only", approval = "untrusted") =>
  JSON.stringify({ type: "turn_context", timestamp: stamp(at), payload: { model, effort: "high", sandbox_policy: { type: sandbox }, approval_policy: approval } }) + "\n";

async function fixtureDirectory(t, beforeCleanup = async () => {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-heartbeat-"));
  t.after(async () => {
    await beforeCleanup();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(directory)).isSymbolicLink(), false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function runner(t, overrides = {}) {
  let cleanup = async () => {};
  const directory = await fixtureDirectory(t, () => cleanup()), root = path.join(directory, "store"), project = "heartbeat";
  let clock = Date.parse("2026-11-04T00:00:00Z"), tick;
  const intervals = [], realInterval = globalThis.setInterval, realClear = globalThis.clearInterval;
  globalThis.setInterval = (callback, ms) => {
    intervals.push(ms);
    if (ms === 15000) tick = callback;
    return { unref() {} };
  };
  globalThis.clearInterval = () => {};
  const channel = { id: "synthetic", name: "Synthetic", agentType: "codex", host: "synthetic.invalid", protocol: "responses" };
  const deps = {
    installationRoot: path.join(directory, "installation"), baseEnv: { USERPROFILE: path.join(directory, "profile") },
    now: () => clock, pid: 300002, isAlive: pid => [300002, 300003].includes(pid), readProcessStartTimes: async () => [],
    listChannels: async () => [channel], launch: async () => ({ accepted: true }), listTasks: async () => [],
    codexQueueAvailable: false, replayConnection: async () => null,
    prepareChannel: async ({ homeDirectory }) => { await fs.mkdir(homeDirectory, { recursive: true }); return { channel, executable: "synthetic-cli", env: {} }; },
    prepareStartup: async () => ({}), installHooks: async () => {}, trustApprovalHooks: async () => {},
    registerAgent: async () => {}, heartbeatAgent: async () => {}, setAgentStatus: async () => {}, announce: () => {},
    heartbeatNow: () => clock, ...overrides,
  };
  const started = deferred(), close = deferred();
  let running; const releases = [];
  cleanup = async () => {
    for (const release of releases) release();
    close.resolve();
    await running?.catch(() => {});
    globalThis.setInterval = realInterval; globalThis.clearInterval = realClear;
  };
  const created = (await createTerminal(root, { project, cwd: directory, title: "Heartbeat fixture", agentType: "codex",
    channelId: channel.id, requestId: "create", autoReceive: false, recover: false }, deps)).terminal;
  const file = path.join(root, ".runtime", "terminals", project, created.id + ".json");
  const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
  const patch = async change => fs.writeFile(file, JSON.stringify({ ...await read(), ...change }));
  const record = await read(), identity = { project, terminalId: record.id, runId: record.runId };
  running = runOwnedTerminal(root, identity, { ...deps, runCli: async options => {
    await options.onSpawn(300003); started.resolve(); await close.promise; return { exitCode: 0, signal: null };
  } });
  running.catch(started.reject);
  await started.promise;
  assert.deepEqual(intervals, [15000, 1000], "Heartbeat and guard schedules stay unchanged");
  const home = record.homeDirectory;
  const session = async (id, { folder = "sessions", source = "cli", headerId = id, padding = 0, body = "", raw } = {}) => {
    const file = path.join(home, folder, `rollout-${id}.jsonl`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, raw ?? JSON.stringify({ type: "session_meta", payload: { id: headerId, source, padding: "x".repeat(padding) } }) + "\n" + body);
    return file;
  };
  return { directory, root, project, file, home, read, patch, session, identity, deps,
    onCleanup: release => releases.push(release),
    advance: ms => { clock += ms; }, tick: () => tick(),
    finish: async (expectedError) => {
      // Only this fixture's synthetic recordings are removed. Exit discovery is
      // covered separately and need not reread the deliberately long test header.
      for (const folder of ["sessions", "archived_sessions"]) await fs.rm(path.join(home, folder), { recursive: true, force: true });
      close.resolve();
      if (expectedError) await assert.rejects(running, { code: expectedError });
      else await running;
    },
  };
}

function traceReads(t, target, beforeRead = async () => {}) {
  const original = fs.open, lengths = [];
  fs.open = async (...args) => {
    const handle = await original(...args);
    if (path.resolve(String(args[0])) === path.resolve(target)) {
      const read = handle.read.bind(handle);
      handle.read = async (...args) => { lengths.push(args[2]); await beforeRead(args[2]); return read(...args); };
    }
    return handle;
  };
  syncBuiltinESMExports();
  const restore = () => { fs.open = original; syncBuiltinESMExports(); };
  t.after(restore);
  return { lengths, restore };
}

test("known Codex heartbeat inspects once without byte discovery and reads fresh native permissions", async t => {
  const f = await runner(t), id = randomUUID();
  await f.patch({ nativeSessionId: id, sessionRecovery: { state: "starting" } });
  const file = await f.session(id, { padding: 22200, body: context(f.deps.now() + 1) });
  const trace = traceReads(t, file);
  f.advance(15000); await f.tick();
  let saved = await f.read();
  assert.equal(saved.nativeSessionId, id); assert.equal(saved.sessionRecovery.state, "ready");
  assert.equal(saved.sessionRecovery.toSessionId, id);
  assert.equal(saved.model, "fresh-model"); assert.equal(saved.sandbox, "read-only"); assert.equal(saved.approvalPolicy, "untrusted");
  assert.equal(trace.lengths.filter(size => size === 1).length, 0);
  assert.equal(trace.lengths.filter(size => size === 65536).length, 1, "Reuse the exact catalog inspection for preferences");
  trace.lengths.length = 0;
  await fs.appendFile(file, context(f.deps.now() + 1, "changed-model", "workspace-write", "on-request"));
  f.advance(15000); await f.tick(); saved = await f.read();
  assert.equal(saved.model, "changed-model"); assert.equal(saved.effort, "high");
  assert.equal(saved.sandbox, "workspace-write"); assert.equal(saved.approvalPolicy, "on-request");
  assert.equal(saved.lastHeartbeatAt, stamp(f.deps.now()));
  assert.equal(trace.lengths.filter(size => size === 65536).length, 1);
  assert.equal(trace.lengths.includes(1), false);
  await f.finish();
});

test("the runner keeps a read-only turn through a settings refresh and accepts a later idle change", async context => {
  const session = await runner(context), id = randomUUID(), turnId = randomUUID();
  const line = (type, payload) => JSON.stringify({ timestamp: stamp(session.deps.now() + 1), type, payload }) + "\n";
  const refresh = () => line("event_msg", { type: "thread_settings_applied", thread_id: id, thread_settings: {
    model: "updated-model", reasoning_effort: "max", approval_policy: "on-request",
    permission_profile: { type: "managed" }, active_permission_profile: { id: ":workspace" },
  } });
  await session.patch({ nativeSessionId: id, sandbox: "read-only", approvalPolicy: "never" });
  const file = await session.session(id, { body: line("event_msg", { type: "task_started", turn_id: turnId })
    + line("turn_context", { turn_id: turnId, sandbox_policy: { type: "read-only" }, approval_policy: "never" }) + refresh() });
  session.advance(15000); await session.tick();
  const active = await session.read();
  assert.equal(active.sandbox, "read-only");
  assert.equal(active.approvalPolicy, "never");
  assert.equal(active.model, "updated-model");
  assert.equal(active.effort, "max");
  await fs.appendFile(file, line("event_msg", { type: "task_complete", turn_id: turnId }) + refresh());
  session.advance(15000); await session.tick();
  const idle = await session.read();
  assert.equal(idle.sandbox, "workspace-write");
  assert.equal(idle.approvalPolicy, "on-request");
  await session.finish();
});

test("known unavailable or retired sessions never fall back to discovery or adopt their preferences", async t => {
  for (const scenario of ["missing", "archived", "invalid", "wrong_source", "wrong_id", "retired"]) await t.test(scenario, async t => {
    const f = await runner(t), id = randomUUID();
    await f.patch({ nativeSessionId: id, sessionRecovery: { state: "starting" }, model: "kept-model",
      previousNativeSessionIds: scenario === "retired" ? [id] : [] });
    const file = await f.session(id, { folder: scenario === "archived" ? "archived_sessions" : "sessions",
      source: scenario === "wrong_source" ? "desktop" : "cli", headerId: scenario === "wrong_id" ? randomUUID() : id,
      raw: scenario === "invalid" ? "invalid-header\n" + context(f.deps.now() + 1) : undefined,
      body: context(f.deps.now() + 1) });
    if (scenario === "missing") await fs.rm(file);
    const trace = traceReads(t, file);
    f.advance(15000); await f.tick();
    const saved = await f.read();
    assert.equal(saved.nativeSessionId, id); assert.equal(saved.sessionRecovery.state, "starting");
    assert.equal(saved.model, "kept-model"); assert.equal(saved.sandbox, null); assert.equal(saved.approvalPolicy, null);
    assert.equal(saved.lastHeartbeatAt, stamp(f.deps.now()));
    assert.equal(trace.lengths.includes(1), false);
    await f.finish();
  });
});

test("a slow heartbeat coalesces elapsed ticks and the next tick reads changed native preferences", async t => {
  const f = await runner(t), id = randomUUID();
  await f.patch({ nativeSessionId: id });
  const file = await f.session(id, { body: context(f.deps.now() + 1) });
  const before = await f.read(), entered = deferred(), release = deferred();
  let blocked = false;
  const trace = traceReads(t, file, async size => {
    if (size === 65536 && !blocked) { blocked = true; entered.resolve(); await release.promise; }
  });
  f.onCleanup(() => release.resolve());
  f.advance(15000); const first = f.tick(); await entered.promise;
  const elapsed = [];
  for (let index = 0; index < 4; index++) { f.advance(15000); elapsed.push(f.tick()); }
  release.resolve(); await Promise.all([first, ...elapsed]);
  assert.equal(trace.lengths.filter(size => size === 65536).length, 1, "Missed ticks must not replay catalog reads after the slow read finishes");
  let saved = await f.read();
  assert.equal(saved.lastHeartbeatAt, stamp(f.deps.now()));
  for (const field of ["runId", "nativeSessionId", "selectedChannelId", "recover", "recoverySettings", "autoReceive"])
    assert.deepEqual(saved[field], before[field], field);
  trace.lengths.length = 0;
  await fs.appendFile(file, context(f.deps.now() + 1, "after-slow-read", "workspace-write", "on-request"));
  f.advance(15000); await f.tick(); saved = await f.read();
  assert.equal(trace.lengths.filter(size => size === 65536).length, 1);
  assert.equal(saved.model, "after-slow-read");
  assert.equal(saved.sandbox, "workspace-write"); assert.equal(saved.approvalPolicy, "on-request");
  await f.finish();
});

test("a failed slow presence write waits for the next heartbeat and retries without a backlog", async t => {
  const entered = deferred(), release = deferred();
  let attempts = 0;
  const f = await runner(t, { heartbeatAgent: async () => {
    attempts++;
    if (attempts === 1) { entered.resolve(); await release.promise; throw Object.assign(new Error("Synthetic write failure"), { code: "EACCES" }); }
  } });
  f.onCleanup(() => release.resolve());
  f.advance(60000); const first = f.tick(); await entered.promise;
  const elapsed = [];
  for (let index = 0; index < 4; index++) { f.advance(15000); elapsed.push(f.tick()); }
  release.resolve(); await Promise.all([first, ...elapsed]);
  assert.equal(attempts, 1, "A failed write must not release a burst of queued heartbeat retries");
  f.advance(15000); await f.tick();
  assert.equal(attempts, 2, "A failed presence write remains due on the next normal heartbeat");
  f.advance(15000); await f.tick(); assert.equal(attempts, 2);
  assert.equal((await f.read()).lastHeartbeatAt, stamp(f.deps.now()));
  await f.finish();
});

test("the owned runner uses shared presence by default without changing its native heartbeat schedule", async t => {
  const f = await runner(t, { registerAgent, heartbeatAgent: undefined });
  const file = path.join(f.root, f.project, "workflow-state.json");
  const snapshot = () => fs.readFile(file, "utf8").then(JSON.parse);
  const before = await snapshot();
  f.advance(45000); await f.tick();
  assert.equal((await snapshot()).revision, before.revision);
  f.advance(15000); await f.tick();
  const after = await snapshot();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.agents[0].lastSeenAt, stamp(f.deps.now()));
  const receipt = JSON.parse(await fs.readFile(path.join(path.dirname(f.file), ".agent-heartbeats.json"), "utf8"));
  assert.equal(receipt.agents[0].runId, f.identity.runId);
  f.advance(15000); await f.tick();
  assert.equal((await snapshot()).revision, after.revision);
  assert.equal((await f.read()).lastHeartbeatAt, stamp(f.deps.now()));
  await f.finish();
});

test("a delayed shared presence write schedules from the observed timestamp without catching up early", async t => {
  const f = await runner(t, { registerAgent, heartbeatAgent: undefined });
  const file = path.join(f.root, f.project, "workflow-state.json"), snapshot = () => fs.readFile(file, "utf8").then(JSON.parse);
  const original = fs.readFile, entered = deferred(), release = deferred();
  let blocked = false;
  fs.readFile = async (target, ...args) => {
    if (path.resolve(String(target)) === file && !blocked) { blocked = true; entered.resolve(); await release.promise; }
    return original(target, ...args);
  };
  syncBuiltinESMExports(); f.onCleanup(() => release.resolve());
  try {
    f.advance(60000); const beat = f.tick(); await entered.promise;
    f.advance(15000); release.resolve(); await beat;
  } finally { fs.readFile = original; syncBuiltinESMExports(); }
  const first = await snapshot();
  // Remove only the disposable receipt to observe whether the runner itself is
  // due. It must not schedule fifteen seconds early after the delayed write.
  await fs.rm(path.join(path.dirname(f.file), ".agent-heartbeats.json"));
  f.advance(30000); await f.tick(); assert.equal((await snapshot()).revision, first.revision);
  f.advance(15000); await f.tick(); assert.equal((await snapshot()).revision, first.revision + 1);
  await f.finish();
});

test("first heartbeat discovers a new session but excludes retired IDs", async t => {
  const f = await runner(t), id = randomUUID(), old = randomUUID();
  await f.patch({ previousNativeSessionIds: [old], sessionRecovery: { state: "starting" } });
  await f.session(old); await f.session(id, { body: context(f.deps.now() + 1) });
  f.advance(15000); await f.tick();
  const saved = await f.read();
  assert.equal(saved.nativeSessionId, id); assert.equal(saved.sessionRecovery.state, "ready");
  assert.equal(saved.model, "fresh-model"); assert.deepEqual(saved.previousNativeSessionIds, [old]);
  await f.finish();
});

test("a clear hook winning during inspection keeps its new identity and settings", async t => {
  const f = await runner(t), old = randomUUID(), next = randomUUID();
  await f.patch({ nativeSessionId: old });
  const oldFile = await f.session(old, { body: context(f.deps.now() + 1, "old-model") });
  const entered = deferred(), release = deferred(); let blocked = false;
  const trace = traceReads(t, oldFile, async size => {
    if (size === 65536 && !blocked) { blocked = true; entered.resolve(); await release.promise; }
  });
  f.onCleanup(() => release.resolve());
  f.advance(15000); const tick = f.tick(); await entered.promise;
  await f.session(next, { body: context(f.deps.now() + 1, "next-model", "workspace-write", "on-request") });
  await f.patch({ nativeSessionId: next, previousNativeSessionIds: [old], model: "hook-model", sandbox: "workspace-write",
    approvalPolicy: "on-request", lastHeartbeatAt: stamp(f.deps.now()) });
  const before = await f.read();
  release.resolve(); await tick;
  assert.deepEqual(await f.read(), before, "The stale read cannot overwrite the hook's update");
  trace.restore(); f.advance(15000); await f.tick();
  const after = await f.read(); assert.equal(after.nativeSessionId, next); assert.equal(after.model, "next-model");
  assert.equal(after.sandbox, "workspace-write"); assert.equal(after.approvalPolicy, "on-request");
  await f.finish();
});

test("heartbeat cannot overwrite a replacement run before or during inspection", async t => {
  for (const moment of ["before", "during"]) await t.test(moment, async t => {
    const f = await runner(t), id = randomUUID(); await f.patch({ nativeSessionId: id });
    const file = await f.session(id, { body: context(f.deps.now() + 1) });
    const entered = deferred(), release = deferred(); let blocked = false;
    traceReads(t, file, async size => {
      if (moment === "during" && size === 65536 && !blocked) { blocked = true; entered.resolve(); await release.promise; }
    });
    f.onCleanup(() => release.resolve());
    f.advance(15000);
    let tick;
    if (moment === "during") { tick = f.tick(); await entered.promise; }
    await f.patch({ runId: randomUUID(), model: "replacement-model" }); const before = await f.read();
    if (moment === "before") tick = f.tick();
    release.resolve(); await tick;
    assert.deepEqual(await f.read(), before);
    await f.finish("run_changed");
  });
});

async function guard(t) {
  const directory = await fixtureDirectory(t), root = path.join(directory, "store"), project = "readiness";
  const clock = Date.parse("2026-11-04T00:01:00Z"), at = stamp(clock - 60000);
  const record = { schemaVersion: 1, id: randomUUID(), runId: randomUUID(), project, agentType: "codex", agentId: "synthetic-guard",
    homeDirectory: path.join(directory, "home"), installationRoot: directory, cwd: directory, nativeSessionId: randomUUID(),
    revision: 1, status: "running", recover: true, autoReceive: false, runnerPid: 1001, cliPid: 1002,
    title: "Synthetic guard", launchRequestedAt: at, lastHeartbeatAt: stamp(clock), createdAt: at, updatedAt: at,
    recoverySettings: { enabledAt: at, intervalSeconds: 1, maxMinutes: 0 }, requests: [], history: [] };
  record.history = [ { event: "runner_started", runId: record.runId, runnerPid: 1001, at },
    { event: "cli_started", runId: record.runId, cliPid: 1002, at } ];
  const file = path.join(root, ".runtime", "terminals", project, record.id + ".json");
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(record.homeDirectory);
  await fs.writeFile(file, JSON.stringify(record));
  const read = async () => JSON.parse(await fs.readFile(file, "utf8"));
  const patch = async value => fs.writeFile(file, JSON.stringify({ ...await read(), ...value }));
  const calls = { pid: 0, native: 0, send: 0 };
  const deps = { now: () => clock, pollMs: 0, isAlive: pid => [1001, 1002].includes(pid), codexQueueAvailable: true,
    listTasks: async () => [], readActivity: async () => null, baseEnv: { USERPROFILE: directory },
    readProcessStartTimes: async pids => { calls.pid++; return pids.map(pid => ({ pid, startedAt: stamp(clock - 10000) })); },
    readCodexTurn: async () => { calls.native++; return { status: "inProgress" }; },
    queueCodexMessage: async () => { calls.send++; assert.fail("Unavailable terminal must not receive a message"); } };
  const identity = { project, terminalId: record.id };
  return { root, project, file, record, read, patch, calls, deps, identity, clock,
    pass: () => deliverCodexRecovery(root, identity, deps) };
}

test("guard rejects unready leases without exit-only PID queries or native sends", async t => {
  for (const scenario of ["stale", "exact_45_seconds", "invalid_time", "starting", "termination_unconfirmed", "missing_pid"]) await t.test(scenario, async t => {
    const f = await guard(t);
    const changes = { stale: { lastHeartbeatAt: stamp(f.clock - 45001) }, exact_45_seconds: { lastHeartbeatAt: stamp(f.clock - 45000) },
      invalid_time: { lastHeartbeatAt: "invalid" }, starting: { status: "starting" },
      termination_unconfirmed: { lastError: "termination_unconfirmed" }, missing_pid: { runnerPid: null } };
    await f.patch(changes[scenario]);
    const result = await f.pass();
    assert.equal(result.state, "unavailable"); assert.equal(result.code, "terminal_not_ready");
    assert.deepEqual(f.calls, { pid: 0, native: 0, send: 0 });
  });
});

test("fresh guard preserves the strict 45-second boundary", async t => {
  const f = await guard(t); await f.patch({ lastHeartbeatAt: stamp(f.clock - 44999) });
  assert.equal((await f.pass()).state, "running");
  assert.deepEqual(f.calls, { pid: 0, native: 1, send: 0 });
});

test("locked readiness recheck rejects a lease that expired during native read and releases the real project lock", async t => {
  const f = await guard(t), saving = deferred(), release = deferred();
  f.deps.readCodexTurn = async () => { f.calls.native++; await f.patch({ lastHeartbeatAt: stamp(f.clock - 45000) }); return { status: "inProgress" }; };
  const original = fs.rename; let blocked = false;
  fs.rename = async (from, to) => {
    if (path.resolve(to) === path.resolve(f.file) && !blocked) { blocked = true; saving.resolve(); await release.promise; }
    return original(from, to);
  };
  syncBuiltinESMExports();
  t.after(() => { release.resolve(); fs.rename = original; syncBuiltinESMExports(); });
  const delivery = f.pass(); await saving.promise;
  const lock = path.join(path.dirname(f.file), ".lock");
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
  const configuration = configureTerminalRecovery(f.root, { ...f.identity, expectedRevision: f.record.revision,
    expectedRunId: f.record.runId, expectedSessionId: f.record.nativeSessionId, requestId: "disable-after-check", enabled: false },
  { ...f.deps, isAlive: () => false });
  release.resolve();
  assert.equal((await delivery).code, "terminal_not_ready");
  await configuration;
  assert.equal((await f.read()).recover, false);
  assert.deepEqual(f.calls, { pid: 0, native: 1, send: 0 });
  const unlock = await acquireDirectoryLock(lock, { waitMs: 0 }); await unlock();
});

test("normal listing still checks PID creation times and recognizes a stale reused process", async t => {
  const f = await guard(t); await f.patch({ lastHeartbeatAt: stamp(f.clock - 45000) });
  const listed = await listTerminals(f.root, f.project, f.deps);
  assert.equal(listed.terminals[0].observation.state, "exited");
  assert.equal(f.calls.pid, 1); assert.equal(f.calls.send, 0);
});
