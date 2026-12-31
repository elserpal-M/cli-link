import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { appTranslations, geminiWebTranslations } from "./support/app-translations.mjs";

// The new-window sheet as the page builds it: the real markup, translations,
// paintCreation, startup choices and sheet wiring, on inert stand-ins. Nothing
// here opens a CLI, reads a channel or calls the panel service.
const read = file => readFile(new URL("../web/" + file, import.meta.url), "utf8");
const [html, app, cli, guard, diagnostics, startup, incidents] = await Promise.all(
  ["index.html", "app.js", "cli-controls.js", "recovery-guard.js", "channel-diagnostics.js", "startup-options.js", "guard-incidents.js"].map(read));
function between(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0 && source.indexOf(start, from + 1) < 0, start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, end);
  return source.slice(from, to);
}
const sheets = (await read("sheets.js")).replace(/^export /gm, "");
const form = between(html, '<form id="terminal-create-form"', "</form>");
// The start tag that carries a marker, with quoted values blanked so a hover
// text cannot pass for an attribute.
function tag(source, marker) {
  const at = source.indexOf(marker);
  assert.ok(at >= 0 && source.indexOf(marker, at + 1) < 0, marker);
  return source.slice(source.lastIndexOf("<", at), source.indexOf(">", at) + 1);
}
const bare = text => text.replace(/"[^"]*"/g, '""');
const startsHidden = marker => / hidden[ />]/.test(bare(tag(html, marker)));
const keys = (source, attribute) => [...source.matchAll(new RegExp(` ${attribute}="([^"]+)"`, "g"))].map(match => match[1]);
function translator(language) {
  const table = (source, name) => between(source, `export const ${name} = {`, "};").slice(7) + "};";
  const others = ["workDeletion", "conversation", "nativeApproval"].map(name => `const ${name}Translations = {};`);
  return vm.runInContext([...others, table(guard, "recoveryTranslations"), table(diagnostics, "diagnosticTranslations"),
    table(incidents, "incidentTranslations"),
    between(app, "const translations = {", "const locale ="), "t;"].join(String.fromCharCode(10)),
  vm.createContext({ language, appTranslations, geminiWebTranslations }));
}
const zh = translator("zh");

// paintCreation and its switch listeners against stand-in fields. Each element
// starts as the markup leaves it.
function creationForm({ language = "en", queue = false, client = "all", savedRequest = null, storageUnavailable = false } = {}) {
  const field = (value = "") => {
    const listeners = new Map();
    return { value, checked: false, disabled: false, placeholder: "", dataset: {},
      addEventListener(type, listener) { listeners.set(type, listener); }, emit(type) { listeners.get(type)?.(); } };
  };
  const fields = Object.fromEntries(["agentType", "channelId", "cwd", "model", "title", "autoReceive", "recover", "effort", "permissionMode",
    "fullAccess", "autoCompactTokens", "channelDiagnostics", "nativeContact"].map(name => [name, field()]));
  fields.agentType.value = "claude";
  fields.sandbox = field("workspace-write");
  const ids = ["terminal-auto-receive-field", "terminal-auto-receive-hint", "terminal-recover-hint", "terminal-diagnostics-field",
    "terminal-native-contact-field", "terminal-permission-field", "terminal-full-access-field", "terminal-full-access-warning", "terminal-effort-hint",
    "terminal-sandbox-field", "terminal-sandbox-warning",
    "terminal-create-submit", "terminal-create-feedback", "terminal-directory-picker", "terminal-directory-picker-label", "terminal-directory-feedback", "terminal-connection-client", "terminal-connection-preview"];
  const nodes = new Map(ids.map(id => [`#${id}`, { hidden: startsHidden(`id="${id}"`), title: "", textContent: "", disabled: false, value: "codex", dataset: {},
    setAttribute() {} }]));
  const $ = selector => { assert.ok(nodes.has(selector), `unexpected element ${selector}`); return nodes.get(selector); };
  const action = { pendingKey: "create" };
  const context = vm.createContext({ $, t: translator(language), isReadOnly: () => false,
    pendingStore: { read() { if (storageUnavailable) throw new Error("fixture storage unavailable"); return savedRequest; } },
    createForm: { elements: fields, querySelectorAll: () => Object.values(fields) }, sharedSettings: {}, openSharedFallback() {},
    creation: action, creationChannels: new Map(), catalog: { codexQueueAvailable: queue }, directorySelection: { controller: null },
    clientFilter: client, CLI_CLIENTS: ["claude", "codex"],
    chooseCreationChannel: (_catalog, type) => `${type}-channel`, fillChannels: (select, _type, selected) => { select.value = selected; },
    compatible: type => [{ id: `${type}-channel`, model: "" }], feedback() {}, efforts: { claude: ["high", "max"], codex: ["high", "xhigh"] }, modes: [],
    preferenceOptions() {}, creationStartup: { paint() {}, set() {} } });
  vm.runInContext(["let creationRecoveryEnabled = true, creationReceiveEnabled = true, creationVersion = 0;",
    between(cli, "const diagnosticsClient =", "function preferenceOptions("),
    between(cli, "  const automaticChannel =", "  // Cards the user"),
    between(cli, "  const recoveredMessage =", "  function recoverConfiguration("),
    between(cli, "  function paintCreation() {", "  for (const event of"),
    between(cli, "  function changeCreationClient(type)", '  createForm.elements.effort.addEventListener'),
    between(cli, '  createForm.elements.recover.addEventListener("change"', "  createForm.elements.channelId.addEventListener"),
    "globalThis.controls = {" + between(cli, "    prepareCreation() {", "    getQuery()") + "};",
    "globalThis.permissions = creationPermissions; globalThis.paint = paintCreation;"].join(String.fromCharCode(10)), context);
  const paint = type => { fields.agentType.value = type; context.paint(); };
  return { fields, paint, action, permissions: () => ({ ...context.permissions(fields) }), controls: context.controls, scope: value => { context.clientFilter = value; }, node: id => $(`#${id}`),
    failStorage: value => { storageUnavailable = value; } };
}

test("the new-window form shows client, directory, channel and a few switches; the rest is folded", () => {
  const order = ['name="agentType"', 'name="sandbox"', 'name="cwd"', 'name="channelId"', 'class="terminal-switches', '<details class="terminal-more'];
  assert.match(tag(form, 'value="workspace-write"'), / selected[ >]/);
  const at = order.map(marker => form.indexOf(marker));
  assert.ok(at.every((value, index) => value >= 0 && (index === 0 || value > at[index - 1])), JSON.stringify(at));
  const names = block => [...block.matchAll(/ name="([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(names(between(form, 'class="terminal-switches', '<details class="terminal-more')),
    ["autoReceive", "recover", "nativeContact", "channelDiagnostics", "fullAccess"]);
  const more = between(form, '<details class="terminal-more', "</details>");
  assert.match(more, /<summary data-i18n="More settings">/);
  assert.deepEqual(names(more), ["title", "model", "effort", "permissionMode", "autoCompactTokens"]);
  assert.ok(more.includes('<div id="terminal-startup-options"></div>'), "startup choices are folded too");
  // A line of text shows only for feedback, an unavailable switch or a risk.
  const lines = [...form.matchAll(/<p[ >][^>]*>|<span[^>]*terminal-switch-note[^>]*>/g)].map(match => match[0]);
  assert.ok(lines.length >= 5, String(lines.length));
  for (const line of lines) assert.match(bare(line), / hidden[ />]/, line);
  // Hover text reads the same before the page translates it.
  for (const key of keys(form, "data-i18n-title"))
    assert.ok(tag(form, `data-i18n-title="${key}"`).includes(` title="${key}"`), key);
});

test("every label and hover text in the sheet has Chinese, with no duplicate footer navigation", () => {
  const sheet = between(html, '<details class="terminal-create">', '<div class="terminal-list-heading');
  const used = new Set(["data-i18n", "data-i18n-title", "data-i18n-placeholder", "data-i18n-aria-label"].flatMap(name => keys(sheet, name)));
  assert.ok(used.size > 20, String(used.size));
  for (const key of used) assert.match(zh(key), /[一-鿿]/, key);
  assert.ok(!form.includes('id="terminal-create-join"'), "create/connect mode tabs replace the duplicate footer link");
  for (const label of ["Add window", "Create new", "Connect existing"]) assert.match(zh(label), /[一-鿿]/);
});
test("each client shows its own switches, and a line appears only when a switch is unavailable or risky", () => {
  const ui = creationForm();
  const shown = () => ["terminal-native-contact-field", "terminal-permission-field", "terminal-diagnostics-field", "terminal-full-access-field"]
    .map(id => !ui.node(id).hidden);
  ui.paint("claude");
  assert.equal(ui.fields.autoReceive.checked, true);
  assert.deepEqual(shown(), [true, true, true, false]);
  assert.equal(ui.fields.channelDiagnostics.disabled, false, "Claude now supports request diagnostics");
  assert.deepEqual([ui.fields.autoReceive.disabled, ui.fields.recover.disabled, ui.fields.recover.checked], [false, false, true]);
  assert.deepEqual([ui.node("terminal-auto-receive-hint").hidden, ui.node("terminal-recover-hint").hidden], [true, true]);
  assert.match(ui.node("terminal-auto-receive-field").title, /^While this Claude session is idle/);

  // Without the native queue, Codex cannot use either switch and says so.
  ui.paint("codex");
  assert.equal(ui.fields.autoReceive.checked, false);
  assert.deepEqual(shown(), [false, false, true, false]);
  assert.deepEqual([ui.fields.autoReceive.disabled, ui.fields.recover.disabled, ui.fields.recover.checked], [true, true, false]);
  assert.deepEqual([ui.node("terminal-auto-receive-hint").hidden, ui.node("terminal-recover-hint").hidden], [false, false]);
  assert.equal(ui.node("terminal-auto-receive-field").title, "");
  assert.match(ui.node("terminal-recover-hint").textContent, /installation, version and path/);
  const unknown = creationForm({ language: "zh", queue: null });
  unknown.paint("codex");
  assert.equal(unknown.fields.recover.disabled, true);
  for (const id of ["terminal-auto-receive-hint", "terminal-recover-hint"]) {
    assert.equal(unknown.node(id).hidden, false);
    assert.equal(unknown.node(id).textContent, "尚未确认是否支持，请刷新渠道后重试。");
  }

  ui.paint("antigravity");
  assert.equal(ui.node("terminal-full-access-field").hidden, false);
  assert.equal(ui.node("terminal-full-access-warning").hidden, true);
  ui.fields.fullAccess.checked = true;
  ui.fields.fullAccess.emit("change");
  assert.equal(ui.node("terminal-full-access-warning").hidden, false);
  ui.paint("antigravity");
  assert.equal(ui.node("terminal-full-access-warning").hidden, false);
  ui.fields.fullAccess.checked = false;
  ui.fields.fullAccess.emit("change");
  assert.equal(ui.node("terminal-full-access-warning").hidden, true);

  const queued = creationForm({ language: "zh", queue: true });
  queued.paint("codex");
  assert.equal(queued.fields.autoReceive.checked, true);
  queued.fields.autoReceive.checked = false;
  queued.fields.autoReceive.emit("change");
  queued.paint("claude");
  queued.paint("codex");
  assert.equal(queued.fields.autoReceive.checked, false, "an explicit opt-out survives client changes and repaint");
  assert.deepEqual([queued.fields.autoReceive.disabled, queued.fields.recover.checked, queued.node("terminal-recover-hint").hidden], [false, true, true]);
  assert.equal(queued.node("terminal-auto-receive-field").title, zh("Use the native queue to remind this Codex session about work and messages. Keep the panel service running; you can close the browser tab."));
  assert.match(queued.node("terminal-auto-receive-field").title, /[一-鿿]/);
});
test("Codex creation keeps access choices separate across clients and repaints", () => {
  const ui = creationForm({ queue: true });
  ui.paint("codex");
  assert.equal(ui.node("terminal-sandbox-field").hidden, false);
  ui.node("terminal-sandbox-warning").textContent = "Full access warning";
  assert.deepEqual(ui.permissions(), { sandbox: "workspace-write", approvalPolicy: "on-request" });
  for (const sandbox of ["danger-full-access", "read-only", "workspace-write"]) {
    ui.fields.sandbox.value = sandbox;
    ui.fields.sandbox.emit("change");
    assert.equal(ui.node("terminal-sandbox-warning").hidden, sandbox !== "danger-full-access");
    assert.equal(ui.fields.sandbox.ariaDescription, sandbox === "danger-full-access" ? "Full access warning" : null);
    ui.paint("antigravity");
    assert.equal(ui.node("terminal-sandbox-field").hidden, true);
    assert.deepEqual(ui.permissions(), { fullAccess: false });
    ui.paint("claude");
    assert.equal(ui.node("terminal-sandbox-field").hidden, true);
    assert.deepEqual(ui.permissions(), { permissionMode: null });
    ui.paint("codex");
    assert.deepEqual(ui.permissions(), { sandbox, approvalPolicy: sandbox === "workspace-write" ? "on-request" : "never" });
  }
});
test("confirming pending Codex creation displays the saved scope and preserves the original request", () => {
  for (const [input, expected] of [[{ fullAccess: false }, "workspace-write"], [{ fullAccess: true }, "danger-full-access"],
    [{ sandbox: "read-only", approvalPolicy: "never" }, "read-only"]]) {
    const savedRequest = { requestId: "fixture-original", agentType: "codex", channelId: "codex-channel", recover: false, autoReceive: false, startup: { mode: "manual" }, ...input };
    const original = structuredClone(savedRequest);
    const ui = creationForm({ client: "claude", savedRequest });
    ui.controls.prepareCreation();
    assert.equal(ui.fields.sandbox.value, expected);
    assert.equal(ui.fields.sandbox.disabled, true);
    assert.equal(ui.action.request, savedRequest);
    assert.deepEqual(savedRequest, original);
  }
});
test("a new-window sheet follows the topbar client and does not carry a different CLI model", () => {
  const ui = creationForm({ client: "claude", queue: true });
  Object.assign(ui.fields.agentType, { value: "codex" });
  ui.fields.cwd.value = "D:/fixture/project";
  ui.fields.title.value = "Draft window";
  ui.fields.model.value = "codex-model-fixture";
  ui.fields.effort.value = "xhigh";
  ui.fields.permissionMode.value = "bypassPermissions";
  ui.fields.autoCompactTokens.value = "200000";
  ui.controls.prepareCreation();
  assert.equal(ui.fields.agentType.value, "claude");
  assert.equal(ui.fields.channelId.value, "claude-channel");
  assert.equal(ui.fields.model.value, "");
  assert.equal(ui.fields.effort.value, "");
  assert.equal(ui.fields.cwd.value, "D:/fixture/project");
  assert.equal(ui.fields.title.value, "Draft window");
  assert.equal(ui.fields.permissionMode.value, "bypassPermissions");
  assert.equal(ui.fields.autoCompactTokens.value, "200000");
  assert.equal(ui.fields.recover.checked, true);
  assert.equal(ui.node("terminal-native-contact-field").hidden, false);
  assert.equal(ui.node("terminal-diagnostics-field").hidden, false);

  ui.fields.model.value = "claude-model-fixture";
  ui.fields.effort.value = "high";
  ui.controls.prepareCreation();
  assert.equal(ui.fields.model.value, "claude-model-fixture", "same-client reopening preserves the draft");
  ui.scope("codex");
  ui.controls.prepareCreation();
  assert.equal(ui.fields.agentType.value, "codex");
  assert.equal(ui.fields.channelId.value, "codex-channel");
  assert.equal(ui.fields.model.value, "");
  assert.equal(ui.fields.effort.value, "high", "a supported effort stays selected");
});
test("all and Desktop scopes keep an explicit CLI choice; changing the form client clears its former model", () => {
  const ui = creationForm();
  for (const client of ["all", "desktop"]) {
    ui.scope(client);
    ui.fields.model.value = "claude-draft";
    ui.controls.prepareCreation();
    assert.equal(ui.fields.agentType.value, "claude");
    assert.equal(ui.fields.model.value, "claude-draft");
  }
  ui.fields.agentType.value = "codex";
  ui.fields.effort.value = "max";
  ui.fields.agentType.emit("change");
  assert.equal(ui.fields.model.value, "");
  assert.equal(ui.fields.effort.value, "");
  assert.equal(ui.fields.channelId.value, "codex-channel");
});
test("client defaults never rewrite a pending creation or its confirmation request", () => {
  const savedRequest = { requestId: "fixture-request", agentType: "codex", channelId: "codex-channel", cwd: "D:/fixture/original", model: "original-model", effort: "xhigh", recover: false };
  const ui = creationForm({ client: "claude", queue: true, savedRequest });
  ui.controls.prepareCreation();
  assert.equal(ui.action.request, savedRequest);
  assert.equal(ui.fields.agentType.value, "codex");
  assert.equal(ui.fields.model.value, "original-model");
  assert.equal(ui.fields.cwd.value, "D:/fixture/original");
  assert.equal(ui.fields.channelId.value, "codex-channel");
  assert.equal(ui.fields.agentType.disabled, true);
  assert.equal(ui.fields.recover.checked, false);
  assert.equal(ui.node("terminal-create-submit").textContent, "Retry confirmation");
  for (const state of ["busy", "uncertain", "storageBlocked"]) {
    const pending = creationForm({ client: "codex", storageUnavailable: state === "storageBlocked" });
    pending.fields.model.value = "claude-draft";
    pending.action[state] = true;
    pending.controls.prepareCreation();
    assert.equal(pending.fields.agentType.value, "claude", state);
    assert.equal(pending.fields.model.value, "claude-draft", state);
  }
});
test("the new-window form recovers its controls after an empty pending store becomes readable", () => {
  const ui = creationForm({ client: "codex", queue: true, storageUnavailable: true });
  ui.fields.model.value = "claude-draft";
  ui.controls.prepareCreation();
  assert.equal(ui.action.storageBlocked, true);
  assert.equal(ui.fields.agentType.value, "claude");
  assert.equal(ui.fields.model.value, "claude-draft");
  assert.equal(ui.fields.agentType.disabled, true);
  assert.equal(ui.node("terminal-create-submit").disabled, true);
  ui.failStorage(false);
  ui.controls.prepareCreation();
  assert.equal(ui.action.storageBlocked, false);
  assert.equal(ui.action.failed, false);
  assert.equal(ui.fields.agentType.value, "codex");
  assert.equal(ui.fields.model.value, "");
  assert.equal(Boolean(ui.fields.agentType.disabled), false);
  assert.equal(Boolean(ui.node("terminal-create-submit").disabled), false);
});
test("join instructions follow the topbar or the client explicitly chosen in the creation sheet", () => {
  const ui = creationForm();
  const selected = ui.node("terminal-connection-client");
  for (const client of ["claude", "codex", "desktop"]) {
    ui.node("terminal-connection-preview").open = true;
    ui.scope(client);
    ui.controls.prepareConnection();
    assert.equal(selected.value, client);
    assert.equal(ui.node("terminal-connection-preview").open, false, "setup text starts folded for the newly selected client");
  }
  ui.scope("all");
  ui.controls.prepareConnection();
  assert.equal(selected.value, "desktop");
  ui.scope("codex");
  ui.controls.prepareConnection("claude");
  assert.equal(selected.value, "claude", "the footer keeps the client's explicit form choice");
});
// Just enough DOM for the startup choices and the sheet wiring: a tree with
// classes, data attributes, events and modal state.
class FakeNode {
  constructor(tag) {
    Object.assign(this, { tagName: tag.toUpperCase(), id: "", className: "", textContent: "", title: "", value: "", type: "",
      hidden: false, disabled: false, checked: false, open: false, dataset: {}, attributes: {}, children: [], parent: null, listeners: {} });
  }
  get classList() { return { add: name => { this.className = [this.className, name].filter(Boolean).join(" "); } }; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { for (const child of nodes) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); child.parent = this; this.children.push(child); } }
  prepend(...nodes) { for (const child of [...nodes].reverse()) { child.parent?.children.splice(child.parent.children.indexOf(child), 1); child.parent = this; this.children.unshift(child); } }
  before(...nodes) { for (const node of nodes) { node.parent?.children.splice(node.parent.children.indexOf(node), 1); const siblings = this.parent.children; node.parent = this.parent; siblings.splice(siblings.indexOf(this), 0, node); } }
  after(...nodes) { for (const node of [...nodes].reverse()) { node.parent?.children.splice(node.parent.children.indexOf(node), 1); const siblings = this.parent.children; node.parent = this.parent; siblings.splice(siblings.indexOf(this) + 1, 0, node); } }
  matches(selector) {
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    if (selector === "[data-i18n]") return Object.hasOwn(this.dataset, "i18n");
    return this.tagName === selector.toUpperCase();
  }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { let node = this; while (node && !node.matches(selector)) node = node.parent; return node; }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  dispatch(type, props = {}) {
    const event = { target: this, preventDefault() {}, ...props };
    return Promise.all((this.listeners[type] ?? []).map(listener => listener(event)));
  }
  click() { this.dispatch("click"); }
  showModal() { this.open = true; }
  close() { this.open = false; this.dispatch("close"); }
}
const fakeDocument = () => ({ createElement: tag => new FakeNode(tag), body: new FakeNode("body") });

function startupOptions(t, options) {
  const context = vm.createContext({ document: fakeDocument() });
  vm.runInContext(`${startup.replace("export function", "function")}${String.fromCharCode(10)}globalThis.create = createStartupOptions;`, context);
  return context.create(t, options);
}

test("new-window startup follows explicit full access until the user edits or restores choices", () => {
  const ui = startupOptions(zh, { compact: true, defaultWithFullAccess: true });
  ui.paint({ type: "codex", fullAccess: true });
  assert.equal(ui.read().mode, "saved");
  assert.equal(ui.read().trustWorkspace, true);
  assert.equal(ui.read().confirmFullAccess, true);
  assert.equal(ui.read().useWindowsSandbox, false);
  assert.equal(ui.read().skipWelcome, false);
  ui.paint({ type: "claude", fullAccess: true });
  assert.equal(ui.read().skipWelcome, true);
  ui.paint({ type: "antigravity", fullAccess: true });
  assert.equal(ui.read().skipWelcome, true);
  const welcome = ui.root.querySelectorAll("input").find(input => input.name === "skipWelcome");
  assert.equal(welcome.closest("label").hidden, false);
  assert.equal(welcome.closest("label").querySelector("span").textContent, zh("Skip first-run setup"));
  const manualAgy = startupOptions(zh, { defaultWithFullAccess: true });
  manualAgy.set({ mode: "saved", skipWelcome: false });
  manualAgy.paint({ type: "antigravity", fullAccess: true });
  assert.equal(manualAgy.read().skipWelcome, false);
  ui.paint({ type: "codex", fullAccess: false });
  assert.equal(ui.read().mode, "manual");
  ui.paint({ type: "codex", fullAccess: true });
  ui.root.querySelector("select").value = "manual";
  ui.root.dispatch("change");
  ui.paint({ type: "codex", fullAccess: true });
  assert.equal(ui.read().mode, "manual", "repaint does not undo an explicit manual choice");
  const restored = startupOptions(zh, { defaultWithFullAccess: true });
  restored.set({ mode: "saved", trustWorkspace: false, useWindowsSandbox: true });
  restored.paint({ type: "codex", fullAccess: true });
  assert.equal(restored.read().trustWorkspace, false);
  assert.equal(restored.read().useWindowsSandbox, true);
  assert.equal(restored.read().confirmFullAccess, false);
});

test("new-window startup choices keep their group name for screen readers and their notes in hover text", () => {
  const notes = ["Saved choices apply only to this window on launch, resume or task dispatch. Execution permissions stay as selected. Login and account confirmations remain in the native CLI.",
    "Choices already saved in the native CLI remain in place."];
  const compact = startupOptions(zh, { compact: true });
  compact.paint({ type: "claude" });
  const legend = compact.root.querySelector("legend"), mode = compact.root.querySelector("label");
  assert.deepEqual([legend.className, legend.textContent], ["visually-hidden", zh("Startup choices")]);
  assert.ok(compact.root.className.split(" ").includes("compact"));
  assert.equal(compact.root.querySelectorAll("p").length, 0);
  assert.equal(mode.title, notes.map(zh).join(" "));
  // A stopped window's next-launch settings still show both notes as text.
  const full = startupOptions(zh);
  full.paint({ type: "claude" });
  assert.deepEqual(full.root.querySelectorAll("p").map(node => node.textContent), notes.map(zh));
  assert.deepEqual([full.root.querySelector("legend").className, full.root.querySelector("label").title], ["", ""]);
});
function setupDialog() {
  const doc = Object.assign(new FakeNode("document"), fakeDocument());
  const make = (tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); node.append(...children); return node; };
  const project = make("p", { id: "terminal-create-context", className: "sheet-meta", textContent: "fixture" });
  const more = make("details", { className: "terminal-more" }, project);
  const fields = { agentType: { value: "claude", focus() {} }, title: make("input", { value: "unsent title" }) };
  const create = make("details", { className: "terminal-create" }, make("form", { id: "terminal-create-form", elements: fields }, fields.title, more));
  const connection = make("details", { id: "terminal-connection", className: "terminal-connection" });
  const tools = make("div", { className: "terminal-tools" }, create, connection);
  const actions = make("div", { className: "page-actions" });
  const options = make("div", { id: "window-list-options" });
  const taskOptions = make("div", { id: "task-list-options" });
  const workFilter = make("select", { id: "work-filter" });
  const workSort = make("label", {}, make("select", { id: "work-sort" }));
  const workArchive = make("label", {}, make("input", { id: "work-show-archived" }));
  const selection = make("button", { id: "terminal-select" });
  const fleet = make("div", { id: "terminal-fleet" });
  const sort = make("label", {}, make("select", { id: "terminal-sort" }));
  const archived = make("label", {}, make("input", { id: "terminal-show-archived" }));
  const heading = make("div", { className: "terminal-list-heading" }, selection, fleet, sort, archived);
  const pageHeader = make("header", { className: "page-header" }, actions);
  const search = make("form", { id: "global-search-form" });
  const topbar = make("header", { className: "app-topbar" }, search);
  const sidebarActions = make("div", { className: "sidebar-actions" });
  const utilities = [make("div", { className: "refresh-control" }),
    make("button", { id: "open-recovery-guard" }), make("button", { id: "theme-toggle" }),
    make("details", { id: "topbar-options" })];
  const viewPanel = make("div", { className: "window-view-panel" }, options, taskOptions);
  const dispatch = make("button", { id: "dispatch-work" });
  const metrics = make("section", { id: "work-metrics" });
  actions.append(viewPanel, dispatch);
  topbar.append(...utilities);
  doc.body.append(topbar, sidebarActions, pageHeader, tools, heading, metrics, workFilter, workSort, workArchive);
  const prepared = [];
  const cliControls = { prepareCreation: () => prepared.push("create"), prepareConnection: client => prepared.push(client || "scope") };
  const appTools = make("div", { className: "app-connection-tools" });
  const geminiTools = make("div", { className: "app-connection-tools gemini-web-tools" });
  const context = vm.createContext({ document: doc, $: selector => doc.body.querySelector(selector), t: translator("en"),
    matchMedia: () => ({ addEventListener() {} }),
    cliControls, appConnections: { toolbar: appTools }, geminiWeb: { toolbar: geminiTools } });
  vm.runInContext(sheets, context);
  vm.runInContext([between(app, "function element(", "function icons("),
    between(app, 'const windowSetupDialog =', "// Keep the page when changing the client scope.")].join(String.fromCharCode(10)), context);
  assert.deepEqual(pageHeader.children, [appTools, geminiTools, tools, search], "each client shares the toolbar with search");
  const toolbar = doc.body.querySelector(".window-toolbar");
  assert.deepEqual(toolbar.children, [fleet, metrics, actions], "the active view's filters and selection share one toolbar");
  assert.deepEqual(sidebarActions.querySelector(".sidebar-utilities").children, utilities.slice(2));
  assert.deepEqual(topbar.children, utilities.slice(0, 2), "refresh and recovery stay with the page controls");
  assert.deepEqual(viewPanel.children, [options, taskOptions]);
  assert.equal(doc.body.children[doc.body.children.indexOf(pageHeader) + 1], toolbar, "status filters follow the creation row");
  assert.equal(actions.children[0], selection);
  assert.deepEqual(options.children, [sort, archived], "existing controls move without replacing their identity");
  const [workTypeField] = taskOptions.children;
  assert.equal(workTypeField.querySelector("select"), workFilter);
  assert.deepEqual(taskOptions.children, [workTypeField, workSort, workArchive]);
  assert.equal(heading.hidden, true);
  const [createSheet] = doc.body.querySelectorAll("dialog");
  assert.equal(doc.body.querySelectorAll("dialog").length, 1);
  assert.equal(createSheet.id, "create-window-dialog");
  const [lead, close] = createSheet.querySelector("header").children;
  assert.deepEqual([lead.tagName, close.textContent], ["H2", "×"]);
  assert.equal(project.parent, more, "building the sheet keeps the internal space in its disclosure");
  assert.match(between(form, '<details class="terminal-more', '</details>'), /id="terminal-create-context"/);

  return { context, doc, make, fields, tools, create, connection, prepared, createSheet, close };
}

test("card and history deletion confirmations and retention reasons have Chinese text", async () => {
  const history = await read("session-history.js");
  const messages = [history, cli].flatMap(source => [...source.matchAll(/"((?:Delete only this conversation\?|Delete this window and all|Conversation deleted\.|Window and saved conversations)[^"]+)"/g)].map(match => match[1]));
  assert.ok(messages.length >= 10);
  for (const message of messages) assert.match(zh(message), /[\u4e00-\u9fff]/, message);
});

test("drag-selecting the next CLI title after a successful creation keeps the setup dialog open", async () => {
  const { context, doc, fields, tools } = setupDialog();
  const createForm = doc.body.querySelector("#terminal-create-form"), dialog = doc.body.querySelector("#create-window-dialog");
  dialog.getBoundingClientRect = () => ({ left: 100, top: 80, right: 540, bottom: 600 });
  for (const name of ["channelId", "cwd", "model", "autoReceive", "recover", "channelDiagnostics", "effort", "autoCompactTokens", "nativeContact"])
    fields[name] = { value: "", checked: false };
  const titles = [];
  Object.assign(context, { createForm, creation: {}, directorySelection: {}, channelSelection: () => ({}), creationPermissions: () => ({}),
    creationStartup: { read: () => ({}) }, createTerminal: async input => { titles.push(input.title); return { action: "created" }; },
    submit: async (state, input, send, success) => { state.request = input; success(await send(input)); },
    paintCreation() {}, requireTerminalResult() {}, loadTerminals() {} });
  vm.runInContext(between(cli, '  createForm.addEventListener("submit"', "  // Each step uses the receipt"), context);
  tools.querySelector("#new-window").click();
  fields.title.value = "First CLI";
  await createForm.dispatch("submit");
  assert.deepEqual(titles, ["First CLI"]);
  fields.title.value = "Second CLI";
  const outside = { button: 0, clientX: 75, clientY: 40 };
  await doc.dispatch("mousedown", { target: fields.title, button: 0, clientX: 160, clientY: 185 });
  await dialog.dispatch("mouseup", outside);
  await dialog.dispatch("click", outside);
  assert.equal(dialog.open, true);
  assert.equal(fields.title.value, "Second CLI");
  await createForm.dispatch("submit");
  assert.deepEqual(titles, ["First CLI", "Second CLI"]);
  await doc.dispatch("mousedown", { ...outside, target: dialog });
  await dialog.dispatch("click", outside);
  assert.equal(dialog.open, false);
});

test("create and connect share one dialog, preserve their drafts and close without a hidden parent", () => {
  const { context, doc, make, fields, tools, create, connection, prepared, createSheet, close } = setupDialog();
  const [openCreate] = tools.children;
  openCreate.click();
  assert.deepEqual([create.open, createSheet.open, connection.open], [true, true, false]);
  assert.deepEqual(prepared, ["create"]);
  createSheet.querySelector("#window-setup-tab-join").click();
  assert.deepEqual([create.open, createSheet.open, connection.open], [false, true, true]);
  assert.deepEqual(prepared, ["create", "claude"]);
  createSheet.querySelector("#window-setup-tab-create").click();
  assert.equal(fields.title.value, "unsent title");
  assert.equal(create.open, true);
  assert.deepEqual(prepared, ["create", "claude"], "switching a peer mode must not reset its form");
  close.click();
  assert.deepEqual([createSheet.open, create.open, connection.open], [false, false, false]);
  tools.querySelector("#join-window").click();
  assert.equal(prepared.at(-1), "scope");
  createSheet.close();

  const openCli = make("button", { id: "open-cli" });
  doc.body.append(openCli);
  context.setView = () => {};
  vm.runInContext(between(app, '$("#open-cli").addEventListener("click"', '$("#dispatch-work").addEventListener'), context);
  openCli.click();
  assert.equal(prepared.at(-1), "create");
  assert.equal(createSheet.open, true);
});

test("modal creation dialog pauses background polling and locks underlying page scroll", async () => {
  const css = await read("dashboard.css");
  assert.match(css, /body:has\(dialog:modal\)\s*\{\s*overflow:\s*hidden;/);
  assert.match(css, /#terminal-cards\s*\{\s*overflow-anchor:\s*none;/);
  assert.match(css, /overscroll-behavior:\s*contain;/);
  assert.match(app, /const modalDialogOpen = \(\) => Boolean\(document\.querySelector\("dialog:modal"\)\);/);
  assert.match(app, /if \(!\$\("#auto-refresh"\)\.checked \|\| document\.hidden \|\| modalDialogOpen\(\)\) return;/);
  assert.match(cli, /!document\.querySelector\("dialog:modal"\)\) loadChannels\(\);/);
});
