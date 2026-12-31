// Visible CLI delegation shared by open-claude-task and the coordinator.
// The window claims its own task; callers never claim on its behalf.
import { createHash } from "node:crypto";

import { validateCliPreferences } from "./cli-preferences.mjs";
import { startupChoices } from "./cli-startup.mjs";
import { codexQueueAvailable } from "./codex-queue.mjs";
import { configuredChannel, compactionPreference, createTerminal, launchNativeWindow } from "./terminals.mjs";
import { getTask, registerAgent, updateTask, prepareTaskWorkspace, requiresTaskPreparation } from "./workflow.mjs";

// Rejects unusable settings before any task, reservation or window exists.
export async function checkNativeClaudeSettings(root, settings, deps = {}) {
  validateCliPreferences("claude", Object.fromEntries(["model", "effort", "permissionMode"]
    .filter(field => settings[field] !== undefined && settings[field] !== null).map(field => [field, settings[field]])));
  compactionPreference(settings.autoCompactTokens, "claude");
  startupChoices("claude", settings.startup);
  return (await configuredChannel(root, "claude", settings, null, deps)).channel;
}

// A dispatch key (e.g. the task revision) gives each explicit continuation its own window.
export function nativeRequestId(taskId, dispatchKey) {
  const key = dispatchKey === undefined ? taskId : `${taskId}\0${dispatchKey}`;
  return `native-${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
}

// Opens one real window for a pending task and reserves the task to that window's agent
// just before launch. An omitted channel follows the current saved channel. A caller that
// already reserved the task to terminal-claude-<terminalId> passes that terminalId.
export async function openNativeClaudeTask(root, input, deps = {}) {
  return openNativeTask(root, { ...input, agentType: "claude" }, deps);
}

export async function openNativeTask(root, input, deps = {}) {
  const { project, taskId } = input;
  const agentType = input.agentType;
  // A rejected selection keeps its receipt, but a newly selected profile/channel
  // must get a new request even when the task itself has not changed. Helper
  // calls without an assignment retain their existing replay identity.
  let assignment = input.assignment, cwd = input.cwd;
  const dispatchKey = assignment ? JSON.stringify([input.dispatchKey, assignment.taskRevision,
    assignment.agentId, assignment.agentRevision, assignment.channelId, assignment.channelRevision]) : input.dispatchKey;
  const task = await (deps.getTask ?? getTask)(root, project, taskId);
  cwd = task.workspacePath ?? cwd;
  if (requiresTaskPreparation(task)) {
    const prepared = await (deps.prepareTaskWorkspace ?? prepareTaskWorkspace)(root, {
      project, taskId, expectedRevision: assignment?.taskRevision ?? task.revision,
    });
    cwd = prepared.workspacePath;
    if (assignment) assignment = { ...assignment, taskRevision: prepared.revision };
  }
  return createTerminal(root, {
    project, requestId: nativeRequestId(taskId, dispatchKey), agentType, title: input.title, cwd, taskId,
    ...(input.terminalId !== undefined ? { terminalId: input.terminalId } : {}),
    channelId: input.channelId, channelMode: input.channelMode, model: input.model ?? undefined, effort: input.effort,
    permissionMode: input.permissionMode, sandbox: input.sandbox, approvalPolicy: input.approvalPolicy,
    ...(input.fullAccess !== undefined ? { fullAccess: input.fullAccess } : {}),
    ...(input.recover !== undefined ? { recover: input.recover } : {}),
    ...(input.startup !== undefined ? { startup: input.startup } : {}),
    autoReceive: agentType === "claude" || agentType === "codex" && await codexQueueAvailable(deps),
    ...(input.autoCompactTokens !== undefined ? { autoCompactTokens: input.autoCompactTokens } : {}),
  }, {
    ...deps,
    // Only the two pre-launch checks may accept the selected CLI profile. The
    // runner checks the actual window reservation again before starting the CLI.
    nativeTaskAssignment: assignment,
    launch: async record => {
      await registerAgent(root, { project, agentId: record.agentId, agentType, runtime: "external",
        displayName: record.title, capabilities: ["implement", "review"], status: "unavailable" });
      // Never take over a reservation another window already holds; the loser of a race opens nothing.
      const current = await getTask(root, project, taskId);
      if (current.targetAgentId && current.targetAgentId !== record.agentId && current.targetAgentId !== assignment?.agentId)
        return { accepted: false, knownNotLaunched: true, code: "task_reserved" };
      if (current.targetAgentId !== record.agentId) {
        try { await updateTask(root, { project, taskId, expectedRevision: assignment?.taskRevision ?? current.revision, targetAgentId: record.agentId },
          { nativeDispatch: assignment ? { ...assignment, agentType } : null }); }
        catch { return { accepted: false, knownNotLaunched: true, code: "task_reserved" }; }
      }
      return (deps.launch ?? launchNativeWindow)(record);
    },
  });
}
