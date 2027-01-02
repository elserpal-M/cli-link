// CodexRelay 3.22.1 compatibility probe. No default transport or polling.
// The caller must authorize this exact source in its project before passing
// the two IDs. Never follow a reported target or submit a task here.
const endpoint = "http://127.0.0.1:17321/api/sessions/batch";
const uuid = id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const state = (status, fields) => Object.freeze({ source: "codex-relay", status, ...fields });
const unknown = state("unknown");

function project(batch, sessionId, turnId) {
  if (!Array.isArray(batch?.sessions) || batch.sessions.length !== 1) return unknown;
  const row = batch.sessions[0];
  if (row?.sessionId !== sessionId || row.error) return unknown;
  if (row.relayStatus === "none" && row.relayTurnId == null && row.relayTarget == null
    && (row.latestSessionId == null || row.latestSessionId === sessionId)
    && (row.latest == null || row.latest.sessionId === sessionId && !row.latest.error)) return state("none");
  if (row.relayTurnId !== turnId) return unknown;
  if (row.relayStatus === "pending") return state("pending");
  const target = row.latestSessionId;
  if (row.relayStatus !== "confirmed" || !uuid(target) || target.toLowerCase() === sessionId.toLowerCase()
    || row.latest?.sessionId !== target || row.latest.error) return unknown;
  // A report of a successor is not a delivery receipt or a task result.
  const activity = ["running", "completed", "idle", "failed", "interrupted"].includes(row.latest.status)
    ? row.latest.status : "unknown";
  return state("reported", { latestSessionId: target, activity });
}

// Both clients display only progress. A reported successor is not a verified
// identity and must never become a destination for messages or a new claim.
export function codexRelayReview(report) {
  return Object.freeze({ delivery: "unknown", firstTurn: "unknown", settings: "unknown",
    external: Object.freeze({ source: report.source, status: report.status, activity: report.activity ?? "unknown" }),
    needsReview: true, retryable: false });
}

async function readBatch(fetch, sessionId, turnId, signal) {
  const response = await fetch(endpoint, {
    method: "POST", redirect: "error", credentials: "omit", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionIds: [sessionId] }),
  });
  if (signal.aborted || response.status !== 200 || response.redirected || response.url && response.url !== endpoint
    || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type"))) {
    response.body?.cancel().catch(() => {});
    return unknown;
  }
  const parts = [];
  let size = 0;
  // A custom transport may not connect fetch's signal to the response body.
  await response.body.pipeTo(new WritableStream({
    write(part) {
      size += part.byteLength;
      if (size > 64 * 1024) throw new RangeError("Relay response too large");
      if (part.byteLength) parts.push(part);
    },
  }), { signal });
  return signal.aborted ? unknown : project(JSON.parse(Buffer.concat(parts).toString("utf8")), sessionId, turnId);
}

export async function readCodexRelayHandoff({ handoffOwner, sessionId, turnId } = {}, { fetch, signal } = {}) {
  if (handoffOwner !== "codex-relay") return state("off");
  if (!uuid(sessionId) || !uuid(turnId) || typeof fetch !== "function" || signal?.aborted) return unknown;
  // Bound the caller's wait even when a provider ignores abort or hangs in
  // stream cleanup. Never forward a private cancellation reason to the adapter.
  const request = new AbortController(), stopped = Promise.withResolvers();
  const cancel = () => { stopped.resolve(unknown); request.abort(); };
  const timer = setTimeout(cancel, 2500);
  try {
    signal?.addEventListener("abort", cancel, { once: true });
    const report = await Promise.race([stopped.promise, readBatch(fetch, sessionId, turnId, request.signal)]);
    return request.signal.aborted ? unknown : report;
  } catch { return unknown; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
