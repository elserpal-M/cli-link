import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaudeHistoryError, migrateClaudeHistory, prepareClaudeHistory } from "../src/claude-history.mjs";

async function fixture(t) {
  const temporaryRoot = await realpath(os.tmpdir());
  const directory = await mkdtemp(path.join(temporaryRoot, "bridge-claude-history-"));
  t.after(async () => {
    const relative = path.relative(temporaryRoot, directory);
    assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
    await rm(directory, { recursive: true, force: true });
  });
  const userHomeDirectory = path.join(directory, "profile");
  const homeDirectory = path.join(directory, "cli", "one");
  const ccsSettingsPath = path.join(userHomeDirectory, ".cc-switch", "settings.json");
  const options = { userHomeDirectory, homeDirectory, ccsSettingsPath, platform: process.platform };
  const projects = path.join(homeDirectory, "projects");
  const shared = path.join(userHomeDirectory, ".claude", "projects");
  const backup = projects + ".bridge-backup";
  const put = async (file, content) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  const exists = async (file) => lstat(file).then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error));
  const prepare = (extra = {}) => prepareClaudeHistory({ ...options, ...extra });
  const migrate = (extra = {}) => migrateClaudeHistory({ ...options, cliStopped: true, ...extra });
  return { directory, options, projects, shared, backup, put, exists, prepare, migrate };
}
const code = (expected) => (error) => error instanceof ClaudeHistoryError && error.code === expected;
const linkDirectory = (source, destination) => symlink(source, destination, process.platform === "win32" ? "junction" : "dir");

test("new homes share projects while configuration, hooks and command history remain independent", async (t) => {
  const item = await fixture(t);
  const settingsPath = path.join(item.options.homeDirectory, "settings.json");
  const historyPath = path.join(item.options.homeDirectory, "history.jsonl");
  const identityPath = path.join(item.options.homeDirectory, ".claude.json");
  const globalSettings = path.join(item.options.userHomeDirectory, ".claude", "settings.json");
  const independent = '{"hooks":{"Stop":[]},"env":{"SYNTHETIC_KEY":"local-only"}}\n';
  const global = '{"env":{"SYNTHETIC_KEY":"global-only"}}\n';
  await item.put(settingsPath, independent);
  await item.put(globalSettings, global);
  await item.put(historyPath, "local input history");
  await item.put(identityPath, "local native identity");
  const environment = { ...process.env };
  assert.equal((await item.prepare()).status, "linked");
  assert.ok((await lstat(item.projects)).isSymbolicLink());
  assert.equal(await realpath(item.projects), await realpath(item.shared));
  await item.put(path.join(item.projects, "project", "session.jsonl"), "synthetic conversation bytes");
  assert.equal(await readFile(path.join(item.shared, "project", "session.jsonl"), "utf8"), "synthetic conversation bytes");
  assert.equal(await readFile(settingsPath, "utf8"), independent);
  assert.equal(await readFile(globalSettings, "utf8"), global);
  assert.equal(await readFile(historyPath, "utf8"), "local input history");
  assert.equal(await readFile(identityPath, "utf8"), "local native identity");
  assert.deepEqual({ ...process.env }, environment);
  assert.equal((await item.prepare()).status, "shared");
});

test("the exact CCS override is used, including trimmed home-relative paths", async (t) => {
  const item = await fixture(t);
  const custom = path.join(item.directory, "custom claude");
  await item.put(item.options.ccsSettingsPath, JSON.stringify({ claudeConfigDir: " " + custom + " ",
    claude_config_dir: "ignored", historyRoot: "ignored" }));
  const first = await item.prepare();
  assert.equal(first.sharedProjectsDirectory, path.join(custom, "projects"));
  assert.equal(await item.exists(item.shared), false);
  await item.put(item.options.ccsSettingsPath, JSON.stringify({ claudeConfigDir: "~\\another-claude" }));
  const second = await item.prepare({ homeDirectory: path.join(item.directory, "cli", "two") });
  assert.equal(second.sharedProjectsDirectory, path.join(item.options.userHomeDirectory, "another-claude", "projects"));
});

test("invalid CCS settings fail without exposing their contents or creating history", async (t) => {
  const item = await fixture(t);
  for (const content of ["private-synthetic-invalid-json", "[]", '{"claudeConfigDir":42}', '{"claudeConfigDir":"relative/path"}']) {
    await item.put(item.options.ccsSettingsPath, content);
    await assert.rejects(item.prepare(), (error) => {
      assert.ok(error instanceof ClaudeHistoryError);
      assert.doesNotMatch(error.message, /private-synthetic-invalid-json/);
      return true;
    });
    assert.equal(await item.exists(item.projects), false);
    assert.equal(await item.exists(item.shared), false);
  }
});

test("empty old directories can be linked; a native shared root stays unchanged", async (t) => {
  const item = await fixture(t);
  const native = await item.prepare({ homeDirectory: path.dirname(item.shared) });
  assert.equal(native.status, "shared");
  assert.equal((await lstat(item.shared)).isSymbolicLink(), false);
  await mkdir(item.projects, { recursive: true });
  assert.equal((await item.prepare()).status, "linked");
  assert.equal((await item.prepare({ homeDirectory: path.dirname(item.shared) })).status, "shared");
});

test("a preexisting link to a different root is never replaced", async (t) => {
  const item = await fixture(t);
  const other = path.join(item.directory, "other-projects");
  await mkdir(other, { recursive: true });
  await mkdir(item.options.homeDirectory, { recursive: true });
  await linkDirectory(other, item.projects);
  await assert.rejects(item.prepare(), code("history_link_conflict"));
  assert.equal(await realpath(item.projects), await realpath(other));
  assert.equal(await item.exists(item.shared), false);
});

for (const action of ["prepare", "migrate"]) test(action + " recreates only the empty configured target of an existing dangling junction", async (t) => {
  const item = await fixture(t);
  const relativeSession = path.join("project", "deleted-session.jsonl");
  await item.put(path.join(item.projects, relativeSession), "old session retained only in backup");
  await item.migrate();
  const originalTarget = await readlink(item.projects);
  const removedRoot = path.join(item.directory, "removed-shared-projects");
  for (const filename of [item.shared, removedRoot]) {
    const relative = path.relative(item.directory, path.resolve(filename));
    assert.ok(relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  }
  await rename(item.shared, removedRoot);
  assert.equal(await item.exists(item.shared), false);
  const state = await item[action]();
  assert.equal(state.status, "shared");
  assert.equal(state.backupDirectory, item.backup);
  assert.equal(await readlink(item.projects), originalTarget);
  assert.equal(await realpath(item.projects), await realpath(item.shared));
  assert.deepEqual(await readdir(item.shared), []);
  assert.equal(await item.exists(path.join(item.shared, relativeSession)), false);
  assert.equal(await readFile(path.join(item.backup, relativeSession), "utf8"), "old session retained only in backup");
  assert.equal(await readFile(path.join(removedRoot, relativeSession), "utf8"), "old session retained only in backup");
  await item.put(path.join(item.projects, "new-project", "new-session.jsonl"), "new session");
  assert.equal(await readFile(path.join(item.shared, "new-project", "new-session.jsonl"), "utf8"), "new session");
  assert.equal(await item.exists(path.join(item.backup, "new-project")), false);
});

test("a dangling junction to a different target is neither retargeted nor recreated", async (t) => {
  const item = await fixture(t);
  const other = path.join(item.directory, "unconfigured-missing-projects");
  await mkdir(item.options.homeDirectory, { recursive: true });
  await linkDirectory(other, item.projects);
  const originalTarget = await readlink(item.projects);
  for (const action of ["prepare", "migrate"]) {
    await assert.rejects(item[action](), code("history_link_conflict"));
    assert.equal(await readlink(item.projects), originalTarget);
    assert.equal(await item.exists(item.shared), false);
    assert.equal(await item.exists(other), false);
  }
});

test("a configured target that is itself a dangling junction does not authorize rebuilding its unknown destination", async (t) => {
  const item = await fixture(t);
  const other = path.join(item.directory, "unknown-missing-projects");
  await mkdir(item.options.homeDirectory, { recursive: true });
  await mkdir(path.dirname(item.shared), { recursive: true });
  await linkDirectory(other, item.shared);
  await linkDirectory(item.shared, item.projects);
  const originalTarget = await readlink(item.projects);
  const nestedTarget = await readlink(item.shared);
  for (const action of ["prepare", "migrate"]) {
    await assert.rejects(item[action](), code("history_path_conflict"));
    assert.equal(await readlink(item.projects), originalTarget);
    assert.equal(await readlink(item.shared), nestedTarget);
    assert.equal(await item.exists(other), false);
  }
});

test("deleting a session from existing shared history never restores its backup during prepare or migration", async (t) => {
  const item = await fixture(t);
  const relativeSession = path.join("project", "deleted-session.jsonl");
  await item.put(path.join(item.projects, relativeSession), "backup session");
  await item.migrate();
  await unlink(path.join(item.shared, relativeSession));
  for (const action of ["prepare", "migrate"]) {
    assert.equal((await item[action]()).status, "shared");
    assert.equal(await item.exists(path.join(item.shared, relativeSession)), false);
    assert.equal(await readFile(path.join(item.backup, relativeSession), "utf8"), "backup session");
  }
});

test("independent history requires explicit stopped-CLI migration and remains untouched by preparation", async (t) => {
  const item = await fixture(t);
  const original = path.join(item.projects, "project", "original.jsonl");
  await item.put(original, "retained");
  await assert.rejects(item.prepare(), code("history_migration_required"));
  await assert.rejects(migrateClaudeHistory(item.options), code("history_cli_not_stopped"));
  assert.equal(await readFile(original, "utf8"), "retained");
  assert.equal(await item.exists(item.shared), false);
  assert.equal(await item.exists(item.backup), false);
});

test("migration preserves conversations, sidecars and automatic memory with one shared writable copy", async (t) => {
  const item = await fixture(t);
  const originals = [
    ["project/one.jsonl", Buffer.from([0, 255, 10, 42])],
    ["project/one/subagents/agent-a.jsonl", Buffer.from("synthetic sidecar")],
    ["project/memory/MEMORY.md", Buffer.from("synthetic project memory")],
    ["project/sessions-index.json", Buffer.from("synthetic index")]
  ];
  for (const [name, content] of originals) await item.put(path.join(item.projects, name), content);
  await item.put(path.join(item.shared, "project", "one.jsonl"), originals[0][1]);
  await item.put(path.join(item.shared, "unrelated", "keep.jsonl"), "unrelated retained");
  const state = await item.migrate();
  assert.equal(state.status, "migrated");
  assert.equal(state.backupDirectory, item.backup);
  assert.equal(await realpath(item.projects), await realpath(item.shared));
  for (const [name, content] of originals) {
    assert.deepEqual(await readFile(path.join(item.shared, name)), content);
    assert.deepEqual(await readFile(path.join(item.backup, name)), content);
  }
  await item.put(path.join(item.projects, "project", "two.jsonl"), "new shared session");
  assert.equal(await item.exists(path.join(item.shared, "project", "two.jsonl")), true);
  assert.equal(await item.exists(path.join(item.backup, "project", "two.jsonl")), false);
  assert.equal(await readFile(path.join(item.shared, "unrelated", "keep.jsonl"), "utf8"), "unrelated retained");
  assert.equal((await item.migrate()).status, "shared");
});

test("different transcripts and memory files abort before any history is copied", async (t) => {
  for (const conflictPath of ["project/z-conflict.jsonl", "project/memory/MEMORY.md"]) {
    await t.test(conflictPath, async (subtest) => {
      const item = await fixture(subtest);
      await item.put(path.join(item.projects, "a-project", "new.jsonl"), "new source");
      await item.put(path.join(item.projects, conflictPath), "source retained");
      await item.put(path.join(item.shared, conflictPath), "destination retained");
      await assert.rejects(item.migrate(), code("history_content_conflict"));
      assert.equal(await item.exists(path.join(item.shared, "a-project")), false);
      assert.equal(await readFile(path.join(item.projects, conflictPath), "utf8"), "source retained");
      assert.equal(await readFile(path.join(item.shared, conflictPath), "utf8"), "destination retained");
      assert.equal(await item.exists(item.backup), false);
    });
  }
});

test("file-directory collisions cannot replace either tree", async (t) => {
  const item = await fixture(t);
  await item.put(path.join(item.projects, "project", "session.jsonl"), "retained");
  await item.put(path.join(item.shared, "project"), "not a directory");
  await assert.rejects(item.migrate(), code("history_content_conflict"));
  assert.equal(await readFile(path.join(item.shared, "project"), "utf8"), "not a directory");
  assert.equal(await item.exists(item.backup), false);
});

test("nested source and destination junctions cannot redirect migration", async (t) => {
  for (const side of ["source", "destination"]) {
    await t.test(side, async (subtest) => {
      const item = await fixture(subtest);
      const outside = path.join(item.directory, "outside");
      await item.put(path.join(outside, "keep.jsonl"), "outside retained");
      await mkdir(item.projects, { recursive: true });
      await mkdir(item.shared, { recursive: true });
      if (side === "source") await linkDirectory(outside, path.join(item.projects, "project"));
      else {
        await item.put(path.join(item.projects, "project", "new.jsonl"), "new source");
        await linkDirectory(outside, path.join(item.shared, "project"));
      }
      await assert.rejects(item.migrate(), code("history_content_conflict"));
      assert.deepEqual(await readdir(outside), ["keep.jsonl"]);
      assert.equal(await readFile(path.join(outside, "keep.jsonl"), "utf8"), "outside retained");
    });
  }
});

test("a partial publication is safely revalidated and completed on retry", async (t) => {
  const item = await fixture(t);
  await item.put(path.join(item.projects, "project", "one.jsonl"), "already published");
  await item.put(path.join(item.projects, "project", "two.jsonl"), "still pending");
  await item.put(path.join(item.shared, "project", "one.jsonl"), "already published");
  assert.equal((await item.migrate()).status, "migrated");
  assert.equal(await readFile(path.join(item.shared, "project", "two.jsonl"), "utf8"), "still pending");
  assert.deepEqual(await readdir(path.join(item.shared, "project")), ["one.jsonl", "two.jsonl"]);
});

test("a failure after taking the backup can be resumed without restoring a second writable tree", async (t) => {
  const item = await fixture(t);
  await item.put(path.join(item.projects, "project", "one.jsonl"), "retained");
  await item.put(path.join(item.shared, "project", "one.jsonl"), "retained");
  await rename(item.projects, item.backup);
  await assert.rejects(item.prepare(), code("history_migration_required"));
  assert.equal((await item.migrate()).status, "migrated");
  assert.equal(await realpath(item.projects), await realpath(item.shared));
  assert.equal(await readFile(path.join(item.backup, "project", "one.jsonl"), "utf8"), "retained");
});

test("an existing backup alongside independent projects is never overwritten", async (t) => {
  const item = await fixture(t);
  await item.put(path.join(item.projects, "project", "one.jsonl"), "current");
  await item.put(path.join(item.backup, "project", "one.jsonl"), "older backup");
  await assert.rejects(item.migrate(), code("history_backup_conflict"));
  assert.equal(await readFile(path.join(item.backup, "project", "one.jsonl"), "utf8"), "older backup");
  assert.equal(await item.exists(item.shared), false);
});

test("overlapping roots that would create recursive links are rejected before writing", async (t) => {
  const item = await fixture(t);
  await item.put(item.options.ccsSettingsPath, JSON.stringify({ claudeConfigDir: path.join(item.projects, "nested") }));
  await assert.rejects(item.prepare(), code("history_path_conflict"));
  assert.equal(await item.exists(item.projects), false);
  assert.equal(await item.exists(item.backup), false);
});
