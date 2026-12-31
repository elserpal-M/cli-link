import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { listAgentPage, listAgents, getCliChannelSettings, readWorkflowProjection, withProjectLock, invalidateWorkflowProjections } from "../src/workflow.mjs";
import { configureDesktopRecovery } from "../src/desktop-wake.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-agent-reads-")), project = "agents";
  const file = path.join(root, project, "workflow-state.json"), read = fs.readFile;
  const stamp = new Date().toISOString();
  const state = { schemaVersion: 2, revision: 1, agents: ["b", "a"].map(agentId => ({
    schemaVersion: 1, agentId, project, runtime: "desktop", agentType: "codex", status: "idle", quality: "normal", revision: 1,
    lastSeenAt: stamp, notes: { retained: "Synthetic agent metadata" }, capabilities: ["review"] })),
    tasks: [{ id: "task", goal: "Unrelated synthetic history ".repeat(20000) }], messages: [], packets: [] };
  await fs.mkdir(path.dirname(file)); await fs.writeFile(file, JSON.stringify(state));
  const f = { root, project, file, state, reads: 0, gates: [], read, afterRead: null, decodedSizes: [] };
  fs.readFile = async (name, ...args) => {
    if (path.resolve(String(name)) !== file) return read(name, ...args);
    f.reads++; const bytes = await read(name, ...args);
    if (Buffer.isBuffer(bytes)) {
      const toString = bytes.toString;
      bytes.toString = function (...args) { f.decodedSizes.push((args[2] ?? this.length) - (args[1] ?? 0)); return toString.apply(this, args); };
    }
    await f.afterRead?.(); return bytes;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    for (const gate of f.gates) gate.resolve();
    fs.readFile = read; syncBuiltinESMExports();
    invalidateWorkflowProjections(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true });
  });
  f.gate = () => { const gate = Promise.withResolvers(); f.gates.push(gate); return gate; };
  return f;
}

test("agent discovery pages recent registrations without changing the internal full-array contract", async t => {
  const f = await fixture(t), now = Date.now();
  const ids = Array.from({ length: 103 }, (_, i) => `agent-${String(i).padStart(3, "0")}`);
  f.state.agents = ids.map((agentId, i) => ({ ...f.state.agents[0], agentId, displayName: `Window ${i}`,
    status: "available", lastSeenAt: new Date(now - Math.floor((ids.length - 1 - i) / 2) * 1000).toISOString(),
    note: "Registration detail", channel: null })).reverse();
  await fs.writeFile(f.file, JSON.stringify(f.state));
  const read = options => listAgentPage(f.root, f.project, options);
  const first = await read();
  assert.equal(first.project, f.project); assert.equal(first.limit, 50); assert.equal(first.total, 103);
  assert.equal(first.agents.length, 50); assert.equal(first.hasMore, true);
  assert.deepEqual(first.agents.slice(0, 3).map(row => row.agentId), ["agent-101", "agent-102", "agent-099"]);
  assert.deepEqual(Object.keys(first.agents[0]).sort(), ["agentId", "agentType", "runtime", "displayName", "status",
    "effectiveStatus", "stale", "coolingDown", "lastSeenAt", "ageMs"].sort());
  assert.equal(first.agents[0].runtime, "desktop");
  await timers.setTimeout(5);
  const second = await read({ cursor: first.nextCursor });
  const last = await read({ cursor: second.nextCursor });
  assert.equal(last.agents.length, 3); assert.equal(last.hasMore, false); assert.ok(!Object.hasOwn(last, "nextCursor"));
  const all = [...first.agents, ...second.agents, ...last.agents];
  assert.deepEqual(all.map(row => row.agentId).sort(), ids);
  assert.ok(all.every((row, i) => !i || all[i - 1].lastSeenAt > row.lastSeenAt
    || all[i - 1].lastSeenAt === row.lastSeenAt && all[i - 1].agentId < row.agentId));
  const internal = await listAgents(f.root, f.project);
  assert.ok(Array.isArray(internal)); assert.deepEqual(internal.map(row => row.agentId), ids);
  const full = await read({ compact: false, limit: 500 });
  assert.deepEqual(full.agents[0], { ...internal[101], ageMs: full.agents[0].ageMs });
  assert.equal(full.agents[0].note, "Registration detail");
  full.agents[0].capabilities.push("changed");
  assert.deepEqual((await read({ compact: false })).agents[0].capabilities, ["review"]);
  for (const options of [{ status: "available" }, { nameContains: "agent" }, { compact: false }, { lastSeenAfter: "2000-01-01T00:00:00Z" }])
    await assert.rejects(read({ ...options, cursor: first.nextCursor }), /Agent page changed/);
  await assert.rejects(listAgentPage(f.root, "other", { cursor: first.nextCursor }), /Agent page changed/);
  await assert.rejects(read({ cursor: first.nextCursor + "!" }), /Invalid agent cursor/);
  const saved = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString());
  const badOffset = Buffer.from(JSON.stringify({ ...saved, offset: 104 })).toString("base64url");
  await assert.rejects(read({ cursor: badOffset }), /agent offset/);
  f.state.agents.at(-1).lastSeenAt = new Date(now + 1000).toISOString();
  await fs.writeFile(f.file, JSON.stringify(f.state));
  await assert.rejects(read({ cursor: first.nextCursor }), /Agent page changed/);
});

test("agent pages filter effective availability, case-insensitive IDs and names, and strictly newer ISO times", async t => {
  const f = await fixture(t), now = Date.now(), stamp = new Date(now).toISOString();
  const saved = { ...f.state.agents[0], status: "available", lastSeenAt: stamp };
  f.state.agents = [{ ...saved, agentId: "Alpha", displayName: "Review Desk" },
    { ...saved, agentId: "beta", status: "degraded", displayName: "Review CLI", lastSeenAt: new Date(now - 1000).toISOString() },
    { ...saved, agentId: "stale", lastSeenAt: new Date(now - 600000).toISOString() },
    { ...saved, agentId: "cool", cooldownUntil: new Date(now + 600000).toISOString() }];
  await fs.writeFile(f.file, JSON.stringify(f.state));
  const read = options => listAgentPage(f.root, f.project, options);
  const ids = async options => (await read(options)).agents.map(row => row.agentId);
  assert.deepEqual(await ids({ status: "available" }), ["Alpha"]);
  assert.deepEqual(await ids({ status: "degraded", nameContains: "reVIEW" }), ["beta"]);
  assert.deepEqual(await ids({ nameContains: "LPHa" }), ["Alpha"]);
  assert.deepEqual(await ids({ nameContains: "REVIEW", lastSeenAfter: f.state.agents[1].lastSeenAt }), ["Alpha"]);
  assert.deepEqual(await ids({ lastSeenAfter: stamp.replace("Z", "+00:00") }), []);
  const offline = await read({ status: "unavailable" });
  assert.deepEqual(offline.agents.map(row => [row.agentId, row.status, row.stale, row.coolingDown]),
    [["cool", "available", false, true], ["stale", "available", true, false]]);
  for (const options of [{ status: "offline" }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { compact: 1 },
    { lastSeenAfter: "yesterday" }, { lastSeenAfter: "2026-01-01" }, { lastSeenAfter: "2026-02-30T00:00:00Z" },
    { nameContains: "" }, { cursor: "?" }, { cursor: "foo" }])
    await assert.rejects(read(options));
});

test("overlapping agent and full display reads share one file copy and keep independent results", async t => {
  const f = await fixture(t), arrived = f.gate(), release = f.gate();
  f.afterRead = async () => { arrived.resolve(); await release.promise; };
  const first = listAgents(f.root, f.project); await arrived.promise;
  const second = listAgents(f.root, f.project), display = readWorkflowProjection(f.root, f.project, state => state.tasks);
  await new Promise(resolve => setTimeout(resolve, 30)); release.resolve();
  const [a, b, tasks] = await Promise.all([first, second, display]);
  assert.equal(f.reads, 1);
  // Health age is computed at each projection, not frozen with shared bytes.
  const registration = rows => rows.map(({ ageMs, ...row }) => row);
  assert.deepEqual(registration(a), registration(b));
  for (const row of [...a, ...b]) {
    assert.ok(Number.isFinite(row.ageMs) && row.ageMs >= 0);
    assert.ok(row.ageMs <= Date.now() - Date.parse(row.lastSeenAt));
  }
  assert.deepEqual(a.map(row => row.agentId), ["a", "b"]);
  assert.deepEqual(tasks, f.state.tasks); a[0].notes.retained = "Changed copy";
  assert.equal(b[0].notes.retained, "Synthetic agent metadata");
  f.afterRead = null;
  f.state.agents[0].runtime = "external"; await fs.writeFile(f.file, JSON.stringify(f.state));
  const latest = await listAgents(f.root, f.project);
  assert.equal(f.reads, 2); assert.equal(latest.find(row => row.agentId === "b").runtime, "external");
});

test("agent checks inside a transaction see its uncommitted registrations without another read", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, async state => {
    const copiesBefore = f.reads;
    state.agents[0].runtime = "external";
    const agents = await listAgents(f.root, f.project);
    assert.equal(f.reads, copiesBefore); assert.equal(agents.find(row => row.agentId === "b").runtime, "external");
    agents[0].notes.retained = "Changed copy";
    assert.equal(state.agents.find(row => row.agentId === "a").notes.retained, "Synthetic agent metadata");
  });
});

test("a rejected shared read does not survive into a repaired workflow", async t => {
  const f = await fixture(t); await listAgents(f.root, f.project);
  await fs.writeFile(f.file, "{broken");
  const failures = await Promise.allSettled([listAgents(f.root, f.project), listAgents(f.root, f.project)]);
  assert.ok(failures.every(row => row.status === "rejected"));
  await fs.writeFile(f.file, JSON.stringify(f.state)); assert.equal((await listAgents(f.root, f.project)).length, 2);
});

test("separate registration and channel reads reuse only the current compact settings", async t => {
  const f = await fixture(t);
  f.state.tasks = Array.from({ length: 80 }, (_, i) => ({ id: `work-${i}`, goal: "Unrelated history ".repeat(1000) }));
  f.state.cliChannelSettings = { revision: 4, selections: { codex: "saved", claude: null, antigravity: "agy" } };
  await fs.writeFile(f.file, JSON.stringify(f.state));
  const first = await listAgents(f.root, f.project);
  assert.deepEqual(await getCliChannelSettings(f.root, f.project), f.state.cliChannelSettings);
  first[0].notes.retained = "Changed copy";
  assert.equal((await listAgents(f.root, f.project))[0].notes.retained, "Synthetic agent metadata");
  assert.equal(f.reads, 1, "later controls need no second history read for the same file");
  assert.ok(Math.max(...f.decodedSizes) < Buffer.byteLength(JSON.stringify(f.state)) / 50,
    "a cold settings read validates one history record at a time, not one full history string");
  const info = await fs.stat(f.file);
  f.state.agents[0].runtime = "external"; f.state.cliChannelSettings.selections.codex = "newer";
  const replacement = f.file + ".next";
  await fs.writeFile(replacement, JSON.stringify(f.state)); await fs.utimes(replacement, info.atime, info.mtime);
  await fs.rename(replacement, f.file);
  assert.equal((await getCliChannelSettings(f.root, f.project)).selections.codex, "newer");
  assert.equal((await listAgents(f.root, f.project)).find(row => row.agentId === "b").runtime, "external");
  assert.equal(f.reads, 2, "atomic replacement invalidates the old settings even with restored mtime");
  invalidateWorkflowProjections(f.root);
  await listAgents(f.root, f.project); assert.equal(f.reads, 3);
});

test("a completed display projection warms registrations without retaining its task data", async t => {
  const f = await fixture(t);
  const display = await readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: true });
  display.agents[0].runtime = "changed-by-caller";
  const shape = await readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: "settings" });
  assert.deepEqual(Object.keys(shape).sort(), ["agents", "revision", "schemaVersion"]);
  assert.equal(shape.agents[0].runtime, "desktop");
  shape.agents[0].notes.retained = "Changed again";
  assert.equal((await listAgents(f.root, f.project)).find(row => row.agentId === "b").notes.retained, "Synthetic agent metadata");
  assert.equal(f.reads, 1);
});

test("cached registrations still wait for the Windows writer and see its committed change", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t); await listAgents(f.root, f.project);
  const inside = f.gate(), release = f.gate();
  const writer = withProjectLock(f.root, f.project, async state => {
    state.agents[0].status = "unavailable";
    inside.resolve(); await release.promise;
  });
  await inside.promise;
  let finished = false;
  const reader = listAgents(f.root, f.project).then(value => { finished = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(finished, false, "cached identity must not bypass a writer already holding the project lock");
  release.resolve(); await writer;
  assert.equal((await reader).find(row => row.agentId === "b").status, "unavailable");
});

test("a cached control does not rejoin an obsolete display decode after waiting for a writer", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t); await listAgents(f.root, f.project);
  const decoding = f.gate(), finishDecode = f.gate(), writing = f.gate(), finishWrite = f.gate();
  const immediate = timers.setImmediate;
  let held = false;
  timers.setImmediate = (...args) => {
    if (!held) { held = true; decoding.resolve(); return finishDecode.promise; }
    return immediate(...args);
  };
  syncBuiltinESMExports();
  const oldDisplay = readWorkflowProjection(f.root, f.project, state => state.agents, { metadataOnly: true });
  let writer, reader;
  try {
    await decoding.promise;
    writer = withProjectLock(f.root, f.project, async state => {
      state.agents[0].status = "unavailable"; writing.resolve(); await finishWrite.promise;
    });
    await writing.promise;
    reader = listAgents(f.root, f.project);
    await new Promise(resolve => setTimeout(resolve, 30)); finishWrite.resolve(); await writer;
    const latest = await Promise.race([reader, timers.setTimeout(2000).then(() => null)]);
    assert.ok(latest, "a current settings read must not wait for the obsolete display projection");
    assert.equal(latest.find(row => row.agentId === "b").status, "unavailable");
  } finally {
    finishWrite.resolve(); finishDecode.resolve(); timers.setImmediate = immediate; syncBuiltinESMExports();
    await Promise.allSettled([oldDisplay, writer, reader].filter(Boolean));
  }
  assert.equal((await oldDisplay).find(row => row.agentId === "b").status, "idle", "the old display keeps its own valid snapshot");
  const reads = f.reads;
  assert.equal((await listAgents(f.root, f.project)).find(row => row.agentId === "b").status, "unavailable");
  assert.equal(f.reads, reads, "a late old display result must not displace the newer compact settings");
});

test("two settings-only Desktop saves share registration reads without changing wake or Goal choices", async t => {
  const f = await fixture(t), inputs = [];
  for (const agentId of ["a", "b"]) {
    const threadId = randomUUID(), folder = path.join(f.root, ".runtime/desktop-wake", f.project);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, agentId + ".json"), JSON.stringify({ schemaVersion: 1, project: f.project, agentId, threadId, revision: 1,
      enabled: false, context: { threadId, pipePath: "SYNTHETIC_ONLY" }, deliveries: {},
      recovery: { enabled: false, state: "disabled", resumeGoal: false, intervalSeconds: 1, maxMinutes: 0 } }));
    inputs.push({ project: f.project, agentId, expectedRevision: 1, intervalSeconds: 3 });
  }
  const arrived = f.gate(), release = f.gate(); f.afterRead = async () => { arrived.resolve(); await release.promise; };
  const deps = { connectApp: async () => assert.fail("settings-only save must not connect to native app") };
  const first = configureDesktopRecovery(f.root, inputs[0], deps); await arrived.promise;
  const second = configureDesktopRecovery(f.root, inputs[1], deps);
  await new Promise(resolve => setTimeout(resolve, 30)); release.resolve();
  const results = await Promise.all([first, second]);
  assert.equal(f.reads, 1);
  for (const value of results) {
    assert.equal(value.revision, 2); assert.equal(value.enabled, false);
    assert.equal(value.recovery.intervalSeconds, 3); assert.equal(value.recovery.enabled, false); assert.equal(value.recovery.resumeGoal, false);
  }
  assert.deepEqual(JSON.parse(await f.read(f.file, "utf8")), f.state, "settings saves must not rewrite the workflow");
});
