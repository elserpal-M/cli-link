import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listCodexSessions } from "../src/codex-history.mjs";
import { prepareClaudeHistory } from "../src/claude-history.mjs";
import { readSessionPreview } from "../src/session-preview.mjs";
import { preflightProjectRename } from "../src/project-rename-preflight.mjs";
import { transformConversationOperation } from "../src/project-shared-transform.mjs";
import { manageTerminalSession } from "../src/terminals.mjs";
import { listConversations, previewConversation, manageConversations, readConversationOperation } from "../src/session-catalog.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "conversation-catalog-"));
  t.after(() => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); return rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, "store"), profile = path.join(directory, "profile"), installationRoot = path.join(directory, "installation");
  const records = [], calls = [];
  const deps = { baseEnv: { USERPROFILE: profile, OPENAI_API_KEY: "NOT_FORWARDED" }, isAlive: () => false,
    readActivity: async () => null, codexQueueAvailable: false,
    resolveHistoryExecutable: async () => ({ path: "synthetic-codex" }),
    runHistoryProcess: async input => {
      calls.push(input);
      const record = records.find(record => record.homeDirectory === input.env.CODEX_HOME);
      const session = (await listCodexSessions(record)).find(session => session.id === input.args[1]);
      for (const item of session.files) {
        if (input.args[0] === "delete") await unlink(item.file);
        else {
          const destination = path.join(record.homeDirectory, input.args[0] === "archive" ? "archived_sessions" : "sessions", path.basename(item.file));
          await mkdir(path.dirname(destination), { recursive: true }); await rename(item.file, destination);
        }
      }
      return { exitCode: 0 };
    } };
  const save = async record => {
    const file = path.join(root, ".runtime", "terminals", record.project, record.id + ".json");
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(record)); return file;
  };
  const terminal = async (agentType, project = "catalog") => {
    const id = randomUUID();
    const record = { schemaVersion: 1, id, project, agentType, nativeSessionId: randomUUID(), agentId: "agent-" + id,
      title: project + " " + agentType, cwd: directory, installationRoot, homeDirectory: path.join(installationRoot, "homes", "terminals", id),
      status: "exited", revision: 1, history: [], requests: [], runId: randomUUID(), createdAt: new Date().toISOString() };
    records.push(record); await save(record); return record;
  };
  const codexFile = async (home, id = randomUUID(), source = "cli", cwd = directory) => {
    const file = path.join(home, "sessions", `rollout-${id}.jsonl`);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, [
      { type: "session_meta", payload: { id, source, cwd } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "VISIBLE_PRIVATE_MESSAGE" }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", channel: "analysis", content: [{ type: "output_text", text: "HIDDEN_REASONING" }] } },
      { type: "response_item", payload: { type: "function_call_output", output: "HIDDEN_TOOL_RESULT" } },
    ].map(JSON.stringify).join("\n") + "\n");
    return { id, file };
  };
  const codex = await terminal("codex");
  const a = await codexFile(codex.homeDirectory, codex.nativeSessionId), b = await codexFile(codex.homeDirectory);
  const claude = await terminal("claude");
  const shared = await prepareClaudeHistory({ homeDirectory: claude.homeDirectory, userHomeDirectory: profile });
  const claudeFile = async (id = randomUUID(), archived = false) => {
    const file = path.join(shared.sharedProjectsDirectory, "demo", id + ".jsonl" + (archived ? ".bridge-archive" : ""));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, [
      { type: "user", sessionId: id, cwd: directory, message: { role: "user", content: "VISIBLE_PRIVATE_MESSAGE" } },
      { type: "assistant", sessionId: id, message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_REASONING" }, { type: "text", text: "Visible answer" }, { type: "tool_use", input: { secret: "HIDDEN_TOOL_INPUT" } }] } },
      { type: "custom-title", sessionId: id, customTitle: archived ? "Older archived external" : "Shared conversation" },
    ].map(JSON.stringify).join("\n") + "\n");
    return { id, file };
  };
  const c = await claudeFile(claude.nativeSessionId);
  const external = await codexFile(path.join(profile, ".codex"), randomUUID(), "exec", "external-search-needle");
  const archived = await claudeFile(randomUUID(), true);
  await codexFile(path.join(profile, ".codex"), randomUUID(), "vscode");
  const list = input => listConversations(root, input, deps);
  const targets = async ids => (await list({ limit: 100 })).sessions.filter(row => ids.includes(row.sessionId)).map(row => row.target);
  const batch = async (action, ids) => ({ action, requestId: randomUUID(), targets: await targets(ids), ...(action === "delete" ? { confirmation: "DELETE_CONVERSATIONS" } : {}) });
  return { directory, root, profile, deps, records, calls, save, terminal, codexFile, claudeFile, codex, claude, a, b, c, external, archived, list, targets, batch };
}

test("catalog deduplicates shared native storage, separates external CLI from Desktop and never lists body text", async t => {
  const f = await fixture(t);
  const rows = await f.list();
  assert.equal(rows.incomplete, false); assert.equal(rows.total, 5);
  assert.equal(rows.sessions.filter(row => row.sessionId === f.c.id).length, 1);
  const shared = rows.sessions.find(row => row.sessionId === f.c.id);
  assert.equal(shared.origin, "panel"); assert.equal(shared.canManage, true); assert.equal(shared.current, true);
  assert.equal(shared.windows[0].agentId, f.claude.agentId);
  const external = rows.sessions.find(row => row.sessionId === f.external.id);
  assert.equal(external.origin, "external"); assert.equal(external.blockedReason, "external_session_unverified"); assert.equal(external.target, null);
  assert.doesNotMatch(JSON.stringify(rows), /VISIBLE_PRIVATE|HIDDEN_|\.jsonl|homeDirectory|sourceDirectory|files/);
});

test("metadata search precedes pagination and state, client, window and project filters retain accurate totals", async t => {
  const f = await fixture(t);
  const first = await f.list({ limit: 2 }), second = await f.list({ limit: 2, offset: first.nextOffset }), last = await f.list({ limit: 2, offset: second.nextOffset });
  assert.equal(first.total, 5); assert.equal(new Set([...first.sessions, ...second.sessions, ...last.sessions].map(row => row.key)).size, 5); assert.equal(last.nextOffset, null);
  assert.equal((await f.list({ query: "external-search-needle", limit: 1 })).sessions[0].sessionId, f.external.id);
  assert.equal((await f.list({ state: "archived" })).sessions[0].sessionId, f.archived.id);
  assert.equal((await f.list({ client: "codex", origin: "panel" })).total, 2);
  assert.equal((await f.list({ terminalId: f.claude.id })).total, 1);
  assert.equal((await f.list({ project: "other" })).total, 0);
  assert.equal((await f.list({ project: "other" })).totalAvailable, 5);
  assert.equal((await f.list({ client: "codex", origin: "panel" })).totalAvailable, 3);
  const claude = await f.list({ client: "claude" });
  assert.equal(claude.totalAvailable, 2);
  assert.ok(claude.sources.every(source => source.client === "claude"));
  await assert.rejects(f.list({ limit: 101 }), { code: "invalid_session_catalog" });
});

test("previews for both clients use opaque resolved identity, omit reasoning and reject stale versions", async t => {
  const f = await fixture(t);
  for (const id of [f.a.id, f.external.id, f.c.id, f.archived.id]) {
    const row = (await f.list()).sessions.find(row => row.sessionId === id);
    const preview = await previewConversation(f.root, { key: row.key, version: row.version }, f.deps);
    assert.match(JSON.stringify(preview), /VISIBLE_PRIVATE_MESSAGE/); assert.doesNotMatch(JSON.stringify(preview), /HIDDEN_/);
  }
  const row = (await f.list()).sessions.find(row => row.sessionId === f.a.id);
  await appendFile(f.a.file, "\n");
  await assert.rejects(previewConversation(f.root, { key: row.key, version: row.version }, f.deps), { code: "session_conflict" });
  await assert.rejects(previewConversation(f.root, { key: "../outside", version: "1" }, f.deps), { code: "invalid_session_catalog" });
});

test("listed previews revalidate only their native source without observing other windows", async t => {
  const f = await fixture(t);
  for (const [index, record] of [f.codex, f.claude].entries()) { record.runnerPid = 12340 + index; await f.save(record); }
  const rows = (await f.list()).sessions;
  let observations = 0;
  f.deps.isAlive = () => { observations++; return false; };
  for (const id of [f.a.id, f.c.id, f.external.id, f.archived.id]) {
    const row = rows.find(row => row.sessionId === id);
    const preview = await previewConversation(f.root, { key: row.key, version: row.version }, f.deps);
    assert.match(JSON.stringify(preview), /VISIBLE_PRIVATE_MESSAGE/);
  }
  assert.equal(observations, 0);
});

test("a cold opaque preview still discovers its source without a persisted index", async t => {
  const f = await fixture(t), session = (await listCodexSessions(f.codex)).find(row => row.id === f.a.id);
  const directory = process.platform === "win32" ? f.codex.homeDirectory.toLowerCase() : f.codex.homeDirectory;
  const key = createHash("sha256").update(JSON.stringify(["codex", directory, session.id.toLowerCase()])).digest("hex");
  const preview = await previewConversation(f.root, { key, version: session.version }, f.deps);
  assert.equal(preview.sessionId, f.a.id);
  assert.match(JSON.stringify(preview), /VISIBLE_PRIVATE_MESSAGE/);
});

test("a cached Codex source cannot outlive its registration or a replaced home directory", async t => {
  const f = await fixture(t), row = (await f.list()).sessions.find(row => row.sessionId === f.a.id);
  const registration = await f.save(f.codex);
  await unlink(registration);
  await assert.rejects(previewConversation(f.root, { key: row.key, version: row.version }, f.deps), { code: "session_conflict" });
  await f.save(f.codex);
  const original = await readFile(f.a.file, "utf8");
  await rename(f.codex.homeDirectory, f.codex.homeDirectory + "-original");
  await mkdir(path.dirname(f.a.file), { recursive: true }); await writeFile(f.a.file, original);
  await assert.rejects(previewConversation(f.root, { key: row.key, version: row.version }, f.deps), { code: "session_conflict" });
});

test("cached preview source disappearance and Claude configuration redirection fail closed", async t => {
  const f = await fixture(t), rows = (await f.list()).sessions;
  const codex = rows.find(row => row.sessionId === f.a.id), claude = rows.find(row => row.sessionId === f.c.id);
  await unlink(f.a.file);
  await assert.rejects(previewConversation(f.root, { key: codex.key, version: codex.version }, f.deps), { code: "session_conflict" });
  const settings = path.join(f.profile, ".cc-switch", "settings.json");
  await mkdir(path.dirname(settings), { recursive: true }); await writeFile(settings, JSON.stringify({ claudeConfigDir: path.join(f.directory, "other-claude") }));
  await assert.rejects(previewConversation(f.root, { key: claude.key, version: claude.version }, f.deps), { code: "session_conflict" });
});

test("preview checks the exact source again after reading, including new Codex parts and Claude duplicate states", async t => {
  const f = await fixture(t);
  for (const [id, change] of [[f.a.id, async () => {
    const added = path.join(path.dirname(f.a.file), `rollout-extra-${f.a.id}.jsonl`);
    await writeFile(added, await readFile(f.a.file));
  }], [f.c.id, () => f.claudeFile(f.c.id, true)]]) {
    const row = (await f.list()).sessions.find(row => row.sessionId === id);
    const deps = { ...f.deps, readSessionPreview: async (...args) => { const result = await readSessionPreview(...args); await change(); return result; } };
    await assert.rejects(previewConversation(f.root, { key: row.key, version: row.version }, deps), { code: "session_conflict" });
  }
});

test("an unrelated conversation changing during preview does not invalidate the selected file", async t => {
  const f = await fixture(t), row = (await f.list()).sessions.find(row => row.sessionId === f.a.id);
  const deps = { ...f.deps, readSessionPreview: async (...args) => {
    const result = await readSessionPreview(...args); await appendFile(f.b.file, "\n"); return result;
  } };
  assert.equal((await previewConversation(f.root, { key: row.key, version: row.version }, deps)).sessionId, f.a.id);
});

test("fixed batches update multiple sessions in one terminal and replay without changing newly discovered rows", async t => {
  const f = await fixture(t), batch = await f.batch("archive", [f.a.id, f.b.id]);
  const result = await manageConversations(f.root, batch, f.deps);
  assert.equal(result.state, "completed"); assert.equal(result.done, 2); assert.equal(f.calls.length, 2);
  const added = await f.codexFile(f.codex.homeDirectory);
  assert.deepEqual(await manageConversations(f.root, batch, f.deps), result); assert.equal(f.calls.length, 2);
  assert.equal((await f.list()).sessions.find(row => row.sessionId === added.id).state, "saved");
  assert.deepEqual(await readConversationOperation(f.root, batch.requestId), result);
  await assert.rejects(manageConversations(f.root, { ...batch, targets: batch.targets.slice(0, 1) }, f.deps), { code: "request_conflict" });
  const restored = await manageConversations(f.root, await f.batch("restore", [f.a.id, f.b.id]), f.deps);
  assert.equal(restored.done, 2);
});

test("batch deletion keeps unselected history and removes the window only after the last selection", async t => {
  const f = await fixture(t);
  for (const [id, remaining] of [[f.a.id, f.b.id], [f.b.id, null]]) {
    const batch = await f.batch("delete", [id]);
    const result = await manageConversations(f.root, batch, f.deps);
    assert.equal(result.done, 1);
    assert.deepEqual(await manageConversations(f.root, batch, f.deps), result);
    const sessions = (await f.list()).sessions;
    assert.equal(sessions.some(row => row.sessionId === id), false);
    if (remaining) assert.ok(sessions.some(row => row.sessionId === remaining && row.target.terminalId === f.codex.id));
  }
  assert.equal(f.calls.length, 2);
  await assert.rejects(readFile(path.join(f.root, ".runtime", "terminals", f.codex.project, f.codex.id + ".json")), { code: "ENOENT" });
});

test("a completed cross-project batch survives consecutive project renames and replays its saved result", async t => {
  const f = await fixture(t), other = await f.terminal("codex", "other");
  const c = await f.codexFile(other.homeDirectory, other.nativeSessionId);
  const batch = await f.batch("archive", [f.a.id, f.b.id, c.id]);
  const result = await manageConversations(f.root, batch, f.deps);
  assert.equal(result.state, "completed");
  assert.equal(result.done, 3);
  assert.equal(f.calls.length, 3);

  const location = ".runtime/conversation-operations", directory = path.join(f.root, location);
  const fileName = batch.requestId + ".json", file = path.join(directory, fileName);
  const original = await readFile(file), entries = await readdir(directory);
  const source = JSON.parse(original), snapshot = structuredClone(source);
  const change = { fromProject: "catalog", toProject: "renamed", fileName };
  const inspected = await preflightProjectRename(f.root, change);
  assert.deepEqual(inspected.shared, [{ location, count: 1 }]);
  assert.deepEqual(inspected.blockers, []);
  const serialized = JSON.stringify(inspected);
  for (const value of [batch.requestId, source.fingerprint, f.a.id, f.b.id, c.id, f.codex.id, other.id, "VISIBLE_PRIVATE_MESSAGE"])
    assert.ok(!serialized.includes(value), "preflight must expose only the shared location and count");
  assert.deepEqual(await readFile(file), original);
  assert.deepEqual(await readdir(directory), entries);

  for (const corrupt of [
    receipt => { receipt.fingerprint = "0".repeat(64); },
    receipt => { receipt.items[0].invocation.project = "unrelated"; },
    receipt => { delete receipt.revisions[`catalog:${f.codex.id}`]; },
  ]) {
    const receipt = structuredClone(source);
    corrupt(receipt);
    assert.throws(() => transformConversationOperation(receipt, change), { code: "invalid_project_state" });
  }
  assert.throws(() => transformConversationOperation(source, { ...change, fileName: "wrong.json" }), { code: "invalid_project_state" });
  assert.throws(() => transformConversationOperation(source, { ...change, toProject: "other" }), { code: "target_project_exists" });

  const first = transformConversationOperation(source, change);
  assert.equal(first.count, 1);
  assert.notEqual(first.receipt.fingerprint, source.fingerprint);
  const second = transformConversationOperation(first.receipt, { ...change, fromProject: "renamed", toProject: "new-project" });
  assert.equal(second.count, 1);
  assert.notEqual(second.receipt.fingerprint, first.receipt.fingerprint);
  assert.deepEqual(source, snapshot);
  assert.deepEqual(second.receipt, {
    ...source, fingerprint: second.receipt.fingerprint,
    items: source.items.map(item => item.target.project !== "catalog" ? item : {
      ...item, target: { ...item.target, project: "new-project" }, invocation: { ...item.invocation, project: "new-project" },
    }),
    revisions: { [`other:${other.id}`]: source.revisions[`other:${other.id}`],
      [`new-project:${f.codex.id}`]: source.revisions[`catalog:${f.codex.id}`] },
  });

  // Simulate publishing only this fixture's translated receipt. Replaying a
  // settled batch does not need to rediscover its already processed sessions.
  await writeFile(file, JSON.stringify(second.receipt));
  const replay = { ...batch, targets: batch.targets.map(target =>
    target.project === "catalog" ? { ...target, project: "new-project" } : target) };
  assert.deepEqual(await manageConversations(f.root, replay, f.deps), result);
  await assert.rejects(manageConversations(f.root, batch, f.deps), { code: "request_conflict" });
  assert.equal(f.calls.length, 3);
});

test("an unconfirmed request in another project blocks renaming any target in its saved batch", async t => {
  const f = await fixture(t), other = await f.terminal("codex", "other");
  const c = await f.codexFile(other.homeDirectory, other.nativeSessionId);
  const batch = await f.batch("archive", [f.a.id, c.id]);
  batch.targets.sort((a, b) => Number(b.project === "other") - Number(a.project === "other"));
  const result = await manageConversations(f.root, batch, { ...f.deps, manageSession: async (...args) => {
    await manageTerminalSession(...args);
    throw new Error("synthetic lost response");
  } });
  assert.equal(result.state, "unconfirmed");
  assert.deepEqual(result.items.map(item => item.state), ["uncertain", "pending"]);
  assert.equal(f.calls.length, 1);

  const location = ".runtime/conversation-operations", fileName = batch.requestId + ".json";
  const file = path.join(f.root, location, fileName), original = await readFile(file), source = JSON.parse(original);
  const change = { fromProject: "catalog", toProject: "renamed", fileName };
  assert.throws(() => transformConversationOperation(source, change), { code: "active_conversation_operation" });
  assert.throws(() => transformConversationOperation(source, { ...change, fromProject: "other" }), { code: "active_conversation_operation" });
  assert.deepEqual(transformConversationOperation(source, { ...change, fromProject: "unrelated" }), { receipt: source, count: 0 });
  const inspected = await preflightProjectRename(f.root, change);
  assert.deepEqual(inspected.shared, []);
  assert.deepEqual(inspected.blockers, [{ location, code: "active_conversation_operation" }]);
  assert.deepEqual(await readFile(file), original);
  assert.equal(f.calls.length, 1);
});

test("Claude catalog identity survives archive and restore, then deletes only the selected native conversation", async t => {
  const f = await fixture(t);
  const before = (await f.list()).sessions.find(row => row.sessionId === f.c.id);
  const projectFile = path.join(f.directory, "project-file.txt"); await writeFile(projectFile, "preserved");
  for (const action of ["archive", "restore"]) {
    const result = await manageConversations(f.root, await f.batch(action, [f.c.id]), f.deps);
    assert.equal(result.state, "completed");
    const after = (await f.list()).sessions.find(row => row.sessionId === f.c.id);
    assert.equal(after.key, before.key); assert.equal(after.state, action === "archive" ? "archived" : "saved");
  }
  const result = await manageConversations(f.root, await f.batch("delete", [f.c.id]), f.deps);
  assert.equal(result.state, "completed"); assert.equal((await f.list()).sessions.some(row => row.sessionId === f.c.id), false);
  assert.equal(await readFile(projectFile, "utf8"), "preserved"); assert.ok(await readFile(f.archived.file));
});

test("mixed batches report partial completion and never replace a stale target with refreshed content", async t => {
  const f = await fixture(t), batch = await f.batch("delete", [f.a.id, f.b.id]);
  await appendFile(f.a.file, "\n");
  const result = await manageConversations(f.root, batch, f.deps);
  assert.equal(result.state, "partial"); assert.equal(result.done, 1);
  assert.equal(result.items.find(item => item.sessionId === f.a.id).code, "session_conflict");
  assert.ok(await readFile(f.a.file)); await assert.rejects(readFile(f.b.file), { code: "ENOENT" });
  assert.equal(f.calls.length, 1);
  assert.equal((await manageConversations(f.root, batch, f.deps)).state, "partial");
  assert.equal(f.calls.length, 1);
});

test("an uncertain response stops the batch and retries the exact saved invocation before its remaining targets", async t => {
  const f = await fixture(t), batch = await f.batch("delete", [f.a.id, f.b.id]);
  let loseResponse = true;
  const deps = { ...f.deps, manageSession: async (root, input, deps) => {
    const result = await manageTerminalSession(root, input, deps);
    if (loseResponse) { loseResponse = false; throw new Error("synthetic lost response"); }
    return result;
  } };
  const first = await manageConversations(f.root, batch, deps);
  assert.equal(first.state, "unconfirmed"); assert.equal(first.done, 0); assert.equal(f.calls.length, 1);
  assert.equal(first.items[1].state, "pending");
  const retry = await manageConversations(f.root, batch, deps);
  assert.equal(retry.state, "completed"); assert.equal(retry.done, 2); assert.equal(f.calls.length, 2);
});

test("a native preflight refusal settles its batch row and permits a refreshed request", async t => {
  const f = await fixture(t), batch = await f.batch("archive", [f.a.id, f.c.id]);
  batch.targets.sort((a, b) => Number(b.sessionId === f.a.id) - Number(a.sessionId === f.a.id));
  let changed = false;
  const deps = { ...f.deps, manageSession: async (root, input, deps) => {
    if (!changed) { changed = true; f.codex.revision++; await f.save(f.codex); }
    return manageTerminalSession(root, input, deps);
  } };
  const result = await manageConversations(f.root, batch, deps);
  assert.equal(result.state, "partial");
  assert.equal(result.done, 1);
  assert.equal(result.items[0].state, "failed");
  assert.equal(result.items[0].code, "revision_conflict");
  assert.equal(result.items[1].state, "completed");
  assert.equal(f.calls.length, 0);
  assert.ok(await readFile(f.a.file));
  assert.deepEqual(await manageConversations(f.root, batch, deps), result);
  const retry = await manageConversations(f.root, await f.batch("archive", [f.a.id]), f.deps);
  assert.equal(retry.state, "completed");
  assert.equal(f.calls.length, 1);
});

test("live or unknown copies in another project block a shared session and external records cannot borrow terminal ownership", async t => {
  const f = await fixture(t), other = await f.terminal("claude", "other");
  await prepareClaudeHistory({ homeDirectory: other.homeDirectory, userHomeDirectory: f.profile });
  other.nativeSessionId = f.c.id; other.status = "launch_unknown"; await f.save(other);
  const shared = (await f.list()).sessions.find(row => row.sessionId === f.c.id);
  assert.equal(shared.windows.length, 2); assert.equal(shared.canManage, false); assert.equal(shared.blockedReason, "terminal_busy");
  const blocked = await manageConversations(f.root, await f.batch("archive", [f.c.id]), f.deps);
  assert.equal(blocked.state, "failed"); assert.equal(blocked.items[0].code, "terminal_busy");
  const external = (await f.list()).sessions.find(row => row.sessionId === f.external.id);
  const owned = (await f.targets([f.a.id]))[0];
  const forged = { ...owned, key: external.key, sessionId: external.sessionId, version: external.version };
  const result = await manageConversations(f.root, { requestId: randomUUID(), action: "delete", confirmation: "DELETE_CONVERSATIONS", targets: [forged] }, f.deps);
  assert.equal(result.items[0].code, "external_session_unverified"); assert.equal(f.calls.length, 0);
  assert.ok(await readFile(f.external.file));
});

test("delete requires the fixed confirmation and rejects duplicate, oversized and extra-path target sets", async t => {
  const f = await fixture(t), batch = await f.batch("delete", [f.a.id]);
  await assert.rejects(manageConversations(f.root, { ...batch, confirmation: "" }, f.deps), { code: "delete_confirmation_required" });
  await assert.rejects(manageConversations(f.root, { ...batch, targets: [batch.targets[0], batch.targets[0]] }, f.deps), { code: "invalid_session_catalog" });
  await assert.rejects(manageConversations(f.root, { ...batch, targets: [{ ...batch.targets[0], path: f.external.file }] }, f.deps), { code: "invalid_session_catalog" });
  await assert.rejects(manageConversations(f.root, { ...batch, targets: Array(51).fill(batch.targets[0]) }, f.deps), { code: "invalid_session_catalog" });
  assert.equal(f.calls.length, 0);
});

test("HTTP catalog supports read-only discovery but protects every mutation and publishes durable operation results", async t => {
  const f = await fixture(t);
  const conversationService = { list: (root, input) => listConversations(root, input, f.deps),
    preview: (root, input) => previewConversation(root, input, f.deps), manage: (root, input) => manageConversations(root, input, f.deps), operation: readConversationOperation };
  async function server(readOnly) {
    const app = createDashboard({ root: f.root, project: "catalog", readOnly, conversationService,
      terminalService: { monitor: () => ({ close() {} }) }, desktopWakeService: { monitor: () => ({ close() {} }) } });
    await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => app.close(resolve)));
    const url = `http://127.0.0.1:${app.address().port}`;
    return { url, token: (await (await fetch(url + "/api/session")).json()).controlToken };
  }
  const writable = await server(false), readonly = await server(true);
  const listing = await (await fetch(readonly.url + "/api/conversations?origin=panel&client=codex")).json();
  assert.equal(listing.readOnly, true); assert.equal(listing.total, 2);
  const row = listing.sessions[0];
  const preview = await fetch(readonly.url + `/api/conversations/${row.key}?version=${encodeURIComponent(row.version)}`);
  assert.equal(preview.status, 200);
  const batch = await f.batch("archive", [f.a.id]);
  const post = (server, origin = server.url, token = server.token, body = batch) => fetch(server.url + "/api/conversations", {
    method: "POST", headers: { Origin: origin, "X-Bridge-Token": token ?? "0".repeat(64), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await post(readonly)).status, 403);
  assert.equal((await post(writable, "https://outside.invalid")).status, 403);
  assert.equal((await post(writable, writable.url, "0".repeat(64))).status, 403);
  assert.equal((await post(writable, writable.url, writable.token, { ...batch, file: f.external.file })).status, 400);
  const result = await (await post(writable)).json(); assert.equal(result.state, "completed");
  assert.deepEqual(await (await fetch(writable.url + "/api/conversations/operations/" + batch.requestId)).json(), result);
  assert.equal((await fetch(writable.url + "/api/conversations?limit=101")).status, 400);
});
