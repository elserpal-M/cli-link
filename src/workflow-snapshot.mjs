import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { currentHookBudget } from "./hook-budget.mjs";
import { parseWorkflowMetadataAsync, projectWorkflowMetadata } from "./workflow-metadata.mjs";

const PROJECT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
export const LARGE_WORKFLOW_BYTES = 8 * 1024 * 1024;

export function validate(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) {
    const hint = label === "project"
      ? " (use an ASCII project ID starting with a letter or digit using only a-z, 0-9, '.', '_', or '-', max 64 chars)"
      : " (use ASCII letters, digits, '.', '_', or '-')";
    throw new Error(`${label} contains unsupported characters${hint}`);
  }
  return value;
}

export function projectId(project) {
  return validate(project, PROJECT_PATTERN, "project");
}

export function entityId(value, label = "id") {
  return validate(value, ID_PATTERN, label);
}

export function projectDir(root, project) {
  return path.join(root, projectId(project));
}

export async function workflowFileInfo(root, project) {
  try {
    const info = await lstat(path.join(projectDir(root, project), "workflow-state.json"), { bigint: true });
    return info.isFile() && info.ino > 0n && typeof info.mtimeNs === "bigint" && typeof info.ctimeNs === "bigint"
      ? { generation: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"), size: info.size } : null;
  } catch { return null; }
}

export async function workflowFileVersion(root, project) {
  return (await workflowFileInfo(root, project))?.generation ?? null;
}

export function releaseWorkflowContents(contents) {
  if (contents?.byteLength >= LARGE_WORKFLOW_BYTES && contents.byteLength === contents.buffer.byteLength)
    contents.buffer.transfer(0);
}

export async function decodeWorkflowState(contents, statePath, signal = currentHookBudget()?.signal) {
  signal?.throwIfAborted();
  if (contents === null) {
    const projectDirectory = path.dirname(statePath);
    const readLegacy = async (folder) => {
      const directory = path.join(projectDirectory, folder);
      const files = await readdir(directory).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
      const records = files.filter(file => file.endsWith(".json"));
      if (!signal) return Promise.all(records.map(file => readFile(path.join(directory, file), "utf8").then(JSON.parse)));
      const result = [];
      for (const file of records) {
        signal.throwIfAborted();
        result.push(JSON.parse(await readFile(path.join(directory, file), { encoding: "utf8", signal })));
      }
      return result;
    };
    return {
      schemaVersion: 2,
      agents: await readLegacy("agents"),
      tasks: await readLegacy("tasks"),
      messages: await readLegacy("messages"),
      packets: [],
      revision: 0,
    };
  }
  const state = JSON.parse(contents.toString("utf8"));
  if (state.schemaVersion !== 2) throw new Error("Unsupported workflow state version");
  return state;
}

// A read-only observer can use the last committed file while a writer prepares
// its replacement. Copy via one handle, close it before decoding, and tolerate
// a short Windows sharing conflict at the rename boundary. Never retry a parse.
export async function readCommittedBytes(file, signal) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await readFile(file, signal ? { signal } : undefined); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      if (process.platform !== "win32" || !["EPERM", "EBUSY"].includes(error.code) || attempt >= 4) throw error;
      await new Promise(resolve => setTimeout(resolve, 3 + Math.random() * (5 << attempt)));
    }
  }
}

export async function readCommittedMetadata(root, project, { signal = currentHookBudget()?.signal } = {}) {
  const file = path.join(projectDir(root, project), "workflow-state.json");
  const contents = await readCommittedBytes(file, signal);
  try {
    if (contents === null) return projectWorkflowMetadata(await decodeWorkflowState(null, file, signal));
    return await parseWorkflowMetadataAsync(contents, { signal });
  } finally { releaseWorkflowContents(contents); }
}
