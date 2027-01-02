const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const diagnosticUuid = value => typeof value === "string" && UUID.test(value) ? value : null;
export const DIAGNOSTIC_LIMITS = Object.freeze({ records: 200, bytes: 2 * 1024 * 1024 });
export const DIAGNOSTIC_FILE_LIMIT = DIAGNOSTIC_LIMITS.bytes + 65536;

export function matchesStoredDiagnostics(saved, identity) {
  return saved?.schemaVersion === 1 && saved.project === identity.project && saved.terminalId === identity.terminalId
    && (saved.client ?? "codex-cli") === (identity.client ?? "codex-cli") && saved.serviceId === identity.serviceId
    && Boolean(diagnosticUuid(saved.runId)) && Array.isArray(saved.records);
}
