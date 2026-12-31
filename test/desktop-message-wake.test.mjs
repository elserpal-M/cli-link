import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configureDesktopWake, deliverDesktopResults, listDesktopWake } from "../src/desktop-wake.mjs";
import { registerAgent, sendMessage, readMessages, acknowledgeMessage, createTask, claimTask, getTask, updateTask, notifySessionRecovery, selectWorkflowMessages, withProjectLock } from "../src/workflow.mjs";
import { previewWorkDeletion, deleteWork } from "../src/work-deletion.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-message-wake-")), project = "messages", agentId = "desktop", worker = "cc";
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  for (const [id, type, runtime] of [[agentId, "codex", "desktop"], [worker, "claude", "external"], ["other", "codex", "desktop"]])
    await registerAgent(root, { project, agentId: id, agentType: type, runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "PRIVATE_PIPE" };
  const f = { root, project, agentId, worker, sends: [], reads: 0, time: Date.now(),
    thread: { id: context.threadId, title: "Synthetic target", state: "idle", latestTurn: { id: "turn-0", status: "completed" } } };
  const connectApp = async () => ({
    readThread: async () => { f.reads++; await f.onRead?.(); return structuredClone(f.thread); },
    send: async prompt => { f.sends.push(prompt); if (f.failSend) throw new Error("PRIVATE_ERROR"); }, close: async () => {},
  });
  f.file = path.join(root, ".runtime/desktop-wake", project, agentId + ".json");
  f.saved = async () => JSON.parse(await readFile(f.file, "utf8"));
  f.configure = async (enabled = true, extra = {}) => configureDesktopWake(root, { project, agentId, enabled,
    expectedRevision: (await listDesktopWake(root, project))[0]?.revision ?? 0, ...extra }, { context, connectApp });
  f.pump = (extra = {}) => deliverDesktopResults(root, { project, agentId }, { connectApp, retryMs: 0, now: () => f.time, ...extra });
  f.send = (extra = {}) => sendMessage(root, { project, fromAgentId: worker, toAgentId: agentId,
    kind: "status", body: "PRIVATE_MESSAGE_BODY", ...extra });
  let turn = 0;
  f.next = () => { f.thread.latestTurn = { id: "turn-" + ++turn, status: "completed" }; };
  f.task = async taskId => {
    const task = await createTask(root, { project, taskId, title: taskId, goal: "Synthetic",
      targetAgentId: worker, replyToAgentId: agentId, maxAttempts: 1 });
    return claimTask(root, { project, taskId, agentId: worker, expectedRevision: task.revision });
  };
  f.finish = async taskId => updateTask(root, { project, taskId,
    expectedRevision: (await getTask(root, project, taskId)).revision, status: "completed", summary: "Synthetic result" });
  f.notice = async taskId => {
    const ids = await notifySessionRecovery(root, { project, id: "synthetic-terminal", launchTaskId: taskId,
      sessionRecovery: { requestId: "recovery-" + taskId, state: "continued", fromSessionId: "old", toSessionId: "new",
        claim: { id: taskId, attempts: 1 } } });
    assert.equal(ids.length, 1);
    return ids[0];
  };
  return f;
}

function useClock(context, state) {
  context.mock.timers.enable({ apis: ["Date"], now: state.time });
  state.advance = milliseconds => { state.time += milliseconds; context.mock.timers.tick(milliseconds); };
}

test("re-enabling with skipUnread excludes old recovery notices and results without acknowledging them, while default delivers recent unread once", async context => {
  const state = await fixture(context);
  await state.configure(); await state.configure(false);
  await state.task("paused");
  const notice = await state.notice("paused");
  await state.task("old-result"); await state.finish("old-result");
  await state.configure(true, { skipUnread: true }); await state.pump();
  assert.equal(state.sends.length, 0);
  assert.equal((await state.saved()).deliveries["notice:" + notice].state, "historical");
  const fresh = await state.send(); await state.pump();
  assert.equal(state.sends.length, 1);
  assert.ok(state.sends[0].includes(fresh.id)); assert.ok(!state.sends[0].includes(notice));
  assert.equal((await readMessages(state.root, { project: state.project, toAgentId: state.agentId, messageIds: [notice] }))[0].status, "unread");
});

test("a controller parking an old claim or editing an old result cannot wake Desktop, a new report can", async context => {
  const state = await fixture(context); useClock(context, state);
  const { root, project, worker } = state;
  await state.configure();
  for (const id of ["parked", "old", "reported", "finished"]) await state.task(id);
  const update = async (taskId, values) => updateTask(root, { project, taskId,
    expectedRevision: (await getTask(root, project, taskId)).revision, ...values });
  await update("old", { agentId: worker, status: "blocked", needsInput: true });
  state.advance(86400001);
  await update("parked", { status: "blocked", summary: "Prior controller stopped" });
  await update("old", { nextAction: "History edit" });
  await state.pump(); assert.equal(state.sends.length, 0);
  await update("reported", { agentId: worker, status: "blocked", needsInput: true });
  await state.finish("finished"); await state.pump();
  assert.equal(state.sends.length, 1);
  assert.match(state.sends[0], /Task reported: blocked/);
  assert.match(state.sends[0], /Task finished: completed/);
  assert.doesNotMatch(state.sends[0], /Task (parked|old):/);
  assert.equal((await readMessages(root, { project, toAgentId: state.agentId })).filter(message => message.taskId === "old").length, 2);
});

test("old mail, task results and recovery notices never displace fresh mail or consume a Desktop turn", async context => {
  const state = await fixture(context); useClock(context, state);
  await state.configure(); await state.task("past"); await state.finish("past");
  await state.task("recovery"); const notice = await state.notice("recovery");
  for (let index = 0; index < 12; index++) await state.send({ kind: "question" });
  state.advance(86400000);
  const reads = state.reads;
  await state.pump(); assert.equal(state.reads, reads);
  const fresh = await state.send(); await state.pump();
  assert.equal(state.sends.length, 1);
  assert.ok(state.sends[0].includes(fresh.id)); assert.doesNotMatch(state.sends[0], /Task past:|CLI session recovery|kind question/);
  assert.equal((await state.saved()).deliveries["notice:" + notice], undefined);
  assert.equal((await readMessages(state.root, { project: state.project, toAgentId: state.agentId })).filter(message => message.kind === "question").length, 12);
});

test("mixed Desktop wake identifies the exact result, recovery notice and direct mail without ACK", async context => {
  const state = await fixture(context); useClock(context, state);
  const { root, project, agentId } = state;
  await state.configure(); await state.task("done"); await state.task("active");
  const old = await state.send(); state.advance(86400000);
  const notice = await state.notice("active");
  const afterCreatedAt = new Date(state.time - 1).toISOString();
  state.advance(25); await state.finish("done");
  const [result] = await readMessages(root, { project, toAgentId: agentId, taskId: "done", afterCreatedAt });
  const direct = await state.send(); const broadcast = await state.send({ toAgentId: null });
  await state.pump();
  assert.equal(state.sends.length, 1);
  const [prompt] = state.sends;
  assert.ok(prompt.includes(`Task done: completed (attempt 1). Message ${result.id}.`));
  assert.ok(prompt.includes(`cli_link_read_messages(toAgentId=${agentId})`));
  assert.ok(prompt.includes(`afterCreatedAt=${afterCreatedAt}`));
  const messageIds = [notice, result.id, direct.id];
  for (const id of messageIds) assert.ok(prompt.includes(id));
  for (const id of [old.id, broadcast.id]) assert.ok(!prompt.includes(id));
  const rows = await readMessages(root, { project, toAgentId: agentId, afterCreatedAt, messageIds });
  assert.deepEqual(rows.map(row => row.id), messageIds);
  assert.ok(rows.every(row => row.status === "unread"));
  assert.doesNotMatch(prompt, /PRIVATE_|Synthetic result/);
  assert.equal((await state.saved()).deliveries["done:1:completed"].state, "sent");
});

test("a full page of simultaneous progress messages cannot hide the current result", async context => {
  const state = await fixture(context); useClock(context, state);
  await state.configure(); await state.task("busy");
  for (let index = 0; index < 105; index++) await state.send({ taskId: "busy" });
  await state.finish("busy");
  const [result] = await readMessages(state.root, { project: state.project, toAgentId: state.agentId, event: "task_updated" });
  await state.pump();
  assert.equal(state.sends.length, 1);
  assert.ok(state.sends[0].includes(`Task busy: completed (attempt 1). Message ${result.id}.`));
  assert.equal((state.sends[0].match(/^Message \S+: from /gm) ?? []).length, 10);
});

test("result ACK or expiry before reservation stops a Desktop wake", async context => {
  for (const action of ["ack", "expire"]) await context.test(action, async subtest => {
    const state = await fixture(subtest); useClock(subtest, state);
    await state.configure(); await state.task("race"); await state.finish("race");
    const [message] = await readMessages(state.root, { project: state.project, toAgentId: state.agentId, event: "task_updated" });
    let reads = 0;
    state.onRead = async () => {
      if (++reads !== 2) return;
      if (action === "ack") await acknowledgeMessage(state.root, { project: state.project, agentId: state.agentId, messageId: message.id });
      else state.advance(86400001);
    };
    await state.pump(); assert.equal(reads, 2); assert.equal(state.sends.length, 0);
    assert.deepEqual((await state.saved()).deliveries, {});
  });
});

test("completion supersedes an unread recovery alert for the same task", async context => {
  const state = await fixture(context);
  await state.configure(); await state.task("done"); const notice = await state.notice("done");
  await state.finish("done"); await state.pump();
  assert.equal(state.sends.length, 1); assert.match(state.sends[0], /Task done: completed/);
  assert.ok(!state.sends[0].includes(notice));
});

test("direct messages wake once with metadata only, filtering self, broadcasts and system notices before paging", async t => {
  const f = await fixture(t), enabled = await f.configure();
  assert.equal(enabled.capabilities.messageWake, true);
  for (let i = 0; i < 105; i++) await f.send({ fromAgentId: "bridge-coordinator" });
  await f.send({ fromAgentId: f.agentId }); await f.send({ fromAgentId: "bridge-recovery" });
  await f.send({ toAgentId: null }); await f.send({ toAgentId: "other" });
  const message = await f.send({ kind: "question" });
  assert.equal((await f.pump()).state, "sent");
  assert.equal(f.sends.length, 1); assert.match(f.sends[0], new RegExp(message.id));
  assert.match(f.sends[0], /from cc; kind question/);
  assert.doesNotMatch(f.sends[0], /PRIVATE_|acknowledgement-only replies.*PRIVATE/);
  assert.doesNotMatch(await readFile(f.file, "utf8"), /PRIVATE_MESSAGE_BODY/);
  f.next(); await f.pump(); assert.equal(f.sends.length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId, messageIds: [message.id] }))[0].status, "unread");
});

test("message batches coalesce ten items and wait for a new Desktop turn before spending another turn", async t => {
  const f = await fixture(t); await f.configure();
  for (let i = 0; i < 12; i++) await f.send();
  await f.pump(); assert.equal(f.sends.length, 1);
  assert.equal((f.sends[0].match(/^Message \S+: from /gm) ?? []).length, 10);
  assert.equal((await f.pump()).state, "waiting_for_desktop"); assert.equal(f.sends.length, 1);
  f.next(); await f.pump(); assert.equal(f.sends.length, 2);
  assert.equal((f.sends[1].match(/^Message \S+: from /gm) ?? []).length, 2);
});

for (const settled of ["unread", "sent", "acked"]) test(`current ${settled} task result replaces a backlog of stage wakes without acknowledging it`, async t => {
  const f = await fixture(t); useClock(t, f); await f.configure(); await f.task("finished");
  const progress = [];
  for (let i = 0; i < 105; i++) progress.push(await f.send({ taskId: "finished", kind: i % 2 ? "status" : "handoff" }));
  f.advance(1); await f.finish("finished");
  if (settled === "sent") { await f.pump(); f.next(); }
  if (settled === "acked") {
    for (const m of await readMessages(f.root, { project: f.project, toAgentId: f.agentId, event: "task_updated" }))
      if (m.taskStatus === "completed") await acknowledgeMessage(f.root, { project: f.project, agentId: f.agentId, messageId: m.id });
  }
  const question = await f.send({ taskId: "finished", kind: "question" });
  f.advance(1); const fresh = await f.send();
  const count = f.sends.length;
  await f.pump(); assert.equal(f.sends.length, count + 1);
  const prompt = f.sends.at(-1);
  assert.match(prompt, new RegExp(question.id)); assert.match(prompt, new RegExp(fresh.id));
  for (const m of progress) assert.doesNotMatch(f.sends.join("\n"), new RegExp(m.id));
  if (settled === "unread") assert.match(prompt, /Task finished: completed/);
  if (settled === "sent") assert.match(f.sends[0], /Earlier updates are grouped under each result;.*remain unread until ACK/);
  for (let i = 0; i < 3; i++) { f.next(); await f.pump(); }
  assert.equal(f.sends.length, count + 1, "Old progress cannot drain in later batches");
  const saved = await f.saved();
  for (const m of progress) assert.equal(saved.deliveries["message:" + m.id], undefined);
  const first = await readMessages(f.root, { project: f.project, toAgentId: f.agentId, taskId: "finished", limit: 100 });
  const second = await readMessages(f.root, { project: f.project, toAgentId: f.agentId, taskId: "finished", limit: 100,
    excludeMessageIds: first.map(m => m.id) });
  const unread = new Set([...first, ...second].map(m => m.id));
  for (const m of progress) assert.ok(unread.has(m.id), "Manual inbox retains every old unread message");
});

async function blockedResult(state, taskId) {
  const { root, project, agentId, worker } = state;
  const claim = await state.task(taskId);
  const { task } = await updateTask(root, { project, taskId, agentId: worker, expectedRevision: claim.revision,
    status: "blocked", needsInput: true, summary: "Question" });
  const [message] = await readMessages(root, { project, taskId, toAgentId: agentId, event: "question" });
  return { task, message };
}

test("Desktop prefers the exact result over unversioned mail even when the result is acknowledged", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  const { root, project, agentId } = state;
  const fresh = await blockedResult(state, "fresh");
  const read = await blockedResult(state, "read");
  const legacy = await blockedResult(state, "legacy");
  await withProjectLock(root, project, snapshot => {
    for (const { message } of [fresh, read]) {
      const old = { ...message, id: "prior-" + message.taskId };
      delete old.taskRevision;
      snapshot.messages.unshift(old);
    }
    delete snapshot.messages.find(item => item.id === legacy.message.id).taskRevision;
  });
  await acknowledgeMessage(root, { project, agentId, messageId: read.message.id });
  await state.pump();
  assert.equal(state.sends.length, 1);
  assert.ok(state.sends[0].includes(fresh.message.id) && state.sends[0].includes(legacy.message.id));
  assert.doesNotMatch(state.sends[0], /prior-|Task read:/);
  assert.equal((await readMessages(root, { project, toAgentId: agentId, messageIds: ["prior-fresh", "prior-read"] })).length, 2);
});

test("editing an acknowledged block stays silent without hiding a waiting result or a new owner", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  const { root, project, agentId } = state;
  const seen = await blockedResult(state, "seen");
  const waiting = await blockedResult(state, "waiting");
  state.thread.state = "active";
  assert.equal((await state.pump()).state, "waiting_for_desktop");
  await acknowledgeMessage(root, { project, agentId, messageId: seen.message.id });
  for (const { task } of [seen, waiting]) await updateTask(root, { project, taskId: task.id,
    expectedRevision: task.revision, nextAction: "New note" });
  state.thread.state = "idle";
  await state.pump();
  assert.equal(state.sends.length, 1);
  assert.match(state.sends[0], /Task waiting: blocked/);
  assert.doesNotMatch(state.sends[0], /Task seen:/);
  assert.ok(!state.sends[0].includes(waiting.message.id));
  const taskId = seen.task.id;
  const threadId = "22222222-2222-4222-8222-222222222222", prompts = [];
  const connectApp = async () => ({ readThread: async () => ({ id: threadId, state: "idle" }),
    send: async prompt => prompts.push(prompt), close: async () => {} });
  const other = { project, agentId: "other" };
  await configureDesktopWake(root, { ...other, enabled: true, expectedRevision: 0 }, { context: { threadId, pipePath: "TEST" }, connectApp });
  await updateTask(root, { project, taskId, expectedRevision: (await getTask(root, project, taskId)).revision, replyToAgentId: "other" });
  await deliverDesktopResults(root, other, { connectApp, retryMs: 0 });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Task seen: blocked/);
  await updateTask(root, { project, taskId, expectedRevision: (await getTask(root, project, taskId)).revision, replyToAgentId: agentId });
  state.next(); await state.pump();
  assert.equal(state.sends.length, 1);
});

test("a previous acknowledgement cannot suppress a later block in the same millisecond", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  const { root, project, agentId, worker } = state;
  const taskId = "reblocked";
  const first = await blockedResult(state, taskId);
  await acknowledgeMessage(root, { project, agentId, messageId: first.message.id });
  await withProjectLock(root, project, snapshot => {
    const task = snapshot.tasks.find(item => item.id === taskId);
    task.status = "in_progress";
    delete task.outcomeAt;
    task.revision++;
    task.continuationRequests = [{ taskRevision: task.revision, resumedCurrentAttempt: true }];
  });
  await updateTask(root, { project, taskId, agentId: worker, expectedRevision: first.task.revision + 1,
    status: "blocked", needsInput: true, summary: "New question" });
  const [latest] = await readMessages(root, { project, taskId, toAgentId: agentId, event: "question" });
  assert.equal(latest.createdAt, first.message.createdAt);
  await state.pump();
  assert.equal(state.sends.length, 1);
  assert.ok(state.sends[0].includes(latest.id));
});

test("blocked questions, later corrections and same-millisecond mail remain eligible while stage updates coalesce", async t => {
  const f = await fixture(t); useClock(t, f); await f.configure(); await f.task("blocked-work");
  const progress = await f.send({ taskId: "blocked-work" });
  const question = await f.send({ taskId: "blocked-work", kind: "question" });
  f.advance(1);
  await updateTask(f.root, { project: f.project, taskId: "blocked-work",
    expectedRevision: (await getTask(f.root, f.project, "blocked-work")).revision,
    status: "blocked", needsInput: true, summary: "Synthetic question" });
  const simultaneous = await f.send({ taskId: "blocked-work", kind: "review" });
  f.advance(1); const correction = await f.send({ taskId: "blocked-work", kind: "handoff" });
  await f.pump();
  assert.match(f.sends[0], /Task blocked-work: blocked/);
  for (const m of [question, simultaneous, correction]) assert.match(f.sends[0], new RegExp(m.id));
  assert.doesNotMatch(f.sends[0], new RegExp(progress.id));
});

test("current questions and recent mail are selected ahead of old ordinary backlog", async t => {
  const f = await fixture(t); useClock(t, f); await f.configure(); await f.task("ongoing");
  const older = [];
  for (let i = 0; i < 12; i++) { older.push(await f.send({ taskId: "ongoing" })); f.advance(1); }
  const question = await f.send({ taskId: "ongoing", kind: "question" });
  f.advance(1); const newest = await f.send(); await f.pump();
  assert.match(f.sends[0], new RegExp(question.id)); assert.match(f.sends[0], new RegExp(newest.id));
  assert.ok(f.sends[0].indexOf(question.id) < f.sends[0].indexOf(newest.id));
  assert.doesNotMatch(f.sends[0], new RegExp(older[0].id));
  const manual = await readMessages(f.root, { project: f.project, toAgentId: f.agentId, limit: 1,
    excludeFromAgentIds: ["bridge-coordinator"] });
  assert.equal(manual[0].id, older[0].id, "Manual chronological inbox order is unchanged");
});

test("task completion during Desktop inspection prevents a stale stage reservation", async t => {
  const f = await fixture(t); useClock(t, f); await f.configure(); await f.task("racing");
  const progress = await f.send({ taskId: "racing" }); f.reads = 0;
  f.onRead = async () => { if (f.reads === 2) { f.advance(1); await f.finish("racing"); } };
  await f.pump(); assert.equal(f.sends.length, 0);
  assert.equal((await f.saved()).deliveries["message:" + progress.id], undefined);
  f.onRead = null; await f.pump();
  assert.equal(f.sends.length, 1); assert.match(f.sends[0], /Task racing: completed/);
  assert.doesNotMatch(f.sends[0], new RegExp(progress.id));
});

test("missing, foreign or future outcome records cannot hide actionable mail", () => {
  const progress = { id: "progress", taskId: "work", toAgentId: "desktop", fromAgentId: "worker",
    kind: "status", status: "unread", createdAt: "2026-11-17T00:00:00.000Z" };
  const task = { id: "work", status: "completed", revision: 4, replyToAgentId: "desktop" };
  const outcome = { ...progress, id: "outcome", fromAgentId: "bridge-coordinator", taskRevision: 4,
    taskStatus: "completed", event: "task_updated", createdAt: "2026-11-18T00:00:00.000Z" };
  for (const [taskPatch, receiptPatch] of [ [{}, null], [{ status: "in_progress" }, {}], [{}, { taskRevision: 5 }],
    [{}, { toAgentId: "other" }], [{}, { taskStatus: "blocked" }], [{}, { fromAgentId: "worker" }] ]) {
    const state = { tasks: [{ ...task, ...taskPatch }], messages: [progress, ...(receiptPatch ? [{ ...outcome, ...receiptPatch }] : [])] };
    const selected = selectWorkflowMessages(state, { toAgentId: "desktop", includeBroadcast: false,
      coalesceTaskResults: true, excludeFromAgentIds: ["bridge-coordinator"] });
    assert.ok(selected.some(m => m.id === progress.id));
  }
  const resumed = { ...task, status: "in_progress", revision: 5 };
  const current = { ...progress, id: "current", createdAt: "2026-11-19T00:00:00.000Z" };
  assert.deepEqual(selectWorkflowMessages({ tasks: [resumed], messages: [progress, outcome, current] },
    { toAgentId: "desktop", coalesceTaskResults: true, excludeFromAgentIds: ["bridge-coordinator"] }).map(m => m.id),
    [current.id], "Resuming the task must not release earlier stage updates again");
});

test("enabling and reenabling deliver recent unread mail once by default, while skipUnread marks pre-existing mail historical", async t => {
  const f = await fixture(t);
  const first = await f.send(); await f.configure(); await f.pump();
  assert.equal(f.sends.length, 1);
  assert.ok(f.sends[0].includes(first.id));
  f.next();
  await f.configure(false); const duringPause = await f.send();
  await f.configure(true, { skipUnread: true }); await f.pump();
  assert.equal(f.sends.length, 1);
  assert.equal((await f.saved()).deliveries["message:" + duringPause.id]?.state, "historical");
  const saved = await f.saved(); delete saved.messageWakeVersion;
  await writeFile(f.file, JSON.stringify(saved));
  const afterMigrate = await f.send(); await f.pump();
  assert.equal(f.sends.length, 2);
  assert.ok(f.sends[1].includes(afterMigrate.id));
  assert.ok(!f.sends[1].includes(duringPause.id));
});

for (const mode of ["enable", "reenable"]) test(`${mode} with skipUnread records historical task mail even while its reply owner is elsewhere`, async context => {
  const state = await fixture(context);
  const task = await createTask(state.root, { project: state.project, taskId: "ownership-return", title: "Synthetic",
    goal: "Synthetic", targetAgentId: state.worker, replyToAgentId: "other" });
  if (mode !== "enable") {
    await state.configure();
    await state.configure(false);
  }
  const messages = [];
  for (let index = 0; index < 101; index++) messages.push(await state.send({ taskId: task.id }));
  await state.configure(true, { skipUnread: true });
  const baseline = await state.saved();
  for (const message of messages) assert.equal(baseline.deliveries["message:" + message.id]?.state, "historical");
  await updateTask(state.root, { project: state.project, taskId: task.id,
    expectedRevision: task.revision, replyToAgentId: state.agentId });
  await state.pump(); await state.pump();
  assert.equal(state.sends.length, 0, "Returning task ownership must not replay pre-existing skipped mail");
  const unread = await readMessages(state.root, { project: state.project, toAgentId: state.agentId, includeBroadcast: false, limit: 100 });
  const remainder = await readMessages(state.root, { project: state.project, toAgentId: state.agentId, includeBroadcast: false, limit: 100,
    excludeMessageIds: unread.map(message => message.id) });
  const historicalIds = new Set(messages.map(message => message.id));
  assert.deepEqual(new Set([...unread, ...remainder].filter(message => historicalIds.has(message.id)).map(message => message.id)), historicalIds);
  await updateTask(state.root, { project: state.project, taskId: task.id,
    expectedRevision: (await getTask(state.root, state.project, task.id)).revision, replyToAgentId: "other" });
  const fresh = await state.send({ taskId: task.id }); await state.pump();
  assert.equal(state.sends.length, 0, "Delivery still requires the current reply owner");
  await updateTask(state.root, { project: state.project, taskId: task.id,
    expectedRevision: (await getTask(state.root, state.project, task.id)).revision, replyToAgentId: state.agentId });
  await state.pump(); assert.equal(state.sends.length, 1);
  assert.match(state.sends[0], new RegExp(fresh.id));
  for (const message of messages) assert.doesNotMatch(state.sends[0], new RegExp(message.id));
});

test("busy, failed, interrupted and attention states keep new ordinary messages pending", async t => {
  for (const patch of [{ state: "active" }, { needsAttention: true },
    { latestTurn: { id: "failed", status: "failed" } }, { latestTurn: { id: "stopped", status: "interrupted" } }]) {
    const f = await fixture(t); await f.configure(); await f.send(); Object.assign(f.thread, patch);
    await f.pump(); assert.equal(f.sends.length, 0);
    Object.assign(f.thread, { state: "idle", needsAttention: false }); f.next();
    assert.equal((await f.pump()).state, "sent"); assert.equal(f.sends.length, 1);
  }
});

for (const status of ["failed", "interrupted"]) for (const readNumber of [1, 2])
  test(`${status} at read ${readNumber} leaves ordinary messages unread and unreserved`, async context => {
    const state = await fixture(context); await state.configure(); const message = await state.send();
    state.reads = 0;
    state.onRead = () => { if (state.reads === readNumber) state.thread.latestTurn.status = status; };
    const observed = await state.pump();
    assert.equal(observed.state, "waiting_for_user"); assert.equal(observed.code, "desktop_attention_required");
    assert.equal(state.reads, readNumber); assert.equal(state.sends.length, 0);
    assert.equal((await state.saved()).deliveries["message:" + message.id], undefined);
    assert.equal((await readMessages(state.root, { project: state.project, toAgentId: state.agentId,
      messageIds: [message.id] }))[0].status, "unread");
  });

for (const status of ["failed", "interrupted"]) for (const readNumber of [1, 2]) for (const payload of ["result", "notice"])
  test(`${status} at read ${readNumber} suppresses only ordinary messages beside a ${payload}`, async context => {
    const state = await fixture(context); await state.configure(); await state.task(payload);
    if (payload === "result") await state.finish(payload); else await state.notice(payload);
    const message = await state.send(); state.reads = 0;
    state.onRead = () => { if (state.reads === readNumber) state.thread.latestTurn.status = status; };
    assert.equal((await state.pump()).state, "sent"); assert.equal(state.reads, 2); assert.equal(state.sends.length, 1);
    assert.match(state.sends[0], payload === "result" ? /Task result: completed/ : /CLI session recovery continued/);
    assert.doesNotMatch(state.sends[0], new RegExp(message.id));
    assert.equal((await state.saved()).deliveries["message:" + message.id], undefined);
    assert.equal((await readMessages(state.root, { project: state.project, toAgentId: state.agentId,
      messageIds: [message.id] }))[0].status, "unread");
    state.onRead = null; state.next(); await state.pump();
    assert.equal(state.sends.length, 2); assert.match(state.sends[1], new RegExp(message.id));
    assert.doesNotMatch(state.sends[1], /Task result: completed|CLI session recovery continued/);
  });

for (const status of ["failed", "interrupted"])
  test(`a ${status} first read cannot reenable ordinary messages during the same pump`, async context => {
    const state = await fixture(context); await state.configure(); await state.task("result"); await state.finish("result");
    const message = await state.send(); state.reads = 0;
    state.onRead = () => { state.thread.latestTurn.status = state.reads === 1 ? status : "completed"; };
    assert.equal((await state.pump()).state, "sent"); assert.equal(state.sends.length, 1);
    assert.match(state.sends[0], /Task result: completed/); assert.doesNotMatch(state.sends[0], new RegExp(message.id));
    assert.equal((await state.saved()).deliveries["message:" + message.id], undefined);
  });

for (const guard of ["active", "attention"]) for (const readNumber of [1, 2])
  test(`${guard} at read ${readNumber} still blocks messages, results and recovery notices together`, async context => {
    const state = await fixture(context); await state.configure();
    await state.task("result"); await state.finish("result"); await state.task("notice");
    const noticeId = await state.notice("notice"), message = await state.send(); state.reads = 0;
    state.onRead = () => {
      if (state.reads !== readNumber) return;
      if (guard === "active") state.thread.state = "active"; else state.thread.needsAttention = true;
    };
    assert.equal((await state.pump()).state, guard === "active" ? "waiting_for_desktop" : "waiting_for_user");
    assert.equal(state.sends.length, 0); assert.deepEqual((await state.saved()).deliveries, {});
    const unread = await readMessages(state.root, { project: state.project, toAgentId: state.agentId,
      messageIds: [message.id, noticeId] });
    assert.equal(unread.length, 2); assert.ok(unread.every(item => item.status === "unread"));
    state.onRead = null; state.thread.state = "idle"; state.thread.needsAttention = false; state.next();
    assert.equal((await state.pump()).state, "sent"); assert.equal(state.sends.length, 1);
    assert.match(state.sends[0], /Task result: completed/); assert.match(state.sends[0], /CLI session recovery continued/);
    assert.match(state.sends[0], new RegExp(message.id));
  });

test("waiting for user backs off local reads and binding writes for thirty seconds without starving new results", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  const message = await state.send(); state.thread.latestTurn.status = "interrupted"; state.reads = 0;
  assert.equal((await state.pump({ retryMs: 30000 })).state, "waiting_for_user"); assert.equal(state.reads, 1);
  state.advance(1000); await state.task("result"); await state.finish("result");
  const saved = await state.saved(), before = await stat(state.file, { bigint: true });
  for (const elapsed of [0, 28999]) {
    state.advance(elapsed); assert.equal((await state.pump({ retryMs: 30000 })).state, "waiting_for_user");
    assert.equal(state.reads, 1); assert.equal(state.sends.length, 0); assert.deepEqual(await state.saved(), saved);
    const after = await stat(state.file, { bigint: true });
    assert.equal(after.ino, before.ino); assert.equal(after.mtimeNs, before.mtimeNs);
  }
  state.advance(1); assert.equal((await state.pump({ retryMs: 30000 })).state, "sent");
  assert.equal(state.reads, 3); assert.equal(state.sends.length, 1); assert.match(state.sends[0], /Task result: completed/);
  assert.doesNotMatch(state.sends[0], new RegExp(message.id));
  assert.equal((await state.saved()).deliveries["message:" + message.id], undefined);
  assert.equal((await readMessages(state.root, { project: state.project, toAgentId: state.agentId,
    messageIds: [message.id] }))[0].status, "unread");
});

test("acknowledgement or task reply transfer before reservation cancels an ordinary-message wake", async t => {
  for (const mode of ["acknowledged", "transferred"]) {
    const f = await fixture(t); await f.configure();
    if (mode === "transferred") await f.task("owned");
    const message = await f.send(mode === "transferred" ? { taskId: "owned" } : {});
    let reads = 0;
    f.onRead = async () => {
      if (++reads !== 2) return;
      if (mode === "acknowledged") await acknowledgeMessage(f.root, { project: f.project, agentId: f.agentId, messageId: message.id });
      else await updateTask(f.root, { project: f.project, taskId: "owned",
        expectedRevision: (await getTask(f.root, f.project, "owned")).revision, replyToAgentId: "other" });
    };
    await f.pump(); assert.equal(f.sends.length, 0);
    assert.equal((await f.saved()).deliveries["message:" + message.id], undefined);
  }
});

test("uncertain message deliveries survive restart and cannot be sent twice", async t => {
  const f = await fixture(t); await f.configure(); const message = await f.send(); f.failSend = true;
  assert.equal((await f.pump()).state, "uncertain"); f.next(); await f.pump();
  assert.equal(f.sends.length, 1);
  assert.equal((await f.saved()).deliveries["message:" + message.id].state, "uncertain");
  f.failSend = false; await f.send(); await f.pump(); assert.equal(f.sends.length, 2);
  assert.doesNotMatch(f.sends[1], new RegExp(message.id));
});

for (const receiptState of ["sending", "uncertain"]) for (const threadState of ["idle", "active"])
  test(`${receiptState} on the same ${threadState} source turn stays uncertain beside new messages and results`, async context => {
    const state = await fixture(context); await state.configure(); const original = await state.send();
    state.failSend = true; assert.equal((await state.pump()).state, "uncertain"); state.failSend = false;
    const key = "message:" + original.id, saved = await state.saved();
    saved.deliveries[key].state = receiptState;
    saved.observation = { state: "waiting_for_desktop", pendingCount: 0, checkedAt: new Date(state.time).toISOString() };
    await writeFile(state.file, JSON.stringify(saved));
    await state.task("result"); await state.finish("result"); const fresh = await state.send();
    state.thread.state = threadState;
    for (let index = 0; index < 2; index++) {
      const observed = await state.pump();
      assert.equal(observed.state, "uncertain"); assert.equal(observed.code, "desktop_delivery_unconfirmed");
      assert.equal(observed.pendingCount, 2); assert.equal(state.sends.length, 1);
      const current = await state.saved(); assert.deepEqual(current.deliveries[key], saved.deliveries[key]);
      assert.equal(current.deliveries["result:1:completed"], undefined);
      assert.equal(current.deliveries["message:" + fresh.id], undefined);
    }
    state.thread.state = "idle"; state.next(); assert.equal((await state.pump()).state, "sent");
    assert.equal(state.sends.length, 2); assert.match(state.sends[1], /Task result: completed/);
    assert.match(state.sends[1], new RegExp(fresh.id)); assert.doesNotMatch(state.sends[1], new RegExp(original.id));
    await state.pump(); assert.equal(state.sends.length, 2);
    assert.deepEqual((await state.saved()).deliveries[key], saved.deliveries[key]);
    const unread = await readMessages(state.root, { project: state.project, toAgentId: state.agentId,
      messageIds: [original.id, fresh.id] });
    assert.equal(unread.length, 2); assert.ok(unread.every(item => item.status === "unread"));
  });

test("a second read returning to an unknown source turn preserves uncertain delivery instead of busy", async context => {
  const state = await fixture(context); await state.configure(); await state.send(); state.failSend = true;
  await state.pump(); state.failSend = false;
  const originalTurn = state.thread.latestTurn.id; state.next(); const fresh = await state.send(); state.reads = 0;
  state.onRead = () => {
    if (state.reads !== 2) return;
    state.thread.state = "active"; state.thread.latestTurn.id = originalTurn;
  };
  const observed = await state.pump();
  assert.equal(observed.state, "uncertain"); assert.equal(observed.code, "desktop_delivery_unconfirmed");
  assert.equal(state.reads, 2); assert.equal(state.sends.length, 1);
  assert.equal((await state.saved()).deliveries["message:" + fresh.id], undefined);
});

test("five message wakes at thirty-second cadence pause only ordinary wakeup and explicit off/on rearms without replay", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  for (let index = 0; index < 5; index++) {
    await state.send(); await state.pump({ retryMs: 30000 }); state.next(); state.advance(30000);
  }
  assert.equal(state.sends.length, 5); const held = await state.send();
  assert.equal((await state.pump({ retryMs: 30000 })).code, "desktop_message_loop_paused");
  assert.equal((await state.saved()).messageWakeHold.code, "desktop_message_loop_paused");
  await state.pump({ retryMs: 30000 }); assert.equal(state.sends.length, 5);
  await state.task("result"); await state.finish("result"); state.advance(30000); await state.pump({ retryMs: 30000 });
  assert.equal(state.sends.length, 6); assert.match(state.sends[5], /Task result: completed/);
  assert.doesNotMatch(state.sends[5], new RegExp(held.id));
  await state.configure(false); await state.configure(); state.next(); const fresh = await state.send();
  assert.equal((await state.pump()).state, "sent"); assert.equal(state.sends.length, 7);
  assert.match(state.sends[6], new RegExp(fresh.id)); assert.doesNotMatch(state.sends[6], new RegExp(held.id));
  assert.equal((await state.saved()).deliveries["message:" + held.id].state, "historical");
});

for (const mode of ["different-sender", "older-generation", "outside-five-minutes"])
  test(`message loop protection ignores ${mode} receipts`, async context => {
    const state = await fixture(context); useClock(context, state); await state.configure();
    for (let index = 0; index < 5; index++) {
      await state.send(); await state.pump(); state.next(); state.advance(30000);
    }
    let fromAgentId = state.worker;
    if (mode === "different-sender") {
      fromAgentId = "second-worker";
      await registerAgent(state.root, { project: state.project, agentId: fromAgentId, agentType: "codex", runtime: "external" });
    } else if (mode === "older-generation") {
      const saved = await state.saved(); saved.messageWakeGeneration++;
      await writeFile(state.file, JSON.stringify(saved));
    } else state.advance(300000);
    const fresh = await state.send({ fromAgentId });
    assert.equal((await state.pump()).state, "sent"); assert.equal(state.sends.length, 6);
    assert.match(state.sends[5], new RegExp(fresh.id)); assert.equal((await state.saved()).messageWakeHold, undefined);
  });

test("coalesced messages count as one distinct wake receipt within the five-minute window", async context => {
  const state = await fixture(context); useClock(context, state); await state.configure();
  for (let index = 0; index < 5; index++) {
    for (let messageIndex = 0; messageIndex < (index === 0 ? 10 : 1); messageIndex++) await state.send();
    assert.equal((await state.pump()).state, "sent"); state.next(); state.advance(30000);
  }
  assert.equal(state.sends.length, 5);
  const receipts = Object.values((await state.saved()).deliveries);
  assert.equal(receipts.length, 14); assert.equal(new Set(receipts.map(item => item.receiptId)).size, 5);
  await state.send(); assert.equal((await state.pump()).code, "desktop_message_loop_paused");
  assert.equal(state.sends.length, 5);
});

test("archive observed before a send closes both controls and preserves unread mail and receipts", async t => {
  for (const archiveAt of [1, 2]) {
    const f = await fixture(t); await f.configure(); await f.send();
    const saved = await f.saved();
    saved.recovery = { ...saved.recovery, enabled: true, intervalSeconds: 7, lastAttempt: { state: "sent", turnId: "old" } };
    await writeFile(f.file, JSON.stringify(saved));
    let reads = 0; f.onRead = () => { if (++reads === archiveAt) f.thread.archived = true; };
    const state = await f.pump();
    assert.equal(state.code, "desktop_archived"); assert.equal(state.enabled, false);
    assert.equal(state.recovery.enabled, false); assert.equal(state.recovery.intervalSeconds, 7); assert.equal(f.sends.length, 0);
    assert.deepEqual((await f.saved()).recovery.lastAttempt, saved.recovery.lastAttempt);
  }
});

test("task deletion cancels pending messages, while an uncertain message reservation blocks deletion", async t => {
  for (const mode of ["before-send", "uncertain"]) {
    const f = await fixture(t); await f.configure(); await f.task("work"); await f.finish("work");
    // Consume the automatic result so this test exercises only the ordinary message path.
    for (const message of await readMessages(f.root, { project: f.project, toAgentId: f.agentId }))
      await acknowledgeMessage(f.root, { project: f.project, agentId: f.agentId, messageId: message.id });
    await f.send({ taskId: "work" });
    const target = { kind: "task", id: "work" };
    if (mode === "before-send") {
      let done = false;
      f.onRead = async () => {
        if (done) return; done = true;
        const plan = await previewWorkDeletion(f.root, { project: f.project, target });
        await deleteWork(f.root, { project: f.project, target, requestId: "delete-before-send", token: plan.token });
      };
      await f.pump(); assert.equal(f.sends.length, 0);
    } else {
      f.failSend = true; await f.pump(); assert.equal(f.sends.length, 1);
      const plan = await previewWorkDeletion(f.root, { project: f.project, target });
      assert.ok(plan.blockers.some(item => item.code === "work_delivery_unconfirmed"));
    }
  }
});

test("an uncertain taskless message does not block deleting an unrelated task named message", async t => {
  const f = await fixture(t); await f.configure(); await f.send(); f.failSend = true; await f.pump();
  await f.task("message"); await f.finish("message");
  const plan = await previewWorkDeletion(f.root, { project: f.project, target: { kind: "task", id: "message" } });
  assert.equal(plan.blockers.some(item => item.code === "work_delivery_unconfirmed"), false);
});
