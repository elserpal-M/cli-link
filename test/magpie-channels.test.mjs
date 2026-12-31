import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { parse, stringify } from "smol-toml";
import { codexChannelUsable, diagnosticChannel, hotReloadClaudeChannel, listCliChannels,
  prepareCliChannel, prepareDesktopDiagnosticChannel } from "../src/cli-channels.mjs";
import { magpieAppKey, readMagpieChannels } from "../src/magpie-channels.mjs";
import { listChannelRoutes, applyChannelRoute } from "../src/channel-routes.mjs";
import { channelFor, nativeCliCommand } from "../src/terminals.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { configureDesktopDiagnostics } from "../src/desktop-diagnostics.mjs";

const modelId = "provider/模型:edition[1m]";
const secondModel = "Routing group / exact";
const ccsSecret = "synthetic-ccs-secret-never-public";
const googleAccount = { id: "agy:google-account", name: "Google account", agentType: "antigravity",
  host: "antigravity.google", model: null, protocol: "antigravity", isCurrent: false,
  source: "google-account", available: true };
function apiChannels(channels) {
  assert.deepEqual(channels.filter(channel => channel.id === googleAccount.id), [googleAccount]);
  return channels.filter(channel => channel.id !== googleAccount.id);
}
const nativeModel = slug => ({ slug, display_name: slug, description: "Synthetic catalog fixture",
  default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "medium", description: "Medium" }],
  shell_type: "shell_command", visibility: "list", supported_in_api: true, priority: 0,
  base_instructions: "Synthetic fixture; never executed.", supports_reasoning_summaries: false,
  support_verbosity: false, default_verbosity: null, apply_patch_tool_type: null,
  web_search_tool_type: "text", truncation_policy: { mode: "bytes", limit: 10000 }, supports_parallel_tool_calls: true,
  context_window: 64000, input_modalities: ["text"], experimental_supported_tools: [] });

async function fixture(t, { ccs = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-magpie-"));
  const profile = path.join(directory, "profile"), installationRoot = path.join(directory, "cli");
  await mkdir(profile, { recursive: true });
  const executable = path.join(directory, "native-placeholder.exe");
  await writeFile(executable, "Synthetic native executable placeholder; never run.");
  const databasePath = path.join(profile, ".cc-switch", "cc-switch.db");
  const baseEnv = { USERPROFILE: profile, HOME: profile, PATH: "", KELIVO_BRIDGE_CODEX_BIN: executable,
    KELIVO_BRIDGE_CLAUDE_BIN: executable, OPENAI_API_KEY: "inherited-secret", ANTHROPIC_API_KEY: "inherited-secret",
    ANTHROPIC_MODEL: "stale-model", CLAUDE_CODE_OAUTH_TOKEN: "inherited-secret" };
  const models = [{ id: modelId, display_name: "A model", owned_by: "provider", secret: "metadata-must-not-escape" }, { id: secondModel }];
  const state = { hello: { name: "magpie", version: "fixture" }, catalog: { data: models },
    native: { models: models.map(entry => nativeModel(entry.id)) }, handler: null, requests: [] };
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url, method: req.method, authorization: req.headers.authorization });
    if (state.handler?.(req, res)) return;
    const payload = { "/api/hello": state.hello, "/v1/models": state.catalog, "/v1/codex/models": state.native }[req.url];
    if (payload === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(payload));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const options = { installationRoot, databasePath, baseEnv, magpie: { baseUrl: origin, timeoutMs: 500 } };
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed;
  };
  t.after(async () => {
    await close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    // This fixture owns an ordinary mkdtemp directory, never a dependency junction.
    await rm(directory, { recursive: true, force: true });
  });
  const saveCcs = async (id = "ccs-channel", model = "ccs-model", type = "codex") => {
    await mkdir(path.dirname(databasePath), { recursive: true });
    const db = new DatabaseSync(databasePath);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, is_current INTEGER, meta TEXT, PRIMARY KEY(id, app_type)); CREATE TABLE IF NOT EXISTS provider_endpoints (id INTEGER PRIMARY KEY, provider_id TEXT, app_type TEXT, url TEXT, added_at INTEGER)");
      const settings = type === "codex" ? { auth: { OPENAI_API_KEY: ccsSecret }, config: stringify({ model, model_provider: "ccs",
        model_providers: { ccs: { base_url: "https://ccs.example.invalid/v1", wire_api: "responses" } } }) }
        : { env: { ANTHROPIC_BASE_URL: "https://ccs.example.invalid", ANTHROPIC_AUTH_TOKEN: ccsSecret, ANTHROPIC_MODEL: model } };
      db.prepare("INSERT OR REPLACE INTO providers VALUES (?, ?, ?, ?, 1, '{}')").run(id, "CCS fixture", type, JSON.stringify(settings));
    } finally { db.close(); }
  };
  if (ccs) { await saveCcs(); await saveCcs("ccs-channel", "ccs-claude", "claude"); }
  const list = (extra = {}) => listCliChannels({ ...options, ...extra });
  const choose = async (agentType, model = modelId) => (await list({ agentType })).find(channel => channel.model === model);
  const prepare = async (agentType, extra = {}) => prepareCliChannel({ ...options, agentType,
    channelId: (await choose(agentType)).id, ...extra });
  return { directory, profile, installationRoot, databasePath, baseEnv, origin, options, state, close, saveCcs, list, choose, prepare };
}

test("an Antigravity-only catalog never probes the Codex and Claude Magpie source", async t => {
  const f = await fixture(t, { ccs: true });
  assert.deepEqual(await f.list({ agentType: "antigravity" }), [googleAccount]);
  assert.equal(f.state.requests.length, 0);
});

test("Magpie alone lists both CLI protocols without creating a CCS database or exposing connections", async t => {
  const f = await fixture(t);
  const channels = apiChannels(await f.list());
  assert.equal(channels.length, 4);
  for (const channel of channels) {
    assert.deepEqual(Object.keys(channel), ["id", "name", "agentType", "host", "model", "protocol", "isCurrent"]);
    assert.match(channel.id, /^magpie:[a-f0-9]{64}$/);
    assert.equal(channel.isCurrent, false);
  }
  assert.doesNotMatch(JSON.stringify(channels), /metadata-must-not-escape|inherited-secret|magpie-cli-link|baseUrl|connection|config|http:/);
  assert.deepEqual((await f.list({ agentType: "claude" })).map(channel => channel.model), [modelId, secondModel]);
  const selected = await channelFor("codex", channels[0].id, { listChannels: input => f.list(input) });
  assert.equal(selected.model, modelId);
  assert.deepEqual(await readdir(f.profile), []);
  assert.ok(f.state.requests.every(req => req.method === "GET" && req.authorization === `Bearer ${magpieAppKey}`));
  assert.ok(f.state.requests.every(req => ["/api/hello", "/v1/models"].includes(req.url)));
});

test("both sources coexist with original CCS IDs, current selection and independent resolution", async t => {
  const f = await fixture(t, { ccs: true });
  const before = await readFile(f.databasePath);
  const channels = apiChannels(await f.list());
  assert.equal(channels.length, 6);
  assert.equal(channels.filter(entry => entry.isCurrent).length, 2);
  assert.equal((await channelFor("codex", undefined, { listChannels: input => f.list(input) }, true)).id, "ccs-channel");
  const oldId = channels.find(entry => entry.agentType === "codex" && entry.model === modelId).id;
  f.state.catalog.data.reverse(); f.state.catalog.data.find(entry => entry.id === modelId).display_name = "Renamed";
  assert.equal((await f.choose("codex")).id, oldId);
  assert.notEqual((await f.choose("claude")).id, oldId);
  const alternateOrigin = await f.list({ magpie: { baseUrl: f.origin.replace("127.0.0.1", "localhost") + "/v1/" } });
  assert.equal(alternateOrigin.find(entry => entry.agentType === "codex" && entry.model === modelId).id, oldId);
  await f.close();
  assert.equal(apiChannels(await f.list()).length, 2);
  const prepared = await prepareCliChannel({ ...f.options, agentType: "codex", channelId: "ccs-channel" });
  assert.equal(prepared.env.CODEX_CLI_CHANNEL_KEY, ccsSecret);
  await assert.rejects(prepareCliChannel({ ...f.options, agentType: "codex", channelId: oldId }), { code: "channel_unavailable" });
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("settings port and XDG discovery are read-only and explicit URL wins", async t => {
  const f = await fixture(t);
  const configRoot = path.join(f.profile, "xdg"), settingsPath = path.join(configRoot, "magpie", "settings.json");
  await mkdir(path.dirname(settingsPath), { recursive: true });
  const settings = JSON.stringify({ port: Number(new URL(f.origin).port), unrelated: "keep" });
  await writeFile(settingsPath, settings);
  assert.equal(apiChannels(await f.list({ magpie: undefined, baseEnv: { ...f.baseEnv, XDG_CONFIG_HOME: configRoot } })).length, 4);
  assert.equal(apiChannels(await f.list({ magpie: { settingsPath } })).length, 4);
  assert.equal(apiChannels(await f.list({ magpie: undefined, baseEnv: { ...f.baseEnv, KELIVO_BRIDGE_MAGPIE_SETTINGS: settingsPath } })).length, 4);
  assert.equal(apiChannels(await f.list({ magpie: undefined, baseEnv: { ...f.baseEnv, KELIVO_BRIDGE_MAGPIE_URL: f.origin, KELIVO_BRIDGE_MAGPIE_SETTINGS: "missing" } })).length, 4);
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  assert.deepEqual(await readdir(path.dirname(settingsPath)), ["settings.json"]);
});

test("invalid local settings and opt-out never probe a fallback or disable CCS", async t => {
  const f = await fixture(t, { ccs: true });
  const settingsPath = path.join(f.profile, "settings.json");
  for (const value of ["broken", "null", '{"port":"3425"}', '{"port":0}', '{"port":65536}', '{"port":1.5}']) {
    await writeFile(settingsPath, value);
    assert.equal(apiChannels(await f.list({ magpie: { settingsPath } })).length, 2);
  }
  for (const magpie of [false, { settingsPath: "relative.json" }, { settingsPath: path.join(f.profile, "missing.json") }]) {
    assert.equal(apiChannels(await f.list({ magpie })).length, 2);
  }
  assert.equal(apiChannels(await f.list({ magpie: undefined, baseEnv: { ...f.baseEnv, KELIVO_BRIDGE_MAGPIE_URL: "off" } })).length, 2);
  assert.equal(f.state.requests.length, 0);
});

test("remote, credentialed and ambiguous gateway URLs are rejected without requests", async t => {
  const f = await fixture(t, { ccs: true });
  for (const baseUrl of ["https://remote.invalid", "http://192.168.1.2:3425", "http://0.0.0.0:3425",
    "file:///local", f.origin + "/prefix", f.origin + "?token=hidden", f.origin + "#hidden",
    f.origin.replace("//", "//user:password@"), "http://127.0.0.1.evil.invalid", "http://localhost.:3425",
    "http://127.1:3425", "http://2130706433:3425", "http://127.0.0.1:0", "http://127.0.0.1:99999", f.origin + "\n"]) {
    assert.equal(apiChannels(await f.list({ magpie: { baseUrl } })).length, 2);
  }
  assert.equal(f.state.requests.length, 0);
});

test("hello identity, redirects, malformed responses and timeouts preserve the CCS catalog", async t => {
  const f = await fixture(t, { ccs: true });
  f.state.hello = { name: "another-app" };
  assert.equal(apiChannels(await f.list()).length, 2);
  assert.deepEqual(f.state.requests.map(req => req.url), ["/api/hello"]);
  f.state.hello = { name: "magpie" };
  for (const mode of ["redirect", "error", "malformed", "hang", "large", "broken-catalog"]) {
    f.state.requests.length = 0;
    f.state.handler = (req, res) => {
      if (req.url !== "/api/hello" && mode !== "broken-catalog") return false;
      if (mode === "redirect") { res.writeHead(302, { Location: f.origin + "/forbidden" }); res.end(); }
      else if (mode === "error") { res.writeHead(401); res.end("private upstream detail"); }
      else if (mode === "malformed") res.end("not-json private upstream detail");
      else if (mode === "large") res.end("x".repeat(17000));
      else if (mode === "broken-catalog") { if (req.url === "/api/hello") return false; res.end('{"data":{}}'); }
      return true;
    };
    assert.equal(apiChannels(await f.list({ magpie: { baseUrl: f.origin, timeoutMs: 100 } })).length, 2, mode);
    assert.ok(f.state.requests.every(req => req.url !== "/forbidden"));
  }
});

test("missing CCS and offline Magpie return a sanitized catalog error without creating anything", async t => {
  const f = await fixture(t);
  await f.close();
  await assert.rejects(f.list(), error => {
    assert.equal(error.code, "channel_catalog_unavailable");
    assert.doesNotMatch(error.message, /inherited-secret|http:|profile|cc-switch.db/);
    return true;
  });
  assert.deepEqual(await readdir(f.profile), []);
});

test("empty online catalog is valid and model IDs remain opaque while invalid rows are omitted", async t => {
  const f = await fixture(t);
  f.state.catalog.data = [];
  assert.deepEqual(await f.list(), [googleAccount]);
  const ids = [modelId, secondModel, "../model", " spaced model ", 'provider/"quoted"', "m".repeat(120)];
  f.state.catalog.data = [...ids.map(id => ({ id })), { id: modelId }, { id: "" }, { id: "  " }, { id: "bad\nmodel" },
    { id: "m".repeat(121) }, null, { id: 7 }];
  const channels = await f.list({ agentType: "codex" });
  assert.deepEqual(channels.map(entry => entry.model), ids);
  for (const entry of channels) assert.match(entry.id, /^magpie:[a-f0-9]{64}$/);
});

test("Codex snapshots its native catalog in the isolated home and preserves access and owned data", async t => {
  const f = await fixture(t);
  const homeDirectory = path.join(f.installationRoot, "homes", "terminals", "codex-window");
  await mkdir(homeDirectory, { recursive: true });
  const access = { sandbox_mode: "danger-full-access", approval_policy: "never", windows: { sandbox: "unelevated" },
    projects: { "D:/fixture": { trust_level: "trusted" } }, hooks: { state: "enabled" } };
  await writeFile(path.join(homeDirectory, "config.toml"), stringify(access));
  await writeFile(path.join(homeDirectory, "history.jsonl"), "synthetic history\n");
  await writeFile(path.join(homeDirectory, "identity-marker"), "same-window");
  const beforeEnv = { ...f.baseEnv };
  const prepared = await f.prepare("codex", { homeDirectory });
  const config = parse(await readFile(path.join(homeDirectory, "config.toml"), "utf8"));
  assert.equal(prepared.env.CODEX_HOME, homeDirectory);
  assert.equal(prepared.env.CODEX_CLI_CHANNEL_KEY, magpieAppKey);
  assert.equal(prepared.env.OPENAI_API_KEY, undefined);
  assert.equal(prepared.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(config.model_provider, "magpie"); assert.equal(config.model, modelId);
  assert.equal(config.model_providers.magpie.base_url, f.origin + "/v1");
  assert.equal(config.model_providers.magpie.wire_api, "responses");
  assert.equal(config.model_providers.magpie.requires_openai_auth, false);
  assert.equal(config.model_providers.magpie.supports_websockets, false);
  assert.equal(config.model_catalog_json, path.join(homeDirectory, "magpie-models.json"));
  assert.deepEqual(JSON.parse(await readFile(config.model_catalog_json, "utf8")), f.state.native);
  for (const [key, value] of Object.entries(access)) assert.deepEqual(config[key], value);
  assert.equal(await readFile(path.join(homeDirectory, "history.jsonl"), "utf8"), "synthetic history\n");
  assert.equal(await readFile(path.join(homeDirectory, "identity-marker"), "utf8"), "same-window");
  assert.deepEqual(f.baseEnv, beforeEnv);
  const worker = await f.prepare("codex", { freshHome: true });
  assert.notEqual(worker.env.CODEX_HOME, homeDirectory);
  assert.deepEqual(await readdir(f.profile), []);
});

test("native catalog failures and missing selected models leave Codex's previous config intact", async t => {
  const f = await fixture(t);
  const homeDirectory = path.join(f.installationRoot, "homes", "terminals", "existing");
  await mkdir(homeDirectory, { recursive: true });
  const file = path.join(homeDirectory, "config.toml"), before = 'model = "unchanged"\n';
  await writeFile(file, before);
  for (const native of [{ data: [{ id: modelId }] }, { models: [] }, { models: [{ slug: "another-model" }] }, { models: [null] }]) {
    f.state.native = native;
    await assert.rejects(f.prepare("codex", { homeDirectory }), { code: "magpie_unavailable" });
    assert.equal(await readFile(file, "utf8"), before);
  }
  assert.deepEqual(await readdir(homeDirectory), ["config.toml"]);
});

test("Claude launch replaces stale model settings, preserves permissions and keeps each window isolated", async t => {
  const f = await fixture(t, { ccs: true });
  const homeDirectory = path.join(f.installationRoot, "homes", "terminals", "claude-window");
  await mkdir(homeDirectory, { recursive: true });
  const settingsFile = path.join(homeDirectory, "settings.json");
  const kept = { permissions: { defaultMode: "bypassPermissions", deny: ["Bash(rm:*)"] }, hooks: { Stop: [] }, autoCompactWindow: 250000 };
  await writeFile(settingsFile, JSON.stringify({ ...kept, model: "stale", env: { LOCAL: "keep", ANTHROPIC_MODEL: "stale",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "stale", ANTHROPIC_API_KEY: "old-credential", CLAUDE_CODE_EFFORT_LEVEL: "high" } }));
  await writeFile(path.join(homeDirectory, "history.jsonl"), "synthetic history");
  const first = await f.prepare("claude", { homeDirectory });
  const settings = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(first.env.ANTHROPIC_BASE_URL, f.origin);
  assert.equal(first.env.ANTHROPIC_MODEL, modelId);
  assert.equal(first.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(settings.env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, modelId);
  assert.equal(settings.env.CLAUDE_CODE_SUBAGENT_MODEL, modelId);
  assert.equal(settings.model, modelId); assert.equal(settings.env.LOCAL, "keep");
  for (const [key, value] of Object.entries(kept)) assert.deepEqual(settings[key], value);
  const other = await f.prepare("claude", { freshHome: true });
  const otherFile = path.join(other.env.CLAUDE_CONFIG_DIR, "settings.json"), otherBefore = await readFile(otherFile);
  const second = await f.choose("claude", secondModel);
  await f.prepare("claude", { homeDirectory, channelId: second.id });
  assert.equal(JSON.parse(await readFile(settingsFile, "utf8")).env.ANTHROPIC_MODEL, secondModel);
  assert.deepEqual(await readFile(otherFile), otherBefore);
  await prepareCliChannel({ ...f.options, agentType: "claude", homeDirectory, channelId: "ccs-channel" });
  const ccs = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(ccs.env.ANTHROPIC_MODEL, "ccs-claude"); assert.equal(ccs.model, "ccs-claude");
  assert.equal(ccs.env.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined);
  assert.equal(await readFile(path.join(homeDirectory, "history.jsonl"), "utf8"), "synthetic history");
});

test("Magpie Claude hot switching requires reopening even for the same URL and never writes success", async t => {
  const f = await fixture(t, { ccs: true });
  const prepared = await f.prepare("claude");
  const homeDirectory = prepared.env.CLAUDE_CONFIG_DIR, file = path.join(homeDirectory, "settings.json");
  const before = await readFile(file);
  for (const channelId of [prepared.channel.id, (await f.choose("claude", secondModel)).id, "ccs-channel"]) {
    await assert.rejects(hotReloadClaudeChannel({ ...f.options, homeDirectory, channelId }), error => {
      assert.equal(error.code, "magpie_restart_required"); assert.match(error.message, /reopening/); return true;
    });
    assert.deepEqual(await readFile(file), before);
  }
  const ccs = await prepareCliChannel({ ...f.options, agentType: "claude", channelId: "ccs-channel" });
  const ccsFile = path.join(ccs.env.CLAUDE_CONFIG_DIR, "settings.json"), ccsBefore = await readFile(ccsFile);
  await assert.rejects(hotReloadClaudeChannel({ ...f.options, homeDirectory: ccs.env.CLAUDE_CONFIG_DIR, channelId: prepared.channel.id }), { code: "magpie_restart_required" });
  assert.deepEqual(await readFile(ccsFile), ccsBefore);
});

test("Magpie cannot enter CCS diagnostic copies, window relays or global route writes", async t => {
  const f = await fixture(t, { ccs: true });
  const channel = await f.choose("codex"), before = await readFile(f.databasePath);
  assert.throws(() => diagnosticChannel({ ...f.options, channelId: channel.id }), { code: "channel_unavailable" });
  assert.throws(() => prepareDesktopDiagnosticChannel({ ...f.options, channelId: channel.id }), { code: "channel_unavailable" });
  let called = false;
  await assert.rejects(f.prepare("codex", { routeConnection: () => { called = true; return f.origin + "/v1"; } }), { code: "magpie_route_unsupported" });
  assert.equal(called, false);
  const root = path.join(f.directory, "store"), desktopHome = path.join(f.profile, ".codex");
  await mkdir(root); await mkdir(desktopHome);
  const globalFile = path.join(desktopHome, "config.toml");
  await writeFile(globalFile, 'model = "global-unchanged"\n');
  const deps = { ...f.options, desktopHome };
  assert.ok((await listChannelRoutes(root, {}, deps)).channels.every(entry => entry.id === "ccs-channel"));
  const result = await applyChannelRoute(root, { channelId: channel.id, intent: "reconnect", expectedRouteRevision: "0".repeat(32), requestId: "magpie-refused" }, deps);
  assert.deepEqual(result.written, { catalog: "not_attempted", activeConfig: "not_attempted" });
  assert.deepEqual(await readFile(f.databasePath), before);
  assert.equal(await readFile(globalFile, "utf8"), 'model = "global-unchanged"\n');
  await f.saveCcs(channel.id);
  assert.equal(codexChannelUsable({ id: channel.id, name: "collision", settings_config: "{}" }), false);
  assert.equal((await f.list()).filter(entry => entry.id === channel.id).length, 1);
});

test("gateway identity is source isolated across different loopback ports", async t => {
  const first = await fixture(t), second = await fixture(t);
  assert.notEqual((await first.choose("codex")).id, (await second.choose("codex")).id);
  const result = await readMagpieChannels({ ...first.options, magpie: false });
  assert.deepEqual(result, { available: false, channels: [] });
});

test("panel HTTP catalog supports Magpie alone and CCS diagnostic/route requests cannot mutate either source", async t => {
  const f = await fixture(t);
  const root = path.join(f.directory, "http-store"), desktopHome = path.join(f.profile, ".codex");
  await mkdir(root); await mkdir(desktopHome);
  const globalFile = path.join(desktopHome, "config.toml");
  await writeFile(globalFile, 'model = "global-unchanged"\n');
  const deps = { ...f.options, desktopHome };
  const server = createDashboard({ root, project: "fixture", listChannels: () => f.list(),
    desktopWakeService: { monitor: () => ({ close() {} }) }, terminalService: {}, scheduleService: {},
    updateService: { getStatus: () => ({ configured: false }), close() {} },
    diagnosticsService: { configure: (store, input) => configureDesktopDiagnostics(store, input, deps) },
    routeService: { list: (store, input) => listChannelRoutes(store, input, deps), apply: (store, input) => applyChannelRoute(store, input, deps) } });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const catalog = await (await fetch(url + "/api/cli-channels")).json();
    assert.equal(apiChannels(catalog.channels).length, 4);
    const channelId = catalog.channels.find(channel => channel.agentType === "codex").id;
    const token = (await (await fetch(url + "/api/session")).json()).controlToken;
    const post = (route, body) => fetch(url + route, { method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": token }, body: JSON.stringify(body) });
    const diagnostic = await post("/api/channel-diagnostics/desktop", { channelId, threadIds: [], enabled: true,
      replayCompatibility: true, expectedRevision: 0, requestId: "magpie-http-diagnostic" });
    assert.equal(diagnostic.status, 409);
    assert.equal((await diagnostic.json()).errorCode, "channel_unavailable");
    for (const coexist of [false, true]) {
      if (coexist) await f.saveCcs();
      const before = coexist ? await readFile(f.databasePath) : null;
      const listed = await (await fetch(url + "/api/channel-routes")).json();
      assert.ok(listed.channels.every(entry => !entry.id.startsWith("magpie:")));
      for (const intent of ["restore", "reconnect"]) {
        const response = await post("/api/channel-routes", { channelId, intent, expectedRouteRevision: "0".repeat(32), requestId: `magpie-http-${intent}-${coexist}` });
        const result = await response.json();
        assert.equal(response.status, 200);
        assert.notEqual(result.outcome, "completed");
        assert.deepEqual(result.written, { catalog: "not_attempted", activeConfig: "not_attempted" });
        assert.doesNotMatch(JSON.stringify(result), /synthetic-ccs-secret|magpie-cli-link|config.toml|base_url/);
      }
      if (coexist) assert.deepEqual(await readFile(f.databasePath), before);
      else await assert.rejects(readFile(f.databasePath), { code: "ENOENT" });
    }
    assert.equal(await readFile(globalFile, "utf8"), 'model = "global-unchanged"\n');
  } finally { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; }
});

test("both CLI config writers preserve special model IDs exactly without using them as paths", async t => {
  const f = await fixture(t);
  for (const id of ["../模型", 'vendor/"quoted"[1m]', " model with spaces "]) {
    f.state.catalog.data = [{ id }]; f.state.native.models = [nativeModel(id)];
    const channels = apiChannels(await f.list());
    for (const channel of channels) {
      const prepared = await prepareCliChannel({ ...f.options, agentType: channel.agentType, channelId: channel.id });
      const home = prepared.env.CODEX_HOME ?? prepared.env.CLAUDE_CONFIG_DIR;
      assert.ok(home.startsWith(f.installationRoot + path.sep));
      assert.equal(prepared.channel.model, id);
      const command = nativeCliCommand({ root: f.directory, project: "fixture", id: "fixture-window", agentId: "fixture-agent",
        runId: "fixture-run", agentType: channel.agentType, cwd: f.directory, model: null, titleSource: "default",
        nativeSessionId: "00000000-0000-4000-8000-000000000001" }, prepared);
      assert.equal(command.args[command.args.indexOf("--model") + 1], id);
      assert.ok(command.args.includes("00000000-0000-4000-8000-000000000001"));
      assert.equal(command.command, prepared.executable);
      if (channel.agentType === "codex") assert.equal(parse(await readFile(path.join(home, "config.toml"), "utf8")).model, id);
      else {
        assert.equal(prepared.env.ANTHROPIC_MODEL, id);
        assert.equal(JSON.parse(await readFile(path.join(home, "settings.json"), "utf8")).model, id);
      }
    }
  }
});

test("an explicitly configured IPv6 loopback gateway is supported without DNS or address scanning", async t => {
  const server = http.createServer((req, res) => res.end(JSON.stringify(req.url === "/api/hello"
    ? { name: "magpie" } : { data: [{ id: modelId }] })));
  server.listen(0, "::1");
  await once(server, "listening");
  t.after(async () => { const closed = once(server, "close"); server.close(); server.closeAllConnections(); await closed; });
  const result = await readMagpieChannels({ magpie: { baseUrl: `http://[::1]:${server.address().port}/v1` } });
  assert.equal(result.available, true); assert.equal(result.channels.length, 2);
  assert.ok(result.channels.every(channel => channel.host.startsWith("[::1]:")));
});

test("invalid existing Claude settings and an unowned home are never overwritten by Magpie", async t => {
  const f = await fixture(t);
  const homeDirectory = path.join(f.installationRoot, "homes", "terminals", "invalid");
  await mkdir(homeDirectory, { recursive: true });
  const file = path.join(homeDirectory, "settings.json"), before = '{"env":[],"permissions":{"defaultMode":"plan"}}';
  await writeFile(file, before);
  await assert.rejects(f.prepare("claude", { homeDirectory }), { code: "invalid_cli_configuration" });
  assert.equal(await readFile(file, "utf8"), before);
  await assert.rejects(f.prepare("codex", { homeDirectory: f.profile }), { code: "invalid_cli_configuration" });
  assert.deepEqual(await readdir(f.profile), []);
});
