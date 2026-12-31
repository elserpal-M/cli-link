import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWebJob, registerFirstSendRuntime } from '../scripts/gemini-web-extension.mjs';

const extensionId = 'a'.repeat(32);
const personal = 'https://gemini.google.com';
const job = () => ({ schemaVersion: 1, project: 'demo', taskId: 'web-one', profileId: 'personal-a',
  serverUrl: 'http://127.0.0.1:34567/mcp/' + '0'.repeat(48), format: 'html', firstSend: true,
  expiresAt: new Date(Date.now() + 60000).toISOString() });
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let index = 0; index < 100 && !predicate(); index++) await tick();
  assert.ok(predicate(), 'Expected local listener completion');
}
const event = () => {
  const listeners = new Set();
  return { listeners, addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener),
    emit: (...args) => Promise.all([...listeners].map(listener => listener(...args))) };
};

function fixture(context, { reply } = {}) {
  const previous = globalThis.chrome;
  const tab = { id: 42, active: true, url: personal + '/app', status: 'complete' };
  const messages = [], outcomes = [], contentReply = Promise.withResolvers();
  const api = { runtime: { id: extensionId, onMessage: event(), onConnect: event(),
    getURL: filename => 'chrome-extension://' + extensionId + '/' + filename },
  tabs: { query: async () => [tab], sendMessage(...args) { messages.push(args); return reply ? reply() : contentReply.promise; } },
  storage: { session: { async set(value) { outcomes.push(value.cliLinkWebLastResult); } } } };
  globalThis.chrome = api;
  const dispose = registerFirstSendRuntime(api);
  context.after(() => {
    dispose();
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  });
  const sender = { id: extensionId, url: api.runtime.getURL('cli-link/popup.html') };
  const popup = async (value = job(), patch = {}) => new Promise(resolve => {
    for (const listener of api.runtime.onMessage.listeners)
      listener({ type: 'cli-link:send-first-draft', job: value, accountConfirmed: true, ...patch }, sender, resolve);
  });
  const port = (patch = {}) => {
    let disconnected = false;
    const messages = [];
    const handle = { name: 'cli-link:first-draft',
      sender: { id: extensionId, tab, url: tab.url, origin: personal, frameId: 0, documentId: 'document-1', documentLifecycle: 'active', ...patch },
      onMessage: event(), onDisconnect: event(), postMessage: value => messages.push(value),
      disconnect() { if (!disconnected) { disconnected = true; void handle.onDisconnect.emit(); } } };
    void api.runtime.onConnect.emit(handle);
    return { handle, messages, get disconnected() { return disconnected; } };
  };
  return { api, tab, sender, messages, outcomes, contentReply, popup, port, dispose };
}

test('Gemini web descriptor: local dynamic ports, explicit modes and closed privacy projection', () => {
  const value = job();
  assert.deepEqual(readWebJob({ ...value, privateEmail: 'unused@example.test', ticket: 'SHOULD-NOT-PASS' }), value);
  const manual = { ...value, format: 'javascript', firstSend: false, ticket: 'FIXTURE-ONLY' };
  assert.deepEqual(readWebJob(manual), manual);
  for (const serverUrl of [value.serverUrl.replace(':34567', ':0'), value.serverUrl.replace(':34567', ':65536'),
    value.serverUrl.replace('127.0.0.1', 'localhost'), value.serverUrl.replace('http:', 'https:'), value.serverUrl + '/elsewhere'])
    assert.equal(readWebJob({ ...value, serverUrl }), null);
  assert.equal(readWebJob({ ...value, format: 'javascript' }), null);
  assert.equal(readWebJob({ ...value, expiresAt: new Date(Date.now() - 1).toISOString() }), null);
  assert.equal(readWebJob({ ...manual, ticket: undefined }), null);
});

test('Gemini extension runtime: registers real listeners, accepts only an explicit popup action, and rejects unarmed ports', async context => {
  const state = fixture(context, { reply: async () => ({ state: 'held' }) });
  assert.equal(state.api.runtime.onMessage.listeners.size, 1);
  assert.equal(state.api.runtime.onConnect.listeners.size, 1);
  const replies = [];
  await state.api.runtime.onMessage.emit({ type: 'cli-link:send-first-draft', job: job(), accountConfirmed: true },
    { ...state.sender, url: personal + '/app' }, value => replies.push(value));
  assert.deepEqual(replies, []);
  assert.deepEqual(state.messages, []);
  assert.equal(state.port().disconnected, true);
  assert.deepEqual(await state.popup(job(), { accountConfirmed: false }), { state: 'held' });
  state.tab.incognito = true;
  assert.deepEqual(await state.popup(), { state: 'held' });
  delete state.tab.incognito;
  assert.deepEqual(await state.popup(), { state: 'started' });
  await until(() => state.outcomes.length === 1);
  assert.deepEqual(state.messages, [[42, { type: 'cli-link:request-first-draft' }, { frameId: 0 }]]);
  assert.equal(state.outcomes[0].state, 'held');
  state.dispose();
  assert.equal(state.api.runtime.onMessage.listeners.size, 0);
  assert.equal(state.api.runtime.onConnect.listeners.size, 0);
});

test('Gemini extension runtime: an unresponsive content script times out and releases the pending slot without sending again', async context => {
  const state = fixture(context);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const selected = job();
  assert.deepEqual(await state.popup(selected), { state: 'started' });
  assert.deepEqual(await state.popup(selected), { state: 'busy' });
  context.mock.timers.tick(15000);
  await until(() => state.outcomes.length === 1);
  assert.equal(state.outcomes[0].state, 'held');
  assert.equal(state.messages.length, 1);
  assert.deepEqual(await state.popup({ ...selected, taskId: 'second-explicit-click' }), { state: 'started' });
  state.dispose();
  await until(() => state.outcomes.length === 2);
  state.contentReply.resolve({ state: 'submitted' });
  await tick();
  assert.equal(state.outcomes.length, 2);
  assert.equal(state.messages.length, 2);
  assert.equal(state.outcomes.some(outcome => outcome.state === 'submitted'), false);
});

test('Gemini extension runtime: confirmed submission survives the normal port disconnect before the content reply', async context => {
  const state = fixture(context);
  const requests = [];
  const selected = job();
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, selected.serverUrl + '/first-send');
    const body = JSON.parse(options.body);
    requests.push(body);
    if (body.action === 'bind' || body.outcome) return Response.json(true);
    return Response.json({ ticket: 'FIXTURE-TICKET', reservationId: 'private-reservation', expiresAt: Date.now() + 10000 });
  });
  assert.deepEqual(await state.popup(selected), { state: 'started' });
  const port = state.port();
  await until(() => port.messages.length === 1);
  assert.deepEqual(requests[0], { taskId: selected.taskId, profileId: selected.profileId,
    accountState: { signedIn: true, proActive: true, userConfirmed: true },
    tabId: 42, documentId: 'document-1', extensionId, origin: personal, newConversation: true, active: true, action: 'bind' });
  await port.handle.onMessage.emit('reserve');
  assert.equal(port.messages[1].ticket, 'FIXTURE-TICKET');
  await port.handle.onMessage.emit('submitted');
  assert.equal(port.messages.at(-1), true);
  port.handle.disconnect();
  await until(() => state.outcomes.length === 1);
  assert.equal(state.outcomes[0].state, 'submitted');
  assert.deepEqual(Object.keys(state.outcomes[0]).sort(), ['at', 'profileId', 'state', 'taskId']);
  assert.equal(JSON.stringify(port.messages).includes('private-reservation'), false);
  const saved = JSON.stringify(state.outcomes);
  assert.equal(saved.includes(selected.serverUrl) || saved.includes('FIXTURE-TICKET'), false);
  state.contentReply.resolve({ state: 'unconfirmed' });
  await tick();
  assert.equal(state.outcomes.length, 1);
  assert.equal(requests.length, 3);
});

test('Gemini extension runtime: disconnect after reservation settles unknown once and never replays', async context => {
  const state = fixture(context), requests = [];
  context.mock.method(globalThis, 'fetch', async (_url, options) => {
    const view = JSON.parse(options.body);
    requests.push(view);
    return Response.json(view.action === 'bind' || view.outcome ? true : {
      ticket: 'FIXTURE-TICKET', reservationId: 'private-reservation', expiresAt: Date.now() + 10000
    });
  });
  assert.deepEqual(await state.popup(), { state: 'started' });
  const port = state.port();
  await until(() => port.messages.length === 1);
  await port.handle.onMessage.emit('reserve');
  port.handle.disconnect();
  await until(() => state.outcomes.length === 1);
  assert.equal(state.outcomes[0].state, 'unconfirmed');
  assert.equal(requests.at(-1).outcome, 'unconfirmed');
  await port.handle.onMessage.emit('reserve');
  assert.equal(requests.length, 3);
  assert.equal(state.messages.length, 1);
  state.contentReply.resolve({ state: 'submitted' });
  await tick();
  assert.equal(state.outcomes.length, 1);
});

test('Gemini extension runtime: a service-worker restart does not restore or arm the previous send', async context => {
  const state = fixture(context);
  assert.deepEqual(await state.popup(), { state: 'started' });
  state.dispose();
  await until(() => state.outcomes.length === 1);
  const dispose = registerFirstSendRuntime(state.api);
  try {
    assert.equal(state.port().disconnected, true);
    assert.equal(state.messages.length, 1);
  } finally { dispose(); }
});
