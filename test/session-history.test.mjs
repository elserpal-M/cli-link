import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listCodexHistory, listCodexSessions, inspectCodexSession, manageCodexSession } from "../src/codex-history.mjs";
import { listTerminalSessions, listTerminals, manageTerminalSession, openTerminal } from "../src/terminals.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { acknowledgeMessage, createTask, registerAgent, sendMessage } from "../src/workflow.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-history-"));
  t.after(() => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); return rm(directory, { recursive: true, force: true }); });
  const id = randomUUID(), nativeSessionId = randomUUID(), root = path.join(directory, "store"), installationRoot = path.join(directory, "installation");
  const record = { schemaVersion: 1, id, nativeSessionId, agentType: "codex", project: "history", agentId: "history-agent", title: "History fixture",
    homeDirectory: path.join(installationRoot, "homes", "terminals", id), installationRoot, cwd: directory, revision: 1,
    status: "exited", history: [{ event: "cli_started" }], requests: [], runId: randomUUID(), createdAt: new Date().toISOString() };
  const recordFile = path.join(root, ".runtime/terminals/history", id + ".json");
  await mkdir(path.dirname(recordFile), { recursive: true });
  const save = () => writeFile(recordFile, JSON.stringify(record)); await save();
  const file = path.join(record.homeDirectory, "sessions/2026/09/24", `rollout-2026-09-24T12-00-00-${nativeSessionId}.jsonl`);
  await mkdir(path.dirname(file), { recursive: true });
  const header = { type: "session_meta", payload: { id: nativeSessionId, source: "cli", cwd: directory } };
  await writeFile(file, JSON.stringify(header) + "\n");
  const calls = [], launches = [];
  const deps = { readActivity: async () => null, isAlive: () => false, codexQueueAvailable: false,
    baseEnv: { USERPROFILE: path.join(directory, "profile"), OPENAI_API_KEY: "must-not-forward" },
    resolveHistoryExecutable: async () => ({ path: "fixture-codex" }),
    launch: async value => { launches.push(value); return { accepted: true, pid: 1234 }; },
    runHistoryProcess: async input => {
      calls.push(input);
      const session = (await listCodexSessions(record)).find(session => session.id === input.args[1]);
      if (input.args[0] === "delete") for (const item of session.files) await unlink(item.file);
      else for (const item of session.files) {
        const destination = path.join(record.homeDirectory, input.args[0] === "archive" ? "archived_sessions" : "sessions/2026/09/24", path.basename(item.file));
        await mkdir(path.dirname(destination), { recursive: true }); await rename(item.file, destination);
      }
      return { exitCode: 0, code: "ok" };
    } };
  const list = extra => listTerminalSessions(root, { project: record.project, terminalId: id, ...extra }, deps);
  const input = async (action, extra = {}) => ({ project: record.project, terminalId: id, requestId: randomUUID(),
    expectedRevision: JSON.parse(await readFile(recordFile)).revision, action, sessionId: nativeSessionId,
    expectedSessionVersion: (await list()).sessions.find(session => session.id === nativeSessionId)?.version, ...extra });
  return { directory, root, record, recordFile, file, save, deps, calls, launches, list, input };
}

test("deleting the last conversation removes the window from discovery and replays the exact receipt", async t => {
  const f = await fixture(t);
  const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId, removeEmptyWindow: true });
  const keep = path.join(f.record.cwd, "keep-project.txt");
  await writeFile(keep, "keep");
  const first = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(first.windowRemoved, true);
  assert.equal(first.terminal.id, f.record.id);
  assert.equal(first.terminal.nativeSessionId, f.record.nativeSessionId);
  assert.deepEqual((await listTerminals(f.root, f.record.project, f.deps)).terminals, []);
  await assert.rejects(readFile(f.recordFile), { code: "ENOENT" });
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  assert.equal(await readFile(keep, "utf8"), "keep");
  const retry = await manageTerminalSession(f.root, input, f.deps);
  assert.deepEqual(retry, { ...first, duplicate: true });
  assert.equal(f.calls.length, 1);
  await assert.rejects(manageTerminalSession(f.root, { ...input, expectedRevision: input.expectedRevision + 1 }, f.deps), { code: "request_conflict" });
});

test("an earlier confirmed deletion can remove its empty card without invoking native deletion again", async t => {
  const f = await fixture(t);
  const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId });
  const old = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(old.terminal.canRemoveDeletedWindow, true);
  const cleanup = { ...input, expectedSessionVersion: undefined, expectedRevision: old.terminal.revision,
    requestId: randomUUID(), removeEmptyWindow: true };
  assert.equal((await manageTerminalSession(f.root, cleanup, f.deps)).windowRemoved, true);
  assert.equal(f.calls.length, 1);
});

test("deletion keeps a window that has other native history or unfinished assigned work", async t => {
  for (const reason of ["history", "work"]) {
    const f = await fixture(t);
    let sibling;
    if (reason === "history") {
      const id = randomUUID();
      sibling = path.join(path.dirname(f.file), `rollout-sibling-${id}.jsonl`);
      await writeFile(sibling, JSON.stringify({ type: "session_meta", payload: { id, source: "cli", cwd: f.directory } }) + "\n");
    } else {
      await registerAgent(f.root, { project: f.record.project, agentId: f.record.agentId, agentType: "codex", runtime: "external" });
      await createTask(f.root, { project: f.record.project, taskId: "keep", title: "Keep", goal: "Keep",
        cwd: f.record.cwd, targetAgentId: f.record.agentId });
    }
    const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId, removeEmptyWindow: true });
    const result = await manageTerminalSession(f.root, input, f.deps);
    assert.equal(result.action, "session_deleted");
    assert.notEqual(result.windowRemoved, true);
    assert.equal(JSON.parse(await readFile(f.recordFile)).id, f.record.id);
    if (sibling) assert.match(await readFile(sibling, "utf8"), /session_meta/);
  }
});

test("a card cleans a deleted current session's saved and archived history once, even with concurrent retries", async t => {
  const f = await fixture(t), { nativeSessionId } = f.record;
  const older = [randomUUID(), randomUUID()];
  for (const [index, id] of older.entries()) {
    const folder = index ? path.join(f.record.homeDirectory, "archived_sessions") : path.dirname(f.file);
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, `rollout-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, source: "cli", cwd: f.directory } }) + "\n");
  }
  const single = await f.input("delete", { confirmSessionId: nativeSessionId, removeEmptyWindow: true });
  const first = await manageTerminalSession(f.root, single, f.deps);
  assert.equal(first.windowKeptReason, "owned_sessions");
  assert.equal(first.terminal.canRemoveDeletedWindow, true);
  assert.deepEqual((await f.list()).sessions.map(item => item.id).sort(), older.slice().sort());
  const card = await f.input("delete", { confirmSessionId: nativeSessionId, deleteWindow: true, requestId: "d".repeat(128) });
  const native = f.deps.runHistoryProcess, receiptIds = new Set();
  f.deps.runHistoryProcess = async input => {
    const child = JSON.parse(await readFile(f.recordFile)).requests.at(-1);
    assert.equal(child.action, "session_pending");
    assert.equal(child.nativeSessionId, input.args[1]);
    assert.ok(child.id.length <= 128);
    receiptIds.add(child.id);
    return native(input);
  };
  const replies = await Promise.all([1, 2].map(() => manageTerminalSession(f.root, card, f.deps)));
  assert.ok(replies.every(reply => reply.windowRemoved));
  assert.deepEqual(replies.map(reply => reply.duplicate).sort(), [false, true]);
  assert.equal(receiptIds.size, 2);
  assert.equal(f.calls.length, 3);
  await assert.rejects(readFile(f.recordFile), { code: "ENOENT" });
  await assert.rejects(manageTerminalSession(f.root, { ...card, deleteWindow: undefined, removeEmptyWindow: true }, f.deps), { code: "request_conflict" });
});

test("card deletion is scoped to the current conversation and cannot replace a history selection", async t => {
  const f = await fixture(t), id = randomUUID();
  await writeFile(path.join(path.dirname(f.file), `rollout-${id}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id, source: "cli" } }) + "\n");
  const older = (await f.list()).sessions.find(item => item.id === id);
  const input = await f.input("delete", { confirmSessionId: id, sessionId: id, expectedSessionVersion: older.version, deleteWindow: true });
  await assert.rejects(manageTerminalSession(f.root, input, f.deps), { code: "session_conflict", sessionOperationNotApplied: true });
  await assert.rejects(manageTerminalSession(f.root, { ...input, removeEmptyWindow: true }, f.deps), { code: "invalid_request" });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.list()).sessions.length, 2);
});

test("a confirmed card deletion never expands to newly discovered or replaced history", async t => {
  const f = await fixture(t), id = randomUUID();
  const older = path.join(path.dirname(f.file), `rollout-${id}.jsonl`);
  const header = JSON.stringify({ type: "session_meta", payload: { id, source: "cli" } }) + "\n";
  await writeFile(older, header);
  const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId, deleteWindow: true });
  const native = f.deps.runHistoryProcess;
  f.deps.runHistoryProcess = async request => {
    const result = await native(request);
    if (request.args[1] === f.record.nativeSessionId) await appendFile(older, "{}\n");
    return result;
  };
  const reply = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(reply.windowKeptReason, "history_changed");
  assert.equal((await manageTerminalSession(f.root, input, f.deps)).windowKeptReason, "history_changed");
  assert.equal(await readFile(older, "utf8"), header + "{}\n");
  assert.equal(f.calls.length, 1);
});

test("a retry after outstanding mail is acknowledged keeps the original window decision", async t => {
  const f = await fixture(t);
  const { project, agentId, nativeSessionId } = f.record;
  const message = await sendMessage(f.root, { project, fromAgentId: "controller", toAgentId: agentId, body: "Fixture" });
  const input = await f.input("delete", { confirmSessionId: nativeSessionId, removeEmptyWindow: true });
  const first = await manageTerminalSession(f.root, input, f.deps);
  assert.notEqual(first.windowRemoved, true);
  await acknowledgeMessage(f.root, { project, agentId, messageId: message.id });
  const replay = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(replay.duplicate, true);
  assert.notEqual(replay.windowRemoved, true);
  const fresh = await f.input("delete", { confirmSessionId: nativeSessionId, removeEmptyWindow: true });
  assert.equal((await manageTerminalSession(f.root, fresh, f.deps)).windowRemoved, true);
  assert.equal(f.calls.length, 1);
});

test("a window awaiting a delegated task result is kept before its first message arrives", async t => {
  const f = await fixture(t);
  const { project, agentId, nativeSessionId, cwd } = f.record;
  await registerAgent(f.root, { project, agentId, agentType: "codex", runtime: "external" });
  await createTask(f.root, { project, taskId: "reply", title: "Reply", goal: "Reply", cwd, replyToAgentId: agentId });
  const input = await f.input("delete", { confirmSessionId: nativeSessionId, removeEmptyWindow: true });
  assert.notEqual((await manageTerminalSession(f.root, input, f.deps)).windowRemoved, true);
  assert.equal(JSON.parse(await readFile(f.recordFile)).agentId, agentId);
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
});

test("cleanup of a legacy empty card requires the same run, session and physical history directory", async t => {
  for (const mismatch of ["runId", "nativeSessionId", "sessionStorageDirectory"]) {
    const f = await fixture(t);
    const deletion = await f.input("delete", { confirmSessionId: f.record.nativeSessionId });
    await manageTerminalSession(f.root, deletion, f.deps);
    const record = JSON.parse(await readFile(f.recordFile));
    record.requests[0][mismatch] = mismatch === "sessionStorageDirectory" ? f.directory : randomUUID();
    await writeFile(f.recordFile, JSON.stringify(record));
    const cleanup = await f.input("delete", { confirmSessionId: f.record.nativeSessionId, removeEmptyWindow: true });
    await assert.rejects(manageTerminalSession(f.root, cleanup, f.deps), {
      code: mismatch === "sessionStorageDirectory" ? "session_conflict" : "session_unavailable", sessionOperationNotApplied: true,
    });
    assert.deepEqual(JSON.parse(await readFile(f.recordFile)), record);
    assert.equal(f.calls.length, 1);
  }
});

test("Codex history lists only owned CLI recordings and previews bounded visible messages", async t => {
  const f = await fixture(t);
  const lines = [];
  for (let i = 0; i < 31; i++) lines.push({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `visible ${i}` }] } });
  lines.push({ type: "response_item", payload: { type: "message", role: "assistant", channel: "analysis", content: [{ type: "output_text", text: "HIDDEN_REASONING" }] } },
    { type: "response_item", payload: { type: "function_call_output", output: "PRIVATE_TOOL_OUTPUT" } });
  await appendFile(f.file, lines.map(JSON.stringify).join("\n") + "\n");
  const desktop = path.join(path.dirname(f.file), `rollout-desktop-${randomUUID()}.jsonl`);
  await writeFile(desktop, JSON.stringify({ type: "session_meta", payload: { id: randomUUID(), source: "vscode" } }) + "\n");
  const listing = await f.list(); assert.equal(listing.sessions.length, 1); assert.equal(listing.canManage, true);
  assert.doesNotMatch(JSON.stringify(listing), /visible|HIDDEN|PRIVATE|homeDirectory|files/);
  const page = await f.list({ sessionId: f.record.nativeSessionId });
  assert.equal(page.messages.length, 20); assert.equal(page.nextBefore, 11);
  assert.doesNotMatch(JSON.stringify(page), /HIDDEN|PRIVATE/);
  const earlier = await f.list({ sessionId: f.record.nativeSessionId, before: page.nextBefore });
  assert.equal(earlier.messages.length, 11); assert.equal(earlier.nextBefore, null);
  await assert.rejects(f.list({ sessionId: randomUUID() }), { code: "session_unavailable" });
});

test("controlled TUI history accepts only this window's recorded IDs and workspace across restarts", async t => {
  const f = await fixture(t), id = f.record.nativeSessionId, foreign = randomUUID();
  const header = (sessionId, cwd = f.record.cwd) => JSON.stringify({ type: "session_meta", payload: { id: sessionId, source: "vscode", cwd } }) + "\n";
  await writeFile(f.file, header(id));
  await writeFile(path.join(path.dirname(f.file), `rollout-foreign-${foreign}.jsonl`), header(foreign));
  assert.equal((await inspectCodexSession(f.record)).state, "missing");
  f.record.nativeControlEnabled = true;
  f.record.nativeControl = { state: "ready", runId: f.record.runId, id: randomUUID(), pid: 1234 };
  assert.equal((await inspectCodexSession(f.record)).state, "saved");
  assert.deepEqual((await listCodexSessions(f.record)).map(row => row.id), [id]);
  assert.deepEqual(await listCodexHistory(f.record.homeDirectory), [], "generic CLI catalog cannot admit Desktop sources");
  f.record.nativeControl.runId = randomUUID();
  assert.equal((await inspectCodexSession(f.record)).state, "missing", "a different live run grants no provenance");
  f.record.nativeControlEnabled = false; f.record.nativeControl.state = "closed";
  f.record.controlledNativeSessionIds = [id];
  assert.equal((await inspectCodexSession(f.record)).state, "saved", "saved provenance survives an ordinary reopen");
  await writeFile(f.file, header(id, path.join(f.directory, "other-workspace")));
  assert.equal((await inspectCodexSession(f.record)).state, "missing");
  await writeFile(f.file, header(id)); await f.save();
  const listed = await f.list();
  const session = listed.sessions.find(row => row.id === id);
  const reopened = await openTerminal(f.root, { project: f.record.project, terminalId: f.record.id, expectedRevision: 1,
    requestId: "resume-controlled-history", sessionId: id, expectedSessionVersion: session.version }, f.deps);
  assert.equal(reopened.terminal.nativeSessionId, id);
  assert.deepEqual(f.launches[0].controlledNativeSessionIds, [id]);
  assert.equal(f.launches[0].nativeControlEnabled, false);
});

test("window cards skip the optional Codex title index while history keeps current titles and versions", async t => {
  const f = await fixture(t);
  const database = new DatabaseSync(path.join(f.record.homeDirectory, "state_5.sqlite"));
  try {
    database.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT)");
    database.prepare("INSERT INTO threads (id, title, name) VALUES (?, ?, ?)").run(f.record.nativeSessionId, "Old title", "Manual conversation name");
    const full = (await listCodexSessions(f.record))[0];
    const light = (await listCodexSessions(f.record, { includeTitles: false }))[0];
    assert.equal(full.title, "Manual conversation name");
    assert.equal(light.title, null);
    assert.equal(light.version, full.version);
    assert.deepEqual(light.files, full.files);
    const card = (await listTerminals(f.root, f.record.project, f.deps)).terminals[0];
    assert.equal(card.title, f.record.title);
    assert.equal(card.session.state, "saved");
    assert.equal(card.session.version, full.version);
    assert.equal(card.session.title, null);
    database.prepare("UPDATE threads SET name = ? WHERE id = ?").run("New native name", f.record.nativeSessionId);
    assert.equal((await f.list()).sessions[0].title, "New native name");
  } finally { database.close(); }
});

test("window client scope excludes other clients before reading history and activity", async t => {
  const f = await fixture(t), claudeId = randomUUID(), inspected = [];
  const claude = { ...f.record, id: claudeId, nativeSessionId: null, agentType: "claude", agentId: "other-client", title: "Other client" };
  await writeFile(path.join(path.dirname(f.recordFile), claudeId + ".json"), JSON.stringify(claude));
  const deps = { ...f.deps, readActivity: async record => { inspected.push(record.agentType); return null; } };
  const scoped = await listTerminals(f.root, f.record.project, deps, { client: "codex" });
  assert.deepEqual(scoped.terminals.map(row => row.agentType), ["codex"]);
  assert.deepEqual(inspected, ["codex"]);
  inspected.length = 0;
  assert.deepEqual((await listTerminals(f.root, null, deps, { client: "desktop" })).terminals, []);
  assert.deepEqual(inspected, []);
  await assert.rejects(listTerminals(f.root, null, deps, { client: "unknown" }), { code: "invalid_request" });
  assert.equal((await listTerminals(f.root, f.record.project, deps)).terminals.length, 2);
});

test("archive, restore and confirmed delete use the isolated home and retry without deleting twice", async t => {
  const f = await fixture(t);
  const archived = await manageTerminalSession(f.root, await f.input("archive"), f.deps);
  assert.equal(archived.terminal.session.state, "archived"); assert.equal(archived.terminal.canOpen, false);
  await manageTerminalSession(f.root, await f.input("restore"), f.deps);
  assert.equal((await f.list()).sessions[0].state, "saved");
  const deletion = await f.input("delete", { confirmSessionId: f.record.nativeSessionId });
  const result = await manageTerminalSession(f.root, deletion, f.deps);
  assert.equal(result.action, "session_deleted"); assert.equal(result.terminal.requiresNewSession, true);
  assert.equal((await f.list()).sessions.length, 0);
  assert.equal((await manageTerminalSession(f.root, deletion, f.deps)).duplicate, true);
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.at(-1).args, ["delete", f.record.nativeSessionId, "--force", "-c", "features.plugins=false"]);
  assert.equal(f.calls.at(-1).env.CODEX_HOME, f.record.homeDirectory);
  assert.equal(f.calls.at(-1).env.OPENAI_API_KEY, undefined);
});

test("delete rejects absent confirmation, stale versions, foreign IDs and live/unknown writers", async t => {
  const f = await fixture(t);
  await assert.rejects(manageTerminalSession(f.root, await f.input("delete"), f.deps), { code: "delete_confirmation_required" });
  const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId });
  await appendFile(f.file, "\n");
  await assert.rejects(manageTerminalSession(f.root, input, f.deps), { code: "session_conflict" });
  const foreign = randomUUID();
  await assert.rejects(manageTerminalSession(f.root, await f.input("delete", { sessionId: foreign, confirmSessionId: foreign }), f.deps), { code: "session_unavailable" });
  f.record.status = "running"; f.record.runnerPid = 100; f.record.cliPid = 101; f.record.lastHeartbeatAt = new Date().toISOString(); await f.save();
  await assert.rejects(manageTerminalSession(f.root, await f.input("delete", { confirmSessionId: f.record.nativeSessionId }), { ...f.deps, isAlive: () => true }), { code: "terminal_busy" });
  f.record.status = "launch_unknown"; f.record.runnerPid = null; await f.save();
  await assert.rejects(manageTerminalSession(f.root, await f.input("archive"), f.deps), { code: "terminal_busy" });
  assert.equal(f.calls.length, 0);
});

test("Codex history refuses redirected homes before invoking a native command", async t => {
  const f = await fixture(t);
  await assert.rejects(listCodexSessions({ ...f.record, homeDirectory: path.join(f.directory, ".codex") }), { code: "invalid_session" });
  const moved = f.record.homeDirectory + "-outside"; await rename(f.record.homeDirectory, moved);
  await symlink(moved, f.record.homeDirectory, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(manageCodexSession(f.record, { sessionId: f.record.nativeSessionId, action: "delete", expectedVersion: "old" }, f.deps), { code: "invalid_session" });
  assert.equal(f.calls.length, 0);
});

test("resuming a selected prior session keeps its exact identity", async t => {
  const f = await fixture(t), previous = randomUUID();
  const file = path.join(path.dirname(f.file), `rollout-previous-${previous}.jsonl`);
  await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: previous, source: "cli" } }) + "\n");
  f.record.previousNativeSessionIds = [previous]; await f.save();
  const session = (await f.list()).sessions.find(session => session.id === previous);
  const result = await openTerminal(f.root, { project: f.record.project, terminalId: f.record.id, expectedRevision: 1,
    requestId: "resume-previous", sessionId: previous, expectedSessionVersion: session.version }, f.deps);
  assert.equal(result.terminal.nativeSessionId, previous); assert.equal(f.launches[0].nativeSessionId, previous);
});

test("history HTTP routes keep explicit project scope and require local authorization for deletion", async t => {
  const f = await fixture(t);
  const seen = [];
  const service = { monitor: () => ({ close() {} }), history: async (root, input) => { seen.push(input); return listTerminalSessions(root, input, f.deps); },
    session: (root, input) => manageTerminalSession(root, input, f.deps) };
  const server = createDashboard({ root: f.root, project: "different", terminalService: service });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const route = `/api/terminals/${f.record.id}`;
  const listing = await fetch(url + route + "/sessions?project=history");
  assert.equal(listing.status, 200); assert.equal(seen[0].project, "history");
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = await f.input("delete", { confirmSessionId: f.record.nativeSessionId }); delete input.terminalId;
  const post = headers => fetch(url + route + "/session", { method: "POST", headers, body: JSON.stringify(input) });
  assert.equal((await post({ Origin: url, "Content-Type": "application/json" })).status, 403);
  assert.equal((await post({ Origin: url, "Content-Type": "application/json", "X-Bridge-Token": token })).status, 202);
  assert.equal((await f.list()).sessions.length, 0);
});
