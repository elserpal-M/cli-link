import assert from "node:assert/strict";
import test from "node:test";
import { prepareCodexShellEnvironment } from "../src/codex-shell.mjs";

const alias = "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps";
const runtime = "C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.fixture\\dependencies\\native\\powershell\\pwsh.exe";
const fixture = (files, working, extra = {}) => ({ platform: "win32",
  exists: async file => files.includes(file), canExecute: async file => working.includes(file),
  registeredShells: async () => [runtime], ...extra });

test("a broken Store alias is replaced only in the Codex child's environment", async () => {
  const env = { Path: `${alias};D:\\tools`, KEEP: "same", CODEX_HOME: "D:\\session" };
  const result = await prepareCodexShellEnvironment(env, fixture([`${alias}\\pwsh.exe`, runtime], [runtime]));
  assert.equal(result.Path, `${runtime.slice(0, -9)};${env.Path}`);
  assert.equal(env.Path, `${alias};D:\\tools`);
  assert.equal(result.KEEP, env.KEEP);
  assert.equal(result.CODEX_HOME, env.CODEX_HOME);
  assert.equal(result.Path.includes(alias), true, "unrelated Windows application aliases remain reachable");
});

test("an existing non-Store PowerShell choice is preserved without probing or package discovery", async () => {
  const env = { PATH: `D:\\PowerShell;${alias}` };
  const unexpected = async () => { assert.fail("no shell process should be started"); };
  assert.equal(await prepareCodexShellEnvironment(env,
    fixture(["D:\\PowerShell\\pwsh.exe", `${alias}\\pwsh.exe`], [], { canExecute: unexpected, registeredShells: unexpected })), env);
});

test("a later portable PowerShell takes precedence over the Store alias and avoids package discovery", async () => {
  const env = { Path: `${alias};"D:\\PowerShell 7"`, PATH: "D:\\tools" };
  const file = "D:\\PowerShell 7\\pwsh.exe";
  const result = await prepareCodexShellEnvironment(env, fixture([`${alias}\\pwsh.exe`, file], [file], {
    registeredShells: async () => { assert.fail("a portable shell is already available"); },
  }));
  assert.equal(result.Path, `D:\\PowerShell 7;${env.Path};D:\\tools`);
  assert.equal(Object.hasOwn(result, "PATH"), false);
});

test("registered runtime locations are rediscovered, and unusable candidates are skipped", async () => {
  const env = { Path: alias };
  const old = runtime.replace("fixture", "old"), current = runtime.replace("fixture", "current");
  const result = await prepareCodexShellEnvironment(env,
    fixture([`${alias}\\pwsh.exe`, old, current], [current], { registeredShells: async () => [old, current] }));
  assert.ok(result.Path.startsWith(current.slice(0, -9) + ";"));
});

test("a working Store-only installation stays usable; an unavailable one fails before CLI launch", async () => {
  const env = { PATH: alias }, file = `${alias}\\pwsh.exe`;
  assert.equal(await prepareCodexShellEnvironment(env, fixture([file], [file])), env);
  await assert.rejects(prepareCodexShellEnvironment(env, fixture([file], [])), { code: "invalid_cli_configuration" });
});

test("other platforms and environments without a Store shell are unchanged", async () => {
  const env = { PATH: "/usr/bin", KEEP: "same" };
  const unexpected = async () => { assert.fail("no Windows shell lookup expected"); };
  assert.equal(await prepareCodexShellEnvironment(env, { platform: "linux", exists: unexpected }), env);
  const empty = {};
  assert.equal(await prepareCodexShellEnvironment(empty, fixture([], [])), empty);
});
