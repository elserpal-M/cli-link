import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { access, appendFile, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareClaudeHistory } from "../src/claude-history.mjs";
import { listTerminalSessions, manageTerminalSession } from "../src/terminals.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t, agentType, action) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-session-receipt-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.match(path.basename(directory), /^cli-session-receipt-/);
    await rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "store"), installationRoot = path.join(directory, "installation");
  const sessionId = randomUUID(), stamp = new Date().toISOString();
  const deps = { baseEnv: { USERPROFILE: path.join(directory, "profile") }, readActivity: async () => null,
    codexQueueAvailable: false, isAlive: () => false };
  const id = randomUUID(), record = { schemaVersion: 1, id, nativeSessionId: sessionId, agentType, project: "owner", agentId: "owner",
    title: "Receipt fixture", homeDirectory: path.join(installationRoot, "homes", "terminals", id), installationRoot,
    cwd: directory, revision: 1, status: "exited", history: [{ event: "cli_started", at: stamp }], requests: [],
    runId: randomUUID(), createdAt: stamp, recover: true };
  const recordFile = project => path.join(root, ".runtime", "terminals", project, id + ".json");
  const read = (project = "owner") => readFile(recordFile(project), "utf8").then(JSON.parse);
  const patch = async changes => writeFile(recordFile("owner"), JSON.stringify({ ...await read(), ...changes }));
  let savedFile, archivedFile;
  if (agentType === "codex") {
    savedFile = path.join(record.homeDirectory, "sessions", "2026", "11", "08", `rollout-${sessionId}.jsonl`);
    archivedFile = path.join(record.homeDirectory, "archived_sessions", path.basename(savedFile));
  } else {
    const shared = await prepareClaudeHistory({ homeDirectory: record.homeDirectory, userHomeDirectory: deps.baseEnv.USERPROFILE });
    savedFile = path.join(shared.sharedProjectsDirectory, "synthetic-project", sessionId + ".jsonl");
    archivedFile = savedFile + ".bridge-archive";
  }
  const file = action === "restore" ? archivedFile : savedFile;
  await mkdir(path.dirname(file), { recursive: true });
  const entry = agentType === "codex" ? { type: "session_meta", payload: { id: sessionId, source: "cli", cwd: directory } }
    : { type: "user", sessionId, cwd: directory, message: { role: "user", content: "Synthetic history" } };
  await writeFile(file, JSON.stringify(entry) + "\n");
  for (const project of ["owner", "alias"]) {
    await mkdir(path.dirname(recordFile(project)), { recursive: true });
    await writeFile(recordFile(project), JSON.stringify({ ...record, project, agentId: project }));
  }
  let nativeCalls = 0;
  deps.resolveHistoryExecutable = async () => ({ path: "synthetic-codex" });
  deps.runHistoryProcess = async ({ args, env }) => {
    nativeCalls++;
    assert.equal(env.CODEX_HOME, record.homeDirectory);
    assert.equal(args[1], sessionId);
    if (args[0] === "delete") await unlink(savedFile);
    else {
      const target = args[0] === "archive" ? archivedFile : savedFile;
      await mkdir(path.dirname(target), { recursive: true });
      await rename(args[0] === "archive" ? savedFile : archivedFile, target);
    }
    return { exitCode: 0 };
  };
  const session = (await listTerminalSessions(root, { project: "owner", terminalId: id }, deps)).sessions[0];
  const input = { project: "owner", terminalId: id, requestId: randomUUID(), expectedRevision: 1, sessionId,
    expectedSessionVersion: session.version, action, ...(action === "delete" ? { confirmSessionId: sessionId } : {}) };
  const exists = target => access(target).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));
  const changed = () => action === "archive" ? exists(archivedFile) : action === "restore" ? exists(savedFile) : exists(savedFile).then(value => !value);
  const call = () => manageTerminalSession(root, input, deps);
  const interrupt = async (afterEffect = true) => {
    const originalRename = fs.rename; let injected = false;
    fs.rename = async (from, to) => {
      if (!injected && path.resolve(to) === path.resolve(recordFile("owner")) && await changed() === afterEffect) {
        injected = true; throw Object.assign(new Error("Synthetic receipt write interruption"), { code: "EIO" });
      }
      return originalRename(from, to);
    };
    syncBuiltinESMExports();
    try { await assert.rejects(call(), { code: "EIO", sessionOperationNotApplied: false }); }
    finally { fs.rename = originalRename; syncBuiltinESMExports(); }
    assert.equal(injected, true);
  };
  return { directory, root, record, recordFile, savedFile, archivedFile, read, patch, input, deps, call, interrupt, changed, nativeCalls: () => nativeCalls };
}

for (const client of ["codex", "claude"]) for (const action of ["archive", "restore", "delete"]) {
  test(`${client} ${action} reconciles its native effect after the primary receipt write failed`, async t => {
    const f = await fixture(t, client, action);
    await f.interrupt();
    const pending = await f.read();
    assert.equal(pending.requests[0].action, "session_pending"); assert.equal(pending.revision, 1);
    assert.equal(pending.requests[0].nativeSessionId, f.record.nativeSessionId);
    assert.equal(await f.changed(), true); assert.equal(pending.recover, true);
    const completed = await f.call();
    assert.equal(completed.action, action === "delete" ? "session_deleted" : action === "archive" ? "session_archived" : "session_restored");
    assert.equal(completed.terminal.session.state, action === "delete" ? "missing" : action === "archive" ? "archived" : client === "codex" ? "saved" : "shared");
    assert.equal(completed.terminal.revision, 2);
    assert.equal((await f.read()).recover, action === "restore");
    assert.equal((await f.read("alias")).recover, action === "restore");
    assert.equal((await f.call()).duplicate, true);
    assert.equal(f.nativeCalls(), client === "codex" ? 1 : 0);
    assert.equal((await f.read()).history.filter(row => row.event === completed.action).length, 1);
  });
}

for (const interrupted of ["owner", "alias"]) test(`card replay completes an interrupted ${interrupted} receipt for a shared history child`, async t => {
  const f = await fixture(t, "claude", "delete"), older = randomUUID();
  const file = path.join(path.dirname(f.savedFile), older + ".jsonl");
  await writeFile(file, JSON.stringify({ type: "user", sessionId: older, cwd: f.directory, message: { role: "user", content: "Older" } }) + "\n");
  await f.patch({ previousNativeSessionIds: [older] });
  await writeFile(f.recordFile("alias"), JSON.stringify({ ...await f.read("alias"), nativeSessionId: older }));
  f.input.deleteWindow = true;
  const original = fs.rename;
  let interruptedWrite = false;
  fs.rename = async (from, to) => {
    if (!interruptedWrite && path.resolve(to) === path.resolve(f.recordFile(interrupted)) &&
        await access(file).then(() => false, error => error.code === "ENOENT")) {
      interruptedWrite = true;
      throw Object.assign(new Error("Interrupted child receipt"), { code: "EIO" });
    }
    return original(from, to);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(f.call(), { code: "EIO", sessionOperationNotApplied: false }); }
  finally { fs.rename = original; syncBuiltinESMExports(); }
  assert.equal(interruptedWrite, true);
  const child = (await f.read()).requests.at(-1);
  assert.equal(child.nativeSessionId, older);
  assert.equal(child.action, interrupted === "owner" ? "session_pending" : "session_deleted");
  assert.equal((await f.read("alias")).recover, true);
  const replayed = await f.call();
  assert.equal(replayed.windowRemoved, true);
  assert.equal(replayed.duplicate, true);
  assert.equal((await f.read("alias")).recover, false);
  assert.deepEqual(await f.call(), replayed);
  assert.equal((await f.read("alias")).history.filter(item => item.event === "recovery_disabled").length, 1);
});

test("a failed preparation write cannot reach the native operation", async t => {
  const f = await fixture(t, "codex", "delete");
  await f.interrupt(false);
  assert.equal(f.nativeCalls(), 0); assert.equal(await f.changed(), false);
  assert.equal((await f.read()).requests.length, 0);
  assert.equal((await f.call()).action, "session_deleted"); assert.equal(f.nativeCalls(), 1);
});

test("only an unseen request rejected before preparation is certified not applied", async t => {
  const f = await fixture(t, "codex", "delete");
  await f.patch({ revision: 2 });
  await assert.rejects(f.call(), { code: "revision_conflict", sessionOperationNotApplied: true });
  assert.equal(f.nativeCalls(), 0); assert.equal(await f.changed(), false);
  assert.deepEqual((await f.read()).requests, []);
  await f.patch({ revision: 1 });
  await f.interrupt();
  await f.patch({ revision: 2 });
  await assert.rejects(f.call(), { code: "revision_conflict", sessionOperationNotApplied: false });
  assert.equal(f.nativeCalls(), 1); assert.equal(await f.changed(), true);
});

test("the session HTTP route distinguishes preflight refusal from a pending native effect with the same conflict status", async t => {
  const f = await fixture(t, "codex", "delete");
  const server = createDashboard({ root: f.root, project: "owner", readOnly: false,
    terminalService: { session: (root, input) => manageTerminalSession(root, input, f.deps) } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); }); await server.closeBackground(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = await fetch(origin + "/api/session").then(response => response.json());
  const { terminalId, ...body } = f.input;
  const post = () => fetch(origin + `/api/terminals/${terminalId}/session`, { method: "POST",
    headers: { origin, "content-type": "application/json", "x-bridge-token": session.controlToken }, body: JSON.stringify(body) });
  await f.patch({ revision: 2 });
  let response = await post();
  assert.equal(response.status, 409);
  let error = await response.json();
  assert.equal(error.errorCode, "terminal_revision_conflict"); assert.equal(error.sessionOperationNotApplied, true);
  await f.patch({ revision: 1 }); await f.interrupt(); await f.patch({ revision: 2 });
  response = await post(); assert.equal(response.status, 409);
  error = await response.json();
  assert.equal(error.errorCode, "terminal_revision_conflict"); assert.equal(error.sessionOperationNotApplied, false);
  assert.equal(f.nativeCalls(), 1); assert.equal(await f.changed(), true);
});

test("an unchanged native session can retry the exact prepared operation once", async t => {
  const f = await fixture(t, "codex", "delete"), perform = f.deps.runHistoryProcess;
  f.deps.runHistoryProcess = async () => ({ exitCode: 1 });
  await assert.rejects(f.call(), { code: "session_operation_unconfirmed" });
  assert.equal((await f.read()).requests[0].action, "session_pending");
  assert.equal(await f.changed(), false);
  f.deps.runHistoryProcess = perform;
  assert.equal((await f.call()).action, "session_deleted"); assert.equal(f.nativeCalls(), 1);
});

for (const client of ["codex", "claude"]) test(`${client} pending deletion refuses a recreated transcript and a changed run`, async t => {
  const f = await fixture(t, client, "delete"), original = await readFile(f.savedFile);
  await f.interrupt();
  await writeFile(f.savedFile, original); await appendFile(f.savedFile, "\n");
  await assert.rejects(f.call(), { code: "session_conflict" });
  assert.deepEqual(await readFile(f.savedFile), Buffer.concat([original, Buffer.from("\n")]));
  await unlink(f.savedFile);
  await f.patch({ runId: randomUUID() });
  await assert.rejects(f.call(), { code: "session_conflict" });
  assert.equal((await f.read()).recover, true); assert.equal((await f.read("alias")).recover, true);
  assert.equal(f.nativeCalls(), client === "codex" ? 1 : 0);
});

test("a missing owned home cannot confirm a pending deletion", async t => {
  const f = await fixture(t, "codex", "delete");
  await f.interrupt();
  await rename(f.record.homeDirectory, f.record.homeDirectory + "-moved");
  await assert.rejects(f.call(), { code: "session_conflict" });
  assert.equal((await f.read()).requests[0].action, "session_pending"); assert.equal(f.nativeCalls(), 1);
});
