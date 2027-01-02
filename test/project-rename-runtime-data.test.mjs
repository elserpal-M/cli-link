import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { applyRuntimeDataMigrationToSyntheticRoot, planRuntimeDataMigration } from "../src/project-rename-runtime-data.mjs";

const change = { fromProject: "source", toProject: "target" };
const app = ".runtime/antigravity-app", creations = app + "/creations", native = creations + "/.native";
const images = ".runtime/image-assets", delegations = ".runtime/native-delegations", settlements = ".runtime/native-settlements";
const roots = [app, creations, images, delegations, settlements];
const conversationId = "11111111-1111-4111-8111-111111111111", otherId = "22222222-2222-4222-8222-222222222222";
const terminalId = "33333333-3333-4333-8333-333333333333", agentId = "agy-app-" + conversationId;
const taskId = "private-task", at = "2026-12-29T12:00:00.000Z", fingerprint = "a".repeat(64);
const binding = { schemaVersion: 1, project: "source", agentId, conversationId, enabled: true, revision: 4,
  deliveries: { "private-event": { state: "sent", taskId } }, title: "source private-title" };
const index = { project: "source", taskId, conversationId, fingerprint };
const creation = { ...index, schemaVersion: 1, expectedRevision: 3, model: "private-model", requestedAt: at,
  cwd: path.join(tmpdir(), "source"), state: "dispatched", agentId, title: "source" };
const delegation = { project: "source", taskId, terminalId, agentId: "terminal-claude-" + terminalId,
  state: "opened", fingerprint, at, action: "launched" };
const settlement = { project: "source", taskId, revision: 5, status: "completed", code: null,
  checks: [{ command: "private-check", args: ["source"], exitCode: 0, code: "ok" }] };
const webp = Buffer.from("524946461a000000574542505650384c0e0000002f00000000071011fd0f4444ff03", "hex");
const batch = "batch-D4cy92", recovery = ".cli-link-recovery.sqlite";
const records = [[app, agentId, binding], [creations, taskId, creation], [delegations, taskId, delegation],
  [settlements, taskId, settlement]];
const atProject = (parent, name, project = "source") => `${parent}/${project}/${name}.json`;
const indexFile = `${native}/${conversationId}.json`, chatFile = `${app}/chats/${conversationId}.json`;
const compactFile = `${app}/.targets/${conversationId}.compaction.json`;
const has = (plan, code, location) => assert.ok(plan.blockers.some(row => row.code === code && row.location === location),
  `${code} at ${location}: ${JSON.stringify(plan.blockers)}`);
const redacted = plan => assert.doesNotMatch(JSON.stringify(plan), /private-|11111111|22222222|33333333|a{64}|D4cy92|\.webp|cli-link-recovery/);

async function fixture(t, prefix = "cli-link-rename-synthetic-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const folder = name => mkdir(file(name), { recursive: true });
  const write = async (name, value) => {
    await folder(path.dirname(name));
    await writeFile(file(name), typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  const read = async name => JSON.parse(await readFile(file(name), "utf8"));
  const tree = async (location = "") => {
    const rows = [];
    for (const entry of await readdir(file(location), { withFileTypes: true })) {
      const name = path.posix.join(location, entry.name);
      if (entry.isDirectory()) rows.push([name, await tree(name)]);
      else if (entry.isSymbolicLink()) rows.push([name, "link"]);
      else rows.push([name, (await stat(file(name))).mtimeMs, await readFile(file(name))]);
    }
    return rows;
  };
  const plan = () => planRuntimeDataMigration(root, change);
  const apply = (options = change) => applyRuntimeDataMigrationToSyntheticRoot(root, options);
  const blocked = async () => {
    const before = await tree(), result = await plan();
    redacted(result);
    await assert.rejects(apply(), { code: "runtime_data_migration_blocked", blockers: result.blockers });
    assert.deepEqual(await tree(), before);
    return result;
  };
  return { root, file, folder, write, read, tree, plan, apply, blocked };
}

async function populate(f) {
  for (const [parent, name, row] of records) await f.write(atProject(parent, name), row);
  await f.write(indexFile, index);
  await f.write(chatFile, { schemaVersion: 1, conversationId, revision: 2, title: "source private-chat" });
  await f.write(compactFile, { schemaVersion: 1, conversationId, automaticStep: 1, state: "idle", at,
    wakeCheckpointStep: 3, lastCheckpointAt: at });
  await f.write(`${app}/catalog.json`, { schemaVersion: 1, chats: [{ conversationId, title: "source" }], updatedAt: at });
  await f.write(`${app}/settings.json`, { schemaVersion: 1, revision: 2, autoCompactTokens: null });
  await f.write(`${app}/service.json`, { schemaVersion: 1, pid: 123, checkedAt: at, connections: 1, recentChats: 1 });
  await f.write(`${images}/source/${batch}/2.webp`, webp);
  await f.write(`${settlements}/source/${recovery}`, "");
}

test("dry run and consecutive synthetic moves preserve global metadata, images and other projects byte for byte", async t => {
  const f = await fixture(t);
  await populate(f);
  for (const [parent, name, row] of records) {
    await f.write(atProject(parent, name, "source-copy"), JSON.stringify({ ...row, project: "source-copy" }, null, 4));
  }
  await f.write(`${images}/source-copy/${batch}/2.webp`, webp);
  await f.write(`${native}/${otherId}.json`, { ...index, conversationId: otherId, project: "source-copy" });
  await f.write(`${app}/source-copy/unreadable.json`, "{");
  await f.folder(`${delegations}/source-copy/${taskId}.json.lock`);
  const untouched = async () => [await Promise.all(roots.map(parent => f.tree(parent + "/source-copy"))),
    await f.tree(app + "/chats"), await f.tree(app + "/.targets"),
    ...await Promise.all(["catalog.json", "settings.json", "service.json", `creations/.native/${otherId}.json`]
      .map(name => readFile(f.file(app + "/" + name))))];
  const others = await untouched(), before = await f.tree(), plan = await f.plan();
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.runtimeCounts, { antigravityApp: 1, antigravityCreations: 1, imageAssets: 1, imageBatches: 1,
    imageBytes: webp.length, nativeDelegations: 1, nativeSettlements: 1 });
  assert.deepEqual(plan.shared, [{ location: native, count: 1 }]);
  assert.deepEqual(plan.directories.map(({ from, to }) => [from, to]), roots.map(parent => [parent + "/source", parent + "/target"]));
  redacted(plan);
  assert.deepEqual(await f.tree(), before);
  assert.deepEqual(await f.apply(plan), plan);
  for (const project of ["target", "another"]) {
    if (project === "another") await f.apply({ fromProject: "target", toProject: project });
    for (const [parent, name, row] of records) {
      assert.deepEqual(await f.read(atProject(parent, name, project)), { ...row, project,
        ...([creations, delegations].includes(parent) ? { fingerprintProject: "source" } : {}) });
    }
    for (const parent of roots) assert.ok(!(await readdir(f.file(parent))).includes(project === "target" ? "source" : "target"));
    assert.deepEqual(await f.read(indexFile), { ...index, project });
    assert.deepEqual(await readFile(f.file(`${images}/${project}/${batch}/2.webp`)), webp);
    assert.equal((await stat(f.file(`${settlements}/${project}/${recovery}`))).size, 0);
    assert.deepEqual(await untouched(), others);
  }
});

test("empty and absent stores do not initialize directories; lock-only settlement stores can move", async t => {
  const f = await fixture(t);
  const missing = await planRuntimeDataMigration(f.file("absent"), change);
  has(missing, "data_root_missing", "");
  assert.deepEqual((await f.plan()).directories, []);
  assert.deepEqual(await f.tree(), []);
  for (const parent of roots) await f.folder(parent + "/source");
  await f.write(`${settlements}/source/${recovery}`, "");
  const before = await f.tree(), plan = await f.plan();
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.directories.length, 5);
  assert.ok(Object.values(plan.runtimeCounts).every(count => count === 0));
  assert.deepEqual(await f.tree(), before);
  await f.apply();
  for (const parent of roots) assert.deepEqual((await readdir(f.file(parent))).sort(), parent === app ? ["creations", "target"] : ["target"]);
});

test("invalid JSON, unexpected schemas and unsupported asset metadata block all moves without exposing names", async t => {
  const f = await fixture(t);
  for (const [parent, name] of records) await f.write(atProject(parent, name), "{");
  await f.write(indexFile, "[");
  await f.write(`${images}/source/${batch}/index.json`, "{");
  let result = await f.blocked();
  for (const [parent] of records) has(result, "invalid_project_state", parent + "/source");
  has(result, "invalid_project_state", native);
  has(result, "unsupported_project_data", images + "/source");
  for (const [parent, name, row] of records) await f.write(atProject(parent, name), { ...row, schemaVersion: 99 });
  await f.write(indexFile, { ...index, schemaVersion: "1" });
  result = await f.blocked();
  for (const [parent] of records) has(result, "unsupported_runtime_schema", parent + "/source");
  has(result, "unsupported_runtime_schema", native);
});

test("a later target collision invalidates even a clean plan; source aliases and foreign owners fail closed", async t => {
  const f = await fixture(t);
  await populate(f);
  const plan = await f.plan();
  for (const [parent, name, row] of records) await f.write(atProject(parent, name, "TARGET"), row);
  await f.write(`${images}/TARGET/${batch}/2.webp`, "private-target");
  const before = await f.tree();
  await assert.rejects(f.apply(plan), { code: "runtime_data_migration_blocked" });
  assert.deepEqual(await f.tree(), before);
  const conflicts = await f.plan();
  for (const parent of roots) has(conflicts, "target_project_exists", parent + "/target");
  const g = await fixture(t);
  await g.folder(images + "/SOURCE");
  await g.write(atProject(app, agentId), { ...binding, project: "SOURCE" });
  await g.write(atProject(delegations, taskId), { ...delegation, project: "another" });
  await g.write(atProject(settlements, taskId), { ...settlement, project: "target" });
  await g.write(indexFile, { ...index, project: "TARGET" });
  const result = await g.blocked();
  for (const location of [images, app]) has(result, "project_name_case_conflict", location + "/source");
  has(result, "invalid_project_state", delegations + "/source");
  has(result, "target_project_exists", settlements + "/source");
  has(result, "target_project_exists", native);
});

test("pending manual or automatic compaction blocks the affected project until settled", async t => {
  const f = await fixture(t), file = atProject(app, agentId);
  const shared = { schemaVersion: 1, conversationId, at };
  await f.write(file, binding);
  for (const compaction of [{ state: "sending" }, { state: "sent" }, { state: "uncertain" },
    { state: "idle", pendingRequestId: otherId }, { pendingRequestId: otherId }]) {
    await f.write(file, { ...binding, compaction });
    has(await f.blocked(), "active_antigravity_delivery", app + "/source");
  }
  await f.write(file, { ...binding, recovery: { state: "waiting", nextAttemptAt: at } });
  has(await f.blocked(), "active_antigravity_delivery", app + "/source");
  await f.write(file, { ...binding, compaction: { state: "idle", pendingRequestId: otherId, handledRequestId: otherId } });
  await f.write(chatFile, { ...shared, compaction: { state: "sent" } });
  await f.write(compactFile, { ...shared, automaticStep: 10, state: "sent" });
  const pending = await f.blocked();
  for (const folder of ["chats", ".targets"]) has(pending, "active_antigravity_delivery", app + "/" + folder);
  await f.write(compactFile, { ...shared, automaticStep: 10, state: "idle", wakeCheckpointStep: 12, lastCheckpointAt: at });
  await f.write(chatFile, { ...shared, compaction: { state: "skipped" } });
  await f.write(app + "/.targets/" + otherId + ".compaction.json", { ...shared, conversationId: otherId, state: "sent" });
  assert.deepEqual((await f.plan()).blockers, []);
});

test("only resolved notifications with every event accounted for can move", async t => {
  const f = await fixture(t), file = atProject(app, agentId);
  const key = "message:private-message";
  const delivery = { state: "resolved", at, resolvedAt: at, resolvedReason: "workflow_ack", events: [key] };
  const deliveries = { [key]: { state: "sent", taskId, at } };
  const row = { ...binding, delivery, deliveries };
  for (const patch of [{ events: [] }, { events: [key, key] }, { events: [key, "message:private-other"] },
    { resolvedReason: "unknown" }, { resolvedAt: null }, { resolvedAt: "2026-12-28T10:00:00Z" }]) {
    await f.write(file, { ...row, delivery: { ...delivery, ...patch } });
    has(await f.blocked(), "invalid_project_state", app + "/source");
  }
  await f.write(file, { ...row, delivery: { ...delivery, resolvedReason: "native_progress" },
    deliveries: { [key]: { state: "uncertain" } } });
  has(await f.blocked(), "active_antigravity_delivery", app + "/source");
  await f.write(file, row);
  const before = await f.tree();
  const report = await f.plan();
  redacted(report);
  assert.deepEqual(report.blockers, []);
  assert.deepEqual(await f.tree(), before);
  await f.apply();
  assert.deepEqual(await f.read(atProject(app, agentId, "target")), { ...row, project: "target" });
});

test("binding identity, outstanding delivery, linked metadata and native index must agree with the receipt", async t => {
  const f = await fixture(t);
  await f.write(atProject(app, agentId), { ...binding, deliveries: { old: { state: "uncertain" } } });
  await f.write(atProject(creations, taskId), creation);
  await f.write(chatFile, { schemaVersion: 2, conversationId });
  await f.write(compactFile, { schemaVersion: 1, conversationId, state: "sending" });
  await f.write(indexFile, { ...index, fingerprint: "b".repeat(64) });
  let result = await f.blocked();
  has(result, "active_antigravity_delivery", app + "/source");
  has(result, "unsupported_runtime_schema", app + "/chats");
  has(result, "active_antigravity_delivery", app + "/.targets");
  has(result, "invalid_antigravity_native_index", native);
  await f.write(atProject(app, agentId), { ...binding, conversationId: otherId });
  await f.write(atProject(creations, taskId), { ...creation, state: "awaiting_user_start" });
  await f.write(indexFile, index);
  result = await f.blocked();
  has(result, "invalid_project_state", app + "/source");
  has(result, "unsupported_antigravity_creation_state", creations + "/source");
  has(result, "invalid_antigravity_native_index", native);
});

test("native task identity, unfinished reservations and contradictory check results block migration", async t => {
  const f = await fixture(t);
  const receipt = atProject(settlements, taskId), opened = atProject(delegations, taskId);
  await f.write(opened, { fingerprint, taskId, state: "preparing", plannedTerminalId: terminalId });
  await f.write(receipt, { ...settlement, checks: [{ command: "node", code: "ok", exitCode: 1 }] });
  let result = await f.blocked();
  has(result, "unfinished_native_delegation", delegations + "/source");
  has(result, "invalid_native_settlement", settlements + "/source");
  await f.write(opened, { ...delegation, agentId: "terminal-claude-" + otherId });
  await f.write(receipt, { ...settlement, status: "blocked", code: "checks_termination_unconfirmed" });
  result = await f.blocked();
  has(result, "invalid_project_state", delegations + "/source");
  has(result, "active_native_settlement", settlements + "/source");
  for (const [parent, name, row] of records.slice(1)) await f.write(atProject(parent, name), { ...row, taskId: "different" });
  result = await f.blocked();
  for (const [parent] of records.slice(1)) has(result, "invalid_project_state", parent + "/source");
});

test("resolved negative results need no new chat, native index or check execution", async t => {
  const f = await fixture(t);
  const failed = { schemaVersion: 1, project: "source", taskId, fingerprint, model: "private-model", cwd: f.root,
    expectedRevision: 2, requestedAt: at, state: "failed", code: "antigravity_model_unavailable" };
  const blocked = { ...settlement, schemaVersion: 1, status: "blocked", code: "checks_failed",
    checks: [{ ...settlement.checks[0], exitCode: 1 }] };
  await f.write(atProject(creations, taskId), failed);
  await f.write(atProject(settlements, taskId), blocked);
  assert.deepEqual((await f.apply()).blockers, []);
  assert.deepEqual(await f.read(atProject(creations, taskId, "target")), { ...failed, project: "target", fingerprintProject: "source" });
  assert.deepEqual(await f.read(atProject(settlements, taskId, "target")), { ...blocked, project: "target" });
  assert.deepEqual(await readdir(f.file(creations)), ["target"]);
});

test("locks at each level, detached locks and recovery sidecars are blockers, never cleanup candidates", async t => {
  const f = await fixture(t);
  await populate(f);
  for (const location of [...roots.map(parent => parent + "/source"), app, native, app + "/.targets", app + "/chats"])
    await f.folder(location + "/private-write.lock");
  await f.folder(".coordinator.lock");
  await f.folder(`${images}/source/${batch}/private-write.lock.release-${otherId}`);
  await f.write(`${delegations}/source/${recovery}-wal`, "private");
  const result = await f.blocked();
  for (const location of [...roots.map(parent => parent + "/source"), app, native, app + "/.targets", app + "/chats", ".coordinator.lock"])
    has(result, "project_write_lock_present", location);
  has(result, "project_lock_cleanup_pending", images + "/source");
  has(result, "unsupported_project_data", delegations + "/source");
});

test("the simulation rejects arbitrary roots, traversal, junctions and linked records/assets", async t => {
  const other = await fixture(t, "ordinary-data-");
  await other.write(atProject(delegations, taskId), delegation);
  const before = await other.tree();
  await assert.rejects(other.apply(), { code: "synthetic_root_required" });
  const f = await fixture(t);
  await assert.rejects(f.apply({ ...change, toProject: "../escape" }), { code: "invalid_project_rename" });
  await f.folder(delegations);
  await symlink(other.file(delegations + "/source"), f.file(delegations + "/source"), "junction");
  await f.folder(images + "/source");
  await symlink(other.root, f.file(`${images}/source/${batch}`), "junction");
  await f.write(atProject(app, agentId, "other"), binding);
  await f.folder(app + "/source");
  await link(f.file(atProject(app, agentId, "other")), f.file(atProject(app, agentId)));
  const result = await f.blocked();
  for (const parent of [delegations, images, app]) has(result, "unsafe_project_path", parent + "/source");
  assert.deepEqual(await other.tree(), before);
});
