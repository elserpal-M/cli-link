import "./support/test-temp.mjs";
import * as records from "../web/work-records.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { appTranslations, geminiWebTranslations, incidentTranslations } from "./support/app-translations.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { atomicWrite } from "../src/store.mjs";
import { createTask, registerAgent } from "../src/workflow.mjs";
import { completeKeys, emptyPanelState, isArchived, latest, mergeVisibleOrder, moveKey, sortEntries, sortMode } from "../web/panel-order.js";
import { attentionState, desktopIdentity, desktopConversationStatus, desktopRowKey, groupDesktopAgents, isCurrentRun, pickupState, placeWork, sameRun, terminalNeedsAttention, windowRowKey } from "../web/terminal-status.js";

// The window home page as the browser runs it: the real row, menu and detail
// focus code from web/, on a small fake DOM, fed the shapes /api/snapshot and
// /api/terminals return. Each group follows the revision matrix in both languages.
const read = file => readFile(new URL("../web/" + file, import.meta.url), "utf8");
const [appSource, cliSource, guardSource, detailSource] = await Promise.all(["app.js", "cli-controls.js", "recovery-guard.js", "window-detail.js"].map(read));
const approvalSource = await read("native-approvals.js");
const NL = String.fromCharCode(10);
function between(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0 && source.indexOf(start, from + 1) < 0, start);
  const to = end ? source.indexOf(end, from + start.length) : source.length;
  assert.ok(to > from, end);
  return source.slice(from, to);
}
const unexport = text => text.split(NL).map(line => line.startsWith("export ") ? line.slice(7) : line).join(NL);

// Just enough DOM for these modules: a tree with text, attributes, dataset,
// events, focus, popovers and the selectors the code under test uses.
class FakeElement {
  constructor(doc, tag) {
    Object.assign(this, { ownerDocument: doc, tagName: tag.toUpperCase(), children: [], parentNode: null, own: "",
      className: "", id: "", dataset: {}, style: {}, attributes: new Map(), listeners: new Map(), hidden: false,
      disabled: false, type: "", value: "", title: "", popover: null, open: false, selected: false });
  }
  get classList() {
    const names = () => this.className.split(" ").filter(Boolean);
    return {
      contains: name => names().includes(name),
      add: name => { if (!names().includes(name)) this.className = [...names(), name].join(" "); },
      remove: name => { this.className = names().filter(entry => entry !== name).join(" "); },
      toggle: (name, force) => {
        const on = force ?? !names().includes(name);
        if (on) this.classList.add(name); else this.classList.remove(name);
        return on;
      },
    };
  }
  get textContent() { return this.own + this.children.map(child => child.textContent).join(""); }
  set textContent(value) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.own = String(value ?? "");
  }
  get firstChild() { return this.children[0] ?? null; }
  get isConnected() {
    let entry = this;
    while (entry.parentNode) entry = entry.parentNode;
    return entry === this.ownerDocument.documentElement;
  }
  get offsetWidth() { return 120; }
  get offsetHeight() { return 80; }
  append(...items) {
    for (const item of items) {
      const child = item instanceof FakeElement ? item : Object.assign(new FakeElement(this.ownerDocument, "#text"), { own: String(item) });
      child.parentNode?.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
    }
  }
  removeChild(child) {
    this.children = this.children.filter(entry => entry !== child);
    child.parentNode = null;
  }
  replaceChildren(...items) {
    this.textContent = "";
    this.append(...items);
  }
  remove() { this.parentNode?.removeChild(this); }
  contains(other) {
    for (let entry = other; entry; entry = entry.parentNode) if (entry === this) return true;
    return false;
  }
  closest(selector) {
    for (let entry = this; entry; entry = entry.parentNode) if (entry.matches(selector)) return entry;
    return null;
  }
  matches(selector) {
    if (selector === ":popover-open") return this.open;
    return selector.split(",").some(part => {
      const steps = part.trim().split(" ").filter(Boolean);
      if (!matchesStep(this, steps.at(-1))) return false;
      let entry = this.parentNode;
      for (let index = steps.length - 2; index >= 0; index--) {
        while (entry && !matchesStep(entry, steps[index])) entry = entry.parentNode;
        if (!entry) return false;
        entry = entry.parentNode;
      }
      return true;
    });
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = entry => { for (const child of entry.children) { if (child.matches(selector)) found.push(child); walk(child); } };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  dispatch(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event });
  }
  click() { if (!this.disabled) this.dispatch("click"); }
  focus() { if (this.isConnected) this.ownerDocument.activeElement = this; }
  select() { this.selected = true; }
  showPopover() { this.open = true; }
  hidePopover() { this.open = false; this.dispatch("toggle", { newState: "closed" }); }
  close() { this.open = false; this.dispatch("close"); }
  animate(frames, options) { this.animation = { frames, options }; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 200, bottom: 40, width: 200, height: 40 }; }
  scrollIntoView() {}
}
// One compound selector: tag, #id, .class, [attribute] or [data-name="value"].
function matchesStep(entry, step) {
  if (entry.tagName === "#TEXT") return false;
  let rest = step;
  const open = rest.indexOf("[");
  if (open >= 0) {
    const [name, raw] = rest.slice(open + 1, -1).split("=");
    rest = rest.slice(0, open);
    const key = name.slice(5).split("-").map((part, index) => index ? part[0].toUpperCase() + part.slice(1) : part).join("");
    const actual = name === "hidden" ? (entry.hidden ? "" : null) : name.startsWith("data-") ? entry.dataset[key] ?? null : entry.getAttribute(name);
    if (actual === null || raw !== undefined && String(actual) !== raw.slice(1, -1)) return false;
  }
  if (rest.startsWith("#")) return entry.id === rest.slice(1);
  const [tag, ...classes] = rest.split(".");
  if (tag && entry.tagName !== tag.toUpperCase()) return false;
  return classes.every(name => entry.classList.contains(name));
}
function fakeDocument() {
  const doc = { activeElement: null };
  doc.createElement = tag => new FakeElement(doc, tag);
  doc.documentElement = doc.createElement("html");
  doc.body = doc.createElement("body");
  doc.documentElement.append(doc.body);
  doc.querySelectorAll = selector => doc.documentElement.querySelectorAll(selector);
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] ?? null;
  doc.addEventListener = (type, listener) => doc.documentElement.addEventListener(type, listener);
  return doc;
}

function loadWorkList(count = 1099) {
  const doc = fakeDocument(), calls = [];
  let sorts = 0;
  const element = (tag, className = "", text = "") => {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  for (const id of ["search", "status-filter", "work-filter", "project-filter", "work-show-archived", "work-sort",
    "work-more", "work-load-history", "items", "result-count", "reorder-hint", "work-delete-pending", "work-summary", "project-filter-field"]) {
    const node = element(id === "work-more" ? "button" : "div");
    node.id = id;
    doc.body.append(node);
  }
  doc.querySelector("#status-filter").value = doc.querySelector("#work-filter").value = "all";
  const items = Array.from({ length: count }, (_, index) => ({
    key: `task:fixture:work-${index}`, id: `work-${index}`, project: "fixture", entity: "task", title: `Work ${index}`,
    status: "completed", updatedAt: new Date(Date.UTC(2026, 11, 2) - index * 1000).toISOString(),
    execution: { agentType: "codex", runtime: "external" },
  }));
  const panel = { loaded: true, state: emptyPanelState(), isBusy: () => false, order: async (scope, keys) => {
    panel.state[scope].order = [...keys];
    panel.state[scope].sortMode = "manual";
    context.renderList();
    return true;
  } };
  const state = { view: "tasks", client: "all", data: { tasks: items }, selected: null, detailOpen: false };
  const context = vm.createContext({ ...records,
    document: doc, state, panel, element, console, CSS: { escape: value => value },
    $: selector => doc.querySelector(selector),
    rows: () => {
      sorts++;
      return sortEntries(state.data.tasks, { state: panel.state, scope: "work", keyOf: item => item.key, activityOf: item => item.updatedAt });
    },
    itemProject: item => item.project, taskExecutor: item => item.execution,
    terminalName: () => "Codex CLI",
    date: value => value, locale: () => "en-US",
    currentRecordPage: () => null, taskWindow: () => null, taskWindowStatus: () => ({ label: "Working" }),
    workStatus: item => item.status, renderHome() {}, icons() {}, syncGlobalSearch() {},
    language: "en", Option: function (text, value) { return Object.assign(element("option", "", text), { value }); },
    badge: status => element("span", "badge", status), icon: () => element("svg"), empty: title => element("p", "empty", title),
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match),
    isArchived, sortMode, completeKeys, mergeVisibleOrder, moveKey,
    workDeletion: { renderPending() {} }, workMenu: null,
    openWorkMenu: item => { context.workMenu = { key: item.key, archived: false, readOnly: false }; },
    closeWorkMenu: () => { context.workMenu = null; },
    openDetail: item => { state.selected = item.key; state.detailOpen = true; calls.push(["detail", item.key]); },
    attachReorderDrag: (handle, options) => { handle.dragOptions = options; }, panelFeedback: value => calls.push(["feedback", value]),
  });
  vm.runInContext([
    between(appSource, "function includesSelection(", "function workStatus("),
    between(appSource, "function matchesClient(", "const workDeletion ="),
    between(appSource, "function renderWorkCounts(", "// Windows that joined"),
    between(appSource, "function rowHandle(", "let workMenu ="),
    between(appSource, "const WORK_PAGE_SIZE =", "function section("),
    between(appSource, "function revealWorkTarget(", "async function select("),
  ].join(NL), context);
  const ui = { doc, state, panel, items, calls, context, render: context.renderList, sorts: () => sorts,
    shown: () => doc.querySelectorAll(".item-row"), more: doc.querySelector("#work-more"),
    filter: (id, value) => { doc.querySelector("#" + id).value = value; context.renderList(); } };
  ui.render();
  return ui;
}

test("task records render one batch and keep total counts and expanded rows across refreshes", () => {
  const ui = loadWorkList();
  assert.equal(ui.shown().length, 50);
  assert.equal(ui.doc.querySelector("#result-count").textContent, "1099 items");
  assert.equal(ui.more.hidden, false);
  ui.more.click();
  assert.equal(ui.shown().length, 100);
  assert.equal(ui.doc.activeElement.closest(".item-row").dataset.rowKey, ui.items[50].key);
  ui.render();
  assert.equal(ui.shown().length, 100);
  assert.deepEqual(ui.calls, []);
});

test("unchanged records keep focus and use the latest detail, menu and ordering state", () => {
  const ui = loadWorkList(3), list = ui.doc.querySelector("#items");
  const first = ui.shown()[0], button = first.querySelector(".item");
  button.focus();
  const replace = list.replaceChildren.bind(list);
  let paints = 0;
  list.replaceChildren = (...nodes) => { paints++; replace(...nodes); };
  ui.state.data.tasks = ui.items.map(item => ({ ...item, revision: 2, summary: "New result" }));
  ui.render();
  assert.equal(paints, 0);
  assert.equal(ui.doc.activeElement, button);
  assert.equal(first, ui.shown()[0]);
  const seen = [];
  ui.context.openDetail = item => seen.push(["detail", item.revision]);
  ui.context.openWorkMenu = item => seen.push(["menu", item.revision]);
  button.click();
  button.dispatch("keydown", { key: "Enter" });
  first.querySelector(".work-menu-trigger").click();
  assert.deepEqual(seen, [["detail", 2], ["detail", 2], ["menu", 2]]);
  ui.state.data.tasks[1].status = "blocked";
  ui.render();
  assert.equal(paints, 1);
  assert.equal(ui.shown()[0], first);
  assert.equal(ui.shown()[1].dataset.tone, "attention");
  assert.equal(ui.shown()[1].querySelector(".badge").textContent, "blocked");
  ui.panel.state.work.sortMode = "manual";
  ui.render();
  assert.equal(ui.shown()[0].querySelector(".row-handle").disabled, false);
  ui.state.data.readOnly = true;
  ui.render();
  assert.equal(ui.shown()[0].querySelector(".row-handle").disabled, true);
});

test("a work menu cannot open a window after reassignment or a read-only refresh", () => {
  const ui = loadWorkList(1), target = { item: ui.items[0] };
  ui.context.taskWindow = item => ({ agentId: item.id, project: item.project, agentType: "codex" });
  ui.context.showTaskTerminal = (...args) => ui.calls.push(args);
  const open = ui.context.rowActions(target, false).children[0];
  target.item = { ...target.item, project: "elsewhere" };
  open.click();
  target.item = ui.items[0];
  ui.state.data.readOnly = true;
  open.click();
  assert.deepEqual(ui.calls, []);
  ui.state.data.readOnly = false;
  open.click();
  assert.deepEqual(ui.calls, [["work-0", "fixture", "codex"]]);
});

test("history and recent searches hide stale rows, keep pinned details and announce count changes only", () => {
  const ui = loadWorkList(3), status = ui.doc.querySelector("#result-count");
  let text = status.textContent, changes = 0;
  Object.defineProperty(status, "textContent", { get: () => text, set: value => { changes++; text = value; } });
  ui.render();
  assert.equal(changes, 0);
  ui.state.detailOpen = true;
  ui.state.selected = ui.items[0].key;
  ui.state.workHistory = true;
  ui.render();
  assert.equal(ui.shown().length, 0);
  assert.equal(text, "Searching older records…");
  assert.equal(ui.doc.querySelector("#work-load-history").textContent, "Recent records");
  ui.state.data.recordPage = { filter: ui.context.currentRecordFilter(), total: 3, attention: 0, hasMore: false };
  ui.render();
  assert.equal(ui.shown().length, 3);
  ui.filter("search", "missing");
  assert.equal(ui.shown().length, 0);
  assert.equal(text, "Searching older records…");
  ui.state.workHistory = false;
  ui.render();
  assert.equal(text, "Loading task records…");
  delete ui.state.data.recordPage;
  ui.render();
  assert.equal(ui.doc.querySelector("#items").textContent, "No matches in recent records");
  assert.equal(ui.doc.querySelector("#work-load-history").textContent, "Search older records");
  assert.equal(ui.state.selected, ui.items[0].key);
  assert.equal(ui.state.detailOpen, true);
});

test("independent report cards keep dates below the result and preserve manual order and exact timestamps", () => {
  const ui = loadWorkList(4);
  const stamps = ["2026-12-04T13:00:00", "2026-12-04T12:00:00", "2025-12-04T11:00:00", "2026-12-04T10:00:00"];
  ui.items.forEach((item, index) => { item.updatedAt = stamps[index]; });
  ui.items[0].focus = { ...ui.items[0], updatedAt: "2025-12-03T10:00:00" };
  ui.panel.state.work.sortMode = "manual";
  ui.panel.state.work.order = ui.items.map(item => item.key);
  ui.render();
  assert.deepEqual(ui.shown().map(row => row.dataset.rowKey), ui.items.map(item => item.key));
  assert.ok(ui.shown().every(row => row.tagName === "ARTICLE" && row.classList.contains("record-card")));
  assert.equal(ui.doc.querySelector(".record-day"), null);
  assert.equal(ui.shown()[0].querySelector(".item").firstChild.className, "work-row-info");
  assert.match(ui.shown()[2].querySelector(".record-card-meta time").textContent, /2025/);
  assert.equal(ui.shown()[0].querySelector("time").getAttribute("aria-label"), stamps[0]);
  ui.filter("search", "Work 1");
  assert.equal(ui.shown().length, 1);
  assert.match(ui.shown()[0].querySelector(".record-card-meta time").textContent, /Dec 4/);
  ui.shown()[0].querySelector(".item").click();
  assert.deepEqual(ui.calls, [["detail", ui.items[1].key]]);
});

test("report cards keep only titles, dates and unfinished states while full content remains available", () => {
  const ui = loadWorkList(3);
  ui.items[0].summary = "Updated the search behavior.\nFull verification stays in the report.";
  ui.items[1].status = "in_progress"; ui.items[1].summary = "Previous run result";
  ui.items[1].nextAction = "Check the current revision.";
  ui.items[2].summary = ui.items[2].title;
  ui.render();
  assert.equal(ui.doc.querySelector(".record-excerpt"), null);
  assert.equal(ui.shown()[0].querySelector(".badge"), null);
  assert.equal(ui.doc.querySelector(".record-source"), null);
  assert.equal(ui.shown()[1].querySelector(".badge").textContent, "in_progress");
  assert.doesNotMatch(ui.doc.querySelector("#items").textContent, /Previous run result|Full verification|Updated the search behavior|Check the current revision|Read report/);
  assert.equal(ui.shown()[0].querySelector(".item").getAttribute("aria-label"), "Open details for Work 0");
  ui.shown()[0].querySelector(".item").click();
  assert.deepEqual(ui.calls, [["detail", ui.items[0].key]]);
  assert.equal(ui.items[0].summary, "Updated the search behavior.\nFull verification stays in the report.");
  assert.equal(ui.items[1].nextAction, "Check the current revision.");
});

test("each records paint shares its ordering and search across rows, attention count and pagination", () => {
  const ui = loadWorkList(125);
  ui.items[124].status = "blocked";
  let reads = 0;
  Object.defineProperty(ui.items[124], "summary", { get() { reads++; return "Searchable summary"; } });
  const sorts = ui.sorts();
  ui.filter("search", "Work");
  assert.equal(ui.sorts() - sorts, 1);
  assert.equal(reads, 1);
  assert.equal(ui.doc.querySelector("#work-summary").textContent, "1 need attention");
  ui.more.click();
  assert.equal(ui.sorts() - sorts, 2);
  assert.equal(reads, 2);
  assert.equal(ui.doc.activeElement.closest(".item-row").dataset.rowKey, ui.items[50].key);
  ui.filter("status-filter", "completed");
  assert.equal(ui.doc.querySelector("#result-count").textContent, "124 items");
  assert.equal(ui.doc.querySelector("#work-summary").textContent, "1 need attention");
});

test("search and filters cover older unrendered work and reset the visible batch", () => {
  const ui = loadWorkList();
  ui.more.click();
  ui.doc.activeElement = ui.doc.body;
  ui.items[1098].summary = "needle in an old report";
  ui.filter("search", "needle");
  assert.deepEqual(ui.shown().map(row => row.dataset.rowKey), [ui.items[1098].key]);
  assert.equal(ui.doc.querySelector("#result-count").textContent, "1 item");
  assert.equal(ui.more.hidden, true);
  ui.filter("search", "");
  assert.equal(ui.shown().length, 50);
  ui.items[1098].status = "blocked";
  ui.filter("status-filter", "attention");
  assert.deepEqual(ui.shown().map(row => row.dataset.rowKey), [ui.items[1098].key]);
  ui.panel.state.work.items[ui.items[1098].key] = { archived: true };
  ui.render();
  assert.equal(ui.shown().length, 0);
  ui.doc.querySelector("#work-show-archived").checked = true;
  ui.render();
  assert.equal(ui.shown().length, 1);
});

test("manual reordering preserves unrendered and archived work", async () => {
  const ui = loadWorkList(125), original = ui.items.map(item => item.key);
  ui.panel.state.work.sortMode = "manual";
  ui.panel.state.work.order = [...original];
  ui.panel.state.work.items[original[1]] = { archived: true };
  ui.render();
  ui.shown()[0].querySelector(".row-handle").dispatch("keydown", { key: "ArrowDown" });
  await Promise.resolve();
  assert.deepEqual(ui.panel.state.work.order.slice(0, 4), [original[2], original[1], original[0], original[3]]);
  assert.deepEqual(ui.panel.state.work.order.slice(51), original.slice(51));
  assert.equal(ui.panel.state.work.order.length, 125);
});

test("a refresh keeps focused, menu, and detail-return rows reachable when their rank changes", () => {
  for (const retained of ["focus", "menu", "detail"]) {
    const ui = loadWorkList(125), target = ui.items[0];
    if (retained === "focus") ui.shown()[0].querySelector(".item").focus();
    if (retained === "menu") ui.context.workMenu = { key: target.key, archived: false, readOnly: false };
    if (retained === "detail") ui.state.detailReturn = { key: target.key, selector: ".item" };
    target.updatedAt = "2025-01-01T00:00:00Z";
    ui.render();
    assert.equal(ui.shown().at(-1).dataset.rowKey, target.key, retained);
    if (retained === "focus") assert.equal(ui.doc.activeElement.closest(".item-row").dataset.rowKey, target.key);
  }
});

test("opening an older target reveals its row and clearing an unread snapshot hides Show more", () => {
  const ui = loadWorkList(125);
  ui.context.revealWorkTarget(ui.items[112]);
  assert.equal(ui.shown().length, 125);
  ui.shown()[112].querySelector(".item").click();
  assert.deepEqual(ui.calls, [["detail", ui.items[112].key]]);
  ui.state.data.packetsIncluded = false;
  ui.render();
  assert.equal(ui.more.hidden, true);
  assert.equal(ui.shown().length, 0);
  assert.match(ui.doc.querySelector("#items").textContent, /Loading task records/);
});
// The page code under test, joined into one script so its top-level names
// resolve as they do in the page. Only the module wiring below is replaced.
const HARNESS = [
  "const isReadOnly = () => Boolean(state.data?.readOnly);",
  "const formatTime = (value, full) => shortTime(value, full);",
  "const openWork = (project, taskId, trigger, focus) => { note('openWork', project, taskId, trigger, focus); return openWorkItem(project, taskId, trigger, focus); };",
  "function cliCard(record, shown) {",
  "  const card = { record, open: {}, quit: {}, windowGroup: {}, configure: {}, workEntry: null, baseStatus: shown.status };",
  "  const item = record, observed = item.observation?.state, background = item.kind === 'background';",
  "  card.node = node('article', 'terminal-window-card terminal-window-row');",
  "  card.node.dataset.tone = shown.tone;",
  "  const lead = node('div', 'terminal-row-lead'), rowMain = node('div', 'terminal-row-main');",
  "  card.title = node('h4', 'terminal-row-title');",
  "  card.hit = node('button', 'terminal-row-hit', record.title);",
  "  card.title.append(card.hit);",
  "  card.status = node('span', 'terminal-window-status', shown.status);",
  "  card.indicator = node('span', 'terminal-row-indicator');",
  "  card.button = node('button', 'primary-button', t('Show window'));",
  between(cliSource, '    card.button.textContent = t(card.open.busy', '    card.backgroundHint.hidden'),
  "  card.button.disabled = !record.canOpen || isReadOnly();",
  "  card.button.addEventListener('click', () => note('openTerminal', record.id));",
  "  card.sessionButton = node('button', 'text-action', 'Archive');",
  "  card.deleteButton = node('button', 'text-action danger-action', 'Delete');",
  "  card.sessionButton.hidden = card.deleteButton.hidden = true;",
  "  card.edit = node('div', 'terminal-edit');",
  "  const field = node('label', 'field');",
  "  card.titleInput = node('input', 'terminal-title-input');",
  "  field.append(card.titleInput);",
  "  card.edit.append(field);",
  // The window row's own DOM and listeners, exactly as updateCard builds them.
  between(cliSource, '      card.identity = node("p", "terminal-window-identity");', '      card.detail = node("div", "terminal-window-detail");'),
  // Stands in for the detail sheet, where the rename field lives.
  "  card.node.append(card.edit);",
  "  document.querySelector('#terminal-cards').append(card.node);",
  "  paintRow(card);",
  "  return card;",
  "}",
  "globalThis.api = { renderHome, selectClient, focusDetail, homeRows, cliCard, paintRow, outsideAgents, t, desktopBatch,",
  "  openUnpicked: open => { unpickedOpen = open; renderHome(); } };",
];
const browserScript = [
  `const { createWindowDetail, clearPinnedWindowDetails, windowSettings } = (() => { ${unexport(detailSource.replace(/^import .*;\r?\n/gm, ""))}; return { createWindowDetail, clearPinnedWindowDetails, windowSettings }; })();`,
  unexport(guardSource),
  "const recoveryStates = stateLabels;",
  "const workDeletionTranslations = {}, conversationTranslations = {}, diagnosticTranslations = {}, nativeApprovalTranslations = {};",
  between(appSource, "const clientKeys =", "let savedClient"),
  between(appSource, "function renderViewLabels()", "function renderUpdated()"),
  between(appSource, "const translations = {", "const connectionError ="),
  between(appSource, "const displayStatus =", "function icon("),
  between(appSource, "const rowKey = ", "function desktopBinding("),
  between(appSource, "function desktopBinding(", "function renderWorkCounts("),
  between(appSource, "// Windows that joined from outside the panel.", "function renderOverview("),
  between(appSource, "const stageLabels = {", "// Drafts, handoffs and continuations"),
  between(appSource, "function taskExecutor(", "function taskWindow("),
  between(appSource, "function taskWindow(", "async function showTaskTerminal("),
  between(appSource, "function matchesClient(", "function filteredRows("),
  between(appSource, "function syncGlobalSearch()", "// Typing filters"),
  between(appSource, "// Home page: one row per window", "// Rows the user has not archived."),
  between(appSource, "async function openWorkItem(", "function revealWorkTarget("),
  between(cliSource, "const node = (tag, className, text) => {", "const refreshTimers ="),
  between(cliSource, "const diagnosticsClient =", "function preferenceOptions("),
  between(cliSource, "  const CLI_CLIENTS =", "  const CLIENT_NAMES ="),
  between(cliSource, "  const compatible =", "  const channelName ="),
  unexport(between(cliSource, "export function desktopContextSources(", "export function desktopTakeoverInstruction(")),
  unexport(between(cliSource, "let rowMenu = null;")),
  between(cliSource, "  // The row shows what the window is doing now.", "  function updateCard(record) {"),
  ...HARNESS,
].join(NL);
function load(lang) {
  const doc = fakeDocument(), calls = [], archived = new Set(), storage = new Map(), clipboard = { written: [], fail: false };
  const note = (...entry) => { calls.push(entry); };
  const add = (parent, tag, id, extra = {}) => {
    const entry = Object.assign(doc.createElement(tag), { id }, extra);
    parent.append(entry);
    return entry;
  };
  const workspace = add(doc.body, "section", "terminal-workspace");
  add(doc.body, "div", "", { className: "terminal-tools" });
  const toolbar = add(doc.body, "div", "", { className: "window-toolbar" });
  const pageActions = add(toolbar, "div", "", { className: "page-actions" });
  add(doc.body, "section", "native-approvals", { hidden: true });
  add(pageActions, "details", "window-view-options");
  const appTools = add(doc.body, "div", "", { className: "app-connection-tools" });
  const geminiTools = add(doc.body, "div", "", { className: "app-connection-tools gemini-web-tools" });
  add(workspace, "section", "window-onboarding");
  const clientSwitch = add(workspace, "div", "client-switch");
  const switchButtons = ["claude", "codex", "desktop"].map(client => {
    const button = add(clientSwitch, "button", "");
    button.dataset.client = client;
    return button;
  });
  for (const [tag, id] of [["h2", "view-title"], ["span", "view-client"], ["button", "open-task-records"], ["button", "back-to-windows"],
    ["p", "view-description"], ["span", "list-label"], ["button", "open-cli"], ["button", "dispatch-work"], ["span", "result-count"], ["input", "global-search"],
    ["button", "open-native-approvals"], ["button", "open-recovery-guard"]]) add(doc.body, tag, id);
  add(doc.body, "select", "project-filter");
  add(doc.body, "input", "search");
  const unpicked = add(workspace, "section", "unlinked-work");
  add(unpicked, "button", "unlinked-toggle");
  add(unpicked, "div", "unlinked-rows");
  add(workspace, "div", "terminal-cards");
  const detail = add(doc.body, "aside", "detail");
  const state = { view: "terminals", client: "all", data: null, windows: [], windowsComplete: false, expanded: {}, detailOpen: false, detail: null,
    desktopWakeSaves: new Map(), desktopArchive: new Map() };
  // The recovery and wake endpoints: each call is noted, then answered as the
  // server would, unless a test replaces the answer.
  const server = {
    sessions: input => ({ results: input.sessionIds.map(id => ({ id, ok: true, enabled: input.enabled, revision: input.expectedRevisions[id] + 1 })) }),
    desktop: (action, input, project) => {
      const binding = state.data.desktopWake.find(value => value.agentId === input.agentId && value.project === project);
      const recovery = { ...binding.recovery, ...(action === "recovery" ? { enabled: input.enabled, state: input.enabled ? "watching" : "disabled", code: null } : {}) };
      return { ...binding, ...(action === "wake" ? { enabled: input.enabled } : {}), recovery, revision: binding.revision + 1 };
    },
    // Archiving or restoring turns wakeup and the guard off, and restoring
    // leaves them off.
    archive: (input, project) => {
      const binding = state.data.desktopWake.find(value => value.agentId === input.agentId && value.project === project);
      return { threadId: input.threadId, archived: input.archived, duplicate: false,
        binding: { ...binding, archived: input.archived, enabled: false, recovery: { ...binding.recovery, enabled: false }, revision: binding.revision + 1 } };
    },
  };
  const context = vm.createContext({ ...records, currentRecordPage: () => null,
    document: doc, Element: FakeElement, console, language: lang, state, note, catalog: { channels: [] }, appTranslations, geminiWebTranslations, incidentTranslations,
    queueMicrotask, matchMedia: () => ({ matches: false }),
    lucide: { icons: { Pin: "pin" }, createElement: () => doc.createElement("svg") },
    setSheetPinned: (dialog, value) => { dialog.dataset.pinned = String(value); },
    $: selector => doc.querySelector(selector),
    navigator: { clipboard: { writeText: async value => {
      if (clipboard.fail) throw new Error("denied");
      clipboard.written.push(value);
    } } },
    innerWidth: 1280, innerHeight: 800, setTimeout: () => 0,
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, String(value)); } },
    panel: { state: emptyPanelState(), isBusy: () => false },
    appConnections: { setVisible() {}, getQuery: () => "app filter", toolbar: appTools },
    geminiWeb: { setVisible() {}, getQuery: () => "gemini filter", toolbar: geminiTools },
    nativeApprovals: vm.runInNewContext(unexport(between(approvalSource, "const node =")) +
      "\ncreateNativeApprovals({ t: text => text, isReadOnly: () => true, refresh: async () => {} })", { document: doc }),
    cliControls: { isArchivedWindow: item => archived.has(item.id), repaint: () => note("repaint"), setView() {}, closeHistory() {},
      isGoneWindow: item => item?.observation?.state === "exited" && item.session?.state === "missing", isBusy: () => false,
      getQuery: () => "", setClient: value => { context.clientFilter = value; note("setClient", value); },
      // The window list takes the page's Desktop rows into its one list.
      setExternalRows: (rows, { ready = true } = {}) => {
        Object.assign(context, { externalRows: rows, externalReady: ready });
        const list = doc.querySelector("#terminal-cards");
        for (const row of rows) {
          row.node = row.render ? row.render() : row.node;
          if (row.node.parentNode !== list) list.append(row.node);
        }
      } },
    conversations: { setClient: () => true }, renderWorkCounts() {}, renderList() {}, closeDetail() {},
    isArchived, sortEntries, latest, placeWork, desktopIdentity, desktopConversationStatus, groupDesktopAgents, windowRowKey, desktopRowKey, terminalNeedsAttention,
    workMenu: null, openWorkMenu: (item, trigger) => note("openWorkMenu", item.key, trigger), closeWorkMenu: () => note("closeWorkMenu"),
    openDetail: async (item, trigger) => {
      note("openDetail", item.key, trigger);
      state.detail = item;
      state.detailOpen = true;
    },
    settingsDialog: { showModal: () => note("settings") },
    openSheet: dialog => { dialog.open = true; }, isDialogBackdrop: () => false,
    createDesktopConversationDiagnostics: () => ({ element: doc.createElement("div"), setTarget() {}, reset() {}, activate() {} }),
    recoveryGuard: { open: options => note("guard", { ...options }) },
    renderDetail: () => note("renderDetail"), loadHandoff: async () => note("loadHandoff"),
    hiddenCard: item => archived.has(item.id), clientFilter: "all", projectFilter: "", portionBusy: () => false,
    loadTerminals: () => note("loadTerminals"), openDetails: (card, source, tab) => note("openDetails", card.record.id, tab ?? "overview"),
    terminalKey: record => `${record.project}/${record.id}`,
    portions: Object.fromEntries(["claude", "codex", "antigravity"].map(key => [key, { records: [] }])),
    announce: () => { state.windows = Object.values(context.portions).flatMap(portion => portion.records); },
    paintCard: card => context.api.paintRow(card),
    loadPortion: (type, _signal, options) => note("loadPortion", type, options.fresh),
    // Requests are copied out of the page's realm so they compare as plain values.
    setRecoverySessions: async (input, project) => { note("setRecoverySessions", JSON.parse(JSON.stringify(input)), project); return server.sessions(input); },
    setDesktopRecovery: async (input, project) => { note("setDesktopRecovery", JSON.parse(JSON.stringify(input)), project); return server.desktop("recovery", input, project); },
    setDesktopWake: async (input, project) => { note("setDesktopWake", JSON.parse(JSON.stringify(input)), project); return server.desktop("wake", input, project); },
    archiveDesktopThread: async (input, project) => { note("archiveDesktopThread", JSON.parse(JSON.stringify(input)), project); return server.archive(input, project); },
    refresh: () => note("refresh"),
  });
  // The detail sheet's existing controls that row actions lead to.
  const continuation = add(detail, "div", "", { className: "continuation-panel" });
  add(continuation, "select", "", { disabled: true });
  add(continuation, "textarea", "");
  add(continuation, "button", "", { type: "submit" }).addEventListener("click", () => note("submit"));
  add(detail, "textarea", "", { className: "instruction-input" });
  add(detail, "button", "", { className: "pickup-start" });
  vm.runInContext(browserScript, context);
  const ui = {
    ...context.api, context, state, calls, clipboard, archived, storage, doc, detail, switchButtons, server,
    // windows null: no CLI list read yet; an array: both CLI lists read.
    show(windows, tasks, agents = [], extra = {}) {
      state.windows = windows;
      for (const [type, portion] of Object.entries(context.portions)) portion.records = windows?.filter(row => row.agentType === type) ?? [];
      state.windowsComplete = Array.isArray(windows);
      state.data = { project: "fixture", tasks, packets: [], agents, desktopWake: [], coordinator: { running: true }, readOnly: false, ...extra };
      ui.renderHome();
    },
    // CLI rows as the window list paints them, each keeping its own status.
    cards() {
      for (const card of doc.querySelectorAll("#terminal-cards .terminal-window-card")) card.remove();
      return new Map(state.windows.map(record => [record.project + "/" + record.id, ui.cliCard(record, { status: "window-own-status", tone: "own" })]));
    },
  };
  return ui;
}
test("switching between tasks and clients restores the visible list's own search", () => {
  const ui = load("en");
  ui.show([], []);
  const input = ui.doc.querySelector("#global-search");
  ui.selectClient("gemini-web");
  assert.equal(input.value, "gemini filter");
  ui.state.view = "tasks";
  ui.doc.querySelector("#search").value = "task filter";
  ui.context.syncWindowSurface();
  assert.equal(input.value, "task filter");
  ui.state.view = "terminals";
  ui.context.syncWindowSurface();
  assert.equal(input.value, "gemini filter");
  ui.selectClient("antigravity-app");
  assert.equal(input.value, "app filter");
  ui.selectClient("codex");
  assert.equal(input.value, "");
});

// A row's work placement, including its collapsed detail. CLI cards and home
// rows share the same parts under slightly different names.
function readRow(row) {
  const link = row.rowWorkLink || row.link, text = row.rowWorkText || row.text;
  const primary = row.rowPrimary || row.primary, owned = row.rowOwned || row.owned;
  const chip = link.querySelector(".work-link-status");
  return {
    title: row.hit.textContent, status: row.status.textContent, tone: row.indicator.dataset.tone,
    work: link.hidden ? null : link.querySelector(".work-link-title").textContent,
    chip: link.hidden || !chip || chip.hidden ? null : chip.textContent,
    hint: text.hidden ? null : text.textContent,
    primary: primary.hidden ? null : primary.textContent,
    owned: owned.hidden ? [] : owned.querySelectorAll(".work-link").map(entry => entry.textContent),
  };
}
const blank = { work: null, chip: null, hint: null, primary: null, owned: [] };
// A CLI card keeps its own status and tone unless its own run stopped.
const cardRow = (title, over = {}) => ({ title, status: "window-own-status", tone: "own", ...blank, ...over });
const listRow = (title, status, tone, over = {}) => ({ title, status, tone, ...blank, ...over });
// Opens a row menu the way a click does and returns its entries.
function openMenu(ui, trigger) {
  trigger.click();
  const menu = ui.doc.body.querySelector(".work-menu");
  assert.ok(menu?.open, "menu open");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.ok(ui.doc.activeElement === menu.querySelector("button"), "focus starts on the first entry");
  return { menu, buttons: menu.querySelectorAll("button") };
}
// [label, unavailable, reason]: unavailable entries stay focusable and say why.
const menuRows = buttons => buttons.map(button => [button.own, button.getAttribute("aria-disabled") === "true",
  button.querySelector(".menu-reason")?.textContent ?? null]);
function menuItem(buttons, label) {
  const matches = buttons.filter(button => button.own === label);
  assert.equal(matches.length, 1, label);
  return matches[0];
}
const desktopSwitchStates = (buttons, words) => switches([menuItem(buttons, words.guard), menuItem(buttons, words.notify)]);
// Each entry's switch state: "true" or "false" for a switch, null for an action.
const switches = buttons => buttons.map(button => button.getAttribute("role") === "menuitemcheckbox" ? button.getAttribute("aria-checked") : null);
const settle = () => new Promise(resolve => setImmediate(resolve));
// The calls one user action makes; elements are named by their class.
async function after(ui, action) {
  ui.calls.length = 0;
  await action();
  await settle();
  return ui.calls.map(entry => entry.map(value => value instanceof FakeElement ? value.className
    : value && typeof value === "object" ? { ...value } : value));
}
// The words a user reads, in both languages.
const WORDS = {
  zh: {
    inProgress: "进行中", interrupted: "已中断", awaiting: "待领取", needsReply: "等你回复", reply: "回复",
    continue: "继续任务…", start: "启动窗口…", refresh: "刷新状态", show: "显示窗口", open: "打开窗口", resume: "继续会话", unconfirmed: "执行状态待确认",
    remind: "等窗口空闲后提醒", manual: "需在该窗口手动领取", waiting: "等待可用执行者", stopped: "协调器已停止",
    received: "已领取", available: "可用", conversationUnknown: "未确认", unassigned: "未分配", details: "详情", copy: "复制窗口 ID",
    guard: "会话守护", related: "展开任务", noId: "读不到这段对话的 ID。", copied: "窗口 ID 已复制。",
    selectToCopy: "可选中下方文本手动复制。", noGuard: "还没有可守护的会话。", rename: "重命名…",
    connect: "连接唤醒", setupCopied: "连接指令已复制，请粘贴到对应的 Desktop 任务。", notify: "有消息或结果时通知",
    guardOn: "会话守护 · 已开启", guardOff: "会话守护 · 已关闭", notifyOff: "有消息或结果时通知 · 已关闭",
    saving: "正在保存守护设置…", conflict: "设置已变化，请刷新后重试。", noRecover: "此 CLI 版本暂不支持原生恢复。",
    paused: "守护已暂停", reconnect: "重连并继续", continued: "会话守护已开启，已发送“继续”。", wakeConflict: "唤醒设置已变化，请刷新后再保存。",
    archive: "归档", restore: "还原", archived: "已归档", restored: "已还原", archiving: "正在归档…", unconfirmedShort: "未确认",
    notConnected: "先把这段对话接入 CLI Link，才能在这里归档。", noArchive: "当前服务还不能归档 Codex Desktop 对话。",
    archiveHint: "在 Codex Desktop 中归档这段对话，并关闭它的唤醒和守护。", restoreHint: "在 Codex Desktop 中还原这段对话，唤醒和守护保持关闭。",
    stillUnconfirmed: "这个窗口还有未确认的请求。", refreshToCheck: "结果未确认：先刷新核对，再决定是否重试。", inFlight: "这个窗口的另一个请求正在进行。",
    turnRunning: "等这段对话的回合结束再归档。", busy: "等这段 Desktop 对话结束并处理完待办，再归档。", changed: "选中后这段对话有变化，请刷新后重新选择。",
    unpicked: count => `${count} 个任务还没有窗口接手`, lastUsed: /^最近使用: /,
  },
  en: {
    inProgress: "In progress", interrupted: "Interrupted", awaiting: "Awaiting pickup", needsReply: "Needs your reply", reply: "Reply",
    continue: "Continue task…", start: "Start window…", refresh: "Refresh status", show: "Show window", open: "Open window", resume: "Resume session", unconfirmed: "Execution status is unconfirmed",
    remind: "Reminds when the window is idle", manual: "Pick up manually in that window", waiting: "Waiting for an available executor", stopped: "Coordinator stopped",
    received: "Received", available: "Available", conversationUnknown: "Unconfirmed", unassigned: "Unassigned", details: "Details", copy: "Copy window ID",
    guard: "Recovery guard", related: "Show tasks", noId: "This conversation's ID is unavailable.", copied: "Window ID copied.",
    selectToCopy: "Select the text below to copy.", noGuard: "No saved conversation to guard yet.", rename: "Rename…",
    connect: "Connect wakeup", setupCopied: "Setup request copied; paste it into this Desktop task.", notify: "Notify on messages or results",
    guardOn: "Recovery guard · On", guardOff: "Recovery guard · Off", notifyOff: "Notify on messages or results · Off",
    saving: "Saving recovery settings...", conflict: "Settings changed. Refresh and try again.", noRecover: "Native recovery is unavailable for this CLI version.",
    paused: "Guard paused", reconnect: "Reconnect and continue", continued: "Guard enabled and Continue sent.", wakeConflict: "Wakeup settings changed. Refresh before saving.",
    archive: "Archive", restore: "Restore", archived: "Archived", restored: "Restored", archiving: "Archiving...", unconfirmedShort: "Unconfirmed",
    notConnected: "Connect this chat to CLI Link before archiving it here.", noArchive: "This service can't archive Codex Desktop chats yet.",
    archiveHint: "Archives this chat in Codex Desktop and turns off its wakeup and guard.", restoreHint: "Restores this chat in Codex Desktop. Wakeup and guard stay off.",
    stillUnconfirmed: "A request for this window is still unconfirmed.", refreshToCheck: "Unconfirmed: refresh to check before trying again.", inFlight: "Another request for this window is in progress.",
    turnRunning: "Wait for this chat's turn to finish before archiving it.", busy: "Wait for this Desktop chat to finish and resolve pending actions before archiving it.",
    changed: "This chat changed after it was selected. Refresh and select it again.",
    unpicked: count => `Tasks no window has taken: ${count}`, lastUsed: /^Last used: /,
  },
};
const connectedTo = (lang, names) => (lang === "zh" ? "连着 " : "Connected to ")
  + new Intl.ListFormat(lang === "zh" ? "zh-CN" : "en-US", { type: "conjunction" }).format(names);
// Synthetic windows and tasks in the shapes /api/terminals and /api/snapshot return.
let clock = Date.parse("2026-10-30T08:00:00.000Z");
const stamp = () => new Date(clock += 60000).toISOString();
const cli = over => ({ project: "fixture", agentType: "claude", observation: { state: "running" }, canOpen: true, title: over.id, ...over });
const job = over => ({ project: "fixture", kind: "implementation", status: "in_progress", title: "Task " + over.id,
  executionObservation: { state: "running" }, updatedAt: stamp(), ...over });
const pending = over => job({ status: "pending", executionObservation: { state: "idle" }, ...over });
const desktopAgent = (agentId, over = {}) => ({ agentId, project: "fixture", agentType: "codex", runtime: "desktop",
  effectiveStatus: "available", stale: false, lastSeenAt: stamp(), ...over });

for (const lang of ["zh", "en"]) test(`Desktop rows appear before CLI data; only unreserved pending work waits behind one line (${lang})`, () => {
  const W = WORDS[lang], ui = load(lang), owner = desktopAgent("owner");
  const jobs = [pending({ id: "waiting", targetAgentId: "worker" }), pending({ id: "open" })];
  const line = () => [ui.doc.querySelector("#unlinked-work").hidden, ui.doc.querySelector("#unlinked-toggle").textContent];
  ui.show(null, jobs, [owner]);
  assert.ok(ui.homeRows.has("desktop:fixture:owner"));
  assert.deepEqual(ui.context.externalRows.map(row => row.key), ["desktop:fixture:owner"], "Desktop chats join the window list");
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true, "nothing is called unpicked before both CLI lists are read");
  assert.equal(ui.doc.querySelector("#window-onboarding").hidden, true);
  ui.show([], jobs, [owner]);
  assert.deepEqual(line(), [false, W.unpicked(1)], "work reserved for an agent is never unpicked");
  assert.equal(ui.homeRows.has("task:fixture:open"), false, "the line opens its rows only on demand");
  ui.openUnpicked(true);
  assert.deepEqual([...ui.homeRows.keys()].sort(), ["desktop:fixture:owner", "task:fixture:open"]);
  assert.equal(ui.doc.querySelector("#unlinked-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(ui.doc.querySelector("#unlinked-rows").hidden, false);
  ui.show([cli({ id: "worker-window", agentId: "worker" })], jobs, [owner]);
  assert.equal(readRow(ui.cards().get("fixture/worker-window")).work, "Task waiting", "late CLI data takes only its own reserved task");
  assert.ok(ui.homeRows.has("task:fixture:open") && ui.homeRows.has("desktop:fixture:owner"));
  ui.show([cli({ id: "worker-window", agentId: "worker" })], [jobs[0]], [owner]);
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true);
  assert.equal(ui.homeRows.has("task:fixture:open"), false, "the open list closes once nothing is left in it");
});
// 1. Only the window's own current run counts as what it is doing now.
for (const lang of ["zh", "en"]) test(`home rows treat only a window's own current run as its work (${lang})`, () => {
  const W = WORDS[lang], ui = load(lang);
  const windows = [
    cli({ id: "w1", runId: "r-new" }), cli({ id: "w2", runId: "r-2" }), cli({ id: "w3", runId: "" }),
    cli({ id: "twin-a", agentId: "agent-dup", runId: "r-a" }), cli({ id: "twin-b", agentId: "agent-dup", runId: "r-b" }),
    cli({ project: "other", id: "w1", runId: "r-new" }),
  ];
  const jobs = [
    // An older run of a task this window also ran: the window's new run is not it.
    job({ id: "old-run", assignedAgentId: "agent-1", run: { terminalId: "w1", runId: "r-old" } }),
    job({ id: "no-run-id", run: { terminalId: "w1" } }),
    job({ id: "empty-run-id", run: { terminalId: "w3", runId: "" } }),
    job({ id: "other-run-id", run: { terminalId: "w2", runId: "r-other" } }),
    // A child review reads its own run; its parent's matching run is not current.
    job({ id: "impl", status: "completed", reviewTaskId: "review", executionObservation: { state: "idle" }, run: { terminalId: "w2", runId: "r-impl" } }),
    job({ id: "review", kind: "review", parentTaskId: "impl", run: { terminalId: "w2", runId: "r-2" } }),
    job({ id: "impl-2", status: "completed", reviewTaskId: "review-2", executionObservation: { state: "idle" }, run: { terminalId: "w2", runId: "r-2" } }),
    job({ id: "review-2", kind: "review", parentTaskId: "impl-2", run: { terminalId: "w2", runId: "r-stale" } }),
    // The same agent on two windows: only the run decides.
    job({ id: "agent-only", assignedAgentId: "agent-dup", run: { terminalId: "twin-a", runId: "r-a" } }),
    job({ id: "agent-no-run", assignedAgentId: "agent-dup" }),
    // The same window id and run id in another project.
    job({ id: "other-current", project: "other", run: { terminalId: "w1", runId: "r-new" } }),
  ];
  ui.show(windows, jobs, [{ agentId: "agent-dup", project: "fixture", agentType: "claude", runtime: "cli", displayName: "Shared agent" }]);
  const cards = ui.cards();
  // An older or unnamed run on this window is still this window's work, shown
  // as owned with its own status, never as what the window is doing now.
  assert.deepEqual(readRow(cards.get("fixture/w1")), cardRow("w1", { work: "Task no-run-id", chip: W.inProgress, primary: W.show }));
  openMenu(ui, cards.get("fixture/w1").rowMenu).buttons.find(button => button.textContent === W.related).click();
  assert.deepEqual(readRow(cards.get("fixture/w1")).owned, ["Task old-run" + W.inProgress]);
  // The row's own status already says what the current run is doing.
  assert.deepEqual(readRow(cards.get("fixture/w2")), cardRow("w2", { work: "Task review", primary: W.show }));
  openMenu(ui, cards.get("fixture/w2").rowMenu).buttons.find(button => button.textContent === W.related).click();
  assert.deepEqual(readRow(cards.get("fixture/w2")).owned, ["Task review-2" + W.inProgress, "Task other-run-id" + W.inProgress]);
  assert.deepEqual(readRow(cards.get("fixture/w3")), cardRow("w3", { work: "Task empty-run-id", chip: W.inProgress, primary: W.show }));
  assert.deepEqual(readRow(cards.get("fixture/twin-a")), cardRow("twin-a", { work: "Task agent-only", primary: W.show }));
  assert.deepEqual(readRow(cards.get("fixture/twin-b")), cardRow("twin-b", { primary: W.show }));
  assert.deepEqual(readRow(cards.get("other/w1")), cardRow("w1", { work: "Task other-current", primary: W.show }));
  // Work its agent claimed on two windows belongs to that agent, not to a
  // guessed window; it stays in task records and is not called unpicked.
  assert.deepEqual([...ui.homeRows.keys()], []);
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true);
  assert.ok(!ui.doc.querySelector("#terminal-workspace").textContent.includes("Task agent-no-run"));
});

test("run identity needs the same project, window and non-empty run id on both sides", () => {
  const terminal = { project: "fixture", id: "w1", runId: "r-new", observation: { state: "running" } };
  const task = run => ({ project: "fixture", status: "in_progress", executionObservation: { state: "running" }, run });
  assert.equal(isCurrentRun(task({ terminalId: "w1", runId: "r-new" }), terminal), true);
  for (const run of [{ terminalId: "w1", runId: "r-old" }, { terminalId: "w1" }, { terminalId: "w1", runId: "" }, { terminalId: "w2", runId: "r-new" }, null])
    assert.equal(sameRun(task(run), terminal), false, JSON.stringify(run));
  assert.equal(sameRun(task({ terminalId: "w1", runId: "" }), { ...terminal, runId: "" }), false);
  assert.equal(isCurrentRun({ ...task({ terminalId: "w1", runId: "r-new" }), project: "other" }, terminal), false);
  assert.equal(isCurrentRun({ ...task({ terminalId: "w1", runId: "r-new" }), executionObservation: { state: "unknown" } }, terminal), false);
  assert.equal(isCurrentRun(task({ terminalId: "w1", runId: "r-new" }), { ...terminal, observation: { state: "exited" } }), false);
});
// 2. Work without a confirmed current run keeps a visible path; nothing starts on its own.
for (const lang of ["zh", "en"]) test(`home rows keep stopped, paused and unobserved work reachable without starting anything (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  const windows = [
    cli({ id: "w-stopped", runId: "r-s", observation: { state: "exited" } }),
    cli({ id: "w-paused", runId: "r-p", observation: { state: "exited" } }),
    cli({ id: "w-worker", kind: "background", runId: "r-w" }),
    cli({ id: "w-unknown", runId: "r-u", observation: { state: "unknown" }, canOpen: false }),
    cli({ id: "w-external", agentId: "agent-external", observation: { state: "exited" } }),
    cli({ id: "w-archived", runId: "r-a" }),
    cli({ id: "w-idle", observation: { state: "exited" } }),
  ];
  ui.archived.add("w-archived");
  const jobs = [
    job({ id: "stopped-run", executionObservation: { state: "unknown" }, run: { terminalId: "w-stopped", runId: "r-s" } }),
    job({ id: "paused-run", executionObservation: { state: "interrupted" }, run: { terminalId: "w-paused", runId: "r-p" } }),
    job({ id: "worker-run", run: { terminalId: "w-worker", runId: "r-w" } }),
    job({ id: "unknown-run", executionObservation: { state: "unknown" }, run: { terminalId: "w-unknown", runId: "r-u" } }),
    pending({ id: "external-pickup", targetAgentId: "agent-external" }),
    job({ id: "removed-window", replyToAgentId: "desk-owner", executionObservation: { state: "unknown" }, run: { terminalId: "w-gone", runId: "r-gone" } }),
    job({ id: "archived-window", executionObservation: { state: "unknown" }, run: { terminalId: "w-archived", runId: "r-a" } }),
    job({ id: "question", status: "blocked", needsInput: true, executionObservation: { state: "idle" } }),
  ];
  ui.show(windows, jobs, [
    { agentId: "agent-external", project: "fixture", agentType: "claude", runtime: "external", displayName: "External executor" },
    desktopAgent("desk-owner", { displayName: "Owner conversation" }),
  ]);
  const cards = ui.cards();
  // Painting only repaints: nothing is opened, refreshed or started.
  assert.deepEqual(ui.calls, [["repaint"]]);
  assert.deepEqual(readRow(cards.get("fixture/w-stopped")), cardRow("w-stopped", { work: "Task stopped-run", chip: W.inProgress, hint: W.unconfirmed, primary: W.open }));
  assert.deepEqual(readRow(cards.get("fixture/w-paused")), cardRow("w-paused", { status: W.interrupted, tone: "error", work: "Task paused-run", primary: W.continue }));
  assert.deepEqual(readRow(cards.get("fixture/w-worker")), cardRow("w-worker", { work: "Task worker-run" }));
  assert.deepEqual(readRow(cards.get("fixture/w-unknown")), cardRow("w-unknown", { work: "Task unknown-run", chip: W.inProgress, hint: W.unconfirmed, primary: W.refresh }));
  assert.deepEqual(readRow(cards.get("fixture/w-external")), cardRow("w-external", { work: "Task external-pickup", chip: W.awaiting, hint: W.waiting, primary: W.start }));
  assert.equal(readRow(cards.get("fixture/w-archived")).work, "Task archived-window", "an archived window keeps the work it ran");
  // Only rows that need you keep their action showing; stopped windows with nothing open fade back.
  const emphasis = row => [row.node.classList.contains("needs-attention"), row.node.classList.contains("calm")];
  for (const [id, expected] of [["w-stopped", [false, false]], ["w-paused", [true, false]], ["w-worker", [false, false]],
    ["w-unknown", [true, false]], ["w-external", [false, false]], ["w-archived", [false, true]], ["w-idle", [false, true]]])
    assert.deepEqual(emphasis(cards.get("fixture/" + id)), expected, id);
  ui.openUnpicked(true);
  for (const [key, expected] of [["desktop:fixture:desk-owner", [false, false]], ["task:fixture:question", [true, false]]])
    assert.deepEqual(emphasis(ui.homeRows.get(key)), expected, key);
  // The client and project leave the row for the name's hover text.
  assert.equal(cards.get("fixture/w-stopped").hit.title, "w-stopped · fixture");
  assert.equal(ui.homeRows.get("desktop:fixture:desk-owner").hit.title, "Owner conversation · Codex Desktop · fixture · desk-owner");
  // Work stays with the window that ran it. A gone window's work is on no row
  // and is not called unpicked (it stays in task records); a reply destination
  // is not an owner. Only the question nothing has taken waits behind the line.
  assert.deepEqual([...ui.homeRows.keys()].sort(), ["desktop:fixture:desk-owner", "task:fixture:question"]);
  assert.equal(ui.doc.querySelector("#unlinked-toggle").textContent, W.unpicked(1));
  assert.ok(!ui.doc.querySelector("#terminal-workspace").textContent.includes("Task removed-window"));
  assert.deepEqual(readRow(ui.homeRows.get("desktop:fixture:desk-owner")), listRow("Owner conversation", W.conversationUnknown, "off"));
  assert.deepEqual(readRow(ui.homeRows.get("task:fixture:question")), listRow("Task question", W.needsReply, "attention", { hint: W.unassigned, primary: W.reply }));
  // Each action opens the existing detail and only moves focus; nothing is submitted.
  const paused = cards.get("fixture/w-paused"), external = cards.get("fixture/w-external");
  assert.deepEqual(await after(ui, () => paused.rowPrimary.click()), [
    ["openWork", "fixture", "paused-run", "text-action terminal-row-open", "continue"],
    ["openDetail", "task:fixture:paused-run", "text-action terminal-row-open"], ["renderDetail"], ["loadHandoff"]]);
  assert.ok(ui.doc.activeElement === ui.detail.querySelector(".continuation-panel textarea"), "continue lands on the first enabled control");
  assert.equal(ui.state.expanded.handoff, true);
  assert.deepEqual(await after(ui, () => external.rowPrimary.click()), [
    ["openWork", "fixture", "external-pickup", "text-action terminal-row-open", "start"],
    ["openDetail", "task:fixture:external-pickup", "text-action terminal-row-open"], ["renderDetail"]]);
  assert.equal(ui.state.expanded.trace, true);
  assert.ok(ui.doc.activeElement === ui.detail.querySelector(".pickup-start"), "start lands on the existing start control");
  const question = ui.homeRows.get("task:fixture:question");
  assert.deepEqual(await after(ui, () => question.primary.click()), [
    ["openDetail", "task:fixture:question", "text-action terminal-row-open"], ["renderDetail"]]);
  assert.ok(ui.doc.activeElement === ui.detail.querySelector(".instruction-input"), "reply lands on the instruction field");
  assert.deepEqual(await after(ui, () => question.hit.click()), [["openDetail", "task:fixture:question", "terminal-row-hit"]]);
  assert.deepEqual(await after(ui, () => ui.focusDetail("other", "question", "reply")), [], "another project's detail is never focused");
  assert.deepEqual(await after(ui, () => cards.get("fixture/w-stopped").rowWorkLink.click()), [
    ["openWork", "fixture", "stopped-run", "text-action terminal-row-work-link", undefined],
    ["openDetail", "task:fixture:stopped-run", "text-action terminal-row-work-link"]]);
  const owner = ui.homeRows.get("desktop:fixture:desk-owner");
  assert.deepEqual(await after(ui, () => cards.get("fixture/w-unknown").rowPrimary.click()), [["loadTerminals"]]);
  // Desktop rows have no CLI start or stop; an unavailable entry says why.
  // Without a binding the conversation connects itself from a copied request.
  let open = openMenu(ui, owner.menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, true, W.noId], [W.connect, false, null], [W.archive, true, W.notConnected]]);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.copy).click()), []);
  assert.ok(open.menu.open && open.menu.isConnected && !ui.clipboard.written.length);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.connect).click()), []);
  assert.ok(!open.menu.isConnected && ui.doc.activeElement === owner.menu, "focus returns to the row's menu button");
  assert.equal(ui.clipboard.written.length, 1);
  assert.match(ui.clipboard.written[0], lang === "zh" ? /项目 fixture，Desktop agent desk-owner。/ : /Project fixture, Desktop agent desk-owner\./);
  assert.equal(owner.copy.textContent, W.setupCopied);
  // Keyboard: End, wrap-around and Escape. A background worker has no guard switch of its own.
  const worker = cards.get("fixture/w-worker");
  open = openMenu(ui, worker.rowMenu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.related, false, null], [W.copy, false, null]]);
  open.menu.dispatch("keydown", { key: "End" });
  assert.ok(ui.doc.activeElement === open.buttons.at(-1));
  open.menu.dispatch("keydown", { key: "ArrowDown" });
  assert.ok(ui.doc.activeElement === open.buttons[0]);
  open.menu.dispatch("keydown", { key: "Escape" });
  assert.ok(!open.menu.isConnected && ui.doc.activeElement === worker.rowMenu);
  assert.equal(worker.rowMenu.getAttribute("aria-expanded"), "false");
});
// 3. Pickup copy says what happens next; only a claim receipt means received.
for (const lang of ["zh", "en"]) for (const running of [true, false]) test(`pickup copy never says received without a claim (${lang}, coordinator ${running ? "running" : "stopped"})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  const idle = { observation: { state: "running" }, activity: { phase: "idle", updatedAt: stamp() } };
  const windows = [
    cli({ id: "w-off", agentId: "agent-off", canAutoReceive: true, autoReceive: false, ...idle }),
    cli({ id: "w-cannot", agentId: "agent-cannot", canAutoReceive: false, autoReceive: true, ...idle }),
    cli({ id: "w-missing", agentId: "agent-missing", ...idle }),
    cli({ id: "w-remind", agentId: "agent-remind", canAutoReceive: true, autoReceive: true, ...idle }),
    cli({ id: "w-busy", agentId: "agent-busy", runId: "r-busy", canAutoReceive: true, autoReceive: true }),
    cli({ id: "twin-a", agentId: "agent-twin", ...idle }), cli({ id: "twin-b", agentId: "agent-twin", ...idle }),
  ];
  const jobs = [
    ...["off", "cannot", "missing", "remind"].map(name => pending({ id: "p-" + name, targetAgentId: "agent-" + name })),
    job({ id: "busy-run", assignedAgentId: "agent-busy", run: { terminalId: "w-busy", runId: "r-busy" } }),
    pending({ id: "p-busy", targetAgentId: "agent-busy" }),
    pending({ id: "p-twin", targetAgentId: "agent-twin" }),
    pending({ id: "p-external", targetAgentId: "agent-external" }),
    pending({ id: "p-open" }),
  ];
  ui.show(windows, jobs, [], { coordinator: { running } });
  const cards = ui.cards();
  for (const name of ["off", "cannot", "missing"])
    assert.deepEqual(readRow(cards.get("fixture/w-" + name)), cardRow("w-" + name, { work: "Task p-" + name, chip: W.awaiting, hint: W.manual, primary: W.show }), name);
  assert.deepEqual(readRow(cards.get("fixture/w-remind")), cardRow("w-remind", { work: "Task p-remind", chip: W.awaiting, hint: W.remind, primary: W.show }));
  // A busy window keeps its current run in front; the pickup waits under it.
  assert.deepEqual(readRow(cards.get("fixture/w-busy")),
    cardRow("w-busy", { work: "Task busy-run", primary: W.show }));
  // Two windows carry the reserved agent, so neither row takes the task.
  for (const id of ["twin-a", "twin-b"]) assert.deepEqual(readRow(cards.get("fixture/" + id)), cardRow(id, { primary: W.show }), id);
  // Work reserved for an agent belongs to it even without one row to show it
  // on (two windows, or none read): it is not unpicked. Only p-open is.
  assert.deepEqual([...ui.homeRows.keys()], []);
  assert.equal(ui.doc.querySelector("#unlinked-toggle").textContent, W.unpicked(1));
  ui.openUnpicked(true);
  assert.deepEqual([...ui.homeRows.keys()], ["task:fixture:p-open"]);
  assert.deepEqual(readRow(ui.homeRows.get("task:fixture:p-open")),
    listRow("Task p-open", W.awaiting, "idle", { hint: running ? W.waiting : W.waiting + " · " + W.stopped }));
  assert.ok(!ui.doc.documentElement.textContent.includes(W.received), "no row says the task was received");
  // Manual pickup stays one click away, in the existing detail.
  assert.deepEqual(await after(ui, () => cards.get("fixture/w-off").rowWorkLink.click()), [
    ["openWork", "fixture", "p-off", "text-action terminal-row-work-link", undefined],
    ["openDetail", "task:fixture:p-off", "text-action terminal-row-work-link"]]);
  openMenu(ui, cards.get("fixture/w-busy").rowMenu).buttons.find(button => button.textContent === W.related).click();
  const queued = cards.get("fixture/w-busy").rowOwned.querySelector(".work-link");
  assert.deepEqual(await after(ui, () => queued.click()), [
    ["openWork", "fixture", "p-busy", "text-action work-link", undefined], ["openDetail", "task:fixture:p-busy", "text-action work-link"]]);
});

test("pickup reminders require a running window and enabled flags, never imply a claim", () => {
  const task = { status: "pending" };
  const active = { observation: { state: "running" } };
  assert.equal(pickupState(task, { ...active, canAutoReceive: true, autoReceive: true }), "remind");
  for (const flags of [{ canAutoReceive: true, autoReceive: false }, { canAutoReceive: false, autoReceive: true }, {}, { canAutoReceive: "true", autoReceive: "true" }])
    assert.equal(pickupState(task, { ...active, ...flags }), "manual", JSON.stringify(flags));
  for (const state of ["idle", "exited", "unknown", "starting", undefined])
    assert.equal(pickupState(task, { observation: { state }, canAutoReceive: true, autoReceive: true }), "waiting", state);
  assert.equal(pickupState(task, null), "waiting");
  for (const status of ["in_progress", "blocked", "completed"])
    assert.equal(pickupState({ status }, { canAutoReceive: true, autoReceive: true }), null, status);
});

for (const lang of ["zh", "en"]) test(`resume is a primary action only when the backend permits it (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  ui.show([
    cli({ id: "closed", nativeSessionId: "saved-closed", observation: { state: "exited" } }),
    cli({ id: "retry", nativeSessionId: "saved-retry", observation: { state: "unknown", code: "runner_not_confirmed" } }),
    cli({ id: "uncertain", nativeSessionId: "saved-uncertain", canOpen: false, observation: { state: "unknown" } }),
  ], []);
  const cards = ui.cards();
  for (const id of ["closed", "retry"]) {
    const card = cards.get("fixture/" + id);
    assert.equal(readRow(card).primary, W.resume);
    assert.deepEqual(await after(ui, () => card.rowPrimary.click()), [["openTerminal", id]]);
  }
  const uncertain = cards.get("fixture/uncertain");
  assert.equal(readRow(uncertain).primary, W.refresh);
  assert.deepEqual(await after(ui, () => uncertain.rowPrimary.click()), [["loadTerminals"]]);
  const retry = cards.get("fixture/retry");
  retry.button.disabled = true;
  ui.paintRow(retry);
  assert.equal(retry.rowPrimary.disabled, true);
  assert.deepEqual(await after(ui, () => retry.rowPrimary.click()), []);
  retry.open.uncertain = true;
  retry.button.textContent = ui.t("Retry confirmation");
  retry.button.disabled = false;
  ui.paintRow(retry);
  assert.equal(readRow(retry).primary, ui.t("Retry confirmation"));
});

test("a saved request for input keeps the reply path until the work finishes", () => {
  for (const status of ["pending", "in_progress", "blocked"]) assert.equal(attentionState({ status, needsInput: true }), "reply");
  for (const status of ["completed", "cancelled"]) assert.equal(attentionState({ status, needsInput: true }), null);
});
// 4. A Desktop row's identity comes only from one explicit wake binding for the same project and agent.
const UUID = "00000000-0000-4000-8000-000000000001";
test("Desktop chat references use only the uniquely bound native session", async () => {
  const ui = load("en");
  ui.show([], [], [desktopAgent("planner")], { desktopWake: [
    { project: "fixture", agentId: "planner", threadId: UUID, threadTitle: "Release plan", enabled: true, revision: 1, state: "ready" },
  ] });
  const row = ui.homeRows.get("desktop:fixture:planner");
  const { buttons } = openMenu(ui, row.menu);
  assert.deepEqual(await after(ui, () => menuItem(buttons, "Copy chat reference").click()), []);
  assert.deepEqual(ui.clipboard.written, ["codex-desktop:" + UUID]);
});

for (const lang of ["zh", "en"]) test(`Desktop rows copy and guard only with a unique explicit binding (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  const agents = [
    desktopAgent("planner", { displayName: "Planner" }),
    desktopAgent("codex-desktop-" + UUID),
    desktopAgent("twice", { displayName: "Twice bound" }),
    desktopAgent("shared", { displayName: "Shared here" }),
    desktopAgent("shared", { project: "other", displayName: "Shared there" }),
  ];
  const desktopWake = [
    { project: "fixture", agentId: "planner", threadId: "thread-planner", threadTitle: "Release plan", enabled: true, revision: 1, state: "ready",
      capabilities: { messageWake: true } },
    { project: "fixture", agentId: "twice", threadId: "thread-1", enabled: true },
    { project: "fixture", agentId: "twice", threadId: "thread-2", enabled: true },
    { project: "fixture", agentId: "shared", threadId: "thread-shared", enabled: false },
  ];
  const windows = [
    // One window with several contexts; contexts never decide the identity.
    cli({ id: "w1", title: "Alpha", desktopSources: [{ threadId: "thread-side", title: "Side thread" }, { threadId: "thread-planner" }] }),
    cli({ id: "w2", title: "Beta", desktopSource: { threadId: "thread-planner" } }),
    // The thread an id prefix would suggest; nothing binds it.
    cli({ id: "w3", title: "Gamma", desktopSource: { threadId: UUID } }),
    cli({ project: "other", id: "w4", title: "Delta", desktopSources: [{ threadId: "thread-shared" }] }),
  ];
  ui.show(windows, [], agents, { desktopWake });
  const key = (agentId, project = "fixture") => `desktop:${project}:${agentId}`;
  assert.deepEqual([...ui.homeRows.keys()].sort(), [key("codex-desktop-" + UUID), key("planner"), key("shared"), key("twice"), key("shared", "other")]);
  assert.deepEqual(readRow(ui.homeRows.get(key("planner"))), listRow("Release plan", W.conversationUnknown, "off"));
  assert.ok(ui.homeRows.get(key("planner")).hit.title.includes(connectedTo(lang, ["Alpha", "Beta"])));
  assert.deepEqual(readRow(ui.homeRows.get(key("codex-desktop-" + UUID))), listRow("Codex Desktop", W.conversationUnknown, "off"));
  assert.deepEqual(readRow(ui.homeRows.get(key("twice"))), listRow("Twice bound", W.conversationUnknown, "off"));
  // Bound here, but the window linking that thread belongs to another project.
  assert.deepEqual(readRow(ui.homeRows.get(key("shared"))), listRow("Shared here", W.conversationUnknown, "off"));
  assert.deepEqual(readRow(ui.homeRows.get(key("shared", "other"))), listRow("Shared there", W.conversationUnknown, "off"));
  // Copy is offered only with a unique binding; otherwise the entry says why.
  for (const [agentId, project, bound] of [["planner", "fixture", true], ["shared", "fixture", true], ["codex-desktop-" + UUID, "fixture", false],
    ["twice", "fixture", false], ["shared", "other", false]]) {
    const row = ui.homeRows.get(key(agentId, project));
    const { menu, buttons } = openMenu(ui, row.menu);
    assert.deepEqual(menuRows([menuItem(buttons, W.copy)])[0], bound ? [W.copy, false, null] : [W.copy, true, W.noId], agentId + "@" + project);
    row.menu.click();
    assert.ok(!menu.isConnected && ui.doc.activeElement === row.menu, "the same trigger closes its menu");
  }
  // The bound row copies its real thread id and switches its own binding; nothing is guessed from the agent id.
  const planner = ui.homeRows.get(key("planner"));
  let open = openMenu(ui, planner.menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, false, null], [W.guard, false, null], [W.notify, false, null], [ui.t("Guard settings"), false, null], [W.archive, true, W.noArchive]]);
  assert.deepEqual(desktopSwitchStates(open.buttons, W), ["false", "true"]);
  await after(ui, () => menuItem(open.buttons, W.copy).click());
  assert.deepEqual(ui.clipboard.written, ["thread-planner"]);
  assert.equal(planner.copy.hidden, false);
  assert.equal(planner.copy.textContent, W.copied);
  open = openMenu(ui, planner.menu);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.guard).click()), [["setDesktopRecovery", { agentId: "planner", enabled: true, expectedRevision: 1 }, "fixture"]]);
  assert.ok(!open.menu.isConnected && ui.doc.activeElement === planner.menu, "a switch closes the menu");
  assert.equal(planner.copy.textContent, W.guardOn);
  open = openMenu(ui, planner.menu);
  assert.deepEqual(desktopSwitchStates(open.buttons, W), ["true", "true"]);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.notify).click()), [["setDesktopWake", { agentId: "planner", enabled: false, expectedRevision: 2 }, "fixture"]]);
  assert.equal(planner.copy.textContent, W.notifyOff);
  // The name and Details menu action open the shared drawer and return focus.
  await after(ui, () => planner.hit.click());
  const drawer = ui.doc.querySelector("#desktop-window-detail");
  assert.ok(drawer.open); assert.equal(drawer.dataset.agentId, "planner");
  assert.ok(drawer.textContent.includes("thread-planner"));
  drawer.querySelector(".terminal-sheet-close").click();
  assert.equal(drawer.open, false); assert.equal(ui.doc.activeElement, planner.hit);
  open = openMenu(ui, planner.menu);
  menuItem(open.buttons, W.details).click();
  assert.ok(drawer.open && drawer.textContent.includes("fixture"));
  drawer.querySelector(".terminal-sheet-close").click();
  assert.equal(drawer.open, false); assert.equal(ui.doc.activeElement, planner.menu);
  // A guard that stopped offers one reconnect; a refused save says why under the row.
  Object.assign(ui.state.data.desktopWake[0], { revision: 4, recovery: { enabled: true, state: "paused", code: null } });
  ui.server.desktop = (action, input) => ({ ...ui.state.data.desktopWake[0], recovery: { enabled: true, state: "watching", code: null },
    continuation: { sent: true }, revision: input.expectedRevision + 1 });
  open = openMenu(ui, planner.menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, false, null], [W.guard, false, W.paused], [W.reconnect, false, null], [W.notify, false, null],
    [ui.t("Guard settings"), false, null], [W.archive, true, W.noArchive]]);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.reconnect).click()),
    [["setDesktopRecovery", { agentId: "planner", enabled: true, continueNow: true, expectedRevision: 4 }, "fixture"]]);
  assert.equal(planner.copy.textContent, W.continued);
  ui.server.desktop = () => { throw new Error("Wakeup settings changed. Refresh before saving."); };
  open = openMenu(ui, planner.menu);
  await after(ui, () => menuItem(open.buttons, W.notify).click());
  assert.equal(planner.copy.querySelector(".form-error")?.textContent, W.wakeConflict);
  open = openMenu(ui, planner.menu);
  assert.deepEqual(menuRows(open.buttons).map(entry => entry[1]), [false, false, false, false, false, true], "a failed save leaves the switches usable");
  planner.menu.click();
  open = openMenu(ui, ui.homeRows.get(key("codex-desktop-" + UUID)).menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, true, W.noId], [W.connect, false, null], [W.archive, true, W.notConnected]]);
  ui.homeRows.get(key("codex-desktop-" + UUID)).menu.click();
  // A CLI window copies its own terminal id; when the clipboard fails the id stays selectable.
  const card = ui.cards().get("fixture/w1");
  open = openMenu(ui, card.rowMenu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, false, null], [W.guard, true, W.noGuard], [W.rename, false, null]]);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.guard).click()), []);
  assert.ok(open.menu.isConnected, "an unavailable entry leaves the menu open");
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.rename).click()), [["openDetails", "w1", "settings"]]);
  assert.ok(ui.doc.activeElement === card.titleInput, "rename lands on the existing title field");
  open = openMenu(ui, card.rowMenu);
  await after(ui, () => menuItem(open.buttons, W.copy).click());
  assert.equal(ui.clipboard.written.at(-1), "w1");
  assert.equal(card.rowCopy.textContent, W.copied);
  ui.clipboard.fail = true;
  open = openMenu(ui, card.rowMenu);
  await after(ui, () => menuItem(open.buttons, W.copy).click());
  const field = card.rowCopy.querySelector("input.copy-fallback");
  assert.ok(field && field.readOnly && field.selected && ui.doc.activeElement === field);
  assert.equal(field.value, "w1");
  assert.equal(card.rowCopy.textContent, W.selectToCopy);
  assert.equal(ui.clipboard.written.length, 2);
});
for (const lang of ["zh", "en"]) test(`a connected Desktop conversation stays listed offline and after its last switch turns off (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  const offline = { effectiveStatus: "unavailable", stale: true };
  ui.show([], [], [desktopAgent("kept", offline), desktopAgent("quiet", offline)], { desktopWake: [
    { project: "fixture", agentId: "kept", threadId: "thread-kept", enabled: true, revision: 1, state: "ready", capabilities: { messageWake: true } },
    { project: "fixture", agentId: "quiet", threadId: "thread-quiet", enabled: false, revision: 1, state: "paused" },
  ] });
  // A connected chat is a row of the list even offline with every switch off;
  // it sinks by its last use, and archiving is how it leaves the list.
  assert.deepEqual([...ui.homeRows.keys()], ["desktop:fixture:kept", "desktop:fixture:quiet"]);
  const kept = ui.homeRows.get("desktop:fixture:kept");
  const open = openMenu(ui, kept.menu);
  assert.deepEqual(desktopSwitchStates(open.buttons, W), ["false", "true"]);
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.notify).click()), [["setDesktopWake", { agentId: "kept", enabled: false, expectedRevision: 1 }, "fixture"]]);
  assert.ok(ui.homeRows.get("desktop:fixture:kept") === kept && kept.node.isConnected, "the row stays where it was switched");
  assert.equal(kept.copy.textContent, W.notifyOff);
  assert.deepEqual(desktopSwitchStates(openMenu(ui, kept.menu).buttons, W), ["false", "false"], "and can be switched back on");
  kept.menu.click();
});
test("a confirmed deleted Desktop conversation leaves the home list even with a saved binding", () => {
  const ui = load("en"), binding = { project: "fixture", agentId: "removed", threadId: "thread-removed", deleted: true, revision: 4 };
  ui.show([], [], [desktopAgent("removed"), desktopAgent("present")], { desktopWake: [binding] });
  assert.deepEqual([...ui.homeRows.keys()], ["desktop:fixture:present"]);
  binding.deleted = false; ui.renderHome();
  assert.ok(ui.homeRows.has("desktop:fixture:removed"), "a restored native conversation can be listed again");
});
for (const lang of ["zh", "en"]) test(`an automatically paused Desktop guard has an explicit resume action (${lang})`, async () => {
  const ui = load(lang), binding = { project: "fixture", agentId: "paused", threadId: "thread-paused", revision: 4,
    recovery: { enabled: false, state: "paused", code: "desktop_rate_limit_limit" } };
  ui.show([], [], [desktopAgent("paused")], { desktopWake: [binding] });
  const row = ui.homeRows.get("desktop:fixture:paused"), open = openMenu(ui, row.menu);
  const label = lang === "zh" ? "恢复守护" : "Resume recovery";
  assert.deepEqual(await after(ui, () => menuItem(open.buttons, label).click()),
    [["setDesktopRecovery", { agentId: "paused", enabled: true, expectedRevision: 4 }, "fixture"]]);
});
// 5. A running window's guard is one switch for its own saved conversation.
for (const lang of ["zh", "en"]) test(`a running window's guard switch saves only its own conversation (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang);
  const sid = "11111111-1111-4111-8111-111111111111", cid = "22222222-2222-4222-8222-222222222222";
  ui.show([
    cli({ id: "w-on", nativeSessionId: sid, canRecover: true, recover: false, revision: 4 }),
    cli({ id: "w-codex", agentType: "codex", nativeSessionId: cid, canRecover: true, recover: true, revision: 9 }),
    cli({ id: "w-old", nativeSessionId: sid, canRecover: false, recover: false, revision: 1 }),
    cli({ id: "w-exited", nativeSessionId: sid, canRecover: true, recover: true, revision: 2, observation: { state: "exited" } }),
  ], []);
  const cards = ui.cards();
  const guardOf = card => {
    const { buttons } = openMenu(ui, card.rowMenu);
    const index = buttons.findIndex(button => button.own === W.guard);
    return { button: buttons[index], row: index < 0 ? null : [...menuRows(buttons)[index], switches(buttons)[index]] };
  };
  const on = cards.get("fixture/w-on");
  let guard = guardOf(on);
  assert.deepEqual(guard.row, [W.guard, false, null, "false"]);
  assert.deepEqual(await after(ui, () => guard.button.click()), [
    ["setRecoverySessions", { sessionIds: ["claude:" + sid], enabled: true, expectedRevisions: { ["claude:" + sid]: 4 } }, "fixture"]]);
  assert.equal(on.record.revision, 5);
  assert.equal(on.record.recover, true);
  assert.ok(ui.doc.activeElement === on.rowMenu, "a switch closes the menu");
  assert.equal(on.rowCopy.textContent, W.guardOn);
  // Turning it off always works and names the CLI's own session.
  const codex = cards.get("fixture/w-codex");
  guard = guardOf(codex);
  assert.deepEqual(guard.row, [W.guard, false, null, "true"]);
  assert.deepEqual(await after(ui, () => guard.button.click()), [
    ["setRecoverySessions", { sessionIds: ["codex-cli:" + cid], enabled: false, expectedRevisions: { ["codex-cli:" + cid]: 9 } }, "fixture"]]);
  assert.equal(codex.record.revision, 10);
  assert.equal(codex.record.recover, false);
  assert.equal(codex.rowCopy.textContent, W.guardOff);
  // A refused save says why under the row.
  ui.server.sessions = input => ({ results: input.sessionIds.map(id => ({ id, ok: false, code: "revision_conflict" })) });
  guard = guardOf(on);
  assert.deepEqual(await after(ui, () => guard.button.click()), [
    ["setRecoverySessions", { sessionIds: ["claude:" + sid], enabled: false, expectedRevisions: { ["claude:" + sid]: 5 } }, "fixture"], ["loadPortion", "claude", true]]);
  assert.equal(on.rowCopy.querySelector(".form-error")?.textContent, W.conflict);
  // While a save is in flight the switch says so and can't be pressed again.
  let finish;
  ui.server.sessions = input => new Promise(resolve => { finish = () => resolve({ results: [{ id: input.sessionIds[0], ok: true, enabled: input.enabled, revision: input.expectedRevisions[input.sessionIds[0]] + 1 }] }); });
  guard = guardOf(on);
  guard.button.click();
  await settle();
  assert.equal(on.rowCopy.textContent, W.saving);
  assert.deepEqual(guardOf(on).row, [W.guard, true, W.saving, "true"]);
  on.rowMenu.click();
  finish();
  await settle();
  assert.equal(on.rowCopy.textContent, W.guardOff);
  // Turning it on needs a CLI that supports recovery; the entry says why and the menu stays.
  const old = cards.get("fixture/w-old");
  guard = guardOf(old);
  assert.deepEqual(guard.row, [W.guard, true, W.noRecover, "false"]);
  assert.deepEqual(await after(ui, () => guard.button.click()), []);
  assert.ok(ui.doc.body.querySelector(".work-menu")?.isConnected, "an unavailable switch leaves the menu open");
  old.rowMenu.click();
  // A stopped window sets its guard for the next launch in Details, not here.
  const exited = cards.get("fixture/w-exited");
  assert.equal(guardOf(exited).row, null);
  exited.rowMenu.click();
  // A read-only panel shows the state without a way to change it.
  ui.state.data.readOnly = true;
  assert.deepEqual(guardOf(on).row, [W.guard, true, null, "false"]);
});
// 6. Archiving a Desktop chat: one request locked to its binding, a result for
// that chat only, and an unconfirmed result is never sent again by itself.
for (const lang of ["zh", "en"]) test(`a Desktop chat archives and restores through its own binding, one request at a time (${lang})`, async () => {
  const W = WORDS[lang], ui = load(lang), agent = desktopAgent("planner");
  const binding = { project: "fixture", agentId: "planner", threadId: "thread-planner", threadTitle: "Release plan", enabled: true, revision: 3,
    state: "ready", archived: false, capabilities: { messageWake: true, archive: true }, recovery: { enabled: true, state: "watching", code: null } };
  ui.show([], [], [agent], { desktopWake: [binding] });
  const row = ui.homeRows.get("desktop:fixture:planner");
  const handed = () => ui.context.externalRows.find(entry => entry.key === row.key);
  // Calls with the request id checked and set aside.
  const sent = calls => calls.map(([kind, input, project]) => {
    if (kind !== "archiveDesktopThread") return [kind];
    assert.match(input.requestId, /^ui-archive-[a-z0-9][a-z0-9._:-]{0,116}$/);
    const { requestId, ...rest } = input;
    return [kind, rest, project];
  });
  let open = openMenu(ui, row.menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, false, null], [W.guard, false, null], [W.notify, false, null], [ui.t("Guard settings"), false, null], [W.archive, false, null]]);
  assert.equal(menuItem(open.buttons, W.archive).title, W.archiveHint);
  assert.deepEqual(sent(await after(ui, () => menuItem(open.buttons, W.archive).click())), [
    ["archiveDesktopThread", { agentId: "planner", threadId: "thread-planner", expectedRevision: 3, archived: true }, "fixture"], ["refresh"]]);
  assert.equal(row.copy.textContent, W.archived);
  assert.deepEqual([row.status.textContent, row.indicator.dataset.tone, row.node.classList.contains("archived")], [W.archived, "off", true]);
  assert.deepEqual([binding.archived, binding.enabled, binding.recovery.enabled, binding.revision], [true, false, false, 4], "the returned binding is kept");
  assert.equal(handed().archived, true, "the list files it under Archived");
  // An archived chat keeps its switches off until it is restored.
  open = openMenu(ui, row.menu);
  assert.deepEqual(menuRows(open.buttons), [[W.details, false, null], [W.copy, false, null], [W.restore, false, null]]);
  assert.equal(menuItem(open.buttons, W.restore).title, W.restoreHint);
  assert.deepEqual(sent(await after(ui, () => menuItem(open.buttons, W.restore).click())), [
    ["archiveDesktopThread", { agentId: "planner", threadId: "thread-planner", expectedRevision: 4, archived: false }, "fixture"], ["refresh"]]);
  assert.equal(row.copy.textContent, W.restored);
  assert.deepEqual([binding.archived, binding.enabled, binding.revision], [false, false, 5]);
  open = openMenu(ui, row.menu);
  assert.deepEqual(desktopSwitchStates(open.buttons, W), ["false", "false"], "restoring leaves wakeup and the guard off");
  row.menu.click();
  // In flight: the row says so, keeps its place in the list and takes no second request.
  let finish;
  ui.server.archive = input => new Promise(resolve => { finish = () => resolve({ threadId: input.threadId, archived: true, duplicate: false,
    binding: { ...binding, archived: true, revision: input.expectedRevision + 1 } }); });
  open = openMenu(ui, row.menu);
  menuItem(open.buttons, W.archive).click();
  await settle();
  assert.equal(row.status.textContent, W.archiving);
  assert.equal(handed().pending, true);
  open = openMenu(ui, row.menu);
  assert.deepEqual(menuRows([menuItem(open.buttons, W.archive)])[0], [W.archive, true, W.inFlight]);
  assert.deepEqual(menuRows([menuItem(open.buttons, W.guard), menuItem(open.buttons, W.notify)]).map(entry => entry[1]), [true, true], "the switches wait for it too");
  row.menu.click();
  finish();
  await settle();
  assert.equal(row.status.textContent, W.archived);
  assert.equal(binding.revision, 6);
  // A result for another chat, or no readable answer, is unconfirmed: the row
  // says to refresh, and nothing is sent again by itself.
  binding.archived = false;
  for (const answer of [() => ({ threadId: "thread-other", archived: true, binding: { ...binding, archived: true, revision: 99 } }),
    () => { throw Object.assign(new Error("The Desktop archive result is unconfirmed. Refresh its state before retrying."), { status: 503, code: "desktop_archive_unconfirmed" }); },
    () => { throw Object.assign(new Error("unreadable"), { unconfirmed: true }); }]) {
    ui.state.desktopArchive.clear();
    ui.renderHome();
    ui.server.archive = answer;
    open = openMenu(ui, row.menu);
    assert.deepEqual(sent(await after(ui, () => menuItem(open.buttons, W.archive).click())).map(entry => entry[0]), ["archiveDesktopThread", "refresh"]);
    assert.equal(row.copy.querySelector(".form-error")?.textContent, W.refreshToCheck);
    assert.deepEqual([row.status.textContent, row.indicator.dataset.tone], [W.unconfirmedShort, "attention"]);
    assert.equal(binding.revision, 6, "an unconfirmed answer changes nothing it reported");
    assert.equal(ui.desktopBatch(agent).reason, "A request for this window is still unconfirmed.");
    open = openMenu(ui, row.menu);
    assert.deepEqual(menuRows([menuItem(open.buttons, W.archive)])[0], [W.archive, true, W.stillUnconfirmed]);
    assert.deepEqual(await after(ui, () => menuItem(open.buttons, W.archive).click()), [], "an unconfirmed request is not resent");
    row.menu.click();
    const original = [...ui.state.desktopArchive.values()][0].lock;
    const restored = vm.runInContext("loadDesktopArchiveAttempts()", ui.context);
    assert.equal(restored.get("fixture:planner").lock.requestId, original.requestId, "page reload preserves the request identity");
    ui.server.archive = input => ({ threadId: input.threadId, archived: true, duplicate: true,
      binding: { ...binding, archived: true, revision: binding.revision + 1 } });
    open = openMenu(ui, row.menu);
    const confirm = menuItem(open.buttons, lang === "zh" ? "核对结果" : "Check result");
    const checked = await after(ui, () => confirm.click());
    const sentCheck = checked.find(([kind]) => kind === "archiveDesktopThread")[1];
    assert.equal(sentCheck.requestId, original.requestId);
    assert.equal(sentCheck.confirmOnly, true);
    assert.equal(ui.state.desktopArchive.size, 0);
    // Reset the synthetic binding for the next independent failure case.
    binding.archived = false; binding.revision = 6;
    ui.state.desktopWakeSaves.clear();
  }
  // A refusal says which one; the chat can be tried again.
  for (const [code, words] of [["desktop_archive_busy", W.busy], ["desktop_wake_revision_conflict", W.changed]]) {
    ui.state.desktopArchive.clear();
    ui.renderHome();
    ui.server.archive = () => { throw Object.assign(new Error("server words"), { status: 409, code }); };
    open = openMenu(ui, row.menu);
    await after(ui, () => menuItem(open.buttons, W.archive).click());
    assert.equal(row.copy.querySelector(".form-error")?.textContent, words, code);
    assert.equal(ui.state.desktopArchive.size, 0, "a refusal leaves nothing unconfirmed");
    assert.equal(menuRows([menuItem(openMenu(ui, row.menu).buttons, W.archive)])[0][1], false);
    row.menu.click();
  }
  // A chat whose turn is running is not archived; restoring it stays possible.
  binding.recovery = { enabled: true, state: "running", checkedAt: new Date(Date.now() - 1000).toISOString() };
  ui.renderHome();
  assert.deepEqual(menuRows([menuItem(openMenu(ui, row.menu).buttons, W.archive)])[0], [W.archive, true, W.turnRunning]);
  row.menu.click();
  binding.archived = true;
  ui.renderHome();
  assert.equal(ui.desktopBatch(agent).restore, true);
  // The batch takes the same locked request, once per thread.
  binding.archived = false;
  binding.recovery = { enabled: false, state: "disabled" };
  const batch = ui.desktopBatch(agent);
  assert.deepEqual([batch.restore, batch.title, batch.dedupe], [false, "Release plan", "desktop-thread:thread-planner"]);
  ui.state.data.readOnly = true;
  assert.equal(ui.desktopBatch(agent).reason, "Read-only");
});
test("Connections & settings lists only windows that joined from outside the panel", () => {
  const ui = load("en");
  const agents = [
    { agentId: "terminal-claude-1", runtime: "external" }, { agentId: "terminal-codex-2", runtime: "external" },
    { agentId: "agent-joined", runtime: "external" }, { agentId: "outside-cc", runtime: "external" },
    desktopAgent("desk"), { agentId: "worker", runtime: "cli" },
  ];
  // Panel windows by their ids, including one the window list has not loaded yet.
  const windows = [cli({ id: "w1", agentId: "terminal-claude-1" }), cli({ id: "w2", agentId: "agent-joined" })];
  assert.deepEqual([...ui.outsideAgents(agents, windows)].map(agent => agent.agentId), ["outside-cc"]);
  assert.deepEqual([...ui.outsideAgents(agents, null)].map(agent => agent.agentId), ["agent-joined", "outside-cc"]);
});
test("Desktop identity needs exactly one binding with a thread id for the same project and agent", () => {
  const bindings = [
    { project: "fixture", agentId: "planner", threadId: "thread-planner", threadTitle: "Release plan" },
    { project: "fixture", agentId: "twice", threadId: "thread-1" }, { project: "fixture", agentId: "twice", threadId: "thread-2" },
    { project: "fixture", agentId: "shared", threadId: "thread-shared" },
    { project: "fixture", agentId: "blank", threadId: "" }, { project: "fixture", agentId: "numeric", threadId: 7 },
  ];
  assert.deepEqual(desktopIdentity(bindings, "fixture", "planner"), { threadId: "thread-planner", title: "Release plan" });
  assert.deepEqual(desktopIdentity(bindings, "fixture", "shared"), { threadId: "thread-shared", title: null });
  for (const [project, agentId] of [["fixture", "twice"], ["other", "shared"], ["fixture", "codex-desktop-" + UUID], ["fixture", "blank"], ["fixture", "numeric"]])
    assert.equal(desktopIdentity(bindings, project, agentId), null, project + "/" + agentId);
  assert.equal(desktopIdentity(undefined, "fixture", "planner"), null);
});

test("one native Desktop chat keeps cross-project work on its recovery owner's single row", () => {
  const ui = load("en"), agents = [desktopAgent("same", { project: "old" }), desktopAgent("same", { project: "fixture" })];
  const bindings = agents.map(agent => ({ project: agent.project, agentId: agent.agentId, threadId: UUID,
    threadTitle: "Project review", revision: 1, enabled: true, capabilities: { archive: true }, recovery: { enabled: false } }));
  const owners = [{ threadId: UUID, project: "fixture", agentId: "same" }];
  const before = structuredClone({ agents, bindings });
  ui.show([], [pending({ id: "old-work", project: "old", targetAgentId: "same" }), pending({ id: "new-work", targetAgentId: "same" })], agents,
    { desktopWake: bindings, desktopOwners: owners });
  assert.deepEqual([...ui.homeRows.keys()], ["desktop:fixture:same"]);
  const row = ui.homeRows.get("desktop:fixture:same");
  assert.equal(row.hit.textContent, "Project review");
  const grouped = groupDesktopAgents(agents, bindings, owners);
  const placed = placeWork([
    { project: "old", open: true, members: [pending({ id: "old-work", project: "old", targetAgentId: "same" })] },
    { project: "fixture", open: true, members: [pending({ id: "new-work", targetAgentId: "same" })] },
  ], [], grouped);
  assert.deepEqual(placed.rows.get("desktop:fixture:same").map(entry => entry.member.id), ["old-work", "new-work"]);
  assert.equal(placed.unpicked.length, 0);
  assert.deepEqual([...ui.context.externalRows[0].projects].sort(), ["fixture", "old"]);
  assert.equal(typeof ui.desktopBatch(grouped[0]).run, "function");
  assert.deepEqual({ agents, bindings }, before, "display grouping never changes stored registrations or work");
  assert.ok(groupDesktopAgents(agents, bindings, [])[0].desktopOwnerUnconfirmed);
  assert.equal(ui.desktopBatch(groupDesktopAgents(agents, bindings, [])[0]).run, undefined);
  assert.equal(groupDesktopAgents(agents, bindings.map((binding, index) => ({ ...binding, threadId: `distinct-${index}` }))).length, 2,
    "equal names and agent IDs never merge distinct native conversations");
});

test("Desktop grouping checks each project's binding without rescanning unrelated rows", () => {
  const agents = Array.from({ length: 64 }, (_, i) => ({ project: "project-" + i, agentId: "shared" }));
  let reads = 0;
  const bindings = agents.map(agent => ({
    get project() { reads++; return agent.project; },
    agentId: agent.agentId, threadId: agent.project,
  }));
  const owners = [{ project: agents[1].project, agentId: "shared", threadId: "merged" }];
  bindings[0].threadId = bindings[1].threadId = "merged";
  bindings.push({ project: agents[2].project, agentId: "shared", threadId: "merged" });
  const grouped = groupDesktopAgents(agents, bindings, owners);
  assert.equal(grouped.length, 63);
  assert.equal(grouped[0].project, agents[1].project);
  assert.deepEqual(grouped[0].desktopAssociations, agents.slice(0, 2));
  assert.equal(grouped[1], agents[2], "ambiguous registrations retain their own row");
  assert.ok(reads <= 3 * agents.length, "read bindings in proportion to their count");
});

test("settled history skips run lookup while a current member in a closed group still appears", () => {
  let reads = 0;
  const terminal = { get project() { reads++; return "project"; }, id: "window", runId: "run", observation: { state: "running" } };
  const history = { status: "completed", run: { terminalId: "window", runId: "run" } };
  const closed = { project: "project", open: false, members: [history] };
  assert.equal(placeWork([closed], [terminal], []).rows.size, 0);
  assert.equal(reads, 0);
  const current = { ...history, status: "in_progress", executionObservation: { state: "running" } };
  const group = { ...closed, members: [history, current] };
  const placed = placeWork([group], [terminal], []);
  assert.deepEqual(placed.rows.get("terminal:project:window").map(row => [row.kind, row.member]), [["current", current]]);
});

test("a merged Desktop row retains project notifications and an alias's unconfirmed archive", async () => {
  const ui = load("en"), agents = [desktopAgent("same", { project: "old" }), desktopAgent("same", { project: "fixture" })];
  const bindings = agents.map(agent => ({ project: agent.project, agentId: agent.agentId, threadId: UUID,
    threadTitle: "Project review", revision: 1, enabled: agent.project === "fixture", capabilities: { archive: true, messageWake: true }, recovery: { enabled: false } }));
  const owners = [{ threadId: UUID, project: "fixture", agentId: "same" }];
  ui.show([], [], agents, { desktopWake: bindings, desktopOwners: owners });
  const grouped = groupDesktopAgents(agents, bindings, owners)[0], row = ui.homeRows.get("desktop:fixture:same");
  assert.match(ui.context.externalRows[0].text, /old/);
  let menu = openMenu(ui, row.menu);
  const oldWake = menuItem(menu.buttons, "Notify on messages or results · old");
  const currentWake = menuItem(menu.buttons, "Notify on messages or results · fixture");
  assert.ok(oldWake && currentWake);
  const calls = await after(ui, () => oldWake.click());
  assert.equal(calls.find(([kind]) => kind === "setDesktopWake")[2], "old");
  assert.equal(bindings[1].revision, 1, "the other project's notification setting is untouched");
  const lock = { project: "old", agentId: "same", threadId: UUID, expectedRevision: 2, requestId: "original-alias-request", archived: true };
  ui.state.desktopArchive.set("old:same", { uncertain: true, lock });
  ui.renderHome();
  assert.equal(row.status.textContent, "Unconfirmed");
  assert.equal(ui.context.externalRows[0].pending, true);
  assert.equal(ui.desktopBatch(grouped).run, undefined);
  menu = openMenu(ui, row.menu);
  assert.equal(menuItem(menu.buttons, "Recovery guard").getAttribute("aria-disabled"), "true");
  assert.equal(menuItem(menu.buttons, "Notify on messages or results · fixture").getAttribute("aria-disabled"), "true");
  const check = menuItem(menu.buttons, "Check result");
  assert.notEqual(check.getAttribute("aria-disabled"), "true");
  const checked = await after(ui, () => check.click());
  const call = checked.find(([kind]) => kind === "archiveDesktopThread");
  assert.equal(call[2], "old");
  assert.equal(call[1].requestId, "original-alias-request");
  assert.equal(call[1].confirmOnly, true);
  assert.equal(ui.state.desktopArchive.size, 0);
  // Pending native receipts remain visible even after a page reload without a local lock.
  bindings[0].archiveReceipt = { state: "pending", requestId: "native-pending", expectedRevision: 3, archived: false };
  ui.renderHome();
  assert.equal(row.status.textContent, "Unconfirmed");
  assert.equal(ui.desktopBatch(grouped).run, undefined);
});

test("Desktop conversation status requires a fresh observation on the exact unique binding", () => {
  const now = Date.now(), checkedAt = new Date(now - 1000).toISOString();
  const binding = { project: "fixture", agentId: "planner", threadId: "thread-planner", enabled: false,
    recovery: { enabled: true, state: "running", checkedAt } };
  const read = (bindings) => desktopConversationStatus(bindings, "fixture", "planner", now);
  assert.deepEqual(read([binding]), { label: "Running", tone: "running", checkedAt });
  const unknown = { label: "Conversation state unconfirmed", tone: "off", checkedAt: null };
  for (const recovery of [
    { ...binding.recovery, enabled: false }, { ...binding.recovery, checkedAt: new Date(now - 120000).toISOString() },
    { ...binding.recovery, checkedAt: new Date(now + 1).toISOString() }, { ...binding.recovery, checkedAt: null },
    { ...binding.recovery, state: "paused", code: "desktop_delivery_unconfirmed" },
  ]) assert.deepEqual(read([{ ...binding, recovery }]), unknown);
  for (const bindings of [[{ ...binding, project: "other" }], [{ ...binding, agentId: "other" }], [{ ...binding, threadId: "" }], [binding, { ...binding }], []]) assert.deepEqual(read(bindings), unknown);
  assert.equal(read([{ ...binding, recovery: { ...binding.recovery, state: "unavailable", code: "desktop_connection_unavailable" } }]).label, "Conversation unavailable");
  assert.equal(read([{ ...binding, recovery: { ...binding.recovery, enabled: false, code: "desktop_archived" } }]).label, "Conversation archived");
});

for (const lang of ["zh", "en"]) test(`Desktop row separates native activity from stale or manually unavailable registration (${lang})`, () => {
  const ui = load(lang), agent = desktopAgent("planner", { effectiveStatus: "unavailable", status: "unavailable", stale: true, quality: "degraded" });
  const binding = { project: "fixture", agentId: "planner", threadId: "thread-planner", enabled: true,
    recovery: { enabled: true, state: "running", checkedAt: new Date(Date.now() - 1000).toISOString() } };
  ui.show([], [], [agent], { desktopWake: [binding] });
  const row = ui.homeRows.get("desktop:fixture:planner");
  assert.equal(row.status.textContent, lang === "zh" ? "运行中" : "Running");
  assert.equal(row.indicator.dataset.tone, "running");
  assert.match(row.status.title, lang === "zh" ? /任务调度状态.*不可用.*心跳已过期.*质量已降级/ : /Task dispatch status.*Unavailable.*Stale.*Degraded quality/);
  // Its time is real use only: neither the guard's check nor the registration heartbeat.
  assert.deepEqual([row.time.textContent, row.time.title], ["", ""]);
  assert.equal(agent.status, "unavailable");
  assert.equal(agent.quality, "degraded");
  binding.recovery.checkedAt = new Date(Date.now() - 120001).toISOString();
  ui.renderHome();
  assert.equal(row.status.textContent, WORDS[lang].conversationUnknown);
  assert.match(row.status.title, lang === "zh" ? /会话状态未确认/ : /Conversation state unconfirmed/);
  assert.equal(row.indicator.dataset.tone, "off");
  assert.equal(row.time.textContent, "", "a later guard check is not use");
  binding.lastSentAt = new Date(Date.now() - 5000).toISOString();
  ui.renderHome();
  assert.notEqual(row.time.textContent, "");
  assert.match(row.time.title, WORDS[lang].lastUsed, "a delivered wakeup is use");
  assert.ok(ui.calls.every(([kind]) => kind === "repaint"), "status rendering makes no mutation request");
});

test("approval visibility follows both the active view and the latest window list", () => {
  const ui = load("en");
  ui.show([], []);
  const approvals = ui.context.nativeApprovals;
  const trigger = ui.doc.querySelector("#open-native-approvals");
  const section = ui.doc.querySelector("#native-approvals");
  approvals.setTerminals([]);
  ui.selectClient("codex");
  assert.equal(trigger.hidden, true);
  const approval = { id: "one", state: "pending", expiresAt: new Date(Date.now() + 60000).toISOString() };
  approvals.setTerminals([cli({ id: "window", activity: { approval } })]);
  assert.equal(trigger.hidden, false);
  assert.equal(trigger.textContent, "Pending approvals (1)");
  trigger.click();
  assert.equal(section.hidden, false);
  ui.selectClient("antigravity-app");
  assert.equal(section.hidden, true);
  approvals.translate();
  assert.equal(trigger.hidden, true);
  ui.selectClient("codex");
  assert.equal(trigger.hidden, false);
  assert.equal(section.hidden, true);
  ui.state.view = "tasks";
  ui.selectClient("claude");
  approvals.setTerminals([], { complete: false });
  assert.equal(trigger.hidden, true);
  ui.state.view = "terminals";
  ui.selectClient("codex");
  assert.equal(trigger.hidden, false);
  assert.equal(trigger.textContent, "Pending approvals (?)");
  approvals.setTerminals([]);
  ui.selectClient("desktop");
  assert.equal(trigger.hidden, true);
});

test("display options move with the active window tools and close when switching surfaces", () => {
  const ui = load("zh");
  ui.show([cli({ id: "w1" })], [], []);
  const options = ui.doc.querySelector("#window-view-options");
  for (const [client, parent] of [["antigravity-app", ".app-connection-tools"], ["gemini-web", ".gemini-web-tools"], ["codex", ".page-actions"]]) {
    options.open = true;
    ui.selectClient(client);
    assert.equal(options.parentNode, ui.doc.querySelector(parent));
    assert.equal(options.open, false);
  }
});

test("the three client buttons filter rows, keep the choice and fall back to Codex CLI", () => {
  const ui = load("zh");
  ui.show([cli({ id: "w1" })], [job({ id: "loose" })], [desktopAgent("planner")],
    { desktopWake: [{ project: "fixture", agentId: "planner", threadId: "thread-planner" }] });
  const pressed = () => ui.switchButtons.map(button => button.getAttribute("aria-pressed"));
  const desktopRow = "desktop:fixture:planner", looseRow = "task:fixture:loose";
  const handed = () => ui.context.externalRows.map(row => row.key);
  assert.deepEqual([...ui.homeRows.keys()], [desktopRow]);
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, false);
  ui.openUnpicked(true);
  assert.deepEqual([...ui.homeRows.keys()].sort(), [desktopRow, looseRow]);
  ui.calls.length = 0;
  ui.selectClient("claude");
  assert.equal(ui.state.client, "claude");
  assert.equal(ui.storage.get("cli-link-client"), "claude");
  assert.deepEqual(pressed(), ["true", "false", "false"]);
  assert.equal(ui.doc.querySelector("#view-client").textContent, "CC");
  assert.deepEqual(ui.calls, [["closeWorkMenu"], ["setClient", "claude"]], "switching clients changes no window or work state");
  assert.equal(ui.context.clientFilter, "claude");
  assert.equal(ui.doc.querySelector("#terminal-workspace").dataset.client, "claude");
  // Unassigned work is visible under All, not misattributed to a client.
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true);
  assert.deepEqual([...ui.homeRows.keys()], [desktopRow], "the window list, not the page, hides Desktop rows outside the scope");
  assert.deepEqual(handed(), [desktopRow]);
  ui.selectClient("desktop");
  assert.deepEqual(pressed(), ["false", "false", "true"]);
  assert.equal(ui.doc.querySelector("#view-client").textContent, "Codex Desktop");
  assert.equal(ui.context.clientFilter, "desktop");
  assert.deepEqual(handed(), [desktopRow]);
  assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true);
  for (const value of ["bogus", "all"]) {
    ui.selectClient(value);
    assert.equal(ui.state.client, "codex");
    assert.equal(ui.storage.get("cli-link-client"), "codex");
    assert.equal(ui.doc.querySelector("#view-client").textContent, "Codex CLI");
    assert.deepEqual(pressed(), ["false", "true", "false"]);
    assert.equal(ui.doc.querySelector("#unlinked-work").hidden, true);
  }
});

test("client reminders and first-use guidance follow available windows without trapping a saved filter", () => {
  const ui = load("zh"), control = ui.doc.querySelector("#client-switch"), onboarding = ui.doc.querySelector("#window-onboarding");
  ui.show([], []);
  assert.equal(onboarding.hidden, false);
  assert.equal(control.hidden, false);
  const window = cli({ id: "one", observation: { state: "unknown" }, canOpen: false });
  ui.show([window], []);
  assert.equal(onboarding.hidden, true);
  assert.equal(control.hidden, false);
  ui.selectClient("codex");
  assert.equal(control.hidden, false, "a saved client with no windows still has access to the other clients");
  ui.show([window], [job({ id: "question", status: "blocked", needsInput: true, replyToAgentId: "planner" })], [desktopAgent("planner")]);
  assert.equal(control.hidden, false);
  // A reply destination is not where the work runs, so Desktop gets no reminder for it.
  assert.deepEqual(ui.switchButtons.map(button => button.dataset.attention), ["true", "false", "false"]);
  assert.equal(ui.switchButtons[0].getAttribute("aria-label"), "Claude Code · 需关注");
});

// The page is one window list. Task records open from the sidebar and come back.
test("task records stay one click away from the single window list", async () => {
  const page = await read("index.html");
  assert.ok(!page.includes("data-view="), "no page tabs next to the window list");
  for (const marker of ['id="desktop-windows"', 'id="refresh-terminals"', 'id="task-count"', 'id="terminal-count"', 'id="conversation-count"'])
    assert.ok(!page.includes(marker), marker);
  const sidebar = page.slice(page.indexOf('<aside class="app-sidebar"'), page.indexOf("</aside>"));
  assert.ok(sidebar.includes('id="open-task-records"'), "task records are in the sidebar");
  for (const marker of ['id="back-to-windows"', 'id="unlinked-work"', 'id="unlinked-toggle"', 'id="client-switch"', 'id="open-recovery-guard"',
    'id="dispatch-work"', 'id="work-show-archived"', 'id="terminal-select"', 'id="terminal-batch"', 'id="terminal-older"', 'id="terminal-history"'])
    assert.ok(page.includes(marker), marker);
  assert.ok(page.indexOf('id="conversation-workspace"') > page.indexOf('id="terminal-older"') && page.indexOf('id="conversation-workspace"') < page.indexOf('id="work-metrics"'),
    "older conversations open under the window list");
});
// Favicons follow the system color scheme with the PNG as fallback; the sidebar icon follows the panel theme.
// Chrome keeps a favicon per URL, so each link carries its file's hash and new artwork gets a new URL.
// SVGs are hashed with LF endings, as git stores and ships them.
test("both pages use the same favicons and the sidebar icon follows the panel theme", async () => {
  const icons = page => (page.match(/<link rel="icon"[^>]*>/g) || [])
    .map(tag => [tag.match(/href="([^"]+)"/)?.[1], tag.match(/media="([^"]+)"/)?.[1] || null]);
  const versioned = async file => {
    const bytes = await readFile(new URL("../web/" + file, import.meta.url));
    const data = file.endsWith(".svg") ? bytes.toString("utf8").replace(/\r\n/g, "\n") : bytes;
    return `/${file}?v=${createHash("sha256").update(data).digest("hex").slice(0, 12)}`;
  };
  const expected = [[await versioned("icon.png"), null], [await versioned("icon-small.svg"), "(prefers-color-scheme: light)"],
    [await versioned("icon-dark.svg"), "(prefers-color-scheme: dark)"]];
  const [home, terminal, css] = await Promise.all([read("index.html"), read("terminal.html"), read("dashboard.css")]);
  assert.deepEqual(icons(home), expected);
  assert.deepEqual(icons(terminal), expected);
  assert.ok(home.includes('class="brand-icon brand-icon-light" src="/icon-small.svg"'), "light sidebar icon");
  assert.ok(home.includes('class="brand-icon brand-icon-dark" src="/icon-dark.svg"'), "dark sidebar icon");
  const themeSelector = /\[data-theme\s*=\s*(["']?)dark\1\]/g;
  const rules = new Map();
  for (const match of css.matchAll(/([^{}]+)\{\s*display:\s*(none|block)\s*;?\s*\}/g)) {
    for (const selector of match[1].split(",")) rules.set(selector.trim().replace(themeSelector, "[data-theme=dark]"), match[2]);
  }
  for (const [theme, visible, hidden] of [["light", "light", "dark"], ["dark", "dark", "light"]]) {
    const display = icon => rules.get(`:root[data-theme=${theme}] .app-sidebar .brand-icon-${icon}`) ?? rules.get(`.app-sidebar .brand-icon-${icon}`);
    assert.notEqual(display(visible), "none", theme);
    assert.equal(display(hidden), "none", theme);
  }
});
// The same rows from what the real /api/snapshot and /api/terminals routes serve.
test("home rows read the real snapshot and window routes the same way (zh, en)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "workbench-home-api-"));
  const now = new Date().toISOString(), deadPid = 2147483647;
  const pausedId = "00000000-0000-4000-8000-000000000002";
  const windows = [
    cli({ id: "w-current", title: "Alpha", runId: "r-current", desktopSources: [{ threadId: "thread-planner", title: "Release plan" }] }),
    cli({ id: pausedId, title: "w-paused", runId: "r-paused", observation: { state: "exited" } }),
    cli({ id: "w-unconfirmed", agentType: "codex", runId: "r-unconfirmed" }),
    cli({ id: "w-off", agentId: "agent-off", canAutoReceive: true, autoReceive: false, observation: { state: "exited" } }),
    cli({ id: "w-prefixed", desktopSource: { threadId: UUID } }),
    cli({ project: "other", id: "w-current", runId: "r-current" }),
  ];
  const terminalService = { list: async (_root, project) => ({ terminals: windows.filter(terminal => !project || terminal.project === project) }) };
  const server = createDashboard({ root, project: "fixture", readOnly: true, terminalService });
  try {
    for (const [agentId, agentType, runtime, displayName] of [["desk-owner", "codex", "desktop", "Owner conversation"], ["planner", "codex", "desktop", "Planner"],
      ["codex-desktop-" + UUID, "codex", "desktop", "Unbound conversation"], ["agent-off", "claude", "external", "Off executor"]])
      await registerAgent(root, { project: "fixture", agentId, agentType, runtime, displayName });
    for (const [taskId, extra] of [["current"], ["old-run"], ["paused"], ["unconfirmed"], ["question", { replyToAgentId: "desk-owner" }],
      ["pickup", { targetAgentId: "agent-off" }], ["waiting"]])
      await createTask(root, { project: "fixture", taskId, title: "Task " + taskId, goal: "Synthetic fixture", ...extra });
    await createTask(root, { project: "other", taskId: "cross-project", title: "Task cross-project", goal: "Synthetic fixture" });
    // Runs as a claim records them; the snapshot observes each process itself.
    const runs = {
      fixture: { current: ["w-current", "r-current", process.pid], "old-run": ["w-current", "r-old", process.pid],
        paused: [pausedId, "r-paused", deadPid], unconfirmed: ["w-unconfirmed", "r-unconfirmed"] },
      other: { "cross-project": ["w-current", "r-current", process.pid] },
    };
    for (const [project, entries] of Object.entries(runs)) {
      const file = path.join(root, project, "workflow-state.json"), stored = JSON.parse(await readFile(file, "utf8"));
      for (const task of stored.tasks) {
        if (task.id === "question") Object.assign(task, { status: "blocked", needsInput: true });
        const run = entries[task.id];
        if (run) Object.assign(task, { status: "in_progress", run: { terminalId: run[0], runId: run[1], workerPid: run[2], startedAt: now } });
      }
      await atomicWrite(file, JSON.stringify(stored));
    }
    await atomicWrite(path.join(root, ".runtime/desktop-wake/fixture/planner.json"), JSON.stringify({ schemaVersion: 1, project: "fixture",
      agentId: "planner", threadId: "thread-planner", threadTitle: "Release plan", enabled: true, revision: 1 }));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const [snapshot, listing] = await Promise.all(["/api/snapshot?scope=all", "/api/terminals?scope=all"].map(async route => {
      const response = await fetch(base + route);
      assert.equal(response.status, 200, route);
      return response.json();
    }));
    // What the routes serve: the run as recorded and each process as observed.
    assert.deepEqual(snapshot.projects, ["fixture", "other"]);
    const served = Object.fromEntries(snapshot.tasks.map(task => [task.project + "/" + task.id, task]));
    assert.deepEqual(served["fixture/current"].run, { terminalId: "w-current", runId: "r-current", startedAt: now, workerPid: process.pid });
    assert.deepEqual(Object.fromEntries(Object.entries(served).map(([id, task]) => [id, task.executionObservation.state])), {
      "fixture/current": "running", "fixture/old-run": "running", "fixture/paused": "interrupted", "fixture/unconfirmed": "unknown",
      "fixture/question": "idle", "fixture/pickup": "idle", "fixture/waiting": "idle", "other/cross-project": "running" });
    assert.equal(served["fixture/question"].needsInput, true);
    assert.equal(snapshot.coordinator.running, false);
    assert.deepEqual(snapshot.desktopWake.map(binding => [binding.project, binding.agentId, binding.threadId, binding.threadTitle]),
      [["fixture", "planner", "thread-planner", "Release plan"]]);
    const listed = Object.fromEntries(listing.terminals.map(terminal => [terminal.project + "/" + terminal.id, terminal]));
    assert.deepEqual([listed["fixture/w-off"].canAutoReceive, listed["fixture/w-off"].autoReceive], [true, false]);
    assert.equal(listed["fixture/w-current"].desktopSources[0].threadId, "thread-planner");
    assert.equal(listed["fixture/w-prefixed"].desktopSource.threadId, UUID);
    for (const lang of ["zh", "en"]) {
      const W = WORDS[lang], ui = load(lang);
      ui.show(listing.terminals, snapshot.tasks, snapshot.agents, snapshot);
      const cards = ui.cards();
      assert.deepEqual(readRow(cards.get("fixture/w-current")), cardRow("Alpha", { work: "Task current", primary: W.show }), lang);
      cards.get("fixture/w-current").rowOwned.querySelector(".work-list-toggle").click();
      assert.deepEqual(readRow(cards.get("fixture/w-current")).owned, ["Task old-run" + W.inProgress]);
      assert.deepEqual(readRow(cards.get("fixture/" + pausedId)), cardRow("w-paused", { status: W.interrupted, tone: "error", work: "Task paused", primary: W.continue }));
      assert.deepEqual(readRow(cards.get("fixture/w-unconfirmed")), cardRow("w-unconfirmed", { work: "Task unconfirmed", chip: W.inProgress, hint: W.unconfirmed, primary: W.show }));
      assert.deepEqual(readRow(cards.get("fixture/w-off")), cardRow("w-off", { work: "Task pickup", chip: W.awaiting, hint: W.waiting, primary: W.start }));
      assert.deepEqual(readRow(cards.get("fixture/w-prefixed")), cardRow("w-prefixed", { primary: W.show }));
      assert.deepEqual(readRow(cards.get("other/w-current")), cardRow("w-current", { work: "Task cross-project", primary: W.show }));
      const key = (entity, id) => `${entity}:fixture:${id}`;
      const desktops = [key("desktop", "codex-desktop-" + UUID), key("desktop", "desk-owner"), key("desktop", "planner")];
      assert.deepEqual([...ui.homeRows.keys()].sort(), desktops);
      assert.equal(ui.doc.querySelector("#unlinked-toggle").textContent, W.unpicked(2));
      ui.openUnpicked(true);
      assert.deepEqual([...ui.homeRows.keys()].sort(), [...desktops, key("task", "question"), key("task", "waiting")]);
      // The question's result goes to desk-owner, but nothing has taken it.
      assert.deepEqual(readRow(ui.homeRows.get(key("desktop", "desk-owner"))), listRow("Owner conversation", W.conversationUnknown, "off"));
      assert.deepEqual(readRow(ui.homeRows.get(key("task", "question"))), listRow("Task question", W.needsReply, "attention", { hint: W.unassigned, primary: W.reply }));
      assert.deepEqual(readRow(ui.homeRows.get(key("desktop", "planner"))), listRow("Release plan", W.conversationUnknown, "off"));
      assert.ok(ui.homeRows.get(key("desktop", "planner")).hit.title.includes(connectedTo(lang, ["Alpha"])));
      assert.deepEqual(readRow(ui.homeRows.get(key("desktop", "codex-desktop-" + UUID))), listRow("Unbound conversation", W.conversationUnknown, "off"));
      assert.deepEqual(readRow(ui.homeRows.get(key("task", "waiting"))), listRow("Task waiting", W.awaiting, "idle", { hint: W.waiting + " · " + W.stopped }));
      for (const [agentId, bound] of [["planner", true], ["desk-owner", false], ["codex-desktop-" + UUID, false]])
        assert.deepEqual(menuRows([menuItem(openMenu(ui, ui.homeRows.get(key("desktop", agentId)).menu).buttons, W.copy)])[0], bound ? [W.copy, false, null] : [W.copy, true, W.noId], agentId);
      assert.ok(!ui.doc.documentElement.textContent.includes(W.received), "no row says the task was received");
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
