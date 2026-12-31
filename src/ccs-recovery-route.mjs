import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { ccsAgyModels, ccsAgyRouteProtocol } from "./ccs-agy.mjs";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = value => typeof value === "string" && value.trim().length > 0;
const flag = value => value === 1 || value === 1n || value === true;
export const ccsRouteChannelId = app => `ccs-routing:${app}`;
export const isCcsRouteChannelId = id => /^ccs-routing:(codex|claude|antigravity)$/.test(id ?? "");
const ccsApp = app => app === "antigravity" ? "agy" : app;
const identity = (row, app) => ({ id: row.id, name: String(row.name ?? "").replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 120), agentType: app });
const localHost = host => /^(?:localhost|127\.|\[::1\]|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host ?? "");
async function jsonFile(file) {
  try { return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

export function ccsRecoveryRows(db, app) {
  const columns = new Set(db.prepare("PRAGMA table_info(providers)").all().map(column => column.name));
  const pick = name => columns.has(name) ? name : `NULL AS ${name}`;
  return db.prepare(`SELECT id, name, settings_config, ${["meta", "category", "is_current", "in_failover_queue"].map(pick).join(", ")}
    FROM providers WHERE app_type = ? ORDER BY name, id`).all(ccsApp(app));
}

function codexOfficial(row) {
  if (row.id === "codex-official" && row.category === "official") return true;
  const settings = JSON.parse(row.settings_config), meta = JSON.parse(row.meta || "{}");
  if (!object(settings.auth) || settings.config != null && typeof settings.config !== "string") return false;
  const config = parse(settings.config || "");
  const provider = config.model_providers?.[config.model_provider];
  if ([settings.baseUrl, settings.baseURL, settings.base_url, config.openai_base_url, provider?.base_url,
    provider?.experimental_bearer_token].some(text) || text(config.model_provider) && config.model_provider !== "openai") return false;
  const binding = meta.authBinding;
  if (binding?.source === "managed_account" && binding.authProvider === "codex_oauth" && text(binding.accountId)) return true;
  if (text(settings.auth.OPENAI_API_KEY)) return false;
  return row.id === "codex-official" || row.category === "official";
}

// Read the queue, not the current circuit-breaker availability: a skipped
// provider can become eligible before the next recovery attempt.
export async function readCcsRecoveryRouting(db, rows, app, directory) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'proxy_config'").get();
  if (!table) return null;
  const columns = new Set(db.prepare("PRAGMA table_info(proxy_config)").all().map(column => column.name));
  const enabledColumn = columns.has("proxy_enabled") ? "proxy_enabled" : "NULL AS proxy_enabled";
  const shared = db.prepare(`SELECT listen_address, listen_port, ${enabledColumn} FROM proxy_config WHERE app_type = 'claude'`).get();
  const proxy = db.prepare("SELECT auto_failover_enabled FROM proxy_config WHERE app_type = ?").get(ccsApp(app));
  if (app === "antigravity" && !proxy) return null;
  const files = await Promise.allSettled([jsonFile(path.join(directory, "settings.json")), jsonFile(path.join(directory, "live-state.json"))]);
  const settings = files[0].status === "fulfilled" ? files[0].value : null;
  let host = settings?.proxyClientHost?.trim() || shared?.listen_address || "127.0.0.1";
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (["::", "[::]"].includes(host)) host = "::1";
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  const routing = { endpoint: `http://${host}:${Number(shared?.listen_port ?? 15721)}`, candidates: null, active: false, selectedId: null };
  if (files.some(file => file.status === "rejected")) return routing;
  try {
    const state = files[1].value, live = state.apps?.[ccsApp(app)] ?? {};
    if (state.version !== undefined && state.version !== 1) return routing;
    const localId = settings?.[{ codex: "currentProviderCodex", claude: "currentProviderClaude", antigravity: "currentProviderAgy" }[app]];
    const selected = (live.mode === "proxy" ? rows.find(row => row.id === live.proxy_route) : null)
      ?? rows.find(row => row.id === localId) ?? rows.find(row => flag(row.is_current));
    // CCS can serve selected CLI windows without taking over the Desktop config.
    // This is the saved service switch, not a claim that the listener is healthy.
    routing.active = flag(shared?.proxy_enabled) || live.mode === "proxy";
    routing.selectedId = selected?.id ?? null;
    if (app === "antigravity") {
      routing.wireProtocol = ccsAgyRouteProtocol(selected);
      if (!routing.wireProtocol) { routing.candidates = []; return routing; }
      routing.stack = live.mode === "proxy" ? live.stack : null;
    }
    let candidates;
    if (live.mode === "proxy" && live.stack?.enabled === true) {
      if (!Array.isArray(live.stack.members) || live.stack.members.some(id => typeof id !== "string")) return routing;
      candidates = rows.filter(row => live.stack.members.includes(row.id));
    } else if (flag(proxy?.auto_failover_enabled) && !(app === "codex" && selected && codexOfficial(selected))) {
      candidates = rows.filter(row => flag(row.in_failover_queue) && !(app === "codex" && codexOfficial(row)));
    } else candidates = selected ? [selected] : [];
    if (app === "antigravity") {
      if (routing.stack?.enabled && selected && !candidates.includes(selected)) candidates.unshift(selected);
      candidates = candidates.filter(row => ccsAgyRouteProtocol(row) === routing.wireProtocol);
      if (routing.stack?.enabled) candidates = candidates.filter(row => row === selected
        || object(routing.stack.keys) && Object.values(routing.stack.keys).includes(row.id)
          && ccsAgyModels(JSON.parse(row.settings_config).gateway)?.list.length);
    }
    routing.candidates = candidates.map(row => identity(row, app));
    return routing;
  } catch { return routing; }
}

export function ccsRecoveryRoute(base, routing, app = "codex") {
  if (!routing) return null;
  try {
    const actual = new URL(base), expected = new URL(routing.endpoint);
    const host = value => value === "localhost" ? "127.0.0.1" : value;
    if (actual.protocol !== expected.protocol || host(actual.hostname) !== host(expected.hostname) || actual.port !== expected.port
      || actual.username || actual.password || actual.search || actual.hash
      || !(app === "antigravity" ? ["/agy"] : ["", "/v1"]).includes(actual.pathname.replace(/\/$/, ""))) return null;
    return { id: "ccs-routing", name: "CCS", agentType: app, source: "ccs", candidates: routing.candidates };
  } catch { return null; }
}

// Owned CLIs keep their selected card independently of Desktop's global mode.
// Only inspect CCS routing when that window's observed endpoint is local.
export async function ccsCliRecoveryRoute(channel, app, deps = {}) {
  const followsCcs = channel.id === ccsRouteChannelId(app);
  if (!["codex", "claude", "antigravity"].includes(app) || !followsCcs && !localHost(channel.host)) return undefined;
  const unknown = { id: "ccs-routing", name: "CCS", agentType: app, source: "ccs", candidates: null };
  const file = deps.databasePath ?? path.join((deps.baseEnv ?? process.env).USERPROFILE || os.homedir(), ".cc-switch", "cc-switch.db");
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true }); db.exec("PRAGMA busy_timeout=3000");
    const rows = ccsRecoveryRows(db, app), row = rows.find(row => row.id === channel.id);
    if (followsCcs) {
      const routing = await readCcsRecoveryRouting(db, rows, app, path.dirname(file));
      if (app === "antigravity" && channel.protocol && routing?.wireProtocol
        && channel.protocol !== (routing.wireProtocol === "openai" ? "chat-completions" : "gemini")) return unknown;
      return { ...unknown, candidates: routing?.active ? routing.candidates : null };
    }
    if (!row) return undefined;
    const settings = JSON.parse(row.settings_config);
    const config = app === "codex" ? parse(settings.config) : null;
    const base = app === "codex" ? config.model_providers?.[config.model_provider]?.base_url
      : app === "antigravity" ? settings.env?.GOOGLE_GEMINI_BASE_URL : settings.env?.ANTHROPIC_BASE_URL;
    // A card edited since this run is not evidence that the running CLI moved.
    if (new URL(base).host !== channel.host) return null;
    return ccsRecoveryRoute(base, await readCcsRecoveryRouting(db, rows, app, path.dirname(file)), app) ?? undefined;
  } catch { return followsCcs ? unknown : null; }
  finally { db?.close(); }
}
