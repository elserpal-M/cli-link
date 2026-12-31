import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { isArchived } from "../web/panel-order.js";

const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
const sessionHistorySource = (await readFile(new URL("../web/session-history.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
const sessionId = "11111111-1111-4111-8111-111111111111";
const laterId = "22222222-2222-4222-8222-222222222222";
const NL = String.fromCharCode(10);
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing controller section: ${start}`);
  return source.slice(from, to);
}

// Run the real confirmation, rendering and submission handlers with inert HTTP
// and display boundaries. No CLI or real conversation history is opened.
function fixture(call) {
  const document = { activeElement: null };
  const element = (tag, className, textContent) => {
    const listeners = new Map();
    return { tag, className, textContent, hidden: false, disabled: false, isConnected: true, children: [],
      append(...children) { this.children.push(...children); }, setAttribute(name, value) { this[name] = value; },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
      remove() { this.isConnected = false; },
      showModal() { this.open = true; },
      close() { if (this.open) { this.open = false; listeners.get("close")?.(); } },
      focus() { if (!this.hidden && !this.disabled) document.activeElement = this; },
      addEventListener(type, listener) { listeners.set(type, listener); },
      click() { if (!this.hidden && !this.disabled) return listeners.get("click")?.({ target: this, currentTarget: this }); },
    };
  };
  document.body = element("body");
  document.createElement = element;
  const record = { id: "cli-one", project: "fixture", title: "Current fixture", revision: 3,
    agentType: "claude", nativeSessionId: sessionId, session: { state: "shared", version: "v1" },
    canManageSession: true, observation: { state: "exited" } };
  const card = { record, sessionAction: {}, open: {}, configure: {}, historyAction: {}, windowGroup: {},
    node: element("article"), deleteButton: element("button"),
    history: { element: { open: false }, load: async () => { state.historyLoads++; } } };
  const state = { readOnly: false, requests: [], reloads: 0, historyLoads: 0, archives: [], archiveFails: false, notices: [], sessionChanges: [] };
  // The presentation store: hiding a window only records it here.
  const panel = { state: { terminals: { items: {} } }, isBusy: () => false, async archive(scope, key, archived) {
    state.archives.push([scope, key, archived]);
    if (state.archiveFails) return false;
    panel.state.terminals.items[key] = { archived };
    return true;
  } };
  const context = vm.createContext({ card, document, node: element, isReadOnly: () => state.readOnly, t: text => text, isArchived, panel, paintWindowCounts() {},
    window: { confirm(message) { state.prompt = message; return state.confirmRemoval; } },
    onSessionsChanged: client => state.sessionChanges.push(client),
    crypto: { randomUUID: () => "stable-delete-request" }, feedback: (host, text) => { state.notices.push(text); }, $() {},
    loadTerminals: async () => { state.reloads++; await state.onReload?.(); },
    loadPortion: async (client, limit, options) => {
      assert.equal(client, card.record.agentType);
      assert.equal(options.fresh, true);
      state.reloads++; await state.onReload?.();
    },
    manageTerminalSession: async (id, input) => {
      state.requests.push({ id, input: { ...input } });
      return call ? call(id, input, card) : { action: "session_deleted", windowKeptReason: "owned_sessions", terminal: { ...card.record,
        revision: 4, session: { state: "missing" }, canManageSession: false, requiresNewSession: true } };
    } });
  const performSource = section("        perform: async (action, session) => {", "        } });");
  context.showSessionDeleteDialog = vm.runInNewContext(sessionHistorySource + "\nshowSessionDeleteDialog", { document });
  vm.runInContext([
    section("const confirmedRefusals", "const terminalKey"),
    section("const panelKey", "const usesNativeArchive"),
    section("const usesNativeArchive", "function requireTerminalResult"),
    section("function requireTerminalResult", "export function desktopContextSources"),
    section("  async function submit(", "  function paintDefaults("),
    section("  function paintCurrentDelete(", "  function paintCard("),
    "function paintCard(value) { paintCurrentDelete(value); }",
    "globalThis.paint = () => paintCurrentDelete(card);",
    "globalThis.click = () => requestCurrentDelete(card);",
    "globalThis.perform = async (action, session) => {" + performSource.slice(performSource.indexOf("{") + 1) + "};",
  ].join("\n"), context);
  context.paint();
  const dialog = () => document.body.children.findLast(child => child.open);
  const accept = () => dialog()?.children.at(-1).children.find(button => button.textContent === "Confirm permanent deletion")?.click();
  return { card, state, document, panel, dialog, accept, paint: context.paint, click: context.click, perform: context.perform };
}

test("current deletion requires a visible exact-session confirmation without opening history", async () => {
  const f = fixture();
  assert.equal(f.card.deleteButton.textContent, "Delete permanently");
  assert.equal(f.card.deleteButton.hidden, false);
  await f.click();
  assert.equal(f.state.requests.length, 0);
  assert.equal(f.dialog().tag, "dialog");
  const opened = f.dialog();
  await f.click();
  assert.equal(f.dialog(), opened);
  assert.equal(f.state.requests.length, 0, "only the confirm button can submit");
  const lines = f.dialog().children.map(child => child.textContent).join("\n");
  assert.match(lines, /Current fixture/);
  assert.ok(lines.includes(sessionId));
  assert.match(lines, /cannot be undone/);
  assert.equal(f.document.activeElement.textContent, "Cancel");
  f.document.activeElement.click();
  assert.equal(f.card.confirmDelete, null);
  assert.equal(f.state.requests.length, 0, "activating the default focused action cancels without deleting");
  await f.click();
  assert.equal(f.document.activeElement.textContent, "Cancel");
  await f.accept();
  assert.deepEqual(f.state.requests, [{ id: "cli-one", input: { project: "fixture", expectedRevision: 3,
    sessionId, expectedSessionVersion: "v1", action: "delete", confirmSessionId: sessionId, deleteWindow: true, requestId: "stable-delete-request" } }]);
  assert.equal(f.card.sessionAction.message, "Conversation deleted. The window still has other saved conversations.");
  assert.deepEqual(f.state.archives, [], "a permanent delete does not issue a separate presentation archive");
  assert.equal(f.state.notices.at(-1), f.card.sessionAction.message);
  assert.equal(f.card.sessionAction.request, null);
  assert.equal(f.card.record.requiresNewSession, true);
  assert.equal(f.card.deleteButton.textContent, "Remove window");
  assert.equal(f.card.deleteButton.disabled, true, "a stale card cannot authorize window removal");
  assert.equal(f.state.historyLoads, 0);
  assert.deepEqual(f.state.sessionChanges, ["claude"]);
});

test("removable windows stay listed and the menu mirrors the details action, including when disabled", async () => {
  const isGone = vm.runInNewContext(section("  const isGone =", "  const pendingCard =") + "isGone");
  for (const [agentType, state] of [["claude", "missing"], ["claude", "unshared"], ["codex", "not_started"],
    ["codex", "missing"], ["antigravity", "saved"], ["antigravity", "not_started"]]) {
    const f = fixture(), { record, deleteButton } = f.card;
    Object.assign(record, { agentType, session: { state, version: state === "saved" ? "v1" : null },
      nativeSessionId: state === "not_started" ? null : sessionId, canManageSession: false, canRemoveWindow: true });
    assert.equal(isGone(record), false);
    for (const observed of ["running", "starting", "unknown", "exited", "idle"]) {
      const disabled = !["exited", "idle"].includes(observed);
      record.observation.state = observed;
      f.paint();
      assert.equal(deleteButton.hidden, false);
      assert.equal(deleteButton.textContent, "Remove window");
      assert.equal(deleteButton.disabled, disabled);
      const menu = menuFixture({ agentType, session: record.session, deleteButton });
      const entry = menu.entry("Remove window");
      assert.equal(entry.danger, true);
      assert.equal(entry.disabled, disabled);
      if (disabled) {
        assert.match(entry.title, /Close this CLI/);
        await f.click();
        assert.equal(f.state.prompt, undefined);
      } else {
        entry.run();
        assert.deepEqual(menu.routes, [["delete", record.id]]);
      }
    }
    record.kind = "background";
    f.paint();
    assert.equal(deleteButton.hidden, true);
  }
});

test("window removal confirms only the record, retries the same request and requires a removal receipt", async () => {
  const f = fixture((id, input, card) => ({ terminal: card.record, action: "window_removed", windowRemoved: f.state.requests.length > 1 }));
  Object.assign(f.card.record, { agentType: "antigravity", session: { state: "saved", version: "v1" }, canRemoveWindow: true });
  f.card.history.element.open = true;
  await f.click();
  assert.match(f.state.prompt, /CLI Link list.*conversation files and task history are kept/);
  assert.equal(f.state.requests.length, 0);
  f.state.confirmRemoval = true;
  await f.click();
  assert.deepEqual(f.state.requests, [{ id: "cli-one", input: { project: "fixture", expectedRevision: 3,
    action: "remove_window", requestId: "stable-delete-request" } }]);
  assert.equal(f.card.sessionAction.uncertain, true);
  assert.equal(f.card.deleteButton.textContent, "Retry confirmation");
  f.state.confirmRemoval = false;
  f.card.record.observation.state = "running";
  await f.click();
  assert.equal(f.state.requests.length, 1, "even retries must wait for a stopped window");
  f.card.record.observation.state = "exited";
  await f.click();
  assert.deepEqual(f.state.requests[1], f.state.requests[0]);
  assert.equal(f.card.sessionAction.request, null);
  assert.equal(f.state.notices.at(-1), "Window removed.");
  assert.equal(f.state.reloads, 2);
  assert.equal(f.state.historyLoads, 0);
  assert.deepEqual(f.state.archives, []);
  assert.deepEqual(f.state.sessionChanges, []);
});

test("a deleted current conversation can still remove its remaining window history", async () => {
  const f = fixture((id, input, card) => ({ terminal: card.record, action: "session_deleted", windowRemoved: true }));
  Object.assign(f.card.record, { session: { state: "missing" }, canManageSession: false, canRemoveDeletedWindow: true, canRemoveWindow: true });
  f.paint();
  assert.equal(f.card.deleteButton.textContent, "Delete permanently");
  await f.click();
  assert.match(f.dialog().children.map(child => child.textContent).join("\n"), /this window and all its saved conversations/);
  await f.accept();
  assert.equal(f.state.requests[0].input.action, "delete");
  assert.equal(f.state.requests[0].input.sessionId, sessionId);
  assert.equal(f.state.requests[0].input.confirmSessionId, sessionId);
  assert.equal(f.state.requests[0].input.deleteWindow, true);
  assert.equal(f.card.sessionAction.message, "Window and saved conversations permanently deleted.");
});

test("a kept window reports why it stayed and offers the matching follow-up", async () => {
  for (const [reason, message] of [
    ["owned_sessions", /other saved conversations/], ["window_in_use", /linked tasks and acknowledge pending messages/],
    ["copy_in_use", /other windows/], ["process_unconfirmed", /CLI exit/], ["record_changed", /window changed/],
    ["storage_changed", /history location/], ["history_changed", /remaining history/], ["recovery_open", /automatic recovery/],
    [undefined, /window was kept/],
  ]) {
    const hasOlderHistory = ["owned_sessions", "window_in_use"].includes(reason);
    const f = fixture((id, input, card) => ({ action: "session_deleted", ...(reason ? { windowKeptReason: reason } : {}),
      terminal: { ...card.record, revision: 4, session: { state: "missing" }, canManageSession: false,
        canRemoveWindow: true, canRemoveDeletedWindow: hasOlderHistory, requiresNewSession: true } }));
    await f.click(); await f.accept();
    assert.match(f.card.sessionAction.message, message);
    assert.equal(f.card.deleteButton.textContent, hasOlderHistory ? "Delete permanently" : "Remove window");
    assert.equal(f.card.deleteButton.disabled, false);
  }
});

test("refreshing the current session, its version or terminal revision clears an unsent confirmation", async () => {
  for (const change of [card => { card.record.nativeSessionId = laterId; },
    card => { card.record.session.version = "v2"; }, card => { card.record.revision++; }]) {
    const f = fixture();
    await f.click();
    const originalConfirm = f.dialog().children.at(-1).children.at(-1);
    change(f.card); f.paint();
    assert.equal(f.card.confirmDelete, null);
    assert.equal(f.dialog(), undefined);
    await originalConfirm.click();
    assert.equal(f.state.requests.length, 0);
    await f.click();
    assert.equal(f.state.requests.length, 0, "the next click must show the refreshed target before submission");
  }
});

test("current deletion is blocked for active or unknown writers, read-only views and conflicting work", async () => {
  for (const change of [
    ...["running", "starting", "unknown"].map(state => f => { f.card.record.observation.state = state; }),
    f => { f.card.record.canManageSession = false; }, f => { f.state.readOnly = true; },
    f => { f.card.dirty = true; }, f => { f.card.open.request = {}; },
    f => { f.card.configure.request = {}; }, f => { f.card.historyAction.request = {}; },
    f => { f.card.sessionAction.request = { action: "archive" }; },
  ]) {
    const f = fixture(); change(f); f.paint();
    assert.equal(f.card.deleteButton.disabled, true);
    await f.click();
    assert.equal(f.state.requests.length, 0);
    assert.equal(f.card.confirmDelete, undefined);
  }
  const f = fixture(); await f.click();
  f.card.record.observation.state = "running"; f.paint();
  assert.equal(f.card.confirmDelete, null, "a writer appearing after confirmation requires a new confirmation once stopped");
  const readonly = fixture(); await readonly.click();
  readonly.state.readOnly = true;
  await readonly.accept();
  assert.equal(readonly.state.requests.length, 0);
  assert.equal(readonly.dialog(), undefined);
});

test("unknown deletion outcomes retry the original request even after the card changes", async () => {
  let attempt = 0;
  const f = fixture(async (id, input, card) => {
    if (++attempt === 1) throw new Error("connection lost");
    return { action: "session_deleted", terminal: { ...card.record, revision: 10 } };
  });
  await f.click(); await f.accept();
  assert.equal(f.card.sessionAction.uncertain, true);
  f.card.record = { ...f.card.record, nativeSessionId: laterId, revision: 9, session: { state: "missing" }, canManageSession: false };
  f.paint();
  assert.equal(f.card.deleteButton.textContent, "Retry confirmation");
  assert.equal(f.card.deleteButton.disabled, false);
  assert.ok(f.card.deleteButton.title.includes(sessionId));
  assert.ok(!f.card.deleteButton.title.includes(laterId));
  await f.click();
  assert.deepEqual(f.state.requests[1], f.state.requests[0]);
  assert.equal(f.card.sessionAction.uncertain, false);
  assert.deepEqual(f.state.archives, [], "the window now shows a later conversation, so it stays");
});

test("an unconfirmed native delete response retains the exact request when history disappears", async () => {
  let calls = 0;
  const f = fixture(async (id, input, card) => {
    if (++calls === 1) throw Object.assign(new Error("Native outcome is unconfirmed"), { code: "session_operation_unconfirmed", status: 409 });
    return { action: "session_deleted", terminal: { ...card.record, revision: 4 } };
  });
  f.state.onReload = () => {
    f.card.record = { ...f.card.record, session: { state: "missing" }, canManageSession: false };
    f.paint();
  };
  await f.click(); await f.accept();
  assert.equal(f.card.sessionAction.uncertain, true);
  assert.equal(f.card.deleteButton.hidden, false);
  assert.equal(f.card.deleteButton.textContent, "Retry confirmation");
  await f.click();
  assert.deepEqual(f.state.requests[1], f.state.requests[0]);
  assert.equal(f.card.sessionAction.request, null);
  assert.equal(f.card.sessionAction.uncertain, false);
});

test("only a matching deletion receipt confirms completion and refreshed history stays in sync", async () => {
  for (const reply of [
    card => ({ action: "session_archived", terminal: { ...card.record, revision: 4 } }),
    card => ({ action: "session_deleted", terminal: { ...card.record, project: "foreign", revision: 4 } }),
  ]) {
    const f = fixture(async (id, input, card) => reply(card));
    await f.click(); await f.accept();
    assert.equal(f.card.sessionAction.uncertain, true);
    assert.equal(f.card.record.revision, 3);
    assert.deepEqual(f.state.archives, []);
  }
  const f = fixture(); f.card.history.element.open = true;
  await f.click(); await f.accept();
  assert.equal(f.state.historyLoads, 1);
});

test("a server refusal releases the deletion request instead of asking to confirm an unknown outcome", async () => {
  const f = fixture(async () => { throw Object.assign(new Error("Close the CLI first"), { code: "terminal_running", status: 409 }); });
  await f.click(); await f.accept();
  assert.equal(f.card.sessionAction.uncertain, false);
  assert.equal(f.card.sessionAction.request, null);
  assert.equal(f.card.sessionAction.message, "Close the CLI first");
});

test("explicit session certainty overrides status-code guesses and survives the HTTP client", async () => {
  const clientSource = (await readFile(new URL("../web/client.js", import.meta.url), "utf8")).replace(/^export /gm, "");
  for (const notApplied of [true, false]) {
    const client = vm.createContext({ fetch: async () => ({ ok: false, status: 409,
      json: async () => ({ error: "Window settings changed", errorCode: "terminal_revision_conflict", sessionOperationNotApplied: notApplied }) }) });
    vm.runInContext(clientSource + '\nglobalThis.invoke = () => request("/fixture");', client);
    const f = fixture(() => client.invoke());
    await f.click(); await f.accept();
    assert.equal(f.card.sessionAction.uncertain, !notApplied);
    assert.equal(Boolean(f.card.sessionAction.request), !notApplied);
    if (!notApplied) {
      f.card.record.session = { state: "missing" }; f.card.record.canManageSession = false; f.paint();
      const original = { ...f.state.requests[0].input };
      await f.click();
      assert.deepEqual(f.state.requests[1].input, original);
      assert.equal(f.card.sessionAction.uncertain, true);
    }
  }
});

test("conversation actions remain outside collapsed details and history in the correct sheet panel", () => {
  const node = (tag, className) => ({ tag, className, children: [], parentElement: null, dataset: {}, classList: { add() {} },
    append(...children) {
      for (const child of children) {
        if (child.parentElement) child.parentElement.children.splice(child.parentElement.children.indexOf(child), 1);
        child.parentElement = this;
        this.children.push(child);
      }
    },
    prepend(...children) { this.append(...children); this.children.unshift(...this.children.splice(-children.length)); },
    contains(child) { return this === child || this.children.some(value => value.contains(child)); },
  });
  for (const kind of ["interactive", "background"]) {
    const card = Object.fromEntries(["sessionButton", "archiveCancel", "deleteButton", "sessionManager", "sessionSummary", "sessionStatus", "sessionId", "sessionHelp", "button", "detailStatus", "project", "detailIdentity", "savedChannel", "receiveState", "recoverState", "compactionState", "accessState", "cwd", "related", "feedbackPending", "backgroundHint", "startupHint", "sessionHint", "edit", "contact", "desktop", "archiveNotice", "sessionFeedback", "detail", "feedback"].map(key => [key, node(key)]));
    card.record = { kind };
    for (const key of ["liveCompaction", "guardSettings", "detailTime", "detailWorkTitle", "detailAction", "freshButton", "detailTaskLink", "sessionInfo"]) card[key] = node(key);
    card.sections = Object.fromEntries(["overview", "settings", "desktop", "sessions", "diagnostics"].map(key => [key, node(key)]));
    const context = vm.createContext({ card, record: card.record, node, t: text => text, createSessionHistory: () => ({ element: node("history") }),
      createDiagnosticRecords: () => ({ element: node("diagnostics") }) });
    vm.runInContext(section('const cardActions = node(', '      cards.set(key, card);'), context);
    const actionsPanel = kind === "background" ? card.sections.overview : card.sections.sessions;
    assert.equal(card.sessionButton.parentElement.parentElement, actionsPanel, `${kind} archive and restore controls remain reachable`);
    assert.equal(card.deleteButton.parentElement.parentElement, actionsPanel);
    assert.equal(card.sessionFeedback.parentElement, actionsPanel);
    assert.equal(card.history.element.parentElement, card.sections.sessions);
    assert.equal(card.diagnostics.element.parentElement, card.sections.diagnostics);
    assert.equal(card.contact.parentElement, card.sections.settings, "native contact has one place, beside the window settings");
    assert.equal(card.edit.contains(card.contact), false, "saving window settings cannot carry native contact");
    assert.equal(card.liveCompaction.parentElement, card.sections.settings);
    assert.equal(card.edit.contains(card.liveCompaction), false, "compaction changes have their own form");
    assert.equal(card.sessionManager.contains(card.deleteButton), false);
    assert.equal(card.history.element.contains(card.deleteButton), false);
  }
});

test("permanent deletion completes independently of the archive store for current and older conversations", async () => {
  for (const prepare of [
    f => { f.panel.state.terminals.items["terminal:fixture:cli-one"] = { archived: true }; },
    f => { f.state.archiveFails = true; },
  ]) {
    const f = fixture(); prepare(f);
    await f.click(); await f.accept();
    assert.deepEqual(f.state.archives, []);
    assert.equal(f.card.sessionAction.message, "Conversation deleted. The window still has other saved conversations.");
  }
  const refused = fixture(async () => { throw Object.assign(new Error("Close the CLI first"), { code: "terminal_running", status: 409 }); });
  await refused.click(); await refused.accept();
  assert.deepEqual(refused.state.archives, [], "a refused deletion leaves the window where it is");
  // History rows use the same receipt. The backend keeps a deleted current ID as
  // the window's tombstone; deleting another saved conversation keeps the current one.
  for (const [deleted, hidden] of [[sessionId, true], [laterId, false]]) {
    const f = fixture((id, input, card) => ({ action: "session_deleted", terminal: { ...card.record, revision: 4,
      ...(hidden ? { session: { state: "missing" }, canManageSession: false, requiresNewSession: true } : {}) } }));
    await f.perform("delete", { id: deleted, version: "v1" });
    assert.equal(f.state.requests[0].input.sessionId, deleted);
    assert.deepEqual(f.state.archives, []);
    assert.equal(f.state.requests[0].input.removeEmptyWindow, true);
    assert.equal(f.state.requests[0].input.deleteWindow, undefined);
    assert.equal(f.card.historyAction.message, "Conversation permanently deleted.");
  }
});

// The controller's counterexamples: the refresh after a deletion can load a later
// conversation into the same window, and that window must stay visible.
function refreshToLaterConversation(f) {
  f.state.onReload = async () => {
    f.card.record = { ...f.card.record, revision: 5, nativeSessionId: laterId,
      session: { state: "shared", version: "v2" }, canManageSession: true, requiresNewSession: false };
  };
}

test("current deletion never archives a different conversation loaded by refresh", async () => {
  const f = fixture();
  await f.click();
  refreshToLaterConversation(f);
  await f.accept();
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.requests[0].input.sessionId, sessionId);
  assert.equal(f.card.record.nativeSessionId, laterId);
  assert.equal(f.card.sessionAction.uncertain, false);
  assert.deepEqual(f.state.archives, [], "refreshed conversation must remain visible");
  assert.equal(f.card.sessionAction.message, "Conversation deleted. The window still has other saved conversations.");
});

test("history deletion never archives a different conversation loaded by refresh", async () => {
  const f = fixture();
  refreshToLaterConversation(f);
  await f.perform("delete", { id: sessionId, version: "v1" });
  assert.equal(f.state.requests.length, 1);
  assert.equal(f.state.requests[0].input.sessionId, sessionId);
  assert.equal(f.card.record.nativeSessionId, laterId);
  assert.equal(f.card.historyAction.uncertain, false);
  assert.deepEqual(f.state.archives, [], "refreshed conversation must remain visible");
  assert.equal(f.card.historyAction.message, "Conversation deleted. The window still has other saved conversations.");
});

// The row menu exactly as cardMenu builds it. The details sheet, controls and
// translations are stubs that note where each entry leads.
function menuFixture({ kind = "interactive", agentType = "claude", session, label, pending = null, disabled = false, deleteButton }) {
  const routes = [];
  const control = (text, extra = {}) => ({ textContent: text, hidden: false, disabled: false, title: "", closest: () => null,
    focus() { routes.push(["focus", text]); }, click() { routes.push(["click", text]); }, ...extra });
  const card = { record: { id: "cli-one", project: "fixture", kind, agentType, nativeSessionId: sessionId, session,
    observation: { state: "exited" } }, sessionAction: { request: pending }, open: {}, quit: {}, windowGroup: {}, primaryKind: "button", rowMenu: {}, rowCopy: {},
    edit: { hidden: false }, button: control("Open"), titleInput: control("Title", { closest: () => ({ hidden: false }) }),
    sessionButton: control(label, { disabled }), deleteButton: deleteButton ?? control("Delete permanently") };
  const context = vm.createContext({ card, isReadOnly: () => false, t: text => text,
    copyIdentifier: value => routes.push(["copy", value]),
    requestCurrentDelete: target => routes.push(["delete", target.record.id]),
    openDetails: (target, source, tab) => routes.push(["details", tab]) });
  vm.runInContext([section("const usesNativeArchive", "function requireTerminalResult"),
    section("  const CLI_CLIENTS =", "  const CLIENT_NAMES ="),
    section("function chatReferenceAction(", "export async function copyIdentifier("),
    section("  function focusIn(", "  function updateCard(record) {"), "globalThis.menu = () => cardMenu(card);"].join(NL), context);
  return { routes, entry: text => context.menu().find(item => item?.label === text) };
}

test("the row menu archives and restores directly and opens the deletion confirmation on its target", () => {
  const missing = { state: "missing" }, shared = { state: "shared", version: "v1" };
  for (const [options, label, routes] of [
    [{ session: missing, label: "Archive window" }, "Archive window", [["click", "Archive window"]]],
    [{ session: missing, label: "Restore window" }, "Restore window", [["click", "Restore window"]]],
    [{ session: missing, label: "Retry confirmation", pending: { action: "archive" } }, "Retry confirmation", [["click", "Retry confirmation"]]],
    [{ session: shared, label: "Archive conversation" }, "Archive conversation", [["click", "Archive conversation"]]],
    [{ kind: "background", session: shared, label: "Archive conversation" }, "Archive conversation", [["click", "Archive conversation"]]],
    [{ session: shared, label: "Archive conversation" }, "Delete permanently", [["delete", "cli-one"]]],
  ]) {
    const f = menuFixture(options);
    f.entry(label).run();
    assert.deepEqual(f.routes, routes, `${options.kind || "interactive"} ${options.session.state}: ${label}`);
  }
  const blocked = menuFixture({ session: missing, label: "Archive window", disabled: true });
  assert.equal(blocked.entry("Archive window").disabled, true, "a disabled button keeps its entry disabled, so the menu never presses it");
});

test("only interactive row menus copy a native chat reference", () => {
  const session = { state: "shared", version: "v1" };
  for (const [agentType, client] of [["claude", "claude"], ["codex", "codex-cli"], ["antigravity", "antigravity-cli"]]) {
    const interactive = menuFixture({ agentType, session, label: "Archive conversation" });
    interactive.entry("Copy chat reference").run();
    assert.deepEqual(interactive.routes, [["copy", client + ":" + sessionId]]);
    const worker = menuFixture({ kind: "background", agentType, session, label: "Archive conversation" });
    assert.equal(worker.entry("Copy chat reference"), undefined);
  }
});

test("archiving a window from its row hands focus to the neighbouring row", async () => {
  // [archived row, focus started on that row, archive fails, row hidden by filters, row expected to hold focus]
  for (const [at, fromRow, fails, filtered, expected] of [[1, true, false, -1, 2], [2, true, false, -1, 1], [2, true, false, 1, 0],
    [1, true, true, -1, 1], [1, false, false, -1, -1]]) {
    const document = { activeElement: null }, outside = {};
    const cards = [0, 1, 2].map(index => {
      const card = { record: { id: `cli-${index}`, project: "fixture", agentType: "claude", session: { state: "missing" } }, sessionAction: {},
        sessionButton: { disabled: false, addEventListener: (type, listener) => { card.press = listener; } } };
      card.hit = { focus: () => { document.activeElement = card.hit; } };
      card.node = { hidden: index === filtered, contains: element => element === card.hit };
      return card;
    });
    const panel = { state: { terminals: { items: {} } }, isBusy: () => false,
      async archive(scope, key, archived) { if (fails) return false; panel.state.terminals.items[key] = { archived }; return true; } };
    const context = vm.createContext({ card: cards[at], document, panel, isArchived, feedback() {}, $() {}, paintWindowCounts() {},
      orderedCards: () => cards });
    vm.runInContext([section("const panelKey", "const usesNativeArchive"), section("const usesNativeArchive", "function requireTerminalResult"),
      "function paintCard(target) { target.node.hidden = target.node.hidden || isArchived(panel.state, 'terminals', panelKey(target.record)); }",
      section("  function focusNeighbour(", "  function guardEntry("),
      section('card.sessionButton.addEventListener("click", async () => {', "        const action = card.record.session?.state") + "});"].join(NL), context);
    document.activeElement = fromRow ? cards[at].hit : outside;
    await cards[at].press();
    assert.equal(document.activeElement, expected < 0 ? outside : cards[expected].hit, `row ${at}, filtered ${filtered}, fails ${fails}`);
  }
});

test("closing details reapplies filters and hands focus to the next visible row", () => {
  // Archiving can retain the selected row until its details close. Apply the
  // filters before restoring focus so it never returns to a newly hidden row.
  let focused = null;
  const outside = { isConnected: true, closest: () => null, focus() { focused = outside; } };
  const detached = { isConnected: false, closest: () => null, focus() { focused = detached; } };
  // [closing row, rows hidden while open, focus source, restore focus, expected focus]
  for (const [at, hidden, source, restore, expected] of [[1, [], "menu", true, "own"], [1, [1], "menu", true, 2],
    [2, [2], "menu", true, 1], [1, [1, 2], "hit", true, 0], [1, [1], "menu", false, "none"],
    [1, [1], "outside", true, "outside"], [1, [1], "detached", true, "none"]]) {
    const cards = [0, 1, 2].map(() => {
      const card = { node: { hidden: false, classList: { remove() {} }, contains: element => element === card.rowMenu || element === card.hit } };
      const control = () => {
        const element = { isConnected: true, setAttribute() {}, focus() { focused = element; },
          closest: selector => selector === "[hidden]" && card.node.hidden ? card.node : null };
        return element;
      };
      card.hit = control();
      card.rowMenu = control();
      return card;
    });
    const sheet = { dataset: {}, addEventListener: (type, listener) => { if (type === "close") sheet.onClose = listener; } };
    let filterCalls = 0;
    const context = vm.createContext({ sheet, sheetBody: { replaceChildren() {} }, orderedCards: () => cards,
      applyFilters: () => {
        assert.equal(context.selectedCard, null);
        filterCalls++;
        for (const index of hidden) cards[index].node.hidden = true;
      } });
    vm.runInContext(["var selectedCard = null, returnFocus = null, restoreSheetFocus = true;",
      section('  sheet.addEventListener("close", () => {', "  const makeFilter"),
      section("  function focusNeighbour(", "  function guardEntry(")].join(NL), context);
    const sources = { menu: cards[at].rowMenu, hit: cards[at].hit, outside, detached };
    context.selectedCard = cards[at];
    context.returnFocus = sources[source];
    context.restoreSheetFocus = restore;
    focused = null;
    sheet.onClose();
    assert.equal(filterCalls, 1);
    const want = expected === "own" ? cards[at].rowMenu : expected === "none" ? null : expected === "outside" ? outside : cards[expected].hit;
    assert.equal(focused, want, `row ${at}, hidden ${hidden}, from ${source}, restore ${restore}`);
    assert.equal(context.selectedCard, null);
    assert.equal(context.returnFocus, null);
    assert.equal(context.restoreSheetFocus, true);
  }
});
