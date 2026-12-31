import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";
import {
  configureSessionAccessPolicy, listReadableSessions, normalizeSessionKey, parseSessionRef, readReadableSession,
} from "../src/session-reader.mjs";

const desktop = "codex-desktop", cli = "codex-cli";
const header = (id, source = "vscode") => JSON.stringify({ type: "session_meta", payload: { id, source } });
const message = (text, role = "user", channel) => JSON.stringify({ type: "response_item", payload: {
  type: "message", role, channel, content: [{ type: role === "user" ? "input_text" : "output_text", text }],
} });
const compress = (...lines) => zlib.zstdCompressSync(lines.join("\r\n"));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home"), active = path.join(home, "sessions"), archive = path.join(home, "archived_sessions");
  await mkdir(active, { recursive: true });
  await mkdir(archive);
  const file = path.join(home, "state_5.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, title TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER, rollout_path TEXT)");
  db.close();
  function insert(id, source, pointer, archived = false) {
    const db = new DatabaseSync(file);
    try {
      db.prepare("INSERT INTO threads VALUES (?, ?, 'example', NULL, ?, 1, ?)").run(id, source, Number(archived), pointer);
    } finally { db.close(); }
  }
  await configureSessionAccessPolicy(root, { expectedRevision: 0, enabled: true, allowedClients: [desktop, cli] });
  const deps = { codexHome: home, currentSessionPanel: async () => "test-panel" };
  const read = (sessionId, options = {}) => readReadableSession(root, { sessionId, ...options }, deps);
  const list = (input = {}) => listReadableSessions(root, input, deps);
  return { root, home, active, archive, insert, read, list };
}

test("only full session agent IDs normalize, and client hints must agree", () => {
  const id = randomUUID();
  for (const [prefix, client] of [["agy-app", "antigravity-app"], ["agy-cli", "antigravity-cli"], [desktop, desktop]]) {
    const value = ` ${prefix}-${id} `.toUpperCase();
    const canonical = `${client}:${id}`;
    assert.equal(normalizeSessionKey(value), canonical);
    assert.deepEqual(parseSessionRef(value, client), { client, sessionId: id, canonical });
    assert.throws(() => parseSessionRef(value, client === "antigravity-app" ? cli : "antigravity-app"),
      { code: "invalid_session_request", status: 400 });
  }
  for (const invalid of ["agy-app-invalid", `agy-app-../${id}`, `agy-cli-${id.slice(1)}`, `agy-cli-${id}-extra`,
    `codex-desktop-created-${id}`, ...["terminal", "controller", "web-draft", "cli-link", cli].map(prefix => `${prefix}-${id}`)]) {
    assert.equal(normalizeSessionKey(invalid), null);
    assert.throws(() => parseSessionRef(invalid), { code: "invalid_session_request", status: 400 });
  }
});

test("listed active and archived Desktop/CLI rows resolve compressed and stale namespaced pointers", async t => {
  const f = await fixture(t);
  // These directories are intentionally outside the date-based fallback walk.
  const cases = [["vscode", false, false], ["desktop", true, true], ["cli", true, false], ["exec", false, true]];
  const ids = [];
  for (const [source, archived, explicit] of cases) {
    const id = randomUUID();
    const folder = path.join(archived ? f.archive : f.active, source);
    await mkdir(folder);
    const plain = path.join(folder, `rollout-${id}_${randomUUID()}.jsonl`);
    await writeFile(`${plain}.zst`, compress("", "  ", header(id, source), message(source)));
    f.insert(id, source, path.toNamespacedPath(explicit ? `${plain}.zst` : plain), archived);
    ids.push(id);
  }
  assert.equal((await f.list()).sessions.length, 2);
  const all = await f.list({ includeArchived: true });
  assert.deepEqual(all.sessions.map(row => row.sessionId).sort(), [...ids].sort());
  for (const row of all.sessions) {
    const page = await f.read(row.id);
    assert.equal(page.id, row.id);
    assert.match(page.recording, /\.jsonl\.zst$/);
    assert.equal(page.messages[0].text, cases[ids.indexOf(row.sessionId)][0]);
  }
  const agent = `codex-desktop-${ids[0]}`.toUpperCase();
  assert.equal((await f.read(agent)).id, `${desktop}:${ids[0]}`);
  assert.deepEqual((await f.list({ query: agent })).sessions.map(row => row.sessionId), [ids[0]]);
  await assert.rejects(f.list({ client: cli, query: agent }), { code: "invalid_session_request" });
});

test("plain siblings win with a compressed DB pointer and during a date-folder walk", async t => {
  const f = await fixture(t);
  const dir = path.join(f.active, "2026", "12", "01");
  await mkdir(dir, { recursive: true });
  for (const direct of [true, false]) {
    const id = randomUUID(), file = path.join(dir, `rollout-${id}.jsonl`);
    if (direct) f.insert(id, "vscode", `${file}.zst`);
    await writeFile(`${file}.zst`, compress(header(id), message("compressed")));
    assert.equal((await f.read(id)).messages[0].text, "compressed");
    await writeFile(file, [header(id), message("plain")].join("\n"));
    assert.equal((await f.read(id)).messages[0].text, "plain");
  }
});

test("compressed page selection, search counts, outline and continuations match plain JSONL", async t => {
  const f = await fixture(t), id = randomUUID();
  const file = path.join(f.active, `rollout-${id}.jsonl`);
  const text = "a".repeat(999) + "🙂" + "b".repeat(38000) + " match";
  const lines = ["", header(id), "not JSON", message("first match"), "", message("working", "assistant", "commentary"),
    message("hidden match", "assistant"), message(text), message("match " + "c".repeat(800), "assistant", "final"),
    message("match " + "d".repeat(700)), message("last match", "assistant", "final")];
  const cases = [{}, { mode: "outline" }, { beforeIndex: 5, limit: 2 }, { fromIndex: 1, beforeIndex: 5, limit: 2 },
    { maxChars: 1000 }, { beforeIndex: 3, maxChars: 1000 }, { fromIndex: 2, maxChars: 1000 },
    { role: "assistant" }, { role: "user", beforeIndex: 4 }, { fromIndex: 9 }, { beforeIndex: 0 },
    ...[{ limit: 2 }, { fromIndex: 0, limit: 1 }, { maxChars: 1000 }, { role: "assistant" }, { beforeIndex: 3 }]
      .map(options => ({ mode: "search", query: "MATCH", ...options }))];
  const read = async options => {
    const { recording, ...page } = await f.read(`${desktop}:${id}`, options);
    return page;
  };
  await writeFile(file, lines.join("\r\n"));
  const expected = [];
  for (const options of cases) expected.push(await read(options));
  await rm(file);
  await writeFile(`${file}.zst`, compress(...lines));
  for (const [i, options] of cases.entries()) assert.deepEqual(await read(options), expected[i]);
  const first = (await read({ fromIndex: 2, maxChars: 1000 })).messages[0];
  assert.deepEqual(first.continueAt, { fromIndex: 2, charOffset: 999 });
  const rest = await read({ ...first.continueAt, maxChars: 64000 });
  assert.equal(rest.messages.length, 1);
  assert.equal(first.text + rest.messages[0].text, text);
  await assert.rejects(read({ fromIndex: 2, charOffset: 1000 }), { code: "invalid_session_request" });
  assert.deepEqual(await readdir(f.active), [path.basename(file) + ".zst"]);
});

test("the stat cache avoids reindexing; replacement rebuilds ordinals across frame boundaries", async t => {
  const f = await fixture(t), id = randomUUID();
  const file = path.join(f.archive, `rollout-${id}.jsonl.zst`);
  await writeFile(file, compress(header(id), message("one")));
  const handle = await open(file);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  // Force split frame/block headers in both passes, including a frame with no size field.
  const original = prototype.createReadStream;
  const streams = t.mock.method(prototype, "createReadStream", function (options) {
    return original.call(this, { ...options, highWaterMark: 7 });
  });
  const read = () => f.read(`${desktop}:${id}`);
  assert.equal((await read()).totalMessages, 1);
  assert.equal(streams.mock.callCount(), 2);
  assert.equal((await read()).messages[0].text, "one");
  assert.equal(streams.mock.callCount(), 3);
  const last = zlib.zstdCompressSync(message("three"), { params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } });
  await writeFile(file, Buffer.concat([compress(header(id), "", message("two"), ""), last]));
  assert.deepEqual((await read()).messages.map(item => item.text), ["two", "three"]);
  assert.equal(streams.mock.callCount(), 5);
});

test("rejects wrong identities, links, and traversal outside the recording directories", async t => {
  const f = await fixture(t), id = randomUUID();
  const name = `rollout-${id}.jsonl.zst`, file = path.join(f.active, name);
  const denied = () => assert.rejects(f.read(`${desktop}:${id}`), { code: "session_not_found" });
  await writeFile(file, compress(header(randomUUID()), message("wrong id")));
  await denied();
  await writeFile(file, compress(header(id, "cli"), message("wrong client")));
  await denied();
  await rm(file);
  const outside = path.join(f.home, "elsewhere");
  await mkdir(outside);
  await writeFile(path.join(outside, name), compress(header(id), message("not shared")));
  f.insert(id, "vscode", [f.active, "..", "elsewhere", name].join(path.sep));
  await denied();
  await link(path.join(outside, name), file);
  await denied();
  await rm(file);
  await symlink(outside, path.join(f.active, "2026"), process.platform === "win32" ? "junction" : "dir");
  if (process.platform !== "win32") await symlink(path.join(outside, name), file);
  await denied();
  const other = randomUUID(), otherName = `rollout-${other}.jsonl.zst`;
  await writeFile(path.join(outside, otherName), compress(header(other), message("not shared")));
  f.insert(other, "vscode", path.toNamespacedPath(path.join(f.active, "2026", otherName)));
  await assert.rejects(f.read(`${desktop}:${other}`), { code: "session_not_found" });
});

test("invalid, truncated and corrupt frames never return partial history or poison the cache", async t => {
  const f = await fixture(t), id = randomUUID();
  const file = path.join(f.active, `rollout-${id}.jsonl.zst`);
  const valid = compress(header(id), message("first"), message("x".repeat(400000)));
  const invalid = Buffer.from(valid);
  invalid[0] ^= 1;
  const checksum = zlib.zstdCompressSync([header(id), message("check")].join("\n"), {
    params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
  });
  checksum[checksum.length - 1] ^= 1;
  const read = () => f.read(`${desktop}:${id}`, { fromIndex: 0, limit: 1 });
  for (const data of [invalid, valid.subarray(0, 6), valid.subarray(0, -1), checksum,
    Buffer.concat([valid, compress("extra").subarray(0, -1)]), compress(header(id), message("first"), header(randomUUID()))]) {
    await writeFile(file, data);
    await assert.rejects(read(), error => ["session_not_found", "session_history_unavailable"].includes(error.code));
  }
  await writeFile(file, valid);
  assert.equal((await read()).totalMessages, 2);
});
