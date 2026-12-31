import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { refreshTerminalPresence } from "../src/terminals.mjs";
import { heartbeatAgent, heartbeatTerminalAgents, registerAgent, withProjectLock } from "../src/workflow.mjs";

const stamp = time => new Date(time).toISOString();
const deferred = () => Promise.withResolvers();

async function fixture(t, count = 6) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "terminal-presence-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = "presence", directory = path.join(root, ".runtime", "terminals", project);
  await fs.mkdir(directory, { recursive: true });
  const f = { root, project, directory, time: Date.now() + 120000, windows: [], alive: new Set() };
  f.file = path.join(root, project, "workflow-state.json");
  f.receiptFile = path.join(directory, ".agent-heartbeats.json");
  f.path = record => path.join(directory, record.id + ".json");
  f.read = record => fs.readFile(f.path(record), "utf8").then(JSON.parse);
  f.write = record => fs.writeFile(f.path(record), JSON.stringify(record));
  f.snapshot = () => fs.readFile(f.file, "utf8").then(JSON.parse);
  f.deps = { now: () => f.time, isAlive: pid => f.alive.has(pid) };
  for (let index = 0; index < count; index++) {
    const id = randomUUID(), agentType = ["codex", "claude", "antigravity"][index % 3];
    const record = { schemaVersion: 1, id, project, agentId: `terminal-${agentType}-${id}`, agentType,
      runId: randomUUID(), status: "running", runnerPid: 300000 + index * 2, cliPid: 300001 + index * 2,
      lastHeartbeatAt: stamp(f.time - index * 1000), recoverySettings: { intervalSeconds: 180, maxMinutes: 30 },
      recover: true, autoReceive: true, history: [], requests: [], revision: 3 };
    f.windows.push(record); f.alive.add(record.runnerPid); f.alive.add(record.cliPid);
    await f.write(record);
    await registerAgent(root, { project, agentId: record.agentId, agentType, runtime: "external" });
  }
  await withProjectLock(root, project, state => {
    state.agents.forEach(agent => { agent.lastSeenAt = stamp(f.time - 600000); });
    Object.assign(state.agents[0], { status: "unavailable", quality: "degraded", cooldownUntil: stamp(f.time + 300000), failureCount: 4, note: "Keep saved policy", revision: 19 });
    state.tasks.push({ id: "kept", status: "in_progress", attempts: 1, maxAttempts: 1,
      checkpoint: { summary: "Keep checkpoint" }, execution: { agentId: f.windows[0].agentId } });
    state.messages.push({ id: "unread", status: "unread", body: "Keep original unread content" });
    state.packets.push({ id: "historical", body: "x".repeat(1024 * 1024) });
  });
  f.refresh = (record = f.windows[0]) => refreshTerminalPresence(root,
    { project, terminalId: record.id, runId: record.runId }, { ...f.deps, pid: record.runnerPid });
  return f;
}

function traceWorkflow(t, target) {
  const read = fs.readFile, rename = fs.rename, mkdir = fs.mkdir, locks = [];
  const calls = { reads: 0, writes: 0 };
  fs.readFile = async (file, ...args) => { if (path.resolve(String(file)) === target) calls.reads++; return read(file, ...args); };
  fs.rename = async (from, to) => { if (path.resolve(String(to)) === target) calls.writes++; return rename(from, to); };
  fs.mkdir = async (directory, ...args) => {
    if (path.basename(String(directory)).endsWith(".lock")) locks.push(path.resolve(String(directory)));
    return mkdir(directory, ...args);
  };
  syncBuiltinESMExports();
  const restore = () => { fs.readFile = read; fs.rename = rename; fs.mkdir = mkdir; syncBuiltinESMExports(); };
  t.after(restore);
  return { calls, locks, restore };
}

test("presence aggregation bounds registry reads and keeps original records and task state", { timeout: 10000 }, async t => {
  const f = await fixture(t, 12), originalRead = fs.readFile, gate = deferred(), started = deferred();
  for (const window of f.windows) {
    window.requests = [{ id: "old", body: "PRIVATE_REQUEST".repeat(2048) }];
    window.history = [{ event: "kept", details: "PRIVATE_HISTORY".repeat(2048) }];
    await f.write(window);
  }
  const before = await Promise.all(f.windows.map(window => originalRead(f.path(window))));
  const task = (await f.snapshot()).tasks[0];
  let reads = 0, active = 0, peak = 0;
  fs.readFile = async (file, ...args) => {
    if (path.dirname(String(file)) !== f.directory || !/^[0-9a-f-]{36}\.json$/i.test(path.basename(String(file))))
      return originalRead(file, ...args);
    if (++reads === 1) return originalRead(file, ...args); // exact caller precheck
    active++; peak = Math.max(peak, active); if (active >= 4) started.resolve();
    try { await gate.promise; return await originalRead(file, ...args); }
    finally { active--; }
  };
  syncBuiltinESMExports();
  const pending = f.refresh();
  try {
    await started.promise; await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(peak <= 4, `registry reads queued together: ${peak}`);
    gate.resolve(); assert.ok(await pending);
    const receipt = JSON.parse(await originalRead(f.receiptFile, "utf8"));
    assert.equal(receipt.agents.length, 12); assert.doesNotMatch(JSON.stringify(receipt), /PRIVATE_/);
    assert.deepEqual(await Promise.all(f.windows.map(window => originalRead(f.path(window)))), before);
    assert.deepEqual((await f.snapshot()).tasks[0], task);
    t.diagnostic(JSON.stringify({ windows: 12, maximumConcurrentRegistryReads: peak, nativeProcesses: 0 }));
  } finally { gate.resolve(); await pending.catch(() => {}); fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("caller replacement during peer scanning cannot publish old-run heartbeat observations", { timeout: 10000 }, async t => {
  for (const mode of ["replaced", "exited"]) await t.test(mode, async sub => {
    const f = await fixture(sub, 6), caller = f.windows[0], before = await f.snapshot();
    const originalRead = fs.readFile, originalReaddir = fs.readdir; let peerReads = 0, changed = false;
    fs.readdir = async (folder, ...args) => String(folder) === f.directory
      ? f.windows.map(window => window.id + ".json") : originalReaddir(folder, ...args);
    fs.readFile = async (file, ...args) => {
      const bytes = await originalRead(file, ...args);
      if (path.dirname(String(file)) === f.directory && /^[0-9a-f-]{36}\.json$/i.test(path.basename(String(file)))
        && ++peerReads === 6 && !changed) {
        changed = true;
        await f.write({ ...caller, ...(mode === "replaced" ? { runId: randomUUID() } : { status: "exited" }) });
      }
      return bytes;
    };
    syncBuiltinESMExports();
    try {
      if (mode === "replaced") await assert.rejects(f.refresh(), { code: "run_changed" });
      else assert.equal(await f.refresh(), null);
      assert.equal(changed, true); assert.deepEqual(await f.snapshot(), before);
    } finally { fs.readFile = originalRead; fs.readdir = originalReaddir; syncBuiltinESMExports(); }
  });
});

test("six fresh windows share one workflow transaction and preserve all other state", async t => {
  const f = await fixture(t), before = await f.snapshot();
  const originals = await Promise.all(f.windows.map(window => fs.readFile(f.path(window))));
  const trace = traceWorkflow(t, f.file);
  for (const window of f.windows) await heartbeatAgent(f.root, { project: f.project, agentId: window.agentId },
    { now: () => Date.parse(window.lastHeartbeatAt) });
  const baseline = { ...trace.calls };
  assert.deepEqual(baseline, { reads: 6, writes: 6 });
  await fs.writeFile(f.file, JSON.stringify(before));
  trace.calls.reads = 0; trace.calls.writes = 0;
  for (const window of f.windows) {
    const result = await f.refresh(window);
    assert.equal(result.lastSeenAt, window.lastHeartbeatAt);
  }
  assert.deepEqual(trace.calls, { reads: 1, writes: 1 }); trace.restore();
  assert.deepEqual([...new Set(trace.locks)], [path.join(f.root, f.project, ".workflow.lock")], "Both modes use only the existing project lock");
  const expected = structuredClone(before); expected.revision++;
  for (const window of f.windows) expected.agents.find(agent => agent.agentId === window.agentId).lastSeenAt = window.lastHeartbeatAt;
  assert.deepEqual(await f.snapshot(), expected);
  assert.deepEqual(await Promise.all(f.windows.map(window => fs.readFile(f.path(window)))), originals);
  const receipt = JSON.parse(await fs.readFile(f.receiptFile, "utf8"));
  assert.equal(receipt.agents.length, 6);
  assert.ok(!JSON.stringify(receipt).includes("body"));
  t.diagnostic(JSON.stringify({ windows: 6, workflowBytes: (await fs.stat(f.file)).size,
    baselineHistoryReads: baseline.reads, baselineHistoryCommits: baseline.writes, historyReads: 1, historyCommits: 1 }));
});

test("receipt age uses the actual peer observation and preserves the sixty-second boundary", async t => {
  const f = await fixture(t, 2), peer = f.windows[1];
  peer.lastHeartbeatAt = stamp(f.time - 15000); await f.write(peer);
  await f.refresh(); const before = await f.snapshot();
  f.time += 44999;
  for (const window of f.windows) { window.lastHeartbeatAt = stamp(f.time); await f.write(window); }
  const trace = traceWorkflow(t, f.file);
  const covered = await f.refresh(peer); assert.equal(covered.lastSeenAt, before.agents[1].lastSeenAt);
  assert.deepEqual(trace.calls, { reads: 0, writes: 0 });
  f.time++;
  const refreshed = await f.refresh(peer);
  assert.equal(refreshed.lastSeenAt, peer.lastHeartbeatAt);
  assert.deepEqual(trace.calls, { reads: 1, writes: 1 });
});

test("stale, future, dead, unready and mismatched registrations are not refreshed", async t => {
  const f = await fixture(t, 11), before = await f.snapshot();
  const changes = [null, { lastHeartbeatAt: stamp(f.time - 45000) }, { lastHeartbeatAt: stamp(f.time + 1) },
    { status: "starting" }, { lastError: "termination_unconfirmed" }, { cliPid: null },
    { lastHeartbeatAt: "invalid" }, null, null, { agentId: "unrelated" }, null];
  f.alive.delete(f.windows[7].runnerPid);
  for (let index = 1; index < changes.length; index++) if (changes[index]) {
    Object.assign(f.windows[index], changes[index]); await f.write(f.windows[index]);
  }
  await withProjectLock(f.root, f.project, state => {
    state.agents[8].runtime = "desktop";
    state.agents[10].agentType = state.agents[10].agentType === "codex" ? "claude" : "codex";
  });
  const changed = await f.snapshot(); await f.refresh();
  const after = await f.snapshot(), expected = structuredClone(changed);expected.revision++;
  expected.agents[0].lastSeenAt = f.windows[0].lastHeartbeatAt;
  assert.deepEqual(after, expected);
  assert.equal(after.agents[0].status, before.agents[0].status);
});

test("the exact 44999ms observation remains eligible and a stopped caller cannot refresh peers", async t => {
  const f = await fixture(t, 2);
  f.windows[1].lastHeartbeatAt = stamp(f.time - 44999); await f.write(f.windows[1]);
  await f.refresh(); assert.equal((await f.snapshot()).agents[1].lastSeenAt, f.windows[1].lastHeartbeatAt);
  f.time += 60000;
  const before = await f.snapshot();
  f.windows[0].status = "exited"; f.windows[1].lastHeartbeatAt = stamp(f.time); await f.write(f.windows[0]); await f.write(f.windows[1]);
  assert.equal(await f.refresh(), null);
  assert.deepEqual(await f.snapshot(), before);
});

test("a new run cannot use an old receipt and an obsolete runner is rejected", async t => {
  const f = await fixture(t, 1), window = f.windows[0], old = { ...window };
  await f.refresh(); f.time += 15000;
  window.runId = randomUUID(); window.lastHeartbeatAt = stamp(f.time); await f.write(window);
  const trace = traceWorkflow(t, f.file);
  await assert.rejects(f.refresh(old), { code: "run_changed" });
  assert.deepEqual(trace.calls, { reads: 0, writes: 0 });
  assert.equal((await f.refresh(window)).lastSeenAt, window.lastHeartbeatAt);
  assert.deepEqual(trace.calls, { reads: 1, writes: 1 });
});

test("busy workflow does not wait or read history, and ordinary terminal locks remain available", async t => {
  const f = await fixture(t, 1), release = await acquireDirectoryLock(path.join(f.root, f.project, ".workflow.lock"));
  const trace = traceWorkflow(t, f.file);
  try {
    assert.equal(await f.refresh(), null); assert.deepEqual(trace.calls, { reads: 0, writes: 0 });
    const releaseTerminal = await acquireDirectoryLock(path.join(f.directory, ".lock"), { waitMs: 0 }); await releaseTerminal();
  } finally { await release(); }
  assert.ok(await f.refresh());
});

for (const mode of ["new_run", "expired", "registration", "manual_policy"]) test(`queued aggregation freshly observes ${mode} after workflow lock`, async t => {
  const f = await fixture(t, 2), entered = deferred(), release = deferred(), old = { ...f.windows[0] };
  f.deps.presenceWaitMs = 5000;
  const holding = withProjectLock(f.root, f.project, async state => {
    entered.resolve(); await release.promise;
    if (mode === "registration") state.agents[1].runtime = "desktop";
    if (mode === "manual_policy") Object.assign(state.agents[1], { status: "unavailable", quality: "degraded", failureCount: 9 });
  });
  await entered.promise;
  const queued = f.refresh(old);
  let settled = false; queued.then(() => { settled = true; }, () => { settled = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(settled, false);
    const releaseTerminal = await acquireDirectoryLock(path.join(f.directory, ".lock"), { waitMs: 0 });
    try {
      if (mode === "new_run") { f.windows[0].runId = randomUUID(); await f.write(f.windows[0]); }
      if (mode === "expired") f.time += 45000;
    } finally { await releaseTerminal(); }
  } finally { release.resolve(); await holding; }
  if (mode === "new_run") await assert.rejects(queued, { code: "run_changed" });
  else {
    const result = await queued, state = await f.snapshot();
    if (mode === "expired") { assert.equal(result, null); assert.ok(state.agents.every(agent => Date.parse(agent.lastSeenAt) < f.time - 60000)); }
    if (mode === "registration") assert.ok(Date.parse(state.agents[1].lastSeenAt) < f.time - 60000);
    if (mode === "manual_policy") { assert.equal(state.agents[1].status, "unavailable"); assert.equal(state.agents[1].failureCount, 9); }
  }
});

for (const target of ["workflow", "receipt"]) test(`failed ${target} publication cannot suppress the next presence attempt`, async t => {
  const f = await fixture(t, 2), before = await f.snapshot(), rename = fs.rename;
  const destination = target === "workflow" ? f.file : f.receiptFile;
  fs.rename = async (from, to) => { if (path.resolve(to) === destination) throw Object.assign(new Error("Synthetic write failure"), { code: "EIO" }); return rename(from, to); };
  syncBuiltinESMExports();
  try { await assert.rejects(f.refresh(), { code: "EIO" }); }
  finally { fs.rename = rename; syncBuiltinESMExports(); }
  assert.equal(await fs.stat(f.receiptFile).then(() => true, error => { assert.equal(error.code, "ENOENT"); return false; }), false);
  const interim = await f.snapshot();
  assert.equal(interim.revision, before.revision + (target === "receipt" ? 1 : 0));
  assert.ok(await f.refresh());
  assert.equal((await f.snapshot()).revision, before.revision + 1, "An already committed timestamp is not rewritten after a receipt-only failure");
});

test("invalid receipt data is disposable and root/project data cannot share a receipt", async t => {
  const a = await fixture(t, 1), b = await fixture(t, 1);
  await fs.writeFile(a.receiptFile, '{"schemaVersion":1,"agents":{}}');
  await Promise.all([a.refresh(), b.refresh()]);
  assert.notEqual((await fs.readFile(a.receiptFile, "utf8")), await fs.readFile(b.receiptFile, "utf8"));
  a.time += 60000; a.windows[0].lastHeartbeatAt = stamp(a.time); await a.write(a.windows[0]);
  await fs.writeFile(a.receiptFile, "incomplete-json"); assert.ok(await a.refresh());
});

test("an unreadable retired peer is skipped without blocking the caller or changing its agent", async t => {
  const f = await fixture(t, 2), before = await f.snapshot();
  await fs.writeFile(f.path(f.windows[1]), "incomplete-retired-record");
  assert.ok(await f.refresh());
  const after = await f.snapshot();
  assert.equal(after.agents[1].lastSeenAt, before.agents[1].lastSeenAt);
  assert.equal(after.agents[0].lastSeenAt, f.windows[0].lastHeartbeatAt);
  assert.equal(await fs.readFile(f.path(f.windows[1]), "utf8"), "incomplete-retired-record");
});

test("the same terminal identity in another project has its own receipt and workflow", async t => {
  const f = await fixture(t, 1), window = { ...f.windows[0], project: "other" };
  await f.refresh(); const before = await f.snapshot();
  const directory = path.join(f.root, ".runtime", "terminals", window.project);
  await fs.mkdir(directory); await fs.writeFile(path.join(directory, window.id + ".json"), JSON.stringify(window));
  await registerAgent(f.root, { project: window.project, agentId: window.agentId, agentType: window.agentType, runtime: "external" });
  const result = await refreshTerminalPresence(f.root, { project: window.project, terminalId: window.id, runId: window.runId },
    { ...f.deps, pid: window.runnerPid });
  assert.equal(result.lastSeenAt, window.lastHeartbeatAt);
  assert.deepEqual(await f.snapshot(), before);
  assert.ok(await fs.stat(path.join(directory, ".agent-heartbeats.json")));
});

test("workflow observes after locking and ignores expired/future observations without changing state", async t => {
  const f = await fixture(t, 1), window = f.windows[0], before = await f.snapshot();
  const base = { terminalId: window.id, runId: window.runId, agentId: window.agentId, agentType: window.agentType, observedAt: f.time, checkedAt: f.time };
  for (const change of [{ observedAt: f.time - 45000 }, { observedAt: f.time + 1 }, { checkedAt: f.time - 15001 }, { checkedAt: f.time + 1 }, { observedAt: NaN }]) {
    const result = await heartbeatTerminalAgents(f.root, f.project, async () => [{ ...base, ...change }], { now: () => f.time });
    assert.deepEqual(result, { agents: [], updated: false });
  }
  assert.deepEqual(await f.snapshot(), before);
});

test("two independent Node processes share the durable heartbeat receipt", { timeout: 15000 }, async t => {
  const f = await fixture(t, 1), window = f.windows[0];
  window.runnerPid = process.pid; window.cliPid = process.pid; await f.write(window);
  const before = await f.snapshot(), module = new URL("../src/terminals.mjs", import.meta.url).href;
  const script = `import { refreshTerminalPresence } from ${JSON.stringify(module)};
    const [root, project, terminalId, runId, runnerPid, time] = process.argv.slice(1);
    const result = await refreshTerminalPresence(root, {project, terminalId, runId}, {pid:Number(runnerPid), now:()=>Number(time)});
    process.stdout.write(JSON.stringify(result));`;
  const call = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, f.root, f.project, window.id, window.runId, String(process.pid), String(f.time)], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = ""; child.stdout.on("data", data => out += data); child.stderr.on("data", data => err += data);
    const timeout = setTimeout(() => child.kill(), 10000);
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", code => { clearTimeout(timeout); if (code === 0) resolve(JSON.parse(out)); else reject(new Error(`Child ${code}: ${err}`)); });
  });
  const results = await Promise.all([call(), call()]);
  assert.ok(results.some(Boolean));
  assert.equal((await f.snapshot()).revision, before.revision + 1);
  assert.equal((await f.snapshot()).agents[0].lastSeenAt, window.lastHeartbeatAt);
});
