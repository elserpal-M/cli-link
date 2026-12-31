#!/usr/bin/env node
// Native CC delegation for a controller that can already use Bridge. This reuses the
// existing task/terminal APIs; the background worker and review runner are unchanged.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { atomicWrite } from "../src/atomic-file.mjs";
import { checkNativeClaudeSettings, openNativeClaudeTask } from "../src/native-dispatch.mjs";
import { createTask, listTasks, prepareTaskWorkspace, registerAgent } from "../src/workflow.mjs";
import { listTerminals } from "../src/terminals.mjs";

export async function openClaudeTask(root, input, deps = {}) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.project ?? "") || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.taskId ?? "")) throw new Error("Explicit project and stable taskId are required.");
  if (!input.replyToAgentId || !input.channelId && input.channelMode !== "shared-fallback" || !input.model || !input.effort || !input.permissionMode) throw new Error("Specify the controller and channel/model/effort/permissions explicitly.");
  if (!path.isAbsolute(input.cwd ?? "") || !input.goal || !input.title) throw new Error("Specify absolute cwd, title and goal.");
  if (input.kind === "review" || input.requireCrossReview) throw new Error("Use the existing review workflow for cross-review; this entry opens an interactive participant.");
  // Configured checks run when the controller settles the reported result (settle-native-task.mjs).
  if (input.checks !== undefined && (!Array.isArray(input.checks) || input.checks.length > 20 || !input.checks.every(check =>
    typeof check?.command === "string" && /^[\w.-]{1,120}$/.test(check.command)
    && (check.args === undefined || Array.isArray(check.args) && check.args.length <= 30 && check.args.every(arg => typeof arg === "string" && arg.length <= 500))
    && (check.timeoutMs === undefined || Number.isInteger(check.timeoutMs) && check.timeoutMs >= 1000 && check.timeoutMs <= 7200000)))) {
    throw new Error("Checks must be up to 20 {command, args?, timeoutMs?} entries.");
  }
  const directory = path.join(path.resolve(root), ".runtime", "native-delegations", input.project);
  await mkdir(directory, { recursive: true });
  const receiptPath = path.join(directory, input.taskId + ".json");
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  // Only replays of this delegation serialize here. A running coordinator never sees the task
  // unreserved: it is created reserved to the window's external agent, which no coordinator claims.
  const unlock = await acquireDirectoryLock(receiptPath + ".lock", { waitMs: 15000 });
  try {
    const old = await readFile(receiptPath, "utf8").then(JSON.parse).catch(e => { if (e.code === "ENOENT") return null; throw e; });
    if (old && old.fingerprint !== fingerprint) throw new Error("This taskId already belongs to a different native delegation.");
    if (old?.terminalId) return { ...old, duplicate: true,
      terminal: (await listTerminals(root, input.project, deps)).terminals.find(t => t.id === old.terminalId) };
    let task = (await listTasks(root, input.project)).find(t => t.id === input.taskId);
    if (task && !old) throw new Error("The task already exists; inspect it instead of opening duplicate work.");
    // Unusable settings fail here, before a task exists that no window could claim.
    if (!task) await checkNativeClaudeSettings(root, input, deps);
    // A receipt from an earlier helper version whose task exists resumes its own flow: its window
    // record, if any, is found again by request ID, and the launch step reserves the task only if
    // it is still free. One interrupted before its task was created moves to the planned-ID flow.
    const legacy = Boolean(old) && !old.plannedTerminalId && Boolean(task);
    // The window's ID is chosen and recorded first, so a replay reuses the same reservation.
    const plannedTerminalId = legacy ? undefined : old?.plannedTerminalId ?? randomUUID();
    const agentId = `terminal-claude-${plannedTerminalId}`;
    if (!legacy && !old?.plannedTerminalId) await atomicWrite(receiptPath, JSON.stringify({ fingerprint, taskId: input.taskId, state: "preparing", plannedTerminalId }));
    if (!legacy && !task?.targetAgentId) await registerAgent(root, { project: input.project, agentId, agentType: "claude", runtime: "external",
      displayName: input.title.slice(0, 120), capabilities: ["implement", "review"], status: "unavailable" });
    task ??= await createTask(root, { project: input.project, taskId: input.taskId, kind: input.kind ?? "implementation",
      title: input.title, goal: input.goal, cwd: input.cwd, baseRef: input.baseRef ?? "HEAD",
      replyToAgentId: input.replyToAgentId, targetAgentId: agentId, maxAttempts: 1,
      ...(input.checks ? { checks: input.checks } : {}), ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}) });
    if (task.status !== "pending") throw new Error("The task is no longer pending; inspect its current execution.");
    if (!legacy && task.targetAgentId !== agentId) throw new Error("The task is reserved to another agent; inspect it instead of opening duplicate work.");
    if (input.kind !== "coordination") task = await prepareTaskWorkspace(root, { project: input.project, taskId: task.id });
    const result = await openNativeClaudeTask(root, { project: input.project, taskId: task.id, title: input.title, cwd: task.cwd,
      channelId: input.channelId, channelMode: input.channelMode, model: input.model, effort: input.effort, permissionMode: input.permissionMode, ...(legacy ? {} : { terminalId: plannedTerminalId }),
      ...(input.startup !== undefined ? { startup: input.startup } : {}),
      ...(input.autoCompactTokens !== undefined ? { autoCompactTokens: input.autoCompactTokens } : {}) }, deps);
    const receipt = { fingerprint, project: input.project, taskId: task.id, terminalId: result.terminal.id,
      agentId: result.terminal.agentId, action: result.action, state: "opened", at: new Date().toISOString() };
    await atomicWrite(receiptPath, JSON.stringify(receipt) + "\n");
    return { ...receipt, terminal: result.terminal };
  } finally { await unlock(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [root, inputPath] = process.argv.slice(2);
    if (!root || !inputPath || process.argv.length !== 4) throw new Error("Usage: node open-claude-task.mjs <absolute CLI Link root> <input.json>");
    const result = await openClaudeTask(root, JSON.parse(await readFile(inputPath, "utf8")));
    console.log(JSON.stringify(result));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
