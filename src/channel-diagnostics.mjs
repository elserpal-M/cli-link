import http from "node:http";
import https from "node:https";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdir, readFile, stat } from "node:fs/promises";
import * as zlib from "node:zlib";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { readReplayRequest, decodeReplayJson, decodeReplayText } from "./response-replay-compatibility.mjs";
import { createOutboundRedactor, isRedactableEndpoint, readOutboundRequest } from "./outbound-redaction.mjs";
import { ResponseTextStream } from "./response-text-stream.mjs";
import { canRetryInvalidReasoning, canRetrySessionBinding, canRetryInvalidToolType, serializeWebSearchHistory, canRetryMissingCallId, serializeUnsolicitedToolOutputs, omitReasoningCiphertext, omitFunctionOutputCiphertext,
  hasReplayCiphertext, ReplayFailureReader, MAX_REPLAY_FAILURE_BYTES, MAX_REPLAY_PRELUDE_BYTES } from "./response-replay-fallback.mjs";
import { CaptureResponseReader, MAX_CAPTURE_BODY, requestMetadata, projectRequestMetadata,
  projectResponseMetadata, safeCaptureId, transportNodeCode } from "./capture-metadata.mjs";
import { relayFailureTag } from "./recovery-errors.mjs";
import { CORRELATION_HEADER, requestCorrelation, requestTurn } from "./request-correlation.mjs";
import { recordGuardIncident } from "./guard-incidents.mjs";
import { createProxyAgents, proxySecrets, relayProxyEnvironment } from "./network-proxy.mjs";
import { neonTransport, neonModelCatalog, prepareNeonRequest, startNeonStream } from "./neon-transport.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const TASK = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
export const DIAGNOSTIC_LIMITS = Object.freeze({ records: 200, bytes: 2 * 1024 * 1024 });
const finite = value => Number.isFinite(value) && value >= 0 ? value : 0;
const safeText = (value, max = 200) => typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null;
const uuid = value => typeof value === "string" && UUID.test(value) ? value : null;
const timestamp = value => typeof value === "string" && value.length <= 32 && Number.isFinite(Date.parse(value)) ? value : null;
const channelIdentity = value => Object.fromEntries(["id", "name", "host", "model", "protocol"].map(key => [key, safeText(value?.[key])]));
const ENDPOINTS = ["/responses", "/responses/compact", "/models", "/chat/completions", "/messages", "/messages/count_tokens", "/generateContent", "/streamGenerateContent", "/countTokens"];
function diagnosticEndpoint(pathname, protocol) {
  if (protocol === "chat-completions") return /^\/(?:v1\/)?(?:chat\/completions|models)$/.test(pathname) ? pathname.replace(/^\/v1/, "") : "other";
  if (protocol === "messages") return /^\/(?:v1\/)?messages(?:\/count_tokens)?$/.test(pathname) ? pathname.replace(/^\/v1/, "") : "other";
  if (protocol === "gemini") {
    const action = /^\/(?:v1(?:beta|alpha)?\/)?models\/[^/]+:(generateContent|streamGenerateContent|countTokens)$/.exec(pathname)?.[1];
    return action ? "/" + action : "other";
  }
  return ["/responses", "/responses/compact", "/models"].includes(pathname) ? pathname : "other";
}
const fail = code => { const error = new Error("Channel diagnostics are unavailable. Check this window in the panel."); error.name = "ChannelDiagnosticsError"; error.code = code; return error; };

export function diagnosticLocation(root, identity) {
  if (identity.client === "codex-desktop") {
    if (!uuid(identity.serviceId)) throw fail("invalid_diagnostics_identity");
    return path.resolve(root, ".runtime", "channel-diagnostics", "desktop", identity.serviceId + ".json");
  }
  if (!PROJECT.test(identity.project ?? "") || !uuid(identity.terminalId)) throw fail("invalid_diagnostics_identity");
  return path.resolve(root, ".runtime", "channel-diagnostics", "cli", identity.project, identity.terminalId + ".json");
}
function projectRecord(record) {
  if (!uuid(record?.id) || !uuid(record?.runId)) return null;
  const turnId = ["request_header", "subagent"].includes(record.windowAssociation) && uuid(record.sessionId)
    && record.method === "POST" && record.endpoint === "/responses" ? uuid(record.turnId) : null;
  return {
    id: record.id, at: timestamp(record.at), runId: record.runId, sessionId: uuid(record.sessionId),
    ...(record.windowAssociation === "subagent" && uuid(record.parentThreadId) ? { parentThreadId: record.parentThreadId.toLowerCase() } : {}),
    ...(turnId ? { turnId: turnId.toLowerCase() } : {}),
    windowAssociation: ["runner", "request_header", "subagent", "unconfirmed"].includes(record.windowAssociation) ? record.windowAssociation : "unconfirmed",
    taskId: typeof record.taskId === "string" && TASK.test(record.taskId) ? record.taskId : null,
    attempt: Number.isSafeInteger(record.attempt) && record.attempt > 0 ? record.attempt : null,
    taskAssociation: ["claimed", "none", "unavailable"].includes(record.taskAssociation) ? record.taskAssociation : "unavailable",
    channel: channelIdentity(record.channel), method: ["GET", "POST", "DELETE"].includes(record.method) ? record.method : null,
    endpoint: ENDPOINTS.includes(record.endpoint) ? record.endpoint : "other",
    request: projectRequestMetadata(record.request), result: projectResponseMetadata(record.result),
  };
}
function publicSnapshot(value, includeRecords = true) {
  const port = value.connection?.port ?? value.port;
  const liveCapability = key => value.state === "running" && typeof value[key] === "boolean" ? value[key] : null;
  return {
    schemaVersion: 1, client: value.client ?? "codex-cli", project: value.project, terminalId: value.terminalId,
    serviceId: uuid(value.serviceId), runId: uuid(value.runId), pid: finite(value.pid), port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : null,
    state: ["running", "stopped"].includes(value.state) ? value.state : "unavailable",
    replayCompatibility: value.replayCompatibility === true,
    replayCompatibilityVersion: value.replayCompatibilityVersion === 1 ? 1 : 0,
    outboundRedaction: value.outboundRedaction === true,
    outboundRedactionVersion: value.outboundRedactionVersion === 1 ? 1 : 0,
    messageEventCapture: liveCapability("messageEventCapture"), responseTextRepairSupported: liveCapability("responseTextRepairSupported"),
    startedAt: timestamp(value.startedAt), stoppedAt: timestamp(value.stoppedAt), channel: channelIdentity(value.channel),
    inflight: finite(value.inflight), storageFailed: value.storageFailed === true,
    droppedRecords: finite(value.droppedRecords), passedWithoutRecording: finite(value.passedWithoutRecording),
    limits: DIAGNOSTIC_LIMITS,
    records: includeRecords && Array.isArray(value.records)
      ? value.records.slice(-DIAGNOSTIC_LIMITS.records).map(projectRecord).filter(Boolean) : [],
  };
}
async function readStored(file, identity) {
  try {
    if ((await stat(file)).size > DIAGNOSTIC_LIMITS.bytes + 65536) throw fail("diagnostics_storage_unavailable");
    const saved = JSON.parse(await readFile(file, "utf8"));
    if (saved.schemaVersion !== 1 || saved.project !== identity.project || saved.terminalId !== identity.terminalId
      || (saved.client ?? "codex-cli") !== (identity.client ?? "codex-cli") || saved.serviceId !== identity.serviceId
      || !uuid(saved.runId) || !Array.isArray(saved.records)) throw fail("diagnostics_storage_unavailable");
    return saved;
  } catch (error) { if (error.code === "ENOENT") return null; throw fail("diagnostics_storage_unavailable"); }
}
function readLive(connection, action, includeRecords = true) {
  return new Promise((resolve, reject) => {
    if (!Number.isInteger(connection?.port) || connection.port < 1 || connection.port > 65535
      || !/^[a-f0-9]{64}$/.test(connection.token ?? "")) return reject(fail("diagnostics_unavailable"));
    const endpoint = action === "stop" ? "/stop" : includeRecords ? "/snapshot" : "/snapshot?records=0";
    const req = http.request({ hostname: "127.0.0.1", port: connection.port,
      path: "/" + connection.token + endpoint, method: action === "stop" ? "POST" : "GET", agent: false }, res => {
      const chunks = []; let size = 0;
      res.on("data", chunk => {
        size += chunk.length;
        if (size > DIAGNOSTIC_LIMITS.bytes + 65536) res.destroy(fail("diagnostics_unavailable"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (res.statusCode !== 200) throw fail(value.error === "diagnostics_in_use" ? "diagnostics_in_use" : "diagnostics_unavailable");
          resolve(value);
        } catch (error) { reject(error.name === "ChannelDiagnosticsError" ? error : fail("diagnostics_unavailable")); }
      });
    });
    const timer = setTimeout(() => req.destroy(fail("diagnostics_unavailable")), 1000);
    req.on("close", () => clearTimeout(timer)); req.on("error", reject);
    req.end();
  });
}
export async function readChannelDiagnostics(root, identity, { includeRecords = true } = {}) {
  const file = diagnosticLocation(root, identity);
  let saved;
  try { saved = await readStored(file, identity); }
  catch { return { project: identity.project, terminalId: identity.terminalId, state: "unavailable", storageFailed: true, limits: DIAGNOSTIC_LIMITS, records: [] }; }
  if (!saved) return { project: identity.project, terminalId: identity.terminalId, state: "off", storageFailed: false, limits: DIAGNOSTIC_LIMITS, records: [] };
  let result;
  if (saved.state === "running") {
    try {
      const live = await readLive(saved.connection, "snapshot", includeRecords);
      if (live.project !== identity.project || live.terminalId !== identity.terminalId || live.runId !== saved.runId
        || live.serviceId !== (identity.serviceId ?? null))
        throw fail("diagnostics_unavailable");
      result = publicSnapshot(live, includeRecords);
    } catch { result = { ...publicSnapshot({ ...saved, state: "unavailable" }, includeRecords), inflight: null }; }
  } else result = publicSnapshot(saved, includeRecords);
  return { ...result, ...(identity.runId ? { currentRun: result.runId === identity.runId } : {}) };
}
export async function stopChannelDiagnostics(root, identity) {
  const saved = await readStored(diagnosticLocation(root, identity), identity);
  if (!saved || saved.state === "stopped") return { stopped: true };
  return readLive(saved.connection, "stop");
}
export async function diagnosticConnection(root, identity) {
  const saved = await readStored(diagnosticLocation(root, identity), identity);
  return saved?.connection ?? null;
}

// Client-supplied identifiers are used only as observed labels. A missing or
// conflicting header never inherits the Desktop window selected in the panel.
export function requestSession(headers, { desktop = false } = {}) {
  const values = [];
  for (const key of desktop ? ["session_id", "x-codex-session-id", "thread-id"] : ["session_id", "x-codex-session-id"]) {
    if (headers[key] !== undefined) { const value = uuid(headers[key]); if (!value) return null; values.push(value.toLowerCase()); }
  }
  if (headers["x-codex-turn-metadata"] !== undefined) {
    const raw = headers["x-codex-turn-metadata"];
    try {
      if (typeof raw !== "string" || raw.length > 4096) return null;
      const value = JSON.parse(raw)?.thread_id;
      if (value !== undefined) { if (!uuid(value)) return null; values.push(value.toLowerCase()); }
    } catch { return null; }
  }
  return values.length && values.every(value => value === values[0]) ? values[0] : null;
}
function upstreamURL(value) {
  let target;
  try { target = new URL(value); } catch { throw fail("invalid_diagnostics_upstream"); }
  if (target.username || target.password || target.search || target.hash
    || !(target.protocol === "https:" || target.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)))
    throw fail("invalid_diagnostics_upstream");
  return target;
}
function cleanHeaders(headers) {
  const excluded = new Set(HOP);
  String(headers.connection || "").split(",").forEach(value => excluded.add(value.trim().toLowerCase()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !excluded.has(name.toLowerCase())
    && !/^x-(?:cli-link|local-capture)-/i.test(name)));
}
function decompressor(encoding) {
  // Header values may select only the listed codec factories, never inherited properties.
  return ({ __proto__: null, gzip: zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress,
    zstd: zlib.createZstdDecompress })[encoding]?.();
}
// Decode an observation copy only. Neither a parsing failure nor a size limit
// changes the bytes, headers or backpressure of the original HTTP exchange.
function metadataObserver(encoding, feed, end, unavailable) {
  encoding = String(encoding || "").toLowerCase();
  let decoder;
  let finished = false, ending = false, bytes = 0, resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const finish = problem => {
    if (finished) return;
    finished = true;
    if (problem) unavailable(problem);
    else end();
    decoder?.destroy(); resolveDone();
  };
  try { decoder = decompressor(encoding); }
  catch { finish("unavailable"); }
  if (decoder) {
    decoder.on("data", chunk => { if (!finished && feed(chunk) === false) finish("truncated"); });
    decoder.on("end", () => finish());
    decoder.on("error", () => finish("unavailable"));
  } else if (encoding && encoding !== "identity") finish("unavailable");
  return { done,
    feed(chunk) {
      if (finished || ending) return;
      bytes += chunk.length;
      if (bytes > MAX_CAPTURE_BODY) return finish("truncated");
      if (decoder) decoder.write(chunk);
      else if (feed(chunk) === false) finish("truncated");
    },
    end() { if (finished || ending) return; ending = true; if (decoder) decoder.end(); else finish(); },
    abort() { finish("unavailable"); },
  };
}
// 返回这次是否真的写出了响应；已经开始转发或连接已断时什么都不写。
function json(res, status, data) {
  if (res.destroyed || res.headersSent) return false;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(data));
  return true;
}
// 中转自己回的 502/504 只带：按错误码归的类、卡在哪一步、白名单内的 Node 错误码、上游 origin。
// 不带原始错误文字（可能含地址、证书细节）、上游路径和令牌。
const FAILURE_REASONS = new Map([["ECONNREFUSED", "refused"],
  ["ENOTFOUND", "dns_failed"], ["EAI_AGAIN", "dns_failed"], ["EAI_FAIL", "dns_failed"], ["EAI_NODATA", "dns_failed"],
  ["ENETUNREACH", "unreachable"], ["EHOSTUNREACH", "unreachable"], ["ENETDOWN", "unreachable"], ["EHOSTDOWN", "unreachable"], ["EADDRNOTAVAIL", "unreachable"],
  ["ETIMEDOUT", "timeout"], ["ERR_SOCKET_CONNECTION_TIMEOUT", "timeout"], ["ECONNRESET", "reset"], ["EPIPE", "reset"], ["ECONNABORTED", "reset"]]);
const failureReason = error => {
  const code = typeof error?.code === "string" ? error.code : "";
  return FAILURE_REASONS.get(code) ?? (/^(?:ERR_TLS_|ERR_SSL_|ERR_OSSL_|EPROTO$|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/.test(code) ? "tls_failed" : "unknown");
};
const nodeCode = error => transportNodeCode(error?.code) ?? null;
const REASON_TEXT = { refused: "连接被拒绝", dns_failed: "域名解析失败", unreachable: "网络不可达", timeout: "超时",
  reset: "连接被断开", tls_failed: "证书或加密协商失败", unknown: "出现未分类的网络错误" };
const PHASE_TEXT = { connect: "建立连接时", tls: "TLS 握手时", awaiting_response: "等待响应时", response: "接收响应时" };
// Codex 只显示 error.message，所以 type 字样和错误码也放进 message，守护规则和超时分类才认得出。
function relayFailureBody(target, { code, reason, phase, node, elapsedMs }) {
  const upstream = target.origin;
  const detail = code === "upstream_timeout" ? `中转等上游 ${upstream} 超时：${PHASE_TEXT[phase]}，本次请求已用 ${elapsedMs} 毫秒`
    : `中转访问上游 ${upstream} 失败：${PHASE_TEXT[phase]}${REASON_TEXT[reason]}`;
  return { error: { type: "channel_diagnostics_transport_error", code, reason, phase, node_code: node, upstream,
    message: detail + relayFailureTag(code) } };
}

// The runner owns this server. Fixed relays forward the CLI's authorization;
// window-owned live routes resolve private credentials in memory per selection.
// Only public channel metadata is retained in snapshots and on disk.
export async function startChannelDiagnostics({ root, project, terminalId, serviceId, client = "codex-cli", runId, channel, upstream,
  connection, context = async () => ({}), canStop = async () => false, timeoutMs = 600000, limits = DIAGNOSTIC_LIMITS,
  replayCompatibility = false, readReplayEnabled, outboundRedaction = false, dynamicRoute = false, protocol = "responses", privateHeaderNames = [], proxyEnv, nativeModel,
  protectedSessionIds = [], protectedSessionRevision = -1 } = {}) {
  if (!uuid(runId)) throw fail("invalid_diagnostics_identity");
  if (typeof replayCompatibility !== "boolean") throw fail("invalid_replay_compatibility");
  if (typeof outboundRedaction !== "boolean") throw fail("invalid_outbound_redaction");
  if (!["responses", "messages", "gemini", "chat-completions"].includes(protocol) || protocol !== "responses" && replayCompatibility)
    throw fail("invalid_diagnostics_protocol");
  const identity = { client, project, terminalId, ...(serviceId ? { serviceId } : {}) }, file = diagnosticLocation(root, identity);
  const target = upstreamURL(upstream), token = connection?.token ?? randomBytes(32).toString("hex");
  const network = proxyEnv === undefined ? undefined : relayProxyEnvironment(proxyEnv, target.href);
  const proxyAgents = createProxyAgents();
  const correlation = requestCorrelation(root);
  const outboundRedactor = createOutboundRedactor({ maxTextBytes: MAX_CAPTURE_BODY });
  if (!/^[a-f0-9]{64}$/.test(token) || connection?.port !== undefined && (!Number.isInteger(connection.port) || connection.port < 0 || connection.port > 65535))
    throw fail("invalid_diagnostics_identity");
  const previous = await readStored(file, identity);
  const state = {
    schemaVersion: 1, ...identity, runId, pid: process.pid, channel: channelIdentity(channel), state: "running",
    replayCompatibility, replayCompatibilityVersion: 1,
    outboundRedaction, outboundRedactionVersion: 1,
    messageEventCapture: protocol === "responses", responseTextRepairSupported: protocol === "responses",
    startedAt: new Date().toISOString(), stoppedAt: null, storageFailed: false, inflight: 0,
    droppedRecords: finite(previous?.droppedRecords), passedWithoutRecording: finite(previous?.passedWithoutRecording),
    records: (previous?.records ?? []).map(projectRecord).filter(Boolean), connection: null,
  };
  const retention = { records: Number.isSafeInteger(limits.records) && limits.records > 0 ? Math.min(DIAGNOSTIC_LIMITS.records, limits.records) : DIAGNOSTIC_LIMITS.records,
    bytes: Number.isSafeInteger(limits.bytes) && limits.bytes >= 1024 ? Math.min(DIAGNOSTIC_LIMITS.bytes, limits.bytes) : DIAGNOSTIC_LIMITS.bytes };
  let writes = Promise.resolve(), closing, stopped = false, resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const jobs = new Set(), waiting = new Set();
  let selectedSessionRevision = Number.isSafeInteger(protectedSessionRevision) ? protectedSessionRevision : -1;
  const protectedSessions = new Set(protectedSessionIds.filter(id => uuid(id)).map(id => id.toLowerCase()));
  // Keep the replacement stable for later turns. Only upstream aliases live here;
  // native chat IDs, credentials and request bodies are never persisted in this map.
  const upstreamSessions = new Map();
  const inflight = () => { state.inflight = jobs.size + waiting.size; };
  function boundRecords() {
    const isLatestProtected = index => {
      const sessionId = state.records[index]?.sessionId;
      return Boolean(sessionId && protectedSessions.has(sessionId)
        && !state.records.slice(index + 1).some(row => row.sessionId === sessionId));
    };
    while (state.records.length && (state.records.length > retention.records
      || Buffer.byteLength(JSON.stringify(state.records)) > retention.bytes)) {
      const candidate = state.records.findIndex((_, rowIndex) => !isLatestProtected(rowIndex));
      const index = candidate < 0 ? 0 : candidate;
      state.records.splice(index, 1); state.droppedRecords++;
    }
  }
  async function persist(initial = false) {
    await mkdir(path.dirname(file), { recursive: true });
    const release = await acquireDirectoryLock(file + ".lock", { waitMs: 1000 });
    try {
      const disk = await readStored(file, identity);
      // A late flush from an older runner cannot replace a later run's log.
      if (!initial && disk?.runId !== runId) throw fail("diagnostics_run_changed");
      boundRecords();
      state.storageFailed = false;
      await atomicWrite(file, JSON.stringify(state) + "\n", { mode: 0o600 });
    } finally { await release(); }
  }
  function save(record, secrets) {
    const known = secrets.filter(value => typeof value === "string" && value.length > 0);
    const redact = value => typeof value === "string" ? known.reduce((text, secret) => text.split(secret).join("[redacted]"), value)
      : Array.isArray(value) ? value.map(redact) : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)])) : value;
    state.records.push(redact(projectRecord(record))); boundRecords();
    writes = writes.then(() => persist()).catch(() => { state.storageFailed = true; });
  }
  async function forward(req, res, suffix, source, preparedBody, ready) {
    const start = performance.now(), elapsed = () => Math.round(performance.now() - start);
    const nonstream = preparedBody?.nonstream;
    const requestTimeout = nonstream ? Math.min(timeoutMs, 300000) : timeoutMs;
    // Resolve once per accepted request. A switch affects later requests, never
    // an in-flight exchange or its bounded compatibility retries.
    const route = dynamicRoute ? source.route : null;
    const requestTarget = route ? upstreamURL(route.upstream) : target;
    const requestProxy = route?.proxyEnv ?? network;
    const dest = new URL(requestTarget.href);
    dest.pathname = requestTarget.pathname.replace(/\/+$/, "") + (nonstream?.pathname ?? suffix.pathname);
    dest.search = nonstream?.search ?? suffix.search;
    const headers = cleanHeaders(req.headers);
    for (const key of ["host", "origin", "referer", "cookie"]) delete headers[key];
    if (route) {
      delete headers["authorization"]; delete headers["x-api-key"];
      delete headers["openai-organization"]; delete headers["openai-project"];
      delete headers["chatgpt-account-id"];
      if (protocol === "messages") Object.assign(headers, route.headers);
      else headers.authorization = route.authorization;
    }
    const nativeSession = preparedBody?.request ? requestSession(headers) : null;
    const sessionKey = nativeSession ? createHash("sha256").update(JSON.stringify([
      requestTarget.href, nativeSession, headers.authorization, headers["x-api-key"], preparedBody.request.model,
    ])).digest("hex") : null;
    let upstreamSession = nativeSession;
    function useSession(id, request) {
      const previousSession = upstreamSession;
      upstreamSession = id;
      headers.session_id = id;
      if (headers["x-codex-session-id"] !== undefined) headers["x-codex-session-id"] = id;
      if (headers["x-codex-turn-metadata"] !== undefined) {
        const metadata = JSON.parse(headers["x-codex-turn-metadata"]);
        if (metadata?.thread_id !== undefined) headers["x-codex-turn-metadata"] = JSON.stringify({ ...metadata, thread_id: id });
      }
      return [nativeSession, previousSession].includes(request.prompt_cache_key) ? { ...request, prompt_cache_key: id } : request;
    }
    const rememberedSession = sessionKey && upstreamSessions.get(sessionKey);
    if (rememberedSession) {
      upstreamSessions.delete(sessionKey); upstreamSessions.set(sessionKey, rememberedSession);
      const request = useSession(rememberedSession, preparedBody.request);
      if (request !== preparedBody.request) preparedBody = { ...preparedBody, request, body: Buffer.from(JSON.stringify(request)), changed: true };
    }
    if (preparedBody) {
      headers["content-length"] = String(preparedBody.body.length);
      if (preparedBody.changed) delete headers["content-encoding"];
    }
    const repairTextStream = !nonstream && req.method === "POST" && protocol === "responses" && suffix.pathname === "/responses";
    if (nonstream || repairTextStream) headers["accept-encoding"] = "identity";
    let replayRequest = preparedBody?.request;
    const compatibilityMetadata = preparedBody ? {
      ...(!nonstream && preparedBody.removedIds !== undefined ? {
        replay_item_ids_removed: preparedBody.removedIds,
        ...(preparedBody.skipped ? { replay_compatibility_skipped: preparedBody.skipped } : {}),
      } : {}),
      ...(preparedBody.outboundRedactionApplied ? {
        outbound_redaction_applied: true,
        outbound_redactions: preparedBody.outboundRedactions ?? 0,
      } : {}),
    } : {};
    const secrets = [headers.authorization, typeof headers.authorization === "string" ? headers.authorization.replace(/^Bearer\s+/i, "") : null,
      headers["x-api-key"], headers["x-goog-api-key"], dest.searchParams.get("key"),
      ...privateHeaderNames.map(name => headers[name.toLowerCase()]), ...proxySecrets(requestProxy)];
    const record = {
      id: randomUUID(), at: new Date().toISOString(), runId, sessionId: source.sessionId, taskId: source.taskId,
      ...(source.windowAssociation === "subagent" && uuid(source.parentThreadId) ? { parentThreadId: source.parentThreadId } : {}),
      attempt: source.attempt, taskAssociation: source.taskAssociation, windowAssociation: source.windowAssociation ?? (client === "codex-desktop" ? "unconfirmed" : "runner"),
      channel: channelIdentity(route?.channel ?? state.channel), method: req.method,
      endpoint: diagnosticEndpoint(suffix.pathname, protocol),
      request: { authorization_present: Boolean(headers.authorization || headers["x-api-key"] || headers["x-goog-api-key"] || dest.searchParams.get("key")), body_bytes: 0, ...compatibilityMetadata }, result: {},
    };
    const routesCcs = /^ccs-routing:(codex|claude)$/.test(record.channel.id ?? "")
      && ["127.0.0.1", "localhost", "[::1]"].includes(requestTarget.hostname);
    const hasRequestSession = ["session_id", "x-codex-session-id", "x-codex-turn-metadata"].some(key => req.headers[key] !== undefined);
    const linkedSession = protocol === "responses" && hasRequestSession ? requestSession(req.headers) : source.sessionId;
    const linked = source.inheritedCorrelation ?? (routesCcs ? {
      requestId: record.id, client, windowId: client === "codex-desktop" ? source.sessionId : terminalId,
      runId, sessionId: linkedSession, nativeEventId: protocol === "responses" ? requestTurn(req.headers, linkedSession) : source.nativeEventId,
      title: source.title,
    } : null);
    // Only the CCS hop carries the opaque context. Inner relays consume it;
    // cleanHeaders removes it before any direct provider request or response.
    if (routesCcs && linked) {
      const sealed = await correlation.seal(linked);
      if (sealed) headers[CORRELATION_HEADER] = sealed;
    }
    if (stopped || res.destroyed) return res.destroy();
    const networkLease = proxyAgents.acquire(requestProxy, requestTarget.href);
    const capture = source.capture !== false;
    // A shared Desktop route can retain an unconfirmed request without attributing message events to a selected chat.
    const recordMessageEvents = capture && (client !== "codex-desktop" || ["request_header", "subagent"].includes(record.windowAssociation));
    if (recordMessageEvents && client === "codex-desktop" && req.method === "POST" && record.endpoint === "/responses")
      record.turnId = requestTurn(req.headers, record.sessionId);
    let outbound, upstreamRes, responseObserver, replayObserver, transportDone = false, neonStream;
    let connectTimer, retryTimer, transportRetries = 0;
    let requestChunks = [], requestBytes = 0;
    const requestObserver = capture ? metadataObserver(headers["content-encoding"], chunk => {
      requestBytes += chunk.length;
      if (requestBytes > MAX_CAPTURE_BODY) return false;
      requestChunks.push(chunk);
    }, () => {
      const size = record.request.body_bytes;
      const model = protocol === "gemini" ? safeCaptureId(/\/models\/([^/:]+):/.exec(suffix.pathname)?.[1]) : undefined;
      record.request = { ...requestMetadata(Buffer.concat(requestChunks), record.request.authorization_present, protocol, model), body_bytes: size, ...compatibilityMetadata };
      requestChunks = [];
    }, problem => { requestChunks = []; record.request[problem === "truncated" ? "metadata_truncated" : "metadata_unavailable"] = true; }) : null;
    let resolveDone;
    const job = { cancel: () => finishTransport("window_closed"), done: new Promise(resolve => { resolveDone = resolve; }) };
    jobs.add(job); ready();
    function finishTransport(problem) {
      if (transportDone) return;
      transportDone = true;
      clearTimeout(connectTimer);
      clearTimeout(retryTimer);
      neonStream?.close();
      networkLease.release();
      replayRequest = undefined;
      if (problem) {
        record.result.transport_error = problem;
        replayObserver?.abort();
        upstreamRes?.destroy(); outbound?.destroy();
        if (!res.destroyed && !res.writableEnded) res.destroy();
      }
      record.result.elapsed_ms = elapsed();
      if (req.complete) requestObserver?.end(); else requestObserver?.abort();
      responseObserver?.end();
      Promise.all([requestObserver?.done, responseObserver?.done]).then(async () => {
        if (linked && record.result.policy_code) await recordGuardIncident(root, {
          client: linked.client, windowId: linked.windowId, title: linked.title, sessionId: linked.sessionId,
          nativeEventId: linked.nativeEventId, requestId: linked.requestId,
          sourceId: `request:${linked.requestId}:${record.id}`, sourceType: routesCcs ? "aggregate" : "request",
          at: new Date().toISOString(), timeSource: "observed", code: record.result.policy_code, reason: record.result.policy_reason,
          channel: routesCcs ? null : record.channel, channelSource: "at_failure",
        });
        jobs.delete(job); inflight();
        if (capture) save(record, secrets);
        else {
          state.passedWithoutRecording++;
          // Live routing with capture off needs no per-request disk write.
          // The live snapshot and final close still retain this counter.
          if (!dynamicRoute) writes = writes.then(() => persist()).catch(() => { state.storageFailed = true; });
        }
        resolveDone();
      });
    }
    // Each distinct repair can run once: ciphertext/session, completed searches,
    // and unsolicited notifications. At most three different repairs total.
    // Repeating either error never turns into a retry loop.
    let fallbackAttempts = 0, replayFallbackAttempts = 0, toolHistoryAttempts = 0, notificationAttempts = 0;
    // 还没给客户端写任何东西时回可读的 502/504；已经开始转发，json() 不再写，只能断开。
    // node 是白名单内的 Node 错误码；中转自己的计时器超时没有错误码，为 null。
    function relayFailure(status, problem, reason, phase, node = null) {
      if (transportDone) return;
      Object.assign(record.result, { transport_reason: reason, transport_phase: phase, ...(node ? { transport_node_code: node } : {}) });
      // 连不上时客户端可能还在上传正文。不再往上游送，剩下的读掉丢弃，
      // 否则这个长连接卡在没读完的正文上，客户端发不完也收不到下一个响应。
      req.unpipe(); req.resume();
      const body = relayFailureBody(requestTarget, { code: problem, reason, phase, node, elapsedMs: elapsed() });
      // 只有真的回了这份 JSON 才记 relay_status；http_status 只留给上游真实回的状态。
      if (neonStream) neonStream.error(status, problem, body.error?.message ?? "Upstream connection failed.");
      else if (json(res, status, body)) record.result.relay_status = status;
      finishTransport(problem);
    }
    // 已收到响应头后上游出错或断开：客户端那边只能断开，不补 JSON，也不重试。
    function interrupted(error) {
      if (transportDone) return;
      const node = nodeCode(error);
      Object.assign(record.result, { transport_reason: error ? failureReason(error) : "reset", transport_phase: "response",
        ...(node ? { transport_node_code: node } : {}) });
      if (neonStream) neonStream.error(502, "upstream_interrupted", "Upstream generation was interrupted; no tool call was forwarded.");
      finishTransport("upstream_interrupted");
    }
    function transientHandshake(error) {
      const code = error?.code ?? "";
      if (!code) return error?.message === "socket hang up";
      if (["ECONNRESET", "ECONNABORTED", "EPIPE"].includes(code)) return true;
      if (!/^(?:EPROTO$|ERR_TLS_|ERR_SSL_)/.test(code)) return false;
      // OpenSSL can report certificate alerts under a generic protocol code.
      return !/cert|self.signed|unknown.ca|unable.to|verify|altname|timeout|wrong.version|unsupported.protocol|invalid.protocol/i
        .test(`${code} ${error.reason ?? ""} ${error.message ?? ""}`);
    }
    function issue(body, fresh = false) {
      // 这一次请求走到了哪一步：建连、TLS 握手、等响应头，还是已经在收响应。
      let phase = "connect";
      const agent = fresh ? networkLease.freshAgent() : networkLease.agent;
      const exchange = (dest.protocol === "https:" ? https : http).request(dest, { method: req.method, headers, agent }, response => {
        clearTimeout(connectTimer);
        upstreamRes = response; phase = "response";
        if (transportDone || res.destroyed) { response.destroy(); finishTransport("client_disconnected"); return; }
        record.result.http_status = response.statusCode; record.result.first_byte_ms = elapsed();
        record.result.request_id = safeCaptureId(response.headers["x-request-id"] ?? response.headers["request-id"]);
        const responseHeaders = cleanHeaders(response.headers); delete responseHeaders["set-cookie"];
        if (neonStream) {
          const chunks = []; let bytes = 0;
          response.on("data", chunk => {
            bytes += chunk.length;
            if (bytes > MAX_CAPTURE_BODY) {
              neonStream.error(502, "upstream_response_too_large", "The upstream JSON response exceeded the supported size.");
              finishTransport("upstream_response_too_large");
            } else chunks.push(chunk);
          });
          response.on("end", () => {
            if (transportDone || res.destroyed) return;
            const raw = Buffer.concat(chunks);
            const { value } = decodeReplayJson(raw, response.headers["content-encoding"], MAX_CAPTURE_BODY);
            chunks.length = 0;
            if (capture || linked) {
              const reader = new CaptureResponseReader("application/json", record.result, elapsed, protocol);
              if (value) reader.feed(Buffer.from(JSON.stringify(value)));
              reader.end();
            }
            if (typeof value?.error?.message === "string")
              value.error.message = secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[redacted]"), value.error.message);
            neonStream.end(value, response.statusCode || 502);
          });
          response.on("error", interrupted);
          response.on("aborted", () => interrupted());
          return;
        }
        const streamReader = response.statusCode === 200 && replayFallbackAttempts === 0 && suffix.pathname === "/responses"
          && /text\/event-stream/i.test(response.headers["content-type"] || "") && hasReplayCiphertext(replayRequest)
          ? new ReplayFailureReader() : null;
        const writeChunk = chunk => { if (!res.write(chunk)) response.pause(); };
        const textStream = repairTextStream && response.statusCode === 200 && /^text\/event-stream(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")
          && (!response.headers["content-encoding"] || response.headers["content-encoding"] === "identity")
          ? new ResponseTextStream(writeChunk) : null;
        if (textStream) {
          for (const name of ["content-length", "etag", "content-md5", "digest", "content-digest", "repr-digest"]) delete responseHeaders[name];
        }
        let buffering = Boolean(replayRequest && fallbackAttempts < 3 && ([400, 409].includes(response.statusCode) || streamReader));
        let errorBytes = 0, errorChunks = [];
        const startResponse = () => {
          if (res.headersSent) return;
          // Once response bytes can reach the client, this request cannot retry.
          // Do not retain a potentially large parsed history for the whole SSE stream.
          replayRequest = undefined;
          res.writeHead(response.statusCode || 502, responseHeaders);
          if (capture || linked) {
            const reader = new CaptureResponseReader(response.headers["content-type"], record.result, elapsed, protocol, recordMessageEvents);
            responseObserver = metadataObserver(response.headers["content-encoding"], chunk => { reader.feed(chunk); return !reader.oversized; },
              () => reader.end(), problem => { record.result[problem === "truncated" ? "metadata_truncated" : "metadata_unavailable"] = true; });
          }
        };
        const forwardChunk = chunk => {
          responseObserver?.feed(chunk);
          if (textStream) textStream.feed(chunk);
          else writeChunk(chunk);
        };
        const flushError = () => { startResponse(); for (const chunk of errorChunks) forwardChunk(chunk); errorChunks = []; };
        const passStream = () => {
          if (!buffering || transportDone || res.destroyed) return;
          buffering = false; flushError(); replayObserver?.abort();
        };
        replayObserver = streamReader ? metadataObserver(response.headers["content-encoding"], chunk => {
          streamReader.feed(chunk); if (streamReader.passthrough) passStream(); return !streamReader.passthrough;
        }, () => { streamReader.end(); if (streamReader.passthrough) passStream(); }, passStream) : null;
        if (!buffering) startResponse();
        response.on("data", chunk => {
          if (buffering) {
            errorBytes += chunk.length;
            if (errorBytes <= (streamReader ? MAX_REPLAY_PRELUDE_BYTES : MAX_REPLAY_FAILURE_BYTES)) { errorChunks.push(chunk); replayObserver?.feed(chunk); return; }
            // Large/unknown failures remain byte-for-byte transparent and cannot retry.
            buffering = false; flushError(); replayObserver?.abort();
          }
          forwardChunk(chunk);
        });
        const resume = () => response.resume();
        res.on("drain", resume);
        response.on("end", async () => {
          res.off("drain", resume);
          replayObserver?.end(); await replayObserver?.done;
          if (transportDone || res.destroyed) return;
          if (buffering) {
            const rawError = Buffer.concat(errorChunks);
            const options = { status: response.statusCode, responseStarted: res.headersSent, attempts: replayFallbackAttempts };
            const rebind = Boolean(sessionKey && canRetrySessionBinding({ ...options,
              errorBody: decodeReplayText(rawError, response.headers["content-encoding"], MAX_REPLAY_FAILURE_BYTES).text }));
            const failure = streamReader ? streamReader.failure : decodeReplayJson(rawError, response.headers["content-encoding"], MAX_REPLAY_FAILURE_BYTES).value;
            const retryable = canRetryInvalidReasoning({ ...options, errorBody: JSON.stringify(failure) });
            const toolHistory = suffix.pathname === "/responses" && canRetryInvalidToolType({ ...options, attempts: toolHistoryAttempts,
              errorBody: JSON.stringify(failure) }) ? serializeWebSearchHistory(replayRequest) : null;
            const notificationHistory = suffix.pathname === "/responses" && canRetryMissingCallId({ ...options, attempts: notificationAttempts,
              errorBody: JSON.stringify(failure) }) ? serializeUnsolicitedToolOutputs(replayRequest) : null;
            const fallback = rebind || retryable ? (retryable
              ? omitFunctionOutputCiphertext(replayRequest, failure) : omitReasoningCiphertext(replayRequest)) : toolHistory ?? notificationHistory;
            if (rebind || fallback?.removedCiphertexts || fallback?.convertedItems) {
              if (rebind) {
                // Concurrent rejections of the same old binding share one replacement.
                const current = upstreamSessions.get(sessionKey);
                const replacement = current && current !== upstreamSession ? current : randomUUID();
                upstreamSessions.delete(sessionKey); upstreamSessions.set(sessionKey, replacement);
                if (upstreamSessions.size > 1024) upstreamSessions.delete(upstreamSessions.keys().next().value);
                fallback.request = useSession(replacement, fallback.request);
                compatibilityMetadata.replay_session_rebound = true;
              }
              fallbackAttempts++;
              if (notificationHistory?.convertedItems) {
                notificationAttempts++;
                compatibilityMetadata.replay_notifications_converted = fallback.convertedItems;
              } else if (fallback.convertedItems) {
                toolHistoryAttempts++;
                compatibilityMetadata.replay_web_search_items_converted = fallback.convertedItems;
              } else {
                replayFallbackAttempts++;
                compatibilityMetadata.replay_ciphertexts_removed = fallback.removedCiphertexts;
              }
              compatibilityMetadata.replay_fallback_attempts = fallbackAttempts;
              Object.assign(record.request, compatibilityMetadata);
              const retryBody = Buffer.from(JSON.stringify(fallback.request));
              headers["content-length"] = String(retryBody.length); delete headers["content-encoding"];
              errorChunks = []; upstreamRes = null; replayObserver = null;
              // 记录只反映最后一次：被重试掉的 400 不能留在 http_status 里，
              // 否则重试连不上时会和 relay_status 同时出现，看起来像上游回过东西。
              delete record.result.http_status; delete record.result.first_byte_ms; delete record.result.request_id;
              replayRequest = fallbackAttempts < 3 ? fallback.request : undefined;
              issue(retryBody); return;
            }
            flushError();
          }
          if (textStream) {
            textStream.flush();
            if (recordMessageEvents) record.result.response_text_repaired = textStream.repaired;
          }
          responseObserver?.end(); res.end();
        });
        response.on("error", error => { if (outbound === exchange) interrupted(error); });
        response.on("aborted", () => { if (outbound === exchange) interrupted(); });
      });
      outbound = exchange;
      // Do not queue even the HTTP headers on a retryable exchange until TCP
      // (and TLS, if applicable) is ready. A streamed upload is never replayed.
      const replayable = body != null || (!req.headers["transfer-encoding"] && (req.headers["content-length"] ?? "0") === "0");
      const timeout = () => {
        if (outbound === exchange) relayFailure(504, "upstream_timeout", "timeout", phase);
      };
      const connected = () => {
        if (outbound !== exchange || transportDone) return;
        clearTimeout(connectTimer);
        phase = "awaiting_response";
        if (replayable) exchange.end(body);
        body = undefined;
      };
      // Backoff and all connection attempts share the original time budget.
      connectTimer = setTimeout(timeout, Math.max(1, requestTimeout - elapsed()));
      exchange.once("socket", socket => {
        if (!socket.connecting && !socket.secureConnecting) { connected(); return; }
        socket.setTimeout(Math.min(30_000, requestTimeout));
        if (dest.protocol === "https:") {
          if (socket.connecting) socket.once("connect", () => { if (phase === "connect") phase = "tls"; });
          else phase = "tls"; // TLS over a connected tunnel
          socket.once("secureConnect", connected);
        } else socket.once("connect", connected);
      });
      exchange.setTimeout(requestTimeout, timeout);
      exchange.on("error", error => {
        if (outbound !== exchange || transportDone) return;
        if (phase === "response") return interrupted(error);
        if (req.aborted || res.destroyed || stopped) return finishTransport("client_disconnected");
        if ((phase === "connect" || phase === "tls") && replayable && !exchange.headersSent && !exchange.reusedSocket
          && !upstreamRes && !res.headersSent && !fallbackAttempts && transportRetries < 2 && transientHandshake(error)) {
          const delay = transportRetries ? 400 + Math.random() * 300 : 150 + Math.random() * 150;
          // If the next backoff cannot fit, leave the original deadline armed.
          if (elapsed() + delay >= requestTimeout) return;
          transportRetries++;
          clearTimeout(connectTimer);
          outbound = undefined;
          exchange.destroy();
          retryTimer = setTimeout(() => {
            if (transportDone) return;
            if (stopped || res.destroyed || req.aborted) return finishTransport("client_disconnected");
            if (elapsed() >= requestTimeout) return relayFailure(504, "upstream_timeout", "timeout", phase);
            try { issue(body, true); }
            catch (cause) { relayFailure(502, "upstream_connection_failed", failureReason(cause), "connect", nodeCode(cause)); }
          }, delay);
          return;
        }
        relayFailure(502, "upstream_connection_failed", failureReason(error), phase, nodeCode(error));
      });
      if (!replayable) req.pipe(exchange);
    }
    try {
      res.once("finish", () => finishTransport());
      res.on("close", () => { if (!res.writableFinished) finishTransport("client_disconnected"); });
      req.on("data", chunk => { record.request.body_bytes += chunk.length; requestObserver?.feed(chunk); });
      req.once("end", () => requestObserver?.end());
      req.once("aborted", () => finishTransport("client_disconnected"));
      req.once("error", () => finishTransport("client_disconnected"));
      if (preparedBody) {
        record.request.body_bytes = preparedBody.body.length;
        requestObserver?.feed(preparedBody.body);
        requestObserver?.end();
      }
      if (nonstream?.stream) neonStream = startNeonStream(res, nonstream);
      issue(preparedBody?.body);
    } catch (error) { relayFailure(502, "upstream_connection_failed", failureReason(error), "connect", nodeCode(error)); }
    finally {
      // The outgoing request and metadata observer own their upload buffers now.
      // Only the parsed request above is needed until the one retry is ruled out.
      preparedBody = undefined;
    }
  }
  const server = http.createServer(async (req, res) => {
    const port = server.address()?.port;
    if (req.headers.host !== "127.0.0.1:" + port || req.headers.origin)
      return json(res, 403, { error: "local_client_required" });
    let url;
    try { url = new URL(req.url, "http://127.0.0.1"); } catch { return json(res, 400, { error: "invalid_request" }); }
    if (url.pathname === "/" + token + "/snapshot" && req.method === "GET") {
      // Desktop re-reads its settings per request. The guard must see the same
      // switch after a live enable, even before the first new model request.
      if (readReplayEnabled) state.replayCompatibility = await readReplayEnabled().catch(() => false);
      return json(res, 200, publicSnapshot(state, url.searchParams.get("records") !== "0"));
    }
    if (url.pathname === "/" + token + "/stop" && req.method === "POST") {
      const allowed = await Promise.resolve().then(canStop).catch(() => false);
      if (!allowed || jobs.size || waiting.size || stopped) return json(res, 409, { error: "diagnostics_in_use" });
      stopped = true; state.state = "stopped";
      res.once("finish", () => { close().catch(() => {}); });
      return json(res, 200, { stopped: true });
    }
    const prefix = "/" + token + (protocol === "responses" ? "/v1" : "");
    if (!url.pathname.startsWith(prefix + "/") || !["POST", "GET", "DELETE"].includes(req.method) || stopped)
      return json(res, 404, { error: "not_found" });
    // Count requests before resolving their Desktop selection/CLI claim. Stopping
    // while this read is in progress would otherwise sever an accepted request.
    waiting.add(res); inflight();
    const ready = () => { waiting.delete(res); inflight(); };
    const disconnected = () => res.destroy();
    res.once("close", ready);
    req.once("aborted", disconnected); req.once("error", disconnected);
    try {
      let source = await Promise.resolve().then(() => context(req.headers)).catch(() => {
        if (dynamicRoute) throw fail("channel_route_unavailable");
        return { capture: false, taskAssociation: "unavailable" };
      });
      if (Number.isSafeInteger(source.protectedSessionRevision) && source.protectedSessionRevision >= selectedSessionRevision) {
        protectedSessions.clear();
        for (const id of source.protectedSessionIds ?? []) if (uuid(id)) protectedSessions.add(id.toLowerCase());
        selectedSessionRevision = source.protectedSessionRevision;
      }
      if (!dynamicRoute && req.headers[CORRELATION_HEADER]) {
        const inheritedCorrelation = await correlation.open(req.headers[CORRELATION_HEADER]);
        if (inheritedCorrelation) source = { ...source, inheritedCorrelation };
      }
      if (dynamicRoute) {
        const route = source?.route;
        const auth = protocol === "messages" ? route?.headers : { authorization: route?.authorization };
        if (!route || !auth || !Object.keys(auth).length || Object.entries(auth).some(([key, value]) =>
          !["authorization", "x-api-key"].includes(key) || typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)))
          throw fail("channel_route_unavailable");
        source = { ...source, route: { upstream: upstreamURL(route.upstream).href, ...(protocol === "messages" ? { headers: { ...auth } } : { authorization: route.authorization }),
          channel: channelIdentity(route.channel), replayCompatibility: protocol === "responses" && route.replayCompatibility === true,
          outboundRedaction: route.outboundRedaction === true,
          ...(route.proxyEnv !== undefined ? { proxyEnv: relayProxyEnvironment(route.proxyEnv, route.upstream) } : {}) } };
        state.channel = source.route.channel;
        state.replayCompatibility = source.route.replayCompatibility;
        state.outboundRedaction = source.route.outboundRedaction;
      }
      if (stopped || res.destroyed) return res.destroy();
      const suffix = { pathname: url.pathname.slice(prefix.length), search: url.search };
      const adapter = neonTransport(client === "antigravity-cli" ? "antigravity" : client,
        source.route?.channel ?? channel, nativeModel ?? source.route?.channel?.model ?? channel?.model);
      if (adapter && req.method === "GET" && /^\/(?:v1(?:beta|alpha)?\/)?models$/.test(suffix.pathname))
        return json(res, 200, neonModelCatalog(adapter));
      const compatibilityEnabled = protocol === "responses" && ((dynamicRoute ? source.route.replayCompatibility : undefined) ?? source.replayCompatibility ?? replayCompatibility);
      const redactionEnabled = (dynamicRoute ? source.route.outboundRedaction : undefined) ?? source.outboundRedaction ?? outboundRedaction;
      if (!dynamicRoute && source.outboundRedaction !== undefined) state.outboundRedaction = source.outboundRedaction === true;
      const shouldRedact = redactionEnabled && req.method === "POST" && isRedactableEndpoint(suffix.pathname, protocol);
      const shouldStripReplay = compatibilityEnabled && req.method === "POST" && ["/responses", "/responses/compact"].includes(suffix.pathname);
      let preparedBody;
      if (adapter && req.method === "POST") {
        preparedBody = await prepareNeonRequest(req, suffix, adapter, MAX_CAPTURE_BODY);
        if (shouldRedact) {
          const decoded = decodeReplayJson(preparedBody.body, preparedBody.changed ? "identity" : req.headers["content-encoding"], MAX_CAPTURE_BODY);
          if (decoded.skipped || !decoded.value || typeof decoded.value !== "object" || Array.isArray(decoded.value)) {
            throw Object.assign(new Error("Outbound credential redaction failed."), { code: "outbound_redaction_failed" });
          }
          const redacted = outboundRedactor.redactRequest(decoded.value, protocol);
          preparedBody = {
            ...preparedBody,
            body: redacted.changed ? Buffer.from(JSON.stringify(redacted.request)) : preparedBody.body,
            changed: preparedBody.changed || redacted.changed,
            outboundRedactionApplied: true,
            outboundRedactions: redacted.redactions,
          };
        }
      } else if (shouldRedact) {
        preparedBody = await readOutboundRequest(req, {
          maxBytes: MAX_CAPTURE_BODY,
          protocol,
          stripReplay: shouldStripReplay,
          redactor: outboundRedactor,
        });
      } else if (shouldStripReplay) {
        preparedBody = await readReplayRequest(req, MAX_CAPTURE_BODY);
      }
      if (stopped || res.destroyed) return res.destroy();
      await forward(req, res, suffix, source, preparedBody, ready);
    } catch (error) {
      req.resume();
      if (error.code === "outbound_redaction_too_large") json(res, 413,
        { error: { type: "outbound_redaction_failed", code: "outbound_redaction_too_large", message: "Local outbound redaction rejected a request exceeding the supported body size." } });
      else if (error.code === "outbound_redaction_failed") json(res, 400,
        { error: { type: "outbound_redaction_failed", code: "outbound_redaction_failed", message: "Local outbound redaction could not inspect this request body; it was blocked before reaching the upstream provider." } });
      else if (dynamicRoute && !["replay_request_too_large"].includes(error.code)) json(res, 503,
        { error: { code: "channel_route_unavailable", message: "The selected CLI channel could not be loaded. Check its settings or choose another channel." } });
      else json(res, error.code === "replay_request_too_large" ? 413 : 400,
        { error: error.code === "replay_request_too_large" ? error.code : "capture_request_unavailable" });
    }
    finally { ready(); res.off("close", ready); req.off("aborted", disconnected); req.off("error", disconnected); }
  });
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"));
  server.requestTimeout = 120000;
  const close = () => closing ??= (async () => {
    stopped = true;
    const pending = [...jobs];
    for (const job of pending) job.cancel();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await Promise.all(pending.map(job => job.done));
    proxyAgents.close();
    state.state = "stopped"; state.stoppedAt = new Date().toISOString();
    await writes;
    await persist().catch(() => { state.storageFailed = true; });
    resolveClosed();
  })();
  try {
    await new Promise((resolve, reject) => {
      const initialError = error => reject(error);
      server.once("error", initialError);
      server.listen(connection?.port ?? 0, "127.0.0.1", () => {
        server.off("error", initialError); server.on("error", () => { close().catch(() => {}); }); resolve();
      });
    });
    state.connection = { port: server.address().port, token };
    await persist(true);
  } catch { await new Promise(resolve => server.close(resolve)); throw fail("diagnostics_start_failed"); }
  return { baseUrl: "http://127.0.0.1:" + state.connection.port + "/" + token + (protocol === "responses" ? "/v1" : ""),
    close, closed, snapshot: () => publicSnapshot(state), flush: () => writes };
}
