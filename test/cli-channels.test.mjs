import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { newTerminalHome, terminalChannelPaths } from "../src/terminal-home.mjs";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse, stringify } from "smol-toml";
import { CliChannelError, listCliChannels, prepareCliChannel, hotReloadClaudeChannel, codexLiveChannel, claudeLiveChannel, antigravityChannel } from "../src/cli-channels.mjs";
import { buildCcsCodexCatalog } from "../src/ccs-codex-catalog.mjs";

const secret = "private-synthetic-channel-key";

test("new terminal storage keeps native discovery, channel inheritance and worker scope independent", async t => {
  const f = await fixture(t), parent = path.join(f.directory, "private homes");
  await mkdir(parent);
  const legacy = path.join(f.installationRoot, "homes", "fixture-any");
  await mkdir(legacy, { recursive: true });
  const prior = 'sandbox_mode = "read-only"\n';
  await writeFile(path.join(legacy, "config.toml"), prior);
  const baseEnv = { ...f.baseEnv, CLI_LINK_TERMINAL_HOME_ROOT: parent };
  for (const agentType of ["codex", "claude"]) {
    const id = randomUUID(), fields = await newTerminalHome(f.installationRoot, id, { baseEnv });
    const binding = terminalChannelPaths({ installationRoot: f.installationRoot, id, ...fields });
    const fresh = await f.prepare(agentType, "fixture-any", binding);
    const key = agentType === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
    const file = agentType === "codex" ? "config.toml" : "settings.json";
    assert.equal(fresh.executable, agentType === "codex" ? f.codexExe : f.claudeExe);
    assert.equal(fresh.env[key], path.join(parent, id));
    assert.ok((await readFile(path.join(parent, id, file))).length);
    if (agentType === "codex") assert.equal(fresh.sandboxMode, "read-only");
    else await hotReloadClaudeChannel({ ...f.options, ...binding, channelId: "fixture-any" });
    const resumed = await f.prepare(agentType, "fixture-any", { ...binding, baseEnv: { ...baseEnv, CLI_LINK_TERMINAL_HOME_ROOT: "changed" } });
    assert.equal(resumed.env[key], fresh.env[key]);
    await assert.rejects(f.prepare(agentType, "fixture-any", { ...binding, terminalId: randomUUID() }), { code: "invalid_cli_configuration" });
    await assert.rejects(f.prepare(agentType, "fixture-any", { homeDirectory: binding.homeDirectory }), { code: "invalid_cli_configuration" });
  }
  assert.equal(await readFile(path.join(legacy, "config.toml"), "utf8"), prior);
  const worker = await f.prepare("codex", "fixture-any", { baseEnv, freshHome: true });
  assert.equal(path.dirname(worker.env.CODEX_HOME), path.join(f.installationRoot, "homes", "workers"));
  assert.equal(await worker.releaseWorkerHome(), true);
});

test("the exact Any Neon agy model requests the existing runner adapter even with diagnostics off", async t => {
  const f = await fixture(t), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  f.save("any-neon", "agy", { env: { GEMINI_API_KEY: secret, GOOGLE_GEMINI_BASE_URL: "https://anyrouter.top" },
    gateway: { wireProtocol: "genai", models: ["gemini-4-neon"], defaultModel: "gemini-4-neon" } });
  const before = await readFile(f.databasePath), calls = [];
  const input = { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe }, adapterConnection: async value => { calls.push(value); return "http://127.0.0.1:9876/token"; } };
  const prepared = await f.prepare("antigravity", "any-neon", input);
  assert.equal(calls.length, 1); assert.equal(calls[0].baseUrl, "https://anyrouter.top");
  assert.equal(prepared.settings.nativeGateway.gateway.url, "http://127.0.0.1:9876/token");
  assert.deepEqual(prepared.modelAdapter, { protocol: "gemini", model: "gemini-4-neon" });
  assert.deepEqual(await readFile(f.databasePath), before);
  await assert.rejects(f.prepare("antigravity", "any-neon", { baseEnv: input.baseEnv }), { code: "native_adapter_required" });
});

test("CC Neon model override is resolved per native child without altering CCS credentials or model defaults", async t => {
  const f = await fixture(t);
  f.save("any-neon", "claude", { env: { ANTHROPIC_BASE_URL: "https://anyrouter.top", ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_MODEL: "claude-opus" } });
  const before = await readFile(f.databasePath);
  const prepared = await f.prepare("claude", "any-neon", { model: "gemini-4-neon-cc-format", routeConnection: async () => "http://127.0.0.1:9876/token" });
  assert.equal(prepared.modelAdapter.model, "gemini-4-neon-cc-format");
  assert.equal(prepared.env.ANTHROPIC_MODEL, "claude-opus", "compatibility mappings belong to this launch's CLI settings, not saved channel settings");
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("a legacy any agy card uses the verified gateway for the explicit native Neon model without rewriting its CCS profile", async t => {
  const f = await fixture(t), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  f.save("any-legacy", "agy", { env: { GEMINI_API_KEY: secret, GOOGLE_GEMINI_BASE_URL: "https://anyrouter.top/v1beta", GEMINI_MODEL: "Gemini label (XHigh)" },
    config: { model: "Gemini label (XHigh)", customModelsConfig: { customModels: {} } } });
  const before = await readFile(f.databasePath);
  const prepared = await f.prepare("antigravity", "any-legacy", { model: "gemini-4-neon", baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe },
    adapterConnection: async route => { assert.equal(route.baseUrl, "https://anyrouter.top"); return "http://127.0.0.1:9876/token"; } });
  assert.equal(prepared.settings.nativeGateway.models.defaultModelId, "gemini-4-neon");
  assert.equal(prepared.settings.nativeGateway.gateway.wireProtocol, "genai");
  assert.equal(prepared.env.AGY_LLM_GATEWAY_API_KEY, secret); assert.equal(prepared.env.GEMINI_API_KEY, undefined);
  assert.equal(prepared.settings.customModelsConfig, undefined);
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("Antigravity reads only its CCS Gemini provider without changing saved login or leaking credentials", async t => {
  const f = await fixture(t);
  f.save("agy-provider", "agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://gemini.example.invalid", GEMINI_API_KEY: secret,
    GEMINI_MODEL: "Gemini Label (High)" }, config: { model: { name: "Gemini Label (High)" } } });
  f.save("agy-broken", "agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://gemini.example.invalid?key=secret", GEMINI_API_KEY: secret } });
  const before = await readFile(f.databasePath);
  const channels = await listCliChannels({ ...f.options, agentType: "antigravity", magpie: false });
  assert.deepEqual(channels.map(channel => channel.id), ["agy-provider", "agy:google-account"]); assert.equal(channels[0].protocol, "gemini");
  assert.equal(channels[0].model, "Gemini Label (High)");
  assert.doesNotMatch(JSON.stringify(channels), /private-synthetic|GEMINI_API_KEY|baseUrl/);
  const selected = await antigravityChannel({ ...f.options, channelId: "agy-provider" });
  assert.equal(selected.authMethod, "gemini-api-key");
  assert.deepEqual(selected.settings, { customModelsConfig: { customModels: {} } });
  assert.equal(selected.env.GEMINI_API_KEY, secret);
  await assert.rejects(antigravityChannel({ ...f.options, channelId: "fixture-any" }), { code: "channel_unavailable" });
  const exe = path.join(f.directory, "agy.exe");
  await writeFile(exe, "Synthetic native placeholder; never execute.");
  const prepared = await f.prepare("antigravity", "agy-provider", { baseEnv: { ...f.baseEnv,
    CLI_LINK_AGY_BIN: exe, GEMINI_API_KEY: "stale-key", AGY_CLI_AUTO_COMPACT_OVERRIDE: "999999", NO_COLOR: "1", FORCE_COLOR: "0", TERM: "dumb" } });
  assert.equal(prepared.executable, exe); assert.equal(prepared.env.GEMINI_API_KEY, secret);
  assert.equal(prepared.env.GOOGLE_GEMINI_BASE_URL, "https://gemini.example.invalid/");
  for (const key of ["AGY_CLI_AUTO_COMPACT_OVERRIDE", "NO_COLOR", "FORCE_COLOR", "TERM"]) assert.equal(prepared.env[key], undefined);
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("personal Google account runs without CCS, excludes inherited credentials and cannot route through a capture relay", async t => {
  const f = await fixture(t), channelId = "agy:google-account";
  const databasePath = path.join(f.directory, "no-ccs.db");
  const catalog = await listCliChannels({ agentType: "antigravity", databasePath, magpie: false });
  assert.deepEqual(catalog.map(row => row.id), [channelId]);
  assert.equal(catalog[0].isCurrent, false);
  const acp = await antigravityChannel({ channelId, databasePath });
  assert.equal(acp.authMethod, "oauth-personal"); assert.deepEqual(acp.env, {});
  const exe = path.join(f.directory, "custom agy", "agy.exe");
  await assert.rejects(prepareCliChannel({ agentType: "antigravity", channelId, databasePath, installationRoot: f.installationRoot,
    baseEnv: { USERPROFILE: f.directory, CLI_LINK_AGY_BIN: exe } }), { code: "executable_missing" });
  await mkdir(path.dirname(exe)); await writeFile(exe, "fixture only");
  const baseEnv = { ...f.baseEnv, CLI_LINK_AGY_BIN: exe, GEMINI_API_KEY: secret, GOOGLE_GEMINI_BASE_URL: "https://wrong.invalid",
    GOOGLE_APPLICATION_CREDENTIALS: "wrong.json", AGY_LLM_GATEWAY_API_KEY: secret };
  const open = extra => prepareCliChannel({ agentType: "antigravity", channelId, installationRoot: f.installationRoot, databasePath, baseEnv, ...extra });
  const prepared = await open();
  assert.equal(prepared.executable, exe);
  assert.equal(prepared.settings.authMethod, "oauth-personal");
  for (const key of ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_APPLICATION_CREDENTIALS", "AGY_LLM_GATEWAY_API_KEY"])
    assert.equal(prepared.env[key], undefined);
  await assert.rejects(open({ routeConnection: () => assert.fail("no account capture callback") }), { code: "agy_account_diagnostics_unavailable" });
});

test("Antigravity carries the selected CCS model catalog without copying account or permission settings", async t => {
  const f = await fixture(t), customModelsConfig = { customModels: { custom: {
    modelName: "gemini-api://https://models.example.invalid/v1beta/models/custom", label: "Custom label", maxTokens: 1000000,
    modelFeatures: { supportsImages: true, supportsToolCalls: true }, toolFormatterType: "TOOL_FORMATTER_TYPE_NONE",
  } } };
  f.save("agy-custom", "agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://models.example.invalid", GEMINI_API_KEY: secret },
    config: JSON.stringify({ model: { name: "Custom label" }, customModelsConfig, toolPermission: "always-proceed", gcp: { project: "private-account" } }) });
  const before = await readFile(f.databasePath);
  const selected = await antigravityChannel({ ...f.options, channelId: "agy-custom" });
  assert.deepEqual(selected.settings, { customModelsConfig });
  const channels = await listCliChannels({ ...f.options, agentType: "antigravity", magpie: false });
  assert.equal(channels[0].model, "Custom label");
  assert.doesNotMatch(JSON.stringify(channels), /customModelsConfig|private-account|private-synthetic|modelName/);
  const exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  const prepared = await f.prepare("antigravity", "agy-custom", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe } });
  assert.deepEqual(prepared.settings, { customModelsConfig });
  assert.doesNotMatch(JSON.stringify(prepared.settings), /toolPermission|private-account|private-synthetic/);
  assert.deepEqual(await readFile(f.databasePath), before);
  f.save("agy-custom", "agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://models.example.invalid", GEMINI_API_KEY: secret }, config: { model: "Built in" } });
  const cleared = await f.prepare("antigravity", "agy-custom", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe } });
  assert.deepEqual(cleared.settings, { customModelsConfig: { customModels: {} } });
});

test("new CCS Antigravity gateways preserve protocol, API model IDs, headers and CA without exposing credentials", async t => {
  const f = await fixture(t), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  f.save("agy-gateway", "agy", { env: { GEMINI_API_KEY: secret, GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid/prefix/v1/", GEMINI_MODEL: "Old display name" },
    config: { model: { name: "Another display name" } }, gateway: { wireProtocol: "openai", models: ["real-one", "real-two", "real-one"], defaultModel: "real-two",
      customHeaders: { "X-Private-Header": "private-header-fixture" }, caCertPath: "D:/fixture/ca.pem" } });
  const before = await readFile(f.databasePath), channels = await listCliChannels({ ...f.options, agentType: "antigravity", magpie: false });
  assert.equal(channels[0].protocol, "chat-completions"); assert.equal(channels[0].model, "real-two");
  assert.doesNotMatch(JSON.stringify(channels), /private-header|private-synthetic|ca\.pem|Another display/);
  const prepared = await f.prepare("antigravity", "agy-gateway", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe,
    AGY_LLM_GATEWAY_URL: "https://stale.invalid", AGY_LLM_GATEWAY_MODELS: "old", AGY_LLM_GATEWAY_HEADERS: "old", GEMINI_API_KEY: "old" } });
  assert.deepEqual(prepared.settings.nativeGateway, { gateway: { enabled: true, url: "https://gateway.invalid/prefix", wireProtocol: "openai" },
    models: { defaultModelId: "real-two", list: [{ modelId: "real-one" }, { modelId: "real-two" }] }, caCertPath: "D:/fixture/ca.pem" });
  assert.equal(prepared.env.AGY_LLM_GATEWAY_API_KEY, secret);
  assert.deepEqual(JSON.parse(prepared.env.AGY_LLM_GATEWAY_HEADERS), { "X-Private-Header": "private-header-fixture" });
  for (const key of ["AGY_LLM_GATEWAY_URL", "AGY_LLM_GATEWAY_MODELS", "GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL"]) assert.equal(prepared.env[key], undefined);
  assert.doesNotMatch(JSON.stringify(prepared.settings), /private-header|private-synthetic/);
  let relayStarted = false;
  await assert.rejects(f.prepare("antigravity", "agy-gateway", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe }, routeConnection: async () => { relayStarted = true; } }), { code: "diagnostics_ca_unsupported" });
  assert.equal(relayStarted, false);
  await assert.rejects(antigravityChannel({ ...f.options, channelId: "agy-gateway" }), { code: "agy_gateway_native_required" });
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("OpenAI gateway diagnostics rewrite only the window URL and pass private header names without their values", async t => {
  const f = await fixture(t), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  f.save("agy-openai", "agy", { env: { GEMINI_API_KEY: secret, GOOGLE_GEMINI_BASE_URL: "https://gateway.invalid/prefix/v1/" },
    gateway: { wireProtocol: "openai", models: ["real-id"], defaultModel: "real-id", customHeaders: { "X-Private-Header": "private-header-fixture" } } });
  const before = await readFile(f.databasePath); let route;
  const prepared = await f.prepare("antigravity", "agy-openai", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe },
    routeConnection: async value => { route = value; return "http://127.0.0.1:12345/diagnostics"; } });
  assert.equal(route.baseUrl, "https://gateway.invalid/prefix"); assert.equal(route.channel.protocol, "chat-completions");
  assert.deepEqual(route.privateHeaderNames, ["X-Private-Header"]);
  assert.doesNotMatch(JSON.stringify(route), /private-header-fixture|private-synthetic/);
  assert.deepEqual(prepared.settings.nativeGateway.gateway, { enabled: true, url: "http://127.0.0.1:12345/diagnostics", wireProtocol: "openai" });
  assert.equal(prepared.settings.nativeGateway.models.defaultModelId, "real-id");
  assert.equal(prepared.env.AGY_LLM_GATEWAY_API_KEY, secret);
  assert.deepEqual(JSON.parse(prepared.env.AGY_LLM_GATEWAY_HEADERS), { "X-Private-Header": "private-header-fixture" });
  assert.doesNotMatch(JSON.stringify(prepared.settings), /private-header-fixture|private-synthetic/);
  assert.deepEqual(await readFile(f.databasePath), before);
});

test("Gemini gateways allow default API endpoints, prefer listed IDs and keep diagnostic routing private", async t => {
  const f = await fixture(t), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  f.save("agy-genai", "agy", { env: { GEMINI_API_KEY: secret }, config: { model: { name: "Untrusted display name" } },
    gateway: { models: ["real-id"], defaultModel: "not-in-list" } });
  const prepared = await f.prepare("antigravity", "agy-genai", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe },
    routeConnection: async value => { assert.equal(value.baseUrl, "https://generativelanguage.googleapis.com"); assert.equal(value.channel.protocol, "gemini"); return "http://127.0.0.1:12345/diagnostics"; } });
  assert.equal(prepared.channel.model, "real-id");
  assert.equal(prepared.settings.nativeGateway.gateway.url, "http://127.0.0.1:12345/diagnostics");
  assert.deepEqual(JSON.parse(prepared.env.AGY_LLM_GATEWAY_HEADERS), { "x-goog-api-key": secret });
  f.save("agy-genai", "agy", { env: { GEMINI_API_KEY: secret }, gateway: {} });
  const automatic = await f.prepare("antigravity", "agy-genai", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe } });
  assert.equal(automatic.channel.model, null); assert.equal(automatic.settings.nativeGateway.models, undefined);
  f.save("agy-bad", "agy", { env: { GEMINI_API_KEY: secret }, gateway: { wireProtocol: "openai" } });
  f.save("agy-invalid", "agy", { env: { GEMINI_API_KEY: secret }, gateway: { customHeaders: { Header: "injected\r\nheader" } } });
  assert.deepEqual((await listCliChannels({ ...f.options, agentType: "antigravity", magpie: false })).map(row => row.id), ["agy-genai", "agy:google-account"]);
  f.save("agy-genai", "agy", { env: { GEMINI_API_KEY: secret }, gateway: { caCertPath: "D:/fixture/ca.pem" } });
  await assert.rejects(f.prepare("antigravity", "agy-genai", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe },
    routeConnection: () => assert.fail("A diagnostic relay must not silently drop the native CA") }), { code: "diagnostics_ca_unsupported" });
});

const nativeRelative = "node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe";
const codexSettings = (model = "fixture-codex-model", baseUrl = "https://codex.example.invalid/v1") => ({
  auth: { OPENAI_API_KEY: secret }, config: stringify({
    model, model_provider: "fixture", model_reasoning_effort: "high",
    model_providers: { fixture: { base_url: baseUrl, wire_api: "responses" } },
    sandbox_mode: "danger-full-access", approval_policy: "never",
    mcp_servers: { forbidden_desktop_server: { command: "do-not-copy" } },
  }),
});

test("CCS global network proxy reaches prepared children and private live routes without changing shared settings", async t => {
  const f = await fixture(t), db = new DatabaseSync(f.databasePath);
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO settings VALUES ('global_proxy_url', ?)").run("http://proxy-user:private-proxy-password@127.0.0.1:7890");
  db.close();
  f.save("fixture-replay", "codex", codexSettings("fixture-codex-model", "http://127.0.0.1:2345/compat/v1"));
  const before = await readFile(f.databasePath), desktop = await readFile(path.join(f.desktop, "config.toml"));
  const baseEnv = Object.fromEntries(Object.entries(f.baseEnv).filter(([key]) => !/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)));
  let route;
  const prepared = await f.prepare("codex", "fixture-any", { baseEnv, routeConnection: async value => { route = value; return "http://127.0.0.1:1234/v1"; } });
  assert.match(prepared.env.HTTPS_PROXY, /private-proxy-password/); assert.equal(prepared.env.https_proxy, prepared.env.HTTPS_PROXY);
  assert.match(prepared.env.NO_PROXY, /localhost,127\.0\.0\.1,::1/);
  assert.equal(route.proxyEnv.HTTPS_PROXY, prepared.env.HTTPS_PROXY);
  const live = await codexLiveChannel({ ...f.options, baseEnv, channelId: "fixture-any" });
  assert.deepEqual(live.proxyEnv, route.proxyEnv);
  const replay = { ...f.options, baseEnv, channelId: "fixture-replay" };
  assert.deepEqual((await codexLiveChannel(replay)).proxyEnv, {}, "a true loopback hop bypasses the network proxy");
  assert.deepEqual((await codexLiveChannel({ ...replay, upstream: "https://codex.example.invalid/v1" })).proxyEnv,
    live.proxyEnv, "unwrapping a compatibility address restores the remote hop's selected network proxy");
  assert.doesNotMatch(JSON.stringify(await listCliChannels({ ...f.options, baseEnv, magpie: false })), /private-proxy|proxy-user|HTTPS_PROXY|globalProxy/);
  assert.doesNotMatch(await readFile(path.join(prepared.env.CODEX_HOME, "config.toml"), "utf8"), /private-proxy|proxy-user/);
  assert.deepEqual(await readFile(f.databasePath), before); assert.deepEqual(await readFile(path.join(f.desktop, "config.toml")), desktop);
  f.save("fixture-any", "claude", { ...claudeSettings(), env: { ...claudeSettings().env, https_proxy: "http://card.invalid:8888" } });
  const claude = await f.prepare("claude", "fixture-any", { baseEnv });
  assert.equal(claude.env.HTTPS_PROXY, "http://card.invalid:8888"); assert.equal(claude.env.HTTP_PROXY, undefined);
  const settingsFile = path.join(claude.env.CLAUDE_CONFIG_DIR, "settings.json");
  const settings = JSON.parse(await readFile(settingsFile, "utf8"));
  settings.env.NO_PROXY = "*"; settings.env.HTTPS_PROXY = "http://window.invalid:9999";
  await writeFile(settingsFile, JSON.stringify(settings));
  const selected = await claudeLiveChannel({ ...f.options, baseEnv, channelId: "fixture-any", homeDirectory: claude.env.CLAUDE_CONFIG_DIR });
  assert.equal(selected.proxyEnv.HTTPS_PROXY, "http://window.invalid:9999"); assert.equal(selected.proxyEnv.NO_PROXY, "*");
  delete settings.env.NO_PROXY; settings.env.no_proxy = "private.internal";
  await writeFile(settingsFile, JSON.stringify(settings));
  const routedClaude = await f.prepare("claude", "fixture-any", { baseEnv, homeDirectory: claude.env.CLAUDE_CONFIG_DIR,
    routeConnection: async () => "http://127.0.0.1:1234" });
  const settingsAfter = JSON.parse(await readFile(settingsFile, "utf8"));
  const nativeEnv = { ...routedClaude.env, ...settingsAfter.env };
  assert.equal(nativeEnv.NO_PROXY, "localhost,127.0.0.1,::1,private.internal");
  assert.equal(nativeEnv.no_proxy, nativeEnv.NO_PROXY);
  assert.equal(settingsAfter.env.HTTPS_PROXY, settings.env.HTTPS_PROXY);
  assert.doesNotMatch(JSON.stringify(settingsAfter), /private-proxy-password/);
  await ccsRoutingFixture(f);
  const routing = await f.prepare("codex", "ccs-routing:codex", { baseEnv, routeConnection: async value => { assert.deepEqual(value.proxyEnv, {}); return "http://127.0.0.1:1234/v1"; } });
  assert.equal(routing.channel.source, "ccs-routing");
});

test("Antigravity keeps native SOCKS support and rejects unsupported diagnostic transport before changing the home", async t => {
  const f = await fixture(t), db = new DatabaseSync(f.databasePath);
  db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO settings VALUES ('global_proxy_url', ?)").run("socks5h://127.0.0.1:1080"); db.close();
  f.save("agy-proxy", "agy", { env: { GEMINI_API_KEY: secret }, gateway: {} });
  const exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  const baseEnv = Object.fromEntries(Object.entries({ ...f.baseEnv, CLI_LINK_AGY_BIN: exe }).filter(([key]) => !/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)));
  const prepared = await f.prepare("antigravity", "agy-proxy", { baseEnv });
  assert.equal(prepared.env.HTTPS_PROXY, "socks5://127.0.0.1:1080"); assert.equal(prepared.env.NO_PROXY, undefined);
  let called = false;
  await assert.rejects(f.prepare("antigravity", "agy-proxy", { baseEnv, routeConnection: async () => { called = true; } }), { code: "network_proxy_unsupported" });
  assert.equal(called, false);
});
const claudeSettings = (model = "fixture-claude-model", baseUrl = "https://claude.example.invalid") => ({
  model: "opus", env: {
    ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: secret, ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: "fixture-small-model",
    CLAUDE_CODE_EFFORT_LEVEL: "high", UNSAFE_UNRELATED_ENV: secret,
  }, hooks: { Stop: [{ command: "do-not-copy" }] },
});

// Discovery must not inherit this machine's executable lookup paths or Bridge overrides.
// The isolation requirements below are unchanged: Desktop's CODEX_HOME/CODEX_BIN and the stale
// credentials still reach prepareCliChannel and still have to be refused or replaced.
const hermetic = () => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => key.toLowerCase() !== "path"
    && !/^KELIVO_BRIDGE_(?:CLI_HOME|CODEX_BIN|CLAUDE_BIN)$/i.test(key)));

async function fixture(t) {
  const temporaryRoot = os.tmpdir();
  const directory = await mkdtemp(path.join(temporaryRoot, "bridge-cli-channels-"));
  t.after(async () => {
    const relative = path.relative(temporaryRoot, directory);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    await rm(directory, { recursive: true, force: true });
  });
  const installationRoot = path.join(directory, "cli");
  const profile = path.join(directory, "profile");
  const databasePath = path.join(profile, ".cc-switch", "cc-switch.db");
  const desktop = path.join(profile, ".codex");
  const codexExe = path.join(installationRoot, nativeRelative);
  const claudeExe = path.join(directory, "native-claude.exe");
  await mkdir(path.dirname(databasePath), { recursive: true });
  await mkdir(path.dirname(codexExe), { recursive: true });
  await mkdir(desktop, { recursive: true });
  await writeFile(codexExe, "Synthetic native placeholder; never execute.");
  await writeFile(claudeExe, "Synthetic native placeholder; never execute.");
  await writeFile(path.join(desktop, "config.toml"), 'model = "desktop-unchanged"\n');
  const db = new DatabaseSync(databasePath);
  db.exec("CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, is_current INTEGER, PRIMARY KEY(id, app_type))");
  db.close();
  const save = (id, appType, settings, name = id, current = 0) => {
    const connection = new DatabaseSync(databasePath);
    try {
      connection.prepare("INSERT OR REPLACE INTO providers VALUES (?, ?, ?, ?, ?)")
        .run(id, name, appType, typeof settings === "string" ? settings : JSON.stringify(settings), current);
    } finally { connection.close(); }
  };
  save("fixture-any", "codex", codexSettings(), "Fixture Any", 0);
  save("fixture-other", "codex", codexSettings("other-codex-model", "https://other.example.invalid/v1"), "Fixture Other", 1);
  save("fixture-any", "claude", claudeSettings(), "Fixture Any", 1);
  const baseEnv = { ...hermetic(), USERPROFILE: profile, APPDATA: path.join(profile, "AppData", "Roaming"),
    CODEX_HOME: desktop, CODEX_BIN: path.join(desktop, "bundled-codex.exe"), CLAUDE_BIN: claudeExe,
    OPENAI_API_KEY: "old-openai-credential", ANTHROPIC_AUTH_TOKEN: "old-anthropic-credential",
    ANTHROPIC_BASE_URL: "https://old.example.invalid", CLAUDE_CODE_OAUTH_TOKEN: "old-oauth-credential",
    CLAUDE_CODE_USE_BEDROCK: "1", CLAUDECODE: "1", KELIVO_BRIDGE_CODEX_SANDBOX: "workspace-write", KELIVO_BRIDGE_MAGPIE_URL: "off" };
  const options = { installationRoot, databasePath, baseEnv };
  const prepare = (agentType, channelId, extra = {}) => prepareCliChannel({ ...options, agentType, channelId, ...extra });
  return { directory, installationRoot, databasePath, desktop, codexExe, claudeExe, baseEnv, options, save, prepare };
}

test("Codex live routing resolves a private connection without changing global or window configuration", async t => {
  const f = await fixture(t);
  const beforeDb = await readFile(f.databasePath), beforeDesktop = await readFile(path.join(f.desktop, "config.toml"));
  const route = await codexLiveChannel({ ...f.options, channelId: "fixture-other" });
  assert.equal(route.channel.id, "fixture-other");
  assert.equal(route.baseUrl, "https://other.example.invalid/v1");
  assert.equal(route.authorization, `Bearer ${secret}`);
  assert.doesNotMatch(JSON.stringify(route.channel), /private-synthetic|baseUrl|authorization/);
  for (const [channelId, code] of [["missing", "channel_unavailable"], ["magpie:codex", "magpie_restart_required"]])
    await assert.rejects(codexLiveChannel({ ...f.options, channelId }), { code });
  assert.deepEqual(await readFile(f.databasePath), beforeDb);
  assert.deepEqual(await readFile(path.join(f.desktop, "config.toml")), beforeDesktop);
});

async function ccsRoutingFixture(f, { codex = "proxy", claude = "proxy" } = {}) {
  const db = new DatabaseSync(f.databasePath);
  db.exec(`CREATE TABLE proxy_config (app_type TEXT, listen_address TEXT, listen_port INTEGER, auto_failover_enabled INTEGER);
    INSERT INTO proxy_config VALUES ('claude', '127.0.0.1', 15721, 0), ('codex', '127.0.0.1', 9999, 0);`);
  db.close();
  const stateFile = path.join(path.dirname(f.databasePath), "live-state.json");
  const state = { version: 1, apps: { codex: { mode: codex, proxy_route: "fixture-other" }, claude: { mode: claude, proxy_route: "fixture-any" } } };
  const save = () => writeFile(stateFile, JSON.stringify(state));
  await save();
  return { state, stateFile, save };
}

test("CCS model metadata reaches direct and routed isolated homes without changing Desktop or the CCS database", async t => {
  const f = await fixture(t), settings = codexSettings("fixture-model");
  const sourceConfig = parse(settings.config); sourceConfig.service_tier = "priority"; settings.config = stringify(sourceConfig);
  settings.apiFormat = "openai_responses";
  settings.modelCatalog = { models: [{ model: "fixture-model", contextWindow: 1000000, fast: true, lite: false }] };
  f.save("fixture-other", "codex", settings);
  const routing = await ccsRoutingFixture(f), beforeDb = await readFile(f.databasePath), beforeDesktop = await readFile(path.join(f.desktop, "config.toml"));
  const stateBefore = await readFile(routing.stateFile);
  const channels = await listCliChannels({ ...f.options, agentType: "codex", magpie: false });
  assert.doesNotMatch(JSON.stringify(channels), /modelCatalog|contextWindow|private-synthetic|PROXY_MANAGED/);
  let reads = 0;
  const codexCatalogReader = async input => {
    reads++; assert.deepEqual(input.catalog, settings.modelCatalog); assert.equal(input.format, "openai_responses");
    assert.equal(input.env.OPENAI_API_KEY, undefined);
    return buildCcsCodexCatalog({ ...input, bundledModels: [{ slug: "fixture-model", base_instructions: "Fixture only", context_window: 272000 }] });
  };
  for (const channelId of ["fixture-other", "ccs-routing:codex"]) {
    const prepared = await f.prepare("codex", channelId, { codexCatalogReader });
    const config = parse(await readFile(path.join(prepared.env.CODEX_HOME, "config.toml"), "utf8"));
    assert.equal(config.model_catalog_json, path.join(prepared.env.CODEX_HOME, "ccs-models.json"));
    assert.equal(config.service_tier, "priority");
    const catalog = JSON.parse(await readFile(config.model_catalog_json, "utf8"));
    assert.equal(catalog.models[0].context_window, 1000000); assert.equal(catalog.models[0].auto_compact_token_limit, 900000);
    assert.deepEqual(catalog.models[0].additional_speed_tiers, ["fast"]); assert.equal(catalog.models[0].use_responses_lite, false);
  }
  assert.equal(reads, 2);
  assert.deepEqual(await readFile(f.databasePath), beforeDb); assert.deepEqual(await readFile(routing.stateFile), stateBefore);
  assert.deepEqual(await readFile(path.join(f.desktop, "config.toml")), beforeDesktop);
});

test("a catalog preparation failure keeps the existing window configuration intact", async t => {
  const f = await fixture(t);
  const settings = codexSettings(); settings.modelCatalog = { models: [{ model: "custom" }] };
  f.save("fixture-other", "codex", settings);
  const initial = await f.prepare("codex", "fixture-other", { codexCatalogReader: async () => ({ models: [{ slug: "custom" }] }) });
  const target = path.join(initial.env.CODEX_HOME, "config.toml"), before = await readFile(target);
  assert.equal(parse(before.toString("utf8")).model_catalog_json, path.join(initial.env.CODEX_HOME, "ccs-models.json"));
  await assert.rejects(f.prepare("codex", "fixture-other", { codexCatalogReader: async () => { throw Object.assign(new Error("catalog unavailable"), { code: "codex_model_catalog_unavailable" }); } }), { code: "codex_model_catalog_unavailable" });
  assert.deepEqual(await readFile(target), before);
  f.save("fixture-other", "codex", codexSettings());
  const cleared = await f.prepare("codex", "fixture-other");
  const config = parse(await readFile(path.join(cleared.env.CODEX_HOME, "config.toml"), "utf8"));
  assert.equal(config.model_catalog_json, undefined);
});

test("CCS routing is an explicit read-only choice; inactive routing is visible and never replaces the current card", async t => {
  const f = await fixture(t);
  const routing = await ccsRoutingFixture(f, { claude: "direct" });
  const before = await readFile(f.databasePath), stateBefore = await readFile(routing.stateFile);
  const channels = await listCliChannels({ ...f.options, magpie: false });
  const route = channels.find(c => c.id === "ccs-routing:codex");
  assert.deepEqual(route, { id: "ccs-routing:codex", name: "CCS", agentType: "codex", host: "127.0.0.1:15721",
    model: "other-codex-model", protocol: "responses", isCurrent: false, source: "ccs-routing", available: true });
  assert.equal(channels.find(c => c.id === "ccs-routing:claude").available, false);
  assert.equal(channels.find(c => c.agentType === "codex" && c.isCurrent).id, "fixture-other");
  assert.ok(!channels.some(c => c.agentType === "antigravity" && c.source === "ccs-routing"));
  assert.doesNotMatch(JSON.stringify(channels), /PROXY_MANAGED|private-synthetic|AUTH_TOKEN|settings_config|base_url/);
  assert.deepEqual(await readFile(f.databasePath), before);
  assert.deepEqual(await readFile(routing.stateFile), stateBefore);
  await assert.rejects(f.prepare("claude", "ccs-routing:claude"), { code: "channel_unavailable" });
  assert.equal((await codexLiveChannel({ ...f.options, channelId: "fixture-other" })).baseUrl, "https://other.example.invalid/v1");
});

test("a CCS service-only route coexists with direct Desktop and CLI choices without taking over their configuration", async t => {
  const f = await fixture(t), routing = await ccsRoutingFixture(f, { codex: "direct", claude: "direct" });
  const db = new DatabaseSync(f.databasePath);
  db.exec("ALTER TABLE proxy_config ADD COLUMN proxy_enabled INTEGER DEFAULT 0; UPDATE proxy_config SET proxy_enabled = 1 WHERE app_type = 'claude'");
  db.close();
  const beforeDb = await readFile(f.databasePath), beforeState = await readFile(routing.stateFile);
  const desktopFile = path.join(f.desktop, "config.toml"), beforeDesktop = await readFile(desktopFile);
  const channels = await listCliChannels({ ...f.options, magpie: false });
  for (const app of ["codex", "claude"]) assert.equal(channels.find(c => c.id === `ccs-routing:${app}`).available, true);
  for (let i = 0; i < 2; i++) {
    const route = await codexLiveChannel({ ...f.options, channelId: "ccs-routing:codex" });
    assert.equal(route.baseUrl, "http://127.0.0.1:15721/v1");
    assert.equal(route.authorization, "Bearer PROXY_MANAGED");
  }
  assert.equal((await codexLiveChannel({ ...f.options, channelId: "fixture-other" })).baseUrl, "https://other.example.invalid/v1");
  assert.equal((await claudeLiveChannel({ ...f.options, channelId: "ccs-routing:claude" })).baseUrl, "http://127.0.0.1:15721");
  assert.deepEqual(await readFile(f.databasePath), beforeDb);
  assert.deepEqual(await readFile(routing.stateFile), beforeState);
  assert.deepEqual(await readFile(desktopFile), beforeDesktop);
  const stopped = new DatabaseSync(f.databasePath);
  stopped.exec("UPDATE proxy_config SET proxy_enabled = 0"); stopped.close();
  await assert.rejects(codexLiveChannel({ ...f.options, channelId: "ccs-routing:codex" }), { code: "channel_unavailable" });
  assert.equal((await codexLiveChannel({ ...f.options, channelId: "fixture-other" })).baseUrl, "https://other.example.invalid/v1");
});

test("managed CLI launches through CCS use its shared endpoint and placeholder, with no provider credential copied", async t => {
  const f = await fixture(t); await ccsRoutingFixture(f);
  const codex = await f.prepare("codex", "ccs-routing:codex");
  const config = parse(await readFile(path.join(codex.env.CODEX_HOME, "config.toml"), "utf8"));
  assert.equal(config.model_providers.ccs_channel.base_url, "http://127.0.0.1:15721/v1");
  assert.equal(config.model_providers.ccs_channel.supports_websockets, false);
  assert.equal(config.model_providers.ccs_channel.request_max_retries, 0);
  assert.equal(config.model, "other-codex-model");
  assert.equal(codex.env.CODEX_CLI_CHANNEL_KEY, "PROXY_MANAGED");
  const claude = await f.prepare("claude", "ccs-routing:claude");
  const settings = JSON.parse(await readFile(path.join(claude.env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:15721");
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, "PROXY_MANAGED");
  assert.equal(claude.env.ANTHROPIC_API_KEY, undefined);
  assert.doesNotMatch(JSON.stringify({ settings, config }), /private-synthetic|old-openai|old-anthropic/);
  assert.equal(await readFile(path.join(f.desktop, "config.toml"), "utf8"), 'model = "desktop-unchanged"\n');
});

test("CCS live selections follow address changes and refuse a stopped or unknown route without falling back to a direct card", async t => {
  const f = await fixture(t), routing = await ccsRoutingFixture(f);
  const options = { ...f.options, channelId: "ccs-routing:codex" };
  assert.equal((await codexLiveChannel(options)).authorization, "Bearer PROXY_MANAGED");
  const db = new DatabaseSync(f.databasePath);
  db.exec("UPDATE proxy_config SET listen_port = 15722 WHERE app_type = 'claude'"); db.close();
  assert.equal((await codexLiveChannel(options)).baseUrl, "http://127.0.0.1:15722/v1");
  assert.equal((await claudeLiveChannel({ ...f.options, channelId: "ccs-routing:claude" })).headers.authorization, "Bearer PROXY_MANAGED");
  routing.state.apps.codex.mode = "direct"; await routing.save();
  await assert.rejects(codexLiveChannel(options), { code: "channel_unavailable" });
  await writeFile(routing.stateFile, "{broken");
  await assert.rejects(codexLiveChannel(options), { code: "channel_unavailable" });
  assert.equal((await listCliChannels({ ...f.options, magpie: false })).find(c => c.id === options.channelId).available, false);
  assert.equal((await codexLiveChannel({ ...options, channelId: "fixture-other" })).baseUrl, "https://other.example.invalid/v1");
});

test("Claude hot-switching into CCS preserves window settings and can switch back to the direct card", async t => {
  const f = await fixture(t); await ccsRoutingFixture(f);
  const prepared = await f.prepare("claude", "fixture-any");
  const homeDirectory = prepared.env.CLAUDE_CONFIG_DIR, file = path.join(homeDirectory, "settings.json");
  const settings = { model: "keep-model", permissions: { defaultMode: "acceptEdits" }, hooks: { Stop: [] },
    env: { ANTHROPIC_API_KEY: "old-api-key", ANTHROPIC_MODEL: "keep-window-model" } };
  await writeFile(file, JSON.stringify(settings));
  await hotReloadClaudeChannel({ ...f.options, homeDirectory, channelId: "ccs-routing:claude" });
  const after = JSON.parse(await readFile(file, "utf8"));
  for (const key of ["model", "permissions", "hooks"]) assert.deepEqual(after[key], settings[key]);
  assert.equal(after.env.ANTHROPIC_MODEL, "keep-window-model");
  assert.equal(after.env.ANTHROPIC_API_KEY, "");
  assert.equal(after.env.ANTHROPIC_AUTH_TOKEN, "PROXY_MANAGED");
  await hotReloadClaudeChannel({ ...f.options, homeDirectory, channelId: "fixture-any" });
  assert.equal(JSON.parse(await readFile(file, "utf8")).env.ANTHROPIC_BASE_URL, "https://claude.example.invalid/");
});

test("CCS routes can use managed official credentials and reject an empty candidate set", async t => {
  const f = await fixture(t), routing = await ccsRoutingFixture(f);
  f.save("codex-official", "codex", { auth: {}, config: 'model = "official-model"\n' });
  routing.state.apps.codex.proxy_route = "codex-official"; await routing.save();
  const route = await codexLiveChannel({ ...f.options, channelId: "ccs-routing:codex" });
  assert.equal(route.authorization, "Bearer PROXY_MANAGED");
  assert.equal(route.channel.model, "official-model");
  routing.state.apps.codex.stack = { enabled: true, members: [] }; await routing.save();
  await assert.rejects(codexLiveChannel({ ...f.options, channelId: "ccs-routing:codex" }), { code: "channel_unavailable" });
});

test("catalog exposes current CCS metadata while an explicit channel still takes priority and never writes CCS", async (t) => {
  const item = await fixture(t);
  item.save("broken-json", "codex", "invalid private-synthetic-channel-key");
  item.save("missing-auth", "codex", { ...codexSettings(), auth: {} });
  item.save("official-oauth", "claude", { env: {} });
  const wrongWire = codexSettings();
  const config = parse(wrongWire.config);
  config.model_providers.fixture.wire_api = "chat";
  wrongWire.config = stringify(config);
  item.save("chat-protocol", "codex", wrongWire);
  item.save("url-auth", "codex", codexSettings("model", "https://name:password@private.example.invalid/v1"));
  item.save("url-query", "claude", claudeSettings("model", "https://private.example.invalid/?key=hidden"));
  item.save("remote-http", "claude", claudeSettings("model", "http://private.example.invalid"));
  item.save("local-proxy", "codex", codexSettings("proxy-model", "http://127.0.0.1:8317/v1"));
  const before = await readFile(item.databasePath);
  const channels = await listCliChannels({ databasePath: item.databasePath, magpie: false });
  assert.equal(channels.length, 5);
  for (const channel of channels.filter(item => !item.source)) assert.deepEqual(Object.keys(channel), ["id", "name", "agentType", "host", "model", "protocol", "isCurrent"]);
  assert.equal(channels.find(channel => channel.agentType === "codex" && channel.id === "fixture-other").isCurrent, true);
  assert.equal(channels.find(channel => channel.agentType === "codex" && channel.id === "fixture-any").isCurrent, false);
  assert.equal(channels.find(channel => channel.agentType === "claude").isCurrent, true);
  assert.doesNotMatch(JSON.stringify(channels), /private-synthetic|AUTH|API_KEY|is_current|settings|base_url/);
  assert.equal(channels.find((channel) => channel.id === "local-proxy").host, "127.0.0.1:8317");
  assert.deepEqual((await listCliChannels({ agentType: "claude", databasePath: item.databasePath, magpie: false })).map((channel) => channel.protocol), ["messages"]);
  assert.deepEqual(await readFile(item.databasePath), before);
  const selected = await item.prepare("codex", "fixture-any");
  assert.equal(selected.channel.host, "codex.example.invalid");
  assert.equal(selected.channel.id, "fixture-any");
});

test("only an isolated Codex window's explicit plugin choice survives reopen and channel changes", async t => {
  const item = await fixture(t);
  const desktop = path.join(item.desktop, "config.toml");
  const before = await readFile(desktop);
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "plugin-window");
  const file = path.join(homeDirectory, "config.toml");
  const tables = { plugins: { "demo@local": { enabled: true } }, marketplaces: { local: { source: "fixture" } } };
  await item.prepare("codex", "fixture-any", { homeDirectory });
  assert.equal(parse(await readFile(file, "utf8")).features.plugins, false);
  for (const plugins of [true, false]) {
    const saved = { features: { plugins }, ...tables };
    await writeFile(file, stringify(saved));
    for (const channel of ["fixture-any", "fixture-other"]) {
      await item.prepare("codex", channel, { homeDirectory });
      const result = parse(await readFile(file, "utf8"));
      for (const [key, value] of Object.entries(saved)) assert.deepEqual(result[key], value);
    }
  }
  const invalid = stringify({ features: { plugins: "yes" } });
  await writeFile(file, invalid);
  await assert.rejects(item.prepare("codex", "fixture-any", { homeDirectory }), { code: "invalid_cli_configuration" });
  assert.equal(await readFile(file, "utf8"), invalid);
  assert.deepEqual(await readFile(desktop), before);
});

test("Codex refresh retains this window's saved startup choices and all supported approval modes", async t => {
  const item = await fixture(t);
  const own = path.join(item.installationRoot, "homes", "terminals", "fixture-window");
  await mkdir(own, { recursive: true });
  for (const approval_policy of ["untrusted", "on-failure"]) {
    const saved = { windows: { sandbox: "unelevated" }, windows_wsl_setup_acknowledged: true,
      notice: { hide_full_access_warning: true }, sandbox_mode: "read-only", approval_policy,
      projects: { "C:/fixture": { trust_level: "trusted" } } };
    await writeFile(path.join(own, "config.toml"), stringify(saved));
    const prepared = await item.prepare("codex", "fixture-any", { homeDirectory: own });
    assert.equal(prepared.windowsSandbox, "unelevated");
    const result = parse(await readFile(path.join(own, "config.toml"), "utf8"));
    for (const [key, value] of Object.entries(saved)) assert.deepEqual(result[key], value, key);
  }
  const legacy = path.join(item.installationRoot, "homes", "fixture-any");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "config.toml"), stringify({ projects: { global: { trust_level: "trusted" } }, windows_wsl_setup_acknowledged: true, notice: { hide_full_access_warning: true } }));
  const fresh = path.join(item.installationRoot, "homes", "terminals", "another-window");
  await item.prepare("codex", "fixture-any", { homeDirectory: fresh });
  const config = parse(await readFile(path.join(fresh, "config.toml"), "utf8"));
  assert.equal(config.projects, undefined); assert.equal(config.notice, undefined); assert.equal(config.windows_wsl_setup_acknowledged, undefined);
});

test("Codex reports the Windows sandbox from the same home used to prepare the launch", async context => {
  const item = await fixture(context);
  const legacy = path.join(item.installationRoot, "homes", "fixture-any");
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "isolated");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "config.toml"), stringify({ windows: { sandbox: "elevated" } }));
  const prepare = () => item.prepare("codex", "fixture-any", { homeDirectory });
  assert.equal((await prepare()).windowsSandbox, "elevated");
  const config = path.join(homeDirectory, "config.toml");
  await writeFile(config, 'sandbox_mode = "read-only"\n');
  assert.equal((await prepare()).windowsSandbox, undefined);
  assert.equal(parse(await readFile(config, "utf8")).windows, undefined);
});

test("Codex preserves local access while refreshing only selected connection and model settings", async (t) => {
  const item = await fixture(t);
  const home = path.join(item.installationRoot, "homes", "fixture-any");
  await mkdir(home, { recursive: true });
  const projects = { [path.join(item.directory, "trusted")]: { trust_level: "trusted" } };
  await writeFile(path.join(home, "config.toml"), stringify({ windows: { sandbox: "unelevated" },
    sandbox_mode: "read-only", approval_policy: "on-request", projects }));
  const databaseBefore = await readFile(item.databasePath);
  const desktopBefore = await readFile(path.join(item.desktop, "config.toml"));
  const environmentBefore = { ...item.baseEnv };
  const prepared = await item.prepare("codex", "fixture-any");
  assert.equal(prepared.env.CODEX_HOME, home);
  assert.equal(prepared.executable, item.codexExe);
  assert.equal(prepared.env.CODEX_CLI_CHANNEL_KEY, secret);
  assert.equal(prepared.env.KELIVO_BRIDGE_CODEX_SANDBOX, "read-only");
  assert.equal(prepared.sandboxMode, "read-only");
  assert.equal(prepared.approvalPolicy, "on-request");
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDECODE", "CLAUDE_BIN"]) assert.equal(prepared.env[key], undefined);
  const text = await readFile(path.join(home, "config.toml"), "utf8");
  const config = parse(text);
  assert.deepEqual(config.projects, projects);
  assert.deepEqual(config.windows, { sandbox: "unelevated" });
  assert.equal(config.model, "fixture-codex-model");
  assert.equal(config.model_reasoning_effort, "high");
  assert.equal(config.model_providers.ccs_channel.request_max_retries, 0);
  assert.equal(config.model_providers.ccs_channel.stream_max_retries, 0);
  assert.doesNotMatch(text, /private-synthetic|forbidden_desktop|OPENAI_API_KEY/);
  assert.deepEqual(item.baseEnv, environmentBefore);
  assert.deepEqual(await readFile(item.databasePath), databaseBefore);
  assert.deepEqual(await readFile(path.join(item.desktop, "config.toml")), desktopBefore);
});

test("each native window gets an independent home and only inherits the old channel's permission choices", async (t) => {
  const item = await fixture(t);
  const legacy = path.join(item.installationRoot, "homes", "fixture-any");
  await mkdir(legacy, { recursive: true });
  const previous = stringify({ windows: { sandbox: "elevated" }, sandbox_mode: "danger-full-access", approval_policy: "never",
    features: { plugins: true }, plugins: { demo: { enabled: true } }, marketplaces: { local: { source: "fixture" } },
    projects: { [item.directory]: { trust_level: "trusted" } }, mcp_servers: { private_server: { command: "do-not-copy" } } });
  await writeFile(path.join(legacy, "config.toml"), previous);
  await writeFile(path.join(legacy, "auth.json"), JSON.stringify({ key: secret }));
  await writeFile(path.join(legacy, "history.jsonl"), "private history\n");
  const firstHome = path.join(item.installationRoot, "homes", "terminals", "first-window");
  const secondHome = path.join(item.installationRoot, "homes", "terminals", "second-window");
  const first = await item.prepare("codex", "fixture-any", { homeDirectory: firstHome });
  const second = await item.prepare("codex", "fixture-other", { homeDirectory: secondHome });
  assert.notEqual(first.env.CODEX_HOME, second.env.CODEX_HOME);
  assert.equal(first.sandboxMode, "danger-full-access");
  assert.equal(second.sandboxMode, null);
  assert.equal(second.env.KELIVO_BRIDGE_CODEX_SANDBOX, undefined);
  let config = parse(await readFile(path.join(firstHome, "config.toml"), "utf8"));
  assert.equal(config.features.plugins, false);
  assert.equal(config.plugins, undefined);
  assert.equal(config.marketplaces, undefined);
  assert.deepEqual(config.windows, { sandbox: "elevated" });
  assert.equal(config.projects, undefined);
  assert.equal(config.mcp_servers, undefined);
  assert.deepEqual(await readdir(firstHome), ["config.toml"]);
  const ownProjects = { [firstHome]: { trust_level: "trusted" } };
  await writeFile(path.join(firstHome, "config.toml"), stringify({ sandbox_mode: "workspace-write", approval_policy: "never", projects: ownProjects }));
  const refreshed = await item.prepare("codex", "fixture-other", { homeDirectory: firstHome });
  assert.equal(refreshed.sandboxMode, "workspace-write");
  config = parse(await readFile(path.join(firstHome, "config.toml"), "utf8"));
  assert.deepEqual(config.projects, ownProjects);
  assert.equal(config.model, "other-codex-model");
  assert.equal(config.windows, undefined);
  assert.equal(await readFile(path.join(legacy, "config.toml"), "utf8"), previous);
  assert.equal(second.channel.model, "other-codex-model");
});

test("fresh homes are reclaimed independently after use and channel preparation errors", async context => {
  const item = await fixture(context);
  const workers = path.join(item.installationRoot, "homes", "workers");
  const original = await item.prepare("codex", "fixture-any");
  assert.equal(original.releaseWorkerHome, undefined);
  const existing = path.join(workers, "prior");
  await mkdir(existing, { recursive: true });
  await writeFile(path.join(existing, "keep"), "existing");
  const [codex, claude] = await Promise.all(["codex", "claude"].map(agentType => item.prepare(agentType, "fixture-any", { freshHome: true })));
  const created = codex.env.CODEX_HOME;
  await mkdir(path.join(created, "tmp", "arg0"), { recursive: true });
  await writeFile(path.join(created, "tmp", "arg0", "launch"), "fixture");
  codex.env.CODEX_HOME = existing;
  assert.equal(await codex.releaseWorkerHome(), true);
  await assert.rejects(readdir(created), { code: "ENOENT" });
  assert.ok((await readdir(claude.env.CLAUDE_CONFIG_DIR)).includes("settings.json"));
  assert.equal(await claude.releaseWorkerHome(), true);
  await assert.rejects(item.prepare("codex", "fixture-any", { freshHome: true, codexCatalogReader: async () => { throw new Error("catalog error"); } }), /catalog error/);
  assert.deepEqual(await readdir(workers), ["prior"]);
  assert.equal(await readFile(path.join(existing, "keep"), "utf8"), "existing");
  assert.ok((await readdir(original.env.CODEX_HOME)).includes("config.toml"));
});

test("worker cleanup leaves replaced directories, linked data and native transcripts untouched", async context => {
  const item = await fixture(context);
  const prepare = () => item.prepare("codex", "fixture-any", { freshHome: true });
  const changed = await prepare();
  const home = changed.env.CODEX_HOME;
  await rename(home, home + "-saved");
  await mkdir(home);
  await writeFile(path.join(home, "unrelated"), "replacement");
  assert.equal(await changed.releaseWorkerHome(), false);
  assert.equal(await readFile(path.join(home, "unrelated"), "utf8"), "replacement");
  const linked = await prepare();
  await symlink(home, path.join(linked.env.CODEX_HOME, "junction"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(await linked.releaseWorkerHome(), false);
  const shared = await prepare();
  await link(path.join(home, "unrelated"), path.join(shared.env.CODEX_HOME, "shared"));
  assert.equal(await shared.releaseWorkerHome(), false);
  assert.equal(await readFile(path.join(home, "unrelated"), "utf8"), "replacement");
  const history = await prepare();
  const file = path.join(history.env.CODEX_HOME, "history.jsonl");
  await writeFile(file, "{}");
  assert.equal(await history.releaseWorkerHome(), false);
  assert.equal(await readFile(file, "utf8"), "{}");
});

test("a linked worker parent is rejected before any worker files are created", async context => {
  const item = await fixture(context);
  const homes = path.join(item.installationRoot, "homes");
  const outside = path.join(item.directory, "other");
  await mkdir(outside);
  await mkdir(homes, { recursive: true });
  await symlink(outside, path.join(homes, "workers"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(item.prepare("codex", "fixture-any", { freshHome: true }), { code: "invalid_cli_configuration" });
  assert.deepEqual(await readdir(outside), []);
});

test("fresh worker homes keep endpoint, model, credential and permissions frozen when the legacy launcher refreshes", async (t) => {
  const item = await fixture(t);
  const legacy = path.join(item.installationRoot, "homes", "fixture-any");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "config.toml"), stringify({ windows: { sandbox: "unelevated" },
    sandbox_mode: "read-only", approval_policy: "on-request", projects: { [item.desktop]: { trust_level: "trusted" } } }));
  await writeFile(path.join(legacy, "auth.json"), JSON.stringify({ key: secret }));
  const first = await item.prepare("codex", "fixture-any", { freshHome: true });
  const firstPath = path.join(first.env.CODEX_HOME, "config.toml");
  const firstBefore = await readFile(firstPath, "utf8");
  const replacement = codexSettings("replacement-model", "https://replacement.example.invalid/v1");
  replacement.auth.OPENAI_API_KEY = "replacement-synthetic-key";
  item.save("fixture-any", "codex", replacement);
  await writeFile(path.join(legacy, "config.toml"), stringify({ sandbox_mode: "workspace-write", approval_policy: "never" }));
  await item.prepare("codex", "fixture-any");
  const second = await item.prepare("codex", "fixture-any", { freshHome: true });
  assert.notEqual(first.env.CODEX_HOME, second.env.CODEX_HOME);
  assert.notEqual(first.env.CODEX_HOME, legacy);
  assert.equal(path.dirname(first.env.CODEX_HOME), path.join(item.installationRoot, "homes", "workers"));
  assert.equal(await readFile(firstPath, "utf8"), firstBefore);
  const retained = parse(firstBefore);
  assert.equal(retained.features.plugins, false);
  assert.equal(retained.model_providers.ccs_channel.base_url, "https://codex.example.invalid/v1");
  assert.equal(retained.model, "fixture-codex-model");
  assert.equal(retained.sandbox_mode, "read-only");
  assert.equal(retained.approval_policy, "on-request");
  assert.deepEqual(retained.windows, { sandbox: "unelevated" });
  assert.equal(retained.projects, undefined);
  assert.deepEqual(await readdir(first.env.CODEX_HOME), ["config.toml"]);
  assert.equal(first.env.CODEX_CLI_CHANNEL_KEY, secret);
  assert.equal(first.channel.host, "codex.example.invalid");
  assert.equal(second.env.CODEX_CLI_CHANNEL_KEY, "replacement-synthetic-key");
  assert.equal(second.channel.host, "replacement.example.invalid");
  assert.equal(second.channel.model, "replacement-model");
  assert.equal(second.sandboxMode, "workspace-write");
  await assert.rejects(item.prepare("codex", "fixture-any", { freshHome: true, homeDirectory: first.env.CODEX_HOME }),
    (error) => error instanceof CliChannelError && error.code === "invalid_cli_configuration");
});

test("Claude channels use a separate config directory and only selected connection and model environment", async (t) => {
  const item = await fixture(t);
  const legacy = path.join(item.installationRoot, "homes", "claude", "fixture-any");
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, "settings.json"), JSON.stringify({
    permissions: { defaultMode: "acceptEdits", allow: ["Bash(*)"], additionalDirectories: [item.desktop] },
    hooks: { Stop: [{ command: "do-not-copy" }] }, env: { PRIVATE_SETTING: secret },
  }));
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "claude-window");
  const databaseBefore = await readFile(item.databasePath);
  const prepared = await item.prepare("claude", "fixture-any", { homeDirectory });
  assert.equal(prepared.executable, item.claudeExe);
  assert.equal(prepared.env.CLAUDE_CONFIG_DIR, homeDirectory);
  assert.equal(prepared.env.ANTHROPIC_AUTH_TOKEN, secret);
  assert.equal(prepared.env.ANTHROPIC_BASE_URL, "https://claude.example.invalid/");
  assert.equal(prepared.env.ANTHROPIC_MODEL, "fixture-claude-model");
  assert.equal(prepared.env.CLAUDE_CODE_SUBAGENT_MODEL, "fixture-small-model");
  assert.equal(prepared.env.CLAUDE_CODE_EFFORT_LEVEL, "high");
  for (const key of ["CODEX_HOME", "CODEX_BIN", "CODEX_CLI_CHANNEL_KEY", "KELIVO_BRIDGE_CODEX_SANDBOX", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDECODE", "UNSAFE_UNRELATED_ENV"]) assert.equal(prepared.env[key], undefined);
  const connection = { ANTHROPIC_BASE_URL: "https://claude.example.invalid/", ANTHROPIC_AUTH_TOKEN: secret };
  assert.deepEqual(JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8")),
    { permissions: { defaultMode: "acceptEdits" }, env: connection });
  const own = JSON.stringify({ permissions: { defaultMode: "plan", deny: ["Bash(*)"] }, ownSetting: true });
  await writeFile(path.join(homeDirectory, "settings.json"), own);
  await item.prepare("claude", "fixture-any", { homeDirectory });
  assert.deepEqual(JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8")), { ...JSON.parse(own), env: connection });
  assert.equal(prepared.channel.model, "fixture-claude-model");
  assert.equal(prepared.channel.protocol, "messages");
  assert.deepEqual(await readFile(item.databasePath), databaseBefore);
});

test("native compaction overrides and disable switches survive channel isolation without copying credentials", async (t) => {
  const item = await fixture(t);
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "compact-window");
  await mkdir(homeDirectory, { recursive: true });
  await writeFile(path.join(homeDirectory, "settings.json"), JSON.stringify({ autoCompactEnabled: false, autoCompactWindow: 250000 }));
  const before = await readFile(item.databasePath);
  const prepared = await item.prepare("claude", "fixture-any", { homeDirectory,
    baseEnv: { ...item.baseEnv, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000", DISABLE_COMPACT: "1", DISABLE_AUTO_COMPACT: "1" } });
  assert.equal(prepared.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "300000");
  assert.equal(prepared.env.DISABLE_COMPACT, "1");
  assert.equal(prepared.env.DISABLE_AUTO_COMPACT, "1");
  assert.equal(prepared.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  const settings = JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8"));
  assert.equal(settings.autoCompactEnabled, false);
  assert.equal(settings.autoCompactWindow, 250000);
  assert.deepEqual(await readFile(item.databasePath), before);
});

test("Codex keeps the selected channel's compaction threshold and counting scope together", async (t) => {
  const item = await fixture(t);
  const selected = codexSettings();
  selected.config = stringify({ ...parse(selected.config), model_context_window: 1000000,
    model_auto_compact_token_limit: 300000, model_auto_compact_token_limit_scope: "body_after_prefix" });
  item.save("fixture-any", "codex", selected);
  const prepared = await item.prepare("codex", "fixture-any");
  const config = parse(await readFile(path.join(prepared.env.CODEX_HOME, "config.toml"), "utf8"));
  assert.equal(config.model_context_window, 1000000);
  assert.equal(config.model_auto_compact_token_limit, 300000);
  assert.equal(config.model_auto_compact_token_limit_scope, "body_after_prefix");
});

test("a Codex diagnostic route gets no credential and changes only this window's provider endpoint and transport", async t => {
  const item = await fixture(t), seen = [];
  const beforeDatabase = await readFile(item.databasePath), beforeDesktop = await readFile(path.join(item.desktop, "config.toml"));
  const endpoint = "http://127.0.0.1:12345/" + "a".repeat(64) + "/v1";
  const prepared = await item.prepare("codex", "fixture-any", { routeConnection: async value => { seen.push(value); return endpoint; } });
  assert.equal(seen.length, 1); assert.equal(seen[0].baseUrl, "https://codex.example.invalid/v1");
  assert.doesNotMatch(JSON.stringify(seen), /private-synthetic|auth|key|settings_config/i);
  const config = parse(await readFile(path.join(prepared.env.CODEX_HOME, "config.toml"), "utf8"));
  assert.equal(config.model_providers.ccs_channel.base_url, endpoint); assert.equal(config.model_providers.ccs_channel.supports_websockets, false);
  assert.equal(config.model_reasoning_effort, "high"); assert.equal(prepared.env.CODEX_CLI_CHANNEL_KEY, secret);
  assert.deepEqual(await readFile(item.databasePath), beforeDatabase);
  assert.deepEqual(await readFile(path.join(item.desktop, "config.toml")), beforeDesktop);
});

test("Messages and Gemini diagnostics change only the isolated endpoint; callback and catalog contain no credential", async t => {
  const f = await fixture(t), seen = [], before = await readFile(f.databasePath);
  const endpoint = "http://127.0.0.1:12345/" + "c".repeat(64);
  const cc = await f.prepare("claude", "fixture-any", { routeConnection: async value => { seen.push(value); return endpoint; } });
  assert.equal(cc.env.ANTHROPIC_BASE_URL, endpoint); assert.equal(cc.env.ANTHROPIC_AUTH_TOKEN, secret);
  const settings = JSON.parse(await readFile(path.join(cc.env.CLAUDE_CONFIG_DIR, "settings.json"), "utf8"));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, endpoint); assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, secret);
  assert.equal(seen[0].channel.protocol, "messages");
  const live = await claudeLiveChannel({ ...f.options, channelId: "fixture-any" });
  assert.equal(live.headers.authorization, "Bearer " + secret); assert.equal(live.baseUrl, "https://claude.example.invalid/");
  assert.deepEqual(await readFile(f.databasePath), before);
  f.save("agy-diag", "agy", { env: { GOOGLE_GEMINI_BASE_URL: "https://gemini.example.invalid", GEMINI_API_KEY: secret } });
  const saved = await readFile(f.databasePath), exe = path.join(f.directory, "agy.exe"); await writeFile(exe, "fixture only");
  const agy = await f.prepare("antigravity", "agy-diag", { baseEnv: { ...f.baseEnv, CLI_LINK_AGY_BIN: exe },
    routeConnection: async value => { seen.push(value); return endpoint; } });
  assert.equal(agy.env.GOOGLE_GEMINI_BASE_URL, endpoint); assert.equal(agy.env.GEMINI_API_KEY, secret);
  assert.equal(seen[1].channel.protocol, "gemini"); assert.doesNotMatch(JSON.stringify(seen), /private-synthetic|AUTH_TOKEN|API_KEY/);
  assert.deepEqual(await readFile(f.databasePath), saved);
});

test("Claude live routing replaces both auth methods without changing the model, permissions, hooks or another window", async (t) => {
  const item = await fixture(t);
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "live-window");
  const otherHome = path.join(item.installationRoot, "homes", "terminals", "other-window");
  await item.prepare("claude", "fixture-any", { homeDirectory });
  await item.prepare("claude", "fixture-any", { homeDirectory: otherHome });
  const otherBefore = await readFile(path.join(otherHome, "settings.json"));
  const settings = { permissions: { defaultMode: "bypassPermissions", deny: ["Bash(rm:*)"] },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "synthetic-check" }] }] },
    model: "keep-this-model", env: { KEEP_LOCAL: "yes", ANTHROPIC_MODEL: "keep-env-model",
      ANTHROPIC_AUTH_TOKEN: "old-token", ANTHROPIC_API_KEY: "old-api-key" } };
  await writeFile(path.join(homeDirectory, "settings.json"), JSON.stringify(settings));
  item.save("live-target", "claude", { env: { ANTHROPIC_BASE_URL: "https://target.example.invalid",
    ANTHROPIC_API_KEY: "new-synthetic-api-key", ANTHROPIC_MODEL: "unused-new-default" } });
  const databaseBefore = await readFile(item.databasePath);
  const result = await hotReloadClaudeChannel({ ...item.options, channelId: "live-target", homeDirectory });
  const changed = JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8"));
  assert.deepEqual(changed, { ...settings, env: { ...settings.env, ANTHROPIC_BASE_URL: "https://target.example.invalid/",
    ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_API_KEY: "new-synthetic-api-key" } });
  assert.deepEqual(await readFile(path.join(otherHome, "settings.json")), otherBefore);
  assert.deepEqual(await readFile(item.databasePath), databaseBefore);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-api-key|old-token|AUTH_TOKEN|API_KEY/);
  assert.equal(result.id, "live-target");
  // The next launch must replace the hot override, not silently keep sending to live-target.
  await item.prepare("claude", "fixture-any", { homeDirectory });
  const next = JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8"));
  assert.equal(next.env.ANTHROPIC_BASE_URL, "https://claude.example.invalid/");
  assert.equal(next.env.ANTHROPIC_AUTH_TOKEN, secret);
  assert.equal(next.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(next.env.ANTHROPIC_MODEL, "keep-env-model");
  assert.deepEqual(next.hooks, settings.hooks);
});

test("live routing rejects an invalid, missing or unowned Claude home without overwriting it", async (t) => {
  const item = await fixture(t);
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "bad-window");
  await mkdir(homeDirectory, { recursive: true });
  const file = path.join(homeDirectory, "settings.json");
  const invalid = JSON.stringify({ env: ["private-synthetic-channel-key"], hooks: { Stop: [] } });
  await writeFile(file, invalid);
  await assert.rejects(hotReloadClaudeChannel({ ...item.options, channelId: "fixture-any", homeDirectory }),
    { code: "invalid_cli_configuration" });
  assert.equal(await readFile(file, "utf8"), invalid);
  await assert.rejects(hotReloadClaudeChannel({ ...item.options, channelId: "missing", homeDirectory }), { code: "channel_unavailable" });
  await assert.rejects(hotReloadClaudeChannel({ ...item.options, channelId: "fixture-any" }), { code: "invalid_cli_configuration" });
  await assert.rejects(hotReloadClaudeChannel({ ...item.options, channelId: "fixture-any", homeDirectory: item.desktop }),
    { code: "invalid_cli_configuration" });
  assert.deepEqual((await readdir(homeDirectory)), ["settings.json"]);
});

test("Unicode channel IDs are stable and cannot escape their CLI home", async (t) => {
  const item = await fixture(t);
  const channelId = "../中文渠道/..";
  item.save(channelId, "claude", claudeSettings(), "Unicode channel");
  const first = await item.prepare("claude", channelId);
  const second = await item.prepare("claude", channelId);
  assert.equal(first.env.CLAUDE_CONFIG_DIR, second.env.CLAUDE_CONFIG_DIR);
  assert.equal(first.channel.id, channelId);
  const relative = path.relative(path.join(item.installationRoot, "homes", "claude"), first.env.CLAUDE_CONFIG_DIR);
  assert.match(relative, /^_encoded[\\/][a-f0-9]{64}$/);
  const escaped = path.join(item.directory, "outside-cli-homes");
  await assert.rejects(item.prepare("codex", "fixture-any", { homeDirectory: escaped }), (error) => error instanceof CliChannelError && error.code === "invalid_cli_configuration");
  await assert.rejects(item.prepare("codex", "fixture-any", { homeDirectory: item.desktop }), /inside the CLI homes/);
});

test("configuration failures are safe and do not overwrite an existing local config", async (t) => {
  const item = await fixture(t);
  const home = path.join(item.installationRoot, "homes", "fixture-any");
  await mkdir(home, { recursive: true });
  const invalid = 'sandbox_mode = "private-synthetic-channel-key"\n';
  await writeFile(path.join(home, "config.toml"), invalid);
  await assert.rejects(item.prepare("codex", "fixture-any"), (error) => {
    assert.equal(error.code, "invalid_cli_configuration");
    assert.doesNotMatch(error.message, /private-synthetic/);
    return true;
  });
  assert.equal(await readFile(path.join(home, "config.toml"), "utf8"), invalid);
  await assert.rejects(item.prepare("codex", "missing"), (error) => error.code === "channel_unavailable");
  await assert.rejects(listCliChannels({ databasePath: path.join(item.directory, "missing.db"), magpie: false }), (error) => {
    assert.equal(error.code, "channel_catalog_unavailable");
    assert.doesNotMatch(error.message, /private-synthetic|missing.db/);
    return true;
  });
  await assert.rejects(listCliChannels({ agentType: "unknown", databasePath: item.databasePath }), (error) => error.code === "invalid_cli_configuration");
  await rm(item.codexExe);
  await writeFile(item.baseEnv.CODEX_BIN, "Synthetic Desktop bundled executable; never select.");
  await assert.rejects(item.prepare("codex", "fixture-any"), (error) => error.code === "executable_missing");
  assert.equal(await readFile(path.join(home, "config.toml"), "utf8"), invalid);
});

test("the CLI installation root can be configured without changing Desktop or the selected provider", async (t) => {
  const item = await fixture(t);
  const prepared = await prepareCliChannel({ agentType: "codex", channelId: "fixture-any", databasePath: item.databasePath,
    baseEnv: { ...item.baseEnv, KELIVO_BRIDGE_CLI_HOME: item.installationRoot } });
  assert.equal(prepared.executable, item.codexExe);
  assert.equal(prepared.env.CODEX_HOME, path.join(item.installationRoot, "homes", "fixture-any"));
  assert.equal(prepared.sandboxMode, null);
  assert.equal(prepared.approvalPolicy, null);
});

test("an unconfigured installation stores its homes under the current user's profile", async (t) => {
  const item = await fixture(t);
  const profile = path.join(item.directory, "unconfigured-profile");
  const root = path.join(profile, ".agent-bridge", "cli");
  const native = path.join(root, nativeRelative);
  await mkdir(path.dirname(native), { recursive: true });
  await writeFile(native, "Synthetic native placeholder; never execute.");
  const prepared = await prepareCliChannel({ agentType: "codex", channelId: "fixture-any", databasePath: item.databasePath,
    baseEnv: { ...item.baseEnv, USERPROFILE: profile } });
  assert.equal(prepared.executable, native);
  assert.equal(prepared.env.CODEX_HOME, path.join(root, "homes", "fixture-any"));
  assert.doesNotMatch(prepared.env.CODEX_HOME, /AI_Tools/);
});

test("a Bridge override selects the native executable while Desktop's inherited CODEX_BIN stays refused", async (t) => {
  const item = await fixture(t);
  const override = path.join(item.directory, "explicit native", "codex.exe");
  await mkdir(path.dirname(override), { recursive: true });
  await writeFile(override, "Synthetic native placeholder; never execute.");
  await writeFile(item.baseEnv.CODEX_BIN, "Synthetic Desktop bundled executable; never select.");
  const prepared = await item.prepare("codex", "fixture-any", { baseEnv: { ...item.baseEnv, KELIVO_BRIDGE_CODEX_BIN: override } });
  assert.equal(prepared.executable, override);
  // Without an override the installed native executable wins over the inherited variable.
  assert.equal((await item.prepare("codex", "fixture-any")).executable, item.codexExe);
  await rm(item.codexExe);
  // Desktop's own directory on PATH must not bring its bundled executable back.
  const desktopOnPath = { ...item.baseEnv, PATH: [path.dirname(item.baseEnv.CODEX_BIN), path.join(item.directory, "missing")].join(path.delimiter) };
  await assert.rejects(item.prepare("codex", "fixture-any", { baseEnv: desktopOnPath }), (error) => {
    assert.equal(error.code, "executable_missing");
    assert.doesNotMatch(error.message, /private-synthetic|bundled-codex|old-openai-credential/);
    assert.doesNotMatch(error.message, new RegExp(item.directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"));
    return true;
  });
  const renamed = path.join(path.dirname(item.baseEnv.CODEX_BIN), "codex.exe");
  await writeFile(renamed, "Synthetic native placeholder; never execute.");
  assert.equal((await item.prepare("codex", "fixture-any", { baseEnv: desktopOnPath })).executable, renamed);
});

test("a Bridge Claude override outranks a valid inherited CLAUDE_BIN", async (t) => {
  const item = await fixture(t);
  const override = path.join(item.directory, "explicit-claude.exe");
  await writeFile(override, "Synthetic native placeholder; never execute.");
  assert.equal((await item.prepare("claude", "fixture-any")).executable, item.claudeExe);
  const prepared = await item.prepare("claude", "fixture-any", { baseEnv: { ...item.baseEnv, KELIVO_BRIDGE_CLAUDE_BIN: override } });
  assert.equal(prepared.executable, override);
  assert.equal(prepared.env.CLAUDE_BIN, override);
  await rm(item.claudeExe);
  await assert.rejects(item.prepare("claude", "fixture-any"), (error) => {
    assert.equal(error.code, "executable_missing");
    assert.doesNotMatch(error.message, /private-synthetic|old-anthropic-credential|native-claude/);
    return true;
  });
});

test("an explicit Claude effort preference strips channel and saved CLAUDE_CODE_EFFORT_LEVEL overrides", async (t) => {
  const item = await fixture(t);
  const homeDirectory = path.join(item.installationRoot, "homes", "terminals", "claude-effort-override");
  await mkdir(homeDirectory, { recursive: true });
  await writeFile(path.join(homeDirectory, "settings.json"), JSON.stringify({
    permissions: { defaultMode: "default" },
    env: { CLAUDE_CODE_EFFORT_LEVEL: "low", KEEP_ME: "1" },
  }));
  const prepared = await item.prepare("claude", "fixture-any", { homeDirectory, effort: "xhigh" });
  assert.equal(prepared.env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.equal(prepared.env.ANTHROPIC_MODEL, "fixture-claude-model");
  const settings = JSON.parse(await readFile(path.join(homeDirectory, "settings.json"), "utf8"));
  assert.equal(settings.env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.equal(settings.env.KEEP_ME, "1");
  // Without an explicit effort preference, the channel's own effort level is still preserved.
  const inherited = await item.prepare("claude", "fixture-any", { homeDirectory });
  assert.equal(inherited.env.CLAUDE_CODE_EFFORT_LEVEL, "high");
});
