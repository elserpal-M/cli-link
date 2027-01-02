import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { lstat, mkdir, open, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { acquireDirectoryLock, isProcessAlive, readLegacyRecoveryReservation } from "./lock.mjs";
import { readWindowsProcessStartTimes, processStartedAfter } from "./process-observation.mjs";
export { readWindowsProcessStartTimes } from "./process-observation.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { windowRemovalFingerprint } from "./conversation-operation-schema.mjs";
import { findExecutable } from "./process-runner.mjs";
import { agyGoogleAccountId, listCliChannels, prepareCliChannel, hotReloadClaudeChannel, codexLiveChannel, claudeLiveChannel } from "./cli-channels.mjs";
import { isCcsRouteChannelId } from "./ccs-recovery-route.mjs";
import { isMagpieChannelId } from "./magpie-channels.mjs";
import { resolveInstallationRoot } from "./cli-installation.mjs";
import { newTerminalHome, terminalChannelPaths } from "./terminal-home.mjs";
import { AGENT_REFRESH_INTERVAL_MS, backgroundHeartbeatInterval, claimTask, updateTask, getTask, registerAgent, heartbeatTerminalAgents, setAgentStatus, selectTasks, selectWorkflowMessages, messageMatchesSession, sendMessage, extractWindowUuid,
  saveTaskCheckpoint, receiveTaskInstructions, acknowledgeMessage,
  recordTaskWorker, resumeTerminalTaskRun, matchesTerminalTaskAttempt, bindDeliveredHandoff, notifyCodexHandoff, notifyCodexLimit, notifySessionRecovery, readWorkflowSnapshot, readWorkflowProjection, workflowFileVersion, workflowVersionMatches, withProjectLock, requiresTaskPreparation, automaticDeliveryAfter } from "./workflow.mjs";
import { activityFileName, activityLockPath, installTerminalHooks, readTerminalActivity, supportsRecovery, windowClaim, workflowReadFailureCode, trustCodexApprovalHooks, confirmResume } from "./terminal-activity.mjs";
import { normalizeRetryableErrors } from "./recovery-errors.mjs";
import { confirmSessionRecovery, readSessionHandoff, sessionRecoveryPrompt } from "./codex-session-recovery.mjs";
import { migrateClaudeHistory, inspectClaudeSession, inspectClaudeHistorySession, resolveClaudeConfigDirectory, manageClaudeSession, deleteClaudeSession } from "./claude-history.mjs";
import { createClaudeDisplayMetadataReader } from "./claude-display-metadata.mjs";
import { listCodexSessions, inspectCodexSession, manageCodexSession, createCodexDisplayReaders } from "./codex-history.mjs";
import { readSessionPreview } from "./session-preview.mjs";
import { observeExecution } from "./handoff.mjs";
import { installClaudeStopHook } from "./claude-stop-hook.mjs";
import { supportsNativeInbox, inboxTasks, inboxClaimPids, claimPidState, selectTaskEvents, selectMessageEvents, composeChannelNotification, staleReplyNotice } from "./channel-inbox.mjs";
import { desktopThreadId, inspectDesktopThread, readDesktopThread } from "./desktop-context.mjs";
import { replayChannelConnection, readReplayCompatibilityRoute, channelOutboundRedaction } from "./desktop-diagnostics.mjs";
import { codexQueueAvailable, queueCodexMessage } from "./codex-queue.mjs";
import { readCodexRecoveryTurn, readCodexRolloutEnd, watchCodexRecovery, codexRecoveryReminder, classifyCodexFailure,
  resourceMismatchRecoveryEnabled, readCodexFailureOrigin, canObserveCodexFailureChannel } from "./codex-recovery.mjs";
import { queueCodexRecoveryMessage, readCodexRecoveryReceipt, queueCodexInboxMessage, readCodexInboxReceipt } from "./codex-recovery-delivery.mjs";
import { clearStaleNativeApproval, readHandoffActivity } from "./terminal-activity.mjs";
import { listWorkerTerminalTasks, projectWorkerTerminals, workerTerminalId, workerActivityAt } from "./worker-terminals.mjs";
import { readPanelState } from "./panel-state.mjs";
import { preferenceFields, validateCliPreferences, cliPreferenceArgs, readNativePreferences, resolvedPreferences } from "./cli-preferences.mjs";
import { startupChoices, prepareCliStartup } from "./cli-startup.mjs";
import { readRecoveryPolicy, effectiveRecoverySettings, applyRecoverySettings } from "./recovery-policy.mjs";
import { recoveryRuleAllowed, sharedRecoveryFailure } from "./recovery-rules.mjs";
import { SHARED_FALLBACK, sharedFallbackChannels, supportsSharedFallback, planSharedFallback } from "./shared-fallback.mjs";
import { recoveryChannel } from "./recovery-channel.mjs";
import { startChannelDiagnostics, readChannelDiagnostics } from "./channel-diagnostics.mjs";
import { NativeContactError, inspectNativeContact, nativeContactSnapshot, applyNativeContact } from "./native-contact.mjs";
import { resolveTerminalWindowGroup, selectTerminalWindowGroup, isGroupedTerminalWindow, terminalWindowTarget, projectTerminalWindow,
  nativeTabStartingTitle, nativeTabTitleSequence, NATIVE_TAB_FOCUS_UNAVAILABLE } from "./terminal-window-grouping.mjs";
import { defaultTerminalTitle, terminalDisplayTitle, usesNativeTerminalTitle } from "./terminal-titles.mjs";
import { startTerminalTitleActivity } from "./terminal-title-activity.mjs";
import { recordGuardIncident } from "./guard-incidents.mjs";
import { prepareAntigravityTerminal, writeAntigravityBridge, antigravityCommand, antigravityNativeToolEnv, antigravityWindowHome, inspectAntigravitySession, discoverAntigravitySession } from "./antigravity-terminal.mjs";
import { startAntigravityAcp } from "./antigravity-acp.mjs";
import { neonTransport, neonClaudeSettings } from "./neon-transport.mjs";
import { startCodexLiveControl, inspectCodexLiveTurn, interruptCodexLiveTurn, manualStopHeld,
  controlledCodexRun, withCodexHandoffTarget, inspectCodexHandoffTurn, readCodexHandoffDelivery, withCodexLiveControl } from "./codex-live-control.mjs";
import { inspectCodexSessionMetrics, normalizeHandoffSettings, projectHandoffSettings } from "./codex-session-metrics.mjs";
import { assertWorkNotDeleted } from "./work-delete-plan.mjs";
import { blockedHandoffForRun, findTaskHandoff, handoffBlocksRecovery, sourceHandoffReserved, terminalHandoffJournalRoot } from "./codex-handoff-recovery.mjs";
import { localHandoffOwner, ownsLocalHandoff, terminalHandoffOwner } from "./codex-handoff-parity.mjs";
import { codexHandoffConfiguration, codexHandoffReadiness, codexHandoffThreshold, evaluateCodexAutoHandoff, recheckHandoffClaim,
  externalHandoffBinding, stableHandoffSource, projectTerminalAutoHandoffDiagnostics } from "./codex-auto-handoff.mjs";

export { projectTerminalAutoHandoffDiagnostics };

const directory = path.dirname(fileURLToPath(import.meta.url));
const runnerScript = path.resolve(directory, "../scripts/terminal-runner.mjs");
const focusScript = path.resolve(directory, "../scripts/focus-terminal.ps1");
const execFileAsync = promisify(execFile);
const serverScript = path.resolve(directory, "server.mjs");
// The name each CLI shows beside Bridge tool calls; the bridge_* tool names are unchanged.
export const MCP_SERVER_NAME = "cli_link";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const AGENT = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const REQUEST = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const publicChannelKeys = ["id", "name", "agentType", "host", "model", "protocol"];

export class TerminalServiceError extends Error {
  constructor(code, message) { super(message); this.name = "TerminalServiceError"; this.code = code; }
}

const fail = (code, message) => { throw new TerminalServiceError(code, message); };
const match = (value, pattern, label) => typeof value === "string" && pattern.test(value) ? value
  : fail("invalid_request", label === "project"
    ? "Invalid project (use an ASCII project ID starting with a letter or digit using only a-z, 0-9, '.', '_', or '-', max 64 chars)."
    : `Invalid ${label}.`);
const now = (deps) => new Date((deps.now ?? Date.now)()).toISOString();
const RUNNER_HEARTBEAT_TTL_MS = 45000;
const clone = (value) => value == null ? null : structuredClone(value);
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const channelSnapshot = (value) => value ? Object.fromEntries(publicChannelKeys.map((key) => [key, value[key] ?? null])) : null;
// A new window resolves its storage root from the same environment the channel preparation uses.
// Existing records keep the root recorded at creation, so a changed default never moves them.
const installationRoot = (deps) => resolveInstallationRoot({ installationRoot: deps.installationRoot, env: deps.baseEnv ?? process.env });

function text(value, label, maximum, nullable = false) {
  if (nullable && (value == null || value === "")) return null;
  if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\x00-\x1f\x7f]/.test(value)) fail("invalid_request", `Invalid ${label}.`);
  return value.trim();
}

function location(root, project) {
  return path.resolve(root, ".runtime", "terminals", match(project, PROJECT, "project"));
}

async function readRecord(root, project, id) {
  match(id, UUID, "terminal ID");
  try {
    const record = JSON.parse(await readFile(path.join(location(root, project), `${id}.json`), "utf8"));
    if (record.id !== id || record.project !== project || record.schemaVersion !== 1) fail("invalid_record", "The terminal record does not match its identity.");
    return record;
  } catch (error) {
    if (error.code === "ENOENT") fail("terminal_not_found", "This terminal is not registered.");
    throw error;
  }
}

async function recordIds(root, project) {
  const files = await readdir(location(root, project)).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  return files.filter(file => file.endsWith(".json") && UUID.test(file.slice(0, -5))).map(file => file.slice(0, -5));
}

async function terminalProjects(root, project) {
  if (project != null) return [project];
  const folders = await readdir(path.resolve(root, ".runtime", "terminals"), { withFileTypes: true })
    .catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  return folders.filter(entry => entry.isDirectory() && PROJECT.test(entry.name)).map(entry => entry.name);
}

async function records(root, project, read = readRecord, { ids, versions } = {}) {
  return (await Promise.all((ids ?? await recordIds(root, project)).map(async (id, index) => {
    try { return await read(root, project, id, versions?.[index]); }
    catch (error) { if (error.code === "terminal_not_found") return null; throw error; }
  }))).filter(Boolean);
}

function processStartHistory(record) {
  return ["runner", "cli"].flatMap(role => {
    const started = entry => entry.event === `${role}_started` && entry.runId === record.runId;
    const latest = (record.history ?? []).findLast(started);
    const matching = (record.history ?? []).findLast(entry => started(entry) && entry[`${role}Pid`] === record[`${role}Pid`]);
    return [...new Set([latest, matching].filter(Boolean))].map(entry => ({ event: entry.event, runId: entry.runId,
      at: entry.at, [`${role}Pid`]: entry[`${role}Pid`] }));
  });
}

// Discovery never needs requests, delivery bodies or the whole launch history.
// Actual sends/recovery and controls keep using readRecord under their existing locks.
function handoffView(record) {
  return projectHandoffSettings({ ...record, handoffOwner: terminalHandoffOwner(record) });
}

function monitorRecord(record) {
  const view = Object.fromEntries(["id", "project", "agentType", "homeDirectory", "runId", "nativeSessionId",
    "revision", "selectedChannelId", "channelMode", "runnerPid", "cliPid", "status", "recover", "autoReceive",
    "lastError", "launchRequestedAt", "lastHeartbeatAt", "activityStoreId"].map(key => [key, record[key]]));
  for (const key of ["kind", "cwd", "installationRoot", "terminalHomeRoot", "controlledNativeSessionIds", "nativeControlEnabled"])
    if (record[key] !== undefined) view[key] = record[key];
  if (record.nativeControl) view.nativeControl = { state: record.nativeControl.state, runId: record.nativeControl.runId };
  Object.assign(view, handoffView(record));
  view.handoffAttempt = record.handoffAttempt;
  view.recoverySettings = record.recoverySettings;
  if (record.manualStop) view.manualStop = record.manualStop;
  if (record.sessionRecovery) view.sessionRecovery = { state: record.sessionRecovery.state, previousRun: !!record.sessionRecovery.previousRun };
  if (record.compactionChange) view.compactionChange = { runId: record.compactionChange.runId, state: record.compactionChange.state };
  if (record.codexRecovery) view.codexRecovery = Object.fromEntries(["runId", "sessionId", "state", "code"].map(key => [key, record.codexRecovery[key]]));
  view.history = processStartHistory(record);
  return view;
}

function activityRecord(record) {
  return { ...Object.fromEntries(["id", "project", "agentId", "agentType", "title", "revision", "status",
    "nativeSessionId", "candidateSessionId", "previousNativeSessionIds", "runId", "autoReceive", "launchTaskId",
    "createdAt", "updatedAt", "lastUsedAt", "homeDirectory", "runnerPid", "cliPid", "lastError",
    "launchRequestedAt", "lastHeartbeatAt", "activityStoreId"].map(key => [key, record[key]])),
    ...handoffView(record), history: processStartHistory(record), desktopSources: linkedDesktopSources(record),
    summaryState: { selectedChannelId: record.selectedChannelId, channelMode: record.channelMode,
      recover: record.recover === true, windowKey: record.windowKey, nativeTabIdentity: record.nativeTabIdentity,
      nativeControlEnabled: record.nativeControlEnabled,
      nativeWindowGroup: record.nativeWindowGroup, windowGroupPreference: record.windowGroupPreference,
      recovery: manualStopHeld(record) ? { state: "waiting_for_user", code: "manual_stop", attempts: record.codexRecovery?.attempts ?? 0 }
        : record.codexRecovery?.runId === record.runId ? Object.fromEntries(["state", "code", "attempts", "nextAttemptAt", "lastSentAt"]
        .map(key => [key, record.codexRecovery[key]])) : null,
      lastAttempt: record.codexRecovery?.runId === record.runId && record.codexRecovery.lastAttempt
        ? { state: record.codexRecovery.lastAttempt.state, at: record.codexRecovery.lastAttempt.at } : null } };
}

async function terminalRecordVersion(file) {
  const value = await lstat(file, { bigint: true }).catch(() => null);
  return value?.isFile() && value.ino > 0n && typeof value.mtimeNs === "bigint" && typeof value.ctimeNs === "bigint"
    ? [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":") : null;
}

export async function scanTerminalRegistry(root, project) {
  const projects = await terminalProjects(root, project);
  return Promise.all(projects.map(async name => {
    const folder = location(root, name);
    const ids = await recordIds(root, name);
    const versions = await Promise.all(ids.map(id => terminalRecordVersion(path.join(folder, id + ".json"))));
    if (versions.includes(null)) throw new Error("Unverified terminal record generation");
    return { project: name, ids, versions };
  }));
}

async function readRecordProjection(root, project, id, cache, select, { key = `${project}:${id}`, pending, version } = {}) {
  const file = path.join(location(root, project), `${id}.json`);
  const before = version ?? await terminalRecordVersion(file), cached = cache.get(key);
  if (before && cached?.version === before) return cached.view;
  cache.delete(key);
  const read = async () => {
    const view = select(await readRecord(root, project, id));
    // Atomic replacements (even same size/mtime), failed metadata and changes during
    // the read cannot populate reusable discovery. There is no cached control decision.
    if (before && before === await terminalRecordVersion(file)) {
      cache.set(key, { version: before, view });
      if (cache.size > 512) cache.delete(cache.keys().next().value);
    }
    return view;
  };
  if (!before || !pending) return read();
  const generation = JSON.stringify([key, before]);
  if (!pending.has(generation)) pending.set(generation, read().finally(() => pending.delete(generation)));
  return pending.get(generation);
}

// Activity discovery keeps no request, delivery or launch-history bodies.
// Full cards and every control still read the selected record directly. File
// identity is checked per display read; process liveness and activity stay fresh.
const displayActivityRecords = new Map();
// Global activity and client pages discover the same registry concurrently.
// Share only matching, in-flight display projections; monitor/control reads stay separate.
const displayActivityReads = new Map();
async function readActivityRecord(root, project, id, version) {
  const key = path.join(location(root, project), `${id}.json`);
  return clone(await readRecordProjection(root, project, id, displayActivityRecords, activityRecord,
    { key, pending: displayActivityReads, version }));
}

async function* monitorRecords(root, project, cache) {
  const files = await readdir(location(root, project)).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  for (const file of files) if (file.endsWith(".json") && UUID.test(file.slice(0, -5))) {
    try { yield await readRecordProjection(root, project, file.slice(0, -5), cache, monitorRecord); }
    catch (error) { if (error.code !== "terminal_not_found") throw error; }
  }
}

async function locked(root, project, work) {
  const folder = location(root, project);
  await mkdir(folder, { recursive: true });
  const release = await acquireDirectoryLock(path.join(folder, ".lock"));
  try { return await work(); } finally { await release(); }
}

// Claude history may be shared by windows in different projects. Serialize a
// launch reservation with session mutations before taking the project lock.
// Once reserved, a starting/unknown/running window blocks history changes.
async function withSessionLifecycle(root, work) {
  const folder = path.resolve(root, ".runtime", "terminals");
  await mkdir(folder, { recursive: true });
  const release = await acquireDirectoryLock(path.join(folder, ".session-lifecycle.lock"));
  try { return await work(); } finally { await release(); }
}

// Keep the existing terminal -> workflow lock order. Dispatch and native inbox
// sends cannot race a destructive work operation while this guard is held.
export async function withWorkDeletionTerminals(root, project, operation, deps = {}) {
  return locked(root, project, async () => {
    const windows = await records(root, project);
    return operation(async tasks => {
      const blockers = [];
      for (const task of tasks) {
        if (task.status === "completed" && !task.run) continue;
        const agentId = task.targetAgentId ?? task.assignedAgentId;
        const window = windows.find(record => record.agentId === agentId || record.id === task.run?.terminalId);
        if (window && !["idle", "exited"].includes((await observation(window, deps)).state))
          blockers.push({ kind: "task", id: task.id, code: "work_terminal_reserved" });
        else if (!window && /^terminal-(claude|codex|antigravity)-/.test(agentId ?? ""))
          blockers.push({ kind: "task", id: task.id, code: "work_terminal_unknown" });
      }
      return blockers;
    });
  });
}

async function save(root, record, deps, { revision = true, signal } = {}) {
  if (revision) record.revision++;
  record.updatedAt = now(deps);
  await atomicWrite(path.join(location(root, record.project), `${record.id}.json`), JSON.stringify(record) + "\n", { signal });
}

async function reusedTerminalProcesses(record, roles, deps, replacedRuns = null) {
  const candidates = roles.flatMap(([role, present]) => {
    const pid = record[`${role}Pid`];
    const event = present && record.runId && (record.history ?? []).findLast(entry => entry.event === `${role}_started`
      && entry.runId === record.runId && entry[`${role}Pid`] === pid);
    const key = JSON.stringify([record.project, record.id, record.runId, role, pid, event?.at]);
    return event && Number.isFinite(Date.parse(event.at)) ? [{ role, pid, at: event.at, key }] : [];
  });
  if (!candidates.length) return [];
  const pending = candidates.filter(entry => !replacedRuns?.has(entry.key));
  const starts = pending.length ? await (deps.readProcessStartTimes ?? readWindowsProcessStartTimes)(pending.map(entry => entry.pid)).catch(() => []) : [];
  return candidates.filter(entry => {
    if (replacedRuns?.has(entry.key)) return true;
    if (!processStartedAfter(entry.pid, entry.at, starts)) return false;
    if (replacedRuns) {
      replacedRuns.add(entry.key);
      if (replacedRuns.size > 512) replacedRuns.delete(replacedRuns.values().next().value);
    }
    return true;
  }).map(entry => entry.role);
}

// Once a later process disproves a recorded spawn, that original run cannot
// become live again. Keep only this negative evidence for panel display, as the
// task display observer does. Controls never receive this reader.
export function createTerminalDisplayObserver() {
  const replacedRuns = new Set();
  return (record, deps) => observation(record, deps, true, replacedRuns);
}

function launchWithoutRunner(record, deps) {
  return Date.parse(now(deps)) - Date.parse(record.launchRequestedAt) < 30000
    ? { state: "starting" } : { state: "unknown", code: "runner_not_confirmed" };
}

async function observation(record, deps, checkExitIdentity = true, replacedRuns = null) {
  const alive = deps.isAlive ?? isProcessAlive;
  let runnerAlive = record.runnerPid ? await alive(record.runnerPid) : false;
  let cliAlive = record.cliPid ? await alive(record.cliPid) : false;
  if (record.status === "created") return { state: "idle" };
  if (record.lastError === "termination_unconfirmed") return { state: "unknown", code: "termination_unconfirmed" };
  if (record.status === "launch_unknown" && !record.runnerPid) return { state: "unknown", code: "launch_unconfirmed" };
  if (record.runnerPid && !runnerAlive && !cliAlive) return { state: "exited", code: record.status === "exited" ? "closed" : "runner_exited" };
  if (["exited", "error"].includes(record.status) && !runnerAlive && !cliAlive) return { state: "exited", code: record.lastError ?? "closed" };
  if (record.status === "starting" && !record.runnerPid) return launchWithoutRunner(record, deps);
  if (runnerAlive && (record.status === "starting" || cliAlive)
    && Date.parse(now(deps)) - Date.parse(record.lastHeartbeatAt) < RUNNER_HEARTBEAT_TTL_MS) {
    return { state: record.status === "starting" ? "starting" : "running" };
  }
  // Recovery only needs confirmed running. A stale heartbeat cannot become
  // running through the slower PID-reuse check, especially under the project lock.
  if (!checkExitIdentity) return { state: "unknown", code: "process_state_unconfirmed" };
  // A live PID may now belong to an unrelated process. Only exclude it when its
  // creation clearly follows this run's recorded spawn; missing evidence stays unknown.
  const reused = await reusedTerminalProcesses(record, [["runner", runnerAlive], ["cli", cliAlive]], deps, replacedRuns);
  if (reused.includes("runner")) runnerAlive = false;
  if (reused.includes("cli")) cliAlive = false;
  if (record.runnerPid && !runnerAlive && !cliAlive) return { state: "exited", code: record.status === "exited" ? "closed" : "runner_exited" };
  return { state: "unknown", code: "process_state_unconfirmed" };
}

async function taskTerminalRecord(root, task) {
  try { return await readRecord(root, task.project, task.run.terminalId); }
  catch (error) {
    if (error.code === "terminal_not_found") return null;
    throw error;
  }
}

export async function terminalHasExternalHandoff(root, task, record) {
  if (record === undefined) record = await taskTerminalRecord(root, task);
  if (!record || ownsLocalHandoff(record)) return false;
  const run = { agentId: record.agentId, agentType: record.agentType, terminalId: record.id, runId: record.runId };
  if (matchesTerminalTaskAttempt(task, run)) return true;
  return [record.taskResume, record.sessionRecovery].some(reservation =>
    reservation?.claim?.id === task.id && reservation.claim.attempts === task.attempts
    && matchesTerminalTaskAttempt(task, { ...run, runId: reservation.previousRun?.runId }));
}

export async function terminalTaskInTransition(root, task, deps = {}) {
  let record;
  try { record = await taskTerminalRecord(root, task); }
  catch { return true; }
  if (await handoffBlocksRecovery(root, task, deps.journalRoot, record)) return true;
  if (!record) return false;
  if (record.runId !== task.run.runId && ![record.taskResume, record.sessionRecovery].some(reservation =>
    reservation?.previousRun?.runId === task.run.runId && reservation.claim?.id === task.id && reservation.claim.attempts === task.attempts)) return false;
  if (record.lastError === "termination_unconfirmed") return true;
  if (record.runId === task.run.runId && record.runnerPid === task.run.runnerPid && record.cliPid === task.run.workerPid) return false;
  return (await observation(record, deps)).state !== "exited";
}

// A window closed before its runner claimed the launch has no process lease.
// Explicit reopening can replace that reservation under the same project lock
// used by runnerUpdate; a delayed runner then fails its old runId check.
function canRetryUnclaimedLaunch(record, observed) {
  return observed.code === "runner_not_confirmed" && record.status === "starting"
    && !record.runnerPid && !record.cliPid && UUID.test(record.runId ?? "")
    && !record.sessionRecovery?.previousRun
    && !record.history.some(entry => entry.runId === record.runId && ["runner_started", "cli_started"].includes(entry.event));
}

const sessionOptions = (record, deps) => ({ homeDirectory: record.homeDirectory, sessionId: record.nativeSessionId,
  userHomeDirectory: (deps.baseEnv ?? process.env).USERPROFILE || os.homedir() });
const codexDisplayReaders = createCodexDisplayReaders();
const sessionInfo = (record, deps, options) => record.agentType === "claude"
  ? inspectClaudeSession(sessionOptions(record, deps), { readDirectory: deps.readHistoryDirectory, readMetadata: deps.readHistoryMetadata }).catch(() => ({ state: "unavailable", title: null, version: null }))
  : (record.agentType === "antigravity" ? inspectAntigravitySession(record)
    : inspectCodexSession(record, record.nativeSessionId, { ...options, ...deps.codexHistoryReaders }))
    .catch(() => ({ state: "unavailable", title: null, version: null }));

function canRemoveWindow(record, observed, session) {
  if (record.kind === "background" || !["idle", "exited"].includes(observed.state)) return false;
  if (record.agentType === "antigravity") return true;
  return ["claude", "codex"].includes(record.agentType) &&
    (!record.nativeSessionId || ["missing", "not_started", "unshared"].includes(session?.state));
}

// "exited" already discounts runner/CLI PIDs reused after their recorded start.
// A created record has no run evidence, so any live PID refuses. The WT launcher
// PID is never CLI evidence: it is saved after exit or as an unconfirmed launch.
async function nativeContactStopped(record, observed, deps) {
  if (observed.state === "exited") return true;
  if (observed.state !== "idle") return false;
  for (const pid of [record.runnerPid, record.cliPid])
    if (pid && await (deps.isAlive ?? isProcessAlive)(pid)) return false;
  return true;
}

async function verifyNativeContactOwner(root, record, snapshot) {
  const folders = await readdir(path.resolve(root, ".runtime", "terminals"), { withFileTypes: true });
  const projectNames = folders.filter(entry => entry.isDirectory() && PROJECT.test(entry.name)).map(entry => entry.name);
  const lists = await Promise.all(projectNames.map(name => records(root, name)));
  const others = [];
  for (const list of lists) {
    for (const other of list) {
      if (other.id === record.id && other.project === record.project || !path.isAbsolute(other.homeDirectory ?? "")) continue;
      if (!path.relative(path.resolve(other.homeDirectory), snapshot.homeDirectory))
        throw new NativeContactError("native_contact_path_conflict");
      others.push(other);
    }
  }
  for (let index = 0; index < others.length; index += 32) {
    const resolved = await Promise.all(others.slice(index, index + 32).map(other =>
      realpath(other.homeDirectory).catch(error => error.code === "ENOENT" ? null : Promise.reject(error))));
    for (const actual of resolved) {
      if (actual && !path.relative(actual, snapshot.resolvedHome))
        throw new NativeContactError("native_contact_path_conflict");
    }
  }
}

const terminalUsedAt = (record, activity) => [record.lastUsedAt, record.launchRequestedAt, record.createdAt, activity?.updatedAt]
  .filter((value) => typeof value === "string" && Number.isFinite(Date.parse(value))).sort().at(-1) ?? record.createdAt;
const windowKey = (record) => `${record.project}/${record.id}`;
// Legacy or partially written records can have no usable activity timestamp; keep those sortable.
const timestampText = value => typeof value === "string" ? value : "";
const recentWindowOrder = (left, right) => timestampText(right.lastUsedAt).localeCompare(timestampText(left.lastUsedAt))
  || left.project.localeCompare(right.project) || left.id.localeCompare(right.id);
const displayProjections = ["activity", "summary", "brief"];

// A runner killed with its tab can never save an exit receipt. Use the same
// live observation for all cards without rewriting the durable launch record.
function displayStatus(record, observed) {
  return ["starting", "running", "exited"].includes(record.status) ? observed.state : record.status;
}

function summaryExecutionState(record, observed, run) {
  // A replacement worker can share the run ID during a handoff. Only use the
  // window's observation for the exact process pair that claimed this task.
  if (!run.runnerPid || !run.workerPid || record.runnerPid !== run.runnerPid || record.cliPid !== run.workerPid) return "unknown";
  if (observed.state === "exited") return "interrupted";
  return observed.state === "running" ? "running" : "unknown";
}

async function card(root, record, deps, readQueueAvailable = codexQueueAvailable, projection = "full") {
  // Global work placement and approvals need only registered identities and
  // current activity. Opening a client's cards still resolves its native files.
  if (displayProjections.includes(projection)) {
    const [observed, activity] = await Promise.all([
      (deps.observeDisplayTerminal ?? observation)(record, deps), (deps.readActivity ?? readTerminalActivity)({ ...record, root }),
    ]);
    const base = { ...Object.fromEntries(["id", "project", "agentId", "agentType", "title", "revision",
      "nativeSessionId", "runId", "autoReceive", "launchTaskId", "createdAt", "updatedAt"].map(key => [key, record[key]])),
      status: displayStatus(record, observed), observation: observed, lastUsedAt: terminalUsedAt(record, activity) };
    if (projection === "brief") return { ...base, nativeSessionId: base.nativeSessionId ?? null, runId: base.runId ?? null,
      autoReceive: base.autoReceive === true, launchTaskId: base.launchTaskId ?? null };
    base.activity = activity;
    base.desktopSources = linkedDesktopSources(record);
    if (projection === "activity") return base;
    const saved = record.summaryState;
    return { ...base, ...handoffView(record),
      activity: activity ? Object.fromEntries(["source", "phase", "event", "updatedAt", "failure"].map(key => [key, activity[key]])) : null,
      selectedChannelId: saved.selectedChannelId, channelMode: saved.channelMode, lastError: record.lastError,
      nativeWindow: projectTerminalWindow({ ...record, ...saved }, observed),
      recovery: { enabled: saved.recover, ...(saved.recovery ?? {}), lastAttempt: saved.lastAttempt } };
  }
  // Codex window names come from the window record. Resolve conversation titles
  // only in history, avoiding a synchronous SQLite open for every window card.
  const readSession = sessionInfo(record, deps, { includeTitles: false });
  const [observed, activity, session, recoverable, nativePreferences, failureOrigin] = await Promise.all([
    (deps.observeDisplayTerminal ?? observation)(record, deps),
    (deps.readActivity ?? readTerminalActivity)({ ...record, root }),
    readSession,
    canRecover(record.agentType, { ...deps, installationRoot: record.installationRoot }, readQueueAvailable),
    projection === "recovery" ? null : readSession.then(session => readNativePreferences(record, session)),
    manualStopHeld(record) ? null : readCodexFailureOrigin(root, record, (deps.now ?? Date.now)()),
  ]);
  const channelSwitch = record.channelSwitch?.runId === record.runId ? record.channelSwitch : null;
  const common = {
    id: record.id, title: terminalDisplayTitle(record, session),
    project: record.project, agentType: record.agentType, cwd: record.cwd, selectedChannelId: record.selectedChannelId,
    recover: record.recover === true, canRecover: recoverable,
    recoverySettings: { intervalSeconds: record.recoverySettings?.intervalSeconds ?? 1, maxMinutes: record.recoverySettings?.maxMinutes ?? 0,
      settingsSource: record.recoverySettings?.settingsSource ?? "custom", policyMemory: record.recoveryPolicyMemory ?? activity?.recoveryPolicyMemory ?? null,
      retryableErrors: record.recoverySettings?.retryableErrors ?? [],
      ...(record.recoverySettings?.errorRules !== undefined ? { errorRules: record.recoverySettings.errorRules } : {}),
      restartOnResourceMismatch: resourceMismatchRecoveryEnabled(record) },
    sessionRecovery: record.sessionRecovery ? Object.fromEntries(["state", "requestId", "fromSessionId", "toSessionId", "requestedAt", "contextReadAt", "code"]
      .filter(key => record.sessionRecovery[key] !== undefined).map(key => [key, record.sessionRecovery[key]])) : null,
    recovery: manualStopHeld(record) ? { state: "waiting_for_user", code: "manual_stop", attempts: record.codexRecovery?.attempts ?? 0 }
      : record.agentType === "codex" && record.codexRecovery?.runId === record.runId
      ? { ...Object.fromEntries(["state", "code", "attempts", "checkedAt", "lastSentAt"].filter(key => record.codexRecovery[key] !== undefined).map(key => [key, record.codexRecovery[key]])),
        ...(failureOrigin ? { failureOrigin } : {}) }
      : activity?.recovery ?? null,
    revision: record.revision,
    channel: clone(channelSwitch?.channel ?? record.recordedChannel), recordedChannel: clone(record.recordedChannel),
    channelSwitch: channelSwitch ? { mode: channelSwitch.mode, requestedAt: channelSwitch.requestedAt } : null,
    nativeSessionId: record.nativeSessionId, runId: record.runId, observation: observed, activity,
    session: session ? { state: session.state, title: session.title, titleSource: session.titleSource ?? null, version: session.version } : null,
    createdAt: record.createdAt, updatedAt: record.updatedAt,
    lastUsedAt: terminalUsedAt(record, activity),
  };
  // The recovery catalog needs the same native identity and live observation,
  // but does not use launch preferences or native-contact management details.
  if (projection === "recovery") return common;
  // A native manual rename takes precedence. Only windows created without a
  // manual name adopt AI titles; older records retain their unclassified name.
  const nativeTitle = usesNativeTerminalTitle(record, session);
  const preferences = resolvedPreferences(record, nativePreferences);
  const archived = session?.state === "archived";
  const desktopSources = linkedDesktopSources(record);
  const desktopSource = desktopSources.find(source => source.threadId === record.desktopSource?.threadId?.toLowerCase());
  return {
    ...common,
    titleSource: nativeTitle ? session.titleSource : record.titleSource ?? null, model: preferences.model,
    channelMode: record.channelMode ?? "fixed",
    channelFallback: record.channelMode === SHARED_FALLBACK && record.channelFallback ? {
      switchedAt: record.channelFallback.switchedAt, failedChannelIds: record.channelFallback.failedChannelIds } : null,
    effort: preferences.effort, permissionMode: preferences.permissionMode, sandbox: preferences.sandbox, approvalPolicy: preferences.approvalPolicy,
    preferenceSources: preferences.sources, reportedModel: preferences.reportedModel,
    startup: startupChoices(record.agentType, record.startup),
    settingsSource: Object.values(preferences.sources).some(source => source.startsWith("native_")) ? "native_preferences" : "panel",
    ...handoffView(record),
    autoReceive: record.autoReceive === true, canAutoReceive: supportsNativeInbox(record.agentType) || record.agentType === "codex" && await readQueueAvailable(deps),
    channelDiagnostics: record.channelDiagnostics === true, canCaptureDiagnostics: supportsDiagnostics(record.agentType, record.selectedChannelId),
    canQueueDesktop: record.agentType === "codex" && observed.state === "running" && Boolean(record.nativeSessionId) && await readQueueAvailable(deps),
    inboxState: record.codexInbox?.state ?? null, launchTaskId: record.launchTaskId ?? null, launchRequestedAt: record.launchRequestedAt ?? null, createRequestId: record.createRequestId ?? null,
    ...(record.reopenPickup?.runId === record.runId && record.reopenPickup.state === "launched" ? { reopenPickupTaskId: record.reopenPickup.taskId } : {}),
    autoCompactTokens: record.autoCompactTokens ?? null, canConfigureCompaction: ["claude", "codex", "antigravity"].includes(record.agentType),
    canHotConfigureCompaction: observed.state === "running" && Boolean(record.nativeSessionId)
      && record.runnerCapabilities?.includes("live_compaction") === true,
    compactionChange: record.compactionChange?.runId === record.runId
      ? Object.fromEntries(["value", "state", "requestedAt", "appliedAt", "code"].filter(key => record.compactionChange[key] !== undefined)
        .map(key => [key, record.compactionChange[key]])) : null,
    initialTask: record.initialTask?.runId === record.runId ? clone(record.initialTask) : null,
    fullAccess: record.fullAccess ?? null,
    agentId: record.agentId, status: displayStatus(record, observed),
    startupFailure: record.status === "error" && !["running", "starting"].includes(observed.state) &&
      ["executable_missing", "terminal_host_missing", "unsupported_approval_policy", "invalid_cli_configuration", "diagnostics_start_failed", "terminal_task_resume_changed"].includes(record.lastError) ? record.lastError : null,
    recordedModel: record.recordedModel, modelSource: record.modelSource,
    desktopSource: desktopSource ? projectDesktopSource(root, record, desktopSource) : null,
    desktopSources: desktopSources.map(source => projectDesktopSource(root, record, source)),
    nativeWindow: projectTerminalWindow(record, observed),
    nativeContact: await inspectNativeContact(record, { ...deps, stopped: await nativeContactStopped(record, observed, deps), archived }),
    canManageSession: ["claude", "codex"].includes(record.agentType) && ["idle", "exited"].includes(observed.state) && ["saved", "shared", "archived"].includes(session?.state),
    canRemoveWindow: canRemoveWindow(record, observed, session),
    canRemoveDeletedWindow: ["idle", "exited"].includes(observed.state) && session?.state === "missing" && !!deletedCurrentReceipt(record)?.recoveryClosed,
    requiresNewSession: !archived && observed.state === "exited" && (session?.state === "missing" || record.attentionReason === "native_session_missing"
      || (!record.nativeSessionId && record.history.some((entry) => entry.event === "cli_started"))),
    attentionReason: record.attentionReason ?? null,
    canOpen: !archived && (observed.state !== "unknown" || canRetryUnclaimedLaunch(record, observed)), canConfigure: ["idle", "exited"].includes(observed.state) && !archived,
    canHotSwitch: observed.state === "running" && (record.agentType === "claude"
      || record.agentType === "codex" && record.runnerCapabilities?.includes("live_channel")),
  };
}

// Build display details after releasing mutation locks. Native files and process
// inspection must not keep another window from saving or claiming its runner.
const result = async (root, record, deps, action, duplicate = false, extra = {}) => ({ terminal: await card(root, record, deps), action, duplicate, ...extra });

export async function channelFor(agentType, channelId, deps, followCurrent = false) {
  if (!["codex", "claude", "antigravity"].includes(agentType)) fail("invalid_request", "Choose a supported CLI client.");
  const channels = await (deps.listChannels ?? listCliChannels)({ agentType });
  const selectedId = followCurrent && (channelId === undefined || channelId === "")
    ? channels.find(entry => entry.isCurrent === true)?.id : text(channelId, "channel ID", 256);
  const channel = channels.find((entry) => entry.id === selectedId && entry.agentType === agentType);
  if (!channel) fail("channel_unavailable", "Choose an available saved channel for this CLI.");
  if (channel.available === false) fail("channel_unavailable", "Start routing for this client in CC Switch, then refresh channels.");
  return channel;
}

export async function configuredChannel(root, agentType, input, record, deps) {
  const mode = input.channelMode ?? (input.channelId !== undefined ? "fixed" : record?.channelMode ?? "fixed");
  if (!["fixed", SHARED_FALLBACK].includes(mode) || mode === SHARED_FALLBACK && !["codex", "claude"].includes(agentType))
    fail("invalid_request", "Shared fallback is available for Codex CLI and CC.");
  if (mode === "fixed") return { mode, channel: await channelFor(agentType, input.channelId ?? record?.selectedChannelId, deps, !record) };
  const choices = await sharedFallbackChannels(await readRecoveryPolicy(root), agentType, deps);
  if (!choices.length) fail("shared_fallback_unavailable", "Choose shared backup channels first.");
  const current = record && await channelFor(agentType, record.selectedChannelId, deps).catch(() => null);
  const channel = input.channelId !== undefined ? choices.find(channel => channel.id === input.channelId)
    : supportsSharedFallback(current) ? current : choices[0];
  if (!channel) fail("shared_fallback_unavailable", "Choose an available channel from the shared list.");
  return { mode, channel };
}

function selectFallback(record, fallback, deps) {
  if (!fallback.repeated) {
    const channel = channelSnapshot(fallback.channel);
    record.selectedChannelId = channel.id;
    record.selectedChannelProtocol = channel.protocol;
    record.channelSwitch = { runId: record.runId, mode: "relay_reload", requestedAt: now(deps), channel };
    record.history.push({ event: "channel_fallback", ...clone(record.channelSwitch) });
  }
  record.channelFallback = fallback.state;
}

export async function confirmSharedFallbackResume(root, identity, plan, deps = {}) {
  // Match the Codex order: project lock before activity lock, never the reverse.
  return locked(root, identity.project, () => confirmResume(root, identity, plan, { ...deps, sharedFallbackOwned: true,
    commitSharedFallback: async (record, fallback) => {
      if (record.channelMode !== SHARED_FALLBACK || (await observation(record, deps, false)).state !== "running") return false;
      selectFallback(record, fallback, deps);
      await save(root, record, deps);
      return true;
    } }));
}

function previousRequest(record, requestId, fingerprint, fingerprintForProject) {
  const previous = record.requests.find((entry) => entry.id === requestId);
  // Only the persisted receipt can pin a pre-rename project. Project-neutral
  // callers (including configure's recovery_configured) keep the normal hash.
  if (fingerprintForProject && previous?.fingerprintProject !== undefined) {
    const project = match(previous.fingerprintProject, PROJECT, "project");
    fingerprint = fingerprintForProject(project);
  }
  if (previous && previous.fingerprint !== fingerprint) fail("request_conflict", "This request ID was already used with different settings.");
  return previous;
}

function expectRevision(record, expectedRevision) {
  if (!Number.isInteger(expectedRevision) || record.revision !== expectedRevision) fail("revision_conflict", "This terminal changed. Refresh it before applying this action.");
}

function summaryWork(tasks, terminal, record) {
  const claims = tasks.filter(task => task?.status === "in_progress" && task.run?.terminalId === terminal.id
    && task.run.runId === terminal.runId);
  const [current] = claims;
  if (current && (claims.length !== 1 || !terminal.agentId || !terminal.runId || current.project !== terminal.project
    || !Number.isSafeInteger(current.attempts) || current.attempts < 1 || !Number.isFinite(Date.parse(current.execution?.startedAt))
    || !matchesTerminalTaskAttempt(current, { agentId: terminal.agentId, agentType: terminal.agentType,
      terminalId: terminal.id, runId: terminal.runId }))) {
    return { state: "unknown", code: "claim_inconsistent", current: null };
  }
  const related = tasks.filter(task => task?.project === terminal.project
    && (task.assignedAgentId === terminal.agentId || task.targetAgentId === terminal.agentId));
  const pending = related.filter(task => task.status === "pending" && task.targetAgentId === terminal.agentId);
  const latest = related.filter(task => task.lastPacketId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return { state: "observed", current: current ? { taskId: current.id, revision: current.revision,
    attempt: current.attempts, status: current.status, replyToAgentId: current.replyToAgentId,
    executionState: summaryExecutionState(record, terminal.observation, current.run) } : null,
    pendingTasks: pending.length, pendingTaskIds: pending.slice(0, 20).map(task => task.id),
    lastResult: latest ? { taskId: latest.id, packetId: latest.lastPacketId, revision: latest.revision, status: latest.status } : null };
}

export async function listTerminals(root, project, deps = {}, { client = "all", limit = null, sessionIds = null, terminalIds = null, projection = "full" } = {}) {
  if (!["all", "claude", "codex", "antigravity", "desktop"].includes(client)) fail("invalid_request", "Invalid window client.");
  if (!["full", "recovery", "identity", ...displayProjections].includes(projection)) fail("invalid_request", "Invalid window projection.");
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000)) fail("invalid_request", "Invalid window limit.");
  if (sessionIds !== null && (!Array.isArray(sessionIds) || sessionIds.length < 1 || sessionIds.length > 20
    || sessionIds.some(id => typeof id !== "string" || !UUID.test(id)))) fail("invalid_request", "Invalid session selection.");
  if (terminalIds !== null && (!project || !Array.isArray(terminalIds) || !terminalIds.length || terminalIds.length > 50
    || new Set(terminalIds).size !== terminalIds.length || terminalIds.some(id => !UUID.test(id)))) fail("invalid_request", "Select exact window IDs within one project.");
  // Desktop rows have their own source in the workflow snapshot.
  if (client === "desktop") return { project: project ?? null, terminals: [], ...(limit === null ? {} : { limit, total: 0, hasMore: false }) };
  // Narrow displays select from the same small metadata as global discovery.
  // Do not read all launch/request histories just to show one client's first
  // page, or the recovery settings of a single native session.
  const metadataProjection = projection === "identity" || displayProjections.includes(projection);
  const selectBeforeRead = !metadataProjection && (client !== "all" || limit !== null || sessionIds !== null);
  const read = metadataProjection || selectBeforeRead ? readActivityRecord : readRecord;
  let all;
  if (terminalIds) {
    all = await Promise.all(terminalIds.map(id => read(root, project, id)));
  } else if (deps.displayRegistry) {
    all = (await Promise.all(deps.displayRegistry.map(entry => records(root, entry.project, read, entry)))).flat();
  } else {
    const projects = await terminalProjects(root, project);
    all = (await Promise.all(projects.map(name => records(root, name, read)))).flat();
  }
  if (client !== "all") all = all.filter(record => record.agentType === client);
  const selectedSessions = sessionIds && new Set(sessionIds.map(id => id.toLowerCase()));
  const matchesSession = record => typeof record.nativeSessionId === "string" && selectedSessions.has(record.nativeSessionId.toLowerCase());
  if (selectedSessions) all = all.filter(matchesSession);
  if (projection === "identity") {
    // Historical search needs the saved title/session, not current activity,
    // native settings, executable discovery or process liveness.
    const workers = sessionIds || terminalIds ? [] : await listWorkerTerminalTasks(root, project, all, deps, { client });
    const identities = all.map(record => Object.fromEntries(["id", "project", "agentId", "agentType", "title", "nativeSessionId"]
      .map(key => [key, record[key]])));
    identities.push(...workers.map(task => ({ id: workerTerminalId(task), project: task.project, agentId: task.execution.agentId,
      agentType: task.execution.agentType, title: `${task.execution.agentType === "claude" ? "Claude Code" : "Codex CLI"} · ${task.execution.agentId}`,
      nativeSessionId: null })));
    return { project: project ?? null, terminals: limit === null ? identities : identities.slice(0, limit) };
  }
  // Background workers have no native session/run identity for recovery rows.
  // Worker workflow discovery and native-window ranking are independent.
  const [workers, ranking] = await Promise.all([
    ["recovery", "summary", "brief"].includes(projection) || sessionIds || terminalIds ? [] : listWorkerTerminalTasks(root, project, all, deps, { client }),
    limit === null ? null : Promise.all([
      (deps.readPanelState ?? readPanelState)(root),
      Promise.all(all.map(async record => [windowKey(record), await (deps.readActivity ?? readTerminalActivity)({ ...record, root })])),
    ]),
  ]);
  let workerTasks = workers;
  const total = all.length + workerTasks.length;
  let activities, selectedUses;
  if (limit !== null) {
    // Only the small activity receipts and panel touch times are needed to rank
    // candidates. Old histories, native preferences and PIDs stay unread.
    const [panel, entries] = ranking;
    activities = new Map(entries);
    const usedAt = (record, at) => terminalUsedAt({ createdAt: at,
      lastUsedAt: panel.terminals.items[`terminal:${record.project}:${record.id}`]?.lastUsedAt });
    const candidates = [
      ...all.map(record => ({ id: record.id, project: record.project, record,
        lastUsedAt: usedAt(record, terminalUsedAt(record, activities.get(windowKey(record)))) })),
      ...workerTasks.map(task => { const entry = { id: workerTerminalId(task), project: task.project, task };
        return { ...entry, lastUsedAt: usedAt(entry, workerActivityAt(task)) }; }),
    ].sort(recentWindowOrder).slice(0, limit);
    selectedUses = new Map(candidates.map(entry => [windowKey(entry), entry.lastUsedAt]));
    all = candidates.flatMap(entry => entry.record ? [entry.record] : []);
    workerTasks = candidates.flatMap(entry => entry.task ? [entry.task] : []);
  }
  // Only recheck the selected rows of an exact display lookup. Recovery
  // scans have their own fresh-read and control paths.
  const exactDisplay = selectedSessions !== null && projection !== "recovery";
  const changed = () => fail("terminal_binding_changed", "Window binding changed during lookup. Query the session again.");
  const checkBinding = (selected, fresh) => {
    if (!fresh || ["agentId", "agentType", "nativeSessionId", "runId", "runnerPid", "cliPid"].some(key => fresh[key] !== selected[key])) changed();
  };
  if (selectBeforeRead) {
    all = (await Promise.all(all.map(async selected => {
      const record = await readRecord(root, selected.project, selected.id).catch(error => {
        if (error.code !== "terminal_not_found") throw error;
        return null;
      });
      if (exactDisplay) checkBinding(selected, record);
      if (!record) return null;
      if (activities && (record.agentType !== selected.agentType || record.runId !== selected.runId || record.nativeSessionId !== selected.nativeSessionId
        || record.candidateSessionId !== selected.candidateSessionId || record.homeDirectory !== selected.homeDirectory
        || JSON.stringify(record.previousNativeSessionIds) !== JSON.stringify(selected.previousNativeSessionIds))) {
        activities.set(windowKey(record), await (deps.readActivity ?? readTerminalActivity)({ ...record, root }));
      }
      return record;
    }))).filter(Boolean);
    // A native session may change between discovery and its selected full read.
    // Never show the old session's recovery form for the new one.
    if (client !== "all") all = all.filter(record => record.agentType === client);
    if (selectedSessions) all = all.filter(matchesSession);
  }
  // A listing is one observation, not one PowerShell process per stale window.
  // Reuse it only here; actions still perform their own fresh identity checks.
  const alive = deps.isAlive ?? isProcessAlive;
  const pids = [...new Set(all.flatMap(record => [record.runnerPid, record.cliPid]).filter(Boolean))];
  const live = new Map(await Promise.all(pids.map(async pid => [pid, await alive(pid)])));
  let starts;
  // Shared Claude homes contain the same project directories for every window.
  // List their names once per request; each matching file is still checked fresh.
  const historyDirectories = new Map();
  const cardDeps = { ...deps, isAlive: pid => live.get(pid) ?? false,
    codexHistoryReaders: deps.codexHistoryReaders ?? codexDisplayReaders,
    // Both window and recovery cards are display reads. Reuse the versioned
    // native titles while still checking identity and file state per card.
    // Launch/configure/history actions call card directly with fresh readers.
    ...(!displayProjections.includes(projection) && all.some(record => record.agentType === "claude")
      ? { readHistoryMetadata: deps.readHistoryMetadata ?? await createClaudeDisplayMetadataReader(path.join(root, ".runtime", "claude-recovery-metadata.json")) } : {}),
    ...(activities ? { readActivity: record => activities.get(windowKey(record)) } : {}),
    readHistoryDirectory: (folder, options) => {
      const key = JSON.stringify([folder, options?.withFileTypes === true]);
      if (!historyDirectories.has(key)) historyDirectories.set(key, (deps.readHistoryDirectory ?? readdir)(folder, options));
      return historyDirectories.get(key);
    },
    readProcessStartTimes: () => starts ??= (deps.readProcessStartTimes ?? readWindowsProcessStartTimes)(pids.filter(pid => live.get(pid))) };
  // Queue capability discovery scans the same executable candidates per root.
  // Share only this listing's promise; refreshes and actions still resolve anew.
  const queueCapabilities = new Map();
  const readQueueAvailable = (checkDeps) => {
    const key = installationRoot(checkDeps);
    if (!queueCapabilities.has(key)) queueCapabilities.set(key, codexQueueAvailable(checkDeps));
    return queueCapabilities.get(key);
  };
  const terminals = await Promise.all(all.map((record) => card(root, record, cardDeps, readQueueAvailable, projection)));
  if (projection === "summary") {
    // Read one metadata projection per selected project, never task histories.
    const byWindow = new Map(all.map(record => [windowKey(record), record]));
    for (const name of new Set(terminals.map(terminal => terminal.project))) {
      const selected = terminals.filter(terminal => terminal.project === name);
      const work = await readWorkflowProjection(root, name, state => Object.fromEntries(selected.map(terminal =>
        [terminal.id, summaryWork(state.tasks, terminal, byWindow.get(windowKey(terminal)))])),
      { metadataOnly: true, readOnlySelection: true }).catch(error => Object.fromEntries(selected.map(terminal => [terminal.id,
        { state: "unknown", code: workflowReadFailureCode(error) }])));
      for (const terminal of selected) terminal.work = work[terminal.id];
    }
  }
  if (exactDisplay) await Promise.all(all.map(async record => {
    const fresh = await readActivityRecord(root, record.project, record.id).catch(error => {
      if (error.code === "terminal_not_found") changed();
      throw error;
    });
    checkBinding(record, fresh);
  }));
  if (projection !== "recovery") terminals.push(...await projectWorkerTerminals(workerTasks, deps));
  if (selectedUses) for (const terminal of terminals) terminal.lastUsedAt = selectedUses.get(windowKey(terminal));
  terminals.sort(recentWindowOrder);
  return { project: project ?? null, terminals, ...(limit === null ? {} : { limit, total, hasMore: total > terminals.length }) };
}

// An omitted opt-in keeps the stored choice, so old records and their fingerprints survive.
async function receivePreference(value, agentType, current = false, deps = {}) {
  if (value === undefined) return current;
  if (typeof value !== "boolean") fail("invalid_request", "Invalid automatic pickup choice.");
  if (value && !supportsNativeInbox(agentType) && !(agentType === "codex" && await codexQueueAvailable(deps))) {
    fail("auto_receive_unsupported", "This client has no native inbox yet; pick up its work manually.");
  }
  return value;
}

const canRecover = async (agentType, deps, readQueueAvailable = codexQueueAvailable) => supportsRecovery(agentType) || agentType === "codex" && await readQueueAvailable(deps);
// Claude uses StopFailure; Codex uses official failed-turn metadata plus its native queue.
async function recoverPreference(value, agentType, current = false, deps = {}) {
  if (value === undefined) return current;
  if (typeof value !== "boolean") fail("invalid_request", "Invalid interrupted-turn recovery choice.");
  if (value && !await canRecover(agentType, deps)) {
    fail("recovery_unsupported", "This client has no supported native recovery transport.");
  }
  return value;
}

export function compactionPreference(value, agentType, current = null) {
  if (value === undefined) return current;
  if (value === null) return null;
  if (!["claude", "codex", "antigravity"].includes(agentType)) fail("compaction_unsupported", "This client does not support a session compaction threshold.");
  if (!Number.isInteger(value) || value < 100000 || value > 1000000) {
    fail("invalid_request", "The compaction threshold must be an integer between 100000 and 1000000 tokens.");
  }
  return value;
}

function diagnosticsPreference(value, agentType, current = false) {
  if (value !== undefined && typeof value !== "boolean" || value === true && !["codex", "claude", "antigravity"].includes(agentType))
    fail("invalid_request", "Choose a supported HTTP/SSE CLI window for diagnostics.");
  return value ?? current;
}

const supportsDiagnostics = (agentType, channelId) => ["codex", "claude", "antigravity"].includes(agentType) && !isMagpieChannelId(channelId) && channelId !== agyGoogleAccountId;
function validateDiagnosticChannel(enabled, channelId) {
  if (enabled && channelId === agyGoogleAccountId) fail("agy_account_diagnostics_unavailable",
    "Google account connections are managed by Antigravity. Turn off channel diagnostics for this window.");
  if (enabled && isMagpieChannelId(channelId)) fail("magpie_route_unsupported",
    "Magpie channels use their local gateway directly. Turn off this window's channel diagnostics before reopening it.");
}

export async function readTerminalDiagnostics(root, input) {
  const record = await readRecord(root, input.project, input.terminalId);
  return { ...await readChannelDiagnostics(root, { project: record.project, terminalId: record.id, runId: record.runId,
    client: record.agentType === "claude" ? "claude" : record.agentType === "antigravity" ? "antigravity-cli" : "codex-cli" }),
    enabled: record.channelDiagnostics === true, supported: supportsDiagnostics(record.agentType, record.selectedChannelId),
    ...(record.selectedChannelId === agyGoogleAccountId ? { reason: "google_account" } : {}) };
}

export async function readAntigravityTerminalModels(root, input, deps = {}) {
  const record = await readRecord(root, input.project, input.terminalId);
  expectRevision(record, input.expectedRevision);
  if (record.agentType !== "antigravity" || record.selectedChannelId !== agyGoogleAccountId ||
      record.recordedChannel?.id !== agyGoogleAccountId || !input.sessionId || record.nativeSessionId !== input.sessionId)
    fail("session_unavailable", "Open the saved Google account session first.");
  if (!["idle", "exited"].includes((await observation(record, deps)).state)) fail("terminal_busy", "The window is already open.");
  const prepared = await (deps.prepareChannel ?? prepareCliChannel)({ agentType: record.agentType, channelId: record.selectedChannelId,
    ...terminalChannelPaths(record), baseEnv: deps.baseEnv ?? process.env });
  const home = antigravityWindowHome(record);
  const client = (deps.startAcp ?? startAntigravityAcp)({ executable: prepared.executable, cwd: record.cwd,
    geminiDir: path.join(home, ".gemini"), env: { ...prepared.env, USERPROFILE: home, HOME: home } });
  try {
    const result = await client.load({ sessionId: input.sessionId, cwd: record.cwd, authMethod: "oauth-personal" });
    const latest = await readRecord(root, input.project, input.terminalId);
    expectRevision(latest, input.expectedRevision);
    if (latest.nativeSessionId !== record.nativeSessionId || latest.runId !== record.runId) fail("session_conflict", "The conversation changed.");
    return { sessionId: result.sessionId, model: result.model, models: result.models };
  } finally { await client.close(); }
}

function windowHandoffSettings(record, value) {
  if (value === undefined) return undefined;
  const settings = normalizeHandoffSettings(value);
  if (record.agentType !== "codex" || record.kind === "background" || settings.enabled && !ownsLocalHandoff(record))
    fail("invalid_request", "Select a locally managed Codex window for auto-handoff.");
  return settings;
}

export async function createTerminal(root, input, deps = {}) {
  const handoffSettings = windowHandoffSettings(input, input.handoffSettings);
  match(input.requestId, REQUEST, "request ID");
  if (input.taskId !== undefined) match(input.taskId, AGENT, "task ID");
  // A caller that must reserve work to the window's agent before it exists chooses its ID.
  if (input.terminalId !== undefined) match(input.terminalId, UUID, "terminal ID");
  if (input.fullAccess !== undefined && typeof input.fullAccess !== "boolean") fail("invalid_request", "Invalid full access choice.");
  if (input.deferOpen !== undefined && typeof input.deferOpen !== "boolean") fail("invalid_request", "Invalid deferred-open choice.");
  const autoReceive = await receivePreference(input.autoReceive, input.agentType,
    input.autoReceive === undefined && (supportsNativeInbox(input.agentType)
      || input.agentType === "codex" && await codexQueueAvailable(deps)), deps);
  const recover = await recoverPreference(input.recover, input.agentType,
    input.recover === undefined && await canRecover(input.agentType, deps), deps);
  const autoCompactTokens = compactionPreference(input.autoCompactTokens, input.agentType, 200000);
  const channelDiagnostics = diagnosticsPreference(input.channelDiagnostics, input.agentType);
  const preferences = validateCliPreferences(input.agentType, Object.fromEntries(preferenceFields.filter(field => input[field] !== undefined).map(field => [field, input[field]])));
  const legacyAccess = input.fullAccess !== undefined && !["permissionMode", "sandbox", "approvalPolicy"].some(field => Object.hasOwn(preferences, field))
    ? { fullAccess: input.fullAccess } : {};
  const startup = startupChoices(input.agentType, input.startup, { ...preferences, ...legacyAccess });
  const fingerprintInput = { action: "create", agentType: input.agentType, channelId: input.channelId, channelMode: input.channelMode, title: input.title ?? null, cwd: input.cwd, model: input.model ?? null, autoReceive: autoReceive || undefined, recover: recover || undefined,
    handoffSettings, autoCompactTokens: autoCompactTokens ?? undefined, fullAccess: input.fullAccess, channelDiagnostics: channelDiagnostics || undefined,
    effort: input.effort, permissionMode: input.permissionMode, sandbox: input.sandbox, approvalPolicy: input.approvalPolicy,
    ...(input.deferOpen === true ? { deferOpen: true } : {}),
    ...(input.startup !== undefined ? { startup } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.terminalId ? { terminalId: input.terminalId.toLowerCase() } : {}) };
  const fingerprint = hash(fingerprintInput);
  const created = await locked(root, input.project, async () => {
    const existing = await records(root, input.project);
    const previous = existing.find((record) => record.createRequestId === input.requestId);
    if (previous) {
      // Older omitted pickup/recovery/compaction choices used different defaults. Confirm
      // their original request without changing its saved choices or launching again.
      let replayInputs = [fingerprintInput];
      for (const field of ["autoReceive", "recover", "autoCompactTokens"])
        if (input[field] === undefined) replayInputs.push(...replayInputs.map(value => ({ ...value, [field]: undefined })));
      // A recovered old form makes its former manual default explicit. Accept
      // the old omitted fingerprint only when the stored choices still match.
      if (input.startup !== undefined && JSON.stringify(startup) === JSON.stringify(startupChoices(previous.agentType, previous.startup)))
        replayInputs.push(...replayInputs.map(value => ({ ...value, startup: undefined })));
      const legacyReplay = replayInputs.some(value => previous.createFingerprint === hash(value));
      if (previous.createFingerprint !== fingerprint && !legacyReplay) fail("request_conflict", "This request ID was already used with different settings.");
      return { record: previous, duplicate: true };
    }
    const { channel, mode } = await configuredChannel(root, input.agentType, input, null, deps);
    validateDiagnosticChannel(channelDiagnostics, channel.id);
    const cwd = text(input.cwd, "working directory", 500);
    if (!path.isAbsolute(cwd) || !(await stat(cwd).catch(() => null))?.isDirectory()) fail("invalid_workspace", "Choose an existing absolute working directory.");
    const id = input.terminalId?.toLowerCase() ?? randomUUID();
    if (existing.some((record) => record.id === id)) fail("request_conflict", "This terminal ID is already in use.");
    const rootDirectory = installationRoot(deps);
    const at = now(deps);
    const record = {
      schemaVersion: 1, id, project: input.project, agentType: input.agentType,
      title: terminalDisplayTitle({ agentType: input.agentType, cwd, channel,
        title: text(input.title ?? defaultTerminalTitle({ agentType: input.agentType, cwd }), "title", 160) }),
      titleSource: input.title == null ? "default" : "custom",
      cwd: path.resolve(cwd), selectedChannelId: channel.id, selectedChannelProtocol: channel.protocol, model: text(input.model, "model override", 120, true),
      channelMode: mode,
      autoReceive,
      ...(handoffSettings && { handoffSettings }),
      recover,
      recoverySettings: { settingsSource: "default" },
      autoCompactTokens,
      channelDiagnostics,
      startup,
      ...preferences,
      ...legacyAccess,
      revision: 1, agentId: `terminal-${input.agentType}-${id}`, status: "created",
      installationRoot: rootDirectory, ...await newTerminalHome(rootDirectory, id, deps, root),
      recordedChannel: null, recordedModel: null, modelSource: null, nativeSessionId: null,
      nativeSessionSource: null, previousNativeSessionIds: [], candidateSessionId: null, runId: null, windowKey: null,
      runnerPid: null, cliPid: null, launcherPid: null, launchRequestedAt: null, lastHeartbeatAt: null,
      lastError: null, attentionReason: null, history: [], requests: [], createRequestId: input.requestId, createFingerprint: fingerprint,
      createdAt: at, updatedAt: at,
    };
    if (input.taskId) {
      const launch = await validateLaunchTask(root, record, input.taskId, deps, deps.nativeTaskAssignment);
      if (record.agentType === "codex" && launch.replyToAgentId) record.createdByAgentId = launch.replyToAgentId;
    }
    await save(root, record, deps, { revision: false });
    return { record, duplicate: false };
  });
  const openRequestId = `create-${hash(input.requestId).slice(0, 40)}`;
  // A replay reports this create's own receipt, never a later contact or open.
  // The fingerprint pins deferOpen, so a deferred create never had an open request.
  if (input.deferOpen === true) {
    // A saved window must already be targetable before its first launch. Reserve
    // its identity without advertising an executor; only the runner marks it ready.
    // Do this after the terminal lock, and never overwrite a later registration.
    const record = created.record;
    await (deps.registerAgent ?? registerAgent)(root, { project: record.project, agentId: record.agentId,
      agentType: record.agentType, runtime: "external", displayName: terminalDisplayTitle(record).slice(0, 120),
      capabilities: ["implement", "review"], status: "unavailable", quality: "unknown",
      note: "Saved native window; not launched yet." }, { onlyIfMissing: true });
    return result(root, record, deps, "created", created.duplicate);
  }
  if (created.duplicate) return result(root, created.record, deps,
    created.record.requests.find(entry => entry.id === openRequestId)?.action ?? "created", true);
  return openTerminal(root, { project: input.project, terminalId: created.record.id, expectedRevision: created.record.revision,
    requestId: openRequestId, ...(input.taskId ? { taskId: input.taskId } : {}) }, deps);
}

async function verifyExternalClaudeSession(record, adoption, deps) {
  for (const pid of adoption.sourceProcessIds)
    if (await (deps.isAlive ?? isProcessAlive)(pid)) fail("external_session_busy", "Close the original CLI and its launcher before joining this conversation.");
  const config = await resolveClaudeConfigDirectory({ userHomeDirectory: (deps.baseEnv ?? process.env).USERPROFILE || os.homedir() });
  const shared = await realpath(path.join(config, "projects"));
  const source = path.resolve(adoption.sourceDirectory);
  if (path.relative(shared, path.dirname(source))) fail("external_session_source_mismatch", "Select the existing shared Claude conversation directory.");
  const session = await inspectClaudeHistorySession(source, adoption.sessionId);
  if (session?.state !== "shared" || session.version !== adoption.expectedSessionVersion)
    fail("session_conflict", "The original conversation changed; inspect it again before joining.");
  const samePath = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (!session.cwd || samePath(session.cwd) !== samePath(record.cwd))
    fail("task_workspace_mismatch", "Keep the original conversation's working directory.");
  return session;
}

// Explicitly join a stopped native CC conversation to a *deferred, unused*
// window. This registers its identity only: no history copy, launch, claim,
// old prompt replay, attempt change or recovery message is performed here.
export async function adoptClaudeSession(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  match(input.sessionId, UUID, "session ID");
  if (input.confirmSessionId !== input.sessionId || input.confirmedStopped !== true
    || !path.isAbsolute(input.sourceDirectory ?? "") || typeof input.expectedSessionVersion !== "string"
    || !Array.isArray(input.sourceProcessIds) || !input.sourceProcessIds.length || input.sourceProcessIds.length > 8
    || input.sourceProcessIds.some(pid => !Number.isInteger(pid) || pid <= 0))
    fail("invalid_request", "Confirm the exact stopped session, its source version, and original CLI/launcher process IDs.");
  const fingerprintFor = project => hash({ action: "adopt-session", ...input, project });
  const fingerprint = fingerprintFor(input.project);
  const saved = await withSessionLifecycle(root, () => locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint, fingerprintFor);
    if (previous) return { record, duplicate: true };
    expectRevision(record, input.expectedRevision);
    if (record.agentType !== "claude" || record.status !== "created" || record.runId || record.nativeSessionId || record.launchTaskId)
      fail("external_session_target_used", "Create a deferred, unused Claude window before joining an existing conversation.");
    const folders = await readdir(path.resolve(root, ".runtime", "terminals"), { withFileTypes: true });
    for (const folder of folders.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
      for (const other of await records(root, folder.name)) {
        if (other.agentType === "claude" && [other.nativeSessionId, ...(other.previousNativeSessionIds ?? [])].includes(input.sessionId))
          fail("session_already_owned", "This conversation is already registered; use its existing window.");
      }
    }
    const adoption = { sessionId: input.sessionId, sourceDirectory: path.resolve(input.sourceDirectory),
      expectedSessionVersion: input.expectedSessionVersion, sourceProcessIds: [...new Set(input.sourceProcessIds)], confirmedStoppedAt: now(deps) };
    await verifyExternalClaudeSession(record, adoption, deps);
    record.externalSessionAdoption = adoption;
    record.nativeSessionId = input.sessionId;
    record.nativeSessionSource = "confirmed_external_claude";
    record.history.push({ event: "external_session_joined", sessionId: input.sessionId, at: now(deps) });
    record.requests.push({ id: input.requestId, fingerprint, action: "session_joined", runId: null });
    await save(root, record, deps);
    return { record, duplicate: false };
  }));
  return { action: "session_joined", duplicate: saved.duplicate, terminal: {
    id: saved.record.id, project: saved.record.project, agentId: saved.record.agentId, revision: saved.record.revision,
    nativeSessionId: saved.record.nativeSessionId, status: saved.record.status },
    launched: false, taskClaimed: false, recoveryActive: false };
}

async function verifyFirstAdoptedLaunch(record, deps) {
  if (record.externalSessionAdoption && !record.history.some(entry => entry.event === "cli_started"))
    await verifyExternalClaudeSession(record, record.externalSessionAdoption, deps);
}

async function validateLaunchTask(root, record, taskId, deps, assignment = null) {
  match(taskId, AGENT, "task ID");
  const task = await (deps.getTask ?? getTask)(root, record.project, taskId).catch(() => null);
  if (!task || task.status !== "pending" || task.attempts >= task.maxAttempts
    || (task.targetAgentId && task.targetAgentId !== record.agentId
      && !(assignment?.agentId === task.targetAgentId && assignment.taskRevision === task.revision)))
    fail("task_not_available", "This task is no longer pending for this CLI window.");
  const savedCwd = task.workspacePath ?? task.cwd;
  if (task.kind === "review" && !task.workspacePath) fail("task_workspace_mismatch", "Prepare the isolated review workspace before opening its CLI.");
  const samePath = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  if (typeof savedCwd !== "string" || samePath(savedCwd) !== samePath(record.cwd))
    fail("task_workspace_mismatch", "Open this task from its saved working directory.");
  return task;
}

function launchTaskPrompt(record) {
  const revision = record.reopenPickup?.runId === record.runId && record.reopenPickup.taskId === record.launchTaskId
    ? ` at revision ${record.reopenPickup.taskRevision} on attempt 0` : "";
  return `CLI Link project=${record.project}, agentId=${record.agentId}, taskId=${record.launchTaskId} (not a claim). Read cli_link_get_task. If pending here${revision}, claim via cli_link_claim_task; use its workspace. Otherwise explain. Report once via cli_link_update_task.`;
}

async function pendingPickupTask(root, record, deps) {
  const rows = await readWorkflowProjection(root, record.project, state => state.tasks, { metadataOnly: true, waitMs: 750, readOnlySelection: true });
  const tasks = await inboxTasks(root, rows, record, deps);
  if (tasks.some(task => task.status === "in_progress"
    && (task.assignedAgentId === record.agentId || task.execution?.agentId === record.agentId))) return null;
  const ready = new Map(selectTaskEvents({ tasks, agentId: record.agentId, automaticAfter: automaticDeliveryAfter((deps.now ?? Date.now)()) }).events
    .filter(event => event.kind === "task_ready").map(event => [event.taskId, event.key]));
  const [task] = selectTasks(tasks.filter(row => {
    const cwd = row.workspacePath ?? row.cwd;
    return ready.has(row.id) && row.attempts === 0 && !row.execution && !row.run && !row.assignedAgentId
      && typeof cwd === "string" && !path.relative(record.cwd, cwd);
  }));
  return task ? { key: ready.get(task.id), taskId: task.id, taskRevision: task.revision } : null;
}

// A stopped window explicitly reopened on another fixed channel can take its
// original, still-unclaimed task through the ordinary startup prompt.
async function pendingPickupAfterReopen(root, record, source, deps) {
  if (!record.autoReceive || failedTaskHeld(record) || record.nativeSessionId !== source.sessionId
    || record.selectedChannelId !== source.channelId || record.channelMode !== "fixed") return null;
  const inbox = currentCodexInbox(record);
  if (Object.values(inbox.deliveries).includes("unconfirmed")
    || Object.values(inbox.receipts).some(row => row.state === "unconfirmed")) return null;
  const task = await pendingPickupTask(root, record, deps);
  if (!task) return null;
  if (inbox.deliveries[task.key] === "queued") {
    const receipts = Object.values(inbox.receipts).filter(row => row.eventKeys?.includes(task.key));
    if (receipts.length !== 1 || receipts[0].receiptProtocol !== "native_client_id") return null;
    const attempt = receipts[0];
    if (!(attempt.state === "received" && UUID.test(attempt.receivedTurnId) && UUID.test(attempt.receivedItemId))) {
      const receipt = await (deps.readCodexInboxReceipt ?? readCodexInboxReceipt)(record, attempt, deps);
      if (receipt.state !== "received" || receipt.clientUserMessageId !== attempt.clientUserMessageId
        || !UUID.test(receipt.turnId) || !UUID.test(receipt.itemId)) return null;
    }
  }
  const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(record, { ...deps, requireEmptyQueue: true });
  if (turn?.status !== "failed" || !UUID.test(turn.id) || turn.failure?.recovery !== "transient" || turn.failure.category !== "rate_limit"
    || !Number.isFinite(turn.completedAt) || !(turn.completedAt >= Date.parse(source.startedAt) && turn.completedAt < Date.parse(record.launchRequestedAt))) return null;
  const policy = effectiveRecoverySettings(record.recoverySettings, await readRecoveryPolicy(root),
    await recoveryChannel(root, { terminal: record }, deps), record.recoveryPolicyMemory);
  if (!recoveryRuleAllowed(turn.failure, policy.effective.errorRules, record.recoverySettings?.retryableErrors)) return null;
  return { taskId: task.taskId, taskRevision: task.taskRevision, failedTurnId: turn.id };
}

function resumeTaskPrompt(record) {
  const claim = record.taskResume.claim;
  return `CLI Link taskId=${claim.id}, project=${record.project}, agentId=${record.agentId}, attempt=${claim.attempts}. Read cli_link_get_task; receive queued instructions. Resume this claim from checkpoint in its workspace; do not claim again. Use cli_link_update_task once.`;
}

async function retainFreshNativePreferences(record, deps) {
  const source = { ...record, nativeSessionId: record.nativeSessionId ?? record.sessionRecovery?.fromSessionId ?? null };
  const preferences = resolvedPreferences(source, await readNativePreferences(source, await sessionInfo(source, deps)));
  const defaults = await readNativePreferences({ ...record, nativeSessionId: null }, null);
  for (const field of preferenceFields) {
    record[field] = preferences[field];
    (record.preferenceOverrides ??= {})[field] = defaults[field]?.value ?? null;
  }
}

async function taskResumeForLaunch(root, record, input, sourceSessionId, deps) {
  if (!record.runId || input.allowNewSession) return null;
  const reservation = record.taskResume ?? record.sessionRecovery;
  let claim = await windowClaim(root, record, deps);
  // A launcher or runner can fail before transferring the claim. The saved
  // reservation still identifies the stopped execution that must be resumed.
  if (claim === undefined && reservation?.previousRun)
    claim = await windowClaim(root, { ...record, runId: reservation.previousRun.runId }, deps);
  if (claim === undefined) fail("terminal_task_resume_changed", "Confirm this window's current task before reopening it.");
  if (!claim) return null;
  const task = await (deps.getTask ?? getTask)(root, record.project, claim.id);
  const allowedRunIds = [record.runId, reservation?.previousRun?.runId];
  if (task.status !== "in_progress" || task.assignedAgentId !== record.agentId || task.attempts !== claim.attempts
    || task.execution?.runtime !== "external" || task.run?.terminalId !== record.id || !allowedRunIds.includes(task.run?.runId)
    || reservation?.previousRun && (reservation.claim?.id !== claim.id || reservation.claim?.attempts !== claim.attempts)
    || record.taskResume && record.taskResume.sessionId !== record.nativeSessionId
    || !record.nativeSessionId || input.sessionId && input.sessionId !== sourceSessionId
    || input.taskId && input.taskId !== claim.id
    || (await observeExecution(task, deps)).state !== "interrupted" || await handoffBlocksRecovery(root, task, deps.journalRoot))
    fail("terminal_task_resume_changed", "The original task must be stopped and belong to this conversation before it can resume.");
  return { claim, previousRun: clone(task.run), sessionId: record.nativeSessionId };
}

function normalCodexExit(record) {
  const end = record.history?.findLast(entry => entry.event === "cli_exited" && entry.runId === record.runId);
  return record.status === "exited" && end?.exitCode === 0 && end.signal == null && end.nativeSessionId === record.nativeSessionId;
}

function windowExitResult(record, request, duplicate) {
  const exit = request.windowExit;
  const end = record.history.findLast(e => e.event === "cli_exited" && e.runId === request.runId
    && e.nativeSessionId === exit.sessionId && Date.parse(e.at) >= Date.parse(exit.requestedAt));
  const cli = end ? end.exitCode === 0 && end.signal == null ? "exited_normally" : "exited" : "unknown";
  return { project: record.project, terminalId: record.id, runId: request.runId, requestId: request.id,
    duplicate, windowExit: { ...exit, cli } };
}

export async function readTerminalWindowExit(root, input) {
  match(input.requestId, REQUEST, "request ID");
  const read = () => readRecord(root, input.project, input.terminalId);
  const find = record => record.requests.find(entry => entry.id === input.requestId && entry.windowExit);
  let record = await read(), request = find(record);
  if (!request) {
    const busy = await lstat(path.join(location(root, input.project), `${input.terminalId}.recovery.lock`))
      .catch(error => { if (error.code !== "ENOENT") throw error; return null; });
    record = await read(); request = find(record);
    if (!request && busy) fail("window_exit_check_pending", "The window is busy. Check this request ID again.");
    if (!request) fail("window_exit_not_found", "No exit request was recorded with this ID.");
  }
  return windowExitResult(record, request, true);
}

async function quietCodexTurn(record, deps, beforeRead) {
  const inbox = currentCodexInbox(record);
  if (Object.values(inbox.deliveries).includes("unconfirmed") || Object.values(inbox.receipts).some(row => row.state === "unconfirmed")
    || record.codexRecovery?.runId === record.runId && record.codexRecovery.lastAttempt?.state === "unconfirmed") return null;
  const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(record, { ...deps, requireEmptyQueue: true, windowExit: true }, beforeRead);
  const empty = turn?.status === "empty";
  if (!turn || turn.threadStatus === "active" || !empty && (!UUID.test(turn.id)
    || !["completed", "failed", "interrupted"].includes(turn.status))) return null;
  // Keep the native queue proof, including on the locked pre-quit read. A
  // matching end can supply missing milliseconds, never override a live turn.
  const session = await ownedCodexHandoffSession(record);
  const end = session && await readCodexRolloutEnd(session).catch(() => null);
  if (!end && (session || empty)) return null;
  if (end && (!empty && end.id !== turn.id || end.completedAt < turn.startedAt
    || end.completedAt > (deps.now ?? Date.now)())) return null;
  const stopped = end && end.status !== "completed";
  const completedAt = end?.completedAt ?? turn.completedAt;
  if (!Number.isFinite(completedAt)) return null;
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  if (activity?.phase === "needs_input" || ["pending", "decided"].includes(activity?.approval?.state)
    || activity?.compaction?.state === "started" && !(stopped && Date.parse(activity.compaction.updatedAt) < completedAt)
    || (completedAt + 999 < Date.parse(record.launchRequestedAt) && activity?.phase !== "idle")
    || activity?.phase === "working" && !(Date.parse(activity.updatedAt) < completedAt)) return null;
  return end?.id ?? turn.id;
}

// A controlled handoff already holds the per-window recovery lock and has a
// durable journal. Never expose this path to ordinary panel close requests.
const managedHandoff = Symbol("managedHandoff");

export async function closeTerminalWindow(root, input, deps = {}) {
  for (const key of ["terminalId", "expectedRunId", "expectedSessionId"]) match(input[key], UUID, key);
  match(input.requestId, REQUEST, "request ID");
  const { project, terminalId, expectedRunId, expectedSessionId, expectedRevision, requestId } = input;
  const fingerprintFor = name => hash(["quit_codex_window", name, terminalId, expectedRevision, expectedRunId, expectedSessionId]);
  const fingerprint = fingerprintFor(project);
  const read = () => readRecord(root, project, terminalId);
  const initial = await read(), previous = previousRequest(initial, requestId, fingerprint, fingerprintFor);
  if (previous) return windowExitResult(initial, previous, true);
  const managed = deps[managedHandoff];
  let releaseDelivery = managed ? null : await acquireDirectoryLock(path.join(location(root, project), `${terminalId}.recovery.lock`));
  let releaseActivity, releaseProject;
  const afterInput = async () => {
    const activity = releaseActivity, projectLock = releaseProject;
    releaseActivity = null; releaseProject = null;
    try { await activity?.(); } finally { await projectLock?.(); }
  };
  const afterCliExit = async () => { const unlock = releaseDelivery; releaseDelivery = null; await unlock?.(); };
  try {
    const record = await read(), replay = previousRequest(record, requestId, fingerprint, fingerprintFor);
    if (replay) return windowExitResult(record, replay, true);
    expectRevision(record, expectedRevision);
    if (managed) {
      const start = record.history.findLast(e => e.event === "cli_started" && e.runId === expectedRunId && e.cliPid === record.cliPid);
      if (!controlledCodexRun(record) || !nativeTabStartingTitle(record) || handoffGeneration(record) !== managed.generation
        || !Number.isFinite(Date.parse(start?.at)) || (deps.platform ?? process.platform) !== "win32") return false;
      // The display process owns /quit. The runner closes its app server only
      // after this TUI exits; never type into or terminate the server PID.
      const command = nativeWindowFocusCommand(record, deps);
      command.args.push("-QuitCodex", "-CliProcessId", String(record.nativeControl.tuiPid), "-CliRecordedAt", start.at);
      const quit = deps.quitNativeCodex ?? (await import("./native-window-exit.mjs")).quitNativeCodex;
      let authorized = false;
      const sent = await quit(command, { afterInput, afterCliExit, beforeQuit: async () => {
        if (authorized || deps.signal.aborted) return false;
        releaseProject = await acquireDirectoryLock(path.join(location(root, project), ".lock"), { waitMs: 1500 });
        releaseActivity = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
        const current = await read();
        if (handoffGeneration(current) !== managed.generation || current.handoffAttempt?.state !== "reserved") return false;
        const bound = managed.bound;
        const proof = await inspectCodexHandoffTurn(current, { ...deps, limitStop: bound.limitStop });
        const saved = await readHandoffActivity(current, deps);
        authorized = proof.queueEmpty === true && proof.turn.id === bound.turnId && saved?.version === managed.activityVersion
          && (await ownedCodexHandoffSession(current))?.version === bound.sessionVersion
          && await workflowVersionMatches(root, project, managed.workVersion, 750) && !deps.signal.aborted;
        return authorized;
      } });
      return authorized && sent.delivery === "sent";
    }
    if (record.agentType !== "codex" || record.kind === "background" || record.nativeControlEnabled
      || !nativeTabStartingTitle(record) || (deps.platform ?? process.platform) !== "win32")
      fail("window_exit_unsupported", "Use /quit in the original CLI window.");
    const sameTarget = current => current.revision === expectedRevision && current.runId === expectedRunId
      && current.nativeSessionId === expectedSessionId && current.cliPid === record.cliPid
      && current.runnerPid === record.runnerPid && current.status === "running" && !current.nativeControlEnabled
      && nativeTabStartingTitle(current) === nativeTabStartingTitle(record)
      && !(current.compactionChange?.runId === expectedRunId && ["queued", "stopping", "starting", "unconfirmed"].includes(current.compactionChange.state))
      && !["queued", "stopping", "starting"].includes(current.initialTask?.state)
      && !["requested", "stopping", "starting", "ready"].includes(current.sessionRecovery?.state);
    if (!sameTarget(record) || (await observation(record, deps, false)).state !== "running")
      fail("window_exit_changed", "The window or session changed. Refresh its current state.");
    const previousExit = record.requests.findLast(entry => entry.runId === record.runId && entry.windowExit?.sessionId === expectedSessionId);
    if (previousExit && previousExit.windowExit.delivery !== "not_sent") return windowExitResult(record, previousExit, true);
    const turnId = await quietCodexTurn(record, deps);
    if (!turnId) fail("window_exit_busy", "Wait for the original turn to finish before closing this window.");
    const start = record.history.findLast(e => e.event === "cli_started" && e.runId === record.runId && e.cliPid === record.cliPid);
    if (!start || !Number.isFinite(Date.parse(start.at))) fail("window_exit_unsupported", "Use /quit in the original CLI window.");
    const command = nativeWindowFocusCommand(record, deps);
    command.args.push("-QuitCodex", "-CliProcessId", String(record.cliPid), "-CliRecordedAt", start.at);
    await locked(root, project, async () => {
      const current = await read();
      previousRequest(current, requestId, fingerprint);
      if (!sameTarget(current)) fail("window_exit_changed", "The selected run changed.");
      current.requests.push({ id: requestId, fingerprint, action: "close_window", runId: expectedRunId,
        windowExit: { sessionId: expectedSessionId, turnId, requestedAt: now(deps), delivery: "unconfirmed", tab: "unknown" } });
      await save(root, current, deps, { revision: false });
    });
    let sent;
    try {
      const quit = deps.quitNativeCodex ?? (await import("./native-window-exit.mjs")).quitNativeCodex;
      sent = await quit(command, { afterInput, afterCliExit, beforeQuit: async () => {
        // Start the metadata client before taking the project lock. Serialize its final
        // queue/turn read and the native input with local senders and lifecycle changes.
        const current = await read();
        if (!sameTarget(current)) return false;
        const latest = await quietCodexTurn(current, deps, async () => {
          releaseProject = await acquireDirectoryLock(path.join(location(root, project), ".lock"), { waitMs: 1500 });
          releaseActivity = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
          return sameTarget(await read());
        });
        return Boolean(releaseActivity) && latest === turnId;
      } });
    } catch { sent = { delivery: "unconfirmed", tab: "unknown" }; }
    await afterInput();
    return await locked(root, project, async () => {
      const current = await read(), request = previousRequest(current, requestId, fingerprint);
      Object.assign(request.windowExit, sent);
      await save(root, current, deps, { revision: false });
      return windowExitResult(current, request, false);
    });
  } finally {
    try { await afterInput(); } finally { await afterCliExit(); }
  }
}

const failedTaskChanged = () => fail("codex_session_recovery_changed", "The original failed turn or task changed. Refresh its window.");
const sameFailedTask = (a, b) => a.runId === b.runId && a.sessionId === b.sessionId && a.turnId === b.turnId
  && a.taskId === b.taskId && a.attempt === b.attempt;
const failedTaskHeld = record => manualStopHeld(record) || record.codexRecovery?.lastAttempt?.state === "unconfirmed"
  || compactionReloadPending(record) || record.sessionRecovery && record.sessionRecovery.state !== "continued";

// Only an explicit operator action reads the native index. Ordinary window lists stay cheap.
export async function readFailedTaskTarget(root, input, deps = {}) {
  return inspectFailedTask(root, await readRecord(root, input.project, input.terminalId), deps);
}

async function inspectFailedTask(root, record, deps) {
  if (record.agentType !== "codex" || record.nativeControlEnabled || !UUID.test(record.nativeSessionId ?? "") || failedTaskHeld(record)) failedTaskChanged();
  const process = await observation(record, deps);
  if (process.state !== "running" && !(process.state === "exited" && normalCodexExit(record))) failedTaskChanged();
  const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(record, deps);
  const time = (deps.now ?? Date.now)(), launch = Date.parse(record.launchRequestedAt);
  if (turn?.status !== "failed" || !UUID.test(turn.id) || turn.failure?.error !== "upstreamRequestFailed" || turn.failure.recovery !== "unknown"
    || !Number.isFinite(launch) || !Number.isFinite(turn.completedAt) || turn.completedAt < launch || turn.completedAt > time) failedTaskChanged();
  const claim = await windowClaim(root, record, deps);
  if (!claim) failedTaskChanged();
  const task = await (deps.getTask ?? getTask)(root, record.project, claim.id);
  if (task.status !== "in_progress" || task.assignedAgentId !== record.agentId || task.attempts !== claim.attempts
    || task.execution?.runtime !== "external" || task.execution.attempt !== claim.attempts
    || task.run?.terminalId !== record.id || task.run.runId !== record.runId
    || task.run.runnerPid !== record.runnerPid || task.run.workerPid !== record.cliPid
    || !(Date.parse(task.execution.startedAt) <= turn.completedAt)) failedTaskChanged();
  return { revision: record.revision, state: process.state === "running" ? "exit_required" : "ready",
    failedTask: { runId: record.runId, sessionId: record.nativeSessionId, turnId: turn.id, taskId: task.id, attempt: claim.attempts } };
}

export async function openTerminal(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  if (input.taskId !== undefined) match(input.taskId, AGENT, "task ID");
  if (input.allowNewSession !== undefined && typeof input.allowNewSession !== "boolean") fail("invalid_request", "Invalid new-session choice.");
  if (input.nativeControl !== undefined && typeof input.nativeControl !== "boolean") fail("invalid_request", "Invalid native control choice.");
  const pinned = input.failedTask;
  if (pinned !== undefined && (!pinned || typeof pinned !== "object" || Array.isArray(pinned)
    || ![pinned.runId, pinned.sessionId, pinned.turnId].every(id => typeof id === "string" && UUID.test(id))
    || typeof pinned.taskId !== "string" || !AGENT.test(pinned.taskId) || !Number.isSafeInteger(pinned.attempt) || pinned.attempt < 1
    || Object.keys(pinned).length !== 5 || input.allowNewSession !== true || input.sessionId || input.taskId || input.restartEmpty || input.nativeControl !== undefined))
    fail("invalid_request", "Select the original failed turn and task attempt.");
  if (input.restartEmpty !== undefined && typeof input.restartEmpty !== "boolean"
    || input.restartEmpty && (!input.taskId || !UUID.test(input.expectedRunId ?? "")
      || !Number.isSafeInteger(input.expectedTaskRevision) || input.expectedTaskRevision < 1 || input.allowNewSession || input.sessionId))
    fail("invalid_request", "Restarting an empty CLI requires its current run and exact first task revision.");
  const fingerprint = hash({ action: "open", terminalId: input.terminalId, expectedRevision: input.expectedRevision, allowNewSession: input.allowNewSession ?? false,
    ...(pinned ? { failedTask: [pinned.runId, pinned.sessionId, pinned.turnId, pinned.taskId, pinned.attempt] } : {}),
    ...(input.nativeControl !== undefined ? { nativeControl: input.nativeControl } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId, expectedSessionVersion: input.expectedSessionVersion } : {}),
    ...(input.restartEmpty ? { restartEmpty: true, expectedRunId: input.expectedRunId, expectedTaskRevision: input.expectedTaskRevision } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}) });
  let preflightError;
  if (pinned) {
    const original = await readRecord(root, input.project, input.terminalId);
    if (!previousRequest(original, input.requestId, fingerprint)) {
      try {
        expectRevision(original, input.expectedRevision);
        if (original.runId !== pinned.runId || original.nativeSessionId !== pinned.sessionId || !normalCodexExit(original)) failedTaskChanged();
        const target = await inspectFailedTask(root, original, deps);
        if (target.state !== "ready" || !sameFailedTask(pinned, target.failedTask)) failedTaskChanged();
      } catch (error) {
        // A concurrent identical request may have reserved the new run during the native read.
        preflightError = error;
      }
    }
  }
  const prepared = await withSessionLifecycle(root, () => locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint);
    if (previous) {
      // A failed response can leave only the durable launch reservation. Retry
      // that same run: runnerUpdate atomically admits at most one native runner.
      if ((record.taskResume || input.allowNewSession && record.agentType === "codex") && previous.action === "launch_requested"
        && previous.runId === record.runId && record.status === "starting" && !record.runnerPid && !record.cliPid
        && (record.taskResume?.previousRun || record.sessionRecovery?.previousRun) && (deps.now ?? Date.now)() - Date.parse(record.launchRequestedAt) >= 30000) {
        const recovery = record.taskResume ?? record.sessionRecovery, task = await (deps.getTask ?? getTask)(root, record.project, recovery.claim.id);
        if (task.status !== "in_progress" || task.attempts !== recovery.claim.attempts || task.assignedAgentId !== record.agentId
          || JSON.stringify(task.run) !== JSON.stringify(recovery.previousRun) || await handoffBlocksRecovery(root, task, deps.journalRoot))
          fail(record.taskResume ? "terminal_task_resume_changed" : "codex_session_recovery_changed", "The original task changed before the pending launch could resume.");
        if (!record.taskResume) {
          await (deps.readSessionHandoff ?? readSessionHandoff)(root, record, deps);
          await retainFreshNativePreferences(record, deps);
          recovery.state = "starting"; recovery.startedAt = now(deps); recovery.deadlineAt = (deps.now ?? Date.now)() + 120000;
          delete recovery.code;
        } else await taskResumeForLaunch(root, record, input, record.nativeSessionId, deps);
        record.launchRequestedAt = now(deps);
        record.history.push({ event: "launch_retry_requested", runId: record.runId, requestId: input.requestId, at: record.launchRequestedAt });
        await save(root, record, deps);
        return { record, duplicate: false, action: "launch" };
      }
      return { record, duplicate: true, action: previous.action };
    }
    if (preflightError) throw preflightError;
    expectRevision(record, input.expectedRevision);
    const observed = await observation(record, deps);
    if (pinned && (observed.state !== "exited" || record.runId !== pinned.runId || record.nativeSessionId !== pinned.sessionId
      || !normalCodexExit(record) || failedTaskHeld(record))) failedTaskChanged();
    if (input.nativeControl !== undefined && (record.agentType !== "codex" || !["idle", "exited"].includes(observed.state)))
      fail("native_control_requires_stopped", "Select native control only when this Codex CLI is stopped.");
    if (input.restartEmpty) {
      if (record.runId !== input.expectedRunId || record.initialTask?.runId === record.runId)
        fail("initial_task_changed", "This window already has an initial task request or its run changed.");
      if (!record.runnerCapabilities?.includes("initial_task"))
        fail("initial_task_requires_runner", "This running CLI predates the initial-task entry. Keep it untouched; use the current runner on the next approved launch.");
      const releaseActivity = await acquireDirectoryLock(activityLockPath(record));
      try {
        await validateInitialTask(root, record, { taskId: input.taskId, taskRevision: input.expectedTaskRevision }, deps, observed);
        record.initialTask = { requestId: input.requestId, runId: record.runId, taskId: input.taskId,
          taskRevision: input.expectedTaskRevision, state: "queued", requestedAt: now(deps),
          deadlineAt: (deps.now ?? Date.now)() + 30000, runnerPid: record.runnerPid, cliPid: record.cliPid,
          terminalRevision: record.revision + 1 };
        record.requests.push({ id: input.requestId, fingerprint, action: "initial_task_requested", runId: record.runId });
        await save(root, record, deps);
        return { record, action: "initial_task_requested", duplicate: false };
      } finally { await releaseActivity(); }
    }
    const sourceSessionId = record.nativeSessionId;
    if (record.externalSessionAdoption && !record.history.some(entry => entry.event === "cli_started")) {
      if (input.allowNewSession || input.taskId || input.sessionId && input.sessionId !== sourceSessionId)
        fail("invalid_request", "The first joined launch resumes the original conversation without dispatching old work.");
      await verifyFirstAdoptedLaunch(record, deps);
    }
    if (input.sessionId) {
      if (!["idle", "exited"].includes(observed.state)) fail("terminal_busy", "Close this CLI first.");
      const session = await ownedSession(record, input.sessionId, deps);
      if (!["saved", "shared"].includes(session.state)) fail("session_unavailable", "Restore the conversation first.");
      if (session.version !== input.expectedSessionVersion) fail("session_conflict", "Conversation changed.");
      if (record.nativeSessionId && record.nativeSessionId !== input.sessionId)
        record.previousNativeSessionIds = [...new Set([...(record.previousNativeSessionIds ?? []), record.nativeSessionId])];
      record.nativeSessionId = input.sessionId;
      record.previousNativeSessionIds = (record.previousNativeSessionIds ?? []).filter(id => id !== input.sessionId);
    }
    const retryUnclaimed = canRetryUnclaimedLaunch(record, observed);
    let action = observed.state === "unknown" && !retryUnclaimed ? "attention_required" : ["running", "starting"].includes(observed.state) ? "focus" : "launch";
    if (input.taskId) {
      if (action !== "launch") {
        const initialInput = awaitingCodexInitialInput(record, observed.state, await (deps.readActivity ?? readTerminalActivity)(record));
        fail("terminal_busy", initialInput
          ? record.runnerCapabilities?.includes("initial_task")
            ? "This empty Codex CLI requires explicit restartEmpty with its current run and task revision. The owned child will be replaced and any unsent draft discarded."
            : "This open Codex CLI has no saved session yet. Enter the real task's pickup instruction in this window. For future launches, supply taskId when opening or create with deferOpen first."
          : "This CLI is already open. Use its existing pickup entry instead of restarting it.");
      }
      await validateLaunchTask(root, record, input.taskId, deps, deps.nativeTaskAssignment);
    }
    record.attentionReason = action === "attention_required" ? observed.code : null;
    if (action === "launch") {
      const session = await sessionInfo(record, deps);
      if (session?.state === "archived") { action = "attention_required"; record.attentionReason = "native_session_archived"; }
      else if (session?.title && record.agentType === "claude" && session.titleSource === "custom") {
        record.title = session.title;
        record.titleSource = "custom";
      }
      record.title = terminalDisplayTitle(record);
    }
    if (action === "launch" && record.runId && !(record.externalSessionAdoption && !record.history.some(entry => entry.event === "cli_started"))) {
      const session = await nativeSession(record).catch(() => ({ ambiguous: true }));
      if (session?.ambiguous || session?.missing) {
        if (!input.allowNewSession || (session.ambiguous && !Array.isArray(session.otherIds))) {
          action = "attention_required";
          record.attentionReason = session.ambiguous ? "native_session_unconfirmed" : "native_session_missing";
        }
        else record.previousNativeSessionIds = [...new Set([...(record.previousNativeSessionIds ?? []), ...(session.otherIds ?? [])])];
      }
      else if (session) { record.nativeSessionId = session.id; record.nativeSessionSource = session.source; }
      else if (!record.nativeSessionId && record.history.some((entry) => entry.event === "cli_started") && !input.allowNewSession) {
        action = "attention_required"; record.attentionReason = "native_session_missing";
      }
    }
    const taskResume = action === "launch" ? await taskResumeForLaunch(root, record, input, sourceSessionId, deps) : null;
    if (pinned && (action !== "launch" || record.nativeSessionId !== pinned.sessionId)) failedTaskChanged();
    let resumedSession = null;
    if (action === "launch" && input.allowNewSession && record.agentType === "codex" && record.runId) {
      const claim = await windowClaim(root, record, deps);
      if (pinned && (claim?.id !== pinned.taskId || claim.attempts !== pinned.attempt)) failedTaskChanged();
      if (claim === undefined) fail("codex_claim_unconfirmed", "Confirm the original task before opening a fresh conversation.");
      if (claim) {
        const task = await (deps.getTask ?? getTask)(root, record.project, claim.id);
        if (observed.state !== "exited" || task.execution?.runtime !== "external"
          || pinned && (task.status !== "in_progress" || task.assignedAgentId !== record.agentId || task.attempts !== pinned.attempt
            || task.run?.terminalId !== record.id || task.run.runId !== pinned.runId)
          || task.run?.runnerPid !== record.runnerPid || task.run?.workerPid !== record.cliPid
          || await handoffBlocksRecovery(root, task, deps.journalRoot))
          fail("codex_session_recovery_changed", "The original native execution is not confirmed stopped.");
        resumedSession = { requestId: input.requestId, reason: "explicit_reopen", state: "starting",
          fromSessionId: record.nativeSessionId, ...(pinned ? { turnId: pinned.turnId } : {}), claim, previousRun: clone(task.run),
          sourceSessionIds: [...new Set([...(record.sessionRecovery?.sourceSessionIds ?? []),
            ...(record.previousNativeSessionIds ?? []), record.nativeSessionId].filter(Boolean))],
          attempts: 1, requestedAt: now(deps), startedAt: now(deps), deadlineAt: (deps.now ?? Date.now)() + 120000 };
        await (deps.readSessionHandoff ?? readSessionHandoff)(root, { ...record, sessionRecovery: resumedSession }, deps);
      }
    }
    if (action === "launch" && input.allowNewSession) {
      // Capture native selections before removing their session metadata. The
      // isolated config may still contain the channel's different defaults.
      if (record.agentType === "codex") await retainFreshNativePreferences(record, deps);
      if (record.nativeSessionId) record.previousNativeSessionIds = [...new Set([...(record.previousNativeSessionIds ?? []), record.nativeSessionId])];
      record.history.push({ event: "new_session_requested", at: now(deps), previousNativeSessionId: record.nativeSessionId });
      record.nativeSessionId = null; record.nativeSessionSource = null;
    }
    if (action === "launch") {
      // A fresh conversation may have exited before consuming its handoff.
      // Resume that conversation with the gate intact, without transferring its
      // task a second time through the old fresh-session startup path.
      if (!input.allowNewSession && record.sessionRecovery) {
        if (record.sessionRecovery.state !== "continued") {
          if (record.nativeSessionId === record.sessionRecovery.fromSessionId)
            fail("codex_session_recovery_changed", "Open a fresh conversation to finish this session recovery.");
          await (deps.readSessionHandoff ?? readSessionHandoff)(root, record, deps);
          record.sessionRecovery.state = "ready";
          record.sessionRecovery.deadlineAt = (deps.now ?? Date.now)() + 120000;
          delete record.sessionRecovery.code;
        }
        delete record.sessionRecovery.previousRun;
      }
      const group = await resolveTerminalWindowGroup(root, record, { ...deps, taskId: input.taskId ?? taskResume?.claim.id ?? resumedSession?.claim.id });
      if (group) record.nativeWindowGroup = group;
      else delete record.nativeWindowGroup;
      if (retryUnclaimed) record.history.push({ event: "unclaimed_launch_replaced", runId: record.runId, at: now(deps), requestId: input.requestId });
      const oldChannel = record.channelSwitch?.runId === record.runId ? record.channelSwitch.channel?.id : record.recordedChannel?.id;
      let pickupSource;
      if (record.agentType === "codex" && observed.state === "exited" && record.status === "exited"
        && record.autoReceive && record.channelMode === "fixed" && oldChannel && record.selectedChannelId !== oldChannel
        && UUID.test(sourceSessionId) && sourceSessionId === record.nativeSessionId && UUID.test(record.runId)
        && !input.taskId && !input.allowNewSession && !taskResume && !failedTaskHeld(record)
        && !(record.nativeControlEnabled || input.nativeControl === true)
        && !record.codexRecovery?.replayStop && !["recovery_rule_disabled", "codex_interrupted"].includes(record.codexRecovery?.code)) {
        const oldActivity = await (deps.readActivity ?? readTerminalActivity)(record);
        if (oldActivity?.event !== "Interrupt" && oldActivity?.phase !== "needs_input")
          pickupSource = { startedAt: record.launchRequestedAt, sessionId: sourceSessionId, channelId: record.selectedChannelId };
      }
      // A legacy recovery directory carries no PID. A stopped window can
      // bind its next run to fresh activity storage without taking that lock.
      const strandedActivity = record.agentType === "codex" && observed.state === "exited" && !failedTaskHeld(record)
        && await readLegacyRecoveryReservation(activityLockPath(record), (deps.now ?? Date.now)());
      record.runId = randomUUID();
      delete record.mcpChildId;
      if (record.externalHandoffSessions && terminalHandoffOwner(record) === "codex-relay")
        record.externalHandoffSessions[record.nativeSessionId.toLowerCase()] = record.runId;
      if (strandedActivity) record.activityStoreId = record.runId;
      if (input.nativeControl !== undefined) {
        record.nativeControlEnabled = input.nativeControl;
        delete record.controlForHandoff;
      } else if (record.handoffSettings?.enabled === true && ownsLocalHandoff(record)) {
        if (!record.nativeControlEnabled) record.controlForHandoff = true;
        record.nativeControlEnabled = true;
      } else if (record.controlForHandoff) {
        delete record.nativeControlEnabled;
        delete record.controlForHandoff;
      }
      delete record.nativeControl;
      record.nativeTabIdentity = { schemaVersion: 1, runId: record.runId };
      if (taskResume) record.taskResume = { ...taskResume, runId: record.runId };
      else delete record.taskResume;
      if (resumedSession) record.sessionRecovery = { ...resumedSession, runId: record.runId };
      else if (record.sessionRecovery) record.sessionRecovery.runId = record.runId;
      record.launchTaskId = input.taskId ?? null;
      record.windowKey = `bridge-${record.id}-${record.runId.slice(0, 8)}`;
      record.status = "starting";
      record.runnerPid = null; record.cliPid = null; record.launcherPid = null;
      record.lastHeartbeatAt = null; record.lastError = null;
      record.launchRequestedAt = now(deps);
      if (record.recover) record.recoverySettings = { intervalSeconds: 1, maxMinutes: 0,
        ...(record.agentType === "codex" ? { restartOnResourceMismatch: true } : {}), ...record.recoverySettings,
        enabledAt: record.launchRequestedAt };
      record.candidateSessionId = record.agentType === "claude" && !record.nativeSessionId ? randomUUID() : null;
      if (pickupSource) record.reopenPickup = { runId: record.runId, source: pickupSource };
      else delete record.reopenPickup;
      record.history.push({ event: "launch_requested", runId: record.runId, windowKey: record.windowKey,
        ...(group ? { nativeWindowTarget: group.key } : {}),
        at: record.launchRequestedAt, selectedChannelId: record.selectedChannelId, model: record.model,
        autoReceive: record.autoReceive === true, autoCompactTokens: record.autoCompactTokens ?? null, resumeSessionId: record.nativeSessionId,
        ...(record.launchTaskId ? { taskId: record.launchTaskId } : {}) });
    }
    record.requests.push({ id: input.requestId, fingerprint, action: action === "launch" ? "launch_requested" : action === "focus" ? "focus_requested" : action, runId: record.runId });
    if (action !== "attention_required") record.lastUsedAt = now(deps);
    await save(root, record, deps);
    return { record, action, duplicate: false };
  }));
  if (prepared.duplicate || ["attention_required", "initial_task_requested"].includes(prepared.action)) return result(root, prepared.record, deps, prepared.action, prepared.duplicate);
  let operation;
  try {
    operation = prepared.action === "launch"
      ? await (deps.launch ?? launchNativeWindow)({ ...prepared.record, root: path.resolve(root) })
      : isGroupedTerminalWindow(prepared.record) && !nativeTabStartingTitle(prepared.record)
        ? { accepted: false, focused: false, code: NATIVE_TAB_FOCUS_UNAVAILABLE }
        : await (deps.focus ?? focusNativeWindow)(prepared.record);
  } catch { operation = { accepted: false, focused: false, code: "operation_unconfirmed" }; }
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const request = previousRequest(record, input.requestId, fingerprint);
    if (record.runId !== prepared.record.runId) { request.action = "attention_required"; }
    else if (prepared.action === "focus") {
      request.action = operation.focused ? "focused" : operation.accepted ? "focus_requested" : "attention_required";
    } else {
      record.launcherPid = Number.isInteger(operation.pid) ? operation.pid : null;
      request.action = operation.accepted || record.runnerPid ? "launched" : "attention_required";
      if (!operation.accepted && !record.runnerPid) {
        record.status = operation.knownNotLaunched ? "error" : "launch_unknown";
        record.lastError = operation.code ?? "launch_unconfirmed";
      }
    }
    request.code = operation.code ?? null;
    await save(root, record, deps);
    return { record, action: request.action };
  }).then(saved => result(root, saved.record, deps, saved.action));
}

export async function configureTerminalNativeContact(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  if (typeof input.enabled !== "boolean" || !/^[0-9a-f]{64}$/.test(input.expectedNativeContactVersion ?? "")
    || ["expectedNativeSessionId", "expectedRunId"].some(field => !Object.hasOwn(input, field)
      || input[field] !== null && (typeof input[field] !== "string" || !UUID.test(input[field]))))
    fail("invalid_request", "Provide the exact window identities and native contact version.");
  const fingerprint = hash({ action: "native-contact", terminalId: input.terminalId, expectedRevision: input.expectedRevision,
    expectedNativeSessionId: input.expectedNativeSessionId, expectedRunId: input.expectedRunId,
    expectedNativeContactVersion: input.expectedNativeContactVersion, enabled: input.enabled });
  return withSessionLifecycle(root, () => locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint);
    if (previous) {
      if (previous.contact?.state !== "completed") throw new NativeContactError(previous.contact?.code ?? "native_contact_operation_unconfirmed");
      return { record, action: previous.action, duplicate: true };
    }
    expectRevision(record, input.expectedRevision);
    const verifyIdentity = current => {
      if ((current.nativeSessionId ?? null) !== input.expectedNativeSessionId || (current.runId ?? null) !== input.expectedRunId)
        throw new NativeContactError("native_contact_identity_conflict");
    };
    verifyIdentity(record);
    if (!await nativeContactStopped(record, await observation(record, deps), deps)) fail("terminal_busy", "Close this CLI before changing native contact.");
    if ((await sessionInfo(record, deps))?.state === "archived") fail("session_unavailable", "Restore this conversation before changing native contact.");
    const snapshot = await nativeContactSnapshot(record, deps);
    if (snapshot.version !== input.expectedNativeContactVersion) throw new NativeContactError("native_contact_version_conflict");
    await verifyNativeContactOwner(root, record, snapshot);
    const request = { id: input.requestId, fingerprint, action: "native_contact_pending", runId: record.runId,
      contact: { state: "pending", enabled: input.enabled } };
    record.requests.push(request);
    const persist = () => (deps.saveNativeContactRecord ?? save)(root, record, deps);
    try { await persist(); } catch { throw new NativeContactError("native_contact_operation_unconfirmed"); }
    const verify = async () => {
      const current = await readRecord(root, record.project, record.id);
      if (current.revision !== record.revision) fail("revision_conflict", "This terminal changed before its directory action.");
      verifyIdentity(current);
      if (!await nativeContactStopped(current, await observation(current, deps), deps)) fail("terminal_busy", "This CLI is no longer confirmed stopped.");
    };
    let configured;
    try { configured = await applyNativeContact(record, { enabled: input.enabled, snapshot, verify }, deps); }
    catch (error) {
      const code = error instanceof NativeContactError || error instanceof TerminalServiceError ? error.code : "native_contact_operation_unconfirmed";
      request.contact = { ...request.contact, state: code === "native_contact_operation_unconfirmed" ? "pending" : "failed", code };
      const current = await readRecord(root, record.project, record.id);
      if (current.revision !== record.revision || current.nativeSessionId !== record.nativeSessionId || current.runId !== record.runId)
        throw new NativeContactError(code);
      try { await persist(); } catch { throw new NativeContactError("native_contact_operation_unconfirmed"); }
      throw new NativeContactError(code);
    }
    const oldContact = record.nativeContact;
    const action = input.enabled ? "native_contact_enabled" : "native_contact_disabled";
    request.action = action;
    request.contact.state = "completed";
    record.nativeContact = configured;
    record.lastUsedAt = now(deps);
    record.history.push({ event: action, at: now(deps), runId: record.runId });
    const unsettled = record.requests.filter(entry => entry !== request && entry.contact?.state === "pending");
    for (const entry of unsettled) entry.contact.state = "superseded";
    try { await persist(); }
    catch {
      if (oldContact === undefined) delete record.nativeContact;
      else record.nativeContact = oldContact;
      request.action = "native_contact_pending";
      request.contact = { ...request.contact, state: "pending", code: "native_contact_operation_unconfirmed" };
      record.history.pop();
      for (const entry of unsettled) entry.contact.state = "pending";
      try { await persist(); } catch {}
      throw new NativeContactError("native_contact_operation_unconfirmed");
    }
    return { record, action };
  })).then(saved => result(root, saved.record, deps, saved.action, saved.duplicate));
}

export async function configureTerminal(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  if (input.applyToRunning !== undefined && typeof input.applyToRunning !== "boolean") fail("invalid_request", "Invalid live channel choice.");
  const fingerprint = hash({ action: "configure", terminalId: input.terminalId, expectedRevision: input.expectedRevision,
    title: input.title, channelId: input.channelId, channelMode: input.channelMode, model: input.model, applyToRunning: input.applyToRunning || undefined,
    autoReceive: input.autoReceive, recover: input.recover, channelDiagnostics: input.channelDiagnostics, expectedSessionVersion: input.expectedSessionVersion,
    handoffSettings: input.handoffSettings, autoCompactTokens: input.autoCompactTokens, fullAccess: input.fullAccess,
    effort: input.effort, permissionMode: input.permissionMode, sandbox: input.sandbox, approvalPolicy: input.approvalPolicy,
    ...(input.startup !== undefined ? { startup: input.startup } : {}),
    ...(input.windowGroup !== undefined ? { windowGroup: input.windowGroup } : {}) });
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const preferences = validateCliPreferences(record.agentType, Object.fromEntries(preferenceFields.filter(field => input[field] !== undefined).map(field => [field, input[field]])));
    const autoCompactTokens = compactionPreference(input.autoCompactTokens, record.agentType, record.autoCompactTokens ?? null);
    let channelDiagnostics = diagnosticsPreference(input.channelDiagnostics, record.agentType, record.channelDiagnostics === true);
    const startup = startupChoices(record.agentType, input.startup === undefined ? record.startup : input.startup);
    if (input.fullAccess !== undefined && typeof input.fullAccess !== "boolean") fail("invalid_request", "Invalid full access choice.");
    const previous = previousRequest(record, input.requestId, fingerprint);
    if (previous) return { record, action: previous.action, duplicate: true };
    expectRevision(record, input.expectedRevision);
    if (input.handoffSettings !== undefined) {
      const settings = windowHandoffSettings(record, input.handoffSettings);
      if (input.applyToRunning || input.windowGroup !== undefined) fail("invalid_request", "Save auto-handoff separately.");
      record.handoffSettings = settings;
      if (Object.keys(input).every(key => ["project", "terminalId", "requestId", "expectedRevision", "handoffSettings"].includes(key))) {
        record.requests.push({ id: input.requestId, fingerprint, action: "configured", runId: record.runId });
        record.history.push({ event: "handoff_configured", at: now(deps), runId: record.runId });
        await save(root, record, deps);
        return { record, action: "configured" };
      }
    }
    if (input.windowGroup !== undefined) {
      if (Object.keys(input).some(key => !["project", "terminalId", "requestId", "expectedRevision", "windowGroup"].includes(key)))
        fail("invalid_request", "Save the window group separately from other settings.");
      record.windowGroupPreference = await selectTerminalWindowGroup(root, record, input.windowGroup, deps);
      record.requests.push({ id: input.requestId, fingerprint, action: "window_group_configured", runId: record.runId });
      record.history.push({ event: "window_group_configured", at: now(deps), threadId: record.windowGroupPreference.ownerId });
      await save(root, record, deps);
      return { record, action: "window_group_configured" };
    }
    const observed = await observation(record, deps);
    if (input.applyToRunning && Object.hasOwn(input, "autoCompactTokens")) {
      if (Object.keys(input).some(key => !["project", "terminalId", "requestId", "expectedRevision", "applyToRunning", "autoCompactTokens"].includes(key)))
        fail("invalid_request", "Apply the compaction threshold separately from other settings.");
      if (!["codex", "claude", "antigravity"].includes(record.agentType) || observed.state !== "running" || !record.nativeSessionId
        || !record.runnerCapabilities?.includes("live_compaction"))
        fail("hot_compaction_unavailable", "This window cannot apply a running compaction change. Reopen it with the current runner first.");
      if (record.agentType === "claude") {
        const settings = JSON.parse(await readFile(path.join(record.homeDirectory, "settings.json"), "utf8"));
        if (settings.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW)
          fail("compaction_override_active", "Claude's environment overrides this threshold. Remove that override before applying a window value.");
      }
      if (["stopping", "starting"].includes(record.compactionChange?.state))
        fail("terminal_busy", "This window is applying its compaction threshold.");
      const unchanged = autoCompactTokens === (record.autoCompactTokens ?? null)
        && !(record.compactionChange?.runId === record.runId && record.compactionChange.state === "unconfirmed");
      record.compactionChange = { requestId: input.requestId, runId: record.runId, sessionId: record.nativeSessionId,
        value: autoCompactTokens, state: unchanged ? "applied" : "queued", requestedAt: now(deps),
        ...(unchanged ? { appliedAt: now(deps) } : {}) };
      record.requests.push({ id: input.requestId, fingerprint, action: "compaction_change_requested", runId: record.runId });
      record.history.push({ event: "compaction_change_requested", runId: record.runId, at: now(deps), autoCompactTokens });
      await save(root, record, deps);
      return { record, action: "compaction_change_requested" };
    }
    const recoveryOnly = input.recover !== undefined && Object.keys(input).every(key =>
      ["project", "terminalId", "requestId", "expectedRevision", "recover"].includes(key));
    if (recoveryOnly && observed.state === "running") {
      await configureRecoveryRecord(root, record, { enabled: input.recover }, observed, deps);
      record.requests.push({ id: input.requestId, fingerprint, action: "recovery_configured", runId: record.runId });
      await save(root, record, deps);
      return { record, action: "recovery_configured" };
    }
    if (input.applyToRunning) {
      const codexLive = record.agentType === "codex" && record.runnerCapabilities?.includes("live_channel");
      const relayLive = codexLive || record.agentType === "claude" && record.runnerCapabilities?.includes("live_channel");
      if (!(record.agentType === "claude" || codexLive) || observed.state !== "running") {
        fail("hot_switch_unavailable", "Live channel changes require a running window with channel reload support. Reopen an older Codex window once to enable it.");
      }
      // Launch options stay independent from a live channel switch.
      if (input.channelId === undefined && input.channelMode === undefined || Object.hasOwn(input, "model") || Object.hasOwn(input, "title")
        || Object.hasOwn(input, "autoReceive") || Object.hasOwn(input, "recover") || Object.hasOwn(input, "autoCompactTokens") || Object.hasOwn(input, "fullAccess")
        || ["effort", "permissionMode", "sandbox", "approvalPolicy", "startup", "channelDiagnostics"].some(field => Object.hasOwn(input, field))) {
        fail("invalid_request", "A live channel change cannot also change the model, window title, automatic pickup, recovery or compaction threshold.");
      }
      const { channel: selected, mode } = await configuredChannel(root, record.agentType, input, record, deps);
      if (mode === SHARED_FALLBACK && !relayLive) fail("shared_fallback_requires_runner", "Reopen this window with the current runner first.");
      if (relayLive && isMagpieChannelId(selected.id)) fail("magpie_restart_required", "Magpie channels require reopening this window.");
      const channel = channelSnapshot(relayLive ? selected : await (deps.hotReloadChannel ?? hotReloadClaudeChannel)({
        channelId: selected.id, ...terminalChannelPaths(record),
        baseEnv: deps.baseEnv ?? process.env,
      }));
      record.title = terminalDisplayTitle(record);
      record.selectedChannelId = channel.id;
      record.selectedChannelProtocol = channel.protocol;
      record.channelMode = mode;
      delete record.channelFallback;
      record.lastUsedAt = now(deps);
      record.channelSwitch = { runId: record.runId, mode: relayLive ? "relay_reload" : "settings_reload", requestedAt: now(deps), channel };
      // The immutable task execution and launch-channel record still describe the original start.
      await (deps.registerAgent ?? registerAgent)(root, { project: record.project, agentId: record.agentId,
        agentType: record.agentType, runtime: "external", displayName: terminalDisplayTitle(record), capabilities: ["implement", "review"],
        model: record.recordedModel, channel, note: "Channel selected for the next native request; this does not attest provider availability." });
      record.requests.push({ id: input.requestId, fingerprint, action: "channel_reload_requested", runId: record.runId });
      record.history.push({ event: "channel_reload_requested", ...clone(record.channelSwitch) });
      await save(root, record, deps);
      return { record, action: "channel_reload_requested" };
    }
    if (!["idle", "exited"].includes(observed.state)) fail("terminal_busy", "Close this terminal and confirm its process has exited before changing its channel.");
    const selection = input.channelId !== undefined || input.channelMode !== undefined || channelDiagnostics && record.agentType === "antigravity"
      ? await configuredChannel(root, record.agentType, input, record, deps) : null;
    const selectedChannel = selection?.channel;
    const channelId = selectedChannel?.id ?? record.selectedChannelId;
    const switchingAccount = record.agentType === "antigravity" && channelId !== record.selectedChannelId &&
      [channelId, record.selectedChannelId].includes(agyGoogleAccountId);
    if (switchingAccount && input.model === undefined) preferences.model = null;
    if (switchingAccount && channelId === agyGoogleAccountId && input.channelDiagnostics === undefined) channelDiagnostics = false;
    validateDiagnosticChannel(channelDiagnostics, channelId);
    const preferenceRecord = switchingAccount ? { ...record, selectedChannelId: channelId } : record;
    const nativePreferences = await readNativePreferences(preferenceRecord, await sessionInfo(record, deps));
    if (input.fullAccess !== undefined) {
      if (["claude", "antigravity"].includes(record.agentType) && !Object.hasOwn(preferences, "permissionMode")) preferences.permissionMode = input.fullAccess ? "bypassPermissions" : "default";
      if (record.agentType === "codex") {
        preferences.sandbox ??= input.fullAccess ? "danger-full-access" : "workspace-write";
        preferences.approvalPolicy ??= input.fullAccess ? "never" : "on-request";
      }
    }
    for (const [field, value] of Object.entries(preferences)) {
      (record.preferenceOverrides ??= {})[field] = nativePreferences[field]?.value ?? null;
      record[field] = value;
    }
    record.selectedChannelId = channelId;
    if (selection) { record.channelMode = selection.mode; delete record.channelFallback; }
    if (selectedChannel) record.selectedChannelProtocol = selectedChannel.protocol;
    record.autoReceive = await receivePreference(input.autoReceive, record.agentType, record.autoReceive === true, deps);
    record.recover = await recoverPreference(input.recover, record.agentType, record.recover === true, { ...deps, installationRoot: record.installationRoot });
    record.autoCompactTokens = autoCompactTokens;
    delete record.compactionChange;
    record.channelDiagnostics = channelDiagnostics;
    record.startup = startup;
    if (input.fullAccess !== undefined) record.fullAccess = input.fullAccess;
    if (["permissionMode", "sandbox", "approvalPolicy"].some(field => input[field] !== undefined)) delete record.fullAccess;
    const title = terminalDisplayTitle({ ...record, title: input.title !== undefined ? text(input.title, "title", 160) : record.title });
    if (Object.hasOwn(input, "model")) record.model = text(input.model, "model override", 120, true);
    if (record.agentType === "claude" && record.nativeSessionId && input.title !== undefined) {
      const session = await inspectClaudeSession(sessionOptions(record, deps));
      if (session.state === "shared" && (session.title !== title || session.titleSource !== "custom")) await manageClaudeSession({ ...sessionOptions(record, deps),
        cliStopped: true, action: "rename", title, expectedVersion: input.expectedSessionVersion });
      else if (session.state !== "shared") fail("session_unavailable", "This conversation is not available in the shared CC Switch history.");
    }
    record.title = title;
    if (input.title !== undefined) record.titleSource = "custom";
    record.lastUsedAt = now(deps);
    if (record.status !== "created") record.status = "exited";
    record.requests.push({ id: input.requestId, fingerprint, action: "configured", runId: record.runId });
    record.history.push({ event: "configured", at: now(deps), selectedChannelId: record.selectedChannelId, model: record.model, autoReceive: record.autoReceive === true, recover: record.recover === true,
      autoCompactTokens: record.autoCompactTokens, channelDiagnostics: record.channelDiagnostics, startup: clone(record.startup) });
    await save(root, record, deps);
    return { record, action: "configured" };
  }).then(saved => result(root, saved.record, deps, saved.action, saved.duplicate));
}

async function configureRecoveryRecord(root, record, input, observed, deps) {
  const enabled = input.enabled === undefined ? record.recover === true
    : await recoverPreference(input.enabled, record.agentType, record.recover === true, { ...deps, installationRoot: record.installationRoot });
  if (input.enabled === true && observed.state !== "running") fail("terminal_not_ready", "Recovery needs this conversation's confirmed running CLI.");
  for (const [key, min, max] of [["intervalSeconds", 1, 3600], ["maxMinutes", 0, 120]])
    if (input[key] !== undefined && (!Number.isInteger(input[key]) || input[key] < min || input[key] > max)) fail("invalid_request", "Invalid recovery interval.");
  let retryableErrors;
  if (input.retryableErrors !== undefined) {
    try { retryableErrors = normalizeRetryableErrors(input.retryableErrors); }
    catch { fail("invalid_request", "Invalid retryable error rules."); }
  }
  if (input.restartOnResourceMismatch !== undefined && (typeof input.restartOnResourceMismatch !== "boolean" || record.agentType !== "codex"))
    fail("invalid_request", "Fresh-session recovery is available for Codex CLI only.");
  const settings = applyRecoverySettings({ intervalSeconds: 1, maxMinutes: 0,
    ...(record.agentType === "codex" ? { restartOnResourceMismatch: true } : {}), ...record.recoverySettings }, input,
    await readRecoveryPolicy(root));
  // Settings reload is native to Claude; changing this isolated hook never restarts its CLI.
  // Disabling remains possible even after the CLI exits or becomes unavailable.
  if (["claude", "antigravity"].includes(record.agentType) && observed.state === "running") {
    const hooks = { ...record, root, recover: enabled };
    await (deps.installHooks ? deps.installHooks(hooks) : installTerminalHooks(hooks, deps));
  }
  if (enabled && !record.recover) {
    settings.enabledAt = now(deps);
    // Rearming permits a new replay episode without erasing a sent/uncertain
    // receipt, which still prevents duplicating the previous turn's Continue.
    if (record.codexRecovery && record.codexRecovery.lastAttempt?.state !== "unconfirmed") {
      record.codexRecovery.replayAttempted = false;
      delete record.codexRecovery.replayStop;
      if (record.codexRecovery.code === "codex_replay_recovery_failed")
        Object.assign(record.codexRecovery, { state: "watching", code: null });
    }
    if (record.sessionRecovery?.state === "failed") {
      const previous = record.sessionRecovery;
      record.history.push({ event: "session_recovery_rearmed", runId: record.runId, at: now(deps),
        requestId: previous.requestId, fromSessionId: previous.fromSessionId, toSessionId: previous.toSessionId,
        code: previous.code, attempts: previous.attempts });
      // Rearming the guard cannot waive context pickup in a fresh (or not yet
      // identified) chat. The old chat can retry without a migration handoff.
      if (record.nativeSessionId === previous.fromSessionId) delete record.sessionRecovery;
      if (record.codexRecovery?.lastAttempt?.state !== "unconfirmed")
        record.codexRecovery = { runId: record.runId, sessionId: record.nativeSessionId, attempts: 0 };
    }
  }
  for (const key of ["intervalSeconds", "maxMinutes"]) if (input[key] !== undefined) settings[key] = input[key];
  if (input.restartOnResourceMismatch !== undefined) settings.restartOnResourceMismatch = input.restartOnResourceMismatch;
  record.recoverySettings = settings;
  record.recover = enabled;
  record.history.push({ event: "recovery_configured", runId: record.runId, at: now(deps), enabled,
    nativeSessionId: record.nativeSessionId });
}

// The catalog pins both the selected session and its run; a stale list cannot enable a
// replacement process. Only recovery settings can change through this live entry point.
export async function configureTerminalRecovery(root, input, deps = {}, { receiptOnly = false } = {}) {
  match(input.requestId, REQUEST, "request ID");
  match(input.expectedSessionId, UUID, "session ID");
  match(input.expectedRunId, UUID, "run ID");
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") fail("invalid_request", "Invalid recovery choice.");
  const fingerprintFor = project => hash({ action: "recovery", ...input, project });
  const fingerprint = fingerprintFor(input.project);
  const saved = await locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint, fingerprintFor);
    if (previous) return { record, action: previous.action, duplicate: true };
    expectRevision(record, input.expectedRevision);
    if (record.nativeSessionId !== input.expectedSessionId || record.runId !== input.expectedRunId)
      fail("terminal_identity_unconfirmed", "This CLI conversation or run changed. Refresh its recovery entry.");
    await configureRecoveryRecord(root, record, input, await observation(record, deps), deps);
    record.requests.push({ id: input.requestId, fingerprint, action: "recovery_configured", runId: record.runId });
    await save(root, record, deps);
    return { record, action: "recovery_configured", duplicate: false };
  });
  // A guard toggle consumes the saved setting/revision, not launch preferences,
  // contact management or another history scan. Full responses also build their
  // display after releasing the project lock, so another window need not wait.
  if (receiptOnly) return { terminal: Object.fromEntries(["id", "project", "nativeSessionId", "runId", "recover", "revision"]
    .map(key => [key, saved.record[key]])), action: saved.action, duplicate: saved.duplicate };
  return result(root, saved.record, deps, saved.action, saved.duplicate);
}

const psQuote = value => `'${String(value).replaceAll("'", "''")}'`;
function linkedDesktopSources(record) {
  const sources = new Map();
  for (const source of [...(record.desktopSources ?? []), ...(record.desktopSource ? [record.desktopSource] : [])]) {
    const threadId = source.threadId.toLowerCase();
    sources.set(threadId, { threadId, title: source.title ?? null, linkedAt: source.linkedAt ?? null });
  }
  return [...sources.values()];
}

function desktopReadCommand(root, record, source) {
  return `& ${psQuote(process.execPath)} ${psQuote(path.resolve(directory, "../scripts/read-desktop-context.mjs"))} --root ${psQuote(path.resolve(root))} --project ${psQuote(record.project)} --terminal ${psQuote(record.id)} --thread ${psQuote(source.threadId)}`;
}

function projectDesktopSource(root, record, source) {
  return { ...source, link: `codex://threads/${source.threadId}`, readCommand: desktopReadCommand(root, record, source) };
}

function selectedDesktopSource(record, threadId) {
  const selectedId = threadId ?? record.desktopSource?.threadId?.toLowerCase();
  const source = linkedDesktopSources(record).find(entry => entry.threadId === selectedId);
  if (!source) fail("desktop_not_linked", "Link this Desktop task to this CLI window in the panel first.");
  return source;
}

// Linking records context ownership only. It never opens, restarts or sends input
// to either session, and can therefore be used while a CLI is running.
export async function linkTerminalDesktop(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  const operation = input.action === undefined ? "link" : input.action;
  if (!["link", "select", "remove"].includes(operation)) fail("invalid_request", "Invalid Desktop source action.");
  if (operation !== "link" && (input.autoReceive !== undefined || input.threadLink !== undefined))
    fail("invalid_request", "Select or remove an associated Desktop task by its task ID.");
  const explicitId = input.threadId === undefined ? undefined : match(input.threadId, UUID, "Desktop task ID").toLowerCase();
  const threadId = operation === "link"
    ? input.threadLink === null ? null : desktopThreadId(input.threadLink ?? explicitId)
    : match(explicitId, UUID, "Desktop task ID");
  if (explicitId !== undefined && threadId !== explicitId) fail("invalid_request", "Desktop task IDs do not match.");
  // Preserve fingerprints for old link/unlink retries; new operations are distinct.
  const fingerprint = hash({ action: "desktop", terminalId: input.terminalId, expectedRevision: input.expectedRevision, threadId,
    autoReceive: input.autoReceive, ...(operation !== "link" ? { operation } : {}) });
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint);
    if (previous) return { record, action: previous.action, duplicate: true };
    expectRevision(record, input.expectedRevision);
    if (input.autoReceive !== undefined) {
      if (record.agentType !== "codex") fail("invalid_request", "Use the native client's launch settings for this inbox.");
      record.autoReceive = await receivePreference(input.autoReceive, record.agentType, record.autoReceive, deps);
    }
    let sources = linkedDesktopSources(record);
    let selected = record.desktopSource ? selectedDesktopSource(record) : null;
    if (operation === "link" && threadId !== null) {
      const inspected = await (deps.inspectDesktopThread ?? inspectDesktopThread)(threadId, deps);
      if (inspected.threadId !== threadId) fail("desktop_history_unavailable", "The Desktop history did not confirm the requested task.");
      const source = { threadId, title: inspected.title, linkedAt: now(deps) };
      const index = sources.findIndex(entry => entry.threadId === threadId);
      if (index === -1) sources.push(source);
      else sources[index] = source;
      selected = source;
    } else if (operation === "select") {
      selected = selectedDesktopSource(record, threadId);
    } else {
      // Legacy threadLink:null removes only the current source. No remaining
      // source is selected automatically, including when this was the last one.
      const removed = operation === "remove" ? selectedDesktopSource(record, threadId) : selected;
      sources = sources.filter(source => source.threadId !== removed?.threadId);
      if (selected?.threadId === removed?.threadId) selected = null;
    }
    record.desktopSources = sources;
    record.desktopSource = selected;
    const action = operation === "select" ? "desktop_selected" : operation === "remove" ? "desktop_removed" : "desktop_linked";
    record.requests.push({ id: input.requestId, fingerprint, action, runId: record.runId });
    record.history.push({ event: action, threadId, at: now(deps) });
    await save(root, record, deps);
    return { record, action };
  }).then(saved => result(root, saved.record, deps, saved.action, saved.duplicate));
}

export async function readTerminalDesktopContext(root, input, deps = {}) {
  const env = deps.env ?? process.env;
  const record = await readRecord(root, input.project, input.terminalId);
  if (deps.requireIdentity || env.KELIVO_BRIDGE_TERMINAL_ID || env.KELIVO_BRIDGE_RUN_ID) {
    const expected = { KELIVO_BRIDGE_TERMINAL_ID: record.id, KELIVO_BRIDGE_PROJECT: record.project,
      KELIVO_BRIDGE_AGENT_ID: record.agentId, KELIVO_BRIDGE_RUN_ID: record.runId };
    // The native Codex shell carries its run ID; the MCP child carries the full
    // identity. The explicit local helper can use either, never a different run.
    if (env.KELIVO_BRIDGE_CHILD_ID !== record.mcpChildId
      || Object.entries(expected).some(([key, value]) => (deps.requireIdentity || env[key] !== undefined) && env[key] !== value)
      || (deps.requireIdentity || env.KELIVO_BRIDGE_ROOT !== undefined)
        && (!env.KELIVO_BRIDGE_ROOT || path.resolve(env.KELIVO_BRIDGE_ROOT) !== path.resolve(root)))
      fail("terminal_identity_unconfirmed", "Read the Desktop source linked to this CLI window's current run.");
  }
  const threadId = input.threadId === undefined ? undefined : match(input.threadId, UUID, "Desktop task ID").toLowerCase();
  const source = selectedDesktopSource(record, threadId);
  return (deps.readDesktopThread ?? readDesktopThread)(source.threadId,
    { cursor: input.cursor, limit: input.limit, maxChars: input.maxChars }, deps);
}

const takeoverMessage = (root, record, source) => [
  `Read this Desktop context linked to this CLI: codex://threads/${source.threadId}.`,
  `Use cli_link_read_desktop_context with threadId=${source.threadId}. If this MCP has not reloaded, run this exact PowerShell command:`,
  desktopReadCommand(root, record, source),
  `Keep agentId=${record.agentId} in project=${record.project}. Read cli_link_get_next_work and the assigned task's handoff before editing.`,
  "Follow the user's current scope and division of work. Return results through CLI Link; do not resume or impersonate the Desktop session.",
].join("\n");

export async function queueTerminalDesktop(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  const threadId = input.threadId === undefined ? undefined : match(input.threadId, UUID, "Desktop task ID").toLowerCase();
  const fingerprint = hash({ action: "takeover", terminalId: input.terminalId, expectedRevision: input.expectedRevision,
    ...(threadId !== undefined ? { threadId } : {}) });
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const previous = previousRequest(record, input.requestId, fingerprint);
    if (previous) return { record, action: previous.action, duplicate: true };
    expectRevision(record, input.expectedRevision);
    if (record.agentType !== "codex" || !UUID.test(record.nativeSessionId ?? "") || (await observation(record, deps)).state !== "running")
      fail("terminal_not_ready", "The selected CLI window is not ready. Show or reopen it before dispatching.");
    const source = selectedDesktopSource(record, threadId);
    if (!await codexQueueAvailable(deps)) fail("codex_queue_unavailable", "This Codex version does not support native message queues.");
    const request = { id: input.requestId, fingerprint, action: "desktop_queue_unconfirmed", runId: record.runId, threadId: source.threadId };
    record.requests.push(request);
    // A crash or a lost response cannot lead to a duplicate model turn.
    await save(root, record, deps);
    const delivery = await (deps.queueCodexMessage ?? queueCodexMessage)(record, takeoverMessage(root, record, source), deps).catch(() => ({ state: "unconfirmed" }));
    request.action = delivery.state === "queued" ? "desktop_queued" : "desktop_queue_unconfirmed";
    await save(root, record, deps);
    return { record, action: request.action };
  }).then(saved => result(root, saved.record, deps, saved.action, saved.duplicate));
}

// A scheduled message addresses a conversation, not whichever session a window
// happens to contain later. Keep the terminal lifecycle lock through delivery.
export async function queueScheduledTerminalMessage(root, input, deps = {}) {
  match(input.nativeSessionId, UUID, "native session ID");
  if (typeof input.body !== "string" || !input.body.trim() || input.body.length > 20000 || input.body.includes("\0"))
    fail("invalid_request", "Invalid scheduled message.");
  const body = input.body.trim();
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    if (record.nativeSessionId !== input.nativeSessionId) fail("terminal_identity_unconfirmed", "This CLI conversation changed.");
    if ((await observation(record, deps)).state !== "running") fail("terminal_not_ready", "The scheduled CLI conversation is not running.");
    if (record.agentType === "codex") {
      if (!await codexQueueAvailable({ ...deps, installationRoot: record.installationRoot }))
        fail("codex_queue_unavailable", "This Codex version does not support native message queues.");
      const delivery = await (deps.queueCodexMessage ?? queueCodexMessage)(record, body, deps).catch(() => ({ state: "unconfirmed" }));
      return { state: delivery.state, terminalId: record.id, nativeSessionId: record.nativeSessionId, runId: record.runId };
    }
    const message = await sendMessage(root, { project: input.project, fromAgentId: input.fromAgentId,
      toAgentId: record.agentId, kind: "handoff", body, targetSessionId: record.nativeSessionId });
    return { state: "mailbox_queued", messageId: message.id, terminalId: record.id,
      nativeSessionId: record.nativeSessionId, runId: record.runId, automaticPickup: record.autoReceive === true };
  });
}

const idleCodexInboxes = Symbol("unchanged idle Codex inboxes");
const recoveryObservations = Symbol("Codex recovery observations");
const RECOVERY_REFRESH_MS = 30000;
const codexInboxWorkflow = Symbol("current Codex inbox round");

function inboxWorkflowRound(root) {
  let previous;
  return async (project, version) => {
    if (version && previous?.project === project && previous.version === version) return previous.snapshot;
    previous = null;
    // Share only routing metadata within this pass, not reports, prompts or
    // packet bodies. Every window supplies a fresh workflow-file generation.
    const taskFields = ["id", "project", "status", "priority", "createdAt", "updatedAt", "kind", "workspacePath", "targetAgentId",
      "assignedAgentId", "replyToAgentId", "workflowId", "dependsOnTaskId", "attempts", "maxAttempts", "revision",
      "pendingSince", "readyRevision", "attemptGeneration", "outcomeAt"];
    const snapshot = await readWorkflowProjection(root, project, ({ tasks, messages }) => ({
      tasks: tasks.map(task => task && ({ ...Object.fromEntries(taskFields.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]])),
        execution: task.execution && { agentId: task.execution.agentId, attempt: task.execution.attempt,
          runtime: task.execution.runtime, startedAt: task.execution.startedAt }, run: task.run,
        instructions: Array.isArray(task.instructions) ? task.instructions : undefined })),
      messages: messages.map(message => { if (!message) return message; const { body, ...metadata } = message; return metadata; }),
    }), { metadataOnly: true, readOnlySelection: true });
    if (version && version === await workflowFileVersion(root, project)) previous = { project, version, snapshot };
    return snapshot;
  };
}

const CODEX_INBOX_RECHECK_MS = 30_000;
const codexInboxGeneration = record => hash([record.runId, record.nativeSessionId, record.agentId,
  record.revision, record.runnerPid, record.cliPid, record.status, record.autoReceive]);
function inboxHoldReason(record, activity) {
  if (manualStopHeld(record)) return "manual_stop";
  if (activity?.event === "Interrupt") return "native_interrupted";
  if (["needs_input", "error", "exited"].includes(activity?.phase)) return `native_${activity.phase}`;
  if (record.recover && record.codexRecovery?.runId === record.runId
    && ["waiting_for_retry", "waiting_for_turn", "waiting_for_user", "unavailable"].includes(record.codexRecovery.state))
    return `recovery_${record.codexRecovery.state}`;
  return null;
}

function unfinishedCodexTurnWorking(record, turn, activity, time) {
  const at = Date.parse(activity?.updatedAt);
  return turn?.status === "interrupted" && turn.completedAt === null
    && Number.isFinite(turn.startedAt) && turn.startedAt <= at && at <= time
    && activity?.source === "codex_hook" && activity.runId === record.runId && activity.sessionId === record.nativeSessionId
    && activity.phase === "working" && activity.event !== "Interrupt";
}
function codexInboxNativeHold(record, turn, activity, time) {
  return turn?.status === "failed" || turn?.status === "interrupted"
    && (Boolean(turn.failure) || !unfinishedCodexTurnWorking(record, turn, activity, time));
}
// An untouched new TUI has an in-memory thread, but native Codex does not
// persist it until there is content. No saved ID is not, by itself, a failed
// launch. This describes an unconfirmed first input, never native readiness.
function awaitingCodexInitialInput(record, processState, activity) {
  return record.agentType === "codex" && record.status === "running" && processState === "running"
    && !record.nativeSessionId && !record.nativeSessionSource && !record.previousNativeSessionIds?.length
    && !record.launchTaskId && !record.taskResume && !record.sessionRecovery && !activity
    && !record.codexRecovery?.lastAttempt && !record.codexRecovery?.replayStop
    && record.codexRecovery?.state !== "waiting_for_user" && !Object.keys(record.codexInbox?.receipts ?? {}).length;
}

// An explicit first-task reload may discard an unsent input draft and requires
// no saved work. Any file (even an incomplete rollout), link or unreadable history refuses
// it. A missing parsed session/Hook alone is not enough to stop an owned child.
async function emptyInitialHistory(record) {
  const absent = async file => !await lstat(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!await absent(path.join(record.homeDirectory, activityFileName(record)))) return false;
  const empty = async (directory, depth = 0) => {
    const info = await lstat(directory).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    if (!info) return true;
    if (!info.isDirectory() || info.isSymbolicLink() || depth > 4) return false;
    for (const item of await readdir(directory, { withFileTypes: true }))
      if (!item.isDirectory() || !await empty(path.join(directory, item.name), depth + 1)) return false;
    return true;
  };
  return await empty(path.join(record.homeDirectory, "sessions")) && await empty(path.join(record.homeDirectory, "archived_sessions"));
}

async function validateInitialTask(root, record, request, deps, observed = null, stopped = false) {
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  if (!awaitingCodexInitialInput(record, stopped ? "running" : (observed ?? await observation(record, deps)).state, activity)
    || record.compactionChange || record.externalSessionAdoption
    || request.terminalRevision !== undefined && request.terminalRevision !== record.revision
    || Object.values(record.codexInbox?.deliveries ?? {}).some(state => state !== "not_sent")
    || !await emptyInitialHistory(record))
    fail("initial_task_changed", "This CLI is no longer an untouched empty window. Its files and task were preserved.");
  await withProjectLock(root, record.project, async state => {
    const task = state.tasks.find(value => value.id === request.taskId);
    if (!task || task.revision !== request.taskRevision || task.status !== "pending" || task.attempts !== 0
      || task.execution || task.run || task.assignedAgentId || task.targetAgentId !== record.agentId
      || await windowClaim(root, record, deps, state.tasks) !== null)
      fail("initial_task_changed", "The first task changed or this CLI already has claimed work.");
    await validateLaunchTask(root, record, request.taskId, { ...deps, getTask: async () => task });
  }, { skipCommit: () => true });
}
// Codex defers SessionStart until its first turn. A resumed idle window can
// therefore have no current hook while its old saved turn is interrupted/null.
// Only a newly dispatched, never-claimed task may break that startup cycle.
// Old mail, task continuations and uncertain sends keep their existing holds.
function coldCodexTaskEvents(record, activity, workflow, inbox, time, reservedId = null) {
  const launchedAt = Date.parse(record.launchRequestedAt);
  if (activity || !Number.isFinite(launchedAt) || launchedAt > time || record.launchTaskId || record.taskResume
    || record.sessionRecovery && record.sessionRecovery.state !== "continued") return [];
  const recovery = record.codexRecovery;
  if (record.recover && recovery?.runId === record.runId
    && !(recovery.state === "unavailable" && recovery.code === "codex_hook_unconfirmed")) return [];
  if (["unconfirmed", "sending", "uncertain"].includes(recovery?.lastAttempt?.state)) return [];
  const reservedKeys = new Set(inbox.receipts[reservedId]?.eventKeys ?? []);
  if (Object.entries(inbox.deliveries).some(([key, state]) => state === "unconfirmed" && !reservedKeys.has(key))
    || Object.values(inbox.receipts).some(receipt => receipt.clientUserMessageId !== reservedId && receipt.state === "unconfirmed")) return [];
  if (!workflow) return [];
  const tasks = selectTasks(workflow.tasks);
  if (tasks.some(task => task.status === "in_progress"
    && (task.assignedAgentId === record.agentId || task.execution?.agentId === record.agentId))) return [];
  const afterLaunch = value => { const at = Date.parse(value); return at >= launchedAt && at <= time; };
  const newlyDispatched = new Set(tasks.filter(task => task.attempts === 0 && !task.run && !task.execution
    && !task.assignedAgentId && (afterLaunch(task.createdAt) || Array.isArray(task.instructions) && task.instructions.some(instruction =>
      instruction.status === "queued" && afterLaunch(instruction.createdAt)))).map(task => task.id));
  return selectTaskEvents({ tasks, agentId: record.agentId, automaticAfter: automaticDeliveryAfter(time) }).events
    .filter(event => event.kind === "task_ready" && newlyDispatched.has(event.taskId)
      && (!inbox.deliveries[event.key] || inbox.deliveries[event.key] === "not_sent" || reservedKeys.has(event.key)));
}
function coldCodexTurn(record, turn, activity) {
  return !activity && turn?.status === "interrupted" && turn.completedAt === null && !turn.failure
    && Number.isFinite(turn.startedAt) && turn.startedAt < Date.parse(record.launchRequestedAt);
}
const coldCodexHold = reason => reason === null || reason === "recovery_unavailable";
const inboxState = inbox => Object.values(inbox.deliveries).includes("unconfirmed") ? "unconfirmed"
  : Object.values(inbox.deliveries).includes("not_sent") ? "not_sent"
    : Object.keys(inbox.deliveries).length ? "queued" : "idle";

function currentCodexInbox(record) {
  const previous = record.codexInbox;
  if (previous && (previous.sessionId ? previous.sessionId === record.nativeSessionId : previous.runId === record.runId))
    return { ...previous, runId: record.runId, sessionId: record.nativeSessionId, receipts: previous.receipts ?? {} };
  const deliveries = Object.fromEntries(Object.entries(previous?.deliveries ?? {}).filter(([, state]) => state === "unconfirmed" || state === "queued"));
  return { runId: record.runId, sessionId: record.nativeSessionId, deliveries, receipts: {} };
}

async function readCodexInboxWorkflow(root, record, deps, version) {
  const workflow = await (deps[codexInboxWorkflow]?.(record.project, version) ?? readWorkflowSnapshot(root, record.project));
  return { ...workflow, tasks: await inboxTasks(root, workflow.tasks, record, deps) };
}

function selectCodexInboxEvents(workflow, record, time, retained) {
  const tasks = selectTasks(workflow.tasks);
  const automaticAfter = automaticDeliveryAfter(time);
  const { events: work, owned } = selectTaskEvents({ tasks, agentId: record.agentId, automaticAfter, retained });
  const scope = { project: record.project, toAgentId: record.agentId, includeBroadcast: false, excludeStaleReplyNotices: true };
  const previousDeliveries = record.codexInbox?.deliveries ?? {};
  const messageIds = Object.keys(previousDeliveries).filter(key => key.startsWith("message:")).map(key => key.slice(8));
  const messages = [];
  for (let offset = 0; offset < messageIds.length; offset += 100) {
    const tracked = selectWorkflowMessages(workflow, { ...scope, messageIds: messageIds.slice(offset, offset + 100), limit: 100 });
    for (const message of tracked) {
      const key = `message:${message.id}`;
      if (previousDeliveries[key] !== "not_sent") retained?.add(key);
      if (messageMatchesSession(message, record.nativeSessionId ?? null) && Date.parse(message.createdAt) > automaticAfter
        && !staleReplyNotice(message, tasks, automaticAfter)) messages.push(message);
    }
  }
  messages.push(...selectWorkflowMessages(workflow, { ...scope, automaticAfter, targetSessionId: record.nativeSessionId ?? null, excludeMessageIds: messageIds, limit: 100 }));
  return [...work, ...selectMessageEvents({ messages, owned, agentId: record.agentId, tasks })];
}

function freshCodexInboxEvents(record, inbox, events, includeRetries) {
  const pickup = record.reopenPickup;
  const startupKey = pickup?.runId === record.runId && pickup.taskId ? `task:${pickup.taskId}:0` : null;
  return events.filter(event => event.key !== startupKey
    && (!inbox.deliveries[event.key] || inbox.deliveries[event.key] === "not_sent" && includeRetries));
}

// Successful enqueue is not proof of consumption. Reconcile on a private copy
// using the same bounded pages for every client ID, without updating the sender.
async function handoffDeliveries(record, request) {
  const inbox = record.codexInbox;
  const recovery = record.codexRecovery, last = recovery?.lastAttempt;
  const pages = new Map();
  const read = (method, params) => {
    const key = JSON.stringify([method, params]);
    if (!pages.has(key)) pages.set(key, request(method, params));
    return pages.get(key);
  };
  const reader = { withMetadataClient: (_, work) => work(read) };
  // Turning off recovery can leave an enqueued retry on disk indefinitely.
  // A retry must have been consumed on a different turn from the failed one.
  let checked = record;
  if (recovery?.runId === record.runId && recovery.sessionId === record.nativeSessionId
    && last?.state === "queued" && last.receiptProtocol === "native_client_id" && !last.receivedTurnId && !last.receivedItemId
    && UUID.test(last.turnId ?? "") && UUID.test(last.clientUserMessageId ?? "")) {
    const receipt = await readCodexRecoveryReceipt(record, last, reader);
    if (receipt.state !== "received" || receipt.clientUserMessageId !== last.clientUserMessageId) return record;
    checked = { ...record, codexRecovery: { ...recovery, lastAttempt: { ...last,
      receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId } } };
  }
  if (inbox?.sessionId !== record.nativeSessionId || !inbox.receipts) return checked;
  const receipts = { ...inbox.receipts };
  for (const [id, attempt] of Object.entries(receipts)) {
    if (attempt?.state !== "queued" || attempt.receiptProtocol !== "native_client_id" || id !== attempt.clientUserMessageId) continue;
    const receipt = await readCodexInboxReceipt(record, attempt, reader);
    if (receipt.state !== "received" || receipt.clientUserMessageId !== id) return record;
    receipts[id] = { ...attempt, state: "received", receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId };
  }
  return { ...checked, codexInbox: { ...inbox, receipts } };
}

async function ownedCodexHandoffSession(record, readers) {
  const session = await inspectCodexSession(record, record.nativeSessionId, { ...readers, includeTitles: false }).catch(() => null);
  return session?.state === "saved" && session.version && typeof session.cwd === "string" && path.isAbsolute(session.cwd)
    && typeof record.cwd === "string" && path.isAbsolute(record.cwd) && !path.relative(record.cwd, session.cwd) ? session : null;
}

async function readCodexHandoffMetrics(record, deps, observed) {
  const session = observed ?? await ownedCodexHandoffSession(record);
  if (!session) return { session, metrics: { reason: "session_unavailable" } };
  const end = codexHandoffConfiguration(record).onLimitError && await readCodexRolloutEnd(session);
  const limitStop = end?.limit && ["failed", "interrupted"].includes(end.status)
    && end.completedAt >= Date.parse(record.launchRequestedAt) && end.completedAt <= (deps.now ?? Date.now)() ? end : null;
  return { session, limitStop, metrics: await inspectCodexSessionMetrics(session, { stoppedTurnId: limitStop?.id }) };
}

async function currentHandoffWork(root, record, deps) {
  const { project } = record;
  const workflow = await readWorkflowProjection(root, project, ({ tasks, messages }, version) => ({ tasks, messages, version }),
    { metadataOnly: true, readOnlySelection: true, waitMs: 750 }).catch(() => null);
  if (!workflow?.version) return null;
  workflow.tasks = await inboxTasks(root, workflow.tasks, record, deps);
  const claim = await windowClaim(root, record, deps, workflow.tasks);
  if (claim === undefined) return null;
  const events = selectCodexInboxEvents(workflow, record, (deps.now ?? Date.now)());
  const pendingEvents = freshCodexInboxEvents(record, currentCodexInbox(record), events, true);
  return { project, claim, tasks: workflow.tasks, pendingEvents, version: workflow.version };
}

const handoffGeneration = row => hash([idleInboxGeneration(row), row.cwd, row.homeDirectory, row.installationRoot,
  row.agentType, row.mcpChildId, row.selectedChannelId, row.channelMode, row.recordedChannel, row.channelSwitch,
  row.recordedModel, row.fullAccess, row.autoCompactTokens, ...preferenceFields.map(key => row[key]),
  row.status, row.history, row.requests, row.recover, row.channelDiagnostics,
  row.nativeControl, row.nativeControlEnabled, row.codexRecovery, row.launchTaskId, row.reopenPickup,
  terminalHandoffOwner(row), ownsLocalHandoff(row), // Missing is local. Null is unconfirmed.
  row.handoffSettings, row.createdByAgentId, row.startup, row.activityStoreId, row.manualStop, row.taskResume, row.sessionRecovery, row.initialTask, row.compactionChange, row.autoReceive]);

// Evidence reads (including hooks and process probes) can yield to a stop or
// registry update without a revision change. Fence the registry and workflow
// together in their normal lock order, releasing both before native work.
async function handoffFence(root, { project, id }, generation, version, signal) {
  return locked(root, project, async () => {
    if (signal?.aborted) return false;
    const current = await readRecord(root, project, id);
    return handoffGeneration(current) === generation && !signal?.aborted
      && await workflowVersionMatches(root, project, version, 750) && !signal?.aborted;
  });
}

function sameHandoffSource(record, revision, runId, sessionId) {
  if (record.runId !== runId || record.nativeSessionId !== sessionId) return false;
  if (record.status === "running") return record.revision === revision;
  const last = record.history?.at(-1);
  return record.revision === revision + 1 && last?.event === "cli_exited" && last.runId === runId
    && last.nativeSessionId === sessionId && normalCodexExit(record);
}

function appendedHandoffExit(record, source) {
  const previous = source.record.history, history = record.history;
  if (!Array.isArray(previous) || !Array.isArray(history) || history.length !== previous.length + 1
    || !isDeepStrictEqual(history.slice(0, -1), previous)
    || previous.some(entry => entry.event === "cli_exited" && entry.runId === record.runId)) return false;
  const { at } = history.at(-1);
  return typeof at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(at)
    && Date.parse(at) >= Date.parse(source.activity.updatedAt);
}

async function inspectRecordedAutoHandoff(root, record, deps, readMetrics = () => readCodexHandoffMetrics(record, deps), commit = null) {
  const { project, id: terminalId } = record;
  const deny = reason => ({ eligible: false, reason });
  const configuration = codexHandoffConfiguration(record);
  if (configuration.eligible === false) return configuration;
  const generation = handoffGeneration(record);
  if (!controlledCodexRun(record) || !UUID.test(record.nativeControl.id ?? "") || record.nativeControl.pid !== record.cliPid)
    return deny("native_unconfirmed");
  const readActivity = deps.readActivity ?? readTerminalActivity;
  const activity = await readActivity(record, deps);
  const ready = codexHandoffReadiness(record, activity);
  if (ready.eligible === false && !(configuration.onLimitError && ["not_idle", "work_waiting"].includes(ready.reason))) return ready;
  if ((await observation(record, deps, false)).state !== "running") return deny("terminal_unavailable");
  const { session, metrics, limitStop } = await readMetrics();
  const readiness = codexHandoffReadiness(record, activity, limitStop);
  if (readiness.eligible === false) return readiness;
  if (!session) return deny("metrics_unconfirmed");
  const threshold = codexHandoffThreshold(record, metrics, limitStop);
  if (threshold.eligible === false) return threshold;

  const work = await currentHandoffWork(root, record, deps);
  if (!work) return deny("claim_unconfirmed");
  if (work.pendingEvents.length) return deny("queue_pending");
  // Policy resolution can yield to new user input. Sample the native queue
  // and last completed turn after that I/O, then bind the proof to this turn.
  const resolveLaunch = commit && await commit();
  let proof;
  try {
    proof = await (deps.withLiveControl ?? withCodexLiveControl)(record, async request => {
      // A live readback can inform discovery. A switch requires the receipt
      // already saved in the registry, even if a newer acknowledgement exists.
      const checked = commit ? record : await handoffDeliveries(record, request);
      const native = await inspectCodexHandoffTurn(record, { limitStop, withLiveControl: (_, read) => read(request) });
      return { checked, native };
    }, deps);
  } catch { return deny("native_unconfirmed"); }
  const candidate = evaluateCodexAutoHandoff(proof.checked, { activity, metrics, limitStop, native: proof.native, work });
  if (!candidate.eligible) return candidate;
  const launch = resolveLaunch?.(proof.native);
  if (launch?.eligible === false) return launch;

  // Inbox, hook and recovery updates can be persisted without a revision bump.
  const latest = await readRecord(root, project, terminalId);
  if (handoffGeneration(latest) !== generation || codexHandoffReadiness(latest, activity, limitStop).eligible === false
    || (await observation(latest, deps, false)).state !== "running"
    || hash(await readActivity(latest, deps)) !== hash(activity) || (await ownedCodexHandoffSession(latest))?.version !== session.version
    || !commit && !await handoffFence(root, latest, generation, work.version, deps.signal).catch(() => false)) return deny("observation_changed");
  if (commit) {
    // Kept inside the locked runner. No workflow or native configuration
    // reaches a discovery result, public projection or persisted receipt.
    // evaluateCodexAutoHandoff above rejected every unresolved delivery
    // in the on-disk record. No in-memory reconciliation ran in this path.
    return { ...launch, record, work, session, activity, native: proof.native,
      unconfirmedMessages: 0, receiptsPersisted: proof.checked === record };
  }
  // Discovery may have reconciled a queue receipt in memory. Only that exact
  // generation, including the persisted receipt, may pass the locked checks.
  return { ...candidate, evidence: { ...candidate.evidence, sessionVersion: session.version,
    terminalGeneration: handoffGeneration(proof.checked) }, metrics };
}

// The panel and coordinator can have different hosts. Serialize their handoffs
// in the registry, independently of inbox delivery and the runner's exit path.
// Never hold the project lock while waiting for native operations.
async function withTerminalHandoffLock(root, { project, terminalId }, work, waitMs = 1000) {
  const folder = location(root, project);
  const id = match(terminalId, UUID, "terminal ID").toLowerCase();
  let release;
  try {
    release = await acquireDirectoryLock(path.join(folder, id + ".handoff.lock"),
      { waitMs, retryReleaseWithinWait: true });
  } catch {
    fail("lock_unavailable", "Cannot reserve this window for handoff.");
  }
  try { return await work(); }
  finally {
    // The lock implementation retries failed detaches. Keep a committed
    // receipt (or the original operation error) authoritative on release.
    await release().catch(() => {});
  }
}

// Only a write performed during the host's callback can establish success.
// A host can drop the promise, report its own result or fail after publication.
async function saveUnderSourceLock(deps, source, write) {
  const expired = new AbortController();
  const signal = deps.signal ? AbortSignal.any([expired.signal, deps.signal]) : expired.signal;
  const lost = new TerminalServiceError("lock_unconfirmed", "The handoff source lock was not confirmed.");
  let pending;
  try {
    await deps.withSourceLock(source, proof => {
      if (expired.signal.aborted) return null;
      if (!pending) {
        const released = proof?.externalReleased === true && proof.sessionId === source.sessionId && proof.runId === source.runId;
        pending = write(released, signal);
        pending.catch(() => {}); // The host may ignore it. Re-throw below.
      }
      return pending;
    });
  } catch (error) {
    if (!pending) throw error;
  } finally { expired.abort(lost); }
  if (!pending) throw lost;
  return pending;
}

// Host-only ownership reservation. Nothing here starts or contacts a provider.
// The host must use the same source lock as runTerminalAutoHandoff and keep
// the external provider stopped during a transfer back to local control.
export async function configureTerminalHandoffOwner(root, input, deps = {}) {
  const { project, terminalId, expectedRevision, expectedRunId: runId, expectedSessionId: sessionId,
    requestId, handoffOwner, expectedClaim } = input;
  match(project, PROJECT, "project"); match(terminalId, UUID, "terminal ID");
  match(runId, UUID, "run ID"); match(sessionId, UUID, "session ID"); match(requestId, REQUEST, "request ID");
  if (!["codex-relay", "cli-link"].includes(handoffOwner) || expectedClaim !== null
    && (typeof expectedClaim?.id !== "string" || !AGENT.test(expectedClaim.id)
      || !Number.isSafeInteger(expectedClaim.attempts) || expectedClaim.attempts < 1))
    fail("invalid_request", "Select a handoff owner and the current claim or no claim.");
  const claim = expectedClaim && { id: expectedClaim.id, attempts: expectedClaim.attempts };
  const action = "handoff_owner_configured";
  const fingerprint = hash([action, terminalId, expectedRevision, runId, sessionId, handoffOwner, claim]);
  const changed = () => fail("handoff_review_required", "Review the original conversation and task before changing handoff ownership.");
  const receipt = duplicate => ({ action, requestId, duplicate, terminalId, runId, sessionId, handoffOwner });
  const check = record => {
    if (previousRequest(record, requestId, fingerprint)) return true;
    expectRevision(record, expectedRevision);
    if (record.runId !== runId || record.nativeSessionId !== sessionId || !stableHandoffSource(record)
      || compactionReloadPending(record) || !localHandoffOwner(record.handoffOwner)
      || terminalHandoffOwner(record) === null || record.requests.some(row => row.id === "auto-handoff-" + sessionId.toLowerCase())
      || deps.signal?.aborted) changed();
    return false;
  };
  const original = await readRecord(root, project, terminalId);
  if (check(original)) return receipt(true);
  if (typeof deps.withSourceLock !== "function" || deps.journalRoot !== undefined && deps.journalRoot !== "managed")
    fail("lock_unavailable", "Handoff ownership requires the managed source lock.");
  const source = Object.freeze({ project, terminalId, terminalRevision: expectedRevision, runId, sessionId, handoffOwner });
  const write = (released, signal) => locked(root, project, async () => {
    if (deps.signal?.aborted) changed();
    signal.throwIfAborted();
    const record = await readRecord(root, project, terminalId);
    if (check(record)) return receipt(true);
    if (handoffGeneration(record) !== handoffGeneration(original) || !await ownedCodexHandoffSession(record)
      || await sourceHandoffReserved(root, record)) changed();
    const key = sessionId.toLowerCase();
    if (handoffOwner === "codex-relay") {
      (record.externalHandoffSessions ??= {})[key] = runId;
    } else {
      if (claim || !released || !Object.hasOwn(record.externalHandoffSessions ?? {}, key)) changed();
      delete record.externalHandoffSessions[key];
      if (!Object.keys(record.externalHandoffSessions).length) delete record.externalHandoffSessions;
    }
    return withProjectLock(root, project, async state => {
      if (await blockedHandoffForRun(root, original, state.tasks)) changed();
      const active = state.tasks.filter(task => task.status === "in_progress"
        && (task.run?.terminalId === terminalId || task.assignedAgentId === record.agentId));
      if (claim) {
        if (active.length !== 1 || active[0].id !== claim.id || active[0].attempts !== claim.attempts
          || !externalHandoffBinding(record, active[0], state.tasks) || await findTaskHandoff(root, active[0])) changed();
      } else if (active.length) changed();
      if (deps.signal?.aborted) changed();
      record.requests.push({ id: requestId, fingerprint, action, runId });
      record.history.push({ event: action, at: now(deps), runId, nativeSessionId: sessionId, handoffOwner });
      try { await save(root, record, deps, { signal }); }
      catch (error) {
        if (deps.signal?.aborted) changed();
        signal.throwIfAborted();
        throw error;
      }
      return receipt(false);
    }, { readOnly: true, waitMs: 750 });
  });
  return withTerminalHandoffLock(root, source, () => {
    if (deps.signal?.aborted) changed();
    return saveUnderSourceLock(deps, source, write);
  });
}

// Read-only candidate discovery. The runner must separately verify permissions
// and recheck the reservation under its locks before changing a session.
export async function inspectTerminalAutoHandoff(root, { project, terminalId }, deps = {}) {
  return inspectRecordedAutoHandoff(root, await readRecord(root, project, terminalId), deps);
}

// The same window owns both runs. Never accept a path, channel or agent
// from the launcher, receipt, or readback request.
function handoffTargetRecord(record, target) {
  if (record.id !== target.terminalId || !Number.isSafeInteger(target.pid) || target.pid < 1
    || target.sessionId === record.nativeSessionId || target.controlId === record.nativeControl?.id)
    fail("native_control_changed", "The handoff target changed.");
  return Object.freeze({ id: record.id, project: record.project, agentId: record.agentId, agentType: "codex",
    cwd: record.cwd, homeDirectory: record.homeDirectory, nativeSessionId: target.sessionId, runId: target.runId,
    cliPid: target.pid, nativeControlEnabled: true,
    nativeControl: Object.freeze({ state: "ready", id: target.controlId, runId: target.runId, pid: target.pid }) });
}

// Internal runner only. There is no implicit listener, live transport, host
// lock or launch adapter. The coordinator must pin the source across the
// transition and the launcher must use the exact resolved launch identity.
export async function runTerminalAutoHandoff(root, input, deps = {}) {
  const blocked = reason => ({ status: "blocked", stage: "prepare", reason, retryable: false });
  if (Object.getOwnPropertyDescriptor(input ?? {}, "enabled")?.value !== true) return blocked("handoff_disabled");
  if (deps.signal?.aborted) return blocked("handoff_cancelled");
  const { candidate, initialPrompt, title } = input;
  const expected = { ...candidate?.evidence }, metrics = { ...candidate?.metrics };
  if (candidate?.eligible !== true || typeof expected.project !== "string" || !PROJECT.test(expected.project)
    || typeof expected.terminalId !== "string" || !UUID.test(expected.terminalId)
    || candidate.request?.project !== expected.project || candidate.request.terminalId !== expected.terminalId
    || candidate.request.expectedRevision !== expected.terminalRevision
    || candidate.request.requestId !== `auto-handoff-${expected.sessionId}`
    || (expected.claimId === null ? candidate.request.expectedClaim !== null
      : candidate.request.expectedClaim?.id !== expected.claimId || candidate.request.expectedClaim?.attempts !== expected.claimAttempt))
    return blocked("invalid_handoff_plan");
  if (![deps.withSourceLock, deps.withLiveControl, deps.observeHandoffLaunch].every(fn => typeof fn === "function"))
    return blocked("lock_unavailable");
  if (typeof deps.observeHandoffTarget !== "function") return blocked("target_observation_unavailable");
  if (deps.submitInitialPrompt === "managed" && (deps.readbackTargetSession !== "managed" || deps.journalRoot !== "managed"
    || deps.prepareReceipt !== undefined || deps.recordReceipt !== undefined))
    return blocked("invalid_handoff_plan");
  const journalRoot = deps.journalRoot === "managed" ? terminalHandoffJournalRoot(root, expected.terminalId) : deps.journalRoot;
  if (typeof journalRoot !== "string" || !path.isAbsolute(journalRoot)) return blocked("journal_unavailable");
  const { runCodexHandoffPipeline } = await import("./codex-handoff-pipeline.mjs");
  const { resolveHandoffParity, targetSettingsMatch } = await import("./codex-handoff-preferences.mjs");
  const { createHandoffReceipts, handoffTaskPrompt } = await import("./codex-handoff-receipts.mjs");
  // Never mix one half of an injected store with a different local store.
  const receipts = deps.prepareReceipt === undefined && deps.recordReceipt === undefined
    ? createHandoffReceipts(journalRoot) : {};
  const managedSend = deps.submitInitialPrompt === "managed";
  let released = false, exit;
  const readLockedSource = async bound => {
    const record = await readRecord(root, bound.project, bound.terminalId);
    if (released || deps.signal?.aborted) return { eligible: false, reason: "lock_unconfirmed" };
    if (record.runId !== bound.runId || record.nativeSessionId !== bound.sessionId || record.revision !== bound.terminalRevision
      || record.agentId !== bound.agentId || record.nativeControl?.id !== bound.controlId
      || record.runnerPid !== bound.runnerPid || record.cliPid !== bound.workerPid
      || handoffGeneration(record) !== bound.terminalGeneration)
      return { eligible: false, reason: "identity_changed" };
    const now = deps.now ?? Date.now;
    // Reopen the saved session each time. The executor checks the file's
    // actual turn count under lock and pins its version across reservations.
    const readMetrics = async () => {
      const session = await ownedCodexHandoffSession(record);
      const limitStop = bound.limitStop && session ? await readCodexRolloutEnd(session) : undefined;
      if (!isDeepStrictEqual(limitStop, bound.limitStop)) return {};
      return { session, metrics, limitStop };
    };
    const source = await inspectRecordedAutoHandoff(root, record, deps, readMetrics, async () => {
      const observationStartedAt = now();
      const proof = await deps.observeHandoffLaunch(bound, observationStartedAt);
      return native => ({ ...resolveHandoffParity(record, { ...proof, native, limitStop: bound.limitStop, observationStartedAt, now: now() }),
        firstTurn: proof?.firstTurn });
    });
    if (managedSend && source.record) {
      const pids = [record.runnerPid, record.cliPid, record.nativeControl.tuiPid];
      if (new Set(pids).size !== 3 || !pids.every(pid => Number.isSafeInteger(pid) && pid > 0))
        return { eligible: false, reason: "native_unconfirmed" };
      const saved = await readHandoffActivity(record, deps);
      if (!saved || !isDeepStrictEqual(saved.activity, source.activity)) return { eligible: false, reason: "activity_changed" };
      source.activityVersion = saved.version;
      if (deps[managedHandoff]) Object.assign(deps[managedHandoff], { activityVersion: saved.version, workVersion: source.work.version });
    }
    if (source.record && !await handoffFence(root, record, bound.terminalGeneration, source.work.version, deps.signal))
      return { eligible: false, reason: "observation_changed" };
    return source;
  };
  // The runner closes its controller without bumping the revision, then
  // appends one normal cli_exited event. A host's stop response alone is
  // insufficient, and the old process must be gone before starting a peer.
  const verifyManagedExit = async (bound, source, latest) => {
    const { turnId, sessionVersion } = bound;
    if (latest.status !== "exited" || latest.nativeControl?.state !== "closed") return false;
    if (!exit) {
      const alive = deps.isAlive ?? isProcessAlive;
      for (const pid of [latest.runnerPid, latest.cliPid, latest.nativeControl.tuiPid]) {
        if (!Number.isSafeInteger(pid) || pid <= 0 || await alive(pid) !== false) return false;
      }
    } else if (handoffGeneration(latest) !== exit.generation) return false;
    const saved = await readHandoffActivity(latest, deps);
    if (!saved || (await ownedCodexHandoffSession(latest))?.version !== sessionVersion) return false;
    if (exit) return saved.version === exit.activityVersion;
    // A final hook may replace Stop. An intervening Interrupt, user action
    // or pending approval must never disappear behind a later SessionEnd.
    if (saved.version !== source.activityVersion && !(saved.previous === source.activityVersion
      && saved.activity.event === "SessionEnd" && saved.activity.phase === "exited"
      && (saved.activity.nativeEventId === source.activity.nativeEventId || saved.activity.nativeEventId === turnId)
      && saved.activity.updatedAt >= source.activity.updatedAt)) return false;
    exit = { generation: handoffGeneration(latest), activityVersion: saved.version };
    if (deps[managedHandoff]) deps[managedHandoff].exit = { record: latest, ...exit };
    return true;
  };
  let verifiedTarget;
  const inspectHandoffTarget = async ({ target, record, stage, sourceEffective, launchIdentity, signal, dispatch }) => {
    const next = handoffTargetRecord(record, target);
    const now = deps.now ?? Date.now;
    let observedAfter;
    const observe = stage === "submit" ? request => {
      observedAfter = now();
      return deps.observeHandoffTarget({ target, request, signal });
    } : undefined;
    return withCodexHandoffTarget(next, { withLiveControl: deps.withLiveControl, observe, signal }, (proof, queue) => {
      if (observe && !targetSettingsMatch(next, proof, { sourceEffective, launchIdentity, observedAfter, now: now() })) return false;
      if (observe) verifiedTarget = next;
      return dispatch ? dispatch(queue) : true;
    });
  };
  const readbackTargetSession = deps.readbackTargetSession === "managed"
    ? ({ signal }) => readCodexHandoffDelivery(verifiedTarget, { withLiveControl: deps.withLiveControl, signal })
    : deps.readbackTargetSession;
  const confirmSource = async (bound, source, signal = deps.signal) => {
    const { project, terminalId, terminalRevision, runId, sessionId } = bound;
    const work = await currentHandoffWork(root, source.record, deps);
    if (signal?.aborted || !work || work.pendingEvents.length
      || !recheckHandoffClaim(bound, source.record, work, source.native.turn).eligible) return false;
    const registered = await readRecord(root, project, terminalId);
    // A local launch rotates the registry run. Only the previously verified
    // exit snapshot and this exact new generation may span that rotation.
    const host = deps[managedHandoff];
    const latest = host?.target ? host.exit.record : registered;
    if (host?.target) {
      const activity = await (deps.readActivity ?? readTerminalActivity)(registered, deps);
      if (activity && (activity.runId !== registered.runId || activity.sessionId !== registered.nativeSessionId
        || activity.phase !== "idle" || activity.approval || activity.compaction?.state === "started")) return false;
    }
    if (host?.target && (handoffGeneration(registered) !== host.target.generation
      || registered.handoffAttempt?.state !== "starting" || !controlledCodexRun(registered)
      || (await observation(registered, deps, false)).state !== "running")) return false;
    // Compare the saved settings and inbox across a possible single clean
    // exit. The exit is the only permitted change to the terminal revision.
    if (!sameHandoffSource(latest, terminalRevision, runId, sessionId) || manualStopHeld(latest)) return false;
    const original = { ...latest };
    if (latest.status === "exited") {
      if (!appendedHandoffExit(latest, source)) return false;
      Object.assign(original, { revision: terminalRevision, history: source.record.history, status: "running" });
      if (managedSend) original.nativeControl = { ...latest.nativeControl, state: "ready" };
    }
    if (handoffGeneration(original) !== bound.terminalGeneration) return false;
    const generation = handoffGeneration(latest);
    if (managedSend) {
      if (!await verifyManagedExit(bound, source, latest)) return false;
    } else if (!isDeepStrictEqual(await (deps.readActivity ?? readTerminalActivity)(latest, deps), source.activity)) return false;
    return handoffFence(root, registered, host?.target?.generation ?? generation, work.version, signal);
  };
  // Keep the executor's lock lifetime equal to the native host's. In
  // particular, do not extend it by awaiting a callback the host abandoned.
  const withSourceLock = async (bound, run) => {
    let observation;
    try {
      await deps.withSourceLock(bound, () => {
        if (released) return blocked("lock_unconfirmed");
        return observation ??= readLockedSource(bound).then(current => released ? blocked("lock_unconfirmed") : run(current))
          .catch(() => blocked("observation_unconfirmed"));
      });
    } finally { released = true; }
  };
  try {
    return await withTerminalHandoffLock(root, expected, () => runCodexHandoffPipeline({
      ...deps, ...receipts, journalRoot, readLockedSource, inspectHandoffTarget, withSourceLock, readbackTargetSession,
      confirmSourceExit: confirmSource, confirmHandoffDispatch: confirmSource,
    }, { enabled: true, expected, metrics, initialPrompt: initialPrompt === undefined ? handoffTaskPrompt(expected) : initialPrompt, title }),
    // A competing executor can be finishing its durable writes on a slow
    // filesystem. Wait briefly to read its receipt; never enter a busy host.
    4000);
  } catch (error) {
    if (error.code === "lock_unavailable") return blocked(error.code);
    throw error;
  }
}

// This is a host-only readback, never a side effect of get_handoff. Start
// with a task, not caller-supplied target IDs or a cached discovery plan.
export async function reviewTerminalTaskHandoff(root, input = {}, deps = {}) {
  const { project, taskId, initialPrompt, sourceSnapshot, terminalId, expectedRevision, expectedRunId,
    expectedSessionId, expectedTurnId, expectedTaskRevision, expectedAttempt } = input;
  const { handoffOwner, codexRelayFetch, signal, journalRoot } = deps;
  const blocked = reason => ({ status: "blocked", stage: "review", reason, retryable: false });
  if (signal?.aborted) return blocked("receipt_unconfirmed");
  if (typeof project !== "string" || !PROJECT.test(project) || typeof taskId !== "string" || !AGENT.test(taskId))
    return blocked("invalid_handoff_plan");
  const { reviewCodexHandoff } = await import("./codex-handoff-pipeline.mjs");
  const lookup = async () => {
    const work = await readWorkflowProjection(root, project, state => {
      assertWorkNotDeleted(state, "taskIds", [taskId]);
      const rows = state.tasks.filter(item => item?.id === taskId);
      const [current] = rows;
      if (rows.length !== 1 || current.project !== project || current.status !== "in_progress" || !current.run?.terminalId
        || current.needsInput || current.instructions?.some(row => row?.status === "queued")
        || state.tasks.some(other => other !== current && other?.status === "in_progress"
          && other.run?.terminalId === current.run.terminalId && other.run.runId === current.run.runId)) return null;
      return { task: current, tasks: state.tasks };
    }, { metadataOnly: true, readOnlySelection: true, waitMs: 750 });
    if (!work) return null;
    const { task, tasks } = work;
    const saved = await findTaskHandoff(root, task, journalRoot);
    // An external handoff need not have a local receipt. Require both a
    // host-approved check of this source and the saved choice on this run.
    if (!saved && handoffOwner === "codex-relay" && typeof codexRelayFetch === "function") {
      if (signal?.aborted || journalRoot !== undefined && journalRoot !== "managed"
        || task.run.terminalId !== terminalId || task.run.runId !== expectedRunId
        || task.attempts !== expectedAttempt || task.revision !== expectedTaskRevision
        || typeof expectedTurnId !== "string" || !UUID.test(expectedTurnId)) return null;
      const record = await readRecord(root, project, terminalId);
      if (record.revision !== expectedRevision || record.nativeSessionId !== expectedSessionId
        || compactionReloadPending(record)) return null;
      const bound = externalHandoffBinding(record, task, tasks);
      if (!bound) return null;
      const session = await ownedCodexHandoffSession(record);
      if (session?.files.length !== 1) return null;
      return { external: { ...bound, turnId: expectedTurnId, sessionVersion: session.version },
        session, generation: handoffGeneration(record), status: record.status };
    }
    if (!saved?.receipt || saved.summary.reason || saved.receipt.targetSessionId && !saved.receipt.targetControlId) return null;
    const { receipt } = saved;
    const record = await readRecord(root, project, receipt.terminalId);
    if (record.agentType !== "codex" || record.agentId !== receipt.agentId
      || !sameHandoffSource(record, receipt.terminalRevision, receipt.sourceRunId, receipt.sourceSessionId)
      || record.runnerPid !== task.run.runnerPid || record.cliPid !== task.run.workerPid) return null;
    const observation = { ...saved, observedRevision: record.revision };
    if (deps.readbackTargetSession === "managed" && receipt.targetSessionId) {
      if (typeof deps.withLiveControl !== "function" || !receipt.targetControlPid
        || journalRoot !== undefined && journalRoot !== "managed") return null;
      observation.target = handoffTargetRecord(record, { terminalId: receipt.terminalId, runId: receipt.targetRunId,
        controlId: receipt.targetControlId, sessionId: receipt.targetSessionId, pid: receipt.targetControlPid });
    }
    return observation;
  };
  try {
    const saved = await lookup();
    if (!saved) return blocked("receipt_unconfirmed");
    if (saved.external) {
      const expected = saved.external;
      const { reviewedAt } = await inspectCodexSessionMetrics(saved.session, { reviewTurnId: expected.turnId });
      if (!Number.isFinite(reviewedAt) || reviewedAt < Date.parse(expected.claimStartedAt)
        || reviewedAt > (deps.now ?? Date.now)()) return blocked("receipt_unconfirmed");
      // Only scan the rollout once. The source file version, checkpoint and
      // task/terminal ownership must still agree at the network boundary.
      const current = async () => isDeepStrictEqual(saved, await lookup()) && !signal?.aborted;
      const result = await reviewCodexHandoff({
        journalRoot: terminalHandoffJournalRoot(root, terminalId), signal,
        codexRelayFetch: async (url, options) => {
          if (!await current()) throw new Error("handoff_changed");
          options.signal.throwIfAborted();
          return codexRelayFetch(url, options);
        },
      }, { expected });
      return await current() ? result : blocked("observation_changed");
    }
    const { receipt } = saved;
    const expected = { project, agentId: receipt.agentId, terminalId: receipt.terminalId, terminalRevision: receipt.terminalRevision,
      claimId: taskId, claimAttempt: receipt.claimAttempt, claimRevision: receipt.claimRevision,
      claimStartedAt: receipt.claimStartedAt, claimCheckpointSequence: receipt.claimCheckpointSequence,
      sessionId: receipt.sourceSessionId, runId: receipt.sourceRunId,
      turnId: receipt.sourceTurnId, sessionVersion: receipt.sourceVersion };
    // The readback can yield to a checkpoint or window change. Recheck
    // immediately before contacting the target and again before disclosure.
    const readbackTargetSession = saved.target || typeof deps.readbackTargetSession === "function" ? async request => {
      if (!isDeepStrictEqual(saved, await lookup()) || request.signal.aborted || signal?.aborted) throw new Error("handoff_changed");
      return saved.target ? readCodexHandoffDelivery(saved.target, { withLiveControl: deps.withLiveControl, signal: request.signal })
        : deps.readbackTargetSession(request);
    } : undefined;
    const result = await reviewCodexHandoff({ journalRoot: saved.directory, readbackTargetSession, timeoutMs: deps.timeoutMs, signal },
      { expected, initialPrompt, sourceSnapshot });
    if (!isDeepStrictEqual(saved, await lookup()) || signal?.aborted) return blocked("observation_changed");
    return result;
  } catch { return blocked("receipt_unconfirmed"); }
}

// Explicit inspection can show saved metrics with thresholds off or while the
// window is busy. It never makes those readings eligible on their own.
export async function readTerminalAutoHandoffDiagnostics(root, { project, terminalId, expectedRunId, expectedSessionId }, deps = {}) {
  if (expectedRunId != null) match(expectedRunId, UUID, "run ID");
  if (expectedSessionId != null) match(expectedSessionId, UUID, "session ID");
  const record = await readRecord(root, project, terminalId);
  const changed = () => fail("terminal_changed", "The CLI window or session changed. Refresh the window before checking again.");
  if (expectedRunId !== undefined && expectedRunId !== (record.runId ?? null)
    || expectedSessionId !== undefined && expectedSessionId !== (record.nativeSessionId ?? null)) changed();
  if (record.agentType !== "codex" || record.kind === "background")
    return projectTerminalAutoHandoffDiagnostics({ reason: "unsupported_terminal_type", metrics: { reason: "session_unavailable" } });

  const observed = await readCodexHandoffMetrics(record, deps);
  const configuration = codexHandoffConfiguration(record);
  const candidate = configuration.eligible === false ? configuration
    : await inspectRecordedAutoHandoff(root, record, deps, () => observed);
  const latest = await readRecord(root, project, terminalId);
  if (latest.runId !== record.runId || latest.nativeSessionId !== record.nativeSessionId) changed();
  if (latest.revision !== record.revision || terminalHandoffOwner(latest) !== terminalHandoffOwner(record))
    return projectTerminalAutoHandoffDiagnostics({ reason: "observation_changed", metrics: { reason: "session_unavailable" } });
  const { metrics } = observed;
  const reason = candidate.reason === "below_threshold" && configuration.maxInputTokens != null && metrics.lastInputTokens == null
    ? "token_usage_unavailable" : candidate.reason;
  return projectTerminalAutoHandoffDiagnostics({ eligible: candidate.eligible, reason, thresholds: configuration, metrics });
}

export async function readTerminalDelivery(root, input, deps = {}) {
  const record = await readRecord(root, input.project, input.terminalId);
  if (record.agentType !== "codex") fail("unsupported_terminal_type", "Native delivery inspection requires a Codex CLI window.");
  if (input.messageId !== undefined) match(input.messageId, AGENT, "message ID");
  const observedAt = now(deps);
  let workflowCode;
  // Inspection only reports the last committed claim and receipt identities.
  // Dispatch still rechecks ownership under the normal control locks.
  const readWorkflow = deps.readWorkflowSnapshot ?? ((root, project, options) => readWorkflowSnapshot(root, project,
    { ...options, metadataOnly: true, committedOnly: true }));
  const [process, snapshot] = await Promise.all([
    observation(record, deps),
    readWorkflow(root, record.project, { waitMs: 750 }).catch(error => {
      workflowCode = workflowReadFailureCode(error);
      return null;
    }),
  ]);
  const pick = (value, fields) => value == null ? null : Object.fromEntries(fields
    .filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  const workflow = snapshot && { ...snapshot, tasks: await inboxTasks(root, snapshot.tasks, record, deps) };
  const claim = workflow ? await windowClaim(root, record, deps, workflow.tasks) : undefined;
  const inbox = currentCodexInbox(record);
  const pending = workflow ? selectCodexInboxEvents(workflow, record, (deps.now ?? Date.now)()) : null;
  const preparation = workflow?.tasks.filter(task => task.targetAgentId === record.agentId
    && task.status === "pending" && requiresTaskPreparation(task));
  const message = input.messageId && workflow?.messages.find(row => row.id === input.messageId
    && row.project === record.project && row.toAgentId === record.agentId);
  const differentSession = message && !messageMatchesSession(message, record.nativeSessionId ?? null);
  const canReadNative = process.state === "running" && UUID.test(record.nativeSessionId ?? "");
  let nativeTurn = { state: "unavailable", code: process.state === "running" ? "native_session_unconfirmed" : "terminal_not_running" };
  if (canReadNative) {
    try {
      const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(record, deps);
      nativeTurn = turn ? { state: "observed", source: turn.source ?? "persisted_history", observedAt: now(deps),
        ...pick(turn, ["id", "status", "startedAt", "completedAt"]),
        failure: pick(turn.failure, ["error", "recovery", "category", "fallbackReason"]) } : { state: "empty" };
    } catch { nativeTurn = { state: "unavailable", code: "native_turn_unavailable" }; }
  }
  const attempts = differentSession ? [] : Object.values(inbox.receipts).filter(attempt => !input.messageId
    || attempt.eventKeys.includes(`message:${input.messageId}`));
  const receipts = [];
  for (const attempt of attempts.slice(-5)) {
    let native = { state: "unconfirmed" };
    if (canReadNative && attempt.receiptProtocol === "native_client_id")
      native = await (deps.readCodexInboxReceipt ?? readCodexInboxReceipt)(record, attempt, deps).catch(() => ({ state: "unconfirmed" }));
    receipts.push({ recorded: pick(attempt, ["clientUserMessageId", "turnId", "at", "state", "receiptProtocol", "eventKeys", "queueId", "receivedTurnId", "receivedItemId"]),
      native: pick(native, ["state", "clientUserMessageId", "queueId", "turnId", "itemId"]) });
  }
  // Read hooks after the potentially slow history/receipt RPCs. An intervening
  // interrupt or permission prompt must remain visible in this observation.
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  const current = await readRecord(root, input.project, input.terminalId);
  if (["runId", "nativeSessionId", "agentId"].some(key => current[key] !== record[key]))
    fail("terminal_identity_changed", "This window changed while reading delivery evidence. Read its current identity again.");
  const readCompletedAt = now(deps), observedTime = Date.parse(readCompletedAt);
  const activityAgeMs = observedTime - Date.parse(activity?.updatedAt);
  if (nativeTurn.status === "interrupted" && nativeTurn.completedAt === null)
    nativeTurn.interpretation = unfinishedCodexTurnWorking(record, nativeTurn, activity, observedTime)
      ? "working_confirmed_by_hook" : "unfinished_turn_unconfirmed";
  let holdReason = !record.autoReceive ? "automatic_receive_disabled"
    : !canReadNative ? nativeTurn.code
      : compactionReloadPending(record) ? "compaction_reload_pending" : inboxHoldReason(record, activity);
  let holdSource = holdReason ? "window_or_hook" : null;
  if (!holdReason && nativeTurn.state === "unavailable") { holdReason = nativeTurn.code; holdSource = "native_history"; }
  if (!holdReason && codexInboxNativeHold(record, nativeTurn, activity, observedTime)) { holdReason = `native_${nativeTurn.status}`; holdSource = "native_history"; }
  if (!holdReason && !workflow) { holdReason = workflowCode; holdSource = "workflow"; }
  const startupEvents = canReadNative && record.autoReceive && !compactionReloadPending(record)
    && coldCodexHold(inboxHoldReason(record, activity)) && coldCodexTurn(record, nativeTurn, activity)
    ? coldCodexTaskEvents(record, activity, workflow, inbox, observedTime) : [];
  if (startupEvents.length) { holdReason = null; holdSource = null; }
  const activityLock = canReadNative && record.autoReceive && pending?.length
    ? await readLegacyRecoveryReservation(activityLockPath(record), observedTime) : null;
  if (activityLock && !holdReason) { holdReason = "activity_lock_recovery_pending"; holdSource = "activity_lock"; }
  const recovery = record.codexRecovery?.runId === record.runId ? record.codexRecovery : null;
  const failureOrigin = manualStopHeld(record) ? null : await readCodexFailureOrigin(root, record, (deps.now ?? Date.now)());
  const claimCheckCode = recovery?.code === "codex_claim_unconfirmed" && recovery.claimCheck?.sessionId === record.nativeSessionId
    ? recovery.claimCheck?.code : undefined;
  const initialInput = awaitingCodexInitialInput(record, process.state, activity) && claim === null;
  return {
    project: record.project, terminalId: record.id, runId: record.runId, nativeSessionId: record.nativeSessionId, observedAt, readCompletedAt,
    process,
    ...(initialInput ? { startup: { state: "initial_input_unconfirmed", nativeReady: false,
      automaticFirstTask: false, supportedEntry: record.runnerCapabilities?.includes("initial_task")
        ? "open_with_task_and_explicit_restartEmpty" : "launch_with_task_or_enter_task_in_window" } } : {}),
    ...(record.initialTask?.runId === record.runId ? { initialTask: pick(record.initialTask,
      ["requestId", "runId", "taskId", "taskRevision", "state", "requestedAt", "launchedAt", "code"]) } : {}),
    activity: activity ? {
      ...pick(activity, ["source", "phase", "event", "updatedAt", "modelProgressAt", "mailboxCheckedAt", "pendingMessageIds", "pendingInstructionIds"]),
      ageMs: Number.isFinite(activityAgeMs) && activityAgeMs >= 0 ? activityAgeMs : null,
    } : null,
    workflow: { state: workflow ? "observed" : "unavailable", revision: workflow?.revision ?? null,
      ...(preparation?.length ? { preparationRequiredTasks: preparation.slice(0, 20).map(task => pick(task, ["id", "revision"])),
        ...(preparation.length > 20 ? { hasMorePreparationRequiredTasks: true } : {}) } : {}),
      ...(workflowCode ? { code: workflowCode } : {}) },
    claim: claim === undefined ? { state: "unconfirmed", code: workflowCode ?? "claim_inconsistent" }
      : claim === null ? { state: "none" } : { state: "claimed", taskId: claim.id, attempt: claim.attempts },
    recovery: manualStopHeld(record) ? { state: "waiting_for_user", code: "manual_stop", attempts: recovery?.attempts ?? 0 }
      : recovery ? { ...pick(recovery, ["state", "code", "attempts", "checkedAt", "lastSentAt", "nextAttemptAt"]),
      ...(claimCheckCode ? { claimCheckCode } : {}), ...(failureOrigin ? { failureOrigin } : {}) } : null,
    nativeTurn,
    ...(manualStopHeld(record) ? { manualStop: clone(record.manualStop) } : {}),
    inbox: { automatic: record.autoReceive === true, recordedState: inbox.state ?? "idle", code: inbox.code ?? null,
      holdReason, holdSource, holdScope: "automatic_inbox_delivery", retryAt: inbox.retryAt ?? null, pendingEvents: pending?.slice(0, 50) ?? null,
      hasMoreEvents: pending ? pending.length > 50 : null,
      receipts, hasMoreReceipts: attempts.length > receipts.length, ...(activityLock ? { activityLock } : {}),
      ...(startupEvents.length ? { deliveryScope: "new_task_after_reopen", eligibleTaskIds: startupEvents.map(event => event.taskId) } : {}) },
    ...(record.reopenPickup?.runId === record.runId && record.reopenPickup.taskId
      ? { reopenPickup: pick(record.reopenPickup, ["taskId", "taskRevision", "failedTurnId", "state", "at", "launchedAt"]) } : {}),
    ...(input.messageId ? { message: message
      ? { ...pick(message, ["id", "taskId", "status", "createdAt", "ackedAt", "targetSessionId"]),
        ...(differentSession ? { code: record.nativeSessionId ? "target_session_mismatch" : "native_session_unconfirmed" } : {}) }
      : { id: input.messageId, status: workflow ? "not_found" : "unknown" } } : {}),
  };
}

const idleInboxGeneration = record => hash([record.runId, record.nativeSessionId, record.agentId,
  record.revision, record.runnerPid, record.cliPid, record.codexInbox]);

async function quietCodexInbox(root, record, previous, deps) {
  if (record.agentType !== "codex" || !record.autoReceive || previous.generation !== idleInboxGeneration(record)) return null;
  if (!UUID.test(record.nativeSessionId ?? "")) return previous.inactive ? "inactive" : null;
  if (compactionReloadPending(record)) return null;
  if ((await observation(record, deps, false)).state !== "running") return null;
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  const hold = inboxHoldReason(record, activity);
  if (hold) return previous.hold === hold && (activity || !coldCodexHold(hold)
    || record.codexRecovery?.code !== "codex_hook_unconfirmed") ? "held" : null;
  return previous.empty && previous.version === await workflowFileVersion(root, record.project) ? "idle" : null;
}

export async function deliverCodexInbox(root, identity, deps = {}) {
  const { project, terminalId } = identity;
  match(terminalId, UUID, "terminal ID");
  // A monitor that last saw no events or receipts can confirm an empty inbox
  // without taking delivery locks. A change returns to the locked path below.
  const idle = deps[idleCodexInboxes], key = `${project}:${terminalId}`;
  let previous = idle?.get(key);
  if (previous?.claimPids && ((deps.now ?? Date.now)() >= previous.recheckAt
    || await claimPidState(previous.claimPids, deps) !== previous.claimState)) {
    idle.delete(key);
    previous = null;
  }
  if (previous?.empty || previous?.hold || previous?.inactive) {
    const state = await quietCodexInbox(root, await readRecord(root, project, terminalId), previous, deps);
    if (state) return { state };
  }
  // Share recovery's existing per-window lock; native I/O must not block other
  // windows from registering or delivering through the project lock.
  const release = await acquireDirectoryLock(path.join(location(root, project), `${terminalId}.recovery.lock`));
  try { return await deliverOwnedCodexInbox(root, identity, deps); }
  finally { await release(); }
}

async function deliverOwnedCodexInbox(root, { project, terminalId }, deps) {
  const prepared = await locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId);
    const idle = deps[idleCodexInboxes], idleKey = `${project}:${terminalId}`;
    if (record.agentType !== "codex" || !record.autoReceive || !UUID.test(record.nativeSessionId ?? "")
      || (await observation(record, deps)).state !== "running") {
      if (record.autoReceive && !record.nativeSessionId) idle?.set(idleKey, { inactive: true, generation: idleInboxGeneration(record) });
      else idle?.delete(idleKey);
      return { state: "inactive" };
    }
    if (heldForHandoff(record) || compactionReloadPending(record)) { idle?.delete(idleKey); return { state: "held" }; }
    const activity = await (deps.readActivity ?? readTerminalActivity)(record);
    const hold = inboxHoldReason(record, activity);
    if (hold && (activity || !coldCodexHold(hold) || record.codexRecovery?.code !== "codex_hook_unconfirmed")) {
      idle?.set(idleKey, { hold, generation: idleInboxGeneration(record) }); return { state: "held" };
    }
    // Only an unchanged, previously empty inbox can skip the full workflow read.
    // Native liveness, recovery and activity gates above still run on every pass.
    // No message/task bodies are retained, and any possible delivery uses the
    // original fresh read, receipt pruning and send checks below.
    const generation = idle ? idleInboxGeneration(record) : null;
    const version = idle ? await workflowFileVersion(root, project) : null;
    const previous = idle?.get(idleKey);
    const time = (deps.now ?? Date.now)();
    const inbox = currentCodexInbox(record);
    const due = Object.values(inbox.receipts).find(receipt => receipt.state === "unconfirmed"
      && receipt.receiptProtocol === "native_client_id" && time >= Date.parse(receipt.nextCheckAt ?? receipt.at));
    const retryDue = Object.values(inbox.deliveries).includes("not_sent") && time >= Date.parse(inbox.retryAt);
    if (!due && !retryDue && version && previous?.version === version && previous.generation === generation) return { state: "idle" };
    idle?.delete(idleKey);
    const retained = new Set();
    const workflow = await readCodexInboxWorkflow(root, record, deps, version);
    const events = selectCodexInboxEvents(workflow, record, time, retained);
    const startupEvents = coldCodexTaskEvents(record, activity, workflow, inbox, time);
    if (hold && !startupEvents.length) return { state: "held" };
    const liveKeys = new Set(events.map(event => event.key));
    let pruned = false;
    for (const key of Object.keys(record.codexInbox?.deliveries ?? {})) {
      if (liveKeys.has(key) || retained.has(key) && inbox.deliveries[key] !== "not_sent") continue;
      delete inbox.deliveries[key]; pruned = true;
    }
    for (const [id, receipt] of Object.entries(inbox.receipts))
      if (!receipt.eventKeys.some(key => inbox.deliveries[key])) { delete inbox.receipts[id]; pruned = true; }
    if (pruned) { inbox.state = inboxState(inbox); record.codexInbox = inbox; await save(root, record, deps, { revision: false }); }
    if (due && inbox.receipts[due.clientUserMessageId])
      return { operation: "receipt", record, attempt: due, generation: codexInboxGeneration(record) };
    const fresh = freshCodexInboxEvents(record, inbox, events, retryDue);
    if (!fresh.length) {
      if (!pruned && version && version === await workflowFileVersion(root, project)) {
        const claimPids = inboxClaimPids(workflow.tasks, record.agentId, automaticDeliveryAfter(time));
        const watch = claimPids.length ? { claimPids, claimState: await claimPidState(claimPids, deps), recheckAt: time + CODEX_INBOX_RECHECK_MS } : {};
        idle?.set(idleKey, { version, generation, ...watch, empty: !Object.keys(inbox.deliveries).length && !Object.keys(inbox.receipts).length });
      }
      return { state: "idle" };
    }
    return { operation: "send", record, events: fresh, activity, hold, startupEvents, generation: codexInboxGeneration(record) };
  });
  if (!prepared.operation) return prepared;
  if (prepared.operation === "receipt") {
    const receipt = await (deps.readCodexInboxReceipt ?? readCodexInboxReceipt)(prepared.record, prepared.attempt, deps)
      .catch(() => ({ state: "unconfirmed" }));
    return locked(root, project, async () => {
      const record = await readRecord(root, project, terminalId);
      if (codexInboxGeneration(record) !== prepared.generation) return { state: "held" };
      const inbox = currentCodexInbox(record), attempt = inbox.receipts[prepared.attempt.clientUserMessageId];
      if (!attempt || attempt.at !== prepared.attempt.at) return { state: "held" };
      const matched = receipt.clientUserMessageId === attempt.clientUserMessageId;
      const received = matched && receipt.state === "received" && UUID.test(receipt.turnId ?? "") && UUID.test(receipt.itemId ?? "");
      const pending = matched && receipt.state === "pending" && UUID.test(receipt.queueId ?? "");
      if (received || pending) {
        attempt.state = received ? "received" : "queued";
        if (received) Object.assign(attempt, { receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId });
        else attempt.queueId = receipt.queueId;
        for (const key of attempt.eventKeys) if (inbox.deliveries[key] === "unconfirmed") inbox.deliveries[key] = "queued";
      } else attempt.nextCheckAt = new Date((deps.now ?? Date.now)() + CODEX_INBOX_RECHECK_MS).toISOString();
      inbox.state = inboxState(inbox); record.codexInbox = inbox;
      await save(root, record, deps, { revision: false });
      return { state: received ? "received" : pending ? "queued" : "unconfirmed", count: attempt.eventKeys.length };
    });
  }
  // Saved unfinished turns can say interrupted while their exact live Hook is
  // working. Use recovery's identity/time evidence, then recheck at reservation
  // and native queue insertion. Actual failures/stops still hold ordinary mail.
  let turn;
  try { turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(prepared.record, deps); }
  catch { return { state: "held" }; }
  const coldStart = coldCodexTurn(prepared.record, turn, prepared.activity) && prepared.startupEvents.length > 0;
  if (coldStart) {
    const keys = new Set(prepared.startupEvents.map(event => event.key));
    prepared.events = prepared.events.filter(event => keys.has(event.key));
    if (!prepared.events.length) return { state: "held" };
  } else if (prepared.hold || codexInboxNativeHold(prepared.record, turn, prepared.activity, (deps.now ?? Date.now)())) return { state: "held" };
  if (!await codexQueueAvailable({ ...deps, installationRoot: prepared.record.installationRoot })) return { state: "idle" };
  const reserved = await locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId);
    if (codexInboxGeneration(record) !== prepared.generation || compactionReloadPending(record)) return { state: "held" };
    if ((await observation(record, deps)).state !== "running") return { state: "inactive" };
    const inbox = currentCodexInbox(record);
    const wanted = new Set(prepared.events.map(event => event.key));
    const workflow = await readCodexInboxWorkflow(root, record, deps, await workflowFileVersion(root, project));
    const events = selectCodexInboxEvents(workflow, record, (deps.now ?? Date.now)())
      .filter(event => wanted.has(event.key) && (!inbox.deliveries[event.key] || inbox.deliveries[event.key] === "not_sent"));
    if (!events.length) return { state: "idle" };
    const notice = composeChannelNotification(events, { project, agentId: record.agentId, terminalId, runId: record.runId });
    const releaseActivity = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
    const attempt = { clientUserMessageId: randomUUID(), turnId: turn?.id ?? null,
      at: now(deps), state: "unconfirmed", receiptProtocol: "native_client_id", eventKeys: notice.events.map(event => event.key) };
    try {
      const latest = await (deps.readActivity ?? readTerminalActivity)(record);
      if (coldStart) {
        const allowed = new Set(coldCodexTaskEvents(record, latest, workflow, inbox, (deps.now ?? Date.now)()).map(event => event.key));
        if (!coldCodexTurn(record, turn, latest) || events.some(event => !allowed.has(event.key))) return { state: "held" };
      } else {
        if (inboxHoldReason(record, latest) || prepared.activity && !latest) return { state: "held" };
        if (codexInboxNativeHold(record, turn, latest, (deps.now ?? Date.now)())) return { state: "held" };
      }
      for (const event of notice.events) inbox.deliveries[event.key] = "unconfirmed";
      inbox.receipts[attempt.clientUserMessageId] = attempt;
      inbox.state = "unconfirmed"; delete inbox.code; record.codexInbox = inbox;
      await save(root, record, deps, { revision: false });
    } finally { await releaseActivity(); }
    return { record, notice, attempt };
  });
  if (!reserved.attempt) return reserved;
  const { record: sentRecord, notice, attempt } = reserved;
  const beforeInboxAdd = (nativeTurn = turn) => locked(root, project, async () => {
    const current = await readRecord(root, project, terminalId);
    if (codexInboxGeneration(current) !== prepared.generation || compactionReloadPending(current)
      || (await observation(current, deps)).state !== "running") return false;
    const activity = await (deps.readActivity ?? readTerminalActivity)(current);
    if (!coldStart) {
      if (inboxHoldReason(current, activity) || prepared.activity && !activity) return false;
      if (codexInboxNativeHold(current, nativeTurn, activity, (deps.now ?? Date.now)())) return false;
    }
    const workflow = await readCodexInboxWorkflow(root, current, deps, await workflowFileVersion(root, project));
    const inbox = currentCodexInbox(current);
    if (coldStart) {
      const allowed = new Set(coldCodexTaskEvents(current, activity, workflow, inbox, (deps.now ?? Date.now)(), attempt.clientUserMessageId).map(event => event.key));
      if (!coldCodexTurn(current, nativeTurn, activity) || attempt.eventKeys.some(key => !allowed.has(key))) return false;
    }
    const events = selectCodexInboxEvents(workflow, current, (deps.now ?? Date.now)());
    const liveKeys = new Set(events.map(event => event.key));
    return attempt.eventKeys.every(key => liveKeys.has(key));
  });
  const delivery = await (deps.queueCodexMessage
    ? deps.queueCodexMessage(sentRecord, notice.content, deps)
    : queueCodexInboxMessage(sentRecord, notice.content, attempt, { ...deps, beforeInboxAdd }))
    .catch(() => ({ state: "unconfirmed" }));
  return locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId);
    const inbox = record.codexInbox;
    if (record.runId !== sentRecord.runId || record.nativeSessionId !== sentRecord.nativeSessionId
      || inbox?.receipts?.[attempt.clientUserMessageId]?.at !== attempt.at) return { state: "held" };
    const saved = inbox.receipts[attempt.clientUserMessageId];
    const state = ["queued", "not_sent"].includes(delivery.state) ? delivery.state : "unconfirmed";
    saved.state = state;
    if (delivery.receiptProtocol === "legacy") saved.receiptProtocol = "legacy";
    if (UUID.test(delivery.queueId ?? "")) saved.queueId = delivery.queueId;
    if (state === "not_sent") {
      delete inbox.receipts[attempt.clientUserMessageId];
      inbox.retryAt = new Date((deps.now ?? Date.now)() + CODEX_INBOX_RECHECK_MS).toISOString();
    } else if (state === "unconfirmed") saved.nextCheckAt = new Date((deps.now ?? Date.now)() + CODEX_INBOX_RECHECK_MS).toISOString();
    for (const key of attempt.eventKeys) inbox.deliveries[key] = state;
    inbox.state = inboxState(inbox);
    if (!Object.values(inbox.deliveries).includes("not_sent")) delete inbox.retryAt;
    inbox.code = ["codex_queue_pending", "codex_queue_unavailable", "codex_queue_unconfirmed", "codex_receipt_unavailable", "codex_inbox_superseded"].includes(delivery.code)
      ? delivery.code : state === "unconfirmed" ? "codex_queue_unconfirmed" : null;
    await save(root, record, deps, { revision: false });
    return { state, count: attempt.eventKeys.length };
  });
}

export async function deliverCodexRecovery(root, { project, terminalId }, deps = {}, current = null) {
  match(terminalId, UUID, "terminal ID");
  if (deps[recoveryObservations] && deps.pollMs !== 0 && current?.codexRecovery) {
    const quiet = await quietCodexRecovery(root, current, deps);
    if (quiet) return quiet;
  }
  const release = await acquireDirectoryLock(path.join(location(root, project), `${terminalId}.recovery.lock`));
  try { return await deliverOwnedCodexRecovery(root, { project, terminalId }, deps); }
  finally { await release(); }
}

const continuationResult = (record, request, duplicate = false) => ({
  project: record.project, terminalId: record.id, revision: record.revision, requestId: request.id,
  duplicate, continuation: clone(request.continuation),
});

const interruptionResult = (record, request, duplicate = false) => ({
  project: record.project, terminalId: record.id, revision: record.revision, requestId: request.id,
  duplicate, interruption: clone(request.interruption), automaticDeliveryHeld: manualStopHeld(record),
});

async function interruptTargetMatches(root, record, input, deps) {
  if (record.agentType !== "codex" || record.runId !== input.expectedRunId || record.nativeSessionId !== input.expectedSessionId
    || record.nativeControl?.state !== "ready" || record.nativeControl.runId !== record.runId
    || compactionReloadPending(record) || ["requested", "stopping", "starting", "ready", "failed"].includes(record.sessionRecovery?.state)
    || (await observation(record, deps, false)).state !== "running") return false;
  const task = await (deps.getTask ?? getTask)(root, record.project, input.taskId);
  // Cancellation retains the execution lease intentionally. It may need this
  // stop just as much as an in-progress task; neither state is edited here.
  return ["in_progress", "cancelled"].includes(task.status) && task.revision === input.expectedTaskRevision
    && task.attempts === input.expectedAttempt && task.assignedAgentId === record.agentId
    && task.execution?.agentId === record.agentId && task.execution.attempt === input.expectedAttempt
    && task.run?.terminalId === record.id && task.run.runId === record.runId;
}

export async function interruptTerminalTurn(root, input, deps = {}) {
  for (const key of ["terminalId", "expectedRunId", "expectedSessionId", "expectedTurnId"]) match(input[key], UUID, key);
  match(input.requestId, REQUEST, "request ID"); match(input.taskId, AGENT, "task ID");
  if (input.authorizedByUser !== true || !Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 1
    || !Number.isSafeInteger(input.expectedTaskRevision) || input.expectedTaskRevision < 1)
    fail("invalid_request", "An explicit user stop and the exact current task attempt are required.");
  const { project, terminalId } = input;
  const fingerprintFor = name => hash(["interrupt_turn", name, terminalId, input.expectedRunId, input.expectedSessionId,
    input.expectedTurnId, input.taskId, input.expectedAttempt, input.expectedTaskRevision]);
  const fingerprint = fingerprintFor(project);
  const release = await acquireDirectoryLock(path.join(location(root, project), `${terminalId}.recovery.lock`));
  try {
    const initial = await readRecord(root, project, terminalId);
    const old = previousRequest(initial, input.requestId, fingerprint, fingerprintFor);
    if (old) return interruptionResult(initial, old, true);
    expectRevision(initial, input.expectedRevision);
    if (!initial.nativeControl || initial.nativeControl.runId !== initial.runId) fail("native_control_unsupported", "This window has no owned native control connection.");
    if (!await interruptTargetMatches(root, initial, input, deps)) fail("native_control_changed", "The running task or conversation changed.");
    if (manualStopHeld(initial)) fail("native_interrupt_pending", "Resolve the existing stop receipt first.");
    const turn = await (deps.inspectLiveTurn ?? inspectCodexLiveTurn)(initial, deps);
    if (turn.source !== "owned_live_server" || turn.controlId !== initial.nativeControl.id || turn.threadId !== input.expectedSessionId
      || turn.threadStatus !== "active" || turn.status !== "inProgress" || turn.id !== input.expectedTurnId)
      fail("native_control_changed", "The requested turn is not the active turn of this owned server.");
    let reserved;
    await locked(root, project, async () => {
      const record = await readRecord(root, project, terminalId);
      expectRevision(record, input.expectedRevision);
      if (record.nativeControl?.id !== initial.nativeControl.id || manualStopHeld(record)
        || !await interruptTargetMatches(root, record, input, deps)) fail("native_control_changed", "The running task or conversation changed.");
      const interruption = { source: "manual", state: "unconfirmed", requestedAt: now(deps), runId: record.runId,
        sessionId: record.nativeSessionId, turnId: turn.id, taskId: input.taskId, attempt: input.expectedAttempt,
        controlId: turn.controlId, scope: "native_turn", background: { state: "unknown" } };
      const request = { id: input.requestId, fingerprint, action: "turn_interrupted", runId: record.runId, interruption };
      record.requests.push(request);
      record.manualStop = { requestId: input.requestId, runId: record.runId, sessionId: record.nativeSessionId, turnId: turn.id, hold: true };
      await save(root, record, deps, { revision: false }); // Durable before native send; crash means unknown, never resend.
      reserved = record;
    });
    const stopped = await (deps.interruptLiveTurn ?? interruptCodexLiveTurn)(reserved,
      { sessionId: input.expectedSessionId, turnId: input.expectedTurnId }, { ...deps, beforeInterrupt: async () => {
        const current = await readRecord(root, project, terminalId);
        return current.revision === input.expectedRevision && current.nativeControl?.id === turn.controlId
          && current.manualStop?.requestId === input.requestId && await interruptTargetMatches(root, current, input, deps);
      } }).catch(() => ({ state: "unconfirmed", code: "native_control_unconfirmed" }));
    return await locked(root, project, async () => {
      const record = await readRecord(root, project, terminalId), request = previousRequest(record, input.requestId, fingerprint);
      const state = ["confirmed", "not_sent"].includes(stopped.state) ? stopped.state : "unconfirmed";
      if (state === "unconfirmed" && request.interruption.state === "confirmed") return interruptionResult(record, request);
      Object.assign(request.interruption, { state, observedAt: now(deps) });
      if (state === "confirmed") Object.assign(request.interruption, { confirmation: "native_turn_aborted",
        background: { state: ["none", "running"].includes(stopped.background?.state) ? stopped.background.state : "unknown" } });
      else request.interruption.code = state === "not_sent" ? "native_interrupt_not_sent" : "native_control_unconfirmed";
      if (state === "not_sent" && record.manualStop?.requestId === input.requestId) record.manualStop.hold = false;
      await save(root, record, deps, { revision: false });
      return interruptionResult(record, request);
    });
  } finally { await release(); }
}

export async function readTerminalInterruption(root, input, deps = {}) {
  match(input.terminalId, UUID, "terminal ID");
  const record = await readRecord(root, input.project, input.terminalId);
  if (!input.requestId) {
    if (record.agentType !== "codex" || !record.nativeControl || record.nativeControl.runId !== record.runId)
      return { project: record.project, terminalId: record.id, revision: record.revision, state: "unsupported", code: "native_control_unsupported" };
    if ((await observation(record, deps, false)).state !== "running") fail("native_control_changed", "The original run is not running.");
    const turn = await (deps.inspectLiveTurn ?? inspectCodexLiveTurn)(record, deps);
    const current = await readRecord(root, input.project, input.terminalId);
    if (current.runId !== record.runId || current.nativeSessionId !== record.nativeSessionId || current.nativeControl?.id !== turn.controlId)
      fail("native_control_changed", "The original conversation changed.");
    return { project: record.project, terminalId: record.id, revision: current.revision, runId: record.runId,
      sessionId: record.nativeSessionId, state: "available", turn, automaticDeliveryHeld: manualStopHeld(current) };
  }
  match(input.requestId, REQUEST, "request ID");
  const prior = record.requests.find(request => request.id === input.requestId && request.action === "turn_interrupted");
  if (!prior) fail("native_interrupt_not_found", "Stop receipt not found.");
  if (prior.interruption.state !== "unconfirmed" || record.runId !== prior.interruption.runId
    || record.nativeSessionId !== prior.interruption.sessionId || record.nativeControl?.id !== prior.interruption.controlId)
    return interruptionResult(record, prior, true);
  const turn = await (deps.inspectLiveTurn ?? inspectCodexLiveTurn)(record, deps).catch(() => null);
  // An observed stopped turn confirms the outcome, not who caused it. No resend.
  if (turn?.source !== "owned_live_server" || turn.controlId !== prior.interruption.controlId
    || turn.threadId !== prior.interruption.sessionId || turn.id !== prior.interruption.turnId || turn.status !== "interrupted")
    return interruptionResult(record, prior, true);
  return locked(root, input.project, async () => {
    const current = await readRecord(root, input.project, input.terminalId);
    const request = current.requests.find(row => row.id === prior.id && row.fingerprint === prior.fingerprint);
    if (request?.interruption.state === "unconfirmed") {
      Object.assign(request.interruption, { state: "confirmed", confirmation: "observed_interrupted", observedAt: now(deps) });
      await save(root, current, deps, { revision: false });
    }
    return interruptionResult(current, request, true);
  });
}

export async function releaseTerminalInterruption(root, input, deps = {}) {
  match(input.terminalId, UUID, "terminal ID"); match(input.requestId, REQUEST, "request ID"); match(input.stopRequestId, REQUEST, "stop request ID");
  for (const key of ["expectedRunId", "expectedSessionId"]) match(input[key], UUID, key);
  if (input.authorizedByUser !== true) fail("invalid_request", "Explicit permission to release the automatic-delivery hold is required.");
  const fingerprint = hash(["release_interrupt", input.terminalId, input.stopRequestId, input.expectedRunId, input.expectedSessionId]);
  const release = await acquireDirectoryLock(path.join(location(root, input.project), `${input.terminalId}.recovery.lock`));
  try { return await locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const prior = previousRequest(record, input.requestId, fingerprint);
    if (prior) return { project: record.project, terminalId: record.id, requestId: prior.id, duplicate: true, state: "released" };
    expectRevision(record, input.expectedRevision);
    const stop = record.requests.find(row => row.id === input.stopRequestId && row.action === "turn_interrupted");
    if (record.runId !== input.expectedRunId || record.nativeSessionId !== input.expectedSessionId
      || record.manualStop?.requestId !== input.stopRequestId || stop?.interruption.state !== "confirmed")
      fail("native_control_changed", "Confirm this exact stop outcome before releasing it.");
    record.manualStop.hold = false; record.manualStop.releasedAt = now(deps);
    record.requests.push({ id: input.requestId, fingerprint, action: "interrupt_hold_released", runId: record.runId });
    await save(root, record, deps, { revision: false });
    return { project: record.project, terminalId: record.id, requestId: input.requestId, duplicate: false, state: "released" };
  }); } finally { await release(); }
}

// Explicit one-turn control. It shares the guard's lock and durable native receipt,
// but never changes guard preferences or treats the send as an automatic attempt.
export async function continueTerminalTurn(root, input, deps = {}) {
  for (const key of ["terminalId", "expectedRunId", "expectedSessionId", "expectedTurnId"]) match(input[key], UUID, key);
  match(input.requestId, REQUEST, "request ID"); match(input.taskId, AGENT, "task ID");
  if (!Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 1 || input.reviewedExistingWork !== true
    || typeof input.message !== "string" || !input.message.trim() || input.message.length > 4000 || input.message.includes("\0"))
    fail("invalid_request", "Confirm the existing work and provide this attempt's continuation.");
  const { project, terminalId } = input;
  const fingerprintFor = name => hash(["continue_turn", name, terminalId, input.expectedRunId, input.expectedSessionId,
    input.expectedTurnId, input.taskId, input.expectedAttempt, input.message]);
  const fingerprint = fingerprintFor(project);
  const release = await acquireDirectoryLock(path.join(location(root, project), `${terminalId}.recovery.lock`));
  try {
    const initial = await readRecord(root, project, terminalId);
    const previous = previousRequest(initial, input.requestId, fingerprint, fingerprintFor);
    if (previous) return continuationResult(initial, previous, true);
    expectRevision(initial, input.expectedRevision);
    if (initial.agentType !== "codex") fail("unsupported_terminal_type", "Explicit turn continuation requires a Codex CLI window.");
    if (manualStopHeld(initial)) fail("native_interrupt_pending", "Release the explicit stop hold before continuing.");
    // Reject stale controls before opening any native metadata client.
    if (initial.runId !== input.expectedRunId || initial.nativeSessionId !== input.expectedSessionId
      || compactionReloadPending(initial) || ["requested", "stopping", "starting", "ready", "failed"].includes(initial.sessionRecovery?.state)
      || (await observation(initial, deps, false)).state !== "running")
      fail("codex_continuation_changed", "The original CLI run is no longer ready. Refresh before continuing.");
    const generation = codexRecoveryGeneration(initial);
    const eligible = async (record, turn) => {
      const time = (deps.now ?? Date.now)();
      if (record.agentType !== "codex" || record.runId !== input.expectedRunId || record.nativeSessionId !== input.expectedSessionId
        || codexRecoveryGeneration(record) !== generation || compactionReloadPending(record)
        || ["requested", "stopping", "starting", "ready", "failed"].includes(record.sessionRecovery?.state)
        || (await observation(record, deps, false)).state !== "running") return false;
      if (turn?.id !== input.expectedTurnId || turn.status !== "failed" || !Number.isFinite(turn.completedAt)
        || turn.completedAt > time || !["unknown", "transient"].includes(turn.failure?.recovery)) return false;
      const activity = await (deps.readActivity ?? readTerminalActivity)(record);
      if (activity?.source !== "codex_hook" || activity.runId !== record.runId || activity.sessionId !== record.nativeSessionId
        || !Number.isFinite(Date.parse(activity.updatedAt)) || Date.parse(activity.updatedAt) > turn.completedAt
        || ["needs_input", "exited"].includes(activity.phase) || activity.event === "Interrupt") return false;
      const claim = await windowClaim(root, record, deps);
      return claim?.id === input.taskId && claim.attempts === input.expectedAttempt ? activity.updatedAt : false;
    };
    const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(initial, deps);
    let send;
    const reserved = await locked(root, project, async () => {
      const record = await readRecord(root, project, terminalId);
      const duplicate = previousRequest(record, input.requestId, fingerprint);
      if (duplicate) return continuationResult(record, duplicate, true);
      expectRevision(record, input.expectedRevision);
      const activityAt = await eligible(record, turn);
      if (!activityAt) fail("codex_continuation_changed", "The original failed turn, activity or task changed. Refresh before continuing.");
      const old = record.codexRecovery;
      const attempt = old?.lastAttempt;
      if (attempt?.state === "unconfirmed" || attempt?.state !== "not_sent" && attempt?.turnId === turn.id
        || Object.values(record.codexInbox?.receipts ?? {}).some(item => ["queued", "unconfirmed"].includes(item.state) && !item.receivedTurnId))
        fail("codex_continuation_pending", "An earlier delivery must be resolved before another continuation.");
      const activityLock = activityLockPath(record);
      const unlock = await acquireDirectoryLock(activityLock, { waitMs: 1500 }).catch(error => {
        if (error.code === "LOCK_BUSY") return null;
        throw error;
      });
      try {
        const continuation = { source: "manual", runId: record.runId, sessionId: record.nativeSessionId,
          turnId: turn.id, taskId: input.taskId, attempt: input.expectedAttempt, at: now(deps) };
        const request = { id: input.requestId, fingerprint, action: "turn_continued", runId: record.runId, continuation };
        if (!unlock) {
          // This request still owns the window and project locks. No native
          // send was reserved, so its negative receipt is final for this ID.
          continuation.state = "not_sent";
          continuation.code = await readLegacyRecoveryReservation(activityLock, (deps.now ?? Date.now)())
            ? "activity_lock_recovery_pending" : "activity_lock_busy";
        } else {
          if ((await (deps.readActivity ?? readTerminalActivity)(record))?.updatedAt !== activityAt)
            fail("codex_continuation_changed", "The original activity changed. Refresh before continuing.");
          const clientUserMessageId = randomUUID();
          Object.assign(continuation, { state: "unconfirmed", clientUserMessageId });
          record.codexRecovery = { ...(old ?? { attempts: 0 }), runId: record.runId, sessionId: record.nativeSessionId,
            state: "waiting_for_turn", code: null, checkedAt: continuation.at,
            lastAttempt: { source: "manual", turnId: turn.id, at: continuation.at, state: "unconfirmed", clientUserMessageId } };
        }
        record.requests.push(request);
        await save(root, record, deps, { revision: false });
        if (unlock) send = { record, previousRecovery: clone(old), request: clone(request) };
        return continuationResult(record, request);
      } finally { await unlock?.(); }
    });
    if (!send) return reserved;
    const delivery = await (deps.queueCodexMessage ?? queueCodexRecoveryMessage)(send.record, input.message, { ...deps,
      requireReceipt: true,
      beforeRecoveryAdd: async observed => {
        // Native summaries truncate milliseconds; retain the verified same-turn precision.
        if (!Number.isFinite(observed?.completedAt) || Math.floor(observed.completedAt / 1000) !== Math.floor(turn.completedAt / 1000)) return false;
        const latest = { ...observed, completedAt: turn.completedAt,
          failure: classifyCodexFailure(observed.failure?.codexErrorInfo, observed.failure?.message) };
        return locked(root, project, async () => {
          const current = await readRecord(root, project, terminalId);
          const pending = current.codexRecovery?.lastAttempt;
          return pending?.clientUserMessageId === send.request.continuation.clientUserMessageId
            && pending.state === "unconfirmed" && await eligible(current, latest);
        });
      },
    }).catch(() => ({ state: "unconfirmed" }));
    return await locked(root, project, async () => {
      const record = await readRecord(root, project, terminalId);
      const request = previousRequest(record, input.requestId, fingerprint);
      if (!request?.continuation) fail("codex_continuation_changed", "The saved continuation could not be confirmed.");
      const reconciled = ["pending", "received"].includes(request.continuation.state);
      const state = reconciled ? "queued" : ["queued", "not_sent"].includes(delivery.state) ? delivery.state : "unconfirmed";
      if (!reconciled) {
        Object.assign(request.continuation, { state, ...(UUID.test(delivery.queueId ?? "") ? { queueId: delivery.queueId } : {}) });
        if (["codex_receipt_unavailable", "codex_queue_pending", "codex_recovery_superseded", "codex_queue_unconfirmed"].includes(delivery.code))
          request.continuation.code = delivery.code;
      }
      if (record.codexRecovery?.lastAttempt?.clientUserMessageId === request.continuation.clientUserMessageId) {
        if (state === "not_sent") {
          if (send.previousRecovery) record.codexRecovery = send.previousRecovery;
          else delete record.codexRecovery;
        } else {
          Object.assign(record.codexRecovery.lastAttempt, { state, receiptProtocol: "native_client_id",
            ...(request.continuation.queueId ? { queueId: request.continuation.queueId } : {}) });
          Object.assign(record.codexRecovery, { state: state === "queued" ? "waiting_for_turn" : "waiting_for_user",
            code: state === "queued" ? null : "codex_delivery_unconfirmed" });
          if (state === "queued") record.codexRecovery.lastSentAt = request.continuation.at;
        }
      }
      await save(root, record, deps, { revision: false });
      return continuationResult(record, request);
    });
  } finally { await release(); }
}

// Read the saved request and reconcile by client ID only; this function never sends.
export async function readTerminalContinuation(root, input, deps = {}) {
  match(input.terminalId, UUID, "terminal ID"); match(input.requestId, REQUEST, "request ID");
  const findRequest = record => record.requests.find(entry => entry.id === input.requestId && entry.action === "turn_continued");
  let initial = await readRecord(root, input.project, input.terminalId), previous = findRequest(initial);
  if (!previous) {
    // A POST may still be checking its target. Inspect its lock without
    // acquiring or reclaiming it, then check for a receipt committed meanwhile.
    const busy = await lstat(path.join(location(root, input.project), `${input.terminalId}.recovery.lock`))
      .catch(error => { if (error.code !== "ENOENT") throw error; return null; });
    initial = await readRecord(root, input.project, input.terminalId);
    previous = findRequest(initial);
    if (!previous && busy) fail("codex_continuation_check_pending", "The window is busy. Check this request ID again.");
    if (!previous) fail("codex_continuation_not_found", "No send reservation was recorded for this request.");
  }
  const attempt = previous.continuation;
  if (!["queued", "unconfirmed", "pending"].includes(attempt.state)
    || initial.runId !== attempt.runId || initial.nativeSessionId !== attempt.sessionId) return continuationResult(initial, previous, true);
  const receipt = await (deps.readCodexReceipt ?? readCodexRecoveryReceipt)(initial, attempt, deps);
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const request = record.requests.find(entry => entry.id === input.requestId && entry.fingerprint === previous.fingerprint);
    if (!request?.continuation) fail("codex_continuation_receipt_changed", "The saved receipt changed during the native check.");
    if (["queued", "unconfirmed", "pending"].includes(request.continuation.state) && record.runId === attempt.runId && record.nativeSessionId === attempt.sessionId
      && receipt.clientUserMessageId === attempt.clientUserMessageId && ["pending", "received"].includes(receipt.state)
      && (request.continuation.state !== "pending" || receipt.state !== "pending" || request.continuation.queueId !== receipt.queueId)) {
      Object.assign(request.continuation, { state: receipt.state,
        ...(receipt.state === "received" ? { receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId } : { queueId: receipt.queueId }) });
      if (record.codexRecovery?.lastAttempt?.clientUserMessageId === attempt.clientUserMessageId && receipt.state === "received")
        Object.assign(record.codexRecovery.lastAttempt, { state: "queued", receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId });
      await save(root, record, deps, { revision: false });
    }
    return continuationResult(record, request, true);
  });
}

const codexRecoveryGeneration = record => hash([record.runId, record.nativeSessionId, record.revision, record.selectedChannelId, record.channelMode,
  record.runnerPid, record.cliPid, record.status, record.recover, record.recoverySettings, ownsLocalHandoff(record)]);
const compactionReloadPending = record => record.compactionChange?.runId === record.runId
  && ["stopping", "starting"].includes(record.compactionChange.state);
const codexRetryAt = (recovery, settings) => Math.max(Date.parse(recovery.lastAttempt?.at) || 0, Date.parse(recovery.lastSentAt) || 0)
  + Math.max(recovery.retryIntervalSeconds ?? 0, settings.intervalSeconds) * 1000;

const recoveryDue = (record, time, interval, checkedAt = Date.parse(record.codexRecovery?.checkedAt)) => {
  const saved = record.codexRecovery;
  return !saved || saved.runId !== record.runId || saved.sessionId !== record.nativeSessionId
    || saved.state === "waiting_for_retry" && time >= Date.parse(saved.nextAttemptAt)
    || !(time >= checkedAt && time - checkedAt < interval);
};

async function quietCodexRecovery(root, record, deps) {
  if (record.agentType !== "codex" || !record.recover) return { state: "inactive" };
  if (manualStopHeld(record)) return { state: "waiting_for_user", code: "manual_stop" };
  if (compactionReloadPending(record)) return { state: "waiting_for_session", code: "compaction_reload_pending" };
  const saved = record.codexRecovery;
  if (!saved || saved.runId !== record.runId || saved.sessionId !== record.nativeSessionId) return null;
  const time = (deps.now ?? Date.now)();
  const policy = effectiveRecoverySettings(record.recoverySettings, await readRecoveryPolicy(root),
    await recoveryChannel(root, { terminal: record }, deps), record.recoveryPolicyMemory);
  const interval = deps.pollMs ?? policy.effective.intervalSeconds * 1000;
  if (!recoveryDue(record, time, interval)) return { state: saved.state };
  const age = time - Date.parse(saved.checkedAt);
  if (!(age >= 0 && age < RECOVERY_REFRESH_MS) || record.status !== "running"
    || record.sessionRecovery && !record.sessionRecovery.episodeCompleted
    || record.channelFallback || saved.lastAttempt || saved.replayStop || saved.failure || saved.claimCheck
    || JSON.stringify(policy.memory) !== JSON.stringify(record.recoveryPolicyMemory)
    || (await observation(record, deps, false)).state !== "running") return null;
  const result = { state: saved.state, code: saved.code, attempts: saved.attempts };
  if (saved.state === "waiting_for_session" && saved.code === "codex_initial_input_unconfirmed") {
    return awaitingCodexInitialInput(record, "running", await (deps.readActivity ?? readTerminalActivity)(record)) ? result : null;
  }
  if (!UUID.test(record.nativeSessionId ?? "") || saved.code || !["running", "watching"].includes(saved.state)
    || saved.attempts || saved.startedAt || saved.turnId || saved.nextAttemptAt || saved.replayAttempted) return null;
  const cache = deps[recoveryObservations], key = `${record.project}:${record.id}`;
  const generation = hash([codexRecoveryGeneration(record), saved, record.nativeControlEnabled, record.nativeControl,
    record.homeDirectory, record.cwd, record.activityStoreId, policy.effective]);
  const previous = cache?.get(key);
  if (previous?.generation === generation && !recoveryDue(record, time, interval, previous.at)) return result;
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  let version;
  if (cache && !record.nativeControlEnabled && !deps.readCodexTurn) {
    const session = await inspectCodexSession(record, record.nativeSessionId, { ...codexDisplayReaders, includeTitles: false }).catch(() => null);
    if (session?.state === "saved" && session.version && session.cwd && !path.relative(session.cwd, record.cwd))
      version = hash([session.version, activity?.runId, activity?.sessionId, activity?.source, activity?.updatedAt, activity?.phase, activity?.event]);
    if (version && previous?.generation === generation && previous.version === version) {
      previous.at = time;
      return result;
    }
  }
  cache?.delete(key);
  const effectiveRecord = { ...record, recoverySettings: { ...record.recoverySettings, ...policy.effective } };
  const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(effectiveRecord, deps).catch(() => undefined);
  const unchanged = saved.state === "running"
    ? turn?.status === "inProgress" || unfinishedCodexTurnWorking(record, turn, activity, time)
    : turn === null || turn?.status === "completed";
  if (!unchanged) return null;
  cache?.set(key, { generation, version, at: time });
  return result;
}

async function deliverOwnedCodexRecovery(root, { project, terminalId }, deps) {
  // App-server startup and native queue I/O must not hold the project-wide
  // terminal lock: another window needs that same lock to register its worker.
  const initial = await readRecord(root, project, terminalId);
  if (heldForHandoff(initial)) return { state: "waiting_for_user", code: "handoff_review_required" };
  if (manualStopHeld(initial)) return { state: "waiting_for_user", code: "manual_stop" };
  if (compactionReloadPending(initial)) return { state: "waiting_for_session", code: "compaction_reload_pending" };
  const observedGeneration = codexRecoveryGeneration(initial);
  const time = (deps.now ?? Date.now)();
  const initialPolicy = effectiveRecoverySettings(initial.recoverySettings, await readRecoveryPolicy(root),
    await recoveryChannel(root, { terminal: initial }, deps), initial.recoveryPolicyMemory);
  const interval = deps.pollMs ?? initialPolicy.effective.intervalSeconds * 1000;
  const due = recoveryDue(initial, time, interval);
  // A non-due observation cannot send or change state. Avoid taking the shared
  // terminal lock and resolving the same route again just to return that state.
  // Each tick still reads the current record/policy/route; due retries, native
  // events and all sends keep the locked fresh checks below.
  if (initial.agentType === "codex" && initial.recover && !due)
    return { state: initial.codexRecovery.state };
  let turn, latest, receipt, readFailed = false, send;
  if (initial.agentType === "codex" && initial.recover && due && UUID.test(initial.nativeSessionId ?? "")
    && !["requested", "stopping", "starting", "ready", "failed"].includes(initial.sessionRecovery?.state)
    && (await observation(initial, deps, false)).state === "running") {
    try {
      const effectiveRecord = { ...initial, recoverySettings: { ...initial.recoverySettings, ...initialPolicy.effective } };
      turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(effectiveRecord, deps);
      if (turn?.status === "failed" && ["transient", "new_session"].includes(sharedRecoveryFailure(initial, turn.failure)?.recovery))
        latest = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(effectiveRecord, deps).catch(() => null);
      if (["failed", "completed"].includes(turn?.status) && initial.codexRecovery?.lastAttempt?.clientUserMessageId
        && !initial.codexRecovery.lastAttempt.receivedTurnId && initial.codexRecovery.lastAttempt.state === "unconfirmed"
        && initial.codexRecovery.lastAttempt.receiptProtocol !== "legacy")
        receipt = await (deps.readCodexReceipt ?? readCodexRecoveryReceipt)(initial, initial.codexRecovery.lastAttempt, deps);
    } catch { readFailed = true; }
  }
  const claimDeps = { ...deps, listTasks: deps.listTasks ?? (async () =>
    readWorkflowProjection(root, project, state => state.tasks, { waitMs: 750, metadataOnly: true, readOnlySelection: true })) };
  const result = await locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId);
    if (codexRecoveryGeneration(record) !== observedGeneration) return { state: "watching", code: "codex_recovery_superseded" };
    if (compactionReloadPending(record)) return { state: "waiting_for_session", code: "compaction_reload_pending" };
    if (record.agentType !== "codex" || !record.recover) return { state: "inactive" };
    const time = (deps.now ?? Date.now)(), stamp = new Date(time).toISOString();
    let currentPolicy, policyDocument, fallback;
    const readEffective = async () => {
      policyDocument = await readRecoveryPolicy(root);
      const policy = effectiveRecoverySettings(record.recoverySettings, policyDocument,
        await recoveryChannel(root, { terminal: record }, deps), record.recoveryPolicyMemory);
      currentPolicy = policy;
      record.recoveryPolicyMemory = policy.memory;
      return { ...record.recoverySettings, ...policy.effective };
    };
    let settings = await readEffective();
    // An Azure replacement keeps this owned run and its continuous recovery
    // deadline. Session discovery must not start a new retry episode.
    const recovery = record.codexRecovery?.runId === record.runId
      ? { ...record.codexRecovery, sessionId: record.nativeSessionId }
      : { runId: record.runId, sessionId: record.nativeSessionId, attempts: 0 };
    if (!recovery.replayStop && recovery.state === "waiting_for_user" && recovery.code === "codex_replay_recovery_failed")
      recovery.replayStop = { at: Number.isFinite(Date.parse(recovery.checkedAt)) ? recovery.checkedAt : stamp,
        turnId: null, sessionId: record.codexRecovery.sessionId ?? record.nativeSessionId };
    if (!recoveryDue(record, time, deps.pollMs ?? settings.intervalSeconds * 1000)) return { state: recovery.state };
    const observe = async (state, code = null, claimCheckCode) => {
      if (claimCheckCode) recovery.claimCheck = { sessionId: record.nativeSessionId, code: claimCheckCode };
      else delete recovery.claimCheck;
      Object.assign(recovery, { state, code, checkedAt: stamp }); record.codexRecovery = recovery;
      await save(root, record, deps, { revision: false });
      return { state, code, attempts: recovery.attempts };
    };
    if (["requested", "stopping", "starting", "ready"].includes(record.sessionRecovery?.state)) {
      if (time >= record.sessionRecovery.deadlineAt) {
        record.sessionRecovery.state = "failed"; record.sessionRecovery.code = "codex_session_recovery_timeout";
        await notifySessionRecovery(root, record);
        return observe("waiting_for_user", "codex_session_recovery_timeout");
      } else return observe("waiting_for_session", "codex_session_recovery_pending");
    }
    if (record.sessionRecovery?.state === "failed") return observe("waiting_for_user", record.sessionRecovery.code ?? "codex_session_recovery_failed");
    const missingSession = !UUID.test(record.nativeSessionId ?? "") && ["starting", "running"].includes(record.status)
      ? await observation(record, deps) : null;
    if (missingSession && missingSession.state !== "exited") {
      if (recovery.state === "waiting_for_user")
        return { state: recovery.state, code: recovery.code, attempts: recovery.attempts };
      if (awaitingCodexInitialInput(record, missingSession.state, await (deps.readActivity ?? readTerminalActivity)(record))) {
        return observe("waiting_for_session", "codex_initial_input_unconfirmed");
      }
      const initialTaskAt = record.initialTask?.runId === record.runId
        && ["starting", "launched"].includes(record.initialTask.state) ? record.initialTask.startedAt : null;
      const started = Date.parse(record.sessionRecovery?.startedAt ?? initialTaskAt ?? record.launchRequestedAt);
      return observe("waiting_for_session", Number.isFinite(started) && time - started >= 120000 ? "codex_startup_timeout" : "codex_startup_wait");
    }
    if (!UUID.test(record.nativeSessionId ?? "") || (await observation(record, deps, false)).state !== "running")
      return observe("unavailable", "terminal_not_ready");
    if (readFailed) return observe("unavailable", "codex_history_unavailable");
    if (turn?.status === "failed" && turn.failure?.policyCode) {
      await recordGuardIncident(root, { client: "codex-cli", windowId: record.id, title: record.title,
        sessionId: record.nativeSessionId, turnId: turn.id, sourceId: `${record.nativeSessionId}:${turn.id}:${turn.failure.policyCode}`,
        at: Number.isFinite(turn.completedAt) ? new Date(turn.completedAt).toISOString() : null,
        code: turn.failure.policyCode, channel: currentPolicy.channelKnown && canObserveCodexFailureChannel(record, turn.completedAt, time)
          ? currentPolicy.channel : null, channelSource: "observed" }, deps);
    }
    // Current diagnostics must follow the observed turn even when it cannot retry.
    // turnId, claims and receipts below belong to delivery and retain their audit history.
    Object.assign(recovery, { failure: turn?.status === "failed" ? turn.failure ?? null : null,
      failureTurnId: turn?.status === "failed" ? turn.id : null, failureSessionId: turn?.status === "failed" ? record.nativeSessionId : null,
      failureCompletedAt: turn?.status === "failed" && Number.isFinite(turn.completedAt) ? turn.completedAt : null });
    if (turn?.status === "inProgress") return observe("running");
    if (turn?.status === "interrupted") {
      // A separate App Server reconstructs an unfinished CLI turn as interrupted/null.
      // Only a matching hook from this turn can confirm activity; this never queues work.
      const activity = await (deps.readActivity ?? readTerminalActivity)(record);
      if (unfinishedCodexTurnWorking(record, turn, activity, time)) return observe("running");
      if (turn.completedAt === null && activity?.event !== "Interrupt" && !["needs_input", "exited"].includes(activity?.phase))
        return observe("unavailable", "codex_hook_unconfirmed");
      return observe("waiting_for_user", "codex_interrupted");
    }
    if (receipt && recovery.lastAttempt?.clientUserMessageId === initial.codexRecovery?.lastAttempt?.clientUserMessageId
      && recovery.lastAttempt?.at === initial.codexRecovery?.lastAttempt?.at) {
      if (receipt.clientUserMessageId === recovery.lastAttempt.clientUserMessageId && receipt.state === "received") {
        Object.assign(recovery.lastAttempt, { state: "queued", receivedTurnId: receipt.turnId, receivedItemId: receipt.itemId });
        recovery.lastSentAt = recovery.lastAttempt.at;
      } else if (receipt.clientUserMessageId === recovery.lastAttempt.clientUserMessageId && receipt.state === "pending") {
        recovery.lastAttempt.queueId = receipt.queueId;
        return observe("waiting_for_turn", "codex_queue_pending");
      } else return observe("waiting_for_user", "codex_delivery_unconfirmed");
    }
    if (turn?.status === "completed") {
      if (recovery.lastAttempt?.state === "unconfirmed")
        return observe("waiting_for_user", "codex_delivery_unconfirmed");
      Object.assign(recovery, { attempts: 0, startedAt: null, turnId: null, nextAttemptAt: null, lastAttempt: null, replayAttempted: false });
      delete record.channelFallback;
      delete recovery.replayStop;
      if (record.sessionRecovery?.state === "continued") record.sessionRecovery.episodeCompleted = true;
      return observe("watching");
    }
    if (!turn || turn.status !== "failed") return observe("watching");
    if (recovery.lastAttempt?.state === "unconfirmed") return observe("waiting_for_user", "codex_delivery_unconfirmed");
    if (recovery.replayStop) {
      const stoppedAt = Date.parse(recovery.replayStop.at);
      const activity = await (deps.readActivity ?? readTerminalActivity)(record);
      const activityAt = Date.parse(activity?.updatedAt);
      const newUserTurn = turn.id !== (recovery.replayStop.turnId ?? recovery.lastAttempt?.turnId)
        && recovery.replayStop.sessionId === record.nativeSessionId && Number.isFinite(stoppedAt)
        && Number.isFinite(turn.completedAt) && turn.completedAt > stoppedAt && turn.completedAt <= time
        && activity?.source === "codex_hook" && activity.runId === record.runId && activity.sessionId === record.nativeSessionId
        && activity.event === "UserPromptSubmit" && activity.phase === "working" && activityAt > stoppedAt
        && activityAt <= turn.completedAt && (!Number.isFinite(turn.startedAt) || activityAt >= turn.startedAt);
      if (!newUserTurn) {
        recovery.replayStop.turnId ??= turn.id;
        return observe("waiting_for_user", "codex_replay_recovery_failed");
      }
      recovery.replayAttempted = false;
      delete recovery.replayStop;
    }
    if (recovery.lastAttempt?.state !== "not_sent" && recovery.lastAttempt?.turnId === turn.id) return time - Date.parse(recovery.lastAttempt.at) >= 60000
      ? observe("waiting_for_user", "codex_no_new_turn") : observe("waiting_for_turn");
    const retryFailure = sharedRecoveryFailure(record, turn.failure);
    if (["transient", "new_session"].includes(retryFailure?.recovery)
      && !recoveryRuleAllowed(retryFailure, settings.errorRules, record.recoverySettings?.retryableErrors)) {
      recovery.nextAttemptAt = null;
      return observe("waiting_for_user", "recovery_rule_disabled");
    }
    const replayFailure = turn.failure?.recovery === "new_session";
    const replayRoute = () => (deps.readReplayRoute ?? readReplayCompatibilityRoute)(root, record.homeDirectory, record);
    const route = replayFailure ? await replayRoute() : null;
    if (route === "unavailable") return observe("waiting_for_user", "codex_replay_route_unavailable");
    // A ready relay permits one in-place retry; it does not prove that this
    // session's remaining provider references can be replayed. If that retry
    // fails, use the existing bounded fresh-session handoff when enabled.
    const replayInPlace = replayFailure && route === "ready" && !recovery.replayAttempted;
    const newSession = replayFailure && !replayInPlace;
    if (newSession && !resourceMismatchRecoveryEnabled(record)) {
      const code = route === "ready" && recovery.replayAttempted ? "codex_replay_recovery_failed" : "codex_resource_mismatch";
      if (code === "codex_replay_recovery_failed") recovery.replayStop = { at: stamp, turnId: turn.id, sessionId: record.nativeSessionId };
      return observe("waiting_for_user", code);
    }
    if (newSession && !ownsLocalHandoff(record)) {
      recovery.nextAttemptAt = null;
      return observe("waiting_for_user", "external_handoff");
    }
    if (newSession && !record.runnerCapabilities?.includes("fresh_session"))
      return observe("waiting_for_user", "codex_restart_requires_runner_update");
    if (!newSession && !replayInPlace && retryFailure?.recovery !== "transient") return observe("waiting_for_user",
      turn.failure?.error === "imageLimitExceeded" ? "codex_image_limit" : "codex_failure_requires_user");
    const eligibleAfter = Date.parse(settings.enabledAt ?? record.launchRequestedAt);
    if (!Number.isFinite(turn.completedAt) || turn.completedAt > time || !Number.isFinite(eligibleAfter) || turn.completedAt < eligibleAfter)
      return observe("watching", "codex_historical_failure");
    const activity = await (deps.readActivity ?? readTerminalActivity)(record);
    if (!activity || activity.source !== "codex_hook" || activity.runId !== record.runId || activity.sessionId !== record.nativeSessionId)
      return observe("unavailable", "codex_hook_unconfirmed");
    if (["needs_input", "exited"].includes(activity.phase) || activity.event === "Interrupt"
      || Date.parse(activity.updatedAt) > turn.completedAt) return observe("waiting_for_user", "codex_new_activity");
    let claimCheckCode;
    const claim = await windowClaim(root, record, claimDeps, undefined, code => { claimCheckCode = code; });
    if (claim === undefined) return observe("unavailable", "codex_claim_unconfirmed", claimCheckCode);
    const progressAt = Date.parse(activity.modelProgressAt);
    if (Number.isFinite(progressAt) && progressAt <= turn.completedAt
      && progressAt > Date.parse(recovery.startedAt)
      && progressAt > (Date.parse(recovery.lastAttempt?.at) || 0)) {
      // A tool request proves the model resumed useful work even if this long
      // turn later fails. Keep delivery receipts and the minimum send interval.
      Object.assign(recovery, { startedAt: null, attempts: 0, turnId: null, nextAttemptAt: null });
      delete record.channelFallback;
    }
    const readFallback = async () => {
      if (retryFailure?.recovery !== "transient") return null;
      return planSharedFallback(record, policyDocument, currentPolicy,
        { id: turn.id, episodeStartedAt: recovery.startedAt ?? stamp, at: stamp }, deps);
    };
    if (record.channelMode === SHARED_FALLBACK && retryFailure?.recovery === "transient") recovery.startedAt ??= stamp;
    fallback = await readFallback();
    if (fallback?.code) return observe("waiting_for_user", fallback.code);
    if (fallback) {
      settings = { ...settings, ...fallback.effective };
      if (!recoveryRuleAllowed(retryFailure, settings.errorRules, record.recoverySettings?.retryableErrors))
        return observe("waiting_for_user", "recovery_rule_disabled");
    }
    if (settings.maxMinutes > 0 && time - Date.parse(recovery.startedAt) >= settings.maxMinutes * 60000)
      return observe("waiting_for_user", "codex_retry_limit");
    // Native events may bypass metadata polling, but cannot shorten the saved
    // interval between automatic sends. Recompute from the actual attempt so a
    // live interval change also applies to an already failing conversation.
    const retryAt = Math.max(codexRetryAt(recovery, settings), fallback ? turn.completedAt + settings.intervalSeconds * 1000 : 0);
    if (time < retryAt) {
      recovery.retryIntervalSeconds = Math.max(recovery.retryIntervalSeconds ?? 0, settings.intervalSeconds);
      recovery.nextAttemptAt = new Date(retryAt).toISOString();
      return observe("waiting_for_retry");
    }
    if (recovery.turnId !== turn.id) {
      Object.assign(recovery, { turnId: turn.id, claim, activityAt: activity.updatedAt,
        startedAt: recovery.startedAt ?? stamp,
        nextAttemptAt: stamp,
        attempts: recovery.attempts + 1 });
    }
    if (activity.updatedAt !== recovery.activityAt || JSON.stringify(claim) !== JSON.stringify(recovery.claim))
      return observe("waiting_for_user", "codex_claim_or_activity_changed");
    // The first eligible failure can send on detection. Later sends have passed
    // the independent interval above; obsolete waits without a send do not block.
    recovery.nextAttemptAt = stamp;
    // Native history and queue I/O can outlast a hook's lock timeout. Keep them outside
    // the activity lock so a concurrent prompt, permission request or interrupt is recorded.
    const currentClaim = await windowClaim(root, record, claimDeps);
    if (latest?.id !== turn.id || latest.status !== "failed" || sharedRecoveryFailure(record, latest.failure)?.recovery !== (replayFailure ? "new_session" : "transient")
      || latest.completedAt !== turn.completedAt || currentClaim === undefined
      || JSON.stringify(currentClaim) !== JSON.stringify(recovery.claim)
      || (await observation(record, deps)).state !== "running") return observe("watching", "codex_recovery_superseded");
    if (replayInPlace && await replayRoute() !== "ready") return observe("unavailable", "codex_replay_route_unavailable");
    const releaseActivity = await acquireDirectoryLock(activityLockPath(record), { waitMs: 1500 });
    try {
      // The short reservation sees hooks recorded during both native reads. A durable
      // uncertain receipt excludes another sender while the queue runs outside the lock.
      const currentActivity = await (deps.readActivity ?? readTerminalActivity)(record);
      if (currentActivity?.updatedAt !== recovery.activityAt)
        return observe("waiting_for_user", "codex_new_activity");
      const sendTime = (deps.now ?? Date.now)();
      settings = await readEffective();
      fallback = await readFallback();
      if (fallback?.code) return observe("waiting_for_user", fallback.code);
      if (fallback) settings = { ...settings, ...fallback.effective };
      if (!recoveryRuleAllowed(sharedRecoveryFailure(record, latest.failure), settings.errorRules, record.recoverySettings?.retryableErrors)) {
        recovery.nextAttemptAt = null;
        return observe("waiting_for_user", "recovery_rule_disabled");
      }
      if (settings.maxMinutes > 0 && sendTime - Date.parse(recovery.startedAt) >= settings.maxMinutes * 60000)
        return observe("waiting_for_user", "codex_retry_limit");
      const sendAt = Math.max(codexRetryAt(recovery, settings), fallback ? turn.completedAt + settings.intervalSeconds * 1000 : 0);
      if (sendTime < sendAt) {
        recovery.retryIntervalSeconds = Math.max(recovery.retryIntervalSeconds ?? 0, settings.intervalSeconds);
        recovery.nextAttemptAt = new Date(sendAt).toISOString();
        return observe("waiting_for_retry");
      }
      if (newSession) {
        const attempts = record.sessionRecovery?.episodeCompleted ? 0 : record.sessionRecovery?.attempts ?? 0;
        if (attempts >= 2) return observe("waiting_for_user", "codex_session_recovery_limit");
        record.sessionRecovery = { requestId: randomUUID(), runId: record.runId, state: "requested",
          fromSessionId: record.nativeSessionId, turnId: turn.id, claim, activityAt: activity.updatedAt,
          sourceSessionIds: [...new Set([...(record.sessionRecovery?.sourceSessionIds
            ?? [record.sessionRecovery?.fromSessionId].filter(Boolean)), record.nativeSessionId])],
          attempts: attempts + 1, requestedAt: stamp,
          deadlineAt: Math.min(sendTime + 120000, settings.maxMinutes > 0 ? Date.parse(recovery.startedAt) + settings.maxMinutes * 60000 : Infinity) };
        await observe("waiting_for_session", "codex_session_recovery_pending");
        await notifySessionRecovery(root, record);
        return { state: "waiting_for_session", code: "codex_session_recovery_pending", attempts: recovery.attempts };
      }
      if (fallback) { selectFallback(record, fallback, deps); if (!fallback.repeated) record.revision++; }
      recovery.lastAttempt = { turnId: turn.id, state: "unconfirmed", at: new Date(sendTime).toISOString(), clientUserMessageId: randomUUID() };
      recovery.retryIntervalSeconds = settings.intervalSeconds;
      recovery.nextAttemptAt = new Date(sendTime + settings.intervalSeconds * 1000).toISOString();
      if (replayInPlace) recovery.replayAttempted = true;
      await observe("waiting_for_turn"); // Durable before the native queue command; never repeat an uncertain send.
    } finally { await releaseActivity(); }
    send = { record, generation: codexRecoveryGeneration(record), attempt: clone(recovery.lastAttempt), replayInPlace };
    return { state: "waiting_for_turn", attempts: recovery.attempts };
  });
  if (!send) return result;
  const delivery = await (deps.queueCodexMessage ?? queueCodexRecoveryMessage)(send.record, codexRecoveryReminder(), deps)
    .catch(() => ({ state: "unconfirmed" }));
  return locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId), recovery = record.codexRecovery;
    if (codexRecoveryGeneration(record) !== send.generation || recovery?.runId !== record.runId
      || recovery.lastAttempt?.turnId !== send.attempt.turnId || recovery.lastAttempt?.at !== send.attempt.at
      || recovery.lastAttempt?.state !== "unconfirmed")
      return { state: "waiting_for_user", code: "codex_recovery_superseded" };
    let state = "waiting_for_user", code = "codex_delivery_unconfirmed";
    if (delivery.state === "queued") {
      recovery.lastAttempt.state = "queued"; recovery.lastSentAt = recovery.lastAttempt.at;
      if (delivery.queueId) recovery.lastAttempt.queueId = delivery.queueId;
      if (delivery.receiptProtocol) recovery.lastAttempt.receiptProtocol = delivery.receiptProtocol;
      const activity = await (deps.readActivity ?? readTerminalActivity)(record);
      state = activity?.updatedAt === recovery.activityAt ? "waiting_for_turn" : "waiting_for_user";
      code = state === "waiting_for_turn" ? null : "codex_new_activity";
    } else if (delivery.state === "not_sent") {
      recovery.lastAttempt.state = "not_sent";
      if (send.replayInPlace) recovery.replayAttempted = false;
      state = "waiting_for_retry"; code = delivery.code ?? "codex_queue_unavailable";
    }
    Object.assign(recovery, { state, code, checkedAt: now(deps) });
    await save(root, record, deps, { revision: false });
    return { state, code, attempts: recovery.attempts };
  });
}

export async function readTerminalSessionHandoff(root, input, deps = {}) {
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, input.terminalId);
    const env = deps.env ?? process.env;
    const bound = env.KELIVO_BRIDGE_TERMINAL_ID !== undefined || env.KELIVO_BRIDGE_RUN_ID !== undefined;
    if (bound && (env.KELIVO_BRIDGE_TERMINAL_ID !== record.id || typeof env.KELIVO_BRIDGE_ROOT !== "string"
      || path.resolve(env.KELIVO_BRIDGE_ROOT) !== path.resolve(root) || env.KELIVO_BRIDGE_PROJECT !== record.project
      || env.KELIVO_BRIDGE_RUN_ID !== record.runId || env.KELIVO_BRIDGE_AGENT_ID !== record.agentId
      || env.KELIVO_BRIDGE_CHILD_ID !== record.mcpChildId))
      fail("terminal_identity_unconfirmed", "Read the handoff only from the current native run.");
    if (bound) await currentTerminalRun(record, deps);
    if (!record.nativeSessionId) {
      const session = await nativeSession(record);
      if (!session?.id) fail("terminal_not_ready", "The fresh session is not confirmed yet.");
      record.nativeSessionId = session.id; record.nativeSessionSource = session.source;
    }
    if (record.nativeSessionId === record.sessionRecovery?.fromSessionId || !["starting", "ready", "continued", "failed"].includes(record.sessionRecovery?.state))
      fail("terminal_not_ready", "A fresh session is required for this handoff.");
    const context = await readSessionHandoff(root, record, { ...deps, before: input.before, sourceSessionId: input.sourceSessionId });
    if (!bound) return context;
    record.sessionRecovery.state = "continued";
    record.sessionRecovery.toSessionId = record.nativeSessionId;
    record.sessionRecovery.contextReadAt = now(deps);
    delete record.sessionRecovery.code;
    if (record.codexRecovery) record.codexRecovery.sessionId = record.nativeSessionId;
    await save(root, record, deps);
    await notifySessionRecovery(root, record);
    return context;
  });
}

function settledInactiveCodex(record, deps) {
  if (record.agentType !== "codex" || record.lastError === "termination_unconfirmed"
    || record.sessionRecovery && record.sessionRecovery.state !== "continued") return false;
  if (record.recover && !(record.codexRecovery?.runId === record.runId
    && record.codexRecovery?.sessionId === record.nativeSessionId
    && record.codexRecovery?.state === "unavailable" && record.codexRecovery?.code === "terminal_not_ready")) return false;
  if (record.status === "created") return record.runId == null && record.nativeSessionId == null
    && record.runnerPid == null && record.cliPid == null && record.launchRequestedAt == null && !compactionReloadPending(record);
  // A saved launch can stay unclaimed. A new session still needs its startup deadline.
  if (record.status === "starting") return record.runnerPid == null && record.cliPid == null
    && UUID.test(record.nativeSessionId ?? "") && !compactionReloadPending(record)
    && Number.isFinite(Date.parse(record.launchRequestedAt))
    && canRetryUnclaimedLaunch(record, launchWithoutRunner(record, deps));
  return ["exited", "error"].includes(record.status)
    || record.status === "running" && Number.isInteger(record.runnerPid) && record.runnerPid > 0;
}

function stoppedCodexGeneration(record) {
  return hash([codexRecoveryGeneration(record), record.lastHeartbeatAt, record.autoReceive, ...["runner", "cli"].map(role => {
    const event = record.history.findLast(entry => entry.event === `${role}_started`
      && entry.runId === record.runId && entry[`${role}Pid`] === record[`${role}Pid`]);
    return event?.at ?? null;
  })]);
}

async function skipInactiveCodexDelivery(root, terminal, deps, exited, key, discovery) {
  if (!settledInactiveCodex(terminal, deps)) { exited.delete(key); return false; }
  try {
    const generation = stoppedCodexGeneration(terminal);
    let confirmedExit = exited.get(key) === generation;
    if (!confirmedExit) {
      exited.delete(key);
      const livePids = new Set();
      for (const pid of [terminal.runnerPid, terminal.cliPid]) {
        if (pid == null) continue;
        if (!Number.isInteger(pid) || pid <= 0) return false;
        const alive = await (deps.isAlive ?? isProcessAlive)(pid);
        if (alive !== true && alive !== false) return false;
        if (alive) livePids.add(pid);
      }
      const stalePair = terminal.status === "running" && terminal.recover && terminal.cliPid != null
        && terminal.runnerPid !== terminal.cliPid && UUID.test(terminal.nativeSessionId ?? "")
        && (deps.now ?? Date.now)() - Date.parse(terminal.lastHeartbeatAt) >= RUNNER_HEARTBEAT_TTL_MS;
      if (stalePair && livePids.size < 2) {
        confirmedExit = livePids.size === 0;
      } else if (livePids.size) {
        // Use these known booleans for creation-time verification; a second
        // inconclusive PID probe must not accidentally become proof of exit.
        if ((await observation(terminal, { ...deps, isAlive: pid => livePids.has(pid) })).state !== "exited") return false;
        confirmedExit = true;
      }
    }
    // The enumeration can predate a reopen or runner registration. Only skip this unchanged
    // generation; all sends and first stop observations keep their original locks.
    const current = await readRecordProjection(root, terminal.project, terminal.id, discovery, monitorRecord);
    const same = stoppedCodexGeneration(current) === generation
      && current.autoReceive === terminal.autoReceive && settledInactiveCodex(current, deps);
    if (same && confirmedExit) exited.set(key, generation);
    else exited.delete(key);
    return same;
  } catch { exited.delete(key); return false; }
}

// Alerts are independent of retry and automatic inbox pickup. Only scan the
// tail of a changed owned rollout, and count turns only for a matched stop.
async function alertCodexLimit(root, terminal, deps, cache, key) {
  const time = (deps.now ?? Date.now)(), launch = Date.parse(terminal.launchRequestedAt);
  if (terminal.status !== "running" || terminal.kind === "background" || !UUID.test(terminal.runId ?? "")
    || !UUID.test(terminal.nativeSessionId ?? "") || !Number.isFinite(launch)
    || !(time - Date.parse(terminal.lastHeartbeatAt) < RUNNER_HEARTBEAT_TTL_MS)) return;
  const session = await ownedCodexHandoffSession(terminal, codexDisplayReaders);
  if (!session) return;
  const generation = hash([terminal.runId, terminal.nativeSessionId, session.version]);
  if (cache?.get(key) === generation) return;
  const end = await readCodexRolloutEnd(session);
  // A write can race the clock sample above; let the next poll confirm it.
  if (end?.completedAt > time) return;
  if (end?.limit && end.completedAt >= launch) {
    const metrics = await inspectCodexSessionMetrics(session, { stoppedTurnId: end.id });
    if (["rollout_changed", "turn_in_progress"].includes(metrics.reason)) return;
    const checked = await locked(root, terminal.project, async () => {
      const record = await readRecord(root, terminal.project, terminal.id);
      if (record.agentType !== "codex" || !AGENT.test(record.agentId ?? "") || record.status !== "running"
        || record.runId !== terminal.runId || record.nativeSessionId !== terminal.nativeSessionId
        || (await observation(record, deps, false)).state !== "running") return "changed";
      return notifyCodexLimit(root, record, end, metrics, async () => {
        const activity = await (deps.readActivity ?? readTerminalActivity)(record);
        if (activity?.phase === "working" && !(Date.parse(activity.updatedAt) < end.completedAt)) return false;
        return (await ownedCodexHandoffSession(record))?.version === session.version;
      });
    });
    if (checked === "changed") return;
  }
  cache?.set(key, generation);
}

// A restart can repeat observation or notification, never a stop, launch or
// dispatch. The small registry marker also covers vetoes before journal.claim.
function heldForHandoff(record) {
  const attempt = record.handoffAttempt;
  return attempt && (attempt.runId === record.runId || attempt.targetRunId === record.runId)
    && (attempt.state !== "finished" || attempt.review);
}

function managedLaunchSeal(record, prepared, env) {
  // Run IDs, generated by the host, are bound separately. Only store a digest;
  // never put launch arguments, policy configuration or environment in receipts.
  const environment = Object.keys(env).sort().filter(key => !["KELIVO_BRIDGE_RUN_ID", "KELIVO_BRIDGE_CHILD_ID",
    "WT_SESSION", "WT_PROFILE_ID"].includes(key)).map(key => [key, env[key]]);
  return hash([prepared.executable, environment, process.execPath, serverScript, record.cwd, record.homeDirectory,
    record.project, record.agentId, record.id, record.installationRoot, record.selectedChannelId, record.channelMode,
    record.startup, record.autoCompactTokens, prepared.windowsSandbox]);
}

async function managedHandoffHost(root, source, candidate, deps, signal) {
  const { observeManagedSettings } = await import("./codex-handoff-preferences.mjs");
  const bound = candidate.evidence, { project, terminalId, sessionId, runId } = bound;
  const nextRun = randomUUID(), live = deps.withLiveControl ?? withCodexLiveControl;
  const host = { bound, generation: bound.terminalGeneration };
  const read = () => readRecord(root, project, terminalId);
  const time = deps.now ?? Date.now;
  // A new, empty TUI need not have written a rollout yet. Discover only a
  // unique, newly loaded thread on the descriptor of this exact target run.
  async function bindEmptyTarget(row) {
    const threadId = await live(row, async request => {
      const page = await request("thread/loaded/list", { limit: 2 });
      const [id] = page.data ?? [];
      if (!page.data?.length) return null;
      if (page.partial || page.nextCursor !== null || page.data.length !== 1 || !UUID.test(id)
        || row.previousNativeSessionIds.includes(id)) throw new Error("target_changed");
      const reply = await request("thread/read", { threadId: id, includeTurns: false });
      const thread = reply.thread;
      if (reply.partial || thread?.id !== id || thread.cwd !== source.cwd || !["cli", "vscode"].includes(thread.source)
        || thread.ephemeral || thread.archived || thread.forkedFromId || thread.parentThreadId || thread.turns?.length
        || !(thread.createdAt * 1000 + 999 >= Date.parse(row.launchRequestedAt))) throw new Error("target_changed");
      return thread.status?.type === "idle" && thread.canAcceptDirectInput === true ? id : null;
    }, { signal });
    if (!threadId) return;
    await locked(root, project, async () => {
      const current = await read();
      if (current.nativeSessionId || handoffGeneration(current) !== handoffGeneration(row)) return;
      current.nativeSessionId = threadId;
      current.nativeSessionSource = "owned_live_server";
      await save(root, current, deps, { signal });
    });
  }
  async function waitFor(check) {
    const deadline = performance.now() + (deps.handoffWaitMs ?? 30000);
    do {
      signal.throwIfAborted();
      const row = await read();
      if (await check(row)) return row;
      if (row.status === "error" || row.handoffAttempt?.sessionId !== sessionId) break;
      await delay(150, undefined, { signal });
    } while (performance.now() < deadline);
    throw new Error("handoff_unconfirmed");
  }
  async function observeHandoffLaunch(expected) {
    const seal = source.nativeControl.launchSeal;
    if (!/^[0-9a-f]{64}$/.test(seal ?? "")) throw new Error("launcher_unconfirmed");
    const { settings, resolved } = await live(source, request => observeManagedSettings(source, request, hash), { signal });
    const preferenceArgs = ["--model", settings.model, ...cliPreferenceArgs("codex", settings),
      "-c", `approvals_reviewer=${JSON.stringify(settings.approvalsReviewer)}`];
    const identity = hash([seal, nextRun, preferenceArgs, resolved]);
    const binding = { terminalId, runId, sessionId, cwd: source.cwd, turnId: expected.turnId, observedAt: time() };
    host.plan = { seal, identity, settings, preferenceArgs };
    return { current: { ...binding, source: "owned_live_effective_settings", settings },
      candidate: { identity, cwd: source.cwd, preferenceArgs },
      target: { ...binding, source: "native_resolved_launch_settings", launchIdentity: identity, settings: resolved } };
  }
  const adapters = {
    ...deps, [managedHandoff]: host, signal, withLiveControl: live, journalRoot: "managed",
    submitInitialPrompt: "managed", readbackTargetSession: "managed",
    async withSourceLock(expected, run) {
      const release = await acquireDirectoryLock(path.join(location(root, project), terminalId + ".recovery.lock"), { waitMs: 1500 });
      try {
        signal.throwIfAborted();
        const row = await read();
        if (row.handoffAttempt?.sessionId !== sessionId || row.handoffAttempt.state !== "reserved"
          || !ownsLocalHandoff(row) || row.handoffSettings?.enabled !== true) return;
        return await run();
      } finally { await release(); }
    },
    async observeHandoffLaunch(expected, at) {
      const proof = await (deps.observeHandoffLaunch ?? observeHandoffLaunch)(expected, at);
      const relayed = source.requests.some(row => row.action === "session_handoff_requested" && row.runId === runId);
      const completedTurns = candidate.metrics.turnsConfidence === "verified" ? candidate.metrics.turns : null;
      return { ...proof, firstTurn: { relayed, completedTurns, failureKind: bound.limitStop ? "limit" : null } };
    },
    async stopSource() {
      const sent = await closeTerminalWindow(root, { project, terminalId, expectedRunId: runId, expectedSessionId: sessionId,
        expectedRevision: bound.terminalRevision, requestId: candidate.request.requestId }, adapters);
      if (sent !== true) return false;
      await waitFor(async row => {
        if (row.runId !== runId || !normalCodexExit(row) || row.nativeControl?.state !== "closed") return false;
        for (const pid of [row.runnerPid, row.cliPid, row.nativeControl.tuiPid])
          if (await (deps.isAlive ?? isProcessAlive)(pid) !== false) return false;
        return true;
      });
      return true;
    },
    async startTargetSession({ requestId, launchIdentity }) {
      const launch = await withSessionLifecycle(root, () => locked(root, project, async () => {
        const row = await read();
        if (signal.aborted || !host.exit || handoffGeneration(row) !== host.exit.generation
          || row.handoffAttempt?.state !== "reserved" || row.handoffAttempt.sessionId !== sessionId
          || !ownsLocalHandoff(row) || row.handoffSettings?.enabled !== true || manualStopHeld(row)
          || !deps.observeHandoffLaunch && host.plan?.identity !== launchIdentity) throw new Error("handoff_changed");
        row.previousNativeSessionIds = [...new Set([...(row.previousNativeSessionIds ?? []), sessionId])];
        Object.assign(row.handoffAttempt, { state: "starting", targetRunId: nextRun, launchIdentity });
        if (host.plan) {
          const { model, effort, sandbox, approvalPolicy, approvalsReviewer } = host.plan.settings;
          Object.assign(row, { model, effort, sandbox, approvalPolicy });
          Object.assign(row.handoffAttempt, { approvalsReviewer, launchSeal: host.plan.seal,
            preferenceHash: hash(host.plan.preferenceArgs) });
        }
        for (const key of ["mcpChildId", "nativeControl", "nativeSessionSource", "taskResume", "sessionRecovery", "reopenPickup",
          "initialTask", "compactionChange", "codexRecovery", "codexInbox", "channelSwitch"]) delete row[key];
        Object.assign(row, { runId: nextRun, nativeSessionId: null, candidateSessionId: null, launchTaskId: null,
          activityStoreId: nextRun, nativeControlEnabled: true, nativeTabIdentity: { schemaVersion: 1, runId: nextRun },
          status: "starting", runnerPid: null, cliPid: null, launcherPid: null, lastHeartbeatAt: null, lastError: null,
          windowKey: `bridge-${terminalId}-${nextRun.slice(0, 8)}`, launchRequestedAt: now(deps) });
        row.requests.push({ id: requestId, action: "session_handoff_requested", fingerprint: hash([runId, sessionId, nextRun]), runId: nextRun });
        row.history.push({ event: "launch_requested", at: row.launchRequestedAt, runId: nextRun, windowKey: row.windowKey,
          selectedChannelId: row.selectedChannelId, model: row.model, resumeSessionId: null });
        await save(root, row, deps, { signal });
        return row;
      }));
      signal.throwIfAborted();
      const started = await (deps.launch ?? launchNativeWindow)({ ...launch, root: path.resolve(root) });
      if (!started?.accepted) throw new Error("launch_unconfirmed");
      const target = await waitFor(async row => {
        if (row.runId !== nextRun || row.status !== "running" || !controlledCodexRun(row) || row.cliPid !== row.nativeControl.pid) return false;
        if (!row.nativeSessionId) await bindEmptyTarget(row);
        return UUID.test(row.nativeSessionId ?? "") && !row.previousNativeSessionIds.includes(row.nativeSessionId);
      });
      const pids = [target.runnerPid, target.cliPid, target.nativeControl.tuiPid];
      if (new Set(pids).size !== 3 || !pids.every(pid => Number.isSafeInteger(pid) && pid > 0)
        || !isDeepStrictEqual(target.history.slice(0, launch.history.length), launch.history)
        || target.handoffAttempt?.launchIdentity !== launchIdentity || !ownsLocalHandoff(target) || manualStopHeld(target)
        || target.handoffSettings?.enabled !== true || target.agentId !== source.agentId || target.homeDirectory !== source.homeDirectory
        || target.cwd !== source.cwd || target.selectedChannelId !== source.selectedChannelId || target.channelMode !== source.channelMode
        || !isDeepStrictEqual(target.handoffSettings, source.handoffSettings) || target.autoReceive !== source.autoReceive
        || target.autoCompactTokens !== source.autoCompactTokens || target.createdByAgentId !== source.createdByAgentId
        || host.plan && target.nativeControl.launchSeal !== host.plan.seal) throw new Error("target_changed");
      host.target = { record: target, generation: handoffGeneration(target), launchIdentity };
      return { started: true, terminalId, requestId, sessionId: target.nativeSessionId, nativeControl: target.nativeControl, launchIdentity };
    },
    async applyTargetSettings({ target }) {
      // Preferences are applied at process creation. No mutable second launch
      // or fallback; the live target must independently prove them at submit.
      return target?.runId === nextRun && handoffGeneration(await read()) === host.target.generation;
    },
    async observeHandoffTarget({ target, request }) {
      const { record, launchIdentity } = host.target;
      const { settings } = await observeManagedSettings(record, request, hash);
      return { ...target, launchIdentity, cwd: record.cwd, source: "owned_live_effective_settings", observedAt: time(), settings };
    },
  };
  if (deps.observeHandoffTarget) adapters.observeHandoffTarget = deps.observeHandoffTarget;
  return adapters;
}

async function publishHandoffOutcome(root, record, deps) {
  const attempt = record.handoffAttempt;
  if (attempt?.state !== "finished" || attempt.notified) return;
  const sent = await notifyCodexHandoff(root, record, attempt);
  if (sent === "sent" || sent === "duplicate" || sent === "unaddressed") await locked(root, record.project, async () => {
    const current = await readRecord(root, record.project, record.id);
    if (current.handoffAttempt?.sessionId !== attempt.sessionId) return;
    current.handoffAttempt.notified = true;
    await save(root, current, deps, { revision: false });
  });
}

async function autoHandoffPass(root, terminal, deps, jobs, key, below) {
  const { project, id, nativeSessionId: sessionId } = terminal;
  const read = () => readRecord(root, project, id);
  // An interrupted host cannot leave an unreported reservation forever. A
  // cold monitor may flag it for review but must never restart its operation.
  if (terminal.handoffAttempt?.deadline <= Date.now() && terminal.handoffAttempt.state !== "finished") {
    await withTerminalHandoffLock(root, { project, terminalId: id }, () => locked(root, project, async () => {
      const current = await read(), attempt = current.handoffAttempt;
      if (attempt?.sessionId !== terminal.handoffAttempt.sessionId || attempt.state === "finished") return;
      Object.assign(attempt, { state: "finished", review: true, outcome: "unknown" });
      await save(root, current, deps, { revision: false });
    }));
    await publishHandoffOutcome(root, await read(), deps);
    return true;
  }
  if (terminal.handoffAttempt?.state === "finished" && !terminal.handoffAttempt.notified)
    await publishHandoffOutcome(root, await read(), deps);
  if (heldForHandoff(terminal)) return true;
  if (terminal.status !== "running" || terminal.kind === "background" || !controlledCodexRun(terminal)
    || !UUID.test(sessionId ?? "") || terminal.handoffAttempt?.sessionId === sessionId) return false;
  const record = await read();
  if (record.runId !== terminal.runId || record.nativeSessionId !== sessionId || record.agentType !== "codex"
    || !ownsLocalHandoff(record) || record.handoffSettings?.enabled !== true || heldForHandoff(record)) return false;
  const signal = AbortSignal.timeout(90000);
  // Cache only a negative threshold decision for this exact owned file.
  // Never cache an eligible plan, queue, idle turn or claim observation.
  let version;
  const candidate = await inspectRecordedAutoHandoff(root, record, { ...deps, signal }, async () => {
    const session = await ownedCodexHandoffSession(record);
    if (!session) return {};
    version = hash([record.runId, sessionId, session.version, record.handoffSettings]);
    if (below.get(key) === version) return {};
    return readCodexHandoffMetrics(record, deps, session);
  });
  if (candidate.reason === "below_threshold") below.set(key, version);
  if (!candidate.eligible || signal.aborted) return false;
  const bound = candidate.evidence;
  const reserved = await locked(root, project, async () => {
    const row = await read();
    if (row.handoffAttempt?.sessionId === sessionId || heldForHandoff(row) || handoffGeneration(row) !== bound.terminalGeneration
      || !ownsLocalHandoff(row) || row.handoffSettings?.enabled !== true) return false;
    row.handoffAttempt = { state: "reserved", deadline: Date.now() + 120000, runId: bound.runId, sessionId, claimId: bound.claimId,
      claimAttempt: bound.claimAttempt, claimStartedAt: bound.claimStartedAt };
    await save(root, row, deps, { revision: false, signal });
    return true;
  });
  if (!reserved) return heldForHandoff(await read());
  // Do not stall inbox pickup for unrelated windows while a TUI exits.
  jobs.set(key, runManagedHandoff(root, record, candidate, deps, signal).catch(() => {}).finally(() => jobs.delete(key)));
  return true;
}

async function runManagedHandoff(root, record, candidate, deps, signal) {
  const { project, id, nativeSessionId: sessionId } = record, bound = candidate.evidence;
  let result, host;
  try {
    const adapters = await managedHandoffHost(root, record, candidate, deps, signal);
    host = adapters[managedHandoff];
    const initialPrompt = bound.claimId ? undefined : `CLI Link project=${project}, agentId=${record.agentId}. `
      + `This is a fresh conversation after session ${sessionId}. Check cli_link_get_next_work. `
      + "Read the existing task and handoff before acting. Do not claim or repeat work without confirmation.";
    result = await runTerminalAutoHandoff(root, { enabled: true, candidate, title: record.title, initialPrompt }, adapters);
  } catch { result = { status: "unknown" }; }
  const finished = await locked(root, project, async () => {
    const row = await readRecord(root, project, id), attempt = row.handoffAttempt;
    if (attempt?.sessionId !== sessionId) return null;
    const confirmed = result.status === "confirmed";
    const current = host?.target && handoffGeneration(row) === host.target.generation && controlledCodexRun(row);
    const boundLease = confirmed && current && (!bound.claimId || result.proof === "first_message"
      && await bindDeliveredHandoff(root, bound, row).catch(() => false));
    Object.assign(attempt, { state: "finished", started: !!host?.target, review: !boundLease || result.review?.needsReview !== false,
      outcome: confirmed && result.proof === "first_turn_queued" ? "queued" : result.status });
    await save(root, row, deps, { revision: false });
    return row;
  });
  if (finished) await publishHandoffOutcome(root, finished, deps);
}

export function startCodexInboxMonitor(root, { intervalMs = 3000, ...deps } = {}) {
  let stopped = false, running = false, inFlight = Promise.resolve();
  const exited = new Map();
  const idle = new Map(), observations = new Map();
  const discovery = new Map(), quietApprovals = new Map(), limitAlerts = new Map();
  const handoffs = new Map(), below = new Map();
  const pass = async () => {
    running = true;
    const seen = new Set(), discovered = new Set();
    const deliveryDeps = { ...deps, [idleCodexInboxes]: idle, [recoveryObservations]: observations, [codexInboxWorkflow]: inboxWorkflowRound(root) };
    try {
      const folders = await readdir(path.resolve(root, ".runtime", "terminals"), { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
      for (const folder of folders.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
        for await (const terminal of monitorRecords(root, folder.name, discovery)) {
          if (stopped) break;
          const key = `${terminal.project}:${terminal.id}`;
          discovered.add(key);
          await clearStaleNativeApproval(terminal, deps, quietApprovals).catch(() => {});
          if (terminal.agentType !== "codex") continue;
          if (handoffs.has(key)) continue;
          if (terminal.handoffSettings?.enabled === true && ownsLocalHandoff(terminal) && handoffs.size < 2
            && await autoHandoffPass(root, terminal, deps, handoffs, key, below).catch(() => true)) continue;
          await alertCodexLimit(root, terminal, deps, limitAlerts, key).catch(() => {});
          if (!terminal.recover && !terminal.autoReceive) continue;
          seen.add(key);
          if (await skipInactiveCodexDelivery(root, terminal, deps, exited, key, discovery)) { idle.delete(key); continue; }
          const identity = { project: terminal.project, terminalId: terminal.id };
          if (terminal.recover) {
            const current = terminal.codexRecovery ? await readRecord(root, terminal.project, terminal.id).catch(() => null) : null;
            await deliverCodexRecovery(root, identity, deliveryDeps, current).catch(() => {});
          }
          if (terminal.autoReceive) await deliverCodexInbox(root, identity, deliveryDeps).catch(() => {});
        }
      }
    } catch { /* The next local pass can retry discovery; sending receipts stay durable. */ }
    finally {
      if (stopped) for (const cache of [exited, idle, observations, discovery, quietApprovals, limitAlerts]) cache.clear();
      else {
        for (const cache of [exited, idle, observations]) for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
        for (const cache of [discovery, quietApprovals, limitAlerts, below]) for (const key of cache.keys()) if (!discovered.has(key)) cache.delete(key);
      }
      running = false;
    }
  };
  const tick = () => {
    if (!stopped && !running) inFlight = pass();
    return inFlight;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return { tick, close() {
    stopped = true;
    for (const cache of [exited, idle, observations, discovery, quietApprovals, limitAlerts]) cache.clear();
    clearInterval(timer); below.clear();
    return inFlight.then(() => Promise.all(handoffs.values()));
  } };
}

async function ownedSessions(record, deps) {
  if (record.agentType === "antigravity") return [];
  if (record.agentType === "codex") return listCodexSessions(record);
  const ids = [...new Set([record.nativeSessionId, ...(record.previousNativeSessionIds ?? [])].filter(Boolean))];
  return (await Promise.all(ids.map(async id => ({ ...await inspectClaudeSession({ ...sessionOptions(record, deps), sessionId: id }), id }))))
    .filter(session => ["shared", "archived"].includes(session.state));
}

async function ownedSession(record, id, deps) {
  match(id, UUID, "session ID");
  const session = (await ownedSessions(record, deps)).find(session => session.id === id);
  if (!session) fail("session_unavailable", "This conversation does not belong to this CLI window.");
  return session;
}

async function sessionStorageDirectory(record) {
  return realpath(record.agentType === "codex" ? record.homeDirectory : path.join(record.homeDirectory, "projects"))
    .catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
}

async function sameSessionStorage(record, affected) {
  if (record.agentType !== affected.agentType || record.nativeSessionId !== affected.sessionId || affected.storageDirectory === null) return false;
  const directory = await sessionStorageDirectory(record);
  return directory !== null && !path.relative(affected.storageDirectory, directory);
}

// Internal catalog source: preserve native identity and all registered copies.
// HTTP projections must not expose native file paths or terminal credentials.
export async function terminalSessionSources(root, deps = {}, agentType = null) {
  const folders = await readdir(path.resolve(root, ".runtime", "terminals"), { withFileTypes: true })
    .catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const entries = [], sources = [];
  for (const folder of folders.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
    for (const record of await records(root, folder.name)) {
      if (agentType && record.agentType !== agentType) continue;
      const source = { id: `${record.project}:${record.id}`, client: record.agentType, available: true };
      try {
        const observed = await observation(record, deps);
        for (const session of await ownedSessions(record, deps)) entries.push({ agentType: record.agentType, session,
          terminal: { id: record.id, agentId: record.agentId, project: record.project, title: record.title, cwd: record.cwd, revision: record.revision,
            state: observed.state, current: record.nativeSessionId === session.id } });
      } catch { source.available = false; source.code = "session_unavailable"; }
      sources.push(source);
    }
  }
  return { entries, sources };
}

export async function listTerminalSessions(root, { project, terminalId, sessionId, before }, deps = {}) {
  const record = await readRecord(root, project, terminalId);
  if (sessionId) return { sessionId, ...await readSessionPreview(await ownedSession(record, sessionId, deps), record.agentType, before) };
  const sessions = await ownedSessions(record, deps);
  return { terminalId, project, canManage: ["idle", "exited"].includes((await observation(record, deps)).state),
    sessions: sessions.map(session => ({ id: session.id, title: session.title ?? record.title, state: session.state,
      version: session.version, bytes: session.bytes, updatedAt: session.updatedAt, current: session.id === record.nativeSessionId })) };
}

function deletedCurrentReceipt(record) {
  return record.runId && record.nativeSessionId && record.requests?.findLast(request => request.action === "session_deleted" &&
    request.runId === record.runId && request.nativeSessionId === record.nativeSessionId);
}

async function matchesDeletionStorage(record, receipt) {
  const directory = receipt?.sessionStorageDirectory && await sessionStorageDirectory(record);
  return !!directory && !path.relative(receipt.sessionStorageDirectory, directory);
}

function removedWindowResult(input, terminal, duplicate) {
  return { terminal, action: input.action === "remove_window" ? "window_removed" : "session_deleted",
    windowRemoved: true, duplicate: Boolean(duplicate) };
}

export function windowUsedByWork(record, state) {
  const neededByTask = state.tasks.some(task => !["completed", "cancelled"].includes(task.status) &&
    (task.targetAgentId === record.agentId || task.assignedAgentId === record.agentId || task.execution?.agentId === record.agentId ||
      task.replyToAgentId === record.agentId || task.run?.terminalId === record.id));
  return neededByTask || state.messages.some(message => message.toAgentId === record.agentId && !message.ackedAt);
}

const windowInUse = (root, record) => withProjectLock(root, record.project, async state => windowUsedByWork(record, state), { skipCommit: () => true });

// Called under the lifecycle and terminal locks. Keep the workflow lock through
// the unlink so work cannot be assigned between the check and removal.
async function removeWindowRecord(root, record, input, fingerprint, { keep, duplicate } = {}) {
  const terminal = { id: record.id, project: record.project, agentType: record.agentType,
    revision: record.revision, nativeSessionId: record.nativeSessionId ?? null, status: "exited" };
  const base = path.join(location(root, record.project), record.id);
  return withProjectLock(root, record.project, async state => {
    if (windowUsedByWork(record, state)) {
      if (keep) return keep();
      fail("window_in_use", "Complete or cancel linked tasks and acknowledge pending messages first.");
    }
    await atomicWrite(base + ".deleted", JSON.stringify({ requestId: input.requestId, fingerprint, terminal }) + "\n");
    await unlink(base + ".json");
    return removedWindowResult(input, terminal, duplicate);
  }, { skipCommit: () => true });
}

// A shared Claude session can be open in another registered window.
async function assertNoRunningCopies(root, record, deps, affected) {
  for (const other of (await listTerminals(root, null, deps, { client: record.agentType, sessionIds: [affected.sessionId], projection: "recovery" })).terminals) {
    if (other.id === record.id && other.project === record.project || other.agentType !== record.agentType || other.nativeSessionId !== affected.sessionId
      || ["idle", "exited"].includes(other.observation.state)) continue;
    const check = async () => {
      const copy = await readRecord(root, other.project, other.id);
      if (await sameSessionStorage(copy, affected) && !["idle", "exited"].includes((await observation(copy, deps)).state))
        fail("terminal_busy", "Close every copy of this conversation first.");
    };
    if (other.project === record.project) await check(); else await locked(root, other.project, check);
  }
}

// Shared CC history can have several stopped, registered copies. The lifecycle
// lock keeps them stopped while their guards are closed, taking one project
// lock at a time. A retry also finishes this step after a crash.
async function disableRecoveryElsewhere(root, deps, affected, reason, { project, terminalId, requestId }) {
  for (const other of (await listTerminals(root, null, deps, { client: affected.agentType, sessionIds: [affected.sessionId], projection: "recovery" })).terminals) {
    if (other.agentType !== affected.agentType || other.nativeSessionId !== affected.sessionId
      || !other.recover || other.id === terminalId && other.project === project) continue;
    await locked(root, other.project, async () => {
      const record = await readRecord(root, other.project, other.id);
      if (!record.recover || !await sameSessionStorage(record, affected)) return;
      record.recover = false;
      record.history.push({ event: "recovery_disabled", at: now(deps), nativeSessionId: affected.sessionId, reason });
      await save(root, record, deps);
    });
  }
  return locked(root, project, async () => {
    const record = await readRecord(root, project, terminalId);
    const receipt = record.requests.find(request => request.id === requestId);
    if (!receipt) fail("session_conflict", "The conversation changed. Refresh before trying again.");
    if (receipt.recoveryClosed !== true) {
      receipt.recoveryClosed = true;
      await save(root, record, deps, { revision: false });
    }
    return record;
  });
}

// Freeze the card's other targets before the first native write. A retry must
// never authorize newly discovered or replaced history. Hash the full parent
// ID rather than appending to an already maximum-length external request ID.
function deletionTargets(input, sessions) {
  return sessions.filter(item => item.id !== input.sessionId).map(({ id, version }) => ({
    sessionId: id, expectedSessionVersion: version, requestId: `del:${hash([input.requestId, id])}`,
  }));
}

// A deleted Claude ID may already be absent from previousNativeSessionIds.
// Check the exact receipt target, not just the remaining ownership list.
const inspectReceiptSession = (record, sessionId, deps) => record.agentType === "codex"
  ? inspectCodexSession(record, sessionId)
  : inspectClaudeSession({ ...sessionOptions(record, deps), sessionId });

// Both primary and child operations run under the same lifecycle and terminal
// locks. Persist a pending receipt before touching native history in either case.
async function changeOwnedSession(root, record, deps, input, fingerprint, previous, onPrepare = () => {}) {
  const { sessionId } = input;
  let session, affected, windowSessions;
  if (previous) {
    // A prepared operation may have changed native history before its final
    // receipt was saved. Only the same stopped run and physical store may
    // reconcile it; a missing/redirected store is not deletion evidence.
    const storageDirectory = await sessionStorageDirectory(record);
    if (previous.runId !== record.runId || !storageDirectory || !previous.sessionStorageDirectory
      || path.relative(previous.sessionStorageDirectory, storageDirectory))
      fail("session_conflict", "The conversation storage changed. Refresh before trying again.");
    affected = { sessionId, agentType: record.agentType, storageDirectory };
    session = await inspectReceiptSession(record, sessionId, deps);
  } else {
    match(sessionId, UUID, "session ID");
    const sessions = await ownedSessions(record, deps);
    session = sessions.find(item => item.id === sessionId);
    if (!session) fail("session_unavailable", "This conversation does not belong to this CLI window.");
    if (input.deleteWindow) windowSessions = deletionTargets(input, sessions);
    const sourceDirectory = await realpath(session.sourceDirectory ?? path.dirname(session.file));
    affected = { sessionId, agentType: record.agentType,
      storageDirectory: record.agentType === "codex" ? sourceDirectory : path.dirname(sourceDirectory) };
  }
  await assertNoRunningCopies(root, record, deps, affected);
  const desired = input.action === "delete" ? "missing" : input.action === "archive" ? "archived" : record.agentType === "codex" ? "saved" : "shared";
  let request = previous;
  if (session.state !== desired) {
    if (!["saved", "shared", "archived"].includes(session.state)) fail("session_unavailable", "This conversation does not belong to this CLI window.");
    if (!input.expectedSessionVersion || session.version !== input.expectedSessionVersion) fail("session_conflict", "The conversation changed. Refresh before trying again.");
    if (!request) {
      onPrepare();
      request = { id: input.requestId, fingerprint, action: "session_pending", runId: record.runId,
        nativeSessionId: sessionId, sessionStorageDirectory: affected.storageDirectory, ...(windowSessions && { windowSessions }) };
      record.requests.push(request);
      record.lastUsedAt = now(deps);
      // Persist the exact authorized target before native effects. Keep the
      // window revision so only this original request can finish its receipt.
      await save(root, record, deps, { revision: false });
    }
    if (record.agentType === "codex") await manageCodexSession(record, { sessionId, action: input.action, expectedVersion: input.expectedSessionVersion }, deps);
    else await (input.action === "delete" ? deleteClaudeSession : manageClaudeSession)({ ...sessionOptions(record, deps), sessionId,
      cliStopped: true, action: input.action, expectedVersion: input.expectedSessionVersion });
  }
  if (!request) onPrepare();
  const action = input.action === "delete" ? "session_deleted" : input.action === "archive" ? "session_archived" : "session_restored";
  if (request) request.action = action;
  else record.requests.push({ id: input.requestId, fingerprint, action, runId: record.runId, nativeSessionId: sessionId,
    sessionStorageDirectory: affected.storageDirectory });
  record.history.push({ event: action, at: now(deps), nativeSessionId: sessionId });
  // Guard preference belongs to the exact current chat. Managing an older
  // saved chat must not turn off the current one; restoring never rearms it.
  if (input.action !== "restore" && record.nativeSessionId === sessionId) record.recover = false;
  if (input.action === "delete") {
    record.previousNativeSessionIds = (record.previousNativeSessionIds ?? []).filter(id => id !== sessionId);
    // Retain the deleted current ID as a tombstone: Open asks for an explicit
    // new conversation and cannot silently select some other saved history.
    if (record.nativeSessionId === sessionId) record.attentionReason = "native_session_missing";
  }
  record.lastUsedAt = now(deps);
  await save(root, record, deps);
  return { record, action, affected };
}

// Each child finishes its cross-window recovery work outside the terminal lock.
// The lifecycle lock spans the whole loop. Never re-enter either directory lock.
async function finishWindowDeletion(root, input, fingerprint, deps, duplicate) {
  for (;;) {
    const step = await locked(root, input.project, async () => {
      const record = await readRecord(root, input.project, input.terminalId);
      const request = previousRequest(record, input.requestId, fingerprint);
      const retained = () => ({ record, action: request.action, duplicate, windowKeptReason: request.windowKeptReason ?? "kept" });
      // A replay must not change the decision after mail or work clears.
      if (request.windowRemoved === false) return retained();
      const keep = async reason => {
        request.windowRemoved = false;
        request.windowKeptReason = reason;
        await save(root, record, deps, { revision: false });
        return retained();
      };
      if (!request.recoveryClosed) return keep("recovery_open");
      if (request.runId !== record.runId || record.kind === "background" ||
          (input.deleteWindow && record.nativeSessionId !== request.nativeSessionId)) return keep("record_changed");
      if (!await matchesDeletionStorage(record, request)) return keep("storage_changed");
      if (!["idle", "exited"].includes((await observation(record, deps)).state)) return keep("process_unconfirmed");

      // Each completed native operation advances the revision once. Preparation
      // and guard closure do not. Reject unrelated edits even on a later retry.
      const targets = input.deleteWindow ? request.windowSessions ?? [] : [];
      const receipts = new Map(record.requests.map(entry => [entry.id, entry]));
      const target = targets.find(item => !receipts.get(item.requestId)?.recoveryClosed);
      const child = target && receipts.get(target.requestId);
      const completed = targets.filter(item => receipts.get(item.requestId)?.action === "session_deleted").length;
      if (record.revision !== input.expectedRevision + 1 + completed) return keep("record_changed");
      try {
        if (!target) {
          if ((await ownedSessions(record, deps)).length) return keep(input.deleteWindow ? "history_changed" : "owned_sessions");
          const proof = deletedCurrentReceipt(record);
          if (record.nativeSessionId === request.nativeSessionId && !proof) return keep("record_changed");
          if (proof && !proof.recoveryClosed) return keep("recovery_open");
          if (proof && !await matchesDeletionStorage(record, proof)) return keep("storage_changed");
          return removeWindowRecord(root, record, input, fingerprint, { keep: () => keep("window_in_use"), duplicate });
        }
        const childFingerprint = hash({ fingerprint, target });
        if (child && child.fingerprint !== childFingerprint) return keep("record_changed");
        if (child?.action === "session_deleted") {
          // The native deletion was saved but disabling a shared copy was interrupted.
          if ((await inspectReceiptSession(record, target.sessionId, deps)).state !== "missing") return keep("history_changed");
          return { requestId: target.requestId, affected: { sessionId: target.sessionId, agentType: record.agentType,
            storageDirectory: child.sessionStorageDirectory } };
        }
        // Mail arriving after an interrupted unlink must not prevent closing
        // recovery on the already deleted copy. Never start another delete.
        if (await windowInUse(root, record) && (!child || (await inspectReceiptSession(record, target.sessionId, deps)).state !== "missing"))
          return keep("window_in_use");
        const { affected } = await changeOwnedSession(root, record, deps, { ...target, action: "delete" }, childFingerprint, child);
        return { requestId: target.requestId, affected };
      } catch (error) {
        // The current conversation is already gone. A definite safety refusal
        // keeps the card actionable; uncertain native or I/O effects must retry.
        if (error.code === "terminal_busy") return keep("copy_in_use");
        if (["invalid_session", "session_conflict", "session_unavailable"].includes(error.code)) return keep("history_changed");
        throw error;
      }
    });
    if (!step.affected) return step;
    await disableRecoveryElsewhere(root, deps, step.affected, "session_deleted", { ...input, requestId: step.requestId });
  }
}

export async function manageTerminalSession(root, input, deps = {}) {
  match(input.requestId, REQUEST, "request ID");
  if (!["archive", "restore", "delete", "remove_window"].includes(input.action)) fail("invalid_request", "Invalid conversation action.");
  const removeWindow = input.action === "remove_window";
  if (removeWindow && [input.sessionId, input.confirmSessionId, input.expectedSessionVersion].some(value => value !== undefined))
    fail("invalid_request", "Window removal does not take a conversation target.");
  if (input.action === "delete" && (!UUID.test(input.sessionId ?? "") || input.confirmSessionId !== input.sessionId)) fail("delete_confirmation_required", "Confirm the exact conversation to delete.");
  if (input.removeEmptyWindow !== undefined && (input.action !== "delete" || input.removeEmptyWindow !== true)) fail("invalid_request", "Invalid window removal.");
  // The panel's Delete permanently asks for the window to go with its conversations.
  if (input.deleteWindow !== undefined && (input.action !== "delete" || input.deleteWindow !== true)) fail("invalid_request", "Invalid window removal.");
  const deleteWindow = input.deleteWindow === true;
  if (deleteWindow && input.removeEmptyWindow) fail("invalid_request", "Choose one window deletion scope.");
  const removeEmptyWindow = input.removeEmptyWindow === true || deleteWindow;
  const fingerprint = removeWindow ? windowRemovalFingerprint(input.terminalId, input.expectedRevision)
    : hash({ action: "session", terminalId: input.terminalId, expectedRevision: input.expectedRevision,
    operation: input.action, expectedSessionVersion: input.expectedSessionVersion, ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.removeEmptyWindow ? { removeEmptyWindow: true } : {}), ...(deleteWindow ? { deleteWindow: true } : {}) });
  // Until the original receipt is read, a retry may already have changed native
  // history. Only a new request rejected before preparation is known not applied.
  let effectsPossible = true;
  return withSessionLifecycle(root, async () => {
    const response = await locked(root, input.project, async () => {
      let record;
      try { record = await readRecord(root, input.project, input.terminalId); }
      catch (error) {
        if (error.code !== "terminal_not_found" || !(removeEmptyWindow || removeWindow)) throw error;
        const receiptFile = path.join(location(root, input.project), input.terminalId + ".deleted");
        const receipt = await readFile(receiptFile, "utf8").then(JSON.parse, err => { if (err.code !== "ENOENT") throw err; });
        if (receipt?.requestId !== input.requestId) throw error;
        if (receipt.fingerprint !== fingerprint) fail("request_conflict", "This request ID was already used with different settings.");
        return removedWindowResult(input, receipt.terminal, true);
      }
      const previous = previousRequest(record, input.requestId, fingerprint);
      effectsPossible = Boolean(previous);
      if (previous && previous.action !== "session_pending") {
        let affected;
        if (previous.nativeSessionId && previous.recoveryClosed !== true && input.action !== "restore") {
          const session = await inspectReceiptSession(record, previous.nativeSessionId, deps);
          if (input.action === "delete" ? session.state === "missing" : session.state === "archived")
            affected = { sessionId: previous.nativeSessionId, agentType: record.agentType,
              storageDirectory: previous.sessionStorageDirectory ?? await sessionStorageDirectory(record) };
        }
        return { record, action: previous.action, duplicate: true, affected };
      }
      expectRevision(record, input.expectedRevision);
      if (deleteWindow && (record.kind === "background" || !["codex", "claude"].includes(record.agentType) || input.sessionId !== record.nativeSessionId))
        fail("session_conflict", "Confirm the current conversation before deleting the window.");
      const observed = await observation(record, deps);
      if (!["idle", "exited"].includes(observed.state)) fail("terminal_busy", "Close this CLI window before managing its conversation.");
      if (removeWindow) {
        const current = record.nativeSessionId && ["claude", "codex"].includes(record.agentType)
          ? await sessionInfo(record, deps, { includeTitles: false }) : null;
        if (["saved", "shared", "archived"].includes(current?.state))
          fail("window_has_session", "This window has a saved conversation. Use Delete permanently instead.");
        if (!canRemoveWindow(record, observed, current)) fail("session_unavailable", "Window removal is unavailable.");
        const removed = await removeWindowRecord(root, record, input, fingerprint);
        effectsPossible = true;
        return removed;
      }
      const sessionId = previous?.nativeSessionId ?? input.sessionId ?? record.nativeSessionId;
      // A previous panel may have deleted the session before it hid the empty card.
      const earlierDelete = removeEmptyWindow && !previous && !input.expectedSessionVersion &&
        sessionId === record.nativeSessionId && deletedCurrentReceipt(record);
      if (earlierDelete?.recoveryClosed && (await sessionInfo(record, deps)).state === "missing") {
        if (!await matchesDeletionStorage(record, earlierDelete))
          fail("session_conflict", "The conversation storage changed. Refresh before trying again.");
        // A tombstone needs a fresh decision and receipt, not a second native delete.
        record.requests.push({ id: input.requestId, fingerprint, action: "session_deleted", runId: record.runId,
          nativeSessionId: sessionId, sessionStorageDirectory: earlierDelete.sessionStorageDirectory, recoveryClosed: true,
          ...(deleteWindow && { windowSessions: deletionTargets(input, await ownedSessions(record, deps)) }) });
        effectsPossible = true;
        await save(root, record, deps);
        return { record, action: "session_deleted" };
      }
      return changeOwnedSession(root, record, deps, { ...input, sessionId }, fingerprint, previous, () => { effectsPossible = true; });
    });
    if (response.affected && input.action !== "restore") {
      response.record = await disableRecoveryElsewhere(root, deps, response.affected,
        input.action === "archive" ? "session_archived" : "session_deleted",
        { project: input.project, terminalId: input.terminalId, requestId: input.requestId });
    }
    if (removeEmptyWindow && !response.windowRemoved)
      return finishWindowDeletion(root, input, fingerprint, deps, response.duplicate);
    return response;
  }).then(saved => saved.windowRemoved ? saved : result(root, saved.record, deps, saved.action, saved.duplicate,
    saved.windowKeptReason ? { windowKeptReason: saved.windowKeptReason } : {})).catch(error => {
    error.sessionOperationNotApplied = !effectsPossible;
    throw error;
  });
}

function mcpConfig(root, project, agentId, terminalId, launch = null) {
  return { command: process.execPath, args: [serverScript], env: {
    KELIVO_BRIDGE_ROOT: path.resolve(root), KELIVO_BRIDGE_PROJECT: project,
    ...(agentId ? { KELIVO_BRIDGE_AGENT_ID: agentId } : {}),
    ...(terminalId ? { KELIVO_BRIDGE_TERMINAL_ID: terminalId } : {}),
    // Every owned window binds claims to its exact start. Inbox delivery remains opt-in.
    ...(launch?.runId ? { KELIVO_BRIDGE_RUN_ID: launch.runId } : {}),
    ...(launch?.mcpChildId ? { KELIVO_BRIDGE_CHILD_ID: launch.mcpChildId } : {}),
    ...(launch?.autoReceive && launch.runId ? { KELIVO_BRIDGE_AUTO_RECEIVE: "1" } : {}),
  } };
}

// A running Codex CLI keeps its MCP executable in its launch arguments.
// Its own shell can use a newer local helper with the same launch binding.
export async function codexShellMcpConfig(root, project, terminalId, env) {
  if (!path.isAbsolute(root ?? "") || !PROJECT.test(project ?? "") || !UUID.test(terminalId ?? "")
    || !UUID.test(env.KELIVO_BRIDGE_RUN_ID ?? "") || !path.isAbsolute(env.CODEX_HOME ?? ""))
    throw new Error("native_tool_stale_run");
  const record = await readRecord(root, project, terminalId);
  if (record.id !== terminalId || record.project !== project || record.agentType !== "codex"
    || record.runId !== env.KELIVO_BRIDGE_RUN_ID || record.mcpChildId !== env.KELIVO_BRIDGE_CHILD_ID
    || !path.isAbsolute(record.homeDirectory ?? "")
    || path.relative(record.homeDirectory, env.CODEX_HOME) !== "") throw new Error("native_tool_stale_run");
  await currentTerminalRun(record, {});
  return mcpConfig(root, project, record.agentId, record.id, { runId: record.runId, mcpChildId: record.mcpChildId });
}

async function currentTerminalRun(record, deps) {
  const isAlive = deps.isAlive ?? isProcessAlive;
  if (record.status !== "running" || !Number.isInteger(record.runnerPid) || record.runnerPid <= 0
    || !Number.isInteger(record.cliPid) || record.cliPid <= 0
    || !await isAlive(record.runnerPid) || !await isAlive(record.cliPid)) {
    fail("terminal_execution_unconfirmed", "Confirm this native terminal's runner and CLI are running before reporting work.");
  }
  if ((await reusedTerminalProcesses(record, [["runner", true], ["cli", true]], deps)).length)
    fail("terminal_execution_unconfirmed", "This native terminal's recorded process no longer belongs to its launch.");
  return { terminalId: record.id, runId: record.runId, agentId: record.agentId, agentType: record.agentType,
    runnerPid: record.runnerPid, workerPid: record.cliPid };
}

async function currentTerminalTaskRun(record, deps) {
  const run = await currentTerminalRun(record, deps);
  if (record.sessionRecovery && record.sessionRecovery.state !== "continued")
    fail("recovery_context_required", "Read cli_link_read_session_handoff before continuing the existing task in this fresh chat.");
  return run;
}

// Hold the native launch lock before the workflow lock, just like native claims
// and reports. A controller may continue a blocked attempt only in this exact run.
export async function withTerminalContinuationLock(root, task, deps = {}, operation = value => value) {
  if (!["blocked", "in_progress"].includes(task.status) || task.execution?.runtime !== "external"
    || !UUID.test(task.run?.terminalId ?? "") || !UUID.test(task.run?.runId ?? "")) return operation(null);
  return locked(root, task.project, async () => {
    if (task.status === "in_progress") return operation(null);
    let record;
    try { record = await readRecord(root, task.project, task.run.terminalId); }
    catch (error) { if (error.code !== "terminal_not_found") throw error; return operation(null); }
    if (record.runId !== task.run.runId || record.agentId !== task.assignedAgentId
      || record.agentType !== task.execution.agentType
      || record.runnerPid !== task.run.runnerPid || record.cliPid !== task.run.workerPid) return operation(null);
    let current;
    try { current = await currentTerminalTaskRun(record, deps); }
    catch (error) {
      if (!["terminal_execution_unconfirmed", "recovery_context_required"].includes(error.code)) throw error;
      return operation(null);
    }
    return operation(current);
  });
}

async function withTerminalTaskRun(root, input, deps, operation, readRun = currentTerminalTaskRun) {
  const { env = process.env } = deps;
  const terminalId = env.KELIVO_BRIDGE_TERMINAL_ID;
  const runId = env.KELIVO_BRIDGE_RUN_ID;
  // An existing Desktop or independently connected client has no native launch lease.
  if (terminalId === undefined && runId === undefined) return operation(null);
  if (!UUID.test(terminalId ?? "") || !UUID.test(runId ?? "")
    || !PROJECT.test(env.KELIVO_BRIDGE_PROJECT ?? "") || !AGENT.test(env.KELIVO_BRIDGE_AGENT_ID ?? "")
    || typeof env.KELIVO_BRIDGE_ROOT !== "string" || !path.isAbsolute(env.KELIVO_BRIDGE_ROOT)
    || path.resolve(env.KELIVO_BRIDGE_ROOT) !== path.resolve(root)
    || input.project !== env.KELIVO_BRIDGE_PROJECT || input.agentId !== env.KELIVO_BRIDGE_AGENT_ID) {
    fail("terminal_identity_unconfirmed", "The request does not match this native terminal launch.");
  }
  // Keep the launch stable until the workflow write is committed. Terminal operations already
  // take these locks in this order when updating the window's agent registration.
  return locked(root, input.project, async () => {
    const record = await readRecord(root, input.project, terminalId);
    if (record.runId !== runId || record.mcpChildId !== env.KELIVO_BRIDGE_CHILD_ID
      || record.agentId !== input.agentId || !["codex", "claude", "antigravity"].includes(record.agentType)) {
      fail("terminal_identity_unconfirmed", "This native terminal launch is no longer current.");
    }
    // A stale MCP process can retain this run's environment after its runner or
    // CLI exits. A live, reused PID cannot authorize a claim or result write,
    // even while the old heartbeat is still recent.
    return operation(await readRun(record, deps), record);
  });
}

export async function sendTerminalMessage(root, input, deps = {}) {
  // Questions may precede a claim or report a recovery-context problem. Verify
  // the same live launch, without treating a message as task continuation.
  const message = await withTerminalTaskRun(root, { project: input.project, agentId: input.fromAgentId }, deps,
    () => sendMessage(root, input), currentTerminalRun);
  if (!message.toAgentId?.startsWith("agy-app-") && !extractWindowUuid(message.toAgentId)) return message;
  const deliveryHint = await import("./antigravity-app.mjs").then(app => app.appWakeHint(root, message)).catch(() => null);
  return deliveryHint ? { ...message, deliveryHint } : message;
}

export function claimTerminalTask(root, input, deps = {}) {
  return withTerminalTaskRun(root, input, deps, terminalRun => claimTask(root, input, { terminalRun, processObservationDeps: deps }));
}

export function saveTerminalTaskCheckpoint(root, input, deps = {}) {
  return withTerminalTaskRun(root, input, deps, terminalRun => saveTaskCheckpoint(root, input, { terminalRun }));
}

export function receiveTerminalTaskInstructions(root, input, deps = {}) {
  return withTerminalTaskRun(root, input, deps, terminalRun => receiveTaskInstructions(root, input, { terminalRun }));
}

export function acknowledgeTerminalMessage(root, input, deps = {}) {
  // Mail can precede a task. Hold the launch lock from session selection
  // through the inbox write so a replacement cannot inherit a stale ACK.
  return withTerminalTaskRun(root, input, deps, (_, record) => acknowledgeMessage(root, record
    ? { ...input, targetSessionId: record.nativeSessionId ?? record.candidateSessionId ?? null }
    : input), currentTerminalRun);
}

export function updateTerminalTask(root, input, deps = {}) {
  const env = deps.env ?? process.env;
  const bound = env.KELIVO_BRIDGE_TERMINAL_ID !== undefined || env.KELIVO_BRIDGE_RUN_ID !== undefined;
  const request = bound ? { ...input, agentId: input.agentId ?? env.KELIVO_BRIDGE_AGENT_ID } : input;
  return withTerminalTaskRun(root, request, deps, terminalRun => updateTask(root,
    terminalRun ? { ...request, sender: request.sender ?? terminalRun.agentType } : request, { terminalRun }));
}

export async function terminalConnectionInfo(root, { project, agentType }, deps = {}) {
  match(project, PROJECT, "project");
  if (!["codex", "claude", "desktop", "antigravity"].includes(agentType)) fail("invalid_request", "Choose Codex CLI, Claude Code, Codex Desktop, or Antigravity.");
  const config = mcpConfig(root, project);
  if (agentType === "antigravity") {
    config.env.CLI_LINK_CLIENT = "antigravity";
    const connectScript = path.resolve(directory, "../scripts/connect-antigravity-app.mjs");
    const openTaskScript = path.resolve(directory, "../scripts/open-antigravity-app-task.mjs");
    const resolvedRoot = path.resolve(root);
    const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
    const appConnectCommand = `& ${quote(process.execPath)} ${quote(connectScript)} connect --root ${quote(resolvedRoot)} --project ${quote(project)} --auto-receive on --auto-wake on`;
    const context = `CLI Link project=${project}. Register a unique agentId, agentType=antigravity, runtime=external. Read cli_link_get_task before claiming. Check cli_link_get_handoff for prior or unclear execution. Report via cli_link_update_task, sender=antigravity. Keep this identity on resume. For Antigravity App automatic mail/task notices and idle wakeup, run connect-antigravity-app.mjs inside that App chat; standalone CLI or unbound chats stay manual.`;
    return { project, agentType, configs: { antigravityJson: JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: config } }, null, 2) }, context,
      appConnectCommand, scripts: { connectApp: connectScript, openAppTask: openTaskScript },
      instructions: [
        "Merge this server entry into ~/.gemini/config/mcp_config.json (global) or <workspace>/.agents/mcp_config.json. Preserve other MCP servers and authentication settings.",
        "Reload MCP using Antigravity's MCP manager. The same standard configuration can be used by App and CLI, but conversation identities must remain distinct.",
        `To bind an existing Antigravity App chat for automatic in-turn notices and idle wakeup (via the App Sidecar), run inside that App chat: ${appConnectCommand}`,
        `To open and auto-bind a new Antigravity App chat for a pending CLI Link task without UI automation, create the task first and run: node ${JSON.stringify(openTaskScript)} ${JSON.stringify(resolvedRoot)} <request.json> (use --help for options).`,
        context,
      ] };
  }
  const codexToml = [`[mcp_servers.${MCP_SERVER_NAME}]`, `command = ${JSON.stringify(config.command)}`,
    `args = ${JSON.stringify(config.args)}`, `[mcp_servers.${MCP_SERVER_NAME}.env]`,
    ...Object.entries(config.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`)].join("\n") + "\n";
  const runtime = agentType === "desktop" ? "desktop" : "external";
  const type = agentType === "claude" ? "claude" : "codex";
  const context = `CLI Link project=${project}. Register a unique agentId, agentType=${type}, runtime=${runtime}. Read cli_link_get_task before claiming. Check cli_link_get_handoff for prior or unclear execution. Preserve the workspace, checkpoint and attempt on resume. Report via cli_link_update_task. Registration leaves native windows under their own control.`;
  return { project, agentType, configs: { codexToml, claudeJson: JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: config } }, null, 2) }, context,
    instructions: [
      "Add the public MCP configuration to this client's own configuration, then reload it using the client's supported method or resume the same saved conversation.",
      context,
      "An already loaded CLI Link MCP needs only the registration and task instructions. Desktop navigation, native session resume, and attaching a live terminal are different operations.",
    ] };
}

const profileGuid = (value) => {
  const id = typeof value === "string" && value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;
  return typeof id === "string" && UUID.test(id) ? `{${id.toLowerCase()}}` : null;
};

export async function readWindowsTerminalDefaultProfile({ settingsPath, localAppData = process.env.LOCALAPPDATA } = {}) {
  const files = settingsPath ? [settingsPath] : localAppData ? [
    path.join(localAppData, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"),
    path.join(localAppData, "Microsoft", "Windows Terminal", "settings.json"),
  ] : [];
  for (const filename of files) {
    try {
      // Windows Terminal accepts JSONC. Preserve quoted strings while removing comments and trailing commas.
      const content = (await readFile(filename, "utf8")).replace(/^\uFEFF/, "")
        .replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (token) => token.startsWith('"') ? token : " ")
        .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (token, closing) => closing ?? token);
      const settings = JSON.parse(content);
      const direct = profileGuid(settings?.defaultProfile);
      if (direct) return direct;
      const profiles = Array.isArray(settings?.profiles) ? settings.profiles : settings?.profiles?.list;
      const matching = typeof settings?.defaultProfile === "string" && Array.isArray(profiles)
        ? profiles.filter((profile) => profile?.name === settings.defaultProfile && profileGuid(profile.guid)) : [];
      return matching.length === 1 ? profileGuid(matching[0].guid) : null;
    } catch (error) {
      if (error.code === "ENOENT") continue;
      return null; // Appearance settings must not block an otherwise valid WT launch.
    }
  }
  return null;
}

export function nativeWindowCommand(record, { terminalExecutable = findExecutable("wt.exe"), nodeExecutable = process.execPath, profileId } = {}) {
  if (!terminalExecutable) fail("terminal_host_missing", "Windows Terminal is not installed or cannot be found.");
  const args = ["--window", terminalWindowTarget(record), "new-tab",
    ...(profileGuid(profileId) ? ["--profile", profileGuid(profileId)] : []), "--reloadEnvironment",
    "--title", nativeTabStartingTitle(record) ?? terminalDisplayTitle(record),
    nativeTabStartingTitle(record) ? "--useApplicationTitle" : "--suppressApplicationTitle", nodeExecutable, runnerScript,
    "--root", record.root, "--project", record.project, "--terminal-id", record.id, "--run-id", record.runId];
  // WT splits semicolons even inside a quoted argv value. Its documented \; escape
  // keeps friendly titles (and installation paths) from becoming new commands.
  return { command: terminalExecutable, args: args.map((value) => typeof value === "string" ? value.replaceAll(";", "\\;") : value) };
}

export async function launchNativeWindow(record, deps = {}) {
  if (process.platform !== "win32") return { accepted: false, knownNotLaunched: true, code: "unsupported_platform" };
  let command;
  try {
    const profileId = await readWindowsTerminalDefaultProfile({ settingsPath: deps.terminalSettingsPath });
    command = nativeWindowCommand(record, { ...deps, profileId });
  } catch (error) { return { accepted: false, knownNotLaunched: true, code: error.code ?? "terminal_host_missing" }; }
  return new Promise((resolve) => {
    let child;
    try { child = (deps.spawn ?? spawn)(command.command, command.args, { windowsHide: false, stdio: "ignore" }); }
    catch { resolve({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }); return; }
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ...value, pid: child.pid }); } };
    const timer = setTimeout(() => { child.unref(); finish({ accepted: false, code: "launch_unconfirmed" }); }, 10000);
    child.once("error", () => finish({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }));
    child.once("exit", (code) => finish(code === 0 ? { accepted: true } : { accepted: false, code: "launch_unconfirmed" }));
  });
}

export function nativeWindowFocusCommand(record, { powershellExecutable = findExecutable("powershell.exe") } = {}) {
  const startingTitle = nativeTabStartingTitle(record);
  if (isGroupedTerminalWindow(record) && !startingTitle) fail(NATIVE_TAB_FOCUS_UNAVAILABLE, "Select the grouped Windows Terminal tab manually; its exact native identity is unavailable.");
  const started = UUID.test(record.runId ?? "") && Number.isInteger(record.runnerPid) && record.runnerPid > 0
    ? (record.history ?? []).findLast(entry => entry.event === "runner_started" && entry.runId === record.runId && entry.runnerPid === record.runnerPid)
    : null;
  const launchedAt = Date.parse(record.launchRequestedAt), recordedAt = Date.parse(started?.at);
  if (!powershellExecutable || !Number.isFinite(launchedAt) || !Number.isFinite(recordedAt) || recordedAt < launchedAt)
    fail("focus_unavailable", "This native window does not have a confirmed runner identity.");
  return { command: powershellExecutable, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", focusScript,
    "-RunnerProcessId", String(record.runnerPid), "-LaunchRequestedAt", new Date(launchedAt).toISOString(), "-RunnerRecordedAt", new Date(recordedAt).toISOString(),
    ...(startingTitle ? ["-StartingTitle", startingTitle] : [])] };
}

export async function focusNativeWindow(record, deps = {}) {
  const startingTitle = nativeTabStartingTitle(record);
  if (isGroupedTerminalWindow(record) && !startingTitle) return { accepted: false, focused: false, code: NATIVE_TAB_FOCUS_UNAVAILABLE };
  if ((deps.platform ?? process.platform) !== "win32") return { accepted: false, code: "focus_unavailable" };
  let command;
  try { command = nativeWindowFocusCommand(record, deps); }
  catch { return { accepted: false, code: "focus_unavailable" }; }
  try {
    // Resolve the live console owner. A successful tab receipt additionally proves
    // this run's original content marker and keyboard focus inside that host.
    const { stdout } = await (deps.execFile ?? execFileAsync)(command.command, command.args,
      { windowsHide: true, encoding: "utf8", timeout: 10000, maxBuffer: 4096 });
    const reply = JSON.parse(stdout.trim());
    if (startingTitle && reply?.shown === true && reply.focused === true && reply.code === "tab_focused" && reply.startingTitle === startingTitle)
      return { accepted: true, focused: true, code: null };
    if (!startingTitle && reply?.shown === true && reply.code === "window_shown") return { accepted: true, focused: false, code: null };
    const code = reply?.shown === false && ["focus_unavailable", "process_identity_unconfirmed", "focus_target_changed", "foreground_denied", NATIVE_TAB_FOCUS_UNAVAILABLE].includes(reply.code)
      ? reply.code : "focus_unconfirmed";
    return { accepted: false, focused: false, code };
  } catch {
    return { accepted: false, focused: false, code: "focus_unconfirmed" };
  }
}

async function nativeSession(record) {
  if (record.agentType === "antigravity") return discoverAntigravitySession(record);
  let base = path.join(record.homeDirectory, record.agentType === "codex" ? "sessions" : "projects");
  const files = [];
  const claudeId = record.agentType === "claude" ? record.nativeSessionId ?? record.candidateSessionId : null;
  if (claudeId && !(await lstat(base).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error)))) {
    const backup = base + ".bridge-backup";
    const info = await lstat(backup).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    // A failed final junction can be retried by the runner. Never resurrect a session deleted from existing shared history.
    if (info?.isDirectory() && !info.isSymbolicLink()) base = backup;
  }
  const walk = async (folder, depth = 0) => {
    if (depth > 4 || (claudeId && files.length)) return;
    const entries = await readdir(folder, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(folder, entry.name), depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")
        && (!claudeId || entry.name === claudeId + ".jsonl")) files.push(path.join(folder, entry.name));
      if (claudeId && files.length) return;
    }
  };
  await walk(base);
  if (record.agentType === "claude") {
    const id = record.nativeSessionId ?? record.candidateSessionId;
    if (id && files.some((file) => path.basename(file) === `${id}.jsonl`) && (await stat(files.find((file) => path.basename(file) === `${id}.jsonl`))).size > 0) return { id, source: "owned_session_file" };
    return record.nativeSessionId ? { missing: true } : null;
  }
  const identities = new Set();
  for (const file of files) {
    const handle = await open(file, "r");
    try {
      // Read only the first metadata line, never a buffered chunk of the conversation after it.
      const bytes = Buffer.alloc(65536);
      let length = 0;
      let complete = false;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, 1, length);
        if (!bytesRead) break;
        if (bytes[length] === 10) { complete = true; break; }
        length++;
      }
      if (!complete) continue;
      const header = JSON.parse(bytes.subarray(0, length).toString("utf8"));
      if (header.type === "session_meta" && UUID.test(header.payload?.id ?? "") && !(record.previousNativeSessionIds ?? []).includes(header.payload.id)) identities.add(header.payload.id);
    } catch { /* Incomplete headers are retried on the next heartbeat; no session bodies are read. */ }
    finally { await handle.close(); }
  }
  if (record.nativeSessionId) return identities.has(record.nativeSessionId)
    ? { id: record.nativeSessionId, source: "owned_session_meta" } : { missing: true, otherIds: [...identities] };
  return identities.size === 1 ? { id: [...identities][0], source: "owned_session_meta" }
    : identities.size > 1 ? { ambiguous: true, otherIds: [...identities] } : null;
}

async function runnerUpdate(root, identity, deps, change, revision = true) {
  return locked(root, identity.project, async () => {
    const record = await readRecord(root, identity.project, identity.terminalId);
    if (record.runId !== identity.runId) fail("run_changed", "This terminal launch is no longer current.");
    await change(record);
    await save(root, record, deps, { revision });
    return record;
  });
}

const LEASE_PHASES = new Set(["terminal_record", "task_read", "task_resume", "worker_record", "title_update"]);
async function leaseStep(phase, operation) {
  try { return await operation(); }
  catch (error) {
    // Only an enum crosses the runner boundary. The inner operation is more
    // specific than the surrounding terminal-record transaction.
    if (error && typeof error === "object" && !LEASE_PHASES.has(error.leasePhase)) error.leasePhase = phase;
    throw error;
  }
}

export async function refreshTerminalPresence(root, identity, deps = {}) {
  const folder = location(root, identity.project);
  const receiptFile = path.join(folder, ".agent-heartbeats.json");
  let current;
  try {
    // Recheck small window records only after the workflow lock is acquired.
    // Never hold the terminal lock while waiting: guards/hooks keep progressing.
    const result = await heartbeatTerminalAgents(root, identity.project, async () => {
      const files = await readdir(folder);
      // An unreadable retired peer is not evidence of life and must not prevent
      // the current healthy runner from publishing its own observation.
      const selected = files.filter(file => file.endsWith(".json") && UUID.test(file.slice(0, -5)));
      const observations = []; let caller;
      // This fresh control read cannot use a display cache. Bound the file burst
      // and release each window's requests/history before reading the next batch.
      const presenceFields = ["id", "runId", "agentId", "agentType", "status", "runnerPid", "cliPid", "lastHeartbeatAt", "lastError"];
      for (let offset = 0; offset < selected.length; offset += 4) {
        const windows = (await Promise.all(selected.slice(offset, offset + 4).map(async file => {
          const window = await readRecord(root, identity.project, file.slice(0, -5)).catch(() => null);
          return window && Object.fromEntries(presenceFields.map(key => [key, window[key]]));
        }))).filter(Boolean);
        for (const window of windows) {
          if (window.id === current.id) caller = window;
          const age = (deps.now ?? Date.now)() - Date.parse(window.lastHeartbeatAt);
          if (!UUID.test(window.runId ?? "") || !["codex", "claude", "antigravity"].includes(window.agentType)
            || window.agentId !== `terminal-${window.agentType}-${window.id}`
            || window.status !== "running" || !(age >= 0 && age < 45000)
            || (await observation(window, deps, false)).state !== "running") continue;
          observations.push({ terminalId: window.id, runId: window.runId, agentId: window.agentId, agentType: window.agentType,
            observedAt: Date.parse(window.lastHeartbeatAt), checkedAt: (deps.now ?? Date.now)() });
        }
      }
      // A new launch or exit may occur while earlier batches are being read.
      const latestCaller = await readRecord(root, identity.project, current.id);
      if (caller?.runId !== identity.runId || caller.runnerPid !== current.runnerPid
        || latestCaller.runId !== identity.runId || latestCaller.runnerPid !== current.runnerPid || latestCaller.agentId !== current.agentId)
        fail("run_changed", "This terminal launch is no longer current.");
      const callerAge = (deps.now ?? Date.now)() - Date.parse(latestCaller.lastHeartbeatAt);
      if (latestCaller.status !== "running" || !(callerAge >= 0 && callerAge < 45000)
        || (await observation(latestCaller, deps, false)).state !== "running") return [];
      return observations.some(entry => entry.terminalId === current.id) ? observations : [];
    }, {
      now: deps.now, waitMs: deps.presenceWaitMs ?? 0,
      // Reuse the existing workflow lock before loading its large history.
      // A busy project can wait until the runner's next normal heartbeat.
      readCommitted: async () => {
        const record = await readRecord(root, identity.project, identity.terminalId);
        current = Object.fromEntries(["id", "runId", "agentId", "runnerPid"].map(key => [key, record[key]]));
        if (current.runId !== identity.runId || current.runnerPid !== (deps.pid ?? process.pid))
          fail("run_changed", "This terminal launch is no longer current.");
        let receipt;
        try { receipt = JSON.parse(await readFile(receiptFile, "utf8")); }
        catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
        const covered = receipt?.schemaVersion === 1 && Array.isArray(receipt.agents) && receipt.agents.find(entry => entry.terminalId === current.id
          && entry.runId === current.runId && entry.agentId === current.agentId);
        const age = (deps.now ?? Date.now)() - Date.parse(covered?.lastSeenAt);
        if (age >= 0 && age < AGENT_REFRESH_INTERVAL_MS) return { agents: [covered], updated: false };
      },
      // Save only after a successful commit, before releasing that same lock.
      // Failed publication may cost another read, never a false success receipt.
      recordCommitted: result => atomicWrite(receiptFile, JSON.stringify({ schemaVersion: 1, agents: result.agents }) + "\n"),
    });
    return result.agents.find(agent => agent.agentId === current.agentId) ?? null;
  } catch (error) { if (error.code === "LOCK_BUSY") return null; throw error; }
}

export function nativeCliCommand(record, prepared, { platform = process.platform } = {}) {
  // Codex has no channel contract, so an opt-in never reaches its server configuration.
  // Claude's documented asyncRewake hooks deliver the inbox without the experimental
  // channel/account gate. Keep the old MCP channel adapter for existing opted-in runs.
  const autoReceive = false;
  const bridge = mcpConfig(record.root, record.project, record.agentId, record.id,
    { autoReceive, runId: record.runId, mcpChildId: record.mcpChildId });
  const model = record.model ?? prepared.channel.model;
  if (record.agentType === "antigravity") return antigravityCommand({ ...record, model }, prepared.executable,
    record.taskResume ? resumeTaskPrompt(record) : record.launchTaskId ? launchTaskPrompt(record) : null,
    { gateway: Boolean(prepared.settings?.nativeGateway), account: prepared.settings?.authMethod === "oauth-personal" });
  if (record.agentType === "codex") {
    const args = record.nativeSessionId ? ["resume", record.nativeSessionId] : [];
    args.push("--cd", record.cwd, "-c", `mcp_servers.${MCP_SERVER_NAME}.command=${JSON.stringify(bridge.command)}`,
      "-c", `mcp_servers.${MCP_SERVER_NAME}.args=${JSON.stringify(bridge.args)}`,
      // Task pickup and reporting must be available before the first model turn.
      "-c", `mcp_servers.${MCP_SERVER_NAME}.required=true`);
    for (const [key, value] of Object.entries(bridge.env)) args.push("-c", `mcp_servers.${MCP_SERVER_NAME}.env.${key}=${JSON.stringify(value)}`);
    if (model) args.push("--model", model);
    if (record.fullAccess !== undefined && !record.sandbox && !record.approvalPolicy) args.push("--sandbox", record.fullAccess ? "danger-full-access" : "workspace-write",
      "--ask-for-approval", record.fullAccess ? "never" : "on-request");
    args.push(...cliPreferenceArgs(record.agentType, record));
    if (record.handoffAttempt?.approvalsReviewer && record.handoffAttempt.targetRunId === record.runId)
      args.push("-c", `approvals_reviewer=${JSON.stringify(record.handoffAttempt.approvalsReviewer)}`);
    const readOnly = record.sandbox === "read-only"
      || !record.sandbox && record.fullAccess === undefined && prepared.sandboxMode === "read-only";
    if (platform === "win32" && readOnly && !prepared.windowsSandbox
      && !(record.startup?.mode === "saved" && record.startup.useWindowsSandbox)) {
      args.push("-c", 'windows.sandbox="unelevated"');
    }
    if (record.sandbox === "read-only" && !record.nativeControlEnabled) {
      args.push("-c", 'sandbox_mode="read-only"');
      if (record.approvalPolicy) args.push("-c", `approval_policy=${JSON.stringify(record.approvalPolicy)}`);
    }
    // The runner owns the common window name and hook-driven activity marker;
    // a competing native title would replace it with a directory/thread name.
    if (nativeTabStartingTitle(record)) args.push("-c", "tui.terminal_title=[]");
    if (record.autoCompactTokens != null) args.push("-c", `model_auto_compact_token_limit=${record.autoCompactTokens}`);
    if (["starting", "ready"].includes(record.sessionRecovery?.state)) {
      if (!ownsLocalHandoff(record)) fail("external_handoff", "Check the external handoff before continuing.");
      args.push(sessionRecoveryPrompt(record));
    } else if (record.taskResume) args.push(resumeTaskPrompt(record));
    else if (record.launchTaskId) args.push(launchTaskPrompt(record));
    return { command: prepared.executable, args };
  }
  const args = record.nativeSessionId ? ["--resume", record.nativeSessionId] : ["--session-id", record.candidateSessionId];
  if (record.titleSource !== "default") args.push("--name", terminalDisplayTitle(record));
  args.push("--mcp-config", JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: bridge } }));
  if (!record.externalSessionAdoption) args.push("--strict-mcp-config");
  args.push("--allow-dangerously-skip-permissions");
  if (record.fullAccess !== undefined && !record.permissionMode) args.push("--permission-mode", record.fullAccess ? "bypassPermissions" : "default");
  args.push(...cliPreferenceArgs(record.agentType, record));
  const adapterSettings = neonClaudeSettings(prepared.modelAdapter);
  if (adapterSettings) args.push("--settings", JSON.stringify(adapterSettings));
  if (record.agentType === "claude" && record.autoCompactTokens != null) args.push("--autocompact", String(record.autoCompactTokens));
  if (model) args.push("--model", model);
  if (record.taskResume) args.push(resumeTaskPrompt(record));
  else if (record.launchTaskId) args.push(launchTaskPrompt(record));
  return { command: prepared.executable, args };
}

export function runNativeCli({ command, args, cwd, env, onSpawn, onExit, signal: abortSignal }, { spawn: spawnProcess = spawn, platform = process.platform, terminationTimeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) { reject(new TerminalServiceError("launch_cancelled", "The CLI launch was cancelled before starting.")); return; }
    const child = spawnProcess(command, args, { cwd, env, stdio: "inherit", windowsHide: false });
    const hasExited = () => child.exitCode !== null || child.signalCode !== null;
    let spawnRecorded = Promise.resolve();
    let termination;
    const terminate = () => termination ??= (async () => {
      if (!hasExited()) await new Promise(done => {
        const finish = () => { clearTimeout(deadline); child.off("exit", finish); done(); };
        const deadline = setTimeout(finish, terminationTimeoutMs);
        child.once("exit", finish);
        try {
          if (platform === "win32") {
            const killer = spawnProcess("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
            killer.once("error", () => {});
          } else child.kill("SIGKILL");
        } catch { finish(); }
      });
      if (!hasExited()) fail("termination_unconfirmed", "The owned CLI process exit could not be confirmed.");
    })();
    const abort = () => { terminate().catch(reject); };
    const cleanup = () => abortSignal?.removeEventListener("abort", abort);
    abortSignal?.addEventListener("abort", abort, { once: true });
    child.once("error", error => { cleanup(); reject(error); });
    child.once("spawn", () => {
      spawnRecorded = Promise.resolve().then(() => onSpawn(child.pid)).catch(async error => {
        // A failed lease write must not leave an unregistered interactive worker running.
        // The child may have exited while its asynchronous lease write was pending.
        await terminate();
        const failure = new TerminalServiceError("lease_failed", "The terminal process exited after its worker lease could not be recorded.");
        // Preserve only known categories, never raw filesystem/provider errors.
        failure.causeCode = ["LOCK_BUSY", "WORKFLOW_COMMITTED", "run_changed", "codex_session_recovery_changed", "terminal_task_resume_changed", "EACCES", "EPERM", "ENOSPC"].includes(error?.code)
          ? error.code : "lease_write_failed";
        if (LEASE_PHASES.has(error?.leasePhase)) failure.leasePhase = error.leasePhase;
        throw failure;
      });
      spawnRecorded.catch(reject);
      if (abortSignal?.aborted) abort();
    });
    child.once("exit", (exitCode, signal) => {
      cleanup();
      Promise.resolve().then(() => onExit?.()).catch(() => {}).then(() => spawnRecorded)
        .then(() => resolve({ exitCode, signal }), reject);
    });
  });
}

// A runner keeps its run and claim through an in-place restart. Give each
// replacement its own MCP identity before the old worker PID can be replaced.
// The first child and older windows use the run ID alone.
function prepareReplacementChild(record) {
  record.cliPid = null;
  record.status = "starting";
  record.mcpChildId = randomUUID();
}

export async function runOwnedTerminal(root, identity, deps = {}) {
  const pid = deps.pid ?? process.pid;
  let record;
  let timer;
  let recoveryTimer;
  let heartbeatInFlight = Promise.resolve();
  let heartbeatChecking = false;
  let recoveryInFlight = Promise.resolve();
  let recoveryChecking = false;
  let recoveryWatch, recoveryWatchedSession, recoveryEventPending = false, recoveryClosed = false;
  let cliController, restarting = null, childEnded = true;
  let initialActivityRelease;
  let registered = false;
  let failureCode = null;
  let diagnostics;
  let liveControl;
  let lastDisplayTitle;
  let titleActivity;
  const heartbeatNow = deps.heartbeatNow ?? (() => performance.now());
  let lastAgentHeartbeatAt, agentRefreshInterval = AGENT_REFRESH_INTERVAL_MS;
  const syncNativeTitle = (current, session) => {
    if (titleActivity) { void titleActivity.update(current, session, { reassertIdle: true }); return; }
    const title = nativeTabTitleSequence(current, session);
    if (!title || title === lastDisplayTitle) return;
    (deps.writeNativeTitle ?? (value => { if (process.stdout.isTTY) process.stdout.write(value); }))(title);
    lastDisplayTitle = title;
  };
  try {
    record = await runnerUpdate(root, identity, deps, (value) => {
      if (value.runnerPid || !["starting", "launch_unknown"].includes(value.status)) fail("run_already_claimed", "This launch already has a runner.");
      value.runnerPid = pid; value.status = "starting"; value.lastHeartbeatAt = now(deps);
      value.runnerCapabilities = value.agentType === "codex" ? ["fresh_session", "live_compaction", "initial_task"] : [];
      value.history.push({ event: "runner_started", runId: value.runId, at: now(deps), runnerPid: pid });
    });
    if (record.launchTaskId) await validateLaunchTask(root, record, record.launchTaskId, deps);
    await verifyFirstAdoptedLaunch(record, deps);
    const launchSession = await sessionInfo(record, deps);
    syncNativeTitle(record, launchSession);
    const preferences = resolvedPreferences(record, await readNativePreferences(record, launchSession));
    record = { ...record, ...Object.fromEntries(preferenceFields.map(field => [field, preferences[field]])) };
    const liveCodex = record.agentType === "codex" && !isMagpieChannelId(record.selectedChannelId);
    const liveRoute = liveCodex || record.agentType === "claude" && !isMagpieChannelId(record.selectedChannelId);
    const replayRoute = record.agentType === "codex" ? await (deps.replayConnection ?? replayChannelConnection)(root, { channelId: record.selectedChannelId }) : null;
    const initialOutboundRedaction = await channelOutboundRedaction(root, { channelId: record.selectedChannelId, agentType: record.agentType });
    const connectRoute = async ({ channel, baseUrl, privateHeaderNames, proxyEnv }) => {
        if (replayRoute && ![replayRoute.upstream, replayRoute.baseUrl].includes(baseUrl)) fail("replay_channel_changed", "The configured compatibility upstream changed. Update the provider route before starting this window.");
        const upstream = liveCodex ? replayRoute?.upstream ?? baseUrl : replayRoute?.baseUrl ?? baseUrl;
        const modelAdapter = neonTransport(record.agentType, channel, record.model ?? channel.model);
        if (!record.channelDiagnostics && !liveRoute && !modelAdapter && record.agentType !== "antigravity") return upstream;
        let routeKey = null, routePromise;
        diagnostics = await (deps.startDiagnostics ?? startChannelDiagnostics)({ root, project: record.project, terminalId: record.id,
          client: record.agentType === "claude" ? "claude" : record.agentType === "antigravity" ? "antigravity-cli" : "codex-cli",
          protocol: record.agentType === "claude" ? "messages" : record.agentType === "antigravity" ? channel.protocol : "responses", privateHeaderNames, proxyEnv,
          nativeModel: record.model ?? channel.model, outboundRedaction: initialOutboundRedaction,
          runId: record.runId, channel, upstream, dynamicRoute: liveRoute, context: async () => {
            const current = await readRecord(root, record.project, record.id);
            if (current.runId !== identity.runId) fail("run_changed", "This window launch is no longer current.");
            // A next-launch selection cannot change the upstream of a fixed gateway.
            const currentOutboundRedaction = await channelOutboundRedaction(root, {
              channelId: liveRoute ? current.selectedChannelId : channel.id, agentType: record.agentType });
            let route;
            if (liveRoute) {
              const switched = current.channelSwitch?.runId === identity.runId ? current.channelSwitch : null;
              const key = JSON.stringify([current.selectedChannelId, switched?.requestedAt ?? null, currentOutboundRedaction]);
              if (key !== routeKey || isCcsRouteChannelId(current.selectedChannelId)) {
                routeKey = key;
                routePromise = (async () => {
                  if (record.agentType === "claude") {
                    const selected = await (deps.claudeLiveChannel ?? claudeLiveChannel)({ channelId: current.selectedChannelId,
                      baseEnv: deps.baseEnv ?? process.env, databasePath: deps.databasePath, homeDirectory: current.homeDirectory });
                    return { upstream: selected.baseUrl, headers: selected.headers, channel: selected.channel, outboundRedaction: currentOutboundRedaction, proxyEnv: selected.proxyEnv };
                  }
                  const replay = await (deps.replayConnection ?? replayChannelConnection)(root, { channelId: current.selectedChannelId });
                  const selected = await (deps.codexLiveChannel ?? codexLiveChannel)({ channelId: current.selectedChannelId,
                    baseEnv: deps.baseEnv ?? process.env, databasePath: deps.databasePath, upstream: replay?.upstream });
                  if (replay && ![replay.upstream, replay.baseUrl].includes(selected.baseUrl)) fail("replay_channel_changed", "The configured compatibility upstream changed.");
                  return { upstream: replay?.upstream ?? selected.baseUrl, authorization: selected.authorization,
                    channel: selected.channel, replayCompatibility: Boolean(replay || switched), outboundRedaction: currentOutboundRedaction, proxyEnv: selected.proxyEnv };
                })();
              }
              try { route = await routePromise; } catch (error) { if (routeKey === key) routeKey = null; throw error; }
            }
            const claim = current.channelDiagnostics ? await windowClaim(root, current, deps) : null;
            const linkedActivity = record.agentType === "claude" && isCcsRouteChannelId(current.selectedChannelId)
              ? await Promise.resolve().then(() => (deps.readActivity ?? readTerminalActivity)(current)).catch(() => null) : null;
            return { ...(route ? { route } : { outboundRedaction: currentOutboundRedaction }), capture: current.channelDiagnostics === true,
              title: current.title, nativeEventId: linkedActivity?.nativeEventId,
              sessionId: current.nativeSessionId ?? linkedActivity?.sessionId, taskId: claim?.id, attempt: claim?.attempts,
              taskAssociation: claim === undefined ? "unavailable" : claim === null ? "none" : "claimed" };
          } });
        return diagnostics.baseUrl;
      };
    const prepared = await (deps.prepareChannel ?? prepareCliChannel)({ agentType: record.agentType, channelId: record.selectedChannelId,
      ...terminalChannelPaths(record), baseEnv: deps.baseEnv ?? process.env,
      model: record.model, ...(record.effort ? { effort: record.effort } : {}), adapterConnection: connectRoute,
      ...(liveRoute || record.channelDiagnostics || replayRoute ? { routeConnection: connectRoute }
        : record.agentType === "antigravity" ? { redactionConnection: connectRoute } : {}),
    });
    if (record.channelDiagnostics && !diagnostics) fail("diagnostics_start_failed", "The window's diagnostic service did not start.");
    const startupReceipt = record.agentType === "antigravity"
      ? await prepareAntigravityTerminal(record, mcpConfig(root, record.project, record.agentId, record.id, { runId: record.runId }), prepared.settings)
      : await (deps.prepareStartup ?? prepareCliStartup)(record, deps);
    const preparedPreferences = await readNativePreferences(record, await sessionInfo(record, deps));
    record = await runnerUpdate(root, identity, deps, (value) => {
      for (const field of preferenceFields) {
        value[field] = preferences[field];
        (value.preferenceOverrides ??= {})[field] = preparedPreferences[field]?.value ?? null;
      }
      value.recordedChannel = channelSnapshot(prepared.channel);
      value.selectedChannelProtocol = prepared.channel.protocol;
      if (liveRoute && diagnostics) value.runnerCapabilities = [...new Set([...(value.runnerCapabilities ?? []), "live_channel"])];
      value.recordedModel = value.model ?? prepared.channel.model ?? null;
      // Claude's inherited environment wins over --autocompact. Do not advertise
      // a control that would save an override without changing the running value.
      if (value.agentType === "antigravity" || value.agentType === "claude" && !prepared.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW)
        value.runnerCapabilities = [...new Set([...(value.runnerCapabilities ?? []), "live_compaction"])];
      value.modelSource = value.model ? "override" : prepared.channel.model ? "saved_channel" : "cli_default";
      value.history.push({ event: "channel_prepared", runId: value.runId, at: now(deps), channel: clone(value.recordedChannel),
        model: value.recordedModel, modelSource: value.modelSource });
      value.history.push({ event: "startup_prepared", runId: value.runId, at: now(deps), ...startupReceipt });
    });
    if (record.agentType === "claude") {
      // This runner owns the new launch, and no CLI has been spawned yet.
      const history = await migrateClaudeHistory({ homeDirectory: record.homeDirectory,
        userHomeDirectory: (deps.baseEnv ?? process.env).USERPROFILE || os.homedir(), cliStopped: true });
      await installClaudeStopHook({ homeDirectory: record.homeDirectory,
        userConfigDirectory: path.dirname(history.sharedProjectsDirectory),
        fallbackConfigDirectory: path.join(record.installationRoot, "addons", "claude-stop-hook") });
    }
    await (deps.installHooks ?? installTerminalHooks)({ ...record, root });
    // The new home exists after preparation; watch it before the child can
    // publish its first hook, including on the very first window launch.
    if (["codex", "claude"].includes(record.agentType) && nativeTabStartingTitle(record)
      && (deps.writeNativeTitle || process.stdout.isTTY))
      titleActivity = startTerminalTitleActivity(record, { writeTitle: (value, force) => {
        if (!force && value === lastDisplayTitle) return;
        (deps.writeNativeTitle ?? (title => process.stdout.write(title)))(value); lastDisplayTitle = value;
      } });
    // Hook hashes must be trusted before starting the owned app-server. At
    // this prelaunch step only, use the metadata helper; running readers and
    // queues still require the exact live control server, with no fallback.
    await (deps.trustApprovalHooks ?? trustCodexApprovalHooks)({ ...record, root, nativeControlEnabled: false }, {
      ...deps, baseEnv: prepared.env, resolveExecutable: async () => ({ path: prepared.executable }),
    });
    const registeringAt = heartbeatNow();
    await (deps.registerAgent ?? registerAgent)(root, { project: record.project, agentId: record.agentId,
      agentType: record.agentType, runtime: "external", displayName: terminalDisplayTitle(record, launchSession), capabilities: ["implement", "review"],
      model: record.recordedModel, channel: record.recordedChannel,
      status: "available", quality: "unknown", note: "User-operated native terminal. Channel and model are requested settings, not provider attestations." });
    registered = true;
    lastAgentHeartbeatAt = registeringAt;
    if (record.launchTaskId) await validateLaunchTask(root, record, record.launchTaskId, deps);
    (deps.announce ?? ((value) => console.log(value)))(`CLI Link project: ${record.project}\nCLI Link agent: ${record.agentId}\nTerminal: Windows Terminal · ${record.agentType}\nChannel: ${prepared.channel.name}\nRequested model: ${record.recordedModel ?? "CLI default"}\n${record.launchTaskId ? `Startup task: ${record.launchTaskId}. Waiting for the CLI to claim it.` : "CLI Link MCP is configured. This window waits for your input."}\n`);
    const heartbeat = async () => {
      const observed = await readRecord(root, identity.project, identity.terminalId);
      if (observed.runId !== identity.runId) fail("run_changed", "This terminal launch is no longer current.");
      let session, info;
      if (observed.agentType === "codex" && observed.nativeSessionId) {
        // The catalog already verifies the exact owned home, metadata source and
        // session. Reuse this round's inspection for preferences, not another
        // byte-at-a-time discovery of the same known session.
        info = await sessionInfo(observed, deps);
        if ((observed.previousNativeSessionIds ?? []).includes(observed.nativeSessionId)) info = { state: "unavailable" };
        if (info.state === "saved" && info.id === observed.nativeSessionId)
          session = { id: info.id, source: "owned_session_meta" };
        else info = { state: info.state };
      } else session = await nativeSession(observed).catch(() => null);
      const current = { ...observed, nativeSessionId: session?.id ?? observed.nativeSessionId };
      info ??= await sessionInfo(current, deps);
      const native = await readNativePreferences(current, info);
      const selected = resolvedPreferences(observed, native);
      const preferencesChanged = preferenceFields.some(field => selected[field] !== (observed[field] ?? null));
      record = await runnerUpdate(root, identity, deps, (value) => {
        // A hook can adopt a new session while inspection is in flight. Its
        // identity and preferences win; the next heartbeat observes it afresh.
        if (observed.agentType === "codex" && (value.nativeSessionId !== observed.nativeSessionId
          || session?.id && (value.previousNativeSessionIds ?? []).includes(session.id)))
          fail("native_session_changed", "This CLI conversation changed during its heartbeat.");
        value.lastHeartbeatAt = now(deps);
        if (session?.id && !(value.previousNativeSessionIds ?? []).includes(session.id)) {
          value.nativeSessionId = session.id; value.nativeSessionSource = session.source;
        }
        if (value.nativeControl?.state === "ready" && value.nativeControl.runId === value.runId && value.nativeSessionId)
          value.controlledNativeSessionIds = [...new Set([...(value.controlledNativeSessionIds ?? []), value.nativeSessionId])];
        if (session?.id && value.nativeSessionId === session.id && value.sessionRecovery?.state === "starting") {
          value.sessionRecovery.state = "ready";
          value.sessionRecovery.toSessionId = session.id;
        }
        for (const field of preferenceFields) {
          value[field] = selected[field];
          if (selected.sources[field]?.startsWith("native_")) delete value.preferenceOverrides?.[field];
        }
      }, preferencesChanged || Boolean(session?.id && observed.nativeSessionId !== session.id));
      syncNativeTitle(record, info);
      // Window liveness and native preferences still refresh every 15 seconds.
      // The project agent is healthy for five minutes; avoid rewriting its whole
      // workflow on every window heartbeat. Failed writes retry on the next pass.
      const heartbeatAt = heartbeatNow(), elapsed = heartbeatAt - lastAgentHeartbeatAt;
      if (elapsed >= agentRefreshInterval) {
        const workflow = path.join(root, record.project, "workflow-state.json");
        agentRefreshInterval = backgroundHeartbeatInterval((await lstat(workflow).catch(() => null))?.size);
      }
      if (elapsed >= agentRefreshInterval) {
        if (deps.heartbeatAgent) {
          await deps.heartbeatAgent(root, { project: record.project, agentId: record.agentId });
          lastAgentHeartbeatAt = heartbeatAt;
        } else {
          const refreshed = await refreshTerminalPresence(root, identity, deps);
          // A peer may have committed an earlier real observation. Keep its age
          // when scheduling this runner; skipping a write must not postpone it.
          if (refreshed) lastAgentHeartbeatAt = heartbeatNow() - Math.max(0, (deps.now ?? Date.now)() - Date.parse(refreshed.lastSeenAt));
        }
      }
      if (["claude", "antigravity"].includes(record.agentType) && !childEnded && !restarting && !cliController?.signal.aborted)
        await checkCompactionChange(record);
    };
    timer = setInterval(() => {
      // A slow native read or workflow write needs no backlog of identical polls.
      // The next normal tick reads fresh state, including after a failed pass.
      if (heartbeatChecking) return heartbeatInFlight;
      heartbeatChecking = true;
      return heartbeatInFlight = heartbeat().catch(() => {}).finally(() => { heartbeatChecking = false; });
    }, deps.heartbeatMs ?? 15000);
    timer.unref?.();
    const checkCompactionChange = async current => {
      const change = current.compactionChange;
      if (change?.runId !== identity.runId || !["queued", "starting", "unconfirmed"].includes(change.state)) return false;
      if (current.nativeSessionId !== change.sessionId) {
        record = await runnerUpdate(root, identity, deps, value => {
          if (value.compactionChange?.requestId === change.requestId)
            Object.assign(value.compactionChange, { state: "failed", code: "native_session_changed" });
        });
        return false;
      }
      const activity = await (deps.readActivity ?? readTerminalActivity)(current);
      const ownsActivity = activity?.runId === identity.runId && activity.sessionId === change.sessionId
        && current.nativeSessionId === change.sessionId;
      if (["starting", "unconfirmed"].includes(change.state)) {
        // A process spawn alone is not application: wait for its native hook.
        if (ownsActivity && activity.nativeStartAt !== change.previousStartAt
          && Date.parse(activity.nativeStartAt) >= Date.parse(change.startedAt)) {
          record = await runnerUpdate(root, identity, deps, value => {
            if (value.compactionChange?.requestId !== change.requestId || !["starting", "unconfirmed"].includes(value.compactionChange.state)
              || value.nativeSessionId !== change.sessionId) return;
            value.autoCompactTokens = change.value;
            Object.assign(value.compactionChange, { state: "applied", appliedAt: now(deps) });
            delete value.compactionChange.code;
            value.history.push({ event: "compaction_applied", at: now(deps), runId: value.runId, autoCompactTokens: change.value });
          });
          return true;
        }
        if (change.state === "starting" && (deps.now ?? Date.now)() - Date.parse(change.startedAt) >= 30000) {
          record = await runnerUpdate(root, identity, deps, value => {
            if (value.compactionChange?.requestId === change.requestId && value.compactionChange.state === "starting")
              Object.assign(value.compactionChange, { state: "unconfirmed", code: "compaction_reload_unconfirmed" });
          });
          return false;
        }
        return change.state === "starting";
      }
      if (!ownsActivity || activity.phase !== "idle" || activity.approval) return false;
      if (["requested", "stopping", "starting", "ready"].includes(current.sessionRecovery?.state)) return false;
      if (current.agentType === "codex") {
        const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(current, deps);
        if (turn ? !["completed", "failed", "interrupted"].includes(turn.status) : activity.event !== "SessionStart") return false;
      }
      const claim = await windowClaim(root, current, deps);
      if (claim === undefined) return false;
      record = await runnerUpdate(root, identity, deps, async value => {
        if (childEnded || value.nativeSessionId !== change.sessionId || value.compactionChange?.requestId !== change.requestId
          || value.compactionChange.state !== "queued") return;
        const releaseActivity = await acquireDirectoryLock(activityLockPath(value));
        try {
          const fresh = await (deps.readActivity ?? readTerminalActivity)(value);
          if (fresh?.phase !== "idle" || fresh.approval || fresh.runId !== identity.runId
            || fresh.sessionId !== change.sessionId || fresh.updatedAt !== activity.updatedAt
            || JSON.stringify(await windowClaim(root, value, deps)) !== JSON.stringify(claim)) return;
          Object.assign(value.compactionChange, { state: "stopping", claim, previousStartAt: fresh.nativeStartAt ?? null });
          restarting = { kind: "compaction", requestId: change.requestId };
          cliController.abort();
        } finally { await releaseActivity(); }
      });
      return Boolean(restarting);
    };
    const recoveryDeps = { ...deps, [recoveryObservations]: new Map() };
    const checkRecovery = async (eventTriggered = false) => {
      if (childEnded || restarting || cliController?.signal.aborted) return;
      let current = await readRecord(root, identity.project, identity.terminalId);
      if (current.runId !== identity.runId) return;
      if (manualStopHeld(current)) return;
      if (current.initialTask?.runId === identity.runId && current.initialTask.state === "queued") {
        const requestId = current.initialTask.requestId;
        try {
          record = await runnerUpdate(root, identity, deps, async value => {
            const request = value.initialTask;
            if (childEnded || request?.requestId !== requestId || request.state !== "queued"
              || request.runnerPid !== pid || request.cliPid !== value.cliPid
              || (deps.now ?? Date.now)() >= request.deadlineAt)
              fail("initial_task_changed", "The first-task request expired or its process changed.");
            const release = await acquireDirectoryLock(activityLockPath(value));
            try {
              await validateInitialTask(root, value, request, deps);
              if (childEnded || (deps.now ?? Date.now)() >= request.deadlineAt)
                fail("initial_task_changed", "The empty child exited or its first-task request expired during validation.");
              request.state = "stopping";
              request.terminalRevision = value.revision + 1;
              value.history.push({ event: "initial_task_stopping", runId: value.runId, requestId, taskId: request.taskId, at: now(deps) });
              // Persist before stopping. Keep the activity gate until this owned
              // child has exited; a new first-turn hook cannot race the stop.
              initialActivityRelease = release;
            } catch (error) { await release(); throw error; }
          });
          restarting = { kind: "initial_task", requestId };
          cliController.abort();
        } catch (error) {
          if (restarting?.kind === "initial_task") throw error;
          const release = initialActivityRelease; initialActivityRelease = null; await release?.();
          await runnerUpdate(root, identity, deps, value => {
            if (value.initialTask?.requestId === requestId && ["queued", "stopping"].includes(value.initialTask.state))
              Object.assign(value.initialTask, { state: "failed", code: error.code === "initial_task_changed" ? error.code : "initial_task_unavailable" });
          });
        }
        return;
      }
      if (await checkCompactionChange(current)) return;
      if (current.nativeSessionId && current.nativeSessionId !== recoveryWatchedSession) {
        recoveryWatch?.close();
        recoveryWatch = await (deps.watchCodexRecovery ?? watchCodexRecovery)({ ...current, root }, () => requestRecovery(true), deps);
        recoveryWatchedSession = recoveryWatch ? current.nativeSessionId : null;
      }
      // Fast path on the native completion hint. The panel monitor covers
      // missed events and older runners; both commit the same message ID.
      if (eventTriggered) await alertCodexLimit(root, current, deps).catch(() => {});
      // Arm this owned CLI's guard before its first turn. A panel's sequential
      // scan, or an older installed panel, must not delay a known token throttle.
      if (current.recover) await deliverCodexRecovery(root, identity, eventTriggered ? { ...deps, pollMs: 0 } : recoveryDeps, current);
      if (childEnded || restarting || cliController?.signal.aborted) return;
      current = await readRecord(root, identity.project, identity.terminalId);
      if (current.runId === identity.runId) void titleActivity?.update(current, undefined, { refreshActivity: false });
      if (current.runId !== identity.runId || current.sessionRecovery?.state !== "requested") return;
      try {
        // History/context I/O stays outside the activity lock. A short final
        // check below excludes a prompt or permission event that raced that read.
        if (ownsLocalHandoff(current))
          await (deps.confirmSessionRecovery ?? confirmSessionRecovery)(root, current, deps);
        record = await runnerUpdate(root, identity, deps, async value => {
          if (childEnded || !value.recover || !resourceMismatchRecoveryEnabled(value)
            || value.sessionRecovery?.requestId !== current.sessionRecovery.requestId
            || value.sessionRecovery.state !== "requested") fail("codex_session_recovery_changed", "The recovery request changed.");
          const releaseActivity = await acquireDirectoryLock(activityLockPath(value));
          try {
            const activity = await (deps.readActivity ?? readTerminalActivity)(value);
            const claim = await windowClaim(root, value, deps);
            if (activity?.updatedAt !== value.sessionRecovery.activityAt || claim === undefined
              || JSON.stringify(claim) !== JSON.stringify(value.sessionRecovery.claim)
              || (deps.now ?? Date.now)() >= value.sessionRecovery.deadlineAt)
              fail("codex_session_recovery_changed", "The current activity or task changed.");
            const settings = effectiveRecoverySettings(value.recoverySettings, await readRecoveryPolicy(root),
              await recoveryChannel(root, { terminal: value }, deps), value.recoveryPolicyMemory).effective;
            const external = !ownsLocalHandoff(value) || !ownsLocalHandoff(current);
            if (external || !recoveryRuleAllowed({ error: "invalidEncryptedContent", recovery: "new_session", category: "session" }, settings.errorRules)) {
              const code = external ? "external_handoff" : "recovery_rule_disabled";
              value.history.push({ event: "session_recovery_cancelled", requestId: value.sessionRecovery.requestId,
                runId: value.runId, at: now(deps), code });
              value.sessionRecovery.state = "failed";
              value.sessionRecovery.code = code;
              Object.assign(value.codexRecovery, { state: "waiting_for_user", code, nextAttemptAt: null });
              return;
            }
            value.sessionRecovery.state = "stopping";
          } finally { await releaseActivity(); }
        });
        if (record.sessionRecovery?.state !== "stopping") return;
        restarting = record.sessionRecovery.requestId;
        cliController.abort();
      } catch (error) {
        record = await runnerUpdate(root, identity, deps, value => {
          if (value.sessionRecovery?.requestId !== current.sessionRecovery.requestId || value.sessionRecovery.state !== "requested") return;
          value.sessionRecovery.state = "failed";
          value.sessionRecovery.code = error.code === "recovery_context_unavailable" ? error.code : "codex_session_recovery_changed";
        });
        await notifySessionRecovery(root, record);
      }
    };
    const requestRecovery = (eventTriggered = false) => {
      if (recoveryClosed) return;
      recoveryEventPending ||= eventTriggered;
      if (recoveryChecking) return;
      recoveryChecking = true;
      const eventPass = recoveryEventPending;
      recoveryEventPending = false;
      recoveryInFlight = checkRecovery(eventPass).catch(() => {}).finally(() => {
        recoveryChecking = false;
        if (recoveryEventPending && !childEnded && !restarting && !cliController?.signal.aborted) requestRecovery(true);
      });
    };
    if (record.agentType === "codex") {
      recoveryTimer = setInterval(() => requestRecovery(), deps.recoveryPollMs ?? 1000);
      recoveryTimer.unref?.();
    }
    const cliEnv = { ...prepared.env };
    if (record.agentType === "antigravity") {
      // The ordinary Windows CLI does not accept ACP's --gemini-dir flag.
      // Scope its native .gemini lookup to this owned child process.
      cliEnv.USERPROFILE = antigravityWindowHome(record);
      if (record.selectedChannelId === agyGoogleAccountId) cliEnv.HOME = cliEnv.USERPROFILE;
      Object.assign(cliEnv, antigravityNativeToolEnv(record));
      delete cliEnv.ANTIGRAVITY_GEMINI_DIR;
      delete cliEnv.ANTIGRAVITY_APP_DATA_DIR;
    }
    // Keep Claude's saved conversation name, but let the shared title resolver
    // publish it to the tab just as it does to the panel.
    if (record.agentType === "claude" && nativeTabStartingTitle(record)) cliEnv.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = "1";
    for (const key of ["KELIVO_BRIDGE_ROOT", "KELIVO_BRIDGE_PROJECT", "KELIVO_BRIDGE_AGENT_ID", "KELIVO_BRIDGE_TERMINAL_ID",
      "KELIVO_BRIDGE_RUN_ID", "KELIVO_BRIDGE_CHILD_ID"]) delete cliEnv[key];
    // A Codex hook command carries no run ID, so its trusted hash survives a resume. This CLI
    // process keeps the run it was launched with; a later launch cannot relabel its callbacks.
    if (record.agentType === "codex") cliEnv.KELIVO_BRIDGE_RUN_ID = record.runId;
    let ended;
    let pickupSource = record.reopenPickup?.runId === record.runId && record.reopenPickup.source;
    for (;;) {
      cliController = new AbortController(); childEnded = false;
      if (record.taskResume) {
        const resume = await taskResumeForLaunch(root, record, {}, record.nativeSessionId, deps);
        if (!resume || JSON.stringify(resume.previousRun) !== JSON.stringify(record.taskResume.previousRun))
          fail("terminal_task_resume_changed", "The task changed before its reserved process could start.");
      }
      const reloadingCompaction = record.compactionChange?.runId === identity.runId && record.compactionChange.state === "starting"
        && record.compactionChange.sessionId === record.nativeSessionId;
      const launchRecord = { ...record, root, ...(reloadingCompaction
        ? { autoCompactTokens: record.compactionChange.value, launchTaskId: null, taskResume: null } : {}) };
      if (pickupSource) {
        const pickup = await pendingPickupAfterReopen(root, record, pickupSource, deps).catch(() => null);
        pickupSource = null;
        if (pickup) {
          // Receipt/history checks can take time. Reconfirm the same task and
          // window before admitting one startup instruction; no lease is changed.
          const current = await runnerUpdate(root, identity, deps, async value => {
            if (!value.reopenPickup?.source || value.reopenPickup.runId !== identity.runId
              || !value.autoReceive || failedTaskHeld(value) || value.selectedChannelId !== record.selectedChannelId
              || value.channelMode !== "fixed" || value.nativeSessionId !== record.nativeSessionId) return;
            const task = await pendingPickupTask(root, value, deps).catch(() => null);
            if (task?.taskId !== pickup.taskId || task.taskRevision !== pickup.taskRevision) return;
            value.reopenPickup = { ...pickup, runId: value.runId, state: "prepared", at: now(deps) };
          }, false);
          if (current.reopenPickup?.runId === record.runId && current.reopenPickup.taskId === pickup.taskId) {
            launchRecord.reopenPickup = current.reopenPickup;
            launchRecord.launchTaskId = pickup.taskId;
          }
        }
      }
      const childEnv = record.mcpChildId ? { ...cliEnv, KELIVO_BRIDGE_CHILD_ID: record.mcpChildId } : cliEnv;
      if (record.agentType === "antigravity") {
        if (record.mcpChildId) await writeAntigravityBridge(record, mcpConfig(root, record.project, record.agentId, record.id,
          { runId: record.runId, mcpChildId: record.mcpChildId }));
        record = await runnerUpdate(root, identity, deps, value => {
          value.nativeProcessToken = randomUUID(); value.nativeProcessStartedAt = now(deps);
        }, false);
        childEnv.CLI_LINK_NATIVE_PROCESS_TOKEN = record.nativeProcessToken;
        if (launchRecord.autoCompactTokens == null) delete childEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE;
        else childEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE = String(launchRecord.autoCompactTokens);
      }
      let command = nativeCliCommand(launchRecord, prepared, deps);
      let launchEnv = childEnv;
      if (record.agentType === "codex" && record.nativeControlEnabled === true) {
        const seal = managedLaunchSeal(launchRecord, prepared, childEnv);
        const attempt = record.handoffAttempt;
        if (attempt?.state === "starting" && attempt.targetRunId === record.runId) {
          const args = ["--model", record.model, ...cliPreferenceArgs("codex", record),
            "-c", `approvals_reviewer=${JSON.stringify(attempt.approvalsReviewer)}`];
          if (seal !== attempt.launchSeal || hash(args) !== attempt.preferenceHash || record.nativeSessionId || record.launchTaskId)
            fail("native_control_changed", "Handoff launch settings changed.");
        }
        liveControl = await (deps.startLiveControl ?? startCodexLiveControl)(record, command, childEnv, deps);
        record = await runnerUpdate(root, identity, deps, value => {
          value.nativeControl = { ...liveControl.public, launchSeal: seal };
          value.runnerCapabilities = [...new Set([...(value.runnerCapabilities ?? []), "turn_interrupt"])];
        }, false);
        command = liveControl.command; launchEnv = liveControl.env;
      }
      if (record.initialTask?.runId === identity.runId && record.initialTask.state === "starting") {
        const task = await (deps.getTask ?? getTask)(root, record.project, record.initialTask.taskId);
        if ((deps.now ?? Date.now)() >= record.initialTask.deadlineAt
          || task.revision !== record.initialTask.taskRevision || task.attempts !== 0 || task.execution || task.run
          || task.assignedAgentId || task.targetAgentId !== record.agentId || task.status !== "pending")
          fail("initial_task_changed", "The initial task changed before its native process could start.");
        await validateLaunchTask(root, record, task.id, { ...deps, getTask: async () => task });
      }
      await verifyFirstAdoptedLaunch(record, deps);
      ended = await (deps.runCli ?? runNativeCli)({ ...command, cwd: record.cwd, env: launchEnv, signal: cliController.signal,
        onExit: () => { childEnded = true; void titleActivity?.setRunning(false); if (!liveControl && (!restarting || failureCode === "termination_unconfirmed")) return diagnostics?.close(); },
        onSpawn: async tuiPid => {
          // The app-server owns model/tools in controlled mode. Keep the real
          // executor PID in the existing claim/lease, not just its display TUI.
          const cliPid = liveControl?.public.pid ?? tuiPid;
          record = await leaseStep("terminal_record", () => runnerUpdate(root, identity, deps, async value => {
            if (launchRecord.reopenPickup?.taskId && value.reopenPickup?.runId === identity.runId && value.reopenPickup.state === "prepared") {
              value.reopenPickup.state = "launched";
              value.reopenPickup.launchedAt = now(deps);
            }
            if (liveControl) value.nativeControl.tuiPid = tuiPid;
            if (reloadingCompaction && value.compactionChange?.state === "starting" && value.compactionChange.claim) {
              const claim = value.compactionChange.claim;
              const task = await leaseStep("task_read", () => (deps.getTask ?? getTask)(root, value.project, claim.id));
              if (task.status !== "in_progress" || task.attempts !== claim.attempts || task.assignedAgentId !== value.agentId
                || task.run?.runId !== value.runId || task.run?.terminalId !== value.id)
                fail("compaction_task_changed", "The task changed while its CLI reloaded.");
              await leaseStep("worker_record", () => (deps.recordTaskWorker ?? recordTaskWorker)(root, { project: value.project, taskId: task.id,
                expectedRevision: task.revision, runnerPid: pid, workerPid: cliPid, role: "model" }));
            }
            else if (value.taskResume) {
              const resume = value.taskResume;
              if (resume.runId !== value.runId || resume.sessionId !== value.nativeSessionId)
                fail("terminal_task_resume_changed", "The conversation changed before its task could resume.");
              const task = await leaseStep("task_read", () => (deps.getTask ?? getTask)(root, value.project, resume.claim.id));
              await leaseStep("task_resume", () => (deps.resumeTerminalTaskRun ?? resumeTerminalTaskRun)(root, { project: value.project, taskId: task.id,
                expectedRevision: task.revision, attempt: resume.claim.attempts, agentId: value.agentId,
                previousRun: resume.previousRun, terminalRun: { terminalId: value.id, runId: value.runId, runnerPid: pid, workerPid: cliPid } }, deps).catch(error => {
                  if (error.code === "codex_session_recovery_changed")
                    fail("terminal_task_resume_changed", "The task changed before its reserved process could start.");
                  throw error;
                }));
              value.history.push({ event: "task_run_resumed", at: now(deps), taskId: task.id,
                previousRunId: resume.previousRun.runId, runId: value.runId });
              delete value.taskResume;
            }
            else if (value.sessionRecovery?.state === "starting" && value.sessionRecovery.claim) {
              const task = await leaseStep("task_read", () => (deps.getTask ?? getTask)(root, value.project, value.sessionRecovery.claim.id));
              const previousRun = value.sessionRecovery.previousRun;
              if (task.status !== "in_progress" || task.attempts !== value.sessionRecovery.claim.attempts
                || task.assignedAgentId !== value.agentId || task.run?.runId !== (previousRun?.runId ?? value.runId) || task.run?.terminalId !== value.id)
                fail("codex_session_recovery_changed", "The original task claim changed before restart.");
              if (previousRun) {
                await leaseStep("task_resume", () => (deps.resumeTerminalTaskRun ?? resumeTerminalTaskRun)(root, { project: value.project, taskId: task.id,
                  expectedRevision: task.revision, attempt: value.sessionRecovery.claim.attempts, agentId: value.agentId,
                  previousRun, terminalRun: { terminalId: value.id, runId: value.runId, runnerPid: pid, workerPid: cliPid } }, deps));
                delete value.sessionRecovery.previousRun;
              } else {
                await leaseStep("worker_record", () => (deps.recordTaskWorker ?? recordTaskWorker)(root, { project: value.project, taskId: task.id,
                  expectedRevision: task.revision, runnerPid: pid, workerPid: cliPid, role: "model" }));
              }
            }
            value.cliPid = cliPid; value.status = "running"; value.lastHeartbeatAt = now(deps);
            if (value.initialTask?.runId === identity.runId && value.initialTask.state === "starting")
              Object.assign(value.initialTask, { state: "launched", launchedAt: now(deps), launchedPid: cliPid });
            value.history.push({ event: "cli_started", runId: value.runId, at: now(deps), cliPid,
              resumeSessionId: value.nativeSessionId, channel: clone(value.recordedChannel), model: value.recordedModel });
          }));
          await leaseStep("title_update", async () => {
            await titleActivity?.update(record, launchSession);
            await titleActivity?.setRunning(true);
          });
        } });
      childEnded = true;
      await recoveryInFlight;
      if (liveControl) {
        await liveControl.close(); liveControl = null;
        record = await runnerUpdate(root, identity, deps, value => { if (value.nativeControl) value.nativeControl.state = "closed"; }, false);
      }
      if (!restarting) break;
      // runNativeCli resolves only after the owned child has actually exited.
      // No remote response or fork is reused; the same runner keeps its leases.
      await heartbeatInFlight;
      if (restarting?.kind === "initial_task") {
        try {
          record = await runnerUpdate(root, identity, deps, async value => {
            const request = value.initialTask;
            if (request?.requestId !== restarting.requestId || request.state !== "stopping"
              || (deps.now ?? Date.now)() >= request.deadlineAt)
              fail("initial_task_changed", "The first-task reservation changed after process exit.");
            await validateInitialTask(root, value, request, deps, null, true);
            await retainFreshNativePreferences(value, deps);
            value.launchTaskId = request.taskId;
            prepareReplacementChild(value);
            request.state = "starting"; request.startedAt = now(deps);
            value.history.push({ event: "initial_task_starting", runId: value.runId, requestId: request.requestId, taskId: request.taskId, at: now(deps) });
          });
        } finally { await initialActivityRelease?.(); initialActivityRelease = null; }
        restarting = null;
        continue;
      }
      if (restarting?.kind === "compaction") {
        record = await runnerUpdate(root, identity, deps, async value => {
          const change = value.compactionChange;
          if (change?.requestId !== restarting.requestId || change.state !== "stopping" || change.sessionId !== value.nativeSessionId)
            fail("compaction_change_changed", "The compaction request changed while its CLI stopped.");
          await retainFreshNativePreferences(value, deps);
          prepareReplacementChild(value);
          Object.assign(change, { state: "starting", startedAt: now(deps) });
        });
        restarting = null;
        continue;
      }
      record = await runnerUpdate(root, identity, deps, value => {
        if (!ownsLocalHandoff(value)) fail("external_handoff", "Check the external handoff before continuing.");
        if (!value.recover || !resourceMismatchRecoveryEnabled(value)
          || value.sessionRecovery?.requestId !== restarting || value.sessionRecovery.state !== "stopping")
          fail("codex_session_recovery_changed", "The recovery reservation changed after process exit.");
        value.previousNativeSessionIds = [...new Set([...(value.previousNativeSessionIds ?? []), value.nativeSessionId])];
        value.nativeSessionId = null; value.nativeSessionSource = null;
        prepareReplacementChild(value);
        value.sessionRecovery.state = "starting"; value.sessionRecovery.startedAt = now(deps);
        value.history.push({ event: "session_recovery_started", at: now(deps), runId: value.runId,
          requestId: restarting, fromSessionId: value.sessionRecovery.fromSessionId });
      });
      await notifySessionRecovery(root, record);
      restarting = null;
    }
    clearInterval(timer);
    clearInterval(recoveryTimer);
    await heartbeatInFlight;
    const session = await nativeSession(await readRecord(root, identity.project, identity.terminalId)).catch(() => null);
    record = await runnerUpdate(root, identity, deps, (value) => {
      // A /clear hook can adopt a new conversation before this runner's next heartbeat,
      // including while exit discovery is in flight. Never restore a retired session.
      if (session?.id && !(value.previousNativeSessionIds ?? []).includes(session.id)) {
        value.nativeSessionId = session.id; value.nativeSessionSource = session.source;
      }
      if (value.nativeControl?.runId === value.runId && value.nativeSessionId)
        value.controlledNativeSessionIds = [...new Set([...(value.controlledNativeSessionIds ?? []), value.nativeSessionId])];
      value.status = "exited"; value.lastHeartbeatAt = now(deps);
      if (["queued", "starting"].includes(value.compactionChange?.state))
        Object.assign(value.compactionChange, { state: "failed", code: "compaction_reload_unconfirmed" });
      if (["queued", "stopping", "starting"].includes(value.initialTask?.state))
        Object.assign(value.initialTask, { state: "failed", code: "initial_task_unconfirmed" });
      value.history.push({ event: "cli_exited", runId: value.runId, at: now(deps), exitCode: ended.exitCode ?? null,
        signal: ended.signal ?? null, nativeSessionId: value.nativeSessionId });
    });
    return { exitCode: ended.exitCode, terminalId: record.id };
  } catch (error) {
    failureCode = error?.code === "termination_unconfirmed" ? error.code : error?.name === "ChannelDiagnosticsError" ? "diagnostics_start_failed"
      : error instanceof TerminalServiceError || ["CliChannelError", "CliStartupError", "ClaudeHistoryError"].includes(error?.name)
      ? error.code : "terminal_runner_failed";
    if (record) await runnerUpdate(root, identity, deps, (value) => {
      value.status = "error"; value.lastError = failureCode === "lease_failed" && error.causeCode === "terminal_task_resume_changed"
        ? error.causeCode : failureCode;
      if (["requested", "stopping", "starting", "ready"].includes(value.sessionRecovery?.state)) {
        value.sessionRecovery.state = "failed"; value.sessionRecovery.code = failureCode;
      }
      if (["queued", "stopping", "starting"].includes(value.compactionChange?.state))
        Object.assign(value.compactionChange, { state: "failed", code: failureCode });
      if (["queued", "stopping", "starting"].includes(value.initialTask?.state))
        Object.assign(value.initialTask, { state: "failed", code: failureCode });
      value.history.push({ event: "runner_failed", runId: value.runId, at: now(deps), code: value.lastError,
        ...(failureCode === "lease_failed" ? { causeCode: error.causeCode ?? "lease_write_failed",
          ...(LEASE_PHASES.has(error.leasePhase) ? { leasePhase: error.leasePhase } : {}) } : {}) });
    }).catch(() => {});
    if (record?.sessionRecovery) await notifySessionRecovery(root, await readRecord(root, identity.project, identity.terminalId)).catch(() => {});
    throw new TerminalServiceError(failureCode, "The native terminal could not complete startup. Check its status in CLI Link.");
  } finally {
    recoveryClosed = true;
    await initialActivityRelease?.(); initialActivityRelease = null;
    await titleActivity?.close();
    recoveryWatch?.close();
    clearInterval(timer);
    clearInterval(recoveryTimer);
    await recoveryInFlight;
    await heartbeatInFlight;
    // When child termination is uncertain, its exit callback keeps the relay alive
    // until the actual process exits. A panel restart never owns this server.
    if (liveControl && failureCode !== "termination_unconfirmed") await liveControl.close().catch(() => {});
    if (failureCode !== "termination_unconfirmed") await diagnostics?.close().catch(() => {});
    if (registered && record) await (deps.setAgentStatus ?? setAgentStatus)(root, { project: record.project, agentId: record.agentId,
      status: "unavailable", quality: "unknown", note: failureCode === "termination_unconfirmed"
        ? "This native terminal process exit could not be confirmed. Inspect the terminal before continuing."
        : "This native terminal process has exited." }).catch(() => {});
  }
}
