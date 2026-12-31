import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, lstat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { selectTasks, selectWorkflowMessages, withProjectLock, readWorkflowSnapshot } from "../src/workflow.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "desktop-wake-cache-"));
  const root = path.join(directory, "data"), project = "cache", statePath = path.join(root, project, "workflow-state.json");
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await readFile(sourceUrl, "utf8");
  // Observe only the private discovery cache. Product exports and file locks stay intact.
  assert.equal(source.split("function initialWorkflowRound(").length, 2);
  source += "\nexport { initialWorkflowRound };\nexport const discoveryReads = { count: 0, afterRead: null };\n";
  const readMarker = "const snapshot = await readWorkflowProjection(root, project, workflowDiscoverySnapshot, { metadataOnly: true, readOnlySelection: true });";
  assert.equal(source.split(readMarker).length, 2);
  source = source.replace(readMarker, readMarker + "\n    discoveryReads.count++; await discoveryReads.afterRead?.();");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g, (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const modulePath = path.join(directory, "instrumented.mjs"); await writeFile(modulePath, source);
  const product = await import(pathToFileURL(modulePath));
  const stamp = "2026-11-05T00:00:00.000Z", large = "Unused synthetic payload ".repeat(10000);
  const task = { id: "task", revision: 4, status: "blocked", priority: 2, createdAt: stamp, updatedAt: stamp, kind: "implementation",
    replyToAgentId: "desktop", assignedAgentId: null, targetAgentId: "worker", attempts: 3,
    attemptGeneration: "generation-2", dispatchBlocked: true, dispatchBlocks: 4,
    goal: large, instructions: large, checkpoint: { summary: large }, resultHistory: [{ summary: large }] };
  const message = { id: "message", fromAgentId: "bridge-coordinator", toAgentId: "desktop", taskId: task.id,
    event: "task_updated", taskStatus: "blocked", taskRevision: 4, status: "unread", createdAt: stamp, body: large };
  const state = { schemaVersion: 2, revision: 1, agents: [{ agentId: "worker", notes: large }], tasks: [task],
    messages: [message], packets: [{ id: "packet", body: large }] };
  await mkdir(path.dirname(statePath), { recursive: true }); await writeFile(statePath, JSON.stringify(state));
  let stopped = false;
  const cache = new Map(), rounds = [], round = () => { const result = product.initialWorkflowRound(root, cache, () => !stopped); rounds.push(result); return result; };
  t.after(async () => {
    for (const entry of rounds) entry.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); assert.equal((await lstat(directory)).isSymbolicLink(), false);
    await rm(directory, { recursive: true, force: true });
  });
  return { root, project, statePath, state, cache, round, reads: product.discoveryReads,
    stop() { stopped = true; for (const entry of rounds) entry.close(); cache.clear(); } };
}

test("discovery cache releases unrelated collections and private bodies while preserving notification identity", async t => {
  const f = await fixture(t), originalBytes = await readFile(f.statePath), snapshot = await f.round().read(f.project);
  assert.equal(f.cache.get(f.project).snapshot, snapshot);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 2000, "large task, report and message bodies are not retained by discovery");
  const original = f.state.tasks[0], candidate = selectTasks(snapshot.tasks)[0];
  for (const key of ["id", "revision", "status", "priority", "createdAt", "updatedAt", "kind", "replyToAgentId", "assignedAgentId",
    "targetAgentId", "attempts", "attemptGeneration", "dispatchBlocked", "dispatchBlocks"]) assert.equal(candidate[key], original[key]);
  const options = { toAgentId: "desktop", includeBroadcast: false, excludeStaleReplyNotices: true, taskId: "task", limit: 100 };
  const expected = selectWorkflowMessages(f.state, options).map(({ body, ...metadata }) => metadata);
  assert.deepEqual(selectWorkflowMessages(snapshot, options), expected);
  assert.deepEqual(await readFile(f.statePath), originalBytes, "discovery must not rewrite the full source records");
  const full = await readWorkflowSnapshot(f.root, f.project); assert.equal(full.messages[0].body, f.state.messages[0].body);
  assert.equal(full.tasks[0].instructions, f.state.tasks[0].instructions);
});

test("a read completing after its round closes supplies unchanged later ticks without reparsing", async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.reads.afterRead = async () => { entered.resolve(); await release.promise; };
  const old = f.round(), pending = old.read(f.project); await entered.promise;
  old.close(); release.resolve(); const snapshot = await pending;
  f.reads.afterRead = null;
  for (let i = 0; i < 3; i++) assert.equal(await f.round().read(f.project), snapshot);
  assert.equal(f.reads.count, 1, "closing the old round must not discard a validated compact snapshot");
});

test("a workflow changed during a late read is not cached under its old identity", async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.reads.afterRead = async () => { entered.resolve(); await release.promise; };
  const old = f.round(), pending = old.read(f.project); await entered.promise; old.close();
  await withProjectLock(f.root, f.project, async state => { state.tasks[0].replyToAgentId = "new-owner"; });
  release.resolve(); await pending; f.reads.afterRead = null;
  assert.equal(f.cache.size, 0);
  const latest = await f.round().read(f.project);
  assert.equal(latest.tasks[0].replyToAgentId, "new-owner"); assert.equal(f.reads.count, 2);
});

test("monitor shutdown cannot be repopulated by a delayed read", async t => {
  const f = await fixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.reads.afterRead = async () => { entered.resolve(); await release.promise; };
  const pending = f.round().read(f.project); await entered.promise; f.stop(); release.resolve(); await pending;
  assert.equal(f.cache.size, 0);
});

test("discovery retains only the time and state of queued instructions", async context => {
  const sample = await fixture(context);
  const createdAt = new Date().toISOString();
  await withProjectLock(sample.root, sample.project, state => {
    state.tasks[0].instructions = [
      { status: "received", requestId: "old", body: "Previous context", createdAt },
      { status: "queued", requestId: "new", body: "New context", createdAt },
    ];
  });
  const compact = await sample.round().read(sample.project);
  assert.deepEqual(compact.tasks[0].instructions, [{ status: "queued", createdAt }]);
  const full = await readWorkflowSnapshot(sample.root, sample.project);
  assert.deepEqual(full.tasks[0].instructions.map(item => item.requestId), ["old", "new"]);
});

test("compact discovery preserves revision-aware outcome grouping and keeps questions and corrections", async t => {
  const f = await fixture(t);
  const before = "2026-11-04T23:59:59.000Z", after = "2026-11-05T00:00:01.000Z";
  await withProjectLock(f.root, f.project, async state => {
    for (const [id, kind, createdAt] of [["old-handoff", "handoff", before], ["open-question", "question", before], ["correction", "handoff", after]])
      state.messages.push({ ...state.messages[0], id, kind, fromAgentId: "worker", event: undefined, createdAt });
  });
  const options = { toAgentId: "desktop", includeBroadcast: false, excludeStaleTaskReplies: true, coalesceTaskResults: true,
    excludeFromAgentIds: ["desktop", "bridge-coordinator", "bridge-recovery"], limit: 10 };
  const compact = await f.round().read(f.project), full = await readWorkflowSnapshot(f.root, f.project);
  const ids = value => selectWorkflowMessages(value, options).map(row => row.id);
  assert.deepEqual(ids(full), ["open-question", "correction"]);
  assert.deepEqual(ids(compact), ids(full));
  assert.equal(full.messages.find(row => row.id === "old-handoff").status, "unread", "grouping never acknowledges history");
});

test("new workflow identity invalidates compact discovery and preserves transfer and acknowledgement filtering", async t => {
  const f = await fixture(t), first = f.round(), original = await first.read(f.project); first.close();
  await withProjectLock(f.root, f.project, async state => {
    state.tasks[0].replyToAgentId = "new-desktop";
    state.tasks[0].attemptGeneration = "generation-3";
    state.tasks[0].dispatchBlocks++;
    state.messages[0].status = "acked";
  });
  const latest = await f.round().read(f.project);
  assert.notEqual(latest, original); assert.equal(latest.tasks[0].attemptGeneration, "generation-3");
  assert.equal(latest.tasks[0].dispatchBlocks, 5);
  assert.deepEqual(selectWorkflowMessages(latest, { toAgentId: "desktop", excludeStaleReplyNotices: true }), []);
  assert.deepEqual(selectWorkflowMessages(latest, { toAgentId: "new-desktop", includeAcked: true, excludeStaleTaskReplies: true }), []);
  const late = await first.read(f.project);
  assert.equal(late.tasks[0].replyToAgentId, "new-desktop");
  assert.equal(late.tasks[0].instructions, undefined, "a closed round retains only discovery fields");
  assert.equal(late, latest, "fresh file identity permits reusing the latest compact snapshot");
});
