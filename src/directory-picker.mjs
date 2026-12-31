import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/select-directory.ps1", import.meta.url));
const failure = (code) => Object.assign(new Error(code), { code });

export function createDirectoryPicker({ platform = process.platform, run = execFile, timeoutMs = 300_000 } = {}) {
  let busy = false;
  return async ({ initialPath = "", language = "en", signal } = {}) => {
    if (platform !== "win32") throw failure("directory_picker_unavailable");
    if (busy) throw failure("directory_picker_busy");
    if (signal?.aborted) throw failure("directory_picker_cancelled");
    busy = true;
    try {
      const env = Object.fromEntries(["SystemRoot", "WINDIR", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATH"]
        .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
      env.KELIVO_BRIDGE_DIRECTORY_INITIAL = initialPath;
      env.KELIVO_BRIDGE_DIRECTORY_TITLE = language === "zh" ? "选择项目文件夹" : "Select project folder";
      const command = path.win32.join(env.SystemRoot || env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const output = await new Promise((resolve, reject) => {
        let child;
        const abort = () => child?.kill();
        child = run(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", script], {
          env, windowsHide: true, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024,
        }, (error, stdout) => {
          signal?.removeEventListener("abort", abort);
          if (signal?.aborted) return reject(failure("directory_picker_cancelled"));
          if (error) return reject(failure(error.killed && error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "directory_picker_timeout" : "directory_picker_failed"));
          resolve(stdout);
        });
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
      let result;
      try { result = JSON.parse(output.trim()); }
      catch { throw failure("directory_picker_failed"); }
      if (result?.cancelled === true && result.path === null) return { cancelled: true, path: null };
      if (result?.cancelled !== false || typeof result.path !== "string" || result.path.length > 500 ||
        /[\0\r\n]/.test(result.path) || !path.isAbsolute(result.path) || !(await stat(result.path).catch(() => null))?.isDirectory())
        throw failure("directory_picker_failed");
      return { cancelled: false, path: path.resolve(result.path) };
    } finally {
      busy = false;
    }
  };
}
