import { createHash } from "node:crypto";

export const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const KEY = /^[0-9a-f]{64}$/;
export const REQUEST = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
export const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const fields = new Set(["key", "sessionId", "version", "project", "terminalId", "expectedRevision"]);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);

// Card removal is valid before a native session exists. Preserve the original
// operation digest so a missing ID in a history deletion cannot pass as removal.
export function windowRemovalFingerprint(terminalId, expectedRevision) {
  return createHash("sha256").update(JSON.stringify({
    action: "session", terminalId, expectedRevision, operation: "remove_window",
  })).digest("hex");
}

// The existing receipt includes the exact ordered targets, down to their field order.
// Validate and hash that same representation for both initial execution and offline replay.
export function conversationOperationFingerprint({ requestId, action, targets }) {
  if (!matches(requestId, REQUEST) || !["archive", "restore", "delete"].includes(action)
    || !Array.isArray(targets) || targets.length < 1 || targets.length > 50) return null;
  const seen = new Set();
  for (const target of targets) {
    if (!target || typeof target !== "object" || Array.isArray(target) || Object.keys(target).some(key => !fields.has(key))
      || !matches(target.key, KEY) || seen.has(target.key) || !matches(target.sessionId, UUID) || !matches(target.terminalId, UUID)
      || !matches(target.project, PROJECT) || typeof target.version !== "string" || !target.version || target.version.length > 200
      || !Number.isSafeInteger(target.expectedRevision) || target.expectedRevision < 1) return null;
    seen.add(target.key);
  }
  return createHash("sha256").update(JSON.stringify({ action, targets })).digest("hex");
}
