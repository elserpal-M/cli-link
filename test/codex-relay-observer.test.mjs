import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readCodexRelayHandoff } from "../src/codex-relay-observer.mjs";
import { evaluateSessionHandoffThreshold } from "../src/codex-session-metrics.mjs";

const sessionId = randomUUID(), turnId = randomUUID(), target = randomUUID();
const input = { handoffOwner: "codex-relay", sessionId, turnId };
const successor = { sessionId, relayTurnId: turnId, relayStatus: "confirmed", latestSessionId: target,
  latest: { sessionId: target, status: "running", assistantTurns: 900, qualified: true } };
const read = row => readCodexRelayHandoff(input, { fetch: async () => Response.json({ sessions: [row] }) });

test("no polling or network defaults and no query for unselected, invalid, or partial identities", async () => {
  let calls = 0;
  for (const change of [{ handoffOwner: "cli-link" }, { handoffOwner: undefined }, { handoffOwner: "other" },
    { sessionId: "" }, { turnId: null }, { sessionId: "../private" }]) {
    const result = await readCodexRelayHandoff({ ...input, ...change }, { fetch: () => { calls++; } });
    assert.ok(["off", "unknown"].includes(result.status));
  }
  assert.equal(calls, 0);
  assert.equal((await readCodexRelayHandoff(input)).status, "unknown");
});

test("one bounded batch query, no transcript, no follow-up writes or delivery claim", async () => {
  const calls = [];
  const result = await readCodexRelayHandoff({ ...input, title: "PRIVATE", prompt: "PRIVATE", url: "https://unused.invalid/" }, {
    fetch: async (url, options) => {
      calls.push({ url, ...options });
      return Response.json({ sessions: [{ ...successor, title: "PRIVATE", qualified: true, assistantTurns: 1000 }],
        deliveries: [{ status: "confirmed", sessionId: target }] });
    },
  });
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, "http://127.0.0.1:17321/api/sessions/batch");
  assert.equal(call.method, "POST");
  assert.equal(call.redirect, "error");
  assert.equal(call.credentials, "omit");
  assert.ok(call.signal instanceof AbortSignal);
  assert.deepEqual(call.headers, { "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(call.body), { sessionIds: [sessionId] });
  assert.deepEqual(result, { source: "codex-relay", status: "reported", latestSessionId: target, activity: "running" });
  assert.equal(evaluateSessionHandoffThreshold({ ...result, available: true, reason: null, turns: 1000,
    turnsConfidence: "verified", lastInputTokens: 100000 }, { maxTurns: 100, maxInputTokens: 20000 }).shouldHandoff, false);
});

test("cancellation reaches the single query and discards even an otherwise valid report", async () => {
  const owner = new AbortController();
  let calls = 0, signal;
  const deps = { signal: owner.signal, fetch: async (_, options) => {
    signal = options.signal;
    calls++;
    owner.abort();
    return Response.json({ sessions: [successor] });
  } };
  assert.equal((await readCodexRelayHandoff(input, deps)).status, "unknown");
  assert.equal(signal.aborted, true);
  assert.equal((await readCodexRelayHandoff(input, deps)).status, "unknown");
  assert.equal(calls, 1);
});

const unavailable = { source: "codex-relay", status: "unknown" };

test("relay deadline ends a stalled request even when the transport ignores abort", async () => {
  const reply = Promise.withResolvers();
  let signal, timer, calls = 0;
  const started = performance.now();
  const check = readCodexRelayHandoff(input, { fetch(_, options) {
    calls++;
    signal = options.signal;
    return reply.promise;
  } });
  try {
    const watchdog = new Promise(resolve => { timer = setTimeout(resolve, 5000, "still waiting"); });
    assert.deepEqual(await Promise.race([check, watchdog]), unavailable);
    assert.ok(performance.now() - started >= 2400);
    assert.equal(signal.aborted, true);
    assert.equal(calls, 1);
  } finally {
    clearTimeout(timer);
    reply.reject(new Error("late rejection"));
    await nextTurn();
  }
});

test("relay deadline cancels a delayed reply without forwarding the caller's private reason", async () => {
  const owner = new AbortController(), reply = Promise.withResolvers();
  let signal, cancelled = false;
  const check = readCodexRelayHandoff(input, { signal: owner.signal, fetch(_, options) {
    signal = options.signal;
    return reply.promise;
  } });
  owner.abort(new Error("PRIVATE"));
  const result = await Promise.race([check, nextTurn("still waiting")]);
  reply.resolve(new Response(new ReadableStream({ cancel() { cancelled = true; } }),
    { headers: { "Content-Type": "application/json" } }));
  await nextTurn();
  assert.deepEqual(result, unavailable);
  assert.equal(cancelled, true);
  assert.equal(signal.aborted, true);
  assert.doesNotMatch(String(signal.reason), /PRIVATE/);
  assert.equal(getEventListeners(owner.signal, "abort").length, 0);
});

test("relay deadline cancels a blocked body without waiting for stream cleanup", async () => {
  const owner = new AbortController(), started = Promise.withResolvers(), cleanup = Promise.withResolvers();
  let stream, cancelled = false;
  const body = new ReadableStream({
    pull(controller) { stream = controller; started.resolve(); },
    cancel() { cancelled = true; return cleanup.promise; },
  }, { highWaterMark: 0 });
  const check = readCodexRelayHandoff(input, { signal: owner.signal,
    fetch: () => new Response(body, { headers: { "Content-Type": "application/json" } }) });
  await started.promise;
  try {
    owner.abort();
    assert.deepEqual(await Promise.race([check, nextTurn("still waiting")]), unavailable);
    await nextTurn();
    assert.equal(cancelled, true);
  } finally {
    if (!cancelled) stream.close();
    cleanup.resolve();
    await nextTurn();
  }
  assert.equal(body.locked, false);
});

test("relay deadline drops invalid responses immediately even if cancel never finishes", async () => {
  const cleanup = Promise.withResolvers();
  let cancelled = false;
  const check = readCodexRelayHandoff(input, { fetch: () => new Response(new ReadableStream({
    cancel() { cancelled = true; return cleanup.promise; },
  }), { status: 503 }) });
  try {
    assert.deepEqual(await Promise.race([check, nextTurn("still waiting")]), unavailable);
    assert.equal(cancelled, true);
  } finally { cleanup.resolve(); }
});

test("relay deadline detaches completed queries and preserves split UTF-8 responses at the byte limit", async () => {
  const owner = new AbortController();
  const raw = JSON.stringify({ sessions: [successor], title: "月" });
  const bytes = Buffer.from(raw + " ".repeat(65536 - Buffer.byteLength(raw)));
  const split = bytes.indexOf("月") + 1;
  const fetch = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(bytes.subarray(0, split));
    controller.enqueue(bytes.subarray(split));
    controller.close();
  } }), { headers: { "Content-Type": "application/json" } });
  assert.equal((await readCodexRelayHandoff(input, { fetch, signal: owner.signal })).status, "reported");
  assert.equal(getEventListeners(owner.signal, "abort").length, 0);
});

test("pending, none and ambiguous replies never nominate a successor", async () => {
  assert.equal((await read({ sessionId, relayStatus: "none" })).status, "none");
  for (const latest of [{ sessionId: target }, { sessionId, error: "PRIVATE" }, {}])
    assert.equal((await read({ sessionId, relayStatus: "none", latest })).status, "unknown");
  assert.deepEqual(await read({ ...successor, relayStatus: "pending" }), { source: "codex-relay", status: "pending" });
  for (const change of [{ sessionId: target }, { relayTurnId: undefined }, { relayTurnId: randomUUID() },
    { latestSessionId: sessionId }, { latest: null }, { latest: { sessionId: randomUUID() } },
    { latest: { sessionId: target, error: "PRIVATE" } }, { error: "PRIVATE" }, { relayStatus: "ambiguous" },
    { relayStatus: "cycle" }, { relayStatus: "limit" }, { relayStatus: "none" }])
    assert.deepEqual(await read({ ...successor, ...change }), { source: "codex-relay", status: "unknown" });
});

test("missing, duplicate, redirected, malformed, oversized and failed replies stay unknown without retry", async () => {
  for (const reply of [
    () => Response.json({ deliveries: [{ status: "confirmed" }] }),
    () => Response.json({ sessions: [successor, successor] }),
    () => Response.json({ sessions: [successor] }, { status: 503 }),
    () => Response.redirect("https://unused.invalid/"),
    () => new Response(JSON.stringify({ sessions: [successor] })),
    () => new Response("{", { headers: { "Content-Type": "application/json" } }),
    () => Response.json({ sessions: [successor], extra: "x".repeat(65536) }),
    () => { throw new Error("PRIVATE"); },
  ]) {
    let calls = 0;
    const result = await readCodexRelayHandoff(input, { fetch: async () => { calls++; return reply(); } });
    assert.deepEqual(result, { source: "codex-relay", status: "unknown" });
    assert.equal(calls, 1);
  }
});
