import { isLocalWebEndpoint } from './gemini-web-first-send.mjs';
import { readWebJob } from './gemini-web-extension.mjs';

export async function mcp(api, action, payload = {}) {
  const response = await api.runtime.sendMessage({ type: 'mcp:' + action, payload });
  if (response?.success !== true) throw Error('unavailable');
  return response.payload;
}

export async function checkConnection(api, job) {
  if (!readWebJob(job)) return 'expired';
  const config = await mcp(api, 'get-server-config');
  if (config?.uri !== job.serverUrl || config.connectionType !== 'streamable-http') return 'different';
  const status = await mcp(api, 'get-connection-status');
  if (!status?.isConnected || status.status !== 'connected') return 'offline';
  const same = value => value?.activeProfileId === config.activeProfileId && value.activeRevision === config.activeRevision;
  if (!same(status)) return 'different';
  const tools = await mcp(api, 'get-tools');
  const expected = job.format === 'html'
    ? ['cli_link_take', 'cli_link_write_html', 'cli_link_read_submit']
    : ['cli_link_take', 'cli_link_submit'];
  if (!Array.isArray(tools) || tools.length !== expected.length ||
      !expected.every(name => tools.some(tool => tool.name === name))) return 'tools';
  const latest = await mcp(api, 'get-server-config');
  if (!same(latest) || latest.uri !== job.serverUrl || latest.connectionType !== config.connectionType) return 'different';
  return readWebJob(job) ? 'ready' : 'expired';
}

export const isGemini = tab => Number.isSafeInteger(tab?.id) && !tab.incognito && !tab.pendingUrl
  && tab.url?.startsWith('https://gemini.google.com/');

// A single short-lived transfer per Chrome profile. The URL contains only a correlation ID.
export async function openSetup(api, job, current) {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  if (!isGemini(tab)) throw Error('tab');
  if (!current() || !readWebJob(job)) return;
  const id = crypto.randomUUID();
  await api.alarms.create('cli-link:expire-setup', { when: Date.parse(job.expiresAt) });
  await api.storage.session.set({ cliLinkSetup: { id, job, tabId: tab.id } });
  if (!current()) return;
  await api.tabs.create({ url: api.runtime.getURL('options/index.html#cli-link-' + id) });
}

async function verifySetup(api, selected) {
  const { cliLinkSetup } = await api.storage.session.get('cliLinkSetup');
  if (cliLinkSetup?.id !== selected.id || !readWebJob(selected.job)
    || selected.job.serverUrl !== cliLinkSetup.job.serverUrl || selected.tabId !== cliLinkSetup.tabId)
    throw Error('expired');
  if (!isGemini(await api.tabs.get(selected.tabId))) throw Error('tab');
}

// Only the native Options page requests profile changes, after the user confirms the switch.
export async function connectTask(api, selected) {
  const name = 'CLI Link · Gemini';
  const { cliLinkProfile: owner } = await api.storage.local.get('cliLinkProfile');
  const summary = await mcp(api, 'get-profiles-summary');
  const managed = owner && summary.profiles.find(p => p.id === owner.id && p.updatedAt === owner.updatedAt
    && p.name === name && p.transportType === 'streamable-http' && isLocalWebEndpoint(p.uri)
    && p.hasAuth === false && p.customHeaderCount === 0);
  const uri = selected.job.serverUrl;
  await verifySetup(api, selected);
  let profile = managed;
  if (!managed || managed.uri !== uri) {
    const result = managed
      ? await mcp(api, 'update-profile', { id: managed.id, patch: { uri }, reconnect: true })
      : await mcp(api, 'create-profile', { profile: { name, uri, transportType: 'streamable-http' } });
    profile = result.profile;
    if (profile?.id && profile.uri === uri)
      await api.storage.local.set({ cliLinkProfile: { id: profile.id, updatedAt: profile.updatedAt } });
    if (!result.success || !profile?.id || profile.uri !== uri) throw Error(result.code || 'offline');
  }
  if (summary.activeProfileId !== profile.id || managed?.uri === uri) {
    await verifySetup(api, selected);
    const switched = await mcp(api, 'switch-profile', { profileId: profile.id });
    if (!switched.success) throw Error(switched.code || 'offline');
  }
  await verifySetup(api, selected);
  return checkConnection(api, selected.job);
}
