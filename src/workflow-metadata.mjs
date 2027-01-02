import { setImmediate as nextTurn } from "node:timers/promises";
import { createHash } from "node:crypto";
import { currentHookBudget } from "./hook-budget.mjs";

// Discovery and registration checks need identities, not saved transcripts.
// Task execution and message delivery still use the full transaction snapshot.
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
// Saving a checkpoint advances its sequence without consuming a task
// revision. Never treat a carried-over checkpoint as the current attempt's.
export function currentCheckpointSequence(task) {
  const checkpoint = task.checkpoint;
  if (checkpoint == null) return task.checkpointSequence ?? null;
  if (checkpoint.attempt !== task.attempts || checkpoint.execution?.startedAt !== task.execution?.startedAt) return null;
  const execution = checkpoint.execution;
  if (!execution || checkpoint.agentId !== task.assignedAgentId || execution.agentId !== task.assignedAgentId
    || execution.attempt !== task.attempts || execution.agentType !== task.execution?.agentType
    || execution.runtime !== task.execution?.runtime || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < 1)
    return 0; // An inconsistent current checkpoint cannot authorize a transition.
  return checkpoint.sequence;
}

const taskFields = ["id", "project", "kind", "title", "status", "assignedAgentId", "targetAgentId", "replyToAgentId",
  "summary", "nextAction", "attempts", "maxAttempts", "reviewDecision", "revision", "createdAt", "updatedAt", "cwd",
  "baseCommit", "workspaceSnapshot", "lastPacketId", "workflowId", "parentTaskId", "reviewTaskId", "priority",
  "workspacePath", "dependsOnTaskId", "attemptGeneration", "dispatchBlocked", "dispatchBlocks", "readyRevision", "pendingSince", "outcomeAt"];
const recordProjections = {
  tasks: task => task && ({
    ...pick(task, taskFields),
    ...(task.checkpoint != null ? { checkpointSequence: currentCheckpointSequence(task) } : {}),
    ...(task.status === "blocked" && Array.isArray(task.continuationRequests) && task.continuationRequests.length
      ? { continuationRequests: task.continuationRequests.slice(-1).map(item => item && pick(item, ["taskRevision"])) } : {}),
    ...(Object.hasOwn(task, "needsInput") ? { needsInput: task.needsInput && typeof task.needsInput === "object" ? {} : task.needsInput } : {}),
    ...(task.execution !== undefined ? { execution: task.execution && pick(task.execution, ["agentId", "agentType", "runtime", "model", "modelSource",
      "attempt", "startedAt", "outputEnabled", "channel", "settings"]) } : {}),
    ...(task.externalResult ? { externalResult: pick(task.externalResult, ["agentType", "sessionId", "controllerAgentId", "receivedAt", "nativeManaged", "reviewedInstructionIds"]) } : {}),
    ...(task.run !== undefined ? { run: task.run && pick(task.run, ["terminalId", "runId", "runnerPid", "workerPid", "workerRole",
      "runnerRecordedAt", "workerRecordedAt", "startedAt"]) } : {}),
    ...(task.progress !== undefined ? { progress: task.progress && pick(task.progress, ["schemaVersion", "startedAt", "updatedAt", "stage",
      "assistantMessages", "toolCalls", "resultSeen", "reportedModel"]) } : {}),
    ...(task.instructions !== undefined ? { instructions: Array.isArray(task.instructions)
      ? task.instructions.map(item => item && pick(item, ["requestId", "status", "createdAt"])) : task.instructions } : {}),
  }),
  messages: message => {
    if (!message) return message;
    const { body, ...metadata } = message;
    return metadata;
  },
  packets: () => undefined,
};

const reportProjection = packet => packet && ({ ...pick(packet, ["id", "project", "kind", "title", "sender", "createdAt"]),
  body: packet.body.slice(0, 240), metadata: packet.metadata && pick(packet.metadata, ["taskId", "summary", "reviewDecision", "execution"]) });
const settingsFields = ["schemaVersion", "revision", "agents", "cliChannelSettings"];
const discard = () => undefined;

export function projectWorkflowMetadata(state, { includePackets = false, settingsOnly = false } = {}) {
  if (settingsOnly) return pick(state, settingsFields);
  return Object.fromEntries(Object.entries(state).map(([key, value]) => [key,
    Object.hasOwn(recordProjections, key) && Array.isArray(value)
      ? value.map(key === "packets" && includePackets ? reportProjection : recordProjections[key]).filter(item => item !== undefined) : value]));
}

// Split only the outer object and its projected record arrays. New/changed values,
// including discarded reports, go through native JSON.parse. A record with the
// same digest as the previously validated bytes may reuse its compact value;
// no raw body/string is retained. The file and Windows read lock are closed.
function* metadataSteps(bytes, { includePackets = false, settingsOnly = false, previousRecords = null, onRecordHashes, historyBytes } = {}) {
  let offset = 0, lastPause = 0;
  const incremental = !includePackets && !settingsOnly && typeof onRecordHashes === "function";
  const hashes = incremental ? {} : null;
  const pause = () => {
    if (offset - lastPause < 256 * 1024) return false;
    lastPause = offset; return true;
  };
  const invalid = () => { throw new SyntaxError("Invalid workflow JSON"); };
  const space = () => { while ([9, 10, 13, 32].includes(bytes[offset])) offset++; };
  const take = code => { space(); if (bytes[offset++] !== code) invalid(); };
  const stringEnd = start => {
    let end = start;
    while ((end = bytes.indexOf(34, end + 1)) !== -1) {
      let slashes = 0;
      for (let i = end - 1; i > start && bytes[i] === 92; i--) slashes++;
      if (slashes % 2 === 0) return end + 1;
    }
    invalid();
  };
  const valueEnd = start => {
    if (bytes[start] === 34) return stringEnd(start);
    if (bytes[start] === 91 || bytes[start] === 123) {
      let depth = 1;
      for (let i = start + 1; i < bytes.length; i++) {
        const code = bytes[i];
        if (code === 34) i = stringEnd(i) - 1;
        else if (code === 91 || code === 123) depth++;
        else if ((code === 93 || code === 125) && --depth === 0) return i + 1;
      }
      invalid();
    }
    let end = start;
    while (end < bytes.length && ![44, 93, 125].includes(bytes[end])) end++;
    return end;
  };
  const read = () => {
    space(); const start = offset;
    offset = valueEnd(start);
    return JSON.parse(bytes.toString("utf8", start, offset));
  };
  const array = function* (project, collection) {
    take(91); space(); const values = [];
    const fingerprints = incremental ? [] : null;
    if (fingerprints) hashes[collection] = fingerprints;
    if (bytes[offset] === 93) { offset++; return values; }
    while (true) {
      let selected;
      if (fingerprints) {
        space(); const start = offset; offset = valueEnd(start);
        const digest = createHash("sha256").update(bytes.subarray(start, offset)).digest("hex");
        const index = fingerprints.length; fingerprints.push(digest);
        selected = previousRecords?.hashes?.[collection]?.[index] === digest
          ? collection === "packets" ? undefined : structuredClone(previousRecords.value[collection][index])
          : project(JSON.parse(bytes.toString("utf8", start, offset)));
      } else selected = project(read());
      if (selected !== undefined) values.push(selected);
      if (pause()) yield;
      space(); const separator = bytes[offset++];
      if (separator === 93) return values;
      if (separator !== 44) invalid();
    }
  };
  take(123); space(); const state = {};
  if (bytes[offset] !== 125) {
    while (true) {
      space(); if (bytes[offset] !== 34) invalid();
      const key = read(); take(58); space();
      const start = offset, history = Object.hasOwn(recordProjections, key);
      const value = history && bytes[offset] === 91
        ? yield* array(settingsOnly ? discard : key === "packets" && includePackets ? reportProjection : recordProjections[key], key) : read();
      if (historyBytes && history) {
        if (Array.isArray(value)) historyBytes.set(key, bytes.subarray(start, offset));
        else historyBytes.delete(key);
      }
      if (hashes && !Array.isArray(value)) delete hashes[key];
      // Match JSON.parse for duplicate keys and an own "__proto__" property.
      if (!settingsOnly || settingsFields.includes(key))
        Object.defineProperty(state, key, { value, enumerable: true, configurable: true, writable: true });
      if (pause()) yield;
      space(); const separator = bytes[offset];
      if (separator === 125) break;
      if (separator !== 44) invalid();
      offset++;
    }
  }
  take(125); space(); if (offset !== bytes.length) invalid();
  if (state.schemaVersion !== 2) throw new Error("Unsupported workflow state version");
  if (hashes) onRecordHashes(hashes);
  return state;
}
export function parseWorkflowMetadata(bytes, options) {
  const steps = metadataSteps(bytes, options);
  let step;
  do { step = steps.next(); } while (!step.done);
  return step.value;
}

// Large display histories must not monopolize the host between filesystem reads.
// Keep native validation and the same record projection; yield only between
// complete records. One unusually large record still requires its own parse.
export async function parseWorkflowMetadataAsync(bytes, { signal = currentHookBudget()?.signal, ...options } = {}) {
  const steps = metadataSteps(bytes, options);
  for (;;) {
    signal?.throwIfAborted();
    const step = steps.next();
    if (step.done) return step.value;
    await nextTurn();
  }
}
