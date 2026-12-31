import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { diagnosticChannel, diagnosticTokenReferencedInCcs, prepareCliChannel, prepareDesktopDiagnosticChannel } from "../src/cli-channels.mjs";
import { channelOutboundRedaction, configureDesktopDiagnostics, desktopDiagnosticAction, desktopIdentity,
  listDesktopDiagnostics, readSettings, runDesktopDiagnostics, serviceIdFor } from "../src/desktop-diagnostics.mjs";
import { readChannelDiagnostics, startChannelDiagnostics } from "../src/channel-diagnostics.mjs";

const clients = [
  { id: "claude-demo", appType: "claude", agentType: "claude", protocol: "messages", variable: "ANTHROPIC_BASE_URL",
    endpoint: "/v1/messages", body: { model: "demo", messages: [{ role: "user", content: "hello" }] } },
  { id: "gemini-demo", appType: "agy", agentType: "antigravity", protocol: "gemini", variable: "GOOGLE_GEMINI_BASE_URL",
    endpoint: "/v1beta/models/demo:generateContent", body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] } },
  { id: "chat-demo", appType: "agy", agentType: "antigravity", protocol: "chat-completions", variable: "GOOGLE_GEMINI_BASE_URL",
    endpoint: "/v1/chat/completions", body: { model: "demo", messages: [{ role: "user", content: "hello" }] } },
];

async function fixture(t, upstream = "https://example.invalid/demo") {
  const root = await mkdtemp(path.join(tmpdir(), "cli-link-redaction-"));
  const databasePath = path.join(root, "catalog.db"), db = new DatabaseSync(databasePath);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true, maxRetries: 3 }); });
  db.exec(`CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, category TEXT,
    meta TEXT, created_at INTEGER, sort_index INTEGER, is_current INTEGER, in_failover_queue INTEGER, notes TEXT,
    PRIMARY KEY (id, app_type));
    CREATE TABLE provider_endpoints (id INTEGER PRIMARY KEY, provider_id TEXT, app_type TEXT, url TEXT, added_at INTEGER);`);
  const add = (id, app, settings, category = "third-party") => db.prepare(`INSERT INTO providers
    (id,app_type,name,settings_config,category,meta,is_current,in_failover_queue) VALUES (?,?,?,?,?,?,1,1)`)
    .run(id, app, id, JSON.stringify(settings), category, JSON.stringify({ demo: true }));
  const codex = { auth: { OPENAI_API_KEY: "demo-token-value" },
    config: `model_provider = "demo"\n[model_providers.demo]\nbase_url = "${upstream}/v1"` };
  const claude = { env: { ANTHROPIC_BASE_URL: upstream, ANTHROPIC_API_KEY: "demo-token-value", ANTHROPIC_MODEL: "demo" } };
  const gateway = { env: { GOOGLE_GEMINI_BASE_URL: upstream, GEMINI_API_KEY: "demo-token-value" },
    gateway: { url: upstream, wireProtocol: "genai", customHeaders: { "X-Demo": "sample-header-value" } } };
  add("codex-demo", "codex", codex);
  add("claude-demo", "claude", claude);
  add("gemini-demo", "agy", gateway);
  add("chat-demo", "agy", { ...gateway, gateway: { ...gateway.gateway, wireProtocol: "openai" } });
  add("official-codex", "codex", codex, "official");
  add("official-claude", "claude", claude, "official");
  add("official-agy", "agy", gateway, "official");
  add("agy:google-account", "agy", gateway);
  add("with-ca", "agy", { ...gateway, gateway: { ...gateway.gateway, caCertPath: "demo.crt" } });
  add("cli-link-diagnostics-previous", "claude", claude);
  add("cli-link-diagnostics-gateway", "agy", gateway);
  const deps = { databasePath, codexRows: () => [{ client: "codex-desktop", sessionId: randomUUID() }, { client: "claude" }],
    startService: () => { throw new Error("No background service in catalog tests"); } };
  const configure = (channelId, expectedRevision, changes, overrides = {}) => configureDesktopDiagnostics(root,
    { project: "demo", channelId, expectedRevision, requestId: randomUUID(), enabled: false, ...changes }, { ...deps, ...overrides });
  return { root, db, deps, configure, databasePath, upstream };
}

test("catalog exposes eligible third-party HTTP cards and only Desktop conversations", async t => {
  const { root, deps, databasePath, upstream } = await fixture(t);
  const catalog = await listDesktopDiagnostics(root, {}, deps);
  assert.equal(catalog.channelsAvailable, true);
  assert.deepEqual(catalog.windows.map(row => row.client), ["codex-desktop"]);
  assert.deepEqual(catalog.channels.map(row => row.id).sort(), ["chat-demo", "claude-demo", "codex-demo", "gemini-demo"]);
  for (const { id, agentType, protocol } of [...clients, { id: "codex-demo", agentType: "codex", protocol: "responses" }]) {
    const row = catalog.channels.find(row => row.id === id);
    assert.equal(row.agentType, agentType);
    assert.equal(row.protocol, protocol);
    assert.equal(row.serviceId, serviceIdFor(root, id));
    const selected = diagnosticChannel({ channelId: id, databasePath });
    assert.equal(selected.baseUrl, upstream + (agentType === "codex" ? "/v1" : ""));
    assert.equal(JSON.stringify(selected).includes("demo-token-value"), false);
    assert.equal(JSON.stringify(selected).includes("sample-header-value"), false);
  }
  assert.equal(JSON.stringify(catalog).includes("X-Demo"), false);
  const virtual = ["google-account", "ccs-routing", "magpie"].map(source => ({ id: source, agentType: "claude", source }));
  const filtered = await listDesktopDiagnostics(root, {}, { ...deps, listChannels: () => [...virtual, ...catalog.channels] });
  assert.deepEqual(filtered.channels, catalog.channels);
  for (const channelId of ["official-codex", "official-claude", "official-agy", "agy:google-account", "with-ca", "cli-link-diagnostics-previous"]) {
    assert.throws(() => diagnosticChannel({ channelId, databasePath }), { code: "channel_unavailable" });
    const baseUrl = `http://127.0.0.1:12345/${"a".repeat(64)}`;
    assert.throws(() => prepareDesktopDiagnosticChannel({ channelId, databasePath, serviceId: randomUUID(), baseUrl, upstream }),
      error => ["channel_unavailable", "diagnostics_channel_changed"].includes(error.code));
  }
});

for (const { id, appType, agentType, protocol, variable, endpoint, body } of clients) {
  test(`${protocol}: opt-in is independent of recording; saved copies and unreadable catalogs prevent opt-out`, async t => {
    const { root, db, configure, databasePath, upstream, deps } = await fixture(t);
    const invalid = { code: "invalid_diagnostics_request" };
    await assert.rejects(configure(id, 0, { replayCompatibility: true }), invalid);
    await assert.rejects(configure(id, 0, { threadIds: [randomUUID()], enabled: true }), invalid);
    const enabled = await configure(id, 0, { outboundRedaction: true });
    const { serviceId } = enabled;
    assert.equal(enabled.outboundRedaction, true);
    assert.deepEqual(enabled.enabledThreads, []);
    assert.equal(enabled.replayCompatibility, false);
    assert.equal(enabled.channel.agentType, agentType);
    assert.equal(enabled.channel.protocol, protocol);
    assert.equal(Object.hasOwn(enabled, "privateHeaderNames"), false);
    const settings = await readSettings(root, serviceId);
    assert.equal(JSON.stringify(settings).includes("sample-header-value"), false);
    assert.equal(JSON.stringify(settings).includes("demo-token-value"), false);
    if (appType === "agy") assert.ok(settings.privateHeaderNames.includes("X-Demo"));
    assert.deepEqual((await listDesktopDiagnostics(root, { servicesOnly: true }, deps)).services, []);
    await assert.rejects(configure(id, 1, { threadIds: [randomUUID()] }), invalid);
    await assert.rejects(configure(id, 1, { replayCompatibility: true }), invalid);
    const missing = path.join(root, "missing.db"), query = { appType, databasePath, token: settings.token };
    assert.equal(diagnosticTokenReferencedInCcs({ ...query, databasePath: missing }).verified, false);
    await assert.rejects(configure(id, 1, { outboundRedaction: false }, { databasePath: missing }), { code: "diagnostics_route_unverified" });
    assert.deepEqual(diagnosticTokenReferencedInCcs(query), { verified: true, referenced: false });

    const read = rowId => db.prepare("SELECT * FROM providers WHERE id = ? AND app_type = ?").get(rowId, appType);
    const original = read(id), baseUrl = `http://127.0.0.1:12345/${settings.token}`;
    const copy = address => prepareDesktopDiagnosticChannel({ channelId: id, databasePath, serviceId, baseUrl: address, upstream });
    assert.throws(() => copy(baseUrl + "/v1"), { code: "invalid_cli_configuration" });
    const created = copy(baseUrl);
    assert.equal(created.action, "created");
    assert.equal(created.activeChannelChanged, false);
    assert.equal(copy(baseUrl).action, "existing");
    if (protocol === "chat-completions") db.prepare("DELETE FROM provider_endpoints WHERE provider_id = ?").run(created.id);
    const changed = baseUrl.replace(":12345/", ":12346/");
    assert.equal(copy(changed).action, "updated");
    const row = read(created.id), expected = JSON.parse(original.settings_config);
    expected.env[variable] = changed;
    if (appType === "agy") expected.gateway.url = changed;
    assert.deepEqual(JSON.parse(row.settings_config), expected);
    assert.deepEqual(JSON.parse(row.meta), { demo: true, cli_link_diagnostics: { tool: "cli-link", serviceId, sourceId: id } });
    assert.equal(row.is_current, 0);
    assert.equal(row.in_failover_queue, 0);
    assert.equal(db.prepare("SELECT url FROM provider_endpoints WHERE provider_id = ? AND app_type = ?").get(created.id, appType).url, changed);
    assert.deepEqual(read(id), original);
    assert.deepEqual(diagnosticTokenReferencedInCcs(query), { verified: true, referenced: true });
    assert.equal(diagnosticTokenReferencedInCcs({ ...query, appType: appType === "agy" ? "claude" : "agy" }).referenced, false);
    await assert.rejects(configure(id, 1, { outboundRedaction: false }), { code: "diagnostics_route_in_use" });
    assert.equal(await channelOutboundRedaction(root, { channelId: id }), true);
    assert.equal(await channelOutboundRedaction(root, { channelId: id, agentType: "codex" }), false);
    db.prepare("UPDATE providers SET is_current = 1 WHERE id = ?").run(created.id);
    assert.throws(() => copy(baseUrl), { code: "diagnostics_copy_active" });
    assert.deepEqual(read(id), original);
    db.prepare("DELETE FROM providers WHERE id = ?").run(created.id);
    const disabled = await configure(id, 1, { outboundRedaction: false });
    assert.equal(disabled.outboundRedaction, false);
    assert.equal(disabled.revision, 2);
  });

  test(`${protocol}: local relay forwards ordinary requests, blocks malformed input only when enabled and never captures`, async t => {
    const received = [];
    const server = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      received.push({ url: req.url, text, header: req.headers["x-demo"] });
      res.writeHead(200, { "content-type": "application/json" }); res.end("{}");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const { root, configure, deps } = await fixture(t, `http://127.0.0.1:${server.address().port}/demo`);
    let running;
    const enabled = await configure(id, 0, { outboundRedaction: true }, { startService: (root, serviceId) => {
      running = runDesktopDiagnostics(root, serviceId);
    } });
    const { serviceId } = enabled;
    const action = action => desktopDiagnosticAction(root, { serviceId, action, disconnected: true }, deps);
    const snapshot = () => readChannelDiagnostics(root, desktopIdentity(serviceId));
    try {
      assert.equal(enabled.serviceError, null);
      const { baseUrl, config } = await action("connection");
      assert.match(new URL(baseUrl).pathname, /^\/[a-f0-9]{64}$/);
      assert.equal(config, `${variable} = ${JSON.stringify(baseUrl)}`);
      const post = async text => {
        const response = await fetch(baseUrl + endpoint, { method: "POST", body: text,
          headers: { "Content-Type": "application/json", "X-Demo": "sample-header-value" } });
        await response.text(); return response.status;
      };
      assert.equal(await post(JSON.stringify(body)), 200);
      assert.equal(await post("not-json"), 400);
      assert.deepEqual(received, [{ url: "/demo" + endpoint, text: JSON.stringify(body), header: "sample-header-value" }]);
      assert.equal((await snapshot()).outboundRedaction, true);
      await configure(id, 1, { outboundRedaction: false });
      assert.equal(await post("not-json"), 200);
      assert.equal(received.length, 2);
      assert.equal((await snapshot()).outboundRedaction, false);
      await configure(id, 2, { outboundRedaction: true });
      assert.equal(await post("not-json"), 400);
      assert.equal((await snapshot()).outboundRedaction, true);
      assert.deepEqual((await snapshot()).records, []);
    } finally {
      const current = await readSettings(root, serviceId);
      if (current.outboundRedaction) await configure(id, current.revision, { outboundRedaction: false });
      await action("stop"); await running;
    }
  });
}

test("managed Antigravity prepares a fixed relay even when initially off, without intercepting Google or custom CA gateways", async t => {
  let requests = 0, connections = 0, relay;
  const server = createServer((req, res) => { requests++; req.resume(); res.end("{}"); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { root, configure, databasePath } = await fixture(t, `http://127.0.0.1:${server.address().port}`);
  const prepare = channelId => prepareCliChannel({ agentType: "antigravity", channelId, databasePath,
    installationRoot: root, baseEnv: { USERPROFILE: root, CLI_LINK_AGY_BIN: process.execPath },
    redactionConnection: async ({ channel, privateHeaderNames, baseUrl }) => {
      connections++;
      assert.ok(privateHeaderNames.includes("X-Demo"));
      const selected = { channelId: channel.id, agentType: channel.agentType };
      relay = await startChannelDiagnostics({ root, project: "demo", terminalId: randomUUID(), runId: randomUUID(),
        client: "antigravity-cli", channel, protocol: channel.protocol, privateHeaderNames, upstream: baseUrl, dynamicRoute: false,
        outboundRedaction: await channelOutboundRedaction(root, selected),
        context: async () => ({ capture: false, outboundRedaction: await channelOutboundRedaction(root, selected) }) });
      return relay.baseUrl;
    } });
  await prepare("agy:google-account");
  await prepare("with-ca");
  await prepare("cli-link-diagnostics-gateway");
  assert.equal(connections, 0);
  try {
    const { settings } = await prepare("gemini-demo");
    const address = settings.nativeGateway.gateway.url;
    assert.equal(address, relay.baseUrl);
    const probe = async (enabled, count) => {
      const response = await fetch(address + "/v1beta/models/demo:generateContent", { method: "POST", body: "not-json" });
      await response.text();
      assert.equal(response.status, enabled ? 400 : 200);
      assert.equal(requests, count);
      assert.equal(relay.snapshot().outboundRedaction, enabled);
    };
    await probe(false, 1);
    await configure("gemini-demo", 0, { outboundRedaction: true });
    await probe(true, 1);
    await configure("gemini-demo", 1, { outboundRedaction: false });
    await probe(false, 2);
    assert.equal(connections, 1);
    assert.deepEqual(relay.snapshot().records, []);
  } finally { await relay?.close(); }
});
