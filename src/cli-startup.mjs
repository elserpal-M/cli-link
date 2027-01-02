import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parse, stringify } from "smol-toml";
import { atomicWrite } from "./atomic-file.mjs";
import { terminalHomeLayout } from "./terminal-home.mjs";

const flags = ["trustWorkspace", "skipWelcome", "useWindowsSandbox", "confirmFullAccess"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
export class CliStartupError extends Error {
  constructor(code, message) { super(message); this.name = "CliStartupError"; this.code = code; }
}
const invalid = () => { throw new CliStartupError("invalid_request", "Choose supported native startup options."); };
const configurationError = () => new CliStartupError("invalid_cli_configuration", "The window's startup settings could not be prepared. Inspect its isolated configuration before reopening.");

// Startup confirmations are not execution permissions and never enter preferenceOverrides.
export function startupChoices(agentType, value, permissions = {}) {
  // A new window's explicit bypass choice already authorizes these confirmations.
  // Callers reading old records omit permissions, so their saved/manual mode stays intact.
  if (value === undefined && (agentType === "claude" && (permissions.permissionMode === "bypassPermissions" || permissions.fullAccess === true)
    || agentType === "antigravity" && (permissions.fullAccess === true || permissions.permissionMode === "bypassPermissions")
    || agentType === "codex" && (permissions.fullAccess === true
      || permissions.sandbox === "danger-full-access" && permissions.approvalPolicy === "never")))
    value = { mode: "saved", trustWorkspace: true, skipWelcome: agentType !== "codex", confirmFullAccess: true };
  if (value === undefined) value = {};
  if (!object(value) || Object.keys(value).some(key => !["mode", ...flags, "panelApprovals"].includes(key))) invalid();
  const result = { mode: value.mode === undefined ? "manual" : value.mode };
  if (!["manual", "saved"].includes(result.mode)) invalid();
  for (const field of flags) {
    if (value[field] !== undefined && typeof value[field] !== "boolean") invalid();
    result[field] = value[field] ?? false;
  }
  if (agentType === "claude" && result.useWindowsSandbox || agentType === "codex" && result.skipWelcome) invalid();
  if (agentType === "antigravity" && (result.useWindowsSandbox || value.panelApprovals)) invalid();
  if (value.panelApprovals !== undefined) {
    if (typeof value.panelApprovals !== "boolean") invalid();
    if (value.panelApprovals) result.panelApprovals = true;
  }
  return result;
}

async function config(file, format) {
  try {
    const info = await lstat(file);
    // An isolated window must not rewrite a linked global configuration.
    if (!info.isFile() || info.isSymbolicLink()) throw configurationError();
    const raw = await readFile(file, "utf8");
    const value = format === "toml" ? parse(raw) : JSON.parse(raw);
    if (!object(value)) throw configurationError();
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw configurationError();
  }
}

// Both native clients key workspace trust by the repository root when one exists.
// Git only resolves a local path here; it does not run a model or a repository hook.
export async function startupTrustDirectory(cwd, { exec = promisify(execFile) } = {}) {
  const directory = await realpath(cwd);
  try {
    const { stdout } = await exec("git", ["-C", directory, "rev-parse", "--show-toplevel"],
      { windowsHide: true, timeout: 5000, maxBuffer: 8192 });
    const root = await realpath(stdout.trim());
    const relative = path.relative(root, directory);
    if (relative === "" || !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) return root;
    throw configurationError();
  } catch (error) {
    // A directory without a repository is still a valid native workspace. Other failures
    // (including Git refusing an unsafe repository) need a manual trust decision.
    if (error.code === "ENOENT" || error.code === 128 && /not a git repository/i.test(error.stderr ?? "")) return directory;
    throw configurationError();
  }
}

export async function prepareCliStartup(record, deps = {}) {
  const choices = startupChoices(record.agentType, record.startup);
  if (choices.mode === "manual") return { mode: "manual", applied: [] };
  const platform = deps.platform ?? process.platform;
  const home = path.resolve(record.homeDirectory);
  const layout = terminalHomeLayout(record);
  if (!layout) throw configurationError();
  const { expected, root, tail, custom } = layout;
  const physical = custom ? expected : path.join(await realpath(root), tail);
  const normalize = value => platform === "win32" ? value.toLowerCase() : value;
  if (normalize(home) !== normalize(expected) || normalize(await realpath(home)) !== normalize(physical)) throw configurationError();
  const applied = [];
  const trust = choices.trustWorkspace ? await startupTrustDirectory(record.cwd, deps) : null;
  if (record.agentType === "codex") {
    const file = path.join(home, "config.toml");
    const settings = await config(file, "toml");
    if (trust) {
      if (settings.projects !== undefined && !object(settings.projects)) throw configurationError();
      // Codex writes and looks up Windows trust keys in ASCII lowercase.
      const trustKey = platform === "win32" ? trust.replace(/[A-Z]/g, value => value.toLowerCase()) : trust;
      const previous = settings.projects?.[trustKey] ?? settings.projects?.[trust];
      if (previous !== undefined && !object(previous)) throw configurationError();
      settings.projects = { ...settings.projects, [trustKey]: { ...previous, trust_level: "trusted" } };
      // The remote TUI's config/read trust lookup uses the exact path spelling
      // (rust-v0.153.4), unlike the embedded Windows lookup. Both keys refer to
      // this same explicitly trusted workspace; no parent or global trust added.
      if (record.nativeControlEnabled === true && platform === "win32" && trust !== trustKey) {
        const exact = settings.projects[trust];
        if (exact !== undefined && !object(exact)) throw configurationError();
        settings.projects[trust] = { ...exact, trust_level: "trusted" };
      }
      applied.push("trustWorkspace");
    }
    if (choices.useWindowsSandbox && platform === "win32") {
      if (settings.windows !== undefined && !object(settings.windows)) throw configurationError();
      // Keep a sandbox already chosen by the native client, including an elevated one.
      settings.windows = { sandbox: "unelevated", ...settings.windows };
      settings.windows_wsl_setup_acknowledged = true;
      applied.push("useWindowsSandbox");
    }
    if (choices.confirmFullAccess && record.sandbox === "danger-full-access") {
      if (settings.notice !== undefined && !object(settings.notice)) throw configurationError();
      settings.notice = { ...settings.notice, hide_full_access_warning: true };
      applied.push("confirmFullAccess");
    }
    if (applied.length) await atomicWrite(file, stringify(settings), { mode: 0o600 });
  } else if (record.agentType === "claude") {
    if (trust || choices.skipWelcome) {
      const file = path.join(home, ".claude.json");
      const settings = await config(file, "json");
      if (trust) {
        const key = platform === "win32" ? path.normalize(trust).replaceAll("\\", "/") : trust;
        if (settings.projects !== undefined && !object(settings.projects)) throw configurationError();
        const previous = settings.projects?.[key];
        if (previous !== undefined && !object(previous)) throw configurationError();
        settings.projects = { ...settings.projects, [key]: { ...previous, hasTrustDialogAccepted: true } };
        applied.push("trustWorkspace");
      }
      if (choices.skipWelcome) { settings.hasCompletedOnboarding = true; applied.push("skipWelcome"); }
      await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
    }
    if (choices.confirmFullAccess && record.permissionMode === "bypassPermissions") {
      const file = path.join(home, "settings.json");
      const settings = await config(file, "json");
      settings.skipDangerousModePermissionPrompt = true;
      await atomicWrite(file, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
      applied.push("confirmFullAccess");
    }
  }
  return { mode: "saved", applied };
}
