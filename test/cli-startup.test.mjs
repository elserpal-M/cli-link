import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse, stringify } from "smol-toml";
import { prepareCliStartup, startupChoices, startupTrustDirectory } from "../src/cli-startup.mjs";
import { resolvedPreferences } from "../src/cli-preferences.mjs";

async function fixture(t, agentType) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-startup-"));
  t.after(() => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); return rm(directory, { recursive: true, force: true }); });
  const id = randomUUID(), installationRoot = path.join(directory, "installation"), cwd = path.join(directory, "workspace");
  const homeDirectory = path.join(installationRoot, "homes", "terminals", id);
  await mkdir(homeDirectory, { recursive: true }); await mkdir(cwd);
  const record = { id, agentType, installationRoot, homeDirectory, cwd,
    startup: { mode: "saved", trustWorkspace: true }, sandbox: "workspace-write", approvalPolicy: "on-request", permissionMode: "default" };
  return { record, directory, file: name => path.join(homeDirectory, name) };
}

test("manual startup makes no configuration access, even with retained saved choices", async () => {
  assert.deepEqual(await prepareCliStartup({ agentType: "claude", startup: { mode: "manual", trustWorkspace: true, skipWelcome: true, confirmFullAccess: true } }), { mode: "manual", applied: [] });
  assert.deepEqual(await prepareCliStartup({ agentType: "codex" }), { mode: "manual", applied: [] });
});

test("startup choices reject malformed values and options for the other client", () => {
  for (const input of [null, [], "saved", { mode: null }, { mode: "automatic" }, { trustWorkspace: "true" }, { permissionMode: "bypassPermissions" }, { useWindowsSandbox: true }])
    assert.throws(() => startupChoices("claude", input), { code: "invalid_request" });
  assert.throws(() => startupChoices("codex", { skipWelcome: true }), { code: "invalid_request" });
});

test("an explicit bypass choice supplies startup confirmations only for a new omitted choice", () => {
  const bypass = { sandbox: "danger-full-access", approvalPolicy: "never" };
  for (const permissions of [bypass, { fullAccess: true }]) {
    const choices = startupChoices("codex", undefined, permissions);
    assert.deepEqual(choices, { mode: "saved", trustWorkspace: true, skipWelcome: false, useWindowsSandbox: false, confirmFullAccess: true });
    assert.equal(startupChoices("codex", { mode: "manual" }, permissions).mode, "manual");
    assert.equal(startupChoices("codex", {}, permissions).trustWorkspace, false);
  }
  assert.equal(startupChoices("codex", undefined).mode, "manual", "reading a legacy record does not change it");
  assert.equal(startupChoices("codex", undefined, { sandbox: "danger-full-access", approvalPolicy: "on-request" }).mode, "manual");
  assert.equal(startupChoices("codex", undefined, { fullAccess: false }).mode, "manual");
  assert.deepEqual(startupChoices("claude", undefined, { permissionMode: "bypassPermissions" }),
    { mode: "saved", trustWorkspace: true, skipWelcome: true, useWindowsSandbox: false, confirmFullAccess: true });
  assert.equal(startupChoices("claude", undefined, { permissionMode: "default" }).mode, "manual");
  assert.equal(startupChoices("claude", undefined, { fullAccess: true }).skipWelcome, true);
  assert.equal(startupChoices("antigravity", undefined, { fullAccess: true }).skipWelcome, true);
  assert.equal(startupChoices("antigravity", { mode: "saved", skipWelcome: false }, { fullAccess: true }).skipWelcome, false);
  assert.equal(startupChoices("antigravity", undefined).mode, "manual");
});

test("Codex bypass startup writes trust and confirmation without provisioning a sandbox", async t => {
  const f = await fixture(t, "codex");
  f.record.sandbox = "danger-full-access";
  f.record.approvalPolicy = "never";
  f.record.startup = startupChoices("codex", undefined, f.record);
  const result = await prepareCliStartup(f.record, { platform: "win32" });
  const saved = parse(await readFile(f.file("config.toml"), "utf8"));
  assert.equal(saved.projects[(await realpath(f.record.cwd)).toLowerCase()].trust_level, "trusted");
  assert.equal(saved.notice.hide_full_access_warning, true);
  assert.equal(saved.windows, undefined);
  assert.deepEqual(result.applied, ["trustWorkspace", "confirmFullAccess"]);
});

test("Codex saved startup trusts only its workspace and preserves permissions, channels and other projects", async t => {
  const f = await fixture(t, "codex");
  const original = { model: "fixture-model", model_provider: "fixture", sandbox_mode: "read-only", approval_policy: "untrusted",
    projects: { unrelated: { trust_level: "untrusted" } }, model_providers: { fixture: { env_key: "PRIVATE_FIXTURE_KEY" } } };
  await writeFile(f.file("config.toml"), stringify(original));
  f.record.startup.useWindowsSandbox = true;
  const result = await prepareCliStartup(f.record, { platform: "win32" });
  const saved = parse(await readFile(f.file("config.toml"), "utf8"));
  assert.equal(saved.projects[(await realpath(f.record.cwd)).toLowerCase()].trust_level, "trusted");
  assert.deepEqual(saved.projects.unrelated, original.projects.unrelated);
  assert.deepEqual(saved.model_providers, original.model_providers);
  assert.equal(saved.sandbox_mode, "read-only"); assert.equal(saved.approval_policy, "untrusted");
  assert.equal(saved.windows.sandbox, "unelevated"); assert.equal(saved.windows_wsl_setup_acknowledged, true);
  assert.equal(saved.notice, undefined, "saved startup alone never confirms full access");
  assert.deepEqual(result.applied, ["trustWorkspace", "useWindowsSandbox"]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE|workspace|installation/);
  const bytes = await readFile(f.file("config.toml"));
  f.record.startup.mode = "manual";
  await prepareCliStartup(f.record);
  assert.deepEqual(await readFile(f.file("config.toml")), bytes, "manual mode retains native saved choices");
});

test("startup respects an existing native Windows sandbox and later restricted permissions", async t => {
  const f = await fixture(t, "codex");
  await writeFile(f.file("config.toml"), stringify({ windows: { sandbox: "elevated" }, approval_policy: "on-request" }));
  f.record.startup = { mode: "saved", useWindowsSandbox: true, confirmFullAccess: true };
  f.record.sandbox = "danger-full-access";
  const preferences = resolvedPreferences(f.record, { sandbox: { value: "read-only", source: "native_session" } });
  await prepareCliStartup({ ...f.record, ...preferences }, { platform: "win32" });
  const saved = parse(await readFile(f.file("config.toml"), "utf8"));
  assert.equal(saved.windows.sandbox, "elevated");
  assert.equal(saved.notice, undefined, "an old full-access confirmation is not applied to a later restricted native choice");
  assert.equal(saved.approval_policy, "on-request");
});

test("an existing lowercase Windows trust entry cannot shadow the new explicit trust choice", async t => {
  const f = await fixture(t, "codex");
  const key = (await realpath(f.record.cwd)).toLowerCase();
  await writeFile(f.file("config.toml"), stringify({ projects: { [key]: { trust_level: "untrusted", custom: "keep" } } }));
  await prepareCliStartup(f.record, { platform: "win32" });
  const saved = parse(await readFile(f.file("config.toml"), "utf8"));
  assert.deepEqual(saved.projects[key], { trust_level: "trusted", custom: "keep" });
});

test("controlled Windows startup preserves the exact remote trust key only for the chosen workspace", async t => {
  const f = await fixture(t, "codex"), exact = await realpath(f.record.cwd), lower = exact.toLowerCase();
  const original = { approval_policy: "on-request", sandbox_mode: "workspace-write", projects: {
    [exact]: { trust_level: "untrusted", marker: "keep" }, unrelated: { trust_level: "untrusted" } } };
  await writeFile(f.file("config.toml"), stringify(original));
  f.record.nativeControlEnabled = true;
  await prepareCliStartup(f.record, { platform: "win32" });
  const saved = parse(await readFile(f.file("config.toml"), "utf8"));
  assert.deepEqual(saved.projects[exact], { trust_level: "trusted", marker: "keep" });
  assert.equal(saved.projects[lower].trust_level, "trusted");
  assert.deepEqual(Object.keys(saved.projects).sort(), [...new Set([exact, lower, "unrelated"])].sort());
  assert.deepEqual(saved.projects.unrelated, original.projects.unrelated);
  assert.equal(saved.approval_policy, original.approval_policy);
  assert.equal(saved.sandbox_mode, original.sandbox_mode);
  const bytes = await readFile(f.file("config.toml"));
  f.record.startup.trustWorkspace = false;
  await prepareCliStartup(f.record, { platform: "win32" });
  assert.deepEqual(await readFile(f.file("config.toml")), bytes);
});

test("full-access confirmation is explicit and does not select execution permissions", async t => {
  for (const agentType of ["claude", "codex"]) {
    const f = await fixture(t, agentType);
    f.record.startup = { mode: "saved", confirmFullAccess: true };
    f.record.sandbox = "danger-full-access"; f.record.permissionMode = "bypassPermissions";
    await prepareCliStartup(f.record);
    const saved = agentType === "claude" ? JSON.parse(await readFile(f.file("settings.json"), "utf8")) : parse(await readFile(f.file("config.toml"), "utf8"));
    assert.deepEqual(saved, agentType === "claude" ? { skipDangerousModePermissionPrompt: true } : { notice: { hide_full_access_warning: true } });
  }
});

test("Claude welcome and directory trust preserve authentication, unrelated projects and permissions", async t => {
  const f = await fixture(t, "claude");
  const original = { oauthAccount: { fixture: "private-account" }, customApiKeyResponses: { approved: ["private-key-hash"] }, projects: { other: { hasTrustDialogAccepted: false } } };
  await writeFile(f.file(".claude.json"), JSON.stringify(original));
  const settings = { permissions: { defaultMode: "plan" }, env: { ANTHROPIC_AUTH_TOKEN: "private-fixture" }, hooks: { Stop: [] } };
  await writeFile(f.file("settings.json"), JSON.stringify(settings));
  f.record.startup.skipWelcome = true;
  await prepareCliStartup(f.record);
  const saved = JSON.parse(await readFile(f.file(".claude.json"), "utf8"));
  const key = (await realpath(f.record.cwd)).replaceAll(path.sep, "/");
  assert.equal(saved.projects[key].hasTrustDialogAccepted, true); assert.equal(saved.hasCompletedOnboarding, true);
  assert.deepEqual(saved.oauthAccount, original.oauthAccount); assert.deepEqual(saved.customApiKeyResponses, original.customApiKeyResponses);
  assert.deepEqual(saved.projects.other, original.projects.other);
  assert.deepEqual(JSON.parse(await readFile(f.file("settings.json"), "utf8")), settings);
});

test("trust from a nested directory uses the native Git repository root", async t => {
  const f = await fixture(t, "claude");
  execFileSync("git", ["-C", f.record.cwd, "init", "--quiet"], { windowsHide: true, stdio: "pipe" });
  const root = await realpath(f.record.cwd);
  f.record.cwd = path.join(f.record.cwd, "nested"); await mkdir(f.record.cwd);
  await prepareCliStartup(f.record);
  const saved = JSON.parse(await readFile(f.file(".claude.json"), "utf8"));
  assert.deepEqual(Object.keys(saved.projects), [root.replaceAll(path.sep, "/")]);
});

test("unsafe or unresolved Git roots never gain a guessed trust entry", async t => {
  const f = await fixture(t, "codex");
  await assert.rejects(startupTrustDirectory(f.record.cwd, { exec: async () => { throw Object.assign(new Error("private path"), { code: 128, stderr: "fatal: detected dubious ownership" }); } }), { code: "invalid_cli_configuration" });
  await assert.rejects(startupTrustDirectory(f.record.cwd, { exec: async () => ({ stdout: f.record.homeDirectory + "\n" }) }), { code: "invalid_cli_configuration" });
});

test("a corrupt config or non-owned home is never replaced", async t => {
  const f = await fixture(t, "claude");
  await writeFile(f.file(".claude.json"), "private invalid JSON");
  await assert.rejects(prepareCliStartup(f.record), { code: "invalid_cli_configuration" });
  assert.equal(await readFile(f.file(".claude.json"), "utf8"), "private invalid JSON");
  await assert.rejects(prepareCliStartup({ ...f.record, homeDirectory: f.directory }), { code: "invalid_cli_configuration" });
  assert.equal(await readFile(f.file(".claude.json"), "utf8"), "private invalid JSON");
});
