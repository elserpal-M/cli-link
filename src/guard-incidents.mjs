import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { safePolicyReason } from "./recovery-errors.mjs";

export const INCIDENT_LIMIT = 200;
const clients = new Set(["codex-cli", "claude", "antigravity-cli", "codex-desktop", "antigravity-app"]);
const codes = new Set(["cyber_policy", "misalignment_policy", "content_filter", "safety_policy", "policy_violation"]);
const text = (value, limit = 200) => typeof value === "string" && value.length <= limit
  && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
const channelView = value => value && text(value.id) && text(value.name)
  ? { id: value.id, name: value.name } : null;
const uuid = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
const identity = (client, windowId) => {
  if (!clients.has(client) || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(windowId ?? ""))
    throw Object.assign(new Error("Invalid incident identity."), { code: "invalid_incident_identity" });
  return { client, windowId };
};
const location = (root, client, windowId) => path.join(root, ".runtime", "guard-incidents", client, `${windowId}.json`);
function project(row) {
  if (!row || !clients.has(row.client) || !codes.has(row.code) || !timestamp(row.at) || !text(row.id, 64)) return null;
  return { id: row.id, client: row.client, windowId: text(row.windowId), title: text(row.title),
    at: row.at, observedAt: timestamp(row.observedAt), timeSource: row.timeSource === "native" ? "native" : "observed",
    sessionId: text(row.sessionId), turnId: text(row.turnId), code: row.code,
    channel: channelView(row.channel), channelSource: row.channelSource === "at_failure" ? "at_failure" : "observed",
    reason: safePolicyReason(row.reason),
    ...(["request", "aggregate"].includes(row.sourceType) ? { sourceType: row.sourceType } : {}),
    ...(row.sourceType === "request" && row.finalResponse === true ? { finalResponse: true } : {}),
    ...(uuid(row.requestId) ? { requestId: uuid(row.requestId) } : {}),
    ...(uuid(row.nativeEventId) ? { nativeEventId: uuid(row.nativeEventId) } : {}) };
}
async function stored(file, size) {
  try {
    if ((size ?? (await stat(file)).size) > 512 * 1024) throw new Error("Incident history exceeds its bound.");
    const data = JSON.parse(await readFile(file, "utf8"));
    return { records: (Array.isArray(data.records) ? data.records : []).map(project).filter(Boolean).slice(-INCIDENT_LIMIT),
      dropped: Number.isSafeInteger(data.dropped) && data.dropped >= 0 ? data.dropped : 0 };
  } catch (error) { if (error.code === "ENOENT") return { records: [], dropped: 0 }; throw error; }
}

// The panel asks about one failed turn. Keep only its compact match per
// window and invalidate it when another process replaces the incident file.
const turnSources = new Map();
export async function readTurnPolicySource(root, { windowId, sessionId, turnId, code, boundary, completedAt }) {
  if (!uuid(windowId) || !uuid(sessionId) || !uuid(turnId) || !codes.has(code)) return null;
  const file = location(root, "codex-cli", windowId);
  try {
    const info = await stat(file, { bigint: true });
    const version = [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs, sessionId, turnId, code, boundary, completedAt].join(":");
    const cached = turnSources.get(file);
    if (info.ino && cached?.version === version) return cached.source;
    const candidates = (await stored(file, Number(info.size))).records.filter(row => row.client === "codex-cli"
      && row.windowId === windowId && uuid(row.sessionId) === uuid(sessionId) && (uuid(row.nativeEventId) ?? uuid(row.turnId)) === uuid(turnId)
      && row.code === code && (row.sourceType !== "request" || row.finalResponse));
    const at = candidates.find(row => !row.sourceType && row.timeSource === "native")?.at ?? null;
    const failed = at ? Date.parse(at) : completedAt;
    // A correlated final response may supply only the time it was observed.
    // The latest observation is an upper bound, never a native completion time.
    const observedAt = candidates.reduce((latest, row) => row.timeSource === "observed" && row.sourceType &&
      (!latest || Date.parse(row.at) > Date.parse(latest)) ? row.at : latest, null);
    const exact = candidates.filter(row => row.channel && row.channelSource === "at_failure");
    const evidence = exact.length ? exact : candidates.filter(row => {
      const observed = Date.parse(row.observedAt);
      return row.channel && !row.sourceType && Number.isFinite(failed) && Math.abs(observed - failed) < 30000
        && !(Number.isFinite(boundary) && failed < boundary && observed >= boundary);
    });
    const match = evidence.length && evidence.every(row => row.channel.id === evidence[0].channel.id) ? evidence[0] : null;
    const source = { at, observedAt, channel: match?.channel ?? null, channelSource: match?.channelSource ?? null };
    if (info.ino) {
      turnSources.set(file, { version, source });
      if (turnSources.size > INCIDENT_LIMIT) turnSources.delete(turnSources.keys().next().value);
    }
    return source;
  } catch { return null; }
}

// A provider policy refusal is metadata, not a transcript or a retry instruction.
// Keep one event per native failure and do no work on ordinary successful turns.
export async function recordGuardIncident(root, input, options = {}) {
  // Logging cannot prevent the caller from committing a refusal or a stop.
  // null leaves the event eligible for a later observation to retry the write.
  try { return await appendIncident(root, input, options); } catch { return null; }
}

async function appendIncident(root, input, { now = Date.now } = {}) {
  if (!codes.has(input.code)) return false;
  const { client, windowId } = identity(input.client, input.windowId);
  const sourceId = text(input.sourceId, 300);
  if (!sourceId) return false;
  const file = location(root, client, windowId);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock", { waitMs: 1000 });
  try {
    const data = await stored(file);
    const id = createHash("sha256").update([client, windowId, sourceId, input.code].join("\0")).digest("hex");
    const nativeEventId = uuid(input.nativeEventId) ?? uuid(input.turnId);
    const sameEvent = row => nativeEventId && row.sessionId === input.sessionId
      && (uuid(row.nativeEventId) ?? uuid(row.turnId)) === nativeEventId && row.code === input.code;
    const sameRequest = row => uuid(input.requestId) && row.requestId === uuid(input.requestId) && row.code === input.code;
    // Only a final failed response summarizes a native failure. An intermediate
    // refusal followed by success cannot explain a later failure in the same turn.
    if (!["request", "aggregate"].includes(input.sourceType)
      && data.records.some(row => (row.sourceType === "aggregate" || row.finalResponse) && sameEvent(row))) return false;
    if (input.sourceType === "aggregate") {
      const requests = data.records.filter(row => row.sourceType === "request" && sameRequest(row));
      if (requests.length) {
        const countBeforeMerge = data.records.length;
        data.records = data.records.filter(row => row.sourceType || !sameEvent(row));
        const changed = requests.some(row => !row.finalResponse) || data.records.length !== countBeforeMerge;
        for (const row of requests) row.finalResponse = true;
        if (changed) await atomicWrite(file, JSON.stringify(data) + "\n");
        return false;
      }
    }
    const existing = data.records.find(row => row.id === id);
    const finalResponse = input.sourceType === "request" && (existing?.finalResponse === true
      || data.records.some(row => row.sourceType === "aggregate" && sameRequest(row)));
    const countBeforeMerge = data.records.length;
    if (["request", "aggregate"].includes(input.sourceType)) data.records = data.records.filter(row =>
      !(!row.sourceType && (input.sourceType === "aggregate" || finalResponse) && sameEvent(row))
      && !(input.sourceType === "request" && row.sourceType === "aggregate" && sameRequest(row)));
    if (existing) {
      let changed = data.records.length !== countBeforeMerge;
      if (finalResponse && !existing.finalResponse) { existing.finalResponse = true; changed = true; }
      for (const [key, value] of [["nativeEventId", nativeEventId], ["requestId", uuid(input.requestId)]]) {
        if (!existing[key] && value) { existing[key] = value; changed = true; }
      }
      if (!existing.channel && channelView(input.channel)) {
        existing.channel = channelView(input.channel);
        existing.channelSource = input.channelSource === "at_failure" ? "at_failure" : "observed";
        changed = true;
      }
      if (!existing.reason && safePolicyReason(input.reason)) { existing.reason = safePolicyReason(input.reason); changed = true; }
      if (changed) await atomicWrite(file, JSON.stringify(data) + "\n");
      return false;
    }
    const observedAt = new Date(now()).toISOString(), at = timestamp(input.at);
    data.records.push(project({ ...input, finalResponse, nativeEventId, client, windowId, id, observedAt,
      at: at ?? observedAt, timeSource: at && input.timeSource !== "observed" ? "native" : "observed" }));
    data.records.sort((a, b) => a.at.localeCompare(b.at));
    const excess = Math.max(0, data.records.length - INCIDENT_LIMIT);
    if (excess) { data.records.splice(0, excess); data.dropped += excess; }
    await atomicWrite(file, JSON.stringify(data) + "\n");
    return true;
  } finally { await release(); }
}

export async function readGuardIncidents(root, { client, windowId } = {}) {
  if (windowId) {
    identity(client, windowId);
    return { ...await stored(location(root, client, windowId)), limit: INCIDENT_LIMIT };
  }
  if (client !== undefined && !clients.has(client)) identity(client, "unused");
  const records = []; let dropped = 0;
  for (const kind of client ? [client] : clients) {
    const directory = path.join(root, ".runtime", "guard-incidents", kind);
    let files;
    try { files = await readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    for (const file of files) {
      if (!file.isFile() || !/^[a-z0-9][a-z0-9._-]{0,95}\.json$/i.test(file.name)) continue;
      const data = await stored(path.join(directory, file.name));
      dropped += data.dropped; records.push(...data.records);
    }
  }
  records.sort((a, b) => b.at.localeCompare(a.at));
  return { records: records.slice(0, INCIDENT_LIMIT), dropped, total: records.length, limit: INCIDENT_LIMIT };
}
