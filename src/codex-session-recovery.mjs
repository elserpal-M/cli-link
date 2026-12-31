import { inspectCodexSession } from "./codex-history.mjs";
import { readSessionPreview } from "./session-preview.mjs";
import { readCodexRecoveryTurn, resourceMismatchRecoveryEnabled } from "./codex-recovery.mjs";
import { readTerminalActivity, windowClaim } from "./terminal-activity.mjs";
import { getTask } from "./workflow.mjs";

const failed = code => { throw Object.assign(new Error(code), { code }); };
export const sessionRecoveryPrompt = record => [
  "Continue the existing work in this fresh chat; do not repeat completed work.",
  `Use project=${record.project}, agentId=${record.agentId}, terminalId=${record.id}.`,
  "First read cli_link_read_session_handoff. It gives a compact checkpoint and the complete history index; read specific sourceSessionId pages and cli_link_get_task/cli_link_get_handoff only as needed, especially before actions whose constraints were clipped.",
  "Keep the current claim/attempt, workspace, settings and Desktop binding. Do not reclaim in_progress work, restart completed work, or resume/fork old remote items.",
].join("\n");

// The old native history stays in its owned home. Read only visible text on demand;
// no raw error, provider item, tool output or hidden reasoning is copied to a new log.
export async function readSessionHandoff(root, record, deps = {}) {
  const recovery = record.sessionRecovery;
  if (!recovery?.fromSessionId) failed("recovery_context_unavailable");
  const sourceIds = [...new Set([...(recovery.sourceSessionIds ?? []), recovery.fromSessionId])];
  if (deps.sourceSessionId !== undefined && !sourceIds.includes(deps.sourceSessionId)) failed("recovery_context_unavailable");
  const read = deps.readPreview ?? readSessionPreview;
  const compact = deps.sourceSessionId === undefined && deps.before === undefined;
  const sources = [];
  for (const sourceSessionId of deps.sourceSessionId ? [deps.sourceSessionId] : sourceIds) {
    const session = await (deps.inspectSession ?? inspectCodexSession)(record, sourceSessionId);
    if (!["saved", "shared"].includes(session.state)) failed("recovery_context_unavailable");
    const first = await read(session, "codex", 1), recent = await read(session, "codex", deps.before);
    sources.push({ sourceSessionId,
      messages: [...new Map([...first.messages, ...recent.messages].map(message => [message.index, message])).values()],
      nextBefore: recent.nextBefore, earlierHistoryAvailable: recent.nextBefore !== null });
  }
  let messages = sources.flatMap(source => source.messages.map(message => ({ ...message, sourceSessionId: source.sourceSessionId })));
  const taskId = recovery.claim?.id ?? record.launchTaskId;
  const task = taskId ? await (deps.getTask ?? getTask)(root, record.project, taskId) : null;
  if (!messages.length && !task) failed("recovery_context_unavailable");
  const excerpt = (value, length) => {
    const text = value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
    return text.length > length ? text.slice(0, length) + " [clipped; read full source]" : value;
  };
  if (compact) {
    // Keep the original constraint and the newest progress first. Intermediate
    // sessions remain indexed instead of multiplying every startup's context.
    const selected = [messages[0], ...[...sources].reverse().map(source => {
      const message = source.messages.at(-1);
      return message ? { ...message, sourceSessionId: source.sourceSessionId } : null;
    })].filter(Boolean);
    let budget = 4000;
    messages = [...new Map(selected.map(message => [`${message.sourceSessionId}:${message.index}`, message])).values()]
      .flatMap(message => {
        if (!budget) return [];
        const length = Math.min(budget, messages[0]?.sourceSessionId === message.sourceSessionId && message.index === 0 ? 1600 : 1000);
        budget -= Math.min(message.text.length, length);
        return [{ ...message, text: excerpt(message.text, length), truncated: message.truncated || message.text.length > length }];
      });
  }
  const taskView = task ? { id: task.id, status: task.status, attempts: task.attempts, assignedAgentId: task.assignedAgentId,
    goal: task.goal, cwd: task.cwd, checkpoint: task.checkpoint, progress: task.progress, summary: task.summary,
    nextAction: task.nextAction, instructions: task.instructions } : null;
  if (compact && taskView) {
    for (const [key, length] of [["goal", 1000], ["checkpoint", 1200], ["progress", 600], ["summary", 600], ["nextAction", 600]])
      taskView[key] = excerpt(taskView[key], length);
    delete taskView.instructions;
  }
  return { sourceSessionId: recovery.fromSessionId, currentSessionId: record.nativeSessionId,
    project: record.project, agentId: record.agentId, terminalId: record.id,
    task: taskView, compact,
    messages, sources: sources.map(({ messages: _messages, ...source }) => source),
    nextBefore: sources.at(-1).nextBefore, earlierHistoryAvailable: compact || sources.some(source => source.earlierHistoryAvailable),
    guidance: "Original visible history is preserved for every indexed session. This overview may clip text; before acting on missing constraints, read cli_link_read_session_handoff with sourceSessionId for that session, then before=nextBefore for older pages. Read cli_link_get_task/cli_link_get_handoff for full task details and queued instructions. Verify the working tree and continue from the latest checkpoint; do not repeat completed work." };
}

export async function confirmSessionRecovery(root, record, deps = {}) {
  const plan = record.sessionRecovery;
  if (!record.recover || !resourceMismatchRecoveryEnabled(record) || plan?.state !== "requested"
    || plan.runId !== record.runId || plan.fromSessionId !== record.nativeSessionId
    || (deps.now ?? Date.now)() >= plan.deadlineAt) failed("codex_session_recovery_changed");
  const turn = await (deps.readCodexTurn ?? readCodexRecoveryTurn)(record, deps);
  const activity = await (deps.readActivity ?? readTerminalActivity)(record);
  const claim = await windowClaim(root, record, deps);
  if (turn?.id !== plan.turnId || turn.status !== "failed" || turn.failure?.recovery !== "new_session"
    || !activity || activity.updatedAt !== plan.activityAt || activity.runId !== record.runId
    || activity.sessionId !== record.nativeSessionId || ["needs_input", "exited"].includes(activity.phase)
    || activity.event === "Interrupt" || claim === undefined || JSON.stringify(claim) !== JSON.stringify(plan.claim))
    failed("codex_session_recovery_changed");
  // Check that progress can actually be handed over before stopping the old CLI.
  await readSessionHandoff(root, record, deps);
  return plan;
}
