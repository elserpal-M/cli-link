import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

// Never search the working directory or PATH for a browser executable.
export async function tryOpenAppWindow(port, { platform = process.platform, env = process.env,
  exists = existsSync, spawnImpl = spawn } = {}) {
  if (platform !== "win32" || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  const roots = new Set([env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]);
  for (const browser of ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"]) {
    for (const root of roots) {
      if (!root || !path.win32.isAbsolute(root)) continue;
      const executable = path.win32.join(root, browser);
      if (!exists(executable)) continue;
      try {
        // Wait for process creation, not for the user to close the window.
        await new Promise((resolve, reject) => {
          const child = spawnImpl(executable, [`--app=http://127.0.0.1:${port}/`], { detached: true, stdio: "ignore" });
          child.once("error", reject);
          child.once("spawn", () => { child.unref(); resolve(); });
        });
        return true;
      } catch { /* Try the next installation, then let the launcher use its default browser. */ }
    }
  }
  return false;
}
