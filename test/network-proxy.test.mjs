import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import test from "node:test";
import { proxyEnvironment, ccsProxyEnvironment, applyProxyEnvironment, relayProxyEnvironment, createProxyAgents, proxySecrets } from "../src/network-proxy.mjs";

test("CCS proxy precedence keeps card and window overrides while the global setting replaces inherited proxy endpoints", () => {
  const inherited = { HTTPS_PROXY: "http://old.invalid", all_proxy: "http://old-all.invalid", no_proxy: "internal.invalid", SECRET: "do-not-copy" };
  const network = { globalProxy: "https://global.invalid:8443" };
  const global = ccsProxyEnvironment("codex", network, inherited);
  assert.equal(global.HTTPS_PROXY, network.globalProxy);
  assert.equal(global.http_proxy, network.globalProxy);
  assert.equal(global.NO_PROXY, "internal.invalid");
  assert.equal(global.ALL_PROXY, undefined); assert.equal(global.SECRET, undefined);
  const card = ccsProxyEnvironment("claude", { ...network, cardEnv: { hTtPs_PrOxY: "http://card.invalid", no_proxy: "card.internal" } }, inherited);
  assert.equal(card.https_proxy, "http://card.invalid"); assert.equal(card.HTTP_PROXY, undefined);
  assert.equal(card.no_proxy, "card.internal");
  const own = ccsProxyEnvironment("claude", { ...network, cardEnv: { HTTP_PROXY: "http://card.invalid" } }, inherited, { ALL_PROXY: "http://window.invalid", NO_PROXY: "*" });
  assert.equal(own.ALL_PROXY, "http://window.invalid"); assert.equal(own.HTTP_PROXY, undefined); assert.equal(own.NO_PROXY, "*");
  assert.deepEqual(inherited, { HTTPS_PROXY: "http://old.invalid", all_proxy: "http://old-all.invalid", no_proxy: "internal.invalid", SECRET: "do-not-copy" });
});

test("proxy schemes and local bypass follow the client contract without forwarding unrelated settings", () => {
  assert.deepEqual(proxyEnvironment(null), {});
  assert.equal(proxyEnvironment({ HTTPS_PROXY: "upper", https_proxy: "lower" }).HTTPS_PROXY, "lower");
  const globalProxy = "socks5h://127.0.0.1:1080";
  assert.deepEqual(ccsProxyEnvironment("codex", { globalProxy }), {});
  assert.deepEqual(ccsProxyEnvironment("claude", { globalProxy }), {});
  const agy = ccsProxyEnvironment("antigravity", { globalProxy });
  assert.equal(agy.HTTPS_PROXY, "socks5://127.0.0.1:1080"); assert.equal(agy.NO_PROXY, undefined);
  assert.throws(() => relayProxyEnvironment(agy, "https://remote.invalid"), { code: "network_proxy_unsupported" });
  assert.deepEqual(relayProxyEnvironment(agy, "http://127.0.0.1:1234"), {});
  for (const url of ["broken", "file:///tmp/proxy", "http://localhost\nsecret"]) assert.deepEqual(ccsProxyEnvironment("codex", { globalProxy: url }), {});
  const env = { HtTp_PrOxY: "old", OTHER: "keep" };
  applyProxyEnvironment(env, { HTTPS_PROXY: "http://new.invalid", https_proxy: "http://new.invalid", NO_PROXY: "internal.invalid" }, true);
  assert.equal(env.OTHER, "keep"); assert.equal(env.HtTp_PrOxY, undefined);
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1,internal.invalid"); assert.equal(env.no_proxy, env.NO_PROXY);
  const local = ccsProxyEnvironment("codex", { globalProxy: "http://global.invalid", cardEnv: { NO_PROXY: "mine.invalid" } });
  assert.equal(local.NO_PROXY, "mine.invalid");
  const secrets = proxySecrets({ HTTPS_PROXY: "http://proxy-user:private%21pass@localhost:9999" });
  assert.ok(secrets.includes("private!pass")); assert.ok(secrets.includes(Buffer.from("proxy-user:private!pass").toString("base64")));
});

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const exchange = (target, agent) => new Promise((resolve, reject) => {
  const request = http.get(target, { agent, signal: AbortSignal.timeout(5000) }, response => {
    const chunks = [];
    response.on("data", value => chunks.push(value)); response.on("error", reject);
    response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
  });
  request.on("error", reject);
});

test("native Node proxy agents keep an in-flight route, switch later requests and bypass loopback without a second proxy hop", async t => {
  let accepted, finish;
  const received = new Promise(resolve => { accepted = resolve; });
  const pendingReply = new Promise(resolve => { finish = resolve; });
  const seen = [];
  const first = http.createServer(async (req, res) => { seen.push({ via: "first", url: req.url, auth: req.headers["proxy-authorization"] }); accepted(); await pendingReply; res.end("first"); });
  const second = http.createServer((req, res) => { seen.push({ via: "second", url: req.url }); res.end("second"); });
  const direct = http.createServer((_req, res) => res.end("local"));
  const agents = createProxyAgents();
  t.after(async () => { finish(); agents.close(); for (const server of [first, second, direct]) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
  const [firstUrl, secondUrl, localUrl] = await Promise.all([listen(first), listen(second), listen(direct)]);
  const upstream = "http://network-fixture.invalid/request";
  const firstProxy = firstUrl.replace("http://", "http://fixture-user:fixture-password@");
  const lease1 = agents.acquire({ HTTP_PROXY: firstProxy }, upstream);
  const pending = exchange(upstream, lease1.agent).finally(() => lease1.release());
  await received;
  const lease2 = agents.acquire({ HTTP_PROXY: secondUrl }, upstream);
  assert.equal((await exchange(upstream, lease2.agent)).body, "second"); lease2.release();
  finish(); assert.equal((await pending).body, "first");
  const localLease = agents.acquire({ HTTP_PROXY: secondUrl }, localUrl);
  assert.equal((await exchange(localUrl, localLease.agent)).body, "local"); localLease.release();
  assert.deepEqual(seen.map(row => row.via), ["first", "second"]);
  assert.equal(seen[0].url, upstream);
  assert.equal(seen[0].auth, "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64"));
});

test("HTTPS CONNECT sends proxy credentials to the selected proxy and cannot bypass its rejection", async t => {
  const seen = [], proxy = http.createServer(), agents = createProxyAgents();
  proxy.on("connect", (req, socket) => {
    seen.push({ target: req.url, auth: req.headers["proxy-authorization"] });
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  const endpoint = await listen(proxy), target = "https://network-fixture.invalid/request";
  t.after(async () => { agents.close(); await new Promise(resolve => proxy.close(resolve)); });
  const lease = agents.acquire({ HTTPS_PROXY: endpoint.replace("http://", "http://fixture-user:fixture-password@") }, target);
  const outcome = await new Promise(resolve => {
    const req = https.get(target, { agent: lease.agent, signal: AbortSignal.timeout(5000) }, res => { res.resume(); resolve({ status: res.statusCode }); });
    req.on("error", error => resolve({ code: error.code, message: error.message }));
  }).finally(() => lease.release());
  assert.equal(seen.length, 1);
  assert.equal(seen[0].target, "network-fixture.invalid:443");
  assert.equal(seen[0].auth, "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64"));
  assert.match(JSON.stringify(outcome), /407/);
});
