import { blockerList, child, detachedLockName, fold, lockEntry, openRenameInventory, projectListing, recoveryEntry, stat } from "./project-rename-storage.mjs";
import { inspectTerminalReceipts, planTerminalReceipts } from "./project-rename-receipts.mjs";
import { inventoryRuntimeData, runtimeProjectRoots } from "./project-rename-runtime-data.mjs";
import { projectName, transformConversationOperation, transformDesktopWakeTargetOwners, transformPanelProjectReferences } from "./project-shared-transform.mjs";
import { transformDesktopCreationReceipt, transformScheduledSendReceipts } from "./project-receipt-transform.mjs";
import { transformProjectWorkflow } from "./project-workflow-transform.mjs";
import { DIAGNOSTIC_FILE_LIMIT } from "./channel-diagnostics-storage.mjs";
import { cliDiagnosticFileId, transformProjectCliDiagnostics } from "./project-cli-diagnostics-transform.mjs";

const projectRoots = {
  workflow: "",
  terminals: ".runtime/terminals",
  scheduledSends: ".runtime/scheduled-sends",
  desktopWake: ".runtime/desktop-wake",
  desktopCreations: ".runtime/desktop-creations",
  cliDiagnostics: ".runtime/channel-diagnostics/cli",
};
const allProjectRoots = { ...projectRoots, ...runtimeProjectRoots };
const globalRuntimeDirectories = new Set(["antigravity-profiles", "channel-routes", "conversation-operations",
  "guard-incidents", "project-migrations"]);
const workflowFiles = new Set(["workflow-state.json", "project-state.md"]);
const workflowFolders = { agents: "agentId", tasks: "id", messages: "id", packets: "id" };
const legacyPacketFile = /^[a-z0-9-]{1,80}\.json$/i;
const terminalDiagnosticClients = new Map([["codex", "codex-cli"], ["claude", "claude"], ["antigravity", "antigravity-cli"]]);
const jsonName = name => /\.json$/i.test(name);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Apart from terminal reservations, inspection needs directory names only.
// Never expose the individual reservations, their filenames or rewrite bodies.
export async function inspectProjectStorage(dataRoot) {
  const projects = [], { block, blockers } = blockerList();
  const listing = await projectListing(dataRoot, block);
  if (!listing) return { projects, blockers };
  const locationsByName = new Map(), spellings = new Map();
  for (const [kind, parent] of Object.entries(allProjectRoots)) {
    for (const entry of await listing(parent) ?? []) {
      if (!projectName(entry.name)) continue;
      if (entry.isSymbolicLink()) block("unsafe_project_path", child(parent, entry.name));
      if (!entry.isDirectory()) continue;
      const key = fold(entry.name);
      if (spellings.has(key) && spellings.get(key) !== entry.name)
        block("project_name_case_conflict", child(parent, entry.name));
      spellings.set(key, entry.name);
      if (!locationsByName.has(entry.name)) locationsByName.set(entry.name, []);
      locationsByName.get(entry.name).push(kind);
    }
  }
  for (const project of [...locationsByName.keys()].sort()) {
    const row = { project, locations: locationsByName.get(project) };
    if (row.locations.includes("terminals")) {
      const receipts = await inspectTerminalReceipts(dataRoot, project);
      row.receiptCounts = receipts.receiptCounts;
      for (const { code, location } of receipts.blockers) block(code, location);
    }
    projects.push(row);
  }
  return { projects, blockers };
}

// This is a read-only inventory of an offline data root. A clean result reflects
// the saved observations only. The caller must still quiesce all writers and recheck
// the source and destination under that barrier before publishing any changes.
export function preflightProjectRename(dataRoot, change) {
  return scanProjectRename(dataRoot, change);
}

// Only the offline rehearsal consumes this private plan. A blocked scan never
// yields partial writes; the CLI receives only the public inventory above.
export async function planProjectRename(dataRoot, change) {
  const rewrites = [];
  const report = await scanProjectRename(dataRoot, change, rewrites);
  return { ...report, rewrites: report.blockers.length ? [] : rewrites, toJSON: () => report };
}

async function scanProjectRename(dataRoot, change, rewrites) {
  const inventory = await openRenameInventory(dataRoot, change, rewrites);
  const { fromProject, toProject, block, blockers, listing, absolute, locks, record, rewrite, projectDirectory } = inventory;
  const directories = [], shared = [], diagnosticClients = new Map();
  const receiptCounts = { desktopCreations: 0, scheduledSends: 0, terminalRequests: 0, terminalDeletions: 0 };
  const result = { fromProject, toProject, directories, shared, receiptCounts, blockers };
  if (!listing) return result;
  await locks(await listing(projectRoots.terminals), projectRoots.terminals, ".session-lifecycle.lock");
  const scanFiles = async (location, visit, entries) => {
    entries ??= await listing(location);
    if (!entries) return;
    await locks(entries, location);
    for (const entry of entries)
      if (!lockEntry(entry.name) && jsonName(entry.name)) {
        const value = await record(child(location, entry.name), location);
        if (value !== undefined) visit(value, entry.name);
      }
  };
  const convert = (kind, location, operation) => {
    try { receiptCounts[kind] += operation(); }
    catch (error) { block(error.code ?? "invalid_project_state", location); }
  };
  const checkWorkflow = (state, location) => {
    // Report independent pause and deletion conditions together even when the
    // converter stops at the first blocker.
    if (Array.isArray(state?.tasks) && state.tasks.some(task => object(task)
      && (["in_progress", "awaiting_review"].includes(task.status) || object(task.run))))
      block("active_project_task", location);
    if (Array.isArray(state?.workDeletions) && state.workDeletions.length)
      block("unsupported_work_deletion_receipts", location);
    try { return transformProjectWorkflow(state, { fromProject, toProject }).state; }
    catch (error) { block(error.code ?? "invalid_project_state", location); }
  };
  const legacyWorkflowRows = async (from, folder, idKey, readContents) => {
    const location = child(from, folder);
    const entries = await listing(location) ?? [];
    const rows = [];
    await locks(entries, location);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) { block("unsafe_project_path", location); continue; }
      if (lockEntry(entry.name)) continue;
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        block("unsupported_project_data", location);
        continue;
      }
      if (!readContents) continue;
      const value = await record(child(location, entry.name), location);
      if (!object(value) || value[idKey] !== entry.name.slice(0, -5)
        || (folder === "packets" && !legacyPacketFile.test(entry.name))) {
        block("invalid_project_state", location);
        continue;
      }
      rows.push(value);
    }
    return rows;
  };

  for (const [kind, parent] of Object.entries(projectRoots)) {
    const directory = await projectDirectory(parent);
    if (!directory) continue;
    const { from, to, files } = directory;
    directories.push({ kind, from, to });
    switch (kind) {
      case "workflow": {
        for (const entry of files) {
          if (entry.isSymbolicLink() || lockEntry(entry.name)) continue;
          if (workflowFiles.has(entry.name)) {
            if (!entry.isFile()) block("unsafe_project_path", from);
          } else if (!Object.hasOwn(workflowFolders, entry.name)) block("unsupported_project_data", from);
        }
        const storedSnapshot = files.some(entry => entry.name === "workflow-state.json");
        if (storedSnapshot) {
          const file = child(from, "workflow-state.json"), snapshot = await record(file, from);
          if (snapshot !== undefined) {
            const state = checkWorkflow(snapshot, from);
            if (state) rewrite?.(file, state);
          }
        }
        // The workflow reader uses the per-record collections only as a
        // fallback. Legacy packets have an independent live read path.
        const legacy = { schemaVersion: 2, revision: 0 };
        for (const [folder, idKey] of Object.entries(workflowFolders)) {
          legacy[folder] = files.some(entry => entry.name === folder)
            ? await legacyWorkflowRows(from, folder, idKey, !storedSnapshot || folder === "packets") : [];
        }
        const converted = checkWorkflow(legacy, from);
        if (rewrite && converted) for (const [folder, idKey] of Object.entries(workflowFolders)) {
          for (const row of converted[folder]) rewrite(child(child(from, folder), row[idKey] + ".json"), row);
        }
        break;
      }
      case "terminals": {
        const receipts = await planTerminalReceipts(dataRoot, { fromProject, toProject }, (item, fileName) => {
          if (!object(item) || item.project !== fromProject || typeof item.status !== "string")
            return block("invalid_project_state", from);
          const terminalId = cliDiagnosticFileId(fileName), client = terminalDiagnosticClients.get(item.agentType);
          if (terminalId && client && terminalId === item.id) diagnosticClients.set(terminalId, client);
          if (["starting", "running", "stopping", "launch_unknown"].includes(item.status) || item.lastError === "termination_unconfirmed"
            || ["requested", "stopping", "starting", "ready"].includes(item.sessionRecovery?.state))
            block("active_project_terminal", from);
        });
        for (const { code, location } of receipts.blockers) block(code, location);
        Object.assign(receiptCounts, receipts.receiptCounts);
        if (rewrites) rewrites.push(...receipts.rewrites);
        break;
      }
      case "desktopCreations":
        await scanFiles(from, (receipt, name) => convert(kind, from, () => {
          const value = transformDesktopCreationReceipt(receipt, { fromProject, toProject, taskId: name.slice(0, -5) });
          rewrite?.(child(from, name), value);
          return 1;
        }), files);
        if (files.some(entry => !lockEntry(entry.name) && !jsonName(entry.name))) block("unsupported_project_data", from);
        break;
      case "scheduledSends": {
        const records = await record(child(from, "records.json"), from);
        if (records !== undefined) convert(kind, from, () => {
          const value = transformScheduledSendReceipts(records, { fromProject, toProject });
          rewrite?.(child(from, "records.json"), value);
          return value.length;
        });
        if (files.some(entry => !lockEntry(entry.name) && entry.name !== "records.json")) block("unsupported_project_data", from);
        break;
      }
      case "desktopWake":
        await scanFiles(from, (item, name) => {
          if (!object(item) || item.project !== fromProject) return block("invalid_project_state", from);
          const pending = delivery => ["sending", "uncertain"].includes(delivery?.state);
          if (Object.values(item.deliveries ?? {}).some(pending) || pending(item.recovery?.lastAttempt))
            block("active_desktop_delivery", from);
          rewrite?.(child(from, name), { ...item, project: toProject });
        }, files);
        if (files.some(entry => !lockEntry(entry.name) && !jsonName(entry.name))) block("unsupported_project_data", from);
        break;
      case "cliDiagnostics": {
        const terminals = new Set();
        for (const entry of files) {
          if (entry.isSymbolicLink() || lockEntry(entry.name)) continue;
          const terminalId = cliDiagnosticFileId(entry.name);
          if (!entry.isFile() || !terminalId) { block("unsupported_project_data", from); continue; }
          const key = fold(terminalId);
          if (terminals.has(key)) { block("invalid_project_state", from); continue; }
          terminals.add(key);
          const saved = await record(child(from, entry.name), from, DIAGNOSTIC_FILE_LIMIT);
          if (saved === undefined) continue;
          try {
            const value = transformProjectCliDiagnostics(saved, { fromProject, toProject, fileName: entry.name,
              expectedClient: diagnosticClients.get(terminalId) });
            rewrite?.(child(from, entry.name), value);
          } catch (error) { block(error.code ?? "invalid_project_state", from); }
        }
        break;
      }
    }
  }

  const runtime = await inventoryRuntimeData(inventory);
  directories.push(...runtime.directories);
  result.runtimeCounts = runtime.runtimeCounts;

  for (const parent of [".runtime", ".runtime/channel-diagnostics"]) {
    const known = parent === ".runtime" ? new Set(["channel-diagnostics",
      ...Object.values(allProjectRoots).filter(value => value.startsWith(".runtime/")).map(value => value.split("/")[1]),
      ...globalRuntimeDirectories]) : new Set(["cli", "desktop"]);
    for (const entry of await listing(parent) ?? []) {
      if (known.has(entry.name) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      if (parent === ".runtime" && (recoveryEntry(entry.name)
        || fold(detachedLockName.exec(entry.name)?.[1] ?? entry.name) === "panel-state.json.lock")) continue;
      const location = child(parent, entry.name);
      const unknown = await listing(location);
      if (unknown?.some(item => [fold(fromProject), fold(toProject)].includes(fold(item.name))))
        block("unsupported_project_data", location);
    }
  }
  if (!directories.length) block("source_project_not_found");

  const migrations = ".runtime/project-migrations";
  for (const entry of await listing(migrations) ?? []) {
    if (![fromProject, toProject].some(project => fold(entry.name).startsWith(fold(project) + "-to-")
      || fold(entry.name).includes("-to-" + fold(project) + "-"))) continue;
    const location = child(migrations, entry.name);
    if (!(await stat(absolute(location)))?.isDirectory()) { block("unsafe_project_path", migrations); continue; }
    const receipt = await record(child(location, "receipt.json"), migrations);
    if (!["completed", "rolled_back"].includes(receipt?.status)) block("unresolved_project_migration", migrations);
  }

  // Shared record names and bodies must not escape the inventory. Report counts
  // per known location only.
  const checkShared = (location, transform, data, collect) => {
    try {
      const result = transform(data, { fromProject, toProject });
      if (result.count) {
        shared.push({ location, count: result.count });
        if (rewrite) collect(result);
      }
    } catch (error) { block(error.code ?? "invalid_project_state", location); }
  };
  const targets = ".runtime/desktop-wake/.targets", owners = [];
  await scanFiles(targets, (value, fileName) => owners.push({ fileName, value }));
  checkShared(targets, transformDesktopWakeTargetOwners, owners, ({ records }) => {
    for (const { fileName, value } of records) {
      if (value.project === toProject) rewrite(child(targets, fileName), value);
    }
  });
  shared.push(...runtime.shared);
  const operations = ".runtime/conversation-operations";
  const operationFiles = await listing(operations) ?? [];
  let operationCount = 0;
  if (operationFiles.some(entry => !lockEntry(entry.name) && !jsonName(entry.name))) block("unsupported_project_data", operations);
  await scanFiles(operations, (value, fileName) => {
    try {
      const { count, ...result } = transformConversationOperation(value, { fromProject, toProject, fileName });
      operationCount += count;
      if (count && rewrite) {
        const records = Object.values(result);
        if (records.length !== 1 || !object(records[0])) block("invalid_project_state", operations);
        else rewrite(child(operations, fileName), records[0]);
      }
    } catch (error) { block(error.code ?? "invalid_project_state", operations); }
  }, operationFiles);
  if (operationCount) shared.push({ location: operations, count: operationCount });
  const panelLocation = ".runtime/panel-state.json";
  await locks(await listing(".runtime"), ".runtime", "panel-state.json.lock", panelLocation);
  if (await listing(".runtime") !== null) {
    const panel = await record(panelLocation, panelLocation);
    if (panel !== undefined) checkShared(panelLocation, transformPanelProjectReferences, panel,
      ({ state }) => rewrite(panelLocation, state));
  }
  return result;
}
