import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp, { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileHash, validateRelease } from "../src/portable-release.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-release-hash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function releaseFixture(t, extra = {}) {
  const root = await temporary(t);
  const entries = {
    "app/package.json": Buffer.from(JSON.stringify({ version: "1.0.0" })),
    "app/src/portable-host.mjs": Buffer.from("// fixture\n"),
    "app/scripts/start-portable.mjs": Buffer.from("// fixture\n"),
    "app/scripts/apply-portable-update.mjs": Buffer.from("// fixture\n"),
    "runtime/node.exe": Buffer.from("never executed"),
    "runtime/LICENSE": Buffer.from("fixture"),
    ...extra,
  };
  const manifest = {
    product: "agent-bridge-portable", schemaVersion: 1, bootstrapVersion: 1,
    platform: "win32", arch: "x64", version: "1.0.0",
    files: Object.entries(entries).map(([name, bytes]) => ({ path: name, size: bytes.length, sha256: hash(bytes) })),
  };
  const text = JSON.stringify(manifest), manifestSha256 = hash(text);
  const pointer = { releaseId: manifestSha256.slice(0, 20), manifestSha256 };
  const directory = path.join(root, "releases", pointer.releaseId);
  for (const [name, bytes] of Object.entries(entries)) {
    const file = path.join(directory, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(path.join(directory, "release.json"), text);
  return { root, directory, pointer, manifest };
}

test("hashes complete bytes for empty, small, threshold and streamed files", async (t) => {
  const root = await temporary(t);
  for (const size of [0, 1, 1023, 64 * 1024, 64 * 1024 + 1, 192 * 1024 + 17]) {
    const bytes = Buffer.alloc(size);
    for (let index = 0; index < size; index++) bytes[index] = (index * 31) % 251;
    const file = path.join(root, String(size));
    await writeFile(file, bytes);
    assert.equal(await fileHash(file, size), hash(bytes), String(size));
    assert.equal(await fileHash(file), hash(bytes), "existing caller " + size);
  }
});

test("small hash handles short reads, confirms EOF and always closes its handle", async () => {
  const originalOpen = fsp.open;
  const bytes = Buffer.from("complete bytes across short reads");
  let reads = 0, closed = 0, position = 0, allocated = 0;
  fsp.open = async () => ({
    async read(buffer, offset, length) {
      allocated = Math.max(allocated, buffer.length);
      const count = Math.min(3, length, bytes.length - position);
      bytes.copy(buffer, offset, position, position + count);
      position += count; reads++;
      return { bytesRead: count };
    },
    async close() { closed++; },
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await fileHash("unused", bytes.length), hash(bytes));
    assert.equal(position, bytes.length);
    assert.equal(reads, Math.ceil(bytes.length / 3) + 1, "reads through EOF after partial reads");
    assert.equal(allocated, bytes.length + 1);
    assert.equal(closed, 1);
  } finally { fsp.open = originalOpen; syncBuiltinESMExports(); }
});

test("a file that grows or shrinks after lstat is rejected without unbounded reading", async (t) => {
  const root = await temporary(t), file = path.join(root, "changing");
  const originalOpen = fsp.open;
  for (const [size, current] of [[8, 7], [8, 128 * 1024], [0, 1]]) {
    await writeFile(file, Buffer.alloc(current, 7));
    let closed = 0, bytesRead = 0, allocated = 0;
    fsp.open = async (...args) => {
      const handle = await originalOpen(...args);
      return {
        async read(buffer, ...args) {
          allocated = Math.max(allocated, buffer.length);
          const result = await handle.read(buffer, ...args);
          bytesRead += result.bytesRead;
          return result;
        },
        async close() { closed++; await handle.close(); },
      };
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(fileHash(file, size), { code: "package_checksum_failed" });
      assert.ok(bytesRead <= size + 1);
      assert.equal(allocated, size + 1);
      assert.equal(closed, 1);
    } finally { fsp.open = originalOpen; syncBuiltinESMExports(); }
  }
});

test("small read failures propagate after closing and missing files still fail", async (t) => {
  const root = await temporary(t), originalOpen = fsp.open;
  const failure = Object.assign(new Error("synthetic read failure"), { code: "EIO" });
  let closed = 0;
  fsp.open = async () => ({ async read() { throw failure; }, async close() { closed++; } });
  syncBuiltinESMExports();
  try {
    await assert.rejects(fileHash("unused", 4), (error) => error === failure);
    assert.equal(closed, 1);
  } finally { fsp.open = originalOpen; syncBuiltinESMExports(); }
  await assert.rejects(fileHash(path.join(root, "missing"), 4), { code: "ENOENT" });
});

test("large and size-unknown hashes retain the bounded stream path", async (t) => {
  const root = await temporary(t), file = path.join(root, "large");
  const bytes = Buffer.alloc(192 * 1024 + 17, 9);
  await writeFile(file, bytes);
  const originalStream = fs.createReadStream, originalOpen = fsp.open;
  let streams = 0, maximumChunk = 0;
  fs.createReadStream = (...args) => {
    streams++;
    const stream = originalStream(...args);
    stream.on("data", (chunk) => { maximumChunk = Math.max(maximumChunk, chunk.length); });
    return stream;
  };
  fsp.open = () => assert.fail("large/unknown files must not allocate the small-file buffer");
  syncBuiltinESMExports();
  try {
    assert.equal(await fileHash(file, bytes.length), hash(bytes));
    assert.equal(await fileHash(file), hash(bytes));
    assert.equal(streams, 2);
    assert.ok(maximumChunk <= 64 * 1024);
  } finally { fs.createReadStream = originalStream; fsp.open = originalOpen; syncBuiltinESMExports(); }
});

test("release verification keeps all files, full hashes, sizes and version checks", async (t) => {
  for (const variant of ["valid", "same-size-small", "same-size-large", "size", "missing", "extra", "version"]) {
    await t.test(variant, async (t) => {
      const f = await releaseFixture(t, { "app/small": Buffer.from("small"), "app/large": Buffer.alloc(65537, 4) });
      if (variant === "same-size-small") await writeFile(path.join(f.directory, "app/small"), "other");
      if (variant === "same-size-large") await writeFile(path.join(f.directory, "app/large"), Buffer.alloc(65537, 5));
      if (variant === "size") await writeFile(path.join(f.directory, "app/small"), "longer");
      if (variant === "missing") await rm(path.join(f.directory, "app/small"));
      if (variant === "extra") await writeFile(path.join(f.directory, "app/extra"), "unexpected");
      if (variant === "valid") {
        assert.deepEqual((await validateRelease(f.root, f.pointer, "1.0.0")).manifest, f.manifest);
      } else {
        await assert.rejects(validateRelease(f.root, f.pointer, variant === "version" ? "2.0.0" : "1.0.0"),
          (error) => ["package_checksum_failed", "ENOENT", "invalid_package", "incompatible_package"].includes(error.code));
      }
    });
  }
});

test("release verification rejects changed JSON bytes even when the parsed values are identical", async t => {
  const fixture = await releaseFixture(t, { "app/package.json": Buffer.from('{"version":"1.0.0"}\n') });
  const packageFile = path.join(fixture.directory, "app/package.json");
  await writeFile(packageFile, '{"version":"1.0.0"} ');
  await assert.rejects(validateRelease(fixture.root, fixture.pointer), { code: "package_checksum_failed" });
  await writeFile(packageFile, '{"version":"1.0.0"}\n');
  await writeFile(path.join(fixture.directory, "release.json"), JSON.stringify(fixture.manifest) + "\n");
  await assert.rejects(validateRelease(fixture.root, fixture.pointer), { code: "package_checksum_failed" });
});

test("release verification rejects directory junctions before reading outside files", async (t) => {
  const f = await releaseFixture(t);
  const app = path.join(f.directory, "app"), outside = path.join(f.root, "outside");
  await rename(app, outside);
  await symlink(outside, app, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(validateRelease(f.root, f.pointer), { code: "invalid_package_link" });
  assert.equal((await readFile(path.join(outside, "package.json"), "utf8")), '{"version":"1.0.0"}');
});

test("release verification waits for concurrent directory reads before reporting a failure", async t => {
  const fixture = await releaseFixture(t), originalRead = fsp.readdir;
  const failure = Object.assign(new Error("synthetic directory failure"), { code: "EIO" });
  let settled = false;
  fsp.readdir = async (directory, options) => {
    if (directory === path.join(fixture.directory, "app")) throw failure;
    if (directory === path.join(fixture.directory, "runtime")) {
      await new Promise(setImmediate);
      settled = true;
      return [];
    }
    return originalRead(directory, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(validateRelease(fixture.root, fixture.pointer), error => error === failure);
    assert.equal(settled, true);
  } finally { fsp.readdir = originalRead; syncBuiltinESMExports(); }
});

test("small-file verification never exceeds the existing eight-reader pool", async (t) => {
  const extra = Object.fromEntries(Array.from({ length: 25 }, (_, index) => ["app/tiny-" + index, Buffer.from(String(index))]));
  const f = await releaseFixture(t, extra), originalOpen = fsp.open, originalRead = fsp.readFile;
  const opened = [];
  let active = 0, maximum = 0, closed = 0;
  fsp.readFile = () => assert.fail("JSON must be parsed from the bytes that were hashed");
  fsp.open = async (...args) => {
    const handle = await originalOpen(...args);
    opened.push(args[0]);
    active++; maximum = Math.max(maximum, active);
    return {
      async read(...args) { return handle.read(...args); },
      async close() { try { await handle.close(); } finally { active--; closed++; } },
    };
  };
  syncBuiltinESMExports();
  try {
    await validateRelease(f.root, f.pointer);
    assert.deepEqual(opened.sort(), ["release.json", ...f.manifest.files.map(entry => entry.path)]
      .map(name => path.join(f.directory, name)).sort());
    assert.equal(closed, opened.length);
    assert.equal(active, 0);
    assert.ok(maximum <= 8);
  } finally { fsp.open = originalOpen; fsp.readFile = originalRead; syncBuiltinESMExports(); }
});
