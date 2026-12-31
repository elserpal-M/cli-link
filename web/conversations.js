import { readConversations, readConversation, manageConversations, readConversationOperation } from "/client.js";
import { formatHistoryBytes } from "/session-history.js";
import { planConversationOperation, checkedConversationResult, readSavedConversationOperation } from "/conversation-state.js";
import { openSheet, isDialogBackdrop } from "/sheets.js";

export const conversationTranslations = {
  "Conversations": "会话",
  "Saved CLI conversations across windows.": "集中查看和管理各个 CLI 窗口的会话。",
  "Search conversations": "搜索会话",
  "Search title, ID, project or folder": "搜索标题、ID、项目或工作目录",
  "Client": "客户端", "All clients": "所有客户端", "Conversation state": "会话状态",
  "All states": "所有状态", "Saved": "已保存", "Current": "当前", "Archived": "已归档",
  "Source": "来源", "All sources": "所有来源", "Panel windows": "面板窗口", "External history": "外部历史",
  "Search": "搜索", "Select this page": "选择本页可管理项", "Clear selection": "取消选择",
  "Archive selected": "归档所选", "Restore selected": "恢复所选", "Delete selected": "彻底删除所选",
  "Selected: {count}": "已选 {count} 项", "Select conversation {title}": "选择会话：{title}",
  "Showing {start}–{end} of {total}": "显示 {start}–{end} 项，共 {total} 项",
  "{count} already in the window list": "{count} 项已在窗口列表中",
  "Every conversation on this page is already in the window list.": "这一页的对话都已在窗口列表中。",
  "Previous page": "上一页", "Next page": "下一页",
  "Some history sources could not be fully read. Counts cover the available conversations.": "部分历史来源未能完整读取，数量仅统计当前可读取的会话。",
  "External conversations can be previewed. Changes need verified window ownership and stopped status.": "外部会话可预览；修改前需要确认所属窗口及已停止状态。",
  "Unable to load conversations. Retry after checking the panel service.": "无法读取会话，请检查面板服务后重试。",
  "A window using this conversation is running or its status is unknown.": "使用此会话的窗口仍在运行，或运行状态无法确认。",
  "This external conversation has no verified stopped window; preview only.": "此外部会话尚无可核验的已停止窗口，目前仅可预览。",
  "The conversation changed. Refresh and select it again.": "会话已发生变化，请刷新后重新选择。",
  "Window ownership could not be fully checked. Refresh before making changes.": "未能完整确认所属窗口，请刷新后再操作。",
  "The conversation is no longer available.": "此会话已不可用，请刷新列表。",
  "This CLI window changed. Refresh and select the conversation again.": "CLI 窗口已发生变化，请刷新后重新选择会话。",
  "The original operation is not yet confirmed. Retry its confirmation before starting another operation.": "原操作的结果尚未确认，请先重试确认，再发起其他操作。",
  "Operation rejected. Refresh and try again.": "操作被拒绝，请刷新后重试。",
  "Completed {done} of {total} conversations.": "已完成 {done}/{total} 个会话的操作。",
  "Some conversations were not changed. Check the individual results below.": "部分会话未完成操作，请查看下面的逐项结果。",
  "Not changed": "未更改", "Not confirmed": "尚未确认", "Waiting for the earlier item": "等待前一项确认",
  "Dismiss results": "收起结果", "Check original operation": "核对原操作",
  "Permanently delete these {count} conversations?": "彻底删除这 {count} 个会话？",
  "This removes their local history. Project files, worktrees and task reports are kept. This cannot be undone.": "这会删除所选会话的本地历史，保留项目文件、工作树和任务报告。此操作无法撤销。",
  "No eligible conversations are selected.": "尚未选择可执行此操作的会话。",
  "Untitled conversation": "未命名会话", "Latest messages": "最新消息",
  "Preview is unavailable or changed. Close it and refresh the conversation list.": "预览不可用或会话已变化，请关闭预览并刷新列表。",
  "View CLI window": "查看 CLI 窗口", "Unavailable": "不可用",
  "Browser storage is unavailable. Keep this page open until the operation is confirmed.": "浏览器无法保存操作记录，请保持本页打开，直到操作结果确认。",
  "Browser storage is unavailable. The operation was not submitted. Restore browser storage and try again.": "浏览器暂时无法读取或保存操作记录，本次操作尚未提交。请恢复浏览器存储后重试。",
  "The operation is confirmed, but its browser record could not be cleared. Check the original operation again.": "操作已确认，但浏览器中的待处理记录未能清除。请再次核对原操作。",
  "Conversation filters": "会话筛选", "Manage conversations": "管理会话", "Chat preview": "聊天预览",
  "Details": "详情", "Window": "窗口", "Project": "项目", "Directory": "工作目录",
  "Conversation ID": "会话 ID", "Conversation info": "会话信息", "Updated": "更新时间", "Size": "大小",
  "All conversations": "全目录会话", "Matching conversations": "当前匹配", "Selected conversations": "已选会话",
  "Conversations in this client": "此客户端的聊天",
  "Desktop chat history is not connected here yet. View it in Codex Desktop.": "这里尚未接入 Desktop 聊天记录，请在 Codex Desktop 中查看。",
  "Confirm the previous conversation operation before switching clients.": "请先确认上一次会话操作的结果，再切换客户端。",
  "Copy chat reference": "复制对话引用",
  "Chat reference copied.": "已复制对话引用。",
  "Unable to copy chat reference.": "无法复制对话引用。",
};

const node = (tag, content, className) => {
  const element = document.createElement(tag);
  if (content != null) element.textContent = content;
  if (className) element.className = className;
  return element;
};
const STORAGE = "cli-link-conversation-operation-v1";
const messages = {
  external_session_unverified: "This external conversation has no verified stopped window; preview only.",
  terminal_busy: "A window using this conversation is running or its status is unknown.",
  catalog_incomplete: "Window ownership could not be fully checked. Refresh before making changes.",
  session_conflict: "The conversation changed. Refresh and select it again.",
  revision_conflict: "This CLI window changed. Refresh and select the conversation again.",
  session_unavailable: "The conversation is no longer available.",
  session_operation_unconfirmed: "The original operation is not yet confirmed. Retry its confirmation before starting another operation.",
};

// compact: shown under the window list as its older history, without summary
// cards or its own refresh. exclude(row): rows already listed as a window's
// current conversation, matched by client and exact session id.
export function createConversations({ container, rail = null, externalSearch = false, externalClient = false, initialClient = "all", count, t, isReadOnly, onChanged, openWindow,
  compact = false, exclude = null }) {
  let visible = false, loaded = false, loading = false, busy = false, data = null, loadError = false, lastLoad = 0;
  let offset = 0, nextOffset = null, rows = [], signature = null, feedback = null, pending = null, report = null, reportPlan = null;
  let filters = { query: "", client: ["all", "claude", "codex", "antigravity", "antigravity-app", "desktop", "gemini-web"].includes(initialClient) ? initialClient : "all", state: "all", origin: "all" }, previewState = null, previewSequence = 0, confirmation = null;
  let loadSequence = 0;
  const unsupported = () => ["desktop", "antigravity", "antigravity-app", "gemini-web"].includes(filters.client);
  const selected = new Map();
  let storageWarning = false, storageReadFailed = false;
  try { pending = readSavedConversationOperation(localStorage.getItem(STORAGE)); }
  catch { storageWarning = true; storageReadFailed = true; }
  let initialRecovery = Boolean(pending), resultSignature = null, dialogLanguage = t("Saved");
  const locked = () => busy || Boolean(pending);
  const shownRows = () => exclude ? rows.filter(row => !exclude(row)) : rows;
  const readonly = () => !loaded || loading || loadError || data?.readOnly || isReadOnly();
  const button = (label, run, action, className = "text-action") => {
    const b = node("button", t(label), className); b.type = "button";
    if (action) b.dataset.action = action;
    b.addEventListener("click", run); return b;
  };
  const form = node("form", null, "conversation-filters conversation-search");
  const search = node("input"); search.type = "search"; search.name = "query"; search.maxLength = 200;
  const searchLabel = node("label", null, "conversation-search-label"), searchText = node("span"); searchLabel.append(searchText, search);
  if (!externalSearch) form.append(searchLabel);
  const filterPanel = node("div", null, "conversation-rail-filters");
  filterPanel.setAttribute("role", "group");
  (rail ?? form).append(filterPanel);
  const fields = [];
  function select(name, label, choices) {
    const wrapper = node("label", null, "conversation-filter-field"), title = node("span", null, "conversation-filter-label"), control = node("select"); control.name = name;
    for (const [value, text] of choices) { const option = node("option"); option.value = value; option.dataset.label = text; control.append(option); }
    wrapper.append(title, control); filterPanel.append(wrapper); fields.push({ title, label, control });
    control.addEventListener("change", applyFilters); return control;
  }
  const client = select("client", "Client", [["all", "All clients"], ["claude", "Claude Code"], ["codex", "Codex CLI"]]);
  client.value = filters.client;
  client.parentElement.hidden = externalClient;
  const state = select("state", "Conversation state", [["all", "All states"], ["current", "Current"], ["saved", "Saved"], ["archived", "Archived"]]);
  const origin = select("origin", "Source", [["all", "All sources"], ["panel", "Panel windows"], ["external", "External history"]]);
  const searchButton = button("Search", () => {}, "search"); searchButton.type = "submit";
  const refreshButton = button("Refresh", () => refresh(), "refresh");
  if (!externalSearch) form.append(searchButton);
  form.append(refreshButton);
  form.addEventListener("submit", event => { event.preventDefault(); applyFilters(); });
  const help = node("p", null, "muted conversation-help"), warning = node("p", null, "form-feedback"), status = node("p", null, "form-feedback");
  const storageNotice = node("p", null, "form-feedback"); storageNotice.setAttribute("role", "status");
  warning.setAttribute("role", "status"); status.setAttribute("role", "status");
  const metrics = node("div", null, "view-metrics");
  const metricFields = ["All conversations", "Matching conversations", "Selected conversations"].map(key => {
    const card = node("article", null, "view-metric"), label = node("span", null, "metric-label"), value = node("strong", null, "metric-count");
    card.append(label, value); metrics.append(card);
    return { key, label, value };
  });
  const actions = node("div", null, "terminal-window-actions conversation-selection bulk-bar");
  actions.setAttribute("role", "group");
  const selectedCount = node("span", null, "bulk-count"), choosePage = button("Select this page", () => {
    for (const row of shownRows().filter(row => row.canManage)) selected.set(row.key, structuredClone(row));
    paint();
  }, "select-page"), clear = button("Clear selection", () => { selected.clear(); paint(); }, "clear");
  const archive = button("Archive selected", () => operate("archive", [...selected.values()]), "archive-selected");
  const restore = button("Restore selected", () => operate("restore", [...selected.values()]), "restore-selected");
  const remove = button("Delete selected", () => operate("delete", [...selected.values()]), "delete-selected", "text-action danger-action");
  const bulkTools = node("div", null, "conversation-bulk-tools"); bulkTools.append(archive, restore, remove, clear);
  actions.append(choosePage, selectedCount, bulkTools);
  const result = node("section", null, "conversation-result"); result.setAttribute("aria-live", "polite");
  const list = node("div", null, "conversation-list list"); list.setAttribute("role", "list");
  const page = node("div", null, "terminal-window-actions conversation-pages list-foot"), range = node("span");
  const previous = button("Previous page", () => changePage(Math.max(0, offset - 50)), "previous");
  const next = button("Next page", () => changePage(nextOffset), "next"); page.append(previous, range, next);
  const toolbar = node("div", null, "conversation-toolbar"); toolbar.append(form, help);
  container.append(metrics, toolbar, warning, status, storageNotice, actions, result, list, page);
  const preview = node("dialog", null, "work-delete-dialog conversation-preview conversation-drawer"), confirm = node("dialog", null, "work-delete-dialog conversation-confirm");
  preview.setAttribute("aria-label", t("View conversation")); confirm.setAttribute("aria-label", t("Confirm permanent deletion"));
  document.body.append(preview, confirm);
  for (const dialog of [preview, confirm]) dialog.addEventListener("click", event => { if (isDialogBackdrop(event, dialog)) dialog.close(); });
  preview.addEventListener("close", () => {
    const key = previewState?.row.key;
    previewSequence++; previewState = null; preview.replaceChildren(); paintList();
    if (key) list.querySelector(`[data-key="${key}"] [data-action="preview"]`)?.focus({ preventScroll: true });
  });
  confirm.addEventListener("close", () => { confirmation = null; });

  function remember(value = pending) {
    try {
      if (value) localStorage.setItem(STORAGE, JSON.stringify(value)); else localStorage.removeItem(STORAGE);
      storageWarning = false; return true;
    } catch { storageWarning = true; return false; }
  }
  function applyFilters() {
    if (locked() || loading) return false;
    filters = { query: search.value.trim(), client: externalClient ? filters.client : client.value, state: state.value, origin: origin.value };
    offset = 0; selected.clear(); refresh();
    return true;
  }
  function changePage(value) {
    if (value == null || locked()) return;
    offset = value; selected.clear(); refresh();
  }
  function paintResult() {
    const nextSignature = JSON.stringify([report, pending, busy, readonly(), t("Saved")]);
    if (resultSignature === nextSignature) return;
    resultSignature = nextSignature;
    const focused = result.contains(document.activeElement) ? document.activeElement.dataset.action : null;
    result.replaceChildren(); result.hidden = !report && !pending;
    if (busy) result.append(node("p", t("Submitting...")));
    if (pending) {
      const confirmed = report && report.state !== "unconfirmed";
      result.append(node("p", t(confirmed
        ? "The operation is confirmed, but its browser record could not be cleared. Check the original operation again."
        : "The original operation is not yet confirmed. Retry its confirmation before starting another operation.")));
      const check = button("Check original operation", () => reconcile(), "check-operation"); check.disabled = busy;
      const retry = button("Retry confirmation", () => submit(pending), "retry-operation"); retry.disabled = busy || readonly();
      result.append(check); if (!confirmed) result.append(retry);
    }
    if (report) {
    result.append(node("p", t("Completed {done} of {total} conversations.", report)));
    if (report.state === "partial" || report.state === "failed") result.append(node("p", t("Some conversations were not changed. Check the individual results below.")));
    const items = node("ul");
    for (const item of report.items) {
      const title = reportPlan?.labels.find(label => label.key === item.key)?.title || item.sessionId;
      const outcome = item.state === "completed" ? "Completed" : item.state === "failed" ? "Not changed" : item.state === "pending" ? "Waiting for the earlier item" : "Not confirmed";
      const line = node("li", `${title} · ${t(outcome)}`);
      if (item.code) line.append(node("p", t(messages[item.code] ?? "The original operation is not yet confirmed. Retry its confirmation before starting another operation."), "muted"));
      items.append(line);
    }
    result.append(items);
    if (!pending) result.append(button("Dismiss results", () => { report = null; reportPlan = null; paint(); }, "dismiss-results"));
    }
    if (focused) result.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
  }
  function paintList() {
    const visibleRows = shownRows();
    const nextSignature = JSON.stringify([rows, visibleRows.map(row => row.key), [...selected.keys()], previewState?.row.key, readonly(), locked(), loading, t("Saved")]);
    if (signature === nextSignature) return;
    signature = nextSignature;
    const focused = list.contains(document.activeElement) ? { key: document.activeElement.closest("[data-key]")?.dataset.key, action: document.activeElement.dataset.action } : null;
    list.replaceChildren();
    if (unsupported()) list.append(node("p", t("Desktop chat history is not connected here yet. View it in Codex Desktop."), "empty-list"));
    else if (!visibleRows.length && !loading && !loadError) list.append(node("p", t(rows.length ? "Every conversation on this page is already in the window list." : "No saved conversations match."), "empty-list"));
    for (const row of visibleRows) {
      const rowState = row.state === "archived" ? "archived" : row.current ? "current" : "saved";
      const window = row.windows.find(window => window.current && window.state === "running") ?? row.windows[0];
      const item = node("article", null, `conversation-row row session-row${selected.has(row.key) ? " picked" : ""}${previewState?.row.key === row.key ? " selected" : ""}${rowState === "archived" ? " archived" : ""}`);
      item.dataset.key = row.key; item.dataset.state = rowState; item.setAttribute("role", "listitem");
      const check = node("input", null, "row-check"); check.type = "checkbox"; check.dataset.action = "select";
      check.setAttribute("aria-label", t("Select conversation {title}", { title: row.title || row.sessionId }));
      check.checked = selected.has(row.key); check.disabled = readonly() || locked() || !row.canManage;
      check.addEventListener("change", () => { if (check.checked) selected.set(row.key, structuredClone(row)); else selected.delete(row.key); paint(); });
      const lead = node("div", null, "row-lead"), dot = node("span", null, `conversation-status-dot status-dot ${rowState}`);
      dot.setAttribute("aria-hidden", "true"); lead.append(check, dot);
      const content = node("div", null, "conversation-row-content row-body");
      const title = button("Untitled conversation", () => showPreview(row), "preview", "text-action conversation-title row-hit row-title");
      if (row.title) title.textContent = row.title;
      title.setAttribute("aria-label", `${t("View conversation")} · ${row.title || row.sessionId}`);
      const context = node("p", [window?.title || t(row.origin === "panel" ? "Panel windows" : "External history"),
        t(rowState === "archived" ? "Archived" : rowState === "current" ? "Current" : "Saved")].join(" · "), "row-preview");
      const meta = node("div", null, "row-meta"), updated = node("time", new Date(row.updatedAt).toLocaleString());
      updated.dateTime = row.updatedAt;
      if (window?.project) meta.append(node("span", window.project, "conversation-project"));
      const id = node("code", row.sessionId, "conversation-id mono");
      meta.append(updated, node("span", formatHistoryBytes(row.bytes)), id);
      content.append(title, context, meta);
      if (row.blockedReason) content.append(node("p", t(messages[row.blockedReason] ?? "Unavailable"), "conversation-reason row-reason"));
      const aside = node("div", null, "row-aside");
      aside.append(node("span", row.agentType === "claude" ? "Claude Code" : "Codex CLI", "client-tag"),
        node("span", t(row.origin === "panel" ? "Panel windows" : "External history"), "conversation-origin"));
      const tools = node("div", null, "terminal-window-actions conversation-row-actions row-actions");
      for (const [name, action] of [[row.state === "archived" ? "Restore conversation" : "Archive conversation", row.state === "archived" ? "restore" : "archive"], ["Delete permanently", "delete"]]) {
        const b = button(name, () => operate(action, [row]), action, action === "delete" ? "text-action danger-action" : "text-action");
        b.disabled = readonly() || locked() || !row.canManage; tools.append(b);
      }
      if (window?.agentId) {
        const open = button("View CLI window", () => openWindow(window), "window"); open.disabled = locked(); tools.append(open);
      }
      item.append(lead, content, aside, tools); list.append(item);
    }
    if (focused?.key && focused.action) list.querySelector(`[data-key="${focused.key}"] [data-action="${focused.action}"]`)?.focus({ preventScroll: true });
  }
  function paint() {
    // A window that becomes visible above is removed from this list too. Do
    // not retain a hidden checkbox in the next batch; an already submitted or
    // confirmed operation still owns its immutable original selection.
    if (exclude && !locked() && !confirmation) {
      for (const [key, row] of selected) if (exclude(row)) selected.delete(key);
    }
    for (const element of [metrics, toolbar, actions, page]) element.hidden = unsupported();
    if (compact) { metrics.hidden = true; help.hidden = true; refreshButton.hidden = true; }
    // Force a distinct empty state even when two scopes both have no rows.
    if (unsupported()) signature = null;
    const catalogCount = value => loadError ? "—" : loading || !loaded ? "…" : value == null ? "—" : (data.incomplete ? "≥" : "") + value;
    const metricValues = [catalogCount(data?.totalAvailable), catalogCount(data?.total), String(selected.size)];
    metricFields.forEach((field, index) => { field.label.textContent = t(index === 0 && filters.client !== "all" ? "Conversations in this client" : field.key); field.value.textContent = metricValues[index]; });
    searchText.textContent = t("Search conversations"); search.placeholder = t("Search title, ID, project or folder");
    filterPanel.setAttribute("aria-label", t("Conversation filters")); actions.setAttribute("aria-label", t("Manage conversations"));
    list.setAttribute("aria-label", t("Conversations"));
    for (const field of fields) { field.title.textContent = t(field.label); for (const option of field.control.options) option.textContent = t(option.dataset.label); }
    for (const [element, label] of [[searchButton, "Search"], [refreshButton, "Refresh"], [choosePage, "Select this page"], [clear, "Clear selection"], [archive, "Archive selected"], [restore, "Restore selected"], [remove, "Delete selected"], [previous, "Previous page"], [next, "Next page"]]) element.textContent = t(label);
    for (const control of form.elements) control.disabled = locked() || loading;
    for (const field of fields) field.control.disabled = locked() || loading;
    help.textContent = t("External conversations can be previewed. Changes need verified window ownership and stopped status.");
    warning.hidden = !data?.incomplete; warning.textContent = t("Some history sources could not be fully read. Counts cover the available conversations.");
    storageNotice.hidden = !storageWarning || Boolean(pending && report && report.state !== "unconfirmed");
    storageNotice.textContent = t(pending
      ? "Browser storage is unavailable. Keep this page open until the operation is confirmed."
      : "Browser storage is unavailable. The operation was not submitted. Restore browser storage and try again.");
    status.textContent = loading ? t("Loading...") : feedback ? t(feedback) : loadError ? t("Unable to load conversations. Retry after checking the panel service.") : readonly() && loaded ? t("Dashboard is read only") : "";
    selectedCount.textContent = t("Selected: {count}", { count: selected.size });
    selectedCount.hidden = !selected.size; bulkTools.hidden = !selected.size;
    actions.className = `terminal-window-actions conversation-selection bulk-bar${selected.size ? " active" : ""}`;
    choosePage.disabled = readonly() || locked() || !shownRows().some(row => row.canManage); clear.disabled = locked() || !selected.size;
    archive.disabled = readonly() || locked() || ![...selected.values()].some(row => row.state !== "archived");
    restore.disabled = readonly() || locked() || ![...selected.values()].some(row => row.state === "archived");
    remove.disabled = readonly() || locked() || !selected.size;
    previous.disabled = loading || locked() || !offset; next.disabled = loading || locked() || nextOffset == null;
    const listedAbove = rows.length - shownRows().length;
    range.textContent = loaded ? [t("Showing {start}–{end} of {total}", { start: rows.length ? offset + 1 : 0, end: offset + rows.length, total: data.total }),
      listedAbove ? t("{count} already in the window list", { count: listedAbove }) : ""].filter(Boolean).join(" · ") : "";
    if (count && (loadError || unsupported())) count.textContent = "—";
    else if (count && !loaded) count.textContent = "…";
    else if (count && loaded) count.textContent = `${data.incomplete ? "≥" : ""}${data.totalAvailable ?? data.total}`;
    paintList(); paintResult();
    if (dialogLanguage !== t("Saved")) {
      dialogLanguage = t("Saved");
      preview.setAttribute("aria-label", t("View conversation")); confirm.setAttribute("aria-label", t("Confirm permanent deletion"));
      if (preview.open) paintPreview(); if (confirm.open) paintConfirmation();
    }
    if (confirm.open) confirm.querySelector('[data-action="confirm-delete"]').disabled = readonly() || locked();
  }
  async function refresh({ passive = false, preserveFeedback = false } = {}) {
    // Opening the history view loads it on demand. A saved operation still gets
    // its original first-load reconciliation even when the view is hidden.
    if (loading || busy || passive && (!visible && !initialRecovery || loaded && (Date.now() - lastLoad < 15000 || selected.size || pending || preview.open || confirm.open))) return true;
    if (unsupported()) {
      if (initialRecovery) { initialRecovery = false; await reconcile(); }
      paint(); return true;
    }
    const sequence = ++loadSequence;
    loading = true; loadError = false; if (!preserveFeedback) feedback = null; paint();
    try {
      const next = await readConversations({ ...filters, offset, limit: 50 });
      if (sequence !== loadSequence) return true;
      data = next;
      rows = data.sessions; nextOffset = data.nextOffset; loaded = true; lastLoad = Date.now();
      return true;
    } catch { if (sequence === loadSequence) loadError = true; return false; }
    finally {
      if (sequence === loadSequence) {
        loading = false; paint();
        if (initialRecovery) { initialRecovery = false; await reconcile(); }
      }
    }
  }
  function paintConfirmation() {
    if (!confirmation) return;
    const plan = confirmation;
    const focused = confirm.contains(document.activeElement) ? document.activeElement.dataset.action : null;
    const scroll = confirm.scrollTop;
    confirm.replaceChildren(node("h2", t("Permanently delete these {count} conversations?", { count: plan.input.targets.length })),
      node("p", t("This removes their local history. Project files, worktrees and task reports are kept. This cannot be undone.")));
    const items = node("ul"); for (const label of plan.labels) items.append(node("li", `${label.title} · ${label.sessionId}`));
    const cancel = button("Cancel", () => confirm.close(), "cancel-delete");
    const accept = button("Confirm permanent deletion", () => { confirm.close(); submit(plan); }, "confirm-delete", "text-action danger-action");
    confirm.append(items, cancel, accept);
    confirm.scrollTop = scroll;
    if (focused) confirm.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
  }
  function operate(action, entries) {
    if (readonly() || locked()) return;
    let plan;
    try { plan = planConversationOperation(entries, action, crypto.randomUUID()); }
    catch { feedback = "No eligible conversations are selected."; paint(); return; }
    if (action === "delete") { confirmation = plan; paintConfirmation(); confirm.showModal(); confirm.querySelector('[data-action="cancel-delete"]').focus(); }
    else submit(plan);
  }
  async function acceptReport(plan, value) {
    const checked = checkedConversationResult(plan, value);
    if (!checked) throw new Error("unconfirmed_response");
    report = checked; reportPlan = plan;
    if (checked.state !== "unconfirmed" && remember(null)) { pending = null; selected.clear(); }
  }
  async function submit(plan) {
    if (busy || readonly()) return;
    if (storageReadFailed) {
      // An unread record may belong to an earlier sent operation. Recover it
      // before a new selection can replace its only browser receipt.
      try {
        pending = readSavedConversationOperation(localStorage.getItem(STORAGE));
        storageReadFailed = false; storageWarning = false;
      } catch { storageWarning = true; paint(); return; }
      if (pending) { initialRecovery = false; await reconcile(); return; }
    }
    const retry = Boolean(pending);
    // A failed save is not a submitted request. A retry still owns the original
    // pending operation, so a storage failure must never discard that identity.
    if (!remember(plan)) { paint(); return; }
    if (!retry) { report = null; reportPlan = null; }
    pending = plan; busy = true; feedback = null; paint();
    try { await acceptReport(plan, await manageConversations(plan.input)); }
    catch (error) {
      // Only these request-validation errors are known to precede session effects.
      // Even a 4xx response can follow a completed effect whose receipt was not saved.
      if (!retry && error.status === 400 && ["invalid_session_catalog", "delete_confirmation_required"].includes(error.code)) {
        pending = null; remember(); feedback = "Operation rejected. Refresh and try again.";
      }
      else feedback = "The original operation is not yet confirmed. Retry its confirmation before starting another operation.";
    } finally {
      busy = false; paint();
      if (!pending) { await refresh({ preserveFeedback: true }); await onChanged?.(); }
      else if (!loaded && visible) await refresh({ preserveFeedback: true });
    }
  }
  async function reconcile() {
    if (!pending || busy) return;
    const plan = pending; busy = true; paint();
    try { await acceptReport(plan, await readConversationOperation(plan.input.requestId)); }
    catch { feedback = "The original operation is not yet confirmed. Retry its confirmation before starting another operation."; }
    finally {
      busy = false; paint();
      if (!pending) { await refresh(); await onChanged?.(); }
      else if (!loaded && visible) await refresh({ preserveFeedback: true });
    }
  }
  function paintPreview(restoreFocus = null) {
    if (!previewState) return;
    const state = previewState;
    const focused = preview.contains(document.activeElement) ? document.activeElement.dataset.action : restoreFocus;
    const scroll = preview.scrollTop;
    const row = state.row, window = row.windows.find(window => window.current && window.state === "running") ?? row.windows[0];
    const header = node("header", null, "conversation-drawer-header sheet-head");
    const heading = node("div", null, "conversation-drawer-heading");
    const copyRefButton = button("Copy chat reference", async () => {
      const prefix = row.agentType === "claude" ? "claude" : "codex-cli";
      const canonical = `${prefix}:${row.sessionId}`;
      try {
        await navigator.clipboard.writeText(canonical);
        copyRefButton.textContent = t("Chat reference copied.");
      } catch {
        copyRefButton.textContent = t("Unable to copy chat reference.");
      }
      setTimeout(() => { if (copyRefButton.isConnected) copyRefButton.textContent = t("Copy chat reference"); }, 1800);
    }, "copy-reference");
    heading.append(node("h2", row.title || t("Untitled conversation"), "sheet-title"), copyRefButton, button("Close preview", () => preview.close(), "close-preview"));
    header.append(heading);
    if (row.state === "archived" || row.current) header.append(node("span", t(row.state === "archived" ? "Archived" : "Current"), "conversation-state-chip"));
    const body = node("div", null, "conversation-drawer-body sheet-body");
    const details = node("details", null, "conversation-details");
    const infoSummary = node("summary", t("Conversation info"));
    infoSummary.dataset.action = "info";
    details.append(infoSummary);
    details.open = Boolean(state.infoOpen);
    details.addEventListener("toggle", () => { state.infoOpen = details.open; });
    const values = node("dl", null, "conversation-kv kv");
    for (const [label, value] of [["Window", window?.title], ["Project", window?.project], ["Directory", row.cwd],
      ["Conversation ID", row.sessionId], ["Source", t(row.origin === "panel" ? "Panel windows" : "External history")],
      ["Updated", new Date(row.updatedAt).toLocaleString()], ["Size", formatHistoryBytes(row.bytes)]]) {
      if (!value) continue;
      const pair = node("div", null, "conversation-kv-row");
      pair.append(node("dt", t(label)), node("dd", value, label === "Conversation ID" || label === "Directory" ? "mono" : null)); values.append(pair);
    }
    details.append(values);
    if (row.blockedReason) body.append(node("p", t(messages[row.blockedReason] ?? "Unavailable"), "conversation-reason"));
    const messageSection = node("section", null, "section chat-preview"); messageSection.append(node("h3", t("Chat preview"), "section-title"));
    const notice = node("p", null, "conversation-preview-status muted"); notice.setAttribute("role", "status");
    if (state.loading) { notice.textContent = t("Loading..."); messageSection.append(notice); }
    else if (state.error) { notice.textContent = t("Preview is unavailable or changed. Close it and refresh the conversation list."); messageSection.append(notice); }
    else {
      const navigation = node("div", null, "conversation-preview-navigation chat-earlier");
      if (state.data.nextBefore != null) navigation.append(button("Earlier messages", () => showPreview(state.row, state.data.nextBefore), "earlier"));
      if (state.before != null) navigation.append(button("Latest messages", () => showPreview(state.row), "latest"));
      messageSection.append(navigation);
      if (!state.data.messages.length) messageSection.append(node("p", t("No visible messages in this conversation."), "muted"));
      const chat = node("div", null, "chat");
      for (const message of state.data.messages) {
        const item = node("article", null, `cli-history-message bubble ${message.role === "user" ? "from-user" : "from-assistant"}`);
        item.append(node("strong", t(message.role === "user" ? "You" : "Assistant"), "bubble-role"), node("pre", message.text, "bubble-text"));
        if (message.truncated) item.append(node("small", t("Long message shortened."), "faint")); chat.append(item);
      }
      messageSection.append(chat);
    }
    body.append(details, messageSection); preview.replaceChildren(header, body);
    preview.scrollTop = scroll;
    if (focused) {
      const target = preview.querySelector(`[data-action="${focused}"]`) ?? (state.loading ? null :
        preview.querySelector('[data-action="latest"]') ?? preview.querySelector('[data-action="earlier"]') ?? preview.querySelector('[data-action="close-preview"]'));
      target?.focus({ preventScroll: true });
    }
  }
  async function showPreview(row, before) {
    const sequence = ++previewSequence;
    const focused = preview.contains(document.activeElement) ? document.activeElement.dataset.action : null;
    const infoOpen = previewState?.row.key === row.key && previewState.infoOpen;
    previewState = { row, before, loading: true, infoOpen }; paintList(); paintPreview(); if (!preview.open) openSheet(preview);
    try {
      const data = await readConversation(row.key, row.version, before);
      if (sequence === previewSequence) Object.assign(previewState, { loading: false, data });
    } catch { if (sequence === previewSequence) Object.assign(previewState, { loading: false, error: true }); }
    if (sequence === previewSequence) paintPreview(focused);
  }
  paint();
  return { refresh, paint, getQuery: () => filters.query,
    invalidate(client) {
      if (unsupported() || filters.client !== "all" && filters.client !== client) return;
      // A native archive/delete or an externally changed session invalidates
      // the older list too. Never let a pre-change read resurrect a removed row.
      ++loadSequence;
      loaded = false; loading = false; loadError = false;
      rows = []; data = null; nextOffset = null; signature = null;
      if (!locked() && !confirmation) selected.clear();
      paint();
      if (visible) void refresh({ preserveFeedback: true });
    },
    setClient(value) {
      const next = ["all", "claude", "codex", "antigravity", "antigravity-app", "desktop", "gemini-web"].includes(value) ? value : "all";
      if (next === filters.client) return true;
      if (locked()) { feedback = "Confirm the previous conversation operation before switching clients."; paint(); return false; }
      if (preview.open) preview.close(); if (confirm.open) confirm.close();
      ++loadSequence;
      filters = { ...filters, client: next }; client.value = next;
      selected.clear(); rows = []; data = null; offset = 0; nextOffset = null;
      loaded = false; loading = false; loadError = false; feedback = null; signature = null;
      report = null; reportPlan = null;
      paint(); if (visible) refresh();
      return true;
    },
    setQuery(query) {
      if (locked()) return false;
      // A submitted search supersedes an older read even with auto-refresh off.
      // Its late response must not overwrite the query the user just requested.
      const next = String(query ?? "").slice(0, search.maxLength);
      if (loading && next.trim() === filters.query) return true;
      if (loading) { ++loadSequence; loading = false; }
      search.value = next;
      return applyFilters();
    },
    setView(view) {
      visible = view === "conversations"; container.hidden = !visible; if (rail) rail.hidden = !visible;
      if (!visible) { if (preview.open) preview.close(); if (confirm.open) confirm.close(); }
      if (visible) refresh();
    } };
}
