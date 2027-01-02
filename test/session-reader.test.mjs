import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { appendFile, mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  configureSessionAccessPolicy,
  listReadableSessions,
  normalizeSessionKey,
  readReadableSession,
  readSessionAccessPolicy,
} from "../src/session-reader.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function makeFixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "cli-link-session-reader-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "shared");
  const codexHome = path.join(base, "codex-home");
  const claudeHome = path.join(base, "claude-home");
  const brainDir = path.join(base, "agy-brain");
  await Promise.all([
    mkdir(root, { recursive: true }),
    mkdir(path.join(codexHome, "sessions", "2026", "12", "14"), { recursive: true }),
    mkdir(path.join(codexHome, "archived_sessions"), { recursive: true }),
    mkdir(path.join(claudeHome, "projects", "proj-a"), { recursive: true }),
    mkdir(brainDir, { recursive: true }),
  ]);

  const desktopId = randomUUID();
  const archivedDesktopId = randomUUID();
  const codexCliId = randomUUID();
  const claudeId = randomUUID();
  const agyId = randomUUID();

  const desktopFile = path.join(codexHome, "sessions", "2026", "12", "14", `rollout-2026-12-14T10-00-00-${desktopId}.jsonl`);
  const archivedFile = path.join(codexHome, "archived_sessions", `rollout-2026-12-10T10-00-00-${archivedDesktopId}.jsonl`);
  const cliFile = path.join(codexHome, "sessions", "2026", "12", "14", `rollout-2026-12-14T11-00-00-${codexCliId}.jsonl`);

  const writeCodexRollout = async (file, id, source, items) => {
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id, source, cwd: "D:\\work\\demo" } }),
      ...items.map(item => JSON.stringify(item)),
    ];
    await writeFile(file, lines.join("\n") + "\n", "utf8");
  };

  await writeCodexRollout(desktopFile, desktopId, "vscode", [
    { type: "response_item", timestamp: "2026-12-14T01:00:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\ninternal boilerplate" }] } },
    { type: "response_item", timestamp: "2026-12-14T01:01:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Please optimize cold startup speed." }] } },
    { type: "response_item", timestamp: "2026-12-14T01:02:00.000Z", payload: { type: "function_call_output", output: "SECRET_TOOL_OUTPUT_NEVER_SHOWN" } },
    { type: "response_item", timestamp: "2026-12-14T01:03:00.000Z", payload: { type: "message", role: "assistant", channel: "commentary", content: [{ type: "output_text", text: "Checking release verifier." }] } },
    { type: "response_item", timestamp: "2026-12-14T01:04:00.000Z", payload: { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: `Startup verified; Authorization: Bearer ${["sk", "1234567890abcdef1234567890"].join("-")} should be redacted and 2073 files take 5.8s.` }] } },
  ]);
  await writeCodexRollout(archivedFile, archivedDesktopId, "desktop", [
    { type: "response_item", timestamp: "2026-12-10T01:00:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Archived discussion about icons." }] } },
  ]);
  await writeCodexRollout(cliFile, codexCliId, "cli", [
    { type: "response_item", timestamp: "2026-12-14T02:00:00.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run targeted unit tests." }] } },
    { type: "response_item", timestamp: "2026-12-14T02:01:00.000Z", payload: { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: "All 42 targeted tests passed." }] } },
  ]);

  const db = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, name TEXT, title TEXT, source TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER, updated_at_ms INTEGER, rollout_path TEXT)");
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(desktopId, "CLI Link 3", "CLI Link 3", "vscode", "D:\\work\\demo", 0, 1797210240, 1797210240000, desktopFile);
  insert.run(archivedDesktopId, "Old Icon Chat", "Old Icon Chat", "desktop", "D:\\work\\demo", 1, 1796864400, 1796864400000, archivedFile);
  insert.run(codexCliId, "CLI Worker", "CLI Worker", "cli", "D:\\work\\demo", 0, 1797213600, 1797213600000, cliFile);
  db.close();

  const claudeFile = path.join(claudeHome, "projects", "proj-a", `${claudeId}.jsonl`);
  await writeFile(claudeFile, [
    JSON.stringify({ type: "user", sessionId: claudeId, cwd: "D:\\work\\claude", timestamp: "2026-12-14T03:00:00.000Z", message: { role: "user", content: "Inspect Claude history parser" } }),
    JSON.stringify({ type: "user", isMeta: true, sessionId: claudeId, timestamp: "2026-12-14T03:00:01.000Z", message: { role: "user", content: "HIDDEN_META" } }),
    JSON.stringify({ type: "assistant", sessionId: claudeId, timestamp: "2026-12-14T03:01:00.000Z", message: { role: "assistant", content: [
      { type: "thinking", thinking: "PRIVATE_CLAUDE_THOUGHT" },
      { type: "tool_use", name: "Read", input: { file: "secret.txt" } },
      { type: "text", text: "Claude visible answer ready." },
    ] } }),
  ].join("\n") + "\n", "utf8");

  const agyLogDir = path.join(brainDir, agyId, ".system_generated", "logs");
  await mkdir(agyLogDir, { recursive: true });
  await writeFile(path.join(agyLogDir, "transcript.jsonl"), [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-14T04:00:00Z", content: "<USER_REQUEST>\nBuild cross-session reader\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>" }),
    JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", created_at: "2026-12-14T04:00:05Z", content: "INTERNAL_SYSTEM_NOTICE" }),
    JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-14T04:00:10Z", thinking: "PRIVATE_AGY_THOUGHT", tool_calls: [{ name: "read_file", args: {} }] }),
    JSON.stringify({ step_index: 3, type: "GENERIC", created_at: "2026-12-14T04:00:11Z", content: "TOOL_OUTPUT_SECRET" }),
    JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", created_at: "2026-12-14T04:00:20Z", thinking: "MORE_PRIVATE_THOUGHT", content: "Antigravity visible summary complete." }),
  ].join("\n") + "\n", "utf8");

  return {
    base,
    root,
    ids: { desktopId, archivedDesktopId, codexCliId, claudeId, agyId },
    desktopFile, cliFile, claudeFile, agyLogDir,
    deps: { desktopHome: codexHome, claudeHome, antigravityBrainDir: brainDir,
      antigravityCliBrainDir: path.join(base, "agy-cli-brain"), currentSessionPanel: async () => "test-panel" },
  };
}

test("cross-session reading is disabled by default and respects policy revisions and per-session opt-in", async t => {
  const f = await makeFixture(t);
  const initial = await readSessionAccessPolicy(f.root);
  assert.equal(initial.enabled, false);
  assert.equal(initial.revision, 0);

  await assert.rejects(listReadableSessions(f.root, {}, f.deps), { code: "cross_session_read_disabled" });
  await assert.rejects(readReadableSession(f.root, { sessionId: `codex-desktop:${f.ids.desktopId}` }, f.deps), { code: "cross_session_read_disabled" });

  // Optimistic revision check
  await assert.rejects(configureSessionAccessPolicy(f.root, { expectedRevision: 9, enabled: true }), { code: "session_access_conflict" });

  // Per-session opt-in works even while global enabled stays false
  const desktopKey = `codex-desktop:${f.ids.desktopId}`;
  const p1 = await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: `desktop:${f.ids.desktopId}` });
  assert.equal(p1.revision, 1);
  assert.equal(p1.enabled, false);
  assert.deepEqual(p1.allowedSessionIds, [desktopKey]);

  const listed = await listReadableSessions(f.root, {}, f.deps);
  assert.deepEqual(listed.sessions.map(s => s.id), [desktopKey]);
  const readAllowed = await readReadableSession(f.root, { sessionId: `codex://threads/${f.ids.desktopId}` }, f.deps);
  assert.equal(readAllowed.id, desktopKey);
  await assert.rejects(readReadableSession(f.root, { sessionId: `claude:${f.ids.claudeId}` }, f.deps), { code: "cross_session_read_disabled" });

  // Revoking restores default deny
  const p2 = await configureSessionAccessPolicy(f.root, { expectedRevision: 1, revokeSessionId: desktopKey });
  assert.deepEqual(p2.allowedSessionIds, []);
  await assert.rejects(listReadableSessions(f.root, {}, f.deps), { code: "cross_session_read_disabled" });
});

test("lists and reads all four clients with outline, search, index slicing, and secret redaction", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });

  const all = await listReadableSessions(f.root, {}, f.deps);
  assert.deepEqual(all.sessions.map(s => s.client).sort(), ["antigravity-app", "claude", "codex-cli", "codex-desktop"]);
  assert.ok(!all.sessions.some(s => s.sessionId === f.ids.archivedDesktopId), "archived sessions excluded by default");

  const withArchived = await listReadableSessions(f.root, { includeArchived: true, query: "Icon" }, f.deps);
  assert.deepEqual(withArchived.sessions.map(s => s.sessionId), [f.ids.archivedDesktopId]);

  // Codex Desktop messages + redaction + omission of tool output
  const desktopMsgs = await readReadableSession(f.root, { sessionId: `codex-desktop:${f.ids.desktopId}` }, f.deps);
  assert.equal(desktopMsgs.totalMessages, 3);
  assert.ok(!JSON.stringify(desktopMsgs).includes("internal boilerplate"));
  assert.ok(!JSON.stringify(desktopMsgs).includes("SECRET_TOOL_OUTPUT_NEVER_SHOWN"));
  assert.ok(!JSON.stringify(desktopMsgs).includes(["sk", "1234567890abcdef1234567890"].join("-")));
  assert.match(desktopMsgs.messages.at(-1).text, /5\.8s/);

  // Outline skips boilerplate user prompt and short commentary
  const outline = await readReadableSession(f.root, { sessionId: f.ids.desktopId, mode: "outline" }, f.deps);
  assert.deepEqual(outline.messages.map(m => [m.index, m.role]), [[0, "user"], [2, "assistant"]]);

  // Search mode finds exact index and centered excerpt
  const hits = await readReadableSession(f.root, { sessionId: f.ids.desktopId, mode: "search", query: "2073 files" }, f.deps);
  assert.equal(hits.messages.length, 1);
  assert.equal(hits.messages[0].index, 2);
  assert.equal(hits.nextBeforeIndex, null);

  // Forward & reverse index slicing
  const slice = await readReadableSession(f.root, { sessionId: f.ids.desktopId, fromIndex: 0, limit: 2 }, f.deps);
  assert.deepEqual(slice.messages.map(m => m.index), [0, 1]);
  assert.equal(slice.nextFromIndex, 2);
  const older = await readReadableSession(f.root, { sessionId: f.ids.desktopId, beforeIndex: 3, limit: 2 }, f.deps);
  assert.deepEqual(older.messages.map(m => m.index), [1, 2]);
  assert.equal(older.nextBeforeIndex, 1);

  // Codex CLI source isolation: disabling codex-desktop blocks desktop thread even via bare UUID
  await configureSessionAccessPolicy(f.root, { expectedRevision: 1, allowedClients: ["codex-cli", "claude", "antigravity-app"] });
  await assert.rejects(readReadableSession(f.root, { sessionId: `codex-desktop:${f.ids.desktopId}` }, f.deps), { code: "cross_session_client_not_allowed" });
  await assert.rejects(readReadableSession(f.root, { sessionId: `codex-cli:${f.ids.desktopId}` }, f.deps), { code: "session_not_found" });
  const cliRead = await readReadableSession(f.root, { sessionId: f.ids.codexCliId }, f.deps);
  assert.equal(cliRead.client, "codex-cli");
  assert.equal(cliRead.messages.length, 2);

  // Claude Code omits isMeta, thinking, and tool_use
  const claudeRead = await readReadableSession(f.root, { sessionId: `claude:${f.ids.claudeId}` }, f.deps);
  assert.deepEqual(claudeRead.messages.map(m => [m.role, m.text]), [
    ["user", "Inspect Claude history parser"],
    ["assistant", "Claude visible answer ready."],
  ]);
  assert.ok(!JSON.stringify(claudeRead).includes("PRIVATE_CLAUDE_THOUGHT"));
  assert.ok(!JSON.stringify(claudeRead).includes("HIDDEN_META"));

  // Antigravity App unwraps USER_REQUEST and omits thinking/tool_calls/SYSTEM_MESSAGE/GENERIC
  const agyRead = await readReadableSession(f.root, { sessionId: `antigravity-app:${f.ids.agyId}` }, f.deps);
  assert.equal(agyRead.title, "Build cross-session reader");
  assert.deepEqual(agyRead.messages.map(m => [m.role, m.text]), [
    ["user", "Build cross-session reader"],
    ["assistant", "Antigravity visible summary complete."],
  ]);
  const agyBlob = JSON.stringify(agyRead);
  assert.ok(!agyBlob.includes("PRIVATE_AGY_THOUGHT"));
  assert.ok(!agyBlob.includes("INTERNAL_SYSTEM_NOTICE"));
  assert.ok(!agyBlob.includes("TOOL_OUTPUT_SECRET"));
  assert.ok(!agyBlob.includes("ADDITIONAL_METADATA"));
});

test("rejects malformed sharing lists without changing the saved revision", async t => {
  const f = await makeFixture(t);
  for (const bad of [{ allowedClients: null }, { allowedSessionIds: 2 }, { allowedClients: ["unknown"] }, { enabled: "no" }]) {
    await assert.rejects(configureSessionAccessPolicy(f.root, { expectedRevision: 0, ...bad }), { status: 400 });
  }
  assert.equal((await readSessionAccessPolicy(f.root)).revision, 0);
});

test("revoking an individual chat during discovery or reading discards the pending result", async context => {
  const fixture = await makeFixture(context);
  const key = "codex-desktop:" + fixture.ids.desktopId;
  let policy = await configureSessionAccessPolicy(fixture.root, { expectedRevision: 0, allowSessionId: key });
  const original = fs.realpath;
  let revoke;
  fs.realpath = async (file, ...options) => {
    if (file === fixture.deps.desktopHome && revoke) {
      revoke = false;
      policy = await configureSessionAccessPolicy(fixture.root, { expectedRevision: policy.revision, revokeSessionId: key });
    }
    return original(file, ...options);
  };
  syncBuiltinESMExports();
  try {
    revoke = true;
    await assert.rejects(listReadableSessions(fixture.root, { client: "codex-desktop" }, fixture.deps), { code: "session_access_conflict" });
    policy = await configureSessionAccessPolicy(fixture.root, { expectedRevision: policy.revision, allowSessionId: key });
    revoke = true;
    await assert.rejects(readReadableSession(fixture.root, { sessionId: key }, fixture.deps), { code: "session_access_conflict" });
    await assert.rejects(readReadableSession(fixture.root, { sessionId: key }, fixture.deps), { status: 403 });
  } finally {
    fs.realpath = original;
    syncBuiltinESMExports();
  }
});

test("sharing rejects a panel change or a different grant restored at the same revision during a read", async context => {
  const fixture = await makeFixture(context);
  const sessionId = "antigravity-app:" + fixture.ids.agyId;
  const saved = await configureSessionAccessPolicy(fixture.root, { expectedRevision: 0, allowSessionId: sessionId });
  const policyFile = path.join(fixture.root, ".runtime", "session-access.json");
  for (const action of [
    () => listReadableSessions(fixture.root, { client: "antigravity-app" }, fixture.deps),
    () => readReadableSession(fixture.root, { sessionId }, fixture.deps),
  ]) {
    let checks = 0;
    fixture.deps.currentSessionPanel = async () => ++checks;
    await assert.rejects(action(), { code: "session_access_conflict" });
    assert.equal(checks, 2);
    fixture.deps.currentSessionPanel = async () => {
      if (++checks === 4) await writeFile(policyFile, JSON.stringify({ ...saved, allowedSessionIds: [] }));
      return "same-panel";
    };
    await assert.rejects(action(), { code: "session_access_conflict" });
    assert.equal(checks, 4);
    await writeFile(policyFile, JSON.stringify(saved));
  }
});

test("only a running writable panel for this data directory can resume a saved grant", async context => {
  const fixture = await makeFixture(context);
  const { root } = fixture;
  const sessionId = "antigravity-app:" + fixture.ids.agyId;
  const deps = { antigravityBrainDir: fixture.deps.antigravityBrainDir };
  const marker = path.join(root, ".runtime", "session-access-panel.json");
  const saved = await configureSessionAccessPolicy(root, { expectedRevision: 0, allowSessionId: sessionId });
  const list = () => listReadableSessions(root, { client: "antigravity-app" }, deps);
  const read = () => readReadableSession(root, { sessionId }, deps);
  const paused = async () => {
    await assert.rejects(list(), { code: "session_panel_unavailable" });
    await assert.rejects(read(), { code: "session_panel_unavailable" });
    assert.deepEqual(await readSessionAccessPolicy(root), saved);
  };
  const off = { monitor: () => ({ close() {} }), getStatus: () => ({ configured: false }), close() {} };
  let panel;
  const stop = async () => {
    if (!panel) return;
    await new Promise(resolve => { panel.close(resolve); panel.closeAllConnections(); });
    await panel.closeBackground();
    panel = null;
  };
  context.after(stop);
  const start = async (directory, readOnly, port = 0) => {
    panel = createDashboard({ root: directory, project: "demo", readOnly, desktopWakeService: off,
      terminalService: off, diagnosticsService: off, scheduleService: off, updateService: off });
    await new Promise((resolve, reject) => panel.once("error", reject).listen(port, "127.0.0.1", resolve));
    const response = await fetch("http://127.0.0.1:" + panel.address().port + "/api/session-access");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).readOnly, readOnly);
    return panel.address().port;
  };
  await paused();
  const port = await start(root, false);
  assert.equal((await read()).id, sessionId);
  const original = await fs.readFile(marker, "utf8");
  await stop();
  await paused();
  await start(root, true, port);
  await paused();
  assert.equal(await fs.readFile(marker, "utf8"), original);
  await stop();
  const other = path.join(fixture.base, "other");
  await configureSessionAccessPolicy(other, { expectedRevision: 0, allowSessionId: sessionId });
  await start(other, false, port);
  await paused();
  await fs.copyFile(path.join(other, ".runtime", "session-access-panel.json"), marker);
  await paused();
  await stop();
  await writeFile(marker, original);
  await start(root, false, port);
  const current = await fs.readFile(marker, "utf8");
  assert.notEqual(current, original);
  await writeFile(marker, original);
  await paused();
  await writeFile(marker, current);
  assert.deepEqual((await list()).sessions.map(item => item.id), [sessionId]);
  assert.equal((await read()).id, sessionId);
  assert.deepEqual(await readSessionAccessPolicy(root), saved);
});

for (const outcome of ["ready", "failed", "restarting"]) {
  test(`startup session probe waits for panel registration when ${outcome}`, { timeout: 10000 }, async context => {
    const { root, ids, deps } = await makeFixture(context);
    const sessionId = "antigravity-app:" + ids.agyId;
    const saved = await configureSessionAccessPolicy(root, { expectedRevision: 0, allowSessionId: sessionId });
    const marker = path.join(root, ".runtime", "session-access-panel.json");
    const writing = Promise.withResolvers(), resume = Promise.withResolvers();
    const original = fs.rename;
    const off = { monitor: () => ({ close() {} }), getStatus: () => ({ configured: false }), close() {} };
    const portable = { restarting: false, health: { instanceId: randomUUID() } };
    const panel = createDashboard({ root, project: "demo", portable, desktopWakeService: off,
      terminalService: off, diagnosticsService: off, scheduleService: off, updateService: off });
    fs.rename = async (source, destination) => {
      if (destination === marker) {
        writing.resolve();
        await resume.promise;
        if (outcome === "failed") throw Object.assign(new Error("full disk"), { code: "ENOSPC" });
      }
      return original(source, destination);
    };
    syncBuiltinESMExports();
    try {
      await new Promise((resolve, reject) => panel.once("error", reject).listen(0, "127.0.0.1", resolve));
      await writing.promise;
      const origin = "http://127.0.0.1:" + panel.address().port;
      const health = await fetch(origin + "/api/portable/health", { signal: AbortSignal.timeout(3000) });
      assert.deepEqual(await health.json(), portable.health);
      let sentBeforePublish;
      panel.once("request", (request, response) => {
        sentBeforePublish = response.headersSent;
        portable.restarting = outcome === "restarting";
        resume.resolve();
      });
      const response = await fetch(origin + "/api/session-access", { method: "HEAD", signal: AbortSignal.timeout(3000) });
      assert.equal(sentBeforePublish, false);
      assert.equal(response.status, outcome === "ready" ? 204 : 503);
      assert.equal(response.headers.has("x-cli-link-session-panel"), outcome === "ready");
      const read = () => readReadableSession(root, { sessionId }, { antigravityBrainDir: deps.antigravityBrainDir });
      if (outcome === "ready") assert.equal((await read()).id, sessionId);
      else await assert.rejects(read(), { code: "session_panel_unavailable" });
      assert.deepEqual(await readSessionAccessPolicy(root), saved);
    } finally {
      resume.resolve();
      fs.rename = original;
      syncBuiltinESMExports();
      await new Promise(resolve => { panel.close(resolve); panel.closeAllConnections(); });
      await panel.closeBackground();
    }
  });
}

test("a failed panel registration blocks new grants but never prevents reducing access", async context => {
  const { root, ids } = await makeFixture(context);
  const key = "codex-desktop:" + ids.desktopId;
  await configureSessionAccessPolicy(root, { expectedRevision: 0, enabled: true, allowedClients: ["claude"], allowSessionId: key });
  await mkdir(path.join(root, ".runtime", "session-access-panel.json"));
  const off = { monitor: () => ({ close() {} }), getStatus: () => ({ configured: false }), close() {} };
  const panel = createDashboard({ root, project: "demo", desktopWakeService: off, terminalService: off,
    diagnosticsService: off, scheduleService: off, updateService: off });
  await new Promise(resolve => panel.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    await new Promise(resolve => { panel.close(resolve); panel.closeAllConnections(); });
    await panel.closeBackground();
  });
  const origin = "http://127.0.0.1:" + panel.address().port;
  const { controlToken } = await (await fetch(origin + "/api/session")).json();
  const url = origin + "/api/session-access";
  const update = patch => fetch(url, { method: "POST", body: JSON.stringify(patch),
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": controlToken } });
  assert.equal((await (await fetch(url)).json()).panelUnavailable, true);
  const failed = await update({ expectedRevision: 1, allowSessionId: "antigravity-app:" + ids.agyId });
  assert.equal(failed.status, 503);
  assert.equal((await readSessionAccessPolicy(root)).revision, 1);
  const reduced = await (await update({ expectedRevision: 1, enabled: false })).json();
  assert.equal(reduced.panelUnavailable, true);
  assert.deepEqual(reduced.allowedSessionIds, [key]);
  const revoked = await (await update({ expectedRevision: 2, revokeSessionId: key })).json();
  assert.equal(revoked.panelUnavailable, false);
  assert.deepEqual(revoked.allowedSessionIds, []);
  assert.equal((await readSessionAccessPolicy(root)).enabled, false);
  await fs.rmdir(path.join(root, ".runtime", "session-access-panel.json"));
  const restored = await update({ expectedRevision: revoked.revision, allowSessionId: key });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).panelUnavailable, false);
  assert.equal((await fetch(url, { method: "HEAD" })).status, 204);
});

test("Claude discovery, search and reading agree on the latest valid recording", async context => {
  const fixture = await makeFixture(context);
  const sessionId = fixture.ids.claudeId;
  const key = "claude:" + sessionId;
  await configureSessionAccessPolicy(fixture.root, { expectedRevision: 0, allowSessionId: key });
  const folder = path.join(fixture.deps.claudeHome, "projects", "proj-b");
  await mkdir(folder);
  const title = name => JSON.stringify({ type: "custom-title", sessionId, customTitle: name });
  await appendFile(fixture.claudeFile, title("Older title") + "\n");
  await utimes(fixture.claudeFile, 1000, 1000);
  await writeFile(path.join(folder, sessionId + ".jsonl"), [title("Current title"),
    JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "Current message" } })].join("\n"));
  const list = query => listReadableSessions(fixture.root, { client: "claude", query }, fixture.deps);
  assert.deepEqual((await list("")).sessions.map(entry => entry.title), ["Current title"]);
  assert.equal((await list("Older title")).sessions.length, 0);
  const read = await readReadableSession(fixture.root, { sessionId: key }, fixture.deps);
  assert.equal(read.title, "Current title");
  assert.deepEqual(read.messages.map(entry => entry.text), ["Current message"]);
});

test("exact session lookup finds older Claude recordings without matching a UUID in a title", async t => {
  const f = await makeFixture(t), id = f.ids.claudeId;
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true, allowedClients: ["claude"] });
  const dir = path.dirname(f.claudeFile);
  await utimes(f.claudeFile, 1000, 1000);
  const other = randomUUID(), missing = randomUUID();
  for (let i = 0; i < 300; i++) {
    const sessionId = i ? randomUUID() : other;
    const row = { type: "user", sessionId, cwd: "D:/fixture", message: { role: "user", content: "Newer" } };
    await writeFile(path.join(dir, sessionId + ".jsonl"), JSON.stringify(row) + "\n" + JSON.stringify({
      type: "custom-title", sessionId, customTitle: i ? "Recent" : "Reference " + id + " " + missing }));
  }
  const list = query => listReadableSessions(f.root, { client: "claude", query }, f.deps);
  const result = await list("claude:" + id.toUpperCase());
  assert.deepEqual(result.sessions.map(s => s.sessionId), [id]);
  assert.equal(result.truncated, false);
  assert.deepEqual((await list("Reference")).sessions.map(s => s.sessionId), [other]);
  assert.deepEqual(await list(missing), { sessions: [], truncated: false,
    sources: [{ client: "claude", available: true, exactLookupStatus: "recording_unavailable" }] });
  await rename(dir, path.join(f.base, "offline"));
  await fs.rmdir(path.dirname(dir));
  assert.deepEqual((await list(id)).sources, [{ client: "claude", available: false, exactLookupStatus: "source_unavailable" }]);
});

test("exact session lookup intersects grants without revealing unrelated Claude or Codex titles", async t => {
  const f = await makeFixture(t), id = f.ids.claudeId, shared = randomUUID(), missing = randomUUID();
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: "claude:" + shared });
  await configureSessionAccessPolicy(f.root, { expectedRevision: 1, allowSessionId: "codex-cli:" + f.ids.codexCliId });
  const termDir = path.join(f.root, ".runtime", "terminals", "test");
  await mkdir(termDir, { recursive: true });
  const tid = randomUUID(), title = "Reference " + id + " " + missing;
  await writeFile(path.join(termDir, tid + ".json"), JSON.stringify({ id: tid, project: "test", agentType: "codex",
    nativeSessionId: f.ids.codexCliId, title }));
  const db = new DatabaseSync(path.join(f.deps.desktopHome, "state_5.sqlite"));
  try { db.prepare("UPDATE threads SET name=? WHERE id=?").run(title, f.ids.codexCliId); } finally { db.close(); }
  await writeFile(path.join(path.dirname(f.claudeFile), shared + ".jsonl"), [
    { type: "custom-title", sessionId: shared, customTitle: title },
    { type: "user", sessionId: shared, message: { role: "user", content: "Shared" } },
  ].map(JSON.stringify).join("\n"));
  const list = query => listReadableSessions(f.root, { query }, f.deps);
  for (const query of [id, missing]) {
    const result = await list(query);
    assert.deepEqual(result.sessions.map(s => s.sessionId), []);
    assert.ok(result.sources.every(row => !Object.hasOwn(row, "exactLookupStatus")));
  }
  assert.deepEqual((await list(shared)).sessions.map(s => s.sessionId), [shared]);
  assert.deepEqual((await list(f.ids.codexCliId)).sessions.map(s => s.sessionId), [f.ids.codexCliId]);
  assert.equal((await list("Reference")).sessions.length, 2);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 2, enabled: true, allowedClients: ["codex-cli"] });
  assert.deepEqual((await list("codex-cli:" + missing)).sessions, []);
});

test("panel discovery verifies a binding's file, project and version and retains older unversioned records", async t => {
  const f = await makeFixture(t), id = randomUUID(), nativeSessionId = randomUUID();
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: "codex-cli:" + nativeSessionId });
  const dir = path.join(f.root, ".runtime", "terminals", "work");
  await mkdir(dir, { recursive: true });
  const record = { id, agentType: "codex", nativeSessionId, project: "work" };
  const list = async () => (await listReadableSessions(f.root, { query: "codex-cli:" + nativeSessionId }, f.deps)).sessions;
  const file = path.join(dir, id + ".json");
  await writeFile(path.join(dir, randomUUID() + ".json"), JSON.stringify(record));
  assert.deepEqual(await list(), []);
  for (const change of [{ project: "other" }, { schemaVersion: 99 }, { nativeSessionId: [nativeSessionId] }]) {
    await writeFile(file, JSON.stringify({ ...record, ...change }));
    assert.deepEqual(await list(), []);
  }
  for (const version of [{}, { schemaVersion: 1 }]) {
    await writeFile(file, JSON.stringify({ ...record, ...version }));
    assert.deepEqual((await list()).map(row => row.sessionId), [nativeSessionId]);
  }
});

test("all modes keep only public messages, accept Desktop phases and preserve short final replies", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });
  const read = opts => readReadableSession(f.root, { sessionId: "desktop:" + f.ids.desktopId, ...opts }, f.deps);
  assert.equal((await read({})).totalMessages, 3);
  const lines = [
    ["user", null, "<environment_context>hidden"], ["user", null, "<codex_delegation>hidden"],
    ["user", null, "<subagent_notification>hidden"], ["assistant", null, "hidden"], ["assistant", "analysis", "hidden"],
    ["assistant", "commentary", "short progress"], ["assistant", "final_answer", "# Handover"],
  ].map(([role, phase, text]) => JSON.stringify({ type: "response_item", payload: { type: "message", role, phase,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }] } }));
  await appendFile(f.desktopFile, lines.join("\r\n") + "\r\n");
  assert.equal((await read({})).totalMessages, 5);
  assert.equal((await read({ mode: "outline" })).messages.at(-1).text, "# Handover");
  for (const query of ["hidden", "boilerplate"]) assert.equal((await read({ mode: "search", query })).matchedCount, 0);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 1, enabled: false });
  await assert.rejects(read({ fromIndex: 0 }), { status: 403 });
});

test("long message continuations preserve non-BMP text and adjacent messages", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });
  const text = "字".repeat(999) + "🌙" + "结束".repeat(600);
  await appendFile(f.cliFile, JSON.stringify({ type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_text", text }] } }));
  const read = opts => readReadableSession(f.root, { sessionId: "codex-cli:" + f.ids.codexCliId, maxChars: 1000, ...opts }, f.deps);
  const page = await read({});
  assert.equal(page.nextBeforeIndex, 2);
  let message = page.messages[0], joined = message.text;
  assert.equal(joined.length, 999);
  while (message.continueAt) {
    message = (await read(message.continueAt)).messages[0];
    joined += message.text;
  }
  assert.equal(joined, text);
  assert.equal((await read({ fromIndex: 0 })).nextFromIndex, 2);
  assert.equal((await read({ beforeIndex: 2 })).nextBeforeIndex, null);
});

test("continuations stay on one message and every excerpt keeps character boundaries", async context => {
  const fixture = await makeFixture(context);
  const sessionId = "codex-cli:" + fixture.ids.codexCliId;
  await configureSessionAccessPolicy(fixture.root, { expectedRevision: 0, allowSessionId: sessionId });
  const body = "字".repeat(239) + "🌙" + "字".repeat(298) + "ab" + "字".repeat(600);
  const lines = [body, "Next message"].map(text => JSON.stringify({ type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }));
  await appendFile(fixture.cliFile, lines.join("\n") + "\n");
  const read = options => readReadableSession(fixture.root, { sessionId, maxChars: 1000, ...options }, fixture.deps);
  const first = await read({ fromIndex: 2 });
  const last = await read(first.messages[0].continueAt);
  assert.equal(last.messages.length, 1);
  assert.equal(first.messages[0].text + last.messages[0].text, body);
  assert.equal(last.nextFromIndex, 3);
  assert.equal((await read({ fromIndex: last.nextFromIndex })).messages[0].text, "Next message");
  for (const input of [{ fromIndex: 2, charOffset: 240 }, { fromIndex: 1, role: "user", charOffset: 1 },
    { fromIndex: 40, charOffset: 1 }, { fromIndex: 2, beforeIndex: 2, charOffset: 1 }]) {
    await assert.rejects(read(input), { code: "invalid_session_request" });
  }
  const outline = await read({ mode: "outline", fromIndex: 2 });
  assert.equal(outline.messages[0].text, "字".repeat(239));
  const excerpt = await read({ mode: "search", query: "ab" });
  assert.ok(excerpt.messages[0].text.isWellFormed());
  assert.match(excerpt.messages[0].text, /ab/);
});

test("Antigravity prefers the full export and keeps only authorized public messages in all modes", async t => {
  const f = await makeFixture(t);
  const sessionId = "antigravity-app:" + f.ids.agyId;
  const fullFile = path.join(f.agyLogDir, "transcript_full.jsonl");
  const text = "Visible complete answer: missing middle restored.";
  await writeFile(fullFile, [
    { type: "USER_INPUT", content: "<USER_REQUEST>Full export question</USER_REQUEST><ADDITIONAL_METADATA>HIDDEN_METADATA</ADDITIONAL_METADATA>" },
    { type: "PLANNER_RESPONSE", content: text, thinking: "PRIVATE_FULL_THOUGHT", tool_calls: [{ input: "PRIVATE_FULL_TOOL" }], truncated_fields: ["thinking"] },
    { type: "GENERIC", content: "PRIVATE_FULL_RESULT" },
  ].map(item => JSON.stringify(item)).join("\n") + "\n");
  const read = options => readReadableSession(f.root, { sessionId, ...options }, f.deps);
  await assert.rejects(read({}), { code: "cross_session_read_disabled" });
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  const listed = await listReadableSessions(f.root, { client: "antigravity-app", query: "Full export question" }, f.deps);
  assert.equal(listed.sessions[0].sessionId, f.ids.agyId);
  for (const options of [{}, { mode: "outline" }, { mode: "search", query: "missing middle" }]) {
    const result = await read(options);
    assert.equal(result.recording, "transcript_full.jsonl");
    assert.equal(result.totalMessages, 2);
    assert.equal(result.messages.at(-1).text, text);
    assert.equal(result.messages.at(-1).truncated, false);
    assert.equal(result.messages.at(-1).sourceTruncated, undefined);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FULL|HIDDEN_METADATA/);
  }
  await configureSessionAccessPolicy(f.root, { expectedRevision: 1, revokeSessionId: sessionId });
  await assert.rejects(read({}), { code: "cross_session_read_disabled" });
});

test("Antigravity uses the same authorized compact export when full has no visible entries", async t => {
  const f = await makeFixture(t);
  const sessionId = "antigravity-app:" + f.ids.agyId;
  const full = path.join(f.agyLogDir, "transcript_full.jsonl");
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  await writeFile(full, "");
  const list = await listReadableSessions(f.root, { client: "antigravity-app", query: "Build cross-session" }, f.deps);
  assert.equal(list.sessions[0].id, sessionId);
  for (const contents of ["", "\n  \n", JSON.stringify({ type: "GENERIC", content: "INTERNAL_ONLY" })]) {
    await writeFile(full, contents);
    for (const query of ["Build cross-session", f.ids.agyId]) {
      const found = await listReadableSessions(f.root, { client: "antigravity-app", query }, f.deps);
      assert.equal(found.sessions[0]?.id, sessionId);
      assert.equal(found.sessions[0]?.title, "Build cross-session reader");
    }
    const read = await readReadableSession(f.root, { sessionId, role: "user", mode: "outline" }, f.deps);
    assert.equal(read.recording, "transcript.jsonl");
    assert.equal(read.recordingCoverage, "compact_only");
    assert.equal(read.messages[0].text, "Build cross-session reader");
    assert.doesNotMatch(JSON.stringify(read), /INTERNAL_ONLY|TOOL_OUTPUT_SECRET/);
  }
  for (const contents of [JSON.stringify({ type: "PLANNER_RESPONSE", content: "Different record" }),
    JSON.stringify({ type: "GENERIC", content: "a".repeat(65537) }) + "\n" + JSON.stringify({ type: "USER_INPUT", content: "Other title" })]) {
    await writeFile(full, contents);
    const found = await listReadableSessions(f.root, { client: "antigravity-app", query: "Build cross-session" }, f.deps);
    assert.deepEqual(found.sessions, []);
  }
  await writeFile(full, "");
  await writeFile(path.join(f.agyLogDir, "transcript.jsonl"), "");
  const empty = await readReadableSession(f.root, { sessionId }, f.deps);
  assert.equal(empty.totalMessages, 0);
  assert.match(empty.notice, /No visible messages/);
});

test("Antigravity keeps full content and reads only a confirmed compact continuation in every mode", async t => {
  const f = await makeFixture(t);
  const sessionId = "antigravity-app:" + f.ids.agyId;
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  const full = path.join(f.agyLogDir, "transcript_full.jsonl");
  const compact = path.join(f.agyLogDir, "transcript.jsonl");
  const rows = (await fs.readFile(compact, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const serialize = items => items.map(item => JSON.stringify(item)).join("\n") + "\n";
  await writeFile(full, serialize(rows));
  const extra = { type: "USER_INPUT", content: "Add an acceptance case", step_index: 6, created_at: "2026-12-14T04:01:00Z",
    truncated_fields: ["content"], thinking: "NOT_VISIBLE" };
  await writeFile(compact, serialize([...rows.slice(0,4), { ...rows[4], content: "SHORT", truncated_fields: ["content"] }, extra]));
  await utimes(compact, 1000, 1000);
  const read = options => readReadableSession(f.root, { sessionId, ...options }, f.deps);
  const all = await read({});
  assert.equal(all.recordingCoverage, "compact_tail");
  assert.deepEqual(all.messages.map(m => m.text), ["Build cross-session reader", "Antigravity visible summary complete.", extra.content]);
  assert.equal(all.messages[2].sourceTruncated, true);
  assert.doesNotMatch(JSON.stringify(all), /SHORT|NOT_VISIBLE|PRIVATE_AGY|INTERNAL_SYSTEM_NOTICE|TOOL_OUTPUT_SECRET/);
  const last = await read({ mode: "outline", role: "user", limit: 1 });
  assert.equal(last.messages[0].index, 2);
  assert.equal((await read({ beforeIndex: last.nextBeforeIndex })).messages.at(-1).index, 1);
  assert.equal((await read({ mode: "search", query: "acceptance" })).messages[0].text, extra.content);
  assert.equal((await read({ fromIndex: 2, charOffset: 4 })).messages[0].text, extra.content.slice(4));
  await appendFile(compact, serialize([{ ...extra, step_index: 7, content: "x".repeat(1300) }]));
  const partial = (await read({ fromIndex: 3, maxChars: 1000 })).messages[0];
  assert.equal(partial.continueAt.expectedRecording, "transcript.jsonl");
  assert.equal((await read(partial.continueAt)).messages[0].text.length, 300);
  await appendFile(full, serialize([{ ...extra, content: "Complete acceptance case", truncated_fields: [] },
    { ...extra, step_index: 7, content: "y".repeat(2400), truncated_fields: [] }]));
  await assert.rejects(read(partial.continueAt), /Recording changed/);
  const caughtUp = await read({});
  assert.equal(caughtUp.recordingCoverage, undefined);
  assert.equal(caughtUp.totalMessages, 4);
  assert.equal(caughtUp.messages[2].text, "Complete acceptance case");
  assert.equal(caughtUp.messages.at(-1).text, "y".repeat(2400));
});

test("Antigravity never joins conflicting or inaccessible exports by modification time", async t => {
  const f = await makeFixture(t);
  const sessionId = "antigravity-app:" + f.ids.agyId;
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  const full = path.join(f.agyLogDir, "transcript_full.jsonl");
  const compact = path.join(f.agyLogDir, "transcript.jsonl");
  const question = { type: "USER_INPUT", created_at: "2026-12-14T04:00:00Z", step_index: 0, content: "Original" };
  const read = () => readReadableSession(f.root, { sessionId }, f.deps);
  for (const diff of [{ step_index: 1 }, { created_at: "2026-12-13T04:00:00Z" }, { type: "PLANNER_RESPONSE" }, { step_index: null }, {}]) {
    await writeFile(full, JSON.stringify({ ...question, ...diff }));
    const divergent = await read();
    assert.equal(divergent.recordingCoverage, "exports_differ");
    assert.match(divergent.notice, /native history/);
    assert.deepEqual(divergent.messages.map(m => m.text), ["Original"]);
  }
  await writeFile(full, JSON.stringify(question));
  await writeFile(compact, JSON.stringify({ ...question, step_index: 2 }));
  assert.equal((await read()).recordingCoverage, "exports_differ");
  await withExportError("lstat", "EMFILE", [compact], async () => {
    const retained = await read();
    assert.equal(retained.recordingCoverage, "compact_unavailable");
    assert.deepEqual(retained.messages.map(m => m.text), ["Original"]);
  });
  await withExportError("open", "EACCES", [compact], async () => {
    assert.deepEqual((await read()).messages.map(m => m.text), ["Original"]);
  });
  await fs.link(compact, path.join(f.base, "alternate-link.jsonl"));
  assert.equal((await read()).recordingCoverage, undefined);
});

async function withExportError(method, code, files, run) {
  const original = fs[method];
  fs[method] = async (file, ...args) => {
    if (typeof file === "string" && files.some(target => path.relative(target, file) === "")) {
      throw Object.assign(new Error(`fixture ${method} failure`), { code });
    }
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

test("Antigravity metadata permission failures select only the granted compact recording", async t => {
  const f = await makeFixture(t);
  const sessionId = `antigravity-app:${f.ids.agyId}`;
  const full = path.join(f.agyLogDir, "transcript_full.jsonl");
  await writeFile(full, JSON.stringify({ type: "USER_INPUT", content: "Unavailable full question" }) + "\n");
  const otherId = randomUUID();
  const otherLogs = path.join(f.deps.antigravityBrainDir, otherId, ".system_generated", "logs");
  await mkdir(otherLogs, { recursive: true });
  await writeFile(path.join(otherLogs, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", content: "Not granted" }) + "\n");
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });

  for (const method of ["lstat", "realpath"]) {
    for (const code of ["EACCES", "EPERM"]) {
      await t.test(`${method} ${code}`, () => withExportError(method, code, [full], async () => {
        const result = await readReadableSession(f.root, { sessionId }, f.deps);
        assert.equal(result.recording, "transcript.jsonl");
        assert.deepEqual(result.messages.map(m => [m.role, m.text]), [
          ["user", "Build cross-session reader"],
          ["assistant", "Antigravity visible summary complete."],
        ]);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE|TOOL_OUTPUT|SYSTEM_NOTICE|ADDITIONAL_METADATA|tool_calls/);
        for (const query of ["", f.ids.agyId]) {
          const listed = await listReadableSessions(f.root, { client: "antigravity-app", query }, f.deps);
          assert.deepEqual(listed.sessions.map(s => [s.id, s.title]), [[sessionId, "Build cross-session reader"]]);
        }
        await assert.rejects(readReadableSession(f.root, { sessionId: `antigravity-app:${otherId}` }, f.deps),
          { code: "cross_session_read_disabled" });
      }));
    }
  }
});

test("Antigravity distinguishes unavailable exports from unexpected errors and rejects a hard-linked fallback", async t => {
  const f = await makeFixture(t);
  const sessionId = `antigravity-app:${f.ids.agyId}`;
  const full = path.join(f.agyLogDir, "transcript_full.jsonl");
  const compact = path.join(f.agyLogDir, "transcript.jsonl");
  await fs.copyFile(compact, full);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  const read = () => readReadableSession(f.root, { sessionId }, f.deps);
  const list = () => listReadableSessions(f.root, { client: "antigravity-app" }, f.deps);
  const unavailable = async () => {
    await assert.rejects(read(), { code: "session_not_found" });
    const listed = await list();
    assert.deepEqual(listed.sessions, []);
    assert.deepEqual(listed.sources, [{ client: "antigravity-app", available: true }]);
  };
  for (const method of ["lstat", "realpath"]) {
    for (const code of ["EACCES", "EPERM"]) {
      await withExportError(method, code, [full, compact], unavailable);
    }
    await withExportError(method, "EMFILE", [full], async () => {
      await assert.rejects(read(), { code: "EMFILE" });
      assert.deepEqual((await list()).sources, [{ client: "antigravity-app", available: false }]);
    });
  }
  await fs.link(compact, path.join(f.base, "linked-compact.jsonl"));
  await withExportError("lstat", "EPERM", [full], unavailable);
});

test("Antigravity reports source truncation separately from recoverable pagination", async t => {
  const f = await makeFixture(t);
  const sessionId = "antigravity-app:" + f.ids.agyId;
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, allowSessionId: sessionId });
  const body = "字".repeat(999) + "🌙" + "<truncated 445 bytes>" + "尾".repeat(400);
  await appendFile(path.join(f.agyLogDir, "transcript.jsonl"), [
    { type: "USER_INPUT", content: "<USER_REQUEST>Question <truncated 12 bytes></USER_REQUEST>", truncated_fields: ["content"] },
    { type: "PLANNER_RESPONSE", content: body, truncated_fields: ["content", "thinking"] },
  ].map(item => JSON.stringify(item)).join("\n") + "\n");
  const read = options => readReadableSession(f.root, { sessionId, ...options }, f.deps);
  const result = await read({ fromIndex: 2 });
  assert.equal(result.recording, "transcript.jsonl");
  for (const item of result.messages) {
    assert.equal(item.sourceTruncated, true);
    assert.equal(item.truncated, true);
    assert.equal(item.continueAt, undefined);
  }
  assert.match(result.notice, /missing from the recording; continueAt cannot recover it/);
  for (const options of [{ mode: "outline" }, { mode: "search", query: "truncated" }]) {
    const page = await read({ fromIndex: 2, ...options });
    assert.ok(page.messages.every(item => item.sourceTruncated && item.truncated && !item.continueAt));
  }
  const first = (await read({ fromIndex: 3, maxChars: 1000 })).messages[0];
  assert.equal(first.text.length, 999);
  const last = (await read({ ...first.continueAt, maxChars: 1000 })).messages[0];
  assert.equal(first.text + last.text, body);
  assert.equal(last.sourceTruncated, true);
  assert.equal(last.truncated, true);
  assert.equal(last.continueAt, undefined);
});

test("a mismatched recording never supplies messages and a long Codex header is checked without the DB", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });
  const read = sessionId => readReadableSession(f.root, { sessionId }, f.deps);
  await rm(path.join(f.deps.desktopHome, "state_5.sqlite"));
  await writeFile(f.desktopFile, JSON.stringify({ type: "session_meta", payload: { id: f.ids.desktopId, padding: "x".repeat(70000), source: "vscode" } }) + "\n");
  await assert.rejects(read("codex-cli:" + f.ids.desktopId), { status: 404 });
  assert.equal((await read(f.ids.desktopId)).client, "codex-desktop");
  const foreign = JSON.stringify({ type: "user", sessionId: randomUUID(), message: { role: "user", content: "foreign" } });
  await appendFile(f.claudeFile, foreign);
  assert.equal((await read("claude:" + f.ids.claudeId)).totalMessages, 2);
  await writeFile(f.claudeFile, foreign);
  await assert.rejects(read("claude:" + f.ids.claudeId), { status: 404 });
  await rename(path.join(f.agyLogDir, "transcript.jsonl"), path.join(f.agyLogDir, "transcript_full.jsonl"));
  assert.equal((await read("antigravity-app:" + f.ids.agyId)).totalMessages, 2);
});

test("rejects directory junctions pointing outside trusted history roots", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });
  const outsideLogs = path.join(f.base, "outside-logs");
  await mkdir(outsideLogs, { recursive: true });
  await writeFile(path.join(outsideLogs, "transcript.jsonl"), JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "OUTSIDE_SECRET" }) + "\n", "utf8");
  const evilId = randomUUID();
  const evilParent = path.join(f.deps.antigravityBrainDir, evilId, ".system_generated");
  await mkdir(evilParent, { recursive: true });
  await symlink(outsideLogs, path.join(evilParent, "logs"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(readReadableSession(f.root, { sessionId: `antigravity-app:${evilId}` }, f.deps), { code: "session_not_found" });
});

test("dashboard /api/session-access and stdio MCP enforce policy end-to-end", async t => {
  const f = await makeFixture(t);
  const server = createDashboard({
    root: f.root,
    project: "demo",
    desktopWakeService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus: () => ({ currentVersion: "1.0.0", configured: false, status: "not_configured" }), check: async () => ({}), close() {} },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${baseUrl}/api/session`)).json();

  // Connect MCP stdio client (use os.tmpdir() as cwd so Windows never holds a directory handle on f.root)
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("src/server.mjs")],
    cwd: os.tmpdir(),
    env: { ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: "demo", USERPROFILE: f.base },
  });
  const client = new Client({ name: "session-reader-e2e", version: "1.0.0" });
  await client.connect(transport);

  try {
    const initial = await (await fetch(`${baseUrl}/api/session-access`)).json();
    assert.equal(initial.enabled, false);
    assert.equal(initial.revision, 0);
    assert.equal(initial.readOnly, false);
    const panelFile = path.join(f.root, ".runtime", "session-access-panel.json");
    await assert.rejects(fs.stat(panelFile), { code: "ENOENT" });

    const { tools } = await client.listTools();
    for (const [name, args] of [["cli_link_list_sessions", {}], ["cli_link_read_session", { sessionId: `codex-desktop:${f.ids.desktopId}` }]]) {
      const description = tools.find(tool => tool.name === name).description;
      assert.match(description, /prefer native same-app/i);
      assert.match(description, /shared/i);
      const denied = await client.callTool({ name, arguments: args });
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /disabled.*native same-app.*do not expand sharing/i);
    }

    // Enable via dashboard control POST
    const saveClients = async (expectedRevision, allowedClients) => (await fetch(`${baseUrl}/api/session-access`, {
      method: "POST",
      headers: { Origin: baseUrl, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken },
      body: JSON.stringify({ expectedRevision, enabled: true, allowedClients }),
    })).json();
    const updated = await saveClients(0, ["antigravity-app"]);
    assert.equal(updated.enabled, true);
    assert.equal(updated.revision, 1);
    assert.deepEqual(updated.allowedClients, ["antigravity-app"]);

    // Put an Antigravity transcript under USERPROFILE/.gemini/antigravity/brain for stdio MCP test
    const liveAgyId = randomUUID();
    const liveDir = path.join(f.base, ".gemini", "antigravity", "brain", liveAgyId, ".system_generated", "logs");
    await mkdir(liveDir, { recursive: true });
    await writeFile(path.join(liveDir, "transcript.jsonl"), [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-14T05:00:00Z", content: "<USER_REQUEST>\nHello from live MCP\n</USER_REQUEST>" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-14T05:00:05Z", content: "Live MCP reply." }),
    ].join("\n") + "\n", "utf8");

    const listed = await client.callTool({ name: "cli_link_list_sessions", arguments: { client: "antigravity-app" } });
    assert.notEqual(listed.isError, true, listed.content?.[0]?.text);
    assert.equal(listed.structuredContent.result.sessions.length, 1);
    assert.equal(listed.structuredContent.result.sessions[0].sessionId, liveAgyId);

    const read = await client.callTool({ name: "cli_link_read_session", arguments: { sessionId: `antigravity-app:${liveAgyId}` } });
    assert.notEqual(read.isError, true, read.content?.[0]?.text);
    assert.equal(read.structuredContent.result.messages.length, 2);
    assert.equal(read.structuredContent.result.messages[1].text, "Live MCP reply.");

    const missingAgyId = `antigravity-app:${randomUUID()}`;
    const missingList = await client.callTool({ name: "cli_link_list_sessions", arguments: { client: "antigravity-app", query: missingAgyId } });
    assert.notEqual(missingList.isError, true, missingList.content?.[0]?.text);
    assert.deepEqual(missingList.structuredContent.result, {
      sessions: [], sources: [{ client: "antigravity-app", available: true, exactLookupStatus: "recording_unavailable" }], truncated: false,
    });
    const missingRead = await client.callTool({ name: "cli_link_read_session", arguments: { sessionId: missingAgyId } });
    assert.equal(missingRead.isError, true);
    assert.equal(missingRead.content[0].text,
      "No readable local recording was found for this Antigravity App session. Try the app's native history.");

    // A matching App UUID never substitutes for a separate CLI grant.
    const cliDir = path.join(f.base, ".gemini", "antigravity-cli", "brain", liveAgyId, ".system_generated", "logs");
    await mkdir(cliDir, { recursive: true });
    await writeFile(path.join(cliDir, "transcript.jsonl"), JSON.stringify({ type: "USER_INPUT", content: "CLI question" }) + "\n");
    const cliRead = { name: "cli_link_read_session", arguments: { client: "antigravity-cli", sessionId: liveAgyId } };
    const denied = await client.callTool(cliRead);
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /not enabled for antigravity-cli/);
    const allowed = ["antigravity-app", "antigravity-cli"];
    assert.deepEqual((await saveClients(updated.revision, allowed)).allowedClients, allowed);
    assert.deepEqual((await (await fetch(`${baseUrl}/api/session-access`)).json()).allowedClients, allowed);
    const cliList = await client.callTool({ name: "cli_link_list_sessions", arguments: { client: "antigravity-cli" } });
    assert.deepEqual(cliList.structuredContent.result.sessions.map(s => s.id), [`antigravity-cli:${liveAgyId}`]);
    assert.equal((await client.callTool(cliRead)).structuredContent.result.messages[0].text, "CLI question");

    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await server.closeBackground();
    for (const [name, args] of [["cli_link_list_sessions", {}], ["cli_link_read_session", { sessionId: "antigravity-app:" + liveAgyId }],
      [cliRead.name, cliRead.arguments]]) {
      const paused = await client.callTool({ name, arguments: args });
      assert.equal(paused.isError, true);
      assert.match(paused.content[0].text, /Sharing paused/);
      assert.equal(paused.structuredContent, undefined);
    }
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "cli_link_list_tasks"));

    // Normalize helper sanity check
    assert.equal(normalizeSessionKey(`desktop:${liveAgyId}`), `codex-desktop:${liveAgyId}`);
    assert.equal(normalizeSessionKey(`codex://threads/${liveAgyId}`), `codex-desktop:${liveAgyId}`);
  } finally {
    await client.close();
    if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    await server.closeBackground();
  }
});

test("broken terminal projects reparse points (UNKNOWN) are skipped without failing Claude/all session listing", async context => {
  const f = await makeFixture(context);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true, allowedClients: ["codex-desktop", "codex-cli", "claude", "antigravity-app"] });
  const installRoot = path.join(f.base, "bridge-install");
  const brokenId = randomUUID();
  const brokenHome = path.join(installRoot, "homes", "terminals", brokenId);
  await mkdir(brokenHome, { recursive: true });
  const termDir = path.join(f.root, ".runtime", "terminals", "proj");
  await mkdir(termDir, { recursive: true });
  await writeFile(path.join(termDir, `${brokenId}.json`), JSON.stringify({
    id: brokenId, project: "proj", agentType: "claude", installationRoot: installRoot, homeDirectory: brokenHome,
  }));
  const brokenProjects = path.join(await fs.realpath(brokenHome), "projects");
  const original = fs.realpath;
  fs.realpath = async (file, ...options) => {
    if (path.resolve(String(file)).toLowerCase() === path.resolve(brokenProjects).toLowerCase()) {
      throw Object.assign(new Error(`UNKNOWN: unknown error, realpath '${file}'`), { code: "UNKNOWN" });
    }
    return original(file, ...options);
  };
  syncBuiltinESMExports();
  try {
    const all = await listReadableSessions(f.root, { client: "all" }, f.deps);
    assert.ok(all.sessions.some(s => s.client === "claude" && s.sessionId === f.ids.claudeId));
    assert.deepEqual(all.sessions.map(s => s.client).sort(), ["antigravity-app", "claude", "codex-cli", "codex-desktop"]);
  } finally {
    fs.realpath = original;
    syncBuiltinESMExports();
  }
});

test("client='all' isolates an unexpected single-source I/O failure so other clients still list", async context => {
  const f = await makeFixture(context);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true, allowedClients: ["codex-desktop", "codex-cli", "claude", "antigravity-app"] });
  const claudeProjects = path.join(f.deps.claudeHome, "projects");
  const original = fs.realpath;
  fs.realpath = async (file, ...options) => {
    if (path.resolve(String(file)).toLowerCase() === path.resolve(claudeProjects).toLowerCase()) {
      throw Object.assign(new Error(`EACCES: permission denied, realpath '${file}'`), { code: "EACCES" });
    }
    return original(file, ...options);
  };
  syncBuiltinESMExports();
  try {
    const all = await listReadableSessions(f.root, { client: "all" }, f.deps);
    assert.deepEqual(all.sessions.map(s => s.client).sort(), ["antigravity-app", "codex-cli", "codex-desktop"]);
    assert.deepEqual(all.sources.find(s => s.client === "claude"), { client: "claude", available: false });
    assert.deepEqual(all.sources.find(s => s.client === "antigravity-app"), { client: "antigravity-app", available: true });
    assert.deepEqual(all.sources.find(s => s.client === "codex-desktop"), { client: "codex-desktop", available: true });
  } finally {
    fs.realpath = original;
    syncBuiltinESMExports();
  }
});


test("malformed, truncated, and blank JSONL records are skipped across every readable client", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });

  for (const file of [f.desktopFile, f.claudeFile, path.join(f.agyLogDir, "transcript.jsonl")]) {
    const original = await fs.readFile(file, "utf8");
    await writeFile(file, `\n{\"truncated record\n  \n${original}`, "utf8");
  }

  const desktop = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
  }, f.deps);
  assert.equal(desktop.totalMessages, 3);
  assert.equal(desktop.messages[0].text, "Please optimize cold startup speed.");

  const claude = await readReadableSession(f.root, {
    sessionId: `claude:${f.ids.claudeId}`,
  }, f.deps);
  assert.deepEqual(claude.messages.map(message => message.text), [
    "Inspect Claude history parser",
    "Claude visible answer ready.",
  ]);

  const antigravity = await readReadableSession(f.root, {
    sessionId: `antigravity-app:${f.ids.agyId}`,
  }, f.deps);
  assert.deepEqual(antigravity.messages.map(message => message.text), [
    "Build cross-session reader",
    "Antigravity visible summary complete.",
  ]);
});

test("empty recordings and sessions containing only internal messages produce empty public pages", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });

  await writeFile(f.claudeFile, [
    JSON.stringify({
      type: "user",
      sessionId: f.ids.claudeId,
      timestamp: "2026-12-14T03:00:00.000Z",
      isMeta: true,
      message: { role: "user", content: "<environment_context>non-public context</environment_context>" },
    }),
    JSON.stringify({
      type: "assistant",
      sessionId: f.ids.claudeId,
      timestamp: "2026-12-14T03:01:00.000Z",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "private planning" }] },
    }),
  ].join("\n") + "\n", "utf8");

  const emptyId = randomUUID();
  const emptyLogs = path.join(f.deps.antigravityBrainDir, emptyId, ".system_generated", "logs");
  await mkdir(emptyLogs, { recursive: true });
  await writeFile(path.join(emptyLogs, "transcript.jsonl"), "", "utf8");

  const claude = await readReadableSession(f.root, {
    sessionId: `claude:${f.ids.claudeId}`,
  }, f.deps);
  assert.equal(claude.totalMessages, 0);
  assert.deepEqual(claude.messages, []);

  const antigravity = await readReadableSession(f.root, {
    sessionId: `antigravity-app:${emptyId}`,
  }, f.deps);
  assert.equal(antigravity.totalMessages, 0);
  assert.deepEqual(antigravity.messages, []);
});

test("pagination boundaries and UTF-16 continuation offsets stay deterministic", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });

  const beforeZero = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    beforeIndex: 0,
  }, f.deps);
  assert.deepEqual(beforeZero.messages, []);
  assert.equal(beforeZero.nextBeforeIndex, null);

  const firstOnly = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    fromIndex: 0,
    beforeIndex: 1,
    limit: 10,
  }, f.deps);
  assert.deepEqual(firstOnly.messages.map(message => message.index), [0]);
  assert.equal(firstOnly.nextFromIndex, null);

  const middle = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    fromIndex: 1,
    beforeIndex: 3,
    limit: 1,
  }, f.deps);
  assert.deepEqual(middle.messages.map(message => message.index), [1]);
  assert.equal(middle.nextFromIndex, 2);

  const pastEnd = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    fromIndex: 99,
  }, f.deps);
  assert.deepEqual(pastEnd.messages, []);
  assert.equal(pastEnd.nextFromIndex, null);

  const reversePage = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    beforeIndex: 3,
    limit: 1,
  }, f.deps);
  assert.deepEqual(reversePage.messages.map(message => message.index), [2]);
  assert.equal(reversePage.nextBeforeIndex, 2);
  const reverseNext = await readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    beforeIndex: reversePage.nextBeforeIndex,
    limit: 1,
  }, f.deps);
  assert.deepEqual(reverseNext.messages.map(message => message.index), [1]);
  assert.equal(reverseNext.nextBeforeIndex, 1);

  await assert.rejects(readReadableSession(f.root, {
    sessionId: `codex-desktop:${f.ids.desktopId}`,
    charOffset: 1,
  }, f.deps), { code: "invalid_session_request" });

  const unicodeText = "甲".repeat(999) + "🌙尾";
  await appendFile(f.cliFile, JSON.stringify({
    type: "response_item",
    timestamp: "2026-12-14T02:02:00.000Z",
    payload: {
      type: "message",
      role: "assistant",
      channel: "final",
      content: [{ type: "output_text", text: unicodeText }],
    },
  }) + "\n", "utf8");
  const first = await readReadableSession(f.root, {
    sessionId: `codex-cli:${f.ids.codexCliId}`,
    fromIndex: 2,
    maxChars: 1000,
  }, f.deps);
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].text.length, 999);
  assert.ok(first.messages[0].text.isWellFormed());
  assert.deepEqual(first.messages[0].continueAt, { fromIndex: 2, charOffset: 999 });

  const rest = await readReadableSession(f.root, {
    sessionId: `codex-cli:${f.ids.codexCliId}`,
    ...first.messages[0].continueAt,
    maxChars: 1000,
  }, f.deps);
  assert.equal(rest.messages[0].text, "🌙尾");
  assert.ok(rest.messages[0].text.isWellFormed());
  assert.equal(rest.messages[0].continueAt, undefined);
});

test("all-client filtering is case-insensitive and falls back from an unreadable full Antigravity export", async t => {
  const f = await makeFixture(t);
  await configureSessionAccessPolicy(f.root, { expectedRevision: 0, enabled: true });

  const cliMatch = await listReadableSessions(f.root, {
    client: "all",
    query: "cLi WoRk",
  }, f.deps);
  assert.deepEqual(cliMatch.sessions.map(session => session.id), [`codex-cli:${f.ids.codexCliId}`]);

  const archivedHidden = await listReadableSessions(f.root, {
    client: "codex-desktop",
    query: "ICON",
  }, f.deps);
  assert.deepEqual(archivedHidden.sessions, []);

  const archivedShown = await listReadableSessions(f.root, {
    client: "codex-desktop",
    query: "ICON",
    includeArchived: true,
  }, f.deps);
  assert.deepEqual(archivedShown.sessions.map(session => session.sessionId), [f.ids.archivedDesktopId]);

  const noMatch = await listReadableSessions(f.root, {
    client: "all",
    query: "no-record-has-this-label",
  }, f.deps);
  assert.deepEqual(noMatch.sessions, []);

  const fullFile = path.join(f.agyLogDir, "transcript_full.jsonl");
  await writeFile(fullFile, JSON.stringify({
    type: "PLANNER_RESPONSE",
    content: "This full export should not be selected while unreadable.",
  }) + "\n", "utf8");
  await withExportError("open", "EACCES", [fullFile], async () => {
    const fallback = await readReadableSession(f.root, {
      sessionId: `antigravity-app:${f.ids.agyId}`,
    }, f.deps);
    assert.equal(fallback.recording, "transcript.jsonl");
    assert.equal(fallback.messages.at(-1).text, "Antigravity visible summary complete.");
  });
});
