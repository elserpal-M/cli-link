import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prepareClaudeHistory } from "../src/claude-history.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { listTerminals, manageTerminalSession } from "../src/terminals.mjs";
import { acknowledgeMessage, claimTask, createTask, registerAgent, sendMessage, updateTask } from "../src/workflow.mjs";

async function fixture(t, agentType, state = "not_started") {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "window-removal-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(cwd)), path.resolve(os.tmpdir()));
    return rm(cwd, { recursive: true, force: true });
  });
  const root = path.join(cwd, "store"), project = "windows", id = randomUUID(), agentId = `terminal-${id}`;
  const installationRoot = path.join(cwd, "installation"), homeDirectory = path.join(installationRoot, "homes", "terminals", id);
  const userHomeDirectory = path.join(cwd, "profile"), nativeSessionId = state === "not_started" ? null : randomUUID();
  const record = { schemaVersion: 1, project, id, agentType, agentId, nativeSessionId, title: "Window", revision: 3,
    installationRoot, homeDirectory, cwd, status: "exited", history: [], requests: [], runId: randomUUID(), createdAt: new Date().toISOString() };
  const base = path.join(root, ".runtime", "terminals", project, id);
  const save = async patch => writeFile(base + ".json", JSON.stringify(Object.assign(record, patch)));
  await mkdir(path.dirname(base), { recursive: true });
  await save({});
  const deps = { baseEnv: { USERPROFILE: userHomeDirectory }, isAlive: () => false, readProcessStartTimes: async () => [],
    readActivity: async () => null, codexQueueAvailable: false, runHistoryProcess: () => assert.fail("Unexpected native command") };
  const input = { project, terminalId: id, action: "remove_window", requestId: randomUUID(), expectedRevision: record.revision };
  const remove = changes => manageTerminalSession(root, { ...input, ...changes }, deps);
  const list = async () => (await listTerminals(root, project, deps)).terminals[0];
  let file, content;
  if (agentType === "antigravity") {
    // Keep a neighbouring conversation even when this window never started.
    file = path.join(homeDirectory, ".gemini", "antigravity-cli", "conversations", (nativeSessionId ?? randomUUID()) + ".db");
    content = "native database fixture";
  } else if (agentType === "claude") {
    const folder = state === "unshared" ? path.join(homeDirectory, "projects")
      : (await prepareClaudeHistory({ homeDirectory, userHomeDirectory })).sharedProjectsDirectory;
    file = path.join(folder, "project", (nativeSessionId ?? randomUUID()) + ".jsonl");
    content = JSON.stringify({ type: "user", sessionId: nativeSessionId, cwd, message: { role: "user", content: "Fixture" } }) + "\n";
  } else {
    const folder = state === "archived" ? "archived_sessions" : "sessions/2026/01/01";
    file = path.join(homeDirectory, folder, `rollout-${nativeSessionId ?? randomUUID()}.jsonl`);
    content = JSON.stringify({ type: "session_meta", payload: { id: nativeSessionId, source: "cli", cwd } }) + "\n";
  }
  await mkdir(path.dirname(file), { recursive: true });
  if (agentType === "antigravity" || !["missing", "not_started"].includes(state)) await writeFile(file, content);
  return { root, record, deps, input, list, remove, save, base, file, content };
}

for (const [agentType, states] of [["claude", ["missing", "not_started", "unshared"]],
  ["codex", ["missing", "not_started"]], ["antigravity", ["saved", "not_started"]]]) {
  for (const state of states) test(`${agentType} ${state}: only the window record is removed and the receipt replays`, async t => {
    const f = await fixture(t, agentType, state);
    if (state === "not_started") await f.save({ status: "created" });
    const card = await f.list();
    assert.equal(card.session.state, state);
    assert.equal(card.canRemoveWindow, true);
    const result = await f.remove();
    assert.equal(result.action, "window_removed");
    assert.equal(result.windowRemoved, true);
    assert.equal(result.duplicate, false);
    assert.equal(result.terminal.id, f.record.id);
    assert.equal(await f.list(), undefined);
    await assert.rejects(readFile(f.base + ".json"), { code: "ENOENT" });
    const receipt = JSON.parse(await readFile(f.base + ".deleted"));
    assert.equal(receipt.requestId, f.input.requestId);
    assert.ok(receipt.fingerprint);
    assert.deepEqual(receipt.terminal, result.terminal);
    assert.deepEqual(await f.remove(), { ...result, duplicate: true });
    await assert.rejects(f.remove({ expectedRevision: 4 }), { code: "request_conflict" });
    await assert.rejects(f.remove({ requestId: randomUUID() }), { code: "terminal_not_found" });
    if (agentType === "antigravity" || state === "unshared") assert.equal(await readFile(f.file, "utf8"), f.content);
  });
}

for (const [agentType, state] of [["claude", "shared"], ["codex", "saved"], ["codex", "archived"]]) {
  test(`${agentType} ${state}: the native delete path is required`, async t => {
    const f = await fixture(t, agentType, state);
    const card = await f.list();
    assert.equal(card.session.state, state);
    assert.equal(card.canRemoveWindow, false);
    await assert.rejects(f.remove(), { code: "window_has_session", sessionOperationNotApplied: true });
    assert.equal(await readFile(f.file, "utf8"), f.content);
    await assert.rejects(readFile(f.base + ".deleted"), { code: "ENOENT" });
    assert.equal((await f.list()).canManageSession, true);
  });
}

test("card-level permanent deletion removes every registered Claude conversation and replays the receipt", async t => {
  const f = await fixture(t, "claude", "shared");
  const previousId = randomUUID();
  const previousFile = path.join(path.dirname(f.file), previousId + ".jsonl");
  const previousContent = JSON.stringify({ type: "user", sessionId: previousId, cwd: f.record.cwd,
    message: { role: "user", content: "Older window-owned conversation" } }) + "\n";
  await writeFile(previousFile, previousContent);
  f.record.previousNativeSessionIds = [previousId];
  await f.save({});
  const card = await f.list();
  const input = { ...f.input, action: "delete", sessionId: f.record.nativeSessionId,
    confirmSessionId: f.record.nativeSessionId, expectedSessionVersion: card.session.version, deleteWindow: true };

  const first = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(first.windowRemoved, true);
  assert.equal(first.action, "session_deleted");
  assert.deepEqual((await listTerminals(f.root, f.record.project, f.deps)).terminals, []);
  await assert.rejects(readFile(f.base + ".json"), { code: "ENOENT" });
  await assert.rejects(readFile(f.file), { code: "ENOENT" });
  await assert.rejects(readFile(previousFile), { code: "ENOENT" });
  assert.deepEqual(await manageTerminalSession(f.root, input, f.deps), { ...first, duplicate: true });
});

test("card-level permanent deletion keeps older history when unfinished work still uses the window", async t => {
  const f = await fixture(t, "claude", "shared");
  const previousId = randomUUID();
  const previousFile = path.join(path.dirname(f.file), previousId + ".jsonl");
  const previousContent = JSON.stringify({ type: "user", sessionId: previousId, cwd: f.record.cwd,
    message: { role: "user", content: "Older window-owned conversation" } }) + "\n";
  await writeFile(previousFile, previousContent);
  f.record.previousNativeSessionIds = [previousId];
  await f.save({});
  await registerAgent(f.root, { project: f.record.project, agentId: f.record.agentId, agentType: "claude", runtime: "external" });
  await createTask(f.root, { project: f.record.project, cwd: f.record.cwd, title: "Keep this window", goal: "Wait for this result",
    targetAgentId: f.record.agentId });
  const card = await f.list();
  const input = { ...f.input, action: "delete", sessionId: f.record.nativeSessionId,
    confirmSessionId: f.record.nativeSessionId, expectedSessionVersion: card.session.version, deleteWindow: true };

  const first = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(first.windowRemoved, undefined);
  assert.equal(first.windowKeptReason, "window_in_use");
  await assert.rejects(readFile(f.file), { code: "ENOENT" }, "the explicitly selected current conversation is deleted");
  assert.equal(await readFile(previousFile, "utf8"), previousContent, "older history remains while linked work is unfinished");
  assert.equal(JSON.parse(await readFile(f.base + ".json", "utf8")).id, f.record.id);
  const retry = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.windowKeptReason, "window_in_use");
  assert.equal(await readFile(previousFile, "utf8"), previousContent);
});

test("unacknowledged mail and a busy shared copy keep the card actionable until a fresh confirmation", async t => {
  const f = await fixture(t, "claude", "shared");
  const { nativeSessionId, project, agentId } = f.record, older = randomUUID();
  const file = path.join(path.dirname(f.file), older + ".jsonl");
  await writeFile(file, JSON.stringify({ type: "user", sessionId: older, cwd: f.record.cwd, message: { role: "user", content: "Earlier" } }) + "\n");
  await f.save({ previousNativeSessionIds: [older] });
  const alias = { ...f.record, id: randomUUID(), agentId: "alias", nativeSessionId: older, recover: true, status: "launch_unknown" };
  const aliasFile = path.join(path.dirname(f.base), alias.id + ".json");
  await writeFile(aliasFile, JSON.stringify(alias));
  const message = await sendMessage(f.root, { project, fromAgentId: "sender", toAgentId: agentId, body: "Pending message" });
  const card = (await listTerminals(f.root, project, f.deps)).terminals.find(item => item.id === f.record.id);
  const input = { action: "delete", sessionId: nativeSessionId, confirmSessionId: nativeSessionId,
    expectedSessionVersion: card.session.version, deleteWindow: true };
  const first = await f.remove(input);
  assert.equal(first.windowKeptReason, "window_in_use");
  await acknowledgeMessage(f.root, { project, agentId, messageId: message.id });
  assert.equal((await f.remove(input)).windowKeptReason, "window_in_use");
  const clean = terminal => f.remove({ ...input, expectedRevision: terminal.revision, expectedSessionVersion: undefined, requestId: randomUUID() });
  const blocked = await clean(first.terminal);
  assert.equal(blocked.windowKeptReason, "copy_in_use");
  assert.equal(blocked.terminal.canRemoveDeletedWindow, true);
  assert.ok(await readFile(file));
  await writeFile(aliasFile, JSON.stringify({ ...alias, status: "exited" }));
  assert.equal((await clean(blocked.terminal)).windowRemoved, true);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(aliasFile)).recover, false);
});

test("card-level deletion never claims unrelated shared Claude history", async t => {
  const f = await fixture(t, "claude", "shared");
  const unrelatedId = randomUUID();
  const unrelatedFile = path.join(path.dirname(f.file), unrelatedId + ".jsonl");
  const unrelatedContent = JSON.stringify({ type: "user", sessionId: unrelatedId, cwd: f.record.cwd,
    message: { role: "user", content: "Not registered to this window" } }) + "\n";
  await writeFile(unrelatedFile, unrelatedContent);
  const card = await f.list();
  const input = { ...f.input, action: "delete", sessionId: f.record.nativeSessionId,
    confirmSessionId: f.record.nativeSessionId, expectedSessionVersion: card.session.version, deleteWindow: true };

  const first = await manageTerminalSession(f.root, input, f.deps);
  assert.equal(first.windowRemoved, true);
  assert.equal(await readFile(unrelatedFile, "utf8"), unrelatedContent);
});

test("concurrent removals of a legacy record without a session ID share one exact receipt", async t => {
  const f = await fixture(t, "codex");
  await f.save({ nativeSessionId: undefined });
  const outcomes = await Promise.all([f.remove(), f.remove()]);
  const first = outcomes.find(result => !result.duplicate);
  assert.equal(first.action, "window_removed");
  assert.deepEqual(outcomes.find(result => result.duplicate), { ...first, duplicate: true });
  const sessionId = randomUUID();
  await assert.rejects(f.remove({ action: "delete", sessionId, confirmSessionId: sessionId, removeEmptyWindow: true }),
    { code: "request_conflict" });
});

test("an unreadable native history is not evidence that a conversation is missing", async t => {
  const f = await fixture(t, "claude", "shared");
  f.deps.readHistoryDirectory = async () => { throw new Error("History unavailable"); };
  const card = await f.list();
  assert.equal(card.session.state, "unavailable");
  assert.equal(card.canRemoveWindow, false);
  await assert.rejects(f.remove(), { code: "session_unavailable" });
  assert.equal(await readFile(f.file, "utf8"), f.content);
  await assert.rejects(readFile(f.base + ".deleted"), { code: "ENOENT" });
});

test("removal rechecks native storage after a missing conversation reappears", async t => {
  const f = await fixture(t, "claude", "missing");
  assert.equal((await f.list()).canRemoveWindow, true);
  await writeFile(f.file, f.content);
  await assert.rejects(f.remove(), { code: "window_has_session" });
  assert.equal(await readFile(f.file, "utf8"), f.content);
});

test("running, starting and unconfirmed windows cannot be removed", async t => {
  const f = await fixture(t, "antigravity", "saved");
  f.deps.isAlive = () => true;
  for (const status of ["running", "starting", "launch_unknown"]) {
    await f.save({ status, runnerPid: status === "launch_unknown" ? null : 101, cliPid: status === "running" ? 102 : null,
      lastHeartbeatAt: new Date().toISOString() });
    const card = await f.list();
    assert.equal(card.observation.state, status === "launch_unknown" ? "unknown" : status);
    assert.equal(card.canRemoveWindow, false);
    await assert.rejects(f.remove(), { code: "terminal_busy", sessionOperationNotApplied: true });
  }
  assert.equal(await readFile(f.file, "utf8"), f.content);
});

test("invalid requests, stale revisions and background windows cannot remove a record", async t => {
  const f = await fixture(t, "codex");
  for (const change of [{ requestId: "" }, { removeEmptyWindow: true }, { sessionId: randomUUID() }, { confirmSessionId: randomUUID() }])
    await assert.rejects(f.remove(change), { code: "invalid_request" });
  for (const expectedRevision of [undefined, "3", 2]) await assert.rejects(f.remove({ expectedRevision }), { code: "revision_conflict" });
  await f.save({ kind: "background" });
  assert.equal((await f.list()).canRemoveWindow, false);
  await assert.rejects(f.remove(), { code: "session_unavailable" });
  await assert.rejects(readFile(f.base + ".deleted"), { code: "ENOENT" });
});

for (const role of ["targetAgentId", "replyToAgentId", "assignee"]) {
  test(`unfinished work blocks removal for the ${role}`, async t => {
    const f = await fixture(t, "claude");
    const { project, agentId, agentType, cwd } = f.record;
    await registerAgent(f.root, { project, agentId, agentType, runtime: "external" });
    const task = await createTask(f.root, { project, cwd, title: "Work", goal: "Keep work", ...(role === "assignee" ? {} : { [role]: agentId }) });
    const claim = role === "assignee" && await claimTask(f.root, { project, agentId, taskId: task.id, expectedRevision: task.revision });
    await assert.rejects(f.remove(), { code: "window_in_use", sessionOperationNotApplied: true });
    await assert.rejects(readFile(f.base + ".deleted"), { code: "ENOENT" });
    assert.equal((await f.list()).revision, f.record.revision);
    if (claim) {
      await updateTask(f.root, { project, agentId, taskId: task.id, expectedRevision: claim.revision, status: "completed", summary: "Finished" });
      const history = path.join(f.root, project, "workflow-state.json"), before = await readFile(history);
      assert.equal((await f.remove()).windowRemoved, true);
      assert.deepEqual(await readFile(history), before);
    }
  });
}

test("dashboard exposes the capability, rejects unread mail, then confirms and replays removal", async t => {
  const f = await fixture(t, "antigravity", "saved");
  const { project, agentId, id } = f.record;
  const message = await sendMessage(f.root, { project, fromAgentId: "controller", toAgentId: agentId, body: "Fixture" });
  const terminalService = { monitor: () => ({ close() {} }), list: async () => ({ terminals: [await f.list()] }),
    session: (root, input) => manageTerminalSession(root, input, f.deps) };
  const server = createDashboard({ root: f.root, project, terminalService });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const listing = await (await fetch(origin + "/api/terminals")).json();
  assert.equal(listing.terminals[0].canRemoveWindow, true);
  const session = await (await fetch(origin + "/api/session")).json();
  const post = () => fetch(`${origin}/api/terminals/${id}/session`, { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken },
    body: JSON.stringify({ project, requestId: f.input.requestId, action: "remove_window", expectedRevision: f.record.revision }) });
  const refused = await post();
  assert.equal(refused.status, 409);
  const error = await refused.json();
  assert.equal(error.errorCode, "window_in_use");
  assert.equal(error.sessionOperationNotApplied, true);
  await acknowledgeMessage(f.root, { project, agentId, messageId: message.id });
  for (const status of [202, 200]) {
    const response = await post();
    assert.equal(response.status, status);
    const result = await response.json();
    assert.equal(result.action, "window_removed");
    assert.equal(result.windowRemoved, true);
    assert.equal(result.duplicate, status === 200);
    assert.equal(result.terminal.canRemoveWindow, false);
  }
  assert.equal(await readFile(f.file, "utf8"), f.content);
});
