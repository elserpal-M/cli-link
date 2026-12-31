import { request, disconnectAppConnection, configureAppConnection, configureAppSettings, configureAppChat } from "/client.js";
import { createWindowDetail, windowSettings } from "/window-detail.js";
import { toggleRowMenu, closeRowMenu, chatReferenceAction } from "/cli-controls.js";
import { createAppDiagnostics, appDiagnosticTranslations } from "/app-diagnostics.js";

export const appTranslations = {
  ...appDiagnosticTranslations,
  "Connect App chat": "接入 App 聊天",
  "No connected App chats.": "还没有接入的 App 聊天。",
  "No connected or recent App chats.": "还没有已接入或近期的 App 聊天。",
  "App connections could not be read. Refresh to retry.": "暂时读不到 App 连接，请刷新重试。",
  "Paste this into the App chat you want to connect:": "在要接入的 App 聊天中发送：",
  "Run this command to connect this chat to CLI Link:": "执行这条命令，将当前聊天接入 CLI Link：",
  "Copy connection request": "复制接入指令",
  "Connection request copied.": "接入指令已复制。",
  "Copy failed. Select and copy the text.": "复制失败，请选中文字复制。",
  "Connection disconnected.": "连接已断开。",
  "Connection changed. Refresh and try again.": "连接已有变化，请刷新后重试。",
  "Disconnect was not confirmed. Refresh to check.": "尚未确认断开结果，请刷新核对。",
  "Disconnect": "断开连接", "Connected": "已连接", "Last notification": "最近通知",
  "Connected chats": "已接入协作",
  "Recent App chats": "近期 App 聊天",
  "Settings saved.": "已保存。",
  "Waiting to retry": "等待重试", "Stopped": "已停止",
  "Open agy App for notifications": "请打开 agy App 接收通知",
  "Service offline": "协作服务离线",
  "Auto-compaction": "自动压缩",
  "Default threshold": "默认阈值",
  "Apply to all recent & new chats": "管理所有近期与新开聊天",
  "Compact now": "立即压缩",
  "Compaction requested.": "已提交压缩请求。",
  "Compacting": "正在压缩",
  "Compacted": "已压缩",
  "Context usage": "当前上下文",
  "Default": "默认",
  "Custom": "自定义",
  "Off": "关闭",
  "Apply": "应用",
  "Save": "保存",
  "Turn off": "全部关闭",
  "Turn on auto-compaction": "开启自动压缩",
  "Turn off auto-compaction": "关闭自动压缩",
  "Enter 100,000 to 1,000,000.": "请输入 100,000 – 1,000,000。",
  "Last compacted": "最近压缩",
};

const formatTokens = value => {
  if (!Number.isFinite(value) || value < 0) return null;
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
};

const node = (tag, className = "", text = null) => {
  const value = document.createElement(tag); value.className = className;
  if (text !== null) value.textContent = text;
  return value;
};

export function createAppConnections({ container, t, openWork, formatTime, openRecovery }) {
  let visible = false, data = null, loading = null, loadedAt = 0, failed = false, busy = false, query = "", selected = null;
  let listSignature = null, detailSignature = null, trigger = null, selectedTab = "overview";
  const compactDrafts = new Map();
  const feedback = node("p", "form-feedback"); feedback.hidden = true; feedback.setAttribute("role", "status");
  const say = message => { feedback.textContent = t(message); feedback.hidden = !message; };
  const button = (label, run, style = "text-action") => { const b = node("button", style, t(label)); b.type = "button"; b.addEventListener("click", run); return b; };
  const tools = node("div", "app-connection-tools"), rows = node("div", "app-connection-list"); tools.hidden = true;
  const connect = button("Connect App chat", () => { trigger = connect; showConnection(); });
  const compactDefaults = button("Auto-compaction", () => { trigger = compactDefaults; showCompactionDefaults(); });
  tools.append(connect, compactDefaults); container.append(tools, feedback, rows);
  const diagnostics = createAppDiagnostics({ t, formatTime });
  const shell = createWindowDetail({ id: "app-connection-detail", t, tabs: [["overview", "Window status"], ["settings", "Settings"], ["diagnostics", "Diagnostics"]],
    onSelect: tab => {
      selectedTab = tab;
      if (selected?.startsWith("recent:")) {
        const recentRow = recent().find(item => recentKey(item) === selected);
        if (recentRow) paintRecentDetail(recentRow, true);
      } else {
        const row = enabled().find(item => key(item) === selected);
        if (row) paintDetail(row, true);
        if (row && tab === "diagnostics") void diagnostics.refresh();
      }
      body.scrollTop = 0;
    } });
  const { dialog, body } = shell;
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    if (selected) compactDrafts.delete(selected);
    selected = null; detailSignature = null; diagnostics.reset();
    if (dialog.dataset.detailReplacing !== "true") trigger?.focus({ preventScroll: true });
  });
  const key = row => row.project + ":" + row.conversationId;
  const recentKey = row => "recent:" + row.conversationId;
  function syncSelectedRow() {
    const article = rows.querySelector(`[data-connection="${CSS.escape(selected)}"]`);
    const hit = article?.querySelector(".app-connection-name");
    shell.selectRow(article && { node: article, hit });
    if (!trigger?.isConnected) trigger = hit;
  }
  function openDetails(row, source, tab) {
    selected = key(row); selectedTab = tab; trigger = source;
    syncSelectedRow();
    paintDetail(row, true);
    shell.open();
  }
  function openRecentDetails(row, source, tab) {
    selected = recentKey(row); selectedTab = tab === "diagnostics" ? "overview" : tab; trigger = source;
    syncSelectedRow();
    paintRecentDetail(row, true);
    shell.open();
  }
  const activeTask = row => row.relatedWork?.find(task => ["in_progress", "pending", "blocked", "awaiting_review"].includes(task.status));
  const status = row => row.deliveryState === "uncertain" ? "Not confirmed"
    : row.serviceOnline === false ? row.autoWake ? "Open agy App for notifications" : "Service offline"
    : row.compaction?.state === "sending" || row.compaction?.pending ? "Compacting"
    : row.recovery?.state === "waiting" ? "Waiting to retry"
    : row.recovery?.state === "stopped" ? "Stopped" : "Connected";
  const usageLabel = row => {
    const c = row.compaction;
    const limit = row.effectiveAutoCompactTokens;
    if (c?.compacted) return limit ? `${t("Compacted")} · ${formatTokens(limit)}` : t("Compacted");
    if (Number.isSafeInteger(c?.tokens)) {
      const used = formatTokens(c.tokens);
      return limit ? `${used} / ${formatTokens(limit)}` : used;
    }
    return limit ? formatTokens(limit) : null;
  };
  const rowStatusText = row => {
    const base = t(status(row));
    if (status(row) !== "Connected") return base;
    const usage = usageLabel(row);
    return usage ? `${base} · ${usage}` : base;
  };
  const recentStatusText = row => {
    if (row.serviceOnline === false) return t("Service offline");
    if (row.compaction?.state === "sending" || row.compaction?.pending) return t("Compacting");
    const usage = usageLabel(row);
    if (row.effectiveAutoCompactTokens != null) return usage || formatTokens(row.effectiveAutoCompactTokens);
    return usage ? `${usage} · ${t("Off")}` : t("Off");
  };
  const enabled = () => (data?.connections ?? []).filter(row => row.enabled && !["archived", "deleted"].includes(row.lifecycle?.state));
  const recent = () => data?.recentChats ?? [];
  async function copy(value, status) {
    try { await navigator.clipboard.writeText(value); status.textContent = t("Connection request copied."); }
    catch { status.textContent = t("Copy failed. Select and copy the text."); }
  }
  function showConnection() {
    diagnostics.reset();
    shell.selectRow(null);
    selected = null; detailSignature = null; body.classList.add("window-connect-body");
    delete dialog.dataset.agentId; delete dialog.dataset.project;
    shell.render({ heading: t("Connect App chat") });
    const text = node("textarea", "app-connection-command"); text.readOnly = true; text.rows = 5;
    text.setAttribute("aria-label", t("Copy connection request"));
    text.value = t("Run this command to connect this chat to CLI Link:") + "\n" + data.connectCommand + " --auto-receive on --auto-wake on --recover on";
    const result = node("p", "form-feedback"); result.setAttribute("role", "status");
    body.replaceChildren(node("p", "", t("Paste this into the App chat you want to connect:")), text,
      button("Copy connection request", () => copy(text.value, result), "primary-button"), result);
    shell.open();
  }
  function showCompactionDefaults() {
    diagnostics.reset();
    shell.selectRow(null);
    selected = null; detailSignature = null; body.classList.add("window-connect-body");
    delete dialog.dataset.agentId; delete dialog.dataset.project;
    shell.render({ heading: t("Auto-compaction") });
    const form = node("form", "app-compact-global-form");
    const cards = node("div", "window-detail-settings");

    const thresholdCard = node("div", "window-detail-setting app-compact-card");
    const thresholdRow = node("div", "app-compact-row");
    const thresholdLabel = node("label", "app-compact-label", t("Default threshold"));
    thresholdLabel.htmlFor = "app-global-compact-tokens";
    const inputWrap = node("div", "app-compact-input-wrap");
    const input = node("input");
    input.id = "app-global-compact-tokens";
    input.type = "number"; input.min = "100000"; input.max = "1000000"; input.step = "10000";
    input.placeholder = "320000";
    input.value = data?.appSettings?.autoCompactTokens ?? "";
    const unit = node("span", "app-compact-unit", "tokens");
    inputWrap.append(input, unit);
    thresholdRow.append(thresholdLabel, inputWrap);

    const presets = node("div", "app-compact-presets");
    const presetValues = [200000, 320000, 500000];
    const presetButtons = presetValues.map(val => {
      const btn = node("button", "app-compact-preset", formatTokens(val));
      btn.type = "button";
      btn.dataset.tokens = String(val);
      btn.addEventListener("click", () => {
        input.value = String(val);
        result.textContent = "";
        syncPresets();
        input.focus();
      });
      presets.append(btn);
      return btn;
    });
    const syncPresets = () => {
      const currentVal = Number(input.value.trim());
      for (const btn of presetButtons) btn.setAttribute("aria-pressed", String(Number(btn.dataset.tokens) === currentVal));
    };
    syncPresets();
    input.addEventListener("input", () => { result.textContent = ""; syncPresets(); });
    thresholdCard.append(thresholdRow, presets);

    const scopeCard = node("div", "window-detail-setting");
    const manageAllWrap = node("label", "window-detail-switch");
    const manageAllInput = node("input");
    manageAllInput.type = "checkbox";
    manageAllInput.checked = data?.appSettings?.autoCompactAllRecent === true;
    manageAllWrap.append(node("span", "", t("Apply to all recent & new chats")), manageAllInput);
    scopeCard.append(manageAllWrap);

    cards.append(thresholdCard, scopeCard);

    const result = node("p", "form-feedback"); result.setAttribute("role", "status");
    const actions = node("div", "app-compact-footer");
    const saveBtn = node("button", "primary-button", t("Save")); saveBtn.type = "submit";
    const offBtn = button("Turn off", () => { input.value = ""; manageAllInput.checked = false; syncPresets(); void submit(null); }, "secondary-button");
    const applyDisabled = isBusy => {
      const ro = Boolean(data?.readOnly);
      const dis = isBusy || failed || ro;
      input.disabled = dis;
      manageAllInput.disabled = dis;
      for (const btn of presetButtons) btn.disabled = dis;
      saveBtn.disabled = dis;
      const hasActiveCompaction = data?.appSettings?.autoCompactTokens != null
        || data?.appSettings?.autoCompactAllRecent === true
        || enabled().some(row => row.effectiveAutoCompactTokens != null)
        || recent().some(row => row.effectiveAutoCompactTokens != null);
      offBtn.disabled = dis || !hasActiveCompaction;
    };
    applyDisabled(busy);
    async function submit(explicit) {
      if (busy || failed || data?.readOnly) return;
      const raw = explicit === null ? "" : input.value.trim();
      const parsed = raw === "" ? null : Number(raw);
      if (parsed !== null && (!Number.isSafeInteger(parsed) || parsed < 100000 || parsed > 1000000)) {
        result.textContent = t("Enter 100,000 to 1,000,000.");
        return;
      }
      const nextAllRecent = explicit === null ? false : manageAllInput.checked;
      busy = true; applyDisabled(true);
      try {
        await configureAppSettings({ expectedRevision: data?.appSettings?.revision ?? 0, autoCompactTokens: parsed, autoCompactAllRecent: nextAllRecent });
        say("Settings saved.");
        result.textContent = t("Settings saved.");
      } catch {
        result.textContent = t("Connection changed. Refresh and try again.");
      } finally {
        busy = false;
        await refresh();
        if (dialog.open && !selected) {
          input.value = data?.appSettings?.autoCompactTokens ?? "";
          manageAllInput.checked = data?.appSettings?.autoCompactAllRecent === true;
          syncPresets();
          applyDisabled(false);
        }
      }
    }
    form.addEventListener("submit", event => { event.preventDefault(); void submit(); });
    actions.append(saveBtn, offBtn);
    form.append(cards, actions, result);
    body.replaceChildren(form);
    shell.open();
  }
  async function disconnect(row) {
    if (busy || failed || data?.readOnly) return;
    busy = true; paint();
    try {
      await disconnectAppConnection({ project: row.project, conversationId: row.conversationId, expectedRevision: row.revision });
      if (selected === key(row)) dialog.close();
      say("Connection disconnected.");
    } catch (error) { say(error.code === "antigravity_connection_revision_conflict" ? "Connection changed. Refresh and try again." : "Disconnect was not confirmed. Refresh to check."); }
    finally { busy = false; await refresh(); }
  }
  async function configure(row, values, message = "Settings saved.") {
    if (busy || failed || data?.readOnly) return;
    busy = true; paint();
    try {
      await configureAppConnection({ project: row.project, conversationId: row.conversationId, expectedRevision: row.revision, ...values });
      if ("autoCompactSource" in values || "autoCompactTokens" in values) compactDrafts.delete(key(row));
      say(message);
    } catch { say("Connection changed. Refresh and try again."); }
    finally { busy = false; await refresh(); }
  }
  async function configureRecent(row, values, message = "Settings saved.") {
    if (busy || failed || data?.readOnly) return;
    busy = true; paint();
    try {
      await configureAppChat({ conversationId: row.conversationId, expectedRevision: row.revision ?? 0, ...values });
      if ("autoCompactSource" in values || "autoCompactTokens" in values) compactDrafts.delete(recentKey(row));
      say(message);
    } catch { say("Connection changed. Refresh and try again."); }
    finally { busy = false; await refresh(); }
  }
  function buildCompactCard({ row, rowKey, defaultLabel, disabled, onSubmit }) {
    const card = node("div", "window-detail-setting app-compact-card");
    const form = node("form", "app-compact-form");
    const header = node("div", "app-compact-row");
    header.append(node("span", "app-compact-label", t("Auto-compaction")));

    const draft = compactDrafts.get(rowKey);
    let currentSource = draft?.source ?? (row.autoCompactSource ?? "default");
    const modes = node("div", "app-compact-modes");
    modes.setAttribute("role", "radiogroup");
    modes.setAttribute("aria-label", t("Auto-compaction"));

    const customRow = node("div", "app-compact-custom-row");
    const inputWrap = node("div", "app-compact-input-wrap");
    const customInput = node("input");
    customInput.type = "number"; customInput.min = "100000"; customInput.max = "1000000"; customInput.step = "10000";
    customInput.placeholder = "320000";
    customInput.setAttribute("aria-label", t("Custom"));
    customInput.value = draft?.tokens ?? (row.autoCompactTokens ?? data?.appSettings?.autoCompactTokens ?? "320000");
    customInput.disabled = disabled;
    inputWrap.append(customInput, node("span", "app-compact-unit", "tokens"));
    const compactSave = node("button", "primary-button app-compact-apply", t("Apply"));
    compactSave.type = "submit"; compactSave.disabled = disabled;
    customRow.append(inputWrap, compactSave);
    customRow.hidden = currentSource !== "custom";

    const compactMsg = node("p", "form-feedback app-compact-msg");
    compactMsg.setAttribute("role", "status");
    compactMsg.hidden = true;
    const setMsg = text => { compactMsg.textContent = text; compactMsg.hidden = !text; };

    const modeButtons = new Map();
    const syncModes = () => {
      for (const [val, btn] of modeButtons) {
        btn.setAttribute("aria-checked", String(val === currentSource));
      }
      customRow.hidden = currentSource !== "custom";
    };
    const offModeLabel = t("Off") === "Off" ? "Off" : t("Close");
    for (const [val, lbl] of [["default", defaultLabel], ["custom", t("Custom")], ["off", offModeLabel]]) {
      const btn = node("button", "app-compact-mode", lbl);
      btn.type = "button";
      btn.setAttribute("role", "radio");
      btn.disabled = disabled;
      btn.addEventListener("click", () => {
        if (disabled) return;
        currentSource = val;
        setMsg("");
        syncModes();
        if (val === "custom") {
          compactDrafts.set(rowKey, { source: "custom", tokens: customInput.value });
          customInput.focus();
          customInput.select();
        } else {
          compactDrafts.delete(rowKey);
          if ((row.autoCompactSource ?? "default") !== val) {
            void onSubmit({ autoCompactSource: val, autoCompactTokens: null });
          }
        }
      });
      modeButtons.set(val, btn);
      modes.append(btn);
    }
    syncModes();

    customInput.addEventListener("input", () => {
      setMsg("");
      compactDrafts.set(rowKey, { source: "custom", tokens: customInput.value });
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (currentSource !== "custom") return;
      const parsed = Number(customInput.value.trim());
      if (!Number.isSafeInteger(parsed) || parsed < 100000 || parsed > 1000000) {
        setMsg(t("Enter 100,000 to 1,000,000."));
        return;
      }
      void onSubmit({ autoCompactSource: "custom", autoCompactTokens: parsed });
    });
    header.append(modes);
    form.append(header, customRow, compactMsg);
    card.append(form);
    return card;
  }
  function paintRecentDetail(row, force = false) {
    const rowKey = recentKey(row);
    const tab = selectedTab === "diagnostics" ? "overview" : selectedTab;
    selectedTab = tab;
    const signature = JSON.stringify([row, data?.appSettings ?? null, busy, failed, data?.readOnly, tab, t("Off")]);
    if (!force && signature === detailSignature) return;
    if (!force && tab === "settings" && body.querySelector(".app-compact-form")?.contains(document.activeElement)) return;
    const opened = [...body.querySelectorAll("details[open]")].map(item => item.dataset.section), scroll = body.scrollTop;
    detailSignature = signature; body.classList.remove("window-connect-body");
    delete dialog.dataset.agentId; delete dialog.dataset.project;
    diagnostics.reset();
    const sections = { overview: node("section", "terminal-sheet-panel terminal-overview"), settings: node("section", "terminal-sheet-panel") };
    for (const [secKey, section] of Object.entries(sections)) section.id = `app-window-panel-${secKey}`;
    const activity = node("div", "terminal-detail-activity-summary");
    const state = node("p", "terminal-detail-status", recentStatusText(row));
    state.dataset.tone = row.serviceOnline === false ? "attention" : "idle";
    activity.append(state);
    const overviewActions = node("div", "terminal-window-actions terminal-overview-actions");
    const compactBtn = button("Compact now", () => configureRecent(row, { compactNow: true }, "Compaction requested."), "secondary-button");
    compactBtn.disabled = busy || failed || Boolean(data?.readOnly) || row.serviceOnline === false || row.compaction?.state === "sending" || row.compaction?.pending === true;
    overviewActions.append(compactBtn);
    activity.append(overviewActions);
    const info = node("details", "terminal-disclosure");
    info.dataset.section = "info"; info.append(node("summary", "", t("Window information")));
    const facts = node("dl", "app-connection-facts");
    for (const [label, value] of [
      ["Context usage", usageLabel(row)],
      ["Last compacted", (row.compaction?.lastCompactedAt || row.compaction?.lastCheckpointAt) && formatTime(row.compaction?.lastCompactedAt || row.compaction?.lastCheckpointAt, true)],
      ["Conversation ID", row.conversationId],
    ]) {
      if (value) facts.append(node("dt", "", t(label)), node("dd", "", value));
    }
    info.append(facts);
    const disabled = busy || failed || Boolean(data?.readOnly);
    const defaultLabel = data?.appSettings?.autoCompactAllRecent && data?.appSettings?.autoCompactTokens
      ? `${t("Default")} ${formatTokens(data.appSettings.autoCompactTokens)}`
      : t("Default");
    const settingsList = node("div", "window-detail-settings");
    settingsList.append(buildCompactCard({ row, rowKey, defaultLabel, disabled, onSubmit: values => configureRecent(row, values) }));
    sections.overview.append(activity, info);
    sections.settings.append(settingsList);
    const detail = node("div", "terminal-window-detail"); detail.append(...Object.values(sections)); body.replaceChildren(detail);
    shell.render({ heading: row.title || "agy App", selected: tab, sections, hidden: ["diagnostics"] });
    for (const item of body.querySelectorAll("details")) item.open = opened.includes(item.dataset.section);
    body.scrollTop = scroll;
  }
  function paintDetail(row, force = false) {
    const rowKey = key(row);
    const { lifecycle, ...stable } = row;
    const signature = JSON.stringify([stable, lifecycle?.state, data?.appSettings?.autoCompactTokens ?? null, busy, failed, data?.readOnly, selectedTab, t("Connected")]);
    if (!force && signature === detailSignature) return;
    if (!force && selectedTab === "settings" && body.querySelector(".app-compact-form")?.contains(document.activeElement)) return;
    const opened = [...body.querySelectorAll("details[open]")].map(item => item.dataset.section), scroll = body.scrollTop;
    detailSignature = signature; body.classList.remove("window-connect-body");
    dialog.dataset.agentId = row.agentId; dialog.dataset.project = row.project;
    const sections = { overview: node("section", "terminal-sheet-panel terminal-overview"), settings: node("section", "terminal-sheet-panel"),
      diagnostics: node("section", "terminal-sheet-panel") };
    for (const [key, section] of Object.entries(sections)) section.id = `app-window-panel-${key}`;
    const task = activeTask(row), activity = node("div", "terminal-detail-activity-summary");
    if (task && task.title !== row.title) activity.append(button(task.title, event => openWork(row.project, task.id, event.currentTarget), "text-action terminal-detail-work-title"));
    const state = node("p", "terminal-detail-status", rowStatusText(row));
    state.dataset.tone = row.deliveryState === "uncertain" || row.serviceOnline === false ? "attention" : "idle";
    activity.append(state);
    const overviewActions = node("div", "terminal-window-actions terminal-overview-actions");
    if (task && task.title === row.title) {
      overviewActions.append(button("View task", event => openWork(row.project, task.id, event.currentTarget)));
    }
    const compactBtn = button("Compact now", () => configure(row, { compactNow: true }, "Compaction requested."), "secondary-button");
    compactBtn.disabled = busy || failed || Boolean(data?.readOnly) || row.serviceOnline === false || row.compaction?.state === "sending" || row.compaction?.pending === true;
    overviewActions.append(compactBtn);
    activity.append(overviewActions);
    const info = node("details", "terminal-disclosure");
    info.dataset.section = "info"; info.append(node("summary", "", t("Window information")));
    const facts = node("dl", "app-connection-facts");
    for (const [label, value] of [
      ["Context usage", usageLabel(row)],
      ["Last compacted", (row.compaction?.lastCompactedAt || row.compaction?.lastCheckpointAt) && formatTime(row.compaction?.lastCompactedAt || row.compaction?.lastCheckpointAt, true)],
      ["Conversation ID", row.conversationId],
      ["Collaboration space", row.project],
      ["Last notification", row.lastSentAt && formatTime(row.lastSentAt, true)],
    ]) {
      if (value) facts.append(node("dt", "", t(label)), node("dd", "", value));
    }
    info.append(facts);
    const work = node("div", "app-connection-work");
    for (const item of row.relatedWork ?? []) if (item.id !== task?.id) work.append(button(item.title, event => openWork(row.project, item.id, event.currentTarget), "text-action terminal-related-link"));
    const history = node("details", "terminal-disclosure"); history.dataset.section = "work";
    history.append(node("summary", "", t("Task records")), work); history.hidden = !work.children.length;
    const disabled = busy || failed || Boolean(data?.readOnly);
    const controls = windowSettings([
      { label: t("Recovery guard"), checked: row.recover === true, disabled, run: () => configure(row, { recover: !row.recover }) },
      { label: t("Notify on messages or results"), checked: row.autoWake === true, disabled,
        run: () => configure(row, { autoWake: !row.autoWake, autoReceive: !row.autoWake }) },
      { label: t("Guard settings"), run: () => openRecovery(row) },
    ]);
    const defaultLabel = data?.appSettings?.autoCompactTokens
      ? `${t("Default")} ${formatTokens(data.appSettings.autoCompactTokens)}`
      : t("Default");
    controls.append(buildCompactCard({ row, rowKey, defaultLabel, disabled, onSubmit: values => configure(row, values) }));
    const remove = button("Disconnect", () => disconnect(row), "text-action danger-action");
    remove.disabled = busy || failed || Boolean(data?.readOnly);
    sections.overview.append(activity, history, info);
    sections.settings.append(controls, remove);
    diagnostics.setTarget({ project: row.project, conversationId: row.conversationId }); diagnostics.paint();
    sections.diagnostics.append(diagnostics.element);
    const detail = node("div", "terminal-window-detail"); detail.append(...Object.values(sections)); body.replaceChildren(detail);
    shell.render({ heading: row.title || "agy App", selected: selectedTab, sections,
      incidentScope: { client: "antigravity-app", windowId: row.conversationId } });
    for (const item of body.querySelectorAll("details")) item.open = opened.includes(item.dataset.section);
    body.scrollTop = scroll;
  }
  function paint() {
    connect.textContent = t("Connect App chat"); connect.disabled = !data?.connectCommand || failed || Boolean(data?.readOnly);
    const defaultLimit = data?.appSettings?.autoCompactTokens;
    compactDefaults.textContent = defaultLimit
      ? `${t("Auto-compaction")} · ${formatTokens(defaultLimit)}`
      : t("Auto-compaction");
    compactDefaults.disabled = !data || failed || Boolean(data?.readOnly);
    if (failed) say("App connections could not be read. Refresh to retry.");
    const lowered = query.toLowerCase();
    const visibleRows = enabled().filter(row => [row.title, row.project, row.conversationId, ...row.relatedWork.map(task => task.title)].some(value => value?.toLowerCase().includes(lowered)));
    const visibleRecent = recent().filter(row => [row.title, row.conversationId].some(value => value?.toLowerCase().includes(lowered)));
    const signature = JSON.stringify([visibleRows, visibleRecent, data?.appSettings, t("Connected"), t("Off"), failed]);
    if (signature !== listSignature) {
      listSignature = signature;
      const children = [];
      const renderConnected = row => {
        const article = node("article", "app-connection-row"); article.dataset.connection = key(row);
        const main = node("div", "app-connection-main");
        const details = target => openDetails(row, target, selected !== key(row) && !shell.pinned ? "overview" : selectedTab);
        const name = button(row.title || "agy App", () => details(name), "app-connection-name");
        name.setAttribute("aria-expanded", "false");
        main.append(name);
        const copyStatus = node("div", "app-connection-copy");
        copyStatus.hidden = true;
        main.append(copyStatus);
        const task = activeTask(row);
        if (task) main.append(button(task.title, () => openWork(row.project, task.id, name), "app-connection-task"));
        const menu = button("More", () => {
          const disabled = busy || failed || Boolean(data?.readOnly);
          toggleRowMenu(menu, t("Window actions for {title}", { title: row.title || "agy App" }), [
            { label: t("Details"), run: () => details(menu) },
            ...[chatReferenceAction("antigravity-app", row.conversationId, copyStatus, t)].filter(Boolean),
            { label: t("Compact now"), disabled: disabled || row.serviceOnline === false || row.compaction?.state === "sending" || row.compaction?.pending === true,
              run: () => configure(row, { compactNow: true }, "Compaction requested.") },
            { label: t("Recovery guard"), checked: row.recover === true, disabled, run: () => configure(row, { recover: !row.recover }) },
            { label: t("Notify on messages or results"), checked: row.autoWake === true, disabled,
              run: () => configure(row, { autoWake: !row.autoWake, autoReceive: !row.autoWake }) },
            { label: t("Guard settings"), run: () => openRecovery(row) },
            { label: t("Disconnect"), disabled, run: () => disconnect(row) },
          ]);
        }, "icon-button terminal-row-menu");
        menu.textContent = "⋯"; menu.title = t("More");
        menu.setAttribute("aria-haspopup", "menu"); menu.setAttribute("aria-expanded", "false");
        menu.setAttribute("aria-label", t("Window actions for {title}", { title: row.title || "agy App" }));
        article.append(main, node("span", "app-connection-state", rowStatusText(row)), node("time", "app-connection-time", formatTime(row.lastSentAt || row.updatedAt)), menu);
        return article;
      };
      const renderRecent = row => {
        const article = node("article", "app-connection-row app-recent-row"); article.dataset.connection = recentKey(row);
        const main = node("div", "app-connection-main");
        const details = (target, tab) => openRecentDetails(row, target, tab ?? (selected !== recentKey(row) && !shell.pinned ? "overview" : selectedTab));
        const name = button(row.title || "agy App", () => details(name), "app-connection-name");
        name.setAttribute("aria-expanded", "false");
        main.append(name);
        const copyStatus = node("div", "app-connection-copy");
        copyStatus.hidden = true;
        main.append(copyStatus);
        const menu = button("More", () => {
          const disabled = busy || failed || Boolean(data?.readOnly);
          const hasAuto = row.effectiveAutoCompactTokens != null;
          const toggleAction = hasAuto
            ? { label: t("Turn off auto-compaction"), disabled, run: () => configureRecent(row, { autoCompactSource: "off", autoCompactTokens: null }) }
            : data?.appSettings?.autoCompactTokens != null
              ? { label: t("Turn on auto-compaction"), disabled, run: () => configureRecent(row, data.appSettings.autoCompactAllRecent
                  ? { autoCompactSource: "default", autoCompactTokens: null }
                  : { autoCompactSource: "custom", autoCompactTokens: data.appSettings.autoCompactTokens }) }
              : { label: t("Turn on auto-compaction"), disabled, run: () => details(menu, "settings") };
          toggleRowMenu(menu, t("Window actions for {title}", { title: row.title || "agy App" }), [
            { label: t("Details"), run: () => details(menu) },
            ...[chatReferenceAction("antigravity-app", row.conversationId, copyStatus, t)].filter(Boolean),
            { label: t("Compact now"), disabled: disabled || row.serviceOnline === false || row.compaction?.state === "sending" || row.compaction?.pending === true,
              run: () => configureRecent(row, { compactNow: true }, "Compaction requested.") },
            toggleAction,
          ]);
        }, "icon-button terminal-row-menu");
        menu.textContent = "⋯"; menu.title = t("More");
        menu.setAttribute("aria-haspopup", "menu"); menu.setAttribute("aria-expanded", "false");
        menu.setAttribute("aria-label", t("Window actions for {title}", { title: row.title || "agy App" }));
        article.append(main, node("span", "app-connection-state", recentStatusText(row)), node("time", "app-connection-time", formatTime(row.updateTime || row.updatedAt)), menu);
        return article;
      };
      if (visibleRows.length && visibleRecent.length) {
        children.push(node("h3", "app-connection-section-title", t("Connected chats")), ...visibleRows.map(renderConnected));
        children.push(node("h3", "app-connection-section-title", t("Recent App chats")), ...visibleRecent.map(renderRecent));
      } else if (visibleRows.length) {
        children.push(...visibleRows.map(renderConnected));
      } else if (visibleRecent.length) {
        children.push(node("h3", "app-connection-section-title", t("Recent App chats")), ...visibleRecent.map(renderRecent));
      } else {
        children.push(node("p", "empty-list", t(data ? query ? "No windows match these filters." : "No connected or recent App chats." : "Loading windows...")));
      }
      rows.replaceChildren(...children);
      if (selected && dialog.open) syncSelectedRow();
    }
    if (selected && dialog.open) {
      if (selected.startsWith("recent:")) {
        const current = recent().find(row => recentKey(row) === selected);
        if (current) paintRecentDetail(current); else dialog.close();
      } else {
        const current = enabled().find(row => key(row) === selected);
        if (current) paintDetail(current); else dialog.close();
      }
    }
  }
  async function refresh({ passive = false } = {}) {
    if (!visible || busy || passive && Date.now() - loadedAt < 5000) return true;
    if (loading) return loading;
    loading = (async () => {
      try { data = await request("/api/antigravity-app"); loadedAt = Date.now(); failed = false; paint(); return true; }
      catch { failed = true; paint(); return false; }
      finally { loading = null; }
    })();
    return loading;
  }
  return { refresh, paint, toolbar: tools, getQuery() { return query; }, setQuery(value) { query = value; paint(); },
    captureDetail() {
      if (!dialog.open || !selected) return null;
      const saved = selected, source = trigger, scroll = body.scrollTop, tab = selectedTab;
      const opened = [...body.querySelectorAll("details[open]")].map(item => item.dataset.section);
      return () => {
        if (saved.startsWith("recent:")) {
          const row = recent().find(item => recentKey(item) === saved);
          if (!row) return;
          openRecentDetails(row, source, tab);
        } else {
          const row = enabled().find(item => key(item) === saved);
          if (!row) return;
          openDetails(row, source, tab);
          if (tab === "diagnostics") void diagnostics.refresh();
        }
        for (const item of body.querySelectorAll("details")) item.open = opened.includes(item.dataset.section);
        body.scrollTop = scroll;
      };
    },
    async showAgent(project, agentId) {
      await refresh();
      const row = enabled().find(row => row.project === project && row.agentId === agentId);
      if (!row) { say("Connection changed. Refresh and try again."); return false; }
      openDetails(row, null, "overview");
      return true;
    },
    setVisible(value) {
      const changed = visible !== value; visible = value; container.hidden = !visible; tools.hidden = !visible;
      if (!visible) { closeRowMenu(); if (dialog.open && !shell.pinned) dialog.close(); }
      if (visible) { paint(); if (changed) void refresh(); }
    } };
}
