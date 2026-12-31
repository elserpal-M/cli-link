import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs, { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  acknowledgeMessage, claimTask, createTask, getTask, readMessages, readWorkflowSnapshot,
  registerAgent, saveTaskCheckpoint, sendMessage, waitForMessage, withProjectLock,
} from "../src/workflow.mjs";

const windows = { skip: process.platform !== "win32", timeout: 15000 };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t) {
  const parent = path.resolve(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "bridge-workflow-read-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), parent);
    await rm(root, { recursive: true, force: true });
  });
  const project = "fixture";
  return { root, project, file: path.join(root, project, "workflow-state.json") };
}

test("a Windows snapshot reads under the writer lock and decodes its own bytes after release", windows, async t => {
  const { root, project, file } = await fixture(t);
  const value = "x".repeat(512 * 1024 - 1) + "\u4efb\u52a1\u{1f680}";
  await withProjectLock(root, project, state => { state.value = value; });
  const lock = path.join(path.dirname(file), ".workflow.lock");
  const originalRead = fs.readFile;
  let decoded = false;
  fs.readFile = async (target, ...args) => {
    if (target !== file) return originalRead(target, ...args);
    assert.equal(existsSync(lock), true);
    const bytes = await originalRead(target, ...args);
    assert.ok(Buffer.isBuffer(bytes));
    bytes.toString = (...options) => {
      assert.equal(existsSync(lock), false);
      decoded = true;
      return Buffer.prototype.toString.apply(bytes, options);
    };
    return bytes;
  };
  syncBuiltinESMExports();
  try {
    assert.equal((await readWorkflowSnapshot(root, project)).value, value);
    assert.equal(decoded, true);
  } finally { fs.readFile = originalRead; syncBuiltinESMExports(); }
});

test("a Windows metadata snapshot retains the writer lock and reads the newly committed claim", windows, async t => {
  const { root, project, file } = await fixture(t);
  await withProjectLock(root, project, state => {
    state.tasks = [{ id: "claim", status: "in_progress", revision: 2, attempts: 1,
      assignedAgentId: "old-owner", execution: { agentId: "old-owner", attempt: 1 }, goal: "PRIVATE_GOAL" }];
    state.messages = [{ id: "message", status: "unread", body: "PRIVATE_BODY" }];
    state.packets = [{ id: "packet", body: "PRIVATE_PACKET" }];
  });
  const entered = deferred(), finishWrite = deferred();
  const writing = withProjectLock(root, project, async state => {
    entered.resolve(); await finishWrite.promise;
    state.tasks[0].assignedAgentId = "new-owner";
    state.tasks[0].execution.agentId = "new-owner";
  });
  await entered.promise;
  const lock = path.join(path.dirname(file), ".workflow.lock"), nativeRead = fs.readFile;
  let bytesRead = 0, lockedRead = 0;
  fs.readFile = async (target, ...args) => {
    const value = await nativeRead(target, ...args);
    if (target === file) {
      assert.equal(existsSync(lock), true); bytesRead++;
      const toString = value.toString;
      value.toString = function (...args) {
        assert.equal(existsSync(lock), false, "Decode after releasing the writer lock");
        return toString.apply(this, args);
      };
    }
    return value;
  };
  syncBuiltinESMExports();
  try {
    const reading = readWorkflowSnapshot(root, project, { metadataOnly: true, waitMs: 5000, onLockedRead: () => { lockedRead++; } });
    await delay(50);
    assert.equal(bytesRead, 0, "The read must wait for the current writer");
    finishWrite.resolve(); await writing;
    const snapshot = await reading;
    assert.equal(snapshot.tasks[0].assignedAgentId, "new-owner");
    assert.equal(snapshot.tasks[0].execution.agentId, "new-owner");
    assert.equal(snapshot.tasks[0].attempts, 1);
    assert.equal(snapshot.revision, 2);
    assert.equal(lockedRead, 1); assert.equal(bytesRead, 1);
    assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE/);
    assert.equal((await readWorkflowSnapshot(root, project)).tasks[0].goal, "PRIVATE_GOAL", "Full readers keep their original contract");
  } finally {
    finishWrite.resolve(); await writing.catch(() => {});
    fs.readFile = nativeRead; syncBuiltinESMExports();
  }
});

test("Windows snapshot and transaction return their result after a long owner-file sharing conflict", windows, async t => {
  const { root, project, file } = await fixture(t);
  await withProjectLock(root, project, state => { state.value = "old"; });
  const ownerFile = path.join(path.dirname(file), ".workflow.lock", "owner.json");
  let closing;
  async function holdOwner() {
    const handle = await fs.open(ownerFile, "r");
    closing = delay(1900).then(() => handle.close());
  }
  try {
    const snapshot = await readWorkflowSnapshot(root, project, { onLockedRead: holdOwner });
    assert.equal(snapshot.value, "old");
    assert.equal(snapshot.revision, 1);
    const result = await withProjectLock(root, project, async state => {
      await holdOwner();
      state.value = "new";
      return state.value;
    });
    assert.equal(result, "new");
    const saved = await readWorkflowSnapshot(root, project);
    assert.equal(saved.revision, 2);
    assert.equal(saved.value, result);
    assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
  } finally { await closing; }
});

test("a Windows release timeout distinguishes a saved revision from a skipped or failed write", windows, async t => {
  const { root, project, file } = await fixture(t);
  const ownerFile = path.join(path.dirname(file), ".workflow.lock", "owner.json");
  const operationError = new Error("Operation rejected before writing");
  for (const outcome of ["commit", "skip", "reject"]) {
    let handle;
    try {
      const operation = withProjectLock(root, project, async state => {
        handle = await fs.open(ownerFile, "r");
        if (outcome === "reject") throw operationError;
        state.value = outcome;
      }, { waitMs: 0, skipCommit: () => outcome === "skip" });
      await assert.rejects(operation, error => {
        if (outcome === "commit") {
          assert.equal(error.code, "WORKFLOW_COMMITTED");
          assert.equal(error.workflowRevision, 1);
          assert.equal(error.cause.code, "EPERM");
          assert.match(error.message, /revision 1 was saved/);
        } else if (outcome === "skip") assert.equal(error.code, "EPERM");
        else assert.equal(error, operationError);
        return true;
      });
      assert.equal(JSON.parse(await readFile(file, "utf8")).revision, 1);
      await assert.rejects(readWorkflowSnapshot(root, project, { waitMs: 0 }), { code: "EPERM" });
    } finally { await handle?.close(); }
    const saved = await readWorkflowSnapshot(root, project);
    assert.equal(saved.revision, 1);
    assert.equal(saved.value, "commit");
    assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
  }
});

test("an idle Windows workflow owner finishes its timed-out detach", windows, async t => {
  const { root, project, file } = await fixture(t);
  const lock = path.join(path.dirname(file), ".workflow.lock");
  let holder;
  try {
    await assert.rejects(withProjectLock(root, project, async state => {
      holder = await fs.open(path.join(lock, "owner.json"), "r");
      state.value = "committed";
    }, { waitMs: 0 }), { code: "WORKFLOW_COMMITTED" });
  } finally { await holder?.close(); }
  // Observe both detach and removal. Reacquiring could finish the release for the owner.
  const deadline = Date.now() + 5000;
  let entries = await readdir(path.dirname(file));
  while (entries.some(name => name === ".workflow.lock" || name.startsWith(".workflow.lock.release-")) && Date.now() < deadline) {
    await delay(50);
    entries = await readdir(path.dirname(file));
  }
  assert.deepEqual(entries, ["workflow-state.json"]);
  assert.equal(JSON.parse(await readFile(file, "utf8")).value, "committed");
});

test("protected work preserves the Windows detach wait and a handle closing in the last delay is observed", windows, async t => {
  const { root, project, file } = await fixture(t);
  const lock = path.join(path.dirname(file), ".workflow.lock");
  const nativeRename = fs.rename, originalNow = Date.now;
  let now = originalNow(), handle;
  Date.now = () => now;
  fs.rename = async (from, to) => {
    if (from !== lock || !handle) return nativeRename(from, to);
    try { return await nativeRename(from, to); }
    finally {
      await handle.close();
      handle = null;
      setImmediate(() => { now += 1000; });
    }
  };
  syncBuiltinESMExports();
  try {
    await withProjectLock(root, project, async state => {
      now += 60000;
      handle = await fs.open(path.join(lock, "owner.json"), "r");
      state.value = "saved";
    }, { waitMs: 50 });
    assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
    assert.equal(JSON.parse(await readFile(file, "utf8")).value, "saved");
  } finally {
    Date.now = originalNow;
    fs.rename = nativeRename; syncBuiltinESMExports();
    await handle?.close();
  }
});

test("Windows checkpoint and acknowledgement wait for a real snapshot handle beyond the rename retry window", windows, async t => {
  const { root, project, file } = await fixture(t);
  const agentId = "fixture-cli";
  await registerAgent(root, { project, agentId, agentType: "codex", runtime: "external" });
  const task = await createTask(root, { project, taskId: "fixture-task", title: "Synthetic task", goal: "Preserve the lease", targetAgentId: agentId, replyToAgentId: agentId, maxAttempts: 2 });
  const claimed = await claimTask(root, { project, taskId: task.id, agentId, expectedRevision: task.revision });
  const message = await sendMessage(root, { project, fromAgentId: agentId, toAgentId: agentId, body: "Synthetic receipt" });
  const ready = deferred(), releaseRead = deferred();
  const originalReadFile = fs.readFile;
  let held = false, timer, operations = [];
  fs.readFile = async (target, ...args) => {
    if (target !== file || held) return originalReadFile(target, ...args);
    held = true;
    const handle = await fs.open(target, "r");
    try {
      const contents = await handle.readFile(...args);
      ready.resolve();
      await releaseRead.promise;
      return contents;
    } finally { await handle.close(); }
  };
  syncBuiltinESMExports();
  try {
    const snapshot = readWorkflowSnapshot(root, project);
    operations.push(snapshot);
    await ready.promise;
    const checkpoint = saveTaskCheckpoint(root, { project, taskId: task.id, agentId, expectedRevision: claimed.revision, attempt: claimed.attempts, summary: "Progress retained" });
    const acknowledgement = acknowledgeMessage(root, { project, messageId: message.id, agentId });
    operations.push(checkpoint, acknowledgement);
    timer = setTimeout(releaseRead.resolve, 1800);
    const results = await Promise.allSettled(operations);
    for (const result of results) assert.equal(result.status, "fulfilled", result.reason?.code);
  } finally {
    clearTimeout(timer); releaseRead.resolve();
    await Promise.allSettled(operations);
    fs.readFile = originalReadFile; syncBuiltinESMExports();
  }
  const current = await getTask(root, project, task.id);
  assert.equal(current.checkpoint.summary, "Progress retained");
  assert.equal(current.checkpoint.sequence, 1);
  assert.equal(current.revision, claimed.revision);
  assert.equal(current.attempts, claimed.attempts);
  assert.equal(current.maxAttempts, 2);
  assert.equal(current.replyToAgentId, agentId);
  assert.equal((await readMessages(root, { project, toAgentId: agentId, includeAcked: true })).find(item => item.id === message.id).status, "acked");
  assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
});

test("Windows snapshot reads wait for commit while transaction reads reuse their owned state", windows, async t => {
  const { root, project } = await fixture(t);
  await withProjectLock(root, project, state => { state.syntheticValue = "old"; });
  const ready = deferred(), releaseWrite = deferred();
  let timer;
  const commit = withProjectLock(root, project, async state => {
    state.syntheticValue = "new";
    assert.equal(await readWorkflowSnapshot(root, project), state);
    ready.resolve();
    await releaseWrite.promise;
  });
  try {
    await ready.promise;
    const read = readWorkflowSnapshot(root, project);
    timer = setTimeout(releaseWrite.resolve, 150);
    const [snapshot] = await Promise.all([read, commit]);
    assert.equal(snapshot.syntheticValue, "new");
    assert.equal(snapshot.revision, 2);
  } finally {
    clearTimeout(timer); releaseWrite.resolve(); await commit;
  }
});

test("snapshot read and parse errors release the Windows project lock without hiding errors", windows, async t => {
  const { root, project, file } = await fixture(t);
  await withProjectLock(root, project, () => {});
  const saved = await readFile(file, "utf8");
  await writeFile(file, "{broken");
  await assert.rejects(readWorkflowSnapshot(root, project), SyntaxError);
  assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
  await writeFile(file, saved);
  const originalReadFile = fs.readFile;
  fs.readFile = async (target, ...args) => {
    if (target === file) throw Object.assign(new Error("Synthetic access failure"), { code: "EACCES" });
    return originalReadFile(target, ...args);
  };
  syncBuiltinESMExports();
  try { await assert.rejects(readWorkflowSnapshot(root, project), { code: "EACCES" }); }
  finally { fs.readFile = originalReadFile; syncBuiltinESMExports(); }
  assert.deepEqual(await readdir(path.dirname(file)), ["workflow-state.json"]);
  assert.equal((await readWorkflowSnapshot(root, project)).revision, 1);
});

test("snapshot reads preserve absent projects and legacy records without creating a state file", async t => {
  const { root, project, file } = await fixture(t);
  assert.deepEqual(await readWorkflowSnapshot(root, project), { schemaVersion: 2, agents: [], tasks: [], messages: [], packets: [], revision: 0 });
  assert.deepEqual(await readdir(root), []);
  await mkdir(path.join(root, project, "tasks"), { recursive: true });
  const legacy = { id: "legacy-task", project, title: "Synthetic legacy record" };
  await writeFile(path.join(root, project, "tasks/legacy-task.json"), JSON.stringify(legacy));
  assert.deepEqual((await readWorkflowSnapshot(root, project)).tasks, [legacy]);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await readdir(path.dirname(file)), ["tasks"]);
  await writeFile(file, "");
  await assert.rejects(readWorkflowSnapshot(root, project), SyntaxError);
  await assert.rejects(withProjectLock(root, project, () => {}), SyntaxError);
  assert.equal(await readFile(file, "utf8"), "");
});

for (const timing of ["during the snapshot read", "after an unchanged poll"]) {
  test(`an idle message wait detects a same-size replacement ${timing}`, async t => {
    const { root, project, file } = await fixture(t);
    const message = { id: "mail", toAgentId: "inbox", targetSessionId: "session-a", createdAt: new Date().toISOString() };
    await withProjectLock(root, project, state => { state.messages.push(message); });
    const replacement = file + ".next";
    const initial = await readFile(file, "utf8");
    await writeFile(replacement, initial.replace("session-a", "session-b"));
    const stamp = new Date("2026-09-06T00:00:00Z");
    await fs.utimes(file, stamp, stamp);
    await fs.utimes(replacement, stamp, stamp);

    const originalRead = fs.readFile, originalStat = fs.lstat;
    let reads = 0, stats = 0;
    fs.lstat = async (target, ...args) => {
      if (target === file && ++stats === 4 && timing === "after an unchanged poll") await fs.rename(replacement, file);
      return originalStat(target, ...args);
    };
    fs.readFile = async (target, ...args) => {
      const contents = await originalRead(target, ...args);
      if (target === file && ++reads === 1 && timing === "during the snapshot read") await fs.rename(replacement, file);
      return contents;
    };
    syncBuiltinESMExports();
    try {
      const result = await waitForMessage(root, { project, toAgentId: "inbox", targetSessionId: "session-b", timeoutMs: 5000 });
      assert.equal(result.status, "messages");
      assert.deepEqual(result.messages, [{ ...message, targetSessionId: "session-b" }]);
      assert.equal(reads, 2);
    } finally {
      fs.readFile = originalRead; fs.lstat = originalStat; syncBuiltinESMExports();
    }
  });
}

test("an idle wait keeps polling legacy message directories without a workflow file", async t => {
  const { root, project, file } = await fixture(t);
  const directory = path.join(root, project, "messages");
  await mkdir(directory, { recursive: true });
  const message = { id: "legacy-mail", toAgentId: "inbox", createdAt: new Date().toISOString() };
  const original = fs.readdir;
  let scans = 0;
  fs.readdir = async (target, ...args) => {
    const entries = await original(target, ...args);
    if (target === directory && ++scans === 1) await writeFile(path.join(directory, "mail.json"), JSON.stringify(message));
    return entries;
  };
  syncBuiltinESMExports();
  try {
    const result = await waitForMessage(root, { project, toAgentId: "inbox", timeoutMs: 5000 });
    assert.deepEqual(result, { status: "messages", messages: [message], task: null });
    assert.equal(scans, 2);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally { fs.readdir = original; syncBuiltinESMExports(); }
});

test("a wait observes changes to its open project transaction before commit", async t => {
  const { root, project } = await fixture(t);
  await withProjectLock(root, project, () => {});
  await withProjectLock(root, project, async state => {
    const message = { id: "mail", toAgentId: "inbox", createdAt: new Date().toISOString() };
    const waiting = waitForMessage(root, { project, toAgentId: "inbox", timeoutMs: 5000 });
    const timer = setTimeout(() => state.messages.push(message), 50);
    try { assert.deepEqual((await waiting).messages, [message]); }
    finally { clearTimeout(timer); }
  });
});

test("legacy formatted state keeps its bytes on skipped commits and preserves every field on a natural write", async t => {
  const { root, project, file } = await fixture(t);
  const original = { schemaVersion: 2, revision: 17, agents: [], tasks: [], messages: [], packets: [],
    futureField: { text: "中文\nsecond line\t\"quoted\"", values: [null, false, 0, { nested: "retained" }] } };
  await mkdir(path.dirname(file));
  const formatted = JSON.stringify(original, null, 2) + "\n";
  await writeFile(file, formatted);
  assert.deepEqual(await readWorkflowSnapshot(root, project), original);
  await withProjectLock(root, project, state => { state.futureField.text = "discarded"; }, { skipCommit: () => true });
  assert.equal(await readFile(file, "utf8"), formatted);
  await withProjectLock(root, project, state => { state.newField = "natural commit"; });
  const committed = JSON.parse(await readFile(file, "utf8"));
  const expected = { ...original, revision: 18, newField: "natural commit" };
  assert.deepEqual(committed, expected);
  assert.deepEqual(await readWorkflowSnapshot(root, project), expected);
  await withProjectLock(root, project, state => { state.futureField.values.push("next writer"); });
  assert.deepEqual(await readWorkflowSnapshot(root, project), { ...expected, revision: 19,
    futureField: { ...original.futureField, values: [...original.futureField.values, "next writer"] } });
});
