import { createHash } from "node:crypto";

const taskLinks = ["parentTaskId", "dependsOnTaskId", "reviewTaskId"];
const packetLinks = ["sourcePacketId", "lastPacketId", "implementationPacketId"];
const resultEntries = (task) => [...(task.resultHistory ?? []), ...(task.reviewAttempts ?? [])];
const producedPackets = (task) => [task.lastPacketId, ...resultEntries(task).map(item => item.packetId)].filter(Boolean);
const referencedPackets = (task) => [...packetLinks.map(key => task[key]),
  ...resultEntries(task).flatMap(item => [item.packetId, item.implementationPacketId])].filter(Boolean);
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sorted = (items) => [...items].sort((a, b) => a.id.localeCompare(b.id));
export const retiredWorkIds = (state, kind) => new Set((state.workDeletions ?? []).flatMap(receipt => receipt[kind] ?? []));
export function assertWorkNotDeleted(state, kind, ids) {
  const retired = retiredWorkIds(state, kind);
  if (ids.some(id => id && retired.has(id))) {
    throw Object.assign(new Error("This work item was permanently deleted."), { code: "work_deleted", status: 410 });
  }
}

// Pure preview only. The mutation layer must reload under the project lock,
// compare the token and check live executions, reservations and wake deliveries.
// No paths, transcript bodies or task instructions leave this function.
export function planWorkDeletion({ project, tasks, packets, messages }, target) {
  if (!["task", "packet"].includes(target?.kind) || typeof target.id !== "string") {
    throw Object.assign(new Error("Invalid work target."), { code: "invalid_work_target", status: 400 });
  }
  const source = (target.kind === "task" ? tasks : packets).find(item => item.id === target.id);
  if (!source) throw Object.assign(new Error("Work item does not exist."), { code: "work_not_found", status: 404 });
  const blockers = [];
  const block = (kind, id, code) => blockers.push({ kind, id, code });
  const selectedTasks = target.kind === "task"
    ? tasks.filter(task => task.id === source.id || (source.workflowId && task.workflowId === source.workflowId)) : [];
  const taskIds = new Set(selectedTasks.map(task => task.id));
  const packetIds = new Set(target.kind === "packet" ? [source.id] : selectedTasks.flatMap(producedPackets));
  for (const packet of packets) if (taskIds.has(packet.metadata?.taskId)) packetIds.add(packet.id);
  const selectedPackets = packets.filter(packet => packetIds.has(packet.id));
  const selectedMessages = messages.filter(message => taskIds.has(message.taskId) || packetIds.has(message.packetId));

  for (const task of selectedTasks) {
    if (["in_progress", "awaiting_review"].includes(task.status) || task.settlement?.state === "checks_pending") {
      block("task", task.id, "work_active");
    }
  }
  for (const task of tasks) {
    if (taskIds.has(task.id)) continue;
    if (taskLinks.some(key => taskIds.has(task[key])) || referencedPackets(task).some(id => packetIds.has(id))) {
      block("task", task.id, "work_referenced");
    }
  }
  for (const packet of packets) {
    if (packetIds.has(packet.id)) {
      if (target.kind === "packet" && tasks.some(task => task.id === packet.metadata?.taskId)) {
        block("packet", packet.id, "work_referenced");
      }
      if (packet.metadata?.taskId && !taskIds.has(packet.metadata.taskId) && target.kind === "task") {
        block("packet", packet.id, "packet_owned_elsewhere");
      }
    } else if (packetIds.has(packet.parentId)) block("packet", packet.id, "work_referenced");
  }
  // A notice belonging to another task must not disappear as collateral damage.
  for (const message of selectedMessages) {
    if (message.taskId && !taskIds.has(message.taskId)) block("message", message.id, "work_referenced");
  }
  for (const [kind, items] of [["task", tasks], ["packet", packets], ["message", messages]]) {
    const ids = new Set();
    for (const item of items) {
      if (ids.has(item.id)) block(kind, item.id, "duplicate_work_identity");
      if (item.project !== project) block(kind, item.id, "work_project_mismatch");
      ids.add(item.id);
    }
  }
  const orderedBlockers = blockers.sort((a, b) => `${a.kind}:${a.id}:${a.code}`.localeCompare(`${b.kind}:${b.id}:${b.code}`));
  return {
    project, target: { kind: target.kind, id: target.id },
    tasks: sorted(selectedTasks).map(({ id, title, createdAt, revision }) => ({ id, title, createdAt, revision })),
    packets: sorted(selectedPackets).map(({ id, title, createdAt }) => ({ id, title, createdAt })),
    messageIds: selectedMessages.map(item => item.id).sort(),
    blockers: orderedBlockers,
    token: digest({ project, target: { kind: target.kind, id: target.id },
      tasks: sorted(selectedTasks), packets: sorted(selectedPackets), messages: sorted(selectedMessages), blockers: orderedBlockers }),
  };
}
