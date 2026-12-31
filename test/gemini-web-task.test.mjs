import './support/test-temp.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { serveWebDraft } from '../scripts/gemini-web-task.mjs';
import { connectFirstSend, readFirstSendBinding, serveFirstSendPort } from '../scripts/gemini-web-first-send.mjs';
import { terminalConnectionInfo } from '../src/terminals.mjs';

const project = 'demo', controllerId = 'controller', taskId = 'web-roundtrip';
const origin = 'chrome-extension://' + 'a'.repeat(32);
const ticket = 'DEMO-LINK3', brief = 'Return a pure JavaScript helper.';
const code = 'export const draft = () => 123;';
const html = '<!DOCTYPE html>\n<html lang="zh"><title>单文件</title><body>fixture</body></html>\n';
const adapter = 'web-draft-' + taskId;

async function fixture(context, { durationMs, loseReply, rejectCall, beforeList, failBeforeReview = false, format, firstSend,
  brief: taskBrief = brief } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'gemini-task-'));
  const info = await terminalConnectionInfo(directory, { project, agentType: 'desktop' });
  const config = JSON.parse(info.configs.claudeJson).mcpServers.cli_link;
  const local = new Client({ name: 'cli-link-test', version: '1' });
  await local.connect(new StdioClientTransport({ ...config, cwd: directory }));
  const call = async (name, args = {}) => {
    const result = await local.callTool({ name: 'cli_link_' + name, arguments: { project, ...args } });
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent.result;
  };
  await call('register_agent', { agentId: controllerId, runtime: 'desktop', agentType: 'codex' });
  const endpoint = '/mcp/' + randomBytes(24).toString('hex');
  const events = [];
  const client = { async callTool(request) {
    if (beforeList && request.name === 'cli_link_list_tasks') await beforeList();
    if (rejectCall && request.name === 'cli_link_' + rejectCall) throw Error('Call rejected before commit');
    if (failBeforeReview && request.name === 'cli_link_update_task' && request.arguments.status === 'awaiting_review')
      throw Error('Submission unavailable');
    const result = await local.callTool(request);
    if (loseReply && request.name === 'cli_link_' + loseReply) throw Error('Lost response');
    return result;
  } };
  const services = [];
  const start = async () => {
    const service = await serveWebDraft({ client, project, controllerId, taskId, brief: taskBrief, ticket, directory, port: 0,
      durationMs, format, endpoint, firstSend, record: event => events.push(event) });
    services.push(service);
    return service;
  };
  const service = await start();
  const url = new URL('http://127.0.0.1:' + service.port + endpoint);
  const clients = [];
  context.after(async () => {
    await Promise.all(clients.map(web => web.close()));
    for (const active of services) await active.stop();
    await local.close();
  });
  async function connect(source = origin) {
    const web = new Client({ name: 'web-fixture', version: '1' });
    clients.push(web);
    await web.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { origin: source } } }));
    return { list: async () => (await web.listTools()).tools,
      take: (args = { ticket }) => web.callTool({ name: 'cli_link_take', arguments: args }),
      write: args => web.callTool({ name: 'cli_link_write_html', arguments: args }),
      readSubmit: args => web.callTool({ name: 'cli_link_read_submit', arguments: args }),
      submit: args => web.callTool({ name: 'cli_link_submit', arguments: args }) };
  }
  const file = path.join(directory, taskId, format === 'html' ? 'parrot.html' : 'draft.js.txt');
  const read = () => call('get_task', { taskId });
  return { call, read, connect, url, events, directory, file, service, start };
}

async function take(web) {
  const result = await web.take();
  assert.ok(!result.isError, result.content[0].text);
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(Object.keys(payload).sort(), ['brief', 'receipt']);
  assert.equal(payload.brief, brief);
  return payload.receipt;
}

test('Gemini web: extension CORS preflight preserves origin, path and no-task boundaries', async context => {
  const { url, connect, call } = await fixture(context, { format: 'html' });
  const headers = { origin, 'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type, mcp-protocol-version' };
  const preflight = await fetch(url, { method: 'OPTIONS', headers });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('vary'), 'Origin');
  assert.match(preflight.headers.get('access-control-allow-headers'), /mcp-protocol-version/);
  for (const override of [{ origin: 'https://gemini.google.com' }, { origin: 'null' },
    { 'access-control-request-method': 'PUT' }, { 'access-control-request-headers': 'authorization' }]) {
    assert.equal((await fetch(url, { method: 'OPTIONS', headers: { ...headers, ...override } })).status, 403);
  }
  const wrongPath = new URL('/mcp/' + '0'.repeat(48), url);
  const deniedPath = await fetch(wrongPath, { method: 'OPTIONS', headers });
  assert.equal(deniedPath.status, 403);
  assert.equal(deniedPath.headers.get('access-control-allow-origin'), null);
  const get = await fetch(url, { headers: { origin } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('access-control-allow-origin'), origin);
  const web = await connect();
  assert.deepEqual((await web.list()).map(tool => tool.name), ['cli_link_take', 'cli_link_write_html', 'cli_link_read_submit']);
  assert.equal((await call('list_tasks')).total, 0);
});

const firstSend = { approved: true, taskId, profileId: 'el', accountState: { signedIn: true, proActive: true, userConfirmed: true },
  tabId: 42, extensionId: 'a'.repeat(32), documentId: 'empty-document' };
const target = { ...firstSend, taskId, origin: 'https://gemini.google.com', active: true, newConversation: true };

function firstSendPage(context, { interruptAfterReserve = false } = {}) {
  const signatureList = ['cli_link_take(ticket)', 'cli_link_write_html(receipt, html)', 'cli_link_read_submit(receipt)'];
  const toolNames = signatureList.map(signature => signature.split('(')[0]);
  const instructions = '\nTOOL INDEX (core + on-demand)\n' + signatureList.map(signature => '- ' + signature + ' — available').join('\n')
    + '\n\nDISCOVERY (verified)';
  const previous = { window: globalThis.window, document: globalThis.document, location: globalThis.location,
    chrome: globalThis.chrome, MouseEvent: globalThis.MouseEvent };
  const chips = [], sent = [], listeners = new Map(), trace = [];
  const input = { textContent: '', innerHTML: '', isConnected: true, checkVisibility: () => true,
    dispatchEvent: () => true, replaceChildren() { this.textContent = ''; this.innerHTML = ''; } };
  const href = target.origin + '/app';
  const container = { querySelector: () => null,
    querySelectorAll(selector) { return selector === 'button.mcp-gemini-button-base.mcp-button-active' ? [trigger] : []; } };
  const makeChip = (id, label) => ({ dataset: { chipId: id }, click() {}, querySelector(selector) {
    if (selector === '.chip-label') return { textContent: label };
    if (selector === '.chip-x') return { click: () => { const index = chips.indexOf(this); if (index >= 0) chips.splice(index, 1); } };
    return null;
  } });
  const trigger = { checkVisibility: () => true, dispatchEvent() {} };
  const insert = { textContent: 'Insert', checkVisibility: () => true, click: () => { trace.push('insert-choice'); chips.push(makeChip('instruction-chip', 'MCP Instructions')); } };
  const sidebar = { shadowRoot: { querySelectorAll: selector => selector === 'pre' ? [{ textContent: instructions }] : [] } };
  const overlay = { shadowRoot: { querySelector: selector => selector === '.preview-body' ? { textContent: instructions }
    : selector === '.preview-close' ? { click() {} } : null } };
  const document = { visibilityState: 'visible', hasFocus: () => true,
    getElementById(id) {
      if (id === 'mcp-input-chips-host') return { shadowRoot: { querySelectorAll: () => chips } };
      if (id === 'mcp-sidebar-shadow-host') return sidebar;
      if (id === 'mcp-input-chips-overlay') return overlay;
      return null;
    },
    querySelector: () => null,
    querySelectorAll(selector) { return selector === '.mcp-hover-overlay.visible button.mcp-hover-button' ? [insert] : []; } };
  let composerDraft = '', submitCalls = 0, reserveCalls = 0;
  const adapter = { name: 'GeminiAdapter', currentStatus: 'active', submitInFlight: false,
    getChipAnchors: () => { trace.push('anchors'); return { input, container }; }, isGenerating: () => false,
    captureComposerSnapshot: () => { trace.push('snapshot'); return { input, href, draft: chips.length ? '' : composerDraft }; },
    readDraft: () => chips.length ? '' : composerDraft,
    async insertText(text) {
      trace.push('insert-text');
      composerDraft = ('--- ' + instructions + ' ' + text).replace(/\s+/g, ' ').trim();
      chips.push(makeChip('request-chip', 'CLI Link'));
      return true;
    },
    async submitForm(options) {
      trace.push('submit-form');
      submitCalls++;
      chips.length = 0;
      input.textContent = composerDraft;
      input.innerHTML = composerDraft;
      options.onChipsFlushed(adapter.captureComposerSnapshot());
      return options.canProceed();
    } };
  const client = { isReady: () => true, getConnectionStatus: () => 'connected',
    getCurrentConnectionStatus: async () => { trace.push('current-status'); return { isConnected: true }; },
    getServerConfig: async () => { trace.push('server-config'); return { connectionType: 'streamable-http', uri: serverUrl }; },
    getAvailableTools: async () => { trace.push('available-tools'); return toolNames.map(name => ({ name })); } };
  const runtimeMessages = new Set();
  const binding = { ...target, accountState: { signedIn: true, proActive: true, userConfirmed: true } };
  const ticketBinding = { taskId, serverUrl: 'http://127.0.0.1:9494/mcp/' + '0'.repeat(48) };
  const serverUrl = ticketBinding.serverUrl;
  const permit = { ticket, expiresAt: Date.now() + 5000 };
  const messageListeners = new Set();
  let initialSent = false, disconnect;
  const port = { onMessage: { addListener(listener) {
    messageListeners.add(listener);
    if (!initialSent) { initialSent = true; queueMicrotask(() => listener(ticketBinding)); }
  }, removeListener(listener) { messageListeners.delete(listener); } },
  onDisconnect: { addListener(listener) { disconnect = listener; } },
  postMessage(action) {
    sent.push(action);
    if (action === undefined) return;
    if (action === 'reserve') reserveCalls++;
    if (action === 'reserve' && interruptAfterReserve) listeners.get('keydown')?.({ isTrusted: true });
    const response = action === 'bind' ? binding : action === 'reserve' ? permit
      : action === 'submitted' || action === 'cancelled' ? true : null;
    queueMicrotask(() => { for (const listener of [...messageListeners]) listener(response); });
  },
  disconnect() { disconnect?.(); } };
  const runtime = { id: target.extensionId, onMessage: {
    addListener(listener) { runtimeMessages.add(listener); }, removeListener(listener) { runtimeMessages.delete(listener); }
  }, connect: () => port };
  const window = { top: null, chrome: { runtime }, pluginRegistry: { getActivePlugin: () => adapter }, mcpClient: client,
    __mcpUnknownCatalogState: { connected: true, catalogRevision: 1, catalogListVerified: true, enablementLoadedOk: true,
      isLoadingEnablement: false, isRefreshingCatalog: false },
    __mcpAutomationState: { enabledTools: toolNames, autoInsert: false, autoExecute: false, autoSubmit: false },
    __mcpExecPending: 0, __mcpAutoExecScheduled: 0,
    addEventListener(type, listener, options) {
      listeners.set(type, listener);
      options?.signal?.addEventListener('abort', () => { if (listeners.get(type) === listener) listeners.delete(type); }, { once: true });
    }, removeEventListener(type) { listeners.delete(type); } };
  window.top = window;
  const MouseEvent = class { constructor(type, options) { this.type = type; this.options = options; } };
  globalThis.window = window;
  globalThis.document = document;
  globalThis.location = { origin: target.origin, href };
  globalThis.chrome = { runtime };
  globalThis.MouseEvent = MouseEvent;
  context.after(() => {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete globalThis[key];
      else globalThis[key] = previous[key];
    }
  });
  return { sent, trace, get submitCalls() { return submitCalls; }, get reserveCalls() { return reserveCalls; },
    get windowListenerCount() { return listeners.size; }, get runtimeMessageListeners() { return runtimeMessages.size; } };
}

test('Gemini first send: personal Pro profile and exact extension, document and selected tab', async context => {
  for (const bad of [{ approved: false }, { taskId: undefined }, { taskId: 'other' }, { tabId: -1 }, { extensionId: 'x'.repeat(32) },
    { documentId: '' }, { profileId: '' }, { accountState: { signedIn: false, proActive: true, userConfirmed: true } },
    { accountState: { signedIn: true, proActive: true, userConfirmed: false } },
    { accountState: { signedIn: true, proActive: true, email: 'private@example.com' } }]) {
    await assert.rejects(serveWebDraft({ project, controllerId, taskId, brief, ticket, directory: os.tmpdir(),
      endpoint: '/mcp/' + 'a'.repeat(48), port: 0, format: 'html', firstSend: { ...firstSend, ...bad } }), /binding/);
  }
  const { connect, service, call, events, url } = await fixture(context, { format: 'html', firstSend });
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'chrome-extension://' + 'b'.repeat(32) }, body: '{}' })).status, 403);
  const web = await connect();
  assert.equal((await web.take()).isError, true);
  for (const mismatch of [{ tabId: 11 }, { documentId: 'reloaded' }, { extensionId: 'b'.repeat(32) },
    { origin: 'https://enterprise.gemini.google.com' }, { taskId: 'old' }, { profileId: 'other-profile' },
    { accountState: { signedIn: false, proActive: true, userConfirmed: true } },
    { accountState: { signedIn: true, proActive: true, userConfirmed: false } }, { active: false }, { newConversation: false }]) {
    assert.equal(await service.reserve({ ...target, ...mismatch }), null);
  }
  assert.deepEqual(events.map(event => event.state), ['ready']);
  const permits = await Promise.all([service.reserve(target), service.reserve(target)]);
  assert.equal(permits.filter(Boolean).length, 1);
  assert.equal(permits.find(Boolean).ticket, ticket);
  assert.ok(permits.find(Boolean).expiresAt > Date.now());
  assert.equal(await service.reserve(target), null);
  const { reservationId } = permits.find(Boolean);
  const pendingTake = web.take();
  await delay(10);
  assert.equal((await call('list_tasks')).total, 0);
  const confirmation = { ...target, reservationId, outcome: 'submitted' };
  for (const mismatch of [{ taskId: 'other' }, { reservationId: undefined }, { reservationId: randomUUID() },
    { documentId: 'other' }, { tabId: 1 }, { active: false }, { outcome: 'ready' }]) {
    assert.equal(service.settle({ ...confirmation, ...mismatch }), false);
  }
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal(service.settle(confirmation), true);
  assert.equal(service.settle(confirmation), false);
  assert.equal(service.settle({ ...confirmation, outcome: 'cancelled' }), false);
  const received = await pendingTake;
  assert.equal(received.isError, false, received.content[0].text);
  const receipt = JSON.parse(received.content[0].text).receipt;
  assert.equal((await web.write({ receipt, html })).isError, false);
  assert.equal((await web.readSubmit({ receipt })).isError, false);
  assert.equal((await call('read_messages', { toAgentId: controllerId, taskId })).length, 1);
  await service.stop();
  assert.equal(await service.reserve(target), null);
  assert.equal(events.filter(event => event.state === 'send_reserved').length, 1);
  assert.equal(events.filter(event => event.state === 'send_submitted').length, 1);
  assert.ok(!JSON.stringify(events).includes(ticket));
  assert.ok(!JSON.stringify(events).includes(reservationId));
});

test('Gemini first send: two explicit profile selections retain their own tab and document bindings in simulation', async context => {
  const tab = { id: target.tabId, active: true, url: target.origin + '/app', status: 'complete' };
  const other = { id: target.tabId + 1, active: false, url: target.origin + '/app', status: 'complete' };
  const secondProfileTab = { id: target.tabId + 2, active: true, url: target.origin + '/app', status: 'complete' };
  let visibleTabs = [tab, other];
  const previous = globalThis.chrome;
  globalThis.chrome = { runtime: { id: target.extensionId }, tabs: { query: async () => visibleTabs } };
  context.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });
  const selected = { ...firstSend, blankUrl: tab.url };
  const sender = { id: target.extensionId, origin: target.origin, url: tab.url, frameId: 0, documentLifecycle: 'active',
    documentId: target.documentId, tab };
  assert.deepEqual(await readFirstSendBinding(selected, sender), {
    taskId, profileId: 'el', accountState: { signedIn: true, proActive: true, userConfirmed: true }, tabId: target.tabId,
    documentId: target.documentId, extensionId: target.extensionId, origin: target.origin, newConversation: true, active: true
  });
  assert.equal(await readFirstSendBinding({ ...selected, tabId: other.id }, { ...sender, tab: other }), null);
  visibleTabs = [secondProfileTab];
  const secondSelected = { ...firstSend, profileId: 'profile-b', tabId: secondProfileTab.id,
    documentId: 'second-profile-document', blankUrl: secondProfileTab.url };
  const secondSender = { ...sender, documentId: secondSelected.documentId, url: secondProfileTab.url, tab: secondProfileTab };
  const secondBinding = await readFirstSendBinding(secondSelected, secondSender);
  assert.equal(secondBinding.profileId, 'profile-b');
  assert.equal(secondBinding.tabId, secondProfileTab.id);
  assert.equal(secondBinding.documentId, secondSelected.documentId);
  assert.deepEqual(secondBinding.accountState, { signedIn: true, proActive: true, userConfirmed: true });
});

for (const enabled of [false, true]) test('Gemini first send: sends once with automation ' + (enabled ? 'on' : 'off'), async context => {
  const page = firstSendPage(context);
  Object.assign(window.__mcpAutomationState, { autoInsert: enabled, autoExecute: enabled, autoSubmit: enabled });
  const settings = { ...window.__mcpAutomationState };
  const outcome = await connectFirstSend();
  assert.equal(outcome, 'submitted', JSON.stringify({ outcome, sent: page.sent, trace: page.trace, reserveCalls: page.reserveCalls, submitCalls: page.submitCalls }));
  assert.deepEqual(page.sent, ['bind', 'reserve', 'bind', 'submitted']);
  assert.equal(page.reserveCalls, 1);
  assert.equal(page.submitCalls, 1);
  assert.deepEqual(window.__mcpAutomationState, settings);
  assert.equal(page.windowListenerCount, 0);
  assert.equal(page.runtimeMessageListeners, 0);
});

for (const enabled of [false, true]) test('Gemini first send: user interruption cancels with automation ' + (enabled ? 'on' : 'off'), async context => {
  const page = firstSendPage(context, { interruptAfterReserve: true });
  Object.assign(window.__mcpAutomationState, { autoInsert: enabled, autoExecute: enabled, autoSubmit: enabled });
  const outcome = await connectFirstSend();
  assert.equal(outcome, 'cancelled', JSON.stringify({ outcome, sent: page.sent, trace: page.trace, reserveCalls: page.reserveCalls, submitCalls: page.submitCalls }));
  assert.deepEqual(page.sent, ['bind', 'reserve', 'cancelled']);
  assert.equal(page.reserveCalls, 1);
  assert.equal(page.submitCalls, 0);
  assert.equal(page.windowListenerCount, 0);
  assert.equal(page.runtimeMessageListeners, 0);
});

for (const counter of ['__mcpExecPending', '__mcpAutoExecScheduled']) test('Gemini first send: enabled automation still holds for ' + counter, async context => {
  const page = firstSendPage(context);
  Object.assign(window.__mcpAutomationState, { autoInsert: true, autoExecute: true, autoSubmit: true });
  window[counter] = 1;
  assert.equal(await connectFirstSend(), 'held');
  assert.deepEqual(page.sent, ['bind']);
  assert.equal(page.reserveCalls, 0);
  assert.equal(page.submitCalls, 0);
  assert.equal(page.windowListenerCount, 0);
  assert.equal(page.runtimeMessageListeners, 0);
});

test('Gemini first send: the extension may request one permit, never through a model tool', async context => {
  const { url, call, connect, events } = await fixture(context, { format: 'html', firstSend });
  const reserve = (view, source = origin) => fetch(url.href + '/first-send', {
    method: 'POST', headers: { origin: source, 'content-type': 'application/json' }, body: JSON.stringify(view)
  });
  assert.equal((await reserve(target, target.origin)).status, 403);
  assert.equal((await reserve(target, 'chrome-extension://' + 'b'.repeat(32))).status, 403);
  assert.equal((await reserve({ ...target, documentId: 'other' })).status, 200);
  assert.equal((await reserve({ ...target, documentId: 'other' })).headers.get('cache-control'), 'no-store');
  const web = await connect();
  assert.equal((await web.list()).length, 3);
  const replies = await Promise.all([reserve(target), reserve(target)].map(async attempt => (await attempt).json()));
  assert.equal(replies.filter(value => value?.ticket === ticket).length, 1);
  assert.equal(replies.filter(value => value === null).length, 1);
  const { reservationId } = replies.find(Boolean);
  const pendingTake = web.take();
  await delay(10);
  assert.equal((await call('list_tasks')).total, 0);
  const submitted = { ...target, reservationId, outcome: 'submitted' };
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal((await reserve(submitted, target.origin)).status, 403);
  assert.equal((await reserve(submitted, 'chrome-extension://' + 'b'.repeat(32))).status, 403);
  assert.equal(await (await reserve(submitted)).json(), true);
  assert.equal(await (await reserve(submitted)).json(), false);
  const received = await pendingTake;
  assert.equal(received.isError, false, received.content[0].text);
  assert.equal((await call('list_tasks')).total, 1);
  assert.equal(events.filter(entry => entry.state === 'send_reserved').length, 1);
});

for (const outcome of ['cancelled', 'unconfirmed']) test('Gemini first send: ' + outcome + ' permanently holds an issued ticket', async context => {
  const { url, call, connect, events, service, start, directory } = await fixture(context, { format: 'html', firstSend });
  const web = await connect();
  const { reservationId } = await service.reserve(target);
  const pendingTake = web.take();
  await delay(10);
  assert.equal((await call('list_tasks')).total, 0);
  const settle = async status => (await fetch(url.href + '/first-send', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ...target, reservationId, outcome: status }) })).json();
  assert.equal(await settle(outcome), true);
  assert.equal((await pendingTake).isError, true);
  assert.equal(await settle('submitted'), false);
  assert.equal(await service.reserve(target), null);
  assert.equal((await web.take()).isError, true);
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal((await call('list_agents')).total, 1);
  assert.equal((await readdir(directory)).includes(taskId), false);
  const saved = await readFile(path.join(directory, taskId + '.first-send.json'), 'utf8');
  assert.ok(!saved.includes(reservationId) && !saved.includes(ticket));
  assert.deepEqual(events.map(event => event.state), ['ready', 'reserving_send', 'send_reserved', 'send_' + outcome]);
  await service.stop();
  const restarted = await start();
  assert.equal(await restarted.reserve(target), null);
  assert.equal(restarted.settle({ ...target, reservationId, outcome: 'submitted' }), false);
});

test('Gemini manual mode has no first-send route', async context => {
  const { url } = await fixture(context, { format: 'html' });
  const response = await fetch(url.href + '/first-send', { method: 'POST', headers: { origin }, body: '{}' });
  assert.equal(response.status, 403);
});

for (const stage of ['binding', 'reservation']) test('Gemini disconnect during ' + stage + ' does not post a late reply', async context => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const controller = new AbortController(), sent = [];
  const tab = { id: target.tabId, active: true, url: target.origin + '/', status: 'complete' };
  const query = async () => {
    if (stage === 'binding') { started.resolve(); await gate.promise; }
    return [tab];
  };
  const previous = globalThis.chrome;
  globalThis.chrome = { runtime: { id: target.extensionId }, tabs: { query } };
  context.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });
  let requestSignal;
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    requestSignal = options.signal;
    started.resolve();
    await gate.promise;
    return Response.json({ ticket, expiresAt: Date.now() + 5000 });
  });
  let disconnect, onMessage;
  const port = {
    name: 'cli-link:first-draft',
    sender: { tab, url: tab.url, origin: target.origin, documentId: target.documentId, frameId: 0, documentLifecycle: 'active', id: target.extensionId },
    onDisconnect: { addListener(listener) { disconnect = listener; } },
    onMessage: { addListener(listener) { onMessage = listener; } },
    postMessage: value => sent.push(value), disconnect: () => sent.push('late disconnect')
  };
  const connection = serveFirstSendPort(port, { target: { ...target, blankUrl: tab.url },
    serverUrl: 'http://127.0.0.1:9494/mcp/' + '0'.repeat(48), signal: controller.signal });
  const pending = stage === 'binding' ? connection : connection.then(() => onMessage('reserve'));
  await started.promise;
  disconnect();
  const requestAborted = requestSignal?.aborted;
  gate.resolve();
  await pending;
  controller.abort();
  if (stage === 'reservation') assert.equal(requestAborted, true);
  assert.equal(sent.length, stage === 'binding' ? 0 : 1);
  assert.ok(!JSON.stringify(sent).includes(ticket));
});

for (const ending of ['submitted', 'cancelled', 'disconnect', 'abort', 'lost confirmation']) {
  test('Gemini extension keeps the reservation private and settles once on ' + ending, async context => {
    const controller = new AbortController();
    const tab = { id: target.tabId, active: true, url: target.origin + '/', status: 'complete' };
    const previous = globalThis.chrome;
    globalThis.chrome = { runtime: { id: target.extensionId }, tabs: { query: async () => [tab] } };
    context.after(() => { if (previous === undefined) delete globalThis.chrome; else globalThis.chrome = previous; });
    const replies = [], requests = [], reservationId = randomUUID();
    let onMessage, disconnect, closed = 0;
    const port = {
      name: 'cli-link:first-draft',
      sender: { tab, url: tab.url, origin: target.origin, documentId: target.documentId, frameId: 0, documentLifecycle: 'active', id: target.extensionId },
      onDisconnect: { addListener(listener) { disconnect = listener; } },
      onMessage: { addListener(listener) { onMessage = listener; } },
      postMessage: value => replies.push(value), disconnect: () => { closed++; }
    };
    context.mock.method(globalThis, 'fetch', async (url, options) => {
      requests.push(JSON.parse(options.body));
      if (requests.length === 1) return Response.json({ ticket, expiresAt: Date.now() + 5000, reservationId });
      if (ending === 'lost confirmation') throw Error('Lost confirmation');
      return Response.json(true);
    });
    await serveFirstSendPort(port, { target: { ...target, blankUrl: tab.url }, signal: controller.signal,
      serverUrl: 'http://127.0.0.1:9494/mcp/' + '0'.repeat(48) });
    await onMessage('reserve');
    assert.equal(replies.at(-1).ticket, ticket);
    assert.equal(JSON.stringify(replies).includes(reservationId), false);
    if (ending === 'abort') controller.abort();
    else if (ending === 'disconnect') disconnect();
    else await onMessage(ending === 'lost confirmation' ? 'submitted' : ending);
    assert.equal(requests.length, 2);
    const outcome = ['abort', 'disconnect'].includes(ending) ? 'unconfirmed' : ending === 'lost confirmation' ? 'submitted' : ending;
    assert.deepEqual(requests[1], { ...requests[0], reservationId, outcome });
    assert.ok(!JSON.stringify(requests).includes(ticket));
    if (ending === 'submitted' || ending === 'cancelled') assert.equal(replies.at(-1), true);
    else assert.equal(replies.length, 2);
    if (ending === 'lost confirmation') assert.equal(closed, 1);
    await onMessage('submitted');
    controller.abort();
    assert.equal(requests.length, 2);
  });
}

test('Gemini first send: stop after reservation rejects a delayed submission', async context => {
  const { events, service, call } = await fixture(context, { format: 'html', firstSend });
  const { reservationId } = await service.reserve(target);
  await service.stop();
  assert.equal(service.settle({ ...target, reservationId, outcome: 'submitted' }), false);
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal(events.at(-1).state, 'closed');
});

test('Gemini first send: stop releases a take waiting for send confirmation', async context => {
  const { connect, service, call, events } = await fixture(context, { format: 'html', firstSend });
  const web = await connect();
  await service.reserve(target);
  const pendingTake = web.take();
  await delay(10);
  assert.equal((await call('list_tasks')).total, 0);
  await service.stop();
  assert.equal((await pendingTake).isError, true);
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal(events.at(-1).state, 'closed');
});

test('Gemini first send: disconnect while checking pending work creates no permit or marker', { timeout: 15000 }, async context => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { events, directory, service, url } = await fixture(context, { format: 'html', firstSend,
    beforeList() { started.resolve(); return release.promise; } });
  const controller = new AbortController();
  const request = fetch(url.href + '/first-send', { method: 'POST', signal: controller.signal,
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(target) });
  try {
    await started.promise;
    controller.abort();
    await assert.rejects(request, { name: 'AbortError' });
  } finally {
    release.resolve();
  }
  for (let index = 0; index < 100 && events.at(-1).state === 'reserving_send'; index++) await delay(25);
  assert.equal(events.at(-1).state, 'send_blocked');
  assert.equal(await service.reserve(target), null);
  assert.ok(!(await readdir(directory)).includes(taskId + '.first-send.json'));
});

test('Gemini first send: a lost permit cannot be issued again after restart', async context => {
  const { directory, service, start, call } = await fixture(context, { format: 'html', firstSend });
  const other = await start();
  const replies = await Promise.all([service.reserve(target), other.reserve(target)]);
  assert.equal(replies.filter(Boolean).length, 1);
  await Promise.all([service.stop(), other.stop()]);
  const marker = path.join(directory, taskId + '.first-send.json');
  const saved = await readFile(marker, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['accountState', 'at', 'profileId', 'state', 'taskId']);
  assert.deepEqual(JSON.parse(saved).accountState, { signedIn: true, proActive: true, userConfirmed: true });
  assert.equal(JSON.parse(saved).profileId, 'el');
  assert.ok(!saved.includes(ticket));
  const restarted = await start();
  assert.equal(await restarted.reserve(target), null);
  assert.equal(await readFile(marker, 'utf8'), saved);
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal((await call('list_agents')).total, 1);
});

for (const scenario of ['existing task', 'existing file', 'existing agent', 'stop during reservation']) {
  test('Gemini first send: no permit or send marker for ' + scenario, async context => {
    const { service, call, directory, events, connect } = await fixture(context, { format: 'html', firstSend });
    if (scenario === 'existing task') await call('create_task', { taskId, title: 'Old task', goal: 'Leave untouched', cwd: directory });
    if (scenario === 'existing agent') await call('register_agent', { agentId: adapter, runtime: 'external', agentType: 'system' });
    if (scenario === 'existing file') await writeFile(path.join(directory, taskId), 'owned', { flag: 'wx' });
    const web = await connect();
    const attempt = service.reserve(target);
    if (scenario === 'stop during reservation') await service.stop();
    assert.equal(await attempt, null);
    assert.equal(await service.reserve(target), null);
    if (scenario !== 'stop during reservation') assert.equal((await web.take()).isError, true);
    await service.stop();
    assert.ok(!events.some(event => event.state === 'send_reserved'));
    assert.equal(events.at(-1).state, 'closed');
    assert.ok(!(await readdir(directory)).includes(taskId + '.first-send.json'));
    assert.equal((await call('list_tasks')).total, scenario === 'existing task' ? 1 : 0);
    if (scenario === 'existing file') assert.equal(await readFile(path.join(directory, taskId), 'utf8'), 'owned');
  });
}

test('Gemini Web: only two tools and no workflow mutations before a valid request', async context => {
  const fixtureData = await fixture(context);
  const { connect, call, url, service } = fixtureData;
  assert.equal((await fetch(url, { method: 'POST', headers: { origin: 'https://gemini.google.com' } })).status, 403);
  assert.equal((await fetch(new URL('/mcp/other', url), { headers: { origin } })).status, 403);
  assert.equal((await fetch(url, { headers: { origin } })).status, 405);
  assert.equal((await fetch(url, { method: 'POST', headers: { origin }, body: 'x'.repeat(65537) })).status, 413);
  const web = await connect();
  const tools = await web.list();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['cli_link_submit', 'cli_link_take']);
  assert.equal(JSON.stringify(tools).includes(ticket), false);
  assert.equal((await web.take({ ticket: 'another' })).isError, true);
  assert.equal((await web.take({ ticket, project: 'another' })).isError, true);
  assert.equal((await web.submit({ receipt: randomUUID(), code })).isError, true);
  await service.stop();
  assert.equal((await call('list_agents')).total, 1);
  assert.equal((await call('list_tasks')).total, 0);
});

test('Gemini Web: project outbound redaction sanitizes the brief before task creation and page delivery', async context => {
  const secret = 'synthetic-gemini-secret';
  const taskBrief = 'Return a helper. password=' + secret;
  const { connect, read, service } = await fixture(context, { brief: taskBrief });
  const web = await connect();
  const result = await web.take();
  assert.equal(result.isError, false, result.content[0].text);
  const delivered = JSON.parse(result.content[0].text).brief;
  assert.match(delivered, /\[REDACTED_SECRET_[a-f0-9]{8}\]/);
  assert.doesNotMatch(delivered, new RegExp(secret));
  const task = await read();
  assert.equal(task.goal, delivered);
  assert.doesNotMatch(JSON.stringify(task), new RegExp(secret));
  await service.stop();
});

test('Gemini Web: a single attempt, exact handoff and one untrusted draft even across reconnects', async context => {
  const { file, connect, call, read, events, service } = await fixture(context);
  const first = await connect();
  const [left, right] = await Promise.all([first.take(), first.take()]);
  const outcomes = [left, right];
  assert.equal(outcomes.filter(result => !result.isError).length, 1, JSON.stringify(outcomes));
  const { receipt } = JSON.parse(outcomes.find(result => !result.isError).content[0].text);
  const web = await connect();
  const other = await connect('chrome-extension://' + 'b'.repeat(32));
  assert.equal((await web.take()).isError, true);
  assert.equal((await other.submit({ receipt, code })).isError, true);
  assert.equal((await web.submit({ receipt: randomUUID(), code })).isError, true);
  assert.equal((await web.submit({ receipt, code, path: 'other.txt' })).isError, true);
  assert.equal((await web.submit({ receipt, code: '界'.repeat(6000) })).isError, true);
  const submissions = await Promise.all([web.submit({ receipt, code }), web.submit({ receipt, code })]);
  assert.equal(submissions.filter(result => !result.isError).length, 1, JSON.stringify(submissions));
  assert.equal((await web.submit({ receipt, code })).isError, true);
  await service.stop();
  assert.equal(await readFile(file, 'utf8'), code);
  const task = await read();
  assert.deepEqual([task.status, task.attempts, task.lastPacketId, task.execution.agentType, task.execution.runtime], ['awaiting_review', 1, null, 'system', 'external']);
  assert.ok(task.verification.includes(createHash('sha256').update(code).digest('hex')));
  assert.equal(JSON.stringify(task).includes(code), false);
  assert.equal((await call('read_messages', { toAgentId: adapter, taskId })).length, 0);
  const replies = await call('read_messages', { toAgentId: controllerId, taskId });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].taskStatus, 'awaiting_review');
  assert.equal((await call('list_agents')).agents.find(agent => agent.agentId === adapter).status, 'unavailable');
  assert.equal(events.filter(event => event.state === 'claimed').length, 1);
  assert.equal(events.filter(event => event.state === 'saved').length, 1);
  assert.doesNotMatch(JSON.stringify(events), new RegExp(receipt));
  const result = await call('update_task', { taskId, expectedRevision: task.revision, status: 'completed', sender: 'codex', summary: 'Fixture reviewed' });
  assert.equal(result.packet.id, (await read()).lastPacketId);
  assert.equal((await call('get_packet', { packetId: result.packet.id })).metadata.taskId, taskId);
});

for (const lost of ['register_agent', 'create_task', 'claim_task', 'ack_message']) {
  test('Gemini Web: a lost ' + lost + ' reply leaves no active work or unread assignment', async context => {
    const { connect, call, read, service, events } = await fixture(context, { format: 'html', loseReply: lost });
    const web = await connect();
    assert.equal((await web.take()).isError, true);
    assert.equal((await web.take()).isError, true);
    await service.stop();
    assert.equal(events.at(-1).outcome, 'unconfirmed');
    assert.equal(events.filter(event => event.state === 'reserving').length, 1);
    if (lost === 'register_agent') assert.equal((await call('list_tasks')).total, 0);
    else {
      const task = await read();
      assert.equal(task.status, 'cancelled');
      assert.equal(task.attempts, lost === 'create_task' ? 0 : 1);
    }
    assert.equal((await call('list_agents')).agents.find(agent => agent.agentId === adapter).status, 'unavailable');
    assert.equal((await call('read_messages', { toAgentId: adapter, taskId })).length, 0);
  });
}

test('Gemini Web: a rejected create has no assignment to retire', async context => {
  const { connect, call, service } = await fixture(context, { rejectCall: 'create_task' });
  const web = await connect();
  assert.equal((await web.take()).isError, true);
  await service.stop();
  assert.equal((await call('list_tasks')).total, 0);
  assert.equal((await call('list_agents')).agents.find(agent => agent.agentId === adapter).status, 'unavailable');
});

test('Gemini Web: a duplicate task id never cancels unrelated work at shutdown', async context => {
  const { connect, call, read, service, directory } = await fixture(context);
  await call('create_task', { taskId, goal: 'Unrelated work', title: 'Existing', cwd: directory });
  const original = await read();
  const web = await connect();
  assert.equal((await web.take()).isError, true);
  await service.stop();
  assert.deepEqual(await read(), original);
});

test('Gemini Web: stop leaves a replacement registration alone after a lost create reply', async context => {
  const { connect, call, service } = await fixture(context, { loseReply: 'create_task' });
  const web = await connect();
  assert.equal((await web.take()).isError, true);
  const other = await call('register_agent', { agentId: adapter, runtime: 'external', agentType: 'system', displayName: 'Replacement' });
  await service.stop();
  const current = (await call('list_agents', { compact: false })).agents.find(agent => agent.agentId === adapter);
  assert.equal(current.status, 'available');
  assert.equal(current.revision, other.revision);
});

for (const scenario of ['cancel', 'instruction', 'occupied', 'stop', 'unknown']) {
  test('Gemini Web draft will not repeat after ' + scenario, async context => {
    const { file, connect, call, read, service } = await fixture(context, { loseReply: scenario === 'unknown' && 'update_task' });
    const web = await connect();
    const receipt = await take(web);
    const task = await read();
    const request = { taskId, expectedRevision: task.revision };
    if (scenario === 'stop') {
      await service.stop();
      assert.equal((await read()).status, 'cancelled');
      return;
    }
    if (scenario === 'cancel') await call('update_task', { ...request, status: 'cancelled' });
    if (scenario === 'occupied') await writeFile(file, 'existing', { flag: 'wx' });
    if (scenario === 'instruction') await call('add_task_instruction', { ...request, requestId: 'hold', body: 'Hold', preserveAttemptBudget: true });
    assert.equal((await web.submit({ receipt, code })).isError, true);
    assert.equal((await web.submit({ receipt, code })).isError, true);
    await service.stop();
    const final = await read();
    assert.equal(final.attempts, 1);
    if (scenario === 'unknown') {
      assert.equal(final.status, 'awaiting_review');
      assert.equal((await call('read_messages', { toAgentId: controllerId, taskId })).length, 1);
    } else if (scenario === 'occupied') assert.equal(await readFile(file, 'utf8'), 'existing');
    else assert.deepEqual(await readdir(path.dirname(file)), []);
    if (scenario === 'instruction') assert.equal(final.instructions[0].status, 'queued');
  });
}

test('Gemini Web: unattended expiry closes the port without creating tasks or agents', async context => {
  const { url, events, call } = await fixture(context, { durationMs: 30 });
  await delay(100);
  await assert.rejects(fetch(url));
  assert.deepEqual(events.map(event => event.state), ['ready', 'closed']);
  assert.equal((await call('list_agents')).total, 1);
  assert.equal((await call('list_tasks')).total, 0);
});

test('Gemini Web HTML: one local file, verified read-back and one review across reconnects', async context => {
  const { call, connect, events, file, read, service, url } = await fixture(context, { format: 'html' });
  const web = await connect();
  const tools = await web.list();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['cli_link_read_submit', 'cli_link_take', 'cli_link_write_html']);
  assert.equal(JSON.stringify(tools).includes(ticket), false);
  assert.equal((await fetch(url, { method: 'POST', headers: { origin }, body: 'x'.repeat(600 * 1024) })).status, 413);
  const receipt = await take(web);
  const other = await connect('chrome-extension://' + 'b'.repeat(32));
  assert.equal((await web.readSubmit({ receipt })).isError, true);
  assert.equal((await other.write({ receipt, html })).isError, true);
  for (const args of [{ receipt, html, path: '../other.html' }, { receipt: randomUUID(), html },
    { receipt, html: '<html>incomplete' }, { receipt, html: '<html>\0</html>' }, { receipt, html: '<html>' + '界'.repeat(32768) + '</html>' }]) {
    assert.equal((await web.write(args)).isError, true);
  }
  assert.deepEqual(await readdir(path.dirname(file)), []);
  const source = html.replace('fixture', '界'.repeat(30000));
  const args = { receipt, html: source };
  const writes = await Promise.all([web.write(args), web.write(args)]);
  assert.equal(writes.filter(result => !result.isError).length, 1);
  assert.equal(await readFile(file, 'utf8'), source);
  assert.equal((await read()).status, 'in_progress');
  assert.equal((await call('read_messages', { toAgentId: controllerId, taskId })).length, 0);
  assert.equal((await web.write({ receipt, html })).isError, true);
  assert.equal((await other.readSubmit({ receipt })).isError, true);
  assert.equal((await web.readSubmit({ receipt: randomUUID() })).isError, true);
  assert.equal((await web.readSubmit({ receipt, path: '../other.html' })).isError, true);
  const resumed = await connect();
  const results = await Promise.all([resumed.readSubmit({ receipt }), resumed.readSubmit({ receipt })]);
  const confirmed = results.filter(result => !result.isError);
  assert.equal(confirmed.length, 1);
  const sha256 = createHash('sha256').update(source).digest('hex');
  assert.deepEqual(JSON.parse(confirmed[0].content[0].text), {
    filename: 'parrot.html', bytes: Buffer.byteLength(source), sha256, readBack: 'matched', status: 'awaiting_review'
  });
  assert.equal((await web.readSubmit({ receipt })).isError, true);
  await service.stop();
  const task = await read();
  assert.equal(task.status, 'awaiting_review');
  assert.equal(task.attempts, 1);
  assert.ok(task.verification.includes(sha256));
  assert.ok(task.summary.includes('parrot.html'));
  assert.deepEqual(await readdir(path.dirname(file)), ['parrot.html']);
  const replies = await call('read_messages', { toAgentId: controllerId, taskId });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].taskStatus, 'awaiting_review');
  assert.deepEqual(events.map(event => event.state), ['ready', 'reserving', 'claimed', 'receiving', 'saved', 'read_back', 'awaiting_review', 'closed']);
  const records = JSON.stringify([task, replies, events]);
  for (const privateValue of [ticket, receipt, '界'.repeat(30)]) assert.equal(records.includes(privateValue), false);
  const completed = await call('update_task', { taskId, expectedRevision: task.revision, status: 'completed', sender: 'codex', summary: 'Reviewed locally' });
  assert.equal((await call('get_packet', { packetId: completed.packet.id })).metadata.taskId, taskId);
});

test('Gemini Web HTML: a rejected review request leaves no active claim after shutdown', async context => {
  const { connect, read, service, call } = await fixture(context, { format: 'html', failBeforeReview: true });
  const web = await connect();
  const receipt = await take(web);
  assert.equal((await web.write({ receipt, html })).isError, false);
  assert.equal((await web.readSubmit({ receipt })).isError, true);
  await service.stop();
  const task = await read();
  assert.equal(task.status, 'cancelled');
  assert.equal(task.attempts, 1);
  assert.ok(!(await call('read_messages', { toAgentId: controllerId, taskId })).some(row => row.taskStatus === 'awaiting_review'));
});

for (const scenario of ['occupied', 'changed', 'linked', 'cancel', 'stop', 'unknown']) {
  test('Gemini Web HTML: no overwrite or duplicate submission after ' + scenario, async context => {
    const { call, connect, directory, events, file, read, service } = await fixture(context, { format: 'html', loseReply: scenario === 'unknown' && 'update_task' });
    const web = await connect();
    const receipt = await take(web);
    if (scenario === 'occupied') await writeFile(file, 'existing', { flag: 'wx' });
    const result = await web.write({ receipt, html });
    assert.equal(Boolean(result.isError), scenario === 'occupied');
    if (scenario === 'changed') await writeFile(file, html.replace('fixture', 'changed'));
    if (scenario === 'linked') await link(file, path.join(directory, 'extra.html'));
    if (scenario === 'cancel') await call('update_task', { taskId, expectedRevision: (await read()).revision, status: 'cancelled' });
    if (scenario !== 'stop') {
      assert.equal((await web.readSubmit({ receipt })).isError, true);
      assert.equal((await web.readSubmit({ receipt })).isError, true);
      assert.equal((await web.write({ receipt, html })).isError, true);
    }
    await service.stop();
    const task = await read();
    assert.equal(task.attempts, 1);
    assert.equal(task.status, scenario === 'unknown' ? 'awaiting_review' : 'cancelled');
    if (scenario === 'occupied') assert.equal(await readFile(file, 'utf8'), 'existing');
    assert.equal(events.filter(event => event.state === 'read_back').length, scenario === 'unknown' ? 1 : 0);
    assert.equal(events.some(event => event.state === 'awaiting_review'), false);
    const replies = await call('read_messages', { toAgentId: controllerId, taskId });
    assert.equal(replies.filter(row => row.taskStatus === 'awaiting_review').length, scenario === 'unknown' ? 1 : 0);
  });
}
