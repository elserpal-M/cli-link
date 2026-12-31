import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { automaticDeliveryAfter, createTask, listAgents, prepareTaskWorkspace, registerAgent } from "./workflow.mjs";
import { validateCliPreferences } from "./cli-preferences.mjs";
import { startupChoices } from "./cli-startup.mjs";

const projectPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const idPattern = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const scheduleStatuses = new Set(["scheduled", "dispatching", "sent", "failed", "uncertain", "cancelled"]);
export class ScheduledSendError extends Error {
  constructor(code) { super(code); this.name = "ScheduledSendError"; this.code = code; }
}
const fail = code => { throw new ScheduledSendError(code); };
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const time = deps => (deps.now ?? Date.now)();
function validPersistedRecord(record, project, scheduleSendSchema) {
  if (!record || typeof record !== "object" || Array.isArray(record) || record.schemaVersion !== 1
    || typeof record.id !== "string" || !idPattern.test(record.id)
    || typeof record.project !== "string" || record.project !== project
    || typeof record.requestId !== "string" || typeof record.title !== "string"
    || typeof record.scheduledAt !== "string" || typeof record.fromAgentId !== "string"
    || typeof record.fingerprint !== "string" || !scheduleStatuses.has(record.status)
    || !Number.isSafeInteger(record.revision) || record.revision < 1
    || typeof record.createdAt !== "string" || typeof record.updatedAt !== "string"
    || typeof record.terminalId !== "string") return false;
  if (!scheduleSendSchema.safeParse({ project: record.project, requestId: record.requestId, title: record.title,
    scheduledAt: record.scheduledAt, fromAgentId: record.fromAgentId, action: record.action }).success) return false;
  return record.action.type !== "task" || typeof record.taskId === "string";
}
function directory(root, project) {
  if (!projectPattern.test(project ?? "")) fail("invalid_schedule_request");
  return path.resolve(root, ".runtime", "scheduled-sends", project);
}
async function readRecords(root, project) {
  const text = await readFile(path.join(directory(root, project), "records.json"), "utf8")
    .catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (text === null) return [];
  let records;
  try { records = JSON.parse(text); }
  catch { fail("schedule_state_corrupt"); }
  if (!Array.isArray(records)) fail("schedule_state_corrupt");
  if (!records.length) return records;
  const { scheduleSendSchema } = await import("./scheduled-send-schema.mjs");
  const ids = new Set(), requestIds = new Set();
  for (const record of records) {
    if (!validPersistedRecord(record, project, scheduleSendSchema) || ids.has(record.id) || requestIds.has(record.requestId))
      fail("schedule_state_corrupt");
    ids.add(record.id); requestIds.add(record.requestId);
  }
  return records;
}
async function locked(root, project, operation) {
  const folder = directory(root, project);
  await mkdir(folder, { recursive: true });
  const release = await acquireDirectoryLock(path.join(folder, ".lock"), { waitMs: 30000 });
  try {
    const records = await readRecords(root, project);
    const save = () => atomicWrite(path.join(folder, "records.json"), JSON.stringify(records, null, 2) + "\n");
    return await operation(records, save);
  } finally { await release(); }
}
const summary = record => ({ id: record.id, project: record.project, requestId: record.requestId, title: record.title,
  scheduledAt: record.scheduledAt, status: record.status, revision: record.revision, fromAgentId: record.fromAgentId,
  type: record.action.type, terminalId: record.terminalId, nativeSessionId: record.action.nativeSessionId ?? null,
  taskId: record.taskId ?? null, agentType: record.action.agentType ?? null, channel: record.channel ?? null,
  model: record.action.model ?? null, baseCommit: record.action.baseRef ?? null,
  automaticPickup: record.automaticPickup ?? null, createdAt: record.createdAt, dispatchedAt: record.dispatchedAt ?? null,
  delivery: record.delivery ?? null, code: record.code ?? null });

export async function listScheduledSends(root, project) {
  return (await readRecords(root, project)).map(summary).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
}
export async function getScheduledSend(root, { project, scheduleId }) {
  if (!idPattern.test(scheduleId ?? "")) fail("invalid_schedule_request");
  const record = (await readRecords(root, project)).find(value => value.id === scheduleId);
  if (!record) fail("schedule_not_found");
  return { ...summary(record), action: record.action };
}

export async function scheduleSend(root, input, deps = {}) {
  let request;
  try { request = structuredClone(input); }
  catch { fail("invalid_schedule_request"); }
  const { scheduleSendSchema } = await import("./scheduled-send-schema.mjs");
  const parsed = scheduleSendSchema.safeParse(request);
  if (!parsed.success) fail("invalid_schedule_request");
  const value = parsed.data;
  value.scheduledAt = new Date(Date.parse(value.scheduledAt)).toISOString();
  const fingerprint = digest(value);
  return locked(root, value.project, async (records, save) => {
    const previous = records.find(record => record.requestId === value.requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail("schedule_request_conflict");
      return { schedule: summary(previous), duplicate: true };
    }
    if (Date.parse(value.scheduledAt) <= time(deps)) fail("schedule_time_not_future");
    const agents = await (deps.listAgents ?? listAgents)(root, value.project);
    if (!agents.some(agent => agent.agentId === value.fromAgentId)) fail("schedule_sender_not_found");
    let channel = null, automaticPickup = null;
    const action = { ...value.action };
    if (action.type === "message") {
      const listTerminals = deps.listTerminals ?? (await import("./terminals.mjs")).listTerminals;
      const terminal = (await listTerminals(root, value.project)).terminals
        .find(item => item.id === action.terminalId && item.nativeSessionId === action.nativeSessionId);
      if (!terminal) fail("schedule_session_not_found");
      automaticPickup = terminal.autoReceive === true;
    } else {
      const listCliChannels = deps.listCliChannels ?? (await import("./cli-channels.mjs")).listCliChannels;
      channel = (await listCliChannels({ agentType: action.agentType }))
        .find(item => item.id === action.channelId);
      if (!channel || channel.available === false) fail("schedule_channel_unavailable");
      channel = Object.fromEntries(["id", "name", "agentType", "host", "model", "protocol"].map(key => [key, channel[key]]));
      if (action.replyToAgentId && !agents.some(agent => agent.agentId === action.replyToAgentId)) fail("schedule_reply_target_not_found");
      if (!path.isAbsolute(action.cwd) || !(await stat(action.cwd).catch(() => null))?.isDirectory()) fail("schedule_workspace_unavailable");
      try {
        action.baseRef = execFileSync("git", ["-C", action.cwd, "rev-parse", "--verify", `${action.baseRef}^{commit}`],
          { encoding: "utf8", windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch { fail("schedule_workspace_unavailable"); }
      action.model ??= channel.model ?? undefined;
      const preferences = Object.fromEntries(["model", "effort", "sandbox", "approvalPolicy", "permissionMode"]
        .filter(key => action[key] !== undefined).map(key => [key, action[key]]));
      try { validateCliPreferences(action.agentType, preferences); action.startup = startupChoices(action.agentType, action.startup); }
      catch { fail("invalid_schedule_request"); }
    }
    const uuid = randomUUID(), at = new Date(time(deps)).toISOString();
    const record = { schemaVersion: 1, id: "schedule-" + uuid, ...value, action, channel, automaticPickup, fingerprint,
      terminalId: action.type === "message" ? action.terminalId : randomUUID(),
      ...(action.type === "task" ? { taskId: "scheduled-task-" + uuid } : {}),
      status: "scheduled", revision: 1, createdAt: at, updatedAt: at };
    records.push(record); await save();
    return { schedule: summary(record), duplicate: false };
  });
}

export async function cancelScheduledSend(root, { project, scheduleId, expectedRevision }, deps = {}) {
  if (!idPattern.test(scheduleId ?? "") || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) fail("invalid_schedule_request");
  return locked(root, project, async (records, save) => {
    const record = records.find(value => value.id === scheduleId);
    if (!record) fail("schedule_not_found");
    if (record.status === "cancelled" && expectedRevision === record.revision - 1) return { schedule: summary(record), duplicate: true };
    if (record.revision !== expectedRevision) fail("schedule_revision_conflict");
    if (record.status !== "scheduled") fail("schedule_already_dispatched");
    record.status = "cancelled"; record.revision++; record.updatedAt = new Date(time(deps)).toISOString();
    await save(); return { schedule: summary(record), duplicate: false };
  });
}

async function dispatchTask(root, record, deps) {
  const { project, action } = record;
  const listCliChannels = deps.listCliChannels ?? (await import("./cli-channels.mjs")).listCliChannels;
  const current = (await listCliChannels({ agentType: action.agentType })).find(value => value.id === action.channelId);
  if (!current || current.available === false || ["id", "name", "agentType", "host", "protocol"].some(key => current[key] !== record.channel[key]))
    fail("schedule_channel_unavailable");
  const agentId = `terminal-${action.agentType}-${record.terminalId}`;
  await (deps.registerAgent ?? registerAgent)(root, { project, agentId, agentType: action.agentType, runtime: "external",
    capabilities: ["implement", "review"], status: "unavailable", displayName: record.title });
  let task = await (deps.createTask ?? createTask)(root, { project, taskId: record.taskId, title: record.title,
    kind: action.kind, goal: action.goal, cwd: action.cwd, baseRef: action.baseRef, sourcePacketId: action.sourcePacketId,
    targetAgentId: agentId, replyToAgentId: action.replyToAgentId, maxAttempts: 1 });
  task = await (deps.prepareTaskWorkspace ?? prepareTaskWorkspace)(root, { project, taskId: task.id });
  const openNativeTask = deps.openNativeTask ?? (await import("./native-dispatch.mjs")).openNativeTask;
  const opened = await openNativeTask(root, { project, taskId: task.id, terminalId: record.terminalId,
    title: record.title, cwd: task.workspacePath, agentType: action.agentType, channelId: action.channelId, model: action.model,
    effort: action.effort, sandbox: action.sandbox ?? (action.agentType === "codex" && action.kind === "review" ? "read-only" : undefined),
    approvalPolicy: action.approvalPolicy, permissionMode: action.permissionMode, recover: action.recover, startup: action.startup }, deps);
  const terminal = opened.terminal;
  if (!terminal || terminal.recover !== action.recover || terminal.selectedChannelId !== action.channelId) fail("schedule_launch_unconfirmed");
  return { state: ["starting", "running"].includes(terminal.observation?.state) ? "launch_requested" : "unconfirmed",
    taskId: task.id, terminalId: terminal.id, runId: terminal.runId, nativeSessionId: terminal.nativeSessionId,
    recover: terminal.recover, recoverySettings: terminal.recoverySettings, requestedModel: action.model ?? null };
}

export async function runDueScheduledSends(root, { project, scheduleId } = {}, deps = {}) {
  if (scheduleId !== undefined && !idPattern.test(scheduleId)) fail("invalid_schedule_request");
  // Completed or future-only queues need no directory-lock write on every tick.
  // This is fresh discovery only; the locked path reloads before any transition.
  const discovered = await readRecords(root, project), observedAt = time(deps);
  if (!discovered.some(record => (!scheduleId || record.id === scheduleId)
    && (record.status === "dispatching" || record.status === "scheduled"
      && !(Date.parse(record.scheduledAt) > observedAt)))) return [];
  return locked(root, project, async (records, save) => {
    const results = [];
    for (const record of records) {
      if (scheduleId && record.id !== scheduleId) continue;
      // The project scheduling lock covers reservation through receipt. A persisted
      // dispatching record after reacquiring it is a crashed/unknown delivery, never a retry.
      if (record.status === "dispatching") {
        record.status = "uncertain"; record.code = "schedule_dispatch_interrupted"; record.revision++;
        record.updatedAt = new Date(time(deps)).toISOString(); await save(); results.push(summary(record)); continue;
      }
      if (record.status !== "scheduled") continue;
      const due = Date.parse(record.scheduledAt), now = time(deps);
      if (due > now) continue;
      if (!(due > automaticDeliveryAfter(now))) {
        record.status = "failed"; record.code = "schedule_expired"; record.revision++;
        record.updatedAt = new Date(now).toISOString(); await save(); results.push(summary(record)); continue;
      }
      record.status = "dispatching"; record.revision++; record.dispatchedAt = new Date(now).toISOString();
      record.updatedAt = record.dispatchedAt; await save();
      try {
        record.delivery = record.action.type === "message"
          ? await (deps.queueScheduledTerminalMessage ?? (await import("./terminals.mjs")).queueScheduledTerminalMessage)(root, { project, terminalId: record.terminalId,
            nativeSessionId: record.action.nativeSessionId, fromAgentId: record.fromAgentId, body: record.action.body }, deps)
          : await dispatchTask(root, record, deps);
        record.status = ["queued", "mailbox_queued", "launch_requested"].includes(record.delivery.state) ? "sent" : "uncertain";
      } catch (error) {
        record.code = error instanceof ScheduledSendError || ["terminal_not_ready", "terminal_identity_unconfirmed", "codex_queue_unavailable"].includes(error.code)
          ? error.code : "schedule_dispatch_unconfirmed";
        record.status = ["schedule_channel_unavailable", "terminal_not_ready", "terminal_identity_unconfirmed", "codex_queue_unavailable"].includes(record.code) ? "failed" : "uncertain";
      }
      record.revision++; record.updatedAt = new Date(time(deps)).toISOString(); await save(); results.push(summary(record));
    }
    return results;
  });
}

export function startScheduledSendMonitor(root, { project, scheduleId, intervalMs = 1000, keepAlive = false, ...deps } = {}) {
  let running = null, closed = false;
  const scan = async () => {
    const projects = project ? [project] : await readdir(path.resolve(root, ".runtime/scheduled-sends"))
      .catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
    // Report the first failure to tick callers only after other projects get their turn.
    let firstFailure;
    for (const current of projects.filter(value => projectPattern.test(value))) {
      if (closed) break;
      try { await runDueScheduledSends(root, { project: current, scheduleId }, deps); }
      catch (error) { firstFailure ??= { error }; }
    }
    if (firstFailure) throw firstFailure.error;
  };
  const tick = () => running ??= scan().finally(() => { running = null; });
  const timer = setInterval(() => { if (!closed) tick().catch(() => {}); }, intervalMs);
  if (!keepAlive) timer.unref();
  tick().catch(() => {});
  return { tick, async close() { closed = true; clearInterval(timer); await running; } };
}
