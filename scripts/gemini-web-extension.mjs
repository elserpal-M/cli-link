import { isLocalWebEndpoint, readFirstSendBinding, serveFirstSendPort } from './gemini-web-first-send.mjs';

const personal = 'https://gemini.google.com';
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
function waitForReply(reply, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    if (signal.aborted) return aborted();
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve(reply).then(value => {
      signal.removeEventListener('abort', aborted);
      resolve(value);
    }, error => {
      signal.removeEventListener('abort', aborted);
      reject(error);
    });
  });
}
export function readWebJob(value) {
  if (value?.schemaVersion !== 1 || ![value.project, value.taskId, value.profileId].every(id)
    || !isLocalWebEndpoint(value.serverUrl) || !['html', 'javascript'].includes(value.format)
    || typeof value.firstSend !== 'boolean' || value.firstSend && value.format !== 'html'
    || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now()
    || !value.firstSend && !/^[A-Z0-9-]{8,32}$/.test(value.ticket ?? '')) return null;
  return { schemaVersion: 1, project: value.project, taskId: value.taskId, profileId: value.profileId,
    serverUrl: value.serverUrl, format: value.format, firstSend: value.firstSend, expiresAt: value.expiresAt,
    ...(value.firstSend ? {} : { ticket: value.ticket }) };
}

// Registered by the prepared extension's service worker. A popup click arms one selected tab;
// reloading a page or restarting the service worker never arms a send by itself.
export function registerFirstSendRuntime(api = chrome) {
  const pending = new Map();
  const messageType = 'cli-link:send-first-draft';
  const outcome = async (job, state) => {
    try { await api.storage.session.set({ cliLinkWebLastResult: { taskId: job.taskId, profileId: job.profileId, state, at: new Date().toISOString() } }); }
    catch { /* Delivery does not depend on saving the popup's status. */ }
  };
  const listen = (message, sender, respond) => {
    if (message?.type !== messageType) return;
    if (sender?.id !== api.runtime.id || sender.url !== api.runtime.getURL('cli-link/popup.html')) return;
    const job = readWebJob(message.job);
    if (!job?.firstSend || message.accountConfirmed !== true) { respond({ state: 'held' }); return; }
    void (async () => {
      let entry, tab;
      try {
        const selected = await api.tabs.query({ active: true, currentWindow: true });
        [tab] = selected;
        if (selected.length !== 1 || !Number.isSafeInteger(tab?.id) || typeof tab.url !== 'string'
          || !tab.url.startsWith(personal + '/') || tab.pendingUrl || tab.discarded || tab.incognito || tab.status !== 'complete')
          return respond({ state: 'held' });
        if (pending.has(tab.id)) return respond({ state: 'busy' });
        entry = { job, tab, controller: new AbortController(), connected: false };
        entry.timer = setTimeout(() => entry.controller.abort(), 15000);
        pending.set(tab.id, entry);
        respond({ state: 'started' });
        const result = await waitForReply(api.tabs.sendMessage(tab.id, { type: 'cli-link:request-first-draft' }, { frameId: 0 }), entry.controller.signal);
        await outcome(job, entry.outcome ?? (['submitted', 'cancelled', 'unconfirmed', 'held'].includes(result?.state) ? result.state : 'unconfirmed'));
      } catch {
        if (entry) await outcome(job, entry.outcome ?? (entry.connected ? 'unconfirmed' : 'held'));
        else respond({ state: 'held' });
      }
      finally {
        if (entry) {
          clearTimeout(entry.timer);
          entry.controller.abort();
          if (pending.get(tab.id) === entry) pending.delete(tab.id);
        }
      }
    })();
    return true;
  };
  const connect = port => {
    if (port.name !== 'cli-link:first-draft') return;
    const entry = pending.get(port.sender?.tab?.id);
    if (!entry || entry.connected || entry.controller.signal.aborted) return port.disconnect();
    entry.connected = true;
    const disconnect = () => entry.controller.abort();
    port.onDisconnect.addListener(disconnect);
    void (async () => {
      try {
        const { job, tab, controller } = entry;
        const target = { approved: true, taskId: job.taskId, profileId: job.profileId,
          accountState: { signedIn: true, proActive: true, userConfirmed: true }, tabId: tab.id,
          documentId: port.sender?.documentId, extensionId: api.runtime.id, blankUrl: tab.url };
        const view = await readFirstSendBinding(target, port.sender, api.tabs);
        if (!view || controller.signal.aborted) return port.disconnect();
        const response = await fetch(job.serverUrl + '/first-send', { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...view, action: 'bind' }),
          credentials: 'omit', redirect: 'error', cache: 'no-store', signal: controller.signal });
        if (!response.ok || await response.json() !== true || controller.signal.aborted) return port.disconnect();
        await serveFirstSendPort(port, { target, serverUrl: job.serverUrl, signal: controller.signal,
          onOutcome: state => { entry.outcome = state; } });
      } catch { port.disconnect(); }
    })();
  };
  api.runtime.onMessage.addListener(listen);
  api.runtime.onConnect.addListener(connect);
  return () => {
    api.runtime.onMessage.removeListener(listen);
    api.runtime.onConnect.removeListener(connect);
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.controller.abort(); }
    pending.clear();
  };
}
