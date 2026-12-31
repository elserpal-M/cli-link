import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { listCliChannels, prepareCliChannel } from "../src/cli-channels.mjs";
import { prepareAntigravityTerminal } from "../src/antigravity-terminal.mjs";
import { recoveryChannel } from "../src/recovery-channel.mjs";
import { effectiveRecoverySettings } from "../src/recovery-policy.mjs";

async function fixture(t, wireProtocol = "genai") {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-ccs-agy-"));
  const databasePath = path.join(root, "cc-switch.db"), exe = path.join(root, "agy.exe");
  const globalConfig = path.join(root, ".gemini", "config", "config.json");
  await mkdir(path.dirname(globalConfig), { recursive: true });
  await writeFile(globalConfig, '{"account":"synthetic-login-preserved"}\n');
  await writeFile(exe, "Synthetic placeholder. Never execute.");
  const db = new DatabaseSync(databasePath);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, category TEXT, is_current INTEGER, in_failover_queue INTEGER);
    CREATE TABLE proxy_config (app_type TEXT, listen_address TEXT, listen_port INTEGER, auto_failover_enabled INTEGER);
    INSERT INTO proxy_config VALUES ('claude', '127.0.0.1', 15721, 0), ('agy', '127.0.0.1', 9999, 1);`);
  const save = (id, protocol = wireProtocol, extra = {}, category = null) => db.prepare("INSERT INTO providers VALUES (?, ?, 'agy', ?, ?, 0, 1)").run(id, id,
    JSON.stringify({ env: { GEMINI_API_KEY: "private-fixture-key", GOOGLE_GEMINI_BASE_URL: "https://example.invalid" }, gateway: {
      wireProtocol: protocol, models: ["model-a"], defaultModel: "model-a", customHeaders: { "X-Team": "private-fixture-header" },
      modelOptions: { "model-a": { displayName: "Model A (High)", maxTokens: 262144, maxOutputTokens: 16384,
        supportsThinking: true, supportsImages: true, effortVariants: ["high", "low", "max"], defaultEffort: "high" } }, ...extra } }), category);
  save("selected"); save("limited"); save("other-protocol", wireProtocol === "genai" ? "openai" : "genai");
  save("account", wireProtocol, {}, "official"); save("with-ca", wireProtocol, { caCertPath: "D:/fixture/ca.pem" });
  const state = { version: 1, apps: { agy: { mode: "proxy", proxy_route: "selected" } } };
  const stateFile = path.join(root, "live-state.json"), persist = () => writeFile(stateFile, JSON.stringify(state));
  await persist();
  const baseEnv = { ...process.env, USERPROFILE: root, CLI_LINK_AGY_BIN: exe, KELIVO_BRIDGE_MAGPIE_URL: "off" };
  const options = { databasePath, baseEnv, magpie: false, installationRoot: path.join(root, "cli") };
  return { root, databasePath, db, save, state, stateFile, persist, globalConfig, options,
    prepare: channelId => prepareCliChannel({ ...options, agentType: "antigravity", channelId, homeDirectory: path.join(root, "cli", "homes", "owned-home") }) };
}

test("CCS 4.0.47 direct agy preserves model metadata without route-only effort IDs", async t => {
  const f = await fixture(t), result = await f.prepare("selected");
  assert.equal(result.channel.model, "model-a");
  assert.deepEqual(result.settings.nativeGateway.models, { defaultModelId: "model-a", list: [{ modelId: "model-a", displayName: "Model A (High)",
    maxTokens: 262144, maxOutputTokens: 16384, supportsThinking: true, supportsImages: true }] });
  assert.equal(result.env.AGY_LLM_GATEWAY_API_KEY, "private-fixture-key");
  assert.doesNotMatch(JSON.stringify(result.channel), /private-fixture|modelOptions|effortVariants/);
});

for (const protocol of ["genai", "openai", undefined]) test(`agy ${protocol ?? "default"} persists explicit image capability only for Genai without changing global settings`, async t => {
  const f = await fixture(t);
  f.save("vision", protocol ?? "genai", { wireProtocol: protocol,
    models: ["vision-model", "text-model", "invalid-model", "unspecified-model"], defaultModel: "vision-model",
    modelOptions: { "vision-model": { supportsImages: true }, "text-model": { supportsImages: false },
      "invalid-model": { supportsImages: "true" } } });
  const dbBefore = await readFile(f.databasePath), stateBefore = await readFile(f.stateFile), globalBefore = await readFile(f.globalConfig);
  const homeDirectory = path.join(f.root, "cli", "homes", "owned-home");
  // Replacing a previous channel must also remove its stale capabilities.
  await prepareAntigravityTerminal({ homeDirectory, cwd: f.root }, { command: "synthetic-node", args: [], env: {} },
    (await f.prepare("selected")).settings);
  const prepared = await f.prepare("vision");
  await prepareAntigravityTerminal({ homeDirectory, cwd: f.root }, { command: "synthetic-node", args: [], env: {} }, prepared.settings);
  const saved = JSON.parse(await readFile(path.join(homeDirectory, ".gemini", "config", "config.json"), "utf8"));
  assert.equal(saved.gateway.wireProtocol, protocol ?? "genai");
  assert.deepEqual(saved.models, { defaultModelId: "vision-model", list: [
    { modelId: "vision-model", ...(protocol !== "openai" ? { supportsImages: true } : {}) },
    { modelId: "text-model" }, { modelId: "invalid-model" }, { modelId: "unspecified-model" },
  ] });
  assert.doesNotMatch(JSON.stringify(saved) + JSON.stringify(prepared.channel), /private-fixture|synthetic-login/);
  assert.deepEqual(await readFile(f.globalConfig), globalBefore);
  assert.deepEqual(await readFile(f.stateFile), stateBefore);
  assert.deepEqual(await readFile(f.databasePath), dbBefore);
});

for (const protocol of ["genai", "openai"]) test(`agy ${protocol} routing prepares the real window contract without changing global login or CCS`, async t => {
  const f = await fixture(t, protocol), dbBefore = await readFile(f.databasePath), stateBefore = await readFile(f.stateFile), globalBefore = await readFile(f.globalConfig);
  const choices = await listCliChannels({ ...f.options, agentType: "antigravity" });
  const choice = choices.find(row => row.id === "ccs-routing:antigravity");
  assert.equal(choice.available, true); assert.equal(choice.source, "ccs-routing");
  assert.equal(choice.model, "model-a@high");
  const prepared = await f.prepare(choice.id);
  assert.equal(prepared.env.AGY_LLM_GATEWAY_API_KEY, "PROXY_MANAGED");
  assert.equal(prepared.env.AGY_LLM_GATEWAY_HEADERS, "{}");
  assert.deepEqual(prepared.settings.nativeGateway.gateway, { enabled: true, url: "http://127.0.0.1:15721/agy", wireProtocol: protocol });
  if (protocol === "genai") assert.equal(prepared.settings.nativeGateway.models, undefined, "discover current CCS models at the prefixed gateway");
  else {
    assert.deepEqual(prepared.settings.nativeGateway.models.list.map(row => row.modelId), ["model-a@low", "model-a@high", "model-a@max"]);
    assert.ok(prepared.settings.nativeGateway.models.list.every(row => !Object.hasOwn(row, "supportsImages")));
  }
  const homeDirectory = path.join(f.root, "cli", "homes", "owned-home");
  await prepareAntigravityTerminal({ homeDirectory, cwd: f.root }, { command: "synthetic-node", args: [], env: {} }, prepared.settings);
  const saved = JSON.parse(await readFile(path.join(homeDirectory, ".gemini", "config", "config.json"), "utf8"));
  assert.deepEqual(saved.gateway, prepared.settings.nativeGateway.gateway);
  assert.doesNotMatch(JSON.stringify(saved) + JSON.stringify(choice), /private-fixture|synthetic-login|ca\.pem/);
  assert.deepEqual(await readFile(f.globalConfig), globalBefore); assert.deepEqual(await readFile(f.stateFile), stateBefore); assert.deepEqual(await readFile(f.databasePath), dbBefore);
});

test("agy OpenAI aggregation uses CCS's saved member keys and preserves effort grouping and model limits", async t => {
  const f = await fixture(t, "openai");
  f.save("no-models", "openai", { models: [] }); f.save("no-key", "openai");
  f.state.apps.agy.stack = { enabled: true, members: ["selected", "limited", "other-protocol", "with-ca", "no-models", "no-key"],
    keys: { primary: "selected", second: "limited", incompatible: "other-protocol", certificate: "with-ca", empty: "no-models", old: "removed" } };
  await f.persist();
  const prepared = await f.prepare("ccs-routing:antigravity"), list = prepared.settings.nativeGateway.models.list;
  assert.equal(list.length, 6); assert.equal(list[3].modelId, "ccs-second--model-a@low");
  assert.equal(list[3].displayName, "Model A（limited） (Low)");
  assert.equal(list[3].maxTokens, 262144); assert.equal(list[3].maxOutputTokens, 16384);
  assert.equal(prepared.settings.nativeGateway.models.defaultModelId, "model-a@high");
  assert.ok(list.every(model => !/incompatible|certificate|old/.test(model.modelId)));
  assert.ok(list.every(model => !Object.hasOwn(model, "supportsImages")), "OpenAI stack entries cannot claim unsupported image transport");
  const route = await recoveryChannel(f.root, { terminal: { agentType: "antigravity", selectedChannelId: "ccs-routing:antigravity", runId: "run",
    channel: prepared.channel } }, { databasePath: f.databasePath });
  assert.deepEqual(route.candidates.map(row => row.id).sort(), ["limited", "selected"]);
});

test("agy routed guards combine only eligible same-protocol cards and preserve restrictions on unknown routing", async t => {
  const f = await fixture(t), terminal = { agentType: "antigravity", selectedChannelId: "ccs-routing:antigravity", runId: "run",
    channel: { id: "ccs-routing:antigravity", host: "127.0.0.1:15721", protocol: "gemini" } };
  const read = () => recoveryChannel(f.root, { terminal }, { databasePath: f.databasePath });
  const route = await read();
  assert.deepEqual(route.candidates.map(row => row.id).sort(), ["limited", "selected"]);
  const policy = { defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true }, rules: [{ id: "limited", enabled: true,
    channelKeys: ["antigravity:limited"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] };
  const resolved = effectiveRecoverySettings({ settingsSource: "default" }, policy, route);
  assert.equal(resolved.effective.intervalSeconds, 180); assert.equal(resolved.effective.maxMinutes, 30);
  f.state.apps.agy.proxy_route = "other-protocol"; await f.persist();
  assert.equal((await read()).candidates, null, "a running gateway cannot silently change wire protocol");
  await writeFile(f.stateFile, "{broken");
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, await read(), resolved.memory).effective.intervalSeconds, 180);
  terminal.selectedChannelId = "selected"; terminal.channel = { id: "selected", name: "selected", host: "example.invalid" };
  assert.deepEqual(await read(), { id: "selected", name: "selected", agentType: "antigravity" });
});

test("agy official accounts, CA routes, missing proxy support and stopped CCS stay unavailable", async t => {
  const f = await fixture(t);
  for (const id of ["account", "with-ca"]) {
    f.state.apps.agy.proxy_route = id; await f.persist();
    assert.equal((await listCliChannels({ ...f.options, agentType: "antigravity" })).find(row => row.source === "ccs-routing").available, false);
    await assert.rejects(f.prepare("ccs-routing:antigravity"), { code: "channel_unavailable" });
  }
  f.state.apps.agy = { mode: "direct", proxy_route: "selected" }; await f.persist();
  await assert.rejects(f.prepare("ccs-routing:antigravity"), { code: "channel_unavailable" });
  f.db.exec("DELETE FROM proxy_config WHERE app_type = 'agy'");
  assert.ok(!(await listCliChannels({ ...f.options, agentType: "antigravity" })).some(row => row.source === "ccs-routing"));
});
