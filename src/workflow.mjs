import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { atomicWrite } from "./atomic-file.mjs";
import { acquireDirectoryLock } from "./lock.mjs";
import { currentHookBudget, requireHookTime } from "./hook-budget.mjs";
import { projectCheckpoint, projectProgress, projectTerminalOutput, redact } from "./progress.mjs";
import { blockingClaims, buildTaskHandoff, observeExecution, observeTaskExecutions, taskInstructionRows } from "./handoff.mjs";
import { assertWorkNotDeleted, retiredWorkIds } from "./work-delete-plan.mjs";
import { parseWorkflowMetadataAsync, projectWorkflowMetadata } from "./workflow-metadata.mjs";
import { findTaskHandoff, handoffBlocksRecovery, requiresHandoffReview, taskHandoffSummary } from "./codex-handoff-recovery.mjs";
import { LARGE_WORKFLOW_BYTES, projectDir, projectId, entityId, validate, workflowFileInfo, workflowFileVersion,
  readCommittedBytes, decodeWorkflowState, releaseWorkflowContents } from "./workflow-snapshot.mjs";
import { acknowledgedBy, automaticDeliveryAfter, matchingMessages, messageMatchesSession, recentDispatch,
  resultTime, selectWorkflowMessages } from "./workflow-messages.mjs";
export { workflowFileVersion } from "./workflow-snapshot.mjs";
export { automaticDeliveryAfter, currentNoticeFilter, messageMatchesSession, messageReadHint, recentDispatch,
  selectMessages, selectWorkflowMessages, staleReplyNotice } from "./workflow-messages.mjs";

const AGENT_TYPES = ["codex", "claude", "antigravity", "kelivo", "system"];
const AGENT_RUNTIMES = ["cli", "desktop", "external"];
const AGENT_STATUSES = ["available", "degraded", "unavailable"];
const AGENT_QUALITIES = ["normal", "degraded", "unknown"];
const TASK_KINDS = ["implementation", "review", "research", "coordination"];
const TASK_STATUSES = [
  "pending",
  "waiting_on_implementation",
  "in_progress",
  "awaiting_review",
  "completed",
  "blocked",
  "cancelled",
];
const MESSAGE_KINDS = ["handoff", "question", "review", "status", "system"];
const LOCK_TIMEOUT_MS = 15000;
const HEALTH_TTL_MS = 5 * 60 * 1000;
export const AGENT_REFRESH_INTERVAL_MS = 60 * 1000;
const DESKTOP_HEARTBEAT_CYCLE_MS = HEALTH_TTL_MS - AGENT_REFRESH_INTERVAL_MS;
const LARGE_HEARTBEAT_INTERVAL_MS = 2 * AGENT_REFRESH_INTERVAL_MS;
export const DESKTOP_OBSERVATION_TTL_MS = 15 * 1000;
const MAX_TASK_INSTRUCTIONS = 32;
const MAX_INSTRUCTION_CHARS = 4000;
const MAX_CONTINUATION_REQUESTS = 40;
const transaction = new AsyncLocalStorage();
const heartbeatOnly = Symbol("heartbeatOnly");
const collections = ["agents", "tasks", "messages"];

function requiredText(value, label, max) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters`);
  }
  return value;
}

function optionalText(value, label, max) {
  if (value === undefined || value === null || value === "") return null;
  return requiredText(value, label, max);
}

function boundedInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer from ${min} to ${max}`);
  return value;
}

// Reply routing may move while a coordinator worker runs. Those routing-only
// revisions do not invalidate the worker's claim; any other change still does.
export function leaseRevision(task) {
  return task.revision - (task.routingRevisions ?? 0);
}

function matchesLease(task, expectedRevision) {
  return task.revision === expectedRevision || leaseRevision(task) === expectedRevision;
}

function entityPath(root, project, folder, id) {
  return path.join(projectDir(root, project), folder, `${entityId(id)}.json`);
}

function newId(prefix) {
  return `${prefix}-${Date.now()}-${randomUUID()}`;
}

function runGit(cwd, args) {
  const result = spawnSync("git", ["-c", "core.longpaths=true", "-C", cwd, ...args], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (result.error || result.status !== 0) return null;
  return String(result.stdout || "").trim();
}

async function readJson(filePath, fallback = null) {
  const collection = path.basename(path.dirname(filePath));
  if (collections.includes(collection)) {
    const statePath = path.join(path.dirname(path.dirname(filePath)), "workflow-state.json");
    const state = await readWorkflowState(statePath);
    return structuredClone(state[collection].find((item) => (item.id ?? item.agentId) === path.basename(filePath, ".json")) ?? fallback);
  }
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJson(filePath, value) {
  const collection = path.basename(path.dirname(filePath));
  if (collections.includes(collection)) {
    const context = transaction.getStore();
    const statePath = path.join(path.dirname(path.dirname(filePath)), "workflow-state.json");
    if (!context || path.resolve(context.statePath) !== path.resolve(statePath)) throw new Error("Workflow writes require the project transaction");
    const list = context.state[collection];
    const key = value.id ?? value.agentId;
    const index = list.findIndex((item) => (item.id ?? item.agentId) === key);
    if (index < 0) list.push(structuredClone(value));
    else list[index] = structuredClone(value);
    return;
  }
  await atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function acquireWorkflowLock(directory, waitMs, snapshotSignal) {
  return acquireDirectoryLock(path.join(directory, ".workflow.lock"), {
    waitMs, snapshotSignal, retryReleaseWithinWait: true, preserveLegacyWorkflow: true,
  });
}

async function readWorkflowContents(statePath, projectLockHeld, waitMs = LOCK_TIMEOUT_MS, onLockedRead, signal = currentHookBudget()?.signal) {
  let release;
  try {
    signal?.throwIfAborted();
    // On Windows, even a delete-sharing reader can block atomic replacement.
    // Use the existing writer lock until readFile has closed its handle.
    if (process.platform === "win32" && !projectLockHeld) {
      release = await acquireWorkflowLock(path.dirname(statePath), waitMs, signal);
      signal?.throwIfAborted();
      if (onLockedRead) await onLockedRead();
    }
    // Hold the Windows read lock only while copying the file. A writer can
    // replace it while the snapshot reader decodes its own bytes.
    return await readFile(statePath, signal ? { signal } : undefined);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  } finally {
    await release?.();
  }
}

async function readWorkflowState(statePath, { projectLockHeld = false, committedOnly = false, waitMs, onLockedRead, metadataOnly = false, heartbeat, signal = currentHookBudget()?.signal } = {}) {
  const context = transaction.getStore();
  if (context && path.resolve(context.statePath) === path.resolve(statePath))
    return metadataOnly ? projectWorkflowMetadata(context.state) : context.state;
  // Explicitly opt in only for observational reads. Controls, projections and
  // reservations still synchronize with a Windows writer; nested reads above
  // must always see their own transaction, including uncommitted changes.
  const contents = committedOnly ? await readCommittedBytes(statePath, signal)
    : await readWorkflowContents(statePath, projectLockHeld, waitMs, onLockedRead, signal);
  if (heartbeat && contents !== null) {
    heartbeat.contents = contents;
    heartbeat.interval = backgroundHeartbeatInterval(contents.length);
    const previousRecords = recentWorkflowMetadata?.file === path.resolve(statePath) ? recentWorkflowMetadata : null;
    return parseWorkflowMetadataAsync(contents, { signal, historyBytes: heartbeat.historyBytes, previousRecords,
      onRecordHashes: previousRecords ? hashes => { heartbeat.hashes = hashes; } : undefined });
  }
  try {
    if (metadataOnly && contents !== null) return await parseWorkflowMetadataAsync(contents, { signal });
    const state = await decodeWorkflowState(contents, statePath, signal);
    return metadataOnly ? projectWorkflowMetadata(state) : state;
  } finally { releaseWorkflowContents(contents); }
}

export async function readWorkflowSnapshot(root, project, options = {}) {
  return readWorkflowState(path.join(projectDir(root, project), "workflow-state.json"),
    { committedOnly: options.committedOnly === true, waitMs: options.waitMs, onLockedRead: options.onLockedRead, metadataOnly: options.metadataOnly === true, signal: options.signal });
}

export async function workflowVersionMatches(root, project, version, waitMs) {
  const release = process.platform === "win32"
    ? await acquireWorkflowLock(projectDir(root, project), waitMs)
    : null;
  try { return version === await workflowFileVersion(root, project); }
  finally { await release?.(); }
}

const pendingWorkflowProjections = new Map();
// Keep registrations and channel preferences only, never task/message bodies.
// Reuse requires the exact file generation; Windows controls still take the
// writer lock before accepting it, so an in-flight registration cannot be missed.
const workflowSettings = new Map();
// Keep one recently used compact discovery only. Repeated panel/guard reads
// need not decode unchanged historical bodies again after pending readers end.
// Full state, packet text and raw file bytes are never retained here.
let recentWorkflowMetadata = null;

export function invalidateWorkflowProjections(root, { keepSettled = false } = {}) {
  const directory = path.resolve(root);
  for (const [key, entry] of pendingWorkflowProjections)
    if (entry.root === directory) pendingWorkflowProjections.delete(key);
  if (keepSettled) return;
  for (const batch of desktopHeartbeatBatches.values())
    if (batch.root === directory) batch.invalidated = true;
  if (recentWorkflowMetadata?.root === directory) recentWorkflowMetadata = null;
  for (const [key, entry] of workflowSettings)
    if (entry.root === directory) workflowSettings.delete(key);
}

// A local heartbeat or task change already decoded the current state under the
// writer lock. Refresh only views that were in use, instead of making the next
// discovery parse that same committed history again. Keep no full state/bytes.
async function refreshCommittedProjections(root, project, statePath, state, hashes) {
  const file = path.resolve(statePath), settings = workflowSettings.get(file);
  const metadata = recentWorkflowMetadata?.file === file ? recentWorkflowMetadata : null;
  if (!settings && !metadata) return;
  try {
    const generation = await workflowFileVersion(root, project);
    if (generation) {
      // Normalize absent/non-finite values as the persisted JSON does. The
      // projection omits task/message/report bodies before this small copy.
      const value = JSON.parse(JSON.stringify(projectWorkflowMetadata(state, { settingsOnly: !metadata })));
      if (settings && workflowSettings.get(file) === settings)
        workflowSettings.set(file, { root: settings.root, generation,
          value: projectWorkflowMetadata(value, { settingsOnly: true }) });
      if (metadata && recentWorkflowMetadata === metadata)
        recentWorkflowMetadata = { root: metadata.root, file, generation, value, hashes };
      return;
    }
  } catch { /* A cache refresh must never change a committed write's receipt. */ }
  if (settings && workflowSettings.get(file) === settings) workflowSettings.delete(file);
  if (metadata && recentWorkflowMetadata === metadata) recentWorkflowMetadata = null;
}

function rememberWorkflowSettings(file, root, generation, value) {
  workflowSettings.set(file, { root: path.resolve(root), generation, value });
  if (workflowSettings.size > 32) workflowSettings.delete(workflowSettings.keys().next().value);
}

// Share the pending file copy, then decode each requested shape at most once.
// Metadata reads never construct the full history; an explicit full reader can
// still join the same bytes. No settled raw/full snapshot is cached here.
export async function readWorkflowProjection(root, project, select, { waitMs = LOCK_TIMEOUT_MS, generation: observedGeneration, metadataOnly = false, readOnlySelection = false } = {}) {
  const file = path.join(projectDir(root, project), "workflow-state.json");
  const settingsOnly = metadataOnly === "settings";
  const metadataOptions = { includePackets: metadataOnly === "records", settingsOnly };
  const projectMetadata = state => projectWorkflowMetadata(state, metadataOptions);
  const context = transaction.getStore();
  if (context && path.resolve(context.statePath) === path.resolve(file))
    return structuredClone(select(metadataOnly ? projectMetadata(context.state) : context.state, null));
  // A display caller that just checked this exact file need not stat it twice.
  let generation = observedGeneration === undefined ? await workflowFileVersion(root, project) : observedGeneration;
  const settingsKey = path.resolve(file), cached = workflowSettings.get(settingsKey);
  if (cached && cached.generation !== generation) workflowSettings.delete(settingsKey);
  // A changed generation cannot reuse the snapshot, but its validated record
  // hashes can still avoid decoding unchanged history in the next projection.
  const previousRecords = recentWorkflowMetadata?.file === settingsKey ? recentWorkflowMetadata : null;
  const reusable = settingsOnly ? cached : metadataOnly === true && recentWorkflowMetadata?.file === settingsKey
    ? recentWorkflowMetadata : null;
  if (generation && reusable?.generation === generation) {
    let release;
    try {
      if (process.platform === "win32")
        release = await acquireWorkflowLock(path.dirname(file), waitMs);
      const currentGeneration = await workflowFileVersion(root, project);
      // Internal read-only selectors need only their selected result copied.
      // Other callbacks keep a private input as well as an independent result.
      if (currentGeneration === generation)
        return structuredClone(select(readOnlySelection ? reusable.value : structuredClone(reusable.value), generation));
      // The writer may have committed while this control waited. Do not join
      // an older display decode that is still finishing outside the lock.
      generation = currentGeneration;
    } finally { await release?.(); }
  }
  if (!generation) {
    if (recentWorkflowMetadata?.file === settingsKey) recentWorkflowMetadata = null;
    const contents = await readWorkflowContents(file, false, waitMs);
    try {
      const snapshot = metadataOnly && contents !== null ? await parseWorkflowMetadataAsync(contents, metadataOptions) : await decodeWorkflowState(contents, file);
      return structuredClone(select(metadataOnly && contents === null ? projectMetadata(snapshot) : snapshot, null));
    } finally { releaseWorkflowContents(contents); }
  }
  const key = JSON.stringify([path.resolve(file), generation, waitMs]);
  let entry = pendingWorkflowProjections.get(key);
  if (!entry) {
    entry = { root: path.resolve(root), readers: 0 };
    let readGeneration = null;
    entry.promise = readWorkflowContents(file, false, waitMs,
      async () => { readGeneration = await workflowFileVersion(root, project); }
    ).then(async contents => ({ contents,
      full: contents === null ? await decodeWorkflowState(contents, file) : null,
      generation: process.platform === "win32" ? readGeneration
        : await workflowFileVersion(root, project) === generation ? generation : null,
    }));
    pendingWorkflowProjections.set(key, entry);
  }
  entry.readers++;
  if (metadataOnly === true) entry.needsMetadata = true;
  let result;
  try {
    result = await entry.promise;
    let snapshot;
    if (metadataOnly) {
      const shape = settingsOnly ? "settings" : metadataOnly === "records" ? "records" : "metadata";
      // A settings request may arrive before a window/guard reader while the
      // same file copy is pending. Decode their required metadata once, rather
      // than parsing every discarded historical record in settings first.
      if (settingsOnly && entry.needsMetadata && !result.full && !result.records)
        result.metadata ??= parseWorkflowMetadataAsync(result.contents, { previousRecords,
          onRecordHashes: hashes => { result.recordHashes = hashes; } });
      const richer = result.full || (shape !== "records" && result.records) || (settingsOnly && result.metadata);
      const decode = () => parseWorkflowMetadataAsync(result.contents, { ...metadataOptions,
        ...(metadataOnly === true ? { previousRecords,
          onRecordHashes: hashes => { result.recordHashes = hashes; } } : {}) });
      // A failed report projection must not make window metadata depend on
      // report-only fields. Reuse its bytes, then validate the smaller view.
      result[shape] ??= richer ? Promise.resolve(richer).then(projectMetadata, result.full ? undefined : decode) : decode();
      snapshot = await result[shape];
    } else snapshot = await (result.full ??= decodeWorkflowState(result.contents, file));
    const previousSettings = workflowSettings.get(settingsKey);
    const canRemember = result.generation && (!previousSettings || previousSettings.generation === result.generation
      || await workflowFileVersion(root, project) === result.generation);
    if (canRemember && pendingWorkflowProjections.get(key) === entry) {
      rememberWorkflowSettings(settingsKey, entry.root, result.generation,
        structuredClone(projectWorkflowMetadata(snapshot, { settingsOnly: true })));
      if (metadataOnly === true && await workflowFileVersion(root, project) === result.generation
        && pendingWorkflowProjections.get(key) === entry)
        recentWorkflowMetadata = { root: entry.root, file: settingsKey, generation: result.generation,
          value: structuredClone(snapshot), hashes: result.recordHashes };
    }
    return structuredClone(select(snapshot, result.generation));
  } finally {
    // A later reader may join while metadata yields. Retain only until all
    // current projections settle, never a completed raw/full snapshot.
    if (--entry.readers === 0) {
      if (pendingWorkflowProjections.get(key) === entry) pendingWorkflowProjections.delete(key);
      releaseWorkflowContents(result?.contents);
    }
  }
}

async function publishPacket(root, input) {
  const context = transaction.getStore();
  if (!context) throw new Error("Workflow packets require a transaction");
  const createdAt = new Date().toISOString();
  const packet = {
    schemaVersion: 1, id: createdAt.replace(/\D/g, "").slice(0, 17) + "-" + randomUUID(),
    project: input.project, kind: input.kind, title: input.title, body: input.body,
    sender: input.sender, parentId: input.parentId ?? null, createdAt, metadata: input.metadata ?? {},
  };
  context.state.packets.push(packet);
  return packet;
}

// Keep the existing JSON format, but encode collections one record at a time.
// Heartbeats must not allocate another complete history string and UTF-8 buffer.
// Flush between records so a Unicode surrogate pair is never split across writes.
function* workflowChunks(state, historyBytes) {
  let chunk = "{", separator = "";
  for (const [key, value] of Object.entries(state)) {
    const array = Array.isArray(value);
    const encoded = array ? null : JSON.stringify(value);
    if (!array && encoded === undefined) continue;
    chunk += `${separator}${JSON.stringify(key)}:`;
    const original = historyBytes?.get(key);
    if (original) {
      yield chunk;
      chunk = "";
      for (let start = 0; start < original.length; start += 256 * 1024) yield original.subarray(start, start + 256 * 1024);
    } else if (array) {
      chunk += "[";
      for (let index = 0; index < value.length; index++) {
        chunk += `${index ? "," : ""}${JSON.stringify(value[index]) ?? "null"}`;
        if (chunk.length >= 256 * 1024) { yield chunk; chunk = ""; }
      }
      chunk += "]";
    } else chunk += encoded;
    separator = ",";
    if (chunk.length >= 256 * 1024) { yield chunk; chunk = ""; }
  }
  yield chunk + "}\n";
}

export async function withProjectLock(root, project, operation, { skipCommit, beforeRead, afterCommit, waitMs = LOCK_TIMEOUT_MS, readOnly = false, [heartbeatOnly]: agentsOnly } = {}) {
  const directory = projectDir(root, project);
  await mkdir(directory, { recursive: true });
  const release = await acquireWorkflowLock(directory, waitMs);
  let committedRevision;
  let operationFailed = false;
  const heartbeat = agentsOnly ? { historyBytes: new Map() } : undefined;
  try {
    const reused = await beforeRead?.();
    if (reused !== undefined) return reused;
    const statePath = path.join(directory, "workflow-state.json");
    const state = await readWorkflowState(statePath, { projectLockHeld: true, metadataOnly: readOnly, heartbeat });
    requireHookTime();
    // A metadata-only reservation may inspect ownership under the project lock
    // and commit its own receipt. It cannot commit a truncated workflow.
    if (readOnly) return await operation(state);
    return await transaction.run({ statePath, state, heartbeatInterval: heartbeat?.interval }, async () => {
      const result = await operation(state);
      if (!skipCommit?.(result)) {
        requireHookTime();
        state.revision++;
        // This hot machine-readable file is parsed by every fresh monitor read.
        await atomicWrite(statePath, workflowChunks(state, heartbeat?.historyBytes), { signal: currentHookBudget()?.signal });
        committedRevision = state.revision;
        await refreshCommittedProjections(root, project, statePath, state, heartbeat?.hashes);
      }
      await afterCommit?.(result);
      return result;
    });
  } catch (error) {
    operationFailed = true;
    throw error;
  } finally {
    try { await release(); }
    catch (cause) {
      if (committedRevision !== undefined) {
        const error = new Error(`Workflow revision ${committedRevision} was saved, but lock cleanup failed. Read back the affected record before retrying.`, { cause });
        error.code = "WORKFLOW_COMMITTED";
        error.workflowRevision = committedRevision;
        throw error;
      }
      if (!operationFailed) throw cause;
    } finally { releaseWorkflowContents(heartbeat?.contents); }
  }
}

async function listJson(root, project, folder) {
  if (collections.includes(folder)) {
    return structuredClone((await readWorkflowState(path.join(projectDir(root, project), "workflow-state.json")))[folder]);
  }
  const directory = path.join(projectDir(root, project), folder);
  const files = await readdir(directory).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(
    files
      .filter((file) => file.endsWith(".json"))
      .map((file) => readJson(path.join(directory, file))),
  );
}

function effectiveAgent(agent, now = Date.now()) {
  const ageMs = now - Date.parse(agent.lastSeenAt);
  const stale = !Number.isFinite(ageMs) || ageMs > HEALTH_TTL_MS;
  const coolingDown = Boolean(agent.cooldownUntil && Date.parse(agent.cooldownUntil) > now);
  return { ...agent, runtime: agent.runtime ?? defaultRuntime(agent.agentType), effectiveStatus: stale || coolingDown ? "unavailable" : agent.status, stale, coolingDown, ageMs };
}

function defaultRuntime(agentType) {
  return ["codex", "claude"].includes(agentType) ? "cli" : "external";
}

export function selectCliChannelSettings(state) {
  const saved = state.cliChannelSettings;
  return {
    revision: saved?.revision ?? 0,
    selections: { codex: saved?.selections?.codex ?? null, claude: saved?.selections?.claude ?? null,
      ...(saved?.selections?.antigravity ? { antigravity: saved.selections.antigravity } : {}) },
  };
}

function channelError(code) {
  return Object.assign(new Error(code.replaceAll("_", " ")), { code });
}

function channelId(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
    throw channelError("invalid_channel_request");
  }
  return value;
}

// Only public provider metadata belongs in the workflow or its result history.
function channelSnapshot(value, agentType) {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || value.agentType !== agentType
    || !["codex", "claude", "antigravity"].includes(agentType)
    || !(agentType === "antigravity" ? ["gemini", "chat-completions", "antigravity"] : [({ codex: "responses", claude: "messages" })[agentType]]).includes(value.protocol)
    || typeof value.host !== "string" || value.host.length > 255 || !/^[a-z0-9.\-:[\]]+$/i.test(value.host)) {
    throw channelError("invalid_channel_request");
  }
  return {
    id: channelId(value.id), name: redact(requiredText(value.name, "channel name", 256)),
    agentType, host: value.host, model: value.model ? redact(requiredText(value.model, "channel model", 120)) : null,
    protocol: value.protocol,
  };
}

export async function getCliChannelSettings(root, project) {
  return readWorkflowProjection(root, project, selectCliChannelSettings, { metadataOnly: "settings" });
}

export async function setCliChannel(root, input, options = {}) {
  let project, requestId, payload;
  try {
    if (Object.keys(input).some((key) => !["project", "agentType", "channelId", "expectedRevision", "requestId"].includes(key))) throw new Error();
    project = projectId(input.project);
    requestId = entityId(input.requestId, "requestId");
    if (!["codex", "claude", "antigravity"].includes(input.agentType) || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error();
    payload = { agentType: input.agentType, channelId: input.channelId === null ? null : channelId(input.channelId), expectedRevision: input.expectedRevision };
  } catch {
    throw channelError("invalid_channel_request");
  }
  return withProjectLock(root, project, async () => {
    const state = transaction.getStore().state;
    const current = selectCliChannelSettings(state);
    const previous = state.cliChannelSettings?.lastRequest;
    if (previous?.requestId === requestId) {
      if (JSON.stringify(previous.payload) !== JSON.stringify(payload)) throw channelError("channel_request_conflict");
      return { ...current, duplicate: true };
    }
    if (current.revision !== payload.expectedRevision) throw channelError("channel_revision_conflict");
    if (payload.channelId !== null) {
      let catalog;
      try {
        const listChannels = options.listCliChannels ?? (await import("./cli-channels.mjs")).listCliChannels;
        catalog = await listChannels({ agentType: payload.agentType });
      }
      catch { throw channelError("channel_catalog_unavailable"); }
      if (!Array.isArray(catalog) || !catalog.some((item) => item.id === payload.channelId && item.agentType === payload.agentType && item.available !== false)) {
        throw channelError("channel_not_found");
      }
    }
    const next = { revision: current.revision + 1, selections: { ...current.selections, [payload.agentType]: payload.channelId } };
    state.cliChannelSettings = { ...next, lastRequest: { requestId, payload } };
    return { ...next, duplicate: false };
  }, { skipCommit: (result) => result.duplicate });
}

export async function registerAgent(root, input, { onlyIfMissing = false } = {}) {
  const project = projectId(input.project);
  const agentId = entityId(input.agentId, "agentId");
  if (!AGENT_TYPES.includes(input.agentType)) throw new Error("Unsupported agentType");
  if (input.runtime !== undefined && !AGENT_RUNTIMES.includes(input.runtime)) throw new Error("Unsupported agent runtime");
  if (!AGENT_STATUSES.includes(input.status ?? "available")) throw new Error("Unsupported agent status");
  if (!AGENT_QUALITIES.includes(input.quality ?? "normal")) throw new Error("Unsupported agent quality");
  const capabilities = Array.isArray(input.capabilities)
    ? input.capabilities.map((item) => requiredText(item, "capability", 80)).slice(0, 20)
    : [];
  let unchanged = false;
  return withProjectLock(root, project, async () => {
    const filePath = entityPath(root, project, "agents", agentId);
    const previous = await readJson(filePath);
    if (previous && onlyIfMissing) {
      if (previous.project !== project || previous.agentType !== input.agentType || previous.runtime !== input.runtime)
        throw new Error("Agent identity does not match the saved window");
      unchanged = true;
      return effectiveAgent(previous);
    }
    const runtime = input.runtime ?? previous?.runtime ?? defaultRuntime(input.agentType);
    if (input.agentType === "antigravity" && runtime !== "external") {
      throw new Error("Antigravity currently connects through MCP with runtime=external");
    }
    const agent = {
      schemaVersion: 1,
      agentId,
      project,
      agentType: input.agentType,
      runtime,
      displayName: requiredText(input.displayName ?? agentId, "displayName", 120),
      capabilities,
      model: input.model === undefined && previous?.agentType === input.agentType ? previous.model ?? null : optionalText(input.model, "model", 120),
      channel: input.channel === undefined && previous?.agentType === input.agentType ? previous.channel ?? null : channelSnapshot(input.channel, input.agentType),
      status: input.status ?? previous?.status ?? "available",
      quality: input.quality ?? previous?.quality ?? "unknown",
      cooldownUntil: previous?.cooldownUntil ?? null,
      failureCount: previous?.failureCount ?? 0,
      note: optionalText(input.note, "note", 1000),
      revision: (previous?.revision ?? 0) + 1,
      registeredAt: previous?.registeredAt ?? new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    await writeJson(filePath, agent);
    return effectiveAgent(agent);
  }, { [heartbeatOnly]: true, skipCommit: () => unchanged });
}

export async function setAgentStatus(root, input, { expectedRevision } = {}) {
  const project = projectId(input.project);
  const agentId = entityId(input.agentId, "agentId");
  if (!AGENT_STATUSES.includes(input.status)) throw new Error("Unsupported agent status");
  if (!AGENT_QUALITIES.includes(input.quality ?? "normal")) throw new Error("Unsupported agent quality");
  return withProjectLock(root, project, async () => {
    const filePath = entityPath(root, project, "agents", agentId);
    const agent = await readJson(filePath);
    // A disconnected tab can reconnect with the same ID while this write waits.
    if (expectedRevision !== undefined && agent?.revision !== expectedRevision) return null;
    if (!agent) throw new Error(`Agent ${agentId} is not registered`);
    agent.status = input.status;
    agent.quality = input.quality ?? agent.quality;
    agent.note = optionalText(input.note, "note", 1000);
    agent.cooldownUntil = null;
    agent.failureCount = 0;
    agent.revision += 1;
    agent.lastSeenAt = new Date().toISOString();
    await writeJson(filePath, agent);
    return effectiveAgent(agent);
  }, { [heartbeatOnly]: true, skipCommit: agent => agent === null });
}

export function selectAgents(agents) {
  return agents
    .filter(Boolean)
    .map((agent) => effectiveAgent(agent))
    .sort((left, right) => left.agentId.localeCompare(right.agentId));
}

export async function listAgents(root, project) {
  // Health age is recomputed for every caller; only saved registrations are reused.
  return readWorkflowProjection(root, project, state => selectAgents(state.agents), { metadataOnly: "settings" });
}

const compactAgentFields = ["agentId", "agentType", "runtime", "displayName", "status", "effectiveStatus",
  "stale", "coolingDown", "lastSeenAt", "ageMs"];

export async function listAgentPage(root, project, { status, nameContains, lastSeenAfter, limit = 50, cursor, compact = true } = {}) {
  project = projectId(project);
  boundedInteger(limit, 1, 500, "agent limit");
  if (typeof compact !== "boolean") throw new Error("Agent compact must be a boolean");
  if (status !== undefined && !AGENT_STATUSES.includes(status)) throw new Error("Unsupported agent status");
  const name = nameContains === undefined ? null : requiredText(nameContains, "nameContains", 120).toLowerCase();
  let after = null;
  if (lastSeenAfter !== undefined) {
    // Match MCP validation without loading the schema library on internal workflow reads.
    const { z } = await import("zod");
    if (!z.iso.datetime({ offset: true }).safeParse(lastSeenAfter).success) throw new Error("lastSeenAfter must be an ISO timestamp with a time zone");
    after = Date.parse(lastSeenAfter);
  }
  const scope = JSON.stringify([project, status ?? null, name, after, compact]);
  return readWorkflowProjection(root, project, state => {
    const now = Date.now();
    const age = agent => Number.isFinite(agent.ageMs) ? agent.ageMs : Infinity;
    const rows = state.agents.filter(agent => agent?.project === project)
      .filter(agent => !name || agent.agentId.toLowerCase().includes(name) || agent.displayName?.toLowerCase().includes(name))
      .filter(agent => after === null || Date.parse(agent.lastSeenAt) > after)
      .map(agent => effectiveAgent(agent, now))
      .filter(agent => !status || agent.effectiveStatus === status)
      .sort((a, b) => age(a) - age(b) || a.agentId.localeCompare(b.agentId));
    // Bind the cursor to membership and order, not ticking ages or unrelated workflow writes.
    const version = createHash("sha256").update(scope).update(JSON.stringify(rows.map(agent => agent.agentId))).digest("hex");
    let offset = 0;
    if (cursor !== undefined) {
      if (typeof cursor !== "string" || cursor.length > 1024) throw new Error("Invalid agent cursor");
      const bytes = Buffer.from(cursor, "base64url");
      if (bytes.toString("base64url") !== cursor) throw new Error("Invalid agent cursor");
      let saved;
      try { saved = JSON.parse(bytes.toString("utf8")); } catch { throw new Error("Invalid agent cursor"); }
      if (saved?.version !== version) throw new Error("Agent page changed. Read the first page again.");
      offset = boundedInteger(saved.offset, 1, rows.length - 1, "agent offset");
    }
    const end = Math.min(offset + limit, rows.length), hasMore = end < rows.length;
    const page = rows.slice(offset, end);
    const agents = compact ? page.map(agent => Object.fromEntries(compactAgentFields.map(key => [key, agent[key]]))) : page;
    return { project, agents, total: rows.length, limit, hasMore,
      ...(hasMore ? { nextCursor: Buffer.from(JSON.stringify({ version, offset: end })).toString("base64url") } : {}) };
  }, { metadataOnly: "settings", readOnlySelection: true });
}

export function backgroundHeartbeatInterval(bytes) {
  return bytes >= LARGE_WORKFLOW_BYTES ? LARGE_HEARTBEAT_INTERVAL_MS : AGENT_REFRESH_INTERVAL_MS;
}

function desktopHeartbeatCutoff(interval, { background, slotStart, desktopObservedAt }, time = desktopObservedAt) {
  if (!background || !interval || interval <= AGENT_REFRESH_INTERVAL_MS) return time - AGENT_REFRESH_INTERVAL_MS;
  if (!Number.isFinite(slotStart)) return desktopObservedAt - interval;
  const cycleStart = slotStart - slotStart % DESKTOP_HEARTBEAT_CYCLE_MS;
  return Math.min(Math.min(slotStart, desktopObservedAt) - interval, cycleStart - DESKTOP_OBSERVATION_TTL_MS);
}

function desktopSeen(cached) {
  if (cached.desktopSeen) return cached.desktopSeen;
  const seen = new Map();
  for (const agent of cached.value.agents) {
    if (agent?.runtime === "desktop" && agent.agentType === "codex") seen.set(agent.id ?? agent.agentId, Date.parse(agent.lastSeenAt));
  }
  cached.desktopSeen = seen;
  return seen;
}

export function desktopHeartbeatFilter(root, project, generation, slotStart) {
  const key = path.resolve(projectDir(root, project), "workflow-state.json"), cached = workflowSettings.get(key);
  if (!generation || cached?.generation !== generation || !Array.isArray(cached.value.agents)) return;
  const cutoff = desktopHeartbeatCutoff(LARGE_HEARTBEAT_INTERVAL_MS, { background: true, slotStart, desktopObservedAt: slotStart });
  const seen = desktopSeen(cached);
  return agentId => workflowSettings.get(key) === cached && (!seen.has(agentId) || seen.get(agentId) > cutoff);
}

async function applyAgentHeartbeat(filePath, options) {
    const { desktopObservedAt, now } = options;
    const agent = await readJson(filePath);
    if (desktopObservedAt !== undefined) {
      const time = now();
      const cutoff = desktopHeartbeatCutoff(transaction.getStore().heartbeatInterval, options, time);
      // Recheck under the project lock: a slow observation or a changed
      // registration cannot refresh a different executor or revive old evidence.
      if (!agent || agent.runtime !== "desktop" || agent.agentType !== "codex"
        || !Number.isFinite(desktopObservedAt) || desktopObservedAt > time
        || time - desktopObservedAt > DESKTOP_OBSERVATION_TTL_MS
        || Date.parse(agent.lastSeenAt) > cutoff) return null;
      agent.lastSeenAt = new Date(desktopObservedAt).toISOString();
    } else {
      if (!agent) throw new Error("Agent is not registered");
      agent.lastSeenAt = new Date(now()).toISOString();
    }
    await writeJson(filePath, agent);
    return effectiveAgent(agent, now());
}

const desktopHeartbeatBatches = new Map();

// Observe after acquiring the workflow lock, without holding a terminal lock.
// Old MCP/relay processes read the same timestamps and unchanged JSON format.
export async function heartbeatTerminalAgents(root, project, observe,
  { now = Date.now, readCommitted, recordCommitted, waitMs = LOCK_TIMEOUT_MS } = {}) {
  return withProjectLock(root, project, async state => {
    const observations = await observe();
    const time = now(), agents = [];
    let updated = false;
    for (const entry of observations) {
      entityId(entry.agentId, "agentId");
      const age = time - entry.observedAt, checkedAge = time - entry.checkedAt;
      if (!Number.isFinite(age) || age < 0 || age >= 45000
        || !Number.isFinite(checkedAge) || checkedAge < 0 || checkedAge > 15000) continue;
      const agent = state.agents.find(agent => agent.agentId === entry.agentId);
      if (!agent || agent.runtime !== "external" || agent.agentType !== entry.agentType) continue;
      const previous = Date.parse(agent.lastSeenAt);
      if (!Number.isFinite(previous) || previous > time || previous < entry.observedAt) {
        agent.lastSeenAt = new Date(entry.observedAt).toISOString();
        updated = true;
      }
      // Do not revive manual status, quality, cooldown or task ownership.
      agents.push({ terminalId: entry.terminalId, runId: entry.runId, agentId: agent.agentId, lastSeenAt: agent.lastSeenAt });
    }
    return { agents, updated };
  }, { [heartbeatOnly]: true, skipCommit: result => !result.updated, beforeRead: readCommitted, afterCommit: recordCommitted, waitMs });
}

export async function heartbeatAgent(root, input, { desktopObservedAt, now = Date.now, background = false, slotStart } = {}) {
  const filePath = entityPath(root, input.project, "agents", input.agentId);
  const options = { desktopObservedAt, now, background, slotStart };
  if (desktopObservedAt === undefined) return withProjectLock(root, input.project,
    () => applyAgentHeartbeat(filePath, options), { [heartbeatOnly]: true });
  // Concurrent observations of one project share its existing real transaction.
  // Each registration, freshness check and throttle is still evaluated after
  // acquiring the lock. A completed batch never supplies later observations.
  const key = path.join(path.dirname(path.dirname(filePath)), "workflow-state.json");
  return new Promise((resolve, reject) => {
    let batch = desktopHeartbeatBatches.get(key);
    const start = !batch;
    if (!batch) { batch = { root: path.resolve(root), requests: [] }; desktopHeartbeatBatches.set(key, batch); }
    batch.requests.push({ agentId: input.agentId, filePath, options, resolve, reject });
    if (!start) return;
    const detach = () => { if (desktopHeartbeatBatches.get(key) === batch) desktopHeartbeatBatches.delete(key); };
    let observedGeneration;
    const beforeRead = async () => {
      const cached = workflowSettings.get(path.resolve(key));
      if (!background || (!cached && slotStart === undefined)) return;
      const info = await workflowFileInfo(root, input.project);
      if (!info || info.size < LARGE_WORKFLOW_BYTES) return;
      if (info.generation !== cached?.generation || workflowSettings.get(path.resolve(key)) !== cached) {
        if (slotStart !== undefined) observedGeneration = info.generation;
        return;
      }
      const interval = backgroundHeartbeatInterval(info.size);
      const seen = desktopSeen(cached);
      for (const request of batch.requests) {
        if (!request.options.background) return;
        if (seen.has(request.agentId) && !(seen.get(request.agentId) > desktopHeartbeatCutoff(interval, request.options))) return;
      }
      detach();
      return batch.requests.map(() => null);
    };
    void withProjectLock(root, input.project, async state => {
      // New arrivals after this point belong to another fresh transaction.
      detach();
      if (observedGeneration && !batch.invalidated) rememberWorkflowSettings(path.resolve(key), root, observedGeneration,
        structuredClone(projectWorkflowMetadata(state, { settingsOnly: true })));
      const results = [];
      for (const request of batch.requests) results.push(await applyAgentHeartbeat(request.filePath, request.options));
      return results;
    }, { [heartbeatOnly]: true, beforeRead, skipCommit: results => results.every(result => result === null) }).then(results => {
      detach();
      batch.requests.forEach((request, index) => request.resolve(results[index]));
    }, error => {
      detach();
      for (const request of batch.requests) request.reject(error);
    });
  });
}

export async function recordAgentFailure(root, input) {
  return withProjectLock(root, input.project, async () => {
    const filePath = entityPath(root, input.project, "agents", input.agentId);
    const agent = await readJson(filePath);
    if (!agent) throw new Error("Agent is not registered");
    agent.failureCount = (agent.failureCount ?? 0) + 1;
    agent.lastFailureCode = requiredText(input.code, "code", 40);
    const delay = Math.min(900000, 30000 * 2 ** Math.min(agent.failureCount - 1, 5));
    agent.cooldownUntil = new Date(Date.now() + delay).toISOString();
    agent.lastSeenAt = new Date().toISOString();
    agent.revision += 1;
    await writeJson(filePath, agent);
    return effectiveAgent(agent);
  }, { [heartbeatOnly]: true });
}

function scoreAgent(agent, role, excludeAgentType) {
  if (agent.effectiveStatus === "unavailable" || agent.quality === "degraded") return -Infinity;
  const roleScore = {
    implementer: { codex: 55, claude: 50, antigravity: 50, kelivo: -100, system: 5 },
    reviewer: { codex: 35, claude: 45, antigravity: 45, kelivo: 40, system: 5 },
    coordinator: { codex: 30, claude: 30, antigravity: 30, kelivo: 40, system: 50 },
  }[role] ?? { codex: 10, claude: 10, antigravity: 10, kelivo: 10, system: 10 };
  const statusScore = agent.effectiveStatus === "available" ? 30 : 8;
  const qualityScore = { normal: 12, unknown: 2, degraded: -15 }[agent.quality] ?? 0;
  const diversityScore = excludeAgentType && agent.agentType !== excludeAgentType ? 8 : 0;
  return (roleScore[agent.agentType] ?? -100) + statusScore + qualityScore + diversityScore;
}

export async function recommendAgent(root, input) {
  return recommendFromAgents(await listAgents(root, input.project), input);
}

function recommendFromAgents(agents, input) {
  const role = input.role ?? "implementer";
  const candidates = agents
    .filter((agent) => !input.cliOnly || (agent.runtime === "cli" && ["codex", "claude"].includes(agent.agentType)))
    .filter((agent) => !input.targetAgentId || agent.agentId === input.targetAgentId)
    .filter((agent) => !input.excludeAgentIds?.has?.(agent.agentId))
    .filter((agent) => !input.requireDifferentAgentType || agent.agentType !== input.excludeAgentType)
    .map((agent) => ({ agent, score: scoreAgent(agent, role, input.excludeAgentType) }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((left, right) => right.score - left.score || left.agent.agentId.localeCompare(right.agent.agentId));
  const otherType = candidates.find(({ agent }) => input.excludeAgentType && agent.agentType !== input.excludeAgentType);
  const selected = (otherType ?? candidates[0])?.agent ?? null;
  return {
    role,
    selected,
    reason: selected
      ? `${selected.agentId} is ${selected.effectiveStatus} with ${selected.quality} quality`
      : "No healthy registered agent can take this role",
    candidates: candidates.map(({ agent, score }) => ({ agentId: agent.agentId, agentType: agent.agentType, effectiveStatus: agent.effectiveStatus, quality: agent.quality, score })),
  };
}

function makeTask(input, { id, workflowId, kind, status, parentTaskId = null, dependsOnTaskId = null, reviewTaskId = null }) {
  const task = {
    schemaVersion: 1,
    id,
    project: projectId(input.project),
    workflowId,
    kind,
    title: requiredText(input.title, "title", 160),
    goal: requiredText(input.goal, "goal", 20000),
    cwd: optionalText(input.cwd, "cwd", 500),
    sourceCwd: optionalText(input.cwd, "sourceCwd", 500),
    workspacePath: null,
    workspaceMode: input.workspaceMode ?? "isolated",
    baseRef: optionalText(input.baseRef ?? "HEAD", "baseRef", 200),
    baseCommit: null,
    priority: Number.isInteger(input.priority) ? Math.min(5, Math.max(1, input.priority)) : 3,
    status,
    assignedAgentId: null,
    targetAgentId: input.targetAgentId ? entityId(input.targetAgentId, "targetAgentId") : null,
    replyToAgentId: input.replyToAgentId ? entityId(input.replyToAgentId, "replyToAgentId") : null,
    parentTaskId,
    dependsOnTaskId,
    reviewTaskId,
    requireCrossReview: input.requireCrossReview ?? false,
    attempts: 0,
    maxAttempts: input.maxAttempts ?? 8,
    maxReviewRounds: input.maxReviewRounds ?? 3,
    nextAttemptAt: null,
    sourcePacketId: optionalText(input.sourcePacketId, "sourcePacketId", 100),
    ...(input.panelRequestFingerprint === undefined ? {} : {
      panelRequestFingerprint: validate(input.panelRequestFingerprint, /^[a-f0-9]{64}$/, "panelRequestFingerprint"),
    }),
    summary: null,
    nextAction: null,
    needsInput: false,
    verification: null,
    reviewDecision: null,
    reviewAttempts: [],
    resultHistory: [],
    instructions: [],
    execution: null,
    checkpoint: null,
    progress: null,
    terminalOutput: null,
    run: null,
    workspaceSnapshot: null,
    desktopReviewSnapshot: null,
    checks: input.checks ?? [],
    // Interactive executors are never stopped for time; an elapsed limit is only reported.
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: boundedInteger(input.timeoutMs, 60000, 86400000, "timeoutMs") }),
    lastPacketId: null,
    revision: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (status === "pending") task.pendingSince = task.createdAt;
  return task;
}

async function validateTaskAgents(root, task) {
  const agents = await listAgents(root, task.project);
  for (const id of [task.targetAgentId, task.replyToAgentId].filter(Boolean)) {
    if (!agents.some((agent) => agent.agentId === id)) throw new Error(`Agent ${id} is not registered`);
  }
}

export const requiresTaskPreparation = task => task.kind === "review" && !task.workspacePath;

export async function createTask(root, input) {
  const project = projectId(input.project);
  if (!TASK_KINDS.includes(input.kind ?? "implementation")) throw new Error("Unsupported task kind");
  return withProjectLock(root, project, async state => {
    const id = entityId(input.taskId ?? newId("task"), "taskId");
    assertWorkNotDeleted(state, "taskIds", [id]);
    assertWorkNotDeleted(state, "workflowIds", [id]);
    assertWorkNotDeleted(state, "packetIds", [input.sourcePacketId]);
    if ((await listJson(root, project, "tasks")).some((task) => task.id === id || task.workflowId === id))
      throw new Error("Task or workflow ID already exists");
    const task = makeTask(input, { id, workflowId: id, kind: input.kind ?? "implementation", status: "pending" });
    await validateTaskAgents(root, task);
    await writeJson(entityPath(root, project, "tasks", id), task);
    if (task.targetAgentId && !requiresTaskPreparation(task)) await notifyTask(root, task, "task_ready");
    return task;
  });
}

export async function prepareTaskWorkspace(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    if (input.expectedRevision !== undefined && task.revision !== input.expectedRevision) throw new Error("Task revision conflict before workspace preparation");
    if (task.workspacePath) {
      if (!runGit(task.workspacePath, ["rev-parse", "--show-toplevel"])) throw new Error("Task workspace is no longer a Git worktree");
      return task;
    }
    if (task.workspaceMode !== "isolated") throw new Error("Only isolated workspaces are supported by the coordinator");
    const sourceCwd = task.sourceCwd || task.cwd;
    if (!sourceCwd) throw new Error("Task requires an explicit source cwd");
    const sourceRoot = runGit(sourceCwd, ["rev-parse", "--show-toplevel"]);
    if (!sourceRoot) throw new Error("Task source cwd is not a Git repository");
    const baseCommit = runGit(sourceRoot, ["rev-parse", "--verify", `${task.baseRef || "HEAD"}^{commit}`]);
    if (!baseCommit) throw new Error(`Task baseRef cannot be resolved: ${task.baseRef || "HEAD"}`);
    const workspaceRoot = path.resolve(root, ".workspaces");
    const workspacePath = path.join(workspaceRoot, `${project}-${task.workflowId}`);
    await mkdir(workspaceRoot, { recursive: true });
    if (!existsDirectory(workspacePath)) {
      // Git for Windows' implicit checkout passes an absolute GIT_DIR to its
      // child, which can exceed its setup limit even with core.longpaths.
      const added = spawnSync("git", ["-c", "core.longpaths=true", "-C", sourceRoot, "worktree", "add", "--no-checkout", "--detach", workspacePath, baseCommit], { encoding: "utf8", windowsHide: true, timeout: 120000 });
      if (added.error || added.status !== 0) throw new Error(`Unable to create isolated worktree: ${String(added.stderr || added.error?.message || "git worktree add failed").trim().slice(0, 500)}`);
      const checkedOut = spawnSync("git", ["-c", "core.longpaths=true", "-C", workspacePath, "checkout", "--detach", baseCommit], { encoding: "utf8", windowsHide: true, timeout: 120000 });
      if (checkedOut.error || checkedOut.status !== 0) throw new Error(`Unable to initialize isolated worktree: ${String(checkedOut.stderr || checkedOut.error?.message || "git checkout failed").trim().slice(0, 500)}`);
    }
    const actualRoot = runGit(workspacePath, ["rev-parse", "--show-toplevel"]);
    const actualCommit = runGit(workspacePath, ["rev-parse", "HEAD"]);
    // Git may expand Windows 8.3 paths while the configured root retains the alias.
    if (!actualRoot || !actualCommit || await realpath(actualRoot) !== await realpath(workspacePath) || actualCommit !== baseCommit) throw new Error("Isolated worktree identity does not match the task baseline");
    // A failed or interrupted first checkout must not become a prepared task
    // on the next pass. Preserve partial files for inspection; never reset them.
    if (runGit(workspacePath, ["status", "--porcelain=v1", "--untracked-files=all"]) !== "")
      throw new Error("Isolated worktree initialization is incomplete or contains unrecorded changes; inspect it before retrying");
    task.sourceCwd = sourceRoot;
    task.workspacePath = workspacePath;
    task.cwd = workspacePath;
    task.baseCommit = baseCommit;
    task.revision += 1;
    task.updatedAt = new Date().toISOString();
    await writeJson(taskPath, task);
    if (task.status === "pending" && task.targetAgentId && task.kind === "review") await notifyTask(root, task, "task_ready");
    const allTasks = await listJson(root, project, "tasks");
    await Promise.all(allTasks.filter((candidate) => candidate?.workflowId === task.workflowId && candidate.id !== task.id && !candidate.workspacePath).map(async (candidate) => {
      candidate.sourceCwd = sourceRoot;
      candidate.workspacePath = workspacePath;
      candidate.cwd = workspacePath;
      candidate.baseCommit = baseCommit;
      candidate.revision += 1;
      candidate.updatedAt = new Date().toISOString();
      await writeJson(entityPath(root, project, "tasks", candidate.id), candidate);
      if (candidate.status === "pending" && candidate.targetAgentId && candidate.kind === "review") await notifyTask(root, candidate, "task_ready");
    }));
    return task;
  });
}

function existsDirectory(directory) {
  try {
    return Boolean(statSync(directory).isDirectory());
  } catch {
    return false;
  }
}

export async function createWorkflow(root, input) {
  const project = projectId(input.project);
  return withProjectLock(root, project, async state => {
    const workflowId = entityId(input.workflowId ?? newId("workflow"), "workflowId");
    assertWorkNotDeleted(state, "workflowIds", [workflowId]);
    assertWorkNotDeleted(state, "taskIds", [workflowId]);
    assertWorkNotDeleted(state, "packetIds", [input.sourcePacketId]);
    if ((await listJson(root, project, "tasks")).some((task) => task.workflowId === workflowId)) throw new Error("Workflow ID already exists");
    const implementationId = entityId(newId("task"), "taskId");
    const reviewId = entityId(newId("task"), "taskId");
    const implementation = makeTask({ ...input, targetAgentId: input.implementationAgentId }, {
      id: implementationId,
      workflowId,
      kind: "implementation",
      status: "pending",
      reviewTaskId: reviewId,
    });
    const review = makeTask(
      { ...input, targetAgentId: input.reviewAgentId, title: `Review: ${input.title}`.slice(0, 160), goal: input.reviewGoal ?? `Review the implementation for ${input.title}. Check the diff, tests, safety boundaries, and remaining risks.` },
      { id: reviewId, workflowId, kind: "review", status: "waiting_on_implementation", parentTaskId: implementationId, dependsOnTaskId: implementationId },
    );
    await validateTaskAgents(root, implementation);
    await validateTaskAgents(root, review);
    await Promise.all([
      writeJson(entityPath(root, project, "tasks", implementationId), implementation),
      writeJson(entityPath(root, project, "tasks", reviewId), review),
    ]);
    if (implementation.targetAgentId) await notifyTask(root, implementation, "task_ready");
    return { workflowId, implementation, review };
  });
}

export function selectTasks(tasks, options = {}) {
  return tasks
    .filter(Boolean)
    .filter((task) => !options.status || task.status === options.status)
    .filter((task) => !options.agentId || task.assignedAgentId === options.agentId)
    .filter((task) => !options.workflowId || task.workflowId === options.workflowId)
    .sort((left, right) => right.priority - left.priority || left.createdAt.localeCompare(right.createdAt) || (left.kind === "implementation" ? -1 : right.kind === "implementation" ? 1 : 0) || left.id.localeCompare(right.id));
}

export async function listTasks(root, project, options = {}) {
  return selectTasks(await listJson(root, project, "tasks"), options);
}

// MCP discovery is bounded metadata. Actions still read the complete current task.
export async function listTaskPage(root, project, options = {}, deps = {}) {
  project = projectId(project);
  const limit = boundedInteger(options.limit ?? 20, 1, 100, "task limit");
  const taskIds = options.taskIds?.map(id => entityId(id, "taskId"));
  if (taskIds && (!taskIds.length || taskIds.length > 50 || new Set(taskIds).size !== taskIds.length)) throw new Error("Invalid task selection");
  if (options.status !== undefined && !TASK_STATUSES.includes(options.status)) throw new Error("Unsupported task status");
  if (options.agentId !== undefined) entityId(options.agentId, "agentId");
  if (options.replyToAgentId !== undefined) entityId(options.replyToAgentId, "replyToAgentId");
  if (options.workflowId !== undefined) entityId(options.workflowId, "workflowId");
  const scope = JSON.stringify([project, options.status ?? null, options.agentId ?? null, options.replyToAgentId ?? null,
    options.workflowId ?? null, taskIds ? [...taskIds].sort() : null]);
  const { page, claims } = await readWorkflowProjection(root, project, state => {
    const retired = retiredWorkIds(state, "taskIds");
    const tasks = selectTasks(state.tasks, options).filter(task => task.project === project && !retired.has(task.id)
      && (!taskIds || taskIds.includes(task.id)) && (!options.replyToAgentId || task.replyToAgentId === options.replyToAgentId));
    const rows = tasks.map(task => ({
      ...Object.fromEntries(["id", "project", "title", "kind", "status", "revision", "attempts", "maxAttempts",
        "assignedAgentId", "targetAgentId", "replyToAgentId", "workflowId", "lastPacketId", "createdAt", "updatedAt"].map(key => [key, task[key]])),
      summary: task.summary?.slice(0, 240) ?? null, nextAction: task.nextAction?.slice(0, 240) ?? null,
      needsInput: Boolean(task.needsInput), queuedInstructions: taskInstructionRows(task).filter(row => row?.status === "queued"
        && !task.externalResult?.reviewedInstructionIds?.includes(row.requestId)).length,
      execution: task.execution ? { agentId: task.execution.agentId, agentType: task.execution.agentType,
        runtime: task.execution.runtime, attempt: task.execution.attempt, startedAt: task.execution.startedAt } : null,
      run: task.run ? { terminalId: task.run.terminalId, runId: task.run.runId } : null,
      ...(task.externalResult ? { externalResult: { state: "received", nativeManaged: false,
        receivedAt: task.externalResult.receivedAt, agentType: task.externalResult.agentType } } : {}),
    }));
    // Unrelated heartbeat/message updates do not invalidate a task page.
    const version = createHash("sha256").update(scope).update(JSON.stringify(rows)).digest("hex");
    let offset = 0;
    if (options.cursor !== undefined) {
      let cursor;
      try { cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")); } catch { throw new Error("Invalid task cursor"); }
      if (cursor.version !== version) throw new Error("Task page changed. Read the first page again.");
      offset = boundedInteger(cursor.offset, 0, rows.length, "task offset");
    }
    const end = Math.min(offset + limit, rows.length), hasMore = end < rows.length;
    const page = { project, tasks: rows.slice(offset, end), limit, total: rows.length, hasMore,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ version, offset: end })).toString("base64url") : null,
      requiresFullTaskBeforeAction: true };
    return { page, claims: tasks.slice(offset, end).filter(task => task.status === "in_progress") };
  }, { metadataOnly: true, readOnlySelection: true });
  const observations = await observeTaskExecutions(root, claims, deps);
  let index = 0;
  for (const task of page.tasks) if (task.status === "in_progress") task.executionState = observations[index++].state;
  return page;
}

// Receive independently produced artifacts without inventing a native claim or
// declaring configured checks passed. Awaiting review removes them from dispatch.
export async function receiveExternalTaskResult(root, input, { env = process.env } = {}) {
  if (env.KELIVO_BRIDGE_TERMINAL_ID || env.KELIVO_BRIDGE_RUN_ID) throw new Error("External results must be received by the task controller.");
  const project = projectId(input.project), taskId = entityId(input.taskId, "taskId");
  const controllerAgentId = entityId(input.controllerAgentId, "controllerAgentId"), requestId = entityId(input.requestId, "requestId");
  if (env.KELIVO_BRIDGE_AGENT_ID && env.KELIVO_BRIDGE_AGENT_ID !== controllerAgentId
    || env.KELIVO_BRIDGE_PROJECT && env.KELIVO_BRIDGE_PROJECT !== project)
    throw new Error("External result does not match this connection's coordinator identity.");
  boundedInteger(input.expectedRevision, 1, Number.MAX_SAFE_INTEGER, "expectedRevision");
  if (!["claude", "codex", "antigravity"].includes(input.agentType)) throw new Error("Unsupported external client");
  validate(input.sessionId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, "sessionId");
  const evidencePath = requiredText(input.evidencePath, "evidencePath", 1000);
  if (!path.isAbsolute(evidencePath)) throw new Error("Use an absolute path to the reviewed artifact manifest.");
  const evidenceSha256 = validate(input.evidenceSha256, /^[a-f0-9]{64}$/i, "evidenceSha256").toLowerCase();
  const summary = requiredText(input.summary, "summary", 1600), verification = requiredText(input.verification, "verification", 4000);
  const reviewedInstructionIds = input.reviewedInstructionIds ?? [];
  if (!Array.isArray(reviewedInstructionIds) || reviewedInstructionIds.length > MAX_TASK_INSTRUCTIONS
    || new Set(reviewedInstructionIds).size !== reviewedInstructionIds.length) throw new Error("Invalid external instruction review.");
  reviewedInstructionIds.forEach(id => entityId(id, "instructionId"));
  const receipt = { requestId, controllerAgentId, agentType: input.agentType, sessionId: input.sessionId.toLowerCase(),
    evidencePath, evidenceSha256, summary, verification, reviewedInstructionIds: [...reviewedInstructionIds].sort() };
  const fingerprint = createHash("sha256").update(JSON.stringify(receipt)).digest("hex");
  return withProjectLock(root, project, async state => {
    const task = await readJson(entityPath(root, project, "tasks", taskId));
    if (!task) throw new Error("Task does not exist.");
    const controller = state.agents.find(agent => agent.agentId === controllerAgentId && agent.project === project);
    if (!["desktop", "external"].includes(controller?.runtime) || task.replyToAgentId !== controllerAgentId)
      throw new Error("Only the task's registered reply coordinator can receive external results.");
    if (task.externalResult?.requestId === requestId) {
      if (task.externalResult.fingerprint !== fingerprint) throw new Error("External result request conflict.");
      return { task: structuredClone(task), duplicate: true };
    }
    if (task.revision !== input.expectedRevision) throw new Error("Task revision conflict. Read the current task before receiving external work.");
    if (!["pending", "blocked"].includes(task.status) || task.attempts !== 0 || task.execution || task.run
      || task.assignedAgentId || task.externalResult || task.kind === "review")
      throw new Error("Only unclaimed work can receive an external result.");
    const queuedIds = taskInstructionRows(task).filter(row => row.status === "queued").map(row => row.requestId).sort();
    if (JSON.stringify(queuedIds) !== JSON.stringify(receipt.reviewedInstructionIds))
      throw new Error("Review every queued instruction against the external artifacts and supply its exact ID.");
    const at = new Date().toISOString();
    task.externalResult = { ...receipt, fingerprint, receivedAt: at, nativeManaged: false };
    task.status = "awaiting_review";
    task.outcomeAt = at;
    task.summary = summary; task.verification = verification;
    task.nextAction = "External artifacts received. Review the recorded evidence and configured checks before completing; no native execution was claimed.";
    task.needsInput = false;
    task.updatedAt = at; task.revision++;
    await writeJson(entityPath(root, project, "tasks", taskId), task);
    // The caller is the reviewing coordinator; do not wake it back for its own receipt.
    return { task: structuredClone(task), duplicate: false };
  }, { skipCommit: result => result.duplicate });
}

export async function getTask(root, project, taskId) {
  const { task } = await readTaskSnapshot(root, project, taskId, { committedOnly: true });
  return structuredClone(task);
}

export async function readTaskSnapshot(root, project, taskId, { committedOnly = false } = {}) {
  project = projectId(project);
  taskId = entityId(taskId, "taskId");
  const state = await readWorkflowSnapshot(root, project, { committedOnly });
  assertWorkNotDeleted(state, "taskIds", [taskId]);
  const task = state.tasks.find((item) => item.id === taskId);
  if (!task) throw new Error(`Task ${taskId} does not exist`);
  if (task.project !== project) throw new Error("Task identity does not match its path");
  return { state, task };
}

// A worker can be replaced within one attempt. Display may still identify
// the claim, but controls must also verify the exact process pair below.
export function matchesTerminalTaskAttempt(task, terminalRun) {
  const execution = task.execution, run = task.run;
  return Boolean(terminalRun && task.assignedAgentId === terminalRun.agentId
    && execution?.runtime === "external" && execution.agentId === terminalRun.agentId
    && execution.agentType === terminalRun.agentType && execution.attempt === task.attempts
    && run?.startedAt === execution.startedAt
    && run?.terminalId === terminalRun.terminalId && run?.runId === terminalRun.runId);
}

function matchesTerminalTaskRun(task, terminalRun) {
  return matchesTerminalTaskAttempt(task, terminalRun)
    && task.run?.runnerPid === terminalRun.runnerPid && task.run?.workerPid === terminalRun.workerPid;
}

// A continuation can keep the same agent, attempt and checkpoint. Bind all
// native work updates to the active process pair inside the workflow write.
function assertTerminalTaskOwner(task, agentId, terminalRun) {
  if (!terminalRun) return;
  const owned = task && agentId === terminalRun.agentId && matchesTerminalTaskRun(task, terminalRun);
  if (owned && task.status === "blocked") {
    throw Object.assign(new Error("This task is blocked. Read its handoff and use cli_link_continue_task to explicitly resume it in the current window; do not claim it again."), { code: "terminal_task_blocked" });
  }
  if (!owned || task.status !== "in_progress") {
    throw Object.assign(new Error("This task is not owned by the current native terminal run. Read its current handoff before reporting a result."), { code: "terminal_task_not_owned" });
  }
}

function pauseEvidence(state, task) {
  const execution = task.execution;
  if (task.status !== "in_progress" || task.run != null || !["desktop", "external"].includes(execution?.runtime)
    || !task.assignedAgentId || execution.agentId !== task.assignedAgentId || execution.attempt !== task.attempts
    || !Number.isFinite(Date.parse(execution.startedAt)) || !Number.isSafeInteger(task.attempts) || task.attempts < 1) return null;
  const agent = state.agents.find(row => row.agentId === task.assignedAgentId);
  if (!agent || agent.runtime !== execution.runtime || agent.agentType !== execution.agentType
    || !effectiveAgent(agent).stale && agent.status !== "unavailable") return null;
  return createHash("sha256").update(JSON.stringify([task.project, task.id, task.revision, task.updatedAt, execution,
    task.checkpoint, task.progress, task.instructions, agent.revision, agent.lastSeenAt, agent.status])).digest("hex");
}

export async function pauseUnverifiedClaim(root, input) {
  const project = projectId(input.project), taskId = entityId(input.taskId, "taskId");
  if (input.confirmStopped !== true || !/^[a-f0-9]{64}$/.test(input.evidence ?? "")) throw continuationError("invalid_continuation_request");
  return withProjectLock(root, project, async state => {
    const task = state.tasks.find(row => row.id === taskId);
    if (!task || task.revision !== input.expectedRevision || pauseEvidence(state, task) !== input.evidence)
      throw continuationError("task_revision_conflict");
    finishTaskProgress(task, "interrupted", { preserveObservedTime: true });
    task.status = "blocked";
    task.outcomeAt = null;
    task.nextAttemptAt = null;
    task.revision += 1;
    task.updatedAt = new Date().toISOString();
    await writeJson(entityPath(root, project, "tasks", taskId), task);
    return { id: task.id, revision: task.revision, status: task.status };
  });
}

async function inspectTaskContinuation(root, state, task, deps = {}) {
  const continuable = ["pending", "blocked", "in_progress"].includes(task.status);
  const related = continuable ? [task, ...state.tasks.filter(item => item.id !== task.id && item.workflowId === task.workflowId)] : [task];
  const observations = await observeTaskExecutions(root, related, deps);
  const observation = observations[0];
  const parent = task.parentTaskId ? state.tasks.find((item) => item.id === task.parentTaskId) : null;
  let nativeRun = deps.terminalRun;
  if (nativeRun === undefined && task.status === "blocked" && task.execution?.runtime === "external" && observation.state === "running") {
    const { withTerminalContinuationLock } = await import("./terminals.mjs");
    nativeRun = await withTerminalContinuationLock(root, task, deps);
  }
  const autoHandoff = task.execution?.agentType === "codex" && task.run?.terminalId
    ? await taskHandoffSummary(root, task, deps.journalRoot) : undefined;
  const reviewRequired = requiresHandoffReview(autoHandoff);
  const resumeCurrentAttempt = !reviewRequired && task.status === "blocked" && matchesTerminalTaskRun(task, nativeRun)
    && observation.runner.alive === true && observation.worker.alive === true;
  let reason = null;
  if (!continuable) reason = "task_not_continuable";
  else if (reviewRequired) reason = "handoff_review_required";
  else if (observation.state === "running" && !resumeCurrentAttempt) reason = "execution_running";
  else if (observation.state === "unknown") reason = "execution_unknown";
  else if (task.status === "in_progress" && observation.state !== "interrupted") reason = "task_not_continuable";
  else if (resumeCurrentAttempt && (await blockingClaims(root, state.tasks.filter(item => item.id !== task.id && item.status === "in_progress"
    && (item.assignedAgentId === task.assignedAgentId || item.run?.terminalId === task.run.terminalId)), deps)).length) reason = "native_executor_busy";
  else if (observations.slice(1).some(row => row.state === "running" || row.state === "unknown")) reason = "workflow_busy";
  else if (task.dependsOnTaskId && state.tasks.find((item) => item.id === task.dependsOnTaskId)?.status !== "completed") reason = "implementation_not_ready";
  else if (task.kind === "review" && task.parentTaskId && parent?.status !== "completed") reason = "implementation_not_ready";
  else if (task.kind === "review" && task.parentTaskId && task.implementationPacketId !== parent.lastPacketId) reason = "review_not_current";
  else if (task.kind === "review" && task.requireCrossReview && task.parentTaskId && !parent?.execution?.agentType) reason = "missing_execution_metadata";
  else if ((task.continuationRequests ?? []).length >= MAX_CONTINUATION_REQUESTS) reason = "continuation_request_limit";
  const agents = state.agents.map((agent) => effectiveAgent(agent))
    .filter((agent) => ["codex", "claude", "antigravity"].includes(agent.agentType) && ["cli", "desktop", "external"].includes(agent.runtime)
      && agent.effectiveStatus !== "unavailable" && agent.quality !== "degraded"
      && (!resumeCurrentAttempt || agent.agentId === task.assignedAgentId && agent.runtime === "external" && agent.agentType === task.execution.agentType)
      && !(task.kind === "review" && agent.runtime !== "cli" && !task.workspacePath)
      && !(task.kind === "review" && task.requireCrossReview && task.parentTaskId
        && (!parent?.execution?.agentType || parent.execution.agentType === agent.agentType)))
    .sort((left, right) => left.agentId.localeCompare(right.agentId))
    .map((agent) => ({
      agentId: agent.agentId, agentType: agent.agentType, runtime: agent.runtime,
      displayName: redact(agent.displayName ?? agent.agentId), model: agent.model ? redact(agent.model) : null,
      channel: agent.channel ? channelSnapshot(agent.channel, agent.agentType) : null,
      revision: agent.revision,
    }));
  if (!reason && !agents.length) reason = "no_eligible_agent";
  const evidence = reason === "execution_unknown" && deps.dashboardControl ? pauseEvidence(state, task) : null;
  const options = { allowed: reason === null, reason, requiresAdditionalAttempt: !resumeCurrentAttempt && task.attempts >= task.maxAttempts, agents,
    ...(evidence ? { pauseEvidence: evidence } : {}),
    ...(resumeCurrentAttempt ? { resumeCurrentAttempt: true } : {}) };
  return { options, observation, autoHandoff };
}

export async function getTaskContinuationOptions(root, project, taskId, deps = {}) {
  const { state, task } = await readTaskSnapshot(root, project, taskId);
  return (await inspectTaskContinuation(root, state, task, deps)).options;
}

export async function getTaskHandoff(root, project, taskId, deps = {}) {
  const { state, task } = await readTaskSnapshot(root, project, taskId);
  const { options, observation, autoHandoff } = await inspectTaskContinuation(root, state, task, deps);
  const current = ["awaiting_review", "completed", "blocked"].includes(task.status) && !task.resultHistory?.at(-1)?.superseded;
  const handoff = await buildTaskHandoff(task, { stateRevision: state.revision, continuation: options, observation,
    unconfirmed: current ? unconfirmedResultFields(task) : [] });
  if (autoHandoff) {
    // Observing processes and the workspace may have yielded to a task
    // change, including a checkpoint that did not advance the revision.
    const latest = await readTaskSnapshot(root, project, taskId, { committedOnly: true });
    if (latest.state.revision !== state.revision && !isDeepStrictEqual(latest.task, task))
      throw continuationError("task_revision_conflict", "The task changed during handoff inspection. Read it again.");
    handoff.autoHandoff = autoHandoff;
    handoff.requiresFullTaskBeforeAction = true;
    if (options.reason === "handoff_review_required")
      handoff.nextStep = autoHandoff.reason === "external_handoff"
        ? "Check the external handoff and original claim before continuing. Do not resend or reclaim from the source process state."
        : "Review the recorded handoff and current task before continuing. Do not resend or reclaim from the source process state.";
  }
  return handoff;
}

function checkpointRecord(task, content, { source, sequence, at }) {
  const parsedAt = typeof at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(at) ? Date.parse(at) : NaN;
  return {
    ...content, attempt: task.attempts, agentId: task.assignedAgentId,
    at: new Date(Number.isFinite(parsedAt) ? parsedAt : Date.now()).toISOString(),
    source, sequence,
    execution: task.execution ? {
      agentId: task.execution.agentId, agentType: task.execution.agentType,
      runtime: task.execution.runtime, model: task.execution.model, attempt: task.execution.attempt,
      channel: task.execution.channel ? structuredClone(task.execution.channel) : null,
      modelSource: task.execution.modelSource ?? null,
      startedAt: task.execution.startedAt,
    } : null,
    reportedModel: task.progress?.reportedModel ?? null,
    attemptStartSnapshot: task.run?.beforeSnapshot ?? task.desktopReviewSnapshot ?? null,
  };
}

function checkpointIsCurrent(task) {
  return task.checkpoint?.attempt === task.attempts && typeof task.checkpoint.execution?.startedAt === "string"
    && task.checkpoint.execution.startedAt === task.execution?.startedAt;
}

export async function saveTaskCheckpoint(root, input, { terminalRun } = {}) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  const agentId = entityId(input.agentId, "agentId");
  const content = projectCheckpoint(input);
  if (!content) throw new Error("Invalid task checkpoint");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    assertTerminalTaskOwner(task, agentId, terminalRun);
    if (!task || task.status !== "in_progress" || !matchesLease(task, input.expectedRevision)
      || task.attempts !== input.attempt || task.assignedAgentId !== agentId) throw new Error("Task checkpoint lease is stale");
    const sequence = checkpointIsCurrent(task) ? task.checkpoint.sequence + 1 : 1;
    task.checkpoint = checkpointRecord(task, content, { source: "agent", sequence });
    task.updatedAt = new Date().toISOString();
    await writeJson(taskPath, task);
    return task;
  });
}

const reportFields = ["summary", "verification", "nextAction"];
const reportDigest = value => createHash("sha256").update(value).digest("hex");

// A native continuation can reuse both the attempt and the execution.
function reportScope(task) {
  return JSON.stringify([task.attemptGeneration, task.attempts, task.execution?.startedAt,
    task.continuationRequests?.at(-1)?.requestId]);
}

function keepHandoff(task) {
  delete task.resultCarriedOver;
  delete task.resultOrigin;
  if (!reportFields.some(key => task[key])) return;
  const carried = {};
  for (const key of reportFields) if (task[key]) carried[key] = reportDigest(task[key]);
  task.resultOrigin = { scope: reportScope(task), revision: task.revision, carried };
}

// Older peers merge partial updates into the handoff and leave unknown properties
// untouched. A repeated field is ambiguous unless this run explicitly supplied it.
export function unconfirmedResultFields(task) {
  const origin = task.resultOrigin;
  if (origin && origin.scope === reportScope(task)) {
    if (origin.carried) return reportFields.filter(key => task[key] && origin.carried[key] === reportDigest(task[key]));
    return origin.unconfirmed.filter(key => !task[key]);
  }
  const latest = task.resultHistory?.at(-1);
  if (!latest) return [];
  const current = !latest.superseded && latest.attempt === task.attempts
    && latest.execution?.startedAt === task.execution?.startedAt;
  const previous = current ? task.resultHistory.at(-2) : latest;
  return reportFields.filter(key => task[key] && task[key] === previous?.[key]);
}

function updateReportOrigin(task, input, previousStatus) {
  if (!task.resultOrigin && !task.resultHistory?.length && !task.resultCarriedOver) return;
  if (previousStatus === task.status && task.status !== "completed" && !reportFields.some(key => input[key] !== undefined)) return;
  const scope = reportScope(task);
  const untouched = previousStatus === "in_progress" && task.resultOrigin?.scope === scope
    && task.resultOrigin.revision === leaseRevision(task);
  const omitted = unconfirmedResultFields(task).filter(key => input[key] === undefined);
  for (const key of omitted) task[key] = null;
  // Keep the original history. Only explicitly submitted fields or demonstrably
  // new values can go into the next notification and completion packet.
  task.resultOrigin = { scope, unconfirmed: untouched ? [] : omitted };
  delete task.resultCarriedOver;
}

function rememberTaskResult(task, { status = task.status, reviewDecision = task.reviewDecision, superseded = false } = {}) {
  if (!task.summary && !task.verification && !task.lastPacketId && !reviewDecision) return;
  const history = task.resultHistory ?? [];
  const previous = history.at(-1);
  if (previous?.attempt === task.attempts && previous.execution?.startedAt === task.execution?.startedAt) {
    if (superseded) previous.superseded = true;
    // A controller settlement finalizes the entry the executor reported for this execution.
    else if (!previous.superseded && previous.status === "awaiting_review" && ["completed", "blocked"].includes(status)) {
      Object.assign(previous, { status, summary: task.summary, verification: task.verification, reviewDecision,
        packetId: task.lastPacketId, workspaceSnapshot: task.workspaceSnapshot });
    }
    if (superseded || !previous.superseded) return;
  }
  task.resultHistory = [...history, {
    attempt: task.attempts,
    status,
    summary: task.summary,
    verification: task.verification,
    reviewDecision,
    packetId: task.lastPacketId,
    implementationPacketId: task.implementationPacketId ?? null,
    workspaceSnapshot: task.workspaceSnapshot,
    execution: task.execution ? structuredClone(task.execution) : null,
    reportedModel: task.progress?.reportedModel ?? null,
    superseded,
    createdAt: new Date().toISOString(),
  }].slice(-20);
}

async function invalidateDependentReview(root, task, deps = {}) {
  if (task.kind !== "implementation" || !task.reviewTaskId) return;
  const reviewPath = entityPath(root, task.project, "tasks", task.reviewTaskId);
  const review = await readJson(reviewPath);
  if (!review) return;
  const [observed] = await observeTaskExecutions(root, [review], deps);
  if (review.status === "in_progress" ? observed.state !== "interrupted" : observed.worker.alive)
    throw new Error("Wait for the running review before reopening its implementation");
  if (observed.state === "interrupted") finishTaskProgress(review, "interrupted", { preserveObservedTime: true });
  rememberTaskResult(review, { superseded: true });
  if (review.status !== "cancelled") review.status = observed.state === "interrupted" ? "blocked" : "waiting_on_implementation";
  review.reviewDecision = null;
  review.lastPacketId = null;
  review.implementationPacketId = null;
  review.desktopReviewSnapshot = null;
  review.assignedAgentId = null;
  review.run = null;
  review.revision += 1;
  review.updatedAt = new Date().toISOString();
  await writeJson(reviewPath, review);
}

function appendTaskInstruction(task, requestId, body, createdAt = new Date().toISOString()) {
  const instruction = { requestId, body, status: "queued", createdAt, receivedAt: null, receivedAttempt: null, receivedBy: null };
  task.instructions = [...taskInstructionRows(task), instruction];
  return instruction;
}

export async function addTaskInstruction(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  const requestId = entityId(input.requestId, "requestId");
  const body = requiredText(input.body, "instruction body", MAX_INSTRUCTION_CHARS);
  if (input.preserveAttemptBudget !== undefined && typeof input.preserveAttemptBudget !== "boolean") throw new Error("preserveAttemptBudget must be a boolean");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    const instructions = taskInstructionRows(task);
    const existing = instructions.find((instruction) => instruction.requestId === requestId);
    if (existing) {
      if (existing.body !== body) throw new Error("Instruction requestId was already used with a different body");
      if ((existing.preserveAttemptBudget === true) !== (input.preserveAttemptBudget === true)) throw new Error("Instruction requestId was already used with a different attempt budget policy");
      return { task, instruction: existing, duplicate: true, reopened: false };
    }
    if (task.revision !== input.expectedRevision) throw new Error(`Task revision conflict: expected ${input.expectedRevision}, current ${task.revision}`);
    if (task.status === "cancelled") throw new Error("Cancelled tasks cannot receive instructions; create a new task");
    if (instructions.length >= MAX_TASK_INSTRUCTIONS) throw new Error(`Task instruction limit reached (${MAX_TASK_INSTRUCTIONS}); create a new task`);
    const reopened = ["completed", "blocked", "awaiting_review"].includes(task.status);
    if (reopened) {
      if (await handoffBlocksRecovery(root, task)) throw continuationError("handoff_review_required");
      if ((await observeExecution(task)).worker.alive) throw new Error("The previous worker process is still running");
      await invalidateDependentReview(root, task);
      rememberTaskResult(task, { superseded: true });
      const parent = task.dependsOnTaskId ? await readJson(entityPath(root, project, "tasks", task.dependsOnTaskId)) : null;
      task.status = task.dependsOnTaskId && parent?.status !== "completed" ? "waiting_on_implementation" : "pending";
      delete task.outcomeAt;
      task.assignedAgentId = null;
      task.run = null;
      task.needsInput = false;
      task.nextAttemptAt = null;
      task.nextAction = null;
      task.reviewDecision = null;
      task.lastPacketId = null;
      task.desktopReviewSnapshot = null;
      if (task.settlement) task.settlement = null;
    }
    // A human submission authorizes at most the next attempt; repeated queued
    // instructions share it and never reset the automatic retry budget.
    if (task.attempts > 0 && input.preserveAttemptBudget !== true) task.maxAttempts = Math.max(task.maxAttempts, task.attempts + 1);
    const instruction = appendTaskInstruction(task, requestId, body);
    if (input.preserveAttemptBudget === true) instruction.preserveAttemptBudget = true;
    // Appending during a run commutes under the lock without invalidating the
    // runner's claim. Completion checks this queue in the same transaction.
    if (task.status !== "in_progress") task.revision += 1;
    task.updatedAt = new Date().toISOString();
    if (reopened && task.status === "pending") {
      task.pendingSince = instruction.createdAt;
      task.readyRevision = task.revision;
    }
    await writeJson(taskPath, task);
    return { task, instruction, duplicate: false, reopened };
  }, { skipCommit: (result) => result.duplicate });
}

function markInstructionsReceived(task, instructions, receivedAt) {
  for (const instruction of instructions) {
    if (instruction.status === "queued") Object.assign(instruction, {
      status: "received", receivedAt, receivedAttempt: task.attempts, receivedBy: task.assignedAgentId,
      receivedExecutionStartedAt: task.execution.startedAt,
    });
  }
}

export async function receiveTaskInstructions(root, input, { terminalRun } = {}) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  const agentId = entityId(input.agentId, "agentId");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
    || !Number.isSafeInteger(input.expectedAttempt) || input.expectedAttempt < 1) {
    throw new Error("Current task revision and attempt are required");
  }
  if (!Array.isArray(input.instructionIds) || input.instructionIds.length < 1 || input.instructionIds.length > MAX_TASK_INSTRUCTIONS) {
    throw new Error(`Receive between 1 and ${MAX_TASK_INSTRUCTIONS} instruction IDs`);
  }
  const ids = [...new Set(input.instructionIds.map((id) => entityId(id, "instruction ID")))];
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    assertTerminalTaskOwner(task, agentId, terminalRun);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    if (task.revision !== input.expectedRevision) throw new Error(`Task revision conflict: expected ${input.expectedRevision}, current ${task.revision}`);
    if (task.status !== "in_progress" || task.assignedAgentId !== agentId || task.execution?.agentId !== agentId) {
      throw new Error("Only the currently assigned agent can receive instructions for an in-progress task");
    }
    if (task.attempts !== input.expectedAttempt || task.execution.attempt !== input.expectedAttempt) throw new Error("Task attempt conflict: read the current task before receiving instructions");
    const instructions = ids.map((id) => {
      const instruction = taskInstructionRows(task).find((item) => item.requestId === id);
      if (!instruction) throw new Error(`Instruction ${id} does not exist on this task`);
      if (instruction.status !== "queued" && !(instruction.status === "received"
        && instruction.receivedBy === agentId && instruction.receivedAttempt === input.expectedAttempt
        && (instruction.receivedExecutionStartedAt ?? instruction.receivedAt) === task.execution.startedAt)) {
        throw new Error(`Instruction ${id} was received by a different attempt or agent`);
      }
      return instruction;
    });
    if (instructions.every((item) => item.status === "received")) return { task, instructions, duplicate: true };
    const receivedAt = new Date().toISOString();
    markInstructionsReceived(task, instructions, receivedAt);
    // Receipt commutes with appends without invalidating the current runner's claim.
    task.updatedAt = receivedAt;
    await writeJson(taskPath, task);
    return { task, instructions, duplicate: false };
  }, { skipCommit: (result) => result.duplicate });
}

function continuationError(code, message = code.replaceAll("_", " ")) {
  return Object.assign(new Error(message), { code });
}

export async function queueTaskContinuation(root, input, deps = {}) {
  let project, taskId, requestId, payload;
  try {
    const keys = ["project", "taskId", "requestId", "expectedRevision", "targetAgentId", "expectedAgentRevision", "body", "allowAdditionalAttempt"];
    if (Object.keys(input).some((key) => !keys.includes(key))) throw new Error("Unsupported continuation request field");
    project = projectId(input.project);
    taskId = entityId(input.taskId, "taskId");
    requestId = entityId(input.requestId, "requestId");
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
      || !Number.isSafeInteger(input.expectedAgentRevision) || input.expectedAgentRevision < 1) throw new Error("Current task and agent revisions are required");
    if (input.allowAdditionalAttempt !== undefined && typeof input.allowAdditionalAttempt !== "boolean") throw new Error("allowAdditionalAttempt must be a boolean");
    payload = {
      project, taskId, expectedRevision: input.expectedRevision,
      targetAgentId: entityId(input.targetAgentId, "targetAgentId"), expectedAgentRevision: input.expectedAgentRevision,
      body: optionalText(input.body, "continuation instruction", MAX_INSTRUCTION_CHARS), allowAdditionalAttempt: input.allowAdditionalAttempt ?? false,
    };
  } catch (error) {
    throw continuationError("invalid_continuation_request", error.message);
  }
  const apply = terminalRun => withProjectLock(root, project, async () => {
    const { state, task: recorded } = await readTaskSnapshot(root, project, taskId);
    const task = structuredClone(recorded);
    const requests = task.continuationRequests ?? [];
    const existing = requests.find((request) => request.requestId === requestId);
    if (existing) {
      if (!Object.keys(payload).every((key) => existing.payload?.[key] === payload[key])) throw continuationError("continuation_request_conflict");
      return { task, duplicate: true, recovered: existing.recovered, budgetAdded: existing.budgetAdded,
        ...(existing.resumedCurrentAttempt ? { resumedCurrentAttempt: true } : {}) };
    }
    if (task.revision !== payload.expectedRevision) throw continuationError("task_revision_conflict");
    const { options } = await inspectTaskContinuation(root, state, task, { ...deps, terminalRun });
    if (!options.allowed && options.reason !== "no_eligible_agent") throw continuationError(options.reason);
    const selected = state.agents.find((agent) => agent.agentId === payload.targetAgentId);
    if (!selected) throw continuationError("agent_not_eligible");
    if (selected.revision !== payload.expectedAgentRevision) throw continuationError("agent_revision_conflict");
    if (!options.agents.some((agent) => agent.agentId === payload.targetAgentId)) throw continuationError("agent_not_eligible");
    if (options.requiresAdditionalAttempt && !payload.allowAdditionalAttempt) throw continuationError("attempt_budget_exhausted");
    const resumedCurrentAttempt = options.resumeCurrentAttempt === true;
    const body = payload.body || (resumedCurrentAttempt ? "Continue this task from the saved checkpoint and the latest instructions. Keep the existing claim and attempt." : null);
    if (body) {
      const instructions = taskInstructionRows(task);
      if (instructions.some((instruction) => instruction.requestId === requestId)) throw continuationError("instruction_request_conflict");
      if (instructions.length >= MAX_TASK_INSTRUCTIONS) throw continuationError("instruction_limit_reached");
    }
    const recovered = task.status === "in_progress";
    const newAssignment = task.status !== "pending" || task.targetAgentId !== payload.targetAgentId
      || !recentDispatch(task, automaticDeliveryAfter(Date.now()));
    const budgetAdded = options.requiresAdditionalAttempt ? 1 : 0;
    const maxAttemptsBefore = task.maxAttempts;
    const now = new Date().toISOString();
    if (recovered) finishTaskProgress(task, "interrupted", { preserveObservedTime: true });
    if (task.reviewTaskId && state.tasks.some(row => row.id === task.reviewTaskId && row.status === "in_progress"))
      await invalidateDependentReview(root, task, deps);
    if (budgetAdded) task.maxAttempts = task.attempts + 1;
    if (body) appendTaskInstruction(task, requestId, body, now);
    const previousResult = task.resultHistory?.at(-1);
    if (previousResult) previousResult.superseded = true;
    task.status = resumedCurrentAttempt ? "in_progress" : "pending";
    delete task.outcomeAt;
    if (newAssignment && !resumedCurrentAttempt) task.pendingSince = now;
    task.targetAgentId = payload.targetAgentId;
    if (!resumedCurrentAttempt) { task.assignedAgentId = null; task.run = null; }
    else {
      task.routingRevisions = 0;
      task.nextAction = null;
      task.lastPacketId = null;
      task.reviewDecision = null;
      if (task.progress) task.progress = projectProgress({ ...task.progress, stage: "initialized", updatedAt: now, resultSeen: false });
    }
    task.needsInput = false;
    task.nextAttemptAt = null;
    task.revision += 1;
    task.updatedAt = now;
    task.continuationRequests = [...requests, {
      requestId, payload, createdAt: now, taskRevision: task.revision, attempts: task.attempts,
      maxAttemptsBefore, maxAttemptsAfter: task.maxAttempts, recovered, budgetAdded,
      ...(resumedCurrentAttempt ? { resumedCurrentAttempt: true } : {}),
    }];
    if (resumedCurrentAttempt) keepHandoff(task);
    if (newAssignment && !resumedCurrentAttempt) task.readyRevision = task.revision;
    await writeJson(entityPath(root, project, "tasks", taskId), task);
    if (newAssignment && !resumedCurrentAttempt && !requiresTaskPreparation(task)) await notifyTask(root, task, "task_ready");
    return { task, duplicate: false, recovered, budgetAdded, ...(resumedCurrentAttempt ? { resumedCurrentAttempt: true } : {}) };
  }, { skipCommit: (result) => result.duplicate });
  const { task } = await readTaskSnapshot(root, project, taskId);
  if (["blocked", "in_progress"].includes(task.status) && task.execution?.runtime === "external" && task.run?.terminalId) {
    const { withTerminalContinuationLock } = await import("./terminals.mjs");
    return withTerminalContinuationLock(root, task, deps, apply);
  }
  return apply(null);
}

async function workflowBusy(root, task, deps) {
  const conflicts = transaction.getStore().state.tasks.filter(candidate => candidate.id !== task.id
    && candidate.workflowId === task.workflowId && candidate.status === "in_progress");
  return (await blockingClaims(root, conflicts, deps)).length > 0;
}

export async function claimTask(root, input, { terminalRun = null, processObservationDeps = {} } = {}) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  const agentId = entityId(input.agentId, "agentId");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    if (task.revision !== input.expectedRevision) throw new Error(`Task revision conflict: expected ${input.expectedRevision}, current ${task.revision}`);
    if (task.status !== "pending") throw new Error(`Task ${taskId} is ${task.status}, not pending`);
    if (task.targetAgentId && task.targetAgentId !== agentId) throw new Error("Task is reserved for another agent");
    if (task.attempts >= task.maxAttempts) throw new Error("Task attempt budget exhausted");
    if (task.dependsOnTaskId) {
      const parent = await readJson(entityPath(root, project, "tasks", task.dependsOnTaskId));
      if (!parent || parent.status !== "completed") throw new Error("Implementation is not ready for review");
    }
    if (await workflowBusy(root, task, processObservationDeps)) {
      throw new Error("Another task in this workflow is already in progress");
    }
    const agent = (await listAgents(root, project)).find((item) => item.agentId === agentId);
    if (input.expectedAgentRevision !== undefined && agent?.revision !== input.expectedAgentRevision) throw new Error("Agent revision conflict: select the current registration before claiming");
    if (!agent || agent.effectiveStatus === "unavailable" || agent.quality === "degraded") throw new Error(`Agent ${agentId} is unavailable`);
    if (terminalRun && (agent.runtime !== "external" || agent.agentType !== terminalRun.agentType)) {
      throw new Error("The registered agent does not match the native terminal execution");
    }
    const channel = channelSnapshot(input.channel === undefined ? (agent.runtime !== "cli" ? agent.channel : null) : input.channel, agent.agentType);
    if (input.expectedChannelRevision !== undefined) {
      const settings = selectCliChannelSettings(transaction.getStore().state);
      if (settings.revision !== input.expectedChannelRevision || settings.selections[agent.agentType] !== (channel?.id ?? null)) {
        throw channelError("channel_revision_conflict");
      }
    }
    if (task.kind === "review" && task.requireCrossReview && task.parentTaskId) {
      const parent = await readJson(entityPath(root, project, "tasks", task.parentTaskId));
      if (!parent?.execution?.agentType) throw Object.assign(new Error("Implementation execution metadata is required for cross-provider review"), { code: "missing_execution_metadata" });
      if (parent.execution.agentType === agent.agentType) throw new Error("This task requires cross-provider review");
    }
    task.desktopReviewSnapshot = null;
    if (task.kind === "review" && agent.runtime !== "cli") {
      if (!task.workspacePath) throw new Error("Prepare the isolated review workspace before claiming it");
      const { snapshotWorkspace } = await import("./worker.mjs");
      const snapshot = await snapshotWorkspace(task);
      const parent = task.parentTaskId ? await readJson(entityPath(root, project, "tasks", task.parentTaskId)) : null;
      if (parent?.workspaceSnapshot && parent.workspaceSnapshot !== snapshot) throw new Error("Implementation changed before Desktop review");
      task.desktopReviewSnapshot = snapshot;
    }
    task.status = "in_progress";
    delete task.outcomeAt;
    task.needsInput = false;
    task.assignedAgentId = agentId;
    task.attempts = (task.attempts ?? 0) + 1;
    const startedAt = new Date().toISOString();
    task.execution = {
      agentId, agentType: agent.agentType, runtime: agent.runtime,
      model: agent.model ?? channel?.model ?? null, channel,
      modelSource: agent.model ? "agent" : channel?.model ? "channel" : "cli_default",
      attempt: task.attempts, startedAt, outputEnabled: false,
    };
    task.progress = null;
    task.terminalOutput = null;
    task.lastPacketId = null;
    task.reviewDecision = null;
    task.instructions = taskInstructionRows(task);
    markInstructionsReceived(task, task.instructions, startedAt);
    task.run = terminalRun ? {
      terminalId: terminalRun.terminalId, runId: terminalRun.runId,
      runnerPid: terminalRun.runnerPid, workerPid: terminalRun.workerPid, beforeSnapshot: null, startedAt,
    } : input.runnerPid ? { runnerPid: input.runnerPid, workerPid: null, beforeSnapshot: null, startedAt } : null;
    task.routingRevisions = 0;
    task.revision += 1;
    keepHandoff(task);
    task.updatedAt = new Date().toISOString();
    await writeJson(taskPath, task);
    return task;
  });
}

export async function recordTaskRun(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  if (input.terminalOutput !== undefined && typeof input.terminalOutput !== "boolean") throw new Error("terminalOutput must be a boolean");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task || !matchesLease(task, input.expectedRevision) || task.status !== "in_progress") throw new Error("Task run lease is stale");
    if (input.agentId && task.assignedAgentId !== input.agentId) throw new Error("Task run agent does not match its claim");
    task.run = {
      runnerPid: input.runnerPid ?? null,
      workerPid: input.workerPid ?? null,
      workerRecordedAt: input.workerPid ? new Date().toISOString() : null,
      beforeSnapshot: optionalText(input.beforeSnapshot, "beforeSnapshot", 128),
      startedAt: new Date().toISOString(),
    };
    if (task.execution) task.execution.outputEnabled = input.terminalOutput === true;
    if (!task.execution?.outputEnabled) task.terminalOutput = null;
    await writeJson(taskPath, task);
    return task;
  });
}

// Called only by a reserved native runner, after the old execution exited.
// The attempt and its start time survive; only the native process lease changes.
export async function resumeTerminalTaskRun(root, input, processObservationDeps = {}) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    const previous = input.previousRun, next = input.terminalRun;
    if (!task || task.status !== "in_progress" || task.revision !== input.expectedRevision
      || task.attempts !== input.attempt || task.assignedAgentId !== input.agentId
      || task.execution?.runtime !== "external" || task.execution.agentId !== input.agentId
      || task.execution.attempt !== task.attempts || task.run?.startedAt !== task.execution.startedAt
      || !previous || !next || next.terminalId !== previous.terminalId || next.runId === previous.runId
      || ![next.runnerPid, next.workerPid].every(pid => Number.isInteger(pid) && pid > 0)
      || ["terminalId", "runId", "runnerPid", "workerPid", "startedAt"].some(key => task.run?.[key] !== previous[key])
      || (await observeExecution(task, processObservationDeps)).state !== "interrupted"
      || await handoffBlocksRecovery(root, task, processObservationDeps.journalRoot) || await workflowBusy(root, task, processObservationDeps)) {
      throw Object.assign(new Error("The stopped native task lease changed before its restart."), { code: "codex_session_recovery_changed" });
    }
    const at = new Date().toISOString();
    (task.nativeRunHistory ??= []).push({ ...task.run, resumedAt: at });
    task.run = { ...task.run, ...next, runnerRecordedAt: at, workerRecordedAt: at, workerRole: "model" };
    task.revision += 1;
    task.routingRevisions = 0;
    task.updatedAt = at;
    await writeJson(taskPath, task);
    return task;
  });
}

export async function recordTaskWorker(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task || task.status !== "in_progress" || !matchesLease(task, input.expectedRevision) || task.run?.runnerPid !== input.runnerPid) {
      throw new Error("Task worker lease is stale");
    }
    if (input.role !== undefined && !["model", "check"].includes(input.role)) throw new Error("Invalid worker role");
    task.run.workerPid = input.workerPid;
    task.run.workerRole = input.role ?? "model";
    task.run.workerRecordedAt = new Date().toISOString();
    if (task.run.workerRole === "model" && input.settings && task.execution) task.execution.settings = Object.fromEntries(
      ["model", "effort", "permissionMode", "sandbox", "approvalPolicy"].map(key => [key,
        typeof input.settings[key] === "string" && input.settings[key].length <= 120 ? input.settings[key] : null]));
    await writeJson(taskPath, task);
    return task;
  });
}

// Record a controller settlement's check process so an unconfirmed exit keeps
// blocking continuation. The task revision is unchanged.
export async function recordSettlementCheck(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task || task.status !== "awaiting_review" || task.settlement?.state !== "checks_pending" || task.revision !== input.expectedRevision
      || !Number.isInteger(input.runnerPid) || input.runnerPid <= 0 || !Number.isInteger(input.workerPid) || input.workerPid <= 0) {
      throw new Error("Task settlement lease is stale");
    }
    const startedAt = new Date().toISOString();
    task.run = { terminalId: null, runId: null, runnerPid: input.runnerPid, workerPid: input.workerPid, beforeSnapshot: null, startedAt, workerRecordedAt: startedAt };
    await writeJson(taskPath, task);
    return task;
  });
}

export async function recordTaskProgress(root, input) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  const incomingCheckpoint = input.progress?.checkpoint;
  const checkpointContent = incomingCheckpoint === undefined ? null : projectCheckpoint(incomingCheckpoint);
  if (incomingCheckpoint !== undefined && (!checkpointContent
    || !Number.isSafeInteger(incomingCheckpoint.sequence) || incomingCheckpoint.sequence <= 0)) throw new Error("Invalid task checkpoint");
  return withProjectLock(root, project, async () => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task || task.status !== "in_progress" || !matchesLease(task, input.expectedRevision)
      || task.attempts !== input.attempt || !Number.isInteger(input.runnerPid) || input.runnerPid <= 0
      || task.run?.runnerPid !== input.runnerPid) throw new Error("Task progress lease is stale");
    const progress = projectProgress(input.progress);
    if (!progress) throw new Error("Invalid task progress");
    task.progress = progress;
    if (task.execution?.outputEnabled && input.progress.terminalOutput !== undefined) {
      task.terminalOutput = projectTerminalOutput(input.progress.terminalOutput);
    }
    if (checkpointContent && (!checkpointIsCurrent(task) || incomingCheckpoint.sequence > task.checkpoint.sequence)) {
      task.checkpoint = checkpointRecord(task, checkpointContent, { source: "worker", sequence: incomingCheckpoint.sequence, at: incomingCheckpoint.at });
      task.updatedAt = new Date().toISOString();
    }
    await writeJson(taskPath, task);
    return task;
  });
}

function finishTaskProgress(task, stage, { preserveObservedTime = false } = {}) {
  if (!task.execution && !task.run && !task.progress) return;
  const now = new Date().toISOString();
  const startedAt = task.progress?.startedAt ?? task.execution?.startedAt ?? task.run?.startedAt ?? now;
  const updatedAt = preserveObservedTime ? task.progress?.updatedAt ?? startedAt : now;
  const events = task.progress?.events ?? [];
  task.progress = projectProgress({
    ...task.progress, schemaVersion: 1, startedAt, updatedAt, stage,
    elapsedMs: Math.max(task.progress?.elapsedMs ?? 0, Date.parse(updatedAt) - Date.parse(startedAt)),
    events: events.at(-1)?.category === stage ? events : [...events, { sequence: (events.at(-1)?.sequence ?? 0) + 1, at: updatedAt, category: stage }],
  });
}

export async function recoverInterruptedTasks(root, project, { taskId, automatic = false } = {}, deps = {}) {
  if (taskId !== undefined) taskId = entityId(taskId, "taskId");
  const recovered = [];
  const after = automaticDeliveryAfter((deps.now ?? Date.now)());
  const claims = (await listTasks(root, project, { status: "in_progress" })).filter(task =>
    (taskId === undefined || task.id === taskId) && (!automatic || task.execution?.runtime === "cli" && !task.run?.terminalId
      && (Date.parse(task.execution.startedAt) > after || recentDispatch(task, after))));
  const observations = await observeTaskExecutions(root, claims, deps);
  for (const [index, task] of claims.entries()) {
    if (observations[index].state !== "interrupted") continue;
    const nextStatus = task.kind === "review" || task.attempts >= task.maxAttempts ? "blocked" : "pending";
    const nextAction = task.kind === "review"
      ? "Review worker stopped before its snapshot was verified; inspect the worktree and rerun the review."
      : "Previous worker stopped before reporting a result; inspect its partial work and continue.";
    const recover = () => updateTask(root, {
      project, taskId: task.id, expectedRevision: task.revision, status: nextStatus,
      summary: "Recovered an interrupted worker lease.", nextAction, interruptedRun: task.run,
    }, { processObservationDeps: deps });
    if (task.run?.terminalId) {
      const { withTerminalContinuationLock } = await import("./terminals.mjs");
      recovered.push(await withTerminalContinuationLock(root, task, deps, recover));
    } else recovered.push(await recover());
  }
  return recovered;
}

function isAllowedTransition(from, to) {
  if (from === to) return true;
  const allowed = {
    pending: ["in_progress", "blocked", "cancelled"],
    waiting_on_implementation: ["pending", "blocked", "cancelled"],
    in_progress: ["pending", "awaiting_review", "completed", "blocked", "cancelled"],
    awaiting_review: ["in_progress", "completed", "blocked", "cancelled"],
    completed: [],
    blocked: ["pending", "cancelled"],
    cancelled: [],
  };
  return allowed[from]?.includes(to) ?? false;
}

export async function updateTask(root, input, { terminalRun = null, nativeDispatch = null, processObservationDeps = {}, workerMessageIds, externalReview } = {}) {
  const project = projectId(input.project);
  const taskId = entityId(input.taskId, "taskId");
  if (input.status !== undefined && !TASK_STATUSES.includes(input.status)) throw new Error("Unsupported task status");
  if (input.maxAttempts !== undefined && (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts < 1 || input.maxAttempts > 20)) throw new Error("Invalid attempt limit");
  return withProjectLock(root, project, async state => {
    const taskPath = entityPath(root, project, "tasks", taskId);
    const task = await readJson(taskPath);
    if (!task) throw new Error(`Task ${taskId} does not exist`);
    // The runner holding the lease may report at its claim revision after routing-only transfers.
    const leaseHolder = input.leaseRunnerPid !== undefined && task.status === "in_progress" && task.run?.runnerPid === input.leaseRunnerPid;
    if (task.revision !== input.expectedRevision && !(leaseHolder && leaseRevision(task) === input.expectedRevision)) {
      throw new Error(`Task revision conflict: expected ${input.expectedRevision}, current ${task.revision}`);
    }
    if (input.maxAttempts !== undefined && (input.resetAttempts || input.maxAttempts < task.attempts || input.maxAttempts > task.maxAttempts
      || ["completed", "cancelled"].includes(task.status))) throw new Error("Only reduce an unfinished task's attempt limit without resetting or discarding attempts");
    // Coordinator-only transfer from a selected CLI profile to its new window.
    // Selection and reservation are checked under the same workflow lock.
    if (nativeDispatch) {
      const agent = (await listAgents(root, project)).find(item => item.agentId === nativeDispatch.agentId);
      const settings = selectCliChannelSettings(transaction.getStore().state);
      if (task.status !== "pending" || task.attempts >= task.maxAttempts
        || task.targetAgentId && task.targetAgentId !== nativeDispatch.agentId
        || !agent || agent.runtime !== "cli" || agent.agentType !== nativeDispatch.agentType
        || agent.revision !== nativeDispatch.agentRevision || agent.effectiveStatus === "unavailable" || agent.quality === "degraded"
        || (agent.channel?.id ?? settings.selections[agent.agentType] ?? null) !== nativeDispatch.channelId
        || !agent.channel && settings.revision !== nativeDispatch.channelRevision) {
        throw new Error("Native dispatch selection changed before window reservation");
      }
    }
    // Check inside the same workflow lock as the write. The caller keeps the
    // native launch lock, so a restarted window cannot inherit an older claim.
    if (terminalRun) {
      assertTerminalTaskOwner(task, input.agentId, terminalRun);
      if (input.status === "awaiting_review") {
        throw Object.assign(new Error('Report successful native work with status="completed", preserving this claim and attempt. CLI Link records awaiting_review/checks_pending when the controller must settle configured checks.'), { code: "terminal_task_scope" });
      }
      if (input.replyToAgentId !== undefined && input.replyToAgentId !== (task.replyToAgentId ?? null)) {
        throw Object.assign(new Error("Only the controller can change replyToAgentId. Read the current task and omit replyToAgentId to report on its saved route."), { code: "terminal_task_scope" });
      }
      if (input.resetAttempts || input.maxAttempts !== undefined || input.targetAgentId !== undefined
        || input.status === "pending"
        || input.finishedRunnerPid !== undefined || input.leaseRunnerPid !== undefined || input.interruptedRun
        || input.sender !== undefined && input.sender !== terminalRun.agentType) {
        throw Object.assign(new Error("A native task result cannot reassign work, reset attempts, release another lease or change its sender. Use the controller to continue work."), { code: "terminal_task_scope" });
      }
    }
    const previousStatus = task.status;
    const previousOutcomeAt = resultTime(task);
    if (input.agentId !== undefined && task.execution && (previousStatus === "in_progress" || previousStatus === "pending")
      && task.assignedAgentId !== input.agentId) throw new Error("Task execution no longer belongs to this agent");
    let requestedStatus = input.status ?? task.status;
    if (!isAllowedTransition(task.status, requestedStatus)) throw new Error(`Invalid task transition ${task.status} -> ${requestedStatus}`);
    // Appends do not advance the claim revision. Accept only the exact queue
    // the external agent incorporated, in the same commit as its review packet.
    if (externalReview) {
      const { attempt, instructionIds } = externalReview;
      const queued = taskInstructionRows(task).filter(item => item.status === "queued");
      if (requestedStatus !== "awaiting_review" || task.status !== "in_progress" || task.run
        || task.targetAgentId !== input.agentId || task.assignedAgentId !== input.agentId
        || task.execution?.runtime !== "external" || task.execution.agentId !== input.agentId
        || task.attempts !== attempt || task.execution.attempt !== attempt
        || queued.length !== instructionIds.length || queued.some((item, i) => item.requestId !== instructionIds[i])) {
        throw new Error("External claim or instructions changed. Read the current task before reporting.");
      }
      markInstructionsReceived(task, queued, new Date().toISOString());
    }
    if (input.interruptedRun && (!task.run || task.run.runnerPid !== input.interruptedRun.runnerPid
      || task.run.workerPid !== input.interruptedRun.workerPid || task.run.startedAt !== input.interruptedRun.startedAt
      || task.run.terminalId !== input.interruptedRun.terminalId || task.run.runId !== input.interruptedRun.runId
      || (await observeTaskExecutions(root, [task], processObservationDeps))[0].state !== "interrupted")) throw new Error("Interrupted task lease is stale");
    if (input.finishedRunnerPid !== undefined && (!Number.isInteger(input.finishedRunnerPid) || input.finishedRunnerPid <= 0
      || previousStatus !== "in_progress" || requestedStatus === "in_progress" || task.run?.runnerPid !== input.finishedRunnerPid)) {
      throw new Error("Finished task runner lease is stale");
    }
    if (requestedStatus === "completed" && task.desktopReviewSnapshot) {
      const { snapshotWorkspace } = await import("./worker.mjs");
      if (await snapshotWorkspace(task) !== task.desktopReviewSnapshot)
        throw new Error("Desktop review snapshot changed; inspect the worktree before completing the review");
    }
    if (["pending", "completed"].includes(requestedStatus) && task.kind === "review" && task.parentTaskId) {
      const parent = await readJson(entityPath(root, project, "tasks", task.parentTaskId));
      if (!parent || parent.status !== "completed" || task.implementationPacketId !== parent.lastPacketId) {
        throw new Error("Review is not current for the latest implementation result");
      }
    }
    const deferred = requestedStatus === "completed" && taskInstructionRows(task).some((instruction) => instruction.status === "queued"
      && !task.externalResult?.reviewedInstructionIds?.includes(instruction.requestId));
    if (deferred && terminalRun) throw new Error("Queued task instructions must be incorporated and received before completion. Keep the current claim and attempt.");
    // A native executor's own report does not satisfy configured checks. The
    // controller settles the result with settleNativeTask before completion.
    const settling = !deferred && terminalRun && requestedStatus === "completed" && task.kind !== "review" && (task.checks ?? []).length > 0;
    if (settling) requestedStatus = "awaiting_review";
    const nextStatus = deferred ? (task.attempts < task.maxAttempts ? "pending" : "blocked") : requestedStatus;
    // An instruction, reset or blocked report must not discard the identity
    // needed to find a possible successor on the next continuation check.
    const changesOwner = input.agentId !== undefined && input.agentId !== task.assignedAgentId;
    const guardLease = (nextStatus === "pending" || nextStatus === "blocked" && (changesOwner || input.finishedRunnerPid !== undefined))
      && await handoffBlocksRecovery(root, task, processObservationDeps.journalRoot);
    if (guardLease && (nextStatus === "pending" || changesOwner)) throw continuationError("handoff_review_required");
    const previousTarget = task.targetAgentId;
    const reassigned = input.targetAgentId !== undefined && input.targetAgentId !== previousTarget;
    if (input.targetAgentId !== undefined) {
      if (!["pending", "blocked"].includes(task.status) || !["pending", "blocked"].includes(nextStatus)) throw new Error("Only queued or blocked tasks can be reassigned");
      task.targetAgentId = input.targetAgentId === null ? null : entityId(input.targetAgentId, "targetAgentId");
      await validateTaskAgents(root, task);
    }
    if (!terminalRun && input.replyToAgentId !== undefined) {
      if (["completed", "cancelled"].includes(task.status)) throw new Error("Transfer only unfinished task replies; completed results remain readable.");
      task.replyToAgentId = input.replyToAgentId === null ? null : entityId(input.replyToAgentId, "replyToAgentId");
      await validateTaskAgents(root, task);
      const routingOnly = Object.keys(input).every(key => ["project", "taskId", "expectedRevision", "replyToAgentId", "status"].includes(key) || input[key] === undefined);
      if (routingOnly && previousStatus === "in_progress" && nextStatus === "in_progress") task.routingRevisions = (task.routingRevisions ?? 0) + 1;
    }
    if (input.resetAttempts) {
      if (task.status !== "blocked" || nextStatus !== "pending") throw new Error("Reset attempts only when explicitly resuming a blocked task");
      task.attempts = 0;
      task.attemptGeneration = (task.attemptGeneration ?? 0) + 1;
    }
    if (input.maxAttempts !== undefined) task.maxAttempts = input.maxAttempts;
    if (nextStatus === "pending" && task.run?.workerPid && (await observeExecution(task, processObservationDeps)).worker.alive) throw new Error("The previous worker process is still running");
    const agentId = input.agentId ? entityId(input.agentId, "agentId") : task.assignedAgentId;
    task.status = nextStatus;
    task.needsInput = nextStatus === "blocked" && Boolean(input.needsInput ?? task.needsInput);
    // Counts coordinator blocks before any claim, which spend no attempt; each is a separate result.
    if (input.dispatchBlocked && previousStatus === "pending" && nextStatus === "blocked") task.dispatchBlocks = (task.dispatchBlocks ?? 0) + 1;
    if (nextStatus === "blocked" && previousStatus !== "blocked") task.dispatchBlocked = Boolean(input.dispatchBlocked && previousStatus === "pending");
    // Each return to pending starts a fresh wait for a visible window to claim; notes do not.
    if (nextStatus === "pending" && (previousStatus !== "pending" || reassigned)) {
      task.pendingSince = new Date().toISOString();
      task.readyRevision = task.revision + 1;
    }
    if (previousStatus === "in_progress" && nextStatus !== "in_progress") {
      finishTaskProgress(task, input.interruptedRun || requestedStatus === "cancelled" || task.progress?.stage === "interrupted" ? "interrupted"
        : ["completed", "awaiting_review"].includes(requestedStatus) ? "completed" : "failed", { preserveObservedTime: Boolean(input.interruptedRun) });
    }
    // A pending check keeps its process lease until settlement leaves checks_pending;
    // reply transfers and notes while the task awaits its checks do not release it.
    const checksPending = previousStatus === "awaiting_review" && nextStatus === "awaiting_review"
      && task.settlement?.state === "checks_pending";
    // Cancellation does not terminate a worker. Retain its lease so deletion
    // and other management operations can still check the real processes.
    if ((!checksPending && !["in_progress", "blocked", "cancelled"].includes(nextStatus))
      || (!guardLease && input.finishedRunnerPid !== undefined && !(await observeExecution(task, processObservationDeps)).worker.alive)) task.run = null;
    if (agentId) task.assignedAgentId = agentId;
    if (nextStatus === "pending") task.assignedAgentId = null;
    if (input.nextAttemptAt !== undefined) task.nextAttemptAt = input.nextAttemptAt;
    updateReportOrigin(task, input, previousStatus);
    if (input.summary !== undefined) task.summary = optionalText(input.summary, "summary", 20000);
    if (input.nextAction !== undefined) task.nextAction = optionalText(input.nextAction, "nextAction", 4000);
    if (input.verification !== undefined) task.verification = optionalText(input.verification, "verification", 12000);
    if (input.workspaceSnapshot !== undefined) task.workspaceSnapshot = validate(input.workspaceSnapshot, /^[a-f0-9]{64}$/, "workspaceSnapshot");
    else if (terminalRun && ["completed", "awaiting_review"].includes(nextStatus) && task.baseCommit) {
      // Record the reported code state so review and settlement can detect later edits.
      task.workspaceSnapshot = await import("./worker.mjs").then(({ snapshotWorkspace }) => snapshotWorkspace(task)).catch(() => null);
    }
    if (settling) {
      task.settlement = { state: "checks_pending", attempt: task.attempts, reportedAt: new Date().toISOString() };
      task.nextAction = "Result recorded. The controller runs the configured checks before completion; keep this window available for fixes.";
    } else if (previousStatus === "awaiting_review" && task.settlement?.state === "checks_pending" && nextStatus !== "awaiting_review") {
      task.settlement = { ...task.settlement, state: nextStatus === "completed" ? "passed" : "failed", settledAt: new Date().toISOString() };
      // Keep a check process lease only while its exit is unconfirmed; continuation checks it.
      if (task.run && !(await observeExecution(task, processObservationDeps)).worker.alive) task.run = null;
    }
    if (input.reviewDecision !== undefined) {
      if (!["approved", "changes_requested"].includes(input.reviewDecision)) throw new Error("Unsupported review decision");
      if (task.kind !== "review") throw new Error("reviewDecision is only valid for review tasks");
      task.reviewDecision = input.reviewDecision;
    }
    if (requestedStatus === "completed" && task.kind === "review" && !task.reviewDecision) {
      throw new Error("Review completion requires reviewDecision=approved or changes_requested");
    }
    let packet = null;
    if (nextStatus === "completed" && (task.summary || task.verification)) {
      const sender = input.sender ?? "system";
      if (!["codex", "claude", "antigravity", "kelivo", "user", "system"].includes(sender)) throw new Error("Unsupported packet sender");
      packet = await publishPacket(root, {
        project,
        kind: task.kind === "review" ? "review_result" : "implementation_result",
        title: `${task.kind === "review" ? "Review completed" : "Implementation completed"}: ${task.title}`,
        body: [task.summary, task.verification ? `Verification: ${task.verification}` : null].filter(Boolean).join("\n\n"),
        sender,
        parentId: (task.kind === "review" ? task.implementationPacketId : null) ?? task.sourcePacketId ?? undefined,
        metadata: {
          taskId: task.id, workflowId: task.workflowId, agentId: task.execution?.agentId ?? task.assignedAgentId,
          reviewDecision: task.reviewDecision, workspaceSnapshot: task.workspaceSnapshot,
          execution: task.execution ? structuredClone(task.execution) : null,
          ...(task.externalResult ? { externalResult: structuredClone(task.externalResult) } : {}),
          reportedModel: task.progress?.reportedModel ?? null,
          summary: task.summary, verification: task.verification,
        },
      });
      task.lastPacketId = packet.id;
    }
    if ((["in_progress", "awaiting_review"].includes(previousStatus) && nextStatus !== previousStatus) || nextStatus === "completed") {
      rememberTaskResult(task, { status: requestedStatus, superseded: deferred });
    }
    if (deferred) {
      task.reviewDecision = null;
      task.lastPacketId = null;
      task.nextAttemptAt = null;
      task.needsInput = nextStatus === "blocked";
      task.nextAction = nextStatus === "pending"
        ? "Receive the queued instructions and continue in the next attempt."
        : "Queued instructions remain; explicitly authorize another attempt.";
    }
    if (task.kind === "review" && nextStatus === "completed") {
      task.reviewAttempts = [...(task.reviewAttempts ?? []), {
        decision: task.reviewDecision,
        summary: task.summary,
        verification: task.verification,
        packetId: packet?.id ?? null,
        implementationPacketId: task.implementationPacketId ?? null,
        execution: task.execution ? structuredClone(task.execution) : null,
        createdAt: new Date().toISOString(),
      }].slice(-20);
    }
    task.revision += 1;
    task.updatedAt = new Date().toISOString();
    if (["blocked", "completed", "awaiting_review"].includes(nextStatus)) {
      const reported = previousStatus === "in_progress" && input.agentId && input.agentId === task.execution?.agentId;
      const settled = previousStatus === "awaiting_review" && task.settlement?.settledAt;
      const freshResult = nextStatus !== "blocked" || reported || settled || task.dispatchBlocked;
      task.outcomeAt = previousStatus === nextStatus ? previousOutcomeAt : freshResult ? task.updatedAt : null;
    } else delete task.outcomeAt;
    await writeJson(taskPath, task);
    let activatedReview = null;
    if (task.kind === "implementation" && nextStatus === "completed" && task.reviewTaskId) {
      const reviewPath = entityPath(root, project, "tasks", task.reviewTaskId);
      activatedReview = await readJson(reviewPath);
      if (["waiting_on_implementation", "blocked"].includes(activatedReview?.status)) {
        rememberTaskResult(activatedReview, { superseded: true });
        // A new implementation refreshes the review's dependency, but cannot
        // authorize a blocked review or another exhausted automatic round.
        if (activatedReview.status === "waiting_on_implementation") {
          activatedReview.status = activatedReview.reviewAttempts.length >= activatedReview.maxReviewRounds ? "blocked" : "pending";
          if (activatedReview.status === "pending") {
            activatedReview.pendingSince = new Date().toISOString();
            activatedReview.readyRevision = activatedReview.revision + 1;
          }
          else activatedReview.dispatchBlocked = false;
        }
        activatedReview.dependsOnTaskId = task.id;
        activatedReview.implementationPacketId = packet?.id ?? null;
        activatedReview.reviewDecision = null;
        activatedReview.lastPacketId = null;
        activatedReview.desktopReviewSnapshot = null;
        activatedReview.revision += 1;
        activatedReview.updatedAt = new Date().toISOString();
        await writeJson(reviewPath, activatedReview);
      }
    }
    if (task.kind === "review" && nextStatus === "completed" && task.reviewDecision === "changes_requested" && task.parentTaskId) {
      const parentPath = entityPath(root, project, "tasks", task.parentTaskId);
      const parent = await readJson(parentPath);
      if (parent && ["completed", "awaiting_review"].includes(parent.status)) {
        rememberTaskResult(parent, { superseded: true });
        parent.status = "pending";
        delete parent.outcomeAt;
        parent.pendingSince = new Date().toISOString();
        parent.readyRevision = parent.revision + 1;
        parent.nextAction = task.summary || "Address the review findings and resubmit for review.";
        parent.revision += 1;
        parent.updatedAt = new Date().toISOString();
        await writeJson(parentPath, parent);
      }
      task.status = task.reviewAttempts.length >= task.maxReviewRounds ? "blocked" : "waiting_on_implementation";
      if (task.status === "blocked" && parent) {
        parent.status = "blocked";
        parent.outcomeAt = task.updatedAt;
        parent.dispatchBlocked = false;
        parent.nextAction = "Review round budget exhausted; coordinator input is required.";
        parent.revision += 1;
        parent.updatedAt = new Date().toISOString();
        await writeJson(parentPath, parent);
        await notifyTask(root, parent, "task_updated");
      }
      task.reviewDecision = null;
      task.revision += 1;
      task.updatedAt = new Date().toISOString();
      await writeJson(taskPath, task);
    }
    if (previousTarget && reassigned && !nativeDispatch && task.targetAgentId && task.status === "pending" && !requiresTaskPreparation(task))
      await notifyTask(root, task, "task_ready");
    await notifyTask(root, task, task.needsInput ? "question" : "task_updated");
    if (activatedReview?.status === "pending") await notifyTask(root, activatedReview, "review_ready");
    if (workerMessageIds?.length) {
      if (!leaseHolder || task.execution?.runtime !== "cli" || task.execution.agentId !== input.agentId || requestedStatus === "in_progress")
        throw new Error("Worker message receipts require the current task runner");
      const delivered = matchingMessages(state.messages, { toAgentId: input.agentId, taskId, targetSessionId: null, messageIds: workerMessageIds });
      for (const message of delivered) markAcknowledged(message, input.agentId);
    }
    return { task, activatedReview, packet };
  });
}

async function appendMessage(root, input, id = newId("message")) {
  const project = projectId(input.project);
  const state = transaction.getStore().state;
  assertWorkNotDeleted(state, "taskIds", [input.taskId]);
  assertWorkNotDeleted(state, "packetIds", [input.packetId]);
  const fromAgentId = entityId(input.fromAgentId, "fromAgentId");
  const toAgentId = input.toAgentId ? entityId(input.toAgentId, "toAgentId") : null;
  const taskId = input.taskId ? entityId(input.taskId, "taskId") : null;
  const targetSessionId = input.targetSessionId === undefined ? null
    : validate(input.targetSessionId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, "targetSessionId");
  if (targetSessionId && !toAgentId) throw new Error("Session messages require a recipient");
  if (!MESSAGE_KINDS.includes(input.kind ?? "status")) throw new Error("Unsupported message kind");
  const message = {
    schemaVersion: 1,
    id,
    project,
    taskId,
    fromAgentId,
    toAgentId,
    ...(targetSessionId ? { targetSessionId } : {}),
    kind: input.kind ?? "status",
    body: requiredText(input.body, "body", 20000),
    status: "unread",
    createdAt: new Date().toISOString(),
    ackedAt: null,
    ackedBy: null,
    ackedByAgents: [],
  };
  if (input.event) {
    message.event = input.event;
    message.taskRevision = input.taskRevision;
    message.taskStatus = input.taskStatus;
    message.packetId = input.packetId ?? null;
  }
  await writeJson(entityPath(root, project, "messages", message.id), message);
  return message;
}

function readBeforeClaim(task) {
  return task.attempts === 0 && !task.execution && !task.run && !task.checkpoint && !task.dispatchBlocks && !task.resultHistory?.length
    ? "Read cli_link_get_task" : "Read cli_link_get_task and cli_link_get_handoff";
}

async function notifyTask(root, task, event) {
  const state = transaction.getStore()?.state;
  const target = state?.agents.find((agent) => agent.agentId === task.targetAgentId);
  const desktopReady = (event === "task_ready" || event === "review_ready")
    && target?.runtime === "desktop" && target.agentType === "codex"
    && task.replyToAgentId && task.replyToAgentId !== target.agentId
    && task.status === "pending" && task.attempts < task.maxAttempts && !requiresTaskPreparation(task);
  if (desktopReady) await appendDesktopTaskNotice(root, task);
  const recipients = new Set(event === "task_ready"
    ? (target?.runtime === "external" ? [task.targetAgentId] : [])
    : [task.replyToAgentId].filter(Boolean));
  if (event === "review_ready" && task.targetAgentId && !desktopReady) recipients.add(task.targetAgentId);
  const omitted = unconfirmedResultFields(task);
  for (const toAgentId of recipients) {
    const body = event === "task_ready"
      ? [`${task.title}: ${task.status}`, `${readBeforeClaim(task)} before claiming this task.`].join("\n\n")
      : [
        `${task.title}: ${task.status}`,
        !omitted.includes("summary") && task.summary?.slice(0, 6000),
        !omitted.includes("verification") && task.verification ? `Verification: ${task.verification.slice(0, 5000)}` : null,
        !omitted.includes("nextAction") && task.nextAction ? `Next action: ${task.nextAction}` : null,
      ].filter(Boolean).join("\n\n");
    await appendMessage(root, {
      project: task.project, taskId: task.id, fromAgentId: "bridge-coordinator", toAgentId,
      kind: event === "question" ? "question" : event === "task_ready" ? "status" : task.kind === "review" ? "review" : "status",
      body,
      event, taskRevision: task.revision, taskStatus: task.status, packetId: task.lastPacketId,
    });
  }
}

export async function sendMessage(root, input) {
  return withProjectLock(root, input.project, () => appendMessage(root, input));
}

// Only a durable native delivery to this exact replacement may move the
// existing lease. This is not a general-purpose resume or recovery override.
export async function bindDeliveredHandoff(root, bound, target) {
  return withProjectLock(root, bound.project, async () => {
    const file = entityPath(root, bound.project, "tasks", bound.claimId);
    const task = await readJson(file);
    if (!task || task.status !== "in_progress" || task.revision !== bound.claimRevision || task.attempts !== bound.claimAttempt
      || task.assignedAgentId !== bound.agentId || task.execution?.startedAt !== bound.claimStartedAt
      || task.run?.runId !== bound.runId || task.run.terminalId !== bound.terminalId
      || task.run.runnerPid !== bound.runnerPid || task.run.workerPid !== bound.workerPid) return false;
    const saved = await findTaskHandoff(root, task);
    const receipt = saved?.receipt;
    if (saved?.summary?.recordedDelivery !== "confirmed" || saved.summary.reason || receipt.proof !== "first_message"
      || receipt.promptKind !== "task_v1" || !["inProgress", "completed"].includes(receipt.firstTurnAtReadback)
      || receipt.sourceSessionId !== bound.sessionId || receipt.sourceTurnId !== bound.turnId
      || receipt.targetSessionId !== target.nativeSessionId || receipt.targetRunId !== target.runId
      || receipt.targetControlPid !== target.cliPid || receipt.targetControlId !== target.nativeControl?.id
      || target.id !== bound.terminalId || target.agentId !== bound.agentId || target.runId === bound.runId
      || !Number.isSafeInteger(target.runnerPid) || target.runnerPid < 1) return false;
    const at = new Date().toISOString();
    (task.nativeRunHistory ??= []).push({ ...task.run, resumedAt: at, handoffRequestId: receipt.requestId });
    task.run = { ...task.run, runId: target.runId, runnerPid: target.runnerPid, workerPid: target.cliPid,
      runnerRecordedAt: at, workerRecordedAt: at, workerRole: "model" };
    task.revision++;
    task.routingRevisions = 0;
    task.updatedAt = at;
    await writeJson(file, task);
    return true;
  }, { skipCommit: changed => !changed });
}

export async function notifyCodexHandoff(root, record, attempt) {
  const { project, agentId, id: terminalId } = record;
  const id = "message-" + createHash("sha256").update(JSON.stringify(["auto-handoff", terminalId, attempt.sessionId])).digest("hex");
  return withProjectLock(root, project, async state => {
    if (state.messages.some(row => row.id === id) || retiredWorkIds(state, "messageIds").has(id)) return "duplicate";
    const task = state.tasks.find(row => row.id === attempt.claimId && row.attempts === attempt.claimAttempt
      && row.execution?.agentId === agentId && row.execution.startedAt === attempt.claimStartedAt);
    const toAgentId = [task?.replyToAgentId, record.createdByAgentId].find(value =>
      typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(value) && value.toLowerCase() !== agentId.toLowerCase());
    if (!toAgentId) return "unaddressed";
    const outcome = ["confirmed", "queued", "blocked", "failed"].includes(attempt.outcome) ? attempt.outcome : "uncertain";
    const body = ["Codex auto-handoff: " + outcome + ".", "terminalId=" + terminalId,
      attempt.started ? "New session started." : "New session not confirmed.",
      attempt.review ? "Review required. No automatic retry; do not resend." : "Native delivery confirmed. Do not resend."].join(" ");
    await appendMessage(root, { project, fromAgentId: agentId, toAgentId, taskId: task?.id, kind: "status", body }, id);
    return "sent";
  }, { skipCommit: result => result !== "sent" });
}

// The message ID is the durable receipt. Resolve routing and append in the
// same transaction as sendMessage: concurrent hosts, restarts, ACKs and even
// work deletion cannot resend the same stop. No terminal generation changes.
export async function notifyCodexLimit(root, record, end, metrics, isCurrent) {
  const { project, agentId, id: terminalId, runId, nativeSessionId } = record;
  const key = createHash("sha256").update(JSON.stringify([terminalId, runId, nativeSessionId, end.id, end.limit.ruleId])).digest("hex");
  const id = "message-" + key;
  return withProjectLock(root, project, async state => {
    if (state.messages.some(row => row.id === id) || retiredWorkIds(state, "messageIds").has(id)) return "duplicate";
    const claims = state.tasks.filter(task => task.status === "in_progress" && matchesTerminalTaskAttempt(task,
      { agentId, agentType: "codex", terminalId, runId }));
    if (claims.length > 1) return "ambiguous";
    const [claim] = claims;
    const launch = record.launchTaskId && state.tasks.find(task => task.id === record.launchTaskId && task.targetAgentId === agentId);
    const toAgentId = [claim?.replyToAgentId, record.createdByAgentId, launch?.replyToAgentId].find(value =>
      typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(value) && value.toLowerCase() !== agentId.toLowerCase());
    if (!toAgentId) return "unaddressed";
    if (!await isCurrent()) return "changed";
    // Never interpolate a provider error, transcript or diagnostic field.
    const category = end.limit.category;
    const reason = category === "compaction_unsupported" ? "Context compaction is unsupported."
      : category === "context_limit" ? "Context window exhausted." : "Session turn/call limit reached.";
    const title = redact(record.title ?? "Codex CLI").replace(/\b(?:[a-z]+:\/\/|www\.)\S+/gi, "[link]")
      .replace(/\b(?:token|authorization)\s*[:=]\s*\S+/gi, "[redacted]").replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 160);
    const body = ["Codex stopped: " + category + ". " + reason, title + " (terminalId=" + terminalId + ")",
      "project=" + project, claim && "taskId=" + claim.id, "runId=" + runId, "nativeSessionId=" + nativeSessionId,
      metrics.sessionId === nativeSessionId && metrics.turnsConfidence && "completedTurns=" + metrics.turns,
      metrics.lastInputTokens != null && "lastInputTokens=" + metrics.lastInputTokens,
      "Open a fresh continuation window or trigger handoff; safe close is ready."].filter(Boolean).join("\n");
    await appendMessage(root, { project, fromAgentId: agentId, toAgentId, taskId: claim?.id, kind: "status", body }, id);
    return "sent";
  }, { skipCommit: result => result !== "sent" });
}

// Both existing and newly connected Desktop chats consume the same addressed
// notice. The caller already holds the workflow lock. Enqueuing never claims.
function appendDesktopTaskNotice(root, task) {
  return appendMessage(root, { project: task.project, taskId: task.id,
    fromAgentId: task.replyToAgentId, toAgentId: task.targetAgentId,
    kind: "handoff", event: "desktop_task_ready", taskRevision: task.revision, taskStatus: task.status,
    body: `Task ${task.id} is ready for this chat (agentId=${task.targetAgentId}). ${readBeforeClaim(task)}, then claim its current revision and carry out the goal. Report once through cli_link_update_task.` });
}

// A newly bound Desktop joins through the same task queue and result path.
// Validate reservation and enqueue once in the existing workflow transaction.
export async function queueDesktopTask(root, input) {
  const project = projectId(input.project), taskId = entityId(input.taskId, 'taskId'), agentId = entityId(input.agentId, 'agentId');
  return withProjectLock(root, project, async state => {
    const task = await getTask(root, project, taskId);
    const agent = state.agents.find(value => value.agentId === agentId);
    if (agent?.runtime !== 'desktop' || agent.agentType !== 'codex') throw new Error('Desktop agent required');
    if (task.targetAgentId !== agentId) throw new Error('Task is reserved for another agent');
    const existing = state.messages.find(message => message.event === 'desktop_task_ready'
      && message.taskId === taskId && message.toAgentId === agentId && !(message.taskRevision < task.readyRevision));
    if (existing) return structuredClone(existing);
    if (task.status !== 'pending' || requiresTaskPreparation(task) || task.attempts >= task.maxAttempts
      || task.revision !== input.expectedRevision || !task.replyToAgentId || task.replyToAgentId === agentId)
      throw new Error('Task is not ready for Desktop dispatch');
    agent.status = 'available'; agent.cooldownUntil = null; agent.lastSeenAt = new Date().toISOString(); agent.revision++;
    return appendDesktopTaskNotice(root, task);
  });
}

// Recovery follows the current task controller. Linked Desktop history is context,
// not a subscription list; a taskless window uses only its selected source.
// Dedupe under the same transaction as mail; recovery status itself stays on the panel terminal.
export async function notifySessionRecovery(root, record) {
  return withProjectLock(root, record.project, async state => {
    const recovery = record.sessionRecovery;
    if (!recovery?.requestId) return [];
    const taskId = recovery.claim?.id ?? record.launchTaskId;
    const task = taskId ? state.tasks.find(item => item.id === taskId) : null;
    const recipient = task ? task.replyToAgentId : record.desktopSource ? `codex-desktop-${record.desktopSource.threadId}` : null;
    const recipients = recipient ? [recipient] : [];
    const messages = [];
    for (const toAgentId of recipients) {
      if (!state.agents.some(agent => agent.agentId === toAgentId && agent.runtime === "desktop")
        || state.messages.some(message => message.sessionRecoveryId === recovery.requestId
          && message.sessionRecoveryState === recovery.state && message.toAgentId === toAgentId)) continue;
      const message = await appendMessage(root, { project: record.project, ...(task ? { taskId: task.id } : {}),
        fromAgentId: "bridge-recovery", toAgentId, kind: "status", event: "session_recovery",
        body: `CLI Link session recovery: ${recovery.state}. Terminal ${record.id}; original session ${recovery.fromSessionId}; new session ${recovery.toSessionId ?? "not yet confirmed"}. `
          + `Reason: ${recovery.reason === "explicit_reopen" ? "explicit fresh-session reopen" : "resource or encrypted-context failure"}. ${recovery.code ? `Status: ${recovery.code}. ` : ""}`
          + "The original history, workspace, task progress/checkpoint, attempt and Desktop bindings are retained. Read the terminal's sessionRecovery and current task/handoff; do not dispatch duplicate work." });
      message.sessionRecoveryId = recovery.requestId;
      message.sessionRecoveryState = recovery.state;
      message.recoveryTerminalId = record.id;
      if (task) {
        message.taskRevision = task.revision;
        message.taskAttempt = recovery.claim?.attempts ?? task.attempts;
        message.attemptGeneration = task.attemptGeneration ?? 0;
      }
      await writeJson(entityPath(root, record.project, "messages", message.id), message);
      messages.push(message.id);
    }
    return messages;
  });
}

const WINDOW_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WINDOW_UUID_TOKEN = /(?<![0-9a-f])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f])/gi;

export function extractWindowUuid(agentId) {
  if (typeof agentId !== "string") return null;
  const matches = new Set();
  for (const match of agentId.matchAll(WINDOW_UUID_TOKEN)) matches.add(match[1].toLowerCase());
  return matches.size === 1 ? [...matches][0] : null;
}

// Same-window multi-identity routing: a Codex Desktop thread or Antigravity App
// chat may have both a custom agentId (e.g. cli-link-controller-<uuid>) and a
// canonical auto-bound agentId (codex-desktop-<uuid> / agy-app-<uuid>). Only
// identities sharing the exact same single window UUID, agentType and runtime
// alias into one inbox; distinct threads and CLI workers stay strictly isolated.
export function sameWindowAgentIds(agents, agentId, { windowId = null, agentType = null, runtime = null, excludeAgentIds = null } = {}) {
  const ids = new Set(agentId ? [agentId] : []);
  const self = agentId ? (agents ?? []).find(item => item?.agentId === agentId) : null;
  const type = agentType ?? self?.agentType ?? null;
  const rt = runtime ?? self?.runtime ?? null;
  if (!(type === "codex" && rt === "desktop") && !(type === "antigravity" && rt === "external")) return [...ids];
  const uuid = (typeof windowId === "string" ? windowId.toLowerCase() : null) ?? extractWindowUuid(agentId);
  if (!uuid || !WINDOW_UUID.test(uuid)) return [...ids];
  const excluded = excludeAgentIds ? new Set(excludeAgentIds) : null;
  for (const agent of agents ?? []) {
    if (!agent || agent.agentId === agentId || excluded?.has(agent.agentId)) continue;
    if (agent.agentType === type && agent.runtime === rt && extractWindowUuid(agent.agentId) === uuid) ids.add(agent.agentId);
  }
  const canonical = type === "codex" ? `codex-desktop-${uuid}` : `agy-app-${uuid}`;
  if (canonical !== agentId && !excluded?.has(canonical)) {
    const existing = (agents ?? []).find(item => item?.agentId === canonical);
    if (!existing || existing.agentType === type && existing.runtime === rt) ids.add(canonical);
  }
  return [...ids];
}

export async function readInbox(root, input) {
  const state = await readWorkflowSnapshot(root, input.project, { committedOnly: true });
  const aliases = input.toAgentId && !input.toAgentIds ? sameWindowAgentIds(state.agents, input.toAgentId) : null;
  const query = aliases && aliases.length > 1 ? { ...input, toAgentIds: aliases } : input;
  const messages = structuredClone(selectWorkflowMessages(state, query));
  // A manual inbox can be empty because the latest handoff was already ACKed.
  // Use the same snapshot and recipient/session scope. Never replay its body as work.
  if (messages.length || !input.toAgentId || input.includeAcked || input.messageIds || input.taskId || input.afterCreatedAt)
    return { messages };
  let latest;
  for (const row of matchingMessages(state.messages, { ...query, includeAcked: true, includeBroadcast: false })) {
    if (row.status === "acked" && (!latest || row.createdAt >= latest.createdAt)) latest = row;
  }
  if (!latest) return { messages };
  const { id, createdAt, ackedAt } = latest;
  return { messages, latestAcked: { id, createdAt, ackedAt } };
}

export async function readMessages(root, input) {
  return (await readInbox(root, input)).messages;
}

function messageWaitResult(state, filter) {
  const { taskId, toAgentId } = filter;
  const automaticAfter = automaticDeliveryAfter(Date.now());
  const aliases = toAgentId ? sameWindowAgentIds(state.agents, toAgentId) : null;
  const messages = selectWorkflowMessages(state, { ...filter, ...(aliases && aliases.length > 1 ? { toAgentIds: aliases } : {}), excludeStaleReplyNotices: true, automaticAfter });
  const task = taskId ? state.tasks.find(item => item.id === taskId) : null;
  if (taskId && retiredWorkIds(state, "taskIds").has(taskId))
    return { status: "task_deleted", messages: [], task: { id: taskId, status: "deleted" } };
  if (taskId && !task) throw new Error("Task does not exist");
  const current = task ? {
    id: task.id, status: task.status, revision: task.revision, needsInput: task.needsInput ?? false,
    assignedAgentId: task.assignedAgentId, targetAgentId: task.targetAgentId,
    reviewTaskId: task.reviewTaskId, lastPacketId: task.lastPacketId, nextAction: task.nextAction,
  } : null;
  if (messages.length) return { status: "messages", messages, task: current };
  if (task && ["completed", "blocked", "cancelled"].includes(task.status)) return { status: "task_terminal", messages: [], task: current };
  if (task?.status === "pending" && task.targetAgentId === toAgentId && recentDispatch(task, automaticAfter)
    && !requiresTaskPreparation(task)) return { status: "task_ready", messages: [], task: current };
  return { status: "timeout", messages: [], task: current };
}

export async function waitForMessage(root, input, { signal } = {}) {
  const project = projectId(input.project);
  const toAgentId = entityId(input.toAgentId, "toAgentId");
  const taskId = input.taskId ? entityId(input.taskId, "taskId") : null;
  const timeoutMs = input.timeoutMs ?? 30000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 45000) throw new Error("timeoutMs must be between 0 and 45000");
  const deadline = Date.now() + timeoutMs;
  const filter = { toAgentId, taskId, limit: input.limit, includeBroadcast: false, targetSessionId: input.targetSessionId };
  const checkVersion = timeoutMs > 0 && !transaction.getStore();
  let emptyVersion, result, observedClaim, checkAgainAt;
  while (true) {
    signal?.throwIfAborted();
    const version = checkVersion ? await workflowFileVersion(root, project) : null;
    if (!version || version !== emptyVersion) {
      const state = await readWorkflowSnapshot(root, project);
      result = messageWaitResult(state, filter);
      if (result.status !== "timeout") return result;
      observedClaim = result.task?.status === "in_progress" && state.tasks.find(task => task.id === taskId && task.run
        && (task.assignedAgentId === toAgentId || task.replyToAgentId === toAgentId));
      checkAgainAt = 0;
      // A replacement during the read must never label an old empty result with the new version.
      emptyVersion = version && version === await workflowFileVersion(root, project) ? version : null;
    }
    if (observedClaim && Date.now() >= checkAgainAt) {
      if ((await observeTaskExecutions(root, [observedClaim]))[0].state === "interrupted")
        return { ...result, status: "task_interrupted", task: { ...result.task, executionState: "interrupted" } };
      checkAgainAt = Math.min(deadline, Date.now() + 5000);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return result;
    await delay(Math.min(250, remaining), undefined, { signal });
  }
}

function markAcknowledged(message, agentId) {
  const previous = message.ackedByAgents ?? (message.ackedBy ? [message.ackedBy] : []);
  message.status = message.toAgentId ? "acked" : "unread";
  message.ackedAt = new Date().toISOString();
  message.ackedBy = agentId;
  message.ackedByAgents = [...new Set([...previous, agentId])];
}

export async function acknowledgeMessage(root, input) {
  const project = projectId(input.project);
  const messageId = entityId(input.messageId, "messageId");
  const agentId = entityId(input.agentId, "agentId");
  let duplicate = false;
  return withProjectLock(root, project, async (state) => {
    const filePath = entityPath(root, project, "messages", messageId);
    const message = await readJson(filePath);
    if (!message) throw new Error(`Message ${messageId} does not exist`);
    const aliases = new Set(sameWindowAgentIds(state?.agents, agentId));
    if (message.toAgentId && !aliases.has(message.toAgentId)) throw new Error("Only the addressed agent can acknowledge this message");
    if (!messageMatchesSession(message, input.targetSessionId))
      throw new Error("Only the addressed native session can acknowledge this message");
    duplicate = acknowledgedBy(message, agentId);
    if (duplicate) return message;
    markAcknowledged(message, agentId);
    await writeJson(filePath, message);
    return message;
  }, { skipCommit: () => duplicate });
}

export async function getNextWork(root, input, deps = {}) {
  const project = projectId(input.project);
  const agentId = input.agentId ? entityId(input.agentId, "agentId") : null;
  // Tasks, unread mail and recommendations describe one committed view. Loading
  // the same history again for each role only adds parsing and can mix revisions.
  const state = await (deps.readWorkflowSnapshot ?? readWorkflowSnapshot)(root, project);
  const tasks = selectTasks(state.tasks), agents = selectAgents(state.agents);
  const automaticAfter = automaticDeliveryAfter((deps.now ?? Date.now)());
  const claimed = tasks.filter(task => task.status === "in_progress");
  const observations = await observeTaskExecutions(root, claimed, deps);
  const interrupted = new Set(claimed.filter((task, index) => observations[index].state === "interrupted"));
  const busy = new Set(claimed.filter(task => !interrupted.has(task)).map(task => task.workflowId));
  const available = tasks.filter(task => task.status === "pending" && recentDispatch(task, automaticAfter) && !busy.has(task.workflowId) && (!agentId || !task.targetAgentId || task.targetAgentId === agentId)
    || agentId && task.assignedAgentId === agentId && ["in_progress", "awaiting_review"].includes(task.status) && !interrupted.has(task));
  const recommendations = {};
  for (const role of ["implementer", "reviewer", "coordinator"]) {
    recommendations[role] = recommendFromAgents(agents, { project, role });
  }
  return structuredClone({
    tasks: available.filter(task => !requiresTaskPreparation(task)).slice(0, 20),
    interruptedTasks: [...interrupted].slice(0, 20).map(task => ({ id: task.id, revision: task.revision,
      assignedAgentId: task.assignedAgentId, attempts: task.attempts, maxAttempts: task.maxAttempts })),
    preparationRequiredTasks: available.filter(requiresTaskPreparation).slice(0, 20).map(task => ({ id: task.id, revision: task.revision,
      nextAction: "Call cli_link_prepare_task before dispatching or claiming this review; use the returned workspace and revision." })),
    messages: agentId ? (() => {
      const aliases = sameWindowAgentIds(state.agents, agentId);
      return selectWorkflowMessages(state, { toAgentId: agentId, ...(aliases.length > 1 ? { toAgentIds: aliases } : {}), limit: 50, targetSessionId: input.targetSessionId, automaticAfter });
    })() : [],
    recommendations,
    strategy: "Use the healthiest available agent; prefer a different agent type for review. Degraded agents may continue existing work but should not receive new high-risk work.",
  });
}
