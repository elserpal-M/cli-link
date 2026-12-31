import { createHash } from "node:crypto";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";
import { withProjectLock, readWorkflowSnapshot } from "./workflow.mjs";
import { observeExecutions } from "./handoff.mjs";
import { planWorkDeletion, retiredWorkIds } from "./work-delete-plan.mjs";
import { withWorkDeletionTerminals } from "./terminals.mjs";
import { workDeletionWakeBlockers } from "./desktop-wake.mjs";
import { workDeletionAppBlockers } from "./antigravity-app.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const read = file => readFile(file, "utf8").catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
const targetOf = target => {
  if (!target || Object.keys(target).some(key => !["kind", "id"].includes(key)) ||
    !["task", "packet"].includes(target.kind) || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(target.id ?? "") ||
    target.kind === "packet" && !/^[a-z0-9-]{1,80}$/i.test(target.id)) fail("invalid_work_target", 400);
  return { kind: target.kind, id: target.id };
};
const receiptView = receipt => Object.fromEntries(["requestId", "target", "token", "state", "taskIds",
  "packetIds", "messageIds", "deletedAt"].map(key => [key, receipt[key]]));

async function legacyPackets(root, project, state) {
  const directory = path.join(root, project, "packets");
  const retired = retiredWorkIds(state, "packetIds");
  const files = await readdir(directory).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  return Promise.all(files.filter(name => /^[a-z0-9-]{1,80}\.json$/i.test(name) && !retired.has(name.slice(0, -5)))
    .map(async name => {
      const packet = JSON.parse(await readFile(path.join(directory, name), "utf8"));
      if (packet.id !== name.slice(0, -5) || packet.project !== project) fail("work_identity_mismatch");
      return packet;
    }));
}

async function preview(root, project, state, target, terminalBlockers) {
  const plan = planWorkDeletion({ project, tasks: state.tasks, messages: state.messages,
    packets: [...(state.packets ?? []), ...await legacyPackets(root, project, state)] }, target);
  const ids = new Set(plan.tasks.map(item => item.id));
  const tasks = state.tasks.filter(task => ids.has(task.id));
  const observations = await observeExecutions(tasks);
  for (const [index, task] of tasks.entries()) if (["running", "unknown"].includes(observations[index].state))
    plan.blockers.push({ kind: "task", id: task.id, code: "work_execution_active" });
  plan.blockers.push(...await terminalBlockers(tasks), ...await workDeletionWakeBlockers(root, project, ids),
    ...await workDeletionAppBlockers(root, project, ids));
  return plan;
}

export function selectPendingWorkDeletions(state) {
  return (state.workDeletions ?? [])
    .filter(receipt => receipt.state === "cleanup_pending").map(receiptView);
}

export async function listPendingWorkDeletions(root, project) {
  return selectPendingWorkDeletions(await readWorkflowSnapshot(root, project));
}

export async function previewWorkDeletion(root, { project, target }) {
  target = targetOf(target);
  return withWorkDeletionTerminals(root, project, terminalBlockers =>
    withProjectLock(root, project, async state => {
      const prior = (state.workDeletions ?? []).find(receipt =>
        receipt[target.kind === "task" ? "taskIds" : "packetIds"].includes(target.id));
      if (prior) {
        if (prior.state === "deleted") fail("work_deleted", 410);
        return { project, ...receiptView(prior) };
      }
      return preview(root, project, state, target, terminalBlockers);
    }, { skipCommit: () => true }));
}

// Only the three legacy record directories are eligible. A linked directory or
// non-file entry must never turn record cleanup into project/session deletion.
async function cleanupFile(root, project, folder, id) {
  if (!["tasks", "packets", "messages"].includes(folder) || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(id))
    fail("work_identity_mismatch");
  const file = path.join(root, project, folder, id + ".json");
  for (const entry of [path.join(root, project), path.dirname(file), file]) {
    const info = await lstat(entry).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    if (info?.isSymbolicLink() || info && (entry === file ? !info.isFile() : !info.isDirectory()))
      fail("work_cleanup_identity_changed");
  }
  return file;
}

async function cleanupEntries(root, project, plan) {
  const entries = [];
  for (const [folder, ids] of [["tasks", plan.tasks.map(item => item.id)],
    ["packets", plan.packets.map(item => item.id)], ["messages", plan.messageIds]]) {
    for (const id of ids) {
      const content = await read(await cleanupFile(root, project, folder, id));
      if (content === null) continue;
      const record = JSON.parse(content);
      if (record.id !== id || record.project !== project) fail("work_identity_mismatch");
      entries.push({ folder, id, hash: hash(content) });
    }
  }
  return entries;
}

export async function deleteWork(root, input) {
  const { project, requestId, token } = input;
  const target = targetOf(input.target);
  if (!/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(requestId ?? "") || !/^[a-f0-9]{64}$/.test(token ?? ""))
    fail("invalid_work_delete_request", 400);
  const fingerprint = hash(JSON.stringify({ project, target, token }));
  await withWorkDeletionTerminals(root, project, terminalBlockers =>
    withProjectLock(root, project, async state => {
      const old = (state.workDeletions ?? []).find(item => item.requestId === requestId);
      if (old) {
        if (old.fingerprint !== fingerprint) fail("work_delete_request_conflict");
        return false;
      }
      const plan = await preview(root, project, state, target, terminalBlockers);
      if (plan.token !== token) fail("work_delete_preview_changed");
      if (plan.blockers.length) fail("work_delete_blocked");
      const taskIds = new Set(plan.tasks.map(item => item.id)), packetIds = new Set(plan.packets.map(item => item.id));
      const selected = state.tasks.filter(task => taskIds.has(task.id));
      const cleanup = await cleanupEntries(root, project, plan);
      const receipt = { requestId, fingerprint, target, token, taskIds: [...taskIds], packetIds: [...packetIds],
        workflowIds: [...new Set(selected.map(task => task.workflowId).filter(Boolean))],
        messageIds: plan.messageIds, cleanup, state: "cleanup_pending", deletedAt: new Date().toISOString() };
      state.tasks = state.tasks.filter(task => !taskIds.has(task.id));
      state.packets = (state.packets ?? []).filter(packet => !packetIds.has(packet.id));
      state.messages = state.messages.filter(message => !plan.messageIds.includes(message.id));
      (state.workDeletions ??= []).push(receipt);
      return true;
    }, { skipCommit: changed => !changed }));
  // Persist removal and a small identity-only receipt first. A crash or locked
  // legacy file leaves a visible retry; never report success while bodies remain.
  return withProjectLock(root, project, async state => {
    const receipt = state.workDeletions.find(item => item.requestId === requestId);
    if (receipt.fingerprint !== fingerprint) fail("work_delete_request_conflict");
    try {
      for (const entry of receipt.cleanup) {
        const file = await cleanupFile(root, project, entry.folder, entry.id);
        const content = await read(file);
        if (content === null) continue;
        if (hash(content) !== entry.hash) fail("work_cleanup_identity_changed");
        await unlink(file);
      }
    } catch (error) {
      if (error.code === "work_cleanup_identity_changed") throw error;
      return { ...receiptView(receipt), errorCode: "work_cleanup_pending" };
    }
    receipt.cleanup = [];
    receipt.state = "deleted";
    return receiptView(receipt);
  });
}
