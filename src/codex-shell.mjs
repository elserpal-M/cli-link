import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const fileExists = file => lstat(file).then(info => info.isFile() || info.isSymbolicLink(), () => false);
const storePowerShell = file => /[\\/]WindowsApps[\\/](?:pwsh\.exe$|Microsoft\.PowerShell[^\\/]*(?:[\\/]|$))/i.test(file);

// Installed files only. Background metadata reads must not invoke a Store alias,
// start an Appx scan, change PATH, or require a new PowerShell installation.
export function installedPowerShellCandidates(env) {
  const paths = Object.keys(env).filter(key => key.toLowerCase() === "path")
    .flatMap(key => String(env[key] ?? "").split(";"))
    .map(value => value.trim().replace(/^"(.*)"$/, "$1"))
    .filter(value => path.win32.isAbsolute(value))
    .map(directory => path.win32.join(directory, "pwsh.exe"));
  if (env.ProgramFiles) paths.push(path.win32.join(env.ProgramFiles, "PowerShell", "7", "pwsh.exe"));
  return [...new Set(paths)].filter(file => !storePowerShell(file));
}

async function probe(file) {
  try {
    const { stdout } = await execute(file, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "'cli-link-shell-ok'"],
      { windowsHide: true, timeout: 3000, maxBuffer: 4096 });
    return stdout.trim() === "cli-link-shell-ok";
  } catch { return false; }
}

async function bundledPowerShell(env) {
  const systemShell = path.win32.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await execute(systemShell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' | Sort-Object Version -Descending | ForEach-Object { $_.InstallLocation }"],
    { windowsHide: true, timeout: 5000, maxBuffer: 16384 });
    return stdout.split(/\r?\n/).map(value => value.trim()).filter(value => path.win32.isAbsolute(value))
      .map(directory => path.win32.join(directory, "dependencies", "native", "powershell", "pwsh.exe"));
  } catch { return []; }
}

// A Store alias can stop launching while an existing CLI still holds its path.
// Select an installed PowerShell 7 for this child only, before Codex caches its
// hook shell. Leave system PATH, hook approval and the native session untouched.
export async function prepareCodexShellEnvironment(env, { platform = process.platform, exists = fileExists,
  canExecute = probe, registeredShells = bundledPowerShell } = {}) {
  if (platform !== "win32") return env;
  const keys = Object.keys(env).filter(key => key.toLowerCase() === "path");
  const entries = keys.flatMap(key => String(env[key] ?? "").split(";"));
  const directories = [...new Set(entries.map(value => value.trim().replace(/^"(.*)"$/, "$1"))
    .filter(value => path.win32.isAbsolute(value)))];
  let selected;
  for (const directory of directories) {
    const file = path.win32.join(directory, "pwsh.exe");
    if (await exists(file)) { selected = file; break; }
  }
  if (!selected || !storePowerShell(selected)) return env;
  const candidates = installedPowerShellCandidates(env);
  let replacement;
  for (const file of candidates) if (await exists(file) && await canExecute(file)) { replacement = file; break; }
  if (!replacement) {
    for (const file of await registeredShells(env)) {
      if (!storePowerShell(file) && await exists(file) && await canExecute(file)) { replacement = file; break; }
    }
  }
  if (!replacement) {
    if (await canExecute(selected)) return env;
    throw Object.assign(new Error("Windows cannot start this CLI's PowerShell. Repair PowerShell or install an available PowerShell 7 before reopening this window."),
      { code: "invalid_cli_configuration" });
  }
  const result = { ...env };
  for (const key of keys) delete result[key];
  result[keys[0] ?? "Path"] = [path.win32.dirname(replacement), ...entries].join(";");
  return result;
}
