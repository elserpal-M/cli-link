import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexDisplayReaders, inspectCodexSession, listCodexSessions } from "../src/codex-history.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-display-budget-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  const id = randomUUID(), sessionId = randomUUID();
  const record = { id, nativeSessionId: sessionId, installationRoot: root, homeDirectory: path.join(root, "homes/terminals", id) };
  const folder = path.join(record.homeDirectory, "sessions/2026/12/03");
  await fs.mkdir(folder, { recursive: true });
  const header = (id = sessionId, source = "cli") => JSON.stringify({ type: "session_meta", payload: { id, source, cwd: root,
    instructions: "PRIVATE_HEADER_INSTRUCTIONS" } }) + "\n";
  const file = path.join(folder, "rollout-nonstandard-name.jsonl");
  await fs.writeFile(file, header());
  const counts = { opens: 0, directories: 0 }, originals = { open: fs.open, readdir: fs.readdir };
  fs.open = async (file, ...args) => { if (String(file).startsWith(record.homeDirectory)) counts.opens++; return originals.open(file, ...args); };
  fs.readdir = async (file, ...args) => { if (String(file).startsWith(record.homeDirectory)) counts.directories++; return originals.readdir(file, ...args); };
  syncBuiltinESMExports();
  t.after(() => { Object.assign(fs, originals); syncBuiltinESMExports(); });
  const readers = createCodexDisplayReaders(), options = { includeTitles: false, ...readers };
  return { root, record, folder, file, header, counts, readers, options,
    inspect: () => inspectCodexSession(record, sessionId, options) };
}

test("unchanged display polls reuse names and headers while still resolving nonstandard recording names", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 7; i++) await fs.writeFile(path.join(f.folder, `rollout-old-${i}.jsonl`), f.header(randomUUID()));
  const first = await f.inspect(), cold = { ...f.counts };
  assert.equal(first.id, f.record.nativeSessionId); assert.equal(first.state, "saved");
  for (let i = 0; i < 5; i++) assert.deepEqual(await f.inspect(), first);
  assert.deepEqual(f.counts, cold, "unchanged refreshes must not reopen any historical header or relist directories");
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_HEADER/);
  const full = await listCodexSessions(f.record, { includeTitles: false });
  assert.equal(full.find(row => row.id === first.id).version, first.version);
  assert.equal(f.counts.opens, cold.opens * 2, "history and management use fresh readers by default");
});

test("growth, same-path replacement and changed header identity cannot reuse stale display metadata", async t => {
  const f = await fixture(t), initial = await f.inspect(), cold = { ...f.counts };
  await fs.appendFile(f.file, JSON.stringify({ type: "response_item", payload: { text: "SYNTHETIC_PRIVATE_BODY" } }) + "\n");
  const grown = await f.inspect();
  assert.notEqual(grown.version, initial.version); assert.ok(grown.bytes > initial.bytes);
  assert.equal(f.counts.opens, cold.opens + 1);
  const replacement = path.join(f.root, "replacement.jsonl");
  await fs.writeFile(replacement, f.header(randomUUID())); await fs.rename(replacement, f.file);
  assert.equal((await f.inspect()).state, "missing");
  await fs.writeFile(f.file, f.header(f.record.nativeSessionId, "vscode"));
  assert.equal((await f.inspect()).state, "missing", "Desktop recordings cannot become CLI history");
  await fs.writeFile(f.file, f.header());
  assert.equal((await f.inspect()).state, "saved");
});

test("new nested files, archive conflicts, archive moves and deletion stay fresh after warm display reads", async t => {
  const f = await fixture(t); await f.inspect();
  const second = path.join(f.record.homeDirectory, "sessions/2026/12/04/rollout-other-name.jsonl");
  await fs.mkdir(path.dirname(second), { recursive: true }); await fs.writeFile(second, f.header());
  assert.equal((await f.inspect()).files.length, 2, "identity comes from headers, including multiple files for one session");
  const archived = path.join(f.record.homeDirectory, "archived_sessions/rollout-archive.jsonl");
  await fs.mkdir(path.dirname(archived)); await fs.writeFile(archived, f.header());
  await assert.rejects(f.inspect(), { code: "session_conflict" });
  await fs.unlink(f.file); await fs.unlink(second);
  assert.equal((await f.inspect()).state, "archived");
  await fs.unlink(archived);
  assert.equal((await f.inspect()).state, "missing");
});

test("cached names and headers never authorize linked files or redirected owned homes", async t => {
  const f = await fixture(t); await f.inspect();
  const link = path.join(f.root, "hardlink.jsonl");
  await fs.link(f.file, link);
  await assert.rejects(f.inspect(), { code: "invalid_session" });
  await fs.unlink(link);
  assert.equal((await f.inspect()).state, "saved");
  const moved = path.join(f.root, "moved-home");
  await fs.rename(f.record.homeDirectory, moved);
  await fs.symlink(moved, f.record.homeDirectory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.inspect(), { code: "invalid_session" });
});

test("directory replacement invalidates cached entries even when its old timestamp is restored", async t => {
  const f = await fixture(t); await f.inspect();
  const info = await fs.stat(f.folder), moved = path.join(f.root, "old-directory");
  await fs.rename(f.folder, moved); await fs.mkdir(f.folder);
  await fs.writeFile(path.join(f.folder, "rollout-new.jsonl"), f.header(randomUUID()));
  await fs.utimes(f.folder, info.atime, info.mtime);
  assert.equal((await f.inspect()).state, "missing");
});

test("a link introduced during header inspection is rejected by the final identity check", async t => {
  const f = await fixture(t);
  const options = { ...f.options, readMetadata: async (file, info) => {
    const header = await f.readers.readMetadata(file, info);
    await fs.link(file, path.join(f.root, "racing-link.jsonl"));
    return header;
  } };
  await assert.rejects(inspectCodexSession(f.record, f.record.nativeSessionId, options), { code: "invalid_session" });
});

test("overlapping window and guard lists open each same-generation recording header once", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 7; i++) await fs.writeFile(path.join(f.folder, `rollout-old-${i}.jsonl`), f.header(randomUUID()));
  const [left, right] = await Promise.all([f.inspect(), f.inspect()]);
  assert.deepEqual(left, right);
  assert.equal(f.counts.opens, 8, "two overlapping listings share the eight header reads");
  assert.equal(f.counts.directories, 4, "each existing year/month/day directory is enumerated once");
  assert.equal(left.id, f.record.nativeSessionId); assert.equal(left.state, "saved");
});

test("a changed header starts its own read while an older header read is pending", async t => {
  const f = await fixture(t), original = fs.open;
  const started = Promise.withResolvers(), release = Promise.withResolvers(); let hold = true;
  fs.open = async function(file, ...args) {
    if (String(file) !== f.file || !hold) return original.call(this, file, ...args);
    hold = false;
    const handle = await original.call(this, file, ...args), read = handle.read.bind(handle);
    handle.read = async (...input) => { const result = await read(...input); started.resolve(); await release.promise; return result; };
    return handle;
  };
  syncBuiltinESMExports();
  const info = await fs.lstat(f.file), old = f.readers.readMetadata(f.file, info);
  try {
    await started.promise;
    const replacement = randomUUID();
    await fs.writeFile(f.file, f.header(replacement) + "\n");
    const changed = await f.readers.readMetadata(f.file, await fs.lstat(f.file));
    assert.equal(changed.id, replacement);
    release.resolve(); assert.equal((await old).id, f.record.nativeSessionId);
    assert.equal((await f.readers.readMetadata(f.file, await fs.lstat(f.file))).id, replacement);
    assert.equal(f.counts.opens, 2, "older completion cannot replace the newer cached header");
  } finally { release.resolve(); await old.catch(() => {}); fs.open = original; syncBuiltinESMExports(); }
});

test("shared directory read failures are cleared instead of blocking future discovery", async t => {
  const f = await fixture(t), original = fs.readdir, info = await fs.lstat(f.folder); let attempts = 0;
  fs.readdir = async function(file, ...args) {
    if (String(file) === f.folder && ++attempts === 1) throw Object.assign(new Error("Synthetic directory failure"), { code: "EIO" });
    return original.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.readers.readDirectory(f.folder, { withFileTypes: true }, info), { code: "EIO" });
    assert.equal((await f.readers.readDirectory(f.folder, { withFileTypes: true }, info)).length, 1);
    assert.equal(attempts, 2);
  } finally { fs.readdir = original; syncBuiltinESMExports(); }
});
