import { diagnosticUuid, matchesStoredDiagnostics } from "./channel-diagnostics-storage.mjs";
import { projectName } from "./project-shared-transform.mjs";

const clients = new Set(["codex-cli", "claude", "antigravity-cli"]);
const fold = value => value.toLowerCase();
const fail = code => { throw Object.assign(new Error(code), { code }); };

export const cliDiagnosticFileId = name => typeof name === "string" && name.endsWith(".json")
  ? diagnosticUuid(name.slice(0, -5)) : null;

export function transformProjectCliDiagnostics(saved, { fromProject, toProject, fileName, expectedClient } = {}) {
  if (!projectName(fromProject) || !projectName(toProject) || fold(fromProject) === fold(toProject))
    fail("invalid_project_rename");
  const terminalId = cliDiagnosticFileId(fileName), client = saved?.client ?? "codex-cli";
  if (!terminalId || !clients.has(client) || !projectName(saved?.project)) fail("invalid_project_state");
  if (fold(saved.project) === fold(toProject)) fail("target_project_exists");
  if (fold(saved.project) === fold(fromProject) && saved.project !== fromProject) fail("project_name_case_conflict");
  if (!matchesStoredDiagnostics(saved, { project: fromProject, terminalId, client: expectedClient ?? client }))
    fail("invalid_project_state");
  if (saved.state === "running" || (Number.isFinite(saved.inflight) && saved.inflight > 0))
    fail("active_cli_diagnostics");
  if (saved.state !== "stopped" || (saved.inflight !== undefined && saved.inflight !== 0)) fail("invalid_project_state");

  // Preserve the persisted diagnostics, including fields omitted by the public
  // status response. The log and its terminal/run identities stay unchanged.
  const copy = structuredClone(saved);
  copy.project = toProject;
  return copy;
}
