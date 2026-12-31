import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";
import { listCodexHistory, listCodexSessions } from "./codex-history.mjs";
import { inspectClaudeHistorySession, listClaudeHistory, resolveClaudeConfigDirectory } from "./claude-history.mjs";
import { terminalSessionSources, manageTerminalSession } from "./terminals.mjs";
import { readSessionPreview } from "./session-preview.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEY = /^[0-9a-f]{64}$/;
const REQUEST = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code, status = 409) => { throw Object.assign(new Error(code), { code, status }); };
const keysOnly = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const text = value => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 240) : null;
const stopped = state => ["idle", "exited"].includes(state);
const missing = error => error.code === "ENOENT" ? null : Promise.reject(error);
const previewSources = new Map();
const samePath = (left, right) => !path.relative(left, right);
const sourceKey = (agentType, directory, id) => hash([agentType, process.platform === "win32" ? directory.toLowerCase() : directory, id.toLowerCase()]);
function historyOptions(deps) {
  const env = deps.baseEnv ?? process.env, userHome = env.USERPROFILE || os.homedir();
  return { userHome, codexHome: deps.codexHome ?? env.CODEX_HOME ?? path.join(userHome, ".codex"),
    claude: { homeDirectory: path.join(userHome, ".claude"), userHomeDirectory: userHome,
      ...(deps.ccsSettingsPath ? { ccsSettingsPath: deps.ccsSettingsPath } : {}) } };
}
const previewKey = (root, deps, key) => JSON.stringify([path.resolve(root), historyOptions(deps), key]);

async function sourceFingerprint(session, agentType) {
  const directory = session.sourceDirectory ?? path.dirname(session.file);
  const [folder, actual] = await Promise.all([lstat(directory), realpath(directory)]);
  if (!folder.isDirectory() || folder.isSymbolicLink() || !samePath(directory, actual)) fail("session_conflict");
  const files = [];
  for (const entry of (session.files ?? [{ file: session.file, version: session.version }]).slice().sort((a, b) => a.file.localeCompare(b.file))) {
    const relative = path.relative(directory, entry.file);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) fail("session_conflict");
    const [value, actualFile] = await Promise.all([lstat(entry.file), realpath(entry.file)]);
    const version = `${agentType === "claude" ? `${value.dev}:${value.ino}:` : ""}${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
    if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1 || !samePath(entry.file, actualFile) || version !== entry.version) fail("session_conflict");
    files.push([entry.file, value.dev, value.ino, value.birthtimeMs, version]);
  }
  return JSON.stringify([[actual, folder.dev, folder.ino, folder.birthtimeMs], files]);
}

async function rememberPreviewSource(root, deps, row) {
  const key = previewKey(root, deps, row.key);
  previewSources.delete(key);
  if (row.conflict) return null;
  try {
    const source = { agentType: row.agentType, session: row.session,
      windows: row.windows.map(({ project, id }) => ({ project, id })), fingerprint: await sourceFingerprint(row.session, row.agentType) };
    previewSources.set(key, source);
    if (previewSources.size > 256) previewSources.delete(previewSources.keys().next().value);
    return source;
  } catch { return null; } // A concurrent change must not turn a successful list into a failed list.
}

async function resolvePreviewSource(root, deps, source) {
  try {
    const { agentType, session: previous } = source;
    if (await sourceFingerprint(previous, agentType) !== source.fingerprint) fail("session_conflict");
    const directory = previous.sourceDirectory ?? path.dirname(previous.file), options = historyOptions(deps);
    let session;
    if (agentType === "claude") {
      const configured = await resolveClaudeConfigDirectory(options.claude);
      const shared = await realpath(path.join(configured, "projects")).catch(missing);
      if (!shared || !samePath(shared, path.dirname(directory))) fail("session_conflict");
      session = await inspectClaudeHistorySession(directory, previous.id);
    } else {
      const external = await realpath(options.codexHome).catch(missing);
      if (external && samePath(external, directory)) {
        session = (await listCodexHistory(options.codexHome, { includeTitles: false })).find(row => row.id === previous.id);
      } else for (const window of source.windows) {
        if (!PROJECT.test(window.project) || !UUID.test(window.id)) continue;
        const content = await readFile(path.join(root, ".runtime", "terminals", window.project, window.id + ".json"), "utf8").catch(missing);
        if (!content) continue;
        const record = JSON.parse(content);
        if (record.id !== window.id || record.project !== window.project || record.agentType !== "codex" || !path.isAbsolute(record.homeDirectory ?? "")) continue;
        const home = await realpath(record.homeDirectory).catch(missing);
        if (!home || !samePath(home, directory)) continue;
        session = (await listCodexSessions(record, { includeTitles: false })).find(row => row.id === previous.id);
        if (session) break;
      }
    }
    if (!session || session.state !== previous.state || session.version !== previous.version
      || sourceKey(agentType, session.sourceDirectory ?? path.dirname(session.file), session.id) !== sourceKey(agentType, directory, previous.id)
      || await sourceFingerprint(session, agentType) !== source.fingerprint) fail("session_conflict");
    return session;
  } catch { fail("session_conflict"); }
}

async function catalog(root, deps, client = "all") {
  const env = deps.baseEnv ?? process.env, userHome = env.USERPROFILE || os.homedir();
  const registered = await terminalSessionSources(root, deps, client === "all" ? null : client);
  const entries = [...registered.entries], sources = [...registered.sources];
  for (const agentType of ["codex", "claude"]) {
    if (client !== "all" && client !== agentType) continue;
    try {
      const result = agentType === "codex"
        ? { sessions: await listCodexHistory(deps.codexHome ?? env.CODEX_HOME ?? path.join(userHome, ".codex")) }
        : await listClaudeHistory({ homeDirectory: path.join(userHome, ".claude"), userHomeDirectory: userHome,
          ...(deps.ccsSettingsPath ? { ccsSettingsPath: deps.ccsSettingsPath } : {}) });
      entries.push(...result.sessions.map(session => ({ agentType, session })));
      sources.push({ id: `external:${agentType}`, client: agentType, available: true, incomplete: result.incomplete === true });
    } catch { sources.push({ id: `external:${agentType}`, client: agentType, available: false, code: "session_unavailable" }); }
  }
  const unique = new Map();
  let missingSource = false;
  for (const entry of entries) {
    const directory = await realpath(entry.session.sourceDirectory ?? path.dirname(entry.session.file)).catch(missing);
    if (!directory) { missingSource = true; continue; }
    const key = sourceKey(entry.agentType, directory, entry.session.id);
    let row = unique.get(key);
    if (!row) unique.set(key, row = { key, agentType: entry.agentType, session: entry.session, windows: [], conflict: false });
    if (row.session.version !== entry.session.version || row.session.state !== entry.session.state) row.conflict = true;
    if (entry.terminal && !row.windows.some(window => window.id === entry.terminal.id && window.project === entry.terminal.project)) row.windows.push(entry.terminal);
  }
  const rows = [...unique.values()];
  for (const row of rows) {
    row.windows.sort((a, b) => `${a.project}:${a.id}`.localeCompare(`${b.project}:${b.id}`));
    row.blockedReason = row.conflict ? "session_conflict" : !row.windows.length ? "external_session_unverified"
      : row.windows.some(window => !stopped(window.state)) ? "terminal_busy"
      : sources.some(source => !source.id.startsWith("external:") && source.client === row.agentType && !source.available) ? "catalog_incomplete" : null;
  }
  return { rows, sources, incomplete: missingSource || sources.some(source => !source.available || source.incomplete) };
}

function projectRow(row) {
  const { session, windows } = row;
  const owner = windows[0];
  return { key: row.key, sessionId: session.id, agentType: row.agentType, title: text(session.title) ?? text(owner?.title),
    titleSource: session.titleSource ?? null,
    cwd: text(session.cwd) ?? text(owner?.cwd), state: session.state === "archived" ? "archived" : "saved",
    bytes: session.bytes, updatedAt: session.updatedAt, version: session.version, current: windows.some(window => window.current),
    origin: windows.length ? "panel" : "external", windows, canManage: !row.blockedReason, blockedReason: row.blockedReason,
    target: owner ? { key: row.key, sessionId: session.id, version: session.version,
      project: owner.project, terminalId: owner.id, expectedRevision: owner.revision } : null };
}

export async function listConversations(root, input = {}, deps = {}) {
  const { query = "", client = "all", state = "all", origin = "all", project = null, terminalId = null, offset = 0, limit = 50 } = input;
  if (typeof query !== "string" || query.length > 200 || !["all", "claude", "codex"].includes(client)
    || !["all", "current", "saved", "archived"].includes(state) || !["all", "panel", "external"].includes(origin)
    || project !== null && !PROJECT.test(project) || terminalId !== null && !UUID.test(terminalId)
    || !Number.isSafeInteger(offset) || offset < 0
    || !Number.isInteger(limit) || limit < 1 || limit > 100) fail("invalid_session_catalog", 400);
  const { rows, sources, incomplete } = await catalog(root, deps, client);
  const needle = query.trim().toLowerCase();
  const filtered = rows.map(projectRow).filter(row => (client === "all" || row.agentType === client)
    && (origin === "all" || row.origin === origin) && (project === null || row.windows.some(window => window.project === project))
    && (terminalId === null || row.windows.some(window => window.id === terminalId))
    && (state === "all" || (state === "current" ? row.current && row.state !== "archived" : row.state === state))
    && (!needle || [row.title, row.sessionId, row.cwd, ...row.windows.flatMap(window => [window.title, window.project, window.cwd])]
      .some(value => typeof value === "string" && value.toLowerCase().includes(needle))))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key));
  const sessions = filtered.slice(offset, offset + limit), byKey = new Map(rows.map(row => [row.key, row]));
  // Keep only bounded source metadata for displayed rows, never transcript text.
  // It locates a preview; it does not authorize a history-management operation.
  await Promise.all(sessions.map(row => rememberPreviewSource(root, deps, byKey.get(row.key))));
  return { sessions, total: filtered.length, totalAvailable: rows.length, offset,
    nextOffset: offset + limit < filtered.length ? offset + limit : null, sources, incomplete };
}

export async function previewConversation(root, { key, version, before }, deps = {}) {
  if (!KEY.test(key ?? "") || typeof version !== "string" || !version || version.length > 200) fail("invalid_session_catalog", 400);
  let source = previewSources.get(previewKey(root, deps, key));
  if (!source) {
    const row = (await catalog(root, deps)).rows.find(row => row.key === key);
    if (!row) fail("session_unavailable", 404);
    if (row.conflict || row.session.version !== version) fail("session_conflict");
    source = await rememberPreviewSource(root, deps, row);
  }
  if (!source || source.session.version !== version) fail("session_conflict");
  const session = await resolvePreviewSource(root, deps, source);
  const preview = await (deps.readSessionPreview ?? readSessionPreview)(session, source.agentType, before);
  // Do not return content from a file replaced or changed while being read.
  await resolvePreviewSource(root, deps, source);
  return { key, sessionId: session.id, version, ...preview };
}

const receiptDirectory = root => path.resolve(root, ".runtime", "conversation-operations");
const receiptFile = (root, id) => {
  if (!REQUEST.test(id ?? "")) fail("invalid_session_catalog", 400);
  return path.join(receiptDirectory(root), id + ".json");
};
const publicReceipt = receipt => {
  const items = receipt.items.map(({ target, state, code }) => ({ key: target.key, sessionId: target.sessionId, state, code: code ?? null }));
  const done = items.filter(item => item.state === "completed").length;
  const uncertain = items.some(item => ["pending", "prepared", "uncertain"].includes(item.state));
  return { requestId: receipt.requestId, action: receipt.action, items, done, total: items.length,
    state: done === items.length ? "completed" : uncertain ? "unconfirmed" : done ? "partial" : "failed" };
};

export async function readConversationOperation(root, requestId) {
  const content = await readFile(receiptFile(root, requestId), "utf8").catch(missing);
  if (!content) fail("session_operation_not_found", 404);
  return publicReceipt(JSON.parse(content));
}

// A fixed batch is a sequence of existing single-session operations. Persist each
// exact invocation before sending it, so retries never choose new rows or versions.
export async function manageConversations(root, input, deps = {}) {
  if (!keysOnly(input, ["requestId", "action", "targets", "confirmation"]) || !REQUEST.test(input.requestId ?? "")
    || !["archive", "restore", "delete"].includes(input.action) || !Array.isArray(input.targets)
    || input.targets.length < 1 || input.targets.length > 50) fail("invalid_session_catalog", 400);
  if (input.action === "delete" && input.confirmation !== "DELETE_CONVERSATIONS") fail("delete_confirmation_required", 400);
  for (const target of input.targets) if (!keysOnly(target, ["key", "sessionId", "version", "project", "terminalId", "expectedRevision"])
    || !KEY.test(target.key ?? "") || !UUID.test(target.sessionId ?? "") || !UUID.test(target.terminalId ?? "")
    || !PROJECT.test(target.project ?? "") || typeof target.version !== "string" || !target.version || target.version.length > 200
    || !Number.isInteger(target.expectedRevision) || target.expectedRevision < 1) fail("invalid_session_catalog", 400);
  if (new Set(input.targets.map(target => target.key)).size !== input.targets.length) fail("invalid_session_catalog", 400);
  const fingerprint = hash({ action: input.action, targets: input.targets });
  await mkdir(receiptDirectory(root), { recursive: true });
  const release = await acquireDirectoryLock(path.join(receiptDirectory(root), ".lock"));
  try {
    const file = receiptFile(root, input.requestId);
    const previous = await readFile(file, "utf8").catch(missing);
    const receipt = previous ? JSON.parse(previous) : { requestId: input.requestId, action: input.action, fingerprint,
      revisions: {}, items: input.targets.map(target => ({ target, state: "pending" })) };
    if (receipt.fingerprint !== fingerprint) fail("request_conflict");
    const save = () => atomicWrite(file, JSON.stringify(receipt, null, 2) + "\n");
    await save();
    for (const [index, item] of receipt.items.entries()) {
      if (["completed", "failed"].includes(item.state)) continue;
      const target = item.target, windowKey = `${target.project}:${target.terminalId}`;
      try {
        if (!item.invocation) {
          const row = (await catalog(root, deps)).rows.find(row => row.key === target.key);
          if (!row || row.session.id !== target.sessionId) fail("session_unavailable");
          if (row.blockedReason) fail(row.blockedReason);
          if (row.session.version !== target.version) fail("session_conflict");
          const window = row.windows.find(window => window.id === target.terminalId && window.project === target.project);
          const revision = receipt.revisions[windowKey];
          if (!window || revision && revision.from !== target.expectedRevision
            || window.revision !== (revision?.to ?? target.expectedRevision)) fail("revision_conflict");
          item.invocation = { project: target.project, terminalId: target.terminalId, sessionId: target.sessionId,
            expectedSessionVersion: target.version, expectedRevision: window.revision, requestId: `${input.requestId}:${index}`,
            action: input.action, ...(input.action === "delete" ? { confirmSessionId: target.sessionId, removeEmptyWindow: true } : {}) };
          item.state = "prepared";
          await save();
        }
        const result = await (deps.manageSession ?? manageTerminalSession)(root, item.invocation, deps);
        item.state = "completed"; item.code = null;
        receipt.revisions[windowKey] = { from: target.expectedRevision, to: result.terminal.revision };
      } catch (error) {
        item.state = item.invocation && error.sessionOperationNotApplied !== true ? "uncertain" : "failed";
        item.code = /^[a-z][a-z0-9_]{0,79}$/.test(error.code ?? "") ? error.code : "session_operation_unconfirmed";
      }
      await save();
      if (item.state === "uncertain") break;
    }
    return publicReceipt(receipt);
  } finally { await release(); }
}
