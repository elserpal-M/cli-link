import { createHash } from 'node:crypto';
import { createOutboundRedactor } from './outbound-redaction.mjs';
import { taskInstructionRows } from './handoff.mjs';
import { registerAgent, setAgentStatus, heartbeatAgent, listAgents, readWorkflowProjection,
  createTask, claimTask, updateTask, getTask, sendMessage, currentNoticeFilter, unconfirmedResultFields } from './workflow.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const requireValid = (ok, status = 400) => {
  if (!ok) throw Object.assign(new Error('Invalid Gemini link request'), { status });
};
const text = (value, limit) => {
  requireValid(typeof value === 'string' && value.trim() && value.length <= limit);
  return value.trim();
};
const redacted = value => {
  if (!value) return value;
  const result = createOutboundRedactor().redactRequest({
    contents: [{ role: 'user', parts: [{ text: value }] }]
  }, 'gemini').request?.contents?.[0]?.parts?.[0]?.text;
  requireValid(typeof result === 'string');
  return result;
};
const receipt = ({ id, revision, status }) => ({ taskId: id, revision, status });
const pageSize = 20;
const previewLength = 240;
const preview = value => value?.length > previewLength ? value.slice(0, previewLength).replace(/[\uD800-\uDBFF]$/, '') : value;

export const isGeminiWebRegistration = agent => agent?.agentType === 'system' && agent.runtime === 'external'
  && /^gemini-[a-f0-9]{24}$/.test(agent.agentId) && agent.capabilities?.includes('gemini-web');

function inboxPage(state, owner, key, args, details) {
  const { agentId, project } = owner;
  const taskId = args.taskId === undefined ? null : text(args.taskId, 96);
  const messageId = args.messageId === undefined ? null : text(args.messageId, 96);
  const cursor = args.cursor === undefined ? null : text(args.cursor, 64);
  requireValid([taskId, messageId, cursor].filter(Boolean).length <= 1);
  const rank = t => {
    if (t.assignedAgentId === agentId && t.status === 'in_progress') return 0;
    if (t.targetAgentId === agentId && t.status === 'pending') return 1;
    if (t.replyToAgentId === agentId && t.status === 'awaiting_review') return 2;
    return 3;
  };
  const tasks = messageId ? [] : state.tasks.filter(t => t.project === project &&
    (t.targetAgentId === agentId || t.replyToAgentId === agentId) && (!taskId || t.id === taskId))
    .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const messages = taskId ? [] : state.messages.filter(m => m.project === project &&
    m.toAgentId === agentId && !m.targetSessionId && (!messageId || m.id === messageId));
  // A page belongs to the approved connection and visible order. Heartbeats and
  // unrelated agents' traffic must not make the user restart a read.
  let offset = 0, nextCursor;
  const count = Math.max(tasks.length, messages.length);
  if (cursor || count > pageSize) {
    const version = digest(JSON.stringify([key, tasks.map(t => t.id), messages.map(m => m.id)])).slice(0, 20);
    if (cursor) {
      offset = Number(cursor.split('.')[0]);
      requireValid(Number.isSafeInteger(offset) && offset > 0 && offset % pageSize === 0 &&
        offset < count && cursor === offset + '.' + version, 409);
    }
    if (offset + pageSize < count) nextCursor = (offset + pageSize) + '.' + version;
  }
  const end = Math.max(0, messages.length - offset);
  const currentNotice = currentNoticeFilter(state);
  const replies = new Map(state.tasks.filter(t => t.project === project && t.replyToAgentId === agentId)
    .map(t => [t.id, t]));
  return {
    ...owner, nextCursor,
    messages: messages.slice(Math.max(0, end - pageSize), end).map(m => {
      const current = currentNotice(m);
      const task = current && m.fromAgentId === 'bridge-coordinator' && ['question', 'task_updated'].includes(m.event)
        && replies.get(m.taskId);
      // An older coordinator may already have copied inherited text into the message.
      const body = redacted(task && unconfirmedResultFields(task).length
        ? `${task.title}: ${task.status}\n请打开任务详情核对本轮结果。` : m.body);
      return { id: m.id, from: m.fromAgentId, taskId: m.taskId, status: m.status, body: messageId ? body : preview(body),
        ...(!current && { superseded: true }),
        ...(!messageId && body.length > previewLength && { truncated: true }) };
    }),
    tasks: tasks.slice(offset, offset + pageSize).map(t => {
      // Pending and running tasks may still carry the previous report for handoff.
      const outcome = ['awaiting_review', 'completed', 'blocked'].includes(t.status);
      const current = outcome && !t.resultHistory?.at(-1)?.superseded;
      const reply = t.replyToAgentId === agentId && outcome;
      const unconfirmed = outcome ? unconfirmedResultFields(t) : [];
      const goal = redacted(t.goal), summary = current && !unconfirmed.includes('summary') ? redacted(t.summary) : null;
      const row = { ...receipt(t), to: t.targetAgentId, from: t.replyToAgentId, title: redacted(t.title),
        goal: taskId ? goal : preview(goal), summary: taskId ? summary : preview(summary),
        ...(reply && unconfirmed.length && { unconfirmed }),
        ...(!taskId && (goal.length > previewLength || summary?.length > previewLength ||
          (reply && (unconfirmed.length || t.nextAction || (current && t.verification)))) && { truncated: true }) };
      if (taskId && reply) Object.assign(row, { attempt: t.attempts, needsInput: Boolean(t.needsInput),
        nextAction: unconfirmed.includes('nextAction') ? null : redacted(t.nextAction),
        verification: current && !unconfirmed.includes('verification') ? redacted(t.verification) : null });
      if (t.targetAgentId !== agentId) return row;
      if (taskId) return { ...row, ...details(t) };
      const rows = taskInstructionRows(t);
      return { ...row, attempt: t.attempts, instructionCount: rows.length, queued: rows.filter(i => i.status === 'queued').length };
    }),
  };
}

// The dashboard grants one project to one extension challenge. The browser keeps
// both private values in extension session storage, never in the page or URL.
export function createGeminiLink(root, now = Date.now) {
  const sessions = new Map();
  const expire = () => {
    for (const [key, row] of sessions) if (row.until <= now()) sessions.delete(key);
  };

  function approve({ project, extension, challenge }) {
    expire();
    requireValid(typeof extension === 'string' && /^[a-p]{32}$/.test(extension) && hex(challenge));
    requireValid(!sessions.has(challenge), 409);
    sessions.set(challenge, { project, extension, until: now() + 120000 });
    return { approved: true };
  }

  async function call(extension, { token, instance, action, args = {} }) {
    if (action === 'probe') return { service: 'cli-link-gemini-v1', instructionRef: true, inboxPages: true };
    expire();
    requireValid(hex(token), 403);
    const key = digest(token);
    const link = sessions.get(key);
    requireValid(link && link.extension === extension, 403);
    const { project } = link;
    if (action === 'connect') {
      requireValid(hex(instance) && !link.agentId, 403);
      const agentId = 'gemini-' + digest(extension + ':' + project + ':' + instance).slice(0, 24);
      for (const [other, row] of sessions) if (row.agentId === agentId) sessions.delete(other);
      link.agentId = agentId;
      try {
        const agent = await registerAgent(root, { project, agentId, agentType: 'system', runtime: 'external', status: 'available',
          displayName: 'Gemini Web · ' + agentId.slice(-6), capabilities: ['gemini-web'], quality: 'unknown' });
        link.revision = agent.revision;
      } catch (error) { sessions.delete(key); throw error; }
      link.ready = true;
      link.seen = now();
    }
    requireValid(link.ready && sessions.get(key) === link, 403);
    const { agentId } = link;
    const owner = { project, agentId };
    if (action === 'disconnect') {
      await disconnectSession({ ...owner, revision: link.revision });
      return { disconnected: true };
    }
    link.lastUsed = now();
    link.until = link.lastUsed + 5 * 60000;
    if (now() - link.seen >= 120000) {
      await heartbeatAgent(root, owner);
      link.seen = now();
      requireValid(sessions.get(key) === link && link.until > now(), 403);
    }
    if (action === 'connect' || action === 'status') return owner;
    requireValid(args && typeof args === 'object' && !Array.isArray(args));
    const active = () => requireValid(sessions.get(key) === link && link.until > now(), 403);
    // A user-armed wait in this extension document. This is not a model tool.
    // Only return a fresh task reference. Reading it never acknowledges or claims it.
    if (action === 'watch') {
      const continuous = args.continuous === true;
      if (args.since === undefined) {
        link.watch = { since: new Date(now()).toISOString(), continuous };
        return { since: link.watch.since, ...(continuous && { continuous }) };
      }
      const { since } = args;
      const watch = link.watch;
      requireValid(watch && since === watch.since && continuous === watch.continuous &&
        (continuous || now() - Date.parse(since) < 30 * 60000), 409);
      if (watch.pending) return { waiting: true };
      const task = await readWorkflowProjection(root, project, state => {
        const mine = state.tasks.filter(t => t.project === project && t.targetAgentId === agentId);
        if (mine.some(t => t.status === 'in_progress')) return null;
        return mine.filter(t => t.kind === 'research' && t.status === 'pending' && t.attempts === 0 &&
          t.replyToAgentId && t.replyToAgentId !== agentId && t.createdAt > since)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
      });
      active();
      requireValid(watch === link.watch, 409);
      if (!task || watch.pending) return { waiting: true };
      if (continuous) watch.pending = task.id;
      else delete link.watch;
      return receipt(task);
    }
    // Only a full read or claim yields the reference. An append can change it
    // without changing the revision. Never send the session key to the page.
    const instructionRef = (task, rows) => rows.length && task.status === 'in_progress'
      ? digest(JSON.stringify([key, task.id, task.revision, task.attempts, task.execution?.startedAt,
        rows.map(i => [i.requestId, i.status])])).slice(0, 20) : undefined;
    const details = task => {
      const rows = taskInstructionRows(task);
      return { attempt: task.attempts, instructionRef: instructionRef(task, rows),
        instructions: rows.map(i => ({ status: i.status, receivedAttempt: i.receivedAttempt, body: redacted(i.body) })) };
    };
    if (action === 'agents' || action === 'send' || action === 'assign') {
      const agents = await listAgents(root, project);
      active();
      // Saved heartbeats can outlive a panel restart or an expired tab.
      const live = new Set(listSessions().filter(row => row.project === project).map(row => row.agentId));
      const available = agents.filter(a => a.agentId !== agentId && a.effectiveStatus !== 'unavailable'
        && (!isGeminiWebRegistration(a) || live.has(a.agentId)));
      if (action === 'agents') return { ...owner, agents: available
        .map(a => ({ agentId: a.agentId, name: redacted(a.displayName), status: a.effectiveStatus })) };
      const to = text(args.to, 96);
      requireValid(available.some(a => a.agentId === to), 409);
      if (action === 'send') {
        const message = await sendMessage(root, { project, fromAgentId: agentId, toAgentId: to,
          kind: 'status', body: redacted(text(args.body, 4000)) });
        return { messageId: message.id, to };
      }
      return receipt(await createTask(root, { project, targetAgentId: to, replyToAgentId: agentId,
        kind: 'research', title: redacted(text(args.title, 160)), goal: redacted(text(args.goal, 4000)) }));
    }
    if (action === 'inbox') {
      return readWorkflowProjection(root, project, state => inboxPage(state, owner, key, args, details));
    }
    requireValid(action === 'claim' || action === 'report');
    const taskId = text(args.taskId, 96);
    const task = await getTask(root, project, taskId);
    requireValid(task?.targetAgentId === agentId && task.kind !== 'review' && task.revision === args.revision, 409);
    const input = { ...owner, taskId, expectedRevision: args.revision };
    active();
    if (action === 'claim') {
      const claimed = await claimTask(root, input);
      return { ...receipt(claimed), goal: redacted(claimed.goal), ...details(claimed) };
    }
    requireValid(task.status === 'in_progress' && task.assignedAgentId === agentId &&
      task.execution?.agentId === agentId && task.execution.runtime === 'external' && !task.run, 409);
    const rows = taskInstructionRows(task);
    requireValid(args.instructionRef === instructionRef(task, rows), 409);
    const instructionIds = rows.filter(i => i.status === 'queued').map(i => i.requestId);
    const result = await updateTask(root, { ...input, sender: 'system', status: 'awaiting_review',
      summary: redacted(text(args.summary, 4000)), verification: redacted(text(args.verification, 4000)) },
    { externalReview: { attempt: task.attempts, instructionIds } });
    if (link.watch?.pending === taskId && result.task.status === 'awaiting_review') delete link.watch.pending;
    return receipt(result.task);
  }

  function listSessions() {
    expire();
    const active = [];
    for (const row of sessions.values()) {
      if (!row.ready || !row.agentId) continue;
      active.push({
        project: row.project,
        agentId: row.agentId,
        revision: row.revision,
        lastSeenAt: new Date(row.lastUsed).toISOString(),
        expiresAt: new Date(row.until).toISOString(),
      });
    }
    return active;
  }

  async function disconnectSession({ project, agentId, revision }) {
    expire();
    // Only the dashboard's active grant can authorize this operation. A saved
    // member, including the same tab after a restart, is just history.
    for (const [key, row] of sessions) {
      if (!row.ready || row.project !== project || row.agentId !== agentId) continue;
      requireValid(row.revision === revision, 409);
      sessions.delete(key);
      await setAgentStatus(root, { project, agentId, status: 'unavailable' }, { expectedRevision: row.revision });
      return { disconnected: true, project, agentId };
    }
    requireValid(false, 404);
  }

  return { approve, call, listSessions, disconnectSession };
}
