import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs, { mkdir, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { makePackage, snapshot, temporary } from "../fixtures/portable-package.mjs";
import { createGeminiExtension } from "../src/portable-gemini.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { validateRelease } from "../src/portable-release.mjs";
import { writeJson } from "../src/portable-state.mjs";

async function installation(t) {
  const root = await temporary(t);
  const state = path.join(root, "state");
  const folder = path.join(root, "CLI-Link-Gemini");
  const backup = path.join(state, "gemini-previous");
  await mkdir(state);
  await mkdir(path.join(root, "releases"));
  async function release(n, contents = n) {
    const build = await temporary(t);
    const name = "app/extensions/superassistant";
    if (contents) {
      const ext = path.join(build, "payload", name);
      await mkdir(path.join(ext, "assets"), { recursive: true });
      await writeJson(path.join(ext, "manifest.json"), { version: "1.0.0" });
      await writeFile(path.join(ext, "assets", contents + ".js"), String(contents));
    }
    await makePackage(build, n + ".0.0");
    const { pointer } = await validateRelease(build, JSON.parse(await fs.readFile(path.join(build, "active.json"), "utf8")));
    const relative = "releases/" + pointer.releaseId;
    await rename(path.join(build, relative), path.join(root, relative));
    await writeJson(path.join(root, "active.json"), pointer);
    const source = path.join(root, relative, name);
    const run = createGeminiExtension(root, await validateRelease(root, pointer));
    const status = () => run({ action: "status" });
    const prepare = async () => run({ action: "prepare", revision: (await status()).revision });
    return { run, status, prepare, source };
  }
  return { root, state, folder, backup, release };
}

test("Gemini keeps one stable path, a single verified rollback and no stale files", async t => {
  const { root, folder, state, backup, release } = await installation(t);
  assert.equal((await release(1, null)).run, null);
  const one = await release(2);
  const initial = await one.status();
  assert.equal(initial.ready, false);
  assert.equal(initial.folder, folder);
  assert.deepEqual(await readdir(state), []);
  const ready = await one.prepare();
  assert.equal(ready.ready, true);
  assert.equal(ready.update, false);
  assert.equal(ready.rollback, false);
  const before = await snapshot(root);
  assert.deepEqual(await one.prepare(), ready);
  assert.deepEqual(await snapshot(root), before);
  const same = await release(3, 2);
  assert.equal((await same.status()).update, false);
  await assert.rejects(one.status(), { code: "release_changed" });
  const two = await release(4);
  assert.equal((await two.status()).update, true);
  await two.prepare();
  const three = await release(5);
  const seen = await three.status();
  const updated = await three.prepare();
  assert.equal(updated.rollback, true);
  assert.deepEqual(await snapshot(folder), await snapshot(three.source));
  assert.deepEqual(await snapshot(backup), await snapshot(two.source));
  await assert.rejects(three.run({ action: "rollback", revision: seen.revision }), { code: "release_changed" });
  const reverted = await three.run({ action: "rollback", revision: updated.revision });
  assert.equal(reverted.folder, folder);
  assert.equal(reverted.rollback, false);
  assert.equal(reverted.update, true);
  assert.deepEqual(await snapshot(folder), await snapshot(two.source));
  assert.deepEqual(await readdir(state), ["gemini-extension.json"]);
  assert.deepEqual(await three.prepare(), updated);
});

test("Gemini refuses a foreign directory, local changes, altered package, backup and junctions", async t => {
  const { folder, backup, release } = await installation(t);
  const first = await release(1);
  const init = await first.status();
  await mkdir(folder);
  const changed = { code: "gemini_folder_changed" };
  await assert.rejects(first.run({ action: "prepare", revision: init.revision }), changed);
  await fs.rmdir(folder);
  await symlink(first.source, folder, "junction");
  await assert.rejects(first.status(), changed);
  await fs.unlink(folder);
  await first.prepare();
  const second = await release(2);
  const revision = (await second.status()).revision;
  const apply = () => second.run({ action: "prepare", revision });
  const custom = path.join(folder, "custom");
  await mkdir(custom);
  await assert.rejects(apply(), changed);
  await fs.rmdir(custom);
  await symlink(first.source, custom, "junction");
  await assert.rejects(apply(), changed);
  await fs.unlink(custom);
  await writeFile(path.join(folder, "assets/1.js"), "edit");
  await assert.rejects(apply(), changed);
  assert.equal(await fs.readFile(path.join(folder, "assets/1.js"), "utf8"), "edit");
  await writeFile(path.join(folder, "assets/1.js"), "1");
  await writeFile(path.join(second.source, "assets/2.js"), "changed");
  await assert.rejects(apply(), changed);
  assert.deepEqual(await snapshot(folder), await snapshot(first.source));
  await writeFile(path.join(second.source, "assets/2.js"), "2");
  const saved = await apply();
  await writeFile(path.join(backup, "note"), "keep");
  await assert.rejects(second.run({ action: "rollback", revision: saved.revision }), changed);
  assert.deepEqual(await snapshot(folder), await snapshot(second.source));
  assert.equal(await fs.readFile(path.join(backup, "note"), "utf8"), "keep");
});

test("Gemini shares the update lock and restores both folders if saving the receipt fails", async t => {
  const { root, state, release } = await installation(t);
  const one = await release(1);
  await one.prepare();
  const two = await release(2);
  const updated = await two.prepare();
  const three = await release(3);
  const revision = (await three.status()).revision;
  const unlock = await acquireDirectoryLock(path.join(state, "update.lock"));
  try { await assert.rejects(three.run({ action: "prepare", revision }), { code: "LOCK_BUSY" }); }
  finally { await unlock(); }
  const before = await snapshot(root);
  const original = fs.rename;
  const stub = t.mock.method(fs, "rename", async (from, to) => {
    if (to === path.join(state, "gemini-extension.json")) throw new Error("receipt unavailable");
    return original(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (const action of ["prepare", "rollback"]) {
      await assert.rejects(three.run({ action, revision }), /receipt unavailable/);
      assert.deepEqual(await snapshot(root), before);
    }
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(updated.rollback, true);
  assert.equal((await three.status()).revision, revision);
});

// Use a separate process so abrupt exit also leaves the real installation
// lock behind. Do not add fault injection switches to the shipped host.
async function interrupt(root, action, point) {
  const script = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import path from "node:path";
    import { createGeminiExtension } from "${new URL("../src/portable-gemini.mjs", import.meta.url)}";
    import { readJson, validateRelease } from "${new URL("../src/portable-release.mjs", import.meta.url)}";
    const [root, action, point] = process.argv.slice(1);
    const release = await validateRelease(root, await readJson(path.join(root, "active.json")));
    const manage = createGeminiExtension(root, release);
    const revision = action === "status" ? undefined : (await manage({ action: "status" })).revision;
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (path.relative(root, to).split(path.sep).join("/") === point) process.exit(42);
    };
    syncBuiltinESMExports();
    await manage({ action, revision });
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, root, action, point],
    { windowsHide: true, timeout: 30000 }), { code: 42 });
}

test("Gemini reconciles every interrupted directory move against the saved receipt", async t => {
  const journal = "state/gemini-switch", receipt = "state/gemini-extension.json";
  const installed = "CLI-Link-Gemini", backup = "state/gemini-previous", retired = journal + "/retired";
  for (const [mode, points] of [
    ["first", [journal, installed, receipt]],
    ["update", [journal, retired, backup, installed, receipt]],
    ["rollback", [journal, retired, installed, receipt]],
  ]) {
    for (const point of points) await t.test(mode + " after " + point, async sub => {
      const { root, state, release, folder, backup } = await installation(sub);
      const one = await release(1);
      if (mode !== "first") await one.prepare();
      const two = await release(2);
      if (mode !== "first") await two.prepare();
      const three = await release(3);
      const action = mode === "rollback" ? "rollback" : "prepare";
      const before = await three.status();
      // Reclaiming an exited owner's lock uses the shared SQLite lock file.
      // Seed the empty file so the full before/after snapshot still checks it.
      await writeFile(path.join(state, ".cli-link-recovery.sqlite"), "");
      const files = await snapshot(root);
      await interrupt(root, action, point);
      assert.ok((await readdir(state)).includes("update.lock"));
      const result = await three.status();
      assert.equal(result.recovered, true);
      const stable = await three.status();
      assert.deepEqual(result, { ...stable, recovered: true });
      if (point !== receipt) {
        assert.deepEqual(stable, before);
        assert.deepEqual(await snapshot(root), files);
        await three.run({ action, revision: stable.revision });
      }
      assert.deepEqual(await snapshot(folder), await snapshot(action === "rollback" ? one.source : three.source));
      if (mode === "update") assert.deepEqual(await snapshot(backup), await snapshot(two.source));
      assert.deepEqual((await readdir(state)).sort(), mode === "update"
        ? [".cli-link-recovery.sqlite", "gemini-extension.json", "gemini-previous"]
        : [".cli-link-recovery.sqlite", "gemini-extension.json"]);
    });
  }
});

test("Gemini preserves unexpected edits and can resume a second interruption during recovery", async t => {
  const { root, state, release, folder, backup } = await installation(t);
  await (await release(1)).prepare();
  await (await release(2)).prepare();
  const three = await release(3);
  await writeFile(path.join(state, ".cli-link-recovery.sqlite"), "");
  const before = await snapshot(root);
  await interrupt(root, "prepare", "CLI-Link-Gemini");
  const pending = path.join(state, "gemini-switch");
  const edit = path.join(backup, "note.txt");
  await writeFile(edit, "keep");
  await assert.rejects(three.status(), { code: "gemini_folder_changed" });
  assert.equal(await fs.readFile(edit, "utf8"), "keep");
  assert.deepEqual(await snapshot(folder), await snapshot(three.source));
  await fs.unlink(edit);
  const link = path.join(pending, "unknown");
  await symlink(three.source, link, "junction");
  await assert.rejects(three.status(), { code: "gemini_folder_changed" });
  await fs.unlink(link);
  await interrupt(root, "status", "state/gemini-switch/next");
  await assert.rejects(three.run({ action: "prepare", revision: "0".repeat(64) }), { code: "release_changed" });
  assert.deepEqual(await snapshot(root), before);
});
