import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";

// A local app identifier, not a credential. Never read Magpie's provider/login/key files.
export const magpieAppKey = "magpie-cli-link";
export const isMagpieChannelId = id => typeof id === "string" && id.startsWith("magpie:");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value, max = 200) => typeof value === "string" && value.trim().length > 0 && value.length <= max
  && !/[\u0000-\u001f\u007f]/u.test(value);
const unavailable = () => Object.assign(new Error("Magpie's local model catalog is unavailable. Check the running gateway and its model selection."),
  { code: "magpie_unavailable" });

function localOrigin(value) {
  // Accept only the gateway origin or its OpenAI /v1 base, never a remote host,
  // credential, query, proxy prefix or redirect. Pin localhost without a DNS lookup.
  if (typeof value !== "string" || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?(?:\/v1\/?|\/)?$/i.test(value)) throw unavailable();
  const url = new URL(value);
  if (url.port === "0") throw unavailable();
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.origin;
}

async function gatewayOrigin(baseEnv, options) {
  const configured = options?.baseUrl ?? baseEnv.KELIVO_BRIDGE_MAGPIE_URL;
  if (options === false || configured === "off") return null;
  if (configured !== undefined) return localOrigin(configured);
  const configRoot = baseEnv.XDG_CONFIG_HOME || path.join(baseEnv.USERPROFILE || baseEnv.HOME || os.homedir(), ".config");
  const settingsPath = options?.settingsPath ?? baseEnv.KELIVO_BRIDGE_MAGPIE_SETTINGS ?? path.join(configRoot, "magpie", "settings.json");
  if (!path.isAbsolute(settingsPath)) throw unavailable();
  let port = 3425;
  try {
    const bytes = await readFile(settingsPath);
    if (bytes.length > 1024 * 1024) throw unavailable();
    const settings = JSON.parse(bytes.toString("utf8"));
    if (!object(settings)) throw unavailable();
    port = settings.port ?? port;
  } catch (error) {
    // A missing explicitly named file is a configuration error, not permission to probe elsewhere.
    if (error.code !== "ENOENT" || options?.settingsPath !== undefined || baseEnv.KELIVO_BRIDGE_MAGPIE_SETTINGS !== undefined) throw unavailable();
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw unavailable();
  return `http://127.0.0.1:${port}`;
}

function getJson(origin, endpoint, timeoutMs, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, origin);
    // Direct node transports deliberately ignore ambient HTTP proxies and do not follow redirects.
    const req = (url.protocol === "https:" ? https : http).get(url, {
      agent: false, headers: { Accept: "application/json", Authorization: `Bearer ${magpieAppKey}`, "User-Agent": "CLI-Link" },
    });
    const timer = setTimeout(() => req.destroy(unavailable()), timeoutMs);
    const fail = () => { clearTimeout(timer); reject(unavailable()); };
    req.on("error", fail);
    req.on("response", res => {
      if (res.statusCode !== 200) { res.destroy(); req.destroy(); fail(); return; }
      const chunks = [];
      let size = 0;
      res.on("error", fail);
      res.on("data", chunk => {
        size += chunk.length;
        if (size > maxBytes) { res.destroy(); req.destroy(); fail(); }
        else chunks.push(chunk);
      });
      res.on("end", () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { fail(); }
      });
    });
  });
}

// Only the documented/configured single loopback endpoint is tried. An absent or offline
// Magpie is optional and never makes the CC Switch catalog unusable.
export async function readMagpieChannels({ baseEnv = process.env, magpie } = {}) {
  try {
    const origin = await gatewayOrigin(baseEnv, magpie);
    if (!origin) return { available: false, channels: [] };
    const timeoutMs = magpie?.timeoutMs ?? 1000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw unavailable();
    const hello = await getJson(origin, "/api/hello", timeoutMs, 16384);
    if (hello?.name !== "magpie") throw unavailable();
    const catalog = await getJson(origin, "/v1/models", timeoutMs);
    if (!Array.isArray(catalog?.data) || catalog.data.length > 10000) throw unavailable();
    const seen = new Set(), channels = [];
    for (const entry of catalog.data) {
      // The existing workflow's agent/channel model field allows 120 characters.
      // Omit unsupported IDs rather than truncating them or advertising an unlaunchable channel.
      if (!object(entry) || !text(entry.id, 120) || seen.has(entry.id)) continue;
      seen.add(entry.id);
      const model = entry.id; // Routing groups, provider prefixes, Unicode and suffixes are opaque IDs.
      for (const agentType of ["codex", "claude"]) {
        const id = "magpie:" + createHash("sha256").update(JSON.stringify([origin, agentType, model])).digest("hex");
        const channel = { id, name: ("Magpie · " + (text(entry.display_name) ? entry.display_name : model)).slice(0, 200),
          agentType, host: new URL(origin).host, model, protocol: agentType === "codex" ? "responses" : "messages",
          isCurrent: false, source: "magpie", origin, timeoutMs };
        if (agentType === "codex") Object.assign(channel, { baseUrl: origin + "/v1", key: magpieAppKey, config: {} });
        else channel.connection = { ANTHROPIC_BASE_URL: origin, ANTHROPIC_AUTH_TOKEN: magpieAppKey,
          ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model,
          ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_FABLE_MODEL: model, CLAUDE_CODE_SUBAGENT_MODEL: model };
        channels.push(channel);
      }
    }
    return { available: true, channels };
  } catch { return { available: false, channels: [] }; }
}

// /v1/models is NOT Codex's catalog schema. Snapshot the documented native catalog
// into the isolated home; no dependency on a new CLI's model_catalog_url support.
export async function readMagpieCodexCatalog(channel) {
  try {
    const catalog = await getJson(localOrigin(channel.origin), "/v1/codex/models", channel.timeoutMs, 1024 * 1024);
    if (!object(catalog) || !Array.isArray(catalog.models) || !catalog.models.length
      || catalog.models.some(model => !object(model) || !text(model.slug))
      || !catalog.models.some(model => model.slug === channel.model)) throw unavailable();
    return { models: catalog.models };
  } catch { throw unavailable(); }
}
