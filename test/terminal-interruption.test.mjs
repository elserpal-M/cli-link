import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { interruptTerminalTurn, readTerminalInterruption, releaseTerminalInterruption, deliverCodexInbox, deliverCodexRecovery, openTerminal } from "../src/terminals.mjs";
import { codexControlArgs, controlledClientArgs, interruptCodexLiveTurn, inspectCodexLiveTurn, withCodexLiveControl, ownedCodexThreadSource } from "../src/codex-live-control.mjs";
import { readCodexRecoveryTurn } from "../src/codex-recovery.mjs";
import { queueCodexRecoveryMessage } from "../src/codex-recovery-delivery.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "native-interrupt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const time = Date.UTC(2026, 11, 7, 0, 0, 10), project = "fixture", id = randomUUID(), runId = randomUUID(), sessionId = randomUUID();
  const folder = path.join(root, ".runtime", "terminals", project), home = path.join(root, "home");
  await mkdir(folder, { recursive: true }); await mkdir(home);
  const file = path.join(folder, id + ".json");
  const record = { schemaVersion: 1, project, id, runId, revision: 8, agentType: "codex", agentId: "original-agent", cwd: root,
    status: "running", nativeSessionId: sessionId, homeDirectory: home, runnerPid: 300001, cliPid: 300002,
    lastHeartbeatAt: new Date(time).toISOString(), history: [], requests: [], recover: true, autoReceive: true,
    selectedChannelId: "original-channel", recoverySettings: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false },
    nativeControl: { state: "ready", id: randomUUID(), runId, pid: 300003 },
    codexRecovery: { runId, sessionId, state: "running", attempts: 2 } };
  await writeFile(file, JSON.stringify(record));
  const task = { project, id: "original-task", status: "in_progress", revision: 2, assignedAgentId: record.agentId, attempts: 1, maxAttempts: 1,
    execution: { agentId: record.agentId, attempt: 1 }, run: { terminalId: id, runId }, checkpoint: { sequence: 4, summary: "Existing work retained" } };
  const f = { root, file, record, task, time, sends: 0, turnReads: 0, beforeNative: null,
    turn: { source: "owned_live_server", id: randomUUID(), status: "inProgress", threadId: sessionId, threadStatus: "active", controlId: record.nativeControl.id },
    read: async () => JSON.parse(await readFile(file, "utf8")),
    patch: async values => writeFile(file, JSON.stringify({ ...await f.read(), ...values })) };
  f.input = { project, terminalId: id, requestId: "user-stop", expectedRevision: 8, expectedRunId: runId,
    expectedSessionId: sessionId, expectedTurnId: f.turn.id, taskId: task.id, expectedAttempt: 1, expectedTaskRevision: 2, authorizedByUser: true };
  f.deps = { now: () => time, isAlive: () => true, getTask: async () => structuredClone(f.task), listTasks: async () => [f.task],
    readActivity: async () => ({ source: "codex_hook", runId, sessionId, phase: "working", event: "PostToolUse", updatedAt: new Date(time).toISOString() }),
    inspectLiveTurn: async () => { f.turnReads++; return structuredClone(f.turn); },
    interruptLiveTurn: async (record, target, options) => {
      const saved = await f.read(); assert.equal(saved.manualStop.hold, true); assert.equal(saved.requests.at(-1).interruption.state, "unconfirmed");
      await f.beforeNative?.();
      if (!await options.beforeInterrupt()) return { state: "not_sent" };
      f.sends++;
      if (f.disconnect) throw Error("private transport failure");
      return { state: "confirmed", background: { state: "none" } };
    },
    readCodexTurn: () => assert.fail("never use a separate metadata server to interrupt"),
    queueCodexMessage: () => assert.fail("stop must not queue input") };
  return f;
}

test("one exact native interrupt is durable, idempotent and preserves the original work and preferences", async t => {
  const f = await fixture(t), original = structuredClone(f.record), task = structuredClone(f.task);
  const [a, b] = await Promise.all([interruptTerminalTurn(f.root, f.input, f.deps), interruptTerminalTurn(f.root, f.input, f.deps)]);
  assert.equal(a.interruption.state, "confirmed"); assert.equal(a.interruption.scope, "native_turn");
  assert.equal(b.interruption.state, "confirmed");
  assert.equal([a, b].filter(result => result.duplicate === true).length, 1, "either concurrent caller may acquire the lock first");
  assert.equal(f.sends, 1); assert.equal(a.automaticDeliveryHeld, true);
  const saved = await f.read();
  for (const key of Object.keys(original)) if (key !== "requests") assert.deepEqual(saved[key], original[key], key);
  assert.deepEqual(f.task, task);
  assert.deepEqual(await deliverCodexRecovery(f.root, f.input, f.deps), { state: "waiting_for_user", code: "manual_stop" });
  assert.equal((await deliverCodexInbox(f.root, f.input, f.deps)).state, "held");
  await assert.rejects(interruptTerminalTurn(f.root, { ...f.input, expectedTurnId: randomUUID() }, f.deps), { code: "request_conflict" });
});

test("cancellation retains a stoppable execution lease without altering task history", async t => {
  const f = await fixture(t); f.task.status = "cancelled";
  assert.equal((await interruptTerminalTurn(f.root, f.input, f.deps)).interruption.state, "confirmed");
  assert.equal(f.task.status, "cancelled"); assert.equal(f.task.attempts, 1);
});

test("stale identities, wrong turns, unsupported runners and absent authorization never send", async t => {
  for (const scenario of ["run", "session", "revision", "attempt", "taskRevision", "owner", "taskRun", "taskStatus", "turn", "turnStatus", "threadStatus", "source", "control", "legacy", "permission", "process", "compaction"]) {
    const f = await fixture(t);
    if (scenario === "run") f.input.expectedRunId = randomUUID();
    if (scenario === "session") f.input.expectedSessionId = randomUUID();
    if (scenario === "revision") f.input.expectedRevision--;
    if (scenario === "attempt") f.task.attempts++;
    if (scenario === "taskRevision") f.task.revision++;
    if (scenario === "owner") f.task.assignedAgentId = "other";
    if (scenario === "taskRun") f.task.run.runId = randomUUID();
    if (scenario === "taskStatus") f.task.status = "completed";
    if (scenario === "turn") f.turn.id = randomUUID();
    if (scenario === "turnStatus") f.turn.status = "interrupted";
    if (scenario === "threadStatus") f.turn.threadStatus = "notLoaded";
    if (scenario === "source") f.turn.source = "persisted_history";
    if (scenario === "control") f.turn.controlId = randomUUID();
    if (scenario === "legacy") await f.patch({ nativeControl: null });
    if (scenario === "permission") f.input.authorizedByUser = false;
    if (scenario === "process") f.deps.isAlive = () => false;
    if (scenario === "compaction") await f.patch({ compactionChange: { runId: f.record.runId, state: "stopping" } });
    await assert.rejects(interruptTerminalTurn(f.root, f.input, f.deps), undefined, scenario);
    assert.equal(f.sends, 0, scenario); assert.equal((await f.read()).manualStop, undefined, scenario);
  }
});

test("last-moment task or control changes refuse before native send", async t => {
  for (const field of ["task", "run", "control", "revision"]) {
    const f = await fixture(t);
    f.beforeNative = async () => {
      if (field === "task") f.task.revision++;
      if (field === "run") await f.patch({ runId: randomUUID() });
      if (field === "control") await f.patch({ nativeControl: { ...f.record.nativeControl, id: randomUUID() } });
      if (field === "revision") await f.patch({ revision: 9 });
    };
    assert.equal((await interruptTerminalTurn(f.root, f.input, f.deps)).interruption.state, "not_sent");
    assert.equal(f.sends, 0); assert.equal((await f.read()).manualStop.hold, false);
  }
});

test("unknown delivery remains held and readback never resends", async t => {
  const f = await fixture(t); f.disconnect = true;
  const first = await interruptTerminalTurn(f.root, f.input, f.deps);
  assert.equal(first.interruption.state, "unconfirmed");
  assert.equal((await interruptTerminalTurn(f.root, f.input, f.deps)).duplicate, true);
  await assert.rejects(interruptTerminalTurn(f.root, { ...f.input, requestId: "new-stop" }, f.deps), { code: "native_interrupt_pending" });
  assert.equal((await readTerminalInterruption(f.root, f.input, f.deps)).interruption.state, "unconfirmed");
  f.turn.status = "interrupted"; f.turn.threadStatus = "idle";
  const confirmed = await readTerminalInterruption(f.root, f.input, f.deps);
  assert.equal(confirmed.interruption.confirmation, "observed_interrupted"); assert.equal(confirmed.automaticDeliveryHeld, true);
  assert.equal(f.sends, 1); assert.doesNotMatch(JSON.stringify(confirmed), /private transport/);
});

test("a concurrent stop confirmation survives a lost native response", async testContext => {
  const window = await fixture(testContext);
  window.disconnect = true;
  window.beforeNative = async () => {
    window.turn.status = "interrupted";
    await readTerminalInterruption(window.root, window.input, window.deps);
  };
  const result = await interruptTerminalTurn(window.root, window.input, window.deps);
  assert.equal(result.interruption.state, "confirmed");
  assert.equal(result.interruption.confirmation, "observed_interrupted");
  assert.equal(result.automaticDeliveryHeld, true);
  const duplicate = await interruptTerminalTurn(window.root, window.input, window.deps);
  assert.deepEqual(duplicate.interruption, result.interruption);
  assert.equal(window.sends, 1);
});

test("hold release requires an exact confirmed receipt and is independent from guard settings", async t => {
  const f = await fixture(t); f.disconnect = true;
  await interruptTerminalTurn(f.root, f.input, f.deps);
  const release = { ...f.input, requestId: "release-stop", stopRequestId: f.input.requestId };
  await assert.rejects(releaseTerminalInterruption(f.root, release, f.deps), { code: "native_control_changed" });
  f.turn.status = "interrupted"; await readTerminalInterruption(f.root, f.input, f.deps);
  await assert.rejects(releaseTerminalInterruption(f.root, { ...release, authorizedByUser: false }, f.deps), { code: "invalid_request" });
  assert.equal((await releaseTerminalInterruption(f.root, release, f.deps)).state, "released");
  assert.equal((await releaseTerminalInterruption(f.root, release, f.deps)).duplicate, true);
  const saved = await f.read(); assert.equal(saved.manualStop.hold, false);
  assert.deepEqual(saved.recoverySettings, f.record.recoverySettings); assert.equal(f.sends, 1);
});

test("an old stop receipt cannot inspect or affect a replacement run", async t => {
  const f = await fixture(t); f.disconnect = true;
  await interruptTerminalTurn(f.root, f.input, f.deps); const reads = f.turnReads;
  await f.patch({ runId: randomUUID() });
  const old = await readTerminalInterruption(f.root, f.input, f.deps);
  assert.equal(old.interruption.runId, f.record.runId); assert.equal(old.automaticDeliveryHeld, false); assert.equal(f.turnReads, reads);
});

test("native RPC rejects the wrong active turn without loading a second session and separates background work", async () => {
  const id = randomUUID(), turnId = randomUUID(), record = { nativeSessionId: id }, calls = [];
  const deps = { withLiveControl: async (_record, work) => work(async (method, params) => {
    calls.push({ method, params });
    if (method === "turn/interrupt") { assert.deepEqual(params, { threadId: id, turnId }); return {}; }
    if (method === "thread/backgroundTerminals/list") return { data: [{ processId: "still-running" }], nextCursor: null };
    assert.fail(method);
  }) };
  const stopped = await interruptCodexLiveTurn(record, { sessionId: id, turnId }, deps);
  assert.equal(stopped.state, "confirmed"); assert.equal(stopped.background.state, "running");
  assert.equal(calls.some(row => /resume|start|clean/.test(row.method)), false);
  const rejection = await interruptCodexLiveTurn(record, { sessionId: id, turnId }, { withLiveControl: async (_record, work) => work(async () => { throw Object.assign(Error(), { code: "native_control_rejected", rpcCode: -32600 }); }) });
  assert.equal(rejection.state, "not_sent");
  const timeout = await interruptCodexLiveTurn(record, { sessionId: id, turnId }, { withLiveControl: async (_record, work) => work(async () => { throw Error("timeout"); }) });
  assert.equal(timeout.state, "unconfirmed");
});

test("live inspection refuses a metadata-only server or changed descriptor", async t => {
  const f = await fixture(t);
  await assert.rejects(inspectCodexLiveTurn(f.record, { withLiveControl: async (_record, work) => work(async () => ({ thread: { id: f.record.nativeSessionId, status: { type: "notLoaded" } } })) }), { code: "native_control_changed" });
  await writeFile(path.join(f.record.homeDirectory, ".bridge-native-control.json"), JSON.stringify({ id: randomUUID() }));
  await assert.rejects(withCodexLiveControl(f.record, () => assert.fail("must not connect")), { code: "native_control_changed" });
  await assert.rejects(withCodexLiveControl({ ...f.record, nativeControl: undefined }, () => assert.fail("no metadata fallback")), { code: "native_control_unsupported" });
});

test("controlled launch forwards config once and never dispatches a second prompt", async t => {
  const args = ["resume", randomUUID(), "--cd", "D:/work", "-c", "mcp_servers.cli_link.required=true", "--model", "same-model", "--sandbox", "read-only", "--ask-for-approval", "on-request", "-c", "model_reasoning_effort=\"high\"", "EXACT_TASK_PROMPT"];
  const { server, client } = codexControlArgs(args);
  assert.deepEqual(server, ["-c", "mcp_servers.cli_link.required=true", "-c", "model=\"same-model\"", "-c", "sandbox_mode=\"read-only\"", "-c", "approval_policy=\"on-request\"", "-c", "model_reasoning_effort=\"high\""]);
  assert.deepEqual(client, [...args.slice(0, 8), ...args.slice(12)]);
  assert.deepEqual(codexControlArgs(args.slice(2)), { server, client: args.slice(2), permissions: {} });
  assert.throws(() => codexControlArgs(["--unknown-option"]), { code: "native_control_launch_unsupported" });
  const f = await fixture(t);
  await assert.rejects(openTerminal(f.root, { project: "fixture", terminalId: f.record.id, expectedRevision: 8, requestId: "enable-control", nativeControl: true }, f.deps), { code: "native_control_requires_stopped" });
});

test("controlled resume sends each permission only to the server and leaves option values intact", () => {
  const resume = ["resume", randomUUID(), "--model", "--sandbox", "-c", "--ask-for-approval"];
  for (const [flag, value, key] of [["--sandbox", "workspace-write", "sandbox_mode"], ["--ask-for-approval", "never", "approval_policy"]]) {
    const args = [...resume, flag, value, "Resume task"];
    const { server, client } = codexControlArgs(args);
    assert.deepEqual(client, [...resume, "Resume task"]);
    assert.deepEqual(server, ["-c", 'model="--sandbox"', "-c", "--ask-for-approval", "-c", key + "=" + JSON.stringify(value)]);
    assert.deepEqual(args, [...resume, flag, value, "Resume task"]);
  }
});

test("controlled resume verifies the owned thread and applies its permissions before forwarding the task", async () => {
  const threadId = randomUUID(), cwd = path.resolve("work");
  const record = { nativeSessionId: threadId, controlledNativeSessionIds: [threadId], cwd };
  const thread = { id: threadId, cwd, source: "vscode", status: { type: "notLoaded" } };
  const args = ["resume", threadId, "--cd", cwd, "--sandbox", "read-only", "--ask-for-approval", "never", "Resume once"];
  const parsed = codexControlArgs(args);
  const calls = [];
  const connection = { userAgent: "cli-link-control/0.177.1 (Windows)", request: async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/read") return { thread };
    return { thread: { ...thread, status: { type: "idle" } }, cwd, sandbox: { type: "readOnly" }, approvalPolicy: "never" };
  } };
  for (const userAgent of ["cli-link-control/0.153.4 (Windows)", undefined]) {
    assert.deepEqual(await controlledClientArgs(record, args, parsed, { ...connection, userAgent }), args);
  }
  const fresh = args.slice(2);
  assert.deepEqual(await controlledClientArgs(record, fresh, codexControlArgs(fresh), connection), fresh);
  assert.deepEqual(calls, []);
  assert.deepEqual(await controlledClientArgs(record, args, parsed, connection), ["resume", threadId, "--cd", cwd, "Resume once"]);
  assert.deepEqual(calls, [
    { method: "thread/read", params: { threadId, includeTurns: false } },
    { method: "thread/resume", params: { threadId, excludeTurns: true, cwd, sandbox: "read-only", approvalPolicy: "never" } },
  ]);
});

test("controlled resume rejects a changed target or permission without handing the prompt to the TUI", async () => {
  const threadId = randomUUID(), cwd = path.resolve("work");
  const record = { nativeSessionId: threadId, cwd };
  const thread = { id: threadId, cwd, source: "cli", status: { type: "idle" } };
  const args = ["resume", threadId, "--sandbox", "read-only", "--ask-for-approval", "on-request"];
  const parsed = codexControlArgs(args);
  const attempt = async (before, after, count) => {
    const calls = [];
    const connection = { userAgent: "cli-link-control/0.177.1", request: async method => {
      calls.push(method);
      if (method === "thread/read") return { thread: { ...thread, ...before } };
      return { thread, cwd, sandbox: { type: "readOnly" }, approvalPolicy: "on-request", ...after };
    } };
    await assert.rejects(controlledClientArgs(record, args, parsed, connection), { code: "native_control_changed" });
    assert.equal(calls.length, count);
  };
  for (const before of [{ id: randomUUID() }, { source: "vscode" }, { cwd: path.resolve("other") }, { archived: true }, { status: { type: "active" } }])
    await attempt(before, {}, 1);
  for (const after of [{ thread: { ...thread, id: randomUUID() } }, { cwd: path.resolve("other") }, { sandbox: { type: "workspaceWrite" } }, { approvalPolicy: "never" }])
    await attempt({}, after, 2);
});

test("only owned live or previously controlled session provenance permits the app-server source", async t => {
  const f = await fixture(t), id = f.record.nativeSessionId, thread = { id, source: "vscode", cwd: f.record.cwd };
  assert.equal(Boolean(ownedCodexThreadSource(f.record, thread)), false);
  f.record.nativeControlEnabled = true;
  assert.equal(ownedCodexThreadSource(f.record, thread), true);
  assert.equal(Boolean(ownedCodexThreadSource(f.record, { ...thread, id: randomUUID() })), false);
  assert.equal(Boolean(ownedCodexThreadSource({ ...f.record, nativeControl: { ...f.record.nativeControl, runId: randomUUID() } }, thread)), false);
  const clientId = randomUUID(), queueId = randomUUID();
  const deps = { resolveExecutable: () => assert.fail("controlled windows reuse their live server"),
    withLiveControl: async (_record, work) => work(async method => {
      if (method === "thread/read") return { thread };
      if (method === "thread/turns/list") return { data: [{ id: f.turn.id, status: "failed", itemsView: "notLoaded", items: [], startedAt: 1, completedAt: 2 }] };
      if (method === "thread/queue/list") return { data: [] };
      if (method === "thread/queue/add") return { queuedSubmission: { id: queueId, clientUserMessageId: clientId } };
      assert.fail(method);
    }) };
  const turn = await readCodexRecoveryTurn(f.record, deps); assert.equal(turn.source, "owned_live_server");
  f.record.codexRecovery.lastAttempt = { turnId: f.turn.id, clientUserMessageId: clientId };
  assert.equal((await queueCodexRecoveryMessage(f.record, "synthetic", deps)).state, "queued");
  const retired = { ...f.record, nativeControlEnabled: false, controlledNativeSessionIds: [id] };
  assert.equal(ownedCodexThreadSource(retired, thread), true);
  assert.equal(Boolean(ownedCodexThreadSource(retired, { ...thread, id: randomUUID() })), false);
});

test("HTTP interruption keeps origin/token/read-only control boundaries and serves exact receipts", async t => {
  const f = await fixture(t), noop = { list: async () => [], monitor: () => ({ close: async () => {} }) }, servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); } });
  const panel = async readOnly => {
    const server = createDashboard({ root: f.root, project: "fixture", readOnly, terminalService: { monitor: noop.monitor,
      interrupt: (root, input) => interruptTerminalTurn(root, input, f.deps), interruption: (root, input) => readTerminalInterruption(root, input, f.deps), releaseInterruption: (root, input) => releaseTerminalInterruption(root, input, f.deps) },
      desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
    servers.push(server); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    return { origin, token: (await (await fetch(origin + "/api/session")).json()).controlToken };
  };
  const p = await panel(false), ro = await panel(true), route = `/api/terminals/${f.record.id}/interrupt`;
  const post = (host, headers = {}, input = f.input) => {
    const { terminalId, ...body } = input;
    return fetch(host.origin + route, { method: "POST", headers: { Origin: host.origin, "X-Bridge-Token": host.token ?? "", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  };
  assert.equal((await post(p, { Origin: "https://untrusted.invalid" })).status, 403);
  assert.equal((await post(p, { "X-Bridge-Token": "wrong" })).status, 403); assert.equal((await post(ro)).status, 403);
  assert.equal((await post(p, {}, { ...f.input, authorizedByUser: false })).status, 400);
  assert.equal((await post(p)).status, 202); assert.equal((await post(p)).status, 200);
  const saved = await (await fetch(p.origin + route + "?project=fixture&requestId=user-stop")).json();
  assert.equal(saved.interruption.state, "confirmed"); assert.equal(f.sends, 1);
});
