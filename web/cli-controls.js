import { request, setCliChannel, createTerminal, openTerminal, closeTerminal, configureTerminal, configureTerminalNativeContact, manageTerminalSession, pickDirectory, linkTerminalDesktop, queueTerminalDesktop, readTerminalDiagnostics, readTerminalModels, setRecoverySessions } from "/client.js";
import { createDiagnosticRecords, createHandoffCheck } from "/channel-diagnostics.js";
import { completeKeys, insertKey, isArchived, latest, mergeVisibleOrder, moveKey, sortEntries, sortMode } from "/panel-order.js";
import { attachReorderDrag } from "/panel-drag.js";
import { createSessionHistory, showSessionDeleteDialog } from "/session-history.js";
import { terminalActivityState, terminalNeedsAttention } from "/terminal-status.js";
import { openSheet } from "/sheets.js";
import { createWindowDetail } from "/window-detail.js";
import { createStartupOptions } from "/startup-options.js";
import { terminalPending } from "/terminal-pending.js";
import { recoveryFailureSummary, recoveryMessages } from "/recovery-guard.js";
import { renderIcons } from "/icon-render.js";

const $ = (selector) => document.querySelector(selector);
const node = (tag, className, text) => {
  const value = document.createElement(tag);
  if (className) value.className = className;
  if (text != null) value.textContent = text;
  return value;
};
const refreshTimers = new WeakMap();
const efforts = { claude: ["low", "medium", "high", "xhigh", "max", "ultracode"], codex: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"], antigravity: ["low", "medium", "high", "xhigh", "max"] };
const modes = ["manual", "default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"];
const diagnosticsClient = type => ["codex", "claude", "antigravity"].includes(type);
const googleAccountId = "agy:google-account";
const changesAccount = (from, to) => Boolean(from && to && from !== to && (from === googleAccountId || to === googleAccountId));
const diagnosticsAvailable = (type, channelId) => diagnosticsClient(type) && channelId !== googleAccountId && !channelId?.startsWith("magpie:");
const sharedChoice = "@shared-fallback";
const channelSelection = value => value === sharedChoice ? { channelMode: "shared-fallback" } : { channelId: value, channelMode: "fixed" };
const savedSelection = record => record.channelMode === "shared-fallback" ? sharedChoice : record.selectedChannelId;
function creationPermissions(fields) {
  if (fields.agentType.value === "claude") return { permissionMode: fields.permissionMode.value || null };
  if (fields.agentType.value === "antigravity") return { fullAccess: fields.fullAccess.checked };
  const sandbox = fields.sandbox.value;
  return { sandbox, approvalPolicy: sandbox === "workspace-write" ? "on-request" : "never" };
}
function preferenceOptions(select, choices, selected, t) {
  const values = ["", ...choices, ...(selected && !choices.includes(selected) ? [selected] : [])];
  if (select.dataset.choices !== values.join("|")) {
    select.replaceChildren(...values.map(value => {
      const option = node("option", "", value === "ultracode" ? t("ultracode (dynamic workflow)") : value || t("Native default")); option.value = value;
      if (!value) option.dataset.i18n = "Native default";
      if (value === "ultracode") option.dataset.i18n = "ultracode (dynamic workflow)";
      return option;
    }));
    select.dataset.choices = values.join("|");
  }
  select.value = selected || "";
}
export async function refreshWithFeedback(button, t, action) {
  if (button.getAttribute("aria-busy") === "true") return;
  const status = document.getElementById(button.getAttribute("aria-describedby"));
  clearTimeout(refreshTimers.get(button));
  const show = (message, failed = false) => {
    status.hidden = false;
    status.dataset.i18n = message;
    status.textContent = t(message);
    status.classList.toggle("form-error", failed);
  };
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  show("Refreshing...");
  try {
    const success = await action() !== false;
    show(success ? "Refreshed" : "Refresh failed. Try again.", !success);
  } catch {
    show("Refresh failed. Try again.", true);
  } finally {
    button.disabled = false;
    button.setAttribute("aria-busy", "false");
    refreshTimers.set(button, setTimeout(() => { status.hidden = true; }, 4000));
  }
}
const confirmedRefusals = new Set([
  "window_exit_busy", "window_exit_changed", "window_exit_unsupported", "window_exit_not_found",
  "revision_conflict", "request_conflict", "invalid_request",
  "window_group_unavailable",
  "shared_fallback_unavailable", "shared_fallback_requires_runner",
  "invalid_channel_request", "channel_not_found", "channel_revision_conflict", "channel_request_conflict",
  "invalid_terminal_request", "invalid_workspace", "terminal_not_found", "terminal_revision_conflict",
  "terminal_request_conflict", "terminal_running", "terminal_host_missing", "hot_switch_unavailable", "hot_compaction_unavailable", "compaction_override_active", "magpie_restart_required", "magpie_route_unsupported", "invalid_cli_configuration", "unsupported_approval_policy",
  "invalid_session", "session_unavailable", "session_conflict",
  "delete_confirmation_required", "codex_history_unavailable", "window_in_use", "window_has_session",
  "invalid_desktop_link", "desktop_thread_not_found", "desktop_history_unavailable",
  "desktop_not_linked", "codex_queue_unavailable", "terminal_not_ready",
  "terminal_task_resume_changed", "codex_session_recovery_changed", "codex_claim_unconfirmed",
  // A native-contact refusal, including an unconfirmed earlier attempt, replays the same
  // answer for the same request. Only a refreshed state and a new request can continue.
  "native_contact_unsupported", "native_contact_identity_conflict", "native_contact_version_conflict", "native_contact_path_conflict",
  "native_contact_directory_not_empty", "native_contact_link_conflict", "native_contact_unavailable",
  "native_contact_operation_failed", "native_contact_operation_unconfirmed",
]);
const localRefusals = new Set([
  "Dashboard is read only", "Refresh the dashboard before using local controls.", "JSON request required",
  "Request too large", "Invalid JSON", "Invalid local control request",
]);
const uncertainResponse = () => {
  const error = new Error("The response did not confirm the original request.");
  error.unconfirmed = true;
  return error;
};
const terminalKey = (terminal) => `${terminal.project}/${terminal.id}`;
// Presentation key for the panel state, namespaced by project like the work rows.
const panelKey = (terminal) => `terminal:${terminal.project}:${terminal.id}`;
// A shared Claude conversation keeps the native archive; every other window can
// only be hidden here, which never touches a conversation file. An active or
// unconfirmed writer keeps the native path and disables the action instead of
// quietly switching to a different one.
const usesNativeArchive = (terminal) =>
  ["claude", "codex"].includes(terminal.agentType) && ["saved", "shared", "archived"].includes(terminal.session?.state);
function requireTerminalResult(result, id, project) {
  if (!result?.terminal || typeof result.terminal.id !== "string" || !result.terminal.id ||
    typeof result.terminal.project !== "string" || !result.terminal.project || (project && result.terminal.project !== project) ||
    (id && result.terminal.id !== id) || !Number.isSafeInteger(result.terminal.revision) || result.terminal.revision < 1 ||
    !["created", "launched", "focused", "attention_required", "configured", "window_group_configured", "channel_reload_requested", "compaction_change_requested", "launch_requested", "focus_requested", "session_archived", "session_restored", "session_deleted", "window_removed", "desktop_linked", "desktop_selected", "desktop_removed", "desktop_queued", "desktop_queue_unconfirmed", "native_contact_enabled", "native_contact_disabled"].includes(result.action))
    throw uncertainResponse();
}

export function desktopContextSources(terminal) {
  const sources = new Map((terminal.desktopSources ?? []).map(source => [source.threadId, source]));
  if (terminal.desktopSource) sources.set(terminal.desktopSource.threadId, terminal.desktopSource);
  return [...sources.values()];
}

export function desktopTakeoverInstruction(source, t) {
  return [t("Read the linked Desktop context, then continue only the work assigned to this CLI."), source.link,
    `cli_link_read_desktop_context(${JSON.stringify({ threadId: source.threadId })})`,
    t("If that tool is not loaded, run this PowerShell command:"), source.readCommand,
    t("Use nextCursor for older context. Keep this CLI identity and check CLI Link tasks and handoff before editing.")].join("\n");
}

export function chooseCreationChannel(catalog, type, chosen) {
  // A manual choice belongs to this form, not the saved Bridge worker default.
  return chosen ?? catalog?.channels?.find(channel => channel.agentType === type && channel.isCurrent)?.id
    ?? catalog?.selections?.[type] ?? "";
}

export function sessionRecoveryMessage(terminal) {
  const state = terminal.sessionRecovery?.state;
  if (state === "failed") return "Fresh-session recovery failed; inspect the original history and current window.";
  if (state === "continued") return "Continued in a fresh CLI session with the original progress and bindings.";
  if (state === "ready") return "Fresh CLI session ready; waiting for progress pickup.";
  if (["requested", "stopping", "starting"].includes(state)) return "Preparing a fresh CLI session; existing progress is retained.";
  return recoveryMessages[terminal.recovery?.code] || "";
}

export function startupFailureMessage(terminal) {
  if (terminal.status !== "error" || ["running", "starting"].includes(terminal.observation?.state)) return "";
  if (terminal.startupFailure === "terminal_task_resume_changed")
    return "This window's running task changed or could not be confirmed. Refresh before reopening it.";
  if (terminal.startupFailure === "unsupported_approval_policy")
    return "Choose on-request or never in window settings; current Codex CLI no longer accepts untrusted or on-failure.";
  if (terminal.startupFailure === "invalid_cli_configuration")
    return "The window's startup settings could not be prepared. Check its CLI version and isolated configuration, or choose native approvals, then reopen.";
  if (terminal.startupFailure === "diagnostics_start_failed")
    return "The window's diagnostic proxy could not start. Check Channel diagnostics, or disable recording in next launch settings and reopen.";
  if (terminal.startupFailure === "terminal_host_missing")
    return "Windows Terminal could not be started. Check its installation, then reopen this window.";
  if (terminal.startupFailure !== "executable_missing") return "";
  if (terminal.agentType === "claude")
    return "Claude Code CLI was not found. Install Claude Code, or set KELIVO_BRIDGE_CLAUDE_BIN to the full path of its native executable, then reopen this window.";
  if (terminal.agentType === "codex")
    return "Codex CLI was not found. Install Codex CLI, or set KELIVO_BRIDGE_CODEX_BIN to the full path of its native executable, then reopen this window.";
  if (terminal.agentType === "antigravity")
    return "Antigravity CLI was not found. Install Antigravity CLI, or set the user environment variable CLI_LINK_AGY_BIN to the full path of agy.exe, then reopen this window.";
  return "";
}

// Native contact shares only one Claude window's native sessions folder. The projection is
// the only evidence: a missing field is not "off", and an action needs a known state and the
// exact stopped window, run and folder version the server reported.
const nativeContactVersion = /^[0-9a-f]{64}$/;
const nativeIdentity = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const nativeContactOffers = { disabled: [true], enabled: [false], legacy_link: [true, false], unconfirmed: [true, false], blocked: [], unavailable: [] };
export const nativeContactMessages = {
  native_contact_unsupported: "Native contact is available only for registered Claude Code windows, not background workers.",
  native_contact_identity_conflict: "The window's native session or run changed. Refresh before changing native contact.",
  native_contact_version_conflict: "The native contact directory or configured target changed. Refresh before trying again.",
  native_contact_path_conflict: "Native contact paths overlap or leave this window's private home. Existing paths were preserved.",
  native_contact_directory_not_empty: "This window has a nonempty sessions directory. Existing content was preserved; no migration was attempted.",
  native_contact_link_conflict: "This window's sessions link does not match its verified configured target. The link was preserved.",
  native_contact_unavailable: "Native contact directories or CC Switch settings are unavailable. Existing paths were preserved.",
  native_contact_operation_failed: "The native contact directory action failed. No successful configuration was recorded.",
  native_contact_operation_unconfirmed: "The native contact action was not confirmed. Refresh its state; the same request will not repeat file actions.",
};
const nativeContactSummaries = { disabled: "Native contact: Off", enabled: "Native contact: On", legacy_link: "Native contact: Existing link kept",
  unconfirmed: "Native contact: Result unknown", blocked: "Native contact: Needs attention", unavailable: "Native contact: Unavailable" };

export function nativeContactInput(terminal, enabled) {
  const contact = terminal?.nativeContact;
  if (terminal?.agentType !== "claude" || terminal.kind === "background" || !contact || contact.canConfigure !== true
    || !Object.hasOwn(nativeContactOffers, contact.state) || !nativeContactOffers[contact.state].length
    || !["idle", "exited"].includes(terminal.observation?.state) || terminal.session?.state === "archived"
    || typeof contact.version !== "string" || !nativeContactVersion.test(contact.version)
    || !Number.isSafeInteger(terminal.revision) || terminal.revision < 1) return null;
  const sessionId = terminal.nativeSessionId ?? null, runId = terminal.runId ?? null;
  if ([sessionId, runId].some(value => value !== null && (typeof value !== "string" || !nativeIdentity.test(value)))) return null;
  return { project: terminal.project, expectedRevision: terminal.revision, expectedNativeSessionId: sessionId,
    expectedRunId: runId, expectedNativeContactVersion: contact.version, enabled: enabled === true };
}

export function nativeContactView(terminal) {
  const contact = terminal?.nativeContact;
  const state = contact && typeof contact === "object" ? contact.state : null;
  if (terminal?.agentType !== "claude" || terminal.kind === "background" || !Object.hasOwn(nativeContactOffers, state ?? ""))
    return { hidden: true, state: null, summary: "", detail: "", offers: [], ready: false, reason: "" };
  const ready = Boolean(nativeContactInput(terminal, false));
  const offers = nativeContactOffers[state];
  const detail = state === "legacy_link" ? "This window already links its native sessions folder from an earlier setup. CLI Link keeps that link as it is."
    // The file action may have finished before its result was lost, so this names no outcome.
    : state === "unconfirmed" ? "The result of the last change is unconfirmed. Refresh and check the current state before deciding whether to confirm."
    : ["blocked", "unavailable"].includes(state) ? nativeContactMessages[contact.code] || "Native contact cannot be changed right now."
    : "";
  const reason = !offers.length || ready ? ""
    : terminal.session?.state === "archived" ? "Restore this conversation before changing native contact."
    : !["idle", "exited"].includes(terminal.observation?.state) ? "Wait for this CLI window to exit before changing native contact."
    : "Refresh this window's state before changing native contact.";
  return { hidden: false, state, summary: nativeContactSummaries[state], detail, offers, ready, reason };
}

// Failed selection of the same running group is a focus issue, including old runs
// without a native marker. It must never be described as a launch failure.
export const nativeTabFocusNotice = "CLI Link cannot verify exact focus for this CLI tab. Select its tab in Windows Terminal yourself; the current run is not restarted or closed.";
export function nativeTabFocusUnavailable(result, clickedRunId) {
  const terminal = result?.terminal;
  return result?.action === "attention_required" && terminal?.nativeWindow?.mode === "desktop_tabs"
    && ["running", "starting"].includes(terminal.observation?.state)
    && typeof clickedRunId === "string" && Boolean(clickedRunId) && terminal.runId === clickedRunId;
}

export const nativeWindowFocusNotice = "CLI Link could not bring this terminal window to front. Select it in Windows Terminal.";
export function nativeWindowFocusUnavailable(result, clickedRunId) {
  const terminal = result?.terminal;
  return result?.action === "attention_required" && terminal?.nativeWindow?.mode === "independent"
    && ["running", "starting"].includes(terminal.observation?.state)
    && typeof clickedRunId === "string" && Boolean(clickedRunId) && terminal.runId === clickedRunId;
}

export function windowExitMessage(exit) {
  if (exit.delivery === "not_sent") {
    if (exit.code === "quit_input_changed") return "Keyboard or mouse activity detected. Exit was not sent. Use /quit in the original tab if needed.";
    if (exit.code === "focus_target_changed") return "Exit was not sent. Check that the original window and tab are still open.";
    if (exit.code === "window_exit_recheck_failed") return "Exit was not sent. Check the latest turn and queue in the original CLI.";
    if (exit.code === "process_identity_unconfirmed") return "Exit was not sent. Refresh to verify the running CLI.";
    if (["native_tab_focus_unavailable", "focus_unavailable", "quit_not_sent"].includes(exit.code))
      return "Exit was not sent. Check the original tab in Windows Terminal and use /quit there.";
    return "Exit was not sent. Check the original CLI.";
  }
  return exit.cli === "exited_normally" && exit.tab === "closed" ? "CLI exited normally. Tab closed."
    : exit.cli === "exited_normally" && exit.tab === "retained" ? "CLI exited normally. The tab remains open."
    : exit.cli === "exited_normally" ? "CLI exited normally. Tab closure is unconfirmed."
    : exit.cli === "exited" ? "CLI stopped without a normal exit receipt."
    : "Exit is unconfirmed. Check the original CLI.";
}

export function createCliControls({ t, isReadOnly, panel, openWork, openRecovery, openSharedFallback, rail = null, onTerminals = () => {},
  describeWindow = () => null, windowGroups = () => [], formatTime = value => value ? new Date(value).toLocaleString() : "", initialClient = "all",
  onHistory = null, onBatchDone = null, onVisibleWindows = () => {}, onSessionsChanged = () => {} }) {
  let catalog = null;
  let loadingChannels = null;
  let lastChannelRefresh = 0;
  let visible = false;
  let connectionSequence = 0;
  let dragKey = null;
  let query = "";
  let statusFilter = "all";
  // The topbar client. The first list read already asks for this client only.
  let clientFilter = ["claude", "codex", "antigravity", "antigravity-app", "desktop", "gemini-web"].includes(initialClient) ? initialClient : "all";
  let selectedCard = null;
  let handoffCheck;
  let selectedTab = "overview";
  let returnFocus = null;
  let restoreSheetFocus = true;
  let nextCardId = 0;
  const defaults = new Map();
  const cards = new Map();
  // Batch selection: on, the chosen rows (key -> locked action), and the last
  // run's per-row results.
  const batch = { on: false, running: false, selected: new Map(), results: [], summary: null, progress: null };
  const creation = { pendingKey: "create" };
  let pendingStore = null;
  const creationChannels = new Map();
  let directoryScope = null;
  const directoryKey = scope => `cli-link.last-create-directory.${scope}`;
  const directorySelection = { controller: null, message: null };
  let creationVersion = 0;
  let creationRecoveryEnabled = true;
  let creationReceiveEnabled = true;
  const createForm = $("#terminal-create-form");
  const sharedSettings = node("button", "text-action", t("Auto-switch settings")); sharedSettings.type = "button";
  sharedSettings.onclick = () => openSharedFallback?.();
  $("#terminal-create-channel-heading").append(sharedSettings);
  const creationStartup = createStartupOptions(t, { compact: true, defaultWithFullAccess: true });
  $("#terminal-startup-options").append(creationStartup.root);
  const terminalList = $("#terminal-cards");
  const railElement = rail;
  let projectFilter = "";
  const statusFilters = [["all", "All"], ["running", "Running"], ["attention", "Needs attention"], ["exited", "Exited"], ["archived", "Archived"]];
  const clientFilters = [["all", "All clients"], ["claude", "Claude Code"], ["codex", "Codex CLI"], ["antigravity", "agy CLI"], ["background", "Background"]];
  const filterControls = [];
  const fleet = node("div", "terminal-fleet");
  fleet.id = "terminal-fleet";
  const filterbar = node("div", "terminal-filterbar");
  filterbar.id = "terminal-filters";
  // The topbar client switch and these status buttons are the visible filters.
  filterbar.hidden = true;
  terminalList.before(fleet, filterbar);
  terminalList.setAttribute("role", "list");
  const detailShell = createWindowDetail({ id: "terminal-detail", t,
    tabs: [["overview", "Window status"], ["settings", "Settings"], ["desktop", "Linked Desktop chats"], ["sessions", "Conversations"], ["diagnostics", "Diagnostics"]],
    onSelect: key => selectSheetTab(key), onClose: () => closeDetails() });
  const { dialog: sheet, close: sheetClose, body: sheetBody, controls: tabControls } = detailShell;
  const sheetOpen = node("button", "text-action terminal-sheet-open");
  sheetOpen.type = "button";
  sheetOpen.addEventListener("click", () => selectedCard?.button.click());
  detailShell.actions.append(sheetOpen);
  sheet.addEventListener("close", () => {
    if (sheet.open) return;
    if (sheet.dataset.detailReplacing === "true") restoreSheetFocus = false;
    const closing = selectedCard;
    handoffCheck?.show(null);
    selectedCard?.history?.release();
    selectedCard = null;
    sheetBody.replaceChildren();
    // Selection keeps an archived row visible while its result is open.
    // Closing the details releases that exception before restoring focus.
    applyFilters();
    // A window hidden while its details were open, as deleting its own
    // conversation does, hands focus to the neighbouring row instead.
    if (restoreSheetFocus && returnFocus?.isConnected && !returnFocus.closest("[hidden]")) returnFocus.focus({ preventScroll: true });
    else if (restoreSheetFocus && closing?.node.hidden && closing.node.contains(returnFocus)) focusNeighbour(closing);
    returnFocus = null;
    restoreSheetFocus = true;
  });
  const makeFilter = (container, kind, key, label, className = "terminal-filter-button") => {
    const button = node("button", className);
    button.type = "button";
    button.dataset[kind] = key;
    const caption = node("span", "terminal-filter-label");
    const count = node("span", "terminal-filter-count");
    button.append(caption, count);
    button.addEventListener("click", () => {
      if (kind === "status") statusFilter = className === "terminal-fleet-stat" && statusFilter === key ? "all" : key;
      else clientFilter = key;
      applyFilters();
    });
    container.append(button);
    filterControls.push({ button, caption, count, kind, key, label });
  };
  for (const [key, label] of [["all", "All"], ...statusFilters.slice(1, 4)]) makeFilter(fleet, "status", key, label, "terminal-fleet-stat");
  const buildFilters = (container, choices, kind, label) => {
    const group = node("div", "terminal-filter-group");
    group.setAttribute("role", "group");
    group.dataset.filterGroup = kind;
    const title = node("p", "terminal-filter-heading");
    title.dataset.i18n = label;
    group.append(title);
    for (const [key, name] of choices) makeFilter(group, kind, key, name);
    container.append(group);
  };
  buildFilters(filterbar, statusFilters, "status", "Status");
  buildFilters(filterbar, clientFilters, "client", "Client");
  if (railElement) {
    buildFilters(railElement, statusFilters, "status", "Status");
    buildFilters(railElement, clientFilters, "client", "Client");
  }
  const feedback = (element, message, failed = false) => {
    element.hidden = !message;
    element.textContent = message ? t(message) : "";
    element.classList.toggle("form-error", failed);
  };
  const compatible = (type) => (catalog?.channels || []).filter((channel) => channel.agentType === type);
  const automaticChannel = channel => ["shared-fallback", "ccs-routing"].includes(channel.source);
  const windowChannels = type => {
    const channels = compatible(type);
    return [...(["codex", "claude"].includes(type) ? [{ id: sharedChoice, source: "shared-fallback",
      agentType: type, name: t("Auto-switch channels"), available: (catalog?.fallbackChannelKeys ?? []).some(key => key.startsWith(type + ":")) }] : []),
      ...channels.filter(automaticChannel), ...channels.filter(channel => !automaticChannel(channel))];
  };
  const channelName = (channel) => channel.source === "shared-fallback" ? t(channel.available === false ? "Auto-switch channels · Set up" : "Auto-switch channels") : channel.source === "ccs-routing"
    ? t(channel.available === false ? "Follow CCS routing · Not enabled" : "Follow CCS routing · Enabled")
    : channel.id === googleAccountId ? t("Google account") : [channel.name, channel.host].filter(Boolean).join(" · ");
  // Cards the user has not hidden, in the order the panel state asks for. Only
  // the backend lastUsedAt and the presentation timestamp move a card; polling
  // and heartbeats never do.
  const orderedCards = (values = [...cards.values()]) =>
    sortEntries(values, {
      state: panel.state,
      scope: "terminals",
      keyOf: (card) => panelKey(card.record),
      activityOf: (card) => card.record.lastUsedAt || null,
    });
  const visibleCards = () => orderedCards().filter((card) => !card.node.hidden);
  const hiddenCard = (item) =>
    (usesNativeArchive(item) ? item.session?.state === "archived" : isArchived(panel.state, "terminals", panelKey(item)));
  // Keep the removal button reachable even when the native conversation is gone.
  const isGone = item => item?.observation?.state === "exited" && item.session?.state === "missing"
    && !item.canRemoveWindow && !item.canRemoveDeletedWindow;
  const pendingCard = card => [card.open, card.quit, card.configure, card.windowGroup, card.contactAction, card.sessionAction, card.historyAction, card.desktopAction, card.takeover].some(action => action.request);
  const clientOf = item => item.kind === "background" ? "background" : item.agentType;
  // Each CLI reads only its most recently used windows, so a slow client never
  // holds back another and older windows are read only when asked for. The
  // overall top N is always inside the union of each client's top N. A portion
  // keeps its last confirmed list visible while its own response is refreshed.
  // Only a first read needs a loading line. Background workers belong to their CLI.
  const RECENT_LIMIT = 20, MORE_STEP = 50, FRESH_MS = 30000;
  const CLI_CLIENTS = ["claude", "codex", "antigravity"];
  const CLIENT_NAMES = { claude: "Claude Code", codex: "Codex CLI", antigravity: "agy CLI", desktop: "Codex Desktop" };
  const portions = Object.fromEntries(CLI_CLIENTS.map(key => [key, {
    records: [], loadedAt: 0, limit: RECENT_LIMIT, hasMore: false, failed: null, blocking: false, sequence: 0, request: null, requestLimit: 0,
  }]));
  // Keep task links and cross-client approvals current without opening native
  // histories, preferences or detail forms for clients the user has not opened.
  let activityRecords = null, activityRequest = null, activityFailed = false;
  const knownCards = () => [...cards.values(), ...CLI_CLIENTS.flatMap(key => portions[key].records
    .filter(record => !cards.has(terminalKey(record))).map(record => ({ record, portion: key })))];
  // How many matching rows the list shows; "Show more" raises it for this scope.
  let shownLimit = RECENT_LIMIT;
  // Rows the page supplies (Codex Desktop chats), merged into the same order.
  // Until the page has read them, the Desktop scope is still reading.
  let externalRows = [];
  let externalReady = false;
  let listState = { shown: 0, matched: 0, gone: 0 };
  const scopeClients = () => CLI_CLIENTS.includes(clientFilter) ? [clientFilter] : ["desktop", "antigravity-app", "gemini-web"].includes(clientFilter) ? [] : CLI_CLIENTS;
  const portionReady = key => portions[key]?.loadedAt > 0;
  const portionBusy = () => CLI_CLIENTS.some(key => portions[key].request);
  // Clients whose latest read succeeded. Only their windows feed links,
  // approvals and work placement; a failed client's old list stays on screen,
  // labelled with when it was read, but proves nothing.
  const currentClients = () => CLI_CLIENTS.filter(key => portions[key].loadedAt > 0 && !portions[key].failed && !portions[key].blocking);
  const inScope = item => clientFilter === "all" || (clientFilter === "background" ? item.kind === "background" : item.agentType === clientFilter);
  const desktopInScope = () => clientFilter === "all" || clientFilter === "desktop";
  const showArchived = () => statusFilter === "archived" || $("#terminal-show-archived").checked;
  const matchesStatus = (item, value) => {
    if (value === "archived") return hiddenCard(item);
    if (value === "running") return item.observation?.state === "running";
    if (value === "attention") return terminalNeedsAttention(item) || Boolean(describeWindow(item)?.attention);
    if (value === "exited") return ["idle", "exited"].includes(item.observation?.state);
    return true;
  };
  const matchesNeedle = values => {
    const needle = query.trim().toLowerCase();
    return !needle || values.filter(Boolean).join(" ").toLowerCase().includes(needle);
  };
  function matchesFilters(item, portion = cards.get(terminalKey(item))?.portion) {
    // Previously confirmed rows stay usable while their current state is read.
    if (!inScope(item) || isGone(item) || !portionReady(portion || item.agentType)) return false;
    if (statusFilter === "archived" ? !hiddenCard(item) : hiddenCard(item) && !showArchived()) return false;
    if (!matchesStatus(item, statusFilter)) return false;
    if (projectFilter && item.project !== projectFilter) return false;
    return matchesNeedle([item.title, item.project, item.cwd, item.agentId, item.id, item.nativeSessionId, item.channel?.name,
      item.recordedChannel?.name, item.reportedModel, item.recordedModel, item.taskTitle, item.desktopSource?.title,
      ...(item.relatedWork || []).map(work => work.title)]);
  }
  function matchesExternal(row) {
    if (!desktopInScope() || !externalReady) return false;
    if (statusFilter === "archived" ? !row.archived : row.archived && !showArchived()) return false;
    // A Desktop chat never exits, so Exited lists none.
    if (statusFilter === "running" && row.status !== "running" || statusFilter === "attention" && row.status !== "attention"
      || statusFilter === "exited") return false;
    if (projectFilter && !(row.projects ?? [row.project]).includes(projectFilter)) return false;
    return matchesNeedle([row.text]);
  }
  // CLI windows and Desktop chats in one order by real use. Desktop keys never
  // enter the panel store, so a manual order lists them after ordered windows.
  function displayOrder() {
    const entries = [
      ...[...cards.values()].map(card => ({ card, key: panelKey(card.record), node: card.node, usedAt: card.record.lastUsedAt || null })),
      ...externalRows.map(row => ({ row, key: row.key, node: row.node, usedAt: row.usedAt || null })),
    ];
    return sortEntries(entries, { state: panel.state, scope: "terminals", keyOf: entry => entry.key, activityOf: entry => entry.usedAt });
  }
  // The first shownLimit matching rows in order; a search shows every loaded
  // match. A row with a request in flight stays in its scope so its result is
  // never lost.
  let filtersQueued = false;
  function scheduleFilters() {
    if (filtersQueued) return;
    filtersQueued = true;
    queueMicrotask(() => { filtersQueued = false; applyFilters(); });
  }
  function applyFilters() {
    filtersQueued = false;
    let mounted = syncScopeCards();
    const searching = Boolean(query.trim());
    let shown = 0, matched = 0, gone = 0;
    for (const entry of displayOrder()) {
      const item = entry.card?.record;
      if (item && isGone(item) && inScope(item) && (!projectFilter || item.project === projectFilter)) gone += 1;
      const match = item ? matchesFilters(item, entry.card.portion) : matchesExternal(entry.row);
      const kept = item ? (pendingCard(entry.card) || entry.card === selectedCard && !isGone(item)) && inScope(item)
        : entry.row.pending === true && desktopInScope();
      const show = match && (searching || matched < shownLimit) || kept;
      if (match) matched += 1;
      if (show) shown += 1;
      if (entry.row) {
        if (show) {
          mounted ||= !entry.row.node || entry.row.node.parentElement !== $("#terminal-cards");
          mountExternalRow(entry.row);
          entry.node = entry.row.node;
        } else if (entry.row.node) {
          entry.row.node.hidden = true;
          entry.row.node.remove();
        }
      }
      if (entry.node) entry.node.hidden = !show;
    }
    listState = { shown, matched, gone };
    if (mounted) applyOrder();
    paintSelection();
    paintWindowCounts();
    onVisibleWindows();
    return mounted;
  }
  function selectSheetTab(key) {
    if (!selectedCard || tabControls.get(key)?.hidden) return;
    if (key !== "sessions") selectedCard.history?.release();
    selectedTab = key;
    if (key === "settings") selectedCard.edit.open = true;
    if (key === "diagnostics") selectedCard.diagnostics.refresh();
    if (key === "desktop") selectedCard.desktop.open = true;
    if (key === "sessions") {
      selectedCard.sessionManager.open = true;
    }
    paintSheet();
    sheetBody.scrollTop = 0;
  }
  function paintSheet() {
    if (!selectedCard) return;
    const card = selectedCard;
    sheet.dataset.agentId = card.record.agentId; sheet.dataset.project = card.record.project;
    paintOverview(card);
    if (card.record.kind === "background" || selectedTab === "diagnostics" && !diagnosticsClient(card.record.agentType)) selectedTab = "overview";
    card.diagnostics.translate();
    if (selectedTab === "diagnostics" && card.record.agentType === "codex") {
      handoffCheck ??= createHandoffCheck({ t, isReadOnly, refresh: () => loadTerminals() });
      if (handoffCheck.element.parentElement !== card.sections.diagnostics) card.sections.diagnostics.prepend(handoffCheck.element);
      handoffCheck.show(card.record);
    } else handoffCheck?.show(null);
    sheetOpen.textContent = card.button.textContent;
    sheetOpen.hidden = card.button.hidden || selectedTab === "overview";
    sheetOpen.disabled = card.button.disabled;
    sheetOpen.title = card.button.title;
    detailShell.render({ heading: card.record.title, selected: selectedTab, sections: card.sections,
      incidentScope: card.record.kind === "background" ? undefined : { client: card.record.agentType === "codex" ? "codex-cli"
        : card.record.agentType === "claude" ? "claude" : "antigravity-cli", windowId: card.record.id },
      hidden: [...tabControls.keys()].filter(key => card.record.kind === "background" && key !== "overview" || key === "diagnostics" && !diagnosticsClient(card.record.agentType)) });
    card.guardSettings.hidden = !openRecovery || card.record.kind === "background";
    card.guardSettings.disabled = !card.record.nativeSessionId;
    card.guardSettings.textContent = t("Guard settings");
  }
  function openDetails(card, source = card.hit, tab = detailShell.pinned ? selectedTab : "overview") {
    if (selectedCard !== card) selectedCard?.history?.release();
    selectedCard = card;
    selectedTab = tab;
    restoreSheetFocus = true;
    returnFocus = source;
    detailShell.selectRow(card);
    sheetBody.replaceChildren(card.detail);
    paintSheet();
    selectSheetTab(tab);
    detailShell.open();
  }
  function closeDetails(restoreFocus = true) {
    if (!sheet.open) return;
    restoreSheetFocus = restoreFocus;
    sheet.close();
  }
  function terminalOrderKeys(visibleOrder) {
    const byId = new Map((activityRecords ?? []).map(record => [terminalKey(record), { record }]));
    for (const card of knownCards()) byId.set(terminalKey(card.record), card);
    const all = completeKeys(orderedCards([...byId.values()]).map((card) => panelKey(card.record)), panel.state.terminals.order);
    return mergeVisibleOrder(all, visibleOrder);
  }
  async function saveTerminalOrder(key, visibleOrder) {
    if (panel.isBusy("terminals")) return;
    if (!(await panel.order("terminals", terminalOrderKeys(visibleOrder))))
      feedback($("#terminal-panel-feedback"), "Unable to save the order. The saved state was reloaded.", true);
    else feedback($("#terminal-panel-feedback"), "");
    cards.get(key)?.handle.focus({ preventScroll: true });
  }
  function moveCard(card, delta) {
    const keys = visibleCards().map((entry) => panelKey(entry.record));
    const key = panelKey(card.record);
    const index = keys.indexOf(key);
    if (index < 0 || index + delta < 0 || index + delta >= keys.length) return;
    saveTerminalOrder(terminalKey(card.record), moveKey(keys, key, delta));
  }
  const adoptCatalog = (next) => {
    const value = catalog && next.revision < catalog.revision
      ? { ...catalog, ...(next.channels ? { channels: next.channels } : {}) }
      : { ...catalog, ...next };
    const changed = JSON.stringify(value) !== JSON.stringify(catalog);
    if (changed) catalog = value;
    if (catalog.terminalRequestScope && pendingStore?.scope !== catalog.terminalRequestScope) {
      try { pendingStore = terminalPending(catalog.terminalRequestScope, window.sessionStorage); }
      catch (error) { creation.message = error.message; creation.failed = true; }
    }
    recoverCreation();
    if (pendingStore && pendingStore.scope === catalog.terminalRequestScope && directoryScope !== pendingStore.scope) {
      directoryScope = pendingStore.scope;
      // A saved in-flight request and anything already typed take precedence over a convenience default.
      if (!creation.request && !createForm.elements.cwd.value.trim()) {
        try { createForm.elements.cwd.value = window.localStorage.getItem(directoryKey(directoryScope)) || ""; } catch { /* optional preference */ }
      }
    }
    return changed;
  };

  const recoveredMessage = "Submission is unconfirmed. Confirm the same request before making changes.";
  function recoverRequest(action) {
    if (!pendingStore || action.request) return false;
    try {
      const saved = pendingStore.read(action.pendingKey);
      if (action.storageBlocked) {
        action.storageBlocked = false;
        action.message = ""; action.failed = false;
      }
      if (!saved) return false;
      action.request = saved; action.uncertain = true; action.message = recoveredMessage; action.failed = true;
      return true;
    } catch (error) {
      action.storageBlocked = true; action.message = error.message; action.failed = true;
      return false;
    }
  }
  function recoverCreation() {
    if (!recoverRequest(creation)) return;
    const saved = creation.request, fields = createForm.elements;
    // An older request may not have reached the server. Carry its former off default
    // in the retry itself, even when there is no saved window to confirm yet.
    if (saved.recover === undefined) saved.recover = false;
    if (saved.autoReceive === undefined) saved.autoReceive = false;
    if (saved.startup === undefined) saved.startup = { mode: "manual" };
    for (const field of ["agentType", "cwd", "title", "model", "autoCompactTokens"]) fields[field].value = saved[field] ?? "";
    for (const field of ["autoReceive", "recover", "channelDiagnostics"]) fields[field].checked = saved[field] === true;
    if (saved.agentType === "codex") fields.sandbox.value = saved.sandbox ?? (saved.fullAccess === true ? "danger-full-access" : "workspace-write");
    if (saved.agentType === "antigravity") fields.fullAccess.checked = saved.fullAccess === true;
    fields.nativeContact.checked = saved.deferOpen === true;
    creationRecoveryEnabled = saved.recover === true;
    creationReceiveEnabled = saved.autoReceive === true;
    preferenceOptions(fields.effort, efforts[saved.agentType], saved.effort, t);
    preferenceOptions(fields.permissionMode, modes, saved.permissionMode, t);
    creationStartup.set(saved.startup);
  }
  function recoverConfiguration(card) {
    if (!recoverRequest(card.configure)) return;
    const saved = card.configure.request;
    card.channelId = saved.channelMode === "shared-fallback" ? sharedChoice : saved.channelId ?? savedSelection(card.record);
    card.revision = saved.expectedRevision;
    card.sessionVersion = saved.expectedSessionVersion;
    if (saved.applyToRunning && Object.hasOwn(saved, "autoCompactTokens")) card.liveCompactInput.value = saved.autoCompactTokens ?? "";
    if (!saved.applyToRunning) {
      card.model.value = saved.model ?? ""; card.titleInput.value = saved.title ?? card.record.title;
      card.titleDirty = Object.hasOwn(saved, "title");
      for (const [field, values] of [["effort", efforts[card.record.agentType]], ["permissionMode", modes], ["sandbox", ["read-only", "workspace-write", "danger-full-access"]], ["approvalPolicy", ["on-request", "never"]]])
        preferenceOptions(card[field], values, saved[field], t);
      card.autoReceive.checked = saved.autoReceive === true; card.recover.checked = saved.recover === true;
      card.channelDiagnostics.checked = saved.channelDiagnostics === true;
      card.autoCompactTokens.value = saved.autoCompactTokens ?? ""; card.startup.set(saved.startup);
    }
  }

  function fillChannels(select, type, selected, allowEnvironment = false) {
    const channels = allowEnvironment ? compatible(type) : windowChannels(type);
    const desired = selected ?? "";
    const signature = JSON.stringify([type, channels, desired, allowEnvironment, t("Choose a channel")]);
    if (select.dataset.signature === signature) return;
    const placeholder = node("option", "", t(allowEnvironment ? "Use launcher configuration" : channels.length ? "Choose a channel" : "No compatible channels"));
    placeholder.value = "";
    const automatic = node("optgroup"), fixed = node("optgroup");
    automatic.label = t("Automatic selection"); fixed.label = t("Fixed channels");
    for (const channel of channels) {
      const option = node("option", "", channelName(channel));
      option.value = channel.id;
      option.disabled = channel.available === false;
      (automaticChannel(channel) ? automatic : fixed).append(option);
    }
    if (desired && !channels.some((channel) => channel.id === desired)) {
      const missing = node("option", "", t("Channel unavailable") + " · " + desired);
      missing.value = desired;
      missing.disabled = true;
      fixed.append(missing);
    }
    select.replaceChildren(placeholder, ...(automatic.children.length ? [automatic, ...(fixed.children.length ? [fixed] : [])] : [...fixed.children]));
    select.value = desired;
    select.dataset.signature = signature;
  }

  async function submit(action, input, call, success, paint) {
    if (action.busy || action.storageBlocked || isReadOnly()) return;
    if (action.pendingKey && !pendingStore) {
      action.message = "Refresh channels before saving window settings."; action.failed = true; paint(); return;
    }
    action.request ??= { ...input, ...(action.pendingKey ? { requestScope: pendingStore.scope } : {}), requestId: crypto.randomUUID() };
    const confirming = action.uncertain;
    let sent = false;
    let changedClient = null;
    action.busy = true;
    action.message = "Submitting...";
    action.failed = false;
    action.errorCode = null;
    paint();
    try {
      if (action.pendingKey) pendingStore.write(action.pendingKey, action.request);
      sent = true;
      const result = await call(action.request);
      success(result);
      if (["session_archived", "session_restored", "session_deleted"].includes(result.action)) changedClient = result.terminal.agentType;
      if (action.pendingKey) pendingStore.write(action.pendingKey, action.checkRequest ?? null);
      action.uncertain = Boolean(action.checkRequest);
      action.request = action.checkRequest ?? null;
    } catch (error) {
      const settingsChanged = action.kind === "channel" && error.code === "channel_revision_conflict";
      const rejected = !error.unconfirmed && (typeof error.sessionOperationNotApplied === "boolean" ? error.sessionOperationNotApplied : (
        (error.status >= 400 && error.status < 500 && confirmedRefusals.has(error.code)) ||
        (!confirming && localRefusals.has(error.message))
      ));
      action.uncertain = error.pendingStorage ? sent || confirming : !rejected;
      if (!action.uncertain) {
        try { if (action.pendingKey) pendingStore.write(action.pendingKey, null); action.request = null; }
        catch { action.uncertain = true; }
      }
      action.message = settingsChanged ? "Channel settings were changed by a later action. Check the saved selection before saving again." : action.uncertain
        ? error.code === "terminal_scope_conflict" ? error.message : "Submission is unconfirmed. Confirm the same request before making changes."
        : error.message;
      action.failed = true;
      action.errorCode = error.code;
      if (settingsChanged) { action.dirty = false; await loadChannels(); }
    } finally {
      action.busy = false;
      paint();
    }
    if (changedClient) onSessionsChanged(changedClient);
  }

  function paintDefaults() {
    for (const [type, draft] of defaults) {
      const form = draft.form;
      if (!draft.dirty && !draft.request) draft.channelId = catalog?.selections[type] || "";
      fillChannels(form.querySelector("select"), type, draft.channelId, true);
      const locked = isReadOnly() || draft.busy || draft.uncertain;
      form.querySelector("select").disabled = locked || !catalog;
      const button = form.querySelector("button");
      button.textContent = t(draft.busy ? "Submitting..." : draft.uncertain ? "Retry confirmation" : "Save channel");
      button.disabled = isReadOnly() || draft.busy || (!draft.uncertain && (!draft.dirty || (draft.channelId && !compatible(type).some((channel) => channel.id === draft.channelId))));
      feedback(form.querySelector(".form-feedback"), draft.message, draft.failed);
    }
  }

  function loadChannels() {
    if (loadingChannels) return loadingChannels;
    lastChannelRefresh = Date.now();
    loadingChannels = (async () => {
      try {
        const changed = adoptCatalog(await request("/api/cli-channels"));
        const warning = catalog.partial ? t("Saved API channels could not be read.") : "";
        feedback($("#channel-error"), warning, Boolean(warning));
        feedback($("#terminal-channel-error"), warning, Boolean(warning));
        paintDefaults();
        paintCreation();
        if (changed) for (const card of cards.values()) paintCard(card);
        return true;
      } catch (error) {
        feedback($("#channel-error"), error.message, true);
        feedback($("#terminal-channel-error"), error.message, true);
        return false;
      } finally {
        loadingChannels = null;
      }
    })();
    return loadingChannels;
  }

  function syncChannels(force = false) {
    if (force || ((visible || $("#cli-settings").open) && Date.now() - lastChannelRefresh >= 5000)) return loadChannels();
    return loadingChannels || Promise.resolve(true);
  }

  for (const form of document.querySelectorAll("[data-channel-form]")) {
    const type = form.dataset.channelForm;
    const draft = { kind: "channel", form, channelId: "", dirty: false };
    defaults.set(type, draft);
    form.querySelector("select").addEventListener("change", (event) => {
      draft.channelId = event.target.value;
      draft.dirty = true;
      draft.message = null;
      paintDefaults();
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!catalog || (!draft.uncertain && draft.channelId && !compatible(type).some((channel) => channel.id === draft.channelId))) return;
      submit(draft, { agentType: type, channelId: draft.channelId || null, expectedRevision: catalog.revision }, setCliChannel, (result) => {
        if (!Number.isSafeInteger(result?.revision) || result.revision < 0 || !result.selections ||
          !["codex", "claude"].every((type) => Object.hasOwn(result.selections, type) && (result.selections[type] === null || typeof result.selections[type] === "string")))
          throw uncertainResponse();
        adoptCatalog(result);
        draft.dirty = false;
        draft.message = "Channel saved for future background attempts.";
      }, paintDefaults);
    });
  }
  $("#cli-settings").addEventListener("toggle", () => { if ($("#cli-settings").open) loadChannels(); });
  $("#refresh-channels").addEventListener("click", (event) => refreshWithFeedback(event.currentTarget, t, loadChannels));
  const refreshOnReturn = () => {
    if (!document.hidden && $("#auto-refresh").checked && (visible || $("#cli-settings").open) && !document.querySelector("dialog:modal")) loadChannels();
  };
  window.addEventListener("focus", refreshOnReturn);
  document.addEventListener("visibilitychange", refreshOnReturn);

  function paintCreation() {
    const type = createForm.elements.agentType.value;
    const select = createForm.elements.channelId;
    const selection = creation.request?.channelMode === "shared-fallback" || creationChannels.get(type) === sharedChoice ? sharedChoice
      : creation.request?.channelId ?? chooseCreationChannel(catalog, type, creationChannels.get(type));
    fillChannels(select, type, selection);
    select.dataset.paintedChannel = select.value;
    createForm.elements.model.placeholder = compatible(type).find(channel => channel.id === select.value)?.model || t("Channel default");
    createForm.elements.title.placeholder = t(type === "claude" ? "Leave blank for Claude to name this conversation" : "Optional window title");
    const locked = isReadOnly() || creation.storageBlocked || creation.busy || creation.uncertain;
    sharedSettings.hidden = !["codex", "claude"].includes(type) || !openSharedFallback;
    sharedSettings.disabled = locked; sharedSettings.textContent = t("Auto-switch settings");
    for (const input of createForm.querySelectorAll("input, select")) input.disabled = locked;
    // Other clients have no native inbox yet, so the opt-in is visibly unavailable rather
    // than silently ignored. What a switch does is in its hover text; a line under it
    // shows only when the switch is unavailable or risky.
    const receive = createForm.elements.autoReceive;
    const receiveKnown = type === "claude" || typeof catalog?.codexQueueAvailable === "boolean";
    const canReceive = type === "claude" || type === "codex" && catalog?.codexQueueAvailable === true;
    $("#terminal-auto-receive-field").hidden = type === "antigravity";
    receive.disabled = locked || !canReceive;
    receive.checked = Boolean(canReceive) && creationReceiveEnabled;
    $("#terminal-auto-receive-field").title = canReceive ? t(type === "claude"
      ? "While this Claude session is idle, CLI Link checks locally for new work and messages and asks the session to handle new items. A reminder does not confirm that the agent picked up the task or read the message."
      : "Use the native queue to remind this Codex session about work and messages. Keep the panel service running; you can close the browser tab.") : "";
    const receiveHint = $("#terminal-auto-receive-hint");
    receiveHint.hidden = canReceive;
    receiveHint.dataset.i18n = receiveKnown
      ? "No Codex CLI with automatic reminder support was detected. Check its installation, version and path, then refresh."
      : "Feature support has not been confirmed. Refresh channels to check.";
    receiveHint.textContent = t(receiveHint.dataset.i18n);
    // Claude uses native failure hooks; Codex uses failed-turn metadata and its queue.
    const recover = createForm.elements.recover;
    const canRecover = canReceive || type === "antigravity";
    recover.disabled = locked || !canRecover;
    recover.checked = Boolean(canRecover) && creationRecoveryEnabled;
    const recoverHint = $("#terminal-recover-hint");
    recoverHint.hidden = canRecover;
    recoverHint.dataset.i18n = receiveKnown
      ? "No Codex CLI with native recovery support was detected. Check its installation, version and path, then refresh."
      : "Feature support has not been confirmed. Refresh channels to check.";
    recoverHint.textContent = t(recoverHint.dataset.i18n);
    createForm.elements.autoCompactTokens.disabled = locked;
    const canRecord = diagnosticsAvailable(type, select.value);
    createForm.elements.channelDiagnostics.disabled = locked || !canRecord;
    if (!locked && !canRecord) createForm.elements.channelDiagnostics.checked = false;
    $("#terminal-diagnostics-field").hidden = select.value === googleAccountId;
    $("#terminal-diagnostics-field").dataset.i18nTitle = canRecord
      ? "Records request/response settings and status, without keys, prompts, answers or reasoning text."
      : "Request diagnostics are unavailable for Magpie.";
    $("#terminal-diagnostics-field").title = t($("#terminal-diagnostics-field").dataset.i18nTitle);
    // Native contact belongs to ordinary Claude windows only and stays off unless chosen.
    createForm.elements.nativeContact.disabled = locked || type !== "claude";
    $("#terminal-native-contact-field").hidden = type !== "claude";
    preferenceOptions(createForm.elements.effort, efforts[type], createForm.elements.effort.value, t);
    $("#terminal-effort-hint").hidden = type !== "claude" || createForm.elements.effort.value !== "ultracode";
    $("#terminal-effort-hint").textContent = t("ultracode requests Claude's dynamic workflow, not deeper single-turn reasoning. Availability depends on the model and native CLI settings.");
    preferenceOptions(createForm.elements.permissionMode, modes, createForm.elements.permissionMode.value, t);
    $("#terminal-permission-field").hidden = type !== "claude";
    const access = creationPermissions(createForm.elements);
    $("#terminal-sandbox-field").hidden = type !== "codex";
    createForm.elements.sandbox.disabled = locked || type !== "codex";
    const warning = $("#terminal-sandbox-warning");
    warning.hidden = access.sandbox !== "danger-full-access";
    createForm.elements.sandbox.ariaDescription = warning.hidden ? null : warning.textContent;
    $("#terminal-full-access-field").hidden = type !== "antigravity";
    $("#terminal-full-access-warning").hidden = !access.fullAccess;
    creationStartup.paint({ type, disabled: locked, fullAccess: access.sandbox === "danger-full-access"
      || access.permissionMode === "bypassPermissions" || access.fullAccess === true });
    const button = $("#terminal-create-submit");
    button.textContent = t(creation.busy ? "Submitting..." : creation.uncertain ? "Retry confirmation" : "Create and open window");
    button.disabled = isReadOnly() || creation.storageBlocked || creation.busy || !pendingStore || Boolean(directorySelection.controller) || (!creation.uncertain && !windowChannels(type).some((channel) => channel.id === select.value && channel.available !== false));
    feedback($("#terminal-create-feedback"), creation.message, creation.failed);
    const picking = Boolean(directorySelection.controller);
    $("#terminal-directory-picker").disabled = locked || picking;
    $("#terminal-directory-picker").setAttribute("aria-busy", String(picking));
    $("#terminal-directory-picker-label").textContent = t(picking ? "Choosing..." : "Choose folder");
    feedback($("#terminal-directory-feedback"), directorySelection.message, true);
  }
  for (const event of ["input", "change"]) createForm.addEventListener(event, () => { creationVersion += 1; });
  $("#terminal-directory-picker").addEventListener("click", async () => {
    if (isReadOnly() || creation.busy || creation.uncertain || directorySelection.controller) return;
    const controller = new AbortController();
    const version = creationVersion;
    directorySelection.controller = controller;
    directorySelection.message = null;
    paintCreation();
    try {
      const result = await pickDirectory({ initialPath: createForm.elements.cwd.value.trim(), language: document.documentElement.lang.startsWith("zh") ? "zh" : "en" }, controller.signal);
      if (controller.signal.aborted || version !== creationVersion || !visible) return;
      if (result?.cancelled === true && result.path === null) return;
      if (result?.cancelled !== false || typeof result.path !== "string" || !result.path || result.path.length > 500)
        throw new Error("Unable to open the folder dialog. You can enter the path manually.");
      createForm.elements.cwd.value = result.path;
      createForm.elements.cwd.dispatchEvent(new Event("input", { bubbles: true }));
      createForm.elements.cwd.focus();
    } catch (error) {
      if (!controller.signal.aborted && version === creationVersion && visible) directorySelection.message = error.message;
    } finally {
      directorySelection.controller = null;
      paintCreation();
    }
  });
  function changeCreationClient(type) {
    createForm.elements.agentType.value = type;
    createForm.elements.model.value = "";
    if (!efforts[type].includes(createForm.elements.effort.value)) createForm.elements.effort.value = "";
    creationVersion += 1;
    paintCreation();
  }
  createForm.elements.agentType.addEventListener("change", () => {
    changeCreationClient(createForm.elements.agentType.value);
  });
  createForm.elements.effort.addEventListener("change", paintCreation);
  createForm.elements.recover.addEventListener("change", () => {
    creationRecoveryEnabled = createForm.elements.recover.checked;
  });
  createForm.elements.autoReceive.addEventListener("change", () => {
    creationReceiveEnabled = createForm.elements.autoReceive.checked;
  });
  createForm.elements.fullAccess.addEventListener("change", paintCreation);
  createForm.elements.sandbox.addEventListener("change", paintCreation);
  createForm.elements.permissionMode.addEventListener("change", paintCreation);
  createForm.elements.channelId.addEventListener("change", () => {
    const select = createForm.elements.channelId;
    if (changesAccount(select.dataset.paintedChannel, select.value)) createForm.elements.model.value = "";
    creationChannels.set(createForm.elements.agentType.value, createForm.elements.channelId.value);
    paintCreation();
  });
  creationStartup.root.addEventListener("change", paintCreation);
  createForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (directorySelection.controller) return;
    const fields = createForm.elements;
    const input = {
      agentType: fields.agentType.value, ...channelSelection(fields.channelId.value), cwd: fields.cwd.value.trim(),
      ...(fields.title.value.trim() ? { title: fields.title.value.trim() } : {}),
      ...(fields.model.value.trim() ? { model: fields.model.value.trim() } : {}),
      autoReceive: fields.autoReceive.checked,
      recover: fields.recover.checked,
      ...(fields.channelDiagnostics.checked ? { channelDiagnostics: true } : {}),
      ...(fields.effort.value ? { effort: fields.effort.value } : {}),
      ...creationPermissions(fields),
      autoCompactTokens: fields.autoCompactTokens.value.trim() ? Number(fields.autoCompactTokens.value) : null,
      startup: creationStartup.read(),
      // Contact must be set before the first launch, so the window is created without opening.
      ...(fields.agentType.value === "claude" && fields.nativeContact.checked ? { deferOpen: true } : {}),
    };
    let created = null;
    await submit(creation, input, createTerminal, (result) => {
      // A replayed deferred creation reports the window's first later request instead of
      // "created". It still confirms the window, but whatever followed is shown on its card.
      const deferred = creation.request.deferOpen === true, replayed = deferred && result?.duplicate === true;
      requireTerminalResult(replayed ? { ...result, action: "created" } : result);
      // Remember only a confirmed creation, including an idempotent retry of that same request.
      try { window.localStorage.setItem(directoryKey(creation.request.requestScope), creation.request.cwd); } catch { /* optional preference */ }
      creation.message = replayed ? "Window created. Check native contact and launch status on its card."
        : ["attention_required", "launch_requested", "focus_requested"].includes(result.action) ? "Window launch needs confirmation. Check the window before retrying." : "CLI window created.";
      creation.failed = replayed || result.action === "attention_required";
      if (result.terminal) updateCard(result.terminal);
      created = deferred && !replayed && result.action === "created" ? result.terminal : null;
    }, paintCreation);
    if (created) {
      creation.busy = true;
      paintCreation();
      try { await continueDeferredLaunch(created); } finally { creation.busy = false; paintCreation(); }
    }
    await loadTerminals();
  });
  // Each step uses the receipt of the one before it. A refusal, failure or unknown result
  // stops here and keeps the window; nothing is recreated, reopened or resent automatically.
  async function continueDeferredLaunch(terminal) {
    const card = cards.get(terminalKey(terminal));
    const stopped = "Window created and not opened. Check native contact in the window's settings.";
    if (!card || card.record.nativeContact?.state !== "disabled" || !nativeContactInput(card.record, true)) {
      creation.message = stopped; creation.failed = true;
      if (card) { card.contact.open = true; paintCard(card); }
      return;
    }
    if (!await setNativeContact(card, true, { refresh: false })) {
      creation.message = stopped; creation.failed = true; card.contact.open = true;
      return;
    }
    paintCard(card);
    const opened = card.button.disabled ? null : await openCard(card, null, { refresh: false });
    creation.message = opened === "launched" ? "CLI window created with native contact on."
      : "Native contact is on. Check the window's card for its launch status.";
    creation.failed = opened !== "launched";
  }

  const statusLabels = {
    created: "Ready to open", starting: "Starting", running: "Running", exited: "Exited",
    error: "Needs attention", launch_unknown: "Window status is unconfirmed",
  };
  const activityLabels = { working: "Working", idle: "Waiting for input", needs_input: "Needs your input",
    approval_recorded: "Approval decision recorded; execution unconfirmed", error: "Run failed", exited: "Exited" };
  // One line per observed failure label, replacing the generic "Run failed" so the reason is
  // readable without opening anything. The reported type and any recurrence go to the existing
  // status tooltip rather than a separate view. None of these says the window will recover.
  const failureLabels = {
    transient: "Run failed: provider error",
    ambiguous: "Run failed: rate limited or out of quota",
    blocked: "Run failed: account or key needs attention",
    rejected: "Run failed: the request was rejected",
    unknown: "Run failed: reason not recognized",
  };
  const actionMessage = (result) => {
    const selected = compatible(result.terminal?.agentType).find((entry) => entry.id === result.terminal?.selectedChannelId);
    const channel = selected?.name || t("Channel unavailable");
    if (result.action === "focused") return "Window brought to front.";
    if (result.action === "focus_requested") return "Window focus requested. Check Windows Terminal.";
    if (["attention_required", "launch_requested"].includes(result.action)) return "Window launch needs confirmation. Check the window before retrying.";
    if (result.action === "channel_reload_requested") return t("Channel switched to {channel}. The next request uses it.", { channel });
    if (result.action === "compaction_change_requested") return result.terminal.compactionChange?.state === "applied"
      ? "Compaction threshold applied." : "Compaction threshold will apply after this turn.";
    if (result.action === "configured") return selected
      ? t("Saved for next launch: {channel}. Resume this session to use it.", { channel })
      : "Settings saved. Choose an available channel before opening this window.";
    return "CLI window opened.";
  };

  async function saveDesktopContext(card, input) {
    await submit(card.desktopAction, input, value => linkTerminalDesktop(card.record.id, value), result => {
      requireTerminalResult(result, card.record.id, card.record.project);
      const requested = card.desktopAction.request;
      const expectedAction = requested.action === "select" ? "desktop_selected" : requested.action === "remove" ? "desktop_removed" : "desktop_linked";
      if (result.action !== expectedAction || (requested.action === "select" && result.terminal.desktopSource?.threadId !== requested.threadId)
        || (requested.action === "remove" && desktopContextSources(result.terminal).some(source => source.threadId === requested.threadId))) throw uncertainResponse();
      card.record = result.terminal;
      card.desktopDirty = false;
      card.desktopAction.message = requested.action === "select" ? "Default Desktop context selected. Task replies are unchanged."
        : requested.action === "remove" ? "Desktop context removed. Other links and task replies are unchanged."
          : "Desktop task linked. Send or copy the takeover instruction for this CLI.";
    }, () => paintCard(card));
    await loadTerminals();
  }

  function paintCurrentDelete(card) {
    const item = card.record;
    const pending = card.sessionAction.request;
    const deleting = ["delete", "remove_window"].includes(pending?.action);
    const available = item.kind !== "background" && ["claude", "codex", "antigravity"].includes(item.agentType);
    const native = item.agentType !== "antigravity" && !!item.nativeSessionId &&
      usesNativeArchive(item) && !!item.session?.version;
    // A window whose conversation was already deleted can still own older
    // history in its home. Delete permanently removes that history and the window.
    const tombstone = item.agentType !== "antigravity" && item.canRemoveDeletedWindow === true;
    const removing = deleting ? pending.action === "remove_window" : !(native || tombstone);
    const stopped = ["idle", "exited"].includes(item.observation?.state);
    const allowed = removing ? item.canRemoveWindow === true : item.canManageSession || tombstone;
    const ready = deleting ? !removing || stopped : stopped && allowed;
    const label = removing ? "Remove window" : "Delete permanently";
    card.deleteButton.hidden = !available;
    card.deleteButton.textContent = t(deleting && card.sessionAction.busy ? "Submitting..."
      : deleting && card.sessionAction.uncertain ? "Retry confirmation" : label);
    card.deleteButton.disabled = isReadOnly() || card.dirty || !!card.open.request || !!card.configure.request || !!card.windowGroup.request || !!card.historyAction.request ||
      card.sessionAction.busy || (!!pending && !deleting) || !available || !ready;
    card.deleteButton.title = pending?.action === "delete" ? t("Conversation ID") + " · " + pending.sessionId
      : t(ready ? label : removing ? "Close this CLI before removing the window."
        : "Close this CLI before archiving, restoring or deleting its conversations.");
    const confirmed = card.confirmDelete?.input;
    if (confirmed && (card.deleteButton.disabled || !available || removing || pending || confirmed.sessionId !== item.nativeSessionId ||
      confirmed.expectedSessionVersion !== (item.session?.version || undefined) || confirmed.expectedRevision !== item.revision)) {
      card.confirmDelete.dialog.close();
      card.confirmDelete = null;
    }
    return removing;
  }

  function requestCurrentDelete(card) {
    const removing = paintCurrentDelete(card);
    if (card.deleteButton.hidden || card.deleteButton.disabled || !card.node.isConnected) return;
    if (card.sessionAction.request) return deleteCurrentSession(card, card.sessionAction.request);
    if (card.confirmDelete) return;
    const item = card.record;
    if (removing) {
      if (!window.confirm(t("Remove “{title}” from the CLI Link list? Native conversation files and task history are kept.", { title: item.title }))) return;
      return deleteCurrentSession(card, { project: item.project, expectedRevision: item.revision, action: "remove_window" });
    }
    // Card-level deletion removes the window with every conversation it owns.
    const input = { project: item.project, expectedRevision: item.revision, sessionId: item.nativeSessionId,
      expectedSessionVersion: item.session?.version || undefined, action: "delete", confirmSessionId: item.nativeSessionId, deleteWindow: true };
    const dialog = showSessionDeleteDialog(t, item.title, item.nativeSessionId, selected => {
      paintCurrentDelete(card);
      if (!selected.open || card.confirmDelete?.input !== input || !card.node.isConnected) return;
      card.confirmDelete = null;
      selected.close();
      return deleteCurrentSession(card, input);
    }, closed => {
      if (card.confirmDelete?.dialog === closed) card.confirmDelete = null;
      if (card.node.isConnected) paintCard(card);
    }, "Delete this window and all its saved conversations? This cannot be undone. Project files and task reports are kept.");
    card.confirmDelete = { dialog, input };
  }

  function deletionMessage(result, wholeWindow = false) {
    if (result.windowRemoved && wholeWindow) return "Window and saved conversations permanently deleted.";
    if (!wholeWindow && !result.windowKeptReason) return "Conversation permanently deleted.";
    switch (result.windowKeptReason) {
      case "owned_sessions": return "Conversation deleted. The window still has other saved conversations.";
      case "window_in_use": return "Conversation deleted. To remove the window, finish or cancel linked tasks and acknowledge pending messages.";
      case "copy_in_use": return "Conversation deleted. Close all other windows using the remaining conversations, then retry.";
      case "process_unconfirmed": return "Conversation deleted. The window was kept because CLI exit could not be confirmed. Refresh its status before retrying.";
      case "record_changed": return "Conversation deleted. The window changed and was kept. Refresh it before retrying.";
      case "storage_changed": return "Conversation deleted. The history location changed. Check it before deleting the window.";
      case "history_changed": return "Conversation deleted. The remaining history changed or could not be verified. Review it before deleting the window.";
      case "recovery_open": return "Conversation deleted. The window was kept because automatic recovery may still be enabled.";
      default: return "Conversation deleted. The window was kept. Refresh its status before retrying.";
    }
  }

  async function deleteCurrentSession(card, input) {
    const removing = input.action === "remove_window";
    await submit(card.sessionAction, input, value => manageTerminalSession(card.record.id, value), result => {
      requireTerminalResult(result, card.record.id, card.record.project);
      if (removing) {
        if (result.action !== "window_removed" || result.windowRemoved !== true) throw uncertainResponse();
        card.sessionAction.message = "Window removed.";
      } else {
        if (result.action !== "session_deleted") throw uncertainResponse();
        card.sessionAction.message = deletionMessage(result, input.deleteWindow === true);
      }
      feedback($("#terminal-notice"), card.sessionAction.message);
      card.configure.message = null;
      card.open.message = null;
      if (!result.windowRemoved) card.record = result.terminal;
    }, () => paintCard(card));
    await loadPortion(card.record.agentType, undefined, { fresh: true });
    if (!removing && !card.sessionAction.request && card.history?.element.open) await card.history.load();
  }

  // Returns the confirmed action, or null when nothing was confirmed.
  async function openCard(card, failedTask = null, { refresh = true } = {}) {
    let action = null;
    card.configure.message = null;
    // Showing a window is an explicit use, so it moves the card in the
    // recent order.
    panel.touch("terminals", panelKey(card.record));
    if (!card.open.request) card.open.runId = card.record.runId ?? null;
    await submit(card.open, { project: card.record.project, expectedRevision: card.record.revision,
      ...(failedTask ? { allowNewSession: true, failedTask } : card.record.requiresNewSession ? { allowNewSession: true } : {}) }, (input) => openTerminal(card.record.id, input), (result) => {
      requireTerminalResult(result, card.record.id, card.record.project);
      const tabNotice = nativeTabFocusUnavailable(result, card.open.runId);
      const windowNotice = nativeWindowFocusUnavailable(result, card.open.runId);
      card.open.message = tabNotice ? nativeTabFocusNotice : windowNotice ? nativeWindowFocusNotice : actionMessage(result);
      card.open.failed = result.action === "attention_required" && !tabNotice;
      card.open.notice = tabNotice || windowNotice;
      if (card.open.request?.failedTask) card.failedTask = null;
      if (result.terminal) card.record = result.terminal;
      action = result.action;
    }, () => paintCard(card));
    if (refresh) await loadTerminals();
    return action;
  }

  async function inspectFailedTask(card) {
    const { id, project, runId, nativeSessionId } = card.record;
    card.failedTask = null;
    card.failedTaskChecking = true;
    openDetails(card, card.rowMenu, "overview");
    try {
      const target = await request("/api/terminals/" + encodeURIComponent(id) + "/failed-task?project=" + encodeURIComponent(project));
      if (card.record.runId !== runId || card.record.nativeSessionId !== nativeSessionId
        || target.failedTask?.runId !== runId || target.failedTask.sessionId !== nativeSessionId)
        throw new Error("The native turn could not be verified.");
      card.failedTask = target.failedTask;
      card.open.message = null;
    } catch (error) {
      card.open.message = error.message;
      card.open.failed = true;
    } finally {
      card.failedTaskChecking = false;
      paintCard(card);
    }
  }

  async function quitWindow(card, item) {
    const action = card.quit;
    card.configure.message = null;
    await submit(action, { project: item.project, expectedRunId: item.runId, expectedSessionId: item.nativeSessionId,
      expectedRevision: item.revision }, input => action.uncertain
      ? request("/api/terminals/" + encodeURIComponent(item.id) + "/close?" + new URLSearchParams({ project: input.project, requestId: input.requestId }))
      : closeTerminal(item.id, input), result => {
      const exit = result.windowExit;
      if (result.project !== action.request.project || result.terminalId !== item.id || result.runId !== action.request.expectedRunId
        || exit?.sessionId !== action.request.expectedSessionId || typeof result.requestId !== "string"
        || (action.uncertain && result.requestId !== action.request.requestId)
        || (!result.duplicate && result.requestId !== action.request.requestId)) throw uncertainResponse();
      action.message = windowExitMessage(exit);
      action.notice = true;
      action.runId = result.runId;
      action.checkRequest = exit.delivery !== "not_sent" && exit.cli === "unknown"
        ? { ...action.request, requestId: result.requestId } : null;
      action.failed = exit.delivery === "not_sent" || exit.cli !== "exited_normally";
    }, () => paintCard(card));
    await loadTerminals();
  }

  // Returns true only for a confirmed receipt of the requested change.
  async function setNativeContact(card, enabled, { refresh = true } = {}) {
    let confirmed = false;
    const input = card.contactAction.request ? null : nativeContactInput(card.record, enabled);
    if (!input && !card.contactAction.request) return false;
    const call = async ({ requestScope, ...value }) => {
      try { return await configureTerminalNativeContact(card.record.id, value); }
      catch (error) {
        if (nativeContactMessages[error.code]) error.message = nativeContactMessages[error.code];
        throw error;
      }
    };
    await submit(card.contactAction, input, call, result => {
      requireTerminalResult(result, card.record.id, card.record.project);
      const requested = card.contactAction.request.enabled === true;
      if (result.action !== (requested ? "native_contact_enabled" : "native_contact_disabled")) throw uncertainResponse();
      card.contactAction.message = requested ? "Native contact on: this window's sessions folder is linked for the next launch."
        : "Native contact off: this window uses its own sessions folder.";
      card.record = result.terminal;
      confirmed = true;
    }, () => paintCard(card));
    if (card.contactAction.message && (card.contactAction.failed || card.contactAction.uncertain)) card.contact.open = true;
    if (refresh) await loadTerminals();
    return confirmed;
  }

  function paintNativeContact(card) {
    const item = card.record, view = nativeContactView(item), action = card.contactAction;
    card.contact.hidden = view.hidden && !action.request;
    card.contactSummary.textContent = t(view.summary || "Native contact: Result unknown");
    // A pending request, or a refusal naming this same state, is already explained by the
    // feedback line; the state text there would only repeat or contradict it.
    const repeated = !!action.request || view.detail === action.message
      || (view.state === "unconfirmed" && action.errorCode === "native_contact_operation_unconfirmed");
    const detail = repeated ? "" : view.detail, reason = action.request ? "" : view.reason;
    card.contactDetail.hidden = !detail;
    card.contactDetail.textContent = detail ? t(detail) : "";
    card.contactReason.hidden = !reason;
    card.contactReason.textContent = reason ? t(reason) : "";
    card.contactHint.textContent = t("Shares only this window's native sessions folder, so Claude windows on this computer can find each other. CLI Link does not confirm native message delivery.");
    const blocked = isReadOnly() || action.busy || action.storageBlocked || !pendingStore || !!card.windowGroup.request || !!card.historyAction.request
      || card.open.busy || card.open.uncertain || card.configure.busy || card.configure.uncertain || card.sessionAction.busy || card.sessionAction.uncertain;
    for (const [button, enabled] of [[card.contactOn, true], [card.contactOff, false]]) {
      const mine = action.request?.enabled === enabled;
      button.hidden = action.request ? !mine : !view.offers.includes(enabled);
      button.disabled = blocked || (!mine && !view.ready);
      button.textContent = t(mine && action.busy ? "Submitting..." : mine && action.uncertain ? "Retry confirmation"
        : enabled ? view.state === "legacy_link" ? "Confirm existing link" : "Turn on native contact" : "Turn off native contact");
    }
    feedback(card.contactFeedback, action.message, action.failed);
  }

  function paintCard(card) {
    recoverConfiguration(card);
    if (recoverRequest(card.windowGroup)) rowNote(card.rowCopy, t(recoveredMessage), { error: true, keep: true });
    recoverRequest(card.sessionAction);
    recoverRequest(card.quit);
    recoverRequest(card.historyAction);
    // Before Open and Save read it, so a reloaded contact request keeps them waiting too.
    if (recoverRequest(card.contactAction)) card.contact.open = true;
    const item = card.record;
    const observed = item.observation?.state;
    const native = usesNativeArchive(item);
    const archived = hiddenCard(item);
    // "Select its tab" only applies while that same run is still open.
    if (card.open.notice && !card.open.request && (item.runId !== card.open.runId || !["running", "starting"].includes(observed))) {
      card.open.notice = false; card.open.message = null;
    }
    // Whether a matching row fits in the recent list depends on every other
    // row, so the shared pass decides; a row that stopped matching hides now.
    if (!matchesFilters(item) && !pendingCard(card)) card.node.hidden = true;
    scheduleFilters();
    const manual = sortMode(panel.state, "terminals") === "manual";
    card.handle.hidden = !manual;
    card.handle.disabled = isReadOnly() || panel.isBusy("terminals");
    card.handle.title = t("Reorder");
    card.handle.setAttribute("aria-label", t("Reorder {title}", { title: item.title }));
    card.node.dataset.panelKey = panelKey(item);
    const liveChannel = card.configure.request ? card.configure.request.applyToRunning === true : Boolean(item.canHotSwitch);
    const canEdit = item.canConfigure || liveChannel;
    const activity = observed === "running" ? item.activity : null;
    const activityState = terminalActivityState(item);
    const status = observed === "unknown" ? "launch_unknown" : observed === "exited" && item.status !== "error" ? "exited" : item.status;
    card.hit.textContent = item.title;
    card.hit.setAttribute("aria-label", `${t("Details")} · ${item.title}`);
    card.project.textContent = t("Space: {project}", { project: item.project });
    const failure = activity?.phase === "error" ? activity.failure : null;
    const failureText = failure?.error === "max_output_tokens"
      ? "Run failed: output token limit reached"
      : failure && failureLabels[failure.recovery];
    card.status.textContent = card.baseStatus = t(archived ? "Archived"
      : activityState === "unconfirmed" ? "Process running; activity unconfirmed"
      : failureText || (activity && activityLabels[activityState]) || statusLabels[status] || "Window status is unconfirmed");
    card.status.title = activity ? [
      t("Last observed: {status}", { status: t(activityLabels[activityState] || activityLabels[activity.phase] || "Window status is unconfirmed") }),
      failure ? t("Reported as {error}", { error: failure.error }) : null,
      activity.recentFailureCount > 1 ? t("{count} failed turns in the last two minutes", { count: activity.recentFailureCount }) : null,
      activity.tool, new Date(activity.updatedAt).toLocaleString(),
    ].filter(Boolean).join(" · ") : "";
    const pendingFeedback = activity?.pendingFeedbackCount ?? 0;
    card.feedbackPending.hidden = !pendingFeedback;
    card.feedbackPending.textContent = t("{count} instructions awaiting receipt", { count: pendingFeedback });
    // An unconfirmed status or a recorded approval also needs a look, so it shares the amber of needing input.
    const statusStyle = activity?.phase === "needs_input" ? "attention" : activity?.phase === "error" || status === "error" ? "error"
      : activityState === "working" ? "running" : !archived && terminalNeedsAttention(item) ? "attention" : "";
    card.status.className = "terminal-window-status " + statusStyle;
    card.node.dataset.tone = archived ? "archived" : statusStyle || (observed === "exited" ? "off" : "idle");
    card.node.classList.toggle("archived", archived);
    card.node.classList.toggle("is-running", activityState === "working");
    card.indicator.dataset.tone = card.node.dataset.tone;
    const recoveryMessage = sessionRecoveryMessage(item);
    feedback(card.startupHint, startupFailureMessage(item) || recoveryMessage,
      Boolean(startupFailureMessage(item)) || item.sessionRecovery?.state === "failed" || item.recovery?.code === "codex_startup_timeout");
    card.startupHint.title = item.sessionRecovery ? [item.sessionRecovery.fromSessionId, item.sessionRecovery.toSessionId].filter(Boolean).join(" → ") : "";
    const connection = item.channel || item.recordedChannel;
    const identity = [CLIENT_NAMES[item.agentType] || item.agentType, connection?.id === googleAccountId ? t("Google account") : connection?.name || t("Channel not recorded"), item.reportedModel || item.recordedModel || t("CLI default")].join(" · ");
    card.identity.textContent = observed === "exited" ? t("Last run: {identity}", { identity }) : identity;
    card.cwd.textContent = item.cwd;
    card.detailStatus.textContent = card.status.textContent;
    card.detailStatus.title = card.status.title;
    card.detailStatus.dataset.tone = card.node.dataset.tone;
    card.detailIdentity.textContent = card.identity.textContent;
    card.rowPending.hidden = !pendingFeedback;
    card.rowPending.textContent = card.feedbackPending.textContent;
    card.rowDesktop.hidden = !item.desktopSource;
    card.rowDesktop.textContent = item.desktopSource?.title || item.desktopSource?.threadId || "";
    card.rowDesktop.title = t("Desktop context");
    const background = item.kind === "background";
    card.desktop.hidden = background;
    card.desktopSummary.textContent = t("Desktop context");
    card.desktopLabel.textContent = t("Conversation link");
    card.desktopTools.hidden = !item.desktopSource;
    const desktopPending = card.desktopAction.busy || card.desktopAction.uncertain || card.takeover.busy || card.takeover.uncertain;
    const desktopLocked = isReadOnly() || desktopPending;
    const desktopSources = desktopContextSources(item);
    const desktopSignature = JSON.stringify([desktopSources, item.desktopSource?.threadId, desktopLocked, t("Current context")]);
    if (card.desktopSources.dataset.signature !== desktopSignature) {
      card.desktopSources.dataset.signature = desktopSignature;
      card.desktopSources.replaceChildren(...desktopSources.map(source => {
        const row = node("div", "terminal-linked-row");
        const current = source.threadId === item.desktopSource?.threadId;
        const heading = node("div", "terminal-linked-heading");
        const name = node("strong", "", source.title || source.threadId);
        name.title = source.threadId;
        heading.append(name);
        if (current) heading.append(node("span", "muted", t("In use")));
        row.append(heading);
        const actions = node("div", "terminal-window-actions");
        for (const [action, label] of [["select", "Use conversation"], ["remove", "Unlink conversation"]]) {
          if (action === "select" && current) continue;
          const button = node("button", "text-action", t(label));
          button.type = "button";
          button.disabled = desktopLocked || (action === "select" && current);
          button.setAttribute("aria-label", t(action === "select" ? "Use Desktop context {title}" : "Remove Desktop link {title}", { title: source.title || source.threadId }));
          button.addEventListener("click", () => {
            if (button.disabled) return;
            saveDesktopContext(card, { project: card.record.project, expectedRevision: card.record.revision, action, threadId: source.threadId });
          });
          actions.append(button);
        }
        row.append(actions);
        return row;
      }));
    }
    if (!card.desktopDirty && !card.desktopAction.request) card.desktopInput.value = item.desktopSource?.link ?? "";
    card.desktopInput.disabled = desktopLocked;
    card.desktopSave.disabled = isReadOnly() || card.desktopAction.busy || card.takeover.busy || card.takeover.uncertain || (!card.desktopAction.uncertain && !card.desktopInput.value.trim());
    card.desktopSave.textContent = t(card.desktopAction.busy ? "Submitting..." : card.desktopAction.uncertain ? "Retry confirmation" : item.desktopSource ? "Save Desktop link" : "Link conversation");
    card.desktopCopy.textContent = t("Copy CLI takeover instruction");
    card.desktopCopy.disabled = !item.desktopSource || desktopPending || card.desktopDirty;
    card.desktopQueue.hidden = item.agentType !== "codex";
    card.desktopQueue.disabled = isReadOnly() || !item.canQueueDesktop || !item.desktopSource || card.desktopDirty || card.takeover.busy || card.desktopAction.busy || card.desktopAction.uncertain;
    card.desktopQueue.textContent = t(card.takeover.busy ? "Submitting..." : card.takeover.uncertain ? "Retry confirmation" : "Send takeover to CLI");
    card.desktopReceiveLabel.hidden = !item.desktopSource || item.agentType !== "codex" || !item.canAutoReceive;
    card.desktopReceiveCaption.textContent = t("Notify the AI about new tasks");
    card.desktopReceive.disabled = desktopLocked;
    if (!card.desktopDirty) card.desktopReceive.checked = item.autoReceive === true;
    feedback(card.desktopFeedback, card.desktopAction.message, card.desktopAction.failed);
    card.identity.title = t(item.modelSource === "override" ? "Model requested for this run" : item.modelSource === "saved_channel" ? "Model from the selected channel" : "CLI default");
    card.button.textContent = t(card.open.busy ? "Submitting..." : card.open.uncertain ? "Retry confirmation" : ["running", "starting"].includes(observed) ? "Show window" : item.requiresNewSession ? "Open new session" : item.nativeSessionId ? "Resume session" : "Open window");
    card.button.hidden = background;
    card.backgroundHint.hidden = !background;
    card.backgroundHint.textContent = t("This background run has no interactive window. You cannot attach while it runs.");
    card.sessionHint.hidden = !item.requiresNewSession;
    card.sessionHint.textContent = t(item.session?.state === "missing" ? "This conversation is no longer in shared history. Opening a new session does not restore it." : "The previous native session was not recorded. This opens a new conversation.");
    const unsavedLaunch = card.dirty && !["running", "starting"].includes(observed);
    const missingLaunchChannel = catalog && item.selectedChannelId && !["running", "starting"].includes(observed)
      && !compatible(item.agentType).some((channel) => channel.id === item.selectedChannelId);
    card.button.disabled = isReadOnly() || card.configure.storageBlocked || !!card.windowGroup.request || !!card.historyAction.request || card.open.busy || card.configure.busy || card.configure.uncertain || card.contactAction.busy || card.contactAction.uncertain || card.sessionAction.busy || card.sessionAction.uncertain || unsavedLaunch || ((!item.canOpen || missingLaunchChannel) && !card.open.uncertain);
    card.button.title = unsavedLaunch ? t("Save the changes below before resuming this session.")
      : missingLaunchChannel ? t("Channel unavailable. Choose another channel before opening this window.") : "";
    if (card.failedTask && (card.failedTask.runId !== item.runId || card.failedTask.sessionId !== item.nativeSessionId))
      card.failedTask = null;
    if (card.quit.runId && card.quit.runId !== item.runId && !card.quit.request) {
      card.quit.notice = false; card.quit.failed = false; card.quit.message = null;
    }
    card.freshButton.hidden = !card.failedTask || observed !== "exited";
    card.freshButton.disabled = card.button.disabled || !!card.open.request || card.failedTaskChecking;
    if (card.failedTask) {
      card.sessionHint.hidden = false;
      card.sessionHint.textContent = t(observed === "exited" ? "Task {task}, attempt {attempt}." : "Exit this CLI with /quit to continue task {task}, attempt {attempt}.",
        { task: card.failedTask.taskId, attempt: card.failedTask.attempt });
    }
    card.edit.hidden = !canEdit && !card.configure.request;
    card.editSummary.textContent = t(liveChannel ? "Switch channel" : "Next launch settings");
    card.channelHint.textContent = t(liveChannel
      ? "Applies to the next request. Continue a paused window after switching."
      : "Applies on resume.");
    card.moreSettings.hidden = liveChannel;
    card.model.closest("label").hidden = liveChannel;
    card.effort.closest("label").hidden = liveChannel;
    card.permissionMode.closest("label").hidden = liveChannel || item.agentType === "codex";
    card.sandbox.closest("label").hidden = liveChannel || item.agentType !== "codex";
    card.approvalPolicy.closest("label").hidden = liveChannel || item.agentType !== "codex";
    card.titleInput.closest("label").hidden = liveChannel;
    card.titleHint.hidden = liveChannel || item.agentType !== "claude" || !["ai", "default"].includes(item.titleSource);
    card.titleHint.textContent = t(item.titleSource === "ai" ? "Claude generated this title. Editing it sets a manual name."
      : item.titleSource === "default" && item.agentType === "claude" ? "Claude names this conversation automatically until you enter a name."
      : item.titleSource === "default" ? "Default window title."
      : item.titleSource === "custom" ? "Manual name. Saving other settings keeps it."
      : "Title source was not recorded. The existing name is preserved.");
    // Task reminders are a launch setting, so a live channel switch hides the option entirely.
    card.receiveField.hidden = liveChannel || !item.canAutoReceive;
    card.receiveHint.hidden = liveChannel || item.canAutoReceive;
    card.receiveHint.textContent = t(item.canAutoReceive
      ? item.agentType === "codex" ? "Use the native queue to remind this Codex session about work and messages. Keep the panel service running; you can close the browser tab."
        : "Remind this Claude window about assigned tasks and added instructions."
      : "Automatic reminders are not available for this client. Paste the pickup instruction into its CLI.");
    // The protocol detail stays collapsed, and only where the option itself applies.
    card.receiveDetail.hidden = liveChannel || !item.canAutoReceive || item.agentType !== "claude";
    // Bounded recovery is a launch option too, and only for a client whose hooks report failures.
    card.recoverField.hidden = liveChannel || !item.canRecover;
    card.recoverHint.hidden = liveChannel || item.canRecover;
    card.recoverHint.textContent = t(item.canRecover
      ? "Recoverable errors retry using this window's recovery settings. Sign-in, exhausted quota and manual stops need your attention."
      : "This client reports no turn failures yet. Continue an interrupted turn yourself.");
    const titleLabel = card.titleInput.closest("label").querySelector("span");
    titleLabel.dataset.i18n = item.agentType === "claude" ? "Conversation name" : "Window title";
    titleLabel.textContent = t(titleLabel.dataset.i18n);
    if (!card.dirty && !card.configure.request) {
      card.channelId = savedSelection(item) || "";
      card.model.value = item.model ?? "";
      preferenceOptions(card.effort, efforts[item.agentType], item.effort, t);
      preferenceOptions(card.permissionMode, item.agentType === "antigravity" ? ["default", "bypassPermissions"] : modes, item.permissionMode, t);
      preferenceOptions(card.sandbox, ["read-only", "workspace-write", "danger-full-access"], item.sandbox, t);
      preferenceOptions(card.approvalPolicy, ["on-request", "never"], item.approvalPolicy, t);
      card.titleInput.value = item.title || "";
      card.titleDirty = false;
      card.autoReceive.checked = item.autoReceive === true;
      card.recover.checked = item.recover === true;
      card.channelDiagnostics.checked = item.channelDiagnostics === true;
      card.autoCompactTokens.value = item.autoCompactTokens ?? "";
      card.startup.set(item.startup);
      card.revision = item.revision;
      card.sessionVersion = item.session?.version;
    }
    if (card.configure.errorCode === "terminal_revision_conflict" && !card.configure.request) card.revision = item.revision;
    card.effortHint.hidden = liveChannel || item.agentType !== "claude" || card.effort.value !== "ultracode";
    card.effortHint.textContent = t("ultracode requests Claude's dynamic workflow, not deeper single-turn reasoning. Availability depends on the model and native CLI settings.");
    if (card.configure.errorCode === "session_conflict" && !card.configure.request) card.sessionVersion = item.session?.version;
    fillChannels(card.channel, item.agentType, card.channelId);
    const savedChannel = compatible(item.agentType).find((channel) => channel.id === item.selectedChannelId);
    card.savedChannel.hidden = ["running", "starting"].includes(observed) || (!missingLaunchChannel && (!savedChannel || savedChannel.id === item.channel?.id));
    card.savedChannel.textContent = missingLaunchChannel ? t("Channel unavailable. Choose another channel before opening this window.")
      : savedChannel ? t("Next launch channel: {channel}", { channel: savedChannel.name }) : "";
    // Saved state only. Readiness in the window is a separate fact the card does not claim.
    card.receiveState.hidden = !item.autoReceive;
    card.receiveState.textContent = t(["running", "starting"].includes(observed)
      ? "Task reminders: on for this run" : "Task reminders: on at next launch");
    // Recovery and native compaction are separate observations. Ordinary retries
    // have no attempt cap; report the saved guard state without inventing one.
    const recovery = item.recovery ?? activity?.recovery ?? null;
    // Routine preferences are folded; a paused guard or failed recovery stays in view.
    const guardNeedsAttention = Boolean(item.recover && (["manual_compaction", "waiting", "waiting_for_retry", "waiting_for_user", "unavailable", "waiting_for_turn"].includes(recovery?.state) || failure && failure.recovery !== "transient"));
    if (guardNeedsAttention && card.recoverState.parentElement !== card.guardNotice) card.guardNotice.append(card.recoverState);
    if (!guardNeedsAttention && card.recoverState.parentElement !== card.runDetails) card.runDetails.append(card.recoverState);
    card.recoverState.hidden = !item.recover && !item.reopenPickupTaskId;
    const guardState = t(recovery?.state === "manual_compaction"
      ? "Guard paused"
      : ["waiting", "waiting_for_retry"].includes(recovery?.state) ? "Waiting before retry"
      : recovery?.state === "waiting_for_user" ? "Waiting for your action; guard remains enabled"
      : recovery?.state === "unavailable" ? "Recovery temporarily unavailable"
      : recovery?.state === "waiting_for_turn" ? "Recovery sent; waiting for a new turn"
      : failure && failure.recovery !== "transient" ? "Recovery does not resume this failure. Handle the reported problem, then continue."
      : ["running", "starting"].includes(observed) ? "Interrupted-turn recovery: on for this run"
      : "Interrupted-turn recovery: on at next launch");
    card.recoverState.textContent = [item.recover && guardState, recoveryFailureSummary(recovery?.failureOrigin, t),
      item.reopenPickupTaskId && t("Pickup requested at launch: {task}", { task: item.reopenPickupTaskId })].filter(Boolean).join(" · ");
    card.compactionField.hidden = liveChannel || !item.canConfigureCompaction;
    card.accessState.hidden = false;
    card.accessState.textContent = `${t("Effort")}: ${item.effort || t("Not recorded")} · ${t("Permissions")}: ${item.permissionMode || [item.sandbox, item.approvalPolicy].filter(Boolean).join(" / ") || t("Not recorded")}`;
    card.accessState.title = t(item.settingsSource === "process_arguments" ? "Observed launch arguments; later in-session changes are not confirmed." : item.settingsSource === "native_preferences" ? "Read from this CLI's saved preferences and session metadata." : "Recorded window settings");
    card.compactionHint.hidden = card.compactionField.hidden;
    const compaction = activity?.compaction;
    const compactionHost = !compaction || compaction.state === "completed" ? card.runDetails : card.guardNotice;
    if (card.compactionState.parentElement !== compactionHost) compactionHost.append(card.compactionState);
    card.compactionState.hidden = !compaction;
    card.compactionState.textContent = compaction ? t(compaction.state === "completed"
      ? compaction.trigger === "auto" ? "Native automatic compaction completed"
        : compaction.trigger === "manual" ? "Native manual compaction completed" : "Context compaction completed"
      : activity.event === "PreCompact" ? "Compacting context..."
        : "Compaction started; completion has not been observed.") : "";
    card.compactionState.title = compaction?.updatedAt || "";
    card.draftStatus.hidden = !card.dirty || card.configure.busy || card.configure.uncertain;
    card.draftStatus.textContent = t("Unsaved changes. Confirm below to apply them.");
    const locked = isReadOnly() || card.configure.storageBlocked || !!card.windowGroup.request || !!card.historyAction.request || !canEdit || card.configure.busy || card.configure.uncertain || card.open.busy || card.open.uncertain || card.sessionAction.busy || card.sessionAction.uncertain;
    for (const input of card.form.querySelectorAll("input, select")) input.disabled = locked;
    card.startup.paint({ type: item.agentType, disabled: locked, hidden: liveChannel });
    card.autoCompactTokens.disabled = locked || card.compactionField.hidden;
    const canRecord = diagnosticsAvailable(item.agentType, card.channelId);
    const modelTarget = !locked && card.channelId === googleAccountId && item.selectedChannelId === googleAccountId &&
      item.recordedChannel?.id === googleAccountId && item.nativeSessionId && ["exited", "idle"].includes(item.observation?.state)
      ? [item.nativeSessionId, item.revision, item.runId].join("/") : null;
    if (card.modelTarget !== modelTarget) {
      card.modelTarget = modelTarget;
      card.modelOptions?.replaceChildren();
      if (card.modelFeedback) feedback(card.modelFeedback, "");
      card.modelRead = null;
    }
    card.diagnosticsField.hidden = liveChannel || !diagnosticsClient(item.agentType) || card.channelId === googleAccountId;
    card.diagnosticsHint.hidden = card.diagnosticsField.hidden;
    card.diagnosticsHint.dataset.i18n = canRecord
      ? "Records request/response settings and status, without keys, prompts, answers or reasoning text."
      : "Request diagnostics are unavailable for Magpie.";
    card.diagnosticsHint.textContent = t(card.diagnosticsHint.dataset.i18n);
    // Old unsupported choices remain visible and can be switched off.
    card.channelDiagnostics.disabled = locked || card.diagnosticsField.hidden || !canRecord && !card.channelDiagnostics.checked;
    card.save.textContent = t(card.configure.busy ? "Submitting..." : card.configure.uncertain ? "Retry confirmation" : liveChannel ? "Confirm channel switch" : "Save settings");
    card.save.disabled = isReadOnly() || card.configure.storageBlocked || !pendingStore || !!card.windowGroup.request || !!card.historyAction.request || card.configure.busy || card.open.busy || card.open.uncertain || card.contactAction.busy || card.contactAction.uncertain || card.sessionAction.busy || card.sessionAction.uncertain ||
      (!card.configure.uncertain && (!canEdit || !card.dirty || !windowChannels(item.agentType).some((channel) => channel.id === card.channelId && channel.available !== false)));
    card.cancel.hidden = !card.dirty;
    card.cancel.disabled = locked;
    const compactionRequest = card.configure.request?.applyToRunning && Object.hasOwn(card.configure.request, "autoCompactTokens");
    const change = item.compactionChange;
    card.liveCompaction.hidden = !compactionRequest && !item.canHotConfigureCompaction && !(["running", "starting"].includes(observed) && change);
    if (!card.liveCompactDirty && !compactionRequest)
      card.liveCompactInput.value = (change && ["queued", "stopping", "starting", "unconfirmed"].includes(change.state) ? change.value : item.autoCompactTokens) ?? "";
    const compactionBusy = ["stopping", "starting"].includes(change?.state);
    card.liveCompactInput.disabled = isReadOnly() || card.configure.storageBlocked || !!card.historyAction.request
      || card.configure.busy || card.configure.uncertain || card.open.busy || card.open.uncertain
      || card.sessionAction.busy || card.sessionAction.uncertain || compactionBusy || !item.canHotConfigureCompaction;
    card.liveCompactSave.textContent = t(card.configure.uncertain && compactionRequest ? "Retry confirmation" : "Apply");
    card.liveCompactSave.disabled = isReadOnly() || !pendingStore || card.configure.storageBlocked || card.configure.busy || !!card.windowGroup.request
      || card.open.busy || card.open.uncertain || card.sessionAction.busy || card.sessionAction.uncertain || !!card.historyAction.request
      || compactionBusy || (card.configure.request && !compactionRequest)
      || (!compactionRequest && (!item.canHotConfigureCompaction || !card.liveCompactDirty || card.dirty));
    if (compactionRequest) card.save.disabled = true;
    const compactState = { queued: "Waiting for this turn to finish", stopping: "Reloading this conversation", starting: "Reloading this conversation",
      applied: "Compaction threshold applied.", unconfirmed: "Compaction application is unconfirmed", failed: "Compaction threshold was not applied" };
    if (["codex", "antigravity"].includes(item.agentType)) {
      compactState.starting = "Waiting for CLI confirmation";
      compactState.unconfirmed = "Confirmation pending until next input";
    }
    card.liveCompactStatus.textContent = change ? t(compactState[change.state] ?? "Compaction application is unconfirmed") : "";
    card.liveCompactStatus.hidden = !change;
    paintNativeContact(card);
    const sessionLabels = { saved: "Saved in this CLI window", shared: "Shared with CC Switch", archived: item.agentType === "codex" ? "Archived" : "Archived in CLI Link; hidden from CC Switch", missing: "Saved conversation not found",
      unshared: "History will be shared on the next launch", unavailable: "Conversation status is unconfirmed", not_started: "No saved conversation yet" };
    card.sessionManager.hidden = background || item.agentType === "antigravity";
    card.sessionSummary.textContent = t("Conversation") + (item.nativeSessionId ? " · " + item.nativeSessionId.slice(0, 8) : "");
    card.sessionStatus.textContent = t(sessionLabels[item.session?.state] || "Conversation status is unconfirmed");
    card.sessionId.textContent = item.nativeSessionId || "";
    card.sessionId.hidden = !item.nativeSessionId;
    card.sessionHelp.textContent = t(item.agentType === "claude" ? "Names are shared with CC Switch. Close all copies of this conversation before renaming or archiving. Refresh each app to see changes." : "Codex CLI history is stored separately from Desktop history.");
    // One archive action per card, in the action row. A shared Claude
    // conversation keeps the native path; anything else only hides the card.
    paintCurrentDelete(card);
    card.sessionButton.hidden = ["delete", "remove_window"].includes(card.sessionAction.request?.action) || native && !item.canManageSession && !card.sessionAction.request;
    card.sessionButton.textContent = t(card.sessionAction.busy ? "Submitting..."
      : card.sessionAction.uncertain ? "Retry confirmation"
      : archived ? (native ? "Restore conversation" : "Restore window")
      : native ? "Archive conversation" : "Archive window");
    card.sessionButton.title = t(native
      ? "Archiving hides this conversation. You can restore it from CLI history."
      : "Archiving hides this window here only. The conversation and any running CLI are untouched.");
    card.sessionButton.disabled = isReadOnly() || card.dirty || card.configure.busy || card.configure.uncertain || !!card.windowGroup.request ||
      card.open.busy || card.open.uncertain || card.sessionAction.busy || !!card.historyAction.request || !!card.confirmDelete ||
      (!native && (panel.isBusy("terminals") || (!archived && !["idle", "exited"].includes(observed))));
    paintRelatedWork(card);
    feedback(card.sessionFeedback, card.sessionAction.message, card.sessionAction.failed);
    feedback(card.feedback, card.configure.message || card.open.message, card.configure.message ? card.configure.failed : card.open.failed);
    const pendingMessage = [card.quit, card.sessionAction, card.configure, card.windowGroup, card.open, card.contactAction, card.historyAction, card.desktopAction, card.takeover]
      .find(action => action.failed || action.uncertain || action.busy || action.notice);
    const rowRecoveryMessage = item.recovery?.code === "terminal_not_ready" && item.observation?.state === "exited" ? ""
      : item.recovery?.code === "codex_startup_timeout" ? "Window startup needs a check. Open the window to see the prompt." : recoveryMessage;
    const rowMessage = card.quit.busy && !card.quit.uncertain ? "Closing CLI… Pause keyboard and mouse input." : pendingMessage?.message;
    feedback(card.rowFeedback, rowMessage || (card.dirty ? "Unsaved changes. Confirm below to apply them." : rowRecoveryMessage),
      pendingMessage?.failed || item.sessionRecovery?.state === "failed" || item.recovery?.code === "codex_startup_timeout");
    card.history?.paint();
    if (card.history) card.history.element.hidden = background;
    paintRow(card);
    if (selectedCard === card) paintSheet();
  }
  function paintOverview(card) {
    const item = card.record;
    const entry = describeWindow(item);
    const work = entry?.work;
    const needsAttention = terminalNeedsAttention(item);
    const activity = terminalActivityState(item) === "working" && item.activity?.tool ? t("Using {tool}", { tool: item.activity.tool }) : "";
    // One useful status line: an observed failure or request for input speaks
    // first; a specific task stage replaces the generic in-progress label.
    card.detailStatus.textContent = entry?.status || (needsAttention ? card.baseStatus : work?.hint || work?.activity || activity || work?.statusLabel) || card.baseStatus;
    card.detailStatus.dataset.tone = entry?.tone || (!needsAttention && work?.tone) || card.node.dataset.tone;
    card.detailWorkTitle.textContent = work?.title || "";
    card.detailWorkTitle.hidden = !work || work.title === item.title;
    card.detailWorkTitle.title = t("View task");
    card.detailWorkTitle.setAttribute("aria-label", work ? `${t("View task")} · ${work.title}` : t("View task"));
    const at = work?.updatedAt || item.activity?.updatedAt || item.lastUsedAt;
    card.detailTime.hidden = !at;
    card.detailTime.textContent = at ? t("Updated {time}", { time: formatTime(at) }) : "";
    card.detailTime.dateTime = at || "";
    card.detailTime.title = at ? formatTime(at, true) : "";
    card.detailTaskLink.hidden = !work || !card.detailWorkTitle.hidden || Boolean(entry?.primary);
    card.detailTaskLink.textContent = t("View task");
    card.detailWorkTitle.onclick = card.detailTaskLink.onclick = event => {
      if (!work) return;
      openWork?.(work.project, work.id, event.currentTarget);
    };
    card.detailAction.hidden = !entry?.primary;
    card.detailAction.textContent = entry?.primary || "";
    card.detailAction.onclick = event => {
      if (!entry?.primary || !work) return;
      openWork?.(work.project, work.id, event.currentTarget, entry.focus);
    };
    card.button.classList.toggle("primary-button", !entry?.primary);
    card.button.classList.toggle("text-action", Boolean(entry?.primary));
  }
  // A few links to the work this window is registered for; the full reports stay
  // in the workbench.
  function paintRelatedWork(card) {
    const current = describeWindow(card.record)?.work;
    const related = (Array.isArray(card.record.relatedWork) ? card.record.relatedWork : [])
      .filter(entry => entry.id !== current?.id || (entry.project || card.record.project) !== current?.project);
    const shown = related.slice(0, 3);
    card.related.hidden = !shown.length;
    if (!shown.length) return;
    const signature = JSON.stringify([related, t("Task records ({count})", { count: related.length }), t("{count} more", { count: related.length - shown.length })]);
    if (card.related.dataset.signature === signature) return;
    card.related.dataset.signature = signature;
    card.related.replaceChildren(node("summary", "", t("Task records ({count})", { count: related.length })));
    for (const entry of shown) {
      const link = node("button", "text-action terminal-related-link", entry.title || entry.id);
      link.type = "button";
      link.title = [entry.project, entry.id].filter(Boolean).join(" · ");
      link.addEventListener("click", () => openWork?.(entry.project || card.record.project, entry.id, link));
      card.related.append(link);
    }
    if (related.length > shown.length)
      card.related.append(node("span", "muted", t("{count} more", { count: related.length - shown.length })));
  }
  // The row shows what the window is doing now. Task wording comes from the
  // workbench, which ties a task to a window only through the exact run.
  function paintRow(card) {
    const item = card.record;
    const observed = item.observation?.state;
    const archived = hiddenCard(item);
    const background = item.kind === "background";
    // An archived window keeps the work it ran; it shows when archived rows do.
    const entry = describeWindow(item);
    const work = entry?.work || null;
    card.workEntry = work;
    // Name and status form one reading group. The channel keeps its direct
    // action; directory and model are already available in the detail sheet.
    card.hit.title = [item.title, background ? t("Background") : null, item.project, card.identity.textContent].filter(Boolean).join(" · ");
    const channel = compatible(item.agentType).find(entry => entry.id === item.selectedChannelId);
    const displayedChannel = channel || item.channel || item.recordedChannel;
    const channelName = displayedChannel?.id === googleAccountId ? t("Google account") : displayedChannel?.name || t("Choose a channel");
    card.rowChannel.hidden = background;
    card.rowChannelName.textContent = item.channelMode === "shared-fallback" ? `${t("Auto")} · ${channelName}` : channelName;
    card.rowRoute.hidden = background;
    card.rowChannel.setAttribute("aria-label", t("Switch channel for {title}: {channel}", { title: item.title, channel: channelName }));
    card.rowChannel.title = t(item.canHotSwitch ? "Switch channel · next request" : "Switch channel");
    card.rowChannel.disabled = card.channelLoading || card.configure.busy;
    card.rowChannel.setAttribute("aria-busy", String(Boolean(card.channelLoading || card.configure.busy)));
    // The window keeps its own status unless its own run stopped for the user.
    const fullStatus = entry?.status || card.baseStatus;
    card.status.textContent = fullStatus === t("Process running; activity unconfirmed") ? t("Activity unconfirmed") : fullStatus;
    card.status.setAttribute("aria-label", fullStatus);
    if (entry?.status) card.status.className = "terminal-window-status " + entry.tone;
    card.indicator.dataset.tone = entry?.tone || card.node.dataset.tone;
    paintWorkCell({ link: card.rowWorkLink, text: card.rowWorkText }, work, "", entry?.chip);
    card.rowWork.hidden = !card.ownedExpanded;
    const at = [item.activity?.updatedAt, item.lastUsedAt].filter(Boolean).sort().at(-1) || null;
    card.rowTime.textContent = at ? formatTime(at) : "";
    card.rowTime.dateTime = at || "";
    card.rowTime.title = at ? formatTime(at, true) : "";
    let primary = null;
    if (card.open.busy || card.open.uncertain) primary = { kind: "button", label: card.button.textContent, disabled: card.button.disabled, run: () => card.button.click() };
    else if (archived) primary = card.sessionButton.hidden ? null : { kind: "session", label: card.sessionButton.textContent, disabled: card.sessionButton.disabled, run: () => card.sessionButton.click() };
    else if (entry?.primary && work) primary = { kind: "work", label: entry.primary, run: () => openWork?.(work.project, work.id, card.rowPrimary, entry.focus) };
    // canOpen also covers the backend's guarded retry of an unclaimed launch.
    // Reuse its button so revisions, uncertain requests and permission checks
    // remain the same as in the detail sheet.
    else if (!background && (item.canOpen === true || ["running", "starting"].includes(observed))) primary = { kind: "button", label: card.button.textContent, disabled: card.button.disabled, title: card.button.title, run: () => card.button.click() };
    else if (!observed || observed === "unknown") primary = { kind: "refresh", label: t("Refresh status"), disabled: portionBusy(), run: () => loadTerminals() };
    // Only a row that needs you keeps its action showing; a stopped window with
    // nothing open fades back.
    card.node.classList.toggle("needs-attention", !archived && (Boolean(entry?.attention) || terminalNeedsAttention(item)));
    card.node.classList.toggle("calm", archived || observed === "exited" && !work);
    card.primaryKind = primary?.kind || null;
    card.primaryAction = primary?.run || null;
    card.rowPrimary.hidden = !primary;
    card.rowPrimary.textContent = primary?.label || "";
    card.rowPrimary.disabled = Boolean(primary?.disabled);
    card.rowPrimary.title = primary?.title || "";
    card.rowMenu.title = t("More");
    card.rowMenu.setAttribute("aria-label", t("Window actions for {title}", { title: item.title }));
    paintWorkList(card.rowOwned, entry?.owned || [], Boolean(card.ownedExpanded), openWork, t, () => {
      card.ownedExpanded = !card.ownedExpanded;
      paintRow(card);
    });
    card.rowOwned.hidden = !card.ownedExpanded || !entry?.owned?.length;
  }
  function focusIn(card, tab, control) {
    openDetails(card, card.rowMenu, tab);
    if (control && !control.hidden && !control.disabled && !control.closest("[hidden]")) control.focus();
  }
  async function saveConfiguration(card, input) {
    card.open.message = null;
    await submit(card.configure, input, value => configureTerminal(card.record.id, value), result => {
      requireTerminalResult(result, card.record.id, card.record.project);
      card.configure.message = result.action === "compaction_change_requested" ? null : actionMessage(result);
      card.dirty = false;
      card.titleDirty = false;
      if (Object.hasOwn(input, "autoCompactTokens")) card.liveCompactDirty = false;
      card.record = result.terminal;
    }, () => paintCard(card));
    if (!card.configure.failed) rowNote(card.rowCopy, card.configure.message);
    await loadTerminals();
  }
  async function saveWindowGroup(card, input) {
    await submit(card.windowGroup, input, value => configureTerminal(card.record.id, value), result => {
      requireTerminalResult(result, card.record.id, card.record.project);
      const selected = card.windowGroup.request.windowGroup;
      const changed = result.terminal.nativeWindow?.groupPreference?.threadId !== selected.expectedThreadId;
      if (result.action !== "window_group_configured" || changed && !result.duplicate)
        throw uncertainResponse();
      card.record = result.terminal;
      card.windowGroup.message = changed ? "Window group was changed by a later action. Check the saved selection." : "Window group saved for reopening.";
    }, () => {
      paintCard(card);
      rowNote(card.rowCopy, t(card.windowGroup.message), { error: card.windowGroup.failed, keep: card.windowGroup.busy || card.windowGroup.uncertain });
    });
    await loadTerminals();
  }
  function windowGroupMenu(card) {
    const action = card.windowGroup;
    const reason = isReadOnly() ? "Dashboard is read only"
      : action.busy || card.open.busy || card.configure.busy || card.contactAction.busy || card.sessionAction.busy || card.guardSaving ? "Submitting..."
      : action.storageBlocked || !pendingStore ? "Refresh channels before saving window settings."
      : card.open.uncertain || card.configure.uncertain || card.contactAction.uncertain || card.sessionAction.uncertain || card.historyAction.request
        ? recoveredMessage : "";
    if (reason) return [{ label: t("Window group…"), disabled: true, note: t(reason) }];
    if (action.request) return [{ label: t("Retry confirmation"), note: t(recoveredMessage), run: () => saveWindowGroup(card, action.request) }];
    const choices = windowGroups(card.record.project);
    if (!choices.length) return [{ label: t("No registered Desktop conversations"), disabled: true }];
    return choices.map(choice => {
      const selected = card.record.nativeWindow?.groupPreference?.threadId === choice.threadId;
      return { threadId: choice.threadId, desktopAgentId: choice.desktopAgentId, label: choice.title, selected, disabled: selected,
        note: selected && card.record.nativeWindow.groupPreference.pending ? t("Applies on reopen.") : undefined,
        run: async () => {
          const current = windowGroupMenu(card).find(entry => entry.threadId === choice.threadId && entry.desktopAgentId === choice.desktopAgentId);
          if (!current || current.disabled) { paintCard(card); return; }
          await saveWindowGroup(card, { project: card.record.project, expectedRevision: card.record.revision,
            windowGroup: { desktopAgentId: choice.desktopAgentId, expectedThreadId: choice.threadId } });
        } };
    });
  }
  function channelMenu(card) {
    const item = card.record, action = card.configure;
    const reason = isReadOnly() ? "Dashboard is read only"
      : action.busy || card.windowGroup.busy || card.open.busy || card.contactAction.busy || card.sessionAction.busy || card.guardSaving ? "Submitting..."
      : action.storageBlocked || !pendingStore ? "Refresh channels before saving window settings."
      : card.open.uncertain || card.windowGroup.uncertain || card.contactAction.uncertain || card.sessionAction.uncertain || card.historyAction.request
        ? "Submission is unconfirmed. Confirm the same request before making changes." : "";
    if (reason) return [{ label: t("Switch channel"), disabled: true, note: t(reason) }];
    if (action.request) {
      const channelOnly = Object.keys(action.request).every(key => ["project", "expectedRevision", "channelId", "channelMode", "applyToRunning", "requestScope", "requestId"].includes(key));
      return [{ label: t("Retry confirmation"), note: t("Submission is unconfirmed. Confirm the same request before making changes."),
        run: () => channelOnly ? saveConfiguration(card, action.request) : focusIn(card, "settings",
          Object.hasOwn(action.request, "autoCompactTokens") && action.request.applyToRunning ? card.liveCompactSave : card.save) }];
    }
    if (card.dirty) return [{ label: t("Review unsaved settings"), note: t("Save or discard the settings draft before switching channels."),
      run: () => focusIn(card, "settings", card.save) }];
    if (!item.canConfigure && !item.canHotSwitch) return [{ label: t("Switch channel"), disabled: true,
      note: t(item.agentType === "codex" && item.observation?.state === "running"
        ? "Reopen this older Codex window once to enable live channel switching."
        : "Channel changes are unavailable in this window's current state. Refresh its status first.") }];
    const channels = windowChannels(item.agentType);
    if (!channels.length) return [{ label: t("No compatible channels"), disabled: true }];
    const entries = channels.map(channel => {
      const selected = channel.id === savedSelection(item);
      const magpie = item.canHotSwitch && [channel.id, item.selectedChannelId].some(id => id?.startsWith("magpie:"));
      return { channelId: channel.id, label: ["ccs-routing", "shared-fallback", "google-account"].includes(channel.source) ? channelName(channel) : channel.name,
        group: automaticChannel(channel) ? "automatic" : "fixed",
        selected, disabled: selected || magpie || channel.available === false,
        title: selected ? "" : channel.host,
        note: channel.available === false ? t(channel.source === "shared-fallback" ? "Set up auto-switch channels first." : "Start the routing service in CC Switch, then refresh channels.")
          : !selected && magpie ? t("Reopen this window to change a Magpie channel.") : undefined,
        run: async () => {
          // A menu can remain open across refreshes. Recheck the current row's
          // state before submitting its exact current revision.
          const available = channelMenu(card).find(entry => entry.channelId === channel.id && entry.selected === false);
          if (!available || available.disabled) { paintCard(card); return; }
          await saveConfiguration(card, { project: card.record.project, expectedRevision: card.record.revision,
            ...channelSelection(channel.id), ...(card.record.canHotSwitch ? { applyToRunning: true } : {}) });
        } };
    });
    if (["codex", "claude"].includes(item.agentType) && openSharedFallback)
      entries.push({ label: t("Auto-switch settings"), group: "settings", run: openSharedFallback });
    return entries;
  }
  async function showChannelMenu(card) {
    if (card.rowChannel.disabled) return;
    if (!catalog || Date.now() - lastChannelRefresh >= 5000) {
      card.channelLoading = true; paintCard(card);
      const loaded = await loadChannels();
      card.channelLoading = false; paintCard(card);
      if (!loaded) { rowNote(card.rowCopy, t("Unable to load channels. Try again."), { error: true }); return; }
    }
    if (card.node.hidden || !card.node.isConnected) return;
    toggleRowMenu(card.rowChannel, t("Switch channel"), channelMenu(card), "start");
  }
  // When a row goes away under focus, focus moves to the next visible row, or
  // to the previous one at the end of the list.
  function focusNeighbour(card) {
    const rows = orderedCards().filter(other => other === card || !other.node.hidden), at = rows.indexOf(card);
    (rows[at + 1] || rows[at - 1])?.hit.focus({ preventScroll: true });
  }
  // A running window's guard is one switch for its own saved conversation.
  // Turning it off always works; turning it on also needs a CLI that supports
  // recovery. Stopped windows set it for their next launch in Details.
  function guardEntry(card) {
    const item = card.record;
    if (item.observation?.state !== "running") return null;
    const on = item.recover === true;
    const reason = isReadOnly() ? "" : card.windowGroup.request ? recoveredMessage : card.guardSaving ? "Saving recovery settings..." : !item.nativeSessionId ? "No saved conversation to guard yet."
      : !on && !item.canRecover ? "Native recovery is unavailable for this CLI version." : "";
    return { label: t("Recovery guard"), checked: on, disabled: isReadOnly() || Boolean(reason), title: reason ? t(reason) : "",
      run: () => setGuard(card, !on) };
  }
  async function setGuard(card, enabled) {
    if (card.guardSaving || isReadOnly()) return;
    const item = card.record;
    const id = `${item.agentType === "codex" ? "codex-cli" : item.agentType}:${item.nativeSessionId}`;
    let confirmed = false;
    card.guardSaving = true;
    rowNote(card.rowCopy, t("Saving recovery settings..."), { keep: true });
    try {
      const response = await setRecoverySessions({ sessionIds: [id], enabled, expectedRevisions: { [id]: item.revision } }, item.project);
      const result = response.results.find(entry => entry.id === id);
      if (result?.ok === true && typeof result.enabled === "boolean" && Number.isSafeInteger(result.revision) && result.revision > item.revision) {
        confirmed = true;
        const current = card.record;
        if (current.nativeSessionId === item.nativeSessionId && current.runId === item.runId && current.revision <= result.revision) {
          card.record = { ...current, recover: result.enabled, revision: result.revision };
          const portion = portions[item.agentType];
          portion.records = portion.records.map(row => terminalKey(row) === terminalKey(item) ? card.record : row);
          announce();
        }
        rowNote(card.rowCopy, `${t("Recovery guard")} · ${t(result.enabled ? "On" : "Off")}`);
      }
      else rowNote(card.rowCopy, t(recoveryMessages[result?.code] || "Recovery settings could not be saved. Refresh to check their current state."), { error: true });
    } catch {
      rowNote(card.rowCopy, t("Recovery settings could not be saved. Refresh to check their current state."), { error: true });
    } finally {
      card.guardSaving = false;
      paintCard(card);
      // A saved revision is already authoritative for this switch. Re-reading
      // every client's cards after each successful click only delays the next
      // operation. Unknown or rejected saves still reconcile this client.
      if (!confirmed) loadPortion(item.agentType, undefined, { fresh: true });
    }
  }
  // The menu and details share the same controls for each window.
  function cardMenu(card) {
    const item = card.record;
    const background = item.kind === "background";
    const observed = item.observation?.state;
    const active = ["running", "starting"].includes(observed);
    const renamable = !card.edit.hidden && !card.titleInput.disabled && !card.titleInput.closest("label").hidden;
    const renameReason = renamable || isReadOnly() ? "" : active ? "Rename after this window exits." : !observed || observed === "unknown" ? "Status is unconfirmed. Refresh status first." : "";
    return [
      { label: t("Details"), run: () => openDetails(card, card.rowMenu) },
      card.workEntry ? { label: t(card.ownedExpanded ? "Show less" : "Show tasks"), run: () => {
        card.ownedExpanded = !card.ownedExpanded;
        paintRow(card);
      } } : null,
      !background && !card.button.hidden && card.primaryKind !== "button" ? { label: card.button.textContent, disabled: card.button.disabled, title: card.button.title, run: () => card.button.click() } : null,
      !isReadOnly() && card.quit.request ? { label: t("Check exit receipt"), disabled: card.quit.busy,
        run: () => quitWindow(card, item) } : !isReadOnly() && item.nativeWindow?.canClose
        ? { label: t("Close this CLI…"), disabled: !pendingStore || card.quit.storageBlocked || !!card.open.request || card.configure.busy,
          run: () => toggleRowMenu(card.rowMenu, t("Close this CLI…"), [
            { label: t("Close {title}", { title: item.title }), danger: true, run: () => quitWindow(card, item) },
          ]) } : null,
      !background && item.agentType === "codex" && item.nativeSessionId && ["running", "exited"].includes(observed)
        && ["saved", "shared"].includes(item.session?.state) && !isReadOnly()
        ? { label: t("Recover a failed task…"), disabled: card.button.disabled || !!card.open.request || card.failedTaskChecking,
          run: () => inspectFailedTask(card) } : null,
      { label: t("Copy window ID"), run: () => copyIdentifier(item.id, card.rowCopy, t) },
      !background && CLI_CLIENTS.includes(item.agentType)
        ? chatReferenceAction({ claude: "claude", codex: "codex-cli", antigravity: "antigravity-cli" }[item.agentType],
          item.nativeSessionId, card.rowCopy, t) : null,
      item.nativeWindow?.canGroup || card.windowGroup.request ? { label: t("Window group…"),
        run: () => toggleRowMenu(card.rowMenu, t("Group on reopen"), windowGroupMenu(card)) } : null,
      background ? null : guardEntry(card),
      background ? null : { label: t("Rename…"), disabled: !renamable, title: renameReason ? t(renameReason) : "",
        run: () => focusIn(card, "settings", card.titleInput) },
      card.sessionButton.hidden || card.primaryKind === "session" ? null : { label: card.sessionButton.textContent, disabled: card.sessionButton.disabled,
        title: card.sessionButton.disabled ? card.sessionButton.title : "",
        run: () => card.sessionButton.click() },
      background || card.deleteButton.hidden ? null : { label: card.deleteButton.textContent, danger: true, disabled: card.deleteButton.disabled,
        title: card.deleteButton.title, run: () => requestCurrentDelete(card) },
    ];
  }

  function updateCard(record) {
    const key = terminalKey(record);
    let card = cards.get(key);
    if (card && record.revision < card.record.revision) return card;
    if (!card) {
      card = { record, open: {}, windowGroup: { pendingKey: `window-group:${terminalKey(record)}` }, configure: { pendingKey: `configure:${terminalKey(record)}` }, contactAction: { pendingKey: `native-contact:${terminalKey(record)}` }, sessionAction: { pendingKey: `session:${terminalKey(record)}` }, historyAction: { pendingKey: `history:${terminalKey(record)}` }, desktopAction: {}, takeover: {}, desktopDirty: false, dirty: false, channelId: "", revision: record.revision };
      card.quit = { pendingKey: `close:${terminalKey(record)}` };
      card.node = node("article", "terminal-window-card terminal-window-row");
      card.node.dataset.terminalId = record.id;
      // Shown by the shared filter pass, which knows the recent cut.
      card.node.hidden = true;
      card.node.dataset.project = record.project;
      card.node.setAttribute("role", "listitem");
      card.project = node("p", "terminal-window-project");
      const lead = node("div", "terminal-row-lead");
      const rowMain = node("div", "terminal-row-main");
      card.title = node("h4", "terminal-row-title");
      card.hit = node("button", "terminal-row-hit");
      card.hit.type = "button";
      card.hit.setAttribute("aria-haspopup", "dialog");
      card.hit.setAttribute("aria-controls", sheet.id);
      card.hit.setAttribute("aria-expanded", "false");
      card.hit.addEventListener("click", () => openDetails(card));
      card.title.append(card.hit);
      card.status = node("span", "terminal-window-status");
      card.indicator = node("span", "terminal-row-indicator");
      card.indicator.setAttribute("aria-hidden", "true");
      card.handle = node("button", "row-handle icon-button");
      card.handle.type = "button";
      const grip = node("i");
      grip.dataset.lucide = "grip-vertical";
      card.handle.append(grip);
      card.pick = createPick(() => panelKey(card.record), () => cardBatch(card));
      lead.append(card.pick, card.handle);
      card.handle.addEventListener("keydown", (event) => {
        const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
        if (!delta) return;
        event.preventDefault();
        moveCard(card, delta);
      });
      attachReorderDrag(card.handle, {
        container: $("#terminal-cards"), selector: ".terminal-window-card",
        keyOf: (item) => `terminal:${item.dataset.project}:${item.dataset.terminalId}`,
        onStart: () => { dragKey = panelKey(card.record); },
        onFinish: (target, after) => {
          const moving = panelKey(card.record);
          dragKey = null;
          const keys = visibleCards().map((entry) => panelKey(entry.record));
          if (target) saveTerminalOrder(terminalKey(card.record), insertKey(keys, moving, target, after));
          else applyOrder();
        },
      });
      card.identity = node("p", "terminal-window-identity");
      card.rowChannel = node("button", "text-action terminal-row-channel");
      card.rowChannel.type = "button";
      card.rowChannel.setAttribute("aria-haspopup", "menu");
      card.rowChannel.setAttribute("aria-expanded", "false");
      card.rowChannelName = node("span", "terminal-row-channel-name");
      const channelChevron = node("span", "channel-chevron"); channelChevron.setAttribute("aria-hidden", "true");
      card.rowChannel.append(card.rowChannelName, channelChevron);
      card.rowChannel.addEventListener("click", () => showChannelMenu(card));
      const rowStatus = node("div", "terminal-row-status");
      rowStatus.append(card.indicator, card.status);
      rowMain.append(card.title);
      lead.append(rowMain);
      card.rowWork = node("div", "terminal-row-work");
      card.rowWorkLink = node("button", "text-action terminal-row-work-link");
      card.rowWorkLink.type = "button";
      card.rowWorkLink.addEventListener("click", () => {
        const work = card.workEntry;
        if (work) openWork?.(work.project, work.id, card.rowWorkLink);
      });
      card.rowWorkText = node("span", "terminal-row-work-text");
      card.rowPending = node("span", "terminal-row-chip");
      card.rowDesktop = node("button", "terminal-row-chip");
      card.rowDesktop.type = "button";
      card.rowDesktop.addEventListener("click", () => openDetails(card, card.rowDesktop, "desktop"));
      card.rowWork.append(card.rowWorkLink, card.rowWorkText, card.rowPending, card.rowDesktop);
      rowMain.append(card.rowWork);
      card.rowTime = node("time", "terminal-row-time");
      card.rowPrimary = node("button", "text-action terminal-row-open");
      card.rowPrimary.type = "button";
      card.rowPrimary.addEventListener("click", () => card.primaryAction?.());
      const rowActivity = node("div", "terminal-row-activity");
      rowActivity.append(card.rowTime, card.rowPrimary);
      card.rowMenu = node("button", "icon-button terminal-row-menu", "⋯");
      card.rowMenu.type = "button";
      card.rowMenu.setAttribute("aria-haspopup", "menu");
      card.rowMenu.setAttribute("aria-expanded", "false");
      card.rowMenu.addEventListener("click", () => toggleRowMenu(card.rowMenu, t("Window actions for {title}", { title: card.record.title }), cardMenu(card)));
      card.rowFeedback = node("p", "terminal-row-feedback form-feedback");
      card.rowFeedback.setAttribute("role", "status");
      card.rowCopy = node("p", "terminal-row-feedback terminal-row-copy");
      card.rowCopy.hidden = true;
      card.rowOwned = node("div", "terminal-row-owned");
      card.rowRoute = node("div", "terminal-row-route");
      card.rowRoute.append(card.rowChannel);
      const rowFooter = node("div", "terminal-row-footer");
      const meta = node("div", "terminal-row-meta");
      meta.append(card.rowRoute, rowStatus);
      rowFooter.append(meta, rowActivity);
      card.node.append(lead, rowFooter, card.rowMenu, card.rowFeedback, card.rowCopy, card.rowOwned);
      card.detail = node("div", "terminal-window-detail");
      card.sections = {};
      const detailId = nextCardId++;
      for (const key of tabControls.keys()) {
        const section = node("section", "terminal-sheet-panel");
        section.id = `terminal-panel-${detailId}-${key}`;
        section.dataset.terminalTab = key;
        section.setAttribute("role", "tabpanel");
        section.setAttribute("aria-labelledby", tabControls.get(key).id);
        card.sections[key] = section;
        card.detail.append(section);
      }
      card.detailStatus = node("p", "terminal-detail-status");
      card.detailTime = node("time", "terminal-detail-time");
      card.detailWorkTitle = node("button", "text-action terminal-detail-work-title");
      card.detailWorkTitle.type = "button";
      card.detailTaskLink = node("button", "text-action terminal-detail-task-link");
      card.detailTaskLink.type = "button";
      card.detailAction = node("button", "primary-button terminal-detail-action");
      card.detailAction.type = "button";
      card.guardSettings = node("button", "text-action"); card.guardSettings.type = "button";
      card.guardSettings.addEventListener("click", () => openRecovery?.(card.record));
      card.detailIdentity = node("p", "terminal-window-identity");
      card.savedChannel = node("p", "terminal-window-saved-channel");
      card.receiveState = node("p", "terminal-window-saved-channel");
      card.recoverState = node("p", "terminal-window-saved-channel");
      card.compactionState = node("p", "terminal-window-saved-channel");
      card.accessState = node("p", "terminal-window-saved-channel");
      card.backgroundHint = node("p", "terminal-window-saved-channel");
      card.startupHint = node("p", "form-feedback");
      card.startupHint.setAttribute("role", "status");
      card.cwd = node("p", "terminal-window-cwd");
      card.desktop = node("details", "terminal-window-edit");
      card.desktopSummary = node("summary");
      card.desktopSources = node("div", "terminal-linked-list");
      const desktopForm = node("form", "terminal-window-form");
      const desktopLabel = node("label", "terminal-field");
      card.desktopLabel = node("span");
      card.desktopInput = node("input");
      card.desktopInput.type = "text";
      card.desktopInput.placeholder = "codex://threads/…";
      card.desktopInput.maxLength = 200;
      card.desktopInput.addEventListener("input", () => { card.desktopDirty = true; card.desktopAction.message = null; paintCard(card); });
      desktopLabel.append(card.desktopLabel, card.desktopInput);
      card.desktopSave = node("button", "primary-button");
      card.desktopSave.type = "submit";
      card.desktopQueue = node("button", "text-action");
      card.desktopQueue.type = "button";
      card.desktopQueue.addEventListener("click", async () => {
        await submit(card.takeover, { project: card.record.project, expectedRevision: card.record.revision, threadId: card.record.desktopSource?.threadId },
          input => queueTerminalDesktop(card.record.id, input), result => {
            requireTerminalResult(result, card.record.id, card.record.project);
            card.record = result.terminal;
            card.takeover.message = null;
            card.desktopAction.message = result.action === "desktop_queued" ? "Takeover queued in this CLI. Follow its task receipts for completion."
              : "Delivery is unconfirmed. Check this CLI before sending another instruction.";
            card.desktopAction.failed = result.action !== "desktop_queued";
          }, () => paintCard(card));
        if (card.takeover.message) { card.desktopAction.message = card.takeover.message; card.desktopAction.failed = card.takeover.failed; }
        await loadTerminals();
      });
      card.desktopReceiveLabel = node("label", "terminal-checkbox-field");
      card.desktopReceive = node("input");
      card.desktopReceive.type = "checkbox";
      card.desktopReceiveCaption = node("span");
      card.desktopReceiveLabel.append(card.desktopReceive, card.desktopReceiveCaption);
      card.desktopReceive.addEventListener("change", () => { card.desktopDirty = true; paintCard(card); });
      card.desktopCopy = node("button", "text-action");
      card.desktopCopy.type = "button";
      card.desktopCopy.addEventListener("click", async () => {
        const source = card.record.desktopSource;
        if (!source || card.desktopCopy.disabled) return;
        const prompt = desktopTakeoverInstruction(source, t);
        try { await navigator.clipboard.writeText(prompt); feedback(card.desktopFeedback, "Takeover instruction copied. Paste it into this CLI."); }
        catch { feedback(card.desktopFeedback, "Unable to copy setup request.", true); }
      });
      card.desktopFeedback = node("p", "form-feedback");
      card.desktopFeedback.setAttribute("role", "status");
      const desktopActions = node("div", "terminal-window-actions");
      desktopActions.append(card.desktopSave);
      card.desktopTools = node("details", "terminal-disclosure terminal-desktop-tools");
      const desktopToolsSummary = node("summary", "", t("Conversation handoff"));
      desktopToolsSummary.dataset.i18n = "Conversation handoff";
      const handoffActions = node("div", "terminal-window-actions");
      handoffActions.append(card.desktopQueue, card.desktopCopy);
      card.desktopTools.append(desktopToolsSummary, handoffActions);
      desktopForm.append(desktopLabel, card.desktopReceiveLabel, desktopActions, card.desktopTools);
      desktopForm.addEventListener("submit", async event => {
        event.preventDefault();
        if (card.desktopSave.disabled) return;
        await saveDesktopContext(card, { project: card.record.project, expectedRevision: card.record.revision,
          threadLink: card.desktopInput.value.trim(),
          ...(card.record.agentType === "codex" && card.record.canAutoReceive ? { autoReceive: card.desktopReceive.checked } : {}) });
      });
      card.desktop.append(card.desktopSummary, card.desktopSources, desktopForm, card.desktopFeedback);
      card.related = node("details", "terminal-related terminal-run-details");
      card.feedbackPending = node("p", "muted");
      card.button = node("button", "text-action");
      card.button.type = "button";
      card.button.addEventListener("click", async () => {
        if (card.dirty && !["running", "starting"].includes(card.record.observation?.state)) return;
        await openCard(card);
      });
      card.edit = node("details", "terminal-window-edit");
      card.freshButton = node("button", "text-action", t("Continue task in a new session"));
      card.freshButton.type = "button";
      card.freshButton.dataset.i18n = "Continue task in a new session";
      card.freshButton.addEventListener("click", () => {
        if (card.failedTask && !card.freshButton.disabled && card.record.observation?.state === "exited") void openCard(card, card.failedTask);
      });
      card.sessionHint = node("p", "muted");
      card.editSummary = node("summary");
      card.form = node("form", "terminal-window-form");
      const field = (text, input) => {
        const label = node("label", "terminal-field");
        const caption = node("span", "", t(text));
        caption.dataset.i18n = text;
        label.append(caption, input);
        return label;
      };
      card.channel = node("select");
      card.channel.required = true;
      card.model = node("input");
      card.model.type = "text";
      card.model.maxLength = 120;
      card.modelOptions = node("datalist");
      card.modelOptions.id = `model-options-${record.id}`;
      card.model.setAttribute("list", card.modelOptions.id);
      card.modelFeedback = node("span", "muted");
      card.modelFeedback.hidden = true;
      card.modelFeedback.setAttribute("role", "status");
      card.model.addEventListener("focus", async () => {
        const key = card.modelTarget;
        if (!key || card.modelRead === key) return;
        card.modelRead = key;
        feedback(card.modelFeedback, t("Loading models…"));
        try {
          const item = card.record;
          const result = await readTerminalModels(item.id, { project: item.project, sessionId: item.nativeSessionId,
            expectedRevision: item.revision, requestId: crypto.randomUUID() });
          if (card.modelTarget !== key || result.sessionId !== item.nativeSessionId) return;
          card.modelOptions.replaceChildren(...result.models.map(model => {
            const option = node("option");
            option.value = model.id;
            option.label = model.name || model.id;
            return option;
          }));
          feedback(card.modelFeedback, result.models.length ? "" : t("No models reported by this session."));
        } catch (error) {
          if (card.modelTarget !== key) return;
          card.modelRead = null;
          feedback(card.modelFeedback, t(error.code === "agy_sign_in_required" ? "Open this agy window and sign in to Google." : "Could not read this session’s models."), true);
        }
      });
      card.effort = node("select");
      card.effortHint = node("p", "muted");
      card.effortHint.id = `terminal-effort-hint-${record.id}`;
      card.effort.setAttribute("aria-describedby", card.effortHint.id);
      card.permissionMode = node("select");
      card.sandbox = node("select");
      card.approvalPolicy = node("select");
      card.startup = createStartupOptions(t, { compact: true });
      card.titleInput = node("input");
      card.titleInput.type = "text";
      card.titleInput.maxLength = 160;
      card.titleInput.required = true;
      card.titleInput.addEventListener("input", () => { card.titleDirty = true; });
      card.titleInput.addEventListener("change", () => { card.titleDirty = true; });
      card.titleHint = node("p", "muted");
      card.titleHint.id = `terminal-title-hint-${record.id}`;
      card.titleInput.setAttribute("aria-describedby", card.titleHint.id);
      card.autoReceive = node("input");
      card.autoReceive.type = "checkbox";
      card.receiveField = node("label", "terminal-receive-option");
      const receiveCaption = node("span", "", t("Notify the AI about new tasks"));
      receiveCaption.dataset.i18n = "Notify the AI about new tasks";
      card.receiveField.append(card.autoReceive, receiveCaption);
      card.receiveHint = node("p", "muted");
      card.receiveDetail = node("details", "terminal-options terminal-receive-detail");
      const receiveSummary = node("summary", "", t("How task reminders work"));
      receiveSummary.dataset.i18n = "How task reminders work";
      const receiveBody = node("p", "muted", t("While this Claude session is idle, CLI Link checks locally for new work and messages and asks the session to handle new items. A reminder does not confirm that the agent picked up the task or read the message."));
      receiveBody.dataset.i18n = "While this Claude session is idle, CLI Link checks locally for new work and messages and asks the session to handle new items. A reminder does not confirm that the agent picked up the task or read the message.";
      card.receiveDetail.append(receiveSummary, receiveBody);
      card.recover = node("input");
      card.recover.type = "checkbox";
      card.recoverField = node("label", "terminal-receive-option");
      const recoverCaption = node("span", "", t("Continue a turn this window lost to a provider error"));
      recoverCaption.dataset.i18n = "Continue a turn this window lost to a provider error";
      card.recoverField.append(card.recover, recoverCaption);
      card.recoverHint = node("p", "muted");
      card.channelDiagnostics = node("input"); card.channelDiagnostics.type = "checkbox";
      card.diagnosticsField = node("label", "terminal-receive-option");
      const diagnosticsCaption = node("span", "", t("Record channel metadata")); diagnosticsCaption.dataset.i18n = "Record channel metadata";
      card.diagnosticsField.append(card.channelDiagnostics, diagnosticsCaption);
      card.diagnosticsHint = node("p", "muted");
      card.autoCompactTokens = node("input");
      card.autoCompactTokens.type = "number";
      card.autoCompactTokens.min = "100000";
      card.autoCompactTokens.max = "1000000";
      card.autoCompactTokens.step = "1";
      card.autoCompactTokens.placeholder = t("Native default");
      card.autoCompactTokens.dataset.i18nPlaceholder = "Native default";
      card.compactionField = field("Auto-compaction window (tokens)", card.autoCompactTokens);
      card.compactionHint = node("p", "muted");
      card.compactionHint.dataset.i18n = "Leave blank for CLI defaults; 100,000–1,000,000 tokens. Codex uses a launch override; Claude environment overrides and compaction disables still apply.";
      card.compactionHint.textContent = t(card.compactionHint.dataset.i18n);
      card.compactionHint.id = `terminal-compaction-hint-${record.id}`;
      card.autoCompactTokens.setAttribute("aria-describedby", card.compactionHint.id);
      card.save = node("button", "primary-button terminal-confirm");
      card.save.type = "submit";
      card.draftStatus = node("p", "terminal-draft-status");
      card.draftStatus.setAttribute("role", "status");
      card.cancel = node("button", "text-action", t("Discard changes"));
      card.cancel.type = "button";
      card.cancel.dataset.i18n = "Discard changes";
      card.cancel.addEventListener("click", () => {
        if (card.configure.busy || card.configure.uncertain) return;
        card.dirty = false;
        card.titleDirty = false;
        card.configure.message = null;
        paintCard(card);
      });
      const actions = node("div", "terminal-window-actions");
      actions.append(card.save, card.cancel);
      card.channelHint = node("p", "muted terminal-settings-note");
      const mainSettings = node("div", "terminal-settings-primary");
      const channelField = field("Channel", card.channel);
      const titleField = field("Window title", card.titleInput);
      const permissionField = field("Permissions", card.permissionMode);
      for (const item of [channelField, titleField, permissionField, card.effortHint, card.titleHint]) item.classList.add("terminal-field-wide");
      channelField.append(card.channelHint);
      const modelField = field("Model", card.model);
      modelField.append(card.modelOptions, card.modelFeedback);
      mainSettings.append(channelField, modelField, field("Effort", card.effort), card.effortHint,
        permissionField, field("Sandbox", card.sandbox), field("Approval policy", card.approvalPolicy), titleField, card.titleHint);
      card.moreSettings = node("details", "terminal-disclosure terminal-settings-more");
      const moreSummary = node("summary", "", t("More settings"));
      moreSummary.dataset.i18n = "More settings";
      const moreFields = node("div", "terminal-settings-extra");
      moreFields.append(card.receiveField, card.receiveHint, card.receiveDetail, card.recoverField, card.recoverHint,
        card.startup.root, card.compactionField, card.compactionHint, card.diagnosticsField, card.diagnosticsHint);
      card.moreSettings.append(moreSummary, moreFields);
      card.form.append(mainSettings, card.moreSettings, card.draftStatus, actions);
      const changed = () => {
        if (changesAccount(card.channelId, card.channel.value))
          card.model.value = card.channel.value === savedSelection(card.record) ? card.record.model ?? "" : "";
        card.channelId = card.channel.value;
        if (!diagnosticsAvailable(card.record.agentType, card.channelId)) card.channelDiagnostics.checked = false;
        card.dirty = card.channelId !== savedSelection(card.record) || (!card.record.canHotSwitch &&
          (card.model.value.trim() !== (card.record.model ?? "") || card.titleDirty
            || ["effort", "permissionMode", "sandbox", "approvalPolicy"].some(field => (card[field].value || null) !== (card.record[field] ?? null))
            || card.autoReceive.checked !== (card.record.autoReceive === true)
            || card.recover.checked !== (card.record.recover === true)
            || card.channelDiagnostics.checked !== (card.record.channelDiagnostics === true)
            || JSON.stringify(card.startup.read()) !== JSON.stringify(card.record.startup ?? { mode: "manual", trustWorkspace: false, skipWelcome: false, useWindowsSandbox: false, confirmFullAccess: false })
            || (card.record.canConfigureCompaction && (card.autoCompactTokens.value.trim() ? Number(card.autoCompactTokens.value) : null) !== (card.record.autoCompactTokens ?? null))));
        card.configure.message = null;
        card.open.message = null;
        paintCard(card);
      };
      card.form.addEventListener("input", changed);
      card.form.addEventListener("change", changed);
      card.form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (card.save.disabled) return;
        card.open.message = null;
        const settings = card.record.canHotSwitch ? { applyToRunning: true }
          : { model: card.model.value.trim() || null,
            ...(card.titleDirty ? { title: card.titleInput.value.trim() } : {}),
            effort: card.effort.value || null,
            startup: card.startup.read(),
            ...(["claude", "antigravity"].includes(card.record.agentType) ? { permissionMode: card.permissionMode.value || null }
              : card.record.agentType === "codex" ? { sandbox: card.sandbox.value || null, approvalPolicy: card.approvalPolicy.value || null } : {}),
            ...(card.record.canAutoReceive ? { autoReceive: card.autoReceive.checked } : {}),
            ...(card.record.canRecover ? { recover: card.recover.checked } : {}),
            ...(diagnosticsClient(card.record.agentType) ? { channelDiagnostics: card.channelDiagnostics.checked } : {}),
            ...(card.record.canConfigureCompaction ? { autoCompactTokens: card.autoCompactTokens.value.trim() ? Number(card.autoCompactTokens.value) : null } : {}),
            ...(card.titleDirty && card.record.session?.state === "shared" && card.sessionVersion ? { expectedSessionVersion: card.sessionVersion } : {}) };
        await saveConfiguration(card, { project: card.record.project, expectedRevision: card.revision, ...channelSelection(card.channelId), ...settings });
      });
      card.edit.append(card.editSummary, card.form);
      card.liveCompaction = node("form", "terminal-window-form");
      card.liveCompactInput = node("input");
      Object.assign(card.liveCompactInput, { type: "number", min: "100000", max: "1000000", step: "1", placeholder: t("Native default") });
      card.liveCompactInput.dataset.i18nPlaceholder = "Native default";
      card.liveCompactSave = node("button", "primary-button terminal-confirm", t("Apply")); card.liveCompactSave.type = "submit";
      card.liveCompactStatus = node("p", "form-feedback"); card.liveCompactStatus.setAttribute("role", "status");
      card.liveCompaction.append(field("Auto-compaction window (tokens)", card.liveCompactInput), card.liveCompactSave, card.liveCompactStatus);
      card.liveCompactInput.addEventListener("input", () => {
        card.liveCompactDirty = true;
        paintCard(card);
      });
      card.liveCompaction.addEventListener("submit", async event => {
        event.preventDefault();
        if (card.liveCompactSave.disabled) return;
        await saveConfiguration(card, { project: card.record.project, expectedRevision: card.record.revision,
          applyToRunning: true, autoCompactTokens: card.liveCompactInput.value.trim() ? Number(card.liveCompactInput.value) : null });
      });
      // Native contact is its own stopped-window action; saving settings never sends it.
      card.contact = node("details", "terminal-window-edit");
      card.contactSummary = node("summary");
      card.contactDetail = node("p", "muted");
      card.contactReason = node("p", "muted");
      card.contactHint = node("p", "muted");
      card.contactOn = node("button", "text-action");
      card.contactOff = node("button", "text-action");
      const contactActions = node("div", "terminal-window-actions");
      for (const [button, enabled] of [[card.contactOn, true], [card.contactOff, false]]) {
        button.type = "button";
        button.addEventListener("click", () => { if (!button.disabled) setNativeContact(card, enabled); });
        contactActions.append(button);
      }
      card.contactFeedback = node("p", "form-feedback");
      card.contactFeedback.setAttribute("role", "status");
      card.contact.append(card.contactSummary, card.contactDetail, card.contactReason, card.contactHint, contactActions, card.contactFeedback);
      card.feedback = node("p", "form-feedback");
      card.feedback.setAttribute("role", "status");
      card.sessionManager = node("details", "terminal-window-edit");
      card.sessionSummary = node("summary");
      card.sessionStatus = node("p", "terminal-session-status");
      card.sessionId = node("code", "terminal-session-id");
      card.sessionHelp = node("p", "muted");
      card.sessionInfo = node("details", "terminal-disclosure terminal-session-info");
      const sessionInfoSummary = node("summary", "", t("Conversation information"));
      sessionInfoSummary.dataset.i18n = "Conversation information";
      card.sessionInfo.append(sessionInfoSummary, card.sessionId, card.sessionHelp);
      card.sessionButton = node("button", "text-action");
      card.sessionButton.type = "button";
      card.deleteButton = node("button", "text-action danger-action");
      card.deleteButton.type = "button";
      card.deleteButton.addEventListener("click", () => requestCurrentDelete(card));
      card.sessionFeedback = node("p", "form-feedback");
      card.sessionFeedback.setAttribute("role", "status");
      card.sessionButton.addEventListener("click", async () => {
        if (card.sessionButton.disabled) return;
        // Presentation archive for a window without a shared conversation: it
        // only hides the card, so it needs no native confirmation step.
        if (!usesNativeArchive(card.record) && !card.sessionAction.request) {
          if (panel.isBusy("terminals")) return;
          const hide = !isArchived(panel.state, "terminals", panelKey(card.record));
          // From the row menu, focus is on this row; it moves to a neighbour
          // when the row goes away.
          const fromRow = card.node.contains(document.activeElement);
          if (await panel.archive("terminals", panelKey(card.record), hide)) {
            feedback($("#terminal-panel-feedback"), "");
            feedback($("#terminal-notice"), hide ? "Window hidden here. Enable Show archived to restore it." : "Window restored.");
          }
          paintCard(card);
          paintWindowCounts();
          if (fromRow && card.node.hidden) focusNeighbour(card);
          return;
        }
        const action = card.record.session?.state === "archived" ? "restore" : "archive";
        await submit(card.sessionAction, { project: card.record.project, expectedRevision: card.record.revision,
          sessionId: card.record.nativeSessionId, expectedSessionVersion: card.record.session?.version, action }, (input) => manageTerminalSession(card.record.id, input), (result) => {
          requireTerminalResult(result, card.record.id, card.record.project);
          if (result.action !== (card.sessionAction.request.action === "archive" ? "session_archived" : "session_restored")) throw uncertainResponse();
          card.sessionAction.message = result.action === "session_archived" ? "Conversation archived." : "Conversation restored.";
          feedback($("#terminal-notice"), card.sessionAction.message);
          card.configure.message = null;
          card.open.message = null;
          card.record = result.terminal;
        }, () => paintCard(card));
        await loadPortion(card.record.agentType, undefined, { fresh: true });
      });
      // Keep the original action elements and request state inside the sheet.
      const cardActions = node("div", "terminal-window-actions terminal-card-actions");
      cardActions.append(card.sessionButton, card.deleteButton);
      card.sessionManager.append(card.sessionSummary, card.sessionStatus);
      card.history = createSessionHistory({ t, record: () => card.record, actionState: () => card.historyAction,
        canResume: () => compatible(card.record.agentType).some(channel => channel.id === card.record.selectedChannelId),
        disabled: () => isReadOnly() || card.dirty || !!card.open.request || !!card.configure.request || !!card.windowGroup.request || !!card.contactAction.request || !!card.sessionAction.request
          || !["idle", "exited"].includes(card.record.observation?.state),
        perform: async (action, session) => {
          const input = { project: card.record.project, expectedRevision: card.record.revision, sessionId: session.id,
            expectedSessionVersion: session.version, ...(action === "open" ? {} : { action }),
            ...(action === "delete" ? { confirmSessionId: session.id, removeEmptyWindow: true } : {}) };
          await submit(card.historyAction, input, value => action === "open" ? openTerminal(card.record.id, value) : manageTerminalSession(card.record.id, value), result => {
            requireTerminalResult(result, card.record.id, card.record.project);
            const expected = { archive: "session_archived", restore: "session_restored", delete: "session_deleted" }[card.historyAction.request.action];
            if (expected && result.action !== expected) throw uncertainResponse();
            if (!result.windowRemoved) card.record = result.terminal;
            card.historyAction.message = result.action === "session_deleted"
              ? deletionMessage(result)
              : result.action === "session_archived" ? "Conversation archived." : result.action === "session_restored" ? "Conversation restored." : "Window action submitted.";
          }, () => paintCard(card));
          if (action === "open") await loadTerminals();
          else await loadPortion(card.record.agentType, undefined, { fresh: true });
        } });
      const overviewActions = node("div", "terminal-window-actions terminal-overview-actions");
      overviewActions.append(card.detailAction, card.button, card.freshButton, card.detailTaskLink);
      card.runDetails = node("details", "terminal-run-details");
      const runSummary = node("summary", "", t("Window information"));
      runSummary.dataset.i18n = "Window information";
      card.runDetails.append(runSummary, card.detailIdentity, card.cwd, card.project, card.accessState, card.receiveState, card.recoverState, card.detailTime);
      card.guardNotice = node("div", "terminal-guard-notice");
      const activitySummary = node("div", "terminal-detail-activity-summary");
      activitySummary.append(card.detailWorkTitle, card.detailStatus, overviewActions);
      card.sections.overview.classList.add("terminal-overview");
      card.sections.overview.append(activitySummary, card.savedChannel,
        card.guardNotice, card.startupHint, card.sessionHint, card.backgroundHint, card.compactionState,
        card.feedbackPending, card.related, card.runDetails);
      card.sections.settings.append(card.guardSettings);
      card.sections.settings.append(card.edit, card.liveCompaction);
      card.sections.settings.append(card.contact);
      card.sections.desktop.append(card.desktop);
      card.sections.sessions.append(card.sessionManager);
      // Background runs have no conversation tab, but their panel archive is
      // still available in Overview with the same running/read-only guards.
      const sessionActionSection = record.kind === "background" ? card.sections.overview : card.sections.sessions;
      sessionActionSection.append(cardActions, card.sessionFeedback);
      card.sections.sessions.append(card.sessionInfo, card.history.element);
      card.diagnostics = createDiagnosticRecords({ t, load: () => readTerminalDiagnostics(card.record.id, card.record.project) });
      card.sections.diagnostics.append(card.diagnostics.element);
      card.detail.prepend(card.feedback);
      cards.set(key, card);
      $("#terminal-cards").append(card.node);
    }
    card.record = record;
    card.editSummary.textContent = t("Next launch settings");
    paintCard(card);
    return card;
  }

  // Reordering moves the existing card nodes, so open forms, drafts and focus
  // survive a sort change or a refresh.
  function applyOrder() {
    if (dragKey) return;
    const container = $("#terminal-cards");
    const focused = container.contains(document.activeElement) ? document.activeElement : null;
    const empty = $("#terminal-cards .terminal-empty");
    let position = container.firstElementChild;
    for (const { node: row } of displayOrder()) {
      if (!row || row.parentElement !== container) continue;
      if (row === position) position = position.nextElementSibling;
      else container.insertBefore(row, position);
    }
    if (empty && empty !== container.lastElementChild) container.append(empty);
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    $("#terminal-reorder-hint").hidden = sortMode(panel.state, "terminals") !== "manual" || isReadOnly();
    $("#terminal-sort").value = sortMode(panel.state, "terminals");
    $("#terminal-sort").disabled = isReadOnly() || panel.isBusy("terminals");
    // The drag handles are drawn with the shared icon set.
    renderIcons(container);
  }

  function paintCreateContext(project) {
    const context = $("#terminal-create-context");
    if (!context || typeof project !== "string") return;
    context.textContent = project ? t("Space: {project}", { project }) : "";
    context.hidden = !project;
  }
  // Replaces one client's cards with its newest list. A card with a request in
  // flight or an unsaved edit stays until that settles.
  function syncPortionCards(key, records) {
    const ids = new Set(records.map(terminalKey));
    for (const item of records) {
      // Other clients still supply current work links and approvals, without
      // constructing their window rows and detail forms until they are shown.
      if (cards.has(terminalKey(item)) || visible && inScope(item)) updateCard(item).portion = key;
    }
    for (const [id, card] of cards) if (card.portion === key && !ids.has(id) && !pendingCard(card) && !card.dirty && !card.desktopDirty && !card.liveCompactDirty) {
      if (selectedCard === card) closeDetails();
      if (!batch.running) batch.selected.delete(panelKey(card.record));
      card.confirmDelete?.dialog.close();
      card.node.remove();
      cards.delete(id);
    }
  }
  function syncScopeCards() {
    let mounted = false;
    if (visible) for (const key of scopeClients()) for (const record of portions[key].records) {
      if (inScope(record) && !cards.has(terminalKey(record))) {
        updateCard(record).portion = key;
        mounted = true;
      }
    }
    for (const [id, card] of cards) {
      if (visible && inScope(card.record) || pendingCard(card) || card.dirty || card.desktopDirty || card.liveCompactDirty
        || batch.selected.has(panelKey(card.record)) || selectedCard === card && detailShell.pinned) continue;
      if (selectedCard === card) closeDetails(false);
      if (card.rowMenu?.getAttribute("aria-expanded") === "true") closeRowMenu();
      card.confirmDelete?.dialog.close();
      card.node.remove();
      cards.delete(id);
    }
    return mounted;
  }
  // One client's most recently used windows. A read that already covers this
  // length is shared; a newer read replaces an older one, whose late result is
  // dropped.
  function loadPortion(key, limit = portions[key].limit, { fresh = false } = {}) {
    const portion = portions[key];
    if (!fresh && portion.request && portion.requestLimit >= limit) return portion.request;
    const sequence = ++portion.sequence;
    portion.requestLimit = limit;
    portion.request = request(`/api/terminals?scope=all&client=${key}&limit=${limit}`).then((result) => {
      if (sequence !== portion.sequence) return true;
      const previous = new Map(portion.records.map(item => [terminalKey(item), item]));
      const records = (Array.isArray(result?.terminals) ? result.terminals : []).map(item => {
        const saved = previous.get(terminalKey(item));
        return saved && saved.revision > item.revision ? saved : item;
      });
      const changed = records.some(item => {
        const before = previous.get(terminalKey(item));
        return before && (before.nativeSessionId !== item.nativeSessionId || before.session?.state !== item.session?.state);
      });
      const publish = !portion.loadedAt || portion.failed || portion.blocking || JSON.stringify(records) !== JSON.stringify(portion.records);
      Object.assign(portion, { records: publish ? records : portion.records, limit, loadedAt: Date.now(), hasMore: result?.hasMore === true, failed: null, blocking: false });
      if (changed) onSessionsChanged(key);
      paintCreateContext(result?.project);
      // The page learns the windows first, so each card paints with the work
      // placed on it now.
      if (publish) announce();
      // An earlier read can see a deletion while its card still awaits the
      // receipt. Reconcile the confirmed action even if the list is identical.
      if (publish || fresh) syncPortionCards(key, records);
      return true;
    }, (error) => {
      if (sequence !== portion.sequence) return true;
      portion.failed = error;
      announce();
      // This client's cards stay, marked with when they were read, but no
      // longer show work they can't prove.
      for (const card of cards.values()) if (card.portion === key) paintCard(card);
      return false;
    }).finally(() => {
      if (sequence !== portion.sequence) return;
      Object.assign(portion, { request: null, requestLimit: 0, blocking: false });
      applyOrder();
      applyFilters();
    });
    return portion.request;
  }
  // The current scope first, at the length it shows. Complete cards are loaded
  // only for a visible client; the small activity projection spans all clients.
  function loadActivity() {
    if (activityRequest) return activityRequest;
    activityRequest = request("/api/terminals?scope=all&projection=activity").then(result => {
      if (!Array.isArray(result?.terminals)) throw uncertainResponse();
      const changed = activityFailed || JSON.stringify(result.terminals) !== JSON.stringify(activityRecords);
      if (changed) activityRecords = result.terminals;
      activityFailed = false;
      if (changed) announce();
      return true;
    }).catch(() => {
      activityFailed = true;
      announce();
      return false;
    }).finally(() => { activityRequest = null; });
    return activityRequest;
  }
  async function loadTerminals({ reuseFresh = false, foregroundOnly = false } = {}) {
    const scope = visible ? scopeClients() : selectedCard ? [selectedCard.portion || selectedCard.record.agentType] : [];
    const read = (key, limit = portions[key].limit, reuse = reuseFresh) => reuse && portions[key].loadedAt
      && !portions[key].failed && !portions[key].blocking && portions[key].limit >= limit
      && Date.now() - portions[key].loadedAt < FRESH_MS ? portions[key].request ?? Promise.resolve(true) : loadPortion(key, limit);
    const first = Promise.all(scope.map((key) => read(key, Math.max(shownLimit, portions[key].limit))));
    if (foregroundOnly && scope.length && !activityRecords && !activityRequest) {
      let started = false;
      const fallback = setTimeout(() => { started = true; loadActivity(); }, 1000);
      const results = await first.finally(() => { clearTimeout(fallback); if (!started) loadActivity(); });
      return results.every((result) => result !== false);
    }
    const activity = loadActivity();
    const results = await first;
    return (foregroundOnly || await activity) && results.every((result) => result !== false);
  }
  // Activity remains authoritative for global status. A newer action receipt
  // must survive an older read; full native details belong to their own client.
  function announce() {
    const current = currentClients();
    const full = current.flatMap(key => portions[key].records);
    if (activityRecords && !activityFailed) {
      const byId = new Map(full.map(item => [terminalKey(item), item]));
      const listed = new Set(activityRecords.map(terminalKey));
      const windows = activityRecords.map(item => {
        const card = byId.get(terminalKey(item));
        if (!card) return item;
        if (card.revision > item.revision) return card;
        if (item.revision > card.revision || card.runId !== item.runId || card.nativeSessionId !== item.nativeSessionId) return item;
        return { ...card, ...item, title: card.title || item.title };
      });
      windows.push(...full.filter(item => !listed.has(terminalKey(item))));
      onTerminals(windows, { complete: true });
    } else onTerminals(full.length ? full : null, { complete: false });
  }
  // A failed read never empties a list it already showed: the old list stays,
  // labelled with when it was read.
  function paintLoadErrors() {
    const lines = scopeClients().filter((key) => portions[key].failed).map((key) => {
      const { failed, loadedAt } = portions[key];
      const values = { client: CLIENT_NAMES[key], message: failed.message || failed.code || "", time: loadedAt ? formatTime(new Date(loadedAt).toISOString()) : "" };
      return loadedAt ? t("{client}: refresh failed ({message}). Showing the list read at {time}.", values)
        : t("{client}: windows could not be read ({message}).", values);
    });
    feedback($("#terminal-error"), lines.join(" "), lines.length > 0);
  }
  function paintWindowCounts() {
    // The read errors follow the scope, like the counts.
    paintLoadErrors();
    // Counts follow the latest lists, including clients whose DOM is not
    // mounted. Retained drafts/requests keep their original row state.
    const values = knownCards().filter(card => !isGone(card.record));
    const scope = scopeClients();
    const waiting = scope.filter((key) => !portionReady(key) && !portions[key].failed);
    // A client whose list could not be read is unknown, never zero: its counts
    // wait and the list never says it has no windows.
    const unknown = scope.filter((key) => !portionReady(key) && portions[key].failed);
    const desktopWaiting = desktopInScope() && !externalReady;
    const ready = panel.loaded && !waiting.length && !unknown.length && !desktopWaiting;
    const scoped = values.filter((card) => inScope(card.record) && portionReady(card.portion || card.record.agentType));
    const active = scoped.filter((card) => !hiddenCard(card.record));
    const desktopRows = desktopInScope() && externalReady ? externalRows : [];
    if (visible) $("#result-count").textContent = ready ? t("{count} windows", { count: listState.shown }) : t("Loading windows...");
    for (const control of filterControls) {
      const { button, caption, count, kind, key, label } = control;
      const source = kind === "client" ? values.filter(card => !hiddenCard(card.record)) : key === "archived" ? scoped : active;
      // Status counts include the Desktop chats listed in this scope.
      const total = source.filter(card => kind === "status" ? matchesStatus(card.record, key) : key === "all" || clientOf(card.record) === key).length
        + (kind !== "status" ? 0 : desktopRows.filter(row => key === "archived" ? row.archived : !row.archived && (key === "all" || key === row.status)).length);
      caption.textContent = t(label);
      // A Desktop chat never exits, so the Desktop scope has no Exited filter.
      if (kind === "status" && key === "exited") button.hidden = clientFilter === "desktop";
      const countReady = kind === "status" ? ready : panel.loaded &&
        (CLI_CLIENTS.includes(key) ? portionReady(key) : CLI_CLIENTS.every(portionReady));
      count.textContent = countReady ? String(total) : "…";
      count.hidden = kind !== "status" || key !== "attention" || ready && total === 0;
      button.setAttribute("aria-pressed", String((kind === "status" ? statusFilter : clientFilter) === key));
      button.setAttribute("aria-label", count.hidden ? t(label) : `${t(label)} · ${count.textContent}`);
    }
    for (const container of [filterbar, railElement].filter(Boolean)) {
      for (const heading of container.querySelectorAll(".terminal-filter-heading")) {
        heading.textContent = t(heading.dataset.i18n);
        heading.parentElement.setAttribute("aria-label", heading.textContent);
      }
    }
    fleet.setAttribute("aria-label", t("Windows"));
    terminalList.setAttribute("aria-label", t("Windows"));
    const empty = $("#terminal-cards .terminal-empty");
    if (empty) {
      // A client still reading says so at the end of the list, even while
      // another client's rows already show; it is never counted as zero.
      const names = [...waiting.map((key) => CLIENT_NAMES[key]), ...(desktopWaiting ? [CLIENT_NAMES.desktop] : [])];
      const anyRows = scoped.length > 0 || desktopRows.length > 0;
      const anyActive = active.length > 0 || desktopRows.some((row) => !row.archived);
      empty.hidden = !names.length && (listState.shown > 0 || unknown.length > 0);
      empty.classList.toggle("loading", names.length > 0);
      empty.textContent = names.length ? t("Reading {clients}...", { clients: names.join(" · ") })
        : !anyRows ? t("No windows yet.")
        : anyActive || query.trim() || statusFilter !== "all" || projectFilter ? t("No windows match these filters.")
        : t("No visible windows. Show archived to restore them.");
    }
    paintOlder(ready);
  }
  // The end of the list: more windows of this scope, older native conversations
  // and the count of windows whose conversation CCS deleted. Exact older counts
  // are not shown: the server total also counts archived and deleted shells.
  let historyOpen = false;
  function paintOlder(ready) {
    const footer = $("#terminal-older");
    if (!footer) return;
    const scope = scopeClients();
    const more = $("#terminal-more"), history = $("#terminal-history"), note = $("#terminal-history-note"), gone = $("#terminal-gone");
    const searching = Boolean(query.trim());
    // More rows than shown (Desktop chats included), or a CLI with older windows to read.
    more.hidden = !ready || !(!searching && listState.matched > listState.shown || scope.some((key) => portions[key].hasMore));
    // Only a read further back holds the button; a routine refresh does not.
    more.disabled = scope.some((key) => portions[key].request && portions[key].requestLimit > portions[key].limit);
    more.textContent = t("Show {count} more", { count: MORE_STEP });
    history.hidden = !onHistory || ["desktop", "antigravity"].includes(clientFilter);
    history.textContent = t(historyOpen ? "Hide older conversations" : "Older conversations");
    history.setAttribute("aria-expanded", String(historyOpen));
    note.hidden = clientFilter !== "desktop";
    note.textContent = t("Older Codex Desktop chats stay in Codex Desktop.");
    gone.hidden = !(showArchived() && listState.gone > 0);
    gone.textContent = t("{count} windows: conversation deleted outside CLI Link.", { count: listState.gone });
    footer.hidden = !visible || more.hidden && history.hidden && note.hidden && gone.hidden;
  }
  function setHistory(open) {
    const next = Boolean(open && onHistory && !["desktop", "antigravity"].includes(clientFilter));
    if (next === historyOpen) return paintOlder(true);
    historyOpen = next;
    onHistory?.(historyOpen);
    paintWindowCounts();
  }
  $("#terminal-more")?.addEventListener("click", async () => {
    shownLimit += MORE_STEP;
    applyFilters();
    await Promise.all(scopeClients().filter((key) => portions[key].hasMore).map((key) => loadPortion(key, shownLimit)));
  });
  $("#terminal-history")?.addEventListener("click", () => setHistory(!historyOpen));

  // Batch archive and restore. Selecting a row locks the identity its action
  // needs: the window revision and session version, or the Desktop binding and
  // its request id. A run handles rows one at a time and keeps each result, so
  // a partial run says exactly which rows changed. It never stops a CLI, never
  // deletes and never retries an unconfirmed request by itself.
  function cardBatch(card) {
    const item = card.record;
    const native = usesNativeArchive(item);
    const restore = hiddenCard(item);
    if (isReadOnly()) return { reason: "Read-only" };
    if (pendingCard(card) || card.sessionAction.uncertain) return { reason: "A request for this window is still unconfirmed." };
    if (native && !item.canManageSession) return { reason: "This conversation can't be managed here." };
    if (!restore && !["idle", "exited"].includes(item.observation?.state)) return { reason: "Close this window before archiving it." };
    if (card.sessionButton.hidden || card.sessionButton.disabled) return { reason: "Finish this window's open edit or action first." };
    const title = card.hit.textContent || item.title || item.id;
    const lock = native
      ? { project: item.project, expectedRevision: item.revision, sessionId: item.nativeSessionId, expectedSessionVersion: item.session?.version, action: restore ? "restore" : "archive" }
      : { key: panelKey(item), hide: !restore };
    return { restore, title, run: () => runCardBatch(card, native, lock) };
  }
  async function runCardBatch(card, native, lock) {
    if (card.sessionAction.request || card.sessionAction.busy) return { ok: false, message: "Another request for this window is in progress." };
    if (!native) {
      if (panel.isBusy("terminals")) return { ok: false, message: "The window list is saving. Try again shortly." };
      const saved = await panel.archive("terminals", lock.key, lock.hide);
      paintCard(card);
      return saved ? { ok: true } : { ok: false, message: "Not saved. Refresh and try again." };
    }
    let confirmed = false;
    // The single-item path: same revision and session checks, same pending
    // request, and an unconfirmed result stays unconfirmed on the window.
    await submit(card.sessionAction, lock, (input) => manageTerminalSession(card.record.id, input), (result) => {
      requireTerminalResult(result, card.record.id, card.record.project);
      if (result.action !== (card.sessionAction.request.action === "archive" ? "session_archived" : "session_restored")) throw uncertainResponse();
      card.sessionAction.message = result.action === "session_archived" ? "Conversation archived." : "Conversation restored.";
      card.record = result.terminal;
      confirmed = true;
    }, () => paintCard(card));
    if (confirmed) return { ok: true };
    return { ok: false, uncertain: card.sessionAction.uncertain === true, message: card.sessionAction.message || "Not completed." };
  }
  function batchInfo(entry) {
    if (entry.card) return cardBatch(entry.card);
    return entry.row.batch?.() || { reason: "Not available for this row." };
  }
  function createPick(keyOf, infoOf) {
    const pick = node("input", "row-pick");
    pick.type = "checkbox";
    pick.hidden = true;
    pick.addEventListener("click", (event) => event.stopPropagation());
    pick.addEventListener("change", () => {
      const key = keyOf();
      if (!pick.checked) batch.selected.delete(key);
      else {
        const info = infoOf();
        if (info?.run) batch.selected.set(key, { key, ...info });
        else pick.checked = false;
      }
      paintSelection();
    });
    return pick;
  }
  function paintSelection() {
    const toggle = $("#terminal-select"), bar = $("#terminal-batch");
    if (!toggle || !bar) return;
    if (isReadOnly() && !batch.running) batch.on = false;
    const entries = displayOrder();
    const shownKeys = new Set(entries.filter((entry) => entry.node && !entry.node.hidden).map((entry) => entry.key));
    // Only rows on screen stay selected, so a run never touches a row the user
    // cannot see.
    if (!batch.running) for (const key of [...batch.selected.keys()]) if (!shownKeys.has(key)) batch.selected.delete(key);
    let selectable = 0, chosenSelectable = 0;
    for (const entry of entries) {
      const pick = entry.card ? entry.card.pick : entry.row.pick;
      if (!pick) continue;
      const chosen = batch.selected.has(entry.key);
      const info = batch.on && shownKeys.has(entry.key) ? batchInfo(entry) : null;
      if (info?.run) { selectable += 1; if (chosen) chosenSelectable += 1; }
      pick.hidden = !batch.on;
      pick.checked = chosen;
      pick.disabled = batch.running || !chosen && !info?.run;
      pick.title = info?.reason ? t(info.reason) : "";
      pick.setAttribute("aria-label", info?.reason ? `${t("Select")} · ${t(info.reason)}` : t("Select"));
      // "selected" marks the window whose details are open.
      entry.node.classList.toggle("picked", batch.on && chosen);
    }
    toggle.hidden = !visible || isReadOnly() && !batch.on;
    toggle.disabled = batch.running;
    const label = t(batch.on ? "Done" : "Organize windows");
    toggle.title = label;
    $("#terminal-select > span").textContent = label;
    toggle.setAttribute("aria-pressed", String(batch.on));
    bar.hidden = !batch.on;
    const chosen = [...batch.selected.values()];
    const archiveCount = chosen.filter((item) => !item.restore).length, restoreCount = chosen.length - archiveCount;
    const all = $("#terminal-batch-all");
    all.checked = selectable > 0 && chosenSelectable === selectable;
    all.indeterminate = chosenSelectable > 0 && chosenSelectable < selectable;
    all.disabled = batch.running || selectable === 0;
    $("#terminal-batch-all-label").textContent = t("Select all");
    $("#terminal-batch-count").textContent = batch.running && batch.progress
      ? t("Working on {index} of {total}...", batch.progress) : t("{count} selected", { count: chosen.length });
    const archive = $("#terminal-batch-archive"), restore = $("#terminal-batch-restore");
    archive.hidden = !archiveCount;
    archive.disabled = batch.running;
    archive.textContent = t("Archive {count}", { count: archiveCount });
    restore.hidden = !restoreCount;
    restore.disabled = batch.running;
    restore.textContent = t("Restore {count}", { count: restoreCount });
    const summary = $("#terminal-batch-summary");
    summary.hidden = !batch.summary;
    if (batch.summary) summary.textContent = batch.summary.done === batch.summary.total
      ? t("Done {done}/{total}.", batch.summary) : t("Done {done}/{total}; some were not completed.", batch.summary);
    summary.classList.toggle("form-error", Boolean(batch.summary && batch.summary.done < batch.summary.total));
    const results = $("#terminal-batch-results");
    results.hidden = !batch.results.length;
    results.replaceChildren(...batch.results.map((result) => {
      const line = node("li", result.ok ? "batch-ok" : result.uncertain ? "batch-uncertain" : "batch-failed");
      const outcome = result.ok ? t(result.restore ? "Restored" : "Archived")
        : result.uncertain ? t("Unconfirmed: refresh to check before trying again.") : t(result.message || "Not completed.");
      line.append(node("span", "batch-title", result.title),
        node("span", "batch-outcome", result.duplicate ? `${outcome} ${t("Same chat as an earlier row; not sent again.")}` : outcome));
      return line;
    }));
  }
  async function runBatch(restore) {
    if (batch.running || isReadOnly()) return;
    const items = [...batch.selected.values()].filter((item) => item.restore === restore);
    if (!items.length) return;
    batch.running = true;
    batch.results = [];
    batch.summary = null;
    // Rows that are the same chat (one Desktop thread) are sent once; the
    // others take that one result.
    const done = new Map();
    try {
      for (const [index, item] of items.entries()) {
        batch.progress = { index: index + 1, total: items.length };
        paintSelection();
        let outcome;
        const first = item.dedupe ? done.get(item.dedupe) : null;
        if (first) outcome = { ...first, duplicate: true };
        else {
          try { outcome = await item.run(); }
          catch (error) { outcome = { ok: false, uncertain: error?.unconfirmed === true, message: error?.message || "Not completed." }; }
          if (item.dedupe) done.set(item.dedupe, outcome);
        }
        batch.results.push({ title: item.title, restore, ...outcome });
        if (outcome.ok) batch.selected.delete(item.key);
      }
      batch.summary = { done: batch.results.filter((result) => result.ok).length, total: items.length };
    } finally {
      batch.running = false;
      batch.progress = null;
      paintSelection();
    }
    await Promise.all([loadTerminals(), onBatchDone?.()]);
    applyFilters();
  }
  function setBatch(on) {
    if (batch.running) return;
    batch.on = Boolean(on) && !isReadOnly();
    batch.selected.clear();
    batch.results = [];
    batch.summary = null;
    applyFilters();
  }
  $("#terminal-select")?.addEventListener("click", () => setBatch(!batch.on));
  $("#terminal-batch-archive")?.addEventListener("click", () => runBatch(false));
  $("#terminal-batch-restore")?.addEventListener("click", () => runBatch(true));
  $("#terminal-batch-all")?.addEventListener("change", (event) => {
    if (batch.running) return;
    if (!event.target.checked) batch.selected.clear();
    else for (const entry of displayOrder()) {
      if (!entry.node || entry.node.hidden || batch.selected.has(entry.key)) continue;
      const info = batchInfo(entry);
      if (info?.run) batch.selected.set(entry.key, { key: entry.key, ...info });
    }
    paintSelection();
  });
  // Sort Desktop metadata before creating any DOM. Old chats are materialized
  // only when the current scope, search or Show more makes them visible.
  function mountExternalRow(row) {
    row.node = row.render ? row.render() : row.node;
    if (!row.node) return;
    row.pick = row.node.querySelector(".row-pick");
    if (!row.pick) {
      row.pick = createPick(() => row.key, () => externalRows.find((entry) => entry.key === row.key)?.batch?.() || { reason: "Not available for this row." });
      (row.node.querySelector(".terminal-row-lead") || row.node).prepend(row.pick);
    }
    const container = $("#terminal-cards");
    if (row.node.parentElement !== container) container.append(row.node);
  }
  function setExternalRows(rows, { ready = true } = {}) {
    const previous = new Map(externalRows.map(row => [row.key, row]));
    const next = (Array.isArray(rows) ? rows : []).filter((row) => row?.key && (row.node || row.render));
    const keys = new Set(next.map((row) => row.key));
    for (const row of externalRows) if (!keys.has(row.key)) {
      row.node?.remove();
      if (!batch.running) batch.selected.delete(row.key);
    }
    for (const row of next) {
      row.node ??= previous.get(row.key)?.node;
      row.pick ??= previous.get(row.key)?.pick;
    }
    externalRows = next;
    externalReady = ready !== false;
    if (!applyFilters()) applyOrder();
  }
  $("#terminal-show-archived").addEventListener("change", () => { applyFilters(); });
  $("#terminal-sort").addEventListener("change", async (event) => {
    if (panel.isBusy("terminals")) return applyOrder();
    const manual = event.target.value === "manual";
    const saved = manual
      ? await panel.order("terminals", terminalOrderKeys(visibleCards().map((card) => panelKey(card.record))))
      : await panel.recent("terminals");
    feedback($("#terminal-panel-feedback"), saved ? "" : "Unable to save the order. The saved state was reloaded.", !saved);
    for (const card of cards.values()) paintCard(card);
    applyOrder();
  });

  async function loadConnection() {
    const sequence = ++connectionSequence;
    $("#terminal-connection-text").value = "";
    $("#terminal-connection-copy").disabled = true;
    try {
      const result = await request("/api/terminals/connection?agentType=" + encodeURIComponent($("#terminal-connection-client").value));
      if (sequence !== connectionSequence) return;
      const configs = result.configs || {};
      const selectedConfig = result.agentType === "antigravity" ? configs.antigravityJson : result.agentType === "claude" ? configs.claudeJson : configs.codexToml;
      const instructions = [...new Set([...(result.instructions || []), result.context].filter(Boolean))];
      $("#terminal-connection-text").value = [selectedConfig, ...instructions.map(t)].filter(Boolean).join("\n\n");
      feedback($("#terminal-connection-feedback"), "");
    } catch (error) {
      if (sequence === connectionSequence) feedback($("#terminal-connection-feedback"), error.message, true);
    } finally {
      if (sequence === connectionSequence) $("#terminal-connection-copy").disabled = false;
    }
  }
  $("#terminal-connection").addEventListener("toggle", () => { if ($("#terminal-connection").open) loadConnection(); });
  $("#terminal-connection-client").addEventListener("change", loadConnection);
  $("#terminal-connection-copy").addEventListener("click", async () => {
    const text = $("#terminal-connection-text");
    if (!text.value) await loadConnection();
    if (!text.value) return;
    try {
      await navigator.clipboard.writeText(text.value);
      feedback($("#terminal-connection-feedback"), "Connection instructions copied.");
    } catch {
      $("#terminal-connection-preview").open = true;
      text.focus();
      text.select();
      feedback($("#terminal-connection-feedback"), "Select the text below to copy.");
    }
  });

  paintWindowCounts();
  paintSheet();

  return {
    syncChannels,
    prepareCreation() {
      // An unconfirmed submission always keeps its original client and fields.
      recoverCreation();
      if (creation.request || creation.busy || creation.uncertain || creation.storageBlocked) return paintCreation();
      if (CLI_CLIENTS.includes(clientFilter) && clientFilter !== createForm.elements.agentType.value)
        changeCreationClient(clientFilter);
    },
    prepareConnection(client = clientFilter) {
      $("#terminal-connection-preview").open = false;
      if ([...CLI_CLIENTS, "desktop"].includes(client)) $("#terminal-connection-client").value = client;
    },
    captureDetail() {
      if (!sheet.open || !selectedCard) return null;
      const card = selectedCard, tab = selectedTab, trigger = returnFocus, scroll = sheetBody.scrollTop;
      return () => {
        if (cards.get(terminalKey(card.record)) !== card || isGone(card.record)) return;
        openDetails(card, trigger, tab); sheetBody.scrollTop = scroll;
      };
    },
    getQuery() { return query; },
    isSessionListed(client, sessionId) {
      return visible && [...cards.values()].some(card => !card.node.hidden && !isGone(card.record)
        && card.record.agentType === client && card.record.nativeSessionId === sessionId);
    },
    setQuery(value) {
      if (typeof value !== "string") return false;
      query = value;
      applyFilters();
      return true;
    },
    setView(view, { deferLoad = false } = {}) {
      visible = view === "terminals";
      if (!visible) { directorySelection.controller?.abort(); if (!detailShell.pinned) closeDetails(false); }
      $("#terminal-workspace").hidden = !visible;
      if (visible && !deferLoad) { panel.ensure(); syncChannels(); loadTerminals({ reuseFresh: true }); }
      applyFilters();
    },
    async refresh({ forceChannels = false, foregroundOnly = false, reuseFresh = false } = {}) {
      paintDefaults();
      paintCreation();
      const terminals = loadTerminals({ foregroundOnly: foregroundOnly && !forceChannels,
        reuseFresh: reuseFresh && !forceChannels });
      if (foregroundOnly && !forceChannels) {
        const result = await terminals;
        void syncChannels().catch(() => {});
        return result;
      }
      const results = await Promise.all([syncChannels(forceChannels), terminals]);
      return results.every((result) => result !== false);
    },
    // The panel store changed: repaint and reorder what is already on screen
    // without refetching windows.
    repaint() {
      paintDefaults();
      paintCreation();
      for (const card of cards.values()) paintCard(card);
      applyOrder();
      applyFilters();
    },
    // Opens one window's details. A window outside the recent list is read on
    // demand, in growing steps, from its own client only. The page selects the
    // client scope first; a window outside it is not opened.
    async showAgentTerminal(agentId, project, { client = null } = {}) {
      if (typeof agentId !== "string" || !agentId || typeof project !== "string" || !project || batch.running) return false;
      if (!visible) {
        visible = true;
        $("#terminal-workspace").hidden = false;
      }
      const clients = CLI_CLIENTS.filter(value => (client ? value === client : true) && scopeClients().includes(value));
      // Details use the already loaded card. Only its own stale scope needs a
      // read; unrelated client history and channel discovery never block it.
      await Promise.all([panel.ensure(), ...clients.map(key => {
        const portion = portions[key];
        return portion.loadedAt && !portion.failed && !portion.blocking && Date.now() - portion.loadedAt < FRESH_MS
          ? portion.request ?? true : loadPortion(key);
      })]);
      const find = () => [...cards.values()].find((candidate) => candidate.record.agentId === agentId && candidate.record.project === project);
      let card = find();
      for (const key of clients) {
        while (!card && visible && portions[key].hasMore && portions[key].limit < 2000) {
          if (await loadPortion(key, Math.min(2000, Math.max(200, portions[key].limit * 4))) === false) break;
          card = find();
        }
        if (card) break;
      }
      if (!visible || !card || !inScope(card.record) || isGone(card.record)) return false;
      statusFilter = "all";
      projectFilter = "";
      query = "";
      if (hiddenCard(card.record)) {
        $("#terminal-show-archived").checked = true;
        if (usesNativeArchive(card.record)) card.sessionManager.open = true;
      }
      // Showing a window from a task is an explicit use.
      panel.touch("terminals", panelKey(card.record));
      openDetails(card);
      applyOrder();
      applyFilters();
      card.node.scrollIntoView({ block: "nearest" });
      return true;
    },
    translate() {
      paintDefaults();
      paintCreation();
      for (const card of cards.values()) {
        for (const element of card.detail.querySelectorAll("[data-i18n]")) element.textContent = t(element.dataset.i18n);
        for (const element of card.detail.querySelectorAll("[data-i18n-placeholder]")) element.placeholder = t(element.dataset.i18nPlaceholder);
        card.editSummary.textContent = t("Next launch settings");
        paintCard(card);
      }
      applyOrder();
      applyFilters();
      paintSheet();
    },
    // The topbar client. A new scope starts again at its recent windows; a
    // list not read recently stays visible during its own fresh read. A running
    // batch keeps the scope it was started in.
    setClient(value, { deferLoad = false } = {}) {
      if (batch.running) return false;
      const next = ["claude", "codex", "antigravity", "antigravity-app", "desktop", "gemini-web"].includes(value) ? value : "all";
      if (next !== clientFilter) {
        clientFilter = next;
        if (next === "desktop" && statusFilter === "exited") statusFilter = "all";
        shownLimit = RECENT_LIMIT;
        for (const key of CLI_CLIENTS) portions[key].limit = RECENT_LIMIT;
        batch.selected.clear();
        batch.results = [];
        batch.summary = null;
        if (historyOpen && next === "desktop") { historyOpen = false; onHistory?.(false); }
      }
      for (const key of scopeClients()) if (portions[key].loadedAt && Date.now() - portions[key].loadedAt > FRESH_MS) portions[key].blocking = true;
      if (scopeClients().some(key => portions[key].blocking)) {
        announce();
        for (const card of cards.values()) if (portions[card.portion]?.blocking) paintCard(card);
      }
      if (selectedCard && (!inScope(selectedCard.record) && !detailShell.pinned || isGone(selectedCard.record))) closeDetails(false);
      applyFilters();
      // Only a CLI list this scope shows and has not read now is read here;
      // the Desktop scope never holds up the first Desktop snapshot.
      if (!deferLoad && visible && scopeClients().some((key) => !portionReady(key) || portions[key].blocking || portions[key].failed)) loadTerminals({ reuseFresh: true });
      return true;
    },
    setProject(value) {
      projectFilter = typeof value === "string" ? value : "";
      applyFilters();
    },
    setExternalRows,
    openHistory() { setHistory(true); },
    closeHistory() { if (historyOpen) setHistory(false); },
    isBusy: () => batch.running,
    // Archived windows and shells CCS deleted still own their work; they are
    // just not listed, so that work is not lifted to the home page.
    isArchivedWindow: item => hiddenCard(item),
    isGoneWindow: item => isGone(item),
  };
}

// One window menu is open at a time, for CLI and Desktop rows alike. It reuses
// the work menu's popover, keyboard and focus behavior.
let rowMenu = null;
export function closeRowMenu(restoreFocus = false) {
  if (!rowMenu) return;
  const { menu, anchor } = rowMenu;
  rowMenu = null;
  if (menu.matches(":popover-open")) menu.hidePopover();
  menu.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (restoreFocus && anchor.isConnected) anchor.focus({ preventScroll: true });
}
export function openRowMenu(anchor, label, items, align = "end") {
  closeRowMenu();
  const menu = node("div", "work-menu");
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  const list = node("div", "item-actions");
  let previousGroup;
  const buttons = items.filter(Boolean).map(item => {
    if (previousGroup && item.group && previousGroup !== item.group) {
      const divider = node("div", "menu-divider"); divider.setAttribute("role", "separator"); list.append(divider);
    }
    previousGroup = item.group;
    const toggle = typeof item.checked === "boolean";
    const choice = typeof item.selected === "boolean";
    const button = node("button", "text-action" + (item.danger ? " danger-action" : "") + (toggle ? " menu-switch" : choice ? " menu-choice" : ""), item.label);
    if (item.channelId?.startsWith("ccs-routing:") || item.channelId === sharedChoice) button.classList.add("menu-ccs-route");
    button.type = "button";
    // A switch entry shows its state and changes it in one click.
    button.setAttribute("role", toggle ? "menuitemcheckbox" : choice ? "menuitemradio" : "menuitem");
    if (choice) button.setAttribute("aria-checked", String(item.selected));
    if (toggle) {
      button.setAttribute("aria-checked", String(item.checked));
      const track = node("span", "menu-switch-track");
      track.setAttribute("aria-hidden", "true");
      button.append(track);
    }
    button.tabIndex = -1;
    // Disabled actions keep their reason accessible without repeating a paragraph
    // below every entry. Explicit notices (e.g. unconfirmed saves) stay visible.
    if (item.disabled) button.setAttribute("aria-disabled", "true");
    if (item.title) button.title = item.title;
    const reason = item.disabled ? item.note || item.title : item.note;
    if (reason) {
      const description = node("span", "menu-reason" + (item.note ? "" : " visually-hidden"), reason);
      description.id = `row-menu-reason-${list.children.length}`;
      button.setAttribute("aria-describedby", description.id);
      button.append(description);
    }
    if (item.disabled && reason) button.title = reason;
    button.addEventListener("click", () => {
      if (item.disabled) return;
      closeRowMenu(true);
      item.run();
    });
    list.append(button);
    return button;
  });
  menu.append(list);
  menu.addEventListener("keydown", event => {
    const index = buttons.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      closeRowMenu(true);
    }
  });
  menu.addEventListener("toggle", event => { if (event.newState === "closed" && rowMenu?.menu === menu) closeRowMenu(); });
  document.body.append(menu);
  rowMenu = { menu, anchor };
  anchor.setAttribute("aria-expanded", "true");
  const bounds = anchor.getBoundingClientRect();
  menu.showPopover();
  menu.style.left = `${Math.max(8, Math.min(align === "start" ? bounds.left : bounds.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(bounds.bottom, innerHeight - menu.offsetHeight - 8))}px`;
  buttons[0]?.focus();
}
// The same trigger opens and closes its menu.
export function toggleRowMenu(anchor, label, items, align = "end") {
  if (rowMenu?.anchor === anchor) closeRowMenu(true);
  else openRowMenu(anchor, label, items, align);
}
// A work entry under a window, Desktop or the unlinked list. It opens the
// existing work detail, where every continue, reply and pickup control lives.
export function workLink(work, openWork) {
  const button = node("button", "text-action work-link");
  button.type = "button";
  button.dataset.workId = work.id;
  button.title = [work.title, work.statusLabel, work.project].filter(Boolean).join(" · ");
  const status = node("span", "work-link-status", work.statusLabel);
  status.dataset.tone = work.tone || "idle";
  button.append(node("span", "work-link-title", work.title), status);
  if (work.hint) button.append(node("span", "work-link-hint", work.hint));
  button.addEventListener("click", () => openWork?.(work.project, work.id, button));
  return button;
}
// One short line under a row after a menu action: a copy, or a switch saving
// and its result. It clears itself unless asked to stay, errors after longer;
// a newer line replaces it.
export function rowNote(host, text, { error = false, keep = false } = {}) {
  const note = node("span", error ? "form-error" : "muted", text);
  host.replaceChildren(note);
  host.hidden = false;
  if (!keep) setTimeout(() => { if (host.firstChild === note) { host.replaceChildren(); host.hidden = true; } }, error ? 10000 : 4000);
}
// Copies an identifier. When the clipboard is unavailable the value stays on
// screen, selected, so it can still be copied by hand.
export function chatReferenceAction(client, id, host, t) {
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return null;
  return { label: t("Copy chat reference"), run: () => copyIdentifier(client + ":" + id, host, t, "Chat reference copied.") };
}

export async function copyIdentifier(value, host, t, success = "Window ID copied.") {
  host.replaceChildren();
  host.hidden = true;
  try {
    await navigator.clipboard.writeText(value);
    // Only this confirmation clears itself; a later fallback field stays.
    rowNote(host, t(success));
  } catch {
    const field = node("input", "copy-fallback");
    field.readOnly = true;
    field.value = value;
    field.setAttribute("aria-label", t("Select the text below to copy."));
    host.append(node("span", "muted", t("Select the text below to copy.")), field);
    host.hidden = false;
    field.focus();
    field.select();
  }
}
// A row's work cell: the most relevant work as a link to its detail, or plain
// context when the row has none. The chip is left out when the row's own
// status already says the same thing.
export function paintWorkCell(parts, work, fallback, showChip = true) {
  const { link, text } = parts;
  const signature = JSON.stringify(work ? [work.project, work.id, work.title, work.statusLabel, work.tone, Boolean(showChip)] : null);
  if (link.dataset.signature !== signature) {
    link.dataset.signature = signature;
    link.replaceChildren();
    if (work) {
      const status = node("span", "work-link-status", work.statusLabel);
      status.dataset.tone = work.tone || "idle";
      status.hidden = !showChip || !work.statusLabel;
      link.append(node("span", "work-link-title", work.title), status);
    }
  }
  link.hidden = !work;
  link.title = work ? [work.title, work.statusLabel, work.hint, work.project].filter(Boolean).join(" · ") : "";
  const detail = (work ? work.hint : fallback) || "";
  text.textContent = detail;
  text.hidden = !detail;
}
// The list leads with one task per window. Further work stays one click away.
export function paintWorkList(host, entries, expanded, openWork, t, onToggle) {
  const limit = 0;
  const shown = expanded ? entries : entries.slice(0, limit);
  const signature = JSON.stringify([entries.map(work => [work.project, work.id, work.title, work.statusLabel, work.tone, work.hint]),
    entries.length > limit ? (expanded ? t("Show less") : t("Show {count} more", { count: entries.length - limit })) : ""]);
  host.hidden = !entries.length;
  if (host.dataset.signature === signature) return;
  const refocus = Boolean(document.activeElement?.classList?.contains("work-list-toggle") && host.contains(document.activeElement));
  host.dataset.signature = signature;
  host.replaceChildren(...shown.map(work => workLink(work, openWork)));
  if (entries.length <= limit) return;
  const toggle = node("button", "text-action work-list-toggle",
    expanded ? t("Show less") : t("Show {count} more", { count: entries.length - limit }));
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.addEventListener("click", () => onToggle?.());
  host.append(toggle);
  if (refocus) toggle.focus({ preventScroll: true });
}
