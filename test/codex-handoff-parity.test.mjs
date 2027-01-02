import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { terminalHandoffOwner } from "../src/codex-handoff-parity.mjs";
import { codexHandoffConfiguration, evaluateCodexAutoHandoff, evaluateFirstTurnCircuitBreaker,
  evaluatePreStopGuard, verifyHandoffConfigParity } from "../src/codex-auto-handoff.mjs";

const settings = {
  model: "fixture-model", effort: "high", sandbox_policy: { type: "workspace-write", profileId: ":workspace" },
  approval_policy: { mode: "on-request", fingerprint: "a".repeat(64) }, approvals_reviewer: "user",
  file_system: { mode: "restricted", fingerprint: "b".repeat(64) },
  network: { mode: "restricted", fingerprint: "c".repeat(64) },
};
const fields = Object.keys(settings);
function fixture() {
  const config = source => ({ ...structuredClone(settings), sources: Object.fromEntries(fields.map(key => [key, source])) });
  return { sourceEffective: config("owned_live_effective_settings"), targetLaunch: config("native_resolved_launch_settings") };
}

function refused(input, field, reason) {
  assert.deepEqual(verifyHandoffConfigParity(input), { ok: false, reasons: [reason], diffs: [{ field, reason }] });
}

test("the external choice follows one session, not a new conversation or a replacement run", () => {
  const nativeSessionId = randomUUID(), runId = randomUUID();
  const record = { nativeSessionId, runId, externalHandoffSessions: { [nativeSessionId]: runId } };
  assert.equal(terminalHandoffOwner(record), "codex-relay");
  assert.equal(terminalHandoffOwner({ ...record, runId: randomUUID() }), "codex-relay");
  assert.equal(terminalHandoffOwner({ ...record, nativeSessionId: randomUUID() }), null);
  assert.equal(terminalHandoffOwner({ ...record, runId: randomUUID(), nativeSessionId: randomUUID() }), undefined);
  assert.equal(terminalHandoffOwner({ ...record, handoffOwner: "other" }), null);
  for (const externalHandoffSessions of [false, [], null, { bad: runId }, { [nativeSessionId]: "wrong" }]) {
    const altered = { ...record, externalHandoffSessions };
    assert.equal(terminalHandoffOwner(altered), null);
    assert.equal(codexHandoffConfiguration(altered).reason, "external_handoff");
  }
});

test("all seven resolved dimensions match without changing evidence or enabling handoff", () => {
  const input = fixture();
  input.targetLaunch.network = { fingerprint: settings.network.fingerprint, mode: "restricted" };
  const before = structuredClone(input);
  assert.deepEqual(verifyHandoffConfigParity(input), { ok: true, reasons: [], diffs: [] });
  assert.deepEqual(input, before);
  assert.deepEqual(codexHandoffConfiguration({}), { eligible: false, reason: "thresholds_disabled" });
});

test("every dimension is strict in both directions, including rules hidden behind equal mode labels", () => {
  for (const [field, value] of [
    ["model", "different-model"], ["effort", "low"], ["sandbox_policy", { type: "read-only", profileId: ":read-only" }],
    ["approval_policy", { ...settings.approval_policy, mode: "never" }], ["approvals_reviewer", "auto_review"],
    ["network", { ...settings.network, mode: "enabled" }],
    ...["approval_policy", "file_system", "network"].map(key => [key, { ...settings[key], fingerprint: "e".repeat(64) }]),
  ]) {
    for (const side of ["sourceEffective", "targetLaunch"]) {
      const input = fixture();
      input[side][field] = value;
      refused(input, field, "mismatch");
    }
  }
});

test("even matching filesystem modes must be consistent with the attested sandbox", () => {
  const input = fixture();
  input.targetLaunch.file_system.mode = "unrestricted";
  refused(input, "file_system", "target_unconfirmed");
  input.sourceEffective.file_system.mode = "unrestricted";
  refused(input, "file_system", "source_unconfirmed");
  for (const config of [input.sourceEffective, input.targetLaunch])
    config.sandbox_policy = { type: "danger-full-access", profileId: ":danger-full-access" };
  assert.equal(verifyHandoffConfigParity(input).ok, true);
  input.targetLaunch.file_system.mode = "restricted";
  refused(input, "file_system", "target_unconfirmed");
});

test("each field needs an explicit value and independent provenance on both sides", () => {
  for (const [side, reason] of [["sourceEffective", "source_unconfirmed"], ["targetLaunch", "target_unconfirmed"]]) {
    for (const field of fields) {
      const input = fixture();
      delete input[side][field];
      refused(input, field, reason);
      for (const value of [undefined, null, "", "unknown", " UNKNOWN ", false, {}, []]) {
        input[side][field] = value;
        refused(input, field, reason);
      }
      input[side][field] = settings[field];
      delete input[side].sources[field];
      refused(input, field, reason);
      for (const source of [undefined, null, "unknown", "config_default", "native_settings", "native_session", "panel"]) {
        input[side].sources[field] = source;
        refused(input, field, reason);
      }
    }
  }
});

test("matching placeholders, incomplete policies and inherited or extra overrides are not evidence", () => {
  for (const change of [
    config => { delete config.sources; },
    config => { config.sources = Object.create(config.sources); },
    config => { config.model = "UNKNOWN"; },
    config => { config.sandbox_policy.profileId = ":read-only"; },
    config => { config.approval_policy.fingerprint = null; },
    config => { delete config.network.fingerprint; },
    config => { config.file_system.fingerprint = "unknown"; },
    config => { config.network.proxy = "private-value"; },
    config => { config.override = true; },
    config => { Object.defineProperty(config, "effort", { get() { assert.fail("should not read accessor"); } }); },
  ]) {
    const input = fixture();
    change(input.sourceEffective);
    change(input.targetLaunch);
    assert.equal(verifyHandoffConfigParity(input).ok, false);
  }
  for (const input of [undefined, null, {}, { sourceEffective: settings, targetLaunch: settings }])
    assert.equal(verifyHandoffConfigParity(input).ok, false);
});

test("collects all differences in field order without returning private values", () => {
  const input = fixture();
  input.targetLaunch.model = "private-model";
  input.sourceEffective.sources.effort = "config_default";
  input.targetLaunch.file_system.fingerprint = "d".repeat(64);
  delete input.targetLaunch.network;
  assert.deepEqual(verifyHandoffConfigParity(input), { ok: false, reasons: ["mismatch", "source_unconfirmed", "target_unconfirmed"],
    diffs: [{ field: "model", reason: "mismatch" }, { field: "effort", reason: "source_unconfirmed" },
      { field: "file_system", reason: "mismatch" }, { field: "network", reason: "target_unconfirmed" }] });
});

test("limits, auth and startup failures before a relay's first success break the chain immediately", () => {
  for (const failureKind of ["limit", "rate_limit", "quota", "usageLimitExceeded", "sessionBudgetExceeded", "contextWindowExceeded",
    "rateLimitExceeded", "imageLimitExceeded", "auth", "unauthorized", "authentication_failed", "startup", "native_control_start_failed",
    "terminal_runner_failed", "invalid_cli_configuration", "executable_missing", "diagnostics_start_failed"]) {
    assert.deepEqual(evaluateFirstTurnCircuitBreaker({ relayed: true, completedTurns: 0, failureKind }),
      { stop: true, reason: "first_turn_relay_failure" }, failureKind);
  }
  for (const completedTurns of [undefined, -1, "1", NaN])
    assert.equal(evaluateFirstTurnCircuitBreaker({ relayed: true, completedTurns, failureKind: "auth" }).stop, true);
});

test("a successful first turn allows another relay; unrelated failures and original sessions do not trip it", () => {
  const first = { relayed: true, completedTurns: 0, failureKind: "limit" };
  for (const change of [{ completedTurns: 1 }, { completedTurns: 5 }, { relayed: false }, { failureKind: null },
    { failureKind: "token_threshold" }, { failureKind: "serverOverloaded" }, { failureKind: "text mentioning unauthorized" }])
    assert.deepEqual(evaluateFirstTurnCircuitBreaker({ ...first, ...change }), { stop: false, reason: null });
});

function stopFixture() {
  const identity = { terminalId: "11111111-1111-1111-1111-111111111111", runId: "22222222-2222-2222-2222-222222222222",
    sessionId: "33333333-3333-3333-3333-333333333333" };
  const { terminalId, runId, sessionId } = identity, turnId = "44444444-4444-4444-4444-444444444444";
  const record = { id: terminalId, runId, nativeSessionId: sessionId, agentType: "codex", agentId: "fixture", project: "project",
    status: "running", revision: 1, runnerPid: 101, cliPid: 102, requests: [], handoffSettings: { maxTurns: 5 },
    nativeControlEnabled: true, nativeControl: { id: terminalId, runId, pid: 102, state: "ready" } };
  const session = { id: sessionId, state: "saved", version: "f".repeat(64) };
  const activity = { ...identity, source: "codex_hook", phase: "idle", event: "Stop", updatedAt: "2026-12-30T04:00:00Z", nativeEventId: turnId };
  const native = { ...identity, queueEmpty: true, turn: { source: "owned_live_server", threadId: sessionId, threadStatus: "idle",
    id: turnId, status: "completed", controlId: terminalId, completedAt: Date.parse(activity.updatedAt) } };
  const work = { project: record.project, tasks: [], claim: null, pendingEvents: [] };
  const metrics = { sessionId, available: true, reason: null, source: "codex_rollout", turnsConfidence: "verified",
    turns: 5, lastCompletedTurnId: turnId };
  const candidate = evaluateCodexAutoHandoff(record, { activity, native, work, metrics });
  assert.equal(candidate.eligible, true);
  const expected = { ...candidate.evidence, terminalId: candidate.request.terminalId,
    controlId: native.turn.controlId, sessionVersion: session.version };
  return { expected, session, native, activity, pendingEvents: work.pendingEvents, unconfirmedMessages: 0, receiptsPersisted: true };
}

test("pre-stop requires the reserved session version, run, hook and latest completed live turn", () => {
  const input = stopFixture(), before = structuredClone(input);
  assert.deepEqual(evaluatePreStopGuard(input), { ok: true, reason: null });
  assert.deepEqual(input, before);
  for (const [key, changes, reason] of [
    ["session", { version: "a".repeat(64) }, "session_changed"], ["session", { state: "missing" }, "session_changed"],
    ["native", { runId: input.expected.turnId }, "identity_changed"], ["activity", { sessionId: input.expected.runId }, "identity_changed"],
    ["activity", { phase: "working" }, "activity_changed"], ["activity", { updatedAt: "2026-12-30T04:00:01Z" }, "activity_changed"],
    ["activity", { event: "Interrupt" }, "activity_changed"], ["activity", { nativeEventId: input.expected.runId }, "activity_changed"],
    ["activity", { approval: {} }, "activity_changed"], ["activity", { compaction: { state: "started" } }, "activity_changed"],
    ["turn", { threadStatus: "active" }, "turn_changed"], ["turn", { status: "inProgress" }, "turn_changed"],
    ["turn", { controlId: input.expected.runId }, "turn_changed"], ["turn", { completedAt: null }, "turn_changed"],
    ["turn", { id: input.expected.runId }, "turn_changed"], ["turn", { source: "persisted_history" }, "turn_changed"],
  ]) {
    const row = structuredClone(input);
    Object.assign(key === "turn" ? row.native.turn : row[key], changes);
    assert.deepEqual(evaluatePreStopGuard(row), { ok: false, reason });
  }
});

test("empty live queue alone is insufficient: pending work, uncertain delivery or unsaved receipts abort", () => {
  for (const change of [row => { row.native.queueEmpty = false; }, row => { delete row.native.queueEmpty; },
    row => { row.pendingEvents.push({ kind: "instruction" }); }, row => { row.unconfirmedMessages = 1; }]) {
    const row = stopFixture();
    change(row);
    assert.deepEqual(evaluatePreStopGuard(row), { ok: false, reason: "queue_unconfirmed" });
  }
  for (const receiptsPersisted of [false, null, "true", 1])
    assert.deepEqual(evaluatePreStopGuard({ ...stopFixture(), receiptsPersisted }), { ok: false, reason: "receipts_not_persisted" });
  for (const key of Object.keys(stopFixture())) {
    const row = stopFixture();
    delete row[key];
    assert.equal(evaluatePreStopGuard(row).ok, false, key);
  }
  const row = stopFixture();
  delete row.expected.sessionVersion;
  delete row.session.version;
  assert.equal(evaluatePreStopGuard(row).ok, false);
});
