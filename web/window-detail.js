import { openSheet, isDialogBackdrop, setSheetPinned } from "/sheets.js";
import { openGuardIncidents } from "/guard-incidents.js";

const node = (tag, className = "", text = null) => {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== null) element.textContent = text;
  return element;
};
const frames = new Set();
let pinned = true;
try { pinned = localStorage.getItem("cli-link-detail-pinned") !== "false"; } catch {}
let emptyDetail;

// A temporary wide sheet can be dismissed from blank list space. Controls,
// another window's title, and child dialogs keep their own click behaviour.
document.addEventListener("click", event => {
  if (pinned || document.querySelector("dialog:modal")) return;
  const frame = [...frames].filter(item => item.dialog.open).at(-1);
  const path = event.composedPath();
  if (!frame || path.includes(frame.dialog)) return;
  // A child close/back action may already have removed its clicked contents.
  if (path.some(item => item instanceof Element && item.matches("dialog,button,a,input,select,textarea,label,summary,[role=button],[role=tab],[contenteditable]"))) return;
  frame.close.click();
});

// Switching clients leaves the pinned space ready for an explicit selection.
// Close the old frame normally so its client releases selection, not drafts.
export function clearPinnedWindowDetails(t, selection = "Select a window") {
  if (!pinned) { emptyDetail?.dialog.close(); return; }
  if (![...frames].some(frame => frame.dialog.open)) return;
  emptyDetail ??= createWindowDetail({ id: "empty-window-detail", t, tabs: [] });
  emptyDetail.body.replaceChildren(node("p", "window-detail-empty", t(selection)));
  emptyDetail.render({ heading: t("Details"), sections: {} });
  emptyDetail.open({ focus: false, replaceRecords: true });
}

// Record details share the pin, docking and entrance behaviour. A record can
// retain its source window underneath, so Back returns to the unchanged view.
export function attachDetailSheet({ dialog, close, pin, t, record = false }) {
  pin.append(globalThis.lucide.createElement(globalThis.lucide.icons.Pin, { width: 18, height: 18, "stroke-width": 1.6, "aria-hidden": "true" }));
  function paintPin() {
    pin.title = t(pinned ? "Unpin sidebar" : "Pin sidebar");
    pin.setAttribute("aria-label", pin.title); pin.setAttribute("aria-pressed", String(pinned));
    setSheetPinned(dialog, pinned);
  }
  const frame = { dialog, paintPin, close, record }; frames.add(frame);
  pin.addEventListener("click", () => {
    pinned = !pinned;
    try { localStorage.setItem("cli-link-detail-pinned", String(pinned)); } catch {}
    for (const item of frames) item.paintPin();
  });
  dialog.addEventListener("close", () => queueMicrotask(() => { delete dialog.dataset.detailReplacing; }));
  paintPin();
  return { paintPin, get pinned() { return pinned; },
    open({ focus = true, keepParent = false, replaceRecords = false } = {}) {
      const previousFocus = document.activeElement;
      const alreadyVisible = [...frames].some(item => item.dialog.open);
      if (!keepParent) for (const item of frames) if (item !== frame && item.dialog.open && (!item.record || replaceRecords)) {
        item.dialog.dataset.detailReplacing = "true"; item.dialog.close();
      }
      frames.delete(frame); frames.add(frame);
      openSheet(dialog);
      if (!alreadyVisible && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
        dialog.animate([{ transform: "translateX(64px)", opacity: 0 }, { transform: "translateX(0)", opacity: 1 }],
          { duration: 240, easing: "cubic-bezier(.2,.65,.25,1)" });
      }
      (focus ? close : previousFocus)?.focus({ preventScroll: true });
    } };
}

// Every client uses the same frame; callers supply the controls it supports.
export function createWindowDetail({ id, t, tabs, onSelect, onClose }) {
  let incidentTarget;
  const dialog = node("dialog", "terminal-sheet window-detail-sheet"); dialog.id = id;
  dialog.dataset.pinned = String(pinned);
  const header = node("header", "terminal-sheet-header");
  const heading = node("div", "terminal-sheet-heading");
  const title = node("h2", "terminal-sheet-title"); title.id = `${id}-title`;
  dialog.setAttribute("aria-labelledby", title.id);
  const actions = node("div", "terminal-sheet-header-actions");
  const incidents = node("button", "text-action"); incidents.type = "button"; incidents.hidden = true;
  incidents.onclick = () => openGuardIncidents(t, incidentTarget);
  actions.append(incidents);
  const close = node("button", "icon-button terminal-sheet-close", "×"); close.type = "button"; close.autofocus = true;
  close.addEventListener("click", () => onClose ? onClose() : dialog.close());
  const pin = node("button", "icon-button terminal-sheet-pin"); pin.type = "button";
  const sheet = attachDetailSheet({ dialog, close, pin, t });
  const headerControls = node("div", "terminal-sheet-header-controls"); headerControls.append(pin, close);
  heading.append(title); header.append(heading, actions, headerControls);
  const tablist = node("div", "terminal-sheet-tabs"); tablist.setAttribute("role", "tablist");
  const controls = new Map();
  for (const [key, label] of tabs) {
    const button = node("button", "terminal-sheet-tab"); button.type = "button";
    button.id = `${id}-tab-${key}`; button.dataset.tab = key; button.dataset.i18n = label;
    button.setAttribute("role", "tab");
    button.addEventListener("click", () => onSelect(key));
    button.addEventListener("keydown", event => {
      const visible = [...controls.values()].filter(value => !value.hidden);
      const index = visible.indexOf(button);
      const target = event.key === "ArrowRight" ? visible[(index + 1) % visible.length]
        : event.key === "ArrowLeft" ? visible[(index + visible.length - 1) % visible.length]
        : event.key === "Home" ? visible[0] : event.key === "End" ? visible.at(-1) : null;
      if (!target) return;
      event.preventDefault(); onSelect(target.dataset.tab); target.focus();
    });
    controls.set(key, button); tablist.append(button);
  }
  const body = node("div", "terminal-sheet-body");
  dialog.append(header, tablist, body); document.body.append(dialog);
  dialog.addEventListener("click", event => { if (isDialogBackdrop(event, dialog)) close.click(); });
  // A pinned sheet can change rows without closing, including after a list rebuild.
  let currentRow;
  function selectRow(row) {
    if (currentRow?.node === row?.node) return;
    if (currentRow) {
      currentRow.node.classList.remove("selected");
      currentRow.hit.setAttribute("aria-expanded", "false");
    }
    currentRow = row;
    if (row) {
      row.node.classList.add("selected");
      row.hit.setAttribute("aria-expanded", "true");
    }
  }
  dialog.addEventListener("close", () => { if (!dialog.open) selectRow(null); });
  function render({ heading, selected, sections, hidden = [], incidentScope }) {
    sheet.paintPin(); pin.hidden = !sections;
    incidentTarget = incidentScope;
    incidents.hidden = !incidentScope; incidents.textContent = t("Policy events");
    title.textContent = heading; close.setAttribute("aria-label", t("Close")); close.title = t("Close");
    tablist.setAttribute("aria-label", t("Details")); tablist.hidden = !sections || !controls.size;
    for (const [key, button] of controls) {
      button.textContent = t(button.dataset.i18n);
      button.hidden = hidden.includes(key);
      const active = key === selected;
      button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1;
      if (sections?.[key]) {
        const section = sections[key]; section.setAttribute("role", "tabpanel");
        section.setAttribute("aria-labelledby", button.id);
        button.setAttribute("aria-controls", section.id); section.hidden = !active;
      }
    }
  }
  return { dialog, header, title, actions, close, body, tabs: tablist, controls, render, selectRow,
    get pinned() { return sheet.pinned; }, open: sheet.open };
}

// Immediate settings retain the client's revision checks and save path.
export function windowSettings(entries) {
  const settings = node("div", "window-detail-settings");
  for (const entry of entries.filter(Boolean)) {
    const item = node("div", "window-detail-setting");
    let control;
    if (typeof entry.checked === "boolean") {
      const label = node("label", "window-detail-switch");
      control = node("input"); control.type = "checkbox"; control.checked = entry.checked;
      label.append(node("span", "", entry.label), control); item.append(label);
      control.addEventListener("change", () => entry.run());
    } else {
      control = node("button", "text-action", entry.label); control.type = "button";
      control.addEventListener("click", event => entry.run(event)); item.append(control);
    }
    control.disabled = Boolean(entry.disabled); control.title = entry.title || "";
    if (entry.note) item.append(node("p", "form-feedback", entry.note));
    settings.append(item);
  }
  return settings;
}
