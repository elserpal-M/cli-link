import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { atomicWrite } from "./atomic-file.mjs";
import { KEY, UUID } from "./conversation-operation-schema.mjs";
import { projectName } from "./project-shared-transform.mjs";

const migrations = ".runtime/project-migrations";
const projectParents = new Set([".", ".runtime/terminals", ".runtime/scheduled-sends", ".runtime/desktop-wake",
  ".runtime/desktop-creations", ".runtime/antigravity-app", ".runtime/antigravity-app/creations",
  ".runtime/image-assets", ".runtime/native-delegations", ".runtime/native-settlements", ".runtime/channel-diagnostics/cli"]);
const sharedFile = /^\.runtime\/(?:panel-state\.json|(?:conversation-operations|desktop-wake\/\.targets)\/[a-zA-Z0-9._-]+\.json)$/;
const nativeIndex = name => path.posix.dirname(name) === ".runtime/antigravity-app/creations/.native"
  && name.endsWith(".json") && UUID.test(path.posix.basename(name, ".json"));
const fail = code => { throw Object.assign(new Error(code), { code }); };
const invalid = () => fail("invalid_project_rename_plan");
const unsafe = () => fail("unsafe_project_path");
const changed = () => fail("project_rename_source_changed");
const mismatch = () => fail("project_backup_mismatch");
const fold = value => value.toLowerCase();
const json = value => JSON.stringify(value) + "\n";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const compare = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const fileInfo = (name, bytes) => ({ path: name, size: bytes.length, sha256: digest(bytes) });
const component = name => name && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(name)
  && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name);

export function checkProjectRename({ fromProject, toProject } = {}) {
  if (!projectName(fromProject) || !projectName(toProject) || fold(fromProject) === fold(toProject))
    fail("invalid_project_rename");
}

// Include the root's ancestors: checking only the leaf would still follow an
// intermediate junction. Never accept an alternate stream or a hard-linked file.
export async function inspectRenamePath(root, relative = "") {
  if (typeof root !== "string" || !path.isAbsolute(root) || typeof relative !== "string"
    || relative && !relative.split("/").every(component)) unsafe();
  const absolute = path.resolve(root, relative), anchor = path.parse(absolute).root;
  let current = anchor, info;
  for (const part of path.relative(anchor, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { info = await lstat(current); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (!info.isDirectory() && (current !== absolute || !info.isFile() || info.nlink !== 1)) unsafe();
  }
  if (!info) unsafe();
  return info;
}

async function directory(root, name = "") {
  if (!(await inspectRenamePath(root, name))?.isDirectory()) unsafe();
  return path.join(root, name);
}

async function file(root, name) {
  if (!(await inspectRenamePath(root, name))?.isFile()) unsafe();
  return path.join(root, name);
}

function movesFor(plan) {
  checkProjectRename(plan);
  const { fromProject, toProject, directories, blockers = [] } = plan;
  if (!Array.isArray(blockers) || blockers.length || !Array.isArray(directories) || !directories.length) invalid();
  const seen = new Set();
  return directories.map(row => {
    if (typeof row?.from !== "string" || typeof row.to !== "string") invalid();
    const { from, to } = row;
    const parent = path.posix.dirname(from);
    if (!projectParents.has(parent) || from !== path.posix.join(parent, fromProject)
      || to !== path.posix.join(parent, toProject) || seen.has(from)) invalid();
    seen.add(from);
    return { from, to };
  });
}

// Take an owned copy before the first await. Every rewrite pins the exact input
// bytes, including whitespace; names refer to the pre-rename tree.
function normalize(plan) {
  const directories = movesFor(plan), shared = [], seen = new Set();
  if (plan.rewrites !== undefined && !Array.isArray(plan.rewrites)) invalid();
  const rewrites = (plan.rewrites ?? []).map(row => {
    if (!row) invalid();
    const { path: name, sha256, content } = row;
    if (typeof name !== "string" || !name.split("/").every(component) || seen.has(fold(name))
      || typeof sha256 !== "string" || !KEY.test(sha256) || !(typeof content === "string" || Buffer.isBuffer(content))) invalid();
    seen.add(fold(name));
    if (!directories.some(({ from }) => name.startsWith(from + "/"))) {
      if (!sharedFile.test(name) && !nativeIndex(name)) invalid();
      shared.push(name);
    }
    return { path: name, sha256, content: Buffer.from(content) };
  });
  return { fromProject: plan.fromProject, toProject: plan.toProject, directories, shared, rewrites };
}

async function checkMove(root, { from, to }) {
  const parent = path.posix.dirname(from);
  const names = await readdir(await directory(root, parent === "." ? "" : parent));
  const matches = key => names.filter(name => fold(name) === fold(path.posix.basename(key)));
  if (matches(to).length || await inspectRenamePath(root, to)) fail("target_project_exists");
  if (matches(from).length !== 1 || !names.includes(path.posix.basename(from))) changed();
  await directory(root, from);
}

async function describe(absolute, name) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(absolute)) { hash.update(chunk); size += chunk.length; }
  return { path: name, size, sha256: hash.digest("hex") };
}

// Inventory includes empty directories and every file, not just JSON rewrites.
async function inventory(root, paths, shared = []) {
  const folders = new Set(), files = [];
  async function walk(name, folder) {
    if (name) folders.add(name);
    const entries = await readdir(folder);
    if (new Set(entries.map(fold)).size !== entries.length) unsafe();
    // Each parent has already been checked in this traversal. Recheck from the
    // root for every new traversal or independent read, never across hooks.
    for (const entry of entries) {
      if (!component(entry)) unsafe();
      const child = name ? name + "/" + entry : entry, absolute = path.join(folder, entry);
      const info = await lstat(absolute);
      if (info.isDirectory()) await walk(child, absolute);
      else if (info.isFile() && info.nlink === 1) files.push(await describe(absolute, child));
      else unsafe();
    }
  }
  for (const name of paths) await walk(name, await directory(root, name));
  for (const name of shared) files.push(await describe(await file(root, name), name));
  // Include the implicit parents needed in a stand-alone snapshot too.
  for (const name of [...folders, ...shared]) {
    for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) folders.add(parent);
  }
  return { folders: [...folders].sort(), files: files.sort(compare) };
}

// Whole-tree hashing is opt-in for isolated fixtures. Normal snapshots remain
// scoped to the moved directories and explicitly pinned shared records.
export const snapshotProjectRenameTree = root => inventory(root, [""]);

const original = (root, plan) => inventory(root, plan.directories.map(row => row.from), plan.shared);
const snapshot = manifest => ({ folders: manifest.folders, files: manifest.files });

export async function verifyProjectRenameBackup(backupPath, expected) {
  const manifest = JSON.parse(await readFile(await file(backupPath, "manifest.json"), "utf8"));
  if (manifest?.schemaVersion !== 1 || typeof manifest.id !== "string" || !UUID.test(manifest.id)
    || expected && !isDeepStrictEqual(manifest, expected)) mismatch();
  let moves;
  try { moves = movesFor(manifest); } catch { mismatch(); }
  if (!isDeepStrictEqual(moves, manifest.directories)) mismatch();
  // Never resolve paths from an untrusted manifest. Re-enumerate the entire copy.
  const actual = await inventory(await directory(backupPath, "files"), [""]);
  if (!isDeepStrictEqual(actual, snapshot(manifest))) mismatch();
  return manifest;
}

async function prepare(root, plan, backupRoot, { applying = false } = {}) {
  await directory(root);
  await directory(backupRoot);
  const nested = (a, b) => a === b || a.startsWith(b + path.sep);
  const a = fold(await realpath(root)), b = fold(await realpath(backupRoot));
  if (nested(a, b) || nested(b, a)) unsafe();
  for (const move of plan.directories) await checkMove(root, move);
  const before = await original(root, plan);
  if (applying) await checkTerminalSet(root, plan, before);
  const hashes = new Map(before.files.map(row => [row.path, row.sha256]));
  for (const row of plan.rewrites) if (hashes.get(row.path) !== row.sha256) changed();
  const id = randomUUID(), manifest = { schemaVersion: 1, id, fromProject: plan.fromProject,
    toProject: plan.toProject, directories: plan.directories, ...before };
  const staging = await mkdtemp(path.join(backupRoot, ".preparing-"));
  const store = path.join(staging, "files"), backupPath = path.join(backupRoot, id);
  await mkdir(store, { mode: 0o700 });
  for (const name of before.folders) await mkdir(path.join(store, name), { mode: 0o700 });
  for (const { path: name } of before.files)
    await copyFile(await file(root, name), path.join(store, name), constants.COPYFILE_EXCL);
  await writeFile(path.join(staging, "manifest.json"), json(manifest), { flag: "wx", mode: 0o600 });
  await verifyProjectRenameBackup(staging, manifest);
  if (!isDeepStrictEqual(await original(root, plan), before)) changed();
  // An unfinished staging directory is never published as a usable backup.
  await rename(staging, backupPath);
  return { backupPath, manifest };
}

// backupRoot must be a separate, existing directory outside the offline data root.
export async function createProjectRenameBackup(dataRoot, plan, { backupRoot } = {}) {
  return prepare(dataRoot, normalize(plan), backupRoot);
}

// A previously unseen terminal or lock must not ride along with a stale plan.
// Unchanged non-receipt files in other stores are covered by the full snapshot.
async function checkTerminalSet(root, plan, before) {
  const parent = ".runtime/terminals", prefix = parent + "/" + plan.fromProject + "/";
  if (!plan.directories.some(move => move.from + "/" === prefix)) return;
  const names = await readdir(await directory(root, parent));
  if (names.some(name => /^\.session-lifecycle\.lock(?:\.release-|$)/i.test(name))) fail("project_write_lock_present");
  const pinned = new Set(plan.rewrites.map(row => row.path));
  if (before.folders.some(name => name.startsWith(prefix)) || before.files.some(row => row.path.startsWith(prefix)
    && !pinned.has(row.path) && !(row.path === prefix + ".cli-link-recovery.sqlite" && row.size === 0))) changed();
}

const migrationName = ({ fromProject, toProject, id }) => `${fromProject}-to-${toProject}-${id}`;
const tombstone = receipt => json({ schemaVersion: 1, movedTo: receipt.toProject, migration: migrationName(receipt) });

async function checkTombstone(root, name, receipt) {
  const info = await inspectRenamePath(root, name);
  if (!info?.isFile() || await readFile(path.join(root, name), "utf8") !== tombstone(receipt))
    fail("old_project_recreated");
}

async function readJournal(dataRoot, migration) {
  if (typeof migration !== "string" || migration.includes("/") || !component(migration)) unsafe();
  const name = `${migrations}/${migration}/receipt.json`;
  const receipt = JSON.parse(await readFile(await file(dataRoot, name), "utf8"));
  if (receipt?.schemaVersion !== 1 || typeof receipt.id !== "string" || !UUID.test(receipt.id)
    || migrationName(receipt) !== migration || !["migrating", "completed"].includes(receipt.status)) invalid();
  return { receipt, moves: movesFor(receipt) };
}

// A previous destination can itself have moved again. Recognizing a historic
// guard requires its exact bytes and matching completed journal, not a live
// directory at that previous destination. Current transaction checks below
// still require every destination to exist.
export async function isCompletedProjectGuard(dataRoot, name) {
  try {
    const info = await inspectRenamePath(dataRoot, name);
    if (!info?.isFile() || info.size > 1024) return false;
    const text = await readFile(path.join(dataRoot, name), "utf8");
    const { receipt, moves } = await readJournal(dataRoot, JSON.parse(text).migration);
    return receipt.status === "completed" && moves.some(move => move.from === name) && text === tombstone(receipt);
  } catch { return false; }
}

// The existing preflight recognizes this journal. A regular file in each old
// directory slot also makes an unaware writer's mkdir fail, even after commit.
export async function readProjectRenameSentinel(dataRoot, migration) {
  const { receipt, moves } = await readJournal(dataRoot, migration);
  if (!moves.some(move => move.from === receipt.fromProject)) await checkTombstone(dataRoot, receipt.fromProject, receipt);
  for (const { from, to } of moves) {
    if (receipt.status === "completed" || await inspectRenamePath(dataRoot, to)) {
      await checkTombstone(dataRoot, from, receipt);
      await directory(dataRoot, to);
    } else await directory(dataRoot, from);
  }
  return receipt;
}

function destination(plan, name) {
  for (const { from, to } of plan.directories)
    if (name === from || name.startsWith(from + "/")) return to + name.slice(from.length);
  return name;
}

function migrated(plan, before) {
  const changes = new Map(plan.rewrites.map(row => [row.path, row.content]));
  const files = before.files.map(row => {
    const name = destination(plan, row.path);
    return changes.has(row.path) ? fileInfo(name, changes.get(row.path)) : { ...row, path: name };
  });
  return { folders: before.folders.map(name => destination(plan, name)).sort(), files: files.sort(compare) };
}

function committedTree(plan, before, receipt) {
  const { folders, files } = migrated(plan, before);
  const journal = migrations + "/" + migrationName(receipt);
  const guards = new Set([plan.fromProject, ...plan.directories.map(move => move.from)]);
  for (const name of guards) files.push(fileInfo(name, Buffer.from(tombstone(receipt))));
  files.push(fileInfo(journal + "/receipt.json", Buffer.from(json(receipt))));
  return { folders: [...new Set([...folders, ".runtime", migrations, journal])].sort(), files: files.sort(compare) };
}

// Offline transaction: callers must quiesce writers. Every externally visible
// step has an inverse before the test hook runs. Never delete a tree, overwrite
// a foreign edit, or call rollback successful without re-hashing the whole set.
export async function applyProjectRename(dataRoot, input, { backupRoot, afterStep, fullSnapshot, verifyCompleted } = {}) {
  const plan = normalize(input);
  const guardRoot = !plan.directories.some(move => move.from === plan.fromProject);
  if (guardRoot) {
    // Terminal-only projects also need to reserve the workflow directory slot.
    const names = (await readdir(await directory(dataRoot))).map(fold);
    if (names.includes(fold(plan.fromProject))) fail("incomplete_project_rename_plan");
    if (names.includes(fold(plan.toProject))) fail("target_project_exists");
  }
  const { manifest, backupPath } = await prepare(dataRoot, plan, backupRoot, { applying: true });
  const { id, fromProject, toProject, directories } = manifest;
  const receipt = { schemaVersion: 1, id, fromProject, toProject, directories, status: "migrating" };
  const migration = migrationName(receipt), journal = `${migrations}/${migration}`, marker = `${journal}/receipt.json`;
  const created = [], undo = [], at = name => path.join(dataRoot, name);
  let steps = 0, recorded = false;
  const step = async (kind, name) => {
    steps++;
    await afterStep?.({ step: steps, kind, path: name, migration, backupPath });
  };
  const guard = async name => {
    await writeFile(at(name), tombstone(receipt), { flag: "wx", mode: 0o600 });
    undo.push(async () => { await checkTombstone(dataRoot, name, receipt); await unlink(at(name)); });
  };
  const checkMarker = async () => {
    if (await readFile(await file(dataRoot, marker), "utf8") !== json(receipt)) changed();
  };
  try {
    if (fullSnapshot) {
      await step("backup", "");
      if (!isDeepStrictEqual(await snapshotProjectRenameTree(dataRoot), fullSnapshot)) changed();
    }
    for (const name of [".runtime", migrations, journal]) {
      if (name !== journal && await inspectRenamePath(dataRoot, name)) { await directory(dataRoot, name); continue; }
      await mkdir(at(name), { mode: 0o700 });
      created.push(name);
    }
    await writeFile(at(marker), json(receipt), { flag: "wx", mode: 0o600 });
    recorded = true;
    if (guardRoot) await guard(fromProject);
    await step("migrating", marker);
    await checkTerminalSet(dataRoot, plan, manifest);
    if (!isDeepStrictEqual(await original(dataRoot, plan), snapshot(manifest))) changed();
    for (const move of directories) {
      const { from, to } = move;
      await checkMove(dataRoot, move);
      await rename(at(from), at(to));
      undo.push(async () => {
        await directory(dataRoot, to);
        if (await inspectRenamePath(dataRoot, from)) fail("old_project_recreated");
        await rename(at(to), at(from));
      });
      await guard(from);
      await step("move", from);
    }
    for (const row of plan.rewrites) {
      const name = destination(plan, row.path);
      const current = await describe(await file(dataRoot, name), name);
      if (current.sha256 !== row.sha256) changed();
      await atomicWrite(at(name), row.content, { mode: 0o600 });
      undo.push(async () => {
        const bytes = await readFile(await file(backupPath, "files/" + row.path));
        if (digest(bytes) !== row.sha256) mismatch();
        const current = await describe(await file(dataRoot, name), name);
        if (current.sha256 !== digest(row.content)) changed();
        await atomicWrite(at(name), bytes, { mode: 0o600 });
      });
      await step("rewrite", row.path);
    }
    const actual = await inventory(dataRoot, directories.map(row => row.to), plan.shared);
    if (!isDeepStrictEqual(actual, migrated(plan, manifest))) changed();
    await verifyProjectRenameBackup(backupPath, manifest);
    await checkMarker();
    await readProjectRenameSentinel(dataRoot, migration);
    await atomicWrite(at(marker), json({ ...receipt, status: "completed" }), { mode: 0o600 });
    // Keep the inverse operations live through final verification, including
    // the completed journal itself. A failed postflight is not a commit.
    receipt.status = "completed";
    if (fullSnapshot) {
      await step("verify", marker);
      await verifyProjectRenameBackup(backupPath, manifest);
      await readProjectRenameSentinel(dataRoot, migration);
      if (!isDeepStrictEqual(await snapshotProjectRenameTree(dataRoot), committedTree(plan, fullSnapshot, receipt)))
        fail("project_rename_verification_failed");
    }
    await verifyCompleted?.();
    return { status: "completed", migration, backupPath, manifest, steps };
  } catch (cause) {
    try {
      for (const revert of undo.reverse()) await revert();
      for (const move of directories) await checkMove(dataRoot, move);
      if (!isDeepStrictEqual(await original(dataRoot, plan), snapshot(manifest))) mismatch();
      if (recorded) { await checkMarker(); await unlink(at(marker)); }
      for (const name of created.reverse()) await rmdir(await directory(dataRoot, name));
      if (fullSnapshot && !isDeepStrictEqual(await snapshotProjectRenameTree(dataRoot), fullSnapshot)) mismatch();
    } catch (rollback) {
      throw Object.assign(new AggregateError([cause, rollback], "project_rollback_failed"),
        { code: "project_rollback_failed", rolledBack: false, migration, backupPath, steps });
    }
    const code = cause?.code ?? "project_rename_failed";
    throw Object.assign(new Error(code, { cause }), { code, rolledBack: true, backupPath, steps });
  }
}
