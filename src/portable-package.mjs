import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fail, inside, listFiles, packageFileName, MAX_EXPANDED_BYTES, PRODUCT, readJson, validateRelease } from "./portable-release.mjs";
export { fail, fileHash, inside, listFiles, packageFileName, PRODUCT, readJson, validateRelease } from "./portable-release.mjs";

export const MAX_PACKAGE_BYTES = 256 * 1024 * 1024;
const SHA = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const assetName = (version) => `cli-link-${version}-windows-x64.zip`;
export const legacyAssetName = (version) => `agent-bridge-${version}-windows-x64.zip`;
export const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function removeOwned(root, target) {
  inside(root, path.relative(root, target));
  await rm(target, { recursive: true, force: true });
}

// Extract into a new owned directory. Entry checks happen before any file opens.
export async function extractZip(archive, destination, { filter = () => true } = {}) {
  if ((await stat(archive)).size > MAX_PACKAGE_BYTES) throw fail("package_too_large");
  const { default: yauzl } = await import("yauzl");
  await mkdir(destination);
  const zip = await new Promise((resolve, reject) => yauzl.open(archive, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true }, (error, value) => error ? reject(error) : resolve(value)));
  let total = 0, count = 0;
  const seen = new Set();
  return new Promise((resolve, reject) => {
    let ended = false;
    const stop = (error) => { if (!ended) { ended = true; zip.close(); reject(error.code?.startsWith("invalid_package") || error.code === "package_too_large" ? error : fail("invalid_archive")); } };
    zip.on("error", stop);
    zip.on("end", () => { if (!ended) { ended = true; resolve(); } });
    zip.on("entry", (entry) => {
      (async () => {
        const name = packageFileName(entry.fileName), key = name.toLowerCase();
        const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (seen.has(key) || ![0, 0x8000, 0x4000].includes(kind)) throw fail("invalid_package_link");
        seen.add(key);
        total += entry.uncompressedSize;
        if (++count > 20000 || total > MAX_EXPANDED_BYTES) throw fail("package_too_large");
        if (entry.fileName.endsWith("/") || !filter(name)) return;
        const destinationFile = inside(destination, name);
        await mkdir(path.dirname(destinationFile), { recursive: true });
        const stream = await new Promise((yes, no) => zip.openReadStream(entry, (error, value) => error ? no(error) : yes(value)));
        let written = 0;
        const limit = new Transform({ transform(chunk, _encoding, done) {
          written += chunk.length;
          done(written > entry.uncompressedSize ? fail("invalid_package_size") : null, chunk);
        } });
        await pipeline(stream, limit, createWriteStream(destinationFile, { flags: "wx" }));
        if (written !== entry.uncompressedSize) throw fail("invalid_package_size");
      })().then(() => { if (!ended) zip.readEntry(); }, stop);
    });
    zip.readEntry();
  });
}

export function releaseAsset(repository, tag, version, assets) {
  if (!VERSION.test(version) || !Array.isArray(assets)) return null;
  const preferred = assets.filter((item) => item?.name === assetName(version));
  const matches = preferred.length === 0 ? assets.filter((item) => item?.name === legacyAssetName(version)) : preferred;
  if (matches.length !== 1) return null;
  const asset = matches[0], digest = /^sha256:([a-f0-9]{64})$/i.exec(asset.digest ?? "");
  if (!digest || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_PACKAGE_BYTES || asset.state !== "uploaded") return null;
  return { name: asset.name, size: asset.size, sha256: digest[1].toLowerCase(), url: `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}` };
}

export async function downloadVerified(asset, destination, { fetchImpl = fetch, signal, allowedHosts = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"] } = {}) {
  if (!SHA.test(asset.sha256) || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > MAX_PACKAGE_BYTES) throw fail("invalid_package_digest");
  const boundedSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(300000)]) : AbortSignal.timeout(300000);
  let url = new URL(asset.url), response;
  for (let redirects = 0; redirects <= 4; redirects++) {
    if (url.protocol !== "https:" || url.username || url.password || url.port || !allowedHosts.includes(url.hostname)) throw fail("invalid_download_source");
    response = await fetchImpl(url.href, { redirect: "manual", signal: boundedSignal, headers: { Accept: "application/octet-stream" } });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects === 4) throw fail("invalid_download_source");
    url = new URL(location, url);
  }
  if (!response.ok || !response.body) throw fail("download_failed");
  let received = 0;
  const digest = createHash("sha256");
  const limit = new Transform({ transform(chunk, _encoding, done) {
    received += chunk.length;
    digest.update(chunk);
    done(received > asset.size ? fail("invalid_package_size") : null, chunk);
  } });
  await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(destination, { flags: "wx" }), { signal: boundedSignal });
  if (received !== asset.size || digest.digest("hex") !== asset.sha256) throw fail("package_checksum_failed");
}

export async function validatePortablePackage(directory, expectedVersion) {
  const marker = await readJson(path.join(directory, "install.json"));
  if (marker.product !== PRODUCT || marker.bootstrapVersion !== 1) throw fail("incompatible_package");
  const pointer = await readJson(path.join(directory, "active.json"));
  const release = await validateRelease(directory, pointer, expectedVersion);
  const allowed = new Set(["Start.cmd", "Stop.cmd", "launcher.mjs", "install.json", "active.json", `releases/${pointer.releaseId}/release.json`, ...release.manifest.files.map(({path: name}) => `releases/${pointer.releaseId}/${name}`)]);
  const actual = await listFiles(directory);
  if (actual.length !== allowed.size || actual.some((name) => !allowed.has(name))) throw fail("invalid_package");
  return release;
}

export async function stageRelease(installRoot, extracted, expectedVersion, beforeStage) {
  const release = await validatePortablePackage(extracted, expectedVersion);
  const destination = inside(installRoot, `releases/${release.pointer.releaseId}`);
  inside(installRoot, path.relative(installRoot, release.directory));
  let exists = true;
  try { await lstat(destination); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    exists = false;
  }
  const next = exists ? await validateRelease(installRoot, release.pointer, expectedVersion) : release;
  await beforeStage?.();
  if (exists) return next;
  await rename(release.directory, destination);
  return { ...release, directory: destination };
}
