import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { appTranslations, geminiWebTranslations, incidentTranslations } from "./support/app-translations.mjs";
import { terminalPending } from "../web/terminal-pending.js";

const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
const app = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
// The browser module has only definitions at module scope, so its pure native-contact
// rules load without a DOM once the browser-root imports are removed.
const { nativeContactInput, nativeContactView, nativeContactMessages, nativeTabFocusNotice, nativeTabFocusUnavailable,
  nativeWindowFocusNotice, nativeWindowFocusUnavailable } =
  await import(`data:text/javascript;base64,${Buffer.from(source.replace(/^import .*;\r?\n/gm, "")).toString("base64")}`);
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing controller section: ${start}`);
  return source.slice(from, to);
}

const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const sessionId = "11111111-2222-4333-8444-555555555555";
const runId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const laterRunId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const version = "c".repeat(64), laterVersion = "d".repeat(64), scope = "a".repeat(64);
const contact = (state = "disabled", overrides = {}) => ({ state, enabled: ["enabled", "legacy_link"].includes(state) ? true : state === "disabled" ? false : null,
  version, canConfigure: true, code: state === "unconfirmed" ? "native_contact_operation_unconfirmed" : null, ...overrides });
const stuck = (state, code) => ({ state, enabled: null, version: null, canConfigure: false, code });
// A stopped ordinary Claude window as the server projects it.
const record = (overrides = {}) => ({ id, project: "fixture", revision: 4, agentType: "claude", title: "Fixture window", titleSource: "ai",
  nativeSessionId: sessionId, runId, observation: { state: "exited" }, canOpen: true, canConfigure: true, nativeContact: contact(), ...overrides });

test("native contact appears only for an ordinary Claude window with a known projected state", () => {
  const { nativeContact: _, ...older } = record();
  for (const item of [older, record({ nativeContact: null }), record({ nativeContact: stuck("unsupported", "native_contact_unsupported") }),
    record({ nativeContact: contact("future_state") }), record({ agentType: "codex" }), record({ kind: "background" })]) {
    assert.equal(nativeContactView(item).hidden, true, JSON.stringify(item.nativeContact ?? null));
    assert.equal(nativeContactInput(item, true), null);
  }
  for (const [state, offers] of [["disabled", [true]], ["enabled", [false]], ["legacy_link", [true, false]], ["unconfirmed", [true, false]]]) {
    const view = nativeContactView(record({ nativeContact: contact(state) }));
    assert.equal(view.hidden, false);
    assert.deepEqual(view.offers, offers, state);
    assert.match(view.summary, /^Native contact: /);
  }
  // A link made outside this flow is kept and described, never shown as off.
  const legacy = nativeContactView(record({ nativeContact: contact("legacy_link", { enabled: null }) }));
  assert.equal(legacy.summary, "Native contact: Existing link kept");
  assert.match(legacy.detail, /keeps that link as it is/);
});

test("a change carries the exact stopped window, run and folder version the server reported", () => {
  assert.deepEqual(nativeContactInput(record(), true), { project: "fixture", expectedRevision: 4, expectedNativeSessionId: sessionId,
    expectedRunId: runId, expectedNativeContactVersion: version, enabled: true });
  // A window that never ran still names both identities, as explicit nulls.
  const fresh = nativeContactInput(record({ nativeSessionId: null, runId: undefined, observation: { state: "idle" } }), false);
  assert.equal(fresh.enabled, false);
  for (const key of ["expectedNativeSessionId", "expectedRunId"]) {
    assert.equal(Object.hasOwn(fresh, key), true, key);
    assert.equal(fresh[key], null, key);
  }
  for (const observation of [{ state: "running" }, { state: "starting" }, { state: "unknown" }, undefined]) {
    const item = record({ observation });
    assert.equal(nativeContactInput(item, true), null);
    assert.equal(nativeContactView(item).reason, "Wait for this CLI window to exit before changing native contact.");
  }
  assert.equal(nativeContactView(record({ session: { state: "archived" } })).reason, "Restore this conversation before changing native contact.");
  for (const stale of [{ nativeContact: contact("disabled", { canConfigure: false }) }, { nativeContact: contact("disabled", { version: null }) },
    { nativeContact: contact("disabled", { version: version.toUpperCase() }) }, { nativeSessionId: "not-a-session" },
    { runId: 7 }, { revision: 0 }]) {
    assert.equal(nativeContactInput(record(stale), true), null, JSON.stringify(stale));
    const view = nativeContactView(record(stale));
    assert.equal(view.ready, false);
    assert.equal(view.reason, "Refresh this window's state before changing native contact.");
  }
});

test("a blocked or unavailable folder explains itself without offering a change", () => {
  const blocked = nativeContactView(record({ nativeContact: stuck("blocked", "native_contact_link_conflict") }));
  assert.deepEqual([blocked.offers, blocked.reason, blocked.detail], [[], "", nativeContactMessages.native_contact_link_conflict]);
  assert.equal(nativeContactView(record({ nativeContact: stuck("unavailable", "native_contact_unavailable") })).summary, "Native contact: Unavailable");
  // An unknown code may come from a newer server, so the fallback claims nothing about the folder.
  assert.equal(nativeContactView(record({ nativeContact: stuck("blocked", "private_detail_from_a_newer_server") })).detail,
    "Native contact cannot be changed right now.");
});

test("only a grouped tab still on the clicked run reports the manual tab step", () => {
  const grouped = { mode: "desktop_tabs", canFocus: false, code: "native_tab_focus_unavailable", message: "server text" };
  const reply = (terminal) => ({ action: "attention_required", terminal: { runId, observation: { state: "running" }, nativeWindow: grouped, ...terminal } });
  assert.equal(nativeTabFocusUnavailable(reply({}), runId), true);
  assert.equal(nativeTabFocusUnavailable(reply({ nativeWindow: { mode: "desktop_tabs", canFocus: true, code: null } }), runId), true,
    "a new run whose selection failed is not a failed launch");
  for (const [result, clicked] of [[reply({ runId: laterRunId }), runId], [reply({}), null], [reply({ observation: { state: "exited" } }), runId],
    [reply({ nativeWindow: { mode: "independent", canFocus: true, code: null } }), runId], [{ ...reply({}), action: "launched" }, runId]])
    assert.equal(nativeTabFocusUnavailable(result, clicked), false, JSON.stringify([result.action, result.terminal, clicked]));
});

function storage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}
const lost = () => new TypeError("Failed to fetch");
const refused = (status, code, message = "server wording") => Object.assign(new Error(message), { status, code });
// The panel's own translator over its real table; other modules' tables are not needed here.
function translator(language) {
  const from = app.indexOf("const translations = {"), to = app.indexOf("const locale =", from);
  assert.ok(from >= 0 && to > from, "Missing panel translations");
  const others = ["workDeletion", "conversation", "recovery", "diagnostic", "nativeApproval"].map(name => [`${name}Translations`, {}]);
  return vm.runInContext(`${app.slice(from, to)}\nt;`, vm.createContext({ language, appTranslations, geminiWebTranslations, incidentTranslations, ...Object.fromEntries(others) }));
}

// The production create, contact and open handlers run against queued server replies.
// Every call is recorded, so a retry, reopen or recreation shows up in the assertions.
function harness({ saved = storage(), remembered = storage(), records = [], t = text => text } = {}) {
  const calls = [], replies = [], touched = [], flags = { readOnly: false };
  let refreshes = 0;
  const reply = (kind, target, body) => {
    calls.push({ kind, target, body: structuredClone(body) });
    assert.ok(replies.length, `unexpected ${kind} request`);
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return structuredClone(next);
  };
  const field = (value = "") => ({ value, checked: false, disabled: false });
  const fields = { agentType: field("claude"), channelId: field("fixture-channel"), cwd: field("  D:/fixture  "), title: field(""), model: field(""),
    autoReceive: field(), recover: field(), channelDiagnostics: field(), effort: field(""), permissionMode: field(""),
    sandbox: field("workspace-write"), fullAccess: field(), autoCompactTokens: field(""), nativeContact: field() };
  let submitted;
  const element = () => ({ hidden: false, disabled: false, open: false, textContent: "", errorClass: false,
    classList: { toggle(name, on) { if (name === "form-error") this.owner.errorClass = Boolean(on); } } });
  const stub = () => { const value = element(); value.classList.owner = value; return value; };
  const makeCard = (item) => ({ record: item, open: {}, quit: { pendingKey: `close:${item.project}/${item.id}` },
    windowGroup: { pendingKey: `window-group:${item.project}/${item.id}` }, configure: { pendingKey: `configure:${item.project}/${item.id}` },
    contactAction: { pendingKey: `native-contact:${item.project}/${item.id}` }, sessionAction: {}, historyAction: {}, desktopAction: {}, takeover: {},
    dirty: false, revision: item.revision, node: stub(), button: stub(), contact: stub(), contactSummary: stub(), contactDetail: stub(),
    contactReason: stub(), contactHint: stub(), contactOn: stub(), contactOff: stub(), contactFeedback: stub() });
  let sequence = 0;
  const context = vm.createContext({ t, isReadOnly: () => flags.readOnly, crypto: { randomUUID: () => `request-${++sequence}` },
    pendingStore: terminalPending(scope, saved), terminalPending, window: { localStorage: remembered, sessionStorage: saved },
    creation: { pendingKey: "create" }, cards: new Map(), catalog: null, makeCard, structuredClone,
    createForm: { elements: fields, addEventListener(type, listener) { if (type === "submit") submitted = listener; } },
    creationStartup: { read: () => ({ mode: "saved" }), set() {} }, directorySelection: { controller: null },
    countRefresh: () => { refreshes += 1; },
    efforts: { claude: ["low", "medium", "high"] }, modes: ["default"], preferenceOptions: (control, values, value) => { control.value = value ?? ""; },
    paintCreation() {}, loadChannels: async () => {}, hiddenCard: () => false, server: { records },
    panel: { touch: (...value) => touched.push(value) },
    createTerminal: async input => reply("create", null, input),
    configureTerminalNativeContact: async (target, input) => reply("contact", target, input),
    openTerminal: async (target, input) => reply("open", target, input) });
  vm.runInContext([
    section("const diagnosticsClient =", "function preferenceOptions("),
    section("const confirmedRefusals", "function requireTerminalResult"),
    section("function requireTerminalResult", "export function desktopContextSources"),
    section("// Native contact shares only one Claude window", "export function createCliControls(").replace(/^export /gm, ""),
    "let creationRecoveryEnabled = true;",
    section("  let directoryScope = null;", "  const directorySelection"),
    section("  const adoptCatalog = ", "  const recoveredMessage"),
    section("  const feedback = (element, message, failed = false) => {", "  const channelName"),
    section("  const recoveredMessage = ", "  function fillChannels("),
    section("  async function submit(", "  function paintDefaults("),
    section('  createForm.addEventListener("submit"', "  const statusLabels = {"),
    section("  const actionMessage = (result) => {", "  async function saveDesktopContext("),
    section("  // Returns the confirmed action, or null", "  function paintCard(card) {"),
    // The real start of paintCard, then only the controls this fixture renders.
    section("  function paintCard(card) {", "    // Whether a matching row fits in the recent list"),
    `    card.button.disabled = card.open.busy || card.contactAction.busy || card.contactAction.uncertain || (!item.canOpen && !card.open.uncertain);
    paintNativeContact(card);
  }
  function updateCard(item) {
    let card = cards.get(terminalKey(item));
    if (card && item.revision < card.record.revision) return card;
    if (!card) { card = makeCard(item); cards.set(terminalKey(item), card); }
    card.record = structuredClone(item);
    paintCard(card);
    return card;
  }
  async function loadTerminals() { countRefresh(); for (const item of server.records) updateCard(item); }
  globalThis.api = { updateCard, paintCard, openCard, setNativeContact, recoverCreation, adoptCatalog };`,
  ].join("\n"), context);
  return { calls, replies, touched, flags, fields, context, api: context.api, server: context.server, saved, remembered,
    refreshes: () => refreshes,
    create: () => submitted({ preventDefault() {} }), card: () => context.cards.get(`fixture/${id}`) };
}

test("choosing native contact creates the window closed, links it from that receipt, then opens the newest revision", async () => {
  assert.match(source, /contactAction: \{ pendingKey: `native-contact:\$\{terminalKey\(record\)\}` \}/);
  const h = harness();
  h.fields.nativeContact.checked = true;
  h.fields.title.value = " Contact window ";
  const created = record({ revision: 1, nativeSessionId: null, runId: null, observation: { state: "idle" } });
  const linked = { ...created, revision: 2, nativeContact: contact("enabled", { version: laterVersion }) };
  const launched = { ...linked, revision: 3, runId: laterRunId, observation: { state: "starting" }, canConfigure: false,
    nativeContact: contact("enabled", { version: laterVersion, canConfigure: false }) };
  h.replies.push({ terminal: created, action: "created", duplicate: false }, { terminal: linked, action: "native_contact_enabled", duplicate: false },
    { terminal: launched, action: "launched" });
  await h.create();
  assert.deepEqual(h.calls.map(call => call.kind), ["create", "contact", "open"]);
  assert.deepEqual(h.calls[0].body, { agentType: "claude", channelId: "fixture-channel", channelMode: "fixed", cwd: "D:/fixture", title: "Contact window", recover: false,
    autoReceive: false, permissionMode: null, autoCompactTokens: null, startup: { mode: "saved" }, deferOpen: true, requestScope: scope, requestId: "request-1" });
  assert.deepEqual(h.calls[1], { kind: "contact", target: id, body: { project: "fixture", expectedRevision: 1, expectedNativeSessionId: null,
    expectedRunId: null, expectedNativeContactVersion: version, enabled: true, requestId: "request-2" } });
  assert.deepEqual(h.calls[2], { kind: "open", target: id, body: { project: "fixture", expectedRevision: 2, requestId: "request-3" } });
  assert.deepEqual([h.context.creation.message, h.context.creation.failed], ["CLI window created with native contact on.", false]);
  assert.equal(h.context.pendingStore.read("create"), null);
  assert.equal(h.context.pendingStore.read(`native-contact:fixture/${id}`), null);
  const card = h.card();
  assert.equal(card.record.revision, 3);
  assert.equal(card.contactFeedback.textContent, "Native contact on: this window's sessions folder is linked for the next launch.");
  // While the new run is open, its folder cannot change.
  assert.deepEqual([card.contactOff.hidden, card.contactOff.disabled, card.contactOn.hidden], [false, true, true]);
  assert.equal(card.contactReason.textContent, "Wait for this CLI window to exit before changing native contact.");
  assert.equal(h.refreshes(), 1, "deferred create avoids blocking loadTerminals refreshes between contact and open");
});

test("without the choice, a Claude or Codex window is created and opened as before", async () => {
  for (const agentType of ["claude", "codex"]) {
    const h = harness();
    h.fields.agentType.value = agentType;
    // A leftover tick from a Claude form never defers a Codex window.
    h.fields.nativeContact.checked = agentType === "codex";
    const item = agentType === "claude" ? record({ revision: 1 }) : record({ revision: 1, agentType, nativeContact: undefined });
    h.replies.push({ terminal: item, action: "launched", duplicate: false });
    await h.create();
    assert.deepEqual(h.calls.map(call => call.kind), ["create"]);
    assert.equal(Object.hasOwn(h.calls[0].body, "deferOpen"), false);
    assert.deepEqual([h.context.creation.message, h.context.creation.failed], ["CLI window created.", false]);
    assert.equal(h.card().contact.hidden, agentType === "codex");
    const { sandbox, approvalPolicy } = h.calls[0].body;
    assert.deepEqual([sandbox, approvalPolicy], agentType === "codex" ? ["workspace-write", "on-request"] : [undefined, undefined]);
  }
});

test("only a confirmed creation remembers its directory, and an uncertain retry keeps the original request", async () => {
  const h = harness(), key = `cli-link.last-create-directory.${scope}`;
  h.remembered.setItem(key, "D:/previous");
  h.replies.push(refused(400, "invalid_workspace"));
  await h.create();
  assert.equal(h.remembered.getItem(key), "D:/previous", "a rejected directory is never remembered");
  h.replies.push(lost());
  await h.create();
  assert.equal(h.remembered.getItem(key), "D:/previous", "an unknown result is not a successful creation");
  const sent = h.calls.at(-1).body;
  h.fields.cwd.value = "D:/later-edit";
  h.replies.push({ terminal: record({ revision: 1 }), action: "launched", duplicate: true });
  await h.create();
  assert.deepEqual(h.calls.at(-1).body, sent);
  assert.equal(h.remembered.getItem(key), "D:/fixture");
});

test("the remembered directory respects panel scope, typed input and recovered requests, and is optional", async () => {
  const remembered = storage(), key = `cli-link.last-create-directory.${scope}`;
  remembered.setItem(key, "D:/last-success");
  const reload = harness({ remembered });
  reload.fields.cwd.value = "";
  reload.api.adoptCatalog({ revision: 1, terminalRequestScope: scope });
  assert.equal(reload.fields.cwd.value, "D:/last-success");
  reload.fields.cwd.value = "D:/typed";
  reload.api.adoptCatalog({ revision: 2, terminalRequestScope: scope });
  assert.equal(reload.fields.cwd.value, "D:/typed");

  const other = harness({ remembered });
  other.fields.cwd.value = "";
  other.api.adoptCatalog({ revision: 1, terminalRequestScope: "b".repeat(64) });
  assert.equal(other.fields.cwd.value, "");

  const pending = harness({ remembered });
  pending.fields.cwd.value = "";
  pending.context.pendingStore.write("create", { requestId: "pending", requestScope: scope, agentType: "claude", cwd: "D:/pending" });
  pending.api.adoptCatalog({ revision: 1, terminalRequestScope: scope });
  assert.equal(pending.fields.cwd.value, "D:/pending");
  assert.equal(pending.context.creation.uncertain, true);

  const blocked = harness({ remembered: { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } } });
  blocked.fields.cwd.value = "";
  blocked.api.adoptCatalog({ revision: 1, terminalRequestScope: scope });
  blocked.fields.cwd.value = "D:/manual";
  blocked.replies.push({ terminal: record({ revision: 1 }), action: "launched" });
  await blocked.create();
  assert.equal(blocked.context.creation.failed, false, "a preference write cannot turn success into an uncertain request");
});

test("a refused or unknown contact step keeps the window closed and never retries it on its own", async () => {
  const created = record({ revision: 1, nativeSessionId: null, runId: null, observation: { state: "idle" } });
  const h = harness({ records: [{ ...created, revision: 2, nativeContact: stuck("blocked", "native_contact_directory_not_empty") }] });
  h.fields.nativeContact.checked = true;
  h.replies.push({ terminal: created, action: "created", duplicate: false }, refused(409, "native_contact_directory_not_empty"));
  await h.create();
  assert.deepEqual(h.calls.map(call => call.kind), ["create", "contact"]);
  assert.deepEqual([h.context.creation.message, h.context.creation.failed], ["Window created and not opened. Check native contact in the window's settings.", true]);
  const card = h.card();
  assert.equal(card.contact.open, true);
  // The bilingual explanation replaces the server's internal wording, and it is not repeated as state text.
  assert.equal(card.contactFeedback.textContent, nativeContactMessages.native_contact_directory_not_empty);
  assert.equal(card.contactFeedback.errorClass, true);
  assert.deepEqual([card.contactAction.request, card.contactOn.hidden, card.contactOff.hidden, card.contactDetail.hidden], [null, true, true, true]);

  const unknown = harness();
  unknown.fields.nativeContact.checked = true;
  unknown.replies.push({ terminal: created, action: "created", duplicate: false }, lost());
  await unknown.create();
  assert.deepEqual(unknown.calls.map(call => call.kind), ["create", "contact"]);
  assert.equal(unknown.context.creation.failed, true);
  const pending = unknown.card();
  assert.equal(pending.contactAction.uncertain, true);
  assert.equal(pending.contactFeedback.textContent, "Submission is unconfirmed. Confirm the same request before making changes.");
  assert.deepEqual([pending.contactOn.textContent, pending.contactOn.disabled, pending.contactOff.hidden], ["Retry confirmation", false, true]);
  assert.equal(unknown.context.pendingStore.read(`native-contact:fixture/${id}`).requestId, "request-2");
  // Confirming is the user's choice, it replays the same request, and it still does not open the window.
  unknown.replies.push({ terminal: { ...created, revision: 2, nativeContact: contact("enabled") }, action: "native_contact_enabled", duplicate: true });
  assert.equal(await unknown.api.setNativeContact(pending, true), true);
  assert.deepEqual(unknown.calls.map(call => call.kind), ["create", "contact", "contact"]);
  assert.deepEqual(unknown.calls[2].body, unknown.calls[1].body);
});

test("a creation receipt that is not plainly off, or a replayed creation, stops before any contact step", async () => {
  const created = record({ revision: 1, observation: { state: "idle" } });
  for (const result of [{ terminal: { ...created, nativeContact: contact("legacy_link") }, action: "created", duplicate: false },
    { terminal: { ...created, nativeContact: undefined }, action: "created", duplicate: false },
    { terminal: { ...created, revision: 3, nativeContact: contact("enabled") }, action: "native_contact_enabled", duplicate: true }]) {
    const h = harness();
    h.fields.nativeContact.checked = true;
    h.replies.push(result);
    await h.create();
    assert.deepEqual(h.calls.map(call => call.kind), ["create"], result.action);
    assert.equal(h.context.creation.message, result.duplicate ? "Window created. Check native contact and launch status on its card."
      : "Window created and not opened. Check native contact in the window's settings.");
    assert.deepEqual([h.context.creation.failed, h.context.creation.request], [true, null], "the confirmed creation is never resent");
  }
});

test("a server without deferred creation refuses it locally, so nothing was created, opened or resent", async () => {
  const h = harness();
  h.fields.nativeContact.checked = true;
  h.replies.push(refused(400, undefined, "Invalid local control request"));
  await h.create();
  assert.deepEqual(h.calls.map(call => call.kind), ["create"]);
  assert.deepEqual([h.context.creation.message, h.context.creation.uncertain, h.context.creation.request], ["Invalid local control request", false, null]);
  assert.equal(h.context.cards.size, 0);
});

test("once contact is on, an unknown, unfinished or unavailable launch stays on the card without another try", async () => {
  const created = record({ revision: 1, nativeSessionId: null, runId: null, observation: { state: "idle" } });
  const linked = { terminal: { ...created, revision: 2, nativeContact: contact("enabled") }, action: "native_contact_enabled", duplicate: false };
  for (const outcome of [lost(), { terminal: { ...created, revision: 3, observation: { state: "unknown" } }, action: "attention_required" }]) {
    const h = harness();
    h.fields.nativeContact.checked = true;
    h.replies.push({ terminal: created, action: "created", duplicate: false }, linked, outcome);
    await h.create();
    assert.deepEqual(h.calls.map(call => call.kind), ["create", "contact", "open"]);
    assert.deepEqual([h.context.creation.message, h.context.creation.failed], ["Native contact is on. Check the window's card for its launch status.", true]);
    assert.equal(h.card().open.failed, true);
  }
  const closed = harness();
  closed.fields.nativeContact.checked = true;
  closed.replies.push({ terminal: created, action: "created", duplicate: false }, { ...linked, terminal: { ...linked.terminal, canOpen: false } });
  await closed.create();
  assert.deepEqual(closed.calls.map(call => call.kind), ["create", "contact"], "a window that cannot open now is not opened");
  assert.equal(closed.context.creation.message, "Native contact is on. Check the window's card for its launch status.");
});

test("an unconfirmed contact change keeps one request across retries and a reload", async () => {
  const saved = storage(), h = harness({ saved });
  const card = h.api.updateCard(record());
  h.replies.push(lost());
  assert.equal(await h.api.setNativeContact(card, true), false);
  const request = { project: "fixture", expectedRevision: 4, expectedNativeSessionId: sessionId, expectedRunId: runId,
    expectedNativeContactVersion: version, enabled: true, requestScope: scope, requestId: "request-1" };
  assert.deepEqual(h.context.pendingStore.read(`native-contact:fixture/${id}`), request);
  assert.equal(Object.hasOwn(h.calls[0].body, "requestScope"), false);
  assert.doesNotMatch(card.contactFeedback.textContent, /^Native contact (on|off)/);
  // A later projection does not replace the request that may already have reached the server.
  h.api.updateCard(record({ revision: 5, nativeContact: contact("unconfirmed", { version: laterVersion }) }));
  assert.deepEqual([card.contactOn.textContent, card.contactOff.hidden, card.contactDetail.hidden], ["Retry confirmation", true, true]);

  const reloaded = harness({ saved }), restored = reloaded.api.updateCard(record({ revision: 5, nativeContact: contact("unconfirmed", { version: laterVersion }) }));
  assert.deepEqual([restored.contactAction.uncertain, restored.contact.open, restored.contactOn.textContent], [true, true, "Retry confirmation"]);
  assert.equal(restored.button.disabled, true, "Open waits for the recovered contact request on the first paint");
  assert.equal(restored.contactFeedback.textContent, "Submission is unconfirmed. Confirm the same request before making changes.");
  reloaded.replies.push({ terminal: record({ revision: 6, nativeContact: contact("enabled", { version: laterVersion }) }), action: "native_contact_enabled", duplicate: true });
  assert.equal(await reloaded.api.setNativeContact(restored, true), true);
  assert.deepEqual(reloaded.calls[0].body, h.calls[0].body);
  assert.equal(reloaded.context.pendingStore.read(`native-contact:fixture/${id}`), null);
});

test("a conflict or unconfirmed refusal refreshes the card; only a new click sends a new request with the new version", async () => {
  for (const [code, state, shown] of [["native_contact_version_conflict", "disabled", nativeContactMessages.native_contact_version_conflict],
    ["native_contact_identity_conflict", "disabled", nativeContactMessages.native_contact_identity_conflict],
    ["native_contact_operation_unconfirmed", "unconfirmed", nativeContactMessages.native_contact_operation_unconfirmed],
    ["terminal_revision_conflict", "disabled", "Window settings changed. Refresh before trying again."]]) {
    const refreshed = record({ revision: 5, nativeContact: contact(state, { version: laterVersion }) });
    const h = harness({ records: [refreshed] }), card = h.api.updateCard(record());
    h.replies.push(refused(409, code, "Window settings changed. Refresh before trying again."));
    assert.equal(await h.api.setNativeContact(card, true), false, code);
    assert.deepEqual([card.contactAction.request, card.contactAction.uncertain, card.record.revision], [null, false, 5], code);
    assert.equal(card.contactFeedback.textContent, shown, code);
    assert.equal(card.contactDetail.hidden, true, "the refusal is not repeated as state text");
    assert.deepEqual([card.contactOn.hidden, card.contactOn.disabled, card.contactOn.textContent], [false, false, "Turn on native contact"], code);
    h.replies.push({ terminal: record({ revision: 6, nativeContact: contact("enabled", { version: laterVersion }) }), action: "native_contact_enabled", duplicate: false });
    assert.equal(await h.api.setNativeContact(card, true), true, code);
    assert.deepEqual(h.calls.map(call => [call.body.requestId, call.body.expectedRevision, call.body.expectedNativeContactVersion]),
      [["request-1", 4, version], ["request-2", 5, laterVersion]], code);
  }
});

test("an unconfirmed state reloaded with no pending change asks for a check in both languages and names no outcome", async () => {
  for (const [language, summary, detail, on, off] of [
    ["en", "Native contact: Result unknown",
      "The result of the last change is unconfirmed. Refresh and check the current state before deciding whether to confirm.",
      "Turn on native contact", "Turn off native contact"],
    ["zh", "原生联络：结果未确认", "上次操作结果未确认；请刷新并核对当前状态，再决定是否确认。", "开启原生联络", "关闭原生联络"]]) {
    // A fresh panel: the request that left this state is not in this browser's storage.
    const h = harness({ t: translator(language) });
    const card = h.api.updateCard(record({ revision: 5, nativeContact: contact("unconfirmed", { version: laterVersion }) }));
    assert.equal(card.contactAction.request ?? null, null, language);
    assert.deepEqual([card.contactSummary.textContent, card.contactDetail.hidden, card.contactDetail.textContent, card.contactFeedback.hidden],
      [summary, false, detail, true], language);
    // Either choice is a new confirmation; nothing offers to repeat the lost request.
    assert.deepEqual([card.contactOn, card.contactOff].map(button => [button.hidden, button.disabled, button.textContent]),
      [[false, false, on], [false, false, off]], language);
    for (const text of [card.contactSummary.textContent, card.contactDetail.textContent])
      assert.doesNotMatch(text, /left as|unchanged|preserved|rolled back|is (on|off)\b|原样|未动|未改变|已保留|已回滚|已开启|已关闭/, language);
    assert.equal(h.calls.length, 0, "showing the state sends nothing");
    h.replies.push({ terminal: record({ revision: 6, nativeContact: contact("disabled", { version: laterVersion }) }), action: "native_contact_disabled", duplicate: false });
    assert.equal(await h.api.setNativeContact(card, false), true, language);
    assert.deepEqual([h.calls[0].body.requestId, h.calls[0].body.expectedRevision, h.calls[0].body.expectedNativeContactVersion, h.calls[0].body.enabled],
      ["request-1", 5, laterVersion, false], language);
  }
});

test("a receipt for a different change is not taken as confirmation", async () => {
  const h = harness(), card = h.api.updateCard(record());
  h.replies.push({ terminal: record({ revision: 5 }), action: "native_contact_disabled", duplicate: false });
  assert.equal(await h.api.setNativeContact(card, true), false);
  assert.deepEqual([card.contactAction.uncertain, card.record.revision, card.contactOn.textContent], [true, 4, "Retry confirmation"]);
  assert.doesNotMatch(card.contactFeedback.textContent, /^Native contact (on|off)/);
});

test("contact choices stay disabled while the window runs, the panel is read only, or another action is unresolved", async () => {
  // Open and Save also wait for a contact change in flight or unconfirmed.
  for (const control of ["button", "save"])
    assert.match(source.split(/\r?\n/).find(line => line.trimStart().startsWith(`card.${control}.disabled =`)), /card\.contactAction\.busy \|\| card\.contactAction\.uncertain/);
  const h = harness(), card = h.api.updateCard(record({ observation: { state: "running" } }));
  assert.deepEqual([card.contactOn.disabled, card.contactReason.textContent], [true, "Wait for this CLI window to exit before changing native contact."]);
  assert.equal(await h.api.setNativeContact(card, true), false);
  h.api.updateCard(record({ revision: 5 }));
  h.flags.readOnly = true;
  h.api.paintCard(card);
  assert.equal(card.contactOn.disabled, true);
  assert.equal(await h.api.setNativeContact(card, true), false);
  h.flags.readOnly = false;
  const store = h.context.pendingStore;
  h.context.pendingStore = null;
  h.api.paintCard(card);
  assert.equal(card.contactOn.disabled, true, "without saved request storage a change cannot be confirmed later");
  h.context.pendingStore = store;
  for (const [name, state] of [["open", { uncertain: true }], ["configure", { busy: true }], ["sessionAction", { uncertain: true }], ["historyAction", { request: {} }]]) {
    Object.assign(card[name], state);
    h.api.paintCard(card);
    assert.equal(card.contactOn.disabled, true, name);
    for (const key of Object.keys(state)) delete card[name][key];
  }
  h.api.paintCard(card);
  assert.equal(card.contactOn.disabled, false);
  assert.deepEqual(h.calls, []);
});

test("a contact change never carries a title and leaves AI naming and unsaved settings alone", async () => {
  const h = harness(), card = h.api.updateCard(record());
  Object.assign(card, { dirty: true, titleDirty: false });
  h.replies.push({ terminal: record({ revision: 5, title: "Newer AI title", nativeContact: contact("enabled") }), action: "native_contact_enabled", duplicate: false });
  assert.equal(await h.api.setNativeContact(card, true), true);
  assert.deepEqual(Object.keys(h.calls[0].body).sort(), ["enabled", "expectedNativeContactVersion", "expectedNativeSessionId", "expectedRevision",
    "expectedRunId", "project", "requestId"]);
  assert.deepEqual([card.titleDirty, card.dirty, card.record.title, card.record.titleSource], [false, true, "Newer AI title", "ai"]);
});

test("a grouped tab click describes the manual tab step, never focus or a failed launch, and the note ends with that run", async () => {
  const grouped = { mode: "desktop_tabs", canFocus: false, code: "native_tab_focus_unavailable", message: "server text" };
  const running = record({ observation: { state: "running" }, canConfigure: false, nativeWindow: grouped,
    nativeContact: contact("enabled", { canConfigure: false }) });
  const h = harness(), card = h.api.updateCard(running);
  h.replies.push({ terminal: { ...running, revision: 5 }, action: "attention_required" });
  assert.equal(await h.api.openCard(card), "attention_required");
  assert.deepEqual(h.calls, [{ kind: "open", target: id, body: { project: "fixture", expectedRevision: 4, requestId: "request-1" } }]);
  assert.deepEqual([card.open.message, card.open.failed, card.open.notice], [nativeTabFocusNotice, false, true]);
  assert.doesNotMatch(nativeTabFocusNotice, /brought to front|launch needs confirmation|group|index/i);
  assert.deepEqual(h.touched, [["terminals", `terminal:fixture:${id}`]]);
  h.api.updateCard({ ...running, revision: 6, observation: { state: "exited" } });
  assert.deepEqual([card.open.notice, card.open.message], [false, null]);

  // A grouped launch that started a different run is still an unconfirmed launch.
  h.replies.push({ terminal: { ...running, revision: 7, runId: laterRunId, observation: { state: "starting" } }, action: "attention_required" });
  await h.api.openCard(card);
  assert.deepEqual([card.open.message, card.open.failed, card.open.notice],
    ["Window launch needs confirmation. Check the window before retrying.", true, false]);
});

test("a reloaded deferred creation keeps its choice and confirms the same request without opening anything", async () => {
  const saved = storage(), h = harness({ saved });
  h.fields.nativeContact.checked = true;
  h.replies.push(lost());
  await h.create();
  assert.equal(h.context.creation.uncertain, true);
  const reloaded = harness({ saved });
  reloaded.api.recoverCreation();
  assert.equal(reloaded.fields.nativeContact.checked, true);
  reloaded.replies.push({ terminal: record({ revision: 3, nativeContact: contact("enabled") }), action: "native_contact_enabled", duplicate: true });
  await reloaded.create();
  assert.deepEqual(reloaded.calls.map(call => call.kind), ["create"]);
  assert.deepEqual(reloaded.calls[0].body, h.calls[0].body);
  assert.equal(reloaded.context.creation.message, "Window created. Check native contact and launch status on its card.");
  assert.equal(reloaded.context.pendingStore.read("create"), null);
});

test("independent window display failures describe focus instead of suggesting a failed launch", async () => {
  const running = record({ observation: { state: "running" }, canConfigure: false,
    nativeWindow: { mode: "independent", canFocus: true, code: null, message: null } });
  const h = harness(), card = h.api.updateCard(running);
  h.replies.push({ terminal: { ...running, revision: 5 }, action: "attention_required" });
  await h.api.openCard(card);
  assert.deepEqual([card.open.message, card.open.failed, card.open.notice], [nativeWindowFocusNotice, true, true]);
  assert.deepEqual(h.calls.map(call => call.kind), ["open"], "no repeat or fallback launch is sent");
  h.api.updateCard({ ...running, revision: 6, observation: { state: "exited" } });
  assert.deepEqual([card.open.notice, card.open.message], [false, null]);
  const response = (terminal, action = "attention_required") => ({ action, terminal: { ...running, ...terminal } });
  assert.equal(nativeWindowFocusUnavailable(response({}), runId), true);
  for (const reply of [response({ runId: laterRunId }), response({ observation: { state: "exited" } }),
    response({ nativeWindow: { mode: "desktop_tabs" } }), response({}, "launched")])
    assert.equal(nativeWindowFocusUnavailable(reply, runId), false);
  assert.equal(nativeWindowFocusUnavailable(response({}), null), false);
});

test("every contact and tab message has a Chinese line and names no path, address or secret", () => {
  const texts = new Set([...Object.values(nativeContactMessages), nativeTabFocusNotice, nativeWindowFocusNotice, "Native contact: Result unknown",
    "Native contact with other Claude windows", "Turn on native contact", "Turn off native contact", "Confirm existing link",
    "Shares only this window's native sessions folder, so Claude windows on this computer can find each other. CLI Link does not confirm native message delivery.",
    "Native contact on: this window's sessions folder is linked for the next launch.", "Native contact off: this window uses its own sessions folder.",
    "Window created and not opened. Check native contact in the window's settings.", "Window created. Check native contact and launch status on its card.",
    "CLI window created with native contact on.", "Native contact is on. Check the window's card for its launch status."]);
  for (const state of ["disabled", "enabled", "legacy_link", "unconfirmed", "blocked", "unavailable"])
    for (const overrides of [{}, { observation: { state: "running" } }, { session: { state: "archived" } }, { revision: 0 }]) {
      const view = nativeContactView(record({ nativeContact: contact(state, ["blocked", "unavailable"].includes(state) ? { code: "unknown_code" } : {}), ...overrides }));
      for (const text of [view.summary, view.detail, view.reason]) if (text) texts.add(text);
    }
  const lines = app.split(/\r?\n/);
  for (const text of texts) {
    const key = JSON.stringify(text) + ":";
    const line = lines.find(entry => entry.trim().startsWith(key));
    assert.ok(line, `missing Chinese line: ${text}`);
    assert.match(line.trim().slice(key.length), /[一-鿿]/, text);
    assert.ok(source.includes(JSON.stringify(text)) || html.includes(`data-i18n="${text}"`), `unused message: ${text}`);
    for (const value of [text, line])
      assert.doesNotMatch(value, /[A-Za-z]:[\\/]|https?:|\/api\/|token|secret|credential|[0-9a-f]{32}/i, text);
  }
  assert.ok(app.includes(JSON.stringify(nativeTabFocusNotice) + ": \"当前无法核验此 CLI 标签的精确聚焦，请在 Windows Terminal 中手动选择对应标签；不会重复启动或关闭现有运行。\""),
    "the tab notice matches the server's Chinese wording");
  assert.match(html, /<input name="nativeContact" type="checkbox" role="switch" \/>/, "the create choice is off by default");
});
