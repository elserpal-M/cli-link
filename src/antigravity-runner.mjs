import path from "node:path";
import { antigravityChannel, clearAntigravityAuthEnv } from "./cli-channels.mjs";
import { resolveNativeExecutable } from "./cli-installation.mjs";
import { prepareAntigravityProfile } from "./antigravity-profile.mjs";
import { startAntigravityAcp } from "./antigravity-acp.mjs";
import { antigravityMcpServer, dispatchAntigravityTask, continueAntigravityTask } from "./antigravity-tasks.mjs";
import { AGENT_REFRESH_INTERVAL_MS, getTask, listAgents, registerAgent, heartbeatAgent, setAgentStatus } from "./workflow.mjs";

const invalid = message => { throw Object.assign(new Error(message), { code: "agy_task_unavailable" }); };

// One maintained CLI Link entry for connection, initial dispatch and continuation.
// The task/MCP queue remains the authority; ACP only transports the native turn.
export async function openAntigravitySession(root, input, deps = {}) {
  const { project, sessionId, agentId, cwd, profileDir, nativeDataDir, channelId, databasePath,
    model, mode, logFile, onPermission, onText, onEvent } = input;
  if (agentId !== `agy-cli-${sessionId}` || !path.isAbsolute(cwd ?? ""))
    invalid("Use this native conversation's stable CLI Link identity and absolute workspace.");
  const connection = await (deps.channel ?? antigravityChannel)({ channelId, databasePath });
  const native = input.executable ? { path: input.executable }
    : await (deps.resolveExecutable ?? resolveNativeExecutable)("antigravity");
  if (!native?.path) invalid("Antigravity CLI is not installed.");
  const profile = await (deps.prepareProfile ?? prepareAntigravityProfile)({
    profileDir: profileDir ?? path.resolve(root, ".runtime", "antigravity-profiles", sessionId),
    nativeDataDir, sessionId, modelSettings: connection.settings });
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:KELIVO_BRIDGE_|CLI_LINK_CLIENT$|OPENAI_|ANTHROPIC_)/.test(key)));
  clearAntigravityAuthEnv(baseEnv);
  if (connection.authMethod === "oauth-personal") {
    const home = path.dirname(profile.geminiDir);
    Object.assign(baseEnv, { HOME: home, USERPROFILE: home });
  }
  const client = (deps.start ?? startAntigravityAcp)({ executable: native.path, cwd, geminiDir: profile.geminiDir,
    env: { ...baseEnv, ...connection.env }, logFile, onPermission, onText, onEvent });
  try {
    const loaded = await client.load({ sessionId, cwd, mcpServers: [antigravityMcpServer(root, { project, agentId })],
      authMethod: connection.authMethod, interactiveLogin: input.interactiveLogin === true,
      model: model ?? (input.useChannelModel ? connection.channel.model : undefined), mode, preferDefaultMode: input.useChannelModel === true });
    if (loaded.models) onEvent?.({ type: "models", model: loaded.model, models: loaded.models });
    return { session: client, loaded, channel: connection.channel };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function connectAntigravitySession(root, input, deps = {}) {
  const { project, agentId } = input;
  const previous = (await (deps.listAgents ?? listAgents)(root, project)).find(item => item.agentId === agentId);
  if (previous && (previous.agentType !== "antigravity" || previous.runtime !== "external"))
    invalid("This identity belongs to a different client.");
  const connection = await openAntigravitySession(root, { ...input, useChannelModel: true }, deps);
  const { loaded, session: client } = connection;
  let heartbeat;
  try {
    await (deps.registerAgent ?? registerAgent)(root, { project, agentId, agentType: "antigravity", runtime: "external",
      displayName: previous?.displayName ?? "Antigravity CLI", capabilities: previous?.capabilities ?? ["implementation", "research"],
      model: loaded.model, channel: connection.channel, status: "available", quality: previous?.quality ?? "normal" });
    heartbeat = setInterval(() => { void (deps.heartbeatAgent ?? heartbeatAgent)(root, { project, agentId }).catch(() => {}); }, AGENT_REFRESH_INTERVAL_MS);
    return { ...connection, async close() {
      clearInterval(heartbeat);
      await client.close();
      await (deps.setAgentStatus ?? setAgentStatus)(root, { project, agentId, status: "unavailable", quality: previous?.quality ?? "normal",
        note: "CLI Link native turn ended; conversation and task checkpoint retained." });
    } };
  } catch (error) {
    clearInterval(heartbeat);
    await client.close();
    throw error;
  }
}

export async function runAntigravityTask(root, input, deps = {}) {
  const task = await (deps.getTask ?? getTask)(root, input.project, input.taskId);
  const continuing = input.expectedAttempt !== undefined;
  if (task.revision !== input.expectedRevision || task.targetAgentId !== input.agentId || !task.replyToAgentId
    || (continuing ? task.status !== "in_progress" || task.assignedAgentId !== input.agentId || task.attempts !== input.expectedAttempt
      : task.status !== "pending" || task.attempts >= task.maxAttempts))
    invalid("Refresh the exact task and attempt before starting Antigravity.");
  const cwd = task.workspacePath ?? task.cwd;
  const connected = await (deps.connect ?? connectAntigravitySession)(root, { ...input, cwd });
  try {
    const execute = continuing ? continueAntigravityTask : dispatchAntigravityTask;
    return { ...(await execute(root, { ...input, session: connected.session }, deps)), channel: connected.channel, loaded: connected.loaded };
  } finally { await connected.close(); }
}
