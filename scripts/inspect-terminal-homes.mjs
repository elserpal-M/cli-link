// Offline metadata only. No locks, native CLI, history reads, or deletion path.
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { parseWorkflowMetadata } from "../src/workflow-metadata.mjs";
import { windowUsedByWork } from "../src/terminals.mjs";
import { terminalHomeLayout } from "../src/terminal-home.mjs";

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const projectPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const inspect = async file => {
  const info = await lstat(file);
  if (info.isSymbolicLink() || path.relative(file, await realpath(file))) throw new Error("linked");
  return info;
};
async function bytes(file) {
  const info = await inspect(file);
  if (!info.isFile() || info.nlink !== 1) throw new Error("unsafe file");
  return readFile(file);
}

async function inventory(data, homes) {
  const registry = path.join(data, ".runtime", "terminals");
  for (const dir of [data, registry, homes]) if (!(await inspect(dir)).isDirectory()) throw new Error("directory");
  const rows = new Map();
  let unrecognized = 0, incomplete = false;
  for (const entry of await readdir(homes, { withFileTypes: true })) {
    if (!entry.isDirectory() || !idPattern.test(entry.name)) { unrecognized++; continue; }
    const row = { terminalId: entry.name, evidence: new Set(), registered: 0 };
    rows.set(entry.name.toLowerCase(), row);
    try {
      const dir = path.join(homes, entry.name);
      await inspect(dir);
      const names = await readdir(dir, { withFileTypes: true });
      if (names.some(n => n.isSymbolicLink())) row.evidence.add("linked_entry");
      if (names.some(n => /^(sessions|archived_sessions|projects|\.gemini|state_\d+\.sqlite(-wal|-shm)?)$/i.test(n.name)))
        row.evidence.add("native_data");
    } catch { row.evidence.add("unknown"); }
  }
  for (const project of await readdir(registry, { withFileTypes: true })) {
    if (!project.isDirectory() || !projectPattern.test(project.name)) {
      if (project.isSymbolicLink()) incomplete = true;
      continue;
    }
    const dir = path.join(registry, project.name);
    let state;
    try {
      await inspect(dir);
      state = parseWorkflowMetadata(await bytes(path.join(data, project.name, "workflow-state.json")));
      if (!Array.isArray(state.tasks) || !Array.isArray(state.messages)) state = null;
    } catch { state = null; }
    for (const file of await readdir(dir)) {
      const match = /^([a-f0-9-]{36})\.(json|deleted)$/i.exec(file);
      const row = match && rows.get(match[1].toLowerCase());
      if (!row) continue;
      if (match[2] === "deleted") { row.evidence.add("removal_receipt"); continue; }
      try {
        const record = JSON.parse(await bytes(path.join(dir, file)));
        const layout = terminalHomeLayout(record);
        if (record.id !== match[1] || record.project !== project.name || record.schemaVersion !== 1
          || !layout || !record.agentId || !path.isAbsolute(record.homeDirectory)
          || path.relative(record.homeDirectory, layout.expected) || path.relative(layout.expected, path.join(homes, row.terminalId)))
          throw new Error("identity");
        row.registered++;
        if (!["created", "exited", "error"].includes(record.status) || record.lastError === "termination_unconfirmed"
          || [record.runnerPid, record.cliPid, record.launcherPid].some(pid => Number.isSafeInteger(pid) && pid > 0))
          row.evidence.add("process_check");
        if (!state) row.evidence.add("unknown");
        else if (windowUsedByWork(record, state)) row.evidence.add("task_or_mail");
        if (record.nativeSessionId || record.previousNativeSessionIds?.length || record.candidateSessionId)
          row.evidence.add("session_binding");
        if (record.recover || record.autoReceive || record.sessionRecovery || record.taskResume
          || record.launchTaskId || record.desktopSource || record.codexInbox || record.nativeContact
          || record.manualStop?.hold || record.initialTask || record.compactionChange)
          row.evidence.add("reference");
      } catch { row.evidence.add("unknown"); }
    }
  }
  const entries = Array.from(rows.values(), ({ terminalId, evidence, registered }) => {
    if (incomplete || registered !== 1 || !evidence.size) evidence.add("unknown");
    return { terminalId, registered, evidence: [...evidence].sort(), retain: true };
  });
  return { entries, unrecognized, incomplete, readOnly: true };
}

try {
  const { values } = parseArgs({ options: { "data-root": { type: "string" }, terminals: { type: "string" } } });
  const dirs = [values["data-root"], values.terminals];
  if (dirs.some(d => !d || !path.isAbsolute(d))) throw new Error("arguments");
  const result = await inventory(...dirs.map(d => path.resolve(d)));
  console.log(JSON.stringify(result, null, 2));
} catch {
  console.error("Unable to inspect terminal metadata. Supply --data-root and --terminals as absolute, readable directories.");
  process.exitCode = 1;
}
