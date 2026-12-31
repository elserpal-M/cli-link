import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { findWebAgent, serveWebDraft } from './gemini-web-task.mjs';

const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
const fail = code => Object.assign(new Error(code), { code });
export function parseWebArguments(argv, env = process.env) {
  const options = { root: env.KELIVO_BRIDGE_ROOT || path.resolve(import.meta.dirname, '../../shared'),
    format: 'html', port: 0, firstSend: false };
  const flags = { '--root': 'root', '--project': 'project', '--controller': 'controllerId', '--task': 'taskId',
    '--brief-file': 'briefFile', '--output': 'directory', '--profile': 'profileId', '--format': 'format', '--port': 'port' };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (flag === '--first-send') { options.firstSend = true; continue; }
    if (!flags[flag] || !argv[index + 1] || argv[index + 1].startsWith('--')) throw fail('invalid_gemini_web_arguments');
    options[flags[flag]] = argv[++index];
  }
  options.port = Number(options.port);
  if (![options.project, options.controllerId, options.taskId, options.profileId].every(id)
    || !options.briefFile || !options.directory || !['html', 'javascript'].includes(options.format)
    || options.firstSend && options.format !== 'html' || !Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
    throw fail('invalid_gemini_web_arguments');
  for (const field of ['root', 'briefFile', 'directory']) options[field] = path.resolve(options[field]);
  return options;
}

export async function startGeminiWeb(options, { onState = () => {} } = {}) {
  const { root, project, controllerId, taskId, profileId, directory, briefFile, format = 'html', port = 0, firstSend = false } = options;
  if (![project, controllerId, taskId, profileId].every(id) || !path.isAbsolute(root) || !path.isAbsolute(directory)
    || !path.isAbsolute(briefFile) || !['html', 'javascript'].includes(format) || firstSend && format !== 'html'
    || !Number.isInteger(port) || port < 0 || port > 65535) throw fail('invalid_gemini_web_arguments');
  const brief = (await readFile(briefFile, 'utf8')).replace(/^\uFEFF/, '').trim();
  if (!brief || brief.length > 4000) throw fail('invalid_gemini_web_brief');
  await mkdir(directory, { recursive: true });
  const jobFile = path.join(directory, taskId + '.web-job.json'), eventsFile = path.join(directory, taskId + '.web-events.jsonl');
  // Reserve these receipt paths before opening any helper or listener. Existing jobs are never overwritten or resumed implicitly.
  await writeFile(eventsFile, '', { flag: 'wx', mode: 0o600 });
  const endpoint = '/mcp/' + randomBytes(24).toString('hex'), ticket = 'WEB-' + randomBytes(8).toString('hex').toUpperCase();
  const local = new Client({ name: 'cli-link-gemini-web', version: '1.0.0' });
  let service, stopping, ready, descriptor, localClosing;
  const closeLocal = () => localClosing ??= local.close();
  const closed = Promise.withResolvers();
  const record = value => {
    const event = { at: new Date().toISOString(), project, taskId, profileId, ...value };
    appendFileSync(eventsFile, JSON.stringify(event) + '\n', { encoding: 'utf8' });
    if (value.state === 'ready') ready = event;
    if (value.state === 'closed') closed.resolve(event);
    onState(event);
    if (service && ['awaiting_review', 'unconfirmed', 'send_cancelled', 'send_unconfirmed', 'send_blocked'].includes(value.state))
      queueMicrotask(() => { void stop().catch(() => onState({ state: 'inspect_required', taskId, profileId })); });
  };
  const stop = () => stopping ??= (async () => {
    try { await service?.stop(); } finally { await closeLocal(); }
  })();
  try {
    descriptor = await open(jobFile, 'wx', 0o600);
    const { terminalConnectionInfo } = await import('../src/terminals.mjs');
    const info = await terminalConnectionInfo(root, { project, agentType: 'desktop' });
    const config = JSON.parse(info.configs.claudeJson).mcpServers.cli_link;
    await local.connect(new StdioClientTransport({ ...config, cwd: directory, stderr: 'ignore' }));
    const controller = await findWebAgent(local, project, controllerId);
    if (controller?.runtime !== 'desktop') throw fail('gemini_web_controller_not_registered');
    service = await serveWebDraft({ client: local, project, controllerId, taskId, profileId, directory, brief, format, port,
      filename: format === 'html' ? 'draft.html' : 'draft.js.txt', ticket, endpoint, record,
      onHttpRequest: event => record({ state: 'http_request', ...event }),
      firstSend: firstSend ? { approved: true, taskId, profileId, bindOnConnect: true } : null });
    const job = { schemaVersion: 1, project, taskId, profileId, format, firstSend, expiresAt: ready.expires,
      serverUrl: 'http://127.0.0.1:' + service.port + endpoint, ...(firstSend ? {} : { ticket }) };
    await descriptor.writeFile(JSON.stringify(job, null, 2) + '\n');
    await descriptor.close();
    descriptor = null;
    record({ state: 'connection_ready', jobFile, port: service.port });
    const done = closed.promise.then(async event => { await closeLocal(); return event; });
    return { port: service.port, jobFile, eventsFile, expiresAt: ready.expires, stop, done };
  } catch (error) {
    try { await stop(); } finally { await descriptor?.close(); }
    record({ state: 'startup_failed', reason: error.code === 'EEXIST' ? 'receipt_exists'
      : error.code === 'EADDRINUSE' ? 'port_in_use' : error.code === 'gemini_web_controller_not_registered' ? 'controller_not_registered' : 'connection_unavailable' });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseWebArguments(process.argv.slice(2));
    if (options.help) console.log('npm run gemini:web -- --project ID --controller AGENT --task ID --profile ALIAS --brief-file FILE --output DIR [--root DIR] [--format html|javascript] [--port 0] [--first-send]');
    else {
      const runtime = await startGeminiWeb(options, { onState: event => console.log(JSON.stringify(event)) });
      const stop = () => { void runtime.stop().catch(() => { process.exitCode = 1; }); };
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      await runtime.done;
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    }
  } catch (error) {
    console.error(['invalid_gemini_web_arguments', 'invalid_gemini_web_brief', 'gemini_web_controller_not_registered'].includes(error.code)
      ? error.code : 'gemini_web_start_failed');
    process.exitCode = 1;
  }
}
