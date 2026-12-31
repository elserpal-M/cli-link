import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp, { appendFile, mkdtemp, mkdir, writeFile, readFile, rm, utimes, link } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { listRecoveryCatalog, readDesktopThreadLifecycle, createDesktopLifecycleReader } from "../src/recovery-catalog.mjs";
import { inspectClaudeSession } from "../src/claude-history.mjs";
import { listRecoverySessions } from "../src/recovery-guard.mjs";

test("native catalogs discover unregistered sessions without exposing message content or changing history", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-recovery-catalog-"));
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const desktopHome = path.join(root, "codex"), claudeHome = path.join(root, "claude");
  await mkdir(desktopHome); await mkdir(path.join(claudeHome, "projects", "project"), { recursive: true });
  const db = new DatabaseSync(path.join(desktopHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT, title TEXT, source TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER)");
  const first = "11111111-1111-4111-8111-111111111111", second = "22222222-2222-4222-8222-222222222222", third = "33333333-3333-4333-8333-333333333333";
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)");
  insert.run(first, "Desktop outside the panel", "vscode", "/work", 0, 100);
  insert.run(second, "Native CLI", "cli", "/work", 0, 101);
  insert.run(third, "Hidden subagent", '{"subagent":{}}', "/work", 0, 102);
  insert.run("44444444-4444-4444-8444-444444444444", "Archived Desktop", "desktop", "/work", 1, 103);
  insert.run("55555555-5555-4555-8555-555555555555", "Archived CLI", "cli", "/work", 1, 104); db.close();
  const file = path.join(claudeHome, "projects/project", third + ".jsonl");
  const text = JSON.stringify({ type: "user", sessionId: third, cwd: "/external", message: { content: "PRIVATE_PROMPT" } }) + "\n" +
    JSON.stringify({ type: "custom-title", customTitle: "External CC" }) + "\n";
  await writeFile(file, text);
  const result = await listRecoveryCatalog({}, { desktopHome, claudeHome });
  assert.deepEqual(new Set(result.sessions.map(row => row.client)), new Set(["codex-desktop", "codex-cli", "claude"]));
  assert.equal(result.sessions.length, 3); assert(result.sources.every(source => source.available));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|rollout_path|message|files|Hidden subagent/);
  assert.equal(await readFile(file, "utf8"), text);
  const search = await listRecoveryCatalog({ query: "outside" }, { desktopHome, claudeHome });
  assert.deepEqual(search.sessions.map(row => row.sessionId), [first]);
  let otherReads = 0;
  const scoped = await listRecoveryCatalog({ limit: 1, client: "codex-desktop" }, { desktopHome, get claudeHome() { otherReads++; return claudeHome; } });
  assert.equal(otherReads, 0);
  assert.deepEqual(scoped.sessions.map(row => row.sessionId), [first], "a newer CLI row cannot consume the Desktop limit");
  assert.deepEqual(scoped.sources, [{ client: "codex-desktop", available: true }]);
  assert.equal(scoped.truncated, false);
  assert.deepEqual((await listRecoveryCatalog({ query: "Archived" }, { desktopHome, claudeHome })).sessions, []);
  assert.deepEqual((await listRecoveryCatalog({ query: "44444444-4444-4444-8444-444444444444" }, { desktopHome, claudeHome })).sessions, []);
  await assert.rejects(listRecoveryCatalog({ client: "typo" }, { desktopHome, claudeHome }), { code: "invalid_recovery_request" });
  await assert.rejects(listRecoveryCatalog({ query: "a".repeat(201) }, { desktopHome, claudeHome }), { code: "invalid_recovery_request" });
});

test("Claude recovery catalogs reuse same-session native titles and cache through long histories", async context => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-recovery-titles-"));
  context.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const claudeHome = path.join(root, ".claude"), folder = path.join(claudeHome, "projects", "native-project");
  await mkdir(folder, { recursive: true });
  const sessionId = "11111111-1111-4111-8111-111111111111", otherId = "22222222-2222-4222-8222-222222222222";
  const mismatchedId = "33333333-3333-4333-8333-333333333333", title = "Automatic title in the middle";
  const file = path.join(folder, sessionId + ".jsonl");
  const padding = { type: "user", sessionId, message: { content: "PRIVATE_PROMPT".repeat(7000) } };
  const original = [
    { type: "user", sessionId, cwd: "/synthetic", message: { content: "PRIVATE_INITIAL" } },
    { type: "custom-title", sessionId: otherId, customTitle: "Foreign manual title" },
    { type: "ai-title", aiTitle: "Unbound automatic title" }, padding,
    { type: "ai-title", sessionId, aiTitle: title }, padding,
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(file, original);
  await writeFile(path.join(folder, otherId + ".jsonl"), [
    { type: "user", sessionId: otherId }, { type: "ai-title", sessionId: otherId, aiTitle: "Neighbor name" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await writeFile(path.join(folder, mismatchedId + ".jsonl"), [
    { type: "user", sessionId: otherId }, { type: "ai-title", sessionId: mismatchedId, aiTitle: "Mismatched file name" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const originalStream = fs.createReadStream; let scans = 0;
  fs.createReadStream = (target, ...options) => {
    if (path.resolve(target) === path.resolve(file)) scans++;
    return originalStream(target, ...options);
  };
  syncBuiltinESMExports();
  context.after(() => { fs.createReadStream = originalStream; syncBuiltinESMExports(); });
  const deps = { claudeHome, desktopHome: path.join(root, "missing-codex"), env: { USERPROFILE: root }, baseEnv: { USERPROFILE: root } };
  const native = () => inspectClaudeSession({ homeDirectory: claudeHome, userHomeDirectory: root, sessionId });
  assert.equal((await native()).title, title); assert.equal(scans, 1);
  const catalog = await listRecoveryCatalog({}, deps);
  assert.equal(catalog.sessions.find(row => row.sessionId === sessionId).title, title);
  assert.equal(catalog.sessions.some(row => row.sessionId === mismatchedId), false);
  assert.deepEqual((await listRecoveryCatalog({ query: title }, deps)).sessions.map(row => row.sessionId), [sessionId]);
  const chooser = await listRecoverySessions(root, { project: "titles" }, deps);
  assert.equal(chooser.sessions.find(row => row.sessionId === sessionId).title, title);
  assert.deepEqual((await listRecoverySessions(root, { project: "titles", query: title }, deps)).sessions.map(row => row.sessionId), [sessionId]);
  assert.equal(scans, 1, "Native history, global search and chooser share the unchanged metadata scan");
  assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_|Foreign manual|Unbound automatic|Mismatched file/);
  assert.equal(await readFile(file, "utf8"), original);
  const manualTitle = "Manual title takes precedence";
  await appendFile(file, [
    { type: "custom-title", sessionId, customTitle: manualTitle }, padding,
    { type: "ai-title", sessionId, aiTitle: "Later automatic title" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal((await native()).title, manualTitle); assert.equal((await native()).titleSource, "custom");
  assert.equal((await listRecoveryCatalog({}, deps)).sessions.find(row => row.sessionId === sessionId).title, manualTitle);
  assert.deepEqual((await listRecoveryCatalog({ query: manualTitle }, deps)).sessions.map(row => row.sessionId), [sessionId]);
  assert.equal((await listRecoveryCatalog({ query: "Later automatic title" }, deps)).sessions.length, 0);
  assert.equal(scans, 2, "Only a changed native file needs another title scan");
});

test("exact lifecycle reads distinguish deletion, archive, truncated history and unavailable profiles", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-exact-lifecycle-"));
  let db;
  t.after(async () => {
    db?.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const id = "11111111-1111-4111-8111-111111111111", missing = "22222222-2222-4222-8222-222222222222";
  const desktopHome = path.join(root, "codex"), claudeHome = path.join(root, "claude");
  assert.equal(readDesktopThreadLifecycle(id, { desktopHome }).state, "unknown");
  assert.equal(readDesktopThreadLifecycle(id).state, "unknown");
  await mkdir(desktopHome); await mkdir(path.join(claudeHome, "projects"), { recursive: true });
  const file = path.join(desktopHome, "state_5.sqlite");
  db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT, title TEXT, name TEXT, source TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run(id, "Original title", "Renamed", "desktop", "/work", 0, 1);
  for (let i = 0; i < 310; i++) insert.run("33333333-3333-4333-8333-" + String(i).padStart(12, "0"), "Recent", "", "desktop", "/work", 0, 100 + i);
  const before = await readFile(file);
  const catalog = await listRecoveryCatalog({}, { desktopHome, claudeHome });
  assert.equal(catalog.truncated, true); assert.equal(catalog.sessions.some(row => row.sessionId === id), false);
  const present = readDesktopThreadLifecycle(id, { desktopHome });
  assert.equal(present.state, "present"); assert.equal(present.row.title, "Renamed");
  assert.equal(readDesktopThreadLifecycle(missing, { desktopHome }).state, "deleted");
  assert.deepEqual(await readFile(file), before, "lifecycle reads do not modify the history database");
  db.prepare("UPDATE threads SET archived = 1 WHERE id = ?").run(id);
  assert.equal(readDesktopThreadLifecycle(id, { desktopHome }).state, "archived");
  db.prepare("UPDATE threads SET source = 'cli' WHERE id = ?").run(id);
  assert.equal(readDesktopThreadLifecycle(id, { desktopHome }).state, "unknown");
  const badHome = path.join(root, "broken"); await mkdir(badHome); await writeFile(path.join(badHome, "state_5.sqlite"), "not a database");
  assert.equal(readDesktopThreadLifecycle(id, { desktopHome: badHome }).state, "unknown");
});

test("one lifecycle reader reuses profiles without caching lifecycle decisions or mixing profile identities", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-lifecycle-reader-")), reader = createDesktopLifecycleReader(), databases = [];
  t.after(async () => { reader.close(); for (const db of databases) db.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const id = "aaaaaaaa-1111-4111-8111-111111111111", other = "bbbbbbbb-2222-4222-8222-222222222222";
  const homes = [path.join(root, "one"), path.join(root, "two")];
  for (const [index, home] of homes.entries()) {
    await mkdir(home); const db = new DatabaseSync(path.join(home, "state_5.sqlite")); databases.push(db);
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, source TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER)");
    db.prepare("INSERT INTO threads VALUES (?, ?, 'desktop', '/synthetic', 0, 1)").run(id, `Profile ${index}`);
    db.prepare("INSERT INTO threads VALUES (?, ?, 'desktop', '/synthetic', 0, 2)").run(other, id);
  }
  assert.equal(reader.read(id, { desktopHome: homes[0] }).row.title, "Profile 0");
  assert.equal(reader.read(id, { desktopHome: homes[1] }).row.title, "Profile 1");
  const exact = await listRecoveryCatalog({ client: "codex-desktop", query: id.toUpperCase() }, { desktopHome: homes[0] });
  assert.deepEqual(exact.sessions.map(row => row.sessionId), [id], "an exact session lookup does not match another conversation's title");
  databases[0].prepare("UPDATE threads SET archived = 1 WHERE id = ?").run(id);
  assert.equal(reader.read(id, { desktopHome: homes[0] }).state, "archived");
  assert.equal(reader.read(id, { desktopHome: homes[1] }).state, "present");
  databases[0].prepare("DELETE FROM threads WHERE id = ?").run(id);
  assert.equal(reader.read(id, { desktopHome: homes[0] }).state, "deleted");
  assert.equal(reader.read(id, { desktopHome: path.join(root, "missing") }).state, "unknown");
  reader.close();
  assert.equal(reader.read(id, { desktopHome: homes[1] }).state, "present", "a later listing can reopen the same profile");
});

test("exact CC lookup finds an old session without opening unrelated history or replacing the general cache", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-cc-exact-"));
  const claudeHome = path.join(root, "claude"), folder = path.join(claudeHome, "projects", "project"), cacheFile = path.join(root, "catalog.json");
  const sessionId = "abcdefab-1111-4111-8111-111111111111", file = path.join(folder, sessionId + ".jsonl");
  await mkdir(folder, { recursive: true });
  const original = JSON.stringify({ type: "user", sessionId, cwd: "SYNTHETIC_ONLY", message: { content: "PRIVATE_TARGET" } }) + "\n"
    + JSON.stringify({ type: "custom-title", sessionId, customTitle: "Original older session" }) + "\n";
  await writeFile(file, original); await utimes(file, new Date("2020-01-01"), new Date("2020-01-01"));
  for (let i = 0; i < 505; i++) {
    const id = `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`;
    await writeFile(path.join(folder, id + ".jsonl"), JSON.stringify({ sessionId: id }) + "\n"
      + JSON.stringify({ type: "custom-title", sessionId: id, customTitle: i === 0 ? sessionId : "Other session" }) + "\n");
  }
  const saved = JSON.stringify({ schemaVersion: 1, entries: [{ key: "unvisited-general-display-entry", version: "old", sessionId: "other" }] });
  await writeFile(cacheFile, saved);
  const stream = fs.createReadStream, lstat = fsp.lstat, opened = [], inspected = [];
  fs.createReadStream = (name, ...args) => { opened.push(path.resolve(String(name))); return stream(name, ...args); };
  fsp.lstat = async (name, ...args) => { if (String(name).endsWith(".jsonl")) inspected.push(path.resolve(String(name))); return lstat(name, ...args); };
  syncBuiltinESMExports();
  t.after(async () => {
    fs.createReadStream = stream; fsp.lstat = lstat; syncBuiltinESMExports();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true });
  });
  const deps = { claudeHome, claudeMetadataCacheFile: cacheFile };
  const result = await listRecoveryCatalog({ client: "claude", query: sessionId.toUpperCase() }, deps);
  assert.deepEqual(result.sessions.map(row => row.sessionId), [sessionId]);
  assert.equal(result.sessions[0].title, "Original older session"); assert.equal(result.truncated, false);
  assert.deepEqual(opened, [path.resolve(file)]); assert.ok(inspected.length > 0 && inspected.every(name => name === path.resolve(file)));
  assert.equal(await readFile(cacheFile, "utf8"), saved, "the narrow lookup cannot prune unvisited display entries");
  assert.equal(await readFile(file, "utf8"), original); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TARGET/);
  const missing = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  opened.length = 0; inspected.length = 0;
  assert.deepEqual((await listRecoveryCatalog({ client: "claude", query: missing }, deps)).sessions, []);
  assert.deepEqual(opened, []); assert.deepEqual(inspected, []);
  await writeFile(file, JSON.stringify({ sessionId: missing }) + "\n");
  assert.deepEqual((await listRecoveryCatalog({ client: "claude", query: sessionId }, deps)).sessions, [], "filename alone is not session identity");
  await writeFile(file, original); await link(file, path.join(root, "protected-copy.jsonl")); opened.length = 0;
  assert.deepEqual((await listRecoveryCatalog({ client: "claude", query: sessionId }, deps)).sessions, [], "hard-linked history keeps the original exclusion");
  assert.deepEqual(opened, []);
});
