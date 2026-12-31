import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installClaudeStopHook } from "../src/claude-stop-hook.mjs";

async function fixture(t, argumentStyle = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-stop-hook-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const userConfigDirectory = path.join(root, "user config");
  const homeDirectory = path.join(root, "terminal");
  const source = path.join(userConfigDirectory, "hooks", "stop_early_end.py");
  await mkdir(path.dirname(source), { recursive: true });
  await mkdir(homeDirectory);
  await writeFile(source, "# Synthetic installed user hook\n");
  await writeFile(path.join(path.dirname(source), ".stop_early_end.state"), "7");
  const handler = argumentStyle ? { type: "command", command: "python", args: [source], timeout: 5 }
    : { type: "command", command: `python "${source}"`, timeout: 5 };
  const globalSettings = { env: { ANTHROPIC_AUTH_TOKEN: "synthetic-secret-do-not-copy" },
    permissions: { defaultMode: "bypassPermissions" }, hooks: { Stop: [{ hooks: [handler, { type: "command", command: "unrelated-user-hook" }] }] } };
  await writeFile(path.join(userConfigDirectory, "settings.json"), JSON.stringify(globalSettings));
  const own = { permissions: { defaultMode: "default" }, env: { MY_OWN_SETTING: "kept" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "bridge-owned-hook" }] }], SessionStart: [{ hooks: [{ type: "command", command: "custom-start" }] }] } };
  await writeFile(path.join(homeDirectory, "settings.json"), JSON.stringify(own));
  return { root, source, userConfigDirectory, homeDirectory, own, globalSettings };
}

for (const argumentStyle of [false, true]) test(`copies only the installed stop add-on with isolated state (${argumentStyle ? "args" : "quoted command"})`, async (t) => {
  const f = await fixture(t, argumentStyle);
  const originalGlobal = await readFile(path.join(f.userConfigDirectory, "settings.json"), "utf8");
  const result = await installClaudeStopHook(f);
  assert.equal(result.installed, true);
  assert.equal(await readFile(result.scriptPath, "utf8"), await readFile(f.source, "utf8"));
  assert.deepEqual(await readdir(path.dirname(result.scriptPath)), ["stop_early_end.py"]);
  const savedText = await readFile(path.join(f.homeDirectory, "settings.json"), "utf8");
  const saved = JSON.parse(savedText);
  assert.deepEqual(saved.permissions, f.own.permissions);
  assert.deepEqual(saved.env, f.own.env);
  assert.deepEqual(saved.hooks.SessionStart, f.own.hooks.SessionStart);
  assert.deepEqual(saved.hooks.Stop[0], f.own.hooks.Stop[0]);
  assert.equal(saved.hooks.Stop.length, 2);
  assert.doesNotMatch(savedText, /synthetic-secret|unrelated-user-hook/);
  const installed = saved.hooks.Stop[1].hooks[0];
  assert.ok(argumentStyle ? installed.args.includes("-X") && installed.args.includes("utf8") : installed.command.includes("-X utf8"));
  assert.ok(argumentStyle ? installed.args.includes(result.scriptPath) : installed.command.includes(`"${result.scriptPath}"`));
  assert.equal(await readFile(path.join(f.userConfigDirectory, "settings.json"), "utf8"), originalGlobal);
  await writeFile(result.scriptPath, "# local customization\n");
  await installClaudeStopHook(f);
  assert.equal(await readFile(result.scriptPath, "utf8"), "# local customization\n");
  assert.equal(await readFile(path.join(f.homeDirectory, "settings.json"), "utf8"), savedText);
});

test("unconfigured add-on leaves the terminal settings and hooks alone", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.userConfigDirectory, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "unrelated" }] }] } }));
  const before = await readFile(path.join(f.homeDirectory, "settings.json"), "utf8");
  assert.deepEqual(await installClaudeStopHook(f), { installed: false, reason: "not_configured" });
  assert.equal(await readFile(path.join(f.homeDirectory, "settings.json"), "utf8"), before);
  assert.deepEqual(await readdir(f.homeDirectory), ["settings.json"]);
});

test("an existing reference to the global hook is relocated without adding a duplicate", async (t) => {
  const f = await fixture(t);
  const stop = f.globalSettings.hooks.Stop[0].hooks[0];
  await writeFile(path.join(f.homeDirectory, "settings.json"), JSON.stringify({ ...f.own,
    hooks: { ...f.own.hooks, Stop: [{ matcher: "", hooks: [stop] }] } }));
  const result = await installClaudeStopHook(f);
  const saved = JSON.parse(await readFile(path.join(f.homeDirectory, "settings.json"), "utf8"));
  assert.equal(saved.hooks.Stop.length, 1);
  assert.equal(saved.hooks.Stop[0].hooks.length, 1);
  assert.equal(saved.hooks.Stop[0].matcher, "");
  assert.ok(saved.hooks.Stop[0].hooks[0].command.includes(result.scriptPath));
  assert.ok(!saved.hooks.Stop[0].hooks[0].command.includes(f.source));
});

test("global and local registrations collapse to the existing local add-on once", async (t) => {
  const f = await fixture(t);
  const result = await installClaudeStopHook(f);
  const settingsPath = path.join(f.homeDirectory, "settings.json");
  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  saved.hooks.Stop.unshift(f.globalSettings.hooks.Stop[0]);
  await writeFile(settingsPath, JSON.stringify(saved));
  await installClaudeStopHook(f);
  const after = JSON.parse(await readFile(settingsPath, "utf8"));
  const all = after.hooks.Stop.flatMap((group) => group.hooks);
  assert.equal(all.filter((hook) => hook.command.includes("stop_early_end.py")).length, 1);
  assert.equal(all.find((hook) => hook.command.includes("stop_early_end.py")).command,
    saved.hooks.Stop.at(-1).hooks[0].command);
  assert.ok(all.some((hook) => hook.command === "bridge-owned-hook"));
  assert.ok(all.some((hook) => hook.command === "unrelated-user-hook"));
  assert.equal(await readFile(result.scriptPath, "utf8"), await readFile(f.source, "utf8"));
});

test("an older local registration gains UTF-8 mode once without copying global settings", async (t) => {
  const f = await fixture(t, true);
  const result = await installClaudeStopHook(f);
  const settingsPath = path.join(f.homeDirectory, "settings.json");
  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  saved.hooks.Stop.at(-1).hooks[0].args = [result.scriptPath];
  await writeFile(settingsPath, JSON.stringify(saved));
  await installClaudeStopHook(f);
  const once = await readFile(settingsPath, "utf8");
  assert.deepEqual(JSON.parse(once).hooks.Stop.at(-1).hooks[0].args, ["-X", "utf8", result.scriptPath]);
  await installClaudeStopHook(f);
  assert.equal(await readFile(settingsPath, "utf8"), once);
});

async function bridgeTemplate(f, configured = true) {
  const fallbackConfigDirectory = path.join(f.root, "bridge addon");
  const scriptPath = path.join(fallbackConfigDirectory, "hooks", "stop_early_end.py");
  await mkdir(path.dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, "# Synthetic saved Bridge add-on\n");
  await writeFile(path.join(path.dirname(scriptPath), ".stop_early_end.state"), "9");
  const handler = { type: "command", command: 'py.exe -3 "' + scriptPath + '"', timeout: 8 };
  const settings = { env: { ANTHROPIC_AUTH_TOKEN: "synthetic-template-secret" },
    permissions: { defaultMode: "bypassPermissions" },
    hooks: { Stop: [{ hooks: [...(configured ? [handler] : []), { type: "command", command: "unrelated-template-hook" }] }] } };
  await writeFile(path.join(fallbackConfigDirectory, "settings.json"), JSON.stringify(settings));
  return { fallbackConfigDirectory, scriptPath, handler };
}

test("an explicitly configured Bridge fallback works when the global add-on was removed", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  const globalPath = path.join(f.userConfigDirectory, "settings.json");
  await writeFile(globalPath, JSON.stringify({ ...f.globalSettings, hooks: { Stop: [] } }));
  const beforeGlobal = await readFile(globalPath, "utf8");
  const templatePath = path.join(fallback.fallbackConfigDirectory, "settings.json");
  const beforeTemplate = await readFile(templatePath, "utf8");
  const options = { ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory };
  const installed = await installClaudeStopHook(options);
  assert.equal(installed.installed, true);
  assert.equal(await readFile(installed.scriptPath, "utf8"), await readFile(fallback.scriptPath, "utf8"));
  assert.deepEqual(await readdir(path.dirname(installed.scriptPath)), ["stop_early_end.py"]);
  const localPath = path.join(f.homeDirectory, "settings.json");
  const savedText = await readFile(localPath, "utf8");
  const saved = JSON.parse(savedText);
  assert.deepEqual(saved.env, f.own.env);
  assert.deepEqual(saved.permissions, f.own.permissions);
  assert.deepEqual(saved.hooks.SessionStart, f.own.hooks.SessionStart);
  assert.equal(saved.hooks.Stop.at(-1).hooks[0].command, 'py.exe -3 -X utf8 "' + installed.scriptPath + '"');
  assert.doesNotMatch(savedText, /synthetic-template-secret|unrelated-template-hook/);
  assert.equal(await readFile(globalPath, "utf8"), beforeGlobal);
  assert.equal(await readFile(templatePath, "utf8"), beforeTemplate);
  await installClaudeStopHook(options);
  assert.equal(await readFile(localPath, "utf8"), savedText);
});

test("a configured global add-on takes priority over the Bridge fallback", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  const installed = await installClaudeStopHook({ ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory });
  assert.equal(await readFile(installed.scriptPath, "utf8"), await readFile(f.source, "utf8"));
  const saved = JSON.parse(await readFile(path.join(f.homeDirectory, "settings.json"), "utf8"));
  assert.equal(saved.hooks.Stop.at(-1).hooks[0].command, 'python -X utf8 "' + installed.scriptPath + '"');
  await writeFile(path.join(fallback.fallbackConfigDirectory, "settings.json"), "invalid unused fallback");
  assert.equal((await installClaudeStopHook({ ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory })).installed, true);
});

test("unconfigured or unrequested templates cannot enable an add-on from its script alone", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  await writeFile(path.join(f.userConfigDirectory, "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
  const localPath = path.join(f.homeDirectory, "settings.json");
  const before = await readFile(localPath, "utf8");
  const check = async (extra = {}) => {
    assert.deepEqual(await installClaudeStopHook({ ...f, ...extra }), { installed: false, reason: "not_configured" });
    assert.equal(await readFile(localPath, "utf8"), before);
    assert.deepEqual(await readdir(f.homeDirectory), ["settings.json"]);
  };
  await check();
  await check({ fallbackConfigDirectory: path.join(f.root, "missing-template") });
  await bridgeTemplate(f, false);
  await check({ fallbackConfigDirectory: fallback.fallbackConfigDirectory });
  await rm(path.join(fallback.fallbackConfigDirectory, "settings.json"));
  await check({ fallbackConfigDirectory: fallback.fallbackConfigDirectory });
});

test("fallback installation keeps one local add-on when old global and template references coexist", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  const localScript = path.join(f.homeDirectory, "hooks", "stop_early_end.py");
  const localPath = path.join(f.homeDirectory, "settings.json");
  const localHook = { type: "command", command: 'py.exe -3 "' + localScript + '"', timeout: 11 };
  await writeFile(localPath, JSON.stringify({ ...f.own, hooks: { ...f.own.hooks,
    Stop: [...f.own.hooks.Stop, { hooks: [f.globalSettings.hooks.Stop[0].hooks[0], fallback.handler, localHook] }] } }));
  await writeFile(path.join(f.userConfigDirectory, "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
  await installClaudeStopHook({ ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory });
  const saved = JSON.parse(await readFile(localPath, "utf8"));
  const all = saved.hooks.Stop.flatMap((group) => group.hooks);
  const addOns = all.filter((hook) => hook.command.includes("stop_early_end.py"));
  assert.equal(addOns.length, 1);
  assert.equal(addOns[0].command, 'py.exe -3 -X utf8 "' + localScript + '"');
  assert.equal(addOns[0].timeout, 11);
  assert.ok(all.some((hook) => hook.command === "bridge-owned-hook"));
  assert.deepEqual(await readdir(path.dirname(localScript)), ["stop_early_end.py"]);
});

for (const damage of ["missing script", "invalid JSON", "invalid Stop shape"]) {
  test("an optional global source with " + damage + " is unavailable and can use an explicit fallback", async (t) => {
    const f = await fixture(t);
    const globalPath = path.join(f.userConfigDirectory, "settings.json");
    if (damage === "missing script") await rm(f.source);
    else if (damage === "invalid JSON") await writeFile(globalPath, "private-synthetic-invalid-settings");
    else await writeFile(globalPath, JSON.stringify({ hooks: { Stop: { hooks: f.globalSettings.hooks.Stop[0].hooks } } }));
    const beforeGlobal = await readFile(globalPath, "utf8");
    const localPath = path.join(f.homeDirectory, "settings.json");
    const beforeLocal = await readFile(localPath, "utf8");
    assert.deepEqual(await installClaudeStopHook(f), { installed: false, reason: "not_configured" });
    assert.equal(await readFile(localPath, "utf8"), beforeLocal);
    assert.deepEqual(await readdir(f.homeDirectory), ["settings.json"]);
    const fallback = await bridgeTemplate(f);
    const installed = await installClaudeStopHook({ ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory });
    assert.equal(installed.installed, true);
    assert.equal(await readFile(installed.scriptPath, "utf8"), await readFile(fallback.scriptPath, "utf8"));
    const saved = JSON.parse(await readFile(localPath, "utf8"));
    assert.deepEqual(saved.env, f.own.env);
    assert.deepEqual(saved.permissions, f.own.permissions);
    assert.equal(saved.hooks.Stop.at(-1).hooks[0].command, 'py.exe -3 -X utf8 "' + installed.scriptPath + '"');
    assert.equal(await readFile(globalPath, "utf8"), beforeGlobal);
  });
}

test("a damaged fallback cannot enable the surviving script when neither source is configured", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  await writeFile(path.join(f.userConfigDirectory, "settings.json"), JSON.stringify({ hooks: { Stop: [] } }));
  const templatePath = path.join(fallback.fallbackConfigDirectory, "settings.json");
  const localPath = path.join(f.homeDirectory, "settings.json");
  const before = await readFile(localPath, "utf8");
  for (const content of ["broken fallback JSON", '{"hooks":{"Stop":{}}}']) {
    await writeFile(templatePath, content);
    assert.deepEqual(await installClaudeStopHook({ ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory }),
      { installed: false, reason: "not_configured" });
    assert.equal(await readFile(localPath, "utf8"), before);
    assert.deepEqual(await readdir(f.homeDirectory), ["settings.json"]);
  }
});

test("local home configuration and destination write failures remain errors", async (t) => {
  const f = await fixture(t);
  const fallback = await bridgeTemplate(f);
  const options = { ...f, fallbackConfigDirectory: fallback.fallbackConfigDirectory };
  const localPath = path.join(f.homeDirectory, "settings.json");
  await writeFile(localPath, "invalid local settings");
  await assert.rejects(installClaudeStopHook(options), SyntaxError);
  assert.equal(await readFile(localPath, "utf8"), "invalid local settings");
  const validLocal = JSON.stringify(f.own);
  await writeFile(localPath, validLocal);
  const occupiedDestination = path.join(f.homeDirectory, "hooks");
  await writeFile(occupiedDestination, "local file retained");
  await assert.rejects(installClaudeStopHook(options));
  assert.equal(await readFile(occupiedDestination, "utf8"), "local file retained");
  assert.equal(await readFile(localPath, "utf8"), validLocal);
});
