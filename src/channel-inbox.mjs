import { readFile } from "node:fs/promises";
import path from "node:path";

import { automaticDeliveryAfter, recentDispatch, listTasks, messageReadHint, readMessages, currentNoticeFilter, requiresTaskPreparation } from "./workflow.mjs";
import { blockingClaims } from "./handoff.mjs";
import { isProcessAlive } from "./lock.mjs";
export { staleReplyNotice } from "./workflow.mjs";

// Claude Code advertises third-party channel support as an experimental capability and then
// accepts one-way `notifications/claude/channel` events from an opted-in development server.
// Reference checked 2026-09-13: https://code.claude.com/docs/en/channels-reference.
export const CHANNEL_CAPABILITY = "claude/channel";
export const CHANNEL_NOTIFICATION = "notifications/claude/channel";
// Only Claude Code implements this contract today. Every other client stays manual, so an
// opt-in for one is refused rather than silently advertised.
const inboxAgentTypes = new Set(["claude"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const MAX_EVENTS = 8;
const MAX_TASKS = 3;
const MAX_MESSAGES = 50;
const MAX_MESSAGE_RECHECK = 100;
// Unresolved events keep their dedupe keys. At capacity, new work stays in the durable queue
// until a claim or receipt frees space, rather than evicting live keys and announcing twice.
const MAX_TRACKED = 512;
const DEFAULT_POLL_MS = 10000;
const MINIMUM_POLL_MS = 250;
const MAXIMUM_POLL_MS = 60000;
const MAX_CONSECUTIVE_FAILURES = 5;

const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
const counted = (value) => Number.isInteger(value) && value > 0;
const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

export const supportsNativeInbox = (agentType) => inboxAgentTypes.has(agentType);

// The launch root, project, window, agent and run identify one trusted launch. A Desktop
// conversation, an unrelated MCP client or an opted-out window carries none of them, so it
// never advertises the capability and never sends an event.
export function readNativeIdentity(env, root) {
  const identity = {
    project: env.KELIVO_BRIDGE_PROJECT, agentId: env.KELIVO_BRIDGE_AGENT_ID,
    terminalId: env.KELIVO_BRIDGE_TERMINAL_ID, runId: env.KELIVO_BRIDGE_RUN_ID,
    ...(env.KELIVO_BRIDGE_CHILD_ID !== undefined && { childId: env.KELIVO_BRIDGE_CHILD_ID }),
  };
  const launchRoot = env.KELIVO_BRIDGE_ROOT;
  if (!valid(identity.project, PROJECT) || !valid(identity.agentId, ID) || !valid(identity.terminalId, UUID)
    || !valid(identity.runId, UUID) || typeof launchRoot !== "string" || !path.isAbsolute(launchRoot)
    || path.resolve(launchRoot) !== path.resolve(root)) return null;
  const requested = Number(env.KELIVO_BRIDGE_CHANNEL_POLL_MS);
  const pollMs = Number.isFinite(requested) && requested > 0
    ? Math.min(Math.max(requested, MINIMUM_POLL_MS), MAXIMUM_POLL_MS) : DEFAULT_POLL_MS;
  return { ...identity, pollMs };
}

export function readChannelIdentity(env, root) {
  return env.KELIVO_BRIDGE_AUTO_RECEIVE === "1" ? readNativeIdentity(env, root) : null;
}

// Manual mailbox reads apply to all managed CLIs. Channel notifications
// additionally require an opted-in, supported client in verifyOwnedRun.
export async function verifyNativeRun(root, identity) {
  let record;
  try {
    const file = path.join(path.resolve(root), ".runtime", "terminals", identity.project, `${identity.terminalId}.json`);
    record = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
  const owned = record?.schemaVersion === 1 && record.id === identity.terminalId && record.project === identity.project
    && record.agentId === identity.agentId && record.runId === identity.runId && record.mcpChildId === identity.childId
    && ["claude", "codex", "antigravity"].includes(record.agentType) && ["starting", "running"].includes(record.status);
  return owned ? record : null;
}

export async function verifyOwnedRun(root, identity) {
  const record = await verifyNativeRun(root, identity);
  return record?.autoReceive === true && supportsNativeInbox(record.agentType) ? record : null;
}

// Mirrors what cli_link_claim_task would accept right now. Arbitrary available work, other
// owners, exhausted budgets and unfinished dependencies are all excluded.
function recipientSet(agentId, agentIds) {
  return new Set(Array.isArray(agentIds) && agentIds.length ? agentIds : [agentId]);
}

function readyForAgent(task, recipients, tasks) {
  if (task.status !== "pending" || !recipients.has(task.targetAgentId) || requiresTaskPreparation(task)) return false;
  if (!counted(task.maxAttempts) || (task.attempts ?? 0) >= task.maxAttempts) return false;
  return !task.dependsOnTaskId || tasks.find(item => item.id === task.dependsOnTaskId)?.status === "completed";
}

function claimable(task, recipients, tasks) {
  return readyForAgent(task, recipients, tasks) && !tasks.some(item => item.workflowId === task.workflowId && item.status === "in_progress");
}

// Feedback belongs to the execution this window is running now, never to an old attempt.
function ownsExecution(task, recipients) {
  return task.status === "in_progress" && recipients.has(task.assignedAgentId) && recipients.has(task.execution?.agentId)
    && task.execution.attempt === task.attempts && counted(task.revision) && counted(task.attempts);
}

export function inboxClaimPids(tasks, agentId, after, agentIds = null) {
  const recipients = recipientSet(agentId, agentIds);
  const queued = new Set(tasks.filter(task => readyForAgent(task, recipients, tasks) && recentDispatch(task, after)).map(task => task.workflowId));
  return tasks.filter(task => task.status === "in_progress" && queued.has(task.workflowId))
    .flatMap(task => [task.run?.runnerPid, task.run?.workerPid]).filter(counted);
}

export async function claimPidState(pids, deps) {
  const alive = deps.isAlive ?? isProcessAlive;
  return JSON.stringify(await Promise.all(pids.map(pid => alive(pid))));
}

export async function inboxTasks(root, tasks, record, deps = {}) {
  const queued = new Set(tasks.filter(task => task.status === "pending" && task.targetAgentId === record.agentId).map(task => task.workflowId));
  const reserved = record.taskResume ?? record.sessionRecovery;
  const conflicts = tasks.filter(task => task.status === "in_progress" && (queued.has(task.workflowId)
    || task.assignedAgentId === record.agentId && task.run?.terminalId && task.run.runId !== record.runId
      && !(reserved?.claim?.id === task.id && reserved.previousRun?.runId === task.run.runId)));
  if (!conflicts.length) return tasks;
  const stopped = new Set(conflicts);
  for (const task of await blockingClaims(root, conflicts, deps)) stopped.delete(task);
  return stopped.size ? tasks.map(task => stopped.has(task) ? { ...task, status: "interrupted" } : task) : tasks;
}

export function selectTaskEvents({ tasks, agentId, agentIds, automaticAfter, retained }) {
  const recipients = recipientSet(agentId, agentIds);
  const owned = new Set();
  const events = [];
  for (const task of tasks) {
    if (!valid(task?.id, ID) || task.status === "cancelled") continue;
    if (task.status === "pending" && recipients.has(task.targetAgentId)) {
      // Keyed by attempt, not revision: an unresolved task must not re-notify on every edit.
      const key = `task:${task.id}:${task.attempts ?? 0}`;
      retained?.add(key);
      if ((automaticAfter == null || recentDispatch(task, automaticAfter)) && claimable(task, recipients, tasks))
        events.push({ kind: "task_ready", key, taskId: task.id });
    }
    if (!ownsExecution(task, recipients)) continue;
    owned.add(task.id);
    if (!Array.isArray(task.instructions)) continue;
    for (const instruction of task.instructions) {
      if (instruction?.status === "queued" && valid(instruction.requestId, ID)) {
        const key = `instruction:${task.id}:${instruction.requestId}`;
        retained?.add(key);
        if (automaticAfter == null || !instruction.createdAt || Date.parse(instruction.createdAt) > automaticAfter)
          events.push({ kind: "instruction", key, taskId: task.id });
      }
    }
  }
  return { events, owned };
}

export function selectMessageEvents({ messages, owned, agentId, agentIds, tasks = null }) {
  const recipients = recipientSet(agentId, agentIds);
  const events = [];
  const current = currentNoticeFilter({ tasks, messages });
  for (const message of messages) {
    if (message?.status !== "unread" || !recipients.has(message.toAgentId) || recipients.has(message.fromAgentId) || !valid(message.id, ID)) continue;
    if (!current(message)) continue;
    if (tasks && message.fromAgentId === "bridge-coordinator" && ["task_ready", "review_ready"].includes(message.event)) {
      const task = tasks.find(item => item.id === message.taskId);
      if (task && recipients.has(task.targetAgentId) && !claimable(task, recipients, tasks)) continue;
    }
    // A controller receives results from executions owned by another window. Direct mail
    // is addressed by agent identity, independently of task ownership or terminal status.
    if (message.taskId != null && !valid(message.taskId, ID)) continue;
    events.push({ kind: "message", key: `message:${message.id}`, taskId: message.taskId ?? null, createdAt: message.createdAt, toAgentId: message.toAgentId });
  }
  return events;
}

// Every eligible event, unbounded. The payload is bounded after deduplication instead, so
// work behind the first notice is deferred to a later one rather than dropped.
export function selectInboxEvents({ tasks, messages, agentId, agentIds, automaticAfter }) {
  const { events, owned } = selectTaskEvents({ tasks, agentId, agentIds, automaticAfter });
  return [...events, ...selectMessageEvents({ messages, owned, agentId, agentIds, tasks })];
}

// Short IDs and tool directions only: never a task body, history, prompt, credential or output.
export function composeChannelNotification(events, identity) {
  // One notice stays small; whatever does not fit is left unannounced and stays eligible.
  const bounded = events.slice(0, MAX_EVENTS);
  const taskIds = [...new Set(bounded.map((event) => event.taskId))].slice(0, MAX_TASKS);
  const included = bounded.filter((event) => taskIds.includes(event.taskId));
  const lines = [`CLI Link: project=${identity.project}, agentId=${identity.agentId}.`];
  for (const taskId of taskIds) {
    const own = included.filter((event) => event.taskId === taskId);
    const messages = own.filter((event) => event.kind === "message").length;
    const instructions = own.filter((event) => event.kind === "instruction").length;
    const directions = [];
    if (own.some((event) => event.kind === "task_ready")) {
      directions.push("read cli_link_get_task; claim pending work once with cli_link_claim_task at its current revision");
    }
    if (messages) directions.push(plural(messages, "unread message"));
    if (instructions) directions.push(`${plural(instructions, "queued instruction")}; cli_link_get_task, then cli_link_receive_task_instructions for the exact IDs after incorporating; use current revision/attempt`);
    lines.push(`${taskId ? `Task ${taskId}` : "Mailbox"}: ${directions.join(". ")}.`);
  }
  const mail = included.filter(event => event.kind === "message");
  if (mail.length) {
    const groups = new Map();
    for (const event of mail) {
      const recipient = event.toAgentId ?? identity.agentId;
      if (!groups.has(recipient)) groups.set(recipient, []);
      groups.get(recipient).push(event);
    }
    for (const [recipient, items] of groups) {
      lines.push(`${messageReadHint(recipient, items)} Message IDs: ${items.map(event => event.key.slice(8)).join(", ")}.`);
    }
  }
  return {
    content: lines.join("\n"),
    meta: {
      bridge_project: identity.project, bridge_agent_id: identity.agentId,
      bridge_terminal_id: identity.terminalId, bridge_run_id: identity.runId,
      bridge_event_count: String(included.length), bridge_task_ids: taskIds.filter(Boolean).join(","),
    },
    events: included,
  };
}

export function createChannelInbox({ root, identity, notify, deps = {} }) {
  const notified = new Set();
  const pollMs = identity.pollMs ?? DEFAULT_POLL_MS;
  let timer = null;
  let running = null;
  let queued = null;
  let started = false;
  let stopped = false;
  let failures = 0;

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  // Re-check each remembered ID in bounded batches, then exclude those IDs before limiting
  // new mail. This reaches every item even when many messages share the same timestamp.
  async function scanMailbox(owned, tasks, nativeSessionId, automaticAfter) {
    const read = deps.readMessages ?? readMessages;
    const scope = {
      project: identity.project, toAgentId: identity.agentId, includeBroadcast: false,
      excludeStaleReplyNotices: true, automaticAfter,
      targetSessionId: nativeSessionId ?? null,
    };
    const messageIds = [...notified].filter((key) => key.startsWith("message:")).map((key) => key.slice(8));
    const events = [];
    for (let offset = 0; offset < messageIds.length; offset += MAX_MESSAGE_RECHECK) {
      const messages = await read(root, {
        ...scope, messageIds: messageIds.slice(offset, offset + MAX_MESSAGE_RECHECK), limit: MAX_MESSAGE_RECHECK,
      });
      events.push(...selectMessageEvents({ messages, owned, agentId: identity.agentId, tasks }));
    }
    const messages = await read(root, { ...scope, excludeMessageIds: messageIds, limit: MAX_MESSAGES });
    return [...events, ...selectMessageEvents({ messages, owned, agentId: identity.agentId, tasks })];
  }

  // Tasks are read whole and every remembered message was checked explicitly. Only resolved
  // or no-longer-owned work is forgotten; still-pending items must never be evicted.
  function forgetResolved(events) {
    const live = new Set(events.map((event) => event.key));
    for (const key of notified) if (!live.has(key)) notified.delete(key);
  }

  async function cycle() {
    if (stopped) return { state: "stopped", sent: 0 };
    const record = await verifyOwnedRun(root, identity);
    if (!record) { stop(); return { state: "superseded", sent: 0 }; }
    const tasks = await inboxTasks(root, await (deps.listTasks ?? listTasks)(root, identity.project), record, deps);
    const automaticAfter = automaticDeliveryAfter((deps.now ?? Date.now)());
    const { events: work, owned } = selectTaskEvents({ tasks, agentId: identity.agentId, automaticAfter });
    const mail = await scanMailbox(owned, tasks, record.nativeSessionId ?? record.candidateSessionId, automaticAfter);
    const events = [...work, ...mail];
    forgetResolved(events);
    const fresh = events.filter((event) => !notified.has(event.key)).slice(0, MAX_TRACKED - notified.size);
    if (!fresh.length) return { state: "idle", sent: 0 };
    const notification = composeChannelNotification(fresh, identity);
    // Re-checked here rather than only before the reads: a relaunch, a revoked opt-in or a
    // closed transport while IO was pending must not be announced by the run it replaced.
    if (stopped) return { state: "stopped", sent: 0 };
    if (!await verifyOwnedRun(root, identity)) { stop(); return { state: "superseded", sent: 0 }; }
    if (stopped) return { state: "stopped", sent: 0 };
    try {
      await notify({ content: notification.content, meta: notification.meta });
    } catch {
      // A failed write is ambiguous: the session may still have received it. This run stops
      // instead of resending, and remembers nothing, so no event is recorded as announced
      // when it was not and none is duplicated when it was.
      stop();
      return { state: "undelivered", sent: 0 };
    }
    // Written to the transport is not received or executed, and it changes no task state.
    // Only events actually described are remembered as sent.
    for (const event of notification.events) notified.add(event.key);
    return { state: "sent", sent: notification.events.length };
  }

  async function poll() {
    try {
      const result = await cycle();
      if (result.state !== "stopped") failures = 0;
      return result;
    } catch (error) {
      // A source read failed, which is separate from a transport write and may be transient.
      // Private failures never reach MCP stdout: that stream carries protocol frames only.
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES || /not connected|closed/i.test(error?.message ?? "")) stop();
      return { state: "failed", sent: 0 };
    }
  }

  function run() {
    running = poll().finally(() => { running = null; });
    return running;
  }

  // At most one poll in flight and one coalesced follow-up, so a slow read can neither
  // overlap the next tick nor queue a backlog of them.
  function schedule() {
    if (stopped) return Promise.resolve({ state: "stopped", sent: 0 });
    if (!running) return run();
    if (!queued) {
      queued = running.then(() => {
        queued = null;
        return stopped ? { state: "stopped", sent: 0 } : run();
      });
    }
    return queued;
  }

  // Armed only once a cycle has finished, so the interval measures rest between polls.
  function arm() {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      schedule().then(arm, arm);
    }, pollMs);
    timer.unref?.();
  }

  return {
    schedule,
    // Called once the MCP handshake completes; before that there is no session to notify.
    start() {
      if (stopped || started) return undefined;
      started = true;
      const first = schedule();
      first.then(arm, arm);
      return first;
    },
    stop,
    settled: () => queued ?? running ?? Promise.resolve({ state: "idle", sent: 0 }),
    get stopped() { return stopped; },
    get tracked() { return notified.size; },
  };
}
