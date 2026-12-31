import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { nativeExecutableCandidates, resolveInstallationRoot, resolveNativeExecutable } from "../src/cli-installation.mjs";

const windows = { skip: process.platform === "win32" ? false : "Windows executable rules" };
const codexVendor = path.join("@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
const codexNested = path.join("@openai", "codex", "node_modules", codexVendor);
const claudeBin = path.join("@anthropic-ai", "claude-code", "bin", "claude.exe");
const claudeNative = path.join("@anthropic-ai", "claude-code-win32-x64", "claude.exe");
const claudeNested = path.join("@anthropic-ai", "claude-code", "node_modules", claudeNative);
// Fixtures never spread process.env: an inherited PATH or APPDATA must not reach discovery.
const base = (extra = {}) => ({ USERPROFILE: path.join(os.tmpdir(), "bridge-discovery-profile"), ...extra });
const listing = (agentType, env, installationRoot) =>
  nativeExecutableCandidates(agentType, { installationRoot, env, platform: "win32" });
const paths = (agentType, env, installationRoot) => listing(agentType, env, installationRoot).map((candidate) => candidate.path);
const sources = (agentType, env, installationRoot) => listing(agentType, env, installationRoot).map((candidate) => candidate.source);

async function temporary(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-cli-installation-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test("an unconfigured installation stays in the current user's profile on any drive", () => {
  const profile = path.join(os.tmpdir(), "bridge-profile-on-any-drive");
  assert.equal(resolveInstallationRoot({ env: { USERPROFILE: profile } }), path.join(profile, ".agent-bridge", "cli"));
  assert.equal(resolveInstallationRoot({ env: {} }), path.join(os.homedir(), ".agent-bridge", "cli"));
  assert.doesNotMatch(resolveInstallationRoot({ env: {} }), /AI_Tools|codex-cli/);
  // A blank variable is unset, not the process working directory.
  assert.equal(resolveInstallationRoot({ env: { USERPROFILE: profile, KELIVO_BRIDGE_CLI_HOME: "   " } }),
    path.join(profile, ".agent-bridge", "cli"));
});

test("an explicit root outranks the environment, which outranks the default", () => {
  const profile = path.join(os.tmpdir(), "bridge-precedence-profile");
  const configured = path.join(os.tmpdir(), "bridge-configured-root");
  const explicit = path.join(os.tmpdir(), "bridge-explicit-root");
  const env = { USERPROFILE: profile, KELIVO_BRIDGE_CLI_HOME: configured };
  assert.equal(resolveInstallationRoot({ installationRoot: explicit, env }), explicit);
  assert.equal(resolveInstallationRoot({ env }), configured);
  assert.equal(resolveInstallationRoot({ env: { USERPROFILE: profile } }), path.join(profile, ".agent-bridge", "cli"));
});

test("known Codex candidates precede ambient PATH and never include the inherited Desktop executable", windows, () => {
  const root = "C:\\bridge\\cli";
  const appdata = "C:\\Users\\someone\\AppData\\Roaming";
  const desktop = "C:\\Users\\someone\\.codex\\bundled-codex.exe";
  const env = base({ KELIVO_BRIDGE_CODEX_BIN: "C:\\explicit\\codex.exe", CODEX_BIN: desktop,
    APPDATA: appdata, PATH: ["C:\\Users\\someone\\.codex", "C:\\tools\\bin"].join(";") });
  assert.deepEqual(paths("codex", env, root), [
    "C:\\explicit\\codex.exe",
    path.join(root, "node_modules", codexVendor),
    path.join(root, "node_modules", codexNested),
    path.join(appdata, "npm", "node_modules", codexVendor),
    path.join(appdata, "npm", "node_modules", codexNested),
    "C:\\Users\\someone\\.codex\\codex.exe",
    path.join("C:\\Users\\someone\\.codex", "node_modules", codexVendor),
    path.join("C:\\Users\\someone\\.codex", "node_modules", codexNested),
    "C:\\tools\\bin\\codex.exe",
    path.join("C:\\tools\\bin", "node_modules", codexVendor),
    path.join("C:\\tools\\bin", "node_modules", codexNested),
  ]);
  assert.deepEqual(sources("codex", env, root).slice(0, 5),
    ["bridge_override", "installation", "installation_nested", "npm_global", "npm_global_nested"]);
  assert.deepEqual(new Set(sources("codex", env, root).slice(5)), new Set(["path", "path_npm", "path_npm_nested"]));
  // The inherited variable is neither a candidate nor reachable again through its own directory.
  assert.ok(!paths("codex", env, root).some((candidate) => candidate.toLowerCase() === desktop.toLowerCase()));
  const shadowed = paths("codex", base({ CODEX_BIN: "C:\\tools\\bin\\codex.exe", PATH: "C:\\tools\\bin;C:\\other\\bin" }), root);
  assert.ok(!shadowed.includes("C:\\tools\\bin\\codex.exe"));
  assert.ok(shadowed.includes("C:\\other\\bin\\codex.exe"));
  assert.ok(shadowed.includes(path.join("C:\\tools\\bin", "node_modules", codexVendor)));
});

test("a Bridge Claude override outranks CLAUDE_BIN while the existing candidates are kept", windows, () => {
  const root = "C:\\bridge\\cli";
  const appdata = "C:\\Users\\someone\\AppData\\Roaming";
  const env = base({ USERPROFILE: "C:\\Users\\someone", KELIVO_BRIDGE_CLAUDE_BIN: "C:\\explicit\\claude.exe",
    CLAUDE_BIN: "C:\\configured\\claude.exe", APPDATA: appdata, PATH: "C:\\tools\\bin" });
  assert.deepEqual(paths("claude", env, root), [
    "C:\\explicit\\claude.exe",
    "C:\\configured\\claude.exe",
    path.join(root, "node_modules", claudeBin),
    path.join(root, "node_modules", claudeNative),
    path.join(root, "node_modules", claudeNested),
    path.join(appdata, "npm", "node_modules", claudeBin),
    path.join(appdata, "npm", "node_modules", claudeNative),
    path.join(appdata, "npm", "node_modules", claudeNested),
    "C:\\Users\\someone\\.local\\bin\\claude.exe",
    "C:\\tools\\bin\\claude.exe",
    path.join("C:\\tools\\bin", "node_modules", claudeBin),
    path.join("C:\\tools\\bin", "node_modules", claudeNative),
    path.join("C:\\tools\\bin", "node_modules", claudeNested),
  ]);
  assert.deepEqual(sources("claude", env, root),
    ["bridge_override", "configured", "installation", "installation", "installation_nested", "npm_global", "npm_global", "npm_global_nested", "user_install", "path", "path_npm", "path_npm", "path_npm_nested"]);
});

test("Windows discovery keeps real executables and rejects shell shims and relative paths", windows, () => {
  const root = "C:\\bridge\\cli";
  for (const shim of ["C:\\shims\\claude.cmd", "C:\\shims\\claude.bat", "C:\\shims\\claude.ps1", "claude.exe", ".\\claude.exe"]) {
    const candidates = paths("claude", base({ KELIVO_BRIDGE_CLAUDE_BIN: shim }), root);
    assert.ok(!candidates.includes(shim), shim);
    assert.ok(candidates.every((candidate) => /\.exe$/i.test(candidate) && path.isAbsolute(candidate)), shim);
  }
  // A prefix holding only a shim still contributes its .exe name and its npm layout, which are
  // then decided by the file check rather than by parsing or running the shim.
  assert.deepEqual(paths("claude", base({ PATH: "C:\\shims" }), root).filter((candidate) => candidate.startsWith("C:\\shims")),
    ["C:\\shims\\claude.exe", path.join("C:\\shims", "node_modules", claudeBin),
      path.join("C:\\shims", "node_modules", claudeNative), path.join("C:\\shims", "node_modules", claudeNested)]);
});

test("PATH parsing accepts any variable case, quoted entries and spaces, and keeps every entry", windows, () => {
  const root = "C:\\bridge\\cli";
  const prefix = "C:\\Program Files\\Codex CLI";
  const entries = paths("codex", base({ Path: `"${prefix}"; C:\\tools\\bin ;;relative\\bin;C:\\TOOLS\\BIN` }), root)
    .filter((candidate) => !candidate.startsWith(root));
  assert.deepEqual(entries, [
    path.join(prefix, "codex.exe"),
    path.join(prefix, "node_modules", codexVendor),
    path.join(prefix, "node_modules", codexNested),
    "C:\\tools\\bin\\codex.exe",
    path.join("C:\\tools\\bin", "node_modules", codexVendor),
    path.join("C:\\tools\\bin", "node_modules", codexNested),
  ]);
  // A long PATH is not truncated: an installation near its end stays discoverable.
  const many = [...Array.from({ length: 200 }, (unused, index) => `C:\\dir${index}`), prefix].join(";");
  assert.ok(paths("codex", base({ PATH: many }), root).includes(path.join(prefix, "node_modules", codexVendor)));
});

test("a custom npm prefix with spaces resolves its native executable behind a shim", windows, async (t) => {
  const directory = await temporary(t);
  const prefix = path.join(directory, "Custom Prefix", "npm");
  const native = path.join(prefix, "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  await mkdir(path.dirname(native), { recursive: true });
  await writeFile(native, "Synthetic native placeholder; never execute.");
  await writeFile(path.join(prefix, "codex.cmd"), "@echo Synthetic shim; never execute.\n");
  const found = await resolveNativeExecutable("codex", { installationRoot: path.join(directory, "cli"), platform: "win32",
    env: base({ USERPROFILE: directory, PATH: `${path.join(directory, "empty")};${prefix}` }) });
  assert.equal(found.path, native);
  assert.equal(found.source, "path_npm");
  const nestedPrefix = path.join(directory, "Nested Prefix");
  const nested = path.join(nestedPrefix, "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  await mkdir(path.dirname(nested), { recursive: true });
  await writeFile(nested, "Synthetic native placeholder; never execute.");
  const nestedFound = await resolveNativeExecutable("codex", { installationRoot: path.join(directory, "cli"), platform: "win32",
    env: base({ USERPROFILE: directory, PATH: nestedPrefix }) });
  assert.equal(nestedFound.path, nested);
  assert.equal(nestedFound.source, "path_npm_nested");
});

test("Claude resolves hoisted and nested native packages when its bin entry is absent", windows, async (t) => {
  const directory = await temporary(t);
  for (const [name, layout, source] of [["hoisted", claudeNative, "path_npm"], ["nested", claudeNested, "path_npm_nested"]]) {
    const prefix = path.join(directory, `${name} npm prefix`);
    const native = path.join(prefix, "node_modules", layout);
    await mkdir(path.dirname(native), { recursive: true });
    await writeFile(native, "Synthetic native placeholder; never execute.");
    await writeFile(path.join(prefix, "claude.ps1"), "throw 'Synthetic shim; never execute.'\n");
    const options = { installationRoot: path.join(directory, "cli"), platform: "win32", env: base({ USERPROFILE: directory, PATH: prefix }) };
    const found = await resolveNativeExecutable("claude", options);
    assert.equal(found.path, native);
    assert.equal(found.source, source);
    const installed = path.join(prefix, "node_modules", claudeBin);
    await mkdir(path.dirname(installed), { recursive: true });
    await writeFile(installed, "Synthetic canonical native placeholder; never execute.");
    assert.equal((await resolveNativeExecutable("claude", options)).path, installed);
  }
});

test("resolution returns the first candidate that is a real file and reports nothing otherwise", windows, async (t) => {
  const directory = await temporary(t);
  const root = path.join(directory, "cli");
  const installed = path.join(root, "node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
  const env = base({ USERPROFILE: directory });
  assert.equal(await resolveNativeExecutable("codex", { installationRoot: root, env, platform: "win32" }), null);
  await mkdir(path.dirname(installed), { recursive: true });
  await writeFile(installed, "Synthetic native placeholder; never execute.");
  const found = await resolveNativeExecutable("codex", { installationRoot: root, env, platform: "win32" });
  assert.equal(found.path, installed);
  assert.equal(found.source, "installation");
  // A directory in an executable's place is not accepted.
  const directoryCandidate = path.join(directory, "shadow", "codex.exe");
  await mkdir(directoryCandidate, { recursive: true });
  const overridden = await resolveNativeExecutable("codex", { installationRoot: root, platform: "win32",
    env: base({ USERPROFILE: directory, KELIVO_BRIDGE_CODEX_BIN: directoryCandidate }) });
  assert.equal(overridden.path, installed);
});

test("discovery checks each candidate once and never spawns a lookup", windows, async () => {
  const env = base({ APPDATA: "C:\\Users\\someone\\AppData\\Roaming",
    PATH: Array.from({ length: 200 }, (unused, index) => `C:\\dir${index}`).join(";") });
  const checked = [];
  const found = await resolveNativeExecutable("claude", { installationRoot: "C:\\bridge\\cli", platform: "win32", env,
    exists: async (candidate) => { checked.push(candidate); return false; } });
  assert.equal(found, null);
  assert.equal(new Set(checked).size, checked.length);
  assert.deepEqual(checked, nativeExecutableCandidates("claude", { installationRoot: "C:\\bridge\\cli", env, platform: "win32" })
    .map((candidate) => candidate.path));
  // Bounded by PATH itself rather than by an arbitrary cap.
  assert.ok(checked.length > 64 && checked.length <= 7 + 200 * 4, `got ${checked.length}`);
});
