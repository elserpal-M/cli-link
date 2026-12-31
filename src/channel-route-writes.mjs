import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, rename, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWrite, sha256 } from "./store.mjs";
import { activeConfigPath, catalogPath } from "./codex-routes.mjs";
import { BACKUP_ID, SERVICE_ID, openRouteStorageFile, readRouteStorageFile, routeStorageDirectory, routeStoragePath, writeRouteStorageFile } from "./channel-route-storage.mjs";

// 渠道路由的写入：写前备份、数据库单事务、config.toml 原子替换、恢复用原值的记录；每一步都读回确认。
export { BACKUP_ID };
const KEEP_BACKUPS = 10;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const storageUnavailable = () => new Error("Channel route storage is unavailable.");

// 数据库用 SQLite 一致性副本，config.toml 按字节复制；只本用户可读，保留最近 10 份。备份里有 key，接口只给 backupId。
export async function backupRoute(root, { activeBytes = null } = {}, deps = {}) {
  const id = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "") + "-" + randomBytes(3).toString("hex");
  const relative = "backups/" + id;
  try {
    const target = await routeStorageDirectory(root, relative, { create: true, exclusive: true });
    const empty = await openRouteStorageFile(root, relative + "/cc-switch.db", { create: true });
    await empty.handle.close();
    const database = catalogPath(deps);
    if (!(await lstat(database)).isFile()) throw storageUnavailable();
    let db;
    try {
      db = new DatabaseSync(database, { readOnly: true });
      db.exec("PRAGMA busy_timeout=3000");
      db.prepare("VACUUM INTO ?").run(path.join(target, "cc-switch.db"));
    } finally { try { db?.close(); } catch {} }
    const copied = await openRouteStorageFile(root, relative + "/cc-switch.db");
    await copied.handle.close();
    const files = ["cc-switch.db"];
    if (activeBytes !== null) { await writeRouteStorageFile(root, relative + "/config.toml", activeBytes); files.push("config.toml"); }
    await writeRouteStorageFile(root, relative + "/complete.json", JSON.stringify({ schemaVersion: 1, kind: "channel-route-backup", backupId: id, files }) + "\n");
  } catch { throw storageUnavailable(); }
  await pruneBackups(root).catch(() => {});
  return id;
}

async function inspectBackup(root, id) {
  const relative = "backups/" + id;
  const directory = await routeStorageDirectory(root, relative);
  const names = (await readdir(directory)).sort();
  if (!names.includes("complete.json") || names.some(name => !["complete.json", "cc-switch.db", "config.toml"].includes(name))) return null;
  const value = JSON.parse(await readRouteStorageFile(root, relative + "/complete.json", 4096));
  if (value.schemaVersion !== 1 || value.kind !== "channel-route-backup" || value.backupId !== id || !Array.isArray(value.files)
    || value.files.length !== new Set(value.files).size || !value.files.includes("cc-switch.db")
    || value.files.some(name => !["cc-switch.db", "config.toml"].includes(name))
    || JSON.stringify([...value.files, "complete.json"].sort()) !== JSON.stringify(names)) return null;
  for (const name of value.files) {
    const { handle } = await openRouteStorageFile(root, relative + "/" + name);
    await handle.close();
  }
  return { directory, names };
}

async function pruneBackups(root) {
  const directory = await routeStorageDirectory(root, "backups");
  const names = (await readdir(directory)).filter(name => BACKUP_ID.test(name)).sort();
  if (names.length <= KEEP_BACKUPS) return;
  const completed = [];
  for (const id of names) {
    try { if (await inspectBackup(root, id)) completed.push(id); } catch {}
  }
  for (const id of completed.slice(0, Math.max(0, completed.length - KEEP_BACKUPS))) {
    try {
      const backup = await inspectBackup(root, id);
      if (!backup) continue;
      for (const name of backup.names) await unlink(path.join(backup.directory, name));
      await rmdir(backup.directory);
    } catch {}
  }
}

const busy = error => error?.errcode === 5 || error?.errcode === 6 || /database is (locked|busy)/i.test(String(error?.message));
// 这一行和它的备选地址的现状；读回确认和事务里核对都用它。
function snapshot(db, id) {
  const columns = new Set(db.prepare("PRAGMA table_info(providers)").all().map(column => column.name));
  const row = db.prepare(`SELECT settings_config, ${columns.has("is_current") ? "is_current" : "NULL AS is_current"} FROM providers WHERE id = ? AND app_type = 'codex'`).get(id);
  const hasEndpoints = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_endpoints'").get();
  const endpoints = hasEndpoints ? db.prepare("SELECT id, url FROM provider_endpoints WHERE provider_id = ? AND app_type = 'codex' ORDER BY id").all(id) : [];
  return { raw: row?.settings_config ?? null, isCurrent: row ? row.is_current === 1 || row.is_current === 1n : null,
    endpoints: endpoints.map(item => `${Number(item.id)}:${item.url}`).join("\n") };
}
function readBack(file, id) {
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); db.exec("PRAGMA busy_timeout=3000"); return snapshot(db, id); }
  catch { return null; } finally { try { db?.close(); } catch {} }
}
const same = (a, b) => a !== null && b !== null && a.raw === b.raw && a.isCurrent === b.isCurrent && a.endpoints === b.endpoints;

// providers 和 provider_endpoints 在一个事务里改；事务里核对改动前的值，对不上整体回滚。
// 返回 written / conflict / busy / failed / unconfirmed；出错后按读回结果判断到底写没写。
export function writeCatalog(row, planned, deps = {}) {
  const file = catalogPath(deps);
  const before = { raw: row.raw, isCurrent: row.isCurrent, endpoints: row.endpoints.map(item => `${item.id}:${item.url}`).join("\n") };
  const changes = new Map(planned.endpoints.map(item => [item.id, item]));
  const after = { raw: planned.catalog ?? row.raw, isCurrent: row.isCurrent, endpoints: row.endpoints
    .filter(item => !changes.get(item.id)?.delete).map(item => `${item.id}:${changes.get(item.id)?.to ?? item.url}`).join("\n") };
  let db, status = "written";
  try {
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const run = (sql, ...values) => { if (db.prepare(sql).run(...values).changes !== 1) throw Object.assign(new Error("Route changed."), { conflict: true }); };
    if (!same(snapshot(db, row.id), before)) throw Object.assign(new Error("Route changed."), { conflict: true });
    if (planned.catalog) run("UPDATE providers SET settings_config = ? WHERE id = ? AND app_type = 'codex' AND settings_config = ?", planned.catalog, row.id, row.raw);
    for (const item of planned.endpoints) {
      if (item.delete) run("DELETE FROM provider_endpoints WHERE id = ? AND provider_id = ? AND app_type = 'codex' AND url = ?", item.id, row.id, item.from);
      else run("UPDATE provider_endpoints SET url = ? WHERE id = ? AND provider_id = ? AND app_type = 'codex' AND url = ?", item.to, item.id, row.id, item.from);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { if (db?.isTransaction) db.exec("ROLLBACK"); } catch {}
    status = error?.conflict ? "conflict" : busy(error) ? "busy" : "failed";
  } finally { try { db?.close(); } catch {} }
  if (status === "conflict") return status;
  const current = readBack(file, row.id);
  if (same(current, after)) return "written";
  return status !== "written" && same(current, before) ? status : "unconfirmed";
}

// config.toml 写前再读一次，必须和计划时读到的字节一样；原子替换后读回。返回 written / changed / failed / unconfirmed。
export async function writeActiveConfig(active, bytes, deps = {}) {
  const file = activeConfigPath(deps);
  let current;
  try { current = await readFile(file); } catch { return "changed"; }
  if (!current.equals(active.bytes)) return "changed";
  let failed = false;
  try { await (deps.writeConfig ?? atomicWrite)(file, bytes, process.platform === "win32" ? {} : { mode: active.mode }); }
  catch { failed = true; }
  let after = null;
  try { after = await readFile(file); } catch {}
  if (after?.equals(bytes)) return "written";
  return failed && after?.equals(active.bytes) ? "failed" : "unconfirmed";
}

// 每个渠道一份记录：重新接入前的原值（只认同一渠道、同一令牌）和最近 20 个 requestId 的结果。
const OUTCOMES = new Set(["completed", "conflict", "rejected", "failed", "partial"]);
const WRITTEN = new Set(["written", "unchanged", "skipped", "not_attempted", "failed", "unconfirmed"]);
export const ROUTE_REASONS = new Set(["read_only", "catalog_unavailable", "diagnostic_copy", "relay_not_configured", "channel_unsupported",
  "config_unsupported", "not_routed", "original_unknown", "route_unknown", "already_routed", "compatibility_off", "upstream_changed",
  "revision_conflict", "request_conflict", "lock_busy", "backup_failed", "relay_start_failed", "relay_restart_required", "catalog_busy",
  "catalog_write_failed", "active_config_write_failed", "active_config_changed", "unconfirmed"]);
const stateName = serviceId => { if (!SERVICE_ID.test(serviceId)) throw storageUnavailable(); return serviceId + ".json"; };
const isText = (value, max = 2048) => typeof value === "string" && value.length > 0 && value.length <= max;
const cleanSockets = value => isObject(value) && (value.present === false && value.value === null || value.present === true && typeof value.value === "boolean")
  ? { present: value.present, value: value.value } : null;

function cleanOriginals(value) {
  if (!isObject(value)) return null;
  const result = {};
  const catalog = value.catalog, active = value.activeConfig;
  if (isObject(catalog) && isText(catalog.baseUrl) && cleanSockets(catalog.websockets)) result.catalog = { baseUrl: catalog.baseUrl, websockets: cleanSockets(catalog.websockets) };
  if (isObject(value.endpoints)) {
    const entries = Object.entries(value.endpoints).filter(([id, url]) => /^\d{1,15}$/.test(id) && isText(url)).slice(0, 50);
    if (entries.length) result.endpoints = Object.fromEntries(entries);
  }
  if (isObject(active) && isText(active.providerKey, 200) && isText(active.baseUrl) && cleanSockets(active.websockets))
    result.activeConfig = { providerKey: active.providerKey, baseUrl: active.baseUrl, websockets: cleanSockets(active.websockets) };
  return Object.keys(result).length ? result : null;
}
function cleanResult(value) {
  if (!isObject(value) || !OUTCOMES.has(value.outcome) || value.reason !== null && !ROUTE_REASONS.has(value.reason)
    || !["restore", "reconnect"].includes(value.intent) || !isObject(value.written) || !WRITTEN.has(value.written.catalog) || !WRITTEN.has(value.written.activeConfig)
    || !Array.isArray(value.kept) || value.kept.some(item => item !== "supports_websockets") || value.backupId !== null && !BACKUP_ID.test(value.backupId ?? "")) return null;
  return { outcome: value.outcome, reason: value.reason, intent: value.intent, written: { catalog: value.written.catalog, activeConfig: value.written.activeConfig },
    kept: [...value.kept], backupId: value.backupId };
}

// 读不了或格式不对当作没有记录；原值只在渠道 id 和令牌指纹都对上时才用。
export async function readRouteState(root, serviceId, { channelId, tokenHash }) {
  const empty = { originals: null, requests: [] };
  let value;
  try {
    value = JSON.parse(await readRouteStorageFile(root, stateName(serviceId), 256 * 1024));
  } catch { return empty; }
  if (!isObject(value) || value.schemaVersion !== 1 || value.serviceId !== serviceId) return empty;
  const trusted = value.channelId === channelId && typeof tokenHash === "string" && value.tokenHash === tokenHash;
  const requests = (Array.isArray(value.requests) ? value.requests : []).slice(-20).map(item => isObject(item) && isText(item.id, 96)
    && /^[a-f0-9]{64}$/.test(item.fingerprint ?? "") && cleanResult(item.result) ? { id: item.id, fingerprint: item.fingerprint, result: cleanResult(item.result) } : null).filter(Boolean);
  return { originals: trusted ? cleanOriginals(value.originals) : null, requests };
}

export async function prepareRouteState(root, serviceId, channelId) {
  try {
    const name = stateName(serviceId), file = path.join(routeStoragePath(root), name);
    let info;
    try { info = await lstat(file, { bigint: true }); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      await routeStorageDirectory(root, "", { create: true });
      return null;
    }
    const bytes = await readRouteStorageFile(root, name, 256 * 1024), saved = JSON.parse(bytes);
    if (!isObject(saved) || saved.schemaVersion !== 1 || saved.serviceId !== serviceId || saved.channelId !== channelId
      || !Array.isArray(saved.requests) || saved.originals !== null && !cleanOriginals(saved.originals)) throw storageUnavailable();
    return { info, bytes };
  } catch { throw storageUnavailable(); }
}

export async function writeRouteState(root, serviceId, { channelId, tokenHash, originals, requests }) {
  try {
    const name = stateName(serviceId), before = await prepareRouteState(root, serviceId, channelId);
    const state = { schemaVersion: 1, serviceId, channelId, tokenHash: tokenHash ?? null, originals: cleanOriginals(originals),
      requests: requests.slice(-20).map(item => ({ id: item.id, fingerprint: item.fingerprint, result: cleanResult(item.result) })).filter(item => cleanResult(item.result)) };
    const temporary = name + "." + randomUUID() + ".tmp";
    await writeRouteStorageFile(root, temporary, JSON.stringify(state) + "\n");
    const verified = await openRouteStorageFile(root, temporary);
    await verified.handle.close();
    const current = await prepareRouteState(root, serviceId, channelId);
    if (before === null ? current !== null : current === null || !before.bytes.equals(current.bytes)
      || before.info.dev !== current.info.dev || before.info.ino !== current.info.ino) throw storageUnavailable();
    const file = path.join(routeStoragePath(root), name), staged = path.join(routeStoragePath(root), temporary);
    for (let attempt = 0; ; attempt++) {
      try { await rename(staged, file); break; }
      catch (error) {
        if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 6) throw error;
        await new Promise(resolve => setTimeout(resolve, 20 * 2 ** attempt));
      }
    }
  } catch { throw storageUnavailable(); }
}
export const tokenHashOf = token => typeof token === "string" ? sha256(token) : null;

// 原值只在第一次改动时记：已有的不覆盖；config.toml 换了 provider 时按新 provider 重记。
export function mergeOriginals(previous, record) {
  const merged = { ...(previous ?? {}) };
  if (record.catalog && !merged.catalog) merged.catalog = record.catalog;
  if (record.endpoints) merged.endpoints = Object.fromEntries(Object.entries({ ...record.endpoints, ...(merged.endpoints ?? {}) }).slice(0, 50));
  if (record.activeConfig) merged.activeConfig = record.activeConfig;
  return merged;
}
