import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import os from "node:os";
import { createObservedCatalogReader } from "../src/codex-routes.mjs";
import { createRecoveryChannelReader, recoveryChannel } from "../src/recovery-channel.mjs";
import { effectiveRecoverySettings } from "../src/recovery-policy.mjs";
import { serviceIdFor, settingsPath } from "../src/desktop-diagnostics.mjs";

const config = (base, key = "synthetic-key") => `model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "${base}"\nwire_api = "responses"\nexperimental_bearer_token = "${key}"\n`;
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "recovery-channel-sharing-"));
  const databasePath = path.join(root, "cc-switch.db"), db = new DatabaseSync(databasePath);
  t.after(async () => { db.close(); await fs.rm(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, meta TEXT, category TEXT, is_current INTEGER, in_failover_queue INTEGER);
    CREATE TABLE proxy_config (app_type TEXT, listen_address TEXT, listen_port INTEGER, auto_failover_enabled INTEGER);
    INSERT INTO proxy_config VALUES ('claude', '127.0.0.1', 15721, 1), ('codex', '127.0.0.1', 15721, 1), ('agy', '127.0.0.1', 15721, 1);`);
  const insert = (id, { app = "codex", base = `https://${id}.invalid/v1`, key = "synthetic-key", meta = {}, settings } = {}) => {
    const saved = settings ?? (app === "codex" ? { config: config(base, key), auth: { OPENAI_API_KEY: key } }
      : { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: key } });
    db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, NULL, 0, 1)").run(id, id, app, JSON.stringify(saved), JSON.stringify(meta));
  };
  insert("first", { key: "synthetic-first" }); insert("second", { key: "synthetic-second" });
  insert("claude-first", { app: "claude" });
  insert("agy-first", { app: "agy", settings: { env: { GEMINI_API_KEY: "synthetic-key" }, gateway: { wireProtocol: "openai" } } });
  const state = () => fs.writeFile(path.join(root, "live-state.json"), JSON.stringify({ version: 1, apps: {
    codex: { mode: "proxy", proxy_route: "first" }, claude: { mode: "proxy", proxy_route: "claude-first" }, agy: { mode: "proxy", proxy_route: "agy-first" },
  } }));
  await state();
  const home = async id => {
    const directory = path.join(root, id); await fs.mkdir(directory);
    await fs.writeFile(path.join(directory, "config.toml"), config(`https://${id}.invalid/v1`, `synthetic-${id}`));
    return directory;
  };
  return { root, databasePath, db, insert, state, home, reader: () => createRecoveryChannelReader(root, { databasePath }) };
}
function observe(t, root) {
  const counts = { providers: 0, files: new Map() }, prepare = DatabaseSync.prototype.prepare, readFile = fs.readFile;
  DatabaseSync.prototype.prepare = function(sql, ...args) {
    if (/FROM providers WHERE/u.test(sql)) counts.providers++;
    return prepare.call(this, sql, ...args);
  };
  fs.readFile = async function(file, ...args) {
    const name = String(file);
    if (name.startsWith(root + path.sep)) counts.files.set(name, (counts.files.get(name) ?? 0) + 1);
    return readFile.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  t.after(() => { DatabaseSync.prototype.prepare = prepare; fs.readFile = readFile; syncBuiltinESMExports(); });
  return counts;
}
const terminal = (app, channel, extra = {}) => ({ agentType: app, runId: "current", selectedChannelId: channel.id,
  recordedChannel: channel, ...extra });

test("a listing shares its CCS catalog without merging Desktop homes; a new listing and controls read fresh", async t => {
  const f = await fixture(t), first = await f.home("first"), second = await f.home("second");
  const counts = observe(t, f.root), read = f.reader();
  const rows = await Promise.all([read({ desktopHome: first }), read({ desktopHome: second }), read({ desktopHome: first })]);
  assert.deepEqual(rows.map(row => row.id), ["first", "second", "first"]);
  assert.equal(counts.providers, 1);
  assert.equal(counts.files.get(path.join(first, "config.toml")), 1);
  assert.equal(counts.files.get(path.join(second, "config.toml")), 1);
  assert.equal(counts.files.get(path.join(f.root, "settings.json")), 1);
  assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 1);
  assert.doesNotMatch(JSON.stringify(rows), /synthetic-(?:key|first|second)|invalid\/v1/);
  f.db.prepare("UPDATE providers SET name = 'edited' WHERE id = 'first'").run();
  assert.equal((await f.reader()({ desktopHome: first })).name, "edited");
  assert.equal(counts.providers, 2, "later listings must not reuse the earlier catalog");
  f.db.prepare("UPDATE providers SET name = 'control-fresh' WHERE id = 'first'").run();
  assert.equal((await recoveryChannel(f.root, { desktopHome: first }, { databasePath: f.databasePath })).name, "control-fresh");
  assert.equal(counts.providers, 3, "standalone control reads do not share listing state");
  await fs.writeFile(path.join(first, "config.toml"), config("https://second.invalid/v1", "synthetic-second"));
  assert.equal((await f.reader()({ desktopHome: first })).id, "second");
});

test("reading without a window uses the configured default Desktop home", async t => {
  const f = await fixture(t), desktopHome = await f.home("first");
  const read = createRecoveryChannelReader(f.root, { databasePath: f.databasePath, desktopHome });
  assert.equal((await read()).id, "first");
  assert.equal(await read({ desktopHome: null }), null);
});

test("observed catalogs reuse decoding for equal rows but see WAL commits and routing file changes", async t => {
  const f = await fixture(t);
  assert.equal(f.db.prepare("PRAGMA journal_mode = WAL").get().journal_mode, "wal");
  f.db.exec(`UPDATE proxy_config SET auto_failover_enabled = 0 WHERE app_type = 'codex';
    CREATE TABLE provider_endpoints (id INTEGER, provider_id TEXT, app_type TEXT, url TEXT);
    INSERT INTO provider_endpoints VALUES (1, 'first', 'codex', 'https://first.invalid/v1');`);
  const raw = f.db.prepare("SELECT settings_config FROM providers WHERE id = 'first'").get().settings_config;
  const parse = JSON.parse;
  let decodes = 0;
  t.mock.method(JSON, "parse", (text, ...args) => {
    if (text === raw) decodes++;
    return parse(text, ...args);
  });
  const observed = createObservedCatalogReader();
  const read = () => observed({ databasePath: f.databasePath, includeRecoveryRouting: true });
  const firstRow = catalog => catalog.rows.find(row => row.id === "first");
  const original = await read();
  assert.equal(original.routing.selectedId, "first");
  firstRow(original).websockets.value = true;
  firstRow(original).endpoints[0].url = "mutated";
  const unchanged = await read();
  assert.equal(decodes, 1);
  assert.deepEqual(firstRow(unchanged).websockets, { present: false, value: null });
  assert.equal(firstRow(unchanged).endpoints[0].url, "https://first.invalid/v1");

  await fs.writeFile(path.join(f.root, "settings.json"), JSON.stringify({ proxyClientHost: "localhost" }));
  await fs.writeFile(path.join(f.root, "live-state.json"), JSON.stringify({ version: 1, apps: { codex: { mode: "proxy", proxy_route: "second" } } }));
  const rerouted = await read();
  assert.equal(rerouted.routing.endpoint, "http://localhost:15721");
  assert.equal(rerouted.routing.selectedId, "second");
  assert.equal(decodes, 1);

  f.db.exec("BEGIN IMMEDIATE");
  try {
    f.db.prepare("UPDATE providers SET settings_config = ? WHERE id = 'first'")
      .run(JSON.stringify({ config: config("https://edited.invalid/v1"), auth: { OPENAI_API_KEY: "synthetic-key" } }));
    assert.equal(firstRow(await read()).base, "https://first.invalid/v1");
  } finally { f.db.exec("COMMIT"); }
  assert.equal(firstRow(await read()).base, "https://edited.invalid/v1");
  f.db.prepare("UPDATE provider_endpoints SET url = 'https://endpoint.invalid/v1' WHERE id = 1").run();
  assert.equal(firstRow(await read()).endpoints[0].url, "https://endpoint.invalid/v1");
});

test("observed CLI routes share reads while client, endpoint and protocol keep their own evidence", async t => {
  const f = await fixture(t);
  f.insert("local-router", { base: "http://127.0.0.1:15721/v1" });
  const counts = observe(t, f.root), read = f.reader();
  const codex = terminal("codex", { id: "ccs-routing:codex", name: "CCS", host: "127.0.0.1:15721" });
  const repeated = await Promise.all(Array.from({ length: 12 }, (_, index) => read({ terminal: { ...codex, runId: `run-${index}` } })));
  assert.ok(repeated.every(row => row.source === "ccs" && row.candidates.some(value => value.id === "first")));
  assert.equal(counts.providers, 1); assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 1);
  const claude = await read({ terminal: terminal("claude", { id: "ccs-routing:claude", host: "127.0.0.1:15721" }) });
  assert.deepEqual(claude.candidates.map(row => row.id), ["claude-first"]);
  const local = { id: "local-router", name: "Local", host: "127.0.0.1:15721" };
  assert.equal((await read({ terminal: terminal("codex", local) })).source, "ccs");
  assert.equal(await read({ terminal: terminal("codex", { ...local, host: "127.0.0.1:9999" }) }), null);
  const agy = { id: "ccs-routing:antigravity", host: "127.0.0.1:15721", protocol: "chat-completions" };
  assert.deepEqual((await read({ terminal: terminal("antigravity", agy) })).candidates.map(row => row.id), ["agy-first"]);
  assert.equal((await read({ terminal: terminal("antigravity", { ...agy, protocol: "gemini" }) })).candidates, null);
  assert.equal(counts.providers, 6);
  assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 5);
  assert.equal(await read({ terminal: { ...codex, selectedChannelId: "other" } }), null);
  assert.equal(counts.providers, 6, "selection mismatch is checked before sharing any route");
});

test("an unknown shared route retains limits for each row and is read again in the next listing", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, "live-state.json"), "{invalid");
  const counts = observe(t, f.root), read = f.reader();
  const input = { terminal: terminal("codex", { id: "ccs-routing:codex", host: "127.0.0.1:15721" }) };
  const rows = await Promise.all([read(input), read(input)]);
  assert.ok(rows.every(row => row.source === "ccs" && row.candidates === null));
  assert.equal(counts.providers, 1); assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 1);
  const policy = { revision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true },
    rules: [{ id: "limit", enabled: true, channelKeys: ["codex:first"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] };
  const saved = { settingsSource: "default" };
  for (const row of rows) assert.deepEqual(effectiveRecoverySettings(saved, policy, row).effective,
    { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
  await f.state();
  assert.ok(Array.isArray((await f.reader()(input)).candidates));
  assert.equal(counts.providers, 2); assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 2);
});

test("diagnostic copies share one service read across Desktop profiles and CLI rows", async t => {
  const f = await fixture(t), serviceId = serviceIdFor(f.root, "router");
  const file = settingsPath(f.root, serviceId), id = "cli-link-diagnostics-" + serviceId;
  const endpoint = `http://127.0.0.1:32123/${"a".repeat(64)}/v1`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ schemaVersion: 1, serviceId, project: "test", revision: 1, enabledThreads: [],
    token: "a".repeat(64), upstream: "http://127.0.0.1:15721/v1", channel: { id: "router", name: "Router" } }));
  f.insert(id, { base: endpoint, meta: { cli_link_diagnostics: { tool: "cli-link", sourceId: "router" } } });
  f.db.prepare("UPDATE providers SET in_failover_queue = 0 WHERE id = ?").run(id);
  const desktopHome = await f.home("relay"); await fs.writeFile(path.join(desktopHome, "config.toml"), config(endpoint));
  const counts = observe(t, f.root), read = f.reader();
  const input = { terminal: terminal("codex", { id, host: "127.0.0.1:32123" }) };
  const rows = await Promise.all([read({ desktopHome }), read(input), read(input)]);
  assert.ok(rows.every(row => row.source === "ccs" && row.candidates.some(candidate => candidate.id === "first")));
  assert.equal(counts.providers, 1); assert.equal(counts.files.get(file), 1);
});

test("direct HTTPS diagnostic recovery skips CCS but freshly detects a later HTTP routing change", async t => {
  const f = await fixture(t), serviceId = serviceIdFor(f.root, "first");
  const file = settingsPath(f.root, serviceId), id = "cli-link-diagnostics-" + serviceId;
  const settings = { schemaVersion: 1, serviceId, project: "test", revision: 1, enabledThreads: [],
    token: "a".repeat(64), upstream: "https://first.invalid/v1", channel: { id: "first", name: "First direct" } };
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(settings));
  const counts = observe(t, f.root), input = { terminal: terminal("codex", { id, host: "127.0.0.1:32123" }) };
  const read = () => recoveryChannel(f.root, input, { databasePath: f.databasePath });
  for (let i = 0; i < 3; i++) assert.deepEqual(await read(), { id: "first", name: "First direct", agentType: "codex" });
  assert.equal(counts.providers, 0); assert.equal(counts.files.get(file), 3, "relay settings are still fresh for each control");
  assert.equal(counts.files.get(path.join(f.root, "settings.json")), undefined);
  assert.equal(counts.files.get(path.join(f.root, "live-state.json")), undefined);
  const policy = { revision: 1, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true },
    rules: [{ id: "first-rule", enabled: true, channelKeys: ["codex:first"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] };
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, await read()).effective,
    { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
  settings.upstream = "http://127.0.0.1:15721/v1"; settings.revision++;
  await fs.writeFile(file, JSON.stringify(settings));
  const route = await read();
  assert.equal(route.source, "ccs"); assert.ok(route.candidates.some(row => row.id === "second"));
  assert.equal(counts.providers, 1); assert.equal(counts.files.get(path.join(f.root, "live-state.json")), 1);
  await fs.writeFile(path.join(f.root, "live-state.json"), "{invalid");
  const unknown = await read(); assert.equal(unknown.candidates, null);
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, unknown).effective.intervalSeconds, 180);
  assert.equal(counts.providers, 2, "unknown routing must be re-read, not remembered as direct");
});
