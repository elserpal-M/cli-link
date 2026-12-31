import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { listTasks } from "./workflow.mjs";
import { isProcessAlive } from "./lock.mjs";
import { processStartedAfter } from "./process-observation.mjs";

// Only launch options are projected. Command lines and prompts never leave this reader.
export function workerLaunchSettings(commandLine) {
  const args = String(commandLine ?? "").match(/"[^"\r\n]*"|'[^'\r\n]*'|[^\s]+/g) ?? [];
  const values = args.map(value => value.replace(/^(["'])(.*)\1$/, "$2"));
  const value = flag => {
    const index = values.indexOf(flag);
    const candidate = index < 0 ? null : values[index + 1];
    return candidate && /^[a-zA-Z0-9._:[\]-]{1,120}$/.test(candidate) ? candidate : null;
  };
  return { model: value("--model"), effort: value("--effort"),
    permissionMode: value("--permission-mode"), sandbox: value("--sandbox"), approvalPolicy: value("--ask-for-approval") };
}

export async function readWorkerProcesses(pids, { platform = process.platform, exec = promisify(execFile) } = {}) {
  const ids = [...new Set(pids.filter(pid => Number.isInteger(pid) && pid > 0))];
  if (platform !== "win32" || !ids.length) return [];
  const filter = ids.map(pid => `ProcessId = ${pid}`).join(" OR ");
  const script = `$rows=@(Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { [pscustomobject]@{pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; startedAt=$_.CreationDate.ToUniversalTime().ToString('o'); name=$_.Name; commandLine=$_.CommandLine} }); ConvertTo-Json -InputObject $rows -Compress`;
  try {
    const { stdout } = await exec(path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 });
    const rows = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    return Array.isArray(rows) ? rows.filter(row => ids.includes(row.pid)).map(({ commandLine, ...row }) => ({ ...row, settings: workerLaunchSettings(commandLine) })) : [];
  } catch { return []; }
}

export function workerTerminalId(task) {
  const identity = createHash("sha256").update(`bridge-background/${task.project}/${task.execution.agentId}`).digest("hex").slice(0, 32);
  return `${identity.slice(0, 8)}-${identity.slice(8, 12)}-5${identity.slice(13, 16)}-8${identity.slice(17, 20)}-${identity.slice(20)}`;
}

export function workerActivityAt(task) {
  return [task.updatedAt, task.progress?.updatedAt, task.execution?.startedAt]
    .filter(value => typeof value === "string" && Number.isFinite(Date.parse(value)))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

export function projectWorkerTerminal(task, processInfo, alive = isProcessAlive) {
  const execution = task.execution;
  const checking = task.run?.workerRole === "check";
  const expectedName = new RegExp(execution.agentType === "claude" ? "claude|node" : "codex|node", "i");
  const mismatched = processInfo && processInfo.pid === task.run?.workerPid && (
    Number.isInteger(processInfo.parentPid) && Number.isInteger(task.run?.runnerPid) && processInfo.parentPid !== task.run.runnerPid
    || !checking && typeof processInfo.name === "string" && processInfo.name.length > 0 && !expectedName.test(processInfo.name)
    || processStartedAfter(task.run.workerPid, task.run.workerRecordedAt, [processInfo]));
  const live = !mismatched && task.status === "in_progress" && Boolean(task.run?.workerPid && alive(task.run.workerPid));
  const identityConfirmed = live && processInfo?.pid === task.run.workerPid && processInfo.parentPid === task.run.runnerPid
    && Date.parse(processInfo.startedAt) >= Date.parse(task.run.startedAt) - 2000
    && Date.parse(processInfo.startedAt) <= Date.parse(task.progress?.updatedAt ?? task.run.startedAt) + 15000
    && (checking || expectedName.test(processInfo.name ?? ""));
  const recorded = execution.settings ?? {};
  // The runner's receipt records the actual launch, including options passed via
  // config overrides. A partial command-line projection must not erase it.
  const observed = identityConfirmed && !checking ? processInfo.settings ?? {} : {};
  const settings = Object.fromEntries(["model", "effort", "permissionMode", "sandbox", "approvalPolicy"]
    .map(field => [field, recorded[field] ?? observed[field] ?? null]));
  const at = execution.startedAt;
  const phase = !live ? task.status === "in_progress" ? "error" : "exited"
    : task.needsInput ? "needs_input" : "working";
  return {
    id: workerTerminalId(task), project: task.project, agentId: execution.agentId, agentType: execution.agentType,
    title: `${execution.agentType === "claude" ? "Claude Code" : "Codex CLI"} · ${execution.agentId}`,
    kind: "background", taskId: task.id, taskTitle: task.title, cwd: task.cwd,
    selectedChannelId: execution.channel?.id ?? null, channel: execution.channel ?? null, recordedChannel: execution.channel ?? null,
    model: execution.model, recordedModel: task.progress?.reportedModel ?? settings.model ?? execution.model ?? null,
    modelSource: task.progress?.reportedModel ? "cli_reported" : recorded.model ? "launch_record" : observed.model ? "process_arguments" : execution.modelSource,
    effort: settings.effort, permissionMode: settings.permissionMode, sandbox: settings.sandbox, approvalPolicy: settings.approvalPolicy,
    settingsSource: execution.settings ? "launch_record" : identityConfirmed && !checking ? "process_arguments" : "unknown",
    revision: task.revision, nativeSessionId: null, session: null,
    status: live ? "running" : task.status === "in_progress" ? "error" : "exited",
    observation: { state: live ? "running" : task.status === "in_progress" && !mismatched ? "unknown" : "exited", code: "background_without_window" },
    activity: { source: "coordinator", phase, updatedAt: task.progress?.updatedAt ?? task.updatedAt },
    workerPid: live ? task.run.workerPid : null, canOpen: false, canConfigure: false, canHotSwitch: false,
    nativeContact: { state: "unsupported", enabled: false, version: null, canConfigure: false, code: "native_contact_unsupported" },
    nativeWindow: { mode: "background", canFocus: false, code: "focus_unavailable", message: null },
    canManageSession: false, requiresNewSession: false, canAutoReceive: false, canRecover: false,
    createdAt: at, updatedAt: task.updatedAt, lastUsedAt: workerActivityAt(task),
  };
}

// Discover candidates without querying any worker process. Native ownership is
// checked against the whole scoped registry, before a display limit is applied.
export async function listWorkerTerminalTasks(root, project, nativeTerminals = [], deps = {}, { client = "all" } = {}) {
  if (!["all", "codex", "claude"].includes(client)) return [];
  const projects = project == null
    ? (await readdir(root, { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)))
      .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)).map(entry => entry.name)
    : [project];
  const tasks = (await Promise.all(projects.map(name => (deps.listTasks ?? listTasks)(root, name)))).flat();
  const latest = new Map();
  const nativeAgents = new Set(nativeTerminals.map(terminal => terminal.project + "/" + terminal.agentId));
  for (const task of tasks) {
    const execution = task.execution;
    if (execution?.runtime !== "cli" || !["claude", "codex"].includes(execution.agentType)
      || client !== "all" && execution.agentType !== client
      || nativeAgents.has(task.project + "/" + execution.agentId)) continue;
    const key = `${task.project}/${execution.agentId}`;
    const previous = latest.get(key);
    if (!previous || (task.status === "in_progress" && previous.status !== "in_progress")
      || (task.status === "in_progress") === (previous.status === "in_progress") && Date.parse(workerActivityAt(task)) > Date.parse(workerActivityAt(previous))) latest.set(key, task);
  }
  return [...latest.values()];
}

export async function projectWorkerTerminals(tasks, deps = {}) {
  if (!tasks.length) return [];
  const rows = await (deps.readWorkerProcesses ?? readWorkerProcesses)(tasks.flatMap(task => task.status === "in_progress" ? [task.run?.workerPid] : []));
  return tasks.map(task => projectWorkerTerminal(task, rows.find(row => row.pid === task.run?.workerPid), deps.isAlive));
}

export async function listWorkerTerminals(root, project, nativeTerminals = [], deps = {}, options = {}) {
  return projectWorkerTerminals(await listWorkerTerminalTasks(root, project, nativeTerminals, deps, options), deps);
}
