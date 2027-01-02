import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { AGENT_REFRESH_INTERVAL_MS, DESKTOP_OBSERVATION_TTL_MS, backgroundHeartbeatInterval, desktopHeartbeatFilter,
  heartbeatAgent, listAgents, automaticDeliveryAfter, messageReadHint, sameWindowAgentIds, extractWindowUuid,
  readWorkflowSnapshot, readWorkflowProjection, selectTasks, selectWorkflowMessages, withProjectLock } from "./workflow.mjs";
import { connectCodexApp, createCodexAppRound, desktopError, discoverCodexAppContext, discoverCodexAppPipes } from "./codex-app-client.mjs";
import { desktopGoalControlAvailable, findInstalledDesktopGoalControl, openDesktopGoalClient } from "./desktop-goal.mjs";
import { normalizeRetryableErrors } from "./recovery-errors.mjs";
import { readReplayCompatibilityRoute } from "./desktop-diagnostics.mjs";
import { readDesktopThreadLifecycle } from "./recovery-catalog.mjs";
import { inspectDesktopDelivery, inspectDesktopTurnReply } from "./desktop-context.mjs";
import { readRecoveryPolicy, effectiveRecoverySettings, applyRecoverySettings, recoveryRetryAt } from "./recovery-policy.mjs";
import { desktopRecoveryRuleAllowed } from "./recovery-rules.mjs";
import { recoveryChannel, createRecoveryChannelReader } from "./recovery-channel.mjs";
import { createObservedCatalogReader } from "./codex-routes.mjs";
import { recordGuardIncident } from "./guard-incidents.mjs";
import { launchCodexDesktop } from "./desktop-launch.mjs";
import { retiredWorkIds } from "./work-delete-plan.mjs";
import { codexRelayReview, readCodexRelayHandoff } from "./codex-relay-observer.mjs";

const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const now = () => new Date().toISOString();
const outcome = task => ["completed", "awaiting_review", "blocked"].includes(task.status) ? task.status : null;
// Preserve legacy receipts; only an explicit future budget reset adds a generation. A coordinator
// block before any claim spends no attempt, so each one adds its own count.
const keyOf = task => `${task.id}:${task.attempts}:${outcome(task)}${task.attemptGeneration ? `:generation-${task.attemptGeneration}` : ""}`
  + (outcome(task) === "blocked" && task.dispatchBlocks ? `:dispatch-${task.dispatchBlocks}` : "");
// A task the coordinator blocked before any executor claimed it (e.g. a visible window that never
// started) still belongs to its controller; work the destination executes or blocks itself does not.
const ownResult = (task, binding, recipients = new Set([binding.agentId])) => {
  if (!recipients.has(task.replyToAgentId) || !outcome(task)) return false;
  const executor = task.assignedAgentId || task.targetAgentId || null;
  return executor ? !recipients.has(executor) : task.status === "blocked" && task.dispatchBlocked === true;
};

async function listOtherBoundDesktopAgents(root, project, currentAgentId) {
  const directory = path.join(root, ".runtime", "desktop-wake", project);
  const entries = await readdir(directory).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const others = new Set();
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const agentId = name.slice(0, -5);
    if (ID.test(agentId) && agentId !== currentAgentId) others.add(agentId);
  }
  return others;
}

function desktopRecipientIds(snapshot, binding, otherBoundAgentIds = new Set()) {
  return new Set(sameWindowAgentIds(snapshot?.agents, binding.agentId, {
    windowId: binding.threadId,
    agentType: "codex",
    runtime: "desktop",
    excludeAgentIds: otherBoundAgentIds,
  }));
}

const messageKey = message => `message:${message.id}`;
const directMessageInput = (binding, recipients = new Set([binding.agentId])) => ({ project: binding.project, toAgentId: binding.agentId,
  ...(recipients.size > 1 ? { toAgentIds: [...recipients] } : {}), includeBroadcast: false,
  excludeStaleTaskReplies: true, coalesceTaskResults: true, prioritizeRecentQuestions: true,
  excludeFromAgentIds: [...recipients, "bridge-coordinator", "bridge-recovery"],
  excludeMessageIds: Object.keys(binding.deliveries).filter(key => key.startsWith("message:")).map(key => key.slice(8)) });
async function beginMessageWake(root, binding, { skipUnread = false, otherBoundAgentIds = new Set() } = {}) {
  // Normal enabling preserves recent unread mail (<24h) so newly sent messages
  // are never silently swallowed. Only explicit skipUnread or rearming after a
  // rapid-message loop pause marks pre-existing unread items historical.
  const markHistorical = skipUnread || Boolean(binding.messageWakeHold);
  const history = markHistorical ? await readWorkflowProjection(root, binding.project, state => {
    const recipients = desktopRecipientIds(state, binding, otherBoundAgentIds);
    const excluded = new Set(directMessageInput(binding, recipients).excludeFromAgentIds);
    const keys = binding.enabled ? [] : state.tasks.filter(task => ownResult(task, binding, recipients)).map(keyOf);
    for (const message of state.messages) {
      if (!recipients.has(message?.toAgentId) || message.status === "acked") continue;
      if (isRecoveryNotice(message)) keys.push(noticeKey(message));
      else if (!excluded.has(message.fromAgentId)) keys.push(messageKey(message));
    }
    return keys;
  }, { metadataOnly: true, readOnlySelection: true }) : [];
  for (const key of history) binding.deliveries[key] ??= { state: "historical" };
  binding.messageWakeVersion = 1;
  binding.messageWakeGeneration = (binding.messageWakeGeneration ?? 0) + 1;
  delete binding.messageWakeHold;
}
function pauseForLifecycle(binding, state) {
  const at = now(), code = `desktop_${state}`;
  binding.enabled = false;
  Object.assign(binding.recovery ??= {}, { enabled: false, state: "disabled", code, nextAttemptAt: null, checkedAt: at });
  binding.lifecycle = { state, at };
  binding.revision++;
  binding.updatedAt = at;
  binding.observation = { state: "paused", code, pendingCount: 0, checkedAt: at };
}

export async function reconcileDesktopLifecycle(root, input, deps = {}) {
  const file = bindingFile(root, input.project, input.agentId);
  let release;
  try { release = await acquireDirectoryLock(file + ".lock", { waitMs: 0 }); }
  catch (error) { if (error.code === "LOCK_BUSY") return; throw error; }
  try {
    const binding = await load(file);
    if (!binding || deps.signal?.aborted) return;
    const desktopHome = contextHome(binding.context) ?? binding.context?.goalControl?.homeDirectory;
    const lifecycle = await (deps.readDesktopLifecycle ?? readDesktopThreadLifecycle)(binding.threadId, { desktopHome });
    if (deps.signal?.aborted) return;
    if (["archived", "deleted"].includes(lifecycle.state)
      && (binding.enabled || binding.recovery?.enabled || binding.lifecycle?.state !== lifecycle.state)) {
      pauseForLifecycle(binding, lifecycle.state);
      await save(file, binding);
    } else if (lifecycle.state === "present" && binding.lifecycle) {
      // Restoring history never restores either automatic-send preference.
      delete binding.lifecycle;
      binding.recovery.code = null;
      binding.observation = { state: "paused", pendingCount: 0 };
      binding.revision++;
      binding.updatedAt = now();
      await save(file, binding);
    }
    return { binding: view(binding), lifecycle, desktopHome: desktopHome ?? null };
  } finally { await release(); }
}

// Listing or polling unchanged chats needs no writer lock. If native history requires a
// change, the original reconciler reloads both binding and lifecycle under lock.
// Controls continue to use that reconciler directly.
export async function readDesktopLifecycleForDisplay(root, input, deps = {}) {
  const binding = await load(bindingFile(root, input.project, input.agentId));
  if (!binding || deps.signal?.aborted) return;
  const desktopHome = contextHome(binding.context) ?? binding.context?.goalControl?.homeDirectory;
  const lifecycle = await (deps.readDesktopLifecycle ?? readDesktopThreadLifecycle)(binding.threadId, { desktopHome });
  if (deps.signal?.aborted) return;
  if (["archived", "deleted"].includes(lifecycle.state)
    && (binding.enabled || binding.recovery?.enabled || binding.lifecycle?.state !== lifecycle.state)
    || lifecycle.state === "present" && binding.lifecycle) return reconcileDesktopLifecycle(root, input, deps);
  return { binding: view(binding), lifecycle, desktopHome: desktopHome ?? null };
}

function bindingFile(root, project, agentId) {
  if (!PROJECT.test(project ?? "") || !ID.test(agentId ?? "")) throw desktopError("invalid_desktop_wake_request");
  return path.join(root, ".runtime", "desktop-wake", project, `${agentId}.json`);
}
async function load(file) {
  const text = await readFile(file, "utf8").catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!text) return null;
  const value = JSON.parse(text);
  if (value.schemaVersion !== 1) throw desktopError("desktop_wake_unavailable");
  return value;
}
const save = (file, value) => atomicWrite(file, JSON.stringify(value) + "\n", { mode: 0o600 });

// Only connection refresh and observation metadata may change without the
// shared target lock. Include every receipt, hold, budget and revision field.
function recoveryActionState(binding) {
  const { context, agentHeartbeatCheckedAt, recovery, ...state } = binding;
  const { checkedAt, lastFailure, ...protectedRecovery } = recovery;
  return JSON.stringify({ ...state, recovery: protectedRecovery });
}

const runtimePathKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function contextHome(context) {
  if (typeof context?.serverPath !== "string" || !path.isAbsolute(context.serverPath) || path.basename(context.serverPath) !== "server.mjs") return null;
  const cache = path.dirname(path.dirname(context.serverPath)), home = path.resolve(cache, "../../../..");
  return runtimePathKey(cache) === runtimePathKey(path.join(home, "plugins/cache/openai-bundled/codex-app-tools")) ? home : null;
}

// A shortcut-launched panel lacks the Desktop command environment. Reuse only
// runtime paths from an existing binding of the same Desktop profile; never
// copy another conversation's identity, pipe, settings, or recovery receipts.
export async function resolveDesktopGoalContext(root, context, deps = {}) {
  if (await desktopGoalControlAvailable(context?.goalControl)) return context;
  const home = contextHome(context);
  if (!home) return context;
  // Prefer the current installed runtime before consulting other chats: their
  // retained runtime paths can disagree after a Desktop update.
  const installed = await findInstalledDesktopGoalControl(home, context?.goalControl, deps);
  if (installed) return { ...context, goalControl: installed };
  const directory = path.join(root, ".runtime/desktop-wake");
  const projects = await readdir(directory, { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const candidates = new Map();
  for (const project of projects.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
    const files = await readdir(path.join(directory, project.name));
    for (const name of files.filter(name => name.endsWith(".json") && ID.test(name.slice(0, -5)))) {
      const binding = await load(path.join(directory, project.name, name)), control = binding?.context?.goalControl;
      const savedHome = contextHome(binding?.context);
      if (binding?.project !== project.name || binding?.agentId !== name.slice(0, -5)
        || !savedHome || runtimePathKey(savedHome) !== runtimePathKey(home)
        || !await desktopGoalControlAvailable(control) || runtimePathKey(control.homeDirectory) !== runtimePathKey(home)) continue;
      candidates.set(runtimePathKey(control.executablePath), { executablePath: control.executablePath, homeDirectory: home });
      if (candidates.size > 1) return context;
    }
  }
  if (candidates.size === 1) return { ...context, goalControl: candidates.values().next().value };
  return context;
}
// Read under the workflow lock. All new sends reserve there first; taking a
// binding lock here would invert deliverDesktopResults' lock order.
export async function workDeletionWakeBlockers(root, project, taskIds) {
  const directory = path.dirname(bindingFile(root, project, "guard"));
  const files = await readdir(directory).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const blocked = new Set();
  for (const file of files.filter(name => name.endsWith(".json") && ID.test(name.slice(0, -5)))) {
    const binding = await load(path.join(directory, file));
    if (!binding || binding.project !== project) throw desktopError("desktop_wake_unavailable");
    for (const [key, delivery] of Object.entries(binding.deliveries ?? {})) {
      const taskId = delivery.taskId ?? (/^(?:message|notice):/.test(key) ? null : key.split(":")[0]);
      if (taskIds.has(taskId) && ["sending", "uncertain"].includes(delivery.state)) blocked.add(taskId);
    }
  }
  return [...blocked].map(id => ({ kind: "task", id, code: "work_delivery_unconfirmed" }));
}
// Missing fields on historical bindings retain the old choice; new bindings
// explicitly save the current Goal default when they are created.
const pendingPolicyEvents = (binding, thread) => (thread.policyEvents ?? [thread.latestTurn])
  .filter(turn => turn?.policyCode && !binding.policyIncidentKeys?.includes(`${turn.id}:${turn.policyCode}`));
async function capturePolicyEvents(root, binding, thread, deps) {
  const events = pendingPolicyEvents(binding, thread);
  if (!events.length) return;
  const channel = await recoveryChannel(root, { desktopHome: contextHome(binding.context)
    ?? binding.context?.goalControl?.homeDirectory ?? null }, deps).catch(() => null);
  for (const turn of events) {
    const recorded = await recordGuardIncident(root, { client: "codex-desktop", windowId: binding.threadId,
      title: thread.title, sessionId: binding.threadId, turnId: turn.id,
      sourceId: `${binding.threadId}:${turn.id}:${turn.policyCode}`, at: turn.failureAt, code: turn.policyCode, reason: turn.policyReason,
      channel: thread.latestTurn?.id === turn.id ? channel : null, channelSource: "observed" }, deps);
    if (recorded !== null) binding.policyIncidentKeys = [...(binding.policyIncidentKeys ?? []), `${turn.id}:${turn.policyCode}`].slice(-30);
  }
}

const recoveryDefaults = { enabled: false, intervalSeconds: 1, maxMinutes: 0, resumeGoal: false, retryableErrors: [] };
const recoveryView = value => ({ ...recoveryDefaults, ...Object.fromEntries(
  ["enabled", "intervalSeconds", "maxMinutes", "resumeGoal", "settingsSource", "policyMemory", "retryableErrors", "errorRules", "state", "code", "attempts", "startedAt", "nextAttemptAt", "lastSentAt", "checkedAt", "lastFailure"]
    .filter(key => value?.[key] !== undefined).map(key => [key, value[key]])),
  state: value?.state ?? "disabled", attempts: value?.attempts ?? 0 });
const view = value => ({ project: value.project, agentId: value.agentId, threadId: value.threadId,
  threadTitle: value.threadTitle, enabled: value.enabled, revision: value.revision,
  capabilities: { messageWake: true, archive: true },
  archived: value.lifecycle?.state === "archived",
  deleted: value.lifecycle?.state === "deleted",
  ...(value.archiveReceipt ? { archiveReceipt: Object.fromEntries(["requestId", "expectedRevision", "archived", "state"]
    .map(key => [key, value.archiveReceipt[key]])) } : {}),
  state: value.enabled ? value.observation?.state ?? "ready" : "paused",
  pendingCount: value.observation?.pendingCount ?? 0, lastSentAt: value.lastSentAt ?? null,
  code: value.observation?.code ?? null, recovery: recoveryView(value.recovery) });

function targetFile(root, threadId) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId ?? "")) throw desktopError("desktop_target_unavailable");
  return path.join(root, ".runtime", "desktop-wake", ".targets", `${threadId}.json`);
}
async function targetLock(root, binding) {
  const file = targetFile(root, binding.threadId);
  try { return await acquireDirectoryLock(file + ".lock", { waitMs: 0 }); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await mkdir(path.dirname(file), { recursive: true });
  return acquireDirectoryLock(file + ".lock", { waitMs: 0 });
}
async function recoveryOwner(root, binding) {
  const owner = await load(targetFile(root, binding.threadId));
  return owner ? load(bindingFile(root, owner.project, owner.agentId)) : null;
}
const missingReply = turn => turn?.status === "completed" && turn.failureKind === "output_text_delta_without_active_item";

function checkedReplyTurn(binding, thread, time, fresh = false) {
  const turn = thread.latestTurn, r = binding?.recovery;
  if (!r?.enabled || !Number.isFinite(r.replyWatchFrom) || turn?.status !== "completed" || !Number.isSafeInteger(turn.replyCheckAt)
    || (turn.replyCheckAt + 1) * 1000 <= r.replyWatchFrom || thread.id !== binding.threadId || thread.archived || thread.needsAttention
    || !["idle", "notLoaded", "systemError"].includes(thread.state)) return turn;
  const home = contextHome(binding.context) ?? binding.context?.goalControl?.homeDirectory;
  if (!home) return turn;
  let check = r.replyCheck;
  const sameTurn = check?.turnId === turn.id && check.completedAt === turn.replyCheckAt;
  // Give an index still catching up one later observation. Ordinary idle
  // polling reuses the result; every prospective send checks the index afresh.
  const indexMayHaveCaughtUp = sameTurn && !check.finalReplyRecorded && time - check.checkedAt >= OBSERVATION_SAVE_MS
    && (r.heldTurnId === turn.id || !check.failure && check.checkedAt < (turn.replyCheckAt + 1) * 1000 + OBSERVATION_SAVE_MS);
  if (fresh || !sameTurn || indexMayHaveCaughtUp) {
    const reply = inspectDesktopTurnReply(home, binding.threadId, turn.id, turn.replyCheckAt, sameTurn ? check.failure?.at : undefined);
    check = r.replyCheck = { turnId: turn.id, completedAt: turn.replyCheckAt, checkedAt: time,
      failure: reply?.at >= r.replyWatchFrom ? reply : null, ...(reply?.finalReplyRecorded ? { finalReplyRecorded: true } : {}) };
  }
  if (check.finalReplyRecorded) return { ...turn, finalReplyRecorded: true };
  return check.failure ? { ...turn, failureKind: "output_text_delta_without_active_item", category: "connection",
    emptyContinueAfter: check.failure.emptyContinueAfter } : turn;
}

function recoveryBlocksResult(owner, thread, time, fresh = false) {
  const recovery = owner?.recovery;
  if (!recovery) return false;
  // Deleting a custom phrase can change its classification to "other". Results
  // must still respect the failed turn instead of becoming an alternate retry.
  if (thread.needsAttention || ["failed", "interrupted"].includes(thread.latestTurn?.status)) return true;
  const turn = checkedReplyTurn(owner, thread, time, fresh);
  return Boolean(turn?.id && (recovery.lastAttempt?.turnId === turn.id || missingReply(turn)
    || recovery.heldCode === "desktop_continue_missing_reply" && recovery.heldTurnId === turn.id && !turn.finalReplyRecorded));
}
const replayFailure = turn => turn?.status === "failed" && ["azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated"].includes(turn.failureKind);
const recoverableTurn = (turn, replayReady = false) => missingReply(turn) || turn?.status === "failed"
  && (["rate_limit", "stream_disconnected", "custom_retry", "high_demand"].includes(turn.failureKind) || replayReady && replayFailure(turn));
const manualContinuationTurn = turn => Boolean(turn?.id) && ["failed", "interrupted", "completed"].includes(turn.status);
const recoveryTargetAvailable = (thread, manual = false) => ["active", "idle", "notLoaded"].includes(thread.state)
  || (thread.state === "systemError" && (missingReply(thread.latestTurn) || thread.latestTurn?.status === "failed"
    && (manual || ["rate_limit", "stream_disconnected", "custom_retry", "high_demand", "azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated", "quota_exhausted", "image_limit"].includes(thread.latestTurn.failureKind))));

// Stopping a Goal can leave the last failed turn visible instead of publishing
// an interrupted turn. A pause newer than that failure supersedes it. The
// native turn ends in whole seconds; an equal timestamp alone proves no order.
function pausedAfterFailure(goal, turn, lastFailure) {
  if (goal?.status !== "paused" || turn.status !== "failed" || !Number.isSafeInteger(goal.updatedAt)) return false;
  const failedAt = turn.completedAt ?? (lastFailure?.turnId === turn.id
    ? Math.floor(Date.parse(lastFailure.firstObservedAt) / 1000) : null);
  const pausedAt = goal.updatedAt >= 1e12 ? Math.floor(goal.updatedAt / 1000) : goal.updatedAt;
  return Number.isSafeInteger(failedAt) && pausedAt > failedAt;
}

function rememberConnection(binding, app) {
  if (!app.context) return;
  if (app.context.threadId !== binding.threadId) throw desktopError("desktop_target_mismatch");
  binding.context = { ...app.context };
}

const enqueueObservedHeartbeat = Symbol("enqueue observed desktop heartbeat");
const HEARTBEAT_SLOT_MS = 15_000;
const OBSERVATION_SAVE_MS = 30000;
const HEARTBEAT_GATHER_MS = 5_000;
const heartbeatKey = binding => binding.project + ":" + binding.agentId;

async function projectHeartbeatSchedule(root, project, bindings, time, slot) {
  if (bindings.length < 2) return;
  const file = bindings.filter(binding => binding.recovery?.enabled).length > 1
    ? await inspectDiscoveryFile(path.join(root, project, "workflow-state.json")).catch(() => null) : null;
  const large = file?.isFile() && backgroundHeartbeatInterval(file.size) > AGENT_REFRESH_INTERVAL_MS;
  const cutoff = time - time % (large ? OBSERVATION_SAVE_MS : HEARTBEAT_SLOT_MS);
  if (!large) return { cutoff, flushAt: 0 };
  if (slot.cutoff !== cutoff) Object.assign(slot, { cutoff, checked: new Set(slot.queued.keys()), deadlines: new Map() });
  const first = !slot.deadlines.has(project);
  if (first) slot.deadlines.set(project, Math.min(time + HEARTBEAT_GATHER_MS, cutoff + OBSERVATION_SAVE_MS));
  const flushAt = slot.deadlines.get(project);
  const skip = desktopHeartbeatFilter(root, project, discoverySignature(file), cutoff);
  const deferColdProbe = !skip && first && slot.intervalMs <= 1000 && time + slot.intervalMs < flushAt
    && bindings.some(binding => binding.enabled && binding.recovery?.state !== "running");
  return { cutoff, large, flushAt, checked: slot.checked, skip, deferColdProbe, intervalMs: slot.intervalMs };
}

function desktopHeartbeatDue(binding, thread, observedAt, schedule) {
  if (!thread || thread.archived || thread.id !== binding.threadId || binding.context?.threadId !== binding.threadId
    || !["active", "idle", "notLoaded"].includes(thread.state)) return false;
  if (schedule?.large) return !schedule.checked.has(heartbeatKey(binding)) && !schedule.skip?.(binding.agentId);
  const previous = Date.parse(binding.agentHeartbeatCheckedAt);
  if (!Number.isFinite(previous) || previous > observedAt) return true;
  return Math.min(schedule?.cutoff ?? observedAt, observedAt) - previous >= AGENT_REFRESH_INTERVAL_MS;
}

async function heartbeatObservedDesktop(root, binding, thread, observedAt, deps) {
  if (deps.signal?.aborted || !desktopHeartbeatDue(binding, thread, observedAt, deps.heartbeatSchedule)) return;
  if (deps.heartbeatSchedule?.large) {
    const age = (deps.now?.() ?? Date.now()) - observedAt;
    const nextTick = Math.min(deps.heartbeatSchedule.intervalMs, 1000);
    if (age < 0 || age + nextTick > DESKTOP_OBSERVATION_TTL_MS) return;
    deps.heartbeatSchedule.checked.add(heartbeatKey(binding));
  } else binding.agentHeartbeatCheckedAt = new Date(observedAt).toISOString();
  const input = { project: binding.project, agentId: binding.agentId };
  const options = { desktopObservedAt: observedAt, now: deps.now,
    slotStart: deps.heartbeatSchedule?.large ? deps.heartbeatSchedule.cutoff : undefined };
  // The monitor flushes optional heartbeats together on its existing ticks.
  // They must not hold a binding lock or delay recovery behind a busy workflow.
  // Direct/manual calls retain their completed-write behavior.
  if (deps[enqueueObservedHeartbeat]) deps[enqueueObservedHeartbeat](input, options, deps.heartbeatSchedule?.flushAt);
  else await heartbeatAgent(root, input, options).catch(() => {});
}

export async function configureDesktopRecovery(root, input, deps = {}) {
  const file = bindingFile(root, input.project, input.agentId);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)
    throw desktopError("invalid_desktop_recovery_request");
  if (input.resumeGoal !== undefined && typeof input.resumeGoal !== "boolean") throw desktopError("invalid_desktop_recovery_request");
  if (input.continueNow !== undefined && (typeof input.continueNow !== "boolean" || input.continueNow && !input.enabled))
    throw desktopError("invalid_desktop_recovery_request");
  for (const [key, min, max] of [["intervalSeconds", 1, 3600], ["maxMinutes", 0, 120]])
    if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key] < min || input[key] > max))
      throw desktopError("invalid_desktop_recovery_request");
  let retryableErrors;
  if (input.retryableErrors !== undefined) {
    try { retryableErrors = normalizeRetryableErrors(input.retryableErrors); }
    catch { throw desktopError("invalid_desktop_recovery_request"); }
  }
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  let app, releaseTarget, configured, expectedTurn;
  try {
    const current = await load(file);
    if (!current?.context) throw desktopError("desktop_connection_required");
    if (current.revision !== input.expectedRevision) throw desktopError("desktop_wake_revision_conflict");
    const agent = (await listAgents(root, input.project)).find(value => value.agentId === input.agentId);
    if (agent?.runtime !== "desktop" || agent.agentType !== "codex") throw desktopError("desktop_agent_required");
    releaseTarget = await targetLock(root, current);
    const owner = await load(targetFile(root, current.threadId));
    if (owner && (owner.project !== current.project || owner.agentId !== current.agentId))
      throw desktopError("desktop_recovery_already_bound");
    const enabled = input.enabled ?? current.recovery?.enabled ?? false;
    const proposed = applyRecoverySettings({ ...recoveryDefaults, ...current.recovery }, input, await readRecoveryPolicy(root));
    if (input.enabled === true) {
      // Someone is waiting on this call, so it does not wait out a failed background scan.
      app = await (deps.connectApp ?? connectCodexApp)(current.context, { scanBackoffMs: 0 });
      const thread = await app.readThread({ retryableErrors: retryableErrors ?? current.recovery?.retryableErrors });
      if (thread.archived || !recoveryTargetAvailable(thread, input.continueNow)) throw desktopError("desktop_target_unavailable");
      if (input.continueNow) expectedTurn = thread.state !== "active" && !thread.needsAttention && manualContinuationTurn(thread.latestTurn)
        ? { id: thread.latestTurn.id, status: thread.latestTurn.status, failureKind: thread.latestTurn.failureKind } : null;
      rememberConnection(current, app);
      const policy = effectiveRecoverySettings(proposed, await readRecoveryPolicy(root), await recoveryChannel(root,
        { desktopHome: contextHome(current.context) ?? current.context?.goalControl?.homeDirectory ?? null }, deps), proposed.policyMemory);
      proposed.policyMemory = policy.memory;
      if (policy.effective.resumeGoal)
        current.context = await resolveDesktopGoalContext(root, current.context, deps);
      current.threadTitle = thread.title ?? current.threadTitle;
      delete current.lifecycle;
      const attempt = current.recovery?.lastAttempt;
      // Explicitly rearming on a newer turn must not replay the old unknown
      // send or let its receipt disable every subsequent user turn again.
      if ((!current.recovery?.enabled || input.continueNow) && !thread.needsAttention
        && ["sending", "uncertain"].includes(attempt?.state) && attempt.turnId
        && thread.latestTurn?.id && thread.latestTurn.id !== attempt.turnId)
        attempt.rearmedOnTurnId = thread.latestTurn.id;
    }
    const recovery = proposed;
    if (enabled && !recovery.enabled) {
      recovery.replyWatchFrom = deps.now?.() ?? Date.now();
      delete recovery.replyCheck;
    }
    if (input.resumeGoal !== undefined) recovery.resumeGoal = input.resumeGoal;
    if (enabled && (!recovery.enabled || input.continueNow)) Object.assign(recovery, { attempts: 0, startedAt: null, nextAttemptAt: null, heldTurnId: null, goalHold: null, legacyHoldPending: false, replayAttempted: false });
    for (const key of ["intervalSeconds", "maxMinutes"]) if (input[key] !== undefined) recovery[key] = input[key];
    if (input.intervalSeconds !== undefined && recovery.startedAt && Number.isFinite(Date.parse(recovery.lastAttempt?.at)))
      recovery.nextAttemptAt = new Date(recoveryRetryAt(recovery, recovery.intervalSeconds)).toISOString();
    if (input.enabled !== undefined) Object.assign(recovery, { enabled, state: enabled ? "watching" : "disabled", code: null });
    current.recovery = recovery;
    current.revision++;
    current.updatedAt = now();
    // A task may appear in several projects, but it has one persistent retry owner.
    // All result senders consult this same owner, including after a circuit pause.
    await save(targetFile(root, current.threadId), { schemaVersion: 1, project: current.project, agentId: current.agentId });
    await save(file, current);
    configured = view(current);
  } finally { await app?.close().catch(() => {}); await releaseTarget?.(); await release(); }
  // Explicit panel action only. The normal enable switch never sends a prompt.
  // Bind the one-off continuation to both the saved revision and observed turn.
  return input.continueNow ? deliverDesktopRecovery(root, { project: input.project, agentId: input.agentId,
    manualRevision: configured.revision, expectedTurn }, deps) : configured;
}

// A retry belongs to a failed turn, not a timer tick. Persist the receipt before
// sending so a crash or lost response never authorizes a second message.
export async function deliverDesktopRecovery(root, input, deps = {}) {
  const manual = input.manualRevision !== undefined;
  if (manual && (!Number.isSafeInteger(input.manualRevision) || input.manualRevision < 1)) throw desktopError("invalid_desktop_recovery_request");
  const file = bindingFile(root, input.project, input.agentId);
  // The monitor may reuse its just-enumerated view for this pre-lock gate.
  // Every enabled path still loads the binding again under its real lock.
  const binding = deps.discoveredBinding ?? await load(file);
  if (!binding?.recovery?.enabled) return binding ? view(binding) : null;
  let release;
  try { release = await acquireDirectoryLock(file + ".lock", { waitMs: manual ? 1000 : 0 }); }
  catch (error) { if (!manual && error.code === "LOCK_BUSY") return view(binding); throw error; }
  try { return await recoverLockedBinding(root, input, deps, file); }
  finally { await release(); }
}

const recoveryWriteRequired = Symbol("recovery write required");
const attemptErrorCodes = new Set(["desktop_connection_unavailable", "desktop_request_rejected",
  "desktop_target_unavailable", "desktop_goal_unavailable", "LOCK_BUSY", "EPIPE", "ECONNRESET",
  "ETIMEDOUT", "ENOENT", "EACCES", "EPERM", "EIO", "ENOSPC"]);

function attemptFailure(error, phase, at) {
  // SDK transport codes are public constants; never retain messages, stacks,
  // request data or arbitrary provider codes in a receipt or the public view.
  const code = attemptErrorCodes.has(error?.code) ? error.code
    : error?.code === -32000 ? "connection_closed" : error?.code === -32001 ? "request_timeout"
      : error?.name === "AbortError" ? "aborted" : "unknown";
  return { phase, code, at };
}

// Retain the last failed turn's decision after a user resumes. Only compact
// metadata is kept; no prompts, error bodies, Goal objectives or connection data.
function rememberRecoveryFailure(recovery, thread, checked, settings, state, code, stamp) {
  const turn = thread?.latestTurn;
  if (turn?.status !== "failed" && !missingReply(turn)) return;
  const previous = recovery.lastFailure?.turnId === turn.id ? recovery.lastFailure : null;
  const observation = {
    threadState: thread.state ?? null, failureKind: turn.failureKind ?? null,
    ...(turn.failureKind === "policy_rejection" && Number.isFinite(Date.parse(turn.failureAt))
      ? { policyAtMs: Date.parse(turn.failureAt) } : {}),
    needsAttention: thread.needsAttention === true, archived: thread.archived ?? null,
    state, code, attempts: recovery.attempts ?? 0,
    nextAttemptAt: recovery.nextAttemptAt ?? null,
    settings: settings ? { intervalSeconds: settings.intervalSeconds, maxMinutes: settings.maxMinutes,
      resumeGoal: settings.resumeGoal } : previous?.observation.settings ?? null,
    goalStatus: recovery.goalHold?.goalStatus ?? null,
    sendState: recovery.lastAttempt?.turnId === turn.id ? recovery.lastAttempt.state : null,
    ...(recovery.lastAttempt?.turnId === turn.id && recovery.lastAttempt.failure
      ? { attemptFailure: { ...recovery.lastAttempt.failure } } : {}),
    recheck: checked ? { threadState: checked.state ?? null, turnId: checked.latestTurn?.id ?? null,
      turnStatus: checked.latestTurn?.status ?? null, needsAttention: checked.needsAttention === true,
      archived: checked.archived ?? null } : null,
  };
  if (previous && JSON.stringify(previous.observation) === JSON.stringify(observation)) return;
  recovery.lastFailure = { turnId: turn.id, firstObservedAt: previous?.firstObservedAt ?? stamp,
    updatedAt: stamp, observation };
}

async function recoverLockedBinding(root, input, deps, file, observationOnly = false) {
  const manual = input.manualRevision !== undefined;
  let releaseTarget, app, goalClient, targetError, savedView;
  let observedThread, observedAt, checkedThread, settings;
  try {
    const current = await load(file), r = current.recovery;
    if (manual && current.revision !== input.manualRevision) throw desktopError("desktop_wake_revision_conflict");
    if (!r?.enabled || deps.signal?.aborted) return view(current);
    savedView = view(current);
    const originalState = recoveryActionState(current);
    const ensureTargetLock = async () => {
      // A speculative observation cannot mutate durable state, resume a Goal or
      // send. Its caller must reacquire the binding lock and reread everything.
      if (observationOnly) throw recoveryWriteRequired;
      if (releaseTarget) return;
      try { releaseTarget = await targetLock(root, current); }
      catch (error) { targetError = error; throw error; }
    };
    // Manual actions retain their early lock. Automatic discovery can refresh
    // an unchanged observation using only the binding's own real lock.
    if (manual) await ensureTargetLock();
    const time = deps.now?.() ?? Date.now(), stamp = new Date(time).toISOString();
    const age = time - Date.parse(r.checkedAt);
    if (!manual && age < (deps.pollMs ?? 1000)) return view(current);
    const recent = !manual && (observationOnly || deps.heartbeatSchedule?.large) && age >= 0 && age < OBSERVATION_SAVE_MS;
    const originalContext = recent ? JSON.stringify(current.context) : null;
    // On upgrade a previously ended turn is historical, even if its client
    // error is still in the rolling log.
    r.replyWatchFrom ??= time;
    const heartbeat = () => observedThread && heartbeatObservedDesktop(root, current, observedThread, observedAt, deps);
    // Migrate known legacy holds before connection observations replace state/code.
    // The marker survives failed polls until a held or subsequent turn is identified.
    if (!r.heldTurnId && r.state === "waiting_for_user"
      && ["desktop_quota_exhausted", "desktop_other_failure", "desktop_interrupted"].includes(r.code))
      r.legacyHoldPending = true;
    const observe = async (state, code = null, pause = false) => {
      Object.assign(r, { state, code, checkedAt: stamp });
      rememberRecoveryFailure(r, observedThread, checkedThread, settings, state, code, stamp);
      if (pause) { r.enabled = false; r.nextAttemptAt = null; current.revision++; }
      const actionChanged = recoveryActionState(current) !== originalState;
      if (actionChanged) await ensureTargetLock();
      const unchanged = recent && !actionChanged && !releaseTarget && JSON.stringify(current.context) === originalContext
        && JSON.stringify(r.lastFailure) === JSON.stringify(savedView.recovery.lastFailure);
      if (observationOnly) {
        if (!unchanged || !deps.heartbeatSchedule?.deferColdProbe
          && desktopHeartbeatDue(current, observedThread, observedAt, deps.heartbeatSchedule)) throw recoveryWriteRequired;
        return view(current);
      }
      await heartbeat();
      if (unchanged) return savedView;
      await save(file, current);
      return { ...view(current), ...(manual ? { continuation: { state, code,
        sent: r.lastAttempt?.manualRevision === input.manualRevision && r.lastAttempt.state === "sent",
        goalResumed: r.lastAttempt?.manualRevision === input.manualRevision && r.lastAttempt.goalAction === "resumed" } } : {}) };
    };
    try {
      const readEffective = async () => {
        const input = { desktopHome: contextHome(current.context) ?? current.context?.goalControl?.homeDirectory ?? null };
        // Unchanged observations may share this tick's channel catalog. Any
        // persistence or action reacquires the lock and resolves the route afresh.
        const channel = observationOnly && deps.readObservationChannel
          ? await deps.readObservationChannel(input) : await recoveryChannel(root, input, deps);
        const policy = await (observationOnly && deps.readObservationPolicy ? deps.readObservationPolicy() : readRecoveryPolicy(root));
        const resolved = effectiveRecoverySettings(r, policy, channel, r.policyMemory);
        r.policyMemory = resolved.memory;
        return resolved.effective;
      };
      app = await (deps.connectApp ?? connectCodexApp)(current.context, { signal: deps.signal, ...(manual ? { scanBackoffMs: 0 } : {}) });
      settings = await readEffective();
      observedAt = deps.now?.() ?? Date.now();
      const readThread = async (options = {}, fresh = false) => {
        const thread = await app.readThread({ retryableErrors: r.retryableErrors, errorRules: settings.errorRules, ...options });
        if (manual) return thread;
        const latestTurn = checkedReplyTurn(current, thread, deps.now?.() ?? Date.now(), fresh);
        return latestTurn === thread.latestTurn ? thread : { ...thread, latestTurn };
      };
      // Discovery of a completed/held turn does not need the whole archive list.
      // Every possible send below still repeats a full default readThread.
      const thread = await readThread({ includePolicyEvents: true,
        ...(!manual ? { deferArchiveLookup: true } : {}) }), turn = thread.latestTurn;
      const replayRoute = () => (deps.readReplayRoute ?? readReplayCompatibilityRoute)(root,
        contextHome(current.context) ?? current.context.goalControl?.homeDirectory);
      const route = !manual && replayFailure(turn) ? await replayRoute() : null;
      const replayReady = route === "ready";
      const canRecover = value => recoverableTurn(value, replayReady);
      const eligibleTurn = value => manual ? manualContinuationTurn(value) && value.status === turn?.status && value.failureKind === turn?.failureKind
        : canRecover(value) && missingReply(value) === missingReply(turn);
      if (deps.signal?.aborted) return view(current);
      rememberConnection(current, app);
      observedThread = thread;
      if (thread.archived) { pauseForLifecycle(current, "archived"); return await observe("disabled", "desktop_archived"); }
      // A speculative read can veto, never authorize, a retry. Stop may be
      // transient even though the locked reread shows the same failed turn.
      if (observationOnly && turn?.status === "interrupted")
        deps.onInterruptedObservation?.({ revision: current.revision, threadId: current.threadId, turnId: turn.id });
      if (pendingPolicyEvents(current, thread).length) {
        if (observationOnly) throw recoveryWriteRequired;
        await capturePolicyEvents(root, current, thread, deps);
      }
      if (turn?.modelProgressId && turn.modelProgressId !== r.modelProgressId) {
        if (r.startedAt && turn.id !== r.lastAttempt?.turnId
          && !["sending", "uncertain"].includes(r.lastAttempt?.state))
          Object.assign(r, { attempts: 0, startedAt: null, nextAttemptAt: null });
        r.modelProgressId = turn.modelProgressId;
      }
      // A 402/other held turn spends no retry budget. A later user turn starts
      // a new episode, even if it fails again with a recoverable transport error.
      // Keep the previous send receipt so the held turn is never replayed.
      // A reclassified failure is not evidence of user continuation. For an
      // undated legacy hold, only an observed running turn proves it resumed.
      const resumedLegacyHold = !r.heldTurnId && r.legacyHoldPending === true
        && turn?.status === "inProgress";
      if (turn?.id && ((r.heldTurnId && turn.id !== r.heldTurnId) || resumedLegacyHold))
        Object.assign(r, { attempts: 0, startedAt: null, nextAttemptAt: null, heldTurnId: null, goalHold: null, legacyHoldPending: false, replayAttempted: false });
      const hold = (state, code) => {
        r.heldTurnId = turn?.id ?? null;
        r.heldCode = code;
        if (r.heldTurnId) r.legacyHoldPending = false;
        return observe(state, code);
      };
      const interrupted = () => {
        r.nextAttemptAt = null;
        return hold("waiting_for_user", "desktop_interrupted");
      };
      const stoppedOnRecheck = value => !manual && value?.status === "interrupted" && value.id === turn.id;
      // The thread may still report active/systemError when Stop arrives. Do not
      // lose that turn boundary, or mask a pending explicit continuation receipt.
      const pendingReceipt = !manual && (r.lastAttempt?.manualRevision || r.lastAttempt?.missingReply)
        && r.lastAttempt.turnId === turn?.id && r.lastAttempt.state !== "held";
      const stop = deps.observedInterruption;
      if (!manual && !pendingReceipt && turn?.id && (turn.status === "interrupted"
        || r.heldTurnId === turn.id && r.heldCode === "desktop_interrupted"
        || stop && stop.revision === current.revision && stop.threadId === current.threadId && stop.turnId === turn.id))
        return await interrupted();
      if (thread.needsAttention) return await observe("waiting_for_user", "desktop_attention_required");
      // A known refusal is actionable even when Desktop reports systemError.
      // Leave a pending manual receipt and an already running turn alone.
      if (!manual && !pendingReceipt && thread.state !== "active" && turn?.status === "failed" && turn.failureKind === "policy_rejection")
        return await hold("waiting_for_user", "desktop_policy_rejection");
      if (!recoveryTargetAvailable(thread, manual)) return await (turn?.status === "failed" && !canRecover(turn)
        ? hold("unavailable", "desktop_target_unavailable") : observe("unavailable", "desktop_target_unavailable"));
      // Never reset a failure episode merely because the retry is now active.
      if (thread.state === "active" || manual && turn?.status === "inProgress") {
        const result = await observe("running");
        if (thread.state === "active" && thread.id === current.threadId && current.context?.threadId === current.threadId)
          deps.onActiveObservation?.({ project: current.project, agentId: current.agentId, threadId: current.threadId,
            revision: current.revision, checkedAt: result.recovery.checkedAt });
        return result;
      }
      if (manual && (!input.expectedTurn || input.expectedTurn.id !== turn?.id || input.expectedTurn.status !== turn?.status
        || input.expectedTurn.failureKind !== turn?.failureKind)) return await observe("watching", "desktop_continuation_changed");
      if (!observationOnly) settings = await readEffective();
      // A manual continuation may start from a completed/interrupted turn. Keep
      // its receipt while Desktop still reports that old turn; an automatic
      // poll must not clear it and permit another click to send twice.
      if (pendingReceipt) {
        if (["sending", "uncertain"].includes(r.lastAttempt.state)) return await observe("paused", "desktop_delivery_unconfirmed", true);
        if (["sent", "goal_resumed"].includes(r.lastAttempt.state)) {
          if (time - Date.parse(r.lastAttempt.at) >= Math.max(60000, settings.intervalSeconds * 1000))
            return await observe("paused", "desktop_no_new_turn", true);
          return await observe("waiting_for_turn");
        }
      }
      if (!manual && turn?.status === "completed" && !missingReply(turn)) {
        if (!turn.finalReplyRecorded && r.heldTurnId === turn.id && r.lastFailure?.turnId === turn.id
          && r.lastFailure.observation?.failureKind === "output_text_delta_without_active_item")
          return await hold("waiting_for_user", r.heldCode);
        // The successor can be visible before its native index and client log.
        // Keep the preceding send receipt until its empty-reply check can match it.
        const keepReceipt = !turn.finalReplyRecorded && r.lastAttempt?.missingReply && r.lastAttempt.state === "sent";
        Object.assign(r, { attempts: 0, startedAt: null, nextAttemptAt: null, lastAttempt: keepReceipt ? r.lastAttempt : null,
          heldTurnId: null, goalHold: null, legacyHoldPending: false, replayAttempted: false });
        return await observe("watching");
      }
      // A provider failure holds this turn; it does not revoke the user's guard
      // preference. Keep reading locally so a later manual turn remains covered.
      if (!manual && turn?.status === "failed" && turn.failureKind === "quota_exhausted") return await hold("waiting_for_user", "desktop_quota_exhausted");
      if (!manual && turn?.status === "failed" && turn.failureKind === "image_limit") return await hold("waiting_for_user", "desktop_image_limit");
      if (!manual && replayFailure(turn) && !replayReady) return await hold("waiting_for_user", "desktop_replay_route_unavailable");
      if (!manual && turn?.status === "failed" && !canRecover(turn)) return await hold("waiting_for_user", "desktop_other_failure");
      if (!turn?.id || !eligibleTurn(turn)) return await observe("watching");
      if (["sending", "uncertain"].includes(r.lastAttempt?.state)
        && (!r.lastAttempt.rearmedOnTurnId || !r.lastAttempt.turnId || r.lastAttempt.turnId === turn.id))
        return await observe("paused", "desktop_delivery_unconfirmed", true);
      // A Goal stop belongs to this turn and survives connection errors. Do not
      // keep starting metadata processes or reconsider a replacement Goal on it.
      // Legacy inactive holds also require a new turn or explicit rearm, even
      // when their cached record does not identify the original Goal state.
      if (!manual && settings.resumeGoal && r.goalHold?.turnId === turn.id) return await hold("waiting_for_user", r.goalHold.code);
      // Result notifications and retries share this lock and remember the source
      // turn, including the short interval before Desktop publishes the new turn.
      if ((r.lastAttempt?.turnId === turn.id && (!manual || r.lastAttempt.state !== "held")) || current.lastResultTurnId === turn.id) {
        const sentAt = r.lastAttempt?.turnId === turn.id ? r.lastAttempt.at : current.lastSentAt;
        if (time - Date.parse(sentAt) >= Math.max(60000, settings.intervalSeconds * 1000))
          return await observe("paused", "desktop_no_new_turn", true);
        return await observe("waiting_for_turn");
      }
      if (Object.values(current.deliveries).some(item => ["sending", "uncertain"].includes(item.state)))
        return await observe("paused", "desktop_delivery_unconfirmed", true);
      if (!manual && missingReply(turn) && turn.emptyContinueAfter && turn.emptyContinueAfter === r.lastAttempt?.turnId
        && r.lastAttempt.state === "sent") return await hold("waiting_for_user", "desktop_continue_missing_reply");
      if (!manual && !desktopRecoveryRuleAllowed(turn, settings.errorRules, r.retryableErrors)) {
        r.nextAttemptAt = null;
        return await observe("waiting_for_user", "recovery_rule_disabled");
      }
      if (replayReady && r.replayAttempted) return await hold("waiting_for_user", "desktop_replay_recovery_failed");
      // Upgrades and route changes cannot release a saved stop on this turn.
      // An explicit rearm or a different native turn clears it above.
      if (!manual && (r.heldTurnId === turn.id || r.legacyHoldPending === true))
        return await hold("waiting_for_user", r.goalHold?.code ?? r.heldCode ?? "desktop_other_failure");
      if (!r.startedAt) { r.startedAt = stamp; r.attempts = 0; r.nextAttemptAt = stamp; }
      if (settings.maxMinutes > 0 && time - Date.parse(r.startedAt) >= settings.maxMinutes * 60000)
        return await hold("waiting_for_user", "desktop_rate_limit_limit");
      if (!manual) r.nextAttemptAt = new Date(recoveryRetryAt(r, settings.intervalSeconds)).toISOString();
      if (time < Date.parse(r.nextAttemptAt)) return await observe("waiting_for_retry", r.code === "desktop_goal_unavailable" ? r.code : null);
      // Any possible retry/Goal action and its full native recheck still occur
      // under the cross-binding target lock, before spending or saving budget.
      await ensureTargetLock();
      await heartbeat();
      const recheck = async (options = {}) => {
        const latest = await readThread(options, true);
        checkedThread = latest;
        if (deps.signal?.aborted) return view(current);
        rememberConnection(current, app);
        if (latest.archived) { pauseForLifecycle(current, "archived"); return observe("disabled", "desktop_archived"); }
        if (stoppedOnRecheck(latest.latestTurn)) return interrupted();
        if (latest.needsAttention || !["idle", "notLoaded", "systemError"].includes(latest.state)
          || latest.latestTurn?.id !== turn.id || !eligibleTurn(latest.latestTurn))
          return observe("watching", manual ? "desktop_continuation_changed" : null);
        return null;
      };
      const changed = await recheck();
      if (changed) return changed;
      const beforeGoal = await readEffective();
      if (!manual && !desktopRecoveryRuleAllowed(checkedThread.latestTurn, beforeGoal.errorRules, r.retryableErrors)) {
        r.nextAttemptAt = null;
        return await observe("waiting_for_user", "recovery_rule_disabled");
      }
      let goal = null, goalChecked = false;
      if (settings.resumeGoal) {
        const unavailable = () => {
          // Missing metadata must never fall back to sending. Back off local process retries too.
          r.nextAttemptAt = new Date((deps.now?.() ?? Date.now()) + Math.max(15000, settings.intervalSeconds * 1000)).toISOString();
          return observe("unavailable", "desktop_goal_unavailable");
        };
        try {
          current.context = await resolveDesktopGoalContext(root, current.context, deps);
          goalClient = await (deps.openGoalClient ?? openDesktopGoalClient)(current.context, { signal: deps.signal, now: deps.now });
          goal = await goalClient.read();
          goalChecked = true;
        } catch { return await unavailable(); }
        if (goal && (!["active", "paused", "blocked"].includes(goal.status)
          || goal.tokenBudget !== null && goal.tokensUsed >= goal.tokenBudget)) {
          r.goalHold = { turnId: turn.id, code: "desktop_goal_inactive", goalStatus: goal.status };
          return await hold("waiting_for_user", "desktop_goal_inactive");
        }
        // resume() revalidates paused/blocked Goals itself. An already active
        // Goal bypasses resume(), so check for a concurrent Stop on that path too.
        if (!manual && goal?.status === "active") {
          const changed = await recheck({ deferArchiveLookup: true });
          if (changed) return changed;
          let currentGoal;
          try { currentGoal = await goalClient.read(); } catch { return await unavailable(); }
          if (deps.signal?.aborted) return view(current);
          if (currentGoal?.status === "paused" && currentGoal.identity === goal.identity) return await interrupted();
          if (!currentGoal || currentGoal.identity !== goal.identity || currentGoal.status !== "active"
            || currentGoal.tokenBudget !== null && currentGoal.tokensUsed >= currentGoal.tokenBudget) {
            r.goalHold = { turnId: turn.id, code: "desktop_goal_changed" };
            return await hold("waiting_for_user", "desktop_goal_changed");
          }
        }
        const afterGoal = await recheck();
        if (afterGoal) return afterGoal;
        if (!manual && pausedAfterFailure(goal, checkedThread.latestTurn, r.lastFailure)) return await interrupted();
      }
      settings = await readEffective();
      if (!manual && !desktopRecoveryRuleAllowed(checkedThread?.latestTurn ?? turn, settings.errorRules, r.retryableErrors)) {
        r.nextAttemptAt = null;
        return await observe("waiting_for_user", "recovery_rule_disabled");
      }
      // A policy edit may enable Goal recovery during native reads. Observe it
      // on the next pass instead of reporting an unchecked Goal as absent.
      if (settings.resumeGoal && !goalChecked) return await observe("watching");
      const restoreGoal = settings.resumeGoal && goal && ["paused", "blocked"].includes(goal.status);
      let sendTime = deps.now?.() ?? Date.now(), sentStamp = new Date(sendTime).toISOString();
      if (settings.maxMinutes > 0 && sendTime - Date.parse(r.startedAt) >= settings.maxMinutes * 60000)
        return await hold("waiting_for_user", "desktop_rate_limit_limit");
      if (!manual) r.nextAttemptAt = new Date(recoveryRetryAt(r, settings.intervalSeconds)).toISOString();
      if (sendTime < Date.parse(r.nextAttemptAt)) return await observe("waiting_for_retry");
      if (replayReady && await replayRoute() !== "ready") return await observe("unavailable", "desktop_replay_route_unavailable");
      // The eligible turn is not held; its automatic successor stays in this episode.
      Object.assign(r, { heldTurnId: null, goalHold: null, legacyHoldPending: false });
      r.lastAttempt = { turnId: turn.id, state: "sending", at: sentStamp };
      if (missingReply(turn)) r.lastAttempt.missingReply = true;
      if (replayReady) r.replayAttempted = true;
      if (manual) r.lastAttempt.manualRevision = input.manualRevision;
      if (settings.resumeGoal) r.lastAttempt.goalAction = restoreGoal ? "pending" : goal ? "already_active" : "no_goal";
      r.attempts++;
      r.nextAttemptAt = new Date(sendTime + settings.intervalSeconds * 1000).toISOString();
      await save(file, current);
      let attemptPhase = restoreGoal ? "goal_resume" : "send";
      try {
        if (restoreGoal) {
          const restored = await goalClient.resume(goal, { deadlineAt: settings.maxMinutes > 0 ? Date.parse(r.startedAt) + settings.maxMinutes * 60000 : undefined });
          attemptPhase = "goal_recheck";
          r.lastAttempt.goalAction = restored.state;
          if (restored.state !== "resumed") {
            r.lastAttempt.state = "held";
            if (restored.state === "expired") return await hold("waiting_for_user", "desktop_rate_limit_limit");
            r.goalHold = { turnId: turn.id, code: "desktop_goal_changed" };
            return await hold("waiting_for_user", "desktop_goal_changed");
          }
          r.nextAttemptAt = new Date((deps.now?.() ?? Date.now()) + settings.intervalSeconds * 1000).toISOString();
          // Activating a Goal can itself start work. Never also send Continue
          // when the app has already advanced, stopped or requested attention.
          const after = await readThread({}, true);
          checkedThread = after;
          if (deps.signal?.aborted || after.archived || after.needsAttention
            || !["idle", "notLoaded", "systemError"].includes(after.state)
            || after.latestTurn?.id !== turn.id || !eligibleTurn(after.latestTurn)) {
            r.lastAttempt.state = "goal_resumed";
            if (after.archived) { pauseForLifecycle(current, "archived"); return await observe("disabled", "desktop_archived"); }
            if (stoppedOnRecheck(after.latestTurn)) return await interrupted();
            if (manual) {
              if (after.needsAttention) return await observe("waiting_for_user", "desktop_attention_required");
              if (!deps.signal?.aborted && (after.state === "active" || after.latestTurn?.status === "inProgress"))
                return await observe("running");
              return await observe("watching", "desktop_continuation_changed");
            }
            return await observe("watching");
          }
          sendTime = deps.now?.() ?? Date.now(); sentStamp = new Date(sendTime).toISOString();
          settings = await readEffective();
          if (!settings.resumeGoal || !manual && !desktopRecoveryRuleAllowed(after.latestTurn, settings.errorRules, r.retryableErrors)) {
            r.lastAttempt.state = "goal_resumed"; return await observe("watching");
          }
          if (settings.maxMinutes > 0 && sendTime - Date.parse(r.startedAt) >= settings.maxMinutes * 60000) {
            r.lastAttempt.state = "held";
            return await hold("waiting_for_user", "desktop_rate_limit_limit");
          }
          r.lastAttempt.at = sentStamp;
          r.nextAttemptAt = new Date(sendTime + settings.intervalSeconds * 1000).toISOString();
          await save(file, current);
        }
        attemptPhase = "send";
        await app.send("继续");
        attemptPhase = "receipt";
        r.lastAttempt.state = "sent";
        r.lastSentAt = sentStamp;
        return await observe("waiting_for_turn");
      } catch (error) {
        r.lastAttempt.state = "uncertain";
        r.lastAttempt.failure = attemptFailure(error, attemptPhase, new Date(deps.now?.() ?? Date.now()).toISOString());
        return await observe("paused", "desktop_delivery_unconfirmed", true);
      }
    } catch (error) {
      // A failed lock is not a Desktop connection observation. In particular,
      // LOCK_BUSY must return the saved view without persisting staged changes.
      if (error === targetError || error === recoveryWriteRequired) throw error;
      if (deps.signal?.aborted) return view(current);
      return await observe("unavailable", "desktop_connection_unavailable");
    }
  } catch (error) {
    if (!manual && error === targetError && error.code === "LOCK_BUSY") {
      if (observedThread?.latestTurn?.status !== "failed" && !missingReply(observedThread?.latestTurn)) return savedView;
      // The binding lock is still held. Save evidence only, never the staged
      // retry budget/hold changes that could not acquire the shared target lock.
      const unchanged = await load(file);
      const previousFailure = unchanged.recovery.lastFailure;
      rememberRecoveryFailure(unchanged.recovery, observedThread, checkedThread, settings,
        unchanged.recovery.state, "desktop_target_busy", new Date(deps.now?.() ?? Date.now()).toISOString());
      if (unchanged.recovery.lastFailure !== previousFailure) await save(file, unchanged);
      return view(unchanged);
    }
    throw error;
  } finally { await goalClient?.close().catch(() => {}); await app?.close().catch(() => {}); await releaseTarget?.(); }
}

const loadView = async file => { const value = await load(file); return value ? view(value) : null; };
async function listDesktopWakeViews(root, project, read = loadView) {
  if (!PROJECT.test(project ?? "")) throw desktopError("invalid_desktop_wake_request");
  const directory = path.join(root, ".runtime", "desktop-wake", project);
  const entries = await readdir(directory).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const values = await Promise.all(entries.filter(name => name.endsWith(".json") && ID.test(name.slice(0, -5)))
    .map(name => read(path.join(directory, name))));
  return values.filter(Boolean);
}
export const listDesktopWake = (root, project) => listDesktopWakeViews(root, project);
// A chat can receive work from several projects, while recovery has one owner.
// Only duplicate display identities need the existing owner index; do not
// rewrite registrations or infer ownership from titles and agent-id prefixes.
export async function desktopDisplayOwners(root, bindings) {
  const counts = new Map();
  for (const binding of bindings) if (binding?.threadId) counts.set(binding.threadId, (counts.get(binding.threadId) ?? 0) + 1);
  return (await Promise.all([...counts].filter(([, count]) => count > 1).map(async ([threadId]) => {
    const owner = await load(targetFile(root, threadId));
    return owner && bindings.some(binding => binding.threadId === threadId && binding.project === owner.project && binding.agentId === owner.agentId)
      ? { threadId, project: owner.project, agentId: owner.agentId } : null;
  }))).filter(Boolean);
}
export const readDesktopWake = (root, { project, agentId }) => loadView(bindingFile(root, project, agentId));

// Explicit host action only. Do not connect to Desktop, follow a successor,
// hold the wake lock during I/O or infer consent from an enabled guard.
export async function reviewDesktopHandoff(root, { project, agentId, threadId, turnId, expectedRevision } = {}, deps = {}) {
  const blocked = reason => ({ status: "blocked", stage: "review", reason, retryable: false });
  const { handoffOwner, codexRelayFetch } = deps;
  if (handoffOwner !== "codex-relay" || typeof codexRelayFetch !== "function") return blocked("handoff_disabled");
  if (![project, agentId, threadId, turnId].every(id => typeof id === "string" && id)
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return blocked("invalid_handoff_plan");
  const snapshot = async () => {
    const binding = await load(bindingFile(root, project, agentId));
    const recovery = binding?.recovery;
    if (!binding || binding.project !== project || binding.agentId !== agentId || binding.revision !== expectedRevision
      || binding.threadId !== threadId || binding.context?.threadId !== threadId
      || ["archived", "deleted"].includes(binding.lifecycle?.state)
      || recovery?.enabled !== true || recovery.state !== "waiting_for_user" || recovery.heldCode !== "desktop_other_failure"
      || recovery.code !== recovery.heldCode || binding.handoffOwner !== undefined && binding.handoffOwner !== handoffOwner
      || recovery.heldTurnId !== turnId || recovery.lastFailure?.turnId !== turnId
      || binding.lastResultTurnId === turnId || recovery.lastAttempt?.turnId === turnId
      || ["sending", "uncertain"].includes(recovery.lastAttempt?.state)
      || Object.values(binding.deliveries).some(row => ["sending", "uncertain"].includes(row.state)
        || row.state === "sent" && row.sourceTurnId === turnId)) return null;
    const owner = await load(targetFile(root, threadId));
    if (owner?.project !== project || owner.agentId !== agentId || deps.signal?.aborted) return null;
    return JSON.stringify([contextHome(binding.context) ?? binding.context.goalControl?.homeDirectory, recoveryActionState(binding)]);
  };
  try {
    const before = await snapshot();
    if (!before) return blocked("receipt_unconfirmed");
    const report = await readCodexRelayHandoff({ handoffOwner, sessionId: threadId, turnId }, { fetch: codexRelayFetch, signal: deps.signal });
    if (await snapshot() !== before) return blocked("observation_changed");
    return codexRelayReview(report);
  } catch { return blocked("receipt_unconfirmed"); }
}

export async function readDesktopDelivery(root, { project, agentId, threadId, receiptId, source, turnId, itemId }) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  if (!uuid.test(threadId ?? "") || receiptId !== undefined && !uuid.test(receiptId)
    || turnId !== undefined && (source !== "direct" || !uuid.test(turnId))
    || itemId !== undefined && (!turnId || typeof itemId !== "string" || !itemId.length || itemId.length > 256)
    || source !== undefined && (source !== "direct" || receiptId !== undefined))
    throw desktopError("invalid_desktop_wake_request");
  const file = bindingFile(root, project, agentId);
  const binding = await load(file).catch(() => { throw desktopError("desktop_wake_unavailable"); });
  if (!binding || binding.project !== project || binding.agentId !== agentId || binding.threadId !== threadId
    || binding.context?.threadId !== threadId) throw desktopError("desktop_target_unavailable");
  const home = contextHome(binding.context) ?? binding.context.goalControl?.homeDirectory;
  if (source === "direct") {
    const turn = inspectDesktopDelivery({ home, threadId, direct: true, turnId, itemId });
    return { source, state: turn ? "received" : "unconfirmed", turn };
  }
  const groups = new Map();
  for (const row of Object.values(binding.deliveries)) {
    if (uuid.test(row.receiptId ?? "") && ["sending", "uncertain", "sent"].includes(row.state) && Number.isFinite(Date.parse(row.at)))
      groups.set(row.receiptId, row);
  }
  const receipts = [...groups.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.receiptId.localeCompare(b.receiptId));
  const index = receiptId === undefined ? 0 : receipts.findIndex(row => row.receiptId === receiptId);
  if (index < 0) throw desktopError("desktop_notification_not_found");
  const selected = receipts[index];
  if (!selected) return { state: "none", turn: null };
  if (receiptId === undefined && receipts[1]?.at === selected.at) return { state: "unconfirmed", at: selected.at, turn: null };
  const turn = inspectDesktopDelivery({ home, threadId, sourceTurnId: selected.sourceTurnId ?? (index === 0 ? binding.lastResultTurnId : null), reservedAt: selected.at,
    header: `<codex_delegation>\n  <source_thread_id>${threadId}</source_thread_id>\n  <input>${notificationHeader(root, project)}\n`,
    footer: `\nDelivery receipt: ${selected.receiptId}</input>\n</codex_delegation>` });
  return { receiptId: selected.receiptId, previousReceiptId: receipts[index + 1]?.receiptId ?? null,
    state: selected.state, at: selected.at, turn };
}

export async function desktopRecoveryHome(root, input) {
  const binding = await load(bindingFile(root, input.project, input.agentId));
  return contextHome(binding?.context) ?? binding?.context?.goalControl?.homeDirectory ?? null;
}

const discoverySignature = stats => stats?.isFile() && stats.ino > 0n && typeof stats.mtimeNs === "bigint" && typeof stats.ctimeNs === "bigint"
  ? [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":") : null;
const inspectDiscoveryFile = file => lstat(file, { bigint: true }).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));

function inactiveBindingRound(previous) {
  const entries = new Map();
  return {
    entries,
    async read(file) {
      const cached = previous.get(file);
      // Active files are read afresh anyway; their marker carries no reusable view.
      const before = cached?.active ? null : discoverySignature(await inspectDiscoveryFile(file));
      if (before && cached?.signature === before) { entries.set(file, cached); return cached.view; }
      const value = await loadView(file);
      if (value && (value.enabled || value.recovery.enabled)) entries.set(file, { active: true });
      else if (before && value) {
        // Bind the disabled observation to the file actually read. A concurrent
        // replacement must not cache old flags under the new file's identity.
        const after = discoverySignature(await inspectDiscoveryFile(file));
        if (before === after) entries.set(file, { signature: before, view: value });
      }
      return value;
    },
  };
}

// Context is supplied by the calling Desktop MCP process, never by the panel.
// A panel can only pause or resume an already bound conversation.
export async function configureDesktopWake(root, input, deps = {}) {
  const file = bindingFile(root, input.project, input.agentId);
  if (typeof input.enabled !== "boolean" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
    || input.skipUnread !== undefined && typeof input.skipUnread !== "boolean")
    throw desktopError("invalid_desktop_wake_request");
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  let app;
  try {
    const previous = await load(file);
    if ((previous?.revision ?? 0) !== input.expectedRevision) throw desktopError("desktop_wake_revision_conflict");
    // Prime the checked ownership projection on first enable in the same read
    // as registration. Pausing needs only the lighter settings projection.
    const agent = await readWorkflowProjection(root, input.project,
      state => state.agents.find(value => value?.agentId === input.agentId),
      { metadataOnly: input.enabled && (!previous?.enabled || !previous.messageWakeVersion) ? true : "settings", readOnlySelection: true });
    if (agent?.runtime !== "desktop" || agent.agentType !== "codex") throw desktopError("desktop_agent_required");
    const context = deps.context ?? previous?.context;
    if (!context) throw desktopError("desktop_connection_required");
    const windowId = extractWindowUuid(input.agentId);
    if ((input.threadId && input.threadId.toLowerCase() !== context.threadId.toLowerCase())
      || (input.enabled && windowId && windowId !== context.threadId.toLowerCase())) throw desktopError("desktop_target_mismatch");
    if (previous && previous.threadId !== context.threadId) throw desktopError("desktop_target_mismatch");
    // A caller without fresh app context can resume only its own saved connection when explicitly constrained.
    if (deps.callerThreadId !== undefined && !deps.context && deps.callerThreadId !== context.threadId)
      throw desktopError("desktop_target_mismatch");
    const binding = previous ?? { schemaVersion: 1, project: input.project, agentId: input.agentId,
      threadId: context.threadId, threadTitle: null, deliveries: {}, createdAt: now(),
      recovery: { ...recoveryDefaults, resumeGoal: true, settingsSource: "default" } };
    if (input.enabled) {
      app = await (deps.connectApp ?? connectCodexApp)(context, { scanBackoffMs: 0 });
      const thread = await app.readThread({ retryableErrors: binding.recovery?.retryableErrors });
      if (thread.id !== context.threadId) throw desktopError("desktop_target_mismatch");
      if (thread.archived || !["active", "idle", "notLoaded"].includes(thread.state)) throw desktopError("desktop_target_unavailable");
      binding.threadTitle = thread.title ?? null;
      if (!previous?.enabled || !binding.messageWakeVersion) {
        const otherBoundAgentIds = await listOtherBoundDesktopAgents(root, input.project, input.agentId);
        await beginMessageWake(root, binding, { skipUnread: input.skipUnread === true, otherBoundAgentIds });
      }
      delete binding.lifecycle;
    }
    binding.context = context;
    if (app) rememberConnection(binding, app);
    binding.enabled = input.enabled;
    binding.revision = input.expectedRevision + 1;
    binding.updatedAt = now();
    binding.observation = { state: input.enabled ? "ready" : "paused", pendingCount: 0 };
    await save(file, binding);
    return view(binding);
  } finally { await app?.close().catch(() => {}); await release(); }
}

// A controller explicitly selects an existing Desktop connection to create a
// new chat. The new chat must establish its own binding before receiving work.
export async function connectDesktopCreationSource(root, input, deps = {}) {
  const binding = await load(bindingFile(root, input.project, input.sourceAgentId));
  if (!binding?.context) throw desktopError("desktop_connection_required");
  if (binding.revision !== input.expectedSourceRevision) throw desktopError("desktop_wake_revision_conflict");
  if (binding.threadId !== binding.context.threadId || binding.lifecycle)
    throw desktopError("desktop_target_unavailable");
  const agent = (await listAgents(root, input.project)).find(value => value.agentId === input.sourceAgentId);
  if (agent?.runtime !== "desktop" || agent.agentType !== "codex") throw desktopError("desktop_agent_required");
  const connect = async () => {
    const app = await (deps.connectApp ?? connectCodexApp)(binding.context, { scanBackoffMs: 0 });
    try {
      const thread = await app.readThread();
      if (thread.id !== binding.threadId || thread.archived !== false || thread.needsAttention
        || !["active", "idle", "notLoaded"].includes(thread.state)) throw desktopError("desktop_target_unavailable");
      return app;
    } catch (error) { await app.close().catch(() => {}); throw error; }
  };
  try { return await connect(); }
  catch (error) {
    if (!deps.launchIfUnavailable || error.code !== "desktop_connection_unavailable") throw error;
  }
  await (deps.launchApp ?? launchCodexDesktop)(binding.threadId, { codexHome: binding.context.goalControl?.homeDirectory });
  // Only readiness reads repeat. Creation and delivery retain their own durable
  // receipts and are never repeated because App startup is slow.
  const clock = deps.now ?? Date.now, deadline = clock() + (deps.startupTimeoutMs ?? 60000);
  do {
    await (deps.waitForApp ?? delay)(1000);
    try { return await connect(); }
    catch (error) { if (error.code !== "desktop_connection_unavailable") throw error; }
  } while (clock() < deadline);
  throw desktopError("desktop_startup_timeout");
}

// A panel archive uses the bound Desktop's official tool. It never opens a
// second app server, stops an active turn, or rewrites native conversation data.
export async function archiveDesktopThread(root, input, deps = {}) {
  if (typeof input.archived !== "boolean" || input.confirmOnly !== undefined && typeof input.confirmOnly !== "boolean"
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
    || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(input.requestId ?? "")) throw desktopError("invalid_desktop_archive_request");
  targetFile(root, input.threadId);
  const file = bindingFile(root, input.project, input.agentId);
  let release;
  try { release = await acquireDirectoryLock(file + ".lock"); }
  catch (error) { throw error.code === "ENOENT" ? desktopError("desktop_connection_required") : error; }
  let app, releaseTarget;
  try {
    const binding = await load(file);
    if (!binding?.context) throw desktopError("desktop_connection_required");
    if (binding.project !== input.project || binding.agentId !== input.agentId
      || binding.threadId !== input.threadId || binding.context.threadId !== input.threadId) throw desktopError("desktop_target_mismatch");
    const previous = binding.archiveReceipt;
    const duplicate = previous?.requestId === input.requestId;
    if (input.confirmOnly && !duplicate) throw desktopError("desktop_archive_receipt_missing");
    if (duplicate && (previous.archived !== input.archived || previous.expectedRevision !== input.expectedRevision)
      || !duplicate && binding.revision !== input.expectedRevision) throw desktopError("desktop_wake_revision_conflict");
    const agent = (await listAgents(root, input.project)).find(value => value.agentId === input.agentId);
    if (agent?.runtime !== "desktop" || agent.agentType !== "codex") throw desktopError("desktop_agent_required");
    releaseTarget = await targetLock(root, binding);
    app = await (deps.connectApp ?? connectCodexApp)(binding.context, { scanBackoffMs: 0 });
    const thread = await app.readThread();
    if (thread.id !== input.threadId || typeof thread.archived !== "boolean") throw desktopError("desktop_target_unavailable");
    if (duplicate && thread.archived !== input.archived) {
      if (!input.confirmOnly) throw desktopError("desktop_wake_revision_conflict");
      // An explicit receipt check reports the actual state, including a failed
      // operation or a later native restore. It must never call setArchived.
      if (thread.archived) pauseForLifecycle(binding, "archived");
      else if (binding.lifecycle?.state === "archived") {
        delete binding.lifecycle;
        binding.observation = { state: "paused", pendingCount: 0 };
        if (binding.recovery) binding.recovery.code = null;
      }
      binding.archiveReceipt = { ...previous, state: "changed", checkedAt: now() };
      binding.revision++;
      binding.updatedAt = now();
      await save(file, binding);
      return { binding: view(binding), threadId: input.threadId, archived: thread.archived, duplicate: true, changed: true };
    }
    if (duplicate && previous.state === "confirmed")
      return { binding: view(binding), threadId: input.threadId, archived: input.archived, duplicate: true };
    if (thread.archived !== input.archived) {
      if (!["idle", "notLoaded", "systemError"].includes(thread.state) || thread.needsAttention)
        throw desktopError("desktop_archive_busy");
      // Record the request before the native side effect. Even when the reply
      // or final save is lost, the same request can only observe its result.
      binding.archiveReceipt = { requestId: input.requestId, expectedRevision: input.expectedRevision,
        archived: input.archived, state: "pending", requestedAt: now() };
      binding.revision++;
      binding.updatedAt = now();
      try { await save(file, binding); } catch { throw desktopError("desktop_archive_unconfirmed"); }
      try {
        // This call is never automatically repeated after an uncertain reply.
        await app.setArchived(input.archived);
        const confirmed = await app.readThread();
        if (confirmed.id !== input.threadId || confirmed.archived !== input.archived) throw desktopError("desktop_archive_unconfirmed");
      } catch (error) {
        throw error.code === "desktop_archive_unsupported" ? error : desktopError("desktop_archive_unconfirmed");
      }
    }
    if (input.archived) pauseForLifecycle(binding, "archived");
    else {
      // Restoring a chat does not restore automatic-send preferences.
      binding.enabled = false;
      Object.assign(binding.recovery ??= {}, { enabled: false, state: "disabled", code: null, nextAttemptAt: null, checkedAt: now() });
      binding.observation = { state: "paused", pendingCount: 0 };
      delete binding.lifecycle;
      binding.revision++;
      binding.updatedAt = now();
    }
    rememberConnection(binding, app);
    binding.archiveReceipt = { requestId: input.requestId, expectedRevision: input.expectedRevision, archived: input.archived, state: "confirmed", confirmedAt: now() };
    try { await save(file, binding); } catch { throw desktopError("desktop_archive_unconfirmed"); }
    return { binding: view(binding), threadId: input.threadId, archived: input.archived, duplicate };
  } finally { await app?.close().catch(() => {}); await releaseTarget?.(); await release(); }
}

const connectionHint = "desktop_connection_required: this MCP request has no App Tools connection for a Desktop task bound to this agent."
  + " Resume an existing connection from the CLI Link panel's Connections & settings, or run connect:desktop"
  + " with the same project and CLI Link data directory in the intended Desktop task's command environment.";
// The MCP route. Controllers (including Antigravity App, Claude, or another
// Codex Desktop chat) can pause/resume any already-bound Desktop chat by
// reusing its saved connection, or bind a Desktop thread explicitly by threadId.
// Subordinate CLI workers (KELIVO_BRIDGE_AGENT_ID) remain blocked.
export async function configureDesktopWakeFromMcp(root, input, { env = process.env, metadata = {}, ...deps } = {}) {
  try {
    if (env.KELIVO_BRIDGE_AGENT_ID) throw desktopError("desktop_connection_required");
    if (input.threadId !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.threadId ?? ""))
      throw desktopError("invalid_desktop_wake_request");
    if (!input.enabled) return await configureDesktopWake(root, input, deps);
    const existing = await load(bindingFile(root, input.project, input.agentId));
    if (existing && input.threadId && existing.threadId.toLowerCase() !== input.threadId.toLowerCase())
      throw desktopError("desktop_target_mismatch");
    let context;
    // An explicit target takes precedence even when the controller has its own live Desktop context.
    const target = input.threadId?.toLowerCase();
    try {
      context = await discoverCodexAppContext(env, target ? { ...metadata, "openai/threadId": target } : metadata);
    }
    catch (error) {
      if (error.code !== "desktop_connection_required") throw error;
      if (existing?.context) return await configureDesktopWake(root, input, deps);
      if (!target) throw error;
      const pipes = await (deps.findPipes ?? discoverCodexAppPipes)({ env });
      if (!pipes.length) throw desktopError("desktop_connection_unavailable");
      const userHome = env.USERPROFILE || os.homedir();
      context = await resolveDesktopGoalContext(root, await (deps.discoverContext ?? discoverCodexAppContext)({
        USERPROFILE: userHome,
        CODEX_HOME: deps.desktopHome ?? path.join(userHome, ".codex"),
        CODEX_THREAD_ID: target,
        CODEX_APP_RUNTIME_CLI_PATH: env.CODEX_APP_RUNTIME_CLI_PATH,
        CODEX_CLI_PATH: env.CODEX_CLI_PATH,
        CODEX_BIN: env.CODEX_BIN,
        CODEX_APP_TOOLS_PIPE_PATH: pipes[0],
        CODEX_MCP_NODE_PATH: process.execPath,
      }), deps);
      return await configureDesktopWake(root, input, { ...deps, context });
    }
    if (existing?.context && existing.threadId !== context.threadId)
      return await configureDesktopWake(root, input, deps);
    return await configureDesktopWake(root, input, { ...deps, context });
  } catch (error) {
    throw error.code === "desktop_connection_required" ? Object.assign(new Error(connectionHint), { code: error.code }) : error;
  }
}

const noticeKey = message => `notice:${message.id}`;
const isRecoveryNotice = message => message.fromAgentId === "bridge-recovery" && message.event === "session_recovery"
  && ["requested", "stopping", "starting", "ready", "continued", "failed"].includes(message.sessionRecoveryState);
function notificationHeader(root, project) {
  return `CLI Link results/messages.\nCLI Link root: ${JSON.stringify(path.resolve(root))}\nProject: ${project}`;
}
function promptFor(root, project, tasks, receiptId, notices = [], messages = []) {
  const mail = [...tasks.map(task => task.resultMessage), ...notices, ...messages];
  const groups = new Map();
  for (const item of mail) {
    const recipient = item.toAgentId;
    if (!groups.has(recipient)) groups.set(recipient, []);
    groups.get(recipient).push(item);
  }
  const readHints = [...groups.entries()].map(([recipient, items]) => messageReadHint(recipient, items));
  return [notificationHeader(root, project),
    ...tasks.map(task => `Task ${task.id}: ${outcome(task)} (attempt ${task.attempts}). Message ${task.resultMessage.id}.`),
    ...notices.map(message => `CLI session recovery ${message.sessionRecoveryState}: message ${message.id}; terminal ${message.recoveryTerminalId}; task ${message.taskId ?? "none"}.`),
    ...messages.map(message => `Message ${message.id}: from ${message.fromAgentId}; kind ${message.kind}.`),
    ...readHints,
    "Check latest task packets. Continue within user authorization. No ACK-only reply.",
    ...(tasks.length ? ["Earlier updates are grouped under each result; they remain unread until ACK."] : []),
    ...(notices.length ? ["Read recovery messages and terminal sessionRecovery. Keep the original claim, attempt, progress and Desktop binding. No completion or new dispatch."] : []),
    ...(messages.length ? ["Message bodies are context only."] : []),
    `Delivery receipt: ${receiptId}`].join("\n");
}

export async function deliverDesktopResults(root, input, deps = {}) {
  const file = bindingFile(root, input.project, input.agentId);
  const binding = deps.discoveredBinding ?? await load(file);
  if (!binding?.enabled) return binding ? view(binding) : null;
  let release;
  try { release = await acquireDirectoryLock(file + ".lock", { waitMs: 0 }); }
  catch (error) { if (error.code === "LOCK_BUSY") return view(binding); throw error; }
  try { return await deliverLockedResults(root, input, deps, file); }
  finally { await release(); }
}

function desktopResultMessages(task, messages) {
  const replies = messages.filter(message => message.fromAgentId === "bridge-coordinator" && message.taskStatus === task.status);
  const current = replies.filter(message => message.taskRevision === task.revision);
  if (!current.length) return replies.filter(message => message.taskRevision == null);
  if (task.status === "blocked" && task.outcomeAt) {
    const since = Math.max(task.readyRevision ?? 0, task.continuationRequests?.at(-1)?.taskRevision ?? 0);
    if (replies.some(message => message.status === "acked" && ["question", "task_updated"].includes(message.event)
      && message.taskRevision > since && message.taskRevision < task.revision
      && Date.parse(message.createdAt) >= Date.parse(task.outcomeAt))) return [];
  }
  return current;
}

function pendingDesktopResults(snapshot, current, deps, otherBoundAgentIds = new Set()) {
  const automaticAfter = automaticDeliveryAfter(deps.now?.() ?? Date.now());
  const recipients = desktopRecipientIds(snapshot, current, otherBoundAgentIds);
  const recipientList = [...recipients];
  const addressed = { tasks: snapshot.tasks,
    messages: snapshot.messages.filter(message => recipients.has(message?.toAgentId)) };
  const taskMessages = Map.groupBy(addressed.messages, message => message.taskId);
  const tasks = selectTasks(snapshot.tasks.filter(task => ownResult(task, current, recipients) && !current.deliveries[keyOf(task)]
    && Date.parse(task.updatedAt) > automaticAfter));
  const pending = [];
  for (const task of tasks) {
    const candidates = desktopResultMessages(task, taskMessages.get(task.id) ?? []);
    if (!candidates.length) continue;
    const [result] = selectWorkflowMessages({ tasks: snapshot.tasks, messages: candidates },
      { project: current.project, toAgentId: task.replyToAgentId, taskId: task.id,
        includeBroadcast: false, automaticAfter, afterCreatedAt: new Date(Date.parse(task.updatedAt) - 1).toISOString(), limit: 1 });
    if (result) pending.push({ ...task, resultMessage: { id: result.id, toAgentId: result.toAgentId, createdAt: result.createdAt } });
    if (pending.length === 10) break;
  }
  const pendingNotices = selectWorkflowMessages(addressed, { project: current.project, toAgentId: current.agentId,
    ...(recipientList.length > 1 ? { toAgentIds: recipientList } : {}),
    event: "session_recovery", includeBroadcast: false, automaticAfter, excludeStaleReplyNotices: true, limit: 100,
    excludeMessageIds: Object.keys(current.deliveries).filter(key => key.startsWith("notice:")).map(key => key.slice(7)),
  }).filter(message => isRecoveryNotice(message) && !current.deliveries[noticeKey(message)]).slice(0, 10);
  const pendingMessages = current.messageWakeHold ? [] : selectWorkflowMessages(addressed, { ...directMessageInput(current, recipients), automaticAfter, limit: 10 });
  return { pending, pendingNotices, pendingMessages };
}

const uncertainDelivery = current => Object.values(current.deliveries).some(item => ["sending", "uncertain"].includes(item.state));

function idleResultObservation(current, uncertain = uncertainDelivery(current)) {
  const state = current.messageWakeHold ? "waiting_for_user" : uncertain ? "uncertain" : "ready";
  const code = current.messageWakeHold?.code ?? (uncertain ? "desktop_delivery_unconfirmed" : null);
  const unchanged = current.observation?.state === state && !current.observation.pendingCount
    && (current.observation.code ?? null) === code;
  return { state, code, unchanged };
}

function waitingForRetry(observation, deps) {
  if (!["waiting_for_desktop", "waiting_for_user", "unavailable"].includes(observation?.state)) return false;
  const age = (deps.now?.() ?? Date.now()) - Date.parse(observation.checkedAt);
  return age >= 0 && age < (deps.retryMs ?? 30000);
}

async function deliverLockedResults(root, input, deps, file) {
  let app, releaseTarget, sourceTurnId;
  try {
    const current = await load(file);
    if (!current.enabled || deps.signal?.aborted) return view(current);
    const otherBoundAgentIds = await listOtherBoundDesktopAgents(root, input.project, current.agentId);
    if (!current.messageWakeVersion) { await beginMessageWake(root, current, { otherBoundAgentIds }); await save(file, current); }
    // Only the same monitor pass can supply this fresh recovery observation.
    // Recheck its binding under the lock; saved "running" alone is insufficient.
    const active = deps.activeObservation;
    if (active?.project === current.project && active.agentId === current.agentId && active.threadId === current.threadId
      && active.revision === current.revision && current.recovery?.enabled && current.recovery.state === "running"
      && active.checkedAt === current.recovery.checkedAt) return view(current);
    const uncertain = uncertainDelivery(current);
    // Share only initial discovery. Ownership, unread mail and send reservations
    // are still read afresh below, including under the workflow lock.
    const snapshot = await (deps.readInitialWorkflowSnapshot
      ? deps.readInitialWorkflowSnapshot(input.project) : readWorkflowSnapshot(root, input.project));
    let { pending, pendingNotices, pendingMessages } = pendingDesktopResults(snapshot, current, deps, otherBoundAgentIds);
    let messagesAllowed = true;
    // Pause only ordinary-message wakeup if one sender produces a rapid feedback loop.
    // Result receipts keep working. Switching off and on rearms without replaying mail.
    const burst = new Map();
    let holdTriggered = false;
    for (const [key, delivery] of Object.entries(current.deliveries)) {
      if (!key.startsWith("message:") || !delivery.fromAgentId || !delivery.receiptId
        || delivery.generation !== current.messageWakeGeneration || !Number.isFinite(Date.parse(delivery.at))
        || Date.parse(delivery.at) <= (deps.now?.() ?? Date.now()) - 300000) continue;
      if (!burst.has(delivery.fromAgentId)) burst.set(delivery.fromAgentId, new Set());
      burst.get(delivery.fromAgentId).add(delivery.receiptId);
    }
    if (pendingMessages.some(message => (burst.get(message.fromAgentId)?.size ?? 0) >= 5)) {
      current.messageWakeHold = { code: "desktop_message_loop_paused", at: now() };
      holdTriggered = true;
      pendingMessages = [];
    }
    const pendingCount = pending.length + pendingNotices.length + pendingMessages.length;
    const observe = async (state, code = null, pendingDigest = null) => {
      current.observation = { state, pendingCount,
        checkedAt: new Date(deps.now?.() ?? Date.now()).toISOString(), ...(code ? { code } : {}),
        ...(pendingDigest ? { pendingDigest } : {}) };
      await save(file, current);
      return view(current);
    };
    const noDelivery = () => messagesAllowed ? observe("ready") : observe("waiting_for_user", "desktop_attention_required");
    if (!pending.length && !pendingNotices.length && !pendingMessages.length) {
      const { state, code, unchanged } = idleResultObservation(current, uncertain);
      return await (!holdTriggered && unchanged ? view(current) : observe(state, code));
    }
    // These are local status reads, without model calls. Back off while the
    // receiver is working or its app connection is unavailable.
    if (waitingForRetry(current.observation, deps)) return view(current);
    const previous = current.observation;
    const observedFields = () => JSON.stringify([current.context, current.agentHeartbeatCheckedAt, current.policyIncidentKeys]);
    const beforeRead = uncertain && !holdTriggered && previous?.state === "uncertain"
      && previous.code === "desktop_delivery_unconfirmed" && previous.pendingCount === pendingCount ? observedFields() : null;
    const waitForTurn = turnId => {
      if (!uncertain || !turnId || turnId !== current.lastResultTurnId) return observe("waiting_for_desktop");
      const pendingDigest = createHash("sha256").update(JSON.stringify([
        pending.map(task => [keyOf(task), task.resultMessage.id]), pendingNotices.map(noticeKey), pendingMessages.map(messageKey),
      ])).digest("base64url");
      const age = (deps.now?.() ?? Date.now()) - Date.parse(previous?.checkedAt);
      if (beforeRead !== null && age >= 0 && age < OBSERVATION_SAVE_MS
        && previous.pendingDigest === pendingDigest && beforeRead === observedFields()) return view(current);
      return observe("uncertain", "desktop_delivery_unconfirmed", pendingDigest);
    };
    try { releaseTarget = await targetLock(root, current); }
    catch (error) { if (error.code === "LOCK_BUSY") return view(current); throw error; }
    const owner = await recoveryOwner(root, current);
    try {
      app = await (deps.connectApp ?? connectCodexApp)(current.context, { signal: deps.signal });
      const observedAt = deps.now?.() ?? Date.now();
      const thread = await app.readThread({ retryableErrors: current.recovery?.retryableErrors, includePolicyEvents: true });
      rememberConnection(current, app);
      await capturePolicyEvents(root, current, thread, deps);
      await heartbeatObservedDesktop(root, current, thread, observedAt, deps);
      if (thread.archived) { pauseForLifecycle(current, "archived"); await save(file, current); return view(current); }
      if (!["active", "idle", "notLoaded"].includes(thread.state))
        return await observe("unavailable", "desktop_target_unavailable");
      if (thread.needsAttention)
        return await observe("waiting_for_user", "desktop_attention_required");
      sourceTurnId = thread.latestTurn?.id ?? null;
      if (sourceTurnId && sourceTurnId === current.lastResultTurnId) return await waitForTurn(sourceTurnId);
      if (thread.state === "active") return await observe("waiting_for_desktop");
      if (recoveryBlocksResult(owner, thread, observedAt)) return await observe("waiting_for_desktop");
      if (pendingMessages.length && ["failed", "interrupted"].includes(thread.latestTurn?.status)) {
        messagesAllowed = false;
        if (!pending.length && !pendingNotices.length) return await noDelivery();
      }
    } catch (error) {
      if (deps.signal?.aborted) return view(current);
      return await observe("unavailable", error.code === "desktop_target_unavailable" ? error.code : "desktop_connection_unavailable");
    }
    if (deps.signal?.aborted) return view(current);
    // Avoid another app read when all pending results have already moved.
    const wanted = new Set([...pending.map(keyOf), ...pendingNotices.map(noticeKey), ...pendingMessages.map(messageKey)]);
    const remaining = state => {
      const retired = retiredWorkIds(state, "taskIds");
      for (const task of pending) {
        if (retired.has(task.id)) continue;
        const latest = state.tasks.find(item => item.id === task.id);
        if (!latest) throw new Error(`Task ${task.id} does not exist`);
        if (latest.project !== input.project) throw new Error("Task identity does not match its path");
      }
      const eligible = pendingDesktopResults(state, current, deps, otherBoundAgentIds);
      const owned = eligible.pending.filter(task => wanted.has(keyOf(task)) && !retired.has(task.id));
      const notices = eligible.pendingNotices.filter(message => wanted.has(noticeKey(message)));
      const messages = messagesAllowed ? eligible.pendingMessages.filter(message => wanted.has(messageKey(message))) : [];
      return owned.length || notices.length || messages.length ? { owned, notices, messages } : null;
    };
    if (!await readWorkflowProjection(root, input.project, state => Boolean(remaining(state)),
      { metadataOnly: true, readOnlySelection: true })) return await noDelivery();
    try {
      const thread = await app.readThread({ retryableErrors: current.recovery?.retryableErrors });
      rememberConnection(current, app);
      if (thread.archived) { pauseForLifecycle(current, "archived"); await save(file, current); return view(current); }
      if (!["active", "idle", "notLoaded"].includes(thread.state)) return await observe("unavailable", "desktop_target_unavailable");
      if (thread.needsAttention)
        return await observe("waiting_for_user", "desktop_attention_required");
      if (thread.state === "active" || recoveryBlocksResult(owner, thread, deps.now?.() ?? Date.now(), true) || (thread.latestTurn?.id ?? null) !== sourceTurnId)
        return await waitForTurn(thread.latestTurn?.id);
      if (pendingMessages.length && ["failed", "interrupted"].includes(thread.latestTurn?.status)) {
        messagesAllowed = false;
        if (!pending.length && !pendingNotices.length) return await noDelivery();
      }
    } catch { return await (deps.signal?.aborted ? view(current) : observe("unavailable", "desktop_connection_unavailable")); }
    if (deps.signal?.aborted) return view(current);
    const receiptId = randomUUID(), startedAt = now();
    // Validate ownership and persist the reservation under the same lock as
    // reply transfers. A transfer that commits first prevents this delivery;
    // one after the reservation may still see this already-reserved send.
    const valid = await withProjectLock(root, input.project, async state => {
      const batch = remaining(state);
      if (!batch || deps.signal?.aborted) return null;
      const { owned, notices, messages } = batch;
      current.lastResultTurnId = sourceTurnId;
      // A lost response or a process crash is uncertain delivery, never
      // permission to spend another model turn on the same result.
      const reservation = { state: "sending", receiptId, at: startedAt, ...(sourceTurnId ? { sourceTurnId } : {}) };
      for (const task of owned) current.deliveries[keyOf(task)] = { ...reservation };
      for (const message of notices) current.deliveries[noticeKey(message)] = { ...reservation, taskId: message.taskId };
      for (const message of messages) current.deliveries[messageKey(message)] = { ...reservation,
        taskId: message.taskId, fromAgentId: message.fromAgentId, generation: current.messageWakeGeneration };
      await save(file, current);
      return { tasks: owned, notices, messages };
    }, { skipCommit: () => true });
    if (!valid) return await (deps.signal?.aborted ? view(current) : noDelivery());
    const deliveryKeys = [...valid.tasks.map(keyOf), ...valid.notices.map(noticeKey), ...valid.messages.map(messageKey)];
    // Release the workflow lock before the app call so transfers can proceed.
    try {
      await app.send(promptFor(root, current.project, valid.tasks, receiptId, valid.notices, valid.messages));
      for (const key of deliveryKeys) current.deliveries[key].state = "sent";
      current.lastSentAt = now();
      return await observe("sent");
    } catch {
      for (const key of deliveryKeys) current.deliveries[key].state = "uncertain";
      return await observe("uncertain", "desktop_delivery_unconfirmed");
    }
  } finally { await app?.close().catch(() => {}); await releaseTarget?.(); }
}

// A monitor pass runs recovery and result checks consecutively for one binding.
// Keep its real lock across both checks; each still reads the file afresh.
async function deliverBindingPass(root, binding, deps) {
  const file = bindingFile(root, binding.project, binding.agentId);
  // Read bindings and native status every second. Unchanged recovery-only
  // observations, or a freshly confirmed active receiver, need no write or
  // lock before the thirty-second persistence boundary. Any change or possible
  // action returns to the shared recovery/result lock and fresh reads below.
  const age = (deps.now?.() ?? Date.now()) - Date.parse(binding.recovery?.checkedAt);
  let observedInterruption, checkRecoveryUnderLock = binding.recovery?.enabled;
  if (checkRecoveryUnderLock && age >= 0 && age < OBSERVATION_SAVE_MS) {
    let active = false;
    try {
      await recoverLockedBinding(root, binding, { ...deps, onActiveObservation: () => { active = true; },
        onInterruptedObservation: value => { observedInterruption = value; } }, file, true);
      // Saved "running" alone must never suppress result discovery.
      if (!binding.enabled || active) return;
      checkRecoveryUnderLock = false;
    }
    catch (error) { if (error !== recoveryWriteRequired) throw error; }
  }
  if (!checkRecoveryUnderLock && binding.enabled) {
    const current = await load(file);
    if (!current?.enabled || deps.signal?.aborted) return;
    const pendingCount = current.observation?.pendingCount;
    const idle = pendingCount === 0 && idleResultObservation(current).unchanged;
    const waiting = pendingCount > 0 && !current.messageWakeHold && waitingForRetry(current.observation, deps);
    if (current.messageWakeVersion && (idle || waiting)) {
      const [snapshot, otherBoundAgentIds] = await Promise.all([
        deps.readInitialWorkflowSnapshot(binding.project),
        listOtherBoundDesktopAgents(root, binding.project, current.agentId),
      ]);
      const { pending, pendingNotices, pendingMessages } = pendingDesktopResults(snapshot, current, deps, otherBoundAgentIds);
      const count = pending.length + pendingNotices.length + pendingMessages.length;
      if (count === pendingCount) return;
    }
  }
  const release = await acquireDirectoryLock(file + ".lock", { waitMs: 0 });
  try {
    let activeObservation;
    if (checkRecoveryUnderLock) await recoverLockedBinding(root, binding, { ...deps, observedInterruption,
      onActiveObservation: value => { activeObservation = value; } }, file).catch(() => {});
    if (!deps.signal?.aborted && binding.enabled)
      await deliverLockedResults(root, binding, { ...deps, activeObservation }, file).catch(() => {});
  } finally { await release(); }
}

// Discovery needs ordering, ownership and receipt identity, not task/report bodies.
// The send path still reloads full tasks and messages under the workflow lock.
function workflowDiscoverySnapshot({ agents, tasks, messages }) {
  const taskFields = ["id", "revision", "status", "priority", "createdAt", "updatedAt", "kind", "replyToAgentId",
    "assignedAgentId", "targetAgentId", "attempts", "attemptGeneration", "dispatchBlocked", "dispatchBlocks", "readyRevision",
    "pendingSince", "outcomeAt", "continuationRequests"];
  return {
    agents: (agents ?? []).map(agent => agent && ({ agentId: agent.agentId, agentType: agent.agentType, runtime: agent.runtime })),
    tasks: tasks.map(task => task && ({
      ...Object.fromEntries(taskFields.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]])),
      ...(Array.isArray(task.instructions) ? { instructions: task.instructions.filter(item => item?.status === "queued")
        .map(({ status, createdAt }) => ({ status, createdAt })) } : {}),
      execution: { startedAt: task.execution?.startedAt }, run: { terminalId: task.run?.terminalId },
    })),
    messages: messages.map(message => {
      if (!message) return message;
      const { body, ...metadata } = message;
      return metadata;
    }),
  };
}

function initialWorkflowRound(root, unchanged, canRetain) {
  let open = true;
  const snapshots = new Map();
  const readCurrent = async project => {
    const file = path.join(root, project, "workflow-state.json");
    const before = discoverySignature(await inspectDiscoveryFile(file));
    const cached = unchanged.get(project);
    if (before && cached?.signature === before) return cached.snapshot;
    unchanged.delete(project);
    // This is only candidate discovery. Sends still read ownership and unread
    // messages afresh, including while holding the existing workflow lock.
    const snapshot = await readWorkflowProjection(root, project, workflowDiscoverySnapshot, { metadataOnly: true, readOnlySelection: true });
    const after = before ? discoverySignature(await inspectDiscoveryFile(file)) : null;
    // A slow read can finish after the next tick closes this round. Its compact
    // result is still reusable when the file identity is unchanged and the
    // monitor is alive; closing a round only releases its in-flight promises.
    if (before && before === after && canRetain())
      unchanged.set(project, { signature: before, snapshot });
    return snapshot;
  };
  return {
    read(project) {
      // A slow binding rechecks the file identity instead of reusing its old
      // round's promise. Unchanged compact discovery remains valid across ticks.
      if (!open) return readCurrent(project);
      let snapshot = snapshots.get(project);
      if (!snapshot) {
        snapshot = readCurrent(project).catch(error => {
          if (snapshots.get(project) === snapshot) snapshots.delete(project);
          throw error;
        });
        snapshots.set(project, snapshot);
      }
      return snapshot;
    },
    close() { open = false; snapshots.clear(); },
  };
}

// The panel process is already local and persistent. Only this timer reads
// Bridge state; no language-model turn waits or polls for a worker to finish.
export function startDesktopWakeMonitor(root, { intervalMs = 1000, ...deps } = {}) {
  let running = false, stopped = false;
  let inFlight = Promise.resolve();
  let discoveryRound;
  let inactiveBindings = new Map();
  const unchangedWorkflows = new Map();
  const readObservedCatalog = createObservedCatalogReader();
  const pending = new Map();
  const lifecycleChecked = new Map();
  const controller = new AbortController();
  const heartbeats = new Map(), heartbeatWork = new Set();
  const heartbeatSlot = { intervalMs, queued: heartbeats };
  let previousHeartbeatTick = 0;
  const flushHeartbeats = () => {
    if (!heartbeats.size) return;
    const time = deps.now?.() ?? Date.now(), batch = [];
    const waiting = new Map();
    if (!stopped && intervalMs <= 1000) {
      for (const [key, peer] of pending) {
        if (peer.flushAt > previousHeartbeatTick && time >= peer.flushAt
          && time < peer.flushAt + 2 * intervalMs && !heartbeats.has(key))
          waiting.set(peer.project, peer.flushAt);
      }
    }
    previousHeartbeatTick = time;
    for (const [key, entry] of heartbeats) {
      if (!stopped && time >= entry.options.desktopObservedAt && (time < entry.flushAt
        || entry.flushAt && waiting.get(entry.input.project) === entry.flushAt)) continue;
      heartbeats.delete(key);
      batch.push(entry);
    }
    if (!batch.length) return;
    // Concurrent requests share workflow.mjs's existing real project transaction.
    // It rechecks registration, policy, throttle and the original observation's
    // freshness after taking the lock; queued time never becomes new evidence.
    const work = Promise.allSettled(batch.map(({ input, options }) => heartbeatAgent(root, input, { ...options, background: true })));
    heartbeatWork.add(work);
    void work.finally(() => heartbeatWork.delete(work));
  };
  // Keep the official transport through the next normal tick rather than
  // relaunching Node every second. Reads stay fresh; unused groups expire.
  const connections = deps.connectApp ? null : createCodexAppRound({ signal: controller.signal, adapterNodePath: process.execPath, idleMs: intervalMs * 2 });
  const readDeps = { ...deps, signal: controller.signal, ...(connections ? { connectApp: connections.connect } : {}),
    [enqueueObservedHeartbeat]: (input, options, flushAt) => heartbeats.set(heartbeatKey(input), { input, options, flushAt }) };
  const pass = async () => {
    if (running || stopped) return;
    running = true;
    // A lifecycle timestamp is useful only within the existing check window.
    // Expiring it never postpones a guard or changes durable binding state.
    const lifecycleNow = Date.now();
    for (const [key, checkedAt] of lifecycleChecked)
      if (lifecycleNow - checkedAt >= 30000) lifecycleChecked.delete(key);
    discoveryRound?.close();
    const round = initialWorkflowRound(root, unchangedWorkflows, () => !stopped), workInRound = [];
    discoveryRound = round;
    const readChannel = createRecoveryChannelReader(root, readDeps, readObservedCatalog);
    const readObservationChannel = input => discoveryRound === round
      ? readChannel(input) : recoveryChannel(root, input, readDeps);
    let policy;
    const readObservationPolicy = () => discoveryRound === round
      ? (policy ??= readRecoveryPolicy(root)) : readRecoveryPolicy(root);
    // Only fully disabled views are reused after fresh file metadata checks.
    // Active entries always read the body. Removed files fall out of the new map.
    const listing = inactiveBindingRound(inactiveBindings);
    inactiveBindings = listing.entries;
    try {
      const directory = path.join(root, ".runtime", "desktop-wake");
      const projects = await readdir(directory, { withFileTypes: true }).catch(() => []);
      for (const project of unchangedWorkflows.keys())
        if (!projects.some(entry => entry.isDirectory() && entry.name === project)) unchangedWorkflows.delete(project);
      for (const project of projects.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
        const bindings = (await listDesktopWakeViews(root, project.name, listing.read))
          .filter(binding => binding.enabled || binding.recovery?.enabled);
        if (!bindings.some(binding => binding.enabled)) unchangedWorkflows.delete(project.name);
        // Align when peers take fresh heartbeat observations. Recovery still runs every tick.
        const time = deps.now?.() ?? Date.now();
        const heartbeatSchedule = await projectHeartbeatSchedule(root, project.name, bindings, time, heartbeatSlot);
        for (const binding of bindings) {
          if (stopped) return;
          const key = heartbeatKey(binding);
          if (pending.has(key)) continue;
          // A disconnected old chat must not delay another chat's recovery.
          // Each binding has one in-flight pass and retains its durable send locks.
          const work = (async () => {
            const time = Date.now();
            if (time - (lifecycleChecked.get(key) ?? 0) >= 30000) {
              lifecycleChecked.set(key, time);
              const checked = await readDesktopLifecycleForDisplay(root, binding, readDeps).catch(() => {});
              if (!checked) {
                // A busy writer can leave a pause unconfirmed. Retry before delivery.
                lifecycleChecked.delete(key);
                return;
              }
              if (!checked.binding.enabled && !checked.binding.recovery.enabled) return;
            }
            if (!stopped) await deliverBindingPass(root, binding, { ...readDeps, heartbeatSchedule,
              readInitialWorkflowSnapshot: round.read, readObservationChannel, readObservationPolicy }).catch(() => {});
          })().finally(() => pending.delete(key));
          pending.set(key, { work, project: project.name, flushAt: binding.recovery?.enabled && heartbeatSchedule?.flushAt });
          workInRound.push(work);
        }
      }
    } finally {
      running = false;
      // Do not wait here: another binding's recovery must not wait for a slow chat.
      void Promise.allSettled(workInRound).then(() => round.close());
    }
  };
  const schedule = () => {
    if (stopped) return;
    flushHeartbeats();
    if (!running) inFlight = pass().catch(() => {});
  };
  const timer = setInterval(schedule, intervalMs);
  timer.unref();
  schedule();
  return {
    // User controls borrow the existing transport, never a saved observation.
    // configureDesktopRecovery still reads the target and validates revisions.
    connectApp(context, options = {}) {
      if (stopped) throw desktopError("desktop_connection_unavailable");
      return (readDeps.connectApp ?? connectCodexApp)(context, { signal: controller.signal, ...options });
    },
    // The dashboard can reuse a disabled view after checking the current file.
    // Display reads never populate the monitor's map or determine which guards run.
    listForDisplay(project) {
      return listDesktopWakeViews(root, project, async file => {
        const cached = inactiveBindings.get(file);
        return cached?.signature && cached.signature === discoverySignature(await inspectDiscoveryFile(file))
          ? cached.view : loadView(file);
      });
    },
    async close() {
      stopped = true; controller.abort(); discoveryRound?.close(); unchangedWorkflows.clear(); clearInterval(timer); await inFlight;
      inactiveBindings.clear();
      await Promise.allSettled([...pending.values()].map(peer => peer.work));
      flushHeartbeats();
      await Promise.allSettled([...heartbeatWork]);
      lifecycleChecked.clear();
      await connections?.close();
    },
  };
}
