const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const secret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const hash = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
const tools = ['agents', 'inbox', 'send', 'assign', 'claim', 'report'];
const prefix = 'cli-link:gemini:';
const account = url => {
  const { pathname, searchParams } = new URL(url);
  return [/^\/u\/(\d+)(?:\/|$)/.exec(pathname)?.[1] ?? '', searchParams.get('authuser') ?? ''].join(':');
};
const offline = { state: 'off' };
const display = row => row?.agentId ? { state: 'on', project: row.project, agentId: row.agentId }
  : row?.approval ? { state: 'pending' } : offline;

export function registerGeminiLink(api, isGemini, port = 4318) {
  const standard = 'http://127.0.0.1:' + port;
  const store = api.storage.session;
  const get = async id => (await store.get(prefix + id))[prefix + id];
  const save = row => store.set({ [prefix + row.tabId]: row });
  const notify = (row, state) => api.tabs.sendMessage(row.tabId, { type: 'cli-link:changed', state },
    { documentId: row.documentId }).catch(() => {});
  async function request(action, row, args) {
    const res = await fetch(row.origin + '/api/gemini/link', {
      method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ action, token: row.token, instance: action === 'connect' ? row.instance : undefined, args })
    });
    if (!res.ok) throw Object.assign(Error('unavailable'), { status: res.status });
    return res.json();
  }
  async function findPanel() {
    // Portable installs fall back to a dynamic port when 4318 is occupied.
    // Only consider an explicitly open local CLI Link panel or the standard address.
    const tabs = await api.tabs.query({ title: 'CLI Link', url: 'http://127.0.0.1/*' });
    const panel = tabs.filter(tab => !tab.incognito && /^http:\/\/127\.0\.0\.1:\d+\/(?:[?#].*)?$/.test(tab.url) &&
      new URL(tab.url).origin !== standard)
      .sort((a, b) => b.lastAccessed - a.lastAccessed)[0];
    const alternate = panel && new URL(panel.url).origin;
    for (const origin of alternate ? [alternate, standard] : [standard]) {
      const result = await request('probe', { origin }).catch(() => null);
      if (result?.service === 'cli-link-gemini-v1' && result.instructionRef === true && result.inboxPages === true) return origin;
    }
    throw Error('unavailable');
  }

  // Never let a second click, a navigation or an old response replace a newer binding.
  const queues = new Map();
  function run(id, fn) {
    const task = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(() => get(id)).then(fn);
    queues.set(id, task);
    const clear = () => { if (queues.get(id) === task) queues.delete(id); };
    task.then(clear, clear);
    return task;
  }
  async function disconnect(row, remove = false) {
    if (!row) return;
    // Keep just the tab's identity for a fresh, explicit project approval.
    // The new document never inherits permission, even on a reload.
    const previous = remove ? null : { tabId: row.tabId, instance: row.instance, origin: row.origin, account: row.account };
    if (remove) await store.remove(prefix + row.tabId);
    else await save(previous);
    if (row.agentId) await request('disconnect', row).catch(() => {});
    return previous;
  }
  async function handle(message, sender, row) {
    const tabId = sender.tab.id, documentId = sender.documentId;
    const current = { tabId, documentId, account: account(sender.tab.url) };
    if (message.type === 'cli-link:enable') {
      const tab = await api.tabs.get(tabId);
      if (!tab.active || !await present(current, tab)) return offline;
      // The new document can finish loading before tabs.onUpdated runs.
      if (row && (row.account !== current.account || row.documentId && row.documentId !== documentId))
        row = await disconnect(row, row.account !== current.account);
      if (row?.agentId || row?.approval) return display(row);
      const origin = await findPanel();
      const token = secret(), challenge = await hash(token);
      const approval = await api.tabs.create({ url: origin + '/gemini#' + api.runtime.id + '.' + challenge,
        windowId: sender.tab.windowId, active: true });
      const instance = row?.origin === origin ? row.instance : secret();
      const next = { ...current, token, origin, instance, approval: approval.id };
      await save(next);
      return display(next);
    }
    if (row?.documentId !== documentId || row.account !== current.account) return offline;
    if (message.type === 'cli-link:disable') {
      await disconnect(row);
      return offline;
    }
    if (!row.agentId) return display(row);
    if (message.type === 'cli-link:watch' && message.agentId !== row.agentId) return { state: 'denied' };
    if (message.type === 'cli-link:call' && (!tools.includes(message.action) || message.agentId !== row.agentId))
      return { state: 'denied' };
    try {
      if (message.type === 'cli-link:watch') {
        const result = await request('watch', row, { since: message.since, continuous: message.continuous === true });
        return { ...display(row), result };
      }
      if (message.type === 'cli-link:call') {
        const result = await request(message.action, row, message.args);
        return { ...display(row), result };
      }
      await request('status', row);
      return display(row);
    } catch (error) {
      if (error.status === 409 || error.status === 400) return { ...display(row), failed: true };
      await disconnect(row);
      await notify(row, { ...offline, failed: true });
      return { ...offline, failed: true };
    }
  }
  api.runtime.onMessage.addListener((message, sender, respond) => {
    if (!['cli-link:enable', 'cli-link:disable', 'cli-link:status', 'cli-link:call', 'cli-link:watch'].includes(message?.type)) return;
    if (sender.id !== api.runtime.id || sender.frameId !== 0 || !sender.documentId ||
        !isGemini(sender.tab) || !sender.url?.startsWith('https://gemini.google.com/')) return;
    run(sender.tab.id, row => handle(message, sender, row)).then(respond, () => respond({ ...offline, failed: true }));
    return true;
  });
  api.action.onClicked.addListener(async tab => {
    if (isGemini(tab) && await api.tabs.sendMessage(tab.id, { type: 'cli-link:panel', expectResponse: true }, { frameId: 0 }).catch(() => false) === true) return;
    await api.runtime.openOptionsPage();
  });
  async function present(row, tab) {
    tab ??= await api.tabs.get(row.tabId).catch(() => null);
    if (!isGemini(tab) || row.account !== account(tab.url)) return false;
    return await api.tabs.sendMessage(row.tabId, { type: 'cli-link:present', expectResponse: true },
      { documentId: row.documentId }).catch(() => false) === true;
  }
  async function finish(approval, url) {
    const entries = await store.get(null);
    const key = Object.keys(entries).find(k => k.startsWith(prefix) && entries[k].approval === approval);
    if (!key) return false;
    return run(entries[key].tabId, async row => {
      if (row?.approval !== approval || (url && new URL(url).origin !== row.origin)) return false;
      if (url?.endsWith('#connected')) {
        try {
          if (!await present(row)) throw Error('stale');
          const { project, agentId } = await request('connect', row);
          if (!agentId || !project) throw Error('unavailable');
          delete row.approval;
          Object.assign(row, { project, agentId });
          await save(row);
          await notify(row, display(row));
        } catch {
          await disconnect(row);
          await notify(row, { ...offline, failed: true });
        }
      } else {
        await disconnect(row);
        await notify(row, offline);
      }
      return true;
    });
  }
  api.tabs.onUpdated.addListener(async (id, change) => {
    if (/^http:\/\/127\.0\.0\.1:\d+\/gemini#(?:connected|cancel)$/.test(change.url) && await finish(id, change.url)) {
      const tab = await api.tabs.get(id).catch(() => null);
      if (tab?.url === change.url) await api.tabs.remove(id).catch(() => {});
    } else if (change.status === 'complete' || change.url) {
      // Gemini changes conversation URLs in place. A new document must reconnect.
      await run(id, async row => {
        if (!row) return;
        const tab = change.status === 'complete' ? await api.tabs.get(id).catch(() => null) : { id, url: change.url };
        const sameAccount = isGemini(tab) && row.account === account(tab.url);
        if (sameAccount && (!row.documentId || change.status !== 'complete' || await present(row, tab))) return;
        await disconnect(row, !sameAccount);
        if (row.documentId) await notify(row, offline);
      });
    }
  });
  api.tabs.onRemoved.addListener(async id => {
    await run(id, row => disconnect(row, true));
    await finish(id);
  });
}
