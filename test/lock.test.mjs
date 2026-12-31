import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { readWindowsProcessStartTimes } from "../src/process-observation.mjs";

test("live coordinator locks cannot be taken twice and dead owners are reclaimed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-lock-"));
  const lock = path.join(root, ".coordinator.lock");
  try {
    let release = await acquireDirectoryLock(lock, { waitMs: 0 });
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
    await release();
    await mkdir(lock);
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 999991, token: "orphan" }));
    release = await acquireDirectoryLock(lock, { waitMs: 0 });
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
    await release();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const ownerAt = "2026-09-25T00:00:00.000Z";
const birthAt = offset => new Date(Date.parse(ownerAt) + offset).toISOString();
const observedPid = 410001;

async function ownerFixture(t, owner = { pid: observedPid, token: "old-owner", createdAt: ownerAt }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-lock-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = path.join(root, ".lock");
  await mkdir(lock);
  const file = path.join(lock, "owner.json");
  await writeFile(file, JSON.stringify(owner));
  const alive = t.mock.method(process, "kill", (pid, signal) => {
    assert.equal(signal, 0, "Lock recovery must never terminate a process");
    assert.ok([observedPid, process.pid].includes(pid));
    return true;
  });
  return { lock, file, owner, alive };
}

test("a reused live PID cannot keep an abandoned directory lock busy", async t => {
  const { lock, file } = await ownerFixture(t);
  let reads = 0;
  const release = await acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async pids => {
    reads++;
    assert.deepEqual(pids, [observedPid]);
    return [{ pid: observedPid, startedAt: birthAt(60000) }];
  } });
  t.after(release);
  assert.equal(reads, 2, "Reclaiming requires a fresh identity check inside the recovery reservation");
  const owner = JSON.parse(await readFile(file, "utf8"));
  assert.equal(owner.pid, process.pid);
  assert.notEqual(owner.token, "old-owner");
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
});

test("original or uncertain lock owners remain protected", async t => {
  const cases = [
    { name: "original process", offset: -1000 },
    { name: "creation-time tolerance", offset: 2000 },
    { name: "missing process metadata" },
    { name: "query failure", error: true },
    { name: "legacy owner without a timestamp", createdAt: null, offset: 60000 },
    { name: "invalid owner timestamp", createdAt: "unknown", offset: 60000 },
  ];
  for (const sample of cases) await t.test(sample.name, async t => {
    const { lock, file } = await ownerFixture(t, { pid: observedPid, token: "protected", createdAt: "createdAt" in sample ? sample.createdAt : ownerAt });
    const before = await readFile(file);
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
      if (sample.error) throw new Error("Synthetic process metadata failure");
      return "offset" in sample ? [{ pid: observedPid, startedAt: birthAt(sample.offset) }] : [];
    } }), { code: "LOCK_BUSY" });
    assert.deepEqual(await readFile(file), before);
  });
});

test("recent live locks avoid process metadata queries during short hook waits", async t => {
  const { lock, file } = await ownerFixture(t, { pid: observedPid, token: "recent", createdAt: new Date().toISOString() });
  const before = await readFile(file);
  let reads = 0;
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
    reads++;
    return [{ pid: observedPid, startedAt: new Date().toISOString() }];
  } }), { code: "LOCK_BUSY" });
  assert.equal(reads, 0, "A normal cross-process lock wait must not launch PowerShell");
  assert.deepEqual(await readFile(file), before);
});

test("busy polling confirms the same live owner once per acquisition and a later call rechecks PID reuse", async t => {
  const { lock, file, alive } = await ownerFixture(t);
  const before = await readFile(file);
  let now = Date.now(), probes = 0, reads = 0;
  t.mock.method(Date, "now", () => now);
  alive.mock.mockImplementation((pid, signal) => {
    assert.equal(signal, 0);
    assert.ok([observedPid, process.pid].includes(pid));
    probes++;
    now += 100;
    return true;
  });
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 450, readProcessStartTimes: async () => {
    reads++;
    return [{ pid: observedPid, startedAt: birthAt(-1000) }];
  } }), { code: "LOCK_BUSY" });
  assert.equal(reads, 1);
  assert.ok(probes > 1, "every busy poll still checks whether the process exists");
  assert.deepEqual(await readFile(file), before);

  const release = await acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
    reads++;
    return [{ pid: observedPid, startedAt: birthAt(60000) }];
  } });
  t.after(release);
  assert.equal(reads, 3, "the next acquisition and its reclamation both get fresh evidence");
});

test("busy polling queries a changed owner instead of reusing the earlier positive observation", async t => {
  for (const field of ["token", "createdAt"]) await t.test(field, async t => {
    const { lock, file, owner } = await ownerFixture(t);
    const replacement = { ...owner, [field]: field === "token" ? "replacement" : birthAt(1000) };
    let reads = 0;
    const release = await acquireDirectoryLock(lock, { waitMs: 2000, readProcessStartTimes: async () => {
      reads++;
      if (reads === 1) {
        await writeFile(file, JSON.stringify(replacement));
        return [{ pid: observedPid, startedAt: birthAt(-1000) }];
      }
      return [{ pid: observedPid, startedAt: birthAt(60000) }];
    } });
    t.after(release);
    assert.equal(reads, 3, "the changed identity is checked again before and during recovery");
    assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
  });
});

test("busy polling never retains an uncertain process observation", async t => {
  const { lock } = await ownerFixture(t);
  let reads = 0;
  const release = await acquireDirectoryLock(lock, { waitMs: 2000, readProcessStartTimes: async () =>
    ++reads === 1 ? [] : [{ pid: observedPid, startedAt: birthAt(60000) }],
  });
  t.after(release);
  assert.equal(reads, 3);
});

test("busy polling observes a confirmed owner's exit without another system query", async t => {
  const { lock, file, alive } = await ownerFixture(t);
  let reads = 0, exited = false;
  alive.mock.mockImplementation((pid, signal) => {
    assert.equal(signal, 0);
    assert.ok([observedPid, process.pid].includes(pid));
    if (pid === observedPid && exited) throw Object.assign(new Error("Synthetic exited owner"), { code: "ESRCH" });
    return true;
  });
  const release = await acquireDirectoryLock(lock, { waitMs: 2000, readProcessStartTimes: async () => {
    reads++;
    exited = true;
    return [{ pid: observedPid, startedAt: birthAt(-1000) }];
  } });
  t.after(release);
  assert.equal(reads, 1);
  assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
});

test("short lock waits share their remaining budget across both stale-PID checks", async t => {
  const { lock, file } = await ownerFixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const budgets = [];
  const release = await acquireDirectoryLock(lock, { waitMs: 750, readProcessStartTimes: async (pids, options) => {
    assert.deepEqual(pids, [observedPid]);
    budgets.push(options?.timeoutMs);
    now += budgets.length === 1 ? 600 : 50;
    return [{ pid: observedPid, startedAt: birthAt(60000) }];
  } });
  t.after(release);
  assert.deepEqual(budgets, [750, 150]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
});

test("a timed-out Windows PID query cannot exceed a short wait or authorize reclamation", async t => {
  const { lock, file } = await ownerFixture(t);
  const before = await readFile(file);
  let now = Date.now(), calls = 0, queryBudget;
  t.mock.method(Date, "now", () => now);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 750, readProcessStartTimes: (pids, options) =>
    readWindowsProcessStartTimes(pids, { ...options, platform: "win32", env: {}, clock: () => now, exec: async (_file, _args, query) => {
      calls++;
      queryBudget = query.timeout;
      now += query.timeout;
      throw Object.assign(new Error("Synthetic process query timeout"), { killed: true });
    } }),
  }), { code: "LOCK_BUSY" });
  assert.equal(calls, 1);
  assert.equal(queryBudget, 750);
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(stat(path.join(lock, ".recovery")), { code: "ENOENT" });
});

test("an expired wait keeps the old lock when there is no time for its second identity check", async t => {
  const { lock, file } = await ownerFixture(t);
  const before = await readFile(file);
  let now = Date.now(), reads = 0;
  t.mock.method(Date, "now", () => now);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 750, readProcessStartTimes: async () => {
    reads++;
    now += 750;
    return [{ pid: observedPid, startedAt: birthAt(60000) }];
  } }), { code: "LOCK_BUSY" });
  assert.equal(reads, 1);
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(stat(path.join(lock, ".recovery")), { code: "ENOENT" });
});

test("a second identity observation that becomes uncertain prevents reclamation", async t => {
  const { lock, file } = await ownerFixture(t);
  const before = await readFile(file);
  let reads = 0;
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () =>
    ++reads === 1 ? [{ pid: observedPid, startedAt: birthAt(60000) }] : [],
  }), { code: "LOCK_BUSY" });
  assert.equal(reads, 2);
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(stat(path.join(lock, ".recovery")), { code: "ENOENT" });
});

test("changed lock ownership is rechecked before deleting an abandoned lock", async t => {
  for (const change of ["token", "createdAt"]) await t.test(change, async t => {
    const { lock, file, owner } = await ownerFixture(t);
    const replacement = { ...owner, [change]: change === "token" ? "new-owner" : birthAt(120000) };
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
      await writeFile(file, JSON.stringify(replacement));
      return [{ pid: observedPid, startedAt: birthAt(60000) }];
    } }), { code: "LOCK_BUSY" });
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), replacement);
  });
});

test("a failed stale-lock recovery releases its own reservation for the next acquisition", async t => {
  for (const phase of ["owner recheck", "lock removal"]) await t.test(phase, async t => {
    const { lock, file } = await ownerFixture(t);
    const before = await readFile(file);
    const originalReadFile = fs.readFile, originalRm = fs.rm;
    let ownerReads = 0, failed = false;
    const failure = () => {
      failed = true;
      throw Object.assign(new Error("Synthetic recovery sharing violation"), { code: "EPERM" });
    };
    fs.readFile = async (target, ...args) => {
      if (target === file && ++ownerReads === 2 && phase === "owner recheck") failure();
      return originalReadFile(target, ...args);
    };
    fs.rm = async (target, ...args) => {
      if (target === lock && phase === "lock removal" && !failed) failure();
      return originalRm(target, ...args);
    };
    syncBuiltinESMExports();
    const options = { waitMs: 0, readProcessStartTimes: async () => [{ pid: observedPid, startedAt: birthAt(60000) }] };
    try { await assert.rejects(acquireDirectoryLock(lock, options), { code: "EPERM" }); }
    finally { fs.readFile = originalReadFile; fs.rm = originalRm; syncBuiltinESMExports(); }
    assert.equal(failed, true);
    assert.deepEqual(await readFile(file), before);
    await assert.rejects(stat(path.join(lock, ".recovery")), { code: "ENOENT" });
    const release = await acquireDirectoryLock(lock, options);
    t.after(release);
    assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
  });
});

test("a contender does not clean a recovery reservation it did not create", async t => {
  const { lock, file } = await ownerFixture(t);
  const before = await readFile(file);
  const recovery = path.join(lock, ".recovery"), witness = path.join(recovery, "other-contender");
  await mkdir(recovery);
  await writeFile(witness, "preserve");
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0,
    readProcessStartTimes: async () => [{ pid: observedPid, startedAt: birthAt(60000) }],
  }), { code: "LOCK_BUSY" });
  assert.deepEqual(await readFile(file), before);
  assert.equal(await readFile(witness, "utf8"), "preserve");
});

test("a reclaimer killed after reserving the orphan cannot strand it or admit two successors", { timeout: 15000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-reclaimer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, ".bridge-activity.lock");
  await mkdir(target);
  await writeFile(path.join(target, "owner.json"), JSON.stringify({ pid: 999991, token: "old" }));
  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { acquireDirectoryLock } from ${JSON.stringify(new URL("../src/lock.mjs", import.meta.url).href)};
    const rm = fs.rm;
    fs.rm = async (file, options) => {
      if (file !== process.argv[1]) return rm(file, options);
      process.send("reserved");
      await new Promise(() => setInterval(() => {}, 60000));
    };
    syncBuiltinESMExports();
    await acquireDirectoryLock(process.argv[1], { waitMs: 0 });
  `, target], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const exit = once(child, "exit");
  try {
    assert.deepEqual(await Promise.race([once(child, "message"), exit]), ["reserved", undefined]);
    await assert.rejects(acquireDirectoryLock(target, { waitMs: 0 }), { code: "LOCK_BUSY" });
  } finally { child.kill(); await exit; }
  const contenders = await Promise.allSettled([acquireDirectoryLock(target, { waitMs: 1500 }), acquireDirectoryLock(target, { waitMs: 1500 })]);
  const owners = contenders.filter(row => row.status === "fulfilled");
  try {
    assert.equal(owners.length, 1, JSON.stringify(contenders.map(row => row.status === "fulfilled" ? "acquired"
      : { code: row.reason.code, errno: row.reason.errno ?? row.reason.errcode, syscall: row.reason.syscall })));
    assert.equal(contenders.find(row => row.status === "rejected").reason.code, "LOCK_BUSY");
    assert.equal(JSON.parse(await readFile(path.join(target, "owner.json"), "utf8")).pid, process.pid);
  } finally { for (const owner of owners) await owner.value(); }
});

test("a same-boot legacy recovery directory with unknown ownership stays reserved", async t => {
  const { lock, file } = await ownerFixture(t);
  const reservation = path.join(lock, ".recovery");
  await mkdir(reservation);
  const before = await readFile(file);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0,
    readProcessStartTimes: async () => [{ pid: observedPid, startedAt: birthAt(60000) }],
  }), { code: "LOCK_BUSY" });
  assert.deepEqual(await readFile(file), before);
  assert.ok((await stat(reservation)).isDirectory());
});

test("Windows project transactions retain a legacy reservation even if its old reclaimer resumes", { skip: process.platform !== "win32" }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-legacy-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = path.join(root, ".workflow.lock"), marker = path.join(lock, ".recovery"), owner = path.join(lock, "owner.json");
  const options = { waitMs: 0, preserveLegacyWorkflow: true };
  await mkdir(marker, { recursive: true });
  const initial = JSON.stringify({ pid: 999991, token: "original", createdAt: new Date().toISOString() });
  await writeFile(owner, initial);
  const ownerId = (await stat(owner)).ino, dirId = (await stat(marker)).ino;
  await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" }, "a newly reserved recovery gets its opportunity");
  const actualTime = Date.now;
  t.mock.method(Date, "now", () => actualTime() + 61_000);
  const witness = path.join(marker, "unrelated");
  await writeFile(witness, "keep");
  await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" });
  assert.equal(await readFile(witness, "utf8"), "keep");
  await fs.unlink(witness);

  const release = await acquireDirectoryLock(lock, options);
  try {
    await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" });
    // The old implementation may already be between its identity check and rm.
    await assert.rejects(rm(lock, { recursive: true, force: true }), error => ["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code));
    await assert.rejects(mkdir(marker), { code: "EEXIST" });
    await assert.rejects(mkdir(lock), { code: "EEXIST" });
    assert.equal(await readFile(owner, "utf8"), initial);
    assert.equal((await stat(marker)).ino, dirId);
  } finally { await release(); }
  await release();
  assert.deepEqual(await fs.readdir(marker), []);
  assert.equal((await stat(owner)).ino, ownerId);

  const child = spawn(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
    import { acquireDirectoryLock } from ${JSON.stringify(new URL("../src/lock.mjs", import.meta.url).href)};
    const real = Date.now; Date.now = () => real() + 61000;
    await acquireDirectoryLock(process.argv[1], {waitMs:0, preserveLegacyWorkflow:true});
    process.send("holding"); setInterval(() => {}, 60000);
  `, lock], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const exited = once(child, "exit");
  try {
    assert.deepEqual(await Promise.race([once(child, "message"), exited]), ["holding", undefined]);
    await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" });
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; }
  const recovered = await acquireDirectoryLock(lock, options);
  await recovered();
  assert.equal(await readFile(owner, "utf8"), initial);
  assert.equal((await stat(marker)).ino, dirId);
  assert.deepEqual(await fs.readdir(marker), []);
  await writeFile(owner, JSON.stringify({ pid: process.pid, token: "live", createdAt: new Date(Date.now()).toISOString() }));
  await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" });
  await fs.unlink(owner);
  await assert.rejects(acquireDirectoryLock(lock, options), { code: "LOCK_BUSY" });
});

test("failed stale recovery cannot remove a successor's reservation or owner", async t => {
  const { lock, file } = await ownerFixture(t);
  const recovery = path.join(lock, ".recovery");
  const originalRm = fs.rm;
  const successor = { pid: process.pid, token: "successor", createdAt: new Date().toISOString() };
  let replaced = false;
  fs.rm = async (target, ...args) => {
    if (target !== lock || replaced) return originalRm(target, ...args);
    replaced = true;
    await fs.rename(lock, `${lock}.detached-fixture`);
    await mkdir(lock);
    await writeFile(file, JSON.stringify(successor));
    await mkdir(recovery);
    throw Object.assign(new Error("Synthetic failed removal after replacement"), { code: "EPERM" });
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0,
      readProcessStartTimes: async () => [{ pid: observedPid, startedAt: birthAt(60000) }],
    }), { code: "EPERM" });
  } finally { fs.rm = originalRm; syncBuiltinESMExports(); }
  assert.equal(replaced, true);
  assert.equal((await stat(recovery)).isDirectory(), true, "The successor's empty reservation must survive");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), successor);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
});

test("a stale lock whose PID was reused by this process is recoverable without a system query", async t => {
  const { lock } = await ownerFixture(t, { pid: process.pid, token: "old-current-pid", createdAt: "2000-01-01T00:00:00.000Z" });
  const release = await acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
    throw new Error("The current process start time is available locally");
  } });
  t.after(release);
  await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0 }), { code: "LOCK_BUSY" });
});

test("Windows acquisition waits for a closing lock record within its original deadline", { skip: process.platform !== "win32" }, async () => {
  const parent = path.resolve(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "bridge-lock-closing-"));
  const lock = path.join(root, ".lock"), file = path.join(lock, "owner.json");
  const releaseOwner = await acquireDirectoryLock(lock);
  const originalReadFile = fs.readFile;
  let first = true, release, releasing;
  fs.readFile = async (target, ...args) => {
    if (target === file && first) {
      first = false;
      releasing = releaseOwner();
      throw Object.assign(new Error("Synthetic delete-pending owner record"), { code: "EPERM" });
    }
    return originalReadFile(target, ...args);
  };
  syncBuiltinESMExports();
  try {
    release = await acquireDirectoryLock(lock, { waitMs: 1000 });
    await releasing;
    assert.equal(first, false);
    assert.equal(JSON.parse(await readFile(file, "utf8")).pid, process.pid);
  } finally {
    fs.readFile = originalReadFile; syncBuiltinESMExports();
    await releasing;
    await release?.();
    assert.equal(path.dirname(path.resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  }
});

test("Windows unreadable lock ownership never authorizes reclamation or extends the deadline", { skip: process.platform !== "win32" }, async t => {
  const { lock, file } = await ownerFixture(t);
  const before = await readFile(file);
  const originalReadFile = fs.readFile;
  let calls = 0;
  fs.readFile = async (target, ...args) => {
    if (target === file) {
      calls++;
      throw Object.assign(new Error("Synthetic unreadable owner"), { code: "EPERM" });
    }
    return originalReadFile(target, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(acquireDirectoryLock(lock, { waitMs: 0, readProcessStartTimes: async () => {
      assert.fail("Unknown ownership must not enter stale-owner recovery");
    } }), { code: "LOCK_BUSY" });
    assert.equal(calls, 1);
  } finally { fs.readFile = originalReadFile; syncBuiltinESMExports(); }
  assert.deepEqual(await readFile(file), before);
  await assert.rejects(stat(path.join(lock, ".recovery")), { code: "ENOENT" });
});
