import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = (await readFile(new URL("../web/sheets.js", import.meta.url), "utf8"))
  .replace(/^export /gm, "");

test("only a press and click on the same backdrop dismiss a dialog", () => {
  const ui = fixture(false), dialog = ui.dialog(), other = ui.dialog();
  dialog.showModal();
  dialog.addEventListener("click", event => { if (ui.isDialogBackdrop(event, dialog)) dialog.close(); });
  const send = (target, type, x, y, pointerId = 1) => target.dispatchEvent({ type, clientX: x, clientY: y, pointerId, button: 0 });
  const clickOutside = (id = 1) => send(dialog, "click", 199, 90, id);
  const input = ui.input();
  send(input, "pointerdown", 350, 100);
  send(dialog, "pointerup", 199, 90);
  clickOutside();
  assert.equal(dialog.open, true, "dragging text out of an input does not dismiss");
  send(dialog, "pointerdown", 205, 85);
  clickOutside();
  assert.equal(dialog.open, true, "dialog padding is inside");
  send(dialog, "pointerdown", 199, 90);
  send(dialog, "click", 205, 85);
  clickOutside();
  assert.equal(dialog.open, true, "an inside click consumes the press");
  send(other, "pointerdown", 199, 90);
  clickOutside();
  assert.equal(dialog.open, true, "the origin belongs to the same dialog");
  send(dialog, "pointerdown", 199, 90);
  send(dialog, "pointercancel", 199, 90);
  clickOutside();
  assert.equal(dialog.open, true, "cancelled pointers cannot dismiss");
  send(dialog, "pointerdown", 199, 90);
  clickOutside(2);
  assert.equal(dialog.open, true, "another pointer cannot finish the click");
  send(dialog, "pointerdown", 199, 90);
  clickOutside();
  assert.equal(dialog.open, false);
});

// Native dialog.close() changes open immediately and queues its close event.
// Capture listeners run first even when the application registered earlier.
function fixture(initialWide = true) {
  let viewportWidth = typeof initialWide === "number" ? initialWide : initialWide ? 1440 : 390;
  class Event {
    constructor(type, { cancelable = false, key } = {}) {
      this.type = type; this.cancelable = cancelable; this.key = key;
      this.defaultPrevented = false; this.immediateStopped = false;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.propagationStopped = true; }
    stopImmediatePropagation() { this.immediateStopped = true; this.stopPropagation(); }
  }
  class Target {
    listeners = new Map();
    addEventListener(type, run, options = false) {
      const list = this.listeners.get(type) ?? [];
      list.push({ run, capture: options === true || options?.capture === true });
      this.listeners.set(type, list);
    }
    dispatchEvent(event) {
      event.target = this;
      for (const { run, capture } of this.parentTarget?.listeners.get(event.type) ?? []) {
        if (!capture) continue;
        run(event);
        if (event.immediateStopped) break;
      }
      if (event.propagationStopped) return !event.defaultPrevented;
      const listeners = [...(this.listeners.get(event.type) ?? [])]
        .sort((a, b) => Number(b.capture) - Number(a.capture));
      for (const { run } of listeners) {
        run(event);
        if (event.immediateStopped) break;
      }
      return !event.defaultPrevented;
    }
  }
  const attributes = new Set();
  const document = new Target(), dialogs = [];
  document.body = {
    toggleAttribute(name, force) { force ? attributes.add(name) : attributes.delete(name); },
    append(dialog) { const at=dialogs.indexOf(dialog); if (at>=0) dialogs.splice(at,1); dialogs.push(dialog); },
  };
  document.querySelectorAll = selector => {
    assert.ok(["dialog:modal", ":modal"].includes(selector));
    return dialogs.filter(dialog => dialog.matches(":modal"));
  };
  document.activeElement = document.body;
  const queuedCloseEvents = [], queuedMicrotasks = [];
  const flushMicrotasks = () => { while (queuedMicrotasks.length) queuedMicrotasks.shift()(); };
  class Dialog extends Target {
    tagName = "DIALOG";
    getBoundingClientRect() { return { left: 200, right: 600, top: 80, bottom: 500 }; }
    open = false;
    modal = false;
    scrollTop = 0;
    showCalls = [];
    dataset = {};
    style = {};
    constructor(windowDetail = false) {
      super();
      this.classList = { contains: value => value === "window-detail-sheet" && windowDetail };
      this.parentTarget = document;
      dialogs.push(this);
      this.firstControl = this.control();
    }
    control() {
      const dialog = this;
      return {
        dialog, focusCalls: [],
        focus(options = {}) {
          this.focusCalls.push(options);
          document.activeElement = this;
          if (!options.preventScroll) dialog.scrollTop = 0;
        },
      };
    }
    contains(element) { return element === this || element?.dialog === this; }
    matches(selector) {
      assert.equal(selector, ":modal");
      return this.open && this.modal;
    }
    show() { this.present(false); }
    showModal() { this.present(true); }
    present(modal) {
      assert.equal(this.open, false, "an already open dialog must not be shown again");
      this.returnFocus = document.activeElement;
      this.open = true; this.modal = modal; this.showCalls.push(modal);
      this.scrollTop = 0;
      this.firstControl.focus();
    }
    close() {
      if (!this.open) return;
      this.open = false; this.modal = false;
      document.activeElement = this.returnFocus ?? document.body;
      queuedCloseEvents.push(() => this.dispatchEvent(new Event("close")));
    }
  }
  const media = new Map();
  for (const width of [1100,1440]) { const target = new Target(); target.matches = viewportWidth >= width; media.set(width,target); }
  const api = vm.runInNewContext(source + "\n({ openSheet, setSheetPinned, isDialogBackdrop })", {
    document, Event, PointerEvent: Event,
    queueMicrotask: run => queuedMicrotasks.push(run),
    matchMedia: query => { const target = media.get(Number(query.match(/\d+/)?.[0])); assert.ok(target, query); return target; },
  });
  return {
    document, ...api,
    dialog: windowDetail => new Dialog(windowDetail),
    input: () => Object.assign(new Target(), { tagName: "INPUT", parentTarget: document }),
    docked: () => attributes.has("data-docked-sheet"),
    pinned: () => attributes.has("data-pinned-detail"),
    pendingCloses: () => queuedCloseEvents.length,
    flushCloseEvents() {
      while (queuedCloseEvents.length) {
        queuedCloseEvents.shift()();
        flushMicrotasks();
      }
    },
    resize(width) {
      viewportWidth = typeof width === "number" ? width : width ? 1440 : 390;
      const changed = [];
      for (const [min, target] of media) if (target.matches !== (viewportWidth >= min)) { target.matches = viewportWidth >= min; changed.push(target); }
      for (const target of changed) target.dispatchEvent(new Event("change"));
    },
    escape(dialog) {
      const event = new Event("keydown", { key: "Escape", cancelable: true });
      dialog.dispatchEvent(event);
      // For modal dialogs the browser supplies Escape's cancel/close default.
      if (!event.defaultPrevented && dialog.matches(":modal") &&
          dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
      return event;
    },
  };
}

test("wide sheets open non-modal and narrow sheets open modal without duplicate show calls", () => {
  for (const wide of [true, false]) {
    const f = fixture(wide), dialog = f.dialog();
    f.openSheet(dialog);
    assert.equal(dialog.open, true);
    assert.equal(dialog.matches(":modal"), !wide);
    assert.equal(f.docked(), wide);
    f.openSheet(dialog);
    assert.deepEqual(dialog.showCalls, [!wide]);
    dialog.close(); f.flushCloseEvents();
    assert.equal(f.docked(), false);
  }
});

test("resizing preserves preview state, focused control and scroll in both directions", () => {
  const f = fixture(), dialog = f.dialog();
  const savedPreview = { key: "synthetic-preview", page: 3 };
  let preview = savedPreview, closeCount = 0;
  dialog.addEventListener("close", () => { preview = null; closeCount += 1; });
  f.openSheet(dialog);
  const focusedControl = dialog.control();
  focusedControl.focus();
  dialog.scrollTop = 365;
  for (const wide of [false, true]) {
    f.resize(wide);
    assert.equal(dialog.open, true);
    assert.equal(dialog.matches(":modal"), !wide);
    assert.equal(f.docked(), wide);
    assert.equal(f.document.activeElement, focusedControl);
    assert.equal(focusedControl.focusCalls.at(-1).preventScroll, true);
    assert.equal(dialog.scrollTop, 365);
    assert.equal(f.pendingCloses(), 1);
    f.flushCloseEvents();
    assert.equal(preview, savedPreview);
    assert.equal(closeCount, 0);
  }
});

test("consecutive resizes suppress every queued mode-change close before real Escape closes once", () => {
  const f = fixture(), dialog = f.dialog();
  let preview = { key: "synthetic-preview" }, closeCount = 0;
  dialog.addEventListener("close", () => { preview = null; closeCount += 1; });
  f.openSheet(dialog);
  f.resize(false); f.resize(true);
  assert.equal(f.pendingCloses(), 2);
  f.flushCloseEvents();
  assert.ok(preview);
  assert.equal(closeCount, 0);
  assert.equal(dialog.open, true);
  assert.equal(f.docked(), true);
  f.escape(dialog);
  assert.equal(dialog.open, false);
  f.flushCloseEvents();
  assert.equal(preview, null);
  assert.equal(closeCount, 1);
  assert.equal(f.docked(), false);
});

test("Escape sends one cancel and one real close notification in each layout", () => {
  for (const wide of [true, false]) {
    const f = fixture(wide), dialog = f.dialog();
    let cancelCount = 0, closeCount = 0;
    dialog.addEventListener("cancel", () => { cancelCount += 1; });
    dialog.addEventListener("close", () => { closeCount += 1; });
    f.openSheet(dialog);
    const event = f.escape(dialog);
    assert.equal(event.defaultPrevented, wide);
    assert.equal(cancelCount, 1);
    assert.equal(dialog.open, false);
    assert.equal(closeCount, 0, "close notification is queued");
    f.flushCloseEvents();
    assert.equal(closeCount, 1);
    assert.equal(f.docked(), false);
  }
});

test("cancel.preventDefault keeps Escape from closing either layout", () => {
  for (const wide of [true, false]) {
    const f = fixture(wide), dialog = f.dialog();
    let closeCount = 0;
    dialog.addEventListener("cancel", event => event.preventDefault());
    dialog.addEventListener("close", () => { closeCount += 1; });
    f.openSheet(dialog);
    f.escape(dialog); f.flushCloseEvents();
    assert.equal(dialog.open, true);
    assert.equal(closeCount, 0);
    assert.equal(f.docked(), wide);
  }
});

test("closing one sheet preserves docking for another and resize skips closed sheets", () => {
  const f = fixture(), first = f.dialog(), second = f.dialog();
  f.openSheet(first); f.openSheet(second);
  first.close(); f.flushCloseEvents();
  assert.equal(f.docked(), true);
  f.resize(false); f.flushCloseEvents();
  assert.deepEqual(first.showCalls, [false]);
  assert.equal(second.matches(":modal"), true);
  f.resize(true); f.flushCloseEvents();
  assert.equal(f.docked(), true);
  second.close(); f.flushCloseEvents();
  assert.equal(f.docked(), false);
});

test("a child sheet closes back to its retained parent with focus and scroll unchanged", () => {
  for (const wide of [true, false]) {
    const f = fixture(wide), child = f.dialog(), parent = f.dialog();
    let parentCloses = 0;
    parent.addEventListener("close", () => { parentCloses++; });
    f.openSheet(parent);
    const trigger = parent.control(); trigger.focus(); parent.scrollTop = 280;
    f.openSheet(child);
    assert.equal(parent.open, true);
    f.escape(child); f.flushCloseEvents();
    assert.equal(child.open, false);
    assert.equal(parent.open, true);
    assert.equal(parentCloses, 0);
    assert.equal(parent.scrollTop, 280);
    assert.equal(f.document.activeElement, trigger);
  }
});

test("an external modal keeps focus during resize and defers the background sheet mode change until close", () => {
  const f = fixture(), sheet = f.dialog(), updates = f.dialog();
  const savedPreview = { key: "synthetic-preview", messages: ["Kept preview"] };
  let preview = savedPreview, previewCloseCount = 0, modalDuringUpdateClose;
  sheet.addEventListener("close", () => { preview = null; previewCloseCount += 1; });
  updates.addEventListener("close", () => { modalDuringUpdateClose = sheet.matches(":modal"); });
  f.openSheet(sheet);
  const previewControl = sheet.control();
  previewControl.focus(); sheet.scrollTop = 230;
  updates.showModal();
  const updateControl = updates.control();
  updateControl.focus();
  f.resize(false);
  assert.equal(updates.matches(":modal"), true);
  assert.equal(f.document.activeElement, updateControl);
  assert.equal(sheet.matches(":modal"), false);
  assert.deepEqual(sheet.showCalls, [false]);
  assert.equal(f.pendingCloses(), 0);
  f.flushCloseEvents();
  assert.equal(preview, savedPreview);
  assert.equal(sheet.scrollTop, 230);
  updates.close();
  assert.equal(sheet.matches(":modal"), false, "wait for the external modal close event");
  f.flushCloseEvents();
  assert.equal(modalDuringUpdateClose, false, "deferred sync runs after close listeners");
  assert.equal(updates.open, false);
  assert.equal(sheet.matches(":modal"), true);
  assert.deepEqual(sheet.showCalls, [false, true]);
  assert.equal(f.document.activeElement, previewControl);
  assert.equal(sheet.scrollTop, 230);
  assert.equal(preview, savedPreview);
  assert.equal(previewCloseCount, 0);
});

test("wide window details reserve list space with or without a pin, without reopening", () => {
  for (const width of [1100,1440,2200]) {
    const f = fixture(width), detail = f.dialog(true);
    f.setSheetPinned(detail, false); f.openSheet(detail);
    assert.equal(detail.matches(":modal"), false);
    assert.equal(f.docked(), true); assert.equal(f.pinned(), false);
    f.setSheetPinned(detail, true);
    assert.equal(f.docked(), true); assert.equal(f.pinned(), true);
    f.setSheetPinned(detail, false);
    assert.equal(f.docked(), true); assert.deepEqual(detail.showCalls, [false], "toggling pin must not reopen or reset focus");
  }
});

test("narrow detail retains its pin choice while mode changes keep focus, scroll and selection", () => {
  const f = fixture(1100), detail = f.dialog(true);
  f.setSheetPinned(detail, true); f.openSheet(detail);
  let closes = 0; detail.addEventListener("close", () => { closes++; });
  const control = detail.control(); control.focus(); detail.scrollTop = 190;
  f.resize(1099); f.flushCloseEvents();
  assert.equal(detail.matches(":modal"), true); assert.equal(f.docked(), false); assert.equal(f.pinned(), false);
  assert.equal(detail.dataset.pinned, "true"); assert.equal(detail.scrollTop, 190); assert.equal(f.document.activeElement, control);
  f.resize(1100); f.flushCloseEvents();
  assert.equal(detail.matches(":modal"), false); assert.equal(f.pinned(), true); assert.equal(closes, 0);
  assert.equal(detail.scrollTop, 190);
});

test("window detail and task child receive stable foreground layers, and child close retains parent", () => {
  const f = fixture(), parent = f.dialog(true), child = f.dialog();
  f.setSheetPinned(parent, false); f.openSheet(parent); f.openSheet(child);
  assert.equal(Number(child.style.zIndex) > Number(parent.style.zIndex), true);
  child.close(); f.flushCloseEvents();
  assert.equal(parent.open, true); assert.equal(parent.style.zIndex, "40"); assert.equal(f.docked(), true);
});

test("a central modal survives narrow resize over a pinned detail then returns to its retained state", () => {
  const f = fixture(), detail = f.dialog(true), settings = f.dialog();
  f.setSheetPinned(detail, true); f.openSheet(detail);
  const control = detail.control(); control.focus(); detail.scrollTop = 215;
  let closes = 0; detail.addEventListener("close", () => { closes++; });
  settings.showModal(); const settingsControl = settings.control(); settingsControl.focus();
  f.resize(390);
  assert.equal(f.document.activeElement, settingsControl); assert.equal(detail.matches(":modal"), false);
  settings.close(); f.flushCloseEvents();
  assert.equal(detail.matches(":modal"), true); assert.equal(detail.dataset.pinned, "true");
  assert.equal(detail.scrollTop, 215); assert.equal(f.document.activeElement, control); assert.equal(closes, 0);
});
