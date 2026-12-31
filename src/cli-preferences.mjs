import { open, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

export const preferenceFields = ["model", "effort", "permissionMode", "sandbox", "approvalPolicy"];
// Keep each client's spelling; the installed CLI still decides model/workflow availability.
export const effortLevels = { claude: ["low", "medium", "high", "xhigh", "max", "ultracode"], codex: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"], antigravity: ["low", "medium", "high", "xhigh", "max"] };
export const permissionModes = ["manual", "default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"];
const codexSandboxes = ["read-only", "workspace-write", "danger-full-access"];
const invalid = () => { throw Object.assign(new Error("The selected CLI preference is unsupported."), { code: "invalid_request" }); };
const unsupportedApproval = () => { throw Object.assign(new Error("Choose on-request or never; current Codex CLI no longer accepts untrusted or on-failure."), { code: "unsupported_approval_policy" }); };
const scalar = value => typeof value === "string" && /^[a-zA-Z0-9._:[\]-]{1,120}$/.test(value) ? value : null;
const validModel = value => typeof value === "string" && value.trim().length > 0 && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value);
const validPreference = (field, value) => field === "model" ? validModel(value) : Boolean(scalar(value));

export function validateCliPreferences(agentType, values) {
  const result = {};
  for (const field of preferenceFields) {
    if (!Object.hasOwn(values, field)) continue;
    const value = values[field];
    if (agentType === "codex" && field === "approvalPolicy" && ["untrusted", "on-failure"].includes(value)) unsupportedApproval();
    if (value !== null && (!validPreference(field, value)
      || field === "effort" && !effortLevels[agentType]?.includes(value)
      || field === "permissionMode" && !(agentType === "claude" && permissionModes.includes(value)
        || agentType === "antigravity" && ["default", "bypassPermissions"].includes(value))
      || field === "sandbox" && (agentType !== "codex" || !codexSandboxes.includes(value))
      || field === "approvalPolicy" && (agentType !== "codex" || !["never", "on-request"].includes(value)))) invalid();
    result[field] = value;
  }
  return result;
}

export function cliPreferenceArgs(agentType, preferences) {
  const args = [];
  if (preferences.effort) {
    if (!effortLevels[agentType]?.includes(preferences.effort)) invalid();
    args.push(...(agentType === "codex" ? ["-c", `model_reasoning_effort=${JSON.stringify(preferences.effort)}`] : ["--effort", preferences.effort]));
  }
  if (agentType === "claude" && preferences.permissionMode) {
    if (!permissionModes.includes(preferences.permissionMode)) invalid();
    args.push("--permission-mode", preferences.permissionMode);
  }
  if (agentType === "codex") {
    if (["untrusted", "on-failure"].includes(preferences.approvalPolicy)) unsupportedApproval();
    // Only known legacy modes have a --sandbox equivalent; opaque native profiles stay native.
    if (codexSandboxes.includes(preferences.sandbox)) args.push("--sandbox", preferences.sandbox);
    if (preferences.approvalPolicy) args.push("--ask-for-approval", preferences.approvalPolicy);
  }
  return args;
}

function codexSandbox(context) {
  const profile = context?.permission_profile;
  if (!profile) return context?.sandbox_policy?.type;
  if (profile.type === "disabled") return "danger-full-access";
  if (profile.type === "managed") {
    const id = context.active_permission_profile?.id;
    if (id === ":read-only") return "read-only";
    if (id === ":workspace") return "workspace-write";
    if (!id && ["read-only", "workspace-write"].includes(context.sandbox_policy?.type)) return context.sandbox_policy.type;
    const entries = profile.file_system?.entries;
    if (!id && profile.network === "restricted" && profile.file_system?.type === "restricted" && entries?.length === 1
      && entries[0].access === "read" && entries[0].path?.type === "special" && entries[0].path.value?.kind === "root") return "read-only";
  }
  // Retain the native kind so a later custom profile cannot resurrect old full access.
  return profile.type;
}

const preferenceMarkers = {
  codex: ['"turn_context"', '"thread_settings_applied"', '"task_started"', '"task_complete"', '"turn_aborted"'].map(value => Buffer.from(value)),
  claude: ['"permissionMode"', '"model"', '"effort"', '"perTurnEffort"'].map(value => Buffer.from(value)),
};
const unicodeEscape = Buffer.from("\\u");
function preferenceEntry(line, agentType) {
  // Reject unrelated transcript bytes before decoding them. Escaped JSON keys
  // or type names still take the normal parser; markers are only a prefilter.
  if (!preferenceMarkers[agentType].some(marker => line.includes(marker)) && !line.includes(unicodeEscape)) return null;
  try { return JSON.parse(line.toString("utf8")); } catch { return null; }
}

async function codexMetadata(handle, size, sessionId) {
  const values = {};
  const complete = () => values.model && values.effort && values.sandbox && values.approvalPolicy;
  let pendingWrite = null;
  let end = size;
  let continuation = [];
  // Most windows have recent settings. Grow the read gradually so crossing the
  // first small tail does not immediately read 2 MiB for each window. Older or
  // partial settings still use the full-history fallback.
  let chunkSize = 64 * 1024;
  while (end > 0) {
    const start = Math.max(0, end - chunkSize);
    chunkSize = Math.min(chunkSize * 2, 2 * 1024 * 1024);
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const chunk = buffer.subarray(0, bytesRead);
    const boundary = start ? chunk.indexOf(10) : -1;
    end = start;
    if (start && boundary < 0) { continuation.unshift(chunk); continue; }
    // Join a split JSONL record as bytes before decoding, including split UTF-8.
    // Accumulate a long record's fragments without recopying its growing tail.
    const bytes = continuation.length ? Buffer.concat([chunk, ...continuation]) : chunk;
    continuation = start ? [chunk.subarray(0, boundary)] : [];
    const first = start ? boundary + 1 : 0;
    let lineEnd = bytes.length;
    while (lineEnd > first) {
      const previous = bytes.lastIndexOf(10, lineEnd - 1);
      const line = bytes.subarray(Math.max(first, previous + 1), lineEnd);
      lineEnd = previous;
      const entry = preferenceEntry(line, "codex");
      if (!entry) continue;
      let context;
      if (entry.type === "turn_context") context = entry.payload;
      else if (entry.type === "event_msg" && entry.payload) {
        if (entry.payload.thread_id && entry.payload.thread_id !== sessionId) continue;
        if (["task_started", "task_complete", "turn_aborted"].includes(entry.payload.type)) {
          pendingWrite = null;
          if (complete()) return values;
          continue;
        }
        if (entry.payload.type !== "thread_settings_applied") continue;
        context = entry.payload.thread_settings;
      } else continue;
      const observedAt = typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : null;
      const sandbox = codexSandbox(context);
      if (entry.type === "turn_context") {
        if (pendingWrite && context?.turn_id && sandbox === "read-only") {
          delete values.sandbox;
          if (pendingWrite.includesApproval && scalar(context.approval_policy)) delete values.approvalPolicy;
        }
        pendingWrite = null;
      } else if (!values.sandbox && ["workspace-write", "danger-full-access"].includes(sandbox)) {
        pendingWrite = { includesApproval: !values.approvalPolicy && Boolean(scalar(context.approval_policy)) };
      }
      for (const [field, value] of Object.entries({ model: context?.model, effort: context?.effort ?? context?.reasoning_effort,
        sandbox, approvalPolicy: context?.approval_policy })) {
        if (!values[field] && validPreference(field, value)) values[field] = { value, source: "native_session", ...(observedAt ? { observedAt } : {}) };
      }
      if (!pendingWrite && complete()) return values;
    }
  }
  return values;
}

const sessionCache = new Map();
async function metadata(file, agentType, sessionId) {
  const info = await stat(file);
  const version = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  const cacheKey = JSON.stringify([file, agentType, sessionId ?? null]);
  const cached = sessionCache.get(cacheKey);
  if (cached?.version === version) return cached.values;
  const handle = await open(file, "r");
  const values = {};
  try {
    if (agentType === "codex") Object.assign(values, await codexMetadata(handle, info.size, sessionId));
    else {
      const start = Math.max(0, info.size - 2 * 1024 * 1024);
      const buffer = Buffer.alloc(info.size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const bytes = buffer.subarray(0, bytesRead);
      const firstBreak = start ? bytes.indexOf(10) : -1;
      let offset = start ? firstBreak < 0 ? bytes.length : firstBreak + 1 : 0;
      while (offset < bytes.length) {
        const next = bytes.indexOf(10, offset);
        const end = next < 0 ? bytes.length : next;
        const entry = preferenceEntry(bytes.subarray(offset, end), "claude");
        offset = end + 1;
        if (!entry) continue;
        if (entry.sessionId !== sessionId || entry.isSidechain) continue;
        if (entry.type === "permission-mode" || entry.type === "user") {
          if (scalar(entry.permissionMode)) values.permissionMode = { value: entry.permissionMode, source: "native_session" };
        }
        if (entry.type === "assistant") {
          if (validModel(entry.message?.model) && !entry.message.model.startsWith("<")) values.reportedModel = { value: entry.message.model, source: "native_session" };
          if (scalar(entry.effort ?? entry.perTurnEffort)) values.effort = { value: entry.effort ?? entry.perTurnEffort, source: "native_session" };
        }
      }
    }
  } finally { await handle.close(); }
  // Keep only small metadata projections, never transcript bodies.
  sessionCache.set(cacheKey, { version, values });
  // A listing can contain more than 100 windows; evicting inside that same scan
  // made every refresh reread the transcripts. Values are small field projections.
  if (sessionCache.size > 512) sessionCache.delete(sessionCache.keys().next().value);
  return values;
}

export async function readNativePreferences(record, session) {
  let values = {};
  // The agy conversation DB is opaque. Read only documented local settings;
  // requested settings are not a provider attestation.
  if (record.agentType === "antigravity") {
    const { antigravitySettings } = await import("./antigravity-terminal.mjs");
    const settings = await antigravitySettings(record).catch(() => ({}));
    for (const field of ["model", "effort"]) if (validPreference(field, settings[field])) values[field] = { value: settings[field], source: "native_settings" };
    return values;
  }
  const files = session?.files?.map(entry => entry.file) ?? (session?.file ? [session.file] : []);
  // Before history sharing is established, read only this exact owned session.
  if (!files.length && record.agentType === "claude" && /^[0-9a-f-]{36}$/i.test(record.nativeSessionId ?? "")) {
    const directory = path.join(record.homeDirectory, "projects");
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.filter(entry => entry.isDirectory())) {
      const file = path.join(directory, entry.name, record.nativeSessionId + ".jsonl");
      if ((await stat(file).catch(() => null))?.isFile()) files.push(file);
    }
    if (files.length > 1) files.length = 0;
  }
  for (const file of files) {
    values = { ...values, ...await metadata(file, record.agentType, record.nativeSessionId).catch(() => ({})) };
  }
  try {
    const file = path.join(record.homeDirectory, record.agentType === "claude" ? "settings.json" : "config.toml");
    const raw = await readFile(file, "utf8");
    const settings = record.agentType === "claude" ? JSON.parse(raw) : parseToml(raw);
    if (record.agentType === "claude") {
      if (validModel(settings.model)) values.model = { value: settings.model, source: "native_settings" };
      const activeModel = values.model?.value ?? values.reportedModel?.value ?? record.model ?? record.recordedModel;
      const modelEffort = settings.modelSettings?.[activeModel]?.effortLevel;
      const effort = modelEffort ?? settings.effortLevel;
      if (scalar(effort)) values.effort = { value: effort, source: "native_settings" };
      if (!values.permissionMode && scalar(settings.permissions?.defaultMode)) values.permissionMode = { value: settings.permissions.defaultMode, source: "native_settings" };
    } else {
      for (const [field, value] of Object.entries({ model: settings.model, effort: settings.model_reasoning_effort, sandbox: settings.sandbox_mode, approvalPolicy: settings.approval_policy })) {
        if (!values[field] && validPreference(field, value)) values[field] = { value, source: "native_settings" };
      }
    }
  } catch { /* Missing or unreadable native preferences stay unknown. */ }
  return values;
}

export function resolvedPreferences(record, observed) {
  const preferences = {};
  const sources = {};
  const override = record.history?.findLast(entry => ["configured", "channel_prepared"].includes(entry.event));
  for (const field of preferenceFields) {
    const native = observed[field];
    // A fresh Codex context confirms inherited settings even when the value has
    // not changed since preparation. Older or undated metadata stays suppressed.
    const confirmed = record.agentType === "codex" && native?.source === "native_session"
      && Date.parse(native.observedAt) > Date.parse(override?.at);
    const pendingLegacyModel = field === "model" && override?.event === "configured"
      && record.preferenceOverrides?.model === null && native && !scalar(native.value);
    const ignored = record.preferenceOverrides && Object.hasOwn(record.preferenceOverrides, field)
      && (pendingLegacyModel || (native?.value ?? null) === record.preferenceOverrides[field]) && !confirmed;
    preferences[field] = !ignored && native ? native.value : record[field] ?? null;
    sources[field] = !ignored && native ? native.source : record[field] != null ? "panel" : "unknown";
  }
  // Older window records used one checkbox. Explicit modes take precedence.
  if (["claude", "antigravity"].includes(record.agentType) && !preferences.permissionMode && record.fullAccess !== undefined)
    preferences.permissionMode = record.fullAccess ? "bypassPermissions" : "default";
  if (record.agentType === "codex" && record.fullAccess !== undefined) {
    preferences.sandbox ??= record.fullAccess ? "danger-full-access" : "workspace-write";
    preferences.approvalPolicy ??= record.fullAccess ? "never" : "on-request";
  }
  return { ...preferences, sources, reportedModel: observed.reportedModel?.value ?? null };
}
