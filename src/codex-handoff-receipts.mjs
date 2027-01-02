import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { publishRelaySlot } from "./codex-relay-journal.mjs";

const uuid = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const positive = n => Number.isSafeInteger(n) && n > 0;
const name = (s, max = 96) => typeof s === "string" && s.length <= max && /^[a-z0-9][a-z0-9._-]*$/i.test(s);
const invalid = () => { throw Object.assign(new Error("Invalid handoff receipt."), { code: "invalid_handoff_receipt" }); };
const stages = ["stop_source", "start_target", "apply_settings", "submit", "readback"];
const fields = ["requestId", "project", "agentId", "terminalId", "terminalRevision", "claimId", "claimAttempt",
  "claimRevision", "claimStartedAt", "sourceSessionId", "sourceTurnId", "sourceRunId", "sourceVersion", "clientUserMessageId"];

// Lookup aid only. Recheck the detailed identity before exposing any result.
// Omit the revision and checkpoint so later progress doesn't hide an old send.
export function handoffAttemptKey(row) {
  if (!row.claimId) return undefined;
  return createHash("sha256").update(JSON.stringify([row.project, row.claimId, row.claimAttempt, row.claimStartedAt,
    row.agentId, row.terminalId, row.sourceRunId])).digest("hex");
}

// A missing compact log can hide a previous request under another session.
// Compare directory names, without reading any unrelated receipt contents.
export async function hasUnindexedHandoff(root, entries) {
  const details = path.join(root, ".relay-details");
  const info = await lstat(details).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!info) return false;
  if (!info.isDirectory()) return true;
  const ids = new Set(entries.map(row => row.relayId));
  return (await readdir(details)).some(id => !ids.has("auto-handoff-" + id));
}

// A versioned instruction referencing the task can be reconstructed after
// restart. Custom prompts remain caller-owned and never enter either journal.
export function handoffTaskPrompt(row) {
  if (!name(row.project, 64) || !name(row.agentId) || !name(row.claimId) || !positive(row.claimAttempt)
    || !positive(row.claimRevision) || !(row.claimCheckpointSequence === null || positive(row.claimCheckpointSequence))) return null;
  return [
    `Continue project=${row.project}, taskId=${row.claimId}, agentId=${row.agentId}, attempt=${row.claimAttempt}.`,
    `Handoff revision=${row.claimRevision}, checkpoint=${row.claimCheckpointSequence ?? "none"}.`,
    "Read cli_link_get_handoff and cli_link_get_task first. Verify the current owner, attempt and workspace before acting.",
    "Keep the existing claim. Resume from the latest checkpoint and receive queued instructions. Stop if the binding is unclear or the task has ended. Do not claim or dispatch again.",
  ].join("\n");
}

// Store only the identifiers required for correlation. Never serialize the
// original prompt, adapter errors, launch options, or live review payload.
function project(row) {
  if (!row || ![row.sourceSessionId, row.sourceTurnId, row.sourceRunId, row.terminalId, row.clientUserMessageId].every(uuid)
    || row.requestId !== "auto-handoff-" + row.sourceSessionId.toLowerCase() || !name(row.project, 64)
    || !name(row.agentId) || !positive(row.terminalRevision) || row.retryable !== false
    || typeof row.sourceVersion !== "string" || !/^[a-f0-9]{64}$/.test(row.sourceVersion)) invalid();
  if (row.claimId === null) {
    if (row.claimAttempt !== null || row.claimRevision !== null || row.claimStartedAt !== null) invalid();
  } else if (!name(row.claimId) || !positive(row.claimAttempt) || !positive(row.claimRevision)
    || typeof row.claimStartedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(row.claimStartedAt)
    || !Number.isFinite(Date.parse(row.claimStartedAt))) invalid();
  const { stage, status, targetSessionId } = row;
  const index = stages.indexOf(stage);
  if (index < 0 || (index < 2 ? targetSessionId !== null
    : !uuid(targetSessionId) || targetSessionId.toLowerCase() === row.sourceSessionId.toLowerCase())) invalid();
  const result = { ...Object.fromEntries(fields.map(key => [key, row[key]])), stage, status, targetSessionId, retryable: false };
  if (Object.hasOwn(row, "targetRunId") || Object.hasOwn(row, "targetControlId")) {
    if (!targetSessionId || !uuid(row.targetRunId) || !uuid(row.targetControlId)) invalid();
    result.targetRunId = row.targetRunId;
    result.targetControlId = row.targetControlId;
  }
  if (Object.hasOwn(row, "targetControlPid")) {
    if (!result.targetControlId || !positive(row.targetControlPid)) invalid();
    result.targetControlPid = row.targetControlPid;
  }
  if (Object.hasOwn(row, "claimCheckpointSequence")) {
    if (!row.claimId || row.claimCheckpointSequence !== null && !positive(row.claimCheckpointSequence)) invalid();
    result.claimCheckpointSequence = row.claimCheckpointSequence;
  }
  if (Object.hasOwn(row, "promptKind")) {
    if (row.promptKind !== "task_v1" || !handoffTaskPrompt(row)) invalid();
    result.promptKind = row.promptKind;
  }
  // Keep the first observation as history. Never persist launch parameters,
  // the review object, settings values or per-field policy diagnostics.
  if (Object.hasOwn(row, "firstTurnAtReadback") || Object.hasOwn(row, "settingsAtReadback")) {
    if (!result.targetControlId || status !== "confirmed" || row.proof !== "first_message"
      || !["inProgress", "completed", "failed", "interrupted", "unknown"].includes(row.firstTurnAtReadback)
      || !["matched", "mismatch", "unknown"].includes(row.settingsAtReadback)) invalid();
    result.firstTurnAtReadback = row.firstTurnAtReadback;
    result.settingsAtReadback = row.settingsAtReadback;
  }
  if (status === "confirmed") {
    if (stage !== "readback") invalid();
    if (row.proof === "first_message" && uuid(row.receivedTurnId) && uuid(row.receivedItemId))
      return { ...result, proof: row.proof, receivedTurnId: row.receivedTurnId, receivedItemId: row.receivedItemId };
    if (row.proof === "first_turn_queued" && uuid(row.queueId)) return { ...result, proof: row.proof, queueId: row.queueId };
    invalid();
  }
  if (row.proof != null || row.queueId != null || row.receivedTurnId != null || row.receivedItemId != null) invalid();
  return result;
}

function validNext(previous, next) {
  if (!previous) return next.stage === "stop_source" && next.status === "prepared";
  if (!["prepared", "in_progress"].includes(previous.status) || fields.some(key => previous[key] !== next[key])
    || previous.claimCheckpointSequence !== next.claimCheckpointSequence || previous.promptKind !== next.promptKind
    || previous.targetSessionId && (previous.targetSessionId !== next.targetSessionId
      || previous.targetRunId !== next.targetRunId || previous.targetControlId !== next.targetControlId
      || previous.targetControlPid !== next.targetControlPid)) return false;
  const index = stages.indexOf(previous.stage);
  if (next.status === "in_progress") return next.stage === stages[index + 1];
  if (previous.stage !== next.stage) return false;
  if (next.stage === "submit" && next.status === "failed") return true; // veto before sender invocation
  return next.status === "confirmed" || (index >= 3 ? next.status === "unknown" : next.status === "failed");
}

// One immutable slot per stage plus one terminal outcome, at most six.
// Reuse the compact journal's flushed, create-only directory publication.
// A racing writer never retries at a later stage on another writer's behalf.
export function createHandoffReceipts(root) {
  if (!path.isAbsolute(root)) invalid();
  const base = path.join(root, ".relay-details");
  async function load(requestId) {
    const id = typeof requestId === "string" && requestId.slice("auto-handoff-".length);
    if (!uuid(id) || requestId !== "auto-handoff-" + id.toLowerCase()) invalid();
    const directory = path.join(base, id);
    for (const folder of [base, directory]) {
      const info = await lstat(folder).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (!info) return { directory, next: 1, receipt: null };
      if (!info.isDirectory() || info.isSymbolicLink()) invalid();
    }
    const slots = (await readdir(directory, { withFileTypes: true })).filter(entry => !entry.name.startsWith(".tmp-"));
    if (slots.length > stages.length + 1 || slots.some(entry => !entry.isDirectory()
      || !/^[1-6]$/.test(entry.name) || Number(entry.name) > slots.length)) invalid();
    let receipt = null;
    for (let i = 1; i <= slots.length; i++) {
      const file = path.join(directory, String(i), "receipt.json");
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096) invalid();
      const row = JSON.parse(await readFile(file, "utf8"));
      if (row?.requestId !== requestId || !isDeepStrictEqual(row, project(row)) || !validNext(receipt, row)) invalid();
      receipt = row;
    }
    return { directory, next: slots.length + 1, receipt };
  }
  async function append(input, initial) {
    const row = project(input);
    const { directory, next, receipt } = await load(row.requestId);
    if (initial && receipt) return false;
    if ((!initial && !receipt) || !validNext(receipt, row)) invalid();
    return publishRelaySlot(directory, next, row);
  }
  return {
    prepareReceipt: row => append(row, true),
    recordReceipt: row => append(row, false),
    readReceipt: async id => (await load(id)).receipt,
  };
}
