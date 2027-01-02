import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";
import { quitNativeCodex } from "../src/native-window-exit.mjs";
import { closeTerminalWindow, readTerminalWindowExit } from "../src/terminals.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "window-exit-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "exit-test", id = randomUUID(), runId = randomUUID(), sessionId = randomUUID();
  const time = Date.now(), at = new Date(time).toISOString(), folder = path.join(root, ".runtime", "terminals", project);
  const file = path.join(folder, id + ".json"), read = async () => JSON.parse(await readFile(file, "utf8"));
  await mkdir(folder, { recursive: true });
  const record = { schemaVersion: 1, id, project, runId, nativeSessionId: sessionId, nativeTabIdentity: { schemaVersion: 1, runId },
    agentType: "codex", status: "running", runnerPid: 991, cliPid: 992, revision: 4, homeDirectory: root, cwd: root,
    lastHeartbeatAt: at, recover: true, autoReceive: true, launchRequestedAt: new Date(time - 15000).toISOString(), requests: [],
    history: [{ event: "runner_started", runId, runnerPid: 991, at }, { event: "cli_started", runId, cliPid: 992, at }] };
  await writeFile(file, JSON.stringify(record));
  const turn = { id: randomUUID(), status: "completed", completedAt: time - 1000 };
  const f = { root, read, record, turn, sends: 0, input: { project, terminalId: id, expectedRevision: 4,
    expectedRunId: runId, expectedSessionId: sessionId, requestId: "selected-exit" },
    patch: async fields => writeFile(file, JSON.stringify({ ...await read(), ...fields })) };
  f.deps = { platform: "win32", now: () => time, isAlive: () => true, powershellExecutable: "fixture-ps",
    readCodexTurn: async (_, options, beforeRead) => {
      assert.equal(options.requireEmptyQueue, true);
      if (beforeRead && !await beforeRead()) return null;
      return f.queueBusy ? null : f.turn;
    },
    readActivity: async () => f.activity,
    quitNativeCodex: async (command, { beforeQuit, afterInput, afterCliExit }) => {
      assert.ok(command.args.includes("-QuitCodex"));
      assert.equal(command.args[command.args.indexOf("-StartingTitle") + 1], "CLI Link run " + runId);
      assert.equal(command.args[command.args.indexOf("-CliProcessId") + 1], "992");
      assert.equal((await read()).requests.at(-1).windowExit.delivery, "unconfirmed");
      await f.beforeNative?.();
      if (!await beforeQuit()) return { delivery: "not_sent", tab: "unknown" };
      f.sends++;
      await afterInput();
      if (f.disconnect) throw new Error("helper was lost");
      await afterCliExit();
      const current = await read();
      await f.patch({ status: "exited", history: [...current.history, { event: "cli_exited", runId, nativeSessionId: sessionId,
        exitCode: f.exitCode ?? 0, signal: f.signal ?? null, at }] });
      return { delivery: "sent", tab: f.tab ?? "closed" };
    } };
  return f;
}

async function stoppedFixture(t, type = "task_complete") {
  const f = await fixture(t);
  const { root, record, turn } = f;
  const homeDirectory = path.join(root, "homes", "terminals", record.id);
  await f.patch({ homeDirectory, installationRoot: root });
  const rollout = path.join(homeDirectory, "sessions", "rollout-test.jsonl");
  await mkdir(path.dirname(rollout), { recursive: true });
  const timestamp = new Date(turn.completedAt).toISOString();
  f.event = (type, turn_id, extra) => appendFile(rollout, JSON.stringify({ type: "event_msg", timestamp,
    payload: { type, turn_id, ...extra } }) + "\n");
  await writeFile(rollout, JSON.stringify({ type: "session_meta", payload: { id: record.nativeSessionId, source: "cli", cwd: root } }) + "\n");
  await f.event("task_started", turn.id);
  await f.event(type, turn.id, type === "turn_aborted" ? { reason: "interrupted" }
    : { last_agent_message: null, error: { message: "本站不支持上下文压缩" } });
  // Persisted thread metadata alone cannot distinguish a live unfinished
  // turn from an error exit that didn't produce a Stop/PostCompact hook.
  f.activity = { phase: "working", event: "PreCompact", updatedAt: new Date(turn.completedAt - 10).toISOString(),
    compaction: { state: "started", updatedAt: new Date(turn.completedAt - 10).toISOString() } };
  Object.assign(turn, { status: "interrupted", startedAt: turn.completedAt - 500, completedAt: null });
  return f;
}

test("failed and aborted rollouts settle missing native completion times, including stale PreCompact", async t => {
  for (const type of ["task_complete", "turn_aborted"]) {
    const f = await stoppedFixture(t, type);
    if (type === "turn_aborted") f.activity = { event: "Interrupt", phase: "idle" };
    const result = await closeTerminalWindow(f.root, f.input, f.deps);
    assert.equal(result.windowExit.delivery, "sent"); assert.equal(f.sends, 1);
    const receipt = await readTerminalWindowExit(f.root, f.input);
    assert.equal(receipt.windowExit.turnId, f.turn.id); assert.equal(receipt.windowExit.cli, "exited_normally");
  }
});

test("a dated error cannot override a live turn, queue, newer hook, mismatched end or newer rollout work", async t => {
  const f = await stoppedFixture(t);
  const close = () => closeTerminalWindow(f.root, f.input, f.deps);
  const busy = () => assert.rejects(close(), { code: "window_exit_busy" });
  f.turn.threadStatus = "active"; await busy(); delete f.turn.threadStatus;
  f.turn.status = "inProgress"; await busy(); f.turn.status = "failed";
  f.queueBusy = true; await busy(); f.queueBusy = false;
  f.activity = { phase: "working", updatedAt: new Date().toISOString() }; await busy();
  f.activity = { phase: "idle", compaction: { state: "started", updatedAt: new Date().toISOString() } }; await busy();
  f.activity = { phase: "idle" };
  const original = f.turn.id;
  f.turn.id = randomUUID(); await busy(); f.turn.id = original;
  f.turn.completedAt = f.deps.now() - 1000;
  await f.event("task_started", randomUUID());
  await f.event("task_complete", f.turn.id, { error: "old turn" }); await busy();
  assert.equal(f.sends, 0); assert.deepEqual((await f.read()).requests, []);
});

test("an empty native turn list can use the owned end only after an idle thread and empty queue", async t => {
  const f = await stoppedFixture(t);
  delete f.deps.readCodexTurn;
  let status = "active", queue = [], reads = 0;
  f.deps.resolveExecutable = async () => ({ path: "fixture-only" });
  f.deps.spawnHistory = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.stdin.once("finish", () => child.emit("close", 0));
    child.stdin.on("data", line => {
      const { id, method } = JSON.parse(line.toString());
      if (!id) return;
      const result = method === "initialize" ? {} : method === "thread/read" ? { thread: { id: f.record.nativeSessionId,
        source: "cli", cwd: f.root, status: { type: status } } } : { data: method === "thread/queue/list" ? queue : [] };
      if (method === "thread/turns/list") reads++;
      child.stdout.write(JSON.stringify({ id, result }) + "\n");
    });
    return child;
  };
  const close = () => closeTerminalWindow(f.root, f.input, f.deps);
  await assert.rejects(close(), { code: "window_exit_busy" });
  status = "notLoaded"; queue = [{}]; await assert.rejects(close(), { code: "window_exit_busy" });
  assert.equal(reads, 0);
  queue = [];
  const { windowExit } = await close();
  assert.equal(windowExit.turnId, f.turn.id); assert.equal(windowExit.delivery, "sent"); assert.equal(reads, 2);
});

test("an intervening rollout start cancels an error-end close during the locked handshake", async t => {
  const f = await stoppedFixture(t);
  f.beforeNative = () => f.event("task_started", randomUUID());
  const result = await closeTerminalWindow(f.root, f.input, f.deps);
  assert.equal(result.windowExit.delivery, "not_sent"); assert.equal(f.sends, 0);
});

test("concurrent exit and receipt replay send once and retain original settings and history", async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([closeTerminalWindow(f.root, f.input, f.deps), closeTerminalWindow(f.root, f.input, f.deps)]);
  assert.equal(f.sends, 1);
  const receipt = await readTerminalWindowExit(f.root, f.input);
  assert.equal(receipt.windowExit.cli, "exited_normally"); assert.equal(receipt.windowExit.tab, "closed");
  assert.equal(receipt.windowExit.delivery, "sent"); assert.equal(receipt.windowExit.turnId, f.turn.id);
  assert.equal([a, b].filter(x => !x.duplicate).length, 1);
  const current = await f.read();
  for (const key of ["revision", "nativeSessionId", "runId", "recover", "autoReceive"]) assert.deepEqual(current[key], f.record[key]);
  assert.deepEqual(current.history.slice(0, 2), f.record.history);
  await assert.rejects(closeTerminalWindow(f.root, { ...f.input, expectedRevision: 5 }, f.deps), { code: "request_conflict" });
});

test("stale targets, uncertain sends, busy turns and pending permission never reach native input", async t => {
  const f = await fixture(t), act = change => closeTerminalWindow(f.root, { ...f.input, ...change }, f.deps);
  for (const field of ["expectedRunId", "expectedSessionId"]) await assert.rejects(act({ [field]: randomUUID() }), { code: "window_exit_changed" });
  await assert.rejects(act({ expectedRevision: 5 }), { code: "revision_conflict" });
  for (const activity of [{ phase: "needs_input" }, { approval: { state: "pending" } }, { compaction: { state: "started" } },
    { phase: "working", updatedAt: new Date().toISOString() }]) {
    f.activity = activity; await assert.rejects(act({}), { code: "window_exit_busy" });
  }
  f.activity = null;
  f.turn.status = "inProgress"; await assert.rejects(act({}), { code: "window_exit_busy" });
  f.turn.status = "completed"; f.queueBusy = true; await assert.rejects(act({}), { code: "window_exit_busy" });
  f.queueBusy = false;
  await f.patch({ codexInbox: { runId: f.record.runId, deliveries: { message: "unconfirmed" } } });
  await assert.rejects(act({}), { code: "window_exit_busy" });
  await f.patch({ nativeControlEnabled: true });
  await assert.rejects(act({}), { code: "window_exit_unsupported" });
  assert.equal(f.sends, 0); assert.deepEqual((await f.read()).requests, []);
});

test("a new turn, queue entry or new run during the native handshake cancels and records not sent", async t => {
  for (const change of ["turn", "queue", "run"]) {
    const f = await fixture(t);
    f.beforeNative = async () => {
      if (change === "turn") f.turn.id = randomUUID();
      if (change === "queue") f.queueBusy = true;
      if (change === "run") await f.patch({ runId: randomUUID() });
    };
    const result = await closeTerminalWindow(f.root, f.input, f.deps);
    assert.equal(result.windowExit.delivery, "not_sent"); assert.equal(f.sends, 0);
    assert.deepEqual((await readTerminalWindowExit(f.root, f.input)).windowExit, result.windowExit);
  }
});

test("lost helper acknowledgement, abnormal CLI exit and a retained tab have distinct receipts", async t => {
  for (const option of [{ disconnect: true }, { exitCode: 1 }, { signal: "SIGTERM" }, { tab: "retained" }]) {
    const f = Object.assign(await fixture(t), option);
    const original = await closeTerminalWindow(f.root, f.input, f.deps);
    assert.equal(original.windowExit.cli, f.disconnect ? "unknown" : f.tab ? "exited_normally" : "exited");
    assert.equal(original.windowExit.tab, f.disconnect ? "unknown" : f.tab ?? "closed");
    if (f.disconnect) {
      const repeated = await closeTerminalWindow(f.root, { ...f.input, requestId: "another-id" }, f.deps);
      assert.equal(repeated.requestId, original.requestId); assert.equal(repeated.duplicate, true);
    }
    assert.deepEqual((await readTerminalWindowExit(f.root, f.input)).windowExit, original.windowExit);
    assert.equal(f.sends, 1);
  }
});

test("helper distinguishes cancellation and loss after authorization from a confirmed send", async () => {
  for (const [approve, tail, delivery, tab] of [
    [false, "", "not_sent", "unknown"],
    [true, "", "unconfirmed", "unknown"],
    [true, "sent\ncli_exited\n" + JSON.stringify({ code: "quit_tab_retained" }), "sent", "retained"],
  ]) {
    const script = "console.log('ready');process.stdin.once('data', d => { if(String(d).trim()==='quit') console.log(" + JSON.stringify(tail) + "); });";
    let released = 0, cliExit = 0;
    const receipt = await quitNativeCodex({ command: process.execPath, args: ["-e", script] }, {
      beforeQuit: async () => approve, afterInput: async () => { released++; }, afterCliExit: async () => { cliExit++; },
    });
    assert.deepEqual(receipt, { delivery, tab, ...(!approve ? { code: "window_exit_recheck_failed" } : {}) });
    assert.equal(released, delivery === "sent" ? 1 : 0); assert.equal(cliExit, released);
  }
});

test("unsent exit receipts preserve only known reasons and never authorize a second handshake", async () => {
  for (const [lines, approved, expected] of [
    [[{ code: "focus_target_changed" }], false, { delivery: "not_sent", code: "focus_target_changed" }],
    [[{ code: "quit_input_changed" }], false, { delivery: "not_sent", code: "quit_input_changed" }],
    [[{ code: "native_tab_focus_unavailable" }], false, { delivery: "not_sent", code: "native_tab_focus_unavailable" }],
    [[{ code: "unexpected helper output" }], false, { delivery: "not_sent" }],
    [["ready", "ready", { code: "quit_not_sent" }], false, { delivery: "not_sent", code: "window_exit_recheck_failed" }],
    [["ready", { code: "quit_not_sent" }], true, { delivery: "not_sent", code: "quit_not_sent" }],
    [["ready", { code: "quit_input_changed" }], true, { delivery: "not_sent", code: "quit_input_changed" }],
    [["ready", { code: "focus_target_changed" }], true, { delivery: "unconfirmed" }],
  ]) {
    const output = lines.map(line => typeof line === "string" ? line : JSON.stringify(line)).join("\n");
    const script = "console.log(" + JSON.stringify(output) + ");";
    let checks = 0;
    const receipt = await quitNativeCodex({ command: process.execPath, args: ["-e", script] }, {
      beforeQuit: async () => { checks++; return approved; },
      afterInput: assert.fail, afterCliExit: assert.fail,
    });
    assert.equal(checks, lines.includes("ready") ? 1 : 0);
    assert.deepEqual(receipt, { ...expected, tab: "unknown" });
  }
});

test("an input change cannot undo a send or confirm a failed helper after approval", async () => {
  for (const [reported, exitCode, expected] of [[true, 0, "sent"], [false, 1, "unconfirmed"]]) {
    const script = "console.log('ready');process.stdin.once('data', () => { "
      + (reported ? "console.log('sent');" : "") + "console.log(JSON.stringify({code:'quit_input_changed'})); process.exitCode=" + exitCode + "; });";
    let released = 0;
    const receipt = await quitNativeCodex({ command: process.execPath, args: ["-e", script] }, {
      beforeQuit: async () => true, afterInput: async () => { released++; }, afterCliExit: assert.fail,
    });
    assert.deepEqual(receipt, { delivery: expected, tab: "unknown" });
    assert.equal(released, Number(reported));
  }
});

test("the saved refusal reason belongs only to the original exit request", async context => {
  const fixtureData = await fixture(context);
  fixtureData.deps.quitNativeCodex = async () => ({ delivery: "not_sent", tab: "unknown", code: "focus_target_changed" });
  const refused = await closeTerminalWindow(fixtureData.root, fixtureData.input, fixtureData.deps);
  assert.equal(refused.windowExit.code, "focus_target_changed");
  const replay = await readTerminalWindowExit(fixtureData.root, fixtureData.input);
  assert.deepEqual(replay.windowExit, refused.windowExit);
  assert.equal((await closeTerminalWindow(fixtureData.root, fixtureData.input, fixtureData.deps)).duplicate, true);
});

test("HTTP close requires a local control token, preserves read-only mode and reads the same request", async t => {
  const f = await fixture(t), servers = [], noop = { list: async () => [], monitor: () => ({ close: async () => {} }) };
  t.after(async () => { for (const server of servers) {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground();
  } });
  const panel = async readOnly => {
    const server = createDashboard({ root: f.root, project: f.input.project, readOnly,
      terminalService: { monitor: noop.monitor, close: (root, input) => closeTerminalWindow(root, input, f.deps),
        list: async () => ({ terminals: [{ ...f.record, nativeWindow: { mode: "desktop_tabs", canClose: true },
          observation: { state: "running" } }] }) },
      desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
    servers.push(server); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port, url = origin + "/api/terminals/" + f.record.id + "/close";
    const { controlToken, terminalRequestScope } = await (await fetch(origin + "/api/session")).json();
    const { terminalId, ...input } = f.input;
    return { url, origin, post: (extra = {}, headers = {}) => fetch(url, { method: "POST",
      headers: { Origin: origin, "X-Bridge-Token": controlToken ?? "", "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ ...input, requestScope: terminalRequestScope, ...extra }) }) };
  };
  const writable = await panel(false), ro = await panel(true);
  const windows = await (await fetch(writable.origin + "/api/terminals?client=codex")).json();
  assert.equal(windows.terminals[0].nativeWindow.canClose, true);
  assert.equal((await ro.post()).status, 403);
  assert.equal((await writable.post({}, { Origin: "https://invalid.test" })).status, 403);
  assert.equal((await writable.post({}, { "X-Bridge-Token": "invalid" })).status, 403);
  assert.equal((await writable.post({ command: "alternate" })).status, 400);
  assert.equal((await writable.post({ requestScope: "different" })).status, 409);
  assert.equal(f.sends, 0); assert.equal((await writable.post()).status, 200);
  assert.equal((await (await fetch(ro.url + "?project=exit-test&requestId=selected-exit")).json()).windowExit.cli, "exited_normally");
  assert.equal(f.sends, 1);
});
