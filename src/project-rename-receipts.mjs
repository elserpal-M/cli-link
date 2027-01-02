import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { KEY, UUID, windowRemovalFingerprint } from "./conversation-operation-schema.mjs";
import { checkProjectRename, inspectRenamePath } from "./project-rename-backup.mjs";
import { projectName } from "./project-shared-transform.mjs";
import { terminalHomeLayout } from "./terminal-home.mjs";
import { terminalHandoffOwner } from "./codex-handoff-parity.mjs";

const base = ".runtime/terminals";
const requestId = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const taskId = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const uuid = value => matches(value, UUID);
const revision = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const only = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const fail = code => { throw Object.assign(new Error(code), { code }); };
const invalid = () => fail("invalid_terminal_request_receipt");
const active = () => fail("active_terminal_request_receipt");
const projectBound = new Set(["session_joined", "recovery_configured", "close_window", "turn_interrupted", "turn_continued"]);
const common = ["id", "action", "runId", "fingerprint", "fingerprintProject"];
const sessionFields = ["nativeSessionId", "sessionStorageDirectory", "recoveryClosed", "windowRemoved"];
const ended = (record, request, exit) => record.history?.some(row => row?.event === "cli_exited" && row.runId === request.runId
  && (!exit || row.nativeSessionId === exit.sessionId && Date.parse(row.at) >= Date.parse(exit.requestedAt)));

function checkTurn(request) {
  const stop = request.action === "turn_interrupted", key = stop ? "interruption" : "continuation";
  const item = request[key];
  if (!object(item) || item.source !== "manual" || !uuid(request.runId) || item.runId !== request.runId
    || !uuid(item.sessionId) || !uuid(item.turnId) || !matches(item.taskId, taskId) || !revision(item.attempt)) invalid();
  if (["pending", "queued", "unconfirmed"].includes(item.state)) active();
  if (stop) {
    if (!only(item, ["source", "state", "requestedAt", "runId", "sessionId", "turnId", "taskId", "attempt",
      "controlId", "scope", "background", "observedAt", "confirmation", "code"]) || item.scope !== "native_turn"
      || !uuid(item.controlId) || !timestamp(item.requestedAt) || !timestamp(item.observedAt)
      || !["confirmed", "not_sent"].includes(item.state) || !["unknown", "none", "running"].includes(item.background?.state)
      || item.state === "confirmed" && !["native_turn_aborted", "observed_interrupted"].includes(item.confirmation)) invalid();
    if (item.background.state === "running") active();
  } else {
    if (!only(item, ["source", "state", "at", "runId", "sessionId", "turnId", "taskId", "attempt", "code",
      "clientUserMessageId", "queueId", "receivedTurnId", "receivedItemId"]) || !["received", "not_sent"].includes(item.state)
      || !timestamp(item.at) || item.state === "received"
        && ![item.clientUserMessageId, item.receivedTurnId, item.receivedItemId].every(uuid)) invalid();
  }
  return [key];
}

// Match the durable reservations, not merely a stopped process. For example a
// queued continuation can still be reconciled, and session deletion can still
// have outstanding recovery cleanup even when the native session is gone.
function requestFields(record, request) {
  if (["close_window", "turn_continued", "turn_interrupted", "interrupt_hold_released"].includes(request.action)
    && (record.agentType !== "codex" || !uuid(request.runId))) invalid();
  switch (request.action) {
    case "close_window": {
      const exit = request.windowExit;
      if (!only(exit, ["sessionId", "turnId", "requestedAt", "delivery", "tab", "code"])
        || !uuid(exit.sessionId) || !uuid(exit.turnId) || !timestamp(exit.requestedAt)
        || !["closed", "retained", "unknown"].includes(exit.tab)) invalid();
      if (exit.delivery === "unconfirmed" || exit.delivery === "sent" && !ended(record, request, exit)) active();
      if (!["sent", "not_sent"].includes(exit.delivery)) invalid();
      return ["windowExit"];
    }
    case "turn_continued": case "turn_interrupted": return checkTurn(request);
    case "session_joined":
      if (record.agentType !== "claude" || request.runId !== null) invalid();
      return [];
    case "session_pending": case "desktop_queue_unconfirmed": case "launch_requested": return active();
    case "session_archived": case "session_deleted": case "session_restored":
      if (!uuid(request.nativeSessionId) || request.windowRemoved !== undefined && request.windowRemoved !== false
        || request.sessionStorageDirectory !== undefined && typeof request.sessionStorageDirectory !== "string"
        || request.recoveryClosed !== undefined && typeof request.recoveryClosed !== "boolean") invalid();
      if (request.action !== "session_restored" && request.recoveryClosed !== true) active();
      if (request.action === "session_deleted" && request.windowSessions !== undefined) active();
      if (request.action === "session_deleted" && request.windowRemoved === false && request.windowKeptReason === "owned_sessions")
        return [...sessionFields, "windowKeptReason"];
      return sessionFields;
    case "initial_task_requested": case "compaction_change_requested": {
      const item = request.action === "initial_task_requested" ? record.initialTask : record.compactionChange;
      if (item?.requestId !== request.id || item.runId !== request.runId) active();
      return [];
    }
    case "channel_reload_requested": case "focus_requested":
      if (!ended(record, request)) active();
      return [];
    case "native_contact_pending": case "native_contact_enabled": case "native_contact_disabled": {
      const contact = request.contact;
      if (!only(contact, ["state", "enabled", "code"]) || typeof contact.enabled !== "boolean") invalid();
      if (contact.state === "pending") active();
      if (request.action === "native_contact_pending" ? !["superseded", "failed"].includes(contact.state)
        : contact.state !== "completed" || contact.enabled !== (request.action === "native_contact_enabled")) invalid();
      return ["contact"];
    }
    case "desktop_queued":
      if (!uuid(request.threadId)) invalid();
      return ["threadId"];
    case "handoff_owner_configured":
      if (record.agentType !== "codex" || !uuid(request.runId)) invalid();
      return [];
    case "recovery_configured": case "configured": case "window_group_configured": case "interrupt_hold_released":
    case "desktop_selected": case "desktop_removed": case "desktop_linked": case "attention_required":
    case "launched": case "focused": return [];
    default: fail("unsupported_terminal_request_receipt");
  }
}

function identity(value, project, terminalId) {
  return uuid(terminalId) && object(value) && value.id === terminalId && value.project === project
    && ["codex", "claude", "antigravity"].includes(value.agentType) && revision(value.revision);
}

function validateTerminalRecord(record, fromProject, terminalId) {
  if (!identity(record, fromProject, terminalId) || record.schemaVersion !== 1 || !Array.isArray(record.requests)
    || !Array.isArray(record.history) || !record.history.every(object) || record.runId !== null && !uuid(record.runId)
    || record.nativeSessionId != null && !uuid(record.nativeSessionId)
    || (record.createRequestId !== undefined || record.createFingerprint !== undefined)
      && (!matches(record.createRequestId, requestId) || !matches(record.createFingerprint, KEY))) invalid();
  if (record.externalHandoffSessions !== undefined
    && (record.agentType !== "codex" || terminalHandoffOwner(record) === null)) invalid();
  // Renaming a project never relocates a managed home. Check only its stored
  // binding, without visiting another drive or consulting today's preferences.
  if (record.terminalHomeRoot !== undefined) {
    const layout = typeof record.installationRoot === "string" && terminalHomeLayout(record);
    if (!layout || typeof record.homeDirectory !== "string" || !path.isAbsolute(record.homeDirectory)
      || path.resolve(record.homeDirectory) !== layout.expected) invalid();
  }
  if (["starting", "running", "stopping", "launch_unknown"].includes(record.status) || record.lastError === "termination_unconfirmed"
    || record.manualStop?.hold || ["unconfirmed", "sending", "uncertain"].includes(record.codexRecovery?.lastAttempt?.state)
    || Object.values(record.codexInbox?.deliveries ?? {}).includes("unconfirmed")
    || Object.values(record.codexInbox?.receipts ?? {}).some(row => row?.state === "unconfirmed"
      || row?.state === "queued" && !row.receivedTurnId)) fail("active_project_terminal");
  if (!["created", "exited", "error"].includes(record.status)) invalid();
  for (const [key, final] of [["sessionRecovery", "continued"], ["initialTask", "launched"], ["compactionChange", "applied"]]) {
    const item = record[key];
    if (item == null) continue;
    if (["queued", "requested", "starting", "stopping", "ready", "unconfirmed"].includes(item.state)) active();
    if (![final, "failed"].includes(item.state)) invalid();
  }
  const ids = new Set();
  for (const row of record.requests) {
    if (!object(row) || !matches(row.id, requestId) || ids.has(row.id) || !matches(row.fingerprint, KEY)
      || row.runId !== null && !uuid(row.runId) || row.fingerprintProject !== undefined
        && (!projectBound.has(row.action) || !projectName(row.fingerprintProject))) invalid();
    ids.add(row.id);
    if (!only(row, [...common, ...requestFields(record, row)])) invalid();
  }
}

export function transformTerminalRecord(record, { fromProject, toProject, terminalId } = {}) {
  checkProjectRename({ fromProject, toProject });
  validateTerminalRecord(record, fromProject, terminalId);
  const copy = structuredClone(record);
  copy.project = toProject;
  for (const row of copy.requests) {
    // The inputs (notably the continuation text) aren't persisted. Never invent
    // a new digest. Both recovery APIs use recovery_configured; only the API
    // that included project in its hash consults this provenance on replay.
    if (projectBound.has(row.action)) row.fingerprintProject ??= fromProject;
  }
  return copy;
}

function validateTerminalDeletion(receipt, fromProject, terminalId) {
  const terminal = receipt?.terminal;
  if (!only(receipt, ["requestId", "fingerprint", "terminal"]) || !matches(receipt.requestId, requestId)
    || !matches(receipt.fingerprint, KEY) || !identity(terminal, fromProject, terminalId)
    || !only(terminal, ["id", "project", "agentType", "revision", "nativeSessionId", "status"])
    || !(uuid(terminal.nativeSessionId) || terminal.nativeSessionId === null
      && receipt.fingerprint === windowRemovalFingerprint(terminalId, terminal.revision))) fail("invalid_terminal_deletion_receipt");
  if (terminal.status !== "exited") fail("unsettled_terminal_deletion_receipt");
}

export function transformTerminalDeletionReceipt(receipt, { fromProject, toProject, terminalId } = {}) {
  checkProjectRename({ fromProject, toProject });
  validateTerminalDeletion(receipt, fromProject, terminalId);
  // manageTerminalSession hashes the operation and terminal, never the project.
  return { ...receipt, terminal: { ...receipt.terminal, project: toProject } };
}

// JSON.parse alone silently chooses the last duplicate member. Check decoded
// key names too: an escaped spelling must not hide a second project or state.
function parseReceipt(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(text), stack = [];
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (key) {
      const name = JSON.parse(key), keys = stack.at(-1);
      if (keys.has(name)) throw new SyntaxError("duplicate_receipt_key");
      keys.add(name);
    }
  }
  return value;
}

// A private plan, not CLI output. Only counts, locations and blocker codes may
// be serialized by an inspection command. Never return a partial executable set.
export async function planTerminalReceipts(dataRoot, { fromProject, toProject } = {}, visitTerminal) {
  checkProjectRename({ fromProject, toProject });
  return scanTerminalReceipts(dataRoot, fromProject, toProject, visitTerminal);
}

// Inspection has no destination. Use the same strict parser and validators,
// without constructing replacement bodies or exposing terminal identities.
export async function inspectTerminalReceipts(dataRoot, project) {
  if (!projectName(project)) fail("invalid_project_rename");
  const { receiptCounts, blockers } = await scanTerminalReceipts(dataRoot, project);
  return { receiptCounts, blockers };
}

async function scanTerminalReceipts(dataRoot, fromProject, toProject, visitTerminal) {
  const from = `${base}/${fromProject}`, to = `${base}/${toProject}`;
  const blockers = [], rewrites = [], directories = [], ids = new Set();
  const receiptCounts = { terminalRequests: 0, terminalDeletions: 0 };
  const block = (code, location = from) => {
    if (!blockers.some(row => row.code === code && row.location === location)) blockers.push({ code, location });
  };
  const result = { fromProject, toProject, directories, rewrites, blockers, receiptCounts,
    toJSON: () => ({ fromProject, toProject, receiptCounts, blockers }) };
  const inspect = name => inspectRenamePath(dataRoot, name);
  try {
    if (!(await inspect(""))?.isDirectory()) { block("data_root_missing", ""); return result; }
    const parent = await inspect(base);
    if (!parent) return result;
    if (!parent.isDirectory()) fail("unsafe_project_path");
    const names = await readdir(path.join(dataRoot, base));
    for (const name of names) {
      if (toProject && name.toLowerCase() === toProject.toLowerCase()) block("target_project_exists", to);
      if (name.toLowerCase() === fromProject.toLowerCase() && name !== fromProject) block("project_name_case_conflict");
      if (/^\.session-lifecycle\.lock(?:\.release-|$)/i.test(name)) block("project_write_lock_present", base);
    }
    if (!names.includes(fromProject)) return result;
    if (!(await inspect(from))?.isDirectory()) fail("unsafe_project_path");
    for (const name of (await readdir(path.join(dataRoot, from))).sort()) {
      const relative = `${from}/${name}`, deletion = name.endsWith(".deleted");
      try {
        const info = await inspect(relative);
        if (/\.lock(?:\.release-|$)/i.test(name)) { block("project_write_lock_present"); continue; }
        if (!info?.isFile()) fail("unsafe_project_path");
        if (name === ".cli-link-recovery.sqlite" && info.size === 0) continue;
        const terminalId = name.slice(0, deletion ? -8 : -5);
        if (!uuid(terminalId) || !deletion && !name.endsWith(".json")) fail("unsupported_project_data");
        // A .deleted file can be durable before unlink(.json) succeeds.
        if (ids.has(terminalId.toLowerCase())) fail("conflicting_terminal_receipts");
        ids.add(terminalId.toLowerCase());
        const bytes = await readFile(path.join(dataRoot, relative));
        const saved = parseReceipt(bytes);
        if (!deletion) visitTerminal?.(saved, name);
        if (toProject) {
          const transform = deletion ? transformTerminalDeletionReceipt : transformTerminalRecord;
          const value = transform(saved, { fromProject, toProject, terminalId });
          rewrites.push({ path: relative, sha256: createHash("sha256").update(bytes).digest("hex"), content: JSON.stringify(value) + "\n" });
        } else {
          const validate = deletion ? validateTerminalDeletion : validateTerminalRecord;
          validate(saved, fromProject, terminalId);
        }
        if (deletion) receiptCounts.terminalDeletions++;
        else receiptCounts.terminalRequests += saved.requests.length;
      } catch (error) {
        if (error instanceof SyntaxError || error.code === "ERR_ENCODING_INVALID_ENCODED_DATA")
          block(deletion ? "invalid_terminal_deletion_receipt" : "invalid_terminal_request_receipt");
        else block(typeof error.code === "string" && /^[a-z_]+$/.test(error.code) ? error.code : "project_preflight_unreadable");
      }
    }
    if (toProject && !blockers.length) directories.push({ kind: "terminals", from, to });
  } catch (error) { block(error.code === "unsafe_project_path" ? error.code : "project_preflight_unreadable"); }
  if (blockers.length) rewrites.length = 0;
  return result;
}
