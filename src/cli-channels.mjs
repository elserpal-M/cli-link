import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { resolveInstallationRoot, resolveNativeExecutable } from "./cli-installation.mjs";
import { checkedTerminalHome } from "./terminal-home.mjs";
import { prepareCodexShellEnvironment } from "./codex-shell.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { isMagpieChannelId, magpieAppKey, readMagpieChannels, readMagpieCodexCatalog } from "./magpie-channels.mjs";
import { ccsRecoveryRows, readCcsRecoveryRouting, ccsRouteChannelId, isCcsRouteChannelId } from "./ccs-recovery-route.mjs";
import { ccsAgyModels, ccsAgyRouteSettings } from "./ccs-agy.mjs";
import { readCcsCodexCatalog, ccsCodexCatalogFormat } from "./ccs-codex-catalog.mjs";
import { proxyEnvironment, readCcsGlobalProxy, ccsProxyEnvironment, applyProxyEnvironment, relayProxyEnvironment } from "./network-proxy.mjs";
import { neonTransport } from "./neon-transport.mjs";
import { agyGoogleAccountId } from "./antigravity-profile.mjs";

export { agyGoogleAccountId };

const claudeModelKeys = [
  "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_EFFORT_LEVEL",
];

export class CliChannelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CliChannelError";
    this.code = code;
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const agyGoogleAccount = { id: agyGoogleAccountId, name: "Google account", agentType: "antigravity",
  host: "antigravity.google", model: null, protocol: "antigravity", source: "google-account", available: true,
  settings: { authMethod: "oauth-personal" } };

export function clearAntigravityAuthEnv(env) {
  for (const key of Object.keys(env)) {
    if (/^(?:GEMINI_|GOOGLE_GEMINI_|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_|GOOGLE_GENAI_USE_VERTEXAI$|AGY_|ANTIGRAVITY_(?:GEMINI_DIR|APP_DATA_DIR)$)/i.test(key)) delete env[key];
  }
}
const isText = (value, max = 200) => typeof value === "string" && value.trim().length > 0
  && value.length <= max && !/[\u0000-\u001f\u007f]/u.test(value);

function requireAgentType(agentType) {
  if (!["codex", "claude", "antigravity"].includes(agentType)) {
    throw new CliChannelError("invalid_cli_configuration", "Choose a supported CLI client.");
  }
}

function connectionUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol !== "https:" && !localHttp) || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch { return null; }
}

function publicChannel(channel) {
  return { id: channel.id, name: channel.name, agentType: channel.agentType,
    host: channel.host, model: channel.model, protocol: channel.protocol, isCurrent: channel.isCurrent === true,
    ...(["ccs-routing", "google-account"].includes(channel.source) ? { source: channel.source, available: channel.available } : {}) };
}

function agyGateway(settings, url, key) {
  const options = settings.gateway;
  if (!isObject(options) || ![undefined, "genai", "openai"].includes(options.wireProtocol)) return null;
  const wireProtocol = options.wireProtocol ?? "genai";
  if (wireProtocol === "openai" && !settings.env.GOOGLE_GEMINI_BASE_URL?.trim()) return null;
  if (options.models !== undefined && (!Array.isArray(options.models) || options.models.some(model => !isText(model)))) return null;
  const models = [...new Set((options.models ?? []).map(model => model.trim()))];
  const modelCatalog = ccsAgyModels({ ...options, models });
  const model = modelCatalog?.defaultModelId ?? null;
  if (options.customHeaders !== undefined && !isObject(options.customHeaders)) return null;
  const headers = {};
  for (const [name, value] of Object.entries(options.customHeaders ?? {})) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name.trim()) || typeof value !== "string" || /[\r\n\u0000]/.test(value)) return null;
    if (value.trim()) headers[name.trim()] = value.trim();
  }
  if (wireProtocol === "genai" && !Object.keys(headers).some(name => name.toLowerCase() === "x-goog-api-key")) headers["x-goog-api-key"] = key;
  if (options.caCertPath !== undefined && options.caCertPath !== "" && !isText(options.caCertPath, 4096)) return null;
  const baseUrl = url.href.replace(/\/+$/, "").replace(/\/(?:v1beta|v1)$/, "").replace(/\/+$/, "");
  return { model, protocol: wireProtocol === "openai" ? "chat-completions" : "gemini", baseUrl, key,
    gatewayHeaders: headers, settings: { nativeGateway: {
      gateway: { enabled: true, url: baseUrl, wireProtocol },
      ...(modelCatalog ? { models: modelCatalog } : {}),
      ...(options.caCertPath?.trim() ? { caCertPath: options.caCertPath.trim() } : {}),
    } } };
}

function savedChannel(row, parsedCodex) {
  if (!isText(row.id) || !isText(row.name) || row.id === agyGoogleAccountId || isMagpieChannelId(row.id) || isCcsRouteChannelId(row.id)) return null;
  try {
    const settings = parsedCodex ? parsedCodex.settings : JSON.parse(row.settings_config);
    if (!isObject(settings)) return null;
    if (row.app_type === "codex") {
      const config = parsedCodex ? parsedCodex.config : parse(settings.config);
      const provider = config.model_providers?.[config.model_provider];
      const url = connectionUrl(provider?.base_url);
      const key = settings.auth?.OPENAI_API_KEY;
      if (!url || typeof key !== "string" || !key.trim() || (provider.wire_api ?? "responses") !== "responses") return null;
      if (config.model !== undefined && !isText(config.model)) return null;
      return { id: row.id, name: row.name, agentType: "codex", host: url.host,
        model: config.model ?? null, protocol: "responses", baseUrl: url.href, key, config,
        modelCatalog: settings.modelCatalog, catalogFormat: ccsCodexCatalogFormat(settings, row.meta) };
    }
    const env = settings.env;
    if (!isObject(env)) return null;
    if (row.app_type === "agy") {
      if (row.category === "official") return null;
      const hasGateway = Object.hasOwn(settings, "gateway");
      const url = connectionUrl(env.GOOGLE_GEMINI_BASE_URL || (hasGateway ? "https://generativelanguage.googleapis.com" : null));
      const key = env.GEMINI_API_KEY;
      if (!url || typeof key !== "string" || !key.trim()) return null;
      if (hasGateway) {
        const gateway = agyGateway(settings, url, key);
        return gateway ? { id: row.id, name: row.name, agentType: "antigravity", host: url.host, ...gateway } : null;
      }
      const config = typeof settings.config === "string" ? JSON.parse(settings.config) : settings.config;
      const model = env.GEMINI_MODEL ?? config?.model?.name ?? config?.model ?? null;
      if (!url || typeof key !== "string" || !key.trim() || model !== null && !isText(model)) return null;
      if (config?.customModelsConfig !== undefined && !isObject(config.customModelsConfig)) return null;
      return { id: row.id, name: row.name, agentType: "antigravity", host: url.host,
        model, protocol: "gemini", baseUrl: url.href, key,
        settings: { customModelsConfig: config?.customModelsConfig ?? { customModels: {} } } };
    }
    if (row.app_type !== "claude") return null;
    const url = connectionUrl(env.ANTHROPIC_BASE_URL);
    const hasAuth = [env.ANTHROPIC_AUTH_TOKEN, env.ANTHROPIC_API_KEY]
      .some((value) => typeof value === "string" && value.trim());
    if (!url || !hasAuth) return null;
    const model = env.ANTHROPIC_MODEL ?? settings.model ?? null;
    if (model !== null && !isText(model)) return null;
    const connection = { ANTHROPIC_BASE_URL: url.href };
    for (const key of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", ...claudeModelKeys]) {
      if (typeof env[key] === "string" && env[key].trim()) connection[key] = env[key];
    }
    if (model !== null) connection.ANTHROPIC_MODEL = model;
    return { id: row.id, name: row.name, agentType: "claude", host: url.host,
      model, protocol: "messages", connection };
  } catch { return null; }
}

// 渠道路由只需要知道这一行能不能被 Bridge CLI 选用，不取 key 和地址。
export const codexChannelUsable = (row, parsedCodex) => Boolean(savedChannel({ ...row, app_type: "codex" }, parsedCodex));

function readCcsChannels(databasePath, env = process.env, agentType) {
  const database = databasePath ?? path.join(env.USERPROFILE || os.homedir(), ".cc-switch", "cc-switch.db");
  let db;
  try {
    db = new DatabaseSync(database, { readOnly: true });
    const columns = new Set(db.prepare("PRAGMA table_info(providers)").all().map(column => column.name));
    const current = columns.has("is_current") ? "is_current" : "0 AS is_current";
    const globalProxy = readCcsGlobalProxy(db);
    const apps = agentType ? [agentType === "antigravity" ? "agy" : agentType] : ["codex", "claude", "agy"];
    return db.prepare(`SELECT id, name, app_type, settings_config, ${current}, ${columns.has("category") ? "category" : "NULL AS category"}, ${columns.has("meta") ? "meta" : "NULL AS meta"} FROM providers WHERE app_type IN (${apps.map(() => "?").join(", ")}) ORDER BY name, id`)
      .all(...apps).map(row => { const channel = savedChannel(row); return channel ? { ...channel, category: row.category, isCurrent: row.is_current === 1,
        network: { globalProxy, cardEnv: proxyEnvironment(JSON.parse(row.settings_config).env) } } : null; }).filter(Boolean);
  } catch {
    throw new CliChannelError("channel_catalog_unavailable", "Saved CLI channels could not be read. Check the local CC Switch database.");
  } finally { db?.close(); }
}

// A virtual choice, never a provider card: CCS owns the upstream credential and
// failover queue. Model preferences are copied only when opening this CLI.
async function readCcsRouteChannels(databasePath, env = process.env, onlyApp) {
  const database = databasePath ?? path.join(env.USERPROFILE || os.homedir(), ".cc-switch", "cc-switch.db");
  let db;
  try {
    db = new DatabaseSync(database, { readOnly: true });
    db.exec("PRAGMA busy_timeout=3000");
    const channels = [];
    const network = { globalProxy: readCcsGlobalProxy(db) };
    for (const app of onlyApp ? [onlyApp] : ["codex", "claude", "antigravity"]) {
      const rows = ccsRecoveryRows(db, app);
      const routing = await readCcsRecoveryRouting(db, rows, app, path.dirname(database));
      const url = connectionUrl(routing?.endpoint);
      if (!url) continue;
      if (app === "antigravity") {
        const gateway = ccsAgyRouteSettings(rows, routing);
        channels.push({ id: ccsRouteChannelId(app), name: "CCS", source: "ccs-routing", agentType: app,
          available: Boolean(gateway && routing.active && routing.candidates?.length), host: url.host,
          model: null, protocol: "gemini", ...gateway, network });
        continue;
      }
      let settings = {}, config = {};
      const selectedRow = rows.find(row => row.id === routing.selectedId);
      try {
        settings = JSON.parse(selectedRow?.settings_config ?? "{}");
        if (!isObject(settings)) settings = {};
        if (app === "codex") config = parse(settings.config ?? "");
      } catch { /* No upstream configuration or credential is needed to route. */ }
      const model = app === "codex" ? config.model : settings.env?.ANTHROPIC_MODEL ?? settings.model;
      const baseUrl = url.href.replace(/\/$/, "") + (app === "codex" ? "/v1" : "");
      channels.push({ id: ccsRouteChannelId(app), name: "CCS", source: "ccs-routing", agentType: app,
        available: routing.active && Array.isArray(routing.candidates) && routing.candidates.length > 0,
        host: url.host, model: isText(model) ? model : null, protocol: app === "codex" ? "responses" : "messages",
        ...(app === "codex" ? { baseUrl, key: "PROXY_MANAGED", config, modelCatalog: settings.modelCatalog,
          catalogFormat: ccsCodexCatalogFormat(settings, selectedRow?.meta) }
          : { connection: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: "PROXY_MANAGED" } }), network });
    }
    return channels;
  } catch { return []; }
  finally { db?.close(); }
}

async function readChannels({ agentType, databasePath, baseEnv = process.env, magpie } = {}) {
  let ccs = [], ccsError;
  try { ccs = readCcsChannels(databasePath, baseEnv, agentType); } catch (error) { ccsError = error; }
  const [local, routing] = await Promise.all([
    agentType === "antigravity" ? { available: false, channels: [] } : readMagpieChannels({ baseEnv, magpie }),
    readCcsRouteChannels(databasePath, baseEnv, agentType),
  ]);
  const accounts = !agentType || agentType === "antigravity" ? [agyGoogleAccount] : [];
  if (ccsError && !local.available && agentType !== "antigravity") throw new CliChannelError("channel_catalog_unavailable",
    "CLI channels could not be read. Check CC Switch or the configured local Magpie gateway.");
  return [...ccs, ...local.channels, ...routing, ...accounts];
}

async function selectChannel({ agentType, channelId, databasePath, baseEnv, magpie }) {
  // Resolving one source never depends on another source's availability.
  if (agentType === "antigravity" && channelId === agyGoogleAccountId) return agyGoogleAccount;
  if (isCcsRouteChannelId(channelId)) {
    const selected = (await readCcsRouteChannels(databasePath, baseEnv, agentType)).find(channel => channel.id === channelId);
    if (!selected?.available) throw new CliChannelError("channel_unavailable", "Start the routing service in CC Switch, then refresh channels.");
    return selected;
  }
  const channels = isMagpieChannelId(channelId)
    ? (await readMagpieChannels({ baseEnv, magpie })).channels : readCcsChannels(databasePath, baseEnv);
  const selected = channels.find(channel => channel.agentType === agentType && channel.id === channelId);
  if (!selected) throw new CliChannelError("channel_unavailable", "The selected channel is unavailable or incompatible with this CLI. Check its source and choose an available channel.");
  return selected;
}

// CCS stays read-only. Optional Magpie discovery queries only local identity/catalog metadata.
export async function listCliChannels({ agentType, databasePath, baseEnv = process.env, magpie } = {}) {
  if (agentType !== undefined && agentType !== "antigravity") requireAgentType(agentType);
  return (await readChannels({ agentType, databasePath, baseEnv, magpie })).filter((channel) => !agentType || channel.agentType === agentType).map(publicChannel);
}

export function supportsDiagnosticChannel(channel) {
  const id = channel?.id;
  return isText(id) && id !== agyGoogleAccountId && !id.startsWith("cli-link-diagnostics-")
    && (!channel.agentType || ["codex", "claude", "antigravity"].includes(channel.agentType))
    && !isMagpieChannelId(id) && !isCcsRouteChannelId(id) && channel.category !== "official"
    && !["ccs-routing", "google-account", "magpie"].includes(channel.source)
    && !channel.settings?.nativeGateway?.caCertPath && !channel.caCertPath;
}

// Service identities use the channel ID alone. Never guess the client if two cards share it.
function diagnosticChannels(databasePath, baseEnv) {
  const byId = new Map();
  for (const row of readCcsChannels(databasePath, baseEnv)) byId.set(row.id, byId.has(row.id) ? null : row);
  return [...byId.values()].filter(supportsDiagnosticChannel);
}

export function listDiagnosticChannels({ databasePath, baseEnv = process.env } = {}) {
  return diagnosticChannels(databasePath, baseEnv).map(publicChannel);
}

const diagnosticUpstream = channel => channel.agentType === "claude" ? channel.connection.ANTHROPIC_BASE_URL : channel.baseUrl;

// A diagnostic relay needs the endpoint, not the stored credential or full config.
export function diagnosticChannel({ channelId, databasePath, baseEnv = process.env } = {}) {
  if (!supportsDiagnosticChannel({ id: channelId }))
    throw new CliChannelError("channel_unavailable", "Choose the original saved channel, not a diagnostic copy.");
  const selected = diagnosticChannels(databasePath, baseEnv).find(channel => channel.id === channelId);
  if (!selected) throw new CliChannelError("channel_unavailable", "Choose a supported saved channel.");
  return { channel: publicChannel(selected), baseUrl: diagnosticUpstream(selected),
    ...(selected.agentType === "antigravity" ? { privateHeaderNames: Object.keys(selected.gatewayHeaders ?? {}) } : {}) };
}

// Count dormant copies too: they could be selected later without the panel knowing.
export function diagnosticTokenReferencedInCcs({ token, appType, databasePath, baseEnv = process.env } = {}) {
  let db;
  try {
    if (!["claude", "agy"].includes(appType) || !token) return { verified: false };
    db = new DatabaseSync(databasePath ?? path.join(baseEnv.USERPROFILE || os.homedir(), ".cc-switch", "cc-switch.db"), { readOnly: true });
    const row = db.prepare("SELECT 1 FROM providers WHERE app_type = ? AND instr(settings_config, ?) > 0 LIMIT 1").get(appType, token);
    return { verified: true, referenced: Boolean(row) };
  } catch { return { verified: false }; }
  finally { db?.close(); }
}

// Private, request-scoped connection for the window-owned Codex relay. Never
// return this value to the panel, task packets or diagnostic metadata.
export async function codexLiveChannel({ channelId, databasePath, baseEnv = process.env, upstream } = {}) {
  if (isMagpieChannelId(channelId)) throw new CliChannelError("magpie_restart_required",
    "Magpie model/catalog changes require reopening this Codex window.");
  const selected = await selectChannel({ agentType: "codex", channelId, databasePath, baseEnv });
  return { channel: publicChannel(selected), baseUrl: selected.baseUrl, authorization: `Bearer ${selected.key}`,
    proxyEnv: relayProxyEnvironment(ccsProxyEnvironment("codex", selected.network, baseEnv), upstream ?? selected.baseUrl) };
}

// Private credentials for one accepted Messages request. Never persist or expose this object.
export async function claudeLiveChannel({ channelId, databasePath, baseEnv = process.env, homeDirectory } = {}) {
  if (isMagpieChannelId(channelId)) throw new CliChannelError("magpie_restart_required", "Magpie channels require reopening this window.");
  const selected = await selectChannel({ agentType: "claude", channelId, databasePath, baseEnv });
  const own = homeDirectory ? await readConfig(path.join(homeDirectory, "settings.json"), "json") : null;
  const connection = selected.connection, headers = {};
  if (connection.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${connection.ANTHROPIC_AUTH_TOKEN}`;
  if (connection.ANTHROPIC_API_KEY) headers["x-api-key"] = connection.ANTHROPIC_API_KEY;
  return { channel: publicChannel(selected), baseUrl: connection.ANTHROPIC_BASE_URL, headers,
    proxyEnv: relayProxyEnvironment(ccsProxyEnvironment("claude", selected.network, baseEnv, own?.env), connection.ANTHROPIC_BASE_URL) };
}

// ACP selects authentication explicitly and uses only the child environment. Never copy an unrelated
// Codex credential into Gemini or change the user's native login/global selection.
export async function antigravityChannel({ channelId, databasePath, baseEnv = process.env } = {}) {
  const selected = await selectChannel({ agentType: "antigravity", channelId, databasePath, baseEnv });
  if (selected.id === agyGoogleAccountId)
    return { channel: publicChannel(selected), authMethod: "oauth-personal", settings: selected.settings, env: {} };
  if (selected.settings.nativeGateway) throw new CliChannelError("agy_gateway_native_required", "Open this gateway channel through a managed native CLI window. The legacy ACP connection does not support it.");
  return { channel: publicChannel(selected), authMethod: "gemini-api-key", settings: selected.settings,
    env: { GEMINI_API_KEY: selected.key, GOOGLE_GEMINI_BASE_URL: selected.baseUrl } };
}

// Create a dormant copy. Selecting a provider remains an explicit action in
// CC Switch/Desktop; neither the source nor the global Codex config is edited.
export function prepareDesktopDiagnosticChannel({ channelId, serviceId, baseUrl, upstream, databasePath, baseEnv = process.env } = {}) {
  if (!supportsDiagnosticChannel({ id: channelId })) throw new CliChannelError("channel_unavailable", "Choose an original saved channel.");
  const url = connectionUrl(baseUrl);
  if (!url || url.hostname !== "127.0.0.1" || url.protocol !== "http:" || url.href !== baseUrl
    || !/^\/[a-f0-9]{64}(?:\/v1)?$/.test(url.pathname) || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(serviceId ?? ""))
    throw new CliChannelError("invalid_cli_configuration", "The diagnostic connection is invalid.");
  const id = "cli-link-diagnostics-" + serviceId;
  let db;
  try {
    db = new DatabaseSync(databasePath ?? path.join(baseEnv.USERPROFILE || os.homedir(), ".cc-switch", "cc-switch.db"));
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const rows = db.prepare("SELECT * FROM providers WHERE id = ? AND app_type IN ('codex', 'claude', 'agy')").all(channelId);
    const source = rows.length === 1 ? rows[0] : null, selected = source && savedChannel(source);
    if (!selected || source.category === "official" || !supportsDiagnosticChannel(selected) || diagnosticUpstream(selected) !== upstream)
      throw new CliChannelError("diagnostics_channel_changed", "The source channel changed. Prepare diagnostics from its current saved connection.");
    const appType = source.app_type;
    if (url.pathname.endsWith("/v1") !== (appType === "codex"))
      throw new CliChannelError("invalid_cli_configuration", "The diagnostic connection is invalid.");
    const settings = JSON.parse(source.settings_config);
    if (appType === "codex") {
      const config = parse(settings.config);
      config.model_providers[config.model_provider].base_url = baseUrl;
      config.model_providers[config.model_provider].supports_websockets = false;
      settings.config = stringify(config);
    } else if (appType === "claude") settings.env.ANTHROPIC_BASE_URL = baseUrl;
    else {
      settings.env.GOOGLE_GEMINI_BASE_URL = baseUrl;
      if (isObject(settings.gateway) && typeof settings.gateway.url === "string") settings.gateway.url = baseUrl;
    }
    const encoded = JSON.stringify(settings), existing = db.prepare("SELECT * FROM providers WHERE id = ? AND app_type = ?").get(id, appType);
    const marker = { tool: "cli-link", serviceId, sourceId: channelId };
    const insertEndpoint = () => db.prepare("INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES (?, ?, ?, ?)").run(id, appType, baseUrl, Date.now());
    const name = selected.name.slice(0, 150) + " · CLI Link diagnostics";
    let action = "created";
    if (existing) {
      const own = JSON.parse(existing.meta || "{}").cli_link_diagnostics;
      if (own?.tool !== marker.tool || own.serviceId !== serviceId || own.sourceId !== channelId)
        throw new CliChannelError("diagnostics_copy_conflict", "The diagnostic channel identifier is already used.");
      if (existing.settings_config !== encoded) {
        if (existing.is_current || existing.in_failover_queue) throw new CliChannelError("diagnostics_copy_active", "Select the original channel before updating its diagnostic copy.");
        db.prepare("UPDATE providers SET settings_config = ? WHERE id = ? AND app_type = ?").run(encoded, id, appType);
        const updated = db.prepare("UPDATE provider_endpoints SET url = ? WHERE provider_id = ? AND app_type = ?").run(baseUrl, id, appType);
        if (!updated.changes) insertEndpoint();
        action = "updated";
      } else action = "existing";
    } else {
      const clone = { ...source, id, name, settings_config: encoded,
        meta: JSON.stringify({ ...JSON.parse(source.meta || "{}"), cli_link_diagnostics: marker }),
        created_at: Date.now(), sort_index: (db.prepare("SELECT MAX(sort_index) AS n FROM providers").get()?.n ?? 0) + 1,
        is_current: 0, in_failover_queue: 0, notes: "Start the CLI Link diagnostic service before selecting this channel." };
      const columns = Object.keys(clone);
      const quote = value => '"' + value.replaceAll('"', '""') + '"';
      db.prepare(`INSERT INTO providers (${columns.map(quote).join(",")}) VALUES (${columns.map(() => "?").join(",")})`).run(...Object.values(clone));
      insertEndpoint();
    }
    db.exec("COMMIT");
    return { id, name: existing?.name ?? name, action, isCurrent: existing?.is_current === 1, activeChannelChanged: false };
  } catch (error) {
    try { db?.exec("ROLLBACK"); } catch {}
    if (error instanceof CliChannelError) throw error;
    throw new CliChannelError("diagnostics_copy_unavailable", "The diagnostic channel copy could not be saved.");
  } finally { db?.close(); }
}

function channelDirectory(id) {
  // Existing Codex UUID homes remain usable. Other IDs never become path components.
  return /^[a-zA-Z0-9_-]+$/.test(id) ? id : path.join("_encoded", createHash("sha256").update(id).digest("hex"));
}

async function disposableWorkerFiles(directory) {
  for (const name of await readdir(directory)) {
    const file = path.join(directory, name);
    const entry = await lstat(file);
    if (entry.isDirectory()) {
      if (!await disposableWorkerFiles(file)) return false;
    } else if (!entry.isFile() || entry.nlink !== 1 || name.endsWith(".jsonl")) return false;
  }
  return true;
}

async function reserveWorkerHome(installation, home) {
  const parent = path.dirname(home);
  await mkdir(installation, { recursive: true });
  const root = await realpath(installation);
  for (const directory of [path.dirname(parent), parent]) {
    const existing = await lstat(directory).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
    if (existing?.isSymbolicLink()) {
      throw new CliChannelError("invalid_cli_configuration", "A worker home cannot use a linked directory.");
    }
    if (!existing) await mkdir(directory, { recursive: true });
    if ((await lstat(directory)).isSymbolicLink()) {
      throw new CliChannelError("invalid_cli_configuration", "A worker home cannot use a linked directory.");
    }
  }
  await mkdir(home, { mode: 0o700 });
  const original = await lstat(home, { bigint: true });
  const expected = path.join(root, "homes", "workers", path.basename(home));
  const owned = async () => {
    const current = await lstat(home, { bigint: true });
    return current.isDirectory() && current.ino > 0n && current.ino === original.ino && current.dev === original.dev
      && current.birthtimeNs === original.birthtimeNs && !path.relative(expected, await realpath(home));
  };
  return async () => {
    try {
      if (!await owned() || !await disposableWorkerFiles(home) || !await owned()) return false;
      await rm(home, { recursive: true });
      return true;
    } catch { return false; }
  };
}

async function selectedHome(installationRoot, agentType, channelId, homeDirectory, freshHome, terminalHomeRoot, terminalId) {
  const homes = path.join(installationRoot, "homes");
  const legacy = agentType === "codex" ? path.join(homes, channelDirectory(channelId))
    : path.join(homes, agentType, channelDirectory(channelId));
  if (terminalHomeRoot !== undefined) {
    if (freshHome) throw new CliChannelError("invalid_cli_configuration", "Worker homes use a separate root.");
    const home = await checkedTerminalHome({ installationRoot, homeDirectory, terminalHomeRoot, terminalId });
    return { home, legacy };
  }
  if (freshHome) return { home: path.join(homes, "workers", randomUUID()), legacy };
  if (homeDirectory === undefined) return { home: legacy, legacy };
  if (typeof homeDirectory !== "string" || !path.isAbsolute(homeDirectory)) {
    throw new CliChannelError("invalid_cli_configuration", "An isolated CLI home must be an absolute path inside the CLI homes directory.");
  }
  const home = path.resolve(homeDirectory);
  const relative = path.relative(homes, home);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new CliChannelError("invalid_cli_configuration", "An isolated CLI home must stay inside the CLI homes directory.");
  }
  return { home, legacy };
}

async function readConfig(file, format) {
  let text;
  try { text = await readFile(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new CliChannelError("invalid_cli_configuration", "Cannot read the isolated CLI config. Fix its access before launching.");
  }
  try {
    const config = format === "toml" ? parse(text) : JSON.parse(text);
    if (!isObject(config)) throw new Error();
    return config;
  } catch {
    throw new CliChannelError("invalid_cli_configuration", "The isolated CLI config is invalid. Repair it before launching.");
  }
}

function codexAccess(config, includeProjects) {
  const settings = {};
  if (config.windows !== undefined && !isObject(config.windows)) {
    throw new CliChannelError("invalid_cli_configuration", "The isolated CLI windows setting must be a TOML table.");
  }
  const sandbox = config.windows?.sandbox;
  if (sandbox !== undefined) {
    if (!["elevated", "unelevated"].includes(sandbox)) {
      throw new CliChannelError("invalid_cli_configuration", "The isolated CLI windows.sandbox must be elevated or unelevated.");
    }
    settings.windows = { sandbox };
  }
  for (const [key, allowed] of [["sandbox_mode", ["read-only", "workspace-write", "danger-full-access"]],
    ["approval_policy", ["on-request", "never", "untrusted", "on-failure"]]]) {
    if (config[key] === undefined) continue;
    if (!allowed.includes(config[key])) {
      throw new CliChannelError("invalid_cli_configuration", "The isolated CLI access or approval setting is invalid.");
    }
    settings[key] = config[key];
  }
  if (includeProjects && config.projects !== undefined) settings.projects = config.projects;
  if (includeProjects && config.hooks?.state !== undefined) settings.hooks = { state: config.hooks.state };
  if (includeProjects && typeof config.windows_wsl_setup_acknowledged === "boolean") settings.windows_wsl_setup_acknowledged = config.windows_wsl_setup_acknowledged;
  if (includeProjects && typeof config.notice?.hide_full_access_warning === "boolean") settings.notice = { hide_full_access_warning: config.notice.hide_full_access_warning };
  return settings;
}

async function nativeExecutable(agentType, installationRoot, env) {
  const found = await resolveNativeExecutable(agentType, { installationRoot, env });
  if (found) return found.path;
  // The message names only the override variable; no candidate path or credential is exposed.
  const label = { codex: "Codex", claude: "Claude Code", antigravity: "Antigravity" }[agentType];
  const variable = agentType === "antigravity" ? "CLI_LINK_AGY_BIN" : agentType === "codex" ? "KELIVO_BRIDGE_CODEX_BIN" : "KELIVO_BRIDGE_CLAUDE_BIN";
  throw new CliChannelError("executable_missing", `The native ${label} CLI executable could not be found. Install it, or set ${variable} to its full path.`);
}

function isolatedEnvironment(baseEnv) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    // This native context-window override is not a connection/model credential. Keep its
    // documented precedence over --autocompact, as well as the existing DISABLE_* switches.
    if (key.toUpperCase() === "CLAUDE_CODE_AUTO_COMPACT_WINDOW") continue;
    if (/^(?:OPENAI_|ANTHROPIC_|CLAUDE_CODE_)/i.test(key)
      || /^(?:CODEX_HOME|CODEX_BIN|CODEX_API_KEY|CODEX_CLI_CHANNEL_KEY|CODEX_THREAD_ID|CLAUDE_CONFIG_DIR|CLAUDE_BIN|CLAUDECODE|KELIVO_BRIDGE_CODEX_SANDBOX)$/i.test(key)) delete env[key];
  }
  return env;
}

const claudeConnectionKeys = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];

async function writeClaudeConnection(home, settings, connection, live = false) {
  if (settings.env !== undefined && !isObject(settings.env)) {
    throw new CliChannelError("invalid_cli_configuration", "The isolated Claude environment must be an object.");
  }
  const env = { ...settings.env };
  for (const key of claudeConnectionKeys) {
    if (Object.hasOwn(connection, key)) env[key] = connection[key];
    // Removing an env entry does not unset it in a running Claude process.
    else if (live) env[key] = "";
    else delete env[key];
  }
  await atomicWrite(path.join(home, "settings.json"), JSON.stringify({ ...settings, env }, null, 2) + "\n", { mode: 0o600 });
}

// Claude reloads user settings into its running environment. Only the endpoint/authentication
// changes here: model selection, permissions, hooks and the native session are left alone.
export async function hotReloadClaudeChannel({ channelId, homeDirectory, installationRoot, terminalHomeRoot, terminalId,
  databasePath, baseEnv = process.env, magpie } = {}) {
  if (typeof homeDirectory !== "string") {
    throw new CliChannelError("invalid_cli_configuration", "A live channel change requires an existing isolated CLI home.");
  }
  const selected = await selectChannel({ agentType: "claude", channelId, databasePath, baseEnv, magpie });
  const installation = resolveInstallationRoot({ installationRoot, env: baseEnv });
  const { home } = await selectedHome(installation, "claude", channelId, homeDirectory, false, terminalHomeRoot, terminalId);
  const settings = await readConfig(path.join(home, "settings.json"), "json");
  if (!settings) throw new CliChannelError("invalid_cli_configuration", "The running window's settings could not be found.");
  if (selected.source === "magpie" || settings.env?.ANTHROPIC_AUTH_TOKEN === magpieAppKey) {
    throw new CliChannelError("magpie_restart_required", "Magpie model changes require closing and reopening this Claude Code window. The running model cannot be confirmed through a settings reload.");
  }
  await writeClaudeConnection(home, settings, selected.connection, true);
  return publicChannel(selected);
}

// env contains the selected credential and must go only to child-process spawning.
// Store or display channel, never this entire return value.
export async function prepareCliChannel({ agentType, channelId, baseEnv = process.env,
  installationRoot, databasePath, homeDirectory, terminalHomeRoot, terminalId, freshHome = false, routeConnection, adapterConnection, redactionConnection, model, effort, magpie, codexCatalogReader = readCcsCodexCatalog } = {}) {
  requireAgentType(agentType);
  if (typeof freshHome !== "boolean" || (freshHome && homeDirectory !== undefined)) {
    throw new CliChannelError("invalid_cli_configuration", "Choose either a fresh worker home or an explicit CLI home.");
  }
  const selected = await selectChannel({ agentType, channelId, databasePath, baseEnv, magpie });
  // A fixed Antigravity gateway cannot be redirected once launched. Keep eligible
  // managed windows on the relay even when redaction starts off.
  if (agentType === "antigravity" && supportsDiagnosticChannel(selected)) routeConnection ??= redactionConnection;
  const modelAdapter = neonTransport(agentType, selected, model ?? selected.model);
  if (modelAdapter) {
    routeConnection ??= adapterConnection;
    if (!routeConnection) throw new CliChannelError("native_adapter_required", "This Neon model needs the managed non-streaming adapter. Open it through the current native runner.");
    if (agentType === "antigravity" && !selected.settings.nativeGateway) {
      // The old display-name/API-key profile is not the verified native gateway
      // path. Upgrade only this child's prepared settings; never rewrite CCS.
      selected.baseUrl = selected.baseUrl.replace(/\/+$/, "").replace(/\/v1(?:beta|alpha)?$/, "");
      selected.settings = { nativeGateway: { gateway: { enabled: true, url: selected.baseUrl, wireProtocol: "genai" },
        models: { defaultModelId: modelAdapter.model, list: [{ modelId: modelAdapter.model, maxTokens: 1048576, maxOutputTokens: 8192 }] } } };
      selected.gatewayHeaders = { "x-goog-api-key": selected.key };
    }
  }
  if (selected.id === agyGoogleAccountId && routeConnection) throw new CliChannelError("agy_account_diagnostics_unavailable",
    "Google account connections are managed by Antigravity. Turn off channel diagnostics for this window.");
  if (selected.source === "magpie" && routeConnection) throw new CliChannelError("magpie_route_unsupported",
    "Magpie channels use their local gateway directly. CC Switch diagnostic and compatibility routes are unavailable.");
  const installation = resolveInstallationRoot({ installationRoot, env: baseEnv });
  const executable = await nativeExecutable(agentType, installation, baseEnv);
  const { home, legacy } = await selectedHome(installation, agentType, selected.id, homeDirectory, freshHome, terminalHomeRoot, terminalId);
  const releaseWorkerHome = freshHome ? await reserveWorkerHome(installation, home) : null;
  try {
    const prepared = await configureCliHome({ agentType, baseEnv, routeConnection, selected, modelAdapter, executable, codexCatalogReader, home, legacy, effort });
    if (releaseWorkerHome) prepared.releaseWorkerHome = releaseWorkerHome;
    return prepared;
  } catch (error) {
    await releaseWorkerHome?.();
    throw error;
  }
}

async function configureCliHome({ agentType, baseEnv, routeConnection, selected, modelAdapter, executable, codexCatalogReader, home, legacy, effort }) {
  const env = isolatedEnvironment(agentType === "codex" ? await prepareCodexShellEnvironment(baseEnv) : baseEnv);
  const ownClaude = agentType === "claude" ? await readConfig(path.join(home, "settings.json"), "json") : null;
  const networkEnv = ccsProxyEnvironment(agentType, selected.network, env, ownClaude?.env);
  const relayEnv = routeConnection ? relayProxyEnvironment(networkEnv, selected.baseUrl ?? selected.connection.ANTHROPIC_BASE_URL) : undefined;
  applyProxyEnvironment(env, networkEnv, Boolean(routeConnection));
  let sandboxMode = null;
  let approvalPolicy = null;
  let windowsSandbox;
  if (agentType === "codex") {
    const own = await readConfig(path.join(home, "config.toml"), "toml");
    const inherited = own === null && home !== legacy ? await readConfig(path.join(legacy, "config.toml"), "toml") : null;
    const access = codexAccess(own ?? inherited ?? {}, own !== null);
    const provider = selected.source === "magpie" ? "magpie" : "ccs_channel";
    const plugins = own?.features?.plugins;
    if (plugins !== undefined && typeof plugins !== "boolean") {
      throw new CliChannelError("invalid_cli_configuration", "The isolated CLI features.plugins setting must be a boolean.");
    }
    const config = { ...access, model_provider: provider, features: { plugins: plugins ?? false } };
    if (own?.plugins !== undefined) config.plugins = own.plugins;
    if (own?.marketplaces !== undefined) config.marketplaces = own.marketplaces;
    if (selected.model !== null) config.model = selected.model;
    for (const key of ["model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "model_context_window", "model_auto_compact_token_limit", "model_auto_compact_token_limit_scope", "service_tier"]) {
      if (selected.config[key] !== undefined) config[key] = selected.config[key];
    }
    // The optional window-owned relay receives only endpoint/public identity, never the key.
    const endpoint = routeConnection ? await routeConnection({ channel: publicChannel(selected), baseUrl: selected.baseUrl, proxyEnv: relayEnv }) : selected.baseUrl;
    if (!connectionUrl(endpoint)) throw new CliChannelError("invalid_cli_configuration", "The window connection is invalid.");
    config.model_providers = { [provider]: {
      name: selected.name, base_url: endpoint, wire_api: "responses", env_key: "CODEX_CLI_CHANNEL_KEY",
      requires_openai_auth: false, request_max_retries: 0, stream_max_retries: 0,
      ...(routeConnection || selected.source === "magpie" || selected.source === "ccs-routing" ? { supports_websockets: false } : {}),
    } };
    config.history = { persistence: "none" };
    // Fetch and validate before changing this window's config.
    await mkdir(home, { recursive: true });
    const catalog = selected.source === "magpie" ? await readMagpieCodexCatalog(selected)
      : await codexCatalogReader({ catalog: selected.modelCatalog, config: selected.config,
        format: selected.catalogFormat, executable, home, env });
    if (catalog) {
      config.model_catalog_json = path.join(home, selected.source === "magpie" ? "magpie-models.json" : "ccs-models.json");
      await atomicWrite(config.model_catalog_json, JSON.stringify(catalog) + "\n", { mode: 0o600 });
    }
    await writeFile(path.join(home, "config.toml"), stringify(config), { mode: 0o600 });
    sandboxMode = access.sandbox_mode ?? null;
    approvalPolicy = access.approval_policy ?? null;
    windowsSandbox = access.windows?.sandbox;
    Object.assign(env, { CODEX_HOME: home, CODEX_BIN: executable, CODEX_CLI_CHANNEL_KEY: selected.key });
    if (sandboxMode !== null) env.KELIVO_BRIDGE_CODEX_SANDBOX = sandboxMode;
  } else if (agentType === "antigravity") {
    if (routeConnection && selected.settings.nativeGateway?.caCertPath) throw new CliChannelError("diagnostics_ca_unsupported",
      "This gateway's custom certificate is supported by the native CLI. Turn off diagnostics to connect directly.");
    await mkdir(home, { recursive: true });
    clearAntigravityAuthEnv(env);
    if (selected.id !== agyGoogleAccountId) {
      const endpoint = routeConnection ? await routeConnection({ channel: publicChannel(selected), baseUrl: selected.baseUrl,
        privateHeaderNames: Object.keys(selected.gatewayHeaders ?? {}), proxyEnv: relayEnv }) : selected.baseUrl;
      if (!connectionUrl(endpoint)) throw new CliChannelError("invalid_cli_configuration", "The window connection is invalid.");
      if (selected.settings.nativeGateway) {
        selected.settings.nativeGateway.gateway.url = endpoint;
        Object.assign(env, { AGY_LLM_GATEWAY_API_KEY: selected.key, AGY_LLM_GATEWAY_HEADERS: JSON.stringify(selected.gatewayHeaders) });
      } else Object.assign(env, { GEMINI_API_KEY: selected.key, GOOGLE_GEMINI_BASE_URL: endpoint });
    }
    delete env.NO_COLOR; delete env.FORCE_COLOR;
    if (env.TERM === "dumb") delete env.TERM;
  } else {
    const own = ownClaude;
    const inherited = own === null && home !== legacy ? await readConfig(path.join(legacy, "settings.json"), "json") : null;
    const mode = inherited?.permissions?.defaultMode;
    if (mode !== undefined && !["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto"].includes(mode)) {
      throw new CliChannelError("invalid_cli_configuration", "The saved Claude Code permission mode is invalid.");
    }
    await mkdir(home, { recursive: true });
    // Refresh the same settings used by live switching so a previous hot change cannot override
    // the user's next-launch selection through Claude's settings-over-shell precedence.
    let settings = own ?? (mode === undefined ? {} : { permissions: { defaultMode: mode } });
    // User settings outrank the shell. Keep the window's loopback relay direct
    // even when this home already has its own NO_PROXY setting.
    if (routeConnection && env.NO_PROXY && Object.hasOwn(proxyEnvironment(settings.env), "NO_PROXY")) {
      const ownEnv = { ...settings.env };
      for (const key of Object.keys(ownEnv)) if (key.toUpperCase() === "NO_PROXY") delete ownEnv[key];
      settings = { ...settings, env: { ...ownEnv, NO_PROXY: env.NO_PROXY, no_proxy: env.no_proxy } };
    }
    const overrideEffort = typeof effort === "string" && effort.trim().length > 0;
    if (selected.source === "magpie" || settings.env?.ANTHROPIC_AUTH_TOKEN === magpieAppKey) {
      if (settings.env !== undefined && !isObject(settings.env)) throw new CliChannelError("invalid_cli_configuration", "The isolated Claude environment must be an object.");
      // Claude settings outrank inherited environment. Replace stale model mappings on a
      // stopped launch, including when leaving Magpie; keep permissions, hooks and history.
      settings = { ...settings, env: { ...settings.env } };
      delete settings.model;
      for (const key of claudeModelKeys) {
        delete settings.env[key];
        if (!(overrideEffort && key === "CLAUDE_CODE_EFFORT_LEVEL") && Object.hasOwn(selected.connection, key))
          settings.env[key] = selected.connection[key];
      }
      if (selected.model !== null) settings.model = selected.model;
    } else if (overrideEffort && isObject(settings.env) && Object.hasOwn(settings.env, "CLAUDE_CODE_EFFORT_LEVEL")) {
      const ownEnv = { ...settings.env };
      delete ownEnv.CLAUDE_CODE_EFFORT_LEVEL;
      settings = { ...settings, env: ownEnv };
    }
    const endpoint = routeConnection ? await routeConnection({ channel: publicChannel(selected), baseUrl: selected.connection.ANTHROPIC_BASE_URL, proxyEnv: relayEnv }) : selected.connection.ANTHROPIC_BASE_URL;
    if (!connectionUrl(endpoint)) throw new CliChannelError("invalid_cli_configuration", "The window connection is invalid.");
    const connection = { ...selected.connection, ANTHROPIC_BASE_URL: endpoint };
    // Claude Code lets CLAUDE_CODE_EFFORT_LEVEL outrank --effort and settings.json,
    // so an explicit window effort preference must not inherit a channel-pinned level.
    if (overrideEffort) delete connection.CLAUDE_CODE_EFFORT_LEVEL;
    await writeClaudeConnection(home, settings, connection);
    Object.assign(env, connection, { CLAUDE_CONFIG_DIR: home, CLAUDE_BIN: executable });
  }
  return { env, channel: publicChannel(selected), sandboxMode, approvalPolicy, executable, ...(modelAdapter ? { modelAdapter } : {}),
    ...(windowsSandbox ? { windowsSandbox } : {}),
    ...(agentType === "antigravity" ? { settings: selected.settings } : {}) };
}
