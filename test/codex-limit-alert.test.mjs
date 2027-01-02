import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { startCodexInboxMonitor } from "../src/terminals.mjs";
import { acknowledgeMessage, claimTask, createTask, readMessages, registerAgent } from "../src/workflow.mjs";

const compact = { code: "invalid_request_error", message: "本站不支持上下文压缩，请直接新开一个会话。PRIVATE" };
const lines = rows => rows.map(row => JSON.stringify(row) + "\n").join("");

async function fixture(t, changes = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-stop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "limits", id = randomUUID(), runId = randomUUID(), nativeSessionId = randomUUID();
  const agentId = `terminal-codex-${id}`, homeDirectory = path.join(root, "homes", "terminals", id);
  const file = path.join(root, ".runtime", "terminals", project, id + ".json");
  const rollout = path.join(homeDirectory, "sessions", "rollout-test.jsonl");
  const time = Date.now(), timestamp = new Date(time).toISOString();
  const record = { schemaVersion: 1, id, agentId, project, runId, nativeSessionId, homeDirectory, cwd: root,
    agentType: "codex", title: "Window 13", status: "running", installationRoot: root, revision: 6,
    createdByAgentId: "launcher", runnerPid: 6401, cliPid: 6402, recover: false, autoReceive: false,
    history: [], requests: [], launchRequestedAt: new Date(time - 10000).toISOString(), lastHeartbeatAt: timestamp, ...changes };
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(path.dirname(rollout), { recursive: true });
  await writeFile(file, JSON.stringify(record));
  const event = (type, turn_id, data) => ({ type: "event_msg", timestamp, payload: { type, turn_id, ...data } });
  const ok = randomUUID();
  await writeFile(rollout, lines([{ type: "session_meta", payload: { id: nativeSessionId, cwd: root, source: "cli" } },
    event("task_started", ok), event("task_complete", ok, { last_agent_message: "PRIVATE" })]));
  const append = (...rows) => appendFile(rollout, lines(rows));
  const stop = (error, turn = randomUUID(), extra = {}) => append(event("task_started", turn),
    event("token_count", turn, { info: { last_token_usage: { input_tokens: 198765 } } }),
    event("task_complete", turn, { last_agent_message: null, error, ...extra }));
  const monitor = (deps = {}) => {
    let tick;
    const timer = t.mock.method(globalThis, "setInterval", callback => { tick = callback; return { unref() {} }; });
    const service = startCodexInboxMonitor(root, { isAlive: () => true, now: () => time, ...deps });
    timer.mock.restore(); t.after(() => service.close());
    return { tick, close: service.close };
  };
  const messages = async () => (await readMessages(root, { project, includeAcked: true })).filter(m => m.fromAgentId === agentId);
  return { root, record, event, append, stop, monitor, messages, read: async () => JSON.parse(await readFile(file, "utf8")),
    patch: async fields => writeFile(file, JSON.stringify({ ...record, ...fields })) };
}

test("a failed compact wakes the exact claimed controller once across two monitors, ACK and restart", async t => {
  const f = await fixture(t);
  const { project, agentId, id, runId, runnerPid, cliPid, nativeSessionId } = f.record;
  const controller = "agy-app-" + randomUUID();
  await registerAgent(f.root, { project, agentId, agentType: "codex", runtime: "external" });
  await registerAgent(f.root, { project, agentId: controller, agentType: "antigravity", runtime: "external" });
  const task = await createTask(f.root, { project, title: "Fixture", goal: "Local test", targetAgentId: agentId, replyToAgentId: controller });
  await claimTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, agentId },
    { terminalRun: { agentId, agentType: "codex", terminalId: id, runId, runnerPid, workerPid: cliPid } });
  const turn = randomUUID();
  const error = { code: "invalid_request_error", message: "本站不支持上下文压缩，请直接新开一个会话继续" };
  await f.stop({ message: JSON.stringify({ error }) + "\n", codex_error_info: "other" }, turn);
  const a = f.monitor(), b = f.monitor();
  await Promise.all([a.tick(), b.tick()]);
  await a.tick(); await b.close();
  const messages = await f.messages();
  assert.equal(messages.length, 1);
  const [message] = messages;
  assert.equal(message.kind, "status"); assert.equal(message.status, "unread");
  assert.equal(message.taskId, task.id); assert.equal(message.toAgentId, controller);
  for (const value of [id, project, task.id, runId, nativeSessionId, "Window 13", "compaction_unsupported",
    "completedTurns=1", "lastInputTokens=198765", "Open a fresh continuation window or trigger handoff; safe close is ready"])
    assert.ok(message.body.includes(value), value);
  assert.doesNotMatch(message.body, /PRIVATE|本站|invalid_request_error/);
  await acknowledgeMessage(f.root, { project, agentId: controller, messageId: message.id });
  await a.close();
  await f.append(f.event("task_complete", turn, { error: compact }));
  await f.monitor().tick();
  assert.equal((await f.messages()).length, 1);
  assert.deepEqual(await f.read(), f.record, "alert receipts must not change terminal or handoff generation");
});

test("only a matching failed or aborted turn inherits its separate native error", async t => {
  const { append, event, monitor, messages } = await fixture(t);
  const { tick } = monitor();
  const first = randomUUID(), second = randomUUID();
  await append(event("task_started", first), event("error", first, compact));
  await tick(); assert.deepEqual(await messages(), []);
  await append(event("turn_aborted", first)); await tick(); await tick();
  const [notice] = await messages();
  assert.match(notice.body, /compaction_unsupported/); assert.doesNotMatch(notice.body, /PRIVATE/);
  await append(event("task_started", second), event("error", undefined, compact), event("task_complete", second, { status: "failed" }));
  await tick(); assert.equal((await messages()).length, 2);
  const stale = randomUUID(), next = randomUUID();
  await append(event("task_started", stale), event("error", stale, compact), event("task_started", next), event("turn_aborted", next));
  await tick();
  for (const [boundary, end] of [["user_message", { status: "failed" }], [null, { status: "completed" }],
    [null, { error: { status: 429, message: compact.message } }]]) {
    const id = randomUUID();
    await append(event("task_started", id), event("error", id, compact), ...(boundary ? [event(boundary, id)] : []),
      event("task_complete", id, end));
    await tick();
  }
  assert.equal((await messages()).length, 2);
});

test("launching controller receives each distinct turn even with both guard and pickup disabled", async t => {
  const f = await fixture(t, { title: "Fixture https://example.invalid/PRIVATE Bearer PRIVATE token=PRIVATE" });
  const { tick } = f.monitor();
  for (const [error, category] of [[{ error: compact }, "compaction_unsupported"],
    ["本会话累计调用已达 140 次上限，请开启新会话。", "turn_limit"], [{ code: "context_length_exceeded" }, "context_limit"]]) {
    await f.stop(error); await tick(); await tick();
    const message = (await f.messages()).find(m => m.body.includes(category));
    assert.ok(message, category); assert.equal(message.toAgentId, "launcher"); assert.equal(message.taskId, null);
    assert.doesNotMatch(message.body, /PRIVATE|https?:|example\.invalid/);
  }
  assert.equal((await f.messages()).length, 3);
});

test("HTTP, quota, transport and access vetoes cannot wake a controller despite a quoted limit", async t => {
  const f = await fixture(t), { tick } = f.monitor();
  for (const status of [429, 502, 504, 524, 401, 403, 402]) {
    await f.stop({ status, error: compact }); await tick();
    await f.stop(compact, randomUUID(), { http_status: status }); await tick();
  }
  for (const error of [{ ...compact, code: "insufficient_quota" }, { ...compact, code: "quota" },
    JSON.stringify({ ...compact, codex_error_info: "unauthorized" }),
    { ...compact, codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } },
    { message: "Session turn limit exceeded. Quota exhausted" }, "HTTP 429", "Network error", "ordinary failure"]) {
    await f.stop(error); await tick();
  }
  assert.deepEqual(await f.messages(), []);
  await f.stop(compact); await tick(); assert.equal((await f.messages()).length, 1);
});

test("no self/broadcast, historical, foreign, in-flight or stopped-process notices", async t => {
  const f = await fixture(t);
  await f.stop(compact);
  for (const createdByAgentId of [null, f.record.agentId, "bad recipient"]) {
    await f.patch({ createdByAgentId }); await f.monitor().tick();
  }
  await f.patch({ launchRequestedAt: new Date(Date.now() + 60000).toISOString() }); await f.monitor().tick();
  await f.patch({}); await f.monitor({ isAlive: () => false }).tick();
  const { tick } = f.monitor();
  const active = randomUUID();
  await f.append(f.event("task_started", active), f.event("task_complete", randomUUID(), { error: compact }));
  await tick();
  await f.append(f.event("task_complete", active), f.event("task_complete", randomUUID(), { thread_id: randomUUID(), error: compact }));
  await tick(); assert.deepEqual(await f.messages(), []);
});

test("a racing write is rechecked before alerting and never describes a superseded turn", async t => {
  const f = await fixture(t);
  const time = Date.parse(f.record.lastHeartbeatAt);
  let now = time - 1, changed = false;
  await f.stop(compact);
  const { tick } = f.monitor({ now: () => now, isAlive: async () => {
    if (!changed) { changed = true; await f.append(f.event("task_started", randomUUID())); }
    return true;
  } });
  await tick(); assert.equal(changed, false);
  now = time;
  await tick(); assert.equal(changed, true);
  await tick(); assert.deepEqual(await f.messages(), []);
  await f.stop(compact); await tick(); assert.equal((await f.messages()).length, 1);
});

test("the active recovery guard waits for the user instead of queuing a matching custom retry", async t => {
  const f = await fixture(t, { recover: true, recoverySettings: { intervalSeconds: 1, maxMinutes: 0 } });
  const id = randomUUID();
  await f.stop(compact, id);
  let sends = 0;
  const { tick } = f.monitor({ pollMs: 0, recoveryChannel: () => null,
    readCodexTurn: async () => ({ id, status: "failed", completedAt: Date.parse(f.record.lastHeartbeatAt),
      failure: classifyCodexFailure("other", compact.message, [compact.message]) }),
    queueCodexMessage: async () => { sends++; } });
  await tick(); await tick();
  assert.equal((await f.messages()).length, 1);
  const { codexRecovery } = await f.read();
  assert.equal(codexRecovery.state, "waiting_for_user"); assert.equal(codexRecovery.code, "codex_failure_requires_user");
  assert.equal(codexRecovery.attempts, 0); assert.equal(sends, 0);
});

test("model-prefixed turn and call limits wake the controller once and JSON wrapping still alerts", async t => {
  const f = await fixture(t), { tick } = f.monitor();
  const real = "GPT 当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。";
  const calls = "Gemini 当前会话累计调用已达 140 次上限，请新开会话继续。";
  const native = message => JSON.stringify({ error: { code: "invalid_request_error", message } }) + "\n";
  for (const error of [real, { message: native(real), codex_error_info: "other" }, calls,
    { message: native(calls), codex_error_info: "other" }, "GPT This session has reached its limit of 100 turns.",
    { message: native("GPT 本站不支持上下文压缩"), codex_error_info: "other" }]) {
    await f.stop(error); await tick(); await tick();
  }
  const messages = await f.messages();
  assert.equal(messages.length, 6);
  assert.deepEqual(messages.map(m => m.body.match(/^Codex stopped: ([a-z_]+)\./)?.[1]),
    ["turn_limit", "turn_limit", "turn_limit", "turn_limit", "turn_limit", "compaction_unsupported"]);
  for (const message of messages) {
    assert.equal(message.toAgentId, "launcher"); assert.equal(message.kind, "status");
    assert.doesNotMatch(message.body, /PRIVATE|GPT|Gemini|本站|invalid_request_error/);
  }
  // A bare model-prefixed limit with an HTTP 429 or policy rejection stays silent.
  for (const error of [{ status: 429, error: { message: real } }, { message: native(real), http_status: 429 },
    { status: 403, error: { message: real } }, { error: { message: calls, type: "content_filter" } },
    { message: native(calls), codex_error_info: { cyberPolicy: {} } }]) {
    await f.stop(error); await tick(); await tick();
  }
  assert.equal((await f.messages()).length, 6);
});

test("a relay limit outranks a custom retry phrase but does not change transient handling", () => {
  for (const message of [compact.message, "Session turn limit exceeded.", "GPT 当前会话已达 100 轮上限",
    "Gemini 当前会话累计调用已达 140 次上限，请新开会话继续。"])
    assert.equal(classifyCodexFailure("other", message, [message]).recovery, "rejected");
  assert.equal(classifyCodexFailure("rateLimitExceeded", "Session turn limit exceeded. HTTP 429").recovery, "transient");
  assert.equal(classifyCodexFailure("rateLimitExceeded", "GPT 当前会话已达 100 轮上限. HTTP 429").recovery, "transient");
});
