import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rmdir, symlink, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";

export class ClaudeHistoryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ClaudeHistoryError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new ClaudeHistoryError(code, message); };
const absolute = (value) => typeof value === "string" && path.isAbsolute(value);
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
};
async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
async function existingEntries(directory, options, reader = readdir) {
  try { return await reader(directory, options); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function futureRealpath(file) {
  try { return await realpath(file); }
  catch (error) {
    if (error.code !== "ENOENT" || path.dirname(file) === file) throw error;
    return path.join(await futureRealpath(path.dirname(file)), path.basename(file));
  }
}

export async function resolveClaudeConfigDirectory({ userHomeDirectory = process.env.USERPROFILE || os.homedir(),
  ccsSettingsPath = path.join(userHomeDirectory, ".cc-switch", "settings.json") } = {}) {
  if (![userHomeDirectory, ccsSettingsPath].every(absolute)) {
    fail("invalid_history_path", "Claude history directories and the CC Switch settings path must be absolute.");
  }
  let settings = {};
  try {
    const text = await readFile(ccsSettingsPath, "utf8");
    try {
      settings = JSON.parse(text);
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
    } catch { fail("invalid_history_settings", "Cannot read the CC Switch directory setting."); }
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const override = settings.claudeConfigDir;
  if (override != null && typeof override !== "string") {
    fail("invalid_history_settings", "The CC Switch Claude directory setting must be a path.");
  }
  let configDirectory = override?.trim() || path.join(userHomeDirectory, ".claude");
  if (configDirectory === "~") configDirectory = userHomeDirectory;
  else if (/^~[/\\]/.test(configDirectory)) {
    configDirectory = path.join(userHomeDirectory, ...configDirectory.slice(2).split(/[/\\]+/));
  }
  if (!absolute(configDirectory)) {
    fail("invalid_history_path", "Use an absolute path or a home-relative path for the CC Switch Claude directory.");
  }
  return path.resolve(configDirectory);
}

async function resolvePaths({ homeDirectory, userHomeDirectory = process.env.USERPROFILE || os.homedir(),
  ccsSettingsPath = path.join(userHomeDirectory, ".cc-switch", "settings.json"), platform = process.platform } = {}) {
  if (![homeDirectory, userHomeDirectory, ccsSettingsPath].every(absolute)) {
    fail("invalid_history_path", "Claude history directories and the CC Switch settings path must be absolute.");
  }
  const configDirectory = await resolveClaudeConfigDirectory({ userHomeDirectory, ccsSettingsPath });
  const projectsDirectory = path.join(path.resolve(homeDirectory), "projects");
  const sharedProjectsDirectory = path.join(path.resolve(configDirectory), "projects");
  const [local, shared] = await Promise.all([futureRealpath(projectsDirectory), futureRealpath(sharedProjectsDirectory)]);
  if (path.relative(local, shared) && (inside(local, shared) || inside(shared, local))) {
    fail("history_path_conflict", "The independent and shared Claude history directories must not contain each other.");
  }
  return { homeDirectory: path.resolve(homeDirectory), projectsDirectory, sharedProjectsDirectory,
    backupDirectory: projectsDirectory + ".bridge-backup", platform, sameRoot: !path.relative(local, shared) };
}

async function currentState(paths) {
  const [local, backup] = await Promise.all([info(paths.projectsDirectory), info(paths.backupDirectory)]);
  if (local?.isSymbolicLink()) {
    let target;
    try { target = await realpath(paths.projectsDirectory); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const declared = path.resolve(path.dirname(paths.projectsDirectory), await readlink(paths.projectsDirectory));
      if (path.relative(path.toNamespacedPath(declared), path.toNamespacedPath(paths.sharedProjectsDirectory))) {
        fail("history_link_conflict", "This CLI already links to a different Claude history directory.");
      }
      if (await info(paths.sharedProjectsDirectory)) {
        fail("history_path_conflict", "The shared Claude history path is not a usable directory.");
      }
      // Recreate only the configured empty root. The existing link remains shared, so deleted sessions never migrate back from backup.
      await mkdir(paths.sharedProjectsDirectory, { recursive: true });
      target = await realpath(paths.projectsDirectory);
    }
    if (path.relative(target, await futureRealpath(paths.sharedProjectsDirectory))) {
      fail("history_link_conflict", "This CLI already links to a different Claude history directory.");
    }
    if (!(await info(target))?.isDirectory()) {
      fail("history_path_conflict", "The shared Claude history path is not a directory.");
    }
    return { local, backup, shared: true };
  }
  if (local && !local.isDirectory()) fail("history_path_conflict", "The CLI history path is not a directory.");
  if (backup && (!backup.isDirectory() || backup.isSymbolicLink())) {
    fail("history_backup_conflict", "The saved Claude history backup is not an independent directory.");
  }
  return { local, backup, shared: Boolean(local && paths.sameRoot) };
}

function result(paths, status, backup = false) {
  return { status, projectsDirectory: paths.projectsDirectory, sharedProjectsDirectory: paths.sharedProjectsDirectory,
    backupDirectory: backup ? paths.backupDirectory : null };
}
async function createSharedLink(paths, removeEmpty = false) {
  await mkdir(paths.sharedProjectsDirectory, { recursive: true });
  await mkdir(paths.homeDirectory, { recursive: true });
  if (removeEmpty) await rmdir(paths.projectsDirectory);
  await symlink(paths.sharedProjectsDirectory, paths.projectsDirectory, paths.platform === "win32" ? "junction" : "dir");
}

// Only projects is shared. This includes Claude's per-project automatic memory;
// settings, credentials, hooks, command history and Bridge identity stay in the CLI home.
export async function prepareClaudeHistory(options = {}) {
  const paths = await resolvePaths(options);
  const state = await currentState(paths);
  if (state.shared) return result(paths, "shared", Boolean(state.backup));
  if (state.backup || (state.local && (await readdir(paths.projectsDirectory)).length)) {
    fail("history_migration_required", "This CLI has independent history. Stop the CLI before migrating its saved conversations.");
  }
  if (paths.sameRoot) {
    await mkdir(paths.sharedProjectsDirectory, { recursive: true });
    return result(paths, "shared");
  }
  await createSharedLink(paths, Boolean(state.local));
  return result(paths, "linked");
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}
async function sameFile(left, right) {
  const [a, b] = await Promise.all([info(left), info(right)]);
  if (!a?.isFile() || a.isSymbolicLink() || !b?.isFile() || b.isSymbolicLink() || a.size !== b.size) return false;
  const [leftHash, rightHash] = await Promise.all([digest(left), digest(right)]);
  return leftHash === rightHash;
}
const conflict = () => fail("history_content_conflict", "Shared Claude history contains a different file or an unsupported link. Existing files were not overwritten.");

// Inspect every destination before any copy. Conversation files are compared as
// raw bytes; their JSON or message content is never parsed or reported.
async function migrationPlan(source, destination) {
  const directories = [];
  const files = [];
  async function walk(from, to) {
    const target = await info(to);
    if (target && (!target.isDirectory() || target.isSymbolicLink())) conflict();
    directories.push(to);
    for (const name of (await readdir(from)).sort()) {
      const sourcePath = path.join(from, name);
      const targetPath = path.join(to, name);
      const sourceInfo = await info(sourcePath);
      if (sourceInfo?.isDirectory() && !sourceInfo.isSymbolicLink()) await walk(sourcePath, targetPath);
      else if (sourceInfo?.isFile() && !sourceInfo.isSymbolicLink()) {
        const targetInfo = await info(targetPath);
        if (targetInfo && !(await sameFile(sourcePath, targetPath))) conflict();
        files.push({ sourcePath, targetPath, exists: Boolean(targetInfo) });
      } else conflict();
    }
  }
  // The configured projects root may itself be a junction, so use its actual
  // location. Nested links in either tree are not migration destinations.
  await walk(source, await futureRealpath(destination));
  return { directories, files };
}

async function publishCopy(source, destination) {
  const temporary = path.join(path.dirname(destination), ".bridge-history-" + randomUUID() + ".tmp");
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    // Publishing a complete file through a same-directory hard link is atomic
    // and cannot overwrite a destination created after preflight.
    try { await link(temporary, destination); }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!(await sameFile(source, destination))) conflict();
    }
  } finally {
    await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
  }
}

// The caller must stop all writers to this independent CLI home and serialize
// preparation/migration for that home. This helper never stops a process.
// A failed copy leaves the source intact; a failed final link leaves the backup.
// Repeating this call validates and finishes either state without overwriting files.
export async function migrateClaudeHistory(options = {}) {
  if (options.cliStopped !== true) fail("history_cli_not_stopped", "Stop the CLI before migrating its saved conversations.");
  const paths = await resolvePaths(options);
  const state = await currentState(paths);
  if (state.shared) return result(paths, "shared", Boolean(state.backup));
  if (state.local && state.backup) {
    fail("history_backup_conflict", "Independent history and a previous backup both exist. Resolve them before migrating.");
  }
  if (!state.local && !state.backup) return prepareClaudeHistory(options);
  const source = state.backup ? paths.backupDirectory : paths.projectsDirectory;
  const plan = await migrationPlan(source, paths.sharedProjectsDirectory);
  for (const directory of plan.directories) await mkdir(directory, { recursive: true });
  for (const file of plan.files) if (!file.exists) await publishCopy(file.sourcePath, file.targetPath);
  // Confirm all bytes are present before taking the original directory offline.
  await migrationPlan(source, paths.sharedProjectsDirectory);
  if (!state.backup) {
    if (await info(paths.backupDirectory)) fail("history_backup_conflict", "A Claude history backup already exists.");
    await rename(paths.projectsDirectory, paths.backupDirectory);
  }
  await createSharedLink(paths);
  return result(paths, "migrated", true);
}

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sessionMetadata = new Map();
const sessionMetadataReads = new Map();
const titleMarker = Buffer.from('-title"');
const fileVersion = (value) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`;
const readableTitle = (value) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160) || null : null;

async function scanSessionMetadata(file, sessionId, version, identityOnly = false) {
  let identity = null, cwd = null, customTitle = null, aiTitle = null;
  let index = 0;
  const inspectLine = (line) => {
    const identityLine = index++ < 10;
    // Both native title types share this suffix. Scan unrelated transcript
    // bytes only once; parsing still validates the full type and identity.
    if (identityLine || !identityOnly && line.includes(titleMarker)) {
      try {
        const entry = JSON.parse(line.toString("utf8"));
        if (index <= 10 && typeof entry.sessionId === "string") identity ??= entry.sessionId;
        if (index <= 10 && typeof entry.cwd === "string") cwd ??= entry.cwd;
        if (entry.type === "custom-title" && (!entry.sessionId || entry.sessionId === sessionId))
          customTitle = readableTitle(entry.customTitle) ?? customTitle;
        if (entry.type === "ai-title" && entry.sessionId === sessionId)
          aiTitle = readableTitle(entry.aiTitle) ?? aiTitle;
      } catch { /* A partially written native line is retried after the file changes. */ }
    }
  };
  let fragments = [], skipLf = false;
  scan: for await (const bytes of createReadStream(file)) {
    let start = skipLf && bytes[0] === 10 ? 1 : 0;
    skipLf = false;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const cr = bytes.subarray(start, lf < 0 ? bytes.length : lf).indexOf(13);
      const end = cr < 0 ? lf : start + cr;
      if (end < 0) { fragments.push(bytes.subarray(start)); break; }
      const part = bytes.subarray(start, end);
      inspectLine(fragments.length ? Buffer.concat([...fragments, part]) : part);
      fragments = [];
      if (identityOnly && (identity !== null || index >= 10)) break scan;
      start = end + 1;
      if (bytes[end] === 13) {
        if (bytes[start] === 10) start++;
        else if (start === bytes.length) skipLf = true;
      }
    }
  }
  if (fragments.length) inspectLine(Buffer.concat(fragments));
  return { version, sessionId, valid: identity === sessionId, title: customTitle ?? aiTitle,
    titleSource: customTitle ? "custom" : aiTitle ? "ai" : null,
    cwd: typeof cwd === "string" && cwd.length <= 4096 && !/[\x00-\x1f\x7f]/.test(cwd) ? cwd : null };
}

// Do not populate the complete metadata cache with a partial scan. Native
// control/history readers still obtain their original complete title metadata.
export const sessionIdentityFromFile = async (file, sessionId) => {
  const metadata = await scanSessionMetadata(file, sessionId, null, true);
  return { valid: metadata.valid };
};

export async function sessionMetadataFromFile(file, sessionId, version) {
  const cached = sessionMetadata.get(file);
  if (cached?.version === version && cached.sessionId === sessionId) return cached;
  const key = JSON.stringify([file, sessionId, version]);
  if (!sessionMetadataReads.has(key)) {
    const pending = scanSessionMetadata(file, sessionId, version).then(result => {
      // Retain only native identity/title metadata, never transcript bodies.
      sessionMetadata.set(file, result);
      return result;
    }).finally(() => sessionMetadataReads.delete(key));
    sessionMetadataReads.set(key, pending);
  }
  return sessionMetadataReads.get(key);
}

// The global catalog is read-only. It includes external and archived transcripts,
// but only a registered terminal may grant permission to change a conversation.
export async function listClaudeHistory(options) {
  const paths = await resolvePaths(options);
  const directory = await realpath(paths.sharedProjectsDirectory).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!directory) return { sessions: [], incomplete: false };
  const sessions = [];
  let incomplete = false;
  for (const entry of await existingEntries(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const sourceDirectory = path.join(directory, entry.name);
    for (const fileEntry of await existingEntries(sourceDirectory, { withFileTypes: true })) {
      const match = /^([0-9a-f-]{36})\.jsonl(\.bridge-archive)?$/i.exec(fileEntry.name);
      if (!match || !sessionIdPattern.test(match[1])) continue;
      const file = path.join(sourceDirectory, fileEntry.name), value = await info(file);
      if (!value) continue;
      if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1) { incomplete = true; continue; }
      const version = fileVersion(value);
      // External history tools can remove a file after discovery but before open.
      const metadata = await sessionMetadataFromFile(file, match[1], version)
        .catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
      if (!metadata) continue;
      if (!metadata.valid) { incomplete = true; continue; }
      sessions.push({ id: match[1], file, sourceDirectory, version, title: metadata.title, titleSource: metadata.titleSource, cwd: metadata.cwd,
        state: match[2] ? "archived" : "shared", bytes: value.size, updatedAt: value.mtime.toISOString() });
    }
  }
  return { sessions, incomplete };
}

// A catalog preview already knows the canonical project directory. Revalidate
// just that conversation; management still checks the whole shared store below.
export async function inspectClaudeHistorySession(directory, sessionId) {
  if (!absolute(directory) || !sessionIdPattern.test(sessionId ?? "")) fail("invalid_session", "Invalid native session identity.");
  const folder = await info(directory);
  if (!folder?.isDirectory() || folder.isSymbolicLink() || path.relative(path.resolve(directory), await realpath(directory)))
    fail("session_conflict", "The conversation source changed.");
  const matches = [];
  for (const archived of [false, true]) {
    const file = path.join(directory, sessionId + ".jsonl" + (archived ? ".bridge-archive" : "")), value = await info(file);
    if (!value) continue;
    if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1) fail("invalid_session", "The saved conversation is not an owned native file.");
    matches.push({ file, value, archived });
  }
  if (!matches.length) return null;
  if (matches.length !== 1) fail("session_conflict", "More than one saved file matches this conversation.");
  const { file, value, archived } = matches[0], version = fileVersion(value);
  const metadata = await sessionMetadataFromFile(file, sessionId, version);
  if (!metadata?.valid) fail("invalid_session", "The saved conversation does not match its native identity.");
  return { id: sessionId, file, sourceDirectory: directory, version, state: archived ? "archived" : "shared",
    title: metadata.title, titleSource: metadata.titleSource, cwd: metadata.cwd, bytes: value.size, updatedAt: value.mtime.toISOString() };
}

// Read the shared native store directly. Discovery never migrates history, creates
// directories, or restores the old migration backup after a deletion in CC Switch.
export async function inspectClaudeSession(options = {}, { readDirectory, readMetadata = sessionMetadataFromFile } = {}) {
  if (!options.sessionId) return { state: "not_started", title: null, version: null };
  if (!sessionIdPattern.test(options.sessionId)) fail("invalid_session", "Invalid native session identity.");
  const paths = await resolvePaths(options);
  const [local, shared] = await Promise.all([paths.projectsDirectory, paths.sharedProjectsDirectory]
    .map((file) => realpath(file).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error))));
  if (!local || !shared) {
    const [entry, backup] = await Promise.all([info(paths.projectsDirectory), info(paths.backupDirectory)]);
    // A stopped private home or interrupted migration can still resume its exact
    // session. Only an already-shared missing file means deletion in shared history.
    const privateHistory = (!entry && backup?.isDirectory()) || (entry && !entry.isSymbolicLink());
    return { state: privateHistory ? "unshared" : "missing", title: null, version: null };
  }
  if (path.relative(local, shared)) return { state: "unshared", title: null, version: null };
  const matches = [];
  for (const entry of await existingEntries(shared, { withFileTypes: true }, readDirectory)) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const names = readDirectory ? await existingEntries(path.join(shared, entry.name), undefined, readDirectory) : null;
    for (const archived of [false, true]) {
      const name = options.sessionId + ".jsonl" + (archived ? ".bridge-archive" : "");
      if (names && !names.some(value => process.platform === "win32" ? value.toLowerCase() === name.toLowerCase() : value === name)) continue;
      const file = path.join(shared, entry.name, name);
      const value = await info(file);
      if (!value) continue;
      if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1) fail("invalid_session", "The saved conversation is not an owned native file.");
      matches.push({ file, archived, version: fileVersion(value) });
    }
  }
  if (!matches.length) return { state: "missing", title: null, version: null };
  if (matches.length !== 1) fail("session_conflict", "More than one saved file matches this conversation. Resolve the duplicate before managing it.");
  const match = matches[0];
  const metadata = await readMetadata(match.file, options.sessionId, match.version)
    .catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!metadata) return { state: "missing", title: null, version: null };
  if (!metadata.valid) fail("invalid_session", "The saved conversation does not match its native identity.");
  const value = await info(match.file);
  if (!value) return { state: "missing", title: null, version: null };
  if (readMetadata !== sessionMetadataFromFile && (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1 || fileVersion(value) !== match.version))
    fail("session_conflict", "The conversation changed while reading its display metadata.");
  return { ...match, state: match.archived ? "archived" : "shared", title: metadata.title, titleSource: metadata.titleSource,
    bytes: value.size, updatedAt: value.mtime.toISOString() };
}

async function sessionIndexCleanup(directory, sessionId) {
  const file = path.join(directory, "sessions-index.json"), value = await info(file);
  if (!value) return null;
  if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1
    || path.relative(path.resolve(file), await realpath(file))) fail("invalid_session", "Linked history cannot be changed.");
  let index;
  try { index = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    fail("invalid_session", "Cannot read the conversation index.");
  }
  if (!index || !Array.isArray(index.entries)) fail("invalid_session", "Unsupported conversation index.");
  const entries = index.entries.filter(entry => typeof entry?.sessionId !== "string" || entry.sessionId.toLowerCase() !== sessionId.toLowerCase());
  return entries.length === index.entries.length ? null : { file, version: fileVersion(value), mode: value.mode & 0o777,
    content: JSON.stringify({ ...index, entries }, null, 2) + "\n" };
}

// Remove only the selected transcript, index entries and UUID-named auxiliary directory.
// Walk and validate first; never recursively remove a user-supplied directory.
export async function deleteClaudeSession(options) {
  if (options.cliStopped !== true) fail("history_cli_not_stopped", "Close the CLI first.");
  const session = await inspectClaudeSession(options);
  if (!["shared", "archived"].includes(session.state)) fail("session_unavailable", "Conversation unavailable.");
  const release = await acquireDirectoryLock(path.join(path.dirname(session.file), `.${options.sessionId}.bridge-lock`));
  let releaseIndex;
  try {
    // Different conversations share this index. Their deletions must not overwrite
    // each other's filtered entries, including when called through separate homes.
    releaseIndex = await acquireDirectoryLock(path.join(path.dirname(session.file), ".bridge-index.lock"));
    const current = await inspectClaudeSession(options);
    if (current.version !== options.expectedVersion || current.file !== session.file) fail("session_conflict", "Conversation changed.");
    const files = [], folders = [];
    async function collect(file) {
      const value = await info(file);
      if (!value) return;
      if (value.isSymbolicLink() || path.relative(path.resolve(file), await realpath(file)) || value.isFile() && value.nlink !== 1)
        fail("invalid_session", "Linked history cannot be deleted.");
      if (value.isDirectory()) {
        for (const entry of await readdir(file)) await collect(path.join(file, entry));
        folders.push(file);
      } else if (value.isFile()) files.push(file);
      else fail("invalid_session", "Unsupported history file.");
    }
    await collect(path.join(path.dirname(session.file), options.sessionId));
    const paths = await resolvePaths(options);
    const backup = path.join(paths.backupDirectory, path.basename(path.dirname(session.file)));
    for (const suffix of [".jsonl", ".jsonl.bridge-archive"]) {
      const file = path.join(backup, options.sessionId + suffix), value = await info(file);
      if (value) {
        if (!(await sessionMetadataFromFile(file, options.sessionId, fileVersion(value))).valid) fail("invalid_session", "Backup identity mismatch.");
        await collect(file);
      }
    }
    await collect(path.join(backup, options.sessionId));
    const indexes = (await Promise.all([path.dirname(session.file), backup].map(directory => sessionIndexCleanup(directory, options.sessionId)))).filter(Boolean);
    for (const index of indexes) {
      const value = await info(index.file);
      if (!value || fileVersion(value) !== index.version) fail("session_conflict", "Conversation index changed.");
    }
    // Keep the transcript available on a failed index write so a retry can finish
    // this exact deletion; preserve every unrelated entry and top-level field.
    for (const index of indexes) await atomicWrite(index.file, index.content, { mode: index.mode });
    // Delete auxiliary files first, leaving the main transcript discoverable if
    // an OS error interrupts cleanup. A retry can finish the same selected ID.
    for (const file of files) await unlink(file);
    for (const folder of folders) await rmdir(folder);
    await unlink(session.file);
    sessionMetadata.delete(session.file);
    return { state: "missing", title: null, version: null };
  } finally {
    try { if (releaseIndex) await releaseIndex(); } finally { await release(); }
  }
}

export async function manageClaudeSession(options = {}) {
  if (options.cliStopped !== true) fail("history_cli_not_stopped", "Close the CLI before managing its saved conversation.");
  if (!["rename", "archive", "restore"].includes(options.action)) fail("invalid_session", "Invalid conversation action.");
  const before = await inspectClaudeSession(options);
  if (!["shared", "archived"].includes(before.state)) fail("session_unavailable", "This conversation is not available in the shared CC Switch history.");
  const release = await acquireDirectoryLock(path.join(path.dirname(before.file), `.${options.sessionId}.bridge-lock`));
  try {
    const session = await inspectClaudeSession(options);
    if (session.file !== before.file || session.version !== options.expectedVersion) {
      fail("session_conflict", "The conversation changed. Refresh before trying again.");
    }
    if (options.action === "rename") {
      if (session.state !== "shared") fail("session_unavailable", "Restore this conversation before renaming it.");
      const title = readableTitle(options.title);
      if (!title || title !== options.title || options.title.length > 160) fail("invalid_session", "Use a short, single-line conversation name.");
      // O_APPEND without O_CREAT cannot recreate a conversation removed in CCS.
      const handle = await open(session.file, constants.O_APPEND | constants.O_RDWR);
      try {
        const value = await handle.stat();
        if (fileVersion(value) !== options.expectedVersion) fail("session_conflict", "The conversation changed. Refresh before trying again.");
        const last = Buffer.alloc(1);
        if (value.size) await handle.read(last, 0, 1, value.size - 1);
        await handle.write((value.size && last[0] !== 10 ? "\n" : "") + JSON.stringify({ type: "custom-title", customTitle: title, sessionId: options.sessionId }) + "\n");
        await handle.sync();
      } finally { await handle.close(); }
    } else {
      const archive = options.action === "archive";
      if (archive !== (session.state === "shared")) fail("session_conflict", "The conversation changed. Refresh before trying again.");
      const destination = archive ? session.file + ".bridge-archive" : session.file.slice(0, -".bridge-archive".length);
      // A same-directory hard link publishes without overwriting another native
      // file. Sidecars and project memory stay intact; archive is reversible.
      await link(session.file, destination);
      await unlink(session.file);
    }
    return inspectClaudeSession(options);
  } finally { await release(); }
}
