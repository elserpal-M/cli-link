import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { queueCodexRecoveryMessage, readCodexRecoveryReceipt } from "../src/codex-recovery-delivery.mjs";

function fixture(handle = () => undefined) {
  const clientId = randomUUID(), turnId = randomUUID(), queueId = randomUUID(), calls = [];
  const record = { nativeSessionId: randomUUID(), cwd: path.resolve("fixture"), homeDirectory: path.resolve("fixture-home"),
    codexRecovery: { lastAttempt: { turnId, clientUserMessageId: clientId, state: "unconfirmed" } } };
  const deps = { historyTimeoutMs: 50, resolveExecutable: async () => ({ path: "fixture" }), spawnHistory: (_command, args) => {
    assert.deepEqual(args, ["app-server", "--stdio", "-c", "features.plugins=false"]);
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough();
    child.stdin.once("finish", () => child.emit("close", 0));
    child.kill = () => { child.emit("close", 0); return true; };
    child.stdin.on("data", data => {
      const request = JSON.parse(data); calls.push(request);
      if (!request.id) return;
      let response = handle(request, { record, clientId, turnId, queueId, child });
      if (response === "timeout") return;
      response ??= { result: request.method === "initialize" ? {} : request.method === "thread/read"
        ? { thread: { id: record.nativeSessionId, source: "cli", cwd: record.cwd } }
        : request.method === "thread/turns/list" ? { data: [{ id: turnId, status: "failed", items: [], itemsView: "notLoaded" }] }
        : request.method === "thread/queue/add" ? { queuedSubmission: { id: queueId, clientUserMessageId: clientId } }
          : { data: [], nextCursor: null } };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id: request.id, ...response }) + "\n"));
    }); return child;
  } };
  return { record, deps, calls, clientId, turnId, queueId };
}

test("native recovery queue uses the reserved client ID and returns only receipt metadata", async () => {
  const f = fixture();
  const result = await queueCodexRecoveryMessage(f.record, "继续", f.deps);
  assert.deepEqual(result, { state: "queued", queueId: f.queueId, clientUserMessageId: f.clientId, receiptProtocol: "native_client_id" });
  assert.deepEqual(f.calls.at(-1).params, { threadId: f.record.nativeSessionId, clientUserMessageId: f.clientId,
    input: [{ type: "text", text: "继续", text_elements: [] }] });
  assert.equal(f.calls.filter(r => r.method === "thread/queue/add").length, 1);
});

test("preflight failures do not send, and a lost add response cannot fall back or replay", async t => {
  for (const scenario of ["queue-pending", "wrong-thread", "new-turn", "preflight-timeout", "add-timeout", "wrong-receipt"]) await t.test(scenario, async () => {
    const f = fixture((r, x) => {
      if (scenario === "queue-pending" && r.method === "thread/queue/list") return { result: { data: [{ id: randomUUID() }] } };
      if (scenario === "wrong-thread" && r.method === "thread/read") return { result: { thread: { id: randomUUID() } } };
      if (scenario === "new-turn" && r.method === "thread/turns/list") return { result: { data: [{ id: randomUUID(), status: "failed" }] } };
      if (scenario === "preflight-timeout" && r.method === "thread/queue/list") return "timeout";
      if (scenario === "add-timeout" && r.method === "thread/queue/add") return "timeout";
      if (scenario === "wrong-receipt" && r.method === "thread/queue/add") return { result: { queuedSubmission: { id: x.queueId, clientUserMessageId: randomUUID() } } };
    });
    f.deps.queueLegacyMessage = () => assert.fail("must not fall back");
    const result = await queueCodexRecoveryMessage(f.record, "继续", f.deps);
    const attempted = ["add-timeout", "wrong-receipt"].includes(scenario);
    assert.equal(result.state, attempted ? "unconfirmed" : "not_sent");
    assert.equal(f.calls.filter(r => r.method === "thread/queue/add").length, attempted ? 1 : 0);
  });
});

test("legacy fallback requires an explicit unsupported method before any native add", async t => {
  for (const method of ["thread/queue/list", "thread/queue/add"]) await t.test(method, async () => {
    const f = fixture(r => r.method === method ? { error: { code: -32601, message: "PRIVATE" } } : undefined);
    let fallback = 0; f.deps.queueLegacyMessage = async () => { fallback++; return { state: "queued" }; };
    const result = await queueCodexRecoveryMessage(f.record, "继续", f.deps);
    assert.equal(fallback, method === "thread/queue/list" ? 1 : 0);
    assert.equal(result.state, method === "thread/queue/list" ? "queued" : "unconfirmed");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  });
});

test("receipt lookup distinguishes pending, consumed and unrelated input without returning content", async t => {
  for (const scenario of ["pending", "received", "wrong-client", "wrong-thread", "same-turn", "legacy"]) await t.test(scenario, async () => {
    const receivedTurn = randomUUID(), receivedItem = randomUUID();
    const f = fixture((r, x) => {
      if (scenario === "wrong-thread" && r.method === "thread/read") return { result: { thread: { id: randomUUID() } } };
      if (scenario === "pending" && r.method === "thread/queue/list") return { result: { data: [{ id: x.queueId, clientUserMessageId: x.clientId, input: "PRIVATE" }], nextCursor: null } };
      if (r.method === "thread/turns/list") return { result: { data: [{ id: scenario === "same-turn" ? x.turnId : receivedTurn,
        itemsView: "summary", items: [{ type: "userMessage", id: receivedItem,
          clientId: scenario === "wrong-client" ? randomUUID() : x.clientId, content: "PRIVATE" }] }], nextCursor: null } };
    });
    if (scenario === "legacy") delete f.record.codexRecovery.lastAttempt.clientUserMessageId;
    const result = await readCodexRecoveryReceipt(f.record, f.record.codexRecovery.lastAttempt, f.deps);
    assert.equal(result.state, ["pending", "received"].includes(scenario) ? scenario : "unconfirmed");
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    assert.equal(f.calls.some(r => r.method === "thread/queue/add" || r.method === "turn/start"), false);
  });
});

test("receipt reads are bounded and stop at the attempted turn", async () => {
  const f = fixture(r => ["thread/queue/list", "thread/turns/list"].includes(r.method)
    ? { result: { data: [], nextCursor: "more" } } : undefined);
  assert.equal((await readCodexRecoveryReceipt(f.record, f.record.codexRecovery.lastAttempt, f.deps)).state, "unconfirmed");
  assert.equal(f.calls.filter(r => r.method === "thread/queue/list").length, 4);
  assert.equal(f.calls.filter(r => r.method === "thread/turns/list").length, 4);
});
