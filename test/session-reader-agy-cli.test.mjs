import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  configureSessionAccessPolicy, listReadableSessions, normalizeSessionKey,
  parseSessionRef, readReadableSession, readSessionAccessPolicy,
} from "../src/session-reader.mjs";

const cli = "antigravity-cli";
const app = "antigravity-app";
const ref = id => `${cli}:${id}`;
const cliBrain = home => path.join(home, ".gemini", cli, "brain");
const compact = "transcript.jsonl", full = "transcript_full.jsonl";
const user = (content, step = 0) => ({ type: "USER_INPUT", step_index: step,
  created_at: `2026-12-01T00:00:0${step}Z`, content: `<USER_REQUEST>${content}</USER_REQUEST><META>hidden</META>` });
const reply = (content, step = 1) => ({ type: "PLANNER_RESPONSE", step_index: step,
  created_at: `2026-12-01T00:00:0${step}Z`, content, thinking: "hidden" });

async function transcript(brain, id, rows, name = compact) {
  const logs = path.join(brain, id, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  const file = path.join(logs, name);
  await writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  return file;
}

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "session-reader-agy-cli-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "shared"), home = path.join(base, "user");
  const deps = { env: { USERPROFILE: home }, claudeHome: path.join(home, ".claude"), currentSessionPanel: async () => "test-panel" };
  const configure = (settings, expectedRevision = 0) => configureSessionAccessPolicy(root, { expectedRevision, ...settings });
  const list = (options = {}) => listReadableSessions(root, { client: cli, ...options }, deps);
  const read = (sessionId, options = {}) => readReadableSession(root, { sessionId, ...options }, deps);
  async function terminal(project, nativeSessionId, overrides = {}) {
    const id = randomUUID(), installationRoot = path.join(base, "install");
    const homeDirectory = path.join(installationRoot, "homes", "terminals", id);
    const dir = path.join(root, ".runtime", "terminals", project);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${id}.json`), JSON.stringify({ id, project, nativeSessionId,
      agentType: "antigravity", installationRoot, homeDirectory, title: `${project} window`, cwd: `workspace-${project}`, ...overrides }));
    return { main: cliBrain(homeDirectory), google: cliBrain(path.join(homeDirectory, "google-account")) };
  }
  return { root, base, deps, configure, list, read, terminal, brain: cliBrain(home), appBrain: path.join(home, ".gemini", "antigravity", "brain") };
}

async function directoryLink(source, dest) {
  await mkdir(path.dirname(dest), { recursive: true });
  await symlink(source, dest, process.platform === "win32" ? "junction" : "dir");
}

test("agy CLI defaults off; saved four-client policies never gain CLI access on reload or update", async t => {
  const f = await fixture(t), id = randomUUID();
  const oldClients = ["codex-desktop", "codex-cli", "claude", app];
  const initial = await readSessionAccessPolicy(f.root);
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.allowedClients, [...oldClients, cli]);
  await transcript(f.brain, id, [user("Not yet shared")]);
  await assert.rejects(f.list(), { code: "cross_session_read_disabled" });
  await assert.rejects(f.read(ref(id)), { status: 403 });
  const saved = { schemaVersion: 1, revision: 7, enabled: true, allowedClients: oldClients, allowedSessionIds: [] };
  await mkdir(path.join(f.root, ".runtime"), { recursive: true });
  await writeFile(path.join(f.root, ".runtime", "session-access.json"), JSON.stringify(saved));
  assert.deepEqual(await readSessionAccessPolicy(f.root), saved);
  assert.deepEqual((await f.configure({ allowSessionId: `${app}:${id}` }, 7)).allowedClients, oldClients);
  assert.deepEqual(await f.list(), { sessions: [], sources: [], truncated: false });
  assert.ok(!(await f.list({ client: "all" })).sources.some(s => s.client === cli));
  await assert.rejects(f.read(id, { client: cli }), { code: "cross_session_client_not_allowed", status: 403 });
});

test("a single agy CLI reference grants only that UUID and client, even with sharing switched off", async t => {
  const f = await fixture(t), id = randomUUID(), other = randomUUID();
  const key = ref(id).toUpperCase();
  assert.equal(normalizeSessionKey(` ${key} `), ref(id));
  assert.deepEqual(parseSessionRef(key), { client: cli, sessionId: id, canonical: ref(id) });
  assert.throws(() => parseSessionRef(key, app), { code: "invalid_session_request" });
  assert.equal(normalizeSessionKey(`${cli}:../${id}`), null);
  const { main } = await f.terminal("unshared", other);
  await transcript(main, id, [user("Earlier chat")]);
  await transcript(main, other, [user("Not shared")]);
  await transcript(f.appBrain, id, [user("App not shared")]);
  const policy = await f.configure({ allowSessionId: key });
  assert.equal(policy.enabled, false);
  assert.deepEqual(policy.allowedSessionIds, [ref(id)]);
  for (const query of ["", id, key, `AGY-CLI-${id}`]) {
    const result = await f.list({ client: "all", query });
    assert.deepEqual(result.sessions.map(row => [row.id, row.title]), [[ref(id), "Earlier chat"]]);
    assert.doesNotMatch(JSON.stringify(result), /unshared|Not shared/);
  }
  assert.deepEqual((await f.list({ query: other })).sessions, []);
  assert.equal((await f.read(id, { client: "all" })).id, ref(id));
  assert.equal((await f.read(`agy-cli-${id}`)).id, ref(id));
  await assert.rejects(f.read(ref(other)), { status: 403 });
  await assert.rejects(f.read(`${app}:${id}`), { status: 403 });
  await f.configure({ revokeSessionId: key }, 1);
  await assert.rejects(f.read(key), { code: "cross_session_read_disabled" });
});

test("client grant discovers registered homes, shared and separate Google profiles and standalone agy CLI", async t => {
  const f = await fixture(t), a = randomUUID(), b = randomUUID(), standalone = randomUUID();
  const first = await f.terminal("alpha", a), second = await f.terminal("beta", b);
  await transcript(first.main, a, [user("Managed export")]);
  await directoryLink(first.main, first.google);
  await transcript(second.google, b, [user("Google export")]);
  await transcript(f.brain, a, [user("Duplicate without binding")]);
  await transcript(f.brain, standalone, [user("Standalone export")]);
  await transcript(f.appBrain, standalone, [user("App export")]);
  await f.configure({ enabled: true, allowedClients: [cli] });
  const all = await f.list({ client: "all" });
  assert.deepEqual(all.sources, [{ client: cli, available: true }]);
  assert.deepEqual(all.sessions.map(s => s.id).sort(), [a, b, standalone].map(ref).sort());
  for (const [id, project, text] of [[a, "alpha", "Managed export"], [b, "beta", "Google export"]]) {
    const row = all.sessions.find(s => s.sessionId === id);
    const page = await f.read(id, { client: cli });
    for (const result of [row, page]) {
      assert.equal(result.title, `${project} window`);
      assert.equal(result.project, project);
      assert.equal(result.cwd, `workspace-${project}`);
    }
    assert.equal(page.messages[0].text, text);
    for (const query of [ref(id), row.title.toUpperCase(), row.cwd]) {
      assert.deepEqual((await f.list({ query })).sessions, [row]);
    }
  }
  assert.equal((await f.read(standalone)).title, "Standalone export");
  assert.equal((await f.list({ limit: 1 })).truncated, true);
  await assert.rejects(f.read(`${app}:${standalone}`), { status: 403 });
  await assert.rejects(f.list({ query: standalone, messageId: "app-only" }), { code: "invalid_session_request" });
  await f.configure({ allowedClients: [app, cli] }, 1);
  const both = await f.list({ client: "all", query: standalone });
  assert.deepEqual(both.sessions.map(s => s.client).sort(), [app, cli]);
  assert.ok(!("cliLink" in both.sessions.find(s => s.client === cli)));
  await assert.rejects(f.read(standalone, { client: "all" }), { code: "session_id_ambiguous" });
  assert.equal((await f.read(ref(standalone), { client: "all" })).title, "Standalone export");
});

test("agy CLI compares full and compact exports, pages visible messages and pins continuations to their source", async t => {
  const f = await fixture(t), id = randomUUID();
  const brain = path.join(f.base, "injected");
  f.deps.antigravityCliBrainDir = brain;
  const long = "A".repeat(999) + "🌊" + " more text";
  const start = [user("Find the waves"), reply("First answer")];
  const tail = [user("Next question", 2), { ...reply(long, 3), truncated_fields: ["content"] }];
  await transcript(brain, id, [...start, { type: "TOOL_RESULT", content: "hidden" }], full);
  await transcript(brain, id, [...start, ...tail]);
  await f.configure({ allowSessionId: ref(id) });
  const read = options => f.read(ref(id), options);
  const outline = await read({ mode: "outline" });
  assert.equal(outline.recordingCoverage, "compact_tail");
  assert.equal(outline.recording, full);
  assert.deepEqual(outline.messages.map(m => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(outline.messages.at(-1).truncated, true);
  assert.doesNotMatch(JSON.stringify(outline), /hidden/);
  const found = await read({ mode: "search", query: "QUESTION", role: "user" });
  assert.deepEqual(found.messages.map(m => m.text), ["Next question"]);
  const last = await read({ limit: 2 });
  assert.equal(last.nextBeforeIndex, 2);
  assert.deepEqual((await read({ beforeIndex: last.nextBeforeIndex })).messages.map(m => m.index), [0, 1]);
  const first = await read({ mode: "messages", fromIndex: 0, limit: 3 });
  assert.equal(first.nextFromIndex, 3);
  const [piece] = (await read({ fromIndex: first.nextFromIndex, maxChars: 1000 })).messages;
  assert.equal(piece.sourceTruncated, true);
  assert.deepEqual(piece.continueAt, { fromIndex: 3, charOffset: 999, expectedRecording: compact });
  assert.equal(piece.text + (await read(piece.continueAt)).messages[0].text, long);
  await transcript(brain, id, [...start, ...tail], full);
  await assert.rejects(read(piece.continueAt), { code: "session_history_unavailable" });
  assert.equal((await read({ maxChars: 1000 })).messages[0].continueAt.expectedRecording, full);
  await transcript(brain, id, [user("Conflicting question")], full);
  const conflict = await read();
  assert.equal(conflict.recordingCoverage, "exports_differ");
  assert.deepEqual(conflict.messages.map(m => m.text), ["Conflicting question"]);
  await transcript(brain, id, [{ type: "SYSTEM", content: "hidden" }], full);
  const fallback = await read();
  assert.equal(fallback.recordingCoverage, "compact_only");
  assert.equal(fallback.recording, compact);
  assert.equal(fallback.title, "Find the waves");
  assert.equal((await f.list()).sessions[0].title, fallback.title);
});

test("missing, denied and redirected agy CLI histories cannot expose other files or break all-client reads", async t => {
  const f = await fixture(t), id = randomUUID(), valid = randomUUID();
  const outside = path.join(f.base, "elsewhere");
  const foreign = await transcript(outside, id, [user("Outside")]);
  await transcript(f.appBrain, valid, [user("Available App")]);
  await f.configure({ enabled: true, allowedClients: [app, cli] });
  const assertOffline = async () => {
    const result = await f.list({ client: "all" });
    assert.deepEqual(result.sources.find(s => s.client === cli), { client: cli, available: false });
    assert.deepEqual(result.sessions.map(s => s.client), [app]);
  };
  await assertOffline();
  const redirected = await f.terminal("redirected", id);
  await directoryLink(outside, redirected.main);
  await directoryLink(f.appBrain, redirected.google);
  await transcript(cliBrain(f.base), id, [user("Unowned")]);
  await f.terminal("wrong-home", id, { homeDirectory: f.base });
  await assertOffline();
  const broken = await f.terminal("broken", id);
  await directoryLink(path.join(f.base, "missing"), broken.main);
  const denied = await f.terminal("denied", id);
  await transcript(denied.main, id, [user("Denied")]);
  const real = fs.realpath;
  const actual = await real(denied.main);
  fs.realpath = async (file, ...args) => {
    if (!path.relative(file, actual)) throw Object.assign(new Error("Unreadable"), { code: "EACCES" });
    return real(file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assertOffline();
    await directoryLink(path.join(outside, id), path.join(f.brain, id));
    const hardLinked = randomUUID();
    const logs = path.join(f.brain, hardLinked, ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    await link(foreign, path.join(logs, compact));
    await transcript(f.brain, valid, [user("Available CLI")]);
    const all = await f.list({ client: "all" });
    assert.deepEqual(all.sessions.map(s => s.id).sort(), [`${app}:${valid}`, ref(valid)]);
    for (const blocked of [id, hardLinked]) {
      await assert.rejects(f.read(ref(blocked)), { code: "session_not_found" });
    }
  } finally {
    fs.realpath = real;
    syncBuiltinESMExports();
  }
});
