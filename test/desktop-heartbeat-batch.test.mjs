import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { heartbeatAgent, registerAgent, createTask, withProjectLock } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-heartbeat-batch-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true, force: true });
  });
  const f = { root, project: "heartbeats", time: Date.now() };
  f.file = path.join(root, f.project, "workflow-state.json");
  f.snapshot = () => fs.readFile(f.file, "utf8").then(JSON.parse);
  f.edit = operation => withProjectLock(root, f.project, operation);
  f.beat = (agentId, observedAt = f.time) => heartbeatAgent(root, { project: f.project, agentId },
    { desktopObservedAt: observedAt, now: () => f.time });
  for (const [agentId, runtime] of [["a", "desktop"], ["b", "desktop"], ["cli", "cli"]])
    await registerAgent(root, { project: f.project, agentId, agentType: "codex", runtime });
  await createTask(root, { project: f.project, taskId: "retained", title: "Synthetic", goal: "Keep task ownership and budget", maxAttempts: 2 });
  await f.edit(state => {
    for (const agent of state.agents) agent.lastSeenAt = new Date(f.time - 600000).toISOString();
    Object.assign(state.agents.find(agent => agent.agentId === "a"), { status: "unavailable", quality: "degraded",
      failureCount: 3, cooldownUntil: new Date(f.time + 300000).toISOString(), revision: 17, note: "User policy" });
  });
  f.expected = (before, ids, revisions = 1) => {
    const expected = structuredClone(before); expected.revision += revisions;
    for (const id of ids) expected.agents.find(agent => agent.agentId === id).lastSeenAt = new Date(f.time).toISOString();
    return expected;
  };
  return f;
}

test("concurrent Desktop heartbeats commit one fresh project transaction and preserve all other fields", async t => {
  const f = await fixture(t), before = await f.snapshot();
  const [a, b, missing, cli] = await Promise.all([f.beat("a"), f.beat("b"), f.beat("missing"), f.beat("cli")]);
  assert.equal(a.agentId, "a"); assert.equal(a.effectiveStatus, "unavailable"); assert.equal(a.coolingDown, true);
  assert.equal(b.agentId, "b"); assert.equal(missing, null); assert.equal(cli, null);
  assert.deepEqual(await f.snapshot(), f.expected(before, ["a", "b"]));
  assert.deepEqual(await Promise.all([f.beat("a"), f.beat("b")]), [null, null]);
  assert.deepEqual(await f.snapshot(), f.expected(before, ["a", "b"]), "a null batch does not commit");
  f.time += 60000;
  const nextBefore = await f.snapshot(); await Promise.all([f.beat("a"), f.beat("b")]);
  assert.deepEqual(await f.snapshot(), f.expected(nextBefore, ["a", "b"]), "later observations take a fresh transaction");
});

for (const mode of ["expired", "future", "nonfinite"]) test(`a ${mode} observation cannot refresh its agent within a valid batch`, async t => {
  const f = await fixture(t), before = await f.snapshot();
  const invalid = mode === "expired" ? f.time - 15001 : mode === "future" ? f.time + 1 : NaN;
  const results = await Promise.all([f.beat("a", invalid), f.beat("b")]);
  assert.equal(results[0], null); assert.equal(results[1].agentId, "b");
  assert.deepEqual(await f.snapshot(), f.expected(before, ["b"]));
});

test("duplicate observations keep the existing per-agent heartbeat throttle", async t => {
  const f = await fixture(t), before = await f.snapshot();
  const results = await Promise.all([f.beat("a"), f.beat("a"), f.beat("b")]);
  assert.equal(results[0].agentId, "a"); assert.equal(results[1], null); assert.equal(results[2].agentId, "b");
  assert.deepEqual(await f.snapshot(), f.expected(before, ["a", "b"]));
});

for (const mode of ["registration", "expired", "policy"]) test(`queued batch rechecks ${mode} under the real project lock`, async t => {
  const f = await fixture(t), ready = Promise.withResolvers(), release = Promise.withResolvers();
  const holder = f.edit(async state => {
    ready.resolve(); await release.promise;
    if (mode === "registration") state.agents.find(agent => agent.agentId === "a").runtime = "external";
    if (mode === "policy") Object.assign(state.agents.find(agent => agent.agentId === "b"), { status: "unavailable", quality: "degraded", note: "Changed while queued", failureCount: 9 });
  });
  await ready.promise;
  let finished = false;
  const queued = Promise.all([f.beat("a"), f.beat("b")]).then(value => { finished = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve)); assert.equal(finished, false);
    if (mode === "expired") f.time += 16000;
  } finally { release.resolve(); await holder; }
  const results = await queued, after = await f.snapshot();
  if (mode === "expired") { assert.deepEqual(results, [null, null]); assert.ok(after.agents.every(agent => Date.parse(agent.lastSeenAt) < f.time - 60000)); }
  else {
    assert.equal(results[1].agentId, "b");
    if (mode === "registration") { assert.equal(results[0], null); assert.equal(after.agents.find(agent => agent.agentId === "a").runtime, "external"); }
    else { assert.equal(results[1].effectiveStatus, "unavailable"); assert.equal(results[1].failureCount, 9); assert.equal(results[1].note, "Changed while queued"); }
  }
});

test("concurrent Desktop batches are isolated by data root and project", async t => {
  const a = await fixture(t), b = await fixture(t), otherProject = "another";
  await registerAgent(a.root, { project: otherProject, agentId: "a", agentType: "codex", runtime: "desktop" });
  await withProjectLock(a.root, otherProject, state => { state.agents[0].lastSeenAt = new Date(a.time - 600000).toISOString(); });
  const beforeA = await a.snapshot(), beforeB = await b.snapshot();
  const otherFile = path.join(a.root, otherProject, "workflow-state.json"), otherBefore = JSON.parse(await fs.readFile(otherFile, "utf8"));
  await Promise.all([a.beat("a"), a.beat("b"), b.beat("a"), b.beat("b"),
    heartbeatAgent(a.root, { project: otherProject, agentId: "a" }, { desktopObservedAt: a.time, now: () => a.time })]);
  assert.deepEqual(await a.snapshot(), a.expected(beforeA, ["a", "b"]));
  assert.deepEqual(await b.snapshot(), b.expected(beforeB, ["a", "b"]));
  otherBefore.revision++; otherBefore.agents[0].lastSeenAt = new Date(a.time).toISOString();
  assert.deepEqual(JSON.parse(await fs.readFile(otherFile, "utf8")), otherBefore);
});

test("a failed batch publishes no partial heartbeat and a new batch can recover", async t => {
  const f = await fixture(t), before = await f.snapshot(), original = fs.rename;
  let failures = 0;
  fs.rename = async (from, to) => {
    if (path.resolve(to) === f.file) { failures++; throw Object.assign(new Error("Synthetic atomic save failure"), { code: "EIO" }); }
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    const results = await Promise.allSettled([f.beat("a"), f.beat("b")]);
    assert.equal(failures, 1); assert.ok(results.every(result => result.status === "rejected" && result.reason.code === "EIO"));
    assert.deepEqual(await f.snapshot(), before);
  } finally { fs.rename = original; syncBuiltinESMExports(); }
  await Promise.all([f.beat("a"), f.beat("b")]);
  assert.deepEqual(await f.snapshot(), f.expected(before, ["a", "b"]));
});

test("an invalid identity cannot enter or poison another Desktop batch", async t => {
  const f = await fixture(t), before = await f.snapshot();
  const results = await Promise.allSettled([f.beat("a"), f.beat("../bad"), f.beat("b")]);
  assert.equal(results[0].status, "fulfilled"); assert.equal(results[1].status, "rejected"); assert.equal(results[2].status, "fulfilled");
  assert.deepEqual(await f.snapshot(), f.expected(before, ["a", "b"]));
});
