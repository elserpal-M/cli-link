import "./support/test-temp.mjs";
// 需求 3 的合成证据（合同 §4）：用假上游数它实际收到、处理了几个请求，看哪些失败阶段重试一次不会重复提交。
// 只观察现有中转的行为，不启用任何重试。
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startChannelDiagnostics } from "../src/channel-diagnostics.mjs";

const secret = "fixture-private-auth-key";
const channel = { id: "fixture-any", name: "Fixture Any", host: "fixture.invalid", model: "fixture-model", protocol: "responses" };
const body = Buffer.from(JSON.stringify({ model: "fixture-model", stream: true, input: "PRIVATE_PROMPT_retry" }));
const completed = "data: " + JSON.stringify({ type: "response.completed", response: { model: "fixture-model", status: "completed" } }) + "\n\n";

function exchange(url) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: "POST", agent: false, signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json", authorization: "Bearer " + secret } }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks) }));
    });
    request.on("error", reject); request.end(body);
  });
}
async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) { assert.ok(Date.now() < deadline, "diagnostic result did not arrive"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

// 中转指向给定上游；收尾时先关中转，再关上游和它的连接。
async function relayTo(t, upstream, servers = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-retry-evidence-"));
  const relay = await startChannelDiagnostics({ root, project: "fixture", terminalId: randomUUID(), runId: randomUUID(), channel, upstream,
    context: async () => ({ sessionId: "11111111-1111-4111-8111-111111111111", taskId: "fixture-task", attempt: 1, taskAssociation: "claimed" }) });
  t.after(async () => {
    await relay.close();
    for (const server of servers) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  return { relay, url: relay.baseUrl + "/responses" };
}
// 一次失败请求留给重试判断的全部依据：客户端 502 里的阶段和原因，记录里必须一样。
async function failed(relay, response, total = 1) {
  assert.equal(response.status, 502);
  const { error } = JSON.parse(response.body.toString("utf8"));
  assert.equal(error.type, "channel_diagnostics_transport_error");
  await until(() => relay.snapshot().records.length >= total); await relay.flush();
  const failures = relay.snapshot().records.filter(record => record.result.transport_error);
  assert.equal(failures.length, 1, "exactly one failed exchange was recorded");
  const { result } = failures[0];
  assert.deepEqual([result.transport_phase, result.transport_reason, result.relay_status, result.http_status], [error.phase, error.reason, 502, undefined]);
  return { phase: error.phase, reason: error.reason };
}

test("only failures before any request byte is sent leave the upstream nothing to receive twice", async t => {
  let full, reused;
  await t.test("refused: nothing was listening, so nothing was received", async t => {
    const closed = http.createServer(), port = await listen(closed);
    await new Promise(resolve => closed.close(resolve));
    const f = await relayTo(t, `http://127.0.0.1:${port}/upstream/v1`);
    assert.deepEqual(await failed(f.relay, await exchange(f.url)), { phase: "connect", reason: "refused" });
  });
  await t.test("TLS: the upstream only ever saw a ClientHello", async t => {
    const sockets = new Set(), received = [];
    const tcp = net.createServer(socket => { sockets.add(socket); socket.once("data", chunk => { received.push(chunk); socket.destroy(); }); });
    const port = await listen(tcp);
    t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); tcp.close(resolve); }));
    const f = await relayTo(t, `https://127.0.0.1:${port}/upstream/v1`);
    const response = await exchange(f.url), bytes = Buffer.concat(received);
    // 先确认假上游收到的只是握手：一条连接，第一字节是 TLS 握手记录 0x16，没有明文请求行。
    assert.deepEqual([sockets.size, bytes[0]], [1, 0x16]);
    assert.equal(/POST |HTTP\/1\.1/.test(bytes.toString("latin1")), false);
    assert.deepEqual(await failed(f.relay, response), { phase: "tls", reason: "reset" });
  });
  await t.test("disconnected after the whole request: the upstream already processed it", async t => {
    let arrived = 0, processed = 0;
    const upstream = http.createServer(req => {
      arrived++;
      const chunks = [];
      req.on("data", chunk => chunks.push(chunk));
      // 整个请求读完就算上游已经处理，然后不回响应直接断开。
      req.on("end", () => { if (Buffer.concat(chunks).equals(body)) processed++; req.socket.destroy(); });
    });
    const f = await relayTo(t, `http://127.0.0.1:${await listen(upstream)}/upstream/v1`, [upstream]);
    const response = await exchange(f.url);
    assert.deepEqual([arrived, processed], [1, 1], "the upstream received and processed the whole request once");
    full = await failed(f.relay, response);
    assert.deepEqual(full, { phase: "awaiting_response", reason: "reset" });
  });
  await t.test("disconnected on a reused connection: the request arrived but was never processed", async t => {
    let connections = 0, arrived = 0, processed = 0;
    const turns = new WeakMap();
    const upstream = http.createServer((req, res) => {
      arrived++;
      const turn = (turns.get(req.socket) ?? 0) + 1;
      turns.set(req.socket, turn);
      // 同一条长连接上的第二个请求：请求已经到了，上游没处理就断开。
      if (turn > 1) { req.socket.destroy(); return; }
      processed++;
      req.resume(); res.writeHead(200, { "content-type": "text/event-stream" }); res.end(completed);
    });
    upstream.on("connection", () => { connections++; });
    const f = await relayTo(t, `http://127.0.0.1:${await listen(upstream)}/upstream/v1`, [upstream]);
    assert.equal((await exchange(f.url)).status, 200);
    // 等第一条连接回到中转的连接池。
    await until(() => f.relay.snapshot().records.length >= 1); await new Promise(resolve => setTimeout(resolve, 50));
    const response = await exchange(f.url);
    // 先确认第二个请求确实走了第一个请求留下的连接，而且上游只处理了第一个。
    assert.deepEqual([connections, arrived, processed], [1, 2, 1], "both requests used one kept-alive connection");
    reused = await failed(f.relay, response, 2);
    assert.deepEqual(reused, { phase: "awaiting_response", reason: "reset" });
  });
  // 上面两种情况上游处理数不同（1 和 0），中转能看到的阶段和原因却完全一样，所以 awaiting_response 不能自动重试。
  assert.ok(full && reused, "both disconnect cases produced evidence");
  assert.deepEqual(reused, full);
});
