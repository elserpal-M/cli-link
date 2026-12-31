import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import yazl from "yazl";
import { archivePackage, makePackage, temporary } from "../fixtures/portable-package.mjs";
import { assetName, downloadVerified, extractZip, hash, legacyAssetName, MAX_PACKAGE_BYTES, readJson, releaseAsset, stageRelease, validatePortablePackage, validateRelease } from "../src/portable-package.mjs";
import { configuration } from "../src/portable-state.mjs";

async function zipBytes(entries) {
  const zip = new yazl.ZipFile(), chunks = [];
  const done = new Promise((resolve, reject) => {
    zip.outputStream.on("data", (chunk) => chunks.push(chunk));
    zip.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on("error", reject);
  });
  for (const entry of entries) zip.addBuffer(Buffer.from(entry.text ?? "fixture"), entry.name, { mode: entry.mode ?? 0o100644 });
  zip.end();
  return done;
}

function replaceName(bytes, from, to) {
  assert.equal(Buffer.byteLength(from), Buffer.byteLength(to));
  const result = Buffer.from(bytes);
  let start = 0, count = 0;
  while ((start = result.indexOf(from, start)) >= 0) { result.write(to, start); start += from.length; count++; }
  assert.equal(count, 2, "local and central directory filenames");
  return result;
}

test("a real ZIP stages a verified version without changing the current pointer or user files", async (t) => {
  const root = await temporary(t), install = path.join(root, "installed"), source = path.join(root, "next");
  await makePackage(install);
  const config = await configuration(install);
  await writeFile(path.join(config.dataRoot, "keep.txt"), "user data");
  const before = await Promise.all(["active.json", "config.json", "data/keep.txt"].map((name) => readFile(path.join(install, name))));
  await makePackage(source, "1.1.0");
  const archive = path.join(root, assetName("1.1.0"));
  await archivePackage(source, archive, "1.1.0");
  await mkdir(path.join(install, ".updates"));
  const extracted = path.join(install, ".updates/extracted");
  await extractZip(archive, extracted);
  const next = await stageRelease(install, extracted, "1.1.0");
  assert.equal((await validateRelease(install, next.pointer)).manifest.version, "1.1.0");
  for (const [index, name] of ["active.json", "config.json", "data/keep.txt"].entries()) assert.deepEqual(await readFile(path.join(install, name)), before[index]);
});

test("package verification rejects file damage, extra user data, version mismatch and an altered manifest", async (t) => {
  const root = await temporary(t);
  for (const variant of ["file", "data", "version", "manifest"]) {
    const directory = path.join(root, variant);
    await makePackage(directory);
    const pointer = await readJson(path.join(directory, "active.json"));
    if (variant === "file") await writeFile(path.join(directory, "releases", pointer.releaseId, "runtime/node.exe"), "damaged executable");
    if (variant === "data") { await mkdir(path.join(directory, "data")); await writeFile(path.join(directory, "data/private.txt"), "must not be shipped"); }
    if (variant === "manifest") await writeFile(path.join(directory, "releases", pointer.releaseId, "release.json"), "{}");
    await assert.rejects(validatePortablePackage(directory, variant === "version" ? "2.0.0" : "1.0.0"),
      (error) => ["package_checksum_failed", "invalid_package", "incompatible_package"].includes(error.code), variant);
  }
});

test("ZIP extraction rejects traversal, device names, symlinks and case-insensitive duplicates", async (t) => {
  const root = await temporary(t);
  const variants = [
    ["traversal", replaceName(await zipBytes([{ name: "ok/a.txt" }]), "ok/a.txt", "../a.txt")],
    ["device", await zipBytes([{ name: "nul.txt" }])],
    ["symlink", await zipBytes([{ name: "link", mode: 0o120777 }])],
    ["case", await zipBytes([{ name: "File.txt" }, { name: "file.txt" }])],
  ];
  for (const [name, bytes] of variants) {
    const archive = path.join(root, name + ".zip");
    await writeFile(archive, bytes);
    await assert.rejects(extractZip(archive, path.join(root, name)), (error) => /invalid_(archive|package)/.test(error.code), name);
  }
  await assert.rejects(readFile(path.join(root, "a.txt")), { code: "ENOENT" });
});

test("a ZIP that advertises more than the expanded-size limit is rejected before extraction", async (t) => {
  const root = await temporary(t), bytes = await zipBytes([{ name: "oversize.txt" }]);
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central >= 0);
  bytes.writeUInt32LE(1024 * 1024 * 1024 + 1, central + 24);
  const archive = path.join(root, "oversize.zip");
  await writeFile(archive, bytes);
  await assert.rejects(extractZip(archive, path.join(root, "out")), { code: "package_too_large" });
  await assert.rejects(readFile(path.join(root, "out/oversize.txt")), { code: "ENOENT" });
});

test("Windows portable ZIP names distinguish current and legacy releases", () => {
  assert.equal(assetName("0.3.110"), "cli-link-0.3.110-windows-x64.zip");
  assert.equal(legacyAssetName("0.3.110"), "agent-bridge-0.3.110-windows-x64.zip");
});

const preferred = { name: assetName("1.1.0"), state: "uploaded", size: 42, digest: "sha256:" + "a".repeat(64), browser_download_url: "https://untrusted.invalid/" };
const legacy = { ...preferred, name: legacyAssetName("1.1.0"), size: 43, digest: "sha256:" + "b".repeat(64) };
const select = (assets) => releaseAsset("sample/bridge", "v1.1.0", "1.1.0", assets);

test("release selection prefers CLI Link and accepts a legacy ZIP only if the new name is absent", () => {
  for (const [assets, expected] of [[[preferred], preferred], [[legacy], legacy], [[legacy, preferred], preferred]]) {
    assert.deepEqual(select(assets), {
      name: expected.name, size: expected.size, sha256: expected.digest.slice(7),
      url: "https://github.com/sample/bridge/releases/download/v1.1.0/" + expected.name,
    });
  }
});

test("release selection rejects missing or duplicate matches without falling back on ambiguity", () => {
  assert.equal(select([{ ...preferred, name: "other.zip" }]), null);
  assert.equal(select([preferred, preferred]), null);
  assert.equal(select([preferred, preferred, legacy]), null);
  assert.equal(select([legacy, legacy]), null);
});

test("both ZIP names require an uploaded package with a valid size and GitHub digest", () => {
  for (const invalid of [{ digest: null }, { digest: "sha256:bad" }, { digest: "sha1:" + "a".repeat(64) },
    { size: 0 }, { size: 1.5 }, { size: MAX_PACKAGE_BYTES + 1 }, { state: "new" }]) {
    assert.equal(select([{ ...preferred, ...invalid }, legacy]), null);
    assert.equal(select([{ ...legacy, ...invalid }]), null);
  }
});

test("downloads follow a bounded GitHub redirect and verify the final bytes", async (t) => {
  const root = await temporary(t), bytes = Buffer.from("verified download");
  const seen = [], destination = path.join(root, "verified.zip");
  await downloadVerified({ url: "https://github.com/sample/bridge/releases/download/v1.1.0/package.zip", size: bytes.length, sha256: hash(bytes) }, destination, {
    fetchImpl: async (url, options) => {
      seen.push(url); assert.equal(options.redirect, "manual");
      return seen.length === 1
        ? new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/asset" } })
        : new Response(bytes);
    },
  });
  assert.equal(seen.length, 2);
  assert.deepEqual(await readFile(destination), bytes);
});

test("downloads refuse untrusted redirects, unbounded redirects, missing digests and wrong payloads", async (t) => {
  const root = await temporary(t), bytes = Buffer.from("payload");
  const asset = { url: "https://github.com/sample/bridge/releases/download/v1.1.0/package.zip", size: bytes.length, sha256: hash(bytes) };
  let index = 0;
  for (const location of ["http://github.com/asset", "https://127.0.0.1/asset", "https://github.com.attacker.invalid/asset", "https://user:pass@github.com/asset", "https://github.com:4318/asset"]) {
    let calls = 0;
    await assert.rejects(downloadVerified(asset, path.join(root, "redirect-" + index++), {
      fetchImpl: async () => { calls++; return new Response(null, { status: 302, headers: { location } }); },
    }), { code: "invalid_download_source" });
    assert.equal(calls, 1);
  }
  let calls = 0;
  await assert.rejects(downloadVerified(asset, path.join(root, "loop"), {
    fetchImpl: async () => { calls++; return new Response(null, { status: 302, headers: { location: asset.url } }); },
  }), { code: "invalid_download_source" });
  assert.equal(calls, 5);
  await assert.rejects(downloadVerified({ ...asset, sha256: null }, path.join(root, "missing"), { fetchImpl: () => assert.fail("must not download") }), { code: "invalid_package_digest" });
  await assert.rejects(downloadVerified({ ...asset, sha256: "0".repeat(64) }, path.join(root, "bad-hash"), { fetchImpl: async () => new Response(bytes) }), { code: "package_checksum_failed" });
  await assert.rejects(downloadVerified(asset, path.join(root, "too-long"), { fetchImpl: async () => new Response(Buffer.concat([bytes, bytes])) }), { code: "invalid_package_size" });
});
