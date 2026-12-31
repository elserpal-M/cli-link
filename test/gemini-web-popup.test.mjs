import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { readWebJob } from '../scripts/gemini-web-extension.mjs';
import * as connection from '../scripts/gemini-web-connection.mjs';

const source = (await readFile(new URL('../scripts/gemini-web-extension/popup.mjs', import.meta.url), 'utf8'))
  .replace(/^import .+;\r?\n/gm, '');
const descriptor = (taskId, options = {}) => ({ schemaVersion: 1, project: 'demo', taskId,
  profileId: 'personal-a', serverUrl: 'http://127.0.0.1:34567/mcp/' + '0'.repeat(48),
  format: 'html', firstSend: true, expiresAt: new Date(Date.now() + 60000).toISOString(), ...options });
const file = value => ({ size: 512, text: async () => JSON.stringify(value) });
const slowFile = deferred => ({ size: 512, text: () => deferred.promise });
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture({ history = Promise.resolve({}), reply = async () => ({ state: 'started' }), clipboard = async () => {},
  check = async () => 'ready' } = {}) {
  const elements = new Map(), sent = [], copied = [];
  let closed = 0;
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, checked: false, disabled: false,
      value: '', textContent: '', listeners: new Map(), setAttribute(name, value) { this[name] = value; },
      addEventListener(type, callback) { this.listeners.set(type, callback); } });
    return elements.get(id);
  };
  const chrome = { storage: { session: { get: () => history, remove: async () => {} } },
    tabs: { query: async () => [{ id: 1, url: 'https://gemini.google.com/app' }] }, runtime: {
    getManifest: () => ({ version: '0.3.7', options_page: 'options/index.html', version_name: 'G 0.3.7 · CLI Link 0.3.110 · 1234abcd' }),
    sendMessage(message) {
    sent.push(structuredClone(message));
    return reply(message);
  } } };
  const navigator = { clipboard: { writeText(value) { copied.push(value); return clipboard(value); } } };
  const deps = { ...connection, checkConnection: check, readWebJob, document: { getElementById: element }, chrome, navigator,
    window: { close() { closed++; } }, setTimeout: (fn, ms) => setTimeout(fn, ms).unref() };
  new Function(...Object.keys(deps), '"use strict";\n' + source)(...Object.values(deps));
  const click = id => element(id).disabled ? Promise.resolve() : element(id).listeners.get('click')();
  return { element, sent, copied, click, get closed() { return closed; },
    select(value) { return element('job-file').listeners.get('change')({ target: { files: value ? [value] : [] } }); },
    confirm(value = true) { element('account').checked = value; element('account').listeners.get('change')(); } };
}

test('Gemini popup: a slow older file cannot replace the task the user selected and confirmed', async () => {
  const page = fixture(), oldRead = Promise.withResolvers();
  assert.equal(page.element('version').textContent, 'G 0.3.7 · CLI Link 0.3.110 · 1234abcd');
  const oldSelection = page.select(slowFile(oldRead));
  await page.select(file(descriptor('current-task')));
  page.confirm();
  oldRead.resolve(JSON.stringify(descriptor('older-task', { profileId: 'personal-b' })));
  await oldSelection;
  assert.equal(page.element('identity').textContent, 'personal-a · current-task');
  assert.equal(page.element('account').checked, true);
  assert.equal(page.element('send').disabled, false);
  await page.click('send');
  assert.deepEqual(page.sent.map(message => message.job.taskId), ['current-task']);
  assert.equal(page.sent[0].accountConfirmed, true);
  assert.equal(page.closed, 1);
});

test('Gemini popup: a rejected older read cannot overwrite a later valid selection', async () => {
  const page = fixture(), oldRead = Promise.withResolvers();
  const oldSelection = page.select(slowFile(oldRead));
  await page.select(file(descriptor('current-task')));
  page.confirm();
  oldRead.reject(new Error('synthetic old read failure'));
  await oldSelection;
  assert.equal(page.element('identity').textContent, 'personal-a · current-task');
  assert.equal(page.element('status').textContent, '');
  assert.equal(page.element('send').disabled, false);
});

test('Gemini popup: clearing the selection prevents a pending file from restoring a task', async () => {
  const page = fixture(), oldRead = Promise.withResolvers();
  const oldSelection = page.select(slowFile(oldRead));
  await page.select(null);
  const message = page.element('status').textContent;
  oldRead.resolve(JSON.stringify(descriptor('older-task')));
  await oldSelection;
  assert.equal(page.element('job').hidden, true);
  assert.equal(page.element('account').checked, false);
  assert.equal(page.element('send').disabled, true);
  assert.equal(page.element('status').textContent, message);
  assert.match(message, /无效或已过期/);
  await page.click('send');
  assert.deepEqual(page.sent, []);
});

test('Gemini popup: an older send reply cannot close the newly selected task or send it before confirmation', async () => {
  const response = Promise.withResolvers();
  const page = fixture({ reply: message => message.job.taskId === 'first-task' ? response.promise : Promise.resolve({ state: 'started' }) });
  await page.select(file(descriptor('first-task')));
  page.confirm();
  const first = page.click('send');
  await tick();
  await page.select(file(descriptor('second-task')));
  assert.equal(page.element('account').checked, false);
  page.confirm();
  assert.equal(page.element('send').disabled, true);
  await page.click('send');
  assert.equal(page.sent.length, 1);
  response.resolve({ state: 'started' });
  await first;
  assert.equal(page.closed, 0);
  assert.equal(page.element('identity').textContent, 'personal-a · second-task');
  assert.equal(page.element('status').textContent, '');
  assert.equal(page.element('send').disabled, false);
  assert.equal(page.sent.length, 1);
  await page.click('send');
  assert.deepEqual(page.sent.map(message => message.job.taskId), ['first-task', 'second-task']);
  assert.equal(page.closed, 1);
});

test('Gemini popup: toggling confirmation during a pending send does not send the task twice', async () => {
  const response = Promise.withResolvers(), page = fixture({ reply: () => response.promise });
  await page.select(file(descriptor('one-task')));
  page.confirm();
  const sending = page.click('send');
  await tick();
  page.confirm(false);
  page.confirm(true);
  assert.equal(page.element('send').disabled, true);
  await page.click('send');
  assert.equal(page.sent.length, 1);
  response.resolve({ state: 'unconfirmed' });
  await sending;
  assert.equal(page.closed, 0);
  assert.equal(page.element('send').disabled, true);
  assert.match(page.element('status').textContent, /不要重复发送/);
  assert.equal(page.sent.length, 1);
});

test('Gemini popup: old session history cannot overwrite the current invalid-file message', async () => {
  const history = Promise.withResolvers(), page = fixture({ history: history.promise });
  await page.select(file({ invalid: true }));
  const message = page.element('status').textContent;
  history.resolve({ cliLinkWebLastResult: { profileId: 'personal-b', taskId: 'old-result', state: 'submitted' } });
  await tick();
  assert.match(message, /无效或已过期/);
  assert.equal(page.element('status').textContent, message);
  assert.deepEqual(page.sent, []);
});

test('Gemini popup: clipboard success or failure belongs only to the selection that requested it', async () => {
  for (const fail of [false, true]) {
    const copied = Promise.withResolvers(), page = fixture({ clipboard: () => copied.promise });
    const first = descriptor('first-task');
    await page.select(file(first));
    const copying = page.click('copy-url');
    await page.select(file(descriptor('second-task')));
    if (fail) copied.reject(new Error('synthetic clipboard failure'));
    else copied.resolve();
    await copying;
    assert.equal(page.element('identity').textContent, 'personal-a · second-task');
    assert.equal(page.element('status').textContent, '');
    assert.deepEqual(page.copied, [first.serverUrl]);
  }
});

test('Gemini popup: an old send failure keeps the current selection and requires a new explicit click', async () => {
  const response = Promise.withResolvers(), page = fixture({ reply: () => response.promise });
  await page.select(file(descriptor('first-task')));
  page.confirm();
  const sending = page.click('send');
  await tick();
  await page.select(file(descriptor('second-task')));
  response.reject(new Error('synthetic old send failure'));
  await sending;
  assert.equal(page.element('status').textContent, '');
  assert.equal(page.element('send').disabled, true);
  assert.equal(page.element('account').checked, false);
  assert.equal(page.closed, 0);
  assert.equal(page.sent.length, 1);
});

test('Gemini popup: initial history and manual task copying retain their existing behavior', async () => {
  const page = fixture({ history: Promise.resolve({ cliLinkWebLastResult: { profileId: 'personal-a', taskId: 'previous', state: 'submitted' } }) });
  await tick();
  assert.match(page.element('status').textContent, /previous/);
  await page.select(file(descriptor('manual-task', { firstSend: false, format: 'javascript', ticket: 'FIXTURE-ONLY' })));
  assert.equal(page.element('manual').hidden, false);
  assert.equal(page.element('first-send').hidden, true);
  await page.click('copy-request');
  assert.match(page.copied[0], /FIXTURE-ONLY/);
  assert.match(page.copied[0], /cli_link_submit/);
  assert.equal(page.element('status').textContent, '已复制。');
  assert.deepEqual(page.sent, []);
});

test('Gemini popup: restores only the original tab, never account consent or a send', async () => {
  for (const tabId of [1, 2]) {
    const page = fixture({ history: Promise.resolve({ cliLinkSetup: { job: descriptor('returning'), tabId } }) });
    await tick();
    assert.equal(page.element('identity').textContent.includes('returning'), tabId === 1);
    assert.equal(Boolean(page.element('account').checked), false);
    assert.deepEqual(page.sent, []);
  }
});

test('Gemini popup: a changed server blocks dispatch even after confirmation', async () => {
  let state = 'different';
  const page = fixture({ check: async () => state });
  await page.select(file(descriptor('one-task')));
  assert.equal(page.element('setup').hidden, false);
  assert.equal(page.element('send').disabled, true);
  state = 'ready';
  await page.click('refresh');
  page.confirm();
  state = 'different';
  await page.click('send');
  assert.equal(page.element('send').disabled, true);
  assert.equal(page.element('account').checked, false);
  assert.deepEqual(page.sent, []);
});

test('Gemini popup: a late connection check cannot authorize a newer task', async () => {
  const first = Promise.withResolvers();
  const page = fixture({ check: async (_, job) => job.taskId === 'old' ? first.promise : 'tools' });
  const pending = page.select(file(descriptor('old')));
  await tick();
  await page.select(file(descriptor('new')));
  first.resolve('ready');
  await pending;
  page.confirm();
  assert.equal(page.element('send').disabled, true);
  assert.match(page.element('connection').textContent, /工具列表不匹配/);
  assert.equal(page.element('advanced').hidden, false);
  assert.equal(page.element('first-send').hidden, true);
});

test('Gemini popup: shows only the next action and keeps connection details optional', async () => {
  let state = 'different';
  const page = fixture({ check: async () => state });
  const task = file(descriptor('test', { firstSend: false, ticket: 'FIXTURE-ONLY' }));
  await page.select(task);
  assert.equal(page.element('chooser').hidden, true);
  assert.equal(page.element('advanced').hidden, true);
  assert.equal(page.element('manual').hidden, true);
  assert.equal(page.element('setup').hidden, false);
  await page.click('more');
  assert.equal(page.element('more')['aria-expanded'], 'true');
  state = 'ready';
  await page.click('refresh');
  assert.equal(page.element('setup').hidden, true);
  assert.equal(page.element('manual').hidden, false);
  assert.equal(page.element('first-send').hidden, true);
  await page.select(task);
  assert.equal(page.element('advanced').hidden, true);
  assert.deepEqual(page.sent, []);
});
