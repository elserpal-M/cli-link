import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectTerminalAutoHandoff, startCodexInboxMonitor } from "../src/terminals.mjs";
import { quietHandoffActivity } from "../src/codex-handoff-parity.mjs";
import { inspectCodexHandoffTurn } from "../src/codex-live-control.mjs";
import { activityFileName } from "../src/terminal-activity.mjs";
import { createHandoffReceipts } from "../src/codex-handoff-receipts.mjs";
import { terminalHandoffJournalRoot } from "../src/codex-handoff-recovery.mjs";
import { claimTask, createTask, getTask, readMessages, registerAgent } from "../src/workflow.mjs";

async function fixture(t, { stop, hook, enabled = true, onLimitError = true, outcome, claim = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "daemon-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "daemon", id = randomUUID(), runId = randomUUID(), sessionId = randomUUID(), target = randomUUID();
  const agentId = "terminal-codex-" + id, homeDirectory = path.join(root, "homes", "terminals", id);
  const file = path.join(root, ".runtime", "terminals", project, id + ".json");
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(path.join(homeDirectory, "sessions"), { recursive: true });
  const time = Date.now(), at = new Date(time).toISOString(), launch = new Date(time - 10000).toISOString();
  const source = { schemaVersion: 1, project, id, agentId, runId, nativeSessionId: sessionId, cwd: root, homeDirectory,
    agentType: "codex", status: "running", revision: 4, title: "Test", runnerPid: 301, cliPid: 302, lastHeartbeatAt: at,
    installationRoot: root, selectedChannelId: "test", channelMode: "fixed", createdByAgentId: "creator", launchRequestedAt: launch,
    model: "test-model", effort: "high", sandbox: "read-only", approvalPolicy: "on-request", autoCompactTokens: 200000,
    nativeControlEnabled: true, nativeTabIdentity: { schemaVersion: 1, runId }, autoReceive: false, recover: false,
    nativeControl: { id: randomUUID(), runId, pid: 302, tuiPid: 303, state: "ready", launchSeal: "a".repeat(64) },
    history: [{ event: "runner_started", runId, runnerPid: 301, at: launch }, { event: "cli_started", runId, cliPid: 302, at: launch }],
    requests: [], handoffSettings: { enabled, maxTurns: stop ? null : 10, onLimitError } };
  const read = async () => JSON.parse(await readFile(file, "utf8"));
  const save = row => writeFile(file, JSON.stringify(row));
  await save(source);
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  let task;
  if (claim) {
    await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "external" });
    const fresh = await createTask(root, { project, kind: "implementation", title: "Test", goal: "Fixture", targetAgentId: agentId, replyToAgentId: "controller" });
    task = await claimTask(root, { project, taskId: fresh.id, expectedRevision: fresh.revision, agentId },
      { terminalRun: { agentId, agentType: "codex", terminalId: id, runId, runnerPid: 301, workerPid: 302 } });
  }
  const log = path.join(homeDirectory, "sessions", "rollout-test.jsonl"), turnId = randomUUID();
  const rows = [{ type: "session_meta", payload: { id: sessionId, source: "cli", cwd: root } }];
  const event = (turn_id, type, extra) => ({ timestamp: at, type: "event_msg", payload: { type, turn_id, ...extra } });
  for (let i = 1; i <= 10; i++) {
    const turn = i === 10 ? turnId : randomUUID();
    rows.push(event(turn, "task_started"));
    if (stop && i === 10) rows.push(event(turn, stop === "interrupted" ? "turn_aborted" : "task_complete",
      { error: { code: "unsupported_compaction", message: "Unsupported compaction. PRIVATE" } }));
    else rows.push(event(turn, "task_complete"));
  }
  await writeFile(log, rows.map(JSON.stringify).join("\n") + "\n");
  const updatedAt = hook ? new Date(time - 2592).toISOString() : at;
  await writeFile(path.join(homeDirectory, activityFileName(source)), JSON.stringify({ schemaVersion: 1, terminalId: id,
    runId, sessionId, source: "codex_hook", event: hook ?? "Stop", phase: hook ? "working" : "idle", updatedAt,
    ...(hook && { nativeEventId: turnId }),
    ...(hook === "PreCompact" && { compaction: { state: "started", trigger: "auto", updatedAt } }) }));
  const effects = [];
  let nativeReads = 0;
  let submission, launched, alive = true;
  const deps = { platform: "win32", powershellExecutable: "fixture.exe", now: () => time, handoffWaitMs: 500,
    intervalMs: 60000, isAlive: pid => (alive ? [301, 302, 303] : [601, 602, 603]).includes(pid), readProcessStartTimes: async () => [],
    withLiveControl: (record, work) => work(async (method, params) => {
      nativeReads++;
      const next = record.runId !== runId;
      if (next && method === "thread/loaded/list") return { data: [target], nextCursor: null };
      const thread = { id: next ? target : sessionId, source: "cli", status: { type: "idle" }, createdAt: Math.floor(time / 1000), cwd: root, canAcceptDirectInput: true };
      if (method === "thread/read") return { thread };
      if (method === "thread/resume") return { thread, model: source.model, cwd: root, reasoningEffort: source.effort,
        sandbox: { type: "readOnly", networkAccess: outcome === "mismatch" }, approvalPolicy: source.approvalPolicy, approvalsReviewer: "user" };
      if (method === "config/read") return { config: { model: source.model, sandbox_mode: source.sandbox,
        model_reasoning_effort: source.effort, approval_policy: source.approvalPolicy } };
      if (method === "configRequirements/read") return { requirements: null };
      if (method === "thread/queue/list") return { data: next && submission && outcome === "queued" ? [submission] : [], nextCursor: null };
      if (method === "thread/turns/list") {
        if (!next) return { data: [{ id: turnId, itemsView: "notLoaded", items: [], status: stop ?? "completed",
          completedAt: hook ? null : Math.floor(time / 1000), startedAt: Math.floor(time / 1000) - 1 }] };
        return { nextCursor: null, data: submission && outcome !== "queued" ? [{ id: randomUUID(), status: "inProgress", itemsView: "summary",
          items: [{ type: "userMessage", id: randomUUID(), clientId: submission.clientUserMessageId, content: submission.input }] }] : [] };
      }
      if (next && method === "thread/queue/add") {
        effects.push("submit");
        submission = { id: randomUUID(), input: params.input, clientUserMessageId: params.clientUserMessageId };
        if (outcome === "unknown") throw new Error("PRIVATE unknown acknowledgement");
        return { queuedSubmission: submission };
      }
      throw new Error("unexpected native request");
    }),
    async quitNativeCodex(command, hooks) {
      assert.equal(command.args[command.args.indexOf("-CliProcessId") + 1], "303");
      if (!await hooks.beforeQuit()) return { delivery: "not_sent" };
      effects.push("close");
      await hooks.afterInput();
      alive = false;
      const row = await read();
      row.revision++;
      row.status = "exited";
      row.nativeControl.state = "closed";
      row.history.push({ event: "cli_exited", runId, exitCode: 0, signal: null, at, nativeSessionId: sessionId });
      await save(row);
      await hooks.afterCliExit();
      return { delivery: "sent" };
    },
    async launch(row) {
      effects.push("launch");
      launched = structuredClone(row);
      if (outcome === "failed") return { accepted: false };
      const next = await read();
      Object.assign(next, { runnerPid: 601, cliPid: 602, status: "running", nativeSessionId: outcome === "queued" ? null : target, lastHeartbeatAt: at,
        nativeControl: { id: randomUUID(), runId: row.runId, pid: 602, tuiPid: 603, state: "ready", launchSeal: source.nativeControl.launchSeal } });
      await save(next);
      return { accepted: true };
    },
  };
  async function tick() {
    const monitor = startCodexInboxMonitor(root, deps);
    try { await monitor.tick(); } finally { await monitor.close(); }
  }
  return { root, source, task, read, save, effects, tick, deps, get nativeReads() { return nativeReads; }, get launched() { return launched; }, get submission() { return submission; },
    inspect: () => inspectTerminalAutoHandoff(root, { project, terminalId: id }, deps),
    notices: async () => (await readMessages(root, { project, includeAcked: true })).filter(m => m.fromAgentId === agentId),
    receipt: () => createHandoffReceipts(terminalHandoffJournalRoot(root, id)).readReceipt("auto-handoff-" + sessionId) };
}

test("only strictly older hooks and compaction from the stopped turn can settle", () => {
  const stop = { id: randomUUID(), completedAt: Date.parse("2027-01-02T04:00:59.363Z") };
  const updatedAt = "2027-01-02T04:00:56.771Z";
  const hook = { phase: "working", event: "PreCompact", nativeEventId: stop.id, updatedAt,
    compaction: { state: "started", trigger: "auto", updatedAt } };
  assert.equal(quietHandoffActivity(hook, stop), true);
  assert.equal(quietHandoffActivity({ ...hook, event: "PostToolUse", compaction: null }, stop), true);
  assert.equal(quietHandoffActivity(hook, null), false);
  for (const fields of [{ nativeEventId: randomUUID() }, { event: "Interrupt" }, { event: "Approval" },
    { approval: { state: "pending" } }, { updatedAt: new Date(stop.completedAt).toISOString() },
    { updatedAt: new Date(stop.completedAt + 1).toISOString() }, ...[0, 1].map(delta => ({
      compaction: { ...hook.compaction, updatedAt: new Date(stop.completedAt + delta).toISOString() } }))])
    assert.equal(quietHandoffActivity({ ...hook, ...fields }, stop), false);
});

test("a missing native completion time needs the same failed or interrupted limit turn and a compatible start", async t => {
  const f = await fixture(t, { stop: "failed" });
  const { limitStop } = (await f.inspect()).evidence;
  const inspect = (patch, stop = limitStop) => inspectCodexHandoffTurn(f.source, { limitStop: stop,
    withLiveControl: (row, work) => f.deps.withLiveControl(row, request => work(async (method, params) => {
      const reply = await request(method, params);
      if (method === "thread/turns/list") Object.assign(reply.data[0], { completedAt: null }, patch);
      return reply;
    })) });
  for (const status of ["failed", "interrupted"]) {
    const proof = await inspect({ status, startedAt: null }, { ...limitStop, status });
    assert.equal(proof.turn.completedAt, limitStop.completedAt);
    assert.equal(proof.turn.status, status);
  }
  for (const patch of [{ id: randomUUID() }, { status: "interrupted" }, { status: "completed" },
    { startedAt: limitStop.completedAt / 1000 + 1 }, { completedAt: "invalid" }])
    await assert.rejects(inspect(patch), { code: "native_control_changed" });
  await assert.rejects(inspect({ status: "completed" }, null), { code: "native_control_changed" });
  await assert.rejects(inspect({}, null), { code: "native_control_changed" });
});

for (const scenario of [{ claim: true }, { stop: "failed", outcome: "queued" }, { stop: "interrupted", outcome: "unknown" },
  { stop: "failed", hook: "PreCompact" }, { stop: "interrupted", hook: "PostToolUse" },
  { stop: "failed", outcome: "failed" }]) test(`managed monitor ${scenario.hook ?? scenario.stop ?? "threshold"}: ${scenario.outcome ?? "confirmed"}`, async t => {
  const f = await fixture(t, scenario);
  const candidate = await f.inspect();
  assert.equal(candidate.reason, scenario.stop ? "limit_error" : "turn_threshold");
  await f.tick();
  await f.tick();
  const receipt = await f.receipt(), row = await f.read();
  assert.deepEqual(f.effects, scenario.outcome === "failed" ? ["close", "launch"] : ["close", "launch", "submit"],
    JSON.stringify([row.handoffAttempt?.outcome, receipt?.stage, receipt?.reason]));
  assert.equal(f.launched.nativeSessionId, null);
  assert.notEqual(f.launched.runId, f.source.runId);
  for (const key of ["cwd", "selectedChannelId", "model", "effort", "sandbox", "approvalPolicy", "autoCompactTokens",
    "autoReceive", "handoffSettings", "createdByAgentId"]) assert.deepEqual(f.launched[key], f.source[key]);
  assert.equal(receipt.status, ["failed", "unknown"].includes(scenario.outcome) ? scenario.outcome : "confirmed");
  const messages = await f.notices();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].toAgentId, scenario.claim ? "controller" : "creator");
  assert.doesNotMatch(messages[0].body, /PRIVATE/);
  assert.match(messages[0].body, new RegExp(scenario.outcome === "unknown" ? "uncertain" : scenario.outcome ?? "confirmed"));
  if (scenario.claim) {
    assert.ok(f.submission.input[0].text.includes(f.task.id));
    const next = await getTask(f.root, f.source.project, f.task.id);
    assert.equal(next.run.runId, f.launched.runId);
    assert.equal(next.attempts, f.task.attempts);
  }
});

test("disabled, external and limit-disabled windows never switch on a W15 alert", async t => {
  for (const options of [{ enabled: false }, { onLimitError: false }, { external: true }]) {
    const f = await fixture(t, { ...options, stop: "failed" });
    if (options.external) await f.save({ ...f.source, handoffOwner: "codex-relay" });
    await f.tick();
    assert.deepEqual(f.effects, []);
    assert.equal((await f.read()).handoffAttempt, undefined);
    assert.equal(f.nativeReads, 0);
    assert.equal((await f.notices()).length, 1);
  }
});

test("managed parity veto is durable without stopping; a lost notice receipt does not cause a duplicate", async t => {
  const f = await fixture(t, { outcome: "mismatch" });
  await f.tick();
  const row = await f.read();
  assert.equal(row.handoffAttempt.outcome, "blocked");
  const before = f.nativeReads;
  row.handoffAttempt.notified = false;
  await f.save(row);
  await f.tick();
  assert.equal(f.nativeReads, before);
  assert.deepEqual(f.effects, []);
  const notices = await f.notices();
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /blocked.*Review required/);
});

test("a stopped turn still requires an empty queue, the exact native failure and no manual hold", async t => {
  const f = await fixture(t, { stop: "failed" });
  const live = f.deps.withLiveControl;
  for (const change of ["queue", "turn", "status", "time"]) {
    f.deps.withLiveControl = (row, work) => live(row, request => work(async (method, params) => {
      const reply = await request(method, params);
      if (method === "thread/queue/list" && change === "queue") reply.data = [{ id: randomUUID() }];
      if (method === "thread/turns/list") {
        if (change === "turn") reply.data[0].id = randomUUID();
        if (change === "status") reply.data[0].status = "completed";
        if (change === "time") reply.data[0].completedAt -= 10;
      }
      return reply;
    }));
    assert.equal((await f.inspect()).eligible, false);
  }
  f.deps.withLiveControl = live;
  await f.save({ ...f.source, manualStop: { hold: true, runId: f.source.runId, sessionId: f.source.nativeSessionId } });
  await f.tick();
  assert.deepEqual(f.effects, []);
});

test("two monitors cannot launch twice or send through a changed source at the quit boundary", async t => {
  const f = await fixture(t, { stop: "failed" });
  const quit = f.deps.quitNativeCodex;
  let attempts = 0;
  f.deps.quitNativeCodex = async (...args) => {
    attempts++;
    const row = await f.read();
    row.handoffSettings.onLimitError = false;
    await f.save(row);
    return quit(...args);
  };
  await Promise.all([f.tick(), f.tick()]);
  await f.tick();
  assert.equal(attempts, 1);
  assert.deepEqual(f.effects, []);
  assert.equal((await f.receipt()).status, "failed");
  assert.equal((await f.notices()).length, 1);
});

test("an abandoned host is review-only after restart", async t => {
  const f = await fixture(t);
  await f.save({ ...f.source, handoffAttempt: { runId: f.source.runId, sessionId: f.source.nativeSessionId,
    state: "reserved", deadline: 1 } });
  await f.tick();
  await f.tick();
  assert.equal(f.nativeReads, 0);
  assert.deepEqual(f.effects, []);
  const notices = await f.notices();
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /uncertain.*Review required/);
});
