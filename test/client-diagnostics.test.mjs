import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import { gzipSync } from "node:zlib";
import { CaptureResponseReader, requestMetadata, projectResponseMetadata } from "../src/capture-metadata.mjs";
import { startChannelDiagnostics, readChannelDiagnostics, diagnosticLocation } from "../src/channel-diagnostics.mjs";

const sse = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
const messages = sse("message_start", { message: { model: "claude-fixture", usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 }, content: [] } })
  + sse("content_block_delta", { delta: { type: "thinking_delta", thinking: "PRIVATE_THOUGHT" } })
  + sse("content_block_delta", { delta: { type: "text_delta", text: "PRIVATE_ANSWER" } })
  + sse("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } })
  + sse("message_stop", {});
const gemini = { modelVersion: "gemini-fixture", responseId: "response-fixture", candidates: [{ index: 0, content: { parts: [{ text: "PRIVATE_ANSWER" }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 6, totalTokenCount: 29, thoughtsTokenCount: 3, cachedContentTokenCount: 2 } };
function observe(protocol, body, type = "text/event-stream") {
  const result = {}, reader = new CaptureResponseReader(type, result, () => 10, protocol), bytes = Buffer.from(body);
  for (let i = 0; i < bytes.length; i += 7) reader.feed(bytes.subarray(i, i + 7));
  reader.end(); return projectResponseMetadata(result);
}
test("Messages metadata combines cumulative usage and terminal events without retaining deltas", () => {
  const value = observe("messages", messages);
  assert.equal(value.response_model, "claude-fixture"); assert.equal(value.response_state, "completed");
  assert.equal(value.response_terminal_received, true); assert.equal(value.terminal_event, "message_stop");
  assert.equal(value.stop_reason, "end_turn"); assert.equal(value.reasoning_delta_events, 1);
  assert.deepEqual(value.usage, { input_tokens: 12, output_tokens: 9, cached_input_tokens: 5, cache_creation_input_tokens: 2 });
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE|thinking"|text"/);
  const interrupted = observe("messages", messages.slice(0, messages.indexOf("event: message_stop")));
  assert.equal(interrupted.response_terminal_received, false);
  const error = observe("messages", sse("error", { error: { type: "overloaded_error", message: "PRIVATE_ERROR" } }));
  assert.equal(error.upstream_error, true); assert.equal(error.response_state, "failed");
  assert.equal(error.response_terminal_received, true); assert.doesNotMatch(JSON.stringify(error), /PRIVATE/);
});

test("policy failures keep a closed category across protocols without retaining error text", () => {
  for (const protocol of ["responses", "messages", "gemini", "chat-completions"]) {
    for (const [error, code] of [
      [{ code: "content_filter", message: "PRIVATE_ERROR" }, "content_filter"],
      [{ type: "cyber_policy", message: "PRIVATE_ERROR" }, "cyber_policy"],
      [{ message: "PRIVATE_ERROR misalignment policy violation" }, "misalignment_policy"],
      [{ message: "PRIVATE_ERROR safety policy" }, "safety_policy"],
      [{ type: "policy_violation", message: "PRIVATE_ERROR" }, "policy_violation"],
    ]) {
      for (const eventStream of [false, true]) {
        const value = protocol === "responses" && eventStream
          ? { response: { status: "failed", error } } : { error };
        const record = observe(protocol, eventStream ? sse(protocol === "responses" ? "response.failed" : "error", value)
          : JSON.stringify(value), eventStream ? "text/event-stream" : "application/json");
        assert.equal(record.policy_code, code);
        assert.equal(record.upstream_error, true);
        assert.equal(record.policy_reason, undefined, "free-form error text does not invent a detailed reason");
        assert.doesNotMatch(JSON.stringify(record), /PRIVATE|"(?:message|error)"\s*:/);
      }
    }
    for (const value of [{ output: [{ text: "cyber_policy PRIVATE" }] }, { content: [{ text: "policy_violation PRIVATE" }] },
      { error: { type: "overloaded_error", message: "PRIVATE temporarily unavailable" } },
      { error: { message: "PRIVATE".repeat(10000) + "cyber_policy" } }]) {
      const record = observe(protocol, JSON.stringify(value), "application/json");
      assert.equal(record.policy_code, undefined);
      assert.doesNotMatch(JSON.stringify(record), /PRIVATE/);
    }
  }
  assert.equal(projectResponseMetadata({ policy_code: "PRIVATE" }).policy_code, undefined);
});
test("Messages and Gemini request projection keeps only explicit configuration and counts", () => {
  const cc = requestMetadata(Buffer.from(JSON.stringify({ model: "claude-fixture", messages: [{ content: "PRIVATE_PROMPT" }], max_tokens: 500,
    thinking: { type: "enabled", budget_tokens: 300, text: "PRIVATE_THOUGHT" }, output_config: { effort: "high" } })), true, "messages");
  assert.equal(cc.message_count, 1); assert.equal(cc.max_output_tokens, 500); assert.equal(cc.thinking_budget_tokens, 300);
  assert.equal(cc.reasoning_effort, "high"); assert.equal(cc.thinking_mode, "enabled");
  const google = requestMetadata(Buffer.from(JSON.stringify({ contents: [{ parts: [{ text: "PRIVATE_PROMPT" }] }], generationConfig: {
    maxOutputTokens: 120, thinkingConfig: { thinkingBudget: -1, thinkingLevel: "HIGH" } } })), true, "gemini", "gemini-fixture");
  assert.equal(google.model, "gemini-fixture"); assert.equal(google.message_count, 1); assert.equal(google.thinking_mode, "dynamic");
  assert.equal(google.reasoning_effort, "high"); assert.equal(google.max_output_tokens, 120); assert.equal(google.thinking_budget_tokens, undefined);
  assert.doesNotMatch(JSON.stringify([cc, google]), /PRIVATE|contents|messages|generationConfig/);
});
test("Gemini JSON, SSE and JSON-array streams capture reported usage and all candidate finishes", () => {
  for (const [type, body] of [["application/json", JSON.stringify(gemini)], ["application/json", JSON.stringify([gemini])],
    ["text/event-stream", "data: " + JSON.stringify(gemini) + "\n\n"]]) {
    const value = observe("gemini", body, type);
    assert.equal(value.response_model, "gemini-fixture"); assert.equal(value.request_id, "response-fixture");
    assert.equal(value.response_terminal_received, true); assert.equal(value.response_state, "completed");
    assert.deepEqual(value.usage, { input_tokens: 20, output_tokens: 6, total_tokens: 29, reasoning_tokens: 3, cached_input_tokens: 2 });
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE|"parts"|"content"/);
  }
  const incomplete = { ...gemini, candidates: [{ index: 0, finishReason: "STOP" }, { index: 1, content: { parts: [] } }] };
  assert.equal(observe("gemini", JSON.stringify(incomplete), "application/json").response_terminal_received, false);
  const limited = { ...gemini, candidates: [{ index: 0, finishReason: "MAX_TOKENS" }] };
  assert.equal(observe("gemini", JSON.stringify(limited), "application/json").response_state, "incomplete");
});
test("Gemini blocking and native errors never retain descriptions or infer thinking effort", () => {
  const blocked = observe("gemini", JSON.stringify({ promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "PRIVATE_REASON" } }), "application/json");
  assert.equal(blocked.response_state, "failed"); assert.equal(blocked.stop_reason, "SAFETY"); assert.equal(blocked.upstream_error, true);
  assert.equal(blocked.policy_reason, "SAFETY");
  const error = observe("gemini", JSON.stringify({ error: { code: 429, message: "PRIVATE_ERROR" } }), "application/json");
  assert.equal(error.response_terminal_received, true); assert.equal(error.response_state, "failed");
  assert.doesNotMatch(JSON.stringify([blocked, error]), /PRIVATE|"response_(?:first|latest|final)_reasoning_effort"/);
});

test("all protocols preserve only explicit refusal enums and never infer a reason from output", () => {
  for (const [protocol, payload, reason] of [
    ["responses", { status: "incomplete", incomplete_details: { reason: "content_filter" }, output: "PRIVATE" }, "content_filter"],
    ["messages", { type: "message", stop_reason: "refusal", content: [{ text: "PRIVATE" }] }, "refusal"],
    ["gemini", { candidates: [{ finishReason: "SPII", content: { parts: [{ text: "PRIVATE" }] } }] }, "SPII"],
    ["chat-completions", { choices: [{ index: 0, finish_reason: "content_filter", message: { content: "PRIVATE" } }] }, "content_filter"],
  ]) {
    const record = observe(protocol, JSON.stringify(payload), "application/json");
    assert.equal(record.policy_reason, reason); assert.doesNotMatch(JSON.stringify(record), /PRIVATE/);
  }
  const normal = observe("gemini", JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: "SAFETY" }] } }] }), "application/json");
  assert.equal(normal.policy_reason, undefined);
  assert.equal(projectResponseMetadata({ policy_reason: "PRIVATE" }).policy_reason, undefined);
});

test("Chat Completions JSON and SSE keep usage and finish reasons without recording content or inventing effort", () => {
  const payload = { model: "chat-fixture", choices: [{ index: 0, message: { content: "PRIVATE_ANSWER", reasoning_content: "PRIVATE_THOUGHT" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26, prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 2 } } };
  const body = "data: " + JSON.stringify({ model: payload.model, choices: [{ index: 0, delta: { content: "PRIVATE_ANSWER" }, finish_reason: null }] }) + "\n\n"
    + "data: " + JSON.stringify({ ...payload, usage: undefined }) + "\n\n"
    + "data: " + JSON.stringify({ model: payload.model, choices: [], usage: payload.usage }) + "\n\ndata: [DONE]\n\n";
  for (const [type, text] of [["application/json", JSON.stringify(payload)], ["text/event-stream", body]]) {
    const record = observe("chat-completions", text, type);
    assert.equal(record.response_model, "chat-fixture"); assert.equal(record.response_state, "completed");
    assert.equal(record.response_terminal_received, true); assert.equal(record.stop_reason, "stop");
    assert.equal(record.terminal_event, type === "application/json" ? "json" : "[DONE]");
    assert.deepEqual(record.usage, { input_tokens: 20, output_tokens: 6, total_tokens: 26, cached_input_tokens: 5, reasoning_tokens: 2 });
    assert.equal(record.response_final_reasoning_effort, undefined);
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE|reasoning_content|"content"/);
  }
  for (const [reason, state] of [["length", "incomplete"], ["content_filter", "failed"], ["tool_calls", "completed"], ["function_call", "completed"]]) {
    const record = observe("chat-completions", JSON.stringify({ ...payload, choices: [payload.choices[0], { index: 1, finish_reason: reason }] }), "application/json");
    assert.equal(record.response_state, state); assert.equal(record.stop_reason, state === "completed" ? "stop" : reason);
    if (reason === "content_filter") { assert.equal(record.policy_code, reason); assert.equal(record.policy_reason, reason); }
  }
  const missingDone = observe("chat-completions", body.replace("data: [DONE]\n\n", ""));
  assert.equal(missingDone.response_terminal_received, false); assert.equal(missingDone.response_state, undefined);
  const unknown = observe("chat-completions", JSON.stringify({ ...payload, choices: [payload.choices[0], { index: 1, finish_reason: "PRIVATE_UNKNOWN" }] }), "application/json");
  assert.equal(unknown.response_state, undefined); assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE/);
  const textOnly = observe("chat-completions", JSON.stringify({ ...payload, choices: [{ index: 0, finish_reason: "stop", message: { content: "content_filter cyber_policy" } }] }), "application/json");
  assert.equal(textOnly.policy_code, undefined); assert.equal(textOnly.policy_reason, undefined);
  const request = requestMetadata(Buffer.from(JSON.stringify({ model: "chat-fixture", reasoning_effort: "high", stream: true, max_completion_tokens: 200,
    messages: [{ role: "user", content: "PRIVATE_PROMPT" }] })), true, "chat-completions");
  assert.equal(request.message_count, 1); assert.equal(request.reasoning_effort, "high"); assert.equal(request.max_completion_tokens, 200);
  assert.doesNotMatch(JSON.stringify(request), /PRIVATE|messages/);
});

async function fixture(t, protocol, handler, options = {}) {
  const root = await temporaryDirectory("protocol-diagnostics-"), server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const identity = { project: "fixture", terminalId: randomUUID(), runId: randomUUID(), client: protocol === "messages" ? "claude" : "antigravity-cli" };
  const upstream = `http://127.0.0.1:${server.address().port}/provider`;
  const relay = await startChannelDiagnostics({ root, ...identity, upstream, protocol, channel: { id: "selected", name: "Selected", protocol }, ...options });
  t.after(async () => { await relay.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { root, relay, identity, upstream,
    async records(count = 1) { const end = Date.now() + 5000; while (relay.snapshot().records.length < count) {
      assert.ok(Date.now() < end, "record timeout"); await new Promise(resolve => setTimeout(resolve, 10)); }
      await relay.flush(); return relay.snapshot().records; } };
}
const exchange = async (url, headers, body) => { const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  return { status: response.status, body: await response.text() }; };

test("OpenAI gateway relay preserves compressed bytes, path prefixes and private custom headers", async t => {
  let seen;
  const text = 'data: {"model":"chat-fixture","choices":[{"index":0,"delta":{"content":"PRIVATE_ANSWER"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  const compressed = gzipSync(text);
  const f = await fixture(t, "chat-completions", async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen = { url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip", "x-request-id": "PRIVATE_GATEWAY_HEADER" });
    res.end(compressed);
  }, { privateHeaderNames: ["X-Gateway-Token"] });
  const body = gzipSync(JSON.stringify({ model: "chat-fixture", stream: true, messages: [{ role: "user", content: "PRIVATE_PROMPT" }] }));
  const response = await new Promise((resolve, reject) => {
    const req = http.request(f.relay.baseUrl + "/v1/chat/completions?tag=PRIVATE_QUERY", { method: "POST", agent: false, signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", "content-encoding": "gzip", "content-length": body.length,
        authorization: "Bearer PRIVATE_API_KEY", "X-Gateway-Token": "PRIVATE_GATEWAY_HEADER" } }, res => {
      const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks), encoding: res.headers["content-encoding"] }));
    });
    req.on("error", reject); req.end(body);
  });
  assert.equal(response.status, 200); assert.equal(response.encoding, "gzip"); assert.deepEqual(response.body, compressed);
  assert.deepEqual(seen.body, body); assert.equal(seen.url, "/provider/v1/chat/completions?tag=PRIVATE_QUERY");
  assert.equal(seen.headers.authorization, "Bearer PRIVATE_API_KEY"); assert.equal(seen.headers["x-gateway-token"], "PRIVATE_GATEWAY_HEADER");
  const [record] = await f.records();
  assert.equal(record.endpoint, "/chat/completions"); assert.equal(record.request.model, "chat-fixture");
  assert.equal(record.request.message_count, 1); assert.equal(record.result.response_state, "completed");
  assert.equal(record.result.response_terminal_received, true); assert.equal(record.result.stop_reason, "stop");
  assert.equal(record.result.request_id, undefined);
  assert.doesNotMatch(JSON.stringify(f.relay.snapshot()), /PRIVATE|X-Gateway-Token/i);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|X-Gateway-Token/i);
});

test("OpenAI gateway diagnostics preserve rate limits and policy errors without retrying or changing responses", async t => {
  let calls = 0;
  const outcomes = [
    { status: 429, error: { code: "rate_limit", message: "PRIVATE_RATE_ERROR" } },
    { status: 403, error: { type: "cyber_policy", message: "PRIVATE_POLICY_ERROR" } },
    { status: 409, error: { code: "session_binding_invalidated", message: "PRIVATE_BINDING_ERROR" } },
  ];
  const f = await fixture(t, "chat-completions", (req, res) => {
    req.resume(); const outcome = outcomes[calls++];
    res.writeHead(outcome?.status ?? 500, { "content-type": "application/json", "retry-after": "180" });
    res.end(JSON.stringify({ error: outcome?.error }));
  });
  for (const [index, outcome] of outcomes.entries()) {
    const response = await fetch(f.relay.baseUrl + "/v1/chat/completions", { method: "POST", body: "{}" });
    assert.equal(response.status, outcome.status); assert.equal(response.headers.get("retry-after"), "180");
    assert.deepEqual(await response.json(), { error: outcome.error });
    const record = (await f.records(index + 1))[index];
    assert.equal(record.result.http_status, outcome.status); assert.equal(record.result.upstream_error, true);
    assert.equal(record.result.response_state, "failed");
    assert.equal(record.result.policy_code, outcome.status === 403 ? "cyber_policy" : undefined);
    assert.equal(record.request.replay_fallback_attempts, undefined);
  }
  assert.equal(calls, outcomes.length);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE/);
});

test("OpenAI gateway diagnostics cannot enable Responses-only compatibility rewrites", async () => {
  await assert.rejects(startChannelDiagnostics({ protocol: "chat-completions", runId: randomUUID(), replayCompatibility: true }),
    { code: "invalid_diagnostics_protocol" });
});

test("Messages relay preserves endpoint, protocol headers and response bytes with compressed observation", async t => {
  let seen;
  const f = await fixture(t, "messages", async (req, res) => { const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen = { url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
    res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip", "request-id": "message-request-fixture" }); res.end(gzipSync(messages)); });
  const body = JSON.stringify({ model: "claude-fixture", stream: true, messages: [{ role: "user", content: "PRIVATE_PROMPT" }] });
  const response = await exchange(f.relay.baseUrl + "/v1/messages?beta=true", { "x-api-key": "PRIVATE_CC_KEY", "anthropic-version": "2023-06-01", "anthropic-beta": "fixture" }, body);
  assert.equal(response.status, 200); assert.equal(response.body, messages); assert.equal(seen.body, body);
  assert.equal(seen.url, "/provider/v1/messages?beta=true"); assert.equal(seen.headers["x-api-key"], "PRIVATE_CC_KEY");
  assert.equal(seen.headers["anthropic-version"], "2023-06-01"); assert.equal(seen.headers["anthropic-beta"], "fixture");
  const [record] = await f.records(); assert.equal(record.endpoint, "/messages"); assert.equal(record.request.authorization_present, true);
  assert.equal(record.result.request_id, "message-request-fixture"); assert.equal(record.result.response_model, "claude-fixture");
  assert.equal(record.windowAssociation, "runner");
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE/);
  assert.equal((await readChannelDiagnostics(f.root, f.identity)).state, "running");
});
test("Gemini relay preserves header/query authentication and projects paths without query secrets", async t => {
  const seen = [];
  const f = await fixture(t, "gemini", async (req, res) => { const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(200, { "content-type": "text/event-stream" }); res.end("data: " + JSON.stringify(gemini) + "\n\n"); });
  const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "PRIVATE_PROMPT" }] }] });
  const response = await exchange(f.relay.baseUrl + "/v1beta/models/gemini-fixture:streamGenerateContent?alt=sse&key=PRIVATE_QUERY_KEY", { "x-goog-api-key": "PRIVATE_GOOGLE_KEY" }, body);
  assert.equal(response.body, "data: " + JSON.stringify(gemini) + "\n\n"); assert.equal(seen[0].body, body);
  assert.equal(seen[0].headers["x-goog-api-key"], "PRIVATE_GOOGLE_KEY"); assert.match(seen[0].url, /alt=sse&key=PRIVATE_QUERY_KEY$/);
  const [record] = await f.records(); assert.equal(record.endpoint, "/streamGenerateContent"); assert.equal(record.request.model, "gemini-fixture");
  assert.equal(record.result.response_state, "completed"); assert.equal(record.request.authorization_present, true);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE|alt=sse|key=/);
});
test("Messages channel switching retains the accepted request and replaces both auth methods on the next", async t => {
  let route, acceptFirst, releaseFirst;
  const accepted = new Promise(resolve => { acceptFirst = resolve; }), released = new Promise(resolve => { releaseFirst = resolve; }), seen = [];
  const f = await fixture(t, "messages", async (req, res) => { req.resume(); seen.push({ url: req.url, headers: req.headers });
    if (seen.length === 1) { acceptFirst(); await released; }
    res.writeHead(200, { "content-type": "text/event-stream" }); res.end(messages);
  }, { dynamicRoute: true, context: async () => ({ route }) });
  route = { upstream: f.upstream + "/first", headers: { authorization: "Bearer PRIVATE_FIRST" }, channel: { id: "first", protocol: "messages" } };
  const first = exchange(f.relay.baseUrl + "/v1/messages", { authorization: "Bearer PRIVATE_NATIVE", "x-api-key": "PRIVATE_NATIVE_API" }, "{}");
  await accepted;
  route = { upstream: f.upstream + "/second", headers: { "x-api-key": "PRIVATE_SECOND" }, channel: { id: "second", protocol: "messages" } };
  try { assert.equal((await exchange(f.relay.baseUrl + "/v1/messages", { authorization: "Bearer PRIVATE_NATIVE", "x-api-key": "PRIVATE_NATIVE_API" }, "{}")).status, 200); }
  finally { releaseFirst(); }
  assert.equal((await first).status, 200);
  assert.equal(seen[0].headers.authorization, "Bearer PRIVATE_FIRST"); assert.equal(seen[0].headers["x-api-key"], undefined);
  assert.equal(seen[1].headers.authorization, undefined); assert.equal(seen[1].headers["x-api-key"], "PRIVATE_SECOND");
  assert.deepEqual(seen.map(value => value.url), ["/provider/first/v1/messages", "/provider/second/v1/messages"]);
  assert.deepEqual((await f.records(2)).map(value => value.channel.id).sort(), ["first", "second"]);
  assert.doesNotMatch(JSON.stringify(f.relay.snapshot()), /PRIVATE/);
  route = null; const unavailable = await exchange(f.relay.baseUrl + "/v1/messages", {}, "{}");
  assert.equal(unavailable.status, 503); assert.equal(seen.length, 2);
});
