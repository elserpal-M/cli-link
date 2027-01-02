import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { sessionMetadataFromFile } from "./claude-history.mjs";
import { claudeMetadataKey, reusableClaudeMetadata, readClaudeDisplayCache } from "./claude-display-metadata.mjs";
import { atomicWrite } from "./atomic-file.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const home = deps => (deps.env ?? process.env).USERPROFILE || os.homedir();
export const recoveryCatalogError = code => Object.assign(new Error(code), { code });
const titleOf = value => typeof value === "string" ? value.slice(0, 240) : null;
const iso = value => Number.isFinite(value) ? new Date(value).toISOString() : null;

// An exact successful index lookup is required before treating a chat as deleted.
// A filtered/truncated catalog or an unreadable profile never proves deletion.
export function createDesktopLifecycleReader() {
  // Share the open index and prepared lookup only within one listing. Each
  // target is still queried exactly; a filtered catalog is never deletion proof.
  const indexes = new Map();
  return {
    read(threadId, { desktopHome } = {}) {
      if (!UUID.test(threadId ?? "") || !desktopHome) return { state: "unknown" };
      try {
        const file = path.resolve(desktopHome, "state_5.sqlite");
        let index = indexes.get(file);
        if (!index) {
          const db = new DatabaseSync(file, { readOnly: true });
          index = { db }; indexes.set(file, index);
          const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
          const title = columns.has("name") ? "COALESCE(NULLIF(name, ''), title)" : "title";
          index.lookup = db.prepare(`SELECT id, ${title} AS title, source, cwd, archived FROM threads WHERE id = ?`);
        }
        if (!index.lookup) return { state: "unknown" };
        const row = index.lookup.get(threadId);
        if (!row) return { state: "deleted" };
        if (!["vscode", "desktop"].includes(row.source)) return { state: "unknown" };
        return { state: row.archived ? "archived" : "present", row: { id: `desktop:${row.id}`, client: "codex-desktop",
          sessionId: row.id, title: titleOf(row.title), cwd: titleOf(row.cwd), updatedAt: null, archived: Boolean(row.archived) } };
      } catch { return { state: "unknown" }; }
    },
    close() { for (const { db } of indexes.values()) db.close(); indexes.clear(); },
  };
}
export function readDesktopThreadLifecycle(threadId, options = {}) {
  const reader = createDesktopLifecycleReader();
  try { return reader.read(threadId, options); }
  finally { reader.close(); }
}

// Display only. One read-only connection per profile per listing, never on the guard
// heartbeat. A missing/older index says nothing about the Goal or the thread.
export function addBlockedDesktopGoals(targets) {
  const profiles = new Map();
  try {
    for (const { desktopHome, session, failure } of targets) {
      if (!path.isAbsolute(desktopHome ?? "") || !UUID.test(session.sessionId)) continue;
      let index = profiles.get(desktopHome);
      if (!index) {
        index = {};
        profiles.set(desktopHome, index);
        try {
          index.db = new DatabaseSync(path.join(desktopHome, "goals_1.sqlite"), { readOnly: true });
          index.lookup = index.db.prepare("SELECT updated_at_ms FROM thread_goals WHERE thread_id = ? AND status = 'blocked'");
        } catch { continue; }
      }
      if (!index.lookup) continue;
      let goal;
      try { goal = index.lookup.get(session.sessionId); } catch { continue; }
      if (!goal) continue;
      session.goalStatus = "blocked";
      // Native turn summaries round to seconds. Do not assign an old refusal
      // to a later block, even if it is the last error the guard has seen.
      if (failure?.failureKind === "policy_rejection" && Number.isSafeInteger(failure.policyAtMs)
        && Number.isSafeInteger(goal.updated_at_ms) && goal.updated_at_ms > 0
        && Math.floor(failure.policyAtMs / 1000) === Math.floor(goal.updated_at_ms / 1000))
        session.goalReason = "policy_rejection";
    }
  } finally { for (const index of profiles.values()) index.db?.close(); }
}

export function createDesktopSubagentParentReader(deps = {}) {
  const desktopHome = deps.desktopHome ?? path.join(home(deps), ".codex");
  let db, statement, initialized = false;
  const read = threadId => {
    if (!UUID.test(threadId ?? "")) return null;
    try {
      db ??= new DatabaseSync(path.join(desktopHome, "state_5.sqlite"), { readOnly: true });
      if (!initialized) {
        initialized = true;
        const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
        if (["id", "source", "archived", "originator"].some(name => !columns.has(name))) return null;
        statement = db.prepare("SELECT parent.id AS parentId FROM threads AS child JOIN threads AS parent ON parent.id = CASE WHEN json_valid(child.source) THEN json_extract(child.source, '$.subagent.thread_spawn.parent_thread_id') ELSE NULL END WHERE child.id = ? AND child.originator = 'Codex Desktop' AND child.archived = 0 AND parent.source IN ('vscode', 'desktop') AND parent.archived = 0");
      }
      if (!statement) return null;
      const parentId = statement.get(threadId.toLowerCase())?.parentId;
      return UUID.test(parentId ?? "") ? parentId.toLowerCase() : null;
    } catch { return null; }
  };
  return { read, close() { try { db?.close(); } catch {} } };
}

export function codexRecoveryRows({ query = "", limit = 300, client, diagnosticSubagent = false } = {}, deps = {}) {
  let db;
  try {
    const sources = client === "codex-desktop" ? "'vscode', 'desktop'" : client === "codex-cli" ? "'cli', 'exec'" : "'vscode', 'desktop', 'cli', 'exec'";
    db = new DatabaseSync(path.join(deps.desktopHome ?? path.join(home(deps), ".codex"), "state_5.sqlite"), { readOnly: true });
    const columns = new Set(db.prepare("PRAGMA table_info(threads)").all().map(row => row.name));
    const title = columns.has("name") ? "COALESCE(NULLIF(name, ''), title)" : "title";
    const updated = columns.has("updated_at_ms") ? "COALESCE(updated_at_ms, updated_at * 1000)" : "updated_at * 1000";
    const exact = UUID.test(query);
    // Only diagnostics may select an exact native Desktop child. Ordinary
    // recovery catalogs continue to exclude subagents and unknown sources.
    const child = diagnosticSubagent === true && exact && client === "codex-desktop" && columns.has("originator")
      ? "OR (originator = 'Codex Desktop' AND CASE WHEN json_valid(source) THEN json_extract(source, '$.subagent.thread_spawn.parent_thread_id') END IN (SELECT id FROM threads))"
      : "";
    return db.prepare(`SELECT id, ${title} AS title, source, cwd, archived, ${updated} AS updated
      FROM threads WHERE (source IN (${sources}) ${child}) AND archived = 0
      AND ${exact ? "id = lower(?)" : `(instr(lower(${title}), lower(?)) > 0 OR instr(lower(id), lower(?)) > 0)`}
      ORDER BY ${updated} DESC, id LIMIT ?`).all(...(exact ? [query, limit] : [query, query, limit])).filter(row => UUID.test(row.id)).map(row => {
      const client = ["vscode", "desktop"].includes(row.source) || child && !["cli", "exec"].includes(row.source) ? "codex-desktop" : "codex-cli";
      return { id: `${client === "codex-desktop" ? "desktop" : client}:${row.id}`, client, sessionId: row.id,
        title: titleOf(row.title), cwd: titleOf(row.cwd), updatedAt: iso(row.updated), archived: Boolean(row.archived) };
    });
  } finally { db?.close(); }
}

async function claudeHome(deps) {
  if (deps.claudeHome) return deps.claudeHome;
  let settings;
  try { settings = JSON.parse(await readFile(path.join(home(deps), ".cc-switch/settings.json"), "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  let directory = settings?.claudeConfigDir?.trim() || path.join(home(deps), ".claude");
  if (directory === "~") directory = home(deps);
  else if (/^~[/\\]/.test(directory)) directory = path.join(home(deps), directory.slice(2));
  if (!path.isAbsolute(directory)) throw recoveryCatalogError("history_unavailable");
  return directory;
}

async function claudeRows({ query, limit }, deps) {
  const directory = await realpath(path.join(await claudeHome(deps), "projects"));
  const folders = await readdir(directory, { withFileTypes: true });
  const exact = UUID.test(query) ? query.toLowerCase() : null;
  const candidates = [];
  for (const folder of folders.filter(item => item.isDirectory())) {
    const base = path.join(directory, folder.name);
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl") || !UUID.test(entry.name.slice(0, -6))
        || exact && entry.name.slice(0, -6).toLowerCase() !== exact) continue;
      const file = path.join(base, entry.name), info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) continue;
      candidates.push({ file, sessionId: entry.name.slice(0, -6), modified: info.mtimeMs,
        version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}` });
    }
  }
  const sessions = [];
  // Metadata IO is bounded even when the user's history spans many years.
  const recent = candidates.sort((a, b) => b.modified - a.modified).slice(0, 500);
  // Only display metadata survives a host restart. Every entry is tied to the
  // exact native file identity/version; actions still use the native reader.
  // No transcript bodies or this cache's values enter the control-path cache.
  const cacheFile = deps.claudeMetadataCacheFile;
  const saved = await readClaudeDisplayCache(cacheFile);
  const cached = new Map(saved.entries.filter(entry => entry && typeof entry.key === "string").map(entry => [entry.key, entry])), updated = [];
  for (const candidate of recent) {
    const key = claudeMetadataKey(candidate.file), entry = cached.get(key);
    const reusable = reusableClaudeMetadata(entry, candidate.sessionId, candidate.version);
    const metadata = reusable ? entry : await sessionMetadataFromFile(candidate.file, candidate.sessionId, candidate.version).catch(() => null);
    const after = !reusable && metadata ? await lstat(candidate.file).catch(() => null) : null;
    const stable = reusable || after?.isFile() && !after.isSymbolicLink() && after.nlink === 1
      && `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}` === candidate.version;
    if (metadata && stable) updated.push({ key, version: candidate.version, sessionId: candidate.sessionId,
      valid: metadata.valid, title: metadata.title, titleSource: metadata.titleSource, cwd: metadata.cwd });
    if (!metadata?.valid) continue;
    if (query && ![candidate.sessionId, metadata.title, metadata.cwd].some(value => value?.toLowerCase().includes(query.toLowerCase()))) continue;
    sessions.push({ id: `claude:${candidate.sessionId}`, client: "claude", sessionId: candidate.sessionId,
      title: titleOf(metadata.title), cwd: titleOf(metadata.cwd), updatedAt: iso(candidate.modified), archived: false });
    if (sessions.length >= limit) break;
  }
  if (cacheFile && !exact) {
    // An exact lookup knows nothing about unvisited sessions. Do not replace
    // the general display cache with this one conversation's metadata.
    // Retain unvisited recent entries for filtered lists, dropping removed or
    // replaced files. A concurrent listing can only cause a later cache miss.
    const visited = new Set(updated.map(entry => entry.key));
    for (const candidate of recent) {
      const key = claudeMetadataKey(candidate.file), entry = cached.get(key);
      if (!visited.has(key) && entry?.version === candidate.version && entry.sessionId === candidate.sessionId) updated.push(entry);
    }
    updated.sort((a, b) => a.key.localeCompare(b.key));
    const next = { schemaVersion: 1, entries: updated };
    if (JSON.stringify(next) !== JSON.stringify(saved)) {
      try { await mkdir(path.dirname(cacheFile), { recursive: true }); await atomicWrite(cacheFile, JSON.stringify(next) + "\n"); }
      catch { /* A read-only/unavailable cache does not change list results. */ }
    }
  }
  return { sessions, truncated: candidates.length > recent.length || sessions.length >= limit };
}

export async function listRecoveryCatalog({ query = "", limit = 300, client = "all" } = {}, deps = {}) {
  if (!["all", "codex-desktop", "codex-cli", "claude", "antigravity", "antigravity-app"].includes(client) || typeof query !== "string" || query.length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 500)
    throw recoveryCatalogError("invalid_recovery_request");
  const sessions = [], sources = [];
  let truncated = false;
  if (!["claude", "antigravity", "antigravity-app"].includes(client)) {
    const clients = client === "all" ? ["codex-desktop", "codex-cli"] : [client];
    try {
      const rows = codexRecoveryRows({ query, limit: limit + 1, client }, deps);
      sessions.push(...rows); truncated ||= rows.length > limit;
      sources.push(...clients.map(client => ({ client, available: true })));
    } catch {
      sources.push(...clients.map(client => ({ client, available: false, code: "history_unavailable" })));
    }
  }
  if (client === "all" || client === "claude") {
    try {
      const rows = await claudeRows({ query, limit: limit + 1 }, deps);
      sessions.push(...rows.sessions); truncated ||= rows.truncated;
      sources.push({ client: "claude", available: true });
    } catch { sources.push({ client: "claude", available: false, code: "history_unavailable" }); }
  }
  const unique = [...new Map(sessions.map(row => [row.id, row])).values()].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  return { sessions: unique.slice(0, limit), sources, truncated: truncated || unique.length > limit };
}
