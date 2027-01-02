import assert from "node:assert/strict";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateSessionHandoffThreshold, inspectCodexSessionMetrics,
  normalizeHandoffThresholds } from "../src/codex-session-metrics.mjs";

const sessionId = "b08a7ecf-743e-47e1-9152-da6de43ab661";
const header = { type: "session_meta", payload: { id: sessionId } };
const event = (type, turn_id, fields = {}) => ({ type: "event_msg", payload: { type, turn_id, ...fields } });
const context = turn_id => ({ type: "turn_context", payload: { turn_id } });
const echo = { type: "response_item", payload: { type: "message", role: "user", content: [{ text: "注入内容" }] } };
const usage = (input_tokens, cached_input_tokens, model_context_window) => event("token_count", undefined, {
  info: { last_token_usage: { input_tokens, cached_input_tokens }, model_context_window },
});
const foreignThreadId = "09a0248c-1402-4d4f-bbd6-058d4c26878a";
const fromForeignThread = entry => ({ ...entry, payload: { ...entry.payload, thread_id: foreignThreadId } });
const limits = { maxTurns: 5, maxInputTokens: 20_000 };
const verified = { source: "codex_rollout", turnsConfidence: "verified", reason: null };
const complete = id => [context(id), event("task_complete", id)];

async function rollout(t, entries, separator = "\n") {
  const folder = await mkdtemp(path.join(os.tmpdir(), "cli-link-w1-test-"));
  const file = path.join(folder, "rollout.jsonl");
  t.after(async () => {
    await unlink(file);
    await rmdir(folder);
  });
  const body = entries.map(entry => typeof entry === "string" ? entry : JSON.stringify(entry)).join(separator);
  await writeFile(file, body);
  return { state: "saved", id: sessionId, files: [{ file }], bytes: Buffer.byteLength(body) };
}

test("settings default to off and validate inclusive limits and keys", () => {
  const disabled = { maxTurns: null, maxInputTokens: null };
  assert.deepEqual(normalizeHandoffThresholds(), disabled);
  assert.deepEqual(normalizeHandoffThresholds(null), disabled);
  assert.deepEqual(normalizeHandoffThresholds(limits), limits);
  assert.deepEqual(normalizeHandoffThresholds({ maxTurns: 1000, maxInputTokens: 2_000_000 }),
    { maxTurns: 1000, maxInputTokens: 2_000_000 });
  for (const input of [[], true, { extra: 1 }, { maxTurns: 4 }, { maxTurns: 1001 }, { maxTurns: "5" },
    { maxInputTokens: 19_999 }, { maxInputTokens: 2_000_001 }, { maxInputTokens: 20_000.5 }])
    assert.throws(() => normalizeHandoffThresholds(input), { code: "invalid_handoff_thresholds" });
});

test("only independently reached thresholds are reported, including exact limits", () => {
  for (const [turns, lastInputTokens, reason] of [[4, 19_999, null], [5, null, "turn_threshold"],
    [4, 20_000, "token_threshold"], [5, 20_000, "turn_and_token_threshold"]]) {
    assert.deepEqual(evaluateSessionHandoffThreshold({ ...verified, available: true, turns, lastInputTokens }, limits),
      { ...limits, turns, lastInputTokens, shouldHandoff: Boolean(reason), reason });
  }
  assert.equal(evaluateSessionHandoffThreshold({ ...verified, available: false, turns: 9, lastInputTokens: 90_000 }, limits).reason, null);
  assert.equal(evaluateSessionHandoffThreshold({ ...verified, available: true, turns: 9, lastInputTokens: 90_000 }).reason, null);
  assert.equal(evaluateSessionHandoffThreshold({ available: true, turns: 999, lastInputTokens: 90_000 }, limits).reason, null);
});

test("counts settled native turn IDs once across echoes, steering and repeated completions", async t => {
  const session = await rollout(t, [header, event("task_started", "one"), context("one"), echo,
    event("user_message"), event("user_message"), usage(40_000, 7_000, 128_000), event("task_complete", "one"),
    event("turn_started", "two"), context("two"), event("task_complete", "one"), echo,
    usage(22_000, 0, 120_000), event("task_complete", "two"), event("task_complete", "two"), context("one")], "\r\n");
  assert.deepEqual(await inspectCodexSessionMetrics(session), { ...verified, sessionId, available: true,
    turns: 2, lastCompletedTurnId: "two", lastInputTokens: 22_000, cachedInputTokens: 0, contextWindowTokens: 120_000 });
});

test("an explicit review dates only the final locally paired end event, independently of the turn counter", async t => {
  const timestamp = "2026-12-22T13:42:08.200Z";
  const end = { ...event("task_complete", "one"), timestamp };
  const read = async entries => inspectCodexSessionMetrics(await rollout(t, [header, ...entries]), { reviewTurnId: "one" });
  const matching = [context("one"), end];
  assert.equal((await read(matching)).reviewedAt, Date.parse(timestamp));
  assert.equal((await inspectCodexSessionMetrics(await rollout(t, [header, ...matching]))).reviewedAt, undefined);
  const failed = await read([context("one"), { ...end, payload: { ...end.payload, status: "failed" } }]);
  assert.equal(failed.reviewedAt, Date.parse(timestamp));
  assert.equal(failed.turns, 0);
  assert.equal(failed.lastCompletedTurnId, null);
  for (const entries of [
    [end], [context("one"), fromForeignThread(end)], [context("one"), { ...end, timestamp: "unknown" }],
    [context("one"), { ...end, turn_id: "another" }], [context("one"), { ...end, status: "interrupted" }],
    [context("one"), { ...event("turn_aborted", "one"), timestamp }],
    [...matching, context("two")], [...matching, event("thread_rolled_back")], [...matching, ...complete("two")],
  ]) assert.equal((await read(entries)).reviewedAt, undefined);
});

test("explicit foreign completions and usage cannot reach either handoff threshold early", async t => {
  const entries = [header, ...complete("one"), ...complete("two"), ...complete("three"),
    fromForeignThread(event("task_complete", "foreign")), context("four"), usage(19_999, 5, 100_000),
    fromForeignThread(usage(80_000, 50_000, 120_000)), event("task_complete", "four", { thread_id: sessionId })];
  const metrics = await inspectCodexSessionMetrics(await rollout(t, entries));
  assert.deepEqual(metrics, { ...verified, sessionId, available: true, turns: 4, lastCompletedTurnId: "four",
    lastInputTokens: 19_999, cachedInputTokens: 5, contextWindowTokens: 100_000 });
  assert.equal(evaluateSessionHandoffThreshold(metrics, limits).shouldHandoff, false);

  const reached = await inspectCodexSessionMetrics(await rollout(t, [...entries,
    context("five"), usage(20_000), event("task_complete", "five")]));
  assert.equal(evaluateSessionHandoffThreshold(reached, limits).reason, "turn_and_token_threshold");
});

test("foreign turns cannot interrupt or replace the current local turn", async t => {
  const session = await rollout(t, [header, context("local"), usage(19_000),
    fromForeignThread(event("task_started", "foreign")), fromForeignThread(context("foreign")),
    fromForeignThread(event("turn_aborted", "local")), event("task_complete", "local")]);
  const { available, turns, lastCompletedTurnId, lastInputTokens } = await inspectCodexSessionMetrics(session);
  assert.deepEqual({ available, turns, lastCompletedTurnId, lastInputTokens },
    { available: true, turns: 1, lastCompletedTurnId: "local", lastInputTokens: 19_000 });
});

test("accepts older identified completion records without a start or native token evidence", async t => {
  const session = await rollout(t, [header, echo, usage(90_000), event("task_complete", "legacy-a"),
    { ...event("task_complete"), turn_id: "legacy-b" }, event("task_complete", "legacy-a")]);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.available, true);
  assert.equal(metrics.turns, 2);
  assert.equal(metrics.turnsConfidence, "estimated");
  assert.equal(metrics.lastInputTokens, null);
});

test("99 distinct turns stay below 100 across duplicate receipts, failed turns, foreign owners and response echoes", async t => {
  const entries = [header, ...Array.from({ length: 99 }, (_, i) => complete("turn-" + i)).flat(),
    event("task_complete", " turn-5 "), event("task_complete", "turn-97"), echo,
    { ...event("task_complete", "foreign", { thread_id: sessionId }), thread_id: foreignThreadId },
    ...complete("foreign-2").map(fromForeignThread), context("unsuccessful"),
    event("task_complete", "unsuccessful", { status: "failed", error: "ignore" })];
  const failed = await inspectCodexSessionMetrics(await rollout(t, entries));
  assert.equal(failed.turns, 99);
  assert.equal(failed.reason, "turn_interrupted");
  const before = await inspectCodexSessionMetrics(await rollout(t, entries.slice(0, -2)));
  assert.equal(before.turns, 99);
  assert.equal(before.turnsConfidence, "verified");
  assert.equal(evaluateSessionHandoffThreshold(before, { maxTurns: 100 }).shouldHandoff, false);
  const after = await inspectCodexSessionMetrics(await rollout(t, [...entries, ...complete("last")]));
  assert.equal(after.turns, 100);
  assert.equal(evaluateSessionHandoffThreshold(after, { maxTurns: 100 }).reason, "turn_threshold");
});

test("legacy estimates, unmatched receipts and unseen branches cannot cross a turn limit", async t => {
  const hundred = Array.from({ length: 100 }, (_, i) => complete("turn-" + i)).flat();
  const branch = fields => ({ type: "session_meta", payload: { id: sessionId, ...fields } });
  for (const [confidence, entries] of [
    ["estimated", [header, ...hundred.filter(x => x.type === "event_msg")]],
    ["estimated", [header, event("task_complete", "orphan"), ...hundred]],
    ["incomplete", [branch({ history_base: { thread_id: foreignThreadId, end_byte_offset: 2048, end_ordinal_exclusive: 3 } }), ...hundred]],
    ["incomplete", [branch({ history_base: {} }), header, ...hundred]],
    ["incomplete", [branch({ forked_from_id: foreignThreadId }), ...hundred]],
    ["incomplete", [header, context("lost"), ...hundred]],
    ["incomplete", [header, ...hundred, event("thread_rolled_back"), ...complete("new")]],
    ["incomplete", [header, ...hundred, { ...event("task_complete", "x"), turn_id: "other" }]],
  ]) {
    const metrics = await inspectCodexSessionMetrics(await rollout(t, entries));
    assert.equal(metrics.turnsConfidence, confidence);
    assert.equal(evaluateSessionHandoffThreshold(metrics, { maxTurns: 100 }).shouldHandoff, false);
  }
});

test("a rollback invalidates previous input, while a new local request can prove token use independently", async t => {
  const entries = [header, context("old"), usage(30000), event("task_complete", "old"), event("thread_rolled_back")];
  const rolled = await inspectCodexSessionMetrics(await rollout(t, entries));
  assert.equal(rolled.lastCompletedTurnId, null);
  assert.equal(rolled.lastInputTokens, null);
  assert.equal(evaluateSessionHandoffThreshold(rolled, limits).shouldHandoff, false);
  const next = await inspectCodexSessionMetrics(await rollout(t,
    [...entries, context("new"), usage(21000), event("task_complete", "new")]));
  assert.equal(next.turnsConfidence, "incomplete");
  assert.equal(evaluateSessionHandoffThreshold(next, limits).reason, "token_threshold");
  const unknown = await inspectCodexSessionMetrics(await rollout(t,
    [header, event("user_message"), usage(21000), event("task_complete", "orphan")]));
  assert.equal(unknown.lastInputTokens, null);
  for (const last of [
    { ...event("task_complete", "old", { status: "completed" }), status: "failed" },
    { ...event("task_complete", "old"), turn_id: "different" },
  ]) {
    const invalid = await inspectCodexSessionMetrics(await rollout(t, [header, context("old"), usage(21000), last]));
    assert.equal(invalid.lastInputTokens, null);
    assert.equal(invalid.turns, 0);
    assert.equal(evaluateSessionHandoffThreshold(invalid, limits).shouldHandoff, false);
  }
});

test("uses last single-request usage without carrying over cached counts or relying on cumulative totals", async t => {
  const session = await rollout(t, [header, context("legacy"), usage(70_000, 55_000, 100_000),
    usage(25_000), event("token_count", undefined, { info: { total_token_usage: { input_tokens: 300_000 }, model_context_window: 115_000 } }),
    event("task_complete", "legacy")]);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.lastInputTokens, 25_000);
  assert.equal(metrics.cachedInputTokens, null);
  assert.equal(metrics.contextWindowTokens, 115_000);
});

test("no token evidence in the latest completed turn leaves its token threshold unavailable", async t => {
  const session = await rollout(t, [header, context("one"), usage(90_000, 0),
    event("task_complete", "one"), context("two"), event("task_complete", "two")]);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.turns, 2);
  assert.equal(metrics.lastInputTokens, null);
  assert.equal(evaluateSessionHandoffThreshold(metrics, limits).reason, null);
});

test("an active turn cannot be settled by late or duplicate completion for an older ID", async t => {
  const session = await rollout(t, [header, event("task_complete", "one"), context("active"),
    usage(90_000), event("task_complete", "one"), event("task_complete", "older"), echo]);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.turns, 2);
  assert.equal(metrics.reason, "turn_in_progress");
  assert.equal(metrics.lastCompletedTurnId, null);
  assert.equal(metrics.lastInputTokens, null);
  assert.equal(evaluateSessionHandoffThreshold(metrics, limits).shouldHandoff, false);
});

test("an interrupted turn is excluded and a later completed turn restores eligibility", async t => {
  const interrupted = [header, event("task_complete", "one"), context("aborted"),
    usage(90_000), event("turn_aborted", "aborted")];
  const blocked = await inspectCodexSessionMetrics(await rollout(t, interrupted));
  assert.equal(blocked.turns, 1);
  assert.equal(blocked.reason, "turn_interrupted");
  assert.equal(blocked.lastCompletedTurnId, null);
  assert.equal(blocked.lastInputTokens, null);
  const recovered = await inspectCodexSessionMetrics(await rollout(t, [...interrupted,
    context("three"), usage(20_000), event("turn_aborted", "aborted"), event("task_complete", "three")]));
  assert.equal(recovered.turns, 2);
  assert.equal(recovered.lastCompletedTurnId, "three");
  assert.equal(evaluateSessionHandoffThreshold(recovered, limits).reason, "token_threshold");
});

test("header-only, injected messages, usage-only, and unidentified completions cannot trigger", async t => {
  for (const evidence of [[], [echo, echo, usage(90_000)], [context(), event("user_message"), event("task_complete")]]) {
    const session = await rollout(t, [header, ...evidence]);
    const metrics = await inspectCodexSessionMetrics(session);
    assert.equal(metrics.turns, 0);
    assert.equal(metrics.reason, "turn_unconfirmed");
    assert.equal(evaluateSessionHandoffThreshold(metrics, limits).shouldHandoff, false);
  }
});

test("requires one rollout in the saved session, with matching native session metadata", async t => {
  const session = await rollout(t, [header, event("task_complete", "one")]);
  const headerless = await rollout(t, [event("task_complete", "one")]);
  const conflicting = await rollout(t, [header, { ...header, payload: { id: "other" } }, event("task_complete", "one")]);
  for (const input of [null, headerless, conflicting, { ...session, id: "09a0248c-1402-4d4f-bbd6-058d4c26878a" },
    { ...session, state: "archived" }, { ...session, files: [] }, { ...session, files: [...session.files, ...session.files] }])
    assert.equal((await inspectCodexSessionMetrics(input)).reason, "session_unavailable");
  assert.equal((await inspectCodexSessionMetrics({ ...session, state: "shared" })).available, true);
});

test("a malformed tail is unavailable and a byte cap does not evaluate a prefix", async t => {
  const good = await rollout(t, [header, event("task_complete", "one")]);
  assert.equal((await inspectCodexSessionMetrics(good, { maxBytes: good.bytes })).available, true);
  assert.equal((await inspectCodexSessionMetrics(good, { maxBytes: good.bytes - 1 })).reason, "rollout_too_large");
  const partial = await rollout(t, [header, event("task_complete", "one"), '{"type":"event_msg","payload":']);
  const metrics = await inspectCodexSessionMetrics(partial);
  assert.equal(metrics.reason, "rollout_unavailable");
  assert.equal(metrics.available, false);
});

test("streams a multi-chunk rollout without counting arbitrary role or text fields", async t => {
  const messages = Array.from({ length: 100 }, () => ({ ...echo, payload: { ...echo.payload, content: [{ text: "迹".repeat(800) }] } }));
  const session = await rollout(t, [header, context("one"), ...messages, usage(39_000), event("task_complete", "one")]);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.turns, 1);
  assert.equal(metrics.lastInputTokens, 39_000);
});
