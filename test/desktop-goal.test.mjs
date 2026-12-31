import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { openDesktopGoalClient } from "../src/desktop-goal.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "desktop-goal-"));
  const stateFile = path.join(root, "state.json"), traceFile = path.join(root, "trace.jsonl"), server = path.join(root, "server.mjs");
  const threadId = "11111111-1111-4111-8111-111111111111";
  const goal = { threadId, objective: "Synthetic original goal; never execute", status: "paused", tokenBudget: 1000,
    tokensUsed: 123, timeUsedSeconds: 45, createdAt: 100, updatedAt: 200 };
  await writeFile(stateFile, JSON.stringify({ goal }));
  // A local protocol fixture, not a Codex or model process. Its trace contains
  // only synthetic requests, allowing an assertion on the exact mutation.
  await writeFile(server, `
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
const stateFile = ${JSON.stringify(stateFile)}, traceFile = ${JSON.stringify(traceFile)};
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  await appendFile(traceFile, JSON.stringify(message) + '\\n');
  if (message.id == null) continue;
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  let result = {};
  if (message.method === 'thread/goal/get') {
    if (state.readBehavior === 'hang') continue;
    if (state.readBehavior === 'exit') process.exit(0);
    if (state.readBehavior === 'overflow') { process.stdout.write('x'.repeat(262145)); continue; }
    if (state.readBehavior === 'error') {
      console.log(JSON.stringify({ id: message.id, error: { code: -32601, message: 'SYNTHETIC_PRIVATE_ERROR' } })); continue;
    }
    result = { goal: state.goal };
  }
  if (message.method === 'thread/goal/set') {
    state.goal = { ...state.goal, status: message.params.status, updatedAt: state.goal.updatedAt + 1 };
    if (state.setBehavior === 'resetAccounting') state.goal.tokensUsed = 0;
    await writeFile(stateFile, JSON.stringify(state));
    if (state.setBehavior === 'lost') continue;
    result = { goal: state.goal };
  }
  console.log(JSON.stringify({ id: message.id, result }));
}
`);
  const clients = [], children = [], launches = [];
  const f = { root, goal, threadId, launches, context: { threadId, goalControl: { executablePath: process.execPath, homeDirectory: root } },
    set: input => writeFile(stateFile, JSON.stringify(input)),
    state: async () => JSON.parse(await readFile(stateFile, "utf8")),
    calls: async () => (await readFile(traceFile, "utf8")).trim().split("\n").map(line => JSON.parse(line)) };
  f.open = async (extra = {}) => {
    const client = await openDesktopGoalClient(f.context, { baseEnv: { SystemRoot: process.env.SystemRoot, KEEP_FIXTURE: "keep",
      OPENAI_API_KEY: "synthetic", ANTHROPIC_API_KEY: "synthetic", CODEX_APP_TOOLS_PIPE_PATH: "synthetic",
      CODEX_THREAD_ID: threadId, CODEX_API_KEY: "synthetic", CODEX_CLI_CHANNEL_KEY: "synthetic", CODEX_BIN: "synthetic" },
    spawnGoal: (command, args, options) => {
      launches.push({ command, args, options });
      const child = spawn(process.execPath, [server], options), record = { child, closed: false };
      record.done = new Promise(resolve => child.once("close", () => { record.closed = true; resolve(); }));
      children.push(record); return child;
    }, ...extra });
    clients.push(client); return client;
  };
  t.after(async () => {
    for (const client of clients) await client.close();
    for (const record of children) if (!record.closed) record.child.kill();
    await Promise.all(children.map(record => record.done));
    assert.equal(path.dirname(root), path.normalize(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  f.closed = () => children.every(record => record.closed);
  return f;
}

test("Goal recovery changes only status and preserves objective, budget and accounting", async t => {
  const f = await fixture(t), client = await f.open();
  const before = await client.read();
  assert.doesNotMatch(JSON.stringify(before), /Synthetic original goal|objective/);
  assert.equal(before.tokensUsed, 123); assert.equal(before.timeUsedSeconds, 45);
  assert.deepEqual(await client.resume(before), { state: "resumed" });
  const saved = (await f.state()).goal;
  assert.deepEqual(saved, { ...f.goal, status: "active", updatedAt: 201 });
  const calls = await f.calls();
  assert.deepEqual(calls.filter(call => call.method === "thread/goal/set").map(call => call.params),
    [{ threadId: f.threadId, status: "active", origin: "automatic" }]);
  assert.ok(calls.every(call => ["initialize", "initialized", "thread/goal/get", "thread/goal/set"].includes(call.method)));
  assert.ok(calls.filter(call => call.method.startsWith("thread/")).every(call => call.params.threadId === f.threadId));
  const launch = f.launches[0];
  assert.equal(launch.command, f.context.goalControl.executablePath);
  assert.deepEqual(launch.args, ["app-server", "--listen", "stdio://", "-c", "features.plugins=false"]);
  assert.equal(launch.options.cwd, f.root); assert.equal(launch.options.env.CODEX_HOME, f.root);
  assert.equal(launch.options.windowsHide, true); assert.deepEqual(launch.options.stdio, ["pipe", "pipe", "ignore"]);
  assert.equal(launch.options.env.KEEP_FIXTURE, "keep");
  assert.ok(!Object.keys(launch.options.env).some(key => /^(?:OPENAI_|ANTHROPIC_|CODEX_APP_|CODEX_THREAD_ID$|CODEX_BIN$|CODEX_API_KEY$|CODEX_CLI_CHANNEL_KEY$)/.test(key)));
  await client.close(); assert.equal(f.closed(), true, "close waits for the owned process to exit");
});

test("no Goal remains absent and unlimited Goals keep their accounting", async t => {
  const f = await fixture(t), client = await f.open();
  await f.set({ goal: null }); assert.equal(await client.read(), null);
  await f.set({ goal: { ...f.goal, tokenBudget: null, tokensUsed: 5000 } });
  assert.deepEqual(await client.resume(await client.read()), { state: "resumed" });
  assert.equal((await f.state()).goal.tokenBudget, null); assert.equal((await f.state()).goal.tokensUsed, 5000);
});

test("blocked Goals use the same exact status-only recovery without resetting accounting", async t => {
  const f = await fixture(t), client = await f.open();
  await f.set({ goal: { ...f.goal, status: "blocked" } });
  const before = await client.read();
  assert.deepEqual(await client.resume(before), { state: "resumed" });
  assert.deepEqual((await f.state()).goal, { ...f.goal, status: "active", updatedAt: 201 });
  assert.deepEqual((await f.calls()).filter(call => call.method === "thread/goal/set").map(call => call.params),
    [{ threadId: f.threadId, status: "active", origin: "automatic" }]);
  await f.set({ goal: { ...f.goal, status: "blocked", tokensUsed: 1000 } });
  assert.deepEqual(await client.resume(await client.read()), { state: "limited" });
  assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 1);
});

test("a different Goal, concurrent edit or inactive state never grants a status mutation", async t => {
  const f = await fixture(t), client = await f.open(), original = await client.read();
  for (const patch of [{ objective: "Replacement goal" }, { tokenBudget: 2000 }, { createdAt: 101 }, { updatedAt: 201 },
    ...["active", "blocked", "usageLimited", "budgetLimited", "complete"].map(status => ({ status }))]) {
    await f.set({ goal: { ...f.goal, ...patch } });
    assert.deepEqual(await client.resume(original), { state: "changed" });
  }
  await f.set({ goal: null }); assert.deepEqual(await client.resume(original), { state: "changed" });
  assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 0);
});

test("budget exhaustion and a deadline reached during metadata reads prevent mutation", async t => {
  const f = await fixture(t); let time = 1000;
  const client = await f.open({ now: () => time });
  await f.set({ goal: { ...f.goal, tokensUsed: 1000 } });
  assert.deepEqual(await client.resume(await client.read()), { state: "limited" });
  await f.set({ goal: f.goal });
  const before = await client.read(); time = 2000;
  assert.deepEqual(await client.resume(before, { deadlineAt: 2000 }), { state: "expired" });
  assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 0);
});

test("unknown metadata, wrong thread and unsupported methods fail without exposing private errors", async t => {
  const f = await fixture(t), client = await f.open();
  for (const goal of [{ ...f.goal, threadId: "22222222-2222-4222-8222-222222222222" }, { ...f.goal, status: "unknown" },
    { ...f.goal, tokensUsed: -1 }, { ...f.goal, timeUsedSeconds: 0.5 }, { ...f.goal, tokenBudget: 0 }, {}]) {
    await f.set({ goal }); await assert.rejects(client.read(), { message: "desktop_goal_unavailable" });
  }
  await f.set({ goal: f.goal, readBehavior: "error" });
  await assert.rejects(client.read(), { message: "desktop_goal_unavailable" });
  assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 0);
});

test("a changed accounting result is uncertain and never retried by the metadata client", async t => {
  const f = await fixture(t), client = await f.open();
  const before = await client.read();
  await f.set({ goal: f.goal, setBehavior: "resetAccounting" });
  await assert.rejects(client.resume(before), { code: "desktop_goal_unavailable" });
  assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 1);
});

test("timeout, process exit and output overflow close the owned process without a continuation", async t => {
  for (const readBehavior of ["hang", "exit", "overflow"]) await t.test(readBehavior, async t => {
    const f = await fixture(t), client = await f.open({ goalTimeoutMs: 1500 });
    await f.set({ goal: f.goal, readBehavior });
    await assert.rejects(client.read(), { code: "desktop_goal_unavailable" });
    await client.close(); assert.equal(f.closed(), true);
    assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, 0);
  });
});

test("a lost mutation reply is not retried and cancellation cannot send a mutation", async t => {
  for (const mode of ["lost", "abort"]) await t.test(mode, async t => {
    const f = await fixture(t), controller = new AbortController();
    const client = await f.open({ goalTimeoutMs: 1500, signal: controller.signal }), before = await client.read();
    if (mode === "lost") await f.set({ goal: f.goal, setBehavior: "lost" });
    else controller.abort();
    await assert.rejects(client.resume(before), { code: "desktop_goal_unavailable" });
    await client.close(); assert.equal(f.closed(), true);
    assert.equal((await f.calls()).filter(call => call.method === "thread/goal/set").length, mode === "lost" ? 1 : 0);
  });
});

const syntheticThread = "11111111-1111-4111-8111-111111111111";
const syntheticGoal = { threadId: syntheticThread, objective: "Synthetic original goal; never execute", status: "paused",
  tokenBudget: 1000, tokensUsed: 123, timeUsedSeconds: 45, createdAt: 100, updatedAt: 200 };
const openSynthetic = (child, extra = {}) => openDesktopGoalClient(
  { threadId: syntheticThread, goalControl: { executablePath: process.execPath, homeDirectory: os.tmpdir() } },
  { baseEnv: {}, spawnGoal: () => child, ...extra });

// An in-memory App Server child. It starts no process, so another holder of the
// output pipe is modelled without leaving a real descendant behind.
function syntheticChild({ read = "reply", kill = "exit" } = {}) {
  const child = new EventEmitter(), methods = [];
  Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough(), methods, kills: 0, exited: false, closeEmitted: false });
  const maybeClose = () => {
    if (!child.exited || !child.stdout.closed || child.closeEmitted) return;
    child.closeEmitted = true; child.emit("close");
  };
  const exit = signal => {
    child.exited = true; child.stdin.destroy();
    setImmediate(() => { child.emit("exit", signal ? null : 0, signal); maybeClose(); });
  };
  child.stdout.once("close", maybeClose);
  const reply = message => child.stdout.write(JSON.stringify({ id: message.id,
    result: message.method === "thread/goal/get" ? { goal: syntheticGoal } : {} }) + "\n");
  let input = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", data => {
    input += data;
    let end;
    while ((end = input.indexOf("\n")) !== -1) {
      const message = JSON.parse(input.slice(0, end)); input = input.slice(end + 1);
      methods.push(message.method);
      if (message.id == null) continue;
      if (message.method !== "thread/goal/get" || read === "reply") reply(message);
      else if (read === "exitThenReply") { exit(); setTimeout(() => reply(message), 20); }
      else if (read === "exit") exit();
    }
  });
  child.kill = () => {
    child.kills++;
    if (child.exited) return false;
    if (kill === "exit") exit("SIGTERM");
    else if (kill === "endOutput") child.stdout.end();
    return true;
  };
  return child;
}

test("a responsive metadata process can release its own startup files on EOF without a kill", async () => {
  const child = syntheticChild(), client = await openSynthetic(child);
  child.stdin.once("finish", () => { child.exited = true; child.emit("exit", 0); });
  await client.close();
  assert.equal(child.kills, 0);
  assert.equal(child.closeEmitted, true);
});

test("close succeeds once the owned process exits even while another holder keeps its output pipe open", async t => {
  for (const read of ["reply", "exitThenReply"]) await t.test(read, async () => {
    const child = syntheticChild({ read }), client = await openSynthetic(child);
    // A reply still in the pipe after the process exits is read, not discarded.
    assert.equal((await client.read()).tokensUsed, 123);
    const started = performance.now();
    await client.close();
    assert.ok(performance.now() - started < 1000, "close follows the exit instead of the inherited pipe");
    assert.equal(child.stdout.destroyed, true); assert.equal(child.closeEmitted, true);
    assert.equal(child.kills, read === "reply" ? 1 : 0);
    await client.close(); assert.equal(child.kills, read === "reply" ? 1 : 0);
    assert.deepEqual(child.methods, ["initialize", "initialized", "thread/goal/get"]);
  });
});

test("a process that has not exited still fails close at the existing limit", async t => {
  for (const kill of ["survive", "endOutput"]) await t.test(kill, async () => {
    const child = syntheticChild({ kill }), client = await openSynthetic(child);
    assert.equal((await client.read()).tokensUsed, 123);
    const started = performance.now();
    await assert.rejects(client.close(), { code: "desktop_goal_unavailable" });
    assert.ok(performance.now() - started >= 1900);
    assert.equal(child.kills, 1); assert.equal(child.closeEmitted, false);
    // Without a confirmed exit the client keeps its pipe.
    if (kill === "survive") assert.equal(child.stdout.destroyed, false);
    assert.deepEqual(child.methods, ["initialize", "initialized", "thread/goal/get"]);
  });
});

test("a read left pending by an exit still ends by timeout or cancellation", async t => {
  for (const mode of ["timeout", "abort"]) await t.test(mode, async () => {
    const controller = new AbortController(), child = syntheticChild({ read: "exit" });
    const client = await openSynthetic(child, { goalTimeoutMs: mode === "timeout" ? 300 : 10000, signal: controller.signal });
    const reading = assert.rejects(client.read(), { code: "desktop_goal_unavailable" });
    await once(child, "exit");
    if (mode === "abort") controller.abort();
    await reading;
    await client.close();
    assert.equal(child.kills, 0); assert.equal(child.closeEmitted, true);
  });
});

test("missing or untrusted context never starts a process", async () => {
  for (const context of [null, { threadId: "invalid" }, { threadId: "11111111-1111-4111-8111-111111111111" },
    { threadId: "11111111-1111-4111-8111-111111111111", goalControl: { executablePath: "codex", homeDirectory: os.tmpdir() } }]) {
    let spawns = 0;
    await assert.rejects(openDesktopGoalClient(context, { spawnGoal: () => { spawns++; } }), { code: "desktop_goal_unavailable" });
    assert.equal(spawns, 0);
  }
});
