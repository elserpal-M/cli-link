import { request } from "/client.js";

const node = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
};
export const formatHistoryBytes = value => value >= 1048576 ? `${(value / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.ceil((value || 0) / 1024))} KB`;

export function showSessionDeleteDialog(t, title, sessionId, onConfirm, onClose, message = "Delete only this conversation? The window will be removed if it is empty. This cannot be undone. Project files and task reports are kept.") {
  const dialog = node("dialog", null, "work-delete-dialog conversation-confirm");
  dialog.setAttribute("aria-label", t("Confirm permanent deletion"));
  const actions = node("div", null, "terminal-window-actions");
  const cancel = node("button", t("Cancel"), "text-action");
  const confirm = node("button", t("Confirm permanent deletion"), "text-action danger-action");
  cancel.type = confirm.type = "button";
  cancel.autofocus = true;
  cancel.addEventListener("click", () => dialog.close());
  confirm.addEventListener("click", () => { if (dialog.open) return onConfirm(dialog); });
  actions.append(cancel, confirm);
  dialog.append(node("h2", t("Confirm permanent deletion")), node("p", [title, sessionId].filter(Boolean).join(" · ")),
    node("p", t(message)), actions);
  dialog.addEventListener("close", () => { dialog.remove(); onClose(dialog); });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus({ preventScroll: true });
  return dialog;
}

export function createSessionHistory({ t, record, disabled, canResume, actionState, perform }) {
  const element = node("details", null, "terminal-window-edit cli-history");
  const summary = node("summary");
  const toolbar = node("div", null, "terminal-window-actions");
  const search = node("input"), refresh = node("button", null, "secondary-button"), status = node("p", null, "form-feedback");
  search.type = "search"; refresh.type = "button";
  status.setAttribute("role", "status");
  const list = node("div", null, "cli-history-list"), preview = node("div", null, "cli-history-preview");
  toolbar.append(search, refresh);
  element.classList.add("terminal-disclosure");
  element.append(summary, toolbar, status, list, preview);
  let sessions = [], canManage = false, loading = false, loadFailed = false, sequence = 0, confirmation = null, selectedId = null, listSignature = null;
  let listSequence = 0, listController = null, previewController = null;
  const endpoint = id => `/api/terminals/${encodeURIComponent(record().id)}/sessions${id ? "/" + encodeURIComponent(id) : ""}?project=${encodeURIComponent(record().project)}`;
  const button = (label, fn) => { const b = node("button", t(label), "text-action"); b.type = "button"; b.addEventListener("click", fn); return b; };
  // A completed deletion can remove its row before the response arrives. Keep
  // confirmation reachable after reload even when no native history remains.
  const retry = button("Retry confirmation", () => {
    const pending = actionState().request;
    if (pending && !actionState().busy) return operate(pending.action ?? "open", { id: pending.sessionId, version: pending.expectedSessionVersion });
  });
  toolbar.append(retry);
  async function show(session, before) {
    const current = ++sequence; selectedId = session.id;
    previewController?.abort(); previewController = new AbortController();
    preview.replaceChildren(node("p", t("Loading...")));
    try {
      const data = await request(endpoint(session.id) + (before == null ? "" : `&before=${before}`), { signal: previewController.signal });
      if (current !== sequence || !element.open) return;
      preview.replaceChildren(node("h5", session.title || session.id));
      if (data.nextBefore != null) preview.append(button("Earlier messages", () => show(session, data.nextBefore)));
      preview.append(button("Close preview", () => { sequence++; previewController?.abort(); selectedId = null; preview.replaceChildren(); }));
      if (!data.messages.length) preview.append(node("p", t("No visible messages in this conversation.")));
      for (const message of data.messages) {
        const entry = node("article", null, "cli-history-message");
        entry.append(node("strong", t(message.role === "user" ? "You" : "Assistant")), node("pre", message.text));
        if (message.truncated) entry.append(node("small", t("Long message shortened.")));
        preview.append(entry);
      }
    } catch { if (current === sequence) preview.replaceChildren(node("p", t("Unable to load conversation history."))); }
  }
  function canConfirm() {
    return confirmation && element.open && element.isConnected && !disabled() && canManage &&
      !actionState().request && record().revision === confirmation.revision &&
      sessions.some(row => row.id === confirmation.session.id && row.version === confirmation.session.version);
  }
  function operate(action, session) {
    if (action !== "delete" || actionState().request) return apply(action, session);
    if (confirmation || disabled() || !canManage) return;
    const revision = record().revision;
    const dialog = showSessionDeleteDialog(t, session.title, session.id, selected => {
      const allowed = confirmation?.dialog === selected && canConfirm();
      selected.close();
      if (allowed) return apply(action, session);
    }, closed => { if (confirmation?.dialog === closed) confirmation = null; });
    confirmation = { dialog, revision, session };
  }
  async function apply(action, session) {
    await perform(action, session);
    if (!actionState().request) { selectedId = null; sequence++; preview.replaceChildren(); if (element.isConnected) await load(); }
    paint();
  }
  function paint() {
    summary.textContent = t("CLI conversation history");
    search.placeholder = t("Search title or session ID"); search.setAttribute("aria-label", t("Search title or session ID"));
    refresh.textContent = t("Refresh"); refresh.disabled = loading || !!actionState().request;
    retry.textContent = t("Retry confirmation"); retry.hidden = !actionState().request;
    retry.disabled = !!actionState().busy;
    status.textContent = actionState().message ? t(actionState().message) : loading ? t("Loading...") : loadFailed ? t("Unable to load conversation history.") : !canManage ? t("Close this CLI before archiving, restoring or deleting its conversations.") : "";
    status.classList.toggle("form-error", !!actionState().failed);
    const query = search.value.trim().toLowerCase();
    const shown = sessions.filter(session => `${session.title} ${session.id}`.toLowerCase().includes(query));
    if (confirmation && !canConfirm()) confirmation.dialog.close();
    const signature = JSON.stringify([shown, canManage, disabled(), canResume(), loading, actionState().request, actionState().busy, actionState().uncertain, t("Archived")]);
    if (signature === listSignature) return;
    listSignature = signature;
    list.replaceChildren();
    if (!shown.length && !loading) list.append(node("p", t("No saved conversations match."), "muted"));
    for (const session of shown) {
      const row = node("article", null, "cli-history-row");
      const state = session.state === "archived" ? "Archived" : session.current ? "Current conversation" : "Saved conversation";
      row.append(node("strong", session.title || session.id), node("p", `${t(state)} · ${formatHistoryBytes(session.bytes)} · ${new Date(session.updatedAt).toLocaleString()}`, "muted"));
      const identity = node("details", null, "terminal-disclosure cli-history-identity");
      identity.append(node("summary", t("Conversation ID")), node("code", session.id));
      row.append(identity);
      const actions = node("div", null, "terminal-window-actions");
      const view = button("View conversation", () => show(session));
      view.disabled = !!actionState().request; actions.append(view);
      for (const [label, action] of [["Resume session", "open"], [session.state === "archived" ? "Restore conversation" : "Archive conversation", session.state === "archived" ? "restore" : "archive"], ["Delete permanently", "delete"]]) {
        const pending = actionState().request;
        const b = button(pending?.sessionId === session.id && actionState().uncertain && (pending.action ?? "open") === action ? "Retry confirmation" : label, () => operate(action, session));
        b.disabled = (disabled() || !canManage) && !pending || !!actionState().busy || (action === "open" && (session.state === "archived" || !canResume()) && !pending) || !!pending && (pending.sessionId !== session.id || (pending.action ?? "open") !== action);
        if (action === "delete") b.classList.add("danger-action");
        actions.append(b);
      }
      row.append(actions);
      list.append(row);
    }
  }
  async function load() {
    if (!element.open || loading || actionState().request) return;
    const current = ++listSequence;
    listController = new AbortController();
    loading = true; loadFailed = false; paint();
    try {
      const data = await request(endpoint(), { signal: listController.signal });
      if (current !== listSequence || !element.open) return;
      sessions = data.sessions; canManage = data.canManage;
      if (selectedId && !sessions.some(session => session.id === selectedId)) { sequence++; selectedId = null; preview.replaceChildren(); }
    } catch { if (current === listSequence) { sessions = []; canManage = false; loadFailed = true; } }
    finally { if (current === listSequence) { loading = false; paint(); } }
  }
  search.addEventListener("input", paint);
  refresh.addEventListener("click", load);
  function release() {
    confirmation?.dialog.close();
    sequence++; listSequence++; listController?.abort(); previewController?.abort();
    sessions = []; selectedId = null; loading = false; listSignature = null;
    list.replaceChildren(); preview.replaceChildren();
    element.open = false;
  }
  element.addEventListener("toggle", () => {
    if (element.open) load();
    else release();
  });
  return { element, paint, load, release };
}
