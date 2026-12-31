import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readWorkflowProjection, readWorkflowSnapshot, withProjectLock, workflowFileVersion, invalidateWorkflowProjections } from "../src/workflow.mjs";
import { windowClaim } from "../src/terminal-activity.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-projection-")), project = "synthetic";
  await withProjectLock(root, project, state => {
    state.tasks = [{ id: "task", title: "Before", goal: "PRIVATE_TASK_BODY" }];
    state.messages = [{ id: "message", status: "unread", body: "PRIVATE_MESSAGE_BODY" }];
  });
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  return { root, project, file: path.join(root, project, "workflow-state.json") };
}

function hold(t, f, { fail = false } = {}) {
  const original = fs.readFile, ready = Promise.withResolvers(), gate = Promise.withResolvers();
  let reads = 0, decodes = 0, decodedBytes = 0;
  fs.readFile = async (file, ...args) => {
    if (String(file) !== f.file) return original(file, ...args);
    reads++;
    const bytes = await original(file, ...args);
    const toString = bytes.toString;
    bytes.toString = function (...args) { decodes++; decodedBytes += (args[2] ?? this.length) - (args[1] ?? 0); return toString.apply(this, args); };
    if (reads === 1) { ready.resolve(); await gate.promise; if (fail) throw Object.assign(new Error("synthetic"), { code: "EIO" }); }
    return bytes;
  };
  syncBuiltinESMExports();
  t.after(() => { gate.resolve(); fs.readFile = original; syncBuiltinESMExports(); });
  return { ready: ready.promise, release: gate.resolve, counts: () => ({ reads, decodes }), decodedBytes: () => decodedBytes };
}

test("overlapping settings and metadata decode one history in either arrival order", { timeout: 10000 }, async t => {
  for (const settingsFirst of [true, false]) await t.test(`settings first: ${settingsFirst}`, async sub => {
    const f = await fixture(sub);
    await withProjectLock(f.root, f.project, state => {
      state.agents = [{ agentId: "worker", lastSeenAt: "2026-12-07T00:00:00Z" }];
      state.tasks[0].goal = "PRIVATE_SYNTHETIC_BODY".repeat(3000);
      state.cliChannelSettings = { revision: 3, selections: { codex: "first" } };
    });
    const state = JSON.parse(await fs.readFile(f.file, "utf8")), size = (await fs.stat(f.file)).size;
    invalidateWorkflowProjections(f.root);
    const trace = hold(sub, f), read = settings => readWorkflowProjection(f.root, f.project, value => value,
      { metadataOnly: settings ? "settings" : true });
    const first = read(settingsFirst); await trace.ready;
    const second = read(!settingsFirst); await delay(40); trace.release();
    const values = await Promise.all([first, second]), settings = values[settingsFirst ? 0 : 1], metadata = values[settingsFirst ? 1 : 0];
    assert.equal(trace.counts().reads, 1);
    assert.ok(trace.decodedBytes() < size * 1.1, `same pending history decoded more than once: ${trace.decodedBytes()} / ${size}`);
    assert.deepEqual(settings.cliChannelSettings.selections, { codex: "first" });
    assert.equal(Object.hasOwn(settings, "tasks"), false);
    assert.equal(metadata.tasks[0].title, "Before"); assert.doesNotMatch(JSON.stringify(values), /PRIVATE_/);
    settings.agents[0].agentId = "private-selector"; assert.equal(metadata.agents[0].agentId, "worker");
    const cold = trace.decodedBytes();
    state.revision++; state.agents[0].lastSeenAt = "2026-12-07T00:00:10Z";
    await fs.writeFile(f.file, JSON.stringify(state));
    const changed = await read(false);
    assert.equal(changed.agents[0].lastSeenAt, state.agents[0].lastSeenAt);
    assert.ok(trace.decodedBytes() - cold < cold / 20, "the joined metadata preserves existing per-record reuse");
    assert.equal((await read(true)).agents[0].agentId, "worker");
  });
});

test("settings alone do not retain a window snapshot and mixed corrupt reads fail before cache reuse", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = hold(t, f);
  const settings = readWorkflowProjection(f.root, f.project, value => value, { metadataOnly: "settings" });
  await trace.ready; trace.release(); await settings;
  const decoded = trace.decodedBytes();
  const windows = await readWorkflowProjection(f.root, f.project, value => value, { metadataOnly: true });
  assert.equal(windows.tasks[0].title, "Before"); assert.equal(trace.counts().reads, 2);
  assert.ok(trace.decodedBytes() > decoded, "settings-only request did not introduce a settled metadata cache");
  await fs.writeFile(f.file, '{"schemaVersion":2,"tasks":[{"goal":tru}]}');
  const broken = await Promise.allSettled(["settings", true].map(metadataOnly => readWorkflowProjection(f.root, f.project, value => value, { metadataOnly })));
  for (const result of broken) { assert.equal(result.status, "rejected"); assert.equal(result.reason.name, "SyntaxError"); }
  await fs.writeFile(f.file, JSON.stringify({ schemaVersion: 2, revision: 10, agents: [], tasks: [{ id: "new", title: "Repaired" }], messages: [], packets: [] }));
  assert.equal((await readWorkflowProjection(f.root, f.project, value => value, { metadataOnly: true })).tasks[0].title, "Repaired");
});

test("panel and discovery projections share one pending decode, return separate data and retain no settled snapshot", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = hold(t, f);
  const view = state => ({ tasks: state.tasks.map(({ id, title }) => ({ id, title })) });
  const first = readWorkflowProjection(f.root, f.project, view);
  await trace.ready;
  const others = Array.from({ length: 5 }, () => readWorkflowProjection(f.root, f.project, view));
  await delay(40); trace.release();
  const values = await Promise.all([first, ...others]);
  assert.deepEqual(trace.counts(), { reads: 1, decodes: 1 });
  values[0].tasks[0].title = "caller-only edit";
  for (const value of values.slice(1)) assert.equal(value.tasks[0].title, "Before");
  assert.doesNotMatch(JSON.stringify(values), /PRIVATE_/);
  assert.equal((await readWorkflowProjection(f.root, f.project, view)).tasks[0].title, "Before");
  assert.deepEqual(trace.counts(), { reads: 2, decodes: 2 });
});

test("transaction reads remain their current state and projected return values cannot mutate it", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, async state => {
    state.tasks[0].title = "Inside transaction";
    const view = await readWorkflowProjection(f.root, f.project, state => state.tasks);
    assert.equal(view[0].title, "Inside transaction");
    view[0].title = "not a write";
    assert.equal(state.tasks[0].title, "Inside transaction");
    assert.equal(await readWorkflowSnapshot(f.root, f.project), state);
  });
  assert.equal((await readWorkflowSnapshot(f.root, f.project)).tasks[0].title, "Inside transaction");
});

test("failed pending projections are released for a fresh retry", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = hold(t, f, { fail: true });
  const first = readWorkflowProjection(f.root, f.project, state => state.tasks);
  await trace.ready;
  const second = readWorkflowProjection(f.root, f.project, state => state.messages);
  const settled = Promise.allSettled([first, second]);
  await delay(40); trace.release();
  assert.deepEqual((await settled).map(row => row.reason?.code), ["EIO", "EIO"]);
  assert.equal(trace.counts().reads, 1);
  assert.equal((await readWorkflowProjection(f.root, f.project, state => state.tasks)).length, 1);
  assert.equal(trace.counts().reads, 2);
});

test("fresh actions, project scopes and different read deadlines do not join display work", { timeout: 10000 }, async t => {
  const f = await fixture(t), trace = hold(t, f);
  const first = readWorkflowProjection(f.root, f.project, state => state.tasks);
  await trace.ready;
  const action = readWorkflowSnapshot(f.root, f.project);
  const shorter = readWorkflowProjection(f.root, f.project, state => state.tasks, { waitMs: 1000 });
  const other = await readWorkflowProjection(f.root, "absent", state => state.tasks);
  assert.deepEqual(other, []);
  trace.release(); await Promise.all([first, action, shorter]);
  assert.equal(trace.counts().reads, 3);
});

test("a projection waiting behind a commit identifies the actually read generation", { skip: process.platform !== "win32", timeout: 10000 }, async t => {
  const f = await fixture(t), ready = Promise.withResolvers(), gate = Promise.withResolvers();
  const write = withProjectLock(f.root, f.project, async state => {
    state.tasks[0].title = "Committed"; ready.resolve(); await gate.promise;
  });
  await ready.promise;
  let observed;
  const read = readWorkflowProjection(f.root, f.project, (state, generation) => {
    observed = generation; return state.tasks[0].title;
  });
  await delay(30); gate.resolve(); await write;
  assert.equal(await read, "Committed");
  assert.equal(observed, await workflowFileVersion(f.root, f.project));
});

test("full and metadata-only projections share one copy in either request order", { timeout: 10000 }, async t => {
  for (const metadataFirst of [false, true]) await t.test(`metadata first: ${metadataFirst}`, async sub => {
    const f = await fixture(sub), trace = hold(sub, f);
    const first = readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: metadataFirst });
    await trace.ready;
    const second = readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: !metadataFirst });
    await delay(35); trace.release();
    const values = await Promise.all([first, second]), metadata = values[metadataFirst ? 0 : 1], full = values[metadataFirst ? 1 : 0];
    assert.equal(trace.counts().reads, 1);
    assert.equal(full.tasks[0].goal, "PRIVATE_TASK_BODY"); assert.equal(full.messages[0].body, "PRIVATE_MESSAGE_BODY");
    assert.equal(metadata.tasks[0].title, "Before"); assert.equal(Object.hasOwn(metadata.tasks[0], "goal"), false);
    assert.equal(Object.hasOwn(metadata.messages[0], "body"), false);
    metadata.tasks[0].title = "Changed locally"; assert.equal(full.tasks[0].title, "Before");
  });
});

test("metadata-only legacy reads and transaction views keep their selected fields without writing", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, async state => {
    state.tasks[0].title = "Current transaction";
    const projected = await readWorkflowProjection(f.root, f.project, state => state, { metadataOnly: true });
    assert.equal(projected.tasks[0].title, "Current transaction"); assert.equal(Object.hasOwn(projected.tasks[0], "goal"), false);
    projected.tasks[0].title = "Not a write"; assert.equal(state.tasks[0].title, "Current transaction");
  });
  const legacy = path.join(f.root, "legacy/tasks"); await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, "task.json"), JSON.stringify({ id: "legacy", title: "Old schema", goal: "PRIVATE" }));
  const value = await readWorkflowProjection(f.root, "legacy", state => state, { metadataOnly: true });
  assert.equal(value.tasks[0].title, "Old schema"); assert.equal(Object.hasOwn(value.tasks[0], "goal"), false);
  await assert.rejects(fs.access(path.join(f.root, "legacy/workflow-state.json")), { code: "ENOENT" });
});

test("corrupt discarded history fails metadata reads and a corrected file is read afresh", async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file);
  await fs.writeFile(f.file, '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":tru}]}');
  await assert.rejects(readWorkflowProjection(f.root, f.project, state => state.tasks, { metadataOnly: true }), SyntaxError);
  await fs.writeFile(f.file, bytes);
  assert.equal((await readWorkflowProjection(f.root, f.project, state => state.tasks, { metadataOnly: true }))[0].title, "Before");
});

async function largeProjection(t, { corrupt = false } = {}) {
  const f = await fixture(t);
  const state = await readWorkflowSnapshot(f.root, f.project);
  state.tasks = Array.from({ length: 1024 }, (_, index) => ({ id: `work-${index}`, title: "Synthetic", goal: "x".repeat(4096) }));
  const good = JSON.stringify(state);
  await fs.writeFile(f.file, corrupt ? good.slice(0, -1) + ',"packets":[{"body":tru}]}' : good);
  const generation = await workflowFileVersion(f.root, f.project), original = fs.readFile, started = Promise.withResolvers();
  let reads = 0, decodes = 0;
  fs.readFile = async (file, ...args) => {
    const bytes = await original(file, ...args);
    if (String(file) !== f.file) return bytes;
    const first = ++reads === 1, toString = bytes.toString;
    bytes.toString = function (...args) {
      decodes++;
      if (first && (args[2] ?? 0) >= 256 * 1024) started.resolve();
      return toString.apply(this, args);
    };
    return bytes;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFile = original; syncBuiltinESMExports(); });
  return { ...f, generation, good, started: started.promise, counts: () => ({ reads, decodes }) };
}

test("readers arriving during metadata decoding share bytes and projection while controls remain fresh", { timeout: 10000 }, async t => {
  const f = await largeProjection(t), options = { generation: f.generation, metadataOnly: true };
  const select = state => state.tasks;
  let firstDone = false;
  const first = readWorkflowProjection(f.root, f.project, select, options).then(value => { firstDone = true; return value; });
  await f.started; assert.equal(firstDone, false);
  const joined = readWorkflowProjection(f.root, f.project, select, options);
  const values = await Promise.all([first, joined]);
  assert.equal(f.counts().reads, 1);
  assert.ok(f.counts().decodes < 1100, "the joined caller does not repeat record decoding");
  assert.deepEqual(values[0], values[1]); values[0][0].title = "Caller only"; assert.equal(values[1][0].title, "Synthetic");
  assert.equal(Object.hasOwn(values[1][0], "goal"), false);
  const fresh = await readWorkflowSnapshot(f.root, f.project);
  assert.equal(fresh.tasks[0].goal.length, 4096); assert.equal(f.counts().reads, 2);
  await readWorkflowProjection(f.root, f.project, select, options);
  assert.equal(f.counts().reads, 2, "a later metadata reader reuses the compact view, while the full body was read separately");
});

test("sequential compact readers reuse one file-verified view without sharing mutable values or retaining full bodies", async t => {
  const f = await fixture(t), trace = hold(t, f); trace.release();
  const options = { metadataOnly: true };
  const first = await readWorkflowProjection(f.root, f.project, state => state, options);
  const counts = trace.counts();
  first.tasks[0].title = "caller edit";
  await readWorkflowProjection(f.root, f.project, state => { state.tasks[0].title = "selector edit"; return state; }, options);
  const repeated = await readWorkflowProjection(f.root, f.project, state => state, options);
  assert.equal(repeated.tasks[0].title, "Before");
  assert.deepEqual(trace.counts(), counts);
  assert.doesNotMatch(JSON.stringify(repeated), /PRIVATE_/);
  const full = await readWorkflowSnapshot(f.root, f.project);
  assert.equal(full.tasks[0].goal, "PRIVATE_TASK_BODY");
  assert.equal(trace.counts().reads, counts.reads + 1);
  invalidateWorkflowProjections(f.root);
  await readWorkflowProjection(f.root, f.project, state => state.tasks, options);
  assert.equal(trace.counts().reads, counts.reads + 2);
});

test("read-only selections return isolated values and observe committed metadata changes", async t => {
  const f = await fixture(t), options = { metadataOnly: true, readOnlySelection: true };
  const read = () => readWorkflowProjection(f.root, f.project, state => ({ task: state.tasks[0], message: state.messages[0] }), options);
  await read();
  const result = await read();
  result.task.title = "caller edit";
  result.message.status = "acked";
  const current = await read();
  assert.equal(current.task.title, "Before");
  assert.equal(current.message.status, "unread");
  await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Committed change"; });
  assert.equal((await read()).task.title, "Committed change");
  assert.doesNotMatch(JSON.stringify(current), /PRIVATE_/);
});

test("cached metadata waits for a current Windows writer and returns its committed claim", { skip: process.platform !== "win32", timeout: 10000 }, async t => {
  const f = await fixture(t), options = { metadataOnly: true };
  await readWorkflowProjection(f.root, f.project, state => state, options);
  const ready = Promise.withResolvers(), gate = Promise.withResolvers();
  const writing = withProjectLock(f.root, f.project, async state => {
    state.tasks[0].assignedAgentId = "new-owner"; ready.resolve(); await gate.promise;
  });
  await ready.promise; let resolved = false;
  const reading = Promise.all([false, true].map(readOnlySelection =>
    readWorkflowProjection(f.root, f.project, state => state.tasks[0], { ...options, readOnlySelection }))).then(value => { resolved = true; return value; });
  await delay(30); assert.equal(resolved, false);
  gate.resolve(); await writing;
  for (const task of await reading) assert.equal(task.assignedAgentId, "new-owner");
});

test("only the most recent project's compact metadata is retained", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, "other", state => { state.tasks = [{ id: "other-task" }]; });
  const trace = hold(t, f); trace.release();
  const options = { metadataOnly: true }, read = () => readWorkflowProjection(f.root, f.project, state => state.tasks, options);
  await read(); await read(); assert.equal(trace.counts().reads, 1);
  await readWorkflowProjection(f.root, "other", state => state.tasks, options);
  await read(); assert.equal(trace.counts().reads, 2);
});

test("cached metadata cannot conceal a deleted or corrupted workflow", async t => {
  const f = await fixture(t), options = { metadataOnly: true };
  const read = () => readWorkflowProjection(f.root, f.project, state => state.tasks, options);
  await read(); const original = await fs.readFile(f.file);
  await fs.writeFile(f.file, '{"schemaVersion":2,"packets":[{"body":tru}]}');
  await assert.rejects(read(), SyntaxError);
  await fs.writeFile(f.file, original);
  assert.equal((await read())[0].title, "Before");
  await fs.unlink(f.file); assert.deepEqual(await read(), []);
});

test("window claim checks share compact identities while a later mismatched run remains unconfirmed", async t => {
  const f = await fixture(t);
  const record = { project: f.project, id: "window", runId: "run-1", agentId: "worker" };
  await withProjectLock(f.root, f.project, state => {
    Object.assign(state.tasks[0], { project: f.project, status: "in_progress", priority: 0, createdAt: new Date().toISOString(),
      assignedAgentId: record.agentId, attempts: 1, execution: { agentId: record.agentId, attempt: 1 },
      run: { terminalId: record.id, runId: record.runId } });
  });
  const trace = hold(t, f); trace.release();
  for (let index = 0; index < 4; index++) assert.deepEqual(await windowClaim(f.root, record, {}), { id: "task", attempts: 1 });
  assert.equal(trace.counts().reads, 1);
  await withProjectLock(f.root, f.project, state => { state.tasks[0].run.runId = "replacement-run"; });
  let failure;
  assert.equal(await windowClaim(f.root, record, {}, undefined, code => { failure = code; }), undefined);
  assert.equal(failure, "claim_inconsistent");
});

test("invalidation during decoding isolates later reads and a late failed projection releases its pending entry", { timeout: 10000 }, async t => {
  for (const corrupt of [false, true]) await t.test(`corrupt: ${corrupt}`, async sub => {
    const f = await largeProjection(sub, { corrupt }), options = { generation: f.generation, metadataOnly: true };
    const first = readWorkflowProjection(f.root, f.project, state => state.tasks, options);
    const caught = first.then(value => ({ value }), error => ({ error }));
    await f.started;
    if (!corrupt) {
      invalidateWorkflowProjections(f.root);
      const second = readWorkflowProjection(f.root, f.project, state => state.tasks, options);
      assert.deepEqual(await second, (await caught).value);
      assert.equal(f.counts().reads, 2, "invalidated in-flight bytes never seed the new read epoch");
    } else {
      assert.ok((await caught).error instanceof SyntaxError);
      await fs.writeFile(f.file, f.good);
      assert.equal((await readWorkflowProjection(f.root, f.project, state => state.tasks, options)).length, 1024);
      assert.equal(f.counts().reads, 2, "a failed decoder is removed even when the caller supplies its previous generation");
    }
  });
});

test("new workflow generations decode changed records while preserving full controls and cache isolation", async t => {
  const f = await fixture(t), body = "SYNTHETIC_PRIVATE_HISTORY".repeat(512);
  const state = await readWorkflowSnapshot(f.root, f.project);
  state.tasks = Array.from({ length: 24 }, (_, i) => ({ id: `task-${i}`, title: `Title ${i}`, goal: body }));
  state.messages = Array.from({ length: 24 }, (_, i) => ({ id: `message-${i}`, body }));
  state.packets = Array.from({ length: 24 }, (_, i) => ({ id: `packet-${i}`, body }));
  await fs.writeFile(f.file, JSON.stringify(state));
  const original = fs.readFile; let decoded = 0, reads = 0;
  fs.readFile = async (file, ...args) => {
    const bytes = await original(file, ...args);
    if (String(file) === f.file && Buffer.isBuffer(bytes)) {
      reads++; const toString = bytes.toString;
      bytes.toString = function (...args) { decoded += (args[2] ?? this.length) - (args[1] ?? 0); return toString.apply(this, args); };
    }
    return bytes;
  };
  syncBuiltinESMExports();
  t.after(() => { fs.readFile = original; syncBuiltinESMExports(); });
  const metadata = () => readWorkflowProjection(f.root, f.project, value => value, { metadataOnly: true });
  const first = await metadata(), coldDecoded = decoded;
  state.revision++; state.agents = [{ agentId: "observer", lastSeenAt: "2026-12-06T06:30:00Z" }];
  await fs.writeFile(f.file, JSON.stringify(state)); decoded = 0;
  const heartbeat = await metadata();
  assert.equal(reads, 2, "the new file is copied and validated before reuse");
  assert.equal(heartbeat.agents[0].lastSeenAt, state.agents[0].lastSeenAt);
  assert.ok(decoded < coldDecoded / 50, "unchanged history is not decoded again after a heartbeat");
  state.revision++; state.tasks[0].title = "Fresh task state";
  await fs.writeFile(f.file, JSON.stringify(state)); decoded = 0;
  const updated = await metadata();
  assert.equal(updated.tasks[0].title, "Fresh task state"); assert.equal(first.tasks[0].title, "Title 0");
  assert.ok(decoded < coldDecoded / 20);
  updated.tasks[1].title = "caller only";
  assert.equal((await metadata()).tasks[1].title, "Title 1");
  const full = await readWorkflowSnapshot(f.root, f.project);
  assert.equal(full.tasks[0].goal, body, "controls still read complete original state");
  invalidateWorkflowProjections(f.root); decoded = 0;
  await metadata(); assert.ok(decoded > coldDecoded / 2, "explicit invalidation discards record reuse too");
});
