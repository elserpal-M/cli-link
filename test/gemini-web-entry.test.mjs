import './support/test-temp.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { terminalConnectionInfo } from '../src/terminals.mjs';
import { parseWebArguments, startGeminiWeb } from '../scripts/start-gemini-web.mjs';
import { prepareGeminiWebExtension } from '../scripts/prepare-gemini-web-extension.mjs';

const origin = 'chrome-extension://' + 'a'.repeat(32);
const html = '<!doctype html><html><title>Fixture</title><body>Local draft</body></html>';
const exec = promisify(execFile);

async function fixture(context) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gemini-entry-'));
  const directory = path.join(root, 'drafts');
  await mkdir(directory);
  const briefFile = path.join(root, 'brief.txt');
  await writeFile(briefFile, 'Return one HTML draft for local review.');
  const options = { root, project: 'demo', controllerId: 'controller', taskId: 'web-entry', profileId: 'personal-a', directory, briefFile };
  const config = JSON.parse((await terminalConnectionInfo(root, { project: options.project, agentType: 'desktop' })).configs.claudeJson).mcpServers.cli_link;
  const local = new Client({ name: 'entry-test', version: '1' });
  await local.connect(new StdioClientTransport({ ...config, cwd: root, stderr: 'ignore' }));
  const call = async (name, args = {}) => {
    const response = await local.callTool({ name: 'cli_link_' + name, arguments: { project: options.project, ...args } });
    assert.equal(Boolean(response.isError), false, response.content[0].text);
    return response.structuredContent.result;
  };
  await call('register_agent', { agentId: options.controllerId, runtime: 'desktop', agentType: 'codex' });
  const services = [], clients = [];
  context.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    await Promise.all(services.map(service => service.stop()));
    await local.close();
  });
  const start = async (overrides = {}) => {
    const events = [];
    const service = await startGeminiWeb({ ...options, ...overrides }, { onState: event => events.push(event) });
    services.push(service);
    return { ...service, events, job: JSON.parse(await readFile(service.jobFile, 'utf8')) };
  };
  const connect = async (job, source = origin) => {
    const web = new Client({ name: 'web-entry-fixture', version: '1' });
    clients.push(web);
    await web.connect(new StreamableHTTPClientTransport(new URL(job.serverUrl), { requestInit: { headers: { origin: source } } }));
    return async (name, args) => web.callTool({ name: 'cli_link_' + name, arguments: args });
  };
  return { root, options, call, start, connect };
}

test('Gemini entry: a desktop controller on a later page is found without accepting a similar CLI agent', { timeout: 20000 }, async context => {
  const { root, options, call, start } = await fixture(context);
  const file = path.join(root, options.project, 'workflow-state.json');
  const state = JSON.parse(await readFile(file, 'utf8')), [controller] = state.agents;
  for (let i = 0; i < 50; i++) state.agents.push({ ...controller, agentId: `controller-${i}`, runtime: 'cli',
    lastSeenAt: new Date(Date.parse(controller.lastSeenAt) + 1000).toISOString() });
  await writeFile(file, JSON.stringify(state));
  const page = await call('list_agents', { nameContains: options.controllerId });
  assert.equal(page.hasMore, true); assert.ok(page.agents.every(row => row.runtime === 'cli'));
  await assert.rejects(start({ controllerId: 'controller-0', taskId: 'wrong-runtime' }), { code: 'gemini_web_controller_not_registered' });
  const service = await start();
  await service.stop();
});

test('Gemini entry: real local MCP roundtrip returns one review receipt before closing', { timeout: 20000 }, async context => {
  const { options, call, start, connect } = await fixture(context);
  const service = await start();
  const request = await connect(service.job);
  const taken = await request('take', { ticket: service.job.ticket });
  assert.equal(taken.isError, false);
  const { receipt } = JSON.parse(taken.content[0].text);
  assert.equal((await request('write_html', { receipt, html })).isError, false);
  const submitted = await request('read_submit', { receipt });
  assert.equal(submitted.isError, false, submitted.content[0].text);
  const result = JSON.parse(submitted.content[0].text);
  assert.deepEqual(result, { filename: 'draft.html', bytes: Buffer.byteLength(html),
    sha256: createHash('sha256').update(html).digest('hex'), readBack: 'matched', status: 'awaiting_review' });
  const closed = await service.done;
  assert.equal(closed.outcome, 'awaiting_review');
  const task = await call('get_task', { taskId: options.taskId });
  assert.equal(task.status, 'awaiting_review');
  assert.equal(task.attempts, 1);
  assert.equal(task.replyToAgentId, options.controllerId);
  assert.equal((await call('read_messages', { toAgentId: options.controllerId, taskId: options.taskId })).length, 1);
  assert.equal((await call('list_agents')).agents.find(agent => agent.agentId === task.assignedAgentId).status, 'unavailable');
  assert.equal(await readFile(path.join(options.directory, options.taskId, 'draft.html'), 'utf8'), html);
  const events = await readFile(service.eventsFile, 'utf8');
  for (const privateValue of [service.job.serverUrl, service.job.ticket, receipt, html]) assert.equal(events.includes(privateValue), false);
  assert.equal(service.events.filter(event => event.state === 'closed').length, 1);
  await assert.rejects(fetch(service.job.serverUrl));
  await assert.rejects(start(), { code: 'EEXIST' });
  assert.equal(await readFile(service.eventsFile, 'utf8'), events);
});

test('Gemini entry: two profiles use separate ports and results; stopping one preserves the other', { timeout: 20000 }, async context => {
  const { options, call, start, connect } = await fixture(context);
  const a = await start();
  const b = await start({ taskId: 'second', profileId: 'personal-b', format: 'javascript' });
  assert.notEqual(a.port, b.port);
  assert.notEqual(a.job.serverUrl, b.job.serverUrl);
  const requestA = await connect(a.job), requestB = await connect(b.job);
  assert.equal((await requestA('take', { ticket: b.job.ticket })).isError, true);
  assert.equal((await requestB('take', { ticket: a.job.ticket })).isError, true);
  assert.equal((await requestA('take', { ticket: a.job.ticket })).isError, false);
  await a.stop();
  assert.equal((await call('get_task', { taskId: options.taskId })).status, 'cancelled');
  const taken = await requestB('take', { ticket: b.job.ticket });
  assert.equal(taken.isError, false);
  const { receipt } = JSON.parse(taken.content[0].text);
  const code = 'export const draft = 7;';
  assert.equal((await requestB('submit', { receipt, code })).isError, false);
  assert.equal((await b.done).outcome, 'awaiting_review');
  assert.equal(await readFile(path.join(options.directory, 'second', 'draft.js.txt'), 'utf8'), code);
  const { agents } = await call('list_agents');
  assert.equal(agents.find(agent => agent.agentId === 'web-draft-second').displayName, 'Gemini Web · personal-b');
  const notices = await call('read_messages', { toAgentId: options.controllerId, taskId: 'second' });
  assert.equal(notices.filter(notice => notice.taskStatus === 'awaiting_review').length, 1);
});

test('Gemini entry: first send binds once to the real sender before reservation, then cancellation closes', { timeout: 20000 }, async context => {
  const { call, start } = await fixture(context);
  const service = await start({ firstSend: true });
  assert.equal(service.job.ticket, undefined);
  const view = { taskId: service.job.taskId, profileId: service.job.profileId,
    accountState: { signedIn: true, proActive: true, userConfirmed: true },
    tabId: 42, documentId: 'document-1', extensionId: 'a'.repeat(32), origin: 'https://gemini.google.com', active: true, newConversation: true };
  const post = (body, source = origin) => fetch(service.job.serverUrl + '/first-send', {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.equal(await (await post(view)).json(), null);
  assert.equal(await (await post({ ...view, action: 'bind', profileId: 'personal-b' })).json(), false);
  assert.equal(await (await post({ ...view, action: 'bind' }, 'chrome-extension://' + 'b'.repeat(32))).json(), false);
  assert.equal(await (await post({ ...view, action: 'bind' })).json(), true);
  assert.equal(await (await post({ ...view, action: 'bind', documentId: 'reloaded' })).json(), false);
  assert.equal((await post({ ...view, action: 'bind' }, 'chrome-extension://' + 'b'.repeat(32))).status, 403);
  const permit = await (await post(view)).json();
  assert.ok(permit.ticket && permit.reservationId);
  assert.equal(await (await post(view)).json(), null);
  assert.equal(await (await post({ ...view, reservationId: permit.reservationId, outcome: 'cancelled' })).json(), true);
  assert.equal((await service.done).outcome, 'send_cancelled');
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal(service.events.filter(event => event.state === 'page_bound').length, 1);
  const stored = await readFile(service.eventsFile, 'utf8');
  assert.equal(stored.includes(permit.ticket) || stored.includes(permit.reservationId), false);
});

test('Gemini entry: startup failure preserves an existing descriptor and does not leave a helper running', { timeout: 20000 }, async context => {
  const { options, call, start } = await fixture(context);
  const existing = path.join(options.directory, options.taskId + '.web-job.json');
  await writeFile(existing, 'existing receipt');
  await assert.rejects(start(), { code: 'EEXIST' });
  assert.equal(await readFile(existing, 'utf8'), 'existing receipt');
  const failed = await readFile(path.join(options.directory, options.taskId + '.web-events.jsonl'), 'utf8');
  assert.equal(JSON.parse(failed).reason, 'receipt_exists');
  const args = ['scripts/start-gemini-web.mjs', '--root', options.root, '--project', options.project,
    '--controller', 'missing', '--task', 'unknown-controller', '--profile', 'personal-a', '--brief-file', options.briefFile, '--output', options.directory];
  await assert.rejects(exec(process.execPath, args, { cwd: path.resolve(import.meta.dirname, '..'), timeout: 10000, windowsHide: true }),
    error => error.code === 1 && error.killed === false && error.stderr.trim().split(/\r?\n/).at(-1) === 'gemini_web_controller_not_registered');
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal((await call('list_agents')).total, 1);
});

test('Gemini entry: CLI help and normal argument parsing are usable without starting services', async () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const result = await exec(process.execPath, ['scripts/start-gemini-web.mjs', '--help'], { cwd, timeout: 10000, windowsHide: true });
  assert.match(result.stdout, /--profile ALIAS/);
  assert.equal(result.stderr, '');
  const options = parseWebArguments(['--project', 'demo', '--controller', 'controller', '--task', 'one', '--profile', 'personal-a',
    '--brief-file', 'brief.txt', '--output', 'drafts', '--first-send'], { KELIVO_BRIDGE_ROOT: cwd });
  assert.equal(options.port, 0);
  assert.equal(options.firstSend, true);
  assert.equal(options.root, cwd);
  assert.throws(() => parseWebArguments(['--project', 'demo', '--port', '65536']), /invalid_gemini_web_arguments/);
});

test('Gemini extension candidate: assets, imports, permissions and licenses are preserved without editing the source', async context => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gemini-builder-'));
  const sourceDirectory = path.join(root, 'source'), outputDirectory = path.join(root, 'candidate');
  await mkdir(sourceDirectory);
  const manifest = { manifest_version: 3, name: 'Local fixture', version: '0.3.4',
    background: { service_worker: 'background.js', type: 'module' }, permissions: ['storage', 'tabs'],
    host_permissions: ['https://gemini.google.com/*', 'http://127.0.0.1/*'],
    content_scripts: [{ matches: ['https://gemini.google.com/*'], js: ['original-content.js'] }] };
  const files = { 'manifest.json': JSON.stringify(manifest), 'background.js': 'globalThis.originalFixture = true;\n',
    'original-content.js': '// fixture\n', LICENSE: 'Source license', 'LICENSE-UPSTREAM-MIT': 'Upstream notice', 'THIRD_PARTY_NOTICES.txt': 'Other notices' };
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(sourceDirectory, name), content);
  const result = await prepareGeminiWebExtension({ sourceDirectory, outputDirectory });
  assert.equal(result.installed, false);
  assert.equal(result.sourceModified, false);
  assert.equal(result.permissionsChanged, false);
  assert.equal(result.sourceDirectory, await realpath(sourceDirectory));
  assert.equal(result.outputDirectory, path.join(await realpath(root), 'candidate'));
  const receiptText = await readFile(path.join(outputDirectory, 'CLI-LINK-CANDIDATE.json'), 'utf8');
  const receipt = JSON.parse(receiptText);
  assert.equal(receipt.sourceDirectory, undefined);
  assert.equal(receipt.outputDirectory, undefined);
  assert.equal(receiptText.includes(root) || receiptText.includes(root.replaceAll('\\', '/')), false);
  for (const [name, content] of Object.entries(files)) assert.equal(await readFile(path.join(sourceDirectory, name), 'utf8'), content);
  const candidate = JSON.parse(await readFile(path.join(outputDirectory, 'manifest.json'), 'utf8'));
  assert.equal(candidate.version, manifest.version);
  assert.match(receipt.integrationSha256, /^[a-f0-9]{64}$/);
  assert.equal(candidate.version_name, receipt.versionName);
  assert.ok(candidate.version_name.includes(manifest.version));
  assert.ok(candidate.version_name.includes(receipt.cliLinkVersion));
  assert.ok(candidate.version_name.endsWith(receipt.integrationSha256.slice(0, 8)));
  assert.deepEqual(candidate.permissions, manifest.permissions);
  assert.deepEqual(candidate.host_permissions, manifest.host_permissions);
  assert.deepEqual(candidate.content_scripts[0], manifest.content_scripts[0]);
  assert.equal(candidate.action.default_popup, undefined);
  assert.equal(candidate.action.default_title, 'CLI Link · Gemini');
  assert.deepEqual(candidate.web_accessible_resources, [{ resources: ['cli-link/gemini-web-first-send.mjs'], matches: ['https://gemini.google.com/*'] }]);
  for (const name of ['LICENSE', 'LICENSE-UPSTREAM-MIT', 'THIRD_PARTY_NOTICES.txt', 'original-content.js'])
    assert.equal(await readFile(path.join(outputDirectory, name), 'utf8'), files[name]);
  assert.equal(await readFile(path.join(outputDirectory, 'background.js'), 'utf8'), files['background.js'] + '\nimport "./cli-link/background.mjs";\n');
  const assets = await readdir(path.join(outputDirectory, 'cli-link'));
  assert.deepEqual(assets.sort(), ['LICENSE', 'NOTICE.md', 'assets', 'background.mjs', 'content.js', 'gemini-web-connection.mjs', 'gemini-web-extension.mjs', 'gemini-web-first-send.mjs', 'link.mjs', 'lunar.css', 'popup.css', 'popup.html', 'popup.mjs', 'task-options.mjs']);
  assert.deepEqual(await readFile(path.join(outputDirectory, 'cli-link', 'LICENSE')), await readFile(new URL('../LICENSE', import.meta.url)));
  assert.match(await readFile(path.join(outputDirectory, 'cli-link', 'NOTICE.md'), 'utf8'), /CLI Link code.*MIT license/);
  const art = path.join(outputDirectory, 'cli-link', 'assets');
  for (const name of ['lunar-ui.woff2', 'lunar-serif.woff2', 'lunar-moon-light.png', 'lunar-moon-dark.png'])
    assert.deepEqual(await readFile(path.join(art, name)), await readFile(new URL('../web/' + name, import.meta.url)));
  for (const name of ['lunar-ui-OFL.txt', 'lunar-serif-OFL.txt'])
    assert.deepEqual(await readFile(path.join(art, name)), await readFile(new URL('../licenses/' + name, import.meta.url)));
  const popup = await readFile(path.join(outputDirectory, 'cli-link', 'popup.mjs'), 'utf8');
  assert.match(popup, /account-prompt/);
  assert.match(popup, /个人 Pro 账号/);
  for (const filename of ['background.mjs', 'popup.mjs', 'task-options.mjs', 'gemini-web-connection.mjs', 'gemini-web-extension.mjs']) {
    const module = await readFile(path.join(outputDirectory, 'cli-link', filename), 'utf8');
    for (const match of module.matchAll(/from ['"]\.\/([^'"]+)['"]/g)) assert.ok(assets.includes(match[1]), match[1]);
  }
  await assert.rejects(prepareGeminiWebExtension({ sourceDirectory, outputDirectory }), { code: 'EEXIST' });
  const redirect = path.join(root, 'redirect');
  await symlink(sourceDirectory, redirect, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepareGeminiWebExtension({ sourceDirectory, outputDirectory: path.join(redirect, 'nested') }), /outside/);
  assert.deepEqual((await readdir(sourceDirectory)).sort(), Object.keys(files).sort());
  const repeated = await prepareGeminiWebExtension({ sourceDirectory, outputDirectory: path.join(root, 'same-content') });
  assert.equal(repeated.integrationSha256, receipt.integrationSha256, 'Build identity is independent of output path and preparation time');
  await writeFile(path.join(sourceDirectory, 'original-content.js'), '// changed vendor fixture\n');
  const changed = await prepareGeminiWebExtension({ sourceDirectory, outputDirectory: path.join(root, 'changed-content') });
  assert.notEqual(changed.integrationSha256, receipt.integrationSha256, 'A source payload change must have a distinct build identity');
  const settings = '<html><body><main>Settings</main></body></html>';
  await mkdir(path.join(sourceDirectory, 'options'));
  await writeFile(path.join(sourceDirectory, 'options/index.html'), settings);
  await writeFile(path.join(sourceDirectory, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.3.7', options_page: 'options/index.html' }));
  const next = await prepareGeminiWebExtension({ sourceDirectory, outputDirectory: path.join(root, 'guided') });
  const guidedManifest = JSON.parse(await readFile(path.join(next.outputDirectory, 'manifest.json'), 'utf8'));
  assert.equal(guidedManifest.name, guidedManifest.action.default_title);
  assert.match(guidedManifest.description, /MCP SuperAssistant G/);
  assert.deepEqual(guidedManifest.permissions, manifest.permissions);
  assert.deepEqual(guidedManifest.host_permissions, manifest.host_permissions);
  assert.deepEqual(guidedManifest.web_accessible_resources, candidate.web_accessible_resources);
  const content = await readFile(path.join(next.outputDirectory, 'cli-link/content.js'), 'utf8');
  for (const [family, file] of [['CLI Link Serif', 'lunar-serif.woff2'], ['CLI Link UI', 'lunar-ui.woff2']]) {
    const font = await readFile(new URL('../web/' + file, import.meta.url), 'base64');
    assert.ok(content.includes(`new FontFace("${family}", "url(data:font/woff2;base64,${font})"`));
  }
  assert.equal(await readFile(path.join(sourceDirectory, 'options/index.html'), 'utf8'), settings);
  assert.match(await readFile(path.join(next.outputDirectory, 'options/index.html'), 'utf8'), /cli-link\/task-options.mjs/);
  assert.match(await readFile(path.join(next.outputDirectory, 'options/index.html'), 'utf8'), /cli-link\/lunar.css/);
});
