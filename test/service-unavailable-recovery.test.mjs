import assert from "node:assert/strict";
import test from "node:test";
import { serviceTemporarilyUnavailable } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { normalizeRecoveryRules, recoveryRuleAllowed } from "../src/recovery-rules.mjs";

const message = "stream disconnected before completion: Service temporarily unavailable, please retry later";
const desktop = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "service-turn", status, error: { message: text } }] });

test("the localized retryable site failure observes the server rule and drops its request ID", () => {
  const text = "stream disconnected before completion: 站点出错了，请稍后重试；多次出现请联系管理员。（请求ID：synthetic-ID-001）";
  const rules = normalizeRecoveryRules(undefined);
  const failure = classifyCodexFailure("other", text, rules);
  assert.deepEqual(failure, { error: "internalServerError", recovery: "transient", category: "server" });
  assert.equal(recoveryRuleAllowed(failure, rules), true);
  assert.equal(recoveryRuleAllowed(failure, { builtin: ["connection"], custom: [] }), false);
  assert.equal(desktop(text).failureKind, "stream_disconnected");
  for (const reason of ["HTTP 403", "quota exhausted", "policy violation", "invalid_encrypted_content"])
    assert.notEqual(classifyCodexFailure("other", text + " " + reason, rules).recovery, "transient");
  for (const shorter of ["请稍后重试", text.split("；")[0], text.replace("站点", "身份")])
    assert.equal(classifyCodexFailure("other", shorter, rules).recovery, "unknown");
  for (const native of ["unauthorized", "usageLimitExceeded", "contextWindowExceeded", "misalignmentPolicyViolation"])
    assert.notEqual(classifyCodexFailure(native, text, rules).recovery, "transient");
});

test("the complete temporary service error retries across clients without a custom rule", () => {
  for (const text of [message, message.toUpperCase(), message.replace(", ", ",\n"),
    "Service temporarily unavailable, please retry later", JSON.stringify({ error: { message } }),
    JSON.stringify({ error: { message } }).replace("Service", "\\u0053ervice")]) {
    assert.equal(serviceTemporarilyUnavailable(text), true);
    assert.deepEqual(classifyCodexFailure("other", text), { error: "internalServerError", recovery: "transient" });
    assert.equal(desktop(text).failureKind, "stream_disconnected");
    assert.deepEqual(classifyFailure("unknown", text), { error: "server_error", recovery: "transient" });
    assert.doesNotMatch(JSON.stringify([classifyCodexFailure("other", text), desktop(text), classifyFailure("unknown", text)]), /temporarily|retry later|completion/i);
  }
  for (const status of [408, 429, 503, 524]) {
    const text = `HTTP ${status}: ${message}`;
    assert.equal(serviceTemporarilyUnavailable(text), true);
    assert.equal(classifyCodexFailure("other", text).recovery, "transient");
    assert.equal(desktop(text).failureKind, status === 429 ? "rate_limit" : "stream_disconnected");
    assert.equal(classifyFailure("unknown", text).recovery, "transient");
  }
});

test("temporary service wording does not override refusals or broaden generic unavailability", () => {
  for (const text of [undefined, "Service temporarily unavailable", "Service unavailable, please retry later",
    "stream disconnected before completion: temporarily unavailable", "Service temporarily unavailable, please retry laterality",
    JSON.stringify(JSON.stringify({ error: { message: message.replace("Service", "Ser\\u0076ice") } })),
    ...[400, 401, 402, 403, 404, 409, 422].map(status => `HTTP ${status}: ${message}`),
    ...["insufficient_quota", "usage limit exceeded", "authentication failed", "permission denied", "policy violation", "余额不足"]
      .map(reason => `${message}; ${reason}`),
    JSON.stringify({ error: { message: `${message}; quota\texceeded` } }),
    JSON.stringify({ error: { message: `HTTP 403: ${message}` } }).replace("403", "\\u003403")]) {
    assert.equal(serviceTemporarilyUnavailable(text), false);
    assert.notEqual(classifyCodexFailure("other", text).recovery, "transient");
    assert.notEqual(desktop(text).failureKind, "stream_disconnected");
    assert.notEqual(classifyFailure("unknown", text)?.recovery, "transient");
  }
  for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "cyberPolicy", "contextWindowExceeded", "badRequest",
    { responseStreamDisconnected: { httpStatusCode: 401 } }, { httpConnectionFailed: { httpStatusCode: 404 } }])
    assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
  for (const type of ["authentication_failed", "account_on_hold", "billing_error", "invalid_request", "model_not_found"])
    assert.notEqual(classifyFailure(type, message).recovery, "transient");
  for (const status of ["inProgress", "completed", "interrupted"])
    assert.equal(desktop(message, status).failureKind, null);
});
