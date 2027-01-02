import { validPersistedScheduledSends } from "./scheduled-send-schema.mjs";

const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };

function checkProjects(fromProject, toProject) {
  if (!matches(fromProject, PROJECT) || !matches(toProject, PROJECT) || fromProject === toProject)
    fail("invalid_receipt_project_change");
}

function hasFingerprint(receipt) {
  return matches(receipt.fingerprint, FINGERPRINT)
    && (receipt.fingerprintProject === undefined || matches(receipt.fingerprintProject, PROJECT));
}

function moveReceipt(receipt, toProject) {
  return { ...structuredClone(receipt), project: toProject,
    fingerprintProject: receipt.fingerprintProject ?? receipt.project };
}

// These transforms accept parsed, local receipts. Storage, locks and connected
// clients must be handled by the caller before any change can be published.
export function transformDesktopCreationReceipt(receipt, { fromProject, toProject, taskId } = {}) {
  checkProjects(fromProject, toProject);
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || receipt.schemaVersion !== 1
    || receipt.project !== fromProject || !matches(taskId, ID) || receipt.taskId !== taskId
    || !matches(receipt.agentId, ID) || !hasFingerprint(receipt))
    fail("invalid_desktop_creation_receipt");
  // An unfinished bootstrap can still depend on the old name in its native prompt.
  if (receipt.state !== "dispatched") fail("unsupported_desktop_creation_state");
  if (!matches(receipt.threadId, UUID) || !matches(receipt.messageId, ID))
    fail("invalid_desktop_creation_receipt");
  return moveReceipt(receipt, toProject);
}

export function transformScheduledSendReceipts(records, { fromProject, toProject } = {}) {
  checkProjects(fromProject, toProject);
  if (!validPersistedScheduledSends(records, fromProject) || records.some(record =>
    !hasFingerprint(record) || !matches(record.terminalId, UUID)
    || (record.action.type === "task" ? !matches(record.taskId, ID) : record.terminalId !== record.action.terminalId)))
    fail("invalid_scheduled_send_receipt");
  if (records.some(record => record.status === "dispatching")) fail("unsupported_scheduled_send_state");
  return records.map(record => moveReceipt(record, toProject));
}
