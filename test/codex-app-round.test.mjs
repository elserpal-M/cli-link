import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import childProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexAppRound } from "../src/codex-app-client.mjs";
import { configureDesktopRecovery, configureDesktopWake, startDesktopWakeMonitor } from "../src/desktop-wake.mjs";
import { isProcessAlive } from "../src/lock.mjs";
import { registerAgent } from "../src/workflow.mjs";

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  const deadline = Date.now() + 15000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, "synthetic observation timed out");
    await pause(25);
  }
}

async function fixture(t, { officialAdapter = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-app-round-"));
  const serverPath = officialAdapter ? path.join(root, "openai-bundled/codex-app-tools/fixture/server.mjs") : path.join(root, "app.mjs");
  const file = path.join(root, "state.json"), trace = path.join(root, "trace.jsonl");
  await mkdir(path.dirname(serverPath), { recursive: true });
  await writeFile(file, "{}");
  await writeFile(trace, "");
  await writeFile(serverPath, `
import { readFile, appendFile } from 'node:fs/promises';
import { serveDesktopTools } from ${JSON.stringify(import.meta.resolve("./support/desktop-stdio.mjs"))};
import path from 'node:path';
if (path.dirname(process.env.CODEX_APP_TOOLS_PIPE_PATH) !== ${JSON.stringify(root)}) throw new Error('Expected a fixture pipe');
const log = value => appendFile(${JSON.stringify(trace)}, JSON.stringify({ pid: process.pid, ...value }) + String.fromCharCode(10));
await log({ type: 'start' });
serveDesktopTools(async () => {
  await log({ type: 'catalog' });
  return { tools: ['read_thread', 'list_archived_threads', 'send_message_to_thread']
    .map(name => ({ name, inputSchema: { type: 'object' } })) };
}, async request => {
  const data = JSON.parse(await readFile(process.env.CODEX_APP_TOOLS_PIPE_PATH, 'utf8'));
  const { name, arguments: args, _meta } = request.params;
  await log({ type: 'call', name, args, meta: _meta });
  const id = args.threadId ?? _meta['openai/threadId'];
  if (name === 'read_thread' && data.disconnect === id) process.exit(0);
  if (name === 'read_thread' && data.hang === id) await new Promise(() => {});
  if (data.reject === id || name === 'send_message_to_thread' && data.rejectSend)
    return { isError: true, content: [{ type: 'text', text: 'SYNTHETIC_REJECTION' }] };
  const entry = data.threads?.[id] ?? {};
  const result = name === 'read_thread' ? { thread: { id, kind: 'codex', hostId: 'local',
    title: 'Synthetic', status: { type: 'active', activeFlags: [] }, ...entry }, page: { order: 'newest_first' },
    turns: [{ id: 'synthetic-turn', status: data.turnStatus ?? 'inProgress', ...(data.error ? { error: data.error } : {}) }] }
    : name === 'list_archived_threads' ? { threads: (data.archived ?? []).map(id => ({ id })), nextCursor: null }
    : { sent: true };
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
`);
  const rounds = [], apps = [], monitors = [];
  const calls = async () => (await readFile(trace, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const context = (threadId, pipePath = file) => ({ threadId, nodePath: process.execPath, serverPath, pipePath });
  t.after(async () => {
    for (const monitor of monitors) await monitor.close();
    for (const app of apps) await app.close();
    for (const round of rounds) await round.close();
    await until(async () => (await calls()).filter(value => value.type === "start").every(value => !isProcessAlive(value.pid)));
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("bridge-app-round-"));
    await rm(root, { recursive: true, force: true });
  });
  return { root, file, serverPath, context, calls, monitors,
    set: data => writeFile(file, JSON.stringify(data)),
    round: options => { const round = createCodexAppRound(options); rounds.push(round); return round; },
    open: async (round, id, options, pipePath) => {
      const app = await round.connect(context(id, pipePath), { findPipes: async () => [], ...options });
      apps.push(app); return app;
    } };
}

test("one round shares initialization while every read and send retains its own task metadata", async t => {
  const f = await fixture(t), round = f.round();
  const [first, second] = await Promise.all([f.open(round, a), f.open(round, b)]);
  assert.deepEqual((await Promise.all([first.readThread(), second.readThread()])).map(value => value.id), [a, b]);
  await first.close();
  await f.set({ turnStatus: "completed", threads: { [b]: { status: { type: "idle" } } } });
  const fresh = await second.readThread();
  assert.equal(fresh.state, "idle");
  assert.equal(fresh.latestTurn.status, "completed");
  await second.send("Synthetic message");
  const calls = await f.calls();
  assert.equal(calls.filter(value => value.type === "start").length, 1);
  assert.equal(calls.filter(value => value.type === "catalog").length, 1);
  for (const call of calls.filter(value => value.type === "call" && value.args.threadId))
    assert.equal(call.meta["openai/threadId"], call.args.threadId);
  assert.equal(calls.find(value => value.name === "send_message_to_thread").args.threadId, b);
  await round.close();
});

test("guard controls borrow the monitor transport but recheck native state and revisions", async t => {
  const f = await fixture(t), project = "round-controls", agentId = "guard-control", context = f.context(a);
  await registerAgent(f.root, { project, agentId, runtime: "desktop", agentType: "codex" });
  const binding = await configureDesktopWake(f.root, { project, agentId, expectedRevision: 0, enabled: false }, { context });
  const monitor = startDesktopWakeMonitor(f.root, { intervalMs: 60000, readDesktopLifecycle: async () => ({ state: "present" }) });
  f.monitors.push(monitor);
  const observer = await monitor.connectApp(context);
  try {
    await observer.readThread();
    await f.set({ turnStatus: "completed", threads: { [a]: { title: "Fresh title", status: { type: "idle" } } } });
    const saved = await configureDesktopRecovery(f.root, { project, agentId, expectedRevision: binding.revision,
      enabled: true, resumeGoal: false }, { connectApp: monitor.connectApp });
    assert.equal(saved.threadTitle, "Fresh title");
    assert.equal(saved.recovery.enabled, true);
    const calls = await f.calls();
    assert.equal(calls.filter(call => call.type === "start").length, 1);
    assert.equal(calls.filter(call => call.type === "catalog").length, 1);
    assert.equal(calls.filter(call => call.name === "read_thread").length, 2);
    assert.ok(calls.some(call => call.name === "list_archived_threads"));
    await assert.rejects(configureDesktopRecovery(f.root, { project, agentId, expectedRevision: binding.revision, enabled: false },
      { connectApp: monitor.connectApp }), { code: "desktop_wake_revision_conflict" });
    await f.set({ archived: [a], turnStatus: "completed", threads: { [a]: { status: { type: "idle" } } } });
    await assert.rejects(configureDesktopRecovery(f.root, { project, agentId, expectedRevision: saved.revision, enabled: true },
      { connectApp: monitor.connectApp }), { code: "desktop_target_unavailable" });
    assert.equal((await f.calls()).filter(call => call.name === "send_message_to_thread").length, 0);
  } finally { await observer.close(); await monitor.close(); }
  assert.throws(() => monitor.connectApp(context), { code: "desktop_connection_unavailable" });
});

test("a monitor runtime shares official adapters across historical Node paths without changing saved contexts", async t => {
  const f = await fixture(t, { officialAdapter: true }), round = f.round({ adapterNodePath: process.execPath });
  const contexts = [a, b].map((id, index) => ({ ...f.context(id), nodePath: path.join(f.root, `historical-${index}.exe`) }));
  const commands = [], spawn = childProcess.spawn;
  t.mock.method(childProcess, "spawn", function(command, ...args) { commands.push(command); return spawn.call(this, command, ...args); });
  const apps = await Promise.all(contexts.map(context => round.connect(context)));
  try {
    assert.deepEqual((await Promise.all(apps.map(app => app.readThread()))).map(value => value.id), [a, b]);
    assert.deepEqual(apps.map(app => app.context), contexts);
    assert.deepEqual(commands, [process.execPath]);
    assert.equal((await f.calls()).filter(call => call.type === "start").length, 1);
    assert.equal((await f.calls()).filter(call => call.type === "catalog").length, 1);
    for (const call of (await f.calls()).filter(call => call.name === "read_thread")) assert.equal(call.meta["openai/threadId"], call.args.threadId);
  } finally { await Promise.all(apps.map(app => app.close())); }
});

test("the monitor runtime choice never overrides a custom adapter's Node", async t => {
  const f = await fixture(t), round = f.round({ adapterNodePath: path.join(f.root, "not-the-custom-node.exe") });
  const app = await f.open(round, a);
  assert.equal((await app.readThread()).id, a);
  assert.deepEqual(app.context, f.context(a));
});

test("deferred archive discovery stays unknown while every default precheck reads current membership", async t => {
  const f = await fixture(t), round = f.round(), app = await f.open(round, a);
  let archiveCalls = 0;
  for (const state of ["idle", "notLoaded", "systemError"]) {
    await f.set({ turnStatus: "completed", threads: { [a]: { status: { type: state } } }, archived: [a] });
    const initial = await app.readThread({ deferArchiveLookup: true });
    assert.equal(initial.archived, null);
    assert.equal(initial.latestTurn.status, "completed");
    assert.equal((await f.calls()).filter(call => call.name === "list_archived_threads").length, archiveCalls);
    assert.equal((await app.readThread()).archived, true);
    archiveCalls++;
    await f.set({ turnStatus: "completed", threads: { [a]: { status: { type: state } } } });
    assert.equal((await app.readThread()).archived, false, "a later check cannot retain old archive membership");
    archiveCalls++;
  }
  await f.set({ threads: { [a]: { status: { type: "idle" }, archived: true } } });
  assert.equal((await app.readThread({ deferArchiveLookup: true })).archived, true, "explicit native archive evidence still wins");
  assert.equal((await f.calls()).filter(call => call.name === "list_archived_threads").length, archiveCalls);
});

test("transport identity and round boundaries prevent reuse of another pipe or an old generation", async t => {
  const f = await fixture(t), alternate = path.join(f.root, "alternate.json");
  await writeFile(alternate, "{}");
  const firstRound = f.round();
  const first = await f.open(firstRound, a), other = await f.open(firstRound, b, {}, alternate);
  await Promise.all([first.readThread(), other.readThread()]);
  await firstRound.close();
  const nextRound = f.round(), next = await f.open(nextRound, a);
  await first.close();
  await firstRound.close();
  assert.equal((await next.readThread()).id, a);
  assert.throws(() => firstRound.connect(f.context(a)), { code: "desktop_connection_unavailable" });
  assert.equal((await f.calls()).filter(value => value.type === "start").length, 3);
});

test("a refused or foreign task cannot corrupt its peer, and a rejected send is attempted once", async t => {
  const f = await fixture(t), round = f.round();
  const [first, second] = await Promise.all([f.open(round, a), f.open(round, b)]);
  await f.set({ reject: a });
  await assert.rejects(first.readThread(), { code: "desktop_request_rejected" });
  assert.equal((await second.readThread()).id, b);
  for (const wrong of [{ id: a }, { kind: "chatgpt" }, { hostId: "remote" }]) {
    await f.set({ threads: { [b]: wrong } });
    const bound = await f.open(round, b);
    await assert.rejects(bound.readThread(), { code: "desktop_target_unavailable" });
  }
  await f.set({ rejectSend: true, archived: [b], threads: { [b]: { status: { type: "idle" } } },
    turnStatus: "failed", error: { message: "HTTP 402: SYNTHETIC_PRIVATE" } });
  const checked = await f.open(round, b);
  const state = await checked.readThread();
  assert.equal(state.archived, true);
  assert.equal(state.latestTurn.failureKind, "quota_exhausted");
  assert.doesNotMatch(JSON.stringify(state), /SYNTHETIC_PRIVATE/);
  await assert.rejects(checked.send("Synthetic message"), { code: "desktop_request_rejected" });
  assert.equal((await f.calls()).filter(value => value.name === "send_message_to_thread").length, 1);
});

test("shared transport failure retains per-task bounded read reconnection and closes scan clients", async t => {
  const f = await fixture(t), round = f.round(), alternate = path.join(f.root, "reconnected.json");
  await writeFile(alternate, "{}");
  const options = { findPipes: async () => [alternate] };
  const [first, second] = await Promise.all([f.open(round, a, options), f.open(round, b, options)]);
  await f.set({ disconnect: a });
  assert.equal((await first.readThread()).id, a);
  assert.equal(first.context.pipePath, alternate);
  assert.equal((await second.readThread()).id, b);
  assert.equal(second.context.pipePath, alternate);
  await first.close(); await second.close(); await round.close();
  const calls = await f.calls();
  assert.equal(calls.filter(value => value.type === "start").length, 3);
  assert.equal(calls.filter(value => value.name === "send_message_to_thread").length, 0);
});

test("a caller's independent abort does not cancel the round's other task", async t => {
  const f = await fixture(t), controller = new AbortController(), individual = new AbortController();
  const round = f.round({ signal: controller.signal });
  const [first, second] = await Promise.all([f.open(round, a), f.open(round, b, { signal: individual.signal })]);
  await f.set({ hang: b });
  const pending = second.readThread();
  const rejected = assert.rejects(pending, /synthetic_individual_stop/);
  await until(async () => (await f.calls()).some(value => value.name === "read_thread" && value.args.threadId === b));
  individual.abort(new Error("synthetic_individual_stop"));
  await rejected;
  assert.equal((await first.readThread()).id, a);
  assert.equal(getEventListeners(individual.signal, "abort").length, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("completed transport groups close while an unrelated group is still in use", async t => {
  const f = await fixture(t), round = f.round(), alternate = path.join(f.root, "other-group.json");
  await writeFile(alternate, "{}");
  const [first, second] = await Promise.all([f.open(round, a), f.open(round, b, {}, alternate)]);
  await Promise.all([first.readThread(), second.readThread()]);
  const calls = await f.calls();
  const firstPid = calls.find(value => value.name === "read_thread" && value.args.threadId === a).pid;
  const secondPid = calls.find(value => value.name === "read_thread" && value.args.threadId === b).pid;
  await second.close();
  assert.equal(isProcessAlive(secondPid), false, "a completed group must not wait for the other group's work");
  assert.equal(isProcessAlive(firstPid), true, "the other group's active lease remains usable");
  assert.equal((await first.readThread()).id, a);
});

test("closing an old group does not remove a replacement borrowed within the same round", async t => {
  const f = await fixture(t), round = f.round();
  const first = await f.open(round, a);
  await first.readThread();
  const oldClosing = first.close();
  const replacement = await f.open(round, b);
  await oldClosing;
  const peer = await f.open(round, a);
  await Promise.all([replacement.readThread(), peer.readThread()]);
  const calls = await f.calls();
  assert.equal(calls.filter(value => value.type === "start").length, 2);
  const reads = calls.filter(value => value.name === "read_thread");
  assert.equal(reads.at(-1).pid, reads.at(-2).pid);
});

test("round close also waits for a connection still initializing and leaves no adapter process", async t => {
  const f = await fixture(t), round = f.round();
  const pending = f.open(round, a);
  const closing = round.close();
  const app = await pending;
  await closing;
  await assert.rejects(app.readThread(), { code: "desktop_connection_unavailable" });
  assert.equal((await f.calls()).filter(value => value.type === "start").length, 1);
});

test("the monitor shares an active transport across ticks while a ready peer progresses past a hanging read", async t => {
  const f = await fixture(t), project = "round-monitor";
  for (const [agentId, threadId] of [["guard-a", a], ["guard-b", b]]) {
    await registerAgent(f.root, { project, agentId, agentType: "codex", runtime: "desktop" });
    const context = f.context(threadId);
    const deps = { context, connectApp: async () => ({ context,
      readThread: async () => ({ id: threadId, state: "active", archived: false, latestTurn: { id: "synthetic-turn", status: "inProgress" } }),
      close: async () => {} }) };
    const binding = await configureDesktopWake(f.root, { project, agentId, expectedRevision: 0, enabled: false }, deps);
    await configureDesktopRecovery(f.root, { project, agentId, expectedRevision: binding.revision, enabled: true, resumeGoal: false }, deps);
  }
  await f.set({ hang: a });
  const monitor = startDesktopWakeMonitor(f.root, { intervalMs: 25, pollMs: 0,
    readDesktopLifecycle: async () => ({ state: "present" }) });
  f.monitors.push(monitor);
  await until(async () => (await f.calls()).filter(value => value.name === "read_thread" && value.args.threadId === b).length >= 2);
  await monitor.close();
  const reads = (await f.calls()).filter(value => value.name === "read_thread");
  const slow = reads.filter(value => value.args.threadId === a), ready = reads.filter(value => value.args.threadId === b);
  assert.equal(slow.length, 1);
  assert.equal(slow[0].pid, ready[0].pid, "the first round uses the same adapter");
  assert.equal(ready[0].pid, ready[1].pid, "a later tick reuses the transport still borrowed by the slow peer");
  assert.equal((await f.calls()).filter(value => value.name === "send_message_to_thread").length, 0);
});

test("the monitor reuses its transport between ticks and closes it on shutdown", async t => {
  const f = await fixture(t), project = "no-idle-monitor", agentId = "guard-alone";
  await registerAgent(f.root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const context = f.context(a);
  const deps = { context, connectApp: async () => ({ context,
    readThread: async () => ({ id: a, state: "active", archived: false }), close: async () => {} }) };
  const binding = await configureDesktopWake(f.root, { project, agentId, expectedRevision: 0, enabled: false }, deps);
  await configureDesktopRecovery(f.root, { project, agentId, expectedRevision: binding.revision, enabled: true, resumeGoal: false }, deps);
  // Exercise the production interval: a 25 ms tick also shrinks idle expiry
  // to 50 ms, which can expire during ordinary fixture I/O under suite load.
  const monitor = startDesktopWakeMonitor(f.root, { pollMs: 0,
    readDesktopLifecycle: async () => ({ state: "present" }) });
  f.monitors.push(monitor);
  await until(async () => (await f.calls()).filter(value => value.name === "read_thread").length >= 2);
  await monitor.close();
  const calls = await f.calls(), reads = calls.filter(value => value.name === "read_thread");
  assert.equal(calls.filter(value => value.type === "start").length, 1);
  assert.equal(calls.filter(value => value.type === "catalog").length, 1);
  assert.equal(reads[0].pid, reads[1].pid, "the next tick reuses the idle transport");
  assert.equal(calls.filter(value => value.name === "send_message_to_thread").length, 0);
  assert.ok(calls.filter(value => value.type === "start").every(value => !isProcessAlive(value.pid)));
});

test("an idle transport is reused only for fresh reads and expires when no work returns", async t => {
  const f = await fixture(t), round = f.round({ idleMs: 1000 });
  const first = await f.open(round, a);
  assert.equal((await first.readThread()).state, "active");
  await first.close();
  const oldPid = (await f.calls()).find(call => call.type === "start").pid;
  assert.equal(isProcessAlive(oldPid), true);
  await f.set({ threads: { [a]: { status: { type: "idle" } } }, turnStatus: "completed" });
  const second = await f.open(round, a);
  assert.equal((await second.readThread()).state, "idle", "transport reuse never reuses native state");
  assert.equal((await f.calls()).filter(call => call.type === "start").length, 1);
  await second.close();
  await until(() => !isProcessAlive(oldPid));
  const third = await f.open(round, a);
  assert.equal((await third.readThread()).latestTurn.status, "completed");
  assert.equal((await f.calls()).filter(call => call.type === "start").length, 2);
});

test("a failed cached transport is discarded before the next observation", async t => {
  const f = await fixture(t), round = f.round({ idleMs: 10000 });
  const first = await f.open(round, a);
  await first.readThread(); await first.close();
  const second = await f.open(round, a);
  await f.set({ disconnect: a });
  await assert.rejects(second.readThread(), { code: "desktop_connection_unavailable" });
  await second.close();
  await f.set({});
  const third = await f.open(round, a);
  assert.equal((await third.readThread()).id, a);
  assert.equal((await f.calls()).filter(call => call.type === "start").length, 2);
});

test("a task rejection does not evict a healthy cached peer transport", async t => {
  const f = await fixture(t), round = f.round({ idleMs: 10000 });
  const first = await f.open(round, a);
  await f.set({ reject: a });
  await assert.rejects(first.readThread(), { code: "desktop_request_rejected" });
  await first.close();
  const second = await f.open(round, b);
  assert.equal((await second.readThread()).id, b);
  assert.equal((await f.calls()).filter(call => call.type === "start").length, 1);
  await second.close();
  await round.close();
  assert.ok((await f.calls()).filter(call => call.type === "start").every(call => !isProcessAlive(call.pid)));
});

test("closing an idle pool drains its timer and process without waiting for expiration", async t => {
  const f = await fixture(t), round = f.round({ idleMs: 60000 });
  const app = await f.open(round, a);
  await app.readThread(); await app.close();
  const pid = (await f.calls()).find(call => call.type === "start").pid;
  assert.equal(isProcessAlive(pid), true);
  await round.close();
  assert.equal(isProcessAlive(pid), false);
  assert.throws(() => round.connect(f.context(a)), { code: "desktop_connection_unavailable" });
});
