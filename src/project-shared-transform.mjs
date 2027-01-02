import { parsePanelKey } from "./panel-state.mjs";
import { conversationOperationFingerprint } from "./conversation-operation-schema.mjs";

const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const RESERVED_PROJECT = /^(?:chats$|creations$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))/i;
const AGENT = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const TARGET_FILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/i;
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const fold = value => value.toLowerCase();
const fail = code => Object.assign(new Error(code), { code });
const invalidState = () => fail("invalid_project_state");
export const projectName = name => matches(name, PROJECT) && !name.endsWith(".") && !RESERVED_PROJECT.test(name);

function projectMatch(change) {
  const { fromProject, toProject } = change ?? {};
  if (!projectName(fromProject) || !projectName(toProject) || fold(fromProject) === fold(toProject))
    throw fail("invalid_project_rename");
  const fromKey = fold(fromProject), toKey = fold(toProject);
  return project => {
    if (project.endsWith(".")) throw invalidState();
    const key = fold(project);
    if (key === toKey) throw fail("target_project_exists");
    if (key === fromKey && project !== fromProject) throw fail("project_name_case_conflict");
    return project === fromProject;
  };
}

// Only the structural keys store a panel item identity. Item values, unrelated
// preferences and the saved revision stay intact for the eventual caller.
export function transformPanelProjectReferences(state, change) {
  const isSource = projectMatch(change);
  if (!object(state) || state.schemaVersion !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0)
    throw invalidState();
  const copy = structuredClone(state);
  let count = 0;
  for (const scope of ["work", "terminals"]) {
    const section = copy[scope];
    if (!object(section) || !["recent", "manual"].includes(section.sortMode) || !object(section.items)
      || !Array.isArray(section.order) || section.order.length > 2000 || new Set(section.order).size !== section.order.length)
      throw invalidState();
    if (scope === "work" && section.recentDays !== undefined && (!Number.isSafeInteger(section.recentDays)
      || section.recentDays < 0 || section.recentDays > 3650)) throw invalidState();
    const entries = Object.entries(section.items), replacements = new Map();
    for (const [, item] of entries) {
      if (!object(item) || item.archived !== undefined && typeof item.archived !== "boolean"
        || item.lastUsedAt !== undefined && item.lastUsedAt !== null
          && (typeof item.lastUsedAt !== "string" || !Number.isFinite(Date.parse(item.lastUsedAt)))) throw invalidState();
    }
    for (const key of new Set([...entries.map(([key]) => key), ...section.order])) {
      let parsed;
      try { parsed = parsePanelKey(key, scope); }
      catch { throw invalidState(); }
      if (isSource(parsed.project)) replacements.set(key, `${parsed.kind}:${change.toProject}:${parsed.id}`);
    }
    if (!replacements.size) continue;
    count += replacements.size;
    const replaceKey = key => replacements.get(key) ?? key;
    section.items = Object.fromEntries(entries.map(([key, item]) => [replaceKey(key), item]));
    section.order = section.order.map(replaceKey);
  }
  return { state: copy, count };
}

// The shared file name identifies a native thread. Its payload points at the
// owning project's binding. The unchanged thread and agent IDs stay paired.
export function transformDesktopWakeTargetOwners(records, change) {
  const isSource = projectMatch(change);
  if (!Array.isArray(records)) throw invalidState();
  const files = new Map(), selected = [];
  for (const record of records) {
    if (!object(record) || !matches(record.fileName, TARGET_FILE) || !object(record.value)
      || record.value.schemaVersion !== 1 || !matches(record.value.project, PROJECT) || !matches(record.value.agentId, AGENT))
      throw invalidState();
    const name = record.fileName, key = fold(name);
    if (files.has(key)) throw files.get(key) === name ? invalidState() : fail("desktop_wake_target_case_conflict");
    files.set(key, name);
    selected.push(isSource(record.value.project));
  }
  const copy = structuredClone(records);
  let count = 0;
  for (const [index, record] of copy.entries()) {
    if (!selected[index]) continue;
    record.value.project = change.toProject;
    count++;
  }
  return { records: copy, count };
}

// One batch may span several projects. Retain exact targets, invocations and
// window revisions together. A pending retry must resolve before changing any
// part of its batch, even if the outstanding item belongs to another project.
export function transformConversationOperation(receipt, change) {
  const isSource = projectMatch(change);
  if (!object(receipt) || !Array.isArray(receipt.items) || !object(receipt.revisions)
    || change.fileName !== receipt.requestId + ".json") throw invalidState();
  const { requestId, action, items, revisions } = receipt;
  const fingerprint = rows => conversationOperationFingerprint({ requestId, action, targets: rows.map(row => row?.target) });
  if (!receipt.fingerprint || fingerprint(items) !== receipt.fingerprint) throw invalidState();

  const completed = new Map();
  let changed = false, pending = false;
  for (const [index, { target, invocation, state }] of items.entries()) {
    if (isSource(target.project)) changed = true;
    if (["pending", "prepared", "uncertain"].includes(state)) pending = true;
    else if (!["completed", "failed"].includes(state)) throw invalidState();
    if (invocation === undefined) {
      if (state !== "pending" && state !== "failed") throw invalidState();
      continue;
    }
    if (!object(invocation) || state === "pending" || invocation.project !== target.project
      || invocation.terminalId !== target.terminalId || invocation.sessionId !== target.sessionId
      || invocation.requestId !== requestId + ":" + index || invocation.action !== action
      || invocation.expectedSessionVersion !== target.version
      || !Number.isSafeInteger(invocation.expectedRevision) || invocation.expectedRevision < 1
      || action === "delete" && (invocation.confirmSessionId !== target.sessionId || invocation.removeEmptyWindow !== true))
      throw invalidState();
    if (state === "completed") completed.set(target.project + ":" + target.terminalId, target);
  }
  if (Object.keys(revisions).length !== completed.size) throw invalidState();
  for (const [key, target] of completed) {
    const revision = revisions[key];
    if (revision?.from !== target.expectedRevision || !Number.isSafeInteger(revision.to) || revision.to < 1) throw invalidState();
  }
  if (changed && pending) throw fail("active_conversation_operation");
  const copy = structuredClone(receipt);
  if (!changed) return { receipt: copy, count: 0 };
  for (const item of copy.items) {
    if (item.target.project !== change.fromProject) continue;
    item.target.project = change.toProject;
    if (item.invocation) item.invocation.project = change.toProject;
  }
  copy.revisions = Object.fromEntries(Object.entries(copy.revisions).map(([key, value]) => {
    const target = completed.get(key);
    return [target.project === change.fromProject ? change.toProject + ":" + target.terminalId : key, value];
  }));
  copy.fingerprint = fingerprint(copy.items);
  return { receipt: copy, count: 1 };
}
