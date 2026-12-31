import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { neonTransport, neonClaudeSettings } from "../src/neon-transport.mjs";
import { startChannelDiagnostics, diagnosticLocation } from "../src/channel-diagnostics.mjs";
import { nativeCliCommand } from "../src/terminals.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { customRetryRule, failureHttpStatus } from "../src/recovery-errors.mjs";

const model = "gemini-4-neon-cc-format";
const ccChannel = { id: "fixture", host: "anyrouter.top", protocol: "messages", model, name: "Synthetic" };
const complete = { id: "msg-fixture", type: "message", role: "assistant", model, stop_reason: "tool_use", stop_sequence: null,
  usage: { input_tokens: 19, output_tokens: 7, cache_read_input_tokens: 3 }, content: [
    { type: "thinking", thinking: "SYNTHETIC_THINKING", signature: "SYNTHETIC_SIGNATURE" },
    { type: "text", text: "SYNTHETIC_OUTPUT" }, { type: "tool_use", id: "tool-fixture", name: "Read", input: { file_path: "verify.txt" } }] };
const request = { model, stream: true, messages: [{ role: "user", content: "SYNTHETIC_PRIVATE_PROMPT" }] };
const deferred = () => { let resolve; return { promise: new Promise(r => { resolve = r; }), get resolve() { return resolve; } }; };
function exchange(url, body = request, { method = "POST", onChunk } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, agent: false, headers: { "content-type": "application/json", authorization: "Bearer SYNTHETIC_KEY" } }, res => {
      const chunks = [];
      res.on("data", chunk => { chunks.push(chunk); onChunk?.(chunk); }); res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject); req.end(method === "GET" ? undefined : JSON.stringify(body));
  });
}
async function fixture(t, handler, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "neon-transport-"));
  const seen = [], server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const row = { path: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString() || "null") };
    seen.push(row); await handler(row, res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const identity = { project: "fixture", terminalId: randomUUID(), runId: randomUUID(), client: "claude" };
  const config = { root, ...identity, channel: ccChannel, protocol: "messages", nativeModel: model,
    upstream: `http://127.0.0.1:${server.address().port}`, ...options };
  const relay = await startChannelDiagnostics(config);
  t.after(async () => {
    await relay.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true });
  });
  return { root, identity, config, relay, seen, url: relay.baseUrl + "/v1/messages" };
}

test("only the exact supported client, host, protocol and model use the Neon adapter", () => {
  assert.equal(neonTransport("claude", ccChannel)?.model, model);
  for (const [client, channel, selected] of [["codex", ccChannel, model], ["claude", { ...ccChannel, host: "agentrouter.org" }, model],
    ["claude", { ...ccChannel, protocol: "gemini" }, model], ["claude", ccChannel, "claude-opus"],
    ["claude", { ...ccChannel, host: "anyrouter.top.evil.invalid" }, model]]) assert.equal(neonTransport(client, channel, selected), null);
  assert.equal(neonTransport("antigravity", { host: "anyrouter.top", protocol: "gemini" }, "gemini-4-neon")?.protocol, "gemini");
});

test("Claude keeps the original resume, MCP, effort and permission arguments with scoped model mappings", () => {
  const sessionId = randomUUID();
  const record = { root: path.resolve("fixture"), project: "fixture", agentId: "agent", id: randomUUID(), runId: randomUUID(),
    cwd: path.resolve("workspace"), agentType: "claude", nativeSessionId: sessionId, model, effort: "xhigh", permissionMode: "bypassPermissions" };
  const command = nativeCliCommand(record, { executable: "claude.exe", channel: ccChannel, modelAdapter: neonTransport("claude", ccChannel) });
  assert.deepEqual(command.args.slice(0, 2), ["--resume", sessionId]);
  for (const value of ["--mcp-config", "--strict-mcp-config", "--effort", "xhigh", "--permission-mode", "bypassPermissions"]) assert.ok(command.args.includes(value));
  const settings = JSON.parse(command.args[command.args.indexOf("--settings") + 1]);
  assert.deepEqual(settings, neonClaudeSettings(neonTransport("claude", ccChannel)));
  assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, model);
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, model);
  assert.doesNotMatch(JSON.stringify(settings), /AUTH_TOKEN|API_KEY|BASE_URL/);
});

test("Messages sends nonstream upstream, pings while waiting and preserves tools, thinking signature and usage", async t => {
  const arrived = deferred(), release = deferred(), ping = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async (_row, res) => { arrived.resolve(); await release.promise; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(complete)); });
  const pending = exchange(f.url, request, { onChunk: c => { if (c.toString().includes(": waiting")) ping.resolve(); } });
  await Promise.all([arrived.promise, ping.promise]);
  assert.equal(f.seen[0].body.stream, false);
  assert.deepEqual(f.seen[0].body.messages, request.messages);
  release.resolve();
  const response = await pending;
  const events = response.body.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));
  assert.equal(events[0].message.stop_reason, null);
  assert.equal(events[0].message.usage.output_tokens, 0);
  assert.ok(events.some(e => e.delta?.signature === "SYNTHETIC_SIGNATURE"));
  const tool = events.find(e => e.content_block?.type === "tool_use"); assert.equal(tool.content_block.id, "tool-fixture");
  assert.equal(events.find(e => e.delta?.type === "input_json_delta").delta.partial_json, JSON.stringify({ file_path: "verify.txt" }));
  assert.deepEqual(events.find(e => e.type === "message_delta").usage, complete.usage);
  assert.equal(events.at(-1).type, "message_stop"); assert.equal(f.seen.length, 1);
  await f.relay.close();
  const stored = await readFile(diagnosticLocation(f.root, f.identity), "utf8");
  assert.doesNotMatch(stored, /SYNTHETIC_PRIVATE_PROMPT|SYNTHETIC_OUTPUT|SYNTHETIC_THINKING|SYNTHETIC_SIGNATURE|SYNTHETIC_KEY/);
});

test("Gemini converts the endpoint, removes only alt=sse and keeps function call signatures", async t => {
  const value = { modelVersion: "gemini-4-neon", candidates: [{ finishReason: "STOP", content: { role: "model",
    parts: [{ functionCall: { name: "read_file", args: { path: "verify.txt" } }, thoughtSignature: "SIGNATURE" }] } }], usageMetadata: { totalTokenCount: 27 } };
  const f = await fixture(t, (_row, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); }, {
    client: "antigravity-cli", protocol: "gemini", nativeModel: "gemini-4-neon", channel: { ...ccChannel, model: "gemini-4-neon", protocol: "gemini" } });
  const body = { contents: [{ role: "user", parts: [{ functionResponse: { name: "previous", response: { value: 1 } }, thoughtSignature: "PRIOR" }] }] };
  const response = await exchange(f.relay.baseUrl + "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&other=kept", body);
  assert.equal(f.seen[0].path, "/v1beta/models/gemini-4-neon:generateContent?other=kept");
  assert.deepEqual(f.seen[0].body, body);
  assert.deepEqual(JSON.parse(response.body.split("\n").find(line => line.startsWith("data:")).slice(5)), value);
  const catalog = await exchange(f.relay.baseUrl + "/v1beta/models", null, { method: "GET" });
  assert.equal(JSON.parse(catalog.body).models[0].name, "models/gemini-4-neon"); assert.equal(f.seen.length, 1);
});

test("token counting and native nonstream output stay JSON and retain real upstream values", async t => {
  const f = await fixture(t, (_row, res) => { res.setHeader("content-type", "application/json"); res.end('{"input_tokens":731}'); });
  const response = await exchange(f.url + "/count_tokens", { model, messages: request.messages });
  assert.equal(JSON.parse(response.body).input_tokens, 731); assert.equal(f.seen.length, 1);
  assert.equal(f.seen[0].body.stream, undefined);
});

test("a native model change away from Neon leaves its streaming protocol unchanged", async t => {
  const f = await fixture(t, (_row, res) => { res.setHeader("content-type", "text/event-stream"); res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'); });
  const body = { ...request, model: "claude-other" }, response = await exchange(f.url, body);
  assert.deepEqual(f.seen[0].body, body);
  assert.equal(response.body, 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
  assert.equal(f.seen.length, 1);
});

test("Gemini prompt blocks keep their native reason instead of becoming a retryable incomplete response", async t => {
  const value = { promptFeedback: { blockReason: "PROHIBITED_CONTENT" }, usageMetadata: { promptTokenCount: 12 } };
  const f = await fixture(t, (_row, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); }, {
    client: "antigravity-cli", protocol: "gemini", nativeModel: "gemini-4-neon", channel: { ...ccChannel, model: "gemini-4-neon", protocol: "gemini" } });
  const response = await exchange(f.relay.baseUrl + "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", { contents: [] });
  assert.match(response.body, /PROHIBITED_CONTENT/); assert.doesNotMatch(response.body, /invalid_upstream_response/);
  assert.equal(f.seen.length, 1);
});

for (const [label, status, value] of [["rate limit", 429, { error: { type: "rate_limit_error", message: "429 too many requests" } }],
  ["safety rejection", 400, { error: { type: "cyber_policy", message: "Request blocked by cyber policy" } }],
  ["incomplete message", 200, { ...complete, stop_reason: null }]]) {
  test(`Neon ${label} remains a failure without retry or a successful empty message`, async t => {
    const f = await fixture(t, (_row, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); });
    const response = await exchange(f.url);
    assert.match(response.body, /event: error/); assert.doesNotMatch(response.body, /event: message_(start|stop)/);
    if (status !== 200) assert.match(response.body, new RegExp(value.error.type));
    assert.equal(f.seen.length, 1);
  });
}

test("a timeout after heartbeat reports failure and issues no second upstream request", async t => {
  const f = await fixture(t, () => {}, { timeoutMs: 40 });
  const response = await exchange(f.url);
  assert.match(response.body, /upstream_timeout/); assert.doesNotMatch(response.body, /message_stop/); assert.equal(f.seen.length, 1);
});

for (const protocol of ["messages", "gemini"]) {
  for (const status of [401, 402, 403, 429, 503]) {
    test(`${protocol} converted HTTP ${status} retains the guard classification despite generic provider text`, async t => {
      const options = protocol === "messages" ? {} : { client: "antigravity-cli", protocol,
        nativeModel: "gemini-4-neon", channel: { ...ccChannel, model: "gemini-4-neon", protocol } };
      const f = await fixture(t, (_row, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: "Temporarily unavailable, please retry later" } }));
      }, options);
      const url = protocol === "messages" ? f.url : f.relay.baseUrl + "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse";
      const response = await exchange(url, protocol === "messages" ? request : { contents: [] });
      assert.equal(response.status, 200); // committed by the waiting heartbeat
      const value = JSON.parse(response.body.split("\n").find(line => line.startsWith("data:")).slice(5));
      const blocked = [401, 402, 403].includes(status);
      for (const text of [JSON.stringify(value), value.error.message]) {
        assert.equal(failureHttpStatus(text), status);
        const failure = classifyFailure("unknown", text, ["temporarily unavailable"]);
        assert.equal(failure.recovery, blocked ? "blocked" : "transient");
        if (blocked) {
          assert.equal(classifyFailure("server_error", text).recovery, "blocked");
          assert.equal(customRetryRule(text, ["temporarily unavailable"]), null);
        } else assert.equal(failure.error, status === 429 ? "rate_limit" : "server_error");
      }
      assert.equal(f.seen.length, 1);
      assert.doesNotMatch(response.body, /message_(start|stop)|content_block_start/);
    });
  }
  test(`${protocol} preserves an embedded refusal code even when HTTP and provider type are generic`, async t => {
    const options = protocol === "messages" ? {} : { client: "antigravity-cli", protocol,
      nativeModel: "gemini-4-neon", channel: { ...ccChannel, model: "gemini-4-neon", protocol } };
    const f = await fixture(t, (_row, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "api_error", code: "cyber_policy", message: "Temporarily unavailable" } }));
    }, options);
    const response = await exchange(protocol === "messages" ? f.url : f.relay.baseUrl + "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      protocol === "messages" ? request : { contents: [] });
    const value = JSON.parse(response.body.split("\n").find(line => line.startsWith("data:")).slice(5));
    for (const text of [JSON.stringify(value), value.error.message]) {
      const failure = classifyFailure("server_error", text, ["temporarily unavailable"]);
      assert.equal(failure.policyCode, "cyber_policy"); assert.equal(failure.recovery, "blocked");
      assert.equal(customRetryRule(text, ["temporarily unavailable"]), null);
    }
    assert.equal(f.seen.length, 1); assert.doesNotMatch(response.body, /message_stop/);
  });
}

test("manual close cancels the outstanding request and clears the relay job", async t => {
  const pending = deferred();
  const f = await fixture(t, () => { pending.resolve(); });
  const response = exchange(f.url).catch(error => ({ error: error.code }));
  await pending.promise; await f.relay.close(); await response;
  assert.equal(f.relay.snapshot().inflight, 0); assert.equal(f.seen.length, 1);
});
