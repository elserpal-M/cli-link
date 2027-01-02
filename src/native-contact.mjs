import { createHash } from "node:crypto";
import * as filesystem from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveClaudeConfigDirectory } from "./claude-history.mjs";
import { terminalHomeLayout } from "./terminal-home.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const samePath = (left, right) => !path.relative(left, right);
const pathKey = value => process.platform === "win32" ? path.toNamespacedPath(path.resolve(value)).toLowerCase() : path.resolve(value);
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return !relative || relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
};
const overlaps = (left, right) => inside(left, right) || inside(right, left);
const identity = value => value ? [value.dev, value.ino, value.birthtimeMs] : null;
const directoryVersion = value => value ? [...identity(value), value.mode, value.size, value.mtimeMs, value.ctimeMs] : null;
const ioFor = deps => ({ ...filesystem, ...deps.nativeContactFs });
const supported = record => record.agentType === "claude" && record.kind !== "background" && UUID.test(record.id ?? "");
const pending = record => (record.requests ?? []).findLast(request => request.contact?.state === "pending");

export class NativeContactError extends Error {
  constructor(code) {
    super(code);
    this.name = "NativeContactError";
    this.code = code;
  }
}

const fail = code => { throw new NativeContactError(code); };

async function info(file, io) {
  try { return await io.lstat(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function futureDirectory(directory, io) {
  const value = await info(directory, io);
  if (value) {
    const resolved = await io.realpath(directory);
    if (!(await io.stat(resolved)).isDirectory()) fail("native_contact_path_conflict");
    return { path: resolved, anchor: pathKey(resolved), identity: identity(value) };
  }
  const parent = path.dirname(directory);
  if (parent === directory) fail("native_contact_unavailable");
  const existing = await futureDirectory(parent, io);
  return { ...existing, path: path.join(existing.path, path.basename(directory)) };
}

async function readSnapshot(record, deps) {
  if (!supported(record)) fail("native_contact_unsupported");
  const layout = terminalHomeLayout(record);
  if (!layout || !path.isAbsolute(record.homeDirectory ?? "")) fail("native_contact_path_conflict");
  const homeDirectory = layout.expected;
  if (!samePath(homeDirectory, path.resolve(record.homeDirectory))) fail("native_contact_path_conflict");
  const io = ioFor(deps);
  const [root, home, homeInfo] = await Promise.all([
    futureDirectory(layout.root, io), futureDirectory(homeDirectory, io), info(homeDirectory, io),
  ]);
  if (!samePath(home.path, path.join(root.path, layout.tail))
    || layout.custom && (!samePath(root.path, layout.root) || !(await info(layout.root, io))?.isDirectory())
    || homeInfo && (!homeInfo.isDirectory() || homeInfo.isSymbolicLink())) fail("native_contact_path_conflict");
  const configDirectory = await resolveClaudeConfigDirectory({
    userHomeDirectory: (deps.baseEnv ?? process.env).USERPROFILE || os.homedir(),
    ...(deps.ccsSettingsPath ? { ccsSettingsPath: deps.ccsSettingsPath } : {}),
  });
  const localDirectory = path.join(homeDirectory, "sessions");
  const localOrigin = path.join(home.path, "sessions");
  const sharedDirectory = path.join(configDirectory, "sessions");
  if (overlaps(homeDirectory, sharedDirectory) || overlaps(localDirectory, sharedDirectory)) fail("native_contact_path_conflict");
  const sharedInfo = await info(sharedDirectory, io);
  if (!sharedInfo?.isDirectory() || sharedInfo.isSymbolicLink()) fail("native_contact_unavailable");
  const shared = await io.realpath(sharedDirectory);
  if (overlaps(home.path, shared) || overlaps(localOrigin, shared)) fail("native_contact_path_conflict");
  const directory = await io.opendir(sharedDirectory);
  await directory.close();
  const localInfo = await info(localDirectory, io);
  let kind = "missing", linkVersion = null;
  if (localInfo?.isSymbolicLink()) {
    let target;
    try {
      const declared = path.resolve(path.dirname(localDirectory), await io.readlink(localDirectory));
      target = await io.realpath(declared);
      if (!samePath(target, shared) || !samePath(await io.realpath(localDirectory), shared)) fail("native_contact_link_conflict");
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ELOOP") fail("native_contact_link_conflict");
      throw error;
    }
    kind = "link";
    linkVersion = hash([pathKey(localOrigin), pathKey(target), identity(localInfo)]);
  } else if (localInfo) {
    if (!localInfo.isDirectory()) fail("native_contact_link_conflict");
    if (!samePath(await io.realpath(localDirectory), localOrigin)) fail("native_contact_path_conflict");
    if ((await io.readdir(localDirectory)).length) fail("native_contact_directory_not_empty");
    kind = "empty";
  }
  const targetKey = hash([pathKey(configDirectory), pathKey(shared), identity(sharedInfo)]);
  const ownership = [pathKey(root.path), pathKey(home.path), homeInfo ? identity(homeInfo) : [home.anchor, home.identity]];
  return { homeDirectory, resolvedHome: home.path, localDirectory, sharedDirectory, kind, linkVersion, targetKey,
    version: hash([ownership, targetKey, kind, directoryVersion(localInfo)]), ownership: hash(ownership),
    originKey: hash([pathKey(root.path), pathKey(home.path)]) };
}

function checkRecordedLink(record, snapshot) {
  if (record.nativeContact?.enabled !== true) return;
  if (snapshot.kind === "link" && snapshot.linkVersion === record.nativeContact.linkVersion
    && snapshot.targetKey === record.nativeContact.targetKey) return;
  if (snapshot.kind !== "link" && pending(record)?.contact.enabled === false) return;
  fail("native_contact_link_conflict");
}

export async function nativeContactSnapshot(record, deps = {}) {
  try {
    const snapshot = await readSnapshot(record, deps);
    checkRecordedLink(record, snapshot);
    return snapshot;
  } catch (error) {
    if (error instanceof NativeContactError) throw error;
    fail("native_contact_unavailable");
  }
}

export async function inspectNativeContact(record, { stopped = false, archived = false, ...deps } = {}) {
  try {
    const snapshot = await nativeContactSnapshot(record, deps);
    const unsettled = pending(record);
    return { state: unsettled ? "unconfirmed" : snapshot.kind === "link"
      ? record.nativeContact?.enabled === true ? "enabled" : "legacy_link" : "disabled",
      enabled: unsettled ? null : snapshot.kind === "link", version: snapshot.version,
      canConfigure: stopped && !archived, code: unsettled ? "native_contact_operation_unconfirmed" : null };
  } catch (error) {
    const code = error.code;
    return { state: code === "native_contact_unsupported" ? "unsupported"
      : code === "native_contact_unavailable" ? "unavailable" : "blocked",
      enabled: code === "native_contact_unsupported" ? false : null, version: null, canConfigure: false, code };
  }
}

export async function applyNativeContact(record, { enabled, snapshot, verify }, deps = {}) {
  const io = ioFor(deps);
  let attempted = false, changed = false;
  const current = async () => {
    await verify();
    const latest = await readSnapshot(record, deps);
    if (latest.version !== snapshot.version) fail("native_contact_version_conflict");
    return latest;
  };
  try {
    let latest = await current();
    if (enabled && latest.kind !== "link") {
      if (!(await info(latest.homeDirectory, io))) {
        attempted = true;
        await io.mkdir(latest.homeDirectory, { recursive: true });
        await verify();
        const prepared = await readSnapshot(record, deps);
        if (prepared.kind !== latest.kind || prepared.targetKey !== latest.targetKey
          || prepared.originKey !== latest.originKey) fail("native_contact_version_conflict");
        snapshot = prepared;
        latest = await current();
      }
      if (latest.kind === "empty") {
        latest = await current();
        attempted = true;
        await io.rmdir(latest.localDirectory);
        await verify();
        const emptied = await readSnapshot(record, deps);
        if (emptied.kind !== "missing" || emptied.targetKey !== latest.targetKey || emptied.ownership !== latest.ownership)
          fail("native_contact_version_conflict");
        snapshot = emptied;
      }
      latest = await current();
      attempted = true;
      await io.symlink(latest.sharedDirectory, latest.localDirectory, process.platform === "win32" ? "junction" : "dir");
      changed = true;
    } else if (!enabled && latest.kind === "link") {
      latest = await current();
      attempted = true;
      await io.unlink(latest.localDirectory);
      changed = true;
    }
    await verify();
    const after = await readSnapshot(record, deps);
    if ((after.kind === "link") !== enabled || after.targetKey !== latest.targetKey || after.ownership !== latest.ownership)
      fail("native_contact_operation_unconfirmed");
    if (!changed && after.version !== latest.version) fail("native_contact_version_conflict");
    return { enabled, linkVersion: enabled ? after.linkVersion : null, targetKey: after.targetKey };
  } catch (error) {
    if (changed) fail("native_contact_operation_unconfirmed");
    if (error instanceof NativeContactError) throw error;
    if (["terminal_busy", "revision_conflict"].includes(error.code)) throw error;
    if (!attempted) fail("native_contact_unavailable");
    try {
      const after = await readSnapshot(record, deps);
      if (enabled && after.kind === "link" || !enabled && after.kind !== "link" && snapshot.kind === "link")
        fail("native_contact_operation_unconfirmed");
    } catch (inspectionError) {
      if (inspectionError.code === "native_contact_operation_unconfirmed") throw inspectionError;
      if (!(inspectionError instanceof NativeContactError)) fail("native_contact_operation_unconfirmed");
    }
    fail("native_contact_operation_failed");
  }
}
