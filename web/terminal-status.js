// Hooks report events, not a continuous heartbeat. A quiet process may still be
// generating, so old work activity becomes unconfirmed, never failed or stopped.
const RECENT_ACTIVITY_MS = 120000;

export function terminalActivityState(terminal, now = Date.now()) {
  const observed = terminal?.observation?.state;
  if (observed !== "running") return observed || "unknown";
  const activity = terminal.activity;
  const at = Date.parse(activity?.updatedAt);
  if (!Number.isFinite(at) || at > now) return "unconfirmed";
  if (activity.phase === "working") return now - at < RECENT_ACTIVITY_MS ? "working" : "unconfirmed";
  if (activity.phase === "needs_input" && activity.event === "PermissionRequest"
    && ["decided", "consumed"].includes(activity.approval?.state)) return "approval_recorded";
  return ["idle", "needs_input", "error", "exited"].includes(activity.phase) ? activity.phase : "unconfirmed";
}

export function terminalNeedsAttention(terminal) {
  return ["error", "launch_unknown"].includes(terminal?.status) || terminal?.observation?.state === "unknown"
    || terminal?.observation?.state === "running" && ["needs_input", "approval_recorded", "error"].includes(terminalActivityState(terminal));
}

// These describe the associated window, not proof that it received this task.
// Only a Bridge claim changes a task from pending to in_progress.
export function taskWindowStatus(task, terminal, now = Date.now()) {
  const state = terminalActivityState(terminal, now);
  let label;
  if (state === "working") label = "CLI has recent activity";
  else if (state === "approval_recorded") label = "Approval decision recorded; execution unconfirmed";
  else if (state === "needs_input") label = "CLI is waiting for permission or input";
  else if (state === "idle" && terminal?.observation?.state === "running") label = "CLI is waiting for input";
  else if (state === "error") label = "CLI reported a failed turn";
  else if (state === "exited" || state === "idle") label = "CLI is closed";
  else if (state === "starting") label = "CLI is starting";
  else label = "CLI activity is unconfirmed";
  return {
    label,
    receipt: task.status === "pending" ? "This task has no pickup receipt yet." : "Task claimed; no completion receipt yet.",
    hint: state === "working" ? "Window activity alone does not confirm task pickup. Do not resend or restart an active CLI."
      : state === "unconfirmed" || state === "unknown" ? "The process may still be working. Open the window to check; no automatic restart was requested."
      : state === "approval_recorded" ? "The saved decision does not confirm tool execution. Open the CLI to check its result."
      : state === "needs_input" || state === "idle" || state === "error" ? "Open the CLI window to inspect its latest prompt."
      : null,
    updatedAt: terminal?.activity?.updatedAt || null,
  };
}

// The task's recorded run is this window's latest run: same project, same
// window and the same non-empty run id. A matching agent alone is never enough.
export function sameRun(task, terminal, project = task?.project) {
  const run = task?.run;
  return Boolean(run && terminal && terminal.project === project && run.terminalId === terminal.id
    && typeof run.runId === "string" && run.runId && run.runId === terminal.runId);
}

// A task is this window's current execution only when both sides name the same
// run and both observations still see it running. An older run of the task, a
// matching agent on another window or another project's window is never enough.
export function isCurrentRun(task, terminal, project = task?.project) {
  return sameRun(task, terminal, project) && task.status === "in_progress"
    && task.executionObservation?.state === "running" && terminal.observation?.state === "running";
}

// Pickup copy for a pending task. autoReceive only enables a reminder; only a
// Bridge claim moves the task out of pending.
export function pickupState(task, terminal) {
  if (task?.status !== "pending") return null;
  if (terminal?.observation?.state !== "running") return "waiting";
  return terminal.canAutoReceive === true && terminal.autoReceive === true ? "remind" : "manual";
}

// A Desktop row has an identity only through one explicit wake binding for the
// same project and agent. Agent id prefixes and context links are never used.
function uniqueDesktopBinding(bindings, project, agentId) {
  let match;
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (!binding || binding.project !== project || binding.agentId !== agentId) continue;
    if (match) return null;
    match = binding;
  }
  return typeof match?.threadId === "string" && match.threadId ? match : null;
}
export function desktopIdentity(bindings, project, agentId) {
  const binding = uniqueDesktopBinding(bindings, project, agentId);
  return binding ? { threadId: binding.threadId, title: binding.threadTitle || null } : null;
}

// Registration heartbeats describe task dispatch, not the native chat. Only a
// recent observation on one exact binding can describe its conversation state.
export function desktopConversationStatus(bindings, project, agentId, now = Date.now()) {
  const unknown = { label: "Conversation state unconfirmed", tone: "off", checkedAt: null };
  const recovery = uniqueDesktopBinding(bindings, project, agentId)?.recovery;
  const checked = Date.parse(recovery?.checkedAt);
  if (!Number.isFinite(checked) || checked > now || now - checked >= RECENT_ACTIVITY_MS) return unknown;
  if (recovery.code === "desktop_archived") return { label: "Conversation archived", tone: "off", checkedAt: recovery.checkedAt };
  if (recovery.enabled !== true) return unknown;
  const states = {
    running: ["Running", "running"], watching: ["No active turn observed", "idle"],
    waiting_for_user: ["Needs attention", "attention"], waiting_for_turn: ["Waiting for next turn", "idle"],
    waiting_for_retry: ["Waiting to retry", "attention"], unavailable: ["Conversation unavailable", "off"],
  };
  const status = states[recovery.state];
  return status ? { label: status[0], tone: status[1], checkedAt: recovery.checkedAt } : unknown;
}

// What a stopped or paused task asks of the user, from its recorded status only.
export function attentionState(task) {
  if (task?.needsInput && !["completed", "cancelled"].includes(task.status)) return "reply";
  if (task?.status === "blocked") return "blocked";
  return task?.status === "in_progress" && task.executionObservation?.state === "interrupted" ? "interrupted" : null;
}

export const windowRowKey = terminal => `terminal:${terminal.project}:${terminal.id}`;
export const desktopRowKey = agent => `desktop:${agent.project}:${agent.agentId}`;
// Registration is per project; a native Desktop conversation is not. Keep
// every association for work placement and route controls to its real owner.
export function groupDesktopAgents(agents, bindings, owners = []) {
  if (!agents.length) return [];
  const byRow = new Map();
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (!binding) continue;
    const key = desktopRowKey(binding);
    if (!byRow.has(key)) byRow.set(key, []);
    byRow.get(key).push(binding);
  }
  const groups = new Map();
  for (const agent of agents) {
    const row = desktopRowKey(agent);
    const binding = uniqueDesktopBinding(byRow.get(row), agent.project, agent.agentId);
    const key = binding ? `thread:${binding.threadId}` : row;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(agent);
  }
  return [...groups].map(([key, members]) => {
    if (members.length === 1) return members[0];
    const threadId = key.startsWith("thread:") ? key.slice("thread:".length) : null;
    const owner = threadId && owners.find(value => value.threadId === threadId);
    const selected = members.find(agent => agent.project === owner?.project && agent.agentId === owner?.agentId);
    const representative = selected ?? [...members].sort((a, b) => desktopRowKey(a).localeCompare(desktopRowKey(b)))[0];
    return { ...representative, desktopOwnerUnconfirmed: !selected,
      desktopAssociations: members.map(({ project, agentId }) => ({ project, agentId })) };
  });
}
const placeRanks = { attention: 0, current: 1, recorded: 2, pickup: 3 };
const placeRank = entry => entry.kind === "owned" ? (entry.attention ? 4 : 5) : placeRanks[entry.kind];

// Where open work appears on the home page. A row lists only work its own
// evidence supports: its current run, a run it recorded that has stopped or
// paused, or a pending task reserved for exactly that window or Desktop chat.
// Other open work stays with the window or chat that actually ran or claimed
// it, even when that row is archived, deleted outside the panel or not among
// the windows read so far; only work nothing has taken is "unpicked". A reply
// destination is never an owner. Groups carry { project, members, focus, open };
// windows are every window read so far, archived ones included.
export function placeWork(groups, windows, desktops) {
  const rows = new Map(), unpicked = [];
  const listed = Array.isArray(windows) ? windows : [];
  const agents = Array.isArray(desktops) ? desktops : [];
  const add = (key, entry) => { if (!rows.has(key)) rows.set(key, []); rows.get(key).push(entry); };
  // One agent's row: its Desktop chat, or exactly one window carrying it.
  const agentRow = (agentId, project) => {
    const desktop = agents.find(agent => (agent.desktopAssociations ?? [agent])
      .some(association => association.project === project && association.agentId === agentId));
    if (desktop) return { key: desktopRowKey(desktop), terminal: null };
    const matches = listed.filter(candidate => candidate.project === project && candidate.agentId === agentId);
    return matches.length === 1 ? { key: windowRowKey(matches[0]), terminal: matches[0] } : null;
  };
  // Who ran or claimed a task: the window its run names, else the agent that
  // executes or claimed it. key is null when that owner is not on a row read so
  // far; null overall means nothing has taken the task.
  const ownerOf = (member, project) => {
    const terminalId = member.run?.terminalId;
    if (typeof terminalId === "string" && terminalId) {
      const terminal = listed.find(candidate => candidate.project === project && candidate.id === terminalId);
      return terminal ? { key: windowRowKey(terminal), terminal } : { key: null };
    }
    const agentId = member.execution?.agentId || (member.status !== "pending" ? member.assignedAgentId : null);
    if (!agentId) return null;
    return agentRow(agentId, project) || { key: null };
  };
  for (const group of groups) {
    let placed = false, reserved = false;
    for (const member of group.members) {
      const attention = group.open ? attentionState(member) : null;
      const runWindow = member.run?.runId && (member.status === "in_progress" || attention)
        ? listed.find(terminal => sameRun(member, terminal, group.project)) : null;
      let kind = null, terminal = runWindow, key = runWindow ? windowRowKey(runWindow) : null;
      if (runWindow && isCurrentRun(member, runWindow, group.project)) kind = "current";
      else if (runWindow && attention) kind = "attention";
      else if (runWindow && group.open && member.status === "in_progress") kind = "recorded";
      else if (group.open && member.status === "pending") {
        // A reservation names an agent; it belongs to that agent even before
        // its row is read, and only points at a row when the agent has one.
        const target = member.assignedAgentId || member.targetAgentId;
        const row = target ? agentRow(target, group.project) : null;
        if (target) reserved = true;
        if (row) { kind = row.terminal ? "pickup" : "owned"; terminal = row.terminal; key = row.key; }
      }
      if (!kind) continue;
      placed = true;
      add(key, { kind, group, member, terminal, attention, pickup: kind === "pickup" ? pickupState(member, terminal) : null });
    }
    if (placed || !group.open) continue;
    const member = group.members.find(attentionState) || group.members.find(entry => entry.status === "pending") || group.focus || group.members[0];
    const entry = { kind: "owned", group, member, terminal: null, attention: attentionState(member), pickup: pickupState(member, null) };
    const owners = [member, ...group.members.filter(other => other !== member)].map(other => ownerOf(other, group.project)).filter(Boolean);
    const owner = owners.find(candidate => candidate.key);
    if (owner) add(owner.key, entry);
    else if (!owners.length && !reserved) unpicked.push(entry);
  }
  for (const entries of rows.values()) entries.sort((a, b) => placeRank(a) - placeRank(b));
  return { rows, unpicked };
}
