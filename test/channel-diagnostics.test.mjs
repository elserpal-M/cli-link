import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import zlib, { gzipSync, deflateSync, brotliCompressSync } from "node:zlib";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { CaptureResponseReader, MAX_CAPTURE_BODY, projectResponseMetadata, requestMetadata } from "../src/capture-metadata.mjs";
import { startChannelDiagnostics, readChannelDiagnostics, stopChannelDiagnostics, diagnosticLocation, requestSession } from "../src/channel-diagnostics.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { cert, key } from "./support/network-proxy-tls.mjs";

const secret = "fixture-private-auth-key";
const channel = { id: "fixture-any", name: "Fixture Any", host: "fixture.invalid", model: "fixture-model", protocol: "responses" };
const body = Buffer.from(JSON.stringify({ model: "fixture-model", reasoning: { effort: "xhigh" }, stream: true, input: "PRIVATE_PROMPT_你好" }));
const event = (type, response = {}) => "data: " + JSON.stringify({ type, response }) + "\n\n";
const completed = event("response.completed", { model: "fixture-model", status: "completed", reasoning: { effort: "max" },
  output: [{ content: [{ text: "PRIVATE_ANSWER_你好" }] }], usage: { input_tokens: 12, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } } });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { resolve, promise }; };
// 中转真正回出去的报错按 Codex 的格式包一层，交给 Desktop 会话守护分类；message 和整段正文两种显示都要分对。
const guardKind = (status, text, retryableErrors = []) => latestTurnEvidence({ turns: [{ id: "relay-turn", status: "failed",
  error: { message: `unexpected status ${status === 504 ? "504 Gateway Timeout" : "502 Bad Gateway"}: ${text}, url: PRIVATE_ENDPOINT` } }] }, retryableErrors).failureKind;
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline, "diagnostic result did not arrive"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
function exchange(url, { headers = {}, data = body, method = "POST" } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method, agent: false, signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", authorization: "Bearer " + secret, ...headers } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject); request.end(data);
  });
}
async function fixture(t, handler = (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed); }, options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-diagnostics-")), server = http.createServer(handler), relays = [];
  t.after(async () => {
    for (const relay of relays) await relay.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const identity = { project: "fixture", terminalId: randomUUID(), runId: randomUUID() };
  const config = { root, ...identity, channel, upstream: "http://127.0.0.1:" + server.address().port + "/upstream/v1",
    context: async () => ({ sessionId: "11111111-1111-4111-8111-111111111111", taskId: "fixture-task", attempt: 2, taskAssociation: "claimed" }), ...options };
  const relay = await startChannelDiagnostics(config); relays.push(relay);
  return { root, server, config, identity, relay, relays, url: relay.baseUrl + "/responses",
    async records(count = 1) { await until(() => relay.snapshot().records.length >= count); await relay.flush(); return relay.snapshot().records; } };
}

async function anotherUpstream(t, handler) {
  const server = http.createServer(handler);
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}/other/v1`;
}

test("history diagnostics forward the original bytes and persist only derived counts", async t => {
  let received;
  const f = await fixture(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received = Buffer.concat(chunks);
    res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed);
  });
  const data = Buffer.from(JSON.stringify({ model: "fixture-model", stream: true, instructions: "PRIVATE_RULES",
    tools: [{ type: "function", name: "PRIVATE_TOOL" }], history: { user_inputs: 999 }, input: [
      { role: "user", content: "PRIVATE_TASK" },
      { type: "reasoning", encrypted_content: "PRIVATE_CIPHER" },
      { type: "function_call", call_id: "PRIVATE_CALL", name: "PRIVATE_TOOL", arguments: "PRIVATE_ARGUMENTS" },
      { type: "function_call_output", call_id: "PRIVATE_CALL", output: "PRIVATE_RESULT" },
      { role: "assistant", content: "PRIVATE_ANSWER" },
      { role: "user", content: "PRIVATE_FOLLOWUP" },
    ] }));
  assert.equal((await exchange(f.url, { data })).status, 200);
  assert.deepEqual(received, data, "observing history must not seed, fold or edit the upstream request");
  const [record] = await f.records();
  assert.deepEqual(record.request.history, { user_inputs: 2, assistant_groups: 2, tool_calls: 1, tool_results: 1,
    tool_definitions: 1, instructions_present: true, server_context: false, compacted: false });
  const persisted = await readChannelDiagnostics(f.root, f.identity);
  assert.deepEqual(persisted.records[0].request.history, record.request.history);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE/);
});

test("live routing changes the next request while an in-flight response keeps its own upstream and credentials", async t => {
  const received = deferred(), release = deferred(), seen = [];
  let selected;
  const f = await fixture(t, async (req, res) => {
    seen.push({ upstream: "first", headers: req.headers, path: req.url }); req.resume();
    received.resolve(); await release.promise;
    res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed);
  }, { dynamicRoute: true, context: async () => ({ route: selected }) });
  const second = await anotherUpstream(t, (req, res) => {
    seen.push({ upstream: "second", headers: req.headers, path: req.url }); req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed);
  });
  selected = { upstream: f.config.upstream, authorization: "Bearer PRIVATE_FIRST_KEY", channel, replayCompatibility: false };
  const first = exchange(f.url, { headers: { "x-api-key": "PRIVATE_OLD_KEY", "openai-organization": "PRIVATE_OLD_ORG",
    "openai-project": "PRIVATE_OLD_PROJECT", "chatgpt-account-id": "PRIVATE_OLD_ACCOUNT" } });
  await received.promise;
  selected = { upstream: second, authorization: "Bearer PRIVATE_SECOND_KEY", channel: { ...channel, id: "second", name: "Second" } };
  try {
    assert.equal((await exchange(f.url, { headers: { "x-api-key": "PRIVATE_OLD_KEY", "openai-organization": "PRIVATE_OLD_ORG",
      "openai-project": "PRIVATE_OLD_PROJECT", "chatgpt-account-id": "PRIVATE_OLD_ACCOUNT" } })).status, 200);
  } finally { release.resolve(); }
  assert.equal((await first).status, 200);
  assert.deepEqual(seen.map(item => item.upstream), ["first", "second"]);
  assert.deepEqual(seen.map(item => item.headers.authorization), ["Bearer PRIVATE_FIRST_KEY", "Bearer PRIVATE_SECOND_KEY"]);
  assert.deepEqual(seen.map(item => item.path), ["/upstream/v1/responses", "/other/v1/responses"]);
  for (const request of seen) for (const header of ["x-api-key", "openai-organization", "openai-project", "chatgpt-account-id"])
    assert.equal(request.headers[header], undefined, header);
  const records = await f.records(2);
  assert.deepEqual(records.map(item => item.channel.id).sort(), ["fixture-any", "second"]);
  assert.equal(f.relay.snapshot().channel.id, "second", "a late old response does not restore the old snapshot channel");
  assert.doesNotMatch(JSON.stringify(f.relay.snapshot()), /PRIVATE_|fixture-private-auth-key/);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE_|fixture-private-auth-key/);
});

test("live routing preserves streaming requests through their accepted network proxy without exposing proxy credentials", { timeout: 15000 }, async t => {
  const received = deferred(), release = deferred(), seen = [], connects = [];
  const originalCAs = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...originalCAs, cert]);
  t.after(() => { release.resolve(); tls.setDefaultCACertificates(originalCAs); });
  let selected;
  const f = await fixture(t, (_req, res) => { res.statusCode = 500; res.end("Unexpected direct request"); },
    { dynamicRoute: true, context: async () => ({ route: selected }) });
  async function proxy(via, password, hold = false) {
    const sockets = new Set();
    const upstream = https.createServer({ cert, key }, async (req, res) => {
      seen.push({ via, url: req.url, proxyAuth: req.headers["proxy-authorization"] }); req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (hold) { res.write(event("response.created", { status: "in_progress" })); received.resolve(); await release.promise; }
      res.end(completed);
    });
    const forwarder = http.createServer();
    forwarder.on("connect", (req, socket, head) => {
      connects.push({ via, target: req.url, auth: req.headers["proxy-authorization"] });
      const peer = net.connect(upstream.address().port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) peer.write(head);
        socket.pipe(peer); peer.pipe(socket);
      });
      for (const connection of [socket, peer]) { sockets.add(connection); connection.once("close", () => sockets.delete(connection)); }
      socket.on("error", () => peer.destroy()); peer.on("error", () => socket.destroy());
    });
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      for (const server of [forwarder, upstream]) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    });
    for (const server of [upstream, forwarder]) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://fixture-proxy-user:${password}@127.0.0.1:${forwarder.address().port}`;
  }
  const proxyA = await proxy("first", "private-proxy-a", true), proxyB = await proxy("second", "private-proxy-b");
  const upstream = "https://proxy-upstream.invalid/v1";
  selected = { upstream, authorization: "Bearer fixture-upstream", channel, proxyEnv: { HTTPS_PROXY: proxyA } };
  const pending = exchange(f.url);
  await Promise.race([received.promise, pending.then(result => { throw new Error(`Proxy request completed before streaming: ${result.status} ${result.body}`); })]);
  selected = { upstream, authorization: "Bearer fixture-upstream", channel: { ...channel, id: "second" }, proxyEnv: { HTTPS_PROXY: proxyB } };
  try { assert.equal((await exchange(f.url)).body.toString(), completed); } finally { release.resolve(); }
  assert.equal((await pending).body.toString(), event("response.created", { status: "in_progress" }) + completed);
  assert.deepEqual(seen.map(row => row.via), ["first", "second"]);
  assert.ok(seen.every(row => row.url === "/v1/responses" && row.proxyAuth === undefined));
  assert.deepEqual(connects.map(row => row.target), ["proxy-upstream.invalid:443", "proxy-upstream.invalid:443"]);
  assert.deepEqual(connects.map(row => row.auth), ["private-proxy-a", "private-proxy-b"].map(secret => "Basic " + Buffer.from(`fixture-proxy-user:${secret}`).toString("base64")));
  const records = await f.records(2); assert.deepEqual(records.map(row => row.channel.id).sort(), ["fixture-any", "second"]);
  const persisted = await readFile(diagnosticLocation(f.root, f.identity), "utf8");
  for (const value of [proxyA, proxyB, "private-proxy-a", "private-proxy-b", ...connects.map(row => row.auth)]) assert.ok(!persisted.includes(value));
});

test("a ciphertext retry stays on its accepted live route even if the selection changes before the failure", async t => {
  const received = deferred(), release = deferred(), seen = [];
  let selected, secondCalls = 0;
  const f = await fixture(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen.push({ body: JSON.parse(Buffer.concat(chunks).toString()), authorization: req.headers.authorization });
    if (seen.length === 1) {
      received.resolve(); await release.promise;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(event("response.created", { status: "in_progress", output: [] }) + event("response.failed", {
        status: "failed", output: [], error: { code: "server_error", message: "Encrypted function output content could not be decrypted or decoded." } }));
    } else { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed); }
  }, { dynamicRoute: true, context: async () => ({ route: selected }) });
  const second = await anotherUpstream(t, (req, res) => { secondCalls++; req.resume(); res.end("second"); });
  selected = { upstream: f.config.upstream, authorization: "Bearer PRIVATE_ACCEPTED_KEY", channel, replayCompatibility: true };
  const original = { model: "fixture-model", stream: true, input: [{ type: "agent_message", id: "old-agent-id", author: "fixture",
    content: [{ type: "input_text", text: "KEEP_MESSAGE" }, { type: "encrypted_content", encrypted_content: "PRIVATE_CIPHERTEXT" }] }] };
  const pending = exchange(f.url, { data: Buffer.from(JSON.stringify(original)) });
  await received.promise;
  selected = { upstream: second, authorization: "Bearer PRIVATE_LATER_KEY", channel: { ...channel, id: "second" }, replayCompatibility: true };
  release.resolve();
  assert.equal((await pending).body.toString(), completed);
  assert.equal(secondCalls, 0);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen.map(item => item.authorization), ["Bearer PRIVATE_ACCEPTED_KEY", "Bearer PRIVATE_ACCEPTED_KEY"]);
  assert.deepEqual(seen[1].body.input, [{ type: "agent_message", author: "fixture", content: [{ type: "input_text", text: "KEEP_MESSAGE" }] }]);
  assert.equal(original.input[0].content.length, 2);
  const record = (await f.records())[0];
  assert.equal(record.request.replay_fallback_attempts, 1);
  assert.equal(record.channel.id, channel.id);
  assert.equal((await exchange(f.url)).body.toString(), "second");
  assert.equal(secondCalls, 1);
});

test("an unavailable live route never falls back to the launch upstream or exposes its private error", async t => {
  let calls = 0, route, broken = true;
  const f = await fixture(t, (req, res) => { calls++; req.resume(); res.end("unexpected old route"); }, {
    dynamicRoute: true, context: async () => { if (broken) throw new Error("PRIVATE_KEY_AND_ENDPOINT"); return { route }; },
  });
  let response = await exchange(f.url);
  assert.equal(response.status, 503); assert.match(response.body.toString(), /channel_route_unavailable/);
  assert.doesNotMatch(response.body.toString(), /PRIVATE_KEY_AND_ENDPOINT/);
  broken = false;
  for (const invalid of [undefined, { upstream: f.config.upstream }, { upstream: "https://user:PRIVATE_KEY@invalid/v1", authorization: "Bearer fixture" }]) {
    route = invalid;
    response = await exchange(f.url); assert.equal(response.status, 503);
  }
  assert.equal(calls, 0);
  assert.equal(f.relay.snapshot().inflight, 0);
});

test("live routes isolate remembered session rebindings by upstream even when the credential is the same", async t => {
  let selected;
  const firstIds = [], secondIds = [], session = randomUUID();
  const f = await fixture(t, (req, res) => {
    firstIds.push(req.headers.session_id); req.resume();
    if (firstIds.length === 1) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: 30013, message: "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id" } }));
    } else res.end("first");
  }, { dynamicRoute: true, context: async () => ({ route: selected }) });
  const second = await anotherUpstream(t, (req, res) => { secondIds.push(req.headers.session_id); req.resume(); res.end("second"); });
  selected = { upstream: f.config.upstream, authorization: "Bearer PRIVATE_SHARED_KEY", channel, replayCompatibility: true };
  assert.equal((await exchange(f.url, { headers: { session_id: session } })).status, 200);
  assert.equal(firstIds.length, 2); assert.equal(firstIds[0], session); assert.notEqual(firstIds[1], session);
  selected = { ...selected, upstream: second, channel: { ...channel, id: "second" } };
  assert.equal((await exchange(f.url, { headers: { session_id: session } })).status, 200);
  assert.deepEqual(secondIds, [session]);
});

test("effort metadata distinguishes first, latest, missing terminal values and conflicting fields without retaining content", () => {
  const result = {}, reader = new CaptureResponseReader("text/event-stream", result);
  const text = event("response.created", { model: "fixture-model", reasoning: { effort: "xhigh" } })
    + event("response.in_progress", { reasoning: { effort: "max" }, reasoning_effort: "high" })
    + 'data: {"type":"response.reasoning_summary_text.delta","delta":"PRIVATE_REASONING_你好"}\r\n\r\n'
    + event("response.completed", { status: "completed", output: "PRIVATE_ANSWER" }) + "data: [DONE]\n\n";
  for (const byte of Buffer.from(text)) reader.feed(Buffer.from([byte]));
  reader.end();
  const safe = projectResponseMetadata(result);
  assert.equal(safe.response_first_reasoning_effort, "xhigh");
  assert.equal(safe.response_latest_reasoning_effort, "max");
  assert.equal(safe.response_final_reasoning_effort, undefined, "a missing terminal effort never inherits an earlier value");
  assert.equal(safe.response_terminal_received, true); assert.equal(safe.response_reasoning_effort_changed, true);
  assert.equal(safe.response_effort_conflict, true); assert.equal(safe.reasoning_delta_events, 1); assert.equal(safe.stream_done, true);
  assert.doesNotMatch(JSON.stringify(safe), /PRIVATE|delta":|output":/);
  assert.deepEqual(requestMetadata(Buffer.from("not json")), { body_bytes: 8, json: false, authorization_present: false });
  const invalid = requestMetadata(Buffer.from('{"reasoning":{"effort":"PRIVATE_EFFORT"},"input":"PRIVATE_PROMPT"}'));
  assert.equal(invalid.reasoning.effort, "[unrecognized]"); assert.doesNotMatch(JSON.stringify(invalid), /PRIVATE/);
});

test("known ultra spellings survive metadata projection while arbitrary effort text stays redacted", () => {
  for (const effort of ["ultra", "ultracode", "PRIVATE_UNKNOWN"]) {
    const expected = effort.startsWith("PRIVATE") ? "[unrecognized]" : effort;
    const request = requestMetadata(Buffer.from(JSON.stringify({ reasoning: { effort }, input: "PRIVATE_PROMPT" })));
    const result = {}, reader = new CaptureResponseReader("application/json", result);
    reader.feed(Buffer.from(JSON.stringify({ reasoning: { effort }, output: "PRIVATE_OUTPUT" })));
    reader.end();
    const response = projectResponseMetadata(result);
    assert.equal(request.reasoning.effort, expected);
    assert.equal(response.response_final_reasoning_effort, expected);
    assert.equal(response.response_effort_sequence[0].effort, expected);
    assert.doesNotMatch(JSON.stringify({ request, response }), /PRIVATE/);
  }
});

test("every public diagnostics state and live snapshot omits storagePath and private values", async testContext => {
  const diagnosticFixture = await fixture(testContext), snapshots = [];
  const missing = { ...diagnosticFixture.identity, terminalId: randomUUID() };
  const off = await readChannelDiagnostics(diagnosticFixture.root, missing);
  assert.equal(off.state, "off"); snapshots.push(off);
  snapshots.push(diagnosticFixture.relay.snapshot());
  const live = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
  assert.equal(live.state, "running"); snapshots.push(live);
  assert.equal(live.messageEventCapture, true);
  assert.equal(live.responseTextRepairSupported, true);
  const served = await exchange(diagnosticFixture.relay.baseUrl.replace(/\/v1$/, "/snapshot"), { method: "GET", data: Buffer.alloc(0) });
  assert.equal(served.status, 200); snapshots.push(JSON.parse(served.body));
  await diagnosticFixture.relay.close();
  const stopped = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
  assert.equal(stopped.state, "stopped"); snapshots.push(stopped);
  assert.equal(stopped.messageEventCapture, null);
  assert.equal(stopped.responseTextRepairSupported, null);
  const file = diagnosticLocation(diagnosticFixture.root, diagnosticFixture.identity), stored = JSON.parse(await readFile(file, "utf8"));
  const connectionToken = stored.connection.token;
  await writeFile(file, JSON.stringify({ ...stored, state: "running", connection: { ...stored.connection, port: 0 } }));
  const unreachable = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
  assert.deepEqual([unreachable.state, unreachable.storageFailed], ["unavailable", false]); snapshots.push(unreachable);
  assert.equal(unreachable.messageEventCapture, null);
  assert.equal(unreachable.responseTextRepairSupported, null);
  const oldLive = { ...live };
  delete oldLive.messageEventCapture;
  delete oldLive.responseTextRepairSupported;
  const legacy = http.createServer((_req, res) => res.end(JSON.stringify(oldLive)));
  await new Promise(resolve => legacy.listen(0, "127.0.0.1", resolve));
  try {
    await writeFile(file, JSON.stringify({ ...stored, state: "running", connection: { ...stored.connection, port: legacy.address().port } }));
    const old = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
    assert.equal(old.state, "running");
    assert.equal(old.messageEventCapture, null, "old live process overrides the saved capability");
    assert.equal(old.responseTextRepairSupported, null, "an older relay cannot inherit support from the saved snapshot");
  } finally { await new Promise(resolve => legacy.close(resolve)); }
  await writeFile(file, JSON.stringify({ ...stored, state: "PRIVATE_SYNTHETIC_STATE" }));
  const unknown = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
  assert.equal(unknown.state, "unavailable"); snapshots.push(unknown);
  await writeFile(file, "malformed PRIVATE_SYNTHETIC_STORAGE_ERROR");
  const unavailable = await readChannelDiagnostics(diagnosticFixture.root, diagnosticFixture.identity);
  assert.deepEqual([unavailable.state, unavailable.storageFailed], ["unavailable", true]); snapshots.push(unavailable);
  for (const snapshot of snapshots) {
    const text = JSON.stringify(snapshot);
    assert.ok(!Object.hasOwn(snapshot, "storagePath") && !text.includes("storagePath"), "public diagnostics exposed storagePath");
    assert.ok(!text.includes(diagnosticFixture.root) && !text.includes(JSON.stringify(diagnosticFixture.root).slice(1, -1)) && !text.includes(file)
      && !text.includes(connectionToken) && !text.includes(secret) && !text.includes(diagnosticFixture.config.upstream), "public diagnostics exposed a private fixture value");
    assert.doesNotMatch(text, /PRIVATE_SYNTHETIC/);
  }
});

test("status reads omit history on the wire and retain live identity and legacy relay compatibility", async t => {
  const f = await fixture(t);
  assert.equal((await exchange(f.url)).status, 200);
  const records = await f.records();
  const endpoint = f.relay.baseUrl.replace(/\/v1$/, "/snapshot");
  const status = await exchange(endpoint + "?records=0", { method: "GET", data: Buffer.alloc(0) });
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.body), { ...f.relay.snapshot(), records: [] });

  const full = await readChannelDiagnostics(f.root, f.identity);
  const readStatus = () => readChannelDiagnostics(f.root, f.identity, { includeRecords: false });
  assert.deepEqual(full.records, records);
  assert.deepEqual(await readStatus(), { ...full, records: [] });
  await f.relay.close();
  const stored = await readChannelDiagnostics(f.root, f.identity);
  assert.equal(stored.state, "stopped");
  assert.deepEqual(stored.records, records);
  assert.deepEqual(await readStatus(), { ...stored, records: [] });

  const file = diagnosticLocation(f.root, f.identity), saved = JSON.parse(await readFile(file, "utf8"));
  const legacy = http.createServer((_req, res) => res.end(JSON.stringify(full)));
  await new Promise(resolve => legacy.listen(0, "127.0.0.1", resolve));
  try {
    const connection = { ...saved.connection, port: legacy.address().port };
    await writeFile(file, JSON.stringify({ ...saved, state: "running", connection }));
    assert.deepEqual(await readStatus(), { ...full, records: [] });
    await writeFile(file, JSON.stringify({ ...saved, state: "running", runId: randomUUID(), connection }));
    const changed = await readStatus();
    assert.deepEqual([changed.state, changed.currentRun, changed.inflight, changed.records], ["unavailable", false, null, []]);
  } finally { await new Promise(resolve => legacy.close(resolve)); }
});

test("SSE completion and provider failure remain separate from a bare DONE marker and malformed events", () => {
  const result = {}, reader = new CaptureResponseReader("text/event-stream", result);
  reader.feed(Buffer.from("data: [DONE]\n\ndata: PRIVATE_BROKEN_JSON\n\n")); reader.end();
  assert.equal(result.response_terminal_received, false); assert.equal(result.stream_done, true); assert.equal(result.unparsed_events, 1);
  const failed = {}, failureReader = new CaptureResponseReader("text/event-stream", failed);
  failureReader.feed(Buffer.from(event("response.failed", { status: "failed", error: { message: "PRIVATE_ERROR" } }))); failureReader.end();
  assert.equal(failed.response_state, "failed"); assert.equal(failed.response_terminal_received, true); assert.equal(failed.upstream_error, true);
  assert.doesNotMatch(JSON.stringify(projectResponseMetadata(failed)), /PRIVATE_ERROR/);
  const chat = {}, chatReader = new CaptureResponseReader("text/event-stream", chat);
  chatReader.feed(Buffer.from('data: {"choices":[{"delta":{"content":"PRIVATE_CHAT"}}],"reasoning_effort":"high"}\n\ndata: [DONE]\n\n')); chatReader.end();
  assert.equal(projectResponseMetadata(chat).response_final_event, "[DONE]");
  assert.equal(chat.response_final_reasoning_effort, "high");
});

test("Responses recording preserves message event order and forwards all four stream shapes unchanged", async t => {
  const added = "response.output_item.added", delta = "response.output_text.delta", done = "response.output_item.done";
  const item = { id: "PRIVATE_ITEM", type: "message", role: "assistant", content: [{ type: "output_text", text: "PRIVATE_ANSWER" }] };
  const frame = (type, fields) => "data: " + JSON.stringify({ type, ...fields }) + "\n\n";
  const start = frame(added, { item: { ...item, content: [] }, output_index: 0 });
  const text = frame(delta, { item_id: item.id, output_index: 0, content_index: 0, delta: "PRIVATE_DELTA" });
  const end = frame(done, { item, output_index: 0 });
  let capture = true, payload, requests = 0;
  const f = await fixture(t, (req, res) => {
    requests++; req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(payload.subarray(0, 13)); res.end(payload.subarray(13));
  }, { context: async () => ({ capture }) });
  for (const [opening, ending] of [[true, true], [false, false], [false, true], [true, false]]) {
    payload = Buffer.from(event("response.created") + (opening ? start : "") + text + text + (ending ? end : "")
      + event("response.completed", { status: "completed", output: ending ? [item] : [] }));
    const before = requests;
    const response = await exchange(f.url);
    assert.equal(requests - before, 1); assert.equal(response.status, 200); assert.deepEqual(response.body, payload);
    const { result } = (await f.records(requests)).at(-1);
    const firstDelta = opening ? 3 : 2;
    assert.deepEqual(result.response_message_events, [
      ...(opening ? [{ event: added, event_index: 2, output_index: 0 }] : []),
      { event: delta, event_index: firstDelta, last_event_index: firstDelta + 1, output_index: 0 },
      ...(ending ? [{ event: done, event_index: firstDelta + 2, output_index: 0 }] : []),
    ]);
    assert.equal(result.response_final_event, "response.completed"); assert.equal(result.message_events_truncated, undefined);
  }
  capture = false;
  assert.deepEqual((await exchange(f.url)).body, payload);
  await until(() => f.relay.snapshot().passedWithoutRecording === 1); await f.relay.flush();
  assert.equal(requests, 5); assert.equal(f.relay.snapshot().records.length, 4);
  const saved = await readFile(diagnosticLocation(f.root, f.identity), "utf8");
  assert.doesNotMatch(saved, /PRIVATE_|fixture-private-auth-key/);
  assert.deepEqual(JSON.parse(saved).records.map(row => row.result.response_message_events), f.relay.snapshot().records.map(row => row.result.response_message_events));
});

test("direct Responses routes repair orphan text on success and failure, including with capture disabled", async t => {
  const responseId = "resp_direct_fixture", itemId = "msg_direct_fixture";
  const frame = (type, fields = {}) => "data: " + JSON.stringify({ type, ...fields }) + "\n\n";
  const created = frame("response.created", { response: { id: responseId, status: "in_progress", output: [] } });
  const delta = frame("response.output_text.delta", { output_index: 0, content_index: 0, item_id: itemId, delta: "partial text" });
  const failed = Buffer.from(created + delta + frame("response.failed", { response: { id: responseId, status: "failed", output: [],
    error: { type: "upstream_error", code: "UPSTREAM_HTTP_STATUS", message: "synthetic rejection" } } }));
  const succeeded = Buffer.from(created + delta + frame("response.completed", { response: { id: responseId, status: "completed", output: [],
    usage: { output_tokens: 2 } } }));
  const missingCreated = Buffer.from(delta + frame("response.completed", { response: { id: responseId, status: "completed", output: [],
    usage: { output_tokens: 2 } } }));
  const message = { type: "message", id: itemId, role: "assistant", status: "in_progress", content: [] };
  const normal = Buffer.from(created + frame("response.output_item.added", { output_index: 0, item: message })
    + frame("response.content_part.added", { output_index: 0, content_index: 0, item_id: itemId, part: { type: "output_text", text: "", annotations: [] } })
    + delta.replace("partial text", "normal text")
    + frame("response.completed", { response: { id: responseId, status: "completed", output: [
      { ...message, status: "completed", content: [{ type: "output_text", text: "normal text", annotations: [] }] }] } }));
  let capture = true, payload = failed;
  const upstreamRequests = [];
  const f = await fixture(t, (req, res) => {
    const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      upstreamRequests.push({ body: Buffer.concat(chunks), acceptEncoding: req.headers["accept-encoding"] });
      res.writeHead(200, { "content-type": "text/event-stream" }); res.end(payload);
    });
  }, { context: async () => ({ capture }) });
  const parse = response => response.body.toString("utf8").split(/\r?\n/).filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6)));

  const failedResponse = await exchange(f.url);
  const failedEvents = parse(failedResponse), failedTerminal = failedEvents.at(-1);
  assert.equal(failedResponse.status, 200);
  assert.deepEqual(failedEvents.map(row => row.type), ["response.created", "response.output_item.added", "response.content_part.added",
    "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.failed"]);
  assert.equal(failedTerminal.response.output[0].content[0].text, "partial text");
  assert.deepEqual(failedTerminal.response.error, { type: "upstream_error", code: "UPSTREAM_HTTP_STATUS", message: "synthetic rejection" });

  payload = succeeded;
  const successResponse = await exchange(f.url), successEvents = parse(successResponse);
  assert.equal(successResponse.status, 200);
  assert.equal(successEvents.at(-1).response.output[0].content[0].text, "partial text");
  assert.deepEqual(successEvents.at(-1).response.usage, { output_tokens: 2 });

  payload = missingCreated;
  const missingCreatedResponse = await exchange(f.url), missingCreatedEvents = parse(missingCreatedResponse);
  assert.equal(missingCreatedResponse.status, 200);
  assert.deepEqual(missingCreatedEvents.map(row => row.type), ["response.created", "response.output_item.added", "response.content_part.added",
    "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed"]);
  assert.equal(missingCreatedEvents[0].response.id, responseId);
  assert.equal(missingCreatedEvents.at(-1).response.output[0].content[0].text, "partial text");
  assert.deepEqual(missingCreatedEvents.at(-1).response.usage, { output_tokens: 2 });

  payload = normal;
  const normalResponse = await exchange(f.url);
  assert.deepEqual(normalResponse.body, normal, "a native structured stream remains byte-for-byte unchanged");

  const records = await f.records(4);
  assert.deepEqual(records.map(row => row.result.response_text_repaired), [true, true, true, false]);
  assert.equal(records[0].result.upstream_error, true);
  assert.doesNotMatch(JSON.stringify(records), /partial text|normal text|synthetic rejection/);

  capture = false; payload = failed;
  const uncapturedResponse = await exchange(f.url);
  assert.equal(parse(uncapturedResponse).at(-1).response.output[0].content[0].text, "partial text");
  await until(() => f.relay.snapshot().passedWithoutRecording === 1);
  assert.equal(f.relay.snapshot().records.length, 4);
  assert.ok(upstreamRequests.every(row => row.body.equals(body)));
  assert.ok(upstreamRequests.every(row => row.acceptEncoding === "identity"));
});

test("Responses message metadata is bounded, skips other output and keeps distinct fragment positions", () => {
  const result = {}, reader = new CaptureResponseReader("text/event-stream", result, () => 0, "responses", true);
  const delta = "response.output_text.delta", added = "response.output_item.added";
  const fragment = index => ({ type: delta, output_index: index, item_id: "PRIVATE_ITEM", delta: "PRIVATE_TEXT" });
  reader.accept(fragment(0));
  reader.accept({ type: added, output_index: 1, item: { type: "function_call", arguments: "PRIVATE_TOOL" } });
  reader.accept(fragment(0)); reader.accept(fragment(1));
  const projected = projectResponseMetadata(result);
  assert.deepEqual(projected.response_message_events, [
    { event: delta, event_index: 1, output_index: 0 }, { event: delta, event_index: 3, output_index: 0 },
    { event: delta, event_index: 4, output_index: 1 },
  ]);
  for (let i = 0; i < 40; i++) reader.accept({ type: added, output_index: i, item: { type: "message", role: "assistant" } });
  reader.accept({ type: "response.completed", response: { status: "completed" } }); reader.end();
  assert.equal(result.response_message_events.length, 32); assert.equal(result.message_events_truncated, true);
  assert.equal(result.response_terminal_received, true);
  const stored = projectResponseMetadata({ response_message_events: [
    { event: delta, event_index: 2, output_index: "PRIVATE_INDEX", item_id: "PRIVATE_ITEM", delta: "PRIVATE_TEXT" },
    { event: "PRIVATE_TYPE", event_index: 3 }, null, { event: added, event_index: -1 },
  ] });
  assert.deepEqual(stored.response_message_events, [{ event: delta, event_index: 2 }]);
  assert.equal(projectResponseMetadata({ response_text_repaired: "PRIVATE_VALUE" }).response_text_repaired, undefined);
  for (const [protocol, mime, capture] of [["responses", "text/event-stream", false], ["responses", "application/json", true],
    ["messages", "text/event-stream", true], ["gemini", "text/event-stream", true], ["chat-completions", "text/event-stream", true]]) {
    const other = {}, observer = new CaptureResponseReader(mime, other, () => 0, protocol, capture);
    observer.accept(fragment(0)); assert.equal(projectResponseMetadata(other).response_message_events, undefined);
  }
});

test("gzip requests and responses forward exact bytes and authentication while persisting only projected metadata", async t => {
  const received = [], responseBody = Buffer.from(JSON.stringify({ model: "fixture-model", status: "completed", reasoning: { effort: "max" },
    output: "PRIVATE_ANSWER", usage: { input_tokens: 11, output_tokens: 7, output_tokens_details: { reasoning_tokens: 4 } },
    error: { message: "PRIVATE_ERROR" } }));
  const compressed = gzipSync(responseBody);
  const f = await fixture(t, (req, res) => {
    const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { received.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201, { "content-type": "application/json", "content-encoding": "gzip", "content-length": compressed.length,
        "x-request-id": "request-" + secret, "x-fixture-response": "kept", "set-cookie": "private-cookie" }); res.end(compressed); });
  });
  const request = gzipSync(body);
  const response = await exchange(f.url + "?fixture=1", { data: request, headers: { "content-encoding": "gzip", "content-length": request.length,
    "x-fixture": "kept", "x-local-capture-secret": "drop-me", cookie: "private-cookie", session_id: "11111111-1111-4111-8111-111111111111" } });
  assert.equal(response.status, 201); assert.deepEqual(response.body, compressed); assert.equal(response.headers["x-fixture-response"], "kept");
  assert.equal(response.headers["set-cookie"], undefined); assert.equal(received[0].url, "/upstream/v1/responses?fixture=1");
  assert.deepEqual(received[0].body, request); assert.equal(received[0].headers.authorization, "Bearer " + secret);
  assert.equal(received[0].headers["x-fixture"], "kept"); assert.equal(received[0].headers["x-local-capture-secret"], undefined); assert.equal(received[0].headers.cookie, undefined);
  const [record] = await f.records();
  assert.equal(record.request.reasoning.effort, "xhigh"); assert.equal(record.request.body_bytes, request.length);
  assert.equal(record.result.response_final_reasoning_effort, "max"); assert.equal(record.result.http_status, 201);
  assert.equal(record.result.usage.reasoning_tokens, 4); assert.equal(record.taskId, "fixture-task"); assert.equal(record.attempt, 2);
  const saved = await readFile(diagnosticLocation(f.root, f.identity), "utf8");
  assert.doesNotMatch(saved, /PRIVATE_|fixture-private-auth-key|private-cookie|drop-me/);
  const live = await readChannelDiagnostics(f.root, f.identity);
  assert.equal(live.port, new URL(f.url).port * 1); assert.equal(live.currentRun, true); assert.equal(live.state, "running");
  assert.doesNotMatch(JSON.stringify(live), /"token"|\/[a-f0-9]{64}\/v1/);
});

test("deflate and Brotli SSE observers preserve terminal metadata and byte-for-byte compressed transport", async t => {
  for (const [encoding, compress] of [["deflate", deflateSync], ["br", brotliCompressSync]]) {
    await t.test(encoding, async t => {
      const payload = compress(Buffer.from(event("response.created", { reasoning: { effort: "high" } }) + completed));
      const f = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": encoding });
        for (let i = 0; i < payload.length; i += 3) res.write(payload.subarray(i, i + 3)); res.end(); });
      const response = await exchange(f.url);
      assert.deepEqual(response.body, payload);
      const [record] = await f.records(); assert.equal(record.result.response_first_reasoning_effort, "high");
      assert.equal(record.result.response_final_reasoning_effort, "max"); assert.equal(record.result.response_terminal_received, true);
    });
  }
});

test("unknown and broken compression affects observation only", async t => {
  for (const encoding of ["fixture-unknown", "constructor", "__proto__", "gzip"]) await t.test(encoding, async t => {
    const payload = Buffer.from("not compressed, PRIVATE_RESPONSE");
    let received;
    const f = await fixture(t, (req, res) => {
      const chunks = []; req.on("data", chunk => chunks.push(chunk));
      req.on("end", () => { received = { body: Buffer.concat(chunks), encoding: req.headers["content-encoding"] };
        res.writeHead(200, { "content-type": "application/json", "content-encoding": encoding }); res.end(payload); });
    });
    const response = await exchange(f.url, { data: body, headers: { "content-encoding": encoding } });
    assert.equal(response.status, 200); assert.equal(response.headers["content-encoding"], encoding);
    assert.deepEqual(response.body, payload); assert.deepEqual(received.body, body); assert.equal(received.encoding, encoding);
    const [record] = await f.records(); assert.equal(record.request.metadata_unavailable, true); assert.equal(record.result.metadata_unavailable, true);
    assert.doesNotMatch(JSON.stringify(record), /PRIVATE_/);
  });
});

test("decoder setup failures preserve request and response transport without exposing the error", async t => {
  const factory = t.mock.method(zlib, "createGunzip", () => { throw new Error("PRIVATE_DECODER_SETUP_ERROR"); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const requestBody = gzipSync(body), responseBody = gzipSync(Buffer.from(completed));
  let received;
  const f = await fixture(t, (req, res) => {
    const chunks = []; req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { received = { body: Buffer.concat(chunks), encoding: req.headers["content-encoding"] };
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" }); res.end(responseBody); });
  });
  const response = await exchange(f.url, { data: requestBody, headers: { "content-encoding": "gzip" } });
  assert.equal(response.status, 200); assert.equal(response.headers["content-encoding"], "gzip");
  assert.deepEqual(response.body, responseBody); assert.deepEqual(received.body, requestBody); assert.equal(received.encoding, "gzip");
  assert.equal(factory.mock.callCount(), 2);
  const [record] = await f.records();
  assert.equal(record.request.metadata_unavailable, true); assert.equal(record.result.metadata_unavailable, true);
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE_|fixture-private-auth-key/);
});

test("observation limits never reject or truncate a large streaming request or response", async t => {
  const data = Buffer.alloc(MAX_CAPTURE_BODY + 1024, 120);
  const f = await fixture(t, (req, res) => { res.writeHead(200, { "content-type": "application/json" }); req.pipe(res); });
  const response = await exchange(f.url, { data });
  const digest = bytes => createHash("sha256").update(bytes).digest("hex");
  assert.equal(response.status, 200); assert.equal(response.body.length, data.length); assert.equal(digest(response.body), digest(data));
  const [record] = await f.records();
  assert.equal(record.request.metadata_truncated, true); assert.equal(record.result.metadata_truncated, true);
  assert.equal(record.request.body_bytes, data.length);
});

test("HTTP 200, a received terminal event, and a later client disconnect are all retained", async t => {
  const f = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" }); res.write(completed); });
  await new Promise((resolve, reject) => {
    const request = http.request(f.url, { method: "POST", agent: false }, response => {
      response.once("data", () => { response.destroy(); resolve(); }); response.on("error", () => {});
    });
    request.on("error", reject); request.end(body);
  });
  const [record] = await f.records();
  assert.equal(record.result.http_status, 200); assert.equal(record.result.response_state, "completed");
  assert.equal(record.result.response_terminal_received, true); assert.equal(record.result.transport_error, "client_disconnected");
});

test("upstream interruption and idle timeout are transport failures without invented completion", async t => {
  await t.test("interruption", async t => {
    const f = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event("response.created", { reasoning: { effort: "high" } })); setTimeout(() => res.destroy(), 20); });
    await assert.rejects(exchange(f.url));
    const [record] = await f.records(); assert.equal(record.result.http_status, 200);
    assert.equal(record.result.transport_error, "upstream_interrupted"); assert.equal(record.result.response_terminal_received, false);
    assert.equal(record.result.transport_reason, "reset"); assert.equal(record.result.transport_phase, "response");
    assert.equal(record.result.relay_status, undefined);
  });
  await t.test("a reset after response headers is an interruption, not a connection failure", async t => {
    // RST 会让请求对象也带 ECONNRESET 报错；正常关闭（上一个用例）只有响应对象报 aborted。
    const f = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event("response.created", { reasoning: { effort: "high" } })); setTimeout(() => res.socket.resetAndDestroy(), 20); });
    await assert.rejects(exchange(f.url));
    const [record] = await f.records(); assert.equal(record.result.http_status, 200);
    assert.equal(record.result.transport_error, "upstream_interrupted");
    assert.equal(record.result.transport_reason, "reset"); assert.equal(record.result.transport_phase, "response");
    assert.equal(record.result.transport_node_code, "ECONNRESET"); assert.equal(record.result.relay_status, undefined);
  });
  await t.test("a pending lookup gets a connection budget independent of the agent's idle timeout", async t => {
    const f = await fixture(t, undefined, { upstream: "http://localhost/v1", timeoutMs: 600000 });
    const original = http.request;
    const seen = [];
    t.mock.method(http, "request", function (url, options, callback) {
      if (url.hostname !== "localhost") return original.call(this, url, options, callback);
      const request = original.call(this, url, { ...options, lookup() {} }, callback);
      request.once("socket", socket => setImmediate(() => {
        seen.push([socket.connecting, socket.timeout]);
        socket.emit("timeout");
      }));
      return request;
    });
    const response = await exchange(f.url);
    assert.deepEqual(seen, [[true, 30000]]);
    assert.equal(response.status, 504);
    const { message, phase } = JSON.parse(response.body).error;
    assert.equal(phase, "connect");
    assert.match(message, /建立连接时，本次请求已用 \d+ 毫秒/);
    assert.doesNotMatch(message, /600 秒|30000 毫秒/);
    assert.equal(guardKind(504, message), "stream_disconnected");
  });
  await t.test("timeout before response headers is a readable 504", async t => {
    const f = await fixture(t, req => req.resume(), { timeoutMs: 40 });
    const response = await exchange(f.url);
    assert.equal(response.status, 504);
    const { message, ...error } = JSON.parse(response.body).error;
    assert.deepEqual(error, { type: "channel_diagnostics_transport_error", code: "upstream_timeout", reason: "timeout",
      phase: "awaiting_response", node_code: null, upstream: new URL(f.config.upstream).origin });
    assert.equal(message.endsWith("（channel_diagnostics_transport_error: upstream_timeout）"), true);
    // 以前超时直接断开，会话守护按断流自动继续；现在回 504，也只有这一种仍按断流。
    for (const text of [message, response.body.toString("utf8")]) assert.equal(guardKind(504, text), "stream_disconnected");
    const [record] = await f.records(); assert.equal(record.result.transport_error, "upstream_timeout");
    assert.equal(record.result.http_status, undefined); assert.equal(record.result.relay_status, 504);
    assert.equal(record.result.transport_reason, "timeout"); assert.equal(record.result.transport_phase, "awaiting_response");
    assert.equal(record.result.transport_node_code, undefined);
  });
  await t.test("timeout after response headers can only disconnect", async t => {
    const f = await fixture(t, (req, res) => { req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(event("response.created", { reasoning: { effort: "high" } })); }, { timeoutMs: 40 });
    await assert.rejects(exchange(f.url));
    const [record] = await f.records(); assert.equal(record.result.http_status, 200);
    assert.equal(record.result.transport_error, "upstream_timeout");
    assert.equal(record.result.transport_reason, "timeout"); assert.equal(record.result.transport_phase, "response");
    // 已经开始转发上游的响应，不能再回中转自己的状态码。
    assert.equal(record.result.relay_status, undefined);
  });
});

test("relay connection failures name the upstream and step without the relay token, upstream path or key", async t => {
  const failure = async (f, phase, reason, node) => {
    const response = await exchange(f.url), text = response.body.toString("utf8");
    assert.equal(response.status, 502); assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    const { message, ...error } = JSON.parse(text).error, upstream = new URL(f.config.upstream).origin;
    assert.deepEqual(error, { type: "channel_diagnostics_transport_error", code: "upstream_connection_failed", reason, phase, node_code: node, upstream });
    assert.equal(message.endsWith("（channel_diagnostics_transport_error: upstream_connection_failed）"), true); assert.equal(message.includes(upstream), true);
    // 连不上默认不自动继续；用户在可重试错误里加了类型字样才算可重试。
    for (const value of [message, text]) {
      assert.equal(guardKind(502, value), "other");
      assert.equal(guardKind(502, value, ["channel_diagnostics_transport_error"]), "custom_retry");
    }
    for (const hidden of [new URL(f.relay.baseUrl).pathname.split("/")[1], "/upstream", secret]) assert.equal(text.includes(hidden), false);
    const [record] = await f.records(); assert.equal(record.result.transport_error, "upstream_connection_failed");
    assert.equal(record.result.transport_reason, reason); assert.equal(record.result.transport_phase, phase);
    assert.equal(record.result.transport_node_code, node ?? undefined);
    // 中转自己回的状态只记在 relay_status；上游一个响应头都没回，http_status 必须没有。
    assert.equal(record.result.relay_status, 502); assert.equal(record.result.http_status, undefined);
    return text;
  };
  await t.test("refused before a connection exists", async t => {
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    await failure(await fixture(t, undefined, { upstream: `http://127.0.0.1:${port}/upstream/v1` }), "connect", "refused", "ECONNREFUSED");
  });
  await t.test("disconnected during the TLS handshake", async t => {
    const tcp = net.createServer(socket => socket.destroy());
    t.after(() => new Promise(resolve => tcp.close(resolve)));
    await new Promise(resolve => tcp.listen(0, "127.0.0.1", resolve));
    await failure(await fixture(t, undefined, { upstream: `https://127.0.0.1:${tcp.address().port}/upstream/v1` }), "tls", "reset", "ECONNRESET");
  });
  await t.test("disconnected after the request was sent", async t => {
    await failure(await fixture(t, req => req.socket.destroy()), "awaiting_response", "reset", "ECONNRESET");
  });
  await t.test("an unclassified error stays unknown and keeps none of its text", async t => {
    const sockets = new Set();
    const raw = net.createServer(socket => { sockets.add(socket); socket.once("data", () => socket.end("NOT-HTTP fixture-private-garbage\r\n\r\n")); });
    t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); raw.close(resolve); }));
    await new Promise(resolve => raw.listen(0, "127.0.0.1", resolve));
    const text = await failure(await fixture(t, undefined, { upstream: `http://127.0.0.1:${raw.address().port}/upstream/v1` }),
      "awaiting_response", "unknown", null);
    assert.doesNotMatch(text, /HPE_|Parse Error|fixture-private-garbage/);
  });
  await t.test("an unfinished upload is drained so the same connection keeps serving", async t => {
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    const f = await fixture(t, undefined, { upstream: `http://127.0.0.1:${port}/upstream/v1` });
    const relay = new URL(f.relay.baseUrl), rest = Buffer.alloc(256 * 1024, 0x20);
    const socket = net.connect(Number(relay.port), "127.0.0.1");
    t.after(() => socket.destroy());
    let received = "";
    socket.on("data", chunk => { received += chunk.toString("latin1"); });
    const seen = async (pattern, what) => {
      const deadline = Date.now() + 5000;
      while (!pattern.test(received)) {
        assert.ok(Date.now() < deadline && !socket.destroyed, what);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    socket.write(`POST ${relay.pathname}/responses HTTP/1.1\r\nHost: ${relay.host}\r\nContent-Type: application/json\r\n`
      + `Authorization: Bearer ${secret}\r\nContent-Length: ${2 + rest.length}\r\n\r\n{"`);
    await seen(/^HTTP\/1\.1 502 /, "the relay answers before the upload finishes");
    socket.write(rest);
    socket.write(`GET /${relay.pathname.split("/")[1]}/snapshot HTTP/1.1\r\nHost: ${relay.host}\r\n\r\n`);
    await seen(/\r\nHTTP\/1\.1 200 /, "the rest of the upload is read and the next request is served");
    const [record] = await f.records(); assert.equal(record.result.transport_reason, "refused");
  });
});

test("transport failure labels keep only the fixed reason, step, relay status and Node code values", () => {
  for (const reason of ["refused", "dns_failed", "unreachable", "timeout", "reset", "tls_failed", "unknown"])
    for (const phase of ["connect", "tls", "awaiting_response", "response"])
      assert.deepEqual(projectResponseMetadata({ transport_error: "upstream_connection_failed", transport_reason: reason, transport_phase: phase }),
        { transport_error: "upstream_connection_failed", transport_reason: reason, transport_phase: phase });
  assert.deepEqual(projectResponseMetadata({ relay_status: 502, transport_node_code: "ECONNRESET" }), { relay_status: 502, transport_node_code: "ECONNRESET" });
  assert.deepEqual(projectResponseMetadata({ relay_status: 504 }), { relay_status: 504 });
  // 早期草稿的 other、不是中转会回的状态码、白名单外的错误码和原始错误文字都不保留。
  assert.deepEqual(projectResponseMetadata({ transport_reason: "other", relay_status: 500, transport_node_code: "HPE_INVALID_CONSTANT" }), {});
  assert.deepEqual(projectResponseMetadata({ relay_status: "502", transport_node_code: "connect ECONNREFUSED 10.0.0.1:443" }), {});
  assert.deepEqual(projectResponseMetadata({ transport_reason: "connect ECONNREFUSED 10.0.0.1:443", transport_phase: "handshake" }), {});
});

test("host, origin, token and WebSocket boundaries never reach the upstream", async t => {
  let hits = 0;
  const f = await fixture(t, (req, res) => { hits++; req.resume(); res.end("{}"); });
  assert.equal((await exchange(f.url, { headers: { host: "evil.invalid" } })).status, 403);
  assert.equal((await exchange(f.url, { headers: { origin: new URL(f.url).origin } })).status, 403);
  assert.equal((await exchange(new URL(f.url).origin + "/bad/v1/responses")).status, 404);
  assert.equal((await exchange(f.url, { method: "PUT" })).status, 404);
  assert.equal((await exchange(f.url, { headers: { connection: "upgrade", upgrade: "websocket" } })).status, 426);
  assert.equal(hits, 0); assert.equal(f.relay.snapshot().records.length, 0);
});

test("stop refuses accepted requests while their window association is still being read", async t => {
  const entered = deferred(), ready = deferred();
  const f = await fixture(t, undefined, { context: async () => { entered.resolve(); await ready.promise; return {}; }, canStop: async () => true });
  const pending = exchange(f.url); pending.catch(() => {});
  await entered.promise;
  assert.equal((await readChannelDiagnostics(f.root, f.identity)).inflight, 1);
  await assert.rejects(stopChannelDiagnostics(f.root, f.identity), { code: "diagnostics_in_use" });
  ready.resolve(); assert.equal((await pending).status, 200); await f.records();
  await stopChannelDiagnostics(f.root, f.identity); await f.relay.closed;
  assert.equal((await readChannelDiagnostics(f.root, f.identity)).state, "stopped");
});

test("closing a runner cancels in-flight work and does not claim a model completion", async t => {
  const entered = deferred();
  const f = await fixture(t, req => { req.resume(); entered.resolve(); });
  const pending = assert.rejects(exchange(f.url));
  await entered.promise; await f.relay.close(); await pending;
  const [record] = f.relay.snapshot().records;
  assert.equal(record.result.transport_error, "window_closed"); assert.equal(record.result.response_terminal_received, undefined);
  assert.equal(f.relay.snapshot().inflight, 0);
});

test("a client disconnect while association lookup is pending neither crashes the relay nor blocks later requests", async t => {
  const entered = deferred(), ready = deferred(); let first = true, hits = 0;
  const f = await fixture(t, (req, res) => { hits++; req.resume(); res.end("{}"); },
    { context: async () => { if (first) { first = false; entered.resolve(); await ready.promise; } return {}; } });
  const request = http.request(f.url, { method: "POST", agent: false });
  request.on("error", () => {}); request.write(body.subarray(0, 10));
  await entered.promise; request.destroy();
  await until(() => f.relay.snapshot().inflight === 0);
  ready.resolve();
  assert.equal((await exchange(f.url)).status, 200); await f.records();
  assert.equal(hits, 1, "the abandoned request is not forwarded after its lookup completes");
});

test("record retention, failed writes and an older runner's late flush do not corrupt newer records", async t => {
  const f = await fixture(t, undefined, { limits: { records: 2, bytes: 2 * 1024 * 1024 } });
  for (let i = 0; i < 4; i++) {
    await exchange(f.url); await until(() => f.relay.snapshot().records.length + f.relay.snapshot().droppedRecords === i + 1); await f.relay.flush();
  }
  assert.equal(f.relay.snapshot().records.length, 2); assert.equal(f.relay.snapshot().droppedRecords, 2);
  const file = diagnosticLocation(f.root, f.identity), release = await acquireDirectoryLock(file + ".lock");
  try {
    await exchange(f.url); await until(() => f.relay.snapshot().droppedRecords === 3); await f.relay.flush();
    const live = await readChannelDiagnostics(f.root, f.identity);
    assert.equal(live.state, "running"); assert.equal(live.storageFailed, true); assert.equal(live.records.length, 2);
  } finally { await release(); }
  await exchange(f.url); await until(() => f.relay.snapshot().droppedRecords === 4); await f.relay.flush();
  assert.equal(f.relay.snapshot().storageFailed, false);
  const next = await startChannelDiagnostics({ ...f.config, runId: randomUUID() }); f.relays.push(next);
  const before = await readFile(file, "utf8");
  await exchange(f.url); await until(() => f.relay.snapshot().droppedRecords === 5); await f.relay.flush();
  assert.equal(f.relay.snapshot().storageFailed, true);
  assert.equal(await readFile(file, "utf8"), before, "the old run cannot replace a newer run's file");
  assert.equal((await readChannelDiagnostics(f.root, f.identity)).currentRun, false);
});

test("record retention preserves the latest record for a selected session", async t => {
  const selected = "22222222-2222-4222-8222-222222222222";
  let sessionId = selected;
  const f = await fixture(t, undefined, { limits: { records: 2, bytes: 2 * 1024 * 1024 },
    protectedSessionIds: [selected], context: async () => ({ sessionId, protectedSessionIds: [selected], taskAssociation: "none" }) });
  await exchange(f.url);
  sessionId = "33333333-3333-4333-8333-333333333333";
  await exchange(f.url);
  sessionId = "44444444-4444-4444-8444-444444444444";
  await exchange(f.url);
  await until(() => f.relay.snapshot().records.length + f.relay.snapshot().droppedRecords === 3);
  await f.relay.flush();
  const records = f.relay.snapshot().records;
  assert.equal(records.length, 2);
  assert.ok(records.some(row => row.sessionId === selected));
  assert.equal(f.relay.snapshot().droppedRecords, 1);
});

test("record retention releases sessions removed from the current Desktop selection", async t => {
  const selected = "22222222-2222-4222-8222-222222222222";
  let protectedSessionIds = [selected], protectedSessionRevision = 1, sessionId = selected;
  const f = await fixture(t, undefined, { limits: { records: 2, bytes: 2 * 1024 * 1024 },
    protectedSessionIds, protectedSessionRevision,
    context: async () => ({ sessionId, protectedSessionIds, protectedSessionRevision, taskAssociation: "none" }) });
  await exchange(f.url);
  protectedSessionIds = []; protectedSessionRevision = 2;
  sessionId = "33333333-3333-4333-8333-333333333333";
  await exchange(f.url);
  sessionId = "44444444-4444-4444-8444-444444444444";
  await exchange(f.url);
  await until(() => f.relay.snapshot().records.length + f.relay.snapshot().droppedRecords === 3);
  await f.relay.flush();
  assert.equal(f.relay.snapshot().records.length, 2);
  assert.ok(f.relay.snapshot().records.every(row => row.sessionId !== selected));
  assert.equal(f.relay.snapshot().droppedRecords, 1);
});

test("record retention keeps the byte limit when selected records cannot all fit", async t => {
  const selected = [
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333",
    "44444444-4444-4444-8444-444444444444",
  ];
  let sessionId = selected[0];
  const f = await fixture(t, undefined, { limits: { records: 10, bytes: 1024 }, protectedSessionIds: selected,
    context: async () => ({ sessionId, protectedSessionIds: selected, taskAssociation: "none" }) });
  for (const id of selected) { sessionId = id; await exchange(f.url); }
  await until(() => f.relay.snapshot().records.length + f.relay.snapshot().droppedRecords === selected.length);
  await f.relay.flush();
  assert.ok(Buffer.byteLength(JSON.stringify(f.relay.snapshot().records)) <= 1024);
  assert.ok(f.relay.snapshot().droppedRecords > 0);
});

test("unavailable association reads preserve forwarding but do not invent task or window records", async t => {
  const f = await fixture(t, undefined, { context: async () => { throw new Error("PRIVATE_CONTEXT_ERROR"); } });
  assert.equal((await exchange(f.url)).status, 200);
  await until(() => f.relay.snapshot().passedWithoutRecording === 1); await f.relay.flush();
  assert.equal(f.relay.snapshot().records.length, 0);
  assert.doesNotMatch(await readFile(diagnosticLocation(f.root, f.identity), "utf8"), /PRIVATE_CONTEXT/);
});

test("request session labels require consistent valid client-supplied UUIDs", () => {
  const first = randomUUID(), second = randomUUID();
  assert.equal(requestSession({ session_id: first.toUpperCase(), "x-codex-session-id": first, "x-codex-turn-metadata": JSON.stringify({ thread_id: first, other: "PRIVATE" }) }), first);
  assert.equal(requestSession({ "x-codex-turn-metadata": JSON.stringify({ thread_id: first }) }), first);
  assert.equal(requestSession({ "thread-id": first.toUpperCase() }, { desktop: true }), first);
  assert.equal(requestSession({ session_id: first, "thread-id": second }, { desktop: true }), null);
  assert.equal(requestSession({ session_id: first, "thread-id": second }), first, "the routing helper keeps its existing inputs");
  for (const headers of [{}, { session_id: "not-a-uuid" }, { session_id: first, "x-codex-session-id": second },
    { session_id: first, "x-codex-turn-metadata": "broken" }, { "x-codex-turn-metadata": "x".repeat(4097) }, { session_id: [first] }])
    assert.equal(requestSession(headers), null);
});
