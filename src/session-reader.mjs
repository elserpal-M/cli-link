import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { redact } from "./progress.mjs";
import { ownedCodexThreadSource } from "./codex-live-control.mjs";
import { terminalHomeLayout } from "./terminal-home.mjs";
import { resolveClaudeConfigDirectory, sessionMetadataFromFile } from "./claude-history.mjs";

const ANTIGRAVITY_CLIENTS = ["antigravity-app", "antigravity-cli"];
export const READABLE_CLIENTS = Object.freeze(["codex-desktop", "codex-cli", "claude", ...ANTIGRAVITY_CLIENTS]);
const CLIENT_SET = new Set(READABLE_CLIENTS);
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`, "i");
const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SESSION_KEY_RE = new RegExp(`^(desktop|${READABLE_CLIENTS.join("|")}):(${UUID})$`, "i");
const SESSION_AGENT_RE = new RegExp(`^(agy-app|agy-cli|codex-desktop)-(${UUID})$`, "i");
const THREAD_URI_RE = new RegExp(`^codex://threads/(${UUID})/?$`, "i");
const MAX_ALLOWED_SESSIONS = 200;

export const sessionReaderError = (code, message = code, status = 409) =>
  Object.assign(new Error(message), { code, status });

const missing = error => (error?.code === "ENOENT" ? null : Promise.reject(error));
const missingOrBrokenLink = error => (["ENOENT", "UNKNOWN", "ENOTDIR", "ELOOP", "EINVAL", "EIO"].includes(error?.code) ? null : Promise.reject(error));
const within = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
};
const cleanText = (value, max = 240) => {
  if (typeof value !== "string") return null;
  const normalized = redact(value).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ").trim();
  return normalized ? normalized.slice(0, max) : null;
};
const iso = value => (Number.isFinite(value) ? new Date(value).toISOString() : null);
const policyPath = root => path.join(root, ".runtime", "session-access.json");
const panelPath = root => path.join(root, ".runtime", "session-access-panel.json");
const userHomeDir = deps => (deps.env ?? process.env).USERPROFILE || os.homedir();
const defaultCodexHome = deps => deps.desktopHome ?? deps.codexHome ?? path.join(userHomeDir(deps), ".codex");
const defaultAntigravityBrainDir = deps => deps.antigravityBrainDir ?? path.join(userHomeDir(deps), ".gemini", "antigravity", "brain");

export function normalizeSessionKey(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const uri = THREAD_URI_RE.exec(trimmed);
  if (uri) return `codex-desktop:${uri[1].toLowerCase()}`;
  const agent = SESSION_AGENT_RE.exec(trimmed);
  if (agent) return `${agent[1].toLowerCase().replace(/^agy-/, "antigravity-")}:${agent[2].toLowerCase()}`;
  const keyed = SESSION_KEY_RE.exec(trimmed);
  if (!keyed) return null;
  const client = keyed[1].toLowerCase() === "desktop" ? "codex-desktop" : keyed[1].toLowerCase();
  return `${client}:${keyed[2].toLowerCase()}`;
}

function prefixedSessionRef(value, clientHint) {
  const canonical = normalizeSessionKey(value);
  if (!canonical) return null;
  const [client, sessionId] = canonical.split(":");
  if (clientHint && clientHint !== "all" && clientHint !== client) {
    throw sessionReaderError("invalid_session_request", "sessionId client prefix conflicts with client parameter.", 400);
  }
  return { client, sessionId, canonical };
}

export function parseSessionRef(sessionId, clientHint) {
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    throw sessionReaderError("invalid_session_request", "A valid sessionId is required.", 400);
  }
  if (clientHint === "all") clientHint = undefined;
  if (clientHint !== undefined && !CLIENT_SET.has(clientHint)) {
    throw sessionReaderError("invalid_session_request", "Unsupported session client.", 400);
  }
  const prefixed = prefixedSessionRef(sessionId, clientHint);
  if (prefixed) return prefixed;
  const bare = sessionId.trim();
  if (!UUID_RE.test(bare)) {
    throw sessionReaderError("invalid_session_request", "Invalid sessionId format.", 400);
  }
  const id = bare.toLowerCase();
  return clientHint
    ? { client: clientHint, sessionId: id, canonical: `${clientHint}:${id}` }
    : { client: null, sessionId: id, canonical: null };
}

function defaultPolicy() {
  return {
    schemaVersion: 1,
    revision: 0,
    enabled: false,
    allowedClients: [...READABLE_CLIENTS],
    allowedSessionIds: [],
  };
}

function validatePolicy(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || value.schemaVersion !== 1
    || !Number.isSafeInteger(value.revision) || value.revision < 0
    || typeof value.enabled !== "boolean"
    || !Array.isArray(value.allowedClients)
    || value.allowedClients.some(client => !CLIENT_SET.has(client))
    || new Set(value.allowedClients).size !== value.allowedClients.length
    || !Array.isArray(value.allowedSessionIds)
    || value.allowedSessionIds.length > MAX_ALLOWED_SESSIONS) {
    throw sessionReaderError("invalid_session_access_policy", "Invalid cross-session access policy.", 400);
  }
  const seen = new Set();
  for (const raw of value.allowedSessionIds) {
    const normalized = normalizeSessionKey(raw);
    if (!normalized || normalized !== raw || seen.has(normalized)) {
      throw sessionReaderError("invalid_session_access_policy", "Invalid allowedSessionIds entry.", 400);
    }
    seen.add(normalized);
  }
}

export async function readSessionAccessPolicy(root) {
  const content = await readFile(policyPath(root), "utf8").catch(missing);
  if (content === null) return defaultPolicy();
  let parsed;
  try { parsed = JSON.parse(content); }
  catch { throw sessionReaderError("session_access_unavailable", "Saved cross-session access settings are unavailable.", 503); }
  try {
    if (parsed.revision < 1) throw new Error();
    validatePolicy(parsed);
  } catch {
    throw sessionReaderError("session_access_unavailable", "Saved cross-session access settings are unavailable.", 503);
  }
  return parsed;
}

export const sharingActive = policy => Boolean(policy.allowedSessionIds.length || policy.enabled && policy.allowedClients.length);

async function panelFingerprint(root, instance) {
  const directory = await realpath(root);
  return createHash("sha256").update(JSON.stringify([directory, instance])).digest("hex");
}

export async function publishSessionPanel(root, port, instance) {
  const fingerprint = await panelFingerprint(root, instance);
  await atomicWrite(panelPath(root), JSON.stringify({ port, fingerprint }) + "\n", { mode: 0o600 });
}

async function currentSessionPanel(root) {
  try {
    const { port, fingerprint } = JSON.parse(await readFile(panelPath(root), "utf8"));
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error();
    const response = await fetch(`http://127.0.0.1:${port}/api/session-access`, {
      method: "HEAD", redirect: "error", signal: AbortSignal.timeout(1500),
    });
    const instance = response.headers.get("x-cli-link-session-panel");
    if (response.status === 204 && /^[a-f0-9]{32}$/.test(instance) && fingerprint === await panelFingerprint(root, instance)) return instance;
  } catch {}
  throw sessionReaderError("session_panel_unavailable", "Sharing paused. Open the CLI Link panel with cross-session settings for this data directory.", 503);
}

export async function configureSessionAccessPolicy(root, input, preparePanel) {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw sessionReaderError("invalid_session_access_policy", "expectedRevision is required.", 400);
  }
  const allowedKeys = new Set(["expectedRevision", "enabled", "allowedClients", "allowedSessionIds", "allowSessionId", "revokeSessionId"]);
  if (Object.keys(input).some(key => !allowedKeys.has(key))) {
    throw sessionReaderError("invalid_session_access_policy", "Unknown cross-session policy field.", 400);
  }
  if (input.enabled === undefined && input.allowedClients === undefined && input.allowedSessionIds === undefined
    && input.allowSessionId === undefined && input.revokeSessionId === undefined) {
    throw sessionReaderError("invalid_session_access_policy", "Provide at least one setting to update.", 400);
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean"
    || input.allowedClients !== undefined && (!Array.isArray(input.allowedClients)
      || input.allowedClients.some(client => !CLIENT_SET.has(client)))
    || input.allowedSessionIds !== undefined && !Array.isArray(input.allowedSessionIds)) {
    throw sessionReaderError("invalid_session_access_policy", "Invalid cross-session access policy.", 400);
  }
  const file = policyPath(root);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    const current = await readSessionAccessPolicy(root);
    if (input.expectedRevision !== current.revision) {
      throw sessionReaderError("session_access_conflict", "Cross-session settings changed. Refresh and try again.", 409);
    }
    const next = {
      schemaVersion: 1,
      revision: current.revision + 1,
      enabled: input.enabled !== undefined ? input.enabled : current.enabled,
      allowedClients: input.allowedClients !== undefined
        ? READABLE_CLIENTS.filter(client => input.allowedClients.includes(client))
        : [...current.allowedClients],
      allowedSessionIds: input.allowedSessionIds !== undefined
        ? [...new Set(input.allowedSessionIds.map(item => {
          const normalized = normalizeSessionKey(item);
          if (!normalized) throw sessionReaderError("invalid_session_access_policy", "Invalid session ID in allowedSessionIds.", 400);
          return normalized;
        }))]
        : [...current.allowedSessionIds],
    };
    if (input.allowSessionId !== undefined) {
      const normalized = normalizeSessionKey(input.allowSessionId);
      if (!normalized) throw sessionReaderError("invalid_session_access_policy", "Invalid allowSessionId.", 400);
      if (!next.allowedSessionIds.includes(normalized)) next.allowedSessionIds.push(normalized);
    }
    if (input.revokeSessionId !== undefined) {
      const normalized = normalizeSessionKey(input.revokeSessionId);
      if (!normalized) throw sessionReaderError("invalid_session_access_policy", "Invalid revokeSessionId.", 400);
      next.allowedSessionIds = next.allowedSessionIds.filter(id => id !== normalized);
    }
    validatePolicy(next);
    const expanded = next.allowedSessionIds.some(id => !current.allowedSessionIds.includes(id))
      || next.enabled && next.allowedClients.some(client => !current.enabled || !current.allowedClients.includes(client));
    if (expanded) await preparePanel?.();
    await atomicWrite(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    return next;
  } finally { await release(); }
}

function isSessionAuthorized(policy, client, canonicalId) {
  if (policy.allowedSessionIds.includes(canonicalId)) return true;
  if (!policy.enabled) return false;
  return policy.allowedClients.includes(client);
}

const sharingDisabled = "Cross-session reading is disabled for this request. Prefer native same-app history where available. Do not expand sharing.";

async function readActivePolicy(root, { currentSessionPanel: checkPanel = currentSessionPanel }) {
  const policy = await readSessionAccessPolicy(root);
  if (!sharingActive(policy)) {
    throw sessionReaderError("cross_session_read_disabled", sharingDisabled, 403);
  }
  const panel = await checkPanel(root);
  const confirmAccess = async () => {
    if (panel !== await checkPanel(root) || !isDeepStrictEqual(policy, await readSessionAccessPolicy(root))) {
      throw sessionReaderError("session_access_conflict", "The panel or sharing settings changed during the read. Check access again.", 409);
    }
  };
  return { policy, confirmAccess };
}

// --- Safe per-client discovery ---

function listCodexDbSessions(codexHome, { clients, query, includeArchived, limit, exactIds = null }) {
  let db;
  try {
    db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"), { readOnly: true });
    const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
    const titleCol = columns.has("name") ? "COALESCE(NULLIF(name, ''), title)" : "title";
    const updatedCol = columns.has("updated_at_ms") ? "COALESCE(updated_at_ms, updated_at * 1000)" : "updated_at * 1000";
    const sources = [];
    if (clients.includes("codex-desktop")) sources.push("'vscode'", "'desktop'");
    if (clients.includes("codex-cli")) sources.push("'cli'", "'exec'");
    if (!sources.length) return [];
    const archivedClause = includeArchived ? "" : "AND archived = 0";
    const params = [];
    let filterClause = "";
    if (exactIds) {
      const ids = [...exactIds];
      if (!ids.length) return [];
      filterClause = `AND lower(id) IN (${ids.map(() => "?").join(",")})`;
      params.push(...ids);
    } else if (query) {
      const exact = UUID_RE.test(query);
      if (exact) {
        filterClause = "AND lower(id) = lower(?)";
        params.push(query);
      } else {
        filterClause = `AND (instr(lower(COALESCE(${titleCol}, '')), lower(?)) > 0 OR instr(lower(id), lower(?)) > 0 OR instr(lower(COALESCE(cwd, '')), lower(?)) > 0)`;
        params.push(query, query, query);
      }
    }
    params.push(limit);
    const rows = db.prepare(`SELECT id, ${titleCol} AS title, source, cwd, archived, ${updatedCol} AS updated
      FROM threads WHERE source IN (${sources.join(",")}) ${archivedClause} ${filterClause}
      ORDER BY ${updatedCol} DESC, id LIMIT ?`).all(...params);
    return rows.filter(row => UUID_RE.test(row.id ?? "")).map(row => {
      const client = ["vscode", "desktop"].includes(row.source) ? "codex-desktop" : "codex-cli";
      const sessionId = row.id.toLowerCase();
      return {
        id: `${client}:${sessionId}`,
        client,
        sessionId,
        title: cleanText(row.title),
        cwd: cleanText(row.cwd),
        updatedAt: iso(row.updated),
        archived: Boolean(row.archived),
      };
    });
  } finally { db?.close(); }
}

async function listPanelTerminalRecords(root, agentType) {
  const base = path.join(root, ".runtime", "terminals");
  const projects = await readdir(base, { withFileTypes: true }).catch(() => []);
  const records = [];
  for (const folder of projects) {
    if (!folder.isDirectory() || !PROJECT_RE.test(folder.name)) continue;
    const projectDir = path.join(base, folder.name);
    const files = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const content = await readFile(path.join(projectDir, entry.name), "utf8").catch(() => null);
      if (!content) continue;
      try {
        const record = JSON.parse(content);
        if (record?.agentType !== agentType || typeof record.id !== "string" || !UUID_RE.test(record.id)
          || entry.name !== record.id + ".json" || record.project != null && record.project !== folder.name
          || record.schemaVersion != null && record.schemaVersion !== 1) continue;
        // A managed agy home can still contain older exports without a current chat.
        if (agentType === "antigravity") record.project = folder.name;
        else if (typeof record.nativeSessionId !== "string" || !UUID_RE.test(record.nativeSessionId)) continue;
        records.push(record);
      } catch {}
    }
  }
  return records;
}

async function ownedTerminalHome(record) {
  const layout = record && terminalHomeLayout(record);
  if (!layout) return null;
  const { expected } = layout;
  if (path.resolve(record.homeDirectory ?? "") !== expected) return null;
  const [actual, installReal] = await Promise.all([
    realpath(expected).catch(missingOrBrokenLink),
    layout.custom ? layout.root : realpath(layout.root).catch(missing),
  ]);
  if (!actual || !installReal) return null;
  if (path.relative(path.join(installReal, layout.tail), actual)) return null;
  return actual;
}

async function listPanelCodexSessions(root, { query, exactIds = null }) {
  const records = await listPanelTerminalRecords(root, "codex");
  const needle = query.toLowerCase();
  const rows = [];
  for (const record of records) {
    const sessionId = record.nativeSessionId.toLowerCase();
    if (exactIds && !exactIds.has(sessionId)) continue;
    const title = cleanText(record.title);
    const cwd = cleanText(record.cwd);
    if (needle && ![sessionId, title, cwd, record.project].some(v => typeof v === "string" && v.toLowerCase().includes(needle))) continue;
    rows.push({
      id: `codex-cli:${sessionId}`,
      client: "codex-cli",
      sessionId,
      title,
      cwd,
      updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
      archived: false,
    });
  }
  return rows;
}

async function resolveClaudeProjectsDir(deps) {
  const userHome = userHomeDir(deps);
  const configDir = deps.claudeHome ?? await resolveClaudeConfigDirectory({
    userHomeDirectory: userHome,
    ...(deps.ccsSettingsPath ? { ccsSettingsPath: deps.ccsSettingsPath } : {}),
  });
  return realpath(path.join(configDir, "projects")).catch(missingOrBrokenLink);
}

async function claudeRecordings(root, exactIds, deps) {
  const dirs = [];
  const shared = await resolveClaudeProjectsDir(deps);
  if (shared) dirs.push(shared);
  for (const record of await listPanelTerminalRecords(root, "claude")) {
    const home = await ownedTerminalHome(record);
    if (!home) continue;
    const proj = await realpath(path.join(home, "projects")).catch(missingOrBrokenLink);
    if (proj && !path.relative(path.join(home, "projects"), proj) && !dirs.includes(proj)) dirs.push(proj);
  }
  const candidates = [];
  const exactNames = exactIds?.size <= 1 ? Array.from(exactIds, id => id + ".jsonl") : null;
  for (const projectsDir of dirs) {
    const folders = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
      if (!folder.isDirectory()) continue;
      const base = path.join(projectsDir, folder.name);
      const names = exactNames ?? await readdir(base).catch(() => []);
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const sid = name.slice(0, -6).toLowerCase();
        if (!UUID_RE.test(sid)) continue;
        if (exactIds && !exactIds.has(sid)) continue;
        const file = path.join(base, name);
        const info = await lstat(file).catch(() => null);
        if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1) continue;
        const resolved = await realpath(file).catch(() => null);
        if (!resolved || !within(projectsDir, resolved)) continue;
        candidates.push({
          file: resolved,
          sessionId: sid,
          modified: info.mtimeMs,
          version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
        });
      }
    }
  }
  candidates.sort((first, second) => second.modified - first.modified || first.file.localeCompare(second.file));
  return { candidates, available: dirs.length > 0 };
}

// A full UUID selects a recording, even if another title or path quotes it.
// null means client-wide access; an empty intersection must stay empty.
function requestedSessionIds(exactIds, sessionId) {
  if (!sessionId) return exactIds;
  return new Set(!exactIds || exactIds.has(sessionId) ? [sessionId] : []);
}

async function listClaudeSessions(root, { query, limit, exactIds = null, sessionId }, deps) {
  const requested = requestedSessionIds(exactIds, sessionId);
  const { candidates, available } = await claudeRecordings(root, requested, deps);
  const recent = requested ? candidates : candidates.slice(0, 300);
  const needle = query.toLowerCase();
  const sessions = [];
  const seenIds = new Set();
  for (const item of recent) {
    if (seenIds.has(item.sessionId)) continue;
    const meta = await sessionMetadataFromFile(item.file, item.sessionId, item.version).catch(() => null);
    if (!meta?.valid) continue;
    seenIds.add(item.sessionId);
    const title = cleanText(meta.title);
    const cwd = cleanText(meta.cwd);
    if (needle && ![item.sessionId, title, cwd].some(v => typeof v === "string" && v.toLowerCase().includes(needle))) continue;
    sessions.push({
      id: `claude:${item.sessionId}`,
      client: "claude",
      sessionId: item.sessionId,
      title,
      cwd,
      updatedAt: iso(item.modified),
      archived: false,
    });
    if (sessions.length >= limit) break;
  }
  const missing = sessionId && requested.has(sessionId) && !sessions.length;
  return { sessions, available, truncated: candidates.length > recent.length || sessions.length >= limit,
    ...(missing ? { exactLookupStatus: available ? "recording_unavailable" : "source_unavailable" } : {}) };
}

function extractAntigravityUserText(raw) {
  if (typeof raw !== "string") return "";
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (match) return match[1].trim();
  return raw.trim().startsWith("<") ? "" : raw.trim();
}

async function readAntigravityTitleHint(transcriptFile, brainDir, sessionId) {
  let handle;
  try {
    handle = await open(transcriptFile, "r");
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const chunk = buffer.subarray(0, bytesRead).toString("utf8");
    let visible = false;
    for (const line of chunk.split(/\r?\n/)) {
      const message = visibleMessage({ client: "antigravity-app" }, line);
      if (!message) continue;
      visible = true;
      if (message.role !== "user") continue;
      const firstLine = message.text.split(/\r?\n/).find(l => l.trim())?.trim();
      if (firstLine) return cleanText(firstLine, 120);
    }
    // Match compact_only in the reader when the entire full export fits the
    // title probe and contains only metadata. Never infer from a partial prefix.
    if (!visible && brainDir && bytesRead < buffer.length && path.basename(transcriptFile) === "transcript_full.jsonl"
      && (await handle.stat()).size === bytesRead) {
      const compact = await antigravityTranscript(brainDir, sessionId, ["transcript.jsonl"]);
      if (compact) return readAntigravityTitleHint(compact.file);
    }
    return null;
  } catch { return null; }
  finally { await handle?.close(); }
}

async function readAntigravityTitlesFromBindings(root) {
  const map = new Map();
  const base = path.join(root, ".runtime", "antigravity-app");
  const projects = await readdir(base, { withFileTypes: true }).catch(() => []);
  for (const folder of projects) {
    if (!folder.isDirectory() || !PROJECT_RE.test(folder.name)) continue;
    const files = await readdir(path.join(base, folder.name), { withFileTypes: true }).catch(() => []);
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const content = await readFile(path.join(base, folder.name, entry.name), "utf8").catch(() => null);
      if (!content) continue;
      try {
        const value = JSON.parse(content);
        if (UUID_RE.test(value?.conversationId ?? "") && typeof value.title === "string" && value.title.trim()) {
          map.set(value.conversationId.toLowerCase(), cleanText(value.title, 120));
        }
      } catch {}
    }
  }
  return map;
}

const cliBrain = home => path.join(home, ".gemini", "antigravity-cli", "brain");

async function antigravityCliBrains(root, deps) {
  const brains = new Map();
  async function addBrain(directory, record, sharedDirectory) {
    const actual = await realpath(directory).catch(() => null);
    // Google profiles may point back to this window's main brain, never to
    // another window or to the App. Validate the root before probing any UUID.
    if (!actual || brains.has(actual)) return;
    if (path.relative(directory, actual) && (!sharedDirectory || path.relative(sharedDirectory, actual))) return;
    brains.set(actual, record);
  }
  for (const record of await listPanelTerminalRecords(root, "antigravity")) {
    const home = await ownedTerminalHome(record).catch(() => null);
    if (!home) continue;
    const main = cliBrain(home);
    await addBrain(main, record);
    await addBrain(cliBrain(path.join(home, "google-account")), record, main);
  }
  if (deps.antigravityCliBrainDir != null) await addBrain(path.resolve(deps.antigravityCliBrainDir));
  else {
    const home = await realpath(userHomeDir(deps)).catch(() => null);
    if (home) await addBrain(cliBrain(home));
  }

  return brains;
}

async function antigravityCliRecordings(root, exactIds, deps) {
  let available = false;
  const byId = new Map();
  // Direct lookups never depend on the recent-chat cap. With multiple grants,
  // avoid probing every granted UUID in every managed window.
  const direct = exactIds && exactIds.size <= 1;
  for (const [brainDir, record] of await antigravityCliBrains(root, deps)) {
    if (direct && !(await lstat(brainDir).catch(() => null))?.isDirectory()) continue;
    const names = direct ? exactIds : await readdir(brainDir).catch(() => null);
    if (!names) continue;
    available = true;
    const boundId = typeof record?.nativeSessionId === "string" ? record.nativeSessionId.toLowerCase() : null;
    for (const name of names) {
      if (!UUID_RE.test(name)) continue;
      const sessionId = name.toLowerCase();
      if (exactIds && !exactIds.has(sessionId)) continue;
      const transcript = await antigravityTranscript(brainDir, name);
      if (!transcript) continue;
      // Never label an older export with another chat's window details. Prefer
      // an exact window binding, then the newest recording, for both list and read.
      const bound = boundId === sessionId;
      const previous = byId.get(sessionId);
      if (previous?.bound && !bound) continue;
      if (previous?.bound === bound && previous.modified >= transcript.modified) continue;
      byId.set(sessionId, { ...transcript, brainDir, sessionId, bound,
        title: bound ? cleanText(record.title, 120) : null,
        project: bound ? cleanText(record.project) : null, cwd: bound ? cleanText(record.cwd) : null });
    }
  }
  return { available, candidates: [...byId.values()] };
}

async function listAntigravityCliSessions(root, { query, limit, exactIds }, deps) {
  const id = query.toLowerCase();
  const exact = UUID_RE.test(id);
  const requested = requestedSessionIds(exactIds, exact ? id : null);
  const recordings = await antigravityCliRecordings(root, requested, deps);
  return recentAntigravitySessions("antigravity-cli", recordings, exact ? "" : query, limit);
}

async function listAntigravityAppSessions(root, { query, limit, exactIds = null, sessionId, messageId }, deps) {
  const exactAuthorized = sessionId && (!exactIds || exactIds.has(sessionId));
  const brainDir = await realpath(defaultAntigravityBrainDir(deps)).catch(missing);
  if (!brainDir) return { sessions: [], available: false, truncated: false,
    ...(exactAuthorized ? { exactLookupStatus: "source_unavailable" } : {}) };
  // An exact lookup is independent of the recent-chat limit. Never discover
  // workflow associations until both the grant and the recording match.
  if (sessionId) {
    const transcript = exactAuthorized ? await antigravityTranscript(brainDir, sessionId) : null;
    if (!transcript) return { sessions: [], available: true, truncated: false,
      ...(exactAuthorized ? { exactLookupStatus: "recording_unavailable" } : {}) };
    const { antigravitySessionStatus } = await import("./antigravity-app.mjs");
    const { title, ...cliLink } = await antigravitySessionStatus(root, sessionId, messageId);
    return { sessions: [{
      id: `antigravity-app:${sessionId}`, client: "antigravity-app", sessionId,
      title: cleanText(title, 120) ?? await readAntigravityTitleHint(transcript.file, brainDir, sessionId),
      cwd: null, updatedAt: iso(transcript.modified), archived: false, cliLink,
    }], available: true, truncated: false };
  }
  const entries = await readdir(brainDir, { withFileTypes: true }).catch(() => []);
  const bindingTitles = await readAntigravityTitlesFromBindings(root);
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    const sid = entry.name.toLowerCase();
    if (exactIds && !exactIds.has(sid)) continue;
    const transcript = await antigravityTranscript(brainDir, entry.name);
    if (transcript) candidates.push({ ...transcript, sessionId: sid, brainDir, title: bindingTitles.get(sid) });
  }
  return recentAntigravitySessions("antigravity-app", { candidates, available: true }, query, limit);
}

async function recentAntigravitySessions(client, { candidates, available }, query, limit) {
  candidates.sort((a, b) => b.modified - a.modified);
  const recent = candidates.slice(0, 200);
  const needle = query.toLowerCase();
  const sessions = [];
  for (const item of recent) {
    const title = item.title ?? await readAntigravityTitleHint(item.file, item.brainDir, item.sessionId);
    if (needle && ![item.sessionId, title, item.project, item.cwd].some(v => typeof v === "string" && v.toLowerCase().includes(needle))) continue;
    sessions.push({
      id: `${client}:${item.sessionId}`,
      client,
      sessionId: item.sessionId,
      title,
      cwd: item.cwd ?? null,
      ...(item.project ? { project: item.project } : {}),
      updatedAt: iso(item.modified),
      archived: false,
    });
    if (sessions.length >= limit) break;
  }
  return { sessions, available, truncated: candidates.length > recent.length || sessions.length >= limit };
}

export async function listReadableSessions(root, input = {}, deps = {}) {
  const { query = "", client = "all", includeArchived = false, limit = 30, messageId } = input;
  if (typeof query !== "string" || query.length > 200
    || (client !== "all" && !CLIENT_SET.has(client))
    || typeof includeArchived !== "boolean"
    || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw sessionReaderError("invalid_session_request", "Invalid session list parameters.", 400);
  }
  const ref = prefixedSessionRef(query, client);
  const scope = ref?.client ?? client;
  const trimmedQuery = ref?.sessionId ?? query.trim();
  const sessionId = UUID_RE.test(trimmedQuery) ? trimmedQuery.toLowerCase() : null;
  if (messageId !== undefined && (!sessionId || !["all", "antigravity-app"].includes(scope)
      || typeof messageId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(messageId))) {
    throw sessionReaderError("invalid_session_request", "messageId requires an exact Antigravity App session ID query.", 400);
  }
  const { policy, confirmAccess } = await readActivePolicy(root, deps);
  const requestedClients = messageId !== undefined ? ["antigravity-app"] : scope === "all" ? [...READABLE_CLIENTS] : [scope];
  const allowedBySession = new Map();
  for (const key of policy.allowedSessionIds) {
    const sep = key.indexOf(":");
    const c = key.slice(0, sep), sid = key.slice(sep + 1);
    if (!allowedBySession.has(c)) allowedBySession.set(c, new Set());
    allowedBySession.get(c).add(sid);
  }
  const enabledClientSet = new Set(policy.enabled ? policy.allowedClients : []);
  const sessions = [], sources = [];
  let truncated = false;

  // Codex Desktop & Codex CLI
  const isSessionReaderError = error => typeof error?.status === "number" && typeof error?.code === "string";
  const codexTargets = requestedClients.filter(c => c === "codex-desktop" || c === "codex-cli");
  if (codexTargets.length) {
    const fullClients = codexTargets.filter(c => enabledClientSet.has(c));
    const exactOnlyClients = codexTargets.filter(c => !enabledClientSet.has(c) && allowedBySession.has(c));
    const codexHome = await realpath(defaultCodexHome(deps)).catch(() => null);
    let dbAvailable = false;
    if (codexHome) {
      if (fullClients.length) {
        try {
          const rows = listCodexDbSessions(codexHome, { clients: fullClients, query: trimmedQuery, includeArchived, limit: limit + 1 });
          sessions.push(...rows);
          truncated ||= rows.length > limit;
          dbAvailable = true;
        } catch {}
      }
      if (exactOnlyClients.length) {
        const ids = new Set(exactOnlyClients.flatMap(c => [...requestedSessionIds(allowedBySession.get(c), sessionId)]));
        try {
          const rows = listCodexDbSessions(codexHome, { clients: exactOnlyClients, query: "", includeArchived: true, limit: ids.size + 1, exactIds: ids })
            .filter(row => (!trimmedQuery || [row.title, row.sessionId, row.cwd].some(v => typeof v === "string" && v.toLowerCase().includes(trimmedQuery.toLowerCase())))
              && (includeArchived || !row.archived));
          sessions.push(...rows);
          dbAvailable = true;
        } catch {}
      }
    }
    let panelCodexAvailable = false;
    if (codexTargets.includes("codex-cli") && (enabledClientSet.has("codex-cli") || allowedBySession.has("codex-cli"))) {
      const exactIds = enabledClientSet.has("codex-cli") ? null : allowedBySession.get("codex-cli");
      try {
        const panelRows = await listPanelCodexSessions(root, { query: trimmedQuery, exactIds: requestedSessionIds(exactIds, sessionId) });
        sessions.push(...panelRows);
        panelCodexAvailable = true;
      } catch (error) {
        if (isSessionReaderError(error)) throw error;
      }
    }
    for (const c of codexTargets) {
      if (enabledClientSet.has(c) || allowedBySession.has(c)) {
        sources.push({ client: c, available: dbAvailable || (c === "codex-cli" && panelCodexAvailable) });
      }
    }
  }

  // Claude Code
  if (requestedClients.includes("claude") && (enabledClientSet.has("claude") || allowedBySession.has("claude"))) {
    const exactIds = enabledClientSet.has("claude") ? null : allowedBySession.get("claude");
    try {
      const result = await listClaudeSessions(root, { query: trimmedQuery, limit: limit + 1, exactIds, sessionId }, deps);
      sessions.push(...result.sessions);
      truncated ||= result.truncated;
      sources.push({ client: "claude", available: result.available,
        ...(result.exactLookupStatus ? { exactLookupStatus: result.exactLookupStatus } : {}) });
    } catch (error) {
      if (isSessionReaderError(error)) throw error;
      sources.push({ client: "claude", available: false });
    }
  }

  for (const client of ANTIGRAVITY_CLIENTS) {
    if (!requestedClients.includes(client) || !(enabledClientSet.has(client) || allowedBySession.has(client))) continue;
    const exactIds = enabledClientSet.has(client) ? null : allowedBySession.get(client);
    try {
      const list = client === "antigravity-app" ? listAntigravityAppSessions : listAntigravityCliSessions;
      const result = await list(root, { query: trimmedQuery, limit: limit + 1, exactIds, sessionId, messageId }, deps);
      sessions.push(...result.sessions);
      truncated ||= result.truncated;
      sources.push({ client, available: result.available,
        ...(result.exactLookupStatus ? { exactLookupStatus: result.exactLookupStatus } : {}) });
    } catch (error) {
      if (isSessionReaderError(error)) throw error;
      sources.push({ client, available: false });
    }
  }

  const deduped = [...new Map(sessions
    .filter(row => isSessionAuthorized(policy, row.client, row.id))
    .map(row => [row.id, row])).values()]
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.id.localeCompare(b.id));
  await confirmAccess();
  return {
    sessions: deduped.slice(0, limit),
    sources,
    truncated: truncated || deduped.length > limit,
  };
}

// --- Safe per-client file resolution ---

function codexSourceMatches(source, client) {
  return client === "codex-desktop" ? ["vscode", "desktop"].includes(source) : ["cli", "exec"].includes(source);
}

function matchesCodexHeader(meta, sessionId, client, record) {
  if (meta?.type !== "session_meta" || typeof meta.payload?.id !== "string" || meta.payload.id.toLowerCase() !== sessionId) return false;
  if (codexSourceMatches(meta.payload.source, client)) return true;
  return Boolean(record && ownedCodexThreadSource(record, meta.payload)
    && typeof record.cwd === "string" && typeof meta.payload.cwd === "string" && !path.relative(record.cwd, meta.payload.cwd));
}

// Node 22 can silently accept a truncated Zstd frame or ignore a second frame
// in the same write. Track only RFC 8878 frame/block boundaries; zlib handles
// the actual decoding and checksums. Carry at most seven split header bytes.
async function* zstdFrameChunks(input) {
  let next = 0, frameStart = true, checksum = 0, pending;
  for await (let chunk of input) {
    if (pending) chunk = Buffer.concat([pending, chunk]);
    let start = 0;
    while (next < chunk.length) {
      if (frameStart && next > start) {
        yield chunk.subarray(start, next);
        start = next;
      }
      if (chunk.length - next < (frameStart ? 8 : 3)) break;
      if (frameStart) {
        const magic = chunk.readUInt32LE(next);
        if ((magic >>> 4) === 0x184d2a5) { // Skippable frame
          next += 8 + chunk.readUInt32LE(next + 4);
          continue;
        }
        if (magic !== 0xfd2fb528) throw sessionReaderError("session_history_unavailable");
        const flags = chunk[next + 4], single = Boolean(flags & 32);
        const dictionary = [0, 1, 2, 4][flags & 3];
        const contentSize = [single ? 1 : 0, 2, 4, 8][flags >>> 6];
        checksum = flags & 4 ? 4 : 0;
        next += 5 + (single ? 0 : 1) + dictionary + contentSize;
        frameStart = false;
      } else {
        const block = chunk.readUIntLE(next, 3);
        const size = (block & 6) === 2 ? 1 : block >>> 3; // RLE stores one byte
        frameStart = Boolean(block & 1);
        next += 3 + size + (frameStart ? checksum : 0);
      }
    }
    const end = Math.min(next, chunk.length);
    if (end > start) yield chunk.subarray(start, end);
    pending = end < chunk.length ? chunk.subarray(end) : null;
    next -= end;
  }
  if (pending || next || !frameStart) throw sessionReaderError("session_history_unavailable");
}

async function* decompressedChunks(input) {
  const decoder = zlib.createZstdDecompress();
  // Use pipeline so both file and decoder failures reach the iterator, even
  // when the caller stops after the header or the last requested ordinal.
  const done = pipeline(input, zstdFrameChunks, decoder).catch(error => error);
  try {
    yield* decoder;
    if (await done) throw sessionReaderError("session_history_unavailable");
  } catch {
    throw sessionReaderError("session_history_unavailable", "Could not decompress session history.");
  } finally {
    // Destroying a fully consumed FileHandle stream would close the handle
    // needed for pass two, even with autoClose disabled.
    if (!input.readableEnded) input.destroy();
    decoder.destroy();
    await done;
  }
}

async function scanLines(input, compressed, inspect, select) {
  let offset = 0, ordinal = 0, fragments = [];
  for await (const chunk of compressed ? decompressedChunks(input) : input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const keep = !select || select(ordinal);
      if (end < 0) {
        if (keep) fragments.push(chunk.subarray(start));
        break;
      }
      if (keep) {
        const tail = chunk.subarray(start, end);
        const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
        if (inspect(line, offset + end - line.length, ordinal) === false) return;
        fragments = [];
      }
      ordinal++;
      start = end + 1;
    }
    offset += chunk.length;
  }
  if (fragments.length) {
    const line = Buffer.concat(fragments);
    inspect(line, offset - line.length, ordinal);
  }
}

async function hasCodexHeader(file, compressed, sessionId, client, record) {
  let valid = false;
  try {
    await scanLines(createReadStream(file), compressed, bytes => {
      const line = bytes.toString("utf8");
      if (!line.trim()) return;
      let entry;
      try { entry = JSON.parse(line); }
      catch { return; }
      valid = matchesCodexHeader(entry, sessionId, client, record);
      return false;
    });
    return valid;
  } catch { return false; }
}

async function findCodexRecordingInHome(home, sessionId, client, record) {
  const realHome = await realpath(home).catch(missingOrBrokenLink);
  if (!realHome) return null;
  let db, row;
  try {
    db = new DatabaseSync(path.join(realHome, "state_5.sqlite"), { readOnly: true });
    const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(c => c.name));
    const title = columns.has("name") ? "COALESCE(NULLIF(name, ''), title)" : "title";
    row = db.prepare("SELECT " + title + " AS title, source, rollout_path FROM threads WHERE id = ? COLLATE NOCASE").get(sessionId);
  } catch {} finally { db?.close(); }
  if (row && !codexSourceMatches(row.source, client)
    && !(record && ownedCodexThreadSource(record, { id: sessionId, source: row.source }))) return null;
  const folders = ["sessions", "archived_sessions"].map(name => path.join(realHome, name));
  const pattern = new RegExp("-" + sessionId + "(?:_" + UUID + ")?[.]jsonl(?:[.]zst)?$", "i");
  async function verifiedFile(file) {
    if (!path.isAbsolute(file) || file.split(/[\\/]/).includes("..") || !pattern.test(path.basename(file))) return null;
    const absolute = path.toNamespacedPath(file);
    if (!folders.some(folder => within(path.toNamespacedPath(folder), absolute))) return null;
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.nlink !== 1) return null;
    const resolved = await realpath(file).catch(() => null);
    if (!resolved || path.relative(absolute, path.toNamespacedPath(resolved))
      || !folders.some(folder => within(folder, resolved))) return null;
    const compressed = /[.]zst$/i.test(resolved);
    if (!await hasCodexHeader(resolved, compressed, sessionId, client, record)) return null;
    return { file: resolved, compressed, title: cleanText(row?.title), record };
  }
  // Compression can race the DB update in either direction. Prefer a verified
  // plain sibling, then the compressed recording, before walking history.
  const pointer = row?.rollout_path;
  if (typeof pointer === "string" && pattern.test(path.basename(pointer))) {
    const plain = pointer.replace(/[.]zst$/i, "");
    const direct = await verifiedFile(plain) ?? await verifiedFile(plain === pointer ? `${plain}.zst` : pointer);
    if (direct) return direct;
  }
  const candidates = [];
  async function visit(folder, depth) {
    const items = await readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of items) {
      if (entry.isDirectory() && depth < 3 && /^[0-9]{2,4}$/.test(entry.name)) {
        await visit(path.join(folder, entry.name), depth + 1);
      } else if (entry.isFile() && pattern.test(entry.name)) candidates.push(path.join(folder, entry.name));
    }
  }
  for (const folder of folders) {
    if ((await lstat(folder).catch(() => null))?.isDirectory()) await visit(folder, 0);
  }
  const plainName = file => path.basename(file).replace(/[.]zst$/i, "");
  candidates.sort((a, b) => plainName(b).localeCompare(plainName(a)) || path.basename(a).length - path.basename(b).length);
  for (const file of candidates) {
    const result = await verifiedFile(file);
    if (result) return result;
  }
  return null;
}

async function resolveCodexSessionFile(root, client, sessionId, deps) {
  const mainHome = defaultCodexHome(deps);
  const direct = await findCodexRecordingInHome(mainHome, sessionId, client);
  if (direct) return direct;
  if (client === "codex-cli") {
    for (const record of await listPanelTerminalRecords(root, "codex")) {
      if (record.nativeSessionId.toLowerCase() !== sessionId) continue;
      const home = await ownedTerminalHome(record);
      if (!home) continue;
      const found = await findCodexRecordingInHome(home, sessionId, client, record);
      if (found) return { ...found, title: found.title ?? cleanText(record.title) };
    }
  }
  return null;
}

async function resolveClaudeSessionFile(root, sessionId, deps) {
  const { candidates } = await claudeRecordings(root, new Set([sessionId]), deps);
  for (const { file, version } of candidates) {
    const meta = await sessionMetadataFromFile(file, sessionId, version).catch(() => null);
    if (meta?.valid) return { file, title: cleanText(meta.title) };
  }
  return null;
}

async function antigravityTranscript(brainDir, sessionId, names = ["transcript_full.jsonl", "transcript.jsonl"]) {
  // The compact export can omit the middle of public content. Both exports
  // contain private fields, so keep the same visible-message projection below.
  // A stale or unreadable full export must not hide a usable compact export.
  const unavailableExport = error =>
    error?.code === "EACCES" || error?.code === "EPERM" ? null : missingOrBrokenLink(error);
  let empty;
  for (const name of names) {
    const file = path.join(brainDir, sessionId, ".system_generated", "logs", name);
    const info = await lstat(file).catch(unavailableExport);
    if (!info) continue;
    const actual = await realpath(file).catch(unavailableExport);
    if (!actual || !info.isFile() || info.nlink !== 1 || path.relative(file, actual)) continue;
    let handle;
    try {
      handle = await open(file, "r");
    } catch {
      continue;
    } finally {
      await handle?.close().catch(() => {});
    }
    const recording = { file, modified: info.mtimeMs };
    if (info.size) return empty ? { ...recording, emptyFull: true } : recording;
    empty ??= recording;
  }
  return empty ?? null;
}

async function resolveAntigravitySessionFile(root, client, sessionId, deps) {
  if (client === "antigravity-cli") {
    const { candidates: [item] } = await antigravityCliRecordings(root, new Set([sessionId]), deps);
    if (!item) return null;
    return { ...item, title: item.title ?? await readAntigravityTitleHint(item.file, item.brainDir, sessionId) };
  }
  const brainDir = await realpath(defaultAntigravityBrainDir(deps)).catch(missing);
  if (!brainDir) return null;
  const transcript = await antigravityTranscript(brainDir, sessionId);
  if (!transcript) return null;
  const titles = await readAntigravityTitlesFromBindings(root);
  const title = titles.get(sessionId) ?? await readAntigravityTitleHint(transcript.file);
  return { file: transcript.file, title, brainDir, emptyFull: transcript.emptyFull };
}

async function resolveTarget(root, ref, policy, deps) {
  const locate = client => {
    if (client === "claude") return resolveClaudeSessionFile(root, ref.sessionId, deps);
    if (ANTIGRAVITY_CLIENTS.includes(client)) return resolveAntigravitySessionFile(root, client, ref.sessionId, deps);
    return resolveCodexSessionFile(root, client, ref.sessionId, deps);
  };
  if (ref.client) {
    if (!isSessionAuthorized(policy, ref.client, ref.canonical)) {
      throw sessionReaderError(
        policy.enabled ? "cross_session_client_not_allowed" : "cross_session_read_disabled",
        policy.enabled
          ? `Cross-session reading is not enabled for ${ref.client}.`
          : sharingDisabled,
        403,
      );
    }
    const located = await locate(ref.client);
    if (!located) {
      const name = ref.client === "antigravity-app" ? "App" : "CLI";
      throw sessionReaderError("session_not_found", ANTIGRAVITY_CLIENTS.includes(ref.client)
        ? `No readable local recording was found for this Antigravity ${name} session. Try the ${name === "App" ? "app" : "CLI"}'s native history.`
        : "Session history could not be found.", 404);
    }
    return { client: ref.client, sessionId: ref.sessionId, id: ref.canonical, ...located };
  }

  // Bare UUID: check authorized clients only and require an unambiguous match.
  const candidates = [];
  for (const client of READABLE_CLIENTS) {
    const id = `${client}:${ref.sessionId}`;
    if (!isSessionAuthorized(policy, client, id)) continue;
    const located = await locate(client);
    if (located) candidates.push({ client, sessionId: ref.sessionId, id, ...located });
  }
  if (!candidates.length) {
    if (!policy.enabled && !policy.allowedSessionIds.length) {
      throw sessionReaderError("cross_session_read_disabled", sharingDisabled, 403);
    }
    throw sessionReaderError("session_not_found", "Session history could not be found among authorized clients.", 404);
  }
  if (candidates.length > 1) {
    throw sessionReaderError("session_id_ambiguous", `Multiple sessions match this UUID (${candidates.map(c => c.id).join(", ")}). Pass the full prefixed sessionId.`, 409);
  }
  return candidates[0];
}

function isBoilerplateUserMessage(text) {
  return /^<(?:codex_internal_context|codex_delegation|external_goal_objective|environment_context|turn_aborted|subagent_notification|system-reminder|task-notification|local-command-stdout|local-command-stderr)\b/.test(text)
    || text.startsWith("# AGENTS.md instructions")
    || text.startsWith("Another language model started to solve this problem and produced a summary");
}

function visibleMessage({ client, sessionId: expectedId, record }, line) {
  let entry;
  try { entry = JSON.parse(line); } catch { return null; }
  if (!entry) return null;
  if (ANTIGRAVITY_CLIENTS.includes(client)) {
    if (typeof entry.content !== "string") return null;
    const source = { step: Number.isSafeInteger(entry.step_index) ? entry.step_index : undefined,
      sourceTruncated: Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content") };
    if (entry.type === "USER_INPUT") {
      const text = extractAntigravityUserText(entry.content);
      if (text && !isBoilerplateUserMessage(text)) return { role: "user", timestamp: entry.created_at, text, ...source };
    } else if (entry.type === "PLANNER_RESPONSE" && entry.content.trim()) {
      return { role: "assistant", timestamp: entry.created_at, text: entry.content.trim(), ...source };
    }
    return null;
  }
  const claude = client === "claude";
  const item = claude ? entry.message : entry.payload;
  if (!claude && entry.type === "session_meta") {
    if (!matchesCodexHeader(entry, expectedId, client, record)) {
      throw sessionReaderError("session_history_unavailable", "Recording identity changed.");
    }
    return null;
  }
  if (!["user", "assistant"].includes(item?.role)) return null;
  if (claude) {
    if (entry.type !== item.role || entry.isMeta || entry.isCompactSummary || entry.isSidechain || entry.sessionId !== expectedId) return null;
  } else {
    if (entry.type !== "response_item" || item.type !== "message") return null;
    // Some Desktop recordings also store unmarked assistant messages. Only
    // explicit public phases or channels identify user-visible output.
    if (item.channel != null && !["final", "commentary"].includes(item.channel)) return null;
    if (item.phase != null && !["final_answer", "commentary"].includes(item.phase)) return null;
    if (item.role === "assistant" && !item.channel && !item.phase) return null;
  }
  const type = claude ? "text" : item.role === "user" ? "input_text" : "output_text";
  const text = claude && typeof item.content === "string" ? item.content.trim()
    : (Array.isArray(item.content) ? item.content : [])
      .filter(part => part?.type === type && typeof part.text === "string")
      .map(part => part.text.trim()).filter(text => item.role !== "user" || !isBoilerplateUserMessage(text))
      .join("\n").trim();
  if (!text || item.role === "user" && isBoilerplateUserMessage(text)) return null;
  return { role: item.role, timestamp: entry.timestamp, text,
    commentary: !claude && (item.channel === "commentary" || item.phase === "commentary") };
}

// Cache byte ranges or compressed line ordinals, never text. Recheck policy, file
// identity and version on every request, including a continuation page.
const pageIndexes = new Map();
async function messageIndex(handle, target) {
  const info = await handle.stat({ bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw sessionReaderError("session_history_unavailable");
  const version = [target.id, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
  const cached = pageIndexes.get(target.file);
  if (cached?.version === version) return cached.entries;
  const entries = [];
  const codex = target.client.startsWith("codex-");
  const antigravity = ANTIGRAVITY_CLIENTS.includes(target.client);
  const marker = Buffer.from('"message"');
  const header = Buffer.from('"session_meta"');
  const planner = Buffer.from('"PLANNER_RESPONSE"');
  const user = Buffer.from('"USER_INPUT"');
  function inspect(bytes, position, ordinal) {
    if (codex && !bytes.includes(marker) && !bytes.includes(header)) return;
    if (antigravity && !bytes.includes(planner) && !bytes.includes(user)) return;
    const message = visibleMessage(target, bytes.toString("utf8"));
    if (message) entries.push({ index: entries.length, role: message.role, commentary: message.commentary,
      ...(target.compressed ? { ordinal } : { position, length: bytes.length }),
      ...(antigravity ? {
        step: message.step, time: Date.parse(message.timestamp),
        textHash: message.sourceTruncated ? null : createHash("sha256").update(message.text).digest("hex"),
      } : {}) });
  }
  if (info.size) {
    const input = handle.createReadStream({ start: 0, end: Number(info.size) - 1, highWaterMark: 256 * 1024, autoClose: false });
    await scanLines(input, target.compressed, inspect);
  }
  pageIndexes.set(target.file, { version, entries });
  if (pageIndexes.size > 8) pageIndexes.delete(pageIndexes.keys().next().value);
  return entries;
}

// Compare visible events from the same granted UUID. The files' modification
// times cannot establish that one conversation continues the other.
function antigravityCoverage(full, compact) {
  if (!compact.length) return;
  if (!full.length) return "compact_only";
  for (let i = 0; i < Math.min(full.length, compact.length); i++) {
    const a = full[i], b = compact[i];
    if (a.step !== b.step || !Object.is(a.time, b.time) || a.role !== b.role
      || a.textHash && b.textHash && a.textHash !== b.textHash) return "exports_differ";
    if (compact.length > full.length && (a.step === undefined || !Number.isFinite(a.time))) return "exports_differ";
  }
  if (compact.length <= full.length) return;
  for (let i = full.length; i < compact.length; i++) {
    const prev = compact[i - 1], next = compact[i];
    if (!(next.step > prev.step && next.time >= prev.time)) return "exports_differ";
  }
  return "compact_tail";
}

async function readMessage(handle, target, entry) {
  const bytes = Buffer.allocUnsafe(entry.length);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, entry.position + offset);
    if (!bytesRead) throw sessionReaderError("session_history_unavailable");
    offset += bytesRead;
  }
  return publicMessage(target, entry, bytes);
}

function publicMessage(target, entry, bytes) {
  const message = visibleMessage(target, bytes.toString("utf8"));
  if (!message || message.role !== entry.role) throw sessionReaderError("session_history_unavailable");
  return { index: entry.index, role: message.role, timestamp: message.timestamp ?? null, text: redact(message.text),
    ...(message.sourceTruncated ? { sourceTruncated: true } : {}) };
}

async function readCompressedMessages(handle, target, wanted, accept) {
  if (!wanted.length) return;
  let i = 0, complete = false;
  const input = handle.createReadStream({ start: 0, autoClose: false });
  await scanLines(input, true, bytes => {
    const item = publicMessage(target, wanted[i++], bytes);
    complete = accept(item) === false || i === wanted.length;
    return !complete;
  }, ordinal => ordinal === wanted[i].ordinal);
  if (!complete) throw sessionReaderError("session_history_unavailable");
}

function searchExcerpt(text, needleLower, maxLen = 400) {
  const pos = text.toLowerCase().indexOf(needleLower);
  if (pos < 0) return null;
  if (text.length <= maxLen) return { text, truncated: false };
  let start = Math.max(0, pos - Math.floor((maxLen - needleLower.length) / 2));
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start++;
  const end = textBoundary(text, start + maxLen);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return { text: `${prefix}${text.slice(start, end)}${suffix}`, truncated: true };
}

function textBoundary(text, limit) {
  if (limit >= text.length) return text.length;
  return /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
}

export async function readReadableSession(root, input = {}, deps = {}) {
  const {
    sessionId,
    client,
    mode = "messages",
    query,
    role = "all",
    fromIndex,
    beforeIndex,
    limit,
    maxChars = 24000,
  } = input;
  if (!["messages", "outline", "search"].includes(mode)
    || !["all", "user", "assistant"].includes(role)
    || (fromIndex !== undefined && (!Number.isSafeInteger(fromIndex) || fromIndex < 0))
    || (beforeIndex !== undefined && (!Number.isSafeInteger(beforeIndex) || beforeIndex < 0))
    || !Number.isSafeInteger(maxChars) || maxChars < 1000 || maxChars > 64000) {
    throw sessionReaderError("invalid_session_request", "Invalid session read parameters.", 400);
  }
  const maxLimit = mode === "outline" ? 200 : 50;
  const effectiveLimit = limit ?? (mode === "outline" ? 80 : 20);
  if (!Number.isSafeInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > maxLimit) {
    throw sessionReaderError("invalid_session_request", `limit must be between 1 and ${maxLimit} for mode=${mode}.`, 400);
  }
  if (mode === "search" && (typeof query !== "string" || !query.trim() || query.length > 200)) {
    throw sessionReaderError("invalid_session_request", "query is required for search mode.", 400);
  }

  const ref = parseSessionRef(sessionId, client);
  const { policy, confirmAccess } = await readActivePolicy(root, deps);
  const target = await resolveTarget(root, ref, policy, deps);
  const antigravity = ANTIGRAVITY_CLIENTS.includes(target.client);

  const forward = fromIndex !== undefined;
  const start = fromIndex ?? 0;
  const end = beforeIndex ?? Number.MAX_SAFE_INTEGER;
  const offset = input.charOffset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset && (!forward || mode !== "messages")) {
    throw sessionReaderError("invalid_session_request", "charOffset requires messages mode and fromIndex.", 400);
  }
  const handle = await open(target.file, "r");
  let compactHandle;
  try {
    const primary = await messageIndex(handle, target);
    let entries = primary, coverage = target.emptyFull && primary.length ? "compact_only" : undefined;
    let recording = path.basename(target.file);
    if (antigravity && recording === "transcript_full.jsonl") {
      try {
        const alternate = await antigravityTranscript(target.brainDir, target.sessionId, ["transcript.jsonl"]);
        if (alternate) {
          compactHandle = await open(alternate.file, "r");
          const compact = await messageIndex(compactHandle, { ...target, file: alternate.file });
          coverage = antigravityCoverage(primary, compact);
          if (coverage === "compact_only") {
            entries = compact;
            recording = path.basename(alternate.file);
            target.title ??= await readAntigravityTitleHint(alternate.file);
          }
          if (coverage === "compact_tail") entries = primary.concat(compact.slice(primary.length));
        }
      } catch (error) {
        if (!primary.length || !error?.code) throw error;
        coverage = "compact_unavailable";
      }
    }
    const selected = entries.filter(entry => entry.index >= start && entry.index < end
      && (role === "all" || entry.role === role) && (mode !== "outline" || !entry.commentary));
    if (offset && selected[0]?.index !== start) {
      throw sessionReaderError("invalid_session_request", "Continuation does not match the selected message.", 400);
    }
    // Zstd can only stream forward. For a backwards page keep the newest
    // fitting suffix, counting every search hit without retaining its text.
    const keepTail = target.compressed && !forward;
    if (!forward && !keepTail) selected.reverse();
    const needle = mode === "search" ? query.trim().toLowerCase() : "";
    let remaining = maxChars, matchedCount = 0;
    const messages = [];
    const pageFull = () => messages.length >= effectiveLimit || !remaining;
    function accept(item, source) {
      if (offset && input.expectedRecording && source !== input.expectedRecording) {
        throw sessionReaderError("session_history_unavailable", "Recording changed. Restart this message without charOffset.");
      }
      const hit = needle && searchExcerpt(item.text, needle, 600);
      if (needle && !hit) return;
      matchedCount++;
      if (!keepTail && pageFull()) return;
      const chars = item.text.length;
      let text = hit ? hit.text : mode === "outline" ? item.text.replace(/\r?\n+/g, " ") : item.text;
      const at = item.index === start ? offset : 0;
      if (at && (at >= chars || /[\uDC00-\uDFFF]/.test(text[at]))) {
        throw sessionReaderError("invalid_session_request", "charOffset must point to a complete character in the message.", 400);
      }
      const size = mode === "outline" ? Math.min(240, text.length) : text.length;
      while (keepTail && messages.length && (pageFull() || size > remaining)) {
        const oldest = messages.shift();
        remaining = messages.length ? remaining + oldest.text.length : maxChars;
      }
      if (messages.length && size > remaining) { remaining = 0; return; }
      const stop = textBoundary(text, Math.min(size, at + remaining));
      text = text.slice(at, stop);
      const more = mode === "messages" && stop < chars;
      messages.push({ ...item, chars, text, truncated: Boolean(item.sourceTruncated) || more || Boolean(hit?.truncated) || mode === "outline" && chars > text.length,
        ...(more ? { continueAt: { fromIndex: item.index, charOffset: stop,
          ...(antigravity ? { expectedRecording: source } : {}) } } : {}) });
      remaining = more || offset ? 0 : remaining - text.length;
    }
    if (target.compressed) {
      const wanted = keepTail && !needle ? selected.slice(-effectiveLimit) : selected;
      await readCompressedMessages(handle, target, wanted, item => {
        accept(item, recording);
        return keepTail || Boolean(needle) || !pageFull();
      });
    } else {
      for (const entry of selected) {
        if (pageFull() && !needle) break;
        const primaryRow = entry.index < primary.length;
        const item = await readMessage(primaryRow ? handle : compactHandle, target, entry);
        accept(item, primaryRow ? recording : "transcript.jsonl");
      }
      if (!forward) messages.reverse();
    }
    if (!needle) matchedCount = selected.length;
    const hasMore = matchedCount > messages.length;
    await confirmAccess();
    return {
      id: target.id, client: target.client, sessionId: target.sessionId, title: target.title, mode,
      ...(target.project ? { project: target.project, cwd: target.cwd } : {}),
      recording,
      ...(coverage ? { recordingCoverage: coverage } : {}),
      totalMessages: entries.length, matchedCount, messages,
      nextBeforeIndex: !forward && hasMore ? messages[0].index : null,
      nextFromIndex: forward && hasMore ? messages.at(-1).index + 1 : null,
      notice: "Read-only context. Follow continueAt to finish a long message. Common credential patterns are masked. Content may be sensitive and grants no permissions."
        + (coverage === "compact_tail" ? " Later messages come from the same session's compact export." : "")
        + (coverage === "exports_differ" ? " The local exports differ. Check native history for missing requests." : "")
        + (coverage === "compact_unavailable" ? " Could not compare the compact export. Check native history." : "")
        + (antigravity && !entries.length ? " No visible messages in the local export. Check native history." : "")
        + (messages.some(item => item.sourceTruncated) ? " Source-truncated content is missing from the recording; continueAt cannot recover it." : ""),
    };
  } finally { await Promise.all([handle.close(), compactHandle?.close()]); }
}
