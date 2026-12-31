import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { planConversationOperation, checkedConversationResult, readSavedConversationOperation } from "../web/conversation-state.js";

const row = (id, state = "saved", canManage = true) => ({
  key: id.repeat(64), sessionId: `session-${id}`, title: `Conversation ${id}`, state, canManage,
  target: { key: id.repeat(64), sessionId: `session-${id}`, version: "reviewed-version", project: "sample", terminalId: "window", expectedRevision: 3 },
});
const response = (plan, states) => ({ requestId: plan.input.requestId, action: plan.input.action,
  items: plan.input.targets.map((target, i) => ({ key: target.key, sessionId: target.sessionId, state: states[i] })) });

test("fixed selection snapshots versions, window revisions and labels before later list changes", () => {
  const a = row("a"), b = row("b");
  const plan = planConversationOperation([a, b], "delete", "selection-1");
  a.target.version = "new-version"; a.target.expectedRevision = 9; a.title = "Changed title";
  assert.equal(plan.input.targets[0].version, "reviewed-version");
  assert.equal(plan.input.targets[0].expectedRevision, 3);
  assert.equal(plan.labels[0].title, "Conversation a");
  assert.equal(plan.input.confirmation, "DELETE_CONVERSATIONS");
  assert.equal(plan.input.targets.length, 2);
});

test("selection excludes external or blocked rows and already satisfied state changes", () => {
  const a = row("a"), b = row("b", "archived"), c = row("c", "saved", false);
  assert.deepEqual(planConversationOperation([a, b, c], "archive", "selection-2").labels.map(x => x.key), [a.key]);
  assert.deepEqual(planConversationOperation([a, b, c], "restore", "selection-3").labels.map(x => x.key), [b.key]);
  assert.throws(() => planConversationOperation([c], "delete", "none"));
  assert.throws(() => planConversationOperation([a, a], "delete", "duplicate"));
  assert.throws(() => planConversationOperation(Array.from({ length: 51 }, (_, i) => row(i.toString(16))), "delete", "too-many"));
});

test("receipt identity and item set are checked before any response counts are trusted", () => {
  const plan = planConversationOperation([row("a"), row("b")], "delete", "reviewed-request");
  const valid = response(plan, ["completed", "failed"]);
  const checked = checkedConversationResult(plan, { ...valid, done: 2, state: "completed" });
  assert.equal(checked.state, "partial"); assert.equal(checked.done, 1);
  for (const changed of [
    { ...valid, requestId: "other" }, { ...valid, action: "archive" }, { ...valid, items: valid.items.slice(1) },
    { ...valid, items: [valid.items[0], valid.items[0]] },
    { ...valid, items: [{ ...valid.items[0], sessionId: "different" }, valid.items[1]] },
    { ...valid, items: [{ ...valid.items[0], state: "invented" }, valid.items[1]] },
  ]) assert.equal(checkedConversationResult(plan, changed), null);
});

test("unresolved, failed and completed batches remain distinct", () => {
  const plan = planConversationOperation([row("a"), row("b")], "delete", "pending-request");
  for (const state of ["pending", "prepared", "uncertain"]) {
    const checked = checkedConversationResult(plan, response(plan, ["completed", state]));
    assert.equal(checked.state, "unconfirmed"); assert.equal(checked.done, 1);
  }
  assert.equal(checkedConversationResult(plan, response(plan, ["failed", "failed"])).state, "failed");
  assert.equal(checkedConversationResult(plan, response(plan, ["completed", "completed"])).state, "completed");
});

test("browser reload restores the exact original request and rejects incomplete stored selections", () => {
  const plan = planConversationOperation([row("a"), row("b")], "delete", "saved-request");
  assert.deepEqual(readSavedConversationOperation(JSON.stringify(plan)), plan);
  const invalid = mutate => { const copy = structuredClone(plan); mutate(copy); assert.equal(readSavedConversationOperation(JSON.stringify(copy)), null); };
  invalid(p => delete p.input.confirmation);
  invalid(p => { p.input.targets[1] = p.input.targets[0]; });
  invalid(p => { p.labels[1] = p.labels[0]; });
  invalid(p => { p.input.targets[0].expectedRevision = 0; });
  invalid(p => { delete p.input.targets[0].project; });
  invalid(p => { p.labels[0].sessionId = "not-the-selected-session"; });
  assert.equal(readSavedConversationOperation("{invalid"), null);
});

// A small DOM model exercises the real event handlers, including the browser's
// focus loss when the focused node is removed. No CLI or local history is used.
const uiSource = (await readFile(new URL("../web/conversations.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
const settle = () => new Promise(resolve => setImmediate(resolve));
test("client changes discard late history responses and Desktop explains the unsupported source", async () => {
  const requests = [];
  const fixture = await uiFixture({ readConversations: input => new Promise(resolve => requests.push({ input, resolve })) },
    { externalClient: true }, { initialLoad: false });
  fixture.ui.setClient("claude"); fixture.ui.setView("conversations");
  assert.equal(requests[0].input.client, "claude");
  fixture.ui.setClient("codex");
  assert.equal(requests[1].input.client, "codex");
  const result = title => ({ sessions: [{ ...row(title[0]), title, windows: [], updatedAt: "2026-11-06T00:00:00Z" }], total: 1, totalAvailable: 1 });
  requests[1].resolve(result("Codex result")); await settle();
  requests[0].resolve(result("Late Claude result")); await settle();
  const titles = () => fixture.container.descendants.filter(n => n.dataset.action === "preview").map(n => n.textContent);
  assert.deepEqual(titles(), ["Codex result"]);
  fixture.ui.setClient("desktop"); await settle();
  assert.equal(requests.length, 2); assert.deepEqual(titles(), []);
  assert.ok(fixture.container.descendants.some(n => /Desktop chat history is not connected/.test(n.textContent ?? "")));
  fixture.ui.setClient("claude");
  assert.equal(requests[2].input.client, "claude");
  requests[2].resolve(result("Claude again")); await settle();
  assert.deepEqual(titles(), ["Claude again"]);
});

test("a pending batch keeps its fixed identity when a client switch is refused", async () => {
  const plan = planConversationOperation([row("a")], "delete", "original-batch");
  const fixture = await uiFixture({}, { externalClient: true }, { initialLoad: false, savedOperation: plan });
  assert.equal(fixture.ui.setClient("codex"), false);
  assert.deepEqual(JSON.parse(fixture.storage.get("cli-link-conversation-operation-v1")), plan);
});

test("a submitted search supersedes a pending read without waiting for auto-refresh", async () => {
  const requests = [];
  const fixture = await uiFixture({ readConversations: input => new Promise((resolve, reject) => requests.push({ input, resolve, reject })) },
    { externalSearch: true, externalClient: true }, { initialLoad: false });
  assert.equal(fixture.ui.setQuery("older"), true);
  assert.equal(fixture.ui.setQuery("  newer  "), true);
  assert.deepEqual(requests.map(request => request.input.query), ["older", "newer"]);
  assert.equal(fixture.ui.setQuery("newer"), true);
  assert.equal(requests.length, 2, "the same pending search shares its read");
  const result = title => ({ sessions: [{ ...row(title[0]), title, windows: [], updatedAt: "2026-11-07T00:00:00Z" }], total: 1, totalAvailable: 1 });
  requests[1].resolve(result("b-newer")); await settle();
  requests[0].resolve(result("a-older")); await settle();
  const titles = () => fixture.container.descendants.filter(element => element.dataset.action === "preview").map(element => element.textContent);
  assert.deepEqual(titles(), ["b-newer"]);
  assert.equal(fixture.ui.getQuery(), "newer");
  fixture.ui.setQuery("pending again");
  fixture.ui.setQuery("");
  assert.equal(requests.at(-1).input.query, "");
  requests.at(-1).resolve(result("c-unfiltered")); await settle();
  requests[2].reject(new Error("superseded read failed")); await settle();
  assert.deepEqual(titles(), ["c-unfiltered"]);
  assert.equal(fixture.container.querySelector('[data-action="archive"]').disabled, false);
});

test("Enter searches older saved conversations in the current CLI scope and opens their exact window", async () => {
  const app = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
  const searchCode = app.slice(app.indexOf("function searchCurrentView("), app.indexOf('$("#global-search-form").addEventListener'));
  const historyCode = app.slice(app.indexOf("  onHistory: open => {"), app.indexOf("  onVisibleWindows:"));
  for (const client of ["claude", "codex", "all"]) {
    const requests = [], opened = [];
    const fixture = await uiFixture({ readConversations: input => new Promise(resolve => requests.push({ input, resolve })) },
      { externalSearch: true, externalClient: true, initialClient: client, openWindow: window => opened.push(window) }, { initialLoad: false });
    const search = { value: "older-title" };
    let windowQuery = "", context;
    const cliControls = { getQuery: () => windowQuery, setQuery: value => { windowQuery = value; },
      openHistory: () => context.openOlder(true) };
    context = vm.createContext({ state: { view: "terminals", client }, cliControls, conversations: fixture.ui,
      $: () => search, renderHome() {}, renderList() {} });
    vm.runInContext(`let historyShown = false, historyQuery = null;
      ${searchCode}
      globalThis.openOlder = ({ ${historyCode} }).onHistory;
      globalThis.search = searchCurrentView;`, context);
    context.search();
    assert.equal(requests.length, 0, "typing does not scan old history");
    context.search({ submit: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].input.query, "older-title");
    assert.equal(requests[0].input.client, client);
    assert.equal(requests[0].input.offset, 0);
    const window = { id: "older-window", agentId: "older-agent", project: "older-project", agentType: client === "all" ? "claude" : client,
      title: "Older window", current: true, state: "exited" };
    requests[0].resolve({ sessions: [{ ...row("a"), title: "older-title", agentType: window.agentType, windows: [window], updatedAt: "2026-10-01T00:00:00Z" }],
      total: 1, totalAvailable: 1, nextOffset: null });
    await settle();
    assert.equal(fixture.container.hidden, false);
    fixture.container.querySelector('[data-action="window"]').fire("click");
    assert.deepEqual(opened, [window]);
    context.openOlder(false);
    context.state.client = "desktop"; fixture.ui.setClient("desktop");
    context.search({ submit: true });
    assert.equal(requests.length, 1, "Desktop does not route to the unsupported CLI history source");
    assert.equal(fixture.container.hidden, true);
  }
});

test("history deduplication clears newly hidden checkboxes but preserves an already submitted batch", async () => {
  let listed = false, finish;
  const sent = [];
  const fixture = await uiFixture({ manageConversations: input => {
    sent.push(structuredClone(input));
    return new Promise(resolve => { finish = () => resolve(response({ input }, ["completed"])); });
  } }, { exclude: () => listed });
  const archive = () => fixture.container.querySelector('[data-action="archive-selected"]');
  fixture.container.querySelector('[data-action="select-page"]').fire("click");
  assert.equal(archive().disabled, false);
  listed = true; fixture.ui.paint();
  assert.equal(fixture.container.querySelector('[data-action="preview"]'), null);
  assert.equal(archive().disabled, true);
  archive().fire("click");
  assert.equal(sent.length, 0, "a hidden checkbox cannot start a new batch");
  listed = false; fixture.ui.paint();
  fixture.container.querySelector('[data-action="select-page"]').fire("click");
  archive().fire("click");
  const original = structuredClone(sent[0]);
  listed = true; fixture.ui.paint();
  assert.deepEqual(JSON.parse(fixture.storage.get("cli-link-conversation-operation-v1")).input, original,
    "visibility changes cannot alter the persisted original request");
  finish(); await settle();
  assert.equal(sent.length, 1);
  assert.equal(fixture.storage.size, 0);
});

test("native history changes discard a pre-change read before a deleted window can reappear below", async () => {
  const requests = [];
  let listed = true;
  const value = title => ({ sessions: title ? [{ ...row("a"), title, agentType: "codex", windows: [], updatedAt: "2026-11-10T00:00:00Z" }] : [], total: title ? 1 : 0, totalAvailable: title ? 1 : 0, nextOffset: null });
  const fixture = await uiFixture({ readConversations: input => new Promise(resolve => requests.push({ input, resolve })) },
    { initialClient: "codex", exclude: () => listed }, { initialLoad: false });
  fixture.ui.setView("conversations");
  requests[0].resolve(value("Original window")); await settle();
  const earlier = fixture.ui.refresh();
  fixture.ui.invalidate("codex"); listed = false; fixture.ui.paint();
  assert.equal(fixture.container.querySelector('[data-action="preview"]'), null, "a stale hidden row must not reappear when its window leaves");
  requests[2].resolve(value(null)); await settle();
  requests[1].resolve(value("Deleted window")); await earlier;
  assert.equal(fixture.container.querySelector('[data-action="preview"]'), null, "the late pre-delete read cannot restore it");
  assert.equal(requests.length, 3);
});

test("history invalidation stays lazy and only affects the current client scope", async () => {
  let reads = 0;
  const fixture = await uiFixture({ readConversations: async () => {
    reads++; return { sessions: [], total: 0, totalAvailable: 0, nextOffset: null };
  } }, { initialClient: "claude" }, { initialLoad: false });
  fixture.ui.invalidate("claude"); await settle();
  assert.equal(reads, 0);
  fixture.ui.setView("conversations"); await settle();
  fixture.ui.invalidate("codex"); await settle();
  assert.equal(reads, 1);
  fixture.ui.invalidate("claude"); await settle();
  assert.equal(reads, 2);
  fixture.ui.setView("none"); fixture.ui.invalidate("claude"); await settle();
  assert.equal(reads, 2);
  fixture.ui.setView("conversations"); await settle();
  assert.equal(reads, 3);
});

test("a concurrent history change preserves an uncertain batch and reloads without resending", async () => {
  let fail, reads = 0;
  const sent = [];
  const fixture = await uiFixture({
    readConversations: async () => {
      reads++; return { sessions: [{ ...row("a"), windows: [], updatedAt: "2026-11-10T00:00:00Z" }], total: 1, totalAvailable: 1 };
    },
    manageConversations: input => { sent.push(structuredClone(input)); return new Promise((_, reject) => { fail = reject; }); },
  });
  fixture.ui.setView("conversations"); await settle();
  fixture.container.querySelector('[data-action="archive"]').fire("click");
  const original = fixture.storage.get("cli-link-conversation-operation-v1");
  fixture.ui.invalidate("claude");
  assert.equal(fixture.storage.get("cli-link-conversation-operation-v1"), original);
  fail(new TypeError("Failed to fetch")); await settle();
  assert.equal(sent.length, 1);
  assert.equal(reads, 3, "the pending read-only refresh runs after the busy operation settles");
  assert.equal(fixture.storage.get("cli-link-conversation-operation-v1"), original);
  assert.equal(fixture.container.querySelector('[data-action="retry-operation"]').disabled, false);
});

async function uiFixture(api = {}, options = {}, { initialLoad = true, savedOperation = null, storageFaults = {} } = {}) {
  const document = {};
  const matches = (element, selector) => {
    const match = /^\[data-([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    return match && (match[2] === undefined ? match[1] in element.dataset : element.dataset[match[1]] === match[2]);
  };
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.listeners = new Map(); this.scrollTop = 0; }
    get descendants() { return this.children.flatMap(child => [child, ...child.descendants]); }
    get elements() { return this.descendants.filter(child => ["input", "select", "button"].includes(child.tagName)); }
    get options() { return this.children; }
    append(...children) {
      for (const child of children) { child.parentElement = this; this.children.push(child); }
      if (this.tagName === "select" && this.value === undefined) this.value = this.children[0]?.value;
    }
    replaceChildren(...children) {
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      for (const child of this.children) child.parentElement = null;
      this.children = []; this.append(...children);
    }
    contains(child) { return child === this || this.children.some(entry => entry.contains(child)); }
    closest(selector) { return matches(this, selector) ? this : this.parentElement?.closest(selector); }
    querySelector(selector) {
      const parts = selector.split(" ");
      return this.descendants.find(child => matches(child, parts.at(-1)) &&
        (parts.length === 1 || child.parentElement?.closest(parts[0]))) ?? null;
    }
    setAttribute(name, value) { this[name] = value; }
    addEventListener(type, run) { const handlers = this.listeners.get(type) ?? []; handlers.push(run); this.listeners.set(type, handlers); }
    fire(type) { if (!this.disabled) for (const run of this.listeners.get(type) ?? []) run({ target: this, preventDefault() {} }); }
    focus() { if (!this.disabled) document.activeElement = this; }
    showModal() { this.open = true; this.descendants.find(child => child.tagName === "button")?.focus(); }
    close() { this.open = false; document.activeElement = document.body; this.fire("close"); }
  }
  document.createElement = tag => new Element(tag);
  document.body = new Element("body"); document.activeElement = document.body;
  const storage = new Map();
  if (savedOperation) storage.set("cli-link-conversation-operation-v1", JSON.stringify(savedOperation));
  const createConversations = vm.runInNewContext(`${uiSource}\ncreateConversations`, {
    document, structuredClone, crypto: { randomUUID: () => "fixed-ui-request" },
    localStorage: {
      getItem(key) { if (storageFaults.getItem) throw new Error("synthetic storage read failure"); return storage.get(key) ?? null; },
      setItem(key, value) { if (storageFaults.setItem) throw new Error("synthetic storage write failure"); storage.set(key, value); },
      removeItem(key) { if (storageFaults.removeItem) throw new Error("synthetic storage cleanup failure"); storage.delete(key); },
    },
    planConversationOperation, checkedConversationResult, readSavedConversationOperation,
    formatHistoryBytes: () => "1 KB",
    openSheet: dialog => dialog.showModal(),
    readConversations: async () => ({ sessions: [{ ...row("a"), windows: [], updatedAt: "2026-09-29T00:00:00Z" }], totalAvailable: 1, total: 1, nextOffset: null }),
    ...api,
  });
  const container = new Element("section"); document.body.append(container);
  const rail = options.rail ? new Element("aside") : null;
  if (rail) document.body.append(rail);
  const ui = createConversations({ container, t: text => text, isReadOnly: () => false, ...options, rail });
  if (initialLoad) await ui.refresh();
  return { ui, document, container, rail, storage, preview: document.body.children.find(child => child.tagName === "dialog") };
}

test("the window home does not scan hidden history before the history view is opened", async () => {
  let reads = 0;
  const fixture = await uiFixture({ readConversations: async () => {
    reads++; return { sessions: [], totalAvailable: 0, total: 0, nextOffset: null };
  } }, {}, { initialLoad: false });
  assert.equal(await fixture.ui.refresh({ passive: true }), true);
  assert.equal(reads, 0);
  fixture.ui.setView("conversations"); await settle();
  assert.equal(reads, 1);
  fixture.ui.setView("terminals"); await fixture.ui.refresh({ passive: true });
  assert.equal(reads, 1);
});

test("a saved unconfirmed operation still reconciles on a hidden first refresh without replaying it", async () => {
  const plan = planConversationOperation([row("a")], "archive", "original-hidden-request");
  let historyReads = 0, receiptReads = 0, writes = 0;
  const fixture = await uiFixture({
    readConversations: async () => {
      historyReads++; return { sessions: [], totalAvailable: 0, total: 0, nextOffset: null };
    },
    readConversationOperation: async requestId => {
      receiptReads++; assert.equal(requestId, plan.input.requestId); return response(plan, ["uncertain"]);
    },
    manageConversations: async () => { writes++; throw new Error("unexpected replay"); },
  }, {}, { initialLoad: false, savedOperation: plan });
  await fixture.ui.refresh({ passive: true });
  assert.equal(historyReads, 1); assert.equal(receiptReads, 1); assert.equal(writes, 0);
  assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]), plan);
  assert.ok(fixture.container.querySelector('[data-action="check-operation"]'));
});

test("first ambiguous HTTP failure retains the fixed operation and both recovery actions", async () => {
  for (const error of [
    { status: 409, code: "session_operation_unconfirmed" }, { status: 409, code: "request_conflict" },
    { status: 400, code: "unknown_error" }, { status: 403 }, { status: 500 }, {},
  ]) {
    const calls = [];
    const fixture = await uiFixture({
      manageConversations: async input => {
        calls.push(structuredClone(input));
        if (calls.length === 1) throw Object.assign(new Error("synthetic failure"), error);
        return response({ input }, ["completed"]);
      },
      readConversationOperation: async requestId => {
        assert.equal(requestId, calls[0].requestId);
        return response({ input: calls[0] }, ["uncertain"]);
      },
    });
    fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
    const saved = readSavedConversationOperation([...fixture.storage.values()][0]);
    assert.equal(saved.input.requestId, "fixed-ui-request");
    assert.equal(fixture.container.querySelector('[data-action="archive"]').disabled, true);
    assert.ok(fixture.container.querySelector('[data-action="check-operation"]'));
    assert.ok(fixture.container.querySelector('[data-action="retry-operation"]'));
    fixture.container.querySelector('[data-action="check-operation"]').fire("click"); await settle();
    assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]), saved);
    fixture.container.querySelector('[data-action="retry-operation"]').fire("click"); await settle();
    assert.deepEqual(calls[1], calls[0]);
    assert.equal(fixture.storage.size, 0);
  }
});

test("only explicit pre-effect request validation can clear a first rejected operation", async () => {
  for (const code of ["invalid_session_catalog", "delete_confirmation_required"]) {
    const fixture = await uiFixture({ manageConversations: async () => { throw Object.assign(new Error(code), { status: 400, code }); } });
    fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
    assert.equal(fixture.storage.size, 0);
    assert.equal(fixture.container.querySelector('[data-action="check-operation"]'), null);
    assert.equal(fixture.container.querySelector('[data-action="archive"]').disabled, false);
  }
});

test("batch storage failure prevents archive, restore and confirmed deletion before their first submission", async () => {
  for (const action of ["archive", "restore", "delete"]) {
    const storageFaults = { setItem: true }, sent = [];
    const fixture = await uiFixture({
      readConversations: async () => ({ sessions: [{ ...row("a", action === "restore" ? "archived" : "saved"), windows: [], updatedAt: "2026-11-09T00:00:00Z" }], totalAvailable: 1, total: 1, nextOffset: null }),
      manageConversations: async input => {
        sent.push(structuredClone(input));
        assert.deepEqual(JSON.parse([...fixture.storage.values()][0]).input, structuredClone(input), "the exact request must be saved before dispatch");
        return response({ input }, ["completed"]);
      },
    }, {}, { storageFaults });
    const selectAndSubmit = () => {
      fixture.container.querySelector('[data-action="select-page"]').fire("click");
      fixture.container.querySelector(`[data-action="${action}-selected"]`).fire("click");
      if (action === "delete") fixture.document.body.querySelector('[data-action="confirm-delete"]').fire("click");
    };
    selectAndSubmit(); await settle();
    assert.equal(sent.length, 0); assert.equal(fixture.storage.size, 0);
    assert.equal(fixture.container.querySelector('[data-action="retry-operation"]'), null);
    assert.equal(fixture.container.querySelector(`[data-action="${action}-selected"]`).disabled, false, "the unsent selection remains available");
    assert.ok(fixture.container.descendants.some(node => node.textContent?.includes("The operation was not submitted")));
    storageFaults.setItem = false;
    selectAndSubmit(); await settle();
    assert.equal(sent.length, 1); assert.equal(sent[0].action, action);
    assert.equal(fixture.storage.size, 0);
  }
});

test("batch storage read failure cannot overwrite an unseen earlier request", async () => {
  const plan = planConversationOperation([row("b")], "delete", "earlier-deletion");
  const storageFaults = { getItem: true }, sent = [], reads = [];
  const fixture = await uiFixture({
    manageConversations: async input => { sent.push(structuredClone(input)); return response({ input }, ["completed"]); },
    readConversationOperation: async id => { reads.push(id); return response(plan, ["uncertain"]); },
  }, {}, { savedOperation: plan, storageFaults });
  fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
  assert.equal(sent.length, 0); assert.equal(reads.length, 0);
  assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]), plan);
  storageFaults.getItem = false;
  fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
  assert.equal(sent.length, 0); assert.deepEqual(reads, [plan.input.requestId]);
  assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]), plan);
  fixture.container.querySelector('[data-action="retry-operation"]').fire("click"); await settle();
  assert.deepEqual(sent, [plan.input]); assert.equal(fixture.storage.size, 0);
});

test("batch storage read recovery permits a new request only after confirming there is no saved operation", async () => {
  const storageFaults = { getItem: true }, sent = [];
  const fixture = await uiFixture({ manageConversations: async input => {
    sent.push(structuredClone(input)); return response({ input }, ["completed"]);
  } }, {}, { storageFaults });
  fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
  assert.equal(sent.length, 0);
  storageFaults.getItem = false;
  fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
  assert.equal(sent.length, 1); assert.equal(sent[0].action, "archive"); assert.equal(fixture.storage.size, 0);
});

test("batch storage retry failure retains the original request and permits read-only confirmation", async () => {
  const plan = planConversationOperation([row("a")], "delete", "saved-deletion");
  const storageFaults = { setItem: true }, sent = [], reads = [];
  const fixture = await uiFixture({
    manageConversations: async input => { sent.push(input); return response({ input }, ["completed"]); },
    readConversationOperation: async id => {
      reads.push(id); return response(plan, [reads.length === 1 ? "uncertain" : "completed"]);
    },
  }, {}, { savedOperation: plan, storageFaults });
  fixture.container.querySelector('[data-action="retry-operation"]').fire("click"); await settle();
  assert.equal(sent.length, 0);
  assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]), plan);
  assert.equal(fixture.container.querySelector('[data-action="archive"]').disabled, true);
  fixture.container.querySelector('[data-action="check-operation"]').fire("click"); await settle();
  assert.deepEqual(reads, [plan.input.requestId, plan.input.requestId]);
  assert.equal(sent.length, 0); assert.equal(fixture.storage.size, 0);
});

test("batch storage cleanup failure keeps the confirmed receipt until it can be cleared without replay", async () => {
  const storageFaults = { removeItem: true }, sent = [], reads = [];
  const fixture = await uiFixture({
    manageConversations: async input => { sent.push(structuredClone(input)); return response({ input }, ["completed"]); },
    readConversationOperation: async id => { reads.push(id); return response({ input: sent[0] }, ["completed"]); },
  }, {}, { storageFaults });
  fixture.container.querySelector('[data-action="archive"]').fire("click"); await settle();
  assert.equal(sent.length, 1);
  assert.deepEqual(readSavedConversationOperation([...fixture.storage.values()][0]).input, sent[0]);
  assert.equal(fixture.container.querySelector('[data-action="archive"]').disabled, true);
  assert.equal(fixture.container.querySelector('[data-action="retry-operation"]'), null);
  assert.ok(fixture.container.descendants.some(node => node.textContent?.includes("The operation is confirmed")));
  const reloaded = await uiFixture({
    manageConversations: async () => { throw new Error("confirmed operation must not be replayed"); },
    readConversationOperation: async id => { reads.push(id); return response({ input: sent[0] }, ["completed"]); },
  }, {}, { savedOperation: readSavedConversationOperation([...fixture.storage.values()][0]), storageFaults });
  assert.equal(reloaded.container.querySelector('[data-action="archive"]').disabled, true);
  assert.equal(reloaded.container.querySelector('[data-action="retry-operation"]'), null);
  storageFaults.removeItem = false;
  reloaded.container.querySelector('[data-action="check-operation"]').fire("click"); await settle();
  assert.deepEqual(reads, [sent[0].requestId, sent[0].requestId]); assert.equal(sent.length, 1);
  assert.equal(reloaded.storage.size, 0); assert.equal(reloaded.container.querySelector('[data-action="archive"]').disabled, false);
});

test("preview paging restores keyboard focus with boundary and error fallbacks", async () => {
  const requests = [];
  const fixture = await uiFixture({ readConversation: (...args) => new Promise((resolve, reject) => requests.push({ args, resolve, reject })) });
  const { preview, document } = fixture;
  const complete = async nextBefore => { requests.at(-1).resolve({ nextBefore, messages: [] }); await settle(); };
  const page = action => { const button = preview.querySelector(`[data-action="${action}"]`); button.focus(); button.fire("click"); };
  const focused = () => document.activeElement.dataset.action;
  fixture.container.querySelector('[data-action="preview"]').fire("click");
  await complete(100);
  page("earlier"); assert.equal(document.activeElement, document.body);
  await complete(50); assert.equal(focused(), "earlier");
  assert.equal(requests.at(-1).args[2], 100);
  page("earlier"); await complete(null); assert.equal(focused(), "latest");
  page("latest"); await complete(100); assert.equal(focused(), "earlier");
  assert.equal(requests.at(-1).args[2], undefined);
  page("earlier"); preview.querySelector('[data-action="close-preview"]').focus();
  await complete(50); assert.equal(focused(), "close-preview");
  page("earlier"); requests.at(-1).reject(new Error("synthetic preview error")); await settle();
  assert.equal(focused(), "close-preview");
  preview.close(); assert.equal(focused(), "preview");
  assert.equal(document.activeElement.closest("[data-key]").dataset.key, row("a").key);
});

test("external search and rail filters keep the committed query while an operation is locked", async () => {
  const queries = []; let finish;
  const fixture = await uiFixture({
    readConversations: async filters => {
      queries.push(structuredClone(filters));
      return { sessions: [{ ...row("a"), windows: [], updatedAt: "2026-09-29T00:00:00Z" }], totalAvailable: 1, total: 1, nextOffset: null };
    },
    manageConversations: input => new Promise(resolve => { finish = () => resolve(response({ input }, ["completed"])); }),
  }, { externalSearch: true, rail: true });
  assert.equal(fixture.container.descendants.some(element => element.type === "search"), false);
  assert.equal(fixture.rail.descendants.filter(element => element.tagName === "select").length, 3);
  assert.equal(fixture.ui.setQuery("  Alpha  "), true); await settle();
  assert.equal(fixture.ui.getQuery(), "Alpha");
  assert.equal(queries.at(-1).query, "Alpha"); assert.equal(queries.at(-1).offset, 0);
  fixture.container.querySelector('[data-action="archive"]').fire("click");
  assert.equal(fixture.ui.setQuery("different"), false);
  assert.equal(fixture.ui.getQuery(), "Alpha");
  assert.equal(fixture.rail.descendants.filter(element => element.tagName === "select").every(element => element.disabled), true);
  finish(); await settle();
  assert.equal(fixture.ui.setQuery("Beta"), true); await settle();
  assert.equal(queries.at(-1).query, "Beta");
});

test("leaving conversations closes its dialogs while same-view refresh preserves the preview", async () => {
  for (const nextView of ["tasks", "terminals"]) {
    let finishPreview;
    const fixture = await uiFixture({
      readConversation: () => new Promise(resolve => { finishPreview = resolve; }),
    });
    const { ui, container, preview, document } = fixture;
    ui.setView("conversations"); await settle();
    container.querySelector('[data-action="preview"]').fire("click");
    assert.equal(preview.open, true);
    ui.paint(); ui.setView("conversations"); await settle();
    assert.equal(preview.open, true);
    ui.setView(nextView);
    assert.equal(preview.open, false);
    assert.equal(container.hidden, true);
    finishPreview({ messages: [], nextBefore: null }); await settle();
    assert.equal(preview.open, false, "late preview data must not reopen a hidden view");
    ui.setView("conversations"); await settle();
    const conversation = container.querySelector('[data-key="' + row("a").key + '"]');
    assert.equal(conversation.className.split(" ").includes("selected"), false);
    container.querySelector('[data-action="delete"]').fire("click");
    const confirm = document.body.children.filter(child => child.tagName === "dialog")[1];
    assert.equal(confirm.open, true);
    ui.setView("conversations"); await settle();
    assert.equal(confirm.open, true);
    ui.setView(nextView);
    assert.equal(confirm.open, false);
  }
});
