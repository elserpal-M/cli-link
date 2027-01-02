import { open } from "node:fs/promises";
import { createInterface } from "node:readline";

const MAX_ROLLOUT_BYTES = 64 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const optionalCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const turnId = entry => {
  const id = entry.payload.turn_id ?? entry.turn_id;
  return typeof id === "string" && id.trim() ? id.trim() : null;
};

export const MIN_HANDOFF_TURNS = 5;
export const MAX_HANDOFF_TURNS = 1000;
export const MIN_HANDOFF_INPUT_TOKENS = 20_000;
export const MAX_HANDOFF_INPUT_TOKENS = 2_000_000;

export function normalizeHandoffThresholds(input) {
  const invalid = () => { throw Object.assign(new Error("Invalid handoff thresholds."), { code: "invalid_handoff_thresholds" }); };
  if (input != null && (typeof input !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    || Reflect.ownKeys(input).some(key => key !== "maxTurns" && key !== "maxInputTokens"))) invalid();
  const limit = (value, min, max) => {
    if (value == null) return null;
    if (!Number.isSafeInteger(value) || value < min || value > max) invalid();
    return value;
  };
  return {
    maxTurns: limit(input?.maxTurns, MIN_HANDOFF_TURNS, MAX_HANDOFF_TURNS),
    maxInputTokens: limit(input?.maxInputTokens, MIN_HANDOFF_INPUT_TOKENS, MAX_HANDOFF_INPUT_TOKENS),
  };
}

// Keep the legacy threshold-only contract (including diagnostics) separate
// from the explicit opt-in accepted by the window API.
export function normalizeHandoffSettings(value) {
  const invalid = () => { throw Object.assign(new Error("Invalid auto-handoff settings."), { code: "invalid_request" }); };
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).some(key => !["enabled", "maxTurns", "onLimitError"].includes(key))
    || !Object.hasOwn(value, "enabled") || typeof value.enabled !== "boolean"
    || Object.hasOwn(value, "onLimitError") && typeof value.onLimitError !== "boolean") invalid();
  const maxTurns = value.maxTurns ?? null;
  if (maxTurns !== null && (!Number.isSafeInteger(maxTurns) || maxTurns < 10 || maxTurns > 500)) invalid();
  return { enabled: value.enabled, maxTurns, onLimitError: value.onLimitError ?? true };
}

export function projectHandoffSettings(record) {
  if (record.agentType !== "codex") return {};
  let handoffSettings = { enabled: false };
  if (record.handoffSettings !== undefined) {
    try { handoffSettings = normalizeHandoffSettings(record.handoffSettings); } catch { /* old or invalid settings are never opt-in */ }
  }
  const handoffOwner = record.handoffOwner === undefined ? "cli-link"
    : ["cli-link", "codex-relay"].includes(record.handoffOwner) ? record.handoffOwner : null;
  return { handoffOwner, handoffSettings };
}

export const nativeHandoffMetrics = metrics => metrics?.available === true && metrics.reason === null
  && metrics.source === "codex_rollout";

export function evaluateSessionHandoffThreshold(metrics, thresholds) {
  const { maxTurns, maxInputTokens } = normalizeHandoffThresholds(thresholds);
  const available = nativeHandoffMetrics(metrics);
  const turns = optionalCount(metrics?.turns);
  const lastInputTokens = optionalCount(metrics?.lastInputTokens);
  const byTurns = available && metrics.turnsConfidence === "verified"
    && maxTurns !== null && turns !== null && turns >= maxTurns;
  // A bounded, identified latest request is independent of the historical total.
  const byTokens = available && maxInputTokens !== null && lastInputTokens !== null && lastInputTokens >= maxInputTokens;
  const reason = byTurns && byTokens ? "turn_and_token_threshold"
    : byTurns ? "turn_threshold" : byTokens ? "token_threshold" : null;
  return { shouldHandoff: Boolean(reason), reason, turns, maxTurns, lastInputTokens, maxInputTokens };
}

function projection(sessionId, reason, turns = 0, usage = null, lastCompletedTurnId = null, turnsConfidence = null) {
  return { sessionId, available: reason === null, reason, turns, lastCompletedTurnId, source: "codex_rollout", turnsConfidence,
    lastInputTokens: usage?.lastInputTokens ?? null, cachedInputTokens: usage?.cachedInputTokens ?? null,
    contextWindowTokens: usage?.contextWindowTokens ?? null };
}

// Accept the owned-session projection from inspectCodexSession. The caller still
// needs to recheck live window activity before making a handoff reservation.
export async function inspectCodexSessionMetrics(session, { maxBytes = MAX_ROLLOUT_BYTES, reviewTurnId, stoppedTurnId } = {}) {
  const sessionId = session?.id;
  const file = session?.files?.length === 1 ? session.files[0]?.file : null;
  if (!UUID.test(sessionId ?? "") || !["saved", "shared"].includes(session.state) || !file)
    return projection(null, "session_unavailable");

  let handle;
  try {
    handle = await open(file, "r");
    const snapshot = await handle.stat();
    if (!snapshot.isFile() || !snapshot.size || !Number.isSafeInteger(maxBytes) || maxBytes < 1)
      return projection(null, "rollout_unavailable");
    if (snapshot.size > Math.min(maxBytes, MAX_ROLLOUT_BYTES)) return projection(null, "rollout_too_large");

    const input = handle.createReadStream({ encoding: "utf8", end: snapshot.size - 1, autoClose: false });
    const lines = createInterface({ input, crlfDelay: Infinity });
    let header = false, turns = 0, pending = null, latest = null, lastCompletedTurnId = null, reason = "turn_unconfirmed";
    let confidence = "verified", reviewedAt = null;
    const settled = new Set();
    try {
      for await (const line of lines) {
        if (header && !line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); }
        catch { return projection(header ? sessionId : null, "rollout_unavailable"); }

        if (!header || entry?.type === "session_meta") {
          if (entry?.type !== "session_meta" || entry.payload?.id !== sessionId)
            return projection(null, "session_unavailable");
          // A branch can reference a prefix of another rollout. This reader
          // has only the selected file, never permission to open the parent.
          if (entry.payload.history_base != null || entry.payload.forked_from_id != null)
            confidence = "incomplete";
          header = true;
          continue;
        }
        if (!["turn_context", "event_msg"].includes(entry?.type) || !entry?.payload
          || typeof entry.payload !== "object" || Array.isArray(entry.payload)) continue;
        // Older entries inherit the rollout owner. An explicit foreign owner
        // cannot contribute usage or open, settle, or interrupt a local turn.
        if (entry.payload.thread_id != null && entry.payload.thread_id !== sessionId
          || entry.thread_id != null && entry.thread_id !== sessionId) continue;
        const type = entry.type === "event_msg" ? entry.payload.type : entry.type;
        if (type === "thread_rolled_back" || entry.turn_id != null && entry.payload.turn_id != null
          && entry.turn_id !== entry.payload.turn_id) {
          confidence = "incomplete";
          pending = latest = lastCompletedTurnId = null;
          reviewedAt = null;
          reason = "turn_unconfirmed";
          continue;
        }
        const id = turnId(entry);
        if (id && settled.has(id)) continue;

        if (type === "turn_context" || ["task_started", "turn_started", "user_message"].includes(type)) {
          // Context and user events help associate a later receipt. They can
          // also be emitted more than once and never increment the turn count.
          if (pending?.id && id && id !== pending.id) confidence = "incomplete";
          if (!pending || id && pending.id && id !== pending.id) pending = { id };
          else if (id) pending.id = id;
        } else if (type === "token_count" && pending?.id && (!id || id === pending.id)) {
          const info = entry.payload.info;
          const window = optionalCount(info?.model_context_window);
          if (window) pending.contextWindowTokens = window;
          const last = info?.last_token_usage;
          const count = optionalCount(last?.input_tokens);
          if (count !== null) {
            pending.lastInputTokens = count;
            const cached = optionalCount(last.cached_input_tokens);
            pending.cachedInputTokens = cached !== null && cached <= count ? cached : null;
          }
        } else if (type === "task_complete" || type === "turn_aborted") {
          if (id) settled.add(id);
          const failed = type === "turn_aborted" || entry.payload.error || entry.error || id === stoppedTurnId
            || [entry.payload.status, entry.status].some(status => status != null && status !== "completed");
          const matched = id && pending?.id === id;
          if (!id) confidence = "incomplete";
          else if (!failed) {
            // Keep legacy completion-only logs readable. An unmatched receipt
            // alone cannot authorize changing the user's session.
            if (!matched && confidence === "verified") confidence = "estimated";
            turns++;
          }
          // A completion for an earlier turn can't settle newer pending work.
          if (id && pending?.id && pending.id !== id) continue;
          // Explicit external progress checks need a dated end event belonging
          // to this claim. A failed turn can end without counting as completed.
          if (reviewTurnId) reviewedAt = matched && id === reviewTurnId && type === "task_complete"
            && [entry.payload.status, entry.status].every(status => status == null || ["completed", "failed"].includes(status))
            && typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : null;
          latest = matched ? pending : null;
          pending = null;
          reason = failed ? "turn_interrupted" : id ? null : "turn_unconfirmed";
          lastCompletedTurnId = reason === null ? id : null;
        }
      }
      const after = await handle.stat();
      if (snapshot.size !== after.size || snapshot.mtimeMs !== after.mtimeMs || snapshot.ctimeMs !== after.ctimeMs)
        return projection(null, "rollout_changed");
      if (!header) return projection(null, "session_unavailable");
      if (pending) return projection(sessionId, "turn_in_progress", turns, null, null, confidence);
      const metrics = projection(sessionId, reason, turns, reason === null ? latest : null, lastCompletedTurnId, confidence);
      // Only the alert for this exact failed turn may use its observed input.
      // It is still interrupted, not an eligible completed handoff turn.
      if (stoppedTurnId && reason === "turn_interrupted" && latest?.id === stoppedTurnId) {
        metrics.stoppedTurnId = latest.id;
        metrics.lastInputTokens = latest.lastInputTokens ?? null;
      }
      if (Number.isFinite(reviewedAt)) metrics.reviewedAt = reviewedAt;
      return metrics;
    } finally {
      lines.close();
      input.destroy();
    }
  } catch {
    return projection(null, "rollout_unavailable");
  } finally { await handle?.close(); }
}
