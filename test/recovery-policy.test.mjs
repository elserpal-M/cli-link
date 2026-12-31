import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readRecoveryPolicy, configureRecoveryPolicy, effectiveRecoverySettings, applyRecoverySettings, recoveryRetryAt } from "../src/recovery-policy.mjs";
import { recoveryChannel } from "../src/recovery-channel.mjs";
import { serviceIdFor, settingsPath } from "../src/desktop-diagnostics.mjs";
import { normalizeRecoveryRules, desktopRecoveryRuleAllowed, recoveryRuleAllowed } from "../src/recovery-rules.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";

test("error rules inherit, freeze on a partial window edit and restore without changing receipts", async t => {
  const root = await directory(t);
  const rules = { builtin: ["rate_limit"], custom: [{ text: "later", enabled: false }] };
  const policy = await configureRecoveryPolicy(root, { expectedRevision: 0, defaults: { ...defaults, errorRules: rules } });
  assert.deepEqual((await readRecoveryPolicy(root)).defaults.errorRules, rules);
  const saved = { settingsSource: "default", lastAttempt: { state: "uncertain", at: "2026-11-29T00:00:00Z" } };
  const custom = applyRecoverySettings(saved, { intervalSeconds: 10 }, policy);
  assert.deepEqual(custom.errorRules, rules); assert.deepEqual(custom.lastAttempt, saved.lastAttempt);
  const legacy = { settingsSource: "default", retryableErrors: ["old rule"] };
  const resolved = effectiveRecoverySettings(legacy, policy);
  assert.equal(resolved.settingsSource, "custom");
  assert.deepEqual(resolved.effective.errorRules, normalizeRecoveryRules(undefined, ["old rule"]));
  const restored = applyRecoverySettings({ ...legacy, ...saved }, { settingsSource: "default" }, policy);
  assert.equal(restored.retryableErrors, undefined); assert.deepEqual(effectiveRecoverySettings(restored, policy).effective.errorRules, rules);
  assert.deepEqual(restored.lastAttempt, saved.lastAttempt);
  assert.deepEqual(applyRecoverySettings({ ...legacy, ...saved }, { settingsSource: "default", retryableErrors: [] }, policy), restored,
    "an older UI may include an empty legacy array when restoring defaults");
  assert.throws(() => applyRecoverySettings(saved, { settingsSource: "default", retryableErrors: ["conflicting"] }, policy));
  assert.throws(() => applyRecoverySettings(saved, { settingsSource: "default", errorRules: rules }, policy));
});

test("channel error restrictions persist, survive unknown routes and do not broaden a window", async t => {
  const root = await directory(t), rules = { builtin: ["rate_limit"], custom: [] };
  const policy = await configureRecoveryPolicy(root, { expectedRevision: 0, rules: [{ ...rule, errorRules: rules }] }, { listChannels: async () => [a] });
  const selected = effectiveRecoverySettings({ settingsSource: "default" }, policy, a);
  assert.deepEqual(selected.effective.errorRules, rules);
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, policy, null, selected.memory).effective.errorRules, rules);
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, policy, b).effective.errorRules, undefined);
  const next = await configureRecoveryPolicy(root, { expectedRevision: 1, defaults: { ...defaults, errorRules: { builtin: ["connection"], custom: [] } } });
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, next, a).effective.errorRules.builtin, []);
});

test("channel-only provider phrases reach each classifier only for the verified client and channel", () => {
  const phrases = ["stream disconnected before completion: Upstream service temporarily unavailable",
    "unexpected status 503 Service Unavailable: Service temporarily unavailable"];
  const errorRules = normalizeRecoveryRules(undefined, phrases);
  const policy = { ...settings, rules: [{ ...rule, errorRules }] };
  for (const saved of [{ settingsSource: "default" }, { settingsSource: "default", retryableErrors: ["channel_diagnostics_transport_error"] },
    { settingsSource: "custom", errorRules: normalizeRecoveryRules() }]) {
    for (const channel of [a, b, { ...a, agentType: "claude" }]) {
      const effective = effectiveRecoverySettings(saved, policy, channel).effective.errorRules;
      for (const message of phrases) {
        const turn = latestTurnEvidence({ turns: [{ id: "test", status: "failed", error: { message } }] }, effective);
        assert.equal(desktopRecoveryRuleAllowed(turn, effective), channel === a);
        for (const failure of [classifyCodexFailure("other", message, effective), classifyFailure("unknown", message, effective)])
          assert.equal(recoveryRuleAllowed(failure, effective), channel === a || message.startsWith("unexpected status 503"),
            "CLI keeps its existing built-in 503 behavior; only otherwise unknown phrases need the channel rule");
      }
    }
  }
  const turnedOff = { ...policy, defaults: { ...defaults, errorRules: { builtin: errorRules.builtin,
    custom: [{ text: phrases[0].toUpperCase(), enabled: false }] } } };
  assert.equal(effectiveRecoverySettings({ settingsSource: "default" }, turnedOff, a).effective.errorRules.custom[0].enabled, false);
});

test("unknown and CCS routes do not acquire channel-only phrases and keep their stricter intersection", () => {
  const common = "shared temporary error", onlyA = "provider a temporary error", onlyB = "provider b temporary error";
  const first = normalizeRecoveryRules(undefined, [common, onlyA]), second = normalizeRecoveryRules(undefined, [common, onlyB]);
  const policy = { ...settings, rules: [{ ...rule, errorRules: first },
    { ...rule, id: "b-rule", channelKeys: ["codex:b"], errorRules: second }] };
  const saved = { settingsSource: "default" }, selected = effectiveRecoverySettings(saved, policy, a);
  const unknown = effectiveRecoverySettings(saved, policy, null, selected.memory);
  assert.deepEqual(unknown.effective.errorRules.custom, []);
  const route = { id: "ccs-routing", source: "ccs", agentType: "codex", candidates: [a, b] };
  assert.deepEqual(effectiveRecoverySettings(saved, policy, route).effective.errorRules.custom, []);
  const window = { settingsSource: "custom", errorRules: normalizeRecoveryRules(undefined, [common, onlyA, onlyB]) };
  const routed = effectiveRecoverySettings(window, policy, route);
  assert.deepEqual(routed.effective.errorRules.custom.map(row => row.enabled), [true, false, false]);
  const lostRoute = { ...route }; delete lostRoute.candidates;
  assert.deepEqual(effectiveRecoverySettings(window, policy, lostRoute, routed.memory).effective.errorRules, routed.effective.errorRules);
});

const defaults = { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true };
const a = { agentType: "codex", id: "a", name: "Same name" }, b = { ...a, id: "b" };
const rule = { id: "limited", enabled: true, channelKeys: ["codex:a"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true };
const settings = { revision: 1, defaults, rules: [rule] };
async function directory(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-policy-"));
  t.after(() => rm(root, { recursive: true, force: true })); return root;
}
test("new windows inherit defaults while old windows keep their values; partial edits freeze the current default", () => {
  const p = { ...settings, defaults: { intervalSeconds: 300, maxMinutes: 15, resumeGoal: false } };
  assert.deepEqual(effectiveRecoverySettings({ settingsSource: "default" }, p, b).base, p.defaults);
  assert.deepEqual(effectiveRecoverySettings({ intervalSeconds: 7, maxMinutes: 0, resumeGoal: true }, p, b).base,
    { intervalSeconds: 7, maxMinutes: 0, resumeGoal: true });
  assert.deepEqual(applyRecoverySettings({ settingsSource: "default", enabled: false }, { maxMinutes: 10 }, p),
    { settingsSource: "custom", enabled: false, intervalSeconds: 300, maxMinutes: 10, resumeGoal: false });
  assert.equal(applyRecoverySettings({ enabled: false }, { settingsSource: "default" }).enabled, false);
});
test("channel limits compose without changing saved preferences, and unknown channels retain confirmed restrictions", () => {
  const saved = { settingsSource: "default" };
  const limited = effectiveRecoverySettings(saved, settings, a);
  assert.deepEqual(limited.effective, { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
  assert.deepEqual(saved, { settingsSource: "default" });
  assert.deepEqual(effectiveRecoverySettings(saved, settings, b, limited.memory).effective, defaults);
  assert.deepEqual(effectiveRecoverySettings(saved, settings, null, limited.memory).effective, limited.effective);
  assert.deepEqual(effectiveRecoverySettings(saved, settings, null).effective, defaults);
  assert.deepEqual(effectiveRecoverySettings({ intervalSeconds: 600, maxMinutes: 10, resumeGoal: false }, settings, a).effective,
    { intervalSeconds: 600, maxMinutes: 10, resumeGoal: false });
  assert.deepEqual(effectiveRecoverySettings(saved, { ...settings, rules: [{ ...rule, enabled: false }] }, a).effective, defaults);
  assert.deepEqual(effectiveRecoverySettings(saved, settings, { ...a, agentType: "claude" }).effective, defaults);
});
test("policy writes are revision checked, merge independent fields and reject duplicate or invented channel assignments", async t => {
  const root = await directory(t), deps = { listChannels: async () => [a,b] };
  assert.equal((await readRecoveryPolicy(root)).revision, 0);
  const first = await configureRecoveryPolicy(root, { expectedRevision: 0, rules: [rule] }, deps);
  assert.deepEqual(first.defaults, defaults);
  await assert.rejects(configureRecoveryPolicy(root, { expectedRevision: 0, defaults }, deps), { code: "recovery_policy_conflict" });
  await assert.rejects(configureRecoveryPolicy(root, { expectedRevision: 1, rules: [rule, { ...rule, id: "other" }] }, deps), { code: "invalid_recovery_policy" });
  await assert.rejects(configureRecoveryPolicy(root, { expectedRevision: 1, rules: [{ ...rule, channelKeys: ["codex:invented"] }] }, deps), { code: "recovery_channel_unavailable" });
  const next = await configureRecoveryPolicy(root, { expectedRevision: 1, defaults: { ...defaults, maxMinutes: 60 } }, deps);
  assert.deepEqual(next.rules, [rule]);
  const concurrent = await Promise.allSettled([1,2].map(i => configureRecoveryPolicy(root, { expectedRevision: 2, defaults: { ...defaults, intervalSeconds: i } }, deps)));
  assert.equal(concurrent.filter(r => r.status === "fulfilled").length, 1);
  const file = path.join(root, ".runtime/recovery-policy.json");
  await writeFile(file, "{broken");
  await assert.rejects(readRecoveryPolicy(root), { code: "recovery_policy_unavailable" });
});
test("same channel id and name in different clients persist and apply independent guard limits", async t => {
  const root = await directory(t), cc = { ...a, agentType: "claude" };
  const ccRule = { ...rule, id: "cc-limit", channelKeys: ["claude:a"], intervalSeconds: 60, maxMinutes: 10, disableGoal: false };
  await configureRecoveryPolicy(root, { expectedRevision: 0, rules: [rule, ccRule] }, { listChannels: async () => [a, cc] });
  const policy = await readRecoveryPolicy(root), saved = { settingsSource: "default" };
  assert.deepEqual(effectiveRecoverySettings(saved, policy, a).effective, { intervalSeconds: 180, maxMinutes: 30, resumeGoal: false });
  assert.deepEqual(effectiveRecoverySettings(saved, policy, cc).effective, { intervalSeconds: 60, maxMinutes: 10, resumeGoal: true });
  assert.deepEqual(effectiveRecoverySettings(saved, policy, { ...cc, id: "different" }).effective, defaults);
});
test("a policy change preserves the pending send interval and every recovery receipt", () => {
  const state = { startedAt: "2026-11-20T00:00:00Z", nextAttemptAt: "2026-11-20T00:03:00Z", lastAttempt: { at: "2026-11-20T00:00:00Z", state: "uncertain" }, attempts: 6 };
  const before = structuredClone(state);
  assert.equal(recoveryRetryAt(state, 1), Date.parse(state.nextAttemptAt));
  assert.equal(recoveryRetryAt(state, 300), Date.parse(state.lastAttempt.at) + 300000);
  assert.deepEqual(state, before);
});
test("Desktop identity verifies active route and credential, resolves diagnostic copies and never matches names", async t => {
  const root = await directory(t), desktopHome = path.join(root, "desktop"), databasePath = path.join(root, "catalog.db");
  await mkdir(desktopHome);
  const config = url => `model_provider = "provider"\n[model_providers.provider]\nbase_url = "${url}"\nwire_api = "responses"\n`;
  const db = new DatabaseSync(databasePath);
  db.exec("CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, meta TEXT, is_current INTEGER)");
  const insert = db.prepare("INSERT INTO providers VALUES (?, ?, 'codex', ?, ?, ?)");
  const endpoint = "https://example.invalid/v1";
  const row = (key, url = endpoint) => JSON.stringify({ auth: { OPENAI_API_KEY: key }, config: config(url) });
  insert.run("a", "Same name", row("key-a"), "{}", 1);
  insert.run("b", "Same name", row("key-b"), "{}", 0);
  await writeFile(path.join(desktopHome,"config.toml"),config(endpoint));
  await writeFile(path.join(desktopHome,"auth.json"),JSON.stringify({ OPENAI_API_KEY:"key-b" }));
  const read = () => recoveryChannel(root, { desktopHome }, { databasePath });
  assert.equal((await read()).id, "b", "saved current flag cannot substitute for the actual account");
  await writeFile(path.join(desktopHome,"auth.json"),JSON.stringify({ OPENAI_API_KEY:"unrecognized" })); assert.equal(await read(),null);
  await writeFile(path.join(desktopHome,"config.toml"), config(endpoint) + 'experimental_bearer_token = "key-b"\n');
  assert.equal((await read()).id,"b", "inline provider credentials take precedence over the login file");
  await rm(path.join(desktopHome,"auth.json"));
  assert.equal((await read()).id,"b", "inline provider credentials do not require auth.json");
  await writeFile(path.join(desktopHome,"config.toml"), config(endpoint) + 'experimental_bearer_token = "key-b"\nenv_key = "UNKNOWN_DESKTOP_ENV"\n');
  assert.equal(await read(),null, "the panel cannot assume a separate Desktop process environment");
  db.prepare("UPDATE providers SET settings_config = ? WHERE id = 'b'").run(JSON.stringify({ auth:{OPENAI_API_KEY:"stale"}, config:config(endpoint)+'experimental_bearer_token = "key-b"\n' }));
  await writeFile(path.join(desktopHome,"config.toml"), config(endpoint) + 'experimental_bearer_token = "key-b"\n');
  assert.equal((await read()).id,"b", "inline catalog credentials also take precedence");
  const id = serviceIdFor(root,"a"), relay = `http://127.0.0.1:12345/${"a".repeat(64)}/v1`;
  const file = settingsPath(root,id); await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,JSON.stringify({schemaVersion:1,serviceId:id,project:"test",revision:1,enabledThreads:[],token:"a".repeat(64),upstream:endpoint,channel:a}));
  insert.run("cli-link-diagnostics-"+id,"Copy",row("key-a",relay),JSON.stringify({cli_link_diagnostics:{tool:"cli-link",sourceId:"a"}}),1);
  await writeFile(path.join(desktopHome,"config.toml"),config(relay)); await writeFile(path.join(desktopHome,"auth.json"),JSON.stringify({OPENAI_API_KEY:"key-a"}));
  assert.equal((await read()).id,"a");
  await writeFile(path.join(desktopHome,"config.toml"),config(relay.replace("a".repeat(64),"b".repeat(64)))); assert.equal(await read(),null);
  assert.doesNotMatch(JSON.stringify(await readRecoveryPolicy(root)),/key-a|key-b/);
  db.close();
});
test("CLI identity follows the owned current run switch and rejects stale mismatches", async t => {
  const root = await directory(t), terminal = {agentType:"codex",selectedChannelId:"b",runId:"current",recordedChannel:a,channelSwitch:{runId:"current",channel:b}};
  assert.deepEqual(await recoveryChannel(root,{terminal}),b);
  terminal.channelSwitch.runId="old"; assert.equal(await recoveryChannel(root,{terminal}),null);
});
