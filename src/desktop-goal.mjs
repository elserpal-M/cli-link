import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { desktopAppServerAvailable, openDesktopAppServerMetadata } from "./desktop-app-server.mjs";

const THREAD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const statuses = new Set(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]);
const fail = () => Object.assign(new Error("desktop_goal_unavailable"), { code: "desktop_goal_unavailable" });

export const desktopGoalControlAvailable = desktopAppServerAvailable;

// Used only to repair a missing Desktop runtime, never for every guard tick.
// Return executable paths only; command lines and connection details stay local.
export async function runningDesktopGoalExecutables({ env = process.env, exec = promisify(execFile) } = {}) {
  const powershell = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $paths=@(Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe'\" -Property ProcessId,ParentProcessId,ExecutablePath,CommandLine | ForEach-Object { if ($_.ExecutablePath -and $_.CommandLine -match '\\bapp-server\\b') { $parent=Get-CimInstance Win32_Process -Filter ('ProcessId = '+$_.ParentProcessId) -Property Name; if ($parent.Name -in @('ChatGPT.exe','Codex.exe')) { $_.ExecutablePath } } }); ConvertTo-Json -InputObject $paths -Compress";
  try {
    const { stdout } = await exec(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    const paths = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
    return Array.isArray(paths) ? paths.filter(value => typeof value === "string" && path.isAbsolute(value)) : [];
  } catch { return []; }
}

// Desktop can use either its extracted CLI or the runtime inside its Windows
// package. Repair stale paths from those installations, retaining the same home.
export async function findInstalledDesktopGoalControl(homeDirectory, previous, {
  env = process.env, platform = process.platform, readRunning = runningDesktopGoalExecutables,
} = {}) {
  if (platform !== "win32" || !path.isAbsolute(homeDirectory ?? "")
    || !(await stat(homeDirectory).catch(() => null))?.isDirectory()) return null;
  const local = env.LOCALAPPDATA || (env.USERPROFILE && path.join(env.USERPROFILE, "AppData", "Local"));
  if (!path.isAbsolute(local ?? "")) return null;
  const directory = path.join(local, "OpenAI", "Codex", "bin");
  const key = value => path.resolve(value).toLowerCase();
  const version = /^[0-9a-f]{16,64}$/i;
  const packaged = value => {
    const programFiles = env.ProgramW6432 || env.ProgramFiles;
    if (!path.isAbsolute(programFiles ?? "") || !path.isAbsolute(value ?? "")) return false;
    const relative = path.relative(path.join(programFiles, "WindowsApps"), value);
    return /^OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64)__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/i.test(relative);
  };
  if (previous?.executablePath && (!path.isAbsolute(previous.executablePath)
    || path.basename(previous.executablePath).toLowerCase() !== "codex.exe"
    || !(packaged(previous.executablePath)
      || version.test(path.basename(path.dirname(previous.executablePath)))
        && key(path.dirname(path.dirname(previous.executablePath))) === key(directory)))) return null;
  const root = await realpath(directory).catch(() => null);
  const entries = root ? await readdir(directory, { withFileTypes: true }).catch(() => []) : [];
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !version.test(entry.name)) continue;
    const executablePath = path.join(directory, entry.name, "codex.exe");
    if (!await desktopGoalControlAvailable({ executablePath, homeDirectory })) continue;
    const resolved = await realpath(executablePath).catch(() => null);
    if (resolved && key(resolved) === key(path.join(root, entry.name, "codex.exe"))) candidates.push(executablePath);
  }
  const running = await readRunning({ env }), selected = new Map();
  for (const executablePath of running) {
    const cached = candidates.find(candidate => key(candidate) === key(executablePath));
    if (cached) selected.set(key(cached), cached);
    else if (packaged(executablePath) && await desktopGoalControlAvailable({ executablePath, homeDirectory })) {
      const resolved = await realpath(executablePath).catch(() => null);
      if (resolved && key(resolved) === key(executablePath)) selected.set(key(executablePath), executablePath);
    }
  }
  if (selected.size) return selected.size === 1 ? { executablePath: selected.values().next().value, homeDirectory } : null;
  // With several installed versions, lack of a matching live owner is ambiguous.
  return candidates.length === 1 ? { executablePath: candidates[0], homeDirectory } : null;
}

function projectGoal(result, threadId) {
  if (result?.goal === null) return null;
  const goal = result?.goal;
  if (goal?.threadId !== threadId || typeof goal.objective !== "string" || !goal.objective.trim()
    || !statuses.has(goal.status) || ![goal.createdAt, goal.updatedAt, goal.tokensUsed, goal.timeUsedSeconds].every(Number.isSafeInteger)
    || goal.tokensUsed < 0 || goal.timeUsedSeconds < 0 || goal.tokenBudget != null && (!Number.isSafeInteger(goal.tokenBudget) || goal.tokenBudget <= 0)) throw fail();
  return { threadId, status: goal.status, createdAt: goal.createdAt, updatedAt: goal.updatedAt,
    tokenBudget: goal.tokenBudget ?? null, tokensUsed: goal.tokensUsed, timeUsedSeconds: goal.timeUsedSeconds,
    identity: createHash("sha256").update(JSON.stringify([threadId, goal.createdAt, goal.objective, goal.tokenBudget ?? null])).digest("hex") };
}

export async function openDesktopGoalClient(context, deps = {}) {
  if (!THREAD.test(context?.threadId ?? "")) throw fail();
  const { request, close } = await openDesktopAppServerMetadata(context.goalControl, {
    baseEnv: deps.baseEnv, signal: deps.signal, spawnAppServer: deps.spawnGoal, timeoutMs: deps.goalTimeoutMs ?? 10000,
    clientName: "cli_link_goal_recovery", methods: ["thread/goal/get", "thread/goal/set"], errorCode: "desktop_goal_unavailable",
  });
  // The objective is hashed in memory and never leaves this module.
  const read = async () => projectGoal(await request("thread/goal/get", { threadId: context.threadId }), context.threadId);
  return {
    read,
    async resume(expected, { deadlineAt } = {}) {
      const before = await read();
      if (!before || before.identity !== expected?.identity || before.updatedAt !== expected.updatedAt
        || before.status !== expected.status || !["paused", "blocked"].includes(before.status)) return { state: "changed" };
      if (before.tokenBudget !== null && before.tokensUsed >= before.tokenBudget) return { state: "limited" };
      if (Number.isFinite(deadlineAt) && (deps.now?.() ?? Date.now()) >= deadlineAt) return { state: "expired" };
      // A status-only change preserves the exact objective, budget and accounting.
      // Origin is provenance, not a manual-pause lock; the enabled guard is the
      // user's explicit control for this opt-in behavior.
      await request("thread/goal/set", { threadId: context.threadId, status: "active", origin: "automatic" });
      const after = await read();
      if (!after || after.identity !== before.identity || after.status !== "active"
        || after.tokensUsed < before.tokensUsed || after.timeUsedSeconds < before.timeUsedSeconds) throw fail();
      return { state: "resumed" };
    },
    close,
  };
}
