import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { classifyCodexFailure, readCodexRecoveryTurn, watchCodexRecovery } from "../src/codex-recovery.mjs";
import { configureTerminalRecovery, deliverCodexRecovery, deliverCodexInbox, readTerminalDelivery, listTerminals } from "../src/terminals.mjs";
import { listRecoverySessions } from "../src/recovery-guard.mjs";
import { observeTerminalEvent } from "../src/terminal-activity.mjs";
import { readMessages, sendMessage } from "../src/workflow.mjs";
import { normalizeRetryableErrors } from "../src/recovery-errors.mjs";
import { readSessionHandoff } from "../src/codex-session-recovery.mjs";
import { recordGuardIncident, readGuardIncidents } from "../src/guard-incidents.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { startChannelDiagnostics, readChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { readReplayCompatibilityRoute, serviceIdFor, settingsPath } from "../src/desktop-diagnostics.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { normalizeRecoveryRules } from "../src/recovery-rules.mjs";

async function fallbackFixture(t) {
  const f = await fixture(t);
  const channels = ["a", "b", "c"].map(id => ({ id, name: id, agentType: "codex" }));
  f.deps.listChannels = async () => channels;
  f.deps.recoveryChannel = ({ terminal }) => channels.find(channel => channel.id === terminal.selectedChannelId);
  await f.patch({ selectedChannelId: "a", recordedChannel: channels[0], channelMode: "shared-fallback",
    runnerCapabilities: ["live_channel"], recoverySettings: { settingsSource: "default", enabledAt: f.record.launchRequestedAt } });
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, fallbackChannelKeys: channels.map(c => `codex:${c.id}`) }, f.deps);
  f.turn({ failure: classifyCodexFailure("other", "HTTP 429 too many requests", normalizeRecoveryRules()) });
  return f;
}

test("shared Codex fallback switches only after failure, preserves the original session and stops after every candidate", async t => {
  const f = await fallbackFixture(t), original = await f.read();
  assert.equal((await f.read()).selectedChannelId, "a");
  await f.pass(); assert.equal((await f.read()).selectedChannelId, "b");
  await f.pass(); assert.equal(f.sends.length, 1);
  await f.advance(3000); await f.failure(); await f.pass();
  assert.equal((await f.read()).selectedChannelId, "c"); assert.equal(f.sends.length, 2);
  await f.advance(3000); await f.failure();
  assert.equal((await f.pass()).code, "shared_fallback_exhausted"); assert.equal(f.sends.length, 2);
  const current = await f.read();
  for (const key of ["runId", "nativeSessionId", "runnerPid", "cliPid", "homeDirectory", "recoverySettings"])
    assert.deepEqual(current[key], original[key], key);
  f.turn({ status: "completed" }); await f.pass(); assert.equal((await f.read()).channelFallback, undefined);
  await f.advance(3000); await f.failure(); await f.pass(); assert.equal((await f.read()).selectedChannelId, "a");
});

test("shared Codex fallback retains slow source limits and disabled rules before selecting a provider", async t => {
  const f = await fallbackFixture(t);
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, rules: [{ id: "slow", enabled: true, channelKeys: ["codex:a"],
    intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] }, f.deps);
  assert.equal((await f.pass()).state, "waiting_for_retry"); assert.equal((await f.read()).selectedChannelId, "a");
  await f.advance(180000); await f.pass(); assert.equal((await f.read()).selectedChannelId, "b");
  await f.advance(1000); await f.failure(); assert.equal((await f.pass()).state, "waiting_for_retry");
  await configureRecoveryPolicy(f.root, { expectedRevision: 2, defaults: { errorRules: { builtin: [], custom: [] } } }, f.deps);
  await f.advance(180000); assert.equal((await f.pass()).code, "recovery_rule_disabled");
  assert.equal((await f.read()).selectedChannelId, "b"); assert.equal(f.sends.length, 1);
});

for (const state of ["unconfirmed", "not_sent"]) test(`shared Codex fallback keeps the selected provider after a ${state} delivery`, async t => {
  const f = await fallbackFixture(t); let calls = 0;
  f.deps.queueCodexMessage = async () => { calls++; return { state }; };
  await f.pass(); const first = await f.read();
  assert.equal(first.selectedChannelId, "b");
  await f.advance(2000); await f.pass();
  assert.equal((await f.read()).selectedChannelId, "b"); assert.equal(calls, state === "unconfirmed" ? 1 : 2);
  assert.deepEqual((await f.read()).channelFallback.failedChannelIds, ["a"]);
});

for (const scenario of ["quota", "cyber", "manual", "approval", "deadline", "disabled", "new-activity", "list-changed"])
  test(`shared Codex fallback preserves ${scenario} semantics`, async t => {
    const f = await fallbackFixture(t);
    if (scenario === "quota") f.turn({ failure: classifyCodexFailure("other", "HTTP 402: insufficient balance", normalizeRecoveryRules()) });
    if (scenario === "cyber") f.turn({ failure: classifyCodexFailure("cyberPolicy", "", normalizeRecoveryRules()) });
    if (scenario === "manual") f.turn({ status: "interrupted", completedAt: f.deps.now() - 1000 });
    if (scenario === "approval") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
    if (scenario === "new-activity") await f.activity({ updatedAt: new Date(f.deps.now()).toISOString() });
    if (scenario === "disabled") await f.patch({ recover: false });
    if (scenario === "deadline") await f.patch({ recoverySettings: { intervalSeconds: 1, maxMinutes: 1 },
      codexRecovery: { runId: f.record.runId, startedAt: new Date(f.deps.now() - 60000).toISOString() } });
    if (scenario === "list-changed") {
      let reads = 0; const read = f.deps.readCodexTurn;
      f.deps.readCodexTurn = async (...args) => { if (++reads === 2) await configureRecoveryPolicy(f.root, { expectedRevision: 1, fallbackChannelKeys: [] }, f.deps); return read(...args); };
    }
    await f.pass();
    assert.equal((await f.read()).selectedChannelId, scenario === "quota" ? "b" : "a");
    assert.equal(f.sends.length, scenario === "quota" ? 1 : 0);
  });

test("Codex rule edits cancel pending retries and preserve sent and uncertain receipts", async t => {
  const f = await fixture(t), all = normalizeRecoveryRules();
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, settingsSource: "default" } });
  f.turn({ failure: classifyCodexFailure("other", "HTTP 429 too many requests", all) });
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false, errorRules: all } });
  await f.pass(); assert.equal(f.sends.length, 1);
  const before = (await f.read()).codexRecovery;
  await f.advance(2000); await f.failure(); assert.equal((await f.pass()).state, "waiting_for_retry");
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false, errorRules: { builtin: [], custom: [] } } });
  assert.equal((await f.pass()).code, "recovery_rule_disabled");
  const after = (await f.read()).codexRecovery;
  assert.equal(after.nextAttemptAt, null); assert.deepEqual(after.lastAttempt, before.lastAttempt);
  assert.equal(after.startedAt, before.startedAt); assert.equal(f.sends.length, 1);
  await f.patch({ codexRecovery: { ...after, lastAttempt: { ...after.lastAttempt, state: "unconfirmed" } } });
  assert.equal((await f.pass()).code, "codex_delivery_unconfirmed"); assert.equal(f.sends.length, 1);
});

test("Codex rechecks default rules changed during native reads before queue reservation", async t => {
  const f = await fixture(t), all = normalizeRecoveryRules();
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, settingsSource: "default" } });
  let reads = 0; const oldRead = f.deps.readCodexTurn;
  f.deps.readCodexTurn = async (...args) => {
    const turn = await oldRead(...args); turn.failure = classifyCodexFailure("other", "HTTP 429 too many requests", all);
    if (++reads === 2) await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, errorRules: { builtin: [], custom: [] } } });
    return turn;
  };
  assert.equal((await f.pass()).code, "recovery_rule_disabled"); assert.equal(f.sends.length, 0);
  assert.equal((await f.read()).codexRecovery.lastAttempt, undefined);
});

const incomplete = "stream disconnected before completion: stream closed before response.completed";
const networkDecode = "stream disconnected before completion: Transport error: network error: error decoding response body";
const networkSend = "stream disconnected before completion: error sending request for url (PRIVATE_ENDPOINT)";
test("the exact upstream disconnect uses the shared connection rule without broadening other failures", () => {
  const message = "stream disconnected before completion: Upstream request failed";
  assert.deepEqual(classifyCodexFailure("other", message), { error: "upstreamRequestFailed", recovery: "transient" });
  assert.deepEqual(classifyCodexFailure("other", message, normalizeRecoveryRules()),
    { error: "upstreamRequestFailed", recovery: "transient", category: "connection" });
  for (const [info, text] of [["usageLimitExceeded", message], ["misalignmentPolicyViolation", message],
    ["other", message + " HTTP 403"], ["other", "Upstream request failed"], ["other", message + ": additional details"]])
    assert.notEqual(classifyCodexFailure(info, text).error, "upstreamRequestFailed");
  assert.notEqual(classifyCodexFailure("other", message + ": additional details").recovery, "transient");
  assert.equal(classifyCodexFailure("other", message, ["Upstream request failed"]).recovery, "transient");
});
const mismatch = "The requested item was created under a different Azure OpenAI resource. Use the same resource that created the item to access it.";
const encrypted = "The encrypted content for item rs_PRIVATE could not be\nverified. Reason: Encrypted content could not be decrypted or parsed.";
const invalidEncrypted = JSON.stringify({ error: { message: "bad response status code 400", code: "invalid_encrypted_content" } });
// Codex records this failed turn as codex_error_info "other" with the hub's JSON body as its message.
const hubAccountUnavailable = JSON.stringify({ error: { message: "the upstream account bound to this conversation is unavailable; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=rs_PRIVATE]", type: "invalid_request_error", param: "", code: null } });
const hubMultipleAccounts = JSON.stringify({ error: { message: "historical encrypted reasoning belongs to multiple upstream accounts; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=rs_PRIVATE]", type: "invalid_request_error", param: "", code: null } });
const upstreamRejected = "Upstream rejected the request as invalid";
const sessionBinding = "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id [trace_id=PRIVATE code=30013]";

test("invalidated model sessions use the bounded fresh-session path, while generic conflicts and refusals do not", () => {
  for (const message of [sessionBinding, `unexpected status 409 Conflict: ${sessionBinding}`, JSON.stringify({ error: { code: 30013, message: sessionBinding } })]) {
    for (const info of ["other", "badRequest", null, { httpConnectionFailed: { httpStatusCode: 409 } }])
      assert.deepEqual(classifyCodexFailure(info, message), { error: "sessionBindingInvalidated", recovery: "new_session" });
    for (const info of ["unauthorized", "usageLimitExceeded", "cyberPolicy"])
      assert.equal(classifyCodexFailure(info, message).recovery, "blocked");
  }
  for (const status of [401, 402, 403, 429])
    assert.notEqual(classifyCodexFailure("other", `HTTP ${status}: ${sessionBinding}`).recovery, "new_session");
  for (const refusal of ["insufficient_quota", "authentication failed", "permission denied"])
    assert.equal(classifyCodexFailure("other", `HTTP 409: ${sessionBinding} ${refusal}`).recovery, "blocked");
  assert.equal(classifyCodexFailure("other", "HTTP 409: conflict code=30013", ["conflict"]).recovery, "rejected");
});
const overloaded = "stream disconnected before completion: PRIVATE_UPSTREAM is overloaded, please retry later";
// JSON-wrapped metadata carries a line break or tab as the two characters "\n" or "\t".
const wrapped = text => JSON.stringify({ error: { message: `stream disconnected before completion: PRIVATE_UPSTREAM is overloaded; ${text}` } });
// Legal JSON that splits or hides the first word of text: a line break, a tab, or its first letter as \uXXXX.
const encodings = [["escaped", text => wrapped(text.replace(" ", "\n"))], ["tab", text => wrapped(text.replace(" ", "\t"))],
  ["unicode", text => wrapped(text).replace(text, `\\u${text.charCodeAt(0).toString(16).padStart(4, "0")}${text.slice(1)}`)]];

test("encrypted-content failures select fresh sessions ahead of request retries without exposing errors", () => {
  for (const message of [encrypted, invalidEncrypted, JSON.stringify({ error: { message: encrypted, code: null } }), hubAccountUnavailable, hubMultipleAccounts,
    "stream disconnected before completion: Encrypted function output content could not be decrypted or decoded."]) {
    for (const info of ["other", "badRequest", null]) {
      const failure = classifyCodexFailure(info, message, ["encrypted", "invalid"]);
      assert.deepEqual(failure, { error: "invalidEncryptedContent", recovery: "new_session" });
      assert.doesNotMatch(JSON.stringify(failure), /rs_PRIVATE|parsed/);
    }
    for (const status of [401, 402, 403]) assert.equal(classifyCodexFailure("other", `HTTP ${status}: ${message}`).recovery, "blocked");
    for (const info of ["unauthorized", "usageLimitExceeded", "cyberPolicy"])
      assert.equal(classifyCodexFailure(info, message).recovery, "blocked");
  }
  assert.equal(classifyCodexFailure("other", JSON.stringify({ error: { message: mismatch.replace(". Use", ".\nUse") } })).recovery, "new_session");
  assert.equal(classifyCodexFailure("other", "invalid_request_error").recovery, "unknown");
});

test("the observed upstream rejection retries immediately but encryption and explicit blocks win", () => {
  for (const info of ["other", "badRequest", null]) for (const prefix of ["", "HTTP 400: "]) {
    const failure = classifyCodexFailure(info, prefix + upstreamRejected);
    assert.deepEqual(failure, { error: "upstreamInvalidRequest", recovery: "transient", upstreamInvalidRequest: true });
  }
  for (const message of [mismatch, encrypted, invalidEncrypted])
    assert.equal(classifyCodexFailure("badRequest", `${upstreamRejected}: ${message}`).recovery, "new_session");
  for (const status of [401, 402, 403, 404, 422])
    assert.notEqual(classifyCodexFailure("other", `HTTP ${status}: ${upstreamRejected}`).recovery, "transient");
  assert.equal(classifyCodexFailure("badRequest", "Another upstream invalid request").recovery, "rejected");
});

test("unknown stream errors and resource-bound Azure items use distinct recovery paths", () => {
  for (const info of ["other", null, "responseStreamDisconnected", { responseStreamDisconnected: {} }]) {
    assert.equal(classifyCodexFailure(info, incomplete).recovery, "transient");
    assert.deepEqual(classifyCodexFailure(info, mismatch), { error: "azureResourceMismatch", recovery: "new_session" });
  }
  assert.equal(classifyCodexFailure("badRequest", mismatch).recovery, "new_session");
  for (const status of [401, 402, 403]) assert.equal(classifyCodexFailure("other", `HTTP ${status}: ${incomplete}`).recovery, "blocked");
  assert.equal(classifyCodexFailure("other", `HTTP 400: ${incomplete}`).recovery, "rejected");
  assert.equal(classifyCodexFailure("other", "response.completed is missing in the instructions").recovery, "unknown");
});

test("known incomplete streams retry immediately without widening unknown or blocked failures", () => {
  for (const message of [incomplete, networkDecode, networkSend]) {
    for (const info of ["other", null, "responseStreamDisconnected", { responseStreamDisconnected: {} }, "internalServerError"]) {
      const failure = classifyCodexFailure(info, `PRIVATE_PROVIDER: ${message}`);
      assert.deepEqual(failure, { error: "responseStreamDisconnected", recovery: "transient", incompleteStream: true });
      assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_PROVIDER|decoding|response\.completed/);
    }
    for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "cyberPolicy", "badRequest",
      { responseStreamDisconnected: { httpStatusCode: 401 } }])
      assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
    const throttled = classifyCodexFailure({ httpConnectionFailed: { httpStatusCode: 429 } }, message);
    assert.equal(throttled.incompleteStream, undefined);
    assert.equal(throttled.rateLimit, true);
    for (const status of [400, 401, 402, 403])
      assert.notEqual(classifyCodexFailure("other", `HTTP ${status}: ${message}`).recovery, "transient");
  }
  for (const message of ["network error: error decoding response body", "stream disconnected before completion: request rejected"])
    assert.equal(classifyCodexFailure("other", message).recovery, "unknown");
});

test("an overloaded disconnect is the ordinary overload without widening unknown, blocked or immediate failures", () => {
  const overload = classifyCodexFailure("serverOverloaded");
  for (const info of ["other", null, undefined, { other: "PRIVATE" }])
    for (const message of [overloaded, `PRIVATE_PROVIDER: ${overloaded.toUpperCase()}`, JSON.stringify({ error: { message: overloaded.replace(" overloaded", "\noverloaded") } }),
      `${overloaded}; PRIVATE is experiencing high demand`]) {
      const failure = classifyCodexFailure(info, message);
      assert.deepEqual(failure, overload);
      assert.doesNotMatch(JSON.stringify(failure), /PRIVATE|disconnected/);
    }
  assert.deepEqual(classifyCodexFailure("other", overloaded, ["overloaded"]), overload, "a saved literal rule keeps the same recovery");
  for (const message of ["PRIVATE_UPSTREAM is overloaded", "stream disconnected before completion: PRIVATE_UPSTREAM is busy",
    "overloaded: stream disconnected before completion: request rejected", "stream disconnected before completion: overloaded_PRIVATE"])
    assert.equal(classifyCodexFailure("other", message).recovery, "unknown");
  for (const status of [401, 402, 403]) assert.equal(classifyCodexFailure("other", `HTTP ${status}: ${overloaded}`).recovery, "blocked");
  for (const status of [400, 404, 422]) assert.equal(classifyCodexFailure("other", `HTTP ${status}: ${overloaded}`).recovery, "rejected");
  assert.equal(classifyCodexFailure("other", `HTTP 429: ${overloaded}`).recovery, "transient");
  for (const info of ["unauthorized", "usageLimitExceeded", "sessionBudgetExceeded", "cyberPolicy", "misalignmentPolicyViolation",
    { responseStreamDisconnected: { httpStatusCode: 401 } }, { httpConnectionFailed: { httpStatusCode: 402 } }, { httpConnectionFailed: { httpStatusCode: 403 } }])
    assert.equal(classifyCodexFailure(info, overloaded).recovery, "blocked");
  for (const info of ["rateLimitExceeded", { httpConnectionFailed: { httpStatusCode: 429 } }])
    assert.equal(classifyCodexFailure(info, overloaded).recovery, "transient");
  for (const info of ["badRequest", "contextWindowExceeded"])
    assert.equal(classifyCodexFailure(info, overloaded).recovery, "rejected");
  for (const text of ["insufficient_quota", "quota exceeded", "usage limit exceeded", "unauthorized", "invalid_api_key", "policy violation"])
    assert.equal(classifyCodexFailure("other", `${overloaded} (${text})`).recovery, text === "policy violation" ? "blocked" : "unknown");
  for (const [encoding, encode] of encodings) {
    for (const text of ["quota exceeded", "authentication failed", "policy violation", "429 too many requests"])
      assert.equal(classifyCodexFailure("other", encode(text)).recovery, text === "policy violation" ? "blocked" : "unknown", `${encoding} JSON cannot hide refusals or a status`);
    assert.deepEqual(classifyCodexFailure("other", encode("please retry later")), overload, `${encoding} JSON reads the same overload`);
  }
  assert.deepEqual(classifyCodexFailure("other", wrapped("retry later").replace("overloaded", "\\u006fverloaded")), overload);
  assert.deepEqual(classifyCodexFailure("other", JSON.stringify(`${overloaded} ${JSON.stringify({ type: "overloaded_error" })}`)), overload);
  for (const text of ["quota\texceeded", "please\tretry later"])
    assert.equal(classifyCodexFailure("other", JSON.stringify(wrapped(text))).recovery, "unknown", "text still escaped after one decode stays unknown");
  assert.deepEqual(classifyCodexFailure("other", `${overloaded}: ${incomplete}`), classifyCodexFailure("other", incomplete));
  for (const message of [mismatch, encrypted]) assert.equal(classifyCodexFailure("other", `${overloaded}: ${message}`).recovery, "new_session");
  assert.equal(classifyCodexFailure("other", `${overloaded}: ${upstreamRejected}`).upstreamInvalidRequest, true);
  assert.equal(classifyCodexFailure("internalServerError", `${overloaded}; high demand`).highDemand, true);
});

test("without custom rules the guard retries overloaded disconnects immediately and stops for escaped refusals", async t => {
  for (const [name, message, retries] of [["overloaded", overloaded, true],
    ...encodings.flatMap(([encoding, encode]) => [[`${encoding} overloaded`, encode("please retry later"), true],
      ...["quota exceeded", "authentication failed", "policy violation"].map(text => [`${encoding} ${text.split(" ")[0]}`, encode(text), false])]),
    ["no overload word", "stream disconnected before completion: PRIVATE_UPSTREAM is busy", false],
    ["no prefix", "PRIVATE_UPSTREAM is overloaded", false]]) await t.test(name, async t => {
    const f = await fixture(t), readTurn = f.deps.readCodexTurn;
    assert.equal(f.record.recoverySettings.retryableErrors, undefined);
    f.deps.readCodexTurn = async current => {
      const turn = await readTurn();
      const native = readerFixture({ thread: { id: current.nativeSessionId, cwd: current.cwd }, turn: { id: turn.id,
        startedAt: turn.startedAt / 1000, completedAt: turn.completedAt / 1000,
        error: { codexErrorInfo: "other", message, additionalDetails: "PRIVATE" } } });
      Object.assign(native.record, current);
      return readCodexRecoveryTurn(current, native.deps);
    };
    if (!retries) {
      assert.equal((await f.pass()).code, "codex_failure_requires_user");
      await f.advance(150000); await f.pass();
      assert.equal(f.sends.length, 0); assert.doesNotMatch(JSON.stringify(await f.read()), /PRIVATE/);
      return;
    }
    assert.equal((await f.pass()).state, "waiting_for_turn");
    await f.pass(); assert.deepEqual(f.sends, ["继续"]);
    const saved = await f.read();
    assert.deepEqual(saved.codexRecovery.failure, { error: "serverOverloaded", recovery: "transient", category: "capacity" });
    assert.doesNotMatch(JSON.stringify(saved), /PRIVATE|disconnected/);
    for (let attempt = 2; attempt <= 4; attempt++) {
      await f.advance(1000); await f.failure(); assert.equal((await f.pass()).attempts, attempt);
      await f.pass(); assert.equal(f.sends.length, attempt);
    }
  });
});

test("custom errors are literal and bounded and cannot override non-retryable errors", () => {
  const rules = normalizeRetryableErrors(["  Temporary [pool].* busy  ", "temporary [POOL].* busy"]);
  assert.deepEqual(rules, ["temporary [POOL].* busy"]);
  assert.deepEqual(classifyCodexFailure("other", "PRIVATE: TEMPORARY [POOL].* BUSY", rules), { error: "custom", recovery: "transient", rule: 0 });
  assert.equal(classifyCodexFailure("other", "temporary XpoolX123 busy", rules).recovery, "unknown");
  for (const info of ["usageLimitExceeded", "unauthorized", "cyberPolicy", "contextWindowExceeded"])
    assert.notEqual(classifyCodexFailure(info, "temporary [pool].* busy", rules).recovery, "transient");
  for (const text of ["HTTP 401", "HTTP 402", "HTTP 403", "HTTP 400", "insufficient_quota", "invalid_api_key"])
    assert.notEqual(classifyCodexFailure("other", `${text}: temporary [pool].* busy`, rules).recovery, "transient");
  for (const invalid of [[""], ["x\ny"], ["x".repeat(301)], Array(21).fill("x"), "x"])
    assert.throws(() => normalizeRetryableErrors(invalid), { code: "invalid_recovery_rules" });
});

test("only structured temporary failures are eligible; quota, user stops and unknown errors are inert", () => {
  for (const error of ["serverOverloaded", "internalServerError"]) assert.equal(classifyCodexFailure(error).recovery, "transient");
  for (const error of ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected"])
    for (const status of [null, 408, 503]) assert.equal(classifyCodexFailure({ [error]: { httpStatusCode: status } }).recovery, "transient");
  for (const value of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "contextWindowExceeded", "other", "PRIVATE 503 serverOverloaded",
    { responseStreamDisconnected: { httpStatusCode: 401 } },
    { responseTooManyFailedAttempts: { httpStatusCode: null } }, { other: "PRIVATE" }, null]) {
    assert.notEqual(classifyCodexFailure(value).recovery, "transient");
    assert.doesNotMatch(JSON.stringify(classifyCodexFailure(value)), /PRIVATE/);
  }
});

test("confirmed token throttling and generic 429 both continue immediately", () => {
  const message = "PRIVATE_PROVIDER: rate limit exceeded: Your requests have exceeded token rate limit.";
  for (const info of ["rateLimitExceeded", { httpConnectionFailed: { httpStatusCode: 429 } }]) {
    assert.equal(classifyCodexFailure(info, message).recovery, "transient");
    assert.equal(classifyCodexFailure(info, message).tokenRateLimit, true);
    const ordinary = classifyCodexFailure(info, "PRIVATE generic rate limit exceeded");
    assert.equal(ordinary.recovery, "transient");
    assert.equal(ordinary.tokenRateLimit, undefined);
    assert.equal(ordinary.rateLimit, true);
    assert.doesNotMatch(JSON.stringify(classifyCodexFailure(info, message)), /PRIVATE|Your requests/);
  }
  for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized",
    { httpConnectionFailed: { httpStatusCode: 402 } }, { httpConnectionFailed: { httpStatusCode: 401 } }])
    assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
});

test("high demand uses only eligible failure metadata and preserves quota/authentication boundaries", () => {
  const message = "PRIVATE_PROVIDER is experiencing high demand. Try again later.";
  for (const info of ["internalServerError", "serverOverloaded", "rateLimitExceeded",
    { httpConnectionFailed: { httpStatusCode: 500 } }, { httpConnectionFailed: { httpStatusCode: 429 } }]) {
    const result = classifyCodexFailure(info, message);
    assert.equal(result.recovery, "transient"); assert.equal(result.highDemand, true);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROVIDER|Try again/);
  }
  for (const info of ["usageLimitExceeded", "sessionBudgetExceeded", "unauthorized", "badRequest", "other", null,
    ...[400, 401, 402, 403].map(httpStatusCode => ({ httpConnectionFailed: { httpStatusCode } }))]) {
    assert.notEqual(classifyCodexFailure(info, message).recovery, "transient");
    assert.equal(classifyCodexFailure(info, message).highDemand, undefined);
  }
  assert.equal(classifyCodexFailure("internalServerError", "demand is unavailable").highDemand, undefined);
});

test("ordinary 429 never overrides explicit quota, authentication, permission or policy refusals", () => {
  const infos = ["rateLimitExceeded", { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, "other"];
  for (const status of [400, 401, 402, 403]) for (const info of infos)
    assert.notEqual(classifyCodexFailure(info, `HTTP ${status}: high demand; PRIVATE`).recovery, "transient");
  for (const reason of ["insufficient_quota", "quota exceeded", "usage limit exceeded", "session limit exceeded",
    "You exceeded your current quota, please check your plan and billing details.", "You have exceeded your quota.",
    "payment required", "insufficient balance", "余额不足", "authentication failed", "invalid_api_key", "permission denied", "policy violation"]) {
    for (const info of infos) for (const message of [`HTTP 429: ${reason}; high demand; exceeded token rate limit; PRIVATE`,
      JSON.stringify({ error: { message: `HTTP 429: ${reason.replace(" ", "\n")}; PRIVATE` } })]) {
      const failure = classifyCodexFailure(info, message, [reason, "HTTP 429"]);
      assert.equal(failure.recovery, "blocked", reason);
      assert.doesNotMatch(JSON.stringify(failure), /PRIVATE|HTTP|permission|insufficient_|insufficient balance/);
      if (failure.fallbackReason !== undefined) {
        assert.equal(failure.fallbackReason, "quota_exhausted"); assert.equal(failure.category, "quota");
      }
    }
  }
});

test("native retry-exhaustion 429 sends immediately beyond two failures and preserves task budget", async t => {
  const f = await fixture(t), readTurn = f.deps.readCodexTurn;
  const task = { project: f.record.project, id: "owned", status: "in_progress", assignedAgentId: f.record.agentId,
    attempts: 1, maxAttempts: 1, revision: 3, execution: { agentId: f.record.agentId, attempt: 1 },
    run: { terminalId: f.record.id, runId: f.record.runId } };
  f.tasks([task]);
  f.deps.readCodexTurn = async current => {
    const turn = await readTurn();
    const native = readerFixture({ thread: { id: current.nativeSessionId, cwd: current.cwd }, turn: { id: turn.id,
      startedAt: turn.startedAt / 1000, completedAt: turn.completedAt / 1000,
      error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
        message: "exceeded retry limit, last status: 429 Too Many Requests, request id: PRIVATE", additionalDetails: null } } });
    Object.assign(native.record, current);
    return readCodexRecoveryTurn(current, native.deps);
  };
  for (let attempt = 1; attempt <= 6; attempt++) {
    if (attempt > 1) { await f.advance(3000); await f.failure(); }
    const sent = await f.pass();
    assert.equal(sent.state, "waiting_for_turn"); assert.equal(sent.attempts, attempt);
    await f.pass(); assert.equal(f.sends.length, attempt, "same failed turn never sends twice");
  }
  const saved = await f.read();
  assert.equal(saved.runId, f.record.runId); assert.equal(saved.nativeSessionId, f.record.nativeSessionId);
  assert.equal(task.attempts, 1); assert.equal(task.revision, 3); assert.equal(f.sends.length, 6);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE|Too Many Requests/);
});

test("ordinary 429 respects stops, deadlines, delivery receipts and explicit refusals", async t => {
  for (const scenario of ["quota", "quota-sentence", "auth", "permission", "interrupted", "disabled", "deadline", "uncertain"])
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.patch({ codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId, attempts: 4, startedAt: new Date(f.epoch).toISOString() } });
      f.turn({ failure: classifyCodexFailure("other", "HTTP 429 Too Many Requests") });
      if (scenario === "quota" || scenario === "auth") f.turn({ failure: classifyCodexFailure("other", `HTTP 429: ${scenario === "quota" ? "insufficient_quota" : "invalid_api_key"}`) });
      if (scenario === "quota-sentence") f.turn({ failure: classifyCodexFailure(
        { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, "You exceeded your current quota, please check your plan and billing details.") });
      if (scenario === "permission") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
      if (scenario === "interrupted") f.turn({ status: "interrupted" });
      if (scenario === "disabled") await f.patch({ recover: false });
      if (scenario === "deadline") await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 } });
      if (scenario === "uncertain") f.deps.queueCodexMessage = async () => ({ state: "unconfirmed" });
      await f.advance(60000); await f.pass(); assert.equal(f.sends.length, 0);
      if (scenario === "uncertain") {
        await f.failure(); assert.equal((await f.pass()).code, "codex_delivery_unconfirmed");
      }
    });
});

test("ordinary 429 discards a previously planned delay without resetting recovery accounting", async t => {
  const f = await fixture(t), turn = await f.deps.readCodexTurn(), activity = await f.readActivity();
  const startedAt = new Date(f.epoch).toISOString();
  await f.patch({ codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId, turnId: turn.id,
    attempts: 7, startedAt, claim: null, activityAt: activity.updatedAt, nextAttemptAt: new Date(f.deps.now() + 90000).toISOString() } });
  f.turn({ failure: classifyCodexFailure("other", "HTTP 429 Too Many Requests") });
  const sent = await f.pass();
  assert.equal(sent.state, "waiting_for_turn"); assert.deepEqual(f.sends, ["继续"]);
  assert.equal(sent.attempts, 7); assert.equal((await f.read()).codexRecovery.startedAt, startedAt);
});

function readerFixture(override = {}) {
  const record = { nativeSessionId: randomUUID(), cwd: path.resolve(os.tmpdir()), homeDirectory: path.resolve(os.tmpdir(), "isolated-codex"), installationRoot: os.tmpdir() };
  const methods = [], child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.stdin.once("finish", () => child.emit("close", 0));
  child.kill = () => { child.emit("close", 0); return true; };
  const thread = { id: record.nativeSessionId, source: "cli", cwd: record.cwd, archived: false, preview: "PRIVATE" };
  const turn = { id: randomUUID(), status: "failed", items: [], itemsView: "notLoaded", startedAt: 1, completedAt: 2,
    error: { message: "PRIVATE", additionalDetails: "PRIVATE", codexErrorInfo: "serverOverloaded" } };
  child.stdin.on("data", data => {
    const request = JSON.parse(data.toString()); methods.push(request);
    if (!request.id) return;
    queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, result: request.method === "initialize" ? {}
      : request.method === "thread/read" ? { thread: { ...thread, ...override.thread } }
        : { data: [{ ...turn, ...override.turn }] } }) + "\n"));
  });
  const deps = { resolveExecutable: async () => ({ path: "fixture-codex" }), baseEnv: { OPENAI_API_KEY: "PRIVATE", CODEX_THREAD_ID: "PRIVATE", CODEX_APP_TOOLS_PIPE_PATH: "PRIVATE", KEEP: "yes" },
    spawnHistory: (command, args, options) => {
      assert.equal(command, "fixture-codex"); assert.deepEqual(args, ["app-server", "--stdio", "-c", "features.plugins=false"]);
      assert.equal(options.windowsHide, true); assert.equal(options.env.CODEX_HOME, record.homeDirectory);
      assert.equal(options.env.KEEP, "yes"); assert.doesNotMatch(JSON.stringify(options.env), /PRIVATE/);
      return child;
    } };
  return { record, deps, methods, turn, child };
}

test("a metadata pipe error does not leave a live reader behind", async () => {
  const { child, record, deps } = readerFixture();
  let closed = false;
  child.once("close", () => { closed = true; });
  child.stdin.prependOnceListener("data", () => child.stdin.emit("error", new Error("pipe failed")));
  await assert.rejects(readCodexRecoveryTurn(record, deps), { code: "codex_history_unavailable" });
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(closed, true);
});

test("official history reader uses only metadata APIs and does not persist or return private content", async () => {
  const f = readerFixture();
  const result = await readCodexRecoveryTurn(f.record, f.deps);
  assert.deepEqual(result, { id: f.turn.id, status: "failed", startedAt: 1000, completedAt: 2000, failure: { error: "serverOverloaded", recovery: "transient", category: "capacity" } });
  assert.deepEqual(f.methods.map(value => value.method), ["initialize", "initialized", "thread/read", "thread/turns/list"]);
  assert.deepEqual(f.methods.at(-1).params, { threadId: f.record.nativeSessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("the reader rejects foreign, archived, loaded-item and unknown-turn responses", async () => {
  for (const override of [{ thread: { id: randomUUID() } }, { thread: { source: "exec" } }, { thread: { archived: true } },
    { thread: { cwd: path.resolve(os.tmpdir(), "foreign") } }, { turn: { itemsView: "loaded", items: ["PRIVATE"] } }, { turn: { status: "PRIVATE" } }]) {
    const f = readerFixture(override);
    await assert.rejects(readCodexRecoveryTurn(f.record, f.deps), error => error.code === "codex_history_unavailable" && !error.message.includes("PRIVATE"));
  }
});

test("native token-limit error metadata is classified and discarded before returning the turn", async () => {
  const f = readerFixture({ turn: { error: { codexErrorInfo: "rateLimitExceeded",
    message: "PRIVATE_MODEL in PRIVATE_REGION have exceeded token rate limit.", additionalDetails: "PRIVATE" } } });
  const turn = await readCodexRecoveryTurn(f.record, f.deps);
  assert.deepEqual(turn.failure, { error: "rateLimitExceeded", recovery: "transient", tokenRateLimit: true, category: "rate_limit" });
  assert.doesNotMatch(JSON.stringify(turn), /PRIVATE|token rate limit/);
});

test("millisecond completion distinguishes a failed turn's hook from a genuinely later prompt", async t => {
  for (const scenario of ["same-second-hook", "later-prompt", "interrupt", "permission", "missing", "foreign-turn", "different-second"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t), record = { ...f.record };
      record.homeDirectory = path.join(record.installationRoot, "homes", "terminals", record.id);
      await mkdir(record.homeDirectory, { recursive: true });
      await f.patch({ homeDirectory: record.homeDirectory });
      const turnId = randomUUID(), completedAt = f.epoch + 10000;
      const activity = { ...await f.readActivity(), updatedAt: new Date(completedAt + (scenario === "later-prompt" ? 655 : 55)).toISOString() };
      if (scenario === "interrupt") Object.assign(activity, { event: "Interrupt", phase: "idle" });
      if (scenario === "permission") Object.assign(activity, { event: "PermissionRequest", phase: "needs_input" });
      await writeFile(path.join(record.homeDirectory, "bridge-activity.json"), JSON.stringify(activity));
      if (scenario !== "missing") {
        const folder = path.join(record.homeDirectory, "sessions", "2026", "10", "01");
        await mkdir(folder, { recursive: true });
        await writeFile(path.join(folder, "rollout-precision.jsonl"), [
          { type: "session_meta", payload: { id: record.nativeSessionId, source: "cli", cwd: record.cwd } },
          { type: "response_item", payload: { type: "reasoning", text: "PRIVATE" } },
          { type: "event_msg", timestamp: new Date(completedAt + (scenario === "different-second" ? 1551 : 551)).toISOString(),
            payload: { type: "task_complete", turn_id: scenario === "foreign-turn" ? randomUUID() : turnId } },
        ].map(JSON.stringify).join("\n") + "\n");
      }
      f.deps.readCodexTurn = async current => {
        const native = readerFixture({ thread: { id: current.nativeSessionId, cwd: current.cwd },
          turn: { id: turnId, startedAt: (f.epoch + 5000) / 1000, completedAt: completedAt / 1000,
            error: { codexErrorInfo: "rateLimitExceeded", message: "PRIVATE exceeded token rate limit" } } });
        Object.assign(native.record, current);
        const turn = await readCodexRecoveryTurn(current, native.deps);
        assert.doesNotMatch(JSON.stringify(turn), /PRIVATE|reasoning|token rate limit/);
        return turn;
      };
      const result = await f.pass();
      assert.equal(f.sends.length, scenario === "same-second-hook" ? 1 : 0);
      assert.equal(result.code, scenario === "same-second-hook" ? null : "codex_new_activity");
      if (scenario === "same-second-hook") assert.equal((await f.read()).codexRecovery.lastAttempt.state, "queued");
    });
  }
});

test("owned completion events wake once, ignore private output and stop when the watcher closes", async t => {
  const f = await fixture(t), record = { ...f.record, root: f.root };
  record.homeDirectory = path.join(record.installationRoot, "homes", "terminals", record.id);
  const folder = path.join(record.homeDirectory, "sessions"); await mkdir(folder, { recursive: true });
  const file = path.join(folder, "rollout-watch.jsonl");
  let entries = [{ type: "session_meta", payload: { id: record.nativeSessionId, source: "cli", cwd: record.cwd } }];
  const write = () => writeFile(file, entries.map(JSON.stringify).join("\n") + "\n");
  await write();
  let changed, hints = 0, closed = false;
  const watcher = await watchCodexRecovery(record, () => { hints++; }, {
    watch: (actual, options, listener) => {
      assert.equal(actual, file); assert.equal(options.persistent, false); changed = listener;
      const handle = new EventEmitter(); handle.close = () => { closed = true; }; return handle;
    },
  });
  t.after(() => watcher?.close());
  assert.ok(watcher); assert.equal(hints, 0);
  entries.push({ type: "response_item", payload: { type: "reasoning", text: "PRIVATE task_complete" } });
  await write(); await changed(); assert.equal(hints, 0);
  const turnId = randomUUID();
  entries.push({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "error", codex_error_info: "cyberPolicy", message: "PRIVATE" } });
  entries.push({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: turnId } });
  await write(); await Promise.all([changed(), changed()]); assert.equal(hints, 1);
  await changed(); assert.equal(hints, 1, "duplicate file notifications cannot trigger another check");
  const incidents = await readGuardIncidents(f.root, { client: "codex-cli", windowId: record.id });
  assert.equal(incidents.records.length, 1); assert.equal(incidents.records[0].turnId, turnId);
  assert.equal(incidents.records[0].code, "cyber_policy"); assert.doesNotMatch(JSON.stringify(incidents), /PRIVATE/);
  const blockedTurn = randomUUID();
  entries.push({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_started", turn_id: blockedTurn } });
  entries.push({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "error", codex_error_info: "other",
    message: JSON.stringify({ response: { incomplete_details: { reason: "content_filter" }, output: "PRIVATE" } }) } });
  await write(); await changed();
  const blocked = (await readGuardIncidents(f.root)).records.find(row => row.turnId === blockedTurn);
  assert.equal(blocked.reason, "content_filter"); assert.equal(blocked.code, "content_filter");
  assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE/);
  watcher.close(); assert.equal(closed, true);
  entries.push({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete", turn_id: randomUUID() } });
  await write(); await changed(); assert.equal(hints, 1);
});

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-recovery-"));
  t.after(async () => { assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir())); await rm(base, { recursive: true, force: true }); });
  const root = path.join(base, "data"), homeDirectory = path.join(base, "home"), project = "recovery";
  const epoch = Date.parse("2026-10-01T00:00:00Z"); let clock = epoch + 15000;
  const record = { schemaVersion: 1, id: randomUUID(), runId: randomUUID(), project, agentType: "codex", agentId: "test-codex",
    homeDirectory, cwd: base, installationRoot: base, nativeSessionId: randomUUID(), candidateSessionId: null, revision: 1,
    recover: true, autoReceive: true, status: "running", runnerPid: 1001, cliPid: 1002, title: "Test CLI", history: [], requests: [],
    launchRequestedAt: new Date(epoch).toISOString(), lastHeartbeatAt: new Date(clock).toISOString(),
    createdAt: new Date(epoch).toISOString(), updatedAt: new Date(epoch).toISOString(),
    recoverySettings: { enabledAt: new Date(epoch).toISOString(), intervalSeconds: 1, maxMinutes: 0 } };
  const file = path.join(root, ".runtime", "terminals", project, record.id + ".json");
  await mkdir(path.dirname(file), { recursive: true }); await mkdir(homeDirectory);
  await writeFile(file, JSON.stringify(record));
  let activity = { schemaVersion: 1, source: "codex_hook", terminalId: record.id, runId: record.runId, sessionId: record.nativeSessionId,
    phase: "working", event: "UserPromptSubmit", updatedAt: new Date(epoch + 5000).toISOString() };
  const activityFile = path.join(homeDirectory, "bridge-activity.json");
  await writeFile(activityFile, JSON.stringify(activity));
  let turn = { id: randomUUID(), status: "failed", startedAt: epoch + 5000, completedAt: epoch + 10000,
    failure: { error: "serverOverloaded", recovery: "transient" } };
  let tasks = [], alive = true;
  const sends = [], identity = { project, terminalId: record.id };
  const read = () => readFile(file, "utf8").then(JSON.parse);
  const patch = async value => { await writeFile(file, JSON.stringify({ ...await read(), ...value })); };
  const deps = { now: () => clock, pollMs: 0, isAlive: () => alive, readProcessStartTimes: async () => [], codexQueueAvailable: true,
    baseEnv: { USERPROFILE: base }, readCodexTurn: async () => structuredClone(turn), listTasks: async () => tasks,
    readCodexReceipt: async () => ({ state: "unconfirmed" }),
    queueCodexMessage: async (_record, message) => {
      assert.equal((await read()).codexRecovery.lastAttempt.state, "unconfirmed", "send must follow a durable receipt");
      sends.push(message); return { state: "queued", receiptProtocol: "legacy" };
    } };
  return { root, record, file, deps, identity, read, patch, sends, epoch,
    pass: () => deliverCodexRecovery(root, identity, deps),
    observe: name => observeTerminalEvent(root, { ...identity, runId: record.runId },
      { hook_event_name: name, session_id: record.nativeSessionId, cwd: record.cwd }, { ...deps, readMessages: async () => [] }),
    readActivity: () => readFile(activityFile, "utf8").then(JSON.parse),
    advance: async ms => { clock += ms; await patch({ lastHeartbeatAt: new Date(clock).toISOString() }); },
    turn: change => { turn = { ...turn, ...change }; },
    activity: async change => { activity = { ...activity, ...change }; await writeFile(activityFile, JSON.stringify(activity)); },
    tasks: value => { tasks = value; }, stop: () => { alive = false; },
    failure: async () => { turn = { ...turn, id: randomUUID(), status: "failed", completedAt: clock - 1000 };
      activity = { ...activity, phase: "working", event: "UserPromptSubmit", updatedAt: new Date(clock - 2000).toISOString() };
      await writeFile(activityFile, JSON.stringify(activity)); },
  };
}

test("a resumed Codex window identifies the historical refused turn and its original observed channel without sending", async t => {
  const f = await fixture(t), turnId = randomUUID();
  const original = { id: "first", name: "Original channel", agentType: "codex" };
  const current = { id: "next", name: "Next channel", agentType: "codex" };
  const completedAt = f.epoch + 10000, at = new Date(completedAt).toISOString();
  const inspect = async () => (await readTerminalDelivery(f.root, f.identity, f.deps)).recovery;
  f.deps.recoveryChannel = ({ terminal }) => terminal.selectedChannelId === original.id ? original : current;
  await f.patch({ selectedChannelId: original.id });
  f.turn({ id: turnId, completedAt, failure: classifyCodexFailure("misalignmentPolicyViolation", "PRIVATE") });
  assert.equal((await f.pass()).code, "codex_failure_requires_user");
  const origin = { turnId, at, timeSource: "native", historical: false, category: "misalignment_policy",
    channel: { id: original.id, name: original.name }, channelSource: "observed" };
  assert.deepEqual((await inspect()).failureOrigin, origin);

  await f.advance(40 * 60000);
  const nextRun = randomUUID(), atResume = new Date(f.deps.now()).toISOString();
  await f.patch({ runId: nextRun, launchRequestedAt: atResume, selectedChannelId: current.id });
  assert.equal((await f.pass()).state, "waiting_for_user");
  const saved = await f.read();
  assert.deepEqual(saved.codexRecovery.failureCompletedAt, completedAt);
  // A 108 record already has the exact turn, session and failure class.
  delete saved.codexRecovery.failureSessionId;
  delete saved.codexRecovery.failureCompletedAt;
  await f.patch({ codexRecovery: saved.codexRecovery });
  const expected = { ...origin, historical: true };
  const before = await readFile(f.file);
  assert.deepEqual((await inspect()).failureOrigin, expected);
  const cards = await listTerminals(f.root, f.record.project, f.deps, { projection: "recovery", terminalIds: [f.record.id] });
  assert.deepEqual(cards.terminals[0].recovery.failureOrigin, expected);
  const sessions = await listRecoverySessions(f.root, { project: f.record.project, client: "codex-cli", query: f.record.nativeSessionId },
    { ...f.deps, listTerminals: async () => ({ terminals: [{ ...cards.terminals[0], session: { state: "saved" } }] }) });
  assert.deepEqual(sessions.sessions[0].failureOrigin, expected);
  assert.equal(sessions.sessions[0].channel.id, current.id);
  assert.deepEqual(await readFile(f.file), before);

  f.stop();
  assert.equal((await f.pass()).code, "terminal_not_ready");
  assert.deepEqual((await inspect()).failureOrigin, expected);
  assert.equal((await readGuardIncidents(f.root, { client: "codex-cli", windowId: f.record.id })).records.length, 1);
  const after = await f.read();
  assert.equal(after.selectedChannelId, current.id); assert.equal(after.runId, nextRun);
  assert.equal(after.nativeSessionId, f.record.nativeSessionId); assert.equal(after.codexRecovery.attempts, 0);
  assert.equal(after.sessionRecovery, undefined); assert.equal(after.codexRecovery.lastAttempt, undefined);
  assert.deepEqual(f.sends, []);
  await f.patch({ nativeSessionId: randomUUID() });
  assert.equal((await inspect()).failureOrigin, undefined);
});

test("historical Codex refusals never borrow the resumed route or intermediate request and refresh late exact evidence", async t => {
  const f = await fixture(t), turnId = randomUUID(), otherTurn = randomUUID();
  const refusal = classifyCodexFailure("misalignmentPolicyViolation", "PRIVATE");
  const stamp = ms => new Date(f.epoch + ms).toISOString();
  const channel = { id: "next", name: "Later channel", agentType: "codex" };
  f.deps.recoveryChannel = () => channel;
  await f.patch({ selectedChannelId: channel.id, channelSwitch: { runId: f.record.runId, requestedAt: stamp(13000) } });
  f.turn({ id: turnId, failure: refusal });
  const event = { client: "codex-cli", windowId: f.record.id, sessionId: f.record.nativeSessionId,
    nativeEventId: turnId, at: stamp(10000), code: "misalignment_policy", channel: { id: "original", name: "Original channel" }, channelSource: "at_failure" };
  for (const extra of [{ sourceId: "foreign-turn", nativeEventId: otherTurn }, { sourceId: "foreign-session", sessionId: randomUUID() },
    { sourceId: "wrong-class", code: "content_filter" }, { sourceId: "intermediate", sourceType: "request", requestId: randomUUID() }])
    await recordGuardIncident(f.root, { ...event, ...extra }, f.deps);
  const inspect = async () => (await readTerminalDelivery(f.root, f.identity, f.deps)).recovery.failureOrigin;
  assert.equal((await f.pass()).code, "codex_failure_requires_user");
  const first = await inspect();
  assert.equal(first.historical, true); assert.equal(first.channel, null); assert.equal(first.channelSource, null);
  const native = (await readGuardIncidents(f.root, { client: "codex-cli", windowId: f.record.id })).records.find(row => row.turnId === turnId);
  assert.equal(native.channel, null);
  await recordGuardIncident(f.root, { ...event, sourceId: "final", sourceType: "aggregate", requestId: randomUUID() }, f.deps);
  assert.deepEqual((await inspect()).channel, event.channel);
  assert.equal((await inspect()).channelSource, "at_failure");
  const old = (await f.read()).codexRecovery;
  delete old.failureCompletedAt;
  await f.patch({ codexRecovery: old });
  await recordGuardIncident(f.root, { ...event, sourceId: "conflict", sourceType: "aggregate", requestId: randomUUID(), channel }, f.deps);
  assert.equal((await inspect()).channel, null);
  // A 108 record without a native time can still date a final observed request.
  const observedTurn = randomUUID();
  f.turn({ id: observedTurn, completedAt: null });
  await f.pass();
  await recordGuardIncident(f.root, { ...event, nativeEventId: observedTurn, sourceId: "observed-final", timeSource: "observed",
    sourceType: "aggregate", requestId: randomUUID() }, f.deps);
  const observed = await inspect();
  assert.equal(observed.at, event.at); assert.equal(observed.timeSource, "observed"); assert.equal(observed.historical, true);
  await f.patch({ channelSwitch: null });
  assert.equal((await inspect()).historical, null, "an observation after launch cannot date the original failure to this run");
  f.turn({ id: otherTurn, completedAt: null, failure: classifyCodexFailure("unauthorized", "PRIVATE") });
  assert.equal((await f.pass()).state, "waiting_for_user");
  assert.deepEqual(await inspect(), { turnId: otherTurn, at: null, timeSource: null, historical: null, category: "unauthorized", channel: null, channelSource: null });
  f.turn({ id: randomUUID(), failure: classifyCodexFailure("other", "HTTP 402: insufficient balance") });
  assert.equal((await f.pass()).state, "waiting_for_user");
  assert.equal((await inspect()).category, "quota");
  f.turn({ status: "completed" }); await f.pass();
  assert.equal(await inspect(), undefined);
  assert.deepEqual(f.sends, []);
});

test("Codex recovery retains the observed claim failure for its run and session until the next observation", async t => {
  const f = await fixture(t), listTasks = f.deps.listTasks;
  const inspect = () => readTerminalDelivery(f.root, f.identity, { ...f.deps,
    readWorkflowSnapshot: async () => ({ tasks: [], messages: [], revision: 1 }) });
  const checkFailure = async code => {
    assert.deepEqual(await f.pass(), { state: "unavailable", code: "codex_claim_unconfirmed", attempts: 0 });
    const delivery = await inspect();
    assert.equal(delivery.recovery.claimCheckCode, code);
    assert.deepEqual(delivery.claim, { state: "none" });
    assert.doesNotMatch(JSON.stringify(delivery), /PRIVATE/);
  };

  f.deps.listTasks = async () => { throw Object.assign(new Error("PRIVATE lock detail"), { code: "LOCK_BUSY" }); };
  await checkFailure("workflow_locked");
  f.deps.listTasks = async () => { throw new SyntaxError("PRIVATE workflow content"); };
  await checkFailure("workflow_unavailable");
  f.deps.listTasks = listTasks;
  f.tasks([{ id: "task", project: f.record.project, status: "in_progress", assignedAgentId: f.record.agentId, attempts: 1 }]);
  await checkFailure("claim_inconsistent");
  assert.equal(f.sends.length, 0);

  await f.patch({ nativeSessionId: randomUUID() });
  assert.equal(Object.hasOwn((await inspect()).recovery, "claimCheckCode"), false);
  await f.patch({ nativeSessionId: f.record.nativeSessionId, runId: randomUUID() });
  assert.equal((await inspect()).recovery, null);

  await f.patch({ runId: f.record.runId });
  f.turn({ status: "completed" });
  assert.equal((await f.pass()).state, "watching");
  assert.equal(Object.hasOwn((await f.read()).codexRecovery, "claimCheck"), false);
  assert.equal(Object.hasOwn((await inspect()).recovery, "claimCheckCode"), false);
});

test("Codex tool progress starts a new failure episode while preserving the channel retry interval", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 180, maxMinutes: 30 } });
  await f.pass(); assert.equal(f.sends.length, 1);
  const first = (await f.read()).codexRecovery;
  await f.advance(10000); await f.observe("PreToolUse");
  const progress = await f.readActivity();
  await f.advance(20000); await f.failure();
  await f.activity({ modelProgressAt: progress.modelProgressAt });
  assert.equal((await f.pass()).state, "waiting_for_retry");
  assert.equal(f.sends.length, 1, "successful work cannot shorten the three-minute spacing");
  await f.advance(3600000);
  assert.equal((await f.pass()).state, "waiting_for_turn");
  const later = (await f.read()).codexRecovery;
  assert.equal(f.sends.length, 2); assert.equal(later.attempts, 1);
  assert.notEqual(later.startedAt, first.startedAt);
  await f.advance(1800000); await f.failure();
  assert.equal((await f.pass()).code, "codex_retry_limit");
  assert.equal(f.sends.length, 2, "repeated errors without new progress retain the deadline");
});

test("Codex successful completion does not erase the minimum interval between automatic sends", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 180, maxMinutes: 30 } });
  await f.pass(); await f.advance(1000);
  f.turn({ id: randomUUID(), status: "completed" }); await f.pass();
  await f.advance(1000); await f.failure();
  assert.equal((await f.pass()).state, "waiting_for_retry"); assert.equal(f.sends.length, 1);
  await f.advance(178000); await f.pass(); assert.equal(f.sends.length, 2);
});

async function seedLegacyWait(f, overrides = {}) {
  const turn = await f.deps.readCodexTurn(), activity = await f.readActivity();
  await f.patch({ codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId,
    state: "waiting_for_retry", turnId: turn.id, failure: turn.failure, attempts: 2,
    startedAt: new Date(f.deps.now() - 5000).toISOString(), claim: null, activityAt: activity.updatedAt,
    nextAttemptAt: new Date(f.deps.now() + 90000).toISOString(), ...overrides } });
}

test("image-count failure holds the owned window without retries or automatic fresh sessions", async t => {
  const f = await fixture(t);
  await f.patch({ runnerCapabilities: ["fresh_session"], recoverySettings: { ...f.record.recoverySettings,
    restartOnResourceMismatch: true, retryableErrors: ["images", "disconnected"] } });
  f.turn({ failure: classifyCodexFailure("other", "stream disconnected before completion: Exceeded maximum number of images (50) allowed in the request.", ["images"]) });
  const before = await f.read();
  for (let i = 0; i < 3; i++) {
    assert.equal((await f.pass()).code, "codex_image_limit");
    await f.advance(2000);
  }
  assert.deepEqual(f.sends, []);
  const held = await f.read();
  for (const key of ["runId", "nativeSessionId", "recover", "recoverySettings"]) assert.deepEqual(held[key], before[key]);
  assert.equal(held.sessionRecovery, undefined);
  assert.equal(held.codexRecovery.attempts, 0);
  f.turn({ status: "completed" });
  assert.equal((await f.pass()).state, "watching");
  await f.failure();
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "HTTP 429 Too Many Requests") });
  await f.pass();
  assert.deepEqual(f.sends, ["继续"]);
});

test("channel and default changes preserve CLI cooldown and receipts, with a final policy check before enqueue", async t => {
  const { configureRecoveryPolicy } = await import("../src/recovery-policy.mjs");
  const f=await fixture(t), channel={agentType:"codex",id:"limited",name:"Limited"};
  await f.patch({recoverySettings:{...f.record.recoverySettings,settingsSource:"default"},selectedChannelId:channel.id,recordedChannel:channel});
  const rule={id:"slow",enabled:true,channelKeys:["codex:limited"],intervalSeconds:180,maxMinutes:30,disableGoal:true};
  const deps={listChannels:async()=>[channel]};
  await configureRecoveryPolicy(f.root,{expectedRevision:0,rules:[rule]},deps);
  await f.pass(); const before=(await f.read()).codexRecovery; assert.equal(f.sends.length,1);
  await f.advance(2000); await f.failure();
  assert.equal((await f.pass()).state,"waiting_for_retry");
  await f.patch({selectedChannelId:"other",recordedChannel:{...channel,id:"other"}});
  assert.equal((await f.pass()).state,"waiting_for_retry");
  let after=(await f.read()).codexRecovery;
  for(const key of ["startedAt","lastAttempt","attempts"]) assert.deepEqual(after[key],before[key]);
  await f.advance(178000); assert.equal((await f.pass()).state,"waiting_for_turn"); assert.equal(f.sends.length,2);
  await configureRecoveryPolicy(f.root,{expectedRevision:1,defaults:{intervalSeconds:1,maxMinutes:1,resumeGoal:false}},deps);
  await f.advance(1000); await f.failure(); assert.equal((await f.pass()).code,"codex_retry_limit"); assert.equal(f.sends.length,2);
});

test("temporary service failures use the saved interval and deliver once per failed turn", async t => {
  const f = await fixture(t), readTurn = f.deps.readCodexTurn;
  const message = "stream disconnected before completion: Service temporarily unavailable, please retry later";
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 1 } });
  delete f.deps.pollMs;
  f.deps.readCodexTurn = async current => {
    const turn = await readTurn();
    const native = readerFixture({ thread: { id: current.nativeSessionId, cwd: current.cwd }, turn: { id: turn.id,
      startedAt: turn.startedAt / 1000, completedAt: turn.completedAt / 1000,
      error: { codexErrorInfo: "other", message, additionalDetails: "PRIVATE" } } });
    Object.assign(native.record, current);
    return readCodexRecoveryTurn(current, native.deps);
  };
  assert.equal((await f.pass()).state, "waiting_for_turn");
  await f.pass(); assert.deepEqual(f.sends, ["继续"]);
  for (let attempt = 2; attempt <= 4; attempt++) {
    await f.advance(500); await f.failure(); await f.pass(); assert.equal(f.sends.length, attempt - 1);
    await f.advance(500); assert.equal((await f.pass()).attempts, attempt);
    await f.pass(); assert.equal(f.sends.length, attempt);
  }
  const recovery = (await f.read()).codexRecovery;
  assert.deepEqual(recovery.failure, { error: "internalServerError", recovery: "transient", category: "server" });
  assert.equal(recovery.failureTurnId, (await readTurn()).id);
  assert.doesNotMatch(JSON.stringify(recovery), /PRIVATE|temporarily|retry later/);
});

test("upstream response timeout follows the owned guard once and preserves manual and receipt gates", async t => {
  const message = "stream disconnected before completion: Generation did not complete: waiting for the upstream response timed out."
    + " This site started transmitting a response, but it may contain only status information."
    + " No automatic retry was made after that to avoid duplicate output or tool execution."
    + " Check existing content and tool execution status before retrying. (request id: PRIVATE_TIMEOUT)";
  for (const scenario of ["queued", "unconfirmed", "new-turn", "new-activity", "permission", "disabled-category", "deadline"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t), readTurn = f.deps.readCodexTurn;
      const channel = { agentType: "codex", id: "group-channel", name: "Group channel" };
      f.deps.recoveryChannel = () => channel;
      await f.patch({ selectedChannelId: channel.id, recordedChannel: channel,
        recoverySettings: { ...f.record.recoverySettings, settingsSource: "default" } });
      await configureRecoveryPolicy(f.root, { expectedRevision: 0, rules: [{
        id: "shared", enabled: true, channelKeys: ["codex:group-channel"],
        intervalSeconds: 1, maxMinutes: scenario === "deadline" ? 1 : 0, disableGoal: false,
        errorRules: { builtin: scenario === "disabled-category" ? ["rate_limit"] : ["connection"],
          custom: [{ text: "stream disconnected before completion: Generation did not complete: the upstream response was interrupted.", enabled: true }]
        } }] }, { listChannels: async () => [channel] });
      const task = { project: f.record.project, id: "original-work", status: "in_progress", assignedAgentId: f.record.agentId,
        attempts: 1, maxAttempts: 1, execution: { agentId: f.record.agentId, attempt: 1 },
        run: { terminalId: f.record.id, runId: f.record.runId }, checkpoint: { sequence: 3, summary: "Keep existing work." } };
      f.tasks([task]); const beforeTask = structuredClone(task), before = await f.read();
      let reads = 0;
      f.deps.readCodexTurn = async current => {
        const turn = await readTurn();
        if (scenario === "new-turn" && ++reads > 1)
          return { ...turn, id: "new-manual-turn", status: "inProgress", failure: null };
        const native = readerFixture({ thread: { id: current.nativeSessionId, cwd: current.cwd },
          turn: { id: turn.id, startedAt: turn.startedAt / 1000, completedAt: turn.completedAt / 1000,
            error: { codexErrorInfo: "other", message, additionalDetails: "PRIVATE_DETAILS" } } });
        Object.assign(native.record, current);
        return readCodexRecoveryTurn(current, native.deps);
      };
      if (scenario === "new-activity") await f.activity({ event: "UserPromptSubmit", updatedAt: new Date(f.deps.now()).toISOString() });
      if (scenario === "permission") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
      if (scenario === "deadline") await f.patch({ codexRecovery: { runId: f.record.runId,
        startedAt: new Date(f.deps.now() - 60000).toISOString() } });
      if (scenario === "unconfirmed") f.deps.queueCodexMessage = async () => {
        assert.equal((await f.read()).codexRecovery.lastAttempt.state, "unconfirmed");
        f.sends.push("继续"); return { state: "unconfirmed" };
      };
      await f.pass(); await f.advance(2000); await f.pass();
      const saved = await f.read(), shouldSend = ["queued", "unconfirmed"].includes(scenario);
      assert.equal(f.sends.length, shouldSend ? 1 : 0);
      if (shouldSend) {
        assert.deepEqual(f.sends, ["继续"]); assert.equal(saved.codexRecovery.lastAttempt.state, scenario);
        assert.equal(saved.codexRecovery.failure.category, "connection");
      }
      if (scenario === "disabled-category") assert.equal(saved.codexRecovery.code, "recovery_rule_disabled");
      if (scenario === "unconfirmed") assert.equal(saved.codexRecovery.code, "codex_delivery_unconfirmed");
      for (const key of ["runId", "nativeSessionId", "runnerPid", "cliPid", "selectedChannelId", "recoverySettings"])
        assert.deepEqual(saved[key], before[key], key);
      assert.deepEqual(task, beforeTask); assert.equal(saved.sessionRecovery, undefined);
      assert.doesNotMatch(JSON.stringify(saved), /PRIVATE_TIMEOUT|PRIVATE_DETAILS|waiting for the upstream response|No automatic retry/);
    });
  }
});

test("a newer failure replaces stale diagnostics even when delivery is blocked", async t => {
  for (const scenario of ["unknown", "blocked", "rejected", "missing", "unconfirmed"]) await t.test(scenario, async t => {
    const f = await fixture(t);
    f.turn({ failure: { error: "rateLimitExceeded", recovery: "transient", rateLimit: true } });
    await f.pass();
    if (scenario === "unconfirmed") {
      const current = (await f.read()).codexRecovery;
      await f.patch({ codexRecovery: { ...current, lastAttempt: { ...current.lastAttempt, state: "unconfirmed", receiptProtocol: undefined } } });
    }
    const before = (await f.read()).codexRecovery;
    await f.advance(1000); await f.failure();
    const failure = scenario === "missing" ? undefined : { error: "other", recovery: scenario === "unconfirmed" ? "unknown" : scenario };
    f.turn({ failure });
    assert.equal((await f.pass()).code, scenario === "unconfirmed" ? "codex_delivery_unconfirmed" : "codex_failure_requires_user");
    const after = (await f.read()).codexRecovery;
    assert.deepEqual(after.failure, failure ?? null);
    assert.equal(after.failureTurnId, (await f.deps.readCodexTurn()).id);
    for (const key of ["turnId", "lastAttempt", "claim", "attempts", "startedAt", "lastSentAt", "activityAt", "nextAttemptAt"])
      assert.deepEqual(after[key], before[key], `${key} remains delivery audit, not current diagnostics`);
    await f.pass(); assert.equal(f.sends.length, 1);
  });
});

test("current non-failed turns clear stale diagnostics without resolving uncertain delivery", async t => {
  for (const status of ["inProgress", "interrupted", "completed"]) await t.test(status, async t => {
    const f = await fixture(t); await f.pass();
    const current = (await f.read()).codexRecovery;
    await f.patch({ codexRecovery: { ...current, lastAttempt: { ...current.lastAttempt, state: "unconfirmed", receiptProtocol: undefined } } });
    const before = (await f.read()).codexRecovery;
    f.turn({ id: randomUUID(), status, completedAt: status === "interrupted" ? null : f.epoch + 10000 });
    const result = await f.pass(), after = (await f.read()).codexRecovery;
    assert.equal(result.state, status === "completed" ? "waiting_for_user" : "running");
    assert.equal(after.failure, null); assert.equal(after.failureTurnId, null);
    assert.deepEqual(after.lastAttempt, before.lastAttempt); assert.equal(after.attempts, before.attempts);
    assert.equal(f.sends.length, 1);
  });
});

test("unavailable native history preserves the last observed diagnostics and delivery audit", async t => {
  const f = await fixture(t); await f.pass();
  const before = (await f.read()).codexRecovery;
  f.deps.readCodexTurn = async () => { throw new Error("fixture unavailable"); };
  assert.equal((await f.pass()).code, "codex_history_unavailable");
  const after = (await f.read()).codexRecovery;
  for (const key of ["failure", "failureTurnId", "turnId", "lastAttempt", "attempts", "claim"])
    assert.deepEqual(after[key], before[key]);
  assert.equal(f.sends.length, 1);
});

test("old ordinary waits and retry-count holds resume without resetting receipts or deadlines", async t => {
  for (const state of ["waiting_for_retry", "waiting_for_user"]) await t.test(state, async t => {
    const f = await fixture(t);
    await seedLegacyWait(f, state === "waiting_for_user"
      ? { state, code: "codex_retry_limit", turnId: randomUUID() } : {});
    const prior = (await f.read()).codexRecovery;
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(result => result.state === "waiting_for_turn"));
    assert.deepEqual(f.sends, ["继续"]);
    const saved = (await f.read()).codexRecovery;
    assert.equal(saved.attempts, state === "waiting_for_retry" ? 2 : 3);
    assert.equal(saved.startedAt, prior.startedAt);
    assert.equal(saved.lastAttempt.state, "queued");
    await f.pass(); assert.equal(f.sends.length, 1);
  });
});

test("a non-due recovery observation does not wait for another window's terminal lock", async t => {
  const f = await fixture(t); delete f.deps.pollMs;
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 180, maxMinutes: 30 },
    codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId, state: "watching", checkedAt: new Date(f.deps.now()).toISOString() } });
  let routes = 0, nativeReads = 0;
  f.deps.recoveryChannel = async () => { routes++; return null; };
  f.deps.readCodexTurn = async () => { nativeReads++; throw new Error("Not due"); };
  const before = await readFile(f.file), release = await acquireDirectoryLock(path.join(path.dirname(f.file), ".lock"));
  let timer, pending;
  try {
    pending = f.pass();
    const result = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ state: "blocked-on-other-window" }), 1000); })]);
    assert.equal(result.state, "watching");
  } finally { clearTimeout(timer); await release(); await pending; }
  assert.equal(routes, 1); assert.equal(nativeReads, 0); assert.equal(f.sends.length, 0);
  assert.deepEqual(await readFile(f.file), before);
});

test("non-due recovery observes a shortened policy on the next tick without reusing its old interval", async t => {
  const f = await fixture(t); delete f.deps.pollMs;
  await f.patch({ recoverySettings: { settingsSource: "default" }, codexRecovery: { runId: f.record.runId,
    sessionId: f.record.nativeSessionId, state: "watching", checkedAt: new Date(f.deps.now()).toISOString() } });
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults: { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } });
  f.turn({ status: "completed" });
  let reads = 0; const read = f.deps.readCodexTurn; f.deps.readCodexTurn = async (...args) => { reads++; return read(...args); };
  await f.advance(2000); await f.pass(); assert.equal(reads, 0);
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, defaults: { intervalSeconds: 1, maxMinutes: 30, resumeGoal: false } });
  assert.equal((await f.pass()).state, "watching"); assert.equal(reads, 1); assert.equal(f.sends.length, 0);
});

test("an event-triggered recovery still observes a manual interrupt inside the ordinary polling interval", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 180 }, codexRecovery: {
    runId: f.record.runId, sessionId: f.record.nativeSessionId, state: "watching", checkedAt: new Date(f.deps.now()).toISOString() } });
  f.turn({ status: "interrupted", completedAt: f.deps.now() - 1 });
  assert.equal((await f.pass()).code, "codex_interrupted"); assert.equal(f.sends.length, 0);
});

test("ordinary recovery respects the saved polling interval and continuous deadline", async t => {
  const f = await fixture(t); delete f.deps.pollMs;
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 7, maxMinutes: 1 } });
  await f.pass(); assert.equal(f.sends.length, 1);
  await f.advance(3000); await f.failure(); await f.pass(); assert.equal(f.sends.length, 1);
  await f.advance(4000); await f.pass(); assert.equal(f.sends.length, 2);
  await f.advance(53000); await f.failure();
  assert.equal((await f.pass()).code, "codex_retry_limit");
  assert.equal(f.sends.length, 2);
});

test("native failure events cannot bypass a five-minute send interval or the thirty-minute deadline", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 300, maxMinutes: 30 } });
  await f.pass(); assert.equal(f.sends.length, 1);
  const first = (await f.read()).codexRecovery;
  await f.advance(1000); await f.failure();
  for (let event = 0; event < 3; event++) assert.equal((await f.pass()).state, "waiting_for_retry");
  const waiting = (await f.read()).codexRecovery;
  assert.equal(f.sends.length, 1); assert.equal(waiting.attempts, 1);
  assert.equal(Date.parse(waiting.nextAttemptAt), Date.parse(first.lastAttempt.at) + 300000);
  // An early event updated checkedAt, but the ordinary timer must still send at
  // the original deadline instead of adding a second full polling interval.
  delete f.deps.pollMs;
  await f.advance(299000); assert.equal((await f.pass()).state, "waiting_for_turn");
  assert.equal(f.sends.length, 2);
  await f.advance(1500000); await f.failure(); f.deps.pollMs = 0;
  assert.equal((await f.pass()).code, "codex_retry_limit");
  assert.equal(f.sends.length, 2);
  assert.equal((await f.read()).codexRecovery.startedAt, first.startedAt);
});

test("a live CLI interval increase holds the next failure without resetting its episode or receipt", async t => {
  const f = await fixture(t); await f.pass();
  const before = await f.read();
  await configureTerminalRecovery(f.root, { ...f.identity, enabled: true, intervalSeconds: 300, maxMinutes: 30,
    expectedRevision: before.revision, expectedSessionId: before.nativeSessionId, expectedRunId: before.runId,
    requestId: "lengthen-retry-interval" }, f.deps);
  await f.advance(1000); await f.failure();
  assert.equal((await f.pass()).state, "waiting_for_retry");
  const after = await f.read();
  assert.equal(f.sends.length, 1);
  for (const key of ["attempts", "startedAt", "lastAttempt"]) assert.deepEqual(after.codexRecovery[key], before.codexRecovery[key]);
  await f.advance(299000); await f.pass(); assert.equal(f.sends.length, 2);
});

test("explicit HTTP 524 metadata remains blocked by quota, auth, permission and policy refusals", () => {
  for (const info of ["other", { httpConnectionFailed: { httpStatusCode: 524 } }]) {
    assert.equal(classifyCodexFailure(info, "HTTP 524: timeout").recovery, "transient");
    for (const reason of ["insufficient_quota", "authentication failed", "permission denied", "policy violation"])
      assert.equal(classifyCodexFailure(info, `HTTP 524: ${reason}`).recovery, "blocked");
  }
  for (const info of ["badRequest", "contextWindowExceeded", "unauthorized", "usageLimitExceeded"])
    assert.notEqual(classifyCodexFailure(info, "HTTP 524: timeout").recovery, "transient");
});

async function legacyReplayStop(state, message = encrypted) {
  state.deps.readReplayRoute = async () => "ready";
  await state.patch({ runnerCapabilities: ["fresh_session"] });
  state.turn({ failure: classifyCodexFailure("badRequest", message) });
  await state.pass(); assert.deepEqual(state.sends, ["继续"]);
  const replayed = await state.read();
  await state.advance(1000); await state.failure();
  const stoppedAt = new Date(state.deps.now()).toISOString();
  await state.patch({ codexRecovery: { ...replayed.codexRecovery, state: "waiting_for_user",
    code: "codex_replay_recovery_failed", checkedAt: stoppedAt } });
  return { replayed, stoppedAt };
}

test("upgrading a saved CLI replay-failed stop retains the original run, claim, deadline and receipt", async context => {
  for (const message of [mismatch, encrypted]) await context.test(message === mismatch ? "resource" : "encrypted", async nested => {
    const state = await fixture(nested);
    const task = { project: state.record.project, id: "owned", status: "in_progress", assignedAgentId: state.record.agentId,
      attempts: 1, maxAttempts: 1, revision: 3, execution: { agentId: state.record.agentId, attempt: 1 },
      run: { terminalId: state.record.id, runId: state.record.runId } };
    state.tasks([task]);
    const { replayed, stoppedAt } = await legacyReplayStop(state, message);
    const results = await Promise.all([state.pass(), state.pass()]);
    for (const result of results) assert.equal(result.code, "codex_replay_recovery_failed");
    await state.advance(40000); await state.pass();
    const saved = await state.read();
    assert.equal(saved.sessionRecovery, undefined, "A saved user stop needs an explicit rearm, not only new implementation code");
    assert.deepEqual(state.sends, ["继续"]);
    for (const key of ["runId", "agentId", "nativeSessionId", "recoverySettings"]) assert.deepEqual(saved[key], replayed[key]);
    for (const key of ["attempts", "startedAt", "turnId", "claim", "lastAttempt"])
      assert.deepEqual(saved.codexRecovery[key], replayed.codexRecovery[key]);
    assert.equal(saved.codexRecovery.replayStop.at, stoppedAt);
    assert.equal(task.attempts, 1); assert.equal(task.revision, 3);
  });
});

test("temporary history and activity observations cannot erase a migrated CLI replay stop", async context => {
  for (const scenario of ["unavailable", "inProgress", "interrupted"]) await context.test(scenario, async nested => {
    const state = await fixture(nested), { stoppedAt } = await legacyReplayStop(state);
    const readTurn = state.deps.readCodexTurn, turn = await readTurn();
    if (scenario === "unavailable") state.deps.readCodexTurn = async () => { throw new Error("Synthetic history failure"); };
    else state.turn({ status: scenario });
    await state.pass();
    state.deps.readCodexTurn = readTurn; state.turn(turn);
    await state.advance(5000);
    assert.equal((await state.pass()).code, "codex_replay_recovery_failed");
    assert.equal((await state.read()).codexRecovery.replayStop.at, stoppedAt);
    assert.equal((await state.read()).sessionRecovery, undefined); assert.deepEqual(state.sends, ["继续"]);
  });
});

test("only a verified new user turn or an explicit recovery-stage restart rearms saved CLI replay", async context => {
  for (const scenario of ["user-turn", "completed", "off-on"]) await context.test(scenario, async nested => {
    const state = await fixture(nested); await legacyReplayStop(state); await state.pass();
    if (scenario === "completed") { state.turn({ status: "completed" }); await state.pass(); }
    if (scenario === "off-on") {
      for (const enabled of [false, true]) await configureTerminalRecovery(state.root, { ...state.identity, enabled,
        requestId: randomUUID(), expectedRevision: (await state.read()).revision,
        expectedSessionId: state.record.nativeSessionId, expectedRunId: state.record.runId }, state.deps);
      assert.equal((await state.read()).codexRecovery.replayStop, undefined);
      assert.notEqual((await state.read()).codexRecovery.code, "codex_replay_recovery_failed");
      assert.equal((await state.pass()).code, "codex_historical_failure");
      assert.deepEqual(state.sends, ["继续"], "Rearming does not replay the unchanged historical failure");
    }
    await state.advance(4000); await state.failure();
    if (scenario === "off-on") await state.activity({ event: "Stop" });
    assert.equal((await state.pass()).state, "waiting_for_turn");
    assert.deepEqual(state.sends, ["继续", "继续"], "A new stage starts with its own bounded in-place retry");
    const replayed = await state.read(); assert.equal(replayed.sessionRecovery, undefined);
    assert.equal(replayed.codexRecovery.replayStop, undefined);
    await state.advance(4000); await state.failure(); await state.pass();
    const fallback = await state.read(); assert.equal(fallback.sessionRecovery.state, "requested");
    assert.equal(fallback.sessionRecovery.attempts, 1); assert.deepEqual(state.sends, ["继续", "继续"]);
    assert.deepEqual(fallback.codexRecovery.lastAttempt, replayed.codexRecovery.lastAttempt);
    assert.equal(fallback.codexRecovery.startedAt, replayed.codexRecovery.startedAt);
    assert.equal(fallback.runId, state.record.runId);
  });
});

test("saved CLI replay stops protect unknown sends, non-user activity and continuous limits", async context => {
  for (const scenario of ["same-turn", "stop-hook", "other-run", "other-session", "approval", "interrupt", "old-hook", "unknown", "settings-only", "deadline"])
    await context.test(scenario, async nested => {
      const state = await fixture(nested); await legacyReplayStop(state); await state.pass();
      const stoppedTurn = await state.deps.readCodexTurn(), stoppedActivity = await state.readActivity();
      if (scenario === "settings-only") {
        await configureTerminalRecovery(state.root, { ...state.identity, enabled: true, restartOnResourceMismatch: true,
          intervalSeconds: 5, requestId: randomUUID(), expectedRevision: (await state.read()).revision,
          expectedSessionId: state.record.nativeSessionId, expectedRunId: state.record.runId }, state.deps);
      } else {
        await state.advance(scenario === "deadline" ? 64000 : 4000); await state.failure();
        if (scenario === "same-turn") state.turn({ id: stoppedTurn.id });
        if (scenario === "stop-hook") await state.activity({ event: "Stop" });
        if (scenario === "other-run") await state.activity({ runId: randomUUID() });
        if (scenario === "other-session") await state.activity({ sessionId: randomUUID() });
        if (scenario === "approval") await state.activity({ event: "PermissionRequest", phase: "needs_input" });
        if (scenario === "interrupt") await state.activity({ event: "Interrupt", phase: "idle" });
        if (scenario === "old-hook") await state.activity({ updatedAt: stoppedActivity.updatedAt });
        if (scenario === "deadline") await state.patch({ recoverySettings: { ...state.record.recoverySettings, maxMinutes: 1 } });
        if (scenario === "unknown") {
          const saved = await state.read();
          await state.patch({ codexRecovery: { ...saved.codexRecovery, lastAttempt: { ...saved.codexRecovery.lastAttempt, state: "unconfirmed" } } });
          for (const enabled of [false, true]) await configureTerminalRecovery(state.root, { ...state.identity, enabled,
            requestId: randomUUID(), expectedRevision: (await state.read()).revision,
            expectedSessionId: state.record.nativeSessionId, expectedRunId: state.record.runId }, state.deps);
        }
      }
      const result = await state.pass(); await state.pass();
      assert.equal(result.code, scenario === "unknown" ? "codex_delivery_unconfirmed" : scenario === "deadline" ? "codex_retry_limit" : "codex_replay_recovery_failed");
      assert.equal((await state.read()).sessionRecovery, undefined); assert.deepEqual(state.sends, ["继续"]);
      if (scenario === "unknown") assert.equal((await state.read()).codexRecovery.lastAttempt.state, "unconfirmed");
    });
});

test("immediate recoveries send on the detecting pass and share one durable receipt between guards", async t => {
  for (const failure of [
    { error: "rateLimitExceeded", recovery: "transient", tokenRateLimit: true },
    { error: "internalServerError", recovery: "transient", highDemand: true },
  ]) await t.test(failure.highDemand ? "high demand" : "token limit", async t => {
    const f = await fixture(t);
    f.turn({ failure });
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(value => value.state === "waiting_for_turn")); assert.equal(f.sends.length, 1);
    const previous = await f.read();
    await f.advance(4000); await f.failure();
    const nextTurn = randomUUID();
    f.turn({ id: nextTurn });
    await f.patch({ codexRecovery: { ...previous.codexRecovery, turnId: nextTurn,
      activityAt: (await f.readActivity()).updatedAt, nextAttemptAt: new Date(f.deps.now() + 90000).toISOString() } });
    assert.equal((await f.pass()).state, "waiting_for_turn"); assert.equal(f.sends.length, 2, "a legacy wait is accelerated too");
    await f.pass(); assert.equal(f.sends.length, 2, "the accelerated turn still sends only once");
  });
});

test("a compatible CLI route continues once and honors an explicit fresh-session opt-out", async t => {
  for (const message of [mismatch, encrypted]) await t.test(message === mismatch ? "resource" : "encrypted", async t => {
    const f = await fixture(t); f.deps.readReplayRoute = async () => "ready";
    await f.patch({ recoverySettings: { ...f.record.recoverySettings, restartOnResourceMismatch: false } });
    f.turn({ failure: classifyCodexFailure("badRequest", message) });
    const firstResults = await Promise.all([f.pass(), f.pass()]);
    assert.ok(firstResults.every(result => result.state === "waiting_for_turn"));
    assert.deepEqual(f.sends, ["继续"]);
    const saved = await f.read(); assert.equal(saved.nativeSessionId, f.record.nativeSessionId);
    assert.equal(saved.runId, f.record.runId); assert.equal(saved.sessionRecovery, undefined);
    assert.equal(saved.codexRecovery.replayAttempted, true);
    assert.equal(saved.codexRecovery.replayStop, undefined, "An unchanged queued turn is not a new replay-failed user stop");
    await f.advance(4000); await f.failure();
    assert.equal((await f.pass()).code, "codex_replay_recovery_failed");
    await f.pass(); assert.equal(f.sends.length, 1);
    f.turn({ status: "completed" }); await f.pass();
    await f.advance(1000); await f.failure(); await f.pass(); assert.equal(f.sends.length, 2);
  });
});

test("a live window compatibility route preserves recovery without adopting another run or disabled route", async t => {
  for (const scenario of ["switched", "configured", "disabled", "stale-switch", "stale-run", "foreign-window", "foreign-token", "websocket", "stopped"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t), channel = { id: "fixture-live", name: "Fixture", agentType: "codex", protocol: "responses" };
      const upstream = "http://127.0.0.1:1/v1"; // No upstream request is made by route discovery or the synthetic queue.
      await f.patch({ selectedChannelId: channel.id, runnerCapabilities: ["fresh_session", "live_channel"],
        model: "fixture-model", effort: "max", sandbox: "danger-full-access", approvalPolicy: "never",
        channelSwitch: ["disabled", "configured"].includes(scenario) ? undefined : {
          runId: scenario === "stale-switch" ? randomUUID() : f.record.runId, requestedAt: new Date(f.deps.now()).toISOString() },
        recoverySettings: { ...f.record.recoverySettings, intervalSeconds: 1, restartOnResourceMismatch: false } });
      if (scenario === "configured") {
        const serviceId = serviceIdFor(f.root, channel.id), file = settingsPath(f.root, serviceId);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify({ schemaVersion: 1, serviceId, project: f.record.project, revision: 1,
          enabledThreads: [], replayCompatibility: true, token: "a".repeat(64), upstream, channel }));
      }
      let routeReads = 0;
      const relay = await startChannelDiagnostics({ root: f.root, project: f.record.project,
        terminalId: scenario === "foreign-window" ? randomUUID() : f.record.id,
        runId: scenario === "stale-run" ? randomUUID() : f.record.runId, channel, upstream, dynamicRoute: true,
        context: async () => { routeReads++; return { capture: false, route: { upstream, channel,
          authorization: "Bearer fixture", replayCompatibility: true } }; } });
      try {
        const baseUrl = scenario === "foreign-token" ? relay.baseUrl.replace(/\/[a-f0-9]{64}\//, "/" + "0".repeat(64) + "/") : relay.baseUrl;
        await writeFile(path.join(f.record.homeDirectory, "config.toml"), [
          'model_provider = "fixture"', '[model_providers.fixture]', `base_url = ${JSON.stringify(baseUrl)}`,
          `supports_websockets = ${scenario === "websocket"}`, "",
        ].join("\n"));
        if (scenario === "stopped") await relay.close();
        const before = await f.read();
        const ready = ["switched", "configured"].includes(scenario);
        const unavailable = ["stale-run", "websocket", "stopped"].includes(scenario);
        assert.equal(await readReplayCompatibilityRoute(f.root, before.homeDirectory, before), ready ? "ready" : unavailable ? "unavailable" : null);
        if (ready) {
          assert.equal((await readChannelDiagnostics(f.root, { ...f.identity, runId: before.runId })).replayCompatibility, false,
            "the snapshot has not yet observed a request after the switch");
        }
        f.turn({ failure: classifyCodexFailure("other", "Encrypted function output content could not be decrypted or decoded.") });
        const result = await f.pass(); await f.pass();
        assert.equal(result.state, ready ? "waiting_for_turn" : "waiting_for_user");
        if (!ready) assert.equal(result.code, unavailable ? "codex_replay_route_unavailable" : "codex_resource_mismatch");
        assert.deepEqual(f.sends, ready ? ["继续"] : []);
        const saved = await f.read();
        for (const key of ["runId", "nativeSessionId", "model", "effort", "sandbox", "approvalPolicy", "recoverySettings"])
          assert.deepEqual(saved[key], before[key]);
        assert.equal(saved.sessionRecovery, undefined);
        if (ready) {
          await f.advance(4000); await f.failure();
          assert.equal((await f.pass()).code, "codex_replay_recovery_failed");
          assert.deepEqual(f.sends, ["继续"]);
        }
        assert.equal(routeReads, 0, "guard discovery does not resolve credentials or start an upstream request");
      } finally { await relay.close(); }
    });
  }
});

test("external handoff owner prevents automatic replacement after a failed session", async t => {
  const f = await fixture(t);
  f.deps.readReplayRoute = async () => null;
  f.turn({ failure: classifyCodexFailure("badRequest", mismatch) });
  for (const handoffOwner of ["codex-relay", "unsupported", null]) {
    await f.patch({ runnerCapabilities: ["fresh_session"], handoffOwner });
    assert.equal((await f.pass()).code, "external_handoff");
    const saved = await f.read();
    assert.equal(saved.sessionRecovery, undefined);
    assert.equal(saved.codexRecovery.attempts, 0);
    assert.equal(saved.nativeSessionId, f.record.nativeSessionId);
  }
  assert.deepEqual(f.sends, []);
  await f.patch({ handoffOwner: "cli-link" });
  assert.equal((await f.pass()).code, "codex_session_recovery_pending");
});

test("external handoff owner change during turn inspection supersedes the old recovery decision", async t => {
  const f = await fixture(t);
  await f.patch({ runnerCapabilities: ["fresh_session"] });
  const read = f.deps.readCodexTurn;
  f.deps.readCodexTurn = async () => {
    await f.patch({ handoffOwner: "codex-relay" });
    return read();
  };
  f.deps.readReplayRoute = async () => null;
  f.turn({ failure: classifyCodexFailure("badRequest", mismatch) });
  assert.equal((await f.pass()).code, "codex_recovery_superseded");
  assert.equal((await f.read()).sessionRecovery, undefined);
  assert.deepEqual(f.sends, []);
});

test("external handoff owner still permits the configured same-session transient retry", async t => {
  const f = await fixture(t);
  await f.patch({ handoffOwner: "codex-relay", runnerCapabilities: ["fresh_session"] });
  await f.pass(); await f.pass();
  assert.deepEqual(f.sends, ["继续"]);
  assert.equal((await f.read()).sessionRecovery, undefined);
});

test("failed compatible replay hands off once to a fresh session with the original claim and receipts", async t => {
  for (const message of [mismatch, encrypted]) await t.test(message === mismatch ? "resource" : "encrypted", async t => {
    const f = await fixture(t); f.deps.readReplayRoute = async () => "ready";
    await f.patch({ runnerCapabilities: ["fresh_session"] });
    const task = { project: f.record.project, id: "owned", status: "in_progress", assignedAgentId: f.record.agentId,
      attempts: 1, maxAttempts: 1, revision: 3, execution: { agentId: f.record.agentId, attempt: 1 },
      run: { terminalId: f.record.id, runId: f.record.runId } };
    f.tasks([task]);
    f.turn({ failure: classifyCodexFailure("badRequest", message) });
    await Promise.all([f.pass(), f.pass()]);
    const replayed = await f.read();
    assert.deepEqual(f.sends, ["继续"]);
    assert.equal((await f.pass()).state, "waiting_for_turn", "the same failed turn cannot trigger a handoff");
    await f.advance(1000); await f.failure();
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(value => value.code === "codex_session_recovery_pending"));
    const saved = await f.read();
    assert.deepEqual(f.sends, ["继续"], "the second failure must not receive another in-place retry");
    assert.equal(saved.sessionRecovery.state, "requested");
    assert.equal(saved.sessionRecovery.fromSessionId, f.record.nativeSessionId);
    assert.deepEqual(saved.sessionRecovery.sourceSessionIds, [f.record.nativeSessionId]);
    assert.deepEqual(saved.sessionRecovery.claim, { id: task.id, attempts: 1 });
    assert.equal(saved.sessionRecovery.attempts, 1);
    for (const key of ["runId", "agentId", "cwd", "homeDirectory", "nativeSessionId", "recoverySettings"])
      assert.deepEqual(saved[key], replayed[key]);
    assert.deepEqual(saved.codexRecovery.lastAttempt, replayed.codexRecovery.lastAttempt);
    assert.equal(saved.codexRecovery.startedAt, replayed.codexRecovery.startedAt);
    assert.equal(saved.codexRecovery.attempts, 2);
    assert.equal(task.attempts, 1); assert.equal(task.revision, 3);
    await f.pass(); assert.equal((await f.read()).sessionRecovery.requestId, saved.sessionRecovery.requestId);
  });
});

test("fresh-session fallback after compatible replay retains delivery, stop and retry limits", async t => {
  for (const scenario of ["uncertain", "old-runner", "route-unavailable", "interrupt", "approval", "deadline", "session-limit"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t); f.deps.readReplayRoute = async () => "ready";
      await f.patch({ runnerCapabilities: ["fresh_session"] });
      f.turn({ failure: classifyCodexFailure("badRequest", mismatch) });
      if (scenario === "uncertain") f.deps.queueCodexMessage = async () => { f.sends.push("继续"); return { state: "unconfirmed" }; };
      await f.pass(); await f.advance(1000); await f.failure();
      if (scenario === "old-runner") await f.patch({ runnerCapabilities: [] });
      if (scenario === "route-unavailable") f.deps.readReplayRoute = async () => "unavailable";
      if (scenario === "interrupt") await f.activity({ event: "Interrupt", phase: "idle" });
      if (scenario === "approval") await f.activity({ event: "PermissionRequest", phase: "needs_input" });
      if (scenario === "deadline") {
        await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 } });
        await f.advance(60000);
      }
      if (scenario === "session-limit") await f.patch({ sessionRecovery: { state: "continued", attempts: 2 } });
      const result = await f.pass(); await f.pass();
      assert.equal(result.code, { uncertain: "codex_delivery_unconfirmed", "old-runner": "codex_restart_requires_runner_update",
        "route-unavailable": "codex_replay_route_unavailable", interrupt: "codex_new_activity", approval: "codex_new_activity",
        deadline: "codex_retry_limit", "session-limit": "codex_session_recovery_limit" }[scenario]);
      assert.deepEqual(f.sends, ["继续"]);
      assert.notEqual((await f.read()).sessionRecovery?.state, "requested");
    });
  }
});

test("CLI replay waits for the route, rechecks before sending and preserves uncertain delivery", async t => {
  for (const scenario of ["unavailable", "changes", "uncertain", "interrupt", "approval"]) await t.test(scenario, async t => {
    const f = await fixture(t); f.turn({ failure: classifyCodexFailure("badRequest", encrypted) });
    let checks = 0; f.deps.readReplayRoute = async () => scenario === "unavailable" || scenario === "changes" && ++checks > 1 ? "unavailable" : "ready";
    if (scenario === "uncertain") f.deps.queueCodexMessage = async () => { f.sends.push("继续"); return { state: "unconfirmed" }; };
    if (scenario === "interrupt") f.turn({ status: "interrupted", completedAt: f.epoch + 10000 });
    if (scenario === "approval") await f.activity({ phase: "needs_input" });
    const result = await f.pass(); await f.pass();
    assert.equal(f.sends.length, scenario === "uncertain" ? 1 : 0);
    if (["unavailable", "changes"].includes(scenario)) assert.equal(result.code, "codex_replay_route_unavailable");
    if (scenario === "uncertain") assert.equal(result.code, "codex_delivery_unconfirmed");
    assert.equal((await f.read()).sessionRecovery, undefined);
  });
});

test("explicitly rearming CLI replay preserves the old send receipt and allows a new failure episode", async t => {
  const f = await fixture(t); f.deps.readReplayRoute = async () => "ready";
  f.turn({ failure: classifyCodexFailure("badRequest", encrypted) }); await f.pass();
  const first = await f.read();
  const configure = async enabled => configureTerminalRecovery(f.root, { ...f.identity, enabled,
    requestId: randomUUID(), expectedRevision: (await f.read()).revision,
    expectedSessionId: f.record.nativeSessionId, expectedRunId: f.record.runId }, f.deps);
  await configure(false); await configure(true);
  assert.deepEqual((await f.read()).codexRecovery.lastAttempt, first.codexRecovery.lastAttempt);
  await f.pass(); assert.equal(f.sends.length, 1);
  await f.advance(1000); await f.failure(); await f.pass(); assert.equal(f.sends.length, 2);
});

test("upstream retry then encrypted failure switches to one fresh session and retains the owned attempt", async t => {
  for (const message of [encrypted, invalidEncrypted]) await t.test(message === encrypted ? "verification" : "code", async t => {
    const f = await fixture(t);
    await f.patch({ runnerCapabilities: ["fresh_session"] });
    f.turn({ failure: classifyCodexFailure("badRequest", upstreamRejected) });
    await Promise.all([f.pass(), f.pass()]);
    assert.deepEqual(f.sends, ["继续"]);
    await f.advance(1000); await f.failure();
    f.turn({ failure: classifyCodexFailure("badRequest", message) });
    assert.equal((await f.pass()).code, "codex_session_recovery_pending");
    const saved = await f.read();
    assert.equal(saved.sessionRecovery.state, "requested");
    assert.equal(saved.sessionRecovery.fromSessionId, f.record.nativeSessionId);
    assert.equal(saved.runId, f.record.runId);
    assert.equal(saved.agentId, f.record.agentId);
    assert.equal(saved.cwd, f.record.cwd);
    assert.equal(saved.sessionRecovery.attempts, 1);
    await f.pass();
    assert.deepEqual(f.sends, ["继续"], "never queue Continue for the encrypted turn");
    assert.equal((await f.read()).sessionRecovery.requestId, saved.sessionRecovery.requestId);
  });
});

test("incomplete streams send once per failed turn beyond the old retry budget and accelerate legacy waits", async t => {
  const f = await fixture(t);
  await f.patch({ codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId,
    attempts: 46, startedAt: new Date(f.epoch).toISOString() } });
  for (const message of [networkDecode, incomplete, networkSend]) {
    f.turn({ failure: classifyCodexFailure("other", message) });
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(value => value.state === "waiting_for_turn"));
    const current = await f.read();
    assert.equal(current.codexRecovery.attempts, 46 + f.sends.length);
    assert.equal(current.codexRecovery.startedAt, new Date(f.epoch).toISOString());
    assert.equal(current.codexRecovery.lastAttempt.state, "queued");
    await f.advance(4000); await f.failure();
  }
  assert.equal(f.sends.length, 3);
  const current = await f.read(), nextTurn = randomUUID();
  f.turn({ id: nextTurn });
  await f.patch({ codexRecovery: { ...current.codexRecovery, turnId: nextTurn,
    activityAt: (await f.readActivity()).updatedAt, nextAttemptAt: new Date(f.deps.now() + 90000).toISOString() } });
  assert.equal((await f.pass()).state, "waiting_for_turn"); assert.equal(f.sends.length, 4);
  await f.pass(); assert.equal(f.sends.length, 4);
});

test("discovery before fresh-chat pickup preserves the continuous retry deadline", async t => {
  const f = await fixture(t), nextId = randomUUID(), startedAt = new Date(f.deps.now()).toISOString();
  await f.patch({ nativeSessionId: nextId,
    recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 },
    codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId, startedAt, attempts: 2 },
    sessionRecovery: { state: "ready", fromSessionId: f.record.nativeSessionId, toSessionId: nextId, deadlineAt: f.deps.now() + 120000 } });
  assert.equal((await f.pass()).state, "waiting_for_session");
  assert.equal((await f.read()).codexRecovery.startedAt, startedAt);
  await f.advance(61000);
  const current = await f.read();
  await f.patch({ sessionRecovery: { ...current.sessionRecovery, state: "continued", contextReadAt: new Date(f.deps.now()).toISOString() } });
  await f.activity({ sessionId: nextId }); await f.failure();
  f.turn({ failure: { error: "rateLimitExceeded", recovery: "transient", tokenRateLimit: true } });
  assert.equal((await f.pass()).code, "codex_retry_limit"); assert.equal(f.sends.length, 0);
  assert.equal((await f.read()).codexRecovery.startedAt, startedAt);
  f.turn({ status: "completed" }); assert.equal((await f.pass()).state, "watching");
  await f.advance(4000); await f.failure();
  assert.equal((await f.pass()).state, "waiting_for_turn"); assert.equal(f.sends.length, 1);
});

test("two Azure replacements retain original constraints, intermediate progress and history pagination", async t => {
  const f = await fixture(t), original = f.record.nativeSessionId, middle = randomUUID(), fresh = randomUUID();
  f.turn({ failure: { error: "azureResourceMismatch", recovery: "new_session" } });
  await f.patch({ runnerCapabilities: ["fresh_session"], recoverySettings: { ...f.record.recoverySettings, restartOnResourceMismatch: true } });
  await f.pass();
  let record = await f.read();
  await f.patch({ nativeSessionId: middle, sessionRecovery: { ...record.sessionRecovery, state: "continued", toSessionId: middle } });
  await f.activity({ sessionId: middle }); await f.advance(4000); await f.failure();
  await f.pass(); record = await f.read();
  assert.deepEqual(record.sessionRecovery.sourceSessionIds, [original, middle]);
  await f.patch({ nativeSessionId: fresh, sessionRecovery: { ...record.sessionRecovery, state: "ready", toSessionId: fresh } });
  const ownedHome = path.join(f.record.installationRoot, "homes", "terminals", f.record.id);
  await f.patch({ homeDirectory: ownedHome });
  const folder = path.join(ownedHome, "sessions"); await mkdir(folder, { recursive: true });
  for (const [id, messages] of [[original, ["Original constraint: never publish.", ...Array.from({ length: 25 }, (_, i) => "Original progress " + i)]],
    [middle, ["Continue in a fresh chat.", "Intermediate progress: completed the patch."]]]) {
    await writeFile(path.join(folder, `rollout-${id}.jsonl`), [
      { type: "session_meta", payload: { id, source: "cli", cwd: f.record.cwd } },
      ...messages.map((text, i) => ({ type: "response_item", payload: { type: "message", role: i ? "assistant" : "user", content: [{ type: "input_text", text }] } })),
      { type: "response_item", payload: { type: "function_call_output", output: "PRIVATE_TOOL_OUTPUT" } },
      { type: "response_item", payload: { type: "reasoning", text: "PRIVATE_REASONING" } },
    ].map(x => JSON.stringify(x)).join("\n") + "\n");
  }
  record = await f.read();
  const context = await readSessionHandoff(f.root, record);
  assert.equal(context.compact, true);
  assert.match(JSON.stringify(context.messages), /Original constraint: never publish/);
  assert.match(JSON.stringify(context.messages), /Intermediate progress: completed the patch/);
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_TOOL_OUTPUT|PRIVATE_REASONING/);
  assert.equal(context.sources.length, 2); assert.equal(context.sources[0].sourceSessionId, original);
  assert.ok(context.sources[0].nextBefore > 0); assert.equal(context.earlierHistoryAvailable, true);
  const earlier = await readSessionHandoff(f.root, record, { sourceSessionId: original, before: context.sources[0].nextBefore });
  assert.equal(earlier.sources.length, 1); assert.equal(earlier.nextBefore, null);
  assert.ok(earlier.messages.every(x => x.sourceSessionId === original));
  await assert.rejects(readSessionHandoff(f.root, record, { sourceSessionId: randomUUID() }), { code: "recovery_context_unavailable" });
});

test("repeated fresh chats keep a bounded overview and every full-history source addressable", async t => {
  const f = await fixture(t), ids = Array.from({ length: 12 }, () => randomUUID());
  const record = { ...f.record, launchTaskId: "retained-task", sessionRecovery: { fromSessionId: ids.at(-1), sourceSessionIds: ids } };
  const calls = [];
  const deps = { inspectSession: async (_record, id) => ({ state: "saved", id }),
    readPreview: async (session, _type, before) => {
      calls.push(session.id);
      return { messages: [{ index: before === 1 ? 0 : 99, role: before === 1 ? "user" : "assistant",
        text: (before === 1 ? "original-constraint:" : "latest-progress:") + session.id + ":" + "x".repeat(12000), truncated: false }], nextBefore: before === 1 ? null : 80 };
    }, getTask: async () => ({ id: "retained-task", status: "in_progress", attempts: 2,
      goal: "g".repeat(15000), checkpoint: "c".repeat(15000), nextAction: "n".repeat(15000) }) };
  const overview = await readSessionHandoff(f.root, record, deps);
  assert.ok(JSON.stringify(overview).length < 14000);
  assert.equal(overview.task.attempts, 2);
  assert.deepEqual(overview.sources.map(source => source.sourceSessionId), ids);
  assert.match(overview.messages[0].text, /original-constraint/);
  assert.ok(overview.messages.some(message => message.sourceSessionId === ids.at(-1)));
  assert.equal(overview.messages[0].truncated, true);
  const full = await readSessionHandoff(f.root, record, { ...deps, sourceSessionId: ids[4] });
  assert.equal(full.compact, false);
  assert.equal(full.task.goal.length, 15000);
  assert.ok(full.messages.some(message => message.text.length > 12000));
  assert.ok(calls.includes(ids[4]));
});

test("Azure restart defaults on for an enabled Codex guard and keeps an explicit opt-out", async t => {
  const f = await fixture(t);
  f.turn({ failure: { error: "azureResourceMismatch", recovery: "new_session" } });
  assert.equal((await f.pass()).code, "codex_restart_requires_runner_update");
  await f.patch({ recoverySettings: { ...(await f.read()).recoverySettings, restartOnResourceMismatch: false } });
  assert.equal((await f.pass()).code, "codex_resource_mismatch");
  await f.patch({ recoverySettings: { ...(await f.read()).recoverySettings, restartOnResourceMismatch: true } });
  await f.patch({ runnerCapabilities: ["fresh_session"] });
  assert.equal((await f.pass()).code, "codex_session_recovery_pending");
  const request = (await f.read()).sessionRecovery;
  assert.equal(request.state, "requested"); assert.equal(request.fromSessionId, f.record.nativeSessionId); assert.equal(f.sends.length, 0);
  await f.advance(120000);
  assert.equal((await f.pass()).code, "codex_session_recovery_timeout");
  assert.equal((await f.read()).sessionRecovery.state, "failed"); assert.equal(f.sends.length, 0);
});

test("failed session recovery can be explicitly rearmed while its history and old failure stay inert", async t => {
  const f = await fixture(t), failedRequest = randomUUID();
  await f.patch({ runnerCapabilities: ["fresh_session"],
    recoverySettings: { ...f.record.recoverySettings, restartOnResourceMismatch: true },
    sessionRecovery: { state: "failed", requestId: failedRequest, fromSessionId: f.record.nativeSessionId,
      code: "codex_session_recovery_timeout", attempts: 2 } });
  const input = { ...f.identity, expectedRunId: f.record.runId, expectedSessionId: f.record.nativeSessionId };
  assert.equal((await f.pass()).code, "codex_session_recovery_timeout");
  await configureTerminalRecovery(f.root, { ...input, requestId: "disable-failed", expectedRevision: (await f.read()).revision, enabled: false }, f.deps);
  await configureTerminalRecovery(f.root, { ...input, requestId: "rearm-failed", expectedRevision: (await f.read()).revision, enabled: true }, f.deps);
  const saved = await f.read();
  assert.equal(saved.sessionRecovery, undefined);
  assert.ok(saved.history.some(event => event.event === "session_recovery_rearmed" && event.requestId === failedRequest && event.attempts === 2));
  f.turn({ failure: { error: "azureResourceMismatch", recovery: "new_session" } });
  assert.equal((await f.pass()).code, "codex_historical_failure");
  await f.advance(4000); await f.failure();
  assert.equal((await f.pass()).code, "codex_session_recovery_pending");
  assert.equal((await f.read()).sessionRecovery.attempts, 1); assert.equal(f.sends.length, 0);
});

test("Codex inbox respects lifecycle changes before reserving a send", async t => {
  for (const event of ["Interrupt", "PermissionRequest", "SessionEnd", "process_exit", "activity_unavailable"]) {
    await t.test(event, async t => {
      const f = await fixture(t);
      f.turn({ status: "inProgress" });
      const message = await sendMessage(f.root, { project: f.record.project, fromAgentId: "test-controller", toAgentId: f.record.agentId, body: "Synthetic pending work" });
      let reads = 0, sends = 0;
      const deps = { ...f.deps, readActivity: async () => {
        if (++reads > 1) return event === "activity_unavailable" ? null : f.readActivity();
        const previous = await f.readActivity();
        // The initial observation completed before the hook/process changed.
        if (event === "process_exit") f.stop();
        else if (event !== "activity_unavailable") await f.observe(event);
        return previous;
      }, queueCodexMessage: async () => { sends++; return { state: "queued" }; } };
      const result = await deliverCodexInbox(f.root, f.identity, deps);
      assert.equal(result.state, event === "process_exit" ? "inactive" : "held");
      assert.equal(sends, 0);
      const stored = await f.read();
      assert.equal(stored.codexInbox, undefined, "unsent work must not acquire a delivery receipt");
      assert.equal(stored.autoReceive, true, "a user stop does not rewrite the saved preference");
      assert.equal(stored.revision, 1);
      assert.equal((await readMessages(f.root, { project: f.record.project, messageIds: [message.id] }))[0].status, "unread");
    });
  }
});

test("Codex inbox releases the activity lock before queue I/O and never replays an uncertain send", async t => {
  for (const event of ["Interrupt", "PermissionRequest"]) await t.test(event, async t => {
    const f = await fixture(t);
    f.turn({ status: "inProgress" });
    const message = await sendMessage(f.root, { project: f.record.project, fromAgentId: "test-controller", toAgentId: f.record.agentId, body: "Synthetic pending work" });
    let sends = 0;
    const deps = { ...f.deps, queueCodexMessage: async () => {
      sends++;
      assert.equal((await f.read()).codexInbox.deliveries[`message:${message.id}`], "unconfirmed");
      await f.observe(event);
      throw new Error("queue result unavailable");
    } };
    assert.equal((await deliverCodexInbox(f.root, f.identity, deps)).state, "unconfirmed");
    assert.equal((await f.readActivity()).event, event, "the hook remains writable while queue I/O is pending");
    assert.equal((await deliverCodexInbox(f.root, f.identity, deps)).state, "held");
    await f.observe("UserPromptSubmit");
    assert.equal((await deliverCodexInbox(f.root, f.identity, deps)).state, "idle");
    assert.equal(sends, 1);
    assert.equal((await f.read()).codexInbox.deliveries[`message:${message.id}`], "unconfirmed");
  });
});

test("Codex inbox does not retry failed, interrupted or unreadable native turns with recovery disabled", async t => {
  for (const state of ["failed", "interrupted", "unavailable"]) await t.test(state, async t => {
    const f = await fixture(t);
    await f.patch({ recover: false });
    f.turn({ status: state, failure: { error: "other", recovery: "unknown" } });
    const message = await sendMessage(f.root, { project: f.record.project, fromAgentId: "test-controller", toAgentId: f.record.agentId, body: "Synthetic unclaimed work" });
    let sends = 0;
    const deps = { ...f.deps,
      ...(state === "unavailable" ? { readCodexTurn: async () => { throw new Error("PRIVATE history unavailable"); } } : {}),
      queueCodexMessage: async () => { sends++; return { state: "queued" }; } };
    const before = await readFile(f.file, "utf8");
    assert.deepEqual(await deliverCodexInbox(f.root, f.identity, deps), { state: "held" });
    assert.equal(sends, 0);
    assert.equal(await readFile(f.file, "utf8"), before, "holding mail changes no run, preferences or delivery receipts");
    assert.equal((await readMessages(f.root, { project: f.record.project, messageIds: [message.id] }))[0].status, "unread");
    if (state === "failed") {
      f.turn({ id: randomUUID(), status: "inProgress" });
      await f.observe("UserPromptSubmit");
      assert.equal((await deliverCodexInbox(f.root, f.identity, deps)).state, "queued");
      assert.equal(sends, 1, "a new native turn can receive the preserved mail");
    }
  });
});

test("Codex inbox rechecks interruption after reading native metadata", async t => {
  const f = await fixture(t);
  await sendMessage(f.root, { project: f.record.project, fromAgentId: "test-controller", toAgentId: f.record.agentId, body: "Synthetic pending work" });
  const result = await deliverCodexInbox(f.root, f.identity, { ...f.deps,
    readCodexTurn: async () => { await f.observe("Interrupt"); return { id: randomUUID(), status: "completed" }; },
    queueCodexMessage: async () => assert.fail("a stop during metadata I/O cannot queue a turn") });
  assert.equal(result.state, "held");
  assert.equal((await f.read()).codexInbox, undefined);
});

test("high demand survives hours of contention with immediate single delivery and stops on success", async t => {
  const f = await fixture(t);
  f.turn({ failure: { error: "internalServerError", recovery: "transient", highDemand: true } });
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (attempt > 1) { await f.advance(3600000); await f.failure(); }
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(value => value.state === "waiting_for_turn")); assert.equal(f.sends.length, attempt);
    await f.pass(); assert.equal(f.sends.length, attempt);
    assert.equal((await f.read()).codexRecovery.attempts, attempt);
  }
  f.turn({ id: randomUUID(), status: "inProgress" }); await f.advance(15000);
  assert.equal((await f.pass()).state, "running"); assert.equal(f.sends.length, 4);
  f.turn({ status: "completed" });
  assert.equal((await f.pass()).state, "watching");
  assert.equal((await f.read()).codexRecovery.attempts, 0);
  assert.equal(f.sends.length, 4);
});

test("all ordinary temporary failures send once per turn without backoff or an attempt cap", async t => {
  const f = await fixture(t);
  await Promise.all([f.pass(), f.pass()]); assert.equal(f.sends.length, 1);
  assert.equal((await f.read()).codexRecovery.lastAttempt.state, "queued");
  await f.advance(61000); assert.equal((await f.pass()).code, "codex_no_new_turn"); assert.equal(f.sends.length, 1);
  for (const [i, failure] of [classifyCodexFailure("internalServerError"),
    classifyCodexFailure({ responseStreamDisconnected: { httpStatusCode: null } }),
    classifyCodexFailure({ httpConnectionFailed: { httpStatusCode: 524 } }),
    classifyCodexFailure("other", "unexpected status 524: PRIVATE timeout")].entries()) {
    await f.advance(1000); await f.failure(); f.turn({ failure });
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(result => result.attempts === i + 2));
    assert.equal(f.sends.length, i + 2);
  }
  assert.deepEqual(f.sends, Array(5).fill("继续")); assert.equal((await f.read()).recover, true);
  assert.doesNotMatch(JSON.stringify(await f.read()), /PRIVATE/);
  f.turn({ status: "completed" }); await f.pass();
  await f.advance(5000); await f.failure(); assert.equal((await f.pass()).attempts, 1, "only a completed turn starts a fresh episode");
});

test("manual interruption preserves the preference and a later user turn remains protected", async t => {
  const f = await fixture(t);
  f.turn({ status: "interrupted" }); await f.activity({ event: "Interrupt", phase: "idle" });
  assert.equal((await f.pass()).code, "codex_interrupted"); assert.equal((await f.read()).recover, true);
  assert.equal((await deliverCodexInbox(f.root, f.identity, f.deps)).state, "held");
  await f.advance(10000); f.turn({ id: randomUUID(), status: "inProgress" }); await f.activity({ event: "UserPromptSubmit", phase: "working" });
  assert.equal((await f.pass()).state, "running");
  await f.failure(); assert.equal((await f.pass()).state, "waiting_for_turn");
});

test("unfinished interrupted metadata with this turn's working hook does not claim a user stop", async t => {
  const f = await fixture(t);
  await f.pass(); await f.advance(30000); await f.pass();
  const queued = (await f.read()).codexRecovery.lastAttempt;
  const start = f.epoch + 45000;
  f.turn({ id: randomUUID(), status: "interrupted", startedAt: start, completedAt: null, failure: null });
  await f.activity({ event: "UserPromptSubmit", phase: "working", updatedAt: new Date(start).toISOString() });
  assert.equal((await f.pass()).state, "running");
  assert.equal(f.sends.length, 1);
  assert.deepEqual((await f.read()).codexRecovery.lastAttempt, queued);
  assert.equal((await f.read()).codexRecovery.attempts, 1);
  await f.advance(5000); await f.failure();
  f.turn({ failure: { error: "serverOverloaded", recovery: "transient" } });
  assert.equal((await f.pass()).state, "waiting_for_turn");
  assert.equal((await f.read()).codexRecovery.attempts, 2);
});

test("unfinished metadata never overrides a stop, approval wait or missing current hook evidence", async t => {
  for (const scenario of ["interrupt", "permission", "ended", "stale", "future", "foreign-session", "foreign-run", "foreign-source", "dead"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      f.turn({ status: "interrupted", startedAt: f.epoch + 5000, completedAt: null, failure: null });
      if (scenario === "interrupt") await f.activity({ phase: "idle", event: "Interrupt" });
      if (scenario === "permission") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
      if (scenario === "ended") f.turn({ completedAt: f.epoch + 10000 });
      if (scenario === "stale") await f.activity({ updatedAt: new Date(f.epoch + 4999).toISOString() });
      if (scenario === "future") await f.activity({ updatedAt: new Date(f.epoch + 16000).toISOString() });
      if (scenario === "foreign-session") await f.activity({ sessionId: randomUUID() });
      if (scenario === "foreign-run") await f.activity({ runId: randomUUID() });
      if (scenario === "foreign-source") f.deps.readActivity = async () => ({ ...await f.readActivity(), source: "claude_hook" });
      if (scenario === "dead") f.stop();
      const result = await f.pass();
      assert.equal(result.state, ["interrupt", "permission", "ended"].includes(scenario) ? "waiting_for_user" : "unavailable");
      assert.equal(f.sends.length, 0);
      assert.equal((await f.read()).recover, true);
      assert.equal((await f.read()).codexRecovery.attempts, 0);
    });
  }
});

test("auth, quota, user input, new activity, historical failures and dead processes never send", async t => {
  for (const scenario of ["auth", "quota", "permission", "new-activity", "historical", "dead", "unreadable"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      if (["auth", "quota"].includes(scenario)) f.turn({ failure: classifyCodexFailure({ auth: "unauthorized", quota: "usageLimitExceeded" }[scenario]) });
      if (scenario === "permission") await f.activity({ event: "PermissionRequest", phase: "needs_input" });
      if (scenario === "new-activity") await f.activity({ updatedAt: new Date(f.epoch + 14000).toISOString() });
      if (scenario === "historical") await f.patch({ recoverySettings: { enabledAt: new Date(f.epoch + 14000).toISOString() } });
      if (scenario === "dead") f.stop();
      if (scenario === "unreadable") f.deps.readCodexTurn = async () => { throw new Error("PRIVATE"); };
      await f.pass(); await f.advance(150000); await f.pass();
      assert.equal(f.sends.length, 0); assert.doesNotMatch(JSON.stringify(await f.read()), /PRIVATE/);
    });
  }
});

test("moved claims, user activity and a newer native turn cancel a pending recovery", async t => {
  for (const scenario of ["claim", "activity", "native-turn", "opt-out"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      const task = { project: f.record.project, id: "owned", status: "in_progress", assignedAgentId: f.record.agentId, attempts: 1,
        execution: { agentId: f.record.agentId, attempt: 1 }, run: { terminalId: f.record.id, runId: f.record.runId } };
      f.tasks([task]);
      await seedLegacyWait(f, { claim: { id: task.id, attempts: task.attempts } });
      await f.advance(30000);
      if (scenario === "claim") f.tasks([{ ...task, status: "completed" }]);
      if (scenario === "activity") await f.activity({ event: "UserPromptSubmit", updatedAt: new Date(f.epoch + 45000).toISOString() });
      if (scenario === "native-turn") f.turn({ id: randomUUID(), status: "inProgress" });
      if (scenario === "opt-out") await f.patch({ recover: false });
      await f.pass(); assert.equal(f.sends.length, 0);
    });
  }
});

test("uncertain native queue delivery is never automatically repeated", async t => {
  const f = await fixture(t);
  f.deps.queueCodexMessage = async () => { f.sends.push("uncertain"); throw new Error("PRIVATE"); };
  await f.pass(); await f.advance(30000);
  assert.equal((await f.pass()).code, "codex_delivery_unconfirmed");
  await f.advance(100000); await f.pass(); await f.failure(); await f.pass();
  assert.equal(f.sends.length, 1); assert.doesNotMatch(JSON.stringify(await f.read()), /PRIVATE/);
});

test("a distinct completed turn only resolves delivery uncertainty with the exact client receipt", async t => {
  const f = await fixture(t), send = f.deps.queueCodexMessage;
  f.deps.queueCodexMessage = async () => { f.sends.push("uncertain"); return { state: "unconfirmed" }; };
  await f.pass(); await f.advance(30000); await f.pass();
  f.turn({ status: "completed" });
  assert.equal((await f.pass()).code, "codex_delivery_unconfirmed", "the attempted turn itself cannot clear an uncertain send");
  f.turn({ id: randomUUID(), status: "inProgress" });
  await f.pass();
  assert.equal((await f.read()).codexRecovery.lastAttempt.state, "unconfirmed");
  f.turn({ status: "completed" });
  assert.equal((await f.pass()).code, "codex_delivery_unconfirmed", "a later completed turn does not identify the uncertain send");
  f.deps.readCodexReceipt = async (_record, attempt) => ({ state: "received", clientUserMessageId: attempt.clientUserMessageId,
    turnId: (await f.deps.readCodexTurn()).id, itemId: randomUUID() });
  assert.equal((await f.pass()).state, "watching");
  assert.equal((await f.read()).codexRecovery.lastAttempt, null);
  f.deps.queueCodexMessage = send;
  await f.advance(5000); await f.failure();
  assert.equal((await f.pass()).attempts, 1);
  await f.advance(30000); await f.pass();
  assert.equal(f.sends.length, 2);
  assert.equal((await f.read()).codexRecovery.lastAttempt.state, "queued");
});

test("a lost reply is reconciled by client ID before a later transient failure is retried", async t => {
  const f = await fixture(t), send = f.deps.queueCodexMessage;
  f.deps.queueCodexMessage = async (_record) => {
    const reserved = (await f.read()).codexRecovery.lastAttempt;
    assert.match(reserved.clientUserMessageId, /^[0-9a-f-]{36}$/);
    f.sends.push("lost reply"); return { state: "unconfirmed" };
  };
  await f.pass();
  const old = (await f.read()).codexRecovery.lastAttempt;
  await f.advance(5000); await f.failure();
  f.deps.readCodexReceipt = async (_record, attempt) => {
    assert.equal(attempt.clientUserMessageId, old.clientUserMessageId);
    const release = await acquireDirectoryLock(path.join(f.root, ".runtime", "terminals", f.record.project, ".lock"), { waitMs: 0 });
    await release();
    return { state: "received", clientUserMessageId: attempt.clientUserMessageId, turnId: (await f.deps.readCodexTurn()).id, itemId: randomUUID() };
  };
  f.deps.queueCodexMessage = send;
  await f.pass();
  assert.deepEqual(f.sends, ["lost reply", "继续"]);
  assert.equal((await f.read()).codexRecovery.attempts, 2);
  assert.notEqual((await f.read()).codexRecovery.lastAttempt.clientUserMessageId, old.clientUserMessageId);
});

test("pending, missing, wrong-client and legacy unknown receipts cannot cause duplicate retries", async t => {
  for (const scenario of ["pending", "missing", "wrong-client", "legacy"]) await t.test(scenario, async t => {
    const f = await fixture(t);
    f.deps.queueCodexMessage = async () => { f.sends.push("lost reply"); return { state: "unconfirmed" }; };
    await f.pass(); await f.advance(5000); await f.failure();
    if (scenario === "legacy") {
      const r = await f.read(); delete r.codexRecovery.lastAttempt.clientUserMessageId; await f.patch(r);
    }
    f.deps.readCodexReceipt = async (_record, attempt) => scenario === "pending"
      ? { state: "pending", clientUserMessageId: attempt.clientUserMessageId, queueId: randomUUID() }
      : scenario === "wrong-client" ? { state: "received", clientUserMessageId: randomUUID(), turnId: randomUUID(), itemId: randomUUID() }
        : { state: "unconfirmed" };
    const result = await f.pass();
    assert.equal(result.code, scenario === "pending" ? "codex_queue_pending" : "codex_delivery_unconfirmed");
    await f.advance(100000); await f.pass(); assert.equal(f.sends.length, 1);
    assert.equal((await f.read()).codexRecovery.lastAttempt.state, "unconfirmed");
  });
});

test("receipt reconciliation retains stop, permission, identity, claim and deadline gates", async t => {
  for (const scenario of ["interrupt", "permission", "disable", "new-run", "deadline", "claim"]) await t.test(scenario, async t => {
    const f = await fixture(t);
    f.deps.queueCodexMessage = async () => { f.sends.push("lost reply"); return { state: "unconfirmed" }; };
    await f.pass(); await f.advance(5000); await f.failure();
    f.deps.readCodexReceipt = async (_record, attempt) => {
      if (scenario === "interrupt") await f.observe("Interrupt");
      if (scenario === "permission") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
      if (scenario === "disable") await f.patch({ recover: false });
      if (scenario === "new-run") await f.patch({ runId: randomUUID() });
      if (scenario === "deadline") await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 } });
      if (scenario === "claim") f.deps.listTasks = async () => { throw new Error("claim unavailable"); };
      return { state: "received", clientUserMessageId: attempt.clientUserMessageId, turnId: randomUUID(), itemId: randomUUID() };
    };
    await f.pass(); assert.equal(f.sends.length, 1);
  });
});

test("a confirmed pre-send failure can retry without treating it as unknown delivery", async t => {
  const f = await fixture(t), send = f.deps.queueCodexMessage;
  f.deps.queueCodexMessage = async () => ({ state: "not_sent", code: "codex_queue_pending" });
  assert.equal((await f.pass()).state, "waiting_for_retry");
  assert.equal((await f.read()).codexRecovery.lastAttempt.state, "not_sent");
  f.deps.queueCodexMessage = send; await f.advance(1000); await f.pass();
  assert.deepEqual(f.sends, ["继续"]); assert.equal((await f.read()).codexRecovery.attempts, 1);
});

test("recovery native I/O leaves the project lock available to another window's lease", async t => {
  const f = await fixture(t);
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "exceeded token rate limit") });
  const lock = path.join(f.root, ".runtime", "terminals", f.record.project, ".lock");
  const read = f.deps.readCodexTurn, queue = f.deps.queueCodexMessage;
  let reads = 0, sends = 0;
  f.deps.readCodexTurn = async () => {
    const release = await acquireDirectoryLock(lock, { waitMs: 0 });
    await release(); reads++; return read();
  };
  f.deps.queueCodexMessage = async (...args) => {
    const release = await acquireDirectoryLock(lock, { waitMs: 0 });
    await release(); sends++; return queue(...args);
  };
  assert.equal((await f.pass()).state, "waiting_for_turn");
  assert.equal(reads, 2); assert.equal(sends, 1);
  assert.equal((await f.read()).codexRecovery.lastAttempt.state, "queued");
});

test("a disabled guard during native observation never reserves or queues a continuation", async t => {
  const f = await fixture(t);
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "exceeded token rate limit") });
  const read = f.deps.readCodexTurn; let reads = 0;
  f.deps.readCodexTurn = async () => {
    if (++reads === 1) await configureTerminalRecovery(f.root, { ...f.identity,
      expectedRevision: (await f.read()).revision, expectedRunId: f.record.runId,
      expectedSessionId: f.record.nativeSessionId, requestId: "disable-during-observation", enabled: false }, f.deps);
    return read();
  };
  assert.equal((await f.pass()).code, "codex_recovery_superseded");
  assert.equal((await f.read()).recover, false);
  assert.equal(f.sends.length, 0);
});

test("hooks remain recordable during slow history and queue I/O, and new activity is respected", async t => {
  for (const stage of ["history", "queue"]) for (const event of ["UserPromptSubmit", "PermissionRequest", "Interrupt"]) {
    await t.test(`${stage}: ${event}`, async t => {
      const f = await fixture(t);
      await f.advance(30000);
      if (stage === "history") {
        const read = f.deps.readCodexTurn; let reads = 0;
        f.deps.readCodexTurn = async () => {
          if (++reads === 2) await f.observe(event);
          return read();
        };
      } else {
        const send = f.deps.queueCodexMessage;
        f.deps.queueCodexMessage = async (...args) => { await f.observe(event); return send(...args); };
      }
      const result = await f.pass();
      assert.equal((await f.readActivity()).event, event, "the lifecycle event must not time out behind native I/O");
      assert.equal(result.code, "codex_new_activity");
      assert.equal(f.sends.length, stage === "history" ? 0 : 1);
      if (stage === "queue") assert.equal((await f.read()).codexRecovery.lastAttempt.state, "queued");
      await f.pass();
      assert.equal(f.sends.length, stage === "history" ? 0 : 1, "the existing delivery is not replayed");
    });
  }
});

test("the confirmed token throttle sends immediately and retains only the sanitized classification", async t => {
  const f = await fixture(t);
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "Your requests have exceeded token rate limit.") });
  assert.equal((await f.pass()).state, "waiting_for_turn");
  assert.equal(f.sends.length, 1);
  await f.pass(); assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0], "继续");
});

test("confirmed token limits continue immediately beyond two attempts with durable send receipts", async t => {
  const f = await fixture(t);
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "Your requests have exceeded token rate limit.") });
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(result => result.attempts === attempt));
    assert.equal(f.sends.length, attempt, "concurrent local passes send once per failed turn");
    assert.equal((await f.read()).codexRecovery.attempts, attempt, "retry history is not reset");
    await f.advance(5000); await f.failure();
  }
  assert.deepEqual(f.sends, ["继续", "继续", "继续", "继续"]);
  f.turn({ failure: classifyCodexFailure("serverOverloaded") });
  assert.equal((await f.pass()).state, "waiting_for_turn", "a different temporary error uses the same recovery policy");
  assert.equal(f.sends.length, 5);
  assert.equal((await f.read()).codexRecovery.attempts, 5);
});

for (const [label, message] of [
  ["account concurrency limits", "stream disconnected before completion: Concurrency limit exceeded for account, please retry later"],
  ["user concurrency limits", "stream disconnected before completion: Concurrency limit exceeded for user, please retry later"],
  ["SSE idle timeouts", "stream disconnected before completion: idle timeout waiting for SSE"],
  ["peak-load capacity limits", "stream disconnected before completion: The system is currently experiencing high demand and cannot process your request. Your request exceeds the maximum usage size allowed during peak load. For improved capacity reliability, consider switching to Provisioned Throughput."],
]) test(`${label} continue through the standard rate-limit guard without per-window rules`, async t => {
  const f = await fixture(t);
  assert.equal(f.record.recoverySettings.retryableErrors, undefined);
  f.turn({ failure: classifyCodexFailure("other", message) });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const results = await Promise.all([f.pass(), f.pass()]);
    assert.ok(results.every(result => result.attempts === attempt));
    assert.equal(f.sends.length, attempt, "one continuation per failed turn even when two guard passes race");
    assert.equal((await f.read()).codexRecovery.attempts, attempt);
    await f.advance(5000); await f.failure();
  }
  await f.observe("Interrupt");
  assert.equal((await f.pass()).code, "codex_new_activity");
  assert.equal(f.sends.length, 3, "a user stop still prevents continuation");
  assert.doesNotMatch(JSON.stringify(await f.read()), /Concurrency limit|retry later|idle timeout|waiting for SSE|peak load|Provisioned Throughput/);
});

test("extended token recovery still respects time bounds, user stops, quota and uncertain delivery", async t => {
  for (const scenario of ["time", "disabled", "interrupted", "permission", "quota", "auth", "uncertain"]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.patch({ codexRecovery: { runId: f.record.runId, sessionId: f.record.nativeSessionId, attempts: 2, startedAt: new Date(f.epoch).toISOString() } });
      f.turn({ failure: classifyCodexFailure({ httpConnectionFailed: { httpStatusCode: 429 } },
        "Your requests have exceeded token rate limit.") });
      if (scenario === "time") {
        await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 } });
        await f.advance(60000);
      }
      if (scenario === "disabled") await f.patch({ recover: false });
      if (scenario === "interrupted") f.turn({ status: "interrupted" });
      if (scenario === "permission") await f.activity({ phase: "needs_input", event: "PermissionRequest" });
      if (scenario === "quota") f.turn({ failure: classifyCodexFailure("usageLimitExceeded") });
      if (scenario === "auth") f.turn({ failure: classifyCodexFailure("unauthorized") });
      if (scenario === "uncertain") f.deps.queueCodexMessage = async () => ({ state: "unconfirmed" });
      const result = await f.pass();
      assert.notEqual(result.state, "waiting_for_turn"); assert.equal(f.sends.length, 0);
      if (scenario === "uncertain") {
        assert.equal(result.code, "codex_delivery_unconfirmed");
        await f.failure();
        assert.equal((await f.pass()).code, "codex_delivery_unconfirmed");
      }
    });
  }
});

test("native recovery stays unlimited by default and respects an explicitly saved deadline", async t => {
  for (const [label, maxMinutes] of [["default", undefined], ["saved unlimited", 0], ["saved finite", 20]]) {
    const unlimited = maxMinutes !== 20;
    await t.test(label, async t => {
      const f = await fixture(t);
      await f.patch({ recoverySettings: { enabledAt: new Date(f.epoch).toISOString(), ...(maxMinutes === undefined ? {} : { maxMinutes }) } });
      f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "Your requests have exceeded token rate limit.") });
      assert.equal((await f.pass()).state, "waiting_for_turn");
      const sent = (await f.read()).codexRecovery.lastAttempt;
      await f.advance(3 * 24 * 60 * 60000); await f.failure();
      const result = await f.pass();
      assert.equal(result.state, unlimited ? "waiting_for_turn" : "waiting_for_user");
      assert.equal(f.sends.length, unlimited ? 2 : 1);
      if (!unlimited) {
        assert.equal(result.code, "codex_retry_limit");
        assert.deepEqual((await f.read()).codexRecovery.lastAttempt, sent);
      }
    });
  }
});

test("a new failed turn after the continuous limit does not reserve another retry", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 20 } });
  f.turn({ failure: classifyCodexFailure("rateLimitExceeded", "Your requests have exceeded token rate limit.") });
  assert.equal((await f.pass()).attempts, 1);
  await f.advance(20 * 60000); await f.failure();
  const result = await f.pass();
  assert.equal(result.state, "waiting_for_user"); assert.equal(result.code, "codex_retry_limit");
  assert.equal(result.attempts, 1); assert.equal(f.sends.length, 1);
});

test("native history latency cannot carry a retry past its deadline", async t => {
  const f = await fixture(t);
  await f.patch({ recoverySettings: { ...f.record.recoverySettings, maxMinutes: 1 } });
  await seedLegacyWait(f, { startedAt: new Date(f.deps.now()).toISOString() });
  await f.advance(59000);
  const readTurn = f.deps.readCodexTurn; let reads = 0;
  f.deps.readCodexTurn = async () => { if (++reads === 2) await f.advance(2000); return readTurn(); };
  const result = await f.pass();
  assert.equal(result.code, "codex_retry_limit"); assert.equal(f.sends.length, 0);
  assert.equal((await f.read()).codexRecovery.lastAttempt, undefined);
});

test("new native recovery settings have no deadline and later toggles preserve explicit preferences", async t => {
  const f = await fixture(t); await f.patch({ recover: false, recoverySettings: undefined });
  const input = { ...f.identity, enabled: true, requestId: "configure-default-recovery", expectedRevision: 1,
    expectedSessionId: f.record.nativeSessionId, expectedRunId: f.record.runId };
  const configured = await configureTerminalRecovery(f.root, input, f.deps);
  assert.deepEqual(configured.terminal.recoverySettings, { intervalSeconds: 1, maxMinutes: 0, retryableErrors: [], restartOnResourceMismatch: true, settingsSource: "custom", policyMemory: null });
  let saved = await f.read();
  assert.equal(saved.recoverySettings.intervalSeconds, 1); assert.equal(saved.recoverySettings.maxMinutes, 0);
  await configureTerminalRecovery(f.root, { ...input, requestId: "configure-unlimited-recovery", expectedRevision: saved.revision, intervalSeconds: 7, maxMinutes: 0 }, f.deps);
  saved = await f.read();
  const disabled = await configureTerminalRecovery(f.root, { ...input, requestId: "disable-unlimited-recovery", expectedRevision: saved.revision, enabled: false }, f.deps);
  assert.equal(disabled.terminal.recover, false);
  assert.equal(disabled.terminal.recoverySettings.restartOnResourceMismatch, true);
  assert.equal((await f.pass()).state, "inactive");
  saved = await f.read();
  const enabled = await configureTerminalRecovery(f.root, { ...input, requestId: "enable-unlimited-recovery", expectedRevision: saved.revision }, f.deps);
  assert.deepEqual(enabled.terminal.recoverySettings, { intervalSeconds: 7, maxMinutes: 0, retryableErrors: [], restartOnResourceMismatch: true, settingsSource: "custom", policyMemory: null });
  saved = await f.read();
  assert.equal(saved.recoverySettings.intervalSeconds, 7); assert.equal(saved.recoverySettings.maxMinutes, 0);
  const optedOut = await configureTerminalRecovery(f.root, { ...input, requestId: "opt-out-fresh-session", expectedRevision: saved.revision,
    restartOnResourceMismatch: false }, f.deps);
  const paused = await configureTerminalRecovery(f.root, { ...input, requestId: "disable-opted-out-recovery",
    expectedRevision: optedOut.terminal.revision, enabled: false }, f.deps);
  const resumed = await configureTerminalRecovery(f.root, { ...input, requestId: "resume-opted-out-recovery",
    expectedRevision: paused.terminal.revision }, f.deps);
  assert.equal(resumed.terminal.recover, true);
  assert.equal(resumed.terminal.recoverySettings.restartOnResourceMismatch, false);
  assert.equal(f.sends.length, 0);
});

test("session-scoped configuration preserves the live run and can disable offline", async t => {
  const f = await fixture(t); await f.patch({ recover: false });
  const input = { ...f.identity, enabled: true, requestId: "enable", expectedRevision: 1,
    expectedSessionId: f.record.nativeSessionId, expectedRunId: f.record.runId };
  await assert.rejects(configureTerminalRecovery(f.root, { ...input, expectedRunId: randomUUID() }, f.deps), { code: "terminal_identity_unconfirmed" });
  const configured = await configureTerminalRecovery(f.root, input, f.deps);
  assert.equal(configured.terminal.recover, true);
  const saved = await f.read();
  for (const key of ["runId", "nativeSessionId", "runnerPid", "cliPid", "cwd", "status"]) assert.equal(saved[key], f.record[key]);
  assert.equal((await configureTerminalRecovery(f.root, input, f.deps)).duplicate, true);
  f.stop();
  const stopped = await configureTerminalRecovery(f.root, { ...input, enabled: false, requestId: "disable", expectedRevision: saved.revision }, f.deps);
  assert.equal(stopped.terminal.recover, false); assert.equal(f.sends.length, 0);
});
