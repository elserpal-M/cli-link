import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkConnection, connectTask, openSetup } from '../scripts/gemini-web-connection.mjs';

const url = port => 'http://127.0.0.1:' + port + '/mcp/' + 'c'.repeat(48);
const job = (overrides = {}) => ({ project: 'demo', taskId: 'draft', profileId: 'one', serverUrl: url(41300),
  format: 'html', firstSend: true, schemaVersion: 1, expiresAt: new Date(Date.now() + 90000).toISOString(), ...overrides });

function fixture() {
  const calls = [], tabs = [], alarms = [], local = {}, session = {};
  const store = obj => ({ get: async () => structuredClone(obj), set: async values => Object.assign(obj, structuredClone(values)) });
  const tab = { id: 16, url: 'https://gemini.google.com/app' };
  const state = { activeProfileId: 'existing', activeRevision: 1, profiles: [
    { id: 'existing', name: 'CLI Link · Gemini', uri: url(41301), transportType: 'streamable-http', updatedAt: 1, hasAuth: true, customHeaderCount: 1 }
  ] };
  const find = id => state.profiles.find(p => p.id === id);
  const active = () => ({ activeProfileId: state.activeProfileId, activeRevision: state.activeRevision });
  let count = 0;
  const handlers = {
    'get-profiles-summary': () => structuredClone(state),
    'get-server-config': () => ({ ...active(), uri: find(state.activeProfileId).uri, connectionType: 'streamable-http' }),
    'get-connection-status': () => ({ ...active(), status: 'connected', isConnected: true }),
    'get-tools': () => ['cli_link_take', 'cli_link_write_html', 'cli_link_read_submit'].map(name => ({ name })),
    'create-profile': ({ profile }) => {
      const created = { id: 'owned-' + ++count, ...profile, updatedAt: 1, hasAuth: false, customHeaderCount: 0 };
      state.profiles.push(created);
      return { success: true, profile: created };
    },
    'update-profile': ({ id, patch }) => {
      const profile = find(id);
      Object.assign(profile, patch, { updatedAt: profile.updatedAt + 1 });
      if (id === state.activeProfileId) state.activeRevision++;
      return { success: true, profile };
    },
    'switch-profile': ({ profileId }) => {
      state.activeProfileId = profileId;
      state.activeRevision++;
      return { success: true };
    }
  };
  const api = {
    storage: { session: store(session), local: store(local) },
    tabs: { get: async () => tab, query: async () => [tab], create: async arg => tabs.push(arg) },
    alarms: { create: async (...args) => alarms.push(args) },
    runtime: { getURL: path => 'chrome-extension://demo/' + path, async sendMessage({ type, payload }) {
      calls.push(type);
      return { success: true, payload: handlers[type.slice(4)](payload) };
    } }
  };
  const select = async (value = job()) => {
    await openSetup(api, value, () => true);
    return structuredClone(session.cliLinkSetup);
  };
  return { api, local, session, state, tab, calls, alarms, tabs, handlers, select };
}

test('Opening Options carries no task URL in the navigation, writes no profile and cannot send', async () => {
  const f = fixture(), selected = await f.select();
  assert.equal(f.tabs[0].url, 'chrome-extension://demo/options/index.html#cli-link-' + selected.id);
  assert.equal(f.alarms[0][1].when, Date.parse(selected.job.expiresAt));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.local, {});
  assert.equal(selected.tabId, 16);
  await openSetup(f.api, job(), () => false);
  await openSetup(f.api, job({ serverUrl: 'https://example.invalid/' }), () => true);
  f.tab.incognito = true;
  await assert.rejects(openSetup(f.api, job(), () => true), /tab/);
  assert.equal(f.tabs.length, 1);
});

test('A confirmed connection uses a dedicated profile and reuses it on the next task', async () => {
  const f = fixture(), original = structuredClone(f.state.profiles[0]);
  assert.equal(await connectTask(f.api, await f.select()), 'ready');
  assert.equal(f.state.activeProfileId, 'owned-1');
  assert.deepEqual(f.local.cliLinkProfile, { id: 'owned-1', updatedAt: 1 });
  assert.equal(await connectTask(f.api, await f.select(job({ serverUrl: url(41500) }))), 'ready');
  assert.equal(f.state.profiles.length, 2);
  assert.deepEqual(f.state.profiles[0], original);
  assert.equal(f.state.profiles[1].uri, url(41500));
  assert.equal(f.calls.filter(c => c === 'mcp:switch-profile').length, 1);
  assert.equal(f.calls.includes('mcp:get-profiles-full'), false);
});

test('A user-edited or authenticated profile is never repurposed', async () => {
  for (const change of [{ updatedAt: 12 }, { hasAuth: true }, { customHeaderCount: 1 }, { uri: 'https://example.invalid/mcp' }]) {
    const f = fixture();
    await connectTask(f.api, await f.select());
    Object.assign(f.state.profiles[1], change);
    const old = structuredClone(f.state.profiles[1]);
    await connectTask(f.api, await f.select(job({ serverUrl: url(41501) })));
    assert.deepEqual(f.state.profiles[1], old);
    assert.equal(f.state.activeProfileId, 'owned-2');
  }
});

test('Expired, replaced and navigated-away tasks cannot change the server', async () => {
  for (const variant of ['expired', 'replaced', 'navigated']) {
    const f = fixture(), selected = await f.select();
    if (variant === 'expired') selected.job.expiresAt = new Date(0).toISOString();
    if (variant === 'replaced') await f.select(job({ taskId: 'other' }));
    if (variant === 'navigated') f.tab.url = 'https://example.invalid/';
    await assert.rejects(connectTask(f.api, selected), /expired|tab/);
    assert.equal(f.state.profiles.length, 1);
  }
});

test('Busy or failed switch cannot be reported as connected or silently retried', async () => {
  const f = fixture();
  f.handlers['switch-profile'] = () => ({ success: false, code: 'busy' });
  await assert.rejects(connectTask(f.api, await f.select()), /busy/);
  assert.equal(f.state.activeProfileId, 'existing');
  assert.equal(f.calls.filter(c => c === 'mcp:switch-profile').length, 1);
});

test('Exact tools, address, transport, connection and active revision are required', async () => {
  const f = fixture(), task = job({ serverUrl: url(41301) });
  assert.equal(await checkConnection(f.api, job()), 'different');
  f.handlers['get-tools'] = () => [{ name: 'cli_link_submit' }, { name: 'cli_link_take' }];
  assert.equal(await checkConnection(f.api, task), 'tools');
  const script = { ...task, format: 'javascript', firstSend: false, ticket: 'FIXTURE-ONLY' };
  assert.equal(await checkConnection(f.api, script), 'ready');
  f.handlers['get-tools'] = () => { f.state.activeRevision++; return [{ name: 'cli_link_submit' }, { name: 'cli_link_take' }]; };
  assert.equal(await checkConnection(f.api, script), 'different');
  f.handlers['get-connection-status'] = () => ({ isConnected: false, status: 'connecting' });
  assert.equal(await checkConnection(f.api, script), 'offline');
});
