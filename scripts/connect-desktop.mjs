import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCodexAppContext, desktopError } from '../src/codex-app-client.mjs';
import { configureDesktopWake, listDesktopWake } from '../src/desktop-wake.mjs';
import { heartbeatAgent, listAgents, registerAgent } from '../src/workflow.mjs';

// Run inside the intended Desktop task, whose command environment carries the
// installed App Tools connection even when a long-lived Bridge MCP does not.
export async function connectCurrentDesktop({ root, project, env = process.env, refreshOnly = false, agentId: requestedAgentId }, dependencies = {}) {
  const context = await discoverCodexAppContext(env);
  const bindings = (await listDesktopWake(root, project)).filter(binding => binding.threadId === context.threadId);
  if (bindings.length > 1) throw desktopError('desktop_connection_ambiguous');
  const binding = bindings[0];
  if (requestedAgentId && binding && binding.agentId !== requestedAgentId) throw desktopError('desktop_target_mismatch');
  if (refreshOnly && !binding) throw desktopError('desktop_connection_required');
  const agentId = binding?.agentId ?? requestedAgentId ?? `codex-desktop-${context.threadId}`;
  const agent = (await listAgents(root, project)).find(item => item.agentId === agentId);
  if (agent) {
    if (agent.runtime !== 'desktop' || agent.agentType !== 'codex') throw desktopError('desktop_agent_required');
    await heartbeatAgent(root, { project, agentId });
  } else {
    await registerAgent(root, { project, agentId, agentType: 'codex', runtime: 'desktop',
      capabilities: ['coordinate', 'review'], displayName: 'Codex Desktop', status: 'available' });
  }
  return configureDesktopWake(root, { project, agentId, enabled: refreshOnly ? binding.enabled : true, expectedRevision: binding?.revision ?? 0 },
    { context, ...(dependencies.connectApp ? { connectApp: dependencies.connectApp } : {}) });
}

function argumentsFor(argv) {
  const options = { root: process.env.KELIVO_BRIDGE_ROOT || path.resolve(import.meta.dirname, '../../shared') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') return { help: true };
    if (argv[i] === '--refresh') { options.refreshOnly = true; continue; }
    const name = { '--root': 'root', '--project': 'project' }[argv[i]];
    if (!name || !argv[i + 1] || argv[i + 1].startsWith('--')) throw desktopError('invalid_desktop_connect_arguments');
    options[name] = argv[++i];
  }
  if (!options.project) throw desktopError('invalid_desktop_connect_arguments');
  options.root = path.resolve(options.root);
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = argumentsFor(process.argv.slice(2));
    if (options.help) console.log('Run from the intended Codex Desktop task: npm run connect:desktop -- --project ID [--root PATH] [--refresh]');
    else console.log(JSON.stringify(await connectCurrentDesktop(options)));
  } catch (error) {
    console.error(/^desktop_|^invalid_desktop_/.test(error.code ?? '') ? error.code : 'desktop_connect_failed');
    process.exitCode = 1;
  }
}
