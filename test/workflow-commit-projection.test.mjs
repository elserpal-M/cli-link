import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import { getCliChannelSettings, listAgents, readWorkflowProjection, readWorkflowSnapshot,
  withProjectLock, invalidateWorkflowProjections } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-committed-")), project = "synthetic";
  const file = path.join(root, project, "workflow-state.json");
  await withProjectLock(root, project, state => {
    state.tasks = [{ id: "work", title: "Before", attempts: 1, goal: "PRIVATE_GOAL",
      assignedAgentId: "worker", run: { terminalId: "window", runId: "first" } }];
    state.agents = [{ agentId: "worker", runtime: "external", status: "idle", lastSeenAt: new Date().toISOString() }];
    state.messages = [{ id: "message", status: "unread", body: "PRIVATE_MESSAGE" }];
    state.packets = [{ id: "report", body: "PRIVATE_REPORT" }];
  });
  const read = fs.readFile;
  let reads = 0;
  fs.readFile = async (name, ...args) => {
    if (path.resolve(String(name)) === file) reads++;
    return read(name, ...args);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    fs.readFile = read; syncBuiltinESMExports(); invalidateWorkflowProjections(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true });
  });
  return { root, project, file, reads: () => reads,
    compact: () => readWorkflowProjection(root, project, state => state, { metadataOnly: true }),
    full: () => readWorkflowSnapshot(root, project) };
}

test("a committed task/message update feeds the next compact read without decoding history again", async t => {
  const f = await fixture(t);
  await f.compact(); assert.equal(f.reads(), 1);
  let retained;
  await withProjectLock(f.root, f.project, state => {
    retained = state;
    state.tasks[0].title = "Committed";
    state.tasks[0].run.runId = "second";
    state.tasks[0].summary = undefined;
    state.messages[0].status = "read";
    state.agents[0].status = "busy";
    state.cliChannelSettings = { revision: 1, selections: { codex: "synthetic", claude: null } };
  });
  assert.equal(f.reads(), 2, "the write still takes its fresh transaction read");
  retained.tasks[0].title = "Unpersisted caller edit";
  const first = await f.compact();
  assert.equal(first.tasks[0].title, "Committed");
  assert.equal(first.tasks[0].run.runId, "second");
  assert.equal(Object.hasOwn(first.tasks[0], "summary"), false);
  assert.equal(first.messages[0].status, "read");
  assert.equal(first.tasks[0].attempts, 1);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE_/);
  assert.equal((await listAgents(f.root, f.project))[0].status, "busy");
  assert.equal((await getCliChannelSettings(f.root, f.project)).selections.codex, "synthetic");
  first.tasks[0].run.runId = "Caller only";
  assert.equal((await f.compact()).tasks[0].run.runId, "second");
  assert.equal(f.reads(), 2, "post-commit metadata and settings do not recopy history");
  assert.equal((await f.full()).tasks[0].goal, "PRIVATE_GOAL");
  assert.equal(f.reads(), 3, "full reads remain independent and complete");
  t.diagnostic(JSON.stringify({ path: "cold compact -> commit -> compact/settings -> full", workflowReads: 3,
    postCommitCompactReads: 0, scope: "Synthetic IO count, not production latency or RAM" }));
});

test("settings-only consumers keep only settings across a local heartbeat commit", async t => {
  const f = await fixture(t);
  await listAgents(f.root, f.project);
  await withProjectLock(f.root, f.project, state => { state.agents[0].status = "busy"; });
  assert.equal((await listAgents(f.root, f.project))[0].status, "busy");
  assert.equal(f.reads(), 2);
  const settings = await readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: "settings" });
  assert.deepEqual(Object.keys(settings).sort(), ["agents", "revision", "schemaVersion"]);
  await f.compact(); assert.equal(f.reads(), 3, "a settings write does not eagerly retain task metadata");
});

test("failed and explicitly skipped writes never publish uncommitted cache changes", async t => {
  const f = await fixture(t); await f.compact();
  await assert.rejects(withProjectLock(f.root, f.project, state => {
    state.tasks[0].title = "Rejected"; throw new Error("synthetic rejected transaction");
  }), /rejected transaction/);
  assert.equal((await f.compact()).tasks[0].title, "Before");
  await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Skipped"; }, { skipCommit: () => true });
  assert.equal((await f.compact()).tasks[0].title, "Before");
  assert.equal(f.reads(), 3);
  assert.equal((await f.full()).tasks[0].title, "Before");
});

test("external replacement, corruption and explicit invalidation still force fresh reads after a commit", async t => {
  const f = await fixture(t); await f.compact();
  await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Committed"; });
  await f.compact(); assert.equal(f.reads(), 2);
  invalidateWorkflowProjections(f.root);
  await f.compact(); assert.equal(f.reads(), 3);
  const current = await f.full(); current.tasks[0].title = "External";
  await fs.writeFile(f.file + ".next", JSON.stringify(current)); await fs.rename(f.file + ".next", f.file);
  assert.equal((await f.compact()).tasks[0].title, "External");
  await fs.writeFile(f.file, "{corrupt"); await assert.rejects(f.compact(), SyntaxError);
});

test("after-commit edits and failures cannot change the committed compact view or its revision", async t => {
  const f = await fixture(t); const before = await f.compact(); let retained;
  await assert.rejects(withProjectLock(f.root, f.project, state => {
    retained = state; state.tasks[0].title = "Committed";
  }, { afterCommit() { retained.tasks[0].title = "Unsaved"; throw new Error("synthetic after commit"); } }), /after commit/);
  const latest = await f.compact();
  assert.equal(latest.tasks[0].title, "Committed"); assert.equal(latest.revision, before.revision + 1);
  assert.equal(f.reads(), 2);
  assert.equal((await f.full()).tasks[0].title, "Committed");
});

test("a write does not recreate projections invalidated while it was in progress", async t => {
  const f = await fixture(t); await f.compact();
  await withProjectLock(f.root, f.project, state => {
    state.tasks[0].title = "Committed"; invalidateWorkflowProjections(f.root);
  });
  assert.equal((await f.compact()).tasks[0].title, "Committed");
  assert.equal(f.reads(), 3, "invalidated readers are not repopulated by the write");
});

test("an unknown committed file identity discards the old view and preserves the successful receipt", async t => {
  const f = await fixture(t); await f.compact(); const lstat = fs.lstat;
  fs.lstat = async (file, ...args) => path.resolve(String(file)) === f.file && args[0]?.bigint
    ? { isFile: () => true, ino: 0n } : lstat(file, ...args);
  syncBuiltinESMExports();
  try {
    assert.equal(await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Committed"; return "saved"; }), "saved");
  } finally { fs.lstat = lstat; syncBuiltinESMExports(); }
  assert.equal((await f.compact()).tasks[0].title, "Committed");
  assert.equal(f.reads(), 3);
});
