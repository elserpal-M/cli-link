import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import fs, { mkdtemp, mkdir, readFile, writeFile, rm, utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import { continueTerminalTurn, readTerminalContinuation } from "../src/terminals.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "manual-continuation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const time = Date.UTC(2026, 11, 7, 0, 0, 10), project = "fixture", id = randomUUID(), runId = randomUUID(), sessionId = randomUUID();
  const folder = path.join(root, ".runtime", "terminals", project), home = path.join(root, "home");
  await mkdir(folder, { recursive: true }); await mkdir(home);
  const file = path.join(folder, id + ".json"), at = new Date(time).toISOString();
  const record = { schemaVersion: 1, project, id, runId, revision: 8, agentType: "codex", agentId: "original-agent", cwd: root,
    status: "running", nativeSessionId: sessionId, homeDirectory: home, runnerPid: 300001, cliPid: 300002,
    lastHeartbeatAt: at, history: [], requests: [], recover: false, autoReceive: true, selectedChannelId: "original-channel",
    recoverySettings: { settingsSource: "custom", intervalSeconds: 180, maxMinutes: 30, resumeGoal: false,
      errorRules: { builtin: [], custom: [] } },
    codexRecovery: { runId, sessionId, attempts: 2, startedAt: new Date(time - 1900000).toISOString(),
      state: "waiting_for_user", code: "codex_failure_requires_user" } };
  await writeFile(file, JSON.stringify(record));
  const task = { project, id: "original-task", status: "in_progress", assignedAgentId: record.agentId, attempts: 1, maxAttempts: 1,
    execution: { agentId: record.agentId, attempt: 1 }, run: { terminalId: id, runId }, checkpoint: { sequence: 4, summary: "Existing work retained" } };
  const f = { root, file, record, task, time, calls: [], sent: [], turnReads: 0, hook: null, queue: [], received: null, beforeNative: null,
    turn: { id: randomUUID(), status: "failed", startedAt: time - 10000, completedAt: time - 1250, failure: { error: "other", recovery: "unknown" } },
    read: async () => JSON.parse(await readFile(file, "utf8")),
    patch: async change => writeFile(file, JSON.stringify({ ...await f.read(), ...change })) };
  f.hook = { source: "codex_hook", runId, sessionId, phase: "working", event: "PostToolUse", updatedAt: new Date(f.turn.completedAt - 50).toISOString() };
  f.input = { project, terminalId: id, requestId: "one-review", expectedRevision: 8, expectedRunId: runId,
    expectedSessionId: sessionId, expectedTurnId: f.turn.id, taskId: task.id, expectedAttempt: 1,
    reviewedExistingWork: true, message: "PRIVATE_CONTENT: inspected the existing output; continue only unfinished work." };
  f.deps = { now: () => time, isAlive: () => true, listTasks: async () => [task], readActivity: async () => structuredClone(f.hook),
    readCodexTurn: async () => { f.turnReads++; return structuredClone(f.turn); }, queueLegacyMessage: () => assert.fail("explicit control needs a native client receipt"),
    withMetadataClient: async (_record, work) => work(async (method, params) => {
      f.calls.push(method); await f.beforeNative?.(method);
      if (f.override) { const custom = await f.override(method, params); if (custom !== undefined) return custom; }
      if (method === "thread/read") return { thread: { id: sessionId, source: "cli", cwd: root } };
      if (method === "thread/queue/list") return { data: f.queue };
      if (method === "thread/turns/list") return { data: f.received ? [{ id: f.received.turnId, itemsView: "summary", items: [
        { type: "userMessage", id: f.received.itemId, clientId: f.received.clientUserMessageId, content: "PRIVATE_REPLY" } ] }] : [{
        ...f.turn, completedAt: Math.floor(f.turn.completedAt / 1000), startedAt: Math.floor(f.turn.startedAt / 1000),
        error: { codexErrorInfo: "other", message: "Unclassified synthetic failure" }, itemsView: "summary", items: [],
      }] };
      if (method === "thread/queue/add") {
        const saved = await f.read(); assert.equal(saved.codexRecovery.lastAttempt.state, "unconfirmed");
        assert.equal(saved.codexRecovery.lastAttempt.source, "manual");
        assert.ok(saved.requests.some(request => request.continuation?.clientUserMessageId === params.clientUserMessageId));
        f.sent.push(params); const queued = { id: randomUUID(), clientUserMessageId: params.clientUserMessageId }; f.queue.push(queued);
        return { queuedSubmission: queued };
      }
      assert.fail(method);
    }) };
  return f;
}

test("explicit continuation is one durable send, keeps the original work and reads its native receipt", async t => {
  const f = await fixture(t), beforeTask = structuredClone(f.task), before = await f.read();
  const rename = fs.rename, events = [], lock = path.join(path.dirname(f.file), `${f.record.id}.recovery.lock`);
  let blockRelease = process.platform === "win32";
  fs.rename = async (source, target) => {
    if (source === lock && blockRelease) {
      blockRelease = false;
      throw Object.assign(new Error("Lock directory in use"), { code: "EPERM", syscall: "rename" });
    }
    await rename(source, target);
    if (source === lock) events.push("unlock");
    if (target === f.file) events.push("saved");
  };
  syncBuiltinESMExports();
  t.after(() => { fs.rename = rename; syncBuiltinESMExports(); });
  const results = await Promise.all([continueTerminalTurn(f.root, f.input, f.deps), continueTerminalTurn(f.root, f.input, f.deps)]);
  assert.deepEqual(events, ["saved", "saved", "unlock", "unlock"]);
  assert.equal(results.filter(result => result.duplicate).length, 1);
  const [one, other] = results;
  assert.equal(one.continuation.state, "queued"); assert.equal(one.continuation.source, "manual");
  assert.deepEqual(other.continuation, one.continuation);
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].input[0].text, f.input.message);
  const saved = await f.read();
  for (const key of ["runId", "nativeSessionId", "runnerPid", "cliPid", "revision", "selectedChannelId", "recover", "recoverySettings", "history"])
    assert.deepEqual(saved[key], before[key], key);
  assert.equal(saved.codexRecovery.attempts, before.codexRecovery.attempts);
  assert.equal(saved.codexRecovery.startedAt, before.codexRecovery.startedAt); assert.deepEqual(f.task, beforeTask);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_CONTENT|Unclassified synthetic/);
  const pending = await readTerminalContinuation(f.root, f.input, f.deps); assert.equal(pending.continuation.state, "pending");
  const writes = events.length;
  assert.deepEqual(await readTerminalContinuation(f.root, f.input, f.deps), pending);
  assert.equal(events.length, writes);
  f.received = { clientUserMessageId: one.continuation.clientUserMessageId, turnId: randomUUID(), itemId: randomUUID() }; f.queue = [];
  const received = await readTerminalContinuation(f.root, f.input, f.deps); assert.equal(received.continuation.state, "received");
  assert.equal(received.continuation.receivedTurnId, f.received.turnId); assert.doesNotMatch(JSON.stringify(received), /PRIVATE/);
  const calls = f.calls.length; await readTerminalContinuation(f.root, f.input, f.deps); assert.equal(f.calls.length, calls);
  assert.equal((await continueTerminalTurn(f.root, f.input, f.deps)).continuation.state, "received"); assert.equal(f.sent.length, 1);
  await assert.rejects(continueTerminalTurn(f.root, { ...f.input, message: "changed" }, f.deps), { code: "request_conflict" });
});

test("a concurrent native receipt survives a late queue response", async t => {
  for (const state of ["pending", "received"]) await t.test(state, async testContext => {
    const fixtureData = await fixture(testContext);
    const { root, input, deps } = fixtureData;
    let observed;
    fixtureData.override = async (method, params) => {
      if (method !== "thread/queue/add") return;
      const queued = { id: randomUUID(), clientUserMessageId: params.clientUserMessageId };
      if (state === "pending") fixtureData.queue.push(queued);
      else fixtureData.received = { ...queued, turnId: randomUUID(), itemId: randomUUID() };
      observed = await readTerminalContinuation(root, input, deps);
      if (state === "pending") throw new Error("Lost response");
      return { queuedSubmission: queued };
    };
    const result = await continueTerminalTurn(root, input, deps);
    assert.equal(result.continuation.state, state);
    assert.deepEqual(result.continuation, observed.continuation);
    assert.deepEqual((await continueTerminalTurn(root, input, deps)).continuation, observed.continuation);
    const saved = await fixtureData.read();
    assert.equal(saved.codexRecovery.lastAttempt.state, "queued");
    assert.equal(saved.codexRecovery.lastAttempt.receivedTurnId, fixtureData.received?.turnId);
    assert.equal(fixtureData.calls.filter(method => method === "thread/queue/add").length, 1);
  });
});

test("changed ownership, stopped activity and unresolved sends remain blocked without writing", async t => {
  const cases = ["revision", "run", "session", "claim", "attempt", "completed-task", "completed", "inProgress", "interrupted", "blocked", "rejected", "new_session",
    "missing-hook", "new-activity", "permission", "interrupt", "process", "compaction", "session-recovery", "unknown-send", "queued-send", "inbox-send", "no-review", "unsupported-client"];
  for (const scenario of cases) await t.test(scenario, async t => {
    const f = await fixture(t);
    if (scenario === "revision") f.input.expectedRevision++;
    if (scenario === "run") f.input.expectedRunId = randomUUID();
    if (scenario === "session") f.input.expectedSessionId = randomUUID();
    if (scenario === "claim") f.task.assignedAgentId = "other";
    if (scenario === "attempt") f.input.expectedAttempt++;
    if (scenario === "completed-task") f.task.status = "completed";
    if (["completed", "inProgress", "interrupted"].includes(scenario)) f.turn.status = scenario;
    if (["blocked", "rejected", "new_session"].includes(scenario)) f.turn.failure.recovery = scenario;
    if (scenario === "missing-hook") f.hook = null;
    if (scenario === "new-activity") f.hook.updatedAt = new Date(f.time).toISOString();
    if (scenario === "permission") f.hook.phase = "needs_input";
    if (scenario === "interrupt") f.hook.event = "Interrupt";
    if (scenario === "process") f.deps.isAlive = () => false;
    if (scenario === "compaction") await f.patch({ compactionChange: { runId: f.record.runId, state: "starting" } });
    if (scenario === "session-recovery") await f.patch({ sessionRecovery: { state: "ready" } });
    if (["unknown-send", "queued-send"].includes(scenario)) await f.patch({ codexRecovery: { ...f.record.codexRecovery,
      lastAttempt: { state: scenario === "unknown-send" ? "unconfirmed" : "queued", turnId: f.turn.id, clientUserMessageId: randomUUID() } } });
    if (scenario === "inbox-send") await f.patch({ codexInbox: { receipts: { earlier: { state: "unconfirmed" } } } });
    if (scenario === "no-review") f.input.reviewedExistingWork = false;
    if (scenario === "unsupported-client") await f.patch({ agentType: "claude" });
    const before = await readFile(f.file);
    const code = scenario === "revision" ? "revision_conflict" : scenario === "no-review" ? "invalid_request"
      : scenario === "unsupported-client" ? "unsupported_terminal_type"
      : ["unknown-send", "queued-send", "inbox-send"].includes(scenario) ? "codex_continuation_pending" : "codex_continuation_changed";
    await assert.rejects(continueTerminalTurn(f.root, f.input, f.deps), { code });
    assert.deepEqual(await readFile(f.file), before); assert.equal(f.sent.length, 0);
    if (["revision", "run", "session", "process", "compaction", "session-recovery", "no-review", "unsupported-client"].includes(scenario))
      assert.equal(f.turnReads, 0, "reject stale or unsupported control before native metadata reads");
  });
});

test("native preflight changes refuse the send and restore the prior guard state", async t => {
  for (const scenario of ["unsupported", "queue-pending", "new-turn", "late-hook", "late-channel", "late-task", "late-policy"]) await t.test(scenario, async t => {
    const f = await fixture(t), before = await f.read();
    f.override = async method => {
      if (scenario === "unsupported" && method === "thread/queue/list") throw Object.assign(new Error("PRIVATE"), { rpcCode: -32601 });
      if (scenario === "queue-pending" && method === "thread/queue/list") return { data: [{ id: randomUUID() }] };
      if (method !== "thread/turns/list") return;
      if (scenario === "new-turn") f.turn.id = randomUUID();
      if (scenario === "late-hook") f.hook.updatedAt = new Date(f.time).toISOString();
      if (scenario === "late-channel") await f.patch({ selectedChannelId: "other-channel", revision: 9 });
      if (scenario === "late-task") f.task.status = "completed";
      if (scenario === "late-policy") return { data: [{ id: f.turn.id, status: "failed", completedAt: f.turn.completedAt / 1000,
        error: { codexErrorInfo: "cyberPolicy", message: "PRIVATE" } }] };
    };
    const result = await continueTerminalTurn(f.root, f.input, f.deps);
    assert.equal(result.continuation.state, "not_sent"); assert.equal(f.sent.length, 0);
    assert.deepEqual((await f.read()).codexRecovery, before.codexRecovery);
    const duplicate = await continueTerminalTurn(f.root, f.input, f.deps); assert.equal(duplicate.duplicate, true); assert.equal(f.sent.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  });
});

test("a lost native result remains uncertain until exact receipt reconciliation, never repeated", async t => {
  const f = await fixture(t);
  f.override = async (method, params) => {
    if (method !== "thread/queue/add") return;
    f.sent.push(params); throw new Error("PRIVATE lost response");
  };
  const first = await continueTerminalTurn(f.root, f.input, f.deps); assert.equal(first.continuation.state, "unconfirmed");
  assert.equal((await continueTerminalTurn(f.root, f.input, f.deps)).continuation.state, "unconfirmed");
  await assert.rejects(continueTerminalTurn(f.root, { ...f.input, requestId: "different-request" }, f.deps), { code: "codex_continuation_pending" });
  assert.equal((await readTerminalContinuation(f.root, f.input, f.deps)).continuation.state, "unconfirmed");
  f.received = { clientUserMessageId: first.continuation.clientUserMessageId, turnId: randomUUID(), itemId: randomUUID() };
  assert.equal((await readTerminalContinuation(f.root, f.input, f.deps)).continuation.state, "received"); assert.equal(f.sent.length, 1);
});

test("historical receipts remain readable after a run change without querying the replacement session", async t => {
  const f = await fixture(t); await continueTerminalTurn(f.root, f.input, f.deps);
  await f.patch({ runId: randomUUID(), nativeSessionId: randomUUID() }); const calls = f.calls.length;
  const previous = await readTerminalContinuation(f.root, f.input, f.deps);
  assert.equal(previous.continuation.runId, f.record.runId); assert.equal(f.calls.length, calls); assert.equal(f.sent.length, 1);
});

test("an activity lock timeout records a final unsent receipt without touching the guard or native queue", async t => {
  for (const legacy of [false, true]) await t.test(legacy ? "abandoned legacy reservation" : "live lock", async t => {
    const f = await fixture(t), lock = path.join(f.record.homeDirectory, ".bridge-activity.lock");
    let release;
    if (legacy) {
      const marker = path.join(lock, ".recovery"), stale = new Date(f.time - 120000);
      await mkdir(marker, { recursive: true });
      await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2147483647, token: randomUUID(), createdAt: stale.toISOString() }));
      await utimes(marker, stale, stale);
    } else release = await acquireDirectoryLock(lock);
    const code = legacy ? "activity_lock_recovery_pending" : "activity_lock_busy";
    const before = await f.read(), oldTask = structuredClone(f.task);
    try {
      const result = await continueTerminalTurn(f.root, f.input, f.deps);
      assert.equal(result.duplicate, false);
      const receipt = result.continuation;
      assert.equal(receipt.state, "not_sent"); assert.equal(receipt.code, code);
      assert.equal(receipt.attempt, 1); assert.equal(receipt.taskId, f.task.id);
      assert.equal(receipt.turnId, f.turn.id); assert.equal(receipt.sessionId, f.record.nativeSessionId);
      assert.equal(Object.hasOwn(receipt, "clientUserMessageId"), false);
      assert.deepEqual((await readTerminalContinuation(f.root, f.input, f.deps)).continuation, receipt);
    } finally { await release?.(); }
    const replay = await continueTerminalTurn(f.root, f.input, f.deps);
    assert.equal(replay.duplicate, true); assert.equal(replay.continuation.state, "not_sent");
    const saved = await f.read(); assert.equal(saved.requests.length, 1); assert.equal(saved.revision, before.revision);
    assert.deepEqual(saved.codexRecovery, before.codexRecovery); assert.deepEqual(saved.recoverySettings, before.recoverySettings);
    assert.deepEqual(f.task, oldTask); assert.deepEqual(f.calls, []); assert.equal(f.turnReads, 1);
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_CONTENT/);
    await assert.rejects(continueTerminalTurn(f.root, { ...f.input, message: "different" }, f.deps), { code: "request_conflict" });
    if (!legacy) {
      const fresh = await continueTerminalTurn(f.root, { ...f.input, requestId: "reviewed-again" }, f.deps);
      assert.equal(fresh.continuation.state, "queued"); assert.equal(f.sent.length, 1);
    }
  });
});

test("HTTP explicit continuation retains the panel's origin, token and read-only boundaries", async t => {
  const f = await fixture(t), noop = { list: async () => [], monitor: () => ({ close: async () => {} }) };
  const servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); } });
  const panel = async readOnly => {
    const server = createDashboard({ root: f.root, project: f.record.project, readOnly, terminalService: {
      continue: (root, input) => continueTerminalTurn(root, input, f.deps), continuation: (root, input) => readTerminalContinuation(root, input, f.deps), monitor: noop.monitor },
      desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
    servers.push(server); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    return { origin, token: (await (await fetch(origin + "/api/session")).json()).controlToken };
  };
  const p = await panel(false), ro = await panel(true), route = "/api/terminals/" + f.record.id + "/continue";
  const post = (host, headers = {}, body = f.input) => {
    const { terminalId: _pathId, ...payload } = body;
    return fetch(host.origin + route, { method: "POST", headers: {
      Origin: host.origin, "X-Bridge-Token": host.token ?? "", "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload) });
  };
  assert.equal((await post(p, { Origin: "https://untrusted.invalid" })).status, 403);
  assert.equal((await post(p, { "X-Bridge-Token": "wrong" })).status, 403);
  assert.equal((await post(ro)).status, 403);
  assert.equal((await post(p, {}, { ...f.input, reviewedExistingWork: false })).status, 400);
  const receiptUrl = p.origin + route + "?project=fixture&requestId=";
  const missing = await fetch(receiptUrl + "never-started");
  assert.equal(missing.status, 404); assert.equal((await missing.json()).deliveryState, "not_recorded");
  const activityLock = await acquireDirectoryLock(path.join(f.record.homeDirectory, ".bridge-activity.lock"));
  try {
    const blocked = await post(p, {}, { ...f.input, requestId: "blocked-by-lock" });
    assert.equal(blocked.status, 200);
    const receipt = (await blocked.json()).continuation;
    assert.equal(receipt.state, "not_sent"); assert.equal(receipt.code, "activity_lock_busy");
    const found = await fetch(receiptUrl + "blocked-by-lock");
    assert.equal(found.status, 200); assert.deepEqual((await found.json()).continuation, receipt);
  } finally { await activityLock(); }
  const arrived = Promise.withResolvers(), proceed = Promise.withResolvers();
  const readTurn = f.deps.readCodexTurn;
  f.deps.readCodexTurn = async (...args) => { arrived.resolve(); await proceed.promise; return readTurn(...args); };
  const sending = post(p);
  try {
    await arrived.promise;
    const checking = await fetch(receiptUrl + f.input.requestId);
    assert.equal(checking.status, 503); const response = await checking.json();
    assert.equal(response.errorCode, "codex_continuation_check_pending"); assert.equal(response.deliveryState, "unconfirmed");
    assert.equal(f.sent.length, 0);
  } finally { proceed.resolve(); }
  assert.equal((await sending).status, 202); assert.equal((await post(p)).status, 200); assert.equal(f.sent.length, 1);
  const read = await fetch(p.origin + route + "?project=fixture&requestId=one-review");
  assert.equal(read.status, 200); assert.equal((await read.json()).continuation.state, "pending"); assert.equal(f.sent.length, 1);
});
