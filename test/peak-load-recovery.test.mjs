import assert from "node:assert/strict";
import test from "node:test";
import { peakLoadCapacityLimit } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";

const explanation = "The system is currently experiencing high demand and cannot process your request. Your request exceeds the maximum usage size allowed during peak load.";
const message = `stream disconnected before completion: ${explanation} For improved capacity reliability, consider switching to Provisioned Throughput.`;
const desktop = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "capacity-turn", status, error: { message: text } }] });

test("the documented peak-load stream error retries without a per-window rule", () => {
  for (const text of [message, message.toUpperCase(), explanation, message.replace(". Your", ".\nYour"),
    JSON.stringify({ type: "error", code: "no_capacity", message, param: null }),
    JSON.stringify({ error: { type: "too_many_requests", message } }).replace("The system", "\\u0054he system"),
    `HTTP 429: ${message}`, `HTTP 503: ${message}`]) {
    assert.equal(peakLoadCapacityLimit(text), true);
    for (const info of ["other", null, "responseStreamDisconnected", { responseStreamDisconnected: { httpStatusCode: null } }])
      assert.deepEqual(classifyCodexFailure(info, text), { error: "rateLimitExceeded", recovery: "transient", rateLimit: true });
    for (const type of ["unknown", "rate_limit"])
      assert.deepEqual(classifyFailure(type, text), { error: "rate_limit", recovery: "transient" });
    assert.ok(["high_demand", "rate_limit"].includes(desktop(text).failureKind), "Desktop keeps its existing high-demand behavior");
    assert.doesNotMatch(JSON.stringify([classifyCodexFailure("other", text), classifyFailure("unknown", text), desktop(text)]), /peak load|Provisioned Throughput|no_capacity/i);
  }
});

test("generic high demand and request-size errors do not become new CLI retry rules", () => {
  for (const text of [undefined, "The system is currently experiencing high demand and cannot process your request.",
    "Your request exceeds the maximum usage size allowed during peak load.", "Request size limit exceeded", "high demand",
    message.replace("during peak load", "under your current plan"),
    JSON.stringify(JSON.stringify({ error: { message: message.replace("The system", "The\\u0020system") } }))]) {
    assert.equal(peakLoadCapacityLimit(text), false);
    assert.notEqual(classifyCodexFailure("other", text).recovery, "transient");
    assert.notEqual(classifyFailure("unknown", text)?.recovery, "transient");
  }
});

test("peak-load recovery preserves explicit refusals and native error classes", () => {
  for (const text of [...[400, 401, 402, 403, 404, 409, 413, 422].map(status => `HTTP ${status}: ${message}`),
    ...["insufficient_quota", "usage limit exceeded", "session limit exceeded", "payment required", "authentication failed",
      "permission denied", "policy violation", "余额不足"].map(reason => `${message}; ${reason}`),
    JSON.stringify({ error: { message: `${message}; quota\texceeded` } }),
    JSON.stringify({ error: { message: `HTTP 403: ${message}` } }).replace("403", "\\u003403")]) {
    assert.equal(peakLoadCapacityLimit(text), false);
    assert.notEqual(classifyCodexFailure("other", text).recovery, "transient");
    assert.notEqual(classifyFailure("unknown", text)?.recovery, "transient");
    assert.ok(!["high_demand", "rate_limit"].includes(desktop(text).failureKind));
  }
  for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "cyberPolicy", "contextWindowExceeded", "badRequest",
    { responseStreamDisconnected: { httpStatusCode: 401 } }, { httpConnectionFailed: { httpStatusCode: 413 } }])
    assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
  for (const type of ["authentication_failed", "account_on_hold", "billing_error", "invalid_request", "model_not_found"])
    assert.notEqual(classifyFailure(type, message).recovery, "transient");
  for (const status of ["inProgress", "completed", "interrupted"])
    assert.equal(desktop(message, status).failureKind, null);
});
