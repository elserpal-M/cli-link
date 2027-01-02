import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { scheduleSend, getScheduledSend, listScheduledSends, cancelScheduledSend, runDueScheduledSends, startScheduledSendMonitor } from "../src/scheduled-sends.mjs";
import { transformScheduledSendReceipts } from "../src/project-receipt-transform.mjs";
import { getTask, listTasks, registerAgent } from "../src/workflow.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "bridge-schedule-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const root = path.join(folder, "store"), cwd = path.join(folder, "source");
  await mkdir(cwd);
  const git = (...args) => {
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  git("init", "--quiet"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "baseline");
  const project = "schedule-fixture";
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  let clock = Date.parse("2026-10-20T18:59:00Z");
  const sessionId = randomUUID(), terminalId = randomUUID();
  const channels = [{ id: "channel-a", name: "Saved A", agentType: "codex", host: "fixture.invalid", model: "gpt-fixture", protocol: "responses" }];
  const sent = [], launches = [];
  const deps = { now: () => clock, installationRoot: path.join(folder, "installation"), codexQueueAvailable: true,
    listCliChannels: async () => channels, listChannels: async () => channels,
    listTerminals: async () => ({ terminals: [{ id: terminalId, nativeSessionId: sessionId, autoReceive: true }] }),
    queueScheduledTerminalMessage: async (store, input) => { sent.push(input); return { state: "queued", nativeSessionId: input.nativeSessionId }; },
    launch: async record => { launches.push(record); return { accepted: true }; }, isAlive: () => false,
  };
  const input = { project, requestId: "first", title: "Timed review", scheduledAt: "2026-10-21T03:00:00+08:00", fromAgentId: "controller",
    action: { type: "message", terminalId, nativeSessionId: sessionId, body: "Synthetic line one\nSynthetic line two" } };
  const recordsPath = path.join(root, ".runtime/scheduled-sends", project, "records.json");
  return { root, cwd, project, input, deps, sent, launches, channels, git, recordsPath, advance: ms => { clock += ms; } };
}

test("timed sends persist across service recreation, never send early, and do not expose bodies in lists", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  assert.equal(schedule.scheduledAt, "2026-10-20T19:00:00.000Z");
  assert.equal(schedule.status, "scheduled");
  assert.doesNotMatch(JSON.stringify(await listScheduledSends(f.root, f.project)), /Synthetic line/);
  assert.equal((await getScheduledSend(f.root, { project: f.project, scheduleId: schedule.id })).action.body, f.input.action.body);
  const first = startScheduledSendMonitor(f.root, { ...f.deps, project: f.project });
  await first.tick(); await first.close();
  assert.equal(f.sent.length, 0);
  f.advance(60000);
  const second = startScheduledSendMonitor(f.root, { ...f.deps, project: f.project });
  await second.tick(); await second.close();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].nativeSessionId, f.input.action.nativeSessionId);
  assert.equal((await listScheduledSends(f.root, f.project))[0].status, "sent");
  assert.deepEqual(await runDueScheduledSends(f.root, { project: f.project }, f.deps), []);
});

async function mixedProjectFixture(t) {
  const f = await fixture(t);
  const folder = path.join(f.root, ".runtime/scheduled-sends");
  for (const project of ["one", "two"]) await mkdir(path.join(folder, project), { recursive: true });
  // Use discovery order rather than assuming readdir sorts project names.
  const [broken, healthy] = await readdir(folder);
  const brokenPath = path.join(folder, broken, "records.json");
  await writeFile(brokenPath, "{");
  await scheduleSend(f.root, { ...f.input, project: healthy }, {
    ...f.deps, listAgents: async () => [{ agentId: f.input.fromAgentId }],
  });
  f.advance(60000);
  return { ...f, broken, healthy, brokenPath };
}

test("a corrupt project cannot starve a later due project or cause repeat delivery on the next tick", async t => {
  const f = await mixedProjectFixture(t);
  const monitor = startScheduledSendMonitor(f.root, { ...f.deps, intervalMs: 60000 });
  try {
    for (let tick = 0; tick < 2; tick++) {
      await assert.rejects(monitor.tick(), { code: "schedule_state_corrupt" });
      assert.deepEqual(f.sent.map(send => send.project), [f.healthy]);
      assert.equal((await listScheduledSends(f.root, f.healthy))[0].status, "sent");
      assert.equal(await readFile(f.brokenPath, "utf8"), "{");
    }
  } finally { await monitor.close(); }
});

test("a targeted monitor reports corruption without scanning another due project", async t => {
  const f = await mixedProjectFixture(t);
  const monitor = startScheduledSendMonitor(f.root, { ...f.deps, project: f.broken, intervalMs: 60000 });
  try {
    await assert.rejects(monitor.tick(), { code: "schedule_state_corrupt" });
    assert.equal(await readFile(f.brokenPath, "utf8"), "{");
    assert.equal(f.sent.length, 0);
    assert.equal((await listScheduledSends(f.root, f.healthy))[0].status, "scheduled");
  } finally { await monitor.close(); }
});

test("after downtime the scheduler expires unstarted sends by due time and preserves uncertain receipts", async context => {
  const state = await fixture(context);
  const { root, project, input, deps, recordsPath } = state;
  const schedule = async (requestId, extra) => (await scheduleSend(root, { ...input, requestId, ...extra }, deps)).schedule;
  const message = await schedule("message");
  const task = await schedule("task", { action: { type: "task", agentType: "codex", channelId: "channel-a", cwd: state.cwd, goal: "Synthetic task" } });
  const unknown = await schedule("unknown");
  const fresh = await schedule("fresh", { scheduledAt: new Date(Date.parse(input.scheduledAt) + 1).toISOString() });
  const records = JSON.parse(await readFile(recordsPath, "utf8"));
  records.find(record => record.id === unknown.id).status = "dispatching";
  await writeFile(recordsPath, JSON.stringify(records));
  state.advance(60000 + 86400000);
  const results = await runDueScheduledSends(root, { project }, deps);
  for (const item of [message, task]) {
    const result = results.find(row => row.id === item.id);
    assert.deepEqual([result.status, result.code, result.dispatchedAt], ["failed", "schedule_expired", null]);
    assert.equal((await getScheduledSend(root, { project, scheduleId: item.id })).action.type, item === task ? "task" : "message");
  }
  assert.equal(results.find(row => row.id === unknown.id).status, "uncertain");
  assert.equal(results.find(row => row.id === fresh.id).status, "sent");
  assert.deepEqual(await runDueScheduledSends(root, { project }, deps), []);
  assert.equal(state.sent.length, 1); assert.equal(state.launches.length, 0);
  assert.deepEqual(await listTasks(root, project), []);
});

test("empty scheduler discovery does not create a project directory", async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "bridge-empty-schedule-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  assert.deepEqual(await runDueScheduledSends(folder, { project: "empty" }), []);
  assert.deepEqual(await readdir(folder), []);
  await assert.rejects(runDueScheduledSends(folder, { project: "../escape" }), { code: "invalid_schedule_request" });
});

test("settled and future schedules return while another owner holds the project lock", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  const release = await acquireDirectoryLock(path.join(path.dirname(f.recordsPath), ".lock"));
  let timer;
  try {
    const bounded = action => Promise.race([action, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("inactive queue tried to acquire a held lock")), 1500);
    })]).finally(() => clearTimeout(timer));
    const original = await readFile(f.recordsPath, "utf8");
    assert.deepEqual(await bounded(runDueScheduledSends(f.root, { project: f.project }, f.deps)), []);
    for (const status of ["sent", "cancelled", "failed", "uncertain"]) {
      const records = JSON.parse(original); records[0].status = status;
      await writeFile(f.recordsPath, JSON.stringify(records));
      assert.deepEqual(await bounded(runDueScheduledSends(f.root, { project: f.project }, f.deps)), []);
    }
    const records = JSON.parse(original); records[0].status = "dispatching";
    await writeFile(f.recordsPath, JSON.stringify(records));
    assert.deepEqual(await bounded(runDueScheduledSends(f.root, { project: f.project, scheduleId: "another-record" }, f.deps)), []);
    assert.equal(f.sent.length, 0);
    assert.equal((await getScheduledSend(f.root, { project: f.project, scheduleId: schedule.id })).status, "dispatching");
  } finally { clearTimeout(timer); await release(); }
});

test("a cancellation committed after discovery is re-read under the dispatch lock", async t => {
  const f = await fixture(t);
  await scheduleSend(f.root, f.input, f.deps);
  f.advance(60000);
  const release = await acquireDirectoryLock(path.join(path.dirname(f.recordsPath), ".lock"));
  let observed, timer, work;
  const discovered = new Promise(resolve => { observed = resolve; });
  try {
    work = runDueScheduledSends(f.root, { project: f.project }, { ...f.deps, now: () => { observed(); return f.deps.now(); } });
    await Promise.race([discovered, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("discovery did not precede the lock")), 1500);
    })]);
    const records = JSON.parse(await readFile(f.recordsPath, "utf8"));
    records[0].status = "cancelled"; records[0].revision++;
    await writeFile(f.recordsPath, JSON.stringify(records));
  } finally { clearTimeout(timer); await release(); }
  assert.deepEqual(await work, []);
  assert.equal(f.sent.length, 0);
  assert.equal((await listScheduledSends(f.root, f.project))[0].status, "cancelled");
});

test("invalid times, missing identities, and project escapes cannot create a schedule", async t => {
  const f = await fixture(t);
  for (const scheduledAt of ["2026-10-21T03:00:00", "2026-02-30T00:00:00Z", "invalid"]) {
    await assert.rejects(scheduleSend(f.root, { ...f.input, scheduledAt }, f.deps), { code: "invalid_schedule_request" });
  }
  await assert.rejects(scheduleSend(f.root, { ...f.input, scheduledAt: "2026-10-20T18:59:00Z" }, f.deps), { code: "schedule_time_not_future" });
  await assert.rejects(scheduleSend(f.root, { ...f.input, fromAgentId: "missing" }, f.deps), { code: "schedule_sender_not_found" });
  await assert.rejects(scheduleSend(f.root, { ...f.input, project: "../other" }, f.deps), { code: "invalid_schedule_request" });
  await assert.rejects(scheduleSend(f.root, { ...f.input, action: { ...f.input.action, nativeSessionId: randomUUID() } }, f.deps), { code: "schedule_session_not_found" });
  assert.deepEqual(await listScheduledSends(f.root, f.project), []);
});

test("schema boundaries reject oversized bodies, invalid targets, and unknown attachment metadata", async t => {
  const f = await fixture(t);
  const invalid = [
    ["request id", { requestId: "not a valid id" }],
    ["terminal id", { action: { ...f.input.action, terminalId: "not-a-uuid" } }],
    ["session id", { action: { ...f.input.action, nativeSessionId: "not-a-uuid" } }],
    ["empty body", { action: { ...f.input.action, body: "   " } }],
    ["oversized body", { action: { ...f.input.action, body: "x".repeat(20001) } }],
    ["unknown attachment", { action: { ...f.input.action, attachment: { name: "fixture.txt" } } }],
    ["unknown metadata", { action: { ...f.input.action, metadata: { source: "fixture" } } }],
    ["invalid task target", { action: { type: "task", agentType: "codex", channelId: "channel-a", cwd: f.cwd,
      goal: "Synthetic task", replyToAgentId: "not a valid target" } }],
  ];
  for (const [label, change] of invalid)
    await assert.rejects(scheduleSend(f.root, { ...f.input, ...change }, f.deps), { code: "invalid_schedule_request" }, label);
  assert.deepEqual(await listScheduledSends(f.root, f.project), []);
});

test("a schedule exactly 24 hours old expires while one millisecond newer is still delivered", async t => {
  const f = await fixture(t);
  const boundary = (await scheduleSend(f.root, { ...f.input, requestId: "boundary" }, f.deps)).schedule;
  const newer = (await scheduleSend(f.root, { ...f.input, requestId: "newer",
    scheduledAt: new Date(Date.parse(f.input.scheduledAt) + 1).toISOString() }, f.deps)).schedule;
  f.advance(86400000 + 60000);
  const results = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  const expired = results.find(value => value.id === boundary.id), sent = results.find(value => value.id === newer.id);
  assert.deepEqual([expired.status, expired.code, expired.dispatchedAt], ["failed", "schedule_expired", null]);
  assert.equal(sent.status, "sent");
  assert.equal(f.sent.length, 1);
  assert.deepEqual(await runDueScheduledSends(f.root, { project: f.project }, f.deps), []);
});

test("cancel rejects malformed and stale revisions, and dispatched records cannot be cancelled", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  for (const expectedRevision of [0, 1.5])
    await assert.rejects(cancelScheduledSend(f.root, { project: f.project, scheduleId: schedule.id, expectedRevision }, f.deps),
      { code: "invalid_schedule_request" });
  await assert.rejects(cancelScheduledSend(f.root, { project: f.project, scheduleId: schedule.id, expectedRevision: 2 }, f.deps),
    { code: "schedule_revision_conflict" });
  f.advance(60000);
  const [sent] = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  await assert.rejects(cancelScheduledSend(f.root, { project: f.project, scheduleId: schedule.id, expectedRevision: 1 }, f.deps),
    { code: "schedule_revision_conflict" });
  await assert.rejects(cancelScheduledSend(f.root, { project: f.project, scheduleId: schedule.id, expectedRevision: sent.revision }, f.deps),
    { code: "schedule_already_dispatched" });
});

test("corrupt or partial persisted records fail closed without being replaced or dispatched", async t => {
  const f = await fixture(t);
  await scheduleSend(f.root, f.input, f.deps);
  const original = await readFile(f.recordsPath, "utf8");
  for (const contents of ["{", JSON.stringify([{ schemaVersion: 1, status: "scheduled" }])]) {
    await writeFile(f.recordsPath, contents);
    await assert.rejects(listScheduledSends(f.root, f.project), { code: "schedule_state_corrupt" });
    await assert.rejects(runDueScheduledSends(f.root, { project: f.project }, f.deps), { code: "schedule_state_corrupt" });
    assert.equal(await readFile(f.recordsPath, "utf8"), contents);
  }
  await writeFile(f.recordsPath, original);
  assert.equal((await listScheduledSends(f.root, f.project)).length, 1);
  assert.equal(f.sent.length, 0);
});

test("request replay is durable, concurrent creation deduplicates, and different content conflicts", async t => {
  const f = await fixture(t);
  const request = structuredClone(f.input);
  const first = scheduleSend(f.root, request, f.deps);
  request.title = "Changed after submission";
  request.action.body = "Different message";
  const replies = await Promise.all([first, scheduleSend(f.root, f.input, f.deps)]);
  assert.deepEqual(replies.map(value => value.duplicate).sort(), [false, true]);
  assert.equal(replies[0].schedule.id, replies[1].schedule.id);
  assert.equal(replies[0].schedule.title, f.input.title);
  await assert.rejects(scheduleSend(f.root, { ...f.input, title: "Different" }, f.deps), { code: "schedule_request_conflict" });
  f.advance(120000);
  await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal((await scheduleSend(f.root, f.input, f.deps)).duplicate, true, "a replay after dispatch does not fail as a past time");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].body, f.input.action.body);
});

test("moved schedules keep their original request identity and delivery state across two renames", async t => {
  const f = await fixture(t);
  const unknown = { ...f.input, requestId: "unknown", action: { ...f.input.action, body: "Synthetic uncertain send" } };
  const task = { ...f.input, requestId: "future-task", scheduledAt: "2026-10-20T19:01:00.000Z",
    action: { type: "task", agentType: "codex", channelId: "channel-a", cwd: f.cwd, goal: "Synthetic review task" } };
  for (const request of [f.input, unknown, task]) await scheduleSend(f.root, request, f.deps);
  f.advance(60000);
  const queue = f.deps.queueScheduledTerminalMessage;
  await runDueScheduledSends(f.root, { project: f.project }, { ...f.deps, queueScheduledTerminalMessage: async (store, input) => {
    await queue(store, input);
    return { state: input.body === unknown.action.body ? "unconfirmed" : "queued" };
  } });
  assert.equal(f.sent.length, 2);
  let records = JSON.parse(await readFile(f.recordsPath, "utf8"));
  assert.deepEqual(records.map(record => record.status), ["sent", "uncertain", "scheduled"]);
  const originalRecords = records;
  assert.equal(records[2].action.baseRef, f.git("rev-parse", "HEAD"));
  assert.equal(records[2].action.model, f.channels[0].model);
  const deps = { ...f.deps, listAgents: async () => assert.fail("A retry must never reserve a new schedule") };
  for (const project of ["renamed", "renamed-again"]) {
    const source = records, before = structuredClone(source);
    records = transformScheduledSendReceipts(source, { fromProject: source[0].project, toProject: project });
    assert.deepEqual(source, before);
    assert.deepEqual(records, before.map(record => ({ ...record, project, fingerprintProject: f.project })));
    assert.notEqual(records[2].action, source[2].action);
    const folder = path.join(f.root, ".runtime", "scheduled-sends", project);
    await mkdir(folder);
    const file = path.join(folder, "records.json");
    const saved = JSON.stringify(records);
    await writeFile(file, saved);
    for (const [index, request] of [f.input, unknown, task].entries()) {
      const retry = { ...request, project, scheduledAt: new Date(request.scheduledAt).toISOString() };
      const result = await scheduleSend(f.root, retry, deps);
      assert.equal(result.duplicate, true);
      for (const field of ["id", "requestId", "revision", "status", "delivery"])
        assert.deepEqual(result.schedule[field], originalRecords[index][field] ?? (field === "delivery" ? null : undefined));
      assert.equal(result.schedule.project, project);
      assert.equal(Object.hasOwn(result.schedule, "fingerprintProject"), false);
      await assert.rejects(scheduleSend(f.root, { ...retry, title: "Changed title" }, deps), { code: "schedule_request_conflict" });
      await assert.rejects(scheduleSend(f.root, { ...retry, fingerprintProject: f.project }, deps), { code: "invalid_schedule_request" });
    }
    for (const change of [{ model: records[2].action.model }, { baseRef: records[2].action.baseRef }])
      await assert.rejects(scheduleSend(f.root, { ...task, project, action: { ...task.action, ...change } }, deps),
        { code: "schedule_request_conflict" });
    assert.deepEqual(await runDueScheduledSends(f.root, { project }, deps), []);
    assert.equal(await readFile(file, "utf8"), saved);
  }
  assert.equal(f.sent.length, 2);
  assert.equal(f.launches.length, 0);
});

test("schedule conversion rejects foreign, duplicate, incomplete and in-flight records", async t => {
  const f = await fixture(t);
  await scheduleSend(f.root, f.input, f.deps);
  const [record] = JSON.parse(await readFile(f.recordsPath, "utf8"));
  const move = { fromProject: f.project, toProject: "renamed" };
  for (const changed of [{ project: "other" }, { schemaVersion: 2 }, { fingerprint: undefined }, { fingerprint: "invalid" },
    { fingerprintProject: null }, { terminalId: randomUUID() }, { status: "unknown" }, { action: undefined }])
    assert.throws(() => transformScheduledSendReceipts([{ ...record, ...changed }], move), { code: "invalid_scheduled_send_receipt" });
  for (const changed of [{ requestId: "other" }, { id: "other" }])
    assert.throws(() => transformScheduledSendReceipts([record, { ...record, ...changed }], move), { code: "invalid_scheduled_send_receipt" });
  assert.throws(() => transformScheduledSendReceipts([{ ...record, status: "dispatching",
    revision: record.revision + 1, dispatchedAt: record.scheduledAt }], move), { code: "unsupported_scheduled_send_state" });
  assert.deepEqual(transformScheduledSendReceipts([], move), []);
  assert.equal(f.sent.length, 0);
});

test("independent schedulers serialize dispatch; cancellation cannot race past an accepted send", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  f.advance(60000);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const deps = { ...f.deps, queueScheduledTerminalMessage: async (...args) => { entered(); await blocked; return f.deps.queueScheduledTerminalMessage(...args); } };
  const one = runDueScheduledSends(f.root, { project: f.project }, deps);
  await started;
  const two = runDueScheduledSends(f.root, { project: f.project }, deps);
  const cancellation = cancelScheduledSend(f.root, { project: f.project, scheduleId: schedule.id, expectedRevision: 1 }, f.deps);
  const outcomes = Promise.allSettled([one, two, cancellation]);
  release();
  const results = await outcomes;
  assert.equal(results[0].status, "fulfilled"); assert.equal(results[1].status, "fulfilled");
  assert.equal(results[2].reason.code, "schedule_revision_conflict");
  assert.equal(f.sent.length, 1);
});

test("cancellation checks revision, supports retry of the same cancel, and prevents delivery", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  const input = { project: f.project, scheduleId: schedule.id, expectedRevision: 1 };
  await assert.rejects(cancelScheduledSend(f.root, { ...input, expectedRevision: 2 }, f.deps), { code: "schedule_revision_conflict" });
  assert.equal((await cancelScheduledSend(f.root, input, f.deps)).schedule.status, "cancelled");
  assert.equal((await cancelScheduledSend(f.root, input, f.deps)).duplicate, true);
  f.advance(60000); await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal(f.sent.length, 0);
  await assert.rejects(getScheduledSend(f.root, { project: "another-project", scheduleId: schedule.id }), { code: "schedule_not_found" });
});

test("interrupted dispatch and lost receipts are uncertain and never replayed", async t => {
  const f = await fixture(t);
  await scheduleSend(f.root, f.input, f.deps);
  const records = JSON.parse(await readFile(f.recordsPath, "utf8"));
  records[0].status = "dispatching";
  await writeFile(f.recordsPath, JSON.stringify(records));
  f.advance(60000);
  const interrupted = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal(interrupted[0].status, "uncertain"); assert.equal(interrupted[0].code, "schedule_dispatch_interrupted");
  f.advance(-60000);
  await scheduleSend(f.root, { ...f.input, requestId: "lost-receipt" }, f.deps); f.advance(60000);
  const lost = await runDueScheduledSends(f.root, { project: f.project }, { ...f.deps,
    queueScheduledTerminalMessage: async () => { throw new Error("PRIVATE_RAW_PROVIDER_ERROR"); } });
  assert.equal(lost[0].status, "uncertain"); assert.equal(lost[0].code, "schedule_dispatch_unconfirmed");
  assert.doesNotMatch(await readFile(f.recordsPath, "utf8"), /PRIVATE_RAW_PROVIDER_ERROR/);
  assert.deepEqual(await runDueScheduledSends(f.root, { project: f.project }, f.deps), []); assert.equal(f.sent.length, 0);
});

test("known unavailable conversations fail while unconfirmed queue acceptance remains uncertain", async t => {
  const f = await fixture(t);
  for (const code of ["terminal_not_ready", "terminal_identity_unconfirmed", "codex_queue_unavailable", null]) {
    await scheduleSend(f.root, { ...f.input, requestId: code ?? "unknown" }, f.deps);
  }
  f.advance(60000);
  let index = 0;
  const codes = ["terminal_not_ready", "terminal_identity_unconfirmed", "codex_queue_unavailable"];
  const results = await runDueScheduledSends(f.root, { project: f.project }, { ...f.deps, queueScheduledTerminalMessage: async () => {
    const code = codes[index++]; if (code) throw Object.assign(new Error(code), { code }); return { state: "unconfirmed" };
  } });
  assert.deepEqual(results.map(value => value.status), ["failed", "failed", "failed", "uncertain"]);
});

test("new tasks freeze commit and model, reserve a fresh native window, and forward guard plus read-only review", async t => {
  const f = await fixture(t), baseline = f.git("rev-parse", "HEAD");
  const action = { type: "task", agentType: "codex", channelId: "channel-a", cwd: f.cwd, kind: "review", goal: "Synthetic review only", replyToAgentId: "controller" };
  const { schedule } = await scheduleSend(f.root, { ...f.input, action }, f.deps);
  const saved = await getScheduledSend(f.root, { project: f.project, scheduleId: schedule.id });
  assert.equal(saved.action.baseRef, baseline); assert.equal(saved.action.model, "gpt-fixture"); assert.equal(saved.action.recover, true);
  assert.deepEqual(await listTasks(f.root, f.project), []);
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "later");
  f.channels[0].model = "later-default";
  const profile = path.join(f.root, "local-profile"), parent = path.join(f.root, "private-homes");
  await mkdir(parent); await mkdir(path.join(profile, "CLI-Link"), { recursive: true });
  await writeFile(path.join(profile, "CLI-Link", "terminal-homes.json"), JSON.stringify({ schemaVersion: 1, roots: { [f.root]: parent } }));
  f.deps.baseEnv = { LOCALAPPDATA: profile };
  f.advance(60000);
  const [sent] = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal(sent.status, "sent", JSON.stringify(sent)); assert.equal(sent.delivery.state, "launch_requested");
  assert.equal(f.launches.length, 1);
  const launch = f.launches[0];
  assert.equal(launch.id, saved.terminalId); assert.equal(launch.recover, true); assert.equal(launch.sandbox, "read-only");
  assert.equal(launch.homeDirectory, path.join(parent, saved.terminalId));
  assert.equal(launch.model, "gpt-fixture"); assert.ok(launch.runId); assert.equal(launch.nativeSessionId, null);
  const task = await getTask(f.root, f.project, sent.taskId);
  assert.equal(task.targetAgentId, `terminal-codex-${saved.terminalId}`); assert.equal(task.replyToAgentId, "controller");
  assert.equal(task.maxAttempts, 1); assert.equal(task.attempts, 0); assert.equal(task.baseCommit, baseline);
  assert.equal(task.workspaceMode, "isolated"); assert.notEqual(task.workspacePath, f.cwd);
});

test("a changed saved channel is refused before a task or native window is created", async t => {
  const f = await fixture(t);
  await scheduleSend(f.root, { ...f.input, action: { type: "task", agentType: "codex", channelId: "channel-a", cwd: f.cwd, goal: "Synthetic task" } }, f.deps);
  f.channels[0].host = "different.invalid"; f.advance(60000);
  const [result] = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal(result.status, "failed"); assert.equal(result.code, "schedule_channel_unavailable");
  assert.equal(f.launches.length, 0); assert.deepEqual(await listTasks(f.root, f.project), []);
});

test("an inactive CCS route cannot be scheduled or dispatched after it has been disabled", async t => {
  const f = await fixture(t), channel = f.channels[0];
  channel.available = false;
  const input = { ...f.input, action: { type: "task", agentType: "codex", channelId: channel.id, cwd: f.cwd, goal: "Synthetic task" } };
  await assert.rejects(scheduleSend(f.root, input, f.deps), { code: "schedule_channel_unavailable" });
  channel.available = true; await scheduleSend(f.root, input, f.deps);
  channel.available = false; f.advance(60000);
  const [result] = await runDueScheduledSends(f.root, { project: f.project }, f.deps);
  assert.equal(result.status, "failed"); assert.equal(result.code, "schedule_channel_unavailable");
  assert.equal(f.launches.length, 0); assert.deepEqual(await listTasks(f.root, f.project), []);
});

test("the standalone runner processes a persisted due record and exits without Desktop or a model", async t => {
  const f = await fixture(t);
  const { schedule } = await scheduleSend(f.root, f.input, f.deps);
  const file = path.join(f.root, ".runtime/terminals", f.project, f.input.action.terminalId + ".json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, id: f.input.action.terminalId, project: f.project,
    nativeSessionId: f.input.action.nativeSessionId, status: "exited", runnerPid: null, cliPid: null }));
  const records = JSON.parse(await readFile(f.recordsPath, "utf8")); records[0].scheduledAt = new Date(Date.now() - 1000).toISOString();
  await writeFile(f.recordsPath, JSON.stringify(records));
  const child = spawn(process.execPath, [path.resolve("scripts/scheduled-sends.mjs"), "--root", f.root, "--project", f.project, "--watch", "--schedule-id", schedule.id], { windowsHide: true });
  const timer = setTimeout(() => child.kill(), 15000);
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const exit = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
  clearTimeout(timer);
  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal(stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/, ""), "");
  assert.doesNotMatch(stdout, /Synthetic line/);
  assert.match(stdout, /terminal_not_ready/);
  assert.equal((await getScheduledSend(f.root, { project: f.project, scheduleId: schedule.id })).status, "failed");
});
