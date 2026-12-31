import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { createTerminal, configureTerminal, linkTerminalDesktop, listTerminalSessions,
  manageTerminalSession, openTerminal, queueTerminalDesktop } from "../src/terminals.mjs";

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-response-locks-"));
  t.after(async () => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); await rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, "store"), cwd = path.join(directory, "source"), project = "response-fixture";
  await mkdir(cwd);
  const alive = new Set(), launches = [], deliveries = [], at = Date.parse("2026-12-05T00:00:00Z");
  const deps = { installationRoot: path.join(directory, "installation"), baseEnv: { USERPROFILE: path.join(directory, "profile") },
    codexQueueAvailable: true, isAlive: pid => alive.has(pid), readProcessStartTimes: async () => [], now: () => at,
    listChannels: async () => [{ id: "fixture", name: "Fixture", agentType: "codex", protocol: "responses", host: "fixture.invalid", model: null }],
    launch: async row => { launches.push(row.runId); return { accepted: true, pid: 300001 }; },
    queueCodexMessage: async (...args) => { deliveries.push(args); return { state: "queued" }; },
    inspectDesktopThread: async threadId => ({ threadId, title: "Synthetic source" }), readActivity: async () => null };
  const input = { project, cwd, title: "Synthetic window", agentType: "codex", channelId: "fixture", deferOpen: true };
  const first = (await createTerminal(root, { ...input, requestId: "create-first" }, deps)).terminal;
  const peer = (await createTerminal(root, { ...input, requestId: "create-peer" }, deps)).terminal;
  const file = id => path.join(root, ".runtime/terminals", project, id + ".json");
  const record = id => readFile(file(id), "utf8").then(JSON.parse);
  return { directory, root, project, cwd, deps, alive, launches, deliveries, first, peer, file, record, at };
}

function blockedDisplay(f, action) {
  const entered = deferred(), release = deferred();
  return { entered, release, deps: { ...f.deps, readActivity: async row => {
    if (row.id === f.first.id && row.requests.some(request => request.action === action)) {
      entered.resolve(row); await release.promise;
    }
    return null;
  } } };
}

async function peerCanSave(f, { lifecycle = false } = {}) {
  const unlock = await acquireDirectoryLock(path.join(f.root, ".runtime/terminals", f.project, ".lock"), { waitMs: 0 });
  await unlock();
  if (lifecycle) {
    const release = await acquireDirectoryLock(path.join(f.root, ".runtime/terminals/.session-lifecycle.lock"), { waitMs: 0 });
    await release();
  }
  const before = await f.record(f.peer.id);
  const changed = await configureTerminal(f.root, { project: f.project, terminalId: before.id, expectedRevision: before.revision,
    requestId: "peer-save", title: "Peer saved while the first card waits" }, f.deps);
  assert.equal(changed.action, "configured");
  assert.equal((await f.record(before.id)).title, "Peer saved while the first card waits");
}

for (const kind of ["open", "configure", "link", "queue", "archive"]) {
  test(`slow ${kind} display after commit does not hold another window's write lock`, { timeout: 12000 }, async t => {
    const f = await fixture(t);
    let before = await f.record(f.first.id), action, invoke;
    if (kind === "queue" || kind === "archive") {
      const sessionId = randomUUID();
      const folder = path.join(before.homeDirectory, "sessions"); await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, `rollout-${sessionId}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: sessionId, source: "cli", cwd: f.cwd } }) + "\n");
      Object.assign(before, { nativeSessionId: sessionId, runId: randomUUID(), status: "exited" });
      if (kind === "queue") {
        const source = { threadId: randomUUID(), title: "Synthetic source", linkedAt: new Date(f.at).toISOString() };
        Object.assign(before, { status: "running", runnerPid: 300002, cliPid: 300003, lastHeartbeatAt: new Date(f.at).toISOString(), desktopSource: source, desktopSources: [source] });
        f.alive.add(300002); f.alive.add(300003);
      }
      await writeFile(f.file(before.id), JSON.stringify(before));
    }
    const input = { project: f.project, terminalId: before.id, expectedRevision: before.revision, requestId: kind + "-result" };
    if (kind === "open") { action = "launched"; invoke = deps => openTerminal(f.root, { ...input, allowNewSession: false }, deps); }
    if (kind === "configure") { action = "configured"; invoke = deps => configureTerminal(f.root, { ...input, title: "Saved title" }, deps); }
    if (kind === "link") { action = "desktop_linked"; invoke = deps => linkTerminalDesktop(f.root, { ...input, threadLink: null }, deps); }
    if (kind === "queue") { action = "desktop_queued"; invoke = deps => queueTerminalDesktop(f.root, input, deps); }
    if (kind === "archive") {
      f.deps.resolveHistoryExecutable = async () => ({ path: "synthetic-codex" });
      f.deps.runHistoryProcess = async ({ args, env }) => {
        assert.deepEqual(args, ["archive", before.nativeSessionId, "-c", "features.plugins=false"]);
        assert.equal(env.CODEX_HOME, before.homeDirectory);
        const name = `rollout-${before.nativeSessionId}.jsonl`, archive = path.join(before.homeDirectory, "archived_sessions");
        await mkdir(archive);
        await rename(path.join(before.homeDirectory, "sessions", name), path.join(archive, name));
        return { exitCode: 0 };
      };
      const listed = await listTerminalSessions(f.root, { project: f.project, terminalId: before.id }, f.deps);
      const session = listed.sessions.find(row => row.id === before.nativeSessionId); assert.ok(session);
      action = "session_archived";
      invoke = deps => manageTerminalSession(f.root, { ...input, action: "archive", expectedSessionVersion: session.version }, deps);
    }
    const gate = blockedDisplay(f, action), pending = invoke(gate.deps);
    pending.catch(() => {});
    try {
      await Promise.race([gate.entered.promise, pending.then(() => assert.fail("display was not observed"))]);
      const saved = await f.record(before.id);
      assert.ok(saved.requests.some(row => row.id === input.requestId && row.action === action));
      // Archive retains its lifecycle lock until shared guards are reconciled;
      // that pass may also read cards, but must release each project write lock.
      await peerCanSave(f, { lifecycle: kind !== "archive" });
    } finally { gate.release.resolve(); await pending.catch(() => {}); }
    const response = await pending; assert.equal(response.action, action); assert.equal(response.terminal.id, before.id);
    if (kind === "archive") assert.equal((await f.record(before.id)).requests.find(row => row.id === input.requestId).recoveryClosed, true);
    const replay = await invoke(f.deps); assert.equal(replay.duplicate, true); assert.equal(replay.action, action);
    assert.equal(f.launches.length, kind === "open" ? 1 : 0);
    assert.equal(f.deliveries.length, kind === "queue" ? 1 : 0);
  });
}

test("a failed result read preserves the committed request and a replay never repeats launch", async t => {
  const f = await fixture(t), before = await f.record(f.first.id);
  const input = { project: f.project, terminalId: before.id, expectedRevision: before.revision, requestId: "launch-lost-result", allowNewSession: false };
  const error = new Error("Synthetic display unavailable");
  await assert.rejects(openTerminal(f.root, input, { ...f.deps, readActivity: async row => {
    if (row.requests.some(request => request.action === "launched")) throw error; return null;
  } }), value => value === error);
  await peerCanSave(f);
  const saved = await f.record(before.id); assert.equal(saved.requests.find(row => row.id === input.requestId).action, "launched");
  const replay = await openTerminal(f.root, input, f.deps);
  assert.equal(replay.duplicate, true); assert.equal(replay.terminal.runId, saved.runId); assert.equal(f.launches.length, 1);
});
