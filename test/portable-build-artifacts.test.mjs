import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import nodeFs from "node:fs";
import fs, { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { makePackage, temporary } from "../fixtures/portable-package.mjs";
import { prepareNodeRuntime, writePortableArtifacts } from "../scripts/build-portable.mjs";
import { assetName, extractZip, fileHash, hash, readJson, validatePortablePackage } from "../src/portable-package.mjs";

async function buildFixture(t) {
  const root = await temporary(t), pkg = path.join(root, "package");
  const manifest = await makePackage(pkg);
  const options = { manifest, sourceCommit: "1".repeat(40), repository: "example/fixture",
    nodeVersion: "v22.22.1", nodeArchiveSha256: "a".repeat(64) };
  const destination = path.join(root, assetName(manifest.version));
  return { root, pkg, options, destination, build: () => writePortableArtifacts(pkg, destination, options) };
}

async function checkSet(destination) {
  const record = await readJson(destination + ".build.json");
  assert.equal(record.output, path.basename(destination));
  assert.equal(record.size, (await stat(destination)).size);
  assert.equal(record.sha256, await fileHash(destination));
  assert.equal(await readFile(destination + ".sha256", "utf8"), record.sha256 + "  " + record.output + "\n");
  return record;
}

test("CLI Link artifacts retain the portable product identity inside the ZIP", async t => {
  const { root, destination, build } = await buildFixture(t);
  await build();
  const name = "cli-link-1.0.0-windows-x64.zip";
  assert.deepEqual((await readdir(root)).sort(), [name, name + ".build.json", name + ".sha256", "package"]);
  const record = await checkSet(destination);
  assert.equal(record.output, name);
  const unpacked = path.join(root, "unpacked");
  await extractZip(destination, unpacked);
  const { manifest } = await validatePortablePackage(unpacked, record.version);
  assert.equal(manifest.product, "agent-bridge-portable");
});

test("a completed record or conflicting partial artifact reserves its existing bytes", async t => {
  const { root, pkg, options } = await buildFixture(t);
  for (const suffix of [".build.json", ".sha256", ""]) {
    const output = path.join(root, "case-" + (suffix || "zip"));
    await mkdir(output);
    const destination = path.join(output, assetName(options.manifest.version));
    const existing = destination + suffix;
    await writeFile(existing, "previous candidate");
    await assert.rejects(writePortableArtifacts(pkg, destination, options), { code: "EEXIST", path: existing });
    assert.deepEqual(await readdir(output), [path.basename(existing)]);
    assert.equal(await readFile(existing, "utf8"), "previous candidate");
  }
});

test("an interrupted writer leaves complete ZIP bytes that the next writer can finish in place", async t => {
  const { root, pkg, destination, options, build } = await buildFixture(t);
  const builder = new URL("../scripts/build-portable.mjs", import.meta.url).href;
  // Exit the fixture process before it publishes the record, bypassing finally.
  const program = [
    'import fs from "node:fs/promises";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const [builder, pkg, destination, options] = process.argv.slice(1);',
    'const link = fs.link;',
    'fs.link = (staged, target) => { if (target === destination + ".build.json") process.exit(73); return link(staged, target); };',
    'syncBuiltinESMExports();',
    'await (await import(builder)).writePortableArtifacts(pkg, destination, JSON.parse(options));',
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", program, builder, pkg, destination, JSON.stringify(options)],
    { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 73, child.stderr);
  await assert.rejects(stat(destination + ".build.json"), { code: "ENOENT" });
  const zipBefore = await stat(destination, { bigint: true }), sumBefore = await stat(destination + ".sha256", { bigint: true });
  const sha256 = await fileHash(destination);
  assert.equal((await build()).sha256, sha256);
  for (const [file, before] of [[destination, zipBefore], [destination + ".sha256", sumBefore]]) {
    const after = await stat(file, { bigint: true });
    assert.equal(after.ino, before.ino); assert.equal(after.mtimeNs, before.mtimeNs);
  }
  const record = await checkSet(destination);
  assert.equal(record.sourceCommit, options.sourceCommit);
  assert.equal(record.releaseId, options.manifest.releaseId);
  // Other interrupted states include an earlier builder that wrote just a ZIP.
  for (const suffix of ["", ".sha256"]) {
    const dir = path.join(root, "single-" + (suffix || "zip")); await mkdir(dir);
    const name = path.join(dir, path.basename(destination));
    await fs.copyFile(destination + suffix, name + suffix);
    await writePortableArtifacts(pkg, name, options);
    assert.deepEqual(await checkSet(name), record);
  }
});

test("concurrent candidates cannot mix ZIP, checksum and source record", async t => {
  const { root, pkg, destination, options, build } = await buildFixture(t);
  const otherPkg = path.join(root, "other");
  const notes = path.join(otherPkg, "payload/app/docs");
  await mkdir(notes, { recursive: true }); await writeFile(path.join(notes, "change.txt"), "Second candidate at the same version");
  const otherManifest = await makePackage(otherPkg, options.manifest.version);
  const other = { ...options, manifest: otherManifest, sourceCommit: "2".repeat(40) };
  const results = await Promise.allSettled([build(), writePortableArtifacts(otherPkg, destination, other)]);
  const winners = results.filter(row => row.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.equal(results.find(row => row.status === "rejected").reason.code, "EEXIST");
  const record = await checkSet(destination);
  assert.equal(record.releaseId, winners[0].value.releaseId);
  assert.equal(record.sourceCommit, winners[0].value.sourceCommit);
  assert.equal(record.sha256, winners[0].value.sha256);
  const unpacked = path.join(root, "unpacked");
  await extractZip(destination, unpacked);
  const { pointer } = await validatePortablePackage(unpacked, options.manifest.version);
  assert.equal(record.releaseId, pointer.releaseId);
  assert.equal(record.sourceCommit, pointer.releaseId === options.manifest.releaseId ? options.sourceCommit : other.sourceCommit);
});

test("lost ZIP inputs fail the build without publishing a partial artifact", async t => {
  const { root, pkg, build } = await buildFixture(t);
  const original = nodeFs.stat;
  t.mock.method(nodeFs, "stat", (file, ...args) => {
    if (file === path.join(pkg, "Start.cmd") || file === path.join(pkg, "Stop.cmd")) {
      process.nextTick(args.at(-1), Object.assign(new Error("Fixture input disappeared"), { code: "ENOENT" }));
    } else original.call(nodeFs, file, ...args);
  });
  await assert.rejects(build(), { code: "ENOENT" });
  assert.deepEqual(await readdir(root), ["package"]);
});

test("Windows move fallback publishes complete files in a quoted path without overwriting a competing record", {
  skip: process.platform !== "win32",
}, async t => {
  const { root, pkg, destination, options } = await buildFixture(t);
  const directory = path.join(root, "\u6d4b\u8bd5 [a] $ 'package'");
  await mkdir(directory);
  const target = path.join(directory, path.basename(destination));
  const mocked = t.mock.method(fs, "link", async () => { throw Object.assign(new Error("No hard links"), { code: "ENOTSUP" }); });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  await writePortableArtifacts(pkg, target, options);
  assert.equal((await checkSet(target)).sourceCommit, options.sourceCommit);
  assert.equal(mocked.mock.callCount(), 3);
  await assert.rejects(writePortableArtifacts(pkg, target, { ...options, sourceCommit: "f".repeat(40) }), { code: "EEXIST" });
  assert.equal((await checkSet(target)).sourceCommit, options.sourceCommit);
  const nextOutput = path.join(root, "concurrent-move"); await mkdir(nextOutput);
  const next = path.join(nextOutput, path.basename(destination)), originalExec = childProcess.execFileSync;
  const competing = t.mock.method(childProcess, "execFileSync", (file, args, settings) => {
    if (settings.env.CLI_LINK_BUILD_DESTINATION === next + ".sha256")
      nodeFs.writeFileSync(next + ".sha256", "Other writer", { flag: "wx" });
    return originalExec(file, args, settings);
  });
  syncBuiltinESMExports();
  t.after(() => { competing.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(writePortableArtifacts(pkg, next, options), { code: "EEXIST", path: next + ".sha256" });
  assert.deepEqual(await readdir(nextOutput), [path.basename(next) + ".sha256"]);
  assert.equal(await readFile(next + ".sha256", "utf8"), "Other writer");
});

const nodeArchive = "node-v22.22.1-win-x64.zip";
const archiveUrl = "https://nodejs.org/dist/v22.22.1/" + nodeArchive;
const sumsUrl = "https://nodejs.org/dist/v22.22.1/SHASUMS256.txt";
const payload = Buffer.from("small isolated runtime archive fixture");
const sums = hash(payload) + "  " + nodeArchive + "\n";
const response = bytes => new Response(bytes, { headers: { "content-length": String(bytes.length) } });

test("two cold-cache writers converge on the same checksum listing and archive", async t => {
  const root = await temporary(t);
  const both = Promise.withResolvers();
  let listings = 0, archives = 0;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === sumsUrl) {
      if (++listings === 2) both.resolve();
      await both.promise;
      return new Response(sums);
    }
    assert.equal(url, archiveUrl); archives++; return response(payload);
  });
  const [first, second] = await Promise.all([prepareNodeRuntime(root), prepareNodeRuntime(root)]);
  assert.deepEqual(first, second);
  assert.equal(listings, 2); assert.ok(archives === 1 || archives === 2);
  assert.equal(await readFile(path.join(root, "SHASUMS256.txt"), "utf8"), sums);
  assert.equal(await fileHash(first.archive), hash(payload));
  assert.deepEqual((await readdir(root)).sort(), ["SHASUMS256.txt", nodeArchive].sort());
});

test("only complete verified runtime downloads enter a shared cache", async t => {
  const root = await temporary(t), cache = path.join(root, "cache");
  let sumsText = "malformed checksum metadata", archiveBytes = Buffer.alloc(payload.length);
  const fetchMock = t.mock.method(globalThis, "fetch", async url => {
    if (url === sumsUrl) return new Response(sumsText);
    assert.equal(url, archiveUrl); return response(archiveBytes);
  });
  await assert.rejects(prepareNodeRuntime(cache), /checksum missing/);
  assert.deepEqual(await readdir(cache), []);
  sumsText = sums;
  await assert.rejects(prepareNodeRuntime(cache), { code: "package_checksum_failed" });
  assert.deepEqual(await readdir(cache), ["SHASUMS256.txt"]);
  archiveBytes = payload;
  const first = await prepareNodeRuntime(cache);
  const calls = fetchMock.mock.callCount();
  assert.deepEqual(await prepareNodeRuntime(cache), first);
  assert.equal(fetchMock.mock.callCount(), calls, "a warm cache must not download again");
  assert.deepEqual(await readFile(first.archive), payload);
  assert.deepEqual((await readdir(cache)).sort(), ["SHASUMS256.txt", nodeArchive].sort());
});

test("a losing runtime downloader cannot remove the other caller's verified archive", async t => {
  const root = await temporary(t);
  await writeFile(path.join(root, "SHASUMS256.txt"), sums);
  let notify, release, requests = 0;
  const arrived = new Promise(resolve => { notify = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(url, archiveUrl);
    if (++requests === 1) { notify(); await resume; return response(Buffer.alloc(payload.length)); }
    return response(payload);
  });
  const slow = prepareNodeRuntime(root);
  await arrived;
  let winner;
  try { winner = await prepareNodeRuntime(root); }
  finally { release(); }
  await assert.rejects(slow, { code: "package_checksum_failed" });
  assert.equal(requests, 2);
  assert.deepEqual(await readFile(winner.archive), payload);
  assert.equal(await fileHash(winner.archive), winner.sha256);
  assert.deepEqual((await readdir(root)).sort(), ["SHASUMS256.txt", nodeArchive].sort());
});
