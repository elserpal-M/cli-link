import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { atomicWrite } from "./atomic-file.mjs";
import { isCompletedProjectGuard } from "./project-rename-backup.mjs";
import { projectName } from "./project-shared-transform.mjs";
import { child, fold, lockEntry, openRenameInventory, stat } from "./project-rename-storage.mjs";

export const runtimeProjectRoots = Object.freeze({
  antigravityApp: ".runtime/antigravity-app",
  antigravityCreations: ".runtime/antigravity-app/creations",
  imageAssets: ".runtime/image-assets",
  nativeDelegations: ".runtime/native-delegations",
  nativeSettlements: ".runtime/native-settlements",
});
const nativeIndex = runtimeProjectRoots.antigravityCreations + "/.native";
const id = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fingerprint = /^[a-f0-9]{64}$/;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const stamp = value => matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/) && Number.isFinite(Date.parse(value));
const pending = value => ["sending", "uncertain"].includes(value?.state);
const invalid = "invalid_project_state";
const metadataFiles = new Set(["service.json", "catalog.json", "settings.json"]);
const validFingerprint = row => matches(row.fingerprint, fingerprint)
  && (row.fingerprintProject === undefined || projectName(row.fingerprintProject));
const appIdentity = row => matches(row.conversationId, uuid) && row.agentId === "agy-app-" + fold(row.conversationId);

// Sending /compact is not its completion. The app settles both the binding
// and the conversation-wide reservation when progress is observed.
function compactionError(value) {
  if (value == null) return;
  if (!object(value)) return invalid;
  if (pending(value) || value.state === "sent" || value.pendingRequestId && value.pendingRequestId !== value.handledRequestId)
    return "active_antigravity_delivery";
  if (value.state !== undefined && !["idle", "skipped"].includes(value.state)) return invalid;
}

function resolvedDelivery(delivery, deliveries) {
  const { events, resolvedAt, resolvedReason } = delivery;
  if (!stamp(delivery.at) || !stamp(resolvedAt) || Date.parse(resolvedAt) < Date.parse(delivery.at)
    || !["workflow_ack", "native_hook", "native_progress"].includes(resolvedReason)
    || !Array.isArray(events) || !events.length || new Set(events).size !== events.length) return false;
  // A new native turn alone can free the channel without confirming each
  // event. Only accept a complete set of settled per-event receipts.
  return events.every(key => typeof key === "string" && Object.hasOwn(deliveries, key)
    && deliveries[key].state === "sent" && (resolvedReason !== "workflow_ack" || /^message:.+/.test(key)));
}

function validAppMetadata(name, row) {
  if (row.project !== undefined) return false;
  switch (name) {
    case "service.json": return positiveInteger(row.pid) && stamp(row.checkedAt);
    case "settings.json": return positiveInteger(row.revision);
    case "catalog.json": return stamp(row.updatedAt) && Array.isArray(row.chats)
      && row.chats.every(chat => matches(chat?.conversationId, uuid) && chat.project === undefined);
  }
}

function bindingError(row, name) {
  if (!appIdentity(row) || row.agentId !== name || !positiveInteger(row.revision) || typeof row.enabled !== "boolean"
    || !object(row.deliveries) || !Object.values(row.deliveries).every(object)) return invalid;
  if (row.recovery?.state === "waiting" || [row.delivery, row.recovery, row.recovery?.lastAttempt, ...Object.values(row.deliveries)].some(pending))
    return "active_antigravity_delivery";
  if (row.delivery != null && row.delivery.state !== "sent" && !(row.delivery.state === "resolved" && resolvedDelivery(row.delivery, row.deliveries))
    || Object.values(row.deliveries).some(item => !["sent", "historical"].includes(item.state))) return invalid;
  return compactionError(row.compaction);
}

function creationError(row) {
  if (!validFingerprint(row) || !positiveInteger(row.expectedRevision) || !stamp(row.requestedAt)
    || typeof row.cwd !== "string" || !path.isAbsolute(row.cwd) || !matches(row.model, /^[^\s\x00-\x1f]{1,120}$/)) return invalid;
  // An unfinished creation can still be picked up by the service or a native
  // Hook. Failed/cancelled requests may never have obtained a conversation.
  if (!["dispatched", "cancelled", "failed"].includes(row.state)) return "unsupported_antigravity_creation_state";
  if ((row.state === "dispatched" || row.conversationId !== undefined || row.agentId !== undefined) && !appIdentity(row))
    return invalid;
}

function delegationError(row) {
  // open-claude-task also writes a project-less reservation before launch.
  // Its directory establishes ownership, not permission to replay it.
  if (row.state === "preparing") return "unfinished_native_delegation";
  if (row.state !== "opened" || !validFingerprint(row) || !matches(row.terminalId, uuid)
    || row.agentId !== "terminal-claude-" + row.terminalId || !stamp(row.at)) return invalid;
  if (!["launched", "focused"].includes(row.action)) return "unfinished_native_delegation";
}

// settle-native-task normally leaves only its lock directory's recovery base.
// If the controller saved its returned result, check that result, not a guessed
// workflow snapshot, and never re-run a check or open a recovery database.
function settlementError(row) {
  if (!positiveInteger(row.revision) || !Array.isArray(row.checks) || row.checks.length > 20
    || !row.checks.every(check => object(check) && matches(check.command, /^[\w.-]{1,120}$/)
      && (check.args === undefined || Array.isArray(check.args) && check.args.every(arg => typeof arg === "string"))
      && matches(check.code, id) && (check.exitCode === null || Number.isSafeInteger(check.exitCode)))) return invalid;
  if (row.code === "checks_termination_unconfirmed" || row.checks.some(check => check.code === "termination_unconfirmed"))
    return "active_native_settlement";
  const passed = row.checks.every(check => check.exitCode === 0 && check.code === "ok");
  if (row.status === "completed" && row.code === null && passed) return;
  if (row.status === "blocked" && (row.code === "checks_failed" && !passed
    || ["report_snapshot_missing", "workspace_changed_after_report", "checks_changed_workspace", "verification_error"].includes(row.code))) return;
  return "invalid_native_settlement";
}

const validators = { antigravityApp: bindingError, antigravityCreations: creationError,
  nativeDelegations: delegationError, nativeSettlements: settlementError };

// The image writer persists batch directories and numbered WebPs, not an index
// or the absolute source paths returned to the caller. Do not load the codec.
async function inventoryImages({ listing, absolute, locks, block }, { from, files }, counts) {
  const batches = new Set();
  for (const batch of files) {
    if (lockEntry(batch.name) || batch.isSymbolicLink()) continue;
    if (!batch.isDirectory() || !/^batch-[a-zA-Z0-9]{6}$/.test(batch.name) || batches.has(fold(batch.name))) {
      block("unsupported_project_data", from);
      continue;
    }
    batches.add(fold(batch.name));
    const location = child(from, batch.name), entries = await listing(location, from);
    if (!entries) { block("unsafe_project_path", from); continue; }
    await locks(entries, location, undefined, from);
    counts.imageBatches++;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) { block("unsafe_project_path", from); continue; }
      if (lockEntry(entry.name)) continue;
      if (!entry.isFile() || !/^(?:[1-9]|1\d|20)\.webp$/.test(entry.name)) {
        block("unsupported_project_data", from);
        continue;
      }
      const info = await stat(absolute(child(location, entry.name)));
      if (!info?.isFile() || info.nlink !== 1) { block("unsafe_project_path", from); continue; }
      if (!info.size) { block(invalid, from); continue; }
      counts.imageAssets++;
      counts.imageBytes += info.size;
    }
  }
}

async function scan(inventory, rewrite) {
  const { fromProject, toProject, blockers, block, listing, locks, record, projectDirectory } = inventory;
  const directories = [], shared = [], conversations = new Set(), creations = new Map();
  const runtimeCounts = { antigravityApp: 0, antigravityCreations: 0, imageBatches: 0, imageAssets: 0,
    imageBytes: 0, nativeDelegations: 0, nativeSettlements: 0 };
  const plan = { fromProject, toProject, directories, shared, runtimeCounts, blockers };
  if (!listing) return plan;

  async function readRow(location, entry, unversioned = false) {
    if (!entry.isFile()) { block(entry.isSymbolicLink() ? "unsafe_project_path" : "unsupported_project_data", location); return; }
    if (!entry.name.endsWith(".json")) { block("unsupported_project_data", location); return; }
    const row = await record(child(location, entry.name), location);
    if (!object(row)) { block(invalid, location); return; }
    if (row.schemaVersion !== 1 && !(unversioned && row.schemaVersion === undefined)) {
      block(row.schemaVersion === undefined ? invalid : "unsupported_runtime_schema", location);
      return;
    }
    return row;
  }
  function owned(row, location, allowOther = false) {
    if (!projectName(row.project)) { block(invalid, location); return false; }
    if (row.project === fromProject) return true;
    if (fold(row.project) === fold(fromProject)) block("project_name_case_conflict", location);
    else if (fold(row.project) === fold(toProject)) block("target_project_exists", location);
    else if (!allowOther) block(invalid, location);
    return false;
  }
  // Keep private filenames and bodies out of the public plan. Fingerprints
  // include the original request's project; that request is not recoverable
  // from these receipts. Preserve its provenance across successive moves.
  function replace(from, to, name, row, receipt = false) {
    if (!rewrite) return;
    const value = { ...row, project: toProject };
    if (receipt) value.fingerprintProject ??= fromProject;
    rewrite(child(from, name), value, child(to, name));
  }

  for (const [kind, parent] of Object.entries(runtimeProjectRoots)) {
    const entries = await listing(parent);
    await locks(entries, parent);
    for (const entry of entries ?? []) {
      if (lockEntry(entry.name) || entry.isDirectory()) continue;
      if (kind === "antigravityApp" && metadataFiles.has(entry.name)) {
        const row = await readRow(parent, entry);
        if (row && !validAppMetadata(entry.name, row)) block(invalid, parent);
      } else if (!entry.isFile() || !projectName(entry.name)
        || !await isCompletedProjectGuard(inventory.absolute(""), child(parent, entry.name))) {
        block(entry.isSymbolicLink() ? "unsafe_project_path" : "unsupported_project_data", parent);
      }
    }
    const directory = await projectDirectory(parent);
    if (!directory) continue;
    const { from, to, files } = directory;
    directories.push({ kind, from, to });
    if (kind === "imageAssets") {
      await inventoryImages(inventory, directory, runtimeCounts);
      continue;
    }
    const seen = new Set();
    for (const entry of files) {
      if (lockEntry(entry.name)) continue;
      const row = await readRow(from, entry, kind === "nativeDelegations" || kind === "nativeSettlements");
      if (!row) continue;
      const name = entry.name.slice(0, -5);
      if (!matches(name, id) || seen.has(fold(name)) || kind !== "antigravityApp" && row.taskId !== name) {
        block(invalid, from);
        continue;
      }
      seen.add(fold(name));
      const reservation = kind === "nativeDelegations" && row.state === "preparing" && row.project === undefined;
      if (!reservation && !owned(row, from)) continue;
      const error = validators[kind](row, name);
      if (error) { block(error, from); continue; }
      if ((kind === "antigravityApp" || kind === "antigravityCreations") && row.conversationId) {
        const key = fold(row.conversationId);
        conversations.add(key);
        if (kind === "antigravityCreations") {
          if (creations.has(key)) block(invalid, from);
          creations.set(key, row);
        }
      }
      runtimeCounts[kind]++;
      replace(from, to, entry.name, row, kind === "antigravityCreations" || kind === "nativeDelegations");
    }
  }

  // Native hooks look up a creation by conversation, not by project. An index
  // can remain after dispatch, but must agree with its original receipt.
  const indexes = await listing(nativeIndex);
  await locks(indexes, nativeIndex);
  let count = 0;
  for (const entry of indexes ?? []) {
    if (lockEntry(entry.name)) continue;
    const row = await readRow(nativeIndex, entry, true);
    if (!row) continue;
    const source = owned(row, nativeIndex, true);
    if (!matches(row.conversationId, uuid) || entry.name !== fold(row.conversationId) + ".json"
      || !matches(row.taskId, id) || !validFingerprint(row)) { block(invalid, nativeIndex); continue; }
    const receipt = creations.get(fold(row.conversationId));
    if (!source && !receipt) continue;
    if (!source || !receipt || row.taskId !== receipt.taskId || row.conversationId !== receipt.conversationId
      || row.fingerprint !== receipt.fingerprint) { block("invalid_antigravity_native_index", nativeIndex); continue; }
    count++;
    replace(nativeIndex, nativeIndex, entry.name, row);
  }
  if (count) shared.push({ location: nativeIndex, count });

  // Chat preferences and compaction reservations are conversation-global.
  // Validate referenced records, but do not relabel a shared chat or its title.
  for (const [folder, suffix] of [["chats", ".json"], [".targets", ".compaction.json"]]) {
    const location = child(runtimeProjectRoots.antigravityApp, folder), entries = await listing(location);
    await locks(entries, location);
    for (const entry of entries ?? []) {
      const key = fold(entry.name.slice(0, -suffix.length));
      if (!conversations.has(key) || !fold(entry.name).endsWith(suffix)) continue;
      const row = await readRow(location, entry);
      if (!row) continue;
      if (entry.name !== key + suffix || !matches(row.conversationId, uuid) || fold(row.conversationId) !== key
        || row.project !== undefined) block(invalid, location);
      const error = compactionError(folder === "chats" ? row.compaction : row);
      if (error) block(error, location);
    }
  }
  return plan;
}

export function inventoryRuntimeData(inventory) {
  return scan(inventory, inventory.rewrite);
}

export async function planRuntimeDataMigration(dataRoot, change) {
  return inventoryRuntimeData(await openRenameInventory(dataRoot, change));
}

// Fixture-only structural simulation, NOT an online migration or replay API.
// Accept only a dedicated mkdtemp child of tmpdir(). Never trust caller-supplied
// operations, paths or an old dry run: validate the entire tree before writing.
export async function applyRuntimeDataMigrationToSyntheticRoot(dataRoot, change) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot) || path.dirname(path.resolve(dataRoot)) !== path.resolve(tmpdir())
    || !/^cli-link-rename-synthetic-[a-zA-Z0-9]{6}$/.test(path.basename(path.resolve(dataRoot))))
    throw Object.assign(new Error("synthetic_root_required"), { code: "synthetic_root_required" });
  const inventory = await openRenameInventory(dataRoot, change), replacements = new Map();
  const plan = await scan(inventory, (_source, value, destination) => replacements.set(destination, value));
  if (plan.blockers.length) throw Object.assign(new Error("runtime_data_migration_blocked"),
    { code: "runtime_data_migration_blocked", blockers: plan.blockers });
  const { absolute } = inventory;
  for (const { from, to } of plan.directories) await rename(absolute(from), absolute(to));
  for (const [file, value] of replacements) await atomicWrite(absolute(file), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  return plan;
}
