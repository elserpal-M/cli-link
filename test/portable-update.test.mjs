import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { archivePackage, makePackage, snapshot, temporary } from "../fixtures/portable-package.mjs";
import { assetName, extractZip, fail, readJson, stageRelease, validateRelease } from "../src/portable-package.mjs";
import { activeWork, configuration, delay, updateBlocker, writeJson } from "../src/portable-state.mjs";
import { applyPreparedUpdate, createPortableInstaller } from "../src/portable-update.mjs";
import { runPortableHost } from "../src/portable-host.mjs";
import { main as startPortable } from "../scripts/start-portable.mjs";
import { acquireDirectoryLock, isProcessAlive } from "../src/lock.mjs";
import { claimTask, createTask, getTask, registerAgent, saveTaskCheckpoint, updateTask } from "../src/workflow.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";

async function fixture(t, { externalData = false } = {}) {
  const root = await temporary(t), installRoot = path.join(root, "installed"), source = path.join(root, "source");
  await makePackage(installRoot);
  const config = await configuration(installRoot, externalData ? { dataRoot: path.join(root, "shared data") } : {});
  const release = await validateRelease(installRoot, await readJson(path.join(installRoot, "active.json")));
  await writeFile(path.join(config.dataRoot, "keep.txt"), "private fixture content");
  await makePackage(source, "1.1.0");
  const archive = path.join(root, assetName("1.1.0"));
  const { bytes, asset } = await archivePackage(source, archive, "1.1.0");
  const state = { status: "update_available", release: { version: "1.1.0", package: asset } };
  const updateService = { getStatus: () => state };
  const protectedFiles = async () => ({
    config: (await readFile(path.join(installRoot, "config.json"))).toString(),
    data: await snapshot(config.dataRoot),
  });
  return { root, installRoot, config, release, archive, bytes, asset, state, updateService, protectedFiles };
}

async function savedUpgradeState(f) {
  const root = f.config.dataRoot, project = "upgrade-fixture", agentId = "fixture-worker";
  await registerAgent(root, { project, agentId: "fixture-controller", agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop" });
  const queued = await createTask(root, { project, taskId: "retained-task", title: "Retained work", kind: "research",
    goal: "Synthetic update fixture only", maxAttempts: 1, replyToAgentId: "fixture-controller" });
  const claimed = await claimTask(root, { project, taskId: queued.id, agentId, expectedRevision: queued.revision });
  await saveTaskCheckpoint(root, { project, taskId: queued.id, agentId, expectedRevision: claimed.revision, attempt: 1,
    summary: "Keep the completed step", verification: "Synthetic evidence", nextAction: "Continue from this checkpoint" });
  const { task } = await updateTask(root, { project, taskId: queued.id, expectedRevision: claimed.revision,
    status: "blocked", summary: "Waiting for input", needsInput: true });
  assert.equal(task.attempts, 1);
  assert.equal(task.maxAttempts, 1);
  assert.equal(task.checkpoint.summary, "Keep the completed step");
  assert.equal(task.lastPacketId, null, "a blocked task has no final result packet");
  const resultQueued = await createTask(root, { project, taskId: "retained-result", title: "Retained result", kind: "research",
    goal: "Synthetic completed work", maxAttempts: 1, replyToAgentId: "fixture-controller" });
  const resultClaimed = await claimTask(root, { project, taskId: resultQueued.id, agentId, expectedRevision: resultQueued.revision });
  const { task: completedTask, packet } = await updateTask(root, { project, taskId: resultQueued.id,
    expectedRevision: resultClaimed.revision, status: "completed", summary: "Synthetic delivery", verification: "Fixture only" });
  assert.ok(packet.id);
  assert.equal(completedTask.lastPacketId, packet.id);
  assert.equal(await activeWork(root), false);
  const channels = ["first", "second"].map(id => ({ id, agentType: "codex", name: id, available: true }));
  await configureRecoveryPolicy(root, { expectedRevision: 0,
    defaults: { intervalSeconds: 30, maxMinutes: 15, resumeGoal: false,
      errorRules: { builtin: ["rate_limit"], custom: [{ text: "fixture temporary error", enabled: false }] } },
    rules: [{ id: "limited", enabled: true, channelKeys: ["codex:first"], intervalSeconds: 180, maxMinutes: 30, disableGoal: true }],
    fallbackChannelKeys: ["codex:first", "codex:second"] }, { listChannels: async () => channels });
  const sessionId = randomUUID(), terminalId = randomUUID();
  // Opaque saved records: the updater must retain their exact bytes, without
  // invoking a client, resolving a receipt or changing a native Goal.
  const records = {
    [`.runtime/terminals/${project}/${terminalId}.json`]: { id: terminalId, project, nativeSessionId: sessionId,
      channelId: "first", channelMode: "shared-fallback", autoCompactTokens: 300000, fullAccess: false,
      recovery: { enabled: true, settingsSource: "custom", intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } },
    [`.runtime/desktop-wake/${project}/fixture-controller.json`]: { project, agentId: "fixture-controller", threadId: sessionId,
      revision: 7, recovery: { enabled: true, resumeGoal: false, attempts: 2 },
      deliveries: { "message:fixture-receipt": { state: "uncertain", messageId: "fixture-receipt" } } },
    [`.runtime/antigravity-app/${project}/agy-app-${sessionId}.json`]: { project, agentId: `agy-app-${sessionId}`,
      conversationId: sessionId, enabled: true, revision: 4, recoverySettings: { settingsSource: "default" },
      deliveries: { "message:fixture-result": { state: "sent", messageId: "fixture-result" } } },
  };
  for (const [name, value] of Object.entries(records)) await writeJson(path.join(root, name), value);
  const nativeHome = path.join(f.root, "native home");
  await writeJson(path.join(nativeHome, "session.json"), { id: sessionId, turns: ["Synthetic retained turn"] });
  await writeJson(path.join(nativeHome, "goal.json"), { status: "paused", objective: "Synthetic retained goal", tokensUsed: 17 });
  return { project, task, completedTask, nativeHome, nativeFiles: await snapshot(nativeHome) };
}

async function waitUntil(read, accept) {
  const deadline = Date.now() + 10000;
  let lastState;
  do {
    const result = await read();
    if (accept(result)) return result;
    lastState = result && { phase: result.phase, errorCode: result.errorCode };
    await delay(10);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for the bounded fixture operation; last public state: " + JSON.stringify(lastState));
}

async function runningTask(dataRoot) {
  await registerAgent(dataRoot, { project: "other-project", agentId: "fixture-worker", agentType: "codex", runtime: "desktop" });
  const task = await createTask(dataRoot, { project: "other-project", taskId: "busy", title: "Fixture", goal: "No real execution", kind: "research" });
  await claimTask(dataRoot, { project: "other-project", taskId: task.id, agentId: "fixture-worker", expectedRevision: task.revision });
}

test("update checks leave interrupted claims intact and protect running or unverified processes", async context => {
  const state = await fixture(context), root = state.config.dataRoot;
  await runningTask(root);
  const project = "other-project", taskId = "busy", file = path.join(root, project, "workflow-state.json");
  const workflow = await readJson(file);
  assert.deepEqual(await updateBlocker(root), { project, taskId, state: "unknown" });
  const startedAt = new Date(Date.now() - 3600000).toISOString();
  workflow.tasks[0].run = { runnerPid: 301, workerPid: 302, startedAt, workerRecordedAt: startedAt };
  await writeJson(file, workflow);
  const before = await state.protectedFiles();
  const observe = isAlive => updateBlocker(root, { isAlive, readProcessStartTimes: async () => [] });
  for (const pid of [301, 302]) assert.deepEqual(await observe(value => value === pid), { project, taskId, state: "running" });
  assert.deepEqual(await observe(pid => pid === 302 ? null : false), { project, taskId, state: "unknown" });
  assert.equal(await observe(() => false), null);
  assert.equal(await activeWork(root, { isAlive: () => true,
    readProcessStartTimes: async pids => pids.map(pid => ({ pid, startedAt: new Date().toISOString() })) }), false);
  assert.deepEqual(await state.protectedFiles(), before);
});

test("a running task in another project refuses installation without downloading or changing data", async (t) => {
  const f = await fixture(t);
  await runningTask(f.config.dataRoot);
  assert.equal(await activeWork(f.config.dataRoot), true);
  const before = await f.protectedFiles();
  const installer = createPortableInstaller({ ...f, fetchImpl: () => assert.fail("must not download"), restart: () => assert.fail("must not restart") });
  try {
    await assert.rejects(installer.install("1.1.0"), { code: "work_in_progress" });
    const status = await installer.getStatus();
    assert.equal(status.errorCode, "work_in_progress");
    assert.deepEqual(status.blocker, await updateBlocker(f.config.dataRoot));
    assert.equal(status.blocker.taskId, "busy");
    await assert.rejects(readJson(path.join(f.installRoot, "state/update.json")), { code: "ENOENT" });
  }
  finally { await installer.close(); }
  assert.deepEqual(await f.protectedFiles(), before);
  assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
});

test("stale selections and releases without an installable package are refused", async (t) => {
  const f = await fixture(t);
  const installer = createPortableInstaller({ ...f, fetchImpl: () => assert.fail("must not download") });
  try {
    await assert.rejects(installer.install("1.2.0"), { code: "release_changed" });
    f.state.release.package = null;
    await assert.rejects(installer.install("1.1.0"), { code: "package_missing" });
    f.state.status = "up_to_date";
    await assert.rejects(installer.install("1.1.0"), { code: "update_not_available" });
  } finally { await installer.close(); }
});

test("a delayed work refusal can be read without altering a previous receipt or masking a newer one", async (t) => {
  const f = await fixture(t), work = Promise.withResolvers(), started = Promise.withResolvers();
  await writeJson(path.join(f.installRoot, "state/update.json"), { phase: "complete", targetVersion: "1.0.0" });
  const installer = createPortableInstaller({ ...f, isBusy: () => { started.resolve(); return work.promise; },
    fetchImpl: () => assert.fail("must not download") });
  const refusal = assert.rejects(installer.install("1.1.0"), { code: "work_in_progress" });
  try {
    await started.promise;
    assert.deepEqual(await installer.getStatus(), { supported: true, phase: "preparing", targetVersion: "1.1.0", canInstall: false });
    await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
    work.resolve(true);
    await refusal;
    const status = await installer.getStatus();
    assert.equal(status.phase, "failed");
    assert.equal(status.errorCode, "work_in_progress");
    assert.equal(status.targetVersion, "1.1.0");
    assert.equal(status.canInstall, true);
    assert.deepEqual(await readJson(path.join(f.installRoot, "state/update.json")), { phase: "complete", targetVersion: "1.0.0" });
    f.state.release.version = "1.2.0";
    assert.equal((await installer.getStatus()).targetVersion, "1.0.0");
    f.state.release.version = "1.1.0";
    await writeJson(path.join(f.installRoot, "state/update.json"), { id: randomUUID(), phase: "complete", targetVersion: "1.1.0" });
    assert.equal((await installer.getStatus()).phase, "complete");
  } finally { work.resolve(true); await installer.close(); }
});

test("duplicate install requests share the busy boundary and leave switching to the helper", async (t) => {
  const f = await fixture(t), before = await f.protectedFiles();
  const requests = [];
  let respond, restarted;
  const installer = createPortableInstaller({ ...f,
    fetchImpl: (url) => { requests.push(url); return new Promise((resolve) => { respond = resolve; }); },
    restart: async (record) => { restarted = record; },
  });
  try {
    assert.equal((await installer.install("1.1.0")).phase, "downloading");
    assert.equal((await installer.getStatus()).phase, "downloading");
    await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
    respond(new Response(f.bytes));
    await waitUntil(async () => restarted, Boolean);
    assert.deepEqual(requests, ["https://github.com/sample/bridge/releases/download/v1.1.0/cli-link-1.1.0-windows-x64.zip"]);
    assert.equal(restarted.phase, "restarting");
    assert.equal((await validateRelease(f.installRoot, restarted.next)).manifest.version, "1.1.0");
    assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
    assert.deepEqual(await f.protectedFiles(), before);
  } finally { respond?.(new Response(f.bytes)); await installer.close(); }
});

test("work that begins during a download prevents switching", async (t) => {
  const f = await fixture(t);
  const releases = path.join(f.installRoot, "releases"), original = await readdir(releases);
  let respond;
  const installer = createPortableInstaller({ ...f,
    fetchImpl: () => new Promise((resolve) => { respond = resolve; }),
    restart: () => assert.fail("must not restart with newly running work"),
  });
  try {
    await installer.install("1.1.0");
    await runningTask(f.config.dataRoot);
    const before = await f.protectedFiles();
    respond(new Response(f.bytes));
    const result = await waitUntil(installer.getStatus, (value) => value.phase === "failed");
    assert.equal(result.errorCode, "work_in_progress");
    assert.deepEqual(result.blocker, { project: "other-project", taskId: "busy", state: "unknown" });
    assert.equal(result.stateErrorCode, undefined, "the failure must be durable, not just an in-memory status");
    const saved = await readJson(path.join(f.installRoot, "state/update.json"));
    assert.equal(saved.phase, "failed");
    assert.equal(saved.errorCode, result.errorCode);
    assert.deepEqual(saved.blocker, result.blocker);
    const reopened = createPortableInstaller(f);
    try { assert.deepEqual((await reopened.getStatus()).blocker, result.blocker); }
    finally { await reopened.close(); }
    assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
    assert.deepEqual(await f.protectedFiles(), before);
  } finally { respond?.(new Response(f.bytes)); await installer.close(); }
  assert.deepEqual(await readdir(releases), original);
  assert.deepEqual(await readdir(path.join(f.installRoot, ".updates")), []);
});

test("polls during receipt replacement use the preceding committed phase and release it on failure", async t => {
  const f = await fixture(t), file = path.join(f.installRoot, "state/update.json");
  const { rename, readFile } = fs;
  const download = Promise.withResolvers(), polls = [];
  const installer = createPortableInstaller({ ...f, fetchImpl: () => download.promise,
    restart: () => assert.fail("new work must prevent restart") });
  try {
    await installer.install("1.1.0");
    await runningTask(f.config.dataRoot);
    let fileReads = 0;
    fs.readFile = (name, ...args) => {
      if (name === file) fileReads++;
      return readFile(name, ...args);
    };
    fs.rename = async (from, to) => {
      if (to === file) {
        const before = fileReads, poll = await installer.getStatus();
        polls.push([poll.phase, poll.canInstall, fileReads - before]);
        poll.phase = "complete";
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    download.resolve(new Response(f.bytes));
    const failure = await waitUntil(installer.getStatus, value => value.phase === "failed");
    assert.deepEqual(polls, [["downloading", false, 0], ["validating", false, 0]]);
    assert.equal(failure.blocker.taskId, "busy");
    assert.equal(failure.stateErrorCode, undefined);
    assert.ok(fileReads > 0, "the final status comes from disk");
    const saved = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(saved.blocker, failure.blocker);
    await writeJson(file, { id: randomUUID(), phase: "complete" });
    assert.equal((await installer.getStatus()).phase, "complete");
  } finally {
    fs.rename = rename; fs.readFile = readFile; syncBuiltinESMExports();
    download.resolve(new Response(f.bytes));
    await installer.close();
  }
});

test("an unsaved work blocker stays visible to its owner without inventing a durable receipt", async t => {
  const f = await fixture(t);
  const file = path.join(f.installRoot, "state/update.json");
  const rename = fs.rename;
  let respond, refused = 0;
  const installer = createPortableInstaller({ ...f,
    fetchImpl: () => new Promise(resolve => { respond = resolve; }),
    restart: () => assert.fail("new work must prevent restart"),
  });
  try {
    await installer.install("1.1.0");
    await runningTask(f.config.dataRoot);
    const before = await f.protectedFiles();
    fs.rename = async (source, destination) => {
      if (destination === file && (await readJson(source)).phase === "failed") {
        refused++;
        throw Object.assign(new Error("synthetic write refusal"), { code: "ENOSPC" });
      }
      return rename(source, destination);
    };
    syncBuiltinESMExports();
    respond(new Response(f.bytes));
    const status = await waitUntil(installer.getStatus, row => row.phase === "failed");
    assert.equal(refused, 1);
    assert.equal(status.stateErrorCode, "update_state_write_failed");
    const entry = JSON.parse((await readFile(path.join(f.installRoot, "state/lifecycle.jsonl"), "utf8")).trim());
    assert.equal(entry.event, "update_state_write_failed");
    assert.equal(entry.writeCode, "ENOSPC");
    assert.deepEqual(Object.keys(entry).sort(), ["at", "event", "pid", "writeCode"]);
    assert.doesNotMatch(JSON.stringify(status), /ENOSPC|synthetic write refusal/);
    assert.equal(status.errorCode, "work_in_progress");
    assert.equal(status.canInstall, false);
    assert.deepEqual(status.blocker, { project: "other-project", taskId: "busy", state: "unknown" });
    assert.equal((await readJson(file)).phase, "validating");
    const reopened = createPortableInstaller(f);
    try {
      const observed = await reopened.getStatus();
      assert.equal(observed.blocker, undefined);
      assert.equal(observed.canInstall, false);
    } finally { await reopened.close(); }
    assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
    assert.deepEqual(await f.protectedFiles(), before);
  } finally {
    fs.rename = rename; syncBuiltinESMExports();
    respond?.(new Response(f.bytes));
    await installer.close();
  }
});

test("a failed first receipt releases the lock and removes only the new workspace", async context => {
  const state = await fixture(context), workspaces = path.join(state.installRoot, ".updates");
  const older = randomUUID(), stateFile = path.join(state.installRoot, "state/update.json");
  await mkdir(path.join(workspaces, older), { recursive: true });
  await writeJson(stateFile, { phase: "complete" });
  const installer = createPortableInstaller({ ...state, fetchImpl: () => assert.fail("must not download") });
  const rename = fs.rename;
  try {
    fs.rename = async (source, destination) => {
      if (destination === stateFile) throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
      return rename(source, destination);
    };
    syncBuiltinESMExports();
    await assert.rejects(installer.install("1.1.0"), { code: "ENOSPC" });
    assert.equal((await installer.getStatus()).canInstall, true);
  } finally {
    fs.rename = rename; syncBuiltinESMExports();
    await installer.close();
  }
  assert.deepEqual(await readJson(stateFile), { phase: "complete" });
  assert.deepEqual(await readdir(workspaces), [older]);
  const unlock = await acquireDirectoryLock(path.join(state.installRoot, "state/update.lock"), { waitMs: 0 });
  await unlock();
});

for (const stopAt of [1, 2]) {
  test("closing during work check " + stopAt + " drains the installer before shutdown", { timeout: 10000 }, async context => {
    const state = await fixture(context), started = Promise.withResolvers(), work = Promise.withResolvers();
    let checks = 0, requests = 0, restarts = 0, drained = false;
    const installer = createPortableInstaller({ ...state,
      isBusy: () => {
        if (++checks !== stopAt) return false;
        started.resolve();
        return work.promise;
      },
      fetchImpl: async () => { requests++; return new Response(state.bytes); },
      restart: () => { restarts++; },
    });
    const install = installer.install("1.1.0");
    await started.promise;
    const closing = installer.close().then(() => { drained = true; });
    try {
      await new Promise(setImmediate);
      assert.equal(drained, false);
    } finally { work.resolve(false); }
    if (stopAt === 1) await assert.rejects(install, { code: "update_interrupted" });
    else await install;
    await closing;
    assert.equal(requests, stopAt - 1);
    assert.equal(restarts, 0);
    const status = await installer.getStatus();
    assert.equal(status.phase, stopAt === 1 ? "idle" : "failed");
    assert.equal(status.errorCode, stopAt === 1 ? null : "update_interrupted");
    assert.deepEqual(await readdir(path.join(state.installRoot, "releases")), [state.release.pointer.releaseId]);
    if (stopAt === 2) assert.deepEqual(await readdir(path.join(state.installRoot, ".updates")), []);
  });
}

test("a busy retry leaves an existing validated release intact", async context => {
  const state = await fixture(context), releases = path.join(state.installRoot, "releases");
  const extracted = path.join(state.installRoot, "existing");
  await extractZip(state.archive, extracted);
  await stageRelease(state.installRoot, extracted, "1.1.0");
  const original = await snapshot(releases);
  let busy = false;
  const installer = createPortableInstaller({ ...state, isBusy: () => busy,
    fetchImpl: async () => { busy = true; return new Response(state.bytes); },
    restart: () => assert.fail("must not restart"),
  });
  try {
    await installer.install("1.1.0");
    const result = await waitUntil(installer.getStatus, value => value.phase === "failed");
    assert.equal(result.errorCode, "work_in_progress");
  } finally { await installer.close(); }
  assert.deepEqual(await snapshot(releases), original);
  assert.deepEqual(await readdir(path.join(state.installRoot, ".updates")), []);
});

test("a bad checksum keeps the active version and exposes only a bounded failure code", async (t) => {
  const f = await fixture(t), before = await f.protectedFiles();
  f.asset.sha256 = "0".repeat(64);
  const installer = createPortableInstaller({ ...f, fetchImpl: async () => new Response(f.bytes), restart: () => assert.fail("must not restart") });
  try {
    await installer.install("1.1.0");
    const result = await waitUntil(installer.getStatus, (value) => value.phase === "failed");
    assert.equal(result.errorCode, "package_checksum_failed");
    assert.doesNotMatch(JSON.stringify(result), /private fixture|installed|github/);
    assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
    assert.deepEqual(await f.protectedFiles(), before);
  } finally { await installer.close(); }
});

test("a failed status write reports the checksum failure without leaving the download active", async (t) => {
  const f = await fixture(t), before = await f.protectedFiles();
  f.asset.sha256 = "0".repeat(64);
  let respond, blockedWrites = 0;
  const installer = createPortableInstaller({ ...f, fetchImpl: () => new Promise(resolve => { respond = resolve; }),
    restart: () => assert.fail("must not restart after checksum failure") });
  const stateFile = path.join(f.installRoot, "state/update.json"), rename = fs.rename;
  try {
    await installer.install("1.1.0");
    fs.rename = async (source, destination) => {
      if (destination === stateFile) {
        blockedWrites++;
        throw Object.assign(new Error("PRIVATE_SYNTHETIC_STORAGE_ERROR"), { code: "EPERM" });
      }
      return rename(source, destination);
    };
    syncBuiltinESMExports();
    respond(new Response(f.bytes));
    const result = await waitUntil(installer.getStatus, value => value.phase === "failed");
    assert.equal(result.errorCode, "package_checksum_failed");
    assert.equal(result.stateErrorCode, "update_state_write_failed");
    assert.equal(result.canInstall, false);
    const attempts = blockedWrites;
    assert.equal(attempts, process.platform === "win32" ? 11 : 1, "the failed update state consumes one bounded write");
    const stored = await readJson(stateFile);
    assert.equal(stored.phase, "downloading", "the old durable value is preserved when its replacement fails");
    assert.equal((await installer.getStatus()).phase, "failed");
    assert.equal(blockedWrites, attempts, "status reads never launch persistence retries");
    await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|installed|github|EPERM/);
    await installer.close();
    assert.deepEqual(await readdir(path.join(f.installRoot, ".updates")), []);
    const unlock = await acquireDirectoryLock(path.join(f.installRoot, "state/update.lock"), { waitMs: 0 });
    await unlock();
    assert.deepEqual(await readJson(path.join(f.installRoot, "active.json")), f.release.pointer);
    assert.deepEqual(await f.protectedFiles(), before);
    fs.rename = rename; syncBuiltinESMExports();
    await writeJson(stateFile, { ...stored, ownerPid: 2147483647 });
    assert.equal((await installer.getStatus()).phase, "interrupted", "do not mask another operation owner");
    await writeJson(stateFile, { ...stored, id: randomUUID(), phase: "complete" });
    const newer = await installer.getStatus();
    assert.equal(newer.phase, "complete", "do not mask a newer durable operation");
    assert.equal(newer.stateErrorCode, undefined);
  } finally {
    fs.rename = rename; syncBuiltinESMExports();
    respond?.(new Response(f.bytes));
    await installer.close();
  }
});

test("a dead operation owner is reported as interrupted, not installed", async (t) => {
  const f = await fixture(t);
  assert.equal(isProcessAlive(2147483647), false);
  await writeJson(path.join(f.installRoot, "state/update.json"), { phase: "restarting", ownerPid: 2147483647, targetVersion: "1.1.0" });
  const installer = createPortableInstaller(f);
  assert.equal((await installer.getStatus()).phase, "interrupted");
  assert.equal((await installer.getStatus()).errorCode, "update_interrupted");
  await installer.close();
});

test("a reused update PID does not keep an abandoned operation active or hide a work blocker", async context => {
  const state = await fixture(context), file = path.join(state.installRoot, "state/update.json");
  await runningTask(state.config.dataRoot);
  const blocker = await updateBlocker(state.config.dataRoot);
  assert.equal(blocker.taskId, "busy");
  const installer = createPortableInstaller({ ...state,
    fetchImpl: () => assert.fail("must not download"), restart: () => assert.fail("must not restart") });
  context.after(() => installer.close());
  const old = new Date(Date.now() - process.uptime() * 1000 - 120000);
  for (const phase of ["downloading", "validating", "restarting"]) {
    const receipt = { id: randomUUID(), ownerPid: process.pid, phase, targetVersion: "1.1.0" };
    await writeJson(file, receipt);
    await fs.utimes(file, old, old);
    const status = await installer.getStatus();
    assert.equal(status.phase, "interrupted");
    assert.equal(status.errorCode, "update_interrupted");
    assert.equal(status.canInstall, true);
    await assert.rejects(installer.install("1.1.0"), { code: "work_in_progress" });
    const refused = await installer.getStatus();
    assert.equal(refused.phase, "failed");
    assert.equal(refused.errorCode, "work_in_progress");
    assert.deepEqual(refused.blocker, blocker);
    assert.deepEqual(await readJson(file), receipt);
    await writeJson(file, { ...receipt, phase: "rolled_back" });
    assert.equal((await installer.getStatus()).phase, "rolled_back");
    await writeJson(file, { ...receipt, id: randomUUID() });
    const newer = await installer.getStatus();
    assert.equal(newer.phase, phase);
    assert.equal(newer.canInstall, false);
    assert.equal(newer.blocker, undefined);
  }
});

test("a recent or unverified owner stays protected and installation checks identity again", async context => {
  const state = await fixture(context), file = path.join(state.installRoot, "state/update.json");
  const receipt = { id: randomUUID(), phase: "restarting", ownerPid: process.ppid, targetVersion: "1.1.0" };
  assert.ok(isProcessAlive(receipt.ownerPid));
  let reads = 0;
  const installer = createPortableInstaller({ ...state, readProcessStartTimes: async () => {
    reads++;
    if (reads === 1) return [{ pid: receipt.ownerPid, startedAt: new Date().toISOString() }];
    if (reads === 2) throw new Error("unavailable");
    return [];
  }, fetchImpl: () => assert.fail("must not download"), restart: () => assert.fail("must not restart") });
  context.after(() => installer.close());
  await writeJson(file, receipt);
  assert.equal((await installer.getStatus()).phase, "restarting");
  await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
  assert.equal(reads, 0);
  const old = new Date(Date.now() - 120000);
  await fs.utimes(file, old, old);
  assert.equal((await installer.getStatus()).phase, "interrupted");
  assert.equal((await installer.getStatus()).phase, "interrupted");
  assert.equal(reads, 1);
  await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
  receipt.id = randomUUID();
  await writeJson(file, receipt);
  await fs.utimes(file, old, old);
  assert.equal((await installer.getStatus()).phase, "restarting");
  assert.equal(reads, 3);
  assert.deepEqual(await readJson(file), receipt);
});

test("a new update receipt during a process query prevents installation", async context => {
  const state = await fixture(context), file = path.join(state.installRoot, "state/update.json");
  const receipt = { id: randomUUID(), phase: "restarting", ownerPid: process.ppid, targetVersion: "1.1.0" };
  const next = { ...receipt, id: randomUUID(), ownerPid: process.pid };
  await writeJson(file, receipt);
  const old = new Date(Date.now() - 120000);
  await fs.utimes(file, old, old);
  const installer = createPortableInstaller({ ...state, readProcessStartTimes: async () => {
    await writeJson(file, next);
    return [{ pid: receipt.ownerPid, startedAt: new Date().toISOString() }];
  }, isBusy: async () => assert.fail("the new operation must not be disturbed") });
  context.after(() => installer.close());
  await assert.rejects(installer.install("1.1.0"), { code: "LOCK_BUSY" });
  assert.deepEqual(await readJson(file), next);
});

async function prepared(f) {
  await mkdir(path.join(f.installRoot, ".updates"));
  const extracted = path.join(f.installRoot, ".updates/prepared");
  await extractZip(f.archive, extracted);
  const next = await stageRelease(f.installRoot, extracted, "1.1.0"), id = randomUUID();
  assert.equal(isProcessAlive(2147483647), false);
  await writeJson(path.join(f.installRoot, "state/update.json"), {
    id, phase: "restarting", ownerPid: 2147483647, port: 4319,
    previous: f.release.pointer, previousVersion: "1.0.0", next: next.pointer, targetVersion: "1.1.0",
  });
  return { id, next };
}

test("helper rechecks for a new claim before changing the active pointer", async context => {
  const state = await fixture(context), { id } = await prepared(state);
  await runningTask(state.config.dataRoot);
  const before = await state.protectedFiles(), starts = [];
  const result = await applyPreparedUpdate({ installRoot: state.installRoot, operationId: id }, {
    launch: (_root, release) => { starts.push(release.manifest.version); return { child: { unref() {} } }; },
    waitForHealth: async () => true,
  });
  assert.equal(result, false); assert.deepEqual(starts, ["1.0.0"]);
  const receipt = await readJson(path.join(state.installRoot, "state/update.json"));
  assert.equal(receipt.errorCode, "work_in_progress");
  assert.equal(receipt.phase, "rolled_back");
  const reopened = createPortableInstaller(state);
  context.after(() => reopened.close());
  assert.deepEqual((await reopened.getStatus()).blocker, { project: "other-project", taskId: "busy", state: "unknown" });
  assert.deepEqual(await readJson(path.join(state.installRoot, "active.json")), state.release.pointer);
  assert.deepEqual(await state.protectedFiles(), before);
});

test("a saved update blocker stays limited to the same operation and data directory", async context => {
  const state = await fixture(context, { externalData: true });
  const file = path.join(state.installRoot, "state/update.json");
  const blocker = { project: "other-project", taskId: "busy", state: "running" };
  const installer = createPortableInstaller({ ...state, fetchImpl: async () => new Response(state.bytes),
    restart: async () => { throw Object.assign(fail("work_in_progress"), { blocker: { ...blocker, body: "private" } }); } });
  context.after(() => installer.close());
  await installer.install("1.1.0");
  await waitUntil(installer.getStatus, status => status.phase === "failed");
  const saved = await readJson(file);
  assert.deepEqual(saved.blocker, blocker);
  assert.ok(!JSON.stringify(saved).includes(JSON.stringify(state.config.dataRoot)));
  const reopened = createPortableInstaller(state);
  const moved = createPortableInstaller({ ...state, config: { ...state.config, dataRoot: path.join(state.root, "elsewhere") } });
  context.after(() => Promise.all([reopened.close(), moved.close()]));
  assert.equal((await moved.getStatus()).blocker, undefined);
  await writeJson(file, { ...saved, blocker: { ...blocker, extra: "private" } });
  assert.deepEqual((await reopened.getStatus()).blocker, blocker);
  for (const change of [{ id: randomUUID() }, { phase: "complete" }, { errorCode: "restart_failed" },
    { blockerScope: undefined }, { blocker: { ...blocker, state: "interrupted" } },
    { blocker: { ...blocker, project: "../bad" } }, { blocker: { ...blocker, taskId: ["busy"] } }]) {
    await writeJson(file, { ...saved, ...change });
    assert.equal((await reopened.getStatus()).blocker, undefined);
  }
});

test("the update helper finishes rollback when the last host exits during a health request", async context => {
  const state = await fixture(context, { externalData: true });
  const { id } = await prepared(state);
  const before = await state.protectedFiles();
  const script = `
    import { applyPreparedUpdate } from ${JSON.stringify(new URL("../src/portable-update.mjs", import.meta.url).href)};
    let started;
    globalThis.fetch = async (url, { signal }) => {
      if (started.version === "1.0.0") return Response.json(started.instance);
      started.child.exitCode = 1;
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    await applyPreparedUpdate({ installRoot: process.argv[1], operationId: process.argv[2] }, {
      launch(root, release, config, port) {
        const instance = { port, instanceId: "fixture", installationId: config.installationId, releaseId: release.pointer.releaseId };
        started = { config, instance, version: release.manifest.version, errored: () => false,
          child: { exitCode: null, signalCode: null, unref() {} } };
        return started;
      },
    });
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script, state.installRoot, id],
    { windowsHide: true, timeout: 30000 });
  const receipt = await readJson(path.join(state.installRoot, "state/update.json"));
  assert.equal(receipt.id, id);
  assert.equal(receipt.phase, "rolled_back");
  assert.equal(receipt.errorCode, "restart_failed");
  assert.deepEqual(await readJson(path.join(state.installRoot, "active.json")), state.release.pointer);
  await assert.rejects(fs.stat(path.join(state.installRoot, "state/update.lock")), { code: "ENOENT" });
  assert.deepEqual(await state.protectedFiles(), before);
});

test("version switching and rollback preserve tasks, checkpoints, settings, receipts and native files", async (t) => {
  for (const externalData of [false, true]) for (const outcome of ["success", "rollback", "rollback-failed", "unconfirmed-stop"]) {
    await t.test(`${externalData ? "external data" : "internal data"}: ${outcome}`, async (t) => {
      const f = await fixture(t, { externalData }), saved = await savedUpgradeState(f);
      const before = await f.protectedFiles(), { id, next } = await prepared(f);
      const starts = [], stops = [], unrefs = [];
      const result = await applyPreparedUpdate({ installRoot: f.installRoot, operationId: id }, {
        launch: (_root, selected, _config, port) => {
          assert.equal(port, 4319);
          starts.push(selected.manifest.version);
          return { version: selected.manifest.version, child: { unref: () => unrefs.push(selected.manifest.version) } };
        },
        waitForHealth: async (started) => outcome === "success" || outcome === "rollback" && started.version === "1.0.0",
        stop: async (started) => { stops.push(started.version); if (outcome === "unconfirmed-stop") throw fail("rollback_failed"); },
      });
      const state = await readJson(path.join(f.installRoot, "state/update.json"));
      const active = await readJson(path.join(f.installRoot, "active.json"));
      assert.deepEqual(await f.protectedFiles(), before);
      assert.deepEqual(await getTask(f.config.dataRoot, saved.project, saved.task.id), saved.task);
      assert.deepEqual(await getTask(f.config.dataRoot, saved.project, saved.completedTask.id), saved.completedTask);
      assert.deepEqual(await snapshot(saved.nativeHome), saved.nativeFiles);
      if (outcome === "success") {
        assert.equal(result, true); assert.equal(state.phase, "complete");
        assert.deepEqual(active, next.pointer); assert.deepEqual(starts, ["1.1.0"]); assert.deepEqual(stops, []);
      } else if (outcome === "unconfirmed-stop") {
        assert.equal(result, false); assert.equal(state.phase, "failed"); assert.equal(state.errorCode, "rollback_failed");
        assert.deepEqual(active, next.pointer, "do not switch a pointer while a child may still be running");
        assert.deepEqual(starts, ["1.1.0"], "do not start another host"); assert.deepEqual(stops, ["1.1.0"], "one bounded stop only");
      } else {
        assert.equal(result, false); assert.deepEqual(active, f.release.pointer);
        assert.deepEqual(starts, ["1.1.0", "1.0.0"]);
        assert.equal(state.phase, outcome === "rollback" ? "rolled_back" : "failed");
        assert.deepEqual(stops, outcome === "rollback" ? ["1.1.0"] : ["1.1.0", "1.0.0"]);
      }
      assert.deepEqual(unrefs, outcome === "success" ? ["1.1.0"] : outcome === "rollback" ? ["1.0.0"] : []);
    });
  }
});

test("program directories and their parents cannot be configured as task storage", async (t) => {
  const f = await fixture(t), before = await readFile(path.join(f.installRoot, "config.json"));
  for (const dataRoot of [".", "releases", "..hidden-data", f.root]) {
    await assert.rejects(configuration(f.installRoot, { dataRoot }), { code: "program_data_overlap" });
    assert.deepEqual(await readFile(path.join(f.installRoot, "config.json")), before);
  }
});

test("a bad release cannot create or override host configuration or leave startup work behind", async t => {
  const root = await temporary(t), installRoot = path.join(root, "installed");
  const { releaseId } = await makePackage(installRoot);
  const file = path.join(installRoot, "releases", releaseId, "runtime/LICENSE");
  const damaged = await readFile(file);
  damaged[0] ^= 1;
  await writeFile(file, damaged);
  const configFile = path.join(installRoot, "config.json"), dataRoot = path.join(root, "override");
  const attempt = async () => {
    await assert.rejects(runPortableHost({
      installRoot, overrides: { project: "changed", dataRoot },
      updateServiceFactory: () => assert.fail("invalid release started services"),
    }), { code: "package_checksum_failed" });
    await assert.rejects(fs.stat(dataRoot), { code: "ENOENT" });
    await assert.rejects(fs.stat(path.join(installRoot, "state/instance.json")), { code: "ENOENT" });
    const unlock = await acquireDirectoryLock(path.join(installRoot, "state/host.lock"), { waitMs: 0 });
    await unlock();
  };
  await attempt();
  await assert.rejects(readFile(configFile), { code: "ENOENT" });
  await configuration(installRoot, { project: "retained" });
  const before = await readFile(configFile);
  await attempt();
  assert.deepEqual(await readFile(configFile), before);
});

test("an existing host refuses configuration changes and an unready host is not reported stopped", async (t) => {
  const f = await fixture(t), before = await readFile(path.join(f.installRoot, "config.json"));
  const service = () => ({ getStatus: () => ({ currentVersion: "1.0.0", configured: false, status: "not_configured" }), close() {} });
  const host = await runPortableHost({ installRoot: f.installRoot, port: 0, updateServiceFactory: service });
  try {
    await assert.rejects(runPortableHost({ installRoot: f.installRoot, port: 0, overrides: { project: "other" }, updateServiceFactory: service }), { code: "LOCK_BUSY" });
    await assert.rejects(startPortable(["--install-root", f.installRoot, "--project", "other", "--no-open"]), { code: "host_running" });
    assert.deepEqual(await readFile(path.join(f.installRoot, "config.json")), before);
  } finally { await host.close(); }
  await writeJson(path.join(f.installRoot, "state/instance.json"), { pid: process.pid, port: 0, instanceId: randomUUID() });
  await assert.rejects(startPortable(["--install-root", f.installRoot, "--stop"]), { code: "host_not_ready" });
  assert.equal(isProcessAlive(process.pid), true);
  assert.deepEqual(await readFile(path.join(f.installRoot, "config.json")), before);
});

test("an expired background startup does not publish an instance or retain the host lock", async (t) => {
  const f = await fixture(t);
  const service = () => ({ getStatus: () => ({ configured: false, status: "not_configured" }), close() {} });
  await assert.rejects(runPortableHost({ installRoot: f.installRoot, port: 0, startupDeadline: Date.now() - 1000, updateServiceFactory: service }), { code: "host_not_ready" });
  await assert.rejects(readFile(path.join(f.installRoot, "state/instance.json")), { code: "ENOENT" });
  const host = await runPortableHost({ installRoot: f.installRoot, port: 0, updateServiceFactory: service });
  await host.close();
  const events = (await readFile(path.join(f.installRoot, "state/lifecycle.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.map((row) => row.event), ["ready", "stop_requested", "stopped"]);
});

test("App integration paths refresh only after the candidate host is ready, and failures leave the panel usable", async t => {
  const f = await fixture(t);
  const service = () => ({ getStatus: () => ({ configured: false, status: "not_configured" }), close() {} });
  let refreshed = 0, readyObserved = false;
  const refreshAppIntegration = async root => {
    refreshed++;
    assert.equal(root, f.config.dataRoot);
    const instance = await readJson(path.join(f.installRoot, "state/instance.json"));
    const response = await fetch(`http://127.0.0.1:${instance.port}/api/portable/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).instanceId, instance.instanceId);
    readyObserved = true;
    throw fail("synthetic_app_refresh_failure");
  };
  await assert.rejects(runPortableHost({ installRoot: f.installRoot, port: 0, startupDeadline: Date.now() - 1000,
    updateServiceFactory: service, refreshAppIntegration }), { code: "host_not_ready" });
  assert.equal(refreshed, 0, "a failed candidate leaves existing native integration entries alone");
  const host = await runPortableHost({ installRoot: f.installRoot, port: 0, updateServiceFactory: service, refreshAppIntegration });
  try {
    assert.equal(refreshed, 1);
    assert.equal(readyObserved, true);
    assert.equal((await fetch(`http://127.0.0.1:${host.instance.port}/api/portable/health`)).status, 200);
  } finally { await host.close(); }
  const events = (await readFile(path.join(f.installRoot, "state/lifecycle.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.map(row => row.event), ["ready", "app_integration_refresh_failed", "stop_requested", "stopped"]);
});
