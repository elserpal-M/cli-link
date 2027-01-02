import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import path from "node:path";
import { recordGuardIncident, readGuardIncidents, INCIDENT_LIMIT } from "../src/guard-incidents.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { customRetryRule, policyRejection, policyReason } from "../src/recovery-errors.mjs";
import { createDashboard } from "../src/dashboard.mjs";

test("policy refusals remain blocked across clients and literal custom retry rules", () => {
  const messages = ["cyber policy", "cyber_policy", "misalignment policy violation", "content_filter", "safety policy", "policy_violation",
    "Invalid prompt: your prompt was flagged as potentially violating our usage policy."];
  for (const value of messages) {
    const message = `HTTP 429: ${value} PRIVATE request body`;
    assert.ok(policyRejection(null, message));
    assert.equal(customRetryRule(message, [value]), null);
    assert.equal(classifyCodexFailure("rateLimitExceeded", message, [value]).recovery, "blocked");
    assert.equal(classifyFailure("unknown", message, [value]).recovery, "blocked");
    const desktop = latestTurnEvidence({ turns: [{ id: "turn", status: "failed", error: { message } }] }, [value]);
    assert.equal(desktop.failureKind, "policy_rejection");
    assert.doesNotMatch(JSON.stringify(desktop), /PRIVATE|request body/);
    assert.equal(latestTurnEvidence({ turns: [{ id: "turn", status: "completed", items: [{ type: "agentMessage", text: message }] }] }).failureKind, null);
  }
  assert.equal(policyRejection(null, "discuss cyber security tooling"), null);
  assert.equal(policyRejection(null, "Invalid prompt: missing an input field"), null);
  assert.equal(policyRejection(null, "Please review our usage policy"), null);
  assert.equal(policyRejection(null, "The message was flagged by a local rule"), null);
});

test("durable per-window records deduplicate, retain their route after a later task and expose no private error", async () => {
  const root = await temporaryDirectory("guard-incidents-");
  const event = { client: "codex-cli", windowId: "window-a", title: "Test window", sessionId: "session-a", turnId: "turn-a",
    sourceId: "session-a:turn-a:cyber_policy", at: "2026-11-29T12:00:00Z", code: "cyber_policy", reason: "PRIVATE", rawError: "PRIVATE" };
  assert.deepEqual((await Promise.all([recordGuardIncident(root, event), recordGuardIncident(root, event)])).sort(), [false, true]);
  await recordGuardIncident(root, { ...event, channel: { id: "channel-a", name: "Channel A", token: "PRIVATE" }, channelSource: "at_failure" });
  await recordGuardIncident(root, { ...event, sourceId: "turn-b", code: "safety_policy", channel: { id: "channel-b", name: "Channel B" } });
  await recordGuardIncident(root, { ...event, channel: { id: "channel-c", name: "Channel C" } });
  const result = await readGuardIncidents(root, { client: "codex-cli", windowId: "window-a" });
  assert.equal(result.records.length, 2); assert.equal(result.records[0].channel.name, "Channel A");
  assert.equal(result.records[0].reason, null); assert.equal(result.records[0].channelSource, "at_failure");
  assert.doesNotMatch(await readFile(path.join(root, ".runtime/guard-incidents/codex-cli/window-a.json"), "utf8"), /PRIVATE|rawError|token/);
  await assert.rejects(readGuardIncidents(root, { client: "codex-cli", windowId: "../outside" }), { code: "invalid_incident_identity" });
});

test("explicit structured refusal reasons stop retry rules without mining text or unknown enums", () => {
  for (const [value, reason, code] of [
    [{ promptFeedback: { blockReason: "BLOCKLIST", blockReasonMessage: "PRIVATE" } }, "BLOCKLIST", "content_filter"],
    [{ candidates: [{ finishReason: "SPII", content: { parts: [{ text: "PRIVATE" }] } }] }, "SPII", "content_filter"],
    [{ candidates: [{ finishReason: "IMAGE_SAFETY" }] }, "IMAGE_SAFETY", "safety_policy"],
    [{ response: { incomplete_details: { reason: "content_filter" } } }, "content_filter", "content_filter"],
    [{ type: "message", stop_reason: "refusal", content: [{ text: "PRIVATE" }] }, "refusal", "policy_violation"],
  ]) {
    const message = `HTTP 429: ${JSON.stringify(value)}`;
    assert.equal(policyReason(null, message), reason); assert.equal(policyRejection(null, message), code);
    assert.equal(customRetryRule(message, [reason]), null);
    assert.equal(classifyCodexFailure("rateLimitExceeded", message).policyReason, reason);
    assert.equal(classifyFailure("unknown", message).recovery, "blocked");
    const observed = latestTurnEvidence({ turns: [{ id: "failed", status: "failed", error: { message } }] });
    assert.equal(observed.policyReason, reason); assert.doesNotMatch(JSON.stringify(observed), /PRIVATE/);
    assert.equal(latestTurnEvidence({ turns: [{ id: "ok", status: "completed", error: { message } }] }).failureKind, null);
  }
  for (const value of ["cyber policy PRIVATE", 'PRIVATE {"reason":"SAFETY"}',
    '{"promptFeedback":{"blockReason":"OTHER"}}', '{"promptFeedback":{"blockReason":"PRIVATE"}}',
    '{"contents":[{"text":"SAFETY"}]}', '{"stop_reason":"STOP"}', '{"promptFeedback":{"blockReason":"SAFETY"}',
    "x".repeat(65536) + '{"stop_reason":"refusal"}']) assert.equal(policyReason(null, value), null);
});

test("only allowlisted reasons enrich the same incident and cannot replace its original cause", async () => {
  const root = await temporaryDirectory("guard-incidents-");
  const event = { client: "antigravity-cli", windowId: "reason-window", sourceId: "one", code: "content_filter" };
  await recordGuardIncident(root, event);
  assert.equal(await recordGuardIncident(root, { ...event, reason: "BLOCKLIST", rawError: "PRIVATE" }), false);
  await recordGuardIncident(root, { ...event, reason: "PRIVATE" });
  await recordGuardIncident(root, { ...event, reason: "SPII" });
  const records = await readGuardIncidents(root);
  assert.equal(records.records.length, 1); assert.equal(records.records[0].reason, "BLOCKLIST");
  assert.doesNotMatch(await readFile(path.join(root, ".runtime/guard-incidents/antigravity-cli/reason-window.json"), "utf8"), /PRIVATE|rawError/);
});

test("five clients share the bounded history, filtering and local read-only endpoint", async t => {
  const root = await temporaryDirectory("guard-incidents-");
  const kinds = ["codex-cli", "claude", "antigravity-cli", "codex-desktop", "antigravity-app"];
  for (const client of kinds) await recordGuardIncident(root, { client, windowId: "example", title: client,
    sourceId: "first", code: "policy_violation" });
  assert.equal((await readGuardIncidents(root)).records.length, 5);
  for (let i = 0; i < INCIDENT_LIMIT + 1; i++) await recordGuardIncident(root, { client: "codex-cli", windowId: "bounded",
    sourceId: String(i), code: "cyber_policy" }, { now: () => Date.parse("2026-11-29T00:00:00Z") + i });
  const bounded = await readGuardIncidents(root, { client: "codex-cli", windowId: "bounded" });
  assert.equal(bounded.records.length, INCIDENT_LIMIT); assert.equal(bounded.dropped, 1);
  const app = createDashboard({ root, project: "test", readOnly: true });
  const server = app.server ?? app;
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(origin + "/api/guard-incidents?client=claude&windowId=example");
  assert.equal(response.status, 200); assert.equal((await response.json()).records.length, 1);
  assert.equal((await fetch(origin + "/api/guard-incidents?client=unknown")).status, 400);
  assert.equal((await fetch(origin + "/api/guard-incidents", { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
});

test("an unavailable incident directory does not throw into a guard's stop path", async () => {
  const root = await temporaryDirectory("guard-incidents-");
  await writeFile(path.join(root, ".runtime"), "synthetic file blocking the directory");
  assert.equal(await recordGuardIncident(root, { client: "claude", windowId: "failure",
    sourceId: "one", code: "cyber_policy" }), null);
});
