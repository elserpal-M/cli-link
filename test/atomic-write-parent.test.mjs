import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { atomicWrite } from "../src/store.mjs";

const native = { mkdir: fs.mkdir, writeFile: fs.writeFile, rename: fs.rename };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-atomic-parent-"));
  t.after(async () => {
    Object.assign(fs, native); syncBuiltinESMExports();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test("existing destinations replace atomically without changing their parent", async t => {
  const root = await fixture(t), file = path.join(root, "state.json");
  await fs.writeFile(file, "old");
  fs.mkdir = async () => { assert.fail("an existing parent does not require another directory operation"); };
  fs.rename = async (source, target) => {
    assert.equal(target, file);
    assert.equal(await fs.readFile(file, "utf8"), "old");
    assert.equal(await fs.readFile(source, "utf8"), "new");
    return native.rename(source, target);
  };
  syncBuiltinESMExports();
  await atomicWrite(file, "new", { mode: 0o600 });
  assert.equal(await fs.readFile(file, "utf8"), "new");
  assert.deepEqual(await fs.readdir(root), ["state.json"]);
});

test("missing nested parents are created and concurrent first writes remain complete", async t => {
  const root = await fixture(t), folder = path.join(root, "nested", "states");
  await Promise.all(Array.from({ length: 4 }, (_, i) => atomicWrite(path.join(folder, `${i}.json`), `value-${i}`, { mode: 0o600 })));
  for (let i = 0; i < 4; i++) assert.equal(await fs.readFile(path.join(folder, `${i}.json`), "utf8"), `value-${i}`);
  assert.equal((await fs.readdir(folder)).length, 4);
});

test("write permissions do not trigger parent repair or replace the saved value", async t => {
  const root = await fixture(t), file = path.join(root, "state.json");
  await fs.writeFile(file, "saved");
  for (const code of ["EPERM", "EACCES", "EEXIST"]) {
    let calls = 0;
    fs.mkdir = async () => { assert.fail("permission and exclusive-create errors cannot repair a parent"); };
    fs.writeFile = async () => { calls++; throw Object.assign(new Error("Synthetic write failure"), { code }); };
    syncBuiltinESMExports();
    await assert.rejects(atomicWrite(file, "replacement"), { code });
    assert.equal(calls, 1);
    assert.equal(await fs.readFile(file, "utf8"), "saved");
  }
});

test("a parent removed again after repair fails once without leaving temporary data", async t => {
  const root = await fixture(t), folder = path.join(root, "missing"), file = path.join(folder, "state.json");
  let repairs = 0, writes = 0;
  fs.writeFile = async (...args) => { writes++; return native.writeFile(...args); };
  fs.mkdir = async (...args) => { repairs++; const result = await native.mkdir(...args); await fs.rmdir(folder); return result; };
  syncBuiltinESMExports();
  await assert.rejects(atomicWrite(file, "new"), { code: "ENOENT" });
  assert.equal(repairs, 1); assert.equal(writes, 2);
  assert.deepEqual(await fs.readdir(root), []);
});
