import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { appendFile, mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { configureTerminalHandoffOwner, inspectTerminalAutoHandoff, openTerminal, projectTerminalAutoHandoffDiagnostics, readTerminalAutoHandoffDiagnostics,
  reviewTerminalTaskHandoff, runOwnedTerminal, runTerminalAutoHandoff } from "../src/terminals.mjs";
import { createCodexRelayJournal, publishRelaySlot } from "../src/codex-relay-journal.mjs";
import { createHandoffReceipts } from "../src/codex-handoff-receipts.mjs";
import { withCodexLiveControl } from "../src/codex-live-control.mjs";
import { findTaskHandoff } from "../src/codex-handoff-recovery.mjs";
import { reviewCodexHandoff } from "../src/codex-handoff-pipeline.mjs";
import { activityFileName, handleTerminalHook, readTerminalActivity } from "../src/terminal-activity.mjs";
import { addTaskInstruction, claimTask, createTask, getTask, getTaskContinuationOptions, getTaskHandoff, queueTaskContinuation, recoverInterruptedTasks,
  registerAgent, resumeTerminalTaskRun, saveTaskCheckpoint, sendMessage, updateTask } from "../src/workflow.mjs";

async function fixture({ root, agentId = "cli-agent" } = {}) {
  root ??= await mkdtemp(path.join(os.tmpdir(), "handoff-"));
  const project = "fixture", terminalId = randomUUID(), runId = randomUUID(), sessionId = randomUUID();
  const homeDirectory = path.join(root, "homes", "terminals", terminalId);
  const records = path.join(root, ".runtime", "terminals", project);
  await mkdir(records, { recursive: true });
  await mkdir(path.join(homeDirectory, "sessions"), { recursive: true });
  const at = new Date().toISOString();
  const record = { schemaVersion: 1, project, agentId, id: terminalId, runId, agentType: "codex", nativeSessionId: sessionId,
    cwd: root, installationRoot: root, homeDirectory, status: "running", runnerPid: 302, cliPid: 303,
    revision: 5, history: [], requests: [], autoReceive: true, lastHeartbeatAt: at, handoffSettings: { maxTurns: 5 },
    nativeControlEnabled: true, nativeControl: { state: "ready", pid: 303, id: randomUUID(), runId } };
  const recordFile = path.join(records, terminalId + ".json");
  const save = () => writeFile(recordFile, JSON.stringify(record));
  await save();
  const activity = { schemaVersion: 1, terminalId, runId, sessionId, source: "codex_hook", phase: "idle", event: "Stop", updatedAt: at };
  const saveActivity = () => writeFile(path.join(record.homeDirectory, activityFileName(record)), JSON.stringify(activity));
  await saveActivity();
  const turns = Array.from({ length: 5 }, () => randomUUID());
  const log = path.join(homeDirectory, "sessions", "rollout-test.jsonl");
  await writeFile(log, [{ type: "session_meta", payload: { id: sessionId, cwd: root, source: "cli" } },
    ...turns.flatMap(turn_id => ["task_started", "task_complete"].map(type =>
      ({ type: "event_msg", payload: { type, turn_id } })))].map(JSON.stringify).join("\n") + "\n");
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  const mail = () => sendMessage(root, { project, fromAgentId: "sender", toAgentId: agentId, body: "private fixture message" });
  const calls = [], controls = [];
  const completedAt = Math.floor(Date.parse(at) / 1000);
  const live = { queue: [], items: [], turnId: turns.at(-1), startedAt: completedAt - 1, completedAt };
  const deps = {
    isAlive: pid => pid === 302 || pid === 303,
    withLiveControl: async (row, work) => {
      controls.push(row.nativeControl.id);
      return work(async (method, params) => {
        calls.push([method, params]);
        if (method === "thread/read") return { thread: { id: sessionId, cwd: root, source: "cli", status: { type: "idle" } } };
        if (method === "thread/queue/list") return { data: live.queue, nextCursor: null };
        if (method === "thread/turns/list") {
          const summary = params.itemsView === "summary";
          if (!summary) await live.duringRead?.();
          return { data: [{ id: live.turnId, status: "completed", startedAt: live.startedAt, completedAt: live.completedAt,
            itemsView: params.itemsView, items: summary ? live.items : [] }] };
        }
        throw new Error("unexpected request");
      });
    },
  };
  const inspect = () => inspectTerminalAutoHandoff(root, { project, terminalId }, deps);
  const diagnose = (input = {}) => readTerminalAutoHandoffDiagnostics(root, { project, terminalId, ...input }, deps);
  const snapshot = () => Promise.all([recordFile, log, path.join(root, project, "workflow-state.json")].map(file => readFile(file, "utf8")));
  return { root, record, save, activity, saveActivity, log, live, mail, calls, controls, deps, inspect, diagnose, snapshot };
}

test("reads the owned rollout and live thread without changing the window, workflow or session", async () => {
  const f = await fixture();
  const before = await f.snapshot();
  const plan = await f.inspect();
  assert.equal(plan.eligible, true, plan.reason);
  assert.equal(plan.reason, "turn_threshold");
  assert.equal(plan.request.expectedClaim, null);
  assert.equal(plan.evidence.turnId, f.live.turnId);
  assert.deepEqual(f.controls, [f.record.nativeControl.id]);
  assert.deepEqual(f.calls.map(([method]) => method), ["thread/read", "thread/queue/list", "thread/turns/list", "thread/read"]);
  assert.deepEqual(await f.snapshot(), before);
});

async function runnerFixture() {
  const f = await fixture();
  const { project, agentId, id, runId, runnerPid, cliPid, cwd } = f.record;
  const terminalRun = { agentId, agentType: "codex", terminalId: id, runId, runnerPid, workerPid: cliPid };
  const task = await createTask(f.root, { project, kind: "implementation", title: "Fixture", goal: "Local test", targetAgentId: agentId });
  const claim = await claimTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, agentId }, { terminalRun });
  const candidate = await f.inspect();
  assert.equal(candidate.eligible, true, candidate.reason);
  const input = { enabled: true, candidate, initialPrompt: "Private test handoff", title: "Fixture" };
  const target = randomUUID(), effects = [], receipts = [], journalRoot = path.join(f.root, "journal");
  const journal = createCodexRelayJournal(journalRoot);
  const launchIdentity = "d".repeat(64);
  const nextRun = randomUUID(), controlId = randomUUID();
  const targetIdentity = { terminalId: id, runId: nextRun, sessionId: target, controlId };
  const targetCalls = [];
  const liveSettings = () => ({ model: "test-model", effort: "high", sandbox: "read-only", approvalPolicy: "on-request",
    approvalsReviewer: "user", profileId: ":read-only", approvalFingerprint: "a".repeat(64),
    network: { mode: "restricted", fingerprint: "b".repeat(64) },
    fileSystem: { mode: "restricted", fingerprint: "c".repeat(64) } });
  let locked = false, message;
  const deps = { ...f.deps, journalRoot,
    async withLiveControl(row, work) {
      if (row.nativeControl.id !== controlId) return f.deps.withLiveControl(row, work);
      assert.equal(row.id, id);
      assert.equal(row.runId, nextRun);
      assert.equal(row.homeDirectory, f.record.homeDirectory);
      assert.ok(locked);
      return work(async (method, params) => {
        assert.equal(params.threadId, target);
        targetCalls.push(method);
        const changed = await f.onTargetRead?.(method, params);
        if (changed) return changed;
        if (method === "thread/read") return { thread: { id: target, source: "cli", status: { type: "idle" }, cwd, canAcceptDirectInput: true } };
        if (["thread/queue/list", "thread/turns/list"].includes(method)) return { data: [], nextCursor: null };
        throw new Error("unexpected target operation");
      });
    },
    async observeHandoffTarget({ request, signal }) {
      assert.equal(typeof request, "function");
      assert.ok(!signal.aborted);
      return { ...targetIdentity, cwd, launchIdentity, observedAt: Date.now(),
        source: "owned_live_effective_settings", settings: liveSettings() };
    },
    async withSourceLock(expected, run) {
      assert.equal(expected.claimId, claim.id);
      locked = true;
      try { return await run(); }
      finally { locked = false; }
    },
    async observeHandoffLaunch(expected, observedAt) {
      assert.ok(locked);
      const binding = { terminalId: id, runId, sessionId: f.record.nativeSessionId, turnId: expected.turnId, cwd, observedAt };
      const settings = liveSettings();
      return { firstTurn: { relayed: false },
        current: { ...binding, source: "owned_live_effective_settings", settings },
        candidate: { identity: launchIdentity, cwd, preferenceArgs: ["--model", "test-model", "-c", 'model_reasoning_effort="high"',
          "--sandbox", "read-only", "--ask-for-approval", "on-request", "-c", 'approvals_reviewer="user"'] },
        target: { ...binding, source: "native_resolved_launch_settings", launchIdentity, settings: structuredClone(settings) } };
    },
    async prepareReceipt(row) { assert.ok(locked); receipts.push(row); await f.onReserve?.(); return true; },
    recordReceipt(row) { assert.ok(locked); receipts.push(row); return true; },
    stopSource() { assert.ok(locked); effects.push("stop"); return true; },
    startTargetSession(request) {
      assert.ok(locked); effects.push("start"); assert.equal(request.launchIdentity, launchIdentity);
      return { started: true, sessionId: target, launchIdentity, terminalId: id, requestId: request.requestId,
        nativeControl: { state: "ready", id: controlId, runId: nextRun, pid: 603 } };
    },
    applyTargetSettings() { effects.push("settings"); return true; },
    submitInitialPrompt({ clientUserMessageId, prompt }) {
      effects.push("submit"); message = { id: randomUUID(), clientUserMessageId, type: "userMessage", text: prompt };
      return true;
    },
    readbackTargetSession() { effects.push("read"); return { source: "owned_live_server", ...targetIdentity,
      firstTurn: { id: randomUUID(), items: [message], status: "inProgress" } }; },
  };
  return Object.assign(f, { claim, input, effects, receipts, journal, runner: deps, targetCalls, targetIdentity,
    run: () => runTerminalAutoHandoff(f.root, input, deps),
    finish: () => updateTask(f.root, { project, taskId: claim.id, expectedRevision: claim.revision, agentId,
      status: "completed", summary: "Already reviewed" }, { terminalRun }) });
}

const saveCheckpoint = f => saveTaskCheckpoint(f.root, { project: f.record.project, taskId: f.claim.id,
  expectedRevision: f.claim.revision, agentId: f.record.agentId, attempt: f.claim.attempts,
  summary: "Private local checkpoint", nextAction: "Review saved work" });

test("a checkpoint written after discovery invalidates the plan even at the same task revision", async () => {
  for (const inFlight of [false, true]) {
    const f = await runnerFixture();
    const save = async () => {
      const updated = await saveCheckpoint(f);
      assert.equal(updated.revision, f.claim.revision);
      assert.equal(updated.checkpoint.sequence, 1);
    };
    if (inFlight) f.onReserve = save;
    else await save();
    const result = await f.run();
    assert.equal(result.status, inFlight ? "failed" : "blocked");
    assert.deepEqual(f.effects, []);
    assert.equal(f.receipts.length, inFlight ? 2 : 0);
    const fresh = await f.inspect();
    assert.equal(fresh.evidence.claimCheckpointSequence, 1);
    assert.doesNotMatch(JSON.stringify(fresh), /Private local checkpoint|Review saved work/);
  }
});

async function durableTask() {
  const f = await runnerFixture();
  await saveCheckpoint(f);
  f.input.candidate = await f.inspect();
  f.runner.journalRoot = path.join(f.root, ".runtime", "codex-handoffs", f.record.id);
  delete f.runner.prepareReceipt; delete f.runner.recordReceipt;
  const read = f.runner.readbackTargetSession;
  let target;
  f.runner.readbackTargetSession = () => target ??= read();
  const lookup = () => getTaskHandoff(f.root, f.record.project, f.claim.id, { isAlive: () => false, readProcessStartTimes: async () => [] });
  return Object.assign(f, { lookup, target: () => target });
}

test("cold task lookup finds exactly its own handoff without the in-memory candidate", async () => {
  const f = await durableTask();
  assert.equal((await f.lookup()).autoHandoff, undefined);
  const result = await f.run();
  assert.equal(result.status, "confirmed");
  const before = await f.snapshot();
  const handoff = await f.lookup();
  assert.equal(handoff.autoHandoff?.requestId, result.requestId);
  assert.equal(handoff.autoHandoff.recordedDelivery, "confirmed");
  assert.equal(handoff.autoHandoff.checkpointSequence, 1);
  assert.equal(handoff.autoHandoff.attempt, 1);
  assert.equal(handoff.autoHandoff.retryable, false);
  assert.equal(handoff.checkpoint.summary, "Private local checkpoint");
  assert.doesNotMatch(JSON.stringify(handoff.autoHandoff), /Private|Review saved|test-model|fileSystem|settings.*fingerprint/);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal(f.effects.length, 5);
});

test("a fresh MCP process recovers an ambiguous submit by project and task only, without sending again", async () => {
  const f = await durableTask();
  f.runner.journalRoot = "managed";
  delete f.input.initialPrompt;
  const submit = f.runner.submitInitialPrompt;
  f.runner.submitInitialPrompt = request => { submit(request); return false; };
  const result = await f.run();
  assert.equal(result.status, "unknown", result.reason);
  const before = await f.snapshot();
  const env = { ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: "", KELIVO_BRIDGE_AGENT_ID: "", CLI_LINK_CLIENT: "" };
  delete env.KELIVO_BRIDGE_TERMINAL_ID;
  delete env.KELIVO_BRIDGE_RUN_ID;
  const client = new Client({ name: "handoff-restart", version: "0.1.0" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], cwd: f.root, env }));
    for (const name of ["cli_link_get_handoff", "bridge_get_handoff"]) {
      const response = await client.callTool({ name, arguments: { project: f.record.project, taskId: f.claim.id } });
      assert.ok(!response.isError, name);
      const view = response.structuredContent.result;
      assert.equal(view.requiresFullTaskBeforeAction, true);
      assert.equal(view.continuation.allowed, false);
      assert.equal(view.checkpoint.sequence, 1);
      assert.deepEqual(view.autoHandoff, { requestId: result.requestId, stage: "submit", recordedDelivery: "unknown",
        revision: f.claim.revision, attempt: 1, checkpointSequence: 1, retryable: false, needsReview: true });
      assert.doesNotMatch(JSON.stringify(response), /clientUserMessageId|sourceVersion|targetSessionId|taskKey|Continue project=|test-model/);
    }
  } finally { await client.close(); }
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
});

test("changing any part of a terminal claim cannot reuse the recorded request, even in the same journal", async () => {
  const f = await durableTask();
  const result = await f.run();
  const task = await getTask(f.root, f.record.project, f.claim.id);
  const find = value => findTaskHandoff(f.root, value, f.runner.journalRoot);
  assert.equal((await find(task)).summary.requestId, result.requestId);
  for (const change of [
    row => { row.project = "another"; }, row => { row.id = randomUUID(); },
    row => { row.attempts = row.execution.attempt = 2; },
    row => { row.execution.startedAt = row.run.startedAt = "2025-01-01T00:00:00.000Z"; },
    row => { row.assignedAgentId = row.execution.agentId = "different"; },
    row => { row.execution.runtime = "cli"; }, row => { row.execution.agentType = "claude"; },
    row => { row.run.terminalId = randomUUID(); }, row => { row.run.runId = randomUUID(); },
  ]) {
    const changed = structuredClone(task);
    change(changed);
    assert.equal(await find(changed), null);
  }
});

const coldReview = (f, readbackTargetSession, extra = {}) => reviewTerminalTaskHandoff(f.root,
  { project: f.record.project, taskId: f.claim.id, ...extra }, { readbackTargetSession });

async function externalReview({ exited = true, failed = false, beforeClaim = false } = {}) {
  const f = await durableTask();
  const { project, id: terminalId, runId, nativeSessionId, revision } = f.record;
  const turn = randomUUID(), target = randomUUID();
  const started = Date.parse(f.claim.execution.startedAt);
  const timestamp = new Date(beforeClaim ? started - 1 : Date.now()).toISOString();
  const events = ["task_started", "task_complete"].map(type => ({ type: "event_msg", timestamp,
    payload: { type, turn_id: turn, ...(failed && type === "task_complete" && { status: "failed" }) } }));
  await appendFile(f.log, events.map(JSON.stringify).join("\n") + "\n");
  f.record.handoffOwner = "codex-relay";
  if (exited) Object.assign(f.record, { status: "exited",
    history: [{ event: "cli_exited", runId, nativeSessionId, exitCode: 0, signal: null }] });
  await f.save();
  const input = { project, taskId: f.claim.id, terminalId, expectedRevision: revision, expectedTurnId: turn,
    expectedRunId: runId, expectedSessionId: nativeSessionId, expectedAttempt: f.claim.attempts,
    expectedTaskRevision: f.claim.revision, initialPrompt: "PRIVATE LOCAL INSTRUCTION" };
  const queries = [];
  const adapter = { handoffOwner: "codex-relay", codexRelayFetch: async (url, init) => {
    queries.push({ url, body: JSON.parse(init.body), signal: init.signal });
    await f.duringQuery?.();
    return Response.json({ sessions: [{ sessionId: nativeSessionId, relayStatus: "confirmed", relayTurnId: turn,
      latestSessionId: target, latest: { sessionId: target, status: "running", title: "PRIVATE" } }] });
  } };
  const review = (change, deps) => reviewTerminalTaskHandoff(f.root, { ...input, ...change }, { ...adapter, ...deps });
  return Object.assign(f, { queries, review, turn });
}

async function ownerFixture() {
  const f = await externalReview({ exited: false });
  const { project, id, revision, nativeSessionId, runId } = f.record;
  f.live.turnId = f.turn;
  delete f.record.handoffOwner;
  f.record.history = [];
  await f.save();
  const request = { project, terminalId: id, requestId: randomUUID(), expectedRevision: revision,
    expectedRunId: runId, expectedSessionId: nativeSessionId, handoffOwner: "codex-relay",
    expectedClaim: { id: f.claim.id, attempts: f.claim.attempts } };
  const locks = [];
  const changeOwner = (overrides = {}, deps = {}) => configureTerminalHandoffOwner(f.root,
    { ...request, ...overrides }, { withSourceLock: async (source, apply) => {
      locks.push(source);
      return apply();
    }, ...deps });
  const read = async () => JSON.parse((await f.snapshot())[0]);
  return Object.assign(f, { request, locks, changeOwner, read });
}

test("handoff lock ignores invented success and late callbacks even after a failed acquisition", async () => {
  for (const throwing of [false, true]) {
    const f = await ownerFixture();
    const before = await f.snapshot();
    let late;
    const result = await f.changeOwner({}, { withSourceLock: (_, apply) => {
      late = apply;
      if (throwing) throw new Error("host busy");
      return { duplicate: false };
    } }).catch(error => error);
    await late();
    assert.deepEqual(await f.snapshot(), before);
    assert.ok(result instanceof Error);
    if (throwing) assert.equal(result.message, "host busy");
    else assert.equal(result.code, "lock_unconfirmed");
    assert.equal((await f.changeOwner()).duplicate, false);
  }
});

test("handoff lock aborts an owner write when the host did not wait for it", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  let pending;
  const result = await f.changeOwner({}, { withSourceLock: (_, apply) => {
    pending = apply().catch(error => error);
  } }).catch(error => error);
  assert.equal((await pending).code, "lock_unconfirmed");
  assert.equal(result.code, "lock_unconfirmed");
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.changeOwner()).duplicate, false);
});

test("handoff lock preserves exactly one owner receipt if native release fails and propagates write failures", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  const failed = { withSourceLock: async (_, apply) => {
    await apply().catch(() => {});
    return { duplicate: false };
  } };
  await assert.rejects(f.changeOwner({ expectedClaim: null }, failed), { code: "handoff_review_required" });
  assert.deepEqual(await f.snapshot(), before);
  let rows;
  const result = await f.changeOwner({}, { withSourceLock: async (_, apply) => {
    const first = apply();
    const second = apply();
    rows = await Promise.all([first, second]);
    throw new Error("release failed");
  } });
  assert.equal(rows[0], rows[1]);
  assert.equal(result.duplicate, false);
  const record = await f.read();
  assert.equal(record.history.length, 1);
  assert.equal(record.requests.length, 1);
  assert.deepEqual(await f.changeOwner(), { ...result, duplicate: true });
});

test("handoff lock checks cancellation through publication and binds release proof at callback entry", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  const control = new AbortController();
  await assert.rejects(f.changeOwner({}, { signal: control.signal, now: () => {
    control.abort();
    return Date.now();
  } }), { code: "handoff_review_required" });
  assert.deepEqual(await f.snapshot(), before);
  await f.changeOwner();
  await f.finish();
  const saved = await f.read();
  const back = { requestId: randomUUID(), handoffOwner: "cli-link", expectedClaim: null, expectedRevision: saved.revision };
  await assert.rejects(f.changeOwner(back, { withSourceLock: (source, apply) => {
    const proof = { externalReleased: false, sessionId: source.sessionId, runId: source.runId };
    const pending = apply(proof);
    proof.externalReleased = true;
    return pending;
  } }), { code: "handoff_review_required" });
  assert.deepEqual(await f.read(), saved);
});

test("handoff lock refuses a late runner callback before reading native state and observes a repeated one once", async () => {
  const f = await runnerFixture();
  const host = f.runner.withSourceLock;
  const before = f.controls.length;
  let late;
  f.runner.withSourceLock = (_, run) => { late = run; };
  assert.equal((await f.run()).reason, "lock_unconfirmed");
  assert.equal((await late()).reason, "lock_unconfirmed");
  let abandoned;
  f.runner.withSourceLock = (_, run) => { abandoned = run(); };
  assert.equal((await f.run()).reason, "lock_unconfirmed");
  assert.equal((await abandoned).reason, "lock_unconfirmed");
  assert.equal(f.controls.length, before);
  assert.deepEqual(f.effects, []);
  let reads = 0;
  const launch = f.runner.observeHandoffLaunch;
  f.runner.observeHandoffLaunch = (...args) => { reads++; return launch(...args); };
  f.runner.withSourceLock = (source, run) => host(source, () => Promise.all([run(), run()]));
  assert.equal((await f.run()).status, "confirmed");
  assert.equal(reads, 3); // Initial proof, then after the detailed and compact reservations.
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("handoff lock rechecks the durable receipt before a second runner can enter its own host", async () => {
  const f = await durableTask();
  const host = f.runner.withSourceLock;
  let entries = 0;
  f.runner.withSourceLock = (...args) => { entries++; return host(...args); };
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(entries, 1);
  assert.deepEqual(results.map(row => row.reason ?? row.status).sort(), ["already_requested", "confirmed"]);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

// Separate processes share only the synthetic registry and workflow. Enter
// the host before applying any change, so no project or workflow lock is held.
async function ownerProcess(f, observe) {
  const module = new URL("../src/terminals.mjs", import.meta.url);
  const program = `
    import { once } from "node:events";
    import { configureTerminalHandoffOwner } from ${JSON.stringify(module.href)};
    const timeout = setTimeout(() => process.exit(2), 30000);
    try {
      await configureTerminalHandoffOwner(process.cwd(), JSON.parse(process.argv[1]), {
        async withSourceLock(_, apply) {
          const command = once(process, "message");
          process.send("entered");
          if ((await command)[0] === "exit") process.exit(3);
          return apply();
        }
      });
    } catch (error) {
      if (error.code !== "lock_unavailable") throw error;
      process.send("busy");
    } finally {
      clearTimeout(timeout);
      process.disconnect();
    }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, JSON.stringify(f.request)],
    { cwd: f.root, windowsHide: true, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  const [message] = await Promise.race([once(child, "message"), exit]);
  assert.ok(["busy", "entered"].includes(message), "owner child exited before reporting its lock");
  let command = "exit";
  try { command = await observe(message); }
  finally {
    if (message === "entered" && child.connected) child.send(command);
    assert.deepEqual(await exit, [message === "entered" && command === "exit" ? 3 : 0, null]);
  }
}

test("handoff lock excludes independent owners and the runner across processes without blocking other windows", async () => {
  const f = await ownerFixture();
  const other = await fixture({ root: f.root, agentId: "neighbor" });
  other.record.history = [];
  await other.save();
  const before = await f.snapshot();
  f.input.candidate = await f.inspect();
  assert.equal(f.input.candidate.eligible, true);
  let entered = false;
  f.runner.withSourceLock = () => { entered = true; };
  await ownerProcess(f, async state => {
    assert.equal(state, "entered");
    const { project, id, runId, revision, nativeSessionId } = other.record;
    const [busy, runner, saved] = await Promise.allSettled([
      ownerProcess(f, second => { assert.equal(second, "busy"); return "exit"; }),
      f.run(),
      configureTerminalHandoffOwner(f.root, { project, terminalId: id, expectedRunId: runId, expectedRevision: revision,
        expectedSessionId: nativeSessionId, expectedClaim: null, requestId: randomUUID(), handoffOwner: "codex-relay" },
      { withSourceLock: (_, apply) => apply() }),
    ]);
    if (busy.status === "rejected") throw busy.reason;
    assert.equal(runner.value?.reason, "lock_unavailable");
    assert.equal(entered, false);
    assert.equal(saved.value?.duplicate, false);
    assert.deepEqual(await f.snapshot(), before);
    return "save";
  });
  assert.equal((await f.changeOwner()).duplicate, true);
  assert.equal((await f.read()).history.length, 1);
  assert.equal((await other.inspect()).reason, "external_handoff");
  assert.deepEqual(f.effects, []);
});

test("handoff lock holds the window across dispatch and a later owner must still honor the journal", async () => {
  const f = await ownerFixture();
  f.input.candidate = await f.inspect();
  const send = f.runner.submitInitialPrompt;
  let entry;
  f.runner.submitInitialPrompt = async request => {
    await ownerProcess(f, state => { entry = state; return "exit"; });
    return send(request);
  };
  const result = await f.run();
  assert.equal(entry, "busy");
  assert.equal(result.status, "confirmed");
  await assert.rejects(f.changeOwner(), { code: "handoff_review_required" });
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "confirmed");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("handoff lock recovers an exited owner without assuming that it saved a choice", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  await ownerProcess(f, state => { assert.equal(state, "entered"); return "exit"; });
  const owner = path.join(f.root, ".runtime", "terminals", f.record.project, f.record.id + ".handoff.lock", "owner.json");
  assert.notEqual(JSON.parse(await readFile(owner, "utf8")).pid, process.pid);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.changeOwner()).duplicate, false);
  await assert.rejects(readFile(owner), { code: "ENOENT" });
  assert.equal((await f.changeOwner()).duplicate, true);
});

test("session owner selection persists through task lookup and does not activate or reassign anything", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  const original = await f.inspect();
  assert.equal(original.eligible, true);
  const saved = await f.changeOwner();
  assert.equal(saved.duplicate, false);
  const current = await f.read();
  assert.equal(current.revision, f.record.revision + 1);
  assert.deepEqual(current.externalHandoffSessions, { [f.record.nativeSessionId]: f.record.runId });
  assert.deepEqual(current.handoffSettings, f.record.handoffSettings);
  assert.deepEqual((await f.snapshot()).slice(1), before.slice(1));
  assert.equal((await f.changeOwner()).duplicate, true);
  assert.equal(f.locks.length, 1);
  assert.deepEqual(await f.read(), current);
  assert.equal((await f.inspect()).reason, "external_handoff");
  assert.equal((await f.diagnose()).reason, "external_handoff");
  assert.equal((await f.lookup()).continuation.reason, "handoff_review_required");
  assert.equal((await f.review()).status, "blocked");
  assert.deepEqual(f.queries, []);
  assert.equal((await f.review({ expectedRevision: current.revision })).external.status, "reported");
  assert.equal(f.queries.length, 1);
  f.input.candidate = original;
  assert.equal((await f.run()).status, "blocked");
  assert.deepEqual(f.effects, []);
  assert.deepEqual(await f.read(), current);
});

test("session owner changes require the pinned claim, a source lock and a stable reservation", async () => {
  const f = await ownerFixture();
  const before = await f.snapshot();
  const held = { code: "handoff_review_required" };
  await assert.rejects(f.changeOwner({}, { withSourceLock: undefined }), { code: "lock_unavailable" });
  for (const changes of [{ expectedClaim: undefined }, { handoffOwner: "other" }, { expectedClaim: { id: "task", attempts: -1 } }])
    await assert.rejects(f.changeOwner(changes), { code: "invalid_request" });
  for (const changes of [{ expectedClaim: null }, { expectedRunId: randomUUID() }, { expectedSessionId: randomUUID() },
    { expectedClaim: { id: f.claim.id, attempts: 2 } }]) await assert.rejects(f.changeOwner(changes), held);
  await assert.rejects(f.changeOwner({ expectedRevision: f.record.revision - 1 }), { code: "revision_conflict" });
  assert.deepEqual(await f.snapshot(), before);
  await assert.rejects(f.changeOwner({}, { withSourceLock: async (source, apply) => {
    await createCodexRelayJournal(f.runner.journalRoot).claim({ relayId: "auto-handoff-" + source.sessionId, sourceTurnId: f.turn });
    return apply();
  } }), held);
  assert.deepEqual(await f.snapshot(), before);
});

test("session owner changes serialize concurrent requests and cannot release disputed work", async () => {
  const f = await ownerFixture();
  const results = await Promise.all([f.changeOwner(), f.changeOwner()]);
  assert.deepEqual(results.map(r => r.duplicate).sort(), [false, true]);
  const assigned = await f.read();
  assert.equal(assigned.requests.length, 1);
  assert.equal(assigned.history.length, 1);
  await assert.rejects(f.changeOwner({ handoffOwner: "cli-link" }), { code: "request_conflict" });
  const back = { requestId: randomUUID(), expectedRevision: assigned.revision, expectedClaim: null, handoffOwner: "cli-link" };
  const released = { withSourceLock: async (source, apply) => apply({ externalReleased: true, sessionId: source.sessionId, runId: source.runId }) };
  await assert.rejects(f.changeOwner(back, released), { code: "handoff_review_required" });
  await f.finish();
  await assert.rejects(f.changeOwner(back), { code: "handoff_review_required" });
  await assert.rejects(f.changeOwner(back, { withSourceLock: (_, apply) => apply({ externalReleased: true,
    sessionId: randomUUID(), runId: assigned.runId }) }), { code: "handoff_review_required" });
  assert.deepEqual(await f.read(), assigned);
  assert.equal((await f.changeOwner(back, released)).duplicate, false);
  assert.equal((await f.changeOwner(back)).duplicate, true);
  const owner = await f.read();
  assert.equal(owner.externalHandoffSessions, undefined);
  assert.equal(owner.revision, assigned.revision + 1);
  assert.equal((await f.changeOwner()).duplicate, true);
  assert.deepEqual(await f.read(), owner);
  assert.equal((await getTask(f.root, f.record.project, f.claim.id)).attempts, 1);
  assert.deepEqual(f.queries, []);
});

test("session owner selection refuses a change in the same run during the host lock", async () => {
  const f = await ownerFixture();
  await assert.rejects(f.changeOwner({}, { withSourceLock: async (_, apply) => {
    f.record.manualStop = { hold: true, runId: f.record.runId, sessionId: f.record.nativeSessionId };
    await f.save();
    return apply();
  } }), { code: "handoff_review_required" });
  assert.deepEqual(await f.read(), f.record);
});

test("task relay review checks the original running or exited claim without a local delivery", async () => {
  for (const exited of [false, true]) {
    const f = await externalReview({ exited, failed: exited });
    const snapshot = await f.snapshot();
    const controls = f.controls.length;
    assert.equal((await f.lookup()).autoHandoff.reason, "external_handoff");
    assert.equal((await coldReview(f)).status, "blocked");
    assert.equal(f.queries.length, 0);
    const result = await f.review({}, { readbackTargetSession: () => f.effects.push("follow") });
    assert.deepEqual(result, { delivery: "unknown", firstTurn: "unknown", settings: "unknown",
      external: { source: "codex-relay", status: "reported", activity: "running" }, needsReview: true, retryable: false });
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.queries[0].body, { sessionIds: [f.record.nativeSessionId] });
    assert.equal(f.queries[0].url, "http://127.0.0.1:17321/api/sessions/batch");
    assert.equal(f.controls.length, controls);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(await f.snapshot(), snapshot);
    assert.deepEqual(await createCodexRelayJournal(f.runner.journalRoot).recover(), []);
    assert.equal((await f.lookup()).continuation.reason, "handoff_review_required");
  }
});

test("task relay review needs a pinned source, current claim, matching end time and explicit host consent", async () => {
  const f = await externalReview();
  const blocked = async (input, deps) => assert.equal((await f.review(input, deps)).status, "blocked");
  for (const input of [{ terminalId: randomUUID() }, { expectedRunId: randomUUID() }, { expectedSessionId: randomUUID() },
    { expectedTurnId: randomUUID() }, { expectedTurnId: undefined }, { expectedRevision: f.record.revision + 1 },
    { expectedTaskRevision: f.claim.revision + 1 }, { expectedAttempt: 2 }]) await blocked(input);
  for (const deps of [{ handoffOwner: undefined }, { handoffOwner: "cli-link" }, { codexRelayFetch: undefined },
    { journalRoot: path.join(f.root, "other") }, { signal: AbortSignal.abort() }]) await blocked({}, deps);
  for (const props of [{ handoffOwner: undefined }, { handoffOwner: "cli-link" }, { agentId: "another" },
    { cliPid: 400 }, { runnerPid: 401 }, { cwd: path.dirname(f.root) }, { kind: "background" },
    { manualStop: { hold: true, runId: f.record.runId, sessionId: f.record.nativeSessionId } },
    { codexRecovery: { lastAttempt: { state: "unconfirmed" } } }]) {
    const original = structuredClone(f.record);
    Object.assign(f.record, props);
    await f.save();
    await blocked();
    for (const key of Object.keys(props)) if (!Object.hasOwn(original, key)) delete f.record[key];
    Object.assign(f.record, original);
  }
  await f.save();
  await appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } }) + "\n");
  await blocked();
  assert.equal(f.queries.length, 0);
  const old = await externalReview({ beforeClaim: true });
  assert.equal((await old.review()).status, "blocked");
  assert.equal(old.queries.length, 0);
});

test("task relay review rejects a locally reserved source and drops progress after concurrent changes", async () => {
  const reserve = f => createCodexRelayJournal(f.runner.journalRoot).claim({
    relayId: "auto-handoff-" + f.record.nativeSessionId, sourceTurnId: f.turn });
  const pending = await externalReview();
  await reserve(pending);
  assert.equal((await pending.review()).status, "blocked");
  assert.equal(pending.queries.length, 0);
  for (const change of [
    f => saveCheckpoint(f), f => f.finish(), reserve,
    f => { f.record.handoffOwner = "cli-link"; return f.save(); },
    f => { f.record.nativeSessionId = randomUUID(); return f.save(); },
    f => { f.record.runId = randomUUID(); return f.save(); },
    f => appendFile(f.log, JSON.stringify({ type: "turn_context", payload: { turn_id: randomUUID() } }) + "\n"),
    f => addTaskInstruction(f.root, { project: f.record.project, taskId: f.claim.id, expectedRevision: f.claim.revision,
      requestId: randomUUID(), body: "Change of plan", preserveAttemptBudget: true }),
  ]) {
    const f = await externalReview();
    f.duringQuery = () => change(f);
    const result = await f.review();
    assert.equal(f.queries.length, 1);
    assert.equal(result.status, "blocked", JSON.stringify(result));
    assert.equal(result.external, undefined);
    assert.deepEqual(f.effects, []);
  }
});

test("task relay review cancels an outstanding query without disclosing the late report", async () => {
  const f = await externalReview();
  const control = new AbortController();
  f.duringQuery = () => control.abort();
  const before = await f.snapshot();
  const result = await f.review({}, { signal: control.signal });
  assert.equal(f.queries.length, 1);
  assert.equal(f.queries[0].signal.aborted, true);
  assert.equal(result.reason, "observation_changed");
  assert.equal(result.external, undefined);
  assert.deepEqual(await f.snapshot(), before);
});

test("after a clean exit a task reference reconstructs the prompt and rechecks the exact native message", async () => {
  const f = await durableTask();
  f.runner.journalRoot = "managed";
  delete f.input.initialPrompt;
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  const target = f.target();
  assert.match(target.firstTurn.items[0].text, /attempt=1/);
  assert.match(target.firstTurn.items[0].text, /checkpoint=1/);
  assert.doesNotMatch(target.firstTurn.items[0].text, /Private local checkpoint|Review saved work|test-model/);
  f.record.status = "exited"; f.record.revision++;
  f.record.history = [{ event: "cli_exited", runId: f.record.runId, nativeSessionId: f.record.nativeSessionId, exitCode: 0, signal: null }];
  await f.save();
  const before = await f.snapshot();
  const view = await coldReview(f, () => target);
  assert.equal(view.delivery, "received", view.reason);
  assert.equal(view.recordedDelivery, "confirmed");
  assert.equal(view.settings, "unknown");
  assert.equal(view.needsReview, true);
  const stale = structuredClone(target);
  stale.firstTurn.items[0].text += " extra";
  assert.equal((await coldReview(f, () => stale)).delivery, "unknown");
  assert.equal((await coldReview(f, () => target, { initialPrompt: "changed" })).status, "blocked");
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
  f.record.history[0].exitCode = 1;
  await f.save();
  let reads = 0;
  assert.equal((await coldReview(f, () => { reads++; return target; })).status, "blocked");
  assert.equal(reads, 0);
});

test("an exited source cannot release, reassign or reopen a delivered or uncertain task", async () => {
  for (const delivery of ["confirmed", "unknown"]) {
    const f = await durableTask();
    if (delivery === "unknown") f.runner.submitInitialPrompt = () => false;
    assert.equal((await f.run()).status, delivery);
    const { project, agentId, id: terminalId, nativeSessionId, runId } = f.record;
    const { id: taskId, revision: expectedRevision, run: previousRun } = f.claim;
    f.record.status = "exited"; f.record.revision++;
    f.record.history = [{ event: "cli_exited", runId, nativeSessionId, exitCode: 0, signal: null }];
    await f.save();
    const before = await f.snapshot();
    const stopped = { isAlive: () => false, readProcessStartTimes: async () => [] };
    const { continuation } = await f.lookup();
    assert.equal(continuation.allowed, false);
    assert.equal(continuation.reason, "handoff_review_required");
    const options = await getTaskContinuationOptions(f.root, project, taskId, stopped);
    assert.equal(options.allowed, false);
    assert.deepEqual(await recoverInterruptedTasks(f.root, project, { taskId }, stopped), []);
    await assert.rejects(queueTaskContinuation(f.root, { project, taskId, expectedRevision, requestId: randomUUID(),
      targetAgentId: agentId, expectedAgentRevision: 1, allowAdditionalAttempt: true }, stopped), { code: "handoff_review_required" });
    await assert.rejects(updateTask(f.root, { project, taskId, expectedRevision, status: "pending" },
      { processObservationDeps: stopped }), { code: "handoff_review_required" });
    await assert.rejects(resumeTerminalTaskRun(f.root, { project, taskId, expectedRevision, attempt: 1, agentId, previousRun,
      terminalRun: { terminalId, runId: randomUUID(), runnerPid: 502, workerPid: 503 } }, stopped), { code: "codex_session_recovery_changed" });
    for (const allowNewSession of [true, false]) {
      await assert.rejects(openTerminal(f.root, { project, terminalId, requestId: randomUUID(), expectedRevision: f.record.revision,
        allowNewSession }, { ...stopped, launch: () => { f.effects.push("reopen"); } }),
      { code: allowNewSession ? "codex_session_recovery_changed" : "terminal_task_resume_changed" });
    }
    assert.deepEqual(await f.snapshot(), before);
    assert.equal(f.effects.includes("reopen"), false);
    // The owner can still settle the task explicitly, keeping this attempt.
    await f.finish();
    const done = await getTask(f.root, project, taskId);
    assert.equal(done.status, "completed");
    assert.equal(done.attempts, 1);
  }
});

test("blocked confirmed and uncertain handoffs cannot be reset, reopened or continued", async () => {
  for (const status of ["confirmed", "unknown"]) {
    const f = await durableTask();
    if (status === "unknown") f.runner.submitInitialPrompt = () => false;
    assert.equal((await f.run()).status, status);
    const { project, agentId } = f.record, taskId = f.claim.id;
    const stopped = { isAlive: () => false, readProcessStartTimes: async () => [] };
    const { task } = await updateTask(f.root, { project, taskId, expectedRevision: f.claim.revision, status: "blocked",
      finishedRunnerPid: f.claim.run.runnerPid }, { processObservationDeps: stopped });
    assert.deepEqual(task.run, f.claim.run);
    const before = await f.snapshot(), input = { project, taskId, expectedRevision: task.revision };
    const held = { code: "handoff_review_required" }, view = await f.lookup();
    assert.equal(view.autoHandoff.recordedDelivery, status);
    assert.equal(view.continuation.reason, held.code);
    await assert.rejects(updateTask(f.root, { ...input, status: "pending", resetAttempts: true }), held);
    await assert.rejects(updateTask(f.root, { ...input, status: "blocked", agentId: "other" }), held);
    await assert.rejects(addTaskInstruction(f.root, { ...input, requestId: randomUUID(), body: "New work" }), held);
    await assert.rejects(queueTaskContinuation(f.root, { ...input, requestId: randomUUID(), targetAgentId: agentId,
      expectedAgentRevision: 1, allowAdditionalAttempt: true }, stopped), held);
    assert.deepEqual(await f.snapshot(), before);
  }
});

test("blocking an external handoff cannot erase its owner by reopening the source or changing the registry", async () => {
  const f = await ownerFixture();
  await f.changeOwner();
  const record = await f.read(), { id: terminalId, project, runId, nativeSessionId } = record;
  const { task } = await updateTask(f.root, { project, taskId: f.claim.id, expectedRevision: f.claim.revision, status: "blocked" });
  const released = { withSourceLock: async (source, apply) => apply({ externalReleased: true, sessionId: source.sessionId, runId }) };
  await assert.rejects(f.changeOwner({ expectedRevision: record.revision, expectedClaim: null, requestId: randomUUID(),
    handoffOwner: "cli-link" }, released), { code: "handoff_review_required" });
  Object.assign(f.record, record, { status: "exited" });
  f.record.history.push({ event: "cli_exited", runId, nativeSessionId, at: new Date().toISOString(), exitCode: 0, signal: null });
  await f.save();
  const before = await f.snapshot();
  for (const allowNewSession of [false, true]) {
    await assert.rejects(openTerminal(f.root, { project, terminalId, expectedRevision: record.revision, requestId: randomUUID(),
      allowNewSession }, { isAlive: () => false, launch: () => assert.fail("must not reopen") }),
    { code: allowNewSession ? "codex_claim_unconfirmed" : "terminal_task_resume_changed" });
  }
  assert.equal((await f.lookup()).continuation.reason, "handoff_review_required");
  assert.deepEqual(await f.snapshot(), before);
  await updateTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, status: "cancelled" });
  assert.equal((await f.changeOwner({ expectedRevision: record.revision, expectedClaim: null, requestId: randomUUID(),
    handoffOwner: "cli-link" }, released)).duplicate, false);
});

test("external handoff owner keeps an exited task with its original executor even without a local receipt", async () => {
  const f = await durableTask();
  const { project, agentId, id: terminalId, runId, nativeSessionId } = f.record;
  const { id: taskId, revision: expectedRevision, run: previousRun } = f.claim;
  Object.assign(f.record, { status: "exited", handoffOwner: "codex-relay",
    history: [{ event: "cli_exited", runId, nativeSessionId, exitCode: 0, signal: null }] });
  await f.save();
  const before = await f.snapshot();
  const stopped = { isAlive: () => false, readProcessStartTimes: async () => [] };
  const packet = await f.lookup();
  assert.equal(packet.continuation.reason, "handoff_review_required");
  assert.deepEqual(packet.autoHandoff, { reason: "external_handoff", recordedDelivery: "unknown", needsReview: true, retryable: false });
  assert.deepEqual(await recoverInterruptedTasks(f.root, project, { taskId }, stopped), []);
  await assert.rejects(queueTaskContinuation(f.root, { project, taskId, expectedRevision, requestId: randomUUID(),
    targetAgentId: agentId, expectedAgentRevision: 1, allowAdditionalAttempt: true }, stopped), { code: "handoff_review_required" });
  await assert.rejects(updateTask(f.root, { project, taskId, expectedRevision, status: "pending" },
    { processObservationDeps: stopped }), { code: "handoff_review_required" });
  await assert.rejects(resumeTerminalTaskRun(f.root, { project, taskId, expectedRevision, attempt: 1, agentId, previousRun,
    terminalRun: { terminalId, runId: randomUUID(), runnerPid: 502, workerPid: 503 } }, stopped), { code: "codex_session_recovery_changed" });
  for (const allowNewSession of [true, false])
    await assert.rejects(openTerminal(f.root, { project, terminalId, requestId: randomUUID(), expectedRevision: f.record.revision,
      allowNewSession }, { ...stopped, launch: () => f.effects.push("reopen") }),
    { code: allowNewSession ? "codex_session_recovery_changed" : "terminal_task_resume_changed" });
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.effects, []);
  await f.finish();
  assert.equal((await f.lookup()).autoHandoff, undefined);
});

test("external handoff owner is scoped to the active run and cannot erase a local receipt", async () => {
  const f = await durableTask();
  const { runId } = f.record;
  f.record.handoffOwner = "codex-relay";
  f.record.runId = randomUUID();
  await f.save();
  assert.equal((await f.lookup()).autoHandoff, undefined);
  f.record.runId = runId;
  delete f.record.handoffOwner;
  await f.save();
  assert.equal((await f.run()).status, "confirmed");
  const receipt = (await f.lookup()).autoHandoff;
  f.record.handoffOwner = "codex-relay";
  await f.save();
  assert.deepEqual((await f.lookup()).autoHandoff, receipt);
});

test("a pre-stop veto preserves the original manual recovery path", async () => {
  const f = await durableTask();
  const store = createHandoffReceipts(f.runner.journalRoot);
  f.runner.prepareReceipt = async row => { const saved = await store.prepareReceipt(row); await saveCheckpoint(f); return saved; };
  f.runner.recordReceipt = store.recordReceipt;
  assert.equal((await f.run()).status, "failed");
  const view = await f.lookup();
  assert.equal(view.autoHandoff.recordedDelivery, "not_sent");
  assert.equal(view.continuation.allowed, true);
  assert.deepEqual(f.effects, []);
  f.record.handoffOwner = "codex-relay";
  await f.save();
  const changed = await f.lookup();
  assert.equal(changed.autoHandoff.requestId, view.autoHandoff.requestId);
  assert.equal(changed.autoHandoff.recordedDelivery, "not_sent");
  assert.equal(changed.autoHandoff.reason, "external_handoff");
  assert.equal(changed.continuation.reason, "handoff_review_required");
});

test("an old task snapshot cannot disclose a later handoff after a concurrent checkpoint", async () => {
  const f = await durableTask();
  await f.run();
  let changed = false;
  await assert.rejects(getTaskHandoff(f.root, f.record.project, f.claim.id, { async isAlive() {
    if (!changed) { changed = true; await saveCheckpoint(f); }
    return false;
  } }), { code: "task_revision_conflict" });
  assert.equal((await f.lookup()).autoHandoff.reason, "checkpoint_changed");
});

test("the authenticated handoff summary preserves first turn status without storing policy details", async () => {
  const f = await durableTask();
  const send = f.runner.readbackTargetSession;
  f.runner.readbackTargetSession = () => {
    const reply = send();
    reply.firstTurn.status = "interrupted";
    return reply;
  };
  const actual = await f.run();
  assert.equal(actual.status, "confirmed");
  const summary = (await f.lookup()).autoHandoff;
  assert.equal(summary.firstTurnAtReadback, "interrupted");
  assert.equal(summary.settingsAtReadback, "unknown");
  assert.doesNotMatch(JSON.stringify(summary), /fixture|controlId|Private|test-model|launchIdentity|nativeControl/);
});

test("continuation refusal identifies a pending handoff while preserving the original attempt", async () => {
  const f = await durableTask();
  await f.run();
  const { project, agentId } = f.record;
  const { id: taskId, revision: expectedRevision } = f.claim;
  const before = await f.snapshot();
  const stopped = { isAlive: () => false, readProcessStartTimes: async () => [] };
  assert.equal((await getTaskContinuationOptions(f.root, project, taskId, stopped)).reason, "handoff_review_required");
  await assert.rejects(queueTaskContinuation(f.root, { project, taskId, expectedRevision, targetAgentId: agentId,
    expectedAgentRevision: 1, requestId: randomUUID(), allowAdditionalAttempt: true }, stopped), { code: "handoff_review_required" });
  assert.deepEqual(await f.snapshot(), before);
});

test("dashboard reads the original queued handoff and refuses a second request without changing the lease", async t => {
  const { createDashboard } = await import("../src/dashboard.mjs");
  const f = await durableTask(), read = f.runner.readbackTargetSession;
  f.runner.readbackTargetSession = () => {
    const view = read();
    return { ...view, firstTurn: null, firstQueuedTurn: { id: randomUUID(), status: "queued",
      clientUserMessageId: view.firstTurn.items[0].clientUserMessageId } };
  };
  assert.equal((await f.run()).proof, "first_turn_queued");
  const before = await f.snapshot();
  const noop = { list: async () => [], monitor: () => ({ close: async () => {} }) };
  const server = createDashboard({ root: f.root, project: f.record.project, terminalService: noop, desktopWakeService: noop,
    diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const info = await fetch(base + "/api/handoff?id=" + f.claim.id);
  assert.equal(info.status, 200);
  const packet = await info.json();
  assert.equal(packet.autoHandoff.proof, "first_turn_queued");
  assert.equal(packet.autoHandoff.firstTurnAtReadback, undefined);
  assert.equal(packet.continuation.reason, "handoff_review_required");
  assert.equal(packet.continuation.allowed, false);
  assert.equal(packet.requiresFullTaskBeforeAction, true);
  assert.deepEqual(packet.truncatedPaths, []);
  assert.doesNotMatch(JSON.stringify(packet), /targetControlId|targetRunId|targetSessionId|launchIdentity|test-model|clientUserMessageId/);
  const session = await (await fetch(base + "/api/session")).json();
  const refusal = await fetch(base + "/api/continue", { method: "POST", headers: {
    Origin: base, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken },
    body: JSON.stringify({ taskId: f.claim.id, expectedRevision: f.claim.revision, requestId: randomUUID(),
      targetAgentId: f.record.agentId, expectedAgentRevision: 1, allowAdditionalAttempt: true }) });
  assert.equal(refusal.status, 409);
  assert.equal((await refusal.json()).errorCode, "handoff_review_required");
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("stored handoff status is a bounded snapshot and cannot expose fields supplied by the target", async () => {
  const f = await durableTask(), start = f.runner.startTargetSession, read = f.runner.readbackTargetSession;
  let effective;
  f.runner.startTargetSession = input => {
    effective = structuredClone(input.settings);
    for (const key in effective.sources) effective.sources[key] = "owned_live_effective_settings";
    effective.effort = "low";
    return start(input);
  };
  f.runner.readbackTargetSession = () => {
    const target = read();
    target.firstTurn.effectiveSettings = { ...f.targetIdentity, turnId: target.firstTurn.id, settings: effective };
    return target;
  };
  assert.equal((await f.run()).review.settings, "mismatch");
  const file = path.join(f.runner.journalRoot, ".relay-details", f.record.nativeSessionId, "6", "receipt.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.equal(saved.firstTurnAtReadback, "inProgress");
  assert.equal(saved.settingsAtReadback, "mismatch");
  assert.doesNotMatch(JSON.stringify(saved), /test-model|low|high|effort|diffs|file_system|review"/);
  const summary = (await f.lookup()).autoHandoff;
  assert.equal(summary.settingsAtReadback, "mismatch");
  assert.equal(summary.firstTurnAtReadback, "inProgress");
  await writeFile(file, JSON.stringify({ ...saved, settingsAtReadback: "Private raw policy" }));
  const rejected = (await f.lookup()).autoHandoff;
  assert.equal(rejected.reason, "receipt_unconfirmed");
  assert.doesNotMatch(JSON.stringify(rejected), /Private/);
  delete saved.firstTurnAtReadback;
  delete saved.settingsAtReadback;
  await writeFile(file, JSON.stringify(saved));
  const previous = (await f.lookup()).autoHandoff;
  assert.equal(previous.recordedDelivery, "confirmed");
  assert.equal(previous.firstTurnAtReadback, undefined);
});

test("a changed source ID and a later checkpoint cannot dispatch twice on the same terminal claim", async () => {
  const f = await durableTask();
  const sent = await f.run();
  assert.equal(sent.status, "confirmed");
  await saveCheckpoint(f);
  const sessionId = randomUUID();
  f.record.nativeSessionId = f.activity.sessionId = sessionId;
  await f.save(); await f.saveActivity();
  const ids = Array.from({ length: 5 }, () => randomUUID());
  f.live.turnId = ids.at(-1);
  await writeFile(path.join(f.record.homeDirectory, "sessions", "rollout-second.jsonl"),
    [{ type: "session_meta", payload: { id: sessionId, cwd: f.root, source: "cli" } },
      ...ids.flatMap(turn_id => ["task_started", "task_complete"].map(type => ({ type: "event_msg", payload: { type, turn_id } })))]
      .map(JSON.stringify).join("\n") + "\n");
  const control = f.runner.withLiveControl;
  f.runner.withLiveControl = (row, work) => control(row, read => work(async (method, params) => {
    const response = await read(method, params);
    if (method === "thread/read") response.thread.id = sessionId;
    return response;
  }));
  f.input.candidate = await inspectTerminalAutoHandoff(f.root, { project: f.record.project, terminalId: f.record.id }, f.runner);
  assert.ok(f.input.candidate.eligible, f.input.candidate.reason);
  assert.equal(f.input.candidate.evidence.claimCheckpointSequence, 2);
  const retry = await f.run();
  assert.equal(retry.status, "blocked");
  assert.equal(retry.reason, "handoff_review_required");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
  assert.equal((await f.lookup()).autoHandoff.requestId, sent.requestId);
  await rename(path.join(f.runner.journalRoot, ".relay"), path.join(f.root, "detached"));
  assert.equal((await f.run()).reason, "receipt_unconfirmed");
  let queries = 0;
  const external = await reviewCodexHandoff({ journalRoot: f.runner.journalRoot, codexRelayFetch: () => { queries++; } },
    { expected: { ...f.input.candidate.evidence, handoffOwner: "codex-relay" } });
  assert.equal(external.reason, "receipt_unconfirmed");
  assert.equal(queries, 0);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("an advanced checkpoint keeps earlier receipt history but cannot authorize target lookup", async () => {
  const f = await durableTask();
  const result = await f.run();
  await saveCheckpoint(f);
  const handoff = await f.lookup();
  assert.equal(handoff.checkpoint.sequence, 2);
  assert.equal(handoff.autoHandoff.requestId, result.requestId);
  assert.equal(handoff.autoHandoff.reason, "checkpoint_changed");
  assert.equal(handoff.autoHandoff.checkpointSequence, 1);
  let reads = 0;
  const view = await coldReview(f, () => { reads++; return f.target(); }, { initialPrompt: f.input.initialPrompt });
  assert.equal(view.status, "blocked"); assert.equal(reads, 0);
});

test("task-linked review with custom text needs the original, and detects changes during readback", async () => {
  for (const change of [f => saveCheckpoint(f), f => f.finish(),
    f => { f.record.runId = randomUUID(); return f.save(); },
    f => { f.record.nativeSessionId = randomUUID(); return f.save(); }]) {
    const f = await durableTask();
    await f.run();
    let reads = 0;
    const missing = await coldReview(f, () => { reads++; });
    assert.equal(missing.delivery, "unknown");
    assert.equal(reads, 0);
    const view = await coldReview(f, async () => { reads++; await change(f); return f.target(); },
      { initialPrompt: f.input.initialPrompt });
    assert.equal(reads, 1);
    assert.equal(view.reason, "observation_changed");
    assert.equal(view.delivery, undefined);
    assert.equal(view.retryable, false);
    assert.equal(f.effects.length, 5);
  }
});

test("ambiguous, missing and conflicting local receipts never nominate a target", async () => {
  for (const mode of ["multiple", "missing", "orphan", "mismatch", "old", "switched"]) {
    const f = await durableTask();
    await f.run();
    const root = f.runner.journalRoot, first = path.join(root, ".relay", "1", "receipt.json");
    const claim = JSON.parse(await readFile(first, "utf8"));
    assert.match(claim.taskKey, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(claim).includes(f.claim.id));
    // Simulate an old writer that did not yet check task ownership.
    if (mode === "multiple") assert.equal(await publishRelaySlot(path.join(root, ".relay"), 6,
      { ...claim, relayId: "auto-handoff-" + randomUUID(), sourceTurnId: randomUUID() }), true);
    if (mode === "missing" || mode === "mismatch") {
      const dir = path.join(root, ".relay-details", f.record.nativeSessionId);
      if (mode === "missing") await rename(dir, path.join(f.root, "detached"));
      else {
        const slot = path.join(dir, "1", "receipt.json");
        const row = JSON.parse(await readFile(slot, "utf8"));
        await writeFile(slot, JSON.stringify({ ...row, claimAttempt: 2 }));
      }
    }
    if (mode === "orphan") await rename(path.join(root, ".relay"), path.join(f.root, "detached"));
    if (mode === "old") {
      delete claim.taskKey;
      await writeFile(first, JSON.stringify(claim));
    }
    if (mode === "switched") {
      f.record.nativeSessionId = randomUUID(); await f.save();
    }
    const handoff = await f.lookup();
    if (mode === "old") assert.equal(handoff.autoHandoff, undefined);
    else if (mode === "switched") assert.equal(handoff.autoHandoff.recordedDelivery, "confirmed");
    else {
      assert.equal(handoff.autoHandoff.recordedDelivery, "unknown");
      assert.equal(handoff.autoHandoff.requestId, undefined);
      assert.equal(handoff.autoHandoff.reason, mode === "multiple" ? "multiple_requests" : "receipt_unconfirmed");
    }
    let calls = 0;
    const view = await coldReview(f, () => { calls++; }, { initialPrompt: f.input.initialPrompt });
    assert.equal(view.status, "blocked"); assert.equal(calls, 0);
  }
});

test("an unverified target is rejected before writing settings or sending the task", async () => {
  const f = await runnerFixture();
  const start = f.runner.startTargetSession;
  f.runner.startTargetSession = request => ({ ...start(request), terminalId: randomUUID() });
  const result = await f.run();
  assert.deepEqual(f.effects, ["stop", "start"]);
  assert.equal(result.status, "failed");
  assert.deepEqual(f.targetCalls, []);
});

test("a managed handoff stops before configuration when the target already has input", async () => {
  const f = await runnerFixture();
  f.onTargetRead = method => method === "thread/queue/list" ? { data: [{ id: randomUUID() }] } : null;
  const result = await f.run();
  assert.deepEqual(f.effects, ["stop", "start"]);
  assert.equal(result.status, "failed");
});

test("effective target settings must match before the first instruction, even after a successful apply", async () => {
  const f = await durableTask();
  const observe = f.runner.observeHandoffTarget;
  f.runner.observeHandoffTarget = async input => {
    const proof = await observe(input);
    proof.settings.model = "different-model";
    return proof;
  };
  const result = await f.run();
  assert.deepEqual(f.effects, ["stop", "start", "settings"]);
  assert.equal(result.status, "failed");
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "not_sent");
});

test("a matching message from the wrong target control cannot confirm delivery", async () => {
  const f = await durableTask();
  const original = f.runner.readbackTargetSession;
  f.runner.readbackTargetSession = () => ({ ...original(), controlId: randomUUID() });
  const result = await f.run();
  assert.equal(result.status, "unknown");
  assert.equal(result.retryable, false);
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "unknown");
});

test("no target observer means no reservation or stop, and an earlier controller cannot be reused", async () => {
  const absent = await runnerFixture();
  delete absent.runner.observeHandoffTarget;
  assert.equal((await absent.run()).reason, "target_observation_unavailable");
  assert.deepEqual(absent.effects, []);
  assert.deepEqual(await absent.journal.recover(), []);
  for (const change of [
    (target, f) => { target.nativeControl.id = f.record.nativeControl.id; },
    target => { target.requestId = randomUUID(); }, target => { target.nativeControl.runId = "missing"; },
    target => { target.nativeControl.pid = 0; }, target => { delete target.nativeControl; },
  ]) {
    const f = await runnerFixture(), start = f.runner.startTargetSession;
    f.runner.startTargetSession = request => { const target = start(request); change(target, f); return target; };
    assert.equal((await f.run()).reason, "target_unconfirmed");
    assert.deepEqual(f.effects, ["stop", "start"]);
    assert.deepEqual(f.targetCalls, []);
  }
});

test("a queue, turn, wrong directory or new activity after configuration cancels the pending message", async () => {
  for (const [method, reply] of [
    ["thread/queue/list", { data: [], nextCursor: "next" }],
    ["thread/turns/list", { data: [{ id: randomUUID() }] }],
    ["thread/turns/list", { data: [], partial: true }],
    ["thread/read", { source: "cli", status: { type: "idle" }, cwd: path.resolve("other") }],
    ["thread/read", { source: "cli", status: { type: "active" } }],
  ]) {
    const f = await durableTask();
    f.onTargetRead = name => {
      if (name !== method || !f.effects.includes("settings")) return;
      return name === "thread/read" ? { thread: { id: f.targetIdentity.sessionId, cwd: f.root, ...reply } } : reply;
    };
    assert.equal((await f.run()).status, "failed");
    assert.deepEqual(f.effects, ["stop", "start", "settings"]);
    const handoff = await f.lookup();
    assert.equal(handoff.autoHandoff.recordedDelivery, "not_sent");
    assert.equal(handoff.continuation.allowed, false);
  }
});

test("launch plans, stale samples, foreign identities and changed live policies cannot authorize a target", async () => {
  for (const change of [
    p => { p.source = "native_resolved_launch_settings"; }, p => { p.observedAt = 0; }, p => { p.observedAt += 60_000; },
    p => { p.launchIdentity = "1".repeat(64); }, p => { p.controlId = randomUUID(); }, p => { p.runId = randomUUID(); },
    p => { p.sessionId = randomUUID(); }, p => { p.terminalId = randomUUID(); }, p => { p.cwd = path.resolve("another"); },
    p => { p.settings.effort = "low"; }, p => { p.settings.sandbox = "workspace-write"; p.settings.profileId = ":workspace"; },
    p => { p.settings.approvalPolicy = "never"; }, p => { p.settings.approvalsReviewer = "auto_review"; },
    p => { p.settings.network.mode = "enabled"; }, p => { p.settings.fileSystem.fingerprint = "e".repeat(64); },
    p => { delete p.settings.approvalFingerprint; },
  ]) {
    const f = await runnerFixture(), observe = f.runner.observeHandoffTarget;
    f.runner.observeHandoffTarget = async input => { const proof = await observe(input); change(proof); return proof; };
    const result = await f.run();
    assert.equal(result.reason, "target_unconfirmed", String(change));
    assert.deepEqual(f.effects, ["stop", "start", "settings"]);
    assert.equal((await f.journal.get(result.requestId)).state, "not_sent");
  }
});

// Exercise the real control descriptor, initialization and JSON RPC client
// against a synthetic socket. No server, user home, or model is involved.
async function nativeReadbackFixture(queued = false, managedSubmit = false) {
  const f = await durableTask();
  delete f.input.initialPrompt;
  if (managedSubmit) {
    const stop = f.runner.stopSource;
    f.record.nativeControl.tuiPid = 304;
    await f.save();
    f.runner.isAlive = pid => !f.effects.includes("stop") && [302, 303, 304].includes(pid);
    f.runner.stopSource = async bound => {
      await stop(bound);
      const r = f.record;
      r.nativeControl.state = "closed";
      r.status = "exited";
      r.revision++;
      r.history.push({ event: "cli_exited", runId: r.runId, nativeSessionId: r.nativeSessionId,
        at: new Date().toISOString(), exitCode: 0, signal: null });
      await f.save();
      return true;
    };
    f.input.candidate = await f.inspect();
  }
  const { terminalId, runId, sessionId, controlId } = f.targetIdentity;
  const descriptor = { id: controlId, runId, terminalId, pid: 603, url: "ws://127.0.0.1:12345", token: "a".repeat(64) };
  const file = path.join(f.record.homeDirectory, ".bridge-native-control.json");
  await writeFile(file, JSON.stringify(descriptor));
  const calls = [], queueId = randomUUID(), itemId = randomUUID(), turnId = randomUUID();
  const live = { queued, submitted: null, opens: 0, closes: 0 };
  const reply = (method, params) => {
    if (method === "thread/queue/add") {
      f.effects.push("submit");
      live.submitted = { clientUserMessageId: params.clientUserMessageId, prompt: params.input[0].text };
      return { queuedSubmission: { id: queueId, input: params.input, clientUserMessageId: params.clientUserMessageId,
        responsesapiClientMetadata: null } };
    }
    if (!live.submitted) {
      if (method === "thread/read") return { thread: { id: sessionId, cwd: f.root, source: "cli", turns: [], status: { type: "idle" }, canAcceptDirectInput: true } };
      if (method === "thread/turns/list" || method === "thread/queue/list") return { data: [], nextCursor: null };
      throw new Error("unexpected native operation");
    }
    const { clientUserMessageId, prompt } = live.submitted;
    const content = [{ type: "text", text: prompt, text_elements: [] }];
    if (method === "thread/read") return { thread: { id: sessionId, source: "vscode", cwd: f.root, turns: [],
      preview: "PRIVATE preview", status: { type: live.queued ? "idle" : "active" }, canAcceptDirectInput: false } };
    if (method === "thread/queue/list") return { nextCursor: null,
      data: live.queued ? [{ id: queueId, clientUserMessageId, input: content, responsesapiClientMetadata: null }] : [] };
    if (method === "thread/turns/list") return { nextCursor: null, backwardsCursor: live.queued ? null : "anchor",
      data: live.queued ? [] : [{ id: turnId, status: "inProgress", itemsView: "summary", metadata: null,
        items: [{ type: "userMessage", id: itemId, clientId: clientUserMessageId, content },
          { type: "agentMessage", id: randomUUID(), text: "PRIVATE output" }] }] };
    throw new Error("unexpected native write");
  };
  class Socket extends EventTarget {
    readyState = 1;
    constructor() {
      super();
      live.opens++;
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data) {
      const { id, method, params } = JSON.parse(data);
      if (method === "initialized") return;
      const result = method === "initialize" ? {} : reply(method, params);
      if (method !== "initialize") {
        calls.push({ method, params });
        live.edit?.(method, result, calls.length);
      }
      queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ id, result }) })));
    }
    close() { live.closes++; }
  }
  const submit = f.runner.submitInitialPrompt, initial = f.runner.withLiveControl;
  f.runner.submitInitialPrompt = managedSubmit ? "managed" : request => { live.submitted = request; return submit(request); };
  const control = (row, work) => withCodexLiveControl(row, work, { WebSocketClass: Socket, timeoutMs: 1000 });
  f.runner.withLiveControl = (row, work) => live.submitted || managedSubmit && row.nativeControl.id === controlId
    ? control(row, work) : initial(row, work);
  f.runner.readbackTargetSession = "managed";
  f.runner.journalRoot = "managed";
  const review = (deps = {}) => reviewTerminalTaskHandoff(f.root, { project: f.record.project, taskId: f.claim.id },
    { readbackTargetSession: "managed", withLiveControl: control, ...deps });
  const log = createHandoffReceipts(path.join(f.root, ".runtime", "codex-handoffs", terminalId));
  return Object.assign(f, { calls, liveReply: live, review, logStore: log, file, descriptor, turnId, itemId, queueId });
}

async function sourceHook(f, hook_event_name, turn_id) {
  const { project, id: terminalId, runId, nativeSessionId: session_id } = f.record;
  await handleTerminalHook(f.root, { project, terminalId, runId }, { hook_event_name, cwd: f.root, session_id, turn_id });
  const activity = await readTerminalActivity(f.record);
  assert.equal(activity?.event, hook_event_name);
  assert.equal(Object.hasOwn(activity, "previousActivityVersion"), false);
}

test("native exit follows the owned runner through display exit, controller close and final registration", async () => {
  const f = await nativeReadbackFixture(false, true);
  const r = f.record, { project, id: terminalId, runId, nativeControl } = r;
  const alive = new Set([302]), steps = [];
  const ready = Promise.withResolvers(), finish = Promise.withResolvers();
  Object.assign(r, { status: "starting", runnerPid: null, cliPid: null, history: [], title: "Test",
    selectedChannelId: "fixture-channel", channelMode: "fixed", nativeControl: undefined });
  await f.save();
  const running = runOwnedTerminal(f.root, { project, terminalId, runId }, {
    pid: 302, baseEnv: { USERPROFILE: path.join(f.root, "profile") }, heartbeatMs: 60000, recoveryPollMs: 60000,
    replayConnection: async () => null,
    prepareChannel: async () => ({ executable: "synthetic.exe", env: {}, channel: { id: r.selectedChannelId,
      name: "Test", agentType: "codex", protocol: "responses", host: "fixture.invalid", model: "test-model" } }),
    prepareStartup: async () => ({}), installHooks: async () => {}, trustApprovalHooks: async () => {}, announce() {},
    startLiveControl: async (_, command, env) => {
      alive.add(303);
      return { command, env, public: { state: "ready", pid: 303, id: nativeControl.id, runId },
        close: async () => { steps.push("controller"); alive.delete(303); } };
    },
    runCli: async ({ onSpawn, onExit }) => {
      alive.add(304);
      await onSpawn(304);
      ready.resolve();
      await finish.promise;
      steps.push("display");
      alive.delete(304);
      await onExit();
      return { exitCode: 0, signal: null };
    },
  }).finally(() => { steps.push("runner"); alive.delete(302); });
  try {
    await Promise.race([ready.promise, running]);
    await sourceHook(f, "Stop", f.live.turnId);
    f.input.candidate = await f.inspect();
    assert.equal(f.input.candidate.eligible, true, f.input.candidate.reason);
    const revision = f.input.candidate.evidence.terminalRevision;
    f.runner.isAlive = pid => alive.has(pid);
    f.runner.stopSource = async () => {
      f.effects.push("stop");
      await sourceHook(f, "SessionEnd");
      finish.resolve();
      return (await running).exitCode === 0;
    };
    const result = await f.run();
    assert.deepEqual(steps, ["display", "controller", "runner"]);
    const after = JSON.parse((await f.snapshot())[0]);
    assert.equal(after.revision, revision + 1);
    assert.equal(after.nativeControl.state, "closed");
    assert.equal(after.history.at(-1).event, "cli_exited");
    assert.equal(result.status, "confirmed", result.reason);
    assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
    assert.equal((await f.review()).delivery, "received");
    assert.equal((await f.run()).reason, "already_requested");
    assert.equal(f.calls.filter(c => c.method === "thread/queue/add").length, 1);
    assert.equal((await f.lookup()).task.attempts, 1);
  } finally {
    finish.resolve();
    await running;
  }
});

test("native exit accepts a directly linked final hook only for the observed turn", async () => {
  for (const event of ["end", "other turn", "Interrupt", "UserPromptSubmit", "SessionEnd"]) {
    const f = await nativeReadbackFixture(false, true), stop = f.runner.stopSource;
    f.runner.stopSource = async bound => {
      if (event !== "end" && event !== "other turn") await sourceHook(f, event);
      await sourceHook(f, "SessionEnd", event === "other turn" ? randomUUID() : f.live.turnId);
      return stop(bound);
    };
    const result = await f.run();
    if (event === "end") {
      assert.equal(result.status, "confirmed", result.reason);
      assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
    } else {
      assert.equal(result.reason, "stop_unconfirmed", event);
      assert.deepEqual(f.effects, ["stop"], event);
      assert.equal(f.liveReply.submitted, null);
    }
  }
});

test("native exit requires positive evidence for each process before replacing the old window", async () => {
  for (const pid of [302, 303, 304]) {
    for (const state of [true, undefined]) {
      const f = await nativeReadbackFixture(false, true), alive = f.runner.isAlive;
      f.runner.isAlive = id => f.effects.includes("stop") && id === pid ? state : alive(id);
      const result = await f.run();
      assert.equal(result.reason, "stop_unconfirmed");
      assert.deepEqual(f.effects, ["stop"]);
      assert.equal(f.liveReply.submitted, null);
      const lookup = await f.lookup();
      assert.equal(lookup.autoHandoff.recordedDelivery, "unknown");
      assert.equal(lookup.continuation.allowed, false);
      assert.equal((await f.run()).retryable, false);
      assert.deepEqual(f.effects, ["stop"]);
    }
  }
});

test("native exit requires distinct runner, control and display PIDs before reserving", async () => {
  for (const change of [r => { delete r.nativeControl.tuiPid; }, r => { r.nativeControl.tuiPid = r.runnerPid; },
    r => { r.nativeControl.tuiPid = r.cliPid; }, r => { r.runnerPid = r.cliPid; }]) {
    const f = await nativeReadbackFixture(false, true);
    change(f.record);
    await f.save();
    f.input.candidate = await f.inspect();
    assert.equal((await f.run()).status, "blocked");
    assert.deepEqual(f.effects, []);
    assert.equal((await f.lookup()).autoHandoff, undefined);
  }
});

test("native exit rejects a stop acknowledgement without the matching clean exit", async () => {
  for (const change of [
    r => { r.status = "running"; r.revision--; r.nativeControl.state = "ready"; r.history = []; },
    r => { r.nativeControl.state = "ready"; },
    r => { r.history[0].exitCode = 1; },
    r => { r.history[0].signal = "SIGTERM"; },
    r => { r.history[0].runId = randomUUID(); },
    r => { r.history.push({ ...r.history[0] }); },
    r => { delete r.history[0].at; },
    r => { r.history[0].at = "not a date"; },
    r => { r.history[0].at = "2000-01-01T00:00:00.000Z"; },
    r => { r.requests.push({ action: "session_handoff_requested", id: "auto-handoff-" + randomUUID() }); },
    r => { r.recover = true; },
    r => { r.channelDiagnostics = true; },
    r => { r.revision++; },
    r => { r.nativeControl.id = randomUUID(); },
    r => { r.nativeControl.tuiPid++; },
    r => { r.mcpChildId = randomUUID(); },
    r => { r.selectedChannelId = "changed"; },
    r => { r.fullAccess = true; },
  ]) {
    const f = await nativeReadbackFixture(false, true), stop = f.runner.stopSource;
    f.runner.stopSource = async bound => {
      await stop(bound);
      change(f.record);
      await f.save();
      return true;
    };
    const result = await f.run();
    assert.equal(result.reason, "stop_unconfirmed", String(change));
    assert.deepEqual(f.effects, ["stop"]);
    assert.equal(f.liveReply.submitted, null);
  }
});

test("native exit cannot replace a prior history row or edit the exit after launch", async () => {
  for (const stage of ["stopSource", "applyTargetSettings"]) {
    const f = await nativeReadbackFixture(false, true), action = f.runner[stage];
    f.record.history.push({ event: "cli_started", runId: f.record.runId, at: f.activity.updatedAt });
    await f.save();
    f.input.candidate = await f.inspect();
    f.runner[stage] = async input => {
      await action(input);
      if (stage === "stopSource") f.record.history[0].runId = randomUUID();
      else f.record.history.at(-1).at = new Date(Date.now() + 1000).toISOString();
      await f.save();
      return true;
    };
    assert.equal((await f.run()).status, "failed");
    assert.deepEqual(f.effects, stage === "stopSource" ? ["stop"] : ["stop", "start", "settings"]);
  }
});

test("native exit checks the claim, mail, ownership and source before launch and again before sending", async () => {
  for (const stage of ["stopSource", "applyTargetSettings"]) {
    for (const change of [
      f => f.mail(), f => saveCheckpoint(f),
      f => { f.record.handoffOwner = "codex-relay"; return f.save(); },
      f => { f.record.manualStop = { hold: true, runId: f.record.runId, sessionId: f.record.nativeSessionId }; return f.save(); },
      f => { f.record.recordedModel = "changed"; return f.save(); },
      f => { f.record.recover = true; return f.save(); },
      f => { f.record.channelDiagnostics = true; return f.save(); },
      f => { f.record.requests.push({ action: "session_handoff_requested", id: "auto-handoff-" + randomUUID() }); return f.save(); },
      f => appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } }) + "\n"),
      f => sourceHook(f, "UserPromptSubmit"),
    ]) {
      const f = await nativeReadbackFixture(false, true), action = f.runner[stage];
      f.runner[stage] = async input => { const ok = await action(input); await change(f); return ok; };
      const result = await f.run();
      const stopped = stage === "stopSource";
      assert.equal(result.reason, stopped ? "stop_unconfirmed" : "observation_changed", String(change));
      assert.deepEqual(f.effects, stopped ? ["stop"] : ["stop", "start", "settings"]);
      assert.equal(f.liveReply.submitted, null);
      assert.equal((await f.lookup()).autoHandoff.recordedDelivery, stopped ? "unknown" : "not_sent");
      assert.equal((await f.run()).retryable, false);
    }
  }
});

test("native submit sends one standard task instruction on the verified connection and confirms it independently", async () => {
  for (const queued of [true, false]) {
    const f = await nativeReadbackFixture(queued, true);
    const before = await f.snapshot(), opens = [];
    f.liveReply.edit = () => opens.push(f.liveReply.opens);
    const result = await f.run();
    assert.equal(result.status, "confirmed", result.reason);
    assert.equal(result.review.delivery, queued ? "queued" : "received");
    assert.equal(result.review.needsReview, true);
    assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
    const preflight = ["thread/read", "thread/queue/list", "thread/turns/list", "thread/read"];
    assert.deepEqual(f.calls.map(row => row.method), [...preflight, ...preflight, "thread/queue/add",
      "thread/read", "thread/queue/list", "thread/turns/list", "thread/queue/list", "thread/read"]);
    assert.deepEqual(opens, [1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3]);
    assert.equal(f.liveReply.closes, 3);
    const add = f.calls[8].params;
    assert.equal(add.threadId, f.targetIdentity.sessionId);
    assert.equal(add.clientUserMessageId, result.clientUserMessageId);
    assert.deepEqual(Object.keys(add).sort(), ["clientUserMessageId", "input", "threadId"]);
    assert.deepEqual(add.input, [{ type: "text", text: add.input[0].text, text_elements: [] }]);
    assert.ok(add.input[0].text.includes("taskId=" + f.claim.id));
    assert.ok(add.input[0].text.includes("checkpoint=1"));
    assert.doesNotMatch(add.input[0].text, /Private local checkpoint|test-model|PRIVATE|rollout/);
    assert.doesNotMatch(JSON.stringify(await f.logStore.readReceipt(result.requestId)), /Continue project=|PRIVATE|test-model/);
    const after = await f.snapshot();
    assert.equal(JSON.parse(after[0]).nativeControl.state, "closed");
    assert.deepEqual(after.slice(1), before.slice(1));
    assert.equal((await f.run()).reason, "already_requested");
    assert.equal(f.calls.length, 14);
  }
});

test("native acceptance requires an input-ready target and complete empty pages through the last check", async () => {
  for (const [at, edit] of [
    [1, r => { r.thread.canAcceptDirectInput = false; }],
    [4, r => { r.thread.canAcceptDirectInput = null; }],
    [5, r => { delete r.thread.canAcceptDirectInput; }],
    [6, r => { delete r.nextCursor; }],
    [7, r => { delete r.nextCursor; }],
    [8, r => { r.thread.canAcceptDirectInput = false; }],
  ]) {
    const f = await nativeReadbackFixture(false, true);
    f.liveReply.edit = (_, reply, index) => { if (index === at) edit(reply); };
    const result = await f.run();
    assert.equal(result.reason, "target_unconfirmed", String(at));
    assert.deepEqual(f.effects, at <= 4 ? ["stop", "start"] : ["stop", "start", "settings"]);
    assert.equal(f.liveReply.submitted, null);
    assert.equal((await f.lookup()).continuation.allowed, false);
  }
});

test("native acceptance retains an uncertain partial add for read-only review even if new input is disabled", async () => {
  const f = await nativeReadbackFixture(false, true);
  f.liveReply.edit = (method, reply) => { if (method === "thread/queue/add") reply.partial = true; };
  const result = await f.run();
  assert.equal(result.status, "unknown");
  assert.equal((await f.review()).delivery, "received");
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "unknown");
  assert.equal((await f.run()).retryable, false);
  assert.equal(f.calls.filter(row => row.method === "thread/queue/add").length, 1);
});

test("native submit requires the managed reader and both managed logs before acquiring the source", async () => {
  for (const change of [{ readbackTargetSession: () => ({}) }, { prepareReceipt: () => true },
    { recordReceipt: () => true }, { journalRoot: path.resolve("other") }]) {
    const f = await nativeReadbackFixture(false, true);
    let entered = false;
    Object.assign(f.runner, change, { withSourceLock() { entered = true; } });
    assert.equal((await f.run()).reason, "invalid_handoff_plan");
    assert.equal(entered, false);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.calls, []);
  }
});

test("native submit does not trust a queue acknowledgement or retry an uncertain send", async () => {
  for (const change of [
    row => { row.clientUserMessageId = randomUUID(); },
    row => { row.input[0].text = "wrong"; },
    row => { row.threadId = randomUUID(); },
    row => { row.id = randomUUID(); },
    row => { delete row.id; },
    () => { throw new Error("PRIVATE transport failure"); },
  ]) {
    const f = await nativeReadbackFixture(true, true);
    f.liveReply.edit = (method, result) => { if (method === "thread/queue/add") change(result.queuedSubmission); };
    const sent = await f.run();
    assert.equal(sent.status, "unknown", String(change));
    assert.equal(sent.retryable, false);
    assert.doesNotMatch(JSON.stringify(sent), /PRIVATE|Continue project=/);
    const observed = await f.review();
    assert.equal(observed.recordedDelivery, "unknown");
    assert.equal(observed.needsReview, true);
    assert.equal((await f.run()).status, "unknown");
    assert.equal(f.calls.filter(row => row.method === "thread/queue/add").length, 1);
  }
});

test("native submit checks the current claim on the open target connection and ignores a late grant", async () => {
  const f = await nativeReadbackFixture(false, true);
  const control = f.runner.withLiveControl;
  f.runner.withLiveControl = (row, work) => control(row, async request => work(async (method, params) => {
    const answer = await request(method, params);
    if (f.liveReply.opens === 2 && f.calls.length === 8) await saveCheckpoint(f);
    return answer;
  }));
  const cancelled = await f.run();
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.reason, "observation_changed");
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "not_sent");
  assert.deepEqual(f.effects, ["stop", "start", "settings"]);

  const g = await nativeReadbackFixture(false, true);
  let late;
  const original = g.runner.withLiveControl;
  g.runner.withLiveControl = (row, work) => {
    if (row.nativeControl.id !== g.targetIdentity.controlId || !g.effects.includes("settings")) return original(row, work);
    late = () => original(row, work);
    return true;
  };
  const result = await g.run();
  assert.equal(result.status, "failed");
  assert.equal(result.stage, "submit");
  await late();
  assert.equal((await g.lookup()).autoHandoff.recordedDelivery, "not_sent");
  assert.deepEqual(g.effects, ["stop", "start", "settings"]);
  assert.equal(g.calls.length, 4);
});

test("native submit refuses duplicate host callbacks and a target that became busy", async () => {
  for (const busy of [true, false]) {
    const f = await nativeReadbackFixture(false, true);
    const control = f.runner.withLiveControl;
    f.runner.withLiveControl = (row, work) => {
      if (row.nativeControl.id !== f.targetIdentity.controlId || !f.effects.includes("settings") || f.liveReply.submitted)
        return control(row, work);
      return control(row, request => Promise.all([work(request), work(request)]));
    };
    f.liveReply.edit = (method, reply) => {
      if (busy && f.liveReply.opens === 2 && method === "thread/queue/list") reply.data.push({ id: randomUUID() });
    };
    const result = await f.run();
    assert.equal(result.status, busy ? "failed" : "confirmed", result.reason);
    assert.equal(f.calls.filter(c => c.method === "thread/queue/add").length, busy ? 0 : 1);
  }
});

test("native receipt verifies the first message by clientId and content on the launched controller", async () => {
  const f = await nativeReadbackFixture();
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  assert.equal(result.receivedTurnId, f.turnId);
  assert.equal(result.receivedItemId, f.itemId);
  assert.equal(result.review.delivery, "received");
  assert.equal(result.review.firstTurn, "inProgress");
  assert.equal(result.review.settings, "unknown");
  assert.equal(result.review.needsReview, true);
  const threadId = f.targetIdentity.sessionId;
  const metadata = { method: "thread/read", params: { threadId, includeTurns: false } };
  const queue = { method: "thread/queue/list", params: { threadId, limit: 1 } };
  assert.deepEqual(f.calls, [metadata, queue, { method: "thread/turns/list",
    params: { threadId, limit: 1, sortDirection: "asc", itemsView: "summary", deferImages: true } }, queue, metadata]);
  const stored = await f.logStore.readReceipt(result.requestId);
  assert.equal(stored.targetControlPid, f.descriptor.pid);
  const task = await f.lookup();
  assert.equal(task.autoHandoff.recordedDelivery, "confirmed");
  assert.doesNotMatch(JSON.stringify(task.autoHandoff), /targetControl|targetRun|targetSession/);
  assert.doesNotMatch(JSON.stringify([stored, result, f.calls]), /PRIVATE|Continue project=|homeDirectory|\.jsonl/);
  assert.equal(f.liveReply.opens, 1);
  assert.equal(f.liveReply.closes, 1);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
});

test("native receipt moves from queued to received in a cold review without rewriting history or resending", async () => {
  const f = await nativeReadbackFixture(true);
  const sent = await f.run();
  assert.equal(sent.status, "confirmed", sent.reason);
  assert.equal(sent.review.delivery, "queued");
  assert.equal(sent.review.firstTurn, "not_started");
  assert.equal(sent.queueId, f.queueId);
  const before = await f.snapshot(), original = await f.logStore.readReceipt(sent.requestId);
  assert.equal((await f.review()).delivery, "queued");
  f.liveReply.queued = false;
  const view = await f.review();
  assert.equal(view.delivery, "received");
  assert.equal(view.firstTurn, "inProgress");
  assert.equal(view.needsReview, true);
  assert.equal(view.settings, "unknown");
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|Continue project=|targetControl/);
  assert.deepEqual(await f.logStore.readReceipt(sent.requestId), original);
  assert.deepEqual(await f.snapshot(), before);
  assert.equal((await f.run()).reason, "already_requested");
  assert.equal(f.liveReply.opens, 3);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
});

test("conflicting live readback identities and incomplete pages stay unknown without another add", async () => {
  for (const [queued, method, change] of [
    [true, "thread/turns/list", page => { page.prevCursor = "earlier"; }],
    [false, "thread/queue/list", page => { page.prevCursor = "more"; }],
    [true, "thread/queue/list", page => { page.backwardsCursor = "more"; }],
    [true, "thread/queue/list", page => { page.data[0].threadId = randomUUID(); }],
    [false, "thread/turns/list", page => { page.data[0].threadId = randomUUID(); }],
  ]) {
    const f = await nativeReadbackFixture(queued, true);
    f.liveReply.edit = (name, page) => { if (f.liveReply.submitted && name === method) change(page); };
    const result = await f.run();
    assert.equal(result.status, "unknown", String(change));
    assert.equal(result.retryable, false);
    assert.equal((await f.review()).delivery, "unknown");
    assert.equal((await f.run()).status, "unknown");
    assert.equal(f.calls.filter(row => row.method === "thread/queue/add").length, 1);
  }
});

test("native receipt treats a queue edit, competing handoff or incomplete page as uncertain", async () => {
  const f = await nativeReadbackFixture(true);
  assert.equal((await f.run()).status, "confirmed");
  const live = f.liveReply;
  for (const change of [
    (_, row) => { row.data[0].input[0].text += "!"; },
    (_, row) => { row.data[0].clientUserMessageId = randomUUID(); },
    (_, row) => { row.data[0].id = randomUUID(); },
    (_, row) => { row.data[0].input.push({ type: "image", url: "PRIVATE" }); },
    (_, row) => { row.nextCursor = "more"; },
    (_, row) => { row.partial = true; },
    (_, row, count) => { if (count === 4) row.data = []; },
  ]) {
    f.calls.length = 0;
    live.edit = (method, row, count) => { if (method === "thread/queue/list") change(method, row, count); };
    assert.equal((await f.review()).delivery, "unknown", String(change));
  }
  live.queued = false;
  for (const change of [
    row => { row.data[0].items[0].clientId = randomUUID(); },
    row => { row.data[0].items[0].content[0].text += " "; },
    row => { row.data[0].items[0].content[0].text_elements.push({}); },
    row => { row.data[0].items.reverse(); },
    row => { row.data[0].items.push(row.data[0].items[0]); },
    row => { row.data[0].itemsView = "notLoaded"; },
    row => { row.nextCursor = "unknown"; },
    row => { row.partial = true; },
  ]) {
    live.edit = (method, row) => { if (method === "thread/turns/list") change(row); };
    assert.equal((await f.review()).delivery, "unknown", String(change));
  }
  live.edit = (method, row) => { if (method === "thread/read") row.thread.forkedFromId = randomUUID(); };
  assert.equal((await f.review()).delivery, "unknown");
  assert.equal(live.closes, live.opens);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
});

test("native receipt refuses a changed target process or control file before connecting and preserves older receipts", async () => {
  const f = await nativeReadbackFixture();
  const result = await f.run();
  assert.equal(result.status, "confirmed");
  for (const change of [{ pid: 604 }, { id: randomUUID() }, { runId: randomUUID() }, { terminalId: randomUUID() }]) {
    await writeFile(f.file, JSON.stringify({ ...f.descriptor, ...change }));
    assert.equal((await f.review()).delivery, "unknown");
  }
  await writeFile(f.file, JSON.stringify(f.descriptor));
  assert.equal((await f.review({ withLiveControl: undefined })).status, "blocked");
  const folder = path.join(f.root, ".runtime", "codex-handoffs", f.record.id, ".relay-details", f.record.nativeSessionId);
  for (const slot of ["3", "4", "5", "6"]) {
    const file = path.join(folder, slot, "receipt.json");
    const row = JSON.parse(await readFile(file, "utf8"));
    delete row.targetControlPid;
    await writeFile(file, JSON.stringify(row));
    if (slot === "3") assert.equal((await f.lookup()).autoHandoff.reason, "receipt_unconfirmed");
  }
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "confirmed");
  assert.equal((await f.review()).status, "blocked");
  assert.equal(f.liveReply.opens, 1);
});

test("native receipt can reconcile a lost acknowledgement without a second send and suppress a cancelled review", async () => {
  const f = await nativeReadbackFixture();
  const submit = f.runner.submitInitialPrompt;
  f.runner.submitInitialPrompt = input => { submit(input); return false; };
  const sent = await f.run();
  assert.equal(sent.status, "unknown");
  assert.equal(f.liveReply.opens, 0);
  assert.equal((await f.review({ signal: AbortSignal.abort() })).status, "blocked");
  assert.equal(f.liveReply.opens, 0);
  const control = new AbortController();
  f.liveReply.edit = () => control.abort();
  assert.equal((await f.review({ signal: control.signal })).status, "blocked");
  assert.deepEqual(f.calls.map(row => row.method), ["thread/read"]);
  f.liveReply.edit = undefined;
  const observed = await f.review();
  assert.equal(observed.delivery, "received");
  assert.equal(observed.recordedDelivery, "unknown");
  assert.equal(observed.needsReview, true);
  assert.equal((await f.logStore.readReceipt(sent.requestId)).status, "unknown");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit"]);
});

test("native receipt preserves cancellation before stop, before sending, and after submitting", async () => {
  for (const stage of ["start", "reservation", "settings", "submit", "read"]) {
    const f = await runnerFixture(), controller = new AbortController();
    f.runner.signal = controller.signal;
    if (stage === "start") controller.abort();
    if (stage === "reservation") f.onReserve = () => controller.abort();
    if (stage === "settings") f.runner.applyTargetSettings = () => {
      f.effects.push("settings");
      controller.abort();
      return true;
    };
    let adapterSignal;
    if (stage === "submit" || stage === "read") {
      f.runner[stage === "submit" ? "submitInitialPrompt" : "readbackTargetSession"] = ({ signal }) => {
        f.effects.push(stage);
        adapterSignal = signal;
        controller.abort();
        return new Promise(() => {});
      };
    }
    const result = await f.run();
    assert.equal(result.reason, "handoff_cancelled", stage);
    if (adapterSignal) assert.equal(adapterSignal.aborted, true);
    assert.equal(result.status, stage === "start" ? "blocked" : ["submit", "read"].includes(stage) ? "unknown" : "failed");
    const count = { start: 0, reservation: 0, settings: 3, submit: 4, read: 5 }[stage];
    assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"].slice(0, count));
    delete f.runner.signal;
    if (stage !== "start") {
      assert.notEqual((await f.run()).status, "confirmed");
      assert.equal(f.effects.length, count);
    }
  }
});

test("delivery, cold readback and effective first turn settings bind the same target without persisting the settings", async () => {
  const f = await durableTask(), original = f.runner.readbackTargetSession;
  const adapters = [];
  for (const key of ["applyTargetSettings", "submitInitialPrompt"]) {
    const run = f.runner[key];
    f.runner[key] = input => { adapters.push(input.target); return run(input); };
  }
  let sourceSettings;
  const start = f.runner.startTargetSession;
  f.runner.startTargetSession = input => {
    sourceSettings = structuredClone(input.settings);
    for (const key of Object.keys(sourceSettings.sources)) sourceSettings.sources[key] = "owned_live_effective_settings";
    return start(input);
  };
  f.runner.readbackTargetSession = input => {
    adapters.push(input.target);
    const view = original();
    view.firstTurn.effectiveSettings = { ...f.targetIdentity, turnId: view.firstTurn.id, settings: structuredClone(sourceSettings) };
    return view;
  };
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  assert.equal(result.review.settings, "matched");
  assert.equal(result.review.needsReview, false);
  assert.deepEqual(adapters, [f.targetIdentity, f.targetIdentity, f.targetIdentity]);
  const sequence = ["thread/read", "thread/queue/list", "thread/turns/list", "thread/read"];
  assert.deepEqual(f.targetCalls, [...sequence, ...sequence]);
  const saved = await createHandoffReceipts(f.runner.journalRoot).readReceipt(result.requestId);
  assert.equal(saved.targetRunId, f.targetIdentity.runId);
  assert.equal(saved.targetControlId, f.targetIdentity.controlId);
  assert.doesNotMatch(JSON.stringify(saved), /test-model|fingerprint|launchIdentity|homeDirectory|controlToken|Private test/);
  assert.doesNotMatch(JSON.stringify((await f.lookup()).autoHandoff), /targetControlId|targetRunId|targetSessionId/);
  const source = { terminalId: f.record.id, runId: f.record.runId, sessionId: f.record.nativeSessionId,
    turnId: f.live.turnId, settings: sourceSettings };
  const review = (view, sourceSnapshot = source) => coldReview(f, ({ target }) => {
    assert.deepEqual(target, f.targetIdentity);
    return view;
  }, { sourceSnapshot, initialPrompt: f.input.initialPrompt });
  assert.equal((await review(f.target())).settings, "matched");
  assert.equal((await review(f.target(), { ...source, runId: randomUUID() })).settings, "unknown");
  for (const key of ["controlId", "runId", "terminalId"]) {
    const stale = structuredClone(f.target());
    stale[key] = randomUUID();
    assert.equal((await review(stale)).delivery, "unknown");
    const foreign = structuredClone(f.target());
    foreign.firstTurn.effectiveSettings[key] = randomUUID();
    const receipt = await review(foreign);
    assert.equal(receipt.delivery, "received");
    assert.equal(receipt.settings, "unknown");
    assert.equal(receipt.needsReview, true);
  }
  const changed = structuredClone(f.target());
  changed.firstTurn.effectiveSettings.settings.effort = "low";
  const mismatch = await review(changed);
  assert.equal(mismatch.delivery, "received");
  assert.equal(mismatch.settings, "mismatch");
  assert.equal(mismatch.needsReview, true);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("changing or removing the control binding in a later durable slot prevents cold readback", async () => {
  for (const tamper of [row => { row.targetRunId = randomUUID(); },
    row => { delete row.targetControlId; }, row => { delete row.targetControlId; delete row.targetRunId; }]) {
    const f = await durableTask();
    const sent = await f.run();
    assert.equal(sent.status, "confirmed");
    const slot = path.join(f.runner.journalRoot, ".relay-details", f.record.nativeSessionId, "4", "receipt.json");
    const row = JSON.parse(await readFile(slot, "utf8"));
    tamper(row);
    await writeFile(slot, JSON.stringify(row));
    let reads = 0;
    const view = await coldReview(f, () => { reads++; return f.target(); }, { initialPrompt: f.input.initialPrompt });
    assert.equal(view.status, "blocked");
    assert.equal(reads, 0);
    assert.equal((await f.lookup()).autoHandoff.reason, "receipt_unconfirmed");
  }
});

test("managed handoff carries a live claim through discovery, reservation and native delivery exactly once", async () => {
  const f = await runnerFixture(), before = await f.snapshot();
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  assert.equal(result.review.needsReview, true, "the target has not proved its effective settings");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
  assert.equal(f.controls.length, 4);
  for (const row of f.receipts) {
    assert.equal(row.claimId, f.claim.id); assert.equal(row.claimAttempt, 1);
    assert.equal(row.claimRevision, f.claim.revision); assert.equal(row.claimStartedAt, f.claim.execution.startedAt);
  }
  assert.doesNotMatch(JSON.stringify([f.receipts, f.input.candidate]), /Private test handoff|test-model|homeDirectory|fileSystem|\.jsonl/);
  assert.equal((await f.run()).reason, "already_requested");
  assert.equal(f.effects.length, 5);
  assert.deepEqual(await f.snapshot(), before);
});

test("managed handoff defaults to durable receipts in its own journal root and reopens without another submit", async () => {
  const f = await runnerFixture(), { journalRoot } = f.runner;
  delete f.runner.prepareReceipt;
  delete f.runner.recordReceipt;
  const native = f.runner.readbackTargetSession;
  let first;
  f.runner.readbackTargetSession = () => first ??= native();
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  const stored = await createHandoffReceipts(journalRoot).readReceipt(result.requestId);
  assert.equal(stored.proof, "first_message"); assert.equal(stored.receivedItemId, result.receivedItemId);
  assert.equal(stored.claimId, f.claim.id); assert.equal(stored.claimAttempt, 1);
  assert.equal(stored.claimRevision, f.claim.revision);
  const { candidate, initialPrompt } = f.input;
  const view = await reviewCodexHandoff({ journalRoot, readbackTargetSession: () => first },
    { expected: candidate.evidence, initialPrompt });
  assert.equal(view.delivery, "received"); assert.equal(view.recordedDelivery, "confirmed");
  assert.equal(view.settings, "unknown");
  assert.deepEqual(await createHandoffReceipts(journalRoot).readReceipt(result.requestId), stored);
  assert.equal((await f.run()).reason, "already_requested");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("managed handoff rejects a partial storage override and missing explicit storage", async () => {
  for (const key of ["journalRoot", "prepareReceipt", "recordReceipt"]) {
    const f = await runnerFixture();
    delete f.runner[key];
    assert.equal((await f.run()).status, "blocked");
    assert.deepEqual(f.effects, []); assert.deepEqual(await f.journal.recover(), []);
  }
});

test("managed handoff never reserves for stale discovery, missing adapters, or changed permissions", async () => {
  for (const change of [
    f => { delete f.input.enabled; }, f => { delete f.runner.withSourceLock; }, f => { delete f.runner.withLiveControl; },
    f => { delete f.runner.observeHandoffLaunch; }, f => { f.input.candidate.request.expectedClaim.attempts++; },
    f => { f.input.candidate.evidence.claimRevision++; }, f => f.mail(), f => f.finish(),
    f => { const original = f.runner.observeHandoffLaunch; f.runner.observeHandoffLaunch = async (...args) => {
      const proof = await original(...args); proof.target.settings.network.mode = "enabled"; return proof;
    }; },
  ]) {
    const f = await runnerFixture();
    await change(f);
    const before = await f.snapshot(), result = await f.run();
    assert.equal(result.status, "blocked", result.reason);
    assert.deepEqual(f.receipts, []); assert.deepEqual(f.effects, []);
    assert.deepEqual(await f.journal.recover(), []);
    assert.deepEqual(await f.snapshot(), before);
  }
});

test("managed handoff preserves the old window when mail, task, threshold, launch identity or approval changes after reservation", async () => {
  for (const change of [
    f => f.mail(), f => f.finish(), f => { f.live.queue.push({ id: randomUUID() }); },
    f => { f.activity.approval = { id: randomUUID(), sessionId: f.record.nativeSessionId, state: "pending",
      expiresAt: new Date(Date.now() + 60_000).toISOString() }; return f.saveActivity(); },
    f => { f.record.handoffSettings.maxTurns = 6; return f.save(); },
    f => { f.record.recover = true; return f.save(); },
    f => { f.record.channelDiagnostics = true; return f.save(); },
    f => { f.record.requests.push({ action: "session_handoff_requested", id: "auto-handoff-" + randomUUID() }); return f.save(); },
    f => { f.record.handoffOwner = "codex-relay"; return f.save(); },
    f => { f.record.manualStop = { hold: true, runId: f.record.runId, sessionId: f.record.nativeSessionId }; return f.save(); },
    f => appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } }) + "\n"),
    f => { const original = f.runner.observeHandoffLaunch; f.runner.observeHandoffLaunch = async (...args) => {
      const proof = await original(...args);
      proof.candidate.identity = proof.target.launchIdentity = "e".repeat(64); return proof;
    }; },
  ]) {
    const f = await runnerFixture();
    let changed;
    f.onReserve = async () => { await change(f); changed = await f.snapshot(); };
    const result = await f.run();
    assert.equal(result.status, "failed", String(change) + ": " + result.reason);
    assert.equal(result.stage, "stop_source");
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.receipts.at(-1).status, "failed");
    assert.equal((await f.journal.recover())[0].outcome, "not_sent");
    assert.deepEqual(await f.snapshot(), changed);
  }
});

test("mail while publishing submitting or waking stops the next native effect", async () => {
  for (const [slot, effects] of [[2, []], [3, ["stop"]]]) {
    const f = await nativeReadbackFixture(false, true);
    const destination = path.join(f.root, ".runtime", "codex-handoffs", f.record.id, ".relay", String(slot));
    const rename = fs.rename;
    let changed = false;
    // Inject at the real compact journal boundary, not the earlier detailed write.
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (to === destination) { await f.mail(); changed = true; }
    };
    syncBuiltinESMExports();
    try {
      const result = await f.run();
      assert.equal(changed, true);
      assert.equal(result.status, "failed");
      assert.equal(result.retryable, false);
      assert.deepEqual(f.effects, effects);
      assert.equal((await f.run()).retryable, false);
      assert.deepEqual(f.effects, effects);
    } finally {
      fs.rename = rename;
      syncBuiltinESMExports();
    }
  }
});

test("the final registry fence rejects a manual stop injected during the last activity read", async () => {
  const f = await durableTask();
  let changed = false;
  f.runner.readActivity = async (record, deps) => {
    const activity = await readTerminalActivity(record, deps);
    if (f.effects.includes("settings")) {
      record.manualStop = { runId: record.runId, sessionId: record.nativeSessionId, hold: true };
      f.record.manualStop = record.manualStop;
      await f.save();
      changed = true;
    }
    return activity;
  };
  const result = await f.run();
  assert.equal(changed, true);
  assert.equal(result.reason, "observation_changed");
  assert.deepEqual(f.effects, ["stop", "start", "settings"]);
  assert.equal((await f.lookup()).autoHandoff.recordedDelivery, "not_sent");
});

test("registry checks never hold the terminal I/O lock across native effects", async () => {
  const f = await runnerFixture();
  const lock = path.join(f.root, ".runtime", "terminals", f.record.project, ".lock");
  for (const key of ["stopSource", "startTargetSession", "applyTargetSettings", "submitInitialPrompt", "readbackTargetSession"]) {
    const native = f.runner[key];
    f.runner[key] = input => { assert.equal(existsSync(lock), false, key); return native(input); };
  }
  assert.equal((await f.run()).status, "confirmed");
});

test("changes after stopping the source cancel the first dispatch without claiming the target executed anything", async () => {
  for (const change of [
    f => { f.record.handoffOwner = null; return f.save(); },
    f => saveCheckpoint(f), f => f.mail(), f => f.finish(),
    f => addTaskInstruction(f.root, { project: f.record.project, taskId: f.claim.id, expectedRevision: f.claim.revision,
      requestId: randomUUID(), body: "New private direction", preserveAttemptBudget: true }),
    f => { f.record.manualStop = { hold: true, runId: f.record.runId, sessionId: f.record.nativeSessionId }; return f.save(); },
    f => { f.record.handoffOwner = "codex-relay"; return f.save(); },
    f => { f.record.runId = randomUUID(); return f.save(); },
    f => { f.activity.phase = "working"; return f.saveActivity(); },
  ]) {
    const f = await durableTask(), apply = f.runner.applyTargetSettings;
    const journal = createCodexRelayJournal(f.runner.journalRoot);
    f.runner.applyTargetSettings = async input => { const ok = apply(input); await change(f); return ok; };
    const result = await f.run();
    assert.deepEqual(f.effects, ["stop", "start", "settings"], String(change));
    assert.equal(result.status, "failed");
    assert.equal(result.stage, "submit");
    assert.equal(result.retryable, false);
    assert.equal((await journal.get(result.requestId)).state, "not_sent");
    let reads = 0;
    const view = await reviewCodexHandoff({ journalRoot: f.runner.journalRoot, readbackTargetSession: () => { reads++; } },
      { expected: f.input.candidate.evidence, initialPrompt: f.input.initialPrompt });
    assert.equal(view.delivery, "not_sent");
    assert.equal(view.firstTurn, "unknown");
    assert.equal(view.needsReview, true);
    assert.equal(reads, 0);
    assert.equal((await f.run()).reason, "already_requested");
  }
});

test("a checkpoint written after the submit reservation still prevents the actual sender from running", async () => {
  const f = await durableTask(), receipts = createHandoffReceipts(f.runner.journalRoot);
  f.runner.prepareReceipt = receipts.prepareReceipt;
  f.runner.recordReceipt = async receipt => {
    const saved = await receipts.recordReceipt(receipt);
    if (receipt.stage === "submit" && receipt.status === "in_progress") await saveCheckpoint(f);
    return saved;
  };
  assert.equal((await f.run()).status, "failed");
  assert.deepEqual(f.effects, ["stop", "start", "settings"]);
  const view = await f.lookup();
  assert.equal(view.autoHandoff.recordedDelivery, "not_sent");
  assert.equal(view.autoHandoff.reason, "checkpoint_changed");
  assert.equal(view.continuation.allowed, false, "the target was already opened");
  assert.equal(view.checkpoint.sequence, 2);
  assert.equal(view.task.attempts, 1);
});

test("a clean source exit and an unrelated project message leave the pending delivery valid", async () => {
  const f = await durableTask();
  const stop = f.runner.stopSource;
  f.runner.stopSource = async bound => {
    const ok = stop(bound);
    f.record.status = "exited"; f.record.revision++;
    f.record.history.push({ event: "cli_exited", runId: bound.runId, nativeSessionId: bound.sessionId,
      at: new Date().toISOString(), exitCode: 0, signal: null });
    await f.save();
    await sendMessage(f.root, { project: f.record.project, fromAgentId: "sender", toAgentId: "another", body: "Other work" });
    return ok;
  };
  const result = await f.run();
  assert.equal(result.status, "confirmed", result.reason);
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("managed handoff observes mail and native input arriving while the launcher checks settings", async () => {
  for (const change of [f => f.mail(), f => { f.live.queue.push({ id: randomUUID() }); }]) {
    const f = await runnerFixture(), observe = f.runner.observeHandoffLaunch;
    let checks = 0;
    f.runner.observeHandoffLaunch = async (...args) => {
      const launch = await observe(...args);
      if (++checks === 2) await change(f);
      return launch;
    };
    const result = await f.run();
    assert.equal(checks, 2);
    assert.equal(result.status, "failed");
    assert.deepEqual(f.effects, []);
    assert.equal((await f.journal.recover())[0].outcome, "not_sent");
  }
});

test("only a persisted receipt permits the managed runner to stop the source", async () => {
  const f = await runnerFixture(), key = "message:" + (await f.mail()).id;
  const id = randomUUID(), clientId = randomUUID();
  const receipt = { state: "queued", receiptProtocol: "native_client_id", eventKeys: [key], clientUserMessageId: clientId };
  f.record.codexInbox = { sessionId: f.record.nativeSessionId, runId: f.record.runId,
    deliveries: { [key]: "queued" }, receipts: { [clientId]: receipt } };
  f.live.items.push({ type: "userMessage", clientId, id });
  await f.save();
  f.input.candidate = await f.inspect();
  assert.equal(f.input.candidate.eligible, true);
  const before = await f.snapshot();
  assert.equal((await f.run()).status, "blocked");
  assert.deepEqual(await f.snapshot(), before);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(await f.journal.recover(), []);
  Object.assign(receipt, { state: "received", receivedTurnId: f.live.turnId, receivedItemId: id });
  await f.save();
  assert.equal((await f.run()).status, "confirmed");
  assert.deepEqual(f.effects, ["stop", "start", "settings", "submit", "read"]);
});

test("managed handoff never submits to a different launch", async () => {
  const f = await runnerFixture(), start = f.runner.startTargetSession;
  f.runner.startTargetSession = request => ({ ...start(request), launchIdentity: "f".repeat(64) });
  assert.equal((await f.run()).reason, "start_unconfirmed");
  assert.deepEqual(f.effects, ["stop", "start"]);
  assert.equal((await f.journal.recover())[0].needsReview, true);
});

test("disabled, invalid, idle below threshold, detached and stale windows avoid live reads", async () => {
  const f = await fixture();
  for (const [settings, reason] of [[undefined, "thresholds_disabled"], [{ maxTurns: 2 }, "thresholds_invalid"],
    [{ maxTurns: 6 }, "below_threshold"]]) {
    f.record.handoffSettings = settings;
    await f.save();
    assert.equal((await f.inspect()).reason, reason);
  }
  f.record.handoffSettings = { maxTurns: 5 };
  f.record.lastHeartbeatAt = "2000-01-01T00:00:00.000Z";
  await f.save();
  assert.equal((await f.inspect()).reason, "terminal_unavailable");
  f.record.lastHeartbeatAt = f.activity.updatedAt;
  f.record.homeDirectory = f.root;
  await f.save();
  await f.saveActivity();
  assert.equal((await f.inspect()).reason, "metrics_unconfirmed");
  assert.equal(f.controls.length, 0);
});

test("manual diagnostics show saved turns and last input tokens with thresholds and native control off", async () => {
  const f = await fixture();
  delete f.record.handoffSettings;
  f.record.nativeControlEnabled = false;
  await f.save();
  const turn_id = randomUUID();
  await appendFile(f.log, [
    { type: "task_started", turn_id },
    { type: "token_count", turn_id, info: { last_token_usage: { input_tokens: 21_042 }, total_token_usage: { input_tokens: 100_000 } } },
    { type: "task_complete", turn_id },
  ].map(payload => JSON.stringify({ type: "event_msg", payload })).join("\n") + "\n");
  const before = await f.snapshot();
  assert.deepEqual(await f.diagnose({ expectedRunId: f.record.runId, expectedSessionId: f.record.nativeSessionId }), {
    eligible: false, reason: "thresholds_disabled", thresholds: { maxTurns: null, maxInputTokens: null },
    metrics: { turns: 6, turnsConfidence: "verified", lastInputTokens: 21_042, reason: null },
  });
  assert.deepEqual(f.controls, []);
  assert.deepEqual(await f.snapshot(), before);
});

test("manual diagnostics show confirmed turns during work and distinguish unavailable metrics from zero", async () => {
  const f = await fixture();
  f.activity.phase = "working";
  await f.saveActivity();
  await appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } }) + "\n");
  assert.deepEqual(await f.diagnose(), { eligible: false, reason: "not_idle", thresholds: { maxTurns: 5, maxInputTokens: null },
    metrics: { turns: 5, turnsConfidence: "verified", lastInputTokens: null, reason: "turn_in_progress" } });
  f.activity.phase = "idle";
  await f.saveActivity();
  f.record.cwd = path.join(f.root, "another-workspace");
  await f.save();
  assert.deepEqual(await f.diagnose(), { eligible: false, reason: "metrics_unconfirmed", thresholds: { maxTurns: 5, maxInputTokens: null },
    metrics: { turns: null, turnsConfidence: null, lastInputTokens: null, reason: "session_unavailable" } });
  assert.deepEqual(f.controls, []);
});

test("manual diagnostics explain missing token evidence and use the existing candidate check when thresholds match", async () => {
  const f = await fixture();
  f.record.handoffSettings = { maxInputTokens: 20_000 };
  await f.save();
  assert.deepEqual(await f.diagnose(), { eligible: false, reason: "token_usage_unavailable", thresholds: { maxTurns: null, maxInputTokens: 20_000 },
    metrics: { turns: 5, turnsConfidence: "verified", lastInputTokens: null, reason: null } });
  assert.deepEqual(f.controls, []);
  f.record.handoffSettings.maxTurns = 5;
  await f.save();
  const before = await f.snapshot();
  assert.deepEqual(await f.diagnose(), { eligible: true, reason: "turn_threshold", thresholds: { maxTurns: 5, maxInputTokens: 20_000 },
    metrics: { turns: 5, turnsConfidence: "verified", lastInputTokens: null, reason: null } });
  assert.deepEqual(f.controls, [f.record.nativeControl.id]);
  assert.deepEqual(await f.snapshot(), before);
});

test("manual diagnostics refuse old cards and a session that changes during validation", async () => {
  const f = await fixture();
  await assert.rejects(f.diagnose({ expectedRunId: randomUUID() }), { code: "terminal_changed" });
  await assert.rejects(f.diagnose({ expectedSessionId: null }), { code: "terminal_changed" });
  await assert.rejects(f.diagnose({ expectedSessionId: "not-a-session-id" }), { code: "invalid_request" });
  assert.deepEqual(f.controls, []);
  f.live.duringRead = async () => {
    f.record.nativeSessionId = randomUUID();
    await f.save();
  };
  await assert.rejects(f.diagnose({ expectedSessionId: f.record.nativeSessionId }), { code: "terminal_changed" });
});

test("handoff diagnostics project only known statuses and safe numeric fields", () => {
  const privateValue = "PRIVATE_VALUE";
  assert.deepEqual(projectTerminalAutoHandoffDiagnostics({ eligible: true, reason: privateValue,
    request: { message: privateValue }, evidence: { sessionId: privateValue },
    thresholds: { maxTurns: 5, maxInputTokens: privateValue, token: privateValue },
    metrics: { turns: 5, lastInputTokens: 1, reason: privateValue, file: privateValue } }),
  { eligible: false, reason: "diagnostics_unavailable", thresholds: { maxTurns: 5, maxInputTokens: null },
    metrics: { turns: null, turnsConfidence: null, lastInputTokens: null, reason: "rollout_unavailable" } });
});

test("the selected owner and incomplete or legacy totals stay observational without a live read", async () => {
  const f = await fixture();
  f.record.handoffOwner = "codex-relay";
  await f.save();
  assert.equal((await f.inspect()).reason, "external_handoff");
  assert.equal((await f.diagnose()).reason, "external_handoff");
  delete f.record.handoffOwner;
  await f.save();
  await appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: randomUUID() } }) + "\n");
  const estimated = await f.diagnose();
  assert.equal(estimated.reason, "metrics_unconfirmed");
  assert.equal(estimated.metrics.turnsConfidence, "estimated");
  assert.equal(estimated.metrics.turns, 6);
  assert.deepEqual(projectTerminalAutoHandoffDiagnostics(estimated), estimated);
  await appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "thread_rolled_back" } }) + "\n"
    + JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: randomUUID() } }) + "\n");
  const incomplete = await f.diagnose();
  assert.equal(incomplete.metrics.turnsConfidence, "incomplete");
  assert.equal(incomplete.metrics.turns, null);
  assert.equal(incomplete.eligible, false);
  assert.deepEqual(projectTerminalAutoHandoffDiagnostics(incomplete), incomplete);
  assert.deepEqual(f.controls, []);
});

test("keeps a real workflow claim and its attempt without claiming again", async () => {
  const f = await fixture(), { project, agentId, id, runId, runnerPid, cliPid } = f.record;
  const task = await createTask(f.root, { project, kind: "implementation", title: "Fixture", goal: "Local test", targetAgentId: agentId });
  const claimed = await claimTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, agentId },
    { terminalRun: { agentType: "codex", terminalId: id, runId, runnerPid, workerPid: cliPid } });
  const plan = await f.inspect();
  assert.equal(plan.eligible, true, plan.reason);
  assert.deepEqual(plan.request.expectedClaim, { id: task.id, attempts: 1 });
  assert.equal(plan.evidence.claimStartedAt, claimed.execution.startedAt);
});

test("a completed launch task needs a later completed native turn to hand off without a claim", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T04:05:06Z") });
  const f = await fixture(), { project, agentId, id, runId, runnerPid, cliPid } = f.record;
  const terminalRun = { agentId, agentType: "codex", terminalId: id, runId, runnerPid, workerPid: cliPid };
  const task = await createTask(f.root, { project, kind: "implementation", title: "Launch task", goal: "Local test", targetAgentId: agentId });
  f.record.launchTaskId = task.id;
  await f.save();
  const claimed = await claimTask(f.root, { project, taskId: task.id, expectedRevision: task.revision, agentId }, { terminalRun });
  const active = await f.inspect();
  assert.deepEqual(active.request?.expectedClaim, { id: task.id, attempts: 1 }, active.reason);

  t.mock.timers.tick(1000);
  const { task: completed } = await updateTask(f.root, { project, taskId: task.id, expectedRevision: claimed.revision,
    agentId, status: "completed", summary: "Fixture result" }, { terminalRun });
  assert.equal(completed.status, "completed");
  assert.equal(completed.run, null);
  const outcomeSeconds = Date.parse(completed.outcomeAt) / 1000;
  assert.ok(Number.isSafeInteger(outcomeSeconds));
  t.mock.timers.tick(4000);

  // The task's own turn can finish after submitting the result.
  Object.assign(f.live, { startedAt: outcomeSeconds - 1, completedAt: outcomeSeconds + 1 });
  assert.equal((await f.inspect()).reason, "bound_task_inactive");

  const turnId = randomUUID();
  const appendTurnEvent = type => appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type, turn_id: turnId } }) + "\n");
  await appendTurnEvent("task_started");
  assert.equal((await f.inspect()).reason, "metrics_unconfirmed");
  await appendTurnEvent("task_complete");
  Object.assign(f.live, { turnId, startedAt: outcomeSeconds + 2, completedAt: outcomeSeconds + 3 });
  const plan = await f.inspect();
  assert.equal(plan.eligible, true, plan.reason);
  assert.equal(plan.request.expectedClaim, null);
  assert.equal(plan.evidence.turnId, turnId);
});

test("new and retrying mail blocks, queued mail needs exact native receipts, multiple IDs share a single summary read", async () => {
  const f = await fixture();
  const keys = ["message:" + (await f.mail()).id, "message:" + (await f.mail()).id];
  assert.equal((await f.inspect()).reason, "queue_pending");
  const inbox = f.record.codexInbox = { sessionId: f.record.nativeSessionId, runId: f.record.runId,
    receipts: {}, deliveries: { [keys[0]]: "not_sent", [keys[1]]: "not_sent" }, retryAt: "2099-01-01T00:00:00.000Z" };
  await f.save();
  assert.equal((await f.inspect()).reason, "queue_pending");
  assert.equal(f.controls.length, 0);
  for (const key of keys) {
    const clientId = randomUUID();
    inbox.deliveries[key] = "queued";
    inbox.receipts[clientId] = { clientUserMessageId: clientId, eventKeys: [key], state: "queued", receiptProtocol: "native_client_id" };
    f.live.items.push({ type: "userMessage", clientId, id: randomUUID() });
  }
  await f.save();
  const before = await f.snapshot();
  const plan = await f.inspect();
  assert.equal(plan.eligible, true, plan.reason);
  assert.equal(f.controls.length, 1);
  assert.equal(f.calls.filter(([, params]) => params.itemsView === "summary").length, 1);
  assert.deepEqual(await f.snapshot(), before);
  assert.ok(!JSON.stringify(plan).includes("private fixture message"));
  f.live.items.pop();
  assert.equal((await f.inspect()).reason, "queue_pending");
  inbox.sessionId = randomUUID();
  await f.save();
  assert.equal((await f.inspect()).reason, "queue_pending");
});

test("a disabled recovery guard can reconcile a queued retry on a later turn without sending or saving", async () => {
  const f = await fixture(), clientId = randomUUID();
  const lastAttempt = { clientUserMessageId: clientId, state: "queued", receiptProtocol: "native_client_id", turnId: randomUUID() };
  f.record.recover = false;
  f.record.codexRecovery = { runId: f.record.runId, sessionId: f.record.nativeSessionId, state: "waiting_for_turn", lastAttempt };
  await f.save();
  const before = await f.snapshot();
  assert.equal((await f.inspect()).reason, "queue_pending");
  f.live.items.push({ type: "userMessage", id: randomUUID(), clientId });
  assert.equal((await f.inspect()).eligible, true);
  assert.deepEqual(await f.snapshot(), before);
  assert.ok(!f.calls.some(([method]) => method === "thread/queue/add"));
  for (const changes of [{ turnId: f.live.turnId }, { state: "unconfirmed" }, { receiptProtocol: "legacy" }]) {
    f.record.codexRecovery.lastAttempt = { ...lastAttempt, ...changes };
    await f.save();
    assert.equal((await f.inspect()).reason, "queue_pending");
  }
  f.record.codexRecovery.lastAttempt = lastAttempt;
  f.record.codexRecovery.sessionId = randomUUID();
  await f.save();
  assert.equal((await f.inspect()).reason, "queue_pending");
});

test("native queue, mismatched completion and disconnected control cannot qualify", async () => {
  const f = await fixture();
  f.live.queue.push({ id: randomUUID() });
  assert.equal((await f.inspect()).reason, "queue_pending");
  f.live.queue.length = 0;
  f.live.turnId = randomUUID();
  assert.equal((await f.inspect()).reason, "metrics_changed");
  f.deps.withLiveControl = async () => { throw new Error("private error"); };
  assert.deepEqual(await f.inspect(), { eligible: false, reason: "native_unconfirmed" });
});

test("workflow, same-time hook, rollout, inbox and manual stop changes invalidate the observation", async () => {
  for (const change of [
    f => f.mail(),
    f => { f.activity.event = "Interrupt"; return f.saveActivity(); },
    f => appendFile(f.log, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: randomUUID() } }) + "\n"),
    f => { f.record.codexInbox = { deliveries: { mail: "unconfirmed" } }; return f.save(); },
    f => { f.record.manualStop = { runId: f.record.runId, sessionId: f.record.nativeSessionId, hold: true }; return f.save(); },
    f => { f.record.handoffOwner = "codex-relay"; return f.save(); },
  ]) {
    const f = await fixture();
    f.live.duringRead = () => change(f);
    assert.equal((await f.inspect()).reason, "observation_changed");
  }
});
