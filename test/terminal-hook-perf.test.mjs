import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runHookWithBudget } from "../src/hook-budget.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { installTerminalHooks, observeTerminalEvent } from "../src/terminal-activity.mjs";
import { getTask, readMessages, readWorkflowSnapshot, withProjectLock } from "../src/workflow.mjs";

const execute = promisify(execFile);
const hook = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
const project = "hook-perf";

async function fixture(t, count = 1) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-hook-perf-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const records = path.join(root, ".runtime", "terminals", project);
  const directory = path.join(root, project);
  const workflow = path.join(directory, "workflow-state.json");
  await mkdir(records, { recursive: true });
  await mkdir(directory);
  const windows = Array.from({ length: count }, (_, i) => ({
    schemaVersion: 1, root, project, id: randomUUID(), runId: randomUUID(), nativeSessionId: randomUUID(),
    agentType: "codex", agentId: `terminal-codex-perf-${i}`, homeDirectory: path.join(root, `home-${i}`), cwd: root,
  }));
  await Promise.all(windows.map(async record => {
    await mkdir(record.homeDirectory);
    await writeFile(path.join(records, `${record.id}.json`), JSON.stringify(record));
  }));
  const tasks = windows.map(({ agentId }, i) => ({
    id: `task-${i}`, project, status: "in_progress", revision: 1, assignedAgentId: agentId, targetAgentId: agentId,
    attempts: 1, maxAttempts: 1, execution: { agentId, attempt: 1 }, instructions: [],
  }));
  const messages = tasks.map(({ id, assignedAgentId }, i) => ({
    id: `mail-${i}`, project, taskId: id, toAgentId: assignedAgentId, fromAgentId: "desktop-fixture",
    status: "unread", createdAt: new Date().toISOString(), body: "not part of activity",
  }));
  async function save(mail) {
    const bytes = JSON.stringify({ schemaVersion: 2, revision: 1, agents: [], tasks, messages: mail, packets: [] });
    await writeFile(workflow, bytes);
    return bytes;
  }
  return { root, windows, workflow, directory, messages, save };
}

async function invoke(record, event, { nodeArgs = [], timeout = 5000 } = {}) {
  const start = performance.now();
  const execution = execute(process.execPath, [...nodeArgs, hook, "--root", record.root, "--project", project,
    "--terminal-id", record.id, "--run-id", record.runId], { cwd: record.cwd, windowsHide: true, timeout });
  execution.child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: record.nativeSessionId, cwd: record.cwd, tool_name: "Bash", trigger: "auto" }));
  const { stdout, stderr } = await execution;
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {});
  return Math.ceil(performance.now() - start);
}

const activity = async record => JSON.parse(await readFile(path.join(record.homeDirectory, "bridge-activity.json"), "utf8"));

test("concurrent Codex hooks keep independent activity and reuse only unchanged mailboxes", async t => {
  const f = await fixture(t, 14);
  const before = await f.save(f.messages.filter((_, i) => i % 2 === 0));
  let cold;
  for (const event of ["UserPromptSubmit", "PostToolUse"]) {
    const results = await Promise.allSettled(f.windows.map(record => invoke(record, event)));
    const elapsed = results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const states = await Promise.all(f.windows.map(activity));
    const read = states.filter(state => state.mailboxCheckedAt).length;
    t.diagnostic(`${event}: ${elapsed.length} processes, max ${Math.max(...elapsed)} ms, ${read} mailboxes checked`);
    assert.ok(Math.max(...elapsed) < 5000);
    assert.ok(read > 0);
    for (const [i, state] of states.entries()) {
      assert.equal(state.event, event);
      assert.equal(state.phase, "working");
      assert.equal(state.sessionId, f.windows[i].nativeSessionId);
      assert.equal(state.runId, f.windows[i].runId);
      assert.deepEqual(await readdir(f.windows[i].homeDirectory), ["bridge-activity.json"]);
      // A cold reader may defer under heavy contention, but must not cache
      // an empty result. The next event must retry only the deferred reads.
      if (!cold && !state.mailboxCheckedAt) {
        assert.deepEqual(state.pendingMessageIds, []);
        assert.ok(!state.mailboxSource);
        continue;
      }
      assert.ok(state.mailboxCheckedAt);
      if (cold?.[i].mailboxCheckedAt) assert.equal(state.mailboxCheckedAt, cold[i].mailboxCheckedAt);
      assert.deepEqual(state.pendingMessageIds, i % 2 ? [] : [f.messages[i].id]);
    }
    cold ??= states;
    assert.equal(await readFile(f.workflow, "utf8"), before);
    assert.deepEqual(await readdir(f.directory), ["workflow-state.json"]);
  }
});

test("a late-starting routine hook still drains queued input and records its receipt", async t => {
  const f = await fixture(t);
  await f.save(f.messages);
  const [record] = f.windows;
  // Simulate a cold Node start under contention, before the hook module runs.
  const preload = "data:text/javascript," + encodeURIComponent("await new Promise(resolve => setTimeout(resolve, 3000));");
  await invoke(record, "PostToolUse", { nodeArgs: ["--import", preload], timeout: 15000 });
  const state = await activity(record);
  assert.equal(state.event, "PostToolUse");
  assert.deepEqual(state.pendingMessageIds, ["mail-0"]);
});

test("32 cold hooks use independent receipts while both project locks are held", { timeout: 25000 }, async t => {
  const f = await fixture(t, 32);
  const before = await f.save(f.messages);
  const records = path.join(f.root, ".runtime", "terminals", project);
  await Promise.all(Array.from({ length: 255 }, () => writeFile(path.join(records, `${randomUUID()}.json`), "{}")));
  const events = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "PreCompact", "PostCompact"];
  const unlock = await acquireDirectoryLock(path.join(f.directory, ".workflow.lock"));
  const release = await acquireDirectoryLock(path.join(records, ".lock"));
  try {
    const started = performance.now();
    const outcomes = await Promise.allSettled(f.windows.map((record, i) =>
      invoke(record, events[i % events.length], { timeout: 15000 })));
    const elapsed = outcomes.map(outcome => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    }).sort((a, b) => a - b);
    t.diagnostic(`32 cold hooks, 287 records: wall ${Math.ceil(performance.now() - started)} ms, p50 ${elapsed[15]} ms, max ${elapsed.at(-1)} ms`);
    assert.ok(elapsed.at(-1) < 15000);
    for (const [i, record] of f.windows.entries()) {
      const state = await activity(record);
      const name = events[i % events.length];
      assert.equal(state.event, name);
      assert.equal(state.sessionId, record.nativeSessionId);
      if (["PostToolUse", "UserPromptSubmit"].includes(name)) assert.deepEqual(state.pendingMessageIds, [`mail-${i}`]);
      assert.deepEqual(await readdir(record.homeDirectory), ["bridge-activity.json"]);
    }
    assert.equal(await readFile(f.workflow, "utf8"), before);
  } finally { await release(); await unlock(); }
});

test("32 workflow writers serialize; concurrent task and inbox reads see only intact commits", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  await f.save(f.messages);
  const start = performance.now();
  const read = async () => {
    const [task, mail] = await Promise.all([getTask(f.root, project, "task-0"),
      readMessages(f.root, { project, toAgentId: f.windows[0].agentId })]);
    assert.equal(task.id, "task-0");
    assert.ok(Number.isInteger(task.revision) && task.revision >= 1 && task.revision <= 33);
    assert.deepEqual(mail, f.messages);
  };
  const release = await acquireDirectoryLock(path.join(f.directory, ".workflow.lock"));
  try { await Promise.all(Array.from({ length: 32 }, read)); }
  finally { await release(); }
  const results = await Promise.allSettled(Array.from({ length: 32 }, async () => {
    await withProjectLock(f.root, project, state => { state.tasks[0].revision++; });
    await read();
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const final = JSON.parse(await readFile(f.workflow, "utf8"));
  assert.equal(final.revision, 33);
  assert.equal(final.tasks[0].revision, 33);
  assert.deepEqual(await readdir(f.directory), ["workflow-state.json"]);
  t.diagnostic(`32 serial commits, 128 concurrent snapshot reads: ${Math.ceil(performance.now() - start)} ms`);
});

test("a busy project defers changed mail without dropping the last IDs or the Stop update", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  const [record] = f.windows;
  await f.save(f.messages);
  await invoke(record, "UserPromptSubmit");
  const previous = await activity(record);
  assert.deepEqual(previous.pendingMessageIds, ["mail-0"]);
  const bytes = await f.save([{ ...f.messages[0], id: "replacement" }]);
  const lock = path.join(f.directory, ".workflow.lock");
  const release = await acquireDirectoryLock(lock);
  try {
    const owner = await readFile(path.join(lock, "owner.json"), "utf8");
    const ms = await invoke(record, "Stop");
    t.diagnostic(`busy workflow: ${ms} ms`);
    assert.ok(ms < 2800);
    const current = await activity(record);
    assert.equal(current.phase, "idle");
    assert.equal(current.event, "Stop");
    assert.deepEqual(current.pendingMessageIds, previous.pendingMessageIds);
    assert.equal(current.mailboxCheckedAt, previous.mailboxCheckedAt);
    assert.equal(await readFile(path.join(lock, "owner.json"), "utf8"), owner);
  } finally { await release(); }
  await invoke(record, "PostToolUse");
  assert.deepEqual((await activity(record)).pendingMessageIds, ["replacement"]);
  assert.equal(await readFile(f.workflow, "utf8"), bytes);
});

test("an expiring snapshot stops waiting for a live owner before consuming the activity budget", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t);
  await f.save(f.messages);
  const lock = path.join(f.directory, ".workflow.lock");
  const release = await acquireDirectoryLock(lock);
  try {
    const owner = await readFile(path.join(lock, "owner.json"), "utf8");
    const pending = runHookWithBudget(performance.now() + 1400, () =>
      readWorkflowSnapshot(f.root, project, { waitMs: 750, signal: AbortSignal.timeout(50) }));
    await assert.rejects(pending, { name: "TimeoutError" });
    assert.equal(await readFile(path.join(lock, "owner.json"), "utf8"), owner);
  } finally { await release(); }
});

test("a saturated activity lock never permits an unlocked write or delays another window", async t => {
  const f = await fixture(t, 2);
  const [busy, other] = f.windows;
  await f.save([]);
  await invoke(busy, "UserPromptSubmit");
  const previous = await activity(busy);
  const lock = path.join(busy.homeDirectory, ".bridge-activity.lock");
  const release = await acquireDirectoryLock(lock);
  try {
    const owner = await readFile(path.join(lock, "owner.json"), "utf8");
    const elapsed = await Promise.all([invoke(busy, "Stop"), invoke(other, "UserPromptSubmit")]);
    t.diagnostic(`busy activity: ${elapsed[0]} ms; independent window: ${elapsed[1]} ms`);
    assert.ok(Math.max(...elapsed) < 2800);
    assert.deepEqual(await activity(busy), previous);
    assert.equal((await activity(other)).phase, "working");
    assert.equal(await readFile(path.join(lock, "owner.json"), "utf8"), owner);
  } finally { await release(); }
  await invoke(busy, "Stop");
  assert.equal((await activity(busy)).phase, "idle");
});

test("a slow snapshot leaves time for Stop and retries the same unread change next time", async t => {
  const f = await fixture(t);
  const [record] = f.windows;
  await f.save(f.messages);
  await invoke(record, "UserPromptSubmit");
  const previous = await activity(record);
  assert.deepEqual(previous.pendingMessageIds, ["mail-0"]);
  const before = await f.save([{ ...f.messages[0], id: "mail-new" }]);
  const read = fs.readFile;
  let interrupted = false;
  fs.readFile = async (file, options) => {
    if (file !== f.workflow) return read(file, options);
    const { signal } = options;
    try { await delay(5000, null, { signal }); }
    finally { interrupted = signal.aborted; }
    return read(file, options);
  };
  syncBuiltinESMExports();
  try {
    await runHookWithBudget(performance.now() + 1400, () => observeTerminalEvent(record.root,
      { project, terminalId: record.id, runId: record.runId },
      { hook_event_name: "Stop", session_id: record.nativeSessionId, cwd: record.cwd }));
  } finally {
    fs.readFile = read;
    syncBuiltinESMExports();
  }
  assert.ok(interrupted);
  const stopped = await activity(record);
  assert.equal(stopped.event, "Stop");
  assert.equal(stopped.phase, "idle");
  assert.equal(stopped.mailboxCheckedAt, previous.mailboxCheckedAt);
  assert.deepEqual(stopped.pendingMessageIds, previous.pendingMessageIds);
  await invoke(record, "PostToolUse");
  assert.deepEqual((await activity(record)).pendingMessageIds, ["mail-new"]);
  assert.equal(await readFile(f.workflow, "utf8"), before);
});

test("stalled activity import returns neutral JSON before the installed Codex deadline", async t => {
  const f = await fixture(t);
  const [record] = f.windows;
  const { settingsPath } = await installTerminalHooks(record);
  const { hooks } = JSON.parse(await readFile(settingsPath, "utf8"));
  const url = js => "data:text/javascript," + encodeURIComponent(js);
  const loader = url(`
    export async function resolve(specifier, context, next) {
      if (specifier.endsWith("/terminal-observation.mjs")) await new Promise(resolve => setTimeout(resolve, 8000));
      return next(specifier, context);
    }
  `);
  const preload = url(`import { register } from "node:module"; register(${JSON.stringify(loader)}, import.meta.url);`);
  for (const event of ["PostToolUse", "Interrupt"]) {
    const timeout = hooks[event].at(-1).hooks[0].timeout * 1000;
    const ms = await invoke(record, event, { nodeArgs: ["--import", preload], timeout });
    t.diagnostic(`stalled import ${event}: ${ms} ms / ${timeout} ms`);
    assert.ok(ms < timeout);
    await assert.rejects(activity(record), { code: "ENOENT" });
  }
});
