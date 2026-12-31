import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listRecoveryCatalog } from "../src/recovery-catalog.mjs";

const sessionId = "22222222-2222-4222-8222-222222222222";
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-catalog-cache-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  const claudeHome = path.join(root, "claude"), folder = path.join(claudeHome, "projects/project");
  await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, sessionId + ".jsonl"), cacheFile = path.join(root, "display/catalog.json");
  const content = [JSON.stringify({ sessionId, cwd: "SYNTHETIC_PROJECT" }),
    JSON.stringify({ type: "custom-title", sessionId, customTitle: "Manual title before transcript" }),
    JSON.stringify({ type: "assistant", text: "PRIVATE_SYNTHETIC_BODY".repeat(10000) }),
    JSON.stringify({ type: "ai-title", sessionId, aiTitle: "AI title at the end" })].join("\n") + "\n";
  await fs.writeFile(file, content);
  return { root, file, content, cacheFile, deps: { claudeHome, claudeMetadataCacheFile: cacheFile },
    read: () => listRecoveryCatalog({ client: "claude" }, { claudeHome, claudeMetadataCacheFile: cacheFile }) };
}
async function freshReader(f, { nativeRead = false } = {}) {
  const code = `import fs from 'node:fs';import fsp from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
    let streams=0;const original=fs.createReadStream;fs.createReadStream=function(...args){streams++;return original.apply(this,args)};syncBuiltinESMExports();
    const {listRecoveryCatalog}=await import(${JSON.stringify(new URL("../src/recovery-catalog.mjs", import.meta.url).href)});
    const result=await listRecoveryCatalog({client:'claude'},${JSON.stringify(f.deps)});const catalogStreams=streams;
    if(${nativeRead}){const {sessionMetadataFromFile}=await import(${JSON.stringify(new URL("../src/claude-history.mjs", import.meta.url).href)});
      const info=await fsp.lstat(${JSON.stringify(f.file)});await sessionMetadataFromFile(${JSON.stringify(f.file)},${JSON.stringify(sessionId)},[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs].join(':'));}
    console.log(JSON.stringify({result,catalogStreams,streams}));`;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", code], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "", errors = "";
  child.stdout.on("data", value => output += value); child.stderr.on("data", value => errors += value);
  const exit = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  assert.equal(exit, 0, errors); return JSON.parse(output);
}

test("a new host reuses exact native title metadata without reading or retaining transcript bodies", async t => {
  const f = await fixture(t), first = await f.read();
  assert.equal(first.sessions[0].title, "Manual title before transcript");
  const stored = await fs.readFile(f.cacheFile, "utf8"), before = await fs.stat(f.cacheFile);
  assert.doesNotMatch(stored, /PRIVATE_SYNTHETIC_BODY|assistant|text|AI title at the end/);
  assert.ok(Buffer.byteLength(stored) < 1500);
  const fresh = await freshReader(f, { nativeRead: true });
  assert.deepEqual(fresh.result, first); assert.equal(fresh.catalogStreams, 0);
  assert.equal(fresh.streams, 1, "catalog cache must not seed the native action/identity reader");
  assert.equal((await fs.stat(f.cacheFile)).mtimeMs, before.mtimeMs, "unchanged metadata does not rewrite the cache");
  assert.equal(await fs.readFile(f.file, "utf8"), f.content);
});

test("renames, file replacement and disappearance invalidate the display cache", async t => {
  const f = await fixture(t); await f.read();
  await fs.appendFile(f.file, JSON.stringify({ type: "custom-title", sessionId, customTitle: "Renamed native conversation" }) + "\n");
  const renamed = await freshReader(f);
  assert.equal(renamed.catalogStreams, 1); assert.equal(renamed.result.sessions[0].title, "Renamed native conversation");
  await fs.unlink(f.file);
  await fs.writeFile(f.file, JSON.stringify({ sessionId: "33333333-3333-4333-8333-333333333333" }) + "\n");
  const replaced = await freshReader(f); assert.equal(replaced.catalogStreams, 1); assert.deepEqual(replaced.result.sessions, []);
  await fs.rename(f.file, f.file + ".bridge-archive");
  assert.deepEqual((await freshReader(f)).result.sessions, []);
  assert.deepEqual(JSON.parse(await fs.readFile(f.cacheFile, "utf8")).entries, []);
});

test("malformed or unavailable display caches fall back to native discovery", async t => {
  const f = await fixture(t); await fs.mkdir(path.dirname(f.cacheFile));
  await fs.writeFile(f.cacheFile, JSON.stringify({ schemaVersion: 1, entries: [null, {}, { key: "invalid" }] }));
  assert.equal((await freshReader(f)).result.sessions[0].title, "Manual title before transcript");
  await fs.unlink(f.cacheFile); await fs.mkdir(f.cacheFile);
  const unavailable = await freshReader(f);
  assert.equal(unavailable.catalogStreams, 1); assert.equal(unavailable.result.sources[0].available, true);
  assert.equal(unavailable.result.sessions[0].title, "Manual title before transcript");
  assert.equal(await fs.readFile(f.file, "utf8"), f.content);
});
