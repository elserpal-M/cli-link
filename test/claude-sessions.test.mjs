import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectClaudeSession, manageClaudeSession, deleteClaudeSession, prepareClaudeHistory } from "../src/claude-history.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-native-session-"));
  t.after(() => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); return rm(directory, { recursive: true, force: true }); });
  const options = { homeDirectory: path.join(directory, "cli"), userHomeDirectory: path.join(directory, "profile"), sessionId: randomUUID() };
  const prepared = await prepareClaudeHistory(options);
  const project = path.join(prepared.sharedProjectsDirectory, "native-project");
  await mkdir(project);
  const file = path.join(project, options.sessionId + ".jsonl");
  const original = JSON.stringify({ type: "user", sessionId: options.sessionId, message: { role: "user", content: "private synthetic conversation body" } }) + "\n";
  await writeFile(file, original);
  const inspect = () => inspectClaudeSession(options);
  const manage = async (action, extra = {}) => manageClaudeSession({ ...options, cliStopped: true, action, expectedVersion: (await inspect()).version, ...extra });
  return { directory, options, project, file, original, inspect, manage, shared: prepared.sharedProjectsDirectory };
}

test("permanent Claude deletion removes selected sidecars and migration copies, preserving neighboring sessions", async t => {
  const f = await fixture(t);
  const sidecar = path.join(f.project, f.options.sessionId, "subagents"); await mkdir(sidecar, { recursive: true });
  await writeFile(path.join(sidecar, "agent.jsonl"), "synthetic auxiliary content");
  const backup = path.join(f.options.homeDirectory, "projects.bridge-backup", "native-project"); await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, path.basename(f.file)), f.original);
  const sibling = path.join(f.project, randomUUID() + ".jsonl"); await writeFile(sibling, "preserved");
  const archived = await f.manage("archive");
  await deleteClaudeSession({ ...f.options, cliStopped: true, expectedVersion: archived.version });
  assert.equal((await f.inspect()).state, "missing");
  await assert.rejects(lstat(sidecar), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(backup, path.basename(f.file))), { code: "ENOENT" });
  assert.equal(await readFile(sibling, "utf8"), "preserved");
});

test("permanent Claude deletion removes only selected native and backup index entries", async t => {
  const f = await fixture(t), otherId = randomUUID();
  const backup = path.join(f.options.homeDirectory, "projects.bridge-backup", "native-project");
  await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, path.basename(f.file)), f.original);
  const other = { sessionId: otherId, summary: "Unrelated title", extra: { keep: true } };
  const index = { version: 1, originalPath: "synthetic-project", futureField: { keep: "metadata" }, entries: [
    { sessionId: f.options.sessionId, summary: "Selected private title" }, other,
    { sessionId: f.options.sessionId.toUpperCase(), summary: "Duplicate selected entry" },
  ] };
  for (const directory of [f.project, backup]) await writeFile(path.join(directory, "sessions-index.json"), JSON.stringify(index));
  const archived = await f.manage("archive");
  await deleteClaudeSession({ ...f.options, cliStopped: true, expectedVersion: archived.version });
  for (const directory of [f.project, backup]) {
    const saved = JSON.parse(await readFile(path.join(directory, "sessions-index.json"), "utf8"));
    assert.deepEqual(saved, { ...index, entries: [other] });
  }
  assert.equal((await f.inspect()).state, "missing");
});

test("Claude index validation preserves transcripts and sidecars on malformed or linked indexes", async t => {
  const f = await fixture(t), indexPath = path.join(f.project, "sessions-index.json");
  const sidecar = path.join(f.project, f.options.sessionId, "subagents", "agent.jsonl");
  await mkdir(path.dirname(sidecar), { recursive: true }); await writeFile(sidecar, "preserved auxiliary content");
  const expectedVersion = (await f.inspect()).version;
  for (const invalid of ["private malformed index", JSON.stringify({ version: 1, entries: "invalid" })]) {
    await writeFile(indexPath, invalid);
    await assert.rejects(deleteClaudeSession({ ...f.options, cliStopped: true, expectedVersion }), { code: "invalid_session" });
    assert.equal(await readFile(indexPath, "utf8"), invalid);
    assert.equal(await readFile(f.file, "utf8"), f.original);
    assert.equal(await readFile(sidecar, "utf8"), "preserved auxiliary content");
  }
  const validIndex = JSON.stringify({ version: 1, entries: [{ sessionId: f.options.sessionId }] });
  await writeFile(indexPath, validIndex);
  const backup = path.join(f.options.homeDirectory, "projects.bridge-backup", "native-project");
  await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, "sessions-index.json"), "malformed backup index");
  await assert.rejects(deleteClaudeSession({ ...f.options, cliStopped: true, expectedVersion }), { code: "invalid_session" });
  assert.equal(await readFile(indexPath, "utf8"), validIndex, "validate every index before changing any history");
  assert.equal(await readFile(f.file, "utf8"), f.original);
  assert.equal(await readFile(sidecar, "utf8"), "preserved auxiliary content");
  await unlink(path.join(backup, "sessions-index.json"));
  await unlink(indexPath);
  const foreign = path.join(f.directory, "foreign-index.json");
  const foreignBytes = JSON.stringify({ entries: [{ sessionId: f.options.sessionId }] });
  await writeFile(foreign, foreignBytes); await link(foreign, indexPath);
  await assert.rejects(deleteClaudeSession({ ...f.options, cliStopped: true, expectedVersion }), { code: "invalid_session" });
  assert.equal(await readFile(foreign, "utf8"), foreignBytes);
  assert.equal(await readFile(f.file, "utf8"), f.original);
  assert.equal(await readFile(sidecar, "utf8"), "preserved auxiliary content");
});

test("concurrent Claude deletions preserve a shared index and unrelated sessions", async t => {
  const f = await fixture(t), secondId = randomUUID(), untouchedId = randomUUID();
  const second = { ...f.options, sessionId: secondId, homeDirectory: path.join(f.directory, "second-cli") };
  await prepareClaudeHistory(second);
  const secondFile = path.join(f.project, secondId + ".jsonl");
  await writeFile(secondFile, JSON.stringify({ type: "user", sessionId: secondId }) + "\n");
  const untouchedFile = path.join(f.project, untouchedId + ".jsonl");
  await writeFile(untouchedFile, "unrelated transcript");
  const indexPath = path.join(f.project, "sessions-index.json");
  const remaining = { sessionId: untouchedId, summary: "Keep this title" };
  await writeFile(indexPath, JSON.stringify({ version: 1, entries: [{ sessionId: f.options.sessionId }, { sessionId: secondId }, remaining] }));
  const versions = await Promise.all([f.inspect(), inspectClaudeSession(second)]);
  await Promise.all([f.options, second].map((options, i) => deleteClaudeSession({ ...options, cliStopped: true, expectedVersion: versions[i].version })));
  assert.deepEqual(JSON.parse(await readFile(indexPath, "utf8")), { version: 1, entries: [remaining] });
  assert.equal((await f.inspect()).state, "missing");
  assert.equal((await inspectClaudeSession(second)).state, "missing");
  assert.equal(await readFile(untouchedFile, "utf8"), "unrelated transcript");
});

test("shared name changes append native metadata and are visible through both homes without copying messages", async (t) => {
  const f = await fixture(t);
  const another = { ...f.options, homeDirectory: path.join(f.directory, "another-cli") };
  await prepareClaudeHistory(another);
  const sibling = path.join(f.project, randomUUID() + ".jsonl");
  await writeFile(sibling, "unrelated conversation");
  const read = await f.inspect();
  assert.equal(read.state, "shared");
  assert.equal(read.title, null);
  assert.doesNotMatch(JSON.stringify(read), /private synthetic conversation body/);
  const named = await f.manage("rename", { title: "今晚开发 · 中文" });
  assert.equal(named.title, "今晚开发 · 中文");
  assert.equal((await inspectClaudeSession(another)).title, named.title);
  const content = await readFile(f.file, "utf8");
  assert.ok(content.startsWith(f.original));
  assert.deepEqual(JSON.parse(content.trim().split("\n").at(-1)), { type: "custom-title", customTitle: named.title, sessionId: f.options.sessionId });
  assert.equal(await readFile(sibling, "utf8"), "unrelated conversation");
  await appendFile(f.file, JSON.stringify({ type: "custom-title", customTitle: "Native rename", sessionId: f.options.sessionId }) + "\n");
  assert.equal((await f.inspect()).title, "Native rename");
  await assert.rejects(f.manage("rename", { title: "Stale rename", expectedVersion: read.version }), { code: "session_conflict" });
  assert.equal((await f.inspect()).title, "Native rename");
});

test("Claude native AI titles stay session-bound and manual names survive long histories and later AI titles", async t => {
  const f = await fixture(t);
  const append = entries => appendFile(f.file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  await append([{ type: "ai-title", aiTitle: "Automatic first name", sessionId: f.options.sessionId }]);
  assert.equal((await f.inspect()).title, "Automatic first name");
  assert.equal((await f.inspect()).titleSource, "ai");
  await append([
    { type: "ai-title", aiTitle: "Another conversation", sessionId: randomUUID() },
    { type: "custom-title", customTitle: "Another manual name", sessionId: randomUUID() },
    { type: "ai-title", aiTitle: "Unbound automatic name" },
    { type: "user", sessionId: f.options.sessionId, message: { content: '{"type":"custom-title","customTitle":"Message content"}' } },
  ]);
  assert.equal((await f.inspect()).title, "Automatic first name");
  await append([
    { type: "custom-title", customTitle: "Manual name to retain", sessionId: f.options.sessionId },
    ...Array.from({ length: 60 }, () => ({ type: "progress", data: "synthetic progress" })),
    { type: "ai-title", aiTitle: "Later automatic name", sessionId: f.options.sessionId },
  ]);
  const before = await readFile(f.file);
  assert.equal((await f.inspect()).title, "Manual name to retain");
  assert.equal((await f.inspect()).titleSource, "custom");
  assert.deepEqual(await readFile(f.file), before, "reading metadata leaves the transcript intact");
  await appendFile(f.file, '{"type":"custom-title","customTitle":"New manual name"');
  assert.equal((await f.inspect()).title, "Manual name to retain");
  await appendFile(f.file, `,"sessionId":${JSON.stringify(f.options.sessionId)}}\n`);
  assert.equal((await f.inspect()).title, "New manual name");
});

test("archive and restore keep the exact transcript and sidecars; neither overwrites another file", async (t) => {
  const f = await fixture(t);
  const sidecar = path.join(f.project, f.options.sessionId, "subagents");
  await mkdir(sidecar, { recursive: true });
  await writeFile(path.join(sidecar, "agent.jsonl"), "private sidecar");
  const archived = await f.manage("archive");
  assert.equal(archived.state, "archived");
  await assert.rejects(lstat(f.file), { code: "ENOENT" });
  assert.equal(await readFile(f.file + ".bridge-archive", "utf8"), f.original);
  assert.equal(await readFile(path.join(sidecar, "agent.jsonl"), "utf8"), "private sidecar");
  assert.equal((await readdir(f.project)).some((name) => name.endsWith(".jsonl")), false, "CCS no longer lists the main session");
  await writeFile(f.file, "new native file must not be overwritten");
  await assert.rejects(f.manage("restore"), { code: "session_conflict" });
  assert.equal(await readFile(f.file, "utf8"), "new native file must not be overwritten");
  await unlink(f.file);
  assert.equal((await f.manage("restore")).state, "shared");
  assert.equal(await readFile(f.file, "utf8"), f.original);
});

test("CCS deletion is observed without restoring migration backups or creating a missing root", async (t) => {
  const f = await fixture(t);
  const backup = path.join(f.options.homeDirectory, "projects.bridge-backup", "native-project");
  await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, path.basename(f.file)), f.original);
  await unlink(f.file);
  assert.equal((await f.inspect()).state, "missing");
  await assert.rejects(f.manage("restore"), { code: "session_unavailable" });
  await assert.rejects(lstat(f.file), { code: "ENOENT" });
  await rename(f.shared, f.shared + ".removed");
  assert.equal((await f.inspect()).state, "missing");
  await assert.rejects(lstat(f.shared), { code: "ENOENT" });
});

test("session mutations reject mismatched identities, active writers and changed transcript versions", async (t) => {
  const f = await fixture(t);
  const original = await f.inspect();
  await assert.rejects(f.manage("archive", { cliStopped: false }), { code: "history_cli_not_stopped" });
  await appendFile(f.file, JSON.stringify({ type: "system", sessionId: f.options.sessionId }) + "\n");
  await assert.rejects(f.manage("archive", { expectedVersion: original.version }), { code: "session_conflict" });
  assert.equal((await f.inspect()).state, "shared");
  await writeFile(f.file, JSON.stringify({ type: "user", sessionId: randomUUID() }) + "\n");
  await assert.rejects(f.inspect(), { code: "invalid_session" });
  await assert.rejects(f.manage("archive"), { code: "invalid_session" });
});

test("an interrupted private-history migration is not presented as a deleted conversation", async (t) => {
  const f = await fixture(t);
  await unlink(path.join(f.options.homeDirectory, "projects"));
  const backup = path.join(f.options.homeDirectory, "projects.bridge-backup", "native-project");
  await mkdir(backup, { recursive: true });
  await writeFile(path.join(backup, path.basename(f.file)), f.original);
  assert.equal((await f.inspect()).state, "unshared");
  await assert.rejects(lstat(path.join(f.options.homeDirectory, "projects")), { code: "ENOENT" });
});

test("session management rejects links and leaves unshared histories untouched", async (t) => {
  const f = await fixture(t);
  const foreign = path.join(f.directory, "foreign.jsonl");
  await writeFile(foreign, f.original);
  await unlink(f.file);
  await symlink(f.directory, f.file, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.inspect(), { code: "invalid_session" });
  await unlink(f.file);
  await link(foreign, f.file);
  await assert.rejects(f.inspect(), { code: "invalid_session" });
  assert.equal(await readFile(foreign, "utf8"), f.original);
  const local = path.join(f.directory, "unshared");
  await mkdir(path.join(local, "projects"), { recursive: true });
  const options = { ...f.options, homeDirectory: local };
  assert.equal((await inspectClaudeSession(options)).state, "unshared");
  await assert.rejects(manageClaudeSession({ ...options, action: "archive", cliStopped: true }), { code: "session_unavailable" });
  assert.deepEqual(await readdir(path.join(local, "projects")), []);
});
