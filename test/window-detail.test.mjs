import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../web/window-detail.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
function fixture({ preference, reducedMotion = false } = {}) {
  let focus;
  class Element {
    constructor(tag) { Object.assign(this, { tag, className: "", dataset: {}, attributes: {}, children: [], events: {}, hidden: false, open: false, textContent: "", animations: [] }); }
    append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } }
    replaceChildren(...items) { for (const item of this.children) item.parent = null; this.children = []; this.append(...items); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    addEventListener(type, fn) { (this.events[type] ??= []).push(fn); }
    emit(type, extra = {}) { const path = []; for (let item = this; item; item = item.parent) path.push(item);
      const event = { target: this, preventDefault() {}, composedPath: () => path, ...extra };
      for (const fn of this.events[type] ?? []) fn(event);
      return event;
    }
    click() { if (!this.disabled) this.emit("click"); }
    close() { if (this.open) { this.open = false; this.emit("close"); } }
    focus() { focus = this; document.activeElement = this; }
    matches(selector) { return selector.split(",").some(part => part === this.tag || part === `[role=${this.attributes.role}]`); }
    animate(frames, options) { this.animations.push({ frames, options }); }
  }
  let modal = null;
  const document = new Element("document"); document.body = new Element("body"); document.append(document.body);
  document.createElement = tag => new Element(tag); document.activeElement = document.body;
  document.querySelector = selector => { assert.equal(selector, "dialog:modal"); return modal; };
  const preferences = new Map(preference === undefined ? [] : [["cli-link-detail-pinned", String(preference)]]);
  const microtasks = [];
  const context = vm.createContext({ document, Element,
    localStorage: { getItem: key => preferences.get(key) ?? null, setItem: (key, value) => preferences.set(key, value) },
    lucide: { icons: { Pin: "existing-pin" }, createElement: name => { assert.equal(name, "existing-pin"); return new Element("svg"); } },
    matchMedia: query => { assert.equal(query, "(prefers-reduced-motion: reduce)"); return { matches: reducedMotion }; },
    queueMicrotask: run => microtasks.push(run),
    setSheetPinned: (dialog, value) => { dialog.dataset.pinned = String(value); },
    openSheet: dialog => { dialog.open = true; }, isDialogBackdrop: event => event.outside === true });
  vm.runInContext(source + "\nthis.api = { createWindowDetail, attachDetailSheet, clearPinnedWindowDetails, windowSettings };", context);
  return { ...context.api, document, preferences, create: tag => new Element(tag), focus: () => focus,
    flush: () => { while (microtasks.length) microtasks.shift()(); },
    setModal: value => { modal = value; },
    outside: (target, path = [target, document.body, document]) => document.emit("click", { target, composedPath: () => path }),
  };
}

function shell(f, id = "test-detail") {
  const sections = { overview: f.create("section") }; sections.overview.id = id + "-overview";
  const detail = f.createWindowDetail({ id, t: text => text, tabs: [["overview", "Overview"]], onSelect() {} });
  detail.body.append(sections.overview); detail.render({ heading: id, selected: "overview", sections });
  return detail;
}

const pinButton = detail => detail.header.children.at(-1).children[0];

test("all client detail frames share tabs, panel relationships and a stable close action", () => {
  const f = fixture();
  for (const id of ["terminal-detail", "desktop-window-detail", "app-connection-detail"]) {
    const sections = Object.fromEntries(["overview", "settings", "diagnostics"].map(key => {
      const section = f.create("section"); section.id = `${id}-panel-${key}`; return [key, section];
    }));
    let tab = "overview", closes = 0;
    const shell = f.createWindowDetail({ id, t: text => text,
      tabs: [["overview", "Overview"], ["settings", "Settings"], ["diagnostics", "Diagnostics"]],
      onSelect: key => { tab = key; render(); }, onClose: () => { closes++; shell.dialog.close(); } });
    function render() { shell.render({ heading: "Saved window", selected: tab, sections, hidden: ["diagnostics"] }); }
    const draft = f.create("input"); draft.value = "unsent change"; sections.settings.append(draft);
    shell.body.append(...Object.values(sections)); render(); shell.open();
    shell.controls.get("overview").emit("keydown", { key: "ArrowRight" });
    assert.equal(tab, "settings"); assert.equal(f.focus(), shell.controls.get("settings"));
    assert.equal(sections.overview.hidden, true); assert.equal(sections.settings.hidden, false);
    assert.equal(shell.controls.get("settings").attributes["aria-controls"], sections.settings.id);
    shell.controls.get("settings").emit("keydown", { key: "ArrowRight" });
    assert.equal(tab, "overview", "keyboard navigation skips unsupported tabs");
    assert.equal(draft.value, "unsent change");
    shell.close.click();
    assert.equal(closes, 1); assert.equal(shell.dialog.open, false);
    assert.equal(shell.close.textContent, "×"); assert.equal(shell.close.attributes["aria-label"], "Close");
  }
});

test("detail padding is inert and the connection form can reuse the frame without blank tabs", () => {
  const f = fixture(); let selected = 0;
  const shell = f.createWindowDetail({ id: "test-detail", t: text => text, tabs: [["overview", "Overview"]], onSelect() { selected++; } });
  shell.render({ heading: "Connect App chat" }); shell.open();
  assert.equal(shell.tabs.hidden, true);
  shell.dialog.emit("click", { outside: false }); assert.equal(shell.dialog.open, true);
  shell.dialog.emit("click", { outside: true }); assert.equal(shell.dialog.open, false);
  assert.equal(selected, 0);
});

test("shared settings only save explicit interactions and respect the caller's disabled state", () => {
  const f = fixture(); let changes = 0, opened = 0;
  const settings = f.windowSettings([
    { label: "Recovery guard", checked: true, disabled: false, run: () => { changes++; } },
    { label: "Notify", checked: false, disabled: true, run: () => { changes++; } },
    { label: "Guard settings", run: () => { opened++; } },
  ]);
  assert.equal(changes, 0); assert.equal(opened, 0);
  const guard = settings.children[0].children[0].children[1];
  guard.checked = false; guard.emit("change"); assert.equal(changes, 1);
  assert.equal(settings.children[1].children[0].children[1].disabled, true);
  settings.children[2].children[0].click(); assert.equal(opened, 1);
  assert.ok(settings.children.every(item => item.children.length === 1), "no explanation is added when there is no relevant notice");
});

test("first use pins the opened detail, while a saved unpinned choice survives another frame and reload", () => {
  const fresh = fixture(), first = shell(fresh);
  assert.equal(first.pinned, true); assert.equal(first.dialog.open, false, "do not open a blank sidebar at startup");
  first.open();
  assert.equal(first.dialog.dataset.pinned, "true");
  const pin = pinButton(first);
  assert.equal(pin.textContent, ""); assert.equal(pin.children[0].tag, "svg");
  assert.equal(pin.attributes["aria-label"], "Unpin sidebar");
  pin.click();
  assert.equal(fresh.preferences.get("cli-link-detail-pinned"), "false");
  assert.equal(pin.attributes["aria-pressed"], "false");
  const next = shell(fresh, "another-client"); next.open();
  assert.equal(next.pinned, false); assert.equal(first.dialog.open, false);
  const reloaded = shell(fixture({ preference: fresh.preferences.get("cli-link-detail-pinned") }));
  assert.equal(reloaded.pinned, false);
});

test("only blank space dismisses a temporary detail; child return survives detached event targets", () => {
  const f = fixture({ preference: false }), detail = shell(f); detail.open();
  const button = f.create("button"), icon = f.create("svg"); button.append(icon);
  f.outside(icon, [icon, button, f.document.body, f.document]);
  assert.equal(detail.dialog.open, true, "another title/control keeps its own behaviour");
  f.outside(detail.body, [detail.body, detail.dialog, f.document.body, f.document]);
  assert.equal(detail.dialog.open, true);
  // A real Back handler removes the clicked SVG before the document listener.
  button.replaceChildren();
  f.outside(icon, [icon, button, f.document.body, f.document]);
  assert.equal(detail.dialog.open, true, "original event path must preserve the removed Back button");
  f.setModal(f.create("dialog")); f.outside(f.document.body);
  assert.equal(detail.dialog.open, true, "a central modal owns outside clicks");
  f.setModal(null); f.outside(f.document.body);
  assert.equal(detail.dialog.open, false);
  pinButton(detail).click(); detail.open(); f.outside(f.document.body);
  assert.equal(detail.dialog.open, true, "pinned details remain on blank clicks");
});

test("cross-client pinned placeholder drops old actions without deleting the saved draft", () => {
  const f = fixture(), detail = shell(f), draft = f.create("input"); draft.value = "unsent";
  detail.body.append(draft); detail.open(); const trigger = f.create("button"); trigger.focus();
  f.clearPinnedWindowDetails(text => text);
  const placeholder = f.document.body.children.find(item => item.id === "empty-window-detail");
  assert.equal(detail.dialog.open, false); assert.equal(draft.value, "unsent");
  assert.equal(placeholder.open, true); assert.equal(f.focus(), trigger);
  assert.equal(placeholder.children[1].hidden, true, "old tabs are absent");
  assert.equal(placeholder.children[2].children[0].textContent, "Select a window");
  assert.equal(placeholder.children[0].children[1].children[0].hidden, true, "old incident target is absent");
  const next = shell(f, "another-client"); next.open();
  assert.equal(placeholder.open, false); assert.equal(draft.value, "unsent");
});

test("short entrance runs once per opening, not for client replacement or reduced motion", () => {
  const f = fixture(), detail = shell(f); detail.open(); detail.open();
  assert.equal(detail.dialog.animations.length, 1);
  assert.equal(detail.dialog.animations[0].options.duration, 240);
  const replacement = shell(f, "another-client"); replacement.open();
  assert.equal(replacement.dialog.animations.length, 0);
  replacement.close.click(); replacement.open();
  assert.equal(replacement.dialog.animations.length, 1);
  const reduced = shell(fixture({ reducedMotion: true })); reduced.open();
  assert.equal(reduced.dialog.animations.length, 0);
});

test("a record shares the pin and entrance while retaining its source window for Back", () => {
  const f = fixture(), window = shell(f), dialog = f.create("dialog"), close = f.create("button"), pin = f.create("button");
  dialog.append(pin, close); f.document.body.append(dialog); close.addEventListener("click", () => dialog.close());
  const record = f.attachDetailSheet({ dialog, close, pin, t: text => text, record: true });
  window.open(); record.open({ keepParent: true });
  assert.equal(window.dialog.open, true); assert.equal(dialog.open, true);
  assert.equal(dialog.animations.length, 0, "a nested record replaces the visible content without a second entrance");
  assert.equal(record.pinned, true); pin.click();
  assert.equal(window.pinned, false); assert.equal(window.dialog.dataset.pinned, "false");
  assert.equal(f.preferences.get("cli-link-detail-pinned"), "false");
  f.outside(f.document.body);
  assert.equal(dialog.open, false, "blank space dismisses the top record only");
  assert.equal(window.dialog.open, true);
  record.open({ keepParent: true });
  close.click(); assert.equal(window.dialog.open, true, "Back exposes the unchanged source window");
  window.close.click(); record.open();
  assert.equal(dialog.animations.length, 1, "record opened from the list uses the same entrance");
});

test("switching away from a pinned record clears its actions but retains the shared sidebar space", () => {
  const f = fixture(), dialog = f.create("dialog"), close = f.create("button"), pin = f.create("button");
  const record = f.attachDetailSheet({ dialog, close, pin, t: text => text, record: true });
  record.open(); f.clearPinnedWindowDetails(text => text, "No item selected");
  const placeholder = f.document.body.children.find(item => item.id === "empty-window-detail");
  assert.equal(dialog.open, false); assert.equal(dialog.dataset.detailReplacing, "true");
  assert.equal(placeholder.open, true); assert.equal(placeholder.children[2].children[0].textContent, "No item selected");
  const next = shell(f, "next-window"); next.open();
  assert.equal(placeholder.open, false); assert.equal(next.pinned, true);
});
