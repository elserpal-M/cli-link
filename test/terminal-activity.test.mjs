import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyFailure, confirmResume, handleTerminalHook, installTerminalHooks, observeTerminalEvent,
  planRecovery, readResumePlan, readTerminalActivity, resumeReminder } from "../src/terminal-activity.mjs";
import { readMessages, readWorkflowSnapshot, sendMessage } from "../src/workflow.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { remainingResumeWait } from "../src/terminal-activity.mjs";
import { readGuardIncidents } from "../src/guard-incidents.mjs";
import { normalizeRecoveryRules } from "../src/recovery-rules.mjs";

async function sharedClaudeFixture(t) {
  const channels = ["a", "b", "c"].map(id => ({ id, name: id, agentType: "claude" }));
  const f = await fixture(t, { recover: true, status: "running", selectedChannelId: "a", recordedChannel: channels[0],
    channelMode: "shared-fallback", runnerCapabilities: ["live_channel"], runnerPid: 1001, cliPid: 1002, revision: 1, history: [],
    lastHeartbeatAt: "2026-09-12T12:00:00Z", recoverySettings: { settingsSource: "default" } });
  f.deps.isAlive = () => true;
  f.deps.listChannels = async () => channels;
  f.deps.recoveryChannel = ({ terminal }) => channels.find(channel => channel.id === terminal.selectedChannelId);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, fallbackChannelKeys: channels.map(c => `claude:${c.id}`) }, f.deps);
  f.refresh = async () => Object.assign(f.record, JSON.parse(await readFile(f.recordPath, "utf8")));
  return f;
}

test("CC shared fallback consumes its original hook once and stops after exhausting providers", async t => {
  const f = await sharedClaudeFixture(t), session = f.record.nativeSessionId;
  for (const next of ["b", "c"]) {
    const { resume } = await f.observe("StopFailure", { error: "rate_limit" }); assert.ok(resume); f.advance(1000);
    assert.equal(await remainingResumeWait(f.root, f.identity(), resume, f.deps), 0);
    assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), true);
    assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), false);
    await f.refresh(); assert.equal(f.record.selectedChannelId, next); assert.equal(f.record.nativeSessionId, session);
  }
  const { resume } = await f.observe("StopFailure", { error: "rate_limit" }); f.advance(1000);
  assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), false);
  assert.equal((await f.onDisk()).recovery.code, "shared_fallback_exhausted");
  await f.observe("PreToolUse");
  const fresh = await f.observe("StopFailure", { error: "rate_limit" }); f.advance(1000);
  assert.equal(await confirmResume(f.root, f.identity(), fresh.resume, f.deps), true);
  await f.refresh(); assert.equal(f.record.selectedChannelId, "a");
});

for (const scenario of ["quota", "cyber", "billing", "approval", "manual-channel", "disabled-rule", "list-removed", "claim-moved"])
  test(`CC shared fallback rechecks ${scenario} before consuming its hook`, async t => {
    const f = await sharedClaudeFixture(t);
    const failure = scenario === "quota" ? { error: "billing_error", error_details: "HTTP 402 insufficient balance" }
      : scenario === "cyber" ? { error: "unknown", error_details: "cyber policy" }
        : scenario === "billing" ? { error: "billing_error", error_details: "payment required" } : { error: "rate_limit" };
    const { resume } = await f.observe("StopFailure", failure); f.advance(1000);
    if (scenario === "approval") await f.observe("PermissionRequest");
    if (scenario === "manual-channel") { f.record.channelMode = "fixed"; await f.saveRecord(); }
    if (scenario === "disabled-rule") await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { errorRules: { builtin: [], custom: [] } } }, f.deps);
    if (scenario === "list-removed") await configureRecoveryPolicy(f.root, { expectedRevision: 1, fallbackChannelKeys: [] }, f.deps);
    if (scenario === "claim-moved") f.task.attempts++;
    assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), scenario === "quota");
    await f.refresh(); assert.equal(f.record.selectedChannelId, scenario === "quota" ? "b" : "a");
  });

test("CC pending hook consumes no retry after a default rule is disabled", async t => {
  const f = await fixture(t, { recover: true, status: "running", recoverySettings: { settingsSource: "default" } });
  const { resume } = await f.observe("StopFailure", { error: "rate_limit" });
  const before = await f.onDisk(); f.advance(1000);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: { builtin: [], custom: [] } } });
  assert.equal(await remainingResumeWait(f.root, f.identity(), resume, f.deps), null);
  assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), false);
  const after = await f.onDisk(); assert.equal(after.recovery.code, "recovery_rule_disabled");
  assert.equal(after.recoveryStartedAt, before.recoveryStartedAt); assert.equal(after.recovery.claimedAt, undefined);
});

test("CC custom hooks follow defaults, stable identities and final-confirmation opt-outs", async t => {
  const f = await fixture(t, { recover: true, status: "running", recoverySettings: { settingsSource: "default" } });
  const rules = normalizeRecoveryRules(undefined, ["temporary pool busy"]);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: rules } });
  const { resume } = await f.observe("StopFailure", { error: "unknown", error_details: "PRIVATE temporary pool busy" });
  assert.ok(resume); f.advance(1000);
  rules.custom[0].enabled = false;
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: rules } });
  assert.equal(await confirmResume(f.root, f.identity(), resume, f.deps), false);
  assert.doesNotMatch(JSON.stringify(await f.onDisk()), /PRIVATE/);
  assert.equal((await f.observe("StopFailure", { error: "unknown", error_details: "temporary pool busy" })).resume, null);
});

test("repeated refusal hooks keep one incident while a later turn creates another", async t => {
  const f = await fixture(t, { recover: true, status: "running" });
  const error = { error: "unknown", error_details: "cyber policy PRIVATE" };
  await f.observe("StopFailure", error); f.advance(1000); await f.observe("StopFailure", error);
  assert.equal((await readGuardIncidents(f.root)).records.length, 1);
  await f.observe("UserPromptSubmit"); await f.observe("PreToolUse"); f.advance(1000);
  await f.observe("StopFailure", error);
  assert.equal((await readGuardIncidents(f.root)).records.length, 2);
  assert.equal(await readResumePlan(f.root, f.identity()), null);
  assert.doesNotMatch(JSON.stringify(await readGuardIncidents(f.root)), /PRIVATE/);
});

test("a refusal still cancels the old recovery plan when incident storage fails", async t => {
  const f = await fixture(t, { recover: true, status: "running" });
  await f.observe("StopFailure", { error: "overloaded" });
  await writeFile(path.join(f.root, ".runtime", "guard-incidents"), "synthetic unavailable history");
  const result = await f.observe("StopFailure", { error: "unknown", error_details: "cyber policy" });
  assert.equal(result.resume, null); assert.equal(await readResumePlan(f.root, f.identity()), null);
  assert.equal((await f.read()).failure.recovery, "blocked");
});

test("Claude request correlation follows the current prompt through tools and refusal, never the prior prompt or run", async t => {
  const f = await fixture(t, { recover: true, status: "running" });
  await f.observe("UserPromptSubmit");
  const first = (await f.read()).nativeEventId;
  assert.match(first, UUID_PATTERN);
  await f.observe("PreToolUse");
  assert.equal((await f.read()).nativeEventId, first);
  await f.observe("StopFailure", { error: "unknown", error_details: "cyber policy" });
  assert.equal((await readGuardIncidents(f.root)).records[0].nativeEventId, first);
  assert.equal(await readResumePlan(f.root, f.identity()), null);
  await f.observe("UserPromptSubmit");
  const second = (await f.read()).nativeEventId;
  assert.match(second, UUID_PATTERN); assert.notEqual(second, first);
  f.record.runId = randomUUID(); await f.saveRecord();
  await f.observe("SessionStart");
  assert.equal((await f.read()).nativeEventId, undefined);
});

for (const agentType of ["claude", "antigravity"]) test(`${agentType} structured refusal stores only its cause and cancels pending recovery`, async t => {
  const f = await fixture(t, { agentType, recover: true, status: "running" });
  await f.observe("StopFailure", { error: "overloaded" });
  const result = await f.observe("StopFailure", { error: "unknown", error_details: JSON.stringify({
    promptFeedback: { blockReason: "PROHIBITED_CONTENT", blockReasonMessage: "PRIVATE_PROMPT" } }) });
  assert.equal(result.resume, null); assert.equal(await readResumePlan(f.root, f.identity()), null);
  const records = await readGuardIncidents(f.root);
  assert.equal(records.records.length, 1); assert.equal(records.records[0].reason, "PROHIBITED_CONTENT");
  assert.equal(records.records[0].client, agentType === "claude" ? "claude" : "antigravity-cli");
  assert.equal((await f.read()).failure.policyReason, "PROHIBITED_CONTENT");
  assert.doesNotMatch(JSON.stringify([records, await f.onDisk()]), /PRIVATE_PROMPT|blockReasonMessage/);
});

test("a Claude rule extends the owned pending wait, retains constraints on unknown routes and keeps the original plan", async t => {
  const channel={agentType:"claude",id:"a",name:"A"};
  const f=await fixture(t,{recover:true,status:"running",selectedChannelId:"a",recordedChannel:channel,recoverySettings:{settingsSource:"default"}});
  const {resume}=await f.observe("StopFailure",{error:"overloaded"});
  const before=await f.onDisk(); f.advance(1000);
  await configureRecoveryPolicy(f.root,{expectedRevision:0,rules:[{id:"slow",channelKeys:["claude:a"],enabled:true,intervalSeconds:180,maxMinutes:30,disableGoal:true}]},{listChannels:async()=>[channel]});
  assert.equal(await remainingResumeWait(f.root,f.identity(),resume,f.deps),179000);
  assert.equal(await confirmResume(f.root,f.identity(),resume,f.deps),false);
  f.record.selectedChannelId="unknown"; await f.saveRecord();
  f.advance(1000); assert.equal(await remainingResumeWait(f.root,f.identity(),resume,f.deps),178000);
  const after=await f.onDisk();
  assert.equal(after.recoveryStartedAt,before.recoveryStartedAt); assert.equal(after.recovery.planId,before.recovery.planId); assert.equal(after.recovery.attempts,before.recovery.attempts);
  f.advance(178000); assert.equal(await remainingResumeWait(f.root,f.identity(),resume,f.deps),0);
  assert.equal(await confirmResume(f.root,f.identity(),resume,f.deps),true); assert.equal(await confirmResume(f.root,f.identity(),resume,f.deps),false);
});

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-terminal-activity-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    return rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "store");
  const record = { schemaVersion: 1, root, id: randomUUID(), project: "activity-fixture", runId: randomUUID(),
    agentId: "terminal-claude-fixture", agentType: "claude", nativeSessionId: randomUUID(), candidateSessionId: null,
    homeDirectory: path.join(directory, "native home"), cwd: path.join(directory, "source"), ...overrides };
  const recordPath = path.join(root, ".runtime", "terminals", record.project, `${record.id}.json`);
  await mkdir(path.dirname(recordPath), { recursive: true });
  await mkdir(record.homeDirectory);
  await mkdir(record.cwd);
  const saveRecord = () => writeFile(recordPath, JSON.stringify(record));
  await saveRecord();
  const task = { id: "task-current", project: record.project, status: "in_progress", assignedAgentId: record.agentId,
    targetAgentId: record.agentId, revision: 4, attempts: 1, maxAttempts: 1,
    execution: { agentId: record.agentId, attempt: 1 }, instructions: [] };
  const tasks = [task];
  const messages = [];
  const calls = [];
  let clock = Date.parse("2026-09-12T12:00:00Z");
  const deps = { now: () => clock, listTasks: async (store, project) => {
    assert.equal(store, root); assert.equal(project, record.project); return structuredClone(tasks);
  }, readMessages: async (store, input) => { calls.push(input); assert.equal(store, root); return structuredClone(messages); } };
  const identity = () => ({ project: record.project, terminalId: record.id, runId: record.runId });
  const session = () => state.sessionId ?? record.nativeSessionId ?? record.candidateSessionId;
  const event = (name = "PostToolUse", extra = {}) => ({ hook_event_name: name, session_id: session(),
    cwd: record.cwd, tool_name: "Bash", ...extra });
  const message = (extra = {}) => ({ id: "message-current", project: record.project, taskId: task.id,
    toAgentId: record.agentId, fromAgentId: "desktop-controller", status: "unread", body: "private-fixture-message", ...extra });
  const invoke = (name, extra) => handleTerminalHook(root, identity(), event(name, extra), deps);
  // The hook entry itself, which is what the hook script calls: it reports what to print and, only
  // for the event it just accepted, the resume plan that event created.
  const observe = (name, extra) => observeTerminalEvent(root, identity(), event(name, extra), deps);
  // Reading through the same clock the hooks were written against is what lets a test hold the
  // record still and move only the observer, which is how an expiry that never happens shows up.
  const read = () => readTerminalActivity(record, deps);
  const activityPath = path.join(record.homeDirectory, "bridge-activity.json");
  const onDisk = async () => JSON.parse(await readFile(activityPath, "utf8"));
  const state = { directory, root, record, recordPath, saveRecord, task, tasks, messages, calls, deps, identity, event, message, invoke,
    observe, read, activityPath, onDisk, sessionId: null, advance: (ms) => { clock += ms; } };
  return state;
}

test("a startup task's ready notice is not injected twice, while later ready events and questions remain visible", async t => {
  const f = await fixture(t, { launchTaskId: "task-current", launchRequestedAt: "2026-09-12T12:00:00Z" });
  f.task.status = "pending"; f.task.assignedAgentId = null;
  const ready = f.message({ fromAgentId: "bridge-coordinator", kind: "status", event: "task_ready", createdAt: "2026-09-12T11:59:59Z" });
  f.messages.push(ready);
  assert.deepEqual((await f.observe("SessionStart")).output, {});
  assert.deepEqual((await f.observe("Stop")).output, {});
  assert.equal(ready.status, "unread", "suppression does not acknowledge or remove the original notice");
  f.messages.push(f.message({ id: "message-question", kind: "question", createdAt: "2026-09-12T11:59:59Z" }));
  const question = (await f.observe("PostToolUse")).output.hookSpecificOutput.additionalContext;
  assert.match(question, /message-question/); assert.doesNotMatch(question, /message-current/);
  f.messages.push({ ...ready, id: "message-later-ready", createdAt: "2026-09-12T12:00:01Z" });
  const later = (await f.observe("PostToolUse")).output.hookSpecificOutput.additionalContext;
  assert.match(later, /message-later-ready/);
  assert.match(later, /afterCreatedAt=2026-09-12T12:00:00\.999Z/);
  assert.doesNotMatch(later, /message-question/);
});

const codexFixture = (t, overrides = {}) => fixture(t, { agentType: "codex", agentId: "terminal-codex-fixture",
  nativeSessionId: null, candidateSessionId: null, previousNativeSessionIds: [], ...overrides });

for (const agentType of ["codex", "claude"]) {
  test(`${agentType} compaction restores active work but does not turn manual idle or permission waits into work`, async t => {
    const f = await fixture(t, { agentType });
    await f.observe("PreToolUse");
    await f.observe("PreCompact", { trigger: "auto" });
    await f.observe("PostCompact", { trigger: "auto" });
    await f.observe("SessionStart", { source: "compact" });
    assert.equal((await f.read()).phase, "working");
    await f.observe("Stop");
    await f.observe("PreCompact", { trigger: "manual" });
    await f.observe("PostCompact", { trigger: "manual" });
    await f.observe("SessionStart", { source: "compact" });
    assert.equal((await f.read()).phase, "idle");
    await f.observe("PreCompact", { trigger: "auto" });
    await f.observe("PermissionRequest");
    await f.observe("SessionStart", { source: "compact" });
    assert.equal((await f.read()).phase, "needs_input");
  });
}

for (const agentType of ["claude", "antigravity"]) {
  test(`${agentType} model tool progress ends a failure episode without a successful final answer`, async t => {
    const f = await fixture(t, { agentType, recover: true, status: "running", recoverySettings: { intervalSeconds: 180, maxMinutes: 30 } });
    await f.observe("StopFailure", { error: "overloaded" });
    const start = (await f.onDisk()).recoveryStartedAt;
    f.advance(180000); await f.observe("PreToolUse");
    assert.equal((await f.onDisk()).recoveryStartedAt, undefined);
    assert.equal((await f.read()).recovery.attempts, 0);
    f.advance(3600000);
    const later = await f.observe("StopFailure", { error: "overloaded" });
    assert.ok(later.resume); assert.equal(later.resume.waitMs, 180000);
    assert.notEqual((await f.onDisk()).recoveryStartedAt, start);
    assert.equal(later.resume.attempt, 1);
  });
}

test("native startup receipt survives subsequent activity and cannot be replaced by a late Stop", async t => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID(), status: "running" });
  await f.observe("SessionStart", { source: "resume" });
  const first = (await f.read()).nativeStartAt;
  assert.ok(first);
  f.advance(1000); await f.observe("Stop");
  assert.equal((await f.read()).nativeStartAt, first);
  f.advance(1000); await f.observe("SessionStart", { source: "compact" });
  assert.equal((await f.read()).nativeStartAt, first, "compaction does not confirm a process reload");
  f.advance(1000); await f.observe("SessionStart", { source: "resume" });
  assert.notEqual((await f.read()).nativeStartAt, first);
});

test("hook feedback reuses one bounded workflow snapshot for task and mailbox selection", async t => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID() });
  let reads = 0;
  const message = f.message({ createdAt: new Date(f.deps.now()).toISOString() });
  await observeTerminalEvent(f.root, f.identity(), f.event(), { now: f.deps.now,
    readWorkflowSnapshot: async (_root, _project, options) => {
      reads++; assert.equal(options.waitMs, 750); assert.equal(options.metadataOnly, true);
      return { tasks: f.tasks, messages: [message] };
    } });
  assert.equal(reads, 1);
  assert.deepEqual((await f.read()).pendingMessageIds, [message.id]);
});

test("Codex turn hooks reuse only the same committed mailbox and read new mail, a new session and compacted claims afresh", async t => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID() });
  const file = path.join(f.root, f.record.project, "workflow-state.json");
  await mkdir(path.dirname(file), { recursive: true });
  const save = () => writeFile(file, JSON.stringify({ schemaVersion: 2, tasks: f.tasks, messages: f.messages, agents: [], packets: [] }));
  await save();
  let reads = 0;
  const deps = { now: f.deps.now, readWorkflowSnapshot: async (...args) => { reads++; return readWorkflowSnapshot(...args); } };
  const observe = (name, extra) => { f.advance(1000); return observeTerminalEvent(f.root, f.identity(), f.event(name, extra), deps); };
  await observe("SessionStart", { source: "startup" });
  const first = await f.read();
  for (const [event, phase] of [["UserPromptSubmit", "working"], ["PreToolUse", "working"], ["PostToolUse", "working"], ["Stop", "idle"]]) {
    assert.deepEqual((await observe(event)).output, {});
    assert.equal((await f.read()).phase, phase);
  }
  assert.equal(reads, 1);
  assert.equal((await f.read()).mailboxCheckedAt, first.mailboxCheckedAt);
  f.messages.push(f.message({ createdAt: new Date(f.deps.now()).toISOString() }));
  await save();
  await observe("Stop");
  assert.equal(reads, 2);
  assert.deepEqual((await f.read()).pendingMessageIds, ["message-current"]);
  f.messages[0].status = "acked";
  await save();
  await observe("UserPromptSubmit");
  assert.deepEqual((await f.read()).pendingMessageIds, []);
  assert.match((await observe("SessionStart", { source: "compact" })).output.hookSpecificOutput.additionalContext, /attempt 1/);
  assert.equal(reads, 4);
  f.record.nativeSessionId = randomUUID();
  await f.saveRecord();
  await observe("PostToolUse");
  assert.equal(reads, 5);
  f.record.launchTaskId = "different-start";
  await f.saveRecord();
  await observe("PostToolUse");
  assert.equal(reads, 6);
  const { mailboxSource, ...legacy } = await f.onDisk();
  assert.ok(mailboxSource);
  await writeFile(f.activityPath, JSON.stringify(legacy));
  await observe("PostToolUse");
  assert.equal(reads, 7);
});

for (const agentType of ["codex", "claude"]) {
  test(`${agentType} hook metadata keeps feedback and compacted task context without decoding the entire history`, async t => {
    const f = await fixture(t, { agentType });
    f.task.goal = "PRIVATE_GOAL";
    f.task.checkpoint = { summary: "PRIVATE_CHECKPOINT" };
    f.task.run = { terminalId: f.record.id, runId: f.record.runId };
    f.task.instructions = [{ requestId: "queued-instruction", status: "queued", body: "PRIVATE_INSTRUCTION" }];
    const state = { schemaVersion: 2, revision: 1, agents: [], tasks: f.tasks,
      messages: [f.message({ createdAt: new Date(f.deps.now()).toISOString() })],
      packets: Array.from({ length: 60 }, (_, i) => ({ id: `old-${i}`, body: "PRIVATE_HISTORY ".repeat(1000) })) };
    const file = path.join(f.root, f.record.project, "workflow-state.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(state));
    const originalRead = fs.readFile, before = await originalRead(file), decoded = [];
    fs.readFile = async (name, ...args) => {
      const value = await originalRead(name, ...args);
      if (path.resolve(String(name)) === file && Buffer.isBuffer(value)) {
        const toString = value.toString;
        value.toString = function (...args) { decoded.push((args[2] ?? this.length) - (args[1] ?? 0)); return toString.apply(this, args); };
      }
      return value;
    };
    syncBuiltinESMExports();
    try {
      for (const [name, extra] of [["PostToolUse", {}], ["SessionStart", { source: "compact" }]]) {
        const event = f.event(name, { ...extra, turn_id: randomUUID() });
        const full = await observeTerminalEvent(f.root, f.identity(), event, {
          now: f.deps.now, readWorkflowSnapshot: async () => structuredClone(state),
        });
        const activity = await f.onDisk();
        await rm(f.activityPath);
        const projected = await observeTerminalEvent(f.root, f.identity(), event, { now: f.deps.now });
        assert.deepEqual(projected, full);
        assert.deepEqual(await f.onDisk(), activity);
        assert.deepEqual(activity.pendingMessageIds, ["message-current"]);
        assert.deepEqual(activity.pendingInstructionIds, [{ taskId: "task-current", instructionId: "queued-instruction" }]);
        if (name === "SessionStart") assert.match(projected.output.hookSpecificOutput.additionalContext, /attempt 1/);
        assert.doesNotMatch(JSON.stringify(projected), /PRIVATE|private-fixture-message/);
        await rm(f.activityPath);
      }
      assert.ok(decoded.length > 0);
      assert.ok(Math.max(...decoded) < before.length / 20, "Hook metadata must not decode one complete history string");
      assert.deepEqual(await originalRead(file), before);
    } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
  });
}

for (const newerEvent of ["PreToolUse", "Interrupt", "PermissionRequest"]) {
test(`a delayed mailbox snapshot cannot hold up or overwrite a newer ${newerEvent}`, async t => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID() });
  const entered = Promise.withResolvers(), snapshot = Promise.withResolvers();
  const delayed = observeTerminalEvent(f.root, f.identity(), f.event("PostToolUse"), {
    now: f.deps.now, readWorkflowSnapshot: async () => { entered.resolve(); return snapshot.promise; },
  });
  await entered.promise;
  let newer, before;
  try {
    f.advance(1000);
    newer = await observeTerminalEvent(f.root, f.identity(), f.event(newerEvent), { now: f.deps.now });
    before = await readFile(f.activityPath, "utf8");
  } finally {
    snapshot.resolve({ tasks: f.tasks, messages: [] });
    await delayed;
  }
  assert.deepEqual(newer, { output: {}, resume: null });
  assert.equal(JSON.parse(before).event, newerEvent);
  assert.equal(await readFile(f.activityPath, "utf8"), before);
  f.advance(1000);
  const message = f.message({ createdAt: new Date(f.deps.now()).toISOString() });
  await observeTerminalEvent(f.root, f.identity(), f.event(), { now: f.deps.now,
    readWorkflowSnapshot: async () => ({ tasks: f.tasks, messages: [message] }) });
  assert.deepEqual((await f.read()).pendingMessageIds, [message.id], "mail is refreshed at the next boundary, not acknowledged or discarded");
});
}

test("a snapshot from a replaced native run cannot write activity or deliver its mail", async t => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID() });
  await f.observe("PreToolUse");
  const before = await readFile(f.activityPath, "utf8");
  const entered = Promise.withResolvers(), snapshot = Promise.withResolvers();
  const delayed = observeTerminalEvent(f.root, f.identity(), f.event("PostToolUse"), {
    now: f.deps.now, readWorkflowSnapshot: async () => { entered.resolve(); return snapshot.promise; },
  });
  await entered.promise;
  f.record.runId = randomUUID(); await f.saveRecord();
  snapshot.resolve({ tasks: f.tasks, messages: [f.message()] });
  assert.deepEqual(await delayed, { output: {}, resume: null });
  assert.equal(await readFile(f.activityPath, "utf8"), before);
});

for (const error of ["rate_limit", "cyber"]) {
test(`a delayed normal hook retains a newer ${error} observation`, async t => {
  const f = await fixture(t, { recover: true });
  const entered = Promise.withResolvers(), snapshot = Promise.withResolvers();
  const delayed = observeTerminalEvent(f.root, f.identity(), f.event("PostToolUse"), {
    now: f.deps.now, readWorkflowSnapshot: async () => { entered.resolve(); return snapshot.promise; },
  });
  await entered.promise;
  let before;
  try {
    f.advance(1000);
    await f.observe("StopFailure", error === "cyber" ? { error: "unknown", error_details: "cyber policy PRIVATE" } : { error });
    before = await readFile(f.activityPath, "utf8");
  } finally { snapshot.resolve({ tasks: f.tasks, messages: [] }); }
  assert.deepEqual(await delayed, { output: {}, resume: null });
  assert.equal(await readFile(f.activityPath, "utf8"), before);
  if (error === "cyber") {
    assert.equal((await readGuardIncidents(f.root)).records.length, 1);
    assert.equal(await readResumePlan(f.root, f.identity()), null);
    assert.doesNotMatch(before, /PRIVATE/);
  } else assert.ok(await readResumePlan(f.root, f.identity(), f.deps));
});
}

test("a busy workflow preserves core hook activity but cannot authorize recovery or a foreign cwd", async t => {
  const f = await fixture(t, { recover: true });
  const deps = { now: f.deps.now, readWorkflowSnapshot: async () => {
    throw Object.assign(new Error("busy"), { code: "LOCK_BUSY" });
  } };
  const observe = event => observeTerminalEvent(f.root, f.identity(), event, deps);
  assert.deepEqual(await observe(f.event("UserPromptSubmit")), { output: {}, resume: null });
  assert.equal((await f.read()).event, "UserPromptSubmit");
  const result = await observe(f.event("StopFailure", { error: "api_error" }));
  assert.equal(result.resume, null);
  assert.equal((await f.read()).phase, "error");
  assert.equal((await f.onDisk()).recovery.attempts, 0);
  const before = await readFile(f.activityPath, "utf8");
  await observe(f.event("PostToolUse", { cwd: f.directory }));
  assert.equal(await readFile(f.activityPath, "utf8"), before);
});

test("custom Claude errors keep only a rule classification and retain authentication boundaries", async t => {
  const f = await fixture(t, { recover: true, recoverySettings: { retryableErrors: ["temporary [pool].* busy"] } });
  await f.observe("StopFailure", { error: "unknown_provider_error", error_details: "PRIVATE_DETAIL TEMPORARY [POOL].* BUSY" });
  assert.deepEqual((await f.read()).failure, { error: "custom", recovery: "transient", rule: 0,
    category: "custom", ruleKey: "53db28bfdf8783ba0d3816d2649d14019ed8031bbc1651c7a36c9eff7a56b024" });
  assert.equal((await f.onDisk()).recovery.state, "waiting");
  assert.doesNotMatch(await readFile(f.activityPath, "utf8"), /PRIVATE_DETAIL|temporary|pool/i);
  f.advance(1000);
  await f.observe("StopFailure", { error: "authentication_failed", error_details: "PRIVATE_DETAIL temporary [pool].* busy" });
  assert.notEqual((await f.read()).failure.recovery, "transient");
  assert.doesNotMatch(await readFile(f.activityPath, "utf8"), /PRIVATE_DETAIL|temporary|pool/i);
});

test("installing terminal hooks preserves other settings and replaces only this terminal's hooks", async (t) => {
  const f = await fixture(t);
  const settingsPath = path.join(f.record.homeDirectory, "settings.json");
  const userHook = { type: "command", command: "user-hook.exe", args: ["user argument"], timeout: 9 };
  await writeFile(settingsPath, JSON.stringify({ permissions: { defaultMode: "bypassPermissions" }, env: { PRIVATE_FIXTURE: "preserve-me" },
    hooks: { PostToolUse: [{ matcher: "Bash", hooks: [userHook] }], CustomEvent: [{ hooks: [{ type: "prompt", prompt: "preserve user hook" }] }] } }));
  const first = await installTerminalHooks(f.record);
  assert.equal(first.installed, true);
  const installed = JSON.parse(await readFile(settingsPath, "utf8"));
  const bridgeHook = installed.hooks.PostToolUse.flatMap(group => group.hooks)
    .find(hook => hook.args?.includes(f.record.id) && !hook.args.includes("--image"));
  assert.equal(bridgeHook.command, process.execPath);
  assert.equal(bridgeHook.args.includes(f.record.homeDirectory), false);
  assert.ok(bridgeHook.args.includes(f.root));
  assert.equal(bridgeHook.async, undefined);
  assert.equal(bridgeHook.asyncRewake, undefined);
  const otherTerminalHook = structuredClone(bridgeHook);
  otherTerminalHook.args[otherTerminalHook.args.indexOf("--terminal-id") + 1] = randomUUID();
  installed.hooks.PostToolUse[0].hooks.push(otherTerminalHook);
  await writeFile(settingsPath, JSON.stringify(installed));
  const oldRun = f.record.runId;
  f.record.runId = randomUUID();
  await installTerminalHooks(f.record);
  await installTerminalHooks(f.record);
  const updated = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.deepEqual(updated.permissions, { defaultMode: "bypassPermissions" });
  assert.deepEqual(updated.env, { PRIVATE_FIXTURE: "preserve-me" });
  assert.deepEqual(updated.hooks.CustomEvent, installed.hooks.CustomEvent);
  assert.deepEqual(updated.hooks.PostToolUse[0].hooks, [userHook, otherTerminalHook]);
  const own = updated.hooks.PostToolUse.flatMap((group) => group.hooks).filter((hook) => hook.args?.includes(f.record.id));
  assert.equal(own.length, 2);
  assert(own.every(hook => hook.args.includes(f.record.runId) && !hook.args.includes(oldRun)));
  assert.equal(own.find(hook => !hook.args.includes("--image")).timeout, 15);
  assert.equal(own.find(hook => hook.args.includes("--image")).timeout, 15);
  assert.equal(updated.hooks.PostToolUse.find(group => group.hooks.some(hook => hook.args?.includes("--image"))).matcher, "^Read$");
  for (const name of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUseFailure", "PermissionRequest", "Stop", "StopFailure", "PreCompact", "PostCompact", "SessionEnd"])
    assert.equal(updated.hooks[name].length, name === "SessionStart" ? 2 : 1);
  assert.deepEqual(await installTerminalHooks({ ...f.record, agentType: "gemini" }), { installed: false, reason: "unsupported_agent" });
});

test("Codex hooks install one trusted command per observed event and stay byte-identical across a resume", async (t) => {
  const f = await codexFixture(t);
  const hooksPath = path.join(f.record.homeDirectory, "hooks.json");
  const userHook = { type: "command", command: "\"user-hook.exe\" --user", timeout: 9 };
  const userCompactHook = { type: "command", command: "\"user-compact.exe\"" };
  await writeFile(hooksPath, JSON.stringify({ version: 1, hooks: {
    PreToolUse: [{ hooks: [userHook] }], PostCompact: [{ hooks: [userCompactHook] }] } }));
  const result = await installTerminalHooks(f.record);
  assert.equal(result.settingsPath, hooksPath);
  assert.deepEqual([...result.events].sort(), ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
    "PermissionRequest", "Stop", "PreCompact", "PostCompact", "Interrupt", "SessionEnd"].sort());
  const installed = JSON.parse(await readFile(hooksPath, "utf8"));
  assert.equal(installed.version, 1);
  assert.deepEqual(installed.hooks.PreToolUse[0].hooks, [userHook]);
  assert.deepEqual(installed.hooks.PostCompact[0].hooks, [userCompactHook]);
  assert.equal(installed.hooks.PostCompact.length, 2);
  assert.equal(installed.hooks.PreCompact.length, 1);
  // Child lifecycle and notifications remain outside this window's hooks.
  for (const name of ["SubagentStart", "SubagentStop", "Notification"]) assert.equal(installed.hooks[name], undefined);
  assert.equal(await readFile(path.join(f.record.homeDirectory, "settings.json"), "utf8").catch((error) => error.code), "ENOENT");
  const bridgeHook = installed.hooks.PreToolUse.at(-1).hooks[0];
  assert.equal(typeof bridgeHook.command, "string");
  assert.equal(bridgeHook.commandWindows, `& ${bridgeHook.command}`);
  assert.equal(bridgeHook.args, undefined);
  assert.ok(bridgeHook.command.includes(f.record.id));
  assert.ok(bridgeHook.command.includes(f.root.replaceAll("\\", "/")));
  assert.equal(bridgeHook.timeout, 15);
  for (const name of result.events) assert.equal(installed.hooks[name].at(-1).hooks[0].statusMessage, `CLI Link · ${name}`);
  // A stable command keeps the one-time hook trust valid, so the run never appears in it.
  assert.equal(bridgeHook.command.includes("--run-id"), false);
  assert.equal(bridgeHook.command.includes(f.record.runId), false);
  for (const name of ["SessionEnd", "Interrupt"]) assert.equal(installed.hooks[name].at(-1).hooks[0].timeout, 3);
  const content = await readFile(hooksPath, "utf8");
  const legacy = structuredClone(installed);
  for (const name of result.events) {
    const handler = legacy.hooks[name].at(-1).hooks[0];
    if (handler.timeout === 15) handler.timeout = 5;
  }
  await writeFile(hooksPath, JSON.stringify(legacy));
  await installTerminalHooks(f.record);
  assert.equal(await readFile(hooksPath, "utf8"), content, "upgrade exact owned handlers without changing commands");
  f.record.runId = randomUUID();
  await installTerminalHooks(f.record);
  assert.equal(await readFile(hooksPath, "utf8"), content);
  const foreignId = randomUUID();
  const foreign = { ...bridgeHook, command: bridgeHook.command.replace(f.record.id, foreignId),
    commandWindows: bridgeHook.commandWindows.replace(f.record.id, foreignId) };
  installed.hooks.PreToolUse[0].hooks.push(foreign);
  await writeFile(hooksPath, JSON.stringify(installed, null, 2) + "\n");
  await installTerminalHooks(f.record);
  const updated = JSON.parse(await readFile(hooksPath, "utf8"));
  assert.equal(updated.version, 1);
  assert.deepEqual(updated.hooks.PreToolUse[0].hooks, [userHook, foreign]);
  assert.deepEqual(updated.hooks.PostCompact[0].hooks, [userCompactHook]);
  assert.equal(updated.hooks.PostCompact.length, 2);
  for (const name of result.events) {
    assert.equal(updated.hooks[name].filter((group) => group.hooks.some((hook) => hook.command?.includes(f.record.id))).length, 1, name);
  }
});

test("hot hook configuration across portable releases removes only this window's old Bridge hooks", async t => {
  for (const agentType of ["claude", "codex"]) await t.test(agentType, async t => {
    const f = await fixture(t, { agentType });
    const script = release => path.join(f.directory, "installation", "releases", release.repeat(20), "app", "scripts", "terminal-hook.mjs");
    const oldScript = script("a"), newScript = script("b");
    const installed = await installTerminalHooks(f.record, { hookScript: oldScript });
    const document = JSON.parse(await readFile(installed.settingsPath, "utf8"));
    const original = document.hooks.PreToolUse.at(-1).hooks[0];
    const foreign = structuredClone(original), user = structuredClone(original);
    const userScript = path.join(f.directory, "user-scripts", "terminal-hook.mjs");
    if (agentType === "claude") {
      foreign.args[foreign.args.indexOf("--terminal-id") + 1] = randomUUID();
      user.args[user.args.indexOf("--no-warnings") + 1] = userScript;
    } else {
      const foreignId = randomUUID();
      for (const field of ["command", "commandWindows"]) {
        foreign[field] = foreign[field].replace(f.record.id, foreignId);
        user[field] = user[field].replace(oldScript.replaceAll("\\", "/"), userScript.replaceAll("\\", "/"));
      }
    }
    document.hooks.PreToolUse.unshift({ hooks: [foreign, user] });
    await writeFile(installed.settingsPath, JSON.stringify(document));
    await installTerminalHooks({ ...f.record, recover: true }, { hookScript: newScript });
    const updatedText = await readFile(installed.settingsPath, "utf8"), updated = JSON.parse(updatedText);
    assert.deepEqual(updated.hooks.PreToolUse[0].hooks, [foreign, user]);
    for (const event of installed.events) {
      const hooks = updated.hooks[event].flatMap(group => group.hooks);
      const own = hooks.filter(hook => agentType === "claude" ? hook.args?.includes(newScript)
        : hook.command?.includes(newScript.replaceAll("\\", "/")));
      const ownCount = agentType === "claude" && ["SessionStart", "PostToolUse"].includes(event) ? 2 : 1;
      assert.equal(own.length, ownCount, event);
      assert.equal(hooks.length, ownCount + (event === "PreToolUse" ? 2 : 0), "no extra hook from the old release survives");
    }
    if (agentType === "claude") assert.equal(updated.hooks.StopFailure[0].hooks[0].asyncRewake, true);
    await installTerminalHooks({ ...f.record, recover: true }, { hookScript: newScript });
    assert.equal(await readFile(installed.settingsPath, "utf8"), updatedText);
  });
});

test("switching from a source checkout to a portable release replaces only the registered window's hooks", async context => {
  for (const agentType of ["claude", "codex"]) await context.test(agentType, async child => {
    const sample = await fixture(child, { agentType, autoReceive: true });
    const source = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
    const portable = path.join(sample.directory, "releases", "a".repeat(20), "app", "scripts", "terminal-hook.mjs");
    const installed = await installTerminalHooks(sample.record, { hookScript: source });
    const document = JSON.parse(await readFile(installed.settingsPath, "utf8"));
    const sameName = path.join(sample.directory, "other", "scripts", "terminal-hook.mjs");
    await mkdir(path.dirname(sameName), { recursive: true });
    await writeFile(path.join(sample.directory, "other", "package.json"), JSON.stringify({ name: "unrelated" }));
    await fs.copyFile(source, sameName);
    const unrelated = path.join(sample.directory, "unrelated", "scripts", "terminal-hook.mjs");
    await mkdir(path.dirname(unrelated), { recursive: true });
    await writeFile(path.join(sample.directory, "unrelated", "package.json"), JSON.stringify({ name: "kelivo-project-context-mcp" }));
    await writeFile(unrelated, "throw new Error('not a bridge hook');");
    const missing = path.join(sample.directory, "missing", "scripts", "terminal-hook.mjs");
    const original = document.hooks.PreToolUse[0].hooks[0];
    const change = (before, after) => {
      const hook = structuredClone(original);
      if (agentType === "claude") hook.args[hook.args.indexOf(before)] = after;
      else for (const field of ["command", "commandWindows"]) {
        hook[field] = hook[field].replace(before.replaceAll("\\", "/"), after.replaceAll("\\", "/"));
      }
      return hook;
    };
    const custom = structuredClone(original);
    if (agentType === "claude") custom.args.push("--custom");
    else custom.commandWindows = "other-command";
    const keep = [change(source, sameName), change(source, unrelated), change(source, missing), change(sample.record.id, randomUUID()),
      change(sample.record.project, "another-project"), change(sample.root, sample.directory), custom];
    document.hooks.PreToolUse.unshift({ matcher: "custom", hooks: [...keep, original] });
    if (agentType === "codex") {
      for (const groups of Object.values(document.hooks)) {
        for (const group of groups) for (const hook of group.hooks) delete hook.statusMessage;
      }
    }
    await writeFile(installed.settingsPath, JSON.stringify(document));
    const reopened = { ...sample.record, runId: randomUUID() };
    await installTerminalHooks(reopened, { hookScript: portable });
    const text = await readFile(installed.settingsPath, "utf8");
    const migrated = JSON.parse(text);
    assert.deepEqual(migrated.hooks.PreToolUse.shift(), { matcher: "custom", hooks: keep });
    const clean = await installTerminalHooks({ ...reopened, homeDirectory: path.join(sample.directory, "fresh") }, { hookScript: portable });
    assert.deepEqual(migrated, JSON.parse(await readFile(clean.settingsPath, "utf8")));
    await installTerminalHooks(reopened, { hookScript: portable });
    assert.equal(await readFile(installed.settingsPath, "utf8"), text);
  });
});

test("Codex activity observes only this window's own current session and rejects foreign, stale and child events", async (t) => {
  const f = await codexFixture(t);
  const abandoned = randomUUID();
  f.record.previousNativeSessionIds = [abandoned];
  await f.saveRecord();
  f.sessionId = randomUUID();
  for (const extra of [{ session_id: abandoned }, { session_id: "not-a-uuid" }, { cwd: path.join(f.directory, "unrelated") },
    { agent_id: "child-agent", agent_type: "reviewer" }, { agent_transcript_path: path.join(f.directory, "child.jsonl") }])
    assert.deepEqual(await f.invoke("PostToolUse", extra), {});
  // Claude-only names and Codex child lifecycle events never describe this window's own turn.
  for (const name of ["PostToolUseFailure", "StopFailure", "Notification", "SubagentStart", "SubagentStop"])
    assert.deepEqual(await f.invoke(name, { notification_type: "permission_prompt" }), {});
  assert.deepEqual(await handleTerminalHook(f.root, { ...f.identity(), runId: randomUUID() }, f.event(), f.deps), {});
  assert.equal(f.calls.length, 0);
  assert.equal(await readTerminalActivity(f.record), null);
  await f.invoke("PreToolUse");
  const activity = await readTerminalActivity(f.record);
  assert.equal(activity.source, "codex_hook");
  assert.equal(activity.phase, "working");
  assert.equal(activity.sessionId, f.sessionId);
  // Once the runner records a native session, only that exact session keeps reporting.
  assert.equal((await readTerminalActivity({ ...f.record, nativeSessionId: f.sessionId })).phase, "working");
  assert.equal(await readTerminalActivity({ ...f.record, nativeSessionId: randomUUID() }), null);
  assert.equal(await readTerminalActivity({ ...f.record, previousNativeSessionIds: [f.sessionId] }), null);
  assert.equal(await readTerminalActivity({ ...f.record, runId: randomUUID() }), null);
  assert.equal(await readTerminalActivity({ ...f.record, agentType: "claude", nativeSessionId: f.sessionId }), null);
});

test("Codex activity reports its own lifecycle phases including an interrupted turn", async (t) => {
  const f = await codexFixture(t);
  f.sessionId = randomUUID();
  for (const [name, expected] of [["SessionStart", "idle"], ["UserPromptSubmit", "working"], ["PreToolUse", "working"],
    ["PermissionRequest", "needs_input"], ["PostToolUse", "working"], ["Interrupt", "idle"], ["Stop", "idle"], ["SessionEnd", "exited"]]) {
    f.advance(1000);
    assert.deepEqual(await f.invoke(name), {}, name);
    const activity = await readTerminalActivity(f.record);
    assert.equal(activity.phase, expected, name);
    assert.equal(activity.event, name, name);
    assert.equal(activity.source, "codex_hook", name);
  }
  const last = await readTerminalActivity(f.record);
  f.advance(60 * 60 * 1000);
  assert.deepEqual(await readTerminalActivity(f.record), last);
});

test("a new Codex run pins its first observed session until native discovery confirms an owner", async (t) => {
  const f = await codexFixture(t);
  f.sessionId = randomUUID();
  await f.invoke("PreToolUse");
  const activityPath = path.join(f.record.homeDirectory, "bridge-activity.json");
  const before = await readFile(activityPath);
  const foreign = randomUUID();
  for (const name of ["SessionStart", "PostToolUse", "SessionEnd"]) {
    await f.invoke(name, { session_id: foreign });
    assert.deepEqual(await readFile(activityPath), before, name);
  }
  assert.equal(f.calls.length, 0);
  await f.invoke("PermissionRequest");
  assert.equal((await readTerminalActivity(f.record)).phase, "needs_input");
  // A subsequently confirmed native owner, rather than an arbitrary callback, can change it.
  f.record.nativeSessionId = foreign;
  await f.saveRecord();
  await f.invoke("PreToolUse", { session_id: foreign });
  assert.equal((await readTerminalActivity(f.record)).sessionId, foreign);
  f.record.nativeSessionId = null;
  f.record.runId = randomUUID();
  await f.saveRecord();
  f.sessionId = randomUUID();
  await f.invoke("SessionStart");
  assert.equal((await readTerminalActivity(f.record)).sessionId, f.sessionId);
});

test("concurrent first Codex callbacks cannot replace the session that acquired the activity lock", async (t) => {
  const f = await codexFixture(t);
  const sessions = [randomUUID(), randomUUID()];
  await Promise.all(sessions.map(session_id => f.invoke("PostToolUse", { session_id })));
  const activity = await readTerminalActivity(f.record);
  assert.ok(sessions.includes(activity.sessionId));
  assert.equal(f.calls.length, 2, "one accepted event reads current-task mail and direct mail");
  await f.invoke("SessionEnd", { session_id: sessions.find(id => id !== activity.sessionId) });
  assert.deepEqual(await readTerminalActivity(f.record), activity);
});

test("a Codex window surfaces pending feedback in the panel without writing into its turn", async (t) => {
  const f = await codexFixture(t);
  f.sessionId = randomUUID();
  f.task.instructions.push({ requestId: "instruction-codex", status: "queued", body: "private-fixture-instruction" });
  f.messages.push(f.message());
  const before = structuredClone({ tasks: f.tasks, messages: f.messages });
  const recordBefore = await readFile(f.recordPath);
  assert.deepEqual(await f.invoke("PostToolUse", { prompt: "private-fixture-prompt", tool_input: { command: "private-fixture-command" },
    tool_response: "private-fixture-output", last_assistant_message: "private-fixture-answer" }), {});
  const activity = await readTerminalActivity(f.record);
  assert.deepEqual(activity.pendingMessageIds, ["message-current"]);
  assert.deepEqual(activity.pendingInstructionIds, [{ taskId: f.task.id, instructionId: "instruction-codex" }]);
  assert.equal(activity.tool, "Bash");
  assert.ok(activity.mailboxCheckedAt);
  assert.equal(activity.reminderEmitted, false);
  assert.equal(activity.lastReminderAt, null);
  assert.deepEqual(await f.invoke("Stop", { stop_hook_active: false }), {});
  assert.equal((await readTerminalActivity(f.record)).phase, "idle");
  assert.deepEqual({ tasks: f.tasks, messages: f.messages }, before);
  assert.deepEqual(await readFile(f.recordPath), recordBefore);
  const raw = await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8");
  assert.doesNotMatch(raw, /private-fixture/);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(), ["event", "lastReminderAt", "mailboxCheckedAt",
    "pendingInstructionIds", "pendingMessageIds", "phase", "remindedInstructionIds", "remindedMessageIds", "reminderEmitted",
    "runId", "schemaVersion", "sessionId", "source", "stopRemindedInstructionIds", "stopRemindedMessageIds",
    "terminalId", "tool", "updatedAt"].sort());
});

test("hooks reject previous runs, other sessions, other directories and subagents without checking messages", async (t) => {
  const f = await fixture(t);
  for (const extra of [{ session_id: randomUUID() }, { cwd: path.join(f.directory, "unrelated") }, { agent_id: "child-agent", agent_type: "reviewer" }])
    assert.deepEqual(await f.invoke("PostToolUse", extra), {});
  assert.deepEqual(await handleTerminalHook(f.root, { ...f.identity(), runId: randomUUID() }, f.event(), f.deps), {});
  assert.deepEqual(await f.invoke("Notification", { notification_type: "auth_success" }), {});
  assert.equal(f.calls.length, 0);
  assert.equal(await readTerminalActivity(f.record), null);
  await f.invoke("PreToolUse", { agent_type: "main-custom-agent" });
  assert.equal((await readTerminalActivity(f.record)).phase, "working");
});

test("/clear moves the window to the new Claude session and keeps the cleared one as a previous conversation", async (t) => {
  const f = await fixture(t);
  f.messages.push(f.message());
  const old = f.record.nativeSessionId;
  await f.observe("SessionEnd", { reason: "clear" });
  assert.equal((await f.onDisk()).endReason, "clear");
  f.advance(600);
  f.sessionId = randomUUID();
  const started = await f.observe("SessionStart", { source: "clear" });
  const record = JSON.parse(await readFile(f.recordPath, "utf8"));
  assert.equal(record.nativeSessionId, f.sessionId);
  assert.deepEqual(record.previousNativeSessionIds, [old]);
  assert.equal(record.nativeSessionSource, "claude_clear");
  assert.deepEqual(record.history.at(-1), { event: "native_session_cleared", at: "2026-09-12T12:00:00.600Z", previousNativeSessionId: old });
  assert.equal(record.revision, 1);
  assert.match(started.output.hookSpecificOutput.additionalContext, /unread message IDs message-current/);
  assert.equal((await readTerminalActivity(record, f.deps)).phase, "idle");
  await f.observe("PostToolUse");
  assert.equal((await readTerminalActivity(record, f.deps)).phase, "working");
  f.sessionId = old;
  assert.deepEqual(await f.observe("PostToolUse"), { output: {}, resume: null }, "the cleared session no longer reports here");
  assert.equal((await readTerminalActivity(record, f.deps)).sessionId, record.nativeSessionId);
});

test("/clear adoption requires this run's recent SessionEnd(clear), a SessionStart(clear) and an owned directory", async (t) => {
  const end = f => f.observe("SessionEnd", { reason: "clear" });
  const cases = [
    ["without a SessionEnd", async () => {}],
    ["after another end reason", f => f.observe("SessionEnd", { reason: "logout" })],
    ["after the pairing window", async f => { await end(f); f.advance(60000); }],
    ["after a SessionEnd from an earlier launch", async f => { await end(f); f.record.runId = randomUUID(); await f.saveRecord(); }],
    ["for a session this window already left", async (f, next) => { f.record.previousNativeSessionIds = [next]; await f.saveRecord(); await end(f); }],
    ["from a startup SessionStart", end, () => ({ source: "startup" })],
    ["from a resumed SessionStart", end, () => ({ source: "resume" })],
    ["from a subagent", end, () => ({ agent_id: "child-agent" })],
    ["outside the launch directory", end, f => ({ cwd: path.join(f.directory, "unrelated") })],
  ];
  for (const [label, before, extra = () => ({})] of cases) {
    const f = await fixture(t);
    const next = randomUUID();
    await before(f, next);
    f.sessionId = next;
    assert.deepEqual(await f.observe("SessionStart", { source: "clear", ...extra(f) }), { output: {}, resume: null }, label);
    assert.deepEqual(JSON.parse(await readFile(f.recordPath, "utf8")), f.record, label);
  }
});

test("/clear restores the existing task directions with no pending feedback or automatic pickup", async t => {
  const f = await fixture(t, { autoReceive: false, recover: true });
  f.task.run = { terminalId: f.record.id, runId: f.record.runId };
  f.task.goal = "PRIVATE_GOAL";
  f.task.checkpoint = { body: "PRIVATE_CHECKPOINT" };
  const beforeTask = structuredClone(f.task), old = f.record.nativeSessionId;
  await f.observe("SessionEnd", { reason: "clear" });
  f.advance(600); f.sessionId = randomUUID();
  const result = await f.observe("SessionStart", { source: "clear" });
  const context = result.output.hookSpecificOutput;
  assert.equal(context?.hookEventName, "SessionStart");
  assert.match(context?.additionalContext ?? "", /task context after native \/clear\. Read cli_link_get_task/);
  assert.match(context.additionalContext, /Use cli_link_get_handoff if the run or checkpoint is unclear/);
  assert.equal(context.additionalContext.split(f.task.id).length - 1, 1);
  assert.match(context.additionalContext, /attempt 1/);
  assert.match(context.additionalContext, /do not claim again/);
  assert.doesNotMatch(context.additionalContext, /PRIVATE_GOAL|PRIVATE_CHECKPOINT|unread message IDs|cli_link_receive_task_instructions/);
  assert.equal(result.resume, null);
  assert.deepEqual(f.task, beforeTask);
  const saved = JSON.parse(await readFile(f.recordPath, "utf8"));
  assert.equal(saved.nativeSessionId, f.sessionId);
  assert.deepEqual(saved.previousNativeSessionIds, [old]);
  assert.equal(saved.autoReceive, false);
  const activity = await readTerminalActivity(saved, f.deps);
  assert.equal(activity.phase, "idle");
  assert.equal(activity.compaction, undefined);
  assert.deepEqual(activity.pendingMessageIds, []);
  assert.deepEqual(activity.pendingInstructionIds, []);
  const onDisk = await readFile(f.activityPath, "utf8");
  f.sessionId = old;
  assert.deepEqual(await f.observe("SessionStart", { source: "clear" }), { output: {}, resume: null });
  assert.equal(await readFile(f.activityPath, "utf8"), onDisk);
});

test("/clear restores no task context for completed, foreign, ambiguous or unconfirmed claims", async t => {
  const cases = [
    ["no task", f => { f.tasks.length = 0; }],
    ["completed", f => { f.task.status = "completed"; }],
    ["other agent", f => { f.task.assignedAgentId = "another-agent"; }],
    ["other executor", f => { f.task.execution.agentId = "another-agent"; }],
    ["other attempt", f => { f.task.execution.attempt = 2; }],
    ["other window", f => { f.task.run.terminalId = randomUUID(); }],
    ["other run", f => { f.task.run.runId = randomUUID(); }],
    ["ambiguous", f => { f.tasks.push({ ...structuredClone(f.task), id: "task-other" }); }],
    ["busy workflow", f => {
      delete f.deps.listTasks; delete f.deps.readMessages;
      f.deps.readWorkflowSnapshot = async () => { throw Object.assign(new Error("busy"), { code: "LOCK_BUSY" }); };
    }],
  ];
  for (const [label, change] of cases) {
    const f = await fixture(t, { autoReceive: false });
    f.task.run = { terminalId: f.record.id, runId: f.record.runId };
    await f.observe("SessionEnd", { reason: "clear" });
    change(f);
    f.advance(600); f.sessionId = randomUUID();
    assert.deepEqual(await f.observe("SessionStart", { source: "clear" }), { output: {}, resume: null }, label);
    assert.equal(JSON.parse(await readFile(f.recordPath, "utf8")).nativeSessionId, f.sessionId, label);
  }
});

test("a clear-shaped event cannot restore task context without an adopted Claude session", async t => {
  for (const agentType of ["claude", "codex"]) {
    const f = await fixture(t, { agentType, autoReceive: false });
    f.task.run = { terminalId: f.record.id, runId: f.record.runId };
    assert.deepEqual(await f.observe("SessionStart", { source: "clear" }), { output: {}, resume: null });
    assert.equal(JSON.parse(await readFile(f.recordPath, "utf8")).nativeSessionSource, undefined);
  }
});

test("instruction reminders require the same executing agent and attempt as receipt", async (t) => {
  const f = await fixture(t);
  f.task.instructions.push({ requestId: "queued-instruction", status: "queued", body: "Read this instruction." });
  const currentExecution = structuredClone(f.task.execution);
  for (const execution of [null, { ...currentExecution, agentId: "another-agent" }, { ...currentExecution, attempt: 2 }]) {
    f.task.execution = execution;
    assert.deepEqual(await f.invoke("PostToolUse"), {});
    assert.deepEqual((await readTerminalActivity(f.record)).pendingInstructionIds, []);
  }
  f.task.execution = currentExecution;
  const notice = await f.invoke("PostToolUse");
  assert.ok(notice.hookSpecificOutput.additionalContext.includes("cli_link_receive_task_instructions"));
  assert.deepEqual((await readTerminalActivity(f.record)).pendingInstructionIds,
    [{ taskId: f.task.id, instructionId: "queued-instruction" }]);
});

test("a session keeps reporting activity and feedback after entering a workspace subdirectory", async (t) => {
  const f = await fixture(t);
  const launchChild = path.join(f.record.cwd, "ui-design", "assets");
  await mkdir(launchChild, { recursive: true });
  f.messages.push(f.message());
  const before = structuredClone(f.tasks);
  await f.invoke("PreToolUse", { cwd: launchChild });
  assert.equal((await f.read()).phase, "working");
  const notice = await f.invoke("PostToolUse", { cwd: launchChild });
  assert.match(notice.hookSpecificOutput.additionalContext, /cli_link_read_messages/);
  f.messages.length = 0;
  await f.invoke("Stop", { cwd: launchChild });
  assert.equal((await f.read()).phase, "idle");
  const workspace = path.join(f.directory, "prepared");
  const child = path.join(workspace, "ui-design");
  await mkdir(child, { recursive: true });
  Object.assign(f.task, { cwd: workspace, workspacePath: workspace });
  await f.invoke("PermissionRequest", { cwd: child });
  assert.equal((await f.read()).phase, "needs_input");
  Object.assign(f.task, { status: "completed" });
  await f.invoke("Stop", { cwd: child });
  assert.equal((await f.read()).phase, "idle");
  assert.equal(f.task.attempts, before[0].attempts);
  assert.deepEqual(f.task.execution, before[0].execution);
});

test("workspace subdirectories do not admit escaped paths, junctions, foreign sessions or reassigned workspaces", async (t) => {
  const f = await fixture(t);
  const child = path.join(f.record.cwd, "ui-design");
  const outside = path.join(f.directory, "outside");
  const sibling = f.record.cwd + "-other";
  await Promise.all([mkdir(child), mkdir(outside), mkdir(sibling)]);
  const link = path.join(f.record.cwd, "external-link");
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  await f.invoke("PermissionRequest");
  const before = await readFile(f.activityPath);
  for (const extra of [{ cwd: sibling }, { cwd: path.join(child, "..", "..", "outside") }, { cwd: link },
    { cwd: child, session_id: randomUUID() }, { cwd: child, agent_id: "child-agent" }]) {
    assert.deepEqual(await f.invoke("PostToolUse", extra), {});
    assert.deepEqual(await readFile(f.activityPath), before);
  }
  assert.deepEqual(await handleTerminalHook(f.root, { ...f.identity(), runId: randomUUID() }, f.event("PostToolUse", { cwd: child }), f.deps), {});
  const preparedChild = path.join(outside, "ui-design");
  await mkdir(preparedChild);
  Object.assign(f.task, { cwd: outside, workspacePath: outside, assignedAgentId: "another-agent" });
  assert.deepEqual(await f.invoke("PostToolUse", { cwd: preparedChild }), {});
  assert.deepEqual(await readFile(f.activityPath), before);
  assert.equal(f.calls.length, 0);
});

test("a prepared task directory reports activity and pending feedback without moving the terminal or claiming again", async (t) => {
  const f = await fixture(t);
  const cwd = path.join(f.directory, "prepared-task");
  f.task.cwd = cwd;
  f.task.workspacePath = cwd + path.sep + ".";
  f.task.instructions.push({ requestId: "instruction-workspace", status: "queued", body: "private-fixture-instruction" });
  f.messages.push(f.message());
  const before = structuredClone({ tasks: f.tasks, messages: f.messages });
  const recordBefore = await readFile(f.recordPath);
  await f.invoke("PreToolUse", { cwd });
  assert.equal((await readTerminalActivity(f.record)).phase, "working");
  assert.equal(f.calls.length, 0);
  const notice = await f.invoke("PostToolUse", { cwd });
  assert.match(notice.hookSpecificOutput.additionalContext, /cli_link_read_messages/);
  assert.match(notice.hookSpecificOutput.additionalContext, /cli_link_receive_task_instructions/);
  const activity = await readTerminalActivity(f.record);
  assert.equal(activity.sessionId, f.record.nativeSessionId);
  assert.deepEqual(activity.pendingMessageIds, ["message-current"]);
  assert.deepEqual(activity.pendingInstructionIds, [{ taskId: f.task.id, instructionId: "instruction-workspace" }]);
  assert.deepEqual({ tasks: f.tasks, messages: f.messages }, before);
  assert.deepEqual(await readFile(f.recordPath), recordBefore);
  await f.invoke("Stop", { stop_hook_active: true });
  assert.equal((await readTerminalActivity(f.record)).phase, "idle");
});

test("a prepared pending reservation allows observation without receiving instructions or consuming an attempt", async (t) => {
  const f = await fixture(t);
  const cwd = path.join(f.directory, "pending-workspace");
  Object.assign(f.task, { status: "pending", cwd, workspacePath: cwd, assignedAgentId: null, execution: null, attempts: 0,
    instructions: [{ requestId: "reserved-instruction", status: "queued" }] });
  const before = structuredClone(f.task);
  assert.deepEqual(await f.invoke("PostToolUse", { cwd }), {});
  assert.equal((await readTerminalActivity(f.record)).phase, "working");
  assert.deepEqual((await readTerminalActivity(f.record)).pendingInstructionIds, []);
  assert.deepEqual(f.task, before);
});

test("a completed task still belonging to this terminal can report its final Stop from the workspace", async (t) => {
  const f = await fixture(t);
  const cwd = path.join(f.directory, "completed-workspace");
  Object.assign(f.task, { status: "completed", cwd, workspacePath: cwd,
    instructions: [{ requestId: "completed-instruction", status: "queued" }] });
  const before = structuredClone(f.task);
  assert.deepEqual(await f.invoke("Stop", { cwd, stop_hook_active: false }), {});
  const activity = await readTerminalActivity(f.record);
  assert.equal(activity.phase, "idle");
  assert.equal(activity.event, "Stop");
  assert.deepEqual(activity.pendingInstructionIds, []);
  assert.deepEqual(f.task, before);
});

test("unrelated, unprepared and formerly owned task directories leave existing activity unchanged", async (t) => {
  const f = await fixture(t);
  const cwd = path.join(f.directory, "prepared-workspace");
  Object.assign(f.task, { cwd, workspacePath: cwd });
  await f.invoke("PermissionRequest", { cwd });
  const filename = path.join(f.record.homeDirectory, "bridge-activity.json");
  const before = await readFile(filename);
  f.messages.push(f.message());
  const owned = structuredClone(f.task);
  const cases = [
    { name: "other project", task: { project: "other-project" } },
    { name: "reassigned despite old target", task: { assignedAgentId: "another-agent" } },
    { name: "reservation moved", task: { status: "pending", assignedAgentId: null, targetAgentId: "another-agent" } },
    { name: "cancelled", task: { status: "cancelled" } },
    { name: "no prepared workspace", task: { workspacePath: null } },
    { name: "relative workspace", task: { workspacePath: "prepared-workspace" } },
    { name: "relative task cwd", task: { cwd: "prepared-workspace" } },
    { name: "source cwd before workspace preparation", task: { cwd: path.join(f.directory, "other-source") } },
    { name: "workspace prefix", event: { cwd: path.join(cwd, "child") } },
    { name: "directory prefix", event: { cwd: cwd + "-other" } },
    { name: "parent directory", event: { cwd: f.directory } },
    { name: "previous session", event: { session_id: randomUUID() } },
    { name: "subagent", event: { agent_id: "child-agent" } },
  ];
  for (const item of cases) {
    f.tasks[0] = { ...owned, ...item.task };
    const taskBefore = structuredClone(f.tasks);
    f.advance(1000);
    assert.deepEqual(await f.invoke("PostToolUse", { cwd, ...item.event }), {}, item.name);
    assert.deepEqual(await readFile(filename), before, item.name);
    assert.deepEqual(f.tasks, taskBefore, item.name);
  }
  f.tasks[0] = owned;
  assert.deepEqual(await handleTerminalHook(f.root, { ...f.identity(), runId: randomUUID() }, f.event("PostToolUse", { cwd }), f.deps), {});
  assert.deepEqual(await readFile(filename), before);
  assert.equal(f.calls.length, 0);
});

test("old unrelated messages cannot hide current task feedback behind the mailbox page limit", async (t) => {
  const f = await fixture(t);
  f.tasks.push({ ...f.task, id: "task-cancelled", status: "cancelled" },
    { ...f.task, id: "task-reassigned", assignedAgentId: "another-agent" });
  const common = { project: f.record.project, fromAgentId: "desktop-controller", toAgentId: f.record.agentId, body: "Local feedback fixture" };
  const unrelated = ["task-cancelled", "task-reassigned", null];
  for (let index = 0; index < 50; index++) {
    const taskId = unrelated[index % unrelated.length];
    await sendMessage(f.root, { ...common, ...(taskId ? { taskId } : {}) });
  }
  const current = await sendMessage(f.root, { ...common, taskId: f.task.id });
  const firstPage = await readMessages(f.root, { project: f.record.project, toAgentId: f.record.agentId, includeBroadcast: false, limit: 50 });
  assert.equal(firstPage.length, 50);
  assert.ok(firstPage.every((message) => message.id !== current.id));
  const statePath = path.join(f.root, f.record.project, "workflow-state.json");
  const before = await readFile(statePath);
  f.deps.readMessages = readMessages;
  const notice = await f.invoke("PostToolUse");
  assert.ok(notice.hookSpecificOutput.additionalContext.includes(current.id));
  assert.equal((await readTerminalActivity(f.record)).pendingMessageIds[0], current.id, "current execution feedback has priority over older direct mail");
  assert.deepEqual(await readFile(statePath), before);
});

test("message reminders stay within the addressed window and do not acknowledge or repeat on every tool", async (t) => {
  const f = await fixture(t);
  f.messages.push(f.message(), f.message({ id: "message-broadcast", toAgentId: null }),
    f.message({ id: "message-other-task", taskId: "task-other" }), f.message({ id: "message-other-agent", toAgentId: "another-agent" }),
    f.message({ id: "message-acked", status: "acked" }));
  const before = structuredClone({ tasks: f.tasks, messages: f.messages });
  const first = await f.invoke("PostToolUse", { prompt: "private-fixture-prompt", tool_input: { command: "private-fixture-command" },
    tool_response: "private-fixture-output", last_assistant_message: "private-fixture-answer" });
  assert.equal(first.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(first.hookSpecificOutput.additionalContext, /cli_link_read_messages/);
  assert.match(first.hookSpecificOutput.additionalContext, /message-current/);
  assert.match(first.hookSpecificOutput.additionalContext, /message-other-task/);
  assert.doesNotMatch(first.hookSpecificOutput.additionalContext, /message-broadcast|message-other-agent|message-acked|private-fixture/);
  assert.deepEqual(await f.invoke("PostToolUse"), {});
  assert.ok((await f.invoke("Stop", { stop_hook_active: false })).hookSpecificOutput);
  assert.deepEqual(await f.invoke("Stop", { stop_hook_active: true }), {});
  assert.deepEqual(await f.invoke("Stop", { stop_hook_active: false }), {});
  assert.deepEqual({ tasks: f.tasks, messages: f.messages }, before);
  assert.ok(f.calls.every((call) => call.toAgentId === f.record.agentId && call.includeBroadcast === false));
  const activity = await readTerminalActivity(f.record);
  assert.deepEqual(activity.pendingMessageIds, ["message-current", "message-other-task"]);
  assert.equal(activity.reminderEmitted, false);
  const raw = await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8");
  assert.doesNotMatch(raw, /private-fixture/);
  assert.equal(Object.hasOwn(activity, "remindedMessageIds"), false);
  f.messages[0].status = "acked";
  f.messages[2].status = "acked";
  assert.deepEqual(await f.invoke("PostToolUse"), {});
  assert.deepEqual((await readTerminalActivity(f.record)).pendingMessageIds, []);
});

test("new feedback and an explicit user turn can remind again without an automatic retry loop", async (t) => {
  const f = await fixture(t);
  f.messages.push(f.message());
  await f.invoke("PostToolUse");
  f.messages.push(f.message({ id: "message-new" }));
  const fresh = await f.invoke("PostToolUse");
  assert.match(fresh.hookSpecificOutput.additionalContext, /message-new/);
  assert.doesNotMatch(fresh.hookSpecificOutput.additionalContext, /message-current/);
  assert.deepEqual(await f.invoke("PostToolUse"), {});
  assert.ok((await f.invoke("UserPromptSubmit")).hookSpecificOutput);
  assert.deepEqual(await f.invoke("StopFailure", { error: "private-fixture-api-error" }), {});
  assert.equal((await readTerminalActivity(f.record)).phase, "error");
});

test("queued instructions direct the current owner to the precise receive tool without changing its attempt", async (t) => {
  const f = await fixture(t);
  f.task.instructions = [{ requestId: "instruction-current", status: "queued", body: "private-fixture-instruction" },
    { requestId: "instruction-received", status: "received" }];
  f.tasks.push({ ...f.task, id: "task-moved", assignedAgentId: "another-agent" },
    { ...f.task, id: "task-pending", assignedAgentId: null, status: "pending", attempts: 0 });
  const before = structuredClone(f.tasks);
  const output = await f.invoke("PostToolUse");
  assert.match(output.hookSpecificOutput.additionalContext, /cli_link_receive_task_instructions/);
  assert.match(output.hookSpecificOutput.additionalContext, /"expectedRevision":4,"expectedAttempt":1,"instructionIds":\["instruction-current"\]/);
  assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /private-fixture|instruction-received|task-moved|task-pending/);
  assert.deepEqual(f.tasks, before);
  assert.deepEqual((await readTerminalActivity(f.record)).pendingInstructionIds, [{ taskId: f.task.id, instructionId: "instruction-current" }]);
  assert.deepEqual(await f.invoke("PostToolUse"), {});
});

test("activity exposes the last observed lifecycle phase and does not infer failures from silence", async (t) => {
  const f = await fixture(t);
  for (const [name, expected, extra] of [["SessionStart", "idle"], ["UserPromptSubmit", "working"], ["PreToolUse", "working"],
    ["PermissionRequest", "needs_input"], ["PostToolUse", "working"], ["Stop", "idle"],
    ["Notification", "needs_input", { notification_type: "permission_prompt" }], ["StopFailure", "error"], ["SessionEnd", "exited"]]) {
    f.advance(1000);
    await f.invoke(name, extra);
    const activity = await readTerminalActivity(f.record);
    assert.equal(activity.phase, expected);
    assert.equal(activity.event, name);
  }
  const last = await readTerminalActivity(f.record);
  f.advance(60 * 60 * 1000);
  assert.deepEqual(await readTerminalActivity(f.record), last);
  assert.equal(await readTerminalActivity({ ...f.record, runId: randomUUID() }), null);
  assert.equal(await readTerminalActivity({ ...f.record, nativeSessionId: randomUUID() }), null);
});

test("a first-session candidate can report activity, and concurrent hooks offer each new message once", async (t) => {
  const f = await fixture(t);
  f.record.candidateSessionId = f.record.nativeSessionId;
  f.record.nativeSessionId = null;
  await f.saveRecord();
  f.messages.push(f.message());
  const outputs = await Promise.all([f.invoke("PostToolUse"), f.invoke("PostToolUse")]);
  assert.equal(outputs.filter((output) => output.hookSpecificOutput).length, 1);
  assert.equal((await readTerminalActivity(f.record)).sessionId, f.record.candidateSessionId);
});

test("public activity is bounded and ignores raw fields added to its local record", async (t) => {
  const f = await fixture(t);
  await f.invoke("PreToolUse");
  const filename = path.join(f.record.homeDirectory, "bridge-activity.json");
  const record = JSON.parse(await readFile(filename, "utf8"));
  await writeFile(filename, JSON.stringify({ ...record, tool: "Bash\nprivate-fixture", prompt: "private-fixture",
    pendingMessageIds: Array.from({ length: 160 }, (_, index) => `message-${index}`) }));
  const exposed = await readTerminalActivity(f.record);
  assert.equal(exposed.tool, null);
  assert.equal(exposed.pendingMessageIds.length, 50);
  assert.doesNotMatch(JSON.stringify(exposed), /private-fixture/);
  await writeFile(filename, "x".repeat(65537));
  assert.equal(await readTerminalActivity(f.record), null);
});

test("a failed turn records the API error type and what may be concluded from it", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.invoke("StopFailure", { error: "rate_limit", error_details: "private-fixture-details",
    last_assistant_message: "API Error: private-fixture-message" }), {});
  const activity = await f.read();
  assert.equal(activity.phase, "error");
  // Ordinary throttling is eligible; explicit quota/auth refusals are covered separately.
  assert.deepEqual(activity.failure, { error: "rate_limit", recovery: "transient", category: "rate_limit" });
  assert.deepEqual(activity.recentFailures.map((item) => item.error), ["rate_limit"]);
  // The free-text detail and the rendered API error string are never kept.
  const raw = await readFile(f.activityPath, "utf8");
  assert.doesNotMatch(raw, /private-fixture/);
});

test("quota, authentication and billing failures are never classified as self-clearing", async (t) => {
  const blocked = ["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error", "cloud_credential_error"];
  for (const error of blocked) {
    const f = await fixture(t);
    await f.invoke("StopFailure", { error });
    assert.deepEqual((await f.read()).failure, { error, recovery: "blocked" }, error);
  }
  for (const error of ["invalid_request", "model_not_found", "max_output_tokens"]) {
    const f = await fixture(t);
    await f.invoke("StopFailure", { error });
    assert.deepEqual((await f.read()).failure, { error, recovery: "rejected" }, error);
  }
});

test("an error type outside the documented enum is never kept as itself", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "some_future_error" });
  assert.deepEqual((await f.read()).failure, { error: "unknown", recovery: "unknown" });
  // Neither the record nor the read may carry the value that was not recognised.
  assert.doesNotMatch(await readFile(f.activityPath, "utf8"), /some_future_error/);
  const g = await fixture(t);
  // Free text is not shaped like an enum member and is discarded outright.
  await g.invoke("StopFailure", { error: "API Error: private-fixture rate limited" });
  assert.equal((await g.read()).failure, null);
  const h = await fixture(t);
  await h.invoke("StopFailure", {});
  assert.equal((await h.read()).failure, null);
});

test("an error type edited into the record on disk cannot come back out of a public read", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  const stored = await f.onDisk();
  await writeFile(f.activityPath, JSON.stringify({ ...stored,
    failure: { error: "private_fixture_token", recovery: "transient" },
    recentFailures: [{ error: "private_fixture_token", recovery: "transient", at: stored.updatedAt }] }));
  const exposed = await f.read();
  assert.deepEqual(exposed.failure, { error: "unknown", recovery: "unknown" });
  assert.deepEqual(exposed.recentFailures, [{ error: "unknown", recovery: "unknown", at: stored.updatedAt }]);
  assert.doesNotMatch(JSON.stringify(exposed), /private_fixture_token/);
  // A label edited to disagree with its own type is recomputed from the type, not believed.
  await writeFile(f.activityPath, JSON.stringify({ ...stored, failure: { error: "billing_error", recovery: "transient" } }));
  assert.deepEqual((await f.read()).failure, { error: "billing_error", recovery: "blocked" });
});

test("repeated interruptions stay visible together while older ones fall out of the window", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  f.advance(30000);
  await f.invoke("StopFailure", { error: "rate_limit" });
  const recurring = await f.read();
  assert.deepEqual(recurring.recentFailures.map((item) => item.error), ["overloaded", "rate_limit"]);
  // A later failure outside the two minute window leaves only itself behind.
  f.advance(121000);
  await f.invoke("StopFailure", { error: "server_error" });
  assert.deepEqual((await f.read()).recentFailures.map((item) => item.error), ["server_error"]);
});

test("the two minute window expires against the reader's clock when no further hook ever runs", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  const recorded = await f.onDisk();
  f.advance(119999);
  assert.deepEqual((await f.read()).recentFailures.map((item) => item.error), ["overloaded"]);
  f.advance(1);
  const expired = await f.read();
  assert.deepEqual(expired.recentFailures, [], "at 120000ms the failure is no longer recent");
  // Silence expires the recurrence, not the lifecycle: the last turn still ended in this failure,
  // and nothing about it was re-stamped to keep it looking current.
  assert.equal(expired.phase, "error");
  assert.equal(expired.event, "StopFailure");
  assert.deepEqual(expired.failure, { error: "overloaded", recovery: "transient", category: "capacity" });
  assert.equal(expired.updatedAt, recorded.updatedAt);
  assert.deepEqual(await f.onDisk(), recorded, "reading does not rewrite the record");
  // A long idle stretch stays expired rather than wrapping back into the window.
  f.advance(10 * 60 * 1000);
  const idle = await f.read();
  assert.deepEqual(idle.recentFailures, []);
  assert.deepEqual(idle.failure, { error: "overloaded", recovery: "transient", category: "capacity" });
});

test("a failure stamped ahead of the reader's clock is dropped instead of treated as current", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  const stored = await f.onDisk();
  const ahead = new Date(Date.parse(stored.updatedAt) + 60000).toISOString();
  await writeFile(f.activityPath, JSON.stringify({ ...stored,
    recentFailures: [{ error: "overloaded", recovery: "transient", at: ahead }, ...stored.recentFailures] }));
  assert.deepEqual((await f.read()).recentFailures.map((item) => item.at), [stored.updatedAt]);
});

test("the recurrence history stays bounded however many turns fail", async (t) => {
  const f = await fixture(t);
  for (const error of ["overloaded", "server_error", "rate_limit", "overloaded", "server_error", "rate_limit", "overloaded"]) {
    await f.invoke("StopFailure", { error });
    f.advance(1000);
  }
  const activity = await f.read();
  assert.equal(activity.recentFailures.length, 5);
  assert.deepEqual(activity.recentFailures.map((item) => item.error),
    ["rate_limit", "overloaded", "server_error", "rate_limit", "overloaded"]);
});

test("a new run or session reports nothing carried over from the previous one", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  assert.deepEqual((await f.read()).recentFailures.map((item) => item.error), ["overloaded"]);
  assert.equal(await readTerminalActivity({ ...f.record, runId: randomUUID() }, f.deps), null);
  assert.equal(await readTerminalActivity({ ...f.record, nativeSessionId: randomUUID() }, f.deps), null);
});

test("a recorded failure does not survive as the current failure once the next turn starts", async (t) => {
  const f = await fixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  await f.invoke("UserPromptSubmit");
  const activity = await f.read();
  assert.equal(activity.failure, null);
  assert.equal(activity.phase, "working");
  // The recurrence history is what survives, so a retry storm is still observable.
  assert.deepEqual(activity.recentFailures.map((item) => item.error), ["overloaded"]);
});

test("a Codex record gains no failure fields because it has no StopFailure event", async (t) => {
  const f = await codexFixture(t);
  f.sessionId = randomUUID();
  assert.deepEqual(await f.invoke("StopFailure", { error: "rate_limit" }), {});
  await f.invoke("PostToolUse");
  const raw = await f.onDisk();
  assert.equal("failure" in raw, false);
  assert.equal("recentFailures" in raw, false);
  const activity = await f.read();
  assert.equal("failure" in activity, false);
  assert.equal("recentFailures" in activity, false);
});

test("every documented StopFailure error type is kept as itself with an explicit label", () => {
  // The enum documented for Claude Code 2.1.270 at code.claude.com/docs/en/hooks#stopfailure.
  // A member that drifts out of this list must not silently become self-clearing.
  const documented = ["rate_limit", "overloaded", "authentication_failed", "oauth_org_not_allowed",
    "account_on_hold", "billing_error", "invalid_request", "model_not_found", "server_error",
    "max_output_tokens", "cloud_credential_error", "unknown"];
  assert.deepEqual(documented.filter((error) => classifyFailure(error)?.error !== error), []);
  assert.equal(documented.some((error) => classifyFailure(error).recovery === undefined), false);
  // Ordinary rate limits follow the same opt-in policy as temporary server failures.
  assert.deepEqual(documented.filter((error) => classifyFailure(error).recovery === "transient"),
    ["rate_limit", "overloaded", "server_error"]);
  // Nothing here says what to do next; a label is an observation, not a permission to retry.
  assert.deepEqual(classifyFailure("some_future_error"), { error: "unknown", recovery: "unknown" });
});

// Opt-in recovery. The native behaviour underneath was executed against Claude Code 2.1.270 and
// recorded in .local/probe: an asyncRewake command hook that exits 2 makes the same session start a
// next turn after it went idle, from StopFailure as well as from Stop.
const recoveringFixture = (t, overrides = {}) => fixture(t, { recover: true, status: "running", ...overrides });

test("Claude ordinary throttling, concurrency and transport failures keep recovering with sanitized records", async t => {
  const f = await recoveringFixture(t, { recoverySettings: { intervalSeconds: 7 } });
  const failures = [["rate_limit", "ordinary throttling"],
    ["unknown", "stream disconnected before completion: Concurrency limit exceeded for account, please retry later"],
    ["unknown", "HTTP 524: timeout"],
    ["unknown", "stream disconnected before completion: stream closed before response.completed"],
    ["server_error", "temporary failure"]];
  for (const [i, [error, error_details]] of failures.entries()) {
    const plan = (await f.observe("StopFailure", { error, error_details: `PRIVATE: ${error_details}` })).resume;
    assert.equal(plan.waitMs, 7000); assert.equal(plan.attempt, i + 1);
    assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), true);
    assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false);
    assert.equal((await f.read()).recovery.attempts, i + 1);
    assert.doesNotMatch(JSON.stringify(await f.onDisk()), /PRIVATE|timeout|throttling|Concurrency/);
    f.advance(7000); await f.observe("UserPromptSubmit");
  }
});

test("Claude refusals inside temporary error metadata survive disk reads and cannot create a plan", async t => {
  const f = await recoveringFixture(t);
  for (const error of ["rate_limit", "server_error", "overloaded", "unknown"]) {
    for (const reason of ["insufficient_quota", "quota exceeded", "authentication failed", "permission denied", "policy violation", "HTTP 401", "HTTP 402", "HTTP 403"]) {
      const result = await f.observe("StopFailure", { error, error_details: `PRIVATE: ${reason}` });
      assert.equal(result.resume, null);
      assert.deepEqual((await f.read()).failure, { error, recovery: "blocked",
        ...(reason === "insufficient_quota" && error !== "overloaded" ? { fallbackReason: "quota_exhausted", category: "quota" } : {}),
        ...(reason === "policy violation" ? { policyCode: "policy_violation" } : {}) });
      assert.equal((await f.read()).recentFailures.at(-1).recovery, "blocked");
      assert.equal(await readResumePlan(f.root, f.identity()), null);
      assert.equal((await f.read()).recovery.attempts, 0);
      assert.doesNotMatch(JSON.stringify(await f.onDisk()), /PRIVATE|quota exceeded|permission denied/);
    }
  }
  for (const error of ["rate_limit", "overloaded", "unknown"])
    assert.equal(classifyFailure(error, "HTTP 400: invalid request").recovery, "rejected");
});

test("a saved Claude interval also fits inside the installed asynchronous failure hook timeout", async t => {
  const f = await recoveringFixture(t, { recoverySettings: { intervalSeconds: 3600 } });
  await installTerminalHooks(f.record);
  const settings = JSON.parse(await readFile(path.join(f.record.homeDirectory, "settings.json"), "utf8"));
  const hook = settings.hooks.StopFailure.at(-1).hooks[0];
  assert.equal(hook.asyncRewake, true); assert.ok(hook.timeout > 3600);
  assert.equal(settings.hooks.PreToolUse.at(-1).hooks[0].timeout, 15);
  const plan = (await f.observe("StopFailure", { error: "rate_limit" })).resume;
  assert.equal(plan.waitMs, 3600000);
  assert.deepEqual(await readResumePlan(f.root, f.identity()), plan);
});

test("legacy ambiguous failures are never promoted by a read without their original error details", async t => {
  const f = await recoveringFixture(t);
  await f.observe("StopFailure", { error: "rate_limit" });
  const raw = await f.onDisk();
  raw.failure.recovery = "ambiguous"; raw.recentFailures[0].recovery = "ambiguous";
  raw.recovery.recovery = "ambiguous";
  await writeFile(f.activityPath, JSON.stringify(raw));
  assert.equal((await f.read()).failure.recovery, "ambiguous");
  assert.equal((await f.read()).recentFailures[0].recovery, "ambiguous");
  assert.equal(await readResumePlan(f.root, f.identity()), null);
});

test("transient failures use the configured interval without an attempt or recurrence cap", () => {
  const transient = { error: "overloaded", recovery: "transient" };
  const entry = { ...transient, at: "2026-09-12T12:00:00.000Z" };
  const plan = (input) => planRecovery({ enabled: true, sameRun: true, recent: [entry], ...input });
  // A window that never asked for recovery is not planned for at all, so it gains no key.
  assert.equal(planRecovery({ enabled: false, failure: transient, recent: [entry] }), undefined);
  assert.deepEqual(plan({ failure: transient }), { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded" });
  assert.deepEqual(plan({ failure: transient, previous: { recovery: { state: "waiting", attempts: 1 } } }),
    { state: "waiting", attempts: 2, waitMs: 1000, error: "overloaded" });
  assert.deepEqual(plan({ failure: transient, previous: { recovery: { state: "idle", attempts: 2 } } }),
    { state: "waiting", attempts: 3, waitMs: 1000, error: "overloaded" });
  assert.deepEqual(planRecovery({ enabled: true, sameRun: true, failure: transient, recent: [entry, entry, entry] }),
    { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded" });
  assert.deepEqual(plan({ failure: transient, waitMs: 7000, previous: { recovery: { state: "idle", attempts: 1000 } } }),
    { state: "waiting", attempts: 1001, waitMs: 7000, error: "overloaded" });
  // An old compaction hold cannot cap a new eligible failure. A passive notice never wakes it.
  assert.deepEqual(plan({ failure: transient, previous: { recovery: { state: "manual_compaction", attempts: 1 } } }),
    { state: "waiting", attempts: 2, waitMs: 1000, error: "overloaded" });
  assert.deepEqual(planRecovery({ enabled: true, sameRun: true, failure: null, recent: [],
    previous: { recovery: { state: "manual_compaction", attempts: 2 } } }), { state: "idle", attempts: 0 });
  // Nothing that needs a person, or that cannot be told apart from its own opposite, ever resumes.
  for (const failure of [{ error: "rate_limit", recovery: "ambiguous" }, { error: "billing_error", recovery: "blocked" },
    { error: "authentication_failed", recovery: "blocked" }, { error: "invalid_request", recovery: "rejected" },
    { error: "unknown", recovery: "unknown" }]) assert.deepEqual(plan({ failure }), { state: "idle", attempts: 0 });
  // An old run's counters are never inherited by the run that replaced it.
  assert.deepEqual(planRecovery({ enabled: true, sameRun: false, failure: transient, recent: [entry],
    previous: { recovery: { state: "waiting", attempts: 2 } } }),
  { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded" });
  // Counting never overrides classification. Repeats of a failure that needs a person keep needing
  // that person: they are not a context problem, so they are never held for a compaction.
  const blocked = { error: "billing_error", recovery: "blocked", at: entry.at };
  assert.deepEqual(planRecovery({ enabled: true, sameRun: true, failure: { error: "billing_error", recovery: "blocked" },
    recent: [blocked, blocked, blocked] }), { state: "idle", attempts: 0 });
  // A blocked failure inside the window does not spend the resumable budget either.
  assert.deepEqual(planRecovery({ enabled: true, sameRun: true, failure: transient, recent: [entry, blocked, entry] }),
    { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded" });
  // A passive notice observes a pending plan instead of replacing it, identity, wait and count alike.
  const planId = randomUUID();
  const pending = { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded", planId };
  assert.deepEqual(plan({ passive: true, previous: { recovery: pending } }), pending);
  // Only a pending plan: a notice revives neither a spent budget nor a hold.
  assert.deepEqual(plan({ passive: true, previous: { recovery: { state: "manual_compaction", attempts: 2 } } }),
    { state: "idle", attempts: 2 });
  assert.deepEqual(plan({ passive: true, previous: { recovery: { state: "idle", attempts: 1 } } }),
    { state: "idle", attempts: 1 });
  // A plan carries the identity it will be consumed by, and only a real one.
  assert.equal(plan({ failure: transient, planId }).planId, planId);
  assert.equal(plan({ failure: transient, planId: "not-a-plan-identity" }).planId, undefined);
});

test("only an opted-in window's failure hook carries asyncRewake, and its other handlers are unchanged", async (t) => {
  const f = await fixture(t);
  const settingsPath = path.join(f.record.homeDirectory, "settings.json");
  const own = async () => Object.fromEntries(Object.entries(JSON.parse(await readFile(settingsPath, "utf8")).hooks)
    .map(([name, groups]) => [name, groups.flatMap((group) => group.hooks).filter((hook) => hook.args?.includes(f.record.id))]));
  await installTerminalHooks(f.record);
  const off = await own();
  assert.deepEqual(Object.values(off).flat().filter((hook) => hook.asyncRewake !== undefined), []);
  await installTerminalHooks({ ...f.record, recover: true });
  const on = await own();
  for (const [name, hooks] of Object.entries(on)) {
    assert.equal(hooks.length, ["SessionStart", "PostToolUse"].includes(name) ? 2 : 1);
    if (name !== "StopFailure") assert.deepEqual(hooks, off[name], `${name} must install what it installed before`);
  }
  // The waking handler needs a timeout that outlasts the longest wait, because Claude Code still
  // enforces `timeout` on an asyncRewake hook.
  assert.deepEqual(on.StopFailure[0], { ...off.StopFailure[0], asyncRewake: true, timeout: 3605 });
  // Only a real opt-in counts, so a stored value that merely looks true installs the old shape.
  await installTerminalHooks({ ...f.record, recover: "yes" });
  assert.deepEqual(await own(), off);
});

const hookScript = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const claim = { id: "task-current", attempts: 1 };

for (const agentType of ["claude", "codex"]) {
  test(`${agentType} native compaction keeps only its trigger and lifecycle without emitting a wake or private summary`, async (t) => {
    const f = agentType === "codex" ? await codexFixture(t, { nativeSessionId: randomUUID() }) : await recoveringFixture(t);
    const privateText = "private-compact-summary-and-custom-instructions";
    for (const trigger of ["auto", "manual"]) {
      const before = await f.observe("PreCompact", { trigger, custom_instructions: privateText });
      assert.deepEqual(before, { output: {}, resume: null });
      assert.deepEqual((await f.read()).compaction, { state: "started", trigger, updatedAt: (await f.read()).updatedAt });
      f.advance(1000);
      assert.deepEqual(await f.observe("PostCompact", { trigger, compact_summary: privateText }), { output: {}, resume: null });
      const completed = (await f.read()).compaction;
      assert.equal(completed.state, "completed");
      assert.equal(completed.trigger, trigger);
      await f.invoke("PostToolUse");
      assert.deepEqual((await f.read()).compaction, completed);
      assert.doesNotMatch(JSON.stringify(await f.onDisk()), /private-compact|custom_instructions|compact_summary/);
      // Public reads also redact fields edited into the local observation after ingestion.
      const stored = await f.onDisk();
      stored.compaction.compact_summary = privateText;
      await writeFile(f.activityPath, JSON.stringify(stored));
      assert.deepEqual((await f.read()).compaction, completed);
    }
  });

  test(`${agentType} compacted session never relabels an older compaction receipt as the new trigger`, async (t) => {
    const f = agentType === "codex" ? await codexFixture(t, { nativeSessionId: randomUUID() }) : await fixture(t);
    await f.invoke("PreCompact", { trigger: "auto" });
    await f.invoke("PostCompact", { trigger: "auto" });
    await f.invoke("SessionStart", { source: "compact" });
    assert.equal((await f.read()).compaction.trigger, "auto");
    await f.invoke("PostToolUse");
    // A later compaction whose Pre/Post hooks were missed is observed, but its trigger is unknown.
    await f.invoke("SessionStart", { source: "compact" });
    assert.equal((await f.read()).compaction.trigger, "unknown");
    await f.invoke("PreCompact", { trigger: "manual" });
    await f.invoke("SessionStart", { source: "compact" });
    assert.equal((await f.read()).compaction.trigger, "manual");
  });

  test(`${agentType} foreign, stale and child compaction events cannot replace activity or restore task context`, async (t) => {
    const f = agentType === "codex" ? await codexFixture(t, { nativeSessionId: randomUUID() }) : await fixture(t);
    const oldSession = randomUUID();
    f.record.previousNativeSessionIds = [oldSession];
    await f.saveRecord();
    f.task.run = { terminalId: f.record.id, runId: f.record.runId };
    await f.invoke("PreCompact", { trigger: "auto" });
    const original = await readFile(f.activityPath, "utf8");
    const recordBefore = await readFile(f.recordPath, "utf8");
    const tasksBefore = structuredClone(f.tasks);
    const assertRejected = async (name, extra, identity = f.identity()) => {
      f.advance(1000);
      assert.deepEqual(await observeTerminalEvent(f.root, identity, f.event(name, extra), f.deps), { output: {}, resume: null }, name);
      assert.equal(await readFile(f.activityPath, "utf8"), original, name);
      assert.equal(await readFile(f.recordPath, "utf8"), recordBefore, name);
      assert.deepEqual(f.tasks, tasksBefore, name);
    };
    const childId = randomUUID();
    const sessionId = f.event().session_id;
    const rejects = [
      { session_id: randomUUID() }, { session_id: oldSession }, { cwd: path.join(f.directory, "unrelated") },
      // Native children can share the root session; their own identity still excludes them.
      { session_id: sessionId, agent_id: childId, agent_type: "reviewer", turn_id: randomUUID() },
      { session_id: sessionId, agent_transcript_path: path.join(f.directory, "subagents", `${childId}.jsonl`),
        agent_type: "reviewer", turn_id: randomUUID() },
    ];
    const events = [["PreCompact", { trigger: "auto" }], ["PostCompact", { trigger: "auto" }], ["SessionStart", { source: "compact" }]];
    for (const extra of rejects) {
      for (const [name, fields] of events) await assertRejected(name, { ...fields, ...extra });
    }
    for (const trigger of [undefined, null, "future-trigger", "private trigger"]) {
      for (const name of ["PreCompact", "PostCompact"]) await assertRejected(name, { trigger });
    }
    const oldIdentity = { ...f.identity(), runId: randomUUID() };
    for (const [name, fields] of events) await assertRejected(name, fields, oldIdentity);
  });
}

test("native compaction cancels pending recovery without waking or resetting its count", async (t) => {
  const f = await recoveringFixture(t);
  const first = await f.observe("StopFailure", { error: "overloaded" });
  assert.ok(first.resume);
  await f.invoke("PreCompact", { trigger: "auto" });
  assert.equal(await readResumePlan(f.root, f.identity()), null);
  assert.equal(await confirmResume(f.root, f.identity(), first.resume, f.deps), false);
  assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 1 });
  await f.invoke("PostCompact", { trigger: "auto" });
  await f.invoke("StopFailure", { error: "server_error" });
  await f.invoke("StopFailure", { error: "overloaded" });
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 3 });
  const taskBefore = structuredClone(f.task);
  for (const [name, extra] of [["PostCompact", { trigger: "manual" }], ["SessionStart", { source: "compact" }]]) {
    const observed = await f.observe(name, extra);
    assert.equal(observed.resume, null);
    assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 3 });
  }
  assert.deepEqual(f.task, taskBefore);
  assert.equal((await f.observe("StopFailure", { error: "overloaded" })).resume.attempt, 4);
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 4 });
  for (const error of ["billing_error", "authentication_failed", "invalid_request"]) {
    assert.equal((await f.observe("StopFailure", { error })).resume, null);
    await f.invoke("PostCompact", { trigger: "auto" });
    assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 4 });
  }
});

for (const agentType of ["claude", "codex"]) {
  test(`${agentType} only the current claim receives task context after compaction, without copying checkpoint text`, async (t) => {
    const f = agentType === "codex" ? await codexFixture(t, { nativeSessionId: randomUUID() }) : await fixture(t);
    f.task.run = { terminalId: f.record.id, runId: f.record.runId };
    f.task.checkpoint = { summary: "private-checkpoint-body" };
    const baseline = structuredClone(f.task);
    const accepted = await f.observe("SessionStart", { source: "compact", compact_summary: "private-summary",
      agent_type: "custom-root", turn_id: randomUUID() });
    assert.equal(accepted.resume, null);
    const context = accepted.output.hookSpecificOutput;
    assert.equal(context.hookEventName, "SessionStart");
    assert.match(context.additionalContext, /cli_link_get_task.*cli_link_get_handoff/);
    assert.match(context.additionalContext, /task-current.*attempt 1/);
    assert.ok(context.additionalContext.includes(f.record.agentId));
    assert.match(context.additionalContext, /do not claim again/);
    assert.doesNotMatch(JSON.stringify(accepted), /private-/);
    assert.deepEqual((await f.read()).compaction, { state: "completed", trigger: "unknown", updatedAt: (await f.read()).updatedAt });
    assert.deepEqual(f.task, baseline);
    for (const change of [
      { status: "completed" }, { status: "cancelled" }, { assignedAgentId: "another-agent" },
      { attempts: 2 }, { execution: { agentId: "another-agent", attempt: 1 } },
      { execution: { agentId: f.record.agentId, attempt: 2 } },
      { run: { terminalId: f.record.id, runId: randomUUID() } },
      { run: { terminalId: randomUUID(), runId: f.record.runId } },
    ]) {
      Object.assign(f.task, baseline, change);
      assert.deepEqual(await f.observe("SessionStart", { source: "compact" }), { output: {}, resume: null });
    }
    Object.assign(f.task, baseline);
    f.tasks.push({ ...baseline, id: "another-current-task" });
    assert.deepEqual(await f.observe("SessionStart", { source: "compact" }), { output: {}, resume: null });
  });
}

test("compaction restores current task directions together with queued instruction reminders", async (t) => {
  const f = await fixture(t);
  f.task.instructions.push({ requestId: "instruction-current", status: "queued", body: "private-instruction-body" });
  const before = structuredClone(f.task);
  const result = await f.invoke("SessionStart", { source: "compact" });
  assert.match(result.hookSpecificOutput.additionalContext, /cli_link_get_handoff/);
  assert.match(result.hookSpecificOutput.additionalContext, /cli_link_receive_task_instructions/);
  assert.doesNotMatch(JSON.stringify(result), /private-instruction-body/);
  assert.deepEqual(f.task, before);
});

test("Codex compaction restores only current task directions while pending feedback stays in the panel", async (t) => {
  const f = await codexFixture(t, { nativeSessionId: randomUUID(), recover: true });
  f.task.run = { terminalId: f.record.id, runId: f.record.runId };
  f.task.checkpoint = { summary: "private-checkpoint-body" };
  f.task.instructions.push({ requestId: "instruction-current", status: "queued", body: "private-instruction-body" });
  f.messages.push(f.message());
  const before = structuredClone({ tasks: f.tasks, messages: f.messages });
  const recordBefore = await readFile(f.recordPath, "utf8");
  assert.deepEqual(await f.observe("SessionStart", { source: "startup" }), { output: {}, resume: null });
  f.advance(1000);
  const accepted = await f.observe("SessionStart", { source: "compact", compact_summary: "private-summary" });
  assert.equal(accepted.resume, null);
  assert.equal(accepted.output.hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(accepted.output.hookSpecificOutput.additionalContext, /cli_link_get_task.*cli_link_get_handoff/);
  assert.match(accepted.output.hookSpecificOutput.additionalContext, /task-current.*attempt 1/);
  assert.doesNotMatch(JSON.stringify(accepted), /cli_link_receive_task_instructions|cli_link_read_messages|cli_link_ack_message|feedback|private-|message-current|instruction-current/);
  assert.equal(await readResumePlan(f.root, f.identity()), null);
  for (const activity of [await f.read(), await f.onDisk()]) {
    assert.equal(activity.source, "codex_hook");
    assert.equal(activity.compaction.state, "completed");
    assert.deepEqual(activity.pendingMessageIds, ["message-current"]);
    assert.deepEqual(activity.pendingInstructionIds, [{ taskId: f.task.id, instructionId: "instruction-current" }]);
    assert.equal(activity.reminderEmitted, false);
    assert.equal(activity.lastReminderAt, null);
    for (const name of ["failure", "recentFailures", "recovery"]) assert.equal(name in activity, false, name);
    assert.doesNotMatch(JSON.stringify(activity), /private-/);
  }
  assert.deepEqual({ tasks: f.tasks, messages: f.messages }, before);
  assert.equal(await readFile(f.recordPath, "utf8"), recordBefore);
});

test("an opted-in window records one plan per failure and keeps retrying beyond two attempts", async (t) => {
  const f = await recoveringFixture(t);
  const accepted = await f.observe("StopFailure", { error: "overloaded" });
  const raw = await f.onDisk();
  assert.match(raw.recovery.planId, UUID_PATTERN);
  assert.deepEqual(raw.recovery, { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded", category: "capacity",
    planId: raw.recovery.planId, claim });
  // The panel sees a bounded state and a count. The wait, the error type, the identity of the plan
  // and the claim it is pinned to all stay in the hook.
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 1 });
  const plan = { waitMs: 1000, attempt: 1, error: "overloaded", planId: raw.recovery.planId,
    sessionId: raw.sessionId, updatedAt: raw.updatedAt, claim };
  // The event that was accepted is handed its own plan, and a later read of the record finds that
  // same plan rather than a different one.
  assert.deepEqual(accepted.resume, plan);
  assert.deepEqual(accepted.output, {});
  assert.deepEqual(await readResumePlan(f.root, f.identity()), plan);
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), true);
  // Counters and private error details stay local rather than entering each retry prompt.
  assert.equal(resumeReminder(), "继续");
  // Each subsequent failure has its own identity and the same configured wait.
  const second = await f.observe("StopFailure", { error: "server_error" });
  const later = await f.onDisk();
  assert.deepEqual(later.recovery, { state: "waiting", attempts: 2, waitMs: 1000, error: "server_error", category: "server",
    planId: later.recovery.planId, claim });
  assert.notEqual(later.recovery.planId, raw.recovery.planId);
  assert.equal(second.resume.planId, later.recovery.planId);
  const third = await f.observe("StopFailure", { error: "overloaded" });
  assert.equal(third.resume.attempt, 3);
  assert.equal(await confirmResume(f.root, f.identity(), second.resume, f.deps), false);
  assert.deepEqual(await readResumePlan(f.root, f.identity()), third.resume);
  assert.equal(await confirmResume(f.root, f.identity(), third.resume, f.deps), true);
  assert.equal(await confirmResume(f.root, f.identity(), third.resume, f.deps), false);
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 3 });
});

test("Claude recovery defaults to no deadline and enforces explicitly saved finite limits", async t => {
  for (const [label, maxMinutes, elapsed, allowed] of [["default", undefined, 3 * 24 * 60 * 60000, true],
    ["saved twenty minutes", 20, 20 * 60000, false],
    ["saved finite", 1, 60000, false], ["before finite deadline", 1, 59000, true], ["saved unlimited", 0, 21 * 60000, true]]) {
    await t.test(label, async t => {
      const f = await recoveringFixture(t, { recoverySettings: maxMinutes === undefined ? undefined : { maxMinutes } });
      const plan = (await f.observe("StopFailure", { error: "overloaded" })).resume;
      f.advance(elapsed);
      assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), allowed);
      assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false, "a consumed or expired plan cannot wake twice");
      assert.equal(await readResumePlan(f.root, f.identity()), null);
      if (!allowed) {
        assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 1, code: "recovery_time_limit" });
        await f.observe("Notification", { notification_type: "idle_prompt" });
        assert.equal((await f.read()).recovery.code, "recovery_time_limit", "a passive notice keeps the stop reason");
      }
    });
  }
});

test("Claude's continuous deadline survives passive notices, recurrence expiry and a second failure", async t => {
  const f = await recoveringFixture(t, { recoverySettings: { maxMinutes: 1 } });
  const first = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  const startedAt = (await f.onDisk()).recoveryStartedAt;
  f.advance(30000);
  assert.equal(await confirmResume(f.root, f.identity(), first, f.deps), true);
  await f.observe("UserPromptSubmit");
  const second = (await f.observe("StopFailure", { error: "server_error" })).resume;
  assert.equal(second.attempt, 2);
  f.advance(29000);
  await f.observe("Notification", { notification_type: "idle_prompt" });
  assert.equal((await f.onDisk()).recoveryStartedAt, startedAt);
  f.advance(1000);
  assert.equal(await confirmResume(f.root, f.identity(), second, f.deps), false);
  assert.equal((await f.observe("StopFailure", { error: "overloaded" })).resume, null);
  assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 2, code: "recovery_time_limit" }, "an expired episode is not labeled as a compaction request");
  f.advance(180000);
  await f.observe("Notification", { notification_type: "idle_prompt" });
  assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 0, code: "recovery_time_limit" });
  assert.equal((await f.observe("StopFailure", { error: "overloaded" })).resume, null, "the short recurrence window cannot reset the continuous deadline");
  const expired = await f.onDisk();
  assert.equal(expired.recoveryStartedAt, startedAt);
  assert.deepEqual(expired.recovery, { state: "idle", attempts: 0, code: "recovery_time_limit" }, "an expired new failure spends no new attempt");
});

test("a completed Claude turn or explicitly re-enabled guard starts a fresh recovery clock", async t => {
  for (const reset of ["completed", "reenabled"]) {
    await t.test(reset, async t => {
      const f = await recoveringFixture(t, { recoverySettings: { maxMinutes: 1 } });
      await f.observe("StopFailure", { error: "overloaded" });
      f.advance(180000);
      await f.observe("Notification", { notification_type: "idle_prompt" });
      assert.equal((await f.read()).recovery.code, "recovery_time_limit");
      if (reset === "completed") await f.observe("Stop");
      else { f.record.recoverySettings.enabledAt = new Date(f.deps.now()).toISOString(); await f.saveRecord(); }
      const next = (await f.observe("StopFailure", { error: "overloaded" })).resume;
      assert.ok(next);
      assert.equal((await f.onDisk()).recoveryStartedAt, new Date(f.deps.now()).toISOString());
      f.advance(30000);
      assert.equal(await confirmResume(f.root, f.identity(), next, f.deps), true);
    });
  }
});

test("Claude checks the deadline after a slow task read and honors settings changed during the wait", async t => {
  const f = await recoveringFixture(t, { recoverySettings: { maxMinutes: 0 } });
  const plan = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  f.record.recoverySettings.maxMinutes = 1; await f.saveRecord(); f.advance(59000);
  const deps = { ...f.deps, listTasks: async (...args) => { f.advance(2000); return f.deps.listTasks(...args); } };
  assert.equal(await confirmResume(f.root, f.identity(), plan, deps), false);
  assert.equal((await f.onDisk()).recovery.code, "recovery_time_limit");
});

test("a legacy Claude plan keeps its original activity time across the first passive notice", async t => {
  const f = await recoveringFixture(t, { recoverySettings: { maxMinutes: 1 } });
  const plan = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  const raw = await f.onDisk(); delete raw.recoveryStartedAt;
  await writeFile(f.activityPath, JSON.stringify(raw));
  f.advance(59000);
  await f.observe("Notification", { notification_type: "idle_prompt" });
  assert.equal((await f.onDisk()).recoveryStartedAt, raw.updatedAt);
  f.advance(1000);
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false);
  assert.equal((await f.read()).recovery.code, "recovery_time_limit");
});

test("a planned resume is abandoned when the window, the run or the opt-in moved during the wait", async (t) => {
  const f = await recoveringFixture(t);
  await f.invoke("StopFailure", { error: "overloaded" });
  const plan = await readResumePlan(f.root, f.identity());
  assert.ok(plan);

  // The user continued the window themselves, so the next hook moves the record on.
  f.advance(1000);
  await f.invoke("UserPromptSubmit");
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false);
  assert.equal(await readResumePlan(f.root, f.identity()), null);

  // The window ended while the hook was waiting.
  f.advance(1000);
  await f.invoke("StopFailure", { error: "overloaded" });
  const second = await readResumePlan(f.root, f.identity());
  assert.ok(second);
  f.record.status = "exited";
  await f.saveRecord();
  assert.equal(await confirmResume(f.root, f.identity(), second, f.deps), false);

  // Recovery was switched off between the failure and the wake.
  f.record.status = "running";
  f.record.recover = false;
  await f.saveRecord();
  assert.equal(await confirmResume(f.root, f.identity(), second, f.deps), false);
  assert.equal(await readResumePlan(f.root, f.identity()), null);

  // A new failure gets a new plan, while the abandoned one stays unusable.
  f.record.recover = true;
  await f.saveRecord();
  f.advance(1000);
  const third = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  assert.equal(third.attempt, 3);
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 3 });
  assert.equal(await confirmResume(f.root, f.identity(), second, f.deps), false);
  assert.deepEqual(await readResumePlan(f.root, f.identity()), third);

  // A plan from another window, or one whose identity was never recorded, resumes nothing either.
  const g = await recoveringFixture(t);
  const own = (await g.observe("StopFailure", { error: "overloaded" })).resume;
  assert.equal(await confirmResume(f.root, f.identity(), own, f.deps), false);
  assert.equal(await confirmResume(g.root, g.identity(), { ...own, planId: randomUUID() }, g.deps), false);
  assert.equal(await confirmResume(g.root, g.identity(), { ...own, planId: undefined }, g.deps), false);
  assert.equal(await confirmResume(g.root, g.identity(), own, g.deps), true);
});

test("an idle notice leaves a pending plan alone, and anything that moved the window cancels it", async (t) => {
  const f = await recoveringFixture(t);
  const first = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  assert.equal(first.waitMs, 1000);
  // While the hook is waiting the window reports that it is idle, waiting for input. That is
  // neither the user continuing nor a completed turn, so the plan, its identity, its wait and its
  // count all survive it, and the notice itself is given no plan to act on.
  f.advance(500);
  const notice = await f.observe("Notification", { notification_type: "idle_prompt" });
  assert.equal(notice.resume, null);
  const carried = await f.onDisk();
  assert.equal(carried.event, "Notification");
  assert.equal(carried.phase, "idle");
  assert.deepEqual(carried.recovery, { state: "waiting", attempts: 1, waitMs: 1000, error: "overloaded", category: "capacity",
    planId: first.planId, claim });
  assert.deepEqual(await readResumePlan(f.root, f.identity()), { ...first, updatedAt: carried.updatedAt });
  assert.equal(await confirmResume(f.root, f.identity(), first, f.deps), true);

  // Later waits obey the same identity and activity checks.
  f.advance(1000);
  const next = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  assert.equal(next.waitMs, 1000);
  assert.equal(next.attempt, 2);
  f.advance(500);
  await f.observe("Notification", { notification_type: "idle_prompt" });
  assert.deepEqual((await f.onDisk()).recovery, { state: "waiting", attempts: 2, waitMs: 1000, error: "overloaded", category: "capacity",
    planId: next.planId, claim });
  assert.equal(await confirmResume(f.root, f.identity(), next, f.deps), true);

  // Everything that is the user, a person's decision, a tool actually running, a completed turn, a
  // newer failure or the session itself still abandons the pending plan. Each case gets its own
  // window so one attempt budget cannot carry across them.
  for (const [name, extra] of [["UserPromptSubmit", {}], ["PermissionRequest", {}], ["PreToolUse", {}],
    ["PostToolUse", {}], ["Stop", {}], ["SessionEnd", {}], ["Notification", { notification_type: "permission_prompt" }],
    ["Notification", { notification_type: "elicitation_dialog" }], ["StopFailure", { error: "overloaded" }]]) {
    const label = `${name} ${extra.notification_type ?? ""}`.trim();
    const g = await recoveringFixture(t);
    const plan = (await g.observe("StopFailure", { error: "overloaded" })).resume;
    assert.equal(plan.attempt, 1);
    g.advance(1000);
    await g.observe(name, extra);
    assert.equal(await confirmResume(g.root, g.identity(), plan, g.deps), false, `${label} must cancel the pending plan`);
    // A newer failure plans its own next attempt; nothing else leaves anything pending at all.
    const pending = await readResumePlan(g.root, g.identity());
    assert.equal(pending?.planId ?? null, name === "StopFailure" ? (await g.onDisk()).recovery.planId : null, label);
    assert.notEqual(pending?.planId, plan.planId, `${label} must not leave the abandoned plan resumable`);
  }
});

test("one plan is confirmed once, so a duplicate or late hook cannot start a second resume", async (t) => {
  const f = await recoveringFixture(t);
  const plan = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  const both = await Promise.all([confirmResume(f.root, f.identity(), plan, f.deps),
    confirmResume(f.root, f.identity(), plan, f.deps)]);
  assert.equal(both.filter(Boolean).length, 1, "one plan is one resume");
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false);
  // The consumed plan is gone from the record, while the count still reports the attempt it spent.
  assert.equal(await readResumePlan(f.root, f.identity()), null);
  assert.deepEqual((await f.read()).recovery, { state: "waiting", attempts: 1 });
  const consumed = await f.onDisk();
  assert.match(consumed.recovery.claimedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  // Consuming a plan is not activity: the last observed event and its time stay where they were.
  assert.equal(consumed.updatedAt, plan.updatedAt);
  assert.equal(consumed.event, "StopFailure");
  // A late duplicate of the failure event plans its own attempt and cannot reuse the spent one.
  const late = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  assert.notEqual(late.planId, plan.planId);
  assert.equal(late.attempt, 2);
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), false);
  assert.equal(await confirmResume(f.root, f.identity(), late, f.deps), true);
});

test("the hook entry resumes only the failure event it accepted, and rejected events wait for nothing", async (t) => {
  const f = await recoveringFixture(t);
  const args = ["--no-warnings", hookScript, "--root", f.root, "--project", f.record.project,
    "--terminal-id", f.record.id, "--run-id", f.record.runId];
  const failure = { hook_event_name: "StopFailure", error: "overloaded", session_id: f.record.nativeSessionId, cwd: f.record.cwd };
  // A rejected event is one this window does not own: another session, a subagent thread, a
  // directory it never launched in, or a run that has been replaced. Each is executed here as the
  // real hook process, so a timeout rather than a clean exit would mean it waited to resume.
  const rejected = {
    "another session": { ...failure, session_id: randomUUID() },
    "a subagent thread": { ...failure, agent_id: "subagent-fixture", agent_transcript_path: path.join(f.directory, "sub.jsonl") },
    "a directory this window does not own": { ...failure, cwd: f.directory },
    "an invalid payload": { ...failure, cwd: "relative/path" },
  };
  for (const [label, event] of Object.entries(rejected)) {
    const execution = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true, timeout: 20000,
      input: JSON.stringify(event) });
    assert.equal(execution.status, 0, `${label} must exit without waiting`);
    assert.equal(execution.signal, null, `${label} must not be killed on a timeout`);
    assert.equal(execution.stdout, "{}", label);
    assert.equal(execution.stderr, "", `${label} must not emit a wake`);
    assert.equal(await readFile(f.activityPath, "utf8").catch((error) => error.code), "ENOENT", `${label} must not record activity`);
  }
  // A replaced run is rejected by the record, not by the event.
  const replaced = spawnSync(process.execPath, [...args.slice(0, -1), randomUUID()],
    { encoding: "utf8", windowsHide: true, timeout: 20000, input: JSON.stringify(failure) });
  assert.equal(replaced.status, 0);
  assert.equal(replaced.stdout, "{}");
  assert.equal(await readFile(f.activityPath, "utf8").catch((error) => error.code), "ENOENT");

  // The accepted event is the one that records a plan and then waits on it in its own process.
  const child = spawn(process.execPath, args, { windowsHide: true });
  t.after(() => child.kill("SIGKILL"));
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.end(JSON.stringify(failure));
  let raw = null;
  for (let waited = 0; waited < 20000 && !raw; waited += 50) {
    const value = await readFile(f.activityPath, "utf8").then(JSON.parse).catch(() => null);
    if (value?.recovery?.state === "waiting" && out === "{}") raw = value;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(raw, "the accepted failure event records its plan");
  assert.match(raw.recovery.planId, UUID_PATTERN);
  assert.equal(raw.recovery.waitMs, 1000);
  // This store holds no task for this window, so the plan is not pinned to a claim it never had.
  assert.equal("claim" in raw.recovery, false);
  assert.equal(child.exitCode, null, "the accepted event is the one still waiting");
  assert.equal(err, "");
  child.kill("SIGKILL");
  await once(child, "exit");
  // Nothing consumed the plan, so the record still shows the wait that was interrupted.
  assert.equal((await f.onDisk()).recovery.claimedAt, undefined);
});

test("a resume is pinned to the Bridge claim the window was executing, and an unbound window still works", async (t) => {
  const f = await recoveringFixture(t);
  const plan = (await f.observe("StopFailure", { error: "overloaded" })).resume;
  assert.deepEqual(plan.claim, claim);
  // The task this window was executing completed, was cancelled, moved to another attempt or was
  // taken over while the hook waited. None of those is a turn for this window to continue.
  const moved = async (mutate) => {
    const saved = structuredClone(f.tasks);
    mutate(f.tasks);
    try { return await confirmResume(f.root, f.identity(), plan, f.deps); }
    finally { f.tasks.splice(0, f.tasks.length, ...saved); }
  };
  assert.equal(await moved((tasks) => { tasks[0].status = "completed"; }), false, "a completed task is not resumed");
  assert.equal(await moved((tasks) => { tasks[0].status = "cancelled"; }), false, "a cancelled task is not resumed");
  assert.equal(await moved((tasks) => { tasks.length = 0; }), false, "a task that is gone is not resumed");
  assert.equal(await moved((tasks) => { tasks[0].attempts = 2; tasks[0].execution.attempt = 2; }), false);
  assert.equal(await moved((tasks) => { tasks[0].assignedAgentId = "terminal-claude-other"; }), false);
  assert.equal(await moved((tasks) => { tasks[0].execution.agentId = "terminal-claude-other"; }), false);
  assert.equal(await moved((tasks) => { tasks[0].execution.attempt = 2; }), false);
  assert.equal(await moved((tasks) => { tasks.push({ ...structuredClone(tasks[0]), id: "task-other" }); }), false);
  // A store that cannot be read is not permission either, and one empty list is never read as one.
  const unreadable = { ...f.deps, listTasks: async () => { throw new Error("store unavailable"); } };
  assert.equal(await confirmResume(f.root, f.identity(), plan, unreadable), false);
  // The same claim on the same attempt is what resumes.
  assert.equal(await confirmResume(f.root, f.identity(), plan, f.deps), true);

  // A window bound to no Bridge task — a CLI someone launched and is using by hand — is pinned to
  // nothing and keeps working, without the plan inventing a claim for it.
  const manual = await recoveringFixture(t);
  manual.tasks.length = 0;
  const own = (await manual.observe("StopFailure", { error: "overloaded" })).resume;
  assert.equal(own.claim, null);
  assert.equal("claim" in (await manual.onDisk()).recovery, false);
  assert.equal(await confirmResume(manual.root, manual.identity(), own, { ...manual.deps,
    listTasks: async () => { throw new Error("store unavailable"); } }), true);
});

test("an unreadable or ambiguous task claim records the failure without creating a resume", async (t) => {
  for (const scenario of ["unreadable", "multiple", "wrong-attempt"]) {
    const f = await recoveringFixture(t);
    const savedRead = f.deps.listTasks;
    if (scenario === "unreadable") f.deps.listTasks = async () => { throw new Error("private store detail"); };
    if (scenario === "multiple") f.tasks.push({ ...structuredClone(f.task), id: "task-other" });
    if (scenario === "wrong-attempt") f.task.execution.attempt = 2;
    const observed = await f.observe("StopFailure", { error: "overloaded" });
    assert.equal(observed.resume, null, scenario);
    assert.equal(await readResumePlan(f.root, f.identity()), null, scenario);
    const raw = await f.onDisk();
    assert.deepEqual(raw.failure, { error: "overloaded", recovery: "transient", category: "capacity" });
    assert.deepEqual(raw.recovery, { state: "idle", attempts: 0 });
    assert.doesNotMatch(JSON.stringify(raw), /private store detail/);
    assert.equal((await f.observe("Notification", { notification_type: "idle_prompt" })).resume, null);

    f.deps.listTasks = savedRead;
    f.tasks.splice(1);
    f.task.execution.attempt = 1;
    const retried = (await f.observe("StopFailure", { error: "server_error" })).resume;
    assert.equal(retried.attempt, 1, "a rejected plan did not spend a resume");
    assert.deepEqual(retried.claim, claim);
    assert.equal(await confirmResume(f.root, f.identity(), retried, f.deps), true);
  }
});

test("an account or rejected failure cancels recovery even after repeated temporary errors", async (t) => {
  for (const error of ["billing_error", "authentication_failed", "invalid_request", "unknown"]) {
    const f = await recoveringFixture(t);
    for (let i = 0; i < 3; i++) await f.observe("StopFailure", { error: "overloaded" });
    await f.observe("Notification", { notification_type: "idle_prompt" });
    assert.equal((await f.read()).recovery.state, "waiting");
    assert.equal((await f.observe("StopFailure", { error })).resume, null, error);
    assert.deepEqual((await f.read()).failure, classifyFailure(error));
    assert.deepEqual((await f.read()).recovery, { state: "idle", attempts: 3 }, error);
    assert.equal(await readResumePlan(f.root, f.identity()), null);
    await f.observe("Notification", { notification_type: "idle_prompt" });
    assert.equal((await f.read()).recovery.state, "idle", "a notice does not restore the old hold");
  }
});

test("repeated account, quota and rejected failures keep their own fault instead of asking for a compaction", async (t) => {
  const f = await recoveringFixture(t);
  // The reported case: three billing errors in a row. Each one needs the account fixed, so the
  // window stays idle with no attempt spent and is never asked to compact anything.
  for (const [error, recovery] of [["billing_error", "blocked"], ["billing_error", "blocked"], ["billing_error", "blocked"],
    ["authentication_failed", "blocked"], ["invalid_request", "rejected"]]) {
    const observed = await f.observe("StopFailure", { error });
    assert.equal(observed.resume, null, `${error} must not be resumed`);
    const raw = await f.onDisk();
    assert.deepEqual(raw.recovery, { state: "idle", attempts: 0 }, `${error} must not be held for a compaction`);
    // The fault itself stays on the record, classified, for the person who has to deal with it.
    assert.deepEqual(raw.failure, { error, recovery });
  }
  // A blocked failure spends no attempt; a later eligible failure can continue.
  const g = await recoveringFixture(t);
  assert.equal((await g.observe("StopFailure", { error: "overloaded" })).resume.attempt, 1);
  assert.equal((await g.observe("StopFailure", { error: "billing_error" })).resume, null);
  assert.deepEqual((await g.onDisk()).recovery, { state: "idle", attempts: 1 });
  assert.equal((await g.observe("StopFailure", { error: "server_error" })).resume.attempt, 2);
  assert.equal((await g.observe("StopFailure", { error: "overloaded" })).resume.attempt, 3);
  assert.deepEqual((await g.read()).recovery, { state: "waiting", attempts: 3 });
});

test("account problems and windows that never opted in are never resumed", async (t) => {
  const f = await recoveringFixture(t);
  for (const error of ["billing_error", "authentication_failed", "invalid_request"]) {
    await f.invoke("StopFailure", { error });
    assert.deepEqual((await f.onDisk()).recovery, { state: "idle", attempts: 0 }, `${error} must not plan a resume`);
    assert.equal(await readResumePlan(f.root, f.identity()), null);
    f.advance(120000);
  }
  // An opted-out window keeps exactly the record and the public shape it had before.
  const plain = await fixture(t, { status: "running" });
  await plain.invoke("StopFailure", { error: "overloaded" });
  assert.equal("recovery" in await plain.onDisk(), false);
  assert.equal("recovery" in await plain.read(), false);
  assert.equal(await readResumePlan(plain.root, plain.identity()), null);
  // Nothing outside the bounded enum survives a record edited on disk.
  const raw = await f.onDisk();
  await writeFile(f.activityPath, JSON.stringify({ ...raw, recovery: { state: "compacting", attempts: 9, waitMs: 1 } }));
  assert.equal((await f.read()).recovery, null);
  assert.equal(await readResumePlan(f.root, f.identity()), null);
});

test("passive idle notification preserves non-retryable StopFailure until a new turn starts", async (t) => {
  for (const [error, recovery] of [["max_output_tokens", "rejected"], ["billing_error", "blocked"], ["invalid_request", "rejected"]]) {
    const f = await recoveringFixture(t);
    assert.equal((await f.observe("StopFailure", { error })).resume, null, error);
    f.advance(60000);
    await f.observe("Notification", { notification_type: "idle_prompt" });
    const afterIdle = await f.read();
    assert.equal(afterIdle.phase, "error", `${error} must stay visible after idle_prompt`);
    assert.deepEqual(afterIdle.failure, { error, recovery });
    assert.equal(afterIdle.recovery.state, "idle");
    // Starting a real new turn clears the retained failure cleanly.
    f.advance(1000);
    await f.observe("UserPromptSubmit");
    const afterPrompt = await f.read();
    assert.equal(afterPrompt.phase, "working");
    assert.equal(afterPrompt.failure, null);
  }
});
