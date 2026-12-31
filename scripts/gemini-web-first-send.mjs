const personal = 'https://gemini.google.com';
const signatures = ['cli_link_take(ticket)', 'cli_link_write_html(receipt, html)', 'cli_link_read_submit(receipt)'];
const names = signatures.map(signature => signature.split('(')[0]);
const exact = (values, expected) => Array.isArray(values) && values.length === expected.length
  && expected.every(value => values.includes(value));
const validAccountState = value => value && Object.keys(value).length === 3
  && value.signedIn === true && value.proActive === true && value.userConfirmed === true;
const compact = value => value.replace(/\s+/g, ' ').trim();
const chips = () => Array.from(document.getElementById('mcp-input-chips-host')?.shadowRoot?.querySelectorAll('button.chip') || []);
const one = (scope, selector) => {
  const items = scope.querySelectorAll(selector);
  return items.length === 1 ? items[0] : null;
};

async function waitForControl(find, current) {
  const deadline = performance.now() + 1200;
  while (current() && performance.now() < deadline) {
    const item = find();
    if (item) return item;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return null;
}

function verifiedInstructions(text) {
  const index = text.match(/\nTOOL INDEX \(core \+ on-demand\)\n([^]*?)\n\nDISCOVERY \(/);
  if (!index || text.includes('<custom_instructions>') || text.includes('BROWSER TOOL INDEX')) return false;
  return exact(index[1].split('\n').map(line => /^- (.+?) — /.exec(line)?.[1]), signatures);
}

export async function readFirstSendBinding(target, sender, tabs = chrome.tabs) {
  if (target?.approved !== true || !target.taskId || !Number.isSafeInteger(target.tabId) || !target.documentId
    || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(target.profileId ?? '') || !validAccountState(target.accountState)
    || !target.blankUrl?.startsWith(personal + '/') || target.extensionId !== chrome.runtime.id
    || sender?.id !== target.extensionId || sender.origin !== personal || sender.url !== target.blankUrl
    || sender.frameId !== 0 || sender.documentLifecycle !== 'active' || sender.documentId !== target.documentId
    || sender.tab?.id !== target.tabId || sender.tab.incognito) return null;
  const matches = await tabs.query({ url: personal + '/*' });
  const selected = matches.filter(tab => tab.id === target.tabId);
  const [tab] = selected;
  if (selected.length !== 1 || tab.url !== target.blankUrl || tab.active !== true
    || tab.status !== 'complete' || tab.pendingUrl || tab.discarded || tab.incognito) return null;
  return { taskId: target.taskId, profileId: target.profileId, accountState: target.accountState,
    tabId: tab.id, documentId: sender.documentId, extensionId: sender.id,
    origin: sender.origin, newConversation: true, active: true };
}

const firstSendChannel = 'cli-link:first-draft';
export function isLocalWebEndpoint(value) {
  const match = typeof value === 'string' && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp\/[a-f0-9]{48}$/.exec(value);
  return Boolean(match && Number(match[1]) <= 65535);
}

export async function serveFirstSendPort(port, { target, serverUrl, signal, onOutcome = () => {} }) {
  if (port.name !== firstSendChannel) return;
  if (signal?.aborted !== false || !isLocalWebEndpoint(serverUrl)) return port.disconnect();
  const connection = new AbortController();
  let disconnected = false;
  let reservation;
  async function request(view, signal) {
    const response = await fetch(serverUrl + '/first-send', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(view),
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal
    });
    if (!response.ok) throw Error('First send not confirmed');
    return response.json();
  }
  async function settle(outcome) {
    if (!reservation) return false;
    const view = { ...reservation, outcome };
    reservation = null;
    const confirmed = await request(view, AbortSignal.timeout(3000)) === true;
    onOutcome(confirmed ? outcome : 'unconfirmed');
    return confirmed;
  }
  const detach = () => {
    disconnected = true;
    connection.abort();
    signal.removeEventListener('abort', close);
    if (reservation) void settle('unconfirmed').catch(() => {});
  };
  const close = () => {
    if (disconnected) return;
    detach();
    port.disconnect();
  };
  port.onDisconnect.addListener(detach);
  signal.addEventListener('abort', close, { once: true });
  const sender = port.sender;
  try {
    if (!await readFirstSendBinding(target, sender) || disconnected) return close();
    port.postMessage({ taskId: target.taskId, serverUrl });
  } catch {
    return close();
  }
  let busy = false;
  let attempted = false;
  port.onMessage.addListener(async action => {
    if (disconnected || busy || (action === 'reserve' && attempted)) return close();
    busy = true;
    try {
      if (reservation && ['submitted', 'cancelled', 'unconfirmed'].includes(action)) {
        const confirmed = await settle(action);
        if (!disconnected) port.postMessage(confirmed);
        return;
      }
      if (action !== 'bind' && action !== 'reserve') return close();
      const view = await readFirstSendBinding(target, sender);
      if (!view || disconnected) return close();
      if (action === 'bind') return port.postMessage(view);
      attempted = true;
      const permit = await request(view, connection.signal);
      if (disconnected) return;
      if (permit === null) return port.postMessage(null);
      if (!permit?.reservationId) return close();
      reservation = { ...view, reservationId: permit.reservationId };
      port.postMessage({ ticket: permit.ticket, expiresAt: permit.expiresAt });
    } catch {
      close();
    } finally {
      busy = false;
    }
  });
}

export async function connectFirstSend() {
  if (window !== window.top || location.origin !== personal) return 'held';
  const port = chrome.runtime.connect({ name: firstSendChannel });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  port.onDisconnect.addListener(() => controller.abort());
  const receive = action => new Promise(resolve => {
    const finish = value => {
      port.onMessage.removeListener(finish);
      controller.signal.removeEventListener('abort', interrupted);
      resolve(value);
    };
    const interrupted = () => finish(null);
    if (controller.signal.aborted) return interrupted();
    controller.signal.addEventListener('abort', interrupted, { once: true });
    port.onMessage.addListener(finish);
    if (action) {
      try { port.postMessage(action); } catch { controller.abort(); }
    }
  });
  try {
    const job = await receive();
    if (!job) return 'held';
    const state = await sendFirstDraft({ taskId: job.taskId, serverUrl: job.serverUrl, signal: controller.signal,
      readBinding: () => receive('bind'), reserve: () => receive('reserve') });
    if (state === 'held') return state;
    const outcome = state === 'reserved' ? 'cancelled' : state;
    return await receive(outcome) === true ? outcome : 'unconfirmed';
  } finally {
    clearTimeout(timeout);
    controller.abort();
    port.disconnect();
  }
}

function bound(view, taskId) {
  return typeof taskId === 'string' && taskId.length > 0 && view?.taskId === taskId
    && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(view.profileId ?? '') && validAccountState(view.accountState)
    && view.origin === personal && view.extensionId === window.chrome?.runtime?.id
    && view.newConversation === true && view.active === true;
}

export async function sendFirstDraft({ taskId, readBinding, reserve, signal, serverUrl }) {
  if (window !== window.top || location.origin !== personal || signal?.aborted !== false) return 'held';
  if (!isLocalWebEndpoint(serverUrl)) return 'held';
  const href = location.href;
  const adapter = window.pluginRegistry?.getActivePlugin();
  const client = window.mcpClient;
  if (adapter?.name !== 'GeminiAdapter' || adapter.currentStatus !== 'active' || !client?.isReady()) return 'held';
  const anchors = adapter.getChipAnchors?.();
  const input = anchors?.input;
  const container = anchors?.container;
  if (!container || chips().length || !input.checkVisibility() || input.textContent.trim()) return 'held';
  const triggerSelector = 'button.mcp-gemini-button-base.mcp-button-active';
  const trigger = one(container, triggerSelector);
  if (!trigger || !trigger.checkVisibility() || document.querySelector('.mcp-hover-overlay.visible')) return 'held';
  const currentDocument = new AbortController();
  const invalidate = message => {
    if (['mcp:server-config-updated', 'mcp:tool-update', 'connection:status-changed'].includes(message?.type)) currentDocument.abort();
  };
  const messages = window.chrome?.runtime?.onMessage;
  if (!messages) return 'held';
  messages.addListener(invalidate);
  const interrupt = event => { if (event.isTrusted) currentDocument.abort(); };
  for (const type of ['pointerdown', 'keydown', 'paste', 'drop', 'compositionstart', 'pagehide', 'blur']) {
    window.addEventListener(type, interrupt, { signal: currentDocument.signal, capture: type !== 'blur' });
  }
  const owned = [];
  const rememberChip = label => {
    const pending = chips();
    const chip = pending[owned.length];
    if (pending.length !== owned.length + 1 || !chip?.dataset.chipId || !label.test(chip.querySelector('.chip-label')?.textContent)) return;
    if (!owned.every((id, index) => pending[index].dataset.chipId === id)) return;
    owned.push(chip.dataset.chipId);
    return chip;
  };
  let phase = 'held';
  try {
    const binding = { ...await readBinding() };
    if (!bound(binding, taskId)) return phase;
    const matchesServer = config => config?.connectionType === 'streamable-http' && config.uri === serverUrl;
    const revision = window.__mcpUnknownCatalogState?.catalogRevision;
    const current = () => {
      const state = window.__mcpUnknownCatalogState;
      const automation = window.__mcpAutomationState;
      return !signal.aborted && !currentDocument.signal.aborted && location.href === href
        && document.visibilityState === 'visible' && document.hasFocus() && input.isConnected && input.checkVisibility()
        && adapter.getChipAnchors()?.input === input && adapter.getChipAnchors()?.container === container
        && one(container, triggerSelector) === trigger
        && !document.querySelector('user-query, model-response, app-chat-turns-user, app-chat-turns-agent, [data-test-id="user-query"], [data-test-id="model-response"], [role="alert"], [aria-busy="true"]')
        && !container.querySelector('.file-preview, .attachment-preview, .xap-filed-upload-preview, .composer-send-btn__icon--stop')
        && !Array.from(container.querySelectorAll('input[type="file"]')).some(field => field.files.length)
        && window.pluginRegistry.getActivePlugin() === adapter && adapter.currentStatus === 'active' && !adapter.isGenerating()
        && client === window.mcpClient && client.getConnectionStatus() === 'connected' && state?.connected === true
        && state.catalogRevision === revision && state.catalogListVerified === true && state.enablementLoadedOk === true
        && state.isLoadingEnablement === false && state.isRefreshingCatalog === false && exact(automation?.enabledTools, names)
        && window.__mcpExecPending === 0 && window.__mcpAutoExecScheduled === 0;
    };
    const empty = () => current() && adapter.submitInFlight === false && adapter.captureComposerSnapshot()?.input === input
      && !input.textContent.trim() && !adapter.readDraft(input).trim();
    if (!empty()) return phase;
    const status = await client.getCurrentConnectionStatus();
    if (status?.isConnected !== true || !matchesServer(await client.getServerConfig())) return phase;
    const tools = await client.getAvailableTools(true);
    if (!exact(tools.map(tool => tool.name), names)) return phase;
    if (window.__mcpUnknownCatalogState?.isLoadingEnablement) {
      await waitForControl(() => !window.__mcpUnknownCatalogState?.isLoadingEnablement,
        () => !signal.aborted && !currentDocument.signal.aborted && location.href === href);
    }
    const instructions = await waitForControl(() => {
      const panel = document.getElementById('mcp-sidebar-shadow-host')?.shadowRoot;
      const matches = Array.from(panel?.querySelectorAll('pre') || [], block => block.textContent).filter(verifiedInstructions);
      return matches.length === 1 && matches[0];
    }, () => empty() && !chips().length);
    if (!instructions || !empty() || chips().length) return phase;
    phase = 'unconfirmed';
    const permit = await reserve(binding);
    if (!permit) return signal.aborted ? phase : 'held';
    phase = 'reserved';
    const allowed = () => Number.isSafeInteger(permit.expiresAt) && Date.now() < permit.expiresAt && empty();
    if (!allowed() || chips().length || typeof permit.ticket !== 'string' || !/^[A-Z0-9-]{8,32}$/.test(permit.ticket)) return phase;
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, view: window }));
    const insert = await waitForControl(() => {
      const choices = Array.from(document.querySelectorAll('.mcp-hover-overlay.visible button.mcp-hover-button'))
        .filter(button => button.checkVisibility() && /^(直接插入|Insert)$/.test(button.textContent.trim()));
      return choices.length === 1 && choices[0];
    }, allowed);
    if (!insert || chips().length) return phase;
    insert.click();
    const instructionLabel = /^(MCP指令|MCP Instructions)$/;
    const instruction = rememberChip(instructionLabel) || await waitForControl(() => rememberChip(instructionLabel),
      () => input.isConnected && location.href === href && !currentDocument.signal.aborted);
    if (!instruction || !allowed()) return phase;
    instruction.click();
    const overlay = document.getElementById('mcp-input-chips-overlay')?.shadowRoot;
    const preview = overlay?.querySelector('.preview-body')?.textContent || '';
    overlay?.querySelector('.preview-close')?.click();
    if (preview !== instructions || !allowed()) return phase;
    if (!matchesServer(await client.getServerConfig())) return phase;
    const latest = await readBinding();
    if (!bound(latest, taskId) || latest.tabId !== binding.tabId || latest.documentId !== binding.documentId
      || !allowed() || chips().length !== 1 || chips()[0].dataset.chipId !== owned[0]) return phase;
    const request = '只调用 cli_link_take 一次，ticket 为 ' + permit.ticket + '。依照 brief 完成后，依次调用 cli_link_write_html 和 cli_link_read_submit 各一次，沿用 receipt。不要调用其他工具，不要重试。';
    let inserted;
    try {
      inserted = await adapter.insertText(request, { targetElement: input, label: 'CLI Link' });
    } finally {
      rememberChip(/^CLI Link$/);
    }
    if (!inserted || owned.length !== 2 || !allowed()) return phase;
    const expected = compact('--- ' + preview + ' ' + request);
    const canProceed = () => {
      if (!current() || Date.now() >= permit.expiresAt) return false;
      const snapshot = adapter.captureComposerSnapshot();
      if (snapshot?.input !== input || snapshot.href !== href) return false;
      const attached = chips();
      return attached.length === 0 ? compact(snapshot.draft) === expected : snapshot.draft === ''
        && attached.length === 2 && attached.every((chip, index) => chip.dataset.chipId === owned[index]);
    };
    phase = 'unconfirmed';
    let expanded, stoppedBeforeClick = false;
    const submitted = await adapter.submitForm({ composerSnapshot: adapter.captureComposerSnapshot(), readinessTimeoutMs: 0,
      onChipsFlushed(snapshot) {
        if (snapshot?.input === input && snapshot.href === href && compact(snapshot.draft) === expected)
          expanded = { draft: snapshot.draft, markup: input.innerHTML };
      },
      canProceed() {
        const ready = canProceed();
        if (!ready && expanded) stoppedBeforeClick = true;
        return ready;
      }
    });
    if (submitted === true) return 'submitted';
    if (submitted === false && stoppedBeforeClick && location.href === href && input.isConnected && !chips().length
      && adapter.captureComposerSnapshot()?.input === input && adapter.readDraft(input) === expanded.draft && input.innerHTML === expanded.markup) {
      input.replaceChildren();
      input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }
    return phase;
  } catch {
    return phase;
  } finally {
    currentDocument.abort();
    messages.removeListener(invalidate);
    for (const chip of chips()) {
      if (chip.dataset.chipId && owned.includes(chip.dataset.chipId)) chip.querySelector('.chip-x')?.click();
    }
  }
}
