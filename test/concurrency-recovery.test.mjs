import assert from "node:assert/strict";
import test from "node:test";
import { accountConcurrencyLimit } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";

const message = "stream disconnected before completion: Concurrency limit exceeded for account, please retry later";
const desktop = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "turn-1", status, error: { message: text } }] });

test("account concurrency capacity is a built-in recoverable failure across clients without custom rules", () => {
  for (const text of [message, message.toUpperCase(), message.replace("account, ", "account,\n"), message.replace("account", "user"),
    JSON.stringify({ error: { message } }), `HTTP 429: ${message}`, `HTTP 503: ${message}`]) {
    assert.equal(accountConcurrencyLimit(text), true);
    assert.deepEqual(classifyCodexFailure("other", text), { error: "rateLimitExceeded", recovery: "transient", rateLimit: true });
    assert.equal(desktop(text).failureKind, "rate_limit");
    for (const type of ["unknown", "rate_limit"])
      assert.deepEqual(classifyFailure(type, text), { error: "overloaded", recovery: "transient" });
    assert.doesNotMatch(JSON.stringify([classifyCodexFailure("other", text), desktop(text), classifyFailure("unknown", text)]), /account|retry later|disconnected/i);
  }
});

test("capacity recovery does not widen quota, permission, rejected requests or unrelated limits", () => {
  for (const text of [undefined, "Concurrency limit exceeded for account", "Concurrency limit exceeded for user", "account limit exceeded, please retry later",
    "usage limit exceeded for account, please retry later", "provider is busy", JSON.stringify(JSON.stringify({ error: { message: message.replace("Concurrency", "Con\\u0063urrency") } })),
    ...[400, 401, 402, 403, 404, 409, 422].map(status => `HTTP ${status}: ${message}`),
    ...["quota exceeded", "insufficient_quota", "authentication failed", "permission denied", "policy violation", "余额不足"].map(reason => `${message}; ${reason}`)]) {
    assert.equal(accountConcurrencyLimit(text), false);
    assert.notEqual(classifyCodexFailure("other", text).recovery, "transient");
    assert.notEqual(desktop(text).failureKind, "rate_limit");
    assert.notEqual(classifyFailure("unknown", text)?.recovery, "transient");
  }
  for (const type of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "cyberPolicy", "contextWindowExceeded", "badRequest"])
    assert.notEqual(classifyCodexFailure(type, message).recovery, "transient");
  for (const type of ["authentication_failed", "account_on_hold", "billing_error", "invalid_request", "model_not_found"])
    assert.notEqual(classifyFailure(type, message).recovery, "transient");
  for (const status of ["inProgress", "completed", "interrupted"])
    assert.equal(desktop(message, status).failureKind, null);
});
