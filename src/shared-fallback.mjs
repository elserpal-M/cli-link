import { listCliChannels } from "./cli-channels.mjs";
import { isCcsRouteChannelId } from "./ccs-recovery-route.mjs";
import { isMagpieChannelId } from "./magpie-channels.mjs";
import { effectiveRecoverySettings, recoveryChannelKey } from "./recovery-policy.mjs";
import { restrictRecoveryRules } from "./recovery-rules.mjs";

export const SHARED_FALLBACK = "shared-fallback";
export const supportsSharedFallback = channel => ["codex", "claude"].includes(channel?.agentType)
  && channel.available !== false && !isCcsRouteChannelId(channel.id) && !isMagpieChannelId(channel.id)
  && !channel.id.startsWith("cli-link-diagnostics-");

export async function sharedFallbackChannels(policy, agentType, deps = {}) {
  const channels = await (deps.listChannels ?? listCliChannels)({ agentType });
  return (policy.fallbackChannelKeys ?? []).map(key => channels.find(channel => recoveryChannelKey(channel) === key))
    .filter(channel => supportsSharedFallback(channel) && channel.agentType === agentType);
}

export function restrictFallbackSettings(base, limit) {
  return { ...base, intervalSeconds: Math.max(base.intervalSeconds, limit.intervalSeconds),
    maxMinutes: base.maxMinutes && limit.maxMinutes ? Math.min(base.maxMinutes, limit.maxMinutes) : base.maxMinutes || limit.maxMinutes,
    resumeGoal: base.resumeGoal && limit.resumeGoal,
    ...(base.errorRules !== undefined || limit.errorRules !== undefined
      ? { errorRules: restrictRecoveryRules(base.errorRules, limit.errorRules) } : {}) };
}

// Read only. The caller commits a selection together with its existing continuation receipt.
export async function planSharedFallback(record, policy, currentPolicy, event, deps = {}) {
  if (record.channelMode !== SHARED_FALLBACK) return null;
  if (!["codex", "claude"].includes(record.agentType) || !record.runnerCapabilities?.includes("live_channel"))
    return { code: "shared_fallback_requires_runner" };
  const prior = record.channelFallback;
  const sameEpisode = prior?.runId === record.runId && prior.episodeStartedAt === event.episodeStartedAt;
  const state = sameEpisode ? prior : null;
  const channels = await sharedFallbackChannels(policy, record.agentType, deps);
  const repeated = state?.eventId === event.id;
  const failedChannelIds = [...new Set([...(state?.failedChannelIds ?? []), ...(repeated ? [] : [record.selectedChannelId])])];
  const currentIndex = channels.findIndex(channel => channel.id === record.selectedChannelId);
  const ordered = [...channels.slice(currentIndex + 1), ...channels.slice(0, currentIndex + 1)];
  const channel = repeated ? channels.find(channel => channel.id === record.selectedChannelId)
    : ordered.find(channel => !failedChannelIds.includes(channel.id));
  if (!channel) return { code: "shared_fallback_exhausted" };
  const target = effectiveRecoverySettings(record.recoverySettings, policy,
    { id: channel.id, name: channel.name, agentType: record.agentType });
  let effective = restrictFallbackSettings(currentPolicy.effective, target.effective);
  if (state?.limits) effective = restrictFallbackSettings(effective, state.limits);
  return { channel, effective, repeated, state: { runId: record.runId, episodeStartedAt: event.episodeStartedAt,
    eventId: event.id, failedChannelIds, limits: effective, selectedChannelId: channel.id, switchedAt: repeated ? state.switchedAt : event.at } };
}
