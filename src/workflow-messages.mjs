import { entityId } from "./workflow-snapshot.mjs";

// Retain old notices as unread history, but exclude them from automatic paging.
// A task-ready notice is superseded by its claim; it is not a new instruction.
export function staleReplyNotice(message, tasks, automaticAfter) {
  return supersededNotice(message, id => tasks?.find(task => task?.id === id), automaticAfter);
}

export function resultTime(task) {
  if (Object.hasOwn(task, "outcomeAt")) return task.outcomeAt;
  if (task.status !== "blocked" && task.status !== "in_progress") return task.updatedAt;
  return task.assignedAgentId && task.execution?.startedAt || task.pendingSince || task.createdAt;
}

function supersededNotice(message, findTask, automaticAfter) {
  const readyNotice = message?.fromAgentId === "bridge-coordinator" && message.kind === "status" && message.event === "task_ready"
    || message?.event === "desktop_task_ready";
  const reviewNotice = message?.fromAgentId === "bridge-coordinator" && message.event === "review_ready";
  const replyNotice = message?.fromAgentId === "bridge-coordinator" && ["task_updated", "question"].includes(message.event);
  const recoveryNotice = message?.fromAgentId === "bridge-recovery" && message.event === "session_recovery";
  if ((!readyNotice && !reviewNotice && !replyNotice && !recoveryNotice) || message.taskId == null) return false;
  const task = findTask(message.taskId);
  if (!task) return automaticAfter != null;
  if (message.taskRevision < task.readyRevision) return true;
  if (automaticAfter != null) {
    if (readyNotice || reviewNotice || replyNotice && task.status === "pending") {
      if (!recentDispatch(task, automaticAfter) || Date.parse(message.createdAt) < Date.parse(task.pendingSince)) return true;
    } else if (replyNotice) {
      const reportedAt = resultTime(task);
      const since = reportedAt ?? (task.assignedAgentId && task.execution?.startedAt || task.pendingSince || task.createdAt);
      if (!(Date.parse(since) > automaticAfter)) return true;
    }
  }
  if (readyNotice || reviewNotice) return task.status !== "pending" || task.targetAgentId !== message.toAgentId
    && !(reviewNotice && task.replyToAgentId === message.toAgentId);
  if (recoveryNotice && (["completed", "cancelled", "awaiting_review"].includes(task.status)
    || message.taskAttempt != null && message.taskAttempt !== task.attempts
    || message.attemptGeneration != null && message.attemptGeneration !== (task.attemptGeneration ?? 0)
    || task.run?.terminalId && task.run.terminalId !== message.recoveryTerminalId)) return true;
  return task.replyToAgentId !== message.toAgentId || replyNotice && message.taskStatus != null && message.taskStatus !== task.status;
}

export const automaticDeliveryAfter = time => time - 24 * 60 * 60 * 1000;

export function messageReadHint(toAgentId, messages) {
  const earliest = Math.min(...messages.map(message => Date.parse(message.createdAt)));
  const filters = Number.isFinite(earliest)
    ? `afterCreatedAt=${new Date(earliest - 1).toISOString()} and messageIds (if supported)` : "messageIds";
  return `Use cli_link_read_messages(toAgentId=${toAgentId}) with ${filters}. Process listed IDs only. cli_link_ack_message after incorporating each.`;
}

export function recentDispatch(task, after) {
  const since = task.pendingSince ?? task.createdAt;
  return !since || Date.parse(since) > after || Array.isArray(task.instructions)
    && task.instructions.some(item => item?.status === "queued" && Date.parse(item.createdAt) > after);
}

export function messageMatchesSession(message, sessionId) {
  return sessionId === undefined || !message.targetSessionId || message.targetSessionId === sessionId;
}

export function acknowledgedBy(message, agentId) {
  return message.toAgentId === null && agentId
    ? (message.ackedByAgents ?? [message.ackedBy]).includes(agentId)
    : message.status === "acked";
}

export function matchingMessages(messages, input) {
  const toAgentId = input.toAgentId ? entityId(input.toAgentId, "toAgentId") : null;
  const toAgentIds = Array.isArray(input.toAgentIds) && input.toAgentIds.length
    ? new Set(input.toAgentIds.map((id) => entityId(id, "toAgentId"))) : null;
  const taskId = input.taskId ? entityId(input.taskId, "taskId") : null;
  const taskIds = input.taskIds ? new Set(input.taskIds.map((id) => entityId(id, "taskId"))) : null;
  const messageIds = input.messageIds ? new Set(input.messageIds.map((id) => entityId(id, "messageId"))) : null;
  const excludeMessageIds = new Set((input.excludeMessageIds ?? []).map((id) => entityId(id, "messageId")));
  const excludeFromAgentIds = new Set((input.excludeFromAgentIds ?? []).map((id) => entityId(id, "fromAgentId")));
  const after = Math.max(input.afterCreatedAt ? Date.parse(input.afterCreatedAt) : 0, input.automaticAfter ?? 0);
  return messages
    .filter(Boolean)
    .filter(message => !excludeFromAgentIds.has(message.fromAgentId))
    .filter(message => !input.event || message.event === input.event)
    .filter((message) => (!toAgentId && !toAgentIds)
      || (toAgentIds ? toAgentIds.has(message.toAgentId) : message.toAgentId === toAgentId)
      || (input.includeBroadcast !== false && message.toAgentId === null))
    .filter(message => messageMatchesSession(message, input.targetSessionId))
    .filter((message) => !taskId || message.taskId === taskId || (input.includeBroadcast !== false && message.taskId === null))
    .filter((message) => !taskIds || taskIds.has(message.taskId))
    .filter((message) => (!messageIds || messageIds.has(message.id)) && !excludeMessageIds.has(message.id))
    .filter(message => input.includeAcked || !acknowledgedBy(message, toAgentId))
    .filter((message) => Date.parse(message.createdAt) > after);
}

function messagePage(messages, input) {
  return messages.sort((left, right) => input.prioritizeRecentQuestions
      ? Number(right.kind === "question") - Number(left.kind === "question") || right.createdAt.localeCompare(left.createdAt)
      : left.createdAt.localeCompare(right.createdAt))
    .slice(0, Math.min(100, input.limit ?? 50));
}

export function selectMessages(messages, input) {
  return messagePage(matchingMessages(messages, input), input);
}

function versionedOutcome(message) {
  return message?.fromAgentId === "bridge-coordinator" && ["task_updated", "question"].includes(message.event)
    && ["completed", "awaiting_review", "blocked", "cancelled"].includes(message.taskStatus)
    && Number.isInteger(message.taskRevision) && message.taskRevision > 0;
}

export function currentNoticeFilter(state, automaticAfter) {
  let byId, latest;
  const findTask = id => {
    if (!byId) {
      byId = new Map();
      for (const task of state.tasks ?? []) if (task && !byId.has(task.id)) byId.set(task.id, task);
    }
    return byId.get(id);
  };
  return message => {
    if (supersededNotice(message, findTask, automaticAfter)) return false;
    if (!versionedOutcome(message) || !(message.taskRevision < findTask(message.taskId)?.revision)) return true;
    if (!latest) {
      latest = new Map();
      for (const receipt of state.messages) {
        if (!versionedOutcome(receipt)) continue;
        const task = findTask(receipt.taskId);
        if (task && receipt.toAgentId === task.replyToAgentId && receipt.taskStatus === task.status && receipt.taskRevision <= task.revision)
          latest.set(task.id, Math.max(latest.get(task.id) ?? 0, receipt.taskRevision));
      }
    }
    return !(message.taskRevision < latest.get(message.taskId));
  };
}

export function selectWorkflowMessages(state, input) {
  let messages = matchingMessages(state.messages, input);
  if (!messages.length) return messages;
  const recipients = Array.isArray(input.toAgentIds) && input.toAgentIds.length
    ? new Set(input.toAgentIds) : input.toAgentId ? new Set([input.toAgentId]) : null;
  if (input.excludeStaleReplyNotices || input.automaticAfter != null) {
    messages = messages.filter(currentNoticeFilter(state, input.automaticAfter));
  }
  // Desktop automatic wake follows current task ownership. Explicitly addressed
  // historical mail remains available for manual reading after a handoff/deletion.
  if (input.excludeStaleTaskReplies) {
    const tasks = new Map(state.tasks.map(task => [task.id, task]));
    messages = messages.filter(message => message.event === 'desktop_task_ready'
      ? tasks.has(message.taskId) && !supersededNotice(message, id => tasks.get(id))
      : !message.taskId || (recipients ? recipients.has(tasks.get(message.taskId)?.replyToAgentId) : tasks.get(message.taskId)?.replyToAgentId === input.toAgentId));
  }
  if (input.coalesceTaskResults && messages.length) {
    // Only automatic Desktop wake groups earlier updates into an authoritative
    // recorded outcome. Manual inbox reads and acknowledgement state stay intact.
    const tasks = new Map(state.tasks.filter(task => recipients ? recipients.has(task.replyToAgentId) : task.replyToAgentId === input.toAgentId).map(task => [task.id, task]));
    const outcomes = new Map();
    // An acknowledged or excluded coordinator message can still confirm an outcome.
    for (const message of state.messages) {
      const task = tasks.get(message.taskId);
      if (task && (recipients ? recipients.has(message.toAgentId) : message.toAgentId === input.toAgentId) && versionedOutcome(message)
        && (message.taskRevision < task.revision || message.taskRevision === task.revision && message.taskStatus === task.status))
        outcomes.set(task.id, Math.max(outcomes.get(task.id) ?? 0, Date.parse(message.createdAt)));
    }
    // Questions remain actionable; later or same-millisecond corrections also
    // remain eligible. An age cutoff alone cannot establish supersession.
    messages = messages.filter(message => message.kind === "question"
      || !(Date.parse(message.createdAt) < outcomes.get(message.taskId)));
  }
  return messagePage(messages, input);
}
