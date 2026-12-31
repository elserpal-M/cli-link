// Keep the list usable beside a wide detail sheet. Narrow screens use the
// native modal focus boundary; confirmation dialogs remain separate modals.
const wide = matchMedia("(min-width: 1440px)");
const pinWidth = matchMedia("(min-width: 1100px)");
const sheets = new Set();
const changingMode = new WeakMap();
const windowDetail = dialog => dialog.classList.contains("window-detail-sheet");
const nonModal = dialog => windowDetail(dialog) ? pinWidth.matches : wide.matches;
// Pinning controls persistence, never whether the detail covers list controls.
const docked = nonModal;
// A drag from an input to the backdrop can produce a click targeted at the
// dialog itself. Capture the press before child controls can stop propagation.
function outsideDialog(event, dialog) {
  const bounds = dialog.getBoundingClientRect();
  return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom;
}
let backdropPress = null;
document.addEventListener(typeof PointerEvent === "undefined" ? "mousedown" : "pointerdown", event => {
  const dialog = event.target;
  backdropPress = event.button === 0 && event.isPrimary !== false && dialog.tagName === "DIALOG" && outsideDialog(event, dialog)
    ? { dialog, pointerId: event.pointerId } : null;
}, true);
document.addEventListener("pointercancel", () => { backdropPress = null; }, true);
export function isDialogBackdrop(event, dialog) {
  const press = backdropPress;
  backdropPress = null;
  return press?.dialog === dialog && event.target === dialog &&
    (event.pointerId === undefined || event.pointerId === press.pointerId) && outsideDialog(event, dialog);
}
function paintLayout() {
  let layer = 40;
  for (const dialog of sheets) if (dialog.open) dialog.style.zIndex = String(layer++);
  document.body.toggleAttribute("data-docked-sheet", [...sheets].some(dialog => dialog.open && docked(dialog)));
  document.body.toggleAttribute("data-pinned-detail", pinWidth.matches && [...sheets].some(dialog => dialog.open && dialog.dataset.pinned === "true"));
}
export function setSheetPinned(dialog, value) {
  dialog.dataset.pinned = String(value);
  syncMode();
}
export function openSheet(dialog) {
  if (!sheets.has(dialog)) {
    sheets.add(dialog);
    dialog.addEventListener("close", event => {
      if (changingMode.get(dialog)) {
        changingMode.set(dialog, changingMode.get(dialog) - 1);
        event.stopImmediatePropagation();
        return;
      }
      paintLayout();
    }, true);
    dialog.addEventListener("keydown", event => {
      if (event.key !== "Escape" || dialog.matches(":modal")) return;
      event.preventDefault(); event.stopPropagation();
      if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    });
  }
  if (!dialog.open) {
    // A child detail stays above its retained parent, including on wide screens
    // where dialogs are non-modal. Closing it exposes the parent's unchanged DOM.
    sheets.delete(dialog); sheets.add(dialog);
    document.body.append(dialog);
    nonModal(dialog) ? dialog.show() : dialog.showModal();
  }
  paintLayout();
}
function syncMode() {
  // A confirmation or settings dialog must keep its place above the detail
  // sheet. Promoting that background sheet now would steal the active modal.
  if ([...document.querySelectorAll("dialog:modal")].some(dialog => !sheets.has(dialog))) {
    paintLayout();
    return;
  }
  for (const dialog of sheets) {
    if (!dialog.open || dialog.matches(":modal") === !nonModal(dialog)) continue;
    const focus = dialog.contains(document.activeElement) ? document.activeElement : null;
    const scroll = dialog.scrollTop;
    changingMode.set(dialog, (changingMode.get(dialog) || 0) + 1);
    dialog.close();
    nonModal(dialog) ? dialog.show() : dialog.showModal();
    focus?.focus({ preventScroll: true });
    dialog.scrollTop = scroll;
  }
  paintLayout();
}
wide.addEventListener("change", syncMode);
pinWidth.addEventListener("change", syncMode);
document.addEventListener("close", event => {
  if (backdropPress?.dialog === event.target) backdropPress = null;
  queueMicrotask(syncMode);
}, true);
