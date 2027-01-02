import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { checkCodexHandoffPreferences, planCodexHandoffPreferences } from "../src/codex-handoff-preferences.mjs";

const args = ["--model", "test-model", "-c", 'model_reasoning_effort="high"', "--sandbox", "read-only",
  "--ask-for-approval", "on-request", "-c", 'approvals_reviewer="user"'];

function fixture() {
  const controlId = "281320b1-1590-46e3-8977-fe4daba0d215";
  const record = { agentType: "codex", id: "terminal", runId: "run", nativeSessionId: "session", cwd: "D:/private/workspace",
    cliPid: 123, nativeControlEnabled: true, nativeControl: { id: controlId, state: "ready", runId: "run", pid: 123 } };
  const identity = { terminalId: record.id, runId: record.runId, sessionId: record.nativeSessionId };
  const turn = { id: "774e1c38-f4aa-4a04-9a86-c909960c3d4a", status: "completed", completedAt: 100, source: "owned_live_server",
    controlId, threadId: record.nativeSessionId, threadStatus: "idle" };
  const settings = { model: "test-model", effort: "high", sandbox: "read-only", approvalPolicy: "on-request",
    approvalsReviewer: "user", profileId: ":read-only", approvalFingerprint: "a".repeat(64),
    network: { mode: "restricted", fingerprint: "b".repeat(64) },
    fileSystem: { mode: "restricted", fingerprint: "c".repeat(64) } };
  const launchIdentity = "d".repeat(64);
  const bound = { ...identity, turnId: turn.id, cwd: record.cwd };
  return { record, input: { native: { ...identity, turn, queueEmpty: true }, observationStartedAt: 120, now: 160,
    current: { ...bound, source: "owned_live_effective_settings", observedAt: 130, settings },
    candidate: { identity: launchIdentity, cwd: record.cwd, preferenceArgs: [...args] },
    target: { ...bound, source: "native_resolved_launch_settings", observedAt: 140, launchIdentity, settings: structuredClone(settings) } } };
}

function reject(reason, change) {
  const { record, input } = fixture();
  change(input, record);
  assert.deepEqual(checkCodexHandoffPreferences(record, input), { eligible: false, reason });
}

test("complete matching native policies produce explicit arguments without exposing evidence", () => {
  const { record, input } = fixture();
  const expected = { eligible: true,
    preferences: { model: "test-model", effort: "high", sandbox: "read-only", approvalPolicy: "on-request" }, args };
  assert.deepEqual(planCodexHandoffPreferences(record, input), expected);
  assert.deepEqual(checkCodexHandoffPreferences(record, input), expected);
});

test("canonical reviewer is carried to the actual launch arguments", () => {
  const { record, input } = fixture();
  input.current.settings.approvalsReviewer = input.target.settings.approvalsReviewer = "auto_review";
  input.candidate.preferenceArgs[args.length - 1] = 'approvals_reviewer="auto_review"';
  const result = checkCodexHandoffPreferences(record, input);
  assert.equal(result.eligible, true);
  assert.equal(result.args.at(-1), 'approvals_reviewer="auto_review"');
});

test("both other built-in profiles can be proven by complete resolved policies", () => {
  for (const [sandbox, profileId, mode] of [["workspace-write", ":workspace", "restricted"],
    ["danger-full-access", ":danger-full-access", "unrestricted"]]) {
    const { record, input } = fixture();
    for (const evidence of [input.current, input.target]) {
      Object.assign(evidence.settings, { sandbox, profileId });
      evidence.settings.fileSystem.mode = mode;
    }
    input.candidate.preferenceArgs[args.indexOf("read-only")] = sandbox;
    assert.equal(checkCodexHandoffPreferences(record, input).eligible, true);
  }
});

test("changes in every effective setting are refused", () => {
  for (const [key, value, reason] of [
    ["model", "other-model", "model_changed"], ["effort", "low", "effort_changed"],
    ["approvalPolicy", "never", "approval_policy_changed"], ["approvalsReviewer", "auto_review", "approvals_reviewer_changed"],
    ["approvalFingerprint", "e".repeat(64), "approval_rules_changed"],
  ]) reject(reason, ({ target }) => { target.settings[key] = value; });

  reject("sandbox_changed", ({ target }) => { Object.assign(target.settings, { sandbox: "workspace-write", profileId: ":workspace" }); });
  reject("network_rules_changed", ({ target }) => { target.settings.network.mode = "enabled"; });
  reject("network_rules_changed", ({ target }) => { target.settings.network.fingerprint = "e".repeat(64); });
  reject("filesystem_rules_changed", ({ target }) => { target.settings.fileSystem.fingerprint = "e".repeat(64); });
});

test("an old turn with no reviewer and named profiles with no resolved rules cannot authorize handoff", () => {
  reject("native_settings_unsupported", ({ current }) => { delete current.settings.approvalsReviewer; });
  reject("native_settings_unsupported", ({ current }) => { current.settings = { profileId: ":read-only" }; });
  reject("candidate_settings_unsupported", ({ target }) => { delete target.settings.network.fingerprint; });
});

test("native configuration defaults and display metadata do not become live proof", () => {
  for (const source of ["native_settings", "panel", "native_session"]) {
    reject("native_settings_unconfirmed", ({ current }) => { current.source = source; });
    reject("candidate_settings_unconfirmed", ({ target }) => { target.source = source; });
  }
});

test("custom profiles, unknown fields and unsupported values keep the original session", () => {
  for (const change of [
    settings => { settings.profileId = "custom-profile"; },
    settings => { settings.sandbox = "external"; },
    settings => { settings.approvalsReviewer = "guardian_subagent"; },
    settings => { settings.effort = "unsupported"; },
    settings => { settings.approvalPolicy = "untrusted"; },
    settings => { settings.network.unknownField = true; },
    settings => { settings.customOverride = true; },
  ]) reject("native_settings_unsupported", ({ current }) => change(current.settings));
});

test("the candidate must be the exact launch that the native resolver checked", () => {
  reject("candidate_settings_unconfirmed", ({ target }) => { target.launchIdentity = "e".repeat(64); });
  reject("candidate_settings_unconfirmed", ({ candidate }) => { candidate.preferenceArgs = args.slice(0, -2); });
  reject("candidate_settings_unconfirmed", ({ candidate }) => { candidate.cwd = "D:/another/workspace"; });
  for (const key of ["terminalId", "runId", "sessionId", "turnId", "cwd"]) {
    reject("candidate_settings_unconfirmed", ({ target }) => { target[key] = "other"; });
    reject("native_settings_identity_unconfirmed", ({ current }) => { current[key] = "other"; });
  }
});

test("proof must come from the last completed native turn and the current check window", () => {
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.sessionId = "other"; });
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.queueEmpty = false; });
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.turn.controlId = "different"; });
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.turn.threadId = "different"; });
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.turn.threadStatus = "active"; });
  reject("native_settings_identity_unconfirmed", ({ native }) => { native.turn.status = "inProgress"; });
  reject("native_settings_stale", ({ current }) => { current.observedAt = 119; });
  reject("native_settings_stale", ({ native }) => { native.turn.completedAt = 135; });
  reject("native_settings_stale", ({ current }) => { current.observedAt = 161; });
  reject("candidate_settings_stale", ({ target }) => { target.observedAt = 129; });
  reject("candidate_settings_stale", ({ target }) => { target.observedAt = 161; });
});
