import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { installTerminalHooks, observeTerminalEvent, waitForTerminalInbox } from "../src/terminal-activity.mjs";
import { acknowledgeMessage, addTaskInstruction, claimTask, createTask, getTask, listTasks, readMessages, registerAgent, sendMessage, updateTask } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-cc-link-"));
  t.after(() => { assert.equal(path.dirname(root), path.normalize(os.tmpdir())); return rm(root, { recursive: true, force: true }); });
  const record = { schemaVersion: 1, root, id: randomUUID(), runId: randomUUID(), project: "cc-link", agentType: "claude",
    agentId: "controller", nativeSessionId: randomUUID(), cwd: root, homeDirectory: path.join(root, "home"),
    status: "running", cliPid: process.pid, autoReceive: true };
  const recordPath = path.join(root, ".runtime", "terminals", record.project, record.id + ".json");
  await mkdir(path.dirname(recordPath), { recursive: true }); await mkdir(record.homeDirectory);
  const save = () => writeFile(recordPath, JSON.stringify(record)); await save();
  for (const agentId of ["controller", "worker", "old-controller"]) await registerAgent(root, { project: record.project, agentId, agentType: "claude", runtime: "external" });
  const identity = { project: record.project, terminalId: record.id, runId: record.runId };
  const event = { hook_event_name: "Stop", cwd: root, session_id: record.nativeSessionId };
  await observeTerminalEvent(root, identity, event);
  let clock = Date.now();
  const deps = { waitMs: 100, now: () => clock, sleep: async () => { clock += 101; } };
  const wake = (extra = {}, e = event) => waitForTerminalInbox(root, identity, e, { ...deps, ...extra });
  const message = body => sendMessage(root, { project: record.project, fromAgentId: "worker", toAgentId: "controller", body });
  return { root, record, save, identity, event, deps, wake, message };
}

async function preparedWorkspaceFixture(t) {
  const f = await fixture(t);
  f.record.cwd = path.join(f.root, "launch");
  const workspace = path.join(f.root, "prepared");
  const child = path.join(workspace, "src");
  await Promise.all([mkdir(f.record.cwd), mkdir(child, { recursive: true })]);
  await f.save();
  const previous = { project: f.record.project, id: "previous-task", workflowId: "previous-task", status: "completed",
    assignedAgentId: f.record.agentId, targetAgentId: "old-controller", attempts: 1, maxAttempts: 1,
    cwd: workspace, workspacePath: workspace, execution: { agentId: f.record.agentId, attempt: 1 } };
  const tasks = async () => [structuredClone(previous), ...await listTasks(f.root, f.record.project)];
  const event = { ...f.event, cwd: child };
  await observeTerminalEvent(f.root, f.identity, event, { listTasks: tasks });
  const dispatch = () => createTask(f.root, { project: f.record.project, taskId: "next-task", kind: "coordination",
    title: "Next task", goal: "Synthetic idle assignment", targetAgentId: f.record.agentId, maxAttempts: 1 });
  return { ...f, workspace, child, previous, tasks, event, dispatch };
}

// A Windows workflow read that waited out the writer lock (readWorkflowContents in src/workflow.mjs).
const lockBusy = () => Object.assign(new Error("CLI Link lock is busy; retry shortly"), { code: "LOCK_BUSY" });
function contended(read, busyAt) {
  const reads = async (...args) => { reads.calls++; if (busyAt(reads.calls)) throw lockBusy(); return read(...args); };
  reads.calls = 0;
  return reads;
}
// A fake clock: each poll interval advances it by one, and `between` runs while the wait sleeps.
function polling(between = () => {}) {
  let clock = 0;
  const timing = { sleeps: 0, deps: { waitMs: 10, now: () => clock,
    sleep: async () => { clock++; timing.sleeps++; await between(timing.sleeps); } } };
  return timing;
}
const wakeReceiptPath = f => path.join(f.record.homeDirectory, "bridge-inbox-wake.json");
const wakeReceipt = async f => JSON.parse(await readFile(wakeReceiptPath(f), "utf8"));
const noWakeReceipt = f => assert.rejects(readFile(wakeReceiptPath(f)), { code: "ENOENT" });
const listenerLock = f => path.join(f.record.homeDirectory, `.bridge-inbox-${f.identity.runId}.lock`);
const noListener = f => assert.rejects(stat(listenerLock(f)), { code: "ENOENT" });
async function editActivity(f, edit) {
  const file = path.join(f.record.homeDirectory, "bridge-activity.json");
  const activity = JSON.parse(await readFile(file, "utf8")); edit(activity); await writeFile(file, JSON.stringify(activity));
}
const allUnread = async f => (await readMessages(f.root, { project: f.record.project, toAgentId: f.record.agentId, includeBroadcast: false }))
  .every(message => message.status === "unread");

test("SessionStart and Stop rearm from a completed owned worktree for a later targeted task", async t => {
  for (const hook_event_name of ["SessionStart", "Stop"]) {
    const f = await preparedWorkspaceFixture(t);
    const previous = structuredClone(f.previous);
    let clock = 0, queued;
    const notice = await f.wake({ listTasks: f.tasks, now: () => clock, waitMs: 10,
      sleep: async () => { clock++; queued ??= await f.dispatch(); } }, { ...f.event, hook_event_name });
    assert.match(notice, /Task next-task: read cli_link_get_task; claim pending work once with cli_link_claim_task at its current revision/);
    assert.equal(await f.wake({ listTasks: f.tasks }, { ...f.event, hook_event_name }), null,
      "the same pending assignment does not wake twice");
    assert.deepEqual(await getTask(f.root, f.record.project, queued.id), queued, "waking never claims or spends an attempt");
    assert.deepEqual(f.previous, previous, "the completed execution remains unchanged");
    const messages = await readMessages(f.root, { project: f.record.project, toAgentId: f.record.agentId, includeBroadcast: false });
    assert.ok(messages.length); assert.ok(messages.every(message => message.status === "unread"));
    const receipt = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-inbox-wake.json"), "utf8"));
    assert.equal(receipt.runId, f.record.runId);
    assert.equal(receipt.sessionId, f.record.nativeSessionId);
    assert.ok(receipt.keys.includes("task:next-task:0"));
  }
});

test("prepared-worktree inbox rejects foreign, unprepared, cancelled and escaped directories", async t => {
  const f = await preparedWorkspaceFixture(t);
  const queued = await f.dispatch();
  const original = structuredClone(f.previous);
  const outside = path.join(f.root, "outside");
  await mkdir(outside);
  const link = path.join(f.workspace, "external-link");
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  const rejected = [
    { name: "reassigned", task: { assignedAgentId: "worker", targetAgentId: f.record.agentId } },
    { name: "reservation moved", task: { assignedAgentId: null, targetAgentId: "worker" } },
    { name: "cancelled", task: { status: "cancelled" } },
    { name: "another project", task: { project: "elsewhere" } },
    { name: "unprepared", task: { workspacePath: null } },
    { name: "relative workspace", task: { workspacePath: "prepared" } },
    { name: "different task cwd", task: { cwd: f.record.cwd } },
    { name: "foreign sibling", event: { cwd: outside } },
    { name: "similar prefix", event: { cwd: f.workspace + "-other" } },
    { name: "parent", event: { cwd: path.join(f.workspace, "..") } },
    { name: "junction escape", event: { cwd: link } },
    { name: "previous session", event: { session_id: randomUUID() } },
    { name: "subagent", event: { agent_id: "child" } },
  ];
  for (const item of rejected) {
    Object.assign(f.previous, original, item.task);
    assert.equal(await f.wake({ listTasks: f.tasks }, { ...f.event, ...item.event }), null, item.name);
  }
  Object.assign(f.previous, original);
  assert.equal(await waitForTerminalInbox(f.root, { ...f.identity, runId: randomUUID() }, f.event,
    { ...f.deps, listTasks: f.tasks }), null, "previous run");
  await assert.rejects(readFile(path.join(f.record.homeDirectory, "bridge-inbox-wake.json")), { code: "ENOENT" });
  assert.deepEqual(await getTask(f.root, f.record.project, queued.id), queued);
});

test("prepared-worktree ownership is rechecked after mailbox IO before requesting a wake", async t => {
  const f = await preparedWorkspaceFixture(t);
  const queued = await f.dispatch();
  let moved = false;
  assert.equal(await f.wake({ listTasks: f.tasks, readMessages: async (...args) => {
    const messages = await readMessages(...args);
    f.previous.assignedAgentId = "worker";
    moved = true;
    return messages;
  } }, f.event), null);
  assert.equal(moved, true, "the hook reached mailbox IO before ownership changed");
  await assert.rejects(readFile(path.join(f.record.homeDirectory, "bridge-inbox-wake.json")), { code: "ENOENT" });
  assert.deepEqual(await getTask(f.root, f.record.project, queued.id), queued);
});

test("a page of stale reply notices cannot hide later mail from an idle Claude window", async t => {
  const f = await fixture(t), project = f.record.project;
  const task = await createTask(f.root, { project, title: "Transferred task", goal: "Synthetic only", replyToAgentId: "old-controller" });
  for (let i = 0; i < 50; i++) await sendMessage(f.root, { project, taskId: task.id,
    fromAgentId: "bridge-coordinator", toAgentId: "controller", event: i % 2 ? "question" : "task_updated", body: "Historical notice" });
  const direct = await f.message("Later direct mail");
  assert.match(await f.wake(), /Mailbox: 1 unread message/);
  assert.equal(await f.wake(), null, "the later unread message is not announced twice");
  const history = await readMessages(f.root, { project, toAgentId: "controller", includeBroadcast: false, limit: 100 });
  assert.equal(history.length, 51);
  assert.ok(history.every(message => message.status === "unread"), "filtering never acknowledges history");
  assert.equal(history.at(-1).id, direct.id);
});

test("idle controller wakes once for a worker result, with explicit receipt and no replay", async t => {
  const f = await fixture(t), project = f.record.project;
  let task = await createTask(f.root, { project, kind: "coordination", title: "round trip", goal: "synthetic only", targetAgentId: "worker", replyToAgentId: "controller" });
  task = await claimTask(f.root, { project, taskId: task.id, agentId: "worker", expectedRevision: task.revision });
  await updateTask(f.root, { project, taskId: task.id, agentId: "worker", expectedRevision: task.revision, status: "completed", summary: "Synthetic result", sender: "claude" });
  const before = await getTask(f.root, project, task.id);
  const notice = await f.wake(); assert.match(notice, /unread message/); assert.match(notice, new RegExp(task.id));
  assert.equal(notice.includes("Synthetic result"), false);
  assert.equal(await f.wake(), null, "the same unread message never starts another turn");
  const messages = await readMessages(f.root, { project, toAgentId: "controller", includeBroadcast: false });
  assert.ok(messages.length); assert.ok(messages.every(m => m.status === "unread"));
  for (const message of messages) await acknowledgeMessage(f.root, { project, agentId: "controller", messageId: message.id });
  assert.equal(await f.wake(), null);
  assert.deepEqual(await getTask(f.root, project, task.id), before, "wakeup never claims or mutates the result");
  await f.message("A new direct question without taskId"); assert.match(await f.wake(), /Mailbox/);
});

test("reply handoff preserves execution and routes the next result only to the new controller", async t => {
  const f = await fixture(t), project = f.record.project;
  let task = await createTask(f.root, { project, title: "handoff", goal: "synthetic", targetAgentId: "worker", replyToAgentId: "old-controller" });
  task = await claimTask(f.root, { project, taskId: task.id, agentId: "worker", expectedRevision: task.revision });
  const before = structuredClone(task);
  await assert.rejects(updateTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, replyToAgentId: "unregistered" }), /not registered/);
  task = (await updateTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, replyToAgentId: "controller" })).task;
  for (const key of ["attempts", "maxAttempts", "status", "assignedAgentId", "targetAgentId", "run", "execution"]) assert.deepEqual(task[key], before[key]);
  await assert.rejects(updateTask(f.root, { project, taskId: task.id, expectedRevision: before.revision, replyToAgentId: "old-controller" }), /revision conflict/);
  task = await updateTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, status: "completed", summary: "done" });
  const received = await readMessages(f.root, { project, toAgentId: "controller", includeBroadcast: false });
  const old = await readMessages(f.root, { project, toAgentId: "old-controller", includeBroadcast: false });
  assert.ok(received.some(m => m.taskStatus === "completed")); assert.equal(old.some(m => m.taskStatus === "completed"), false);
});

test("wakeup refuses working, permission, error, foreign session, subagent and revoked windows", async t => {
  for (const phase of ["working", "needs_input", "error", "exited"]) {
    const f = await fixture(t); await f.message("pending");
    const file = path.join(f.record.homeDirectory, "bridge-activity.json");
    const activity = JSON.parse(await readFile(file, "utf8")); activity.phase = phase; await writeFile(file, JSON.stringify(activity));
    assert.equal(await f.wake(), null, phase);
  }
  const f = await fixture(t); await f.message("pending");
  assert.equal(await f.wake({}, { ...f.event, session_id: randomUUID() }), null);
  assert.equal(await f.wake({}, { ...f.event, agent_id: "child" }), null);
  assert.equal(await f.wake({ isAlive: () => false }), null);
  f.record.autoReceive = false; await f.save(); assert.equal(await f.wake(), null);
});

test("after /clear either SessionStart hook adopts the new session and the inbox wakes it, not the cleared one", async t => {
  const f = await fixture(t), project = f.record.project;
  const old = f.record.nativeSessionId, next = randomUUID();
  let clock = Date.now();
  const deps = { ...f.deps, now: () => clock, sleep: async () => { clock += 101; } };
  await observeTerminalEvent(f.root, f.identity, { ...f.event, hook_event_name: "SessionEnd", reason: "clear" }, deps);
  await f.message("pending after clear");
  const start = { ...f.event, hook_event_name: "SessionStart", source: "clear", session_id: next };
  // The inbox hook may run first: it adopts, then waits for the new session's own activity.
  assert.equal(await waitForTerminalInbox(f.root, f.identity, start, deps), null);
  const adopted = JSON.parse(await readFile(path.join(f.root, ".runtime", "terminals", project, f.record.id + ".json"), "utf8"));
  assert.equal(adopted.nativeSessionId, next);
  assert.deepEqual(adopted.previousNativeSessionIds, [old]);
  await observeTerminalEvent(f.root, f.identity, start, deps);
  assert.equal(JSON.parse(await readFile(path.join(f.root, ".runtime", "terminals", project, f.record.id + ".json"), "utf8")).revision, adopted.revision);
  assert.match(await waitForTerminalInbox(f.root, f.identity, start, deps), /Mailbox/);
  assert.equal(await waitForTerminalInbox(f.root, f.identity, { ...start, session_id: old }, deps), null);
});

test("/clear retries lock contention with autoReceive off without reading mail or requesting a wake", async t => {
  const f = await fixture(t), project = f.record.project;
  f.record.autoReceive = false; await f.save();
  const old = f.record.nativeSessionId, next = randomUUID();
  const deps = { now: Date.now, listTasks: async () => [], readMessages: async () => assert.fail("adoption must not read mail") };
  await observeTerminalEvent(f.root, f.identity, { ...f.event, hook_event_name: "SessionEnd", reason: "clear" }, deps);
  const start = { ...f.event, hook_event_name: "SessionStart", source: "clear", session_id: next };
  const release = await acquireDirectoryLock(path.join(f.root, ".runtime", "terminals", project, ".lock"), { waitMs: 0 });
  t.after(release);
  await assert.rejects(observeTerminalEvent(f.root, f.identity, start, deps), { code: "LOCK_BUSY" });
  let sleeps = 0;
  assert.equal(await waitForTerminalInbox(f.root, f.identity, start, { ...deps, waitMs: 10000,
    sleep: async () => { sleeps++; await release(); } }), null);
  assert.equal(sleeps, 1, "the async helper retries after the synchronous hook timed out");
  const file = path.join(f.root, ".runtime", "terminals", project, f.record.id + ".json");
  const adopted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(adopted.nativeSessionId, next);
  assert.deepEqual(adopted.previousNativeSessionIds, [old]);
  assert.equal(adopted.autoReceive, false);
  assert.equal(await waitForTerminalInbox(f.root, f.identity, start, deps), null);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), adopted, "duplicate helpers do not adopt twice");
  await noWakeReceipt(f);
  await observeTerminalEvent(f.root, f.identity, { ...start, hook_event_name: "PreToolUse" }, deps);
  const activity = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"));
  assert.equal(activity.sessionId, next);
  assert.equal(activity.event, "PreToolUse");
});

test("the non-waking /clear helper retains run, subagent, directory and expiry boundaries", async t => {
  for (const scenario of ["old run", "subagent", "foreign directory", "expired", "startup"]) {
    const f = await fixture(t);
    f.record.autoReceive = false; await f.save();
    let clock = Date.now();
    const deps = { now: () => clock, listTasks: async () => [], readMessages: async () => assert.fail("no inbox access") };
    await observeTerminalEvent(f.root, f.identity, { ...f.event, hook_event_name: "SessionEnd", reason: "clear" }, deps);
    const start = { ...f.event, hook_event_name: "SessionStart", source: "clear", session_id: randomUUID() };
    const identity = { ...f.identity };
    if (scenario === "old run") identity.runId = randomUUID();
    if (scenario === "subagent") start.agent_id = "child";
    if (scenario === "foreign directory") start.cwd = path.dirname(f.root);
    if (scenario === "expired") clock += 60000;
    if (scenario === "startup") start.source = "startup";
    assert.equal(await waitForTerminalInbox(f.root, identity, start, deps), null, scenario);
    const record = JSON.parse(await readFile(path.join(f.root, ".runtime", "terminals", f.record.project, f.record.id + ".json"), "utf8"));
    assert.deepEqual(record, f.record, scenario);
    await noWakeReceipt(f);
  }
});

test("non-waking /clear adoption gives up within its original 60 second boundary", async t => {
  const f = await fixture(t);
  f.record.autoReceive = false; await f.save();
  let clock = Date.now(), sleeps = 0;
  const deps = { now: () => clock, listTasks: async () => [], readMessages: async () => assert.fail("no inbox access") };
  await observeTerminalEvent(f.root, f.identity, { ...f.event, hook_event_name: "SessionEnd", reason: "clear" }, deps);
  const release = await acquireDirectoryLock(path.join(f.root, ".runtime", "terminals", f.record.project, ".lock"), { waitMs: 0 });
  t.after(release);
  const start = { ...f.event, hook_event_name: "SessionStart", source: "clear", session_id: randomUUID() };
  assert.equal(await waitForTerminalInbox(f.root, f.identity, start, { ...deps,
    sleep: async () => { sleeps++; clock += 60000; await release(); } }), null);
  assert.equal(sleeps, 1);
  const record = JSON.parse(await readFile(path.join(f.root, ".runtime", "terminals", f.record.project, f.record.id + ".json"), "utf8"));
  assert.deepEqual(record, f.record);
  await noWakeReceipt(f);
});

test("hooks arm native idle reception only for opted-in windows and preserve other settings", async t => {
  const f = await fixture(t); const file = path.join(f.record.homeDirectory, "settings.json");
  await writeFile(file, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" }, model: "fixed-model" }));
  await installTerminalHooks(f.record); await installTerminalHooks(f.record);
  let settings = JSON.parse(await readFile(file, "utf8"));
  for (const event of ["SessionStart", "Stop", "ConfigChange"]) assert.equal(settings.hooks[event].flatMap(g => g.hooks).filter(h => h.asyncRewake && h.args.includes("--inbox")).length, 1);
  assert.equal(settings.hooks.ConfigChange[0].matcher, "user_settings");
  assert.equal(settings.model, "fixed-model"); assert.equal(settings.permissions.defaultMode, "bypassPermissions");
  await installTerminalHooks({ ...f.record, autoReceive: false }); settings = JSON.parse(await readFile(file, "utf8"));
  const helpers = Object.values(settings.hooks).flatMap(g => g.flatMap(x => x.hooks)).filter(h => h.args?.includes("--inbox"));
  assert.equal(helpers.length, 1);
  assert.equal(settings.hooks.SessionStart.at(-1).hooks[0], helpers[0]);
  assert.equal(helpers[0].async, true);
  assert.equal(helpers[0].asyncRewake, undefined, "a disabled inbox never installs a waking helper");
  assert.equal(helpers[0].timeout, 65);
});

test("native settings changes rearm the same task without claiming, receiving or repeating its instruction", async t => {
  const f = await fixture(t);
  const task = await createTask(f.root, { project: f.record.project, taskId: "current-task", kind: "coordination",
    title: "Current task", goal: "Synthetic original task", cwd: f.root, targetAgentId: f.record.agentId, maxAttempts: 1 });
  const claim = await claimTask(f.root, { project: f.record.project, taskId: task.id,
    agentId: f.record.agentId, expectedRevision: task.revision });
  await addTaskInstruction(f.root, { project: f.record.project, taskId: task.id,
    expectedRevision: claim.revision, requestId: "same-run-work", body: "Synthetic pending work", preserveAttemptBudget: true });
  const before = await getTask(f.root, f.record.project, task.id);
  const event = { ...f.event, hook_event_name: "ConfigChange", source: "user_settings",
    file_path: path.join(f.record.homeDirectory, "settings.json") };
  assert.match(await f.wake({}, event), /Task current-task:[^\n]*1 queued instruction/);
  assert.equal(await f.wake({}, event), null, "another config notification cannot repeat the same work");
  assert.equal(await f.wake(), null, "the next native Stop shares the same wake receipt");
  assert.deepEqual(await getTask(f.root, f.record.project, task.id), before);
  const receipt = await wakeReceipt(f);
  assert.equal(receipt.runId, f.record.runId); assert.equal(receipt.sessionId, f.record.nativeSessionId);
  await noListener(f);
});

test("settings rearm respects the native source, session, active listener and error hold", async t => {
  const f = await fixture(t); await f.message("Synthetic pending mail");
  const event = { ...f.event, hook_event_name: "ConfigChange", source: "user_settings",
    file_path: path.join(f.record.homeDirectory, "settings.json") };
  for (const extra of [{ source: "project_settings" }, { source: "policy_settings" },
    { file_path: path.join(f.root, "settings.json") }, { file_path: "settings.json" },
    { session_id: randomUUID() }, { agent_id: "child" }]) assert.equal(await f.wake({}, { ...event, ...extra }), null);
  const release = await acquireDirectoryLock(listenerLock(f), { waitMs: 0 });
  try { assert.equal(await f.wake({}, event), null, "an existing listener remains the only receiver"); }
  finally { await release(); }
  await editActivity(f, activity => { activity.phase = "error"; });
  assert.equal(await f.wake({}, event), null, "settings changes do not retry API errors");
  await noWakeReceipt(f);
  await editActivity(f, activity => { activity.phase = "idle"; });
  const withoutOptionalPath = { ...event }; delete withoutOptionalPath.file_path;
  assert.match(await f.wake({}, withoutOptionalPath), /Mailbox: 1 unread message/);
  assert.ok(await allUnread(f));
});

test("a transient LOCK_BUSY on the idle work or mail read polls again and delivers later mail once", async t => {
  for (const site of ["listTasks", "readMessages"]) {
    const f = await fixture(t);
    const reads = contended(site === "listTasks" ? listTasks : readMessages, n => n === 1);
    let sent;
    const timing = polling(async () => { sent ??= await f.message("Mail after a busy lock"); });
    assert.match(await f.wake({ ...timing.deps, [site]: reads }), /Mailbox: 1 unread message/, site);
    assert.equal(reads.calls, 2, `${site} is read again after the busy lock`);
    assert.equal(timing.sleeps, 1, "the retry waits one ordinary poll interval");
    assert.deepEqual((await wakeReceipt(f)).keys, [`message:${sent.id}`]);
    await noListener(f);
    assert.equal(await f.wake(), null, `${site}: the delivered mail does not wake twice`);
    assert.ok(await allUnread(f), "waking never acknowledges mail");
  }
});

test("an activity lock held past the inbox wait's 1.5 s returns to the next poll instead of ending it", async t => {
  const f = await fixture(t); await f.message("Mail waiting for the activity lock");
  const held = await acquireDirectoryLock(path.join(f.record.homeDirectory, ".bridge-activity.lock"), { waitMs: 0 });
  const timing = polling(() => held());
  assert.match(await f.wake(timing.deps), /Mailbox: 1 unread message/);
  assert.equal(timing.sleeps, 1);
  await noListener(f);
});

test("prepared-worktree ownership reads retry a busy lock before arming and again under the activity lock", async t => {
  const f = await preparedWorkspaceFixture(t);
  // Reads: 1 ownership before arming (busy), 2 ownership, 3 idle work, 4 ownership recheck (busy), 5 idle work, 6 recheck.
  const reads = contended(f.tasks, n => n === 1 || n === 4);
  let queued;
  const timing = polling(async sleeps => {
    if (sleeps === 1) { await noListener(f); queued = await f.dispatch(); }
    else {
      assert.ok(await stat(listenerLock(f)), "the armed listener keeps its singleton across a retry");
      await assert.rejects(stat(path.join(f.record.homeDirectory, ".bridge-activity.lock")), { code: "ENOENT" });
    }
  });
  assert.match(await f.wake({ ...timing.deps, listTasks: reads }, f.event), /Task next-task: read cli_link_get_task; claim pending work once with cli_link_claim_task at its current revision/);
  assert.equal(reads.calls, 6); assert.equal(timing.sleeps, 2);
  assert.ok((await wakeReceipt(f)).keys.includes("task:next-task:0"));
  assert.deepEqual(await getTask(f.root, f.record.project, queued.id), queued, "waking never claims or spends an attempt");
});

test("a busy SessionStart launch-task read is retried and still defers to the launch prompt", async t => {
  for (const launchTaskId of ["next-task", "previous-task"]) {
    const f = await preparedWorkspaceFixture(t);
    f.record.launchTaskId = launchTaskId; await f.save();
    const queued = await f.dispatch();
    const reads = contended(f.tasks, n => n === 2); // Read 2 is the SessionStart lookup of the launch task.
    const timing = polling();
    const notice = await f.wake({ ...timing.deps, listTasks: reads }, { ...f.event, hook_event_name: "SessionStart" });
    assert.equal(timing.sleeps, 1, launchTaskId);
    if (launchTaskId === "next-task") {
      assert.equal(notice, null, "the still-pending launch task is delivered by the launch prompt");
      assert.equal(reads.calls, 4);
      await noWakeReceipt(f);
    } else {
      assert.match(notice, /Task next-task: read cli_link_get_task; claim pending work once with cli_link_claim_task at its current revision/);
      assert.equal(reads.calls, 6);
    }
    assert.deepEqual(await getTask(f.root, f.record.project, queued.id), queued);
    await noListener(f);
  }
});

test("sustained LOCK_BUSY ends at the original deadline without a wake, receipt or leftover listener", async t => {
  const f = await fixture(t); await f.message("Mail behind a lock that never frees");
  const reads = contended(listTasks, () => true), timing = polling();
  assert.equal(await f.wake({ ...timing.deps, listTasks: reads }), null);
  assert.equal(reads.calls, 10); assert.equal(timing.sleeps, 10, "one read per poll interval until waitMs runs out");
  await noWakeReceipt(f); await noListener(f);
  // Busy reads before arming spend the same deadline; arming does not start a new one.
  const g = await preparedWorkspaceFixture(t); await g.dispatch();
  const shared = contended(g.tasks, n => n !== 6), sharedTiming = polling(); // Read 6 is the ownership check that arms.
  assert.equal(await g.wake({ ...sharedTiming.deps, listTasks: shared }, g.event), null);
  assert.equal(shared.calls, 11); assert.equal(sharedTiming.sleeps, 10);
  await noWakeReceipt(g); await noListener(g);
});

test("a retried busy read rechecks run, session, opt-in, liveness, phase and activity time before waking", async t => {
  const changes = {
    "replaced run": f => { f.record.runId = randomUUID(); return f.save(); },
    "replaced session": f => { f.record.nativeSessionId = randomUUID(); return f.save(); },
    "opted out": f => { f.record.autoReceive = false; return f.save(); },
    "exited record": f => { f.record.status = "exited"; return f.save(); },
    "process gone": f => { f.alive = false; },
    ...Object.fromEntries(["working", "needs_input", "error", "exited"].map(phase => [`${phase} phase`, f => editActivity(f, a => { a.phase = phase; })])),
  };
  for (const [name, change] of Object.entries(changes)) {
    const f = await fixture(t); await f.message("Pending mail"); f.alive = true;
    const reads = contended(listTasks, n => n === 1), timing = polling(() => change(f));
    assert.equal(await f.wake({ ...timing.deps, listTasks: reads, isAlive: () => f.alive }), null, name);
    await noWakeReceipt(f); await noListener(f);
    assert.ok(await allUnread(f), name);
  }
  // A hook event between the retried snapshot and the locked recheck still ends the wait unannounced.
  const f = await fixture(t); await f.message("Pending mail");
  const timing = polling();
  const read = async (...args) => {
    if (timing.sleeps === 1) await editActivity(f, a => { a.updatedAt = new Date(Date.parse(a.updatedAt) + 1000).toISOString(); });
    return readMessages(...args);
  };
  assert.equal(await f.wake({ ...timing.deps, listTasks: contended(listTasks, n => n === 1), readMessages: read }), null);
  assert.equal(timing.sleeps, 1);
  await noWakeReceipt(f); await noListener(f);
});

test("busy retries never compete with a live listener's singleton or replay a requested wake", async t => {
  const f = await preparedWorkspaceFixture(t); await f.dispatch();
  const live = await acquireDirectoryLock(listenerLock(f), { waitMs: 0 });
  const reads = contended(f.tasks, n => n === 1), timing = polling();
  assert.equal(await f.wake({ ...timing.deps, listTasks: reads }, f.event), null, "another live hook already listens for this run");
  assert.equal(reads.calls, 2, "only the ownership check is retried; the singleton is tried once");
  assert.equal(timing.sleeps, 1);
  assert.ok(await stat(listenerLock(f)), "the live listener keeps its singleton"); await live();
  await noWakeReceipt(f);
  // A busy read of already-announced mail cannot replay it; only the later message is new.
  const g = await fixture(t); const first = await g.message("First result");
  assert.match(await g.wake(), /Mailbox: 1 unread message/);
  let second;
  const read = contended(readMessages, n => n === 1), retry = polling(async () => { second ??= await g.message("Second result"); });
  assert.match(await g.wake({ ...retry.deps, readMessages: read }), /Mailbox: 1 unread message/);
  assert.equal(read.calls, 3, "the remembered page was busy, then the remembered and fresh pages were read");
  assert.equal(retry.sleeps, 1);
  assert.deepEqual((await wakeReceipt(g)).keys.toSorted(), [`message:${first.id}`, `message:${second.id}`].toSorted());
  assert.equal(await g.wake(), null, "neither message wakes again");
  assert.ok(await allUnread(g));
});

test("errors other than LOCK_BUSY at a tagged read, and LOCK_BUSY from an untagged one, still end the wait", async t => {
  const coded = (message, code) => Object.assign(new Error(message), { code });
  const cases = [
    { name: "permission denied", site: "listTasks", error: coded("Synthetic permission denied", "EPERM") },
    { name: "malformed state", site: "readMessages", error: new SyntaxError("Synthetic malformed workflow state") },
    { name: "unsupported state", site: "listTasks", error: new Error("Unsupported workflow state version") },
    // Only tagged reads retry; the same code from anywhere else is still an unknown failure.
    { name: "untagged LOCK_BUSY", site: "isAlive", error: lockBusy() },
  ];
  for (const { name, site, error } of cases) {
    const f = await fixture(t); await f.message("Pending mail");
    let calls = 0;
    const fail = site === "isAlive" ? () => { calls++; throw error; } : async () => { calls++; throw error; };
    const timing = polling();
    await assert.rejects(f.wake({ ...timing.deps, [site]: fail }), thrown => thrown === error, name);
    assert.equal(calls, 1, `${name} is not read again`); assert.equal(timing.sleeps, 0, name);
    await noWakeReceipt(f); await noListener(f);
  }
  const g = await preparedWorkspaceFixture(t); await g.dispatch();
  const denied = coded("Synthetic access denied", "EACCES"), timing = polling();
  await assert.rejects(g.wake({ ...timing.deps, listTasks: async () => { throw denied; } }, g.event), thrown => thrown === denied,
    "an ownership read that fails for another reason does not arm the listener");
  assert.equal(timing.sleeps, 0);
  await noWakeReceipt(g); await noListener(g);
});

test("a failed wake-receipt write after a busy retry ends the wait instead of polling again", async t => {
  const f = await fixture(t); await f.message("Pending mail");
  const reads = contended(listTasks, n => n === 1);
  // Make the receipt path a non-empty directory so the receipt write itself fails.
  const timing = polling(() => mkdir(path.join(wakeReceiptPath(f), "occupied"), { recursive: true }));
  await assert.rejects(f.wake({ ...timing.deps, listTasks: reads }), error => error instanceof Error && error.code !== "LOCK_BUSY");
  assert.equal(reads.calls, 2); assert.equal(timing.sleeps, 1, "a failed receipt write is not retried");
  await noListener(f);
  await assert.rejects(stat(path.join(f.record.homeDirectory, ".bridge-activity.lock")), { code: "ENOENT" });
  assert.ok(await allUnread(f));
});
