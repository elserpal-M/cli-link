import assert from "node:assert/strict";
import test from "node:test";
import { sseIdleTimeout } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";

const message = "stream disconnected before completion: idle timeout waiting for SSE";
const desktop = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "idle-turn", status, error: { message: text } }] });

test("the reported SSE idle timeout uses the built-in 429 recovery category across clients", () => {
  for (const text of [message, message.toUpperCase(), message.replace(": ", ":\n"),
    JSON.stringify({ error: { message } }), `HTTP 429: ${message}`, `HTTP 503: ${message}`]) {
    assert.equal(sseIdleTimeout(text), true);
    for (const info of ["other", "responseStreamDisconnected", { responseStreamDisconnected: { httpStatusCode: null } }])
      assert.deepEqual(classifyCodexFailure(info, text), { error: "rateLimitExceeded", recovery: "transient", rateLimit: true });
    assert.equal(desktop(text).failureKind, "rate_limit");
    for (const type of ["unknown", "rate_limit"])
      assert.deepEqual(classifyFailure(type, text), { error: "rate_limit", recovery: "transient" });
    assert.doesNotMatch(JSON.stringify([classifyCodexFailure("other", text), desktop(text), classifyFailure("unknown", text)]), /idle timeout|waiting for SSE/i);
  }
});

test("SSE timeout recovery keeps explicit refusals and unrelated or non-failed turns out", () => {
  for (const text of [undefined, "idle timeout waiting for SSE", "stream disconnected before completion: idle timeout",
    "stream disconnected before completion: idle timeout waiting for SSEvent", "request timed out",
    ...[400, 401, 402, 403, 404, 409, 422].map(status => `HTTP ${status}: ${message}`),
    ...["insufficient_quota", "authentication failed", "permission denied", "policy violation", "余额不足"].map(reason => `${message}; ${reason}`)]) {
    assert.equal(sseIdleTimeout(text), false);
    assert.notEqual(classifyCodexFailure("other", text).recovery, "transient");
    assert.notEqual(desktop(text).failureKind, "rate_limit");
    assert.notEqual(classifyFailure("unknown", text)?.recovery, "transient");
  }
  for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "cyberPolicy", "contextWindowExceeded", "badRequest",
    { responseStreamDisconnected: { httpStatusCode: 401 } }])
    assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
  for (const type of ["authentication_failed", "account_on_hold", "billing_error", "invalid_request", "model_not_found"])
    assert.notEqual(classifyFailure(type, message).recovery, "transient");
  for (const status of ["inProgress", "completed", "interrupted"])
    assert.equal(desktop(message, status).failureKind, null);
});
