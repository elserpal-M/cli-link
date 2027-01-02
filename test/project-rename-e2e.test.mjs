import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { link, mkdir, readdir, readFile, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readProjectRenameSentinel, verifyProjectRenameBackup } from "../src/project-rename-backup.mjs";
import { createSyntheticRenameRoot, executeSyntheticProjectRename } from "../src/project-rename-executor.mjs";
import { inspectProjectStorage, planProjectRename, preflightProjectRename } from "../src/project-rename-preflight.mjs";
import { newTerminalHome } from "../src/terminal-home.mjs";
import { inspectCodexSession } from "../src/codex-history.mjs";
import { inspectCodexSessionMetrics } from "../src/codex-session-metrics.mjs";

const change = { fromProject: "source", toProject: "target" };
const id = "11111111-1111-4111-8111-111111111111", removedId = "22222222-2222-4222-8222-222222222222";
const conversationId = "33333333-3333-4333-8333-333333333333", agentId = "agy-app-" + conversationId;
const at = "2026-12-29T11:00:00.000Z", taskId = "private-task", fingerprint = "b".repeat(64);
const terminals = ".runtime/terminals", app = ".runtime/antigravity-app", creations = app + "/creations";
const indexFile = `${creations}/.native/${conversationId}.json`, panel = ".runtime/panel-state.json";
const owner = `.runtime/desktop-wake/.targets/${conversationId}.json`;
const image = Buffer.from([82, 73, 70, 70, 0, 128, 13, 10, 255]);
const terminal = { schemaVersion: 1, id, project: "source", agentType: "codex", revision: 3, status: "exited",
  history: [], runId: null, requests: [{ id: "private-request", action: "recovery_configured", runId: null, fingerprint }] };
const deletion = { requestId: "private-delete", fingerprint, terminal: { id: removedId, project: "source",
  agentType: "claude", revision: 2, nativeSessionId: conversationId, status: "exited" } };
const index = { project: "source", taskId, conversationId, fingerprint };
const task = { schemaVersion: 1, id: taskId, project: "source", workflowId: taskId, kind: "implementation",
  status: "completed", title: "source", goal: "source", createdAt: at, updatedAt: at, revision: 1 };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

// Independent comparison includes actual bytes and empty directories, not the
// transaction's own interpretation of which paths are part of a migration.
async function tree(root, name = "", entries = new Map()) {
  for (const entry of await readdir(path.join(root, name), { withFileTypes: true })) {
    const relative = path.posix.join(name, entry.name);
    assert.ok(!entry.isSymbolicLink());
    if (entry.isDirectory()) {
      entries.set(relative, null);
      await tree(root, relative, entries);
    } else entries.set(relative, await readFile(path.join(root, relative)));
  }
  return entries;
}

async function fixture(t) {
  const fixture = await createSyntheticRenameRoot();
  const { root, dataRoot, backupRoot } = fixture;
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
    assert.match(path.basename(root), /^cli-link-rename-synthetic-[a-zA-Z0-9]{6}$/);
    await rm(root, { recursive: true, force: true });
  });
  const file = name => path.join(dataRoot, name);
  async function write(name, value) {
    await mkdir(path.dirname(file(name)), { recursive: true });
    await writeFile(file(name), typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value) + "\r\n");
  }
  const read = async name => JSON.parse(await readFile(file(name), "utf8"));
  const run = afterStep => executeSyntheticProjectRename(fixture, change, { afterStep });
  return { fixture, dataRoot, backupRoot, file, write, read, run };
}

async function populateRuntime(f) {
  await f.write(`${terminals}/source/${id}.json`, terminal);
  await f.write(`${terminals}/source/${removedId}.deleted`, deletion);
  await f.write(`${app}/source/${agentId}.json`, { schemaVersion: 1, project: "source", agentId, conversationId,
    revision: 4, enabled: true, deliveries: {}, title: "source" });
  await f.write(`${creations}/source/${taskId}.json`, { ...index, schemaVersion: 1, agentId, expectedRevision: 1,
    model: "private-model", requestedAt: at, cwd: f.dataRoot, state: "dispatched" });
  await f.write(indexFile, index);
  await f.write(".runtime/image-assets/source/batch-Abc123/1.webp", image);
  await f.write(`.runtime/native-delegations/source/${taskId}.json`, { project: "source", taskId, terminalId: id,
    agentId: "terminal-claude-" + id, at, fingerprint, state: "opened", action: "launched" });
  await f.write(`.runtime/native-settlements/source/${taskId}.json`, { project: "source", taskId, revision: 3,
    status: "completed", code: null, checks: [{ command: "never-run", args: ["source"], code: "ok", exitCode: 0 }] });
  await f.write(".runtime/native-settlements/source/.cli-link-recovery.sqlite", "");
  await f.write("neighbour/workflow-state.json", "  unrelated source\r\n");
  await f.write(`${app}/neighbour/untouched.json`, "not parsed\r\n");
  await f.write(".runtime/image-assets/neighbour/batch-Def456/1.webp", image);
}

async function populateOtherStores(f) {
  await f.write("source/workflow-state.json", { schemaVersion: 2, revision: 1, tasks: [task], agents: [], messages: [], packets: [] });
  await f.write("source/project-state.md", "source notes\r\n");
  await mkdir(f.file("source/packets"));
  await f.write(`.runtime/desktop-creations/source/${taskId}.json`, { schemaVersion: 1, project: "source", taskId,
    agentId: "private-agent", fingerprint, threadId: conversationId, messageId: "private-message", state: "dispatched" });
  await f.write(".runtime/scheduled-sends/source/records.json", [{ schemaVersion: 1, project: "source", id: "private-send",
    requestId: "private-req", title: "source", scheduledAt: at, fromAgentId: "private-from", fingerprint, status: "sent",
    revision: 3, createdAt: at, updatedAt: at, terminalId: id,
    action: { type: "message", terminalId: id, nativeSessionId: conversationId, body: "source" } }]);
  await f.write(".runtime/desktop-wake/source/window.json", { project: "source", deliveries: {} });
  await f.write(owner, { schemaVersion: 1, project: "source", agentId: "private-agent" });
  await f.write(`.runtime/desktop-wake/.targets/${id}.json`, { schemaVersion: 1, project: "neighbour", agentId: "other" });
  await f.write(panel, { schemaVersion: 1, revision: 4, terminals: { sortMode: "recent", items: {}, order: [] },
    work: { sortMode: "manual", items: { "task:source:private-task": { archived: true } }, order: ["task:source:private-task"] } });
}

test("renaming keeps dedicated terminal storage, session identity and handoff metrics outside the project", async t => {
  const f = await fixture(t);
  const installationRoot = path.join(f.fixture.root, "private-programs");
  const terminalHomeRoot = path.join(f.fixture.root, "private-homes");
  await mkdir(installationRoot);
  await mkdir(terminalHomeRoot);
  const fields = await newTerminalHome(installationRoot, id, { terminalHomeRoot });
  const record = { ...terminal, installationRoot, ...fields, nativeSessionId: conversationId };
  const saved = path.join(fields.homeDirectory, "sessions", "2026", "12", "29");
  await mkdir(saved, { recursive: true });
  await writeFile(path.join(saved, "rollout-" + conversationId + ".jsonl"), [
    { type: "session_meta", payload: { id: conversationId, source: "cli" } },
    { type: "turn_context", payload: { turn_id: removedId } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: removedId } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const before = await tree(terminalHomeRoot);
  const original = await inspectCodexSession(record);
  assert.equal(original.state, "saved");
  const file = `${terminals}/source/${id}.json`;
  for (const patch of [{ homeDirectory: path.join(terminalHomeRoot, removedId) }, { terminalHomeRoot: "relative" },
    { installationRoot: null }, { homeDirectory: null }]) {
    await f.write(file, { ...record, ...patch });
    for (const report of [await inspectProjectStorage(f.dataRoot), await preflightProjectRename(f.dataRoot, change)]) {
      assert.ok(report.blockers.some(item => item.code === "invalid_terminal_request_receipt"));
      assert.doesNotMatch(JSON.stringify(report), /private-homes|private-programs|11111111/);
    }
    await assert.rejects(f.run(), { code: "project_rename_blocked" });
  }
  await f.write(file, record);
  const result = await f.run();
  assert.doesNotMatch(JSON.stringify(result.report), /private-homes|private-programs|11111111/);
  const renamed = await f.read(`${terminals}/target/${id}.json`);
  assert.equal(renamed.project, "target");
  assert.equal(renamed.homeDirectory, record.homeDirectory);
  assert.equal(renamed.terminalHomeRoot, terminalHomeRoot);
  const session = await inspectCodexSession(renamed);
  assert.deepEqual(session, original);
  const metrics = await inspectCodexSessionMetrics(session);
  assert.equal(metrics.turns, 1);
  assert.equal(metrics.lastCompletedTurnId, removedId);
  assert.deepEqual(await tree(terminalHomeRoot), before);
  assert.deepEqual(await readdir(installationRoot), []);
});

test("the offline rehearsal commits all stores together, preserves provenance and reserves every old slot", async t => {
  const f = await fixture(t);
  await populateRuntime(f);
  await populateOtherStores(f);
  const before = await tree(f.dataRoot), report = await preflightProjectRename(f.dataRoot, change);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(report.receiptCounts, { desktopCreations: 1, scheduledSends: 1, terminalRequests: 1, terminalDeletions: 1 });
  assert.equal(report.directories.length, 10);
  const privatePlan = await planProjectRename(f.dataRoot, change);
  assert.deepEqual(JSON.parse(JSON.stringify(privatePlan)), report);
  assert.doesNotMatch(JSON.stringify(report), /private-|11111111|22222222|33333333|b{64}|sha256|rewrites/);
  assert.deepEqual(await tree(f.dataRoot), before);
  const events = [];
  const result = await f.run(({ step, kind }) => assert.equal(step, events.push(kind)));
  assert.deepEqual(result.report, report);
  assert.equal(result.status, "completed");
  assert.deepEqual(events, ["backup", "migrating", ...report.directories.map(() => "move"),
    ...privatePlan.rewrites.map(() => "rewrite"), "verify"]);
  const manifest = await verifyProjectRenameBackup(result.backupPath);
  assert.ok(manifest.folders.includes("source/packets"));
  assert.ok(manifest.files.some(row => row.path === indexFile));
  for (const row of manifest.files) {
    assert.equal(row.sha256, digest(before.get(row.path)));
    assert.deepEqual(await readFile(path.join(result.backupPath, "files", row.path)), before.get(row.path));
  }
  assert.equal((await readProjectRenameSentinel(f.dataRoot, result.migration)).status, "completed");
  for (const { from, to } of report.directories) {
    await assert.rejects(mkdir(f.file(from), { recursive: true }));
    assert.equal((await f.read(from)).movedTo, "target");
    await readdir(f.file(to));
  }
  const after = await tree(f.dataRoot);
  for (const [name, bytes] of before) {
    if (name.includes("neighbour") || name === `.runtime/desktop-wake/.targets/${id}.json`) {
      assert.deepEqual(after.get(name), bytes);
      assert.ok(!manifest.files.some(row => row.path === name));
    }
  }
  assert.deepEqual(after.get("target/project-state.md"), before.get("source/project-state.md"));
  assert.deepEqual((await f.read("target/workflow-state.json")).tasks, [{ ...task, project: "target" }]);
  assert.equal((await f.read(owner)).project, "target");
  assert.equal((await f.read(".runtime/desktop-wake/target/window.json")).project, "target");
  assert.deepEqual((await f.read(panel)).work.order, ["task:target:private-task"]);
  assert.equal((await f.read(`.runtime/desktop-creations/target/${taskId}.json`)).fingerprintProject, "source");
  const [scheduled] = await f.read(".runtime/scheduled-sends/target/records.json");
  assert.equal(scheduled.project, "target");
  assert.equal(scheduled.action.body, "source");
  assert.deepEqual(await f.read(`${terminals}/target/${id}.json`), { ...terminal, project: "target",
    requests: [{ ...terminal.requests[0], fingerprintProject: "source" }] });
  assert.deepEqual(await f.read(`${terminals}/target/${removedId}.deleted`), { ...deletion,
    terminal: { ...deletion.terminal, project: "target" } });
  assert.equal((await f.read(`${app}/target/${agentId}.json`)).project, "target");
  assert.deepEqual(await f.read(indexFile), { ...index, project: "target" });
  for (const parent of [creations, ".runtime/native-delegations"]) {
    const row = await f.read(`${parent}/target/${taskId}.json`);
    assert.equal(row.project, "target");
    assert.equal(row.fingerprintProject, "source");
    assert.equal(row.fingerprint, fingerprint);
  }
  assert.deepEqual(after.get(".runtime/image-assets/target/batch-Abc123/1.webp"), image);
  const settled = await f.read(`.runtime/native-settlements/target/${taskId}.json`);
  assert.equal(settled.project, "target");
  assert.deepEqual(settled.checks[0].args, ["source"]);
  assert.deepEqual((await inspectProjectStorage(f.dataRoot)).blockers, []);
});

test("throwing after every published step restores the entire runtime-only tree, including the absent workflow slot", async t => {
  const f = await fixture(t);
  await populateRuntime(f);
  const original = await tree(f.dataRoot), plan = await planProjectRename(f.dataRoot, change);
  assert.deepEqual(plan.blockers, []);
  const steps = ["backup", "migrating", ...plan.directories.map(() => "move"), ...plan.rewrites.map(() => "rewrite"), "verify"];
  for (const [index, expected] of steps.entries()) {
    let backup;
    await assert.rejects(f.run(({ step, kind, backupPath }) => {
      if (step !== index + 1) return;
      assert.equal(kind, expected);
      backup = backupPath;
      throw Object.assign(new Error("synthetic_failure"), { code: "synthetic_failure" });
    }), { code: "synthetic_failure", rolledBack: true, steps: index + 1 });
    assert.deepEqual(await tree(f.dataRoot), original, `rollback at ${index + 1}: ${expected}`);
    for (const row of (await verifyProjectRenameBackup(backup)).files) {
      assert.equal(row.sha256, digest(original.get(row.path)));
    }
  }
});

test("invalid, active or conflicting inputs suppress the whole plan and create no backup", async t => {
  const f = await fixture(t), live = `${terminals}/source/${id}.json`, deleted = `${terminals}/source/${removedId}.deleted`;
  await f.write("source/workflow-state.json", { schemaVersion: 2, revision: 1, tasks: [task], agents: [], messages: [], packets: [] });
  await f.write(live, terminal);
  const blocked = async code => {
    const before = await tree(f.dataRoot);
    const plan = await planProjectRename(f.dataRoot, change);
    assert.deepEqual(plan.rewrites, []);
    await assert.rejects(f.run(), error => error.code === "project_rename_blocked" && error.blockers.some(row => row.code === code));
    assert.deepEqual(await tree(f.dataRoot), before);
    assert.deepEqual(await readdir(f.backupRoot), []);
  };
  await f.write(deleted, "{");
  await blocked("invalid_terminal_deletion_receipt");
  await f.write(deleted, deletion);
  await f.write(live, { ...terminal, requests: [{ ...terminal.requests[0], action: "launch_requested" }] });
  await blocked("active_terminal_request_receipt");
  await f.write(live, JSON.stringify(terminal).replace('"requests":', '"requests":[],"requests":'));
  await blocked("invalid_terminal_request_receipt");
  await f.write(live, terminal);
  await f.write(".runtime/native-delegations/source/pending.json", { taskId: "pending", state: "preparing" });
  await blocked("unfinished_native_delegation");
  await mkdir(f.file("TARGET"));
  await blocked("target_project_exists");
});

test("legacy workflow records move without a snapshot or pre-existing runtime directory", async t => {
  const f = await fixture(t);
  await f.write(`source/tasks/${taskId}.json`, task);
  const before = await tree(f.dataRoot);
  await assert.rejects(f.run(({ kind }) => { if (kind === "verify") throw new Error("stop"); }), { rolledBack: true });
  assert.deepEqual(await tree(f.dataRoot), before);
  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.deepEqual(await f.read(`target/tasks/${taskId}.json`), { ...task, project: "target" });
});

test("a foreign edit at postflight is detected, never overwritten or reported as a clean rollback", async t => {
  const f = await fixture(t);
  await f.write("source/project-state.md", "source\r\n");
  await f.write("neighbour/data", "initial");
  await assert.rejects(f.run(async ({ kind }) => {
    if (kind === "verify") await f.write("neighbour/data", "changed");
  }), error => error.code === "project_rollback_failed" && !error.rolledBack
    && error.errors[0].code === "project_rename_verification_failed");
  assert.equal(await readFile(f.file("neighbour/data"), "utf8"), "changed");
  assert.equal(await readFile(f.file("source/project-state.md"), "utf8"), "source\r\n");
});

test("only issued fixture roots are writable; redirected data, backups, hard links and traversal are refused", async t => {
  const f = await fixture(t);
  await f.write("source/project-state.md", "unchanged");
  const original = await tree(f.dataRoot);
  for (const other of [f.dataRoot, f.fixture.root, { ...f.fixture }, { ...f.fixture, backupRoot: f.dataRoot }]) {
    await assert.rejects(executeSyntheticProjectRename(other, change), { code: "synthetic_root_required" });
  }
  await assert.rejects(executeSyntheticProjectRename(f.fixture, { ...change, toProject: "../outside" }), { code: "invalid_project_rename" });
  await link(f.file("source/project-state.md"), f.file("linked"));
  await assert.rejects(f.run(), { code: "unsafe_project_path" });
  await unlink(f.file("linked"));
  assert.deepEqual(await tree(f.dataRoot), original);
  assert.deepEqual(await readdir(f.backupRoot), []);
  await rmdir(f.backupRoot);
  await symlink(f.dataRoot, f.backupRoot, "junction");
  await assert.rejects(f.run(), { code: "unsafe_project_path" });
  await unlink(f.backupRoot);
  const other = await fixture(t);
  await rmdir(other.dataRoot);
  await symlink(f.dataRoot, other.dataRoot, "junction");
  await assert.rejects(other.run(), { code: "unsafe_project_path" });
  await unlink(other.dataRoot);
  assert.deepEqual(await tree(f.dataRoot), original);
});

test("a second move keeps original fingerprint ownership and only accepts exact historical guards", async t => {
  const f = await fixture(t);
  await f.write(`${terminals}/source/${id}.json`, terminal);
  await f.write(`.runtime/native-delegations/source/${taskId}.json`, { project: "source", taskId, terminalId: id,
    agentId: "terminal-claude-" + id, at, fingerprint, state: "opened", action: "focused" });
  await f.run();
  const second = await executeSyntheticProjectRename(f.fixture, { fromProject: "target", toProject: "final" });
  assert.equal(second.status, "completed");
  assert.equal((await f.read(`${terminals}/final/${id}.json`)).requests[0].fingerprintProject, "source");
  assert.equal((await f.read(`.runtime/native-delegations/final/${taskId}.json`)).fingerprintProject, "source");
  for (const name of ["source", "target"]) await assert.rejects(mkdir(f.file(name), { recursive: true }));
  const guard = ".runtime/native-delegations/source";
  await f.write(guard, { ...await f.read(guard), movedTo: "elsewhere" });
  const report = await preflightProjectRename(f.dataRoot, { fromProject: "final", toProject: "another" });
  assert.ok(report.blockers.some(row => row.code === "unsupported_project_data" && row.location === ".runtime/native-delegations"));
});
