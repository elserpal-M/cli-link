import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { terminalActivityState, terminalNeedsAttention } from "../web/terminal-status.js";
import * as records from "../web/work-records.js";
import { completeKeys, emptyPanelState, isArchived, mergeVisibleOrder, sortEntries, sortMode } from "../web/panel-order.js";

const [app, cli, html] = await Promise.all([
  readFile(new URL("../web/app.js", import.meta.url), "utf8"),
  readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8"),
  readFile(new URL("../web/index.html", import.meta.url), "utf8"),
]);
function section(source, start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing controller section: ${start}`);
  return source.slice(from, to);
}
const deferred = () => Promise.withResolvers();

// Execute the real bootstrap, view/client, refresh, per-client reads, list and
// count methods with inert DOM/API boundaries. No browser, model process,
// persisted history or real Bridge service is used. Like the server, each read
// lists one client's windows: terminals(client) answers, and only records of
// that client are returned.
function fixture({ snapshot = async () => ({ tasks: [] }), initialSnapshot = null, terminals = async () => ({ project: "fixture", terminals: [] }),
  panelLoad = async () => true, updates = async () => true, channels = async () => true, history = async () => true,
  guards = async () => true, readDetail = async id => ({ id }), activity } = {}) {
  const elements = new Map();
  const element = () => ({ textContent: "…", hidden: false, checked: false, value: "", dataset: {}, options: [], attributes: {},
    append() {}, after() {}, prepend() {}, remove() {}, removeAttribute(name) { delete this.attributes[name]; }, scrollIntoView() {}, querySelectorAll: () => [], querySelector: () => null, listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; },
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    replaceChildren(...children) { this.options = children; },
    add(option) { this.options.push(option); },
  });
  const $ = selector => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector);
  };
  $("#status-filter").options = [{ value: "all" }];
  $("#status-filter").value = "all";
  $("#work-filter").value = "all";
  const filterControls = [
    ...["all", "running", "attention", "exited", "archived"].map(key => ({ kind: "status", key, label: key })),
    ...["all", "claude", "codex", "antigravity", "background"].map(key => ({ kind: "client", key, label: key })),
  ].map(control => ({ ...control, button: element(), caption: element(), count: element() }));
  const state = { view: "tasks", client: "all", loading: null, data: null, detailOpen: false, detailRequest: 0, dispatch: {}, desktopArchive: new Map() };
  const cards = new Map();
  const archived = new Set();
  const requests = [], approvalLists = [], approvalComplete = [], paintedWork = [], renders = { home: 0, list: 0, detail: 0, order: 0, detailCloses: 0 };
  let context;
  const panel = { loaded: false, state: emptyPanelState(), order: async (scope, keys) => {
    panel.state[scope].order = [...keys];
    panel.state[scope].sortMode = "manual";
    context.fixture.panelChange();
    return true;
  }, load: async () => {
    const loaded = await panelLoad();
    if (loaded !== false) { panel.loaded = true; context.fixture.panelChange(); }
    return loaded;
  }, ensure: () => panel.loaded ? Promise.resolve(true) : panel.load(), touch() {}, isBusy: () => false };
  context = vm.createContext({ $, state, panel, recordReadTimer: null, recordPresentation: null, clearTimeout, scheduleRecordRead: () => {}, currentRecordPage: () => null, cards, console, AbortController, filterControls, terminalActivityState, terminalNeedsAttention, describeWindow: () => null,
    ...records, completeKeys, isArchived, mergeVisibleOrder, sortEntries, sortMode, queueMicrotask,
    node: (tag, className = "", text = "") => Object.assign(element(), { tagName: tag, className, textContent: text, children: [],
      append(...items) { this.children.push(...items); } }),
    filterbar: $("#terminal-filters"), railElement: $("#terminal-rail"), fleet: $("#terminal-fleet"), terminalList: $("#terminal-cards"),
    document: { body: element(), documentElement: { dataset: {} }, querySelectorAll: () => [] }, Option: function (text, value) { this.text = text; this.value = value; }, language: "en",
    clearPinnedWindowDetails() {}, setTimeout, finishLaunchScene() {}, updateLaunchProgress() {}, detailShell: { pinned: false },
    request: async (path, options = {}) => {
      requests.push(path);
      if (path.includes("snapshot")) {
        if (initialSnapshot && path.includes("includePackets=false"))
          void initialSnapshot().then(data => { if (!options.signal.aborted) options.onSnapshot(data); }, () => {});
        return snapshot(path, options);
      }
      const params = new URL(path, "http://fixture.invalid").searchParams;
      if (params.get("projection") === "activity") {
        if (activity) return activity();
        // Assemble the synthetic global catalog from the fixture's client data.
        // These are fixture values, not three frontend full-list requests.
        const groups = await Promise.all(["claude", "codex", "antigravity"].map(async client => {
          const result = await terminals(client);
          return (result?.terminals ?? []).filter(item => item.agentType === client);
        }));
        return { terminals: groups.flat().map(item => Object.fromEntries(["id", "project", "agentId", "agentType", "title", "revision",
          "status", "nativeSessionId", "runId", "autoReceive", "launchTaskId", "createdAt", "updatedAt", "lastUsedAt", "observation", "activity"].map(key => [key, item[key]]))) };
      }
      const client = params.get("client");
      const result = await terminals(client);
      return { ...result, terminals: (result?.terminals ?? []).filter(item => item.agentType === client) };
    },
    updateControls: { load: updates }, syncChannels: channels, loadChannels: channels,
    readTask: readDetail, readPacket: readDetail,
    onTerminals: (items, options) => context.fixture.terminalsChanged(items, options),
    onHistory: null, onBatchDone: null, onVisibleWindows: () => {}, isReadOnly: () => false, formatTime: value => value,
    nativeApprovals: { setTerminals(items, { complete }) { approvalLists.push(items); approvalComplete.push(complete); } },
    conversations: { refresh: history, paint() {}, setView() {}, setClient() { return true; } },
    appConnections: { setVisible() {}, setQuery() {}, toolbar: element() },
    geminiWeb: { setVisible() {}, setQuery() {}, refresh: async () => true, toolbar: element() }, desktopDetail: null,
    directorySelection: {}, clientKeys: ["all", "desktop", "codex", "claude", "antigravity", "gemini-web"], localStorage: { setItem() {} },
    closeWorkMenu() {}, closeRowMenu() {}, closeDetail() { renders.detailCloses++; }, renderDispatch() {}, renderViewLabels() {}, syncGlobalSearch() {}, applyLanguage() {},
    recoveryGuard: { refresh: guards },
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => key in values ? String(values[key]) : match),
    rows: () => state.data.tasks, itemProject: item => item.project || "fixture",
    workStatus: item => item.status,
    terminalKey: item => item.id, panelKey: item => item.id,
    hiddenCard: item => archived.has(item.id) || item.session?.state === "archived",
    updateCard: record => {
      const card = cards.get(record.id) || { node: element(), handle: { focus() {} }, open: {}, quit: {}, configure: {}, windowGroup: {}, contactAction: {}, sessionAction: {}, historyAction: {}, desktopAction: {}, takeover: {} };
      card.record = record;
      cards.set(record.id, card);
      context.fixture.filterCard(card);
      return card;
    },
    paintCard: card => { paintedWork.push({ id: card.record.id, current: Boolean(context.fixture.taskWindow({ project: card.record.project ?? "fixture", assignedAgentId: card.record.agentId })) }); context.fixture.filterCard(card); },
    closeDetails() {}, openDetails(card) { state.openedWindow = card.record.id; },
    applyOrder() { renders.order++; }, paintDefaults() {}, paintCreation() {},
    feedback: (target, message) => { target.textContent = message || ""; target.hidden = !message; },
    // The page's own list rendering also hands the window list its Desktop
    // chats (none here): known once the snapshot is read and windows are the page.
    renderHome() { renders.home++; context.fixture.desktopRows(); },
    renderList() { renders.list++; context.fixture.countWork(); context.fixture.desktopRows(); },
    renderDetail() { renders.detail++; }, renderUpdated() {}, error(message) { state.error = message; },
    renderOverview() {}, connectionError: "unavailable",
  });
  vm.runInContext(`
    let visible = false, selectedCard = null;
    let query = "", statusFilter = "all", clientFilter = "all", projectFilter = "";
    const batch = { on: false, running: false, selected: new Map(), results: [], summary: null, progress: null };
    let historyShown = false, historyQuery = null, pageDesktop = [];
    function searchHistory() {}
    ${section(cli, "  const orderedCards", "  const hiddenCard")}
    ${section(cli, "  const isGone", "  function selectSheetTab(")}
    ${section(cli, "  function terminalOrderKeys(", "  const adoptCatalog")}
    ${section(cli, "  function paintCreateContext(", '  $("#terminal-show-archived").addEventListener')}
    const cliControls = { ${section(cli, "    getQuery()", "    async showAgentTerminal(")}
      ${section(cli, "    async showAgentTerminal(", "    translate()")}
      ${section(cli, "    setClient(value,", "    setProject(value)")}
      setExternalRows, isBusy: () => batch.running, closeHistory() { if (historyOpen) setHistory(false); } };
    ${section(app, "function renderWorkCounts(", "function renderOverview()")}
    ${section(app, "function loadDesktopArchiveAttempts()", "// What archiving or restoring one Desktop chat needs")}
    ${section(app, "function refresh(", "function setView(")}
    ${section(app, "function setView(", '$("#open-task-records").addEventListener')}
    ${section(app, "function selectClient(", "// A row's action")}
    ${section(app, "function matchesClient(", "// Reordering a filtered subset")}
    ${section(app, "function currentRecordFilter(", "function currentRecordPage(")}
    ${section(app, "function taskExecutor(", "async function showTaskTerminal(")}
    ${section(app, "const recentDaysLabel =", "let recordPresentation =")}
    const panelCallbacks = { ${section(app, "  onChange: () => {", "  onError:")} };
    const terminalCallbacks = { ${section(app, "  onTerminals: (items, { complete = true } = {}) => {", "  describeWindow:")} };
    // The page creates the window list with its saved client (initialClient).
    globalThis.fixture = { refresh, setView, selectClient, bootstrap: () => { clientFilter = state.client; ${app.slice(app.lastIndexOf("\nsetView(state.view"))} return state.loading; },
      panelChange: panelCallbacks.onChange, countWork: renderWorkCounts,
      countCli: paintWindowCounts, refreshCli: options => cliControls.refresh(options), setQuery: cliControls.setQuery,
      isSessionListed: cliControls.isSessionListed, showAgentTerminal: cliControls.showAgentTerminal,
      terminalsChanged: terminalCallbacks.onTerminals, taskWindow,
      desktopRows: () => setExternalRows(pageDesktop, { ready: state.view === "terminals" && Boolean(state.data) }),
      pageDesktop: rows => { pageDesktop = rows; },
      order: () => displayOrder(), saveOrder: saveTerminalOrder, batch: { set: setBatch, run: runBatch, state: batch },
      agePortion: key => { portions[key].loadedAt -= FRESH_MS + 1; },
      activity: () => activityRecords, refreshActivity: loadActivity,
      portion: key => portions[key],
      filterCard: card => { if (!matchesFilters(card.record) && !pendingCard(card)) card.node.hidden = true; scheduleFilters(); },
      setFilters: ({ status = statusFilter, client = clientFilter } = {}) => { statusFilter = status; clientFilter = client; applyFilters(); } };
  `, context);
  const count = (kind, key = "all") => filterControls.find(value => value.kind === kind && value.key === key).count.textContent;
  // Which client each window read asked for, in order.
  const reads = () => requests.filter(path => path.startsWith("/api/terminals") && !path.includes("projection=activity")).map(path => new URL(path, "http://fixture.invalid").searchParams.get("client"));
  // A Desktop chat row as the page builds it for the list.
  const desktopRow = (key, usedAt, extra = {}) => ({ key, node: element(), project: "fixture", usedAt, archived: false, pending: false,
    status: "idle", text: key, batch: () => ({ reason: "Not available for this row." }), ...extra });
  return { ...context.fixture, $, state, panel, cards, archived, requests, filterControls, approvalLists, approvalComplete, paintedWork, renders, count, reads, element, desktopRow };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("startup prioritizes the selected client and still requests approvals once when its list stalls", async () => {
  for (const slow of [false, true]) {
    const first = deferred(), global = deferred();
    let channels = 0, updates = 0;
    const view = fixture({ terminals: () => first.promise, activity: async () => { global.resolve(); return { terminals: [] }; },
      channels: async () => { channels++; return true; }, updates: async () => { updates++; return true; } });
    Object.assign(view.state, { view: "terminals", client: "codex" });
    const loading = view.bootstrap();
    await tick();
    assert.deepEqual(view.reads(), ["codex"]);
    assert.equal(channels, 0);
    assert.equal(updates, 0);
    assert.equal(view.requests.some(route => route.includes("projection=activity")), false);
    if (slow) await global.promise;
    first.resolve({ terminals: [] });
    assert.equal(await loading, true);
    await tick();
    assert.equal(view.requests.filter(route => route.includes("projection=activity")).length, 1);
    assert.equal(channels, 1);
    assert.equal(updates, 1);
  }
});

test("manual refresh starts global activity alongside the visible list and waits for both", async () => {
  const first = deferred(), global = deferred();
  let hold = false;
  const view = fixture({ terminals: async () => hold ? first.promise : { terminals: [] },
    activity: async () => hold ? global.promise : { terminals: [] } });
  Object.assign(view.state, { view: "terminals", client: "codex" });
  await view.bootstrap(); await tick();
  hold = true;
  view.requests.length = 0;
  let complete = false;
  const loading = view.refreshCli({ forceChannels: true }).then(result => { complete = true; return result; });
  await tick();
  assert.deepEqual(view.reads(), ["codex"]);
  assert.equal(view.requests.filter(route => route.includes("projection=activity")).length, 1);
  first.resolve({ terminals: [] }); await tick();
  assert.equal(complete, false);
  global.resolve({ terminals: [] });
  assert.equal(await loading, true);
});

test("passive window refreshes keep the selected CLI fresh without repeatedly reading other clients", async () => {
  const f = fixture({ terminals: async key => ({ terminals: [{ id: key, agentType: key }] }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  assert.deepEqual(f.reads(), ["codex"]);
  const before = f.reads().length;
  await f.refresh({ passive: true }); await tick();
  await f.refresh({ passive: true }); await tick();
  assert.deepEqual(f.reads().slice(before), ["codex", "codex"]);
  assert.equal(f.state.windowsComplete, true);
  assert.equal(f.approvalComplete.at(-1), true);
  f.agePortion("claude");
  await f.refresh({ passive: true }); await tick();
  assert.deepEqual(f.reads().slice(before), ["codex", "codex", "codex"]);
  const forced = f.reads().length;
  await f.refreshCli({ forceChannels: true, foregroundOnly: true });
  assert.deepEqual(f.reads().slice(forced), ["codex"], "explicit refresh checks the visible client and global activity");
});

test("unchanged activity and window responses retain identities and do not republish global lists", async () => {
  let phase = "idle";
  const f = fixture({ activity: async () => ({ terminals: [{ id: "c", agentType: "codex", revision: 2, activity: { phase } }] }),
    terminals: async () => ({ terminals: [{ id: "c", agentType: "codex", revision: 2 }] }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  const activity = f.activity(), records = f.portion("codex").records, count = f.approvalLists.length;
  await f.refresh({ passive: true }); await tick();
  assert.equal(f.activity(), activity); assert.equal(f.portion("codex").records, records);
  assert.equal(f.approvalLists.length, count, "unchanged reads do not reannounce the same arrays");
  phase = "needs_input";
  await f.refreshActivity();
  assert.notEqual(f.activity(), activity); assert.equal(f.approvalLists.length, count + 1);
  assert.equal(f.state.windows[0].activity.phase, "needs_input");
});

test("a new run's lightweight status cannot inherit capabilities from an old complete card", async () => {
  let runId = "first", revision = 1;
  const f = fixture({ activity: async () => ({ terminals: [{ id: "c", agentType: "codex", runId, revision }] }),
    terminals: async () => ({ terminals: [{ id: "c", agentType: "codex", runId: "first", revision: 1, canOpen: true, session: { state: "saved" } }] }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  assert.equal(f.state.windows[0].canOpen, true);
  runId = "replacement"; revision = 2;
  await f.refreshActivity();
  assert.equal(f.state.windows[0].runId, "replacement");
  assert.equal(f.state.windows[0].canOpen, undefined); assert.equal(f.state.windows[0].session, undefined);
});

test("record refreshes update task data without reloading already-confirmed hidden window lists", async () => {
  const f = fixture({ snapshot: async () => ({ tasks: [], packetsIncluded: true }),
    terminals: async key => ({ terminals: [{ id: key, agentType: key }] }) });
  Object.assign(f.state, { view: "tasks", client: "codex" });
  await f.bootstrap(); await tick();
  const before = f.reads().length, snapshots = f.requests.filter(value => value.includes("snapshot")).length;
  await f.refresh({ passive: true }); await tick();
  await f.refresh({ passive: true }); await tick();
  assert.equal(f.reads().length, before);
  assert.equal(f.requests.filter(value => value.includes("snapshot")).length, snapshots + 2);
  assert.equal(f.state.windowsComplete, true);
  f.agePortion("codex");
  await f.refresh({ passive: true }); await tick();
  assert.deepEqual(f.reads().slice(before), [], "hidden complete cards stay unloaded; activity still refreshes");
});

test("failed global activity remains unknown and retries without opening an unrelated client", async () => {
  let failed = true;
  const f = fixture({ terminals: async key => {
    if (key === "claude" && failed) throw new Error("synthetic unavailable client");
    return { terminals: [{ id: key, agentType: key }] };
  } });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  assert.equal(f.state.windowsComplete, false);
  const before = f.reads().length;
  failed = false;
  await f.refresh({ passive: true }); await tick();
  assert.deepEqual(f.reads().slice(before), ["codex"]);
  assert.equal(f.state.windowsComplete, true);
  assert.ok(Array.from(f.state.windows, row => row.id).includes("claude"));
});

test("current CLI finishes with unrelated lists and panels pending; switching scopes uses each confirmed list", async () => {
  const other = deferred(), channel = deferred(), update = deferred(), history = deferred(), guard = deferred();
  const f = fixture({ channels: () => channel.promise, updates: () => update.promise, history: () => history.promise, guards: () => guard.promise,
    terminals: async key => {
      if (key !== "codex") await other.promise;
      return { terminals: [{ id: key, agentType: key }] };
    } });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  const home = f.bootstrap();
  await tick();
  assert.equal(f.state.loading, null);
  assert.equal(await home, true);
  assert.equal(f.count("status"), "1");
  assert.equal(f.count("client", "claude"), "…");
  assert.equal(f.state.windowsComplete, false);
  assert.equal(f.approvalComplete.at(-1), false);
  assert.deepEqual(Array.from(f.state.windows, row => row.id), ["codex"]);
  f.selectClient("claude");
  assert.equal(f.count("status"), "…");
  assert.equal(f.cards.has("codex"), false);
  other.resolve(); await tick();
  assert.equal(f.count("status"), "1");
  assert.deepEqual([...f.cards.keys()], ["claude"]);
  assert.equal(f.state.windowsComplete, true);
  assert.equal(f.approvalComplete.at(-1), true);
  channel.resolve(false); update.reject(new Error("offline")); history.resolve(false); guard.resolve(false);
  await tick();
  assert.equal(f.state.client, "claude");
  assert.equal(f.state.connectionFailed, false);
});

test("records start from Desktop before the home observation or any secondary list returns", async () => {
  const partial = deferred(), home = deferred(), records = deferred(), cli = deferred(), auxiliary = deferred(), paths = [];
  const f = fixture({ initialSnapshot: () => partial.promise, terminals: () => cli.promise, channels: () => auxiliary.promise,
    history: () => auxiliary.promise, guards: () => auxiliary.promise, updates: () => auxiliary.promise,
    snapshot: path => { paths.push(path); return path.includes("includeTaskText=records") ? records.promise : home.promise; } });
  Object.assign(f.state, { view: "terminals", client: "desktop" });
  const first = f.bootstrap();
  f.setView("tasks");
  const second = f.refresh();
  assert.notEqual(second, first);
  assert.equal(paths.length, 2);
  assert.match(paths[1], /includeTaskText=records/);
  records.resolve({ tasks: [], packetsIncluded: true, packets: [{ id: "confirmed" }] });
  await tick();
  assert.equal(f.state.loading, null);
  assert.equal(await second, true);
  home.reject(new Error("obsolete home")); partial.resolve({ tasks: [], packetsIncluded: false });
  cli.resolve({ terminals: [] }); auxiliary.resolve(true); await first; await tick();
  assert.equal(f.state.data.packets[0].id, "confirmed");
  assert.equal(f.state.connectionFailed, false);
  assert.equal(paths.length, 2);
});

test("all clients, a normal CLI refresh, and a forced channel refresh wait for their required reads", async () => {
  for (const [client, options] of [["all", { foregroundOnly: true }], ["codex", {}], ["codex", { forceChannels: true, foregroundOnly: true }]]) {
    const other = deferred(), channel = deferred();
    const f = fixture({ channels: () => channel.promise, terminals: async key => {
      if (key === "claude") await other.promise;
      return { terminals: [] };
    } });
    Object.assign(f.state, { view: "terminals", client });
    f.setView("terminals", { deferCli: true });
    f.setFilters({ client });
    let result;
    const read = f.refreshCli(options).then(value => { result = value; });
    await tick();
    assert.equal(result, undefined);
    other.resolve(); await tick();
    if (client === "all") assert.equal(result, true);
    else assert.equal(result, undefined);
    channel.resolve(false); await read;
    assert.equal(result, client === "all");
  }
});

test("an unavailable selected CLI reports the error with slow background work still pending", async () => {
  const background = deferred();
  const f = fixture({ channels: () => background.promise, terminals: async key => {
    if (key === "codex") throw new Error("selected list failed");
    await background.promise;
    return { terminals: [] };
  } });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  const result = f.bootstrap(); await tick();
  assert.equal(f.state.loading, null);
  assert.equal(await result, false);
  assert.match(f.$("#terminal-error").textContent, /selected list failed/);
  assert.equal(f.count("status"), "…");
  assert.equal(f.state.windowsComplete, false);
  background.resolve(true);
});

test("partial approval catalogs keep known requests visible and reveal a zero only after the catalog is complete", async () => {
  const f = fixture();
  const document = { querySelector: f.$, createElement: f.element };
  const source = await readFile(new URL("../web/native-approvals.js", import.meta.url), "utf8");
  const approvals = vm.runInNewContext(source.slice(source.indexOf("const node =")).replace("export function", "function") +
    "\ncreateNativeApprovals({ t: text => text, isReadOnly: () => false, refresh: async () => true })", { document });
  const trigger = f.$("#open-native-approvals");
  const pending = { title: "Known request", observation: { state: "running" }, activity: {
    approval: { state: "pending", id: "approval", expiresAt: new Date(Date.now() + 60000).toISOString() },
  } };
  approvals.setTerminals([], { complete: false });
  assert.equal(trigger.hidden, false); assert.equal(trigger.textContent, "Pending approvals (?)");
  approvals.setTerminals([pending], { complete: false });
  assert.equal(trigger.textContent, "Pending approvals (?)");
  approvals.setTerminals([pending], { complete: true });
  assert.equal(trigger.textContent, "Pending approvals (1)");
  approvals.setTerminals([], { complete: true });
  assert.equal(trigger.hidden, true); assert.equal(trigger.textContent, "Pending approvals (0)");
});

test("overlapping background update reads share one outstanding status request; a later refresh can read again", async () => {
  const f = fixture(), status = deferred();
  let reads = 0;
  const source = await readFile(new URL("../web/updates.js", import.meta.url), "utf8");
  const controls = vm.runInNewContext(source.slice(source.indexOf("const labels")).replace("export function", "function") +
    "\ncreateUpdateControls({ t: text => text, locale: () => 'en' })",
    { document: { getElementById: f.$ }, readUpdates: () => { reads++; return status.promise; }, clearTimeout });
  const first = controls.load();
  void controls.load();
  assert.equal(reads, 1);
  status.resolve({ currentVersion: "fixture", status: "up_to_date" }); await first;
  await controls.load();
  assert.equal(reads, 2);
});

test("a saved task blocker shows a retry and opens the task without submitting an install", async () => {
  const f = fixture(), installs = [], opened = [];
  const blocker = { project: "other-project", taskId: "assigned-task", state: "unknown" };
  const data = {
    currentVersion: "1.0", status: "update_available", release: { version: "1.1", package: {} },
    installation: { phase: "failed", errorCode: "work_in_progress", blocker, targetVersion: "1.1", supported: true, canInstall: true },
  };
  let closed = false;
  f.$("updates-dialog").close = () => { closed = true; };
  const source = await readFile(new URL("../web/updates.js", import.meta.url), "utf8");
  const controls = vm.runInNewContext(source.slice(source.indexOf("const labels")).replace("export function", "function") +
    "\ncreateUpdateControls({ t, locale: () => 'en', openWork })", {
    document: { getElementById: f.$ }, clearTimeout, setTimeout: () => 1,
    t: (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]),
    openWork: (...args) => opened.push(args),
    readUpdates: async () => data,
    installUpdate: async version => {
      installs.push(version);
      return { ...data, installation: { phase: "downloading", targetVersion: version, supported: true, canInstall: false } };
    },
  });
  await controls.load();
  const status = f.$("updates-status"), install = f.$("updates-install"), view = f.$("updates-blocker");
  assert.equal(status.textContent, "A task blocked the last update.");
  assert.equal(install.textContent, "Retry update");
  assert.equal(install.disabled, false);
  assert.equal(view.hidden, false);
  assert.equal(view.textContent, "View task · other-project / assigned-task");
  assert.equal(f.$("updates-install-status").textContent, "Confirm the previous window has stopped before updating.");
  view.onclick();
  assert.equal(closed, true);
  assert.deepEqual(opened, [["other-project", "assigned-task", f.$("open-updates"), "continue"]]);
  assert.deepEqual(installs, []);
  await install.listeners.click();
  assert.deepEqual(installs, ["1.1"]);
  assert.equal(install.textContent, "Updating...");
  assert.equal(install.disabled, true);
  assert.equal(view.hidden, true);
});

test("a missing install reply follows the work check and confirms the target without resubmitting", async t => {
  const source = await readFile(new URL("../web/updates.js", import.meta.url), "utf8");
  const initial = { currentVersion: "1.0", status: "update_available", release: { version: "1.1", package: {} },
    installation: { phase: "complete", targetVersion: "1.0", supported: true, canInstall: true } };
  const complete = { currentVersion: "1.1", installation: { phase: "complete", supported: true, targetVersion: "1.1" } };
  const preparing = { ...initial, installation: { phase: "preparing", targetVersion: "1.1", supported: true, canInstall: false } };
  for (const [name, first, message] of [
    ["delayed work check", preparing, /Checking for running tasks/],
    ["status temporarily unreachable", null, /Updating/],
    ["new receipt already available", complete, /installed/],
    ["older receipt only", initial, /status is unavailable/],
    ["in-progress task", initial, /Finish running tasks/],
    ["work check refused after timeout", preparing, /Checking for running tasks/],
    ["timer expired and dialog reopened", preparing, /Checking for running tasks/],
    ["different active target", { ...preparing, installation: { ...preparing.installation, targetVersion: "1.2" } }, /Checking for running tasks/],
  ]) await t.test(name, async () => {
    const f = fixture();
    let reply = initial, installs = 0, reloads = 0, pending, now = 0;
    const laterRefusal = name === "work check refused after timeout";
    const otherTarget = name === "different active target";
    f.$("updates-dialog").showModal = () => {};
    const controls = vm.runInNewContext(source.slice(source.indexOf("const labels")).replace("export function", "function") +
      "\ncreateUpdateControls({ t: text => text, locale: () => 'en' })", {
      document: { getElementById: f.$ }, location: { reload() { reloads++; } },
      Date: { now: () => now },
      setTimeout(fn) { pending = fn; return 1; }, clearTimeout() { pending = null; },
      readUpdates: async () => { if (!reply) throw new Error("offline"); return reply; },
      installUpdate: async () => {
        installs++;
        if (name === "in-progress task") throw Object.assign(new Error("busy"), { status: 409, code: "work_in_progress" });
        throw new Error("lost reply");
      },
    });
    const button = f.$("updates-install");
    await controls.load();
    reply = first;
    const submitted = button.listeners.click();
    assert.match(f.$("updates-install-status").textContent, /Checking for running tasks/);
    await submitted;
    assert.match(f.$("updates-install-status").textContent + " " + button.textContent, message);
    if (name === "in-progress task") {
      assert.equal(f.$("updates-status").textContent, "A task blocked the last update.");
      assert.equal(button.textContent, "Retry update");
      assert.equal(button.disabled, false);
      assert.equal(f.$("updates-blocker").hidden, true);
    }
    if (!first) {
      assert.match(f.$("updates-status").textContent, /Checking the update status/);
      assert.equal(f.$("updates-install-status").hidden, true);
    }
    if (first?.installation.phase === "preparing" || !first) {
      assert.equal(button.disabled, true);
      assert.ok(pending);
      await button.listeners.click();
      if (name === "timer expired and dialog reopened") {
        now = 8 * 60 * 1000 + 1;
        await controls.load();
        assert.equal(pending, null);
        assert.match(f.$("updates-install-status").textContent, /status is unavailable/);
        f.$("open-updates").listeners.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(pending);
        assert.match(f.$("updates-install-status").textContent, /Checking for running tasks/);
      }
      reply = complete;
      if (laterRefusal) reply = { ...initial, installation: { ...preparing.installation, phase: "failed", errorCode: "work_in_progress",
        blocker: { project: "fixture", taskId: "pending", state: "unknown" }, canInstall: true } };
      if (otherTarget) reply = { currentVersion: "1.2", installation: { ...complete.installation, targetVersion: "1.2" } };
      await controls.load();
      if (laterRefusal) {
        assert.match(f.$("updates-install-status").textContent, /Confirm the previous window/);
        assert.equal(f.$("updates-blocker").hidden, false);
        assert.equal(f.$("updates-status").textContent, "A task blocked the last update.");
        assert.equal(button.textContent, "Retry update");
      }
      if (otherTarget) assert.match(f.$("updates-install-status").textContent, /status is unavailable/);
    }
    assert.equal(reloads, reply === complete ? 1 : 0);
    assert.equal(installs, 1);
    assert.equal(pending, null);
  });
});

test("task attention shortcut counts the current client's search and archive scope", () => {
  const f = fixture();
  f.panel.loaded = true;
  f.state.client = "codex";
  f.state.data = { tasks: [
    { key: "a", title: "UI: home", status: "blocked", execution: { agentType: "codex" } },
    { key: "b", title: "UI: sidebar", status: "interrupted", execution: { agentType: "claude" } },
    { key: "c", title: "Data import", status: "interrupted", execution: { agentType: "codex" } },
    { key: "d", title: "UI: menu", status: "blocked", execution: { agentType: "codex" } },
    { key: "e", title: "UI: filters", status: "completed", execution: { agentType: "codex" } },
  ] };
  f.panel.state.work.items.d = { archived: true };
  f.$("#search").value = "ui";
  const shortcut = f.$("#work-summary");
  f.countWork();
  assert.equal(shortcut.textContent, "1 need attention");
  assert.equal(shortcut.hidden, false);
  assert.equal(shortcut.getAttribute("aria-pressed"), "false");
  f.$("#work-show-archived").checked = true;
  f.$("#status-filter").value = "attention";
  f.countWork();
  assert.equal(shortcut.textContent, "2 need attention");
  assert.equal(shortcut.getAttribute("aria-pressed"), "true");
  f.$("#search").value = "nothing matches";
  f.countWork();
  assert.equal(shortcut.hidden, true);
});

test("only the selected CLI loads complete rows while global activity retains work links and approvals", async () => {
  const records = ["codex", "claude"].flatMap(agentType => Array.from({ length: 20 }, (_, index) => ({
    id: `${agentType}-${index}`, agentType, project: "fixture", observation: { state: "exited" },
  })));
  const f = fixture({ terminals: async () => ({ terminals: records }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap();
  assert.equal(f.cards.size, 20);
  assert.ok([...f.cards.values()].every(card => card.record.agentType === "codex"));
  assert.equal(f.approvalLists.at(-1).length, 40);
  assert.equal(f.count("client", "claude"), "…", "unopened native cards are not represented as fully inspected");
  assert.equal(f.state.windows.length, 40, "work ownership still sees both clients");
  assert.equal(f.selectClient("desktop"), true);
  assert.equal(f.cards.size, 0, "Desktop does not retain unused CLI forms");
  assert.equal(f.selectClient("claude"), true);
  await tick();
  assert.equal(f.cards.size, 20);
  assert.ok([...f.cards.values()].every(card => card.record.agentType === "claude"));
  assert.equal(f.count("status"), "20");
});

test("task records load native associations without constructing a hidden window list", async () => {
  const f = fixture({ terminals: async () => ({ terminals: [{ id: "cli", agentType: "codex" }] }) });
  await f.refresh();
  assert.equal(f.cards.size, 0);
  assert.equal(f.state.windows[0].id, "cli");
  assert.equal(f.approvalLists.at(-1)[0].id, "cli");
  f.setView("terminals");
  await tick();
  assert.equal(f.cards.size, 1);
  f.setView("tasks");
  assert.equal(f.cards.size, 0);
});

test("switching clients closes pending details and skips an already closed detail", () => {
  const f = fixture();
  f.selectClient("codex");
  assert.equal(f.renders.detailCloses, 0);
  f.state.detailLoading = true;
  f.selectClient("desktop");
  assert.equal(f.renders.detailCloses, 1);
  f.state.detailOpen = true;
  f.selectClient("claude", false, { preserveDetail: true });
  assert.equal(f.renders.detailCloses, 1);
  f.selectClient("codex");
  assert.equal(f.renders.detailCloses, 2);
});

test("opening records keeps global associations but neither passive nor manual refresh loads hidden cards", async () => {
  const clients = ["antigravity", "claude", "codex"];
  const f = fixture({
    snapshot: async path => ({ tasks: [], packetsIncluded: !path.includes("includePackets=false") }),
    terminals: async key => ({ terminals: [{ id: key, agentType: key }] }),
  });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  assert.deepEqual(f.reads(), ["codex"]);
  const before = f.requests.length;
  f.setView("tasks"); await f.state.loading; await tick();
  assert.equal(f.requests.slice(before).filter(path => path.includes("includeTaskText=records")).length, 1);
  assert.deepEqual(f.reads(), ["codex"]);
  assert.equal(f.state.windowsComplete, true);
  assert.deepEqual(Array.from(f.approvalLists.at(-1), row => row.id).sort(), clients);
  await f.refresh(); await tick();
  assert.deepEqual(f.reads(), ["codex"]);
});

test("records retry global activity without reloading expired native cards", async () => {
  let first = true;
  const f = fixture({
    snapshot: async path => ({ tasks: [], packetsIncluded: !path.includes("includePackets=false") }),
    terminals: async key => {
      if (first && key === "claude") throw new Error("unavailable");
      return { terminals: [{ id: key, agentType: key }] };
    },
  });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap(); await tick();
  assert.equal(f.state.windowsComplete, false);
  first = false; f.agePortion("codex");
  const before = f.reads().length;
  f.setView("tasks"); await f.state.loading; await tick();
  assert.deepEqual(f.reads().slice(before), []);
  assert.equal(f.state.windowsComplete, true);
});

test("changing clients in records during a manual refresh does not open native lists", async () => {
  const records = deferred();
  const f = fixture({ snapshot: () => records.promise });
  Object.assign(f.state, { view: "tasks", client: "desktop" });
  f.setFilters({ client: "desktop" });
  await f.refreshCli();
  const before = f.reads().length;
  const pending = f.refresh();
  assert.equal(f.selectClient("codex"), true);
  const switched = f.state.loading;
  await tick();
  assert.deepEqual(f.reads().slice(before), [], "record filters use metadata, not complete native cards");
  records.resolve({ tasks: [], packets: [], packetsIncluded: true });
  await Promise.all([pending, switched]);
});

test("switching clients retains unsaved edits and the original pending request until they settle", async () => {
  const records = ["pending", "draft", "clean"].map(id => ({ id, agentType: "codex" }));
  records.push({ id: "cc", agentType: "claude" });
  const f = fixture({ terminals: async () => ({ terminals: records }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  await f.bootstrap();
  const pending = f.cards.get("pending"), draft = f.cards.get("draft");
  pending.sessionAction.request = { requestId: "original", sessionId: "original-session", expectedRevision: 3 };
  pending.sessionAction.uncertain = true;
  draft.dirty = true;
  draft.formText = "unsaved text";
  f.selectClient("claude");
  assert.equal(f.cards.has("clean"), false);
  assert.equal(f.cards.get("pending"), pending);
  assert.equal(f.cards.get("draft"), draft);
  assert.equal(pending.node.hidden, true);
  assert.equal(draft.node.hidden, true);
  f.selectClient("codex");
  assert.equal(f.cards.get("pending").sessionAction.request.requestId, "original");
  assert.equal(f.cards.get("draft").formText, "unsaved text");
  pending.sessionAction.request = null;
  pending.sessionAction.uncertain = false;
  draft.dirty = false;
  f.selectClient("claude");
  await tick();
  assert.deepEqual([...f.cards.keys()], ["cc"]);
});

test("a late CLI response updates associations without mounting rows in a newly selected Desktop view", async () => {
  const held = deferred();
  const f = fixture({ terminals: () => held.promise });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  const loading = f.bootstrap();
  await tick();
  f.selectClient("desktop");
  held.resolve({ terminals: [{ id: "cli", agentType: "codex" }, { id: "cc", agentType: "claude" }] });
  await loading;
  assert.equal(f.cards.size, 0);
  assert.equal(f.approvalLists.at(-1).length, 2);
  f.selectClient("claude");
  await tick();
  assert.deepEqual([...f.cards.keys()], ["cc"]);
});

test("reordering a mounted client preserves the other client's slots and reapplies order when remounted", async () => {
  const records = ["codex", "claude"].flatMap(agentType => [0, 1].map(index => ({ id: `${agentType}-${index}`, agentType })));
  const f = fixture({ terminals: async () => ({ terminals: records }) });
  Object.assign(f.state, { view: "terminals", client: "codex" });
  Object.assign(f.panel.state.terminals, { sortMode: "manual", order: ["codex-0", "claude-1", "codex-1", "claude-0", "older-unloaded"] });
  await f.bootstrap();
  await f.saveOrder("codex-1", ["codex-1", "codex-0"]);
  assert.deepEqual(f.panel.state.terminals.order, ["codex-1", "claude-1", "codex-0", "claude-0", "older-unloaded"]);
  const applied = f.renders.order;
  f.selectClient("claude");
  await tick();
  assert.ok(f.renders.order > applied, "freshly mounted cards must be placed in their saved order");
  assert.deepEqual(Array.from(f.order(), entry => entry.key), ["claude-1", "claude-0"]);
  await f.saveOrder("claude-0", ["claude-0", "claude-1"]);
  assert.deepEqual(f.panel.state.terminals.order, ["codex-1", "claude-0", "codex-0", "claude-1", "older-unloaded"]);
  f.selectClient("codex");
  assert.deepEqual(Array.from(f.order(), entry => entry.key), ["codex-1", "codex-0"]);
});

test("a deleted shell stays reachable only while its original operation needs confirmation", async () => {
  const record = { id: "deleted-pending", project: "fixture", agentType: "codex", title: "Deleted pending",
    nativeSessionId: "deleted-session", observation: { state: "exited" }, session: { state: "missing" }, lastUsedAt: "2026-11-08T00:00:00Z" };
  const f = fixture({ terminals: async () => ({ project: "fixture", terminals: [record] }) });
  f.setView("terminals"); await f.refresh();
  const card = f.cards.get(record.id);
  assert.equal(card.node.hidden, true);
  card.sessionAction = { request: { action: "delete", sessionId: record.nativeSessionId }, uncertain: true };
  f.setFilters();
  assert.equal(card.node.hidden, false, "retry must remain reachable while the deleted native row is absent");
  f.setFilters({ client: "claude" }); assert.equal(card.node.hidden, true);
  f.setFilters({ client: "codex" }); assert.equal(card.node.hidden, false);
  card.sessionAction.request = null; card.sessionAction.uncertain = false;
  f.setFilters(); assert.equal(card.node.hidden, true, "confirmed empty shells still disappear");
});

test("history deduplicates only windows visible in the current scope and recent cut", async () => {
  const records = Array.from({ length: 30 }, (_, index) => ({ id: `window-${index}`, project: "fixture", agentType: index % 2 ? "codex" : "claude",
    title: `title-${index}`, nativeSessionId: `session-${index}`, observation: { state: "exited" }, session: { state: "saved" },
    lastUsedAt: new Date(Date.UTC(2026, 10, 7, 0, 0, 30 - index)).toISOString() }));
  records[1].nativeSessionId = "session-0";
  const f = fixture({ terminals: async () => ({ project: "fixture", terminals: records }) });
  f.setView("terminals"); await f.refresh();
  assert.equal(f.isSessionListed("claude", "session-0"), true);
  assert.equal(f.isSessionListed("codex", "session-0"), true);
  assert.equal(f.isSessionListed("claude", "session-28"), false, "loaded beyond the top 20 is not visible");
  f.setQuery("title-28");
  assert.equal(f.isSessionListed("claude", "session-28"), true);
  assert.equal(f.isSessionListed("claude", "session-0"), false, "a different search cannot hide history as a duplicate");
  f.setQuery(""); f.archived.add("window-0"); f.panelChange();
  assert.equal(f.isSessionListed("claude", "session-0"), false);
  f.$("#terminal-show-archived").checked = true; f.setFilters();
  assert.equal(f.isSessionListed("claude", "session-0"), true);
  f.setFilters({ client: "codex" });
  assert.equal(f.isSessionListed("claude", "session-0"), false, "identical session IDs in another client are not duplicates");
  assert.equal(f.isSessionListed("codex", "session-0"), true);
  f.setView("tasks");
  assert.equal(f.isSessionListed("codex", "session-0"), false);
});

test("window counts stay unknown until opened while record associations use only global activity", async () => {
  assert.doesNotMatch(html, /id="(task|terminal|conversation)-count"/, "one window list, so no page counts to keep in step");
  const pending = deferred();
  const f = fixture({ snapshot: async () => ({ tasks: [{ id: "work-1" }, { id: "work-2" }] }), terminals: () => pending.promise });
  f.countCli();
  assert.equal(f.count("status"), "…");
  const loading = f.refresh();
  await tick();
  assert.equal(f.state.view, "tasks");
  assert.ok(f.requests.includes("/api/snapshot?scope=all&includeTerminals=false&includeTaskText=records&taskRange=recent&includePackets=false&recentLimit=50&includeExecutionObservations=active"), "records request recent searchable tasks without historical reports or full history process checks");
  assert.deepEqual(f.requests.filter(path => path.startsWith("/api/terminals")),
    ["/api/terminals?scope=all&projection=activity"], "records need no native histories or preferences");
  assert.equal(f.count("status"), "…");
  pending.resolve({ project: "fixture", terminals: [{ id: "cli-1", agentType: "claude" }, { id: "cli-2", agentType: "claude", session: { state: "archived" } }] });
  assert.equal(await loading, true);
  await tick();
  assert.equal(f.approvalLists.at(-1).length, 2);
  f.setView("terminals");
  await tick();
  assert.equal(f.count("status"), "1");
  assert.equal(f.$("#result-count").textContent, "1 windows");
  f.archived.add("cli-1"); f.panelChange();
  assert.equal(f.count("status"), "0");
  f.archived.clear(); f.panelChange();
  assert.equal(f.count("status"), "1");
});

test("Desktop home never loads native CLI cards and still receives global activity", async () => {
  const first = deferred(), later = deferred(), cli = deferred();
  let snapshots = 0, listings = 0;
  const f = fixture({ snapshot: () => (++snapshots === 1 ? first : later).promise,
    terminals: () => { listings++; return cli.promise; } });
  Object.assign(f.state, { view: "terminals", client: "desktop" });
  const loading = f.bootstrap();
  assert.equal(f.refresh(), loading, "overlapping refreshes still share their in-flight work");
  await tick();
  assert.equal(listings, 0, "CLI history must not compete with the initial Desktop snapshot");
  assert.equal(f.count("status"), "…", "Desktop chats are not counted before the snapshot names them");
  first.resolve({ tasks: [{ id: "work" }] });
  await tick();
  assert.equal(f.count("status"), "0");
  assert.deepEqual(f.reads(), [], "Desktop does not open native CLI histories");
  cli.resolve({ project: "fixture", terminals: [{ id: "cli", agentType: "codex" }] });
  assert.equal(await loading, true);
  await tick();
  assert.equal(f.approvalLists.at(-1).length, 1);
  assert.equal(f.count("status"), "0", "CLI windows are not counted in the Desktop scope");
  const refreshing = f.refresh();
  await tick();
  assert.equal(listings, 6, "global activity is refreshed independently of the pending snapshot");
  assert.deepEqual(f.reads(), []);
  later.resolve({ tasks: [] });
  assert.equal(await refreshing, true);
});

test("first all-client and CLI homes keep loading their CLI lists while work is pending", async () => {
  for (const [client, order] of [["all", ["claude", "codex", "antigravity"]], ["codex", ["codex"]], ["claude", ["claude"]], ["antigravity", ["antigravity"]]]) {
    const work = deferred();
    const f = fixture({ snapshot: () => work.promise, terminals: async () => ({ terminals: [] }) });
    Object.assign(f.state, { view: "terminals", client });
    const loading = f.bootstrap();
    await tick();
    assert.deepEqual(f.reads(), order, `${client}: the scope's own list first, each list once`);
    work.resolve({ tasks: [] });
    assert.equal(await loading, true);
    assert.deepEqual(f.reads(), order);
  }
});

test("initial Desktop names paint before process observations without starting secondary CLI reads", async () => {
  const initial = deferred(), full = deferred();
  const f = fixture({ initialSnapshot: () => initial.promise, snapshot: () => full.promise });
  Object.assign(f.state, { view: "terminals", client: "desktop" });
  f.pageDesktop([f.desktopRow("confirmed-desktop", "2026-11-11T00:00:00Z")]);
  const loading = f.bootstrap(); await tick();
  assert.equal(f.count("status"), "…");
  const task = { id: "work", status: "in_progress", executionObservation: { state: "unknown", observedAt: null } };
  initial.resolve({ tasks: [task], executionObservationsIncluded: false }); await tick();
  assert.equal(f.count("status"), "1"); assert.equal(f.reads().length, 0);
  assert.equal(f.state.data.tasks[0].executionObservation.state, "unknown");
  assert.equal(f.state.loading, loading, "the full observation still owns the refresh");
  full.resolve({ tasks: [{ ...task, executionObservation: { state: "running" } }], executionObservationsIncluded: true });
  assert.equal(await loading, true);
  assert.equal(f.state.data.executionObservationsIncluded, true);
  assert.equal(f.state.data.tasks[0].executionObservation.state, "running");
  assert.deepEqual(f.reads(), []);
  await f.refresh();
  assert.equal(f.requests.filter(route => route.includes("snapshot")).length, 2, "one snapshot per refresh, including the first");
  assert.ok(f.requests.filter(route => route.includes("snapshot")).every(route => route.includes("includeExecutionObservations=active")));
});

test("a late initial window result cannot replace a full snapshot or a later client choice", async () => {
  const initial = deferred(), full = deferred();
  const f = fixture({ initialSnapshot: () => initial.promise, snapshot: () => full.promise });
  Object.assign(f.state, { view: "terminals", client: "desktop" });
  const loading = f.bootstrap(); await tick();
  f.selectClient("codex");
  full.resolve({ tasks: [{ id: "newer" }], executionObservationsIncluded: true }); await tick();
  assert.equal(await loading, true, "an optional slow initial read cannot hold the completed refresh");
  initial.resolve({ tasks: [{ id: "older" }], executionObservationsIncluded: false });
  await tick();
  assert.equal(f.state.client, "codex"); assert.equal(f.state.data.tasks[0].id, "newer");
});

test("an initial projection failure falls back to full data and a full failure stays visible", async () => {
  for (const failInitial of [true, false]) {
    const initial = deferred(), full = deferred();
    const f = fixture({ initialSnapshot: async () => { await initial.promise; if (failInitial) throw new Error("early read failed");
      return { tasks: [{ id: "known" }], executionObservationsIncluded: false }; },
    snapshot: async () => { await full.promise; if (!failInitial) throw new Error("full read failed");
      return { tasks: [{ id: "complete" }], executionObservationsIncluded: true }; } });
    Object.assign(f.state, { view: "terminals", client: "desktop" });
    const loading = f.bootstrap(); initial.resolve(); await tick(); full.resolve();
    assert.equal(await loading, failInitial);
    assert.equal(f.state.connectionFailed, !failInitial);
    assert.equal(f.state.data.executionObservationsIncluded, failInitial);
    assert.equal(f.state.data.tasks[0].id, failInitial ? "complete" : "known");
  }
});

test("failed first Desktop work read still loads CLI data and invalidates failed approval data", async () => {
  const work = deferred(); let listings = 0;
  const f = fixture({ snapshot: async () => { await work.promise; throw new Error("work unavailable"); },
    terminals: async () => { listings++; throw new Error("CLI unavailable"); } });
  Object.assign(f.state, { view: "terminals", client: "desktop" });
  const loading = f.bootstrap(); work.resolve();
  assert.equal(await loading, false);
  await tick();
  assert.equal(listings, 3, "global activity was still asked for");
  assert.deepEqual(f.reads(), []);
  assert.equal(f.approvalLists.at(-1), null);
  assert.equal(f.count("status"), "…", "an unread Desktop scope is unknown, not empty");
});

test("explicit view and client choices can load CLI data while the initial Desktop snapshot is pending", async () => {
  for (const [action, shown] of [["view", []], ["all", ["claude", "codex", "antigravity"]], ["codex", ["codex"]], ["claude", ["claude"]], ["antigravity", ["antigravity"]]]) {
    const work = deferred(), cli = deferred();
    const f = fixture({ snapshot: () => work.promise, terminals: () => cli.promise });
    Object.assign(f.state, { view: "terminals", client: "desktop" });
    const loading = f.bootstrap();
    await tick();
    assert.deepEqual(f.reads(), []);
    if (action === "view") { f.setView("tasks"); f.setView("terminals"); }
    else f.selectClient(action);
    await tick();
    assert.deepEqual(f.reads(), shown, action);
    work.resolve({ tasks: [] });
    await tick();
    assert.deepEqual(f.reads(), shown, "the delayed refresh shares the CLI requests already in flight");
    const selectedRefresh = f.state.loading;
    cli.resolve({ terminals: [] });
    assert.equal(await loading, true);
    if (selectedRefresh) assert.equal(await selectedRefresh, true);
    await tick();
    assert.deepEqual(f.reads(), shown, "only the chosen native scope was read");
  }
});

test("failed initial requests preserve unknown counts and a confirmed empty refresh shows zero", async () => {
  let fail = true;
  const f = fixture({
    snapshot: async () => { if (fail) throw new Error("offline"); return { tasks: [] }; },
    terminals: async () => { if (fail) throw new Error("offline"); return { project: "fixture", terminals: [] }; },
  });
  f.state.view = "terminals";
  f.setView("terminals", { deferCli: true });
  assert.equal(await f.refresh(), false);
  assert.equal(f.approvalLists.at(-1), null, "a failed list must invalidate pending approval controls");
  assert.equal(f.count("status"), "…");
  f.setFilters({ client: "claude" });
  assert.equal(f.count("status"), "…", "a list that could not be read is unknown, not zero");
  assert.equal(f.$("#terminal-cards .terminal-empty").hidden, true, "and the list never says it has no windows");
  assert.equal(f.$("#terminal-error").textContent, "Claude Code: windows could not be read (offline).");
  fail = false;
  assert.equal(await f.refresh(), true);
  assert.equal(f.count("status"), "0");
  assert.equal(f.$("#terminal-cards .terminal-empty").hidden, false);
  assert.equal(f.$("#terminal-cards .terminal-empty").textContent, "No windows yet.");
  assert.equal(f.$("#terminal-error").textContent, "");
  f.setFilters({ client: "all" });
  await f.refresh();
  assert.equal(f.count("status"), "0");
});

test("client switches reuse fresh lists and keep older rows visible while their own fresh lookup restores action evidence", async () => {
  let pending = null;
  const f = fixture({ terminals: async client => {
    if (client === "claude" && pending) await pending.promise;
    return { terminals: [{ id: client + "-one", agentId: client + "-agent", project: "fixture", agentType: client, observation: { state: "running" } }] };
  } });
  f.setView("terminals"); await f.refresh(); await tick();
  const count = f.reads().length;
  f.selectClient("codex"); f.selectClient("claude"); f.setView("tasks"); f.setView("terminals"); await tick();
  assert.equal(f.reads().length, count, "fresh view and client changes share the lists already read");
  f.selectClient("codex"); f.agePortion("claude"); pending = deferred(); f.selectClient("claude"); await tick();
  assert.equal(f.cards.get("claude-one").node.hidden, false, "refresh does not blank the selected client's confirmed rows");
  assert.equal(f.approvalLists.at(-1).some(row => row.agentType === "claude"), true, "independent activity supplies current evidence while native settings reload");
  assert.equal(f.reads().length, count + 1);
  pending.resolve(); await tick(); await tick();
  assert.ok(f.approvalLists.at(-1).some(row => row.agentType === "claude"), "success restores current action evidence before announcing the list");
  assert.equal(f.reads().length, count + 1, "unrelated fresh clients are not read again");
});

test("CLI counts update despite a workbench failure and without resetting confirmed counts on later failure", async () => {
  let fail = false, count = 2;
  const f = fixture({ snapshot: async () => { throw new Error("workbench unavailable"); },
    terminals: async () => {
      if (fail) throw new Error("CLI unavailable");
      return { project: "fixture", terminals: Array.from({ length: count }, (_, index) => ({ id: `cli-${index}`, agentType: "claude" })) };
    } });
  // The Claude scope: no Desktop chats to wait for while the snapshot fails.
  Object.assign(f.state, { view: "terminals", client: "claude" });
  f.setView("terminals", { deferCli: true });
  f.setFilters({ client: "claude" });
  await f.refresh();
  await tick();
  assert.equal(f.count("status"), "2");
  count = 1;
  await f.refreshCli();
  assert.equal(f.count("status"), "1");
  fail = true;
  assert.equal(await f.refreshCli(), false);
  assert.equal(f.count("status"), "1", "a failed refresh keeps the confirmed list and its count");
  assert.match(f.$("#terminal-error").textContent, /^Claude Code: refresh failed \(CLI unavailable\)\. Showing the list read at \d{4}-/);
  assert.equal(f.approvalLists.at(-1), null, "but the old list no longer backs approvals or work links");
});

test("counts wait for saved archive state and update when it arrives even for an empty CLI list", async () => {
  const pending = deferred();
  const f = fixture({ snapshot: async () => ({ tasks: [{ id: "work-1" }] }), panelLoad: () => pending.promise });
  f.state.view = "terminals";
  f.setView("terminals", { deferCli: true });
  const loading = f.refresh();
  await tick();
  assert.equal(f.count("status"), "…");
  pending.resolve(true);
  await loading;
  assert.equal(f.count("status"), "0");
});

test("an open task refreshes without waiting for unrelated CLI lists or the update checker", async () => {
  const cli = deferred(), updates = deferred(), selected = deferred(), reads = [];
  const f = fixture({ terminals: () => cli.promise, updates: () => updates.promise,
    readDetail: async id => { reads.push(id); return selected.promise; } });
  Object.assign(f.state, { data: { tasks: [], project: "fixture" }, detailOpen: true,
    detail: { id: "open-task", entity: "task", project: "fixture" } });
  const loading = f.refresh();
  await tick(); assert.deepEqual(reads, ["open-task"]);
  selected.resolve({ id: "open-task", revision: 2 });
  await tick(); assert.equal(f.state.detail.revision, 2);
  assert.equal(f.state.loading, null, "background activity does not hold a ready record page");
  assert.equal(f.state.refreshScope, null, "settled refresh promises no longer retain old projections");
  f.state.detailRequest++; f.state.detail = { id: "new-selection" };
  cli.resolve({ terminals: [] }); updates.resolve(true); await loading;
  assert.deepEqual(reads, ["open-task"], "settling the global refresh never duplicates a newly selected task read");
  assert.equal(f.state.detail.id, "new-selection");
});

test("a late successful snapshot never hides the current detail's read failure", async () => {
  const catalog = deferred();
  let fail = true;
  const f = fixture({ snapshot: () => catalog.promise, readDetail: async id => { if (fail) throw new Error("unavailable"); return { id, revision: 2 }; } });
  Object.assign(f.state, { view: "terminals", data: { tasks: [], project: "fixture" }, detailOpen: true,
    detail: { id: "open-task", entity: "task", project: "fixture" } });
  const loading = f.refresh();
  await tick(); assert.equal(f.state.error, "unavailable");
  catalog.resolve({ tasks: [], packetsIncluded: false });
  assert.equal(await loading, false);
  assert.equal(f.state.error, "unavailable");
  assert.equal(f.state.detail.id, "open-task");
  assert.ok(f.requests.filter(path => path.includes("snapshot")).every(path => path.includes("includePackets=false")),
    "an open detail never pulls all projects' reports or long task text");
  fail = false;
  assert.equal(await f.refresh(), true);
  assert.equal(f.state.error, null);
  assert.equal(f.state.detail.revision, 2);
});

test("opening an exact CLI uses its fresh scope without waiting for unrelated channels or clients", async () => {
  let channelReads = 0;
  const f = fixture({ channels: async () => { channelReads++; return true; },
    terminals: async client => { assert.equal(client, "codex"); return { project: "fixture", terminals: [
      { id: "wanted", project: "fixture", agentId: "worker", agentType: "codex", observation: { state: "running" } },
    ] }; } });
  assert.equal(await f.showAgentTerminal("worker", "fixture", { client: "codex" }), true);
  assert.equal(f.state.openedWindow, "wanted");
  assert.deepEqual(f.reads(), ["codex"]);
  assert.equal(channelReads, 0);
  assert.equal(await f.showAgentTerminal("worker", "fixture", { client: "codex" }), true);
  assert.deepEqual(f.reads(), ["codex"], "a fresh scoped list is reused");
  f.agePortion("codex");
  assert.equal(await f.showAgentTerminal("worker", "fixture", { client: "codex" }), true);
  assert.deepEqual(f.reads(), ["codex", "codex"]);
});

test("late CLI data updates task links and a failed listing cannot retain their controls", () => {
  const f = fixture();
  f.state.data = { project: "fixture", tasks: [] };
  f.state.detailOpen = true; f.state.detail = { id: "task" };
  const item = { project: "fixture", assignedAgentId: "worker" };
  assert.equal(f.taskWindow(item), undefined);
  const elsewhere = { id: "other", project: "elsewhere", agentId: "worker" };
  const own = { id: "ours", project: "fixture", agentId: "worker", canOpen: true };
  f.terminalsChanged([elsewhere, own]);
  assert.equal(f.taskWindow(item), own);
  assert.equal(f.renders.list, 1); assert.equal(f.renders.detail, 1);
  f.terminalsChanged(null);
  assert.equal(f.taskWindow(item), undefined);
  assert.equal(f.approvalLists.at(-1), null);
  assert.equal(f.renders.list, 2); assert.equal(f.renders.detail, 2);
});

test("window fleet counts use observed states while filters preserve archive and unconfirmed-request boundaries", async () => {
  const f = fixture({ terminals: async () => ({ project: "fixture", terminals: [
    { id: "running-claude", agentType: "claude", observation: { state: "running" } },
    { id: "attention-codex", agentType: "codex", cwd: "D:/Target-Directory", observation: { state: "running" },
      activity: { phase: "needs_input", updatedAt: new Date().toISOString() } },
    { id: "exited-codex", agentType: "codex", observation: { state: "exited" } },
    { id: "archived-claude", agentType: "claude", observation: { state: "exited" }, session: { state: "archived" } },
    { id: "background-codex", agentType: "codex", kind: "background", observation: { state: "exited" } },
  ] }) });
  const control = (kind, key) => f.filterControls.find(value => value.kind === kind && value.key === key);
  const shown = () => [...f.cards.values()].filter(card => !card.node.hidden).map(card => card.record.id);
  f.setView("terminals");
  f.countCli();
  assert.equal(control("status", "running").count.textContent, "…", "fleet counts also wait for the initial reads");
  assert.equal(await f.refresh(), true);
  assert.deepEqual(["all", "running", "attention", "exited", "archived"].map(key => control("status", key).count.textContent), ["4", "2", "1", "2", "1"]);
  assert.deepEqual(["all", "claude", "codex", "background"].map(key => control("client", key).count.textContent), ["4", "1", "2", "1"]);
  f.setFilters({ status: "running" });
  assert.deepEqual(shown(), ["running-claude", "attention-codex"]);
  assert.equal(control("status", "running").button.getAttribute("aria-pressed"), "true");
  assert.equal(control("status", "all").count.textContent, "4", "counts are independent of a list filter");
  f.setFilters({ client: "codex" });
  assert.equal(f.setQuery("target-directory"), true);
  assert.deepEqual(shown(), ["attention-codex"]);
  f.setQuery("does not match");
  assert.deepEqual(shown(), []);
  f.setQuery("");
  f.setFilters({ status: "archived", client: "all" });
  assert.deepEqual(shown(), ["archived-claude"], "explicit Archived finds rows without enabling Show archived");
  f.setFilters({ status: "all" });
  assert.equal(shown().length, 4);
  f.$("#terminal-show-archived").checked = true;
  f.setFilters();
  assert.equal(shown().length, 5);
  f.cards.get("exited-codex").sessionAction.request = { requestId: "original-request", action: "archive" };
  f.setFilters({ status: "running", client: "codex" });
  assert.deepEqual(shown(), ["attention-codex", "exited-codex"], "an unresolved original request keeps its recovery row in its scope");
  f.setFilters({ client: "claude" });
  assert.deepEqual(shown(), ["running-claude"], "another client's scope does not list it");
  assert.equal(f.cards.get("exited-codex").sessionAction.request.requestId, "original-request", "and does not drop it");
  f.cards.get("exited-codex").sessionAction.request = null;
  f.setFilters({ client: "codex" });
  assert.deepEqual(shown(), ["attention-codex"]);
});

test("recorded approvals remain in attention until a later CLI observation replaces them", async () => {
  const terminals = ["pending", "decided", "consumed"].map(state => ({ id: state, agentType: "codex",
    observation: { state: "running" }, activity: { phase: "needs_input", event: "PermissionRequest",
      updatedAt: new Date().toISOString(), approval: { state } } }));
  const f = fixture({ terminals: async () => ({ project: "fixture", terminals }) });
  f.setView("terminals");
  await f.refresh();
  f.setFilters({ status: "attention" });
  const shown = () => [...f.cards.values()].filter(card => !card.node.hidden).map(card => card.record.id);
  assert.deepEqual(shown(), ["pending", "decided", "consumed"]);
  terminals[2].activity = { phase: "working", event: "PostToolUse", updatedAt: new Date().toISOString() };
  await f.refreshCli();
  assert.deepEqual(shown(), ["pending", "decided"]);
});

test("Desktop chats join the one window list: scope, filters, search, counts and the recent cut apply to them as to windows", async () => {
  const minute = index => new Date(Date.UTC(2026, 10, 6, 10, 0) - index * 60000).toISOString();
  // Ten Claude and ten Codex windows and six Desktop chats, used in turn.
  const claude = Array.from({ length: 10 }, (_, i) => ({ id: `claude-${i}`, agentType: "claude", lastUsedAt: minute(i * 4), observation: { state: "exited" } }));
  const codex = Array.from({ length: 10 }, (_, i) => ({ id: `codex-${i}`, agentType: "codex", lastUsedAt: minute(i * 4 + 2), observation: { state: "exited" } }));
  const f = fixture({ terminals: async () => ({ project: "fixture", terminals: [...claude, ...codex] }) });
  f.setView("terminals");
  f.pageDesktop(Array.from({ length: 6 }, (_, i) => f.desktopRow(`chat-${i}`, minute(i * 4 + 1),
    { text: `chat ${i}`, archived: i === 5, status: i === 0 ? "running" : "idle" })));
  assert.equal(await f.refresh(), true);
  // Copied out of the page's realm so the keys compare as plain values.
  const shown = () => Array.from(f.order().filter(entry => !entry.node.hidden), entry => entry.key);
  // All clients: one order by real use and one cut of 20; the archived chat stays out.
  assert.deepEqual(shown(), ["claude-0", "chat-0", "codex-0", "claude-1", "chat-1", "codex-1", "claude-2", "chat-2", "codex-2",
    "claude-3", "chat-3", "codex-3", "claude-4", "chat-4", "codex-4", "claude-5", "codex-5", "claude-6", "codex-6", "claude-7"]);
  assert.deepEqual([f.count("status"), f.count("status", "running"), f.count("status", "archived")], ["25", "1", "1"]);
  assert.equal(f.$("#result-count").textContent, "20 windows");
  assert.equal(f.$("#terminal-more").hidden, false, "older rows are one explicit step away");
  f.setFilters({ client: "desktop" });
  assert.deepEqual(shown(), ["chat-0", "chat-1", "chat-2", "chat-3", "chat-4"]);
  assert.deepEqual([f.count("status"), f.count("status", "exited")], ["5", "0"]);
  f.setFilters({ status: "archived" });
  assert.deepEqual(shown(), ["chat-5"]);
  f.setFilters({ status: "exited", client: "all" });
  assert.ok(shown().every(key => !key.startsWith("chat-")), "a Desktop chat never counts as exited");
  f.setFilters({ status: "all", client: "claude" });
  assert.deepEqual(shown(), claude.map(item => item.id));
  f.setFilters({ client: "all" });
  f.setQuery("chat 3");
  assert.deepEqual(shown(), ["chat-3"]);
  f.setQuery("");
  f.$("#terminal-more").listeners.click();
  assert.equal(shown().length, 25);
});

test("batch archive handles the chosen rows one at a time, sends one request per chat and keeps each row's result", async () => {
  const f = fixture();
  f.state.view = "terminals";
  const runs = [], outcome = { a: { ok: true }, c: { ok: false, message: "Not saved. Refresh and try again." }, d: { ok: false, uncertain: true } };
  const row = (key, thread, at) => f.desktopRow(key, at, { batch: () => ({ restore: false, title: key, dedupe: `desktop-thread:${thread}`,
    run: async () => { runs.push(key); return outcome[key]; } }) });
  f.pageDesktop([row("a", "t1", "2026-11-06T10:04:00Z"), row("b", "t1", "2026-11-06T10:03:00Z"),
    row("c", "t2", "2026-11-06T10:02:00Z"), row("d", "t3", "2026-11-06T10:01:00Z")]);
  await f.refresh();
  f.setFilters({ client: "desktop" });
  f.batch.set(true);
  f.$("#terminal-batch-all").listeners.change({ target: { checked: true } });
  assert.deepEqual([...f.batch.state.selected.keys()], ["a", "b", "c", "d"], "select all takes the rows shown in this scope");
  assert.equal(f.$("#terminal-batch-archive").textContent, "Archive 4");
  await f.batch.run(false);
  assert.deepEqual(runs, ["a", "c", "d"], "a second row of the same chat is not sent again");
  const lines = f.$("#terminal-batch-results").options.map(line => [line.className, ...line.children.map(part => part.textContent)]);
  assert.deepEqual(lines, [
    ["batch-ok", "a", "Archived"],
    ["batch-ok", "b", "Archived Same chat as an earlier row; not sent again."],
    ["batch-failed", "c", "Not saved. Refresh and try again."],
    ["batch-uncertain", "d", "Unconfirmed: refresh to check before trying again."]]);
  assert.equal(f.$("#terminal-batch-summary").textContent, "Done 2/4; some were not completed.");
  assert.deepEqual([...f.batch.state.selected.keys()], ["c", "d"], "rows not done stay chosen");
});

test("only the matching confirmed archive receipt settles an uncertain Desktop action", async () => {
  const first = deferred();
  let snapshots = 0;
  const lock = { project: "fixture", agentId: "before", threadId: "thread", expectedRevision: 2, requestId: "original", archived: true };
  let binding = { project: "fixture", agentId: "before", threadId: "thread", revision: 3, archived: true,
    archiveReceipt: { requestId: "another", state: "confirmed" } };
  const f = fixture({ snapshot: () => ++snapshots === 1 ? first.promise : Promise.resolve({ tasks: [], desktopWake: [binding] }) });
  f.state.desktopArchive.set("fixture:before", { uncertain: true, at: Date.now() - 1000, lock });
  f.state.desktopArchive.set("fixture:pending", { pending: true, action: "archive" });
  const loading = f.refresh();
  first.resolve({ tasks: [] });
  await loading;
  assert.equal(f.state.desktopArchive.has("fixture:before"), true, "a snapshot without the target does not confirm it");
  await f.refresh();
  assert.equal(f.state.desktopArchive.has("fixture:before"), true, "a different receipt does not confirm it");
  binding.archiveReceipt = { requestId: "original", state: "pending" };
  await f.refresh();
  assert.equal(f.state.desktopArchive.has("fixture:before"), true, "a pending receipt does not confirm it");
  binding.archiveReceipt.state = "confirmed";
  binding.threadId = "another-thread";
  await f.refresh();
  assert.equal(f.state.desktopArchive.has("fixture:before"), true, "a changed target does not confirm it");
  binding.threadId = "thread";
  await f.refresh();
  assert.deepEqual([...f.state.desktopArchive.keys()], ["fixture:pending"], "a request in flight is never settled by a snapshot");
});

test("older Desktop rows are not rendered until their scope or Show more needs them", async () => {
  const f = fixture();
  const rendered = new Set();
  f.state.view = "terminals";
  f.pageDesktop(Array.from({ length: 80 }, (_, i) => ({ key: `desktop-${i}`, project: "fixture", usedAt: new Date(10000000 - i * 1000).toISOString(),
    text: `chat ${i}`, status: "idle", render: () => { rendered.add(i); return f.element(); } })));
  await f.refresh();
  assert.equal(rendered.size, 20, "only the most recent 20 require DOM");
  f.$("#terminal-more").listeners.click();
  assert.equal(rendered.size, 70, "the next 50 are rendered on demand");
  f.setQuery("chat 79");
  assert.equal(rendered.has(79), true, "search can materialize an old matching row");
});
