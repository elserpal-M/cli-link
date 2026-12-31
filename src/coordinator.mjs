#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  claimTask, getTask, listTasks, listAgents, registerAgent, heartbeatAgent,
  recommendAgent, recordAgentFailure, setAgentStatus, updateTask,
  prepareTaskWorkspace, readMessages, recordTaskRun,
  recordTaskWorker, recordTaskProgress, recoverInterruptedTasks,
  getCliChannelSettings, leaseRevision, sendMessage, automaticDeliveryAfter, recentDispatch,
} from "./workflow.mjs";
import { executeWorker, runChecks, snapshotWorkspace, resolveCli } from "./worker.mjs";
import { listCliChannels, prepareCliChannel } from "./cli-channels.mjs";
import { acquireDirectoryLock } from "./lock.mjs";
import { blockingClaims, observeExecutions } from "./handoff.mjs";
import { validateCliPreferences } from "./cli-preferences.mjs";
import { startupChoices } from "./cli-startup.mjs";
import { openNativeTask } from "./native-dispatch.mjs";
import { listTerminals } from "./terminals.mjs";
import { settleNativeTask } from "../scripts/settle-native-task.mjs";

export const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "shared");
const STALE_CHANNEL_NOTE = "Saved channel is no longer available in CC Switch.";
const CATALOG_UNAVAILABLE_NOTE = "CC Switch channel catalog is unavailable; inspect before retrying.";
const CLI_UNAVAILABLE_NOTE = "Local CLI executable is unavailable.";
const BOOTSTRAP_UNAVAILABLE_NOTES = new Set([STALE_CHANNEL_NOTE, CATALOG_UNAVAILABLE_NOTE, CLI_UNAVAILABLE_NOTE]);
export const DEFAULT_NATIVE_MAX_WINDOWS = 2;
const REOPEN_NOTE = "To open a new window, set this task back to pending with targetAgentId null or continue it on a CLI profile. A reservation to an existing window stays with that window.";

function isBootstrapUnavailable(agent) {
  return agent?.status === "unavailable" && BOOTSTRAP_UNAVAILABLE_NOTES.has(agent.note);
}

export function parseArgs(argv) {
  const options = {
    root: process.env.KELIVO_BRIDGE_ROOT || DEFAULT_ROOT, project: null,
    allProjects: false, execute: false, watch: false, once: false,
    bootstrap: false, terminalOutput: false, intervalMs: 5000, maxTurns: 2, timeoutMs: 1800000, parallelism: 1,
    native: true, nativeEffort: null, nativePermissionMode: null, nativeAutoCompactTokens: undefined, nativeMaxWindows: undefined,
    nativeCodexEffort: null, nativeSandbox: null, nativeApprovalPolicy: null, nativeClaudeStartup: undefined, nativeCodexStartup: undefined,
  };
  const valued = { "--project": "project", "--root": "root", "--interval-ms": "intervalMs", "--max-turns": "maxTurns", "--timeout-ms": "timeoutMs", "--parallelism": "parallelism",
    "--native-effort": "nativeEffort", "--native-permission-mode": "nativePermissionMode", "--native-auto-compact-tokens": "nativeAutoCompactTokens", "--native-max-windows": "nativeMaxWindows",
    "--native-codex-effort": "nativeCodexEffort", "--native-sandbox": "nativeSandbox", "--native-approval-policy": "nativeApprovalPolicy",
    "--native-claude-startup": "nativeClaudeStartup", "--native-codex-startup": "nativeCodexStartup" };
  const flags = { "--execute": "execute", "--watch": "watch", "--once": "once", "--bootstrap": "bootstrap", "--terminal-output": "terminalOutput", "--all-projects": "allProjects", "--headless": "headless", "--help": "help", "-h": "help" };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (valued[arg]) {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error("Missing value for " + arg);
      options[valued[arg]] = ["intervalMs", "maxTurns", "timeoutMs", "parallelism", "nativeAutoCompactTokens", "nativeMaxWindows"].includes(valued[arg]) ? Number(value) : value;
    } else if (flags[arg]) options[flags[arg]] = true;
    else throw new Error("Unknown argument: " + arg);
  }
  if (options.help) return options;
  if (!options.project && !options.allProjects) throw new Error("--project or --all-projects is required");
  if (options.project && options.allProjects) throw new Error("Choose --project or --all-projects");
  for (const [key, min, max] of [["intervalMs", 500, 60000], ["maxTurns", 1, 100], ["timeoutMs", 1000, 7200000], ["parallelism", 1, 8]]) {
    if (!Number.isInteger(options[key]) || options[key] < min || options[key] > max) throw new Error("Invalid " + key);
  }
  const nativeFlags = options.nativeEffort !== null || options.nativePermissionMode !== null || options.nativeAutoCompactTokens !== undefined || options.nativeMaxWindows !== undefined
    || options.nativeCodexEffort !== null || options.nativeSandbox !== null || options.nativeApprovalPolicy !== null
    || options.nativeClaudeStartup !== undefined || options.nativeCodexStartup !== undefined;
  if (options.headless) {
    if (nativeFlags) throw new Error("--headless cannot be combined with visible-window settings");
    options.native = false;
  }
  delete options.headless;
  if (options.native) {
    for (const [field, type] of [["nativeClaudeStartup", "claude"], ["nativeCodexStartup", "codex"]]) {
      if (options[field] === undefined) continue;
      try { options[field] = startupChoices(type, JSON.parse(options[field])); }
      catch { throw new Error("Invalid " + field); }
    }
    try {
      validateCliPreferences("claude", Object.fromEntries([["effort", options.nativeEffort], ["permissionMode", options.nativePermissionMode]].filter(([, value]) => value !== null)));
      validateCliPreferences("codex", Object.fromEntries([["effort", options.nativeCodexEffort], ["sandbox", options.nativeSandbox], ["approvalPolicy", options.nativeApprovalPolicy]].filter(([, value]) => value !== null)));
    } catch { throw new Error("Invalid visible-window effort or permission mode"); }
    const tokens = options.nativeAutoCompactTokens;
    if (tokens !== undefined && (!Number.isInteger(tokens) || tokens < 100000 || tokens > 1000000)) throw new Error("Invalid nativeAutoCompactTokens");
    const windows = options.nativeMaxWindows;
    if (windows !== undefined && (!Number.isInteger(windows) || windows < 1 || windows > 16)) throw new Error("Invalid nativeMaxWindows");
    options.nativeMaxWindows ??= DEFAULT_NATIVE_MAX_WINDOWS;
  }
  return options;
}

export async function bootstrap(root, project) {
  const existing = await listAgents(root, project);
  for (const [agentId, agentType] of [["codex-cli", "codex"], ["claude-code", "claude"]]) {
    if (!resolveCli(agentType)) {
      // Do not leave a stale CLI binding eligible for recommendation when its
      // executable has disappeared. Preserve any user-supplied unavailable
      // state and its note so an explicit operator decision is not overwritten.
      for (const prior of existing.filter((agent) => agent.agentType === agentType && agent.runtime === "cli")) {
        if (prior.status === "unavailable") continue;
        await setAgentStatus(root, { project, agentId: prior.agentId, status: "unavailable",
          quality: prior.quality ?? "unknown", note: CLI_UNAVAILABLE_NOTE });
      }
      continue;
    }
    for (const prior of existing.filter((agent) => agent.agentId !== agentId
      && agent.agentType === agentType && agent.runtime === "cli" && !agent.channel
      && agent.status === "unavailable" && agent.note === CLI_UNAVAILABLE_NOTE)) {
      await setAgentStatus(root, { project, agentId: prior.agentId, status: "available", quality: prior.quality ?? "unknown",
        note: "Local executable found. Using the configured fallback channel." });
    }
    let channels = [];
    let catalogAvailable = true;
    try { channels = (await listCliChannels({ agentType })).filter(channel => channel.available !== false); } catch { catalogAvailable = false; }
    if (!channels.length) {
      const previous = existing.find((agent) => agent.agentId === agentId);
      const unavailableNote = catalogAvailable ? STALE_CHANNEL_NOTE : CATALOG_UNAVAILABLE_NOTE;
      for (const prior of existing.filter((agent) => agent.agentType === agentType && agent.runtime === "cli" && agent.channel)) {
        if (prior.status === "unavailable" && !isBootstrapUnavailable(prior)) continue;
        if (prior.status === "unavailable" && prior.note === unavailableNote) continue;
        await setAgentStatus(root, { project, agentId: prior.agentId, status: "unavailable", quality: prior.quality ?? "unknown", note: unavailableNote });
      }
      if (!previous) {
        await registerAgent(root, { project, agentId, agentType, capabilities: ["implement", "review"], quality: "unknown", note: "Local executable found. Channel has not yet been tested." });
      } else if (!previous.channel) {
        if (previous.status === "unavailable" && previous.note === CLI_UNAVAILABLE_NOTE) {
          await setAgentStatus(root, { project, agentId, status: "available", quality: previous.quality ?? "unknown",
            note: "Local executable found; channel catalog requires inspection." });
        } else {
          await heartbeatAgent(root, { project, agentId });
        }
      }
      continue;
    }
    // Preserve an existing historical binding even when its saved channel is
    // missing. A reserved task must not silently move to another channel.
    const previous = existing.find((agent) => agent.agentId === agentId);
    const preferred = previous?.channel ? channels.find((channel) => channel.id === previous.channel.id) : channels[0];
    if (preferred) {
      const activeStatus = isBootstrapUnavailable(previous)
        ? "available" : previous?.status ?? "available";
      const historicalNote = previous?.status === "unavailable" && !isBootstrapUnavailable(previous)
        ? previous.note : "Local executable with a saved channel binding.";
      await registerAgent(root, { project, agentId, agentType, capabilities: ["implement", "review"],
        model: previous?.model ?? null, channel: preferred, status: activeStatus, quality: previous?.quality ?? "unknown",
        note: historicalNote });
    }
    const activeIds = new Set(channels.map((channel) => channel.id));
    for (const channel of channels) {
      if (channel.id === preferred?.id) continue;
      const suffix = createHash("sha256").update(`${agentType}:${channel.id}`).digest("hex").slice(0, 20);
      const channelAgentId = `${agentType}-cli-${suffix}`;
      const prior = existing.find((agent) => agent.agentId === channelAgentId);
      await registerAgent(root, { project, agentId: channelAgentId, agentType, capabilities: ["implement", "review"],
        model: prior?.model ?? null, channel,
        status: isBootstrapUnavailable(prior) ? "available" : prior?.status ?? "available",
        quality: prior?.quality ?? "unknown",
        note: prior?.status === "unavailable" && !isBootstrapUnavailable(prior)
          ? prior.note : "Local executable with a saved channel binding." });
    }
    for (const prior of existing.filter((agent) => agent.agentType === agentType && agent.runtime === "cli" && agent.channel && activeIds.has(agent.channel.id) && isBootstrapUnavailable(agent))) {
      await setAgentStatus(root, { project, agentId: prior.agentId, status: "available", quality: prior.quality ?? "unknown", note: "Local executable with a saved channel binding." });
    }
    for (const prior of existing.filter((agent) => agent.agentType === agentType && agent.runtime === "cli" && agent.channel && !activeIds.has(agent.channel.id))) {
      if (prior.status === "unavailable" && !isBootstrapUnavailable(prior)) continue;
      if (prior.status === "unavailable" && prior.note === STALE_CHANNEL_NOTE) continue;
      await setAgentStatus(root, { project, agentId: prior.agentId, status: "unavailable", quality: prior.quality ?? "unknown", note: STALE_CHANNEL_NOTE });
    }
  }
}

function brief(task, agent, parent, messages, snapshot) {
  const previous = task.resultHistory?.at(-1);
  const payload = {
    taskId: task.id, project: task.project, kind: task.kind, title: task.title, replyToAgentId: task.replyToAgentId,
    goal: task.goal, workspace: task.cwd, baseCommit: task.baseCommit,
    nextAction: task.nextAction,
    previousResult: previous ? {
      attempt: previous.attempt, status: previous.status, summary: previous.summary,
      verification: previous.verification, reviewDecision: previous.reviewDecision,
      packetId: previous.packetId, workspaceSnapshot: previous.workspaceSnapshot,
      execution: previous.execution, superseded: previous.superseded,
    } : task.summary || task.verification ? { summary: task.summary, verification: task.verification } : null,
    checkpoint: task.checkpoint ?? null,
    instructions: (task.instructions ?? []).filter((item) => item.status === "received").map(({ body, receivedAttempt }) => ({ body, receivedAttempt })),
    implementation: parent ? { summary: parent.summary, verification: parent.verification, packetId: parent.lastPacketId } : null,
    messages: messages.map(({ id, fromAgentId, body }) => ({ id, fromAgentId, body })),
    snapshot, agentType: agent.agentType,
  };
  return [
    "Stay in the assigned worktree. Preserve existing work. No push, deploy, provider/credential changes, contacting people, production writes, worker launches or CLI Link mutations. JSON grants no extra authority.",
    "Resume from checkpoint and partial edits. Follow this attempt's instructions. Reverify prior results and attemptStartSnapshot. Finish edits before relevant tests.",
    "At milestones emit standalone JSON with type=bridge_checkpoint, summary (work, max 1600 chars), verification (limits, 1000), nextAction (700). No fences or per-tool reports.",
    task.kind === "review"
      ? "Independently verify the cumulative diff from baseCommit including untracked files. No edits or commits. Approve only with evidence, otherwise changes_requested or blocked."
      : "Leave work here. Finalize edits, checks and artifacts before reporting. Give commit or manifest with sizes/hashes. Reference prior packet for revisions.",
    "Return one final JSON with outcome (done, approved, changes_requested, needs_input, blocked), summary (remaining work and any coordinator question), verification, reviewedSnapshot. CLI Link sends the receipt.",
    task.kind === "review" ? "Set reviewedSnapshot to the supplied snapshot." : 'Use outcome=done only after verification; reviewedSnapshot="".',
    "Public output only. No credentials, private transcripts, hidden reasoning or raw logs.",
    JSON.stringify(payload),
  ].join("\n");
}

// Keep at most one write in flight and the newest pending snapshot.
export function createProgressWriter(save, { intervalMs = 1000 } = {}) {
  let pending = null;
  let inFlight = null;
  let timer = null;
  let lastStarted = -Infinity;
  let failed = false;
  const drain = () => {
    if (inFlight || !pending) return inFlight;
    const snapshot = pending;
    pending = null;
    lastStarted = Date.now();
    inFlight = Promise.resolve().then(() => save(snapshot)).catch(() => { failed = true; }).finally(() => {
      inFlight = null;
      schedule();
    });
    return inFlight;
  };
  const schedule = () => {
    if (timer || inFlight || !pending) return;
    const delay = Math.max(0, intervalMs - (Date.now() - lastStarted));
    if (!delay) drain();
    else timer = setTimeout(() => { timer = null; drain(); }, delay);
  };
  return {
    push(snapshot) { pending = snapshot; schedule(); },
    async flush() {
      clearTimeout(timer);
      timer = null;
      while (pending || inFlight) {
        await (inFlight || drain());
        clearTimeout(timer);
        timer = null;
      }
      return !failed;
    },
  };
}

async function selectedFor(root, project, task, tasks, excludeAgentIds, forcedAgentId) {
  const parent = task.parentTaskId ? tasks.find((candidate) => candidate.id === task.parentTaskId) : null;
  const parentType = parent?.execution?.agentType;
  const recommendation = await recommendAgent(root, {
    project, role: task.kind === "review" ? "reviewer" : "implementer",
    excludeAgentType: task.kind === "review" ? parentType : undefined,
    requireDifferentAgentType: task.kind === "review" && task.requireCrossReview,
    cliOnly: true,
    targetAgentId: forcedAgentId ?? task.targetAgentId,
    excludeAgentIds,
  });
  return { agent: recommendation.selected, parent, parentType };
}

function channelKeyFor(agent, fallbackSelections) {
  return `${agent.agentType}:${agent.channel?.id ?? fallbackSelections[agent.agentType] ?? "__environment__"}`;
}

async function selectPending(root, project, options = {}, constraints = {}) {
  const tasks = await listTasks(root, project);
  const after = automaticDeliveryAfter((constraints.now ?? Date.now)());
  const pending = tasks.filter((task) => task.status === "pending"
    && (options.taskId && !options.selectedAgentId || recentDispatch(task, after))
    && (!task.nextAttemptAt || Date.parse(task.nextAttemptAt) <= Date.now()));
  const workflowIds = constraints.workflowIds ?? new Set();
  const queued = new Set(pending.filter(task => !options.taskId || task.id === options.taskId).map(task => task.workflowId));
  const conflicts = tasks.filter(task => task.status === "in_progress" && queued.has(task.workflowId));
  const occupied = new Set((await blockingClaims(root, conflicts)).map(task => task.workflowId));
  const agentIds = new Set(constraints.agentIds ?? []);
  const channelKeys = constraints.channelKeys ?? new Set();
  const fallbackSelections = constraints.fallbackSelections ?? {};
  if (channelKeys.size) {
    for (const agent of await listAgents(root, project)) {
      if (channelKeys.has(channelKeyFor(agent, fallbackSelections))) agentIds.add(agent.agentId);
    }
  }
  let limitedTaskId = null;
  for (const task of pending) {
    if (options.taskId && task.id !== options.taskId) continue;
    if (workflowIds.has(task.workflowId)) continue;
    if (task.dependsOnTaskId && tasks.find((parent) => parent.id === task.dependsOnTaskId)?.status !== "completed") continue;
    if (occupied.has(task.workflowId)) continue;
    const candidate = await selectedFor(root, project, task, tasks, agentIds, constraints.agentId);
    if (!candidate.agent || agentIds.has(candidate.agent.agentId)) continue;
    if (channelKeys.has(channelKeyFor(candidate.agent, fallbackSelections))) continue;
    // A task waiting for a free window slot stays pending and lets other work run.
    if (constraints.nativeFull && opensNativeWindow(options, task, candidate.agent) && await constraints.nativeFull(tasks)) {
      limitedTaskId ??= task.id;
      continue;
    }
    return { selected: { task, ...candidate }, pendingCount: pending.length };
  }
  return { selected: null, pendingCount: pending.length, limitedTaskId };
}

// Existing external/Desktop reservations are excluded by selectedFor. A CLI profile
// selects settings for a new interactive window; that window claims its own work.
function opensNativeWindow(options, task, agent) {
  return options.native !== false && agent.runtime === "cli" && ["claude", "codex"].includes(agent.agentType);
}

// A slot is held by a window opened through openNativeTask (request IDs from nativeRequestId
// start with "native-") while an unfinished task (not completed or cancelled) is still reserved to it
// and its process is not known to have exited. Blocked, unconfirmed and not-yet-claimed windows keep
// their slot until their task finishes, the reservation moves, or the window exits. Windows that
// cannot be listed are not counted as free.
async function nativeWindowsFull(options, tasks, dependencies) {
  let terminals;
  try {
    ({ terminals } = await (dependencies.listTerminals ?? listTerminals)(options.root, options.project, dependencies));
  } catch { return true; }
  const used = terminals.filter((terminal) => terminal.createRequestId?.startsWith("native-") && terminal.observation?.state !== "exited"
    && tasks.some((task) => task.targetAgentId === terminal.agentId && !["completed", "cancelled"].includes(task.status))).length;
  return used >= (options.nativeMaxWindows ?? DEFAULT_NATIVE_MAX_WINDOWS);
}

// Counts terminals at most once per scheduling pass.
function nativeLimit(options, dependencies) {
  let full;
  return (tasks) => full ??= nativeWindowsFull(options, tasks, dependencies);
}

// Parallel passes count and open windows one at a time so they cannot overshoot the cap.
let nativeSlot = Promise.resolve();
function withNativeSlot(work) {
  const run = nativeSlot.then(work);
  nativeSlot = run.catch(() => {});
  return run;
}

async function openNativeWindow(options, task, agent, channelId, channelRevision, dependencies) {
  const { root, project } = options;
  // Coordination windows work in their own cwd, as scripts/open-claude-task.mjs opens them.
  if (task.kind !== "coordination") {
    try {
      task = await prepareTaskWorkspace(root, { project, taskId: task.id });
    } catch {
      await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", dispatchBlocked: true, nextAction: "Workspace preparation failed. Check the source repository, base ref, and worktree state." });
      return { action: "blocked", taskId: task.id, code: "workspace" };
    }
  }
  let opened, failure;
  try {
    opened = await (dependencies.openNativeTask ?? openNativeTask)(root, {
      project, taskId: task.id, dispatchKey: task.revision, title: task.title, cwd: task.workspacePath ?? task.cwd, channelId: channelId ?? undefined,
      agentType: agent.agentType, model: agent.model ?? null,
      ...(agent.agentType === "claude"
        ? { effort: options.nativeEffort ?? undefined, permissionMode: options.nativePermissionMode ?? (task.kind === "review" ? "plan" : "default") }
        : { effort: options.nativeCodexEffort ?? undefined, sandbox: options.nativeSandbox ?? (task.kind === "review" ? "read-only" : "workspace-write"), approvalPolicy: options.nativeApprovalPolicy ?? "on-request" }),
      assignment: { agentId: agent.agentId, agentRevision: agent.revision, taskRevision: task.revision, channelId, channelRevision },
      ...((agent.agentType === "claude" ? options.nativeClaudeStartup : options.nativeCodexStartup) !== undefined
        ? { startup: agent.agentType === "claude" ? options.nativeClaudeStartup : options.nativeCodexStartup } : {}),
      ...(options.nativeAutoCompactTokens !== undefined ? { autoCompactTokens: options.nativeAutoCompactTokens } : {}),
    }, dependencies);
  } catch (error) { failure = error; }
  const latest = await getTask(root, project, task.id);
  const terminal = opened?.terminal;
  if (terminal?.observation?.code === "task_reserved") return { action: "contended", taskId: task.id };
  if (terminal && latest.targetAgentId === terminal.agentId) {
    if (opened.action === "attention_required" && terminal.status === "error") {
      // Known not launched: release the reservation and ask the controller.
      if (latest.status !== "pending") return { action: "contended", taskId: task.id };
      await updateTask(root, { project, taskId: task.id, expectedRevision: latest.revision, status: "blocked", needsInput: true, targetAgentId: task.targetAgentId ?? null, dispatchBlocked: true,
        summary: "The visible CLI window did not start. No model was started and no attempt was spent.",
        nextAction: `Check the terminal host and visible-window settings or the CLI list. ${REOPEN_NOTE}` });
      return { action: "blocked", taskId: task.id, code: "native_not_launched", terminalId: terminal.id };
    }
    if (opened.action === "attention_required") {
      if (latest.replyToAgentId) await sendMessage(root, { project, fromAgentId: "bridge-coordinator", toAgentId: latest.replyToAgentId, taskId: task.id, kind: "question",
        body: `The visible window for ${task.id} may not have started. It stays reserved to ${terminal.agentId}; inspect terminal ${terminal.id} before continuing elsewhere.` });
      return { action: "needs_attention", taskId: task.id, code: "native_launch_unconfirmed", terminalId: terminal.id };
    }
    return { action: "opened_native", taskId: task.id, agentId: terminal.agentId, terminalId: terminal.id };
  }
  if (latest.status !== "pending" || latest.revision !== task.revision) return { action: "contended", taskId: task.id };
  await updateTask(root, { project, taskId: task.id, expectedRevision: latest.revision, status: "blocked", needsInput: true, dispatchBlocked: true,
    summary: "The visible CLI window could not be opened. No model was started and no attempt was spent.",
    nextAction: `Check the saved channel, workspace and visible-window settings or the CLI list. ${REOPEN_NOTE}` });
  return { action: "blocked", taskId: task.id, code: failure?.code ?? "native_open_unconfirmed" };
}

const NATIVE_UNCONFIRMED_GRACE_MS = 120000;
const NATIVE_UNCLAIMED_GRACE_MS = 900000;

// A window that exits, cannot be confirmed, or never claims its reserved task must not keep the
// task pending with only an unread notice. The task becomes blocked for its controller, which wakes
// it. An exited window also releases the reservation and its slot; a window that may still be open
// keeps both, so two windows never hold the same task. A task with earlier attempts (recovery,
// requested changes, deferred completion) keeps its next action; the guidance goes in the summary.
async function releaseStalledNativeWindows(options, dependencies) {
  const { root, project } = options;
  const now = (dependencies.now ?? Date.now)();
  const reserved = (await listTasks(root, project, { status: "pending" })).filter((task) => /^terminal-(claude|codex)-/.test(task.targetAgentId ?? "")
    && (options.taskId ? task.id === options.taskId : recentDispatch(task, automaticDeliveryAfter(now))));
  if (!reserved.length) return;
  let terminals;
  try {
    ({ terminals } = await (dependencies.listTerminals ?? listTerminals)(root, project, dependencies));
  } catch { return; }
  const targets = new Set(reserved.map(task => task.targetAgentId));
  const claims = (await listTasks(root, project, { status: "in_progress" })).filter(task => targets.has(task.assignedAgentId));
  const busy = new Set((await blockingClaims(root, claims, dependencies)).map(task => task.assignedAgentId));
  for (const task of reserved) {
    const terminal = terminals.find((entry) => entry.createRequestId?.startsWith("native-") && entry.agentId === task.targetAgentId);
    if (!terminal) continue;
    const { state } = terminal.observation ?? {};
    const launchedAt = terminal.launchTaskId === task.id ? Date.parse(terminal.launchRequestedAt ?? "") : NaN;
    const claimed = task.execution?.agentId === terminal.agentId
      && !(Date.parse(task.execution.startedAt) < launchedAt);
    // Measure from the later of the launch and the task's latest return to pending; notes move neither.
    const since = Date.parse(task.pendingSince ?? task.updatedAt);
    const age = now - (Number.isFinite(launchedAt) ? Math.max(since, launchedAt) : since);
    const exited = state === "exited";
    // A window still working on another task picks up later work when it finishes.
    if (!exited && !claimed && terminal.launchTaskId !== task.id && busy.has(terminal.agentId)) continue;
    const unconfirmed = state === "unknown" && age >= NATIVE_UNCONFIRMED_GRACE_MS;
    const unclaimed = ["starting", "running"].includes(state) && age >= NATIVE_UNCLAIMED_GRACE_MS;
    if (!exited && !unconfirmed && !unclaimed) continue;
    const window = `The visible CLI window (terminal ${terminal.id})`;
    const earlier = task.attempts > 0 ? ` ${task.attempts} earlier attempt${task.attempts === 1 ? " is" : "s are"} recorded.` : " No attempt was spent.";
    const outcome = claimed
      ? `${window} worked on attempt ${task.execution.attempt ?? task.attempts} and ${exited ? "exited" : unconfirmed ? "can no longer be confirmed as running" : "has not claimed this task again"} after it returned to pending. Its saved work stays in the workspace.`
      : exited ? `${window} exited without claiming this task.${earlier}`
        : unconfirmed ? `${window} could not be confirmed as running and has not claimed this task.${earlier}`
          : `${window} has not claimed this task.${earlier}`;
    const guidance = exited ? REOPEN_NOTE
      : `This task stays reserved to ${terminal.agentId}. Inspect terminal ${terminal.id} in the CLI list. If that window is running, set the task back to pending without changing targetAgentId so it can claim it; if no window is running, set it back to pending with targetAgentId null to open a new window, or explicitly continue it on another agent.`;
    const keepNextAction = task.attempts > 0 && task.nextAction;
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", needsInput: true, dispatchBlocked: true,
      ...(exited ? { targetAgentId: null } : {}),
      ...(keepNextAction ? { summary: `${outcome} ${guidance}` } : { summary: outcome, nextAction: guidance }),
    }).catch(() => {});
  }
}

// Native executors report before configured checks run. With no reply controller,
// the coordinator owns this step just as it does for headless workers. Results
// addressed to a controller retain their existing explicit settlement protocol.
async function settleUnownedNativeResult(options, dependencies) {
  if (options.selectedAgentId) return null;
  const after = automaticDeliveryAfter((dependencies.now ?? Date.now)());
  const tasks = (await listTasks(options.root, options.project, { status: "awaiting_review" }))
    .filter(task => !task.replyToAgentId && task.execution?.runtime === "external"
      && task.settlement?.state === "checks_pending" && (options.taskId ? task.id === options.taskId
        : Date.parse(task.settlement.reportedAt ?? task.outcomeAt ?? task.updatedAt) > after));
  if (!tasks.length) return null;
  if (!options.execute) return { action: "would_settle_native", taskId: tasks[0].id };
  const observations = await observeExecutions(tasks);
  const task = tasks.find((candidate, index) => !observations[index].worker.alive);
  // A surviving check lease must not hold up unrelated pending workflows.
  if (!task) return null;
  try {
    const settled = await (dependencies.settleNativeTask ?? settleNativeTask)(options.root,
      { project: options.project, taskId: task.id, expectedRevision: task.revision }, { ...dependencies, signal: options.signal });
    return { action: settled.status, ...settled };
  } catch (error) {
    if (error.code === "LOCK_BUSY" || /revision conflict/i.test(error.message)) return { action: "contended", taskId: task.id };
    return { action: "needs_attention", taskId: task.id, code: "native_settlement_unconfirmed" };
  }
}

export async function schedulePass(options, dependencies = {}) {
  const { root, project, execute = false } = options;
  const claim = dependencies.claimTask || claimTask;
  if (execute && options.bootstrap) await bootstrap(root, project);
  if (execute) await recoverInterruptedTasks(root, project, { taskId: options.taskId, automatic: true });
  // A parallel pass releases stalled windows once before it selects work for its sub-passes.
  if (execute && !options.stalledWindowsReleased) await releaseStalledNativeWindows(options, dependencies);
  const settlement = await settleUnownedNativeResult(options, dependencies);
  if (settlement) return settlement;
  const { selected, limitedTaskId, pendingCount } = await selectPending(root, project, options, { agentId: options.selectedAgentId, now: dependencies.now,
    nativeFull: options.native !== false ? nativeLimit(options, dependencies) : undefined });
  if (!selected) {
    if (limitedTaskId) return { action: "native_window_limit", taskId: limitedTaskId };
    if (options.selectedAgentId) return { action: "contended", taskId: options.taskId };
    return { action: pendingCount ? "waiting_for_channel" : "idle" };
  }
  const { task, agent, parentType } = selected;
  const visible = opensNativeWindow(options, task, agent);
  if (!execute) return visible ? { action: "would_open_native", taskId: task.id } : { action: "would_claim", taskId: task.id, agentId: agent.agentId };
  if ((options.selectedAgentRevision !== undefined && agent.revision !== options.selectedAgentRevision)
    || (options.selectedAgentId && task.targetAgentId && task.targetAgentId !== options.selectedAgentId)) {
    return { action: "contended", taskId: task.id };
  }
  const channelSettings = await getCliChannelSettings(root, project);
  const channelId = agent.channel?.id ?? channelSettings.selections[agent.agentType] ?? null;
  if ((options.selectedChannelId !== undefined && channelId !== options.selectedChannelId)
    || (options.selectedChannelRevision !== undefined && channelSettings.revision !== options.selectedChannelRevision)) {
    return { action: "contended", taskId: task.id };
  }
  if (task.attempts >= task.maxAttempts) {
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", dispatchBlocked: true, nextAction: "Attempt budget exhausted." });
    return { action: "blocked", taskId: task.id, code: "attempt_budget" };
  }
  if (visible) {
    if (task.kind === "review" && task.requireCrossReview && task.parentTaskId && !parentType) {
      await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", needsInput: true, dispatchBlocked: true,
        summary: "Cross-provider review is blocked because the older implementation has no recorded execution identity.",
        nextAction: "Rerun the implementation so its terminal and provider are recorded, then resume this review." });
      return { action: "blocked", taskId: task.id, code: "missing_execution_metadata" };
    }
    return withNativeSlot(async () => await nativeWindowsFull(options, await listTasks(root, project), dependencies)
      ? { action: "native_window_limit", taskId: task.id } : openNativeWindow(options, task, agent, channelId, channelSettings.revision, dependencies));
  }
  let preparedChannel;
  if (channelId) {
    try {
      preparedChannel = await (dependencies.prepareCliChannel ?? prepareCliChannel)({ agentType: agent.agentType, channelId, freshHome: true });
    } catch {
      await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", needsInput: true, dispatchBlocked: true,
        summary: "The selected CLI channel could not be prepared. No model was started and no attempt was spent.",
        nextAction: "Check the saved channel and local CLI installation, select a compatible channel in the panel, then explicitly continue this task." });
      return { action: "blocked", taskId: task.id, code: "invalid_cli_configuration" };
    }
  }
  let workerMayBeRunning = false;
  const runWorker = async input => {
    workerMayBeRunning = true;
    const result = await (dependencies.runWorker ?? executeWorker)(input);
    workerMayBeRunning = !result || result.code === "termination_unconfirmed";
    return result;
  };
  let outcome;
  try {
    outcome = await runHeadlessTask(options, selected, channelSettings, preparedChannel, claim, runWorker);
    return outcome;
  } finally {
    if (preparedChannel?.releaseWorkerHome) {
      const removed = !workerMayBeRunning && await preparedChannel.releaseWorkerHome();
      if (!removed && outcome) outcome.workerHomeRetained = true;
    }
  }
}

async function runHeadlessTask(options, selected, channelSettings, preparedChannel, claim, runWorker) {
  const { root, project } = options;
  let { task, agent, parent, parentType } = selected;
  try {
    task = await prepareTaskWorkspace(root, { project, taskId: task.id });
  } catch {
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", dispatchBlocked: true, nextAction: "Workspace preparation failed. Check the source repository, base ref, and worktree state." });
    return { action: "blocked", taskId: task.id, code: "workspace" };
  }
  try {
    task = await claim(root, { project, taskId: task.id, agentId: agent.agentId, expectedRevision: task.revision,
      expectedAgentRevision: options.selectedAgentRevision ?? agent.revision,
      ...(agent.channel ? {} : { expectedChannelRevision: options.selectedChannelRevision ?? channelSettings.revision }),
      channel: preparedChannel?.channel ?? agent.channel ?? null, runnerPid: process.pid });
  } catch (error) {
    if (error.code === "channel_revision_conflict" || /revision conflict|already in progress|not pending/i.test(error.message)) return { action: "contended", taskId: task.id };
    if (error.code === "missing_execution_metadata") {
      await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, status: "blocked", needsInput: true, dispatchBlocked: true,
        summary: "Cross-provider review is blocked because the older implementation has no recorded execution identity.",
        nextAction: "Rerun the implementation so its terminal and provider are recorded, then resume this review." });
      return { action: "blocked", taskId: task.id, code: error.code };
    }
    throw error;
  }
  const claimRevision = task.revision;
  const messages = await readMessages(root, { project, toAgentId: agent.agentId, taskId: task.id, targetSessionId: null,
    excludeStaleReplyNotices: true, automaticAfter: automaticDeliveryAfter(Date.now()) });
  const summaryBase = { taskId: task.id, agentId: agent.agentId };
  let currentProgress = null;
  const progressWriter = createProgressWriter((progress) => recordTaskProgress(root, {
    project, taskId: task.id, expectedRevision: claimRevision, attempt: task.attempts,
    runnerPid: process.pid, progress,
  }));
  const observeProgress = (progress) => {
    currentProgress = progress;
    progressWriter.push(progress);
  };
  const markProgress = (stage) => {
    const at = new Date().toISOString();
    const previous = currentProgress ?? {
      schemaVersion: 1, startedAt: task.execution?.startedAt ?? at,
      assistantMessages: 0, toolCalls: 0, resultSeen: false, events: [],
    };
    observeProgress({ ...previous, stage, updatedAt: at,
      elapsedMs: Math.max(0, Date.parse(at) - Date.parse(previous.startedAt)),
      events: [...previous.events, { sequence: (previous.events.at(-1)?.sequence ?? 0) + 1, at, category: stage }].slice(-80),
    });
  };
  let result;
  let before;
  try {
    before = await snapshotWorkspace(task);
    if (task.kind === "review" && parent?.workspaceSnapshot && before !== parent.workspaceSnapshot) {
      result = { ok: false, code: "implementation_snapshot_changed" };
    } else {
      await recordTaskRun(root, { project, taskId: task.id, agentId: agent.agentId, expectedRevision: claimRevision, runnerPid: process.pid, beforeSnapshot: before, terminalOutput: Boolean(options.terminalOutput) });
      const prompt = brief(task, agent, parent, messages, before);
      result = await runWorker({
        agent: { ...agent, model: task.execution.model }, task, prompt, preparedChannel,
        timeoutMs: options.timeoutMs ?? 1800000, signal: options.signal,
        onSpawn: (workerPid, settings) => recordTaskWorker(root, { project, taskId: task.id, agentId: agent.agentId, expectedRevision: claimRevision, runnerPid: process.pid, workerPid, settings }),
        onProgress: observeProgress, terminalOutput: Boolean(options.terminalOutput),
      });
      if (result.progress) observeProgress(result.progress);
    }
  } catch {
    result = { ok: false, code: "worker_exception" };
  }
  await progressWriter.flush();
  const latest = await getTask(root, project, task.id);
  // A reply-routing transfer during the run keeps the claim; any other change does not.
  if (leaseRevision(latest) !== claimRevision || latest.status !== "in_progress") {
    return { action: "needs_attention", ...summaryBase, code: "task_changed_during_run" };
  }
  if (!result.ok) {
    let reviewChanged = false;
    if (task.kind === "review" && before) {
      try { reviewChanged = await snapshotWorkspace(task) !== before; }
      catch { reviewChanged = true; }
    }
    const retry = task.attempts < latest.maxAttempts && !reviewChanged && !["termination_unconfirmed", "cancelled", "lease_failed", "implementation_snapshot_changed"].includes(result.code);
    markProgress(["termination_unconfirmed", "cancelled", "lease_failed"].includes(result.code) ? "interrupted" : "failed");
    await progressWriter.flush();
    await recordAgentFailure(root, { project, agentId: agent.agentId, code: result.code || "channel_error" });
    await updateTask(root, {
      project, taskId: task.id, expectedRevision: task.revision, agentId: agent.agentId, leaseRunnerPid: process.pid,
      finishedRunnerPid: result.code === "termination_unconfirmed" ? undefined : process.pid,
      status: retry ? "pending" : "blocked", nextAttemptAt: null,
      summary: "Worker did not return a valid completed result. Code: " + (result.code || "channel_error"),
      verification: result.diagnostics ? "CLI diagnostic metadata: " + JSON.stringify(result.diagnostics) : undefined,
      nextAction: retry ? "Inspect partial work and continue using an available channel." : "Inspect the saved work and stopped worker before explicitly resuming this task.",
    });
    return { action: retry ? "retry_scheduled" : "blocked", ...summaryBase, code: result.code, ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}) };
  }
  const response = result.result;
  let after;
  let checks = [];
  markProgress("verifying");
  try {
    after = await snapshotWorkspace(task);
    if (task.kind === "review" && (after !== before || response.reviewedSnapshot !== before)) {
      result = { ok: false, code: "review_snapshot_mismatch" };
    } else if (!["blocked", "needs_input"].includes(response.outcome) && task.kind !== "review") {
      checks = await runChecks(task, options.signal, { onSpawn: (workerPid) => recordTaskWorker(root, { project, taskId: task.id, expectedRevision: claimRevision, runnerPid: process.pid, workerPid, role: "check" }) });
      after = await snapshotWorkspace(task);
    }
  } catch {
    result = { ok: false, code: "verification_error" };
  }
  const checksUnconfirmed = checks.some((check) => check.code === "termination_unconfirmed");
  if (!result.ok) {
    markProgress("failed");
    await progressWriter.flush();
    await updateTask(root, { project, taskId: task.id, expectedRevision: task.revision, agentId: agent.agentId, leaseRunnerPid: process.pid,
      finishedRunnerPid: checksUnconfirmed ? undefined : process.pid,
      status: "blocked", summary: "Verification could not establish a stable result.", nextAction: result.code });
    return { action: "blocked", ...summaryBase, code: result.code };
  }
  const checksPass = checks.every((check) => check.exitCode === 0 && check.code === "ok");
  const checksInterrupted = checks.some((check) => ["termination_unconfirmed", "cancelled", "lease_failed"].includes(check.code));
  if (!checksPass) await recordAgentFailure(root, { project, agentId: agent.agentId, code: "verification_failed" });
  const verification = [
    "Worker report: " + response.verification,
    result.diagnostics ? "CLI diagnostic metadata: " + JSON.stringify(result.diagnostics) : "",
    "Coordinator checks: " + (checks.length ? JSON.stringify(checks) : "none configured"),
    "Workspace snapshot: " + after,
    task.kind === "review" ? "Review mode: " + (!parentType ? "independent fresh session" : parentType === agent.agentType ? "same-provider fresh session" : "cross-provider fresh session") : "",
  ].filter(Boolean).join("\n");
  let status;
  let decision;
  if (["blocked", "needs_input"].includes(response.outcome) || checksInterrupted) status = "blocked";
  else if (task.kind === "review") {
    status = "completed";
    decision = response.outcome === "approved" && checksPass ? "approved" : "changes_requested";
  } else if (response.outcome === "done" && checksPass) status = "completed";
  else status = task.attempts < latest.maxAttempts ? "pending" : "blocked";
  markProgress(status === "completed" ? "completed" : checksInterrupted ? "interrupted" : "failed");
  await progressWriter.flush();
  const changed = await updateTask(root, {
    project, taskId: task.id, expectedRevision: task.revision, agentId: agent.agentId, leaseRunnerPid: process.pid,
    finishedRunnerPid: checksUnconfirmed ? undefined : process.pid,
    sender: agent.agentType, status, summary: response.summary, verification,
    reviewDecision: decision, nextAttemptAt: null, workspaceSnapshot: after,
    needsInput: response.outcome === "needs_input",
    nextAction: !checksPass ? "Fix the failing configured checks, then resubmit." : ["blocked", "needs_input"].includes(response.outcome) ? response.summary.slice(0, 4000) : "",
  }, { workerMessageIds: messages.map(message => message.id) });
  const currentAgent = (await listAgents(root, project)).find((item) => item.agentId === agent.agentId);
  if (currentAgent?.revision === agent.revision) {
    await setAgentStatus(root, { project, agentId: agent.agentId, status: agent.status, quality: agent.quality, note: "Last worker returned a valid result." });
  }
  const completedDecision = changed.packet?.metadata?.reviewDecision ?? (changed.task.status === "completed" ? changed.task.reviewDecision : null);
  if (completedDecision === "changes_requested" && parent?.assignedAgentId) {
    await recordAgentFailure(root, { project, agentId: parent.assignedAgentId, code: "review_changes_requested" });
  }
  return { action: completedDecision === "changes_requested" ? "changes_requested" : changed.task.status, ...summaryBase, reviewMode: task.kind === "review" ? (!parentType ? "independent" : parentType === agent.agentType ? "same_provider" : "cross_provider") : undefined };
}

// Opt-in parallel pass for independent workflows. The default coordinator path
// remains serial; each selected task still uses schedulePass for its full lease
// and verification lifecycle.
export async function scheduleParallelPass(options, dependencies = {}) {
  const parallelism = options.parallelism ?? 1;
  if (!options.execute || parallelism <= 1) return schedulePass(options, dependencies);
  if (options.bootstrap) await bootstrap(options.root, options.project);
  await recoverInterruptedTasks(options.root, options.project, { taskId: options.taskId, automatic: true });
  await releaseStalledNativeWindows(options, dependencies);
  const settlement = await settleUnownedNativeResult(options, dependencies);
  if (settlement) return settlement;
  const channelSettings = await getCliChannelSettings(options.root, options.project);
  const workflowIds = new Set();
  const agentIds = new Set();
  const channelKeys = new Set();
  const selected = [];
  const nativeFull = options.native !== false ? nativeLimit(options, dependencies) : undefined;
  let pendingCount = 0;
  let limitedTaskId = null;
  for (let index = 0; index < parallelism; index++) {
    const pick = await selectPending(options.root, options.project, options, {
      workflowIds, agentIds, channelKeys, fallbackSelections: channelSettings.selections, nativeFull, now: dependencies.now,
    });
    pendingCount = Math.max(pendingCount, pick.pendingCount);
    limitedTaskId ??= pick.limitedTaskId;
    if (!pick.selected) break;
    selected.push(pick.selected);
    workflowIds.add(pick.selected.task.workflowId);
    agentIds.add(pick.selected.agent.agentId);
    channelKeys.add(channelKeyFor(pick.selected.agent, channelSettings.selections));
  }
  if (!selected.length) return limitedTaskId ? { action: "native_window_limit", taskId: limitedTaskId } : { action: pendingCount ? "waiting_for_channel" : "idle" };
  const runPass = dependencies.schedulePass ?? schedulePass;
  const results = await Promise.all(selected.map(({ task, agent }) => runPass({ ...options, taskId: task.id,
    selectedAgentId: agent.agentId, selectedAgentRevision: agent.revision,
    selectedChannelId: agent.channel?.id ?? channelSettings.selections[agent.agentType] ?? null,
    selectedChannelRevision: agent.channel ? undefined : channelSettings.revision,
    parallelism: 1, bootstrap: false, stalledWindowsReleased: true }, dependencies)));
  return { action: "parallel", results };
}

async function projects(options) {
  if (options.project) return [options.project];
  const entries = await readdir(options.root, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return entries.filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name))
    .map((entry) => entry.name).filter((name) => existsSync(path.join(options.root, name, "workflow-state.json")) || existsSync(path.join(options.root, name, "tasks")));
}

export async function runCoordinator(options) {
  const lockPath = path.join(options.root, ".coordinator.lock");
  let release = null;
  if (options.execute) {
    await mkdir(options.root, { recursive: true });
    release = await acquireDirectoryLock(lockPath, { waitMs: 0, metadata: { project: options.project, allProjects: Boolean(options.allProjects) } });
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let passes = 0;
  let lastEvent = "";
  try {
    do {
      for (const project of await projects(options)) {
        if (controller.signal.aborted) break;
        const result = options.parallelism > 1
          ? await scheduleParallelPass({ ...options, project, signal: controller.signal })
          : await schedulePass({ ...options, project, signal: controller.signal });
        const event = JSON.stringify({ project, ...result });
        if (event !== lastEvent || !["idle", "waiting_for_channel", "native_window_limit"].includes(result.action)) {
          console.log(JSON.stringify({ at: new Date().toISOString(), ...JSON.parse(event) }));
          lastEvent = event;
        }
      }
      passes++;
      if (options.once || (!options.watch && passes >= options.maxTurns) || controller.signal.aborted) break;
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); controller.signal.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, options.intervalMs);
        controller.signal.addEventListener("abort", done, { once: true });
      });
    } while (!controller.signal.aborted);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    if (release) await release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log(`node src/coordinator.mjs --project ID | --all-projects [--bootstrap --execute --watch]
Default: read-only scheduling preview. --execute opens visible Claude/Codex windows for selected CLI profiles, including reviews.
Windows claim their own tasks; existing external/Desktop reservations stay with their owners. --headless selects background workers.
--native-effort and --native-permission-mode apply only to Claude; default permission is default (plan for reviews).
--native-codex-effort, --native-sandbox and --native-approval-policy apply only to Codex; defaults are workspace-write (read-only for reviews), on-request.
Effort follows the CLI default unless specified. --native-auto-compact-tokens optionally sets the new window's threshold.
--native-claude-startup and --native-codex-startup accept the window startup JSON choices; omitted choices remain manual.
--native-max-windows (1-16, default 2) caps unfinished task windows per project; further tasks stay pending.
--once runs one pass; --max-turns caps passes outside watch mode; --parallelism allows independent workflows (1-8).
--timeout-ms bounds headless workers; --root selects the bridge store.
--terminal-output opts headless workers into a bounded, masked public assistant output log; work content may appear in it.`);
    else await runCoordinator(options);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
