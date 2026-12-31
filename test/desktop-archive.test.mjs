import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerAgent } from "../src/workflow.mjs";
import { archiveDesktopThread, configureDesktopWake, listDesktopWake } from "../src/desktop-wake.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-desktop-archive-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const project = "archive", agentId = "desktop-owner", threadId = randomUUID();
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const context = { threadId, pipePath: "PRIVATE_PIPE", nodePath: "PRIVATE_NODE", serverPath: "PRIVATE_ADAPTER" };
  const f = { root, project, agentId, threadId, context, native: { id: threadId, state: "idle", archived: false, needsAttention: false },
    calls: [], closes: 0, mode: "success" };
  f.deps = { context, connectApp: async () => ({
    context,
    readThread: async () => ({ ...f.native }),
    setArchived: async archived => {
      if (f.mode === "unsupported") throw Object.assign(new Error("PRIVATE_UNSUPPORTED"), { code: "desktop_archive_unsupported" });
      f.calls.push(archived);
      if (f.mode !== "ignored") f.native.archived = archived;
      if (f.mode === "lost-reply") throw new Error("PRIVATE_LOST_REPLY");
    },
    send: () => assert.fail("archiving never sends a prompt"), close: async () => { f.closes++; },
  }) };
  await configureDesktopWake(root, { project, agentId, enabled: true, expectedRevision: 0 }, f.deps);
  f.file = path.join(root, ".runtime", "desktop-wake", project, agentId + ".json");
  const binding = JSON.parse(await readFile(f.file, "utf8"));
  binding.recovery = { ...binding.recovery, enabled: true, state: "watching", intervalSeconds: 1, maxMinutes: 0,
    resumeGoal: true, attempts: 3, lastSentAt: "2026-10-01T00:00:00Z" };
  await writeFile(f.file, JSON.stringify(binding));
  f.input = { project, agentId, threadId, expectedRevision: 1, requestId: randomUUID(), archived: true };
  f.read = async () => JSON.parse(await readFile(f.file, "utf8"));
  f.archive = input => archiveDesktopThread(root, input ?? f.input, f.deps);
  return f;
}

test("Desktop archive confirms the native state, closes automation, and restores without re-enabling it", async t => {
  const f = await fixture(t), before = await f.read();
  const archived = await f.archive();
  assert.equal(archived.threadId, f.threadId); assert.equal(archived.archived, true);
  assert.equal(archived.binding.archived, true); assert.equal(archived.binding.capabilities.archive, true);
  assert.equal(archived.binding.revision, 3); assert.equal(archived.binding.enabled, false);
  assert.equal(archived.binding.recovery.enabled, false);
  const saved = await f.read();
  for (const key of ["intervalSeconds", "maxMinutes", "resumeGoal", "attempts", "lastSentAt"])
    assert.equal(saved.recovery[key], before.recovery[key], key);
  assert.deepEqual(saved.context, before.context); assert.deepEqual(saved.deliveries, before.deliveries);
  assert.equal((await listDesktopWake(f.root, f.project))[0].archived, true);
  assert.equal((await f.archive()).duplicate, true); assert.deepEqual(f.calls, [true]);
  await assert.rejects(f.archive({ ...f.input, archived: false }), { code: "desktop_wake_revision_conflict" });
  const restored = await f.archive({ ...f.input, expectedRevision: archived.binding.revision, requestId: randomUUID(), archived: false });
  assert.equal(restored.archived, false); assert.equal(restored.binding.archived, false);
  assert.equal(restored.binding.enabled, false); assert.equal(restored.binding.recovery.enabled, false);
  assert.equal(restored.binding.recovery.resumeGoal, true); assert.deepEqual(f.calls, [true, false]);
  await assert.rejects(f.archive(), { code: "desktop_wake_revision_conflict" });
  assert.deepEqual(f.calls, [true, false], "an old request cannot archive a later restored chat again");
});

test("Desktop archive refuses active, held, unknown and mismatched targets without changing their settings", async t => {
  const f = await fixture(t), before = await readFile(f.file);
  for (const [patch, code] of [
    [{ state: "active" }, "desktop_archive_busy"], [{ needsAttention: true }, "desktop_archive_busy"],
    [{ state: "unknown" }, "desktop_archive_busy"], [{ archived: null }, "desktop_target_unavailable"],
    [{ id: randomUUID() }, "desktop_target_unavailable"],
  ]) {
    const original = { ...f.native }; Object.assign(f.native, patch);
    await assert.rejects(f.archive(), { code }); f.native = original;
    assert.deepEqual(await readFile(f.file), before);
  }
  for (const [patch, code] of [
    [{ threadId: randomUUID() }, "desktop_target_mismatch"], [{ expectedRevision: 2 }, "desktop_wake_revision_conflict"],
    [{ requestId: "" }, "invalid_desktop_archive_request"], [{ archived: "true" }, "invalid_desktop_archive_request"],
    [{ project: "not-connected" }, "desktop_connection_required"],
  ]) await assert.rejects(f.archive({ ...f.input, ...patch }), { code });
  assert.deepEqual(f.calls, []); assert.deepEqual(await readFile(f.file), before);
  const directory = path.join(f.root, ".runtime", "desktop-wake", ".targets"); await mkdir(directory, { recursive: true });
  const release = await acquireDirectoryLock(path.join(directory, f.threadId + ".json.lock"), { waitMs: 0 });
  try { await assert.rejects(f.archive(), { code: "LOCK_BUSY" }); }
  finally { await release(); }
  assert.deepEqual(f.calls, []);
});

test("Desktop archive does not turn an uncertain or unsupported call into success or replay it automatically", async t => {
  for (const mode of ["unsupported", "ignored", "lost-reply"]) await t.test(mode, async t => {
    const f = await fixture(t); f.mode = mode;
    await assert.rejects(f.archive(), { code: mode === "unsupported" ? "desktop_archive_unsupported" : "desktop_archive_unconfirmed" });
    assert.equal((await f.read()).archiveReceipt.state, "pending");
    assert.equal((await f.read()).revision, 2);
    const calls = [...f.calls];
    if (mode === "lost-reply") {
      const confirmed = await f.archive();
      assert.equal(confirmed.archived, true); assert.equal(confirmed.duplicate, true);
      assert.equal((await f.read()).archiveReceipt.state, "confirmed");
      f.native.archived = false;
    }
    await assert.rejects(f.archive(), { code: "desktop_wake_revision_conflict" });
    assert.deepEqual(f.calls, calls, "receipt queries never resend the native operation");
  });
});

test("Desktop archive keeps a pending request after a lost reply and cannot re-archive a native restore", async t => {
  const f = await fixture(t); f.mode = "lost-reply";
  await assert.rejects(f.archive(), { code: "desktop_archive_unconfirmed" });
  assert.equal(f.native.archived, true);
  f.native.archived = false; f.mode = "success";
  await assert.rejects(f.archive(), { code: "desktop_wake_revision_conflict" });
  assert.deepEqual(f.calls, [true]);
  assert.equal(f.native.archived, false);
});

test("explicit archive confirmation never invokes a native action, even without a receipt or after a native restore", async t => {
  const f = await fixture(t);
  await assert.rejects(f.archive({ ...f.input, confirmOnly: true }), { code: "desktop_archive_receipt_missing" });
  assert.deepEqual(f.calls, []);
  f.mode = "lost-reply";
  await assert.rejects(f.archive(), { code: "desktop_archive_unconfirmed" });
  assert.equal((await listDesktopWake(f.root, f.project))[0].archiveReceipt.requestId, f.input.requestId);
  const confirmed = await f.archive({ ...f.input, confirmOnly: true });
  assert.equal(confirmed.binding.archiveReceipt.state, "confirmed");
  assert.deepEqual(f.calls, [true]);
  f.native.archived = false;
  const changed = await f.archive({ ...f.input, confirmOnly: true });
  assert.equal(changed.changed, true);
  assert.equal(changed.archived, false);
  assert.equal(changed.binding.archived, false);
  assert.equal(changed.binding.archiveReceipt.state, "changed");
  assert.deepEqual(f.calls, [true], "receipt checks cannot re-archive the restored chat");
});

test("confirmation reports a native action that never applied without retrying it", async t => {
  const f = await fixture(t); f.mode = "ignored";
  await assert.rejects(f.archive(), { code: "desktop_archive_unconfirmed" });
  const checked = await f.archive({ ...f.input, confirmOnly: true });
  assert.equal(checked.changed, true); assert.equal(checked.archived, false);
  assert.deepEqual(f.calls, [true]);
  assert.equal((await f.read()).archiveReceipt.state, "changed");
});

test("Desktop archive persists its reservation before acting and retains it when the final save fails", async t => {
  for (const failedSave of [1, 2]) await t.test(`save ${failedSave}`, async t => {
    const f = await fixture(t), before = await readFile(f.file), rename = fs.rename;
    let saves = 0;
    fs.rename = async (from, to) => {
      if (path.resolve(to) === path.resolve(f.file) && ++saves === failedSave)
        throw Object.assign(new Error("synthetic save failure"), { code: "EIO" });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(f.archive(), { code: "desktop_archive_unconfirmed" }); }
    finally { fs.rename = rename; syncBuiltinESMExports(); }
    if (failedSave === 1) {
      assert.deepEqual(f.calls, []); assert.deepEqual(await readFile(f.file), before);
    } else {
      assert.deepEqual(f.calls, [true]); assert.equal(f.native.archived, true);
      assert.equal((await f.read()).archiveReceipt.state, "pending");
      f.native.archived = false;
      await assert.rejects(f.archive(), { code: "desktop_wake_revision_conflict" });
      assert.deepEqual(f.calls, [true]);
    }
  });
});

test("Desktop restore disables automation even before native archive lifecycle reconciliation", async t => {
  const f = await fixture(t); f.native.archived = true;
  const binding = await f.read(); binding.recovery.nextAttemptAt = "2026-11-07T00:00:00Z";
  await writeFile(f.file, JSON.stringify(binding));
  const restored = await f.archive({ ...f.input, requestId: randomUUID(), archived: false });
  assert.equal(restored.archived, false); assert.deepEqual(f.calls, [false]);
  const saved = await f.read();
  assert.equal(saved.enabled, false); assert.equal(saved.recovery.enabled, false);
  assert.equal(saved.recovery.state, "disabled"); assert.equal(saved.recovery.nextAttemptAt, null);
  for (const field of ["attempts", "resumeGoal", "intervalSeconds", "maxMinutes", "lastSentAt"])
    assert.equal(saved.recovery[field], binding.recovery[field]);
  assert.deepEqual(saved.deliveries, binding.deliveries);
});

test("Desktop archive HTTP controls enforce local authorization and the selected project", async t => {
  const f = await fixture(t), monitor = () => ({ close: async () => {} });
  const server = createDashboard({ root: f.root, project: "default", terminalService: { list: async () => ({ terminals: [] }), monitor },
    desktopWakeService: { monitor, archive: (root, input) => archiveDesktopThread(root, input, f.deps) },
    diagnosticsService: { monitor }, scheduleService: { monitor },
    updateService: { getStatus: () => ({ configured: false }), close: () => {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + "/api/session")).json()).controlToken;
  const { project, ...body } = f.input;
  const post = (changes = {}, headers = {}, route = "/api/desktop-archive?project=" + project) => fetch(base + route, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token, ...headers },
    body: JSON.stringify({ ...body, ...changes }),
  });
  assert.equal((await post({}, { "X-Bridge-Token": "invalid" })).status, 403);
  assert.equal((await post({}, { Origin: "https://foreign.invalid" })).status, 403);
  assert.equal((await post({ extra: true })).status, 400);
  assert.equal((await post({ confirmOnly: "yes" })).status, 400);
  assert.equal((await post({ confirmOnly: true })).status, 409);
  assert.deepEqual(f.calls, [], "HTTP confirmation without a receipt cannot archive anything");
  assert.equal((await post({}, {}, "/api/desktop-archive")).status, 409);
  assert.deepEqual(f.calls, []);
  const response = await post(), result = await response.json();
  assert.equal(response.status, 200); assert.equal(result.archived, true); assert.equal(result.binding.project, project);
  assert.equal((await (await post()).json()).duplicate, true); assert.deepEqual(f.calls, [true]);
  assert.equal((await (await post({ confirmOnly: true })).json()).duplicate, true); assert.deepEqual(f.calls, [true]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
});
