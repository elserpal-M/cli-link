import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPacketSummaryReader, listPackets, getPacket } from "../src/store.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-packet-summary-")), project = "packets";
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  const folder = path.join(root, project, "packets"); await fs.mkdir(folder, { recursive: true });
  const file = path.join(folder, "legacy.json"), packet = { id: "legacy", project, kind: "result", title: "Legacy", createdAt: "2026-12-02T00:00:00.000Z",
    body: "Complete synthetic report. ".repeat(1000), metadata: { taskId: "task", summary: "Complete summary", verification: "Complete verification" } };
  await fs.writeFile(file, JSON.stringify(packet));
  const state = { packets: [], workDeletions: [] }, readLegacyPacket = createPacketSummaryReader();
  return { root, project, file, packet, state, readLegacyPacket, list: () => listPackets(root, project, { readLegacyPacket }, state) };
}
function trace(file) {
  const original = fs.readFile; let count = 0;
  fs.readFile = function(target, ...args) { if (String(target) === file) count++; return original.call(this, target, ...args); };
  syncBuiltinESMExports();return { count: () => count, restore() { fs.readFile = original; syncBuiltinESMExports(); } };
}

test("concurrent and unchanged lists share legacy previews while exact reports stay complete and fresh", async t => {
  const f = await fixture(t), reads = trace(f.file);
  try {
    const [a, b] = await Promise.all([f.list(), f.list()]); assert.deepEqual(a, b); assert.equal(reads.count(), 1);
    assert.equal(a[0].bodyPreview, f.packet.body.slice(0, 240));assert.deepEqual(a[0].metadata, f.packet.metadata);
    a[0].metadata.summary = "Caller mutation";
    assert.deepEqual((await f.list())[0].metadata, f.packet.metadata);assert.equal(reads.count(), 1);
    const exact = await getPacket(f.root, f.project, "legacy");assert.equal(exact.body, f.packet.body);assert.equal(reads.count(), 2);
    await listPackets(f.root, f.project, {}, f.state);assert.equal(reads.count(), 3, "ordinary API callers remain fresh");
  } finally { reads.restore(); }
});

test("replacing, corrupting and deleting legacy files never serves the old cached report", async t => {
  const f = await fixture(t);await f.list();
  const replacement = f.file + ".new";await fs.writeFile(replacement, JSON.stringify({ ...f.packet, body: "Replacement", metadata: { taskId: "new-task" } }));
  await fs.rename(replacement, f.file);
  assert.equal((await f.list())[0].bodyPreview, "Replacement");
  assert.deepEqual(await listPackets(f.root, f.project, { readLegacyPacket: f.readLegacyPacket, taskIds: ["task"] }, f.state), []);
  await fs.writeFile(f.file, "{invalid");await assert.rejects(f.list(), SyntaxError);
  await fs.unlink(f.file);assert.deepEqual(await f.list(), []);
});

test("retirement and new native results are applied independently of stable legacy preview cache", async t => {
  const f = await fixture(t);await f.list();
  f.state.workDeletions.push({ requestId: "retire", state: "complete", packetIds: ["legacy"] });
  f.state.packets.push({ ...f.packet, id: "native", body: "New result", createdAt: "2026-12-02T01:00:00.000Z" });
  assert.deepEqual((await f.list()).map(row => row.id), ["native"]);
});

test("cold display lists across projects bound file work without losing order or fresh exact reads", async t => {
  const f = await fixture(t), other = path.join(f.root, "other", "packets");
  await fs.mkdir(other, { recursive: true });
  const files = [];
  for (let i = 0; i < 24; i++) {
    const file = path.join(i % 2 ? other : path.dirname(f.file), `report-${i}.json`);
    await fs.writeFile(file, JSON.stringify({ ...f.packet, id: `report-${i}`, project: i % 2 ? "other" : f.project,
      createdAt: new Date(Date.UTC(2026, 11, 2, 0, i + 1)).toISOString(), body: `Complete report ${i}. `.repeat(100) }));
    files.push(file);
  }
  const originals = { lstat: fs.lstat, readFile: fs.readFile }, observed = new Set([...files, f.file]);
  let active = 0, maximum = 0, reads = 0;
  for (const method of Object.keys(originals)) fs[method] = async function(file, ...args) {
    if (!observed.has(String(file))) return originals[method].call(this, file, ...args);
    active++; maximum = Math.max(maximum, active); if (method === "readFile") reads++;
    try { await new Promise(resolve => setImmediate(resolve)); return await originals[method].call(this, file, ...args); }
    finally { active--; }
  };
  syncBuiltinESMExports();
  try {
    const [first, second] = await Promise.all([f.list(), listPackets(f.root, "other", { readLegacyPacket: f.readLegacyPacket }, f.state)]);
    assert.ok(maximum <= 4 && maximum > 1, `filesystem reads in flight: ${maximum}`);
    assert.deepEqual(first.map(x => x.id), [...Array.from({ length: 12 }, (_, i) => `report-${22 - i * 2}`), "legacy"]);
    assert.deepEqual(second.map(x => x.id), Array.from({ length: 12 }, (_, i) => `report-${23 - i * 2}`));
    assert.equal(reads, 25); assert.equal(active, 0);
    const next = await Promise.all([f.list(), listPackets(f.root, "other", { readLegacyPacket: f.readLegacyPacket }, f.state)]);
    assert.deepEqual(next, [first, second]); assert.equal(reads, 25, "unchanged lists reuse the same summaries");
    const exact = await getPacket(f.root, f.project, "report-0");
    assert.equal(exact.body, "Complete report 0. ".repeat(100)); assert.equal(reads, 26);
  } finally {
    for (const [method, original] of Object.entries(originals)) fs[method] = original;
    syncBuiltinESMExports();
  }
});

test("a corrupt or removed packet frees the display slot for queued and later reads", async t => {
  const f = await fixture(t), folder = path.dirname(f.file), files = [];
  for (let i = 0; i < 12; i++) {
    const file = path.join(folder, `failure-${i}.json`); files.push(file);
    if (i !== 2) await fs.writeFile(file, i === 1 ? "{invalid" : JSON.stringify({ ...f.packet, id: `failure-${i}` }));
  }
  const results = await Promise.allSettled(files.map(file => f.readLegacyPacket(file)));
  assert.equal(results[1].status, "rejected"); assert.ok(results[1].reason instanceof SyntaxError);
  assert.equal(results[2].status, "rejected"); assert.equal(results[2].reason.code, "ENOENT");
  assert.equal(results.filter(row => row.status === "fulfilled").length, 10);
  await fs.writeFile(files[1], JSON.stringify({ ...f.packet, id: "failure-1", body: "Repaired" }));
  await fs.writeFile(files[2], JSON.stringify({ ...f.packet, id: "failure-2", body: "Created" }));
  const after = await Promise.all(files.map(file => f.readLegacyPacket(file)));
  assert.equal(after[1].body, "Repaired"); assert.equal(after[2].body, "Created"); assert.equal(after.length, 12);
});

test("linked reports read only exact identities and never enumerate unrelated legacy history", async t => {
  const f = await fixture(t), folder = path.dirname(f.file);
  await fs.writeFile(path.join(folder, "unrelated.json"), "{broken");
  f.state.packets.push({ ...f.packet, id: "current", createdAt: "2026-12-03T00:00:00.000Z" });
  const originals = { readdir: fs.readdir, readFile: fs.readFile }, reads = [];
  fs.readdir = function(file, ...args) { assert.notEqual(String(file), folder, "linked reads never enumerate legacy history"); return originals.readdir.call(this, file, ...args); };
  fs.readFile = function(file, ...args) { reads.push(path.basename(String(file))); return originals.readFile.call(this, file, ...args); };
  syncBuiltinESMExports();
  try {
    const options = { packetIds: ["legacy", "current", "missing", "legacy"], exactPacketIdsOnly: true };
    const result = await listPackets(f.root, f.project, options, f.state);
    assert.deepEqual(result.map(packet => packet.id), ["current", "legacy"]);
    assert.deepEqual(reads.sort(), ["current.json", "legacy.json", "missing.json"]);
    f.state.workDeletions.push({ requestId: "retire", state: "complete", packetIds: ["legacy"] });
    assert.deepEqual((await listPackets(f.root, f.project, options, f.state)).map(packet => packet.id), ["current"]);
    assert.deepEqual(await listPackets(f.root, f.project, { exactPacketIdsOnly: true }, f.state), []);
    await assert.rejects(listPackets(f.root, f.project, { exactPacketIdsOnly: true, packetIds: ["../outside"] }, f.state));
  } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
});
