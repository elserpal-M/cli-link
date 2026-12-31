import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import path from "node:path";
import crossSpawn from "cross-spawn";

export function endMetadataInput(child) {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timeout);
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const stop = () => {
      if (!child.killed) child.kill();
      finish();
    };
    const timeout = setTimeout(stop, 500);
    child.once("exit", finish);
    child.once("close", finish);
    try { child.stdin.end(); } catch { stop(); }
  });
}

// Native queue/history helpers need process execution, not worker result schemas.
export function findExecutable(name) {
  if (path.isAbsolute(name)) return existsSync(name) ? name : null;
  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", [name], {
    encoding: "utf8", windowsHide: true, timeout: 3000,
  });
  if (probe.status !== 0) return null;
  const entries = probe.stdout.trim().split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
  if (process.platform !== "win32") return entries[0] ?? null;
  return entries.find((entry) => /\.exe$/i.test(entry))
    ?? entries.find((entry) => /\.(cmd|bat)$/i.test(entry))
    ?? entries.find((entry) => /\.ps1$/i.test(entry))
    ?? entries[0]
    ?? null;
}

export function runProcess({ command, args = [], cwd, env, input = "", timeoutMs = 1800000, signal, capture = true, onSpawn, onStdout }) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ exitCode: null, code: "cancelled", stdout: "", stderr: "" });
    let child;
    try {
      const windowsBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
      const windowsPowerShell = process.platform === "win32" && /\.ps1$/i.test(command);
      // Batch files need cmd-aware argv escaping; shell:true joins paths and arguments unquoted.
      child = (windowsBatch ? crossSpawn : spawn)(command, args,
        { cwd, env, shell: windowsPowerShell, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      return resolve({ exitCode: null, code: "spawn_failed", stdout: "", stderr: "" });
    }
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stopped = null;
    let settled = false;
    let closed = null;
    let leaseRecorded = false;
    let killTimer;
    const finish = (exitCode, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", abort);
      resolve({ exitCode, code: stopped || code, stdout, stderr, durationMs: Date.now() - startedAt });
    };
    const stop = (reason) => {
      if (stopped || settled) return;
      stopped = reason;
      if (closed) { finish(closed.exitCode, closed.code); return; }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32") {
          const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          killer.on("error", () => {});
        } else child.kill("SIGKILL");
      }
      killTimer = setTimeout(() => {
        stopped = "termination_unconfirmed";
        finish(null, stopped);
      }, 10000);
    };
    const abort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    const receiveStdout = (text) => {
      if (!text || settled) return;
      if (capture) stdout += text;
      if (onStdout) {
        try { Promise.resolve(onStdout(text)).catch(() => {}); } catch { /* Observation is independent of execution. */ }
      }
    };
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (capture && stdoutBytes > 8 * 1024 * 1024) { stop("output_limit"); return; }
      receiveStdout(stdoutDecoder.write(chunk));
    });
    child.stdout.on("end", () => receiveStdout(stdoutDecoder.end()));
    child.stderr.on("data", (chunk) => { stderr = (stderr + stderrDecoder.write(chunk)).slice(-12000); });
    child.stderr.on("end", () => { stderr = (stderr + stderrDecoder.end()).slice(-12000); });
    child.stdin.on("error", () => {});
    child.on("error", () => finish(null, "spawn_failed"));
    child.on("close", (code) => {
      closed = { exitCode: code, code: code === 0 ? "ok" : "process_error" };
      // A fast preflight must not overtake its pending process lease write.
      if (leaseRecorded || stopped) finish(closed.exitCode, closed.code);
    });
    Promise.resolve().then(() => { if (!settled) return onSpawn?.(child.pid); })
      .then(() => {
        leaseRecorded = true;
        if (settled || stopped) return;
        if (closed) finish(closed.exitCode, closed.code);
        else child.stdin.end(input, "utf8");
      })
      .catch(() => stop("lease_failed"));
  });
}
