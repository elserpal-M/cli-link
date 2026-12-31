// Pointer dragging also works inside embedded browsers and on touch screens.
// Keep the source node in place until the desired order has been saved.
export function attachReorderDrag(handle, { container, selector, keyOf, onStart, onFinish }) {
  let drag = null;
  const targetAt = (event) => {
    const item = document.elementFromPoint(event.clientX, event.clientY)?.closest(selector);
    if (!item || !container.contains(item) || item === drag.source) return null;
    const box = item.getBoundingClientRect();
    return { item, key: keyOf(item), after: event.clientY > box.top + box.height / 2 };
  };
  const finish = (event, cancelled = false) => {
    if (!drag || event.pointerId !== drag.id) return;
    const moved = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 4;
    const target = !cancelled && moved ? targetAt(event) : null;
    drag.source.classList.remove("dragging");
    drag.target?.item.classList.remove("drop-target");
    drag = null;
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    onFinish(target?.key ?? null, target?.after ?? false);
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || handle.disabled) return;
    event.preventDefault();
    const source = handle.closest(selector);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, source, target: null };
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    source.classList.add("dragging");
    onStart();
  });
  handle.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    drag.target?.item.classList.remove("drop-target");
    drag.target = targetAt(event);
    if (drag.target) {
      drag.target.item.dataset.dropAfter = String(drag.target.after);
      drag.target.item.classList.add("drop-target");
    }
  });
  handle.addEventListener("pointerup", (event) => finish(event));
  handle.addEventListener("pointercancel", (event) => finish(event, true));
  handle.addEventListener("lostpointercapture", (event) => finish(event, true));
  handle.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && drag) finish({ pointerId: drag.id }, true);
  });
}
