import { readGeminiSessions, disconnectGeminiSession, manageGeminiExtension } from "/client.js";
import { createWindowDetail } from "/window-detail.js";
import { toggleRowMenu, closeRowMenu, copyIdentifier } from "/cli-controls.js";

export const geminiWebTranslations = {
  "Gemini Web": "Gemini Web",
  "No connected tabs.": "暂无连接的标签页。",
  "Could not load tabs. Refresh to retry.": "标签页加载失败，请刷新重试。",
  "Disconnected": "未连接",
  "Show Gemini tab": "查看 Gemini 标签页",
  "This Gemini tab is no longer listed.": "这条 Gemini 连接已不在列表里。",
  "Could not check the extension. Refresh to retry.": "暂时无法检查插件，请刷新重试。",
  "The extension has changed. Refresh to check it.": "插件版本已变化，请刷新后再操作。",
  "{count} unacknowledged": "{count} 条未签收",
  "Copy agent ID": "复制成员 ID",
  "Agent ID copied.": "成员 ID 已复制。",
  "Extension path copied.": "插件路径已复制。",
  "Gemini Web session disconnected.": "已断开连接。",
  "Could not disconnect this Gemini Web session. Refresh to check.": "未能断开该连接，请刷新核对。",
};

const node = (tag, className = "", text = null) => {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== null) el.textContent = text;
  return el;
};

export function createGeminiWeb({ container, t, openWork, formatTime, statusLabel }) {
  let visible = false, data = null, extension = null, loading = null, loadedAt = 0, failed = false;
  let extBusy = false, busy = false, query = "", selected = null, trigger = null;
  let listSignature = null, detailSignature = null;
  let generation = 0;

  const feedback = node("p", "form-feedback");
  feedback.hidden = true;
  feedback.setAttribute("role", "status");
  const say = (message, error = false) => {
    feedback.textContent = message ? t(message) : "";
    feedback.hidden = !message;
    feedback.classList.toggle("form-error", error);
  };

  const button = (label, run, style = "text-action") => {
    const b = node("button", style, t(label));
    b.type = "button";
    b.addEventListener("click", run);
    return b;
  };

  const tools = node("div", "app-connection-tools gemini-web-tools");
  tools.hidden = true;
  const prepareBtn = button("Prepare extension", () => void runExtension("prepare"), "primary-button");
  const copyBtn = button("Copy path", () => void copyPath(), "text-action");
  const rollbackBtn = button("Roll back", () => void runExtension("rollback"), "text-action");
  prepareBtn.hidden = copyBtn.hidden = rollbackBtn.hidden = true;
  tools.append(prepareBtn, copyBtn, rollbackBtn);

  const rows = node("div", "app-connection-list");
  container.append(feedback, rows);

  const shell = createWindowDetail({ id: "gemini-web-detail", t, tabs: [] });
  const { dialog, body } = shell;
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    selected = null;
    detailSignature = null;
    if (dialog.dataset.detailReplacing !== "true") trigger?.focus({ preventScroll: true });
  });

  const key = row => `${row.project}:${row.agentId}`;
  const sessions = () => data?.sessions ?? [];
  const activeTask = row => row.relatedWork?.find(task => ["in_progress", "pending", "blocked", "awaiting_review"].includes(task.status));

  function syncSelectedRow() {
    const article = rows.querySelector(`[data-connection="${CSS.escape(selected)}"]`);
    const hit = article?.querySelector(".app-connection-name");
    shell.selectRow(article && { node: article, hit });
    if (!trigger?.isConnected) trigger = hit;
  }

  function openDetails(row, source) {
    selected = key(row);
    trigger = source;
    syncSelectedRow();
    paintDetail(row, true);
    body.scrollTop = 0;
    shell.open();
  }

  function copyText(value, okMsg) {
    feedback.classList.remove("form-error");
    return copyIdentifier(value, feedback, t, okMsg);
  }

  function copyPath() {
    if (extension?.folder) return copyText(extension.folder, "Extension path copied.");
  }

  async function runExtension(action) {
    if (extBusy || !data?.extensionSupported || data?.readOnly || failed) return;
    const first = !extension?.ready;
    const revision = action === "status" ? undefined : extension?.revision;
    if (action !== "status" && !revision) return;
    extBusy = true;
    if (action !== "status") say(first ? "Preparing the extension…" : "Switching versions…");
    paintExtension();
    try {
      extension = await manageGeminiExtension(action, revision);
      if (action === "rollback") say("The extension was rolled back. Reload it on the Extensions page and refresh Gemini.");
      else if (action === "prepare" && first) await copyPath();
      else if (action === "prepare") say("Reload CLI Link · Gemini on the Extensions page, then refresh Gemini.");
      else if (extension.recovered && extension.ready) say("The last saved version is ready. Reload the extension and refresh Gemini.");
    } catch (error) {
      extension = null;
      say(error.code === "gemini_folder_changed" ? "Keep the original folder. CLI Link could not verify the extension or its backup."
        : error.code === "release_changed" ? "The extension has changed. Refresh to check it."
        : error.code === "LOCK_BUSY" ? "Another update is already running."
        : "Could not check the extension. Refresh to retry.", true);
    } finally {
      extBusy = false;
      paintExtension();
    }
  }

  async function disconnect(row) {
    if (busy || failed || data?.readOnly || !row.connected) return;
    // A poll started before this action must not restore the old connection.
    generation++;
    loading = null;
    busy = true;
    paint();
    try {
      await disconnectGeminiSession({ project: row.project, agentId: row.agentId, revision: row.revision });
      say("Gemini Web session disconnected.");
    } catch {
      say("Could not disconnect this Gemini Web session. Refresh to check.", true);
    } finally {
      busy = false;
      await refresh({ sessionsOnly: true });
    }
  }

  function rowStatusText(row) {
    const base = t(row.connected ? "Connected" : "Disconnected");
    return row.unreadCount > 0 ? `${base} · ${t("{count} unacknowledged", { count: row.unreadCount })}` : base;
  }

  function paintExtension() {
    const supported = Boolean(data?.extensionSupported && !data?.readOnly && !failed);
    if (!supported) {
      prepareBtn.hidden = copyBtn.hidden = rollbackBtn.hidden = true;
      return;
    }
    const ready = Boolean(extension?.ready);
    const update = Boolean(extension?.update);
    const rollback = Boolean(extension?.rollback);

    prepareBtn.hidden = !extension || (ready && !update);
    prepareBtn.textContent = t(ready ? "Update extension" : "Prepare extension");
    prepareBtn.disabled = extBusy || !extension;

    copyBtn.hidden = !ready;
    copyBtn.textContent = t("Copy path");
    copyBtn.className = update ? "text-action" : "primary-button";
    copyBtn.disabled = extBusy;

    rollbackBtn.hidden = !rollback;
    rollbackBtn.textContent = t("Roll back");
    rollbackBtn.disabled = extBusy;
  }

  function paintDetail(row, force = false) {
    const sig = JSON.stringify([row, busy, failed, data?.readOnly, t("Connected")]);
    if (!force && sig === detailSignature) return;
    detailSignature = sig;
    body.classList.remove("window-connect-body");
    dialog.dataset.agentId = row.agentId;
    dialog.dataset.project = row.project;

    const section = node("div", "terminal-sheet-panel terminal-overview");
    const info = node("dl", "terminal-meta-list");
    const addMeta = (labelText, valueText) => {
      const dt = node("dt", "", t(labelText));
      const dd = node("dd", "", valueText);
      info.append(dt, dd);
    };
    addMeta("Status", rowStatusText(row));
    addMeta("Project", row.project);
    addMeta("ID", row.agentId);
    if (row.lastSeenAt) addMeta("Last used", formatTime(row.lastSeenAt, true));
    section.append(info);

    if (row.relatedWork?.length) {
      section.append(node("h3", "app-connection-section-title", t("Task records")));
      const workList = node("div", "app-connection-list");
      for (const task of row.relatedWork) {
        const item = node("article", "app-connection-row");
        const main = node("div", "app-connection-main");
        const btn = button("", () => openWork(task.project || row.project, task.id, btn), "app-connection-name");
        btn.textContent = task.title || task.id;
        main.append(btn);
        item.append(main, node("span", "app-connection-state", statusLabel(task.status)), node("time", "app-connection-time", formatTime(task.updatedAt)));
        workList.append(item);
      }
      section.append(workList);
    }

    if (row.connected && !failed && !data?.readOnly) {
      const remove = button("Disconnect", () => void disconnect(row), "text-action danger-action");
      remove.disabled = busy;
      section.append(remove);
    }

    const detail = node("div", "terminal-window-detail");
    detail.append(section);
    body.replaceChildren(detail);
    shell.render({ heading: row.displayName || t("Gemini Web"), sections: {} });
  }

  function paint() {
    paintExtension();
    const lowered = query.trim().toLowerCase();
    const visibleRows = sessions().filter(row => !lowered || [
      row.displayName, row.project, row.agentId, ...(row.relatedWork ?? []).map(task => task.title),
    ].some(v => v?.toLowerCase().includes(lowered)));
    const connectedRows = visibleRows.filter(row => row.connected);
    const recentRows = visibleRows.filter(row => !row.connected);

    const signature = JSON.stringify([connectedRows, recentRows, busy, data?.readOnly, failed, t("Connected")]);
    if (signature !== listSignature) {
      listSignature = signature;
      const renderRow = row => {
        const article = node("article", row.connected ? "app-connection-row" : "app-connection-row app-recent-row");
        article.dataset.connection = key(row);
        const main = node("div", "app-connection-main");
        const name = button("", () => openDetails(row, name), "app-connection-name");
        const tab = row.displayName?.replace(/^Gemini Web · /, "") || row.agentId.slice(-6);
        name.textContent = [row.project, tab].filter(Boolean).join(" · ");
        name.setAttribute("aria-expanded", "false");
        main.append(name);
        const task = activeTask(row);
        if (task) {
          const link = button("", () => openWork(task.project || row.project, task.id, link), "app-connection-task");
          link.textContent = task.title || task.id;
          main.append(link);
        }

        const menu = button("More", () => {
          const disabled = busy || failed || Boolean(data?.readOnly);
          const items = [
            { label: t("Details"), run: () => openDetails(row, menu) },
            { label: t("Copy agent ID"), run: () => void copyText(row.agentId, "Agent ID copied.") },
          ];
          if (row.connected) items.push({ label: t("Disconnect"), disabled, run: () => void disconnect(row) });
          toggleRowMenu(menu, menu.getAttribute("aria-label"), items);
        }, "icon-button terminal-row-menu");
        menu.textContent = "⋯";
        menu.title = t("More");
        menu.setAttribute("aria-haspopup", "menu");
        menu.setAttribute("aria-expanded", "false");
        menu.setAttribute("aria-label", t("Window actions for {title}", { title: name.textContent }));

        article.append(
          main,
          node("span", "app-connection-state", rowStatusText(row)),
          node("time", "app-connection-time", formatTime(row.lastSeenAt)),
          menu,
        );
        return article;
      };

      const children = [...connectedRows, ...recentRows].map(renderRow);
      if (!children.length && !failed) {
        children.push(node("p", "empty-list", t(data ? (query ? "No windows match these filters." : "No connected tabs.") : "Loading windows...")));
      }
      rows.replaceChildren(...children);
      if (selected && dialog.open) syncSelectedRow();
    }
    if (selected && dialog.open) {
      const current = sessions().find(row => key(row) === selected);
      if (current) paintDetail(current);
      else dialog.close();
    }
  }

  async function refresh({ passive = false, sessionsOnly = false } = {}) {
    if (!visible || busy || (passive && Date.now() - loadedAt < 5000)) return true;
    if (loading) return loading;
    const request = ++generation;
    loading = (async () => {
      try {
        const result = await readGeminiSessions();
        if (request !== generation) return true;
        const recovered = failed;
        if (recovered || (!passive && !sessionsOnly)) say("");
        data = result;
        loadedAt = Date.now();
        failed = false;
        paint();
        if (!sessionsOnly && data.extensionSupported && !data.readOnly && (!passive || recovered)) {
          void runExtension("status");
        }
        return true;
      } catch {
        if (request !== generation) return true;
        data = null;
        loadedAt = Date.now();
        failed = true;
        say("Could not load tabs. Refresh to retry.", true);
        paint();
        return false;
      } finally {
        if (request === generation) loading = null;
      }
    })();
    return loading;
  }

  return {
    refresh,
    paint,
    toolbar: tools,
    getQuery() { return query; },
    setQuery(value) { query = value; paint(); },
    captureDetail() {
      if (!dialog.open || !selected) return null;
      const saved = selected, source = trigger, scroll = body.scrollTop;
      return () => {
        const row = sessions().find(item => key(item) === saved);
        if (!row) return;
        openDetails(row, source);
        body.scrollTop = scroll;
      };
    },
    async showAgent(project, agentId, current) {
      if (!await refresh() || !visible || !current()) return false;
      const row = sessions().find(item => item.project === project && item.agentId === agentId);
      if (!row) return false;
      openDetails(row, null);
      return true;
    },
    setVisible(value) {
      const changed = visible !== value;
      visible = value;
      container.hidden = !visible;
      tools.hidden = !visible;
      if (!visible) {
        if (changed) {
          closeRowMenu();
          generation++;
          loading = null;
        }
        if (dialog.open && !shell.pinned) dialog.close();
      }
      if (visible) {
        paint();
        if (changed) void refresh();
      }
    },
  };
}
