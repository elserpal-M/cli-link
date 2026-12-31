import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveNativeExecutable } from "./cli-installation.mjs";
import { runProcess } from "./process-runner.mjs";
import { controlledCodexRun } from "./codex-live-control.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const missing = error => error.code === "ENOENT" ? null : Promise.reject(error);

// Only homes created for registered panel windows are eligible. A Desktop link
// is context, never ownership of the Desktop conversation or its CODEX_HOME.
async function ownedHome(record) {
  if (!UUID.test(record.id) || !path.isAbsolute(record.installationRoot ?? "")) fail("invalid_session");
  const expected = path.resolve(record.installationRoot, "homes", "terminals", record.id);
  if (path.resolve(record.homeDirectory ?? "") !== expected) fail("invalid_session");
  const actual = await realpath(expected).catch(missing);
  if (!actual) return null;
  const root = await realpath(record.installationRoot);
  if (path.relative(path.join(root, "homes", "terminals", record.id), actual)) fail("invalid_session");
  return actual;
}

async function metadata(file) {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const end = buffer.subarray(0, bytesRead).indexOf(10);
    if (end < 0) return null;
    const entry = JSON.parse(buffer.subarray(0, end).toString("utf8"));
    return entry.type === "session_meta" && UUID.test(entry.payload?.id ?? "") ? entry.payload : null;
  } catch { return null; } finally { await handle.close(); }
}

const fileSignature = info => info?.ino ? [info.dev, info.ino, info.mode, info.nlink, info.size, info.mtimeMs, info.ctimeMs].join(":") : null;

// Optional display-only readers. Revalidate directories and every file on each
// listing; cache just names and header identity, never transcript bodies or an
// authoritative session state. History management uses the uncached defaults.
export function createCodexDisplayReaders() {
  const directories = new Map(), headers = new Map(), pending = new Map();
  const read = async (entries, file, before, load, limit) => {
    const version = fileSignature(before), cached = entries.get(file);
    if (version && cached?.version === version) return cached.value;
    entries.delete(file);
    if (!version) return load();
    const key = JSON.stringify([entries === directories ? "directory" : "header", file, version]);
    let reading = pending.get(key);
    if (!reading) {
      reading = Promise.resolve().then(load).then(async value => {
        if (fileSignature(await lstat(file)) === version) {
          entries.set(file, { version, value });
          if (entries.size > limit) entries.delete(entries.keys().next().value);
        }
        return value;
      }).finally(() => { if (pending.get(key) === reading) pending.delete(key); });
      pending.set(key, reading);
    }
    return reading;
  };
  return {
    readDirectory: (folder, options, info) => read(directories, folder, info, () => readdir(folder, options), 256),
    readMetadata: (file, info) => read(headers, file, info, async () => {
      const header = await metadata(file);
      return header ? { id: header.id, cwd: header.cwd, source: header.source } : null;
    }, 1024),
  };
}

export async function listCodexSessions(record, options) {
  const home = await ownedHome(record);
  const controlled = new Set(record.controlledNativeSessionIds ?? []);
  if (controlledCodexRun(record) && record.nativeSessionId) controlled.add(record.nativeSessionId);
  const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  return home ? listCodexHistory(home, options, header => header.source === "vscode"
    && controlled.has(header.id) && typeof header.cwd === "string" && typeof record.cwd === "string"
    && key(header.cwd) === key(record.cwd)) : [];
}

// Read-only discovery also accepts the user's native CLI home. Mutation still
// goes through ownedHome; discovering an external recording grants no control.
export async function listCodexHistory(directory, { includeTitles = true, readDirectory = readdir, readMetadata = metadata } = {}, acceptControlledSession = () => false) {
  if (!path.isAbsolute(directory ?? "")) fail("invalid_session");
  const home = await realpath(directory).catch(missing);
  if (!home) return [];
  const sessions = new Map();
  async function visit(folder, state, depth = 0) {
    const info = await lstat(folder).catch(missing);
    if (!info) return;
    if (!info.isDirectory() || info.isSymbolicLink()) fail("invalid_session");
    for (const entry of await readDirectory(folder, { withFileTypes: true }, info)) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) await visit(file, state, depth + 1);
      else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        const before = await lstat(file);
        if (!before.isFile() || before.isSymbolicLink()) fail("invalid_session");
        const header = await readMetadata(file, before);
        // Remote TUI sessions use vscode too. Only an owned window's exact
        // recorded control identities qualify; general Desktop discovery does not.
        if (!header || !["cli", "exec"].includes(header.source) && !acceptControlledSession(header)) continue;
        const stat = await lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail("invalid_session");
        let session = sessions.get(header.id);
        if (!session) sessions.set(header.id, session = { id: header.id, state, title: null, cwd: header.cwd ?? null,
          sourceDirectory: home, files: [], bytes: 0, updatedAt: new Date(0).toISOString() });
        if (session.state !== state) fail("session_conflict");
        session.files.push({ file, version: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` });
        session.bytes += stat.size;
        session.updatedAt = new Date(Math.max(Date.parse(session.updatedAt), stat.mtimeMs)).toISOString();
      }
    }
  }
  await visit(path.join(home, "sessions"), "saved");
  await visit(path.join(home, "archived_sessions"), "archived");
  // Empty or deleted windows have no titles to resolve in the native index.
  if (!sessions.size) return [];
  if (includeTitles) {
    let db;
    try {
      db = new DatabaseSync(path.join(home, "state_5.sqlite"), { readOnly: true });
      const columns = db.prepare("PRAGMA table_info(threads)").all().map(column => column.name);
      const title = db.prepare(`SELECT ${columns.includes("name") ? "COALESCE(NULLIF(name, ''), title)" : "title"} AS title FROM threads WHERE id = ?`);
      for (const session of sessions.values()) session.title = title.get(session.id)?.title || null;
    } catch { /* A CLI may not have created its optional index yet. */ } finally { db?.close(); }
  }
  return [...sessions.values()].map(session => ({ ...session,
    version: createHash("sha256").update(JSON.stringify(session.files.sort((a, b) => a.file.localeCompare(b.file)))).digest("hex"),
  })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function inspectCodexSession(record, sessionId = record.nativeSessionId, options) {
  if (!sessionId) return { state: "not_started", title: null, version: null };
  if (!UUID.test(sessionId)) fail("invalid_session");
  return (await listCodexSessions(record, options)).find(session => session.id === sessionId)
    ?? { id: sessionId, state: "missing", title: null, version: null };
}

export async function manageCodexSession(record, { sessionId, action, expectedVersion }, deps = {}) {
  if (!["archive", "restore", "delete"].includes(action)) fail("invalid_session");
  const before = await inspectCodexSession(record, sessionId);
  if (!["saved", "archived"].includes(before.state)) fail("session_unavailable");
  if (!expectedVersion || before.version !== expectedVersion) fail("session_conflict");
  const home = await ownedHome(record);
  for (const entry of await readdir(home)) if (/^(?:state_\d+\.sqlite(?:-wal|-shm)?|history\.jsonl|session_index\.jsonl)$/.test(entry)) {
    const value = await lstat(path.join(home, entry));
    if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1) fail("invalid_session");
  }
  const executable = await (deps.resolveHistoryExecutable ?? resolveNativeExecutable)("codex", { installationRoot: record.installationRoot, env: deps.baseEnv ?? process.env });
  if (!executable) fail("codex_history_unavailable");
  const env = { ...(deps.baseEnv ?? process.env), CODEX_HOME: home };
  for (const key of Object.keys(env)) if (/^(?:OPENAI_|ANTHROPIC_|CODEX_API_KEY$|CODEX_CLI_CHANNEL_KEY$|CODEX_THREAD_ID$|CODEX_BIN$)/i.test(key)) delete env[key];
  const args = [action === "restore" ? "unarchive" : action, sessionId, ...(action === "delete" ? ["--force"] : []), "-c", "features.plugins=false"];
  const result = await (deps.runHistoryProcess ?? runProcess)({ command: executable.path, args, env, cwd: record.cwd, timeoutMs: 20000 });
  const after = await inspectCodexSession(record, sessionId);
  const desired = action === "archive" ? "archived" : action === "restore" ? "saved" : "missing";
  if (result.exitCode !== 0 || after.state !== desired) fail("session_operation_unconfirmed");
  return after;
}
