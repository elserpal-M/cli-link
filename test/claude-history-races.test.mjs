import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectClaudeSession, listClaudeHistory } from "../src/claude-history.mjs";
import { listConversations } from "../src/session-catalog.mjs";
import { listTerminals } from "../src/terminals.mjs";

async function fixture(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "cli-link-history-races-"));
  t.after(async () => {
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    await fsp.rm(directory, { recursive: true, force: true });
  });
  const profile = path.join(directory, "profile"), homeDirectory = path.join(profile, ".claude");
  const shared = path.join(homeDirectory, "projects"), root = path.join(directory, "store");
  const options = { homeDirectory, userHomeDirectory: profile };
  const deps = { baseEnv: { USERPROFILE: profile }, codexHome: path.join(profile, ".codex") };
  const native = async name => {
    const id = randomUUID(), folder = path.join(shared, name), file = path.join(folder, id + ".jsonl");
    await fsp.mkdir(folder, { recursive: true });
    const body = JSON.stringify({ type: "user", sessionId: id, cwd: directory,
      message: { role: "user", content: "PRIVATE_FIXTURE_TRANSCRIPT" } }) + "\n";
    await fsp.writeFile(file, body);
    return { id, file, folder, body };
  };
  const removed = await native("a-removed"), kept = await native("z-kept");
  return { directory, profile, options, deps, root, shared, removed, kept,
    inspect: extra => inspectClaudeSession({ ...options, sessionId: removed.id }, extra),
    list: () => listClaudeHistory(options), catalog: () => listConversations(root, { client: "claude" }, deps) };
}

async function withFsMethod(object, method, wrapper, action) {
  const original = object[method];
  object[method] = wrapper(original); syncBuiltinESMExports();
  try { return await action(); }
  finally { object[method] = original; syncBuiltinESMExports(); }
}
const samePath = (actual, expected) => path.resolve(String(actual)) === path.resolve(expected);

for (const kind of ["project-directory", "transcript-open", "transcript-stat"]) {
  test(`external Claude deletion during ${kind} leaves the other conversation visible`, async t => {
    const f = await fixture(t); let removed = false;
    let result;
    if (kind === "project-directory") {
      result = await withFsMethod(fsp, "readdir", original => async (file, options) => {
        if (!removed && samePath(file, f.removed.folder)) {
          removed = true; await fsp.rename(f.removed.folder, path.join(f.directory, "removed-project"));
        }
        return original(file, options);
      }, f.list);
    } else if (kind === "transcript-open") {
      result = await withFsMethod(fs, "createReadStream", original => (file, options) => {
        if (!removed && samePath(file, f.removed.file)) { removed = true; fs.unlinkSync(file); }
        return original(file, options);
      }, f.list);
    } else {
      result = await withFsMethod(fsp, "lstat", original => async (file, options) => {
        if (!removed && samePath(file, f.removed.file)) { removed = true; await fsp.unlink(file); }
        return original(file, options);
      }, f.list);
    }
    assert.equal(removed, true);
    assert.equal(result.incomplete, false, "a confirmed missing entry is absent, not a failed whole source");
    assert.deepEqual(result.sessions.map(row => row.id), [f.kept.id]);
    assert.equal(await fsp.readFile(f.kept.file, "utf8"), f.kept.body);
    assert.deepEqual((await f.catalog()).sessions.map(row => row.sessionId), [f.kept.id]);
    await assert.rejects(fsp.lstat(f.removed.file), { code: "ENOENT" });
  });
}

for (const stage of ["root", "open", "final-stat", "cached-directory"]) {
  test(`Claude inspection reports missing when external deletion happens at ${stage}`, async t => {
    const f = await fixture(t); let removed = false, stats = 0;
    const action = async () => {
      if (stage === "cached-directory") return f.inspect({ readDirectory: async (directory, options) => {
        if (!removed && samePath(directory, f.removed.folder)) {
          removed = true; await fsp.rename(directory, path.join(f.directory, "removed-project"));
        }
        return fsp.readdir(directory, options);
      } });
      return f.inspect();
    };
    let result;
    if (stage === "root") result = await withFsMethod(fsp, "readdir", original => async (directory, options) => {
      if (!removed && samePath(directory, f.shared)) {
        removed = true; await fsp.rename(directory, path.join(f.directory, "removed-root"));
      }
      return original(directory, options);
    }, action);
    else if (stage === "open") result = await withFsMethod(fs, "createReadStream", original => (file, options) => {
      if (!removed && samePath(file, f.removed.file)) { removed = true; fs.unlinkSync(file); }
      return original(file, options);
    }, action);
    else if (stage === "final-stat") result = await withFsMethod(fsp, "lstat", original => async (file, options) => {
      if (samePath(file, f.removed.file) && ++stats === 2) { removed = true; await fsp.unlink(file); }
      return original(file, options);
    }, action);
    else result = await action();
    assert.equal(removed, true);
    assert.deepEqual(result, { state: "missing", title: null, version: null });
    await assert.rejects(fsp.lstat(f.removed.file), { code: "ENOENT" });
  });
}

test("global catalog keeps surviving rows if a discovered Claude project disappears before source resolution", async t => {
  const f = await fixture(t); let removed = false;
  const result = await withFsMethod(fsp, "realpath", original => async (file, options) => {
    if (!removed && samePath(file, f.removed.folder)) {
      removed = true; await fsp.rename(f.removed.folder, path.join(f.directory, "removed-project"));
    }
    return original(file, options);
  }, f.catalog);
  assert.equal(removed, true); assert.equal(result.incomplete, true);
  assert.deepEqual(result.sessions.map(row => row.sessionId), [f.kept.id]);
  assert.equal(result.total, 1); assert.equal(result.sessions[0].blockedReason, "external_session_unverified");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FIXTURE_TRANSCRIPT/);
  const refreshed = await f.catalog();
  assert.equal(refreshed.incomplete, false); assert.equal(refreshed.total, 1);
  assert.equal(await fsp.readFile(f.kept.file, "utf8"), f.kept.body);
});

test("a shared Claude root removed during listing stays absent and is never recreated", async t => {
  const f = await fixture(t); let removed = false;
  const result = await withFsMethod(fsp, "readdir", original => async (directory, options) => {
    if (!removed && samePath(directory, f.shared)) {
      removed = true; await fsp.rename(directory, path.join(f.directory, "removed-root"));
    }
    return original(directory, options);
  }, f.list);
  assert.equal(removed, true); assert.deepEqual(result, { sessions: [], incomplete: false });
  await assert.rejects(fsp.lstat(f.shared), { code: "ENOENT" });
});

test("a registered exited window becomes missing on the same refresh that loses its Claude transcript", async t => {
  const f = await fixture(t), id = randomUUID(), at = new Date().toISOString();
  const record = { schemaVersion: 1, id, project: "fixture", agentType: "claude", agentId: "agent-" + id,
    nativeSessionId: f.removed.id, homeDirectory: f.options.homeDirectory, cwd: f.directory,
    installationRoot: path.join(f.directory, "installation"), title: "Removed window", status: "exited",
    runId: randomUUID(), revision: 4, history: [], requests: [], createdAt: at, updatedAt: at };
  const file = path.join(f.root, ".runtime", "terminals", record.project, id + ".json");
  await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, JSON.stringify(record));
  let removed = false;
  const result = await withFsMethod(fs, "createReadStream", original => (file, options) => {
    if (!removed && samePath(file, f.removed.file)) { removed = true; fs.unlinkSync(file); }
    return original(file, options);
  }, () => listTerminals(f.root, record.project, { ...f.deps, isAlive: () => false,
    readActivity: async () => null, readProcessStartTimes: async () => [], codexQueueAvailable: false }, { client: "claude" }));
  assert.equal(removed, true);
  const window = result.terminals.find(row => row.id === id);
  assert.equal(window.observation.state, "exited");
  assert.equal(window.session.state, "missing", "the existing home filter can now remove this stale shell");
  assert.equal(window.canManageSession, false); assert.equal(window.requiresNewSession, true);
  assert.equal((await f.catalog()).sessions.some(row => row.sessionId === f.removed.id), false);
  assert.equal(await fsp.readFile(f.kept.file, "utf8"), f.kept.body);
});

test("access failures and unsupported files remain unavailable rather than becoming confirmed deletions", async t => {
  const f = await fixture(t);
  await withFsMethod(fsp, "readdir", original => async (directory, options) => {
    if (samePath(directory, f.removed.folder)) throw Object.assign(new Error("fixture denied"), { code: "EACCES" });
    return original(directory, options);
  }, async () => {
    await assert.rejects(f.list(), { code: "EACCES" });
    await assert.rejects(f.inspect({ readDirectory: fsp.readdir }), { code: "EACCES" });
    const result = await f.catalog();
    assert.equal(result.incomplete, true);
    assert.equal(result.sources.find(source => source.id === "external:claude").available, false);
  });
  await fsp.unlink(f.removed.file); await fsp.mkdir(f.removed.file);
  const result = await f.list();
  assert.equal(result.incomplete, true); assert.deepEqual(result.sessions.map(row => row.id), [f.kept.id]);
  await assert.rejects(f.inspect(), { code: "invalid_session" });
  assert.equal(await fsp.readFile(f.kept.file, "utf8"), f.kept.body);
});
