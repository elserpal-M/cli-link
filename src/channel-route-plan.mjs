import { createHash } from "node:crypto";
import { editProvider, origin, referencesIn, relayAddress, relayUrl, replaceSettingsConfig, sameUrl } from "./codex-routes.mjs";

// 渠道路由的纯计算：输入数据库这一行、它的中转设置和 config.toml，算出列表项和写入计划，不做任何读写。
// ctx：{ settings, settingsError, port, owners(token→渠道 id), active, originals, status, readOnly, catalog }。
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const ownRelay = (value, settings) => { const relay = relayAddress(value); return relay && settings && relay.token === settings.token ? relay : null; };
const hash = value => createHash("sha256").update(value).digest("hex");
const loopback = value => { try { return LOOPBACK.has(new URL(value).hostname); } catch { return false; } };

// 按 CC Switch 里这个渠道的 base_url 判断走向，见合同 §2.3。
export function classifyRoute(row, ctx) {
  const { settings } = ctx;
  if (row.config !== "recognized" || ctx.settingsError) return { route: "unknown", routeDetail: "unrecognized" };
  const relay = relayAddress(row.base);
  if (relay && settings && relay.token === settings.token) {
    if (ctx.port === null || relay.port !== ctx.port) return { route: "relay", routeDetail: "port_mismatch" };
    return { route: "relay", routeDetail: row.kind === "copy" ? "copy_relay" : null };
  }
  if (relay) return { route: "unknown", routeDetail: ctx.owners.has(relay.token) ? "foreign_relay" : "orphan_relay" };
  if (settings) {
    if (!sameUrl(row.base, settings.upstream)) return { route: "unknown", routeDetail: "upstream_changed" };
    return { route: "direct", routeDetail: row.endpoints.some(item => ownRelay(item.url, settings)) ? "endpoint_leftover" : null };
  }
  if (row.base === null) return { route: "none", routeDetail: "no_base_url" };
  return { route: "none", routeDetail: loopback(row.base) ? "local_proxy" : null };
}

// 各类客户端实际走哪里，见合同 §2.4。
export function routeClients(row, ctx) {
  const { settings, active } = ctx;
  let desktop = "not_selected";
  if (row.isCurrent) {
    if (active.status === "unavailable" || ctx.settingsError) desktop = "unknown";
    else if (active.status === "missing" || active.providerKey === null) desktop = "other";
    else if (relayAddress(active.base)) desktop = ownRelay(active.base, settings)?.port === ctx.port && ctx.port !== null ? "relay" : "other";
    else {
      const original = settings ? settings.upstream : row.base;
      desktop = (original === null ? active.base === null : sameUrl(active.base, original)) ? "direct" : "other";
    }
  }
  let bridgeCli = "unavailable";
  if (row.usable && !ctx.settingsError) {
    const own = ownRelay(row.base, settings);
    if (row.kind === "copy" || !settings?.replayCompatibility) bridgeCli = own ? "relay" : "direct";
    else {
      let href = null;
      try { href = new URL(row.base).href; } catch {}
      bridgeCli = href !== null && (href === settings.upstream || ctx.port !== null && href === relayUrl(ctx.port, settings.token)) ? "relay" : "unavailable";
    }
  }
  return { desktop, manualCli: desktop, bridgeCli };
}

// 改数据库这一行的 settings_config 文字；改不准返回 undefined，调用方当作 config_unsupported。
function catalogEdit(row, change) {
  const settings = JSON.parse(row.raw);
  const text = editProvider(settings.config, row.providerKey, change);
  return text === null ? undefined : replaceSettingsConfig(row.raw, settings.config, text);
}
// 改 config.toml 选中 provider；字节不能原样还原的文件（非 UTF-8）不碰。
function activeEdit(active, change) {
  if (!active.writable) return undefined;
  const text = editProvider(active.bytes.toString("utf8"), active.providerKey, change);
  return text === null ? undefined : Buffer.from(text, "utf8");
}
// 恢复时 supports_websockets 怎么办：有接入时记下的原值、而且现在仍是接入写的 false 才还原；没记录又是 false 的列入 kept。
function restoreSockets(current, record, kept) {
  if (current.present && current.value === false) {
    if (record) return record.present ? record.value : null;
    kept.add("supports_websockets");
  }
  return undefined;
}
const plan = (reason, extra = {}) => ({ reason, writes: [], kept: [], ...extra });

// 恢复原地址：按令牌认（不看端口），数据库、备选地址和当前 config.toml 指向本中转的才改，见合同 §2.6。
export function planRestore(row, ctx) {
  const { settings, active } = ctx;
  if (row.kind === "copy") return plan("diagnostic_copy");
  if (ctx.settingsError) return plan("original_unknown");
  if (!settings) return plan(relayAddress(row.base) ? "original_unknown" : "relay_not_configured");
  if (row.config !== "recognized") return plan("config_unsupported");
  if (relayAddress(settings.upstream) || !origin(settings.upstream)) return plan("original_unknown");
  if (relayAddress(row.base) && !ownRelay(row.base, settings)) return plan("original_unknown");
  const originals = ctx.originals ?? {}, kept = new Set(), result = { catalog: null, endpoints: [], active: null };
  const target = record => record && sameUrl(record.baseUrl, settings.upstream) ? record.baseUrl : settings.upstream;
  if (ownRelay(row.base, settings)) {
    const change = { baseUrl: target(originals.catalog), websockets: restoreSockets(row.websockets, originals.catalog?.websockets, kept) };
    result.catalog = catalogEdit(row, change);
    if (result.catalog === undefined) return plan("config_unsupported");
  }
  const used = new Set(row.endpoints.filter(item => !ownRelay(item.url, settings)).map(item => item.url));
  for (const item of row.endpoints.filter(item => ownRelay(item.url, settings))) {
    const recorded = originals.endpoints?.[String(item.id)];
    const url = typeof recorded === "string" && sameUrl(recorded, settings.upstream) ? recorded : settings.upstream;
    const taken = [...used].some(value => sameUrl(value, url));
    result.endpoints.push(taken ? { id: item.id, from: item.url, delete: true } : { id: item.id, from: item.url, to: url });
    used.add(url);
  }
  if (row.isCurrent && active.status !== "missing") {
    const holds = typeof active.text === "string" && active.text.includes(settings.token);
    if (active.status === "unavailable") { if (holds || typeof active.text !== "string") return plan("config_unsupported"); }
    else if (ownRelay(active.base, settings)) {
      const record = originals.activeConfig?.providerKey === active.providerKey ? originals.activeConfig : null;
      result.active = activeEdit(active, { baseUrl: target(record), websockets: restoreSockets(active.websockets, record?.websockets, kept) });
      if (result.active === undefined) return plan("config_unsupported");
    }
  }
  const writes = [...(result.catalog || result.endpoints.length ? ["catalog"] : []), ...(result.active ? ["activeConfig"] : [])];
  if (!writes.length) return plan("not_routed");
  return { reason: null, writes, kept: [...kept], ...result, clearOriginals: true };
}

// 重新接入的前置条件；不满足时不启动中转、不写任何东西。
export function reconnectBlocked(row, ctx) {
  const { settings } = ctx;
  if (row.kind === "copy") return "diagnostic_copy";
  if (ctx.settingsError) return "original_unknown";
  if (!settings) return "relay_not_configured";
  if (row.config !== "recognized") return "config_unsupported";
  if (row.base === null) return "channel_unsupported";
  if (settings.replayCompatibility !== true) return "compatibility_off";
  if (relayAddress(settings.upstream) || !origin(settings.upstream)) return "original_unknown";
  return null;
}

// 重新接入：原地址改成中转地址并关 WebSocket，第一次改动前记下原值；port 为 null 时只做可行性判断（列表用）。
export function planReconnect(row, ctx, port) {
  const blocked = reconnectBlocked(row, ctx);
  if (blocked) return plan(blocked);
  const { settings, active } = ctx, originals = ctx.originals ?? {}, record = {};
  const target = relayUrl(port ?? 1, settings.token), atTarget = value => port !== null && sameUrl(value, target);
  const result = { catalog: null, endpoints: [], active: null };
  if (atTarget(row.base)) {
    if (row.websockets.value !== false) {
      result.catalog = catalogEdit(row, { websockets: false });
      if (!originals.catalog) record.catalog = { baseUrl: settings.upstream, websockets: row.websockets };
    }
  } else if (relayAddress(row.base)) return plan("route_unknown");
  else if (sameUrl(row.base, settings.upstream)) {
    result.catalog = catalogEdit(row, { baseUrl: target, websockets: false });
    if (!originals.catalog) record.catalog = { baseUrl: row.base, websockets: row.websockets };
  } else return plan("upstream_changed");
  if (result.catalog === undefined) return plan("config_unsupported");
  if (row.endpoints.some(item => ownRelay(item.url, settings) && !atTarget(item.url))) return plan("route_unknown");
  let hasTarget = row.endpoints.some(item => atTarget(item.url));
  for (const item of row.endpoints.filter(item => sameUrl(item.url, settings.upstream))) {
    if (hasTarget) continue;
    result.endpoints.push({ id: item.id, from: item.url, to: target });
    if (!originals.endpoints?.[String(item.id)]) (record.endpoints ??= {})[String(item.id)] = item.url;
    hasTarget = true;
  }
  if (row.isCurrent && active.status !== "missing") {
    if (active.status === "unavailable" || !active.writable) return plan("config_unsupported");
    const first = originals.activeConfig?.providerKey !== active.providerKey;
    if (atTarget(active.base)) {
      if (active.websockets.value !== false) {
        result.active = activeEdit(active, { websockets: false });
        if (first) record.activeConfig = { providerKey: active.providerKey, baseUrl: settings.upstream, websockets: active.websockets };
      }
    } else if (sameUrl(active.base, settings.upstream)) {
      result.active = activeEdit(active, { baseUrl: target, websockets: false });
      if (first) record.activeConfig = { providerKey: active.providerKey, baseUrl: active.base, websockets: active.websockets };
    } else return plan("route_unknown");
    if (result.active === undefined) return plan("config_unsupported");
  }
  const writes = [...(result.catalog || result.endpoints.length ? ["catalog"] : []), ...(result.active ? ["activeConfig"] : [])];
  if (!writes.length) return plan("already_routed");
  return { reason: null, writes, kept: [], ...result, record };
}

// 路由版本：这一行、它当前时 config.toml 选中段、中转设置和端口、恢复用原值，任何一个变了就变。不含实时运行状态。
export function routeRevision(row, ctx) {
  const { settings, active } = ctx;
  const selected = !row.isCurrent ? "not_current" : active.status === "available"
    ? { key: active.providerKey, base: active.base, websockets: active.websockets, writable: active.writable }
    : { status: active.status, text: typeof active.text === "string" ? hash(active.text) : null, holds: Boolean(settings && active.text?.includes(settings.token)) };
  return hash(JSON.stringify({ id: row.id, isCurrent: row.isCurrent, raw: row.raw, endpoints: row.endpoints.map(item => [item.id, item.url]),
    settings: ctx.settingsError ? "unreadable" : settings ? { token: hash(settings.token), upstream: settings.upstream, replayCompatibility: settings.replayCompatibility === true } : null,
    port: ctx.port, selected, originals: ctx.originals ?? null })).slice(0, 32);
}

const action = (planned, readOnly) => planned.reason === null && readOnly
  ? { allowed: false, reason: "read_only", writes: [], kept: [] }
  : { allowed: planned.reason === null, reason: planned.reason, writes: planned.writes, kept: planned.kept };
const shortId = value => typeof value === "string" && value.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null;

// 列表里的一项，见合同 §2.2；只有 origin、条数和枚举，不含令牌、完整地址、key 和本地路径。
export function routeEntry(row, ctx) {
  const { settings } = ctx;
  const references = settings ? referencesIn(settings.token, ctx.catalog, ctx.active) : null;
  const close = !settings ? null : settings.replayCompatibility !== true ? "compatibility_off" : !references.verified ? "route_unverified"
    : references.catalog || references.activeConfig ? "route_in_use" : ctx.readOnly ? "read_only" : null;
  return {
    id: row.id, name: row.name, kind: row.kind === "copy" ? "diagnostic_copy" : "source",
    sourceId: row.kind === "copy" ? shortId(settings?.channel?.id) ?? shortId(row.marker) : null, isCurrent: row.isCurrent,
    ...classifyRoute(row, ctx),
    upstream: settings && !relayAddress(settings.upstream) ? origin(settings.upstream) : null,
    endpoints: { total: row.endpoints.length, relay: settings ? row.endpoints.filter(item => ownRelay(item.url, settings)).length : 0 },
    clients: routeClients(row, ctx),
    relay: row.kind === "copy" || !settings ? null : { serviceId: settings.serviceId, revision: settings.revision, state: ctx.status.state,
      replayCompatibility: settings.replayCompatibility === true, replayCompatibilityVersion: ctx.status.replayCompatibilityVersion,
      compatibilityClose: { allowed: close === null, reason: close, references: { catalog: references.catalog, activeConfig: references.activeConfig } } },
    restore: action(planRestore(row, ctx), ctx.readOnly),
    reconnect: action(planReconnect(row, ctx, ctx.port), ctx.readOnly),
    routeRevision: routeRevision(row, ctx),
  };
}
