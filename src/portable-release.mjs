import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

export const PRODUCT = "agent-bridge-portable";
export const MAX_EXPANDED_BYTES = 1024 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{20}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const fail = (code) => Object.assign(new Error(code), { code });

export function inside(root, relative) {
  const target = path.resolve(root, relative), remainder = path.relative(path.resolve(root), target);
  if (!remainder || remainder.startsWith("..") || path.isAbsolute(remainder)) throw fail("invalid_package_path");
  return target;
}


export async function readJson(file, maximum = MAX_JSON_BYTES) {
  if ((await stat(file)).size > maximum) throw fail("invalid_package");
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch { throw fail("invalid_package"); }
}

async function readExactBytes(file, knownSize) {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.allocUnsafe(knownSize + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== knownSize) throw fail("package_checksum_failed");
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}

async function readVerifiedJson(file, size, expectedHash) {
  if (size > MAX_JSON_BYTES) throw fail("invalid_package");
  const bytes = await readExactBytes(file, size);
  if (createHash("sha256").update(bytes).digest("hex") !== expectedHash) throw fail("package_checksum_failed");
  try { return JSON.parse(bytes.toString("utf8")); }
  catch { throw fail("invalid_package"); }
}

export async function fileHash(file, knownSize) {
  if (Number.isSafeInteger(knownSize) && knownSize >= 0 && knownSize <= 64 * 1024) {
    return createHash("sha256").update(await readExactBytes(file, knownSize)).digest("hex");
  }
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}

export function packageFileName(name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.startsWith("/") || /[<>:"|?*\x00-\x1f]/.test(name)) throw fail("invalid_package_path");
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw fail("invalid_package_path");
  return parts.join("/");
}

export async function listFiles(root, directory = root) {
  const files = [], folders = [directory];
  // Keep directory reads bounded and settle every open read before reporting failure.
  for (let cursor = 0; cursor < folders.length;) {
    const batch = folders.slice(cursor, cursor + 16);
    cursor += batch.length;
    const lists = await Promise.allSettled(batch.map(folder => readdir(folder, { withFileTypes: true })));
    for (const [index, result] of lists.entries()) {
      if (result.status === "rejected") throw result.reason;
      for (const item of result.value) {
        const file = path.join(batch[index], item.name);
        if (item.isSymbolicLink()) throw fail("invalid_package_link");
        if (item.isDirectory()) folders.push(file);
        else if (item.isFile()) files.push(path.relative(root, file).split(path.sep).join("/"));
        else throw fail("invalid_package_file");
      }
    }
  }
  return files.sort();
}


export async function validateRelease(installRoot, pointer, expectedVersion) {
  if (!pointer || typeof pointer.releaseId !== "string" || !ID.test(pointer.releaseId) || typeof pointer.manifestSha256 !== "string" || !SHA.test(pointer.manifestSha256) || !pointer.manifestSha256.startsWith(pointer.releaseId)) throw fail("invalid_package");
  const directory = inside(installRoot, `releases/${pointer.releaseId}`);
  // A well-formed ID must not escape through a junction/symlink. Check the
  // directory tree before hashing or loading any versioned code.
  for (const folder of [path.join(installRoot, "releases"), directory]) {
    const details = await lstat(folder);
    if (!details.isDirectory() || details.isSymbolicLink()) throw fail("invalid_package_link");
  }
  const actual = await listFiles(directory);
  const manifestPath = path.join(directory, "release.json");
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) throw fail("invalid_package_link");
  const manifest = await readVerifiedJson(manifestPath, manifestInfo.size, pointer.manifestSha256);
  if (manifest.product !== PRODUCT || manifest.schemaVersion !== 1 || manifest.bootstrapVersion !== 1 || manifest.platform !== "win32" || manifest.arch !== "x64" || !VERSION.test(manifest.version) || expectedVersion && manifest.version !== expectedVersion || !Array.isArray(manifest.files) || manifest.files.length > 20000) throw fail("incompatible_package");
  const expected = new Set(["release.json"]), folded = new Set();
  let total = 0;
  for (const entry of manifest.files) {
    const name = packageFileName(entry.path);
    if (!/^(app|runtime)\//.test(name) || folded.has(name.toLowerCase()) || !SHA.test(entry.sha256) || !Number.isSafeInteger(entry.size) || entry.size < 0 || (total += entry.size) > MAX_EXPANDED_BYTES) throw fail("invalid_package");
    folded.add(name.toLowerCase());
    expected.add(name);
  }
  for (const name of ["runtime/node.exe", "runtime/LICENSE", "app/package.json", "app/src/portable-host.mjs", "app/scripts/start-portable.mjs", "app/scripts/apply-portable-update.mjs"]) if (!expected.has(name)) throw fail("invalid_package");
  if (actual.length !== expected.size || actual.some((name) => !expected.has(name))) throw fail("invalid_package");
  // Schedule largest files first with a shared work-stealing index across the
  // bounded 8-reader pool so large binaries do not leave idle tail workers.
  const ordered = manifest.files.slice().sort((a, b) => b.size - a.size);
  const packageFile = path.join(directory, "app/package.json");
  let next = 0, packageVersion;
  const checks = await Promise.allSettled(Array.from({ length: Math.min(8, ordered.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= ordered.length) break;
      const entry = ordered[index], file = inside(directory, entry.path), details = await lstat(file);
      if (!details.isFile() || details.isSymbolicLink() || details.size !== entry.size) throw fail("package_checksum_failed");
      if (file === packageFile) packageVersion = (await readVerifiedJson(file, details.size, entry.sha256))?.version;
      else if (await fileHash(file, details.size) !== entry.sha256) throw fail("package_checksum_failed");
    }
  }));
  const failed = checks.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  if (packageVersion !== manifest.version) throw fail("incompatible_package");
  return { pointer, directory, manifest };
}
