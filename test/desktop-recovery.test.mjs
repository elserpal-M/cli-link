import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm, unlink } from "node:fs/promises";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerAgent, createTask, claimTask, updateTask } from "../src/workflow.mjs";
import { configureDesktopWake, configureDesktopRecovery, deliverDesktopRecovery, deliverDesktopResults, listDesktopWake, reviewDesktopHandoff, startDesktopWakeMonitor } from "../src/desktop-wake.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { connectCodexApp, latestTurnEvidence } from "../src/codex-app-client.mjs";
import { inspectDesktopTurnReply } from "../src/desktop-context.mjs";
import { desktopGoalControlAvailable } from "../src/desktop-goal.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { readGuardIncidents } from "../src/guard-incidents.mjs";
import { listRecoverySessions } from "../src/recovery-guard.mjs";
import { normalizeRecoveryRules } from "../src/recovery-rules.mjs";

test("Desktop rule edits cancel an unsent retry without resetting a prior receipt or sending Goal actions", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true })), all = normalizeRecoveryRules();
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false, errorRules: all } });
  await f.configure(true);
  f.thread.latestTurn.category = "rate_limit";
  await f.pump(); const before = JSON.parse(await readFile(f.file, "utf8")).recovery;
  f.advance(2); f.nextFailure("new-failure"); f.thread.latestTurn.category = "rate_limit";
  assert.equal((await f.pump()).recovery.state, "waiting_for_retry");
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: true, errorRules: { builtin: [], custom: [] } } });
  assert.equal((await f.pump()).recovery.code, "recovery_rule_disabled");
  const after = JSON.parse(await readFile(f.file, "utf8")).recovery;
  assert.equal(after.nextAttemptAt, null); assert.deepEqual(after.lastAttempt, before.lastAttempt);
  assert.equal(after.startedAt, before.startedAt); assert.equal(f.sends.length, 1); assert.deepEqual(f.goalCalls, []);
});

test("Desktop applies rules edited during final native confirmation and retains unknown delivery", async t => {
  const f = await fixture(t), all = normalizeRecoveryRules();
  await f.configure(true, { settingsSource: "default" });
  f.thread.latestTurn.category = "rate_limit";
  let reads = 0;
  f.onRead = async () => { if (++reads === 2) await configureRecoveryPolicy(f.root, { expectedRevision: 0,
    defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: { builtin: [], custom: [] } } }); };
  assert.equal((await f.pump()).recovery.code, "recovery_rule_disabled"); assert.equal(f.sends.length, 0);
  f.onRead = null;
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: all } });
  f.failSend = true; await f.pump(); assert.equal(f.sends.length, 1);
  const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
  await configureRecoveryPolicy(f.root, { expectedRevision: 2, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: { builtin: [], custom: [] } } });
  await f.pump(); assert.equal(f.sends.length, 1);
  assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, receipt);
});

test("Desktop channel-only provider errors send once and preserve holds, edits and uncertain receipts", async t => {
  const phrases = ["stream disconnected before completion: Upstream service temporarily unavailable",
    "unexpected status 503 Service Unavailable: Service temporarily unavailable"];
  for (const message of phrases) for (const mode of ["send", "disabled-before-send", "removed-before-send", "uncertain", "manual-stop", "old-hold"])
    await t.test(`${phrases.indexOf(message)}/${mode}`, async t => {
      const f = withGoal(await fixture(t, { defaultGoal: true }), null), channel = { agentType: "codex", id: "test-provider" };
      const rule = { id: "provider", enabled: true, channelKeys: ["codex:test-provider"], intervalSeconds: 1,
        maxMinutes: 0, disableGoal: false, errorRules: normalizeRecoveryRules(undefined, phrases) };
      const deps = { listChannels: async () => [channel] };
      await configureRecoveryPolicy(f.root, { expectedRevision: 0, rules: [rule] }, deps);
      f.deps.recoveryChannel = async () => channel;
      await f.configure(true, { settingsSource: "default" });
      if (mode === "old-hold") {
        const record = JSON.parse(await readFile(f.file, "utf8"));
        record.recovery.heldTurnId = "provider-failure"; record.recovery.heldCode = "desktop_target_unavailable";
        await writeFile(f.file, JSON.stringify(record));
      }
      f.thread.state = mode === "manual-stop" ? "idle" : "systemError";
      let reads = 0;
      f.onRead = async options => {
        f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "provider-failure",
          status: mode === "manual-stop" ? "interrupted" : "failed", error: { message } }] }, options?.errorRules);
        if (++reads === 2 && ["disabled-before-send", "removed-before-send"].includes(mode))
          await configureRecoveryPolicy(f.root, { expectedRevision: 1, rules: [{ ...rule, errorRules: {
            builtin: rule.errorRules.builtin, custom: mode === "removed-before-send" ? [] : rule.errorRules.custom.map(row => ({ ...row, enabled: false })) } }] }, deps);
      };
      f.failSend = mode === "uncertain";
      const observed = await f.pump();
      const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
      assert.equal(f.sends.length, ["send", "uncertain"].includes(mode) ? 1 : 0, observed.recovery.code);
      if (["disabled-before-send", "removed-before-send"].includes(mode)) assert.equal(observed.recovery.code, "recovery_rule_disabled");
      if (mode === "manual-stop") assert.equal(observed.recovery.code, "desktop_interrupted");
      if (mode === "old-hold") assert.equal(observed.recovery.code, "desktop_target_unavailable");
      if (mode === "send") assert.equal(receipt.state, "sent");
      if (mode === "uncertain") assert.equal(receipt.state, "uncertain");
      await f.pump();
      assert.equal(f.sends.length, ["send", "uncertain"].includes(mode) ? 1 : 0, "the same failed turn is never sent twice");
      assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, receipt);
    });
});

test("Desktop records a covered refusal once without interrupting new work or guessing its old route", async t => {
  const f = await fixture(t); await f.configure(true);
  f.thread.state = "active";
  f.thread.latestTurn = { id: "new-work", status: "inProgress" };
  f.thread.policyEvents = [latestTurnEvidence({ turns: [{ id: "old-refusal", status: "failed",
    error: { message: JSON.stringify({ incomplete_details: { reason: "content_filter" }, private: "PRIVATE" }) } }] })];
  await f.pump(); f.advance(2); await f.pump();
  const records = await readGuardIncidents(f.root);
  assert.equal(records.records.length, 1); assert.equal(records.records[0].channel, null);
  assert.equal(records.records[0].turnId, "old-refusal"); assert.equal(f.sends.length, 0);
  assert.equal(records.records[0].reason, "content_filter"); assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
  assert.equal((await f.state()).recovery.state, "running");
});

test("a policy refusal and a later successful chat do not conceal a still-blocked Goal or replay the turn", async t => {
  const f = withGoal(await replyFixture(t), "blocked"), home = path.join(f.root, "desktop-home");
  const { threadId } = f.context;
  f.deps.platform = "other";
  await f.configure(true, { resumeGoal: true });
  const index = new DatabaseSync(path.join(home, "state_5.sqlite"));
  index.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, source, title, cwd, archived)");
  index.prepare("INSERT INTO threads VALUES (?, 'desktop', 'Example', NULL, 0)").run(threadId);
  index.close();
  const list = async () => (await listRecoverySessions(f.root, { project: f.project, client: "codex-desktop" }, {
    ...f.deps, catalog: async () => ({ sessions: [], sources: [], truncated: false }),
  })).sessions[0];
  const completedAt = f.time / 1000;
  const message = "Invalid prompt: your prompt was flagged as potentially violating our usage policy. PRIVATE";
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "refused", status: "failed", completedAt, error: { message } }] }, ["Invalid prompt"]);
  for (const state of ["systemError", "idle"]) {
    f.thread.state = state;
    const { recovery } = await f.pump();
    assert.equal(recovery.code, "desktop_policy_rejection");
    assert.equal(recovery.state, "waiting_for_user");
    assert.equal(recovery.enabled, true);
    assert.equal(recovery.attempts, 0);
  }
  const incidents = await readGuardIncidents(f.root);
  assert.deepEqual(incidents.records.map(r => r.code), ["policy_violation"]);
  const file = path.join(home, "goals_1.sqlite");
  assert.equal((await list()).goalStatus, undefined);
  assert.ok(!(await fs.readdir(home)).includes("goals_1.sqlite"));
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY, status TEXT, updated_at_ms INTEGER, objective TEXT)");
    const put = db.prepare("INSERT OR REPLACE INTO thread_goals VALUES (?, ?, ?, 'PRIVATE_GOAL')");
    put.run(randomUUID(), "blocked", f.time);
    assert.equal((await list()).goalStatus, undefined);
    put.run(threadId, "blocked", f.time + 705);
    const current = await list();
    assert.equal(current.reason, "desktop_policy_rejection");
    assert.equal(current.goalStatus, "blocked");
    assert.equal(current.goalReason, "policy_rejection");
    for (const [state, status] of [["active","inProgress"],["idle","completed"]]) {
      f.advance(20); f.thread.state = state;
      f.thread.latestTurn = { id: "user-continued", status, finalReplyRecorded: true };
      await f.pump();
      const before = await readFile(f.file);
      const row = await list();
      assert.equal(row.state, status === "inProgress" ? "running" : "watching");
      assert.equal(row.reason, null);
      assert.equal(row.goalStatus, "blocked"); assert.equal(row.goalReason, "policy_rejection");
      assert.doesNotMatch(JSON.stringify([row, incidents]), /PRIVATE|Invalid prompt|policyAtMs|goalControl/);
      assert.deepEqual(await readFile(f.file), before);
    }
    for (const status of ["active", "paused", "complete", "budgetLimited", "usageLimited", "unknown"]) {
      put.run(threadId, status, f.time);
      const row = await list();
      assert.equal(row.goalStatus, undefined); assert.equal(row.goalReason, undefined);
    }
    put.run(threadId, "blocked", f.time);
    const later = await list();
    assert.equal(later.goalStatus, "blocked"); assert.equal(later.goalReason, undefined);
    db.exec("DROP TABLE thread_goals");
    assert.equal((await list()).goalStatus, undefined);
  } finally { db.close(); }
  assert.deepEqual(f.goalCalls, []); assert.deepEqual(f.sends, []);
  assert.doesNotMatch(await readFile(f.file, "utf8"), /Invalid prompt|PRIVATE_GOAL/);
});

test("Desktop keeps a policy hold when incident history is unwritable", async t => {
  const f = await fixture(t); await f.configure(true);
  await writeFile(path.join(f.root, ".runtime", "guard-incidents"), "synthetic unavailable history");
  f.thread.latestTurn = { id: "refusal", status: "failed", policyCode: "cyber_policy", failureKind: "policy_rejection" };
  await f.pump(); assert.equal(f.sends.length, 0);
  assert.equal((await f.state()).recovery.state, "waiting_for_user");
});

test("Desktop default and channel edits preserve failure timing, receipts and Goal opt-out across unknown routes", async t => {
  const f = await fixture(t, { defaultGoal: true });
  let channel = { agentType: "codex", id: "limited", name: "Limited" };
  f.deps.recoveryChannel = async () => channel;
  const rule = { id: "slow", enabled: true, channelKeys: ["codex:limited"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true };
  const deps = { listChannels: async () => [channel] };
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, rules: [rule] }, deps);
  await f.configure(true); await f.pump(); assert.equal(f.sends.length, 1);
  const before = JSON.parse(await readFile(f.file, "utf8")).recovery;
  f.advance(2); f.nextFailure("second"); channel = null;
  assert.equal((await f.pump()).recovery.state, "waiting_for_retry");
  let after = JSON.parse(await readFile(f.file, "utf8")).recovery;
  for (const key of ["startedAt","lastAttempt","attempts"]) assert.deepEqual(after[key],before[key]);
  channel = { agentType:"codex", id:"other", name:"Other" };
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds:1,maxMinutes:0,resumeGoal:false } }, deps);
  assert.equal((await f.pump()).recovery.state,"waiting_for_retry", "switching away cannot erase the pending cooldown");
  f.advance(178); await f.pump(); assert.equal(f.sends.length,2);
  await configureRecoveryPolicy(f.root,{expectedRevision:2,defaults:{intervalSeconds:1,maxMinutes:1,resumeGoal:false}},deps);
  f.advance(1); f.nextFailure("deadline");
  assert.equal((await f.pump()).recovery.code,"desktop_rate_limit_limit");
  assert.equal(f.sends.length,2); assert.equal((await f.state()).recovery.startedAt,before.startedAt);
});

test("an expired custom episode holds the failed turn without disabling the saved guard", async t => {
  const f = await fixture(t);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false } });
  await f.configure(true, { intervalSeconds: 180, maxMinutes: 30 }); await f.pump();
  f.advance(1800); f.nextFailure("after-old-deadline");
  assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
  assert.equal((await f.state()).recovery.enabled, true);
  await configureDesktopRecovery(f.root, { ...f.input, expectedRevision: (await f.state()).revision, settingsSource: "default" }, f.deps);
  await f.pump(); assert.equal(f.sends.length, 1, "restoring defaults does not enable a stopped guard");
  await f.configure(false); await f.configure(true); assert.equal(f.sends.length, 1, "explicit rearm waits for the regular guard");
  await f.pump(); assert.equal(f.sends.length, 2);
  f.nextFailure("new-429"); await f.pump(); assert.equal(f.sends.length, 2);
  f.advance(1); await f.pump(); assert.equal(f.sends.length, 3, "the old 180-second interval and expired deadline no longer apply");
});

test("enabling shared Goal recovery during native reads waits for a checked Goal before sending", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true }));
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false } });
  await f.configure(true);
  let reads = 0;
  f.onRead = async () => {
    if (++reads === 2) await configureRecoveryPolicy(f.root,
      { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true } });
  };
  assert.equal((await f.pump()).recovery.state, "watching");
  assert.deepEqual(f.sends, []); assert.deepEqual(f.goalCalls, []);
  assert.equal((await f.state()).recovery.attempts, 0);
  await f.pump();
  assert.deepEqual(f.sends, ["继续"]);
  assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
});

test("editing a disabled Desktop window and restoring defaults never rearms or resets its receipt", async t => {
  const f = await fixture(t); await f.configure(true); await f.pump(); await f.configure(false);
  const before = JSON.parse(await readFile(f.file,"utf8")).recovery;
  await configureDesktopRecovery(f.root,{...f.input,expectedRevision:(await f.state()).revision,intervalSeconds:300,maxMinutes:30},f.deps);
  let after=JSON.parse(await readFile(f.file,"utf8")).recovery;
  assert.equal(after.enabled,false); assert.equal(after.intervalSeconds,300);
  for(const key of ["startedAt","lastAttempt","attempts"]) assert.deepEqual(after[key],before[key]);
  await configureDesktopRecovery(f.root,{...f.input,expectedRevision:(await f.state()).revision,settingsSource:"default"},f.deps);
  assert.equal((await f.state()).recovery.enabled,false); assert.equal((await f.state()).recovery.settingsSource,"default");
});

// Captured by executing the exact 1891fb2 module with synthetic App Tools.
const legacyRecoverySnapshots = JSON.parse(await readFile(new URL("./fixtures/desktop-recovery-legacy-1891fb2.json", import.meta.url), "utf8"));

test("Desktop identifies the exact session-binding 409 without promoting generic conflicts, quota or auth failures", () => {
  const message = "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id [trace_id=PRIVATE code=30013]";
  const evidence = (message, status = "failed") => latestTurnEvidence({ turns: [{ id: "failure", status, error: { message } }] });
  assert.equal(evidence(`unexpected status 409 Conflict: ${message}`).failureKind, "session_binding_invalidated");
  assert.equal(evidence(JSON.stringify({ error: { code: 30013, message } })).failureKind, "session_binding_invalidated");
  assert.equal(evidence(`HTTP 409: ${message} insufficient_quota`).failureKind, "quota_exhausted");
  assert.equal(evidence(`HTTP 409: ${message} authentication failed`).failureKind, "other");
  for (const status of [400, 401, 402, 403, 429, 503])
    assert.notEqual(evidence(`HTTP ${status}: ${message}`).failureKind, "session_binding_invalidated");
  assert.equal(evidence("HTTP 409: conflict code=30013").failureKind, "other");
  assert.equal(evidence(message, "completed").failureKind, null);
  assert.equal(evidence(message, "interrupted").failureKind, null);
});

test("Desktop recognizes the exact encrypted function output failure without retrying unrelated or refused turns", () => {
  const message = "stream disconnected before completion: Encrypted function output content could not be decrypted or decoded.";
  const evidence = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "failure", status, error: { message: text } }] });
  assert.equal(evidence(message).failureKind, "invalid_encrypted_content");
  assert.equal(evidence(message.toUpperCase()).failureKind, "invalid_encrypted_content");
  for (const status of [401, 402, 403, 429, 500])
    assert.notEqual(evidence(`HTTP ${status}: ${message}`).failureKind, "invalid_encrypted_content");
  for (const status of ["completed", "interrupted"])
    assert.equal(evidence(message, status).failureKind, null);
  for (const text of ["function output could not be decoded", "Encrypted file content could not be decrypted or decoded"])
    assert.equal(evidence(text).failureKind, "other");
});

async function fixture(t, { defaultGoal = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "recovery", agentId = "desktop", context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "PRIVATE_PIPE" };
  const f = { root, project, agentId, context, time: Date.parse("2026-09-25T00:00:00Z"), sends: [], reads: 0, readOptions: [],
    thread: { id: context.threadId, state: "idle", title: "Synthetic target", archived: false, latestTurn: { id: "failed-0", status: "failed", failureKind: "rate_limit" } } };
  f.connectApp = async () => ({ readThread: async options => { f.reads++; f.readOptions.push({ ...options }); await f.onRead?.(options); return structuredClone(f.thread); },
    send: async prompt => { f.sends.push(prompt); if (f.failSend) throw new Error("PRIVATE_ERROR"); }, close: async () => {} });
  f.deps = { connectApp: f.connectApp, now: () => f.time, pollMs: 0, env: {} };
  f.input = { project, agentId };
  f.file = path.join(root, ".runtime", "desktop-wake", project, agentId + ".json");
  f.state = async () => (await listDesktopWake(root, project)).find(b => b.agentId === agentId);
  f.configure = async (enabled = true, extra = {}) => configureDesktopRecovery(root,
    { ...f.input, enabled, expectedRevision: (await f.state()).revision, ...extra }, f.deps);
  f.pump = () => deliverDesktopRecovery(root, f.input, f.deps);
  f.advance = seconds => { f.time += seconds * 1000; };
  f.nextFailure = id => { f.thread.latestTurn = { id, status: "failed", failureKind: "rate_limit" }; };
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  await configureDesktopWake(root, { ...f.input, enabled: false, expectedRevision: 0 }, { context, connectApp: f.connectApp });
  // Most existing cases exercise ordinary continuation independently of Goal
  // metadata; keep that explicit opt-out. New-default cases opt into this fixture.
  if (!defaultGoal) await f.configure(false, { resumeGoal: false });
  return f;
}

async function desktopHandoffFixture(t) {
  const f = await fixture(t);
  const { threadId } = f.context, turnId = randomUUID(), target = randomUUID();
  f.thread.latestTurn = { id: turnId, status: "failed", failureKind: "other" };
  await f.configure();
  const state = await f.pump();
  assert.equal(state.recovery.code, "desktop_other_failure");
  const input = { ...f.input, threadId, turnId, expectedRevision: state.revision };
  const owner = path.join(f.root, ".runtime", "desktop-wake", ".targets", threadId + ".json");
  const snapshot = () => Promise.all([f.file, owner].map(file => readFile(file, "utf8")));
  const edit = async (change, file = f.file) => {
    const row = JSON.parse(await readFile(file, "utf8"));
    change(row);
    await writeFile(file, JSON.stringify(row));
  };
  const calls = [];
  const deps = { handoffOwner: "codex-relay", codexRelayFetch: async (url, options) => {
    calls.push({ url, options });
    await f.inFlight?.();
    return Response.json({ sessions: [{ sessionId: threadId, relayStatus: "confirmed", relayTurnId: turnId,
      latestSessionId: target, latest: { sessionId: target, status: "completed", title: "PRIVATE" } }] });
  } };
  const check = (overrides = {}, adapters = {}) => reviewDesktopHandoff(f.root, { ...input, ...overrides }, { ...deps, ...adapters });
  return Object.assign(f, { check, calls, snapshot, edit, owner, turnId, target, state });
}

test("Desktop handoff checks only the selected held turn, reports progress and never follows a claimed successor", async t => {
  const f = await desktopHandoffFixture(t);
  const before = await f.snapshot(), reads = f.reads;
  const result = await f.check({ url: "https://ignored.invalid/", title: "PRIVATE", sessionId: f.target });
  assert.deepEqual(result, { external: { source: "codex-relay", status: "reported", activity: "completed" },
    firstTurn: "unknown", settings: "unknown", delivery: "unknown", needsReview: true, retryable: false });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "http://127.0.0.1:17321/api/sessions/batch");
  assert.deepEqual(JSON.parse(f.calls[0].options.body), { sessionIds: [f.context.threadId] });
  assert.equal(f.reads, reads);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(await f.snapshot(), before);
});

test("Desktop handoff requires host consent, a matching recovery owner and no rival local delivery", async t => {
  const f = await desktopHandoffFixture(t);
  const before = await f.snapshot();
  for (const deps of [{ handoffOwner: undefined }, { handoffOwner: "cli-link" }, { codexRelayFetch: undefined },
    { signal: AbortSignal.abort() }])
    assert.equal((await f.check({ handoffOwner: "codex-relay" }, deps)).status, "blocked");
  for (const input of [{ agentId: "other" }, { project: "other" }, { threadId: randomUUID() }, { turnId: randomUUID() },
    { expectedRevision: f.state.revision + 1 }]) assert.equal((await f.check(input)).status, "blocked");
  assert.deepEqual(await f.snapshot(), before);
  for (const change of [
    row => { row.lifecycle = { state: "archived" }; },
    row => { row.context.threadId = randomUUID(); },
    row => { row.handoffOwner = "cli-link"; },
    row => { row.recovery.enabled = false; },
    row => { row.recovery.heldCode = "desktop_interrupted"; },
    row => { row.recovery.lastFailure.turnId = randomUUID(); },
    row => { row.recovery.lastAttempt = { turnId: f.turnId, state: "sent" }; },
    row => { row.lastResultTurnId = f.turnId; },
    row => { row.deliveries["message:test"] = { state: "uncertain" }; },
  ]) {
    await f.edit(change);
    assert.equal((await f.check()).status, "blocked");
    await writeFile(f.file, before[0]);
  }
  await f.edit(row => { row.project = "elsewhere"; }, f.owner);
  assert.equal((await f.check()).status, "blocked");
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.sends, []);
});

test("Desktop handoff discards replies after another turn, local delivery or owner change without modifying the new record", async t => {
  const f = await desktopHandoffFixture(t);
  const before = await f.snapshot();
  for (const change of [
    () => f.edit(row => { row.revision++; }),
    () => f.edit(row => { row.context.goalControl = { homeDirectory: f.root }; }),
    () => f.edit(row => { row.recovery.heldTurnId = randomUUID(); }),
    () => f.edit(row => { row.recovery.lastAttempt = { turnId: f.turnId, state: "sending" }; }),
    () => f.edit(row => { row.agentId = "other"; }, f.owner),
  ]) {
    let changed;
    f.inFlight = async () => { await change(); changed = await f.snapshot(); };
    assert.deepEqual(await f.check(), { status: "blocked", stage: "review", reason: "observation_changed", retryable: false });
    assert.deepEqual(await f.snapshot(), changed);
    await writeFile(f.file, before[0]); await writeFile(f.owner, before[1]);
  }
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.sends, []);
});

async function replyFixture(t) {
  const f = await fixture(t);
  const home = path.join(f.root, "desktop-home"), { threadId } = f.context;
  await mkdir(home);
  f.context.serverPath = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/test/server.mjs");
  f.thread.id = threadId;
  await configureDesktopWake(f.root, { ...f.input, enabled: true, expectedRevision: (await f.state()).revision },
    { ...f.deps, context: f.context });
  function database(name, run) {
    const db = new DatabaseSync(path.join(home, name));
    try { return run(db); } finally { db.close(); }
  }
  const history = run => database("thread_history_1.sqlite", run), logs = run => database("logs_2.sqlite", run);
  history(db => db.exec(`CREATE TABLE thread_turns(thread_id,turn_id,status,completed_at,error_json,final_agent_item_id,rollout_ordinal,rollout_end_ordinal,PRIMARY KEY(thread_id,turn_id));
    CREATE INDEX turns_page ON thread_turns(thread_id,rollout_ordinal);
    CREATE TABLE thread_items(thread_id,turn_id,rollout_ordinal,item_type,completed_at_ms,item_json);
    CREATE INDEX items_turn ON thread_items(thread_id,turn_id,rollout_ordinal);
    CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY,next_rollout_ordinal);`));
  logs(db => db.exec("CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id,ts,ts_nanos,level,target,feedback_log_body)"));
  const sender = randomUUID();
  let ordinal = 0;
  const turn = ({ user = false, from = sender, text = "PRIVATE instruction", items = [], http = 200, error = true } = {}) => {
    f.advance(3);
    const id = randomUUID(), completedAt = Math.floor(f.time / 1000), start = ++ordinal;
    const input = user ? { type: "userMessage", content: [{ type: "text", text }] } : { type: "functionCallOutput",
      namespace: "codex_app", name: "send_message_to_thread", output: `<codex_delegation>\n  <source_thread_id>${from}</source_thread_id>\n  <input>${text}</input>\n</codex_delegation>` };
    history(db => {
      const add = db.prepare("INSERT INTO thread_items VALUES (?,?,?,?,?,?)");
      for (const item of [input, ...items]) add.run(threadId, id, ++ordinal, item.type, completedAt * 1000 - 100, JSON.stringify(item));
      db.prepare("INSERT INTO thread_turns VALUES (?,?,'completed',?,NULL,NULL,?,?)").run(threadId, id, completedAt, start, ++ordinal);
      db.prepare("INSERT OR REPLACE INTO thread_history_projection_state VALUES (?,?)").run(threadId, ordinal + 1);
    });
    logs(db => {
      const add = db.prepare("INSERT INTO logs(thread_id,ts,ts_nanos,level,target,feedback_log_body) VALUES (?,?,?,?,?,?)");
      if (http) add.run(threadId, completedAt, 1000000, "DEBUG", "codex_http_client::client", `turn.id="${id}" status=${http} PRIVATE_URL`);
      if (error) add.run(threadId, completedAt, 4000000, "ERROR", "codex_core::util", `turn.id="${id}": OutputTextDelta without active item`);
    });
    f.thread.latestTurn = latestTurnEvidence({ turns: [{ id, completedAt, status: "completed", items: [input, ...items] }] });
    f.time += 10;
    return id;
  };
  const check = () => inspectDesktopTurnReply(home, threadId, f.thread.latestTurn.id, f.thread.latestTurn.replyCheckAt);
  return Object.assign(f, { turn, sender, history, logs, check });
}

test("Desktop missing reply continues a worked turn once and holds its empty successor across reads", async t => {
  const f = await replyFixture(t); await f.configure();
  const original = f.turn({ items: [{ type: "agentMessage", phase: "commentary", text: "PRIVATE" },
    { type: "commandExecution", status: "completed", id: "worked" }] });
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.sends, ["继续"]);
  assert.equal((await f.state()).recovery.lastFailure.observation.failureKind, "output_text_delta_without_active_item");
  f.logs(db => db.exec("DELETE FROM logs"));
  await f.pump(); assert.equal(f.sends.length, 1);
  const next = f.turn({ from: f.context.threadId, text: "继续" });
  assert.equal(f.check().emptyContinueAfter, original);
  for (let i = 0; i < 2; i++) {
    const held = (await f.pump()).recovery;
    assert.equal(held.code, "desktop_continue_missing_reply"); assert.equal(held.enabled, true);
    assert.equal(held.lastFailure.turnId, next);
  }
  assert.equal(f.sends.length, 1);
  f.turn({ user: true, text: "继续", items: [{ type: "agentMessage", phase: "final_answer", text: "done" }] });
  assert.equal((await f.pump()).recovery.state, "watching");
  f.turn({ user: true }); await f.pump();
  assert.equal(f.sends.length, 2, "a subsequent independent failure can recover");
  assert.doesNotMatch(JSON.stringify((await f.state()).recovery), /PRIVATE|codex_delegation/);
});

test("Desktop missing reply keeps a sent receipt while the successor index catches up across a second boundary", async t => {
  const f = await replyFixture(t); await f.configure();
  f.turn(); await f.pump();
  const next = f.turn({ from: f.context.threadId, text: "继续" });
  const ended = f.thread.latestTurn.replyCheckAt;
  f.history(db => db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=0"));
  f.logs(db => db.prepare("UPDATE logs SET ts=ts-1, ts_nanos=ts_nanos+970000000 WHERE ts=?").run(ended));
  assert.equal((await f.pump()).recovery.state, "watching");
  f.history(db => db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=(SELECT max(rollout_end_ordinal)+1 FROM thread_turns)"));
  f.advance(31);
  const held = (await f.pump()).recovery;
  assert.equal(held.code, "desktop_continue_missing_reply");
  assert.equal(held.lastFailure.turnId, next);
  assert.deepEqual(f.sends, ["继续"]);
  f.logs(db => db.exec("DELETE FROM logs"));
  assert.equal((await f.pump()).recovery.code, "desktop_continue_missing_reply");
});

test("Desktop missing reply requires exact closing evidence and an unfinished instruction", async t => {
  const f = await replyFixture(t);
  for (const [label, input, change] of [
    ["no closing error", { error: false }],
    ["no HTTP status", { http: null }],
    ["policy HTTP status", { http: 403 }],
    ["reply already delivered", { items: [{ type: "mcpToolCall", tool: "send_message_to_thread", status: "completed", arguments: { threadId: f.sender } }] }],
    ["result already delivered", { items: [{ type: "mcpToolCall", tool: "cli_link_update_task", status: "completed", arguments: { status: "awaiting_review" } }] }],
    ["unknown native item", { items: [{ type: "futureItem" }] }],
    ["formal error", {}, (db, id) => db.prepare("UPDATE thread_turns SET error_json='{}' WHERE turn_id=?").run(id)],
    ["incomplete projection", {}, db => db.exec("UPDATE thread_history_projection_state SET next_rollout_ordinal=0")],
    ["unfinished tool", { items: [{ type: "commandExecution", status: "inProgress" }] }, (db, id) => db.prepare("UPDATE thread_items SET completed_at_ms=NULL WHERE turn_id=? AND item_type='commandExecution'").run(id)],
    ["later work", { items: [{ type: "fileChange", status: "completed" }] }, (db, id) => db.prepare("UPDATE thread_items SET completed_at_ms=? WHERE turn_id=? AND item_type='fileChange'").run(f.time + 50, id)],
  ]) {
    const id = f.turn(input); if (change) f.history(db => change(db, id));
    assert.equal(f.check(), null, label);
  }
  const outdated = f.turn(), closed = f.thread.latestTurn.replyCheckAt;
  assert.ok(f.check()); f.turn();
  assert.equal(inspectDesktopTurnReply(path.join(f.root, "desktop-home"), f.context.threadId, outdated, closed), null);
  f.logs(db => db.prepare("UPDATE logs SET feedback_log_body=replace(feedback_log_body,?,'other-turn') WHERE level='ERROR'").run(f.thread.latestTurn.id));
  assert.equal(f.check(), null, "another turn's error cannot authorize recovery");
  const wrongThread = f.turn();
  f.logs(db => db.prepare("UPDATE logs SET thread_id=? WHERE level='ERROR' AND instr(feedback_log_body,?)>0").run(randomUUID(), wrongThread));
  assert.equal(f.check(), null, "another chat cannot supply the closing error");
  const superseded = f.turn();
  f.logs(db => db.prepare("INSERT INTO logs(thread_id,ts,ts_nanos,level,target,feedback_log_body) VALUES (?,?,5000000,'DEBUG','codex_http_client::client',?)")
    .run(f.context.threadId, f.thread.latestTurn.replyCheckAt, `turn.id="${superseded}" status=403`));
  assert.equal(f.check(), null, "a later HTTP outcome supersedes the earlier response");
  f.history(db => db.prepare("UPDATE thread_turns SET final_agent_item_id='late' WHERE turn_id=?").run(superseded));
  assert.deepEqual(f.check(), { finalReplyRecorded: true });
});

test("Desktop missing reply can resume after finished context compaction without counting it as work", async t => {
  const f = await replyFixture(t); await f.configure();
  const compaction = { type: "contextCompaction" };
  const original = f.turn({ items: [compaction, { type: "mcpToolCall", tool: "cli_link_get_task", status: "completed" }] });
  await f.pump();
  assert.deepEqual(f.sends, ["继续"]);
  f.turn({ from: f.context.threadId, text: "继续", items: [compaction] });
  assert.equal(f.check().emptyContinueAfter, original);
  assert.equal((await f.pump()).recovery.code, "desktop_continue_missing_reply");
  assert.deepEqual(f.sends, ["继续"]);

  const pending = f.turn({ user: true, items: [compaction] });
  f.history(db => db.prepare("UPDATE thread_items SET completed_at_ms=NULL WHERE turn_id=? AND item_type='contextCompaction'").run(pending));
  assert.equal(f.check(), null);
  await f.pump();
  assert.deepEqual(f.sends, ["继续"]);
});

for (const first of ["recovery", "delivery"]) test(`Desktop missing reply releases a held successor after a late final and delivers the pending result once (${first} first)`, async t => {
  const f = await replyFixture(t); await f.configure();
  f.turn(); await f.pump();
  const id = f.turn({ from: f.context.threadId, text: "继续" });
  assert.equal((await f.pump()).recovery.code, "desktop_continue_missing_reply");
  await registerAgent(f.root, { project: f.project, agentId: "worker", agentType: "codex", runtime: "external" });
  const task = await createTask(f.root, { project: f.project, taskId: "late", title: "Fixture", goal: "Fixture", replyToAgentId: f.agentId });
  const claim = await claimTask(f.root, { project: f.project, taskId: task.id, agentId: "worker", expectedRevision: task.revision });
  await updateTask(f.root, { project: f.project, taskId: task.id, agentId: "worker", expectedRevision: claim.revision, status: "completed", summary: "Fixture" });
  const deliver = () => deliverDesktopResults(f.root, f.input, { ...f.deps, retryMs: 0 });
  await deliver(); assert.deepEqual(f.sends, ["继续"]);
  f.logs(db => db.exec("DELETE FROM logs"));
  f.history(db => db.prepare("UPDATE thread_turns SET final_agent_item_id='late' WHERE turn_id=?").run(id));
  f.advance(31);
  const [owner, contender] = first === "recovery" ? [f.pump, deliver] : [deliver, f.pump];
  let skipped;
  f.onRead = async () => {
    f.onRead = null;
    skipped = await contender();
  };
  await owner();
  assert.equal(skipped.recovery.code, "desktop_continue_missing_reply");
  assert.equal(f.sends.length, first === "delivery" ? 2 : 1);
  await contender();
  assert.equal((await f.state()).recovery.state, "watching");
  await deliver();
  assert.equal(f.sends.length, 2); assert.notEqual(f.sends[1], "继续");
});

test("Desktop missing reply respects monitoring start, channel rules, result wake and send-time rechecks", async t => {
  const f = await replyFixture(t);
  f.turn(); f.advance(2);
  await f.configure(true, { errorRules: { builtin: [], custom: [] } });
  assert.equal((await f.pump()).recovery.state, "watching", "enabling does not act on history");
  const id = f.turn();
  assert.equal((await f.pump()).recovery.code, "recovery_rule_disabled");
  await registerAgent(f.root, { project: f.project, agentId: "worker", agentType: "codex", runtime: "external" });
  const task = await createTask(f.root, { project: f.project, taskId: "incoming", title: "Fixture", goal: "Fixture", replyToAgentId: f.agentId });
  const claim = await claimTask(f.root, { project: f.project, taskId: task.id, agentId: "worker", expectedRevision: task.revision });
  await updateTask(f.root, { project: f.project, taskId: task.id, agentId: "worker", expectedRevision: claim.revision, status: "completed", summary: "Fixture" });
  await deliverDesktopResults(f.root, f.input, { ...f.deps, retryMs: 0 }); assert.deepEqual(f.sends, []);
  await f.configure(true, { errorRules: { builtin: ["connection"], custom: [] } });
  let reads = 0;
  f.onRead = () => {
    if (++reads === 2) f.history(db => db.prepare("UPDATE thread_turns SET final_agent_item_id='late' WHERE turn_id=?").run(id));
  };
  await f.pump(); assert.deepEqual(f.sends, [], "native final appeared before reservation");
  assert.equal(reads, 2);
  f.onRead = null; f.turn(); f.failSend = true;
  assert.equal((await f.pump()).recovery.code, "desktop_delivery_unconfirmed");
  await f.pump(); assert.deepEqual(f.sends, ["继续"]);
});

test("Desktop missing reply preserves approvals, archive and inactive Goals", async t => {
  const f = withGoal(await replyFixture(t), "budgetLimited");
  await f.configure(true, { resumeGoal: true }); f.turn();
  f.thread.needsAttention = true;
  assert.equal((await f.pump()).recovery.code, "desktop_attention_required"); assert.deepEqual(f.goalCalls, []);
  f.thread.needsAttention = false;
  assert.equal((await f.pump()).recovery.code, "desktop_goal_inactive"); assert.deepEqual(f.goalCalls, ["open", "read", "close"]);
  f.thread.archived = true;
  assert.equal((await f.pump()).recovery.code, "desktop_archived");
  assert.deepEqual(f.sends, []);
});

test("Desktop successful tool progress ends an old episode before the final answer, without shortening retries", async t => {
  const f = await fixture(t); await f.configure(true, { intervalSeconds: 180, maxMinutes: 30 });
  await f.pump(); const first = (await f.state()).recovery.startedAt;
  f.advance(20); f.thread.state = "active";
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "working-again", status: "inProgress",
    items: [{ id: "tool-1", type: "commandExecution", status: "completed", command: "PRIVATE", output: "PRIVATE" }] }] });
  await f.pump(); assert.equal((await f.state()).recovery.startedAt, null);
  assert.doesNotMatch(JSON.stringify(await f.state()), /PRIVATE/);
  f.thread.state = "idle"; f.nextFailure("new-error");
  assert.equal((await f.pump()).recovery.state, "waiting_for_retry"); assert.equal(f.sends.length, 1);
  f.advance(160); await f.pump(); assert.equal(f.sends.length, 2);
  const later = (await f.state()).recovery.startedAt; assert.notEqual(later, first);
  f.advance(3600); f.nextFailure("still-failing");
  assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
  await f.pump(); assert.equal(f.sends.length, 2);
  assert.equal((await f.state()).recovery.enabled, true);
  f.thread.latestTurn = { id: "user-resumed", status: "completed" }; await f.pump();
  f.nextFailure("failure-another-day"); f.advance(86400); await f.pump();
  assert.equal(f.sends.length, 3, "later use remains guarded without re-enabling each window");
});

test("Desktop pending calls and mere active state do not count as successful model progress", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 1 }); await f.pump();
  const start = (await f.state()).recovery.startedAt;
  f.thread.state = "active";
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "retry", status: "inProgress", items: [
    { id: "user", type: "userMessage" }, { id: "pending", type: "commandExecution", status: "inProgress" },
    { id: "reasoning", type: "reasoning" } ] }] });
  f.advance(30); await f.pump(); assert.equal((await f.state()).recovery.startedAt, start);
  f.advance(30); f.thread.state = "idle"; f.nextFailure("still-failed");
  assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
  assert.equal(f.sends.length, 1);
});

test("Desktop image-count failure holds recovery and result wakeup while preserving unread work", async t => {
  const f = await fixture(t);
  await configureDesktopWake(f.root, { ...f.input, enabled: true, expectedRevision: (await f.state()).revision },
    { ...f.deps, context: f.context });
  await f.configure(true);
  await registerAgent(f.root, { project: f.project, agentId: "image-worker", agentType: "codex", runtime: "external" });
  const task = await createTask(f.root, { project: f.project, taskId: "image-held-result", title: "Finished work", goal: "Synthetic", replyToAgentId: f.agentId });
  const claim = await claimTask(f.root, { project: task.project, taskId: task.id, agentId: "image-worker", expectedRevision: task.revision });
  await updateTask(f.root, { project: task.project, taskId: task.id, agentId: "image-worker", expectedRevision: claim.revision, status: "completed", summary: "Ready" });
  f.thread.state = "systemError";
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "images-failed", status: "failed", error: {
    message: "unexpected status 429: Exceeded maximum number of images (50) allowed in the request." } }] });
  for (let i = 0; i < 3; i++) {
    assert.equal((await f.pump()).recovery.code, "desktop_image_limit");
    await deliverDesktopResults(f.root, f.input, { ...f.deps, retryMs: 0 });
    f.advance(2);
  }
  const held = await f.state();
  assert.equal(held.recovery.enabled, true);
  assert.equal(held.recovery.attempts, 0);
  assert.deepEqual(f.sends, []);
  f.thread.state = "idle";
  f.thread.latestTurn = { id: "user-resumed", status: "completed" };
  await f.pump();
  await deliverDesktopResults(f.root, f.input, { ...f.deps, retryMs: 0 });
  assert.equal(f.sends.length, 1);
  assert.match(f.sends[0], /image-held-result/);
});

test("failure decisions survive manual continuation without retaining private content", async t => {
  const f = await fixture(t); await f.configure(true);
  f.thread.state = "active";
  f.thread.latestTurn.error = { message: "PRIVATE_ERROR_BODY" };
  f.thread.title = "PRIVATE_TITLE";
  const failed = (await f.pump()).recovery.lastFailure;
  assert.equal(failed.turnId, "failed-0");
  assert.equal(failed.observation.threadState, "active");
  assert.equal(failed.observation.failureKind, "rate_limit");
  assert.equal(failed.observation.state, "running");
  assert.deepEqual(f.sends, []);
  f.advance(1); await f.pump();
  assert.deepEqual((await f.state()).recovery.lastFailure, failed, "unchanged failures do not rewrite evidence timestamps");
  f.thread.latestTurn = { id: "user-continue", status: "inProgress" };
  f.advance(1); await f.pump();
  f.thread.state = "idle"; f.thread.latestTurn.status = "completed";
  f.advance(1); await f.pump();
  assert.deepEqual((await f.state()).recovery.lastFailure, failed, "manual recovery must not erase the failed-turn decision");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_/);
  f.nextFailure("new-failure"); f.advance(1); await f.pump();
  const next = (await f.state()).recovery.lastFailure;
  assert.equal(next.turnId, "new-failure");
  assert.equal(next.observation.state, "waiting_for_turn");
  assert.equal(next.observation.sendState, "sent");
  assert.deepEqual(f.sends, ["继续"]);
});

test("failure evidence identifies Goal holds and changed native prechecks", async t => {
  const f = withGoal(await fixture(t), "budgetLimited");
  await f.configure(true, { resumeGoal: true }); await f.pump();
  let failure = (await f.state()).recovery.lastFailure;
  assert.equal(failure.observation.code, "desktop_goal_inactive");
  assert.equal(failure.observation.goalStatus, "budgetLimited");
  assert.deepEqual(failure.observation.settings, { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true });
  assert.deepEqual(f.sends, []);
  assert.doesNotMatch(JSON.stringify(failure), /synthetic-goal|objective|PRIVATE_/);
  f.nextFailure("next-failure"); f.advance(1);
  let reads = 0;
  f.onRead = () => { if (++reads === 2) {
    f.thread.state = "active"; f.thread.latestTurn = { id: "already-resumed", status: "inProgress" };
  } };
  await f.pump(); failure = (await f.state()).recovery.lastFailure;
  assert.equal(failure.turnId, "next-failure");
  assert.equal(failure.observation.recheck.threadState, "active");
  assert.equal(failure.observation.recheck.turnId, "already-resumed");
  assert.equal(failure.observation.recheck.turnStatus, "inProgress");
  assert.deepEqual(f.sends, []);
});

test("unknown Desktop sends retain safe stage and actual error time without replaying", async t => {
  for (const [code, name, expected] of [[-32001, "Error", "request_timeout"], [-32000, "Error", "connection_closed"],
    ["desktop_request_rejected", "Error", "desktop_request_rejected"], ["PRIVATE_CODE", "AbortError", "aborted"],
    ["PRIVATE_CODE", "PRIVATE_NAME", "unknown"]]) await t.test(expected, async t => {
    const f = await fixture(t); await f.configure(true, { intervalSeconds: 7, maxMinutes: 30 });
    const started = f.time, connect = f.connectApp;
    f.deps.connectApp = async () => ({ ...await connect(), send: async prompt => {
      f.sends.push(prompt); f.advance(4);
      throw Object.assign(new Error("PRIVATE_ERROR_BODY"), { code, name, data: { prompt: "PRIVATE_PROMPT", token: "PRIVATE_TOKEN" } });
    } });
    const observed = await f.pump(), receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
    const failure = { phase: "send", code: expected, at: new Date(started + 4000).toISOString() };
    assert.equal(observed.recovery.enabled, false); assert.equal(observed.recovery.code, "desktop_delivery_unconfirmed");
    assert.deepEqual(receipt.failure, failure);
    assert.deepEqual(observed.recovery.lastFailure.observation.attemptFailure, failure);
    assert.equal(receipt.state, "uncertain"); assert.equal(receipt.at, new Date(started).toISOString());
    assert.equal(observed.recovery.intervalSeconds, 7); assert.equal(observed.recovery.maxMinutes, 30);
    assert.doesNotMatch(JSON.stringify({ receipt, observed }), /PRIVATE_|stack|prompt|token/);
    f.advance(600); await f.pump();
    assert.equal(f.sends.length, 1); assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, receipt);
    f.thread.latestTurn = { id: "human-new-turn", status: "inProgress" }; f.thread.state = "active";
    await f.configure(true); await f.pump();
    f.advance(1); f.thread.latestTurn.status = "completed"; f.thread.state = "idle"; await f.pump();
    assert.deepEqual((await f.state()).recovery.lastFailure.observation.attemptFailure, failure);
    assert.equal(f.sends.length, 1, "explicit rearm and a new user turn do not replay the old send");
  });
});

test("Goal mutation and post-Goal reads retain separate failure stages and preserve the unknown hold", async t => {
  for (const phase of ["goal_resume", "goal_recheck"]) await t.test(phase, async t => {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
    const started = f.time;
    f.onGoalResume = () => {
      f.advance(3);
      if (phase === "goal_resume") throw Object.assign(new Error("PRIVATE_GOAL"), { code: "desktop_goal_unavailable" });
      f.onRead = () => { f.advance(2); throw Object.assign(new Error("PRIVATE_PIPE"), { code: "desktop_connection_unavailable" }); };
    };
    const result = await f.pump(), receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
    assert.deepEqual(receipt.failure, { phase, code: phase === "goal_resume" ? "desktop_goal_unavailable" : "desktop_connection_unavailable",
      at: new Date(started + (phase === "goal_resume" ? 3000 : 5000)).toISOString() });
    assert.equal(receipt.goalAction, phase === "goal_resume" ? "pending" : "resumed");
    assert.equal(result.recovery.code, "desktop_delivery_unconfirmed"); assert.equal(result.recovery.enabled, false);
    assert.deepEqual(result.recovery.lastFailure.observation.attemptFailure, receipt.failure);
    const calls = [...f.goalCalls]; f.advance(60); await f.pump();
    assert.deepEqual(f.goalCalls, calls); assert.equal(f.sends.length, 0); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  });
});

test("an acknowledged send followed by receipt write failure is recorded without a second send", async t => {
  const f = await fixture(t); await f.configure(true);
  const rename = fs.rename; let failed = false;
  fs.rename = async (from, to) => {
    if (!failed && String(to) === f.file && f.sends.length === 1) {
      const record = JSON.parse(await readFile(from, "utf8"));
      if (record.recovery?.lastAttempt?.state === "sent") {
        failed = true; f.advance(2);
        throw Object.assign(new Error("PRIVATE_PATH"), { code: "EIO", path: "PRIVATE_PATH" });
      }
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  try {
    const result = await f.pump(), record = JSON.parse(await readFile(f.file, "utf8"));
    assert.ok(failed); assert.equal(result.recovery.code, "desktop_delivery_unconfirmed");
    assert.deepEqual(record.recovery.lastAttempt.failure, { phase: "receipt", code: "EIO", at: new Date(f.time).toISOString() });
    assert.ok(record.recovery.lastSentAt); assert.equal(record.recovery.lastAttempt.state, "uncertain");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
    f.advance(60); await f.pump(); assert.equal(f.sends.length, 1);
  } finally { fs.rename = rename; syncBuiltinESMExports(); }
});

test("increasing the Desktop interval immediately reschedules the next automatic retry", async t => {
  const f = await fixture(t); await f.configure(true); await f.pump();
  const before = JSON.parse(await readFile(f.file, "utf8")).recovery;
  f.advance(1); f.nextFailure("failed-after-retry");
  await f.configure(true, { intervalSeconds: 300, maxMinutes: 30 });
  assert.equal((await f.pump()).recovery.state, "waiting_for_retry");
  assert.equal(f.sends.length, 1);
  const after = JSON.parse(await readFile(f.file, "utf8")).recovery;
  assert.equal(Date.parse(after.nextAttemptAt), Date.parse(before.lastAttempt.at) + 300000);
  for (const key of ["attempts", "startedAt", "lastAttempt"]) assert.deepEqual(after[key], before[key]);
  f.advance(299); await f.pump(); assert.equal(f.sends.length, 2);
  f.advance(1500); f.nextFailure("failed-at-deadline"); await f.pump();
  assert.equal((await f.state()).recovery.state, "waiting_for_user");
  assert.equal(f.sends.length, 2);
});

async function legacyRecoveryFixture(t, observation) {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 1 });
  await f.pump(); f.advance(3); await f.pump();
  const record = JSON.parse(await readFile(f.file, "utf8"));
  record.recovery = structuredClone(legacyRecoverySnapshots.records[observation.code]
    ?? legacyRecoverySnapshots.records.desktop_quota_exhausted);
  Object.assign(record.recovery, observation);
  await writeFile(f.file, JSON.stringify(record));
  f.advance(3600);
  return { f, record };
}

function withGoal(f, status = "paused") {
  f.goal = status === null ? null : { status, identity: "synthetic-goal", updatedAt: 200,
    tokenBudget: null, tokensUsed: 123, timeUsedSeconds: 45 };
  f.goalCalls = [];
  f.deps.openGoalClient = async context => {
    assert.equal(context.threadId, f.context.threadId);
    f.goalCalls.push("open");
    return {
      read: async () => {
        f.goalCalls.push("read"); await f.onGoalRead?.();
        if (f.failGoalRead) throw new Error("SYNTHETIC_PRIVATE_GOAL_ERROR");
        return structuredClone(f.goal);
      },
      resume: async (expected, options) => {
        f.goalCalls.push("resume");
        const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
        assert.equal(receipt.state, "sending"); assert.equal(receipt.goalAction, "pending");
        assert.equal(expected.identity, "synthetic-goal");
        f.goalResumeOptions = options;
        await f.onGoalResume?.();
        if (f.failGoalResume) throw new Error("SYNTHETIC_PRIVATE_GOAL_ERROR");
        return { state: f.goalResumeResult ?? "resumed" };
      },
      close: async () => { f.goalCalls.push("close"); },
    };
  };
  return f;
}

const failedRecoveryPoll = (f, phase = "connect") => deliverDesktopRecovery(f.root, f.input, { ...f.deps,
  connectApp: async () => {
    if (phase === "connect") throw new Error("SYNTHETIC_CONNECTION_FAILURE");
    return { ...await f.connectApp(), readThread: async () => { throw new Error("SYNTHETIC_READ_FAILURE"); } };
  } });

test("recovery is opt-in, uses short intervals and validates revision/settings", async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.state()).recovery, { enabled: false, intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, retryableErrors: [], settingsSource: "custom", state: "disabled", code: null, attempts: 0 });
  await f.pump(); assert.equal(f.reads, 0); assert.equal(f.sends.length, 0);
  for (const input of [{ intervalSeconds: 0 }, { intervalSeconds: 3601 }, { maxMinutes: -1 }, { maxMinutes: 121 }, { maxMinutes: 1.5 }, { resumeGoal: "true" }])
    await assert.rejects(f.configure(true, input), { code: "invalid_desktop_recovery_request" });
  await f.configure();
  await assert.rejects(f.configure(false, { expectedRevision: 1 }), { code: "desktop_wake_revision_conflict" });
  assert.doesNotMatch(JSON.stringify(await f.state()), /PRIVATE|pipePath|context/);
});

test("automatic discovery defers archive enumeration only until a send could become eligible", async t => {
  for (const [status, failureKind] of [["completed", null], ["interrupted", null], ["failed", "quota_exhausted"]]) await t.test(status + String(failureKind), async t => {
    const f = await fixture(t); await f.configure(); f.readOptions = [];
    f.thread.latestTurn = { id: "held", status, failureKind };
    await f.pump();
    assert.deepEqual(f.readOptions.map(options => options.deferArchiveLookup), [true]);
    assert.deepEqual(f.sends, []);
  });
  const f = await fixture(t); await f.configure(); f.readOptions = [];
  await f.pump();
  assert.deepEqual(f.readOptions.map(options => options.deferArchiveLookup), [true, undefined]);
  assert.deepEqual(f.sends, ["继续"], "ordinary 429 still continues on this detecting pass");
});

test("Desktop recovers explicit 524 and overloaded disconnects repeatedly without replaying a turn", async t => {
  const f = await fixture(t); await f.configure();
  for (const [i, message] of ["HTTP 524: PRIVATE upstream timeout",
    "stream disconnected before completion: PRIVATE upstream overloaded",
    "unexpected status 524: PRIVATE timeout", "HTTP 524: PRIVATE timeout"].entries()) {
    f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: `transport-${i}`, status: "failed", error: { message } }] });
    assert.equal(f.thread.latestTurn.failureKind, "stream_disconnected");
    if (i) f.advance(1);
    await Promise.all([f.pump(), f.pump()]);
    assert.equal(f.sends.length, i + 1);
    await f.pump(); assert.equal(f.sends.length, i + 1);
    assert.doesNotMatch(await readFile(f.file, "utf8"), /PRIVATE upstream|PRIVATE timeout/);
  }
});

test("Desktop upstream request failure follows the shared connection rule and respects channel opt-out", async t => {
  const message = "stream disconnected before completion: Upstream request failed";
  const connectionRules = { builtin: ["connection"], custom: [] };
  const f = await fixture(t); await f.configure();
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "upstream-failed", status: "failed", error: { message } }] }, connectionRules);
  assert.equal(f.thread.latestTurn.failureKind, "stream_disconnected");
  assert.equal(f.thread.latestTurn.category, "connection");
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.sends, ["继续"]);

  const disabled = await fixture(t);
  await disabled.configure(true, { errorRules: { builtin: [], custom: [] } });
  disabled.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "upstream-disabled", status: "failed", error: { message } }] },
    { builtin: [], custom: [] });
  await disabled.pump();
  assert.deepEqual(disabled.sends, []);
});

test("Desktop SSE idle timeouts follow the saved one-second 429 policy once per failed turn", async t => {
  const f = await fixture(t);
  await f.configure(true, { intervalSeconds: 1, maxMinutes: 0 });
  const message = "stream disconnected before completion: idle timeout waiting for SSE";
  for (let attempt = 1; attempt <= 4; attempt++) {
    f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: `idle-${attempt}`, status: "failed", error: { message } }] });
    assert.equal(f.thread.latestTurn.failureKind, "rate_limit");
    if (attempt > 1) {
      f.advance(0.5); await f.pump(); assert.equal(f.sends.length, attempt - 1);
      f.advance(0.5);
    }
    await Promise.all([f.pump(), f.pump()]);
    assert.equal(f.sends.length, attempt, "racing passes share a receipt and continue beyond two failures");
    await f.pump(); assert.equal(f.sends.length, attempt);
  }
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "stopped", status: "interrupted", error: { message } }] });
  f.advance(1); await f.pump(); assert.equal(f.sends.length, 4);
  assert.doesNotMatch(await readFile(f.file, "utf8"), /idle timeout|waiting for SSE/);
});

test("Desktop 524 preserves explicit refusals, interruption and uncertain delivery", async t => {
  for (const reason of ["insufficient_quota", "authentication failed", "permission denied", "policy violation"]) {
    const f = await fixture(t); await f.configure();
    f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "refused", status: "failed", error: { message: `HTTP 524: ${reason}` } }] });
    assert.ok(["other", "quota_exhausted", "policy_rejection"].includes(f.thread.latestTurn.failureKind));
    await f.pump(); assert.equal(f.sends.length, 0);
  }
  for (const status of ["completed", "interrupted", "inProgress"])
    assert.equal(latestTurnEvidence({ turns: [{ id: "turn", status, error: { message: "HTTP 524: timeout" } }] }).failureKind, null);
  const f = await fixture(t); await f.configure(); f.failSend = true;
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "uncertain", status: "failed", error: { message: "HTTP 524: timeout" } }] });
  await f.pump(); f.advance(60); await f.pump();
  assert.equal(f.sends.length, 1);
  assert.equal((await f.state()).recovery.lastAttempt?.state, undefined, "private receipts stay out of the public view");
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt.state, "uncertain");
});

test("unknown discovery never permits sending when the mandatory archive precheck rejects or confirms archive", async t => {
  for (const scenario of ["archived", "unavailable"]) await t.test(scenario, async t => {
    const f = await fixture(t); await f.configure(); f.readOptions = [];
    f.onRead = options => {
      if (options?.deferArchiveLookup) f.thread.archived = null;
      else if (scenario === "archived") f.thread.archived = true;
      else throw new Error("Synthetic archive lookup failure");
    };
    await f.pump();
    assert.deepEqual(f.readOptions.map(options => options.deferArchiveLookup), [true, undefined]);
    assert.deepEqual(f.sends, []);
    assert.equal((await f.state()).recovery.code, scenario === "archived" ? "desktop_archived" : "desktop_connection_unavailable");
  });
});

test("manual continuation never defers an archive check", async t => {
  const f = await fixture(t); f.readOptions = [];
  await f.configure(true, { continueNow: true });
  assert.ok(f.readOptions.length >= 2);
  assert.ok(f.readOptions.every(options => options.deferArchiveLookup !== true));
  assert.deepEqual(f.sends, ["继续"]);
});

test("the known upstream rejection restores Goal and continues on the detecting pass", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true }));
  const evidence = (message, status = "failed") => latestTurnEvidence({ turns: [{ id: "upstream-1", status, error: { message } }] });
  f.thread.latestTurn = evidence(JSON.stringify({ error: { message: "Upstream rejected the request as invalid\n[trace_id=PRIVATE]", type: "invalid_request_error", code: null } }));
  assert.equal(f.thread.latestTurn.failureKind, "custom_retry");
  await f.configure(true, { intervalSeconds: 1 });
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.sends, ["继续"]);
  assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
  assert.equal((await f.state()).recovery.lastSentAt, new Date(f.time).toISOString());
  for (const message of ["HTTP 401: Upstream rejected the request as invalid", "HTTP 402: Upstream rejected the request as invalid", "HTTP 403: Upstream rejected the request as invalid", "Unrelated invalid_request_error"])
    assert.notEqual(evidence(message).failureKind, "custom_retry");
  assert.equal(evidence("Upstream rejected the request as invalid", "completed").failureKind, null);
});

test("Desktop compatibility recovery continues once in place and holds a failed successor", async t => {
  for (const failureKind of ["azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated"]) await t.test(failureKind, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), null);
    f.thread.state = "systemError"; f.thread.latestTurn.failureKind = failureKind;
    f.deps.readReplayRoute = async () => "ready";
    await f.configure(); await Promise.all([f.pump(), f.pump()]);
    assert.deepEqual(f.sends, ["继续"]);
    assert.equal((await f.state()).recovery.state, "waiting_for_turn");
    assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.replayAttempted, true);
    f.advance(2); f.thread.latestTurn.id = "retry-failed";
    await f.pump(); await f.pump();
    assert.equal((await f.state()).recovery.code, "desktop_replay_recovery_failed");
    assert.equal(f.sends.length, 1);
    f.thread.latestTurn.id = "manual-followup"; await f.pump();
    assert.equal(f.sends.length, 2, "a new user turn after the hold opens a new episode");
    f.thread.latestTurn = { id: "done", status: "completed", failureKind: null }; f.thread.state = "idle";
    await f.pump();
    f.thread.latestTurn = { id: "later-failure", status: "failed", failureKind }; f.advance(1); await f.pump();
    assert.equal(f.sends.length, 3, "a completed turn resets replay recovery");
  });
});

test("Desktop replay eligibility is checked again before reserving a send", async t => {
  for (const route of [null, "unavailable", "changes"]) await t.test(String(route), async t => {
    const f = await fixture(t); f.thread.latestTurn.failureKind = "azure_resource_mismatch";
    let reads = 0; f.deps.readReplayRoute = async () => route === "changes" ? ++reads === 1 ? "ready" : "unavailable" : route;
    await f.configure(); await f.pump();
    assert.equal((await f.state()).recovery.code, "desktop_replay_route_unavailable");
    assert.deepEqual(f.sends, []);
    assert.notEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.replayAttempted, true);
    f.deps.readReplayRoute = async () => "ready"; await f.pump();
    if (route !== "changes") {
      assert.deepEqual(f.sends, [], "a route becoming ready cannot release a saved hold");
      f.thread.latestTurn.id = "manual-new-turn"; await f.pump();
    }
    assert.deepEqual(f.sends, ["继续"]);
  });
});

test("Desktop replay preserves stops, approvals, Goal limits and uncertain-send receipts", async t => {
  for (const scenario of ["interrupted", "attention", "archived", "complete", "budgetLimited", "uncertain"]) await t.test(scenario, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), null);
    f.thread.latestTurn.failureKind = "invalid_encrypted_content"; f.deps.readReplayRoute = async () => "ready";
    await f.configure();
    if (scenario === "interrupted") f.thread.latestTurn.status = "interrupted";
    if (scenario === "attention") f.thread.needsAttention = true;
    if (scenario === "archived") f.thread.archived = true;
    if (["complete", "budgetLimited"].includes(scenario)) f.goal = { status: scenario, identity: "stopped-goal" };
    if (scenario === "uncertain") f.failSend = true;
    await f.pump(); await f.pump();
    assert.equal(f.sends.length, scenario === "uncertain" ? 1 : 0);
    if (scenario === "uncertain") assert.equal((await f.state()).recovery.code, "desktop_delivery_unconfirmed");
  });
});

test("Desktop classifies replay and high demand errors without overriding explicit blocks", async t => {
  const azure = "The requested item was created under a different Azure OpenAI resource. Use the same resource that created the item to access it.";
  const evidence = message => latestTurnEvidence({ turns: [{ id: "failure", status: "failed", error: { message } }] });
  const hub = "the upstream account bound to this conversation is unavailable; start a new conversation without previous encrypted reasoning items [hub-]";
  const mixed = "historical encrypted reasoning belongs to multiple upstream accounts; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=PRIVATE]";
  for (const [message, kind] of [[azure, "azure_resource_mismatch"], ["invalid_encrypted_content", "invalid_encrypted_content"],
    [JSON.stringify({ error: { message: mixed, type: "invalid_request_error", param: "", code: null } }), "invalid_encrypted_content"],
    [JSON.stringify({ error: { message: hub, type: "invalid_request_error", param: "", code: null } }), "invalid_encrypted_content"], ["service high demand", "high_demand"]]) {
    assert.equal(evidence(message).failureKind, kind);
    for (const status of [401, 402, 403]) assert.notEqual(evidence(`HTTP ${status}: ${message}`).failureKind, kind);
  }
  const f = await fixture(t); f.thread.latestTurn = evidence("HTTP 503: high demand");
  await f.configure(); await Promise.all([f.pump(), f.pump()]); assert.deepEqual(f.sends, ["继续"]);
});

test("a stalled Desktop binding cannot delay another binding's recovery", async t => {
  const f = await fixture(t); await f.configure(true, { intervalSeconds: 1 });
  const other = { project: f.project, agentId: "a-stalled" }, context = { ...f.context, threadId: "22222222-2222-4222-8222-222222222222" };
  await registerAgent(f.root, { ...other, agentType: "codex", runtime: "desktop" });
  await configureDesktopWake(f.root, { ...other, enabled: false, expectedRevision: 0 }, { context });
  await configureDesktopRecovery(f.root, { ...other, enabled: true, expectedRevision: 1, resumeGoal: false }, f.deps);
  let releaseStalled, stalledStarted;
  const started = new Promise(resolve => { stalledStarted = resolve; });
  const blocked = new Promise(resolve => { releaseStalled = resolve; });
  let delivered;
  const sent = new Promise(resolve => { delivered = resolve; });
  const connectApp = async (value, options) => {
    if (value.threadId === context.threadId) {
      stalledStarted(); options.signal.addEventListener("abort", releaseStalled, { once: true });
      await blocked; throw new Error("Synthetic unavailable binding");
    }
    const app = await f.connectApp();
    return { ...app, send: async prompt => { await app.send(prompt); delivered(); } };
  };
  const monitor = startDesktopWakeMonitor(f.root, { ...f.deps, connectApp, intervalMs: 10 });
  t.after(async () => { releaseStalled(); await monitor.close(); });
  await started;
  await Promise.race([sent, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Healthy binding was blocked")), 3000); timer.unref(); })]);
  assert.deepEqual(f.sends, ["继续"]);
  releaseStalled(); await monitor.close();
});

test("upgrades cannot replay a held Desktop failure when its classification or compatibility route changes", async t => {
  for (const legacy of [false, true]) for (const failureKind of ["high_demand", "azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated"])
    await t.test(`${legacy ? "legacy" : "identified"}/${failureKind}`, async t => {
      const f = withGoal(await fixture(t, { defaultGoal: true }), "blocked");
      f.thread.latestTurn.failureKind = "other";
      await f.configure(true, { maxMinutes: 0 }); await f.pump();
      const before = JSON.parse(await readFile(f.file, "utf8"));
      if (legacy) { delete before.recovery.heldTurnId; await writeFile(f.file, JSON.stringify(before)); }
      f.advance(86400); await failedRecoveryPoll(f);
      f.thread.latestTurn.failureKind = failureKind;
      f.deps.readReplayRoute = async () => "ready";
      await Promise.all([f.pump(), f.pump()]);
      const held = JSON.parse(await readFile(f.file, "utf8"));
      assert.deepEqual(f.sends, []); assert.deepEqual(f.goalCalls, []);
      assert.equal(held.recovery.heldTurnId, "failed-0");
      assert.equal(held.recovery.attempts, before.recovery.attempts);
      assert.equal(held.recovery.startedAt, before.recovery.startedAt);
      assert.equal(held.recovery.enabled, true);
      await f.configure(false); await f.configure(true); await f.pump();
      assert.deepEqual(f.sends, ["继续"], "explicitly rearming this guard may recover the same failure");
      assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
    });
});

test("turning recovery on is not held back by a failed background scan", async t => {
  const f = await fixture(t);
  const options = [], connect = f.connectApp;
  f.deps.connectApp = async (context, opts) => { options.push(opts); return connect(); };
  await f.configure();
  assert.equal(options[0]?.scanBackoffMs, 0);
});

test("reconnected transport is saved without resetting retry receipts or settings", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 0 }); await f.pump();
  f.advance(3); await f.pump();
  const before = JSON.parse(await readFile(f.file, "utf8"));
  const originalConnect = f.connectApp;
  f.deps.connectApp = async () => ({ ...await originalConnect(), context: { ...f.context, pipePath: "NEW_PRIVATE_PIPE" } });
  f.thread.state = "active"; f.advance(3);
  await f.pump();
  const after = JSON.parse(await readFile(f.file, "utf8"));
  assert.equal(after.context.pipePath, "NEW_PRIVATE_PIPE");
  assert.equal(after.threadId, before.threadId);
  assert.equal(after.revision, before.revision);
  assert.equal(after.enabled, false);
  assert.equal(after.recovery.maxMinutes, 0);
  assert.equal(after.recovery.intervalSeconds, 1);
  assert.equal(after.recovery.attempts, before.recovery.attempts);
  assert.deepEqual(after.recovery.lastAttempt, before.recovery.lastAttempt);
  assert.equal(f.sends.length, 1);
  assert.doesNotMatch(JSON.stringify(await f.state()), /NEW_PRIVATE_PIPE/);
});

test("rapid repeated429 continues beyond five attempts and respects an explicit20minute deadline", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 20 });
  assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
  const startedAt = (await f.state()).recovery.startedAt;
  assert.deepEqual(f.sends, ["继续"]);
  f.nextFailure("failed-1"); f.advance(0.5);
  assert.equal((await f.pump()).recovery.state, "waiting_for_retry");
  assert.equal(f.sends.length, 1, "a different failed turn still respects the saved retry interval");
  for (let i = 1; i <= 8; i++) {
    f.nextFailure("failed-" + i); f.advance(1); await f.pump();
  }
  assert.equal(f.sends.length, 9);
  assert.equal((await f.state()).recovery.startedAt, startedAt);
  f.thread.state = "active"; f.advance(4); await f.pump();
  assert.equal((await f.state()).recovery.attempts, 9);
  f.thread.state = "idle"; f.nextFailure("final-failed");
  f.time = Date.parse(startedAt) + 1200000;
  const paused = await f.pump();
  assert.equal(paused.recovery.code, "desktop_rate_limit_limit"); assert.equal(paused.recovery.enabled, true);
  await f.pump(); assert.equal(f.sends.length, 9);
  await f.configure(false); await f.configure(true); await f.pump(); f.advance(3); await f.pump();
  assert.equal(f.sends.length, 10, "only explicit reenable grants a new episode");
});

test("zero maxMinutes keeps retrying after 120 minutes and stops on quota exhaustion", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 0 }); await f.pump();
  const startedAt = (await f.state()).recovery.startedAt;
  f.advance(3); await f.pump();
  f.thread.state = "active"; f.advance(121 * 60); await f.pump();
  f.thread.state = "idle"; f.nextFailure("still-limited");
  const retry = await f.pump();
  assert.deepEqual(f.sends, ["继续", "继续"]);
  assert.equal(retry.recovery.enabled, true); assert.equal(retry.recovery.startedAt, startedAt);
  assert.equal(retry.recovery.attempts, 2);
  f.thread.latestTurn = { id: "quota", status: "failed", failureKind: "quota_exhausted" };
  const paused = await f.pump();
  assert.equal(paused.recovery.code, "desktop_quota_exhausted"); assert.equal(paused.recovery.enabled, true);
  f.advance(3); await f.pump(); assert.equal(f.sends.length, 2);
});

test("new Desktop recovery keeps its failure episode after several days by default", async t => {
  const f = await fixture(t); await f.configure(); await f.pump();
  const startedAt = (await f.state()).recovery.startedAt;
  f.advance(3); await f.pump(); assert.equal(f.sends.length, 1);
  f.advance(3 * 24 * 60 * 60); f.nextFailure("limited-after-three-days"); await f.pump();
  assert.equal(f.sends.length, 2);
  const recovery = (await f.state()).recovery;
  assert.equal(recovery.maxMinutes, 0); assert.equal(recovery.enabled, true); assert.equal(recovery.startedAt, startedAt);
});

test("systemError permits only verified failed rate limits and stops on quota exhaustion", async t => {
  const f = await fixture(t); f.thread.state = "systemError";
  await f.configure(true, { maxMinutes: 0 }); await f.pump(); f.advance(3); await f.pump();
  assert.deepEqual(f.sends, ["继续"]);
  f.thread.latestTurn = { id: "quota", status: "failed", failureKind: "quota_exhausted" };
  const paused = await f.pump();
  assert.equal(paused.recovery.code, "desktop_quota_exhausted"); assert.equal(paused.recovery.enabled, true);
  assert.equal(f.sends.length, 1);
});

test("unknown systemError metadata neither enables recovery nor sends", async t => {
  for (const latestTurn of [null, { id: "unknown", status: "failed", failureKind: "other" },
    { id: "running", status: "inProgress", failureKind: "rate_limit" }]) {
    const f = await fixture(t); await f.configure();
    f.thread.state = "systemError"; f.thread.latestTurn = latestTurn;
    const unavailable = await f.pump();
    assert.equal(unavailable.recovery.code, "desktop_target_unavailable"); assert.equal(f.sends.length, 0);
    await assert.rejects(f.configure(), { code: "desktop_target_unavailable" });
  }
});

test("a different systemError failure at the final read cancels the continuation", async t => {
  const f = await fixture(t); await f.configure();
  let reads = 0;
  f.onRead = () => {
    if (++reads === 2) {
      f.thread.state = "systemError";
      f.thread.latestTurn.failureKind = "other";
    }
  };
  await f.pump(); assert.equal(f.sends.length, 0);
});

test("a completed turn resets the continuous failure episode", async t => {
  const f = await fixture(t); await f.configure(); await f.pump(); f.advance(3); await f.pump();
  f.thread.latestTurn = { id: "success", status: "completed", failureKind: null };
  await f.pump();
  assert.equal((await f.state()).recovery.attempts, 0); assert.equal((await f.state()).recovery.startedAt, null);
  f.advance(5000); f.nextFailure("new-episode"); await f.pump(); f.advance(3); await f.pump();
  assert.equal(f.sends.length, 2);
  assert.equal((await f.state()).recovery.attempts, 1);
});

test("interruptions, attention, archive and other errors never generate a continuation", async t => {
  for (const [patch, code] of [
    [{ archived: true, state: "systemError" }, "desktop_archived"],
    [{ latestTurn: { id: "quota", status: "failed", failureKind: "quota_exhausted" } }, "desktop_quota_exhausted"],
    [{ latestTurn: { id: "different", status: "failed", failureKind: "other" } }, "desktop_other_failure"],
  ]) await t.test(code, async t => {
    const f = await fixture(t); await f.configure(); Object.assign(f.thread, patch);
    assert.equal((await f.pump()).recovery.code, code); assert.equal(f.sends.length, 0);
    assert.equal((await f.state()).recovery.enabled, patch.archived !== true);
  });
  const f = await fixture(t); await f.configure(); f.thread.latestTurn = null;
  await f.pump(); f.advance(2000); await f.pump(); assert.equal(f.sends.length, 0);
});

test("manual interruptions and approval waits keep the guard armed without continuing the held turn", async t => {
  for (const kind of ["interrupted", "attention"]) await t.test(kind, async t => {
    const f = await fixture(t); await f.configure(); await f.pump(); f.advance(3); await f.pump();
    const revision = (await f.state()).revision;
    f.thread.latestTurn = { id: "user-held", status: kind === "interrupted" ? "interrupted" : "inProgress" };
    f.thread.needsAttention = kind === "attention";
    for (let i = 0; i < 3; i++) {
      f.advance(60);
      const waiting = await f.pump();
      assert.equal(waiting.recovery.enabled, true);
      assert.equal(waiting.recovery.state, "waiting_for_user");
      assert.equal(waiting.revision, revision);
      assert.equal(f.sends.length, 1);
    }
    f.thread.needsAttention = false; f.thread.state = "active";
    f.thread.latestTurn = { id: "user-resumed", status: "inProgress" };
    assert.equal((await f.pump()).recovery.state, "running");
    f.thread.state = "idle"; f.nextFailure("later-failure");
    if (kind === "interrupted") assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
    f.advance(3); await f.pump();
    assert.equal(f.sends.length, 2, "a later failed turn remains protected without a second opt-in");
    await f.configure(false); f.nextFailure("after-opt-out"); f.advance(60); await f.pump();
    assert.equal(f.sends.length, 2, "explicitly disabling the guard still stops it");
  });
});

test("provider failures keep the saved guard without retrying until a later eligible turn", async t => {
  for (const failureKind of ["quota_exhausted", "other"]) await t.test(failureKind, async t => {
    const f = await fixture(t); await f.configure(true, { maxMinutes: 0 });
    await f.pump(); f.advance(3); await f.pump();
    const before = JSON.parse(await readFile(f.file, "utf8"));
    f.thread.latestTurn = { id: "provider-failure", status: "failed", failureKind };
    const connect = f.connectApp;
    // Switching transport/provider alone is not permission to replay the held turn.
    f.deps.connectApp = async () => ({ ...await connect(), context: { ...f.context, pipePath: "REPLACED_PRIVATE_PIPE" } });
    for (let i = 0; i < 3; i++) {
      f.advance(60);
      const waiting = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
      assert.equal(waiting.recovery.enabled, true);
      assert.equal(waiting.recovery.state, "waiting_for_user");
      assert.equal(waiting.revision, before.revision);
      assert.equal(waiting.recovery.attempts, before.recovery.attempts);
      assert.equal(f.sends.length, 1);
    }
    const held = JSON.parse(await readFile(f.file, "utf8"));
    assert.deepEqual(held.recovery.lastAttempt, before.recovery.lastAttempt);
    assert.equal(held.recovery.startedAt, before.recovery.startedAt);
    assert.equal(held.context.pipePath, "REPLACED_PRIVATE_PIPE");
    f.thread.state = "active";
    f.thread.latestTurn = { id: "manual-after-provider-change", status: "inProgress" };
    assert.equal((await f.pump()).recovery.state, "running");
    assert.equal(f.sends.length, 1);
    f.thread.state = "idle"; f.nextFailure("new-provider-rate-limit");
    assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
    f.advance(3); await f.pump();
    assert.equal(f.sends.length, 2, "the later eligible turn uses the user's existing opt-in");
    await f.pump(); assert.equal(f.sends.length, 2, "the same failure is never sent twice");
    await f.configure(false); f.nextFailure("after-user-disabled");
    f.advance(60); await f.pump(); assert.equal(f.sends.length, 2);
    assert.doesNotMatch(JSON.stringify(await f.state()), /REPLACED_PRIVATE_PIPE/);
  });
});

test("a manual turn after a long provider hold rearms the finite guard across runtime and pipe changes", async t => {
  for (const failureKind of ["quota_exhausted", "other"]) await t.test(failureKind, async t => {
    const f = await fixture(t); await f.configure(true, { maxMinutes: 1 });
    await f.pump(); f.advance(3); await f.pump();
    const before = JSON.parse(await readFile(f.file, "utf8"));
    f.thread.latestTurn = { id: "provider-hold", status: "failed", failureKind };
    await f.pump(); f.advance(3600);
    const record = JSON.parse(await readFile(f.file, "utf8"));
    record.context = { ...record.context, nodePath: path.join(f.root, "removed-app-node.exe"), pipePath: "EXPIRED_PRIVATE_PIPE" };
    await writeFile(f.file, JSON.stringify(record));
    const connect = async candidate => {
      if (candidate.nodePath !== process.execPath) throw new Error("removed runtime");
      const adapter = await f.connectApp();
      return { ...adapter, readThread: async () => {
        if (candidate.pipePath !== "CURRENT_PRIVATE_PIPE") throw new Error("restarted app");
        return { ...await adapter.readThread(), id: f.context.threadId };
      } };
    };
    f.deps.connectApp = (context, options) => connectCodexApp(context, { ...options, connect,
      findPipes: async () => ["CURRENT_PRIVATE_PIPE"], scanBackoffMs: 0 });
    const waiting = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
    assert.equal(waiting.recovery.state, "waiting_for_user");
    assert.equal(waiting.recovery.enabled, true);
    assert.equal(waiting.revision, before.revision);
    assert.equal(waiting.recovery.attempts, before.recovery.attempts);
    assert.equal(waiting.recovery.startedAt, before.recovery.startedAt);
    assert.equal(f.sends.length, 1, "restart and waiting out the quota never continue the held turn");
    const reconnected = JSON.parse(await readFile(f.file, "utf8"));
    assert.equal(reconnected.context.nodePath, process.execPath);
    assert.equal(reconnected.context.pipePath, "CURRENT_PRIVATE_PIPE");
    assert.deepEqual(reconnected.recovery.lastAttempt, before.recovery.lastAttempt);

    f.thread.state = "active"; f.thread.latestTurn = { id: "manual-next-turn", status: "inProgress" };
    const resumed = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
    assert.equal(resumed.recovery.state, "running");
    assert.equal(resumed.recovery.enabled, true); assert.equal(resumed.recovery.startedAt, null);
    assert.equal(resumed.recovery.attempts, 0);
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, before.recovery.lastAttempt);
    f.thread.state = "idle"; f.nextFailure("later-rate-limit");
    assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
    f.advance(3); await f.pump(); await f.pump();
    assert.deepEqual(f.sends, ["继续", "继续"]);
    const after = await f.state();
    assert.equal(after.recovery.attempts, 1); assert.equal(after.recovery.maxMinutes, 1);
    assert.equal(after.enabled, false); assert.equal(after.revision, before.revision);
    assert.doesNotMatch(JSON.stringify(after), /PRIVATE_PIPE|nodePath|context/);

    await f.configure(false); const reads = f.reads;
    f.nextFailure("manual-after-explicit-disable"); f.advance(3600); await f.pump();
    assert.equal(f.reads, reads); assert.equal(f.sends.length, 2, "an explicit opt-out is never rearmed");
  });
});

test("legacy terminal holds survive reconnect failures and start a fresh finite episode on manual continuation", async t => {
  for (const code of ["desktop_quota_exhausted", "desktop_other_failure", "desktop_interrupted"])
    for (const first of ["active", "rate_limit"])
      for (const failure of ["none", "connect", "read"]) await t.test(`${code}/${first}/${failure}`, async t => {
      const { f, record } = await legacyRecoveryFixture(t, { state: "waiting_for_user", code });
      if (failure !== "none") {
        for (let poll = 0; poll < 2; poll++) {
          const unavailable = await failedRecoveryPoll(f, failure);
          assert.equal(unavailable.recovery.code, "desktop_connection_unavailable");
          assert.equal(unavailable.recovery.enabled, true); assert.equal(f.sends.length, 1);
          const persisted = JSON.parse(await readFile(f.file, "utf8")).recovery;
          assert.equal(persisted.legacyHoldPending, true);
          assert.equal(persisted.startedAt, record.recovery.startedAt);
          assert.deepEqual(persisted.lastAttempt, record.recovery.lastAttempt);
          assert.doesNotMatch(JSON.stringify(unavailable), /legacyHoldPending|SYNTHETIC_/);
          f.advance(3);
        }
      }
      if (first === "rate_limit") {
        // Without a legacy turn ID, first observe the held turn; only a distinct
        // later failure proves continuation when no running state was observed.
        f.thread.latestTurn = { id: "original-held-turn", status: code === "desktop_interrupted" ? "interrupted" : "failed",
          failureKind: code === "desktop_quota_exhausted" ? "quota_exhausted" : "other" };
        await f.pump();
      }
      f.thread.state = first === "active" ? "active" : "idle";
      f.thread.latestTurn = { id: "manual-new-turn", status: first === "active" ? "inProgress" : "failed",
        failureKind: first === "active" ? null : "rate_limit" };
      const resumed = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
      assert.equal(resumed.recovery.enabled, true);
      assert.equal(resumed.recovery.state, first === "active" ? "running" : "waiting_for_turn");
      assert.equal(resumed.recovery.attempts, first === "active" ? 0 : 1);
      assert.equal(resumed.recovery.startedAt, first === "active" ? null : new Date(f.time).toISOString());
      assert.equal(resumed.revision, record.revision);
      assert.equal(resumed.enabled, false);
      assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.legacyHoldPending, false);
      const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
      if (first === "active") assert.deepEqual(receipt, record.recovery.lastAttempt);
      else assert.deepEqual(receipt, { turnId: "manual-new-turn", state: "sent", at: new Date(f.time).toISOString() });
      f.thread.state = "idle"; f.nextFailure("manual-new-turn");
      assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
      const startedAt = (await f.state()).recovery.startedAt;
      f.advance(2); await f.pump(); assert.equal(f.sends.length, 2);
      f.advance(1); await f.pump(); await f.pump();
      assert.deepEqual(f.sends, ["继续", "继续"], "the new failure sends on detection and is never replayed");
      f.thread.state = "active"; f.thread.latestTurn = { id: "automatic-next-turn", status: "inProgress" };
      await f.pump(); assert.equal((await f.state()).recovery.startedAt, startedAt);
      await failedRecoveryPoll(f); assert.equal((await f.state()).recovery.startedAt, startedAt);
      f.thread.state = "idle"; f.nextFailure("automatic-next-turn"); f.advance(60);
      const stopped = await f.pump();
      assert.equal(stopped.recovery.code, "desktop_rate_limit_limit");
      assert.equal(stopped.recovery.enabled, true); assert.equal(f.sends.length, 2);
    });
});

test("observing the same legacy terminal hold preserves its budget and receipts without sending", async t => {
  for (const [code, status, failureKind] of [
    ["desktop_quota_exhausted", "failed", "quota_exhausted"],
    ["desktop_other_failure", "failed", "other"],
    ["desktop_interrupted", "interrupted", null],
  ]) await t.test(code, async t => {
    const { f, record } = await legacyRecoveryFixture(t, { state: "waiting_for_user", code });
    await failedRecoveryPoll(f);
    f.thread.latestTurn = { id: "original-held-turn", status, failureKind };
    await f.pump(); f.advance(60); const held = await f.pump();
    assert.equal(held.recovery.state, "waiting_for_user"); assert.equal(held.recovery.code, code);
    assert.equal(held.recovery.enabled, true); assert.equal(held.revision, record.revision);
    assert.equal(held.recovery.startedAt, record.recovery.startedAt);
    assert.equal(held.recovery.attempts, record.recovery.attempts);
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, record.recovery.lastAttempt);
    assert.equal(f.sends.length, 1);
    const bound = JSON.parse(await readFile(f.file, "utf8")).recovery;
    assert.equal(bound.heldTurnId, "original-held-turn"); assert.equal(bound.legacyHoldPending, false);
    await failedRecoveryPoll(f);
    f.thread.state = "active"; f.thread.latestTurn = { id: "manual-new-turn", status: "inProgress" };
    assert.equal((await f.pump()).recovery.startedAt, null);
    assert.equal(f.sends.length, 1);
  });
});

test("legacy running, retry, attention and connection observations do not reset continuous rate limits", async t => {
  for (const [state, code] of [
    ["running", null], ["waiting_for_retry", null], ["waiting_for_user", "desktop_attention_required"],
    ["unavailable", "desktop_connection_unavailable"], ["unavailable", "desktop_target_unavailable"],
  ]) await t.test(`${state}/${code}`, async t => {
    const { f, record } = await legacyRecoveryFixture(t, { state, code });
    await failedRecoveryPoll(f);
    assert.notEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.legacyHoldPending, true);
    f.thread.state = "active"; f.thread.latestTurn = { id: "automatic-next-turn", status: "inProgress" };
    await f.pump(); assert.equal((await f.state()).recovery.startedAt, record.recovery.startedAt);
    f.thread.state = "idle"; f.nextFailure("automatic-next-turn");
    const stopped = await f.pump();
    assert.equal(stopped.recovery.code, "desktop_rate_limit_limit");
    assert.equal(stopped.recovery.enabled, true); assert.equal(f.sends.length, 1);
  });
});

test("legacy holds retain opt-out, archive and uncertain-delivery protection", async t => {
  for (const mode of ["disabled", "archived", "sending", "uncertain", "result-uncertain"]) await t.test(mode, async t => {
    const { f } = await legacyRecoveryFixture(t, { state: "waiting_for_user", code: "desktop_quota_exhausted" });
    await failedRecoveryPoll(f);
    const record = JSON.parse(await readFile(f.file, "utf8"));
    if (mode === "disabled") record.recovery.enabled = false;
    else if (mode === "archived") f.thread.archived = true;
    else if (mode === "result-uncertain") record.deliveries["old:1:completed"] = { state: "uncertain" };
    else record.recovery.lastAttempt.state = mode;
    await writeFile(f.file, JSON.stringify(record));
    f.nextFailure("manual-new-turn");
    const reads = f.reads;
    await f.pump(); f.advance(3); const stopped = await f.pump();
    assert.equal(stopped.recovery.enabled, false); assert.equal(f.sends.length, 1);
    if (mode === "disabled") assert.equal(f.reads, reads);
    else assert.equal(stopped.recovery.code, mode === "archived" ? "desktop_archived" : "desktop_delivery_unconfirmed");
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt, record.recovery.lastAttempt);
  });
});

test("a completed turn consumes migrated legacy holds without renewing later automatic retry budgets", async t => {
  for (const code of ["desktop_quota_exhausted", "desktop_other_failure", "desktop_interrupted"]) await t.test(code, async t => {
    const { f } = await legacyRecoveryFixture(t, { state: "waiting_for_user", code });
    await failedRecoveryPoll(f);
    f.thread.latestTurn = { id: "manual-completed", status: "completed" };
    assert.equal((await f.pump()).recovery.state, "watching");
    assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.legacyHoldPending, false);
    f.nextFailure("fresh-rate-limit"); await f.pump();
    const startedAt = (await f.state()).recovery.startedAt;
    f.advance(3); await f.pump();
    f.thread.state = "active"; f.thread.latestTurn = { id: "automatic-next-turn", status: "inProgress" };
    await f.pump(); assert.equal((await f.state()).recovery.startedAt, startedAt);
    f.thread.state = "idle"; f.nextFailure("automatic-next-turn"); f.advance(60);
    assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
    assert.equal(f.sends.length, 2);
  });
});

test("newer user activity at the final status read cancels the send", async t => {
  const f = await fixture(t); await f.configure();
  let reads = 0;
  f.onRead = () => { if (++reads === 2) f.thread.latestTurn = { id: "manual-stop", status: "interrupted" }; };
  await f.pump(); assert.equal(f.sends.length, 0);
});

test("concurrent listeners, restart and a still-stale source turn never duplicate messages", async t => {
  const f = await fixture(t); await f.configure();
  await Promise.all([f.pump(), f.pump()]); assert.equal(f.sends.length, 1);
  f.advance(3);
  await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
  assert.equal(f.sends.length, 1);
  f.advance(60);
  assert.equal((await f.pump()).recovery.code, "desktop_no_new_turn");
  await f.configure(); await f.pump(); assert.equal(f.sends.length, 1);
});

test("ambiguous send and crash receipts pause without retransmitting", async t => {
  for (const mode of ["lost-response", "crash"]) await t.test(mode, async t => {
    const f = await fixture(t); await f.configure();
    if (mode === "lost-response") f.failSend = true;
    else {
      const record = JSON.parse(await readFile(f.file, "utf8"));
      record.recovery.lastAttempt = { turnId: "failed-0", state: "sending", at: new Date(f.time).toISOString() };
      await writeFile(f.file, JSON.stringify(record));
    }
    assert.equal((await f.pump()).recovery.code, "desktop_delivery_unconfirmed");
    await f.pump(); assert.equal(f.sends.length, mode === "lost-response" ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(await f.state()), /PRIVATE_ERROR/);
  });
});

test("explicit rearming on a newer turn keeps an old unknown receipt without disabling later recovery", async t => {
  for (const mode of ["lost-response", "crash"]) for (const continueNow of [false, true])
    await t.test(`${mode}/${continueNow}`, async t => {
      const f = await fixture(t); await f.configure(true, { intervalSeconds: 7, maxMinutes: 1 });
      if (mode === "lost-response") f.failSend = true;
      else {
        const record = JSON.parse(await readFile(f.file, "utf8"));
        record.recovery.lastAttempt = { turnId: "failed-0", state: "sending", at: new Date(f.time).toISOString() };
        await writeFile(f.file, JSON.stringify(record));
      }
      assert.equal((await f.pump()).recovery.code, "desktop_delivery_unconfirmed");
      const oldAttempt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
      const oldSends = f.sends.length;
      f.failSend = false; f.advance(3600);
      f.thread.state = "active"; f.thread.latestTurn = { id: "manual-new-turn", status: "inProgress" };
      const reads = f.reads;
      await f.pump(); assert.equal(f.reads, reads, "a manual message alone does not reopen a paused guard");
      const rearmed = await f.configure(true, { continueNow });
      assert.equal(rearmed.recovery.enabled, true); assert.equal(rearmed.recovery.intervalSeconds, 7);
      assert.equal(rearmed.recovery.maxMinutes, 1); assert.equal(rearmed.recovery.resumeGoal, false);
      assert.equal(f.sends.length, oldSends, "rearming a running turn never sends");
      assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt,
        { ...oldAttempt, rearmedOnTurnId: "manual-new-turn" }, "the old outcome is still unknown, not relabelled as sent");
      f.thread.state = "idle"; f.nextFailure("manual-new-turn");
      assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
      f.advance(7); const resumed = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
      assert.equal(resumed.recovery.enabled, true); assert.equal(resumed.recovery.state, "waiting_for_turn");
      assert.equal(f.sends.length, oldSends + 1);
      assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt.turnId, "manual-new-turn");
      await f.pump(); assert.equal(f.sends.length, oldSends + 1, "the newer failed turn is sent only once");
    });
});

test("new-turn rearming retains old-turn, unknown-identity and result-delivery protection", async t => {
  for (const mode of ["old-turn", "missing-turn", "result-uncertain"]) await t.test(mode, async t => {
    const f = await fixture(t); await f.configure(true);
    f.failSend = true; await f.pump(); f.failSend = false;
    const record = JSON.parse(await readFile(f.file, "utf8"));
    if (mode === "missing-turn") delete record.recovery.lastAttempt.turnId;
    if (mode === "result-uncertain") record.deliveries["result:1:completed"] = { state: "uncertain" };
    await writeFile(f.file, JSON.stringify(record));
    f.thread.state = "active"; f.thread.latestTurn = { id: "manual-new-turn", status: "inProgress" };
    await f.configure(true);
    f.thread.state = "idle"; f.nextFailure(mode === "old-turn" ? "failed-0" : "manual-new-turn");
    await f.pump(); f.advance(3); const stopped = await f.pump();
    assert.equal(stopped.recovery.enabled, false); assert.equal(stopped.recovery.code, "desktop_delivery_unconfirmed");
    assert.equal(f.sends.length, 1, "only the original uncertain request was attempted");
    assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt.state, "uncertain");
  });
});

test("turn execution does not reset the clock, and slow reads cannot send beyond its deadline", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 1 });
  let reads = 0;
  f.onRead = () => { if (++reads === 2) f.advance(60); };
  assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
  assert.equal(f.sends.length, 0);
});

test("retry interval is measured from the actual send, including slow status reads", async t => {
  const f = await fixture(t); await f.configure();
  let reads = 0;
  f.onRead = () => { if (++reads === 2) f.advance(5); };
  await f.pump();
  assert.equal(Date.parse((await f.state()).recovery.lastSentAt), f.time);
  assert.equal(Date.parse((await f.state()).recovery.nextAttemptAt), f.time + 1000);
  f.onRead = null; f.nextFailure("too-soon"); f.advance(0.5); await f.pump(); assert.equal(f.sends.length, 1);
  f.advance(0.5); await f.pump(); assert.equal(f.sends.length, 2);
});

test("settings edits and monitor recreation preserve the failure budget; disabled spends nothing", async t => {
  const f = await fixture(t); await f.configure(true, { maxMinutes: 20 }); await f.pump(); f.advance(3); await f.pump();
  const before = (await f.state()).recovery;
  await f.configure(true, { intervalSeconds: 4 });
  const after = (await f.state()).recovery;
  assert.equal(after.attempts, before.attempts); assert.equal(after.startedAt, before.startedAt);
  f.nextFailure("restart"); f.advance(1300);
  assert.equal((await deliverDesktopRecovery(f.root, f.input, { ...f.deps })).recovery.code, "desktop_rate_limit_limit");
  await f.configure(false); const reads = f.reads; await f.pump(); assert.equal(f.reads, reads);
});

test("one target has one retry owner across projects; other result bindings honor its pause", async t => {
  const f = await fixture(t); await f.configure();
  const other = { project: "second", agentId: "second-desktop" };
  await registerAgent(f.root, { ...other, agentType: "codex", runtime: "desktop" });
  await configureDesktopWake(f.root, { ...other, enabled: true, expectedRevision: 0 }, { context: f.context, connectApp: f.connectApp });
  await assert.rejects(configureDesktopRecovery(f.root, { ...other, enabled: true, expectedRevision: 1 }, f.deps), { code: "desktop_recovery_already_bound" });
  await registerAgent(f.root, { project: other.project, agentId: "worker", agentType: "claude", runtime: "external" });
  const task = await createTask(f.root, { project: other.project, taskId: "result", title: "test", goal: "test", targetAgentId: "worker", replyToAgentId: other.agentId });
  const claimed = await claimTask(f.root, { project: other.project, taskId: task.id, agentId: "worker", expectedRevision: task.revision });
  await updateTask(f.root, { project: other.project, taskId: task.id, agentId: "worker", expectedRevision: claimed.revision, status: "completed", summary: "test" });
  await f.configure(false);
  assert.equal((await deliverDesktopResults(f.root, other, { connectApp: f.connectApp, retryMs: 0 })).state, "waiting_for_desktop");
  assert.equal(f.sends.length, 0);
  f.thread.latestTurn = { id: "quota", status: "failed", failureKind: "quota_exhausted" };
  assert.equal((await deliverDesktopResults(f.root, other, { connectApp: f.connectApp, retryMs: 0 })).state, "waiting_for_desktop");
  assert.equal(f.sends.length, 0, "quota exhaustion also blocks results after recovery is disabled");
  for (const errorRules of [{ builtin: [], custom: [{ text: "temporary pool busy", enabled: false }] }, { builtin: [], custom: [] }]) {
    f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "custom-stopped", status: "failed",
      error: { message: "temporary pool busy" } }] }, errorRules);
    assert.equal((await deliverDesktopResults(f.root, other, { connectApp: f.connectApp, retryMs: 0 })).state, "waiting_for_desktop");
    assert.equal(f.sends.length, 0, "disabled or deleted phrases cannot resume through another result binding");
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")).deliveries, {});
  }
  f.thread.latestTurn = { id: "normal", status: "completed", failureKind: null };
  let reads = 0; f.onRead = () => { if (++reads === 2) f.thread.latestTurn = { id: "stop", status: "interrupted" }; };
  await deliverDesktopResults(f.root, other, { connectApp: f.connectApp, retryMs: 0 });
  assert.equal(f.sends.length, 0, "result delivery checks a manual stop immediately before sending");
});

test("panel recovery controls enforce same-origin, revisions, scope and read-only mode", async t => {
  const f = await fixture(t);
  for (const readOnly of [false, true]) {
    const server = createDashboard({ root: f.root, project: f.project, readOnly,
      desktopWakeService: { list: listDesktopWake, configureRecovery: (root, input) => configureDesktopRecovery(root, input, f.deps), monitor: () => ({ close() {} }) } });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${server.address().port}`;
      const session = await (await fetch(origin + "/api/session")).json();
      const post = (input, headers = {}) => fetch(origin + "/api/desktop-recovery?project=" + f.project, { method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken, ...headers }, body: JSON.stringify(input) });
      const input = { agentId: f.agentId, enabled: true, expectedRevision: (await f.state()).revision };
      assert.equal((await post(input, { Origin: "https://example.invalid" })).status, 403);
      if (readOnly) { assert.equal((await post(input)).status, 403); continue; }
      assert.equal((await post({ ...input, threadId: "not-allowed" })).status, 400);
      assert.equal((await post({ ...input, maxAttempts: 5 })).status, 400);
      assert.equal((await post({ ...input, intervalSeconds: 0 })).status, 400);
      assert.equal((await post({ ...input, maxMinutes: -1 })).status, 400);
      assert.equal((await post({ ...input, resumeGoal: "true" })).status, 400);
      const response = await post({ ...input, resumeGoal: true }); assert.equal(response.status, 200);
      const configured = (await response.json()).recovery;
      assert.equal(configured.maxMinutes, 0); assert.equal(configured.resumeGoal, true);
      assert.equal((await post(input)).status, 409);
      const unlimited = await post({ ...input, expectedRevision: (await f.state()).revision, maxMinutes: 0 });
      assert.equal(unlimited.status, 200);
      const saved = (await unlimited.json()).recovery;
      assert.equal(saved.maxMinutes, 0); assert.equal(saved.resumeGoal, true);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});

test("both panel guard save routes use the monitor connection and preserve exact target checks", async t => {
  const f = await fixture(t);
  const noop = { monitor: () => ({ close() {} }) };
  const server = createDashboard({ root: f.root, project: f.project,
    desktopWakeService: { configureRecovery: configureDesktopRecovery,
      monitor: () => ({ connectApp: f.connectApp, close() {} }) },
    terminalService: noop, diagnosticsService: noop, scheduleService: noop,
    updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const session = await (await fetch(origin + "/api/session")).json();
    const post = async (route, input) => {
      const response = await fetch(origin + route + "?project=" + f.project, { method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken }, body: JSON.stringify(input) });
      return { status: response.status, body: await response.json() };
    };
    const enabled = await post("/api/desktop-recovery", { agentId: f.agentId, enabled: true, resumeGoal: false, expectedRevision: (await f.state()).revision });
    assert.equal(enabled.status, 200); assert.equal(enabled.body.recovery.enabled, true);
    const id = `desktop:${f.context.threadId}`;
    const updated = await post("/api/recovery-sessions", { sessionIds: [id], expectedRevisions: { [id]: enabled.body.revision }, enabled: true });
    assert.equal(updated.status, 200); assert.equal(updated.body.results[0].ok, true);
    assert.equal(f.reads, 2, "each save reads the current native target through the borrowed connection");
    assert.equal(f.sends.length, 0);
    const stale = await post("/api/recovery-sessions", { sessionIds: [id], expectedRevisions: { [id]: enabled.body.revision }, enabled: true });
    assert.equal(stale.body.results[0].code, "desktop_wake_revision_conflict");
    assert.equal(f.reads, 2, "stale revision cannot reach native control");
  } finally { await new Promise(resolve => server.close(resolve)); await server.closeBackground(); }
});

test("an enabled guard picks up a newly available same-profile Goal runtime without resetting settings or replaying a turn", async t => {
  for (const stale of [false, true]) await t.test(stale ? "removed executable" : "missing context", async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), null), home = path.join(f.root, "desktop-profile");
    const adapter = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs");
    await mkdir(path.dirname(adapter), { recursive: true }); await writeFile(adapter, "Synthetic adapter; never executed.");
    const context = { ...f.context, serverPath: adapter, ...(stale ? { goalControl: { executablePath: path.join(home, "removed-cli.exe"), homeDirectory: home } } : {}) };
    await configureDesktopWake(f.root, { ...f.input, enabled: false, expectedRevision: (await f.state()).revision }, { context });
    await f.configure(true, { maxMinutes: 0 });
    const revision = (await f.state()).revision, open = f.deps.openGoalClient;
    f.deps.openGoalClient = async context => {
      if (!await desktopGoalControlAvailable(context.goalControl)) throw new Error("SYNTHETIC_GOAL_RUNTIME_MISSING");
      return open(context);
    };
    assert.equal((await f.pump()).recovery.code, "desktop_goal_unavailable");
    assert.deepEqual(f.sends, []); assert.deepEqual(f.goalCalls, []);
    const executablePath = path.join(home, "current-desktop-cli.exe"); await writeFile(executablePath, "Synthetic runtime; never executed.");
    const project = "runtime-source", agentId = "other-desktop";
    await registerAgent(f.root, { project, agentId, runtime: "desktop", agentType: "codex" });
    await configureDesktopWake(f.root, { project, agentId, expectedRevision: 0, enabled: false }, { context: {
      threadId: "22222222-2222-4222-8222-222222222222", pipePath: "OTHER_PIPE", serverPath: adapter,
      goalControl: { executablePath, homeDirectory: home },
    } });
    const sourceFile = path.join(f.root, ".runtime/desktop-wake", project, `${agentId}.json`), before = await readFile(sourceFile);
    f.advance(15); await f.pump();
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    assert.deepEqual(saved.context.goalControl, { executablePath, homeDirectory: home });
    assert.equal(saved.context.threadId, f.context.threadId); assert.equal(saved.context.pipePath, f.context.pipePath);
    assert.equal(saved.revision, revision); assert.equal(saved.recovery.resumeGoal, true); assert.equal(saved.recovery.maxMinutes, 0);
    assert.equal(saved.recovery.lastAttempt.turnId, "failed-0"); assert.equal(saved.recovery.lastAttempt.goalAction, "no_goal");
    assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, ["继续"]);
    assert.deepEqual(await readFile(sourceFile), before);
    f.advance(3); await f.pump();
    assert.deepEqual(f.sends, ["继续"], "the same failed turn is not replayed after connection repair");
  });
});

test("all stale bindings recover across successive Desktop updates without a reconnect, changed settings or replay", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true })), home = path.join(f.root, "custom-desktop-profile");
  const local = path.join(f.root, "Local"), bin = path.join(local, "OpenAI", "Codex", "bin");
  const adapter = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs");
  await mkdir(path.dirname(adapter), { recursive: true }); await writeFile(adapter, "Synthetic adapter");
  const executable = version => path.join(bin, version, "codex.exe");
  const context = { ...f.context, serverPath: adapter,
    goalControl: { executablePath: executable("0000000000000000"), homeDirectory: home } };
  Object.assign(f.deps, { env: { LOCALAPPDATA: local }, platform: "win32", readRunning: async () => [] });
  await configureDesktopWake(f.root, { ...f.input, enabled: false, expectedRevision: (await f.state()).revision }, { context });
  await f.configure(true, { intervalSeconds: 3, maxMinutes: 0, retryableErrors: ["synthetic-custom"] });
  const before = JSON.parse(await readFile(f.file, "utf8")), open = f.deps.openGoalClient;
  const opened = [];
  f.deps.openGoalClient = async current => {
    if (!await desktopGoalControlAvailable(current.goalControl)) throw new Error("SYNTHETIC_MISSING_RUNTIME");
    opened.push(current.goalControl.executablePath); return open(current);
  };
  assert.equal((await f.pump()).recovery.code, "desktop_goal_unavailable");
  f.advance(1);
  const waiting = await f.pump();
  assert.equal(waiting.recovery.state, "waiting_for_retry");
  assert.equal(waiting.recovery.code, "desktop_goal_unavailable", "backoff retains the actual connection error");
  assert.deepEqual(f.sends, []);
  for (const [index, version] of ["1111111111111111", "2222222222222222"].entries()) {
    if (index) {
      const old = executable("1111111111111111"); assert.equal(path.dirname(path.dirname(old)), bin); await unlink(old);
      f.nextFailure("failed-after-update");
    }
    const next = executable(version); await mkdir(path.dirname(next), { recursive: true }); await writeFile(next, "Synthetic runtime; never executed");
    f.advance(15); await f.pump();
    const saved = JSON.parse(await readFile(f.file, "utf8"));
    assert.deepEqual(saved.context, { ...context, goalControl: { executablePath: next, homeDirectory: home } });
    assert.equal(saved.revision, before.revision); assert.equal(saved.enabled, before.enabled);
    for (const key of ["enabled", "resumeGoal", "intervalSeconds", "maxMinutes", "retryableErrors"]) assert.deepEqual(saved.recovery[key], before.recovery[key]);
    assert.deepEqual(saved.deliveries, before.deliveries);
    assert.equal(saved.recovery.attempts, index + 1); assert.equal(saved.recovery.lastAttempt.state, "sent");
    assert.equal(saved.recovery.lastAttempt.turnId, index ? "failed-after-update" : "failed-0");
    assert.equal(saved.recovery.lastAttempt.goalAction, "resumed");
    f.advance(3); await f.pump();
    assert.equal(f.sends.length, index + 1, "a repaired connection never repeats the same failed turn");
    assert.equal(opened.length, index + 1, "healthy connections do not launch another metadata helper for that turn");
  }
  assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close", "open", "read", "resume", "close"]);
  assert.deepEqual(opened, [executable("1111111111111111"), executable("2222222222222222")]);
});

test("429 recovery repairs a removed runtime after Windows package migration while generic 503 remains held", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true })), home = path.join(f.root, "desktop-profile");
  const local = path.join(f.root, "Local"), programFiles = path.join(f.root, "Program Files");
  const adapter = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs");
  await mkdir(path.dirname(adapter), { recursive: true }); await writeFile(adapter, "Synthetic adapter");
  const context = { ...f.context, serverPath: adapter, goalControl: {
    executablePath: path.join(local, "OpenAI/Codex/bin/0000000000000000/codex.exe"), homeDirectory: home,
  } };
  const executablePath = path.join(programFiles, "WindowsApps/OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0/app/resources/codex.exe");
  let running = [], scans = 0;
  Object.assign(f.deps, { env: { LOCALAPPDATA: local, ProgramFiles: programFiles }, platform: "win32",
    readRunning: async () => { scans++; return running; } });
  await configureDesktopWake(f.root, { ...f.input, enabled: false, expectedRevision: (await f.state()).revision }, { context });
  await f.configure(true, { maxMinutes: 0 });
  const retained = [];
  for (const index of [1, 2]) {
    const project = `old-runtime-${index}`, agentId = "old-desktop", executablePath = path.join(home, `old-runtime-${index}.exe`);
    await writeFile(executablePath, "Synthetic retained runtime");
    await registerAgent(f.root, { project, agentId, runtime: "desktop", agentType: "codex" });
    await configureDesktopWake(f.root, { project, agentId, enabled: false, expectedRevision: 0 }, { context: {
      ...context, threadId: `${index + 1}2222222-2222-4222-8222-222222222222`, goalControl: { executablePath, homeDirectory: home },
    } });
    const file = path.join(f.root, ".runtime/desktop-wake", project, `${agentId}.json`);
    retained.push({ file, bytes: await readFile(file) });
  }
  const before = JSON.parse(await readFile(f.file, "utf8")), open = f.deps.openGoalClient;
  f.deps.openGoalClient = async current => {
    if (!await desktopGoalControlAvailable(current.goalControl)) throw new Error("SYNTHETIC_RUNTIME_MISSING");
    assert.equal(current.goalControl.executablePath, executablePath); return open(current);
  };
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "retry-limit-429", status: "failed", error: {
    message: "exceeded retry limit, last status: 429 Too Many Requests, request id: SYNTHETIC_REQUEST",
  } }] });
  assert.equal((await f.pump()).recovery.code, "desktop_goal_unavailable"); assert.deepEqual(f.sends, []);
  await mkdir(path.dirname(executablePath), { recursive: true }); await writeFile(executablePath, "Synthetic runtime; never executed");
  running = [executablePath]; f.advance(15);
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.sends, ["继续"]); assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
  const saved = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(saved.context, { ...context, goalControl: { executablePath, homeDirectory: home } });
  assert.equal(saved.revision, before.revision); assert.deepEqual(saved.deliveries, before.deliveries);
  for (const key of ["enabled", "intervalSeconds", "maxMinutes", "resumeGoal", "settingsSource", "retryableErrors"])
    assert.deepEqual(saved.recovery[key], before.recovery[key]);
  const repairedScans = scans; await f.pump(); assert.equal(scans, repairedScans); assert.equal(f.sends.length, 1);
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "generic-503", status: "failed", error: {
    message: "unexpected status 503 Service Unavailable: Service temporarily unavailable",
  } }] });
  f.advance(1); assert.equal((await f.pump()).recovery.code, "desktop_other_failure");
  assert.equal(f.sends.length, 1); assert.equal(scans, repairedScans);
  for (const entry of retained) assert.deepEqual(await readFile(entry.file), entry.bytes);
});

function desktopFailure(f, message = "HTTP 429: PRIVATE_UPSTREAM_BODY") {
  const completedAt = Math.floor(f.time / 1000);
  f.thread.latestTurn = latestTurnEvidence({ turns: [{ id: "failed-0", status: "failed", completedAt, error: { message } }] });
  return completedAt;
}

test("a composer stop that pauses a Goal after a 429 holds the stale failed turn, even without interrupted", async t => {
  for (const state of ["idle", "notLoaded", "systemError"]) await t.test(state, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), "active");
    const failedAt = desktopFailure(f);
    await f.configure();
    if (state === "notLoaded") {
      // Older projections omit completedAt; the same failure was already visible while busy.
      delete f.thread.latestTurn.completedAt;
      f.thread.state = "active";
      assert.equal((await f.pump()).recovery.state, "running");
    }
    f.advance(2); f.thread.state = state;
    Object.assign(f.goal, { status: "paused", updatedAt: state === "systemError" ? f.time : failedAt + 2 });
    const { recovery } = await f.pump();
    assert.equal(recovery.code, "desktop_interrupted"); assert.equal(recovery.state, "waiting_for_user");
    assert.equal(recovery.enabled, true); assert.equal(recovery.attempts, 0); assert.equal(recovery.nextAttemptAt, null);
    assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, []);
    assert.doesNotMatch(JSON.stringify(recovery), /synthetic-goal|PRIVATE_/);
    await failedRecoveryPoll(f); f.advance(60); f.goal.status = "active";
    assert.equal((await f.pump()).recovery.code, "desktop_interrupted", "a reconnect cannot release this turn");
    assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, []);
    f.nextFailure("later-user-turn"); await f.pump(); assert.deepEqual(f.sends, ["继续"]);
  });
});

test("a Goal paused during confirmation wins over the unchanged 429 even within one second", async t => {
  const f = withGoal(await fixture(t, { defaultGoal: true }), "active");
  f.goal.updatedAt = desktopFailure(f);
  await f.configure();
  f.onRead = () => { if (f.goalCalls.includes("read")) f.goal.status = "paused"; };
  assert.equal((await f.pump()).recovery.code, "desktop_interrupted");
  f.advance(5); await f.pump();
  assert.deepEqual(f.sends, []); assert.ok(!f.goalCalls.includes("resume"));
  f.onRead = null;
  const manual = await f.configure(true, { continueNow: true });
  assert.equal(manual.continuation.goalResumed, true); assert.deepEqual(f.sends, ["继续"]);
});

test("an unavailable or replaced active Goal at final confirmation never falls through to sending", async t => {
  for (const change of ["unavailable", "replacement", "deleted"]) await t.test(change, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), "active");
    await f.configure();
    let reads = 0;
    f.onGoalRead = () => {
      if (++reads !== 2) return;
      if (change === "unavailable") f.failGoalRead = true;
      else if (change === "deleted") f.goal = null;
      else f.goal.identity = "different-goal";
    };
    const { recovery } = await f.pump();
    assert.equal(recovery.code, change === "unavailable" ? "desktop_goal_unavailable" : "desktop_goal_changed");
    assert.equal(recovery.attempts, 0); assert.deepEqual(f.sends, []);
    f.advance(3); await f.pump(); assert.equal(reads, 2);
  });
});

test("unattended Goal failures still retry once; idle and Goal accounting alone are not stops", async t => {
  for (const [status, offset, state, message] of [
    ["active", 2, "idle", "HTTP 429"], ["active", 0, "notLoaded", "rate limit exceeded"],
    ["paused", 0, "idle", "HTTP 429"], ["paused", -1, "systemError", "HTTP 429"],
    ["blocked", 2, "idle", "stream disconnected before completion: stream closed before response.completed"],
    ["active", 2, "systemError", "HTTP 503: Service temporarily unavailable, please retry later"],
  ]) await t.test([status, offset, state].join("/"), async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), status);
    f.goal.updatedAt = desktopFailure(f, message) + offset; f.thread.state = state;
    f.advance(3); await f.configure(); await f.pump(); f.advance(3); await f.pump();
    assert.deepEqual(f.sends, ["继续"]);
    assert.equal(f.goalCalls.includes("resume"), status !== "active");
  });
});

test("a same-turn interruption at a native recheck survives a stale 429 on the next poll, with or without Goal", async t => {
  for (const [goal, stopRead, state = "idle"] of [
    [false, 1], [false, 2], [true, 1, "active"], [true, 1, "systemError"], [true, 2], [true, 3], [true, 4],
  ]) await t.test([goal, stopRead, state].join("/"), async t => {
    const f = withGoal(await fixture(t, { defaultGoal: goal }), goal ? "active" : null);
    await f.configure();
    let reads = 0;
    f.onRead = () => {
      if (++reads !== stopRead) return;
      f.thread.state = state; f.thread.latestTurn.status = "interrupted";
    };
    const first = await f.pump();
    f.thread.state = "idle"; f.nextFailure("failed-0"); f.advance(3);
    const later = await f.pump();
    assert.deepEqual(f.sends, []); assert.ok(!f.goalCalls.includes("resume"));
    assert.equal(first.recovery.code, "desktop_interrupted"); assert.equal(later.recovery.code, "desktop_interrupted");
    if (!goal) assert.deepEqual(f.goalCalls, []);
  });
});

test("paused Goals resume before a single continuation with a durable failure receipt", async t => {
  const f = withGoal(await fixture(t));
  await f.configure(true, { resumeGoal: true, maxMinutes: 0 });
  await Promise.all([f.pump(), f.pump()]);
  assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
  assert.deepEqual(f.sends, ["继续"]);
  const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
  assert.deepEqual(receipt, { turnId: "failed-0", state: "sent", at: new Date(f.time).toISOString(), goalAction: "resumed" });
  assert.equal(f.goalResumeOptions.deadlineAt, undefined);
  f.advance(3); await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
  assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"], "restart and the same turn never repeat Goal activation");
  assert.equal(f.sends.length, 1);
  assert.doesNotMatch(JSON.stringify(await f.state()), /synthetic-goal|identity|goalAction/);
});

test("active or absent Goals need no mutation and disabling the feature leaves legacy recovery intact", async t => {
  for (const status of ["active", null]) await t.test(String(status), async t => {
    const f = withGoal(await fixture(t), status);
    await f.configure(true, { resumeGoal: true }); await f.pump(); f.advance(3); await f.pump();
    assert.deepEqual(f.goalCalls, status ? ["open", "read", "read", "close"] : ["open", "read", "close"]);
    assert.deepEqual(f.sends, ["继续"]);
    const receipt = JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt;
    assert.equal(receipt.goalAction, status ? "already_active" : "no_goal");
  });
  const f = withGoal(await fixture(t));
  await f.configure(); await f.pump(); f.advance(3); await f.pump();
  assert.deepEqual(f.goalCalls, []); assert.deepEqual(f.sends, ["继续"]);
});

test("the default guard checks Goals created later without reopening, and an opt-out survives toggles", async t => {
  for (const goalStatus of ["paused", "blocked"]) await t.test(goalStatus, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }), null);
    assert.equal((await f.state()).recovery.resumeGoal, true);
    await f.configure(true, { maxMinutes: 0 });
    const revision = (await f.state()).revision;
    assert.deepEqual(f.goalCalls, [], "configuration does not require or create a Goal");
    await f.pump(); f.advance(3); await f.pump();
    assert.deepEqual(f.goalCalls, ["open", "read", "close"]);
    assert.deepEqual(f.sends, ["继续"]);
    assert.equal(f.goal, null);
    f.thread.latestTurn = { id: "ordinary-success", status: "completed", failureKind: null };
    await f.pump();
    f.goal = { status: goalStatus, identity: "synthetic-goal", updatedAt: 300, tokenBudget: null, tokensUsed: 17, timeUsedSeconds: 2 };
    f.nextFailure("failure-after-goal-created");
    await f.pump(); f.advance(3); await f.pump();
    assert.deepEqual(f.goalCalls, ["open", "read", "close", "open", "read", "resume", "close"]);
    assert.deepEqual(f.sends, ["继续", "继续"]);
    assert.equal((await f.state()).revision, revision, "adding a Goal needs no guard reconfiguration");
    await f.configure(true, { resumeGoal: false });
    await f.configure(false); await f.configure();
    assert.equal((await f.state()).recovery.resumeGoal, false);
    f.nextFailure("ordinary-recovery-after-opt-out");
    f.advance(3); await f.pump(); f.advance(3); await f.pump();
    assert.equal(f.sends.length, 3);
    assert.equal(f.goalCalls.length, 7, "an unchecked option does not read or mutate Goal metadata");
  });
});

test("incomplete streams share Goal restoration, durable deduplication and the finite failure deadline", async t => {
  for (const state of ["idle", "systemError"]) await t.test(state, async t => {
    const f = withGoal(await fixture(t));
    Object.assign(f.thread, { state, latestTurn: { id: "stream-1", status: "failed", failureKind: "stream_disconnected" } });
    await f.configure(true, { resumeGoal: true, maxMinutes: 1 });
    assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
    const startedAt = (await f.state()).recovery.startedAt;
    f.advance(3); await Promise.all([f.pump(), f.pump()]);
    assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
    assert.deepEqual(f.sends, ["继续"]);
    f.advance(3); await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
    assert.equal(f.sends.length, 1, "restarting the observer cannot replay a failed stream");
    f.goal.status = "active"; f.nextFailure("rate-limit-after-stream");
    await f.pump(); assert.equal(f.sends.length, 2);
    assert.equal((await f.state()).recovery.startedAt, startedAt, "changing recoverable error kinds does not reset the deadline");
    f.thread.latestTurn = { id: "stream-2", status: "failed", failureKind: "stream_disconnected" };
    f.advance(54);
    assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
    assert.equal((await f.state()).recovery.enabled, true); assert.equal(f.sends.length, 2);
  });
});

test("stream restoration rechecks attention, completion and quota before acting", async t => {
  for (const patch of [{ needsAttention: true }, { archived: true }, { state: "active" },
    { latestTurn: { id: "stream-1", status: "interrupted", failureKind: "stream_disconnected" } },
    { latestTurn: { id: "stream-1", status: "completed", failureKind: "stream_disconnected" } },
    { latestTurn: { id: "stream-1", status: "failed", failureKind: "quota_exhausted" } }]) {
    const f = withGoal(await fixture(t));
    f.thread.latestTurn = { id: "stream-1", status: "failed", failureKind: "stream_disconnected" };
    await f.configure(true, { resumeGoal: true });
    f.onGoalRead = () => Object.assign(f.thread, patch);
    await f.pump(); assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, []);
  }
  const f = withGoal(await fixture(t));
  f.thread.latestTurn = { id: "stream-1", status: "failed", failureKind: "stream_disconnected" };
  await f.configure(true, { resumeGoal: true });
  f.onGoalResume = () => { f.thread.latestTurn = { id: "resumed-work", status: "inProgress", failureKind: null }; };
  await f.pump(); assert.deepEqual(f.sends, []);
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt.state, "goal_resumed");
});

test("the existing guard switch stops both operations and preserves the saved opt-in", async t => {
  const f = withGoal(await fixture(t));
  await f.configure(true, { resumeGoal: true, maxMinutes: 0 });
  await f.configure(false); f.advance(10000); await f.pump();
  assert.deepEqual(f.goalCalls, []); assert.deepEqual(f.sends, []);
  assert.equal((await f.state()).recovery.resumeGoal, true);
  await f.configure(); await f.pump(); f.advance(3); await f.pump();
  assert.equal((await f.state()).recovery.maxMinutes, 0);
  assert.deepEqual(f.sends, ["继续"]);
  await f.configure(false); f.nextFailure("later-429"); f.advance(10000);
  const calls = [...f.goalCalls]; await f.pump();
  assert.deepEqual(f.goalCalls, calls); assert.equal(f.sends.length, 1);
});

test("complete and limited Goals never resume or receive Continue", async t => {
  for (const status of ["complete", "usageLimited", "budgetLimited", "exhausted-paused", "exhausted-blocked", "exhausted-active"]) await t.test(status, async t => {
    const f = withGoal(await fixture(t), status.replace("exhausted-", ""));
    if (status.startsWith("exhausted-")) Object.assign(f.goal, { tokenBudget: 123, tokensUsed: 123 });
    await f.configure(true, { resumeGoal: true }); await f.pump(); f.advance(3);
    assert.equal((await f.pump()).recovery.code, "desktop_goal_inactive");
    assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, []);
    assert.equal((await f.state()).recovery.attempts, 0);
  });
});

test("blocked Goal recovery requires an eligible latest error and remains deduplicated", async t => {
  for (const failureKind of ["rate_limit", "stream_disconnected", "quota_exhausted", "other"]) await t.test(failureKind, async t => {
    const f = withGoal(await fixture(t), "blocked");
    f.thread.latestTurn.failureKind = failureKind;
    await f.configure(true, { resumeGoal: true, maxMinutes: 0 }); await f.pump(); f.advance(3);
    await Promise.all([f.pump(), f.pump()]);
    const eligible = ["rate_limit", "stream_disconnected"].includes(failureKind);
    assert.deepEqual(f.goalCalls, eligible ? ["open", "read", "resume", "close"] : []);
    assert.deepEqual(f.sends, eligible ? ["继续"] : []);
    await f.configure(false); f.nextFailure("later-error"); f.advance(60); await f.pump();
    assert.equal(f.sends.length, eligible ? 1 : 0);
  });
});

test("legacy inactive holds require explicit rearming before Goal rechecks", async t => {
  for (const status of ["blocked", "complete", "usageLimited", "budgetLimited"]) await t.test(status, async t => {
    const f = withGoal(await fixture(t), status);
    await f.configure(true, { resumeGoal: true, maxMinutes: 1 });
    const record = JSON.parse(await readFile(f.file, "utf8"));
    Object.assign(record.recovery, { state: "waiting_for_user", code: "desktop_goal_inactive", heldTurnId: "failed-0",
      goalHold: { turnId: "failed-0", code: "desktop_goal_inactive" },
      startedAt: new Date(f.time - 3000).toISOString(), nextAttemptAt: new Date(f.time).toISOString() });
    await writeFile(f.file, JSON.stringify(record));
    await f.pump();
    assert.deepEqual(f.sends, []); assert.deepEqual(f.goalCalls, []);
    await f.configure(false); await f.configure(true); await f.pump();
    const restartedAt = (await f.state()).recovery.startedAt;
    const calls = [...f.goalCalls];
    assert.deepEqual(f.sends, status === "blocked" ? ["继续"] : []);
    if (status !== "blocked") {
      assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.goalHold.goalStatus, status);
      assert.equal((await f.state()).recovery.code, "desktop_goal_inactive");
    }
    f.advance(3); await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
    assert.deepEqual(f.goalCalls, calls, "the same held or delivered turn does not reopen metadata processes");
    assert.equal(f.sends.length, status === "blocked" ? 1 : 0);
    if (status === "blocked") {
      f.goal.status = "active";
      f.thread.latestTurn = { id: "stream-after-legacy-hold", status: "failed", failureKind: "stream_disconnected" };
      await f.pump();
      assert.equal(f.sends.length, 2);
      assert.equal((await f.state()).recovery.startedAt, restartedAt, "automatic recovery cannot reset the explicitly rearmed episode");
      f.advance(57); f.nextFailure("expired-after-migration");
      assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
      assert.equal(f.sends.length, 2);
    }
  });
});

test("a stream formerly held as another error stays stopped until explicit rearming", async t => {
  for (const resumeGoal of [false, true]) await t.test(String(resumeGoal), async t => {
    const f = withGoal(await fixture(t), "blocked");
    f.thread.latestTurn.failureKind = "stream_disconnected";
    await f.configure(true, { resumeGoal, maxMinutes: 1 });
    const record = JSON.parse(await readFile(f.file, "utf8"));
    Object.assign(record.recovery, { state: "waiting_for_user", code: "desktop_other_failure", heldTurnId: "failed-0",
      startedAt: new Date(f.time - 3000).toISOString(), nextAttemptAt: new Date(f.time).toISOString() });
    await writeFile(f.file, JSON.stringify(record));
    await f.pump(); assert.deepEqual(f.sends, []); assert.deepEqual(f.goalCalls, []);
    assert.equal((await f.state()).recovery.startedAt, record.recovery.startedAt);
    await f.configure(false); await f.configure(true);
    await f.pump(); assert.deepEqual(f.sends, ["继续"]);
    const restartedAt = (await f.state()).recovery.startedAt;
    assert.deepEqual(f.goalCalls, resumeGoal ? ["open", "read", "resume", "close"] : []);
    f.goal.status = "active"; f.nextFailure("automatic-429"); f.advance(3);
    await f.pump(); assert.equal(f.sends.length, 2);
    assert.equal((await f.state()).recovery.startedAt, restartedAt);
    f.nextFailure("expired-429"); f.advance(57);
    assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
    assert.equal(f.sends.length, 2);
  });
});

test("402, interruption, attention, archive, running and unknown states do not inspect or restore Goals", async t => {
  for (const patch of [{ latestTurn: { id: "quota", status: "failed", failureKind: "quota_exhausted" } },
    { latestTurn: { id: "stop", status: "interrupted" } }, { needsAttention: true }, { archived: true },
    { state: "active" }, { latestTurn: null }, { latestTurn: { id: "other", status: "failed", failureKind: "other" } }]) {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
    Object.assign(f.thread, patch); await f.pump(); f.advance(3); await f.pump();
    assert.deepEqual(f.goalCalls, []); assert.deepEqual(f.sends, []);
  }
});

test("a Goal hold survives restart and connection errors until explicit continuation", async t => {
  const f = withGoal(await fixture(t), "complete");
  await f.configure(true, { resumeGoal: true, maxMinutes: 1 }); await f.pump(); f.advance(3);
  assert.equal((await f.pump()).recovery.code, "desktop_goal_inactive");
  const calls = [...f.goalCalls];
  await failedRecoveryPoll(f); f.advance(3600);
  f.goal.status = "paused";
  const held = await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
  assert.equal(held.recovery.code, "desktop_goal_inactive"); assert.equal(held.recovery.enabled, true);
  assert.deepEqual(f.goalCalls, calls); assert.deepEqual(f.sends, []);
  f.nextFailure("user-new-turn");
  assert.equal((await f.pump()).recovery.state, "waiting_for_turn");
  f.advance(3); await f.pump(); assert.deepEqual(f.sends, ["继续"]);
  f.nextFailure("later-inactive"); f.advance(3); f.goal.status = "complete"; await f.pump();
  await f.configure(false); await f.configure(); f.goal.status = "paused";
  await f.pump(); f.advance(3); await f.pump(); assert.deepEqual(f.sends, ["继续", "继续"]);
});

test("activity changing while Goal metadata is read cancels restoration", async t => {
  for (const patch of [{ latestTurn: { id: "stop", status: "interrupted" } }, { archived: true }, { needsAttention: true },
    { latestTurn: { id: "new-429", status: "failed", failureKind: "rate_limit" } }]) {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
    f.onGoalRead = () => Object.assign(f.thread, patch);
    await f.pump(); assert.deepEqual(f.goalCalls, ["open", "read", "close"]); assert.deepEqual(f.sends, []);
  }
});

test("Goal activation that already advances, stops or requests attention never also sends Continue", async t => {
  for (const patch of [{ state: "active" }, { latestTurn: { id: "automatic", status: "inProgress" } },
    { latestTurn: { id: "stop", status: "interrupted" } }, { archived: true }, { needsAttention: true }]) {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
    f.onGoalResume = () => Object.assign(f.thread, patch);
    await f.pump(); assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]); assert.deepEqual(f.sends, []);
    assert.equal(JSON.parse(await readFile(f.file, "utf8")).recovery.lastAttempt.state, "goal_resumed");
    await f.pump(); assert.deepEqual(f.sends, []);
  }
});

test("a metadata failure holds without sending and backs off local process creation", async t => {
  const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
  f.failGoalRead = true;
  const held = await f.pump(); assert.equal(held.recovery.code, "desktop_goal_unavailable");
  assert.deepEqual(f.sends, []); assert.equal(held.recovery.attempts, 0);
  assert.doesNotMatch(JSON.stringify(held), /SYNTHETIC_PRIVATE/);
  f.advance(3); await f.pump(); assert.deepEqual(f.goalCalls, ["open", "read", "close"]);
  f.failGoalRead = false; f.advance(12); await f.pump(); assert.deepEqual(f.sends, ["继续"]);
});

test("a changed Goal or unknown mutation receipt never replays the same failure", async t => {
  for (const mode of ["changed", "limited", "uncertain", "crash", "send-uncertain"]) await t.test(mode, async t => {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
    if (mode === "crash") {
      const record = JSON.parse(await readFile(f.file, "utf8"));
      record.recovery.lastAttempt = { turnId: "failed-0", state: "sending", goalAction: "pending", at: new Date(f.time).toISOString() };
      await writeFile(f.file, JSON.stringify(record));
    } else if (mode === "uncertain") f.failGoalResume = true;
    else if (mode === "send-uncertain") f.failSend = true;
    else f.goalResumeResult = mode;
    const held = await f.pump();
    assert.equal(held.recovery.code, ["changed", "limited"].includes(mode) ? "desktop_goal_changed" : "desktop_delivery_unconfirmed");
    const calls = [...f.goalCalls]; f.advance(3); await deliverDesktopRecovery(f.root, f.input, { ...f.deps });
    assert.deepEqual(f.goalCalls, calls); assert.equal(f.sends.length, mode === "send-uncertain" ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(held), /SYNTHETIC_PRIVATE/);
  });
});

test("slow Goal operations respect the finite deadline and the interval begins at the actual send", async t => {
  for (const phase of ["read", "resume", "after-resume"]) await t.test(phase, async t => {
    const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true, maxMinutes: 1 });
    const deadline = f.time + 60000;
    if (phase === "read") f.onGoalRead = () => f.advance(60);
    else if (phase === "resume") f.goalResumeResult = "expired";
    else f.onGoalResume = () => f.advance(60);
    assert.equal((await f.pump()).recovery.code, "desktop_rate_limit_limit");
    assert.equal((await f.state()).recovery.enabled, true); assert.deepEqual(f.sends, []);
    if (phase === "read") assert.ok(!f.goalCalls.includes("resume"));
    else assert.equal(f.goalResumeOptions.deadlineAt, deadline);
  });
  const f = withGoal(await fixture(t)); await f.configure(true, { resumeGoal: true });
  f.onGoalResume = () => f.advance(5);
  await f.pump();
  assert.equal(Date.parse((await f.state()).recovery.lastSentAt), f.time);
  assert.equal(Date.parse((await f.state()).recovery.nextAttemptAt), f.time + 1000);
  f.onGoalResume = null; f.nextFailure("next-429"); f.advance(0.5); await f.pump(); assert.equal(f.sends.length, 1);
  f.advance(0.5); await f.pump(); assert.equal(f.sends.length, 2);
});

test("an explicit reconnect repairs the guard and continues a held turn once, then keeps watching", async t => {
  const f = await fixture(t);
  await f.configure(true, { intervalSeconds: 9, maxMinutes: 0 });
  f.thread.latestTurn.failureKind = "quota_exhausted";
  await f.pump(); assert.equal((await f.state()).recovery.state, "waiting_for_user");
  await f.configure(false);
  let connections = 0;
  const connect = f.deps.connectApp;
  f.deps.connectApp = async (context, options) => { connections++; assert.equal(options.scanBackoffMs, 0); return connect(context); };
  const result = await f.configure(true, { continueNow: true });
  assert.equal(connections, 2); assert.equal(result.continuation.sent, true);
  assert.equal(result.recovery.enabled, true); assert.equal(result.recovery.intervalSeconds, 9);
  assert.equal(result.recovery.maxMinutes, 0); assert.equal(result.recovery.resumeGoal, false);
  assert.deepEqual(f.sends, ["继续"]);
  f.deps.connectApp = connect;
  await f.pump(); assert.equal(f.sends.length, 1, "the same held turn must not be sent again");
  f.nextFailure("later-429"); f.advance(9); await f.pump();
  assert.deepEqual(f.sends, ["继续", "继续"], "subsequent recoverable failures remain guarded");
  f.thread.latestTurn = { id: "later-402", status: "failed", failureKind: "quota_exhausted" };
  f.advance(9); await f.pump(); assert.equal(f.sends.length, 2, "manual reconnection does not allow automatic 402 retries");
});

test("manual reconnect preserves its receipt while an old completed turn is still visible", async t => {
  const f = await fixture(t); f.thread.latestTurn = { id: "finished-turn", status: "completed", failureKind: null };
  const revision = (await f.state()).revision;
  const input = { ...f.input, enabled: true, expectedRevision: revision, continueNow: true };
  const results = await Promise.allSettled([configureDesktopRecovery(f.root, input, f.deps), configureDesktopRecovery(f.root, input, f.deps)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "desktop_wake_revision_conflict");
  await f.pump(); await f.pump();
  assert.equal((await f.state()).recovery.state, "waiting_for_turn");
  const repeat = await f.configure(true, { continueNow: true });
  assert.equal(repeat.continuation.sent, false); assert.equal(repeat.continuation.state, "waiting_for_turn");
  assert.deepEqual(f.sends, ["继续"]);
});

test("manual reconnect restores a paused Goal but never sends a second prompt when it already starts work", async t => {
  for (const startsWork of [false, true]) await t.test(String(startsWork), async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }));
    f.thread.latestTurn = { id: "manually-stopped", status: "interrupted", failureKind: null };
    const before = structuredClone(f.goal);
    f.onGoalResume = () => { f.goal.status = "active"; if (startsWork) f.thread.state = "active"; };
    const result = await f.configure(true, { continueNow: true, maxMinutes: 0 });
    assert.deepEqual(f.goalCalls, ["open", "read", "resume", "close"]);
    assert.deepEqual(f.goal, { ...before, status: "active" });
    assert.equal(result.continuation.goalResumed, true);
    assert.deepEqual(f.sends, startsWork ? [] : ["继续"]);
  });
});

test("manual Goal restoration retains attention, archive, deadline and uncertain-send outcomes", async t => {
  for (const scenario of ["attention", "archived", "deadline", "uncertain-send"]) await t.test(scenario, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }));
    f.onGoalResume = () => {
      if (scenario === "attention") f.thread.needsAttention = true;
      if (scenario === "archived") f.thread.archived = true;
      if (scenario === "deadline") f.advance(61);
    };
    if (scenario === "uncertain-send") f.failSend = true;
    const result = await f.configure(true, { continueNow: true, maxMinutes: 1 });
    const code = { attention: "desktop_attention_required", archived: "desktop_archived",
      deadline: "desktop_rate_limit_limit", "uncertain-send": "desktop_delivery_unconfirmed" }[scenario];
    assert.equal(result.continuation.goalResumed, true, "the Goal change remains a separately reported fact");
    assert.equal(result.continuation.sent, false); assert.equal(result.continuation.code, code);
    assert.equal(result.recovery.enabled, ["attention", "deadline"].includes(scenario));
    assert.deepEqual(f.sends, scenario === "uncertain-send" ? ["继续"] : []);
    if (scenario === "uncertain-send") {
      const again = await f.configure(true, { continueNow: true });
      assert.equal(again.continuation.code, code); assert.equal(f.sends.length, 1);
      assert.equal(f.goalCalls.filter(call => call === "resume").length, 1);
    }
  });
});

test("manual reconnect respects live activity, attention, Goal limits and uncertain delivery", async t => {
  for (const scenario of ["running", "inProgress", "attention", "complete", "budgetLimited", "uncertain", "goal-unavailable"]) await t.test(scenario, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }));
    if (scenario === "running") f.thread.state = "active";
    if (scenario === "inProgress") f.thread.latestTurn.status = "inProgress";
    if (scenario === "attention") f.thread.needsAttention = true;
    if (["complete", "budgetLimited"].includes(scenario)) f.goal.status = scenario;
    if (scenario === "goal-unavailable") f.failGoalRead = true;
    if (scenario === "uncertain") { const record = JSON.parse(await readFile(f.file, "utf8"));
      record.recovery.lastAttempt = { turnId: "failed-0", state: "uncertain", at: new Date(f.time).toISOString() };
      await writeFile(f.file, JSON.stringify(record)); }
    const result = await f.configure(true, { continueNow: true });
    assert.deepEqual(f.sends, []); assert.ok(!f.goalCalls.includes("resume"));
    if (["running", "inProgress"].includes(scenario)) assert.equal(result.continuation.state, "running");
    if (scenario === "uncertain") assert.equal(result.continuation.code, "desktop_delivery_unconfirmed");
    if (scenario === "goal-unavailable") assert.equal(result.continuation.code, "desktop_goal_unavailable");
  });
});

test("a turn change during reconnect or Goal reading cancels the one-off continuation", async t => {
  for (const phase of ["reconnect", "goal-read"]) await t.test(phase, async t => {
    const f = withGoal(await fixture(t, { defaultGoal: true }));
    if (phase === "reconnect") f.onRead = () => { if (f.reads === 2) f.nextFailure("different-turn"); };
    else f.onGoalRead = () => { f.thread.latestTurn.status = "interrupted"; };
    const result = await f.configure(true, { continueNow: true });
    assert.equal(result.continuation.code, "desktop_continuation_changed");
    assert.deepEqual(f.sends, []); assert.ok(!f.goalCalls.includes("resume"));
  });
});

test("invalid reconnect inputs fail before touching a binding", async t => {
  const f = await fixture(t), before = await readFile(f.file);
  for (const input of [{ enabled: false, continueNow: true }, { continueNow: "true" }])
    await assert.rejects(f.configure(true, input), { code: "invalid_desktop_recovery_request" });
  assert.deepEqual(await readFile(f.file), before); assert.deepEqual(f.sends, []);
});
