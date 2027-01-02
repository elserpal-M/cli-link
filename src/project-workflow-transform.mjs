import { projectName } from "./project-shared-transform.mjs";

const entityId = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const collections = { agents: "agentId", tasks: "id", messages: "id", packets: "id" };
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validId = value => typeof value === "string" && entityId.test(value);
const fold = value => value.toLowerCase();
const fail = code => { throw Object.assign(new Error(code), { code }); };
const invalidState = () => fail("invalid_project_state");

// This accepts the full workflow snapshot, including the schema 2 snapshot
// assembled by the reader from old per-record agent, task and message files.
// Count each rewritten project field once, including saved continuation payloads.
export function transformProjectWorkflow(state, change) {
  const { fromProject, toProject } = change ?? {};
  if (!projectName(fromProject) || !projectName(toProject) || fold(fromProject) === fold(toProject))
    fail("invalid_project_rename");
  if (!object(state) || state.schemaVersion !== 2 || !Number.isSafeInteger(state.revision) || state.revision < 0)
    invalidState();
  if (Object.hasOwn(state, "workDeletions")) {
    if (!Array.isArray(state.workDeletions)) invalidState();
    // Deletion replay binds the old project and preview token. Pending cleanup
    // also records exact legacy file hashes, which cannot survive a rewrite.
    if (state.workDeletions.length) fail("unsupported_work_deletion_receipts");
  }

  const fromKey = fold(fromProject), toKey = fold(toProject);
  const requireSource = project => {
    if (!projectName(project)) invalidState();
    if (fold(project) === toKey) fail("target_project_exists");
    if (fold(project) === fromKey && project !== fromProject) fail("project_name_case_conflict");
    if (project !== fromProject) invalidState();
  };
  for (const [collection, idKey] of Object.entries(collections)) {
    const rows = state[collection];
    if (!Array.isArray(rows)) invalidState();
    const identities = new Set();
    for (const row of rows) {
      if (!object(row) || row.schemaVersion !== 1 || !validId(row[idKey])) invalidState();
      requireSource(row.project);
      const id = fold(row[idKey]);
      if (identities.has(id)) invalidState();
      identities.add(id);
      if (collection !== "tasks") continue;

      if (typeof row.status !== "string" || !row.status || (row.run != null && !object(row.run))) invalidState();
      if (["in_progress", "awaiting_review"].includes(row.status) || row.run) fail("active_project_task");
      if (row.continuationRequests === undefined) continue;
      if (!Array.isArray(row.continuationRequests)) invalidState();
      const requests = new Set();
      for (const receipt of row.continuationRequests) {
        if (!object(receipt) || !validId(receipt.requestId) || requests.has(receipt.requestId) ||
          !object(receipt.payload) || receipt.payload.taskId !== row.id) invalidState();
        requireSource(receipt.payload.project);
        requests.add(receipt.requestId);
      }
    }
  }

  const copy = structuredClone(state);
  let count = 0;
  for (const collection of Object.keys(collections)) {
    for (const row of copy[collection]) {
      row.project = toProject;
      count++;
      if (collection !== "tasks") continue;
      // The retry compares this payload to the new request field by field.
      // Other task fingerprints and report scopes have no project component.
      for (const receipt of row.continuationRequests ?? []) {
        receipt.payload.project = toProject;
        count++;
      }
    }
  }
  return { state: copy, count };
}
