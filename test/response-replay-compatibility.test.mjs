import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { gzipSync, deflateSync, brotliCompressSync } from "node:zlib";
import test from "node:test";
import { stripReplayItemIds, prepareReplayRequest, readReplayRequest } from "../src/response-replay-compatibility.mjs";
import { startChannelDiagnostics, diagnosticLocation, stopChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { omitReasoningCiphertext, omitFunctionOutputCiphertext, serializeWebSearchHistory, serializeUnsolicitedToolOutputs } from "../src/response-replay-fallback.mjs";

const request = () => ({ model: "fixture", store: false, stream: true, previous_response_id: "resp_KEEP",
  conversation: { id: "conv_KEEP" }, metadata: { id: "business_KEEP" }, include: ["reasoning.encrypted_content"], input: [
    { type: "message", id: "msg_REMOVE", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "PRIVATE_TEXT", annotations: [{ id: "annotation_KEEP" }] }] },
    { type: "reasoning", id: "rs_REMOVE", summary: [], encrypted_content: "PRIVATE_CIPHERTEXT" },
    { type: "function_call", id: "fc_REMOVE", call_id: "call_KEEP", name: "fixture", namespace: "functions", arguments: '{"id":"argument_KEEP"}' },
    { type: "function_call_output", id: "fo_REMOVE", call_id: "call_KEEP", output: [{ type: "input_text", text: '{"id":"result_KEEP"}' }] },
    { type: "custom_tool_call", id: "ct_REMOVE", call_id: "custom_KEEP", name: "fixture", input: "PRIVATE_INPUT" },
    { type: "custom_tool_call_output", id: "co_REMOVE", call_id: "custom_KEEP", output: "PRIVATE_OUTPUT" },
    { role: "user", id: "local_REMOVE", content: [{ type: "input_image", file_id: "file_KEEP" }] },
    { type: "item_reference", id: "reference_KEEP" },
    { type: "compaction", id: "compact_KEEP", encrypted_content: "OPAQUE_KEEP" },
    { type: "reasoning", id: "reasoning_reference_KEEP", summary: [] },
    { type: "message", id: "message_reference_KEEP", role: "assistant", content: [] },
    { type: "future_item", id: "future_KEEP", content: "KEEP" },
  ] });

test("only complete inline replay identities are removed; content, reasoning and tool links remain exact", () => {
  const original = request(), before = structuredClone(original), result = stripReplayItemIds(original);
  assert.equal(result.removedIds, 7);
  const expected = structuredClone(original);
  expected.input.slice(0, 7).forEach(item => delete item.id);
  assert.deepEqual(result.request, expected);
  assert.deepEqual(original, before);
  assert.equal(result.request.input[0].content, original.input[0].content);
  assert.equal(result.request.input[1].encrypted_content, original.input[1].encrypted_content);
  assert.equal(result.request.input[2].call_id, result.request.input[3].call_id);
  assert.equal(result.request.input[4].call_id, result.request.input[5].call_id);
  assert.equal(result.request.input[7], original.input[7]);
  assert.deepEqual(stripReplayItemIds(result.request), { request: result.request, removedIds: 0 });
});

test("named inline function outputs do not retain a storage ID when call_id is absent", () => {
  const original = { input: [
    { type: "function_call_output", id: "fo_REMOVE", name: "send_message_to_thread", namespace: "codex_app", output: "VISIBLE_KEEP" },
    { type: "function_call_output", id: "fo_EMPTY_REMOVE", name: "tool", output: "" },
    { type: "function_call_output", id: "reference_KEEP", name: "tool" },
    { type: "function_call_output", id: "unknown_KEEP", output: "KEEP" },
    { type: "custom_tool_call_output", id: "custom_KEEP", name: "tool", output: "KEEP" },
  ] };
  const before = structuredClone(original), expected = structuredClone(original);
  delete expected.input[0].id; delete expected.input[1].id;
  assert.deepEqual(stripReplayItemIds(original), { request: expected, removedIds: 2 });
  assert.deepEqual(original, before);
});

test("no-op requests retain object and wire bytes, and unknown encodings or malformed JSON are passed through", () => {
  for (const value of [null, [], {}, { input: "text" }, { input: [{ type: "item_reference", id: "KEEP" }] }])
    assert.equal(stripReplayItemIds(value).request, value);
  const plain = Buffer.from(' { "input": "PRIVATE_NOOP" }\n');
  const compressed = gzipSync(plain);
  assert.equal(prepareReplayRequest(plain, undefined, 1024).body, plain);
  assert.equal(prepareReplayRequest(compressed, "gzip", 1024).body, compressed);
  const invalid = Buffer.from("not-json");
  assert.deepEqual(prepareReplayRequest(invalid, "identity", 1024), { body: invalid, changed: false, removedIds: 0, skipped: "body_not_json" });
  assert.equal(prepareReplayRequest(invalid, "unknown", 1024).skipped, "unsupported_encoding");
  assert.equal(prepareReplayRequest(invalid, "__proto__", 1024).body, invalid);
  assert.equal(prepareReplayRequest(invalid, "gzip", 1024).skipped, "body_not_decoded");
});

const searches = () => [
  { type: "web_search_call", id: "ws_search_REMOVE", status: "completed", action: { type: "search", query: "PRIVATE_QUERY", queries: ["PRIVATE_QUERY"], sources: [{ id: "source_KEEP", url: "https://example.invalid/" }] } },
  { type: "web_search_call", id: "ws_queries_REMOVE", status: "completed", action: { type: "search", queries: ["PRIVATE_QUERY_1", "PRIVATE_QUERY_2"] } },
  { type: "web_search_call", id: "ws_open_REMOVE", status: "completed", action: { type: "open_page", url: "https://example.invalid/page" } },
  { type: "web_search_call", id: "ws_find_REMOVE", status: "completed", action: { type: "find_in_page", url: "https://example.invalid/page", pattern: "PRIVATE_PATTERN" } },
];

test("completed web search actions replay without storage IDs while their complete payload remains exact", () => {
  const original = { input: searches() }, before = structuredClone(original), result = stripReplayItemIds(original);
  assert.equal(result.removedIds, 4);
  const expected = structuredClone(original);
  for (const item of expected.input) delete item.id;
  assert.deepEqual(result.request, expected);
  assert.deepEqual(original, before);
  for (let index = 0; index < original.input.length; index++)
    assert.equal(result.request.input[index].action, original.input[index].action);
  assert.deepEqual(stripReplayItemIds(result.request), { request: result.request, removedIds: 0 });
});

test("incomplete, reference-only and unknown web search actions preserve their IDs", () => {
  const input = [
    { type: "web_search_call", id: "ws_ref_KEEP", status: "completed" },
    { type: "web_search_call", id: "ws_empty_KEEP", status: "completed", action: { type: "search" } },
    { type: "web_search_call", id: "ws_queries_KEEP", status: "completed", action: { type: "search", queries: [] } },
    { type: "web_search_call", id: "ws_bad_queries_KEEP", status: "completed", action: { type: "search", queries: [null] } },
    { type: "web_search_call", id: "ws_open_KEEP", status: "completed", action: { type: "open_page" } },
    { type: "web_search_call", id: "ws_find_KEEP", status: "completed", action: { type: "find_in_page", url: "https://example.invalid/" } },
    { type: "web_search_call", id: "ws_future_KEEP", status: "completed", action: { type: "future", query: "KEEP" } },
    ...["in_progress", "searching", "failed", undefined].map(status => ({ ...searches()[0], status })),
  ];
  const original = { input };
  assert.deepEqual(stripReplayItemIds(original), { request: original, removedIds: 0 });
  assert.equal(stripReplayItemIds(original).request, original);
});

test("gzip, deflate and Brotli are transformed without altering the retained payload", () => {
  const original = request();
  for (const [encoding, compress] of [["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync]]) {
    const result = prepareReplayRequest(compress(Buffer.from(JSON.stringify(original))), encoding, 65536);
    assert.equal(result.removedIds, 7);
    assert.equal(result.changed, true);
    assert.deepEqual(JSON.parse(result.body), stripReplayItemIds(original).request);
  }
});

test("buffering is bounded before forwarding", async () => {
  const incoming = Readable.from([Buffer.from("12345"), Buffer.from("67890")]);
  incoming.headers = {};
  await assert.rejects(readReplayRequest(incoming, 8), { code: "replay_request_too_large" });
});

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10)); }
}
async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-replay-")), received = [];
  const responseBytes = Buffer.from('data: {"type":"response.completed","response":{"status":"completed","output":[{"id":"msg_SERVER_KEEP","type":"message"}]}}\n\ndata: [DONE]\n\n');
  const server = http.createServer((req, res) => {
    const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      received.push({ headers: req.headers, url: req.url, body: Buffer.concat(chunks) });
      if (options.respond) return options.respond(req, res, received);
      res.writeHead(options.status ?? 200, { "content-type": "text/event-stream", "x-fixture": "kept" });
      res.end(options.responseBytes ?? responseBytes);
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const identity = { project: "fixture", terminalId: randomUUID(), runId: randomUUID() };
  const relay = await startChannelDiagnostics({ root, ...identity,
    channel: { id: "fixture", name: "fixture", host: "fixture.invalid", model: "fixture", protocol: "responses" },
    upstream: "http://127.0.0.1:" + server.address().port + "/v1", replayCompatibility: options.compatibility ?? true,
    canStop: async () => true, context: async () => ({ taskAssociation: "none" }) });
  t.after(async () => {
    await relay.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, identity, relay, received, responseBytes: options.responseBytes ?? responseBytes };
}
function exchange(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "POST", agent: false, signal: AbortSignal.timeout(7000),
      headers: { authorization: "Bearer PRIVATE_KEY", "content-type": "application/json", "content-length": body.length, ...headers } }, res => {
      const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject); req.end(body);
  });
}

const sessionError = "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id [trace_id=PRIVATE code=30013]";

test("409 replaces only upstream binding, preserves visible history and reuses the replacement on later turns", async t => {
  for (const encoding of ["plain", "json", "gzip"]) await t.test(encoding, async t => {
    const session = randomUUID(); let rejected = false;
    const error = encoding === "plain" ? Buffer.from(sessionError) : Buffer.from(JSON.stringify({ error: { type: "invalid_request_error", code: 30013, message: sessionError } }));
    const f = await fixture(t, { respond: (req, res) => {
      if (!rejected) {
        rejected = true;
        res.writeHead(409, { "content-type": encoding === "plain" ? "text/plain" : "application/json", ...(encoding === "gzip" ? { "content-encoding": "gzip" } : {}) });
        res.end(encoding === "gzip" ? gzipSync(error) : error);
      } else { res.writeHead(200, { "content-type": "text/event-stream" }); res.end('data: {"type":"response.completed"}\n\n'); }
    } });
    const original = { ...request(), prompt_cache_key: session }, before = structuredClone(original);
    const body = gzipSync(Buffer.from(JSON.stringify(original)));
    const headers = { session_id: session, "x-codex-session-id": session, "x-codex-turn-metadata": JSON.stringify({ thread_id: session, turn_id: "KEEP_TURN", arbitrary: "KEEP" }), "content-encoding": "gzip" };
    assert.equal((await exchange(f.relay.baseUrl + "/responses", body, headers)).status, 200);
    assert.equal(f.received.length, 2);
    const retry = f.received[1], alias = retry.headers.session_id;
    assert.notEqual(alias, session); assert.match(alias, /^[0-9a-f-]{36}$/);
    assert.equal(retry.headers["x-codex-session-id"], alias);
    assert.deepEqual(JSON.parse(retry.headers["x-codex-turn-metadata"]), { thread_id: alias, turn_id: "KEEP_TURN", arbitrary: "KEEP" });
    assert.deepEqual(JSON.parse(retry.body), { ...omitReasoningCiphertext(stripReplayItemIds(original).request).request, prompt_cache_key: alias });
    assert.equal(retry.headers.authorization, "Bearer PRIVATE_KEY"); assert.equal(retry.headers["content-encoding"], undefined);
    assert.equal(Number(retry.headers["content-length"]), retry.body.length);
    assert.deepEqual(original, before);
    assert.equal((await exchange(f.relay.baseUrl + "/responses", body, headers)).status, 200);
    assert.equal(f.received.length, 3); assert.equal(f.received[2].headers.session_id, alias);
    assert.equal(JSON.parse(f.received[2].body).prompt_cache_key, alias);
    // Different callers/models/native chats retain their own binding.
    for (const change of [{ authorization: "Bearer OTHER_KEY" }, { session_id: randomUUID(), "x-codex-session-id": undefined, "x-codex-turn-metadata": undefined }]) {
      const nextHeaders = { ...headers, ...change };
      for (const key of Object.keys(nextHeaders)) if (nextHeaders[key] === undefined) delete nextHeaders[key];
      await exchange(f.relay.baseUrl + "/responses", body, nextHeaders);
      assert.equal(f.received.at(-1).headers.session_id, nextHeaders.session_id);
    }
    await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify({ ...original, model: "other-model" })), { session_id: session });
    assert.equal(f.received.at(-1).headers.session_id, session);
    await until(() => f.relay.snapshot().records.length === 5); await f.relay.flush();
    const record = f.relay.snapshot().records[0];
    assert.equal(record.request.replay_session_rebound, true); assert.equal(record.request.replay_fallback_attempts, 1);
    assert.equal(record.request.replay_ciphertexts_removed, 1); assert.equal(record.result.http_status, 200);
    assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|CIPHERTEXT|session binding invalidated|OTHER_KEY/);
  });
});

test("session recovery works without ciphertext and can replace a later invalidated alias", async t => {
  const session = randomUUID(), invalid = new Set([session]);
  const f = await fixture(t, { respond: (req, res) => {
    res.writeHead(invalid.has(req.headers.session_id) ? 409 : 200, { "content-type": "text/plain" });
    res.end(invalid.has(req.headers.session_id) ? sessionError : "OK");
  } });
  const body = Buffer.from(JSON.stringify({ model: "fixture", prompt_cache_key: session, input: [{ role: "user", content: "KEEP" }] }));
  const headers = { session_id: session, "x-codex-turn-metadata": "null" };
  assert.equal((await exchange(f.relay.baseUrl + "/responses", body, headers)).status, 200);
  const first = f.received.at(-1).headers.session_id; invalid.add(first);
  assert.equal((await exchange(f.relay.baseUrl + "/responses", body, headers)).status, 200);
  assert.equal(f.received.length, 4);
  const retry = f.received.at(-1); assert.notEqual(retry.headers.session_id, first);
  assert.equal(JSON.parse(retry.body).prompt_cache_key, retry.headers.session_id);
});

test("concurrent rejection of one binding converges on one replacement", async t => {
  const session = randomUUID(), held = [];
  const f = await fixture(t, { respond: (req, res) => {
    if (req.headers.session_id === session) {
      held.push(res);
      if (held.length === 2) for (const response of held) { response.writeHead(409); response.end(sessionError); }
    } else { res.writeHead(200); res.end("OK"); }
  } });
  const body = Buffer.from(JSON.stringify({ input: [] }));
  const responses = await Promise.all([1, 2].map(() => exchange(f.relay.baseUrl + "/responses", body, { session_id: session })));
  assert.deepEqual(responses.map(r => r.status), [200, 200]); assert.equal(f.received.length, 4);
  assert.equal(f.received[2].headers.session_id, f.received[3].headers.session_id);
});

test("409 recovery is bounded and unknown, oversized, disabled or unidentified exchanges stay transparent", async t => {
  for (const mode of ["repeat", "generic", "quota", "auth", "large", "disabled", "missing", "conflict", "status200", "status400"]) await t.test(mode, async t => {
    const session = randomUUID();
    const error = Buffer.from(mode === "generic" ? "Conflict code=30013" : sessionError + (mode === "quota" ? " insufficient_quota" : mode === "auth" ? " authentication failed" : mode === "large" ? "x".repeat(65536) : ""));
    const status = mode === "status200" ? 200 : mode === "status400" ? 400 : 409;
    const f = await fixture(t, { compatibility: mode !== "disabled", respond: (req, res) => { res.writeHead(status, { "content-type": "text/plain" }); res.end(error); } });
    const headers = mode === "missing" ? {} : { session_id: session, ...(mode === "conflict" ? { "x-codex-session-id": randomUUID() } : {}) };
    const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify({ input: [] })), headers);
    assert.equal(response.status, status); assert.deepEqual(response.body, error);
    assert.equal(f.received.length, mode === "repeat" ? 2 : 1);
  });
});

test("enabled relay rewrites once and passes SSE, headers, authentication and returned IDs through unchanged", async t => {
  const f = await fixture(t), original = request(), body = gzipSync(Buffer.from(JSON.stringify(original)));
  const response = await exchange(f.relay.baseUrl + "/responses?fixture=1", body, { "content-encoding": "gzip", "user-agent": "native-fixture" });
  assert.equal(response.status, 200); assert.deepEqual(response.body, f.responseBytes);
  assert.equal(response.headers["x-fixture"], "kept"); assert.equal(f.received.length, 1);
  const incoming = f.received[0];
  assert.equal(incoming.url, "/v1/responses?fixture=1"); assert.equal(incoming.headers.authorization, "Bearer PRIVATE_KEY");
  assert.equal(incoming.headers["user-agent"], "native-fixture"); assert.equal(incoming.headers["content-encoding"], undefined);
  assert.equal(Number(incoming.headers["content-length"]), incoming.body.length);
  assert.deepEqual(JSON.parse(incoming.body), stripReplayItemIds(original).request);
  await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
  assert.equal(f.relay.snapshot().replayCompatibility, true);
  assert.equal(f.relay.snapshot().records[0].request.replay_item_ids_removed, 7);
  const saved = await readFile(diagnosticLocation(f.root, f.identity), "utf8");
  assert.doesNotMatch(saved, /PRIVATE|CIPHERTEXT|call_KEEP|custom_KEEP|msg_REMOVE|business_KEEP|SERVER_KEEP/);
});

test("replaying completed web search actions avoids an old-ID rejection in one upstream exchange", async t => {
  const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  const f = await fixture(t, { respond: (_req, res, received) => {
    const rejected = JSON.parse(received.at(-1).body).input.some(item => item.type === "web_search_call" && item.id);
    res.writeHead(rejected ? 400 : 200, { "content-type": rejected ? "application/json" : "text/event-stream" });
    res.end(rejected ? '{"error":{"type":"invalid_request_error","message":"The requested item was created under a different Azure OpenAI resource. Use the same resource that created the item to access it."}}' : success);
  } });
  const original = { input: [...searches(), { role: "user", content: "PRIVATE_VISIBLE_HISTORY" }] };
  for (const route of ["/responses", "/responses/compact"]) {
    const response = await exchange(f.relay.baseUrl + route, gzipSync(Buffer.from(JSON.stringify(original))), { "content-encoding": "gzip" });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, success);
  }
  assert.equal(f.received.length, 2);
  const expected = structuredClone(original);
  for (const item of expected.input) if (item.type === "web_search_call") delete item.id;
  for (const incoming of f.received) assert.deepEqual(JSON.parse(incoming.body), expected);
  await until(() => f.relay.snapshot().records.length === 2); await f.relay.flush();
  for (const record of f.relay.snapshot().records) {
    assert.equal(record.request.replay_item_ids_removed, 4);
    assert.equal(record.request.replay_fallback_attempts, undefined);
  }
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|ws_search|source_KEEP|example\.invalid/);
});

test("an explicit ciphertext rejection retries once before output, retaining visible content and healthy SSE", async t => {
  const rejection = gzipSync(Buffer.from(JSON.stringify({ error: { code: "invalid_encrypted_content", message: "PRIVATE" } })));
  const success = Buffer.from('data: {"type":"response.completed","response":{"id":"resp_KEEP","status":"completed"}}\n\ndata: [DONE]\n\n');
  const f = await fixture(t, { respond: (_req, res, received) => {
    res.writeHead(received.length === 1 ? 400 : 200, received.length === 1
      ? { "content-type": "application/json", "content-encoding": "gzip", "content-length": rejection.length }
      : { "content-type": "text/event-stream", "x-fixture": "final" });
    res.end(received.length === 1 ? rejection : success);
  } });
  const original = request(), response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
  assert.equal(response.status, 200); assert.deepEqual(response.body, success); assert.equal(response.headers["x-fixture"], "final");
  assert.equal(f.received.length, 2);
  const first = JSON.parse(f.received[0].body), second = JSON.parse(f.received[1].body);
  assert.ok(first.input.some(item => item.type === "reasoning" && item.encrypted_content));
  const expected = structuredClone(first);
  for (const item of expected.input) if (item.type === "reasoning" && item.encrypted_content) { delete item.id; delete item.encrypted_content; }
  assert.deepEqual(second, expected);
  assert.equal(Number(f.received[1].headers["content-length"]), f.received[1].body.length);
  assert.equal(f.received[1].headers.authorization, "Bearer PRIVATE_KEY");
  await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
  const saved = f.relay.snapshot(); assert.equal(saved.records[0].request.replay_fallback_attempts, 1);
  assert.equal(saved.records[0].request.replay_ciphertexts_removed, 1);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE|CIPHERTEXT|call_KEEP|business_KEEP/);
});

test("the hub's unavailable bound account is rescued by the same single ciphertext retry", async t => {
  // Regression case from a relay observation on 2026-11-01.
  const rejection = Buffer.from(JSON.stringify({ error: { message: "the upstream account bound to this conversation is unavailable; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=PRIVATE]", type: "invalid_request_error", param: "", code: null } }));
  const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  const f = await fixture(t, { respond: (_req, res, received) => {
    const bound = JSON.parse(received.at(-1).body).input.some(item => item.type === "reasoning" && item.encrypted_content);
    res.writeHead(bound ? 400 : 200, { "content-type": "text/event-stream" }); res.end(bound ? rejection : success);
  } });
  const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(request())));
  assert.equal(response.status, 200); assert.deepEqual(response.body, success); assert.equal(f.received.length, 2);
  await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
  const [record] = f.relay.snapshot().records;
  assert.equal(record.request.replay_fallback_attempts, 1); assert.equal(record.request.replay_ciphertexts_removed, 1);
  assert.doesNotMatch(JSON.stringify(f.relay.snapshot()), /PRIVATE|CIPHERTEXT|account bound/);
});

test("a retry that cannot reach the upstream reports the relay failure, not the retried 400", async t => {
  const rejection = Buffer.from(JSON.stringify({ error: { code: "invalid_encrypted_content" } }));
  const f = await fixture(t, { respond: (req, res, received) => {
    if (received.length > 1) return req.socket.destroy();
    res.writeHead(400, { "content-type": "application/json", "content-length": rejection.length }); res.end(rejection);
  } });
  const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(request())));
  assert.equal(response.status, 502); assert.equal(f.received.length, 2);
  const error = JSON.parse(response.body).error;
  assert.equal(error.code, "upstream_connection_failed"); assert.equal(error.phase, "awaiting_response");
  await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
  const [record] = f.relay.snapshot().records;
  assert.equal(record.request.replay_fallback_attempts, 1);
  // 被重试掉的 400 不能留下来，否则看起来像上游回过响应头。
  assert.equal(record.result.relay_status, 502); assert.equal(record.result.http_status, undefined);
  assert.equal(record.result.first_byte_ms, undefined); assert.equal(record.result.transport_error, "upstream_connection_failed");
});

test("mixed-account historical ciphertext is omitted once while visible history and tool links remain", async t => {
  const rejection = Buffer.from(JSON.stringify({ error: { message: "historical encrypted reasoning belongs to multiple upstream accounts; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=PRIVATE]", type: "invalid_request_error", param: "", code: null } }));
  const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  for (const failAgain of [false, true]) {
    const f = await fixture(t, { respond: (_req, res, received) => {
      const reject = received.length === 1 || failAgain;
      res.writeHead(reject ? 400 : 200, { "content-type": "text/event-stream" });
      res.end(reject ? rejection : success);
    } });
    const original = request();
    original.input.push({ type: "reasoning", id: "rs_SECOND", encrypted_content: "PRIVATE_SECOND_ACCOUNT",
      summary: [{ type: "summary_text", text: "PRIVATE_VISIBLE_SUMMARY" }] });
    const before = structuredClone(original);
    const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(response.status, failAgain ? 400 : 200);
    assert.deepEqual(response.body, failAgain ? rejection : success);
    assert.equal(f.received.length, 2, "a rejected fallback never creates a third request");
    const first = JSON.parse(f.received[0].body), expected = structuredClone(first);
    assert.equal(first.input.filter(item => item.type === "reasoning" && item.encrypted_content).length, 2);
    for (const item of expected.input) if (item.type === "reasoning" && item.encrypted_content) { delete item.id; delete item.encrypted_content; }
    assert.deepEqual(JSON.parse(f.received[1].body), expected);
    assert.deepEqual(original, before);
    assert.equal(f.received[1].headers.authorization, "Bearer PRIVATE_KEY");
    await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
    const [record] = f.relay.snapshot().records;
    assert.equal(record.request.replay_fallback_attempts, 1);
    assert.equal(record.request.replay_ciphertexts_removed, 2);
    assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|SECOND_ACCOUNT|multiple upstream accounts/);
  }
});

test("a proxy thinking-signature rejection removes only reasoning ciphertext and completes in the same exchange", async t => {
  const rejection = Buffer.from(JSON.stringify({ error: { type: "invalid_request_error", code: "thinking_signature_invalid", message: "The encrypted content for item rs_PRIVATE could not be verified. Reason: Encrypted content could not be decrypted or parsed." } }));
  const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  const f = await fixture(t, { respond: (_req, res, received) => {
    res.writeHead(received.length === 1 ? 400 : 200, { "content-type": received.length === 1 ? "application/json" : "text/event-stream" });
    res.end(received.length === 1 ? rejection : success);
  } });
  const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(request())));
  assert.equal(response.status, 200); assert.deepEqual(response.body, success); assert.equal(f.received.length, 2);
  const expected = JSON.parse(f.received[0].body);
  for (const item of expected.input) if (item.type === "reasoning" && item.encrypted_content) { delete item.id; delete item.encrypted_content; }
  assert.deepEqual(JSON.parse(f.received[1].body), expected);
  await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
  assert.equal(f.relay.snapshot().records[0].request.replay_fallback_attempts, 1);
  assert.doesNotMatch(JSON.stringify(f.relay.snapshot()), /PRIVATE|CIPHERTEXT/);
});

test("a second ciphertext rejection is returned unchanged and never creates a third upstream request", async t => {
  const body = Buffer.from('{"error":{"code":"invalid_encrypted_content"}}');
  const f = await fixture(t, { status: 400, responseBytes: body });
  const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(request())));
  assert.equal(result.status, 400); assert.deepEqual(result.body, body); assert.equal(f.received.length, 2);
});

test("an unclassified HTTP 400 with the decryption reason recovers the original Responses request", async t => {
  const reason = "The encrypted content gAAA...abcd could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
  for (const message of [reason + " (request id: fixture) [trace_id=fixture code=30000]",
    "OpenAI Responses bad request: " + reason + " [trace_id=fixture code=30000]"]) {
    const rejection = JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_request_unclassified", param: "", message } });
    const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
    const f = await fixture(t, { respond: (_req, res, received) => {
      const encrypted = JSON.parse(received.at(-1).body).input.some(item => item.type === "reasoning" && item.encrypted_content);
      res.writeHead(encrypted ? 400 : 200, { "content-type": encrypted ? "application/json" : "text/event-stream" });
      res.end(encrypted ? rejection : success);
    } });
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(request())));
    assert.equal(result.status, 200); assert.deepEqual(result.body, success); assert.equal(f.received.length, 2);
    const expected = JSON.parse(f.received[0].body);
    for (const item of expected.input) if (item.type === "reasoning") delete item.encrypted_content;
    assert.deepEqual(JSON.parse(f.received[1].body), expected);
  }
});

test("noneligible failures and requests without ciphertext never retry", async t => {
  for (const [status, payload, input] of [
    [429, { error: { code: "invalid_encrypted_content" } }],
    [500, { error: { code: "invalid_encrypted_content" } }],
    [200, { error: { code: "invalid_encrypted_content" } }],
    [400, { error: { code: "invalid_api_key" } }],
    [400, { error: { message: "generic bad request" } }],
    [400, { error: { type: "invalid_request_error", code: "thinking_signature_invalid", message: "Invalid thinking signature" } }],
    [400, { error: { code: "invalid_encrypted_content", message: "x".repeat(65536) } }],
    [400, { error: { code: "invalid_encrypted_content" } }, { input: [{ type: "item_reference", id: "ref_KEEP" }] }],
  ]) {
    const body = Buffer.from(JSON.stringify(payload)), f = await fixture(t, { status, responseBytes: body });
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(input ?? request())));
    assert.equal(result.status, status); assert.deepEqual(result.body, body); assert.equal(f.received.length, 1);
  }
});

test("the observed mixed relay error repairs ciphertext once and preserves the next upstream response", async t => {
  const message = "The upstream refused this session recently: openai_incomplete_details=content_filter | "
    + "The encrypted content FIXTURE_CIPHERTEXT could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
  const rejection = Buffer.from(JSON.stringify({ error: { code: "invalid_encrypted_content", type: "invalid_request_error", message } }));
  for (const outcome of ["success", "ciphertext", "policy"]) await t.test(outcome, async t => {
    const finalStatus = outcome === "success" ? 200 : 400;
    const finalBody = outcome === "success" ? Buffer.from('{"status":"completed"}') : outcome === "ciphertext" ? rejection
      : Buffer.from('{"error":{"code":"content_filter","message":"Content filtered"}}');
    const f = await fixture(t, { respond: (_req, res, received) => {
      res.writeHead(received.length === 1 ? 400 : finalStatus, { "content-type": "application/json" });
      res.end(received.length === 1 ? rejection : finalBody);
    } });
    const original = request(), before = structuredClone(original);
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(result.status, finalStatus);
    assert.deepEqual(result.body, finalBody);
    assert.equal(f.received.length, 2, "never retry a second rejection");
    const first = stripReplayItemIds(original).request;
    assert.deepEqual(JSON.parse(f.received[0].body), first);
    assert.deepEqual(JSON.parse(f.received[1].body), omitReasoningCiphertext(first).request);
    assert.deepEqual(original, before);
    await f.relay.flush();
    const record = f.relay.snapshot().records.at(-1);
    assert.equal(record.request.replay_fallback_attempts, 1);
    assert.equal(record.request.replay_ciphertexts_removed, 1);
    if (outcome === "policy") assert.equal(record.result.policy_code, "content_filter");
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE_TEXT|PRIVATE_CIPHERTEXT|FIXTURE_CIPHERTEXT/);
  });
});

test("default transparency and non-Responses routes keep the exact original bytes", async t => {
  for (const options of [{ compatibility: false, route: "/responses" }, { compatibility: true, route: "/models" }]) {
    const f = await fixture(t, options), body = gzipSync(Buffer.from(JSON.stringify(request())));
    await exchange(f.relay.baseUrl + options.route, body, { "content-encoding": "gzip" });
    assert.deepEqual(f.received[0].body, body); assert.equal(f.received[0].headers["content-encoding"], "gzip");
  }
});

test("compact input retains opaque compaction and upstream failures are returned without retry or output rewriting", async t => {
  const error = Buffer.from('{"error":{"message":"PRIVATE_UPSTREAM_ERROR","type":"invalid_request_error"}}');
  const f = await fixture(t, { status: 400, responseBytes: error });
  const result = await exchange(f.relay.baseUrl + "/responses/compact", Buffer.from(JSON.stringify(request())));
  assert.equal(result.status, 400); assert.deepEqual(result.body, error); assert.equal(f.received.length, 1);
  assert.equal(JSON.parse(f.received[0].body).input[8].id, "compact_KEEP");
});

test("a partial request remains in flight and client cancellation never forwards an incomplete body", async t => {
  const f = await fixture(t);
  const req = http.request(f.relay.baseUrl + "/responses", { method: "POST", headers: { "content-length": 500 } });
  req.on("error", () => {}); req.write('{"input":[');
  await until(() => f.relay.snapshot().inflight === 1);
  await assert.rejects(stopChannelDiagnostics(f.root, f.identity), { code: "diagnostics_in_use" });
  req.destroy();
  await until(() => f.relay.snapshot().inflight === 0);
  assert.equal(f.received.length, 0);
});

const streamFrame = (type, response) => `event: ${type}\r\ndata: ${JSON.stringify({ type, response })}\r\n\r\n`;
const streamCreated = streamFrame("response.created", { id: "resp_PRIVATE", status: "in_progress", output: [] });
const cipherMessage = "Encrypted function output content could not be decrypted or decoded.";
const streamFailure = (error = { code: "server_error", message: cipherMessage }) => streamFrame("response.failed", { status: "failed", output: [], error });
const streamSuccess = Buffer.from(streamFrame("response.completed", { status: "completed", output: [] }));
function crossChatRequest() {
  const original = request();
  original.input.push({ type: "agent_message", id: "agent_PRIVATE", author: { id: "AUTHOR_KEEP" }, recipient: "RECIPIENT_KEEP",
    content: [{ type: "input_text", text: "Visible cross-chat result 中文🙂" }, { type: "encrypted_content", encrypted_content: "PRIVATE_AGENT_SEAL" }] },
  { type: "function_call_output", id: "fo_PRIVATE", name: "send_message_to_thread", namespace: "codex_app", output: "VISIBLE_TOOL_KEEP" });
  return original;
}

test("an HTTP 200 created/failed stream retries once with readable cross-chat results across compressed and split streams", async t => {
  for (const [encoding, compress] of [["identity", value => value], ["gzip", gzipSync], ["deflate", deflateSync], ["br", brotliCompressSync]]) {
    await t.test(encoding, async t => {
      const failure = compress(Buffer.from(streamCreated + streamFailure({ code: "server_error", message: cipherMessage + " 中文🙂" })));
      const f = await fixture(t, { respond: (_req, res, received) => {
        if (received.length > 1) { res.writeHead(200, { "content-type": "text/event-stream", "x-fixture": "final" }); res.end(streamSuccess); return; }
        res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": encoding, "content-length": failure.length });
        let offset = 0;
        const send = () => {
          if (res.destroyed) return;
          if (offset >= failure.length) { res.end(); return; }
          res.write(failure.subarray(offset, offset + 7)); offset += 7; setImmediate(send);
        };
        send();
      } });
      const original = crossChatRequest(), before = structuredClone(original);
      const response = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
      assert.equal(f.received.length, 2); assert.deepEqual(response.body, streamSuccess);
      assert.equal(response.headers["x-fixture"], "final"); assert.equal(response.headers["content-encoding"], undefined);
      assert.deepEqual(JSON.parse(f.received[0].body), stripReplayItemIds(original).request);
      assert.deepEqual(JSON.parse(f.received[1].body), omitFunctionOutputCiphertext(stripReplayItemIds(original).request).request);
      assert.equal(f.received[1].headers.authorization, "Bearer PRIVATE_KEY"); assert.deepEqual(original, before);
      await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
      const record = f.relay.snapshot().records[0];
      assert.equal(record.request.replay_fallback_attempts, 1); assert.equal(record.request.replay_ciphertexts_removed, 2);
      assert.equal(record.result.terminal_event, "response.completed"); assert.equal(record.result.upstream_error, undefined);
      assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|AUTHOR_KEEP|RECIPIENT_KEEP|cross-chat|decrypted/);
    });
  }
});

test("HTTP 400 function-output errors use the same visible-message fallback and SSE retries cannot loop", async t => {
  for (const repeated of [false, true]) await t.test(String(repeated), async t => {
    const raw = Buffer.from(repeated ? streamCreated + streamFailure() : JSON.stringify({ error: { type: "invalid_request_error", message: cipherMessage } }));
    const f = await fixture(t, { respond: (_req, res, received) => {
      const reject = repeated || received.length === 1;
      res.writeHead(reject && !repeated ? 400 : 200, { "content-type": "text/event-stream" });
      res.end(reject ? raw : streamSuccess);
    } });
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(crossChatRequest())));
    assert.equal(f.received.length, 2); assert.deepEqual(result.body, repeated ? raw : streamSuccess);
  });
});

test("tool-only history enters the HTTP and SSE fallback once, with no reasoning or cross-chat message", async t => {
  for (const stream of [false, true]) await t.test(stream ? "SSE" : "HTTP", async t => {
    const error = { type: "invalid_request_error", message: stream ? cipherMessage : "Encrypted custom tool output content could not be decrypted or parsed." };
    const rejection = Buffer.from(stream ? streamCreated + streamFailure(error) : JSON.stringify({ error }));
    const f = await fixture(t, { respond: (_req, res, received) => {
      if (received.length > 1 && !stream) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(streamSuccess); return; }
      res.writeHead(stream ? 200 : 400, { "content-type": stream ? "text/event-stream" : "application/json" });
      res.end(rejection);
    } });
    const visible = { type: "input_text", text: "result" };
    const output = stream ? { type: "function_call_output", call_id: "one", output: [visible] }
      : { type: "custom_tool_call_output", call_id: "two", output: "result" };
    const original = { input: [stream ? { ...output, output: [visible, { type: "encrypted_content", encrypted_content: "opaque" }] }
      : { ...output, encrypted_content: "opaque" }] };
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.deepEqual(f.received.map(row => JSON.parse(row.body)), [original, { input: [output] }]);
    assert.deepEqual(result.body, stream ? rejection : streamSuccess);
    await until(() => f.relay.snapshot().records.length === 1);
    const record = f.relay.snapshot().records[0];
    assert.equal(record.request.replay_ciphertexts_removed, 1);
    assert.equal(record.request.replay_fallback_attempts, 1);
  });
});

test("large Desktop initialization and sparse ciphertext failures recover with visible cross-chat history", async t => {
  for (const compressed of [false, true]) await t.test(String(compressed), async t => {
    const prelude = streamFrame("response.created", { status: "in_progress", output: [], instructions: "x".repeat(82465) });
    const failure = streamFrame("response.failed", { status: "failed", error: {
      type: "invalid_request_error", code: "invalid_encrypted_content", message: cipherMessage } });
    const raw = Buffer.from(prelude + failure), body = compressed ? gzipSync(raw) : raw;
    const f = await fixture(t, { respond: (_req, res, received) => {
      if (received.length > 1) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(streamSuccess); return; }
      res.writeHead(200, { "content-type": "text/event-stream", ...(compressed ? { "content-encoding": "gzip" } : {}) }); res.end(body);
    } });
    const original = crossChatRequest();
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(f.received.length, 2); assert.deepEqual(result.body, streamSuccess);
    assert.deepEqual(JSON.parse(f.received[1].body), omitFunctionOutputCiphertext(stripReplayItemIds(original).request).request);
  });
});

test("HTTP 400 agent-message hydration failure removes only redundant readable envelopes in the single retry", async t => {
  const original = crossChatRequest();
  const f = await fixture(t, { respond: (_req, res, received) => {
    res.writeHead(received.length === 1 ? 400 : 200, { "content-type": "application/json" });
    res.end(received.length === 1 ? JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_encrypted_content",
      message: "The encrypted content for item amsg_fixture could not be verified. Reason: encrypted content hydration failed: Encrypted content could not be decrypted or parsed." } }) : '{}');
  } });
  await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
  assert.equal(f.received.length, 2);
  assert.deepEqual(JSON.parse(f.received[1].body), omitFunctionOutputCiphertext(stripReplayItemIds(original).request).request);
});

test("native encrypted payloads survive HTTP and SSE fallback when only their headers are readable", async t => {
  for (const transport of ["http", "sse"]) for (const scenario of ["opaque", "reasoning", "readable"]) {
    await t.test(`${transport}-${scenario}`, async t => {
      const rejection = Buffer.from(transport === "http"
        ? JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: cipherMessage } })
        : streamCreated + streamFailure());
      const f = await fixture(t, { respond: (_req, res, received) => {
        if (received.length > 1) {
          res.writeHead(200, { "content-type": "text/event-stream" }); res.end(streamSuccess); return;
        }
        res.writeHead(transport === "http" ? 400 : 200,
          { "content-type": transport === "http" ? "application/json" : "text/event-stream" });
        res.end(rejection);
      } });
      const agent = { type: "agent_message", id: "agent_PRIVATE", author: "/root/review", recipient: "/root", content: [
        { type: "input_text", text: "Message Type: FINAL_ANSWER\nTask name: /root/review\nSender: /root/review\nPayload:\n"
          + (scenario === "readable" ? "VISIBLE_PAYLOAD_KEEP 中文🙂" : "") },
        { type: "encrypted_content", encrypted_content: "PRIVATE_AGENT_BODY" },
      ], internal_chat_message_metadata_passthrough: { source: "SOURCE_KEEP" } };
      const original = { model: "fixture", store: false, stream: true, input: [
        ...(scenario === "reasoning" ? [{ type: "reasoning", id: "reasoning_PRIVATE", summary: [], encrypted_content: "PRIVATE_REASONING" }] : []),
        agent,
      ] };
      const before = structuredClone(original), expected = structuredClone(original);
      if (scenario === "reasoning") delete expected.input[0].id;
      const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
      assert.deepEqual(JSON.parse(f.received[0].body), expected);
      assert.equal(f.received.length, scenario === "opaque" ? 1 : 2);
      assert.deepEqual(result.body, scenario === "opaque" ? rejection : streamSuccess);
      assert.equal(result.status, transport === "http" && scenario === "opaque" ? 400 : 200);
      if (scenario !== "opaque") {
        if (scenario === "reasoning") delete expected.input[0].encrypted_content;
        else { delete expected.input[0].id; expected.input[0].content.pop(); }
        assert.deepEqual(JSON.parse(f.received[1].body), expected);
      }
      assert.deepEqual(original, before);
      await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
      const record = f.relay.snapshot().records[0];
      assert.equal(record.request.replay_fallback_attempts, scenario === "opaque" ? undefined : 1);
      assert.equal(record.request.replay_ciphertexts_removed, scenario === "opaque" ? undefined : 1);
      assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|VISIBLE_PAYLOAD_KEEP|SOURCE_KEEP|Payload:/);
    });
  }
});

test("output, tools, refused failures, malformed or oversized preludes pass through without retry", async t => {
  const raw = streamCreated + streamFailure();
  const cases = [
    ...["response.output_text.delta", "response.output_item.added", "response.function_call_arguments.delta", "response.reasoning_text.delta", "future.event"]
      .map(type => ({ body: Buffer.from(streamCreated + `data: ${JSON.stringify({ type, delta: "VISIBLE_KEEP", item: { type: "function_call" } })}\n\n` + streamFailure()) })),
    ...["insufficient_quota", "invalid_api_key", "permission_denied", "policy_violation"].map(code => ({ body: Buffer.from(streamCreated + streamFailure({ code, message: cipherMessage })) })),
    { body: Buffer.from(raw.trimEnd()) },
    { body: Buffer.from(raw + 'data: {"type":"response.output_text.delta","delta":"AFTER_FAILURE"}\n\n') },
    { body: Buffer.from(': ' + 'x'.repeat(256 * 1024) + '\n\n' + raw) },
    { body: gzipSync(Buffer.from(': ' + 'x'.repeat(256 * 1024) + '\n\n' + raw)), encoding: "gzip" },
    { body: Buffer.from(raw), encoding: "unsupported" },
    { body: Buffer.from(raw), encoding: "gzip" },
    { body: Buffer.from(raw), compatibility: false },
    { body: Buffer.from(raw), input: { input: [{ type: "agent_message", id: "opaque_KEEP", content: [{ type: "encrypted_content", encrypted_content: "OPAQUE_KEEP" }] }] } },
    { body: Buffer.from(JSON.stringify({ type: "response.failed", response: { status: "failed", output: [], error: { code: "server_error", message: cipherMessage } } })), contentType: "application/json" },
  ];
  for (const [index, item] of cases.entries()) await t.test(String(index), async t => {
    const f = await fixture(t, { compatibility: item.compatibility, respond: (_req, res) => {
      res.writeHead(200, { "content-type": item.contentType ?? "text/event-stream", ...(item.encoding ? { "content-encoding": item.encoding } : {}) }); res.end(item.body);
    } });
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(item.input ?? crossChatRequest())));
    assert.deepEqual(result.body, item.body); assert.equal(f.received.length, 1);
  });
});

test("healthy output reaches the client while the upstream SSE response is still open", async t => {
  let finishUpstream;
  const delta = 'data: {"type":"response.output_text.delta","delta":"LIVE_OUTPUT"}\n\n';
  const f = await fixture(t, { respond: (_req, res) => {
    finishUpstream = () => res.end(streamSuccess);
    res.writeHead(200, { "content-type": "text/event-stream" }); res.write(streamCreated); res.write(delta);
  } });
  const body = Buffer.from(JSON.stringify(crossChatRequest())); let sawOutput = false;
  const result = await new Promise((resolve, reject) => {
    const req = http.request(f.relay.baseUrl + "/responses", { method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "content-length": body.length, "content-type": "application/json" } }, res => {
      const chunks = [];
      res.on("data", chunk => {
        chunks.push(chunk);
        if (!sawOutput && Buffer.concat(chunks).includes(Buffer.from("LIVE_OUTPUT"))) { sawOutput = true; finishUpstream(); }
      });
      res.on("error", reject); res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject); req.end(body);
  });
  assert.equal(sawOutput, true); assert.deepEqual(result, Buffer.concat([Buffer.from(streamCreated + delta), streamSuccess]));
  assert.equal(f.received.length, 1);
});

test("client cancellation during a held prelude never reissues the upstream request", async t => {
  let upstreamResponse;
  const f = await fixture(t, { respond: (_req, res) => {
    upstreamResponse = res; res.writeHead(200, { "content-type": "text/event-stream" }); res.write(streamCreated);
  } });
  const body = Buffer.from(JSON.stringify(crossChatRequest()));
  const req = http.request(f.relay.baseUrl + "/responses", { method: "POST", headers: { "content-length": body.length } });
  req.on("error", () => {}); req.end(body);
  await until(() => upstreamResponse !== undefined); req.destroy();
  await until(() => f.relay.snapshot().inflight === 0);
  assert.equal(f.received.length, 1); assert.equal(f.relay.snapshot().records[0].result.transport_error, "client_disconnected");
});

const toolHistoryError = { type: "new_api_error", code: "invalid_responses_request", message: "invalid tool type (request id: fixture123)" };
const toolHistoryRejection = Buffer.from(JSON.stringify({ error: toolHistoryError }));
const withSearches = () => ({ ...crossChatRequest(), tools: [{ type: "web_search", external_web_access: true }], input: [...crossChatRequest().input, ...searches()] });

test("the exact invalid tool type retries completed search history once, preserving schemas and readable records", async t => {
  for (const encoding of ["identity", "gzip"]) await t.test(encoding, async t => {
    const rejection = encoding === "gzip" ? gzipSync(toolHistoryRejection) : toolHistoryRejection;
    const f = await fixture(t, { respond: (_req, res, received) => {
      const reject = received.length === 1;
      res.writeHead(reject ? 400 : 200, { "content-type": reject ? "application/json" : "text/event-stream", ...(reject ? { "content-encoding": encoding } : {}) });
      res.end(reject ? rejection : streamSuccess);
    } });
    const original = withSearches(), before = structuredClone(original);
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(result.status, 200); assert.deepEqual(result.body, streamSuccess); assert.equal(f.received.length, 2);
    const first = JSON.parse(f.received[0].body), second = JSON.parse(f.received[1].body);
    assert.deepEqual(first, stripReplayItemIds(original).request);
    assert.deepEqual(second, serializeWebSearchHistory(first).request);
    assert.deepEqual(second.tools, original.tools); assert.equal(second.model, original.model); assert.deepEqual(original, before);
    assert.equal(second.input.filter(item => item.type === "reasoning" && item.encrypted_content).length, 1, "a schema rejection alone never strips ciphertext");
    for (const request of f.received) assert.equal(request.headers.authorization, "Bearer PRIVATE_KEY");
    await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
    const record = f.relay.snapshot().records[0];
    assert.equal(record.request.replay_web_search_items_converted, 4); assert.equal(record.request.replay_fallback_attempts, 1);
    assert.equal(record.request.replay_ciphertexts_removed, undefined); assert.equal(record.result.http_status, 200);
    assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|fixture123|Previously completed|searches/);
  });
});

test("history and ciphertext failures each get one repair in either order without repeating either repair", async t => {
  for (const order of ["history-first", "cipher-first"]) for (const failLast of [false, true]) await t.test(`${order}-${failLast}`, async t => {
    const f = await fixture(t, { respond: (_req, res, received) => {
      const n = received.length, isHistory = order === "history-first" ? n === 1 : n === 2;
      if (n <= 2 || failLast) {
        res.writeHead(isHistory ? 400 : 200, { "content-type": isHistory ? "application/json" : "text/event-stream" });
        res.end(isHistory ? toolHistoryRejection : streamCreated + streamFailure());
      } else { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(streamSuccess); }
    } });
    const original = withSearches();
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(f.received.length, 3, "each distinct repair runs once and a subsequent failure is exposed");
    assert.deepEqual(result.body, failLast ? Buffer.from(streamCreated + streamFailure()) : streamSuccess);
    const final = JSON.parse(f.received[2].body);
    assert.deepEqual(final, serializeWebSearchHistory(omitFunctionOutputCiphertext(stripReplayItemIds(original).request).request).request);
    for (const sent of f.received) assert.equal(sent.headers.authorization, "Bearer PRIVATE_KEY");
    await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
    const record = f.relay.snapshot().records[0];
    assert.equal(record.request.replay_fallback_attempts, 2); assert.equal(record.request.replay_web_search_items_converted, 4);
    assert.equal(record.request.replay_ciphertexts_removed, 2);
  });
});

test("repeated tool errors, other statuses, opaque history, disabled compatibility and compact never trigger this repair", async t => {
  for (const item of [
    { repeated: true }, ...[200, 401, 403, 429, 500].map(status => ({ status })),
    { route: "/responses/compact" }, { compatibility: false }, { input: request() },
    { input: { input: [{ type: "web_search_call", status: "completed", action: { type: "search", queries: [] } }] } },
    { input: { input: [{ type: "web_search_call", status: "in_progress", action: { type: "search", query: "PRIVATE" } }] } },
    { error: { ...toolHistoryError, code: "insufficient_quota" } },
    { error: { ...toolHistoryError, message: "invalid tool type; permission denied" } },
  ]) await t.test(JSON.stringify(item), async t => {
    const body = item.error ? Buffer.from(JSON.stringify({ error: item.error })) : toolHistoryRejection;
    const f = await fixture(t, { compatibility: item.compatibility, status: item.status ?? 400, responseBytes: body });
    const result = await exchange(f.relay.baseUrl + (item.route ?? "/responses"), Buffer.from(JSON.stringify(item.input ?? withSearches())));
    assert.equal(result.status, item.status ?? 400); assert.deepEqual(result.body, body);
    assert.equal(f.received.length, item.repeated ? 2 : 1);
  });
});

const missingCallError = { type: "invalid_request_error", message: "function_call_output requires call_id on HTTP requests; continuation via previous_response_id is only supported on Responses WebSocket v2" };
const missingCallBody = Buffer.from(JSON.stringify({ error: missingCallError }));
const withNotifications = () => ({ ...withSearches(), input: [...withSearches().input,
  { type: "function_call_output", id: "notice_REMOVE", name: "send_message_to_thread", namespace: "codex_app", output: "PRIVATE_CROSS_CHAT", internal_chat_message_metadata_passthrough: { sender: "PRIVATE_SOURCE" } },
  { type: "function_call_output", name: "browser_tabs", namespace: "agent", output: "PRIVATE_TABS" },
] });

test("HTTP missing-call rejection converts notifications once and retains normal tool associations", async t => {
  for (const encoding of ["identity", "gzip"]) await t.test(encoding, async t => {
    const f = await fixture(t, { respond: (_req, res, received) => {
      const reject = received.length === 1;
      res.writeHead(reject ? 400 : 200, { "content-type": reject ? "application/json" : "text/event-stream", ...(reject ? { "content-encoding": encoding } : {}) });
      res.end(reject ? encoding === "gzip" ? gzipSync(missingCallBody) : missingCallBody : streamSuccess);
    } });
    const original = withNotifications(), before = structuredClone(original);
    const result = await exchange(f.relay.baseUrl + "/responses", gzipSync(Buffer.from(JSON.stringify(original))), { "content-encoding": "gzip" });
    assert.equal(result.status, 200); assert.deepEqual(result.body, streamSuccess); assert.equal(f.received.length, 2);
    const first = JSON.parse(f.received[0].body), second = JSON.parse(f.received[1].body);
    assert.deepEqual(second, serializeUnsolicitedToolOutputs(first).request); assert.deepEqual(original, before);
    assert.equal(second.input.filter(item => item.type === "function_call_output" && item.call_id).length, first.input.filter(item => item.type === "function_call_output" && item.call_id).length);
    assert.equal(f.received[1].headers.authorization, "Bearer PRIVATE_KEY");
    assert.equal(Number(f.received[1].headers["content-length"]), f.received[1].body.length);
    await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
    const record = f.relay.snapshot().records[0];
    assert.equal(record.request.replay_notifications_converted, 3); assert.equal(record.request.replay_fallback_attempts, 1);
    assert.equal(record.result.terminal_event, "response.completed");
    assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|Historical unsolicited|browser_tabs|function_call_output/);
  });
});

test("three distinct compatibility failures are bounded and do not lose prior repairs", async t => {
  for (const order of [["notification", "cipher", "search"], ["search", "notification", "cipher"]]) await t.test(order.join("-"), async t => {
    const f = await fixture(t, { respond: (_req, res, received) => {
      const kind = order[received.length - 1];
      res.writeHead(kind === "cipher" ? 200 : 400, { "content-type": kind === "cipher" ? "text/event-stream" : "application/json" });
      res.end(kind === "cipher" ? streamCreated + streamFailure() : kind === "search" ? toolHistoryRejection : missingCallBody);
    } });
    const original = withNotifications();
    const result = await exchange(f.relay.baseUrl + "/responses", Buffer.from(JSON.stringify(original)));
    assert.equal(result.status, 400); assert.deepEqual(result.body, missingCallBody); assert.equal(f.received.length, 4);
    assert.deepEqual(JSON.parse(f.received[3].body), serializeUnsolicitedToolOutputs(serializeWebSearchHistory(omitFunctionOutputCiphertext(stripReplayItemIds(original).request).request).request).request);
    await until(() => f.relay.snapshot().records.length === 1); await f.relay.flush();
    assert.equal(f.relay.snapshot().records[0].request.replay_fallback_attempts, 3);
  });
});

test("missing-call fallback does not repeat or repair unrelated, unlinked or opaque outputs", async t => {
  for (const item of [{ repeated: true }, ...[200, 401, 403, 429, 500].map(status => ({ status })),
    { compatibility: false }, { route: "/responses/compact" }, { input: request() },
    { input: { input: [{ type: "function_call_output", output: "ORPHAN" }] } },
    { input: { input: [{ type: "function_call_output", name: "tool", output: "KEEP", encrypted_content: "OPAQUE" }] } },
  ]) await t.test(JSON.stringify(item), async t => {
    const f = await fixture(t, { status: item.status ?? 400, compatibility: item.compatibility, responseBytes: missingCallBody });
    const result = await exchange(f.relay.baseUrl + (item.route ?? "/responses"), Buffer.from(JSON.stringify(item.input ?? withNotifications())));
    assert.equal(result.status, item.status ?? 400); assert.deepEqual(result.body, missingCallBody);
    assert.equal(f.received.length, item.repeated ? 2 : 1);
  });
});
