import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fail } from "./portable-package.mjs";

const executeFile = promisify(execFile);

export async function createPortableShortcuts(installRoot, { execute = executeFile, platform = process.platform, app = false, desktopDirectory, programsDirectory } = {}) {
  if (platform !== "win32") throw fail("shortcuts_windows_only");
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
    fileURLToPath(new URL("../scripts/create-shortcuts.ps1", import.meta.url)), "-InstallRoot", path.resolve(installRoot)];
  if (app) args.push("-App");
  if (desktopDirectory !== undefined) args.push("-DesktopDirectory", path.resolve(desktopDirectory));
  if (programsDirectory !== undefined) args.push("-ProgramsDirectory", path.resolve(programsDirectory));
  try {
    const { stdout } = await execute(powershell, args, { windowsHide: true, encoding: "utf8", timeout: 15000, maxBuffer: 16384 });
    const result = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    if (![result.created, result.updated, result.skipped].every(value => Number.isInteger(value) && value >= 0)
      || result.created + result.updated + result.skipped !== 2) throw new Error("invalid_shortcut_result");
    return { created: result.created, updated: result.updated, skipped: result.skipped };
  } catch { throw fail("shortcut_creation_failed"); }
}
