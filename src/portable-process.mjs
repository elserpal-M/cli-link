import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fail } from "./portable-package.mjs";

// Win32_Process.Create receives a command line directly, without cmd.exe.
export function quoteWindowsArgument(value) {
  return '"' + String(value).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}

export async function startIndependentProcess(executable, args, { cwd, platform = process.platform, exec = promisify(execFile), spawnImpl = spawn } = {}) {
  if (platform !== "win32") {
    const child = spawnImpl(executable, args, { cwd, detached: true, stdio: "ignore" });
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
    return child.pid;
  }
  // detached:true alone still inherits the launching application's Windows Job.
  // WMI starts it as the Windows account, outside that Job. Installation and
  // data roots travel in the arguments; a caller's temporary profile does not.
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = fileURLToPath(new URL("../scripts/start-independent.ps1", import.meta.url));
  try {
    const { stdout } = await exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-CommandLine", [executable, ...args].map(quoteWindowsArgument).join(" "), "-WorkingDirectory", cwd],
    { windowsHide: true, timeout: 15000, maxBuffer: 4096 });
    const result = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    if (result.returnValue !== 0 || !Number.isInteger(result.pid) || result.pid < 1) throw fail("host_start_failed");
    return result.pid;
  } catch { throw fail("host_start_failed"); }
}
