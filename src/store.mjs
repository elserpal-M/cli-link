import { randomUUID, createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { withProjectLock, readWorkflowSnapshot } from "./workflow.mjs";
import { assertWorkNotDeleted, retiredWorkIds } from "./work-delete-plan.mjs";
import { atomicWrite } from "./atomic-file.mjs";
export { atomicWrite } from "./atomic-file.mjs";

const PROJECT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PACKET_ID_PATTERN = /^[a-z0-9-]{1,80}$/i;

export const PROJECT_STATE_TEMPLATE = `# Project State

## Goal

## Accepted Decisions

## Current Baseline

## Active Work

## Safety Boundaries

## Open Questions

## Last Verified
`;

function requireMatch(value, pattern, label) {
  if (typeof value !== "string" || !pattern.test(value)) {
    const hint = label === "project"
      ? " (use an ASCII project ID starting with a letter or digit using only a-z, 0-9, '.', '_', or '-', max 64 chars)"
      : " (use ASCII letters, digits, or '-')";
    throw new Error(`${label} contains unsupported characters${hint}`);
  }
  return value;
}

export function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function statePath(root, project) {
  return path.join(root, requireMatch(project, PROJECT_PATTERN, "project"), "project-state.md");
}

function packetPath(root, project, packetId) {
  return path.join(
    root,
    requireMatch(project, PROJECT_PATTERN, "project"),
    "packets",
    `${requireMatch(packetId, PACKET_ID_PATTERN, "packetId")}.json`,
  );
}

export async function getProjectState(root, project) {
  const filePath = statePath(root, project);
  const content = await readFile(filePath, "utf8").catch((error) => {
    if (error.code === "ENOENT") return PROJECT_STATE_TEMPLATE;
    throw error;
  });
  return { project, content, sha256: sha256(content), exists: content !== PROJECT_STATE_TEMPLATE };
}

export async function publishPacket(root, input) {
  requireMatch(input.project, PROJECT_PATTERN, "project");
  return withProjectLock(root, input.project, state => publishPacketInState(state, input));
}

function publishPacketInState(state, input) {
  assertWorkNotDeleted(state, "packetIds", [input.parentId]);
  assertWorkNotDeleted(state, "taskIds", [input.metadata?.taskId]);
  assertWorkNotDeleted(state, "workflowIds", [input.metadata?.workflowId]);
  const createdAt = new Date().toISOString();
  const packet = {
    schemaVersion: 1,
    id: `${createdAt.replace(/\D/g, "").slice(0, 17)}-${randomUUID()}`,
    project: input.project,
    kind: input.kind,
    title: input.title,
    body: input.body,
    sender: input.sender,
    parentId: input.parentId ?? null,
    createdAt,
    metadata: input.metadata ?? {},
  };
  (state.packets ??= []).push(packet);
  return packet;
}

export async function getPacket(root, project, packetId) {
  const state = await readWorkflowSnapshot(root, project, { committedOnly: true });
  assertWorkNotDeleted(state, "packetIds", [packetId]);
  const packet = await readFile(packetPath(root, project, packetId), "utf8")
    .then(JSON.parse)
    .catch(async (error) => {
      if (error.code !== "ENOENT") throw error;
      return state.packets.find((item) => item.id === packetId);
    });
  if (!packet) throw new Error(`Packet ${packetId} does not exist`);
  if (packet.project !== project || packet.id !== packetId) {
    throw new Error("Packet identity does not match its path");
  }
  return packet;
}

async function legacyPacketsIn(directory, readLegacyPacket, exactIds) {
  const files = exactIds ? [...new Set(exactIds)].map(id => `${requireMatch(id, PACKET_ID_PATTERN, "packetId")}.json`)
    : await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map((file) => (readLegacyPacket ? readLegacyPacket(path.join(directory, file)) : readFile(path.join(directory, file), "utf8").then(JSON.parse))
        .catch(error => error.code === "ENOENT" ? null : Promise.reject(error))),
  );
}

// A supplied workflow read can run alongside the independent legacy directory.
// Other callers still collect legacy files before reading current tombstones.
export async function listPackets(root, project, { kind, limit = 20, taskIds, packetIds, includeBodyPreview = true, readLegacyPacket, exactPacketIdsOnly = false } = {}, workflowSnapshot) {
  requireMatch(project, PROJECT_PATTERN, "project");
  const [legacyPackets, snapshot] = await Promise.all([
    legacyPacketsIn(path.join(root, project, "packets"), readLegacyPacket, exactPacketIdsOnly ? packetIds ?? [] : null), workflowSnapshot,
  ]);
  const state = snapshot ?? await readWorkflowSnapshot(root, project, { committedOnly: true });
  const retired = retiredWorkIds(state, "packetIds");
  const packets = [...legacyPackets, ...(state.packets ?? [])].filter(packet => packet && !retired.has(packet.id));
  return packets
    .filter(packet => !exactPacketIdsOnly || packetIds?.includes(packet.id))
    .filter((packet) => !kind || packet.kind === kind)
    .filter((packet) => !taskIds && !packetIds || taskIds?.includes(packet.metadata?.taskId) || packetIds?.includes(packet.id))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, limit)
    .map(({ body, ...summary }) => includeBodyPreview ? { ...summary, bodyPreview: body.slice(0, 240) } : summary);
}

// Display requests retain only the preview they actually return. Every request
// still enumerates files and checks identity/version; exact packet/control reads
// do not use this cache. Pending reads are shared within this dashboard instance.
export function createPacketSummaryReader() {
  const summaries = new Map(), pending = new Map();
  // Cold record lists can contain hundreds of legacy files across projects.
  // Bound this display reader so their metadata/body reads leave room for the
  // current window, workflow locks and controls in the same filesystem queue.
  let active = 0;
  const waiting = [];
  const version = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const read = async file => {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink()) return JSON.parse(await readFile(file, "utf8"));
    const generation = version(info), cached = summaries.get(file);
    if (cached?.generation === generation) return structuredClone(cached.summary);
    summaries.delete(file);
    const key = JSON.stringify([file, generation]);
    if (!pending.has(key)) {
      const promise = readFile(file, "utf8").then(JSON.parse).then(async packet => {
        const summary = { ...packet, body: packet.body.slice(0, 240) };
        const after = await lstat(file);
        if (after.isFile() && !after.isSymbolicLink() && version(after) === generation) {
          summaries.set(file, { generation, summary });
          if (summaries.size > 512) summaries.delete(summaries.keys().next().value);
        }
        return summary;
      }).finally(() => pending.delete(key));
      pending.set(key, promise);
    }
    return structuredClone(await pending.get(key));
  };
  return async file => {
    if (active === 4) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try { return await read(file); }
    finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}

export async function proposeStateUpdate(root, input) {
  const current = await getProjectState(root, input.project);
  return publishPacket(root, {
    project: input.project,
    kind: "state_proposal",
    title: input.title,
    body: input.proposedState,
    sender: input.sender,
    metadata: { reason: input.reason, baseStateSha256: current.sha256 },
  });
}

export async function acceptStateUpdate(root, { project, packetId, confirmation }) {
  if (confirmation !== "USER_CONFIRMED") {
    throw new Error("State updates require the exact confirmation USER_CONFIRMED");
  }
  return withProjectLock(root, project, async state => {
    const proposal = await getPacket(root, project, packetId);
    if (proposal.kind !== "state_proposal") {
      throw new Error("Only a state_proposal packet can update project state");
    }
    const current = await getProjectState(root, project);
    if (proposal.metadata.baseStateSha256 !== current.sha256) {
      throw new Error("Project state changed after this proposal; create a new proposal from the current state");
    }
    await atomicWrite(statePath(root, project), proposal.body);
    return publishPacketInState(state, {
      project,
      kind: "state_update_applied",
      title: `Applied: ${proposal.title}`,
      body: `Accepted project state update from packet ${proposal.id}.`,
      sender: "user",
      parentId: proposal.id,
      metadata: { stateSha256: sha256(proposal.body) },
    });
  });
}
