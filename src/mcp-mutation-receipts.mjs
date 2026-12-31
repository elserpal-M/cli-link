const TASK_RECEIPT_FIELDS = [
  "id", "project", "workflowId", "status", "revision", "attempts", "maxAttempts",
  "assignedAgentId", "targetAgentId", "replyToAgentId",
];
const PACKET_METADATA_FIELDS = ["taskId", "workflowId", "agentId", "reviewDecision", "workspaceSnapshot", "reportedModel"];

function ownFields(source, fields) {
  const result = {};
  for (const field of fields) {
    if (source && Object.hasOwn(source, field)) result[field] = source[field];
  }
  return result;
}

function taskReceipt(task, fields = []) {
  return ownFields(task, [...TASK_RECEIPT_FIELDS, ...fields]);
}

function packetMetadataReceipt(metadata) {
  if (metadata == null || typeof metadata !== "object" || Array.isArray(metadata)) return metadata;
  return ownFields(metadata, PACKET_METADATA_FIELDS);
}

function packetReceipt(packet) {
  if (packet == null) return packet;
  const result = ownFields(packet, ["id", "project", "kind", "title", "sender", "parentId", "createdAt"]);
  if (Object.hasOwn(packet, "metadata")) result.metadata = packetMetadataReceipt(packet.metadata);
  return result;
}

function reviewReceipt(review) {
  if (review == null) return review;
  return taskReceipt(review);
}

export function checkpointMutationSummary(task) {
  return {
    projection: "summary",
    receiptType: "checkpoint",
    task: {
      ...taskReceipt(task),
      checkpoint: task.checkpoint,
    },
  };
}

export function updateMutationSummary({ task, activatedReview, packet }) {
  return {
    projection: "summary",
    receiptType: "update",
    task: {
      ...taskReceipt(task, [
        "nextAction", "needsInput", "settlement", "sourcePacketId", "implementationPacketId", "lastPacketId",
      ]),
    },
    activatedReview: reviewReceipt(activatedReview),
    packet: packetReceipt(packet),
  };
}
