import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPacket } from "./store.mjs";
import { getTask, listAgents, requiresTaskPreparation } from "./workflow.mjs";

const entity = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const invalid = message => { throw Object.assign(new Error(message), { code: "agy_task_unavailable" }); };

export function antigravityMcpServer(root, { project, agentId }) {
  if (!entity.test(project ?? "") || !entity.test(agentId ?? "")) invalid("Choose an exact CLI Link project and conversation identity.");
  return { name: "cli_link", command: process.execPath,
    args: [fileURLToPath(new URL("./server.mjs", import.meta.url))],
    env: Object.entries({ KELIVO_BRIDGE_ROOT: path.resolve(root), KELIVO_BRIDGE_PROJECT: project,
      KELIVO_BRIDGE_AGENT_ID: agentId, CLI_LINK_CLIENT: "antigravity" }).map(([name, value]) => ({ name, value })) };
}

// One explicitly selected task, one model turn. Claiming and reporting remain
// real MCP operations in the original conversation, with the existing revisions,
// checkpoints and replyToAgentId. No status is invented from the model's text.
export async function prepareAntigravityTaskTurn(root, { project, taskId, agentId, expectedRevision, expectedAttempt, cwd: sessionCwd }, deps = {}) {
  if (!entity.test(taskId ?? "") || !entity.test(agentId ?? "") || !entity.test(project ?? "")) invalid("An exact task and recipient are required.");
  const readTask = deps.getTask ?? getTask;
  const task = await readTask(root, project, taskId);
  const continuing = expectedAttempt !== undefined;
  const validState = continuing
    ? Number.isSafeInteger(expectedAttempt) && expectedAttempt > 0 && task.status === "in_progress"
      && task.assignedAgentId === agentId && task.execution?.agentId === agentId
      && task.attempts === expectedAttempt && task.execution.attempt === expectedAttempt
    : task.status === "pending" && task.attempts < task.maxAttempts;
  if (task.revision !== expectedRevision || !validState || task.targetAgentId !== agentId
    || !task.replyToAgentId || requiresTaskPreparation(task))
    invalid("The selected task is not ready for this Antigravity conversation. Refresh its handoff.");
  const cwd = task.workspacePath ?? task.cwd;
  if (!cwd || path.resolve(cwd) !== path.resolve(sessionCwd ?? "")) invalid("The task belongs to a different workspace.");
  const agents = await (deps.listAgents ?? listAgents)(root, project);
  const agent = agents.find(item => item.agentId === agentId);
  if (agent?.agentType !== "antigravity" || agent.runtime !== "external" || agent.effectiveStatus === "unavailable")
    invalid("This Antigravity conversation is not registered and available.");
  if (task.dependsOnTaskId && (await readTask(root, project, task.dependsOnTaskId)).status !== "completed")
    invalid("The selected task's dependency has not completed.");
  // Common reporting/instruction rules belong to the MCP connection. A resumed
  // conversation only needs the task reference and current continuation state.
  const prompt = continuing ? [
    `CLI Link: continue ${taskId}, attempt ${expectedAttempt}, revision ${expectedRevision} (already claimed).`,
    "Read cli_link_get_task first for the checkpoint and new instructions, then continue and report through CLI Link.",
  ].join("\n") : [
    `CLI Link: project=${project}; task=${taskId}; agent=${agentId}.`,
    "Read cli_link_get_task, incorporate queued instructions, then claim and carry out the task.",
    "Report with cli_link_update_task (sender=antigravity).",
  ].join("\n");
  return { task, prompt };
}

async function executeTask(root, { project, taskId, agentId, expectedRevision, expectedAttempt, session, signal }, deps = {}) {
  const { task, prompt } = await prepareAntigravityTaskTurn(root, { project, taskId, agentId, expectedRevision, expectedAttempt, cwd: session.cwd }, deps);
  const readTask = deps.getTask ?? getTask;
  const continuing = expectedAttempt !== undefined;
  const turn = await session.prompt(prompt, { signal });
  const current = await readTask(root, project, taskId);
  let packet = null;
  if (current.lastPacketId && current.assignedAgentId === agentId && current.execution?.agentType === "antigravity")
    packet = await (deps.getPacket ?? getPacket)(root, project, current.lastPacketId);
  const reported = current.assignedAgentId === agentId && current.execution?.attempt === current.attempts
    && current.attempts === task.attempts + (continuing ? 0 : 1) && ["completed", "awaiting_review", "blocked"].includes(current.status);
  return { sessionId: session.sessionId, stopReason: turn.stopReason ?? null,
    task: current, packet, reported, completed: reported && current.status === "completed" && Boolean(packet) };
}

export function dispatchAntigravityTask(root, input, deps) {
  if (input.expectedAttempt !== undefined) invalid("Use continuation for a task that has already been claimed.");
  return executeTask(root, input, deps);
}

export function continueAntigravityTask(root, input, deps) {
  if (input.expectedAttempt === undefined) invalid("Read the current task attempt before continuing.");
  return executeTask(root, input, deps);
}
