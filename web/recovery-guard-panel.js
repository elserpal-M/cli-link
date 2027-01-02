import { isDialogBackdrop } from "/sheets.js";
import { readRecoverySessions, setRecoverySessions, readRecoveryPolicy, setRecoveryPolicy } from "/client.js";
import { recoveryMessages, stateLabels, continuationMessage, recoveryTimingSummary, recoverySettingsParts, recoveryFailureSummary } from "/recovery-guard.js";

const clients = { claude: "Claude Code", "codex-desktop": "Codex Desktop", "codex-cli": "Codex CLI", "antigravity-app": "agy App", antigravity: "agy CLI" };
const channelClients = { codex: "Codex", claude: "Claude Code", antigravity: "agy" };
const channelClient = channel => channel.key.split(":")[0];
const builtinErrors = [["rate_limit", "Rate limits (429)"], ["capacity", "Busy or concurrency limit"],
  ["connection", "Disconnections and timeouts"], ["server", "Temporary server errors"],
  ["request", "Recoverable request errors"], ["session", "Session binding and encrypted content"], ["quota", "Quota exhausted · auto-switch only"]];
const node = (tag, text, className) => {
  const result = document.createElement(tag);
  if (text != null) result.textContent = text;
  if (className) result.className = className;
  return result;
};

export function createRecoveryGuard({ t, project, isReadOnly }) {
  let dialog, body, content, status, tabs, navigationActions, defaultSettings, query, client, toolbar, scope, items = [], policy, editing = null;
  let tab = "windows", busy = false, loading = false, generation = 0, lastRefresh = 0, submittedQuery = "";
  let results = new Map(), order = new Map();
  const pendingWindows = new Map(), unconfirmedWindows = new Set(), staleSettings = new Set();
  let windowsLoaded = false;
  let limitedCatalog = false, bulkNotice = "";
  let savedFocus, editReturn;
  const locked = () => busy || isReadOnly();
  const globalLocked = () => locked() || pendingWindows.size > 0;
  const windowLocked = item => locked() || pendingWindows.has(item.id) || unconfirmedWindows.has(item.id);
  const button = (label, action, className = "gp-plain") => {
    const result = node("button", t(label), className); result.type = "button"; result.onclick = action; return result;
  };
  const interval = value => value % 60 === 0 ? t("{count} minutes", { count: value / 60 }) : t("{count} seconds", { count: value });
  const summary = (settings, goal = false) => recoveryTimingSummary(settings, t, goal);
  const reason = item => {
    const current = recoveryMessages[item.reason] || (item.reason === "archived" ? "Archived conversation"
      : item.reason === "history_unavailable" ? "History unavailable; an existing guard can still be stopped." : null);
    if (item.client !== "codex-desktop" || !item.enabled || item.goalStatus !== "blocked"
      || ["waiting_for_retry", "waiting_for_turn"].includes(item.state)) return current;
    if (item.goalReason === "policy_rejection" && (!current || item.reason === "desktop_policy_rejection"))
      return "Goal blocked after a policy refusal. Review the request in Codex before resuming the Goal.";
    if (!current || item.reason === "desktop_target_unavailable")
      return "Goal blocked. Review the conversation in Codex before resuming the Goal.";
    return current;
  };
  const stuck = item => item.client === "codex-desktop" && item.revision !== null && item.enabled && item.canEnable
    && item.reason !== "desktop_policy_rejection" && item.goalReason !== "policy_rejection"
    && ["paused", "unavailable", "waiting_for_user"].includes(item.state);
  const channelName = channel => {
    const sameName = policy.channels.filter(c => channelClient(c) === channelClient(channel) && c.name === channel.name);
    return sameName.length > 1 ? `${channel.name} · ${channel.id ?? channel.key.slice(channel.key.indexOf(":") + 1)}` : channel.name;
  };
  const ruleTitle = rule => {
    const groups = new Map();
    for (const key of rule.channelKeys) {
      const channel = policy.channels.find(c => c.key === key) ?? { key, name: t("Unavailable channel") };
      const type = channelClient(channel), names = groups.get(type) ?? [];
      names.push(channelName(channel)); groups.set(type, names);
    }
    return [...groups].map(([type, names]) => `${channelClients[type]} · ${names.join("、")}`).join(" / ");
  };
  function switchControl(label, checked, change, disabled = false) {
    const wrap = node("label", null, "gp-switch"), input = node("input");
    input.type = "checkbox"; input.checked = checked; input.disabled = locked() || disabled;
    input.setAttribute("aria-label", label); input.onchange = () => change(input.checked);
    wrap.append(input, node("span")); return wrap;
  }
  function edit(kind, item) {
    if (locked() || (kind === "window" ? windowLocked(item) || staleSettings.has(item.id) : pendingWindows.size > 0)) return;
    editReturn = { focus: document.activeElement?.dataset.guardControl ?? (kind === "window" ? "edit:" + item.id : kind === "rule" ? "rule:" + (item?.id ?? "new") : kind), scrollTop: body.scrollTop };
    bulkNotice = ""; editing = { kind, item }; status.textContent = ""; render();
    content.querySelector("input:not(:disabled),button")?.focus();
  }
  function back() {
    if (busy) return;
    savedFocus = editReturn?.focus;
    editing = null; status.textContent = ""; render(); savedFocus = null;
    if (editReturn) body.scrollTop = editReturn.scrollTop;
    editReturn = null;
  }
  function lockControls() {
    for (const control of dialog.querySelectorAll("button,input,select,textarea")) {
      if (busy) { control.dataset.wasDisabled = String(control.disabled); control.disabled = true; }
      else if (control.dataset.wasDisabled !== undefined) { control.disabled = control.dataset.wasDisabled === "true"; delete control.dataset.wasDisabled; }
    }
  }
  function blockWindowSaves(control, disabled = false) {
    control.dataset.windowSaveDisabled = String(disabled);
    control.disabled = globalLocked() || disabled;
    return control;
  }
  function syncWindowSaveControls() {
    for (const control of dialog.querySelectorAll("[data-window-save-disabled]"))
      control.disabled = globalLocked() || control.dataset.windowSaveDisabled === "true" || control.dataset.guardControl === "bulk" && unconfirmedWindows.size > 0;
    const close = dialog.querySelector("[data-guard-close]");
    if (close) close.disabled = busy || pendingWindows.size > 0;
  }
  async function save(action, onSuccess, target = null) {
    if (globalLocked()) return;
    let failed = false;
    generation++; loading = false;
    bulkNotice = "";
    savedFocus = document.activeElement?.dataset.guardControl;
    busy = true; lockControls(); status.textContent = t("Saving recovery settings...");
    try {
      const outcome = await action();
      onSuccess?.(outcome);
      status.textContent = bulkNotice || t("Saved");
    } catch (error) {
      failed = true;
      status.textContent = t(["recovery_policy_conflict", "revision_conflict"].includes(error.errorCode ?? error.code)
        ? "Settings changed. Refresh and try again." : "Recovery settings could not be saved. Refresh to check their current state.");
    } finally {
      busy = false; lockControls();
      if (!editing && !(failed && tab === "fallback")) {
        savedFocus ??= editReturn?.focus;
        render();
        if (editReturn) body.scrollTop = editReturn.scrollTop;
        editReturn = null;
      }
      savedFocus = null;
    }
    if (!failed) {
      // The write receipt ends Saving. Effective-state reads never hold the
      // dialog lock, and a single-window edit never reloads unrelated history.
      if (target) void refreshWindow(target);
      else if ((staleSettings.size || unconfirmedWindows.size) && tab === "windows") void refresh({ afterSave: true, reusePolicy: true });
    }
  }
  async function savePolicy(input) {
    const receipt = await setRecoveryPolicy(input);
    if (!Number.isSafeInteger(receipt?.revision) || receipt.revision <= input.expectedRevision
      || !receipt.defaults || !Array.isArray(receipt.rules)) throw new Error("save unconfirmed");
    policy = { ...policy, ...receipt };
    if (input.defaults || input.rules) for (const item of items) staleSettings.add(item.id);
    return receipt;
  }
  async function refreshWindow(item) {
    if (!staleSettings.has(item.id) || !dialog?.open) return;
    const owner = dialog, revision = item.revision, policyRevision = policy.revision;
    try {
      const catalog = await readRecoverySessions(item.sessionId, scope, item.client);
      const current = items.find(row => row.id === item.id), next = catalog.sessions.find(row => row.id === item.id);
      if (dialog !== owner || !owner.open || policy.revision !== policyRevision || current !== item || current?.revision !== revision
        || !next || next.revision < revision) return;
      Object.assign(current, next); staleSettings.delete(item.id);
      updateWindowRow(current);
      if (!editing && tab === "windows") renderWindowActions();
    } catch { /* The saved receipt stands. Explicit refresh can reconcile the display. */ }
  }
  async function saveWindow(item, fields) {
    const response = await setRecoverySessions({ sessionIds: [item.id], expectedRevisions: { [item.id]: item.revision }, ...fields }, scope);
    const receipt = response?.results?.find(value => value.id === item.id);
    const confirmed = typeof receipt?.enabled === "boolean" && (receipt.revision === null || Number.isSafeInteger(receipt.revision) && receipt.revision > 0);
    if (confirmed) Object.assign(item, { enabled: receipt.enabled, revision: receipt.revision });
    if (receipt?.ok !== true) {
      if (receipt) results.set(item.id, receipt);
      throw Object.assign(new Error("save failed"), { code: receipt?.code });
    }
    if (!confirmed) throw new Error("save unconfirmed");
    if (Object.keys(fields).some(key => !["enabled", "continueNow"].includes(key))) staleSettings.add(item.id);
    if (receipt.continuation) results.set(item.id, receipt); else results.delete(item.id);
    return receipt;
  }
  async function saveWindowRow(item, fields) {
    if (windowLocked(item)) return;
    const focus = document.activeElement?.dataset.guardControl;
    // A catalog request started before this write must not replace its receipt.
    generation++; loading = false;
    pendingWindows.set(item.id, focus); bulkNotice = ""; status.textContent = "";
    updateWindowRow(item); syncWindowSaveControls();
    try {
      await saveWindow(item, fields);
    } catch (error) {
      unconfirmedWindows.add(item.id);
      if (!results.has(item.id) || results.get(item.id).ok !== false)
        results.set(item.id, { id: item.id, ok: false, code: error.errorCode ?? error.code });
    } finally {
      pendingWindows.delete(item.id);
      if (!pendingWindows.size && status.textContent === t("Finish the current save before closing.")) status.textContent = "";
      updateWindowRow(item, focus); syncWindowSaveControls();
    }
    if (staleSettings.has(item.id) && !unconfirmedWindows.has(item.id)) void refreshWindow(item);
  }
  function updateWindowRow(item, focus) {
    if (editing || tab !== "windows") return;
    const previous = [...content.querySelectorAll("[data-window]")].find(row => row.dataset.window === item.id);
    if (!previous) return;
    const active = document.activeElement;
    const focusKey = active?.dataset.guardControl ?? (active === document.body && !pendingWindows.size ? focus : null);
    previous.replaceWith(renderWindowRow(item));
    if (focusKey) [...dialog.querySelectorAll("[data-guard-control]")].find(control => control.dataset.guardControl === focusKey && !control.disabled)?.focus({ preventScroll: true });
  }
  async function refresh({ passive = false, afterSave = false, reusePolicy = false } = {}) {
    if (!dialog?.open || busy || pendingWindows.size > 0 || passive && (loading || editing || unconfirmedWindows.size > 0 || tab !== "windows" || Date.now() - lastRefresh < 5000)) return;
    const current = ++generation; loading = true; lastRefresh = Date.now();
    if (!passive && !afterSave) status.textContent = t("Loading conversations...");
    try {
      const [catalog, settings] = await Promise.all([tab === "windows" ? readRecoverySessions(submittedQuery, scope, client.value) : null,
        reusePolicy ? policy : readRecoveryPolicy()]);
      if (current !== generation || !dialog.open) return;
      policy = settings;
      if (!catalog) { if (!afterSave) status.textContent = ""; if (!editing) render(); return; }
      items = catalog.sessions; windowsLoaded = true; limitedCatalog = catalog.truncated;
      const rank = item => item.enabled ? 0 : item.canEnable ? 1 : 2;
      if (!order.size) order = new Map([...items].sort((a,b) => rank(a)-rank(b)).map((item, i) => [item.id, i]));
      for (const item of items) {
        staleSettings.delete(item.id);
        if (!order.has(item.id)) order.set(item.id, order.size);
        if (!passive && typeof item.enabled === "boolean" && (item.revision === null || Number.isSafeInteger(item.revision) && item.revision > 0)
          && unconfirmedWindows.delete(item.id)) results.delete(item.id);
        const receipt = results.get(item.id), observed = JSON.stringify([item.state,item.reason,item.goalStatus,item.goalReason,item.checkedAt,item.sessionRecovery]);
        if (receipt?.ok && receipt.observed && receipt.observed !== observed) results.delete(item.id);
        else if (receipt?.ok) receipt.observed = observed;
      }
      const missing = catalog.sources.filter(source => !source.available).map(source => clients[source.client]).join(", ");
      if (!afterSave && !editing) status.textContent = [bulkNotice, missing ? t("Discovery unavailable for: {clients}", { clients: missing }) : "",
        catalog.truncated ? t("Showing recent conversations. Search by title or ID to narrow the list.") : ""].filter(Boolean).join(" ");
      if (!editing) render();
    } catch { if (current === generation) status.textContent = [bulkNotice, t("Couldn't load conversations. Refresh to try again.")].filter(Boolean).join(" · "); }
    finally { if (current === generation) loading = false; }
  }
  function render() {
    const focusKey = savedFocus ?? document.activeElement?.dataset.guardControl;
    content.replaceChildren();
    toolbar.hidden = editing !== null || tab !== "windows";
    for (const element of tabs.querySelectorAll("[data-tab]")) element.setAttribute("aria-current", element.dataset.tab === tab ? "page" : "false");
    navigationActions.replaceChildren(); navigationActions.hidden = editing !== null;
    blockWindowSaves(defaultSettings, !policy);
    if (!policy) return;
    if (editing?.kind === "bulk") renderBulkDefaults(); else if (editing) renderEditor(); else if (tab === "windows") renderWindows();
    else if (tab === "fallback") renderFallback(); else renderRules();
    if (editing || tab !== "windows") navigationActions.append(defaultSettings);
    if (focusKey) [...dialog.querySelectorAll("[data-guard-control]")].find(e => e.dataset.guardControl === focusKey)?.focus({ preventScroll: true });
  }
  function renderWindowActions() {
    const rows = items.filter(item => client.value === "all" || item.client === client.value);
    navigationActions.replaceChildren();
    const eligible = rows.filter(item => item.canEdit && !staleSettings.has(item.id) && !item.archived && item.settingsSource === "custom" && item.revision != null);
    if (eligible.length) {
      const bulk = button("Restore defaults in bulk", () => edit("bulk", eligible));
      bulk.textContent = t("Restore defaults in this list ({count})", { count: eligible.length });
      blockWindowSaves(bulk, query.value !== submittedQuery); bulk.dataset.guardControl = "bulk"; bulk.disabled ||= unconfirmedWindows.size > 0; navigationActions.append(bulk);
    }
    navigationActions.append(defaultSettings);
  }
  function renderWindows() {
    const rows = items.filter(item => client.value === "all" || item.client === client.value).sort((a,b) => order.get(a.id)-order.get(b.id));
    renderWindowActions();
    if (!rows.length) content.append(node("p", t("No conversations match."), "muted"));
    for (const item of rows) content.append(renderWindowRow(item));
  }
  function renderWindowRow(item) {
      const row = node("div", null, "gp-row"), main = node("div", null, "gp-main"), title = node("h3", null, "gp-title");
      row.dataset.window = item.id;
      const titleButton = button(item.title || item.sessionId, () => edit("window", item), "gp-title-button");
      titleButton.disabled = windowLocked(item) || staleSettings.has(item.id) || !item.canEdit; title.append(titleButton);
      const receipt = results.get(item.id);
      const problem = reason(item) || (item.enabled && ["paused","unavailable","waiting_for_user","waiting_for_session"].includes(item.state) ? stateLabels[item.state] : null);
      main.append(title);
      if (staleSettings.has(item.id)) main.append(node("div", t("Settings saved. Refresh to update their effective values."), "gp-meta"));
      else {
        const settings = node("div", null, "gp-meta gp-settings-summary");
        const parts = recoverySettingsParts(item, t, { channelShown: item.channelSupported !== false });
        for (const part of parts) settings.append(node("span", part));
        main.append(settings);
      }
      if (pendingWindows.has(item.id)) main.append(node("div", t("Saving recovery settings..."), "gp-meta"));
      else if (receipt || problem || item.failureOrigin) {
        const status = receipt?.ok === false || !problem && receipt ? continuationMessage(receipt) : problem;
        main.append(node("div", [status && t(status), recoveryFailureSummary(item.failureOrigin, t)].filter(Boolean).join(" · "), "gp-meta guard-attention"));
      }
      const limited = item.client === "codex-desktop" && item.canEnable && item.revision != null
        && !item.enabled && item.state === "paused" && item.reason === "desktop_rate_limit_limit";
      if (limited || stuck(item)) {
        const reconnect = button(limited ? "Resume recovery" : "Reconnect and continue",
          () => saveWindowRow(item, limited ? { enabled: true } : { enabled: true, continueNow: true }), "gp-plain guard-attention");
        reconnect.disabled = windowLocked(item); reconnect.dataset.guardControl = "reconnect:" + item.id; main.append(reconnect);
      }
      const channel = node("span", item.channelSupported === false ? "" : item.channel?.name ?? t("Channel unconfirmed"), "gp-channel");
      if (item.channelSupported !== false) channel.title = t("Current channel");
      const toggle = switchControl(`${item.title || item.sessionId} · ${t("Recovery guard")}`, item.enabled,
        enabled => saveWindowRow(item, { enabled }), windowLocked(item) || !(item.enabled ? item.canDisable : item.canEnable));
      toggle.querySelector("input").dataset.guardControl = item.id;
      const change = button("Edit settings", () => edit("window", item), "gp-edit"); change.disabled = windowLocked(item) || staleSettings.has(item.id) || !item.canEdit;
      change.dataset.guardControl = "edit:" + item.id;
      main.title = [clients[item.client], item.sessionId, item.cwd].filter(Boolean).join(" · ");
      row.append(main, channel, toggle, change); return row;
  }
  function renderBulkDefaults() {
    const windows = editing.item;
    const header = node("div", null, "gp-editor-head");
    header.append(node("h3", t("Restore defaults in bulk")));
    const choices = node("div", null, "gp-bulk-choices"), selected = new Set(windows.map(item => item.id));
    const titleCounts = new Map();
    for (const item of windows) {
      const title = item.title || item.sessionId;
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    }
    const effect = node("p", null, "gp-bulk-effect");
    const apply = button("Restore defaults", () => {
      const targets = windows.filter(item => selected.has(item.id));
      if (targets.length) save(() => restoreDefaults(targets), message => {
        bulkNotice = message; editing = null; savedFocus = "defaults";
      });
    }, "gp-primary");
    function updateSelection() {
      apply.textContent = t("Use defaults for {count} windows", { count: selected.size });
      blockWindowSaves(apply, !selected.size);
      const includesDesktop = windows.some(item => selected.has(item.id) && item.client === "codex-desktop");
      const goal = includesDesktop ? "Desktop " + t(policy.defaults.resumeGoal ? "Restores Goal" : "Does not restore Goal") : "";
      const restricted = windows.some(item => selected.has(item.id) && item.channelRule);
      effect.textContent = [summary(policy.defaults), goal, restricted ? t("Channel rules still apply.") : ""].filter(Boolean).join(" · ");
    }
    for (const item of windows) {
      const label = node("label", null, "gp-choice"), check = node("input");
      check.type = "checkbox"; check.checked = true; check.value = item.id;
      check.onchange = () => { if (check.checked) selected.add(item.id); else selected.delete(item.id); updateSelection(); };
      const title = item.title || item.sessionId;
      label.append(check, node("span", titleCounts.get(title) > 1 ? title + " · " + item.id : title)); choices.append(label);
    }
    updateSelection();
    const actions = node("div", null, "gp-form-actions"); actions.append(apply, button("Cancel", back, "gp-edit"));
    content.append(header, effect);
    if (limitedCatalog) content.append(node("p", t("Recent matches only"), "gp-meta"));
    content.append(choices, actions);
  }
  async function restoreDefaults(targets) {
    // Freeze the exact rows and revisions the user selected. The service accepts 20 per request.
    const counts = { saved: 0, failed: 0, unknown: 0, unsent: 0 };
    for (let start = 0; start < targets.length; start += 20) {
      const batch = targets.slice(start, start + 20);
      const sessionIds = batch.map(item => item.id);
      const expectedRevisions = Object.fromEntries(batch.map(item => [item.id, item.revision]));
      let receipts = [];
      try { receipts = (await setRecoverySessions({ sessionIds, expectedRevisions, settingsSource: "default" }, scope)).results; }
      catch { /* The service may have applied part of this batch. Read back once. */ }
      for (const id of sessionIds) {
        const receipt = receipts?.find(value => value.id === id);
        if (receipt?.ok === true && typeof receipt.enabled === "boolean" && Number.isSafeInteger(receipt.revision)) {
          counts.saved++; results.delete(id);
          const item = batch.find(row => row.id === id);
          Object.assign(item, { enabled: receipt.enabled, revision: receipt.revision }); staleSettings.add(id);
        }
        else {
          if (receipt?.ok === false) { counts.failed++; results.set(id, receipt); }
          else { counts.unknown++; unconfirmedWindows.add(id); results.set(id, { id, ok: false }); }
        }
      }
      if (counts.unknown) { counts.unsent = targets.length - start - batch.length; break; }
    }
    return [t("{count} now use defaults", { count: counts.saved }),
      counts.failed && t("{count} failed", { count: counts.failed }), counts.unknown && t("{count} unconfirmed", { count: counts.unknown }),
      counts.unsent && t("{count} not sent", { count: counts.unsent })].filter(Boolean).join(" · ");
  }
  function renderRules() {
    const actions = node("div", null, "gp-list-toolbar"), add = button("Add rule", () => edit("rule"), "gp-primary");
    add.dataset.guardControl = "rule:new";
    blockWindowSaves(add, !policy.channelsAvailable || policy.channels.every(c => policy.rules.some(r => r.channelKeys.includes(c.key))));
    actions.append(add); content.append(actions);
    if (!policy.channelsAvailable) content.append(node("p", t("Channel catalog unavailable. Refresh to retry."), "gp-meta"));
    for (const rule of policy.rules) {
      const row = node("div", null, "gp-row gp-rule-row"), main = node("div", null, "gp-main"), title = node("h3", null, "gp-title");
      title.append(blockWindowSaves(button(ruleTitle(rule), () => edit("rule", rule), "gp-title-button")));
      main.append(title, node("div", rule.enabled ? [t("At least {interval}", { interval: interval(rule.intervalSeconds) }),
        rule.maxMinutes ? t("Stop after {count} minutes of failures", { count: rule.maxMinutes }) : t("No time limit"),
        rule.disableGoal ? t("Does not restore Goal") : ""].filter(Boolean).join(" · ") : t("Rule disabled"), "gp-meta"));
      const toggle = switchControl(ruleTitle(rule), rule.enabled, enabled => save(() => savePolicy({ expectedRevision: policy.revision,
        rules: policy.rules.map(r => r.id === rule.id ? { ...r, enabled } : r) })));
      blockWindowSaves(toggle.querySelector("input"));
      const change = blockWindowSaves(button("Edit rule", () => edit("rule", rule), "gp-edit"));
      change.dataset.guardControl = "rule:" + rule.id;
      row.append(main, toggle, change); content.append(row);
    }
  }
  function renderFallback() {
    const keys = [...(policy.fallbackChannelKeys ?? [])];
    const catalog = policy.channels.filter(channel => channel.fallbackAvailable);
    const list = node("div", null, "gp-fallback-list");
    const select = node("select"); select.setAttribute("aria-label", t("Add channel"));
    const add = button("Add channel", () => { if (select.value) { keys.push(select.value); paint(); } }, "gp-edit");
    const actions = node("div", null, "gp-form-actions");
    const apply = button("Save", () => save(() => savePolicy({ expectedRevision: policy.revision, fallbackChannelKeys: keys })), "gp-primary");
    const paint = () => {
      list.replaceChildren();
      for (const [index, key] of keys.entries()) {
        const channel = policy.channels.find(channel => channel.key === key);
        const row = node("div", null, "gp-row gp-fallback-row");
        row.append(node("span", String(index + 1), "gp-fallback-order"), node("span", channel?.name ?? t("Unavailable channel"), "gp-main"),
          node("span", key.startsWith("claude:") ? "CC" : "Codex CLI", "gp-channel"));
        for (const [label, delta] of [["Move up", -1], ["Move down", 1]]) {
          const move = button(label, () => { [keys[index], keys[index + delta]] = [keys[index + delta], keys[index]]; paint(); });
          blockWindowSaves(move, index + delta < 0 || index + delta >= keys.length); row.append(move);
        }
        const remove = blockWindowSaves(button("Remove", () => { keys.splice(index, 1); paint(); }));
        row.append(remove); list.append(row);
      }
      select.replaceChildren();
      for (const channel of catalog.filter(channel => !keys.includes(channel.key))) {
        const option = node("option", `${channel.name} · ${channel.agentType === "claude" ? "CC" : "Codex CLI"}`);
        option.value = channel.key; select.append(option);
      }
      blockWindowSaves(select, !select.options.length); blockWindowSaves(add, !select.options.length);
      blockWindowSaves(apply, JSON.stringify(keys) === JSON.stringify(policy.fallbackChannelKeys ?? []));
    };
    actions.append(select, add, apply);
    content.append(list, actions, node("p", t("On a final failure, selected CLI windows switch to the next available channel. Healthy windows stay on their current channel."), "gp-meta"));
    paint();
  }
  function numberField(label, key, value) {
    const wrap = node("div", null, "gp-field"), caption = node("label", t(label)), group = node("div", null, "gp-input-unit"), input = node("input"), unit = node("select");
    input.type = "number"; input.name = key; input.id = "guard-" + key; input.min = "1"; input.step = "1"; input.required = true;
    input.value = String(value); caption.htmlFor = input.id;
    const isInterval = key === "intervalSeconds";
    input.max = isInterval ? "3600" : "120"; unit.name = isInterval ? "intervalUnit" : "deadlineUnit"; unit.id = "guard-" + unit.name;
    unit.setAttribute("aria-label", t(isInterval ? "Interval unit" : "Failure limit unit"));
    for (const [value, label] of isInterval ? [[1,"Seconds"],[60,"Minutes"]] : [["minutes","Minutes"],["unlimited","No time limit"]]) {
      const option = node("option", t(label)); option.value = value; unit.append(option);
    }
    if (isInterval && value >= 60 && value % 60 === 0) { unit.value = "60"; input.value = String(value / 60); input.max = "60"; }
    if (!isInterval) unit.value = value === 0 ? "unlimited" : "minutes";
    function setUnit() {
      if (isInterval) input.max = unit.value === "60" ? "60" : "3600";
      else {
        const unlimited = unit.value === "unlimited"; input.disabled = unlimited || isReadOnly(); input.required = !unlimited;
        group.classList.toggle("gp-no-limit", unlimited); caption.htmlFor = unlimited ? unit.id : input.id;
        if (!unlimited && Number(input.value) < 1) input.value = "30";
      }
    }
    unit.onchange = setUnit; setUnit(); group.append(input,unit); wrap.append(caption,group); return wrap;
  }
  function checkbox(name, label, checked) {
    const wrap = node("label", null, "gp-choice gp-wide"), input = node("input"); input.type = "checkbox"; input.name = name; input.checked = checked;
    wrap.append(input,node("span",t(label))); return wrap;
  }
  function channelPicker(base, item) {
    const picks = node("section", null, "gp-field gp-wide gp-channel-picker"), heading = node("div", null, "gp-channel-heading");
    const choices = [...policy.channels];
    for (const key of base.channelKeys) if (!choices.some(c => c.key === key)) choices.push({ key, name: t("Unavailable channel"), unavailable: true });
    const groups = Object.keys(channelClients).filter(type => choices.some(c => channelClient(c) === type));
    const preferred = client.value.startsWith("codex") ? "codex" : client.value.startsWith("antigravity") ? "antigravity" : client.value;
    let view = base.channelKeys[0]?.split(":")[0] ?? (groups.includes(preferred) ? preferred : groups[0]);
    const nav = node("div", null, "gp-channel-clients"), controls = new Map(), rows = [];
    const search = node("input"), options = node("div", null, "gp-channel-picks");
    search.type = "search"; search.name = "channelSearch"; search.maxLength = 200;
    search.placeholder = t("Search channels"); search.setAttribute("aria-label", t("Search channels"));
    search.onkeydown = event => { if (event.key === "Enter") event.preventDefault(); };
    options.setAttribute("role", "group"); options.setAttribute("aria-label", t("Applies to channels"));
    nav.setAttribute("role", "group"); nav.setAttribute("aria-label", t("Client"));
    const selectView = next => { view = next; search.value = ""; options.scrollTop = 0; paint(); };
    const selected = button("Selected ({count})", () => selectView("selected"), "gp-plain gp-channel-selected");
    selected.dataset.channelView = "selected";
    heading.append(node("span", t("Applies to channels")), selected);
    for (const type of groups) {
      const control = button(channelClients[type], () => selectView(type), "gp-plain");
      control.dataset.channelView = type; controls.set(type, control); nav.append(control);
    }
    for (const channel of choices) {
      const label = node("label", null, "gp-channel-option"), input = node("input"), main = node("span", null, "gp-channel-name");
      const owner = policy.rules.find(r => r.id !== item?.id && r.channelKeys.includes(channel.key));
      Object.assign(input, { type: "checkbox", name: "channelKey", value: channel.key, checked: base.channelKeys.includes(channel.key), disabled: Boolean(owner) });
      main.append(node("span", channel.name));
      const display = channelName(channel);
      if (display !== channel.name || channel.unavailable) main.append(node("span", channel.id ?? channel.key.slice(channel.key.indexOf(":") + 1), "gp-channel-id"));
      const type = node("span", channelClients[channelClient(channel)], "gp-channel-kind");
      label.append(input, main, type);
      if (owner) {
        label.className += " gp-assigned"; label.title = ruleTitle(owner);
        label.append(node("span", t("In another rule"), "gp-channel-assignment"));
      }
      input.onchange = paint; rows.push({ channel, label, input, type }); options.append(label);
    }
    const empty = node("p", null, "gp-channel-empty"); empty.setAttribute("role", "status"); options.append(empty);
    function paint() {
      const term = search.value.trim().toLocaleLowerCase();
      const checked = rows.filter(row => row.input.checked);
      selected.textContent = t("Selected ({count})", { count: checked.length }); selected.setAttribute("aria-pressed", String(view === "selected"));
      for (const [type, control] of controls) {
        const count = checked.filter(row => channelClient(row.channel) === type).length;
        control.replaceChildren(node("span", channelClients[type]));
        if (count) control.append(node("span", String(count), "gp-channel-count"));
        control.setAttribute("aria-pressed", String(view === type));
      }
      let visible = 0;
      for (const row of rows) {
        row.label.hidden = !(view === "selected" ? row.input.checked : channelClient(row.channel) === view)
          || !`${row.channel.name} ${row.channel.id ?? row.channel.key}`.toLocaleLowerCase().includes(term);
        row.type.hidden = view !== "selected"; row.label.dataset.selected = String(row.input.checked);
        if (!row.label.hidden) visible++;
      }
      empty.hidden = visible > 0; empty.textContent = t(view === "selected" && !checked.length ? "No channels selected" : "No matching channels");
    }
    search.oninput = paint;
    picks.append(heading, nav, search, options); paint(); return picks;
  }
  function errorEditor(value, legacy = [], changed, includeQuota = true) {
    const section = node("section", null, "gp-errors"), heading = node("div", null, "gp-error-heading");
    const builtins = node("div", null, "gp-error-builtins"), custom = node("div", null, "gp-error-custom");
    const checks = new Map(), rows = [];
    heading.append(node("h4", t("Retry these errors")), button("Select all", () => select(true)), button("Clear all", () => select(false)));
    for (const [key, title] of builtinErrors.filter(([key]) => key !== "quota" || includeQuota)) {
      const choice = checkbox("retryBuiltin-" + key, title, true), input = choice.querySelector("input");
      input.onchange = changed; checks.set(key, input); builtins.append(choice);
    }
    const customHead = node("div", null, "gp-error-heading"); customHead.append(node("h4", t("Custom errors")));
    const add = button("Add error", () => { append({ text: "", enabled: true }); changed(); }, "gp-edit");
    const updateAdd = () => { add.disabled = locked() || rows.length >= 20; };
    function select(checked) { for (const input of checks.values()) input.checked = checked; changed(); }
    function append(rule) {
      if (rows.length >= 20) return;
      const row = node("div", null, "gp-error-row"), enabled = node("input"), text = node("input");
      enabled.type = "checkbox"; enabled.checked = rule.enabled !== false; enabled.setAttribute("aria-label", t("Enable custom error"));
      text.type = "text"; text.value = rule.text; text.maxLength = 300; text.required = true;
      text.placeholder = t("Paste distinctive error text"); text.setAttribute("aria-label", t("Error text"));
      const entry = { row, enabled, text };
      const remove = button("×", () => { rows.splice(rows.indexOf(entry), 1); row.remove(); updateAdd(); changed(); }, "gp-plain gp-error-remove");
      remove.setAttribute("aria-label", t("Remove error"));
      enabled.onchange = text.oninput = changed;
      row.append(enabled, text, remove); rows.push(entry); custom.append(row); updateAdd();
      return text;
    }
    function set(next, previous = []) {
      for (const [key, input] of checks) input.checked = next?.builtin ? next.builtin.includes(key) : true;
      rows.length = 0; custom.replaceChildren();
      const rules = next?.custom ?? previous.map(text => ({ text, enabled: true }));
      for (const rule of rules) append(rule);
      updateAdd();
    }
    section.append(heading, builtins, customHead, custom, add); set(value, legacy);
    return { element: section, set, value: () => ({ builtin: [...checks].filter(([, input]) => input.checked).map(([key]) => key),
      custom: rows.map(({ enabled, text }) => ({ text: text.value.trim(), enabled: enabled.checked })) }) };
  }
  function renderEditor() {
    const { kind, item } = editing, isWindow = kind === "window", isRule = kind === "rule";
    const base = isWindow ? item.baseSettings : isRule ? item ?? { channelKeys: [], intervalSeconds: 1, maxMinutes: 0, disableGoal: false } : policy.defaults;
    const revision = policy.revision;
    let source = isWindow ? item.settingsSource : null, errors, limitErrors;
    const header = node("div", null, "gp-editor-head"), sourceControl = node("div", null, "gp-source");
    const previous = button("‹", back, "gp-plain gp-back"); previous.setAttribute("aria-label", t("Back"));
    header.append(previous,node("h3",isWindow ? item.title || item.sessionId : t(isRule ? item ? "Edit rule" : "Add rule" : "Default settings")),sourceControl); content.append(header);
    const form = node("form"), grid = node("fieldset", null, "gp-form-grid"), effective = node("div", null, "gp-effective");
    const numberFields = node("div", null, "gp-number-fields gp-wide");
    const fill = settings => {
      numberFields.replaceChildren(numberField(isRule ? "Minimum retry interval" : "Retry interval", "intervalSeconds", settings.intervalSeconds),
        numberField("Continuous failure limit", "maxMinutes", settings.maxMinutes));
      if (!isWindow || item.client === "codex-desktop") numberFields.append(checkbox(isRule ? "disableGoal" : "resumeGoal",
        isRule ? "Prevent automatic Goal restore" : "Automatically restore Goal", isRule ? settings.disableGoal : settings.resumeGoal));
    };
    if (isRule) grid.append(channelPicker(base, item));
    fill(base); grid.append(numberFields);
    const read = () => ({ intervalSeconds:Number(form.elements.intervalSeconds.value) * Number(form.elements.intervalUnit.value),
      maxMinutes:form.elements.deadlineUnit.value === "unlimited" ? 0 : Number(form.elements.maxMinutes.value), resumeGoal:form.elements.resumeGoal?.checked ?? base.resumeGoal ?? false });
    function updateEffective() {
      effective.replaceChildren(); effective.hidden = !isWindow || !item.channelRule;
      if (effective.hidden) return;
      const values = source === "default" ? { ...policy.defaults } : read(), rule = item.channelRule;
      values.intervalSeconds = Math.max(values.intervalSeconds,rule.intervalSeconds);
      values.maxMinutes = values.maxMinutes && rule.maxMinutes ? Math.min(values.maxMinutes,rule.maxMinutes) : values.maxMinutes || rule.maxMinutes;
      values.resumeGoal = values.resumeGoal && !rule.disableGoal;
      effective.append(node("span",t("Effective settings") + " · " + (item.channel?.name ?? t("Channel unconfirmed"))), node("strong",summary(values,item.client === "codex-desktop")));
    }
    function updateSource() {
      if (!isWindow) return;
      sourceControl.replaceChildren(source === "default" ? node("span",t("Using defaults")) : button("Restore defaults",() => {
        source="default"; fill(policy.defaults); errors?.set(policy.defaults.errorRules); updateSource(); updateEffective();
      },"gp-plain gp-restore"));
    }
    updateSource(); form.append(grid,effective);
    if (policy.errorRulesSupported === true) {
      errors = errorEditor(base.errorRules, item?.retryableErrors, () => {
        if (isWindow) { source = "custom"; updateSource(); }
      }, !isWindow || ["claude", "codex-cli"].includes(item.client));
      if (isRule) {
        const choice = checkbox("limitErrors", "Set channel error rules", Boolean(base.errorRules));
        choice.className += " gp-error-limit";
        limitErrors = choice.querySelector("input");
        errors.element.hidden = !limitErrors.checked;
        limitErrors.onchange = () => { errors.element.hidden = !limitErrors.checked; };
        form.append(choice);
      }
      form.append(errors.element);
    }
    if (isWindow && item.client !== "antigravity-app" && (!errors || item.client === "codex-cli")) {
      const extra = node("details",null,"gp-extra"), label = node("summary",t("More settings")); extra.append(label);
      if (item.client === "codex-cli") extra.append(checkbox("restartOnResourceMismatch","Start a fresh Codex CLI chat after resource or encrypted-content errors",item.restartOnResourceMismatch));
      if (!errors) {
        const custom = node("label",null,"gp-field"), textarea = node("textarea"); textarea.name="retryableErrors"; textarea.rows=3; textarea.maxLength=6020; textarea.value=(item.retryableErrors ?? []).join("\n");
        textarea.title=t("Use up to 20 phrases, 300 characters each. Authentication, payment, policy and non-retryable HTTP errors still require your action.");
        custom.append(node("span",t("Custom retryable errors")),textarea); extra.append(custom);
      }
      form.append(extra);
    }
    const actions=node("div",null,"gp-form-actions"), submit=button("Save",()=>form.requestSubmit(),"gp-primary");
    blockWindowSaves(submit);
    actions.append(submit,button("Cancel",back,"gp-edit")); form.append(actions); content.append(form);
    form.oninput = form.onchange = event => {
      if (isWindow && (numberFields.contains(event.target) || errors?.element.contains(event.target))) { source="custom"; updateSource(); }
      updateEffective();
    };
    form.onsubmit = event => {
      event.preventDefault(); if (globalLocked()) return;
      const values = read();
      if (!Number.isSafeInteger(values.intervalSeconds) || values.intervalSeconds<1 || values.intervalSeconds>3600 || !Number.isSafeInteger(values.maxMinutes) || values.maxMinutes<0 || values.maxMinutes>120) return;
      if (errors && (!isRule || limitErrors.checked)) {
        values.errorRules = errors.value();
        if (values.errorRules.custom.some(row => !row.text || /[\x00-\x1f\x7f]/.test(row.text))) {
          status.textContent = t("Enter one error phrase per row."); return;
        }
        const phrases = values.errorRules.custom.map(row => row.text.toLowerCase());
        if (new Set(phrases).size !== phrases.length) { status.textContent = t("This error is already listed."); return; }
      }
      let action;
      if (isRule) {
        const channelKeys=[...form.querySelectorAll('[name="channelKey"]:checked')].map(c=>c.value);
        if (!channelKeys.length) { status.textContent=t("Choose at least one channel."); return; }
        const changed={ id:item?.id ?? crypto.randomUUID(), enabled:item?.enabled ?? true, channelKeys, intervalSeconds:values.intervalSeconds,
          maxMinutes:values.maxMinutes, disableGoal:form.elements.disableGoal.checked,
          ...(values.errorRules ? { errorRules: values.errorRules } : {}) };
        action=()=>savePolicy({ expectedRevision:revision, rules:item ? policy.rules.map(r=>r.id===item.id?changed:r) : [...policy.rules,changed] });
      } else if (!isWindow) action=()=>savePolicy({ expectedRevision:revision, defaults:values });
      else {
        const phrases=(form.elements.retryableErrors?.value ?? "").split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        if (phrases.length>20 || phrases.some(s=>s.length>300)) { status.textContent=t("Use up to 20 phrases, 300 characters each. Authentication, payment, policy and non-retryable HTTP errors still require your action."); return; }
        const fields = { settingsSource:source, ...(source === "default" ? {} : { intervalSeconds:values.intervalSeconds,maxMinutes:values.maxMinutes,
          ...(item.client === "codex-desktop" ? { resumeGoal:values.resumeGoal } : {}), ...(errors ? { errorRules: values.errorRules } : {}) }),
          ...(source === "default" || errors || item.client === "antigravity-app" ? {} : { retryableErrors:phrases }),
          ...(item.client === "codex-cli" ? { restartOnResourceMismatch:form.elements.restartOnResourceMismatch.checked } : {}) };
        action=()=>saveWindow(item,fields);
      }
      save(action,()=>{ editing=null; },isWindow?item:null);
    };
    updateEffective(); if (isReadOnly()) for (const c of form.querySelectorAll("button,input,select,textarea")) c.disabled=true;
  }
  function open({ search = "", client: initialClient = "all", project: initialProject, tab: initialTab = "windows" } = {}) {
    if (dialog?.open) return;
    const origin = document.activeElement;
    scope=initialProject ?? project(); items=[]; policy=null; editing=null; editReturn=null; bulkNotice=""; limitedCatalog=false; windowsLoaded=false; tab=["windows","rules","fallback"].includes(initialTab)?initialTab:"windows"; order=new Map(); results=new Map(); pendingWindows.clear(); unconfirmedWindows.clear(); staleSettings.clear(); submittedQuery=String(search).slice(0,200);
    dialog=node("dialog",null,"form-sheet guard-sheet guard-policy"); dialog.setAttribute("aria-labelledby","recovery-guard-heading");
    const header=node("header",null,"sheet-head"), heading=node("h2",t("Recovery guard")); heading.id="recovery-guard-heading";
    const close=button("×",tryClose,"icon-button"); close.setAttribute("aria-label",t("Close")); close.dataset.guardClose="true"; header.append(heading,close);
    tabs=node("div",null,"gp-tabs");
    for (const [value,label] of [["windows","Windows"],["rules","Channel rules"],["fallback","Auto-switch channels"]]) {
      const b=button(label,()=>{ if (busy) return; tab=value; editing=null; bulkNotice=""; status.textContent=""; render();
        if (tab === "windows" && (!windowsLoaded || staleSettings.size)) void refresh({ reusePolicy: Boolean(policy) });
      }); b.dataset.tab=value; tabs.append(b);
    }
    defaultSettings=button("Default settings",()=>edit("defaults"),"gp-edit gp-defaults");
    defaultSettings.dataset.guardControl="defaults"; defaultSettings.disabled=true;
    navigationActions=node("div",null,"gp-nav-actions"); tabs.append(navigationActions);
    body=node("div",null,"gp-body");
    toolbar=node("form",null,"guard-toolbar gp-toolbar"); query=node("input"); query.type="search"; query.maxLength=200; query.value=submittedQuery;
    query.placeholder=t("Search conversations"); query.setAttribute("aria-label",t("Search conversations")); client=node("select"); client.setAttribute("aria-label",t("Client"));
    for (const [value,label] of [["all",t("All clients")],...Object.entries(clients)]) { const o=node("option",label); o.value=value; client.append(o); }
    client.value=Object.hasOwn(clients,initialClient)?initialClient:"all";
    const reload=()=>{ if (globalLocked()) return; submittedQuery=query.value; items=[]; order=new Map(); for (const id of results.keys()) if (!unconfirmedWindows.has(id)) results.delete(id); bulkNotice=""; render(); return refresh(); };
    const find=button("Refresh",reload,"gp-plain"); toolbar.append(query,client,find); toolbar.onsubmit=e=>{ e.preventDefault(); reload(); }; client.onchange=reload;
    blockWindowSaves(client); blockWindowSaves(find);
    query.oninput=()=>{ const bulk=navigationActions.querySelector('[data-guard-control="bulk"]'); if (bulk) blockWindowSaves(bulk, query.value!==submittedQuery || unconfirmedWindows.size > 0); };
    content=node("div",null,"gp-content"); status=node("p",null,"gp-status"); status.setAttribute("role","status");
    body.append(toolbar,content); dialog.append(header,tabs,body,status);
    dialog.addEventListener("cancel",e=>{ e.preventDefault(); tryClose(); });
    dialog.addEventListener("click", e => { if (isDialogBackdrop(e, dialog)) tryClose(); });
    dialog.addEventListener("close",()=>{ generation++; dialog.remove(); if (origin?.isConnected) origin.focus({ preventScroll:true }); });
    document.body.append(dialog); dialog.showModal(); refresh();
  }
  function tryClose() {
    if (busy || pendingWindows.size > 0) { status.textContent=t("Finish the current save before closing."); return; }
    if (editing) back(); else dialog.close();
  }
  return { open, refresh };
}
