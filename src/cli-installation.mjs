import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Bridge's CLI installation root stores the per-window CLI homes and optional addons it owns.
// It is one place a native executable may live, never the only one, so discovery also covers
// explicit Bridge overrides, common npm installations and absolute PATH entries.
const defaultRoot = [".agent-bridge", "cli"];
const codexVendorBin = path.join("vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");

const userHome = (env) => env.USERPROFILE || os.homedir();
const setting = (value) => typeof value === "string" && value.trim() ? value.trim() : null;
const comparable = (value, platform) => platform === "win32" ? value.toLowerCase() : value;
const binary = (name, platform) => platform === "win32" ? `${name}.exe` : name;
const isFile = (target) => stat(target).then((entry) => entry.isFile(), () => false);

// An explicit installationRoot or KELIVO_BRIDGE_CLI_HOME wins. An unconfigured installation
// stays inside the current user's profile, independent of drive.
export function resolveInstallationRoot({ installationRoot, env = process.env } = {}) {
  const configured = setting(installationRoot) ?? setting(env.KELIVO_BRIDGE_CLI_HOME);
  return configured ? path.resolve(configured) : path.resolve(userHome(env), ...defaultRoot);
}

// Known layouts inside one node_modules directory. Native CLI platform packages can be
// hoisted beside their parent or nested under it. Only the current Windows x64
// vendor layout is known; no other platform or ARM layout is claimed, and the candidate is
// offered on any host exactly as before rather than adding new platform support.
// Nothing here parses or runs a shim.
function npmLayout(agentType, nodeModules, platform, source) {
  if (agentType === "antigravity") return [];
  if (agentType === "claude") {
    const candidates = [{ path: path.join(nodeModules, "@anthropic-ai", "claude-code", "bin", binary("claude", platform)), source }];
    if (platform === "win32") {
      const native = path.join("@anthropic-ai", "claude-code-win32-x64", "claude.exe");
      candidates.push({ path: path.join(nodeModules, native), source },
        { path: path.join(nodeModules, "@anthropic-ai", "claude-code", "node_modules", native), source: `${source}_nested` });
    }
    return candidates;
  }
  return [
    { path: path.join(nodeModules, "@openai", "codex-win32-x64", codexVendorBin), source },
    { path: path.join(nodeModules, "@openai", "codex", "node_modules", "@openai", "codex-win32-x64", codexVendorBin), source: `${source}_nested` },
  ];
}

// Absolute PATH entries only, deduplicated. PATH is already a finite list, so every entry is
// considered: an installation further along PATH must not be skipped. No entry is expanded,
// no directory is listed, and no drive is scanned.
function pathDirectories(env, platform) {
  const delimiter = platform === "win32" ? ";" : ":";
  const seen = new Set();
  const directories = [];
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() !== "path" || typeof env[key] !== "string") continue;
    for (const raw of env[key].split(delimiter)) {
      const entry = raw.trim().replace(/^"(.*)"$/s, "$1").trim();
      if (!entry || !path.isAbsolute(entry)) continue;
      const resolved = path.resolve(entry);
      const identity = comparable(resolved, platform);
      if (seen.has(identity)) continue;
      seen.add(identity);
      directories.push(resolved);
    }
  }
  return directories;
}

function installedCandidates(agentType, installationRoot, env, platform) {
  const candidates = [...npmLayout(agentType, path.join(installationRoot, "node_modules"), platform, "installation")];
  // The documented global prefix on Windows. A custom prefix is reached through PATH instead.
  if (setting(env.APPDATA)) {
    candidates.push(...npmLayout(agentType, path.join(env.APPDATA, "npm", "node_modules"), platform, "npm_global"));
  }
  if (agentType === "claude") {
    candidates.push({ path: path.join(userHome(env), ".local", "bin", binary("claude", platform)), source: "user_install" });
  }
  if (agentType === "antigravity") {
    candidates.push({ path: path.join(userHome(env), ".local", "bin", binary("agy", platform)), source: "user_install" });
  }
  return candidates;
}

// Ordered, already validated candidates. Known Bridge overrides and installed native layouts
// precede ambient PATH so an inherited Desktop environment cannot win by accident.
export function nativeExecutableCandidates(agentType, { installationRoot, env = process.env, platform = process.platform } = {}) {
  const root = resolveInstallationRoot({ installationRoot, env });
  const overrides = agentType === "antigravity"
    ? [{ path: setting(env.CLI_LINK_AGY_BIN), source: "bridge_override" }]
    : agentType === "codex"
    // CODEX_BIN is deliberately absent: Codex Desktop exports its own bundled executable there.
    ? [{ path: setting(env.KELIVO_BRIDGE_CODEX_BIN), source: "bridge_override" }]
    : [{ path: setting(env.KELIVO_BRIDGE_CLAUDE_BIN), source: "bridge_override" },
      { path: setting(env.CLAUDE_BIN), source: "configured" }];
  const inherited = agentType === "codex" && setting(env.CODEX_BIN)
    ? comparable(path.resolve(env.CODEX_BIN.trim()), platform) : null;
  const ambient = pathDirectories(env, platform).flatMap((directory) => [
    { path: path.join(directory, binary(agentType === "antigravity" ? "agy" : agentType, platform)), source: "path" },
    // A PATH prefix, including a custom npm prefix, commonly holds only a .cmd shim while the
    // native executable sits in that prefix's own npm layout.
    ...npmLayout(agentType, path.join(directory, "node_modules"), platform, "path_npm"),
  ]).filter((candidate) => comparable(candidate.path, platform) !== inherited);
  const seen = new Set();
  return [...overrides, ...installedCandidates(agentType, root, env, platform), ...ambient]
    .filter((candidate) => {
      if (!candidate.path || !path.isAbsolute(candidate.path)) return false;
      // Windows execution stays on a real .exe; a .cmd/.bat/.ps1 shell shim is never launched.
      if (platform === "win32" && !/\.exe$/i.test(candidate.path)) return false;
      const identity = comparable(candidate.path, platform);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
}

export async function resolveNativeExecutable(agentType, { installationRoot, env = process.env,
  platform = process.platform, exists = isFile } = {}) {
  for (const candidate of nativeExecutableCandidates(agentType, { installationRoot, env, platform })) {
    if (await exists(candidate.path)) return candidate;
  }
  return null;
}
