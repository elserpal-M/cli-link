import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import fs, { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  claimTerminalTask, updateTerminalTask, createTerminal, listTerminals, listTerminalSessions, openTerminal, configureTerminal, configureTerminalHandoffOwner, manageTerminalSession, terminalConnectionInfo, queueScheduledTerminalMessage,
  saveTerminalTaskCheckpoint, receiveTerminalTaskInstructions, acknowledgeTerminalMessage,
  readWindowsProcessStartTimes, readTerminalDelivery, readTerminalSessionHandoff, readFailedTaskTarget, configureTerminalRecovery, deliverCodexRecovery, deliverCodexInbox,
  nativeWindowCommand, nativeWindowFocusCommand, nativeCliCommand, launchNativeWindow, readWindowsTerminalDefaultProfile, runNativeCli, runOwnedTerminal,
} from "../src/terminals.mjs";
import { createTask, claimTask, updateTask, getTask, getTaskHandoff, queueTaskContinuation, registerAgent, recommendAgent, heartbeatAgent, saveTaskCheckpoint, readMessages, addTaskInstruction, receiveTaskInstructions, resumeTerminalTaskRun, withProjectLock } from "../src/workflow.mjs";
import { openClaudeTask } from "../scripts/open-claude-task.mjs";
import { openNativeClaudeTask, openNativeTask } from "../src/native-dispatch.mjs";
import { schedulePass } from "../src/coordinator.mjs";
import { acquireDirectoryLock, isProcessAlive } from "../src/lock.mjs";
import { atomicWrite } from "../src/store.mjs";
import { observeTerminalEvent } from "../src/terminal-activity.mjs";
import { updatePanelState } from "../src/panel-state.mjs";
import { workerTerminalId } from "../src/worker-terminals.mjs";
import { nativeExecutableCandidates } from "../src/cli-installation.mjs";
import { selectTaskEvents } from "../src/channel-inbox.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { activeWork } from "../src/portable-state.mjs";
import { recoverInterruptedTasks } from "../src/workflow.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { codexControlArgs } from "../src/codex-live-control.mjs";
import { terminalHandoffOwner } from "../src/codex-handoff-parity.mjs";

test("session owner follows the saved Codex session across a real registry reopen with a synthetic child", async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, f.input, f.deps);
  const current = await startSynthetic(f, terminal);
  const session = randomUUID(), project = f.input.project;
  try {
    const dir = path.join((await f.record(terminal.id)).homeDirectory, "sessions");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "rollout-" + session + ".jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: session, cwd: f.cwd, source: "cli" } }) + "\n");
  } finally { await current.finish(); }
  const stopped = await f.record(terminal.id);
  assert.equal(stopped.nativeSessionId, session);
  const chosen = await configureTerminalHandoffOwner(f.root, { project, terminalId: terminal.id, requestId: randomUUID(),
    expectedRunId: stopped.runId, expectedSessionId: session, expectedRevision: stopped.revision, expectedClaim: null,
    handoffOwner: "codex-relay" }, { ...f.deps, withSourceLock: async (_, apply) => apply() });
  assert.equal(chosen.duplicate, false);
  const selected = await f.record(terminal.id);
  assert.equal(terminalHandoffOwner(selected), "codex-relay");
  assert.equal(f.launches.length, 1);
  const reopened = await openTerminal(f.root, { project, terminalId: terminal.id, expectedRevision: selected.revision,
    requestId: randomUUID() }, f.deps);
  assert.equal(reopened.action, "launched");
  const resumed = await startSynthetic(f, reopened.terminal);
  try {
    const actual = await f.record(terminal.id);
    assert.notEqual(actual.runId, stopped.runId);
    assert.equal(actual.nativeSessionId, session);
    assert.equal(terminalHandoffOwner(actual), "codex-relay");
    assert.deepEqual(actual.externalHandoffSessions, { [session]: actual.runId });
    assert.equal(actual.homeDirectory, stopped.homeDirectory);
    assert.deepEqual(resumed.invocations[0].args.slice(0, 2), ["resume", session]);
  } finally { await resumed.finish(); }
  assert.equal(terminalHandoffOwner(await f.record(terminal.id)), "codex-relay");
});

for (const [reason, scenario] of [
  ["recovery_rule_disabled", "when its error category is disabled before stopping"],
  ["external_handoff", "on ownership change before stopping"],
]) test("runner cancels a requested fresh session " + scenario, { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.deps.codexQueueAvailable = true;
  f.deps.recoveryPollMs = 25;
  f.deps.readCodexTurn = async () => null;
  f.deps.watchCodexRecovery = async () => null;
  f.deps.listTasks = async () => [];
  let checked = 0;
  f.deps.confirmSessionRecovery = async () => {
    checked++;
    if (reason === "external_handoff") {
      const file = path.join(f.root, ".runtime/terminals", f.input.project, terminal.id + ".json");
      const unlock = await acquireDirectoryLock(path.join(path.dirname(file), ".lock"));
      try { await atomicWrite(file, JSON.stringify({ ...await f.record(terminal.id), handoffOwner: "codex-relay" })); }
      finally { await unlock(); }
      return;
    }
    await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false,
      errorRules: { builtin: ["rate_limit"], custom: [] } } });
  };
  const terminal = (await createTerminal(f.root, { ...f.input, recover: true }, f.deps)).terminal;
  const run = await startSynthetic(f, terminal, { sessionId: randomUUID(), writeSession: true });
  try {
    const current = await f.record(terminal.id), sessionId = randomUUID(), at = new Date(f.deps.now()).toISOString();
    const activity = { schemaVersion: 1, source: "codex_hook", terminalId: current.id, runId: current.runId, sessionId, phase: "idle", event: "Stop", updatedAt: at };
    await atomicWrite(path.join(current.homeDirectory, "bridge-activity.json"), JSON.stringify(activity));
    const recordLock = await acquireDirectoryLock(path.join(f.root, ".runtime/terminals", current.project, ".lock"));
    try { const fresh = await f.record(current.id);
    await atomicWrite(path.join(f.root, ".runtime/terminals", current.project, current.id + ".json"), JSON.stringify({ ...fresh, nativeSessionId: sessionId,
      sessionRecovery: { state: "requested", requestId: "pending-restart", runId: current.runId, fromSessionId: sessionId,
        activityAt: at, claim: null, deadlineAt: f.deps.now() + 120000 },
      codexRecovery: { runId: current.runId, sessionId, attempts: 1, lastAttempt: { state: "queued", at, turnId: "older" } } }));
    } finally { await recordLock(); }
    const deadline = Date.now() + 7000;
    while ((await f.record(current.id)).sessionRecovery?.state === "requested") {
      assert.ok(Date.now() < deadline, "runner did not cancel the unsent recovery: " + JSON.stringify({ checked,
        plan: (await f.record(current.id)).sessionRecovery, recovery: (await f.record(current.id)).codexRecovery }));
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const after = await f.record(current.id);
    assert.equal(checked, 1); assert.equal(run.invocations.length, 1);
    assert.equal(run.invocations[0].signal.aborted, false);
    assert.equal(after.codexRecovery.code, reason);
    assert.equal(after.sessionRecovery.state, "failed"); assert.equal(after.sessionRecovery.code, reason);
    assert.deepEqual(after.codexRecovery.lastAttempt, { state: "queued", at, turnId: "older" });
    assert.equal(after.recover, true);
  } finally { await run.finish(); }
});

test("a fresh session startup prompt cannot be built for an external or unconfirmed owner", () => {
  const record = { agentType: "codex", root: process.cwd(), cwd: process.cwd(), project: "fixture" };
  for (const state of ["starting", "ready"]) {
    const launch = handoffOwner => nativeCliCommand({ ...record, handoffOwner, sessionRecovery: { state } },
      { executable: "fixture", channel: {} });
    for (const owner of ["codex-relay", null]) assert.throws(() => launch(owner), { code: "external_handoff" });
    for (const owner of ["cli-link", undefined]) assert.match(launch(owner).args.at(-1), /cli_link_read_session_handoff/);
  }
});

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

// Synthetic children only. The gate lets a real task/history change after the
// durable request but before the runner decides whether it may stop its child.
async function initialTaskFixture(t, { holdExit = false, unknownExit = false } = {}) {
  const f = await fixture(t);
  Object.assign(f.deps, { codexQueueAvailable: true, readCodexTurn: async () => null, watchCodexRecovery: async () => null });
  const terminal = (await createTerminal(f.root, { ...f.input, autoReceive: true, recover: true,
    model: "gpt-fixture", effort: "high", fullAccess: true, autoCompactTokens: 200000 }, f.deps)).terminal;
  const file = path.join(f.root, ".runtime/terminals", f.input.project, terminal.id + ".json");
  const edit = async change => {
    const unlock = await acquireDirectoryLock(path.join(path.dirname(file), ".lock"));
    try { const record = await f.record(terminal.id); await change(record); await atomicWrite(file, JSON.stringify(record)); }
    finally { await unlock(); }
  };
  await edit(record => {
    record.nativeWindowGroup = { schemaVersion: 1, key: "bridge-desktop-" + "1".repeat(32), ownerKind: "desktop_thread",
      ownerId: randomUUID(), source: "explicit" };
    record.recoverySettings = { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false };
  });
  await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType: "codex", runtime: "external" });
  const task = await createTask(f.root, { project: f.input.project, taskId: "first-real-task", kind: "implementation",
    title: "Synthetic first task", goal: "No model calls", cwd: f.cwd, targetAgentId: terminal.agentId });
  const checked = deferred(), permitCheck = deferred(), aborted = deferred(), permitExit = deferred(), closed = deferred();
  const calls = [], events = [], keepAlive = setInterval(() => {}, 1000);
  let runError;
  f.alive.add(f.deps.pid);
  const running = runOwnedTerminal(f.root, { project: f.input.project, terminalId: terminal.id, runId: terminal.runId }, {
    ...f.deps, recoveryPollMs: 25, readActivity: async record => {
      if (record.initialTask?.state === "queued") { checked.resolve(); await permitCheck.promise; }
      return null;
    },
    runCli: async options => {
      const index = calls.length, pid = 300003 + index;
      calls.push(options); events.push("spawn" + index); f.alive.add(pid); await options.onSpawn(pid);
      await Promise.race([closed.promise, new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }))]);
      if (options.signal.aborted) {
        events.push("abort" + index); aborted.resolve();
        if (unknownExit) throw Object.assign(new Error("Synthetic unconfirmed termination"), { code: "termination_unconfirmed" });
        if (holdExit) await Promise.race([permitExit.promise, closed.promise]);
      }
      f.alive.delete(pid); events.push("exit" + index); await options.onExit?.(); return { exitCode: 0 };
    },
  });
  running.catch(error => { runError = error; });
  f.beforeCleanup.push(async () => { clearInterval(keepAlive); permitCheck.resolve(); permitExit.resolve(); closed.resolve(); await running.catch(() => {}); });
  const waitFor = async predicate => {
    const deadline = Date.now() + 8000;
    while (!await predicate()) {
      if (runError) throw runError;
      assert.ok(Date.now() < deadline, "initial-task condition timed out while runner was active");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await waitFor(async () => (await f.record(terminal.id)).status === "running");
  const request = async () => ({ project: f.input.project, terminalId: terminal.id, requestId: "first-task-request",
    expectedRevision: (await f.record(terminal.id)).revision, expectedRunId: terminal.runId,
    restartEmpty: true, taskId: task.id, expectedTaskRevision: task.revision });
  return { ...f, terminal, task, edit, calls, events, checked, permitCheck, aborted, permitExit, closed, running, waitFor, request };
}

test("explicit first task replaces only the empty child once, preserving window identity and unclaimed work", { timeout: 30000 }, async t => {
  const f = await initialTaskFixture(t, { holdExit: true });
  f.advance(240000);
  await f.edit(record => { record.lastHeartbeatAt = new Date(f.deps.now()).toISOString(); });
  const before = await f.record(f.terminal.id), input = await f.request();
  await assert.rejects(openTerminal(f.root, { ...input, restartEmpty: false }, f.deps), { code: "terminal_busy" });
  const queued = await openTerminal(f.root, input, f.deps);
  assert.equal(queued.action, "initial_task_requested"); assert.equal(queued.terminal.initialTask.state, "queued");
  f.permitCheck.resolve(); await f.aborted.promise;
  assert.equal(f.calls.length, 1, "replacement must wait for actual owned-child exit");
  const stopping = await f.record(f.terminal.id);
  assert.equal(stopping.initialTask.state, "stopping", "stop receipt is durable before the abort");
  assert.ok((await lstat(path.join(stopping.homeDirectory, ".bridge-activity.lock"))).isDirectory());
  f.permitExit.resolve();
  await f.waitFor(async () => (await f.record(f.terminal.id)).initialTask.state === "launched");
  const after = await f.record(f.terminal.id);
  for (const key of ["id", "runId", "agentId", "homeDirectory", "cwd", "runnerPid", "windowKey", "nativeWindowGroup", "nativeTabIdentity",
    "selectedChannelId", "channelMode", "model", "effort", "fullAccess", "autoCompactTokens", "recover", "autoReceive", "recoverySettings"])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(after.nativeSessionId, null); assert.notEqual(after.cliPid, before.cliPid);
  assert.ok(after.mcpChildId);
  assert.equal(f.calls[1].env.KELIVO_BRIDGE_CHILD_ID, after.mcpChildId);
  assert.equal(f.calls[0].env.KELIVO_BRIDGE_CHILD_ID, undefined);
  assert.deepEqual(f.events.slice(0, 4), ["spawn0", "abort0", "exit0", "spawn1"]);
  assert.equal(f.launches.length, 1, "same OS window and runner, no second launcher");
  assert.equal(f.focuses.length, 0);
  assert.equal(f.calls[0].args.some(arg => arg.includes("taskId=")), false);
  assert.equal(f.calls[1].args.filter(arg => arg.includes("taskId=" + f.task.id)).length, 1);
  assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), f.task, "startup is not a claim or an attempt");
  assert.equal((await openTerminal(f.root, input, f.deps)).duplicate, true);
  await assert.rejects(openTerminal(f.root, { ...await f.request(), requestId: "different-request" }, f.deps), { code: "initial_task_changed" });
  const delivery = await readTerminalDelivery(f.root, { project: f.input.project, terminalId: f.terminal.id }, f.deps);
  assert.equal(delivery.initialTask.state, "launched"); assert.deepEqual(delivery.claim, { state: "none" });
  const recovery = await deliverCodexRecovery(f.root, { project: f.input.project, terminalId: f.terminal.id, runId: f.terminal.runId }, { ...f.deps, pollMs: 0 });
  assert.equal(recovery.code, "codex_startup_wait", "replacement startup is timed from its start, not the old blank window");
  await assert.rejects(lstat(path.join(after.homeDirectory, ".bridge-activity.lock")), { code: "ENOENT" });
});

test("first-task API requires exact explicit intent and refuses old runners without a stop", { timeout: 30000 }, async t => {
  const f = await initialTaskFixture(t), input = await f.request();
  for (const changes of [{ restartEmpty: "true" }, { taskId: undefined }, { expectedTaskRevision: undefined },
    { expectedTaskRevision: 0 }, { expectedRunId: "not-a-run" }, { allowNewSession: true }, { sessionId: randomUUID() }])
    await assert.rejects(openTerminal(f.root, { ...input, ...changes }, f.deps), { code: "invalid_request" });
  await assert.rejects(openTerminal(f.root, { ...input, expectedRunId: randomUUID() }, f.deps), { code: "initial_task_changed" });
  await assert.rejects(openTerminal(f.root, { ...input, expectedTaskRevision: 2 }, f.deps), { code: "initial_task_changed" });
  await f.edit(record => { record.runnerCapabilities = ["fresh_session", "live_compaction"]; });
  await assert.rejects(openTerminal(f.root, input, f.deps), { code: "initial_task_requires_runner" });
  assert.equal(f.calls[0].signal.aborted, false); assert.equal((await f.record(f.terminal.id)).initialTask, undefined);
});

test("first-task refusal preserves prior sessions, failure/approval evidence and uncertain delivery", { timeout: 30000 }, async t => {
  const scenarios = {
    session: record => { record.nativeSessionId = randomUUID(); },
    previous: record => { record.previousNativeSessionIds = [randomUUID()]; },
    recovery: record => { record.codexRecovery = { state: "waiting_for_user", code: "codex_interrupted" }; },
    replayStop: record => { record.codexRecovery = { replayStop: { code: "manual_stop" } }; },
    unknownReceipt: record => { record.codexInbox = { deliveries: { "unknown-send": "unknown" } }; },
    priorLaunch: record => { record.launchTaskId = "previous-task"; },
    sessionRecovery: record => { record.sessionRecovery = { state: "failed" }; },
    compaction: record => { record.compactionChange = { state: "queued" }; },
  };
  for (const [name, change] of Object.entries(scenarios)) await t.test(name, async t => {
    const f = await initialTaskFixture(t); await f.edit(record => {
      change(record);
      if (record.codexRecovery) Object.assign(record.codexRecovery, { runId: record.runId, checkedAt: new Date(f.deps.now()).toISOString() });
    });
    if (name === "recovery") {
      const held = await deliverCodexRecovery(f.root, { project: f.input.project, terminalId: f.terminal.id }, { ...f.deps, pollMs: 0 });
      assert.equal(held.state, "waiting_for_user");
      assert.equal(held.code, "codex_interrupted");
      assert.equal((await f.record(f.terminal.id)).codexRecovery.state, "waiting_for_user");
    }
    const before = await f.record(f.terminal.id);
    await assert.rejects(openTerminal(f.root, await f.request(), f.deps), { code: "initial_task_changed" });
    assert.equal(f.calls[0].signal.aborted, false);
    assert.equal((await f.record(f.terminal.id)).initialTask, undefined);
    assert.deepEqual((await f.record(f.terminal.id)).requests, before.requests);
  });
});

test("first task refuses even invalid Hook, incomplete rollout and linked history instead of guessing empty", { timeout: 30000 }, async t => {
  for (const kind of ["invalid_hook", "incomplete_rollout", "archived_rollout", "linked_history"]) await t.test(kind, async t => {
    const f = await initialTaskFixture(t), record = await f.record(f.terminal.id);
    if (kind === "invalid_hook") await writeFile(path.join(record.homeDirectory, "bridge-activity.json"), "{");
    else if (kind === "linked_history") {
      const other = path.join(f.directory, "unrelated-empty"); await mkdir(other);
      await symlink(other, path.join(record.homeDirectory, "sessions"), process.platform === "win32" ? "junction" : "dir");
    } else {
      const folder = path.join(record.homeDirectory, kind === "archived_rollout" ? "archived_sessions" : "sessions");
      await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, "rollout-partial.jsonl"), "{");
    }
    await assert.rejects(openTerminal(f.root, await f.request(), f.deps), { code: "initial_task_changed" });
    assert.equal(f.calls[0].signal.aborted, false); assert.equal((await f.record(f.terminal.id)).initialTask, undefined);
  });
});

test("first task fails closed when history is unreadable or another task owns the window", { timeout: 30000 }, async t => {
  const f = await initialTaskFixture(t), record = await f.record(f.terminal.id), realLstat = fs.lstat;
  fs.lstat = async (file, ...args) => {
    if (path.resolve(String(file)) === path.resolve(record.homeDirectory, "sessions"))
      throw Object.assign(new Error("Synthetic unreadable history"), { code: "EACCES" });
    return realLstat(file, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(openTerminal(f.root, await f.request(), f.deps), { code: "EACCES" }); }
  finally { fs.lstat = realLstat; syncBuiltinESMExports(); }
  const other = await createTask(f.root, { project: f.input.project, taskId: "other-task", kind: "implementation",
    title: "Previously claimed work", goal: "Synthetic", cwd: f.cwd, targetAgentId: f.terminal.agentId });
  await claimTerminalTask(f.root, { project: f.input.project, taskId: other.id, agentId: f.terminal.agentId, expectedRevision: other.revision }, {
    ...f.deps, env: { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project,
      KELIVO_BRIDGE_TERMINAL_ID: f.terminal.id, KELIVO_BRIDGE_RUN_ID: f.terminal.runId, KELIVO_BRIDGE_AGENT_ID: f.terminal.agentId } });
  const before = await getTask(f.root, f.input.project, other.id);
  await assert.rejects(openTerminal(f.root, await f.request(), f.deps), { code: "initial_task_changed" });
  assert.deepEqual(await getTask(f.root, f.input.project, other.id), before);
  assert.equal(f.calls[0].signal.aborted, false); assert.equal((await f.record(f.terminal.id)).initialTask, undefined);
});

test("first task rechecks real workflow changes and timeout after reservation, without aborting", { timeout: 30000 }, async t => {
  for (const kind of ["revision", "cancelled", "retargeted", "attempted", "expired", "new_rollout"]) await t.test(kind, async t => {
    const f = await initialTaskFixture(t);
    await openTerminal(f.root, await f.request(), f.deps); await f.checked.promise;
    if (kind === "expired") f.advance(30001);
    else if (kind === "new_rollout") {
      const folder = path.join((await f.record(f.terminal.id)).homeDirectory, "sessions");
      await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, "rollout-new.jsonl"), "{");
    } else await withProjectLock(f.root, f.input.project, state => {
      const task = state.tasks.find(task => task.id === f.task.id); task.revision++;
      if (kind === "cancelled") task.status = "cancelled";
      if (kind === "retargeted") task.targetAgentId = "other-worker";
      if (kind === "attempted") task.attempts = 1;
    });
    const taskBefore = await getTask(f.root, f.task.project, f.task.id);
    f.permitCheck.resolve(); await f.waitFor(async () => (await f.record(f.terminal.id)).initialTask.state === "failed");
    assert.equal((await f.record(f.terminal.id)).initialTask.code, "initial_task_changed");
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].signal.aborted, false);
    assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), taskBefore);
  });
});

test("a changed task or new saved content during child stop prevents replacement", { timeout: 30000 }, async t => {
  for (const kind of ["task", "history", "expiry", "termination_unknown"]) await t.test(kind, async t => {
    const f = await initialTaskFixture(t, { holdExit: true, unknownExit: kind === "termination_unknown" });
    await openTerminal(f.root, await f.request(), f.deps); f.permitCheck.resolve(); await f.aborted.promise;
    if (kind === "task") await withProjectLock(f.root, f.input.project, state => { state.tasks.find(task => task.id === f.task.id).revision++; });
    else if (kind === "history") {
      const folder = path.join((await f.record(f.terminal.id)).homeDirectory, "sessions");
      await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, "rollout-late.jsonl"), "{");
    } else if (kind === "expiry") f.advance(30001);
    f.permitExit.resolve();
    await assert.rejects(f.running, { code: kind === "termination_unknown" ? "termination_unconfirmed" : "initial_task_changed" });
    const record = await f.record(f.terminal.id);
    assert.equal(f.calls.length, 1); assert.equal(record.initialTask.state, "failed");
    assert.equal((await getTask(f.root, f.task.project, f.task.id)).attempts, 0);
    await assert.rejects(lstat(path.join(record.homeDirectory, ".bridge-activity.lock")), { code: "ENOENT" });
  });
});

async function compactionFixture(t, { startupReceipt = true, failReload = false, agentType = "codex", environment = {} } = {}) {
  const f = await fixture(t);
  f.input.agentType = agentType;
  f.input.channelId = agentType === "claude" ? "claude-a" : "codex-a";
  const terminal = (await createTerminal(f.root, { ...f.input, autoCompactTokens: 200000,
    model: agentType === "claude" ? "claude-fixture" : "gpt-fixture", effort: "max",
    ...(agentType === "claude" ? { permissionMode: "bypassPermissions" } : { sandbox: "danger-full-access", approvalPolicy: "never" }) }, f.deps)).terminal;
  const sessionId = randomUUID(), file = path.join(f.root, ".runtime/terminals", f.input.project, terminal.id + ".json");
  const closed = deferred(), calls = [];
  let turn = { id: randomUUID(), status: "completed" }, runError, startupReady = false;
  f.alive.add(f.deps.pid); f.advance(15000);
  const activity = async (phase, event = phase === "idle" ? "Stop" : "UserPromptSubmit", newStart = false) => {
    const record = await f.record(terminal.id), at = new Date(f.deps.now()).toISOString();
    const prior = await readFile(path.join(record.homeDirectory, "bridge-activity.json"), "utf8").then(JSON.parse).catch(() => ({}));
    await atomicWrite(path.join(record.homeDirectory, "bridge-activity.json"), JSON.stringify({
      schemaVersion: 1, source: agentType === "claude" ? "claude_hook" : "codex_hook", terminalId: terminal.id, runId: terminal.runId, sessionId,
      phase, event, updatedAt: at, nativeStartAt: newStart ? at : prior.nativeStartAt,
    }));
  };
  const waitFor = async predicate => {
    const deadline = Date.now() + 8000;
    while (!await predicate()) {
      if (runError) throw runError;
      assert.ok(Date.now() < deadline, "compaction condition timed out");
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };
  const deps = { ...f.deps, recoveryPollMs: 100, heartbeatMs: agentType === "claude" ? 100 : f.deps.heartbeatMs,
    readCodexTurn: async () => turn, prepareChannel: async input => {
      const prepared = await f.deps.prepareChannel(input);
      return { ...prepared, env: { ...prepared.env, ...environment } };
    } };
  const running = runOwnedTerminal(f.root, { project: f.input.project, terminalId: terminal.id, runId: terminal.runId }, {
    ...deps, runCli: async options => {
      const index = calls.length; calls.push(options);
      if (index && failReload) throw new Error("Synthetic native launch failed");
      const pid = 300003 + index; f.alive.add(pid); await options.onSpawn(pid);
      if (!index) {
        const record = await f.record(terminal.id), folder = path.join(record.homeDirectory,
          agentType === "claude" ? "projects/synthetic-project" : "sessions");
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, agentType === "claude" ? `${sessionId}.jsonl` : `rollout-${sessionId}.jsonl`), JSON.stringify(agentType === "claude"
          ? { type: "user", sessionId, cwd: f.cwd, message: { role: "user", content: "synthetic fixture" } }
          : { type: "session_meta", payload: { id: sessionId, source: "cli", cwd: f.cwd } }) + "\n");
        const unlock = await acquireDirectoryLock(path.join(path.dirname(file), ".lock"));
        try { await atomicWrite(file, JSON.stringify({ ...await f.record(terminal.id), nativeSessionId: sessionId })); }
        finally { await unlock(); }
        await activity("working", "SessionStart", true);
        startupReady = true;
      } else if (startupReceipt) {
        f.advance(1); await activity("idle", "SessionStart", true);
      }
      await Promise.race([closed.promise, new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }))]);
      f.alive.delete(pid); options.onExit?.(); return { exitCode: 0 };
    },
  });
  running.catch(error => { runError = error; });
  f.beforeCleanup.push(async () => { closed.resolve(); await running.catch(() => {}); });
  await waitFor(async () => startupReady && (await f.record(terminal.id)).nativeSessionId === sessionId);
  const configure = async (value, requestId) => {
    const current = await f.record(terminal.id);
    return configureTerminal(f.root, { project: f.input.project, terminalId: terminal.id, requestId,
      expectedRevision: current.revision, applyToRunning: true, autoCompactTokens: value }, deps);
  };
  return { ...f, terminal, sessionId, file, calls, activity, waitFor, configure, running, closed, deps,
    setTurn: value => { turn = value; } };
}

test("running compaction waits for idle, resumes the same conversation and preserves its claimed work", async t => {
  const f = await compactionFixture(t);
  await registerAgent(f.root, { project: f.input.project, agentId: f.terminal.agentId, agentType: "codex", runtime: "external" });
  await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  let task = await createTask(f.root, { project: f.input.project, taskId: "compact-live", title: "Keep this task", goal: "Preserve current work", cwd: f.cwd,
    targetAgentId: f.terminal.agentId, replyToAgentId: "controller" });
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: f.terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: f.terminal.id, KELIVO_BRIDGE_RUN_ID: f.terminal.runId };
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: f.terminal.agentId, expectedRevision: task.revision }, { ...f.deps, env });
  await saveTaskCheckpoint(f.root, { project: task.project, taskId: task.id, agentId: f.terminal.agentId, expectedRevision: task.revision,
    attempt: 1, summary: "Keep completed edits", nextAction: "Check the next requirement" });
  const before = await getTask(f.root, task.project, task.id);
  const queued = await f.configure(300000, "compact-300k");
  assert.equal(queued.terminal.autoCompactTokens, 200000);
  assert.equal(queued.terminal.compactionChange.state, "queued");
  await new Promise(resolve => setTimeout(resolve, 220)); assert.equal(f.calls.length, 1, "working turn is not interrupted");
  f.advance(1000); await f.activity("needs_input", "PermissionRequest");
  await new Promise(resolve => setTimeout(resolve, 220)); assert.equal(f.calls.length, 1, "permission waits are retained");
  f.setTurn({ id: randomUUID(), status: "inProgress" }); f.advance(1000); await f.activity("idle");
  await new Promise(resolve => setTimeout(resolve, 220)); assert.equal(f.calls.length, 1, "native activity wins over a stale idle hook");
  f.setTurn({ id: randomUUID(), status: "completed" }); f.advance(1000); await f.activity("idle");
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  assert.equal(f.calls.length, 2);
  const args = f.calls[1].args;
  assert.deepEqual(args.slice(0, 2), ["resume", f.sessionId]);
  assert.ok(args.includes("model_auto_compact_token_limit=300000"));
  assert.doesNotMatch(args.at(-1), /cli_link_get_task|cli_link_read_session_handoff/, "no extra model prompt");
  for (const flag of ["--model", "--sandbox", "--ask-for-approval"])
    assert.equal(args[args.indexOf(flag)+1], f.calls[0].args[f.calls[0].args.indexOf(flag)+1]);
  const after = await getTask(f.root, task.project, task.id);
  assert.equal(after.revision, before.revision); assert.equal(after.attempts, 1); assert.equal(after.maxAttempts, before.maxAttempts);
  assert.deepEqual(after.checkpoint, before.checkpoint); assert.equal(after.replyToAgentId, "controller");
  assert.equal(after.run.runId, f.terminal.runId); assert.equal(after.run.workerPid, 300004);
  const record = await f.record(f.terminal.id);
  assert.equal(record.autoCompactTokens, 300000); assert.equal(record.nativeSessionId, f.sessionId); assert.equal(record.selectedChannelId, f.input.channelId);
  assert.ok(args.includes(`mcp_servers.cli_link.env.KELIVO_BRIDGE_CHILD_ID=${JSON.stringify(record.mcpChildId)}`));
  assert.equal(f.calls[1].env.KELIVO_BRIDGE_CHILD_ID, record.mcpChildId);
  f.advance(1000); await f.configure(null, "compact-default");
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  assert.equal(f.calls.length, 3); assert.deepEqual(f.calls[2].args.slice(0,2), ["resume", f.sessionId]);
  assert.equal(f.calls[2].args.some(arg => arg.startsWith("model_auto_compact_token_limit=")), false);
  assert.equal((await f.record(f.terminal.id)).autoCompactTokens, null);
  const progress = { project: task.project, taskId: task.id, agentId: f.terminal.agentId,
    expectedRevision: task.revision, attempt: 1, summary: "Work after two reloads" };
  const launch = index => ({ ...f.deps, env: { ...env, KELIVO_BRIDGE_CHILD_ID: f.calls[index].env.KELIVO_BRIDGE_CHILD_ID } });
  for (const old of [0, 1]) await assert.rejects(saveTerminalTaskCheckpoint(f.root, progress, launch(old)), { code: "terminal_identity_unconfirmed" });
  const saved = await saveTerminalTaskCheckpoint(f.root, progress, launch(2));
  assert.equal(saved.checkpoint.sequence, before.checkpoint.sequence + 1);
  assert.equal(saved.attempts, 1);
  assert.equal(saved.run.workerPid, 300005);
});

test("running compaction does not report a spawn or a late Stop as applied", async t => {
  const f = await compactionFixture(t, { startupReceipt: false });
  await f.configure(300000, "no-native-start"); f.advance(1000); await f.activity("idle");
  await f.waitFor(() => f.calls.length === 2);
  f.advance(1000); await f.activity("idle", "Stop");
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal((await f.record(f.terminal.id)).autoCompactTokens, 200000);
  f.advance(31000);
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "unconfirmed");
  f.advance(1); await f.activity("idle", "SessionStart", true);
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  assert.equal(f.calls.length, 2, "late confirmation does not restart again");
});

test("running compaction keeps the saved threshold when the native reload fails", async t => {
  const f = await compactionFixture(t, { failReload: true });
  await f.configure(300000, "failed-reload"); f.advance(1000); await f.activity("idle");
  await f.waitFor(() => f.calls.length === 2);
  await assert.rejects(f.running, { code: "terminal_runner_failed" });
  const record = await f.record(f.terminal.id);
  assert.equal(record.autoCompactTokens, 200000); assert.equal(record.compactionChange.state, "failed");
  assert.equal(record.nativeSessionId, f.sessionId); assert.equal(record.runId, f.terminal.runId);
});

test("running compaction reloads the old value when the previous application was unconfirmed", async t => {
  const f = await compactionFixture(t, { startupReceipt: false });
  await f.configure(300000, "unknown-300k"); f.advance(1000); await f.activity("idle");
  await f.waitFor(() => f.calls.length === 2);
  f.advance(31000);
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "unconfirmed");
  const reset = await f.configure(200000, "restore-confirmed-200k");
  assert.equal(reset.terminal.compactionChange.state, "queued", "the saved value is not proof of the running value");
  await f.waitFor(() => f.calls.length === 3);
  assert.ok(f.calls[2].args.includes("model_auto_compact_token_limit=200000"));
  f.advance(1); await f.activity("idle", "SessionStart", true);
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
});

test("running compaction holds external recovery and inbox delivery until its startup is settled", async t => {
  const f = await compactionFixture(t, { startupReceipt: false });
  await f.configure(300000, "hold-delivery"); f.advance(1000); await f.activity("idle");
  await f.waitFor(async () => { const record = await f.record(f.terminal.id);
    return record.compactionChange.state === "starting" && record.status === "running"; });
  await atomicWrite(f.file, JSON.stringify({ ...await f.record(f.terminal.id), recover: true, autoReceive: true }));
  const deps = { ...f.deps, readCodexTurn: async () => { throw new Error("native read should be held during reload"); },
    queueCodexMessage: async () => { throw new Error("reload must not dispatch work"); } };
  const recovery = await deliverCodexRecovery(f.root, { project: f.input.project, terminalId: f.terminal.id }, deps);
  assert.deepEqual(recovery, { state: "waiting_for_session", code: "compaction_reload_pending" });
  assert.deepEqual(await deliverCodexInbox(f.root, { project: f.input.project, terminalId: f.terminal.id }, deps), { state: "held" });
  f.advance(31000);
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "unconfirmed");
  assert.notEqual((await deliverCodexRecovery(f.root, { project: f.input.project, terminalId: f.terminal.id }, f.deps)).code,
    "compaction_reload_pending", "an absent receipt does not hold recovery forever");
});

test("running compaction requests are idempotent, separate from channels and can cancel a queued override", async t => {
  const f = await compactionFixture(t);
  const before = await f.record(f.terminal.id);
  const input = { project: f.input.project, terminalId: f.terminal.id, requestId: "same-compact", expectedRevision: before.revision,
    applyToRunning: true, autoCompactTokens: 300000 };
  const first = await configureTerminal(f.root, input, f.deps);
  const duplicate = await configureTerminal(f.root, input, f.deps);
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.terminal.revision, first.terminal.revision);
  await assert.rejects(configureTerminal(f.root, { ...input, autoCompactTokens: 400000 }, f.deps), { code: "request_conflict" });
  await assert.rejects(configureTerminal(f.root, { ...input, requestId: "mixed-compact", expectedRevision: first.terminal.revision,
    channelId: f.input.channelId }, f.deps), { code: "invalid_request" });
  const cancelled = await f.configure(200000, "cancel-compact");
  assert.equal(cancelled.terminal.compactionChange.state, "applied");
  f.advance(1000); await f.activity("idle");
  await new Promise(resolve => setTimeout(resolve, 220));
  assert.equal(f.calls.length, 1, "restoring the current value cancels the queued reload");
});

test("running compaction can reload a Codex conversation before its first turn", async t => {
  const f = await compactionFixture(t);
  f.setTurn(null); f.advance(1000); await f.activity("idle", "SessionStart", true);
  await f.configure(300000, "first-turn-300k");
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  assert.deepEqual(f.calls[1].args.slice(0, 2), ["resume", f.sessionId]);
});

test("running compaction reloads Claude on its existing heartbeat and preserves native preferences", async t => {
  const f = await compactionFixture(t, { agentType: "claude" });
  await f.configure(300000, "claude-300k");
  await new Promise(resolve => setTimeout(resolve, 220)); assert.equal(f.calls.length, 1);
  const settingsPath = path.join((await f.record(f.terminal.id)).homeDirectory, "settings.json");
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  await writeFile(settingsPath, JSON.stringify({ ...settings, model: "claude-user-chosen", effortLevel: "high" }));
  f.advance(1000); await f.activity("needs_input", "PermissionRequest");
  await new Promise(resolve => setTimeout(resolve, 220)); assert.equal(f.calls.length, 1);
  f.advance(1000); await f.activity("idle");
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  const args = f.calls[1].args;
  assert.deepEqual(args.slice(0, 2), ["--resume", f.sessionId]);
  assert.equal(args[args.indexOf("--autocompact") + 1], "300000");
  assert.equal(args[args.indexOf("--model") + 1], "claude-user-chosen");
  assert.equal(args[args.indexOf("--effort") + 1], "high");
  assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.doesNotMatch(args.at(-1), /cli_link_get_task|cli_link_read_session_handoff/);
  const record = await f.record(f.terminal.id);
  assert.equal(record.selectedChannelId, "claude-a"); assert.equal(record.runId, f.terminal.runId);
  const binding = args => JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.cli_link.env;
  assert.ok(record.mcpChildId);
  assert.equal(binding(args).KELIVO_BRIDGE_CHILD_ID, record.mcpChildId);
  f.advance(1000); await f.configure(null, "claude-default");
  await f.waitFor(async () => (await f.record(f.terminal.id)).compactionChange.state === "applied");
  assert.equal(f.calls[2].args.includes("--autocompact"), false);
  assert.notEqual(binding(f.calls[2].args).KELIVO_BRIDGE_CHILD_ID, record.mcpChildId);
});

test("running compaction does not promise to supersede Claude environment overrides", async t => {
  const f = await compactionFixture(t, { agentType: "claude", environment: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000" } });
  await assert.rejects(f.configure(300000, "claude-env"), { code: "hot_compaction_unavailable" });
  assert.equal((await f.record(f.terminal.id)).autoCompactTokens, 200000);
  const g = await compactionFixture(t, { agentType: "claude" });
  const current = await g.record(g.terminal.id);
  assert.equal(current.status, "running");
  assert.ok(current.runnerCapabilities.includes("live_compaction"));
  assert.ok(g.alive.has(current.runnerPid) && g.alive.has(current.cliPid));
  const file = path.join(current.homeDirectory, "settings.json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000" } }));
  await assert.rejects(g.configure(300000, "claude-settings-env"), { code: "compaction_override_active" });
  assert.equal((await g.record(g.terminal.id)).autoCompactTokens, 200000);
});

test("the owned runner guards its first failed turn without a panel and coalesces slow checks", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.deps.codexQueueAvailable = true;
  const { terminal } = await createTerminal(f.root, { ...f.input, recover: true }, f.deps);
  const identity = { project: f.input.project, terminalId: terminal.id, runId: terminal.runId };
  const file = path.join(f.root, ".runtime/terminals", identity.project, terminal.id + ".json");
  const sessionId = randomUUID(), turnId = randomUUID();
  const reading = deferred(), release = deferred(), sent = deferred(), close = deferred();
  const bounded = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("owned guard timed out")), 5000); })]); }
    finally { clearTimeout(timer); }
  };
  let reads = 0, sends = 0;
  f.alive.add(f.deps.pid); f.advance(15000);
  const epoch = f.deps.now();
  const running = runOwnedTerminal(f.root, identity, {
    // The fixture clock is frozen; the short real timer drives these checks.
    ...f.deps, recoveryPollMs: 20, pollMs: 0,
    readCodexTurn: async () => {
      reads++; reading.resolve(); await release.promise;
      return { id: turnId, status: "failed", completedAt: epoch,
        failure: { error: "rateLimitExceeded", recovery: "transient", tokenRateLimit: true } };
    },
    queueCodexMessage: async (record, message) => {
      assert.equal(record.runId, identity.runId); assert.equal(record.nativeSessionId, sessionId);
      assert.equal(message, "继续"); sends++; sent.resolve(); return { state: "queued" };
    },
    runCli: async options => {
      f.alive.add(300003); await options.onSpawn(300003);
      // The poller already owns this live record. Publish the fixture session
      // under the same lock so its waiting-for-session write cannot erase it.
      const unlock = await acquireDirectoryLock(path.join(path.dirname(file), ".lock"));
      try {
        const record = await f.record(terminal.id);
        await atomicWrite(path.join(record.homeDirectory, "bridge-activity.json"), JSON.stringify({
          schemaVersion: 1, source: "codex_hook", terminalId: terminal.id, runId: terminal.runId, sessionId,
          phase: "working", event: "UserPromptSubmit", updatedAt: new Date(epoch - 1000).toISOString(),
        }));
        await atomicWrite(file, JSON.stringify({ ...record, nativeSessionId: sessionId }));
      } finally { await unlock(); }
      await close.promise; f.alive.delete(300003); options.onExit?.(); return { exitCode: 0 };
    },
  });
  running.catch(() => { reading.resolve(); sent.resolve(); });
  try {
    await bounded(reading.promise);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(reads, 1, "a slow metadata read must not overlap or accumulate timer callbacks");
    release.resolve(); await bounded(sent.promise);
  } finally { release.resolve(); close.resolve(); await bounded(running); }
  const stopped = await f.record(terminal.id);
  assert.equal(stopped.codexRecovery.lastAttempt.state, "queued");
  assert.equal(stopped.codexRecovery.attempts, 1); assert.equal(sends, 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sends, 1, "exit stops the owned guard without another continuation");
});

test("a native completion event bypasses metadata polling without overlapping or duplicating the first recovery", { timeout: 15000 }, async t => {
  const f = await fixture(t); f.deps.codexQueueAvailable = true;
  const { terminal } = await createTerminal(f.root, { ...f.input, recover: true }, f.deps);
  const identity = { project: f.input.project, terminalId: terminal.id, runId: terminal.runId };
  const file = path.join(f.root, ".runtime/terminals", identity.project, terminal.id + ".json");
  const sessionId = randomUUID(), turnId = randomUUID(), armed = deferred(), sent = deferred(), close = deferred();
  let notify, reads = 0, sends = 0, watcherClosed = false, runnerError;
  const bounded = async promise => {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("event guard timed out")), 5000); })]); }
    finally { clearTimeout(timer); }
  };
  f.alive.add(f.deps.pid); f.advance(15000); const epoch = f.deps.now();
  const running = runOwnedTerminal(f.root, identity, { ...f.deps, recoveryPollMs: 20,
    watchCodexRecovery: async (_record, listener) => { notify = listener; armed.resolve(); return { close: () => { watcherClosed = true; } }; },
    readCodexTurn: async () => {
      reads++;
      return { id: turnId, status: "failed", completedAt: epoch,
        failure: { error: "rateLimitExceeded", recovery: "transient", tokenRateLimit: true } };
    },
    queueCodexMessage: async (_record, message) => { assert.equal(message, "继续"); sends++; sent.resolve(); return { state: "queued" }; },
    runCli: async options => {
      f.alive.add(300003); await options.onSpawn(300003);
      const unlock = await acquireDirectoryLock(path.join(path.dirname(file), ".lock"));
      try {
        const record = await f.record(terminal.id);
        await atomicWrite(path.join(record.homeDirectory, "bridge-activity.json"), JSON.stringify({
          schemaVersion: 1, source: "codex_hook", terminalId: terminal.id, runId: terminal.runId, sessionId,
          phase: "working", event: "UserPromptSubmit", updatedAt: new Date(epoch - 1000).toISOString(),
        }));
        // Publish a session whose last check just completed. The frozen clock
        // makes every timer poll premature, so only the native event can read it.
        await atomicWrite(file, JSON.stringify({ ...record, nativeSessionId: sessionId,
          recoverySettings: { ...record.recoverySettings, intervalSeconds: 3600 },
          codexRecovery: { runId: terminal.runId, sessionId, attempts: 0, state: "running", checkedAt: new Date(epoch).toISOString() } }));
      } finally { await unlock(); }
      await close.promise; f.alive.delete(300003); options.onExit?.(); return { exitCode: 0 };
    },
  });
  running.catch(error => { runnerError = error; armed.resolve(); sent.resolve(); });
  try {
    await bounded(armed.promise);
    if (runnerError) throw runnerError;
    assert.equal(reads, 0, "the regular poll must not read before the saved interval elapses");
    notify(); notify();
    await bounded(sent.promise);
  } finally { close.resolve(); await bounded(running); }
  assert.equal(sends, 1); assert.equal(watcherClosed, true);
  notify(); assert.equal(sends, 1, "a closed runner cannot wake from a late file event");
  assert.equal((await f.record(terminal.id)).codexRecovery.lastAttempt.state, "queued");
});

test("Azure recovery starts a fresh owned child and keeps progress, claim, guard and controller bindings", async t => {
  const f = await fixture(t);
  f.deps.codexQueueAvailable = true;
  const created = await createTerminal(f.root, { ...f.input, recover: true, model: "gpt-fixture", effort: "max",
    sandbox: "danger-full-access", approvalPolicy: "never" }, f.deps);
  const terminal = created.terminal, file = path.join(f.root, ".runtime/terminals", f.input.project, terminal.id + ".json");
  const oldId = randomUUID(), newId = randomUUID(), turnId = randomUUID(), ready = deferred(), fresh = deferred(), close = deferred();
  const calls = []; let hookTrust = 0;
  f.alive.add(f.deps.pid); f.advance(15000);
  const epoch = f.deps.now();
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminal.id, KELIVO_BRIDGE_RUN_ID: terminal.runId };
  const turn = { id: turnId, status: "failed", completedAt: epoch - 1000, failure: { error: "azureResourceMismatch", recovery: "new_session" } };
  // Use the runner's real polling interval; a 5 ms file scan can prevent Windows
  // from atomically replacing the fixture record while the recovery is reserved.
  const deps = { ...f.deps, trustApprovalHooks: async () => { hookTrust++; }, readCodexTurn: async () => turn };
  const writeHistory = async (record, id) => {
    const folder = path.join(record.homeDirectory, "sessions"); await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `rollout-${id}.jsonl`), [
      { type: "session_meta", payload: { id, source: "cli", cwd: f.cwd } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Keep the original scope and completed edits." }] } },
      ...Array.from({ length: 24 }, (_, index) => ({ type: "response_item", payload: { type: "message", role: "assistant",
        content: [{ type: "output_text", text: `Completed progress ${index + 1}.` }] } })),
      { type: "response_item", payload: { type: "reasoning", text: "PRIVATE_REASONING" } },
      { type: "response_item", payload: { type: "function_call_output", output: "PRIVATE_TOOL_OUTPUT" } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
  };
  const running = runOwnedTerminal(f.root, { project: f.input.project, terminalId: terminal.id, runId: terminal.runId }, {
    ...deps, runCli: async options => {
      const index = calls.length; calls.push(options);
      const childPid = 300003 + index; f.alive.add(childPid); await options.onSpawn(childPid);
      let current = await f.record(terminal.id); await writeHistory(current, index ? newId : oldId);
      if (!index) {
        await writeFile(file, JSON.stringify({ ...current, nativeSessionId: oldId }));
        await writeFile(path.join(current.homeDirectory, "bridge-activity.json"), JSON.stringify({ schemaVersion: 1, source: "codex_hook",
          terminalId: terminal.id, runId: terminal.runId, sessionId: oldId, phase: "working", event: "UserPromptSubmit", updatedAt: new Date(epoch - 2000).toISOString() }));
        ready.resolve();
        await Promise.race([close.promise, new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }))]);
      } else { fresh.resolve(); await close.promise; }
      f.alive.delete(childPid); options.onExit?.(); return { exitCode: 0, signal: null };
    },
  });
  running.catch(error => { ready.resolve(); fresh.resolve(); });
  const bounded = async promise => {
    let timer;
    try {
      // Synthetic children have no OS handle to keep the runner alive.
      return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("synthetic recovery timed out")), 5000); })]);
    } finally { clearTimeout(timer); }
  };
  try {
    await bounded(ready.promise);
    await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType: "codex", runtime: "external" });
    await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
    let task = await createTask(f.root, { project: f.input.project, taskId: "continue-progress", title: "Keep progress", goal: "Continue existing edits", cwd: f.cwd,
      targetAgentId: terminal.agentId, replyToAgentId: "controller" });
    task = await claimTerminalTask(f.root, { project: f.input.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision }, { ...deps, env });
    await saveTaskCheckpoint(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision, attempt: 1,
      summary: "Existing change is complete", nextAction: "Verify the remaining behavior" });
    const before = await getTask(f.root, task.project, task.id), current = await f.record(terminal.id);
    await configureTerminalRecovery(f.root, { project: task.project, terminalId: terminal.id, requestId: "allow-fresh", expectedRevision: current.revision,
      expectedSessionId: oldId, expectedRunId: terminal.runId, enabled: true, restartOnResourceMismatch: true, retryableErrors: ["synthetic temporary"] }, deps);
    assert.equal((await deliverCodexRecovery(f.root, { project: task.project, terminalId: terminal.id }, { ...deps, pollMs: 0 })).code, "codex_session_recovery_pending");
    await bounded(fresh.promise);
    assert.equal(calls.length, 2); assert.equal(hookTrust, 1, "lifecycle hooks are trusted even without panel approval mode");
    assert.equal(calls[1].args.includes("resume"), false); assert.equal(calls[1].args.includes(oldId), false);
    assert.match(calls[1].args.at(-1), /cli_link_read_session_handoff/);
    for (const flag of ["--model", "--sandbox", "--ask-for-approval"]) assert.equal(calls[1].args[calls[1].args.indexOf(flag) + 1], calls[0].args[calls[0].args.indexOf(flag) + 1]);
    const after = await getTask(f.root, task.project, task.id);
    assert.equal(after.revision, before.revision); assert.equal(after.attempts, before.attempts); assert.deepEqual(after.checkpoint, before.checkpoint);
    assert.equal(after.replyToAgentId, "controller"); assert.equal(after.run.workerPid, 300004); assert.equal(after.run.runId, terminal.runId);
    await assert.rejects(readTerminalSessionHandoff(f.root, { project: task.project, terminalId: terminal.id }, { ...deps, env }), { code: "terminal_identity_unconfirmed" });
    const freshEnv = { ...env, KELIVO_BRIDGE_CHILD_ID: calls[1].env.KELIVO_BRIDGE_CHILD_ID };
    assert.ok(freshEnv.KELIVO_BRIDGE_CHILD_ID);
    await assert.rejects(updateTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: after.revision, summary: "premature" }, { ...deps, env: freshEnv }), { code: "recovery_context_required" });
    const desktop = await readTerminalSessionHandoff(f.root, { project: task.project, terminalId: terminal.id }, { ...deps, env: {} });
    assert.notEqual((await f.record(terminal.id)).sessionRecovery.state, "continued", "a controller read is not native pickup");
    const context = await readTerminalSessionHandoff(f.root, { project: task.project, terminalId: terminal.id }, { ...deps, env: freshEnv });
    assert.equal(context.sourceSessionId, oldId); assert.equal(context.currentSessionId, newId);
    assert.deepEqual(context.task.checkpoint, before.checkpoint); assert.match(JSON.stringify(context.messages), /original scope/);
    assert.doesNotMatch(JSON.stringify(context), /PRIVATE_REASONING|PRIVATE_TOOL_OUTPUT/); assert.deepEqual(desktop.messages, context.messages);
    assert.equal(context.earlierHistoryAvailable, true); assert.equal(context.nextBefore, 5);
    assert.match(context.messages.at(-1).text, /Completed progress 24/);
    const earlier = await readTerminalSessionHandoff(f.root, { project: task.project, terminalId: terminal.id, before: context.nextBefore }, { ...deps, env: freshEnv });
    assert.equal(earlier.nextBefore, null); assert.match(earlier.messages.at(-1).text, /Completed progress 4/);
    const stored = await f.record(terminal.id);
    assert.equal(stored.sessionRecovery.state, "continued"); assert.ok(stored.previousNativeSessionIds.includes(oldId));
    assert.equal(stored.recover, true); assert.deepEqual(stored.recoverySettings.retryableErrors, ["synthetic temporary"]);
    assert.ok((await readMessages(f.root, { project: task.project, toAgentId: "controller" })).some(message => message.event === "session_recovery" && message.sessionRecoveryState === "continued"));
  } finally { close.resolve(); await bounded(running); }
});

test("reopening the same Codex window moves activity past a stranded legacy recovery and admits native delivery", async t => {
  const f = await fixture(t), session = randomUUID();
  Object.assign(f.deps, { codexQueueAvailable: true, readCodexTurn: async () => ({ id: randomUUID(), status: "completed" }) });
  const { terminal } = await createTerminal(f.root, { ...f.input, autoReceive: true }, f.deps);
  const first = await startSynthetic(f, terminal, { sessionId: session, writeSession: true });
  await first.finish();
  const old = await f.record(terminal.id), project = f.input.project, terminalId = terminal.id;
  const activity = path.join(old.homeDirectory, "bridge-activity.json"), lock = path.join(old.homeDirectory, ".bridge-activity.lock");
  const at = new Date(f.deps.now() - 120000), owner = JSON.stringify({ pid: 999991, token: "fixture", createdAt: at.toISOString() });
  await mkdir(path.join(lock, ".recovery"), { recursive: true });
  await fs.utimes(path.join(lock, ".recovery"), at, at);
  await writeFile(path.join(lock, "owner.json"), owner);
  await writeFile(activity, "old activity fixture");
  const opened = await openTerminal(f.root, { project, terminalId, expectedRevision: old.revision, requestId: "reopen-after-stale-lock" }, f.deps);
  const fresh = await f.record(terminalId);
  assert.equal(fresh.activityStoreId, opened.terminal.runId);
  assert.equal(fresh.nativeSessionId, session);
  const current = await startSynthetic(f, opened.terminal);
  try {
    const event = { cwd: f.cwd, session_id: session, hook_event_name: "Stop" };
    await observeTerminalEvent(f.root, { project, terminalId, runId: fresh.runId }, event, f.deps);
    await observeTerminalEvent(f.root, { project, terminalId, runId: old.runId }, { ...event, hook_event_name: "Interrupt" }, f.deps);
    const received = await readTerminalDelivery(f.root, { project, terminalId }, f.deps);
    assert.equal(received.activity.event, "Stop");
    assert.equal(received.inbox.holdReason, null);
    assert.equal((await listTerminals(f.root, project, f.deps)).terminals.find(t => t.id === terminalId).activity.event, "Stop");
    await registerAgent(f.root, { project, agentId: fresh.agentId, agentType: "codex", runtime: "external" });
    const task = await createTask(f.root, { project, taskId: "new-work-after-stuck-hook", title: "Fixture", goal: "Synthetic only",
      cwd: f.cwd, targetAgentId: fresh.agentId });
    const sent = [];
    const delivery = await deliverCodexInbox(f.root, { project, terminalId }, { ...f.deps, queueCodexMessage: async (_r, message) => {
      sent.push(message); return { state: "queued" };
    } });
    assert.equal(delivery.state, "queued");
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(task.id));
    assert.equal((await getTask(f.root, project, task.id)).attempts, 0);
    assert.equal(await readFile(activity, "utf8"), "old activity fixture");
    assert.equal(await readFile(path.join(lock, "owner.json"), "utf8"), owner);
    assert.ok((await lstat(path.join(lock, ".recovery"))).isDirectory());
  } finally { await current.finish(); }
});

test("a fixed-channel reopen picks up only the exact unclaimed task after a received notice and historical rate limit", async t => {
  for (const scenario of ["received", "two pending tasks", "pending receipt", "unknown delivery", "manual stop", "disabled rule", "current failure", "task changed", "same channel"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t), sessionId = randomUUID(), failedTurnId = randomUUID(), receivedTurnId = randomUUID();
      f.deps.codexQueueAvailable = true;
      f.deps.readCodexTurn = async () => null;
      const { terminal } = await createTerminal(f.root, { ...f.input, autoReceive: true, recover: true }, f.deps);
      const first = await startSynthetic(f, terminal, { sessionId, writeSession: true });
      await first.finish();
      const stopped = await f.record(terminal.id);
      await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType: "codex", runtime: "external" });
      if (scenario === "two pending tasks") await createTask(f.root, { project: f.input.project, taskId: "lower-priority",
        title: "Earlier low-priority work", goal: "Stay in queue", priority: 1, cwd: f.cwd, targetAgentId: terminal.agentId });
      const task = await createTask(f.root, { project: f.input.project, taskId: "pending-after-limit",
        title: "Fixture task", goal: "Synthetic only", cwd: f.cwd, targetAgentId: terminal.agentId });
      const key = `task:${task.id}:0`, clientUserMessageId = randomUUID(), file = path.join(f.root, ".runtime", "terminals", f.input.project, terminal.id + ".json");
      stopped.nativeSessionId = sessionId;
      stopped.codexInbox = { runId: stopped.runId, sessionId, deliveries: { [key]: scenario === "unknown delivery" ? "unconfirmed" : "queued" },
        receipts: { [clientUserMessageId]: { clientUserMessageId, state: "queued", receiptProtocol: "native_client_id", eventKeys: [key], turnId: null } } };
      if (scenario === "manual stop") stopped.manualStop = { hold: true, runId: stopped.runId, sessionId };
      if (scenario === "disabled rule") stopped.recoverySettings = { ...stopped.recoverySettings, settingsSource: "custom", errorRules: { builtin: ["server"], custom: [] } };
      await writeFile(file, JSON.stringify(stopped));
      f.advance(2000);
      const failedAt = f.deps.now();
      f.advance(2000);
      const configured = await configureTerminal(f.root, { project: f.input.project, terminalId: terminal.id, expectedRevision: stopped.revision,
        requestId: "change-closed-window", channelMode: "fixed", channelId: f.channels[scenario === "same channel" ? 0 : 1].id }, f.deps);
      const opened = await openTerminal(f.root, { project: f.input.project, terminalId: terminal.id, expectedRevision: configured.terminal.revision,
        requestId: "reopen-after-limit" }, f.deps);
      f.deps.readCodexInboxReceipt = async () => ({ state: scenario === "pending receipt" ? "pending" : "received",
        clientUserMessageId, turnId: receivedTurnId, itemId: randomUUID() });
      f.deps.readCodexTurn = async (_record, options = {}) => {
        if (!options.requireEmptyQueue) return null;
        if (scenario === "task changed") await withProjectLock(f.root, f.input.project, state => {
          state.tasks.find(value => value.id === task.id).status = "cancelled";
        });
        return { id: failedTurnId, status: "failed", completedAt: scenario === "current failure" ? f.deps.now() : failedAt,
          failure: { error: "responseTooManyFailedAttempts", recovery: "transient", category: "rate_limit" } };
      };
      const run = await startSynthetic(f, opened.terminal);
      try {
        assert.equal(run.invocations.length, 1);
        const args = run.invocations[0].args, prompt = args.filter(arg => arg.includes("cli_link_claim_task"));
        assert.deepEqual(args.slice(0, 2), ["resume", sessionId]);
        assert.equal(prompt.length, ["received", "two pending tasks"].includes(scenario) ? 1 : 0);
        if (prompt.length) {
          assert.match(prompt[0], /pending-after-limit.*at revision \d+ on attempt 0/);
          const delivery = await readTerminalDelivery(f.root, { project: f.input.project, terminalId: terminal.id }, f.deps);
          assert.equal(delivery.reopenPickup.failedTurnId, failedTurnId);
          assert.equal(delivery.reopenPickup.state, "launched");
          assert.equal(delivery.claim.state, "none");
          const notices = [];
          const deliveryDeps = { ...f.deps, queueCodexMessage: async (_record, text) => {
            notices.push(text); return { state: "queued" };
          } };
          await deliverCodexInbox(f.root, { project: f.input.project, terminalId: terminal.id }, deliveryDeps);
          assert.ok(notices.every(text => !text.split("\n").some(line => line.startsWith("Task pending-after-limit:") && line.includes("claim pending work once"))));
          if (scenario === "two pending tasks") {
            assert.ok(notices.some(text => text.includes("Task lower-priority:")));
            assert.equal((await getTask(f.root, f.input.project, "lower-priority")).attempts, 0);
          }
          assert.ok(notices.some(text => text.includes("cli_link_read_messages")), "Addressed mail remains deliverable");
          assert.equal((await deliverCodexInbox(f.root, { project: f.input.project, terminalId: terminal.id }, deliveryDeps)).state, "idle");
        }
        assert.equal((await getTask(f.root, f.input.project, task.id)).attempts, 0);
      } finally { await run.finish(); }
    });
  }
});

test("an explicit fresh reopen upgrades a stopped runner without spending its exhausted task attempt", async t => {
  const f = await fixture(t);
  f.deps.codexQueueAvailable = true;
  f.deps.readCodexTurn = async () => null;
  const { terminal } = await createTerminal(f.root, { ...f.input, recover: true, effort: "max",
    sandbox: "danger-full-access", approvalPolicy: "never" }, f.deps);
  const oldId = randomUUID(), newId = randomUUID();
  const old = await startSynthetic(f, terminal, { sessionId: oldId, writeSession: true });
  const file = path.join(f.root, ".runtime/terminals", f.input.project, terminal.id + ".json");
  const record = await f.record(terminal.id);
  const history = path.join(record.homeDirectory, "sessions", "2026", "09", "09", `rollout-${oldId}.jsonl`);
  const historyText = [
    { type: "session_meta", payload: { id: oldId, source: "cli", cwd: f.cwd } },
    { type: "turn_context", timestamp: new Date(f.deps.now() + 1000).toISOString(), payload: {
      model: "gpt-native-selected", effort: "max", permission_profile: { type: "disabled" }, approval_policy: "never" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Keep the original limits and saved edits." }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "The provider checkpoint is saved." }] } },
  ].map(value => JSON.stringify(value)).join("\n") + "\n";
  await writeFile(history, historyText);
  await writeFile(path.join(record.homeDirectory, "config.toml"), 'model = "gpt-channel-default"\nmodel_reasoning_effort = "medium"\nsandbox_mode = "read-only"\napproval_policy = "on-request"\n');
  await writeFile(file, JSON.stringify({ ...record, nativeSessionId: oldId,
    desktopSources: [{ threadId: randomUUID(), title: "Current product controller", linkedAt: new Date().toISOString() }] }));
  await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType: "codex", runtime: "external" });
  await registerAgent(f.root, { project: f.input.project, agentId: "current-controller", agentType: "codex", runtime: "desktop" });
  const oldEnv = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminal.id, KELIVO_BRIDGE_RUN_ID: terminal.runId };
  let task = await createTask(f.root, { project: f.input.project, taskId: "same-attempt", title: "Continue saved work",
    goal: "Finish only the remaining work", cwd: f.cwd, maxAttempts: 1, targetAgentId: terminal.agentId, replyToAgentId: "current-controller" });
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision }, { ...f.deps, env: oldEnv });
  await saveTaskCheckpoint(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId,
    expectedRevision: task.revision, attempt: 1, summary: "Provider saved", nextAction: "Finish the runner" });
  const originalTask = await getTask(f.root, task.project, task.id);
  const completedAt = Math.max(f.deps.now(), Date.parse(originalTask.execution.startedAt) + 1000);
  f.advance(completedAt - f.deps.now());
  await writeFile(file, JSON.stringify({ ...await f.record(terminal.id), lastHeartbeatAt: new Date(completedAt).toISOString() }));
  const read = { project: task.project, terminalId: terminal.id };
  const turn = { id: randomUUID(), status: "failed", completedAt, failure: { error: "upstreamRequestFailed", recovery: "unknown" } };
  f.deps.readCodexTurn = async () => turn;
  const target = await readFailedTaskTarget(f.root, read, f.deps);
  assert.equal(target.state, "exit_required");
  assert.deepEqual(target.failedTask, { runId: terminal.runId, sessionId: oldId, turnId: turn.id, taskId: task.id, attempt: 1 });
  const exactRequest = { ...read, allowNewSession: true, failedTask: target.failedTask, requestId: "exact-fresh-reopen" };
  await assert.rejects(openTerminal(f.root, { ...exactRequest, expectedRevision: target.revision }, f.deps), { code: "codex_session_recovery_changed" });
  assert.equal(f.launches.length, 1); assert.equal(f.focuses.length, 0);
  await old.finish();
  const before = await getTask(f.root, task.project, task.id), stopped = await f.record(terminal.id);
  const readyTarget = await readFailedTaskTarget(f.root, read, f.deps);
  assert.equal(readyTarget.state, "ready"); assert.deepEqual(readyTarget.failedTask, target.failedTask);
  for (const change of [{ runId: randomUUID() }, { sessionId: randomUUID() }, { turnId: randomUUID() },
    { taskId: "another-task" }, { attempt: 2 }]) {
    await assert.rejects(openTerminal(f.root, { ...exactRequest, expectedRevision: stopped.revision,
      failedTask: { ...target.failedTask, ...change } }, f.deps), { code: "codex_session_recovery_changed" });
  }
  for (const next of [{ id: randomUUID() }, { status: "completed" }, { status: "inProgress" },
    { failure: { error: "misalignmentPolicyViolation", recovery: "blocked" } }, { completedAt: completedAt + 30000 }]) {
    await assert.rejects(openTerminal(f.root, { ...exactRequest, expectedRevision: stopped.revision },
      { ...f.deps, readCodexTurn: async () => ({ ...turn, ...next }) }), { code: "codex_session_recovery_changed" });
  }
  await assert.rejects(readFailedTaskTarget(f.root, read, { ...f.deps, getTask: async () => ({ ...before, assignedAgentId: "another-agent" }) }),
    { code: "codex_session_recovery_changed" });
  const exited = stopped.history.findLast(event => event.event === "cli_exited");
  exited.exitCode = 1;
  await writeFile(file, JSON.stringify(stopped));
  await assert.rejects(readFailedTaskTarget(f.root, read, f.deps), { code: "codex_session_recovery_changed" });
  exited.exitCode = 0; await writeFile(file, JSON.stringify(stopped));
  assert.equal(f.launches.length, 1); assert.deepEqual(await getTask(f.root, task.project, task.id), before);
  const transfer = { project: task.project, taskId: task.id, expectedRevision: before.revision, attempt: 1,
    agentId: terminal.agentId, previousRun: before.run,
    terminalRun: { terminalId: terminal.id, runId: randomUUID(), runnerPid: 400002, workerPid: 400003 } };
  f.alive.add(before.run.workerPid);
  await assert.rejects(resumeTerminalTaskRun(f.root, transfer, f.deps), { code: "codex_session_recovery_changed" });
  f.alive.delete(before.run.workerPid);
  await assert.rejects(resumeTerminalTaskRun(f.root, { ...transfer, agentId: "other-controller" }, f.deps), { code: "codex_session_recovery_changed" });
  await assert.rejects(resumeTerminalTaskRun(f.root, { ...transfer, previousRun: { ...before.run, runId: randomUUID() } }, f.deps), { code: "codex_session_recovery_changed" });
  assert.deepEqual(await getTask(f.root, task.project, task.id), before);
  const request = { ...exactRequest, expectedRevision: stopped.revision };
  let nativeReads = 0;
  const bothReading = deferred();
  const concurrentDeps = { ...f.deps, readCodexTurn: async () => {
    if (++nativeReads === 2) bothReading.resolve();
    await bothReading.promise;
    return turn;
  } };
  const pair = await Promise.all([openTerminal(f.root, request, concurrentDeps), openTerminal(f.root, request, concurrentDeps)]);
  const reopened = pair.find(result => !result.duplicate);
  assert.equal(pair.filter(result => result.duplicate).length, 1);
  assert.equal(pair[0].terminal.runId, pair[1].terminal.runId);
  assert.equal(reopened.action, "launched"); assert.notEqual(reopened.terminal.runId, terminal.runId);
  assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 2);
  assert.equal(reopened.terminal.model, "gpt-native-selected"); assert.equal(reopened.terminal.effort, "max");
  // Model a response failing after the reservation was saved but before a
  // runner claimed it. Retrying must reuse that reservation and original lease.
  const interrupted = await f.record(terminal.id);
  interrupted.requests.find(entry => entry.id === request.requestId).action = "launch_requested";
  interrupted.launcherPid = null;
  interrupted.sessionRecovery.state = "failed";
  interrupted.sessionRecovery.code = "codex_session_recovery_timeout";
  await writeFile(file, JSON.stringify(interrupted));
  assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 2, "a recent reservation must not be redispatched");
  f.advance(120001);
  await assert.rejects(openTerminal(f.root, request, { ...f.deps,
    getTask: async () => ({ ...before, assignedAgentId: "another-agent" }) }), { code: "codex_session_recovery_changed" });
  assert.equal(f.launches.length, 2);
  const retried = await openTerminal(f.root, request, f.deps);
  assert.equal(retried.action, "launched"); assert.equal(retried.terminal.runId, reopened.terminal.runId);
  assert.deepEqual(await getTask(f.root, task.project, task.id), before);
  assert.equal((await f.record(terminal.id)).sessionRecovery.state, "starting");
  assert.equal(f.launches.length, 3); assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 3);
  const newEnv = { ...oldEnv, KELIVO_BRIDGE_RUN_ID: reopened.terminal.runId };
  const ready = deferred(), close = deferred(); let runnerError, command;
  f.alive.add(400002);
  const running = runOwnedTerminal(f.root, { project: task.project, terminalId: terminal.id, runId: reopened.terminal.runId }, {
    ...f.deps, pid: 400002,
    runCli: async options => {
      command = options; f.alive.add(400003);
      try {
        await options.onSpawn(400003);
        await writeFile(path.join(path.dirname(history), `rollout-${newId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: newId, source: "cli", cwd: f.cwd } }) + "\n");
        ready.resolve(); await close.promise; return { exitCode: 0 };
      } finally { f.alive.delete(400003); options.onExit?.(); }
    },
  });
  running.catch(error => { runnerError = error; ready.resolve(); });
  try {
    await ready.promise;
    if (runnerError) throw runnerError;
    assert.equal(command.args.includes("resume"), false); assert.equal(command.args.includes(oldId), false);
    assert.equal(command.args[command.args.indexOf("--model") + 1], "gpt-native-selected");
    assert.ok(command.args.includes('model_reasoning_effort="max"'));
    assert.equal(command.args[command.args.indexOf("--sandbox") + 1], "danger-full-access");
    assert.equal(command.args[command.args.indexOf("--ask-for-approval") + 1], "never");
    assert.match(command.args.at(-1), /cli_link_read_session_handoff/);
    let duplicateExecutions = 0;
    await assert.rejects(runOwnedTerminal(f.root, { project: task.project, terminalId: terminal.id, runId: reopened.terminal.runId }, {
      ...f.deps, pid: 400004, runCli: async () => { duplicateExecutions++; return { exitCode: 0 }; },
    }), { code: "run_already_claimed" });
    assert.equal(duplicateExecutions, 0, "a duplicate launch of the same reservation cannot start another model");
    const after = await getTask(f.root, task.project, task.id);
    for (const key of ["attempts", "maxAttempts", "checkpoint", "execution", "replyToAgentId", "cwd", "goal"])
      assert.deepEqual(after[key], before[key], key);
    assert.equal(after.run.runId, reopened.terminal.runId); assert.equal(after.run.runnerPid, 400002); assert.equal(after.run.workerPid, 400003);
    assert.equal(after.run.startedAt, before.run.startedAt); assert.ok(after.run.runnerRecordedAt);
    assert.equal(after.nativeRunHistory.at(-1).runId, terminal.runId);
    const report = { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: after.revision, status: "completed", summary: "Remaining work finished" };
    await assert.rejects(updateTerminalTask(f.root, report, { ...f.deps, env: oldEnv }), { code: "terminal_identity_unconfirmed" });
    await assert.rejects(updateTerminalTask(f.root, report, { ...f.deps, env: newEnv }), { code: "recovery_context_required" });
    const context = await readTerminalSessionHandoff(f.root, { project: task.project, terminalId: terminal.id }, { ...f.deps, env: newEnv });
    assert.equal(context.sourceSessionId, oldId); assert.equal(context.currentSessionId, newId);
    assert.match(JSON.stringify(context.messages), /original limits|provider checkpoint/);
    assert.deepEqual((await f.record(terminal.id)).desktopSources, stopped.desktopSources);
    assert.equal((await updateTerminalTask(f.root, report, { ...f.deps, env: newEnv })).task.status, "completed");
    assert.equal(await readFile(history, "utf8"), historyText);
  } finally { close.resolve(); await running; f.alive.delete(400002); }
});

for (const agentType of ["codex", "claude"]) test(`ordinary native reopen keeps the existing task attempt for ${agentType}`, async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, { ...f.input, agentType,
    channelId: agentType === "claude" ? "claude-a" : "codex-a" }, f.deps);
  const original = await startSynthetic(f, terminal, { writeSession: true, sessionId: randomUUID() });
  await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType, runtime: "external" });
  await registerAgent(f.root, { project: f.input.project, agentId: "resume-controller", agentType: "codex", runtime: "desktop" });
  const oldEnv = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminal.id, KELIVO_BRIDGE_RUN_ID: terminal.runId };
  let task = await createTask(f.root, { project: f.input.project, taskId: "ordinary-resume", title: "Continue the current task",
    goal: "Preserve the original task through native process exit", cwd: f.cwd, replyToAgentId: "resume-controller",
    kind: "coordination", maxAttempts: 1, targetAgentId: terminal.agentId });
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId,
    expectedRevision: task.revision }, { ...f.deps, env: oldEnv });
  await saveTaskCheckpoint(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId,
    expectedRevision: task.revision, attempt: 1, summary: "Saved work", nextAction: "Complete the remaining work" });
  await original.finish();
  const saved = await getTask(f.root, task.project, task.id);
  await addTaskInstruction(f.root, { project: task.project, taskId: task.id, expectedRevision: saved.revision,
    requestId: "after-process-exit", body: "Keep this pending instruction during restart." });
  const before = await getTask(f.root, task.project, task.id), stopped = await f.record(terminal.id);
  assert.equal(await activeWork(f.root, f.deps), false);
  assert.deepEqual(await recoverInterruptedTasks(f.root, task.project, { automatic: true }, f.deps), []);
  const reopened = await openTerminal(f.root, { project: task.project, terminalId: terminal.id,
    expectedRevision: stopped.revision, requestId: "ordinary-resume" }, f.deps);
  assert.equal(reopened.action, "launched");
  assert.equal(await activeWork(f.root, f.deps), true);
  assert.deepEqual(await recoverInterruptedTasks(f.root, task.project, { taskId: task.id }, f.deps), []);
  await assert.rejects(queueTaskContinuation(f.root, { project: task.project, taskId: task.id, targetAgentId: "resume-controller",
    expectedAgentRevision: 1, expectedRevision: before.revision, requestId: "race-reopen" }, f.deps), { code: "execution_unknown" });
  assert.deepEqual(await getTask(f.root, task.project, task.id), before);
  const ready = deferred(), close = deferred(); let runnerError, command;
  f.alive.add(400002);
  const running = runOwnedTerminal(f.root, { project: task.project, terminalId: terminal.id, runId: reopened.terminal.runId }, {
    ...f.deps, pid: 400002, runCli: async options => {
      command = options; f.alive.add(400003);
      try { await options.onSpawn(400003); ready.resolve(); await close.promise; return { exitCode: 0 }; }
      finally { f.alive.delete(400003); options.onExit?.(); }
    },
  });
  running.catch(error => { runnerError = error; ready.resolve(); });
  try {
    await ready.promise; if (runnerError) throw runnerError;
    assert.deepEqual(command.args.slice(0, 2), [agentType === "claude" ? "--resume" : "resume", stopped.nativeSessionId]);
    assert.match(command.args.at(-1), /taskId=ordinary-resume.*attempt=1/);
    assert.match(command.args.at(-1), /do not claim again/);
    const continued = await getTask(f.root, task.project, task.id);
    for (const key of ["attempts", "maxAttempts", "checkpoint", "execution", "replyToAgentId", "cwd", "goal", "instructions"])
      assert.deepEqual(continued[key], before[key], key);
    assert.equal(continued.run.runId, reopened.terminal.runId);
    assert.equal(continued.run.runnerPid, 400002); assert.equal(continued.run.workerPid, 400003);
    assert.equal(continued.run.startedAt, before.run.startedAt);
    assert.equal(continued.nativeRunHistory.at(-1).runId, before.run.runId);
    assert.equal((await f.record(terminal.id)).taskResume, undefined);
    const newEnv = { ...oldEnv, KELIVO_BRIDGE_RUN_ID: reopened.terminal.runId };
    const report = { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: continued.revision,
      status: "completed", summary: "Remaining work completed" };
    await assert.rejects(updateTerminalTask(f.root, report, { ...f.deps, env: oldEnv }), { code: "terminal_identity_unconfirmed" });
    await assert.rejects(updateTerminalTask(f.root, report, { ...f.deps, env: newEnv }), /instructions must be incorporated/);
    const resume = { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: continued.revision };
    const instruction = { ...resume, expectedAttempt: 1, instructionIds: ["after-process-exit"] };
    const checkpoint = { ...resume, attempt: 1, summary: "Remaining work verified" };
    await assert.rejects(receiveTerminalTaskInstructions(f.root, instruction, { ...f.deps, env: oldEnv }), { code: "terminal_identity_unconfirmed" });
    await assert.rejects(saveTerminalTaskCheckpoint(f.root, checkpoint, { ...f.deps, env: oldEnv }), { code: "terminal_identity_unconfirmed" });
    assert.deepEqual(await getTask(f.root, task.project, task.id), continued);
    const received = await receiveTerminalTaskInstructions(f.root, instruction, { ...f.deps, env: newEnv });
    const next = await saveTerminalTaskCheckpoint(f.root, checkpoint, { ...f.deps, env: newEnv });
    assert.equal(next.checkpoint.sequence, before.checkpoint.sequence + 1);
    assert.deepEqual(next.execution, before.execution);
    const final = await updateTerminalTask(f.root, { ...report, expectedRevision: received.task.revision }, { ...f.deps, env: newEnv });
    assert.equal(final.task.status, "completed"); assert.equal(final.task.attempts, 1);
  } finally { close.resolve(); await running.catch(() => {}); f.alive.delete(400002); }
  const completed = await getTask(f.root, task.project, task.id), closed = await f.record(terminal.id);
  const noTask = await openTerminal(f.root, { project: task.project, terminalId: terminal.id,
    expectedRevision: closed.revision, requestId: "reopen-after-completion" }, f.deps);
  assert.equal(noTask.action, "launched");
  assert.equal((await f.record(terminal.id)).taskResume, undefined);
  assert.deepEqual(await getTask(f.root, task.project, task.id), completed);
});

async function stoppedNativeTask(t, agentType = "codex") {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, { ...f.input, agentType,
    channelId: agentType === "claude" ? "claude-a" : "codex-a" }, f.deps);
  const native = await startSynthetic(f, terminal, { writeSession: true, sessionId: randomUUID() });
  await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType, runtime: "external" });
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminal.id, KELIVO_BRIDGE_RUN_ID: terminal.runId };
  let task = await createTask(f.root, { project: f.input.project, taskId: "stopped-task", title: "Interrupted work",
    goal: "Resume the same work", cwd: f.cwd, kind: "coordination", maxAttempts: 1, targetAgentId: terminal.agentId });
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId,
    expectedRevision: task.revision }, { ...f.deps, env });
  await native.finish();
  const stopped = await f.record(terminal.id);
  if (agentType === "codex") await writeFile(path.join(stopped.homeDirectory, "sessions", "2026", "09", "09", `rollout-${stopped.nativeSessionId}.jsonl`),
    [ { type: "session_meta", payload: { id: stopped.nativeSessionId, source: "cli", cwd: f.cwd } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Keep the original task and its checkpoint." }] } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
  return { ...f, terminal, task, stopped, env,
    terminalFile: path.join(f.root, ".runtime", "terminals", f.input.project, terminal.id + ".json"),
    replaceTask: value => withProjectLock(f.root, task.project, state => {
      const index = state.tasks.findIndex(item => item.id === task.id);
      assert.ok(index >= 0); state.tasks[index] = structuredClone(value);
    }),
    open: async (requestId = randomUUID(), deps = f.deps) => openTerminal(f.root, { project: task.project, terminalId: terminal.id,
      expectedRevision: (await f.record(terminal.id)).revision, requestId }, deps) };
}

async function runTaskResume(f, terminal, { pid = 400002, beforeSpawn = async () => {}, afterSpawn = async () => {}, ...extraDeps } = {}) {
  f.alive.add(pid);
  try {
    return await runOwnedTerminal(f.root, { project: f.input.project, terminalId: terminal.id, runId: terminal.runId }, {
      ...f.deps, ...extraDeps, pid, runCli: async options => {
        await beforeSpawn(options); f.alive.add(pid + 1);
        try { await options.onSpawn(pid + 1); await afterSpawn(options); return { exitCode: 0 }; }
        finally { f.alive.delete(pid + 1); options.onExit?.(); }
      },
    });
  } finally { f.alive.delete(pid); }
}

test("native lease diagnostics preserve the exact failing phase without replaying a task", async t => {
  for (const phase of ["terminal_record", "task_read", "task_resume", "committed_resume"]) await t.test(phase, async t => {
    const f = await stoppedNativeTask(t), opened = await f.open();
    const runnerPid = 400002, workerPid = 400003, launches = [];
    const child = Object.assign(new EventEmitter(), { pid: workerPid, exitCode: null, signalCode: null });
    const nativeMkdir = fs.mkdir;
    const terminalLock = path.join(f.root, ".runtime", "terminals", f.input.project, ".lock");
    let spawning = false, injected = false;
    const rejectLease = code => { throw Object.assign(new Error("private fixture content must never enter a receipt"), { code }); };
    fs.mkdir = async (file, ...args) => {
      if (spawning && !injected && phase === "terminal_record" && path.resolve(file) === terminalLock) {
        injected = true; rejectLease("LOCK_BUSY");
      }
      return nativeMkdir(file, ...args);
    };
    syncBuiltinESMExports(); f.alive.add(runnerPid);
    try {
      await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: f.terminal.id, runId: opened.terminal.runId }, {
        ...f.deps, pid: runnerPid,
        getTask: async (...args) => { if (spawning && phase === "task_read") rejectLease("LOCK_BUSY"); return getTask(...args); },
        resumeTerminalTaskRun: async (...args) => {
          if (phase === "task_resume") rejectLease("LOCK_BUSY");
          const result = await resumeTerminalTaskRun(...args);
          if (phase === "committed_resume") rejectLease("WORKFLOW_COMMITTED");
          return result;
        },
        runCli: options => {
          spawning = true; f.alive.add(workerPid);
          return runNativeCli(options, { platform: "win32", spawn: (command, args) => {
            launches.push({ command, args });
            if (command !== "taskkill.exe") { queueMicrotask(() => child.emit("spawn")); return child; }
            const killer = new EventEmitter();
            queueMicrotask(() => { child.signalCode = "SIGKILL"; f.alive.delete(workerPid); child.emit("exit", null, "SIGKILL"); killer.emit("exit", 0); });
            return killer;
          } });
        },
      }), { code: "lease_failed" });
    } finally { fs.mkdir = nativeMkdir; syncBuiltinESMExports(); f.alive.delete(runnerPid); f.alive.delete(workerPid); }
    const stored = await f.record(f.terminal.id), failure = stored.history.findLast(row => row.event === "runner_failed");
    assert.equal(failure.leasePhase, phase === "committed_resume" ? "task_resume" : phase);
    assert.equal(failure.causeCode, phase === "committed_resume" ? "WORKFLOW_COMMITTED" : "LOCK_BUSY");
    assert.equal(JSON.stringify(failure).includes("private fixture"), false);
    assert.equal(stored.nativeSessionId, f.stopped.nativeSessionId);
    assert.equal(launches.length, 2); assert.equal(launches[1].command, "taskkill.exe");
    const task = await getTask(f.root, f.task.project, f.task.id);
    if (phase === "committed_resume") {
      assert.equal(task.run.runId, opened.terminal.runId); assert.equal(task.nativeRunHistory.length, 1);
      assert.equal(task.attempts, 1); assert.deepEqual(task.execution, f.task.execution);
    } else assert.deepEqual(task, f.task);
  });
});

for (const agentType of ["codex", "claude"]) test(`ordinary native reopen retries an unclaimed reservation once for ${agentType}`, async t => {
  const f = await stoppedNativeTask(t, agentType);
  const input = { project: f.task.project, terminalId: f.terminal.id, expectedRevision: f.stopped.revision, requestId: "lost-launch-response" };
  const first = await openTerminal(f.root, input, f.deps);
  const pending = await f.record(f.terminal.id);
  pending.requests.find(entry => entry.id === input.requestId).action = "launch_requested";
  pending.launcherPid = null;
  await writeFile(f.terminalFile, JSON.stringify(pending));
  assert.equal((await openTerminal(f.root, input, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 2);
  f.advance(31000);
  const retry = await openTerminal(f.root, input, f.deps);
  assert.equal(retry.terminal.runId, first.terminal.runId);
  assert.equal(retry.action, "launched"); assert.equal(f.launches.length, 3);
  assert.equal((await openTerminal(f.root, input, f.deps)).duplicate, true);
  assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), f.task);
  await runTaskResume(f, retry.terminal);
  assert.equal((await getTask(f.root, f.task.project, f.task.id)).attempts, 1);
});

test("ordinary native reopen replaces a failed launcher and a task transfer whose terminal save failed", async t => {
  const f = await stoppedNativeTask(t);
  const refused = await f.open("failed-launcher", { ...f.deps,
    launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.equal(refused.action, "attention_required");
  assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), f.task);
  const retried = await f.open("retry-failed-launcher");
  await assert.rejects(runTaskResume(f, retried.terminal, {
    resumeTerminalTaskRun: async (...args) => {
      await resumeTerminalTaskRun(...args);
      throw Object.assign(new Error("fixture terminal save failure"), { code: "EACCES" });
    },
  }), { code: "terminal_runner_failed" });
  const moved = await getTask(f.root, f.task.project, f.task.id);
  assert.equal(moved.run.runId, retried.terminal.runId);
  assert.ok((await f.record(f.terminal.id)).taskResume);
  const recovered = await f.open("retry-partial-transfer");
  await runTaskResume(f, recovered.terminal, { pid: 500002 });
  const final = await getTask(f.root, f.task.project, f.task.id);
  assert.equal(final.run.runId, recovered.terminal.runId);
  assert.equal(final.attempts, 1); assert.equal(final.nativeRunHistory.length, 2);
  assert.deepEqual(final.execution, f.task.execution);
});

for (const boundary of ["before_start", "after_start"]) for (const change of ["completed", "reassigned", "new_attempt", "live_worker"]) {
  test(`ordinary native reopen refuses ${change} ${boundary} without changing the task`, async t => {
    const f = await stoppedNativeTask(t);
    const opened = await f.open();
    const changed = structuredClone(f.task);
    if (change === "completed") changed.status = "completed";
    if (change === "reassigned") changed.assignedAgentId = "another-agent";
    if (change === "new_attempt") { changed.attempts++; changed.execution.attempt++; }
    const mutate = async () => {
      if (change === "live_worker") f.alive.add(f.task.run.workerPid);
      else { changed.revision++; await f.replaceTask(changed); }
    };
    if (boundary === "before_start") await mutate();
    let spawned = false;
    await assert.rejects(runTaskResume(f, opened.terminal, { beforeSpawn: async () => {
      spawned = true; if (boundary === "after_start") await mutate();
    } }), { code: "terminal_task_resume_changed" });
    assert.equal(spawned, boundary === "after_start");
    assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), changed);
    f.alive.delete(f.task.run.workerPid);
  });
}

test("ordinary native reopen refuses unknown task identity and selecting a different conversation", async t => {
  const f = await stoppedNativeTask(t);
  const unknown = { ...f.task, run: { ...f.task.run, runnerPid: null, workerPid: null } };
  await f.replaceTask(unknown);
  await assert.rejects(f.open(), { code: "terminal_task_resume_changed" });
  await f.replaceTask(f.task);
  await assert.rejects(f.open(randomUUID(), { ...f.deps, listTasks: async () => [f.task, { ...f.task, id: "another-claim" }] }),
    { code: "terminal_task_resume_changed" });
  const otherId = randomUUID();
  await writeFile(path.join(f.stopped.homeDirectory, "sessions", "2026", "09", "09", `rollout-${otherId}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: otherId, source: "cli", cwd: f.cwd } }) + "\n");
  await writeFile(f.terminalFile, JSON.stringify({ ...f.stopped, previousNativeSessionIds: [otherId] }));
  const catalog = await listTerminalSessions(f.root, { project: f.task.project, terminalId: f.terminal.id }, f.deps);
  const session = catalog.sessions.find(item => item.id === otherId);
  assert.ok(session);
  await assert.rejects(openTerminal(f.root, { project: f.task.project, terminalId: f.terminal.id,
    expectedRevision: f.stopped.revision, requestId: "wrong-conversation", sessionId: otherId, expectedSessionVersion: session.version }, f.deps),
  { code: "terminal_task_resume_changed" });
  assert.deepEqual(await getTask(f.root, f.task.project, f.task.id), f.task);
  assert.equal((await f.record(f.terminal.id)).nativeSessionId, f.stopped.nativeSessionId);
  assert.equal(f.launches.length, 1);
});

test("ordinary native reopen keeps the fresh conversation handoff gate after early exit", async t => {
  const f = await stoppedNativeTask(t), newId = randomUUID();
  const fresh = await openTerminal(f.root, { project: f.task.project, terminalId: f.terminal.id,
    expectedRevision: f.stopped.revision, requestId: "fresh-before-ordinary", allowNewSession: true }, f.deps);
  await runTaskResume(f, fresh.terminal, { afterSpawn: async () => {
    await writeFile(path.join(f.stopped.homeDirectory, "sessions", "2026", "09", "09", `rollout-${newId}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: newId, source: "cli", cwd: f.cwd } }) + "\n");
  } });
  const stopped = await f.record(f.terminal.id);
  assert.equal(stopped.nativeSessionId, newId);
  assert.equal(stopped.sessionRecovery.state, "starting");
  const resumed = await f.open("resume-fresh-before-handoff");
  await runTaskResume(f, resumed.terminal, { pid: 500002, afterSpawn: async options => {
    assert.deepEqual(options.args.slice(0, 2), ["resume", newId]);
    assert.match(options.args.at(-1), /cli_link_read_session_handoff/);
    const env = { ...f.env, KELIVO_BRIDGE_RUN_ID: resumed.terminal.runId };
    const current = await getTask(f.root, f.task.project, f.task.id);
    const report = { project: current.project, taskId: current.id, agentId: f.terminal.agentId,
      expectedRevision: current.revision, status: "completed", summary: "Finished resumed work" };
    await assert.rejects(updateTerminalTask(f.root, report, { ...f.deps, env }), { code: "recovery_context_required" });
    await readTerminalSessionHandoff(f.root, { project: current.project, terminalId: f.terminal.id }, { ...f.deps, env });
    await updateTerminalTask(f.root, report, { ...f.deps, env });
  } });
  const final = await getTask(f.root, f.task.project, f.task.id);
  assert.equal(final.status, "completed"); assert.equal(final.attempts, 1);
  assert.equal(final.nativeRunHistory.length, 2);
});

test("fresh reopen refuses a missing handoff before replacing an in-progress run", async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, { ...f.input, recover: false }, f.deps);
  const old = await startSynthetic(f, terminal);
  await registerAgent(f.root, { project: f.input.project, agentId: terminal.agentId, agentType: "codex", runtime: "external" });
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: terminal.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminal.id, KELIVO_BRIDGE_RUN_ID: terminal.runId };
  let task = await createTask(f.root, { project: f.input.project, taskId: "missing-context", title: "Keep original work", goal: "Keep work", cwd: f.cwd });
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision }, { ...f.deps, env });
  await old.finish();
  const stopped = await f.record(terminal.id);
  await assert.rejects(openTerminal(f.root, { project: task.project, terminalId: terminal.id, expectedRevision: stopped.revision,
    requestId: "no-lost-handoff", allowNewSession: true }, f.deps), { code: "recovery_context_unavailable" });
  assert.equal(f.launches.length, 1); assert.equal((await f.record(terminal.id)).runId, terminal.runId);
  assert.deepEqual(await getTask(f.root, task.project, task.id), task);
});

test("scheduled messages keep multiline content and exact native session identity for both CLIs", async t => {
  for (const agentType of ["codex", "claude"]) {
    const f = await fixture(t), queued = [];
    f.deps.codexQueueAvailable = true;
    const created = await createTerminal(f.root, { ...f.input, agentType, channelId: agentType + "-a" }, f.deps);
    const run = await startSynthetic(f, created.terminal);
    const sessionId = randomUUID();
    const file = path.join(f.root, ".runtime/terminals", f.input.project, created.terminal.id + ".json");
    await writeFile(file, JSON.stringify({ ...await f.record(created.terminal.id), nativeSessionId: sessionId }));
    await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
    const input = { project: f.input.project, terminalId: created.terminal.id, nativeSessionId: sessionId, fromAgentId: "controller", body: "Line one\nLine two" };
    try {
      const deps = { ...f.deps, queueCodexMessage: async (record, body) => { queued.push({ sessionId: record.nativeSessionId, body }); return { state: "queued" }; } };
      const delivered = await queueScheduledTerminalMessage(f.root, input, deps);
      assert.equal(delivered.nativeSessionId, sessionId);
      if (agentType === "codex") {
        assert.equal(delivered.state, "queued"); assert.deepEqual(queued, [{ sessionId, body: input.body }]);
        assert.equal((await queueScheduledTerminalMessage(f.root, input, { ...deps, queueCodexMessage: async () => { throw new Error("PRIVATE_QUEUE_ERROR"); } })).state, "unconfirmed");
      } else {
        assert.equal(delivered.state, "mailbox_queued"); assert.equal(delivered.automaticPickup, true);
        const mail = await readMessages(f.root, { project: input.project, toAgentId: created.terminal.agentId, targetSessionId: sessionId });
        assert.equal(mail[0].targetSessionId, sessionId); assert.equal(mail[0].body, input.body);
        assert.deepEqual(await readMessages(f.root, { project: input.project, toAgentId: created.terminal.agentId, targetSessionId: randomUUID() }), []);
      }
      await assert.rejects(queueScheduledTerminalMessage(f.root, { ...input, nativeSessionId: randomUUID() }, deps), { code: "terminal_identity_unconfirmed" });
    } finally { await run.finish(); }
    await writeFile(file, JSON.stringify({ ...await f.record(created.terminal.id), nativeSessionId: sessionId }));
    await assert.rejects(queueScheduledTerminalMessage(f.root, input, f.deps), { code: "terminal_not_ready" });
  }
});

for (const agentType of ["codex", "claude"]) test(`${agentType} rejects Magpie diagnostics before creating or changing a window and repairs old choices`, async t => {
  const f = await fixture(t), magpieId = `magpie:${agentType}`, normalId = `${agentType}-a`;
  f.channels.push({ ...f.channels.find(channel => channel.id === normalId), id: magpieId, isCurrent: true });
  const input = { ...f.input, agentType, channelId: magpieId, channelDiagnostics: true, deferOpen: true };
  for (const channelId of [magpieId, undefined])
    await assert.rejects(createTerminal(f.root, { ...input, channelId }, f.deps), { code: "magpie_route_unsupported" });
  assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals.length, 0);
  assert.equal(f.launches.length, 0);
  const created = await createTerminal(f.root, { ...input, channelDiagnostics: false }, f.deps);
  assert.equal(created.terminal.canCaptureDiagnostics, false);
  assert.equal((await createTerminal(f.root, { ...input, channelDiagnostics: false }, f.deps)).duplicate, true);
  const id = created.terminal.id, file = path.join(f.root, ".runtime/terminals", f.input.project, id + ".json");
  const before = await readFile(file, "utf8");
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: id, expectedRevision: created.terminal.revision,
    requestId: "enable-unsupported", channelDiagnostics: true }, f.deps), { code: "magpie_route_unsupported" });
  assert.equal(await readFile(file, "utf8"), before);
  // A pre-fix record can still turn diagnostics off without reselecting its channel.
  await writeFile(file, JSON.stringify({ ...JSON.parse(before), channelDiagnostics: true }));
  const fixed = await configureTerminal(f.root, { project: f.input.project, terminalId: id, expectedRevision: created.terminal.revision,
    requestId: "repair-old-choice", channelDiagnostics: false }, f.deps);
  assert.equal(fixed.terminal.channelDiagnostics, false);
  const switched = await configureTerminal(f.root, { project: f.input.project, terminalId: id, expectedRevision: fixed.terminal.revision,
    requestId: "supported-channel", channelId: normalId, channelDiagnostics: true }, f.deps);
  assert.equal(switched.terminal.canCaptureDiagnostics, true); assert.equal(switched.terminal.channelDiagnostics, true);
  const valid = await readFile(file, "utf8");
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: id, expectedRevision: switched.terminal.revision,
    requestId: "inherited-unsupported", channelId: magpieId }, f.deps), { code: "magpie_route_unsupported" });
  assert.equal(await readFile(file, "utf8"), valid);
  assert.equal(f.launches.length, 0);
});

test("diagnostic launch choices are opt-in, idempotent and owned by the exact CLI runner", async t => {
  const f = await fixture(t), captured = [], closed = [];
  const prepare = f.deps.prepareChannel;
  f.deps.prepareChannel = async options => {
    const prepared = await prepare(options);
    if (options.routeConnection) await options.routeConnection({ channel: prepared.channel, baseUrl: "https://fixture.invalid/v1" });
    return prepared;
  };
  f.deps.startDiagnostics = async options => {
    captured.push(options); let done = false;
    return { baseUrl: "http://127.0.0.1:12345/fixture/v1", close: async () => { if (!done) { closed.push(options.runId); done = true; } } };
  };
  const legacy = await createTerminal(f.root, f.input, f.deps);
  assert.equal(legacy.terminal.channelDiagnostics, false);
  const input = { ...f.input, requestId: "with-diagnostics", channelDiagnostics: true };
  const created = await createTerminal(f.root, input, f.deps);
  assert.equal(created.terminal.channelDiagnostics, true); assert.equal(created.terminal.canCaptureDiagnostics, true);
  assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
  await assert.rejects(createTerminal(f.root, { ...input, channelDiagnostics: false }, f.deps), { code: "request_conflict" });
  const cc = await createTerminal(f.root, { ...input, requestId: "claude-diagnostics", agentType: "claude", channelId: "claude-a" }, f.deps);
  assert.equal(cc.terminal.channelDiagnostics, true); assert.equal(cc.terminal.canCaptureDiagnostics, true);
  let claimRecord;
  f.deps.listTasks = async () => claimRecord ? [{ id: "owned-task", project: f.input.project, status: "in_progress", assignedAgentId: claimRecord.agentId, attempts: 2,
    execution: { agentId: claimRecord.agentId, attempt: 2 }, run: { terminalId: claimRecord.id, runId: claimRecord.runId } }] : [];
  const run = await startSynthetic(f, created.terminal);
  try {
    assert.equal(captured.length, 1); assert.equal(captured[0].terminalId, created.terminal.id); assert.equal(captured[0].runId, created.terminal.runId);
    assert.doesNotMatch(JSON.stringify(captured), /private-fixture-key/);
    claimRecord = await f.record(created.terminal.id);
    const claimed = await captured[0].context();
    assert.equal(claimed.taskAssociation, "claimed"); assert.equal(claimed.taskId, "owned-task"); assert.equal(claimed.attempt, 2);
    claimRecord = { ...claimRecord, runId: randomUUID() };
    assert.equal((await captured[0].context()).taskAssociation, "unavailable", "a claim from another run is not attached");
  } finally { await run.finish(); }
  assert.deepEqual(closed, [created.terminal.runId]);
  const stopped = await f.record(created.terminal.id);
  const changed = await configureTerminal(f.root, { project: f.input.project, terminalId: stopped.id, expectedRevision: stopped.revision,
    requestId: "disable-diagnostics", channelDiagnostics: false }, f.deps);
  assert.equal(changed.terminal.channelDiagnostics, false);
});

for (const [agentType, protocol] of [["claude", "messages"], ["antigravity", "gemini"], ["antigravity", "chat-completions"]]) test(`${agentType} ${protocol} diagnostics belong to the runner and Claude live switching retains the proxy`, async t => {
  const f = await fixture(t), first = { id: `${agentType}-diag`, name: "Diagnostic fixture", agentType,
    host: "fixture.invalid", protocol, model: "fixture-model" };
  f.channels.push(first, { ...first, id: `${agentType}-second` });
  let captured, closed = 0;
  const prepare = f.deps.prepareChannel;
  f.deps.prepareChannel = async options => {
    const prepared = await prepare(options);
    prepared.env[agentType === "claude" ? "ANTHROPIC_BASE_URL" : "GOOGLE_GEMINI_BASE_URL"] = await options.routeConnection({ channel: prepared.channel, baseUrl: "https://fixture.invalid",
      privateHeaderNames: ["X-Private-Header"] });
    return prepared;
  };
  f.deps.startDiagnostics = async options => { captured = options; return { baseUrl: "http://127.0.0.1:12345/fixture", close: async () => { closed++; } }; };
  f.deps.claudeLiveChannel = async ({ channelId }) => ({ baseUrl: "https://fixture.invalid/" + channelId,
    channel: f.channels.find(item => item.id === channelId), headers: { "x-api-key": "PRIVATE_SELECTED_KEY" } });
  f.deps.hotReloadChannel = () => assert.fail("diagnostic Claude must retain its proxy address");
  f.deps.listTasks = async () => [];
  const created = await createTerminal(f.root, { ...f.input, agentType, channelId: first.id, channelDiagnostics: true }, f.deps);
  assert.equal(created.terminal.canCaptureDiagnostics, true);
  const run = await startSynthetic(f, created.terminal);
  try {
    assert.equal(captured.protocol, first.protocol); assert.equal(captured.client, agentType === "claude" ? "claude" : "antigravity-cli");
    assert.deepEqual(captured.privateHeaderNames, ["X-Private-Header"]);
    assert.equal(captured.dynamicRoute, agentType === "claude");
    assert.equal(run.invocations[0].env[agentType === "claude" ? "ANTHROPIC_BASE_URL" : "GOOGLE_GEMINI_BASE_URL"], "http://127.0.0.1:12345/fixture");
    assert.equal((await captured.context()).capture, true);
    if (agentType === "claude") {
      assert.equal((await captured.context()).route.channel.id, first.id);
      const before = await f.record(created.terminal.id);
      const switched = await configureTerminal(f.root, { project: before.project, terminalId: before.id, expectedRevision: before.revision,
        requestId: "switch-diag", applyToRunning: true, channelId: `${agentType}-second` }, f.deps);
      assert.equal(switched.terminal.channelSwitch.mode, "relay_reload");
      assert.equal((await captured.context()).route.channel.id, `${agentType}-second`);
      const after = await f.record(before.id);
      assert.equal(after.runId, before.runId); assert.equal(after.nativeSessionId, before.nativeSessionId);
      assert.doesNotMatch(JSON.stringify(after), /PRIVATE_SELECTED_KEY/);
    }
  } finally { await run.finish(); }
  assert.equal(closed, 1);
});

test("a Codex runner owns its live route while diagnostic capture remains off", async t => {
  const f = await fixture(t), prepare = f.deps.prepareChannel, routes = [], captured = [];
  const compatibilityUrl = "http://127.0.0.1:12345/persistent/v1";
  const proxyEnv = { HTTPS_PROXY: "http://fixture-proxy.invalid:7890" };
  f.deps.replayConnection = async (_root, { channelId }) => {
    assert.equal(channelId, f.input.channelId);
    return { upstream: "https://fixture.invalid/v1", baseUrl: compatibilityUrl };
  };
  f.deps.codexLiveChannel = async ({ channelId, upstream }) => {
    assert.equal(upstream, "https://fixture.invalid/v1", "resolve the network proxy for the unwrapped remote hop");
    return { channel: f.channels.find(row => row.id === channelId), baseUrl: compatibilityUrl,
      authorization: "Bearer fixture-live-key", proxyEnv };
  };
  let closed = 0;
  f.deps.startDiagnostics = async options => {
    captured.push(options);
    return { baseUrl: "http://127.0.0.1:12346/window/v1", close: async () => { closed++; } };
  };
  f.deps.listTasks = () => assert.fail("Routing with capture off does not read the task queue");
  f.deps.prepareChannel = async options => {
    const prepared = await prepare(options);
    routes.push(await options.routeConnection({ channel: prepared.channel, baseUrl: compatibilityUrl, proxyEnv: {} }));
    return prepared;
  };
  const created = await createTerminal(f.root, f.input, f.deps);
  const run = await startSynthetic(f, created.terminal);
  try {
    assert.deepEqual(routes, ["http://127.0.0.1:12346/window/v1"]);
    assert.equal(captured[0].dynamicRoute, true);
    assert.equal(captured[0].upstream, "https://fixture.invalid/v1", "the window owns the only compatibility retry");
    const context = await captured[0].context();
    assert.equal(context.capture, false);
    assert.equal(context.route.replayCompatibility, true);
    assert.equal(context.route.upstream, "https://fixture.invalid/v1");
    assert.deepEqual(context.route.proxyEnv, proxyEnv);
  } finally { await run.finish(); }
  assert.equal(closed, 1);
});

test("a diagnostic startup failure opens no native CLI and leaves a safe actionable status", async t => {
  const f = await fixture(t), created = await createTerminal(f.root, { ...f.input, channelDiagnostics: true }, f.deps);
  const original = f.deps.prepareChannel;
  const error = Object.assign(new Error("PRIVATE_DIAGNOSTIC_ERROR"), { name: "ChannelDiagnosticsError", code: "diagnostics_start_failed" });
  await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: created.terminal.id, runId: created.terminal.runId }, {
    ...f.deps, prepareChannel: async options => {
      const prepared = await original(options); await options.routeConnection({ channel: prepared.channel, baseUrl: "https://fixture.invalid/v1" }); return prepared;
    }, startDiagnostics: async () => { throw error; }, runCli: () => assert.fail("a failed diagnostic route must not silently bypass the user's choice"),
  }), { code: "diagnostics_start_failed" });
  const result = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(result.startupFailure, "diagnostics_start_failed"); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DIAGNOSTIC_ERROR/);
});

test("saved startup choices survive creation replays, native launches, settings and reopen", async t => {
  for (const agentType of ["codex", "claude"]) {
    const f = await fixture(t);
    const startup = { mode: "saved", trustWorkspace: true, skipWelcome: agentType === "claude", useWindowsSandbox: agentType === "codex", confirmFullAccess: false };
    const input = { ...f.input, agentType, channelId: agentType + "-a", startup,
      ...(agentType === "codex" ? { sandbox: "workspace-write", approvalPolicy: "on-request" } : { permissionMode: "plan" }) };
    const created = await createTerminal(f.root, input, f.deps);
    assert.deepEqual(created.terminal.startup, startup);
    assert.deepEqual((await f.record(created.terminal.id)).startup, startup);
    assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
    await assert.rejects(createTerminal(f.root, { ...input, startup: { ...startup, trustWorkspace: false } }, f.deps), { code: "request_conflict" });
    assert.equal(f.launches.length, 1);
    const run = await startSynthetic(f, created.terminal, { sessionId: "11111111-2222-4333-8444-555555555555", writeSession: true });
    try {
      const current = (await listTerminals(f.root, input.project, f.deps)).terminals[0];
      assert.equal(current.status, "running");
      assert.deepEqual(current.startup, startup);
      assert.equal(run.invocations.length, 1);
      assert.equal(run.invocations[0].args.includes("--dangerously-skip-permissions"), false);
      assert.equal(current[agentType === "codex" ? "sandbox" : "permissionMode"], agentType === "codex" ? "workspace-write" : "plan");
      await assert.rejects(configureTerminal(f.root, { project: input.project, terminalId: current.id, expectedRevision: current.revision, requestId: "running-startup", startup: { mode: "manual" } }, f.deps), { code: "terminal_busy" });
      if (agentType === "claude") await assert.rejects(configureTerminal(f.root, { project: input.project, terminalId: current.id, expectedRevision: current.revision, requestId: "hot-startup", applyToRunning: true, channelId: "claude-a", startup }, f.deps), { code: "invalid_request" });
    } finally { await run.finish(); }
    const current = (await listTerminals(f.root, input.project, f.deps)).terminals[0];
    const settings = { project: input.project, terminalId: current.id, expectedRevision: current.revision, requestId: "manual-startup", startup: { mode: "manual" } };
    const configured = await configureTerminal(f.root, settings, f.deps);
    assert.equal(configured.terminal.startup.mode, "manual");
    assert.equal(configured.terminal[agentType === "codex" ? "sandbox" : "permissionMode"], agentType === "codex" ? "workspace-write" : "plan");
    assert.equal((await configureTerminal(f.root, settings, f.deps)).duplicate, true);
    await assert.rejects(configureTerminal(f.root, { ...settings, startup: { mode: "saved" } }, f.deps), { code: "request_conflict" });
    await openTerminal(f.root, { project: input.project, terminalId: current.id, expectedRevision: configured.terminal.revision, requestId: "reopen-manual" }, f.deps);
    assert.equal(f.launches.length, 2); assert.equal(f.launches[1].startup.mode, "manual");
    assert.ok((await f.record(current.id)).history.some(entry => entry.event === "startup_prepared" && entry.applied.includes("trustWorkspace")));
  }
});

test("native task dispatch forwards startup choices and invalid settings open no new task window", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "claude", runtime: "external" });
  const input = { project: f.input.project, taskId: "startup-options", title: "Native startup", goal: "Synthetic delegation", cwd: f.cwd,
    kind: "coordination", replyToAgentId: "controller", channelId: "claude-a", model: "claude-fixture", effort: "xhigh", permissionMode: "plan",
    startup: { mode: "saved", trustWorkspace: true, skipWelcome: true } };
  const result = await openClaudeTask(f.root, input, f.deps);
  assert.equal(result.terminal.startup.skipWelcome, true); assert.equal(result.terminal.startup.trustWorkspace, true);
  assert.equal(f.launches[0].startup.mode, "saved"); assert.equal(f.launches[0].launchTaskId, input.taskId);
  assert.equal((await openClaudeTask(f.root, input, f.deps)).duplicate, true);
  await assert.rejects(openClaudeTask(f.root, { ...input, taskId: "bad-startup", startup: { mode: "unknown" } }, f.deps), { code: "invalid_request" });
  assert.equal(f.launches.length, 1);
});

test("native task dispatch retains explicit access through undefined optional permission fields", async t => {
  const f = await fixture(t), project = f.input.project;
  f.channels.push({ id: "antigravity-a", name: "Saved agy", agentType: "antigravity", host: "agy.example.invalid", model: "fixture-model", protocol: "gemini" });
  for (const agentType of ["codex", "claude", "antigravity"]) {
    const channel = f.channels.find(row => row.agentType === agentType);
    for (const fullAccess of [false, true]) {
      const taskId = `dispatch-${agentType}-${fullAccess}`;
      await createTask(f.root, { project, taskId, title: "Access fixture", goal: "Local test only", cwd: f.cwd });
      const opened = await openNativeTask(f.root, { project, taskId, agentType, cwd: f.cwd, channelId: channel.id, fullAccess }, f.deps);
      const record = { ...await f.record(opened.terminal.id), root: f.root };
      assert.equal(record.fullAccess, fullAccess);
      assert.equal(record.startup.mode, fullAccess ? "saved" : "manual");
      assert.equal(record.startup.trustWorkspace, fullAccess);
      const args = nativeCliCommand(record, { executable: "fixture.exe", channel }).args;
      if (agentType === "codex") {
        assert.equal(args[args.indexOf("--sandbox") + 1], fullAccess ? "danger-full-access" : "workspace-write");
        assert.equal(args[args.indexOf("--ask-for-approval") + 1], fullAccess ? "never" : "on-request");
      } else if (agentType === "claude") assert.equal(args[args.indexOf("--permission-mode") + 1], fullAccess ? "bypassPermissions" : "default");
      else assert.equal(args.includes("--dangerously-skip-permissions"), fullAccess);
      await writeFile(path.join(f.root, ".runtime/terminals", project, record.id + ".json"), JSON.stringify({ ...record, status: "exited" }));
      await configureTerminal(f.root, { project, terminalId: record.id, expectedRevision: record.revision, requestId: `rename-${taskId}`,
        title: "Rename only", permissionMode: undefined, sandbox: undefined, approvalPolicy: undefined }, f.deps);
      assert.equal((await f.record(record.id)).fullAccess, fullAccess, "omitted permission changes preserve the access choice");
    }
    for (const value of [null, agentType === "codex" ? "workspace-write" : "default"]) {
      const taskId = `explicit-${agentType}-${value ?? "native"}`;
      await createTask(f.root, { project, taskId, title: "Explicit permission fixture", goal: "Local test only", cwd: f.cwd });
      const permission = agentType === "codex" ? { sandbox: value } : { permissionMode: value };
      const opened = await openNativeTask(f.root, { project, taskId, agentType, cwd: f.cwd, channelId: channel.id, fullAccess: true, ...permission }, f.deps);
      const record = { ...await f.record(opened.terminal.id), root: f.root };
      assert.equal(record.fullAccess, undefined, "explicit permissions, including native default, take precedence");
      assert.equal(record.startup.mode, "manual");
      const args = nativeCliCommand(record, { executable: "fixture.exe", channel }).args;
      assert.equal(args.includes("danger-full-access") || args.includes("bypassPermissions") || args.includes("--dangerously-skip-permissions"), false);
    }
  }
});

test("native review dispatch prepares its isolated workspace and replay opens no second window", async t => {
  const f = await fixture(t), project = f.input.project;
  const parent = path.join(f.directory, "new-terminal-homes");
  await mkdir(parent);
  f.deps.baseEnv.CLI_LINK_TERMINAL_HOME_ROOT = parent;
  const git = args => {
    const result = spawnSync("git", args, { cwd: f.cwd, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
  };
  git(["init", "--quiet"]);
  git(["config", "user.email", "fixture@example.invalid"]); git(["config", "user.name", "Fixture"]);
  await writeFile(path.join(f.cwd, "scope.txt"), "Review this exact source.\n");
  git(["add", "scope.txt"]); git(["commit", "--quiet", "-m", "Fixture base"]);
  const task = await createTask(f.root, { project, taskId: "isolated-review", kind: "review", title: "Review fixture", goal: "Inspect only", cwd: f.cwd });
  await assert.rejects(createTerminal(f.root, { ...f.input, taskId: task.id }, f.deps), { code: "task_workspace_mismatch" });
  const input = { project, taskId: task.id, agentType: "codex", title: task.title, cwd: f.cwd, channelId: "codex-a", dispatchKey: task.revision };
  const opened = await openNativeTask(f.root, input, f.deps);
  const prepared = await getTask(f.root, project, task.id);
  assert.equal((await f.record(opened.terminal.id)).homeDirectory, path.join(parent, opened.terminal.id));
  delete f.deps.baseEnv.CLI_LINK_TERMINAL_HOME_ROOT;
  assert.ok(prepared.workspacePath); assert.notEqual(path.resolve(prepared.workspacePath), path.resolve(f.cwd));
  assert.equal(path.resolve(f.launches[0].cwd), path.resolve(prepared.workspacePath));
  assert.equal((await openNativeTask(f.root, input, f.deps)).terminal.id, opened.terminal.id);
  assert.equal(f.launches.length, 1); assert.equal(prepared.attempts, 0);
});

test("native task helper preserves explicit compaction thresholds and leaves omission at the CLI default", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "claude", runtime: "external" });
  const base = { project: f.input.project, title: "Native helper", goal: "Synthetic delegation", cwd: f.cwd,
    kind: "coordination", replyToAgentId: "controller", channelId: "claude-a", model: "claude-fixture",
    effort: "xhigh", permissionMode: "default" };
  for (const [taskId, choice, expected] of [["compact-explicit", { autoCompactTokens: 300000 }, 300000], ["compact-default", {}, 200000], ["compact-native-default", { autoCompactTokens: null }, null]]) {
    const input = { ...base, taskId, ...choice };
    const result = await openClaudeTask(f.root, input, f.deps);
    assert.equal(result.terminal.autoCompactTokens, expected);
    assert.equal((await f.record(result.terminalId)).autoCompactTokens, expected);
    assert.equal(f.launches.at(-1).autoCompactTokens, expected);
    const repeated = await openClaudeTask(f.root, input, f.deps);
    assert.equal(repeated.duplicate, true);
    assert.equal(repeated.terminalId, result.terminalId);
  }
  await assert.rejects(openClaudeTask(f.root, { ...base, taskId: "compact-invalid", autoCompactTokens: 99999 }, f.deps),
    { code: "invalid_request" });
  assert.equal(f.launches.length, 3, "replays and an invalid threshold never launch another terminal");
});

test("native task helper opens a window while a watch coordinator holds its lock, without exposing the task to it", async t => {
  const f = await fixture(t);
  const project = f.input.project;
  const { parent } = await useLocalTerminalStorage(f);
  await mkdir(f.root, { recursive: true });
  const releaseCoordinator = await acquireDirectoryLock(path.join(f.root, ".coordinator.lock"), { waitMs: 0 });
  t.after(() => releaseCoordinator());
  await registerAgent(f.root, { project, agentId: "controller", agentType: "claude", runtime: "external" });
  await registerAgent(f.root, { project, agentId: "cli-claude", agentType: "claude", runtime: "cli" });
  const base = { project, title: "Native helper", goal: "Synthetic delegation", cwd: f.cwd, kind: "coordination",
    replyToAgentId: "controller", channelId: "claude-a", model: "claude-fixture", effort: "xhigh", permissionMode: "default" };
  // What a native watch coordinator would do with a task at this moment (dry run of one pass).
  const pass = taskId => schedulePass({ root: f.root, project, taskId, native: true, nativeEffort: "xhigh", nativePermissionMode: "default" }, f.deps);
  await createTask(f.root, { ...base, taskId: "unreserved-control", maxAttempts: 1 });
  assert.equal((await pass("unreserved-control")).action, "would_open_native", "an unreserved task would be taken by the coordinator");

  const seen = [];
  const deps = { ...f.deps,
    getTask: async (...args) => { const task = await getTask(...args); seen.push([task.targetAgentId, (await pass(task.id)).action]); return task; },
    launch: async record => { seen.push([record.agentId, (await pass(record.launchTaskId)).action]); return f.deps.launch(record); } };
  const input = { ...base, taskId: "while-coordinating" };
  const [result, replay] = await Promise.all([openClaudeTask(f.root, input, deps), openClaudeTask(f.root, input, deps)]);
  assert.equal(f.launches.length, 1, "concurrent replays of one delegation open one window");
  assert.equal(f.launches[0].homeDirectory, path.join(parent, result.terminalId));
  assert.equal(replay.terminalId, result.terminalId);
  assert.ok(seen.length >= 2);
  for (const [agentId, action] of seen) {
    assert.equal(agentId, result.agentId, "the task is reserved to the window's agent before any window work");
    assert.equal(action, "waiting_for_channel", "the coordinator neither claims nor opens a window for it");
  }
  const task = await getTask(f.root, project, input.taskId);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts], ["pending", result.agentId, 0]);
  assert.equal(result.agentId, `terminal-claude-${result.terminalId}`);
  await assert.rejects(createTerminal(f.root, { ...f.input, project, requestId: "reuse-terminal-id", terminalId: result.terminalId }, f.deps), { code: "request_conflict" });
  await assert.rejects(createTerminal(f.root, { ...f.input, project, requestId: "bad-terminal-id", terminalId: "../x" }, f.deps), { code: "invalid_request" });
  await assert.rejects(acquireDirectoryLock(path.join(f.root, ".coordinator.lock"), { waitMs: 0 }), { code: "LOCK_BUSY" }, "the coordinator lock is untouched");

  // A receipt left by an earlier helper version, whose task was created unreserved, is reserved on replay.
  const legacy = { ...base, taskId: "legacy-preparing" };
  await createTask(f.root, { ...base, taskId: legacy.taskId, maxAttempts: 1 });
  await writeFile(path.join(f.root, ".runtime", "native-delegations", project, legacy.taskId + ".json"), JSON.stringify({
    fingerprint: createHash("sha256").update(JSON.stringify(legacy)).digest("hex"), taskId: legacy.taskId, state: "preparing" }));
  const reopened = await openClaudeTask(f.root, legacy, f.deps);
  assert.equal((await getTask(f.root, project, legacy.taskId)).targetAgentId, reopened.agentId);
  // One interrupted after its receipt but before its task existed continues with a planned window ID.
  const unborn = { ...base, taskId: "legacy-no-task" };
  await writeFile(path.join(f.root, ".runtime", "native-delegations", project, unborn.taskId + ".json"), JSON.stringify({
    fingerprint: createHash("sha256").update(JSON.stringify(unborn)).digest("hex"), taskId: unborn.taskId, state: "preparing" }));
  const born = await openClaudeTask(f.root, unborn, f.deps);
  assert.equal(born.agentId, `terminal-claude-${born.terminalId}`);
  assert.equal((await getTask(f.root, project, unborn.taskId)).targetAgentId, born.agentId);
  assert.equal((await openClaudeTask(f.root, unborn, f.deps)).terminalId, born.terminalId, "a replay reuses the same window");
  await registerAgent(f.root, { project, agentId: "someone-else", agentType: "claude", runtime: "external" });
  const foreign = { ...base, taskId: "legacy-foreign" };
  await createTask(f.root, { ...base, taskId: foreign.taskId, targetAgentId: "someone-else", maxAttempts: 1 });
  await writeFile(path.join(f.root, ".runtime", "native-delegations", project, foreign.taskId + ".json"), JSON.stringify({
    fingerprint: createHash("sha256").update(JSON.stringify(foreign)).digest("hex"), taskId: foreign.taskId, state: "preparing" }));
  await assert.rejects(openClaudeTask(f.root, foreign, f.deps), { code: "task_not_available" });
  assert.equal(f.launches.length, 3);

  // A window whose task was reserved to another window after its launch check opens nothing.
  const raced = await createTask(f.root, { ...base, taskId: "raced", maxAttempts: 1 });
  await updateTask(f.root, { project, taskId: raced.id, expectedRevision: raced.revision, targetAgentId: "someone-else" });
  const refused = await openNativeClaudeTask(f.root, { project, taskId: raced.id, title: "Raced", cwd: f.cwd, channelId: "claude-a",
    model: "claude-fixture", effort: "xhigh", permissionMode: "default" }, { ...f.deps, getTask: async () => raced });
  assert.equal(refused.action, "attention_required");
  assert.equal(refused.terminal.status, "error");
  assert.equal(f.launches.length, 3, "the refused window never launches");
  assert.equal((await getTask(f.root, project, raced.id)).targetAgentId, "someone-else", "the other window keeps its reservation");
});

test("a startup task is scoped, idempotent and belongs only to its requested launch", async t => {
  const f = await fixture(t);
  const task = { id: "startup-task", status: "pending", attempts: 0, maxAttempts: 1, cwd: f.cwd };
  const deps = { ...f.deps, getTask: async (root, project, id) => {
    assert.equal(root, f.root); assert.equal(project, f.input.project); assert.equal(id, task.id); return task;
  } };
  const input = { ...f.input, taskId: task.id };
  const created = await createTerminal(f.root, input, deps);
  assert.equal(created.terminal.launchTaskId, task.id);
  assert.equal((await createTerminal(f.root, input, deps)).duplicate, true);
  assert.equal(f.launches.length, 1);
  await assert.rejects(createTerminal(f.root, { ...input, taskId: "different" }, deps), { code: "request_conflict" });
  const record = await f.record(created.terminal.id);
  for (const agentType of ["codex", "claude"]) {
    const args = nativeCliCommand({ ...record, root: f.root, agentType }, { executable: "fixture", channel: { model: "fixture" } }).args;
    assert.match(args.at(-1), /taskId=startup-task/);
    assert.match(args.at(-1), /not a claim/);
  }
  record.status = "exited";
  await writeFile(path.join(f.root, ".runtime", "terminals", input.project, record.id + ".json"), JSON.stringify(record));
  const opened = await openTerminal(f.root, { project: input.project, terminalId: record.id,
    expectedRevision: record.revision, requestId: "ordinary-reopen" }, deps);
  assert.equal(opened.terminal.launchTaskId, null);
  assert.ok(!nativeCliCommand(f.launches.at(-1), { executable: "fixture", channel: {} }).args.some(arg => arg.includes("startup-task")));
});

test("startup task rejects exhausted, foreign and wrong-workspace work before launching", async t => {
  const f = await fixture(t);
  for (const patch of [{ status: "completed" }, { attempts: 1 }, { targetAgentId: "someone-else" }, { cwd: f.directory }, { cwd: null }]) {
    await assert.rejects(createTerminal(f.root, { ...f.input, taskId: "startup-task" }, {
      ...f.deps, getTask: async () => ({ status: "pending", attempts: 0, maxAttempts: 1, cwd: f.cwd, ...patch }),
    }), e => ["task_not_available", "task_workspace_mismatch"].includes(e.code));
  }
  assert.equal(f.launches.length, 0);
});

test("a deferred window can receive its real first task before one native launch", async t => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, deferOpen: true }, f.deps);
  assert.equal(created.action, "created"); assert.equal(f.launches.length, 0);
  const task = { id: "first-real-task", status: "pending", attempts: 0, maxAttempts: 1, cwd: f.cwd };
  const input = { project: f.input.project, terminalId: created.terminal.id,
    expectedRevision: created.terminal.revision, requestId: "open-with-first-task", taskId: task.id };
  const deps = { ...f.deps, getTask: async () => task };
  const opened = await openTerminal(f.root, input, deps);
  assert.equal(opened.terminal.id, created.terminal.id);
  assert.equal(opened.terminal.agentId, created.terminal.agentId);
  assert.equal(opened.terminal.launchTaskId, task.id);
  assert.equal(task.attempts, 0, "opening does not forge a native claim");
  assert.equal(f.launches.length, 1);
  assert.match(nativeCliCommand(f.launches[0], { executable: "synthetic-cli", channel: {} }).args.at(-1), /taskId=first-real-task/);
  assert.equal((await openTerminal(f.root, input, deps)).duplicate, true);
  assert.equal(f.launches.length, 1);
});

async function useLocalTerminalStorage(f) {
  const parent = path.join(f.directory, "local-homes");
  const profile = path.join(f.directory, "app-data");
  const file = path.join(profile, "CLI-Link", "terminal-homes.json");
  await mkdir(parent); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, roots: { [f.root]: parent } }));
  f.deps.baseEnv.LOCALAPPDATA = profile;
  return { parent, file };
}

test("panel storage comes from this data root and a replay keeps its saved home after local rollback", async t => {
  const f = await fixture(t), { parent, file } = await useLocalTerminalStorage(f);
  const server = createDashboard({ root: f.root, project: f.input.project,
    terminalService: { create: (root, input) => createTerminal(root, input, f.deps) },
    desktopWakeService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus: () => ({ configured: false }), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const token = (await (await fetch(url + "/api/session")).json()).controlToken;
    const post = (requestId, extra = {}) => fetch(url + "/api/terminals", { method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": token },
      body: JSON.stringify({ requestId, agentType: "codex", cwd: f.cwd, channelId: "codex-a",
        autoReceive: false, recover: false, deferOpen: true, ...extra }) });
    assert.equal((await post("unsafe", { terminalHomeRoot: f.directory })).status, 400);
    const first = await post("one");
    assert.equal(first.status, 202);
    const result = await first.json();
    assert.doesNotMatch(JSON.stringify(result), /local-homes|terminalHomeRoot|app-data/);
    const saved = await f.record(result.terminal.id);
    assert.equal(saved.homeDirectory, path.join(parent, saved.id));
    await writeFile(file, "{");
    const invalid = await post("two");
    assert.equal(invalid.status, 409);
    assert.equal((await invalid.json()).error, "Check the new terminal directory and local CLI settings.");
    await writeFile(file, JSON.stringify({ schemaVersion: 1, roots: {} }));
    const second = await post("two");
    assert.equal(second.status, 202);
    const fresh = await f.record((await second.json()).terminal.id);
    assert.equal(fresh.homeDirectory, path.join(f.deps.installationRoot, "homes", "terminals", fresh.id));
    const replay = await post("one");
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).terminal.id, saved.id);
    assert.deepEqual(await f.record(saved.id), saved);
    assert.deepEqual(f.launches, []);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

for (const agentType of ["codex", "claude", "antigravity"]) test(`a deferred ${agentType} window accepts a real targeted task without advertising readiness`, async t => {
  const f = await fixture(t);
  const { parent, file } = await useLocalTerminalStorage(f);
  f.channels.push({ id: "agy-a", name: "Saved agy", agentType: "antigravity", host: "agy.example.invalid", model: "agy-fixture", protocol: "antigravity" });
  const input = { ...f.input, agentType, channelId: { codex: "codex-a", claude: "claude-a", antigravity: "agy-a" }[agentType],
    deferOpen: true, autoReceive: false, recover: false };
  const deps = { ...f.deps, registerAgent };
  const created = await createTerminal(f.root, input, deps);
  const record = await f.record(created.terminal.id);
  assert.equal(record.homeDirectory, path.join(parent, created.terminal.id));
  assert.equal(record.installationRoot, f.deps.installationRoot);
  assert.deepEqual(await fs.readdir(parent), []);
  await writeFile(file, "{");
  assert.equal((await createTerminal(f.root, input, deps)).duplicate, true);
  await assert.rejects(createTerminal(f.root, { ...input, requestId: "new-after-invalid-setting" }, deps),
    { code: "invalid_cli_configuration" });
  assert.deepEqual(await f.record(created.terminal.id), record);
  const stateFile = path.join(f.root, f.input.project, "workflow-state.json");
  const initial = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(initial.agents.length, 1);
  assert.equal(initial.agents[0].agentId, created.terminal.agentId);
  assert.equal(initial.agents[0].runtime, "external");
  assert.equal(initial.agents[0].status, "unavailable");
  assert.equal(initial.agents[0].quality, "unknown");
  assert.equal(initial.agents[0].channel, null, "a saved choice is not a prepared native channel");
  assert.equal((await recommendAgent(f.root, { project: f.input.project, role: "implementer" })).selected, null);
  assert.equal(created.terminal.runId, null);
  assert.equal(created.terminal.nativeSessionId, null);
  assert.equal(f.launches.length, 0);
  await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  const task = await createTask(f.root, { project: f.input.project, taskId: "saved-first-task", title: "First real task",
    goal: "Execute the assigned work", cwd: f.cwd, maxAttempts: 1, targetAgentId: created.terminal.agentId, replyToAgentId: "controller" });
  assert.equal((await getTask(f.root, f.input.project, task.id)).attempts, 0);
  const opened = await openTerminal(f.root, { project: f.input.project, terminalId: created.terminal.id,
    expectedRevision: created.terminal.revision, requestId: "open-real-first", taskId: task.id }, deps);
  assert.equal(opened.terminal.launchTaskId, task.id);
  assert.equal(f.launches.length, 1);
  assert.equal((await getTask(f.root, f.input.project, task.id)).attempts, 0, "open is not a claim");
  await registerAgent(f.root, { project: f.input.project, agentId: created.terminal.agentId, agentType, runtime: "external",
    status: "available", quality: "normal", model: "actual-native-model", note: "Actual runner registration" });
  const beforeReplay = await readFile(stateFile);
  const replay = await createTerminal(f.root, input, deps);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.terminal.id, created.terminal.id);
  assert.deepEqual(await readFile(stateFile), beforeReplay, "deferred replay must not overwrite a runner or rewrite workflow history");
  assert.equal(f.launches.length, 1);
});

test("a failed deferred registration can be retried on the same saved window without a launch", async t => {
  const f = await fixture(t), input = { ...f.input, deferOpen: true };
  let reserved;
  await assert.rejects(createTerminal(f.root, input, { ...f.deps, registerAgent: async (root, agent) => {
    reserved = agent.agentId;
    throw Object.assign(new Error("Project is busy"), { code: "LOCK_BUSY" });
  } }), { code: "LOCK_BUSY" });
  assert.equal(f.launches.length, 0);
  const replay = await createTerminal(f.root, input, { ...f.deps, registerAgent });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.terminal.agentId, reserved);
  const task = await createTask(f.root, { project: f.input.project, title: "After registration", goal: "Actual task",
    cwd: f.cwd, targetAgentId: reserved, maxAttempts: 1 });
  assert.equal(task.attempts, 0);
  assert.equal(f.launches.length, 0);
});

test("a deferred replay refuses a conflicting agent identity without changing it", async t => {
  const f = await fixture(t), input = { ...f.input, deferOpen: true };
  const created = await createTerminal(f.root, input, f.deps);
  await registerAgent(f.root, { project: f.input.project, agentId: created.terminal.agentId, agentType: "claude", runtime: "desktop" });
  const stateFile = path.join(f.root, f.input.project, "workflow-state.json"), before = await readFile(stateFile);
  await assert.rejects(createTerminal(f.root, input, { ...f.deps, registerAgent }), /identity does not match the saved window/);
  assert.deepEqual(await readFile(stateFile), before);
  assert.equal(f.launches.length, 0);
});

test("startup task never restarts an open CLI and rechecks the task before spawn", async t => {
  const f = await fixture(t);
  let task = { status: "pending", attempts: 0, maxAttempts: 1, cwd: f.cwd };
  const deps = { ...f.deps, getTask: async () => task };
  const created = await createTerminal(f.root, { ...f.input, taskId: "startup-task" }, deps);
  const record = await f.record(created.terminal.id);
  await assert.rejects(openTerminal(f.root, { project: f.input.project, terminalId: record.id,
    expectedRevision: record.revision, requestId: "do-not-restart", taskId: "startup-task" }, deps), { code: "terminal_busy" });
  task = { ...task, status: "completed" };
  let spawned = false;
  await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: record.id, runId: record.runId }, {
    ...deps, runCli: async () => { spawned = true; return { exitCode: 0 }; },
  }), { code: "task_not_available" });
  assert.equal(spawned, false);
  assert.equal(f.launches.length, 1);
});

test("window preferences survive configure and reopen without leaking to another window", async t => {
  const f = await fixture(t);
  const input = { ...f.input, agentType: "claude", channelId: "claude-a", model: "claude-opus-5-5[1M]", effort: "xhigh", permissionMode: "bypassPermissions" };
  const first = (await createTerminal(f.root, input, f.deps)).terminal;
  const other = (await createTerminal(f.root, { ...input, requestId: "other-preferences", effort: "low", permissionMode: "plan" }, f.deps)).terminal;
  const stored = await f.record(first.id);
  stored.status = "exited";
  await writeFile(path.join(f.root, ".runtime", "terminals", input.project, first.id + ".json"), JSON.stringify(stored));
  const configured = await configureTerminal(f.root, { project: input.project, terminalId: first.id,
    requestId: "configure-preferences", expectedRevision: first.revision, effort: "max", permissionMode: "dontAsk" }, f.deps);
  assert.equal(configured.terminal.effort, "max");
  const reopened = await openTerminal(f.root, { project: input.project, terminalId: first.id,
    requestId: "reopen-preferences", expectedRevision: configured.terminal.revision }, f.deps);
  const record = await f.record(first.id);
  assert.equal(record.model, "claude-opus-5-5[1M]");
  assert.equal(record.effort, "max");
  assert.equal(record.permissionMode, "dontAsk");
  assert.equal((await f.record(other.id)).effort, "low");
  const command = nativeCliCommand({ ...record, root: f.root }, { executable: "fixture", channel: { model: "wrong-channel-default" } });
  assert.equal(command.args[command.args.indexOf("--model") + 1], "claude-opus-5-5[1M]");
  assert.equal(command.args[command.args.indexOf("--effort") + 1], "max");
  assert.equal(command.args[command.args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(reopened.terminal.permissionMode, "dontAsk");
});

test("Codex keeps manual Windows read-only launches out of sandbox onboarding without granting trust", () => {
  const record = { agentType: "codex", root: process.cwd(), cwd: process.cwd(), project: "fixture",
    sandbox: "read-only", approvalPolicy: "never", startup: { mode: "manual", trustWorkspace: true, useWindowsSandbox: true } };
  const option = 'windows.sandbox="unelevated"';
  const launch = (changes, prepared = {}, platform = "win32") => nativeCliCommand({ ...record, ...changes },
    { executable: "fixture.exe", channel: {}, ...prepared }, { platform }).args;
  for (const nativeSessionId of [null, randomUUID()]) {
    for (const nativeControlEnabled of [false, true]) {
      const args = launch({ nativeSessionId, nativeControlEnabled });
      const configs = [args];
      if (nativeControlEnabled) {
        const { server, client } = codexControlArgs(args);
        configs.push(server, client);
      }
      for (const config of configs) {
        assert.equal(config.filter(value => value === option).length, 1);
        assert.equal(config[config.indexOf(option) - 1], "-c");
        assert.ok(!config.some(value => /trust_level|setup_acknowledged|hide_full_access_warning/.test(value)));
      }
      assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
      assert.equal(args[args.indexOf("--ask-for-approval") + 1], "never");
    }
  }
  assert.ok(launch({ startup: { mode: "saved", trustWorkspace: true }, approvalPolicy: "on-request" }).includes(option));
  assert.ok(launch({ sandbox: null }, { sandboxMode: "read-only" }).includes(option));
  assert.ok(!launch({}, {}, "linux").includes(option));
  assert.ok(!launch({ startup: { mode: "saved", useWindowsSandbox: true } }).includes(option));
  for (const windowsSandbox of ["elevated", "unelevated"])
    assert.ok(!launch({}, { windowsSandbox }).some(value => value.startsWith("windows.sandbox=")));
  for (const sandbox of [null, "workspace-write", "danger-full-access", "managed"])
    assert.ok(!launch({ sandbox }, { sandboxMode: sandbox ? "read-only" : null }).includes(option));
  assert.ok(!launch({ sandbox: null, fullAccess: true }, { sandboxMode: "read-only" }).includes(option));
});

test("Codex reopens an old writable record with the read-only turn's original access", async context => {
  const scenario = await fixture(context);
  const input = { ...scenario.input, sandbox: "read-only", approvalPolicy: "never" };
  const first = (await createTerminal(scenario.root, input, scenario.deps)).terminal;
  const saved = await scenario.record(first.id);
  const prepared = { executable: "scenario.exe", channel: scenario.channels[0] };
  const command = values => nativeCliCommand({ ...saved, root: scenario.root, ...values }, prepared).args;
  assert.ok(command({}).includes('sandbox_mode="read-only"'));
  assert.ok(command({}).includes('approval_policy="never"'));
  assert.ok(!command({ approvalPolicy: null }).some(arg => arg.startsWith("approval_policy=")));
  assert.ok(!command({ nativeControlEnabled: true }).some(arg => arg.startsWith("sandbox_mode=")));
  const sessionId = randomUUID(), turnId = randomUUID();
  const folder = path.join(saved.homeDirectory, "sessions", "2026", "12", "17");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, `rollout-${sessionId}.jsonl`), [
    { type: "session_meta", payload: { id: sessionId, source: "cli", cwd: scenario.cwd } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
    { type: "turn_context", payload: { turn_id: turnId, model: "fixture", effort: "max",
      sandbox_policy: { type: "read-only" }, approval_policy: "never" } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: sessionId, thread_settings: {
      model: "fixture", reasoning_effort: "max", permission_profile: { type: "managed" },
      active_permission_profile: { id: ":workspace" }, approval_policy: "on-request" } } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turnId } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(path.join(scenario.root, ".runtime", "terminals", input.project, first.id + ".json"),
    JSON.stringify({ ...saved, nativeSessionId: sessionId, status: "exited", sandbox: "workspace-write", approvalPolicy: "on-request" }));
  const { terminals } = await listTerminals(scenario.root, input.project, scenario.deps);
  assert.equal(terminals[0].sandbox, "read-only");
  assert.equal(terminals[0].approvalPolicy, "never");
  const reopened = await openTerminal(scenario.root, { project: input.project, terminalId: first.id,
    requestId: "reopen-read-only", expectedRevision: saved.revision }, scenario.deps);
  const synthetic = await startSynthetic(scenario, reopened.terminal);
  try {
    assert.equal(synthetic.invocations.length, 1);
    const { args } = synthetic.invocations[0];
    assert.deepEqual(args.slice(0, 2), ["resume", sessionId]);
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    assert.equal(args[args.indexOf("--ask-for-approval") + 1], "never");
    assert.ok(args.includes('sandbox_mode="read-only"'));
    assert.ok(args.includes('approval_policy="never"'));
  } finally { await synthetic.finish(); }
});

test("Codex Full access selected after a turn reaches the card and the resumed native launch", async t => {
  const f = await fixture(t);
  const input = { ...f.input, sandbox: "read-only", approvalPolicy: "on-request" };
  const first = (await createTerminal(f.root, input, f.deps)).terminal;
  const other = (await createTerminal(f.root, { ...input, requestId: "other-codex-preferences" }, f.deps)).terminal;
  const record = await f.record(first.id);
  record.status = "exited";
  record.nativeSessionId = randomUUID();
  const folder = path.join(record.homeDirectory, "sessions", "2026", "09", "30");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, `rollout-${record.nativeSessionId}.jsonl`), [
    { type: "session_meta", payload: { id: record.nativeSessionId, source: "cli", cwd: f.cwd } },
    { type: "turn_context", payload: { sandbox_policy: { type: "read-only" }, approval_policy: "on-request" } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: {
      permission_profile: { type: "disabled" }, active_permission_profile: { id: ":danger-full-access" }, approval_policy: "never" } } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(path.join(f.root, ".runtime", "terminals", input.project, first.id + ".json"), JSON.stringify(record));
  const cards = (await listTerminals(f.root, input.project, f.deps)).terminals;
  assert.equal(cards.find(card => card.id === first.id).sandbox, "danger-full-access");
  assert.equal(cards.find(card => card.id === first.id).approvalPolicy, "never");
  assert.equal(cards.find(card => card.id === other.id).sandbox, "read-only");
  const reopened = await openTerminal(f.root, { project: input.project, terminalId: first.id,
    requestId: "resume-native-full-access", expectedRevision: record.revision }, f.deps);
  const synthetic = await startSynthetic(f, reopened.terminal);
  try {
    assert.equal(synthetic.invocations.length, 1);
    const { args } = synthetic.invocations[0];
    assert.deepEqual(args.slice(0, 2), ["resume", record.nativeSessionId]);
    assert.equal(args[args.indexOf("--sandbox") + 1], "danger-full-access");
    assert.equal(args[args.indexOf("--ask-for-approval") + 1], "never");
    assert.equal((await f.record(other.id)).sandbox, "read-only");
  } finally { await synthetic.finish(); }
});

test("Codex resume uses same-session settings beyond 2 MiB even after a saved model fallback", async t => {
  const f = await fixture(t);
  const first = (await createTerminal(f.root, { ...f.input, model: "gpt-6.1-sol", effort: "max" }, f.deps)).terminal;
  const record = await f.record(first.id);
  record.status = "exited";
  record.model = "gpt-6-astra";
  record.recordedModel = "gpt-6.1-sol";
  record.nativeSessionId = randomUUID();
  record.preferenceOverrides = {};
  const folder = path.join(record.homeDirectory, "sessions", "2026", "10", "26");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(record.homeDirectory, "config.toml"), 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\n');
  await writeFile(path.join(folder, `rollout-${record.nativeSessionId}.jsonl`), [
    { type: "session_meta", payload: { id: record.nativeSessionId, source: "cli", cwd: f.cwd } },
    { type: "turn_context", timestamp: "2026-10-26T00:00:02.000Z", payload: { model: "gpt-6.1-sol", effort: "max",
      sandbox_policy: { type: "read-only" }, approval_policy: "on-request" } },
    { type: "response_item", payload: { content: "private-long-turn-" + "x".repeat(3 * 1024 * 1024) } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, first.id + ".json"), JSON.stringify(record));
  const card = (await listTerminals(f.root, f.input.project, f.deps)).terminals.find(item => item.id === first.id);
  assert.equal(card.model, "gpt-6.1-sol");
  assert.equal(card.preferenceSources.model, "native_session");
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: first.id,
    requestId: "resume-deep-native-preferences", expectedRevision: record.revision }, f.deps);
  const synthetic = await startSynthetic(f, reopened.terminal);
  try {
    assert.equal(synthetic.invocations.length, 1);
    const { args } = synthetic.invocations[0];
    assert.deepEqual(args.slice(0, 2), ["resume", record.nativeSessionId]);
    assert.equal(args[args.indexOf("--model") + 1], "gpt-6.1-sol");
    assert.ok(args.includes('model_reasoning_effort="max"'));
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    assert.equal(args[args.indexOf("--ask-for-approval") + 1], "on-request");
    assert.equal((await f.record(first.id)).model, "gpt-6.1-sol");
  } finally { await synthetic.finish(); }
});

test("clearing explicit permissions does not restore a legacy full access checkbox", async t => {
  const f = await fixture(t);
  const first = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", fullAccess: true }, f.deps)).terminal;
  const record = await f.record(first.id);
  record.status = "exited";
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, first.id + ".json"), JSON.stringify(record));
  const configured = await configureTerminal(f.root, { project: f.input.project, terminalId: first.id, requestId: "clear-permissions",
    expectedRevision: first.revision, permissionMode: null }, f.deps);
  assert.equal(configured.terminal.permissionMode, null);
  assert.equal((await f.record(first.id)).fullAccess, undefined);
});

test("window recency follows real use and activity rather than status priority or background heartbeats", async (t) => {
  const f = await fixture(t);
  const first = (await createTerminal(f.root, f.input, f.deps)).terminal;
  f.advance(1000);
  const second = (await createTerminal(f.root, { ...f.input, requestId: "create-second" }, f.deps)).terminal;
  let windows = (await listTerminals(f.root, f.input.project, f.deps)).terminals;
  assert.deepEqual(windows.map((entry) => entry.id), [second.id, first.id]);
  const firstRecord = await f.record(first.id);
  firstRecord.status = "exited";
  firstRecord.updatedAt = "2026-09-10T00:00:00.000Z";
  firstRecord.lastHeartbeatAt = firstRecord.updatedAt;
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, first.id + ".json"), JSON.stringify(firstRecord));
  windows = (await listTerminals(f.root, null, f.deps)).terminals;
  assert.deepEqual(windows.map((entry) => entry.id), [second.id, first.id], "Heartbeat must not reorder a list");
  f.advance(1000);
  await configureTerminal(f.root, { project: f.input.project, terminalId: first.id, expectedRevision: first.revision, requestId: "use-first", title: "Used first window" }, {
    ...f.deps, isAlive: () => false,
  });
  windows = (await listTerminals(f.root, null, f.deps)).terminals;
  assert.deepEqual(windows.map((entry) => entry.id), [first.id, second.id]);
  const withActivity = await listTerminals(f.root, null, { ...f.deps, readActivity: async (record) => record.id === second.id ? { updatedAt: "2026-09-10T01:00:00.000Z" } : null });
  assert.deepEqual(withActivity.terminals.map((entry) => entry.id), [second.id, first.id]);
});

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-terminals-"));
  const beforeCleanup = [];
  t.after(async () => {
    for (const close of beforeCleanup) await close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    return rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "store");
  const cwd = path.join(directory, "source");
  await mkdir(cwd);
  const channels = [
    { id: "codex-a", name: "Saved Codex A", agentType: "codex", host: "codex-a.example.invalid", model: "gpt-fixture", protocol: "responses" },
    { id: "渠道-" + "x".repeat(200), name: "Saved Codex B", agentType: "codex", host: "codex-b.example.invalid", model: null, protocol: "responses" },
    { id: "claude-a", name: "Saved Claude A", agentType: "claude", host: "claude.example.invalid", model: "claude-fixture", protocol: "messages" },
  ];
  const alive = new Set();
  const launches = [];
  const focuses = [];
  const registrations = [];
  const statuses = [];
  let clock = Date.parse("2026-09-09T12:00:00Z");
  const deps = {
    installationRoot: path.join(directory, "installation"), now: () => clock,
    baseEnv: { USERPROFILE: path.join(directory, "profile") },
    listChannels: async ({ agentType }) => channels.filter((entry) => entry.agentType === agentType),
    isAlive: (pid) => alive.has(pid),
    readProcessStartTimes: async () => [],
    launch: async (record) => { launches.push(structuredClone(record)); return { accepted: true, pid: 300001 }; },
    focus: async (record) => { focuses.push(record.windowKey); return { focused: true }; },
    prepareChannel: async ({ agentType, channelId, homeDirectory }) => {
      await mkdir(homeDirectory, { recursive: true });
      return { channel: channels.find((entry) => entry.id === channelId && entry.agentType === agentType), executable: "synthetic-cli.exe",
        env: { FIXTURE_PRIVATE_KEY: "private-fixture-key", KELIVO_BRIDGE_AGENT_ID: "old-unrelated-agent" }, sandboxMode: "danger-full-access", approvalPolicy: "never" };
    },
    codexLiveChannel: async ({ channelId }) => ({ channel: channels.find(entry => entry.id === channelId),
      baseUrl: "https://fixture.invalid/v1", authorization: "Bearer private-live-route-key" }),
    registerAgent: async (store, input) => { registrations.push(input); },
    heartbeatAgent: async () => {}, setAgentStatus: async (store, input) => { statuses.push(input); },
    trustApprovalHooks: async () => {},
    announce: () => {}, pid: 300002, heartbeatMs: 60000,
  };
  const input = { project: "terminal-fixture", title: "Native test terminal", cwd, agentType: "codex", channelId: channels[0].id, requestId: "create-fixture" };
  const record = async (id) => JSON.parse(await readFile(path.join(root, ".runtime", "terminals", input.project, `${id}.json`), "utf8"));
  return { directory, root, cwd, channels, alive, launches, focuses, registrations, statuses, deps, input, record, beforeCleanup, advance: (ms) => { clock += ms; } };
}

test("opt-in native control tracks the real executor and closes its server only after the display exits", async t => {
  const f = await fixture(t), events = [], enginePid = 300004;
  f.deps.trustApprovalHooks = async record => {
    assert.equal(record.nativeControlEnabled, false, "prelaunch hook trust must not require the server that is not started yet");
    assert.equal(record.nativeControl, undefined);
    events.push("hooks-trusted");
  };
  const created = (await createTerminal(f.root, { ...f.input, deferOpen: true, recover: false, autoReceive: false }, f.deps)).terminal;
  const opened = await openTerminal(f.root, { project: f.input.project, terminalId: created.id,
    expectedRevision: created.revision, requestId: "controlled-open", nativeControl: true }, f.deps);
  f.deps.startLiveControl = async (record, command, env) => {
    assert.deepEqual(events, ["hooks-trusted"]);
    assert.equal(record.nativeControlEnabled, true); events.push("server-started"); f.alive.add(enginePid);
    return { public: { state: "ready", id: randomUUID(), runId: record.runId, pid: enginePid },
      command: { ...command, args: ["--remote", "ws://127.0.0.1:12345", ...command.args] },
      env: { ...env, CLI_LINK_CODEX_CONTROL_TOKEN: "private-synthetic" },
      close: async () => { events.push("server-closed"); f.alive.delete(enginePid); } };
  };
  const run = await startSynthetic(f, opened.terminal);
  const running = await f.record(created.id);
  assert.equal(running.cliPid, enginePid); assert.equal(running.nativeControl.tuiPid, 300003);
  assert.ok(running.runnerCapabilities.includes("turn_interrupt"));
  assert.deepEqual(events, ["hooks-trusted", "server-started"]); assert.equal(run.invocations.length, 1);
  assert.equal(run.invocations[0].args[0], "--remote");
  assert.doesNotMatch(JSON.stringify(running), /private-synthetic/);
  await run.finish();
  assert.deepEqual(events, ["hooks-trusted", "server-started", "server-closed"]);
  assert.equal((await f.record(created.id)).nativeControl.state, "closed");
});

test("uncertain owned-server exit keeps the executor lease and reports unconfirmed termination", async t => {
  const f = await fixture(t), enginePid = 300004;
  const created = (await createTerminal(f.root, { ...f.input, deferOpen: true, recover: false, autoReceive: false }, f.deps)).terminal;
  const opened = await openTerminal(f.root, { project: f.input.project, terminalId: created.id,
    expectedRevision: created.revision, requestId: "controlled-open", nativeControl: true }, f.deps);
  let closes = 0;
  f.deps.startLiveControl = async (record, command, env) => {
    f.alive.add(enginePid);
    return { public: { state: "ready", id: randomUUID(), runId: record.runId, pid: enginePid }, command, env,
      close: async () => { closes++; throw Object.assign(Error("synthetic exit timeout"), { code: "termination_unconfirmed" }); } };
  };
  const run = await startSynthetic(f, opened.terminal);
  await assert.rejects(run.finish(), { code: "termination_unconfirmed" });
  const saved = await f.record(created.id);
  assert.equal(saved.cliPid, enginePid); assert.equal(saved.lastError, "termination_unconfirmed"); assert.equal(closes, 1);
  assert.equal(saved.nativeControl.state, "ready");
});

test("new windows follow CCS while explicit channels, models and existing windows remain fixed", async t => {
  const f = await fixture(t);
  f.channels[1].isCurrent = true;
  f.channels[1].model = "ccs-model";
  const auto = { ...f.input, channelId: undefined, requestId: "follow-ccs" };
  const created = (await createTerminal(f.root, auto, f.deps)).terminal;
  assert.equal(created.selectedChannelId, f.channels[1].id);
  const record = { ...(await f.record(created.id)), root: f.root };
  const prepared = { executable: "synthetic.exe", channel: f.channels[1] };
  const args = nativeCliCommand(record, prepared).args;
  assert.equal(args[args.indexOf("--model") + 1], "ccs-model");
  const override = nativeCliCommand({ ...record, model: "manual-model" }, prepared).args;
  assert.equal(override[override.indexOf("--model") + 1], "manual-model");
  const pinned = (await createTerminal(f.root, { ...f.input, requestId: "manual-channel" }, f.deps)).terminal;
  assert.equal(pinned.selectedChannelId, f.channels[0].id);
  f.channels[1].isCurrent = false;
  f.channels[0].isCurrent = true;
  assert.equal((await createTerminal(f.root, auto, f.deps)).terminal.selectedChannelId, created.selectedChannelId);
  assert.equal((await f.record(created.id)).selectedChannelId, created.selectedChannelId);
  const next = (await createTerminal(f.root, { ...auto, requestId: "follow-changed-ccs" }, f.deps)).terminal;
  assert.equal(next.selectedChannelId, f.channels[0].id);
  f.channels[0].isCurrent = false;
  await assert.rejects(createTerminal(f.root, { ...auto, requestId: "no-current" }, f.deps), { code: "channel_unavailable" });
});

test("shared selection creates from the list, leaves existing windows in place, and can return to fixed", async t => {
  const f = await fixture(t), listChannels = async () => f.channels;
  f.channels.push({ ...f.channels[0], id: "codex-b", name: "B" });
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, fallbackChannelKeys: ["codex:codex-b", "codex:codex-a"] }, { listChannels });
  const input = { ...f.input, channelId: undefined, channelMode: "shared-fallback", deferOpen: true, requestId: "create-shared" };
  const created = (await createTerminal(f.root, input, f.deps)).terminal;
  assert.equal(created.channelMode, "shared-fallback"); assert.equal(created.selectedChannelId, "codex-b");
  assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
  await assert.rejects(createTerminal(f.root, { ...input, channelMode: "fixed" }, f.deps), { code: "request_conflict" });
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, fallbackChannelKeys: ["codex:codex-a"] }, { listChannels });
  assert.equal((await f.record(created.id)).selectedChannelId, "codex-b");
  const fixed = await configureTerminal(f.root, { project: f.input.project, terminalId: created.id, expectedRevision: created.revision,
    requestId: "select-fixed", channelId: "codex-a", channelMode: "fixed" }, f.deps);
  assert.equal(fixed.terminal.channelMode, "fixed"); assert.equal(fixed.terminal.selectedChannelId, "codex-a");
  assert.equal(f.launches.length, 0);
  await assert.rejects(createTerminal(f.root, { ...input, requestId: "unsupported-client", agentType: "antigravity" }, f.deps), { code: "invalid_request" });
});

test("controller CC delegation uses the shared selection and rejects an empty list before creating a task", async t => {
  const f = await fixture(t), listChannels = async () => f.channels;
  await registerAgent(f.root, { project: f.input.project, agentId: "controller", agentType: "codex", runtime: "external" });
  const input = { project: f.input.project, taskId: "shared-dispatch", title: "Shared delegation", goal: "Local fixture only", cwd: f.cwd,
    kind: "coordination", replyToAgentId: "controller", channelMode: "shared-fallback", model: "claude-fixture", effort: "xhigh", permissionMode: "plan" };
  await assert.rejects(openClaudeTask(f.root, input, f.deps), { code: "shared_fallback_unavailable" });
  await assert.rejects(getTask(f.root, input.project, input.taskId));
  assert.equal(f.launches.length, 0);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, fallbackChannelKeys: ["claude:claude-a"] }, { listChannels });
  const result = await openClaudeTask(f.root, input, f.deps);
  assert.equal(result.terminal.channelMode, "shared-fallback"); assert.equal(result.terminal.selectedChannelId, "claude-a");
  assert.equal(f.launches[0].channelMode, "shared-fallback"); assert.equal(f.launches[0].launchTaskId, input.taskId);
  assert.equal((await openClaudeTask(f.root, input, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 1);
});

test("explicit access choices reach native launches while omitted legacy choices keep saved permissions", async t => {
  const f = await fixture(t);
  for (const agentType of ["codex", "claude"]) {
    const channel = f.channels.find(c => c.agentType === agentType);
    for (const fullAccess of [undefined, false, true]) {
      const input = { ...f.input, agentType, channelId: channel.id, fullAccess, autoCompactTokens: 200000,
        requestId: `access-${agentType}-${fullAccess}` };
      const created = await createTerminal(f.root, input, f.deps);
      const record = { ...(await f.record(created.terminal.id)), root: f.root };
      assert.equal(record.fullAccess, fullAccess);
      assert.equal(created.terminal.fullAccess, fullAccess ?? null);
      assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
      await assert.rejects(createTerminal(f.root, { ...input, fullAccess: fullAccess !== true }, f.deps), { code: "request_conflict" });
      for (const nativeSessionId of [null, "11111111-2222-4333-8444-555555555555"]) {
        const args = nativeCliCommand({ ...record, nativeSessionId }, { executable: "synthetic.exe", channel }).args;
        if (agentType === "codex") {
          assert.ok(args.includes("mcp_servers.cli_link.required=true"));
          assert.equal(args.includes("--sandbox"), fullAccess !== undefined);
          if (fullAccess !== undefined) {
            assert.equal(args[args.indexOf("--sandbox") + 1], fullAccess ? "danger-full-access" : "workspace-write");
            assert.equal(args[args.indexOf("--ask-for-approval") + 1], fullAccess ? "never" : "on-request");
          }
          assert.ok(args.includes("model_auto_compact_token_limit=200000"));
          assert.equal(args.includes("--autocompact"), false);
        } else {
          assert.equal(args.includes("--permission-mode"), fullAccess !== undefined);
          if (fullAccess !== undefined) assert.equal(args[args.indexOf("--permission-mode") + 1], fullAccess ? "bypassPermissions" : "default");
          assert.equal(args[args.indexOf("--autocompact") + 1], "200000");
        }
      }
      const file = path.join(f.root, ".runtime", "terminals", input.project, record.id + ".json");
      await writeFile(file, JSON.stringify({ ...record, status: "exited" }));
      await configureTerminal(f.root, { project: input.project, terminalId: record.id, expectedRevision: record.revision,
        requestId: `rename-${agentType}-${fullAccess}`, title: "Renamed only" }, f.deps);
      assert.equal((await f.record(record.id)).fullAccess, fullAccess);
    }
  }
  for (const fullAccess of [null, "true", 1, {}]) {
    await assert.rejects(createTerminal(f.root, { ...f.input, fullAccess }, f.deps), { code: "invalid_request" });
  }
});

async function startSynthetic(f, terminal, { sessionId, writeSession = false } = {}) {
  const stored = await f.record(terminal.id);
  const started = deferred();
  const close = deferred();
  const invocations = [];
  f.alive.add(f.deps.pid);
  const running = runOwnedTerminal(f.root, { project: f.input.project, terminalId: terminal.id, runId: stored.runId }, {
    ...f.deps,
    runCli: async (options) => {
      invocations.push(options);
      f.alive.add(300003);
      await options.onSpawn(300003);
      if (writeSession) {
        const home = stored.homeDirectory;
        if (stored.agentType === "codex") {
          const folder = path.join(home, "sessions", "2026", "09", "09");
          await mkdir(folder, { recursive: true });
          await writeFile(path.join(folder, `rollout-${sessionId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: sessionId } }) + "\n" + 'private-fixture-conversation-body\n');
        } else {
          const folder = path.join(home, "projects", "synthetic-project");
          await mkdir(folder, { recursive: true });
          await writeFile(path.join(folder, `${stored.candidateSessionId}.jsonl`), JSON.stringify({ type: "user", sessionId: stored.candidateSessionId, message: { role: "user", content: "synthetic conversation" } }) + "\n");
        }
      }
      started.resolve();
      await close.promise;
      f.alive.delete(300003);
      return { exitCode: 0, signal: null };
    },
  });
  running.catch(started.resolve);
  await started.promise;
  return { running, invocations, finish: async () => { close.resolve(); await running; f.alive.delete(f.deps.pid); } };
}

test("a heartbeat release failure recovers without replacing the native run or losing task reports", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, f.input, f.deps);
  const lock = path.join(f.root, ".runtime", "terminals", f.input.project, ".lock");
  const nativeRename = fs.rename;
  let failNextRelease = false, failures = 0, heartbeats = 0;
  const recovered = deferred();
  f.deps.heartbeatMs = 30;
  f.deps.heartbeatNow = f.deps.now;
  f.deps.heartbeatAgent = async () => {
    if (failures && ++heartbeats >= 2) recovered.resolve();
    else f.advance(60000);
  };
  const run = await startSynthetic(f, terminal);
  const before = await f.record(terminal.id);
  fs.rename = async (source, ...args) => {
    if (source === lock && failNextRelease) {
      failNextRelease = false; failures++;
      throw Object.assign(new Error("Synthetic heartbeat lock detach failure"), { code: "EACCES" });
    }
    return nativeRename(source, ...args);
  };
  syncBuiltinESMExports();
  let deadline;
  try {
    failNextRelease = true;
    f.advance(60000);
    await Promise.race([recovered.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("heartbeat did not recover")), 4000);
    })]);
    assert.equal(failures, 1);
    const after = await f.record(terminal.id);
    for (const key of ["runId", "runnerPid", "cliPid", "agentId", "revision"])
      assert.equal(after[key], before[key], key);
    assert.ok(after.lastHeartbeatAt > before.lastHeartbeatAt);
    await registerAgent(f.root, { project: f.input.project, agentId: after.agentId,
      agentType: after.agentType, runtime: "external", displayName: "Synthetic runner", capabilities: ["implement"] });
    const task = await createTask(f.root, { project: f.input.project, taskId: "heartbeat-report",
      title: "Report survives a release error", goal: "Synthetic lock recovery check", kind: "coordination",
      targetAgentId: after.agentId, maxAttempts: 1 });
    const deps = { ...f.deps, env: { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project,
      KELIVO_BRIDGE_TERMINAL_ID: after.id, KELIVO_BRIDGE_RUN_ID: after.runId, KELIVO_BRIDGE_AGENT_ID: after.agentId } };
    const claimed = await claimTerminalTask(f.root, { project: f.input.project, taskId: task.id,
      agentId: after.agentId, expectedRevision: task.revision }, deps);
    const completed = await updateTerminalTask(f.root, { project: f.input.project, taskId: task.id,
      agentId: after.agentId, expectedRevision: claimed.revision, status: "completed", summary: "Synthetic report received" }, deps);
    assert.equal(completed.task.status, "completed");
    assert.equal(completed.task.attempts, 1);
    assert.equal(run.invocations.length, 1);
  } finally {
    clearTimeout(deadline);
    fs.rename = nativeRename; syncBuiltinESMExports();
    await run.finish();
  }
});

test("runner refreshes project presence once a minute while window heartbeats and failed-write retries continue", { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, f.input, f.deps);
  f.deps.heartbeatMs = 30;
  f.deps.heartbeatNow = f.deps.now;
  f.deps.registerAgent = registerAgent;
  let attempts = 0, writes = 0, failNext = false;
  f.deps.heartbeatAgent = async (...args) => {
    attempts++;
    if (failNext) { failNext = false; throw Object.assign(new Error("Synthetic write failure"), { code: "EACCES" }); }
    await heartbeatAgent(...args); writes++;
  };
  const run = await startSynthetic(f, terminal);
  const workflowFile = path.join(f.root, f.input.project, "workflow-state.json");
  const readWorkflow = async () => JSON.parse(await readFile(workflowFile, "utf8"));
  const before = await readWorkflow(), native = await f.record(terminal.id);
  const waitFor = async predicate => {
    const deadline = Date.now() + 4000;
    while (!await predicate()) {
      assert.ok(Date.now() < deadline, "presence update did not settle");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    for (let index = 0; index < 3; index++) {
      f.advance(15000);
      const at = new Date(f.deps.now()).toISOString();
      await waitFor(async () => (await f.record(terminal.id)).lastHeartbeatAt === at);
      assert.equal((await readWorkflow()).revision, before.revision);
    }
    assert.equal(writes, 0, "registration already established presence");
    f.advance(15000); await waitFor(() => writes === 1);
    assert.equal((await readWorkflow()).revision, before.revision + 1);
    failNext = true; f.advance(60000);
    await waitFor(() => attempts === 3 && writes === 2);
    assert.equal((await readWorkflow()).revision, before.revision + 2, "failed refresh did not commit or defer the retry for a minute");
    const after = await f.record(terminal.id);
    for (const field of ["runId", "runnerPid", "cliPid", "selectedChannelId", "recover", "recoverySettings", "autoReceive"])
      assert.deepEqual(after[field], native[field], field);
    assert.equal(run.invocations.length, 1);
  } finally { await run.finish(); }
});

test("a large workflow spaces project registration while the native window stays current", { timeout: 15000 }, async context => {
  const sample = await fixture(context);
  const { terminal } = await createTerminal(sample.root, sample.input, sample.deps);
  sample.deps.heartbeatMs = 30;
  sample.deps.heartbeatNow = sample.deps.now;
  sample.deps.registerAgent = registerAgent;
  const updates = [];
  sample.deps.heartbeatAgent = async () => { updates.push(sample.deps.now()); };
  const run = await startSynthetic(sample, terminal);
  try {
    const file = path.join(sample.root, sample.input.project, "workflow-state.json");
    const state = JSON.parse(await readFile(file, "utf8"));
    state.packets = [{ id: "large", body: "x".repeat(8 * 1024 * 1024) }];
    await fs.writeFile(file, JSON.stringify(state));
    for (const seconds of [60, 45, 15]) {
      sample.advance(seconds * 1000);
      const stamp = new Date(sample.deps.now()).toISOString(), deadline = Date.now() + 4000;
      while ((await sample.record(terminal.id)).lastHeartbeatAt !== stamp || seconds === 15 && !updates.length) {
        assert.ok(Date.now() < deadline, "window heartbeat did not settle");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(updates.length, seconds === 15 ? 1 : 0);
    }
    assert.deepEqual(updates, [sample.deps.now()]);
    assert.equal(run.invocations.length, 1);
  } finally { await run.finish(); }
});

test("created window names omit the channel and remain consistent in launch and panel records", async t => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, title: `Search work · ${f.channels[0].name}` }, f.deps)).terminal;
  assert.equal(created.title, "Search work");
  assert.equal((await f.record(created.id)).title, "Search work");
  assert.equal(f.launches[0].title, "Search work");
  const unnamed = (await createTerminal(f.root, { ...f.input, title: undefined, requestId: "unnamed" }, f.deps)).terminal;
  assert.equal(unnamed.title, `Codex CLI · ${path.basename(f.cwd)}`);
  assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals.find(row => row.id === unnamed.id).title, unnamed.title);
});

test("Claude tab and panel follow a saved native rename and reassert the idle title without replacing the run", { timeout: 10000 }, async t => {
  const f = await fixture(t), renamed = deferred(), reasserted = deferred(), titles = [];
  f.deps.heartbeatMs = 20;
  f.deps.writeNativeTitle = title => {
    titles.push(title);
    if (title === "\x1b]0;Renamed work\x07") {
      renamed.resolve();
      if (titles.filter(value => value === title).length >= 2) reasserted.resolve();
    }
  };
  const created = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const run = await startSynthetic(f, created, { writeSession: true });
  let deadline;
  try {
    assert.equal(run.invocations[0].env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, "1");
    const stored = await f.record(created.id);
    const file = path.join(stored.homeDirectory, "projects", "synthetic-project", stored.candidateSessionId + ".jsonl");
    await writeFile(file, (await readFile(file, "utf8")) + JSON.stringify({ type: "custom-title", customTitle: `Renamed work · ${f.channels[2].name}`,
      sessionId: stored.candidateSessionId }) + "\n");
    await Promise.race([renamed.promise, new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("title sync timed out")), 4000); })]);
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.title, "Renamed work");
    assert.equal(current.runId, created.runId);
    clearTimeout(deadline);
    await Promise.race([reasserted.promise, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("idle title reassertion timed out")), 4000);
    })]);
    assert.ok(titles.filter(title => title === "\x1b]0;Renamed work\x07").length >= 2);
    assert.ok(titles.slice(titles.indexOf("\x1b]0;Renamed work\x07")).every(title => title === "\x1b]0;Renamed work\x07"));
    assert.equal(run.invocations.length, 1);
  } finally { clearTimeout(deadline); await run.finish(); }
});

test("Claude launch names preserve explicit and legacy choices while unnamed windows allow automatic titles", async t => {
  const f = await fixture(t);
  const prepared = { executable: "claude-fixture", channel: f.channels[2] };
  for (const [caseIndex, title] of [undefined, null, "Explicit manual name"].entries()) {
    const input = { ...f.input, agentType: "claude", channelId: "claude-a", title, requestId: `title-${caseIndex}` };
    const created = (await createTerminal(f.root, input, f.deps)).terminal;
    const record = { ...await f.record(created.id), root: f.root };
    assert.equal(record.titleSource, title == null ? "default" : "custom");
    for (const nativeSessionId of [null, randomUUID()]) {
      const args = nativeCliCommand({ ...record, nativeSessionId }, prepared).args;
      assert.equal(args.includes("--name"), title != null);
      if (title != null) assert.equal(args[args.indexOf("--name") + 1], title);
    }
    const legacy = { ...record }; delete legacy.titleSource;
    const args = nativeCliCommand(legacy, prepared).args;
    assert.equal(args[args.indexOf("--name") + 1], record.title, "a default-looking legacy name is not guessed to be automatic");
  }
});

test("the owned runner animates hook activity while retaining its custom window name", { timeout: 12000 }, async t => {
  const f = await fixture(t), titles = []; let displayedTitle;
  f.deps.writeNativeTitle = title => { displayedTitle = title; titles.push(title); };
  const created = (await createTerminal(f.root, { ...f.input, title: "Custom working tab" }, f.deps)).terminal;
  const sessionId = randomUUID();
  const run = await startSynthetic(f, created, { writeSession: true, sessionId });
  const record = await f.record(created.id);
  const waitFor = async predicate => {
    const until = Date.now() + 5000;
    while (!predicate()) { assert.ok(Date.now() < until, "title activity was not rendered"); await new Promise(resolve => setTimeout(resolve, 25)); }
  };
  try {
    const activityFile = path.join(record.homeDirectory, "bridge-activity.json");
    const activity = { schemaVersion: 1, terminalId: record.id, runId: record.runId, sessionId,
      source: "codex_hook", phase: "working", event: "UserPromptSubmit", updatedAt: new Date().toISOString() };
    await atomicWrite(activityFile, JSON.stringify(activity));
    await waitFor(() => titles.some(title => /^\x1b\]0;[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Custom working tab\x07$/.test(title)));
    await waitFor(() => new Set(titles.filter(title => title !== "\x1b]0;Custom working tab\x07")).size >= 2);
    const capturedTitle = displayedTitle;
    await atomicWrite(activityFile, JSON.stringify({ ...activity, phase: "idle", event: "Stop" }));
    await waitFor(() => titles.at(-1) === "\x1b]0;Custom working tab\x07");
    displayedTitle = capturedTitle; // PowerShell restores its pre-hook title after the idle write.
    await waitFor(() => displayedTitle === "\x1b]0;Custom working tab\x07");
    const writes = titles.length; await new Promise(resolve => setTimeout(resolve, 220));
    assert.equal(titles.length, writes); assert.equal(run.invocations.length, 1);
    const card = (await listTerminals(f.root, f.input.project, f.deps)).terminals.find(value => value.id === created.id);
    assert.equal(card.title, "Custom working tab"); assert.equal(card.runId, created.runId);
  } finally { await run.finish(); }
});

test("native AI names remain automatic through settings saves and resume, and can be explicitly made manual", async t => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, title: undefined, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const run = await startSynthetic(f, created, { writeSession: true });
  await run.finish();
  let current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  const record = await f.record(current.id);
  const file = path.join(record.homeDirectory, "projects", "synthetic-project", current.nativeSessionId + ".jsonl");
  await writeFile(file, (await readFile(file, "utf8")) + JSON.stringify({ type: "ai-title", aiTitle: "Native automatic title", sessionId: current.nativeSessionId }) + "\n");
  const transcript = await readFile(file);
  current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(current.title, "Native automatic title");
  assert.equal(current.titleSource, "ai");
  const recordFile = path.join(f.root, ".runtime", "terminals", f.input.project, current.id + ".json");
  const legacy = { ...record }; delete legacy.titleSource;
  await writeFile(recordFile, JSON.stringify(legacy));
  const preserved = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(preserved.title, record.title);
  assert.equal(preserved.titleSource, null);
  await writeFile(recordFile, JSON.stringify(record));
  const saved = await configureTerminal(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: current.revision, requestId: "other-settings-only", model: "fixture-model" }, f.deps);
  assert.equal(saved.terminal.titleSource, "ai");
  assert.deepEqual(await readFile(file), transcript);
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: saved.terminal.revision, requestId: "resume-with-ai-title" }, f.deps);
  const launched = f.launches.at(-1);
  assert.equal(launched.titleSource, "default");
  assert.equal(launched.title, record.title, "an AI display name is not saved as the launch name");
  assert.equal(nativeCliCommand(launched, { executable: "fixture", channel: f.channels[2] }).args.includes("--name"), false);
  const resumed = await startSynthetic(f, reopened.terminal, { writeSession: false });
  await resumed.finish();
  current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  const renamed = await configureTerminal(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: current.revision, expectedSessionVersion: current.session.version,
    requestId: "keep-ai-spelling-as-manual", title: current.title }, f.deps);
  assert.equal(renamed.terminal.title, "Native automatic title");
  assert.equal(renamed.terminal.titleSource, "custom");
  assert.equal(JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1)).type, "custom-title");
});

test("Claude session names and archive actions stay shared while task results and run identity remain intact", async (t) => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const run = await startSynthetic(f, created, { writeSession: true });
  let current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  await assert.rejects(manageTerminalSession(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: current.revision, requestId: "no-archive-running", action: "archive" }, f.deps), { code: "terminal_busy" });
  await run.finish();
  await createTask(f.root, { project: f.input.project, title: "Keep this task result", goal: "Independent task history", maxAttempts: 1 });
  const statePath = path.join(f.root, f.input.project, "workflow-state.json");
  const taskState = await readFile(statePath);
  current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(current.session.state, "shared");
  const renamed = await configureTerminal(f.root, { project: f.input.project, terminalId: current.id, expectedRevision: current.revision,
    expectedSessionVersion: current.session.version, requestId: "rename-shared", title: "Readable task name" }, f.deps);
  assert.equal(renamed.terminal.title, "Readable task name");
  assert.equal(renamed.terminal.session.title, "Readable task name");
  assert.equal(renamed.terminal.nativeSessionId, current.nativeSessionId);
  const archiveInput = { project: f.input.project, terminalId: current.id, expectedRevision: renamed.terminal.revision,
    expectedSessionVersion: renamed.terminal.session.version, requestId: "archive-session", action: "archive" };
  const archived = await manageTerminalSession(f.root, archiveInput, f.deps);
  assert.equal(archived.terminal.session.state, "archived");
  assert.equal(archived.terminal.canOpen, false);
  assert.equal(archived.terminal.recover, false);
  assert.equal((await manageTerminalSession(f.root, archiveInput, f.deps)).duplicate, true);
  const refused = await openTerminal(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: archived.terminal.revision, requestId: "no-resume-archive", allowNewSession: true }, f.deps);
  assert.equal(refused.action, "attention_required");
  assert.equal(f.launches.length, 1);
  const restored = await manageTerminalSession(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: refused.terminal.revision, expectedSessionVersion: refused.terminal.session.version, requestId: "restore-session", action: "restore" }, f.deps);
  assert.equal(restored.terminal.session.state, "shared");
  assert.equal(restored.terminal.recover, false, "restoring a conversation never rearms its guard");
  await openTerminal(f.root, { project: f.input.project, terminalId: current.id,
    expectedRevision: restored.terminal.revision, requestId: "resume-named" }, f.deps);
  const launched = f.launches.at(-1);
  assert.equal(launched.title, "Readable task name");
  assert.equal(launched.nativeSessionId, current.nativeSessionId);
  const args = nativeCliCommand(launched, { executable: "claude-fixture", channel: f.channels[2] }).args;
  assert.equal(args[args.indexOf("--name") + 1], "Readable task name");
  assert.deepEqual(await readFile(statePath), taskState);
});

test("deleting a shared Claude session cannot race a resume in another project", async t => {
  const f = await fixture(t);
  const first = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const run = await startSynthetic(f, first, { writeSession: true });
  await run.finish();
  const owner = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  const ownerRecord = await f.record(first.id);
  const otherProject = "shared-session-other", otherId = randomUUID();
  const other = { ...ownerRecord, project: otherProject, id: otherId, agentId: "terminal-claude-" + otherId, requests: [] };
  // A second registered window resumes the same shared native recording.
  const otherDirectory = path.join(f.root, ".runtime", "terminals", otherProject);
  await mkdir(otherDirectory, { recursive: true });
  await writeFile(path.join(otherDirectory, otherId + ".json"), JSON.stringify(other));
  const transcript = path.join(await realpath(path.join(ownerRecord.homeDirectory, "projects")), "synthetic-project", owner.nativeSessionId + ".jsonl");
  const entered = deferred(), releaseDelete = deferred(), originalUnlink = fs.unlink;
  fs.unlink = async file => {
    if (path.resolve(file) === path.resolve(transcript)) { entered.resolve(); await releaseDelete.promise; }
    return originalUnlink(file);
  };
  syncBuiltinESMExports();
  let deletion, opening, openedBeforeDelete = false;
  try {
    deletion = manageTerminalSession(f.root, { project: f.input.project, terminalId: owner.id, action: "delete",
      requestId: "delete-shared", sessionId: owner.nativeSessionId, confirmSessionId: owner.nativeSessionId,
      expectedRevision: owner.revision, expectedSessionVersion: owner.session.version }, f.deps);
    await Promise.race([entered.promise, deletion.then(() => assert.fail("Expected transcript deletion"))]);
    opening = openTerminal(f.root, { project: otherProject, terminalId: otherId, requestId: "resume-shared",
      expectedRevision: other.revision }, f.deps);
    opening.then(() => { openedBeforeDelete = true; }, () => { openedBeforeDelete = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(openedBeforeDelete, false, "resume must wait for the selected deletion to finish");
    assert.equal(f.launches.length, 1);
    releaseDelete.resolve();
    assert.equal((await deletion).action, "session_deleted");
    await assert.rejects(opening, { code: "revision_conflict" });
    const closed = JSON.parse(await readFile(path.join(otherDirectory, otherId + ".json"), "utf8"));
    assert.equal(closed.recover, false, "deleting shared history closes every exact stopped copy");
    const refused = await openTerminal(f.root, { project: otherProject, terminalId: otherId, requestId: "resume-deleted-after-refresh",
      expectedRevision: closed.revision }, f.deps);
    assert.equal(refused.action, "attention_required");
    assert.equal(refused.terminal.attentionReason, "native_session_missing");
    assert.equal(f.launches.length, 1, "a deleted conversation never spawns a replacement implicitly");
    assert.equal(await lstat(transcript).catch(() => null), null);
  } finally {
    releaseDelete.resolve();
    await Promise.allSettled([deletion, opening]);
    fs.unlink = originalUnlink; syncBuiltinESMExports();
  }
});

test("session lifecycle closes only the guarded native chat, keeps receipts, and does not replay an old archive after restore", async t => {
  const f = await fixture(t); f.deps.codexQueueAvailable = true;
  const created = (await createTerminal(f.root, { ...f.input, recover: true }, f.deps)).terminal;
  const currentId = randomUUID(), oldId = randomUUID();
  const run = await startSynthetic(f, created, { sessionId: currentId, writeSession: true });
  await run.finish();
  const record = await f.record(created.id), recordFile = path.join(f.root, ".runtime/terminals", f.input.project, created.id + ".json");
  const folder = path.join(record.homeDirectory, "sessions", "2026", "09", "09");
  for (const id of [currentId, oldId]) await writeFile(path.join(folder, "rollout-" + id + ".jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id, source: "cli" } }) + "\n");
  f.deps.resolveHistoryExecutable = async () => ({ path: "synthetic-codex" });
  f.deps.runHistoryProcess = async ({ args, env }) => {
    assert.equal(env.CODEX_HOME, record.homeDirectory);
    const [action, id] = args; assert.ok([currentId, oldId].includes(id));
    const active = path.join(folder, "rollout-" + id + ".jsonl");
    const archived = path.join(record.homeDirectory, "archived_sessions", "rollout-" + id + ".jsonl");
    await mkdir(path.dirname(archived), { recursive: true });
    if (action === "archive") await fs.rename(active, archived);
    else if (action === "unarchive") await fs.rename(archived, active);
    else { assert.equal(action, "delete"); await unlink(active); }
    return { exitCode: 0 };
  };
  record.codexRecovery = { runId: record.runId, sessionId: currentId, lastAttempt: { state: "unconfirmed", turnId: "keep-receipt" } };
  await writeFile(recordFile, JSON.stringify(record));
  const change = async (sessionId, action, requestId) => {
    const terminal = (await listTerminals(f.root, f.input.project, f.deps)).terminals.find(item => item.id === created.id);
    const session = (await listTerminalSessions(f.root, { project: f.input.project, terminalId: created.id }, f.deps)).sessions.find(item => item.id === sessionId);
    const input = { project: f.input.project, terminalId: created.id, expectedRevision: terminal.revision,
      sessionId, confirmSessionId: sessionId, expectedSessionVersion: session.version, action, requestId };
    return { input, response: await manageTerminalSession(f.root, input, f.deps) };
  };
  for (const action of ["archive", "restore", "delete"]) {
    await change(oldId, action, action + "-old");
    assert.equal((await f.record(created.id)).recover, true, "managing old history leaves the current guard enabled");
  }
  const archived = await change(currentId, "archive", "archive-current");
  assert.equal(archived.response.terminal.recover, false);
  assert.deepEqual((await f.record(created.id)).codexRecovery.lastAttempt, record.codexRecovery.lastAttempt);
  const restored = await change(currentId, "restore", "restore-current");
  assert.equal(restored.response.terminal.recover, false);
  const rearmed = await configureTerminal(f.root, { project: f.input.project, terminalId: created.id,
    expectedRevision: restored.response.terminal.revision, requestId: "explicit-rearm", recover: true }, f.deps);
  assert.equal(rearmed.terminal.recover, true);
  assert.equal((await manageTerminalSession(f.root, archived.input, f.deps)).duplicate, true);
  assert.equal((await f.record(created.id)).recover, true, "retrying a completed old request cannot close a restored guard");
  const deleted = await change(currentId, "delete", "delete-current");
  assert.equal(deleted.response.terminal.recover, false);
  assert.equal(deleted.response.terminal.nativeSessionId, currentId, "the tombstone retains the exact deleted identity");
  assert.deepEqual((await f.record(created.id)).codexRecovery.lastAttempt, record.codexRecovery.lastAttempt);
});

test("native terminal creation is durable and idempotent before a window can be launched", async (t) => {
  const f = await fixture(t);
  const [first, replay] = await Promise.all([createTerminal(f.root, f.input, f.deps), createTerminal(f.root, f.input, f.deps)]);
  assert.equal(first.terminal.id, replay.terminal.id);
  assert.equal(f.launches.length, 1);
  assert.equal([first, replay].filter((entry) => entry.duplicate).length, 1);
  assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals.length, 1);
  await assert.rejects(createTerminal(f.root, { ...f.input, model: "different-model" }, f.deps), { code: "request_conflict" });
  assert.equal(f.launches.length, 1);
  const stored = await f.record(first.terminal.id);
  assert.equal(path.relative(f.deps.installationRoot, stored.homeDirectory), path.join("homes", "terminals", stored.id));
  assert.equal(stored.requests.length, 1);
});

async function nativeClaimFixture(t, agentType = "claude", taskOptions = {}) {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, agentType, channelId: agentType + "-a", requestId: "native-claim-create" }, f.deps)).terminal;
  const stored = await f.record(created.id);
  const agent = await registerAgent(f.root, { project: f.input.project, agentId: stored.agentId, agentType, runtime: "external" });
  const running = { ...stored, status: "running", runnerPid: 300020, cliPid: 300021 };
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, `${stored.id}.json`), JSON.stringify(running));
  f.alive.add(running.runnerPid); f.alive.add(running.cliPid);
  const task = await createTask(f.root, { project: f.input.project, title: "Native lease", goal: "Preserve this claim.", targetAgentId: stored.agentId, maxAttempts: 2,
    ...(Object.keys(taskOptions).length ? { cwd: f.cwd, ...taskOptions } : {}) });
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: stored.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: stored.id, KELIVO_BRIDGE_RUN_ID: stored.runId };
  const claim = { project: f.input.project, taskId: task.id, agentId: stored.agentId,
    expectedRevision: task.revision, expectedAgentRevision: agent.revision };
  const saveRecord = (record) => writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, `${stored.id}.json`), JSON.stringify(record));
  return { ...f, env, claim, task, agent, running, saveRecord };
}

for (const agentType of ["codex", "claude"]) {
  test(agentType + " continues a blocked native task in the same attempt and receives its instruction once", async t => {
    const f = await nativeClaimFixture(t, agentType, { maxAttempts: 1 });
    const deps = { ...f.deps, env: f.env };
    const claimed = await claimTerminalTask(f.root, f.claim, deps);
    const saved = await saveTaskCheckpoint(f.root, { ...f.claim, expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "Source edits are saved.", nextAction: "Complete the remaining verification." });
    const blocked = (await updateTerminalTask(f.root, { project: f.task.project, taskId: f.task.id, expectedRevision: claimed.revision,
      status: "blocked", summary: "Waiting for the controller's answer.", verification: "Preliminary check",
      nextAction: "Confirm the scope.", needsInput: true }, deps)).task;
    assert.deepEqual(blocked.run, claimed.run);
    const statePath = path.join(f.root, f.task.project, "workflow-state.json"), before = await readFile(statePath);
    const handoff = await getTaskHandoff(f.root, f.task.project, f.task.id, deps);
    assert.equal(handoff.continuation.allowed, true);
    assert.equal(handoff.continuation.resumeCurrentAttempt, true);
    assert.equal(handoff.continuation.requiresAdditionalAttempt, false);
    assert.deepEqual(handoff.continuation.agents.map(agent => agent.agentId), [f.agent.agentId]);
    assert.match(handoff.nextStep, /do not claim it again/);
    await assert.rejects(updateTerminalTask(f.root, { project: f.task.project, taskId: f.task.id,
      expectedRevision: blocked.revision, status: "completed", summary: "Do not bypass explicit continuation." }, deps),
    { code: "terminal_task_blocked" });
    assert.deepEqual(await readFile(statePath), before);
    const input = { project: f.task.project, taskId: f.task.id, requestId: "resume-native",
      expectedRevision: blocked.revision, targetAgentId: f.agent.agentId, expectedAgentRevision: f.agent.revision,
      // Even redundant budget consent must not spend an extra attempt here.
      allowAdditionalAttempt: agentType === "codex" };
    const replies = await Promise.all([queueTaskContinuation(f.root, input, deps), queueTaskContinuation(f.root, input, deps)]);
    assert.deepEqual(replies.map(result => result.duplicate).sort(), [false, true]);
    for (const result of replies) {
      assert.equal(result.resumedCurrentAttempt, true);
      assert.equal(result.budgetAdded, 0);
      assert.equal(result.recovered, false);
    }
    const resumed = await getTask(f.root, f.task.project, f.task.id);
    assert.equal(resumed.status, "in_progress");
    assert.equal(resumed.revision, blocked.revision + 1);
    assert.equal(resumed.attempts, 1); assert.equal(resumed.maxAttempts, 1);
    assert.equal(resumed.needsInput, false); assert.equal(resumed.nextAction, null);
    for (const key of ["cwd", "workspacePath", "execution", "run", "assignedAgentId"])
      assert.deepEqual(resumed[key], saved[key], key);
    assert.deepEqual(resumed.checkpoint, saved.checkpoint);
    assert.equal(resumed.instructions.length, 1);
    assert.equal(resumed.instructions[0].status, "queued");
    assert.ok(resumed.instructions[0].body.length > 0, "an empty explicit request still wakes the same claim");
    assert.equal(resumed.resultHistory.length, 1);
    assert.equal(resumed.resultHistory[0].status, "blocked");
    assert.equal(resumed.resultHistory[0].superseded, true);
    const events = selectTaskEvents({ tasks: [resumed], agentId: f.agent.agentId }).events;
    assert.deepEqual(events.map(event => event.kind), ["instruction"], "the inbox never asks this window to claim again");
    if (agentType === "codex") {
      await mkdir(f.running.homeDirectory, { recursive: true });
      await f.saveRecord({ ...f.running, autoReceive: true, recover: false, nativeSessionId: randomUUID(),
        lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
      let sends = 0;
      const deliveryDeps = { ...deps, codexQueueAvailable: true, readActivity: async () => null, readCodexTurn: async () => null,
        queueCodexMessage: async (_record, body) => { sends++; assert.match(body, /cli_link_receive_task_instructions/); return { state: "queued" }; } };
      assert.equal((await deliverCodexInbox(f.root, { project: f.task.project, terminalId: f.running.id }, deliveryDeps)).state, "queued");
      assert.equal((await deliverCodexInbox(f.root, { project: f.task.project, terminalId: f.running.id }, deliveryDeps)).state, "idle");
      assert.equal(sends, 1);
    }
    const report = { project: f.task.project, taskId: f.task.id, expectedRevision: resumed.revision, status: "completed", summary: "Remaining verification finished." };
    await assert.rejects(updateTerminalTask(f.root, report, deps), /Queued task instructions must be incorporated/);
    await receiveTaskInstructions(f.root, { ...f.claim, expectedRevision: resumed.revision, expectedAttempt: resumed.attempts,
      instructionIds: [input.requestId] });
    assert.deepEqual(selectTaskEvents({ tasks: [await getTask(f.root, f.task.project, f.task.id)], agentId: f.agent.agentId }).events, []);
    const completed = (await updateTerminalTask(f.root, report, deps)).task;
    assert.equal(completed.status, "completed"); assert.equal(completed.attempts, 1);
    assert.equal(completed.verification, null);
    assert.equal(completed.resultHistory[0].verification, "Preliminary check");
    assert.deepEqual(completed.resultHistory.map(result => [result.status, result.superseded]), [["blocked", true], ["completed", false]]);
    assert.equal((await getTaskHandoff(f.root, f.task.project, f.task.id, deps)).latestResult.status, "completed");
    const settled = await readFile(statePath);
    assert.equal((await queueTaskContinuation(f.root, input, deps)).duplicate, true);
    assert.deepEqual(await readFile(statePath), settled, "a late retry cannot reopen the completed task");
    assert.equal(f.launches.length, 1);
  });
}

test("blocked native continuation rejects stale identity, another live task and unresolved context without changing work", async t => {
  const f = await nativeClaimFixture(t, "codex", { maxAttempts: 1 });
  const deps = { ...f.deps, env: f.env };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const blocked = (await updateTerminalTask(f.root, { project: f.task.project, taskId: f.task.id, expectedRevision: claimed.revision,
    status: "blocked", summary: "Controller input required." }, deps)).task;
  const peer = await registerAgent(f.root, { project: f.task.project, agentId: "another-executor", agentType: "codex", runtime: "external" });
  const statePath = path.join(f.root, f.task.project, "workflow-state.json"), before = await readFile(statePath);
  const input = { project: f.task.project, taskId: f.task.id, requestId: "resume-checked", expectedRevision: blocked.revision,
    targetAgentId: f.agent.agentId, expectedAgentRevision: f.agent.revision, body: "Continue the saved work." };
  for (const [change, code] of [
    [{ expectedRevision: blocked.revision - 1 }, "task_revision_conflict"],
    [{ expectedAgentRevision: f.agent.revision + 1 }, "agent_revision_conflict"],
    [{ targetAgentId: peer.agentId, expectedAgentRevision: peer.revision }, "agent_not_eligible"],
  ]) {
    await assert.rejects(queueTaskContinuation(f.root, { ...input, ...change }, deps), { code });
    assert.deepEqual(await readFile(statePath), before);
  }
  for (const change of [
    { runId: randomUUID() }, { agentId: peer.agentId }, { cliPid: 300030 },
    { status: "starting" }, { sessionRecovery: { state: "ready" } },
  ]) {
    await f.saveRecord({ ...f.running, ...change });
    await assert.rejects(queueTaskContinuation(f.root, input, deps), { code: "execution_running" });
    assert.deepEqual(await readFile(statePath), before);
  }
  await f.saveRecord(f.running);
  for (const role of ["runnerPid", "cliPid"]) {
    f.alive.delete(f.running[role]);
    await assert.rejects(queueTaskContinuation(f.root, input, deps), { code: "execution_running" });
    assert.deepEqual(await readFile(statePath), before);
    f.alive.add(f.running[role]);
  }
  // Both originals were already alive at claim time, even after slow fixture writes.
  const at = claimed.run.startedAt, later = new Date(Date.parse(at) + 60000).toISOString();
  await f.saveRecord({ ...f.running, history: ["runner", "cli"].map(role => ({
    event: role + "_started", runId: f.running.runId, [role + "Pid"]: f.running[role + "Pid"], at,
  })) });
  for (const role of ["runner", "cli"]) {
    const reused = { ...deps, readProcessStartTimes: async pids => pids.map(pid => ({ pid, startedAt: pid === f.running[role + "Pid"] ? later : at })) };
    await assert.rejects(queueTaskContinuation(f.root, input, reused), { code: "execution_running" });
    assert.deepEqual(await readFile(statePath), before, "a reused PID cannot authorize the original attempt");
  }
  await f.saveRecord(f.running);
  let another = await createTask(f.root, { project: f.task.project, title: "New work in the same window", goal: "Keep it separate.", targetAgentId: f.agent.agentId });
  another = await claimTerminalTask(f.root, { ...f.claim, taskId: another.id, expectedRevision: another.revision }, deps);
  const busy = await readFile(statePath);
  assert.equal((await getTaskHandoff(f.root, f.task.project, f.task.id, deps)).continuation.reason, "native_executor_busy");
  await assert.rejects(queueTaskContinuation(f.root, input, deps), { code: "native_executor_busy" });
  assert.deepEqual(await readFile(statePath), busy);
});

test("native blocked continuation is exposed through the real local HTTP handoff and control routes", { timeout: 30000 }, async t => {
  const f = await nativeClaimFixture(t, "codex", { maxAttempts: 1 });
  const children = [];
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit"); child.kill(); await exited;
      }
    }
  });
  for (let index = 0; index < 2; index++) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
    children.push(child); await once(child, "spawn");
  }
  const record = { ...f.running, runnerPid: children[0].pid, cliPid: children[1].pid };
  record.history = ["runner", "cli"].map(role => ({
    event: role + "_started", runId: record.runId, [role + "Pid"]: record[role + "Pid"], at: new Date().toISOString(),
  }));
  await f.saveRecord(record);
  const deps = { env: f.env };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const blocked = (await updateTerminalTask(f.root, { project: f.task.project, taskId: f.task.id,
    expectedRevision: claimed.revision, status: "blocked", summary: "Need an explicit same-window continuation." }, deps)).task;
  server = createDashboard({ root: f.root, project: f.task.project });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const session = await (await fetch(base + "/api/session")).json();
  const headers = { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
  const input = { taskId: f.task.id, requestId: "http-native-resume", expectedRevision: blocked.revision,
    targetAgentId: f.agent.agentId, expectedAgentRevision: f.agent.revision };
  const post = (custom = headers) => fetch(base + "/api/continue", { method: "POST", headers: custom, body: JSON.stringify(input) });
  const handoff = await (await fetch(base + "/api/handoff?id=" + f.task.id)).json();
  assert.equal(handoff.continuation.resumeCurrentAttempt, true);
  const statePath = path.join(f.root, f.task.project, "workflow-state.json"), before = await readFile(statePath);
  assert.equal((await post({ ...headers, Origin: "https://outside.invalid" })).status, 403);
  assert.deepEqual(await readFile(statePath), before);
  let other = await createTask(f.root, { project: f.task.project, title: "Another native task", goal: "Finish first.", targetAgentId: f.agent.agentId });
  other = await claimTerminalTask(f.root, { ...f.claim, taskId: other.id, expectedRevision: other.revision }, deps);
  const refused = await post();
  assert.equal(refused.status, 409); assert.equal((await refused.json()).errorCode, "native_executor_busy");
  await updateTerminalTask(f.root, { project: f.task.project, taskId: other.id, expectedRevision: other.revision,
    status: "completed", summary: "Finished the other work." }, deps);
  const first = await post(), accepted = await first.json();
  assert.equal(first.status, 202);
  assert.equal(accepted.resumedCurrentAttempt, true); assert.equal(accepted.budgetAdded, 0);
  assert.equal(accepted.task.status, "in_progress"); assert.equal(accepted.task.attempts, 1);
  const second = await post(), duplicate = await second.json();
  assert.equal(second.status, 200);
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.resumedCurrentAttempt, true);
  const resumed = await getTask(f.root, f.task.project, f.task.id);
  assert.deepEqual(resumed.run, claimed.run); assert.equal(resumed.instructions.length, 1);
});

for (const agentType of ["codex", "claude"]) for (const role of ["runner", "cli"]) {
  test(`${agentType} refuses task pickup and completion when its ${role} PID was reused`, async t => {
    const f = await nativeClaimFixture(t, agentType);
    const at = new Date(f.deps.now()).toISOString(), later = new Date(f.deps.now() + 10000).toISOString();
    const running = { ...f.running, lastHeartbeatAt: at, history: [...f.running.history,
      { event: "runner_started", runId: f.running.runId, runnerPid: f.running.runnerPid, at },
      { event: "cli_started", runId: f.running.runId, cliPid: f.running.cliPid, at },
      { event: `${role}_started`, runId: randomUUID(), [`${role}Pid`]: f.running[`${role}Pid`], at: later }] };
    await f.saveRecord(running);
    let reused = true, reads = 0;
    const deps = { ...f.deps, env: f.env, readProcessStartTimes: async pids => {
      reads++; assert.deepEqual(pids, [running.runnerPid, running.cliPid]);
      return ["runner", "cli"].map(name => ({ pid: running[`${name}Pid`], startedAt: reused && name === role ? later : at }));
    } };
    const statePath = path.join(f.root, f.task.project, "workflow-state.json"), before = await readFile(statePath);
    await assert.rejects(claimTerminalTask(f.root, f.claim, deps), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(statePath), before, "reused PIDs cannot spend an attempt or reserve work");
    reused = false;
    const claimed = await claimTerminalTask(f.root, f.claim, deps);
    await saveTaskCheckpoint(f.root, { ...f.claim, expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "Keep completed work", nextAction: "Finish the remaining check" });
    const current = await getTask(f.root, f.task.project, f.task.id), claimedBytes = await readFile(statePath);
    const report = { project: f.task.project, taskId: f.task.id, expectedRevision: current.revision, status: "completed", summary: "Complete" };
    reused = true;
    await assert.rejects(updateTerminalTask(f.root, report, deps), { code: "terminal_execution_unconfirmed" });
    await assert.rejects(saveTerminalTaskCheckpoint(f.root, { ...f.claim, expectedRevision: current.revision,
      attempt: 1, summary: "Stale work" }, deps), { code: "terminal_execution_unconfirmed" });
    await assert.rejects(receiveTerminalTaskInstructions(f.root, { ...f.claim, expectedRevision: current.revision,
      expectedAttempt: 1, instructionIds: ["extra"] }, deps), { code: "terminal_execution_unconfirmed" });
    await assert.rejects(acknowledgeTerminalMessage(f.root, { project: f.task.project, agentId: f.agent.agentId,
      messageId: "mail" }, deps), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(statePath), claimedBytes, "failed completion preserves checkpoint, claim and budget");
    reused = false;
    assert.equal((await updateTerminalTask(f.root, report, deps)).task.status, "completed");
    assert.equal((await getTask(f.root, f.task.project, f.task.id)).attempts, 1);
    assert.equal(reads, 7);
  });
}

test("a timed-out fresh-chat handoff still gates completion and permits a late native pickup", async t => {
  const f = await nativeClaimFixture(t, "codex"), deps = { ...f.deps, env: f.env, codexQueueAvailable: true };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const original = randomUUID(), current = randomUUID();
  const folder = path.join(f.running.homeDirectory, "sessions"); await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, `rollout-${original}.jsonl`), [
    { type: "session_meta", payload: { id: original, source: "cli", cwd: f.cwd } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Keep the original scope." }] } },
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  await f.saveRecord({ ...f.running, recover: true, nativeSessionId: current, lastHeartbeatAt: new Date(f.deps.now()).toISOString(),
    sessionRecovery: { state: "ready", requestId: randomUUID(), runId: f.running.runId, fromSessionId: original,
      toSessionId: current, claim: { id: claimed.id, attempts: claimed.attempts }, deadlineAt: f.deps.now() - 1 } });
  assert.equal((await deliverCodexRecovery(f.root, { project: f.task.project, terminalId: f.running.id }, deps)).code, "codex_session_recovery_timeout");
  const input = { project: f.task.project, taskId: f.task.id, expectedRevision: claimed.revision, status: "completed", summary: "Preserved progress" };
  await assert.rejects(updateTerminalTask(f.root, input, deps), { code: "recovery_context_required" });
  const identity = { project: f.task.project, terminalId: f.running.id, expectedRunId: f.running.runId, expectedSessionId: current };
  await configureTerminalRecovery(f.root, { ...identity, requestId: "disable-for-rearm", expectedRevision: (await f.record(f.running.id)).revision, enabled: false }, deps);
  await configureTerminalRecovery(f.root, { ...identity, requestId: "rearm-fresh", expectedRevision: (await f.record(f.running.id)).revision, enabled: true }, deps);
  await assert.rejects(updateTerminalTask(f.root, input, deps), { code: "recovery_context_required" });
  const handoff = { project: f.task.project, terminalId: f.running.id };
  await readTerminalSessionHandoff(f.root, handoff, { ...deps, env: {} });
  await assert.rejects(updateTerminalTask(f.root, input, deps), { code: "recovery_context_required" });
  await assert.rejects(readTerminalSessionHandoff(f.root, { ...handoff, sourceSessionId: randomUUID() }, deps), { code: "recovery_context_unavailable" });
  const pickedUp = await readTerminalSessionHandoff(f.root, { ...handoff, sourceSessionId: original }, deps);
  assert.match(JSON.stringify(pickedUp.messages), /Keep the original scope/);
  const saved = await f.record(f.running.id);
  assert.equal(saved.sessionRecovery.state, "continued"); assert.equal(saved.sessionRecovery.code, undefined);
  assert.equal((await updateTerminalTask(f.root, input, deps)).task.status, "completed");
});

test("native results use the current claim and derive the omitted agent and sender without restarting the CLI", async t => {
  const f = await nativeClaimFixture(t);
  const deps = { env:f.env, isAlive:pid=>f.alive.has(pid) };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const input = {project:f.task.project, taskId:f.task.id, expectedRevision:claimed.revision,
    status:"in_progress", summary:"Scoped progress."};
  const progress = await updateTerminalTask(f.root, input, deps);
  assert.deepEqual(progress.task.run, claimed.run);
  const statePath = path.join(f.root, f.task.project, "workflow-state.json");
  const before = await readFile(statePath);
  await assert.rejects(updateTerminalTask(f.root, {...input,status:"completed"}, deps), /revision conflict/);
  assert.deepEqual(await readFile(statePath), before);
  const finished = await updateTerminalTask(f.root, {...input, expectedRevision:progress.task.revision,
    status:"completed", verification:"Synthetic fixture only."}, deps);
  assert.equal(finished.task.status,"completed");
  assert.equal(finished.task.attempts,1);
  assert.equal(finished.task.assignedAgentId,f.agent.agentId);
  assert.equal(finished.task.run,null);
  assert.equal(finished.packet.sender,"claude");
  assert.equal(finished.packet.metadata.execution.agentId,f.agent.agentId);
  assert.equal((await f.record(f.running.id)).runId,f.running.runId);
  assert.equal(f.launches.length,1);
});

test("a native report can echo an empty legacy route and respects a later controller transfer", async t => {
  const f = await nativeClaimFixture(t, "codex"), deps = { ...f.deps, env: f.env };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const target = { project: f.task.project, taskId: f.task.id };
  await withProjectLock(f.root, target.project, state => { delete state.tasks.find(row => row.id === target.taskId).replyToAgentId; });
  const progress = await updateTerminalTask(f.root, { ...target, expectedRevision: claimed.revision, replyToAgentId: null }, deps);
  assert.equal(Object.hasOwn(progress.task, "replyToAgentId"), false);
  await registerAgent(f.root, { project: target.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  const routed = await updateTask(f.root, { ...target, expectedRevision: progress.task.revision, replyToAgentId: "controller" });
  const finish = { ...target, expectedRevision: routed.task.revision, status: "completed", summary: "Done" };
  await assert.rejects(updateTerminalTask(f.root, { ...finish, replyToAgentId: null }, deps), { code: "terminal_task_scope" });
  const result = await updateTerminalTask(f.root, finish, deps);
  assert.equal(result.task.replyToAgentId, "controller");
  assert.equal(result.task.attempts, claimed.attempts);
  assert.deepEqual(result.task.execution, claimed.execution);
});

test("native completion receives queued instructions without dropping its claim or consuming another attempt", async t => {
  const f = await nativeClaimFixture(t), deps = { env: f.env, isAlive: pid => f.alive.has(pid) };
  const claimed = await claimTerminalTask(f.root, f.claim, deps);
  const appended = await addTaskInstruction(f.root, { project: f.task.project, taskId: f.task.id,
    requestId: "include-followup", expectedRevision: claimed.revision, body: "Incorporate the startup guard investigation." });
  const input = { project: f.task.project, taskId: f.task.id, expectedRevision: claimed.revision, status: "completed", summary: "Original work complete" };
  await assert.rejects(updateTerminalTask(f.root, input, deps), /Queued task instructions must be incorporated/);
  const held = await getTask(f.root, f.task.project, f.task.id);
  assert.equal(held.status, "in_progress"); assert.equal(held.attempts, claimed.attempts); assert.deepEqual(held.run, claimed.run);
  await receiveTaskInstructions(f.root, { project: f.task.project, taskId: f.task.id, agentId: f.agent.agentId,
    expectedRevision: held.revision, expectedAttempt: held.attempts, instructionIds: [appended.instruction.requestId] });
  const finished = await updateTerminalTask(f.root, { ...input, summary: "Follow-up incorporated" }, deps);
  assert.equal(finished.task.status, "completed"); assert.equal(finished.task.attempts, claimed.attempts);
});

test("native results reject a stale server, changed process lease and a newer launch borrowing an older claim", async t => {
  const f = await nativeClaimFixture(t);
  const deps = {env:f.env,isAlive:pid=>f.alive.has(pid)};
  const claimed = await claimTerminalTask(f.root,f.claim,deps);
  const input = {project:f.task.project,taskId:f.task.id,expectedRevision:claimed.revision,status:"completed",summary:"Must not be saved."};
  const statePath = path.join(f.root,f.task.project,"workflow-state.json");
  const before = await readFile(statePath);
  for(const [field,value] of [["KELIVO_BRIDGE_ROOT",path.join(f.root,"other")],
    ["KELIVO_BRIDGE_PROJECT","other-project"],["KELIVO_BRIDGE_RUN_ID",undefined],["KELIVO_BRIDGE_TERMINAL_ID",undefined],
    ["KELIVO_BRIDGE_AGENT_ID","another-agent"]]){
    await assert.rejects(updateTerminalTask(f.root,input,{...deps,env:{...f.env,[field]:value}}),{code:"terminal_identity_unconfirmed"});
    assert.deepEqual(await readFile(statePath),before);
  }
  await assert.rejects(updateTerminalTask(f.root,{...input,agentId:"another-agent"},deps),{code:"terminal_identity_unconfirmed"});
  f.alive.delete(f.running.cliPid);
  await assert.rejects(updateTerminalTask(f.root,input,deps),{code:"terminal_execution_unconfirmed"});
  f.alive.add(f.running.cliPid);
  f.alive.add(300024);
  await f.saveRecord({...f.running,cliPid:300024});
  await assert.rejects(updateTerminalTask(f.root,input,deps),{code:"terminal_task_not_owned"});
  const nextRunId = randomUUID();
  await f.saveRecord({...f.running,runId:nextRunId});
  await assert.rejects(updateTerminalTask(f.root,input,deps),{code:"terminal_identity_unconfirmed"});
  await assert.rejects(updateTerminalTask(f.root,input,{...deps,env:{...f.env,KELIVO_BRIDGE_RUN_ID:nextRunId}}),{code:"terminal_task_not_owned"});
  assert.deepEqual(await readFile(statePath),before);
});

test("native results cannot claim by updating, finish a peer's work or expand their attempt scope", async t => {
  const f = await nativeClaimFixture(t);
  const deps = {env:f.env,isAlive:pid=>f.alive.has(pid)};
  const input = {project:f.task.project,taskId:f.task.id,expectedRevision:f.task.revision,status:"completed"};
  const statePath = path.join(f.root,f.task.project,"workflow-state.json");
  const pending = await readFile(statePath);
  await assert.rejects(updateTerminalTask(f.root,input,deps),{code:"terminal_task_not_owned"});
  assert.deepEqual(await readFile(statePath),pending);
  const claimed = await claimTerminalTask(f.root,f.claim,deps);
  const before = await readFile(statePath);
  for(const change of [{status:"pending"},{targetAgentId:null},{resetAttempts:true},{maxAttempts:1},
    {sender:"user"},{finishedRunnerPid:f.running.runnerPid}]){
    await assert.rejects(updateTerminalTask(f.root,{...input,expectedRevision:claimed.revision,...change},deps),{code:"terminal_task_scope"});
    assert.deepEqual(await readFile(statePath),before);
  }
  await registerAgent(f.root,{project:f.task.project,agentId:"peer",agentType:"claude",runtime:"external"});
  const peerTask = await createTask(f.root,{project:f.task.project,title:"Peer's work",goal:"Only its owner may report it.",targetAgentId:"peer"});
  const peerClaim = await claimTask(f.root,{project:f.task.project,taskId:peerTask.id,agentId:"peer",expectedRevision:peerTask.revision});
  const peerBefore = await readFile(statePath);
  await assert.rejects(updateTerminalTask(f.root,{...input,taskId:peerTask.id,expectedRevision:peerClaim.revision},deps),{code:"terminal_task_not_owned"});
  assert.deepEqual(await readFile(statePath),peerBefore);
});

test("an old attempt cannot report after the controller resumes and the same window claims again", async t => {
  const f = await nativeClaimFixture(t);
  const deps = {env:f.env,isAlive:pid=>f.alive.has(pid)};
  const claimed = await claimTerminalTask(f.root,f.claim,deps);
  const input = {project:f.task.project,taskId:f.task.id,expectedRevision:claimed.revision,status:"blocked",summary:"Need controller follow-up."};
  const stopped = await updateTerminalTask(f.root,input,deps);
  const queued = await updateTerminalTask(f.root,{...input,status:"pending",expectedRevision:stopped.task.revision},{env:{}});
  const continued = await claimTerminalTask(f.root,{...f.claim,expectedRevision:queued.task.revision},deps);
  assert.equal(continued.attempts,2);
  await assert.rejects(updateTerminalTask(f.root,{...input,status:"completed"},deps),/revision conflict/);
  assert.equal((await getTask(f.root,f.task.project,f.task.id)).status,"in_progress");
  assert.equal((await updateTerminalTask(f.root,{...input,status:"completed",expectedRevision:continued.revision},deps)).task.status,"completed");
});

test("native claims reject mismatched identity and unconfirmed execution without spending an attempt", async (t) => {
  const f = await nativeClaimFixture(t);
  const statePath = path.join(f.root, f.input.project, "workflow-state.json");
  const before = await readFile(statePath);
  const deps = { env: f.env, isAlive: (pid) => f.alive.has(pid) };
  for (const [field, value] of [
    ["KELIVO_BRIDGE_ROOT", path.join(f.root, "other")], ["KELIVO_BRIDGE_PROJECT", "other-project"],
    ["KELIVO_BRIDGE_AGENT_ID", "other-agent"], ["KELIVO_BRIDGE_TERMINAL_ID", undefined],
    ["KELIVO_BRIDGE_RUN_ID", undefined], ["KELIVO_BRIDGE_RUN_ID", randomUUID()],
  ]) {
    await assert.rejects(claimTerminalTask(f.root, f.claim, { ...deps, env: { ...f.env, [field]: value } }),
      { code: "terminal_identity_unconfirmed" });
    assert.deepEqual(await readFile(statePath), before);
  }
  for (const patch of [{ status: "starting" }, { runnerPid: null }, { cliPid: null }, { runnerPid: 300022 }, { cliPid: 300023 }]) {
    await f.saveRecord({ ...f.running, ...patch });
    await assert.rejects(claimTerminalTask(f.root, f.claim, deps), { code: "terminal_execution_unconfirmed" });
    assert.deepEqual(await readFile(statePath), before);
  }
  await f.saveRecord(f.running);
  for (const [agentType, runtime] of [["claude", "desktop"], ["codex", "external"]]) {
    const agent = await registerAgent(f.root, { project: f.input.project, agentId: f.agent.agentId, agentType, runtime });
    const registered = await readFile(statePath);
    await assert.rejects(claimTerminalTask(f.root, { ...f.claim, expectedAgentRevision: agent.revision }, deps), /does not match the native terminal/);
    assert.deepEqual(await readFile(statePath), registered);
  }
});

test("window lists distinguish a stopped native run from its outstanding claim without settling it", async t => {
  const f = await nativeClaimFixture(t, "codex");
  const deps = { ...f.deps, env: f.env, readProcessStartTimes: async () => [] };
  const record = { ...f.running, lastHeartbeatAt: new Date((deps.now ?? Date.now)()).toISOString() };
  await f.saveRecord(record);
  const claim = await claimTerminalTask(f.root, f.claim, deps);
  const state = path.join(f.root, f.input.project, "workflow-state.json");
  const before = await readFile(state);
  const row = async projection => (await listTerminals(f.root, f.input.project, deps,
    { projection, terminalIds: [record.id] })).terminals[0];
  assert.equal((await row("summary")).work.current.executionState, "running");
  f.alive.delete(record.cliPid);
  const uncertain = await row("summary");
  assert.equal(uncertain.status, "unknown");
  assert.equal(uncertain.work.current.executionState, "unknown");
  f.alive.delete(record.runnerPid);
  for (const projection of ["brief", "activity", "summary", "full"]) {
    const stopped = await row(projection);
    assert.equal(stopped.status, "exited", projection);
    assert.equal(stopped.observation.code, "runner_exited");
    assert.equal(stopped.revision, record.revision);
    if (projection === "summary") {
      assert.equal(stopped.work.current.taskId, claim.id);
      assert.equal(stopped.work.current.status, "in_progress");
      assert.equal(stopped.work.current.executionState, "interrupted");
      assert.equal(stopped.work.current.attempt, 1);
      assert.doesNotMatch(JSON.stringify(stopped.work), /runnerPid|workerPid|Preserve this claim/);
    }
  }
  assert.equal((await f.record(record.id)).status, "running");
  await f.saveRecord({ ...record, cliPid: record.cliPid + 1 });
  assert.equal((await row("summary")).work.current.executionState, "unknown");
  await f.saveRecord({ ...record, runId: randomUUID() });
  assert.equal((await row("summary")).work.current, null);
  assert.deepEqual(await readFile(state), before);
});

test("a verified native lease blocks takeover until both processes exit and preserves the checkpoint and budget", async (t) => {
  for (const firstExit of ["runnerPid", "cliPid"]) await t.test(firstExit, async (t) => {
    const f = await nativeClaimFixture(t);
    const children = [];
    const stop = async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, "close");
      child.kill();
      await closed;
      // On Windows the PID probe can still report a closed child during teardown.
      const deadline = Date.now() + 5000;
      while (isProcessAlive(child.pid)) {
        assert.ok(Date.now() < deadline, "fixture PID is still visible after close: " + child.pid);
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    t.after(async () => { for (const child of children) await stop(child); });
    for (let index = 0; index < 2; index++) {
      // Real inert Node processes exercise PID observation without launching a model or terminal.
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
      children.push(child);
      await once(child, "spawn");
    }
    const running = { ...f.running, runnerPid: children[0].pid, cliPid: children[1].pid };
    await f.saveRecord(running);
    const claimed = await claimTerminalTask(f.root, f.claim, { env: f.env });
    assert.deepEqual(claimed.run, { terminalId: running.id, runId: running.runId, runnerPid: running.runnerPid,
      workerPid: running.cliPid, beforeSnapshot: null, startedAt: claimed.execution.startedAt });
    const saved = await saveTaskCheckpoint(f.root, { ...f.claim, expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "Preserve the native work.", verification: "Local fixture only." });
    const desktop = await registerAgent(f.root, { project: f.input.project, agentId: "next-desktop", agentType: "codex", runtime: "desktop" });
    const continuation = { project: f.input.project, taskId: claimed.id, expectedRevision: claimed.revision,
      targetAgentId: desktop.agentId, expectedAgentRevision: desktop.revision, requestId: "native-handoff" };
    const statePath = path.join(f.root, f.input.project, "workflow-state.json");
    const before = await readFile(statePath);
    for (const phase of ["both alive", "one alive"]) {
      const { observation } = (await getTaskHandoff(f.root, f.input.project, claimed.id)).execution;
      assert.equal(observation.state, "running", phase);
      assert.equal(observation.runner.alive, phase === "both alive" || firstExit !== "runnerPid", phase);
      assert.equal(observation.worker.alive, phase === "both alive" || firstExit !== "cliPid", phase);
      await assert.rejects(queueTaskContinuation(f.root, continuation), { code: "execution_running" });
      assert.deepEqual(await readFile(statePath), before);
      if (phase === "both alive") await stop(children[firstExit === "runnerPid" ? 0 : 1]);
    }
    await stop(children[firstExit === "runnerPid" ? 1 : 0]);
    assert.equal((await getTaskHandoff(f.root, f.input.project, claimed.id)).execution.observation.state, "interrupted");
    const queued = await queueTaskContinuation(f.root, continuation);
    assert.equal(queued.recovered, true);
    assert.equal(queued.budgetAdded, 0);
    assert.equal(queued.task.attempts, 1);
    assert.equal(queued.task.maxAttempts, 2);
    assert.deepEqual(queued.task.checkpoint, saved.checkpoint);
    const continued = await claimTerminalTask(f.root, { project: f.input.project, taskId: claimed.id, agentId: desktop.agentId,
      expectedRevision: queued.task.revision, expectedAgentRevision: desktop.revision }, { env: {} });
    assert.equal(continued.attempts, 2);
    assert.equal(continued.run, null, "an independently joined Desktop must not inherit the native lease");
    assert.deepEqual(continued.checkpoint, saved.checkpoint);
  });
});

test("all-project window discovery preserves identity and puts running windows first without writes", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await listTerminals(f.root, undefined, f.deps), { project: null, terminals: [] });
  const first = (await createTerminal(f.root, f.input, f.deps)).terminal;
  f.advance(1000);
  const otherInput = { ...f.input, project: "another-project", requestId: "create-other" };
  const second = (await createTerminal(f.root, otherInput, f.deps)).terminal;
  const otherRecord = (id) => path.join(f.root, ".runtime", "terminals", otherInput.project, `${id}.json`);
  const running = await startSynthetic({ ...f, input: otherInput, record: async (id) => JSON.parse(await readFile(otherRecord(id), "utf8")) }, second);
  try {
    const firstPath = path.join(f.root, ".runtime", "terminals", f.input.project, `${first.id}.json`);
    const before = await Promise.all([readFile(firstPath), readFile(otherRecord(second.id))]);
    const scoped = await listTerminals(f.root, f.input.project, f.deps);
    assert.deepEqual(scoped.terminals.map(({ id, project }) => [id, project]), [[first.id, f.input.project]]);
    const all = await listTerminals(f.root, null, f.deps);
    assert.equal(all.project, null);
    assert.deepEqual(all.terminals.map(({ id, project }) => [id, project]), [[second.id, otherInput.project], [first.id, f.input.project]]);
    assert.equal(all.terminals[0].observation.state, "running");
    assert.deepEqual(await Promise.all([readFile(firstPath), readFile(otherRecord(second.id))]), before);
    assert.equal(f.launches.length, 2, "Discovery cannot launch another window");
    assert.deepEqual(f.focuses, []);
    await assert.rejects(listTerminals(f.root, "../outside", f.deps), { code: "invalid_request" });
  } finally { await running.finish(); }
});

test("missing native CLIs remain actionable after the runner exits and a new launch clears the failure", async t => {
  for (const agentType of ["codex", "claude"]) await t.test(agentType, async t => {
    const f = await fixture(t);
    const created = await createTerminal(f.root, { ...f.input, agentType, channelId: agentType + "-a" }, f.deps);
    const record = await f.record(created.terminal.id);
    await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: record.id, runId: record.runId }, {
      ...f.deps,
      prepareChannel: async () => { throw Object.assign(new Error("private-fixture-path and private-fixture-key"), { name: "CliChannelError", code: "executable_missing" }); },
      runCli: () => assert.fail("Missing executables must not spawn a CLI"),
    }), { code: "executable_missing" });
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.observation.code, "runner_exited", "keep the process observation unchanged");
    assert.equal(current.startupFailure, "executable_missing");
    assert.equal(current.canOpen, true);
    assert.doesNotMatch(JSON.stringify(current), /private-fixture/);
    assert.doesNotMatch(JSON.stringify(await f.record(record.id)), /private-fixture/);
    const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: record.id,
      expectedRevision: current.revision, requestId: "retry-after-install" }, f.deps);
    assert.equal(reopened.terminal.startupFailure, null);
    assert.equal((await f.record(record.id)).lastError, null);
    assert.equal(f.launches.length, 2);
  });
});

test("an agy window reopens with its new executable after a missing installation", async t => {
  const f = await fixture(t), channelId = "agy:google-account";
  f.channels.push({ id: channelId, name: "Google account", agentType: "antigravity", protocol: "native" });
  const deps = { ...f.deps, prepareChannel: undefined, installHooks: async () => {}, runCli: () => assert.fail("No executable installed") };
  const { terminal } = await createTerminal(f.root, { ...f.input, agentType: "antigravity", channelId, recover: false }, deps);
  const identity = { project: terminal.project, terminalId: terminal.id, runId: terminal.runId };
  await assert.rejects(runOwnedTerminal(f.root, identity, deps), { code: "executable_missing" });
  const [stopped] = (await listTerminals(f.root, terminal.project, deps)).terminals;
  assert.equal(stopped.startupFailure, "executable_missing"); assert.equal(stopped.canOpen, true);
  const executable = path.join(f.directory, "custom install", "agy.exe");
  await mkdir(path.dirname(executable)); await writeFile(executable, "Fixture only");
  deps.baseEnv.CLI_LINK_AGY_BIN = executable;
  const { terminal: reopened } = await openTerminal(f.root, { project: terminal.project, terminalId: terminal.id,
    expectedRevision: stopped.revision, requestId: "reopen-agy" }, deps);
  assert.equal(reopened.id, terminal.id); assert.equal(reopened.startupFailure, null);
  let launches = 0;
  await runOwnedTerminal(f.root, { ...identity, runId: reopened.runId }, { ...deps, runCli: async options => {
    launches++; assert.equal(options.command, executable);
    assert.equal(options.cwd, terminal.cwd); return { exitCode: 0 };
  } });
  assert.equal(launches, 1); assert.equal((await f.record(terminal.id)).lastError, null);
});

test("startup failure projection admits only actionable startup codes and never labels a confirmed running CLI", async t => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, f.input, { ...f.deps,
    launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.equal(created.terminal.startupFailure, "terminal_host_missing");
  assert.equal(created.terminal.observation.state, "exited");
  const record = await f.record(created.terminal.id);
  const file = path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json");
  for (const code of ["invalid_cli_configuration", "unsupported_approval_policy"]) {
    await writeFile(file, JSON.stringify({ ...record, lastError: code }));
    assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals[0].startupFailure, code);
  }
  for (const code of ["terminal_runner_failed", null]) {
    await writeFile(file, JSON.stringify({ ...record, lastError: code }));
    assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals[0].startupFailure, null);
  }
  f.alive.add(300002); f.alive.add(300003);
  await writeFile(file, JSON.stringify({ ...record, lastError: "executable_missing", runnerPid: 300002, cliPid: 300003,
    lastHeartbeatAt: new Date(f.deps.now()).toISOString() }));
  const live = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(live.observation.state, "running");
  assert.equal(live.startupFailure, null);
});

test("uncertain launch results never dispatch another window or allow a channel switch", async (t) => {
  const f = await fixture(t);
  f.deps.launch = async (record) => { f.launches.push(record); throw new Error("private-fixture-error"); };
  const created = await createTerminal(f.root, f.input, f.deps);
  assert.equal(created.terminal.status, "launch_unknown");
  assert.equal(created.terminal.observation.state, "unknown");
  assert.equal(created.terminal.canConfigure, false);
  const replay = await createTerminal(f.root, f.input, f.deps);
  assert.equal(replay.duplicate, true);
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: created.terminal.id,
    expectedRevision: replay.terminal.revision, requestId: "do-not-duplicate" }, f.deps);
  assert.equal(reopened.action, "attention_required");
  assert.equal(f.launches.length, 1);
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: created.terminal.id,
    expectedRevision: reopened.terminal.revision, requestId: "no-switch", channelId: f.channels[1].id }, f.deps), { code: "terminal_busy" });
  assert.doesNotMatch(JSON.stringify(await f.record(created.terminal.id)), /private-fixture-error/);
});

test("an unclaimed launch can be explicitly retried without admitting its delayed runner", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps);
  const record = await f.record(created.terminal.id), sessionId = randomUUID();
  const folder = path.join(record.homeDirectory, "projects", "saved-project");
  await mkdir(folder, { recursive: true });
  const sessionFile = path.join(folder, sessionId + ".jsonl");
  const sessionBytes = JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "Saved work" } }) + "\n";
  await writeFile(sessionFile, sessionBytes);
  const recordFile = path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json");
  await writeFile(recordFile, JSON.stringify({ ...record, nativeSessionId: sessionId }));
  f.advance(31000);
  const before = await readFile(recordFile);
  const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(current.observation.code, "runner_not_confirmed");
  assert.equal(current.observation.state, "unknown");
  assert.equal(current.canOpen, true);
  assert.equal(current.canConfigure, false);
  assert.equal(current.canManageSession, false);
  assert.deepEqual(await readFile(recordFile), before, "Listing never clears the reservation or starts a retry");
  assert.equal(f.launches.length, 1);
  const request = { project: f.input.project, terminalId: created.terminal.id, expectedRevision: current.revision, requestId: "after-timeout" };
  const reopened = await openTerminal(f.root, request, f.deps);
  assert.equal(reopened.action, "launched");
  assert.notEqual(reopened.terminal.runId, record.runId);
  assert.equal(reopened.terminal.nativeSessionId, sessionId);
  assert.equal(reopened.terminal.selectedChannelId, current.selectedChannelId);
  assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 2, "Replaying the request never adds another window");
  assert.equal(await readFile(sessionFile, "utf8"), sessionBytes);
  const afterRetry = await readFile(recordFile);
  await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: record.id, runId: record.runId }, {
    ...f.deps, prepareChannel: () => assert.fail("Old runner must stop before channel preparation"),
    runCli: () => assert.fail("Old runner must not spawn a CLI"),
  }), { code: "run_changed" });
  assert.deepEqual(await readFile(recordFile), afterRetry);
  assert.ok((await f.record(record.id)).history.some(entry => entry.event === "unclaimed_launch_replaced" && entry.runId === record.runId));
});

test("unclaimed-launch retry never overrides a runner that wins the project lock", async t => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, f.input, f.deps)).terminal;
  f.advance(31000);
  const shown = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(shown.canOpen, true);
  const running = await startSynthetic(f, created);
  try {
    await assert.rejects(openTerminal(f.root, { project: f.input.project, terminalId: created.id,
      expectedRevision: shown.revision, requestId: "stale-retry" }, f.deps), { code: "revision_conflict" });
    const latest = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal((await openTerminal(f.root, { project: f.input.project, terminalId: created.id,
      expectedRevision: latest.revision, requestId: "current-open" }, f.deps)).action, "focused");
    assert.equal(f.launches.length, 1);
  } finally { await running.finish(); }
});

test("unknown launches with a lease, recovery claim or uncertain delivery still refuse retry", async t => {
  for (const kind of ["cli_pid", "runner_event", "cli_event", "termination", "launch_unknown", "recovery_claim"]) await t.test(kind, async t => {
    const f = await fixture(t);
    const created = (await createTerminal(f.root, f.input, f.deps)).terminal;
    const record = await f.record(created.id);
    if (kind === "cli_pid") record.cliPid = 300009;
    if (kind === "runner_event" || kind === "cli_event") record.history.push({ event: kind === "runner_event" ? "runner_started" : "cli_started", runId: record.runId });
    if (kind === "termination") record.lastError = "termination_unconfirmed";
    if (kind === "launch_unknown") record.status = "launch_unknown";
    if (kind === "recovery_claim") record.sessionRecovery = { previousRun: { runId: randomUUID() } };
    await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json"), JSON.stringify(record));
    f.advance(31000);
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.canOpen, false);
    assert.equal((await openTerminal(f.root, { project: f.input.project, terminalId: record.id,
      expectedRevision: current.revision, requestId: "refuse-retry" }, f.deps)).action, "attention_required");
    assert.equal(f.launches.length, 1);
  });
});

test("reused Windows PIDs release stopped windows only with evidence for every surviving process", async t => {
  const cases = [
    { name: "reused CLI after runner exit", alive: [300011], births: [10000], state: "exited" },
    { name: "reused runner after CLI exit", alive: [300010], births: [10000], state: "exited" },
    { name: "both PIDs reused", alive: [300010, 300011], births: [10000, 10000], state: "exited" },
    { name: "original CLI survives runner reuse", alive: [300010, 300011], births: [10000, -1000] },
    { name: "original runner survives CLI reuse", alive: [300010, 300011], births: [-1000, 10000] },
    { name: "original orphan CLI", alive: [300011], births: [-1000] },
    { name: "timestamp tolerance", alive: [300011], births: [2000] },
    { name: "query fails", alive: [300011], error: true },
    { name: "query omits PID", alive: [300011], births: [] },
    { name: "invalid creation time", alive: [300011], births: [NaN] },
    { name: "previous run event", alive: [300011], births: [10000], eventRun: randomUUID() },
    { name: "different PID event", alive: [300011], births: [10000], eventPid: 300099 },
    { name: "missing event", alive: [300011], births: [10000], noHistory: true },
    { name: "termination uncertainty persists", alive: [300011], births: [10000], lastError: "termination_unconfirmed", skipQuery: true },
    { name: "recent running lease stays protected", alive: [300010, 300011], births: [10000, 10000], recent: true, state: "running", skipQuery: true },
  ];
  for (const sample of cases) await t.test(sample.name, async t => {
    const f = await fixture(t);
    const created = (await createTerminal(f.root, f.input, f.deps)).terminal;
    const record = await f.record(created.id);
    const at = new Date(f.deps.now()).toISOString();
    Object.assign(record, { status: "running", runnerPid: 300010, cliPid: 300011, lastHeartbeatAt: at, lastError: sample.lastError ?? null });
    record.history = sample.noHistory ? [] : [
      { event: "runner_started", at, runId: record.runId, runnerPid: record.runnerPid },
      { event: "cli_started", at, runId: sample.eventRun ?? record.runId, cliPid: sample.eventPid ?? record.cliPid },
    ];
    const file = path.join(f.root, ".runtime", "terminals", f.input.project, `${record.id}.json`);
    await writeFile(file, JSON.stringify(record));
    const before = await readFile(file);
    sample.alive.forEach(pid => f.alive.add(pid));
    if (!sample.recent) f.advance(60000);
    f.deps.readProcessStartTimes = async pids => {
      assert.equal(sample.skipQuery, undefined, "Do not query protected fast paths");
      assert.ok(pids.every(pid => sample.alive.includes(pid)));
      if (sample.error) throw new Error("unavailable process metadata");
      return (sample.births ?? []).map((offset, index) => ({ pid: sample.alive[index],
        startedAt: Number.isFinite(offset) ? new Date(Date.parse(at) + offset).toISOString() : "invalid" }));
    };
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    const expected = sample.state ?? "unknown";
    assert.equal(current.observation.state, expected);
    assert.equal(current.canConfigure, expected === "exited");
    const identity = { project: f.input.project, terminalId: record.id };
    assert.equal((await listTerminalSessions(f.root, identity, f.deps)).canManage, expected === "exited");
    assert.deepEqual(await readFile(file), before, "Observing process reuse never rewrites the lease");
    if (expected !== "exited") {
      await assert.rejects(manageTerminalSession(f.root, { ...identity, action: "archive", requestId: "blocked-history",
        expectedRevision: record.revision }, f.deps), { code: "terminal_busy" });
    } else {
      const changed = await configureTerminal(f.root, { ...identity, title: "Stopped window", requestId: "released-config",
        expectedRevision: record.revision }, f.deps);
      assert.equal(changed.terminal.title, "Stopped window");
    }
    assert.equal(f.launches.length, 1, "Observation and management do not relaunch a CLI");
  });
});

test("recent window limits rank activity and panel touches before history and process reads", async t => {
  const f = await fixture(t), shared = path.join(f.deps.baseEnv.USERPROFILE, ".claude", "projects"), group = path.join(shared, "project");
  await mkdir(group, { recursive: true });
  const entries = [];
  for (let index = 0; index < 3; index++) {
    f.advance(1000);
    const { terminal } = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", deferOpen: true, requestId: `recent-${index}` }, f.deps);
    const record = await f.record(terminal.id), sessionId = randomUUID();
    await mkdir(record.homeDirectory, { recursive: true });
    await symlink(shared, path.join(record.homeDirectory, "projects"), process.platform === "win32" ? "junction" : "dir");
    const file = path.join(group, sessionId + ".jsonl");
    await writeFile(file, JSON.stringify({ type: "user", sessionId, cwd: f.cwd }) + "\n");
    const at = new Date(f.deps.now()).toISOString(), pid = 300040 + index;
    Object.assign(record, { nativeSessionId: sessionId, runId: randomUUID(), status: "running", runnerPid: pid, cliPid: null, lastHeartbeatAt: at });
    record.history.push({ event: "runner_started", at, runId: record.runId, runnerPid: pid });
    await writeFile(path.join(f.root, ".runtime", "terminals", record.project, record.id + ".json"), JSON.stringify(record));
    entries.push({ record, file });
  }
  await createTerminal(f.root, { ...f.input, deferOpen: true, requestId: "other-client" }, f.deps);
  f.advance(60000);
  const [first, second, third] = entries;
  const touch = new Date(f.deps.now() + 2000).toISOString();
  await updatePanelState(f.root, { scope: "terminals", action: "touch", key: `terminal:${second.record.project}:${second.record.id}`, usedAt: touch });
  Object.assign(third.record, { updatedAt: new Date(f.deps.now() + 86400000).toISOString(), lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
  await writeFile(path.join(f.root, ".runtime", "terminals", third.record.project, third.record.id + ".json"), JSON.stringify(third.record));
  const files = entries.map(({ record }) => path.join(f.root, ".runtime", "terminals", record.project, record.id + ".json"));
  const before = await Promise.all(files.map(file => readFile(file)));
  let activityAt = new Date(f.deps.now() + 1000).toISOString();
  const activityReads = [], pidReads = [], identityReads = [], historyReads = [];
  const deps = { ...f.deps, isAlive: pid => { pidReads.push(pid); return true; },
    readActivity: async record => { activityReads.push(record.id); return record.id === first.record.id ? { updatedAt: activityAt } : null; },
    readProcessStartTimes: async pids => { identityReads.push(...pids); return []; } };
  const originalLstat = fs.lstat;
  fs.lstat = async (file, ...args) => { if (/\.jsonl(?:\.bridge-archive)?$/.test(String(file))) historyReads.push(path.basename(String(file))); return originalLstat(file, ...args); };
  syncBuiltinESMExports();
  let recent;
  try { recent = await listTerminals(f.root, f.input.project, deps, { client: "claude", limit: 1 }); }
  finally { fs.lstat = originalLstat; syncBuiltinESMExports(); }
  assert.deepEqual(recent.terminals.map(row => row.id), [second.record.id]);
  assert.equal(recent.terminals[0].lastUsedAt, touch);
  assert.deepEqual({ total: recent.total, limit: recent.limit, hasMore: recent.hasMore }, { total: 3, limit: 1, hasMore: true });
  assert.deepEqual(activityReads.sort(), entries.map(({ record }) => record.id).sort(), "read each scoped activity receipt once, including the selected card");
  assert.deepEqual([...new Set(pidReads)], [second.record.runnerPid]);
  assert.deepEqual(identityReads, [second.record.runnerPid]);
  assert.ok(historyReads.some(name => name === path.basename(second.file)));
  assert.ok(historyReads.every(name => name.startsWith(second.record.nativeSessionId)), "unselected transcripts are not inspected");
  activityReads.length = pidReads.length = identityReads.length = historyReads.length = 0;
  fs.lstat = async (file, ...args) => { if (/\.jsonl(?:\.bridge-archive)?$/.test(String(file))) historyReads.push(path.basename(String(file))); return originalLstat(file, ...args); };
  syncBuiltinESMExports();
  let targeted;
  try { targeted = await listTerminals(f.root, f.input.project, { ...deps,
    listTasks: async () => { assert.fail("an exact native session lookup must not enumerate background tasks"); },
  }, { client: "claude", sessionIds: [first.record.nativeSessionId] }); }
  finally { fs.lstat = originalLstat; syncBuiltinESMExports(); }
  assert.deepEqual(targeted.terminals.map(row => row.id), [first.record.id]);
  assert.deepEqual(activityReads, [first.record.id]);
  assert.deepEqual([...new Set(pidReads)], [first.record.runnerPid]);
  assert.deepEqual(identityReads, [first.record.runnerPid]);
  assert.ok(historyReads.every(name => name.startsWith(first.record.nativeSessionId)), "an exact guard lookup never reads unrelated transcripts");
  activityAt = new Date(f.deps.now() + 3000).toISOString();
  const next = await listTerminals(f.root, f.input.project, deps, { client: "claude", limit: 2 });
  assert.deepEqual(next.terminals.map(row => row.id), [first.record.id, second.record.id], "the next read sees activity changes; heartbeat and record maintenance do not reorder windows");
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before);
  await assert.rejects(manageTerminalSession(f.root, { project: third.record.project, terminalId: third.record.id,
    expectedRevision: third.record.revision, action: "archive", requestId: "hidden-running-archive" }, deps), { code: "terminal_busy" });
});

test("recent window limits merge workers with native candidates and preserve full-registry ownership", async t => {
  const f = await fixture(t);
  const old = (await createTerminal(f.root, { ...f.input, deferOpen: true, requestId: "old-native" }, f.deps)).terminal;
  f.advance(2000);
  const recent = (await createTerminal(f.root, { ...f.input, deferOpen: true, requestId: "recent-native" }, f.deps)).terminal;
  const worker = (id, agentId, age) => ({ id, project: f.input.project, cwd: f.cwd, title: id, revision: 1, status: "in_progress",
    updatedAt: new Date(f.deps.now() + age).toISOString(), execution: { runtime: "cli", agentId, agentType: "codex", startedAt: old.createdAt },
    run: { workerPid: age, runnerPid: age + 1, startedAt: old.createdAt }, progress: null });
  const stale = worker("older-worker", "older-agent", -1000), current = worker("current-worker", "current-agent", 1000);
  const tasks = [stale, current, worker("owned-worker", old.agentId, 9000),
    { ...current, id: "older-task", status: "completed", updatedAt: new Date(f.deps.now() + 10000).toISOString() }];
  const queried = [];
  const deps = { ...f.deps, listTasks: async () => tasks, readWorkerProcesses: async pids => { queried.push(pids); return []; } };
  const result = await listTerminals(f.root, f.input.project, deps, { client: "codex", limit: 2 });
  assert.deepEqual(result.terminals.map(row => row.id), [workerTerminalId(current), recent.id]);
  assert.equal(result.total, 4); assert.equal(result.hasMore, true);
  assert.deepEqual(queried, [[current.run.workerPid]], "old or native-owned workers must not be queried");
  assert.equal(result.terminals[0].taskId, current.id, "a live task keeps the agent's worker identity ahead of a completed task");
  const complete = await listTerminals(f.root, f.input.project, deps, { client: "codex" });
  assert.equal(complete.terminals.length, 4); assert.ok(complete.terminals.some(row => row.id === old.id));
  assert.equal(complete.terminals.filter(row => row.agentId === old.agentId).length, 1);
  assert.equal(new Set(complete.terminals.map(row => row.id)).size, 4);
});

test("recent window limits handle empty scopes and reject invalid counts before reads", async t => {
  const f = await fixture(t);
  for (const limit of [0, -1, 1.5, 2001, NaN, "20", true])
    await assert.rejects(listTerminals(f.root, null, f.deps, { client: "desktop", limit }), { code: "invalid_request" });
  assert.deepEqual(await listTerminals(f.root, null, f.deps, { client: "desktop", limit: 20 }),
    { project: null, terminals: [], limit: 20, total: 0, hasMore: false });
  assert.deepEqual(await listTerminals(f.root, f.input.project, f.deps, { client: "codex", limit: 20 }),
    { project: f.input.project, terminals: [], limit: 20, total: 0, hasMore: false });
});

test("one listing shares a process identity query and the next listing observes again", async t => {
  const f = await fixture(t); const records = [];
  for (let index = 0; index < 3; index++) {
    const { terminal } = await createTerminal(f.root, { ...f.input, requestId: `batch-${index}` }, f.deps);
    const record = await f.record(terminal.id), pid = 300020 + index;
    Object.assign(record, { status: "running", runnerPid: pid, cliPid: null, lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
    record.history.push({ event: "runner_started", at: record.lastHeartbeatAt, runId: record.runId, runnerPid: pid });
    await writeFile(path.join(f.root, ".runtime", "terminals", record.project, record.id + ".json"), JSON.stringify(record));
    records.push(record); f.alive.add(pid);
  }
  f.advance(60000); let calls = 0;
  f.deps.readProcessStartTimes = async pids => {
    calls++; assert.deepEqual([...pids].sort(), records.map(r => r.runnerPid));
    return calls === 1 ? pids.map(pid => ({ pid, startedAt: new Date(f.deps.now()).toISOString() })) : [];
  };
  assert.ok((await listTerminals(f.root, f.input.project, f.deps)).terminals.every(row => row.observation.state === "exited"));
  assert.equal(calls, 1);
  assert.ok((await listTerminals(f.root, f.input.project, f.deps)).terminals.every(row => row.observation.state === "unknown"));
  assert.equal(calls, 2, "unknown metadata never reuses an earlier exited decision");
});

async function observeQueueDiscovery(depsByRoot, run) {
  const candidates = [...new Set(depsByRoot.flatMap(deps => nativeExecutableCandidates("codex", {
    installationRoot: deps.installationRoot, env: deps.baseEnv,
  }).map(entry => entry.path)))];
  const counts = new Map(candidates.map(file => [file, 0]));
  const originalStat = fs.stat;
  fs.stat = async (file, ...args) => {
    if (counts.has(String(file))) counts.set(String(file), counts.get(String(file)) + 1);
    return originalStat(file, ...args);
  };
  syncBuiltinESMExports();
  try { await run(counts); }
  finally { fs.stat = originalStat; syncBuiltinESMExports(); }
}

test("queue discovery is shared within one window listing and refreshed for actions and later listings", async t => {
  const f = await fixture(t), windows = [];
  for (let index = 0; index < 3; index++) windows.push((await createTerminal(f.root,
    { ...f.input, deferOpen: true, recover: false, requestId: `queue-window-${index}` },
    { ...f.deps, codexQueueAvailable: true })).terminal);
  const running = await f.record(windows[0].id);
  Object.assign(running, { status: "running", runnerPid: 300010, cliPid: 300011,
    nativeSessionId: randomUUID(), lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
  await writeFile(path.join(f.root, ".runtime/terminals", running.project, `${running.id}.json`), JSON.stringify(running));
  f.alive.add(300010); f.alive.add(300011);
  await observeQueueDiscovery([f.deps], async counts => {
    const first = await listTerminals(f.root, f.input.project, f.deps);
    assert.equal(first.terminals.length, 3);
    assert.ok(first.terminals.every(row => !row.canAutoReceive && !row.canQueueDesktop && !row.canRecover));
    assert.equal(first.terminals.find(row => row.id === running.id).observation.state, "running");
    assert.ok(counts.size > 0);
    assert.deepEqual([...counts.values()], [...counts].map(() => 1), "missing executables are resolved once for the whole listing");
    await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: windows[1].id,
      expectedRevision: windows[1].revision, requestId: "enable-after-list", autoReceive: true }, f.deps),
    error => error.code === "auto_receive_unsupported");
    assert.deepEqual([...counts.values()], [...counts].map(() => 2), "an action must freshly check capability");
    await listTerminals(f.root, f.input.project, f.deps);
    assert.deepEqual([...counts.values()], [...counts].map(() => 3), "the next listing must resolve again");
    t.diagnostic(`Three windows (including one running): ${counts.size} candidate stats per listing; action checked afresh.`);
  });
});

test("queue discovery keeps recorded installation roots separate from the current default", async t => {
  const f = await fixture(t), other = { ...f.deps, installationRoot: path.join(f.directory, "other-installation") };
  for (const [index, deps] of [f.deps, other, other].entries()) await createTerminal(f.root,
    { ...f.input, deferOpen: true, recover: false, requestId: `queue-root-${index}` }, { ...deps, codexQueueAvailable: true });
  const current = { ...f.deps, installationRoot: undefined, baseEnv: { ...f.deps.baseEnv,
    KELIVO_BRIDGE_CLI_HOME: path.join(f.directory, "new-default") } };
  await observeQueueDiscovery([f.deps, other, current], async counts => {
    assert.equal((await listTerminals(f.root, f.input.project, current)).terminals.length, 3);
    assert.deepEqual([...counts.values()], [...counts].map(() => 1), "each recorded root and the environment default get their own lookup");
    await listTerminals(f.root, f.input.project, current);
    assert.deepEqual([...counts.values()], [...counts].map(() => 2));
  });
});

test("queue discovery skips other clients and Codex windows outside the recent limit", async t => {
  const f = await fixture(t);
  const codex = (await createTerminal(f.root, { ...f.input, deferOpen: true, recover: false },
    { ...f.deps, codexQueueAvailable: true })).terminal;
  f.advance(1000);
  const claude = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a",
    deferOpen: true, requestId: "newer-claude" }, f.deps)).terminal;
  await observeQueueDiscovery([f.deps], async counts => {
    assert.deepEqual((await listTerminals(f.root, f.input.project, f.deps, { client: "claude" })).terminals.map(row => row.id), [claude.id]);
    assert.deepEqual((await listTerminals(f.root, f.input.project, f.deps, { client: "desktop" })).terminals, []);
    assert.deepEqual((await listTerminals(f.root, f.input.project, f.deps, { limit: 1 })).terminals.map(row => row.id), [claude.id]);
    assert.deepEqual([...counts.values()], [...counts].map(() => 0));
    assert.deepEqual((await listTerminals(f.root, f.input.project, f.deps, { client: "codex", limit: 1 })).terminals.map(row => row.id), [codex.id]);
    assert.deepEqual([...counts.values()], [...counts].map(() => 1));
  });
});

test("queue discovery preserves boolean and promise capability overrides without probing", async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, { ...f.input, deferOpen: true }, { ...f.deps, codexQueueAvailable: true });
  const running = await f.record(terminal.id);
  Object.assign(running, { status: "running", runnerPid: 300012, cliPid: 300013,
    nativeSessionId: randomUUID(), lastHeartbeatAt: new Date(f.deps.now()).toISOString() });
  await writeFile(path.join(f.root, ".runtime/terminals", running.project, `${running.id}.json`), JSON.stringify(running));
  f.alive.add(300012); f.alive.add(300013);
  await observeQueueDiscovery([f.deps], async counts => {
    for (const available of [true, false, Promise.resolve(true), Promise.resolve(false)]) {
      const [row] = (await listTerminals(f.root, f.input.project, { ...f.deps, codexQueueAvailable: available })).terminals;
      const expected = await available;
      assert.deepEqual([row.canAutoReceive, row.canQueueDesktop, row.canRecover], [expected, expected, expected]);
    }
    assert.deepEqual([...counts.values()], [...counts].map(() => 0));
  });
});

test("Claude window listings discover shared filenames once and refresh them on the next request", async t => {
  const f = await fixture(t), shared = path.join(f.deps.baseEnv.USERPROFILE, ".claude", "projects"), group = path.join(shared, "project");
  await mkdir(group, { recursive: true });
  const entries = [];
  for (let index = 0; index < 3; index++) {
    const { terminal } = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", deferOpen: true, requestId: `shared-${index}` }, f.deps);
    const record = await f.record(terminal.id), sessionId = randomUUID();
    await mkdir(record.homeDirectory, { recursive: true });
    await symlink(shared, path.join(record.homeDirectory, "projects"), process.platform === "win32" ? "junction" : "dir");
    const file = path.join(group, sessionId + ".jsonl");
    await writeFile(file, JSON.stringify({ type: "user", sessionId, cwd: f.cwd }) + "\n");
    Object.assign(record, { nativeSessionId: sessionId, status: "exited" });
    await writeFile(path.join(f.root, ".runtime", "terminals", record.project, record.id + ".json"), JSON.stringify(record));
    entries.push({ record, file });
  }
  const reads = new Map();
  const deps = { ...f.deps, readHistoryDirectory: async (folder, options) => {
    reads.set(folder, (reads.get(folder) ?? 0) + 1); return fs.readdir(folder, options);
  } };
  const first = await listTerminals(f.root, f.input.project, deps, { client: "claude" });
  assert.ok(first.terminals.every(row => row.session.state === "shared"));
  assert.equal(reads.get(await realpath(shared)), 1);
  assert.equal(reads.get(path.join(await realpath(shared), "project")), 1);
  await fs.rename(entries[0].file, entries[0].file + ".bridge-archive");
  await unlink(entries[1].file);
  const second = await listTerminals(f.root, f.input.project, deps, { client: "claude" });
  assert.equal(second.terminals.find(row => row.id === entries[0].record.id).session.state, "archived");
  assert.equal(second.terminals.find(row => row.id === entries[1].record.id).session.state, "missing");
  assert.equal(reads.get(await realpath(shared)), 2);
  const duplicate = path.join(shared, "new-project"); await mkdir(duplicate);
  await writeFile(path.join(duplicate, entries[2].record.nativeSessionId + ".jsonl"), await readFile(entries[2].file));
  const third = await listTerminals(f.root, f.input.project, deps, { client: "claude" });
  const conflicted = third.terminals.find(row => row.id === entries[2].record.id);
  assert.equal(conflicted.session.state, "unavailable");
  assert.equal(conflicted.canManageSession, false);
});

test("Windows process time lookup is bounded, scoped and read only; failures remain unknown", async () => {
  const startedAt = "2026-09-09T12:00:10.000Z";
  const options = { platform: "win32", env: {}, clock: () => 0, exec: async (command, args, settings) => {
    assert.match(command, /WindowsPowerShell.*powershell\.exe$/);
    assert.equal(settings.windowsHide, true);
    assert.equal(settings.timeout, 5000);
    assert.match(args.at(-1), /foreach \(\$processId in @\(101,102\)\)/);
    assert.match(args.at(-1), /Process\]::GetProcessById\(\$processId\)/);
    assert.doesNotMatch(args.at(-1), /Stop-Process|CommandLine|Remove-Item|INVALID/);
    return { stdout: `101|${startedAt}\n999|${startedAt}\n102|invalid\n` };
  } };
  assert.deepEqual(await readWindowsProcessStartTimes([101, 102, 101, -1, "INVALID"], options), [{ pid: 101, startedAt }]);
  for (const exec of [async () => { throw new Error("denied"); }, async () => ({ stdout: "" }), async () => ({ stdout: "null" })]) {
    assert.deepEqual(await readWindowsProcessStartTimes([101], { platform: "win32", env: {}, exec }), []);
  }
  assert.deepEqual(await readWindowsProcessStartTimes([101], { platform: "linux", exec: () => assert.fail("Windows only") }), []);
});

test("a running native terminal is focused once, cannot switch channels, and exposes only requested identity", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, model: "gpt-override" }, f.deps);
  const synthetic = await startSynthetic(f, created.terminal);
  try {
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.observation.state, "running");
    assert.equal(current.recordedModel, "gpt-override");
    assert.equal(current.modelSource, "override");
    const stored = await f.record(current.id);
    await assert.rejects(runOwnedTerminal(f.root, { project: f.input.project, terminalId: current.id, runId: stored.runId },
      { ...f.deps, pid: 300099, runCli: () => assert.fail("A duplicate runner must not start a CLI") }), { code: "run_already_claimed" });
    const request = { project: f.input.project, terminalId: current.id, expectedRevision: current.revision, requestId: "focus-once" };
    assert.equal((await openTerminal(f.root, request, f.deps)).action, "focused");
    assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
    assert.equal(f.focuses.length, 1);
    assert.equal(f.launches.length, 1);
    const updated = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: current.id,
      expectedRevision: updated.revision, requestId: "busy-config", channelId: f.channels[1].id }, f.deps), { code: "terminal_busy" });
    assert.equal(f.registrations[0].runtime, "external");
    assert.deepEqual(f.registrations[0].channel, f.channels[0]);
    const call = synthetic.invocations[0];
    assert.equal(call.env.FIXTURE_PRIVATE_KEY, "private-fixture-key");
    assert.equal(call.env.KELIVO_BRIDGE_AGENT_ID, undefined);
    assert.ok(call.args.some((argument) => argument.includes(`KELIVO_BRIDGE_AGENT_ID=${JSON.stringify(current.agentId)}`)));
    assert.doesNotMatch(JSON.stringify(await f.record(current.id)), /private-fixture-key|old-unrelated-agent/);
  } finally { await synthetic.finish(); }
  assert.equal(f.statuses.at(-1).status, "unavailable");
});

test("stopped channel configuration preserves the prior run identity and resumes only the owned native session", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, f.input, f.deps);
  const nativeId = randomUUID();
  const synthetic = await startSynthetic(f, created.terminal, { sessionId: nativeId, writeSession: true });
  await synthetic.finish();
  const stopped = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(stopped.nativeSessionId, nativeId);
  const configured = await configureTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "configure-next", channelId: f.channels[1].id, model: null }, f.deps);
  assert.equal(configured.terminal.selectedChannelId, f.channels[1].id);
  assert.deepEqual(configured.terminal.recordedChannel, f.channels[0]);
  assert.equal(configured.terminal.recordedModel, "gpt-fixture");
  await assert.rejects(openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "stale-open" }, f.deps), { code: "revision_conflict" });
  await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: configured.terminal.revision, requestId: "resume-owned" }, f.deps);
  const last = f.launches.at(-1);
  assert.equal(last.homeDirectory, f.launches[0].homeDirectory);
  assert.equal(last.nativeSessionId, nativeId);
  assert.deepEqual(nativeCliCommand(last, { executable: "codex-fixture", channel: f.channels[1] }).args.slice(0, 2), ["resume", nativeId]);
  const serialized = JSON.stringify(await f.record(stopped.id));
  assert.doesNotMatch(serialized, /private-fixture-conversation-body/);
  assert.match(serialized, /cli_exited/);
});

test("a live Claude channel change keeps the same process, window, session and model and replays only once", async (t) => {
  const f = await fixture(t);
  const target = { ...f.channels[2], id: "claude-b", name: "Saved Claude B", host: "other.invalid", model: "other-default" };
  f.channels.push(target);
  const writes = [];
  f.deps.hotReloadChannel = async (input) => { writes.push(input); return target; };
  const created = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", model: "keep-model" }, f.deps);
  const first = await startSynthetic(f, created.terminal, { writeSession: true });
  await first.finish();
  const stopped = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id, expectedRevision: stopped.revision,
    requestId: "resume-before-live-change" }, f.deps);
  const synthetic = await startSynthetic(f, stopped);
  try {
    const before = await f.record(stopped.id);
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.canHotSwitch, true);
    assert.equal(current.canConfigure, false);
    const input = { project: f.input.project, terminalId: current.id, expectedRevision: current.revision,
      requestId: "hot-channel", channelId: target.id, applyToRunning: true };
    const changed = await configureTerminal(f.root, input, f.deps);
    assert.equal(changed.action, "channel_reload_requested");
    assert.equal(changed.terminal.channel.id, target.id);
    assert.equal(changed.terminal.recordedChannel.id, "claude-a");
    assert.equal(changed.terminal.recordedModel, "keep-model");
    assert.equal(changed.terminal.channelSwitch.mode, "settings_reload");
    const after = await f.record(current.id);
    for (const key of ["id", "agentId", "runId", "windowKey", "runnerPid", "cliPid", "nativeSessionId", "homeDirectory", "status", "recordedModel"]) {
      assert.deepEqual(after[key], before[key], key);
    }
    assert.equal(after.selectedChannelId, target.id);
    assert.equal((await configureTerminal(f.root, input, f.deps)).duplicate, true);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].homeDirectory, before.homeDirectory);
    assert.equal(f.launches.length, 2);
    assert.equal(synthetic.invocations.length, 1);
    assert.equal(f.registrations.at(-1).channel.id, target.id);
    assert.equal(f.registrations.at(-1).model, "keep-model");
    await assert.rejects(configureTerminal(f.root, { ...input, requestId: "stale-hot" }, f.deps), { code: "revision_conflict" });
    await assert.rejects(configureTerminal(f.root, { ...input, channelId: "claude-a" }, f.deps), { code: "request_conflict" });
    await assert.rejects(configureTerminal(f.root, { ...input, expectedRevision: after.revision, requestId: "also-model", model: "change" }, f.deps),
      { code: "invalid_request" });
  } finally { await synthetic.finish(); }
});

test("a live Codex switch changes only the next request route and preserves native work and recovery", async t => {
  const f = await fixture(t), captured = [], resolved = [], prepare = f.deps.prepareChannel;
  const target = f.channels[1];
  f.deps.prepareChannel = async options => {
    const prepared = await prepare(options);
    await options.routeConnection({ channel: prepared.channel, baseUrl: "https://fixture.invalid/v1" });
    return prepared;
  };
  f.deps.startDiagnostics = async options => {
    captured.push(options);
    return { baseUrl: "http://127.0.0.1:12346/live/v1", close: async () => {} };
  };
  let unavailable = false;
  f.deps.codexLiveChannel = async ({ channelId }) => {
    resolved.push(channelId);
    if (unavailable) throw Object.assign(new Error("synthetic catalog unavailable"), { code: "channel_unavailable" });
    return { channel: f.channels.find(entry => entry.id === channelId), baseUrl: `https://${channelId === target.id ? "next" : "first"}.invalid/v1`,
      authorization: channelId === target.id ? "Bearer private-next-key" : "Bearer private-first-key" };
  };
  const created = await createTerminal(f.root, { ...f.input, model: "keep-model", effort: "max", fullAccess: true }, f.deps);
  const running = await startSynthetic(f, created.terminal);
  try {
    let stored = await f.record(created.terminal.id);
    const nativeSessionId = randomUUID();
    const file = path.join(f.root, ".runtime", "terminals", f.input.project, stored.id + ".json");
    await writeFile(file, JSON.stringify({ ...stored, nativeSessionId, title: `Live channel work · ${stored.recordedChannel.name}`, recover: true,
      recoverySettings: { intervalSeconds: 1, maxMinutes: 0 },
      codexRecovery: { runId: stored.runId, state: "watching", attempts: 7 },
      channelSwitch: { runId: randomUUID(), requestedAt: "old-run", channel: target } }));
    await registerAgent(f.root, { project: f.input.project, agentId: stored.agentId, agentType: "codex", runtime: "external" });
    const task = await createTask(f.root, { project: f.input.project, taskId: "live-channel-work", title: "Keep current work", goal: "Keep the running attempt", cwd: f.cwd, maxAttempts: 1 });
    const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.input.project, KELIVO_BRIDGE_AGENT_ID: stored.agentId,
      KELIVO_BRIDGE_TERMINAL_ID: stored.id, KELIVO_BRIDGE_RUN_ID: stored.runId };
    const claim = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: stored.agentId, expectedRevision: task.revision }, { ...f.deps, env });
    stored = await f.record(stored.id);
    const firstRoute = (await captured[0].context()).route;
    assert.equal(firstRoute.upstream, "https://first.invalid/v1");
    assert.equal(firstRoute.replayCompatibility, false, "a switch from an old run does not change this run's route");
    await captured[0].context();
    assert.deepEqual(resolved, ["codex-a"], "credentials are cached until a channel selection changes");
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.canHotSwitch, true);
    assert.equal(current.title, "Live channel work");
    const input = { project: f.input.project, terminalId: current.id, expectedRevision: current.revision,
      requestId: "codex-live-next", channelId: target.id, applyToRunning: true };
    const switched = await configureTerminal(f.root, input, f.deps);
    const after = await f.record(current.id);
    assert.equal(switched.action, "channel_reload_requested");
    assert.equal(switched.terminal.channel.id, target.id);
    assert.equal(switched.terminal.channelSwitch.mode, "relay_reload");
    assert.equal(switched.terminal.title, "Live channel work");
    assert.equal(after.title, "Live channel work");
    for (const key of ["id", "agentId", "runId", "runnerPid", "cliPid", "nativeSessionId", "windowKey", "homeDirectory", "status",
      "recordedChannel", "recordedModel", "model", "effort", "sandbox", "approvalPolicy", "startup", "recover", "recoverySettings", "codexRecovery", "launchTaskId"])
      assert.deepEqual(after[key], stored[key], key);
    assert.deepEqual(await getTask(f.root, task.project, task.id), claim, "switching does not alter or reclaim work");
    const nextRoute = (await captured[0].context()).route;
    assert.equal(nextRoute.upstream, "https://next.invalid/v1");
    assert.equal(nextRoute.authorization, "Bearer private-next-key");
    assert.equal(nextRoute.replayCompatibility, true, "cross-channel history gets the existing bounded compatibility path");
    assert.equal(firstRoute.authorization, "Bearer private-first-key", "an accepted request retains its route");
    assert.equal((await configureTerminal(f.root, input, f.deps)).duplicate, true);
    assert.equal(f.launches.length, 1); assert.equal(running.invocations.length, 1);
    assert.doesNotMatch(JSON.stringify({ after, switched, registrations: f.registrations }), /private-(next|first)-key/);
    await assert.rejects(configureTerminal(f.root, { ...input, expectedRevision: after.revision, requestId: "live-and-model", model: "other-model" }, f.deps), { code: "invalid_request" });
    f.advance(1);
    await configureTerminal(f.root, { ...input, expectedRevision: after.revision, requestId: "live-back", channelId: "codex-a" }, f.deps);
    unavailable = true;
    await assert.rejects(captured[0].context(), { code: "channel_unavailable" });
    unavailable = false;
    assert.equal((await captured[0].context()).route.upstream, "https://first.invalid/v1", "a failed read is retried without using the previous route");
    const latest = await f.record(current.id);
    await writeFile(file, JSON.stringify({ ...latest, runId: randomUUID() }));
    await assert.rejects(captured[0].context(), { code: "run_changed" });
    await writeFile(file, JSON.stringify(latest));
  } finally { await running.finish(); }
});

test("CCS-owned routes resolve each request in both runners, never reuse a stopped route or change the native run", async t => {
  for (const agentType of ["codex", "claude"]) {
    const f = await fixture(t), captured = [], prepare = f.deps.prepareChannel;
    const channel = { id: `ccs-routing:${agentType}`, name: "CCS", agentType, host: "127.0.0.1:15721",
      model: "keep-model", protocol: agentType === "codex" ? "responses" : "messages", source: "ccs-routing", available: false };
    f.channels.push(channel);
    const input = { ...f.input, agentType, channelId: channel.id, autoReceive: false, recover: false, model: "keep-model" };
    await assert.rejects(createTerminal(f.root, input, f.deps), { code: "channel_unavailable" });
    assert.equal(f.launches.length, 0);
    channel.available = true;
    f.deps.prepareChannel = async options => {
      const prepared = await prepare(options);
      await options.routeConnection({ channel: prepared.channel, baseUrl: "http://127.0.0.1:15721/v1" });
      return prepared;
    };
    f.deps.startDiagnostics = async options => {
      captured.push(options);
      return { baseUrl: "http://127.0.0.1:12346/live/v1", close: async () => {} };
    };
    let port = 15721, reads = 0, enabled = true, activityReads = 0;
    const nativeEventId = randomUUID();
    f.deps.readActivity = current => { activityReads++; return { sessionId: current.nativeSessionId, nativeEventId }; };
    f.deps[agentType === "codex" ? "codexLiveChannel" : "claudeLiveChannel"] = async ({ channelId }) => {
      reads++;
      if (channelId !== channel.id) return { channel: f.channels.find(row => row.id === channelId), baseUrl: "https://direct.invalid/v1",
        authorization: "Bearer direct-fixture", headers: { authorization: "Bearer direct-fixture" } };
      if (!enabled) throw Object.assign(new Error("routing stopped"), { code: "channel_unavailable" });
      return { channel, baseUrl: `http://127.0.0.1:${port}/v1`, authorization: "Bearer PROXY_MANAGED", headers: { authorization: "Bearer PROXY_MANAGED" } };
    };
    const created = await createTerminal(f.root, { ...input, channelId: `${agentType}-a` }, f.deps), running = await startSynthetic(f, created.terminal);
    try {
      assert.equal(captured.length, 1, "CCS routing works without enabling request capture");
      const before = await f.record(created.terminal.id);
      const baselineActivityReads = activityReads;
      assert.equal((await captured[0].context()).route.upstream, "https://direct.invalid/v1");
      assert.equal((await captured[0].context()).route.upstream, "https://direct.invalid/v1");
      assert.equal(reads, 1, "direct card credentials remain cached");
      assert.equal(activityReads, baselineActivityReads, "direct requests do not add an activity read");
      await configureTerminal(f.root, { project: f.input.project, terminalId: before.id, expectedRevision: before.revision,
        requestId: "follow-ccs", channelId: channel.id, applyToRunning: true }, f.deps);
      const first = await captured[0].context();
      assert.equal(first.nativeEventId, agentType === "claude" ? nativeEventId : undefined);
      assert.equal(first.title, before.title);
      port = 15722;
      const second = await captured[0].context();
      assert.equal(reads, 3); assert.equal(first.route.upstream, "http://127.0.0.1:15721/v1");
      assert.equal(second.route.upstream, "http://127.0.0.1:15722/v1"); assert.equal(second.capture, false);
      enabled = false;
      await assert.rejects(captured[0].context(), { code: "channel_unavailable" });
      enabled = true; assert.equal((await captured[0].context()).route.upstream, second.route.upstream);
      const after = await f.record(created.terminal.id);
      for (const key of ["runId", "nativeSessionId", "recordedModel", "recover", "recoverySettings", "sandbox", "approvalPolicy"])
        assert.deepEqual(after[key], before[key]);
      assert.equal(running.invocations.length, 1); assert.equal(f.launches.length, 1);
    } finally { await running.finish(); }
  }
});

test("live switching refuses legacy Codex and uncertain Claude processes and keeps state when the config write fails", async (t) => {
  const f = await fixture(t);
  const codex = (await createTerminal(f.root, f.input, f.deps)).terminal;
  const running = await startSynthetic(f, codex);
  try {
    const current = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(current.canHotSwitch, false);
    await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: current.id,
      expectedRevision: current.revision, requestId: "codex-hot", channelId: f.channels[1].id, applyToRunning: true }, f.deps),
      { code: "hot_switch_unavailable" });
  } finally { await running.finish(); }
  const claude = (await createTerminal(f.root, { ...f.input, requestId: "claude-create", agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: claude.id,
    expectedRevision: claude.revision, requestId: "claude-starting", channelId: "claude-a", applyToRunning: true }, f.deps),
    { code: "hot_switch_unavailable" });
  const native = await startSynthetic(f, claude);
  try {
    const before = await f.record(claude.id);
    f.deps.hotReloadChannel = async () => { throw Object.assign(new Error("config write failed"), { code: "EACCES" }); };
    await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: claude.id,
      expectedRevision: before.revision, requestId: "write-failed", channelId: "claude-a", applyToRunning: true }, f.deps), { code: "EACCES" });
    assert.deepEqual(await f.record(claude.id), before);
  } finally { await native.finish(); }
});

test("a prior CLI without a saved session requires an explicit new-session action", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, f.input, f.deps);
  const synthetic = await startSynthetic(f, created.terminal);
  await synthetic.finish();
  let stopped = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(stopped.requiresNewSession, true);
  const refused = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "restore-not-new" }, f.deps);
  assert.equal(refused.action, "attention_required");
  assert.equal(refused.terminal.attentionReason, "native_session_missing");
  assert.equal(f.launches.length, 1);
  const request = { project: f.input.project, terminalId: stopped.id, expectedRevision: refused.terminal.revision,
    requestId: "explicit-new", allowNewSession: true };
  assert.equal((await openTerminal(f.root, request, f.deps)).action, "launched");
  assert.equal((await openTerminal(f.root, request, f.deps)).duplicate, true);
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].nativeSessionId, null);
});

test("a missing recorded Codex session is never replaced by another session in its home", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, f.input, f.deps);
  const originalId = randomUUID();
  const synthetic = await startSynthetic(f, created.terminal, { sessionId: originalId, writeSession: true });
  await synthetic.finish();
  const stored = await f.record(created.terminal.id);
  assert.equal(stored.nativeSessionId, originalId);
  const sessions = path.join(stored.homeDirectory, "sessions", "2026", "09", "09");
  await unlink(path.join(sessions, `rollout-${originalId}.jsonl`));
  const otherId = randomUUID();
  await writeFile(path.join(sessions, `rollout-${otherId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: otherId } }) + "\n");
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: stored.id,
    expectedRevision: stored.revision, requestId: "missing-recorded-session" }, f.deps);
  assert.equal(reopened.action, "attention_required");
  assert.equal(reopened.terminal.attentionReason, "native_session_missing");
  assert.equal(reopened.terminal.requiresNewSession, true);
  assert.equal(reopened.terminal.nativeSessionId, originalId);
  assert.equal((await f.record(stored.id)).nativeSessionId, originalId);
  assert.equal(f.launches.length, 1);
  const fresh = await openTerminal(f.root, { project: f.input.project, terminalId: stored.id,
    expectedRevision: reopened.terminal.revision, requestId: "explicit-fresh-after-missing", allowNewSession: true }, f.deps);
  assert.equal(fresh.terminal.nativeSessionId, null);
  assert.equal(f.launches.at(-1).nativeSessionId, null);
  const freshId = randomUUID();
  const next = await startSynthetic(f, fresh.terminal, { sessionId: freshId, writeSession: true });
  await next.finish();
  const final = await f.record(stored.id);
  assert.equal(final.nativeSessionId, freshId);
  assert.ok(final.previousNativeSessionIds.includes(originalId));
  assert.ok(final.previousNativeSessionIds.includes(otherId));
});

test("new supported windows default to automatic pickup and only a stopped window can change it", async (t) => {
  const f = await fixture(t);
  const claude = { ...f.input, agentType: "claude", channelId: "claude-a" };

  const plain = (await createTerminal(f.root, claude, f.deps)).terminal;
  assert.equal(plain.autoReceive, true, "automatic pickup defaults on for a supported new window");
  assert.equal(plain.canAutoReceive, true);
  const plainRecord = await f.record(plain.id);
  assert.equal(plainRecord.autoReceive, true);

  const opted = (await createTerminal(f.root, { ...claude, autoReceive: true, requestId: "create-opted" }, f.deps)).terminal;
  assert.equal(opted.autoReceive, true);

  // A different opt-in with the same request ID is a conflict, not a silent reuse.
  await assert.rejects(createTerminal(f.root, { ...claude, autoReceive: false, requestId: "create-opted" }, f.deps), /different settings/);
  const repeated = await createTerminal(f.root, { ...claude, autoReceive: true, requestId: "create-opted" }, f.deps);
  assert.equal(repeated.duplicate, true);

  await assert.rejects(createTerminal(f.root, { ...f.input, autoReceive: true, requestId: "create-codex-opted" }, f.deps),
    (error) => error.code === "auto_receive_unsupported");
  const codex = (await createTerminal(f.root, { ...f.input, requestId: "create-codex" }, f.deps)).terminal;
  assert.equal(codex.autoReceive, false);
  assert.equal(codex.canAutoReceive, false, "other clients stay manual");

  // An omitted opt-in preserves the stored choice and the old fingerprint shape.
  const stopped = await f.record(opted.id);
  stopped.status = "exited";
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, opted.id + ".json"), JSON.stringify(stopped));
  const untouched = await configureTerminal(f.root, { project: f.input.project, terminalId: opted.id,
    expectedRevision: stopped.revision, requestId: "rename-only", title: "Renamed window" }, { ...f.deps, isAlive: () => false });
  assert.equal(untouched.terminal.autoReceive, true);
  const turnedOff = await configureTerminal(f.root, { project: f.input.project, terminalId: opted.id,
    expectedRevision: untouched.terminal.revision, requestId: "opt-out", autoReceive: false }, { ...f.deps, isAlive: () => false });
  assert.equal(turnedOff.terminal.autoReceive, false);
  assert.equal((await f.record(opted.id)).history.at(-1).autoReceive, false);

  // A running window may hot-switch its channel, but the launch option stays fixed.
  const live = (await createTerminal(f.root, { ...claude, autoReceive: false, requestId: "create-live" }, f.deps)).terminal;
  const running = await f.record(live.id);
  running.status = "running";
  running.runnerPid = 300008;
  running.cliPid = 300009;
  running.lastHeartbeatAt = new Date(f.deps.now()).toISOString();
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, live.id + ".json"), JSON.stringify(running));
  f.alive.add(300008);
  f.alive.add(300009);
  const liveDeps = { ...f.deps, hotReloadChannel: async () => f.channels[2] };
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: live.id,
    expectedRevision: running.revision, requestId: "live-with-opt-in", channelId: "claude-a", autoReceive: true, applyToRunning: true }, liveDeps),
    (error) => error.code === "invalid_request");
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: live.id,
    expectedRevision: running.revision, requestId: "running-opt-in", autoReceive: true }, liveDeps),
    (error) => error.code === "terminal_busy");
  const switched = await configureTerminal(f.root, { project: f.input.project, terminalId: live.id,
    expectedRevision: running.revision, requestId: "live-channel-only", channelId: "claude-a", applyToRunning: true }, liveDeps);
  assert.equal(switched.action, "channel_reload_requested", "a live channel switch is unaffected by the new option");
  assert.equal(switched.terminal.autoReceive, false);
});

test("new windows default to recovery when supported and preserve explicit choices", async (t) => {
  const f = await fixture(t);
  const claude = { ...f.input, agentType: "claude", channelId: "claude-a" };

  const plain = (await createTerminal(f.root, claude, f.deps)).terminal;
  assert.equal(plain.recover, true, "new Claude windows enable recovery by default");
  assert.equal(plain.canRecover, true);
  assert.equal((await f.record(plain.id)).recover, true);
  assert.equal(f.launches.at(-1).recover, true);
  assert.equal((await f.record(plain.id)).recoverySettings.intervalSeconds, 1);
  assert.equal((await f.record(plain.id)).recoverySettings.maxMinutes, 0);

  const opted = (await createTerminal(f.root, { ...claude, autoReceive: false, recover: true, requestId: "create-recovering" }, f.deps)).terminal;
  assert.equal(opted.recover, true);
  assert.equal(opted.autoReceive, false, "the two opt-ins are independent");
  assert.equal((await createTerminal(f.root, { ...claude, autoReceive: false, requestId: "create-recovering" }, f.deps)).duplicate, true);
  await assert.rejects(createTerminal(f.root, { ...claude, autoReceive: false, recover: false, requestId: "create-recovering" }, f.deps), /different settings/);

  // Codex requires its native queue; it never acquires a fictitious StopFailure hook.
  await assert.rejects(createTerminal(f.root, { ...f.input, recover: true, requestId: "create-codex-recovering" }, { ...f.deps, codexQueueAvailable: false }),
    (error) => error.code === "recovery_unsupported");
  const codex = (await createTerminal(f.root, { ...f.input, requestId: "create-codex-plain" }, { ...f.deps, codexQueueAvailable: false })).terminal;
  assert.equal(codex.recover, false);
  assert.equal(codex.canRecover, false);
  const codexEnabled = (await createTerminal(f.root, { ...f.input, requestId: "codex-native-recovery" }, { ...f.deps, codexQueueAvailable: true })).terminal;
  assert.equal(codexEnabled.recover, true);
  assert.equal(codexEnabled.canRecover, true);
  assert.equal(codexEnabled.autoReceive, true);
  assert.equal((await f.record(codexEnabled.id)).recoverySettings.maxMinutes, 0);
  assert.equal((await f.record(codexEnabled.id)).recoverySettings.restartOnResourceMismatch, true);

  const stopped = await f.record(opted.id);
  stopped.status = "exited";
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, opted.id + ".json"), JSON.stringify(stopped));
  const untouched = await configureTerminal(f.root, { project: f.input.project, terminalId: opted.id,
    expectedRevision: stopped.revision, requestId: "recover-rename-only", title: "Renamed window" }, { ...f.deps, isAlive: () => false });
  assert.equal(untouched.terminal.recover, true, "an omitted opt-in keeps the stored choice");
  const turnedOff = await configureTerminal(f.root, { project: f.input.project, terminalId: opted.id,
    expectedRevision: untouched.terminal.revision, requestId: "recover-opt-out", recover: false }, { ...f.deps, isAlive: () => false });
  assert.equal(turnedOff.terminal.recover, false);
  assert.equal((await f.record(opted.id)).history.at(-1).recover, false);

  // Live recovery has its own narrow configuration; it cannot piggyback a channel change.
  const live = (await createTerminal(f.root, { ...claude, requestId: "create-live-recovering" }, f.deps)).terminal;
  const running = await f.record(live.id);
  running.status = "running";
  running.runnerPid = 300010;
  running.cliPid = 300011;
  running.lastHeartbeatAt = new Date(f.deps.now()).toISOString();
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, live.id + ".json"), JSON.stringify(running));
  f.alive.add(300010);
  f.alive.add(300011);
  const liveDeps = { ...f.deps, hotReloadChannel: async () => f.channels[2] };
  await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: live.id,
    expectedRevision: running.revision, requestId: "live-with-recovery", channelId: "claude-a", recover: true, applyToRunning: true }, liveDeps),
  (error) => error.code === "invalid_request");
  const changed = await configureTerminal(f.root, { project: f.input.project, terminalId: live.id,
    expectedRevision: running.revision, requestId: "running-recovery", recover: true }, liveDeps);
  assert.equal(changed.terminal.recover, true);
  assert.equal(changed.action, "recovery_configured");
  const after = await f.record(live.id);
  for (const key of ["runId", "nativeSessionId", "runnerPid", "cliPid", "selectedChannelId", "model", "permissionMode"]) assert.equal(after[key], running[key]);
  const settings = JSON.parse(await readFile(path.join(after.homeDirectory, "settings.json"), "utf8"));
  assert.equal(settings.hooks.StopFailure[0].hooks[0].asyncRewake, true);
});

test("old creation confirmations and saved opt-outs survive new pickup and recovery defaults", async t => {
  for (const agentType of ["claude", "codex"]) {
    const f = await fixture(t);
    const deps = { ...f.deps, codexQueueAvailable: true, isAlive: () => false };
    const input = { ...f.input, agentType, channelId: agentType + "-a", recover: false, autoReceive: false };
    const created = await createTerminal(f.root, input, deps);
    assert.equal(created.terminal.recover, false);
    assert.equal(f.launches.at(-1).recover, false);
    const file = path.join(f.root, ".runtime", "terminals", f.input.project, created.terminal.id + ".json");
    const original = await readFile(file);
    const { recover, autoReceive, ...oldOmittedRequest } = input;
    const replay = await createTerminal(f.root, oldOmittedRequest, deps);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.terminal.recover, false);
    assert.equal(replay.terminal.autoReceive, false);
    assert.deepEqual(await readFile(file), original, "a retry confirms the old request without migrating it");
    assert.equal(f.launches.length, 1);
    await assert.rejects(createTerminal(f.root, { ...input, recover: true }, deps), { code: "request_conflict" });
    const stopped = await f.record(created.terminal.id);
    stopped.status = "exited";
    await writeFile(file, JSON.stringify(stopped));
    const renamed = await configureTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
      expectedRevision: stopped.revision, requestId: "keep-recovery-off", title: "Saved opt-out" }, deps);
    assert.equal(renamed.terminal.recover, false);
    const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
      expectedRevision: renamed.terminal.revision, requestId: "reopen-opted-out" }, deps);
    assert.equal(reopened.terminal.recover, false);
    assert.equal(reopened.terminal.autoReceive, false);
    assert.equal(f.launches.at(-1).recover, false);
  }
});

test("new explicit bypass requests carry saved startup choices without altering a replayed legacy window", async t => {
  const f = await fixture(t);
  const input = { ...f.input, sandbox: "danger-full-access", approvalPolicy: "never" };
  const created = await createTerminal(f.root, input, f.deps);
  assert.equal(created.terminal.startup.mode, "saved");
  assert.equal(created.terminal.startup.trustWorkspace, true);
  assert.equal(created.terminal.startup.confirmFullAccess, true);
  assert.equal(created.terminal.startup.useWindowsSandbox, false);
  const record = await f.record(created.terminal.id);
  delete record.startup;
  const file = path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json");
  await writeFile(file, JSON.stringify(record));
  const bytes = await readFile(file);
  const replay = await createTerminal(f.root, input, f.deps);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.terminal.startup.mode, "manual");
  assert.deepEqual(await readFile(file), bytes);
  const restoredForm = await createTerminal(f.root, { ...input, startup: { mode: "manual" } }, f.deps);
  assert.equal(restoredForm.duplicate, true);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(f.launches.length, 1);
});

test("reopening a recovering window preserves its saved unlimited setting", async t => {
  const f = await fixture(t), deps = { ...f.deps, codexQueueAvailable: true, isAlive: () => false };
  const created = await createTerminal(f.root, { ...f.input, recover: true }, deps);
  const record = await f.record(created.terminal.id);
  record.status = "exited";
  record.recoverySettings = { ...record.recoverySettings, intervalSeconds: 7, maxMinutes: 0 };
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json"), JSON.stringify(record));
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: record.id,
    expectedRevision: record.revision, requestId: "reopen-unlimited-recovery", allowNewSession: true }, deps);
  assert.equal(reopened.action, "launched"); assert.equal(f.launches.length, 2);
  const after = await f.record(record.id);
  assert.equal(after.recover, true); assert.equal(after.recoverySettings.intervalSeconds, 7); assert.equal(after.recoverySettings.maxMinutes, 0);
});

test("compaction defaults preserve legacy requests and both clients accept an explicit threshold", async (t) => {
  const f = await fixture(t);
  const claude = { ...f.input, agentType: "claude", channelId: "claude-a" };
  const plain = (await createTerminal(f.root, claude, f.deps)).terminal;
  assert.equal(plain.autoCompactTokens, 200000);
  assert.equal((await f.record(plain.id)).autoCompactTokens, 200000);
  assert.equal(f.launches.at(-1).autoCompactTokens, 200000);
  assert.equal((await createTerminal(f.root, claude, f.deps)).duplicate, true);
  await assert.rejects(createTerminal(f.root, { ...claude, autoCompactTokens: null }, f.deps), { code: "request_conflict" });
  assert.equal(plain.canConfigureCompaction, true);
  const file = path.join(f.root, ".runtime", "terminals", f.input.project, plain.id + ".json");
  const legacy = await f.record(plain.id);
  delete legacy.autoCompactTokens;
  legacy.createFingerprint = createHash("sha256").update(JSON.stringify({
    action: "create", agentType: claude.agentType, channelId: claude.channelId,
    title: claude.title, cwd: claude.cwd, model: null,
  })).digest("hex");
  await writeFile(file, JSON.stringify(legacy));
  const before = await readFile(file);
  for (const input of [claude, { ...claude, autoCompactTokens: null }]) {
    const replay = await createTerminal(f.root, input, f.deps);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.terminal.autoCompactTokens, null);
  }
  assert.deepEqual(await readFile(file), before, "replaying an old request does not migrate its record");

  for (const value of [100000, 200000, 1000000]) {
    const input = { ...claude, requestId: "compaction-" + value, autoCompactTokens: value };
    const chosen = await createTerminal(f.root, input, f.deps);
    assert.equal(chosen.terminal.autoCompactTokens, value);
    assert.equal((await f.record(chosen.terminal.id)).autoCompactTokens, value);
    assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
    await assert.rejects(createTerminal(f.root, { ...input, autoCompactTokens: null }, f.deps), { code: "request_conflict" });
  }
  const launchCount = f.launches.length;
  for (const value of [99999, 1000001, 200000.5, "200000", true]) {
    await assert.rejects(createTerminal(f.root, { ...claude, requestId: "invalid-compaction", autoCompactTokens: value }, f.deps),
      { code: "invalid_request" });
  }
  assert.equal(f.launches.length, launchCount);

  const defaultCodex = (await createTerminal(f.root, { ...f.input, requestId: "codex-omitted-compaction" }, f.deps)).terminal;
  assert.equal(defaultCodex.autoCompactTokens, 200000);
  const codex = (await createTerminal(f.root, { ...f.input, requestId: "codex-default", autoCompactTokens: null }, f.deps)).terminal;
  assert.equal(codex.autoCompactTokens, null);
  assert.equal(codex.canConfigureCompaction, true);
  const chosenCodex = (await createTerminal(f.root, { ...f.input, requestId: "codex-compaction", autoCompactTokens: 200000 }, f.deps)).terminal;
  assert.equal(chosenCodex.autoCompactTokens, 200000);
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, codex.id + ".json"), JSON.stringify({ ...(await f.record(codex.id)), status: "exited" }));
  const configuredCodex = await configureTerminal(f.root, { project: f.input.project, terminalId: codex.id,
    expectedRevision: codex.revision, requestId: "codex-config-compaction", autoCompactTokens: 300000 }, f.deps);
  assert.equal(configuredCodex.terminal.autoCompactTokens, 300000);
  for (const value of [99999, 1000001, "200000"]) {
    await assert.rejects(createTerminal(f.root, { ...f.input, requestId: "codex-compaction", autoCompactTokens: value }, f.deps),
      { code: "invalid_request" });
    await assert.rejects(configureTerminal(f.root, { project: f.input.project, terminalId: codex.id,
      expectedRevision: codex.revision, requestId: "codex-config-compaction", autoCompactTokens: value }, f.deps),
      { code: "invalid_request" });
  }
});

test("compaction configuration keeps omitted values, clears explicit null and retains legacy request fingerprints", async (t) => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a",
    autoCompactTokens: 200000 }, f.deps)).terminal;
  const file = path.join(f.root, ".runtime", "terminals", f.input.project, created.id + ".json");
  const stopped = { ...(await f.record(created.id)), status: "exited" };
  await writeFile(file, JSON.stringify(stopped));
  const base = { project: f.input.project, terminalId: created.id };
  const rename = { ...base, expectedRevision: stopped.revision, requestId: "compaction-rename-only", title: "Renamed window" };
  let current = await configureTerminal(f.root, rename, f.deps);
  assert.equal(current.terminal.autoCompactTokens, 200000);
  assert.equal((await f.record(created.id)).requests.at(-1).fingerprint, createHash("sha256").update(JSON.stringify({
    action: "configure", terminalId: created.id, expectedRevision: stopped.revision, title: rename.title,
  })).digest("hex"));
  assert.equal((await configureTerminal(f.root, rename, f.deps)).duplicate, true);

  const change = { ...base, expectedRevision: current.terminal.revision, requestId: "compaction-change", autoCompactTokens: 300000 };
  current = await configureTerminal(f.root, change, f.deps);
  assert.equal(current.terminal.autoCompactTokens, 300000);
  assert.equal((await configureTerminal(f.root, change, f.deps)).duplicate, true);
  await assert.rejects(configureTerminal(f.root, { ...change, autoCompactTokens: 400000 }, f.deps), { code: "request_conflict" });

  const clear = { ...base, expectedRevision: current.terminal.revision, requestId: "compaction-default", autoCompactTokens: null };
  current = await configureTerminal(f.root, clear, f.deps);
  assert.equal(current.terminal.autoCompactTokens, null);
  assert.equal((await f.record(created.id)).history.at(-1).autoCompactTokens, null);
  const before = await readFile(file);
  assert.equal((await configureTerminal(f.root, clear, f.deps)).duplicate, true);
  await assert.rejects(configureTerminal(f.root, { ...clear, autoCompactTokens: undefined }, f.deps), { code: "request_conflict" });
  for (const value of [99999, 1000001, 200000.5, "200000", false]) {
    await assert.rejects(configureTerminal(f.root, { ...base, expectedRevision: current.terminal.revision,
      requestId: "invalid-config-compaction", autoCompactTokens: value }, f.deps), { code: "invalid_request" });
  }
  assert.deepEqual(await readFile(file), before, "replays and rejected changes leave the saved settings unchanged");

  const codex = (await createTerminal(f.root, { ...f.input, requestId: "codex-config-default" }, f.deps)).terminal;
  const codexFile = path.join(f.root, ".runtime", "terminals", f.input.project, codex.id + ".json");
  await writeFile(codexFile, JSON.stringify({ ...(await f.record(codex.id)), status: "exited" }));
  const codexDefault = await configureTerminal(f.root, { project: f.input.project, terminalId: codex.id,
    expectedRevision: codex.revision, requestId: "codex-clear-compaction", autoCompactTokens: null }, f.deps);
  assert.equal(codexDefault.terminal.autoCompactTokens, null);
});

test("a running window cannot change or clear its compaction threshold during a live channel switch", async (t) => {
  const f = await fixture(t);
  const created = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a",
    autoCompactTokens: 200000 }, f.deps)).terminal;
  const file = path.join(f.root, ".runtime", "terminals", f.input.project, created.id + ".json");
  const running = { ...(await f.record(created.id)), status: "running", runnerPid: 300014, cliPid: 300015,
    lastHeartbeatAt: new Date(f.deps.now()).toISOString() };
  await writeFile(file, JSON.stringify(running));
  f.alive.add(running.runnerPid); f.alive.add(running.cliPid);
  const before = await readFile(file);
  const input = { project: f.input.project, terminalId: created.id, expectedRevision: running.revision };
  const deps = { ...f.deps, hotReloadChannel: async () => f.channels[2] };
  for (const value of [300000, null]) {
    await assert.rejects(configureTerminal(f.root, { ...input, requestId: "running-compaction", autoCompactTokens: value }, deps),
      { code: "terminal_busy" });
    await assert.rejects(configureTerminal(f.root, { ...input, requestId: "live-compaction", channelId: "claude-a",
      applyToRunning: true, autoCompactTokens: value }, deps), { code: "invalid_request" });
  }
  assert.deepEqual(await readFile(file), before);
  const switched = await configureTerminal(f.root, { ...input, requestId: "compaction-channel-only", channelId: "claude-a", applyToRunning: true }, deps);
  assert.equal(switched.action, "channel_reload_requested");
  assert.equal(switched.terminal.autoCompactTokens, 200000);
});

test("only a chosen Claude threshold adds the native flag and existing compaction disables are preserved", async (t) => {
  const f = await fixture(t);
  const prepare = f.deps.prepareChannel;
  const nativeDisables = { DISABLE_COMPACT: "1", DISABLE_AUTO_COMPACT: "1" };
  f.deps.prepareChannel = async (input) => {
    const prepared = await prepare(input);
    await writeFile(path.join(input.homeDirectory, "settings.json"), JSON.stringify({ env: nativeDisables }));
    return { ...prepared, env: { ...prepared.env, ...nativeDisables } };
  };
  const created = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a",
    autoCompactTokens: 200000 }, f.deps)).terminal;
  const record = { ...(await f.record(created.id)), root: f.root };
  const prepared = { executable: "synthetic-cli.exe", channel: f.channels[2] };
  for (const value of [undefined, null]) {
    assert.equal(nativeCliCommand({ ...record, autoCompactTokens: value }, prepared).args.includes("--autocompact"), false);
  }
  for (const value of [100000, 1000000]) {
    const args = nativeCliCommand({ ...record, autoCompactTokens: value }, prepared).args;
    assert.equal(args.filter((arg) => arg === "--autocompact").length, 1);
    assert.equal(args[args.indexOf("--autocompact") + 1], String(value));
  }
  assert.equal(nativeCliCommand({ ...record, agentType: "codex" }, prepared).args.includes("--autocompact"), false);
  const synthetic = await startSynthetic(f, created);
  try {
    const invocation = synthetic.invocations[0];
    assert.equal(invocation.args[invocation.args.indexOf("--autocompact") + 1], "200000");
    for (const [key, value] of Object.entries(nativeDisables)) assert.equal(invocation.env[key], value);
    const settings = JSON.parse(await readFile(path.join(record.homeDirectory, "settings.json"), "utf8"));
    assert.deepEqual(settings.env, nativeDisables);
  } finally { await synthetic.finish(); }
});

test("every native launch carries its run binding and Claude inbox uses hooks without development channels", async (t) => {
  const f = await fixture(t);
  const opted = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", autoReceive: true }, f.deps)).terminal;
  const manual = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a", requestId: "create-manual" }, f.deps)).terminal;
  const optedRecord = { ...(await f.record(opted.id)), root: f.root, runId: randomUUID() };
  const manualRecord = { ...(await f.record(manual.id)), root: f.root, runId: randomUUID() };

  const optedArgs = nativeCliCommand(optedRecord, { executable: "claude-fixture", channel: f.channels[2] }).args;
  const flag = optedArgs.indexOf("--dangerously-load-development-channels");
  assert.equal(flag, -1, "automatic pickup uses asyncRewake without a channel-account gate");
  const optedEnv = JSON.parse(optedArgs[optedArgs.indexOf("--mcp-config") + 1]).mcpServers.cli_link.env;
  assert.equal(optedEnv.KELIVO_BRIDGE_AUTO_RECEIVE, undefined);
  assert.equal(optedEnv.KELIVO_BRIDGE_RUN_ID, optedRecord.runId, "the server is bound to this exact run");
  assert.equal(optedEnv.KELIVO_BRIDGE_TERMINAL_ID, opted.id);
  assert.equal(optedEnv.KELIVO_BRIDGE_AGENT_ID, optedRecord.agentId);

  const manualArgs = nativeCliCommand(manualRecord, { executable: "claude-fixture", channel: f.channels[2] }).args;
  assert.equal(manualArgs.includes("--dangerously-load-development-channels"), false);
  const manualEnv = JSON.parse(manualArgs[manualArgs.indexOf("--mcp-config") + 1]).mcpServers.cli_link.env;
  assert.equal(manualEnv.KELIVO_BRIDGE_AUTO_RECEIVE, undefined);
  assert.equal(manualEnv.KELIVO_BRIDGE_RUN_ID, manualRecord.runId, "manual claims bind to their launch without enabling the inbox");

  // Defence in depth: even a hand-edited Codex record cannot reach the flag.
  const codex = (await createTerminal(f.root, { ...f.input, requestId: "create-codex" }, f.deps)).terminal;
  const forced = { ...(await f.record(codex.id)), root: f.root, runId: randomUUID(), autoReceive: true };
  const codexArgs = nativeCliCommand(forced, { executable: "codex-fixture", channel: f.channels[0] }).args;
  assert.equal(codexArgs.includes("--dangerously-load-development-channels"), false);
  assert.equal(codexArgs.some((arg) => String(arg).includes("KELIVO_BRIDGE_AUTO_RECEIVE")), false);
  assert.ok(codexArgs.includes(`mcp_servers.cli_link.env.KELIVO_BRIDGE_RUN_ID=${JSON.stringify(forced.runId)}`));
});

test("Claude uses a chosen UUID for new sessions and resumes only after its own session file exists", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps);
  const first = await f.record(created.terminal.id);
  const args = nativeCliCommand({ ...first, root: f.root }, { executable: "claude-fixture", channel: f.channels[2] }).args;
  assert.deepEqual(args.slice(0, 2), ["--session-id", first.candidateSessionId]);
  assert.equal(args.includes("--resume"), false);
  const synthetic = await startSynthetic(f, created.terminal, { writeSession: true });
  await synthetic.finish();
  const stopped = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
  assert.equal(stopped.nativeSessionId, first.candidateSessionId);
  await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "claude-resume" }, f.deps);
  const resumed = nativeCliCommand(f.launches.at(-1), { executable: "claude-fixture", channel: f.channels[2] }).args;
  assert.deepEqual(resumed.slice(0, 2), ["--resume", first.candidateSessionId]);
  assert.equal(resumed.includes("--session-id"), false);
  for (const invocation of [args, resumed]) {
    assert.equal(invocation.filter((arg) => arg === "--allow-dangerously-skip-permissions").length, 1);
    assert.equal(invocation.includes("--dangerously-skip-permissions"), false);
    assert.equal(invocation.includes("--permission-mode"), false);
  }
});

test("the native Claude runner installs hooks and exposes bounded activity without changing its claim", async (t) => {
  const f = await fixture(t);
  const prepare = f.deps.prepareChannel;
  f.deps.prepareChannel = async (input) => {
    const result = await prepare(input);
    await writeFile(path.join(input.homeDirectory, "settings.json"), JSON.stringify({ theme: "light", hooks: {
      PostToolUse: [{ hooks: [{ type: "command", command: "existing-user-hook" }] }],
    } }));
    return result;
  };
  const created = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps);
  const synthetic = await startSynthetic(f, created.terminal);
  try {
    const before = await f.record(created.terminal.id);
    const settings = JSON.parse(await readFile(path.join(before.homeDirectory, "settings.json"), "utf8"));
    assert.equal(settings.theme, "light");
    assert.equal(settings.hooks.PostToolUse[0].hooks[0].command, "existing-user-hook");
    const hook = settings.hooks.PostToolUse.find(group => !group.matcher
      && group.hooks.some(hook => hook.command === process.execPath))?.hooks[0];
    assert.equal(hook.command, process.execPath);
    const execution = spawnSync(hook.command, hook.args, { encoding: "utf8", windowsHide: true, timeout: 10000,
      input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: before.candidateSessionId,
        cwd: f.cwd, tool_name: "Bash", tool_input: { command: "private-fixture-input" }, tool_response: "private-fixture-response" }),
    });
    assert.equal(execution.status, 0);
    assert.deepEqual(JSON.parse(execution.stdout), {});
    const card = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(card.observation.state, "running");
    assert.equal(card.activity.source, "claude_hook");
    assert.equal(card.activity.phase, "working");
    assert.equal(card.activity.tool, "Bash");
    assert.equal(card.activity.sessionId, before.candidateSessionId);
    assert.deepEqual(await f.record(created.terminal.id), before);
    assert.doesNotMatch(JSON.stringify(card), /private-fixture/);
    assert.doesNotMatch(await readFile(path.join(before.homeDirectory, "bridge-activity.json"), "utf8"), /private-fixture/);
  } finally { await synthetic.finish(); }
});

test("the native Codex runner installs its own hooks and binds them to the launched run", async (t) => {
  const f = await fixture(t);
  const prepare = f.deps.prepareChannel;
  f.deps.prepareChannel = async (input) => {
    const result = await prepare(input);
    await writeFile(path.join(input.homeDirectory, "hooks.json"), JSON.stringify({ hooks: {
      PreToolUse: [{ hooks: [{ type: "command", command: "\"existing-user-hook.exe\"" }] }],
    } }));
    return result;
  };
  const created = await createTerminal(f.root, f.input, f.deps);
  const synthetic = await startSynthetic(f, created.terminal);
  try {
    const before = await f.record(created.terminal.id);
    // The Codex hook command carries no run, so the CLI process supplies the run it was launched with.
    assert.equal(synthetic.invocations[0].env.KELIVO_BRIDGE_RUN_ID, before.runId);
    assert.equal(synthetic.invocations[0].env.KELIVO_BRIDGE_AGENT_ID, undefined);
    const hooks = JSON.parse(await readFile(path.join(before.homeDirectory, "hooks.json"), "utf8")).hooks;
    assert.equal(hooks.PreToolUse[0].hooks[0].command, "\"existing-user-hook.exe\"");
    const hook = hooks.PostToolUse.at(-1).hooks[0];
    const command = process.platform === "win32" ? hook.commandWindows : hook.command;
    assert.equal(command.includes(before.runId), false);
    const sessionId = randomUUID();
    const run = (env, input) => {
      const options = { encoding: "utf8", windowsHide: true, timeout: 10000,
        env: { ...process.env, ...env }, input: JSON.stringify(input) };
      return process.platform === "win32"
        ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], options)
        : spawnSync(command, { ...options, shell: true });
    };
    const execution = run({ KELIVO_BRIDGE_RUN_ID: before.runId }, { hook_event_name: "PostToolUse", session_id: sessionId,
      cwd: f.cwd, tool_name: "Bash", tool_input: { command: "private-fixture-input" }, tool_response: "private-fixture-response" });
    assert.equal(execution.status, 0);
    assert.deepEqual(JSON.parse(execution.stdout), {});
    const card = (await listTerminals(f.root, f.input.project, f.deps)).terminals[0];
    assert.equal(card.observation.state, "running");
    assert.equal(card.activity.source, "codex_hook");
    assert.equal(card.activity.phase, "working");
    assert.equal(card.activity.tool, "Bash");
    // A hook without this launch's run, or from another window's run, cannot relabel this terminal.
    for (const env of [{ KELIVO_BRIDGE_RUN_ID: "" }, { KELIVO_BRIDGE_RUN_ID: randomUUID() }]) {
      const stale = run(env, { hook_event_name: "SessionEnd", session_id: sessionId, cwd: f.cwd });
      assert.equal(stale.status, 0);
      assert.deepEqual(JSON.parse(stale.stdout), {});
    }
    assert.equal((await listTerminals(f.root, f.input.project, f.deps)).terminals[0].activity.phase, "working");
    assert.deepEqual(await f.record(created.terminal.id), before);
    assert.doesNotMatch(JSON.stringify(card), /private-fixture/);
    assert.doesNotMatch(await readFile(path.join(before.homeDirectory, "bridge-activity.json"), "utf8"), /private-fixture/);
  } finally { await synthetic.finish(); }
});

test("a missing recorded Claude session requires an explicit fresh session with a different chosen UUID", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps);
  const synthetic = await startSynthetic(f, created.terminal, { writeSession: true });
  await synthetic.finish();
  const stopped = await f.record(created.terminal.id);
  const originalId = stopped.nativeSessionId;
  assert.ok(originalId);
  await unlink(path.join(stopped.homeDirectory, "projects", "synthetic-project", `${originalId}.jsonl`));
  const refused = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "missing-claude-session" }, f.deps);
  assert.equal(refused.action, "attention_required");
  assert.equal(refused.terminal.attentionReason, "native_session_missing");
  assert.equal(refused.terminal.requiresNewSession, true);
  assert.equal(refused.terminal.nativeSessionId, originalId);
  assert.equal(f.launches.length, 1);
  const fresh = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: refused.terminal.revision, requestId: "fresh-claude-session", allowNewSession: true }, f.deps);
  assert.equal(fresh.action, "launched");
  const launched = f.launches.at(-1);
  assert.equal(launched.homeDirectory, stopped.homeDirectory);
  assert.equal(launched.nativeSessionId, null);
  assert.notEqual(launched.candidateSessionId, originalId);
  assert.ok(launched.previousNativeSessionIds.includes(originalId));
  assert.deepEqual(nativeCliCommand(launched, { executable: "claude-fixture", channel: f.channels[2] }).args.slice(0, 2),
    ["--session-id", launched.candidateSessionId]);
  const next = await startSynthetic(f, fresh.terminal, { writeSession: true });
  await next.finish();
  assert.equal((await f.record(stopped.id)).nativeSessionId, launched.candidateSessionId);
});

test("ambiguous Codex session headers require a choice and explicit new sessions exclude every prior ID", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, f.input, f.deps);
  const synthetic = await startSynthetic(f, created.terminal);
  await synthetic.finish();
  const stopped = await f.record(created.terminal.id);
  const sessions = path.join(stopped.homeDirectory, "sessions", "2026", "09", "09");
  await mkdir(sessions, { recursive: true });
  const oldIds = [randomUUID(), randomUUID()];
  for (const id of oldIds) await writeFile(path.join(sessions, `rollout-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
  const refused = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "ambiguous-resume" }, f.deps);
  assert.equal(refused.action, "attention_required");
  assert.equal(refused.terminal.attentionReason, "native_session_unconfirmed");
  assert.equal(refused.terminal.requiresNewSession, true);
  assert.equal(refused.terminal.nativeSessionId, null);
  assert.equal(f.launches.length, 1);
  const fresh = await openTerminal(f.root, { project: f.input.project, terminalId: stopped.id,
    expectedRevision: refused.terminal.revision, requestId: "new-after-ambiguity", allowNewSession: true }, f.deps);
  assert.equal(fresh.action, "launched");
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches.at(-1).nativeSessionId, null);
  assert.deepEqual([...f.launches.at(-1).previousNativeSessionIds].sort(), [...oldIds].sort());
  const freshId = randomUUID();
  const next = await startSynthetic(f, fresh.terminal, { sessionId: freshId, writeSession: true });
  await next.finish();
  assert.equal((await f.record(stopped.id)).nativeSessionId, freshId);
  for (const id of oldIds) assert.match(await readFile(path.join(sessions, `rollout-${id}.jsonl`), "utf8"), new RegExp(id));
});

test("Claude clear followed by immediate exit preserves the adopted session for resume", async t => {
  const f = await fixture(t);
  const { terminal } = await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps);
  const identity = { project: terminal.project, terminalId: terminal.id, runId: terminal.runId };
  const next = randomUUID(); let old;
  f.alive.add(f.deps.pid);
  await runOwnedTerminal(f.root, identity, { ...f.deps, runCli: async options => {
    f.alive.add(300003); await options.onSpawn(300003);
    const record = await f.record(terminal.id); old = record.nativeSessionId ?? record.candidateSessionId;
    const folder = path.join(record.homeDirectory, "projects", "synthetic-project");
    await mkdir(folder, { recursive: true });
    for (const id of [old, next]) await writeFile(path.join(folder, `${id}.jsonl`), JSON.stringify({
      type: "user", sessionId: id, message: { role: "user", content: "synthetic" },
    }) + "\n");
    const deps = { now: f.deps.now, listTasks: async () => [], readMessages: async () => [] };
    await observeTerminalEvent(f.root, identity, { cwd: f.cwd, session_id: old, hook_event_name: "SessionEnd", reason: "clear" }, deps);
    await observeTerminalEvent(f.root, identity, { cwd: f.cwd, session_id: next, hook_event_name: "SessionStart", source: "clear" }, deps);
    assert.equal((await f.record(terminal.id)).nativeSessionId, next);
    f.alive.delete(300003); options.onExit?.(); return { exitCode: 0 };
  } });
  const stopped = await f.record(terminal.id);
  assert.equal(stopped.nativeSessionId, next);
  assert.deepEqual(stopped.previousNativeSessionIds, [old]);
  const args = nativeCliCommand({ ...stopped, root: f.root }, { executable: "synthetic.exe", channel: f.channels[2] }).args;
  assert.equal(args[args.indexOf("--resume") + 1], next);
});

test("a delayed native CLI lease failure after confirmed exit never kills the former PID", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 300041, exitCode: null, signalCode: null });
  const enteredLease = deferred();
  let rejectLease;
  const lease = new Promise((resolve, reject) => { rejectLease = reject; });
  const launches = [];
  const running = runNativeCli({ command: "synthetic-cli", args: [], onSpawn: () => { enteredLease.resolve(); return lease; } }, {
    platform: "win32", spawn: (command, args) => { launches.push({ command, args }); return child; },
  });
  const rejected = assert.rejects(running, { code: "lease_failed", causeCode: "LOCK_BUSY" });
  child.emit("spawn");
  await enteredLease.promise;
  child.exitCode = 0;
  child.emit("exit", 0, null);
  rejectLease(Object.assign(new Error("private fixture details"), { code: "LOCK_BUSY" }));
  await rejected;
  assert.equal(launches.length, 1);
  assert.equal(launches[0].command, "synthetic-cli");
});

test("a failed native CLI lease kills only the live child tree and confirms its exit", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 300042, exitCode: null, signalCode: null });
  const launches = [];
  const running = runNativeCli({ command: "synthetic-cli", args: [], onSpawn: async () => { throw new Error("synthetic lease rejection"); } }, {
    platform: "win32", spawn: (command, args) => {
      launches.push({ command, args });
      if (command === "synthetic-cli") return child;
      const killer = new EventEmitter();
      queueMicrotask(() => { child.signalCode = "SIGKILL"; child.emit("exit", null, "SIGKILL"); killer.emit("exit", 0); });
      return killer;
    },
  });
  const rejected = assert.rejects(running, { code: "lease_failed" });
  child.emit("spawn");
  await rejected;
  assert.deepEqual(launches[1], { command: "taskkill.exe", args: ["/PID", "300042", "/T", "/F"] });
  assert.equal(launches.length, 2);
});

test("native lease failure exposes only known phase and cause fields", async t => {
  for (const phase of ["terminal_record", "task_read", "task_resume", "worker_record", "title_update", "private arbitrary value"]) await t.test(phase, async () => {
    const child = Object.assign(new EventEmitter(), { pid: 300042, exitCode: 0, signalCode: null });
    const running = runNativeCli({ command: "synthetic-cli", args: [], onSpawn: async () => {
      throw Object.assign(new Error("private error body"), { code: "PRIVATE_CODE", leasePhase: phase, token: "private-token" });
    } }, { spawn: () => child });
    const rejected = assert.rejects(running, error => {
      assert.equal(error.code, "lease_failed"); assert.equal(error.causeCode, "lease_write_failed");
      assert.equal(error.leasePhase, phase === "private arbitrary value" ? undefined : phase);
      assert.equal(JSON.stringify(error).includes("private"), false); return true;
    });
    child.emit("spawn"); await rejected;
  });
});

test("a requested fresh-session abort waits for the owned CLI exit", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 300044, exitCode: null, signalCode: null });
  const controller = new AbortController(), spawned = deferred(), launches = [];
  const running = runNativeCli({ command: "synthetic-cli", args: [], signal: controller.signal, onSpawn: () => spawned.resolve() }, {
    platform: "win32", spawn: (command, args) => {
      launches.push({ command, args });
      return command === "synthetic-cli" ? child : new EventEmitter();
    },
  });
  child.emit("spawn"); await spawned.promise;
  controller.abort();
  assert.deepEqual(launches[1], { command: "taskkill.exe", args: ["/PID", "300044", "/T", "/F"] });
  child.signalCode = "SIGKILL"; child.emit("exit", null, "SIGKILL");
  assert.deepEqual(await running, { exitCode: null, signal: "SIGKILL" });
  controller.abort(); assert.equal(launches.length, 2);
});

test("a successful tree-kill request does not prove native CLI termination without its exit", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 300043, exitCode: null, signalCode: null });
  let exited = 0;
  const running = runNativeCli({ command: "synthetic-cli", args: [], onExit: () => { exited++; }, onSpawn: async () => { throw new Error("synthetic lease rejection"); } }, {
    platform: "win32", terminationTimeoutMs: 10, spawn: (command) => {
      if (command === "synthetic-cli") return child;
      const killer = new EventEmitter();
      queueMicrotask(() => killer.emit("exit", 0));
      return killer;
    },
  });
  const rejected = assert.rejects(running, { code: "termination_unconfirmed" });
  child.emit("spawn");
  await rejected;
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
  assert.equal(exited, 0, "a failed kill does not shut down the running child's diagnostic route");
  child.exitCode = 0; child.emit("exit", 0, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(exited, 1, "actual exit still releases the route after the main promise was rejected");
});

test("WT binds a unique starting title while leaving the friendly display title to the runner", async (t) => {
  const f = await fixture(t);
  const created = await createTerminal(f.root, { ...f.input, title: "User title ; new-tab unwanted" }, f.deps);
  const command = nativeWindowCommand(f.launches[0], { terminalExecutable: "wt-fixture.exe", nodeExecutable: "node-fixture.exe" });
  assert.equal(command.command, "wt-fixture.exe");
  assert.equal(command.args[0], "--window");
  assert.ok(command.args.includes("--reloadEnvironment"));
  assert.ok(command.args.includes("--useApplicationTitle"));
  assert.ok(command.args.includes(created.terminal.id));
  assert.equal(command.args.includes(f.cwd), false);
  assert.equal(command.args.includes("User title ; new-tab unwanted"), false);
  assert.equal(command.args[command.args.indexOf("--title") + 1], `CLI Link run ${created.terminal.runId}`);
  assert.equal(command.args.some((value) => /(^|[^\\]);/.test(value)), false);
  assert.throws(() => nativeWindowFocusCommand(f.launches[0], { powershellExecutable: "powershell-fixture.exe" }),
    { code: "focus_unavailable" });
  assert.doesNotMatch(JSON.stringify(command), /private-fixture|--model/);
  assert.equal(command.args.includes(f.input.channelId), false, "Channel selection belongs to the runner, not WT arguments");
  const legacy = nativeWindowCommand({ ...f.launches[0], nativeTabIdentity: null }, { terminalExecutable: "wt-fixture.exe" });
  assert.equal(legacy.args[legacy.args.indexOf("--title") + 1], "User title \\; new-tab unwanted");
  assert.ok(legacy.args.includes("--suppressApplicationTitle"));
  const info = await terminalConnectionInfo(f.root, { project: f.input.project, agentType: "desktop" });
  assert.match(info.context, /runtime=desktop/);
  for (const agentType of ["desktop", "codex", "claude"]) {
    const connection = await terminalConnectionInfo(f.root, { project: f.input.project, agentType });
    assert.match(connection.context, /Read cli_link_get_task before claiming/);
    assert.match(connection.context, /Check cli_link_get_handoff for prior or unclear execution/);
    assert.match(connection.context, /Preserve the workspace, checkpoint and attempt on resume/);
    assert.ok(connection.instructions.includes(connection.context));
  }
  assert.match(info.configs.codexToml, /mcp_servers\.cli_link/);
  assert.deepEqual(JSON.parse(info.configs.claudeJson).mcpServers.cli_link.env,
    { KELIVO_BRIDGE_ROOT: path.resolve(f.root), KELIVO_BRIDGE_PROJECT: f.input.project });
  assert.doesNotMatch(JSON.stringify(info), /private-fixture|Bearer|api_key|OPENAI_API_KEY/i);
});

test("WT inherits the user's default profile appearance and reloads its normal environment", { skip: process.platform !== "win32" }, async (t) => {
  const f = await fixture(t);
  await createTerminal(f.root, f.input, f.deps);
  const profileId = "{" + randomUUID() + "}";
  const settingsPath = path.join(f.directory, "wt-settings.json");
  await writeFile(settingsPath, JSON.stringify({ defaultProfile: profileId, profiles: { defaults: { colorScheme: "Fixture scheme", env: { PRIVATE_FIXTURE: "do-not-copy" } } } }));
  let launch;
  const result = await launchNativeWindow(f.launches[0], { terminalExecutable: "wt-fixture.exe", terminalSettingsPath: settingsPath, spawn: (command, args, options) => {
    launch = { command, args, options };
    const child = new EventEmitter();
    child.pid = 300010;
    queueMicrotask(() => child.emit("exit", 0));
    return child;
  } });
  assert.deepEqual(result, { accepted: true, pid: 300010 });
  assert.equal(launch.command, "wt-fixture.exe");
  assert.equal(launch.args[launch.args.indexOf("--profile") + 1], profileId);
  assert.ok(launch.args.includes("--reloadEnvironment"));
  assert.equal(launch.options.windowsHide, false);
  assert.equal(launch.options.env, undefined, "Do not overwrite the user's registry or profile environment preferences");
  assert.doesNotMatch(JSON.stringify(launch), /Fixture scheme|PRIVATE_FIXTURE|do-not-copy/);
});

test("WT profile reading accepts JSONC, resolves names to GUIDs and tolerates missing or invalid settings", async (t) => {
  const f = await fixture(t);
  const settingsPath = path.join(f.directory, "settings.json");
  const profileId = "{" + randomUUID() + "}";
  const fakeId = "{" + randomUUID() + "}";
  await writeFile(settingsPath, '\uFEFF{\n// "defaultProfile": "' + fakeId + '",\n"defaultProfile": "' + profileId + '",\n"url": "https://example.invalid/a,]/*text*/",\n/* A comment */ "profiles": { "list": [], },\n}');
  assert.equal(await readWindowsTerminalDefaultProfile({ settingsPath }), profileId);
  await writeFile(settingsPath, JSON.stringify({ defaultProfile: "PowerShell ; custom", profiles: { list: [{ name: "PowerShell ; custom", guid: profileId }] } }));
  assert.equal(await readWindowsTerminalDefaultProfile({ settingsPath }), profileId);
  for (const content of ["{ broken JSONC", "null", JSON.stringify({ defaultProfile: "PowerShell ; new-tab" }), JSON.stringify({ defaultProfile: fakeId, profiles: null })]) {
    await writeFile(settingsPath, content);
    const selected = await readWindowsTerminalDefaultProfile({ settingsPath });
    assert.equal(selected, content.includes(fakeId) ? fakeId : null);
  }
  await unlink(settingsPath);
  assert.equal(await readWindowsTerminalDefaultProfile({ settingsPath }), null);
  const fallback = nativeWindowCommand({ ...f.input, windowKey: "fixture-window" }, { terminalExecutable: "wt-fixture.exe", profileId: "invalid ; new-tab" });
  assert.equal(fallback.args.includes("--profile"), false);
  assert.ok(fallback.args.includes("--reloadEnvironment"));
});

async function legacyClaude(f, { backupOnly = false } = {}) {
  const terminal = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const record = await f.record(terminal.id);
  const sessionId = record.candidateSessionId;
  record.nativeSessionId = sessionId;
  record.candidateSessionId = null;
  record.status = "exited";
  record.history.push({ event: "cli_started", runId: record.runId });
  const projects = path.join(record.homeDirectory, "projects");
  const backup = projects + ".bridge-backup";
  const folder = path.join(backupOnly ? backup : projects, "synthetic-project");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, sessionId + ".jsonl"), "synthetic saved conversation bytes\n");
  await writeFile(path.join(f.root, ".runtime", "terminals", f.input.project, record.id + ".json"), JSON.stringify(record));
  return { terminal, record, sessionId, projects, backup };
}

for (const backupOnly of [false, true]) test(backupOnly
  ? "a failed final history link can resume the exact session and finish migration without another task attempt"
  : "a legacy Claude resume migrates history and installs the user Stop hook alongside Bridge hooks", async (t) => {
  const f = await fixture(t);
  const legacy = await legacyClaude(f, { backupOnly });
  const configDirectory = path.join(f.deps.baseEnv.USERPROFILE, ".claude");
  const userHook = path.join(configDirectory, "hooks", "stop_early_end.py");
  await mkdir(path.dirname(userHook), { recursive: true });
  await writeFile(userHook, "# synthetic Stop helper; never executed\n");
  const userSettings = JSON.stringify({ env: { FIXTURE_GLOBAL_KEY: "do-not-copy" }, hooks: { Stop: [{ hooks: [{ type: "command", command: "python", args: [userHook] }] }] } });
  await writeFile(path.join(configDirectory, "settings.json"), userSettings);
  await createTask(f.root, { project: f.input.project, title: "Preserved task", goal: "Synthetic migration budget boundary", maxAttempts: 1 });
  const statePath = path.join(f.root, f.input.project, "workflow-state.json");
  const taskState = await readFile(statePath);
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: legacy.record.id,
    expectedRevision: legacy.record.revision, requestId: "resume-legacy-claude" }, f.deps);
  assert.equal(reopened.action, "launched");
  assert.equal(reopened.terminal.nativeSessionId, legacy.sessionId);
  assert.equal(f.launches.at(-1).homeDirectory, legacy.record.homeDirectory);
  assert.equal(f.launches.at(-1).selectedChannelId, "claude-a");
  const synthetic = await startSynthetic(f, reopened.terminal);
  try {
    assert.deepEqual(synthetic.invocations[0].args.slice(0, 2), ["--resume", legacy.sessionId]);
    assert.equal(synthetic.invocations[0].env.FIXTURE_PRIVATE_KEY, "private-fixture-key");
    assert.equal(synthetic.invocations[0].env.FIXTURE_GLOBAL_KEY, undefined);
    assert.equal((await lstat(legacy.projects)).isSymbolicLink(), true);
    assert.equal(await realpath(legacy.projects), await realpath(path.join(configDirectory, "projects")));
    const installed = JSON.parse(await readFile(path.join(legacy.record.homeDirectory, "settings.json"), "utf8"));
    const stopHooks = installed.hooks.Stop.flatMap((group) => group.hooks);
    const localHook = path.join(legacy.record.homeDirectory, "hooks", "stop_early_end.py");
    assert.ok(stopHooks.some((hook) => hook.args?.includes(localHook)));
    assert.ok(stopHooks.some((hook) => hook.args?.includes(legacy.record.id)));
    assert.equal(await readFile(localHook, "utf8"), "# synthetic Stop helper; never executed\n");
    assert.equal(await readFile(path.join(configDirectory, "settings.json"), "utf8"), userSettings);
    assert.deepEqual(await readFile(statePath), taskState);
  } finally { await synthetic.finish(); }
  assert.equal((await f.record(legacy.record.id)).nativeSessionId, legacy.sessionId);
  assert.deepEqual(await readFile(statePath), taskState);
});

test("a fresh Claude window uses an explicitly installed Bridge Stop add-on when global settings lack it", async (t) => {
  const f = await fixture(t);
  const configDirectory = path.join(f.deps.baseEnv.USERPROFILE, ".claude");
  await mkdir(configDirectory, { recursive: true });
  const userSettings = JSON.stringify({ env: { FIXTURE_GLOBAL_KEY: "do-not-copy" } });
  await writeFile(path.join(configDirectory, "settings.json"), userSettings);
  const addon = path.join(f.deps.installationRoot, "addons", "claude-stop-hook");
  const script = path.join(addon, "hooks", "stop_early_end.py");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, "# explicitly installed synthetic helper\n");
  const addonSettings = JSON.stringify({ env: { FIXTURE_ADDON_KEY: "do-not-copy-either" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "python", args: [script] }] }] } });
  await writeFile(path.join(addon, "settings.json"), addonSettings);
  const terminal = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const synthetic = await startSynthetic(f, terminal);
  try {
    const record = await f.record(terminal.id);
    const localScript = path.join(record.homeDirectory, "hooks", "stop_early_end.py");
    const installed = JSON.parse(await readFile(path.join(record.homeDirectory, "settings.json"), "utf8"));
    const stopHooks = installed.hooks.Stop.flatMap((group) => group.hooks);
    assert.deepEqual(stopHooks.filter((hook) => hook.args?.includes(localScript)).map((hook) => hook.args),
      [["-X", "utf8", localScript]]);
    assert.ok(stopHooks.some((hook) => hook.args?.includes(record.id)));
    assert.equal(await readFile(localScript, "utf8"), "# explicitly installed synthetic helper\n");
    assert.equal(installed.env, undefined);
    assert.equal(synthetic.invocations[0].env.FIXTURE_PRIVATE_KEY, "private-fixture-key");
    assert.equal(await readFile(path.join(configDirectory, "settings.json"), "utf8"), userSettings);
    assert.equal(await readFile(path.join(addon, "settings.json"), "utf8"), addonSettings);
  } finally { await synthetic.finish(); }
});

test("a dedicated terminal root applies only to new windows and survives reopen with the same Codex session", async t => {
  const f = await fixture(t), parent = path.join(f.directory, "private"), second = path.join(f.directory, "second");
  await mkdir(parent); await mkdir(second);
  const original = (await createTerminal(f.root, { ...f.input, deferOpen: true }, f.deps)).terminal;
  const before = await f.record(original.id);
  assert.equal(before.homeDirectory, path.join(f.deps.installationRoot, "homes", "terminals", original.id));
  f.deps.baseEnv.CLI_LINK_TERMINAL_HOME_ROOT = parent;
  const input = { ...f.input, requestId: "dedicated-home" };
  const added = (await createTerminal(f.root, input, f.deps)).terminal;
  const sessionId = randomUUID(), first = await startSynthetic(f, added, { sessionId, writeSession: true });
  await first.finish();
  const stopped = await f.record(added.id);
  assert.equal(stopped.homeDirectory, path.join(parent, added.id));
  assert.equal(stopped.installationRoot, before.installationRoot);
  assert.equal(stopped.nativeSessionId, sessionId);
  f.deps.baseEnv.CLI_LINK_TERMINAL_HOME_ROOT = second;
  assert.equal((await createTerminal(f.root, input, f.deps)).duplicate, true);
  await openTerminal(f.root, { project: input.project, terminalId: added.id, requestId: "reuse-directory",
    expectedRevision: stopped.revision }, f.deps);
  const next = await startSynthetic(f, added);
  try {
    const resumed = await f.record(added.id);
    assert.equal(resumed.homeDirectory, stopped.homeDirectory);
    assert.equal(resumed.nativeSessionId, sessionId);
    assert.equal(next.invocations.length, 1);
    assert.deepEqual(await f.record(original.id), before);
    assert.deepEqual(await fs.readdir(second), []);
  } finally { await next.finish(); }
});

test("an existing window keeps its recorded root, home and session after the default changes", async (t) => {
  const f = await fixture(t);
  const recordedRoot = f.deps.installationRoot;
  const prepared = [];
  const originalPrepare = f.deps.prepareChannel;
  // The window is created through the environment rather than an explicit option, so removing
  // that override later changes only what a new window resolves.
  delete f.deps.installationRoot;
  f.deps.baseEnv = { ...f.deps.baseEnv, KELIVO_BRIDGE_CLI_HOME: recordedRoot };
  f.deps.prepareChannel = async (input) => { prepared.push(input); return originalPrepare(input); };
  const terminal = (await createTerminal(f.root, { ...f.input, agentType: "claude", channelId: "claude-a" }, f.deps)).terminal;
  const first = await startSynthetic(f, terminal, { writeSession: true });
  await first.finish();
  const before = await f.record(terminal.id);
  assert.equal(before.installationRoot, recordedRoot);
  assert.equal(path.relative(recordedRoot, before.homeDirectory), path.join("homes", "terminals", terminal.id));
  assert.ok(before.nativeSessionId);

  const userProfile = f.deps.baseEnv.USERPROFILE;
  f.deps.baseEnv = { USERPROFILE: userProfile };
  const newDefault = path.join(userProfile, ".agent-bridge", "cli");
  const newHomeRoot = path.join(f.directory, "claude-home-root");
  await mkdir(newHomeRoot);
  f.deps.baseEnv.CLI_LINK_TERMINAL_HOME_ROOT = newHomeRoot;
  assert.notEqual(newDefault, recordedRoot);
  // An add-on offered only under the recorded root proves which root a resumed window uses.
  const script = path.join(recordedRoot, "addons", "claude-stop-hook", "hooks", "stop_early_end.py");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, "# recorded-root synthetic helper\n");
  await writeFile(path.join(recordedRoot, "addons", "claude-stop-hook", "settings.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "python", args: [script] }] }] } }));

  const stopped = (await listTerminals(f.root, f.input.project, f.deps)).terminals.find((entry) => entry.id === terminal.id);
  const resumedOpen = await openTerminal(f.root, { project: f.input.project, terminalId: terminal.id,
    expectedRevision: stopped.revision, requestId: "resume-recorded-root" }, f.deps);
  assert.equal(resumedOpen.action, "launched");
  const second = await startSynthetic(f, terminal);
  try {
    const resumed = await f.record(terminal.id);
    assert.equal(resumed.installationRoot, recordedRoot);
    assert.equal(resumed.homeDirectory, before.homeDirectory);
    assert.equal(resumed.nativeSessionId, before.nativeSessionId);
    assert.equal(resumed.nativeSessionSource, before.nativeSessionSource);
    assert.ok(!resumed.history.some((entry) => entry.event === "new_session_requested"));
    assert.equal(prepared.at(-1).installationRoot, recordedRoot);
    assert.equal(prepared.at(-1).homeDirectory, before.homeDirectory);
    assert.equal(await readFile(path.join(resumed.homeDirectory, "hooks", "stop_early_end.py"), "utf8"), "# recorded-root synthetic helper\n");
    assert.equal(await lstat(newDefault).catch(() => null), null);
  } finally { await second.finish(); }

  // Only a newly created window follows the changed default.
  const fresh = (await createTerminal(f.root, { ...f.input, requestId: "create-after-default-change" }, f.deps)).terminal;
  const freshRecord = await f.record(fresh.id);
  assert.equal(freshRecord.installationRoot, newDefault);
  assert.equal(freshRecord.homeDirectory, path.join(newHomeRoot, fresh.id));
  assert.equal((await f.record(terminal.id)).installationRoot, recordedRoot);
  assert.doesNotMatch(JSON.stringify(freshRecord), /AI_Tools/);
});

test("an existing shared history with a deleted session never resurrects the backup copy", async (t) => {
  const f = await fixture(t);
  const legacy = await legacyClaude(f, { backupOnly: true });
  const shared = path.join(f.deps.baseEnv.USERPROFILE, ".claude", "projects");
  await mkdir(shared, { recursive: true });
  await symlink(shared, legacy.projects, process.platform === "win32" ? "junction" : "dir");
  const reopened = await openTerminal(f.root, { project: f.input.project, terminalId: legacy.record.id,
    expectedRevision: legacy.record.revision, requestId: "do-not-revive-deleted-session" }, f.deps);
  assert.equal(reopened.action, "attention_required");
  assert.equal(reopened.terminal.attentionReason, "native_session_missing");
  assert.equal(reopened.terminal.nativeSessionId, legacy.sessionId);
  assert.equal(f.launches.length, 1);
  assert.equal((await lstat(legacy.backup)).isDirectory(), true);
});

test("runOwnedTerminal forwards an explicit effort preference to prepareChannel and omits it when unset", async (t) => {
  const f = await fixture(t), seen = [];
  const prepare = f.deps.prepareChannel;
  f.deps.prepareChannel = async options => {
    seen.push({ effort: options.effort, hasEffort: Object.hasOwn(options, "effort") });
    return prepare(options);
  };
  const explicit = (await createTerminal(f.root, { ...f.input, requestId: "effort-explicit", effort: "xhigh" }, f.deps)).terminal;
  const run1 = await startSynthetic(f, explicit);
  await run1.finish();
  const unset = (await createTerminal(f.root, { ...f.input, requestId: "effort-unset" }, f.deps)).terminal;
  const run2 = await startSynthetic(f, unset);
  await run2.finish();
  assert.deepEqual(seen, [
    { effort: "xhigh", hasEffort: true },
    { effort: undefined, hasEffort: false },
  ]);
});

test("local auto-handoff is opt-in, bounded, revision-bound and cannot take over another owner", async t => {
  const f = await fixture(t), input = { ...f.input, deferOpen: true, recover: false, autoReceive: false };
  const { terminal } = await createTerminal(f.root, input, f.deps);
  assert.deepEqual(terminal.handoffSettings, { enabled: false });
  assert.equal(terminal.handoffOwner, "cli-link");
  const configure = { project: input.project, terminalId: terminal.id, expectedRevision: terminal.revision, requestId: "change",
    handoffSettings: { enabled: true, maxTurns: 111 } };
  for (const handoffSettings of [null, [], {}, { enabled: 1 }, { enabled: true, onLimitError: "yes" },
    { enabled: true, private: "x" }, ...[9, 501, 10.5, "111"].map(maxTurns => ({ enabled: true, maxTurns }))]) {
    await assert.rejects(createTerminal(f.root, { ...input, handoffSettings }, f.deps), { code: "invalid_request" });
    await assert.rejects(configureTerminal(f.root, { ...configure, handoffSettings }, f.deps), { code: "invalid_request" });
  }
  await assert.rejects(createTerminal(f.root, { ...input, agentType: "claude", handoffSettings: configure.handoffSettings }, f.deps),
    { code: "invalid_request" });
  const saved = await configureTerminal(f.root, configure, f.deps);
  assert.deepEqual(saved.terminal.handoffSettings, { enabled: true, maxTurns: 111, onLimitError: true });
  assert.equal((await configureTerminal(f.root, configure, f.deps)).duplicate, true);
  await assert.rejects(configureTerminal(f.root, { ...configure, handoffSettings: { enabled: false } }, f.deps), { code: "request_conflict" });
  await assert.rejects(configureTerminal(f.root, { ...configure, requestId: "stale" }, f.deps), { code: "revision_conflict" });
  const opened = await openTerminal(f.root, { ...configure, expectedRevision: saved.terminal.revision, requestId: "launch" }, f.deps);
  assert.equal(f.launches[0].nativeControlEnabled, true);
  const row = await f.record(terminal.id);
  row.handoffOwner = "codex-relay";
  await writeFile(path.join(f.root, ".runtime", "terminals", input.project, terminal.id + ".json"), JSON.stringify(row));
  await assert.rejects(configureTerminal(f.root, { ...configure, expectedRevision: opened.terminal.revision, requestId: "external" }, f.deps),
    { code: "invalid_request" });
});
