import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { open, readFile } from "node:fs/promises";
import path from "node:path";
import { resolveNativeExecutable } from "./cli-installation.mjs";
import { classifyCodexLimit } from "./codex-relay-rules.mjs";
import { inspectCodexSession } from "./codex-history.mjs";
import { codexSessionEnvironment } from "./codex-queue.mjs";
import { endMetadataInput } from "./process-runner.mjs";
import { withCodexLiveControl, controlledCodexRun, ownedCodexThreadSource } from "./codex-live-control.mjs";
import { policyRejection, policyReason, explicitQuotaExhausted } from "./recovery-errors.mjs";
import { readTurnPolicySource, recordGuardIncident } from "./guard-incidents.mjs";
import { recoveryRulePhrases, normalizeRecoveryRules, recoveryRuleEvidence } from "./recovery-rules.mjs";
import { accountConcurrencyLimit, azureResourceMismatch, customRetryRule, failureHttpStatus, imageCountLimit, incompleteStream, invalidEncryptedContent, overloadedStream, peakLoadCapacityLimit, recoveryBlockReason, serviceTemporarilyUnavailable, sessionBindingInvalidated, sseIdleTimeout, upstreamInvalidRequest, upstreamRequestFailed } from "./recovery-errors.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const statuses = new Set(["inProgress", "completed", "interrupted", "failed"]);
const pathKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const fail = () => Object.assign(new Error("codex_history_unavailable"), { code: "codex_history_unavailable" });
const transportErrors = new Set(["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"]);
const errors = new Map([
  ["serverOverloaded", "transient"], ["internalServerError", "transient"],
  ["rateLimitExceeded", "transient"], ["usageLimitExceeded", "blocked"], ["sessionBudgetExceeded", "blocked"],
  ["unauthorized", "blocked"], ["contextWindowExceeded", "rejected"], ["badRequest", "rejected"],
  ["cyberPolicy", "blocked"], ["misalignmentPolicyViolation", "blocked"],
]);

function failureBoundary(record) {
  const launch = Date.parse(record.launchRequestedAt);
  if (!Number.isFinite(launch)) return null;
  const switched = record.channelSwitch?.runId === record.runId ? record.channelSwitch?.requestedAt : null;
  return Math.max(launch, ...[record.recoverySettings?.enabledAt, switched].map(value => Date.parse(value)).filter(Number.isFinite));
}

export function canObserveCodexFailureChannel(record, at, now) {
  const boundary = failureBoundary(record);
  return Number.isFinite(boundary) && Number.isFinite(at) && at >= boundary && at <= now && now - at < 30000;
}

export async function readCodexFailureOrigin(root, record, now = Date.now()) {
  const recovery = record.codexRecovery;
  if (record.agentType !== "codex" || !record.recover || !recovery || recovery.runId !== record.runId || recovery.sessionId !== record.nativeSessionId
    || !UUID.test(record.nativeSessionId ?? "") || !UUID.test(recovery.failureTurnId ?? "") || !recovery.failure
    || (recovery.failureSessionId && recovery.failureSessionId !== record.nativeSessionId)
    || !(recovery.code === "codex_historical_failure" && recovery.failure.recovery === "transient"
      || ["codex_failure_requires_user", "codex_image_limit", "terminal_not_ready"].includes(recovery.code)
        && !["transient", "new_session"].includes(recovery.failure.recovery))) return null;
  const { error, policyCode } = recovery.failure;
  const code = ["cyber_policy", "misalignment_policy", "content_filter", "safety_policy", "policy_violation"].includes(policyCode) ? policyCode : null;
  const category = code ?? (recovery.failure.category === "rate_limit" ? "rate_limit" : recovery.failure.fallbackReason === "quota_exhausted" ? "quota"
    : errors.has(error) || transportErrors.has(error) || ["imageLimitExceeded", "upstreamRequestFailed"].includes(error) ? error : "other");
  const completedAt = Number.isFinite(recovery.failureCompletedAt) ? recovery.failureCompletedAt : null;
  const boundary = failureBoundary(record);
  const incident = code ? await readTurnPolicySource(root, { windowId: record.id, sessionId: record.nativeSessionId,
    turnId: recovery.failureTurnId, code, boundary, completedAt }) : null;
  const observedOnly = !incident?.at && completedAt === null && Boolean(incident?.observedAt);
  const time = observedOnly ? Date.parse(incident.observedAt) : incident?.at ? Date.parse(incident.at) : completedAt;
  const at = Number.isFinite(time) && time <= now && Number.isFinite(new Date(time).getTime()) ? new Date(time).toISOString() : null;
  let historical = null;
  if (at && Number.isFinite(boundary) && (!observedOnly || time < boundary)) historical = time < boundary;
  return { turnId: recovery.failureTurnId, at, timeSource: at ? (observedOnly ? "observed" : "native") : null, category, historical,
    channel: incident?.channel ?? null, channelSource: incident?.channelSource ?? null };
}

// All rate limits use immediate recovery under the saved guard deadline, including
// the ordinary 429 retry-exhaustion summary. Never
// retain that message, additionalDetails, thread.preview, item bodies or conversation text.
function structuredFailure(info, message) {
  const tokenThrottle = typeof message === "string" && /\bexceeded token rate limit\b/i.test(message);
  const highDemand = typeof message === "string" && /\bhigh[\s_-]+demand\b/i.test(message);
  if (typeof info === "string") {
    if (transportErrors.has(info)) return structuredFailure({ [info]: { httpStatusCode: null } }, message);
    const recovery = info === "rateLimitExceeded" && (tokenThrottle || highDemand) ? "transient" : errors.get(info) ?? "unknown";
    return { error: errors.has(info) ? info : "other", recovery,
      ...(info === "rateLimitExceeded" && tokenThrottle ? { tokenRateLimit: true } : {}),
      ...(recovery === "transient" && highDemand ? { highDemand: true } : {}) };
  }
  if (info && typeof info === "object" && !Array.isArray(info) && Object.keys(info).length === 1) {
    const error = Object.keys(info)[0], status = info[error]?.httpStatusCode ?? null;
    if (transportErrors.has(error) && (status === null || Number.isInteger(status) && status >= 100 && status <= 599)) {
      const recovery = status === 429 ? "transient" : [401, 402, 403].includes(status) ? "blocked"
        : status === 408 || status >= 500 || status === null && error !== "responseTooManyFailedAttempts" ? "transient"
          : status >= 400 ? "rejected" : "unknown";
      return { error, recovery, ...(status === 429 && tokenThrottle ? { tokenRateLimit: true } : {}),
        ...(recovery === "transient" && highDemand ? { highDemand: true } : {}) };
    }
  }
  return { error: "other", recovery: "unknown" };
}

export function classifyCodexFailure(info, message, retryableErrors = []) {
  const rules = Array.isArray(retryableErrors) ? null : retryableErrors;
  let failure = codexFailure(info, message, rules ? recoveryRulePhrases(rules) : retryableErrors);
  if (info === "other" && failure.recovery === "unknown" && upstreamRequestFailed(message))
    failure = { error: "upstreamRequestFailed", recovery: "transient" };
  const status = failureHttpStatus(message) ?? (info && typeof info === "object" ? Object.values(info)[0]?.httpStatusCode : null);
  if (failure.recovery === "blocked" && status !== 401 && !failure.policyCode && !["unauthorized", "sessionBudgetExceeded"].includes(info)
    && explicitQuotaExhausted(message)) failure = { ...failure, fallbackReason: "quota_exhausted", category: "quota" };
  const structuredStatus = info && typeof info === "object" && Object.keys(info).length === 1
    ? Object.values(info)[0]?.httpStatusCode : null;
  return rules ? { ...failure, ...recoveryRuleEvidence(failure, message, rules, structuredStatus) } : failure;
}

function codexFailure(info, message, retryableErrors) {
  const policyCode = policyRejection(info, message);
  if (policyCode) {
    const reason = policyReason(info, message);
    return { error: policyCode === "cyber_policy" ? "cyberPolicy" : policyCode === "misalignment_policy" ? "misalignmentPolicyViolation" : "other",
      recovery: "blocked", policyCode, ...(reason ? { policyReason: reason } : {}) };
  }
  const failure = structuredFailure(info, message);
  const transport = info && typeof info === "object" && Object.keys(info).length === 1 ? Object.keys(info)[0] : null;
  const structuredStatus = transportErrors.has(transport) ? info[transport]?.httpStatusCode : null;
  const status = failureHttpStatus(message) ?? (Number.isInteger(structuredStatus) && structuredStatus >= 100 && structuredStatus <= 599
    ? structuredStatus : null);
  if ([401, 402, 403].includes(status)) return { error: "other", recovery: "blocked" };
  if (failure.recovery === "blocked") return failure;
  // A relay's final limit refusal is not a generic invalid-request retry,
  // even if a custom retry phrase happens to occur in the same message.
  if (classifyCodexLimit(message, { codexErrorInfo: info }))
    return { error: failure.error, recovery: "rejected" };
  if (imageCountLimit(message)) return recoveryBlockReason(message) === null
    ? { error: "imageLimitExceeded", recovery: "rejected" } : { error: "other", recovery: "blocked" };
  if ((!status || status === 409) && sessionBindingInvalidated(message)) return recoveryBlockReason(message) === null
    ? { error: "sessionBindingInvalidated", recovery: "new_session" } : { error: "other", recovery: "blocked" };
  if ((status === 408 || status === 429 || status >= 500 || failure.recovery === "transient"
    || azureResourceMismatch(message) || invalidEncryptedContent(message) || upstreamInvalidRequest(message)) && recoveryBlockReason(message) !== null)
    return { error: "other", recovery: "blocked" };
  if (azureResourceMismatch(message)) return { error: "azureResourceMismatch", recovery: "new_session" };
  if (invalidEncryptedContent(message)) return { error: "invalidEncryptedContent", recovery: "new_session" };
  if ((!status || status === 400) && upstreamInvalidRequest(message))
    return { error: "upstreamInvalidRequest", recovery: "transient", upstreamInvalidRequest: true };
  if (status >= 400 && status < 500 && ![408, 429].includes(status)) return { error: "other", recovery: "rejected" };
  if (failure.recovery === "rejected") return failure;
  if (accountConcurrencyLimit(message) || sseIdleTimeout(message) || peakLoadCapacityLimit(message))
    return { error: "rateLimitExceeded", recovery: "transient", rateLimit: true };
  if (status === 429 || info === "rateLimitExceeded") {
    const retry = failure.recovery === "transient" ? failure : { error: "rateLimitExceeded", recovery: "transient" };
    return retry.tokenRateLimit || retry.highDemand ? retry : { ...retry, rateLimit: true };
  }
  if ((status === 408 || status >= 500) && failure.recovery === "unknown")
    return { error: "httpConnectionFailed", recovery: "transient" };
  if (!status && ["unknown", "transient"].includes(failure.recovery) && incompleteStream(message))
    return { error: "responseStreamDisconnected", recovery: "transient", incompleteStream: true };
  // An overloaded upstream behind that prefix uses the same guard interval as other temporary errors.
  // Only otherwise unknown classes qualify; the helper keeps statuses and quota/auth/policy text inert.
  if (!status && failure.recovery === "unknown" && overloadedStream(message))
    return { error: "serverOverloaded", recovery: "transient" };
  if (failure.recovery === "unknown" && serviceTemporarilyUnavailable(message))
    return { error: "internalServerError", recovery: "transient" };
  const rule = customRetryRule(message, retryableErrors);
  if (failure.recovery !== "transient" && rule !== null) return { error: "custom", recovery: "transient", rule };
  return failure;
}

async function rolloutTail(file, version) {
  const handle = await open(file, "r");
  try {
    const size = (await handle.stat()).size, start = Math.max(0, size - 65536);
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start) lines.shift();
    if (version) {
      const after = await handle.stat();
      if (bytesRead !== buffer.length || version !== [after.size, after.mtimeMs, after.ctimeMs].join(":")) throw fail();
    }
    return lines;
  } finally { await handle.close(); }
}

// A short-lived App Server may reconstruct an incomplete turn as interrupted
// with no completion time. Only an owned, stable rollout can prove its end.
// Read a bounded tail even for sessions too large for a full metrics pass.
export async function readCodexRolloutEnd(session) {
  const file = session?.files?.length === 1 && session.files[0];
  if (!file?.version || session.state !== "saved" || !UUID.test(session.id)) return null;
  const lines = await rolloutTail(file.file, file.version);
  let pending, pendingError, end;
  const settled = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { return null; }
    const row = entry?.payload;
    if (entry?.type === "session_meta" && row?.id !== session.id) return null;
    if (!["event_msg", "turn_context"].includes(entry?.type)) continue;
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    if (row.thread_id != null && row.thread_id !== session.id
      || entry.thread_id != null && entry.thread_id !== session.id) continue;
    if (row.turn_id != null && entry.turn_id != null && row.turn_id !== entry.turn_id) return null;
    const type = entry.type === "event_msg" ? row.type : entry.type;
    const id = row.turn_id ?? entry.turn_id;
    if (type === "thread_rolled_back") { pending = pendingError = end = null; continue; }
    if (settled.has(id)) continue;
    if (["task_started", "turn_started", "turn_context", "user_message"].includes(type)) {
      pending = id ?? pending;
      pendingError = end = null;
      continue;
    }
    if (pending && id && id !== pending) continue;
    if (type === "error") {
      // Some CLIs emit a separate error before the terminal event. An error
      // alone never settles a turn, and an unbound error cannot be inherited.
      const owner = id ?? pending;
      if (UUID.test(owner ?? "")) {
        pendingError = { id: owner, row, entry };
        end = null;
      }
      continue;
    }
    if (!["task_complete", "turn_aborted"].includes(type)) continue;
    const completedAt = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
    const turnId = id ?? pending;
    const prior = pendingError?.id === turnId ? pendingError : null;
    pending = pendingError = end = null;
    // Legacy undated receipts prove nothing, but a later dated turn still can.
    if (typeof turnId !== "string" || !UUID.test(turnId) || !Number.isFinite(completedAt)
      || [row.status, entry.status].some(value => value != null && !["completed", "failed", "interrupted", "aborted"].includes(value))) continue;
    const error = row.error ?? entry.error;
    const failed = error || row.status === "failed" || entry.status === "failed"
      || prior && row.last_agent_message === null && row.status == null && entry.status == null;
    const status = type === "turn_aborted" ? "interrupted" : failed ? "failed" : "completed";
    const limit = error != null ? classifyCodexLimit(error, row, entry)
      : prior && status !== "completed" ? classifyCodexLimit(prior.row.error ?? prior.row, prior.row, prior.entry, row, entry) : null;
    end = { id: turnId, completedAt, status, limit };
    settled.add(turnId);
  }
  return end;
}

async function recentCompletions(file, onPolicy) {
  const lines = await rolloutTail(file);
  const completions = [], pendingErrors = [];
  let currentTurnId = null;
  for (const line of lines) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === "event_msg" && entry.payload?.type === "task_started") {
      currentTurnId = UUID.test(entry.payload.turn_id ?? "") ? entry.payload.turn_id : null;
      pendingErrors.length = 0;
    }
    if (onPolicy && entry.type === "event_msg" && entry.payload?.type === "error") {
      const code = policyRejection(entry.payload.codex_error_info, entry.payload.message);
      if (code && Number.isFinite(Date.parse(entry.timestamp))) {
        const row = { code, at: entry.timestamp, reason: policyReason(entry.payload.codex_error_info, entry.payload.message),
          turnId: UUID.test(entry.payload.turn_id ?? "") ? entry.payload.turn_id : currentTurnId };
        if (row.turnId) await onPolicy(row); else pendingErrors.push(row);
      }
    }
    if (entry.type !== "event_msg" || entry.payload?.type !== "task_complete" || !UUID.test(entry.payload.turn_id ?? "")) continue;
    const completedAt = Date.parse(entry.timestamp);
    if (Number.isFinite(completedAt)) completions.push({ turnId: entry.payload.turn_id, completedAt });
    for (const row of pendingErrors.splice(0)) await onPolicy({ ...row, turnId: entry.payload.turn_id });
    currentTurnId = null;
  }
  return completions;
}

async function preciseCompletion(record, turn) {
  const completedAt = Number.isFinite(turn.completedAt) ? turn.completedAt * 1000 : null;
  if (turn.status !== "failed" || completedAt === null) return completedAt;
  try {
    const session = await inspectCodexSession(record);
    if (session.state !== "saved" || pathKey(session.cwd) !== pathKey(record.cwd)) return completedAt;
    for (const { file } of session.files) {
      // App Server truncates completion to seconds. Match the same turn and
      // second so its own millisecond hook cannot look like a later prompt.
      const exact = (await recentCompletions(file)).findLast(entry => entry.turnId === turn.id
        && entry.completedAt >= completedAt && entry.completedAt < completedAt + 1000);
      if (exact) return exact.completedAt;
    }
  } catch { /* Missing precision keeps the original conservative activity gate. */ }
  return completedAt;
}

// This is only a wakeup hint. The caller still confirms the latest failed turn,
// error type, owned process, activity, claim and durable send receipt.
export async function watchCodexRecovery(record, onCompletion, deps = {}) {
  const watchers = [];
  let closed = false;
  const close = () => { closed = true; for (const watcher of watchers) watcher.close(); };
  try {
    const session = await inspectCodexSession(record);
    if (session.state !== "saved" || pathKey(session.cwd) !== pathKey(record.cwd) || !session.files.length) return null;
    for (const { file } of session.files) {
      let reading = false, pending = false, previousTurnId;
      const observedPolicies = new Set();
      const scan = async () => {
        pending = true;
        if (reading || closed) return;
        reading = true;
        try {
          while (pending && !closed) {
            pending = false;
            const latest = (await recentCompletions(file, async row => {
              const key = `${record.nativeSessionId}:${row.turnId ?? row.at}:${row.code}`;
              if (observedPolicies.has(key)) return;
              // The saved launch route is only an observation, not proof of a
              // historical request's route after hot switching.
              if (!record.root) return;
              let channel = null;
              // Only a current failure can use a freshly observed route. Old
              // recovered history remains explicitly unconfirmed.
              if (Math.abs((deps.now ?? Date.now)() - Date.parse(row.at)) < 30000) {
                try {
                  const current = JSON.parse(await readFile(path.join(record.root, ".runtime", "terminals", record.project, `${record.id}.json`), "utf8"));
                  if (current.runId === record.runId && current.nativeSessionId === record.nativeSessionId
                    && canObserveCodexFailureChannel(current, Date.parse(row.at), (deps.now ?? Date.now)())) {
                    const { recoveryChannel } = await import("./recovery-channel.mjs");
                    channel = await recoveryChannel(record.root, { terminal: current }, deps);
                  }
                } catch { /* An unknown route must not be guessed from a later selection. */ }
              }
              const recorded = await recordGuardIncident(record.root, { client: "codex-cli", windowId: record.id, title: record.title,
                sessionId: record.nativeSessionId, sourceId: key, ...row, channel, channelSource: "observed" }, deps);
              if (recorded !== null) observedPolicies.add(key);
              if (observedPolicies.size > 200) observedPolicies.delete(observedPolicies.values().next().value);
            })).at(-1);
            if (!closed && latest && latest.turnId !== previousTurnId) {
              previousTurnId = latest.turnId;
              onCompletion();
            }
          }
        } catch { /* The periodic guard remains available if history is busy. */ }
        finally { reading = false; }
      };
      const watcher = (deps.watch ?? watch)(file, { persistent: false }, () => scan());
      watchers.push(watcher);
      watcher.on("error", () => watcher.close());
      await scan();
    }
    return { close };
  } catch { close(); return null; }
}

// A short-lived official App Server reads persisted metadata without loading/resuming the
// target thread. Its own runtime reports notLoaded, so it is never used as a live-idle signal.
// The caller also checks the owned processes, native hooks, task claim and newest failed turn.
export async function readCodexRecoveryTurn(record, deps = {}, beforeRead) {
  if (!UUID.test(record.nativeSessionId ?? "")) throw fail();
  return withCodexMetadataClient(record, async request => {
    const { thread } = await request("thread/read", { threadId: record.nativeSessionId, includeTurns: false });
    if (thread?.id !== record.nativeSessionId || !ownedCodexThreadSource(record, thread) || typeof thread.cwd !== "string"
      || pathKey(thread.cwd) !== pathKey(record.cwd) || thread.archived) throw fail();
    if (beforeRead && !await beforeRead()) return null;
    if (deps.requireEmptyQueue) {
      if (thread.status?.type === "active") return null;
      const queue = await request("thread/queue/list", { threadId: record.nativeSessionId, limit: 1 });
      if (!Array.isArray(queue?.data) || queue.data.length || queue.nextCursor) return null;
    }
    const page = await request("thread/turns/list", { threadId: record.nativeSessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    if (!Array.isArray(page?.data) || page.data.length > 1) throw fail();
    const turn = page.data[0];
    // An absent metadata turn is NOT an empty-queue receipt. Only expose this
    // distinction to the window-exit check after proving the native queue empty.
    if (!turn) return deps.windowExit && deps.requireEmptyQueue && !page.data.length && !page.nextCursor
      && ["idle", "notLoaded"].includes(thread.status?.type) ? { status: "empty" } : null;
    if (!UUID.test(turn.id ?? "") || !statuses.has(turn.status) || turn.itemsView !== "notLoaded"
      || !Array.isArray(turn.items) || turn.items.length) throw fail();
    return { id: turn.id, status: turn.status, ...(controlledCodexRun(record) ? { source: "owned_live_server" } : {}),
      startedAt: Number.isFinite(turn.startedAt) ? turn.startedAt * 1000 : null,
      completedAt: await preciseCompletion(record, turn),
      failure: turn.status === "failed" ? classifyCodexFailure(turn.error?.codexErrorInfo, turn.error?.message,
        normalizeRecoveryRules(record.recoverySettings?.errorRules, record.recoverySettings?.retryableErrors)) : null };
  }, deps);
}

// Shared bounded native transport. Readers only inspect metadata; the recovery
// sender may add one reserved message to the existing CLI queue. No caller starts
// or resumes a second native process for the conversation.
export async function withCodexMetadataClient(record, read, deps = {}) {
  if (record.nativeControlEnabled === true)
    return (deps.withLiveControl ?? withCodexLiveControl)(record, read, deps);
  const executable = await (deps.resolveExecutable ?? resolveNativeExecutable)("codex", {
    env: deps.baseEnv ?? process.env, installationRoot: record.installationRoot,
  });
  if (!executable) throw fail();
  let child;
  // Metadata/queue RPCs need no plugins. Native startup sync otherwise creates
  // Git staging repositories on every poll, even when the transport exits by EOF.
  try { child = (deps.spawnHistory ?? spawn)(executable.path, ["app-server", "--stdio", "-c", "features.plugins=false"], {
    cwd: record.cwd, env: codexSessionEnvironment(record, deps.baseEnv ?? process.env),
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  }); } catch { throw fail(); }
  let sequence = 0, buffer = "", bytes = 0, closed = false, exited = false;
  const pending = new Map();
  const rejectAll = () => { closed = true; for (const promise of pending.values()) promise.reject(fail()); pending.clear(); };
  const timer = setTimeout(() => { rejectAll(); child.kill(); }, deps.historyTimeoutMs ?? 10000);
  child.on("error", rejectAll);
  child.once("close", () => { exited = true; rejectAll(); });
  child.stdin.on("error", rejectAll);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", data => {
    bytes += Buffer.byteLength(data);
    if (bytes > 2 * 1024 * 1024) { rejectAll(); child.kill(); return; }
    buffer += data;
    let end;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let value; try { value = JSON.parse(line); } catch { continue; }
      const promise = pending.get(value?.id);
      if (!promise) continue;
      pending.delete(value.id);
      if (value.error || !Object.hasOwn(value, "result")) promise.reject(Object.assign(fail(),
        Number.isInteger(value.error?.code) ? { rpcCode: value.error.code } : {}));
      else promise.resolve(value.result);
    }
  });
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed) { reject(fail()); return; }
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    try { send({ id, method, params }); } catch { rejectAll(); }
  });
  try {
    await request("initialize", { clientInfo: { name: "cli_link_recovery_reader", version: "0.3.13" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized", params: {} });
    return await read(request);
  } catch (error) { throw Object.assign(fail(), Number.isInteger(error?.rpcCode) ? { rpcCode: error.rpcCode } : {}); }
  finally {
    clearTimeout(timer);
    rejectAll();
    if (!exited && !child.killed && child.exitCode == null && child.signalCode == null) await endMetadataInput(child);
  }
}

// Keep this preference visible while the guard is off. Runtime callers also check recover.
// Resource-bound/encrypted items require a new chat; explicit false preserves an opt-out.
export const resourceMismatchRecoveryEnabled = record => record?.agentType === "codex"
  && record?.recoverySettings?.restartOnResourceMismatch !== false;
// Session, claim and duplicate-send checks happen before queuing this reminder.
export const codexRecoveryReminder = () => "继续";
