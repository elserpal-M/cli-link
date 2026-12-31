import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTerminal, listTerminals, listTerminalSessions, manageTerminalSession } from "../src/terminals.mjs";
import { prepareClaudeHistory } from "../src/claude-history.mjs";
import { listConversations } from "../src/session-catalog.mjs";

async function fixture(context) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-session-source-"));
  context.after(async () => { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); await rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, "store"), cwd = path.join(directory, "source"); await mkdir(cwd);
  const clock = Date.parse("2026-10-28T00:00:15Z"), alive = new Set();
  const channels = ["codex", "claude"].map(agentType => ({ id: agentType + "-fixture", name: "Synthetic", agentType,
    host: "example.invalid", model: "synthetic-model", protocol: agentType === "codex" ? "responses" : "messages" }));
  const deps = { installationRoot: path.join(directory, "installation"), now: () => clock,
    baseEnv: { USERPROFILE: path.join(directory, "profile") }, codexQueueAvailable: true,
    isAlive: pid => alive.has(pid), readProcessStartTimes: async () => [],
    listChannels: async ({ agentType }) => channels.filter(channel => channel.agentType === agentType),
    launch: async () => ({ accepted: true, pid: 300001 }), registerAgent: async () => {}, heartbeatAgent: async () => {},
    setAgentStatus: async () => {}, trustApprovalHooks: async () => {}, announce: () => {} };
  const recordFile = terminal => path.join(root, ".runtime", "terminals", terminal.project, terminal.id + ".json");
  const read = terminal => readFile(recordFile(terminal), "utf8").then(JSON.parse);
  const patch = async (terminal, changes) => writeFile(recordFile(terminal), JSON.stringify({ ...await read(terminal), ...changes }));
  const create = async (project, agentType = "codex") => (await createTerminal(root, {
    project, cwd, agentType, channelId: agentType + "-fixture", requestId: randomUUID(), recover: true }, deps)).terminal;
  const session = async (terminal, sessionId) => {
    const record = await read(terminal); let folder;
    if (record.agentType === "codex") folder = path.join(record.homeDirectory, "sessions", "2026", "10", "28");
    else {
      const prepared = await prepareClaudeHistory({ homeDirectory: record.homeDirectory, userHomeDirectory: deps.baseEnv.USERPROFILE });
      folder = path.join(prepared.sharedProjectsDirectory, "synthetic-project");
    }
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, record.agentType === "codex" ? "rollout-" + sessionId + ".jsonl" : sessionId + ".jsonl");
    const entry = record.agentType === "codex" ? { type: "session_meta", payload: { id: sessionId, source: "cli", cwd } }
      : { type: "user", sessionId, cwd, message: { role: "user", content: "Synthetic" } };
    await writeFile(file, JSON.stringify(entry) + "\n");
    await patch(terminal, { nativeSessionId: sessionId, status: "exited" });
    return file;
  };
  const running = async terminal => {
    const runnerPid = 1001 + alive.size, cliPid = runnerPid + 1; alive.add(runnerPid); alive.add(cliPid);
    await patch(terminal, { status: "running", runnerPid, cliPid, lastHeartbeatAt: new Date(clock).toISOString() });
  };
  const stopped = async terminal => {
    const record = await read(terminal); alive.delete(record.runnerPid); alive.delete(record.cliPid);
    await patch(terminal, { status: "exited", runnerPid: null, cliPid: null });
  };
  const clone = async (terminal, project) => {
    const copy = { ...await read(terminal), project, requests: [], revision: 1 };
    await mkdir(path.dirname(recordFile(copy)), { recursive: true }); await writeFile(recordFile(copy), JSON.stringify(copy));
    return copy;
  };
  const operation = async (terminal, action) => {
    const current = (await listTerminals(root, terminal.project, deps)).terminals.find(row => row.id === terminal.id);
    const selected = (await listTerminalSessions(root, { project: terminal.project, terminalId: terminal.id }, deps)).sessions.find(row => row.id === current.nativeSessionId);
    return { project: terminal.project, terminalId: terminal.id, requestId: randomUUID(), action,
      expectedRevision: current.revision, expectedSessionVersion: selected.version, sessionId: selected.id, confirmSessionId: selected.id };
  };
  const nativeOperation = async (terminal, file, action) => {
    let count = 0; const record = await read(terminal);
    deps.resolveHistoryExecutable = async () => ({ path: "synthetic-codex" });
    deps.runHistoryProcess = async ({ args, env }) => {
      count++; assert.equal(env.CODEX_HOME, record.homeDirectory);
      assert.deepEqual(args, [action, record.nativeSessionId, ...(action === "delete" ? ["--force"] : []), "-c", "features.plugins=false"]);
      if (action === "archive") {
        const archived = path.join(record.homeDirectory, "archived_sessions"); await mkdir(archived, { recursive: true });
        await rename(file, path.join(archived, path.basename(file)));
      } else await unlink(file);
      return { exitCode: 0 };
    };
    return () => count;
  };
  return { root, deps, create, read, patch, session, running, stopped, clone, operation, nativeOperation, recordFile };
}

for (const action of ["archive", "delete"]) test(`${action} stays scoped to one physical source despite copied UUIDs`, async context => {
  for (const scenario of ["stopped-codex", "running-codex", "running-claude"]) await context.test(scenario, async nested => {
    const state = await fixture(nested), first = await state.create("first-home");
    const second = await state.create("second-home", scenario === "running-claude" ? "claude" : "codex");
    const sessionId = randomUUID(), firstFile = await state.session(first, sessionId), secondFile = await state.session(second, sessionId);
    if (scenario !== "stopped-codex") await state.running(second);
    const catalog = await listConversations(state.root, { client: "all" }, state.deps);
    const copies = catalog.sessions.filter(row => row.sessionId === sessionId);
    assert.equal(copies.length, 2); assert.notEqual(copies[0].key, copies[1].key);
    const contents = await readFile(secondFile), other = await state.read(second);
    const count = await state.nativeOperation(first, firstFile, action), input = await state.operation(first, action);
    const result = await manageTerminalSession(state.root, input, state.deps);
    assert.equal(result.terminal.recover, false);
    const untouched = await state.read(second);
    assert.deepEqual(await readFile(secondFile), contents);
    assert.equal(untouched.recover, true, "The operation selected one storage identity, not every copied UUID");
    assert.equal(untouched.revision, other.revision); assert.deepEqual(untouched.history, other.history);
    const savedSession = (await listTerminalSessions(state.root, { project: second.project, terminalId: second.id }, state.deps)).sessions.find(row => row.id === sessionId);
    assert.equal(savedSession.state, scenario === "running-claude" ? "shared" : "saved");
    assert.equal((await manageTerminalSession(state.root, input, state.deps)).duplicate, true); assert.equal(count(), 1);
  });
});

for (const agentType of ["codex", "claude"]) test(`a busy physical ${agentType} copy blocks mutation and stopped shared copies close together`, async context => {
  const state = await fixture(context), first = await state.create("owner", agentType), sessionId = randomUUID();
  const file = await state.session(first, sessionId);
  let other;
  if (agentType === "codex") other = await state.clone(first, "same-store");
  else { other = await state.create("shared-store", "claude"); await state.session(other, sessionId); }
  await state.running(other);
  const count = agentType === "codex" ? await state.nativeOperation(first, file, "archive") : () => 0;
  const input = await state.operation(first, "archive");
  await assert.rejects(manageTerminalSession(state.root, input, state.deps), { code: "terminal_busy" });
  assert.equal(count(), 0); assert.equal((await state.read(first)).recover, true);
  await state.stopped(other);
  await assert.rejects(manageTerminalSession(state.root, { ...input, requestId: randomUUID(), expectedSessionVersion: "stale" }, state.deps), { code: "session_conflict" });
  await manageTerminalSession(state.root, input, state.deps);
  assert.equal((await state.read(first)).recover, false); assert.equal((await state.read(other)).recover, false);
  await state.patch(other, { recover: true });
  assert.equal((await manageTerminalSession(state.root, input, state.deps)).duplicate, true);
  assert.equal((await state.read(other)).recover, true, "A completed receipt cannot close a subsequently rearmed guard");
});

for (const agentType of ["codex", "claude"]) test(`a ${agentType} delete retry retains its physical source after native history is gone`, async context => {
  const state = await fixture(context), first = await state.create("delete-owner", agentType), sessionId = randomUUID();
  const file = await state.session(first, sessionId);
  let alias;
  if (agentType === "codex") alias = await state.clone(first, "same-store");
  else { alias = await state.create("shared-store", "claude"); await state.session(alias, sessionId); }
  const unrelated = await state.create("independent-store"); await state.session(unrelated, sessionId);
  const count = agentType === "codex" ? await state.nativeOperation(first, file, "delete") : () => 0;
  const input = await state.operation(first, "delete");
  const originalRename = fs.rename; let failOnce = true;
  fs.rename = async (source, target) => {
    if (failOnce && path.resolve(target) === path.resolve(state.recordFile(alias))) {
      failOnce = false; throw Object.assign(new Error("Synthetic guard-save interruption"), { code: "EIO" });
    }
    return originalRename(source, target);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(manageTerminalSession(state.root, input, state.deps), { code: "EIO" }); }
  finally { fs.rename = originalRename; syncBuiltinESMExports(); }
  await assert.rejects(readFile(file), { code: "ENOENT" });
  const interrupted = await state.read(first), receipt = interrupted.requests.find(request => request.id === input.requestId);
  assert.equal(receipt.sessionStorageDirectory, await realpath(agentType === "codex" ? interrupted.homeDirectory : path.join(interrupted.homeDirectory, "projects")));
  assert.notEqual(receipt.recoveryClosed, true);
  assert.equal((await state.read(alias)).recover, true);
  assert.equal((await manageTerminalSession(state.root, input, state.deps)).duplicate, true); assert.equal(count(), agentType === "codex" ? 1 : 0);
  assert.equal((await state.read(alias)).recover, false); assert.equal((await state.read(unrelated)).recover, true);
  assert.equal((await state.read(first)).requests.find(request => request.id === input.requestId).recoveryClosed, true);
  await state.patch(alias, { recover: true }); await manageTerminalSession(state.root, input, state.deps);
  assert.equal((await state.read(alias)).recover, true);
});
