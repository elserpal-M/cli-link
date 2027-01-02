import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { desktopThreadId, inspectDesktopThread, readDesktopThread } from "../src/desktop-context.mjs";
import { linkTerminalDesktop, readTerminalDesktopContext, queueTerminalDesktop, deliverCodexInbox, listTerminals } from "../src/terminals.mjs";
import { queueCodexMessage } from "../src/codex-queue.mjs";
import { acknowledgeMessage, createTask, readMessages, registerAgent, sendMessage } from "../src/workflow.mjs";
import { createDashboard } from "../src/dashboard.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const terminalId = "33333333-3333-4333-8333-333333333333";
const secondId = "44444444-4444-4444-8444-444444444444";
const message = (role, text, channel) => ({ type: "response_item", payload: { type: "message", role, channel, content: [{ type: "input_text", text }] } });
const recording = (identity, entries) => [{ type: "session_meta", payload: { id: identity } }, ...entries].map(value => JSON.stringify(value)).join("\n") + "\n";
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-context-"));
  t.after(async () => { assert.equal(path.dirname(root), path.normalize(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const desktopHome = path.join(root, "desktop"), sessions = path.join(desktopHome, "sessions", "2026", "09", "24");
  await mkdir(sessions, { recursive: true });
  const file = path.join(sessions, `rollout-2026-09-24T10-00-00-${id}.jsonl`);
  await writeFile(file, recording(id, [message("system", "system-secret"), message("developer", "developer-secret"), message("assistant", "hidden-reasoning", "analysis"),
    { type: "response_item", payload: { type: "function_call_output", output: "private-tool-output" } },
    message("user", "request one"), message("assistant", "answer one", "final"), message("user", "request two"), message("assistant", "answer two", "commentary")]));
  const secondFile = path.join(sessions, `rollout-2026-09-24T10-00-00-${secondId}.jsonl`);
  await writeFile(secondFile, recording(secondId, [message("user", "second source request")]));
  const db = new DatabaseSync(path.join(desktopHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, rollout_path TEXT)");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(id, "Chosen task", "old title", file);
  db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(secondId, "Second task", "old second title", secondFile);
  db.close();
  const project = "fixture";
  const record = { schemaVersion: 1, id: terminalId, project, agentType: "codex", title: "CLI", revision: 1,
    homeDirectory: path.join(root, "cli-home"),
    agentId: `terminal-codex-${terminalId}`, status: "running", runId: other, nativeSessionId: other,
    selectedChannelId: "fixture-channel", model: "fixture-model", autoReceive: false, recover: true,
    autoCompactTokens: 123456, fullAccess: false, permissionMode: "default", sandbox: "workspace-write", approvalPolicy: "on-request", replyToAgentId: "controller-unchanged",
    runnerPid: 1, cliPid: 2, lastHeartbeatAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), history: [], requests: [] };
  const recordFile = path.join(root, ".runtime", "terminals", project, terminalId + ".json");
  await mkdir(path.dirname(recordFile), { recursive: true });
  await mkdir(record.homeDirectory);
  await writeFile(recordFile, JSON.stringify(record));
  const deps = { desktopHome, env: {}, codexQueueAvailable: true, isAlive: () => true, readActivity: async () => null, readCodexTurn: async () => null };
  return { root, project, recordFile, record, file, desktopHome, deps, input: { project, terminalId, threadLink: `codex://threads/${id}`, expectedRevision: 1, requestId: "link-one" } };
}

test("a page of stale reply notices cannot hide later mail from a Codex window", async t => {
  const f = await fixture(t), queued = [];
  f.record.autoReceive = true;
  await writeFile(f.recordFile, JSON.stringify(f.record));
  await registerAgent(f.root, { project: f.project, agentId: "new-controller", agentType: "claude", runtime: "external" });
  const task = await createTask(f.root, { project: f.project, title: "Transferred task", goal: "Synthetic only", replyToAgentId: "new-controller" });
  for (let i = 0; i < 100; i++) await sendMessage(f.root, { project: f.project, taskId: task.id,
    fromAgentId: "bridge-coordinator", toAgentId: f.record.agentId, event: i % 2 ? "question" : "task_updated", body: "Historical notice" });
  const direct = await sendMessage(f.root, { project: f.project, fromAgentId: "new-controller", toAgentId: f.record.agentId, body: "Later direct mail" });
  const deps = { ...f.deps, queueCodexMessage: async (_record, text) => { queued.push(text); return { state: "queued" }; } };
  const input = { project: f.project, terminalId };
  assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "queued");
  assert.equal(queued.length, 1);
  assert.match(queued[0], /Mailbox: 1 unread message/);
  assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "idle");
  assert.equal(queued.length, 1, "the later unread message is not queued twice");
  const history = await readMessages(f.root, { project: f.project, toAgentId: f.record.agentId, taskId: task.id, includeBroadcast: false, limit: 100 });
  assert.equal(history.length, 100);
  assert.ok(history.every(message => message.status === "unread"), "filtering never acknowledges history");
  assert.equal((await readMessages(f.root, { project: f.project, messageIds: [direct.id] }))[0].status, "unread");
});

async function inboxMail(f, count) {
  await registerAgent(f.root, { project: f.project, agentId: f.record.agentId, agentType: "codex", runtime: "external" });
  const file = path.join(f.root, f.project, "workflow-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  // A disposable store with equal timestamps catches timestamp-only pagination too.
  const createdAt = new Date().toISOString();
  state.messages = Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1, id: `mail-${String(index).padStart(3, "0")}`, project: f.project,
    fromAgentId: "desktop-fixture", toAgentId: f.record.agentId, taskId: null,
    status: "unread", kind: "handoff", body: "private handoff body", createdAt,
  }));
  await writeFile(file, JSON.stringify(state));
  f.record.autoReceive = true;
  await writeFile(f.recordFile, JSON.stringify(f.record));
  return state.messages;
}

test("Codex inbox counts a direct handoff once and reserves its receipt before queueing", async t => {
  const f = await fixture(t), [mail] = await inboxMail(f, 1);
  let calls = 0;
  const deps = { ...f.deps, queueCodexMessage: async (_record, prompt) => {
    calls++;
    const saved = JSON.parse(await readFile(f.recordFile, "utf8"));
    assert.deepEqual(saved.codexInbox.deliveries, { [`message:${mail.id}`]: "unconfirmed" });
    assert.match(prompt, /Mailbox: 1 unread message/);
    assert.ok(prompt.includes(`afterCreatedAt=${new Date(Date.parse(mail.createdAt) - 1).toISOString()}`));
    assert.match(prompt, new RegExp(`Message IDs: ${mail.id}\\.`));
    assert.doesNotMatch(prompt, /private handoff body/);
    return { state: "queued" };
  } };
  assert.deepEqual(await deliverCodexInbox(f.root, { project: f.project, terminalId }, deps), { state: "queued", count: 1 });
  assert.equal((await deliverCodexInbox(f.root, { project: f.project, terminalId }, deps)).state, "idle");
  assert.equal(calls, 1);
});

test("Codex inbox pagination reaches all equal-timestamp unread mail without replaying uncertain sends", async t => {
  const f = await fixture(t), mail = await inboxMail(f, 105), sent = [], counts = [], prompts = [];
  const input = { project: f.project, terminalId };
  const deps = { ...f.deps, queueCodexMessage: async (_record, prompt) => {
    const saved = JSON.parse(await readFile(f.recordFile, "utf8"));
    const ids = Object.keys(saved.codexInbox.deliveries).map(key => key.slice(8)).filter(id => !sent.includes(id));
    prompts.push(prompt);
    sent.push(...ids);
    if (sent.length === ids.length) throw new Error("unknown queue outcome");
    return { state: "queued" };
  } };
  for (let pass = 0; pass < 16; pass++) {
    const result = await deliverCodexInbox(f.root, input, { ...deps });
    if (result.count) counts.push(result.count);
  }
  assert.equal(sent.length, mail.length, "unacknowledged earlier notices must not hide later mail");
  assert.equal(new Set(sent).size, mail.length, "a restarted monitor must not repeat queued or uncertain messages");
  assert.equal(counts.reduce((sum, count) => sum + count, 0), mail.length);
  assert.ok(counts.every(count => count > 0 && count <= 8));
  assert.equal(prompts.length, Math.ceil(mail.length / 8));
  for (const prompt of prompts) {
    assert.ok(prompt.includes(`afterCreatedAt=${new Date(Date.parse(mail[0].createdAt) - 1).toISOString()}`));
    assert.doesNotMatch(prompt, /private handoff body/);
  }
  const stored = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(stored.revision, 1);
  assert.equal(stored.runId, f.record.runId);
  assert.equal(stored.nativeSessionId, f.record.nativeSessionId);
  assert.equal(Object.keys(stored.codexInbox.deliveries).length, mail.length);
  for (const item of mail.slice(0, 8)) assert.equal(stored.codexInbox.deliveries[`message:${item.id}`], "unconfirmed");
  const first = await readMessages(f.root, { project: f.project, toAgentId: f.record.agentId, limit: 100 });
  const remaining = await readMessages(f.root, { project: f.project, toAgentId: f.record.agentId, excludeMessageIds: first.map(item => item.id), limit: 100 });
  assert.equal([...first, ...remaining].filter(item => item.status === "unread").length, mail.length);
});

test("Codex inbox receipts outside the first page survive new work and are pruned only after acknowledgement", async t => {
  const f = await fixture(t), mail = await inboxMail(f, 105);
  f.record.codexInbox = { runId: f.record.runId, state: "unconfirmed",
    deliveries: Object.fromEntries(mail.map(item => [`message:${item.id}`, "unconfirmed"])) };
  await writeFile(f.recordFile, JSON.stringify(f.record));
  await createTask(f.root, { project: f.project, taskId: "new-work", title: "New work", goal: "Synthetic only", targetAgentId: f.record.agentId });
  const [assignment] = await readMessages(f.root, { project: f.project, taskId: "new-work", toAgentId: f.record.agentId, includeBroadcast: false });
  const prompts = [];
  const deps = { ...f.deps, queueCodexMessage: async (_record, prompt) => {
    prompts.push(prompt);
    return { state: "queued" };
  } };
  const input = { project: f.project, terminalId };
  // The pending task and its assignment message are two distinct events.
  assert.deepEqual(await deliverCodexInbox(f.root, input, deps), { state: "queued", count: 2 });
  assert.match(prompts[0], /Task new-work/);
  assert.equal(prompts[0].split("Message IDs: ")[1], `${assignment.id}.`);
  assert.doesNotMatch(prompts[0], /mail-\d+|private handoff body/);
  const before = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(before.codexInbox.deliveries[`message:${mail.at(-1).id}`], "unconfirmed");
  for (const item of [mail[0], mail.at(-1)])
    await acknowledgeMessage(f.root, { project: f.project, messageId: item.id, agentId: f.record.agentId });
  assert.equal((await deliverCodexInbox(f.root, input, { ...deps })).state, "idle");
  const after = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(after.codexInbox.deliveries[`message:${mail[0].id}`], undefined);
  assert.equal(after.codexInbox.deliveries[`message:${mail.at(-1).id}`], undefined);
  for (const item of mail.slice(1, -1)) assert.equal(after.codexInbox.deliveries[`message:${item.id}`], "unconfirmed");
  assert.equal(after.revision, 1, "receipt cleanup preserves settings revisions");
  assert.equal(prompts.length, 1);
});

test("accepts exact deep links and IDs, rejects URLs with extra targets or paths", () => {
  assert.equal(desktopThreadId(` codex://threads/${id}/ `), id);
  assert.equal(desktopThreadId(id), id);
  for (const value of [`https://example.com/${id}`, `codex://threads/${id}?target=${other}`, `../../${id}`, null, ""]) assert.throws(() => desktopThreadId(value), { code: "invalid_desktop_link" });
});

test("reads only visible messages, pages backwards, and isolates cursors by thread", async t => {
  const f = await fixture(t);
  assert.equal((await inspectDesktopThread(id, f.deps)).title, "Chosen task");
  const first = await readDesktopThread(id, { limit: 2 }, f.deps);
  assert.deepEqual(first.messages.map(m => m.text), ["request two", "answer two"]);
  const second = await readDesktopThread(id, { cursor: first.nextCursor, limit: 2 }, f.deps);
  assert.deepEqual(second.messages.map(m => m.text), ["request one", "answer one"]);
  assert.equal(second.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /system-secret|developer-secret|hidden-reasoning|private-tool-output/);
  const bad = Buffer.from(JSON.stringify({ threadId: other, recording: path.basename(f.file), before: 1 })).toString("base64url");
  await assert.rejects(readDesktopThread(id, { cursor: bad }, f.deps), { code: "invalid_desktop_cursor" });
});

test("older recording segments are available without reading unrelated malformed files", async t => {
  const f = await fixture(t), folder = path.dirname(f.file);
  await writeFile(path.join(folder, `rollout-2026-09-24T09-00-00-${id}.jsonl`), recording(id, [message("user", "older request")]));
  await writeFile(path.join(folder, `rollout-2026-09-24T08-00-00-${other}.jsonl`), "unrelated private malformed data");
  const page = await readDesktopThread(id, {}, f.deps);
  assert.equal(page.recordingCount, 2);
  const older = await readDesktopThread(id, { cursor: page.nextCursor }, f.deps);
  assert.equal(older.messages[0].text, "older request");
  assert.equal(older.nextCursor, null);
});

test("enforces a text budget and ignores an incomplete trailing write", async t => {
  const f = await fixture(t);
  await writeFile(f.file, recording(id, [message("user", "a".repeat(1800)), message("assistant", "b".repeat(400))]) + '{"unfinished":');
  const page = await readDesktopThread(id, { maxChars: 1000 }, f.deps);
  assert.equal(page.messages.reduce((sum, m) => sum + m.text.length, 0), 1000);
  assert.equal(page.messages[0].truncated, true);
});

test("refuses mismatched metadata and paths outside native history", async t => {
  const f = await fixture(t);
  await writeFile(f.file, recording(other, [message("user", "other-private")]));
  await assert.rejects(inspectDesktopThread(id, f.deps), { code: "desktop_history_unavailable" });
  await assert.rejects(readDesktopThread(id, {}, f.deps), { code: "desktop_history_unavailable" });
  const outside = path.join(f.root, "unrelated.jsonl");
  await writeFile(outside, recording(id, [message("user", "outside-private")]));
  const db = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  db.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(outside, id); db.close();
  await assert.rejects(readDesktopThread(id, {}, f.deps), { code: "desktop_history_unavailable" });
  await assert.rejects(inspectDesktopThread(other, f.deps), { code: "desktop_thread_not_found" });
});

test("live linkage preserves native run/config, is idempotent and stores no transcript", async t => {
  const f = await fixture(t);
  const result = await linkTerminalDesktop(f.root, f.input, f.deps);
  assert.equal(result.terminal.desktopSource.threadId, id);
  assert.deepEqual(result.terminal.desktopSources.map(source => source.threadId), [id]);
  assert.equal(result.terminal.observation.state, "running");
  assert.match(result.terminal.desktopSource.readCommand, /read-desktop-context\.mjs/);
  assert.match(result.terminal.desktopSource.readCommand, new RegExp(`--thread '${id}'`));
  const stored = JSON.parse(await readFile(f.recordFile, "utf8"));
  for (const field of ["runId", "nativeSessionId", "runnerPid", "cliPid", "status"]) assert.equal(stored[field], f.record[field]);
  assert.doesNotMatch(JSON.stringify(stored), /request one|answer one|rollout_path/);
  assert.equal((await linkTerminalDesktop(f.root, f.input, f.deps)).duplicate, true);
  await assert.rejects(linkTerminalDesktop(f.root, { ...f.input, requestId: "new", threadLink: null }, f.deps), { code: "revision_conflict" });
  await linkTerminalDesktop(f.root, { ...f.input, requestId: "unlink", expectedRevision: 2, threadLink: null }, f.deps);
  await assert.rejects(readTerminalDesktopContext(f.root, f.input, f.deps), { code: "desktop_not_linked" });
});

test("multiple Desktop sources add, select and remove metadata without changing the native execution", async t => {
  const f = await fixture(t);
  const mutate = async (input, requestId) => {
    const record = JSON.parse(await readFile(f.recordFile, "utf8"));
    return linkTerminalDesktop(f.root, { project: f.project, terminalId, expectedRevision: record.revision, requestId, ...input }, f.deps);
  };
  await mutate({ threadLink: id }, "add-first");
  const second = await mutate({ action: "link", threadId: secondId }, "add-second");
  assert.deepEqual(second.terminal.desktopSources.map(source => source.threadId), [id, secondId]);
  assert.equal(second.terminal.desktopSource.threadId, secondId);
  const relinked = await mutate({ threadLink: `codex://threads/${id.toUpperCase()}` }, "relink-first");
  assert.deepEqual(relinked.terminal.desktopSources.map(source => source.threadId), [id, secondId]);
  assert.equal(relinked.terminal.desktopSource.threadId, id);
  const selected = await mutate({ action: "select", threadId: secondId }, "select-second");
  assert.equal(selected.action, "desktop_selected");
  assert.equal(selected.terminal.desktopSource.threadId, secondId);
  const preservedDefault = await mutate({ action: "remove", threadId: id }, "remove-first");
  assert.equal(preservedDefault.action, "desktop_removed");
  assert.equal(preservedDefault.terminal.desktopSource.threadId, secondId);
  await mutate({ threadLink: id }, "restore-first");
  const removedDefault = await mutate({ action: "remove", threadId: id }, "remove-default");
  assert.equal(removedDefault.terminal.desktopSource, null);
  assert.deepEqual(removedDefault.terminal.desktopSources.map(source => source.threadId), [secondId]);
  await assert.rejects(readTerminalDesktopContext(f.root, f.input, f.deps), { code: "desktop_not_linked" });
  assert.equal((await readTerminalDesktopContext(f.root, { ...f.input, threadId: secondId }, f.deps)).threadId, secondId);
  await mutate({ action: "select", threadId: secondId }, "select-remaining");
  await mutate({ threadLink: id }, "add-before-legacy-unlink");
  const legacyUnlinked = await mutate({ threadLink: null }, "legacy-unlink");
  assert.equal(legacyUnlinked.action, "desktop_linked");
  assert.equal(legacyUnlinked.terminal.desktopSource, null);
  assert.deepEqual(legacyUnlinked.terminal.desktopSources.map(source => source.threadId), [secondId]);
  const stored = JSON.parse(await readFile(f.recordFile, "utf8"));
  for (const field of ["runId", "nativeSessionId", "runnerPid", "cliPid", "status", "agentId", "replyToAgentId", "selectedChannelId",
    "model", "autoReceive", "recover", "autoCompactTokens", "fullAccess", "permissionMode", "sandbox", "approvalPolicy"]) {
    assert.equal(stored[field], f.record[field], `${field} must not be changed by Desktop association`);
  }
  assert.deepEqual(Object.keys(stored.desktopSources[0]).sort(), ["linkedAt", "threadId", "title"]);
  assert.doesNotMatch(JSON.stringify(stored), /request one|answer one|second source request|rollout_path/);
});

test("legacy single-source records project and read without a write, then normalize on mutation", async t => {
  const f = await fixture(t);
  const legacy = { ...f.record, desktopSource: { threadId: id, title: "Legacy task", linkedAt: "2026-09-24T00:00:00Z", privateContext: "secret-source-metadata" } };
  const original = JSON.stringify(legacy);
  await writeFile(f.recordFile, original);
  const listed = (await listTerminals(f.root, f.project, f.deps)).terminals.find(terminal => terminal.id === terminalId);
  assert.deepEqual(listed.desktopSources.map(source => source.threadId), [id]);
  assert.equal(listed.desktopSource.threadId, id);
  assert.doesNotMatch(JSON.stringify(listed), /secret-source-metadata/);
  assert.equal((await readTerminalDesktopContext(f.root, f.input, f.deps)).threadId, id);
  assert.equal(await readFile(f.recordFile, "utf8"), original, "Legacy reads do not migrate or mutate records");
  const selected = await linkTerminalDesktop(f.root, { project: f.project, terminalId, expectedRevision: 1, requestId: "select-legacy", action: "select", threadId: id }, f.deps);
  assert.equal(selected.action, "desktop_selected");
  const stored = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.deepEqual(stored.desktopSources.map(source => source.threadId), [id]);
  assert.doesNotMatch(JSON.stringify(stored), /secret-source-metadata/);
});

test("source operations keep revision and request ownership and reject unlinked or ambiguous selections", async t => {
  const f = await fixture(t);
  await linkTerminalDesktop(f.root, f.input, f.deps);
  const selected = { project: f.project, terminalId, expectedRevision: 2, requestId: "select-first", action: "select", threadId: id };
  assert.equal((await linkTerminalDesktop(f.root, selected, f.deps)).action, "desktop_selected");
  assert.equal((await linkTerminalDesktop(f.root, selected, f.deps)).duplicate, true);
  await assert.rejects(linkTerminalDesktop(f.root, { ...selected, action: "remove" }, f.deps), { code: "request_conflict" });
  await assert.rejects(linkTerminalDesktop(f.root, { ...selected, requestId: "stale-selection" }, f.deps), { code: "revision_conflict" });
  for (const action of ["select", "remove"]) {
    await assert.rejects(linkTerminalDesktop(f.root, { ...selected, expectedRevision: 3, requestId: `${action}-unknown`, action, threadId: secondId }, f.deps), { code: "desktop_not_linked" });
    await assert.rejects(linkTerminalDesktop(f.root, { ...selected, expectedRevision: 3, requestId: `${action}-settings`, action, autoReceive: true }, f.deps), { code: "invalid_request" });
  }
  for (const patch of [{ action: "unsupported" }, { action: null }, { threadId: "not-a-thread" }, { threadId: id, threadLink: secondId, action: "link" }]) {
    await assert.rejects(linkTerminalDesktop(f.root, { ...selected, expectedRevision: 3, requestId: "invalid-selection", ...patch }, f.deps), { code: "invalid_request" });
  }
  await assert.rejects(readTerminalDesktopContext(f.root, { ...f.input, threadId: secondId }, f.deps), { code: "desktop_not_linked" });
  assert.equal(JSON.parse(await readFile(f.recordFile, "utf8")).revision, 3);
});

test("commands and queued takeover context remain bound to their source when the default changes", async t => {
  const f = await fixture(t);
  const linked = await linkTerminalDesktop(f.root, f.input, f.deps);
  const firstCommand = linked.terminal.desktopSource.readCommand;
  const prompts = [];
  const deps = { ...f.deps, queueCodexMessage: async (record, prompt) => { prompts.push(prompt); return { state: "queued" }; } };
  const queueInput = { project: f.project, terminalId, expectedRevision: 2, requestId: "takeover-first" };
  await queueTerminalDesktop(f.root, queueInput, deps);
  const afterQueue = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(afterQueue.requests.at(-1).threadId, id);
  const second = await linkTerminalDesktop(f.root, { project: f.project, terminalId, expectedRevision: afterQueue.revision,
    requestId: "add-second", threadLink: secondId }, f.deps);
  assert.equal(second.terminal.desktopSource.threadId, secondId);
  assert.match(firstCommand, new RegExp(`--thread '${id}'`));
  assert.match(prompts[0], new RegExp(`threadId=${id}`));
  assert.match(prompts[0], new RegExp(`--thread '${id}'`));
  assert.doesNotMatch(prompts[0], new RegExp(secondId));
  assert.equal((await readTerminalDesktopContext(f.root, { ...f.input, threadId: id }, f.deps)).threadId, id);
  assert.equal((await readTerminalDesktopContext(f.root, f.input, f.deps)).threadId, secondId);
  assert.equal((await queueTerminalDesktop(f.root, queueInput, deps)).duplicate, true);
  assert.equal(prompts.length, 1, "Retrying an old delivery after switching source must not queue again");
  await queueTerminalDesktop(f.root, { ...queueInput, requestId: "explicit-first", expectedRevision: second.terminal.revision, threadId: id }, deps);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], new RegExp(`threadId=${id}`));
  assert.doesNotMatch(prompts[1], new RegExp(secondId));
  const afterExplicit = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(afterExplicit.desktopSource.threadId, secondId, "Reading or queuing another source does not select it");
  const removed = await linkTerminalDesktop(f.root, { project: f.project, terminalId, expectedRevision: afterExplicit.revision,
    requestId: "remove-first", action: "remove", threadId: id }, f.deps);
  await assert.rejects(readTerminalDesktopContext(f.root, { ...f.input, threadId: id }, f.deps), { code: "desktop_not_linked" });
  await assert.rejects(queueTerminalDesktop(f.root, { ...queueInput, requestId: "removed-first", expectedRevision: removed.terminal.revision, threadId: id }, deps), { code: "desktop_not_linked" });
  assert.equal(prompts.length, 2);
});

test("the MCP reader cannot select another window or an obsolete run", async t => {
  const f = await fixture(t);
  await linkTerminalDesktop(f.root, f.input, f.deps);
  const env = { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: f.project, KELIVO_BRIDGE_TERMINAL_ID: terminalId,
    KELIVO_BRIDGE_AGENT_ID: f.record.agentId, KELIVO_BRIDGE_RUN_ID: other };
  const deps = { ...f.deps, env, requireIdentity: true };
  assert.equal((await readTerminalDesktopContext(f.root, f.input, deps)).threadId, id);
  assert.equal((await readTerminalDesktopContext(f.root, f.input, { ...f.deps, env: { KELIVO_BRIDGE_RUN_ID: other } })).threadId, id);
  for (const patch of [{ KELIVO_BRIDGE_RUN_ID: id }, { KELIVO_BRIDGE_CHILD_ID: id }, { KELIVO_BRIDGE_AGENT_ID: "other" }, { KELIVO_BRIDGE_TERMINAL_ID: id }, { KELIVO_BRIDGE_ROOT: path.join(f.root, "elsewhere") }]) {
    await assert.rejects(readTerminalDesktopContext(f.root, f.input, { ...deps, env: { ...env, ...patch } }), { code: "terminal_identity_unconfirmed" });
    await assert.rejects(readTerminalDesktopContext(f.root, { ...f.input, threadId: id }, { ...deps, env: { ...env, ...patch } }), { code: "terminal_identity_unconfirmed" });
  }
});

test("dashboard link mutation requires local control token and projects only link metadata", async t => {
  let dashboard;
  t.after(() => dashboard?.listening && new Promise(resolve => dashboard.close(resolve)));
  const f = await fixture(t);
  const service = { desktop: async (root, input) => {
    const result = await linkTerminalDesktop(root, input, f.deps);
    for (const source of [result.terminal.desktopSource, ...result.terminal.desktopSources].filter(Boolean)) {
      source.privateTranscript = "secret-source-metadata";
    }
    return result;
  } };
  dashboard = createDashboard({ root: f.root, project: f.project, terminalService: service,
    desktopWakeService: { monitor: () => ({ close() {} }) } });
  await new Promise(resolve => dashboard.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${dashboard.address().port}`;
  const api = origin + `/api/terminals/${terminalId}/desktop`;
  const body = JSON.stringify(f.input);
  const rejected = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body });
  assert.equal(rejected.status, 403);
  const session = await fetch(origin + "/api/session").then(r => r.json());
  const post = input => fetch(api, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "X-Bridge-Token": session.controlToken }, body: JSON.stringify(input) });
  const { terminalId: ignored, ...input } = f.input;
  const saved = await post(input);
  assert.equal(saved.status, 202);
  const value = await saved.json();
  assert.equal(value.terminal.desktopSource.threadId, id);
  assert.deepEqual(value.terminal.desktopSources.map(source => source.threadId), [id]);
  assert.doesNotMatch(JSON.stringify(value), /request one|answer one|pipePath|rollout_path|secret-source-metadata|privateTranscript/);
  const selection = { project: f.project, expectedRevision: 2, requestId: "select-api", action: "select", threadId: id };
  for (const patch of [{ action: "unsupported" }, { threadId: "invalid" }, { autoReceive: true }]) {
    const response = await post({ ...selection, ...patch });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).errorCode, "invalid_terminal_request");
  }
  for (const action of ["select", "remove"]) {
    const response = await post({ ...selection, action, threadId: secondId });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, "desktop_not_linked");
  }
  const stale = await post({ ...selection, expectedRevision: 1 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).errorCode, "terminal_revision_conflict");
  const selectedResponse = await post(selection);
  assert.equal(selectedResponse.status, 202);
  const selected = await selectedResponse.json();
  assert.equal(selected.action, "desktop_selected");
  assert.equal(selected.terminal.desktopSource.threadId, id);
  const addedResponse = await post({ project: f.project, expectedRevision: selected.terminal.revision, requestId: "add-second-api", action: "link", threadId: secondId });
  assert.equal(addedResponse.status, 202);
  const added = await addedResponse.json();
  assert.equal(added.terminal.desktopSource.threadId, secondId);
  assert.deepEqual(added.terminal.desktopSources.map(source => source.threadId), [id, secondId]);
  assert.doesNotMatch(JSON.stringify(added), /secret-source-metadata|privateTranscript/);
  const removedResponse = await post({ ...selection, expectedRevision: added.terminal.revision, requestId: "remove-api", action: "remove", threadId: secondId });
  assert.equal(removedResponse.status, 202);
  const removed = await removedResponse.json();
  assert.equal(removed.action, "desktop_removed");
  assert.equal(removed.terminal.desktopSource, null);
  assert.deepEqual(removed.terminal.desktopSources.map(source => source.threadId), [id]);
  const repeated = await post(selection);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).duplicate, true);
});

test("native takeover queues once and keeps an uncertain delivery instead of replaying it", async t => {
  const f = await fixture(t);
  await linkTerminalDesktop(f.root, f.input, f.deps);
  let calls = 0;
  const input = { project: f.project, terminalId, expectedRevision: 2, requestId: "queue-one" };
  const deps = { ...f.deps, queueCodexMessage: async (record, prompt) => {
    calls++;
    const saved = JSON.parse(await readFile(f.recordFile, "utf8"));
    assert.equal(saved.requests.at(-1).action, "desktop_queue_unconfirmed");
    assert.equal(record.nativeSessionId, other);
    assert.match(prompt, new RegExp(id));
    assert.doesNotMatch(prompt, /request one|answer one/);
    return { state: "queued" };
  } };
  assert.equal((await queueTerminalDesktop(f.root, input, deps)).action, "desktop_queued");
  assert.equal((await queueTerminalDesktop(f.root, input, deps)).duplicate, true);
  assert.equal(calls, 1);
  const revision = JSON.parse(await readFile(f.recordFile, "utf8")).revision;
  const uncertain = { ...input, expectedRevision: revision, requestId: "queue-two" };
  const failedDeps = { ...deps, queueCodexMessage: async () => { calls++; throw new Error("private raw error"); } };
  assert.equal((await queueTerminalDesktop(f.root, uncertain, failedDeps)).action, "desktop_queue_unconfirmed");
  assert.equal((await queueTerminalDesktop(f.root, uncertain, failedDeps)).duplicate, true);
  assert.equal(calls, 2);
});

test("automatic Codex inbox is opt-in, targets only its work, and survives monitor restarts", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.project, agentId: f.record.agentId, agentType: "codex", runtime: "external" });
  await createTask(f.root, { project: f.project, taskId: "own-task", title: "own", goal: "private goal", targetAgentId: f.record.agentId });
  await createTask(f.root, { project: f.project, taskId: "unassigned-task", title: "other", goal: "other private goal" });
  await registerAgent(f.root, { project: f.project, agentId: "desktop", agentType: "codex", runtime: "desktop" });
  const direct = await sendMessage(f.root, { project: f.project, fromAgentId: "desktop", toAgentId: f.record.agentId, kind: "handoff", body: "private handoff without task" });
  await sendMessage(f.root, { project: f.project, fromAgentId: "desktop", kind: "status", body: "broadcast must not wake this CLI" });
  let calls = 0;
  const deps = { ...f.deps, queueCodexMessage: async (record, prompt) => {
    calls++; assert.match(prompt, /own-task/); assert.ok(prompt.includes(direct.id));
    assert.ok(prompt.includes(`cli_link_read_messages(toAgentId=${record.agentId})`));
    assert.doesNotMatch(prompt, /unassigned-task|private goal|private handoff|broadcast/); return { state: "queued" };
  } };
  const input = { project: f.project, terminalId };
  assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "inactive");
  await linkTerminalDesktop(f.root, { ...f.input, autoReceive: true }, f.deps);
  assert.equal((await deliverCodexInbox(f.root, input, deps)).state, "queued");
  assert.equal((await deliverCodexInbox(f.root, input, { ...deps })).state, "idle");
  assert.equal(calls, 1);
  const stored = JSON.parse(await readFile(f.recordFile, "utf8"));
  assert.equal(stored.runId, other);
  assert.equal(stored.revision, 2, "monitor receipts must not invalidate a user's settings draft");
  assert.doesNotMatch(JSON.stringify(stored), /private goal/);
});

test("queue invocation uses the original CLI home and exact native ID without Desktop credentials", async t => {
  const f = await fixture(t), exe = path.join(f.root, "codex.exe");
  await writeFile(exe, "fixture");
  const record = { ...f.record, cwd: f.root, homeDirectory: path.join(f.root, "cli-home") };
  const result = await queueCodexMessage(record, "Read assigned work", { codexQueueAvailable: true,
    baseEnv: { KELIVO_BRIDGE_CODEX_BIN: exe, USERPROFILE: f.root, CODEX_THREAD_ID: id, OPENAI_API_KEY: "private-desktop-key", CODEX_HOME: "wrong-home" },
    runQueueProcess: async request => {
      assert.deepEqual(request.args, ["queue", "--thread", other, "--message", "Read assigned work", "-c", "features.plugins=false"]);
      assert.equal(request.env.CODEX_HOME, record.homeDirectory);
      assert.equal(request.env.CODEX_THREAD_ID, undefined);
      assert.equal(request.env.OPENAI_API_KEY, undefined);
      return { code: "ok", exitCode: 0 };
    } });
  assert.equal(result.state, "queued");
});
