import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runCodexHandoffPipeline, reviewCodexHandoff } from "../src/codex-handoff-pipeline.mjs";
import { createCodexRelayJournal } from "../src/codex-relay-journal.mjs";
import { createHandoffReceipts, handoffAttemptKey } from "../src/codex-handoff-receipts.mjs";
import { inspectCodexSessionMetrics } from "../src/codex-session-metrics.mjs";

const settings = {
  model: "fixture-model", effort: "high", sandbox_policy: { type: "workspace-write", profileId: ":workspace" },
  approval_policy: { mode: "on-request", fingerprint: "a".repeat(64) }, approvals_reviewer: "user",
  file_system: { mode: "restricted", fingerprint: "b".repeat(64) }, network: { mode: "restricted", fingerprint: "c".repeat(64) },
};
const config = source => ({ ...structuredClone(settings), sources: Object.fromEntries(Object.keys(settings).map(k => [k, source])) });
const stages = ["claimed", "submitting", "waking", "waiting"];
const limit = { status: 400, error: { message: "当前会话已达 100 轮上限" } };

async function directory(t) {
  const parent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "cli-link-pipeline-"));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(path.dirname(target), parent);
    assert.equal(target, root);
    await rm(target, { recursive: true, force: true });
  });
  return root;
}

async function history(root) {
  const dir = path.join(root, ".relay");
  const slots = (await readdir(dir)).sort((a, b) => Number(a) - Number(b));
  return Promise.all(slots.map(async slot => JSON.parse(await readFile(path.join(dir, slot, "receipt.json"), "utf8"))));
}

function fixture(root, sessionId = randomUUID()) {
  const identity = { sessionId, terminalId: randomUUID(), runId: randomUUID() };
  const turnId = randomUUID(), controlId = randomUUID(), at = "2026-12-30T04:00:00Z";
  const expected = { ...identity, turnId, controlId, sessionVersion: "f".repeat(64),
    project: "fixture", agentId: "fixture-agent", terminalRevision: 5, runnerPid: 302, workerPid: 303,
    launchTaskId: null, claimId: null, claimAttempt: null, claimRevision: null, claimStartedAt: null,
    activityAt: at, activityEvent: "Stop", nativeEventId: turnId };
  const request = { enabled: true, error: limit, title: "集成演练", expected, initialPrompt: "Continue the fixture task." };
  const current = {
    record: { project: expected.project, id: identity.terminalId, agentId: expected.agentId, agentType: "codex",
      runId: identity.runId, nativeSessionId: identity.sessionId, runnerPid: 302, cliPid: 303, status: "running", revision: 5,
      requests: [], nativeControlEnabled: true, nativeControl: { id: controlId, state: "ready", runId: identity.runId, pid: 303 } },
    work: { project: expected.project, claim: null, tasks: [], pendingEvents: [] },
    sourceEffective: config("owned_live_effective_settings"), targetLaunch: config("native_resolved_launch_settings"),
    firstTurn: { relayed: false }, session: { id: sessionId, state: "saved", version: expected.sessionVersion },
    activity: { ...identity, source: "codex_hook", phase: "idle", updatedAt: at, event: "Stop", nativeEventId: turnId },
    native: { ...identity, queueEmpty: true, turn: { id: turnId, threadId: sessionId, controlId,
      source: "owned_live_server", threadStatus: "idle", status: "completed", completedAt: Date.parse(at) } },
    unconfirmedMessages: 0, receiptsPersisted: true,
  };
  const requestId = `auto-handoff-${sessionId.toLowerCase()}`, target = randomUUID(), trace = [];
  const journal = createCodexRelayJournal(root);
  const file = path.join(root, `${requestId}.jsonl`);
  const row = { request, current, requestId, target, trace, journal, file };
  async function observe(name) {
    trace.push(`${name}:${(await journal.get(requestId)).state}`);
  }
  const deps = {
    journalRoot: root,
    readLockedSource: async () => structuredClone(current),
    async withSourceLock(_, run) {
      trace.push("lock");
      try { return await run(current); }
      finally { trace.push("unlock"); }
    },
    async prepareReceipt(receipt) {
      await observe("prepare");
      await writeFile(file, JSON.stringify(receipt) + "\n", { flag: "wx", flush: true });
      return true;
    },
    async recordReceipt(receipt) {
      await writeFile(file, JSON.stringify(receipt) + "\n", { flag: "a", flush: true });
      return true;
    },
    async stopSource() { await observe("stop"); return true; },
    async startTargetSession(input) {
      await observe("start");
      row.launch = input;
      return { started: true, sessionId: target };
    },
    async applyTargetSettings(input) { await observe("apply"); row.applied = input; return true; },
    async submitInitialPrompt({ clientUserMessageId, prompt }) {
      await observe("submit");
      row.message = { type: "userMessage", id: randomUUID(), text: prompt, clientUserMessageId };
      return true;
    },
    async readbackTargetSession() {
      await observe("read");
      return { source: "owned_live_server", sessionId: target, firstTurn: { id: randomUUID(), items: [row.message] } };
    },
  };
  return Object.assign(row, { deps, run: () => runCodexHandoffPipeline(deps, request) });
}

function assertBlocked(result, reason) {
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, reason);
  assert.equal(result.retryable, false);
}

function reviewFixture(row) {
  const { expected, initialPrompt } = row.request;
  const sourceSnapshot = { sessionId: expected.sessionId, turnId: expected.turnId, settings: row.current.sourceEffective };
  const readReceipt = async id => {
    assert.equal(id, row.requestId);
    return JSON.parse((await readFile(row.file, "utf8")).trim().split("\n").at(-1));
  };
  const deps = { journalRoot: row.deps.journalRoot, readReceipt, readbackTargetSession: row.deps.readbackTargetSession };
  return { deps, sourceSnapshot, review: () => reviewCodexHandoff(deps, { expected, initialPrompt, sourceSnapshot }) };
}

function observedTurn(row, status = "completed") {
  const turnId = randomUUID();
  return { source: "owned_live_server", sessionId: row.target, firstTurn: {
    id: turnId, threadId: row.target, items: [row.message], status,
    effectiveSettings: { sessionId: row.target, turnId, settings: config("owned_live_effective_settings") },
  } };
}

test("explicit external review can report activity, never prove execution or fall back to a local relay", async t => {
  const root = await directory(t), row = fixture(root);
  const expected = { ...row.request.expected, handoffOwner: "codex-relay" };
  let calls = 0;
  const deps = { journalRoot: root, codexRelayFetch: async (_, options) => {
    calls++;
    assert.deepEqual(JSON.parse(options.body), { sessionIds: [expected.sessionId] });
    return Response.json({ sessions: [{ sessionId: expected.sessionId, relayTurnId: expected.turnId,
      relayStatus: "confirmed", latestSessionId: row.target, latest: { sessionId: row.target, status: "completed" } }] });
  } };
  const review = () => reviewCodexHandoff(deps, { expected, initialPrompt: "PRIVATE" });
  const view = await review();
  assert.deepEqual(view, { delivery: "unknown", firstTurn: "unknown", settings: "unknown",
    external: { source: "codex-relay", status: "reported", activity: "completed" }, needsReview: true, retryable: false });
  deps.codexRelayFetch = async () => { calls++; throw new DOMException("timeout", "TimeoutError"); };
  assert.equal((await review()).external.status, "unknown");
  row.request.expected = expected;
  assertBlocked(await row.run(), "external_handoff");
  assert.deepEqual(row.trace, []);
  assert.deepEqual(await readdir(root), []);
  assert.equal(calls, 2);
  await row.journal.claim({ relayId: "another-request", sourceTurnId: expected.turnId });
  assertBlocked(await review(), "receipt_unconfirmed");
  await row.journal.claim({ relayId: row.requestId, sourceTurnId: randomUUID() });
  assertBlocked(await review(), "receipt_unconfirmed");
  assert.equal(calls, 2);
});

test("a late external reply yields to a local delivery saved while the query is in flight", async t => {
  for (const timeout of [false, true]) {
    const root = await directory(t), row = fixture(root);
    let target, calls = 0;
    row.deps.readbackTargetSession = () => target ??= observedTurn(row);
    const { deps, sourceSnapshot } = reviewFixture(row);
    const expected = { ...row.request.expected, handoffOwner: "codex-relay" };
    const started = Promise.withResolvers(), answer = Promise.withResolvers();
    deps.codexRelayFetch = () => { calls++; started.resolve(); return answer.promise; };
    const reviewing = reviewCodexHandoff(deps, { expected, initialPrompt: row.request.initialPrompt, sourceSnapshot });
    await started.promise;
    assert.equal((await row.run()).status, "confirmed");
    const settled = await history(root), original = await readFile(row.file);
    if (timeout) answer.reject(new Error("timeout"));
    else answer.resolve(Response.json({ sessions: [{ sessionId: expected.sessionId, relayTurnId: expected.turnId,
      relayStatus: "pending" }] }));
    const view = await reviewing;
    assert.equal(view.delivery, "received");
    assert.equal(view.recordedDelivery, "confirmed");
    assert.equal(view.external, undefined);
    assert.equal(view.retryable, false);
    assert.equal(calls, 1);
    assert.equal(row.trace.filter(s => s === "submit:waiting").length, 1);
    assert.deepEqual(await readFile(row.file), original);
    assert.deepEqual(await history(root), settled);
  }
});

test("only a conflicting identity or broken log suppresses an in-flight external observation", async t => {
  for (const mode of ["turn", "request", "both", "corrupt", "unrelated"]) {
    const root = await directory(t), row = fixture(root);
    const expected = { ...row.request.expected, handoffOwner: "codex-relay" };
    let calls = 0;
    const query = async () => {
      calls++;
      await row.journal.claim({ relayId: ["request", "both"].includes(mode) ? row.requestId : "another",
        sourceTurnId: mode === "turn" ? expected.turnId.toUpperCase() : mode === "both" ? expected.turnId : randomUUID() });
      if (mode === "corrupt") await writeFile(path.join(root, ".relay", "2"), "incomplete", { flag: "wx" });
      return Response.json({ sessions: [{ sessionId: expected.sessionId, relayTurnId: expected.turnId, relayStatus: "pending" }] });
    };
    const view = await reviewCodexHandoff({ journalRoot: root, codexRelayFetch: query }, { expected });
    assert.equal(calls, 1);
    if (mode === "unrelated") assert.equal(view.external.status, "pending");
    else assertBlocked(view, "receipt_unconfirmed");
    assert.equal(view.retryable, false);
    assert.deepEqual(row.trace, []);
  }
});

test("external lookup respects an existing or late local reservation on a different source of the same claim", async t => {
  for (const when of ["before", "during", "other_run"]) {
    const root = await directory(t), row = fixture(root);
    const expected = { ...row.request.expected, handoffOwner: "codex-relay", claimId: "task-one", claimAttempt: 2,
      claimRevision: 3, claimCheckpointSequence: 4, claimStartedAt: row.request.expected.activityAt };
    const taskKey = handoffAttemptKey({ ...expected, sourceRunId: when === "other_run" ? randomUUID() : expected.runId });
    const reserve = () => row.journal.claim({ relayId: "auto-handoff-" + randomUUID(), sourceTurnId: randomUUID(), taskKey });
    let calls = 0;
    if (when === "before") await reserve();
    const view = await reviewCodexHandoff({ journalRoot: root, codexRelayFetch: async () => {
      calls++;
      if (when !== "before") await reserve();
      return Response.json({ sessions: [{ sessionId: expected.sessionId, relayTurnId: expected.turnId, relayStatus: "pending" }] });
    } }, { expected });
    if (when === "other_run") assert.equal(view.external.status, "pending");
    else assertBlocked(view, "receipt_unconfirmed");
    assert.equal(calls, when === "before" ? 0 : 1);
    assert.equal((await row.journal.recover()).length, 1);
    assert.deepEqual(row.trace, []);
  }
});

test("a local waiting receipt that settles during readback is not reported as still waiting", async t => {
  const root = await directory(t), row = fixture(root);
  let target;
  row.deps.readbackTargetSession = () => target ??= observedTurn(row);
  const save = row.deps.recordReceipt;
  let review;
  row.deps.recordReceipt = async receipt => {
    const ok = await save(receipt);
    if (receipt.status === "confirmed") {
      const fixture = reviewFixture(row);
      const started = Promise.withResolvers(), answer = Promise.withResolvers();
      fixture.deps.readbackTargetSession = () => { started.resolve(); return answer.promise; };
      const pending = fixture.review();
      await started.promise;
      review = () => { answer.resolve(target); return pending; };
    }
    return ok;
  };
  assert.equal((await row.run()).status, "confirmed");
  assertBlocked(await review(), "receipt_unconfirmed");
  assert.equal((await reviewFixture(row).review()).journalState, "confirmed");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
});

test("a changed owner cannot hide a persisted local receipt during review", async t => {
  const root = await directory(t), row = fixture(root);
  let target;
  row.deps.readbackTargetSession = () => target ??= observedTurn(row);
  assert.equal((await row.run()).status, "confirmed");
  const before = await history(root), { deps, review } = reviewFixture(row);
  row.request.expected.handoffOwner = "codex-relay";
  let calls = 0;
  deps.codexRelayFetch = async () => { calls++; };
  const view = await review();
  assert.equal(view.recordedDelivery, "confirmed");
  assert.equal(view.delivery, "received");
  target = observedTurn(row);
  const different = await review();
  assert.equal(different.recordedDelivery, "confirmed");
  assert.equal(different.delivery, "unknown");
  assert.equal(different.needsReview, true);
  assert.equal(calls, 0);
  assert.deepEqual(await history(root), before);
});

test("a queued handoff can later be observed running and complete without changing either receipt", async t => {
  const root = await directory(t), row = fixture(root);
  const queueId = randomUUID();
  row.deps.readbackTargetSession = () => ({ source: "owned_live_server", sessionId: row.target, firstTurn: null,
    firstQueuedTurn: { clientUserMessageId: row.message.clientUserMessageId, status: "queued", id: queueId } });
  const result = await row.run();
  assert.equal(result.proof, "first_turn_queued");
  assert.deepEqual(result.review, { delivery: "queued", firstTurn: "not_started", settings: "unknown", needsReview: true, retryable: false });
  const before = await history(root), original = await readFile(row.file);
  const { deps, review } = reviewFixture(row);
  assert.deepEqual((await deps.readReceipt(row.requestId)).review, result.review);
  assert.equal((await review()).delivery, "queued");
  deps.readbackTargetSession = () => ({ ...row.deps.readbackTargetSession(), firstQueuedTurn: null });
  assert.equal((await review()).delivery, "unknown");
  deps.readbackTargetSession = () => ({ ...row.deps.readbackTargetSession(),
    firstQueuedTurn: { ...row.deps.readbackTargetSession().firstQueuedTurn, id: randomUUID() } });
  assert.equal((await review()).delivery, "unknown");
  const observed = observedTurn(row, "inProgress");
  deps.readbackTargetSession = () => observed;
  for (const state of ["inProgress", "completed", "interrupted", "failed"]) {
    observed.firstTurn.status = state;
    const view = await review();
    assert.equal(view.delivery, "received");
    assert.equal(view.firstTurn, state);
    assert.equal(view.settings, "matched");
    assert.equal(view.needsReview, ["interrupted", "failed"].includes(state));
    assert.equal(view.retryable, false);
    assert.doesNotMatch(JSON.stringify(view), /fixture-model|Continue the fixture|[a-f0-9]{64}/);
  }
  assert.deepEqual(await history(root), before);
  assert.deepEqual(await readFile(row.file), original);
  assertBlocked(await row.run(), "already_requested");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
});

test("a delayed first message resolves an observation only, leaving uncertain delivery fenced", async t => {
  const root = await directory(t), row = fixture(root);
  const send = row.deps.submitInitialPrompt;
  row.deps.submitInitialPrompt = async input => { await send(input); return false; };
  assert.equal((await row.run()).status, "unknown");
  const before = await history(root), original = await readFile(row.file);
  const { deps, review, sourceSnapshot } = reviewFixture(row);
  const observed = observedTurn(row);
  deps.readbackTargetSession = () => observed;
  const view = await review();
  assert.equal(view.recordedDelivery, "unknown");
  assert.equal(view.journalState, "unknown");
  assert.equal(view.needsReview, true);
  assert.equal(view.delivery, "received");
  assert.equal(view.firstTurn, "completed");
  assert.equal(view.settings, "matched");
  sourceSnapshot.turnId = randomUUID();
  assert.equal((await review()).settings, "unknown");
  for (const bad of [{ ...observed, partial: true }, { ...observed, sessionId: randomUUID() },
    { ...observed, firstTurn: { ...observed.firstTurn, threadId: randomUUID() } },
    { ...observed, firstTurn: { ...observed.firstTurn, items: [row.message, row.message] } },
    { ...observed, firstQueuedTurn: { clientUserMessageId: row.message.clientUserMessageId } },
    { ...observed, firstTurn: { ...observed.firstTurn, items: [{ ...row.message, text: "wrong" }] } }]) {
    deps.readbackTargetSession = () => bad;
    const attempt = await review();
    assert.equal(attempt.delivery, "unknown");
    assert.equal(attempt.needsReview, true);
    assert.equal(attempt.retryable, false);
  }
  deps.readbackTargetSession = () => { throw new Error("private failure"); };
  assert.equal((await review()).delivery, "unknown");
  assert.deepEqual(await history(root), before);
  assert.deepEqual(await readFile(row.file), original);
  assert.equal((await row.run()).status, "unknown");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
});

test("a confirmed first message is bound to its exact turn and item, never to another receipt", async t => {
  const row = fixture(await directory(t));
  let observed;
  row.deps.readbackTargetSession = () => observed = observedTurn(row);
  const result = await row.run();
  assert.equal(result.review.firstTurn, "completed");
  assert.equal(result.review.settings, "matched");
  const { deps, review } = reviewFixture(row);
  assert.equal((await review()).delivery, "unknown");
  deps.readbackTargetSession = () => ({ ...observed, firstTurn: { ...observed.firstTurn, id: result.receivedTurnId,
    items: [{ ...row.message, id: randomUUID() }] } });
  assert.equal((await review()).delivery, "unknown");
  const read = deps.readReceipt;
  let reads = 0;
  deps.readbackTargetSession = () => { reads++; return observed; };
  for (const field of ["sourceSessionId", "sourceTurnId", "terminalId", "sourceRunId", "sourceVersion", "requestId"]) {
    deps.readReceipt = async id => ({ ...await read(id), [field]: randomUUID() });
    assertBlocked(await review(), "receipt_unconfirmed");
  }
  assert.equal(reads, 0);
});

test("first-turn settings need fresh target evidence for each field, independent of delivery", async t => {
  const row = fixture(await directory(t));
  let observed;
  row.deps.readbackTargetSession = () => observed ??= observedTurn(row);
  const result = await row.run();
  const { review } = reviewFixture(row);
  const actual = observed.firstTurn.effectiveSettings;
  assert.equal(result.review.settings, "matched");
  for (const [field, value] of Object.entries(mismatches)) {
    actual.settings = { ...config("owned_live_effective_settings"), [field]: value };
    const view = await review();
    assert.equal(view.delivery, "received");
    assert.equal(view.settings, "mismatch");
    assert.deepEqual(view.diffs, [{ field, reason: "mismatch" }]);
    assert.equal(view.needsReview, true);
    assert.doesNotMatch(JSON.stringify(view), /different|enabled|fixture-model|[a-f0-9]{64}/);
  }
  actual.settings = row.current.targetLaunch;
  assert.equal((await review()).settings, "unknown");
  actual.settings = config("owned_live_effective_settings");
  actual.turnId = randomUUID();
  assert.equal((await review()).settings, "unknown");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
});

test("a cold review ignores an incomplete journal and never reserves a missing attempt", async t => {
  const root = await directory(t), row = fixture(root), { deps, review } = reviewFixture(row);
  let reads = 0;
  deps.readReceipt = () => { reads++; };
  deps.readbackTargetSession = () => { reads++; };
  assertBlocked(await review(), "receipt_unconfirmed");
  assert.deepEqual(await readdir(root), []);
  await row.journal.claim({ relayId: row.requestId, sourceTurnId: row.request.expected.turnId });
  assertBlocked(await review(), "receipt_unconfirmed");
  await writeFile(path.join(root, ".relay", "2"), "incomplete", { flag: "wx" });
  assertBlocked(await review(), "receipt_unconfirmed");
  assert.equal(reads, 0);
  assert.deepEqual(row.trace, []);
});

function durable(root) {
  const row = fixture(root), storage = createHandoffReceipts(root);
  Object.assign(row.deps, storage);
  const details = path.join(root, ".relay-details", row.request.expected.sessionId);
  const slots = async () => Promise.all((await readdir(details)).sort().map(slot =>
    readFile(path.join(details, slot, "receipt.json"), "utf8")));
  const review = (input = {}, deps = {}) => reviewCodexHandoff({ journalRoot: root, ...deps }, { ...row.request, ...input });
  return Object.assign(row, { storage, slots, details, review });
}

test("durable queued and delayed deliveries can be reviewed without mutating or retrying either journal", async t => {
  for (const mode of ["queued", "unknown", "received"]) {
    const root = await directory(t), row = durable(root);
    const turnId = randomUUID(), queueId = randomUUID(), target = () => ({ source: "owned_live_server", sessionId: row.target,
      firstTurn: { id: turnId, status: "completed", items: [row.message] } });
    if (mode === "unknown") {
      const send = row.deps.submitInitialPrompt;
      row.deps.submitInitialPrompt = async input => { await send(input); throw new Error("Private transport failure"); };
    }
    row.deps.readbackTargetSession = mode === "queued" ? () => ({ source: "owned_live_server", sessionId: row.target,
      firstTurn: null, firstQueuedTurn: { id: queueId, status: "queued", clientUserMessageId: row.message.clientUserMessageId } }) : target;
    const outcome = await row.run(), before = await row.slots(), small = await history(root);
    assert.equal(outcome.status, mode === "unknown" ? "unknown" : "confirmed");
    assert.equal(before.length, mode === "unknown" ? 5 : 6);
    assert.equal(JSON.parse(before.at(-1)).queueId, mode === "queued" ? queueId : undefined);
    assert.doesNotMatch(before.join(""), /Private transport|Continue the fixture|fixture-model|network|review|settings_changed|集成演练/);
    const saved = await createHandoffReceipts(root).readReceipt(row.requestId);
    assert.equal(saved.status, outcome.status);
    const view = await row.review({}, { readbackTargetSession: target });
    assert.equal(view.delivery, "received"); assert.equal(view.recordedDelivery, outcome.status);
    assert.equal(view.needsReview, true); assert.equal(view.retryable, false);
    const stale = { ...row.request.expected, claimAttempt: 2 };
    let reads = 0;
    assertBlocked(await row.review({ expected: stale }, { readbackTargetSession: () => { reads++; } }), "receipt_unconfirmed");
    assert.equal(reads, 0);
    assert.equal((await row.run()).retryable, false);
    assert.equal(row.trace.filter(item => item.startsWith("submit:")).length, 1);
    assert.deepEqual(await row.slots(), before); assert.deepEqual(await history(root), small);
  }
});

test("durable aborted reservation can prove no send without disclosing failure text or clearing the claim", async t => {
  const root = await directory(t), row = durable(root);
  row.deps.readLockedSource = () => { throw new Error("Sensitive error"); };
  assert.equal((await row.run()).status, "failed");
  const before = await row.slots();
  assert.equal(before.length, 2);
  assert.doesNotMatch(before.join(""), /Sensitive error/);
  let calls = 0;
  const unexpected = () => { calls++; };
  const view = await row.review({}, { readReceipt: unexpected, readbackTargetSession: unexpected });
  assert.equal(calls, 0);
  assert.equal(view.delivery, "not_sent"); assert.equal(view.needsReview, true); assert.equal(view.retryable, false);
  assert.deepEqual(row.trace, ["lock", "unlock"]);
  assertBlocked(await row.run(), "already_requested");
  assert.deepEqual(await row.slots(), before);
});

test("durable receipt slots reject duplicate publication, changed identity, skipped stages and terminal rewrites", async t => {
  const root = await directory(t), row = durable(root);
  const expected = row.request.expected;
  const prepared = { requestId: row.requestId, sourceSessionId: expected.sessionId, sourceTurnId: expected.turnId,
    sourceRunId: expected.runId, terminalId: expected.terminalId, sourceVersion: expected.sessionVersion,
    project: "fixture", agentId: "agent", terminalRevision: 1, claimId: null, claimRevision: null,
    claimAttempt: null, claimStartedAt: null, clientUserMessageId: randomUUID(), targetSessionId: null,
    status: "prepared", stage: "stop_source", retryable: false, model: "Private model", prompt: "Private prompt" };
  const reject = { code: "invalid_handoff_receipt" };
  assert.equal(await row.storage.readReceipt(row.requestId), null);
  await assert.rejects(row.storage.readReceipt("../other"), reject);
  for (const change of [{ sourceSessionId: randomUUID() }, { project: "../other" }, { claimRevision: 1 }, { retryable: true }])
    await assert.rejects(row.storage.prepareReceipt({ ...prepared, ...change }), reject);
  assert.deepEqual(await readdir(root), []);
  const wins = await Promise.all(Array.from({ length: 5 }, () => createHandoffReceipts(root).prepareReceipt(prepared)));
  assert.equal(wins.filter(Boolean).length, 1);
  const next = { ...prepared, status: "in_progress", stage: "start_target" };
  for (const change of [{ sourceTurnId: randomUUID() }, { agentId: "changed" }, { terminalRevision: 2 },
    { stage: "submit", targetSessionId: row.target }, { clientUserMessageId: randomUUID() }])
    await assert.rejects(row.storage.recordReceipt({ ...next, ...change }), reject);
  assert.equal(await row.storage.recordReceipt(next), true);
  const failed = { ...next, status: "failed", reason: "Private failure" };
  assert.equal(await row.storage.recordReceipt(failed), true);
  await assert.rejects(row.storage.recordReceipt(failed), reject);
  await assert.rejects(row.storage.recordReceipt({ ...next, stage: "apply_settings", targetSessionId: row.target }), reject);
  assert.equal((await row.slots()).length, 3);
  assert.doesNotMatch((await row.slots()).join(""), /Private/);
});

test("durable receipt conflicts or missing journals suppress both local replay and external observation", async t => {
  for (const type of ["orphan", "gap", "wrong_request", "partial", "unknown_field"]) {
    const root = await directory(t), row = durable(root);
    assert.equal((await row.run()).status, "confirmed");
    const file = path.join(row.details, "3", "receipt.json");
    if (type === "gap") await rename(path.dirname(file), path.join(root, "missing"));
    if (type === "partial") await writeFile(file, "{");
    if (["unknown_field", "wrong_request"].includes(type)) {
      const r = JSON.parse(await readFile(file, "utf8"));
      if (type === "unknown_field") r.prompt = "Private text"; else r.requestId = "auto-handoff-" + randomUUID();
      await writeFile(file, JSON.stringify(r));
    }
    if (type === "orphan") await rename(path.join(root, ".relay"), path.join(root, "detached"));
    const before = await row.slots();
    let queries = 0;
    const query = () => { queries++; };
    assertBlocked(await row.review({ expected: { ...row.request.expected, handoffOwner: "codex-relay" } },
      { codexRelayFetch: query, readbackTargetSession: query }), "receipt_unconfirmed");
    assert.equal(queries, 0);
    assertBlocked(await row.run(), type === "orphan" ? "receipt_unconfirmed" : "already_requested");
    assert.equal(row.trace.filter(item => item.startsWith("submit:")).length, 1);
    assert.deepEqual(await row.slots(), before);
    if (type === "orphan") assert.ok(!(await readdir(root)).includes(".relay"));
  }
});

test("100-turn error reserves once, writes ahead of each effect and confirms the exact first message", async t => {
  const root = await directory(t), row = fixture(root);
  const result = await row.run();
  assert.equal(result.ruleId, "session_turn_limit");
  assert.equal(result.title, "续01 · 集成演练");
  assert.equal(row.launch.title, result.title);
  assert.deepEqual(row.launch.settings, row.current.targetLaunch);
  assert.equal(row.applied.settings, row.launch.settings);
  assert.equal(row.message.text, row.request.initialPrompt);
  assert.equal(result.requestId, row.requestId);
  assert.equal(result.targetSessionId, row.target);
  assert.equal(result.status, "confirmed");
  assert.equal(result.proof, "first_message");
  assert.equal(result.receivedItemId, row.message.id);
  assert.deepEqual(row.trace, ["lock", "prepare:claimed", "stop:submitting", "start:waking", "apply:waking",
    "submit:waiting", "read:waiting", "unlock"]);
  const log = await history(root);
  assert.deepEqual(log.map(r => r.state), [...stages, "confirmed"]);
  assert.ok(log.every(r => r.relayId === result.requestId && r.sourceTurnId === row.request.expected.turnId));
  const receipts = (await readFile(row.file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(receipts.map(r => r.stage), ["stop_source", "start_target", "apply_settings", "submit", "readback", "readback"]);
  assert.equal(receipts[0].clientUserMessageId, result.clientUserMessageId);
  assert.equal(receipts.at(-1).proof, result.proof);
  assert.doesNotMatch(JSON.stringify([log, receipts]), /集成演练|Continue the fixture|fixture-model/);
  row.trace.length = 0;
  assertBlocked(await row.run(), "already_requested");
  const later = fixture(root, row.current.session.id);
  assertBlocked(await later.run(), "already_requested");
  assert.deepEqual([...row.trace, ...later.trace], []);
  assert.deepEqual(await history(root), log);
});

test("review rejects a receipt from a different claim or terminal generation before reading the target", async t => {
  const row = fixture(await directory(t));
  assert.equal((await row.run()).status, "confirmed");
  const cold = reviewFixture(row);
  const readReceipt = cold.deps.readReceipt;
  let reads = 0;
  cold.deps.readbackTargetSession = () => { reads++; };
  for (const field of ["project", "agentId", "terminalRevision", "claimId", "claimAttempt", "claimRevision", "claimStartedAt"]) {
    cold.deps.readReceipt = async id => ({ ...await readReceipt(id), [field]: "other" });
    assertBlocked(await cold.review(), "receipt_unconfirmed");
  }
  assert.equal(reads, 0);
});

test("a successful turn in the first target allows a second relay for unsupported compaction", async t => {
  const root = await directory(t), first = await fixture(root).run();
  assert.equal(first.status, "confirmed");
  const next = fixture(root, first.targetSessionId);
  next.request.title = first.title;
  next.request.error = { code: "context_compaction_not_supported" };
  next.current.firstTurn = { relayed: true, completedTurns: 1, failureKind: "unsupported_compact" };
  const second = await next.run();
  assert.equal(second.status, "confirmed");
  assert.equal(second.category, "compact_unsupported");
  assert.equal(second.title, "续02 · 集成演练");
  assert.equal(next.launch.title, second.title);
  assert.notEqual(first.requestId, second.requestId);
  assert.deepEqual((await next.journal.recover()).map(r => r.outcome), ["confirmed", "confirmed"]);
});

test("disabled by default, including inherited flags and accessors", async t => {
  const root = await directory(t), row = fixture(root);
  for (const request of [undefined, null, {}, { enabled: false }, { enabled: "true" }, Object.create({ enabled: true }),
    { get enabled() { assert.fail("must not read accessor"); } }])
    assertBlocked(await runCodexHandoffPipeline(row.deps, request), "handoff_disabled");
  assert.deepEqual(row.trace, []);
  assert.deepEqual(await readdir(root), []);
});

async function turnFixture(root, count = 100) {
  const row = fixture(root);
  const { expected } = row.request;
  expected.maxTurns = 100;
  row.current.record.handoffSettings = { maxTurns: 100 };
  const file = path.join(root, "source.jsonl");
  row.current.session.files = [{ file }];
  row.writeTurns = async (n, extra = {}) => {
    const events = [{ type: "session_meta", payload: { id: expected.sessionId, ...extra } }];
    for (let i = 1; i <= n; i++) {
      const turn_id = i === n ? expected.turnId : randomUUID();
      for (const type of ["task_started", "task_complete"]) events.push({ type: "event_msg", payload: { type, turn_id } });
    }
    await writeFile(file, events.map(JSON.stringify).join("\n") + "\n");
  };
  await row.writeTurns(count);
  row.request.metrics = await inspectCodexSessionMetrics(row.current.session);
  delete row.request.error;
  return row;
}

test("ordinary errors, including a transient quoting a relay error, veto even 100 completed turns", async t => {
  const root = await directory(t), row = await turnFixture(root);
  for (const error of ["HTTP 429 Too Many Requests", { ...limit, status: 429 }, "network error: unsupported compact",
    { message: "Gateway Timeout", error: limit.error }, { statusCode: 503, error: limit.error },
    { message: "请求超时", error: { code: "unsupported_compact" } }, { status: 401, error: limit.error },
    { message: "HTTP 429 Too Many Requests", error: limit.error },
    { status: 400, error: { type: "channel_diagnostics_transport_error", message: limit.error.message } },
    { error: { type: "content_filter", message: limit.error.message } }, { status: 402, error: limit.error },
    "Previous message said: Session turn limit exceeded",
    { code: "ECONNRESET", error: { code: "session_turn_limit" } },
    { status: 400, error: { status: 429, message: limit.error.message } },
    { code: "ECONNRESET", message: limit.error.message }, "unrelated error"]) {
    row.request.error = error;
    assertBlocked(await row.run(), "relay_not_applicable");
  }
  assert.deepEqual(row.trace, []);
  assert.deepEqual(await readdir(root), ["source.jsonl"]);
});

test("an explicit HTTP 400 session limit can qualify once, a transient wrapper cannot replay it", async t => {
  const root = await directory(t), row = fixture(root);
  const body = JSON.stringify(limit);
  row.request.error = { message: "unexpected status 400 Bad Request: " + body + ", url: https://fixture.invalid/PRIVATE" };
  const result = await row.run();
  assert.equal(result.status, "confirmed");
  assert.equal(result.matchedBy, "error.message");
  const before = await history(root);
  assertBlocked(await row.run(), "already_requested");
  row.request.error = { message: "unexpected status 504 Gateway Timeout: " + body };
  assertBlocked(await row.run(), "relay_not_applicable");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
  assert.deepEqual(await history(root), before);
  assert.doesNotMatch(JSON.stringify([result, before]) + await readFile(row.file, "utf8"), /PRIVATE|fixture\.invalid|Gateway Timeout/);
});

test("metrics-only triggers require 100 confirmed turns bound to the exact session and completion", async t => {
  const root = await directory(t), row = await turnFixture(root);
  const metrics = row.request.metrics;
  for (const change of [{ sessionId: randomUUID() }, { lastCompletedTurnId: randomUUID() }, { available: false },
    { turnsConfidence: "estimated", turns: 10000 }, { turnsConfidence: "incomplete" }, { turnsConfidence: undefined },
    { source: "codex-relay", turns: 10000 }, { source: undefined }, { reason: "turn_interrupted" },
    { turns: 99 }, { turns: "100" }]) {
    row.request.metrics = { ...metrics, ...change };
    assertBlocked(await row.run(), "relay_not_applicable");
  }
  assert.deepEqual(row.trace, []);
  assert.deepEqual(await readdir(root), ["source.jsonl"]);
  row.request.metrics = metrics;
  const result = await row.run();
  assert.equal(result.status, "confirmed");
  assert.equal(result.matchedBy, "metrics.turns");
});

test("an external owner, even if unavailable, cannot race local execution or use an error to take over", async t => {
  const root = await directory(t);
  for (const owner of ["codex-relay", "unknown", null]) {
    const row = fixture(root);
    row.request.expected.handoffOwner = owner;
    assertBlocked(await row.run(), "external_handoff");
    assert.deepEqual(row.trace, []);
  }
  for (const [before, after] of [["cli-link", undefined], ["cli-link", "codex-relay"], [undefined, "codex-relay"]]) {
    const row = fixture(root);
    row.request.expected.handoffOwner = before;
    row.current.record.handoffOwner = after;
    assertBlocked(await row.run(), "handoff_owner_changed");
    assert.deepEqual(row.trace, ["lock", "unlock"]);
  }
  assert.deepEqual(await readdir(root), []);
});

test("a count must still match a fresh owned rollout and the saved threshold inside the source lock", async t => {
  const root = await directory(t), row = await turnFixture(root);
  for (const value of [undefined, null, "100", 101, 1]) {
    row.request.expected.maxTurns = value;
    assertBlocked(await row.run(), "relay_not_applicable");
  }
  assert.deepEqual(row.trace, []);
  row.request.expected.maxTurns = 100;
  for (const [settings, reason] of [[undefined, "thresholds_changed"], [{ maxTurns: 101 }, "thresholds_changed"],
    [{ maxTurns: 4 }, "thresholds_invalid"]]) {
    row.current.record.handoffSettings = settings;
    assertBlocked(await row.run(), reason);
  }
  row.current.record.handoffSettings = { maxTurns: 100 };
  for (const [n, fields] of [[99], [101], [100, { history_base: { thread_id: randomUUID() } }]]) {
    await row.writeTurns(n, fields);
    assertBlocked(await row.run(), "metrics_changed");
  }
  row.current.session.files = [];
  assertBlocked(await row.run(), "metrics_changed");
  assert.ok(row.trace.every(s => ["lock", "unlock"].includes(s)));
  assert.deepEqual(await readdir(root), ["source.jsonl"]);
});

test("a selected turn limit applies consistently without borrowing an external service's quota", async t => {
  const row = await turnFixture(await directory(t), 120);
  row.request.expected.maxTurns = row.current.record.handoffSettings.maxTurns = 120;
  row.request.expected.handoffOwner = row.current.record.handoffOwner = "cli-link";
  assert.equal((await row.run()).status, "confirmed");
  assert.equal(row.trace.filter(x => x === "submit:waiting").length, 1);
});

test("both rule categories trip the first-turn breaker without trusting progress from the trigger", async t => {
  const root = await directory(t);
  for (const [error, kind] of [[limit, "turn_limit"], ["不支持上下文压缩", "unsupported_compact"], [limit, null]]) {
    const row = fixture(root);
    row.request.error = error;
    row.request.metrics = { turns: 100 };
    row.current.firstTurn = { relayed: true, completedTurns: 0, failureKind: kind };
    const result = await row.run();
    assertBlocked(result, "first_turn_relay_failure");
    assert.equal(result.stage, "first_turn");
    assert.equal(row.current.firstTurn.failureKind, kind);
    assert.deepEqual(row.trace, ["lock", "unlock"]);
  }
  for (const firstTurn of [{ relayed: true }, { relayed: true, completedTurns: 1, failureKind: "" }]) {
    const missing = fixture(root);
    missing.current.firstTurn = firstTurn;
    assertBlocked(await missing.run(), "relay_progress_unconfirmed");
    assert.deepEqual(missing.trace, ["lock", "unlock"]);
  }
  assert.deepEqual(await readdir(root), []);
});

const mismatches = {
  model: "different", effort: "low", sandbox_policy: { type: "read-only", profileId: ":read-only" },
  approval_policy: { ...settings.approval_policy, mode: "never" }, approvals_reviewer: "auto_review",
  file_system: { ...settings.file_system, fingerprint: "e".repeat(64) }, network: { ...settings.network, mode: "enabled" },
};
for (const [field, value] of Object.entries(mismatches)) {
  test(`parity: ${field} mismatch blocks before any journal, receipt or transport write`, async t => {
    const root = await directory(t), row = fixture(root);
    row.current.targetLaunch[field] = value;
    const result = await row.run();
    assertBlocked(result, "config_parity_failed");
    assert.deepEqual(result.diffs, [{ field, reason: "mismatch" }]);
    assert.deepEqual(row.trace, ["lock", "unlock"]);
    assert.deepEqual(await readdir(root), []);
  });
}

test("injected sources must still prove an empty inbox after submitting and waking become durable", async t => {
  for (const state of ["submitting", "waking"]) {
    const root = await directory(t), row = fixture(root);
    row.deps.readLockedSource = async () => {
      const fresh = structuredClone(row.current);
      if ((await row.journal.get(row.requestId)).state === state) fresh.work.pendingEvents.push({ kind: "mail" });
      return fresh;
    };
    const result = await row.run();
    assert.equal(result.status, "failed");
    assert.equal(result.retryable, false);
    assert.equal((await row.journal.get(row.requestId)).state, state);
    assert.deepEqual(row.trace, ["lock", "prepare:claimed", ...(state === "waking" ? ["stop:submitting"] : []), "unlock"]);
    const before = [...row.trace];
    assert.equal((await row.run()).status, "unknown");
    assert.deepEqual(row.trace, before);
  }
});

test("a stale handoff after reservation is known unsent and never stops, starts, retries or delivers", async t => {
  const root = await directory(t), row = fixture(root);
  row.deps.readLockedSource = async () => {
    const fresh = structuredClone(row.current);
    fresh.work.pendingEvents.push({ kind: "instruction" });
    return fresh;
  };
  const outcome = await row.run();
  assert.equal(outcome.reason, "queue_unconfirmed");
  assert.equal(outcome.status, "failed");
  assert.deepEqual(row.trace, ["lock", "prepare:claimed", "unlock"]);
  assert.equal((await row.journal.recover())[0].outcome, "not_sent");
  assert.deepEqual((await history(root)).map(entry => entry.state), ["claimed"]);
  const receipt = JSON.parse((await readFile(row.file, "utf8")).trim().split("\n").at(-1));
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.stage, "stop_source");
  row.trace.length = 0;
  assertBlocked(await row.run(), "already_requested");
  assert.deepEqual(row.trace, []);
});

test("the final guard and missing transport preflight cannot strand a source", async t => {
  const root = await directory(t), row = fixture(root);
  row.current.work.pendingEvents.push({ kind: "instruction" });
  const result = await row.run();
  assertBlocked(result, "queue_unconfirmed");
  assert.equal(result.stage, "pre_stop");
  assert.deepEqual(row.trace, ["lock", "unlock"]);
  for (const name of ["startTargetSession", "prepareReceipt", "recordReceipt", "submitInitialPrompt"]) {
    const missing = fixture(root);
    delete missing.deps[name];
    assertBlocked(await missing.run(), "invalid_handoff_plan");
  }
  assert.deepEqual(await readdir(root), []);
});

for (const [index, state] of stages.entries()) {
  test(`cold ${state} is classified without a live source, log rewrite or retry`, async t => {
    const root = await directory(t), row = fixture(root);
    // Either identity fences a duplicate: same session with a later turn,
    // or the same turn already claimed by another relay ID.
    const relayId = index % 2 ? row.requestId : "prior-relay";
    const sourceTurnId = index % 2 ? randomUUID() : row.request.expected.turnId;
    await row.journal.claim({ relayId, sourceTurnId });
    for (const step of stages.slice(1, index + 1)) await row.journal.transition(relayId, step);
    const before = await history(root);
    delete row.deps.withSourceLock;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await row.run();
      if (state === "claimed") assertBlocked(result, "already_requested");
      else {
        assert.equal(result.status, "unknown");
        assert.equal(result.needsReview, true);
        assert.equal(result.requestId, relayId);
        assert.equal(result.sourceTurnId, sourceTurnId);
        assert.equal(result.retryable, false);
      }
      assert.equal(result.stage, "recovery");
    }
    assert.deepEqual(row.trace, []);
    assert.deepEqual(await history(root), before);
  });
}

for (const stage of ["submit", "readback"]) {
  test(`ambiguous ${stage} persists unknown, never confirms from an acknowledgement or resends`, async t => {
    const root = await directory(t), row = fixture(root);
    if (stage === "submit") {
      const submit = row.deps.submitInitialPrompt;
      row.deps.submitInitialPrompt = async input => { await submit(input); return false; };
    } else {
      const read = row.deps.readbackTargetSession;
      row.deps.readbackTargetSession = async () => ({ ...await read(), sessionId: randomUUID() });
    }
    const result = await row.run();
    assert.equal(result.status, "unknown");
    assert.equal(result.stage, stage);
    assert.equal(result.retryable, false);
    assert.equal(result.proof, undefined);
    assert.equal(row.trace.includes("read:waiting"), stage === "readback");
    assert.deepEqual((await history(root)).map(r => r.state), [...stages, "unknown"]);
    const before = [...row.trace];
    const again = await row.run();
    assert.equal(again.status, "unknown");
    assert.equal(again.stage, "recovery");
    assert.deepEqual(row.trace, before);
  });
}

test("an unacknowledged final receipt cannot promote the journal to confirmed", async t => {
  const root = await directory(t), row = fixture(root), record = row.deps.recordReceipt;
  row.deps.recordReceipt = receipt => receipt.status === "confirmed" ? false : record(receipt);
  const result = await row.run();
  assert.equal(result.status, "unknown");
  assert.equal(result.reason, "receipt_not_persisted");
  assert.equal(result.proof, undefined);
  assert.deepEqual((await history(root)).map(r => r.state), stages);
  assert.equal((await row.run()).status, "unknown");
  assert.equal(row.trace.filter(event => event === "submit:waiting").length, 1);
});

test("a slow or inconclusive final dispatch check cannot call the sender after its deadline", async t => {
  for (const mode of ["timeout", "error", "missing"]) {
    const root = await directory(t), row = durable(root);
    const release = Promise.withResolvers();
    let pending;
    row.deps.timeoutMs = 25;
    row.deps.confirmHandoffDispatch = async (_, __, signal) => {
      if (mode === "error") throw new Error("private error");
      if (mode === "missing") return undefined;
      pending = signal;
      return release.promise;
    };
    const result = await row.run();
    assert.equal(result.status, "failed");
    assert.equal(result.stage, "submit");
    if (mode === "timeout") assert.equal(pending.aborted, true);
    release.resolve(true);
    assert.equal((await row.review()).delivery, "not_sent");
    assert.equal((await row.journal.get(row.requestId)).state, "not_sent");
    assert.ok(!row.trace.some(s => /^(submit|read):/.test(s)));
    assert.doesNotMatch(JSON.stringify(await row.slots()), /private error/);
    assertBlocked(await row.run(), "already_requested");
  }
});

test("a failed launch cannot invent dispatch milestones or be retried after restart", async t => {
  const root = await directory(t), row = fixture(root);
  row.deps.startTargetSession = () => ({ started: false });
  const result = await row.run();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "start_unconfirmed");
  assert.deepEqual((await history(root)).map(r => r.state), stages.slice(0, 3));
  assert.equal((await row.run()).status, "unknown");
  assert.deepEqual(row.trace, ["lock", "prepare:claimed", "stop:submitting", "unlock"]);
});

test("a lost journal write stops before transport and a corrupt cold replay fails closed", async t => {
  const root = await directory(t), row = fixture(root), prepare = row.deps.prepareReceipt;
  row.deps.prepareReceipt = async receipt => {
    await prepare(receipt);
    await writeFile(path.join(root, ".relay", "2"), "incomplete", { flag: "wx" });
    return true;
  };
  assertBlocked(await row.run(), "receipt_not_persisted");
  assertBlocked(await row.run(), "corrupt_relay_journal");
  assert.deepEqual(row.trace, ["lock", "prepare:claimed", "unlock"]);
});

for (const sameTurn of [true, false]) {
  test(`concurrent ${sameTurn ? "same-turn" : "same-session"} plans elect one claim after cold recovery`, async t => {
    const root = await directory(t), first = fixture(root);
    const second = sameTurn ? first : fixture(root, first.current.session.id);
    const planners = new Set([first, second]);
    const ready = Promise.withResolvers();
    let entered = 0;
    for (const row of planners) {
      const lock = row.deps.withSourceLock;
      row.deps.withSourceLock = async (expected, run) => {
        if (++entered === 2) ready.resolve();
        await ready.promise;
        return lock(expected, run);
      };
    }
    const results = await Promise.all([first.run(), second.run()]);
    assert.deepEqual(results.map(r => r.status).sort(), ["blocked", "confirmed"]);
    assertBlocked(results.find(r => r.status === "blocked"), "already_requested");
    const effects = [...planners].flatMap(row => row.trace.filter(event => event.includes(":")));
    assert.deepEqual(effects, ["prepare:claimed", "stop:submitting", "start:waking", "apply:waking", "submit:waiting", "read:waiting"]);
    assert.deepEqual((await history(root)).map(r => r.state), [...stages, "confirmed"]);
  });
}
