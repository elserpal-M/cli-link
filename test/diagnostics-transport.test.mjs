import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { X509Certificate, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { createProxyAgents } from "../src/network-proxy.mjs";
import * as fixture from "./support/network-proxy-tls.mjs";

async function setup(t, { drops = 0, trusted = true, afterHeaders = false, buffered = true, timeoutMs = 5000 } = {}) {
  const parent = path.resolve(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "bridge-handshake-"));
  const sockets = new Set(), received = [];
  let attempts = 0, relay;
  const upstream = https.createServer(fixture, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ method: req.method, body: Buffer.concat(chunks).toString() });
    if (afterHeaders) return req.socket.destroy();
    res.end("ok");
  });
  const listener = net.createServer(socket => {
    attempts++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    // Waiting for the ClientHello makes this a TLS failure, not a TCP race.
    if (attempts <= drops) socket.once("data", () => socket.destroy());
    else upstream.emit("connection", socket);
  });
  // Confine trust to the test's ephemeral port. Verify the fixture's identity
  // and chain normally; the client still connects only to the loopback IP.
  const connect = https.Agent.prototype.createConnection;
  t.mock.method(https.Agent.prototype, "createConnection", function(options, ...args) {
    if (trusted && Number(options.port) === listener.address()?.port) {
      options = { ...options, ca: fixture.cert, servername: new X509Certificate(fixture.cert).toLegacyObject().subject.CN };
    }
    return connect.call(this, options, ...args);
  });
  t.after(async () => {
    await relay?.close();
    for (const socket of sockets) socket.destroy();
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
    assert.equal(path.dirname(path.resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  relay = await startChannelDiagnostics({ root, project: "handshakes", terminalId: randomUUID(), runId: randomUUID(),
    upstream: `https://127.0.0.1:${listener.address().port}`, replayCompatibility: buffered, proxyEnv: {}, timeoutMs });
  const send = (options = {}) => fetch(relay.baseUrl + "/responses", { signal: AbortSignal.timeout(8000), ...options });
  return { send, listener, received, attempts: () => attempts, relay };
}

for (const drops of [1, 2]) test(`TLS reconnects after ${drops} dropped handshake(s) and sends HTTP exactly once`, async t => {
  const f = await setup(t, { drops });
  const payload = drops === 2 ? JSON.stringify({ input: "hello" }) : "";
  const response = await f.send(payload ? { method: "POST", body: payload } : {});
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.equal(f.attempts(), drops + 1);
  assert.deepEqual(f.received, [{ method: payload ? "POST" : "GET", body: payload }]);
  await f.relay.close();
  assert.equal(f.relay.snapshot().records.length, 1);
});

test("three dropped TLS handshakes retain the final diagnostic and 502", async t => {
  const f = await setup(t, { drops: Infinity });
  const response = await f.send();
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.equal(error.type, "channel_diagnostics_transport_error");
  assert.equal(error.code, "upstream_connection_failed");
  assert.equal(error.phase, "tls");
  assert.equal(error.node_code, "ECONNRESET");
  assert.equal(f.attempts(), 3);
  assert.equal(f.received.length, 0);
});

test("permanent certificate failure is never retried", async t => {
  const f = await setup(t, { trusted: false });
  const response = await f.send();
  assert.equal(response.status, 502);
  const { error } = await response.json();
  assert.equal(error.phase, "tls");
  assert.match(error.node_code, /CERT|SELF_SIGNED|UNABLE_TO/);
  assert.equal(f.attempts(), 1);
});

test("client cancellation during handshake backoff cancels the scheduled retry", async t => {
  const f = await setup(t, { drops: Infinity });
  const controller = new AbortController();
  const accepted = once(f.listener, "connection");
  const result = assert.rejects(f.send({ signal: controller.signal }), { name: "AbortError" });
  const [socket] = await accepted;
  await once(socket, "close");
  await delay(30);
  controller.abort();
  await result;
  await delay(400);
  assert.equal(f.attempts(), 1);
});

test("no retry after secure connect or for an unbuffered stream", async t => {
  for (const afterHeaders of [true, false]) await t.test(afterHeaders ? "HTTP sent" : "streamed upload", async t => {
    const f = await setup(t, { afterHeaders, drops: afterHeaders ? 0 : Infinity, buffered: afterHeaders });
    const response = await f.send({ method: "POST", body: "{}" });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.phase, afterHeaders ? "awaiting_response" : "tls");
    assert.equal(f.attempts(), 1);
    assert.equal(f.received.length, afterHeaders ? 1 : 0);
  });
});

test("the connection deadline does not restart with a handshake retry", async t => {
  const f = await setup(t, { drops: Infinity, timeoutMs: 100 });
  const response = await f.send();
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error.code, "upstream_timeout");
  assert.equal(f.attempts(), 1);
});

test("HTTP and HTTPS pools keep idle capacity; closing disposes pooled and fresh sockets", async t => {
  const agents = createProxyAgents();
  const server = http.createServer((_req, res) => res.end("ok"));
  t.after(() => { agents.close(); server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const lease = agents.acquire({}, url), secure = agents.acquire({}, url.replace("http:", "https:"));
  for (const { agent } of [lease, secure]) {
    assert.equal(agent.keepAlive, true);
    assert.equal(agent.keepAliveMsecs, 10000);
    assert.equal(agent.maxFreeSockets, 16);
    assert.equal(agent.options.timeout, 60000);
  }
  const sockets = await Promise.all(Array.from({ length: 4 }, async () => {
    const req = http.get(url, { agent: lease.agent });
    const [res] = await once(req, "response");
    res.resume();
    await once(res, "end");
    return req.socket;
  }));
  assert.equal(new Set(sockets).size, 4);
  assert.ok(sockets.every(socket => !socket.destroyed));
  const fresh = http.request(url, { agent: lease.freshAgent() });
  fresh.on("error", () => {});
  const [socket] = await once(fresh, "socket");
  await once(socket, "connect");
  agents.close();
  assert.ok(sockets.every(socket => socket.destroyed));
  assert.ok(socket.destroyed);
  lease.release(); secure.release();
});
