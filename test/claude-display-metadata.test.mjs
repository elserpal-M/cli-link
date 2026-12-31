import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectClaudeSession, sessionIdentityFromFile } from "../src/claude-history.mjs";
import { claudeMetadataKey, createClaudeDisplayMetadataReader } from "../src/claude-display-metadata.mjs";

const sessionId = "22222222-2222-4222-8222-222222222222";
const otherId = "33333333-3333-4333-8333-333333333333";
const version = info => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-display-metadata-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fsp.rm(root, { recursive: true, force: true }); });
  const homeDirectory = path.join(root, ".claude"), directory = path.join(homeDirectory, "projects/project");
  await fsp.mkdir(directory, { recursive: true });
  const file = path.join(directory, sessionId + ".jsonl"), cache = path.join(root, "metadata.json");
  const content = [JSON.stringify({ sessionId, cwd: "SYNTHETIC" }), JSON.stringify({ type: "assistant", text: "SYNTHETIC_BODY_".repeat(120000) }),
    JSON.stringify({ type: "custom-title", sessionId, customTitle: "Native title at end" })].join("\n") + "\n";
  await fsp.writeFile(file, content);
  const options = { homeDirectory, userHomeDirectory: root, sessionId };
  const saveCache = async (overrides = {}) => fsp.writeFile(cache, JSON.stringify({ schemaVersion: 1, entries: [{
    key: claudeMetadataKey(file), version: version(await fsp.lstat(file)), sessionId, valid: true,
    title: "Native title at end", titleSource: "custom", cwd: "SYNTHETIC", ...overrides }] }));
  await saveCache(); return { root, directory, file, cache, content, options, saveCache };
}
function traceStreams(file) {
  const original = fs.createReadStream, sizes = [];
  fs.createReadStream = function(target, ...args) {
    const stream = original.call(this, target, ...args);
    if (String(target) === file) { const row = { bytes: 0 }; sizes.push(row); stream.on("data", chunk => { row.bytes += chunk.length; }); }
    return stream;
  };
  syncBuiltinESMExports();
  return { sizes, restore() { fs.createReadStream = original; syncBuiltinESMExports(); } };
}

test("cached display titles require fresh native identity without seeding the full control reader", async t => {
  const f = await fixture(t), readMetadata = await createClaudeDisplayMetadataReader(f.cache), trace = traceStreams(f.file);
  try {
    const display = await inspectClaudeSession(f.options, { readMetadata });
    assert.equal(display.state, "shared"); assert.equal(display.title, "Native title at end");
    assert.equal(trace.sizes.length, 1); assert.ok(trace.sizes[0].bytes < Buffer.byteLength(f.content) / 4);
    const full = await inspectClaudeSession(f.options);
    assert.deepEqual(full, display); assert.equal(trace.sizes.length, 2);
    assert.equal(trace.sizes[1].bytes, Buffer.byteLength(f.content), "native control must still perform its own complete scan");
    assert.equal(await fsp.readFile(f.file, "utf8"), f.content);
  } finally { trace.restore(); }
});

test("the first native identity within ten lines remains authoritative across line endings", async t => {
  const f = await fixture(t);
  for (const separator of ["\n", "\r", "\r\n"]) {
    await fsp.writeFile(f.file, ["malformed", "{}", JSON.stringify({ sessionId: otherId }), JSON.stringify({ sessionId })].join(separator));
    assert.deepEqual(await sessionIdentityFromFile(f.file, sessionId), { valid: false });
    await fsp.writeFile(f.file, [...Array(9).fill("{}"), JSON.stringify({ sessionId }), JSON.stringify({ sessionId: otherId })].join(separator));
    assert.deepEqual(await sessionIdentityFromFile(f.file, sessionId), { valid: true });
    await fsp.writeFile(f.file, [...Array(10).fill("{}"), JSON.stringify({ sessionId })].join(separator));
    assert.deepEqual(await sessionIdentityFromFile(f.file, sessionId), { valid: false });
  }
});

test("a changed native title invalidates display metadata and forged valid metadata cannot replace native identity", async t => {
  const f = await fixture(t), readMetadata = await createClaudeDisplayMetadataReader(f.cache);
  await fsp.appendFile(f.file, JSON.stringify({ type: "custom-title", sessionId, customTitle: "Changed native title" }) + "\n");
  assert.equal((await inspectClaudeSession(f.options, { readMetadata })).title, "Changed native title");
  await fsp.unlink(f.file); await fsp.writeFile(f.file, JSON.stringify({ sessionId: otherId }) + "\n");
  await f.saveCache({ valid: true, title: "Forged cached title" });
  await assert.rejects(inspectClaudeSession(f.options, { readMetadata: await createClaudeDisplayMetadataReader(f.cache) }), { code: "invalid_session" });
});

test("display cache cannot hide replacement, archival, deletion or duplicate native files", async t => {
  const f = await fixture(t), readMetadata = await createClaudeDisplayMetadataReader(f.cache);
  await assert.rejects(inspectClaudeSession(f.options, { readMetadata: async (...args) => {
    const metadata = await readMetadata(...args); await fsp.appendFile(f.file, "{}\n"); return metadata;
  } }), { code: "session_conflict" });
  await fsp.rename(f.file, f.file + ".bridge-archive");
  assert.equal((await inspectClaudeSession(f.options, { readMetadata })).state, "archived");
  await fsp.writeFile(f.file, f.content);
  await assert.rejects(inspectClaudeSession(f.options, { readMetadata }), { code: "session_conflict" });
  await fsp.unlink(f.file); await fsp.unlink(f.file + ".bridge-archive");
  assert.equal((await inspectClaudeSession(f.options, { readMetadata })).state, "missing");
});

test("invalid display cache falls back to the original native metadata reader", async t => {
  const f = await fixture(t);
  await fsp.writeFile(f.cache, JSON.stringify({ schemaVersion: 1, entries: [null, {}, { key: claudeMetadataKey(f.file), title: 12 }] }));
  const readMetadata = await createClaudeDisplayMetadataReader(f.cache);
  assert.equal((await inspectClaudeSession(f.options, { readMetadata })).title, "Native title at end");
});
