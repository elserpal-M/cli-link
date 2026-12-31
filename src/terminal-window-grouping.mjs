import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { listDesktopWake } from "./desktop-wake.mjs";
import { getTask, listAgents } from "./workflow.mjs";
import { terminalDisplayTitle } from "./terminal-titles.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const AGENT = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const GROUP = /^bridge-desktop-[0-9a-f]{32}$/;
const WINDOW = /^bridge-[0-9a-f-]{36}-[0-9a-f]{8}$/i;
// The exact agent ID CLI Link gives a managed CLI window (terminals.mjs).
const TERMINAL_AGENT = /^terminal-(claude|codex)-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const ANTIGRAVITY_APP = /^agy-app-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const NATIVE_TAB_FOCUS_UNAVAILABLE = "native_tab_focus_unavailable";
export const NATIVE_TAB_FOCUS_NOTICE = "当前无法核验此 CLI 标签的精确聚焦，请在 Windows Terminal 中手动选择对应标签；不会重复启动或关闭现有运行。";

// StartingTitle remains on the native content when its visible title or tab changes.
// Only launches that saved this contract may use it; never infer it for an old run.
export function nativeTabStartingTitle(record) {
  return record.nativeTabIdentity?.schemaVersion === 1 && UUID.test(record.runId ?? "")
    && record.nativeTabIdentity.runId === record.runId ? `CLI Link run ${record.runId}` : null;
}

export function nativeTabTitleSequence(record, session) {
  if (!nativeTabStartingTitle(record)) return "";
  return `\x1b]0;${terminalDisplayTitle(record, session).replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}\x07`;
}

export function isGroupedTerminalWindow(record) {
  if (record.kind === "background" || !["claude", "codex"].includes(record.agentType)) return false;
  const group = record.nativeWindowGroup;
  if (group?.schemaVersion !== 1) return false;
  if (group.ownerKind === "antigravity_app") {
    // Stored records have a project; launch and delegation also supply the root to verify the exact key.
    return typeof group.ownerId === "string" && ANTIGRAVITY_APP.test(group.ownerId)
      && typeof group.key === "string" && GROUP.test(group.key)
      && group.source === "task_reply" && typeof group.taskId === "string" && AGENT.test(group.taskId)
      && typeof record.project === "string" && record.project.length > 0 && group.project === record.project
      && (record.root == null || (typeof record.root === "string"
        && group.key === groupKey(record.root, record.project, group.ownerKind, group.ownerId)));
  }
  if (group.ownerKind === "terminal_agent") {
    return TERMINAL_AGENT.test(group.ownerId ?? "") && (GROUP.test(group.key ?? "") || WINDOW.test(group.key ?? ""));
  }
  return GROUP.test(group.key ?? "")
    && (group.ownerKind === "desktop_thread" ? UUID.test(group.ownerId ?? "")
      : group.ownerKind === "desktop_agent" && AGENT.test(group.ownerId ?? ""));
}

async function readTerminalRecord(root, project, terminalId) {
  return JSON.parse(await readFile(path.join(root, ".runtime", "terminals", project, `${terminalId}.json`), "utf8"));
}

// Work delegated by a CLI Link-managed CLI window opens as a tab in that
// window, or in the group the owner window itself belongs to, so a whole
// delegation tree shares one Windows Terminal window.
async function terminalOwnerGroup(root, record, agents, ownerId, taskId, deps) {
  const match = TERMINAL_AGENT.exec(ownerId);
  if (!match || ownerId === record.agentId) return null;
  const [, agentType, terminalId] = match;
  if (!agents.some(agent => agent.project === record.project && agent.agentId === ownerId
    && agent.runtime === "external" && agent.agentType === agentType)) return null;
  const owner = await (deps.readTerminalRecord ?? readTerminalRecord)(root, record.project, terminalId);
  if (owner?.id !== terminalId || owner.agentId !== ownerId || owner.project !== record.project
    || owner.agentType !== agentType || owner.kind === "background") return null;
  // The window the owner's current run was launched into.
  const key = terminalWindowTarget({ ...owner, root });
  if (!WINDOW.test(key ?? "") && !GROUP.test(key ?? "")) return null;
  return { schemaVersion: 1, key, ownerKind: "terminal_agent", ownerId, source: "task_reply", ...(taskId ? { taskId } : {}) };
}

function groupKey(root, project, ownerKind, ownerId) {
  const identity = [path.resolve(root), ownerKind, ownerId, ...(ownerKind === "desktop_agent" ? [project] : [])];
  const normalized = process.platform === "win32" ? identity.map(value => value.toLowerCase()) : identity;
  // App registrations use the exact project ID, not a case-folded Windows path.
  if (ownerKind === "antigravity_app") normalized.push(project);
  const digest = createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 32);
  return `bridge-desktop-${digest}`;
}

function groupFor(root, record, ownerKind, ownerId, source, taskId) {
  return { schemaVersion: 1, key: groupKey(root, record.project, ownerKind, ownerId), ownerKind, ownerId, source,
    ...(ownerKind === "antigravity_app" ? { project: record.project } : {}),
    ...(taskId ? { taskId } : {}) };
}

export async function selectTerminalWindowGroup(root, record, selection, deps = {}) {
  const unavailable = () => Object.assign(new Error("Select a registered Desktop conversation for this window group."), { code: "window_group_unavailable" });
  if (record.kind === "background" || !["claude", "codex"].includes(record.agentType)
    || !selection || typeof selection !== "object" || Array.isArray(selection)
    || Object.keys(selection).some(key => !["desktopAgentId", "expectedThreadId"].includes(key))
    || typeof selection.desktopAgentId !== "string" || !AGENT.test(selection.desktopAgentId)
    || typeof selection.expectedThreadId !== "string" || !UUID.test(selection.expectedThreadId)) throw unavailable();
  const [agents, bindings] = await Promise.all([
    (deps.listAgents ?? listAgents)(root, record.project),
    (deps.listDesktopWake ?? listDesktopWake)(root, record.project),
  ]);
  const owner = agents.find(agent => agent.project === record.project && agent.agentId === selection.desktopAgentId && agent.runtime === "desktop");
  const matching = bindings.filter(binding => binding.project === record.project && binding.agentId === owner?.agentId);
  if (!owner || matching.length !== 1 || matching[0].deleted === true
    || typeof matching[0].threadId !== "string" || matching[0].threadId.toLowerCase() !== selection.expectedThreadId.toLowerCase()) throw unavailable();
  return { ...groupFor(root, record, "desktop_thread", selection.expectedThreadId.toLowerCase(), "explicit"),
    desktopAgentId: selection.desktopAgentId };
}

export async function resolveTerminalWindowGroup(root, record, { taskId, ...deps } = {}) {
  if (record.kind === "background" || !["claude", "codex"].includes(record.agentType)) return null;
  const preference = record.windowGroupPreference;
  if (preference?.schemaVersion === 1 && preference.source === "explicit" && preference.ownerKind === "desktop_thread"
    && UUID.test(preference.ownerId ?? "")) {
    const selected = groupFor(root, record, "desktop_thread", preference.ownerId.toLowerCase(), "explicit");
    if (selected.key === preference.key) return selected;
  }
  try {
    // The saved creator is stable even when a task's reply destination changes
    // or the task is removed. Old context-derived groups are not creator proof.
    const saved = isGroupedTerminalWindow(record) && record.nativeWindowGroup.source === "task_reply"
      && AGENT.test(record.nativeWindowGroup.taskId ?? "") ? record.nativeWindowGroup : null;
    if (saved) {
      if (saved.ownerKind === "terminal_agent") {
        // Keep the original CLI controller, following its current window on a
        // reopen rather than following a task handed to another controller.
        const agents = await (deps.listAgents ?? listAgents)(root, record.project);
        return await terminalOwnerGroup(root, record, agents, saved.ownerId, saved.taskId, deps);
      }
      const group = groupFor(root, record, saved.ownerKind, saved.ownerId, "task_reply", saved.taskId);
      if (group.key === saved.key) return group;
    }
    // Reading another chat's context does not make it this CLI's controller.
    // Resolve the registered creator only when no valid saved group exists.
    const originTaskId = taskId ?? record.launchTaskId
      ?? saved?.taskId;
    if (!AGENT.test(originTaskId ?? "")) return null;
    const task = await (deps.getTask ?? getTask)(root, record.project, originTaskId);
    if (task?.id !== originTaskId || task.project !== record.project
      || typeof task.replyToAgentId !== "string" || !AGENT.test(task.replyToAgentId)) return null;
    const agents = await (deps.listAgents ?? listAgents)(root, record.project);
    const app = ANTIGRAVITY_APP.test(task.replyToAgentId) && agents.find(agent => agent.project === record.project
      && agent.agentId === task.replyToAgentId && agent.agentType === "antigravity");
    if (app) {
      if (app.runtime !== "external" || typeof record.project !== "string" || !record.project) return null;
      return groupFor(root, record, "antigravity_app", app.agentId, "task_reply", originTaskId);
    }
    const owner = agents.find(agent => agent.project === record.project
      && agent.agentId === task.replyToAgentId && agent.runtime === "desktop");
    if (!owner) return await terminalOwnerGroup(root, record, agents, task.replyToAgentId, originTaskId, deps);
    const bindings = await (deps.listDesktopWake ?? listDesktopWake)(root, record.project);
    const matching = bindings.filter(binding => binding.project === record.project && binding.agentId === owner.agentId);
    if (matching.length) {
      if (matching.length !== 1 || !UUID.test(matching[0].threadId ?? "")) return null;
      return groupFor(root, record, "desktop_thread", matching[0].threadId.toLowerCase(), "task_reply", originTaskId);
    }
    return groupFor(root, record, "desktop_agent", owner.agentId, "task_reply", originTaskId);
  } catch { return null; }
}

export function terminalWindowTarget(record) {
  return isGroupedTerminalWindow(record) ? record.nativeWindowGroup.key : record.windowKey;
}

export function projectTerminalWindow(record, observed) {
  if (record.kind === "background") return { mode: "background", canFocus: false, code: "focus_unavailable", message: null };
  const grouped = isGroupedTerminalWindow(record);
  const missingIdentity = grouped && !nativeTabStartingTitle(record);
  const preference = record.windowGroupPreference;
  return { mode: grouped ? "desktop_tabs" : "independent", canGroup: ["claude", "codex"].includes(record.agentType),
    ...(process.platform === "win32" && record.agentType === "codex" && !record.nativeControlEnabled && nativeTabStartingTitle(record)
      && UUID.test(record.nativeSessionId ?? "") && observed?.state === "running" ? { canClose: true } : {}),
    ...(grouped ? { group: { ownerKind: record.nativeWindowGroup.ownerKind, ownerId: record.nativeWindowGroup.ownerId,
      source: record.nativeWindowGroup.source, taskId: record.nativeWindowGroup.taskId ?? null } } : {}),
    ...(preference?.source === "explicit" && UUID.test(preference.ownerId ?? "") ? {
      groupPreference: { desktopAgentId: preference.desktopAgentId, threadId: preference.ownerId,
        pending: record.nativeWindowGroup?.key !== preference.key },
    } : {}),
    canFocus: !missingIdentity && WINDOW.test(record.windowKey ?? "") && ["running", "starting"].includes(observed?.state),
    code: missingIdentity ? NATIVE_TAB_FOCUS_UNAVAILABLE : null, message: missingIdentity ? NATIVE_TAB_FOCUS_NOTICE : null };
}
