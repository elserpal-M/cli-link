import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { antigravityAppClient, connectAntigravityApp, configureAntigravityApp, configureAntigravityAppChat, configureAntigravityAppSettings, getAntigravityAppConnection, readAntigravityAppSettings, readAntigravityTranscriptUsage, observeAntigravityAppHook,
  deliverAntigravityAppHook, deliverAntigravityAppInbox, workDeletionAppBlockers,
  tickAntigravityApp, tickAntigravityAppRecentChat, listAntigravityAppConnections, listAntigravityAppRecentChats, saveAntigravityAppCatalog, readAntigravityAppCatalog, disconnectAntigravityApp, refreshAntigravityAppIntegration, installAntigravityAppService } from "../src/antigravity-app.mjs";
import { createAntigravityAppService } from "../src/antigravity-app-service.mjs";
import { registerAgent, sendMessage, readMessages, readWorkflowSnapshot, withProjectLock, createTask, getTask } from "../src/workflow.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { listRecoverySessions, configureRecoverySessions } from "../src/recovery-guard.mjs";
import { readGuardIncidents } from "../src/guard-incidents.mjs";
import { normalizeRecoveryRules } from "../src/recovery-rules.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";

test("App default and window rules cancel pending work and preserve uncertain delivery", async () => {
  const f = await fixture(), all = normalizeRecoveryRules();
  await transient(f); f.advance(1000);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: { builtin: [], custom: [] } } });
  assert.equal((await f.tick()).code, "recovery_rule_disabled"); assert.equal(f.sends.length, 0);
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, errorRules: all }, f.deps);
  await transient(f, { executionNum: 2 }); f.advance(1000);
  f.execution.failure = classifyFailure("unknown", "HTTP 429 too many requests", all);
  f.client.send = async () => { f.sends.push("one uncertain send"); throw Error("PRIVATE"); };
  assert.equal((await f.tick()).state, "uncertain");
  const before = await f.raw();
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 2, settingsSource: "default" }, f.deps);
  assert.equal((await f.tick()).state, "uncertain"); assert.equal(f.sends.length, 1);
  assert.deepEqual((await f.raw()).delivery, before.delivery);
});

test("App custom rules use native failed metadata and refresh defaults before the final send", async () => {
  const f = await fixture(), rules = normalizeRecoveryRules(undefined, ["temporary pool busy"]);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: rules } });
  await transient(f, { error: "temporary pool busy" }); f.advance(1000);
  f.client.readExecution = async (_id, selected) => ({ executionId: f.execution.executionId, reason: "ERROR",
    failure: classifyFailure("unknown", "temporary pool busy", selected) });
  let reads = 0;
  f.client.readConversation = async () => {
    if (++reads === 3) await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false,
      errorRules: { builtin: [], custom: [{ text: "temporary pool busy", enabled: false }] } } });
    return { ...f.native };
  };
  assert.equal((await f.tick()).code, "recovery_rule_disabled"); assert.equal(f.sends.length, 0);
});

async function fixture(input = {}) {
  const directory = await temporaryDirectory("app-service-");
  const root = path.join(directory, "store"); await mkdir(root);
  const conversationId = randomUUID(), project = "app", agentId = "agy-app-" + conversationId;
  const native = { id: conversationId, title: "Synthetic App", runState: "RUN_STATE_IDLE", updateTime: "2026-11-29T00:00:00Z", archived: false };
  let now = Date.parse(native.updateTime), reads = 0;
  const execution = { executionId: randomUUID(), reason: "NO_TOOL_CALL", failure: null }, sends = [];
  const client = { readConversation: async () => { reads++; return { ...native }; }, readExecution: async () => ({ ...execution }),
    send: async (id, text) => { sends.push({ id, text }); } };
  const deps = { client, now: () => now, env: { ANTIGRAVITY_CONVERSATION_ID: conversationId }, configurationDirectory: path.join(directory, "config") };
  const identity = { project, conversationId };
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  await connectAntigravityApp(root, { ...identity, enabled: true, autoWake: true, recover: true, expectedRevision: 0, ...input }, deps);
  const file = path.join(root, ".runtime/antigravity-app", project, agentId + ".json");
  return { directory, root, project, agentId, identity, native, execution, client, deps, sends, file,
    advance: ms => { now += ms; }, reads: () => reads,
    raw: async () => JSON.parse(await readFile(file, "utf8")),
    tick: extra => tickAntigravityApp(root, identity, { ...deps, ...extra }),
    message: () => sendMessage(root, { project, fromAgentId: "controller", toAgentId: agentId, kind: "question", body: "private fixture body" }),
    hook: (name, event = {}) => observeAntigravityAppHook(root, identity, name, { conversationId, ...event }, deps) };
}

test("turning off global App compaction stops default project bindings", async () => {
  const f = await fixture({ autoWake: false });
  await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 250000, autoCompactAllRecent: true }, f.deps);
  await configureAntigravityAppSettings(f.root, { expectedRevision: 1, autoCompactTokens: null, autoCompactAllRecent: false }, f.deps);
  const usage = { tokens: 300000, compacted: false, stepIndex: 4, observedAt: new Date(f.deps.now()).toISOString() };
  let compacted = 0;
  const client = { ...f.client, resolveModel: async () => "fixture", compact: async () => { compacted++; } };
  assert.equal((await f.tick({ client, readTranscriptUsage: async () => usage })).state, "watching");
  assert.equal(compacted, 0);
});

test("explicit off survives App reconfiguration and reconnect", async () => {
  const f = await fixture({ autoCompactSource: "off" });
  await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 250000, autoCompactAllRecent: true }, f.deps);
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: false }, f.deps);
  await disconnectAntigravityApp(f.root, { ...f.identity, expectedRevision: 2 }, f.deps);
  await connectAntigravityApp(f.root, { ...f.identity, enabled: true, expectedRevision: 3 }, f.deps);
  const usage = { tokens: 300000, compacted: false, stepIndex: 5, observedAt: new Date(f.deps.now()).toISOString() };
  let compacted = 0;
  const client = { ...f.client, resolveModel: async () => "fixture", compact: async () => { compacted++; } };
  assert.equal((await f.tick({ client, readTranscriptUsage: async () => usage })).state, "watching");
  assert.equal((await f.raw()).autoCompactSource, "off");
  assert.equal(compacted, 0);
});

test("recent-chat and multiple project bindings share one automatic compaction attempt", async () => {
  const f = await fixture();
  await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 100000, autoCompactAllRecent: true }, f.deps);
  await connectAntigravityApp(f.root, { project: "second", conversationId: f.identity.conversationId, enabled: true, expectedRevision: 0 }, f.deps);
  const usage = { tokens: 150000, compacted: false, stepIndex: 7, observedAt: new Date(f.deps.now()).toISOString() };
  let compacted = 0;
  const client = { ...f.client, resolveModel: async () => "fixture", compact: async () => { compacted++; } };
  const tickDeps = { ...f.deps, client, readTranscriptUsage: async () => usage };
  assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: f.identity.conversationId }, tickDeps)).state, "compacted");
  await tickAntigravityApp(f.root, f.identity, tickDeps);
  await tickAntigravityApp(f.root, { project: "second", conversationId: f.identity.conversationId }, tickDeps);
  assert.equal(compacted, 1);
});

test("AGY compaction edge cases: offThenJoin, offThenLeave, offGlobal, blankInput, noTimestamp, manualAndBusy, sendingCrash, globalChangeInFlight, unarchive", async () => {
  // 1. blankInput normalizes autoCompactAllRecent to false when threshold is null
  {
    const f = await fixture();
    let sidecarCalls = 0;
    const saved = await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: null, autoCompactAllRecent: true },
      { ...f.deps, onEnableSidecar: async () => { sidecarCalls++; } });
    assert.equal(saved.autoCompactTokens, null);
    assert.equal(saved.autoCompactAllRecent, false);
    assert.equal(sidecarCalls, 0);
  }
  // 2. offThenJoin preserves recent-chat off when joining a project
  {
    const f = await fixture();
    const otherId = randomUUID();
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 250000, autoCompactAllRecent: true }, f.deps);
    await configureAntigravityAppChat(f.root, { conversationId: otherId, expectedRevision: 0, autoCompactSource: "off", autoCompactTokens: null }, f.deps);
    const deps = { ...f.deps, env: { ...f.deps.env, ANTIGRAVITY_CONVERSATION_ID: otherId },
      client: { ...f.client, readConversation: async () => ({ id: otherId, title: "Joined", archived: false, runState: "RUN_STATE_IDLE", updateTime: "2026-12-20T00:00:00Z" }) } };
    const connected = await connectAntigravityApp(f.root, { project: f.identity.project, conversationId: otherId, enabled: true, expectedRevision: 0 }, deps);
    assert.equal(connected.autoCompactSource, "off");
    const detail = await getAntigravityAppConnection(f.root, { project: f.identity.project, conversationId: otherId });
    assert.equal(detail.effectiveAutoCompactTokens, null);
  }
  // 3. offThenLeave persists off into recent-chat config after disconnect
  {
    const f = await fixture({ autoCompactSource: "off" });
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 250000, autoCompactAllRecent: true }, f.deps);
    await disconnectAntigravityApp(f.root, { ...f.identity, expectedRevision: 1 });
    let compacted = 0;
    const usage = { tokens: 350000, compacted: false, stepIndex: 10, observedAt: new Date(f.deps.now()).toISOString() };
    const client = { ...f.client, resolveModel: async () => "fixture", compact: async () => { compacted++; } };
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: f.identity.conversationId }, { ...f.deps, client, readTranscriptUsage: async () => usage })).state, "watching");
    assert.equal(compacted, 0);
  }
  // 4. offGlobal turns off earlier per-chat custom overrides, while a new custom after global off still works
  {
    const f = await fixture();
    const recentId = randomUUID();
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 320000, autoCompactAllRecent: true }, f.deps);
    await configureAntigravityAppChat(f.root, { conversationId: recentId, expectedRevision: 0, autoCompactSource: "custom", autoCompactTokens: 200000 }, f.deps);
    await configureAntigravityAppSettings(f.root, { expectedRevision: 1, autoCompactTokens: null, autoCompactAllRecent: false }, f.deps);
    let compacted = 0;
    const usage = { tokens: 350000, compacted: false, stepIndex: 10, observedAt: new Date(f.deps.now()).toISOString() };
    const client = { ...f.client, readConversation: async () => ({ id: recentId, title: "Custom", archived: false, runState: "RUN_STATE_IDLE", updateTime: "2026-12-20T00:00:00Z" }),
      resolveModel: async () => "fixture", compact: async () => { compacted++; } };
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: recentId }, { ...f.deps, client, readTranscriptUsage: async () => usage })).state, "watching");
    assert.equal(compacted, 0);
    // Explicitly configuring custom AFTER global off still works for that single chat
    await configureAntigravityAppChat(f.root, { conversationId: recentId, expectedRevision: 1, autoCompactSource: "custom", autoCompactTokens: 200000 }, f.deps);
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: recentId }, { ...f.deps, client, readTranscriptUsage: async () => usage })).state, "compacted");
    assert.equal(compacted, 1);
  }
  // 5. noTimestamp fails closed for auto-compaction
  {
    const f = await fixture({ autoWake: false });
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 200000, autoCompactAllRecent: true }, f.deps);
    let compacted = 0;
    const client = { ...f.client, resolveModel: async () => "fixture", compact: async () => { compacted++; } };
    assert.equal((await f.tick({ client, readTranscriptUsage: async () => ({ tokens: 350000, compacted: false, stepIndex: 9, observedAt: null }) })).state, "watching");
    assert.equal(compacted, 0);
  }
  // 6. manualAndBusy: switching chat to off cancels queued pending manual compaction
  {
    const f = await fixture();
    const recentId = randomUUID();
    let runState = "RUN_STATE_RUNNING", compacted = 0;
    const client = { ...f.client, readConversation: async () => ({ id: recentId, title: "Busy", archived: false, runState, updateTime: "2026-12-20T00:00:00Z" }),
      resolveModel: async () => "fixture", compact: async () => { compacted++; } };
    await configureAntigravityAppChat(f.root, { conversationId: recentId, expectedRevision: 0, compactNow: true }, f.deps);
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: recentId }, { ...f.deps, client, readTranscriptUsage: async () => null })).state, "running");
    await configureAntigravityAppChat(f.root, { conversationId: recentId, expectedRevision: 1, autoCompactSource: "off", autoCompactTokens: null }, f.deps);
    runState = "RUN_STATE_IDLE";
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: recentId }, { ...f.deps, client, readTranscriptUsage: async () => null })).state, "watching");
    assert.equal(compacted, 0);
  }
  // 7. sendingCrash recovers once transcript progresses past attemptedStep (and stale same-step degrades to uncertain without double-sending)
  {
    const f = await fixture();
    const recentId = randomUUID();
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 200000, autoCompactAllRecent: true }, f.deps);
    await configureAntigravityAppChat(f.root, { conversationId: recentId, expectedRevision: 0, autoCompactSource: "custom", autoCompactTokens: 200000 }, f.deps);
    const chatFile = path.join(f.root, ".runtime", "antigravity-app", "chats", recentId + ".json");
    const saved = JSON.parse(await readFile(chatFile, "utf8"));
    saved.compaction = { state: "sending", attemptedStep: 1, attemptedAt: "2026-12-19T00:00:00Z" };
    await writeFile(chatFile, JSON.stringify(saved));
    let compacted = 0;
    const client = { ...f.client, readConversation: async () => ({ id: recentId, title: "Crash", archived: false, runState: "RUN_STATE_IDLE", updateTime: "2026-12-20T00:00:00Z" }),
      resolveModel: async () => "fixture", compact: async () => { compacted++; } };
    const usage = { tokens: 350000, compacted: false, stepIndex: 10, lastCheckpointStep: 7, observedAt: new Date(f.deps.now()).toISOString() };
    assert.equal((await tickAntigravityAppRecentChat(f.root, { conversationId: recentId }, { ...f.deps, client, readTranscriptUsage: async () => usage })).state, "compacted");
    assert.equal(compacted, 1);
  }
  // 8. globalChangeInFlight aborts compaction if global is turned off during resolveModel
  {
    const f = await fixture();
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 200000, autoCompactAllRecent: true }, f.deps);
    let compacted = 0;
    const client = { ...f.client,
      resolveModel: async () => {
        await configureAntigravityAppSettings(f.root, { expectedRevision: 1, autoCompactTokens: null, autoCompactAllRecent: false }, f.deps);
        return "fixture";
      },
      compact: async () => { compacted++; } };
    const usage = { tokens: 350000, compacted: false, stepIndex: 10, observedAt: new Date(f.deps.now()).toISOString() };
    assert.equal((await f.tick({ client, readTranscriptUsage: async () => usage })).state, "watching");
    assert.equal(compacted, 0);
  }
});

test("automatic App wake leaves old work unread and accepts a fresh question", async () => {
  const state = await fixture();
  const old = await state.message();
  const task = await createTask(state.root, { project: state.project, taskId: "stale", title: "Past", goal: "Manual review", targetAgentId: state.agentId });
  const before = new Date(state.deps.now() - 86400001).toISOString();
  await withProjectLock(state.root, state.project, snapshot => {
    for (const message of snapshot.messages) message.createdAt = before;
    snapshot.tasks[0].pendingSince = before;
  });
  await state.tick(); assert.equal(state.sends.length, 0);
  const fresh = await state.message(); await state.tick();
  assert.equal(state.sends.length, 1);
  const saved = await state.raw();
  assert.ok(saved.deliveries["message:" + fresh.id]); assert.equal(saved.deliveries["message:" + old.id], undefined);
  assert.equal((await getTask(state.root, state.project, task.id)).status, "pending");
});

async function transient(f, { error = "Error 429, Message: too many requests", executionNum = 1 } = {}) {
  f.execution.executionId = randomUUID(); f.execution.reason = "ERROR";
  f.execution.failure = { error: "rate_limit", recovery: "transient" };
  await f.hook("Stop", { terminationReason: "ERROR", fullyIdle: true, executionNum, error });
}

test("App model tool progress ends the previous failure episode and policy history survives subsequent work", async () => {
  const f = await fixture();
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } });
  await transient(f); f.advance(180000); await f.tick();
  await f.hook("PreInvocation"); await f.hook("PreToolUse");
  assert.equal((await f.raw()).recovery.firstFailureAt, undefined);
  f.advance(3600000); await transient(f, { executionNum: 2 });
  assert.equal((await f.tick()).state, "waiting");
  f.advance(180000); await f.tick(); assert.equal(f.sends.length, 2);
  await f.hook("Stop", { fullyIdle: true, terminationReason: "ERROR", executionNum: 3, error: "cyber policy PRIVATE" });
  await f.hook("PreInvocation"); await f.hook("PreToolUse");
  const records = await readGuardIncidents(f.root, { client: "antigravity-app", windowId: f.identity.conversationId });
  assert.equal(records.records.length, 1); assert.equal(records.records[0].code, "cyber_policy");
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test("App refusals deduplicate without an execution number and remain observed with recovery disabled", async () => {
  const f = await fixture({ autoWake: false, recover: false });
  const failure = { fullyIdle: true, terminationReason: "ERROR", error: "cyber policy PRIVATE" };
  await f.hook("Stop", failure); f.advance(2000); await f.hook("Stop", failure);
  assert.equal((await readGuardIncidents(f.root)).records.length, 1);
  await f.hook("PreInvocation"); await f.hook("PreToolUse"); f.advance(2000); await f.hook("Stop", failure);
  assert.equal((await readGuardIncidents(f.root)).records.length, 2);
  assert.equal((await f.raw()).recovery.state, "stopped"); assert.equal(f.sends.length, 0);
});

test("App refusal still commits a stop when incident storage is unavailable", async () => {
  const f = await fixture();
  await writeFile(path.join(f.root, ".runtime", "guard-incidents"), "synthetic unavailable history");
  await f.hook("Stop", { fullyIdle: true, terminationReason: "ERROR", executionNum: 1, error: "cyber policy PRIVATE" });
  assert.equal((await f.raw()).recovery.state, "stopped"); assert.equal((await f.tick()).state, "watching");
  assert.equal(f.sends.length, 0);
});

test("App structured refusal records its reason without allowing queued mail to restart it", async () => {
  const f = await fixture();
  await f.hook("Stop", { fullyIdle: true, terminationReason: "ERROR", executionNum: 1,
    error: 'Error 429, Message: {"promptFeedback":{"blockReason":"BLOCKLIST","blockReasonMessage":"PRIVATE"}}' });
  await f.message(); await f.tick();
  const records = await readGuardIncidents(f.root);
  assert.equal(records.records.length, 1); assert.equal(records.records[0].reason, "BLOCKLIST");
  assert.equal((await f.raw()).recovery.state, "stopped"); assert.equal(f.sends.length, 0);
  assert.doesNotMatch(JSON.stringify([records, await f.raw()]), /PRIVATE/);
});

test("idle wake sends once into the original chat without claiming or acknowledging work", async () => {
  const f = await fixture(); const message = await f.message();
  const task = await createTask(f.root, { project: f.project, taskId: "small", title: "Small", goal: "Private goal", targetAgentId: f.agentId, replyToAgentId: "controller" });
  assert.equal((await f.tick()).state, "sent"); assert.equal((await f.tick()).state, "empty");
  assert.equal(f.sends.length, 1); assert.equal(f.sends[0].id, f.identity.conversationId);
  assert.doesNotMatch(f.sends[0].text, /private fixture|Private goal/);
  assert.equal((await getTask(f.root, f.project, task.id)).attempts, 0);
  assert.ok((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).some(row => row.id === message.id));
});

test("enabling automatic receipt with skipUnread retains more than one page of old unread mail, while default skips stale (>24h) mail without swallowing recent mail", async () => {
  const f = await fixture({ autoWake: false, recover: false });
  await withProjectLock(f.root, f.project, state => {
    for (let i = 0; i < 125; i++) state.messages.push({ id: "old-" + i, fromAgentId: "controller", toAgentId: f.agentId,
      kind: "question", status: "unread", body: "old private fixture", createdAt: "2026-11-28T00:00:00Z" });
  });
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: true, skipUnread: true }, f.deps);
  assert.equal(Object.values((await f.raw()).deliveries).filter(row => row.state === "historical").length, 125);
  await f.message(); assert.equal((await f.tick()).state, "sent");
  assert.equal(f.sends.length, 1); assert.doesNotMatch(f.sends[0].text, /old-/);
  const snapshot = await readWorkflowSnapshot(f.root, f.project);
  assert.equal(snapshot.messages.filter(row => row.id.startsWith("old-")).length, 125);
});

test("manual cancellation, unknown termination, quota and permission waits never receive idle wake", async () => {
  const f = await fixture(); await f.message();
  for (const reason of ["USER_CANCELED", "MAX_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED", "ERROR", "UNKNOWN", ""]) {
    f.execution.reason = reason; assert.notEqual((await f.tick()).state, "sent");
  }
  f.execution.reason = "NO_TOOL_CALL";
  for (const state of ["RUN_STATE_RUNNING", "RUN_STATE_CANCELLING", "RUN_STATE_WAITING_FOR_USER", "unknown"]) {
    f.native.runState = state; assert.equal((await f.tick()).state, "running");
  }
  assert.equal(f.sends.length, 0);
});

test("transient recovery respects a pending wait and a larger default, then sends once", async () => {
  const f = await fixture();
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } });
  await transient(f); f.advance(179000);
  assert.equal((await f.tick()).state, "waiting");
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 30, resumeGoal: false } });
  assert.equal((await f.tick()).waitMs, 1000); f.advance(1000);
  assert.equal((await f.tick()).state, "sent"); assert.equal(f.sends.length, 1);
  await f.tick(); assert.equal(f.sends.length, 1); assert.equal(f.sends[0].text, "继续");
  const next = await f.raw(); assert.equal(next.recovery.attempts, 1);
  assert.doesNotMatch(JSON.stringify(next), /too many requests/);
});

test("increasing the default delay postpones an existing retry", async () => {
  const f = await fixture(); await transient(f); f.advance(1000);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } });
  assert.equal((await f.tick()).waitMs, 179000); assert.equal(f.sends.length, 0);
});

test("repeated failed turns preserve the failure deadline and duplicate Stop does not extend it", async () => {
  const f = await fixture();
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, settingsSource: "custom", intervalSeconds: 1, maxMinutes: 1 }, f.deps);
  await transient(f); const first = (await f.raw()).recovery;
  f.advance(1000); await f.tick(); await f.hook("PreInvocation");
  await transient(f, { executionNum: 2 });
  const second = (await f.raw()).recovery;
  assert.equal(second.firstFailureAt, first.firstFailureAt);
  f.advance(10000); await f.hook("Stop", { terminationReason: "ERROR", fullyIdle: true, executionNum: 2, error: "Error 429, Message: too many requests" });
  assert.equal((await f.raw()).recovery.nextAttemptAt, second.nextAttemptAt);
  f.advance(50000); assert.equal((await f.tick()).state, "stopped");
  assert.equal((await f.raw()).recovery.code, "recovery_limit_reached"); assert.equal(f.sends.length, 1);
});

test("authentication, exhausted quota, unknown errors and manual stop remain stopped", async () => {
  const f = await fixture(); await f.message();
  for (const [reason, error] of [["ERROR", "Error 401, Message: auth failed"], ["ERROR", "Error 429, Message: insufficient_quota"],
    ["ERROR", "unrecognized private text"], ["USER_CANCELED", ""], ["MAX_TOKEN_BUDGET_EXCEEDED", ""]]) {
    await f.hook("Stop", { fullyIdle: true, terminationReason: reason, error }); f.advance(2000);
    assert.equal((await f.raw()).recovery.state, "stopped"); assert.notEqual((await f.tick()).state, "sent");
  }
  assert.equal(f.sends.length, 0);
});

test("a changed or cancelling native turn prevents a scheduled retry", async () => {
  const f = await fixture(); await transient(f); f.advance(1000);
  f.execution.reason = "USER_CANCELED"; assert.equal((await f.tick()).state, "stopped");
  assert.equal(f.sends.length, 0);
  await transient(f, { executionNum: 2 }); f.advance(1000);
  let reads = 0;
  f.client.readConversation = async () => ({ ...f.native, updateTime: ++reads >= 2 ? "2026-11-29T00:00:02Z" : f.native.updateTime });
  assert.equal((await f.tick()).state, "waiting_for_app"); assert.equal(f.sends.length, 0);
});

test("unknown delivery stays uncertain across retries and fresh mail", async () => {
  const f = await fixture(); await transient(f); f.advance(1000); let attempts = 0;
  f.client.send = async () => { attempts++; throw Error("private transport body"); };
  assert.equal((await f.tick()).state, "uncertain"); await f.message();
  assert.equal((await f.tick()).state, "uncertain"); assert.equal(attempts, 1);
  assert.doesNotMatch(await readFile(f.file, "utf8"), /private transport/);
});

async function failInboxSend(f) {
  let attempts = 0;
  const client = { ...f.client, send: async () => { attempts++; throw Error("transport unavailable"); } };
  assert.equal((await f.tick({ client })).state, "uncertain");
  assert.equal(attempts, 1);
  return (await f.raw()).delivery;
}

const injectHook = (f, name, emit, event = {}) => deliverAntigravityAppHook(f.root, f.identity, name,
  { conversationId: f.identity.conversationId, ...event }, { ...f.deps, emit });

test("fresh PreInvocation and normal Stop release an uncertain native send for only the new Hook mail", async () => {
  for (const name of ["PreInvocation", "Stop"]) {
    const f = await fixture(), old = await f.message();
    await failInboxSend(f);
    const fresh = await f.message(), outputs = [];
    const event = name === "Stop" ? { fullyIdle: true, terminationReason: "NO_TOOL_CALL" } : {};
    const deliver = () => injectHook(f, name, async output => outputs.push(output), event);
    assert.equal((await deliver()).state, "uncertain"); // same timestamp
    f.advance(1);
    assert.equal((await deliver()).state, "sent");
    assert.equal((await deliver()).state, "empty");
    const binding = await f.raw();
    assert.deepEqual(binding.delivery.events, ["message:" + fresh.id]);
    assert.equal(binding.deliveries["message:" + old.id].state, "uncertain");
    assert.equal(outputs.length, 1);
    assert.equal((await f.tick()).state, "empty");
    assert.equal(f.sends.length, 0);
  }
});

test("only live native activity unblocks an uncertain channel, even with autoReceive off", async () => {
  for (const name of ["PreInvocation", "PreToolUse", "Stop"]) {
    const f = await fixture({ autoReceive: false }), old = await f.message();
    const before = await failInboxSend(f);
    f.advance(1000);
    await f.hook("Stop", { fullyIdle: false, terminationReason: "MODEL_STOP" });
    await f.hook("Stop", { fullyIdle: true, terminationReason: "USER_CANCELED" });
    await f.hook("PreInvocation", { conversationId: randomUUID() });
    assert.deepEqual((await f.raw()).delivery, before);
    await f.hook(name, name === "Stop" ? { fullyIdle: true, terminationReason: "MODEL_STOP" } : {});
    const resolved = (await f.raw()).delivery;
    assert.equal(resolved.state, "resolved");
    assert.equal(resolved.resolvedReason, "native_hook");
    assert.equal(resolved.resolvedAt, new Date(f.deps.now()).toISOString());
    const fresh = await f.message();
    assert.equal((await f.tick()).state, "sent");
    const binding = await f.raw();
    assert.deepEqual(binding.delivery.events, ["message:" + fresh.id]);
    assert.equal(binding.deliveries["message:" + old.id].state, "uncertain");
  }
});

test("idle native progress must be strictly newer than the reservation observation, not just fresh mail or elapsed time", async () => {
  const f = await fixture(), old = await f.message();
  f.native.updateTime = "2026-11-29T00:00:00.000000001Z";
  const before = await failInboxSend(f);
  f.advance(5 * 60 * 60 * 1000);
  const fresh = await f.message();
  for (const time of [null, "invalid", "2026-11-29T00:00:00Z", before.observedUpdateTime]) {
    f.native.updateTime = time;
    assert.equal((await f.tick()).state, "uncertain");
  }
  f.native.updateTime = "2026-11-29T00:00:00.000000002Z";
  f.native.runState = "RUN_STATE_RUNNING";
  assert.equal((await f.tick()).state, "running");
  assert.deepEqual((await f.raw()).delivery, before);
  f.native.runState = "RUN_STATE_IDLE";
  assert.equal((await f.tick({ checkInbox: false })).state, "watching");
  assert.equal((await f.raw()).delivery.resolvedReason, "native_progress");
  assert.equal((await f.tick()).state, "sent");
  const binding = await f.raw();
  assert.deepEqual(binding.delivery.events, ["message:" + fresh.id]);
  assert.equal(binding.deliveries["message:" + old.id].state, "uncertain");
  assert.equal((await f.tick()).state, "empty");
  assert.equal(f.sends.length, 1);
});

test("failed Hook delivery uses its reservation time when native observation is absent", async () => {
  const f = await fixture(), old = await f.message();
  assert.equal((await injectHook(f, "PreInvocation", async () => { throw Error("output unavailable"); })).state, "uncertain");
  const fresh = await f.message();
  assert.equal((await f.tick()).state, "uncertain"); // same instant, different UTC precision
  f.advance(1000);
  f.native.updateTime = new Date(f.deps.now()).toISOString();
  assert.equal((await f.tick()).state, "sent");
  const binding = await f.raw();
  assert.deepEqual(binding.delivery.events, ["message:" + fresh.id]);
  assert.equal(binding.deliveries["message:" + old.id].state, "uncertain");
});

test("all messages must be ACKed or gone to resolve an uncertain batch and clear task deletion blockers", async () => {
  const f = await fixture();
  const task = await createTask(f.root, { project: f.project, taskId: "notice", title: "Result", goal: "Fixture" });
  const old = await sendMessage(f.root, { project: f.project, taskId: task.id, fromAgentId: "controller", toAgentId: f.agentId,
    kind: "question", body: "Result available" });
  const other = await f.message();
  const before = await failInboxSend(f);
  assert.deepEqual(new Set(before.events), new Set(["message:" + old.id, "message:" + other.id]));
  const blockers = () => workDeletionAppBlockers(f.root, f.project, new Set([task.id]));
  assert.equal((await blockers()).length, 1);
  await withProjectLock(f.root, f.project, state => { state.messages.find(row => row.id === old.id).status = "acked"; });
  const fresh = await f.message();
  assert.equal((await f.tick()).state, "uncertain");
  await withProjectLock(f.root, f.project, state => { state.messages = state.messages.filter(row => row.id !== other.id); });
  assert.equal((await deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 1 }, f.deps)).state, "sent");
  const binding = await f.raw();
  assert.deepEqual(binding.delivery.events, ["message:" + fresh.id]);
  for (const key of before.events) assert.equal(binding.deliveries[key].state, "sent");
  assert.deepEqual(await blockers(), []);
  assert.equal(f.sends.length, 1);
});

test("message ACKs alone cannot unlock a mixed task reservation", async () => {
  const f = await fixture(), old = await f.message();
  const task = await createTask(f.root, { project: f.project, taskId: "assigned", title: "Work", goal: "Fixture", targetAgentId: f.agentId });
  const delivery = await failInboxSend(f);
  assert.ok(delivery.events.includes("message:" + old.id));
  assert.ok(delivery.events.some(key => !key.startsWith("message:")));
  await withProjectLock(f.root, f.project, state => {
    for (const row of state.messages) if (delivery.events.includes("message:" + row.id)) row.status = "acked";
  });
  const fresh = await f.message();
  assert.equal((await f.tick()).state, "uncertain");
  f.advance(1);
  await f.hook("PreInvocation");
  assert.equal((await f.tick()).state, "sent");
  assert.deepEqual((await f.raw()).delivery.events, ["message:" + fresh.id]);
  assert.equal((await workDeletionAppBlockers(f.root, f.project, new Set([task.id]))).length, 1);
});

test("a late ACK still confirms an older message after a new notification replaced the channel receipt", async () => {
  const f = await fixture(), old = await f.message();
  await failInboxSend(f);
  f.advance(1);
  await f.hook("PreToolUse");
  await f.message();
  assert.equal((await f.tick()).state, "sent");
  await withProjectLock(f.root, f.project, state => { state.messages.find(row => row.id === old.id).status = "acked"; });
  assert.equal((await f.tick()).state, "empty");
  assert.equal((await f.raw()).deliveries["message:" + old.id].state, "sent");
  assert.equal(f.sends.length, 1);
});

test("stale sending becomes uncertain after two minutes, never retrying the reserved events", async () => {
  const f = await fixture(), old = await f.message();
  await failInboxSend(f);
  const saved = await f.raw();
  saved.delivery.state = saved.deliveries["message:" + old.id].state = "sending";
  await writeFile(f.file, JSON.stringify(saved));
  const fresh = await f.message();
  f.advance(120000);
  assert.equal((await f.tick()).state, "uncertain");
  assert.equal((await f.raw()).delivery.state, "sending");
  f.advance(1);
  assert.equal((await deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 1 }, f.deps)).state, "uncertain");
  const uncertain = await f.raw();
  assert.equal(uncertain.delivery.state, "uncertain");
  assert.equal(uncertain.deliveries["message:" + old.id].state, "uncertain");
  assert.equal((await f.tick()).state, "uncertain");
  f.native.updateTime = new Date(f.deps.now()).toISOString();
  assert.equal((await f.tick()).state, "sent");
  assert.deepEqual((await f.raw()).delivery.events, ["message:" + fresh.id]);
  assert.equal(f.sends.length, 1);
});

test("disabling the guard, disconnecting, and explicit unavailability suppress scheduled work", async () => {
  const f = await fixture(); await transient(f); f.advance(1000);
  await withProjectLock(f.root, f.project, state => { state.agents.find(row => row.agentId === f.agentId).status = "unavailable"; });
  assert.equal((await f.tick()).state, "unavailable");
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, recover: false }, f.deps);
  assert.equal((await f.raw()).recovery.state, "disabled");
  await assert.rejects(f.tick(), { code: "antigravity_agent_unavailable" });
  await disconnectAntigravityApp(f.root, { ...f.identity, expectedRevision: 2 });
  assert.equal((await f.tick()).state, "disabled"); assert.equal(f.sends.length, 0);
});

test("archive and confirmed deletion are saved while transport failure is not deletion", async () => {
  const f = await fixture(); f.native.archived = true;
  assert.equal((await f.tick()).state, "archived");
  f.native.archived = false; await f.tick();
  f.client.readConversation = async () => { throw Object.assign(Error(), { code: "antigravity_app_unavailable" }); };
  await assert.rejects(f.tick(), { code: "antigravity_app_unavailable" });
  assert.equal((await f.raw()).lifecycle.state, "available");
  f.client.readConversation = async () => { throw Object.assign(Error(), { code: "antigravity_conversation_missing" }); };
  assert.equal((await f.tick()).state, "deleted"); assert.equal(f.sends.length, 0);
});

test("native execution reads are incremental and never expose request bodies or raw errors", async () => {
  const id = randomUUID(), offsets = [], env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "secret" };
  const last = { executionId: "exec-3", terminationReason: "EXECUTOR_TERMINATION_REASON_ERROR",
    executionError: "Error 503, Message: temporary overload", request: "private request" };
  let entries = [{ executionId: "exec-1" }, { executionId: "exec-2", terminationReason: "MODEL_STOP" }, last];
  const client = antigravityAppClient(env, { fetch: async (_, options) => {
    const offset = JSON.parse(options.body).executorMetadataOffset;
    offsets.push(offset);
    return { ok: true, json: async () => ({ executorMetadata: entries.slice(offset, offset + 2) }) };
  } });
  for (let i = 0; i < 2; i++) {
    const value = await client.readExecution(id); assert.equal(value.failure.recovery, "transient");
    assert.doesNotMatch(JSON.stringify(value), /private|temporary overload|secret/);
  }
  assert.deepEqual(offsets, [0, 2, 3, 2, 3]);
  entries = [{ executionId: "after-reset", terminationReason: "EXECUTOR_TERMINATION_REASON_USER_CANCELED" }];
  assert.deepEqual(await client.readExecution(id), { executionId: "after-reset", reason: "USER_CANCELED", failure: null });
  entries = [];
  assert.deepEqual(await client.readExecution(id), { executionId: null, reason: "", failure: null });
  assert.deepEqual(offsets, [0, 2, 3, 2, 3, 2, 0, 1, 0]);
  entries = [{ terminationReason: "EXECUTOR_TERMINATION_REASON_UNKNOWN", executionError: { message: last.executionError } }];
  const ambiguous = await client.readExecution(id);
  assert.equal(ambiguous.reason, "UNKNOWN");
  assert.equal(ambiguous.failure.recovery, "transient");
  assert.doesNotMatch(JSON.stringify(ambiguous), /temporary overload/);
  const missing = code => antigravityAppClient(env, { fetch: async () => ({ ok: false, status: 404, json: async () => ({ code }) }) });
  await assert.rejects(missing("unimplemented").readConversation(id), { code: "antigravity_app_unavailable" });
  await assert.rejects(missing("not_found").readConversation(id), { code: "antigravity_conversation_missing" });
});

test("execution pagination stops on an ignored offset without execution IDs and keeps the cached tail", async () => {
  const id = randomUUID(), offsets = [];
  const client = antigravityAppClient({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture-csrf" }, {
    fetch: async (_, options) => {
      offsets.push(JSON.parse(options.body).executorMetadataOffset);
      return { ok: true, json: async () => ({ executorMetadata: [{ terminationReason: "SYSTEM_DONE", executionError: {} }] }) };
    },
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await client.readExecution(id), { executionId: null, reason: "SYSTEM_DONE", failure: null });
  }
  assert.deepEqual(offsets, [0, 1, 0, 1]);
});

test("bounded execution pagination resumes at the last entry and stops on an ignored offset", async () => {
  const id = randomUUID(), offsets = [];
  const client = antigravityAppClient({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture" }, {
    fetch: async (_, options) => {
      const offset = JSON.parse(options.body).executorMetadataOffset;
      offsets.push(offset);
      const index = Math.min(offset, 21);
      return { ok: true, json: async () => ({ executorMetadata: [{ executionId: `exec-${index}`,
        terminationReason: index === 21 ? "ERROR" : "MODEL_STOP" }] }) };
    },
  });
  await assert.rejects(client.readExecution(id), { code: "antigravity_execution_incomplete" });
  assert.deepEqual(offsets, Array.from({ length: 20 }, (_, i) => i));
  assert.equal((await client.readExecution(id)).reason, "ERROR");
  assert.deepEqual(offsets.slice(20), [19, 20, 21, 22]);
});

test("a message queued while the App is offline reaches the existing chat once when the service returns", async () => {
  const fixtureApp = await fixture();
  await fixtureApp.message();
  assert.equal((await listAntigravityAppConnections(fixtureApp.root))[0].serviceOnline, false);
  assert.equal(fixtureApp.sends.length, 0);
  const service = createAntigravityAppService(fixtureApp.root, { ...fixtureApp.deps, watch: false });
  try {
    await service.tick();
    await service.tick();
    assert.deepEqual(fixtureApp.sends.map(entry => entry.id), [fixtureApp.identity.conversationId]);
    const messages = await readMessages(fixtureApp.root, { project: fixtureApp.project, toAgentId: fixtureApp.agentId });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].status, "unread");
  } finally { await service.close(); }
});

test("the App service observes an exited sibling even when the workflow did not change", async () => {
  const state = await fixture();
  const task = await createTask(state.root, { project: state.project, title: "Ready", goal: "Synthetic", targetAgentId: state.agentId });
  await withProjectLock(state.root, state.project, snapshot => {
    snapshot.tasks.push({ ...task, id: "previous", status: "in_progress", assignedAgentId: "other", run: { runnerPid: 301 } });
  });
  let alive = true;
  const service = createAntigravityAppService(state.root, { ...state.deps, watch: false, isAlive: () => alive });
  try {
    await service.tick(); assert.equal(state.sends.length, 0);
    const busyReads = state.reads();
    await service.tick(); assert.equal(state.reads(), busyReads);
    alive = false; await service.tick(); await service.tick();
    assert.equal(state.sends.length, 1); assert.ok(state.sends[0].text.includes(task.id));
  } finally { await service.close(); }
});

test("one background service merges ticks, retains only event keys and skips unchanged workflow reads", async () => {
  const f = await fixture(); let loads = 0;
  const service = createAntigravityAppService(f.root, { ...f.deps, watch: false, readSnapshot: async (...args) => { loads++; return readWorkflowSnapshot(...args); } });
  try {
    const first = service.tick(), second = service.tick(); assert.equal(first, second); await first;
    const reads = f.reads(); await service.tick(); assert.equal(loads, 1); assert.equal(f.reads(), reads);
    await f.message(); await service.tick(); assert.equal(f.sends.length, 1); assert.equal(loads, 2);
    await service.tick(); await service.tick(); assert.equal(f.sends.length, 1);
    const catalog = await listAntigravityAppConnections(f.root); assert.equal(catalog[0].effectiveRecovery.intervalSeconds, 1);
    await disconnectAntigravityApp(f.root, { ...f.identity, expectedRevision: 1 });
    await f.message(); await service.tick(); assert.equal(f.sends.length, 1);
  } finally { await service.close(); }
});

test("the service sees a new message after more than 100 stale or skipped historical messages", async () => {
  const f = await fixture({ autoWake: false });
  await withProjectLock(f.root, f.project, state => {
    for (let i = 0; i < 121; i++) state.messages.push({ id: "history-" + i, fromAgentId: "controller", toAgentId: f.agentId,
      kind: "question", status: "unread", body: "private", createdAt: "2026-11-28T00:00:00Z" });
  });
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: true, skipUnread: true }, f.deps);
  assert.equal(Object.values((await f.raw()).deliveries).filter(row => row.state === "historical").length, 121);
  await f.message();
  const service = createAntigravityAppService(f.root, { ...f.deps, watch: false });
  try { await service.tick(); assert.equal(f.sends.length, 1); } finally { await service.close(); }
});

test("native Hook changes reach the service without waiting for its lifecycle interval", async () => {
  const f = await fixture(), service = createAntigravityAppService(f.root, { ...f.deps, watch: false });
  try {
    await service.tick(); const reads = f.reads();
    await f.hook("PreInvocation"); f.native.runState = "RUN_STATE_RUNNING";
    await service.tick(); assert.ok(f.reads() > reads);
    f.native.runState = "RUN_STATE_IDLE"; await transient(f);
    const result = await service.tick(); assert.equal(result.waitMs, 1000);
    f.advance(1000); await service.tick(); assert.equal(f.sends.length, 1);
  } finally { await service.close(); }
});

test("refreshing installed entry paths preserves toggles, bindings and unrelated native configuration", async () => {
  const f = await fixture({ autoReceive: true });
  const configFile = path.join(f.deps.configurationDirectory, "config.json"), hookFile = path.join(f.deps.configurationDirectory, "hooks.json");
  const config = JSON.parse(await readFile(configFile, "utf8")), key = Object.keys(config.sidecars)[0];
  config.keep = "preference"; config.sidecars.other = { enabled: true }; await writeFile(configFile, JSON.stringify(config));
  const hooks = JSON.parse(await readFile(hookFile, "utf8")); hooks.other = { Stop: [{ command: "user-hook" }] }; await writeFile(hookFile, JSON.stringify(hooks));
  const before = await readFile(f.file, "utf8");
  const next = { ...f.deps, serviceScript: path.join(f.directory, "new-release/service.mjs"), hookScript: path.join(f.directory, "new-release/hook.mjs") };
  await refreshAntigravityAppIntegration(f.root, next);
  const sidecarFile = path.join(f.deps.configurationDirectory, "sidecars", key, "sidecar.json");
  assert.equal(JSON.parse(await readFile(sidecarFile, "utf8")).args[0], next.serviceScript);
  assert.deepEqual(JSON.parse(await readFile(hookFile, "utf8")).other, hooks.other);
  assert.equal(JSON.parse(await readFile(configFile, "utf8")).keep, "preference");
  assert.equal(await readFile(f.file, "utf8"), before);
  const stamps = await Promise.all([configFile, hookFile, sidecarFile].map(async file => (await stat(file, { bigint: true })).mtimeNs));
  await refreshAntigravityAppIntegration(f.root, next);
  assert.deepEqual(await Promise.all([configFile, hookFile, sidecarFile].map(async file => (await stat(file, { bigint: true })).mtimeNs)), stamps);
  config.sidecars[key].enabled = false; await writeFile(configFile, JSON.stringify(config));
  await refreshAntigravityAppIntegration(f.root, next);
  assert.equal(JSON.parse(await readFile(configFile, "utf8")).sidecars[key].enabled, false);
});

test("automatic settings validate revisions and native file failures without changing the binding", async () => {
  const f = await fixture({ autoWake: false, recover: false });
  const before = await readFile(f.file, "utf8");
  for (const values of [{ expectedRevision: 9, autoWake: true }, { expectedRevision: 1, intervalSeconds: 0 },
    { expectedRevision: 1, maxMinutes: 999 }, { expectedRevision: 1, settingsSource: "other" }]) {
    await assert.rejects(configureAntigravityApp(f.root, { ...f.identity, ...values }, f.deps));
    assert.equal(await readFile(f.file, "utf8"), before);
  }
  await writeFile(path.join(f.deps.configurationDirectory, "hooks.json"), "[]");
  await assert.rejects(configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: true }, f.deps), { code: "invalid_antigravity_hooks_config" });
  assert.equal(await readFile(f.file, "utf8"), before);
});

test("a file change wakes the single service and close stops further delivery", async () => {
  const f = await fixture(), service = createAntigravityAppService(f.root, f.deps);
  try {
    await service.tick(); service.start(); await f.message();
    const deadline = Date.now() + 4000;
    while (!f.sends.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(f.sends.length, 1);
  } finally { await service.close(); }
  await f.message(); await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(f.sends.length, 1);
});

test("App guard catalog uses saved bindings without scanning other client homes", async () => {
  const f = await fixture({ autoReceive: true });
  const deps = { ...f.deps, desktopHome: path.join(f.directory, "nonexistent-desktop"),
    listTerminals: async () => { assert.fail("App scope must not observe CLI windows"); } };
  const catalog = await listRecoverySessions(f.root, { project: f.project, client: "antigravity-app" }, deps);
  assert.deepEqual(catalog.sources, [{ client: "antigravity-app", available: true }]);
  assert.equal(catalog.sessions.length, 1);
  const row = catalog.sessions[0];
  assert.equal(row.id, `antigravity-app:${f.project}:${f.identity.conversationId}`);
  assert.equal(row.settingsSource, "default"); assert.equal(row.channelSupported, false);
  assert.equal((await listRecoverySessions(f.root, { project: f.project, query: "missing", client: "antigravity-app" }, deps)).sessions.length, 0);
  f.native.archived = true; await f.tick();
  assert.equal((await listRecoverySessions(f.root, { project: f.project, client: "antigravity-app" }, deps)).sessions.length, 0);
});

test("shared guard saves and bulk defaults preserve App receipt switches and exact project identity", async () => {
  const f = await fixture({ autoReceive: true });
  const other = { project: "other", conversationId: f.identity.conversationId };
  await connectAntigravityApp(f.root, { ...other, enabled: true, autoWake: true, expectedRevision: 0 }, f.deps);
  const otherFile = path.join(f.root, ".runtime/antigravity-app/other", f.agentId + ".json");
  const beforeOther = await readFile(otherFile, "utf8");
  const id = `antigravity-app:${f.project}:${f.identity.conversationId}`;
  const configure = (revision, values) => configureRecoverySessions(f.root, { project: "panel", sessionIds: [id],
    expectedRevisions: { [id]: revision }, ...values }, f.deps);
  assert.equal((await configure(1, { settingsSource: "custom", intervalSeconds: 180, maxMinutes: 30 })).results[0].ok, true);
  assert.equal((await f.raw()).recoverySettings.intervalSeconds, 180);
  assert.equal((await configure(1, { enabled: false })).results[0].code, "antigravity_connection_revision_conflict");
  assert.equal((await configure(2, { enabled: false })).results[0].ok, true);
  assert.equal((await configure(3, { settingsSource: "default" })).results[0].ok, true);
  const saved = await f.raw();
  assert.equal(saved.recover, false); assert.equal(saved.autoWake, true); assert.equal(saved.autoReceive, true);
  assert.equal(saved.recoverySettings.settingsSource, "default"); assert.equal(f.sends.length, 0);
  assert.equal((await configure(4, { resumeGoal: true })).results[0].code, "recovery_unsupported");
  assert.equal(await readFile(otherFile, "utf8"), beforeOther);
});

async function compactForWake({ recent = false } = {}) {
  const f = await fixture({ autoCompactSource: "custom", autoCompactTokens: 100000 });
  const usage = { stepIndex: 10, tokens: 120000, compacted: false, observedAt: new Date(f.deps.now()).toISOString() };
  f.deps.readTranscriptUsage = async () => ({ ...usage });
  f.client.resolveModel = async () => "fixture";
  let commands = 0;
  f.client.compact = async () => { commands++; };
  if (recent) {
    await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 100000, autoCompactAllRecent: true }, f.deps);
    assert.equal((await tickAntigravityAppRecentChat(f.root, f.identity, f.deps)).state, "compacted");
  } else {
    assert.equal((await f.tick()).state, "compacted");
    assert.equal((await f.raw()).compaction.state, "sent");
  }
  assert.equal(commands, 1);
  f.advance(1000);
  const checkpoint = new Date(f.deps.now()).toISOString();
  Object.assign(usage, { stepIndex: 12, tokens: null, compacted: true, lastCheckpointStep: 12,
    lastCheckpointAt: checkpoint, observedAt: checkpoint });
  return { f, usage };
}

async function preInvocation(f, event = {}) {
  const outputs = [];
  await f.hook("PreInvocation", event);
  const result = await deliverAntigravityAppHook(f.root, f.identity, "PreInvocation",
    { conversationId: f.identity.conversationId, ...event }, { ...f.deps, emit: output => outputs.push(output) });
  return { state: result.state, outputs };
}

async function assertPreserved(f, event) {
  const { state, outputs } = await preInvocation(f, event);
  assert.ok(["ignored", "waiting_for_app"].includes(state), state);
  assert.equal(outputs.length, 0);
  assert.deepEqual((await f.raw()).deliveries, {});
}

async function assertWakesOnce(f) {
  assert.equal((await f.tick()).state, "sent");
  assert.equal((await f.tick()).state, "empty");
  assert.equal(f.sends.length, 1);
  const saved = await f.raw();
  assert.equal(saved.delivery.via, undefined);
  assert.deepEqual(Object.values(saved.deliveries).map(item => item.state), ["sent"]);
  assert.equal(saved.wakeBlocked, undefined);
}

test("compact PreInvocation never reserves unread mail during binding or recent-chat sends", async () => {
  for (const recent of [false, true]) {
    const { f, usage } = await compactForWake({ recent });
    const checkpoint = { ...usage };
    Object.assign(usage, { stepIndex: 10, compacted: false, lastCheckpointStep: null, lastCheckpointAt: null });
    await f.message();
    const file = recent ? path.join(f.root, ".runtime", "antigravity-app", ".targets", f.identity.conversationId + ".compaction.json") : f.file;
    const record = JSON.parse(await readFile(file, "utf8"));
    for (const state of ["sending", "sent"]) {
      (recent ? record : record.compaction).state = state;
      await writeFile(file, JSON.stringify(record));
      await assertPreserved(f);
    }
    // An idle RPC may still refer to the turn preceding the slash command.
    assert.notEqual((await f.tick()).state, "sent");
    await f.hook("Stop", { fullyIdle: true, terminationReason: "UNKNOWN" });
    Object.assign(usage, checkpoint);
    if (recent) await tickAntigravityAppRecentChat(f.root, f.identity, f.deps);
    f.execution.reason = "SLASH_COMMAND";
    await assertWakesOnce(f);
    assert.deepEqual((await f.raw()).recovery, { state: "watching", code: "COMPACTED" });
  }
});

test("compact PreInvocation recognizes native commands and the latest transcript input only", async () => {
  const f = await fixture();
  await f.message();
  for (const event of [{ prompt: " /compact " }, { slashCommand: { info: { name: "compact" } } },
    { items: [{ item: { slashCommand: { info: { name: "compact" } } } }] }, { userInput: "/compact focus" }]) {
    await assertPreserved(f, event);
  }
  f.deps.antigravityBrainDir = path.join(f.directory, "brain");
  const dir = path.join(f.deps.antigravityBrainDir, f.identity.conversationId, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  const entries = [{ type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>" }];
  const flush = () => writeFile(path.join(dir, "transcript.jsonl"), entries.map(e => JSON.stringify(e)).join("\n"));
  await flush(); await assertPreserved(f);
  entries.push({ type: "CHECKPOINT", step_index: 2 }); await flush();
  await assertWakesOnce(f);
  await f.message();
  entries.push({ type: "USER_INPUT", step_index: 3, content: "Explain /compact" }); await flush();
  assert.equal((await preInvocation(f, { prompt: "/compactness" })).state, "sent");
});

test("compact checkpoint survives a late PreInvocation and transient RUNNING without a new step", async () => {
  for (const recent of [false, true]) {
    const { f } = await compactForWake({ recent });
    if (recent) await tickAntigravityAppRecentChat(f.root, f.identity, f.deps);
    f.execution.reason = "UNKNOWN";
    await f.tick({ checkInbox: false });
    await f.message();
    await assertPreserved(f);
    assert.equal((await f.raw()).compaction.wakeCheckpointStep, 12);
    f.native.runState = "RUN_STATE_RUNNING";
    assert.equal((await f.tick()).state, "running");
    assert.equal((await f.raw()).compaction.wakeCheckpointStep, 12);
    f.native.runState = "RUN_STATE_IDLE";
    await assertWakesOnce(f);
  }
});

test("a shared compact receipt pins the first checkpoint even for a lagging project", async () => {
  for (const observedSend of [false, true]) {
    const { f, usage } = await compactForWake({ recent: true });
    f.execution.reason = "UNKNOWN";
    if (observedSend) await f.tick({ checkInbox: false, readTranscriptUsage: async () => null });
    await tickAntigravityAppRecentChat(f.root, f.identity, f.deps);
    await f.message();
    if (!observedSend) {
      // The Hook, not a project tick, is the first reader of the shared receipt.
      await assertPreserved(f);
      await assertWakesOnce(f);
    } else {
      usage.stepIndex = usage.lastCheckpointStep = 15;
      assert.equal((await f.tick()).state, "waiting_for_app");
      assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
      assert.equal(f.sends.length, 0);
    }
  }
});

test("a fresh ordinary invocation and normal Stop still inject after compact", async () => {
  const { f } = await compactForWake();
  await f.tick({ checkInbox: false }); await f.message();
  assert.equal((await preInvocation(f, { prompt: "next turn" })).state, "sent");
  assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
  await f.message();
  const event = { ...f.identity, fullyIdle: true, terminationReason: "MODEL_STOP" };
  const emitted = [];
  await f.hook("Stop", event);
  assert.equal((await deliverAntigravityAppHook(f.root, f.identity, "Stop", event,
    { ...f.deps, emit: output => emitted.push(output) })).state, "sent");
  assert.equal(emitted[0].decision, "continue");
  assert.equal(f.sends.length, 0);
});

test("compact RUNNING at first checkpoint tolerates late invocation and UNKNOWN Stop before idle", async () => {
  const { f } = await compactForWake();
  f.native.runState = "RUN_STATE_RUNNING";
  assert.equal((await f.tick()).state, "running");
  await f.message(); await assertPreserved(f);
  await f.hook("Stop", { fullyIdle: true, terminationReason: "UNKNOWN" });
  assert.deepEqual((await f.raw()).recovery, { state: "watching", code: "COMPACTED" });
  f.native.runState = "RUN_STATE_IDLE";
  f.execution.reason = "NO_PLANNER_CALL";
  await assertWakesOnce(f);
});

test("a late invocation and Stop distinguish a flushed compact pair from an unrelated checkpoint", async () => {
  for (const command of [true, false]) {
    const { f, usage } = await compactForWake();
    f.deps.antigravityBrainDir = path.join(f.directory, "brain");
    const dir = path.join(f.deps.antigravityBrainDir, f.identity.conversationId, ".system_generated", "logs");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "transcript.jsonl"), [
      { step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 120000 },
      command ? { step_index: 11, type: "USER_INPUT", content: "/compact" }
        : { step_index: 11, type: "PLANNER_RESPONSE", input_tokens: 200 },
      { step_index: 12, type: "CHECKPOINT", created_at: usage.lastCheckpointAt },
    ].map(e => JSON.stringify(e)).join("\n"));
    delete f.deps.readTranscriptUsage;
    f.execution.reason = "UNKNOWN"; await f.message();
    if (command) {
      await f.tick({ checkInbox: false });
      await assertPreserved(f);
      await f.hook("Stop", { fullyIdle: true, terminationReason: "UNKNOWN" });
      await assertWakesOnce(f);
    } else {
      assert.equal((await f.tick()).state, "waiting_for_app");
      assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
      assert.equal(f.sends.length, 0);
    }
  }
});

test("compact checkpoint cannot override a later real user input, tool, failure or cancellation", async () => {
  for (const signal of ["PreToolUse", "user", "prompt", "failure", "USER_CANCELED", "ERROR", "MAX_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED"]) {
    const { f, usage } = await compactForWake();
    f.execution.reason = "UNKNOWN";
    if (signal === "PreToolUse") await f.hook(signal);
    else if (signal === "user" || signal === "prompt") {
      await f.tick({ checkInbox: false });
      if (signal === "user") {
        f.deps.antigravityBrainDir = path.join(f.directory, "brain");
        const dir = path.join(f.deps.antigravityBrainDir, f.identity.conversationId, ".system_generated", "logs");
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, "transcript.jsonl"), [
          { step_index: 12, type: "CHECKPOINT", created_at: usage.lastCheckpointAt },
          { step_index: 13, type: "USER_INPUT", content: "new turn" },
        ].map(e => JSON.stringify(e)).join("\n"));
        delete f.deps.readTranscriptUsage;
        f.native.runState = "RUN_STATE_RUNNING";
        await f.tick(); f.native.runState = "RUN_STATE_IDLE";
      } else await f.hook("PreInvocation", { prompt: "new turn" });
    } else if (signal === "failure") f.execution.failure = { recovery: "blocked" };
    else {
      if (["USER_CANCELED", "MAX_INVOCATIONS"].includes(signal)) {
        await f.tick({ checkInbox: false });
        await f.hook("PreInvocation", { prompt: "new turn" });
      }
      await f.hook("Stop", { fullyIdle: true, terminationReason: signal });
      await f.hook("PreInvocation", { prompt: "/compact" });
      await f.hook("Stop", { fullyIdle: true, terminationReason: "UNKNOWN" });
    }
    await f.message(); await f.tick();
    assert.equal(f.sends.length, 0, signal);
    assert.equal((await f.raw()).compaction.wakeCheckpointStep, null, signal);
  }
});

test("compact Sidecar polls both pending states promptly even without mail", async () => {
  const { f, usage } = await compactForWake();
  let ready = false;
  const service = createAntigravityAppService(f.root, { ...f.deps, watch: false, readTranscriptUsage: async () => ready ? usage : null });
  try {
    for (const state of ["sent", "sending", "sent"]) {
      const binding = await f.raw(); binding.compaction.state = state; await writeFile(f.file, JSON.stringify(binding));
      const reads = f.reads();
      const result = await service.tick();
      assert.ok(result.waitMs <= 3000);
      assert.ok(f.reads() > reads);
      f.advance(result.waitMs);
    }
    ready = true; await service.tick();
    assert.equal((await f.raw()).compaction.wakeCheckpointStep, 12);
  } finally { await service.close(); }
});

test("blocked App wake stores only safe categories, then clears on successful delivery", async () => {
  const f = await fixture(); await f.message();
  f.execution.reason = "unrecognized native detail";
  assert.equal((await f.tick()).state, "waiting_for_app");
  const blocked = (await f.raw()).wakeBlocked;
  assert.deepEqual(blocked, { code: "execution_not_ready", executionReason: "OTHER", recoveryState: "none",
    compacted: false, hasWakeCheckpoint: false, at: new Date(f.deps.now()).toISOString() });
  assert.equal((await f.raw()).lastWakeDiagnostic.gate, "execution_not_ready");
  assert.equal((await f.raw()).lastWakeDiagnostic.executionReason, "NON_ENUM");
  await f.hook("Stop", { fullyIdle: true, terminationReason: "USER_CANCELED" });
  assert.equal((await f.tick()).state, "watching");
  assert.equal((await f.raw()).wakeBlocked.code, "recovery_blocked");
  const diagnostic = (await f.raw()).lastWakeDiagnostic;
  assert.equal(diagnostic.gate, "recovery_blocked");
  assert.equal(diagnostic.hookRawReason, "USER_CANCELED");
  assert.equal(diagnostic.recoveryCode, "USER_CANCELED");
  await f.hook("PreInvocation"); f.execution.reason = "NO_TOOL_CALL";
  await assertWakesOnce(f);
  assert.deepEqual((await f.raw()).lastWakeDiagnostic, diagnostic);
});

test("lastWakeDiagnostic retains only safe evidence of a compact veto across successful Hook delivery", async () => {
  const { f } = await compactForWake();
  assert.equal((await f.raw()).lastWakeDiagnostic.gate, "compact_turn");
  await f.hook("Stop", { fullyIdle: true, terminationReason: "EXECUTOR_TERMINATION_REASON_SYSTEM_DONE" });
  await f.message();
  f.execution.reason = "EXECUTOR_TERMINATION_REASON_UNDOCUMENTED_END";
  f.execution.failure = { recovery: "blocked", message: "private details" };
  assert.equal((await f.tick()).state, "waiting_for_app");
  const diagnostic = (await f.raw()).lastWakeDiagnostic;
  assert.deepEqual(diagnostic, { gate: "execution_failed", runState: "RUN_STATE_IDLE", executionReason: "UNDOCUMENTED_END",
    hasExecutionError: true, recoveryState: "watching", recoveryCode: "COMPACTED", hookRawReason: "SYSTEM_DONE",
    compacted: true, wakeCheckpointStep: 12, lastCheckpointStep: 12, errorCode: null, at: new Date(f.deps.now()).toISOString() });
  assert.equal((await preInvocation(f, { prompt: "new turn" })).state, "sent");
  const saved = await f.raw();
  assert.equal(saved.wakeBlocked, undefined);
  assert.deepEqual(saved.lastWakeDiagnostic, diagnostic);
  assert.equal(f.sends.length, 0);
});

test("wake gates preserve transport uncertainty and never store raw errors or invalid enums", async () => {
  const f = await fixture(); await f.message();
  await f.hook("Stop", { fullyIdle: true, terminationReason: "private stop detail" });
  assert.equal((await f.raw()).nativeActivity.rawReason, "NON_ENUM");
  f.native.runState = "RUN_STATE_RUNNING";
  assert.equal((await f.tick()).state, "running");
  const running = (await f.raw()).lastWakeDiagnostic;
  assert.equal(running.gate, "not_idle");
  assert.equal(running.runState, "RUN_STATE_RUNNING");
  assert.equal(running.hookRawReason, "NON_ENUM");
  await f.hook("PreInvocation");
  f.native.runState = "RUN_STATE_IDLE";
  const fail = async () => { throw Object.assign(Error("private exception"), { code: "private code" }); };
  for (const method of ["readConversation", "readExecution"]) {
    await assert.rejects(f.tick({ client: { ...f.client, [method]: fail } }), /private exception/);
    const diagnostic = (await f.raw()).lastWakeDiagnostic;
    assert.equal(diagnostic.gate, "read_error");
    assert.equal(diagnostic.errorCode, "OTHER");
    assert.doesNotMatch(JSON.stringify(diagnostic), /private/i);
  }
  f.execution.reason = "X".repeat(65);
  await f.tick();
  assert.equal((await f.raw()).lastWakeDiagnostic.executionReason, "NON_ENUM");
  f.execution.reason = "MODEL_STOP";
  assert.equal((await f.tick({ client: { ...f.client, send: fail } })).state, "uncertain");
  const uncertain = (await f.raw()).lastWakeDiagnostic;
  assert.equal(uncertain.gate, "send_error");
  assert.equal(uncertain.errorCode, "OTHER");
  assert.doesNotMatch(JSON.stringify(uncertain), /private/i);
  assert.equal((await f.tick()).state, "uncertain");
  assert.equal((await f.raw()).lastWakeDiagnostic.gate, "delivery_blocked");
  assert.equal(f.sends.length, 0);
});

test("an unavailable automatic wake target is diagnosed without reserving mail", async () => {
  const f = await fixture(); await f.message();
  await withProjectLock(f.root, f.project, state => { state.agents.find(row => row.agentId === f.agentId).status = "unavailable"; });
  await assert.rejects(f.tick(), { code: "antigravity_agent_unavailable" });
  const saved = await f.raw();
  assert.equal(saved.lastWakeDiagnostic.gate, "agent_unavailable");
  assert.deepEqual(saved.deliveries, {});
});

test("compact Stop and idle execution use checkpoint evidence across sending, sent and settled timings", async () => {
  for (const stage of ["sending", "sent", "settled"]) {
    for (const reason of ["USER_CANCELED", "STOPPED", "SYSTEM_DONE"]) {
      const { f, usage } = await compactForWake();
      if (stage === "sending") {
        const binding = await f.raw();
        binding.compaction.state = "sending";
        await writeFile(f.file, JSON.stringify(binding));
      } else if (stage === "settled") await f.tick({ checkInbox: false });
      if (stage !== "settled") usage.pendingInput = "compact";
      await f.message();
      await f.hook("Stop", { fullyIdle: true, terminationReason: `EXECUTOR_TERMINATION_REASON_${reason}`, executionNum: 42 });
      const saved = await f.raw();
      assert.deepEqual(saved.nativeActivity, { state: "idle", reason: "COMPACTED", rawReason: reason,
        executionNum: 42, at: new Date(f.deps.now()).toISOString() });
      assert.deepEqual(saved.recovery, { state: "watching", code: "COMPACTED" });
      assert.equal(saved.compaction.wakeCheckpointStep, stage === "settled" ? 12 : undefined);
      delete usage.pendingInput;
      f.execution.reason = reason;
      await assertWakesOnce(f);
      assert.equal((await f.raw()).compaction.wakeCheckpointStep, 12);
    }
  }
});

test("only a non-empty execution error or its message vetoes a confirmed compact wake", async () => {
  for (const executionError of [{}, "", { message: "  " }, { message: 42 }, "private failure", { message: "private failure" }]) {
    const { f } = await compactForWake();
    const client = antigravityAppClient({ ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture-csrf" }, {
      fetch: async (_, options) => ({ ok: true, json: async () => ({ executorMetadata:
        JSON.parse(options.body).executorMetadataOffset ? [] : [{ terminationReason: "NEW_NATIVE_END", executionError }] }) }),
    });
    f.client.readExecution = client.readExecution;
    await f.message();
    if (executionError === "private failure" || executionError.message === "private failure") {
      assert.equal((await f.tick()).state, "waiting_for_app");
      const saved = await f.raw();
      assert.equal(saved.compaction.wakeCheckpointStep, null);
      assert.equal(saved.lastWakeDiagnostic.gate, "execution_failed");
      assert.equal(saved.lastWakeDiagnostic.executionReason, "NEW_NATIVE_END");
      assert.equal(saved.lastWakeDiagnostic.hasExecutionError, true);
      assert.equal(saved.lastWakeDiagnostic.wakeCheckpointStep, 12);
      assert.doesNotMatch(JSON.stringify(saved), /private failure/);
      assert.equal(f.sends.length, 0);
    } else await assertWakesOnce(f);
  }
});

test("a cancelled new turn stays stopped when its prompt beats the first checkpoint poll", async () => {
  for (const recent of [false, true]) {
    for (const signal of ["prompt", "tool", "pending"]) {
      const { f, usage } = await compactForWake({ recent });
      usage.checkpointCommand = true;
      if (signal === "tool") await f.hook("PreToolUse");
      else if (signal === "prompt") await f.hook("PreInvocation", { prompt: "ordinary follow up" });
      else {
        usage.pendingInput = "other";
        await f.hook("PreInvocation");
        delete usage.pendingInput;
      }
      await f.hook("Stop", { fullyIdle: true, terminationReason: "USER_CANCELED" });
      await f.message();
      if (recent) await tickAntigravityAppRecentChat(f.root, f.identity, f.deps);
      for (const reason of ["USER_CANCELED", "UNKNOWN", "NO_TOOL_CALL"]) {
        f.execution.reason = reason;
        assert.equal((await f.tick()).state, "watching");
        const binding = await f.raw();
        assert.deepEqual(binding.recovery, { state: "stopped", code: "USER_CANCELED" });
        assert.equal(binding.compaction.wakeCheckpointStep, null);
        assert.deepEqual(binding.deliveries, {});
      }
      assert.equal(f.sends.length, 0);
      assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).length, 1);
    }
  }
});

test("when both transcript and poll lag a fresh prompt protects a stop without reserving mail", async () => {
  const { f, usage } = await compactForWake();
  const checkpoint = { ...usage, checkpointCommand: true };
  Object.assign(usage, { stepIndex: 10, lastCheckpointStep: null, compacted: false, pendingInput: "compact" });
  await f.message();
  await assertPreserved(f, { prompt: "ordinary follow up" });
  await f.hook("Stop", { fullyIdle: true, terminationReason: "USER_CANCELED" });
  Object.assign(usage, checkpoint);
  delete usage.pendingInput;
  f.execution.reason = "NO_TOOL_CALL";
  assert.equal((await f.tick()).state, "watching");
  const saved = await f.raw();
  assert.deepEqual(saved.recovery, { state: "stopped", code: "USER_CANCELED" });
  assert.equal(saved.compaction.wakeCheckpointStep, null);
  assert.deepEqual(saved.deliveries, {});
  assert.equal(f.sends.length, 0);
});

test("before the first checkpoint poll only a proven fresh invocation can receive mail", async () => {
  const { f, usage } = await compactForWake();
  const checkpoint = { ...usage, checkpointCommand: true };
  await f.message();
  Object.assign(usage, { stepIndex: 10, lastCheckpointStep: 9, compacted: false });
  await assertPreserved(f, { prompt: "ordinary follow up" });
  Object.assign(usage, checkpoint);
  await assertPreserved(f);
  await assertPreserved(f, { prompt: "/compact" });
  assert.equal((await preInvocation(f, { prompt: "ordinary follow up" })).state, "sent");
  assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
  await f.tick();
  assert.equal(f.sends.length, 0);
});

test("a real error or new turn cancellation retires the compact exception even on a late Stop", async () => {
  for (const signal of ["error", "pending", "ambiguous", "flushed"]) {
    const { f, usage } = await compactForWake();
    if (signal !== "pending") await f.tick({ checkInbox: false });
    if (signal === "pending") usage.pendingInput = "other";
    if (signal === "ambiguous" || signal === "flushed") await f.hook("PreInvocation");
    if (signal === "flushed") usage.checkpointCommand = true;
    await f.hook("Stop", { fullyIdle: true, terminationReason: "USER_CANCELED",
      ...(signal === "error" ? { error: "private error" } : {}) });
    delete usage.pendingInput;
    await f.message();
    f.execution.reason = "SYSTEM_DONE";
    if (signal === "flushed") await assertWakesOnce(f);
    else {
      assert.equal((await f.tick()).state, "watching");
      assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
      assert.equal(f.sends.length, 0, signal);
    }
  }
});

test("confirmed auto-compact restores UNKNOWN Stop before or after reconciliation and wakes on compact endings", async () => {
  for (const reason of ["", "UNSPECIFIED", "COMPACT", "EXECUTOR_TERMINATION_REASON_CHECKPOINT", "UNKNOWN",
    "COMPACTION", "EXECUTOR_TERMINATION_REASON_SLASH_COMMAND", "SYSTEM_COMMAND", "NO_PLANNER_CALL"]) {
    const { f } = await compactForWake();
    const stop = () => f.hook("Stop", { fullyIdle: true, terminationReason: reason === "UNKNOWN" ? "UNKNOWN" : "CHECKPOINT" });
    if (!reason) await stop();
    f.execution.reason = reason;
    assert.equal((await f.tick({ checkInbox: false })).state, "watching");
    if (reason) await stop();
    const binding = await f.raw();
    assert.equal(binding.compaction.state, "idle");
    assert.deepEqual(binding.recovery, { state: "watching", code: "COMPACTED" });
    f.advance(300000);
    await f.message();
    assert.equal((await f.tick()).state, "sent");
    assert.equal((await f.tick()).state, "empty");
    assert.equal(f.sends.length, 1);
  }
});

test("already confirmed legacy compact wakes again without clearing a real recovery stop", async () => {
  const { f } = await compactForWake();
  await f.tick({ checkInbox: false });
  const saved = await f.raw();
  delete saved.compaction.wakeCheckpointStep;
  f.execution.reason = "UNSPECIFIED";
  await f.message();
  for (const code of ["recovery_limit_reached", "recovery_rule_disabled", "ERROR", "MAX_TOKEN_BUDGET_EXCEEDED", "blocked"]) {
    saved.recovery = { state: "stopped", code, ...(code === "blocked" ? { failure: { recovery: "blocked" } } : {}) };
    await writeFile(f.file, JSON.stringify(saved));
    await f.hook("Stop", { fullyIdle: true, terminationReason: "CHECKPOINT" });
    assert.equal((await f.tick()).state, "watching");
    assert.deepEqual((await f.raw()).recovery, saved.recovery);
  }
  for (const code of ["UNKNOWN", "USER_CANCELED", "STOPPED", "SYSTEM_DONE"]) {
    saved.recovery = { state: "stopped", code };
    await writeFile(f.file, JSON.stringify(saved));
    await f.tick({ checkInbox: false });
    assert.deepEqual((await f.raw()).recovery, { state: "watching", code: "COMPACTED" });
  }
  assert.equal((await f.tick()).state, "sent");
  assert.equal(f.sends.length, 1);
});

test("a checkpoint never overrides a native error or exhausted token budget", async () => {
  for (const terminationReason of ["ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"]) {
    const { f } = await compactForWake();
    await f.message();
    f.execution.reason = "EXECUTOR_TERMINATION_REASON_" + terminationReason;
    assert.equal((await f.tick()).state, "waiting_for_app");
    assert.equal((await f.raw()).wakeBlocked.executionReason, terminationReason);
    // A hard failure retires the exception; a later ambiguous read cannot revive it.
    assert.equal((await f.raw()).compaction.wakeCheckpointStep, null);
    f.execution.reason = "UNKNOWN";
    assert.equal((await f.tick()).state, "waiting_for_app");
    await f.hook("Stop", { fullyIdle: true, terminationReason });
    const before = (await f.raw()).recovery;
    assert.equal(before.state, "stopped");
    assert.equal((await f.tick()).state, "watching");
    assert.deepEqual((await f.raw()).recovery, before);
    assert.equal(f.sends.length, 0);
  }
});

test("recovery blocking between tick and delivery preserves a valid checkpoint, but not after a new turn", async () => {
  const { f } = await compactForWake();
  await f.tick({ checkInbox: false });
  const saved = await f.raw();
  saved.recovery = { state: "stopped", code: "recovery_rule_disabled" };
  await writeFile(f.file, JSON.stringify(saved));
  await f.message();
  f.execution.reason = "USER_CANCELED";
  const result = await deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: saved.revision },
    { ...f.deps, automatic: true });
  assert.equal(result.state, "waiting_for_app");
  const blocked = await f.raw();
  assert.equal(blocked.compaction.wakeCheckpointStep, 12);
  assert.equal(blocked.lastWakeDiagnostic.gate, "recovery_blocked");
  assert.equal(blocked.lastWakeDiagnostic.executionReason, "USER_CANCELED");
  assert.equal(blocked.lastWakeDiagnostic.recoveryCode, "RECOVERY_RULE_DISABLED");
  assert.deepEqual(blocked.deliveries, {});
  await f.hook("PreInvocation");
  await f.hook("Stop", { fullyIdle: true, terminationReason: "STOPPED" });
  const after = await f.raw();
  assert.equal(after.compaction.wakeCheckpointStep, null);
  assert.deepEqual(after.recovery, saved.recovery);
  assert.deepEqual(after.lastWakeDiagnostic, blocked.lastWakeDiagnostic);
  assert.equal(f.sends.length, 0);
});

test("a changing native update cancels even an otherwise eligible compact wake", async () => {
  const { f } = await compactForWake();
  await f.message();
  f.execution.reason = "UNSPECIFIED";
  let reads = 0;
  const changing = { ...f.client, readConversation: async () => ({ ...f.native,
    updateTime: ++reads === 3 ? new Date(f.deps.now()).toISOString() : f.native.updateTime }) };
  assert.equal((await f.tick({ client: changing })).state, "waiting_for_app");
  assert.equal(reads, 3);
  assert.equal((await f.raw()).lastWakeDiagnostic.gate, "update_time_changed");
  assert.equal(f.sends.length, 0);
});

test("a new turn, unrelated checkpoint or planner progress cannot reuse a compact wake exception", async () => {
  const { f, usage } = await compactForWake();
  f.execution.reason = "";
  await f.message();
  const other = await fixture();
  other.execution.reason = "";
  await other.message();
  assert.equal((await other.tick({ readTranscriptUsage: async () => usage })).state, "waiting_for_app");
  const planner = { stepIndex: 11, tokens: 100, compacted: false };
  assert.equal((await f.tick({ readTranscriptUsage: async () => planner })).state, "waiting_for_app");
  assert.equal((await f.tick()).state, "waiting_for_app");
  const { f: next } = await compactForWake();
  await next.tick();
  await next.hook("PreInvocation");
  await next.hook("Stop", { fullyIdle: true, terminationReason: "UNSPECIFIED" });
  await next.message();
  assert.equal((await next.tick()).state, "watching");
  assert.deepEqual((await next.raw()).recovery, { state: "stopped", code: "UNKNOWN" });
});

test("App auto-compaction reads transcript usage, triggers once over threshold, resets after CHECKPOINT, and respects custom/off/manual controls", async () => {
  const f = await fixture({ autoWake: false, recover: false });
  const brainDir = path.join(f.directory, "brain");
  const logDir = path.join(brainDir, f.identity.conversationId, ".system_generated", "logs");
  await mkdir(logDir, { recursive: true });
  const logFile = path.join(logDir, "transcript.jsonl");
  const writeLog = entries => writeFile(logFile, entries.map(e => JSON.stringify(e)).join("\n") + "\n", "utf8");

  await writeLog([
    { step_index: 10, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:00:00Z", model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 315000 },
  ]);
  const usage = await readAntigravityTranscriptUsage(f.identity.conversationId, { antigravityBrainDir: brainDir });
  assert.equal(usage.tokens, 325000);
  assert.equal(usage.stepIndex, 10);
  assert.equal(usage.compacted, false);
  assert.equal(usage.model, "gemini-4-neon-xhigh");

  const compactions = [];
  f.client.resolveModel = async (_id, hint) => hint === "gemini-4-neon-xhigh" ? "MODEL_PLACEHOLDER_M468" : null;
  f.client.compact = async (id, opts) => { compactions.push({ id, ...opts }); };

  // Global default off -> observes usage without compacting
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 0);

  // Historical old chat above threshold before enabling auto-compaction must NOT trigger surprise backfill compaction
  const savedSettings = await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 320000 }, { now: () => Date.parse("2026-12-22T10:05:00Z") });
  assert.equal(savedSettings.revision, 1);
  assert.equal(savedSettings.autoCompactTokens, 320000);
  assert.equal((await readAntigravityAppSettings(f.root)).autoCompactTokens, 320000);
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 0);

  // Once a new turn occurs after enabling auto-compaction (>= 10:05Z), triggers exactly once on step 11
  await writeLog([
    { step_index: 10, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:00:00Z", model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 315000 },
    { step_index: 11, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:06:00Z", model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 316000 },
  ]);
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "compacted");
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].nativeModel, "MODEL_PLACEHOLDER_M468");

  // Re-tick on same step must NOT loop
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 1);

  // Native CHECKPOINT recorded (with pre-compact 326k input_tokens) -> recognized as compacted, never loops
  await writeLog([
    { step_index: 11, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:06:00Z", model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 316000 },
    { step_index: 12, type: "CHECKPOINT", created_at: "2026-12-22T10:07:00Z", input_tokens: 10000, cache_read_tokens: 316000 },
  ]);
  const afterCp = await readAntigravityTranscriptUsage(f.identity.conversationId, { antigravityBrainDir: brainDir });
  assert.equal(afterCp.compacted, true);
  assert.equal(afterCp.tokens, null);
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 1);

  // Per-chat off override prevents auto-compaction even when new step exceeds 320k
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoCompactSource: "off", autoCompactTokens: null }, { ...f.deps, now: () => Date.parse("2026-12-22T10:08:00Z") });
  await writeLog([
    { step_index: 12, type: "CHECKPOINT", created_at: "2026-12-22T10:07:00Z", input_tokens: 10000, cache_read_tokens: 316000 },
    { step_index: 20, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:10:00Z", model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 330000 },
  ]);
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 1);

  // Manual compactNow still compacts once when requested explicitly
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 2, compactNow: true }, { ...f.deps, now: () => Date.parse("2026-12-22T10:11:00Z") });
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "compacted");
  assert.equal(compactions.length, 2);
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal(compactions.length, 2);

  // Fail closed when model cannot be resolved
  f.client.resolveModel = async () => null;
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 3, autoCompactSource: "custom", autoCompactTokens: 300000 }, { ...f.deps, now: () => Date.parse("2026-12-22T10:15:00Z") });
  await writeLog([
    { step_index: 25, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:20:00Z", model: "unknown-model", input_tokens: 310000, cache_read_tokens: 0 },
  ]);
  const skipped = await f.tick({ antigravityBrainDir: brainDir });
  assert.equal(skipped.state, "compaction_skipped");
  assert.equal(skipped.code, "model_unavailable");
  assert.equal(compactions.length, 2);
});

test("antigravityAppClient.compact sends structured slashCommand /compact with exact requestedModel", async () => {
  const id = randomUUID(), calls = [];
  const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture-secret", ANTIGRAVITY_AGENTAPI_EXE: path.resolve("language_server.exe") };
  const client = antigravityAppClient(env, {
    fetch: async (url, options) => {
      calls.push({ url: String(url), body: JSON.parse(options.body) });
      if (String(url).endsWith("/GetCascadeModelConfigData")) {
        return { ok: true, json: async () => ({ clientModelConfigs: [
          { modelId: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M468" } },
        ] }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  });
  const nativeModel = await client.resolveModel(id, "gemini-4-neon-xhigh");
  assert.equal(nativeModel, "MODEL_PLACEHOLDER_M468");
  assert.equal(await client.resolveModel(id, "nonexistent-model"), null);
  await client.compact(id, { nativeModel });
  const sendCall = calls.find(c => c.url.endsWith("/SendUserCascadeMessage"));
  assert.equal(sendCall.body.cascadeId, id);
  assert.deepEqual(sendCall.body.items, [{ item: { slashCommand: { info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM", icon: "collapse_all" } } } }]);
  assert.deepEqual(sendCall.body.cascadeConfig, { plannerConfig: { requestedModel: { model: "MODEL_PLACEHOLDER_M468" } } });
});

test("manual compact without prior transcript usage clears back to idle once CHECKPOINT appears and supports subsequent auto-compaction cycles", async () => {
  const f = await fixture({ autoWake: false, recover: false });
  const brainDir = path.join(f.directory, "brain");
  const logDir = path.join(brainDir, f.identity.conversationId, ".system_generated", "logs");
  const logFile = path.join(logDir, "transcript.jsonl");
  const compactions = [];
  f.client.resolveModel = async () => "MODEL_PLACEHOLDER_M468";
  f.client.compact = async (id, opts) => { compactions.push({ id, ...opts }); };

  await configureAntigravityAppSettings(f.root, { expectedRevision: 0, autoCompactTokens: 200000 }, { now: () => Date.parse("2026-12-22T10:00:00Z") });
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, compactNow: true }, { ...f.deps, now: () => Date.parse("2026-12-22T10:01:00Z") });
  // No transcript yet -> attemptedStep is null, state becomes "sent"
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "compacted");
  assert.equal(compactions.length, 1);
  assert.equal((await f.raw()).compaction.attemptedStep, null);
  assert.equal((await f.raw()).compaction.state, "sent");

  // Transcript appears with CHECKPOINT -> clears "sent" back to "idle" even though attemptedStep was null
  await mkdir(logDir, { recursive: true });
  await writeFile(logFile, JSON.stringify({ step_index: 5, type: "CHECKPOINT", created_at: "2026-12-22T10:02:00Z", input_tokens: 180000, cache_read_tokens: 0 }) + "\n", "utf8");
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "watching");
  assert.equal((await f.raw()).compaction.state, "idle");
  assert.equal((await f.raw()).compaction.compacted, true);

  // New turns climb over 200k again -> triggers second automatic compaction cleanly
  await writeFile(logFile, [
    JSON.stringify({ step_index: 5, type: "CHECKPOINT", created_at: "2026-12-22T10:02:00Z", input_tokens: 180000, cache_read_tokens: 0 }),
    JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", created_at: "2026-12-22T10:10:00Z", model: "gemini-4-neon-xhigh", input_tokens: 50000, cache_read_tokens: 165000 }),
  ].join("\n") + "\n", "utf8");
  assert.equal((await f.tick({ antigravityBrainDir: brainDir })).state, "compacted");
  assert.equal(compactions.length, 2);
});

test("listConversations strips raw summaries and resolveModel handles empty requestedModel and ERROR fail-closed", async () => {
  const idA = randomUUID(), idB = randomUUID(), idArchived = randomUUID();
  const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture-secret", ANTIGRAVITY_AGENTAPI_EXE: path.resolve("language_server.exe") };
  let metaResponse = { executorMetadata: [{ terminationReason: "EXECUTOR_TERMINATION_REASON_MODEL_STOP", cascadeConfig: { plannerConfig: { requestedModel: { model: "" }, planModel: "MODEL_PLACEHOLDER_M468" } } }] };
  const client = antigravityAppClient(env, {
    fetch: async url => {
      if (String(url).endsWith("/ListConversations")) {
        return { ok: true, json: async () => ({ conversations: [
          { id: idA, annotations: { title: "Main controller" }, state: { summary: "SECRET_USER_PROMPT", runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T12:00:00Z" } },
          { id: idArchived, annotations: { title: "Old archived", archived: true }, state: { summary: "SECRET_ARCHIVED", runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T11:00:00Z" } },
          { id: idB, annotations: {}, state: { summary: "SHOULD_NOT_APPEAR", runState: "RUN_STATE_RUNNING", updateTime: "2026-12-23T10:00:00Z" } },
        ] }) };
      }
      if (String(url).endsWith("/GetCascadeModelConfigData")) {
        return { ok: true, json: async () => ({ clientModelConfigs: [
          { modelId: "gemini-4-neon-xhigh", label: "Gemini 4 Neon", modelOrAlias: { model: "MODEL_PLACEHOLDER_M468" } },
        ] }) };
      }
      if (String(url).endsWith("/GetCascadeTrajectoryExecutorMetadatas")) {
        return { ok: true, json: async () => metaResponse };
      }
      return { ok: true, json: async () => ({}) };
    },
  });

  const listed = await client.listConversations();
  assert.equal(listed.length, 2);
  assert.deepEqual(listed[0], { id: idA, title: "Main controller", runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T12:00:00Z" });
  assert.deepEqual(listed[1], { id: idB, title: null, runState: "RUN_STATE_RUNNING", updateTime: "2026-12-23T10:00:00Z" });
  assert.doesNotMatch(JSON.stringify(listed), /SECRET_USER_PROMPT|SHOULD_NOT_APPEAR/);

  // Empty requestedModel.model falls back cleanly to planModel
  assert.equal(await client.resolveModel(idA, null), "MODEL_PLACEHOLDER_M468");

  // Errored latest execution metadata fails closed instead of guessing model
  metaResponse = { executorMetadata: [{ terminationReason: "EXECUTOR_TERMINATION_REASON_ERROR", cascadeConfig: { plannerConfig: { requestedModel: { model: "" }, planModel: "MODEL_PLACEHOLDER_M468" } } }] };
  assert.equal(await client.resolveModel(idA, null), null);
});

test("sidecar discovers unconnected recent chats, filters 14d/40-item window, and auto-compacts without any project connection", async () => {
  const dir = await temporaryDirectory("cli-link-recent-");
  const root = path.join(dir, "store"), brainDir = path.join(dir, "brain"), cfgDir = path.join(dir, "config");
  await mkdir(root, { recursive: true });
  const nowMs = Date.parse("2026-12-23T12:00:00Z");
  const now = () => nowMs;

  const recentHot = randomUUID();
  const recentCold = randomUUID();
  const ancientChat = randomUUID();
  const writeTranscript = async (id, entries) => {
    const logDir = path.join(brainDir, id, ".system_generated", "logs");
    await mkdir(logDir, { recursive: true });
    await writeFile(path.join(logDir, "transcript.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n", "utf8");
  };

  // Hot chat over 320k before enabling -> must NOT trigger backfill compaction; cold chat under threshold
  await writeTranscript(recentHot, [
    { step_index: 8, type: "PLANNER_RESPONSE", created_at: "2026-12-23T11:30:00Z", model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 340000 },
  ]);
  await writeTranscript(recentCold, [
    { step_index: 3, type: "PLANNER_RESPONSE", created_at: "2026-12-23T11:55:00Z", model: "gemini-4-neon-xhigh", input_tokens: 10000, cache_read_tokens: 40000 },
  ]);

  const readCalls = [], compactions = [];
  const client = {
    listConversations: async () => [
      { id: recentHot, title: "reader 03 controller", runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T11:58:00Z" },
      { id: recentCold, title: "Planning chat", runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T11:55:00Z" },
      { id: ancientChat, title: "Ancient chat", runState: "RUN_STATE_IDLE", updateTime: "2026-12-01T00:00:00Z" },
    ],
    readConversation: async id => {
      readCalls.push(id);
      return { id, title: id === recentHot ? "reader 03 controller" : "Planning chat", archived: false, runState: "RUN_STATE_IDLE", updateTime: "2026-12-23T11:58:00Z" };
    },
    readExecution: async () => ({ executionId: "exec-1", reason: "MODEL_STOP", failure: null }),
    resolveModel: async (_id, hint) => hint === "gemini-4-neon-xhigh" ? "MODEL_PLACEHOLDER_M468" : null,
    compact: async (id, opts) => { compactions.push({ id, ...opts }); },
  };

  const service = createAntigravityAppService(root, { client, now, watch: false, antigravityBrainDir: brainDir });
  // Pass 1: global autoCompactAllRecent is false -> discovers recent chats (excluding ancient), ZERO compactions, ZERO readConversation RPCs
  await service.tick();
  const cat = await readAntigravityAppCatalog(root, { now });
  assert.deepEqual(cat.chats.map(c => c.conversationId), [recentHot, recentCold]);
  assert.equal(readCalls.length, 0);
  assert.equal(compactions.length, 0);

  // Enable global auto-manage for all recent chats at 12:00Z (with onEnableSidecar check)
  let sidecarEnabled = 0;
  await configureAntigravityAppSettings(root, { expectedRevision: 0, autoCompactTokens: 320000, autoCompactAllRecent: true }, {
    now, onEnableSidecar: async () => { sidecarEnabled++; },
  });
  assert.equal(sidecarEnabled, 1);

  // Refresh integration recognizes autoCompactAllRecent even with 0 connected project chats
  await installAntigravityAppService(root, { configurationDirectory: cfgDir, nodeExecutable: process.execPath, serviceScript: path.resolve("scripts/antigravity-app-service.mjs") });
  assert.equal((await refreshAntigravityAppIntegration(root, { configurationDirectory: cfgDir, nodeExecutable: process.execPath, serviceScript: path.resolve("scripts/antigravity-app-service.mjs") })).state, "refreshed");

  // Historical hot chat (11:30Z < 12:00Z) still does NOT backfill-compact, and cold chat makes 0 RPCs
  await service.tick();
  assert.equal(compactions.length, 0);
  assert.equal(readCalls.length, 0);

  // Hot chat completes a new turn at 12:01Z over 320k -> auto-compacts automatically with 0 project bindings!
  await writeTranscript(recentHot, [
    { step_index: 8, type: "PLANNER_RESPONSE", created_at: "2026-12-23T11:30:00Z", model: "gemini-4-neon-xhigh", input_tokens: 20000, cache_read_tokens: 340000 },
    { step_index: 9, type: "PLANNER_RESPONSE", created_at: "2026-12-23T12:01:00Z", model: "gemini-4-neon-xhigh", input_tokens: 25000, cache_read_tokens: 345000 },
  ]);
  await service.tick();
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].id, recentHot);
  // Cold chat STILL never called readConversation and never wrote a per-chat file
  assert.ok(!readCalls.includes(recentCold));
  await assert.rejects(readFile(path.join(root, ".runtime", "antigravity-app", "chats", recentCold + ".json")), { code: "ENOENT" });

  // Re-tick on same step does not loop; CHECKPOINT resets state back to idle
  await service.tick();
  assert.equal(compactions.length, 1);
  await writeTranscript(recentHot, [
    { step_index: 9, type: "PLANNER_RESPONSE", created_at: "2026-12-23T12:01:00Z", model: "gemini-4-neon-xhigh", input_tokens: 25000, cache_read_tokens: 345000 },
    { step_index: 10, type: "CHECKPOINT", created_at: "2026-12-23T12:02:00Z", input_tokens: 25000, cache_read_tokens: 345000 },
  ]);
  await service.tick();
  const listedAfter = await listAntigravityAppRecentChats(root, { includeUsage: true, now }, { antigravityBrainDir: brainDir });
  const hotView = listedAfter.find(c => c.conversationId === recentHot);
  assert.equal(hotView.compaction.state, "idle");
  assert.equal(hotView.compaction.compacted, true);

  // Per-chat off prevents auto-compaction, while explicit manual compactNow still runs once
  await configureAntigravityAppChat(root, { conversationId: recentCold, expectedRevision: 0, autoCompactSource: "off", autoCompactTokens: null }, { now });
  await writeTranscript(recentCold, [
    { step_index: 5, type: "PLANNER_RESPONSE", created_at: "2026-12-23T12:05:00Z", model: "gemini-4-neon-xhigh", input_tokens: 350000, cache_read_tokens: 0 },
  ]);
  await service.tick();
  assert.equal(compactions.length, 1);
  await configureAntigravityAppChat(root, { conversationId: recentCold, expectedRevision: 1, compactNow: true }, { now });
  await service.tick();
  assert.equal(compactions.length, 2);
  assert.equal(compactions[1].id, recentCold);

  // Catalog caps at 40 items and skips disk write when unchanged
  const many = Array.from({ length: 50 }, (_, i) => ({
    id: randomUUID(), title: `Chat ${i}`, runState: "RUN_STATE_IDLE",
    updateTime: new Date(nowMs - i * 60000).toISOString(),
  }));
  const firstWrite = await saveAntigravityAppCatalog(root, many, { now });
  assert.equal(firstWrite.chats.length, 40);
  assert.equal(firstWrite.written, true);
  const secondWrite = await saveAntigravityAppCatalog(root, many, { now });
  assert.equal(secondWrite.written, false);

  await service.close();
});
