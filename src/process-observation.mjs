import { execFile, spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { installedPowerShellCandidates } from "./codex-shell.mjs";

const shellArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
const processLoop = input => `foreach ($processId in ${input}) { try { $instance=[System.Diagnostics.Process]::GetProcessById($processId); try { [Console]::WriteLine('{0}|{1}', $processId, $instance.StartTime.ToUniversalTime().ToString('o')) } finally { $instance.Dispose() } } catch {} }`;

// Creation times only: no command lines, prompts or environment are returned.
export async function readWindowsProcessStartTimes(pids, { platform = process.platform, exec = promisify(execFile), timeoutMs = 5000,
  env = process.env, exists = file => lstat(file).then(info => info.isFile() || info.isSymbolicLink(), () => false), clock = () => performance.now(), query } = {}) {
  const ids = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff))];
  if (platform !== "win32" || !ids.length || timeoutMs <= 0) return [];
  const budget = Math.min(5000, timeoutMs), started = clock();
  const system = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  let preferred;
  for (const file of installedPowerShellCandidates(env)) {
    if (clock() - started >= budget) return [];
    if (await exists(file)) { preferred = file; break; }
  }
  // Get-Process and ConvertTo-Json load separate PowerShell modules. The same
  // Process.StartTime API needs neither; each numeric PID still gets a fresh OS
  // query and is disposed. No command lines or environment are inspected.
  for (const shell of preferred ? [preferred, system] : [system]) {
    const remaining = budget - Math.ceil(clock() - started);
    if (remaining <= 0) return [];
    try {
      const stdout = query ? await query(shell, ids, remaining) : (await exec(shell,
        [...shellArgs, `$ErrorActionPreference='Stop'; ${processLoop(`@(${ids.join(",")})`)}; exit 0`],
        { windowsHide: true, timeout: remaining, maxBuffer: 65536 })).stdout;
      const rows = new Map();
      for (const line of stdout.replace(/^\uFEFF/, "").split(/\r?\n/)) {
        const matched = /^([1-9][0-9]*)\|(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)$/.exec(line.trim());
        if (!matched) continue;
        const pid = Number(matched[1]), startedAt = matched[2];
        if (ids.includes(pid) && Number.isFinite(Date.parse(startedAt))) rows.set(pid, { pid, startedAt });
      }
      return [...rows.values()];
    } catch (error) {
      // A terminated/timed-out query has consumed its opportunity. In particular,
      // never extend a caller's short lock wait by launching a second shell.
      if (error?.killed || error?.code === "ETIMEDOUT") return [];
      // An unavailable installed PS7 may fall back within the same budget.
    }
  }
  return [];
}

export function createDisplayProcessQuery({ launch = spawn, idleMs = 7500, ...options } = {}) {
  const script = `$ErrorActionPreference='Stop'; while ($null -ne ($line=[Console]::ReadLine())) { ${processLoop("$line.Split(',')")}; [Console]::WriteLine('.') }; exit 0`;
  const closing = new Set();
  let current, closed = false;
  function start(shell) {
    const child = launch(shell, [...shellArgs, script], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    const queue = [], lines = createInterface({ input: child.stdout });
    let idle;
    const stop = (error = new Error("Process reader closed")) => {
      if (current?.child !== child) return;
      current = null;
      clearTimeout(idle);
      lines.close();
      if (child.pid && child.exitCode === null && !child.signalCode && !child.killed) child.kill();
      for (const item of queue.splice(0)) {
        clearTimeout(item.timer);
        item.reject(error);
      }
    };
    const done = new Promise(resolve => child.once("close", () => {
      stop();
      closing.delete(done);
      resolve();
    }));
    closing.add(done);
    child.on("error", stop);
    child.stdin.on("error", stop);
    lines.on("error", stop);
    lines.on("line", line => {
      const item = queue[0];
      if (!item) return;
      if (line !== ".") {
        item.output += line + "\n";
        if (item.output.length > 65536) stop(new Error("Process reader output too large"));
        return;
      }
      queue.shift();
      clearTimeout(item.timer);
      item.resolve(item.output);
      if (!queue.length) idle = setTimeout(stop, idleMs);
    });
    return { child, stop, read(ids, remaining) {
      clearTimeout(idle);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => stop(Object.assign(new Error("Process reader timeout"), { code: "ETIMEDOUT" })), remaining);
        queue.push({ resolve, reject, timer, output: "" });
        try { child.stdin.write(ids.join(",") + "\n"); } catch (error) { stop(error); }
      });
    } };
  }
  const query = (shell, ids, remaining) => closed ? "" : (current ??= start(shell)).read(ids, remaining);
  return {
    read: pids => closed ? Promise.resolve([]) : readWindowsProcessStartTimes(pids, { ...options, query }),
    close() { closed = true; current?.stop(); return Promise.all(closing); },
  };
}

// Overlapping panel lists can inspect the same PIDs while one Windows query is
// still running. Share only those pending observations, never completed process
// identity or liveness. Controls use readWindowsProcessStartTimes directly.
export function createDisplayProcessStartReader(read = readWindowsProcessStartTimes) {
  const pending = new Map();
  return async pids => {
    const ids = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
    const missing = ids.filter(pid => !pending.has(pid));
    if (missing.length) {
      const query = Promise.resolve().then(() => read(missing));
      for (const pid of missing) {
        const entry = query.then(rows => rows.find(row => row.pid === pid) ?? null).finally(() => {
          if (pending.get(pid) === entry) pending.delete(pid);
        });
        pending.set(pid, entry);
      }
    }
    return (await Promise.all(ids.map(pid => pending.get(pid)))).filter(Boolean).map(row => ({ ...row }));
  };
}

// A later birth disproves the original process; missing evidence never does.
export function processStartedAfter(pid, recordedAt, starts) {
  const boundary = Date.parse(recordedAt);
  const birth = Date.parse(starts.find(row => row.pid === pid)?.startedAt);
  return Number.isFinite(boundary) && Number.isFinite(birth) && birth > boundary + 2000;
}
