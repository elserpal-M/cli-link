import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTask, createWorkflow, getTask, prepareTaskWorkspace } from "../src/workflow.mjs";
import { snapshotWorkspace } from "../src/worker.mjs";

function git(cwd, ...args) {
  const result = spawnSync("git", ["-c", "core.longpaths=true", "-C", cwd, ...args], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const commit = cwd => git(cwd, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid",
  "-c", "maintenance.auto=false", "commit", "-qm", "Synthetic baseline");

async function fixture(t) {
  const parent = path.resolve(os.tmpdir()), directory = await mkdtemp(path.join(parent, "bridge-git-boundary-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), parent);
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, root: path.join(directory, "shared"), project: "desktop-fixture" };
}

test("long Windows Git metadata and file paths survive preparation, stage, commit and snapshots without config changes", { skip: process.platform !== "win32" }, async t => {
  const { directory, root, project } = await fixture(t);
  const source = path.join(directory, "s".repeat(Math.max(8, 150 - directory.length)));
  const relative = path.join("nested-" + "n".repeat(60), "child-" + "c".repeat(60), "tracked.txt");
  await mkdir(path.dirname(path.join(source, relative)), { recursive: true });
  await writeFile(path.join(source, relative), "baseline\n");
  git(source, "init", "--quiet");
  git(source, "config", "core.longpaths", "false");
  git(source, "config", "core.autocrlf", "false");
  git(source, "add", "."); commit(source);
  const sourceConfig = await readFile(path.join(source, ".git", "config"));
  const workflow = await createWorkflow(root, { project, title: "Deep metadata", goal: "Preserve exact code snapshots", cwd: source });
  const task = await prepareTaskWorkspace(root, { project, taskId: workflow.implementation.id });
  assert.ok(git(task.cwd, "rev-parse", "--absolute-git-dir").length > 220, "exercise Git's explicit GIT_DIR limit");
  const tracked = path.join(task.cwd, relative);
  assert.ok(tracked.length > 260);
  assert.equal(await readFile(tracked, "utf8"), "baseline\n");
  assert.equal(git(task.cwd, "status", "--porcelain=v1"), "");
  const initial = await snapshotWorkspace(task);
  await writeFile(tracked, "changed once\n");
  const changed = await snapshotWorkspace(task);
  assert.notEqual(changed, initial);
  await writeFile(tracked, "changed twice\n");
  assert.notEqual(await snapshotWorkspace(task), changed, "read contents rather than falsely reporting a missing tracked file");
  const again = await prepareTaskWorkspace(root, { project, taskId: task.id });
  assert.equal(again.revision, task.revision);
  assert.equal(await readFile(tracked, "utf8"), "changed twice\n", "registered worktree edits survive reuse");
  assert.match(git(task.cwd, "status", "--porcelain=v1"), /^M /);
  git(task.cwd, "add", ".");
  assert.match(git(task.cwd, "diff", "--cached", task.baseCommit), /changed twice/);
  commit(task.cwd);
  assert.notEqual(git(task.cwd, "rev-parse", "HEAD"), task.baseCommit);
  const untracked = path.join(path.dirname(tracked), "untracked.txt");
  await writeFile(untracked, "first\n");
  const firstUntracked = await snapshotWorkspace(task);
  await writeFile(untracked, "second\n");
  assert.notEqual(await snapshotWorkspace(task), firstUntracked, "long untracked file contents participate in the snapshot");
  assert.deepEqual(await readFile(path.join(source, ".git", "config")), sourceConfig);
  assert.equal(git(source, "status", "--porcelain=v1"), "");
  assert.equal((await getTask(root, project, task.id)).attempts, 0);
});

test("an unrecorded partial checkout cannot be accepted or overwrite its files on retry", async t => {
  const { directory, root, project } = await fixture(t), source = path.join(directory, "source");
  await mkdir(source); await writeFile(path.join(source, "tracked.txt"), "baseline\n");
  git(source, "init", "--quiet"); git(source, "add", "."); commit(source);
  const task = await createTask(root, { project, taskId: "partial", title: "Interrupted setup", goal: "Preserve partial files", cwd: source });
  const workspace = path.join(root, ".workspaces", project + "-" + task.workflowId);
  await mkdir(path.dirname(workspace), { recursive: true });
  git(source, "worktree", "add", "--no-checkout", "--detach", workspace, "HEAD");
  const note = path.join(workspace, "user-note.txt"); await writeFile(note, "Keep this work\n");
  const before = await getTask(root, project, task.id);
  await assert.rejects(prepareTaskWorkspace(root, { project, taskId: task.id }), /initialization is incomplete or contains unrecorded changes/);
  assert.deepEqual(await getTask(root, project, task.id), before);
  assert.equal(await readFile(note, "utf8"), "Keep this work\n");
  await assert.rejects(readFile(path.join(workspace, "tracked.txt")), { code: "ENOENT" });
});
