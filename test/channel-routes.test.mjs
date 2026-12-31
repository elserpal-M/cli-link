import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { parse } from "smol-toml";
import { stopChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { configureDesktopDiagnostics, desktopDiagnosticAction, readSettings, runDesktopDiagnostics } from "../src/desktop-diagnostics.mjs";
import { applyChannelRoute, listChannelRoutes } from "../src/channel-routes.mjs";
import { editProvider, readCatalog } from "../src/codex-routes.mjs";
import { backupRoute, tokenHashOf, writeRouteState } from "../src/channel-route-writes.mjs";
import { openRouteStorageFile, routeStorageDirectory, routeStoragePath, writeRouteStorageFile } from "../src/channel-route-storage.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { createDashboard } from "../src/dashboard.mjs";

// 只在临时目录里的夹具数据库和 config.toml 上跑，不碰真实 CC Switch、用户配置或 release。
const secret = "fixture-route-private-key";
const upstream = "https://api.fixture.invalid/v1";
const sourceConfig = 'model = "fixture-model"\nmodel_provider = "custom"\n\n[model_providers.custom]\nname = "custom"\n# CC Switch 写的注释\nbase_url = "https://api.fixture.invalid/v1"\nwire_api = "responses"\nsupports_websockets = true\n\n[mcp_servers.fixture]\ncommand = "never-execute"\n';
const desktopConfig = '# 用户自己的注释\r\nmodel = "fixture-model"\r\nmodel_provider = "custom"\r\n\r\n[model_providers.custom]\r\nname = "custom"\r\nbase_url = "https://api.fixture.invalid/v1" # 原地址\r\nwire_api = "responses"\r\n\r\n[model_providers.other]\r\nbase_url = "https://other.fixture.invalid/v1"\r\n';
const schema = "CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT, icon_color TEXT, meta TEXT NOT NULL DEFAULT '{}', is_current INTEGER NOT NULL DEFAULT 0, in_failover_queue INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(id, app_type)); CREATE TABLE provider_endpoints (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL, app_type TEXT NOT NULL, url TEXT NOT NULL, added_at INTEGER, UNIQUE(provider_id, app_type, url))";

async function fixture(t, { base = upstream } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-channel-routes-"));
  const root = path.join(directory, "store"), desktopHome = path.join(directory, "desktop"), databasePath = path.join(directory, "channels.db");
  await mkdir(root); await mkdir(desktopHome);
  const config = sourceConfig.replace(upstream, base);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(schema);
    const insert = db.prepare("INSERT INTO providers (id, app_type, name, settings_config, meta, is_current) VALUES (?, 'codex', ?, ?, '{}', ?)");
    insert.run("fixture-any", "Fixture Any", JSON.stringify({ auth: { OPENAI_API_KEY: secret }, config, fixtureSetting: "preserve" }), 1);
    insert.run("fixture-other", "Fixture Other", JSON.stringify({ auth: { OPENAI_API_KEY: secret }, config: config.replace("api.fixture", "other.fixture") }), 0);
    db.prepare("INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES ('fixture-any', 'codex', ?, 1)").run(base);
  } finally { db.close(); }
  const configFile = path.join(desktopHome, "config.toml");
  await writeFile(configFile, desktopConfig.replace(upstream, base));
  const runs = [];
  const deps = { databasePath, desktopHome, baseEnv: { USERPROFILE: directory },
    startService: async (serviceRoot, serviceId) => { runs.push(runDesktopDiagnostics(serviceRoot, serviceId).catch(() => {})); } };
  t.after(async () => {
    const folder = path.join(root, ".runtime", "channel-diagnostics", "desktop");
    for (const file of await readdir(folder).catch(() => [])) if (file.endsWith(".settings.json")) {
      const target = path.join(folder, file), settings = JSON.parse(await readFile(target, "utf8"));
      settings.enabledThreads = []; settings.replayCompatibility = false; await writeFile(target, JSON.stringify(settings));
      try { await stopChannelDiagnostics(root, { client: "codex-desktop", project: "desktop", serviceId: settings.serviceId }); } catch {}
    }
    await Promise.all(runs);
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const list = (options = {}, extra = {}) => listChannelRoutes(root, options, { ...deps, ...extra });
  const item = async (id = "fixture-any", options) => (await list(options)).channels.find(row => row.id === id);
  const apply = async (intent, { id = "fixture-any", requestId = randomUUID(), revision, extra = {} } = {}) =>
    applyChannelRoute(root, { channelId: id, intent, expectedRouteRevision: revision ?? (await item(id)).routeRevision, requestId }, { ...deps, ...extra });
  const enable = (channelId = "fixture-any", replayCompatibility = true, expectedRevision = 0) => configureDesktopDiagnostics(root,
    { project: "fixture", channelId, threadIds: [], enabled: replayCompatibility, replayCompatibility, expectedRevision, requestId: randomUUID() }, deps);
  const relayFor = async serviceId => (await desktopDiagnosticAction(root, { serviceId, action: "connection" }, deps)).baseUrl;
  // 夹具数据库里这个渠道的现状；raw 含夹具 key，只做相等比较，不打印。
  const read = (id = "fixture-any") => {
    const handle = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const raw = handle.prepare("SELECT settings_config FROM providers WHERE id = ? AND app_type = 'codex'").get(id).settings_config;
      const toml = parse(JSON.parse(raw).config);
      return { raw, settings: JSON.parse(raw), provider: toml.model_providers[toml.model_provider],
        endpoints: handle.prepare("SELECT url FROM provider_endpoints WHERE provider_id = ? ORDER BY id").all(id).map(row => row.url) };
    } finally { handle.close(); }
  };
  const update = (sql, ...values) => { const handle = new DatabaseSync(databasePath); try { handle.prepare(sql).run(...values); } finally { handle.close(); } };
  // 列表里不能出现 key、64 位令牌、本地路径和完整上游地址。
  const leakFree = value => {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(secret) && !/[a-f0-9]{64}/.test(text) && !/storagePath|\.runtime|cc-switch\.db/.test(text), "route output contains a private value");
    assert.ok(!text.includes(directory) && !text.includes(JSON.stringify(directory).slice(1, -1)) && !text.includes(upstream), "route output contains a local path or full address");
  };
  return { directory, root, desktopHome, databasePath, configFile, deps, list, item, apply, enable, relayFor, read, update, leakFree };
}

async function withMissingRouteChecker(file, phase, operation) {
  const systemRoot = process.env.SystemRoot, originalOpen = fs.open, originalRename = fs.rename;
  const counts = { faults: 0, commits: 0 };
  const failChecks = () => {
    counts.faults++;
    process.env.SystemRoot = path.join(path.dirname(file), "missing-checker-" + randomUUID());
  };
  fs.open = async (target, ...options) => {
    const handle = await originalOpen(target, ...options);
    if (phase === "before_commit" && typeof target === "string" && path.dirname(target) === path.dirname(file)
      && path.basename(target).startsWith(path.basename(file) + ".") && target.endsWith(".tmp")) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { await sync(); failChecks(); };
    }
    return handle;
  };
  fs.rename = async (source, destination) => {
    const result = await originalRename(source, destination);
    if (destination === file) { counts.commits++; if (phase === "after_commit") failChecks(); }
    return result;
  };
  syncBuiltinESMExports();
  try { return await operation(counts); }
  finally {
    fs.open = originalOpen; fs.rename = originalRename;
    if (systemRoot === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = systemRoot;
    syncBuiltinESMExports();
  }
}

test("catalog usability preserves credential, URL and model checks with a decoded configuration", async t => {
  const f = await fixture(t);
  const settings = { auth: { OPENAI_API_KEY: secret }, config: sourceConfig };
  const cases = [
    { id: "valid", settings, usable: true, config: "recognized" },
    { id: "missing-key", settings: { ...settings, auth: {} }, usable: false, config: "recognized" },
    { id: "blank-key", settings: { ...settings, auth: { OPENAI_API_KEY: " " } }, usable: false, config: "recognized" },
    { id: "nontext-key", settings: { ...settings, auth: { OPENAI_API_KEY: 7 } }, usable: false, config: "recognized" },
    { id: "wrong-wire", settings: { ...settings, config: sourceConfig.replace('wire_api = "responses"', 'wire_api = "chat"') }, usable: false, config: "recognized" },
    { id: "invalid-model", settings: { ...settings, config: sourceConfig.replace('model = "fixture-model"', 'model = ""') }, usable: false, config: "recognized" },
    { id: "url-query", settings: { ...settings, config: sourceConfig.replace(upstream, upstream + "?key=fixture") }, usable: false, config: "recognized" },
    { id: "url-user", settings: { ...settings, config: sourceConfig.replace(upstream, "https://user:fixture@api.fixture.invalid/v1") }, usable: false, config: "recognized" },
    { id: "remote-http", settings: { ...settings, config: sourceConfig.replace(upstream, "http://api.fixture.invalid/v1") }, usable: false, config: "recognized" },
    { id: "invalid-url", settings: { ...settings, config: sourceConfig.replace(upstream, "ftp://api.fixture.invalid/v1") }, usable: false, config: "unrecognized" },
    { id: "missing-provider", settings: { ...settings, config: 'model_provider = "missing"' }, usable: false, config: "recognized" },
    { id: "bad-toml", settings: { ...settings, config: "[broken" }, usable: false, config: "unrecognized" },
    { id: "missing-config", settings: { auth: settings.auth }, usable: false, config: "recognized" },
    { id: "empty-config", settings: { ...settings, config: "" }, usable: false, config: "recognized" },
    { id: "object-config", settings: { ...settings, config: {} }, usable: false, config: "unrecognized" },
    { id: "array-settings", settings: [], usable: false, config: "unrecognized" },
    { id: "bad-json", raw: "{broken", usable: false, config: "unrecognized" },
    { id: "invalid-name", name: "invalid\nname", settings, usable: false, config: "recognized" },
    { id: "agy:google-account", settings, usable: false, config: "recognized" },
  ];
  for (const row of cases) {
    f.update("INSERT INTO providers (id, app_type, name, settings_config) VALUES (?, 'codex', ?, ?)",
      row.id, row.name ?? row.id, row.raw ?? JSON.stringify(row.settings));
  }
  const catalog = await readCatalog(f.deps);
  assert.equal(catalog.status, "available");
  for (const expected of cases) {
    const actual = catalog.rows.find(row => row.id === expected.id);
    assert.deepEqual({ usable: actual.usable, config: actual.config },
      { usable: expected.usable, config: expected.config }, expected.id);
  }
});

test("reconnect then restore round-trips the channel row, endpoint and the selected config.toml provider exactly", async t => {
  const f = await fixture(t);
  let row = await f.item();
  assert.deepEqual([row.kind, row.route, row.routeDetail, row.upstream, row.relay], ["source", "none", null, null, null]);
  assert.deepEqual(row.clients, { desktop: "direct", manualCli: "direct", bridgeCli: "direct" });
  assert.deepEqual([row.restore.reason, row.reconnect.reason], ["relay_not_configured", "relay_not_configured"]);
  assert.equal((await f.item("fixture-other")).clients.desktop, "not_selected");
  const state = await f.enable();
  const before = f.read(), beforeConfig = await readFile(f.configFile);
  const listed = await f.list();
  f.leakFree(listed);
  row = listed.channels.find(entry => entry.id === "fixture-any");
  assert.deepEqual([row.route, row.routeDetail, row.upstream, row.endpoints], ["direct", null, "https://api.fixture.invalid", { total: 1, relay: 0 }]);
  assert.deepEqual(row.clients, { desktop: "direct", manualCli: "direct", bridgeCli: "relay" });
  assert.deepEqual({ ...row.relay, revision: undefined }, { serviceId: state.serviceId, revision: undefined, state: "running", replayCompatibility: true,
    replayCompatibilityVersion: 1, compatibilityClose: { allowed: true, reason: null, references: { catalog: 0, activeConfig: false } } });
  assert.deepEqual(row.restore, { allowed: false, reason: "not_routed", writes: [], kept: [] });
  assert.deepEqual(row.reconnect, { allowed: true, reason: null, writes: ["catalog", "activeConfig"], kept: [] });
  const readOnly = await f.item("fixture-any", { readOnly: true });
  assert.deepEqual([readOnly.reconnect.reason, readOnly.restore.reason, readOnly.relay.compatibilityClose.reason], ["read_only", "not_routed", "read_only"]);
  assert.equal(readOnly.routeRevision, row.routeRevision, "read-only view does not change the route revision");

  const reconnected = await f.apply("reconnect");
  assert.deepEqual([reconnected.outcome, reconnected.reason, reconnected.duplicate, reconnected.written], ["completed", null, false, { catalog: "written", activeConfig: "written" }]);
  assert.match(reconnected.backupId, /^\d{8}T\d{6}Z-[a-f0-9]{6}$/);
  f.leakFree(reconnected);
  const relay = await f.relayFor(state.serviceId), routed = f.read();
  assert.deepEqual([routed.provider.base_url, routed.provider.supports_websockets, routed.endpoints], [relay, false, [relay]]);
  assert.equal(routed.settings.fixtureSetting, "preserve");
  assert.ok(JSON.parse(routed.raw).config.includes("# CC Switch 写的注释"));
  const text = await readFile(f.configFile, "utf8");
  assert.equal(text, desktopConfig.replace(`"${upstream}" # 原地址\r\n`, `"${relay}" # 原地址\r\nsupports_websockets = false\r\n`), "only the selected provider lines change");
  const backups = path.join(f.root, ".runtime", "channel-routes", "backups", reconnected.backupId);
  assert.deepEqual((await readdir(backups)).sort(), ["cc-switch.db", "complete.json", "config.toml"]);
  assert.deepEqual(await readFile(path.join(backups, "config.toml")), beforeConfig);
  row = reconnected.channel;
  assert.deepEqual([row.route, row.routeDetail, row.endpoints.relay, row.clients.desktop, row.clients.bridgeCli], ["relay", null, 1, "relay", "relay"]);
  assert.deepEqual([row.reconnect.reason, row.restore.allowed, row.restore.writes], ["already_routed", true, ["catalog", "activeConfig"]]);
  assert.deepEqual(row.relay.compatibilityClose, { allowed: false, reason: "route_in_use", references: { catalog: 1, activeConfig: true } });
  await assert.rejects(f.enable("fixture-any", false, row.relay.revision), { code: "diagnostics_route_in_use" });

  const requestId = randomUUID(), revision = row.routeRevision;
  const restored = await f.apply("restore", { requestId, revision });
  assert.deepEqual([restored.outcome, restored.written, restored.kept], ["completed", { catalog: "written", activeConfig: "written" }, []]);
  assert.equal(f.read().raw, before.raw, "the channel row returns byte-for-byte, including supports_websockets = true");
  assert.deepEqual(f.read().endpoints, before.endpoints);
  assert.deepEqual(await readFile(f.configFile), beforeConfig, "the inserted supports_websockets line is removed again");
  assert.deepEqual([restored.channel.route, restored.channel.relay.compatibilityClose.allowed], ["direct", true]);
  const again = await f.apply("restore", { requestId, revision });
  assert.deepEqual([again.outcome, again.duplicate, again.backupId], ["completed", true, restored.backupId]);
  assert.deepEqual([(await f.apply("restore", { requestId, revision: "0".repeat(32) })).reason], ["request_conflict"]);
  const stale = await f.apply("restore", { revision });
  assert.deepEqual([stale.outcome, stale.reason, stale.written.catalog], ["conflict", "revision_conflict", "not_attempted"]);
  await f.enable("fixture-any", false, restored.channel.relay.revision);
});

test("restoring a hand-made route without recorded originals keeps supports_websockets = false", async t => {
  const f = await fixture(t);
  const state = await f.enable(), relay = await f.relayFor(state.serviceId);
  const settings = f.read().settings;
  settings.config = settings.config.replace(upstream, relay).replace("supports_websockets = true", "supports_websockets = false");
  f.update("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'", JSON.stringify(settings));
  f.update("UPDATE provider_endpoints SET url = ? WHERE provider_id = 'fixture-any'", relay);
  await writeFile(f.configFile, desktopConfig.replace(`"${upstream}" # 原地址\r\n`, `"${relay}" # 原地址\r\nsupports_websockets = false\r\n`));
  const row = await f.item();
  assert.deepEqual([row.route, row.restore.allowed, row.restore.kept], ["relay", true, ["supports_websockets"]]);
  const restored = await f.apply("restore");
  assert.deepEqual([restored.outcome, restored.kept, restored.written], ["completed", ["supports_websockets"], { catalog: "written", activeConfig: "written" }]);
  assert.deepEqual([f.read().provider.base_url, f.read().provider.supports_websockets, f.read().endpoints], [upstream, false, [upstream]]);
  assert.equal(await readFile(f.configFile, "utf8"), desktopConfig.replace(`# 原地址\r\n`, `# 原地址\r\nsupports_websockets = false\r\n`));
});

test("a config.toml edit during the write leaves it untouched and reports partial, never completed", async t => {
  const f = await fixture(t);
  await f.enable();
  const before = f.read().raw;
  const edited = desktopConfig + "# 期间用户改的\r\n";
  const result = await f.apply("reconnect", { extra: { backup: async (...args) => { await writeFile(f.configFile, edited); return backupRoute(...args); } } });
  assert.deepEqual([result.outcome, result.reason, result.written], ["partial", "active_config_changed", { catalog: "written", activeConfig: "not_attempted" }]);
  assert.equal(await readFile(f.configFile, "utf8"), edited);
  assert.deepEqual([result.channel.route, result.channel.clients.desktop], ["relay", "direct"]);
  const restored = await f.apply("restore");
  assert.deepEqual([restored.outcome, restored.written], ["completed", { catalog: "written", activeConfig: "unchanged" }]);
  assert.equal(f.read().raw, before);
});

test("a failed config.toml replacement after the database write is partial and the file keeps its bytes", async t => {
  const f = await fixture(t);
  await f.enable();
  const before = await readFile(f.configFile);
  const result = await f.apply("reconnect", { extra: { writeConfig: async () => { throw Object.assign(new Error("PRIVATE_DISK_FAILURE"), { code: "EPERM" }); } } });
  assert.deepEqual([result.outcome, result.reason, result.written], ["partial", "active_config_write_failed", { catalog: "written", activeConfig: "failed" }]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  assert.deepEqual(await readFile(f.configFile), before);
  const retried = await f.apply("reconnect");
  assert.deepEqual([retried.outcome, retried.written], ["completed", { catalog: "unchanged", activeConfig: "written" }]);
});

test("layouts that cannot be edited line-by-line and moved upstreams are refused before anything is written", async t => {
  const f = await fixture(t);
  await f.enable();
  const before = f.read().raw;
  await writeFile(f.configFile, `model_provider = "custom"\r\n[model_providers]\r\ncustom = { name = "custom", base_url = "${upstream}", wire_api = "responses" }\r\n`);
  let row = await f.item();
  assert.deepEqual([row.reconnect.reason, row.clients.desktop], ["config_unsupported", "direct"]);
  assert.deepEqual([(await f.apply("reconnect")).outcome, f.read().raw], ["rejected", before]);
  await writeFile(f.configFile, desktopConfig);
  f.update("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'", before.replace(upstream, "https://moved.fixture.invalid/v1"));
  row = await f.item();
  assert.deepEqual([row.route, row.routeDetail, row.reconnect.reason, row.restore.reason], ["unknown", "upstream_changed", "upstream_changed", "not_routed"]);
  const rejected = await f.apply("reconnect");
  assert.deepEqual([rejected.outcome, rejected.reason, rejected.written], ["rejected", "upstream_changed", { catalog: "not_attempted", activeConfig: "not_attempted" }]);
});

test("diagnostics refuse a relay as the original address and refuse closing compatibility they cannot verify", async t => {
  const relayLike = "http://127.0.0.1:9/" + "a".repeat(64) + "/v1";
  const g = await fixture(t, { base: relayLike });
  await assert.rejects(g.enable(), { code: "diagnostics_upstream_is_relay" });
  const orphan = await g.item();
  assert.deepEqual([orphan.route, orphan.routeDetail, orphan.restore.reason, orphan.relay], ["unknown", "orphan_relay", "original_unknown", null]);
  const f = await fixture(t);
  const state = await f.enable();
  await rm(f.configFile); await mkdir(f.configFile);
  const row = await f.item();
  assert.deepEqual([row.clients.desktop, row.relay.compatibilityClose.reason, row.restore.reason, row.reconnect.reason],
    ["unknown", "route_unverified", "config_unsupported", "config_unsupported"]);
  assert.equal((await f.list()).activeConfig, "unavailable");
  await assert.rejects(f.enable("fixture-any", false, row.relay.revision), { code: "diagnostics_route_unverified" });
  await rm(f.configFile, { recursive: true }); await writeFile(f.configFile, desktopConfig);
  const closed = await f.enable("fixture-any", false, row.relay.revision);
  assert.equal(closed.serviceId, state.serviceId);
});

test("a diagnostic copy is listed against its source and cannot be restored or reconnected on its own", async t => {
  const f = await fixture(t);
  const state = await f.enable();
  const copy = await desktopDiagnosticAction(f.root, { serviceId: state.serviceId, action: "copy" }, f.deps);
  const row = await f.item(copy.id);
  assert.deepEqual([row.kind, row.sourceId, row.route, row.routeDetail, row.upstream, row.relay, row.clients.desktop],
    ["diagnostic_copy", "fixture-any", "relay", "copy_relay", "https://api.fixture.invalid", null, "not_selected"]);
  assert.deepEqual([row.restore.reason, row.reconnect.reason], ["diagnostic_copy", "diagnostic_copy"]);
  assert.equal((await f.item()).relay.compatibilityClose.allowed, true, "an unselected copy is not a reference");
  const rejected = await f.apply("restore", { id: copy.id, revision: "0".repeat(32) });
  assert.deepEqual([rejected.outcome, rejected.reason], ["rejected", "diagnostic_copy"]);
  f.update("UPDATE providers SET is_current = CASE id WHEN ? THEN 1 ELSE 0 END", copy.id);
  assert.deepEqual((await f.item()).relay.compatibilityClose, { allowed: false, reason: "route_in_use", references: { catalog: 1, activeConfig: false } });
  f.leakFree(await f.list());
});

test("a relay owned by another channel is named as such and blocks closing that channel's compatibility", async t => {
  const f = await fixture(t);
  await f.enable();
  const other = await f.enable("fixture-other");
  // 这个令牌属于 fixture-other；只有扫过全部中转设置才认得出来，否则会被当成孤立中转。
  const pointed = f.read().raw.replace(upstream, await f.relayFor(other.serviceId));
  f.update("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'", pointed);
  const listed = await f.list();
  f.leakFree(listed);
  const row = listed.channels.find(entry => entry.id === "fixture-any"), owner = listed.channels.find(entry => entry.id === "fixture-other");
  assert.deepEqual([row.route, row.routeDetail, row.restore.reason, row.reconnect.reason, row.clients.bridgeCli],
    ["unknown", "foreign_relay", "original_unknown", "route_unknown", "unavailable"]);
  assert.deepEqual([owner.route, owner.relay.compatibilityClose], ["direct", { allowed: false, reason: "route_in_use", references: { catalog: 1, activeConfig: false } }]);
  const refused = await f.apply("restore");
  assert.deepEqual([refused.outcome, refused.reason, f.read().raw], ["rejected", "original_unknown", pointed]);
  await assert.rejects(f.enable("fixture-other", false, owner.relay.revision), { code: "diagnostics_route_in_use" });
});

test("a row changed inside the write window, a failed backup and a busy lock write nothing", async t => {
  const f = await fixture(t);
  const state = await f.enable();
  const config = await readFile(f.configFile), before = f.read().raw;
  // 只有事务里的整行核对看得到 is_current 变了；带条件的 UPDATE 本身照样会成功。
  const raced = await f.apply("reconnect", { extra: { backup: async (...args) => {
    f.update("UPDATE providers SET is_current = 0 WHERE id = 'fixture-any'"); return backupRoute(...args); } } });
  assert.deepEqual([raced.outcome, raced.reason, raced.written], ["conflict", "revision_conflict", { catalog: "not_attempted", activeConfig: "not_attempted" }]);
  assert.deepEqual([f.read().raw, f.read().endpoints], [before, [upstream]], "the transaction rolled back as a whole");
  assert.deepEqual(await readFile(f.configFile), config);
  f.update("UPDATE providers SET is_current = 1 WHERE id = 'fixture-any'");
  const unbacked = await f.apply("reconnect", { extra: { backup: async () => { throw new Error("PRIVATE_BACKUP_FAILURE"); } } });
  assert.deepEqual([unbacked.outcome, unbacked.reason, unbacked.backupId, f.read().raw], ["failed", "backup_failed", null, before]);
  assert.doesNotMatch(JSON.stringify(unbacked), /PRIVATE_/);
  const release = await acquireDirectoryLock(path.join(f.root, ".runtime", "channel-diagnostics", "desktop", state.serviceId + ".settings.json.lock"));
  try {
    const busy = await f.apply("reconnect", { extra: { lockWaitMs: 50 } });
    assert.deepEqual([busy.outcome, busy.reason, f.read().raw], ["failed", "lock_busy", before]);
  } finally { await release(); }
  assert.equal((await f.apply("reconnect")).outcome, "completed");
});

test("restore puts back a supports_websockets = true the user had set in config.toml", async t => {
  const f = await fixture(t);
  const withSockets = desktopConfig.replace(`"${upstream}" # 原地址\r\n`, `"${upstream}" # 原地址\r\nsupports_websockets = true # 用户设的\r\n`);
  await writeFile(f.configFile, withSockets);
  const state = await f.enable(), original = await readFile(f.configFile);
  assert.equal((await f.apply("reconnect")).outcome, "completed");
  const relay = await f.relayFor(state.serviceId);
  assert.equal(await readFile(f.configFile, "utf8"), withSockets.replace(`"${upstream}"`, `"${relay}"`).replace("= true # 用户设的", "= false # 用户设的"));
  const restored = await f.apply("restore");
  assert.deepEqual([restored.outcome, restored.kept], ["completed", []]);
  assert.deepEqual(await readFile(f.configFile), original, "the recorded true comes back, not a deleted line");
});

test("a relay address at a stale port is recognised by its token and never reconnected next to", async t => {
  const f = await fixture(t);
  const state = await f.enable(), relay = await f.relayFor(state.serviceId), before = f.read().raw;
  const port = Number(new URL(relay).port), stale = relay.replace(":" + port + "/", ":" + (port === 65535 ? 65534 : port + 1) + "/");
  f.update("INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES ('fixture-any', 'codex', ?, 2)", stale);
  let row = await f.item();
  assert.deepEqual([row.route, row.routeDetail, row.endpoints, row.reconnect.reason, row.restore.allowed], ["direct", "endpoint_leftover", { total: 2, relay: 1 }, "route_unknown", true]);
  assert.deepEqual(row.relay.compatibilityClose.references, { catalog: 1, activeConfig: false });
  const refused = await f.apply("reconnect");
  assert.deepEqual([refused.outcome, refused.reason, f.read().endpoints], ["rejected", "route_unknown", [upstream, stale]]);
  // 原地址已经在备选列表里，过期的中转地址删掉而不是改成重复的一条。
  const cleaned = await f.apply("restore");
  assert.deepEqual([cleaned.outcome, cleaned.written, f.read().endpoints, f.read().raw], ["completed", { catalog: "written", activeConfig: "unchanged" }, [upstream], before]);
  f.update("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'", before.replace(upstream, stale));
  row = await f.item();
  assert.deepEqual([row.route, row.routeDetail, row.reconnect.reason, row.restore.allowed], ["relay", "port_mismatch", "route_unknown", true]);
  assert.equal((await f.apply("restore")).outcome, "completed");
  assert.equal(f.read().raw, before);
});

test("a relay whose port is unknown for the current token is not reconnected to a guessed address", async t => {
  const f = await fixture(t);
  const state = await f.enable(), before = f.read().raw;
  const file = path.join(f.root, ".runtime", "channel-diagnostics", "desktop", state.serviceId + ".settings.json"), saved = await readFile(file, "utf8");
  // 中转还在用旧令牌跑，设置里已经换成新令牌：中转确实在运行，但新令牌对应的端口没人知道。
  const settings = JSON.parse(saved);
  settings.token = (settings.token[0] === "a" ? "b" : "a") + settings.token.slice(1);
  await writeFile(file, JSON.stringify(settings));
  try {
    assert.equal((await f.item()).relay.state, "running");
    const result = await f.apply("reconnect");
    assert.deepEqual([result.outcome, result.reason, result.written, f.read().raw],
      ["failed", "relay_start_failed", { catalog: "not_attempted", activeConfig: "not_attempted" }, before]);
  } finally { await writeFile(file, saved); }
  assert.equal((await f.apply("reconnect")).outcome, "completed");
});

test("an unreadable relay settings file blocks both actions and keeps the recorded originals for later", async t => {
  const f = await fixture(t);
  const state = await f.enable(), before = f.read().raw;
  assert.equal((await f.apply("reconnect")).outcome, "completed");
  const file = path.join(f.root, ".runtime", "channel-diagnostics", "desktop", state.serviceId + ".settings.json"), saved = await readFile(file, "utf8");
  await writeFile(file, JSON.stringify({ ...JSON.parse(saved), revision: 0 }));
  try {
    const row = await f.item();
    assert.deepEqual([row.route, row.routeDetail, row.upstream, row.relay, row.restore.reason, row.reconnect.reason, row.clients],
      ["unknown", "unrecognized", null, null, "original_unknown", "original_unknown", { desktop: "unknown", manualCli: "unknown", bridgeCli: "unavailable" }]);
    const refused = await f.apply("restore");
    assert.deepEqual([refused.outcome, refused.reason], ["rejected", "original_unknown"]);
  } finally { await writeFile(file, saved); }
  // 设置修好后，接入时记下的 supports_websockets = true 仍然能原样还原。
  const restored = await f.apply("restore");
  assert.deepEqual([restored.outcome, restored.kept, f.read().raw], ["completed", [], before]);
});

test("route HTTP access is read-only for GET and requires local control for POST", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-routes-http-")), calls = [];
  const options = { root, project: "default", terminalService: { diagnostics: async () => ({ state: "off", records: [] }) },
    desktopWakeService: { monitor: () => ({ close() {} }) }, updateService: { getStatus: () => ({ configured: false }), close() {} }, diagnosticsService: {},
    routeService: { list: async (_root, input) => ({ ...input, catalog: "available", activeConfig: "missing", channels: [] }),
      apply: async (_root, input) => { calls.push(input);
        if (input.channelId === "invalid") throw Object.assign(new Error("PRIVATE_INVALID"), { code: "invalid_route_request" });
        if (input.channelId === "failure") throw Object.assign(new Error("PRIVATE_DATABASE_ERROR"), { code: "PRIVATE_ERROR_CODE" });
        return { outcome: "completed" }; } } };
  const servers = [createDashboard(options), createDashboard({ ...options, readOnly: true })];
  t.after(async () => { for (const server of servers) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  for (const server of servers) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const [url, readonly] = servers.map(server => "http://127.0.0.1:" + server.address().port);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (body, { origin = url, headers = {} } = {}) => fetch(origin + "/api/channel-routes", { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": token, ...headers }, body: JSON.stringify(body) });
  assert.deepEqual(await (await fetch(readonly + "/api/channel-routes")).json(), { readOnly: true, catalog: "available", activeConfig: "missing", channels: [] });
  const body = { channelId: "fixture", intent: "restore", expectedRouteRevision: "0".repeat(32), requestId: "route-fixture" };
  assert.equal((await post(body, { headers: { "X-Bridge-Token": "wrong" } })).status, 403);
  assert.equal((await post(body, { headers: { Origin: "https://outside.invalid" } })).status, 403);
  assert.equal((await post(body, { origin: readonly })).status, 403);
  const extra = await post({ ...body, root: "untrusted" });
  assert.deepEqual([extra.status, (await extra.json()).errorCode], [400, "invalid_route_request"]);
  assert.equal(calls.length, 0);
  assert.deepEqual([(await post(body)).status, calls[0]], [200, body]);
  const invalid = await post({ ...body, channelId: "invalid" });
  assert.deepEqual([invalid.status, (await invalid.json()).errorCode], [400, "invalid_route_request"]);
  const failed = await post({ ...body, channelId: "failure" });
  const text = await failed.text();
  assert.equal(failed.status, 503); assert.doesNotMatch(text, /PRIVATE_/); assert.match(text, /channel_routes_unavailable/);
});

test("the config.toml editor changes only the two provider lines and refuses layouts it cannot edit exactly", () => {
  const bom = "﻿[model_providers.custom]\nbase_url = 'https://a.fixture.invalid/v1'\nname = \"n\"";
  assert.equal(editProvider(bom, "custom", { baseUrl: "https://b.fixture.invalid/v1", websockets: false }),
    "﻿[model_providers.custom]\nbase_url = 'https://b.fixture.invalid/v1'\nsupports_websockets = false\nname = \"n\"");
  for (const text of [`[model_providers]\ncustom = { base_url = "x" }\n`, `[model_providers]\ncustom.base_url = "x"\n`,
    `[model_providers.custom]\nbase_url = """x"""\n`, `[model_providers.custom]\nbase_url = "x"\nsupports_websockets = "no"\n`, `[model_providers.zz]\nbase_url = "x"\n`])
    assert.equal(editProvider(text, "custom", { baseUrl: "https://b.fixture.invalid/v1", websockets: false }), null);
  // 唯一像 base_url 的一行其实在多行字符串里；只有改完再解析一遍才看得出来。
  assert.equal(editProvider(`[model_providers.custom]\nnotes = """\nbase_url = "x"\n"""\n`, "custom", { baseUrl: "https://b.fixture.invalid/v1" }), null);
});

for (const kind of ["helper", "reconnect"]) for (const phase of ["before_commit", "after_commit"]) {
  test("Windows " + kind + " checker failure " + phase + " respects the state commit boundary", { skip: process.platform !== "win32" }, async testContext => {
    let providerRequests = 0;
    const provider = http.createServer((request, response) => { providerRequests++; request.resume(); response.writeHead(503); response.end(); });
    await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
    testContext.after(() => new Promise(resolve => { provider.close(resolve); provider.closeAllConnections(); }));
    const base = "http://127.0.0.1:" + provider.address().port + "/v1";
    const routeFixture = await fixture(testContext, { base }), started = await routeFixture.enable();
    const settings = await readSettings(routeFixture.root, started.serviceId);
    const state = { channelId: "fixture-any", tokenHash: tokenHashOf(settings.token), originals: {
      activeConfig: { providerKey: "previous-provider", baseUrl: "https://previous.fixture.invalid/private?fixture=original",
        websockets: { present: false, value: null } } }, requests: [] };
    const updated = { ...state, originals: { activeConfig: { ...state.originals.activeConfig, providerKey: "custom", baseUrl: base } } };
    await writeRouteState(routeFixture.root, started.serviceId, state);
    const name = started.serviceId + ".json", file = path.join(routeStoragePath(routeFixture.root), name);
    const beforeState = await readFile(file), beforeDatabase = await readFile(routeFixture.databasePath), beforeConfig = await readFile(routeFixture.configFile);
    const failsPrivately = error => error.message === "Channel route storage is unavailable.";
    await withMissingRouteChecker(file, phase, async counts => {
      if (kind === "helper") {
        const save = () => writeRouteState(routeFixture.root, started.serviceId, updated);
        if (phase === "before_commit") await assert.rejects(save, failsPrivately); else await save();
      } else {
        const value = await routeFixture.apply("reconnect");
        if (phase === "before_commit") {
          assert.deepEqual([value.outcome, value.reason, value.written], ["failed", "backup_failed", { catalog: "not_attempted", activeConfig: "not_attempted" }]);
        } else {
          assert.deepEqual([value.outcome, value.reason, value.written], ["completed", null, { catalog: "written", activeConfig: "written" }]);
        }
        routeFixture.leakFree(value);
        assert.ok(!JSON.stringify(value).includes(base), "reconnect exposed a complete synthetic upstream address");
      }
      assert.deepEqual(counts, { faults: 1, commits: phase === "before_commit" ? 0 : 1 });
      await assert.rejects(() => openRouteStorageFile(routeFixture.root, name), failsPrivately);
    });
    const afterState = await readFile(file), afterDatabase = await readFile(routeFixture.databasePath), afterConfig = await readFile(routeFixture.configFile);
    if (phase === "before_commit") {
      assert.ok(beforeState.equals(afterState), "failed save discarded the previous provider recovery metadata");
      assert.ok(beforeDatabase.equals(afterDatabase) && beforeConfig.equals(afterConfig), "failed save changed a fixture configuration");
    } else {
      assert.ok(!beforeState.equals(afterState), "successful commit did not replace the state");
      assert.equal(JSON.parse(afterState).originals.activeConfig.providerKey, "custom");
      assert.equal(JSON.parse(afterState).tokenHash, state.tokenHash);
      if (kind === "reconnect") assert.ok(!beforeDatabase.equals(afterDatabase) && !beforeConfig.equals(afterConfig), "committed reconnect did not write both fixture configurations");
      else assert.ok(beforeDatabase.equals(afterDatabase) && beforeConfig.equals(afterConfig), "standalone state save changed a fixture configuration");
    }
    const temporary = (await readdir(routeStoragePath(routeFixture.root))).filter(entry => entry.startsWith(name + ".") && entry.endsWith(".tmp"));
    assert.equal(temporary.length, phase === "before_commit" ? 1 : 0);
    for (const entry of [name, ...temporary]) {
      const verified = await openRouteStorageFile(routeFixture.root, entry);
      try { assert.ok((await verified.handle.stat()).size > 0); } finally { await verified.handle.close(); }
    }
    assert.equal(providerRequests, 0, "state save or reconnect called the synthetic provider");
    routeFixture.leakFree(await routeFixture.list());
  });
}

test("route storage permission failure blocks backups and both actual configuration writes", async testContext => {
  const routeFixture = await fixture(testContext);
  await routeFixture.enable();
  const directory = await routeStorageDirectory(routeFixture.root, "", { create: true });
  assert.equal(directory, routeStoragePath(routeFixture.root));
  const relative = path.relative(path.resolve(routeFixture.directory), path.resolve(directory));
  assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  const marker = path.join(directory, "keep.txt");
  await writeFile(marker, "preserve private fixture content", { mode: 0o600 });
  if (process.platform === "win32") {
    const encoded = Buffer.from(directory).toString("base64");
    const script = `$ErrorActionPreference='Stop'; $file=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')); $security=[IO.Directory]::GetAccessControl($file); $identity=New-Object Security.Principal.SecurityIdentifier('S-1-1-0'); $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity,'ReadAndExecute','ContainerInherit,ObjectInherit','None','Allow'))); [IO.Directory]::SetAccessControl($file,$security)`;
    const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    await promisify(execFile)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10000, maxBuffer: 4096 });
  } else await chmod(directory, 0o755);
  const beforeCatalog = routeFixture.read().raw, beforeConfig = await readFile(routeFixture.configFile);
  let backups = 0;
  const result = await routeFixture.apply("reconnect", { extra: { backup: async (...args) => { backups++; return backupRoute(...args); } } });
  assert.deepEqual([result.outcome, result.reason, result.backupId, result.written], ["failed", "backup_failed", null,
    { catalog: "not_attempted", activeConfig: "not_attempted" }]);
  assert.equal(backups, 0);
  assert.ok(beforeCatalog === routeFixture.read().raw && beforeConfig.equals(await readFile(routeFixture.configFile)), "private-storage failure changed actual fixture configuration");
  assert.equal(await readFile(marker, "utf8"), "preserve private fixture content");
  assert.deepEqual(await readdir(directory), ["keep.txt"]);
  routeFixture.leakFree(result); routeFixture.leakFree(await routeFixture.list());
});

test("reconnect and restore preserve unexpected state found after backup and write neither configuration", async testContext => {
  for (const intent of ["reconnect", "restore"]) await testContext.test(intent, async child => {
    const routeFixture = await fixture(child), settings = await routeFixture.enable();
    if (intent === "restore") assert.equal((await routeFixture.apply("reconnect")).outcome, "completed");
    const beforeCatalog = routeFixture.read().raw, beforeConfig = await readFile(routeFixture.configFile);
    const name = settings.serviceId + ".json", bytes = "PRIVATE_SYNTHETIC_STATE_FAILURE";
    const result = await routeFixture.apply(intent, { extra: { backup: async (...args) => {
      if (intent === "reconnect") await writeRouteStorageFile(routeFixture.root, name, bytes);
      else await writeFile(path.join(routeStoragePath(routeFixture.root), name), bytes);
      return backupRoute(...args);
    } } });
    assert.deepEqual([result.outcome, result.reason, result.written], ["failed", "backup_failed", { catalog: "not_attempted", activeConfig: "not_attempted" }]);
    assert.ok(beforeCatalog === routeFixture.read().raw && beforeConfig.equals(await readFile(routeFixture.configFile)), "unexpected state was ignored before writing fixture configuration");
    assert.ok((await readFile(path.join(routeStoragePath(routeFixture.root), name), "utf8")) === bytes, "unexpected state was overwritten");
    routeFixture.leakFree(result); routeFixture.leakFree(await routeFixture.list());
  });
});
