import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rename } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { fail, fileHash, hash, inside, readJson, removeOwned } from "./portable-package.mjs";
import { writeJson } from "./portable-state.mjs";

const prefix = "app/extensions/superassistant/";
const conflict = () => fail("gemini_folder_changed");
const fingerprint = entries => hash(JSON.stringify(entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

async function directory(folder) {
  if (!(await info(folder))?.isDirectory()) throw conflict();
}

// Include empty directories. An extra file, local edit or junction must never
// be silently moved aside as part of an update or discarded with an old copy.
async function folderDigest(folder) {
  await directory(folder);
  const entries = [];
  async function visit(dir) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      const name = path.relative(folder, file).split(path.sep).join("/");
      if (item.isDirectory()) {
        entries.push([name]);
        await visit(file);
      } else if (item.isFile()) entries.push([name, await fileHash(file)]);
      else throw conflict();
    }
  }
  await visit(folder);
  return fingerprint(entries);
}

async function verify(folder, expected) {
  if (!expected) {
    if (await info(folder)) throw conflict();
  } else if (await folderDigest(folder) !== expected) throw conflict();
}

const validDigest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validBefore = (current, previous) => (current === null && previous === null) ||
  (validDigest(current) && (previous === null || validDigest(previous) && previous !== current));

// Only these directory moves are allowed. The journal contains digests, never paths.
function switchPlan({ current, previous, next }) {
  if (!validBefore(current, previous) || (next === null ? !previous : !validDigest(next) || next === current))
    throw conflict();
  const moves = [];
  if (next) {
    if (previous) moves.push(["backup", "retired"]);
    if (current) moves.push(["folder", "backup"]);
    moves.push(["next", "folder"]);
  } else {
    moves.push(["folder", "retired"], ["backup", "folder"]);
  }
  return { moves, after: { current: next ?? previous, previous: next ? current : null } };
}

function bundleFiles(release) {
  const entries = [], dirs = new Set();
  for (const { path: file, sha256 } of release.manifest.files) {
    if (!file.startsWith(prefix)) continue;
    const name = file.slice(prefix.length);
    entries.push([name, sha256]);
    for (let parent = path.posix.dirname(name); parent !== "."; parent = path.posix.dirname(parent)) dirs.add(parent);
  }
  return { entries, digest: fingerprint([...entries, ...Array.from(dirs, name => [name])]) };
}

// Only the host supplies the verified release and installation root. The panel
// selects an action, never a source, destination, executable or browser profile.
export function createGeminiExtension(installRoot, release) {
  if (!release.manifest.files.some(file => file.path === prefix + "manifest.json")) return null;
  const folder = inside(installRoot, "CLI-Link-Gemini");
  const state = inside(installRoot, "state");
  const receipt = inside(state, "gemini-extension.json");
  const backup = inside(state, "gemini-previous");
  const { entries, digest } = bundleFiles(release);

  const pending = inside(state, "gemini-switch");
  const slots = { folder, backup, next: inside(pending, "next"), retired: inside(pending, "retired") };

  async function readReceipt() {
    const saved = await info(receipt);
    if (!saved) return { current: null, previous: null };
    if (!saved.isFile()) throw conflict();
    const record = await readJson(receipt);
    if (!record?.current || !validBefore(record.current, record.previous)) throw conflict();
    return record;
  }

  async function stage(plan) {
    const temp = await mkdtemp(path.join(state, "gemini-stage-"));
    try {
      if (plan.next) await copyBundle(inside(temp, "next"));
      await writeJson(inside(temp, "plan.json"), plan);
      // Publish all recovery information before the first live folder moves.
      await rename(temp, pending);
    } catch (error) {
      await removeOwned(state, temp);
      throw error;
    }
  }

  async function copyBundle(temp) {
    let source = installRoot;
    for (const part of ["releases", release.pointer.releaseId, "app", "extensions", "superassistant"]) {
      source = inside(source, part);
      await directory(source);
    }
    for (const [name] of entries) {
      const from = inside(source, name), to = inside(temp, name);
      let parent = path.dirname(from);
      while (parent !== source) { await directory(parent); parent = path.dirname(parent); }
      if (!(await lstat(from)).isFile()) throw conflict();
      await mkdir(path.dirname(to), { recursive: true });
      await copyFile(from, to);
    }
    await verify(temp, digest);
  }

  async function move(from, to) {
    if (await info(slots[to])) throw conflict();
    await rename(slots[from], slots[to]);
  }

  // The atomic receipt is the commit point. Match a complete, known layout
  // before touching anything, including when a previous recovery itself exited.
  async function settle(saved) {
    await directory(pending);
    const journal = inside(pending, "plan.json");
    if (!(await info(journal))?.isFile() ||
        (await readdir(pending)).some(name => !["plan.json", "next", "retired"].includes(name))) throw conflict();
    const plan = await readJson(journal, 1024);
    if (!plan || Object.keys(plan).length !== 3) throw conflict();
    const { moves, after } = switchPlan(plan);
    const committed = saved.current === after.current && saved.previous === after.previous;
    if (!committed && (saved.current !== plan.current || saved.previous !== plan.previous)) throw conflict();
    const layout = { folder: plan.current, backup: plan.previous, next: plan.next, retired: null };
    const actual = {};
    for (const [key, dir] of Object.entries(slots)) actual[key] = await info(dir) ? await folderDigest(dir) : null;
    let count = 0;
    while (Object.keys(layout).some(key => layout[key] !== actual[key])) {
      if (count === moves.length) throw conflict();
      const [from, to] = moves[count++];
      layout[to] = layout[from];
      layout[from] = null;
    }
    if (committed && count !== moves.length) throw conflict();
    if (!committed) {
      for (const [from, to] of moves.slice(0, count).reverse()) await move(to, from);
    }
    // Detach first so interruption during disposal cannot block the next switch.
    const done = inside(state, "gemini-done-" + randomUUID());
    await rename(pending, done);
    await removeOwned(state, done);
  }

  function status(current, previous) {
    return { folder, ready: Boolean(current), update: Boolean(current && current !== digest),
      rollback: Boolean(previous), revision: hash(JSON.stringify([digest, current, previous])) };
  }

  return async ({ action, revision }) => {
    await directory(state);
    const unlock = await acquireDirectoryLock(inside(state, "update.lock"), { waitMs: 0 });
    try {
      const pointer = await readJson(inside(installRoot, "active.json"));
      if (pointer.manifestSha256 !== release.pointer.manifestSha256 || pointer.releaseId !== release.pointer.releaseId)
        throw fail("release_changed");
      const record = await readReceipt();
      const recovered = Boolean(await info(pending));
      if (recovered) await settle(record);
      const { current, previous } = record;
      await verify(folder, current);
      await verify(backup, previous);
      const before = status(current, previous);
      if (action === "status") return recovered ? { ...before, recovered } : before;
      if (recovered || revision !== before.revision) throw fail("release_changed");
      const undo = action === "rollback";
      if (undo && !previous || !undo && action !== "prepare") throw fail("release_changed");
      if (!undo && current === digest) return before;

      const plan = { current, previous, next: undo ? null : digest };
      const { moves, after } = switchPlan(plan);
      await stage(plan);
      try {
        for (const [from, to] of moves) await move(from, to);
        await verify(folder, after.current);
        await verify(backup, after.previous);
        await writeJson(receipt, after);
      } finally { await settle(await readReceipt()); }
      return status(after.current, after.previous);
    } finally { await unlock(); }
  };
}
