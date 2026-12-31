import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { heartbeatAgent, heartbeatTerminalAgents, invalidateWorkflowProjections, readWorkflowProjection, readWorkflowSnapshot, registerAgent, setAgentStatus, withProjectLock, workflowFileVersion } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "workflow-stream-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = "fixture", file = path.join(root, project, "workflow-state.json");
  return { root, project, file, snapshot: () => fs.readFile(file, "utf8") };
}

test("chunked workflow writes retain exact JSON bytes, Unicode, optional fields and future metadata", async t => {
  const f = await fixture(t);
  let expected;
  await withProjectLock(f.root, f.project, state => {
    state.tasks = [{ id: "kept", revision: 7, attempts: 2, maxAttempts: 2, execution: { agentId: "owner" } }];
    state.messages = [undefined, null, { body: "\"\\\n中文🕊️", ackedBy: ["owner"], omitted: undefined }];
    state.packets = Array.from({ length: 32 }, (_, i) => ({ id: `packet-${i}`, body: "中文🕊️".repeat(1000) }));
    state.futureMetadata = { nested: [true, null, 12.5], key: "retained" };
    state.unknownList = [null, { key: "also retained" }];
    state.unset = undefined;
    expected = JSON.stringify({ ...state, revision: state.revision + 1 }) + "\n";
  });
  assert.equal(await f.snapshot(), expected);
  assert.deepEqual(await readWorkflowSnapshot(f.root, f.project), JSON.parse(expected));
});

test("heartbeat commits bounded chunks and only changes lastSeenAt and the workflow revision", async t => {
  const f = await fixture(t), time = Date.now() + 60000;
  await registerAgent(f.root, { project: f.project, agentId: "owner", agentType: "codex", runtime: "external" });
  await withProjectLock(f.root, f.project, state => {
    state.tasks.push({ id: "active", assignedAgentId: "owner", status: "in_progress", revision: 9, attempts: 1, maxAttempts: 2 });
    state.messages.push({ id: "unread", body: "Keep unread", ackedBy: [] });
    state.packets = Array.from({ length: 256 }, (_, i) => ({ id: `packet-${i}`, body: "中🕊".repeat(1024) }));
  });
  const before = JSON.parse(await f.snapshot()), original = fs.writeFile;
  const sizes = [];
  fs.writeFile = async (file, data, options) => {
    if (String(file).startsWith(f.file + ".")) {
      assert.equal(typeof data, "object");
      const chunks = data;
      data = (function* () { for (const chunk of chunks) { sizes.push(Buffer.byteLength(chunk)); yield chunk; } })();
    }
    return original(file, data, options);
  };
  syncBuiltinESMExports();
  try { await heartbeatAgent(f.root, { project: f.project, agentId: "owner" }, { now: () => time }); }
  finally { fs.writeFile = original; syncBuiltinESMExports(); }
  const expected = structuredClone(before);
  expected.revision++; expected.agents[0].lastSeenAt = new Date(time).toISOString();
  assert.deepEqual(JSON.parse(await f.snapshot()), expected);
  assert.ok(sizes.length > 1);
  assert.ok(Math.max(...sizes) < 1024 * 1024, "Small records do not create a whole-history write buffer");
});

test("heartbeat preserves validated history bytes across UTF-8 chunks, cached projections and external changes", async context => {
  const { root, project, file, snapshot } = await fixture(context);
  const agentId = "observer", time = Date.now() + 60000;
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  const original = JSON.parse(await snapshot());
  original.futureField = { marker: "retained" };
  const history = '[ { "id": "task", "title": "visible", "goal": "' + "中💡".repeat(80000) + '\\u4e2d" } ]';
  const source = JSON.stringify(original).replace('"tasks":[]', `"tasks":${history}`)
    .replace('"packets":[]', '"packets":[ {"body":"PRIVATE"} ]');
  await fs.writeFile(file, source);
  const compact = () => readWorkflowProjection(root, project, state => state, { metadataOnly: true });
  assert.equal((await compact()).tasks[0].title, "visible");
  const changed = source.replace('"visible"', '"replaced"').replace('"messages":[]', '"messages":[ {"id":"new", "body":"PRIVATE"} ]');
  await fs.writeFile(file, changed);
  const observations = [{ agentId, agentType: "codex", observedAt: time, checkedAt: time }];
  const result = await heartbeatTerminalAgents(root, project, async () => observations, { now: () => time });
  assert.equal(result.updated, true);
  const expected = JSON.parse(changed);
  expected.revision++; expected.agents[0].lastSeenAt = new Date(time).toISOString();
  const saved = await snapshot();
  assert.ok(saved.includes(history.replace('"visible"', '"replaced"')));
  assert.ok(saved.includes('[ {"id":"new", "body":"PRIVATE"} ]'));
  assert.deepEqual(JSON.parse(saved), expected);
  const view = await compact();
  assert.equal(view.tasks[0].title, "replaced");
  assert.equal(view.messages[0].id, "new");
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE|💡/);
  await heartbeatAgent(root, { project, agentId }, { now: () => time + 60000 });
  expected.revision++; expected.agents[0].lastSeenAt = new Date(time + 60000).toISOString();
  assert.deepEqual(await readWorkflowSnapshot(root, project), expected);
  await withProjectLock(root, project, state => { state.tasks[0].goal = "changed by full transaction"; });
  assert.equal((await readWorkflowSnapshot(root, project)).tasks[0].goal, "changed by full transaction");
});

async function largeDesktopWorkflow(context) {
  const { root, project, file } = await fixture(context);
  const start = Date.now();
  const agents = ["first", "second"].map(agentId => ({ project, agentId, agentType: "codex", runtime: "desktop",
    lastSeenAt: new Date(start).toISOString(), revision: 1, status: "available" }));
  const state = { schemaVersion: 2, revision: 3, agents, tasks: [], messages: [], packets: [{ body: "" }] };
  state.packets[0].body = "x".repeat(8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state)));
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify(state));
  const view = () => readWorkflowProjection(root, project, current => current.agents, { metadataOnly: true });
  assert.deepEqual(await view(), agents);
  const original = fs.readFile;
  const buffers = [];
  fs.readFile = async (name, ...args) => {
    const data = await original(name, ...args);
    if (name === file) buffers.push(data.buffer);
    return data;
  };
  syncBuiltinESMExports();
  context.after(() => { fs.readFile = original; syncBuiltinESMExports(); });
  const beat = (agentId, elapsed, background = true) => heartbeatAgent(root, { project, agentId },
    { desktopObservedAt: start + elapsed, now: () => start + elapsed, background });
  return { root, project, file, start, beat, view, buffers, reads: () => buffers.length, snapshot: () => original(file, "utf8").then(JSON.parse) };
}

test("large heartbeat buffers are released after the last write, skipped commit or failure", async context => {
  const { file, beat, buffers, snapshot } = await largeDesktopWorkflow(context);
  const initial = await snapshot();
  assert.equal(await beat("first", 1, false), null);
  assert.equal(buffers[0].byteLength, 0);
  const write = fs.writeFile;
  fs.writeFile = async (name, ...args) => {
    if (!name.startsWith(file + ".")) return write(name, ...args);
    assert.equal(buffers.at(-1).byteLength, 8 * 1024 * 1024);
    throw new Error("interrupted write");
  };
  syncBuiltinESMExports();
  try { await assert.rejects(beat("first", 120000), /interrupted write/); }
  finally { fs.writeFile = write; syncBuiltinESMExports(); }
  assert.equal(buffers[1].byteLength, 0);
  assert.deepEqual(await snapshot(), initial);
  await beat("first", 120000);
  assert.equal(buffers[2].byteLength, 0);
  const persisted = await snapshot();
  assert.equal(persisted.revision, initial.revision + 1);
  assert.deepEqual(persisted.packets, initial.packets);
});

test("overlapping readers retain the shared copy through invalidation until both projections finish", async context => {
  const { root, project, buffers, snapshot } = await largeDesktopWorkflow(context);
  const generation = await workflowFileVersion(root, project);
  const select = state => {
    assert.equal(buffers[0].byteLength, 8 * 1024 * 1024);
    return state.revision;
  };
  const metadata = readWorkflowProjection(root, project, select, { generation, metadataOnly: "records" });
  const full = readWorkflowProjection(root, project, select, { generation });
  invalidateWorkflowProjections(root);
  assert.deepEqual(await Promise.all([metadata, full]), [3, 3]);
  assert.equal(buffers.length, 1);
  assert.equal(buffers[0].byteLength, 0);
  assert.deepEqual(await readWorkflowSnapshot(root, project), await snapshot());
  assert.equal(buffers[1].byteLength, 0);
  await assert.rejects(readWorkflowProjection(root, project, () => { throw new Error("selection failed"); },
    { generation: null, metadataOnly: true }), /selection failed/);
  assert.equal(buffers[2].byteLength, 0);
});

test("a workflow view into a larger allocation leaves the other bytes intact", async context => {
  const { root, project, file } = await largeDesktopWorkflow(context);
  const read = fs.readFile;
  let allocation;
  fs.readFile = async (name, ...args) => {
    const data = await read(name, ...args);
    if (name !== file) return data;
    allocation = Buffer.concat([Buffer.from("kept"), data]);
    return allocation.subarray(4);
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await readWorkflowSnapshot(root, project, { metadataOnly: true })).revision, 3);
    assert.equal(allocation.toString("utf8", 0, 4), "kept");
  } finally { fs.readFile = read; syncBuiltinESMExports(); }
});

test("large Desktop batches skip unchanged history only until a registration is due", async context => {
  const { beat, reads, snapshot, start } = await largeDesktopWorkflow(context);
  assert.deepEqual(await Promise.all([beat("first", 75000), beat("second", 119999)]), [null, null]);
  assert.equal(reads(), 0);
  assert.equal((await snapshot()).revision, 3);
  const results = await Promise.all([beat("first", 119999), beat("second", 120000)]);
  assert.equal(results[0], null);
  assert.equal(results[1].lastSeenAt, new Date(start + 120000).toISOString());
  assert.equal(reads(), 1);
  assert.equal(await beat("second", 195000), null);
  assert.equal(reads(), 1);
  assert.equal((await snapshot()).revision, 4);
});

test("a manual observation arriving during the file check keeps its own heartbeat interval", async context => {
  const { file, beat, reads, start } = await largeDesktopWorkflow(context);
  const original = fs.lstat;
  let concurrent;
  fs.lstat = async (name, ...args) => {
    const info = await original(name, ...args);
    if (name === file && !concurrent) concurrent = beat("second", 75000, false);
    return info;
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await beat("first", 75000), null);
    assert.equal((await concurrent).lastSeenAt, new Date(start + 75000).toISOString());
    assert.equal(reads(), 1);
  } finally { fs.lstat = original; syncBuiltinESMExports(); }
});

test("a same-size external replacement invalidates the background heartbeat shortcut", async context => {
  const { file, beat, reads, start, snapshot } = await largeDesktopWorkflow(context);
  const changed = await snapshot();
  changed.agents[0].lastSeenAt = new Date(start - 60000).toISOString();
  changed.packets[0].body = "z" + changed.packets[0].body.slice(1);
  await fs.writeFile(file + ".new", JSON.stringify(changed));
  await fs.rename(file + ".new", file);
  assert.equal((await beat("first", 75000)).lastSeenAt, new Date(start + 75000).toISOString());
  assert.equal(reads(), 1);
  changed.agents[0].lastSeenAt = new Date(start + 75000).toISOString();
  changed.revision++;
  assert.deepEqual(await snapshot(), changed);
});

test("heartbeat validates changed history before publishing and keeps the last duplicate collection", async context => {
  const { root, project, file, snapshot } = await fixture(context);
  const agentId = "agent";
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const source = (await snapshot()).trim().slice(0, -1) + ',"tasks":[{"id":"last","goal":"retained"}],"packets":null}';
  await fs.writeFile(file, source);
  await readWorkflowProjection(root, project, state => state.revision, { metadataOnly: true });
  const broken = source.replace('"retained"', 'invalid');
  await fs.writeFile(file, broken);
  const time = Date.now() + 75000;
  const beat = () => heartbeatAgent(root, { project, agentId }, { now: () => time, desktopObservedAt: time });
  await assert.rejects(beat(), SyntaxError);
  assert.equal(await snapshot(), broken);
  await fs.writeFile(file, source);
  await beat();
  const expected = JSON.parse(source);
  expected.revision++; expected.agents[0].lastSeenAt = new Date(time).toISOString();
  assert.deepEqual(JSON.parse(await snapshot()), expected);
});

test("serialization failure after a flushed chunk leaves the previous workflow and removes the temporary file", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.project, agentId: "kept", agentType: "codex" });
  const before = await f.snapshot();
  await assert.rejects(withProjectLock(f.root, f.project, state => {
    state.packets = [{ body: "x".repeat(512 * 1024) }, { invalid: 1n }];
  }), TypeError);
  assert.equal(await f.snapshot(), before);
  assert.deepEqual((await fs.readdir(path.dirname(f.file))).filter(name => name.endsWith(".tmp")), []);
  await heartbeatAgent(f.root, { project: f.project, agentId: "kept" });
  assert.equal((await readWorkflowSnapshot(f.root, f.project)).revision, JSON.parse(before).revision + 1);
});

test("a failed chunk write publishes nothing and does not leave the workflow lock held", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.project, agentId: "kept", agentType: "codex" });
  const before = await f.snapshot(), original = fs.writeFile;
  fs.writeFile = async (file, data, options) => {
    if (String(file).startsWith(f.file + ".")) {
      const chunks = data;
      data = (function* () {
        for (const chunk of chunks) {
          yield chunk;
          throw Object.assign(new Error("Synthetic write interruption"), { code: "EIO" });
        }
      })();
    }
    return original(file, data, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(withProjectLock(f.root, f.project, state => {
      state.packets = [{ body: "x".repeat(512 * 1024) }, { body: "keep" }];
    }), { code: "EIO" });
  } finally { fs.writeFile = original; syncBuiltinESMExports(); }
  assert.equal(await f.snapshot(), before);
  assert.deepEqual((await fs.readdir(path.dirname(f.file))).filter(name => name.endsWith(".tmp")), []);
  await heartbeatAgent(f.root, { project: f.project, agentId: "kept" });
});

test("registerAgent and setAgentStatus preserve validated history bytes verbatim via chunked streaming", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.project, agentId: "seed", agentType: "claude", runtime: "external" });
  const raw = JSON.parse(await f.snapshot());
  const exactTasks = '[ { "id": "preserved", "title": "verbatim", "goal": "' + "中".repeat(40000) + '" } ]';
  const exactPackets = '[ { "id": "p1", "body": "EXACT_PACKET_BYTES" } ]';
  await fs.writeFile(f.file, JSON.stringify(raw).replace('"tasks":[]', `"tasks":${exactTasks}`).replace('"packets":[]', `"packets":${exactPackets}`));
  await registerAgent(f.root, { project: f.project, agentId: "terminal-claude-new", agentType: "claude", runtime: "external", status: "available" });
  let after = await f.snapshot();
  assert.ok(after.includes(exactTasks), "registerAgent keeps exact task history bytes without re-stringifying");
  assert.ok(after.includes(exactPackets), "registerAgent keeps exact packet history bytes without re-stringifying");
  await setAgentStatus(f.root, { project: f.project, agentId: "terminal-claude-new", status: "unavailable" });
  after = await f.snapshot();
  assert.ok(after.includes(exactTasks), "setAgentStatus keeps exact task history bytes without re-stringifying");
  assert.equal(JSON.parse(after).agents.find(a => a.agentId === "terminal-claude-new")?.status, "unavailable");
});
