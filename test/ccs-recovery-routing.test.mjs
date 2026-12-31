import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { recoveryChannel } from "../src/recovery-channel.mjs";
import { effectiveRecoverySettings, recoveryPolicyCatalog } from "../src/recovery-policy.mjs";
import { normalizeRecoveryRules, recoveryRuleAllowed, desktopRecoveryRuleAllowed } from "../src/recovery-rules.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { serviceIdFor, settingsPath } from "../src/desktop-diagnostics.mjs";

const defaults = { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true };
const limit = { id: "limited", enabled: true, channelKeys: ["codex:limited", "claude:limited"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true };
const policy = { revision: 1, defaults, rules: [limit] };
const config = base => `model_provider = "ccs"\n[model_providers.ccs]\nbase_url = "${base}"\nwire_api = "responses"\nexperimental_bearer_token = "PROXY_TOKEN_PLACEHOLDER"\n`;
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-ccs-routing-"));
  const desktopHome = path.join(root, "desktop"), databasePath = path.join(root, "cc-switch.db");
  await mkdir(desktopHome);
  const db = new DatabaseSync(databasePath);
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, meta TEXT, category TEXT, is_current INTEGER, in_failover_queue INTEGER);
    CREATE TABLE proxy_config (app_type TEXT, listen_address TEXT, listen_port INTEGER, auto_failover_enabled INTEGER);
    INSERT INTO proxy_config VALUES ('claude', '127.0.0.1', 15721, 1), ('codex', '127.0.0.1', 9999, 1);`);
  const insert = ({ id, base = `https://${id}.invalid/v1`, app = "codex", current = 0, queue = 1, meta = {}, category = null, settings }) => {
    const saved = settings ?? (app === "codex" ? { config: config(base), auth: { OPENAI_API_KEY: "fixture-key" } }
      : { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: "fixture-key" } });
    db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, id, app, JSON.stringify(saved), JSON.stringify(meta), category, current, queue);
  };
  for (const app of ["claude", "codex"]) {
    insert({ id: "direct", app, current: 1, queue: 0 });
    insert({ id: "limited", app }); insert({ id: "open", app });
  }
  const state = async (value = {}) => writeFile(path.join(root, "live-state.json"), JSON.stringify({ version: 1, apps: {
    codex: { mode: "proxy", attached: true, proxy_route: "open", ...value },
    claude: { mode: "proxy", attached: true, proxy_route: "open", ...value },
  } }));
  const active = async base => writeFile(path.join(desktopHome, "config.toml"), config(base));
  await state(); await active("http://127.0.0.1:15721/v1");
  return { root, desktopHome, databasePath, db, insert, state, active,
    read: () => recoveryChannel(root, { desktopHome }, { databasePath }),
    effective: async () => effectiveRecoverySettings({ settingsSource: "default" }, policy,
      await recoveryChannel(root, { desktopHome }, { databasePath })) };
}

test("a first CCS route includes limited failover candidates and uses the shared listener, not is_current", async t => {
  const f = await fixture(t), result = await f.effective();
  assert.equal(result.channel.name, "CCS"); assert.equal(result.channelKnown, false);
  assert.deepEqual(result.effective, { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
  assert.deepEqual(result.memory.channelKeys.sort(), ["codex:limited", "codex:open"]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-key|PROXY_TOKEN|invalid\/v1/);
  await f.active("http://127.0.0.1:9999/v1");
  assert.equal(await f.read(), null, "the Codex row's port is not CCS's shared listener");
});

test("an explicit CCS CLI choice follows candidate edits and retains restrictions when the routing state disappears", async t => {
  const f = await fixture(t);
  for (const app of ["codex", "claude"]) {
    const terminal = { agentType: app, selectedChannelId: `ccs-routing:${app}`, runId: "run",
      channel: { id: `ccs-routing:${app}`, name: "CCS", host: "127.0.0.1:15721" } };
    const read = () => recoveryChannel(f.root, { terminal }, { databasePath: f.databasePath });
    const first = effectiveRecoverySettings({ settingsSource: "default" }, policy, await read());
    assert.equal(first.effective.intervalSeconds, 180); assert.equal(first.channelKnown, false);
    await writeFile(path.join(f.root, "live-state.json"), "{broken");
    const unknown = await read();
    assert.equal(unknown.source, "ccs"); assert.equal(unknown.candidates, null);
    assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, unknown, first.memory).effective.intervalSeconds, 180);
    await f.state();
    f.db.prepare("UPDATE providers SET in_failover_queue = 0 WHERE app_type = ? AND id = 'limited'").run(app);
    assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, await read(), first.memory).effective, defaults);
  }
  const catalog = await recoveryPolicyCatalog({ databasePath: f.databasePath, magpie: false });
  assert.ok(catalog.channels.some(row => row.id === "limited"));
  assert.ok(!catalog.channels.some(row => row.id.startsWith("ccs-routing:")), "rules attach to real candidates, not an unused virtual ID");
});

test("service-only CCS applies candidate restrictions to routed CLIs while direct windows keep their own rules", async t => {
  const f = await fixture(t);
  f.db.exec("ALTER TABLE proxy_config ADD COLUMN proxy_enabled INTEGER DEFAULT 0; UPDATE proxy_config SET proxy_enabled = 1 WHERE app_type = 'claude'");
  await f.state({ mode: "direct", attached: false });
  await f.active("https://direct.invalid/v1");
  assert.deepEqual((await f.effective()).effective, defaults);
  for (const app of ["codex", "claude"]) {
    const terminal = { agentType: app, selectedChannelId: `ccs-routing:${app}`, runId: "run",
      channel: { id: `ccs-routing:${app}`, name: "CCS", host: "127.0.0.1:15721" } };
    const read = () => recoveryChannel(f.root, { terminal }, { databasePath: f.databasePath });
    const first = effectiveRecoverySettings({ settingsSource: "default" }, policy, await read());
    assert.deepEqual(first.effective, { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
    f.db.exec("UPDATE proxy_config SET proxy_enabled = 0");
    const unknown = await read();
    assert.equal(unknown.candidates, null);
    assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, unknown, first.memory).effective, first.effective);
    f.db.exec("UPDATE proxy_config SET proxy_enabled = 1 WHERE app_type = 'claude'");
  }
});

test("single routing, device fallback and Stack use their own candidate sets", async t => {
  const f = await fixture(t);
  f.db.exec("UPDATE proxy_config SET auto_failover_enabled = 0 WHERE app_type = 'codex'");
  assert.deepEqual((await f.effective()).effective, defaults, "proxy_route overrides a direct pointer");
  await f.state({ proxy_route: "limited" }); assert.equal((await f.effective()).effective.intervalSeconds, 180);
  await writeFile(path.join(f.root, "settings.json"), JSON.stringify({ currentProviderCodex: "limited" }));
  await f.state({ proxy_route: "removed" }); assert.equal((await f.effective()).effective.intervalSeconds, 180);
  await f.state({ stack: { enabled: true, members: ["limited", "open"], keys: { old: "direct" } } });
  assert.deepEqual((await f.read()).candidates.map(row => row.id).sort(), ["limited", "open"]);
  await f.state({ stack: { enabled: true, members: ["open"], keys: { old: "limited" } } });
  assert.deepEqual((await f.effective()).effective, defaults, "removed Stack keys are not active members");
});

test("official Codex account selection does not inherit a third-party failover queue", async t => {
  const f = await fixture(t);
  f.insert({ id: "codex-official", settings: { auth: {}, config: "" }, category: "official" });
  await f.state({ proxy_route: "codex-official" });
  assert.deepEqual((await f.read()).candidates.map(row => row.id), ["codex-official"]);
  f.insert({ id: "managed", settings: { auth: {}, config: "" }, meta: { authBinding: { source: "managed_account", authProvider: "codex_oauth", accountId: "fixture-account" } } });
  await f.state({ proxy_route: "managed" });
  assert.deepEqual((await f.read()).candidates.map(row => row.id), ["managed"]);
  f.insert({ id: "api-key", settings: { auth: { OPENAI_API_KEY: "fixture-key" }, config: "" }, category: "official" });
  await f.state({ proxy_route: "api-key" });
  assert.equal((await f.effective()).effective.intervalSeconds, 180, "an unbound API-key card is still a failover route");
});

test("built-in OpenAI base and configured client host identify CCS, token-prefixed compatibility addresses do not", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.desktopHome, "config.toml"), 'openai_base_url = "http://localhost:15721/v1"\n');
  assert.equal((await f.effective()).effective.intervalSeconds, 180);
  await writeFile(path.join(f.root, "settings.json"), JSON.stringify({ proxyClientHost: "192.168.1.2" }));
  assert.equal(await f.read(), null);
  await f.active("http://192.168.1.2:15721/v1"); assert.equal((await f.read()).source, "ccs");
  await f.active(`http://192.168.1.2:15721/${"a".repeat(64)}/v1`); assert.equal(await f.read(), null);
});

test("route loss keeps known restrictions, but disabled rules and confirmed queue changes take effect", async t => {
  const f = await fixture(t), first = await f.effective();
  await writeFile(path.join(f.root, "live-state.json"), "{broken");
  const unknown = await f.read(); assert.equal(unknown.source, "ccs"); assert.equal(unknown.candidates, null);
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, unknown, first.memory).effective, first.effective);
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, { ...policy, rules: [{ ...limit, enabled: false }] }, unknown, first.memory).effective, defaults);
  await f.state(); f.db.exec("UPDATE providers SET in_failover_queue = 0 WHERE id = 'limited'");
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, await f.read(), first.memory).effective, defaults);
  await f.active("https://direct.invalid/v1");
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, await f.read(), first.memory).effective, defaults);
});

test("routing composes the strictest time limits and the intersection of custom and built-in error choices", () => {
  const firstRules = { builtin: ["rate_limit", "server"], custom: [{ text: "common", enabled: true }, { text: "mine", enabled: true }] };
  const secondRules = { builtin: ["rate_limit", "connection"], custom: [{ text: "COMMON", enabled: true }] };
  const saved = { settingsSource: "custom", intervalSeconds: 300, maxMinutes: 15, resumeGoal: true, errorRules: firstRules };
  const before = structuredClone(saved), route = { id: "ccs-routing", name: "CCS", agentType: "codex", source: "ccs",
    candidates: ["limited", "open"].map(id => ({ id, agentType: "codex" })) };
  const resolved = effectiveRecoverySettings(saved, { ...policy, rules: [{ ...limit, errorRules: firstRules },
    { ...limit, id: "other", channelKeys: ["codex:open"], intervalSeconds: 600, maxMinutes: 10, errorRules: secondRules }] }, route);
  assert.equal(resolved.effective.intervalSeconds, 600); assert.equal(resolved.effective.maxMinutes, 10); assert.equal(resolved.effective.resumeGoal, false);
  assert.deepEqual(resolved.effective.errorRules, { builtin: ["rate_limit"], custom: [{ text: "common", enabled: true }, { text: "mine", enabled: false }] });
  assert.deepEqual(saved, before);
});

test("an unreadable CCS queue applies this client's enabled limits from the first failure, then follows a confirmed route", async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, "live-state.json"), "{broken");
  const unknown = await f.read();
  const settings = { ...policy, rules: [...policy.rules, { ...limit, id: "another-client", channelKeys: ["antigravity:any"], intervalSeconds: 600 }] };
  const first = effectiveRecoverySettings({ settingsSource: "default" }, settings, unknown);
  assert.equal(first.effective.intervalSeconds, 180);
  assert.equal(first.channelKnown, false);
  assert.equal(first.memory.channelKeys, undefined, "unknown candidates must not be saved as confirmed identities");
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, settings, unknown, first.memory).effective.intervalSeconds, 180);
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, { ...policy, rules: [{ ...limit, enabled: false }] }, unknown, first.memory).effective, defaults);
  await f.state(); f.db.exec("UPDATE providers SET in_failover_queue = 0 WHERE id = 'limited'");
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, settings, await f.read(), first.memory).effective, defaults);
});

test("CCS diagnostic copies inherit their original channel's limits", async t => {
  const f = await fixture(t), serviceId = serviceIdFor(f.root, "limited");
  const file = settingsPath(f.root, serviceId); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, serviceId, project: "test", revision: 1, enabledThreads: [],
    token: "a".repeat(64), upstream: "https://limited.invalid/v1", channel: { id: "limited", name: "limited" } }));
  f.insert({ id: "cli-link-diagnostics-" + serviceId, base: `http://127.0.0.1:32123/${"a".repeat(64)}/v1`,
    meta: { cli_link_diagnostics: { tool: "cli-link", sourceId: "limited" } } });
  f.db.exec("UPDATE providers SET in_failover_queue = 0 WHERE id = 'limited'");
  assert.equal((await f.effective()).effective.intervalSeconds, 180);
});

test("a diagnostic relay wrapping CCS resolves the queue for Desktop and its owned CLI", async t => {
  const f = await fixture(t), serviceId = serviceIdFor(f.root, "router");
  const id = "cli-link-diagnostics-" + serviceId, endpoint = `http://127.0.0.1:32123/${"a".repeat(64)}/v1`;
  const file = settingsPath(f.root, serviceId); await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ schemaVersion: 1, serviceId, project: "test", revision: 1, enabledThreads: [],
    token: "a".repeat(64), upstream: "http://127.0.0.1:15721/v1", channel: { id: "router", name: "router" } }));
  f.insert({ id, base: endpoint, queue: 0, meta: { cli_link_diagnostics: { tool: "cli-link", sourceId: "router" } } });
  await f.active(endpoint);
  const desktop = await f.effective();
  assert.equal(desktop.channel.source, "ccs"); assert.equal(desktop.effective.intervalSeconds, 180);
  const terminal = { agentType: "codex", selectedChannelId: id, runId: "current", recordedChannel: { id, name: "router", host: "127.0.0.1:32123" } };
  const channel = await recoveryChannel(f.root, { terminal }, { databasePath: f.databasePath });
  assert.equal(channel.source, "ccs");
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, channel).effective.intervalSeconds, 180);
});

test("owned Codex and CC windows follow their own route and keep direct windows independent", async t => {
  const f = await fixture(t);
  for (const agentType of ["codex", "claude"]) {
    f.insert({ id: "local-router", app: agentType, base: "http://127.0.0.1:15721/v1", queue: 0 });
    const terminal = { agentType, selectedChannelId: "local-router", runId: "current",
      recordedChannel: { id: "local-router", name: "local-router", host: "127.0.0.1:15721" } };
    const read = () => recoveryChannel(f.root, { terminal }, { databasePath: f.databasePath });
    assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, await read()).effective.intervalSeconds, 180);
    terminal.selectedChannelId = "direct";
    terminal.channelSwitch = { runId: "current", channel: { id: "direct", name: "direct", host: "direct.invalid" } };
    assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, await read()).effective, defaults);
  }
});

test("CCS configuration failures cannot be retried by built-in or custom rules; circuit-open 503 remains temporary", () => {
  const rules = normalizeRecoveryRules(undefined, ["未配置供应商", "proxy_error", "503", "cc_switch_no_providers_configured", "channel_route_unavailable"]);
  const unavailable = 'HTTP 503: {"error":{"message":"未配置供应商","type":"proxy_error"}}';
  const circuit = 'HTTP 503: {"error":{"message":"所有供应商均已熔断","type":"proxy_error"}}';
  for (const message of [unavailable, "HTTP 503: cc_switch_no_providers_configured",
    'HTTP 503: {"error":{"code":"channel_route_unavailable","message":"The selected CLI channel could not be loaded."}}']) {
    for (const failure of [classifyCodexFailure("other", message, rules), classifyFailure("server_error", message, rules)]) {
      assert.equal(failure.recovery, "blocked"); assert.equal(recoveryRuleAllowed(failure, rules), false);
    }
    const desktop = latestTurnEvidence({ turns: [{ id: "failed", status: "failed", error: { message } }] }, rules);
    assert.equal(desktopRecoveryRuleAllowed(desktop, rules), false);
  }
  assert.equal(classifyCodexFailure("other", circuit, rules).recovery, "transient");
  assert.equal(classifyFailure("server_error", circuit, rules).recovery, "transient");
});
