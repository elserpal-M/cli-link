import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";

const native = { ...fs };
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-lock-direct-"));
  t.after(async () => {
    Object.assign(fs, native); syncBuiltinESMExports();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true, force: true });
  });
  const lock = path.join(root, "held.lock");
  return { root, lock, file: path.join(lock, "owner.json"), release: await acquireDirectoryLock(lock) };
}

test("an ordinary owned lock releases without recursive traversal and can be acquired again", async t => {
  const { root, lock, release } = await fixture(t);
  let recursive = 0;
  fs.rm = async (...args) => { recursive++; return native.rm(...args); };
  syncBuiltinESMExports();
  await release();
  assert.equal(recursive, 0);
  const next = await acquireDirectoryLock(lock, { waitMs: 0 });
  await next();
  assert.deepEqual(await fs.readdir(root), []);
});

test("release keeps contenders blocked until the owned directory is atomically detached", { timeout: 10000 }, async t => {
  const { lock, file, release } = await fixture(t);
  let enter, resume;
  const entered = new Promise(resolve => { enter = resolve; });
  const paused = new Promise(resolve => { resume = resolve; });
  fs.rename = async (...args) => { enter(); await paused; return native.rename(...args); };
  syncBuiltinESMExports();
  let finished = false;
  const releasing = release().then(() => { finished = true; });
  try {
    await entered;
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).pid, process.pid);
    assert.equal(finished, false);
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
  } finally { resume(); await releasing; }
  fs.rename = native.rename; syncBuiltinESMExports();
  const next = await acquireDirectoryLock(lock, { waitMs: 0 });
  await next();
});

test("delayed cleanup cannot remove a successor after the orphan timeout", { timeout: 10000 }, async t => {
  for (const extra of [false, true]) await t.test(extra ? "recursive fallback" : "ordinary cleanup", async t => {
    const { root, lock, file, release } = await fixture(t);
    if (extra) await fs.mkdir(path.join(lock, ".recovery"));
    const entered = Promise.withResolvers(), resumed = Promise.withResolvers();
    const originalNow = Date.now;
    let paused = false;
    fs.rmdir = async (...args) => {
      if (!paused) { paused = true; entered.resolve(); await resumed.promise; }
      return native.rmdir(...args);
    };
    syncBuiltinESMExports();
    const releasing = release();
    let next;
    try {
      await entered.promise;
      Date.now = () => originalNow() + 61000;
      next = await acquireDirectoryLock(lock, { waitMs: 0 });
      Date.now = originalNow;
      const owner = await fs.readFile(file, "utf8");
      resumed.resolve();
      await releasing;
      assert.equal(await fs.readFile(file, "utf8"), owner);
      await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
    } finally {
      Date.now = originalNow;
      resumed.resolve();
      await releasing;
      await next?.();
    }
    assert.deepEqual(await fs.readdir(root), []);
    Object.assign(fs, native); syncBuiltinESMExports();
  });
});

test("concurrent and repeated release calls cannot act on a successor", { timeout: 10000 }, async t => {
  const { lock, file, release } = await fixture(t);
  const originalOwner = await fs.readFile(file, "utf8");
  const resumed = Promise.withResolvers();
  let reads = 0;
  fs.readFile = async (target, ...args) => {
    if (target === file && ++reads <= 2) {
      // Model both releases having observed the same owner, with the second
      // read returning only after the first release and the next acquisition.
      if (reads === 2) await resumed.promise;
      return originalOwner;
    }
    return native.readFile(target, ...args);
  };
  syncBuiltinESMExports();
  const first = release(), second = release();
  let next;
  try {
    await first;
    next = await acquireDirectoryLock(lock, { waitMs: 0 });
    const successor = await native.readFile(file, "utf8");
    resumed.resolve();
    await second;
    await release();
    assert.equal(await native.readFile(file, "utf8"), successor);
  } finally {
    resumed.resolve();
    await Promise.allSettled([first, second]);
    fs.readFile = native.readFile; syncBuiltinESMExports();
    await next?.();
  }
});

test("a failed detach leaves the original owner intact without deleting anything", async t => {
  const { lock, file, release } = await fixture(t);
  const before = await fs.readFile(file, "utf8");
  fs.rename = async () => { throw Object.assign(new Error("Synthetic sharing failure"), { code: "EPERM" }); };
  fs.unlink = fs.rmdir = fs.rm = async () => { assert.fail("a failed detach cannot authorize cleanup"); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EPERM" });
  assert.equal(await fs.readFile(file, "utf8"), before);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "EPERM" });
  assert.equal(await fs.readFile(file, "utf8"), before);
});

test("the next local acquisition finishes its own failed release without restarting the process", async t => {
  const { root, lock, file, release } = await fixture(t);
  const before = await fs.readFile(file, "utf8");
  fs.rename = async () => { throw Object.assign(new Error("Synthetic detach failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  assert.equal(await native.readFile(file, "utf8"), before);
  fs.rename = native.rename; syncBuiltinESMExports();
  const next = await acquireDirectoryLock(lock, { waitMs: 0 });
  const successor = await native.readFile(file, "utf8");
  assert.notEqual(successor, before);
  await release();
  assert.equal(await native.readFile(file, "utf8"), successor);
  await next();
  assert.deepEqual(await fs.readdir(root), []);
});

test("a failed release can be retried explicitly and concurrent retries share one detach", async t => {
  const { root, lock, release } = await fixture(t);
  fs.rename = async () => { throw Object.assign(new Error("Synthetic detach failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  let detaches = 0;
  fs.rename = async (...args) => { detaches++; return native.rename(...args); };
  syncBuiltinESMExports();
  await Promise.all([release(), release(), release()]);
  assert.equal(detaches, 1);
  assert.deepEqual(await fs.readdir(root), []);
});

test("retrying a failed release cannot detach a changed owner", async t => {
  const { lock, file, release } = await fixture(t);
  fs.rename = async () => { throw Object.assign(new Error("Synthetic detach failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  const owner = { ...JSON.parse(await native.readFile(file, "utf8")), token: "successor" };
  await fs.writeFile(file, JSON.stringify(owner));
  fs.rename = async () => assert.fail("a replacement owner must not be detached");
  syncBuiltinESMExports();
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
  await release();
  assert.deepEqual(JSON.parse(await native.readFile(file, "utf8")), owner);
});

test("an unfinished protected operation is never treated as a failed release", async t => {
  const { lock, file, release } = await fixture(t);
  const before = await fs.readFile(file, "utf8");
  fs.rename = async () => assert.fail("a held lock must not be detached");
  syncBuiltinESMExports();
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, staleMs: 0 }), { code: "LOCK_BUSY" });
  assert.equal(await native.readFile(file, "utf8"), before);
  fs.rename = native.rename; syncBuiltinESMExports();
  await release();
});

test("a local release retry fits inside a short acquisition wait", { skip: process.platform !== "win32" }, async t => {
  const { lock, release } = await fixture(t);
  fs.rename = async () => { throw Object.assign(new Error("Synthetic detach failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  let attempts = 0;
  fs.rename = async () => { attempts++; throw Object.assign(new Error("Synthetic sharing failure"), { code: "EPERM" }); };
  syncBuiltinESMExports();
  const started = performance.now();
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 60 }), { code: "EPERM" });
  assert.ok(performance.now() - started < 600, "recovery must not add the full release backoff");
  assert.ok(attempts < 7);
  fs.rename = native.rename; syncBuiltinESMExports();
  await release();
});

test("a failed detached cleanup remains retryable without touching a successor", async t => {
  const { root, lock, file, release } = await fixture(t);
  fs.unlink = fs.rm = async () => { throw Object.assign(new Error("Synthetic cleanup failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  fs.unlink = native.unlink; fs.rm = native.rm; syncBuiltinESMExports();
  const next = await acquireDirectoryLock(lock, { waitMs: 0 });
  const successor = await native.readFile(file, "utf8");
  await release();
  assert.equal(await native.readFile(file, "utf8"), successor);
  await next();
  assert.deepEqual(await fs.readdir(root), []);
});

test("a nonwaiting contender does not join an already running release retry", { timeout: 10000 }, async t => {
  const { root, lock, release } = await fixture(t);
  fs.rename = async () => { throw Object.assign(new Error("Synthetic detach failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  fs.rename = async (...args) => { entered.resolve(); await resume.promise; return native.rename(...args); };
  syncBuiltinESMExports();
  const retrying = release();
  let deadline, contender;
  try {
    await entered.promise;
    contender = acquireDirectoryLock(lock, { waitMs: 0 }).then(async done => {
      await done();
      assert.fail("a nonwaiting contender must finish before the paused release");
    }, error => assert.equal(error.code, "LOCK_BUSY"));
    await Promise.race([
      contender,
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("nonwaiting acquisition joined the paused release")), 500); }),
    ]);
  } finally {
    clearTimeout(deadline);
    resume.resolve();
    await Promise.allSettled([retrying, contender]);
  }
  assert.deepEqual(await fs.readdir(root), []);
});

test("Windows release retries transient sharing failures without dropping the owner", { skip: process.platform !== "win32" }, async t => {
  const { root, lock, file, release } = await fixture(t);
  const before = await fs.readFile(file, "utf8");
  let attempts = 0;
  fs.rename = async (...args) => {
    assert.equal(await native.readFile(file, "utf8"), before);
    if (++attempts <= 2) throw Object.assign(new Error("Synthetic reader sharing failure"), { code: "EPERM" });
    return native.rename(...args);
  };
  syncBuiltinESMExports();
  await Promise.all([release(), release()]);
  assert.equal(attempts, 3);
  assert.deepEqual(await fs.readdir(root), []);
  fs.rename = native.rename; syncBuiltinESMExports();
  const next = await acquireDirectoryLock(lock, { waitMs: 0 });
  await next();
});

test("a Windows sharing retry rechecks ownership before detaching", { skip: process.platform !== "win32" }, async t => {
  const { file, release } = await fixture(t);
  const replacement = { ...JSON.parse(await fs.readFile(file, "utf8")), token: "replacement-owner" };
  let attempts = 0;
  fs.rename = async () => {
    attempts++;
    await fs.writeFile(file, JSON.stringify(replacement));
    throw Object.assign(new Error("Synthetic reader sharing failure"), { code: "EPERM" });
  };
  syncBuiltinESMExports();
  await release();
  assert.equal(attempts, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), replacement);
});

test("concurrent filesystem readers can repeatedly acquire and release one lock", { timeout: 15000 }, async t => {
  const { root, lock, file, release } = await fixture(t);
  await release();
  let inside = 0, completed = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let iteration = 0; iteration < 10; iteration++) {
      const done = await acquireDirectoryLock(lock, { waitMs: 10000 });
      try {
        inside++;
        assert.equal(inside, 1);
        assert.equal(JSON.parse(await fs.readFile(file, "utf8")).pid, process.pid);
      } finally { inside--; await done(); }
      completed++;
    }
  }));
  assert.equal(completed, 40);
  assert.deepEqual(await fs.readdir(root), []);
});

test("an obsolete release cannot remove a replacement owner", async t => {
  const { lock, file, release } = await fixture(t);
  const owner = JSON.parse(await fs.readFile(file, "utf8"));
  owner.token = "replacement-owner";
  await fs.writeFile(file, JSON.stringify(owner));
  await release();
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), owner);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
});

test("extra recovery contents retain the previous recursive cleanup", async t => {
  const { root, lock, release } = await fixture(t);
  await fs.mkdir(path.join(lock, ".recovery"));
  await fs.writeFile(path.join(lock, ".recovery", "extra"), "owned lock recovery data");
  let recursive = 0;
  fs.rm = async (...args) => { recursive++; return native.rm(...args); };
  syncBuiltinESMExports();
  await release();
  assert.equal(recursive, 1);
  assert.deepEqual(await fs.readdir(root), []);
});

test("direct removal errors fall back once and preserve cleanup failures", async t => {
  for (const method of ["unlink", "rmdir"]) await t.test(method, async t => {
    const { root, release } = await fixture(t);
    let recursive = 0;
    fs[method] = async () => { throw Object.assign(new Error("Synthetic sharing failure"), { code: "EPERM" }); };
    fs.rm = async (...args) => { recursive++; return native.rm(...args); };
    syncBuiltinESMExports();
    await release();
    assert.equal(recursive, 1);
    assert.deepEqual(await fs.readdir(root), []);
    Object.assign(fs, native); syncBuiltinESMExports();
  });
  const { release } = await fixture(t);
  fs.unlink = async () => { throw Object.assign(new Error("Synthetic sharing failure"), { code: "EPERM" }); };
  fs.rm = async () => { throw Object.assign(new Error("Synthetic persistent cleanup failure"), { code: "EACCES" }); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
});

test("unreadable ownership fails before any removal", async t => {
  const { file, release } = await fixture(t);
  const before = await fs.readFile(file);
  fs.readFile = async () => { throw Object.assign(new Error("Synthetic owner permission failure"), { code: "EACCES" }); };
  fs.rename = fs.unlink = fs.rmdir = fs.rm = async () => { assert.fail("unreadable ownership cannot authorize removal"); };
  syncBuiltinESMExports();
  await assert.rejects(release(), { code: "EACCES" });
  assert.deepEqual(await native.readFile(file), before);
});
