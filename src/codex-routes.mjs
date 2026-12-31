import { DatabaseSync } from "node:sqlite";
import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { codexChannelUsable } from "./cli-channels.mjs";
import { ccsRecoveryRows, readCcsRecoveryRouting } from "./ccs-recovery-route.mjs";

// 渠道路由只在这里读 CC Switch 数据库和 Desktop 的 config.toml；写在 channel-route-writes.mjs。
// 读出来的整行文字和配置里有 key，只在后端内部比对、写回，不进任何接口投影。
const RELAY = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/([a-f0-9]{64})\/v1\/?$/;
const CONTROL = /[\u0000-\u001f\u007f]/u;
const CONFIG_LIMIT = 1024 * 1024;
export const COPY_PREFIX = "cli-link-diagnostics-";
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (value, key) => isObject(value) && typeof key === "string" && Object.hasOwn(value, key) ? value[key] : undefined;
const home = deps => (deps.baseEnv ?? process.env).USERPROFILE || os.homedir();
export const catalogPath = (deps = {}) => deps.databasePath ?? path.join(home(deps), ".cc-switch", "cc-switch.db");
export const activeConfigPath = (deps = {}) => path.join(deps.desktopHome ?? path.join(home(deps), ".codex"), "config.toml");

// 中转地址 http://127.0.0.1:<端口>/<64 位令牌>/v1，结尾斜杠不计。
export function relayAddress(value) {
  if (typeof value !== "string") return null;
  let match = RELAY.exec(value);
  if (!match) { try { match = RELAY.exec(new URL(value).href); } catch { return null; } }
  const port = Number(match?.[1]);
  return match && port >= 1 && port <= 65535 ? { port, token: match[2] } : null;
}
export const relayUrl = (port, token) => `http://127.0.0.1:${port}/${token}/v1`;
export function origin(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
  } catch { return null; }
}
const normal = value => { try { return new URL(value).href.replace(/\/$/, ""); } catch { return value; } };
export const sameUrl = (a, b) => typeof a === "string" && typeof b === "string" && normal(a) === normal(b);
export const websocketsOf = provider => own(provider, "supports_websockets") === undefined ? { present: false, value: null }
  : { present: true, value: typeof provider.supports_websockets === "boolean" ? provider.supports_websockets : null };

// 整理一行 codex 渠道；base 为 null 表示没有自定义地址，config 状态 unrecognized 表示读不懂、不能自动改。
function catalogRow(row, endpoints) {
  const id = typeof row.id === "string" ? row.id : "";
  const listable = id.length > 0 && id.length <= 200 && !CONTROL.test(id);
  const name = typeof row.name === "string" ? row.name.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 120) : "";
  const raw = typeof row.settings_config === "string" ? row.settings_config : "";
  let meta = null;
  try { meta = JSON.parse(typeof row.meta === "string" ? row.meta : "{}"); } catch {}
  const marker = own(meta, "cli_link_diagnostics");
  const entry = { id, listable, name, raw, isCurrent: row.is_current === 1 || row.is_current === 1n,
    kind: id.startsWith(COPY_PREFIX) ? "copy" : "channel", marker: isObject(marker) && marker.tool === "cli-link" && typeof marker.sourceId === "string" ? marker.sourceId : null,
    config: "unrecognized", providerKey: null, base: null, websockets: { present: false, value: null }, usable: false,
    endpoints: endpoints.filter(item => item.provider_id === id).map(item => ({ id: Number(item.id), url: typeof item.url === "string" ? item.url : "" })) };
  let settings;
  try { settings = JSON.parse(raw); } catch { return entry; }
  if (!isObject(settings)) return entry;
  const text = own(settings, "config");
  if (text === undefined || text === null || text === "") { entry.config = "recognized"; return entry; }
  if (typeof text !== "string") return entry;
  let config;
  try { config = parse(text); } catch { return entry; }
  // The route and CLI checks use this same freshly decoded row.
  entry.usable = codexChannelUsable({ id: row.id, name: row.name }, { settings, config });
  const key = own(config, "model_provider");
  const provider = own(own(config, "model_providers"), key);
  entry.config = "recognized";
  if (typeof key !== "string" || !isObject(provider)) return entry;
  entry.providerKey = key;
  entry.websockets = websocketsOf(provider);
  const base = own(provider, "base_url");
  if (base === undefined) return entry;
  if (typeof base !== "string" || !origin(base)) { entry.config = "unrecognized"; return entry; }
  entry.base = base;
  return entry;
}

const decodeCatalogRows = (rows, endpoints) => rows.map(row => catalogRow(row, endpoints));

// Polls still query SQLite (including WAL commits) and the CCS routing files.
// Only reuse the decoded rows when those freshly read inputs match exactly.
export function createObservedCatalogReader() {
  let previous;
  return deps => readCatalog(deps, (rows, endpoints) => {
    if (!previous || !isDeepStrictEqual(rows, previous.rows) || !isDeepStrictEqual(endpoints, previous.endpoints)) {
      previous = { rows, endpoints, decoded: decodeCatalogRows(rows, endpoints) };
    }
    return previous.decoded.map(row => ({
      ...row, websockets: { ...row.websockets }, endpoints: row.endpoints.map(endpoint => ({ ...endpoint })),
    }));
  });
}

// 只读打开 CC Switch 数据库；文件不存在是 missing，打不开或表结构不对是 unavailable。
export async function readCatalog(deps = {}, decodeRows = decodeCatalogRows) {
  const file = catalogPath(deps);
  try { if (!(await stat(file)).isFile()) return { status: "unavailable", rows: [] }; }
  catch (error) { return { status: error?.code === "ENOENT" ? "missing" : "unavailable", rows: [] }; }
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("PRAGMA busy_timeout=3000");
    const columns = new Set(db.prepare("PRAGMA table_info(providers)").all().map(column => column.name));
    const pick = name => columns.has(name) ? name : `NULL AS ${name}`;
    const rows = deps.includeRecoveryRouting ? ccsRecoveryRows(db, "codex")
      : db.prepare(`SELECT id, name, settings_config, ${pick("meta")}, ${pick("is_current")} FROM providers WHERE app_type = 'codex' ORDER BY name, id`).all();
    const hasEndpoints = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'provider_endpoints'").get();
    const endpoints = hasEndpoints ? db.prepare("SELECT id, provider_id, url FROM provider_endpoints WHERE app_type = 'codex' ORDER BY id").all() : [];
    const routing = deps.includeRecoveryRouting ? await readCcsRecoveryRouting(db, rows, "codex", path.dirname(file)).catch(() => null) : undefined;
    return { status: "available", rows: decodeRows(rows, endpoints), hasEndpoints: Boolean(hasEndpoints),
      ...(deps.includeRecoveryRouting ? { routing } : {}) };
  } catch { return { status: "unavailable", rows: [] }; }
  finally { try { db?.close(); } catch {} }
}

// 读 Desktop 和手动 CLI 共用的 config.toml；保留原始字节，解析失败也留着文字给令牌检查用。
export async function readActiveConfig(deps = {}) {
  const file = activeConfigPath(deps);
  let info, bytes;
  try {
    info = await stat(file);
    if (!info.isFile() || info.size > CONFIG_LIMIT) return { status: "unavailable", text: null };
    bytes = await readFile(file);
  } catch (error) { return { status: error?.code === "ENOENT" ? "missing" : "unavailable", text: null }; }
  const decoded = bytes.toString("utf8");
  const result = { status: "unavailable", text: decoded.replace(/^﻿/, ""), bytes, mode: info.mode & 0o777,
    writable: Buffer.from(decoded, "utf8").equals(bytes), providerKey: null, hasProvider: false, base: null, websockets: { present: false, value: null } };
  let config;
  try { config = parse(result.text); } catch { return result; }
  result.status = "available";
  const key = own(own(own(config, "profiles"), own(config, "profile")), "model_provider") ?? own(config, "model_provider");
  if (key === undefined || key === "openai") result.base = typeof config.openai_base_url === "string" ? config.openai_base_url : null;
  if (typeof key !== "string") return result;
  const provider = own(own(config, "model_providers"), key);
  result.providerKey = key;
  result.hasProvider = isObject(provider);
  result.websockets = websocketsOf(provider);
  const base = own(provider, "base_url");
  result.base = typeof base === "string" ? base : result.base;
  return result;
}

// 关兼容前数还有哪些持久地址带着这个令牌：渠道原行和端点、被选中的诊断副本、整份 config.toml。
export function referencesIn(token, catalog, active) {
  const has = value => typeof value === "string" && value.includes(token);
  const holds = row => has(row.raw) || row.endpoints.some(item => has(item.url));
  return { catalog: catalog.rows.filter(row => holds(row) && (row.kind !== "copy" || row.isCurrent)).length, activeConfig: has(active.text),
    verified: catalog.status !== "unavailable" && (active.status !== "unavailable" || typeof active.text === "string") };
}

const HEADER = /^\s*\[\s*((?:[^\]#"']|"(?:[^"\\]|\\.)*"|'[^']*')+?)\s*\]\s*(?:#.*)?$/;
const BASE_LINE = /^(\s*base_url\s*=\s*)("(?:[^"\\\u0000-\u001f\u007f]|\\.)*"|'[^'\u0000-\u001f\u007f]*')(\s*(?:#.*)?)$/u;
const WS_LINE = /^(\s*supports_websockets\s*=\s*)(true|false)(\s*(?:#.*)?)$/;
const tomlString = (value, literal) => literal && !/['\u0000-\u001f\u007f]/u.test(value) ? `'${value}'`
  : JSON.stringify(value).replace(/\u007f/gu, "\\u007f");

// 把 [a."b.c".d] 这类表头拆成键名；拆不开就当作看不懂的分段边界。
function headerKeys(inner) {
  const keys = [];
  const part = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let match;
  while (part.lastIndex < inner.length && (match = part.exec(inner))) {
    try { keys.push(match[1] !== undefined ? JSON.parse(`"${match[1]}"`) : match[2] ?? match[3]); } catch { return null; }
    if (!match[4]) return part.lastIndex === inner.length ? keys : null;
  }
  return null;
}

// 只改所选 provider 段里的 base_url / supports_websockets 两行，其余字节原样保留；
// websockets 传 undefined 不动、null 删掉、布尔值写入。看不懂或改完解析结果对不上就返回 null。
export function editProvider(text, key, change) {
  const bom = text.startsWith("﻿") ? "﻿" : "";
  const body = text.slice(bom.length);
  let before;
  try { before = parse(body); } catch { return null; }
  const parts = body.split(/(?<=\n)/).map(line => { const eol = /\r?\n$/.exec(line)?.[0] ?? ""; return { content: line.slice(0, line.length - eol.length), eol }; });
  const sections = [];
  parts.forEach((part, index) => {
    if (!/^\s*\[/.test(part.content)) return;
    const header = part.content.trimStart().startsWith("[[") ? null : HEADER.exec(part.content);
    sections.push({ index, keys: header ? headerKeys(header[1].trim()) : null });
  });
  const target = sections.filter(section => section.keys?.length === 2 && section.keys[0] === "model_providers" && section.keys[1] === key);
  if (target.length !== 1) return null;
  const next = sections.find(section => section.index > target[0].index);
  const lines = pattern => parts.map((part, index) => index > target[0].index && index < (next?.index ?? parts.length) && pattern.test(part.content) ? index : -1).filter(index => index >= 0);
  const bases = lines(/^\s*base_url\s*=/), sockets = lines(/^\s*supports_websockets\s*=/);
  if (bases.length !== 1 || sockets.length > 1) return null;
  const baseLine = parts[bases[0]], base = BASE_LINE.exec(baseLine.content);
  if (!base) return null;
  if (change.baseUrl !== undefined) baseLine.content = base[1] + tomlString(change.baseUrl, base[2].startsWith("'")) + base[3];
  if (change.websockets !== undefined) {
    const socketLine = sockets.length ? parts[sockets[0]] : null, socket = socketLine ? WS_LINE.exec(socketLine.content) : null;
    if (socketLine && !socket) return null;
    if (change.websockets === null) { if (socketLine) Object.assign(socketLine, { content: "", eol: "" }); }
    else if (socketLine) socketLine.content = socket[1] + String(change.websockets) + socket[3];
    else {
      parts.splice(bases[0] + 1, 0, { content: `${/^\s*/.exec(baseLine.content)[0]}supports_websockets = ${change.websockets}`, eol: baseLine.eol });
      if (!baseLine.eol) baseLine.eol = body.includes("\r\n") ? "\r\n" : "\n";
    }
  }
  const output = parts.map(part => part.content + part.eol).join("");
  let after;
  try { after = parse(output); } catch { return null; }
  const provider = own(own(before, "model_providers"), key);
  if (!isObject(provider)) return null;
  if (change.baseUrl !== undefined) provider.base_url = change.baseUrl;
  if (change.websockets === null) delete provider.supports_websockets;
  else if (change.websockets !== undefined) provider.supports_websockets = change.websockets;
  return isDeepStrictEqual(after, before) ? bom + output : null;
}

// 渠道行 settings_config 里只换 config 这一段文字；换不准时才整体重写成等价 JSON。
export function replaceSettingsConfig(raw, oldText, newText) {
  const settings = JSON.parse(raw);
  const expected = { ...settings, config: newText };
  const encoded = JSON.stringify(oldText);
  const first = raw.indexOf(encoded);
  if (first >= 0 && raw.indexOf(encoded, first + 1) < 0) {
    const candidate = raw.slice(0, first) + JSON.stringify(newText) + raw.slice(first + encoded.length);
    try { if (isDeepStrictEqual(JSON.parse(candidate), expected)) return candidate; } catch {}
  }
  return JSON.stringify(expected);
}
