import path from 'node:path';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { antigravityChannel, clearAntigravityAuthEnv } from './cli-channels.mjs';
import { antigravityMcpServer, prepareAntigravityTaskTurn } from './antigravity-tasks.mjs';
import { prepareAntigravityProfile } from './antigravity-profile.mjs';
import { prepareAntigravityTerminal } from './antigravity-terminal.mjs';
import { AGENT_REFRESH_INTERVAL_MS, getTask, listAgents, registerAgent, heartbeatAgent, setAgentStatus } from './workflow.mjs';

// The visible native TUI and ACP share CLI Link's task/attempt validation and
// handoff prompt. Native MCP operations, not terminal text, settle the task.
export async function runAntigravityNativeTask(root, input, deps = {}) {
  const { project, taskId, agentId, sessionId, channelId, executable, nativeDataDir, logFile } = input;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId ?? '') || agentId !== `agy-cli-${sessionId}`
      || !path.isAbsolute(executable ?? '') || !path.isAbsolute(nativeDataDir ?? ''))
    throw new Error('Choose the exact original native conversation, identity and executable.');
  await (deps.stat ?? stat)(path.join(nativeDataDir,'conversations',sessionId+'.db'));
  const task = await (deps.getTask ?? getTask)(root,project,taskId);
  const cwd = task.workspacePath ?? task.cwd;
  const connection = await (deps.channel ?? antigravityChannel)({channelId});
  const previous = (await (deps.listAgents ?? listAgents)(root,project)).find(x=>x.agentId===agentId);
  if (!previous || previous.agentType !== 'antigravity' || previous.runtime !== 'external')
    throw new Error('The original Antigravity conversation is not registered.');
  const model = input.model ?? connection.channel.model;
  await (deps.registerAgent ?? registerAgent)(root,{project,agentId,agentType:'antigravity',runtime:'external',
    displayName:previous.displayName,capabilities:previous.capabilities,model,channel:connection.channel,status:'available',quality:previous.quality});
  let heartbeat;
  try {
    const {prompt} = await prepareAntigravityTaskTurn(root,{...input,cwd},deps);
    const baseEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(?:KELIVO_BRIDGE_|CLI_LINK_CLIENT$|OPENAI_|ANTHROPIC_)/.test(key)));
    clearAntigravityAuthEnv(baseEnv);
    const env = {...baseEnv,...connection.env,KELIVO_BRIDGE_ROOT:root,KELIVO_BRIDGE_PROJECT:project,KELIVO_BRIDGE_AGENT_ID:agentId,CLI_LINK_CLIENT:'antigravity'};
    const account = connection.authMethod === 'oauth-personal';
    if (account) {
      const { geminiDir } = await (deps.prepareProfile ?? prepareAntigravityProfile)({
        profileDir: input.profileDir ?? path.resolve(root, '.runtime', 'antigravity-profiles', sessionId),
        nativeDataDir, sessionId, modelSettings: connection.settings });
      const homeDirectory = path.dirname(geminiDir);
      const bridge = antigravityMcpServer(root, { project, agentId });
      await (deps.prepareTerminal ?? prepareAntigravityTerminal)({ homeDirectory, cwd }, {
        command: bridge.command, args: bridge.args, env: Object.fromEntries(bridge.env.map(entry => [entry.name, entry.value])),
      }, connection.settings);
      env.USERPROFILE = env.HOME = homeDirectory;
    }
    // Tool-host color suppression must never leak into a user-visible terminal.
    delete env.NO_COLOR; delete env.FORCE_COLOR;
    if (env.TERM === 'dumb') delete env.TERM;
    const fullAccess = input.fullAccess === true;
    const nativePrompt = `${prompt}\nUse call_mcp_tool (ServerName=cli_link) for native MCP tools; read their schemas first.`;
    const provider = account ? {} : { ...connection.settings, modelProvider: 'gemini' };
    const args = ['--conversation',sessionId,'--settings',JSON.stringify({...provider,colorScheme:'dark',...(!account ? { trustedWorkspaces: [cwd] } : {})}),
      ...(fullAccess ? ['--dangerously-skip-permissions'] : []),
      ...(model ? ['--model',model] : []),...(logFile ? ['--log-file',logFile] : []),'--prompt-interactive',nativePrompt];
    const child = (deps.spawn ?? spawn)(executable,args,{cwd,env,stdio:'inherit',windowsHide:false});
    const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>resolve(code));});
    await input.onStarted?.({pid:child.pid,sessionId,taskId,attempt:task.attempts,channel:connection.channel,model,permissionMode:fullAccess?'full-access':'default'});
    heartbeat=setInterval(()=>void (deps.heartbeatAgent ?? heartbeatAgent)(root,{project,agentId}).catch(()=>{}),AGENT_REFRESH_INTERVAL_MS);
    const code=await exited;
    return {code,task:await (deps.getTask ?? getTask)(root,project,taskId)};
  } finally {
    clearInterval(heartbeat);
    await (deps.setAgentStatus ?? setAgentStatus)(root,{project,agentId,status:'unavailable',quality:previous.quality,note:'Native window closed; original conversation and task retained.'});
  }
}
