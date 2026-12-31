import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { normalizeRecoveryRules, restrictRecoveryRules, applyChannelRecoveryRules } from "./recovery-rules.mjs";

export const defaultRecoverySettings = Object.freeze({ intervalSeconds: 1, maxMinutes: 0, resumeGoal: true });
const location = root => path.join(root, ".runtime", "recovery-policy.json");
const fail = code => Object.assign(new Error("Recovery settings changed or are unavailable. Refresh before saving."), { code });
const keys = ["intervalSeconds", "maxMinutes", "resumeGoal", "errorRules"];
export const recoveryChannelKey = channel => channel?.id && ["codex", "claude", "antigravity"].includes(channel.agentType)
  ? `${channel.agentType}:${channel.id}` : null;
const validSettings = value => value && Number.isSafeInteger(value.intervalSeconds) && value.intervalSeconds >= 1 && value.intervalSeconds <= 3600
  && Number.isSafeInteger(value.maxMinutes) && value.maxMinutes >= 0 && value.maxMinutes <= 120;
function validate(value) {
  if (!validSettings(value?.defaults) || typeof value.defaults.resumeGoal !== "boolean" || !Array.isArray(value.rules) || value.rules.length > 100)
    throw fail("invalid_recovery_policy");
  const validateRules = settings => { if (settings.errorRules !== undefined) {
    try { normalizeRecoveryRules(settings.errorRules); } catch { throw fail("invalid_recovery_policy"); }
  } };
  validateRules(value.defaults);
  if (value.fallbackChannelKeys !== undefined && (!Array.isArray(value.fallbackChannelKeys) || value.fallbackChannelKeys.length > 100
    || new Set(value.fallbackChannelKeys).size !== value.fallbackChannelKeys.length
    || value.fallbackChannelKeys.some(key => typeof key !== "string" || !/^(codex|claude):[^\u0000-\u001f\u007f]{1,200}$/u.test(key))))
    throw fail("invalid_recovery_policy");
  const ids = new Set(), channels = new Set();
  for (const rule of value.rules) {
    if (!rule || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(rule.id ?? "") || ids.has(rule.id) || !validSettings(rule)
      || typeof rule.enabled !== "boolean" || typeof rule.disableGoal !== "boolean" || !Array.isArray(rule.channelKeys)
      || !rule.channelKeys.length || rule.channelKeys.length > 100) throw fail("invalid_recovery_policy");
    validateRules(rule); ids.add(rule.id);
    for (const key of rule.channelKeys) {
      if (typeof key !== "string" || !/^(codex|claude|antigravity):[^\u0000-\u001f\u007f]{1,200}$/u.test(key) || channels.has(key)) throw fail("invalid_recovery_policy");
      channels.add(key);
    }
  }
}
export async function readRecoveryPolicy(root) {
  try {
    const value = JSON.parse(await readFile(location(root), "utf8"));
    if (value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1) throw fail("recovery_policy_unavailable");
    validate(value);
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return { schemaVersion: 1, revision: 0, defaults: { ...defaultRecoverySettings }, rules: [] };
    throw fail("recovery_policy_unavailable");
  }
}
export async function recoveryPolicyCatalog(deps = {}) {
  try {
    const listChannels = deps.listChannels ?? (await import("./cli-channels.mjs")).listCliChannels;
    const channels = await listChannels({ databasePath: deps.databasePath, baseEnv: deps.baseEnv, magpie: deps.magpie });
    return { channelsAvailable: true, channels: channels.filter(c => c.source !== "ccs-routing" && !c.id.startsWith("cli-link-diagnostics-")).map(c =>
      ({ key: recoveryChannelKey(c), id: c.id, agentType: c.agentType, name: c.name,
        fallbackAvailable: ["codex", "claude"].includes(c.agentType) && c.available !== false && !c.id.startsWith("magpie:") })) };
  } catch { return { channelsAvailable: false, channels: [] }; }
}
export async function getRecoveryPolicy(root, deps = {}) {
  const policy = await readRecoveryPolicy(root);
  return { ...policy, defaults: { ...policy.defaults, errorRules: normalizeRecoveryRules(policy.defaults.errorRules) },
    errorRulesSupported: true, ...await recoveryPolicyCatalog(deps) };
}
export async function configureRecoveryPolicy(root, input, deps = {}) {
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || (!input.defaults && !input.rules && input.fallbackChannelKeys === undefined)) throw fail("invalid_recovery_policy");
  const file = location(root);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    const current = await readRecoveryPolicy(root);
    if (input.expectedRevision !== current.revision) throw fail("recovery_policy_conflict");
    const next = { schemaVersion: 1, revision: current.revision + 1,
      defaults: input.defaults ? { ...current.defaults, ...input.defaults } : current.defaults, rules: input.rules ?? current.rules,
      ...(input.fallbackChannelKeys !== undefined || current.fallbackChannelKeys !== undefined
        ? { fallbackChannelKeys: input.fallbackChannelKeys ?? current.fallbackChannelKeys } : {}) };
    validate(next);
    const before = new Set(current.rules.flatMap(rule => rule.channelKeys));
    const added = next.rules.flatMap(rule => rule.channelKeys).filter(key => !before.has(key));
    if (added.length) {
      const catalog = await recoveryPolicyCatalog(deps);
      if (!catalog.channelsAvailable || added.some(key => !catalog.channels.some(c => c.key === key))) throw fail("recovery_channel_unavailable");
    }
    if (input.fallbackChannelKeys !== undefined && next.fallbackChannelKeys.length) {
      const { supportsSharedFallback } = await import("./shared-fallback.mjs");
      const listChannels = deps.listChannels ?? (await import("./cli-channels.mjs")).listCliChannels;
      const channels = await listChannels({ databasePath: deps.databasePath, baseEnv: deps.baseEnv, magpie: deps.magpie });
      if (next.fallbackChannelKeys.some(key => !channels.some(c => recoveryChannelKey(c) === key && supportsSharedFallback(c))))
        throw fail("recovery_channel_unavailable");
    }
    next.defaults = Object.fromEntries(keys.filter(key => next.defaults[key] !== undefined).map(key => [key,
      key === "errorRules" ? normalizeRecoveryRules(next.defaults[key]) : next.defaults[key]]));
    next.rules = next.rules.map(rule => Object.fromEntries(["id", "enabled", "channelKeys", "intervalSeconds", "maxMinutes", "disableGoal", "errorRules"]
      .filter(key => rule[key] !== undefined).map(key => [key, key === "errorRules" ? normalizeRecoveryRules(rule[key]) : rule[key]])));
    await atomicWrite(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    return next;
  } finally { await release(); }
}

export function applyRecoverySettings(saved, input, policy) {
  if (input.settingsSource !== undefined && !["default", "custom"].includes(input.settingsSource)) throw fail("invalid_recovery_request");
  if (input.settingsSource === "default" && (keys.some(key => input[key] !== undefined)
    || input.retryableErrors !== undefined && (!Array.isArray(input.retryableErrors) || input.retryableErrors.length))) throw fail("invalid_recovery_request");
  if (input.errorRules !== undefined && input.retryableErrors !== undefined) throw fail("invalid_recovery_request");
  const rules = input.settingsSource === "default" ? undefined : input.errorRules !== undefined ? normalizeRecoveryRules(input.errorRules)
    : input.retryableErrors !== undefined ? normalizeRecoveryRules(undefined, input.retryableErrors) : undefined;
  const result = { ...saved };
  if (input.settingsSource !== undefined) result.settingsSource = input.settingsSource;
  if (input.settingsSource === "default") { delete result.errorRules; delete result.retryableErrors; }
  if (keys.some(key => input[key] !== undefined) || rules !== undefined) {
    if (saved.settingsSource === "default" && policy) Object.assign(result, effectiveRecoverySettings(saved, policy).base);
    result.settingsSource = "custom";
    for (const key of keys) if (input[key] !== undefined) result[key] = input[key];
    if (input.errorRules !== undefined) { result.errorRules = rules; delete result.retryableErrors; }
    else if (input.retryableErrors !== undefined) { result.retryableErrors = rules.custom.map(row => row.text); delete result.errorRules; }
  }
  return result;
}

export function effectiveRecoverySettings(saved = {}, policy, channel = null, previous = null) {
  // Missing source belongs to an old window. Never opt old settings into a more permissive default.
  const source = saved.settingsSource === "default" ? "default" : "custom";
  const legacyRules = saved.errorRules === undefined && saved.retryableErrors?.length > 0;
  const settingsSource = legacyRules ? "custom" : source;
  const base = source === "default" ? { ...policy.defaults }
    : { intervalSeconds: saved.intervalSeconds ?? 1, maxMinutes: saved.maxMinutes ?? 0, resumeGoal: saved.resumeGoal === true };
  const rules = legacyRules ? normalizeRecoveryRules(undefined, saved.retryableErrors)
    : source === "default" ? policy.defaults.errorRules : saved.errorRules;
  if (rules !== undefined) base.errorRules = normalizeRecoveryRules(rules);
  const key = recoveryChannelKey(channel);
  const route = channel?.source === "ccs";
  const known = route ? Array.isArray(channel.candidates) : Boolean(key);
  const channelKeys = known ? (route ? channel.candidates.map(recoveryChannelKey).filter(Boolean) : [key])
    : previous?.channelKeys ?? (previous?.channel?.source !== "ccs" && recoveryChannelKey(previous?.channel) ? [recoveryChannelKey(previous.channel)] : null);
  const unresolvedRoute = !known && (channel ?? previous?.channel)?.source === "ccs";
  // An unreadable CCS queue cannot establish that a restricted provider was removed.
  // Reapply only this client's enabled limits until its candidate set is known.
  const applicable = unresolvedRoute ? policy.rules.filter(rule => rule.enabled
    && rule.channelKeys.some(key => key.startsWith(`${(channel ?? previous.channel).agentType}:`)))
    : channelKeys ? policy.rules.filter(rule => rule.enabled && rule.channelKeys.some(key => channelKeys.includes(key)))
    : previous?.restriction ? [previous.restriction] : [];
  let rule = null;
  for (const next of applicable) {
    if (!rule) { rule = { ...next }; continue; }
    rule.intervalSeconds = Math.max(rule.intervalSeconds, next.intervalSeconds);
    rule.maxMinutes = rule.maxMinutes && next.maxMinutes ? Math.min(rule.maxMinutes, next.maxMinutes) : rule.maxMinutes || next.maxMinutes;
    rule.disableGoal ||= next.disableGoal;
    if (next.errorRules !== undefined) rule.errorRules = rule.errorRules === undefined ? next.errorRules : restrictRecoveryRules(rule.errorRules, next.errorRules);
  }
  const effective = { ...base };
  if (rule) {
    effective.intervalSeconds = Math.max(base.intervalSeconds, rule.intervalSeconds);
    effective.maxMinutes = base.maxMinutes && rule.maxMinutes ? Math.min(base.maxMinutes, rule.maxMinutes) : base.maxMinutes || rule.maxMinutes;
    effective.resumeGoal = base.resumeGoal && !rule.disableGoal;
    if (rule.errorRules !== undefined) effective.errorRules = (known && !route ? applyChannelRecoveryRules : restrictRecoveryRules)(base.errorRules, rule.errorRules);
  }
  const restriction = rule ? Object.fromEntries(["id", "intervalSeconds", "maxMinutes", "disableGoal", "errorRules"]
    .filter(k => rule[k] !== undefined).map(k => [k, rule[k]])) : null;
  return { settingsSource, base, effective, channel, channelKnown: known && !route, rule: restriction, policyRevision: policy.revision,
    memory: { channel: route ? { id: channel.id, name: channel.name, agentType: channel.agentType, source: channel.source }
      : channel ?? previous?.channel ?? null, restriction, ...(channelKeys ? { channelKeys } : {}) } };
}

// A shorter interval applies after the pending wait, never creates a fresh immediate retry.
export function recoveryRetryAt(state, intervalSeconds) {
  return Math.max(Date.parse(state.nextAttemptAt) || 0,
    Math.max(Date.parse(state.lastAttempt?.at) || 0, Date.parse(state.lastSentAt) || 0) + intervalSeconds * 1000);
}
