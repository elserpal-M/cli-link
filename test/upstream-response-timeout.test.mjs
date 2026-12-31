import assert from "node:assert/strict";
import test from "node:test";
import { incompleteStream } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { normalizeRecoveryRules, recoveryRuleAllowed, desktopRecoveryRuleAllowed, applyChannelRecoveryRules } from "../src/recovery-rules.mjs";

const prefix = "stream disconnected before completion: Generation did not complete: waiting for the upstream response timed out.";
const message = prefix + " This site started transmitting a response, but it may contain only status information."
  + " No automatic retry was made after that to avoid duplicate output or tool execution."
  + " Check existing content and tool execution status before retrying. (request id: PRIVATE_REQUEST)";
const interrupted = prefix.replace("waiting for the upstream response timed out", "the upstream response was interrupted");
const rules = normalizeRecoveryRules();
const desktop = (text, status = "failed", selected = rules) =>
  latestTurnEvidence({ turns: [{ id: "failed-timeout", status, error: { message: text } }] }, selected);

test("the complete upstream response timeout uses the shared connection category without retaining its body", () => {
  for (const text of [message, prefix, prefix.slice(0, -1), message.toUpperCase(), message.replace(": ", ":\n"),
    JSON.stringify({ error: { message: message.replace("waiting for", "waiting\tfor") } })]) {
    assert.equal(incompleteStream(text), true);
    const codex = classifyCodexFailure("other", text, rules), hook = classifyFailure("unknown", text, rules), app = desktop(text);
    assert.deepEqual(codex, { error: "responseStreamDisconnected", recovery: "transient", incompleteStream: true, category: "connection" });
    assert.deepEqual(hook, { error: "server_error", recovery: "transient", category: "connection" });
    assert.equal(app.failureKind, "stream_disconnected"); assert.equal(app.category, "connection");
    assert.equal(desktopRecoveryRuleAllowed(app, rules), true);
    assert.doesNotMatch(JSON.stringify([codex, hook, app]), /PRIVATE_REQUEST|timed out|started transmitting/i);
  }
});

test("the timeout respects saved connection opt-outs and keeps custom phrases literal", () => {
  const inherited = applyChannelRecoveryRules(rules, { builtin: ["connection"], custom: [{ text: interrupted, enabled: true }] });
  for (const selected of [inherited, { ...inherited, builtin: [] }]) {
    const expected = selected.builtin.includes("connection");
    assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", message, selected), selected), expected);
    assert.equal(recoveryRuleAllowed(classifyFailure("unknown", message, selected), selected), expected);
    assert.equal(desktopRecoveryRuleAllowed(desktop(message, "failed", selected), selected), expected);
  }
  assert.equal(incompleteStream(interrupted), false);
  const customOnly = { builtin: [], custom: [{ text: interrupted, enabled: true }] };
  assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", interrupted, customOnly), customOnly), true);
  assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", message, customOnly), customOnly), false);
});

test("similar wording, refused failures and nonfailed turns do not become timeout recovery", () => {
  const nearMisses = [undefined, "request timed out", "waiting for the upstream response timed out.",
    "stream disconnected before completion: waiting for the upstream response timed out.",
    "Generation did not complete: waiting for the upstream response timed out.", interrupted,
    prefix.replace("timed out.", "timed outward."), prefix.replace("response", "request"),
    JSON.stringify({ error: { message: JSON.stringify(message.replace("waiting for", "waiting\nfor")) } })];
  for (const text of nearMisses) {
    assert.equal(incompleteStream(text), false, String(text));
    assert.notEqual(classifyCodexFailure("other", text, rules).recovery, "transient");
    assert.notEqual(classifyFailure("unknown", text, rules)?.recovery, "transient");
    assert.equal(desktopRecoveryRuleAllowed(desktop(text), rules), false);
  }
  for (const text of [
    ...[400, 401, 402, 403, 404, 409, 422].map(status => `HTTP ${status}: ${message}`),
    ...["insufficient_quota", "permission denied", "authentication failed", "cyber policy", "misalignment policy violation",
      "余额不足", "agy_sign_in_required", "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id"]
      .map(reason => message + "; " + reason)]) {
    assert.equal(incompleteStream(text), false, text);
    assert.equal(recoveryRuleAllowed(classifyCodexFailure("other", text, rules), { builtin: ["connection"], custom: [] }), false);
    assert.equal(recoveryRuleAllowed(classifyFailure("unknown", text, rules), { builtin: ["connection"], custom: [] }), false);
    assert.equal(desktopRecoveryRuleAllowed(desktop(text), { builtin: ["connection"], custom: [] }), false);
  }
  for (const info of ["unauthorized", "usageLimitExceeded", "sessionBudgetExceeded", "cyberPolicy", "badRequest", "contextWindowExceeded",
    { responseStreamDisconnected: { httpStatusCode: 403 } }])
    assert.notEqual(classifyCodexFailure(info, message, rules).recovery, "transient");
  for (const type of ["authentication_failed", "account_on_hold", "billing_error", "invalid_request", "model_not_found"])
    assert.notEqual(classifyFailure(type, message, rules)?.recovery, "transient");
  for (const status of ["inProgress", "completed", "interrupted"])
    assert.equal(desktop(message, status).failureKind, null);
});
