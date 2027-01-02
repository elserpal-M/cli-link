import { realpath } from "node:fs/promises";
import path from "node:path";
import { createCodexRelayJournal } from "./codex-relay-journal.mjs";
import { createHandoffReceipts, handoffAttemptKey, hasUnindexedHandoff } from "./codex-handoff-receipts.mjs";
import { currentCheckpointSequence } from "./workflow-metadata.mjs";

const uuid = id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const unconfirmed = (reason = "receipt_unconfirmed") => ({
  summary: { recordedDelivery: "unknown", reason, needsReview: true, retryable: false },
});

// Host convention for both the runner and a freshly started MCP server.
// Never take a storage path from a task, client payload or target session.
export function terminalHandoffJournalRoot(root, terminalId) {
  if (!uuid(terminalId)) throw new Error("Invalid handoff terminal");
  return path.resolve(root, ".runtime", "codex-handoffs", terminalId.toLowerCase());
}

function claimFor(task) {
  const { run, execution } = task;
  if (!uuid(run?.terminalId) || !uuid(run.runId) || !task.assignedAgentId || !task.id
    || execution?.runtime !== "external" || execution.agentType !== "codex"
    || execution.agentId !== task.assignedAgentId || execution.attempt !== task.attempts
    || !Number.isSafeInteger(task.attempts) || task.attempts < 1
    || typeof execution.startedAt !== "string" || !Number.isFinite(Date.parse(execution.startedAt))
    || run.startedAt !== execution.startedAt) return null;
  return { project: task.project, agentId: task.assignedAgentId, claimId: task.id, claimAttempt: task.attempts,
    claimStartedAt: execution.startedAt, terminalId: run.terminalId, sourceRunId: run.runId };
}

async function journalFolder(root, terminalId, journalRoot) {
  const managed = journalRoot === undefined || journalRoot === "managed";
  const directory = managed ? terminalHandoffJournalRoot(root, terminalId) : journalRoot;
  if (!path.isAbsolute(directory)) throw new Error("Invalid handoff journal");
  const folder = await realpath(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!folder) return null;
  const expected = managed ? terminalHandoffJournalRoot(await realpath(root), terminalId) : journalRoot;
  if (path.relative(expected, folder)) throw new Error("Handoff journal changed");
  return folder;
}

// The source may have been reserved before its task receipt was written.
export async function sourceHandoffReserved(root, record) {
  const folder = await journalFolder(root, record.id);
  if (!folder) return false;
  const entries = await createCodexRelayJournal(folder).recover();
  return entries.some(row => row.relayId === "auto-handoff-" + record.nativeSessionId.toLowerCase())
    || await hasUnindexedHandoff(folder, entries);
}

// Pair each compact state only with detailed stages reachable in the write
// order. A crash between the two writes never proves a new delivery.
function recordedDelivery(state, receipt) {
  const { status, stage } = receipt;
  if (state === "claimed" && stage === "stop_source") return status === "failed" ? "not_sent" : "unknown";
  if (state === "submitting" && (stage === "stop_source" || stage === "start_target" && status === "in_progress")) return "unknown";
  if (state === "waking" && (["start_target", "apply_settings"].includes(stage) || stage === "submit" && status === "in_progress")) return "unknown";
  if (!["submit", "readback"].includes(stage)) return null;
  if (state === "waiting") return "unknown";
  if (state === "not_sent" && stage === "submit" && status === "failed") return "not_sent";
  return state === status && ["confirmed", "unknown"].includes(status) ? status : null;
}

// Internal result includes correlation data for an explicitly authorized
// readback. Only summary may be returned by an ordinary task inspection.
export async function findTaskHandoff(root, task, journalRoot) {
  const claim = claimFor(task);
  if (!claim) return null;
  try {
    const folder = await journalFolder(root, claim.terminalId, journalRoot);
    if (!folder) return null;
    const journal = createCodexRelayJournal(folder);
    const key = handoffAttemptKey(claim);
    const entries = await journal.recover();
    if (await hasUnindexedHandoff(folder, entries)) return unconfirmed();
    const matches = entries.filter(row => row.taskKey === key);
    if (!matches.length) return null;
    if (matches.length !== 1) return unconfirmed("multiple_requests");
    const [entry] = matches;
    const receipt = await createHandoffReceipts(folder).readReceipt(entry.relayId);
    if (!receipt || Object.keys(claim).some(field => receipt[field] !== claim[field])
      || receipt.sourceTurnId.toLowerCase() !== entry.sourceTurnId || receipt.claimRevision > task.revision
      || (await journal.lookupSource(entry.relayId, entry.sourceTurnId, key))?.state !== entry.state)
      return unconfirmed();
    const recorded = recordedDelivery(entry.state, receipt);
    if (!recorded) return unconfirmed();
    const sequence = currentCheckpointSequence(task);
    const reason = task.status !== "in_progress" || task.revision !== receipt.claimRevision ? "task_changed"
      : receipt.claimCheckpointSequence !== sequence ? "checkpoint_changed" : null;
    const summary = { requestId: receipt.requestId, attempt: receipt.claimAttempt, revision: receipt.claimRevision,
      checkpointSequence: receipt.claimCheckpointSequence ?? null, stage: receipt.stage, recordedDelivery: recorded,
      ...(recorded === "confirmed" ? { proof: receipt.proof } : {}), ...(reason && { reason }),
      ...(recorded === "confirmed" && receipt.firstTurnAtReadback
        ? { firstTurnAtReadback: receipt.firstTurnAtReadback, settingsAtReadback: receipt.settingsAtReadback } : {}),
      needsReview: true, retryable: false };
    return { summary, receipt, directory: folder };
  } catch { return unconfirmed(); }
}

// An exited source alone cannot prove the successor has stopped. Keep the
// original lease if a target may exist, even when its prompt was withheld.
export function requiresHandoffReview(summary) {
  return Boolean(summary && (summary.reason === "external_handoff"
    || !(summary.recordedDelivery === "not_sent" && summary.stage === "stop_source")));
}

// Blocking pauses a claim; it does not settle the successor or release the run.
const unsettled = task => task.status === "in_progress" || task.status === "blocked";

// An external owner can have started a successor without ever writing a local
// receipt. A local pre-stop cancellation says nothing about that successor.
export async function taskHandoffSummary(root, task, journalRoot, record) {
  const saved = (await findTaskHandoff(root, task, journalRoot))?.summary;
  if (!unsettled(task) || !claimFor(task) || requiresHandoffReview(saved)) return saved;
  try {
    const { terminalHasExternalHandoff } = await import("./terminals.mjs");
    if (!await terminalHasExternalHandoff(root, task, record)) return saved;
    return saved ? { ...saved, reason: "external_handoff" } : unconfirmed("external_handoff").summary;
  } catch { return unconfirmed().summary; }
}

// A blocked claim isn't active inbox work, but a successor may still own it.
// Do not let reopening the window or changing owners erase that run binding.
export async function blockedHandoffForRun(root, record, tasks, journalRoot) {
  if (record.agentType !== "codex" || !record.runId) return false;
  for (const task of tasks) {
    if (task.status === "blocked" && task.run?.terminalId === record.id && task.run.runId === record.runId
      && await handoffBlocksRecovery(root, task, journalRoot, record)) return true;
  }
  return false;
}

export async function handoffBlocksRecovery(root, task, journalRoot, record) {
  if (!unsettled(task)) return false;
  return requiresHandoffReview(await taskHandoffSummary(root, task, journalRoot, record));
}
