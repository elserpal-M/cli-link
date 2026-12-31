import test from "node:test";
import assert from "node:assert/strict";
import { imageCountLimit, customRetryRule } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { recoveryMessages, recoveryTranslations } from "../web/recovery-guard.js";

const message = "Exceeded maximum number of images (50) allowed in the request.";
const desktop = (text, status = "failed") => latestTurnEvidence({ turns: [{ id: "image-turn", status, error: { message: text } }] }, ["images", "disconnected"]);

test("image-count rejection stays nonretryable through transport wrappers and custom rules", () => {
  for (const text of [message, "stream disconnected before completion: " + message,
    "unexpected status 429: " + message, "unexpected status 502: " + message,
    JSON.stringify({ error: { code: "too_many_images", message: "PRIVATE_PROVIDER_DETAILS" } })]) {
    assert.equal(imageCountLimit(text), true);
    assert.equal(customRetryRule(text, ["images", "disconnected", "PRIVATE"]), null);
    for (const info of ["other", "badRequest", "rateLimitExceeded", { responseStreamDisconnected: { httpStatusCode: 502 } }])
      assert.deepEqual(classifyCodexFailure(info, text, ["images"]), { error: "imageLimitExceeded", recovery: "rejected" });
    for (const type of ["unknown", "rate_limit", "server_error"])
      assert.deepEqual(classifyFailure(type, text, ["images"]), { error: "invalid_request", recovery: "rejected" });
    assert.equal(desktop(text).failureKind, "image_limit");
    assert.doesNotMatch(JSON.stringify([classifyCodexFailure("other", text), desktop(text), classifyFailure("unknown", text)]), /PRIVATE|maximum|disconnected/);
  }
});

test("image diagnostics neither replace hard refusals nor classify successful conversation text", () => {
  for (const status of [401, 402, 403]) {
    const text = `HTTP ${status}: ${message}`;
    assert.equal(classifyCodexFailure("other", text).recovery, "blocked");
    assert.equal(classifyFailure("unknown", text).recovery, "blocked");
    assert.notEqual(desktop(text).failureKind, "image_limit");
  }
  for (const reason of ["insufficient_quota", "invalid_api_key", "policy_violation"]) {
    assert.equal(classifyCodexFailure("other", `${message} ${reason}`).recovery, "blocked");
    assert.equal(classifyFailure("unknown", `${message} ${reason}`).recovery, "blocked");
    assert.notEqual(desktop(`${message} ${reason}`).failureKind, "image_limit");
  }
  for (const text of ["images are large", "maximum number of images is 50", "too_many_images_documentation", "read 51 images"])
    assert.equal(imageCountLimit(text), false);
  for (const status of ["completed", "inProgress", "interrupted"]) assert.equal(desktop(message, status).failureKind, null);
  assert.equal(classifyCodexFailure("other", "HTTP 429 Too Many Requests").recovery, "transient");
  assert.equal(classifyFailure("rate_limit", "HTTP 429 Too Many Requests").recovery, "transient");
});

test("image-limit status has one concise translated action for Desktop and CLI", () => {
  assert.equal(recoveryMessages.codex_image_limit, recoveryMessages.desktop_image_limit);
  assert.match(recoveryTranslations[recoveryMessages.codex_image_limit], /新会话/);
});
