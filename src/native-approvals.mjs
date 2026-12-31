import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { redact } from "./progress.mjs";

export const APPROVAL_WAIT_MS = 600000;
export const APPROVAL_HOOK_TIMEOUT_S = 615;
export const panelApprovalsEnabled = record => record.startup?.mode === "saved" && record.startup?.panelApprovals === true;
export const approvalError = (code = "approval_expired") => Object.assign(new Error(code), { code });
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const credentialName = name => /(?:^|[_.-])(?:authorization|password|passwd|credentials?|secret|token|(?:api|access|private)[_-]?key)(?:$|[_.-])/i
  .test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2"));
const credentialAssignment = value => [...value.matchAll(/(?:--?|\$env:|\$)?([a-z_][a-z0-9_.-]*)["']?\s*[:=]|--?([a-z][a-z0-9_-]*)\s+(?=\S)/gi)]
  .some(match => credentialName(match[1] ?? match[2]));

// Only the input of the specific tool waiting for a decision is retained, never a transcript,
// hook payload or permission update. A redacted/shortened input cannot be allowed from the panel.
export function approvalPreview(input) {
  if (input === undefined || input === null) return { preview: "", canAllow: false };
  let sensitive = false;
  const raw = JSON.stringify(input, (key, value) => {
    if (credentialName(key)) {
      sensitive = true;
      return "[redacted]";
    }
    if (typeof value === "string") {
      const clean = stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
      // Command strings are not a shell grammar. Hide the whole value when a credential
      // is detected, including quoted or multiline values that a token regex would truncate.
      if (credentialAssignment(clean) || redact(clean) !== clean) {
        sensitive = true;
        return "[redacted]";
      }
      if (clean !== value) sensitive = true;
      return clean;
    }
    return value;
  }, 2);
  return { preview: raw.slice(0, 8192), canAllow: !sensitive && raw.length <= 8192 };
}

export function newApproval(event, at, deps = {}) {
  return { id: (deps.approvalId ?? randomUUID)(), sessionId: event.session_id,
    state: "pending", createdAt: at, expiresAt: new Date(Date.parse(at) + APPROVAL_WAIT_MS).toISOString(),
    hookPid: deps.hookPid ?? process.pid, cwd: event.cwd, ...approvalPreview(event.tool_input) };
}

export function publicApproval(value) {
  if (!value || !UUID.test(value.id) || !UUID.test(value.sessionId) || !["pending", "decided", "consumed", "native"].includes(value.state)
    || !Number.isFinite(Date.parse(value.expiresAt))) return null;
  return { id: value.id, sessionId: value.sessionId, state: value.state,
    expiresAt: value.expiresAt };
}
