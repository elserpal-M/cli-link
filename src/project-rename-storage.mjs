import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { projectName } from "./project-shared-transform.mjs";

const lockName = name => /\.lock$/i.test(name);
export const detachedLockName = /^(.*\.lock)\.release-(.*)$/i;
const lockToken = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const recoveryDatabase = ".cli-link-recovery.sqlite";
export const recoveryEntry = name => name.toLowerCase().startsWith(recoveryDatabase);
export const lockEntry = name => lockName(name) || detachedLockName.test(name) || recoveryEntry(name);
export const fold = name => name.toLowerCase();
export const child = (directory, name) => directory ? directory + "/" + name : name;
const unreadable = () => Object.assign(new Error("project_preflight_unreadable"), { code: "project_preflight_unreadable" });
export const stat = async file => {
  try { return await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw unreadable(); }
};
export function blockerList() {
  const blockers = [];
  const blocked = new Set();
  const block = (code, location = "") => {
    const key = code + "\0" + location;
    if (!blocked.has(key)) { blockers.push({ code, location }); blocked.add(key); }
  };
  return { block, blockers };
}

export async function projectListing(dataRoot, block) {
  // Check every component before opening a directory. Never traverse a linked
  // data root, shared index, project folder or record.
  const root = path.resolve(dataRoot), anchor = path.parse(root).root;
  let current = anchor;
  for (const component of path.relative(anchor, root).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const info = await stat(current);
    if (!info?.isDirectory()) {
      block(info ? "unsafe_project_path" : "data_root_missing");
      return null;
    }
  }
  const absolute = location => path.join(root, location);
  const listings = new Map();
  const listing = async (location, reportAt = location) => {
    if (listings.has(location)) return listings.get(location);
    let entries = null;
    try {
      const parent = location.includes("/") ? location.slice(0, location.lastIndexOf("/")) : "";
      if (!location || await listing(parent) !== null) {
        if (!location) entries = await readdir(absolute(location), { withFileTypes: true });
        else {
          const info = await stat(absolute(location));
          if (info?.isDirectory()) entries = await readdir(absolute(location), { withFileTypes: true });
          else if (info) block("unsafe_project_path", reportAt);
        }
      }
    } catch { throw unreadable(); }
    entries?.sort((a, b) => a.name.localeCompare(b.name));
    listings.set(location, entries);
    return entries;
  };
  return listing;
}

// One read-only view, with the same path, case and lock checks for all stores.
export async function openRenameInventory(dataRoot, { fromProject, toProject } = {}, rewrites) {
  if (typeof dataRoot !== "string" || !path.isAbsolute(dataRoot) || !projectName(fromProject) || !projectName(toProject)
    || fold(fromProject) === fold(toProject))
    throw Object.assign(new Error("invalid_project_rename"), { code: "invalid_project_rename" });

  const { block, blockers } = blockerList();
  const listing = await projectListing(dataRoot, block);
  if (!listing) return { fromProject, toProject, blockers };
  const absolute = location => path.join(dataRoot, location);
  // Only a private execution plan needs input hashes. Pin the very bytes we
  // parsed, not a later read which might already contain a different record.
  const hashes = rewrites && new Map();
  const rewrite = rewrites && ((file, value) => {
    if (!hashes.has(file) || value == null) throw new Error("invalid_project_rename_plan");
    rewrites.push({ path: file, sha256: hashes.get(file), content: JSON.stringify(value, null, 2) + "\n" });
  });
  const record = async (file, location, maxBytes = Infinity) => {
    const info = await stat(absolute(file));
    if (!info) return undefined;
    if (!info.isFile() || info.nlink !== 1) { block("unsafe_project_path", location); return undefined; }
    if (info.size > maxBytes) { block("invalid_project_state", location); return undefined; }
    try {
      const bytes = await readFile(absolute(file));
      const value = JSON.parse(bytes.toString("utf8"));
      hashes?.set(file, createHash("sha256").update(bytes).digest("hex"));
      return value;
    } catch { block("invalid_project_state", location); return undefined; }
  };
  const checkedLocks = new Set();
  const locks = async (entries, location, specificLock, lockLocation = location) => {
    if (!entries || checkedLocks.has(location)) return;
    checkedLocks.add(location);
    for (const entry of entries) {
      const { name } = entry;
      if (recoveryEntry(name)) {
        if (name !== recoveryDatabase) { block("unsupported_project_data", lockLocation); continue; }
        // The lock implementation can leave an empty per-directory base file.
        // Its presence says nothing about whether any writer is still running.
        const info = await stat(absolute(child(location, name)));
        if (!info?.isFile() || info.nlink !== 1) block("unsafe_project_path", lockLocation);
        else if (info.size !== 0) block("unsupported_project_data", lockLocation);
        continue;
      }
      const detached = detachedLockName.exec(name);
      if (specificLock && fold(detached?.[1] ?? name) !== specificLock) continue;
      if (detached) {
        if (entry.isSymbolicLink()) block("unsafe_project_path", lockLocation);
        else if (!entry.isDirectory() || !lockToken.test(detached[2])) block("unsupported_project_data", lockLocation);
        else block("project_lock_cleanup_pending", lockLocation);
      } else if (lockName(name)) block("project_write_lock_present", lockLocation);
    }
  };
  await locks(await listing(""), "", ".coordinator.lock", ".coordinator.lock");
  const projectDirectory = async parent => {
    const entries = await listing(parent);
    if (!entries) return null;
    const from = child(parent, fromProject), to = child(parent, toProject);
    if (entries.some(entry => fold(entry.name) === fold(toProject))) block("target_project_exists", to);
    const aliases = entries.filter(entry => fold(entry.name) === fold(fromProject));
    if (aliases.length > 1 || aliases.length === 1 && aliases[0].name !== fromProject) {
      block("project_name_case_conflict", from);
      return null;
    }
    if (!aliases.length) return null;
    const files = await listing(from);
    if (!files) return null;
    await locks(files, from);
    if (files.some(entry => entry.isSymbolicLink())) block("unsafe_project_path", from);
    return { from, to, files };
  };
  return { fromProject, toProject, block, blockers, absolute, listing, locks, record, rewrite, projectDirectory };
}
