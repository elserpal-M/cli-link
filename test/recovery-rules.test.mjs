import test from "node:test";
import assert from "node:assert/strict";
import { builtinRecoveryErrors, normalizeRecoveryRules, recoveryRuleAllowed, restrictRecoveryRules, applyChannelRecoveryRules, desktopRecoveryRuleAllowed } from "../src/recovery-rules.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";

const all = () => normalizeRecoveryRules(undefined, ["temporary [pool].* busy"]);
test("rules validate finite choices, literal phrases, enabled state and duplicate identities", () => {
  for (const value of [null, {}, { builtin: ["invented"], custom: [] }, { builtin: ["rate_limit", "rate_limit"], custom: [] },
    { builtin: [], custom: [{ text: "ok" }] }, { builtin: [], custom: [{ text: "\n", enabled: false }] },
    { builtin: [], custom: [{ text: "same", enabled: true }, { text: " SAME ", enabled: false }] }])
    assert.throws(() => normalizeRecoveryRules(value), { code: "invalid_recovery_rules" });
  assert.deepEqual(normalizeRecoveryRules({ builtin: ["session", "rate_limit"], custom: [{ text: " literal.* ", enabled: false }] }),
    { builtin: ["rate_limit", "session"], custom: [{ text: "literal.*", enabled: false }] });
});

test("built-in classes stay distinct across Codex, CC and App metadata", () => {
  const cases = [
    ["HTTP 429: too many requests", "rate_limit"],
    ["concurrency limit exceeded for account, please retry later", "capacity"],
    ["stream disconnected before completion: idle timeout waiting for SSE", "connection"],
    ["stream disconnected before completion: Upstream request failed", "connection"],
    ["HTTP 503: service temporarily unavailable, please retry later", "server"],
  ];
  for (const [message, category] of cases) {
    const codex = classifyCodexFailure("other", message, all());
    const hook = classifyFailure("unknown", message, all());
    const desktop = latestTurnEvidence({ turns: [{ id: "test", status: "failed", error: { message } }] }, all());
    for (const failure of [codex, hook]) {
      assert.equal(failure.category, category, message);
      assert.equal(recoveryRuleAllowed(failure, { builtin: [category], custom: [] }), true);
      assert.equal(recoveryRuleAllowed(failure, { builtin: builtinRecoveryErrors.filter(key => key !== category), custom: [] }), false);
    }
    assert.equal(desktop.category, category, message);
    assert.equal(desktopRecoveryRuleAllowed(desktop, { builtin: [category], custom: [] }), true);
    assert.equal(desktopRecoveryRuleAllowed(desktop, { builtin: [], custom: [] }), false);
  }
  for (const [message, category] of [["Upstream rejected the request as invalid", "request"],
    ["Encrypted function output content could not be decrypted or decoded", "session"]]) {
    const failure = classifyCodexFailure("other", message, all());
    const desktop = latestTurnEvidence({ turns: [{ id: "test", status: "failed", error: { message } }] }, all());
    assert.equal(failure.category, category); assert.equal(desktop.category, category);
    assert.equal(recoveryRuleAllowed(failure, { builtin: [], custom: [] }), false);
  }
  assert.equal(classifyCodexFailure({ httpConnectionFailed: { httpStatusCode: 503 } }, null, all()).category, "server");
  const upstreamFailure = "stream disconnected before completion: Upstream request failed";
  const narrowedChannel = applyChannelRecoveryRules(normalizeRecoveryRules(), { builtin: ["connection"], custom: [] });
  for (const failure of [classifyCodexFailure("other", upstreamFailure, narrowedChannel), classifyFailure("unknown", upstreamFailure, narrowedChannel)])
    assert.equal(recoveryRuleAllowed(failure, narrowedChannel), true);
  const connectionDisabled = { builtin: [], custom: [] };
  assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", upstreamFailure, connectionDisabled), connectionDisabled), false);
  assert.equal(recoveryRuleAllowed(classifyFailure("unknown", upstreamFailure, connectionDisabled), connectionDisabled), false);
  const coded = latestTurnEvidence({ turns: [{ id: "coded", status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: upstreamFailure } }] }, all());
  assert.notEqual(coded.failureKind, "stream_disconnected");
});

test("custom identity survives reordering, disables and deletion without retaining the provider text", () => {
  const rules = all(), text = "PRIVATE temporary [POOL].* busy";
  for (const failure of [classifyCodexFailure("other", text, rules), classifyFailure("unknown", text, rules)]) {
    assert.equal(failure.category, "custom"); assert.equal(recoveryRuleAllowed(failure, rules), true);
    const changed = { builtin: [], custom: [{ text: "another error", enabled: true }, ...rules.custom] };
    assert.equal(recoveryRuleAllowed(failure, changed), true);
    changed.custom[1] = { ...changed.custom[1], enabled: false };
    assert.equal(recoveryRuleAllowed(failure, changed), false);
    assert.equal(recoveryRuleAllowed(failure, { builtin: [], custom: [] }), false);
    assert.doesNotMatch(JSON.stringify(failure), /PRIVATE|pool|busy/i);
  }
  assert.equal(classifyCodexFailure("other", "temporary XpoolX123 busy", rules).recovery, "unknown");
  const rate = classifyFailure("rate_limit", text, { builtin: [], custom: rules.custom });
  assert.equal(rate.error, "rate_limit"); assert.equal(recoveryRuleAllowed(rate, { builtin: [], custom: rules.custom }), false);
});

test("custom rules cannot authorize policy, quota, authentication, permissions or rejected requests", () => {
  for (const text of ["HTTP 429: insufficient_quota", "HTTP 401: invalid key", "HTTP 403: forbidden",
    "HTTP 400: bad request", "cyber policy", "misalignment policy violation", "permission denied",
    "invalid_api_key", "payment required", "Encrypted function output content could not be decrypted or decoded; insufficient_quota"]) {
    const rules = normalizeRecoveryRules(undefined, [text]);
    assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", text, rules), rules), false, text);
    assert.equal(recoveryRuleAllowed(classifyFailure("unknown", text, rules), rules), false, text);
    const desktop = latestTurnEvidence({ turns: [{ id: "test", status: "failed", error: { message: text } }] }, rules);
    assert.equal(desktopRecoveryRuleAllowed(desktop, rules), false, text);
  }
});

test("unresolved route restrictions only intersect and an ambiguous legacy plan cannot assume a narrower class", () => {
  const base = { builtin: ["rate_limit", "connection"], custom: [{ text: "mine", enabled: true }] };
  const limit = { builtin: ["connection", "server"], custom: [{ text: "new", enabled: true }] };
  assert.deepEqual(restrictRecoveryRules(base, limit), { builtin: ["connection"], custom: [{ text: "mine", enabled: false }] });
  const old = { error: "rate_limit", recovery: "transient" };
  assert.equal(recoveryRuleAllowed(old, undefined), true);
  assert.equal(recoveryRuleAllowed(old, normalizeRecoveryRules()), true);
  assert.equal(recoveryRuleAllowed(old, { builtin: ["rate_limit"], custom: [] }), false);
});

test("selected channel phrases apply without reopening disabled phrases or built-in errors", () => {
  const base = { builtin: ["connection"], custom: [{ text: "explicit stop", enabled: false }, { text: "window only", enabled: true }] };
  const channel = normalizeRecoveryRules(undefined, ["new channel phrase", " EXPLICIT STOP ", "HTTP 429: too many requests"]);
  const effective = applyChannelRecoveryRules(base, channel);
  assert.deepEqual(effective.builtin, ["connection"]);
  assert.deepEqual(effective.custom, [
    { text: "new channel phrase", enabled: true }, { text: "EXPLICIT STOP", enabled: false },
    { text: "HTTP 429: too many requests", enabled: true }]);
  for (const text of ["explicit stop", "window only", "HTTP 429: too many requests"]) {
    const turn = latestTurnEvidence({ turns: [{ id: "test", status: "failed", error: { message: text } }] }, effective);
    assert.equal(desktopRecoveryRuleAllowed(turn, effective), false, text);
  }
  const full = prefix => normalizeRecoveryRules(undefined, Array.from({ length: 20 }, (_, i) => `${prefix} ${i}`));
  assert.deepEqual(normalizeRecoveryRules(applyChannelRecoveryRules(full("window"), full("channel"))), full("channel"),
    "independent valid sets cannot overflow the 20-phrase contract");
  const disabled = applyChannelRecoveryRules(undefined, { builtin: [], custom: [{ text: "new channel phrase", enabled: false }] });
  assert.equal(desktopRecoveryRuleAllowed(latestTurnEvidence({ turns: [{ id: "test", status: "failed",
    error: { message: "new channel phrase" } }] }, disabled), disabled), false);
});
