// Delivery to locally verified App chats. Native credentials stay in the
// App-managed process; the bridge stores only routing and receipt metadata.
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { lstat, mkdir, open, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { automaticDeliveryAfter, extractWindowUuid, listAgents, selectAgents, registerAgent, heartbeatAgent, readWorkflowProjection, sameWindowAgentIds, selectWorkflowMessages, messageMatchesSession, withProjectLock } from "./workflow.mjs";
import { composeChannelNotification, inboxTasks, selectInboxEvents } from "./channel-inbox.mjs";
import { readRecoveryPolicy, applyRecoverySettings, effectiveRecoverySettings } from "./recovery-policy.mjs";
import { recordGuardIncident } from "./guard-incidents.mjs";
import { classifyFailure } from "./terminal-activity.mjs";
import { normalizeRecoveryRules, recoveryRuleAllowed } from "./recovery-rules.mjs";

const execute = promisify(execFile);
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MODEL_ID = /^[a-z0-9][a-z0-9._:/-]{0,119}$/i;
const ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export const ANTIGRAVITY_APP_TITLE_LIMIT = 120;
export const MIN_APP_COMPACT_TOKENS = 100000;
export const MAX_APP_COMPACT_TOKENS = 1000000;
export const RECENT_APP_CHAT_LIMIT = 40;
export const RECENT_APP_CHAT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const failure = code => Object.assign(new Error(code), { code });
const read = file => readFile(file, "utf8").then(JSON.parse).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
const save = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
const validCompactTokens = value => value === null || (Number.isSafeInteger(value) && value >= MIN_APP_COMPACT_TOKENS && value <= MAX_APP_COMPACT_TOKENS);
const validStamp = value => typeof value === "string" && ISO_STAMP.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
const cleanModelId = value => typeof value === "string" && MODEL_ID.test(value) ? value : null;
const appSettingsFile = root => path.join(root, ".runtime", "antigravity-app", "settings.json");
const appCatalogFile = root => path.join(root, ".runtime", "antigravity-app", "catalog.json");
const appChatsDir = root => path.join(root, ".runtime", "antigravity-app", "chats");
const appChatFile = (root, conversationId) => path.join(appChatsDir(root), conversationId.toLowerCase() + ".json");

function customSupersededByGlobalOff(record, appSettings) {
  return appSettings?.autoCompactTokens === null
    && appSettings?.autoCompactAllRecent !== true
    && Number.isSafeInteger(appSettings?.revision) && appSettings.revision > 0
    && appSettings.revision > (Number.isSafeInteger(record?.autoCompactSettingsRevision) ? record.autoCompactSettingsRevision : 0);
}

export function effectiveAppAutoCompactTokens(binding, appSettings = null) {
  const source = binding?.autoCompactSource;
  if (source === "off") return null;
  if (source === "custom") {
    if (customSupersededByGlobalOff(binding, appSettings)) return null;
    return Number.isSafeInteger(binding?.autoCompactTokens) && validCompactTokens(binding.autoCompactTokens) ? binding.autoCompactTokens : null;
  }
  return Number.isSafeInteger(appSettings?.autoCompactTokens) && validCompactTokens(appSettings.autoCompactTokens) ? appSettings.autoCompactTokens : null;
}

export function effectiveRecentAppAutoCompactTokens(chatConfig, appSettings = null) {
  const source = chatConfig?.autoCompactSource ?? "default";
  if (source === "off") return null;
  if (source === "custom") {
    if (customSupersededByGlobalOff(chatConfig, appSettings)) return null;
    return Number.isSafeInteger(chatConfig?.autoCompactTokens) && validCompactTokens(chatConfig.autoCompactTokens) ? chatConfig.autoCompactTokens : null;
  }
  if (appSettings?.autoCompactAllRecent !== true) return null;
  return Number.isSafeInteger(appSettings?.autoCompactTokens) && validCompactTokens(appSettings.autoCompactTokens) ? appSettings.autoCompactTokens : null;
}

function autoCompactActiveAfterEnable(usage, compactEnabledAt) {
  if (!compactEnabledAt) return true;
  if (!validStamp(usage?.observedAt)) return false;
  return Date.parse(usage.observedAt) >= Date.parse(compactEnabledAt);
}

function cancelPendingCompaction(record) {
  if (record?.compaction?.pendingRequestId && record.compaction.pendingRequestId !== record.compaction.handledRequestId) {
    record.compaction = { ...record.compaction, handledRequestId: record.compaction.pendingRequestId };
  }
}

async function syncChatAutoCompact(root, conversationId, preference, deps = {}) {
  if (!UUID.test(conversationId ?? "") || !["default", "custom", "off"].includes(preference?.autoCompactSource)) return;
  const id = conversationId.toLowerCase();
  const file = appChatFile(root, id);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    const previous = await read(file);
    const nowIso = validStamp(preference.autoCompactUpdatedAt) ?? new Date((deps.now ?? Date.now)()).toISOString();
    const chat = previous ?? {
      schemaVersion: 1,
      conversationId: id,
      title: typeof preference.title === "string" && preference.title.trim() ? preference.title.trim().slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : null,
      revision: 0,
      autoCompactSource: "default",
      autoCompactTokens: null,
    };
    if (!chat.title && typeof preference.title === "string" && preference.title.trim()) {
      chat.title = preference.title.trim().slice(0, ANTIGRAVITY_APP_TITLE_LIMIT);
    }
    chat.autoCompactSource = preference.autoCompactSource;
    chat.autoCompactTokens = preference.autoCompactSource === "custom" ? preference.autoCompactTokens : null;
    chat.autoCompactUpdatedAt = nowIso;
    if (Number.isSafeInteger(preference.autoCompactSettingsRevision) && preference.autoCompactSettingsRevision >= 0) {
      chat.autoCompactSettingsRevision = preference.autoCompactSettingsRevision;
    }
    if (chat.autoCompactSource === "off") cancelPendingCompaction(chat);
    chat.updatedAt = nowIso;
    await save(file, chat);
  } finally { await release(); }
}

function newerChatAutoCompact(binding, chat) {
  if (!chat || !["default", "custom", "off"].includes(chat.autoCompactSource)) return null;
  const chatAt = validStamp(chat.autoCompactUpdatedAt);
  const bindingAt = validStamp(binding?.autoCompactUpdatedAt);
  if (binding?.autoCompactSource && bindingAt && (!chatAt || Date.parse(chatAt) <= Date.parse(bindingAt))) return null;
  if (binding?.autoCompactSource && !bindingAt && !chatAt) return null;
  return {
    autoCompactSource: chat.autoCompactSource,
    autoCompactTokens: chat.autoCompactSource === "custom" && validCompactTokens(chat.autoCompactTokens) ? chat.autoCompactTokens : null,
    autoCompactUpdatedAt: chatAt,
    ...(Number.isSafeInteger(chat.autoCompactSettingsRevision) ? { autoCompactSettingsRevision: chat.autoCompactSettingsRevision } : {}),
  };
}

function publicCompaction(compaction, usage = null) {
  const tokens = usage ? usage.tokens : (Number.isSafeInteger(compaction?.observedTokens) ? compaction.observedTokens : null);
  const compacted = usage ? usage.compacted === true : compaction?.compacted === true;
  const lastCheckpointStep = usage ? usage.lastCheckpointStep : (Number.isSafeInteger(compaction?.lastCheckpointStep) ? compaction.lastCheckpointStep : null);
  const lastCheckpointAt = usage ? usage.lastCheckpointAt : validStamp(compaction?.lastCheckpointAt);
  const model = usage?.model ?? cleanModelId(compaction?.model);
  const state = ["idle", "sending", "sent", "uncertain", "skipped"].includes(compaction?.state) ? compaction.state : "idle";
  const code = ["model_unavailable", "compaction_unconfirmed", "execution_not_idle", "compaction_unavailable"].includes(compaction?.code) ? compaction.code : null;
  const pending = Boolean(compaction?.pendingRequestId && compaction.pendingRequestId !== compaction.handledRequestId);
  if (tokens === null && !compacted && !pending && state === "idle" && !validStamp(compaction?.lastCompactedAt) && !lastCheckpointAt) return null;
  return {
    state,
    pending,
    tokens,
    compacted,
    model,
    threshold: Number.isSafeInteger(compaction?.threshold) ? compaction.threshold : null,
    lastCompactedAt: validStamp(compaction?.lastCompactedAt),
    lastCheckpointStep,
    lastCheckpointAt,
    observedAt: usage?.observedAt ?? validStamp(compaction?.observedAt),
    code,
  };
}

function normalizeAutoCompactInput(input, previous = null) {
  const hasSource = input.autoCompactSource !== undefined;
  const hasTokens = input.autoCompactTokens !== undefined;
  if (!hasSource && !hasTokens) return null;
  if (hasSource && !["default", "custom", "off"].includes(input.autoCompactSource)) throw failure("invalid_antigravity_connection");
  if (hasTokens && !validCompactTokens(input.autoCompactTokens)) throw failure("invalid_antigravity_connection");
  const source = hasSource ? input.autoCompactSource : (input.autoCompactTokens === null ? "off" : "custom");
  if (source === "custom") {
    const tokens = hasTokens ? input.autoCompactTokens : previous?.autoCompactTokens;
    if (!Number.isSafeInteger(tokens) || !validCompactTokens(tokens)) throw failure("invalid_antigravity_connection");
    return { autoCompactSource: "custom", autoCompactTokens: tokens };
  }
  return { autoCompactSource: source, autoCompactTokens: null };
}

const transcriptUsageCache = new Map();
const withinDir = (rootDir, target) => {
  const rel = path.relative(rootDir, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};

async function localTranscript(conversationId, deps, recording = "transcript.jsonl") {
  if (!UUID.test(conversationId ?? "")) return null;
  const homeDir = (deps.env ?? process.env).USERPROFILE || os.homedir();
  const brainBase = deps.antigravityBrainDir ?? path.join(homeDir, ".gemini", "antigravity", "brain");
  const brainDir = await realpath(brainBase).catch(() => null);
  if (!brainDir) return null;
  const candidate = path.join(brainDir, conversationId.toLowerCase(), ".system_generated", "logs", recording);
  let linkInfo;
  try { linkInfo = await lstat(candidate); } catch { return null; }
  if (!linkInfo.isFile() || linkInfo.isSymbolicLink()) return null;
  const resolved = await realpath(candidate).catch(() => null);
  if (!resolved || !withinDir(brainDir, resolved)) return null;
  return { resolved, candidate, linkInfo };
}

// Only recognize a command at the start of the actual input, not mentions in
// history, tool output or surrounding native context. Never cache the text.
function compactPrompt(text) {
  if (typeof text !== "string") return false;
  const prompt = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text)?.[1] ?? text;
  return /^\s*\/compact(?:\s|$)/i.test(prompt);
}

function invocationInput(event) {
  const slash = value => /^\/?compact$/i.test(value?.info?.name ?? value?.name ?? value ?? "");
  const prompts = [event?.prompt, event?.userInput, event?.input, event?.command, event?.userPrompt,
    event?.userInput?.text, event?.userInput?.content, event?.input?.prompt];
  const items = event?.items ?? event?.userInput?.items ?? event?.input?.items;
  if (slash(event?.slashCommand) || slash(event?.userInput?.slashCommand) || prompts.some(compactPrompt)
    || Array.isArray(items) && items.some(entry => slash((entry?.item ?? entry)?.slashCommand))) return "compact";
  return prompts.some(value => typeof value === "string" && value.trim()) ? "other" : null;
}

export async function readAntigravityTranscriptUsage(conversationId, deps = {}) {
  const transcript = await localTranscript(conversationId, deps);
  if (!transcript) return null;
  const { resolved } = transcript;
  let info;
  try { info = await stat(resolved); } catch { return null; }
  const version = `${info.size}:${info.mtimeMs}`;
  const cached = transcriptUsageCache.get(resolved);
  if (cached?.version === version) return cached.value;

  let handle;
  let value = null;
  try {
    handle = await open(resolved, "r");
    let lastCheckpointStep = null, lastCheckpointAt = null;
    let inputStep = null, inputKind = null, responseStep = null;
    let latestStep = null, latestTokens = null, latestModel = null, latestAt = null;
    for (const chunkLimit of [512 * 1024, 2 * 1024 * 1024]) {
      const start = Math.max(0, info.size - chunkLimit);
      const length = info.size - start;
      if (length <= 0) break;
      const buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, start);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split(/\r?\n/);
      if (start > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line || !(line.includes('"PLANNER_RESPONSE"') || line.includes('"CHECKPOINT"') || line.includes('"USER_INPUT"'))) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        const step = Number.isSafeInteger(entry?.step_index) ? entry.step_index : null;
        if (entry?.type === "PLANNER_RESPONSE" && step !== null && (responseStep === null || step > responseStep)) responseStep = step;
        if (entry?.type === "USER_INPUT" && step !== null && (inputStep === null || step > inputStep)) {
          inputStep = step;
          inputKind = compactPrompt(entry.content) ? "compact" : "other";
        } else if (entry?.type === "CHECKPOINT" && step !== null) {
          if (lastCheckpointStep === null || step > lastCheckpointStep) {
            lastCheckpointStep = step;
            lastCheckpointAt = validStamp(entry.created_at);
          }
        } else if (entry?.type === "PLANNER_RESPONSE" && step !== null && Number.isSafeInteger(entry.input_tokens)) {
          if (latestStep === null || step > latestStep) {
            const cacheRead = Number.isSafeInteger(entry.cache_read_tokens) && entry.cache_read_tokens >= 0 ? entry.cache_read_tokens : 0;
            latestStep = step;
            latestTokens = Math.max(0, entry.input_tokens) + cacheRead;
            latestModel = cleanModelId(entry.model);
            latestAt = validStamp(entry.created_at);
          }
        }
        if (latestStep !== null && lastCheckpointStep !== null) break;
      }
      if (latestStep !== null || lastCheckpointStep !== null || start === 0) break;
    }
    if (lastCheckpointStep !== null && (latestStep === null || lastCheckpointStep >= latestStep)) {
      value = { tokens: null, stepIndex: lastCheckpointStep, compacted: true, lastCheckpointStep, lastCheckpointAt,
        lastResponseStep: responseStep, checkpointCommand: inputKind === "compact" && inputStep === lastCheckpointStep - 1,
        model: latestModel, observedAt: lastCheckpointAt };
    } else if (latestStep !== null) {
      value = { tokens: latestTokens, stepIndex: latestStep, compacted: false, lastCheckpointStep, lastCheckpointAt, model: latestModel, observedAt: latestAt };
    }
    // Token-less responses and new user turns still retire a previous
    // checkpoint. Do not treat their step number as a new token sample.
    if (responseStep !== null && responseStep > (value?.stepIndex ?? -1)) {
      value = { tokens: null, stepIndex: responseStep, compacted: false, lastCheckpointStep, lastCheckpointAt };
    }
    if (inputStep !== null && inputStep > (value?.stepIndex ?? -1)) {
      value ??= { tokens: null, stepIndex: null, compacted: false, lastCheckpointStep, lastCheckpointAt };
      value.pendingInput = inputKind;
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
  transcriptUsageCache.set(resolved, { version, value });
  if (transcriptUsageCache.size > 128) transcriptUsageCache.delete(transcriptUsageCache.keys().next().value);
  return value;
}

export async function readAntigravityAppSettings(root) {
  if (!path.isAbsolute(root ?? "")) throw failure("invalid_antigravity_connection");
  const saved = await read(appSettingsFile(root));
  if (!saved) return { schemaVersion: 1, revision: 0, autoCompactTokens: null, autoCompactAllRecent: false, updatedAt: null };
  const revision = Number.isSafeInteger(saved.revision) && saved.revision >= 0 ? saved.revision : 0;
  const autoCompactTokens = Number.isSafeInteger(saved.autoCompactTokens) && validCompactTokens(saved.autoCompactTokens) ? saved.autoCompactTokens : null;
  return {
    schemaVersion: 1,
    revision,
    autoCompactTokens,
    autoCompactAllRecent: autoCompactTokens !== null && saved.autoCompactAllRecent === true,
    updatedAt: validStamp(saved.updatedAt),
  };
}

export async function configureAntigravityAppSettings(root, input, deps = {}) {
  if (!path.isAbsolute(root ?? "") || !Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0
    || !Object.hasOwn(input, "autoCompactTokens") || !validCompactTokens(input.autoCompactTokens)
    || (input.autoCompactAllRecent !== undefined && typeof input.autoCompactAllRecent !== "boolean"))
    throw failure("invalid_antigravity_connection");
  const file = appSettingsFile(root);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    const current = await readAntigravityAppSettings(root);
    if (current.revision !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    const autoCompactAllRecent = input.autoCompactTokens === null
      ? false
      : (input.autoCompactAllRecent !== undefined ? input.autoCompactAllRecent : current.autoCompactAllRecent);
    if (autoCompactAllRecent && input.autoCompactTokens !== null && typeof deps.onEnableSidecar === "function") {
      await deps.onEnableSidecar(root);
    }
    const next = {
      schemaVersion: 1,
      revision: current.revision + 1,
      autoCompactTokens: input.autoCompactTokens,
      autoCompactAllRecent,
      updatedAt: new Date((deps.now ?? Date.now)()).toISOString(),
    };
    await save(file, next);
    return { schemaVersion: 1, revision: next.revision, autoCompactTokens: next.autoCompactTokens, autoCompactAllRecent: next.autoCompactAllRecent };
  } finally { await release(); }
}

const view = (value, usage = null) => value && ({ project: value.project, agentId: value.agentId, conversationId: value.conversationId,
  title: value.title, enabled: value.enabled, autoReceive: value.autoReceive === true, revision: value.revision,
  autoWake: value.autoWake === true, recover: value.recover === true,
  autoCompactSource: ["default", "custom", "off"].includes(value.autoCompactSource) ? value.autoCompactSource : "default",
  autoCompactTokens: value.autoCompactSource === "custom" && validCompactTokens(value.autoCompactTokens) ? value.autoCompactTokens : null,
  compaction: publicCompaction(value.compaction, usage),
  recoverySettings: value.recoverySettings ?? { settingsSource: "default" }, recovery: value.recovery ?? null,
  lifecycle: value.lifecycle ?? null,
  deliveryState: value.delivery?.state ?? "none", lastSentAt: value.lastSentAt ?? null, updatedAt: value.updatedAt ?? null });

const terminationReason = reason => String(reason ?? "").trim().toUpperCase().replace(/^EXECUTOR_TERMINATION_REASON_/, "");
function safeEnum(value) {
  const reason = terminationReason(value);
  return !reason ? null : /^[A-Z0-9_]{1,64}$/.test(reason) ? reason : "NON_ENUM";
}
const hardEnds = ["ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"];
const failedEnds = [...hardEnds, "USER_CANCELED", "MAX_INVOCATIONS"];
const normalEnd = reason => ["MODEL_STOP", "NO_TOOL_CALL"].includes(terminationReason(reason));
const nativeFailure = (message, rules) => {
  const status = /\bError ([45]\d{2}), Message:/i.exec(message ?? "")?.[1];
  return classifyFailure("unknown", status ? `HTTP ${status} ${message}` : message, rules);
};

export function antigravityAppClient(env = process.env, { fetch: request = globalThis.fetch, execute: run = execute } = {}) {
  let endpoint;
  try { endpoint = new URL("http://" + env.ANTIGRAVITY_LS_ADDRESS); } catch { throw failure("antigravity_app_environment_required"); }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || !endpoint.port || endpoint.pathname !== "/"
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !env.ANTIGRAVITY_CSRF_TOKEN)
    throw failure("antigravity_app_environment_required");
  const token = env.ANTIGRAVITY_CSRF_TOKEN;
  const executionOffsets = new Map();
  const maxExecutionPages = 20;
  async function call(service, method, input) {
    let response;
    try { response = await request(new URL(service + "/" + method, endpoint), {
      method: "POST", headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": token },
      body: JSON.stringify(input), redirect: "error", signal: AbortSignal.timeout(15000),
    }); } catch { throw failure("antigravity_app_unavailable"); }
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      throw failure(method === "GetConversation" && response.status === 404 && error?.code === "not_found"
        ? "antigravity_conversation_missing" : "antigravity_app_unavailable");
    }
    try { return await response.json(); } catch { throw failure("antigravity_app_unavailable"); }
  }
  async function models() {
    const value = await call("exa.language_server_pb.LanguageServerService", "GetCascadeModelConfigData", {});
    return (Array.isArray(value.clientModelConfigs) ? value.clientModelConfigs : [])
      .filter(item => typeof item.modelId === "string" && typeof item.modelOrAlias?.model === "string")
      .map(item => ({ id: item.modelId, label: item.label || item.modelId,
        nativeModel: item.modelOrAlias.model, disabled: item.disabled === true }));
  }
  return {
    listModels: models,
    async createConversation({ cwd, model }) {
      if (!path.isAbsolute(cwd ?? "") || typeof model !== "string" || !model)
        throw failure("invalid_antigravity_create_request");
      const selected = (await models()).find(item => item.id === model && !item.disabled);
      if (!selected) throw failure("antigravity_model_unavailable");
      // Leave native initialization in charge of the App configuration.
      // CreateConversation instead fixes a minimal static config at creation.
      const created = await call("exa.language_server_pb.LanguageServerService", "StartCascade", {
        source: "CORTEX_TRAJECTORY_SOURCE_AGENT_API", workspaceUris: [pathToFileURL(path.resolve(cwd)).href],
        requestedModel: selected.nativeModel,
      });
      if (!UUID.test(created.cascadeId ?? "")) throw failure("antigravity_create_unconfirmed");
      return { id: created.cascadeId, requestedModel: model };
    },
    async renameConversation(id, title) {
      if (!UUID.test(id ?? "")) throw failure("invalid_antigravity_conversation");
      if (typeof title !== "string" || !title.trim() || title.length > ANTIGRAVITY_APP_TITLE_LIMIT)
        throw failure("invalid_antigravity_conversation_title");
      await call("exa.language_server_pb.LanguageServerService", "UpdateConversationAnnotations", {
        cascadeId: id, annotations: { title }, mergeAnnotations: true,
      });
    },
    async sendInitial(id, text, { model, messageId }) {
      if (!UUID.test(id ?? "") || !UUID.test(messageId ?? "") || typeof text !== "string" || !text || text.length > 8000)
        throw failure("invalid_antigravity_delivery");
      const selected = (await models()).find(item => item.id === model && !item.disabled);
      if (!selected) throw failure("antigravity_model_unavailable");
      await call("exa.language_server_pb.LanguageServerService", "SendUserCascadeMessage", {
        cascadeId: id, items: [{ text }], clientMessageId: messageId,
        cascadeConfig: { plannerConfig: { requestedModel: { model: selected.nativeModel },
          // The native default otherwise starts planning while MCP loads. A
          // newly assigned chat needs its tools before that first plan begins.
          toolConfig: { mcp: { nonBlockingTurnLoad: false } } } },
        // Match the native App's first-send default agent. Discovery and
        // permissions remain native; no copied MCP list or permission preset.
        customAgentSpec: { builtinAgent: { defaultAgent: { isInteractive: true, surface: "AGENT_SURFACE_HUB" } } },
      });
    },
    async focusConversation(id) {
      if (!UUID.test(id ?? "")) throw failure("invalid_antigravity_conversation");
      await call("exa.language_server_pb.LanguageServerService", "SmartFocusConversation", { cascadeId: id });
    },
    async listConversations({ pageSize = RECENT_APP_CHAT_LIMIT } = {}) {
      const limit = Number.isSafeInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, RECENT_APP_CHAT_LIMIT) : RECENT_APP_CHAT_LIMIT;
      const value = await call("product.v1.ConversationService", "ListConversations", { pageSize: limit, includeArchived: false });
      const items = Array.isArray(value.conversations) ? value.conversations : [];
      const chats = [];
      for (const item of items) {
        if (!UUID.test(item?.id ?? "") || item?.annotations?.archived === true) continue;
        // Store only sanitized title metadata; never read or retain state.summary.
        const rawTitle = typeof item.annotations?.title === "string" ? item.annotations.title.trim().slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : "";
        const runState = typeof item.state?.runState === "string" ? item.state.runState : "unknown";
        const updateTime = validStamp(item.state?.updateTime);
        chats.push({ id: item.id.toLowerCase(), title: rawTitle || null, runState, updateTime });
      }
      return chats;
    },
    async readConversation(id) {
      if (!UUID.test(id ?? "")) throw failure("invalid_antigravity_conversation");
      const value = await call("product.v1.ConversationService", "GetConversation", { conversationId: id });
      if (value.id !== id) throw failure("antigravity_conversation_mismatch");
      return { id, title: typeof value.annotations?.title === "string" ? value.annotations.title.slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : null,
        archived: value.annotations?.archived === true, runState: value.state?.runState ?? "unknown",
        updateTime: value.state?.updateTime ?? null };
    },
    async readExecution(id, rules) {
      if (!UUID.test(id ?? "")) throw failure("invalid_antigravity_conversation");
      const readFrom = async offset => {
        const value = await call("exa.language_server_pb.LanguageServerService", "GetCascadeTrajectoryExecutorMetadatas",
          { cascadeId: id, executorMetadataOffset: offset });
        return Array.isArray(value.executorMetadata) ? value.executorMetadata : [];
      };
      let offset = executionOffsets.get(id) ?? 0;
      let latest, previousAnonymousPage, page = 0;
      for (; page < maxExecutionPages; page++) {
        const entries = await readFrom(offset);
        if (!entries.length) {
          // Only an empty initial read at the cached tail implies a reset.
          // An empty continuation is the normal end of a paginated read.
          if (page === 0 && offset > 0) { offset = 0; continue; }
          break;
        }
        const tail = entries.at(-1);
        // Some servers ignore offsets and omit IDs. Compare the full page in
        // that case: different executions can share the same termination reason.
        const repeated = tail?.executionId ? tail.executionId === latest?.executionId
          : isDeepStrictEqual(entries, previousAnonymousPage);
        latest = tail;
        if (repeated) break; // Offset ignored; do not advance the cache.
        previousAnonymousPage = tail?.executionId ? undefined : entries;
        offset += entries.length;
      }
      // Re-read the last entry next time: an in-progress execution can change.
      if (latest) executionOffsets.set(id, offset - 1);
      else executionOffsets.delete(id);
      if (executionOffsets.size > 256) executionOffsets.delete(executionOffsets.keys().next().value);
      // Resume at the cached tail next poll, never wake from a partial history.
      if (page === maxExecutionPages) throw failure("antigravity_execution_incomplete");
      const reason = terminationReason(latest?.terminationReason);
      const error = latest?.executionError;
      const message = typeof error === "string" ? error.trim() : typeof error?.message === "string" ? error.message.trim() : "";
      // Never return the native request, metrics, prompts, or raw error text.
      return { executionId: typeof latest?.executionId === "string" ? latest.executionId : null,
        reason, failure: reason === "ERROR" || message ? nativeFailure(message, rules) : null };
    },
    async send(id, text) {
      if (!UUID.test(id ?? "") || typeof text !== "string" || !text || text.length > 8000) throw failure("invalid_antigravity_delivery");
      const executable = env.ANTIGRAVITY_AGENTAPI_EXE;
      if (!path.isAbsolute(executable ?? "") || !/^language_server(?:\.exe)?$/i.test(path.basename(executable)))
        throw failure("antigravity_app_environment_required");
      try { await run(executable, ["agentapi", "send-message", id, text], { env, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 }); }
      catch { throw failure("antigravity_delivery_unconfirmed"); }
    },
    async resolveModel(id, modelIdHint = null) {
      if (!UUID.test(id ?? "")) throw failure("invalid_antigravity_conversation");
      const available = (await models()).filter(item => !item.disabled);
      if (!available.length) return null;
      if (typeof modelIdHint === "string" && modelIdHint) {
        const direct = available.find(item => item.id === modelIdHint);
        if (direct) return direct.nativeModel;
      }
      try {
        const meta = await call("exa.language_server_pb.LanguageServerService", "GetCascadeTrajectoryExecutorMetadatas",
          { cascadeId: id, executorMetadataOffset: 0 });
        const latest = Array.isArray(meta.executorMetadata) ? meta.executorMetadata.at(-1) : null;
        const reason = terminationReason(latest?.terminationReason);
        if (reason === "ERROR") return null;
        const requested = latest?.cascadeConfig?.plannerConfig?.requestedModel?.model;
        const planModel = latest?.cascadeConfig?.plannerConfig?.planModel;
        const candidate = (typeof requested === "string" && requested.trim() ? requested.trim() : null)
          ?? (typeof planModel === "string" && planModel.trim() ? planModel.trim() : null);
        if (candidate && available.some(item => item.nativeModel === candidate)) return candidate;
      } catch {}
      return null;
    },
    async compact(id, { nativeModel, messageId = randomUUID() } = {}) {
      if (!UUID.test(id ?? "") || !UUID.test(messageId ?? "") || typeof nativeModel !== "string" || !nativeModel)
        throw failure("invalid_antigravity_compaction");
      await call("exa.language_server_pb.LanguageServerService", "SendUserCascadeMessage", {
        cascadeId: id,
        items: [{ item: { slashCommand: { info: { name: "compact", type: "SLASH_COMMAND_TYPE_SYSTEM", icon: "collapse_all" } } } }],
        clientMessageId: messageId,
        cascadeConfig: { plannerConfig: { requestedModel: { model: nativeModel } } },
      });
    },
  };
}

function identity(root, input) {
  if (!path.isAbsolute(root) || !PROJECT.test(input.project ?? "") || !UUID.test(input.conversationId ?? ""))
    throw failure("invalid_antigravity_connection");
  const agentId = "agy-app-" + input.conversationId.toLowerCase();
  return { project: input.project, agentId, conversationId: input.conversationId,
    file: path.join(root, ".runtime", "antigravity-app", input.project, agentId + ".json") };
}

function antigravityRecipientIds(snapshot, binding) {
  return sameWindowAgentIds(snapshot?.agents, binding.agentId, {
    windowId: binding.conversationId,
    agentType: "antigravity",
    runtime: "external",
  });
}

export function antigravityAppEvents(snapshot, binding, automaticAfter) {
  const recipients = antigravityRecipientIds(snapshot, binding);
  const excluded = Object.keys(binding.deliveries).filter(key => key.startsWith("message:")).map(key => key.slice(8));
  const messages = [];
  for (;;) {
    const page = selectWorkflowMessages(snapshot, { toAgentId: binding.agentId,
      ...(recipients.length > 1 ? { toAgentIds: recipients } : {}), includeBroadcast: false,
      excludeStaleReplyNotices: true, coalesceTaskResults: true, automaticAfter, limit: 100, excludeMessageIds: excluded });
    messages.push(...page);
    if (page.length < 100) break;
    excluded.push(...page.map(message => message.id));
  }
  return selectInboxEvents({ tasks: snapshot.tasks, messages, agentId: binding.agentId, agentIds: recipients, automaticAfter })
    .filter(event => !binding.deliveries[event.key]);
}
const eventsFor = antigravityAppEvents;

async function rememberHistoricalEvents(root, id, binding, newTaskIds = []) {
  // eventsFor already paginates all eligible IDs. One snapshot defines the
  // enable boundary; later arrivals remain new mail, never another migration lap.
  const events = await readWorkflowProjection(root, id.project, state => eventsFor(state, binding), { metadataOnly: true });
  // A worker may already have replied between dispatch and this snapshot.
  for (const event of events) {
    if (!newTaskIds.includes(event.taskId)) binding.deliveries[event.key] = { state: "historical" };
  }
}

// Project binding locks alone cannot serialize first use of one chat in two projects.
async function withAppCreationLock(root, id, create) {
  const base = path.join(root, ".runtime", "antigravity-app");
  await mkdir(base, { recursive: true });
  const release = await acquireDirectoryLock(path.join(base, "." + id.agentId + ".lock"));
  try { return await create(); } finally { await release(); }
}

async function discoverAppConversation(root, conversationId, deps) {
  const [catalog, chat] = await Promise.all([readAntigravityAppCatalog(root, deps), read(appChatFile(root, conversationId))]);
  const entry = catalog.chats.find(item => item.conversationId === conversationId);
  if (!appChatAvailable(chat, entry && catalog.updatedAt)) return null;
  if (entry) return { id: conversationId, title: entry.title };
  // The Sidecar catalog is bounded. Check exact local recording metadata only;
  // neither a saved preference nor an agent registration proves a chat exists.
  for (const recording of ["transcript.jsonl", "transcript_full.jsonl"]) {
    const file = await localTranscript(conversationId, deps, recording);
    if (file && file.linkInfo.size > 0 && file.linkInfo.nlink === 1 && !path.relative(file.candidate, file.resolved))
      return { id: conversationId, title: null };
  }
  return null;
}

function autoBindingStatus(id, binding, created = false) {
  if (binding.project !== id.project || binding.agentId !== id.agentId || binding.conversationId?.toLowerCase() !== id.conversationId)
    return { state: "unavailable" };
  const { project, enabled, autoReceive, autoWake, revision } = view(binding);
  const flags = { project, enabled, autoReceive, autoWake, revision };
  if (!enabled || !autoReceive || !autoWake) return { state: "disabled", ...flags };
  if (["deleted", "archived"].includes(binding.lifecycle?.state)) return { state: "unavailable" };
  return { state: created ? "auto_bound" : "already_bound", ...flags };
}

// Only a first binding may be inferred. Never impersonate a native command,
// reconnect a disabled chat, or change any of its saved delivery preferences.
export async function ensureAntigravityAutoWakeBinding(root, input, deps = {}) {
  try {
    const { agentId, project, agentType } = input;
    if (agentType !== undefined && agentType !== "antigravity") return null;
    const conversationId = agentId?.startsWith("agy-app-") && agentId.slice(8);
    if (!UUID.test(conversationId) || conversationId !== conversationId.toLowerCase()) return null;
    const id = identity(root, { project, conversationId });
    if (agentType === undefined) {
      const agent = (await listAgents(root, project)).find(row => row.agentId === agentId);
      if (agent?.agentType !== "antigravity" || agent.runtime !== "external") return null;
    }
    // The common refresh path is read-only and does not scan other projects.
    const saved = await read(id.file);
    if (saved) return autoBindingStatus(id, saved);
    return await withAppCreationLock(root, id, async () => {
      const bindings = await rawAppConnections(root, null, agentId);
      const current = bindings.find(row => row.project === project);
      if (current) return autoBindingStatus(id, current);
      if (bindings.length) return { state: "bound_other_project", boundProject: bindings[0].project, requestedProject: project };
      const native = await discoverAppConversation(root, conversationId, deps);
      if (!native) return { state: "unavailable" };
      const binding = await writeAppConnection(root, id, {
        project, conversationId, expectedRevision: 0, enabled: true, autoReceive: true, autoWake: true, skipUnread: true,
      }, deps, { native, newTaskIds: input.newTaskIds });
      return autoBindingStatus(id, binding, true);
    });
  } catch { return { state: "unavailable" }; }
}

export async function connectAntigravityApp(root, input, deps = {}) {
  const env = deps.env ?? process.env;
  // Explicit connects and rebinds still require the exact native command identity.
  if (!env.ANTIGRAVITY_CONVERSATION_ID || input.conversationId !== env.ANTIGRAVITY_CONVERSATION_ID)
    throw failure("antigravity_current_conversation_required");
  const id = identity(root, input);
  if (typeof input.enabled !== "boolean" || input.autoReceive !== undefined && typeof input.autoReceive !== "boolean"
    || ["autoWake", "recover", "skipUnread"].some(key => input[key] !== undefined && typeof input[key] !== "boolean")
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw failure("invalid_antigravity_connection");
  const write = () => writeAppConnection(root, id, input, deps);
  return input.expectedRevision === 0 ? withAppCreationLock(root, id, write) : write();
}

async function writeAppConnection(root, id, input, deps, discovered = null) {
  await mkdir(path.dirname(id.file), { recursive: true });
  const release = await acquireDirectoryLock(id.file + ".lock");
  try {
    const previous = await read(id.file);
    if ((previous?.revision ?? 0) !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    if (previous?.conversationId && previous.conversationId !== id.conversationId) throw failure("antigravity_conversation_mismatch");
    const isNew = !previous;
    const binding = previous ?? { schemaVersion: 1, project: id.project, agentId: id.agentId, conversationId: id.conversationId, deliveries: {} };
    const nextAutoReceive = input.autoReceive !== undefined ? input.autoReceive : (isNew && input.enabled ? true : binding.autoReceive === true);
    const nextAutoWake = input.autoWake !== undefined ? input.autoWake : (isNew && input.enabled ? true : binding.autoWake === true);
    const nextRecover = input.recover !== undefined ? input.recover : binding.recover === true;
    const autoCompact = normalizeAutoCompactInput(input, previous);
    if (input.enabled) {
      // The created-chat helper has checked the creation receipt and cwd. Its
      // native Hook has current-turn identity but no Sidecar RPC credentials.
      // Do not invent a native read receipt or copy another process's credentials.
      const nativeHook = deps.nativeHook;
      if (nativeHook && (nativeHook.hookEventName !== "PreInvocation" || nativeHook.conversationId !== id.conversationId))
        throw failure("antigravity_current_conversation_required");
      const native = discovered?.native ?? (nativeHook ? null
        : await (deps.client ?? antigravityAppClient(deps.env ?? process.env)).readConversation(id.conversationId));
      if (native && (native.id !== id.conversationId || native.archived)) throw failure("antigravity_conversation_unavailable");
      const agent = (await listAgents(root, id.project)).find(agent => agent.agentId === id.agentId);
      if (agent && (agent.agentType !== "antigravity" || agent.runtime !== "external")) throw failure("antigravity_agent_mismatch");
      if (!agent) await registerAgent(root, { project: id.project, agentId: id.agentId, agentType: "antigravity", runtime: "external",
        displayName: native?.title || id.agentId, status: "available" });
      // By default enabling preserves recent unread mail (<24h); only explicit skipUnread marks it historical.
      if (input.skipUnread === true && (!previous?.enabled || nextAutoReceive && previous?.autoReceive !== true
        || nextAutoWake && previous?.autoWake !== true)) await rememberHistoricalEvents(root, id, binding, discovered?.newTaskIds);
      if (native) binding.title = native.title;
      // Creation already installed these once, before sending the first turn.
      if (!nativeHook) {
        if (nextAutoReceive || nextAutoWake || nextRecover
          || autoCompact?.autoCompactSource === "custom")
          await installAntigravityAppInboxHooks(root, input, deps);
        await installAntigravityAppService(root, deps);
      }
    }
    binding.enabled = input.enabled;
    if (input.autoReceive !== undefined || isNew && input.enabled) binding.autoReceive = nextAutoReceive;
    if (input.autoWake !== undefined || isNew && input.enabled) binding.autoWake = nextAutoWake;
    if (input.recover !== undefined) binding.recover = input.recover;
    if (autoCompact) {
      const appSettings = await readAntigravityAppSettings(root);
      const compactAt = new Date((deps.now ?? Date.now)()).toISOString();
      binding.autoCompactSource = autoCompact.autoCompactSource;
      binding.autoCompactTokens = autoCompact.autoCompactTokens;
      binding.autoCompactUpdatedAt = compactAt;
      binding.autoCompactSettingsRevision = appSettings.revision;
      if (autoCompact.autoCompactSource === "off") cancelPendingCompaction(binding);
      await syncChatAutoCompact(root, id.conversationId, {
        autoCompactSource: binding.autoCompactSource,
        autoCompactTokens: binding.autoCompactTokens,
        autoCompactUpdatedAt: compactAt,
        autoCompactSettingsRevision: appSettings.revision,
        title: binding.title,
      }, deps);
    } else {
      const chat = await read(appChatFile(root, id.conversationId));
      const inherited = newerChatAutoCompact(previous, chat);
      if (inherited) {
        binding.autoCompactSource = inherited.autoCompactSource;
        binding.autoCompactTokens = inherited.autoCompactTokens;
        if (inherited.autoCompactUpdatedAt) binding.autoCompactUpdatedAt = inherited.autoCompactUpdatedAt;
        if (inherited.autoCompactSettingsRevision !== undefined) binding.autoCompactSettingsRevision = inherited.autoCompactSettingsRevision;
        if (inherited.autoCompactSource === "off") cancelPendingCompaction(binding);
      }
    }
    if (input.enabled) binding.lifecycle = { state: "available", checkedAt: new Date().toISOString() };
    binding.revision = input.expectedRevision + 1;
    binding.updatedAt = new Date().toISOString();
    await save(id.file, binding);
    return view(binding);
  } finally { await release(); }
}

// Settings may be edited in the panel, but cannot create or rebind an identity.
export async function configureAntigravityApp(root, input, deps = {}) {
  const id = identity(root, input);
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
    || ["autoReceive", "autoWake", "recover", "compactNow", "skipUnread"].some(key => input[key] !== undefined && typeof input[key] !== "boolean")
    || input.intervalSeconds !== undefined && (!Number.isSafeInteger(input.intervalSeconds) || input.intervalSeconds < 1 || input.intervalSeconds > 3600)
    || input.maxMinutes !== undefined && (!Number.isSafeInteger(input.maxMinutes) || input.maxMinutes < 0 || input.maxMinutes > 120))
    throw failure("invalid_antigravity_connection");
  const release = await acquireDirectoryLock(id.file + ".lock");
  try {
    const binding = await read(id.file);
    if (!binding?.enabled) throw failure("antigravity_connection_disabled");
    if (binding.revision !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    const autoCompact = normalizeAutoCompactInput(input, binding);
    const policy = await readRecoveryPolicy(root);
    const settings = applyRecoverySettings(binding.recoverySettings ?? { settingsSource: "default" }, input, policy);
    if (input.skipUnread === true && ["autoReceive", "autoWake"].some(key => input[key] === true && !binding[key]))
      await rememberHistoricalEvents(root, id, binding);
    for (const key of ["autoReceive", "autoWake", "recover"]) if (input[key] !== undefined) binding[key] = input[key];
    const appSettings = await readAntigravityAppSettings(root);
    const nowMs = (deps.now ?? Date.now)();
    const nowIso = new Date(nowMs).toISOString();
    if (autoCompact) {
      binding.autoCompactSource = autoCompact.autoCompactSource;
      binding.autoCompactTokens = autoCompact.autoCompactTokens;
      binding.autoCompactUpdatedAt = nowIso;
      binding.autoCompactSettingsRevision = appSettings.revision;
      if (autoCompact.autoCompactSource === "off" && input.compactNow !== true) cancelPendingCompaction(binding);
      await syncChatAutoCompact(root, id.conversationId, {
        autoCompactSource: binding.autoCompactSource,
        autoCompactTokens: binding.autoCompactTokens,
        autoCompactUpdatedAt: nowIso,
        autoCompactSettingsRevision: appSettings.revision,
        title: binding.title,
      }, deps);
    }
    if (input.compactNow === true) {
      binding.compaction = { ...(binding.compaction ?? {}), pendingRequestId: randomUUID(), requestedAt: nowIso };
      const staleSending = binding.compaction.state === "sending" && validStamp(binding.compaction.attemptedAt)
        && nowMs - Date.parse(binding.compaction.attemptedAt) >= STALE_COMPACTION_SENDING_MS;
      if (binding.compaction.state === "skipped" || binding.compaction.state === "uncertain" || staleSending) {
        binding.compaction.state = "idle";
        binding.compaction.code = null;
      }
    }
    if (binding.autoReceive || binding.autoWake || binding.recover || binding.autoCompactSource === "custom" || input.compactNow === true)
      await installAntigravityAppInboxHooks(root, input, deps);
    await installAntigravityAppService(root, deps);
    binding.recoverySettings = settings;
    if (input.recover === false) binding.recovery = { state: "disabled" };
    binding.revision++; binding.updatedAt = new Date().toISOString();
    await save(id.file, binding);
    return { ...view(binding), effectiveAutoCompactTokens: effectiveAppAutoCompactTokens(binding, appSettings) };
  } finally { await release(); }
}

export async function getAntigravityAppConnection(root, input) {
  const id = identity(root, input);
  const [raw, chat, policy, appSettings] = await Promise.all([
    read(id.file),
    read(appChatFile(root, id.conversationId)),
    readRecoveryPolicy(root),
    readAntigravityAppSettings(root),
  ]);
  if (!raw) return null;
  const chatPref = newerChatAutoCompact(raw, chat);
  const effectiveRaw = chatPref ? { ...raw, ...chatPref } : raw;
  const value = view(effectiveRaw);
  return { ...value, effectiveRecovery: effectiveRecoverySettings(value.recoverySettings, policy).effective,
    effectiveAutoCompactTokens: effectiveAppAutoCompactTokens(effectiveRaw, appSettings) };
}

async function appHeartbeat(root, now = Date.now) {
  const service = await read(path.join(root, ".runtime", "antigravity-app", "service.json"));
  const checkedAt = typeof service?.checkedAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(service.checkedAt)
    && Number.isFinite(Date.parse(service.checkedAt)) ? service.checkedAt : null;
  const age = now() - Date.parse(checkedAt);
  return { recent: age >= 0 && age < 45000, checkedAt };
}

export async function getAntigravityAppServiceStatus(root, deps = {}) {
  if (!path.isAbsolute(root ?? "")) throw failure("invalid_antigravity_connection");
  return appHeartbeat(root, deps.now);
}

function sanitizeRecentCatalogEntries(items, nowMs) {
  if (!Array.isArray(items)) return [];
  const cutoff = nowMs - RECENT_APP_CHAT_MAX_AGE_MS;
  const deduped = new Map();
  for (const item of items) {
    if (item?.archived === true) continue;
    const rawId = item?.conversationId ?? item?.id;
    if (!UUID.test(rawId ?? "")) continue;
    const updateTime = validStamp(item.updateTime);
    if (!updateTime || Date.parse(updateTime) < cutoff) continue;
    const conversationId = rawId.toLowerCase();
    const rawTitle = typeof item.title === "string" ? item.title.trim().slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : "";
    const runState = ["RUN_STATE_IDLE", "RUN_STATE_RUNNING", "RUN_STATE_WAITING_FOR_USER"].includes(item.runState) ? item.runState : "unknown";
    const existing = deduped.get(conversationId);
    if (!existing || Date.parse(updateTime) > Date.parse(existing.updateTime)) {
      deduped.set(conversationId, { conversationId, title: rawTitle || null, runState, updateTime });
    }
  }
  return [...deduped.values()]
    .sort((a, b) => Date.parse(b.updateTime) - Date.parse(a.updateTime) || a.conversationId.localeCompare(b.conversationId))
    .slice(0, RECENT_APP_CHAT_LIMIT);
}

export async function saveAntigravityAppCatalog(root, items, deps = {}) {
  if (!path.isAbsolute(root ?? "")) throw failure("invalid_antigravity_connection");
  const nowMs = (deps.now ?? Date.now)();
  const chats = sanitizeRecentCatalogEntries(items, nowMs);
  const file = appCatalogFile(root);
  const previous = await read(file);
  if (previous && JSON.stringify(previous.chats) === JSON.stringify(chats)) {
    return { updatedAt: validStamp(previous.updatedAt), chats, written: false };
  }
  await mkdir(path.dirname(file), { recursive: true });
  const updatedAt = new Date(nowMs).toISOString();
  await save(file, { schemaVersion: 1, updatedAt, chats });
  return { updatedAt, chats, written: true };
}

export async function readAntigravityAppCatalog(root, deps = {}) {
  if (!path.isAbsolute(root ?? "")) throw failure("invalid_antigravity_connection");
  const nowMs = (deps.now ?? Date.now)();
  const saved = await read(appCatalogFile(root));
  if (!saved) return { updatedAt: null, chats: [] };
  return { updatedAt: validStamp(saved.updatedAt), chats: sanitizeRecentCatalogEntries(saved.chats, nowMs) };
}

function recentChatView(conversationId, saved, catalogEntry, appSettings, usage, service) {
  const autoCompactSource = ["default", "custom", "off"].includes(saved?.autoCompactSource) ? saved.autoCompactSource : "default";
  const autoCompactTokens = autoCompactSource === "custom" && validCompactTokens(saved?.autoCompactTokens) ? saved.autoCompactTokens : null;
  const title = catalogEntry?.title ?? (typeof saved?.title === "string" && saved.title.trim() ? saved.title.trim().slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : null);
  const updateTime = catalogEntry?.updateTime ?? null;
  const updatedAt = updateTime ?? validStamp(saved?.updatedAt) ?? usage?.observedAt ?? null;
  return {
    conversationId,
    title,
    revision: Number.isSafeInteger(saved?.revision) && saved.revision >= 0 ? saved.revision : 0,
    autoCompactSource,
    autoCompactTokens,
    effectiveAutoCompactTokens: effectiveRecentAppAutoCompactTokens(saved, appSettings),
    compaction: publicCompaction(saved?.compaction, usage),
    runState: catalogEntry?.runState ?? saved?.lifecycle?.runState ?? null,
    updateTime,
    updatedAt,
    serviceOnline: service.recent,
  };
}

export async function configureAntigravityAppChat(root, input, deps = {}) {
  if (!path.isAbsolute(root ?? "") || !UUID.test(input?.conversationId ?? "")
    || !Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0
    || (input.compactNow !== undefined && typeof input.compactNow !== "boolean"))
    throw failure("invalid_antigravity_connection");
  const conversationId = input.conversationId.toLowerCase();
  const hasCompactChange = input.autoCompactSource !== undefined || input.autoCompactTokens !== undefined;
  if (!hasCompactChange && input.compactNow !== true) throw failure("invalid_antigravity_connection");
  const file = appChatFile(root, conversationId);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    const previous = await read(file);
    if ((previous?.revision ?? 0) !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    const autoCompact = normalizeAutoCompactInput(input, previous);
    const nowMs = (deps.now ?? Date.now)();
    const nowIso = new Date(nowMs).toISOString();
    const [catalog, appSettings] = await Promise.all([readAntigravityAppCatalog(root, deps), readAntigravityAppSettings(root)]);
    const catalogEntry = catalog.chats.find(item => item.conversationId === conversationId) ?? null;
    const chat = previous ?? {
      schemaVersion: 1,
      conversationId,
      title: catalogEntry?.title ?? null,
      revision: 0,
      autoCompactSource: "default",
      autoCompactTokens: null,
    };
    if (catalogEntry?.title) chat.title = catalogEntry.title;
    if (autoCompact) {
      chat.autoCompactSource = autoCompact.autoCompactSource;
      chat.autoCompactTokens = autoCompact.autoCompactTokens;
      chat.autoCompactUpdatedAt = nowIso;
      chat.autoCompactSettingsRevision = appSettings.revision;
      if (autoCompact.autoCompactSource === "off" && input.compactNow !== true) cancelPendingCompaction(chat);
    }
    if (input.compactNow === true) {
      chat.compaction = { ...(chat.compaction ?? {}), pendingRequestId: randomUUID(), requestedAt: nowIso };
      const staleSending = chat.compaction.state === "sending" && validStamp(chat.compaction.attemptedAt)
        && nowMs - Date.parse(chat.compaction.attemptedAt) >= STALE_COMPACTION_SENDING_MS;
      if (chat.compaction.state === "skipped" || chat.compaction.state === "uncertain" || staleSending) {
        chat.compaction.state = "idle";
        chat.compaction.code = null;
      }
    }
    if ((chat.autoCompactSource === "custom" || input.compactNow === true) && typeof deps.onEnableSidecar === "function") {
      await deps.onEnableSidecar(root);
    }
    chat.revision = (previous?.revision ?? 0) + 1;
    chat.updatedAt = nowIso;
    await save(file, chat);
    const service = await appHeartbeat(root, deps.now);
    return recentChatView(conversationId, chat, catalogEntry, appSettings, null, service);
  } finally { await release(); }
}

function appChatAvailable(saved, catalogUpdatedAt) {
  const state = saved?.lifecycle?.state;
  if (state !== "archived") return state !== "deleted";
  const checked = validStamp(saved.lifecycle.checkedAt);
  return Boolean(validStamp(catalogUpdatedAt) && (!checked || Date.parse(catalogUpdatedAt) > Date.parse(checked)));
}

export async function listAntigravityAppRecentChats(root, { includeUsage = false, connectedIds = [], now = Date.now } = {}, deps = {}) {
  if (!path.isAbsolute(root ?? "")) throw failure("invalid_antigravity_connection");
  const excluded = new Set((Array.isArray(connectedIds) ? connectedIds : []).filter(id => typeof id === "string").map(id => id.toLowerCase()));
  const [catalog, appSettings, service, savedFiles] = await Promise.all([
    readAntigravityAppCatalog(root, { now }),
    readAntigravityAppSettings(root),
    appHeartbeat(root, now),
    readdir(appChatsDir(root)).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)),
  ]);
  const savedById = new Map();
  for (const name of savedFiles.filter(name => name.endsWith(".json") && UUID.test(name.slice(0, -5)))) {
    const value = await read(path.join(appChatsDir(root), name));
    const id = name.slice(0, -5).toLowerCase();
    if (value && value.conversationId?.toLowerCase() === id) savedById.set(id, value);
  }
  const catalogById = new Map(catalog.chats.map(item => [item.conversationId, item]));
  const ids = new Set();
  for (const item of catalog.chats) {
    if (excluded.has(item.conversationId)) continue;
    const saved = savedById.get(item.conversationId);
    if (!appChatAvailable(saved, catalog.updatedAt)) continue;
    ids.add(item.conversationId);
  }
  for (const [id, saved] of savedById) {
    if (excluded.has(id) || ids.has(id)) continue;
    if (["archived", "deleted"].includes(saved?.lifecycle?.state)) continue;
    const pending = Boolean(saved.compaction?.pendingRequestId && saved.compaction.pendingRequestId !== saved.compaction.handledRequestId);
    if (saved.autoCompactSource === "custom" || pending || ["sent", "uncertain", "skipped"].includes(saved.compaction?.state)) {
      ids.add(id);
    }
  }
  const readUsage = deps.readTranscriptUsage ?? readAntigravityTranscriptUsage;
  const rows = await Promise.all([...ids].map(async id => {
    const saved = savedById.get(id) ?? null;
    const catalogEntry = catalogById.get(id) ?? null;
    const usage = includeUsage ? await readUsage(id, deps).catch(() => null) : null;
    return recentChatView(id, saved, catalogEntry, appSettings, usage, service);
  }));
  return rows
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.conversationId.localeCompare(b.conversationId))
    .slice(0, RECENT_APP_CHAT_LIMIT);
}

export async function appWakeHint(root, message) {
  const conversationId = typeof message?.toAgentId === "string" && message.toAgentId.startsWith("agy-app-")
    ? message.toAgentId.slice(8) : extractWindowUuid(message?.toAgentId);
  if (!conversationId) return null;
  const id = identity(root, { project: message.project, conversationId });
  const binding = await read(id.file);
  if (binding?.enabled !== true || binding.autoWake !== true || binding.project !== id.project
    || id.agentId !== binding.agentId || binding.conversationId?.toLowerCase() !== id.conversationId
    || ["archived", "deleted"].includes(binding.lifecycle?.state) || (await appHeartbeat(root)).recent) return null;
  return "Queued. No recent agy App service heartbeat. Open the App and check the receipt before resending.";
}

// Read the existing local receipts only. Inspecting diagnostics never contacts
// the App, starts a sidecar, reads messages or sends a model request.
export async function getAntigravityAppDiagnostics(root, input, deps = {}) {
  const id = identity(root, input), binding = await read(id.file);
  if (!binding || binding.project !== id.project || binding.agentId !== id.agentId || binding.conversationId !== id.conversationId)
    throw failure("antigravity_connection_unavailable");
  const stamp = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
  const choice = (value, allowed) => allowed.includes(value) ? value : null;
  const service = await appHeartbeat(root, deps.now);
  const recovery = binding.recovery, delivery = binding.delivery;
  const [policy, appSettings] = await Promise.all([readRecoveryPolicy(root), readAntigravityAppSettings(root)]);
  const resolved = effectiveRecoverySettings(binding.recoverySettings ?? { settingsSource: "default" }, policy);
  const compactSource = ["default", "custom", "off"].includes(binding.autoCompactSource) ? binding.autoCompactSource : "default";
  const compactView = publicCompaction(binding.compaction);
  return {
    project: id.project, conversationId: id.conversationId, connected: binding.enabled === true,
    service,
    native: { state: choice(binding.lifecycle?.state, ["available", "archived", "deleted"]),
      runState: choice(binding.lifecycle?.runState, ["RUN_STATE_IDLE", "RUN_STATE_RUNNING", "RUN_STATE_WAITING_FOR_USER"]),
      checkedAt: stamp(binding.lifecycle?.checkedAt) },
    recovery: { enabled: binding.recover === true, settingsSource: resolved.settingsSource,
      effectiveSettings: { intervalSeconds: resolved.effective.intervalSeconds, maxMinutes: resolved.effective.maxMinutes },
      state: choice(recovery?.state, ["disabled", "watching", "waiting", "stopped", "sent", "uncertain"]),
      code: choice(recovery?.code, ["recovery_rule_disabled", "recovery_limit_reached", "native_execution_changed",
        "blocked", "rejected", "unknown", "transient", "ERROR", "USER_CANCELED", "MAX_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED", "UNKNOWN", "COMPACTED"]),
      category: choice(recovery?.failure?.category, ["rate_limit", "capacity", "connection", "server", "request", "session", "custom"]),
      policyCode: recovery?.state === "stopped" && recovery.code === "blocked"
        ? choice(binding.nativeActivity?.policyCode, ["cyber_policy", "misalignment_policy", "content_filter", "safety_policy", "policy_violation"]) : null,
      attempts: Number.isSafeInteger(recovery?.attempts) && recovery.attempts >= 0 ? recovery.attempts : null,
      firstFailureAt: stamp(recovery?.firstFailureAt), failureAt: stamp(recovery?.failureAt), nextAttemptAt: stamp(recovery?.nextAttemptAt) },
    compaction: {
      source: compactSource,
      effectiveTokens: effectiveAppAutoCompactTokens(binding, appSettings),
      state: compactView?.state ?? "idle",
      pending: compactView?.pending === true,
      tokens: compactView?.tokens ?? null,
      compacted: compactView?.compacted === true,
      lastCompactedAt: compactView?.lastCompactedAt ?? null,
      lastCheckpointAt: compactView?.lastCheckpointAt ?? null,
      code: compactView?.code ?? null,
    },
    delivery: delivery ? { state: choice(delivery.state, ["sending", "sent", "uncertain", "resolved"]), at: stamp(delivery.at),
      kind: delivery.via === "recovery" ? "recovery" : delivery.via === "hook" ? "in_turn" : "notification" } : null,
  };
}

// Called only after the session reader has matched an authorized recording.
// A registration can exist without a binding. Never infer receipt from activity
// or from the last notification, which can belong to a different message.
export async function antigravitySessionStatus(root, conversationId, messageId) {
  if (!UUID.test(conversationId)) throw failure("invalid_antigravity_connection");
  root = await realpath(root);
  const base = path.join(root, ".runtime", "antigravity-app");
  const result = { title: null, nativeRunState: null, nativeCheckedAt: null, projects: [], partial: false };
  function observe(lifecycle) {
    const at = validStamp(lifecycle?.checkedAt);
    if (at && (!result.nativeCheckedAt || Date.parse(at) > Date.parse(result.nativeCheckedAt))
      && ["RUN_STATE_IDLE", "RUN_STATE_RUNNING", "RUN_STATE_WAITING_FOR_USER"].includes(lifecycle.runState)) {
      result.nativeCheckedAt = at;
      result.nativeRunState = lifecycle.runState;
    }
  }
  async function present(file) {
    const info = await lstat(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    if (!info) return false;
    if (!info.isFile() || info.nlink !== 1 || path.relative(file, await realpath(file))) throw failure("invalid_antigravity_connection");
    return true;
  }
  try {
    const file = appChatFile(root, conversationId);
    const chat = await present(file) && await read(file);
    if (chat?.conversationId?.toLowerCase() === conversationId) {
      result.title = chat.title;
      observe(chat.lifecycle);
    }
    if (await present(appCatalogFile(root))) {
      const catalog = await readAntigravityAppCatalog(root);
      const item = catalog.chats.find(row => row.conversationId === conversationId);
      if (item) {
        result.title = item.title ?? result.title;
        observe({ runState: item.runState, checkedAt: catalog.updatedAt });
      }
    }
  } catch { result.partial = true; }
  const projects = new Set();
  for (const dir of [root, base]) {
    try {
      for (const entry of await readdir(dir, { withFileTypes: true }))
        if (entry.isDirectory() && PROJECT.test(entry.name)) projects.add(entry.name);
    } catch (error) { if (error.code !== "ENOENT") result.partial = true; }
  }
  for (const project of [...projects].sort()) {
    const { agentId, file } = identity(root, { project, conversationId });
    let binding = null, bindingState = "unbound";
    try {
      if (await present(file)) {
        const value = await read(file);
        if (value?.project !== project || value.agentId !== agentId || value.conversationId?.toLowerCase() !== conversationId
          || typeof value.enabled !== "boolean") throw failure("invalid_antigravity_connection");
        binding = value;
        bindingState = value.enabled ? "enabled" : "disabled";
        result.title ??= value.title;
        observe(value.lifecycle);
      }
    } catch { result.partial = true; bindingState = "unknown"; }
    let agent, message;
    try {
      if (await present(path.join(root, project, "workflow-state.json"))) {
        ({ agent, message } = await readWorkflowProjection(root, project, state => {
          const [owner] = selectAgents(state.agents.filter(row => row?.agentId === agentId && row.project === project));
          if (owner && (owner.agentType !== "antigravity" || owner.runtime !== "external")) throw failure("antigravity_agent_mismatch");
          if (!owner && !binding) return {};
          const recipients = new Set(sameWindowAgentIds(state.agents, agentId, { windowId: conversationId, agentType: "antigravity", runtime: "external" }));
          const direct = state.messages.findLast(row => recipients.has(row?.toAgentId) && row.project === project
            && messageMatchesSession(row, conversationId) && (!messageId || row.id === messageId));
          return { agent: owner, message: direct };
        }, { metadataOnly: true, readOnlySelection: true }));
      }
    } catch { result.partial = true; }
    if (!agent && !binding) continue;
    const delivery = message && binding?.deliveries?.["message:" + message.id];
    const status = value => ["available", "degraded", "unavailable"].includes(value) ? value : null;
    result.projects.push({
      project, agentId, revision: Number.isSafeInteger(binding?.revision) ? binding.revision : null,
      agentStatus: status(agent?.status), effectiveStatus: status(agent?.effectiveStatus),
      stale: agent?.stale ?? null, lastSeenAt: validStamp(agent?.lastSeenAt), bindingState,
      autoReceive: binding && binding.enabled && binding.autoReceive === true,
      autoWake: binding && binding.enabled && binding.autoWake === true,
      recover: binding && binding.enabled && binding.recover === true,
      messageId: typeof message?.id === "string" && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(message.id) ? message.id : null,
      createdAt: validStamp(message?.createdAt), inboxStatus: ["unread", "acked"].includes(message?.status) ? message.status : null,
      ackedAt: validStamp(message?.ackedAt), ackedBy: message?.ackedBy === agentId ? agentId : null,
      deliveryState: bindingState === "unknown" ? null : !delivery ? "none"
        : ["historical", "sending", "sent", "uncertain"].includes(delivery.state) ? delivery.state : null,
      deliveryAt: validStamp(delivery?.at),
    });
  }
  return result;
}

async function rawAppConnections(root, project, agentId = null) {
  if (!path.isAbsolute(root) || project !== null && !PROJECT.test(project)) throw failure("invalid_antigravity_connection");
  const base = path.join(root, ".runtime", "antigravity-app");
  const entries = project === null
    ? (await readdir(base, { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)))
      .filter(entry => entry.isDirectory() && PROJECT.test(entry.name)).map(entry => entry.name)
    : [project];
  const rawConnections = [];
  for (const name of entries) {
    const folder = path.join(base, name);
    const files = await readdir(folder).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
    for (const file of files.filter(file => file.startsWith("agy-app-") && file.endsWith(".json") && UUID.test(file.slice(8, -5)))) {
      if (agentId && file !== agentId + ".json") continue;
      const value = await read(path.join(folder, file));
      if (!value || value.project !== name || value.agentId !== file.slice(0, -5) ||
          value.agentId !== "agy-app-" + value.conversationId?.toLowerCase()) throw failure("antigravity_connection_unavailable");
      rawConnections.push(value);
    }
  }
  return rawConnections;
}

export async function listAntigravityAppConnections(root, { project = null, includeUsage = false } = {}, deps = {}) {
  const rawConnections = await rawAppConnections(root, project);
  const [policy, appSettings, service] = await Promise.all([
    rawConnections.length ? readRecoveryPolicy(root) : null,
    readAntigravityAppSettings(root),
    appHeartbeat(root),
  ]);
  const readUsage = deps.readTranscriptUsage ?? readAntigravityTranscriptUsage;
  const rows = await Promise.all(rawConnections.map(async raw => {
    const [usage, chat] = await Promise.all([
      includeUsage && raw.enabled ? readUsage(raw.conversationId, deps).catch(() => null) : null,
      read(appChatFile(root, raw.conversationId)),
    ]);
    const chatPref = newerChatAutoCompact(raw, chat);
    const effectiveRaw = chatPref ? { ...raw, ...chatPref } : raw;
    const item = view(effectiveRaw, usage);
    return {
      ...item,
      effectiveRecovery: effectiveRecoverySettings(item.recoverySettings, policy).effective,
      effectiveAutoCompactTokens: effectiveAppAutoCompactTokens(effectiveRaw, appSettings),
      serviceOnline: service.recent,
    };
  }));
  return rows.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.agentId.localeCompare(b.agentId));
}

// Disconnecting changes only this saved connection. It neither stops the App
// conversation nor acknowledges messages or changes its assigned work.
export async function disconnectAntigravityApp(root, input) {
  const id = identity(root, input);
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw failure("invalid_antigravity_connection");
  if (!await read(id.file)) throw failure("antigravity_connection_unavailable");
  const release = await acquireDirectoryLock(id.file + ".lock");
  try {
    const binding = await read(id.file);
    if (binding?.revision !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    binding.enabled = false;
    binding.revision++;
    binding.updatedAt = new Date().toISOString();
    await save(id.file, binding);
    if (["off", "custom"].includes(binding.autoCompactSource)) {
      await syncChatAutoCompact(root, id.conversationId, {
        autoCompactSource: binding.autoCompactSource,
        autoCompactTokens: binding.autoCompactTokens,
        autoCompactUpdatedAt: binding.autoCompactUpdatedAt ?? binding.updatedAt,
        autoCompactSettingsRevision: binding.autoCompactSettingsRevision,
        title: binding.title,
      });
    }
    return view(binding);
  } finally { await release(); }
}

// Called with the project lock held; do not acquire a binding/target lock here.
export async function workDeletionAppBlockers(root, project, taskIds) {
  const directory = path.join(root, ".runtime", "antigravity-app", project);
  const files = await readdir(directory).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error));
  const blocked = new Set();
  for (const name of files.filter(name => name.startsWith("agy-app-") && name.endsWith(".json") && UUID.test(name.slice(8, -5)))) {
    const binding = await read(path.join(directory, name));
    if (!binding || binding.project !== project || binding.agentId !== name.slice(0, -5)) throw failure("antigravity_connection_unavailable");
    for (const delivery of Object.values(binding.deliveries ?? {})) {
      if (taskIds.has(delivery.taskId) && ["sending", "uncertain"].includes(delivery.state)) blocked.add(delivery.taskId);
    }
  }
  return [...blocked].map(id => ({ kind: "task", id, code: "work_delivery_unconfirmed" }));
}

const STALE_DELIVERY_SENDING_MS = 2 * 60 * 1000;
const deliveryBlocked = binding => ["sending", "uncertain"].includes(binding.delivery?.state);
const recoveryBlocksWake = binding => ["waiting", "stopped", "uncertain", "sent"].includes(binding.recovery?.state);
const normalStop = event => event?.fullyIdle === true && !event.error && normalEnd(event.terminationReason);

function laterAppStamp(value, baseline) {
  // Native UTC stamps can have nanosecond precision; Date.parse drops it.
  const sortable = stamp => stamp.slice(0, 19) + stamp.slice(20, -1).padEnd(9, "0");
  return validStamp(value) && validStamp(baseline) && sortable(value) > sortable(baseline);
}

// Called under the binding lock. Liveness releases the channel, never the
// event reservations: only workflow receipts can confirm a message as sent.
async function reconcileAppDelivery(root, id, binding, now, { hook, native, observing = false }) {
  const delivery = binding.delivery;
  if (!delivery) return;
  const keys = Array.isArray(delivery.events) ? delivery.events : [];
  let changed = false;
  if (delivery.state === "sending") {
    if (!validStamp(delivery.at) || now - Date.parse(delivery.at) <= STALE_DELIVERY_SENDING_MS) return;
    delivery.state = "uncertain";
    if (delivery.via === "recovery" && binding.recovery?.state === "waiting"
      && Date.parse(binding.recovery.failureAt) <= Date.parse(delivery.at)) binding.recovery.state = "uncertain";
    changed = true;
  }
  const uncertain = delivery.state === "uncertain";
  if (uncertain) {
    for (const key of keys) {
      const receipt = binding.deliveries[key] ??= { state: "sending", at: delivery.at };
      if (receipt.state === "sending") { receipt.state = "uncertain"; changed = true; }
    }
  }
  const at = new Date(now).toISOString();
  let reason = null;
  if (uncertain && hook && laterAppStamp(at, delivery.at)) {
    // A repeated injection of the same failed Hook output is not a fresh
    // callback. The observer or distinct pending work disambiguates it.
    if (observing || hook !== delivery.hookEvent || await readWorkflowProjection(root, id.project,
      state => eventsFor(state, binding, automaticDeliveryAfter(now)).length > 0, { metadataOnly: true })) reason = "native_hook";
  }
  if (uncertain && native?.runState === "RUN_STATE_IDLE" && !native.archived
    && laterAppStamp(native.updateTime, delivery.observedUpdateTime ?? delivery.at)) reason = "native_progress";

  // An ACK may arrive after a Hook already unlocked the channel and a new
  // notification replaced delivery. Keep those older task blockers healable.
  const pending = observing ? [] : Object.keys(binding.deliveries).filter(key => key.startsWith("message:") && key.length > 8
    && binding.deliveries[key].state === "uncertain");
  if (pending.length) {
    const confirmed = await readWorkflowProjection(root, id.project, state => {
      const result = new Set(pending);
      for (const message of state.messages) if (message.status !== "acked") result.delete("message:" + message.id);
      return result;
    }, { metadataOnly: true, readOnlySelection: true });
    if (uncertain && keys.length && keys.every(key => confirmed.has(key))) reason = "workflow_ack";
    for (const key of confirmed) {
      if (uncertain && !reason && keys.includes(key)) continue;
      binding.deliveries[key].state = "sent";
      changed = true;
    }
  }
  if (reason) {
    Object.assign(delivery, { state: "resolved", resolvedAt: at, resolvedReason: reason });
    if (delivery.via === "recovery" && binding.recovery?.state === "uncertain") binding.recovery = { state: "watching" };
    changed = true;
  }
  if (changed) await save(id.file, binding);
}

// Explicit delivery and native Hooks share reservations with opt-in idle wake.
export async function deliverAntigravityAppInbox(root, input, deps = {}) {
  return deliverAppInbox(root, input, deps);
}

export async function deliverAntigravityAppHook(root, input, name, event, deps = {}) {
  if (event?.conversationId !== input.conversationId
    || (deps.env ?? process.env).ANTIGRAVITY_CONVERSATION_ID !== input.conversationId
    || name !== "PreInvocation" && !(name === "Stop" && normalStop(event)))
    return { state: "ignored" };
  if (typeof deps.emit !== "function") throw failure("antigravity_hook_output_required");
  return deliverAppInbox(root, input, deps, name, event);
}

async function deliverAppInbox(root, input, deps, hook = null, event = null) {
  const id = identity(root, input);
  const now = (deps.now ?? Date.now)();
  if (hook && !await read(id.file)) return { state: "ignored" };
  const release = await acquireDirectoryLock(id.file + ".lock");
  let releaseTarget, wake;
  try {
    const binding = await read(id.file);
    if (hook && (!binding?.enabled || !binding.autoReceive)) return { state: "ignored" };
    if (!binding?.enabled) throw failure("antigravity_connection_disabled");
    if (deps.automatic && !binding.autoWake) return { ...view(binding), state: "disabled" };
    if (!hook && binding.revision !== input.expectedRevision) throw failure("antigravity_connection_revision_conflict");
    if (!hook && deps.automatic) wake = {};
    const blocked = async (gate, state = "waiting_for_app", error) => {
      if (wake) {
        recordWakeDiagnostic(binding, gate, now, { ...wake, error });
        await save(id.file, binding);
      }
      return { ...view(binding), state };
    };
    const target = path.join(root, ".runtime", "antigravity-app", ".targets", id.conversationId.toLowerCase() + ".lock");
    await mkdir(path.dirname(target), { recursive: true });
    try { releaseTarget = await acquireDirectoryLock(target, { waitMs: 0 }); }
    catch (error) { if (error.code === "LOCK_BUSY") return await blocked("delivery_blocked", "waiting_for_app", error); throw error; }
    // Recheck under both locks: a recent-chat tick may have issued the command
    // after the observer returned. No inbox event has been reserved yet.
    if (hook === "PreInvocation" || deps.automatic) {
      adoptSharedAttempt(binding, await readSharedCompaction(root, id.conversationId));
      const turn = await compactTurn(binding, id, event, deps);
      if (turn === "compact" || (hook && turn === "ambiguous")) return hook ? { state: "ignored" } : await blocked("compact_turn");
      if (turn === "new") invalidateCheckpoint(binding.compaction);
    }
    await reconcileAppDelivery(root, id, binding, now, { hook });
    if (deliveryBlocked(binding)) return await blocked("delivery_blocked", "uncertain");
    // Identity and candidate event IDs come from one metadata copy. Actual
    // notification reservation below still rechecks the full locked workflow.
    const cutoff = () => deps.automatic || hook ? automaticDeliveryAfter((deps.now ?? Date.now)()) : undefined;
    const currentEvents = async state => eventsFor({ agents: state.agents, messages: state.messages,
      tasks: await inboxTasks(root, state.tasks, id, deps) }, binding, cutoff());
    const discovery = await readWorkflowProjection(root, id.project, state => {
      const recipients = new Set(antigravityRecipientIds(state, binding));
      return {
        agents: (state.agents ?? []).map(agent => agent && ({ agentId: agent.agentId, agentType: agent.agentType, runtime: agent.runtime })),
        agent: selectAgents(state.agents).find(agent => agent.agentId === id.agentId),
        tasks: state.tasks, messages: state.messages.filter(message => recipients.has(message.toAgentId)),
      };
    }, { metadataOnly: true, readOnlySelection: true });
    const agent = discovery.agent;
    if (agent?.agentType !== "antigravity" || agent.runtime !== "external" || agent.status === "unavailable")
      throw failure("antigravity_agent_unavailable");
    let events = await currentEvents(discovery);
    if (!events.length) return { ...view(binding), state: "empty" };
    let client, observedUpdateTime;
    if (!hook) {
      client = deps.client ?? antigravityAppClient(deps.env ?? process.env);
      const first = await client.readConversation(id.conversationId);
      const available = native => native.id === id.conversationId && !native.archived && native.runState === "RUN_STATE_IDLE"
        && typeof native.updateTime === "string" && Number.isFinite(Date.parse(native.updateTime));
      if (wake) wake.runState = first.runState;
      if (!available(first)) return await blocked("not_idle");
      if (wake) wake.execution = await client.readExecution(id.conversationId);
      if (wake && !canWakeApp(binding, wake.execution)) {
        recordWakeBlock(binding, wake, now);
        if (wake.execution?.failure || hardEnds.includes(terminationReason(wake.execution?.reason)) || !confirmedAppCheckpoint(binding.compaction))
          invalidateCheckpoint(binding.compaction);
        await save(id.file, binding);
        return { ...view(binding), state: "waiting_for_app" };
      }
      const current = await client.readConversation(id.conversationId);
      if (wake) wake.runState = current.runState;
      if (!available(current)) return await blocked("not_idle");
      if (current.updateTime !== first.updateTime) return await blocked("update_time_changed");
      observedUpdateTime = current.updateTime;
    }
    // A Hook is already inside this native turn and has only the current chat
    // identity, not Sidecar credentials. It never starts a chat from idle.
    // A live hook can reuse a recent heartbeat. Recheck current availability
    // when reserving so a concurrent status or cooldown change still applies.
    const refreshed = hook && agent.ageMs >= 0 && agent.ageMs < 60000 ? agent : await heartbeatAgent(root, id);
    if (refreshed.agentType !== "antigravity" || refreshed.runtime !== "external"
      || refreshed.effectiveStatus === "unavailable" || refreshed.quality === "degraded")
      throw failure("antigravity_agent_unavailable");
    const notification = await withProjectLock(root, id.project, async snapshot => {
      const owner = selectAgents(snapshot.agents).find(row => row.agentId === id.agentId);
      if (owner?.agentType !== "antigravity" || owner.runtime !== "external"
        || owner.effectiveStatus === "unavailable" || owner.quality === "degraded") {
        if (wake) await blocked("agent_unavailable");
        return null;
      }
      const still = new Set((await currentEvents(snapshot)).map(event => event.key));
      events = events.filter(event => still.has(event.key));
      if (!events.length) return null;
      const notice = composeChannelNotification(events, id);
      const stamp = new Date((deps.now ?? Date.now)()).toISOString();
      binding.delivery = { state: "sending", at: stamp, events: notice.events.map(event => event.key),
        ...(hook ? { via: "hook", hookEvent: hook } : { observedUpdateTime }) };
      for (const event of notice.events) binding.deliveries[event.key] = { state: "sending", at: stamp, taskId: event.taskId };
      await save(id.file, binding);
      return notice;
    }, { readOnly: true });
    if (!notification) return { ...view(binding), state: "empty" };
    try {
      if (hook) await deps.emit(hook === "Stop" ? { decision: "continue", reason: notification.content }
        : { injectSteps: [{ systemMessage: { systemMessage: notification.content } }] });
      else await client.send(id.conversationId, notification.content);
      delete binding.wakeBlocked;
      binding.delivery.state = "sent"; binding.lastSentAt = new Date((deps.now ?? Date.now)()).toISOString();
    }
    catch (error) {
      binding.delivery.state = "uncertain";
      if (wake) recordWakeDiagnostic(binding, "send_error", now, { ...wake, error });
    }
    for (const key of binding.delivery.events) binding.deliveries[key].state = binding.delivery.state;
    await save(id.file, binding);
    return { ...view(binding), state: binding.delivery.state, eventCount: notification.events.length };
  } catch (error) {
    if (wake) await saveWakeException(id.file, now, wake, error).catch(() => {});
    throw error;
  } finally { await releaseTarget?.(); await release(); }
}

export async function observeAntigravityAppHook(root, input, name, event, deps = {}) {
  if (event?.conversationId !== input.conversationId || (deps.env ?? process.env).ANTIGRAVITY_CONVERSATION_ID !== input.conversationId
    || !["PreInvocation", "PreToolUse", "Stop"].includes(name)) return;
  const id = identity(root, input);
  const now = (deps.now ?? Date.now)(), at = new Date(now).toISOString();
  if (!await read(id.file)) return;
  const release = await acquireDirectoryLock(id.file + ".lock");
  try {
    const binding = await read(id.file);
    if (!binding?.enabled) return;
    adoptSharedAttempt(binding, await readSharedCompaction(root, id.conversationId));
    if (name === "PreInvocation") {
      const turn = await compactTurn(binding, id, event, deps);
      if (turn === "compact" || turn === "ambiguous") {
        // A distinct prompt is enough to protect a subsequent manual stop.
        // Without a newer checkpoint it is still too early to inject mail.
        if (turn === "compact" && compactInFlight(binding.compaction) && invocationInput(event) === "other")
          invalidateCheckpoint(binding.compaction);
        // A bare invocation at the same checkpoint could also be a new turn
        // whose input hasn't flushed. Only a subsequent non-command Stop can
        // disambiguate that case; the invocation alone must not revoke wake.
        if (turn === "ambiguous" && binding.lifecycle?.runState === "RUN_STATE_IDLE") {
          binding.nativeActivity = { state: "running", at, afterCheckpointStep: binding.compaction.wakeCheckpointStep };
        }
        await save(id.file, binding);
        return { state: "ignored" };
      }
      if (turn === "new") invalidateCheckpoint(binding.compaction);
    }
    if (deliveryBlocked(binding) && (name !== "Stop" || normalStop(event)))
      await reconcileAppDelivery(root, id, binding, now, { hook: name, observing: true });
    if (name === "PreToolUse") {
      invalidateCheckpoint(binding.compaction);
      binding.nativeActivity = { state: "running", at };
      binding.recovery = { state: "watching", lastSentAt: binding.recovery?.lastSentAt ?? binding.lastSentAt ?? null };
    } else if (name === "PreInvocation") {
      binding.nativeActivity = { state: "running", at };
      if (binding.recovery?.state !== "sent") binding.recovery = { state: "watching" };
    } else if (event.fullyIdle === true) {
      const rawReason = terminationReason(event.terminationReason);
      const executionNum = Number.isSafeInteger(event.executionNum) ? event.executionNum : null;
      const { compaction, nativeActivity } = binding;
      const inFlight = compactInFlight(compaction), confirmed = confirmedAppCheckpoint(compaction);
      const usage = inFlight || confirmed
        ? await (deps.readTranscriptUsage ?? readAntigravityTranscriptUsage)(id.conversationId, deps).catch(() => null) : null;
      // Native command endings vary. Tie Stop to the attempt or its exact
      // checkpoint, not to a guessed list of successful slash-command reasons.
      const isCompactStop = !event.error && !hardEnds.includes(rawReason) && (
        (inFlight && usage?.pendingInput !== "other") ||
        (confirmed && !usage?.pendingInput && (!usage || usage.stepIndex === compaction.wakeCheckpointStep)
          && (!Number.isSafeInteger(nativeActivity?.afterCheckpointStep)
            || (usage?.checkpointCommand && usage.lastCheckpointStep === compaction.wakeCheckpointStep))));
      // A real invocation or tool may retire the exception before the first
      // poll sees the checkpoint. Its Stop belongs to the new turn.
      if (isCompactStop && compaction.wakeCheckpointStep === null && recoveryBlocksWake(binding)) return;
      if (isCompactStop && compaction.wakeCheckpointStep !== null) {
        binding.nativeActivity = { state: "idle", reason: normalEnd(rawReason) ? rawReason : "COMPACTED",
          rawReason: safeEnum(event.terminationReason), executionNum, at };
        binding.recovery = { state: "watching", code: "COMPACTED" };
        await save(id.file, binding);
        return;
      }
      const reason = event.error && !hardEnds.includes(rawReason) ? "ERROR"
        : normalEnd(rawReason) || failedEnds.includes(rawReason) ? rawReason : "UNKNOWN";
      // A second, ambiguous Stop from /compact cannot replace a real failure
      // or a manual stop with a recoverable UNKNOWN.
      if (reason === "UNKNOWN" && compaction?.attemptedAt && recoveryBlocksWake(binding)
        && binding.recovery.code !== "UNKNOWN") {
        // Retain the original recovery decision, but a new turn still retires
        // the checkpoint even when its Stop is otherwise redundant.
        if (inFlight || confirmed) {
          invalidateCheckpoint(compaction);
          await save(id.file, binding);
        }
        return;
      }
      const resolved = reason === "ERROR" ? effectiveRecoverySettings(binding.recoverySettings ?? { settingsSource: "default" }, await readRecoveryPolicy(root)) : null;
      const classified = reason === "ERROR" ? nativeFailure(event.error, normalizeRecoveryRules(resolved.effective.errorRules)) : null;
      const policyIncidentId = classified?.policyCode ? executionNum === null && binding.nativeActivity?.state === "stopped"
        && binding.nativeActivity?.policyCode === classified.policyCode && binding.nativeActivity?.policyIncidentId
        || `${input.conversationId}:${executionNum ?? at}:${classified.policyCode}` : null;
      if (classified?.policyCode) await recordGuardIncident(root, { client: "antigravity-app", windowId: input.conversationId,
        title: binding.title, sessionId: input.conversationId, sourceId: policyIncidentId,
        at, code: classified.policyCode, reason: classified.policyReason,
        channel: { id: "account-login", name: "账号登录" }, channelSource: "observed" }, deps);
      if (executionNum !== null && binding.nativeActivity?.executionNum === executionNum && binding.nativeActivity?.reason === reason) return;
      invalidateCheckpoint(compaction);
      binding.nativeActivity = { state: normalEnd(reason) ? "idle" : "stopped", reason, rawReason: safeEnum(event.terminationReason), executionNum, at,
        ...(policyIncidentId ? { policyIncidentId, policyCode: classified.policyCode } : {}) };
      if (classified?.recovery === "transient" && binding.recover && recoveryRuleAllowed(classified, resolved.effective.errorRules)) {
        const previous = binding.recovery;
        const firstFailureAt = ["sent", "waiting"].includes(previous?.state) ? previous.firstFailureAt ?? at : at;
        binding.recovery = { state: "waiting", firstFailureAt, failureAt: at, error: classified.error, failure: classified,
          attempts: previous?.attempts ?? 0, lastSentAt: previous?.lastSentAt ?? null,
          nextAttemptAt: new Date(now + resolved.effective.intervalSeconds * 1000).toISOString() };
      } else binding.recovery = { state: normalEnd(reason) ? "watching" : "stopped",
        code: classified?.recovery === "transient" ? "recovery_rule_disabled" : classified?.recovery ?? reason };
    }
    await save(id.file, binding);
  } finally { await release(); }
}

const STALE_COMPACTION_SENDING_MS = 2 * 60 * 1000;

const sharedCompactionFile = (root, id) => path.join(root, ".runtime", "antigravity-app", ".targets", id.toLowerCase() + ".compaction.json");
const compactInFlight = value => ["sending", "sent"].includes(value?.state);

async function readSharedCompaction(root, id) {
  const shared = await read(sharedCompactionFile(root, id));
  if (shared && (shared.schemaVersion !== 1 || shared.conversationId !== id)) throw failure("invalid_antigravity_compaction");
  return shared;
}

// The shared attempt is also the durable, cross-project deduplication record.
// A binding must consume a given step at most once, even after invalidation.
function adoptSharedAttempt(binding, shared) {
  if (!Number.isSafeInteger(shared?.automaticStep) || !validStamp(shared.at)) return;
  const previous = binding.compaction;
  const sameStep = previous?.attemptedStep === shared.automaticStep;
  const samePending = sameStep && compactInFlight(previous) && previous.attemptedAt === shared.at;
  if (samePending) {
    if (shared.state !== "idle") return;
  } else if (compactInFlight(previous) || previous?.attemptedStep > shared.automaticStep || sameStep && previous.state !== "skipped") return;
  const attempt = { ...previous, state: shared.state, reason: "threshold", code: null,
    attemptedAt: shared.at, attemptedStep: shared.automaticStep, wakeCheckpointStep: undefined };
  if (compactInFlight(shared)) binding.compaction = attempt;
  else if (shared.state === "idle" && (samePending || Number.isSafeInteger(shared.wakeCheckpointStep))) {
    // The recent-chat owner may have settled this attempt before our first
    // tick. Never substitute a later, unrelated checkpoint for its receipt.
    binding.compaction = { ...attempt,
      wakeCheckpointStep: samePending && previous.wakeCheckpointStep === null ? null : shared.wakeCheckpointStep,
      compacted: Number.isSafeInteger(shared.wakeCheckpointStep), lastCheckpointStep: shared.wakeCheckpointStep,
      lastCheckpointAt: shared.lastCheckpointAt };
  }
}

function invalidateCheckpoint(compaction) {
  // null is a tombstone, including when a real Stop or tool precedes the
  // confirming tick. undefined means this attempt hasn't been decided yet.
  if (compaction?.attemptedAt) compaction.wakeCheckpointStep = null;
}

async function compactTurn(binding, id, event, deps) {
  const { compaction } = binding;
  const input = invocationInput(event);
  const inFlight = compactInFlight(compaction);
  if (input === "compact" || (inFlight && !event)) return "compact";
  const usage = await (deps.readTranscriptUsage ?? readAntigravityTranscriptUsage)(id.conversationId, deps).catch(() => null);
  if (usage?.pendingInput === "compact") return "compact";
  // The transcript can confirm completion before the sidecar polls. A
  // distinct prompt then belongs to the next turn, even before it flushes.
  if (inFlight) return (input === "other" || usage?.pendingInput === "other")
    && checkpointAfterAttempt(compaction, usage) ? "new" : "compact";
  if (!confirmedAppCheckpoint(compaction)) return null;
  if (input === "other" || usage?.pendingInput === "other" || usage?.stepIndex > compaction.wakeCheckpointStep) return "new";
  // A flushed /compact + CHECKPOINT pair identifies a late native callback,
  // not a new invocation. It must not suppress the Sidecar's own idle send.
  if (event && usage?.checkpointCommand && usage.lastCheckpointStep === compaction.wakeCheckpointStep) return "compact";
  return "ambiguous";
}

// A transcript can also advance through ordinary planner steps or a native
// checkpoint unrelated to our command. Neither grants an idle-wake exception.
function checkpointAfterAttempt(attempt, usage) {
  if (!Number.isSafeInteger(usage?.lastCheckpointStep) || !validStamp(usage.lastCheckpointAt) || !validStamp(attempt.attemptedAt)) return false;
  return Number.isSafeInteger(attempt.attemptedStep)
    ? usage.lastCheckpointStep > attempt.attemptedStep
    : attempt.attemptedStep === null && Date.parse(usage.lastCheckpointAt) >= Date.parse(attempt.attemptedAt);
}

function confirmedAppCheckpoint(compaction) {
  return compaction?.state === "idle" && compaction.compacted === true
    && compaction.lastCheckpointStep === compaction.wakeCheckpointStep && checkpointAfterAttempt(compaction, compaction);
}

function restoreCompactWatch(binding) {
  const { recovery } = binding;
  if (confirmedAppCheckpoint(binding.compaction) && recovery?.state === "stopped" && !recovery.failure
    && !hardEnds.includes(terminationReason(recovery.code)) && !["recovery_limit_reached", "recovery_rule_disabled"].includes(recovery.code))
    binding.recovery = { state: "watching", code: "COMPACTED" };
}

function canWakeApp(binding, execution) {
  if (recoveryBlocksWake(binding) || execution?.failure) return false;
  return normalEnd(execution?.reason) || (confirmedAppCheckpoint(binding.compaction)
    && !hardEnds.includes(terminationReason(execution?.reason)));
}

const wakeRecoveryState = state => ["watching", "waiting", "stopped", "sent", "uncertain", "disabled"].includes(state) ? state : "none";

// A durable snapshot of the last idle-wake veto, independent of delivery
// receipts. Never copy native payloads, exception messages or arbitrary codes.
function recordWakeDiagnostic(binding, gate, now, { execution, runState = binding.lifecycle?.runState, error } = {}) {
  const { compaction, recovery } = binding;
  const knownError = ["antigravity_app_unavailable", "antigravity_conversation_missing", "antigravity_conversation_mismatch",
    "antigravity_execution_incomplete", "antigravity_agent_unavailable", "antigravity_delivery_unconfirmed", "LOCK_BUSY"].includes(error?.code);
  binding.lastWakeDiagnostic = {
    gate, runState: safeEnum(runState), executionReason: safeEnum(execution?.reason), hasExecutionError: Boolean(execution?.failure),
    recoveryState: wakeRecoveryState(recovery?.state), recoveryCode: safeEnum(recovery?.code),
    hookRawReason: safeEnum(binding.nativeActivity?.rawReason), compacted: compaction?.compacted === true,
    wakeCheckpointStep: Number.isSafeInteger(compaction?.wakeCheckpointStep) ? compaction.wakeCheckpointStep : null,
    lastCheckpointStep: Number.isSafeInteger(compaction?.lastCheckpointStep) ? compaction.lastCheckpointStep : null,
    errorCode: knownError ? error.code : error ? "OTHER" : null, at: new Date(now).toISOString(),
  };
}

async function saveWakeException(file, now, wake, error) {
  // Under the binding lock, report against the last committed state only.
  // An exception must not commit an unfinished reservation or mask the error.
  const binding = await read(file);
  if (!binding) return;
  const gate = error?.code === "antigravity_agent_unavailable" ? "agent_unavailable"
    : error?.code === "LOCK_BUSY" ? "delivery_blocked" : "read_error";
  recordWakeDiagnostic(binding, gate, now, { ...wake, error });
  await save(file, binding);
}

function recordWakeBlock(binding, wake, now) {
  const { execution } = wake;
  const reason = terminationReason(execution?.reason);
  // Preserve the legacy wakeBlocked display categories, not used for eligibility.
  const knownReason = normalEnd(reason) || failedEnds.includes(reason)
    || ["", "UNSPECIFIED", "UNKNOWN", "COMPACT", "CHECKPOINT", "COMPACTION", "SLASH_COMMAND", "SYSTEM_COMMAND", "NO_PLANNER_CALL"].includes(reason);
  binding.wakeBlocked = {
    code: recoveryBlocksWake(binding) ? "recovery_blocked" : execution?.failure ? "execution_failed" : "execution_not_ready",
    executionReason: knownReason ? reason || null : "OTHER",
    recoveryState: wakeRecoveryState(binding.recovery?.state),
    compacted: binding.compaction?.compacted === true, hasWakeCheckpoint: confirmedAppCheckpoint(binding.compaction),
    at: new Date(now).toISOString(),
  };
  recordWakeDiagnostic(binding, binding.wakeBlocked.code, now, wake);
}

function checkpointForAttempt(attempt, usage) {
  if (!usage.compacted || usage.pendingInput || !Number.isSafeInteger(usage.lastCheckpointStep)) return null;
  if (Number.isSafeInteger(attempt.attemptedStep) && Number.isSafeInteger(usage.lastResponseStep)
    && usage.lastResponseStep > attempt.attemptedStep) return null;
  return usage.lastCheckpointStep;
}

function mergeUsageIntoCompaction(prevCompaction, usage, nowMs = Date.now()) {
  if (!usage) return { compaction: prevCompaction, progressed: false };
  const prev = prevCompaction ?? {};
  const next = {
    ...prev,
    observedTokens: usage.tokens,
    observedStep: usage.stepIndex,
    compacted: usage.compacted === true,
    lastCheckpointStep: usage.lastCheckpointStep,
    lastCheckpointAt: usage.lastCheckpointAt,
    observedAt: usage.observedAt,
    ...(usage.model ? { model: usage.model } : {}),
  };
  let progressed = false;
  if (["sending", "sent", "uncertain", "skipped"].includes(next.state)) {
    progressed = Number.isSafeInteger(next.attemptedStep)
      ? (Number.isSafeInteger(usage.lastCheckpointStep) && usage.lastCheckpointStep > next.attemptedStep)
        || (!usage.compacted && Number.isSafeInteger(usage.stepIndex) && usage.stepIndex > next.attemptedStep)
      : usage.compacted === true
        || Boolean(validStamp(usage.lastCheckpointAt) && validStamp(next.attemptedAt) && Date.parse(usage.lastCheckpointAt) >= Date.parse(next.attemptedAt));
    if (progressed) {
      // Pin the exception to the checkpoint that confirmed a real attempt.
      next.wakeCheckpointStep = prev.state !== "skipped" && prev.wakeCheckpointStep !== null
        ? checkpointForAttempt(prev, usage) : null;
      next.state = "idle";
      next.code = null;
    } else if (next.state === "sending" && validStamp(next.attemptedAt) && nowMs - Date.parse(next.attemptedAt) >= STALE_COMPACTION_SENDING_MS) {
      next.state = "uncertain";
      next.code = "compaction_unconfirmed";
      progressed = true;
    }
  }
  if (next.state === "idle" && (usage.pendingInput || !usage.compacted || usage.lastCheckpointStep !== next.wakeCheckpointStep)) {
    invalidateCheckpoint(next);
  }
  return { compaction: next, progressed };
}

// Preserve automaticStep for deduplication, but pin the *first* completion
// for other bindings. Never overwrite a newer send or publish a local veto.
async function settleSharedAttempt(root, id, previous, usage) {
  if (previous?.reason !== "threshold" || !compactInFlight(previous)) return;
  const target = path.join(root, ".runtime", "antigravity-app", ".targets", id.toLowerCase() + ".lock");
  const release = await acquireDirectoryLock(target, { waitMs: 0 });
  try {
    const shared = await readSharedCompaction(root, id);
    if (!compactInFlight(shared) || shared.automaticStep !== previous.attemptedStep || shared.at !== previous.attemptedAt) return;
    await save(sharedCompactionFile(root, id), { ...shared, state: "idle",
      wakeCheckpointStep: checkpointForAttempt(previous, usage), lastCheckpointAt: validStamp(usage.lastCheckpointAt) });
  } finally { await release(); }
}

async function runAppCompactionStep({ root, conversationId, record, native, compactThreshold, compactEnabledAt, resolveLivePolicy, saveRecord, client, readUsage, usage, deps, at }) {
  const manualCompact = Boolean(record.compaction?.pendingRequestId && record.compaction.pendingRequestId !== record.compaction.handledRequestId);
  const activeAfterEnable = autoCompactActiveAfterEnable(usage, compactEnabledAt);
  const autoCompactDue = compactThreshold !== null && usage && !usage.pendingInput && !usage.compacted
    && activeAfterEnable
    && Number.isSafeInteger(usage.tokens) && usage.tokens >= compactThreshold
    && record.compaction?.attemptedStep !== usage.stepIndex
    && !["sending", "uncertain"].includes(record.compaction?.state);
  if (!(manualCompact || autoCompactDue) || ["sending", "uncertain"].includes(record.compaction?.state)) {
    return { acted: false };
  }
  if (typeof client.compact !== "function") {
    record.compaction = { ...(record.compaction ?? {}), state: "skipped", code: "compaction_unavailable",
      ...(manualCompact ? { handledRequestId: record.compaction.pendingRequestId } : {}) };
    await saveRecord();
    return { acted: true, result: { state: "compaction_unavailable" } };
  }
  const execution = autoCompactDue && !manualCompact && typeof client.readExecution === "function"
    ? await client.readExecution(conversationId) : null;
  const eligibleExecution = !execution || normalEnd(execution.reason) || execution.reason === "MAX_TOKEN_BUDGET_EXCEEDED";
  if (!eligibleExecution) {
    record.compaction = { ...(record.compaction ?? {}), state: "skipped", code: "execution_not_idle",
      attemptedStep: usage?.stepIndex ?? null, threshold: compactThreshold };
    await saveRecord();
    return { acted: true, result: { state: "waiting_for_app" } };
  }
  const nativeModel = typeof client.resolveModel === "function"
    ? await client.resolveModel(conversationId, usage?.model ?? record.compaction?.model ?? null) : null;
  if (!nativeModel) {
    record.compaction = { ...(record.compaction ?? {}), state: "skipped", code: "model_unavailable",
      attemptedStep: usage?.stepIndex ?? null, threshold: autoCompactDue ? compactThreshold : null,
      ...(manualCompact ? { handledRequestId: record.compaction.pendingRequestId } : {}) };
    await saveRecord();
    return { acted: true, result: { state: "compaction_skipped", code: "model_unavailable" } };
  }
  const target = path.join(root, ".runtime", "antigravity-app", ".targets", conversationId.toLowerCase() + ".lock");
  await mkdir(path.dirname(target), { recursive: true });
  const releaseTarget = await acquireDirectoryLock(target, { waitMs: 0 });
  try {
    const final = await client.readConversation(conversationId);
    if (final.id !== conversationId || final.archived || final.runState !== "RUN_STATE_IDLE"
      || !Number.isFinite(Date.parse(final.updateTime)) || final.updateTime !== native.updateTime) {
      await saveRecord();
      return { acted: true, result: { state: "waiting_for_app" } };
    }
    const freshUsage = await readUsage(conversationId, deps).catch(() => usage);
    const livePolicy = typeof resolveLivePolicy === "function"
      ? await resolveLivePolicy()
      : { compactThreshold, compactEnabledAt, manualCompact };
    const liveManualCompact = livePolicy.manualCompact === true;
    const liveThreshold = livePolicy.compactThreshold;
    const liveEnabledAt = livePolicy.compactEnabledAt;
    const freshAutoCompactDue = !liveManualCompact && liveThreshold !== null && freshUsage && !freshUsage.pendingInput && !freshUsage.compacted
      && autoCompactActiveAfterEnable(freshUsage, liveEnabledAt)
      && Number.isSafeInteger(freshUsage.tokens) && freshUsage.tokens >= liveThreshold
      && Number.isSafeInteger(freshUsage.stepIndex) && record.compaction?.attemptedStep !== freshUsage.stepIndex;
    if (!liveManualCompact && !freshAutoCompactDue) {
      await saveRecord();
      return { acted: true, result: { state: "watching" } };
    }
    const attemptedStep = liveManualCompact ? freshUsage?.stepIndex ?? usage?.stepIndex ?? null : freshUsage.stepIndex;
    const sharedFile = sharedCompactionFile(root, conversationId);
    const shared = liveManualCompact ? null : await readSharedCompaction(root, conversationId);
    if (!liveManualCompact && Number.isSafeInteger(shared?.automaticStep) && attemptedStep <= shared.automaticStep) {
      return { acted: false };
    }
    const sharedAttempt = liveManualCompact ? null : {
      schemaVersion: 1,
      conversationId,
      automaticStep: attemptedStep,
      state: "sending",
      at,
    };
    if (sharedAttempt) await save(sharedFile, sharedAttempt);
    record.compaction = {
      ...(record.compaction ?? {}),
      state: "sending",
      attemptedStep,
      wakeCheckpointStep: undefined,
      attemptedTokens: freshUsage?.tokens ?? usage?.tokens ?? null,
      attemptedAt: at,
      threshold: liveManualCompact ? null : liveThreshold,
      reason: liveManualCompact ? "manual" : "threshold",
      code: null,
      ...(liveManualCompact ? { handledRequestId: record.compaction.pendingRequestId } : {}),
    };
    await saveRecord();
    try {
      await client.compact(conversationId, { nativeModel, messageId: randomUUID() });
      record.compaction.state = "sent";
      record.compaction.lastCompactedAt = at;
      record.compaction.code = null;
    } catch {
      record.compaction.state = "uncertain";
      record.compaction.code = "compaction_unconfirmed";
    }
    if (sharedAttempt) {
      sharedAttempt.state = record.compaction.state;
      await save(sharedFile, sharedAttempt);
    }
    await saveRecord();
    return { acted: true, result: { state: record.compaction.state === "sent" ? "compacted" : "compaction_uncertain" } };
  } finally { await releaseTarget(); }
}

export async function tickAntigravityAppRecentChat(root, input, deps = {}) {
  if (!path.isAbsolute(root ?? "") || !UUID.test(input?.conversationId ?? "")) throw failure("invalid_antigravity_connection");
  const conversationId = input.conversationId.toLowerCase();
  const client = deps.client ?? antigravityAppClient(deps.env ?? process.env);
  const file = appChatFile(root, conversationId);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock", { waitMs: 0 });
  try {
    const now = (deps.now ?? Date.now)();
    const saved = await read(file);
    const appSettings = deps.appSettings ?? await readAntigravityAppSettings(root);
    const compactThreshold = effectiveRecentAppAutoCompactTokens(saved, appSettings);
    const manualCompact = Boolean(saved?.compaction?.pendingRequestId && saved.compaction.pendingRequestId !== saved.compaction.handledRequestId);
    const reconcileState = ["sending", "sent", "uncertain", "skipped"].includes(saved?.compaction?.state);
    const readUsage = deps.readTranscriptUsage ?? readAntigravityTranscriptUsage;
    const usage = await readUsage(conversationId, deps).catch(() => null);
    let current = saved;
    if (current && reconcileState && usage) {
      const merged = mergeUsageIntoCompaction(current.compaction, usage, now);
      if (merged.progressed) {
        if (merged.compaction.state === "idle") await settleSharedAttempt(root, conversationId, current.compaction, usage);
        current.compaction = merged.compaction;
        await save(file, current);
      }
    }
    const compactEnabledAt = current?.autoCompactSource === "custom"
      ? validStamp(current.autoCompactUpdatedAt)
      : validStamp(appSettings.updatedAt);
    const activeAfterEnable = autoCompactActiveAfterEnable(usage, compactEnabledAt);
    const autoCompactDue = compactThreshold !== null && usage && !usage.pendingInput && !usage.compacted
      && activeAfterEnable
      && Number.isSafeInteger(usage.tokens) && usage.tokens >= compactThreshold
      && current?.compaction?.attemptedStep !== usage.stepIndex
      && !["sending", "uncertain"].includes(current?.compaction?.state);
    if (!manualCompact && !autoCompactDue) {
      return { state: "watching" };
    }
    const at = new Date(now).toISOString();
    let native;
    try { native = await client.readConversation(conversationId); }
    catch (error) {
      if (error.code !== "antigravity_conversation_missing") throw error;
      if (current) { current.lifecycle = { state: "deleted", checkedAt: at }; await save(file, current); }
      return { state: "deleted" };
    }
    if (native.id !== conversationId) throw failure("antigravity_conversation_mismatch");
    if (native.archived || native.runState !== "RUN_STATE_IDLE") {
      if (current) {
        current.lifecycle = { state: native.archived ? "archived" : "available", runState: native.runState, checkedAt: at };
        if (typeof native.title === "string") current.title = native.title;
        await save(file, current);
      }
      return { state: native.archived ? "archived" : "running" };
    }
    const record = current ?? {
      schemaVersion: 1,
      conversationId,
      title: typeof native.title === "string" ? native.title : (typeof input.title === "string" ? input.title.slice(0, ANTIGRAVITY_APP_TITLE_LIMIT) : null),
      revision: 0,
      autoCompactSource: "default",
      autoCompactTokens: null,
    };
    if (typeof native.title === "string") record.title = native.title;
    record.lifecycle = { state: "available", runState: native.runState, checkedAt: at };
    record.updatedAt = at;
    if (usage) record.compaction = mergeUsageIntoCompaction(record.compaction, usage, now).compaction;
    const step = await runAppCompactionStep({
      root, conversationId, record, native, compactThreshold, compactEnabledAt,
      resolveLivePolicy: async () => {
        const latestSettings = await readAntigravityAppSettings(root);
        return {
          manualCompact: Boolean(record.compaction?.pendingRequestId && record.compaction.pendingRequestId !== record.compaction.handledRequestId),
          compactThreshold: effectiveRecentAppAutoCompactTokens(record, latestSettings),
          compactEnabledAt: record.autoCompactSource === "custom"
            ? validStamp(record.autoCompactUpdatedAt)
            : validStamp(latestSettings.updatedAt),
        };
      },
      saveRecord: () => save(file, record), client, readUsage, usage, deps, at,
    });
    return step.acted ? step.result : { state: "watching" };
  } finally { await release(); }
}

export async function tickAntigravityApp(root, input, deps = {}) {
  const id = identity(root, input);
  const release = await acquireDirectoryLock(id.file + ".lock", { waitMs: 0 });
  let inbox = false, revision, client, wake, now;
  try {
    const binding = await read(id.file);
    if (!binding?.enabled) return { state: "disabled" };
    now = (deps.now ?? Date.now)();
    const at = new Date(now).toISOString();
    const checkInbox = deps.checkInbox !== false && binding.autoWake === true;
    if (checkInbox) wake = { runState: null };
    const blocked = async (gate, result, details) => {
      if (wake) recordWakeDiagnostic(binding, gate, now, { ...wake, ...details });
      await save(id.file, binding);
      return result;
    };
    client = deps.client ?? antigravityAppClient(deps.env ?? process.env);
    let native;
    try { native = await client.readConversation(id.conversationId); }
    catch (error) {
      if (error.code !== "antigravity_conversation_missing") throw error;
      binding.lifecycle = { state: "deleted", checkedAt: at };
      return await blocked("read_error", { state: "deleted" }, { error });
    }
    if (native.id !== id.conversationId) throw failure("antigravity_conversation_mismatch");
    if (wake) wake.runState = native.runState;
    binding.lifecycle = { state: native.archived ? "archived" : "available", runState: native.runState, checkedAt: at };
    if (typeof native.title === "string") binding.title = native.title;
    await reconcileAppDelivery(root, id, binding, now, { native });
    if (native.archived) return await blocked("not_idle", { state: "archived" });
    // RUNNING can briefly outlive CHECKPOINT. Reconcile from transcript
    // evidence, but never deliver until the native state is stably idle.
    const readUsage = deps.readTranscriptUsage ?? readAntigravityTranscriptUsage;
    const usage = await readUsage(id.conversationId, deps).catch(() => null);
    adoptSharedAttempt(binding, await readSharedCompaction(root, id.conversationId));
    const previous = binding.compaction;
    // Older bindings saved the send and checkpoint but not their association.
    if (previous?.state === "idle" && previous.wakeCheckpointStep === undefined && previous.compacted
      && previous.lastCompactedAt === previous.attemptedAt) previous.wakeCheckpointStep = previous.lastCheckpointStep;
    if (usage) {
      const merged = mergeUsageIntoCompaction(previous, usage, now);
      if (merged.progressed && merged.compaction.state === "idle") await settleSharedAttempt(root, id.conversationId, previous, usage);
      binding.compaction = merged.compaction;
    }
    restoreCompactWatch(binding);
    if (native.runState !== "RUN_STATE_IDLE") return await blocked("not_idle", { state: "running" });
    if (deliveryBlocked(binding)) return await blocked("delivery_blocked", { state: "uncertain" });
    if (wake && recoveryBlocksWake(binding)) recordWakeBlock(binding, wake, now);
    if (binding.recover && binding.recovery?.state === "waiting") {
      const recovery = binding.recovery;
      const agent = (await listAgents(root, id.project)).find(row => row.agentId === id.agentId);
      if (agent?.agentType !== "antigravity" || agent.runtime !== "external" || agent.status === "unavailable"
        || agent.quality === "degraded") return await blocked("agent_unavailable", { state: "unavailable" });
      const resolved = effectiveRecoverySettings(binding.recoverySettings ?? { settingsSource: "default" }, await readRecoveryPolicy(root));
      const permitted = settings => recoveryRuleAllowed(recovery.failure ?? { error: recovery.error, recovery: "transient" }, settings.errorRules);
      const cancel = async () => {
        recovery.state = "stopped"; recovery.code = "recovery_rule_disabled"; recovery.nextAttemptAt = null;
        return blocked("recovery_blocked", { state: "stopped", code: recovery.code });
      };
      if (!permitted(resolved.effective)) return await cancel();
      if (resolved.effective.maxMinutes && now - Date.parse(recovery.firstFailureAt) >= resolved.effective.maxMinutes * 60000) {
        recovery.state = "stopped"; recovery.code = "recovery_limit_reached";
        return await blocked("recovery_blocked", { state: "stopped" });
      }
      const due = Math.max(Date.parse(recovery.nextAttemptAt), Date.parse(recovery.failureAt) + resolved.effective.intervalSeconds * 1000);
      if (now < due) { await save(id.file, binding); return { state: "waiting", waitMs: due - now }; }
      const execution = await client.readExecution(id.conversationId, normalizeRecoveryRules(resolved.effective.errorRules));
      if (wake) wake.execution = execution;
      if (!/^[a-z0-9-]{1,96}$/i.test(execution.executionId ?? "") || execution.reason !== "ERROR" || execution.failure?.recovery !== "transient") {
        recovery.state = "stopped"; recovery.code = "native_execution_changed";
        return await blocked("recovery_blocked", { state: "stopped" });
      }
      const current = await client.readConversation(id.conversationId);
      if (current.id !== id.conversationId || current.archived || current.runState !== "RUN_STATE_IDLE")
        return await blocked("not_idle", { state: "waiting_for_app" }, { runState: current.runState });
      if (!Number.isFinite(Date.parse(current.updateTime)) || current.updateTime !== native.updateTime)
        return await blocked("update_time_changed", { state: "waiting_for_app" });
      const key = "recovery:" + execution.executionId;
      if (binding.deliveries[key]) return await blocked("delivery_blocked", { state: binding.deliveries[key].state });
      const target = path.join(root, ".runtime", "antigravity-app", ".targets", id.conversationId.toLowerCase() + ".lock");
      await mkdir(path.dirname(target), { recursive: true });
      const releaseTarget = await acquireDirectoryLock(target, { waitMs: 0 });
      try {
        const final = await client.readConversation(id.conversationId);
        if (final.id !== id.conversationId || final.archived || final.runState !== "RUN_STATE_IDLE")
          return await blocked("not_idle", { state: "waiting_for_app" }, { runState: final.runState });
        if (final.updateTime !== current.updateTime) return await blocked("update_time_changed", { state: "waiting_for_app" });
        const refreshed = await heartbeatAgent(root, id);
        if (refreshed.effectiveStatus === "unavailable" || refreshed.quality === "degraded")
          return await blocked("agent_unavailable", { state: "unavailable" });
        const finalSettings = effectiveRecoverySettings(binding.recoverySettings ?? { settingsSource: "default" }, await readRecoveryPolicy(root)).effective;
        if (!recoveryRuleAllowed(execution.failure, finalSettings.errorRules) || !permitted(finalSettings)) return await cancel();
        const sendTime = (deps.now ?? Date.now)();
        if (finalSettings.maxMinutes && sendTime - Date.parse(recovery.firstFailureAt) >= finalSettings.maxMinutes * 60000) {
          recovery.state = "stopped"; recovery.code = "recovery_limit_reached";
          return await blocked("recovery_blocked", { state: "stopped" });
        }
        if (sendTime < Math.max(Date.parse(recovery.nextAttemptAt), Date.parse(recovery.failureAt) + finalSettings.intervalSeconds * 1000))
          return await blocked("recovery_blocked", { state: "waiting" });
        binding.delivery = { state: "sending", at, events: [key], via: "recovery", observedUpdateTime: final.updateTime };
        binding.deliveries[key] = { state: "sending", at };
        await save(id.file, binding);
        try { await client.send(id.conversationId, "继续"); binding.delivery.state = "sent"; binding.lastSentAt = at; }
        catch (error) {
          binding.delivery.state = "uncertain";
          if (wake) recordWakeDiagnostic(binding, "send_error", now, { ...wake, error });
        }
        if (binding.delivery.state === "sent") delete binding.wakeBlocked;
        binding.deliveries[key].state = binding.delivery.state;
        recovery.state = binding.delivery.state; recovery.attempts++;
        await save(id.file, binding);
        return { state: binding.delivery.state };
      } finally { await releaseTarget(); }
    }
    const appSettings = await readAntigravityAppSettings(root);
    const chatPref = newerChatAutoCompact(binding, await read(appChatFile(root, id.conversationId)));
    const effectiveBinding = chatPref ? { ...binding, ...chatPref } : binding;
    const compactThreshold = effectiveAppAutoCompactTokens(effectiveBinding, appSettings);
    const compactEnabledAt = effectiveBinding.autoCompactSource === "custom"
      ? validStamp(effectiveBinding.autoCompactUpdatedAt)
      : validStamp(appSettings.updatedAt);
    const compactionStep = await runAppCompactionStep({
      root, conversationId: id.conversationId, record: binding, native, compactThreshold, compactEnabledAt,
      resolveLivePolicy: async () => {
        const [latestSettings, latestChat] = await Promise.all([
          readAntigravityAppSettings(root),
          read(appChatFile(root, id.conversationId)),
        ]);
        const latestPref = newerChatAutoCompact(binding, latestChat);
        const latestBinding = latestPref ? { ...binding, ...latestPref } : binding;
        return {
          manualCompact: Boolean(binding.compaction?.pendingRequestId && binding.compaction.pendingRequestId !== binding.compaction.handledRequestId),
          compactThreshold: effectiveAppAutoCompactTokens(latestBinding, latestSettings),
          compactEnabledAt: latestBinding.autoCompactSource === "custom"
            ? validStamp(latestBinding.autoCompactUpdatedAt)
            : validStamp(latestSettings.updatedAt),
        };
      },
      saveRecord: () => {
        if (wake && !recoveryBlocksWake(binding)) recordWakeDiagnostic(binding, "compact_turn", now, wake);
        return save(id.file, binding);
      }, client, readUsage, usage, deps, at,
    });
    if (compactionStep.acted) return compactionStep.result;
    // A failed or manually stopped turn cannot be restarted by unrelated mail.
    inbox = checkInbox && !recoveryBlocksWake(binding);
    revision = binding.revision;
    await save(id.file, binding);
  } catch (error) {
    if (wake) await saveWakeException(id.file, now, wake, error).catch(() => {});
    throw error;
  } finally { await release(); }
  return inbox ? deliverAppInbox(root, { ...input, expectedRevision: revision }, { ...deps, client, automatic: true }) : { state: "watching" };
}

export async function installAntigravityAppService(root, deps = {}) {
  const directory = deps.configurationDirectory ?? path.join(os.homedir(), ".gemini", "config");
  const key = "cli-link-" + createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  const folder = path.join(directory, "sidecars", key), configFile = path.join(directory, "config.json");
  const definition = { command: deps.nodeExecutable ?? process.execPath,
    args: [deps.serviceScript ?? fileURLToPath(new URL("../scripts/antigravity-app-service.mjs", import.meta.url)), "--root", path.resolve(root)],
    restart_policy: "on-failure", display_name: "CLI Link" };
  await mkdir(folder, { recursive: true });
  const release = await acquireDirectoryLock(configFile + ".cli-link.lock");
  try {
    const config = await read(configFile) ?? {};
    if (!config || typeof config !== "object" || Array.isArray(config) || config.sidecars && (typeof config.sidecars !== "object" || Array.isArray(config.sidecars)))
      throw failure("invalid_antigravity_sidecar_config");
    const definitionFile = path.join(folder, "sidecar.json");
    if (JSON.stringify(await read(definitionFile)) !== JSON.stringify(definition)) await save(definitionFile, definition);
    config.sidecars = { ...config.sidecars, [key]: { ...config.sidecars?.[key], enabled: true } };
    if (JSON.stringify(await read(configFile)) !== JSON.stringify(config)) await save(configFile, config);
    return { key, file: path.join(folder, "sidecar.json") };
  } finally { await release(); }
}

export async function installAntigravityAppInboxHooks(root, input, deps = {}) {
  if (!path.isAbsolute(root ?? '') || !PROJECT.test(input.project ?? '')) throw failure('invalid_antigravity_connection');
  if (input.conversationId !== undefined) identity(root, input);
  const directory = deps.configurationDirectory ?? path.join(os.homedir(), ".gemini", "config");
  const file = path.join(directory, "hooks.json");
  const script = deps.hookScript ?? fileURLToPath(new URL("../scripts/antigravity-app-hook.mjs", import.meta.url));
  const quote = value => '"' + String(value).replaceAll('"', '\\"') + '"';
  const command = [deps.nodeExecutable ?? process.execPath, script, "--root", root, "--project", input.project].map(quote).join(" ");
  const key = "cli-link-app-inbox-" + createHash("sha256").update(path.resolve(root) + "\0" + input.project).digest("hex").slice(0, 16);
  await mkdir(directory, { recursive: true });
  const release = await acquireDirectoryLock(file + ".cli-link.lock");
  try {
    const config = await read(file) ?? {};
    if (typeof config !== "object" || Array.isArray(config)) throw failure("invalid_antigravity_hooks_config");
    config[key] = Object.fromEntries(["PreInvocation", "PreToolUse", "Stop"].map(event => [event,
      [{ type: "command", command: command + " --event " + event, timeout: 40 }]]));
    if (JSON.stringify(await read(file)) !== JSON.stringify(config)) await save(file, config);
    return { file, key };
  } finally { await release(); }
}

// An upgrade refreshes only integrations already present and enabled by the user.
export async function refreshAntigravityAppIntegration(root, deps = {}) {
  const directory = deps.configurationDirectory ?? path.join(os.homedir(), ".gemini", "config");
  const [bindings, appSettings, savedChats] = await Promise.all([
    listAntigravityAppConnections(root).then(rows => rows.filter(row => row.enabled)),
    readAntigravityAppSettings(root),
    readdir(appChatsDir(root)).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)),
  ]);
  const hasRecentChats = appSettings.autoCompactAllRecent === true
    || savedChats.some(name => name.endsWith(".json") && UUID.test(name.slice(0, -5)));
  if (!bindings.length && !hasRecentChats) return { state: "unused" };
  const config = await read(path.join(directory, "config.json"));
  const key = "cli-link-" + createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  if (config?.sidecars?.[key]?.enabled === true) await installAntigravityAppService(root, deps);
  const hooks = await read(path.join(directory, "hooks.json"));
  const projects = new Set();
  for (const binding of bindings) {
    const hookKey = "cli-link-app-inbox-" + createHash("sha256").update(path.resolve(root) + "\0" + binding.project).digest("hex").slice(0, 16);
    if (hooks?.[hookKey] && !projects.has(binding.project)) {
      await installAntigravityAppInboxHooks(root, binding, deps); projects.add(binding.project);
    }
  }
  return { state: "refreshed" };
}
