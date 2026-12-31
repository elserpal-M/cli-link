import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { sha256 } from "./store.mjs";
import { diagnosticConnection, readChannelDiagnostics } from "./channel-diagnostics.mjs";
import { desktopIdentity, ensureService, readSettings, serviceIdFor, settingsPath } from "./desktop-diagnostics.mjs";
import { COPY_PREFIX, readActiveConfig, readCatalog } from "./codex-routes.mjs";
import { planReconnect, planRestore, reconnectBlocked, routeEntry, routeRevision } from "./channel-route-plan.mjs";
import { backupRoute, mergeOriginals, prepareRouteState, readRouteState, tokenHashOf, writeActiveConfig, writeCatalog, writeRouteState } from "./channel-route-writes.mjs";

// 渠道路由的列表和写入口，合同见 docs/relay-routing-contract.zh-CN.md §2。
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const REQUEST = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const KEYS = ["channelId", "intent", "expectedRouteRevision", "requestId"];
const fail = code => Object.assign(new Error("Channel route request is invalid."), { code });
const NO_STATE = { originals: null, requests: [] };

// 扫描全部中转设置，令牌 → 源渠道 id，用来认出别的渠道的中转；坏文件跳过，最多看 100 份。
async function readOwners(root) {
  const owners = new Map();
  let names;
  try { names = (await readdir(path.dirname(settingsPath(root, "00000000-0000-0000-0000-000000000000")))).filter(name => name.endsWith(".settings.json")).sort().slice(0, 100); }
  catch { return owners; }
  for (const name of names) {
    const serviceId = name.slice(0, -".settings.json".length);
    if (!UUID.test(serviceId)) continue;
    try { const settings = await readSettings(root, serviceId); if (settings) owners.set(settings.token, settings.channel.id); } catch {}
  }
  return owners;
}
// 中转端口只认诊断存储里记下、令牌对得上的那个；读不了当作不知道。
async function relayPort(root, settings) {
  try {
    const connection = await diagnosticConnection(root, desktopIdentity(settings.serviceId));
    return Number.isInteger(connection?.port) && connection.port >= 1 && connection.port <= 65535 && connection.token === settings.token ? connection.port : null;
  } catch { return null; }
}
async function relayStatus(root, settings) {
  try {
    const status = await readChannelDiagnostics(root, desktopIdentity(settings.serviceId), { includeRecords: false });
    return { state: ["running", "stopped", "unavailable", "off"].includes(status?.state) ? status.state : "unavailable",
      replayCompatibilityVersion: status?.replayCompatibilityVersion === 1 ? 1 : 0 };
  } catch { return { state: "unavailable", replayCompatibilityVersion: 0 }; }
}

// 一行渠道对应的中转设置：源渠道按 id 算，诊断副本按 id 后缀找源渠道的设置。
function rowServiceId(root, row) {
  const serviceId = row.kind === "copy" ? row.id.slice(COPY_PREFIX.length) : serviceIdFor(root, row.id);
  return UUID.test(serviceId) ? serviceId : null;
}
async function rowContext(root, row, shared) {
  const serviceId = rowServiceId(root, row);
  let settings = null, settingsError = false;
  try { settings = serviceId ? await readSettings(root, serviceId) : null; } catch { settingsError = true; }
  const [port, status, state] = await Promise.all([settings ? relayPort(root, settings) : null,
    settings && row.kind !== "copy" ? relayStatus(root, settings) : { state: "off", replayCompatibilityVersion: 0 },
    row.kind === "copy" || !serviceId || settingsError ? NO_STATE
      : readRouteState(root, serviceId, { channelId: row.id, tokenHash: tokenHashOf(settings?.token) })]);
  return { ...shared, serviceId, settings, settingsError, port, status, routeState: state, originals: state.originals };
}
async function readShared(root, readOnly, deps) {
  const [catalog, active, owners] = await Promise.all([readCatalog(deps), readActiveConfig(deps), readOwners(root)]);
  return { catalog, active, owners, readOnly };
}

// GET：全部 codex 渠道的路由状态；数据库不可用时 channels 为空。
export async function listChannelRoutes(root, { readOnly = false } = {}, deps = {}) {
  const shared = await readShared(root, readOnly, deps);
  const rows = shared.catalog.status === "available" ? shared.catalog.rows.filter(row => row.listable) : [];
  const channels = await Promise.all(rows.map(async row => routeEntry(row, await rowContext(root, row, shared))));
  return { catalog: shared.catalog.status, activeConfig: shared.active.status, channels };
}
async function channelEntry(root, channelId, deps) {
  try {
    const shared = await readShared(root, false, deps);
    const row = shared.catalog.rows.find(item => item.listable && item.id === channelId);
    return row ? routeEntry(row, await rowContext(root, row, shared)) : null;
  } catch { return null; }
}

const result = (base, outcome, reason, extra = {}) => ({ outcome, reason, intent: base.intent,
  written: { catalog: "not_attempted", activeConfig: "not_attempted" }, kept: [], backupId: null, ...extra });

// POST：恢复或重新接入一个渠道；业务结果都是 200，见合同 §2.7。和诊断设置修改共用同一把锁。
export async function applyChannelRoute(root, input, deps = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== KEYS.length || !KEYS.every(key => Object.hasOwn(input, key)))
    throw fail("invalid_route_request");
  const { channelId, intent, expectedRouteRevision, requestId } = input;
  if (typeof channelId !== "string" || !channelId || channelId.length > 200 || /[\u0000-\u001f\u007f]/u.test(channelId)
    || !["restore", "reconnect"].includes(intent) || !/^[a-f0-9]{32}$/.test(expectedRouteRevision ?? "") || !REQUEST.test(requestId ?? ""))
    throw fail("invalid_route_request");
  const finish = async value => ({ duplicate: false, ...value, channelId, channel: await channelEntry(root, channelId, deps) });
  if (channelId.startsWith(COPY_PREFIX)) return finish(result({ intent }, "rejected", "diagnostic_copy"));
  const file = settingsPath(root, serviceIdFor(root, channelId));
  await mkdir(path.dirname(file), { recursive: true });
  let release;
  try { release = await acquireDirectoryLock(file + ".lock", { waitMs: deps.lockWaitMs ?? 5000 }); }
  catch (error) { if (error?.code === "LOCK_BUSY") return finish(result({ intent }, "failed", "lock_busy")); throw error; }
  let value;
  try { value = await applyLocked(root, { channelId, intent, expectedRouteRevision, requestId }, deps); }
  finally { await release(); }
  return finish(value);
}

// 锁内：查重 → 重读并比对版本 → 算计划（任何一处改不准就整体拒绝）→ 执行；每个结果都记到这个 requestId 下。
async function applyLocked(root, input, deps) {
  const { channelId, intent, expectedRouteRevision, requestId } = input;
  const fingerprint = sha256(JSON.stringify({ channelId, intent, expectedRouteRevision }));
  const serviceId = serviceIdFor(root, channelId);
  let settings = null, settingsError = false;
  try { settings = await readSettings(root, serviceId); } catch { settingsError = true; }
  const tokenHash = tokenHashOf(settings?.token);
  const state = settingsError ? NO_STATE : await readRouteState(root, serviceId, { channelId, tokenHash });
  // 设置文件坏了时不写记录，免得用空令牌指纹覆盖掉原值。
  const done = async (value, originals = state.originals) => {
    if (!settingsError) await writeRouteState(root, serviceId, { channelId, tokenHash, originals,
      requests: [...state.requests, { id: requestId, fingerprint, result: value }] }).catch(() => {});
    return value;
  };
  const previous = state.requests.find(item => item.id === requestId);
  if (previous) return previous.fingerprint === fingerprint ? { ...previous.result, duplicate: true } : result(input, "rejected", "request_conflict");
  const shared = await readShared(root, false, deps);
  if (shared.catalog.status !== "available") return done(result(input, "rejected", "catalog_unavailable"));
  const row = shared.catalog.rows.find(item => item.listable && item.id === channelId);
  if (!row) return done(result(input, "conflict", "revision_conflict"));
  const ctx = { ...shared, settings, settingsError, port: settings ? await relayPort(root, settings) : null,
    status: settings ? await relayStatus(root, settings) : { state: "off", replayCompatibilityVersion: 0 }, originals: state.originals };
  if (routeRevision(row, ctx) !== expectedRouteRevision) return done(result(input, "conflict", "revision_conflict"));
  let planned;
  if (intent === "restore") planned = planRestore(row, ctx);
  else {
    const blocked = reconnectBlocked(row, ctx);
    if (blocked) return done(result(input, "rejected", blocked));
    try { await ensureService(root, settings, deps); }
    catch (error) { return done(result(input, "failed", error?.code === "diagnostics_restart_required" ? "relay_restart_required" : "relay_start_failed")); }
    const port = await relayPort(root, settings);
    if (port === null) return done(result(input, "failed", "relay_start_failed"));
    planned = planReconnect(row, { ...ctx, port }, port);
  }
  if (planned.reason) return done(result(input, "rejected", planned.reason));
  const { value, originals } = await execute(root, row, ctx, planned, input, { serviceId, tokenHash, state, deps });
  return done(value, originals);
}

// 备份 → （重新接入先存原值）→ 数据库事务 → config.toml；不做补偿回滚，按两边读回结果分类。
async function execute(root, row, ctx, planned, input, { serviceId, tokenHash, state, deps }) {
  const writesActive = planned.writes.includes("activeConfig");
  let backupId, originals = state.originals;
  try {
    await prepareRouteState(root, serviceId, input.channelId);
    backupId = await (deps.backup ?? backupRoute)(root, { activeBytes: writesActive ? ctx.active.bytes : null }, deps);
  }
  catch { return { value: result(input, "failed", "backup_failed"), originals }; }
  const base = { backupId, kept: planned.kept };
  if (input.intent === "reconnect") originals = mergeOriginals(state.originals, planned.record);
  try { await writeRouteState(root, serviceId, { channelId: input.channelId, tokenHash, originals, requests: state.requests }); }
  catch { return { value: result(input, "failed", "backup_failed", { backupId }), originals: state.originals }; }
  const written = { catalog: "unchanged", activeConfig: "not_attempted" };
  if (planned.writes.includes("catalog")) {
    const status = writeCatalog(row, planned, deps);
    if (status === "conflict") return { value: result(input, "conflict", "revision_conflict", base), originals };
    if (status === "busy" || status === "failed")
      return { value: result(input, "failed", status === "busy" ? "catalog_busy" : "catalog_write_failed", { ...base, written: { catalog: "failed", activeConfig: "not_attempted" } }), originals };
    if (status === "unconfirmed") return { value: result(input, "partial", "unconfirmed", { ...base, written: { catalog: "unconfirmed", activeConfig: "not_attempted" } }), originals };
    written.catalog = "written";
  }
  if (!row.isCurrent || ctx.active.status !== "available") written.activeConfig = "skipped";
  else if (!writesActive) written.activeConfig = "unchanged";
  else {
    const status = await writeActiveConfig(ctx.active, planned.active, deps);
    const wroteCatalog = written.catalog === "written";
    if (status === "changed") {
      written.activeConfig = "not_attempted";
      return { value: wroteCatalog ? result(input, "partial", "active_config_changed", { ...base, written }) : result(input, "conflict", "revision_conflict", { ...base, written }), originals };
    }
    if (status !== "written") {
      written.activeConfig = status;
      const outcome = status === "failed" && !wroteCatalog ? "failed" : "partial";
      return { value: result(input, outcome, status === "failed" ? "active_config_write_failed" : "unconfirmed", { ...base, written }), originals };
    }
    written.activeConfig = "written";
  }
  return { value: result(input, "completed", null, { ...base, written }), originals: input.intent === "restore" ? null : originals };
}
