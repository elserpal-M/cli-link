import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyProjectRename, createProjectRenameBackup, readProjectRenameSentinel,
  verifyProjectRenameBackup } from "../src/project-rename-backup.mjs";
import { preflightProjectRename } from "../src/project-rename-preflight.mjs";

const change = { fromProject: "source", toProject: "target" };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const panel = ".runtime/panel-state.json", terminals = ".runtime/terminals/", state = "source/project-state.md";
const terminal = terminals + "source/record.json";
const binary = Buffer.from([0, 1, 255, 128, 13, 0, 254]);
const original = new Map([[state, "private source\r\n"], ["source/nested/file.bin", binary], ["source/nested/empty", ""],
  [terminal, '{ "project" : "source" }\r\n'], [panel, "private panel\n"]]);
const freshPlan = () => ({ ...change, directories: ["", terminals].map(parent => ({ from: parent + "source", to: parent + "target" })),
  rewrites: [state, terminal, panel].map(name => ({ path: name, sha256: digest(original.get(name)), content: "migrated " + name })) });

// Independent byte comparison (not just the implementation's own hash check).
async function tree(root) {
  const entries = [];
  for (const item of (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(root, item.name);
    assert.ok(!item.isSymbolicLink());
    entries.push([item.name, item.isDirectory() ? await tree(file) : await readFile(file)]);
  }
  return entries;
}

async function fixture() {
  const parent = await mkdtemp(path.join(os.tmpdir(), "rename-group-"));
  const root = path.join(parent, "data"), backupRoot = path.join(parent, "snapshots"), plan = freshPlan();
  const at = name => path.join(root, name);
  await mkdir(backupRoot);
  for (const name of ["source/nested/empty-folder", terminals + "source", "neighbour"]) await mkdir(at(name), { recursive: true });
  for (const [name, bytes] of original) await writeFile(at(name), bytes);
  await writeFile(at("neighbour/not-mine"), binary);
  const apply = afterStep => applyProjectRename(root, plan, { backupRoot, afterStep });
  return { parent, root, backupRoot, at, plan, apply, read: name => readFile(at(name)) };
}

test("a verified, separately published backup covers every affected byte, shared file and empty directory", async () => {
  const f = await fixture(), before = await tree(f.root);
  const { manifest, backupPath } = await createProjectRenameBackup(f.root, f.plan, f);
  assert.deepEqual(await readdir(f.backupRoot), [manifest.id]);
  assert.deepEqual(await verifyProjectRenameBackup(backupPath), manifest);
  assert.deepEqual(await tree(f.root), before);
  assert.ok(manifest.folders.includes("source/nested/empty-folder"));
  assert.deepEqual(manifest.files.map(row => row.path), [...original.keys()].sort());
  for (const row of manifest.files) {
    const bytes = Buffer.from(original.get(row.path));
    assert.deepEqual(row, { path: row.path, size: bytes.length, sha256: digest(bytes) });
    assert.deepEqual(await readFile(path.join(backupPath, "files", row.path)), bytes);
  }
  assert.doesNotMatch(JSON.stringify(manifest), /private|neighbour|[A-Za-z]:\\\\/);
  const copy = path.join(backupPath, "files/source/nested/file.bin");
  await writeFile(copy, Buffer.alloc(binary.length));
  await assert.rejects(verifyProjectRenameBackup(backupPath), { code: "project_backup_mismatch" });
  await writeFile(copy, binary);
  await writeFile(path.join(backupPath, "files/extra"), "unexpected");
  await assert.rejects(verifyProjectRenameBackup(backupPath), { code: "project_backup_mismatch" });
});

test("the sentinel is visible during migration, blocks mkdir after commit and detects replaced guards", async () => {
  const f = await fixture(), events = [];
  const result = await f.apply(async ({ step, kind, migration, backupPath }) => {
    assert.equal(step, events.push(kind));
    assert.equal((await readProjectRenameSentinel(f.root, migration)).status, "migrating");
    if (step === 1) {
      assert.equal((await verifyProjectRenameBackup(backupPath)).files.length, original.size);
      const dry = await preflightProjectRename(f.root, change);
      assert.ok(dry.blockers.some(row => row.code === "unresolved_project_migration"));
    }
  });
  assert.deepEqual(events, ["migrating", "move", "move", "rewrite", "rewrite", "rewrite"]);
  assert.equal(result.status, "completed");
  assert.equal((await readProjectRenameSentinel(f.root, result.migration)).status, "completed");
  for (const { from } of f.plan.directories) await assert.rejects(mkdir(f.at(from), { recursive: true }));
  for (const { path: name, content } of f.plan.rewrites)
    assert.equal(String(await f.read(name.replace("source/", "target/"))), content);
  assert.deepEqual(await f.read("target/nested/file.bin"), binary);
  assert.deepEqual(await f.read("neighbour/not-mine"), binary);
  await unlink(f.at("source"));
  await mkdir(f.at("source"));
  await assert.rejects(readProjectRenameSentinel(f.root, result.migration), { code: "old_project_recreated" });
});

const sample = freshPlan();
for (let fault = 1; fault <= 1 + sample.directories.length + sample.rewrites.length; fault++) {
  test(`failure at step ${fault} automatically restores the entire pre-migration tree`, async () => {
    const f = await fixture(), before = await tree(f.root);
    let backup;
    await assert.rejects(f.apply(({ step, backupPath }) => {
      backup = backupPath;
      if (step === fault) throw Object.assign(new Error("simulated"), { code: "injected" });
    }), { code: "injected", rolledBack: true, steps: fault });
    assert.deepEqual(await tree(f.root), before);
    const manifest = await verifyProjectRenameBackup(backup);
    for (const row of manifest.files) assert.equal(digest(await f.read(row.path)), row.sha256);
  });
}

test("rollback removes its journal parents even when the input had no runtime directory", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "rename-bare-"));
  const data = path.join(parent, "root"), backupRoot = path.join(parent, "snapshots");
  await mkdir(path.join(data, "source"), { recursive: true });
  await mkdir(backupRoot);
  const plan = { ...change, directories: [{ from: "source", to: "target" }] };
  await assert.rejects(applyProjectRename(data, plan, { backupRoot, afterStep({ kind }) {
    if (kind === "move") throw new Error("stop");
  } }), { rolledBack: true });
  assert.deepEqual(await readdir(data), ["source"]);
});

test("stale input, case collisions, blocked plans and path escapes never start a transaction", async () => {
  const f = await fixture();
  for (const override of [{ blockers: [{ code: "unsafe" }] }, { directories: [{ from: "neighbour", to: "target" }] },
    { directories: [...f.plan.directories, f.plan.directories[0]] }, { rewrites: [...f.plan.rewrites, f.plan.rewrites[0]] },
    ...["../outside", "source/../neighbour", "source/sub\\..\\escape", "source/x:stream", "neighbour/not-mine", f.at("source")]
      .map(name => ({ rewrites: [{ ...f.plan.rewrites[0], path: name }] }))]) {
    await assert.rejects(applyProjectRename(f.root, { ...f.plan, ...override }, f), { code: "invalid_project_rename_plan" });
  }
  await assert.rejects(applyProjectRename(f.root, f.plan, { backupRoot: f.at("source") }), { code: "unsafe_project_path" });
  await writeFile(f.at(state), "different\r\n");
  await assert.rejects(f.apply(), { code: "project_rename_source_changed" });
  await mkdir(f.at("TARGET"));
  await assert.rejects(f.apply(), { code: "target_project_exists" });
  assert.deepEqual(await readdir(f.backupRoot), []);
});

test("linked ancestors, nested junctions, hard links and redirected backup roots are refused", async () => {
  const f = await fixture();
  const alias = path.join(f.parent, "alias");
  await symlink(f.root, alias, "junction");
  await assert.rejects(applyProjectRename(alias, f.plan, f), { code: "unsafe_project_path" });
  const backupAlias = path.join(f.parent, "linked-snapshots");
  await symlink(f.backupRoot, backupAlias, "junction");
  await assert.rejects(applyProjectRename(f.root, f.plan, { backupRoot: backupAlias }), { code: "unsafe_project_path" });
  await symlink(f.backupRoot, f.at("source/nested/redirect"), "junction");
  await assert.rejects(f.apply(), { code: "unsafe_project_path" });
  await unlink(f.at("source/nested/redirect"));
  await link(f.at("neighbour/not-mine"), f.at("source/nested/hard"));
  await assert.rejects(f.apply(), { code: "unsafe_project_path" });
  assert.deepEqual(await readdir(f.backupRoot), []);
  assert.deepEqual(await f.read("neighbour/not-mine"), binary);
});

test("a writer replacing a guard is never overwritten or reported as a clean rollback", async () => {
  const f = await fixture();
  await assert.rejects(f.apply(async ({ step }) => {
    if (step !== 2) return;
    await unlink(f.at("source"));
    await mkdir(f.at("source"));
    await writeFile(f.at("source/foreign"), binary);
    throw new Error("stop");
  }), { code: "project_rollback_failed", rolledBack: false });
  assert.deepEqual(await f.read("source/foreign"), binary);
  assert.deepEqual(await f.read("target/nested/file.bin"), binary);
});

test("damaged backup bytes cannot be silently installed during rollback", async () => {
  const f = await fixture();
  await assert.rejects(f.apply(async ({ kind, backupPath }) => {
    if (kind !== "rewrite") return;
    await writeFile(path.join(backupPath, "files", state), "corrupted");
    throw new Error("stop");
  }), { code: "project_rollback_failed", rolledBack: false });
  assert.notEqual(String(await f.read("target/project-state.md")), "corrupted");
});

test("a standalone snapshot needs no rewrites and verification refuses a redirected copy or edited manifest", async () => {
  const f = await fixture();
  const { manifest, backupPath } = await createProjectRenameBackup(f.root, { ...change, directories: f.plan.directories }, f);
  assert.ok(manifest.files.some(row => row.path === terminal));
  assert.ok(!manifest.files.some(row => row.path === panel));
  const manifestFile = path.join(backupPath, "manifest.json");
  await writeFile(manifestFile, JSON.stringify({ ...manifest, directories: [{ from: "../escape", to: "target" }] }));
  await assert.rejects(verifyProjectRenameBackup(backupPath), { code: "project_backup_mismatch" });
  await writeFile(manifestFile, JSON.stringify(manifest));
  await symlink(f.at("neighbour"), path.join(backupPath, "files/source/unexpected"), "junction");
  await assert.rejects(verifyProjectRenameBackup(backupPath), { code: "unsafe_project_path" });
  assert.deepEqual(await f.read("neighbour/not-mine"), binary);
});
