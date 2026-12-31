import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerAgent } from "../src/workflow.mjs";
import { configureDesktopWake, readDesktopLifecycleForDisplay, reconcileDesktopLifecycle } from "../src/desktop-wake.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-display-lifecycle-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await fs.rm(root, { recursive: true, force: true }); });
  const project = "fixture", agentId = "desktop", threadId = randomUUID();
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const context = { threadId, pipePath: "SYNTHETIC_PIPE" };
  await configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, { context, connectApp: async () => ({
    context, readThread: async () => ({ id: threadId, state: "idle", archived: false }),
    send: () => assert.fail("display must not send"), close: async () => {},
  }) });
  const file = path.join(root, ".runtime/desktop-wake", project, agentId + ".json");
  const read = () => fs.readFile(file, "utf8").then(JSON.parse);
  const binding = await read();
  Object.assign(binding.recovery, { enabled: true, attempts: 3, resumeGoal: true, intervalSeconds: 180, maxMinutes: 30 });
  await fs.writeFile(file, JSON.stringify(binding));
  return { root, input: { project, agentId }, file, read, threadId };
}

test("unchanged display lifecycle reads fresh state without creating binding locks or rewriting files", async t => {
  const f = await fixture(t), before = await fs.readFile(f.file), original = fs.mkdir;
  let locks = 0, queries = 0;
  fs.mkdir = async function(file, ...args) { if (String(file) === f.file + ".lock") locks++; return original.call(this, file, ...args); };
  syncBuiltinESMExports();
  try {
    const deps = { readDesktopLifecycle: async id => { queries++; assert.equal(id, f.threadId); return { state: "present" }; } };
    const first = await readDesktopLifecycleForDisplay(f.root, f.input, deps);
    const second = await readDesktopLifecycleForDisplay(f.root, f.input, deps);
    assert.equal(first.binding.recovery.enabled, true); assert.equal(second.binding.revision, first.binding.revision);
    assert.equal(queries, 2); assert.equal(locks, 0); assert.deepEqual(await fs.readFile(f.file), before);
    await reconcileDesktopLifecycle(f.root, f.input, deps);
    assert.equal(locks, 1, "explicit reconciliation still uses the original lock");
  } finally { fs.mkdir = original; syncBuiltinESMExports(); }
});

test("actual archival or deletion is rechecked under lock and retains recovery budgets", async t => {
  for (const state of ["archived", "deleted"]) await t.test(state, async t => {
    const f = await fixture(t), before = await f.read(); let queries = 0;
    const result = await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => { queries++; return { state }; } });
    assert.equal(queries, 2); assert.equal(result.lifecycle.state, state);
    const after = await f.read(); assert.equal(after.enabled, false); assert.equal(after.recovery.enabled, false);
    assert.equal(after.revision, before.revision + 1);
    for (const key of ["attempts", "resumeGoal", "intervalSeconds", "maxMinutes"]) assert.equal(after.recovery[key], before.recovery[key]);
    assert.deepEqual(after.context, before.context); assert.deepEqual(after.deliveries, before.deliveries);
    queries = 0;
    await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => { queries++; return { state }; } });
    assert.equal(queries, 1); assert.deepEqual(await f.read(), after);
  });
});

test("a restoration never re-enables sending and a changed native result cannot apply a stale deletion", async t => {
  const f = await fixture(t);
  let queries = 0;
  const before = await fs.readFile(f.file);
  const changed = await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => ({ state: ++queries === 1 ? "deleted" : "present" }) });
  assert.equal(changed.lifecycle.state, "present"); assert.deepEqual(await fs.readFile(f.file), before);
  await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => ({ state: "archived" }) });
  const restored = await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => ({ state: "present" }) });
  assert.equal(restored.binding.enabled, false); assert.equal(restored.binding.recovery.enabled, false);
  assert.equal((await f.read()).lifecycle, undefined);
});

test("mutation reloads a concurrently changed binding and preserves busy or unreadable targets", async t => {
  const f = await fixture(t), replacement = randomUUID(); let queries = 0;
  const result = await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async id => {
    if (++queries === 1) { const binding = await f.read(); binding.threadId = replacement; binding.revision++; await fs.writeFile(f.file, JSON.stringify(binding)); return { state: "archived" }; }
    assert.equal(id, replacement); return { state: "present" };
  } });
  assert.equal(result.binding.threadId, replacement); assert.equal(result.binding.enabled, true);
  const before = await fs.readFile(f.file), release = await acquireDirectoryLock(f.file + ".lock", { waitMs: 0 });
  try {
    assert.equal(await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => ({ state: "deleted" }) }), undefined);
    assert.deepEqual(await fs.readFile(f.file), before);
  } finally { await release(); }
  const unknown = await readDesktopLifecycleForDisplay(f.root, f.input, { readDesktopLifecycle: async () => ({ state: "unknown" }) });
  assert.equal(unknown.binding.enabled, true); assert.deepEqual(await fs.readFile(f.file), before);
});

test("aborted or removed targets do not become display evidence", async t => {
  const f = await fixture(t), controller = new AbortController();
  const before = await fs.readFile(f.file);
  assert.equal(await readDesktopLifecycleForDisplay(f.root, f.input, { signal: controller.signal, readDesktopLifecycle: async () => {
    controller.abort(); return { state: "deleted" };
  } }), undefined);
  assert.deepEqual(await fs.readFile(f.file), before);
  await fs.unlink(f.file);
  assert.equal(await readDesktopLifecycleForDisplay(f.root, f.input), undefined);
});
