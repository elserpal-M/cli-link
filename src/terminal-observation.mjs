import { createHash, randomUUID } from "node:crypto";
import { open, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { currentHookBudget, requireHookTime } from "./hook-budget.mjs";
import { readCommittedMetadata, workflowFileVersion } from "./workflow-snapshot.mjs";
import { automaticDeliveryAfter, messageReadHint, selectWorkflowMessages, staleReplyNotice } from "./workflow-messages.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const TOOL = /^[a-z][a-z0-9_.:-]{0,159}$/i;
const MAX_PENDING = 50;
const MAX_ACTIVITY_BYTES = 65536;
const phases = new Set(["working", "idle", "needs_input", "error", "exited"]);
const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
  "PermissionRequest", "Notification", "Stop", "StopFailure", "PreCompact", "PostCompact", "SessionEnd"];
const contextEvents = new Set(["SessionStart", "UserPromptSubmit", "PreInvocation", "PostToolUse", "PostToolUseFailure", "Stop"]);
const compactionEvents = new Set(["PreCompact", "PostCompact"]);
const compactionTriggers = new Set(["auto", "manual"]);
const notificationTypes = new Set(["permission_prompt", "idle_prompt", "elicitation_dialog", "elicitation_url_dialog"]);

// Native Codex compaction hooks identify children with agent_id even when they share the root
// session_id. The common ownership checks below reject those child events before observation.
// https://developers.openai.com/codex/hooks documents the payload fields used here.
const codexEvents = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse",
  "PermissionRequest", "Stop", "PreCompact", "PostCompact", "Interrupt", "SessionEnd"];
const agents = {
  claude: { source: "claude_hook", events, reminders: true, failures: true },
  codex: { source: "codex_hook", events: codexEvents, reminders: false, failures: false },
  antigravity: { source: "antigravity_hook", events: ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop", "StopFailure", "Interrupt"], reminders: true, failures: true },
};
const supported = (record) => agents[record?.agentType] ?? null;
// Claude reports StopFailure; agy's Stop(ERROR) is adapted to the same internal
// event. Codex recovery uses turn metadata and its queue in codex-recovery.mjs.
export const supportsRecovery = (agentType) => agents[agentType]?.failures === true;
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
const absolute = (value) => typeof value === "string" && path.isAbsolute(value);
const pathKey = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const withinDirectory = (directory, cwd) => {
  const relative = path.relative(pathKey(directory), pathKey(cwd));
  return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
async function inObservedDirectory(cwd, directory) {
  if (pathKey(cwd) === pathKey(directory)) return true;
  if (!withinDirectory(directory, cwd)) return false;
  // A real child directory is part of the same workspace; a junction escaping it is not.
  try {
    const [resolvedDirectory, resolvedCwd] = await Promise.all([realpath(directory), realpath(cwd)]);
    return withinDirectory(resolvedDirectory, resolvedCwd);
  } catch { return false; }
}
const activityName = record => record.agentType === "codex" && valid(record.activityStoreId, UUID)
  ? `bridge-activity-${record.activityStoreId}` : "bridge-activity";
export const activityFileName = record => activityName(record) + ".json";
export const activityLockPath = record => path.join(record.homeDirectory, "." + activityName(record) + ".lock");
const activityPath = record => path.join(record.homeDirectory, activityFileName(record));
const expectedSession = (record) => record.nativeSessionId ?? record.candidateSessionId;
const instructionKey = (item) => `${item.taskId}/${item.instructionId}`;
const ids = (items) => Array.isArray(items) ? [...new Set(items.filter((item) => valid(item, ID)))].slice(0, MAX_PENDING) : [];
const timestamp = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) ? value : null;
const array = (value) => Array.isArray(value) ? value : [];

function validIdentity(identity) {
  return object(identity) && valid(identity.project, PROJECT) && valid(identity.terminalId, UUID) && valid(identity.runId, UUID);
}

function validRecord(record, identity) {
  const agent = supported(record);
  if (!object(record) || record.schemaVersion !== 1 || !agent) return false;
  const session = expectedSession(record);
  // A Codex record learns its native session ID asynchronously from its own session file,
  // so that identity may still be unknown during the first turn of a new session.
  return record.id === identity.terminalId && record.project === identity.project && record.runId === identity.runId
    && valid(record.agentId, ID) && (session === null ? ["codex", "antigravity"].includes(record.agentType) : valid(session, UUID))
    && absolute(record.homeDirectory) && absolute(record.cwd);
}

// The run binds observations to this launch. Until native discovery completes, the activity
// lock below also pins the first observed session, excluding sessions already abandoned.
function ownedSession(record, sessionId) {
  if (!valid(sessionId, UUID)) return false;
  const session = expectedSession(record);
  if (session !== null) return sessionId === session;
  return ["codex", "antigravity"].includes(record.agentType) && !array(record.previousNativeSessionIds).includes(sessionId);
}

async function readRecord(root, identity) {
  try {
    const record = JSON.parse(await readFile(path.join(root, ".runtime", "terminals", identity.project, `${identity.terminalId}.json`), "utf8"));
    return validRecord(record, identity) ? record : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

// Link a clean Codex SessionEnd to the immediately preceding observation
// without copying its mailbox, approval or tool metadata into the exit.
export const activityVersion = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function readActivityFile(record, { includePreviousIdentities = false } = {}) {
  let handle;
  try {
    handle = await open(activityPath(record), "r");
    const bytes = Buffer.alloc(MAX_ACTIVITY_BYTES + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_ACTIVITY_BYTES) return null;
    const value = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    return object(value) && value.schemaVersion === 1 && value.terminalId === record.id
      && valid(value.runId, UUID) && valid(value.sessionId, UUID)
      && (includePreviousIdentities || value.runId === record.runId && ownedSession(record, value.sessionId)) ? value : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  } finally { await handle?.close(); }
}

function pendingInstructions(value) {
  return Array.isArray(value) ? value.filter((item) => object(item) && valid(item.taskId, ID) && valid(item.instructionId, ID))
    .slice(0, MAX_PENDING).map((item) => ({ taskId: item.taskId, instructionId: item.instructionId })) : [];
}

// Keep only an observed lifecycle and its time. Summaries and custom instructions are private
// hook input and must never be persisted, returned to the panel or replayed as task context.
function publicCompaction(value) {
  if (!object(value) || !["started", "completed"].includes(value.state)
    || !["auto", "manual", "unknown"].includes(value.trigger) || !timestamp(value.updatedAt)) return null;
  return { state: value.state, trigger: value.trigger, updatedAt: value.updatedAt };
}

const compactedSession = (event) => event.hook_event_name === "SessionStart" && event.source === "compact";
const completedCompaction = (event) => event.hook_event_name === "PostCompact" || compactedSession(event);

function observeCompaction(event, previous, at) {
  const carried = publicCompaction(previous?.compaction);
  const resumePhase = compactionEvents.has(previous?.event) && phases.has(previous?.compaction?.resumePhase)
    ? previous.compaction.resumePhase : previous?.phase ?? (event.trigger === "auto" ? "working" : "idle");
  if (compactionEvents.has(event.hook_event_name)) return {
    state: event.hook_event_name === "PreCompact" ? "started" : "completed", trigger: event.trigger, updatedAt: at,
    resumePhase,
  };
  // The root SessionStart(source=compact) is itself a completion receipt. When the preceding
  // Pre/Post hook was missed, do not guess whether the user or the native threshold initiated it.
  if (compactedSession(event)) return { state: "completed", resumePhase,
    trigger: compactionEvents.has(previous?.event) ? carried?.trigger ?? "unknown" : "unknown", updatedAt: at };
  return carried;
}

function phaseFor(event, previous, compaction) {
  if (completedCompaction(event)) return compaction?.resumePhase ?? previous?.phase ?? "idle";
  switch (event.hook_event_name) {
    // Codex reports an interrupted turn instead of a failed one; it has no StopFailure equivalent.
    case "SessionStart": case "Stop": case "Interrupt": return "idle";
    case "SessionEnd": return "exited";
    case "StopFailure": return "error";
    case "PermissionRequest": return "needs_input";
    case "Notification": return event.notification_type === "idle_prompt" ? "idle" : "needs_input";
    default: return "working";
  }
}

async function terminalTasks(root, record, deps) {
  return (await (deps.listTasks ?? (await import("./workflow.mjs")).listTasks)(root, record.project)).filter((task) => task.project === record.project
    && valid(task.id, ID) && task.status !== "cancelled"
    && (task.assignedAgentId ? task.assignedAgentId === record.agentId : task.targetAgentId === record.agentId));
}

// Pin the committed mailbox generation and the window fields used to select it.
const mailboxSource = (record, version) => JSON.stringify([version, record.agentId, expectedSession(record),
  record.launchTaskId, record.launchRequestedAt]);

function canReuseMailbox(record, event, previous) {
  const name = event.hook_event_name;
  if (name === "SessionStart" || previous?.sessionId !== event.session_id || previous.runId !== record.runId) return false;
  if (record.agentType === "codex") return true;
  if (!["PreInvocation", "PostToolUse", "PostToolUseFailure"].includes(name)) return false;
  return ids(previous.pendingMessageIds).every(id => array(previous.remindedMessageIds).includes(id))
    && pendingInstructions(previous.pendingInstructionIds).every(item => array(previous.remindedInstructionIds).includes(instructionKey(item)));
}

async function inPreparedTaskDirectory(cwd, tasks) {
  for (const task of tasks) {
    if (absolute(task.cwd) && absolute(task.workspacePath) && pathKey(task.cwd) === pathKey(task.workspacePath)
      && await inObservedDirectory(cwd, task.workspacePath)) return true;
  }
  return false;
}

async function mailbox(root, record, deps, tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const read = deps.readMessages ?? (await import("./workflow.mjs")).readMessages;
  const automaticAfter = automaticDeliveryAfter((deps.now ?? Date.now)());
  const scope = { project: record.project, toAgentId: record.agentId, includeBroadcast: false, limit: MAX_PENDING, automaticAfter,
    excludeStaleReplyNotices: true, targetSessionId: record.nativeSessionId ?? record.candidateSessionId ?? null };
  const current = byId.size ? await read(root, { ...scope, taskIds: [...byId.keys()] }) : [];
  const direct = await read(root, scope);
  const all = await (deps.listTasks ?? (await import("./workflow.mjs")).listTasks)(root, record.project);
  const messages = [...new Map([...current, ...direct].map(message => [message.id, message])).values()].filter((message) => message.project === record.project
      && message.toAgentId === record.agentId && message.status === "unread" && valid(message.id, ID) && !staleReplyNotice(message, all)
      // This exact notice is already represented by the native startup prompt.
      // Later ready events, questions and revisions still need normal delivery.
      && !(message.taskId === record.launchTaskId && message.fromAgentId === "bridge-coordinator"
        && message.kind === "status" && message.event === "task_ready"
        && Date.parse(message.createdAt) <= Date.parse(record.launchRequestedAt))
      && (message.taskId == null || valid(message.taskId, ID)))
    .slice(0, MAX_PENDING).map((message) => ({ taskId: message.taskId ?? null, id: message.id, createdAt: message.createdAt }));
  const instructions = tasks.filter((task) => task.status === "in_progress" && task.assignedAgentId === record.agentId
    && (!task.run?.terminalId || task.run.terminalId === record.id && task.run.runId === record.runId)
    && task.execution?.agentId === record.agentId && task.execution.attempt === task.attempts
    && Number.isInteger(task.revision) && task.revision > 0 && Number.isInteger(task.attempts) && task.attempts > 0)
    .flatMap((task) => array(task.instructions).filter((item) => item.status === "queued" && valid(item.requestId, ID)
      && (!item.createdAt || Date.parse(item.createdAt) > automaticAfter))
      .map((item) => ({ taskId: task.id, instructionId: item.requestId }))).slice(0, MAX_PENDING);
  return { tasks: byId, messages, instructions };
}

function reminder(record, pending, previous, eventName) {
  const reset = record.agentType !== "antigravity" && (eventName === "UserPromptSubmit" || eventName === "SessionStart");
  const atStop = eventName === "Stop";
  // Remind once at a tool boundary, then once at Stop if the owner has not confirmed receipt.
  const alreadyMessages = new Set(reset ? [] : array(previous?.[atStop ? "stopRemindedMessageIds" : "remindedMessageIds"]));
  const alreadyInstructions = new Set(reset ? [] : array(previous?.[atStop ? "stopRemindedInstructionIds" : "remindedInstructionIds"]));
  const messages = pending.messages.filter((item) => !alreadyMessages.has(item.id)).slice(0, 4);
  const instructions = pending.instructions.filter((item) => !alreadyInstructions.has(instructionKey(item))).slice(0, 4);
  const taskIds = [...new Set([...messages, ...instructions].map((item) => item.taskId))].slice(0, 3);
  const selectedMessages = messages.filter((item) => taskIds.includes(item.taskId));
  const selectedInstructions = instructions.filter((item) => taskIds.includes(item.taskId));
  if (!taskIds.length) return null;
  const lines = [`CLI Link project=${record.project}, agentId=${record.agentId}. Incorporate before receipt. Keep claim and attempt.`];
  if (selectedMessages.length) lines.push(messageReadHint(record.agentId, selectedMessages));
  if (selectedInstructions.length) lines.push("Read cli_link_get_task before cli_link_receive_task_instructions. Refresh on revision conflict.");
  for (const taskId of taskIds) {
    const taskMessages = selectedMessages.filter((item) => item.taskId === taskId);
    const taskInstructions = selectedInstructions.filter((item) => item.taskId === taskId);
    lines.push(taskId ? `taskId=${taskId}` : "Mailbox");
    if (taskMessages.length) lines.push(`unread message IDs ${taskMessages.map(item => item.id).join(", ")}`);
    if (taskInstructions.length) {
      const task = pending.tasks.get(taskId);
      lines.push(JSON.stringify({ expectedRevision: task.revision, expectedAttempt: task.attempts,
        instructionIds: taskInstructions.map(item => item.instructionId) }));
    }
  }
  return { text: lines.join("\n"), messages: selectedMessages, instructions: selectedInstructions, reset, atStop };
}

function validEvent(event, agent) {
  return agent !== null && agent.events.includes(event.hook_event_name)
    && (!compactionEvents.has(event.hook_event_name) || compactionTriggers.has(event.trigger))
    && (event.hook_event_name !== "Notification" || notificationTypes.has(event.notification_type));
}

// A synchronous CLI observation must not start workflow orchestration, trust
// discovery, approval handling or recovery. Load lifecycle services before the
// activity lock only for events/agents that actually need them.
const routineEvents = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure", "UserPromptSubmit",
  "PreCompact", "PostCompact", "Interrupt", "SessionEnd"]);

export async function observeTerminalEvent(root, identity, event, deps, loadLifecycle) {
  const none = { output: {}, resume: null };
  // A main session using --agent has agent_type too; only agent_id and a separate subagent
  // transcript identify a child thread. Codex subagent events are excluded by name as well.
  if (!absolute(root) || !validIdentity(identity) || !object(event) || event.agent_id || event.agent_transcript_path
    || !absolute(event.cwd)) return none;
  let at = new Date((deps.now ?? Date.now)()).toISOString();
  const routine = routineEvents.has(event.hook_event_name);
  let lifecycle = routine ? null : await loadLifecycle();
  if (event.hook_event_name === "SessionStart") await lifecycle.adoptClearedSession(root, identity, event, deps);
  let record = await readRecord(root, identity);
  if (!record || !validEvent(event, supported(record)) || !ownedSession(record, event.session_id)) return none;
  if (record.agentType === "antigravity" && event.nativeProcessToken !== record.nativeProcessToken) return none;
  if (supported(record).failures) lifecycle ??= await loadLifecycle();
  requireHookTime();
  const lock = activityLockPath(record);
  const launchDirectory = pathKey(record.cwd);
  const cwd = pathKey(event.cwd);
  const checkMailbox = record.agentType === "antigravity"
    ? ["SessionStart", "PreInvocation", "Stop"].includes(event.hook_event_name) : contextEvents.has(event.hook_event_name);
  // Copy feedback before locking the receipt. Routine events use only the
  // last atomic snapshot; claim-sensitive lifecycle decisions still synchronize.
  let feedbackAvailable = true, feedbackDeps = deps, reuseMailbox = false, mailboxGeneration = null;
  const readFeedback = async () => {
    const atLaunch = await inObservedDirectory(cwd, record.cwd);
    if ((atLaunch && !checkMailbox && event.hook_event_name !== "StopFailure") || deps.listTasks || deps.readMessages) return;
    let signal;
    try {
      const version = atLaunch && checkMailbox ? await workflowFileVersion(root, record.project) : null;
      if (version) {
        const last = await readActivityFile(record);
        // Reusing previously observed IDs emits nothing and changes no workflow
        // state. It needn't take the writer lock while the file is unchanged.
        if (last?.mailboxSource === mailboxSource(record, version) && canReuseMailbox(record, event, last)
          && version === await workflowFileVersion(root, record.project)) {
          reuseMailbox = true;
          return;
        }
      }
      const hook = currentHookBudget();
      if (hook) {
        // Hold back time for the activity receipt even if the mailbox is large.
        const remaining = Math.min(1100, hook.remaining() - 350);
        if (remaining <= 0) { feedbackAvailable = false; return; }
        signal = AbortSignal.timeout(remaining);
      }
      // Hook feedback contains identities and read directions, never saved work bodies.
      const read = deps.readWorkflowSnapshot ?? (routine ? readCommittedMetadata : lifecycle.readWorkflowSnapshot);
      const snapshot = await read(root, record.project, {
        waitMs: 750, metadataOnly: true, ...(signal ? { signal } : {}),
      });
      if (version && version === await workflowFileVersion(root, record.project)) mailboxGeneration = version;
      feedbackDeps = { ...deps, listTasks: async () => snapshot.tasks,
        readMessages: async (_root, input) => selectWorkflowMessages(snapshot, input) };
    } catch (error) {
      if (!routine && !signal?.aborted && error.code !== "LOCK_BUSY" && error.code !== "HOOK_BUDGET_EXPIRED"
        && event.hook_event_name !== "StopFailure") throw error;
      feedbackAvailable = false;
    }
  };
  await readFeedback();
  // Dropping a contended tool receipt is preferable to delaying its caller.
  // Never write unlocked, reclaim a stale lock, or wait for PID inspection here.
  const release = await acquireDirectoryLock(lock, routine
    ? { waitMs: 0, skipRecovery: true } : { waitMs: 1500 }).catch(error => {
    if (routine && error.code === "LOCK_BUSY") return null;
    throw error;
  });
  if (!release) return none;
  try {
    record = await readRecord(root, identity);
    const agent = supported(record);
    if (!record || !validEvent(event, agent) || !ownedSession(record, event.session_id)) return none;
    if (record.agentType === "antigravity" && event.nativeProcessToken !== record.nativeProcessToken) return none;
    if (lock !== activityLockPath(record) || launchDirectory !== pathKey(record.cwd) || agent.failures && !lifecycle) return none;
    const previous = await readActivityFile(record);
    if (expectedSession(record) === null && previous?.runId === record.runId && previous.sessionId !== event.session_id) return none;
    // The snapshot above may finish after a newer hook has already reported.
    // Keep that newer state, approval or recovery plan; refresh mail next time.
    if (previous?.runId === record.runId && previous.sessionId === event.session_id && previous.updatedAt > at) return none;
    if (event.hook_event_name === "StopFailure") at = new Date((deps.now ?? Date.now)()).toISOString();
    const atLaunchDirectory = await inObservedDirectory(cwd, record.cwd);
    // A junction can change between observations. Never fall back to a
    // workflow lookup under the receipt lock when no snapshot was taken.
    if (routine && !atLaunchDirectory && !feedbackDeps.listTasks && !feedbackDeps.readMessages) return none;
    const tasks = feedbackAvailable && !reuseMailbox && (!atLaunchDirectory || checkMailbox)
      ? await terminalTasks(root, record, feedbackDeps) : null;
    // Directory changes stay inside the launch directory or a prepared workspace this terminal owns.
    if (!atLaunchDirectory && (!tasks || !await inPreparedTaskDirectory(cwd, tasks))) return none;
    const pending = checkMailbox && feedbackAvailable && !reuseMailbox ? await mailbox(root, record, feedbackDeps, tasks) : null;
    // Codex pending feedback stays in the panel. Its compacted root session receives only the
    // current claim's restoration directions below, without automatic mailbox reminders.
    const notice = agent.reminders && pending && !(event.hook_event_name === "Stop" && (event.stop_hook_active || record.autoReceive === true))
      ? reminder(record, pending, previous, event.hook_event_name) : null;
    const restored = feedbackAvailable && event.hook_event_name === "SessionStart"
      ? await lifecycle.contextAfterSessionReset(root, record, event, tasks, feedbackDeps) : null;
    const context = [restored, notice?.text].filter(Boolean).join("\n");
    const pendingMessageIds = pending ? pending.messages.map((item) => item.id) : ids(previous?.pendingMessageIds);
    const pendingInstructionIds = pending ? pending.instructions : pendingInstructions(previous?.pendingInstructionIds);
    const pendingInstructionKeys = new Set(pendingInstructionIds.map(instructionKey));
    const retain = (key, available) => (notice?.reset ? [] : array(previous?.[key])).filter((item) => available.has(item));
    const messageSet = new Set(pendingMessageIds);
    const emittedMessages = notice?.messages.map((item) => item.id) ?? [];
    const emittedInstructions = notice?.instructions.map(instructionKey) ?? [];
    const sameRun = previous?.runId === record.runId && previous?.sessionId === event.session_id;
    const nativeEventId = valid(event.turn_id, UUID) ? event.turn_id
      : event.hook_event_name === "UserPromptSubmit" ? randomUUID() : sameRun ? previous?.nativeEventId : null;
    requireHookTime();
    const extra = agent.failures || event.hook_event_name === "PermissionRequest"
      ? await lifecycle.observeLifecycle({ root, record, agent, event, previous, at, nativeEventId, sameRun,
          deps, feedbackAvailable, feedbackDeps, tasks }) : null;
    const compaction = observeCompaction(event, previous, at);
    const pendingSource = pending ? mailboxGeneration && mailboxSource(record, mailboxGeneration) : sameRun && previous?.mailboxSource;
    const activity = {
      schemaVersion: 1, source: agent.source, terminalId: record.id, runId: record.runId, sessionId: event.session_id,
      ...(sameRun && record.agentType === "codex" && event.hook_event_name === "SessionEnd"
        ? { previousActivityVersion: activityVersion(previous) } : {}),
      ...(valid(nativeEventId, UUID) ? { nativeEventId } : {}),
      phase: notice && event.hook_event_name === "Stop" ? "working" : extra?.retainedFailure ? "error" : phaseFor(event, sameRun ? previous : null, compaction),
      ...extra?.fields,
      event: event.hook_event_name, updatedAt: at, tool: valid(event.tool_name, TOOL) ? event.tool_name : null,
      ...(event.hook_event_name === "PreToolUse" ? { modelProgressAt: at }
        : sameRun && timestamp(previous?.modelProgressAt) ? { modelProgressAt: previous.modelProgressAt } : {}),
      ...(record.agentType === "antigravity" && timestamp(event.nativeStartAt) ? { nativeStartAt: event.nativeStartAt }
        : event.hook_event_name === "SessionStart" && !compactedSession(event) ? { nativeStartAt: at }
        : sameRun && timestamp(previous?.nativeStartAt) ? { nativeStartAt: previous.nativeStartAt } : {}),
      // Only the one reason the next session may act on is kept; see adoptClearedSession.
      ...(record.agentType === "claude" && event.hook_event_name === "SessionEnd" && event.reason === "clear" ? { endReason: "clear" } : {}),
      ...(compaction ? { compaction } : {}),
      pendingMessageIds, pendingInstructionIds, mailboxCheckedAt: pending ? at : previous?.mailboxCheckedAt ?? null,
      ...(pendingSource ? { mailboxSource: pendingSource } : {}),
      lastReminderAt: notice ? at : previous?.lastReminderAt ?? null, reminderEmitted: Boolean(notice),
      remindedMessageIds: [...new Set([...retain("remindedMessageIds", messageSet), ...emittedMessages])],
      remindedInstructionIds: [...new Set([...retain("remindedInstructionIds", pendingInstructionKeys), ...emittedInstructions])],
      stopRemindedMessageIds: [...new Set([...retain("stopRemindedMessageIds", messageSet), ...(notice?.atStop ? emittedMessages : [])])],
      stopRemindedInstructionIds: [...new Set([...retain("stopRemindedInstructionIds", pendingInstructionKeys), ...(notice?.atStop ? emittedInstructions : [])])],
    };
    requireHookTime();
    await atomicWrite(activityPath(record), JSON.stringify(activity) + "\n", { signal: currentHookBudget()?.signal });
    return {
      output: context ? { hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: context } } : {},
      resume: extra?.planned ? lifecycle.planFrom(record, activity) : null,
      ...(extra?.approval ? { approval: extra.approval } : {}),
    };
  } finally { await release(); }
}

export { UUID, ID, TOOL, phases, events, codexEvents, notificationTypes, supported, object, valid, absolute, pathKey,
  inObservedDirectory, activityPath, expectedSession, ids, timestamp, array, validIdentity, validRecord, ownedSession,
  readRecord, readActivityFile, pendingInstructions, publicCompaction, compactedSession, completedCompaction,
  terminalTasks, inPreparedTaskDirectory };
