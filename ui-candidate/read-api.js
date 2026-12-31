import { request, readTask, readHandoff, readPanelState } from "../web/client.js";
import { isArchived, normalizePanelState, sortEntries } from "../web/panel-order.js";

const projectPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const idPattern = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const messages = {
  tasks: "Task list is unavailable. Refresh to try again.",
  terminals: "CLI window list is unavailable. Refresh to try again.",
  panel: "Saved display preferences are unavailable. Counts are unconfirmed.",
  handoff: "Task handoff is unavailable. Settlement and elapsed limit are unconfirmed.",
};

export const taskKey = (project, id) => `task:${project}:${id}`;
export const terminalKey = (project, id) => `terminal:${project}:${id}`;

function requireReference(project, id) {
  if (typeof project !== "string" || !projectPattern.test(project) || typeof id !== "string" || !idPattern.test(id)) {
    throw new Error("A project and task ID are required.");
  }
}

function requireIdentity(value, project, id) {
  if (value?.project !== project || value?.id !== id) throw new Error("Task identity was not confirmed.");
  return value;
}

function requireList(value, field) {
  if (!Array.isArray(value?.[field])) throw new Error("List was not confirmed.");
  for (const item of value[field]) requireReference(item?.project, item?.id);
  return value;
}

function requirePanel(value) {
  if (!value?.work?.items || !value?.terminals?.items) throw new Error("Display preferences were not confirmed.");
  return normalizePanelState(value);
}

const resultValue = (result) => result.status === "fulfilled" ? result.value : null;
const resultErrors = (results, sources) => results.flatMap((result, index) =>
  result.status === "rejected" ? [{ source: sources[index], message: messages[sources[index]] }] : []);

function hiddenTerminal(terminal, panel) {
  // Match the existing CLI controller: a confirmed native session owns its
  // archive state; other windows use the presentation-only panel preference.
  const nativeArchive = ["claude", "codex"].includes(terminal.agentType)
    && ["saved", "shared", "archived"].includes(terminal.session?.state);
  return nativeArchive ? terminal.session.state === "archived"
    : isArchived(panel, "terminals", terminalKey(terminal.project, terminal.id));
}

// Each side can fail independently. Null means unconfirmed, including initial
// counts; callers may retain a previous confirmed value with a stale notice.
// This candidate lists individual tasks, so reviews count as their own rows.
export async function loadOverview() {
  const results = await Promise.allSettled([
    request("/api/snapshot?scope=all").then((value) => requireList(value, "tasks")),
    request("/api/terminals?scope=all").then((value) => requireList(value, "terminals")),
    readPanelState().then(requirePanel),
  ]);
  const [snapshot, windows, panel] = results.map(resultValue);
  const tasks = snapshot && panel ? sortEntries(snapshot.tasks.filter((item) =>
    !isArchived(panel, "work", taskKey(item.project, item.id))), {
    state: panel, scope: "work", keyOf: (item) => taskKey(item.project, item.id), activityOf: (item) => item.updatedAt,
  }) : null;
  const terminals = windows && panel ? sortEntries(windows.terminals.filter((item) => !hiddenTerminal(item, panel)), {
    state: panel, scope: "terminals", keyOf: (item) => terminalKey(item.project, item.id), activityOf: (item) => item.lastUsedAt,
  }) : null;
  return {
    project: snapshot?.project ?? windows?.project ?? null,
    projects: snapshot?.projects ?? (windows ? [...new Set(windows.terminals.map((item) => item.project))].sort() : null),
    observedAt: snapshot?.observedAt ?? null,
    tasks, terminals,
    counts: { tasks: tasks?.length ?? null, terminals: terminals?.length ?? null },
    errors: resultErrors(results, ["tasks", "terminals", "panel"]),
  };
}

export async function loadTaskDetail(project, id) {
  requireReference(project, id);
  const results = await Promise.allSettled([
    readTask(id, project).then((value) => requireIdentity(value, project, id)),
    readHandoff(id, project).then((value) => {
      requireIdentity(value?.task, project, id);
      return value;
    }),
    // The terminal list endpoint does not accept a project selector. Resolve
    // associations from the all-project list using both project and task ID.
    request("/api/terminals?scope=all").then((value) => requireList(value, "terminals")),
  ]);
  const [task, handoff, windows] = results.map(resultValue);
  if (!task) throw new Error("Task details are unavailable. Refresh to try again.");
  const agentIds = [task.assignedAgentId, task.targetAgentId, task.execution?.agentId].filter(Boolean);
  const terminals = windows ? windows.terminals.filter((item) => item.project === project && (
    item.taskId === id || item.launchTaskId === id || agentIds.includes(item.agentId)
    || item.relatedWork?.some((work) => work.project === project && work.id === id)
  )) : null;
  const currentAgentId = agentIds[0];
  const terminal = terminals?.find((item) => item.taskId === id || item.launchTaskId === id)
    ?? terminals?.find((item) => currentAgentId && item.agentId === currentAgentId) ?? terminals?.[0] ?? null;
  return {
    task, handoff, terminal, terminals,
    // Keep task and handoff intact: separately fetched revisions are not one
    // atomic observation. Settlement and elapsedLimit live under handoff.task.
    consistent: handoff && Number.isSafeInteger(task.revision) && Number.isSafeInteger(handoff.task.revision)
      ? task.revision === handoff.task.revision : null,
    errors: resultErrors(results.slice(1), ["handoff", "terminals"]),
  };
}
