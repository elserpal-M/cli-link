import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { bootstrap, createProgressWriter, parseArgs, scheduleParallelPass, schedulePass } from "../src/coordinator.mjs";
import { configureDesktopWake, deliverDesktopResults } from "../src/desktop-wake.mjs";
import { claimTerminalTask, updateTerminalTask, listTerminals, nativeCliCommand } from "../src/terminals.mjs";
import { addTaskInstruction, claimTask, createTask, createWorkflow, getTask, getTaskHandoff, listAgents, listTasks, prepareTaskWorkspace, queueTaskContinuation, readMessages, registerAgent, sendMessage, setAgentStatus, setCliChannel, updateTask } from "../src/workflow.mjs";

test("native coordinator startup options stay opt-in and separate for each client", () => {
  const ordinary = parseArgs(["--project", "fixture"]);
  assert.equal(ordinary.nativeClaudeStartup, undefined); assert.equal(ordinary.nativeCodexStartup, undefined);
  const selected = parseArgs(["--project", "fixture", "--native-claude-startup", '{"mode":"saved","skipWelcome":true}',
    "--native-codex-startup", '{"mode":"saved","trustWorkspace":true,"useWindowsSandbox":true}']);
  assert.equal(selected.nativeClaudeStartup.skipWelcome, true); assert.equal(selected.nativeCodexStartup.useWindowsSandbox, true);
  assert.equal(selected.nativePermissionMode, null); assert.equal(selected.nativeSandbox, null);
  for (const args of [["--native-claude-startup", "{}", "--headless"], ["--native-claude-startup", "null"],
    ["--native-codex-startup", '{"skipWelcome":true}'], ["--native-codex-startup", "not-json"]])
    assert.throws(() => parseArgs(["--project", "fixture", ...args]));
});

async function gitRepo() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-coordinator-source-"));
  assert.equal(spawnSync("git", ["-C", directory, "init", "--quiet"], { encoding: "utf8" }).status, 0);
  assert.equal(spawnSync("git", ["-C", directory, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", "commit", "--allow-empty", "-m", "baseline"], { encoding: "utf8" }).status, 0);
  return directory;
}

async function setup(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-coordinator-root-"));
  const source = await gitRepo();
  await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
  await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", displayName: "Claude" });
  const workflow = await createWorkflow(root, { project: "demo", title: "coordinated", goal: "complete and review", cwd: source, checks: [], ...options });
  return { root, source, workflow };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function progressSnapshot(task, overrides = {}) {
  const at = new Date().toISOString();
  return { schemaVersion: 1, startedAt: task.execution.startedAt, updatedAt: at, elapsedMs: 0,
    stage: "tool_use", assistantMessages: 1, toolCalls: 1, resultSeen: false,
    events: [{ sequence: 1, at, category: "read" }], ...overrides };
}

async function waitForTask(root, taskId, predicate) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const task = await getTask(root, "demo", taskId);
    if (predicate(task)) return task;
    assert.ok(Date.now() < deadline, "Expected live task state before the fake worker could exit");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const contextFrom = (prompt) => JSON.parse(prompt.slice(prompt.indexOf("{")));
const doneResult = (summary = "implemented") => ({ ok: true, result: { outcome: "done", summary, verification: "Synthetic check", reviewedSnapshot: "" } });

test("a headless result acknowledges only the messages included in that worker's prompt", async () => {
  const { root, source, workflow } = await setup();
  const project = "demo", taskId = workflow.implementation.id, toAgentId = "codex";
  const address = { project, fromAgentId: "desktop", toAgentId, taskId };
  try {
    await setAgentStatus(root, { project, agentId: "claude", status: "unavailable" });
    const directed = await sendMessage(root, { ...address, body: "Review the source." });
    const shared = await sendMessage(root, { ...address, taskId: null, toAgentId: null, body: "Keep changes local." });
    const session = await sendMessage(root, { ...address, body: "For the visible window only.",
      targetSessionId: "abcdabcd-1111-2222-3333-222233334444" });
    const other = await sendMessage(root, { ...address, taskId: workflow.review.id, body: "For the reviewer." });
    const peer = await sendMessage(root, { ...address, toAgentId: "claude", body: "For another worker." });
    let promptIds, late;
    const outcome = await schedulePass({ root, project, execute: true, native: false }, {
      runWorker: async ({ prompt }) => {
        promptIds = contextFrom(prompt).messages.map(message => message.id);
        late = await sendMessage(root, { ...address, body: "Arrived after the prompt." });
        return doneResult();
      },
    });
    assert.equal(outcome.action, "completed");
    assert.deepEqual(promptIds, [directed.id, shared.id]);
    const byId = async (agent, message) => readMessages(root, { project, toAgentId: agent, messageIds: [message.id] });
    for (const message of [directed, shared]) assert.deepEqual(await byId(toAgentId, message), []);
    for (const message of [session, other, late]) assert.deepEqual(await byId(toAgentId, message), [message]);
    assert.deepEqual(await byId("claude", peer), [peer]);
    assert.equal((await byId("claude", shared)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("a failed worker leaves its input unread for the next attempt", async () => {
  const { root, source, workflow } = await setup({ maxAttempts: 2 });
  const project = "demo", taskId = workflow.implementation.id, toAgentId = "codex";
  try {
    await setAgentStatus(root, { project, agentId: "claude", status: "unavailable" });
    const sent = await sendMessage(root, { project, taskId, toAgentId, fromAgentId: "desktop", body: "Retry input" });
    let promptIds;
    const outcome = await schedulePass({ root, project, execute: true, native: false }, {
      runWorker: async ({ prompt }) => {
        promptIds = contextFrom(prompt).messages.map(message => message.id);
        return { ok: false, code: "channel_unavailable" };
      },
    });
    assert.equal(outcome.action, "retry_scheduled");
    assert.deepEqual(promptIds, [sent.id]);
    assert.deepEqual(await readMessages(root, { project, toAgentId, messageIds: [sent.id] }), [sent]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("both providers can continue interrupted work with its checkpoint, workspace and persistent instructions", async () => {
  for (const [firstId, nextId] of [["codex", "claude"], ["claude", "codex"]]) {
    const { root, source, workflow } = await setup({ maxAttempts: 3 });
    try {
      await setAgentStatus(root, { project: "demo", agentId: nextId, status: "unavailable" });
      await addTaskInstruction(root, { project: "demo", taskId: workflow.implementation.id, expectedRevision: workflow.implementation.revision,
        requestId: "persistent-scope", body: "Keep the existing partial file and stay local." });
      let originalCwd;
      const first = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        runWorker: async ({ agent, task, prompt, onProgress }) => {
          assert.equal(agent.agentId, firstId);
          assert.match(prompt, /type=bridge_checkpoint/);
          originalCwd = task.cwd;
          await writeFile(path.join(task.cwd, "partial.txt"), "Retained partial work\n");
          const progress = progressSnapshot(task, { checkpoint: {
            summary: "The partial file is ready.", verification: "No acceptance tests run yet.", nextAction: "Read partial.txt, then finish the task.",
            sequence: 1, at: new Date().toISOString(),
          } });
          onProgress(progress);
          await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
            requestId: "next-scope", body: "Also verify the preserved file." });
          return { ok: false, code: "channel_unavailable", progress };
        },
      });
      assert.equal(first.action, "retry_scheduled");
      const statePath = path.join(root, "demo", "workflow-state.json");
      const beforeRead = await readFile(statePath);
      const handoff = await getTaskHandoff(root, "demo", workflow.implementation.id);
      assert.equal(handoff.checkpoint.summary, "The partial file is ready.");
      assert.equal(handoff.checkpoint.agentId, firstId);
      assert.equal(handoff.checkpoint.attempt, 1);
      assert.equal(handoff.code.cwd, originalCwd);
      assert.equal(handoff.code.currentSnapshot.status, "available");
      assert.notEqual(handoff.code.currentSnapshot.value, handoff.checkpoint.attemptStartSnapshot);
      assert.deepEqual(await readFile(statePath), beforeRead);
      await setAgentStatus(root, { project: "demo", agentId: nextId, status: "available" });
      const second = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        runWorker: async ({ agent, task, prompt }) => {
          assert.equal(agent.agentId, nextId);
          assert.equal(task.cwd, originalCwd);
          assert.equal(await readFile(path.join(task.cwd, "partial.txt"), "utf8"), "Retained partial work\n");
          const context = contextFrom(prompt);
          assert.equal(context.checkpoint.summary, handoff.checkpoint.summary);
          assert.equal(context.checkpoint.agentId, firstId);
          assert.equal(context.checkpoint.attempt, 1);
          assert.equal(context.previousSummary, undefined);
          assert.deepEqual(context.instructions, [
            { body: "Keep the existing partial file and stay local.", receivedAttempt: 1 },
            { body: "Also verify the preserved file.", receivedAttempt: 2 },
          ]);
          return doneResult("Completed using the retained checkpoint.");
        },
      });
      assert.equal(second.action, "completed");
      const completedBytes = await readFile(statePath);
      const completed = await getTaskHandoff(root, "demo", workflow.implementation.id);
      assert.equal(completed.task.status, "completed");
      assert.equal(completed.task.attempts, 2);
      assert.equal(completed.task.maxAttempts, 3);
      assert.equal(completed.latestResult.summary, "Completed using the retained checkpoint.");
      assert.deepEqual(await readFile(statePath), completedBytes);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("progress writes stay serial and flush keeps only the newest pending snapshot", async () => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const writes = [];
  let active = 0;
  let maxActive = 0;
  const writer = createProgressWriter(async (snapshot) => {
    active++;
    maxActive = Math.max(maxActive, active);
    writes.push(snapshot);
    if (writes.length === 1) { firstStarted.resolve(); await releaseFirst.promise; }
    active--;
  }, { intervalMs: 10000 });
  writer.push({ sequence: 1 });
  await firstStarted.promise;
  for (let sequence = 2; sequence <= 100; sequence++) writer.push({ sequence });
  assert.deepEqual(writes, [{ sequence: 1 }]);
  const flushed = writer.flush();
  releaseFirst.resolve();
  assert.equal(await flushed, true);
  assert.deepEqual(writes, [{ sequence: 1 }, { sequence: 100 }]);
  assert.equal(maxActive, 1);
  writer.push({ sequence: 101 });
  assert.equal(await writer.flush(), true);
  assert.equal(writes.at(-1).sequence, 101);
});

test("a failed progress write is contained and later snapshots still flush", async () => {
  const firstStarted = deferred();
  const writes = [];
  const writer = createProgressWriter(async (snapshot) => {
    writes.push(snapshot);
    if (snapshot.sequence === 1) { firstStarted.resolve(); throw new Error("Synthetic storage failure"); }
  }, { intervalMs: 10000 });
  writer.push({ sequence: 1 });
  await firstStarted.promise;
  writer.push({ sequence: 2 });
  assert.equal(await writer.flush(), false);
  assert.deepEqual(writes, [{ sequence: 1 }, { sequence: 2 }]);
});

test("public CLI output is disabled by default and requires the explicit coordinator flag", () => {
  assert.equal(parseArgs(["--project", "demo"]).terminalOutput, false);
  assert.equal(parseArgs(["--project", "demo", "--terminal-output"]).terminalOutput, true);
  assert.equal(parseArgs(["--project", "demo"]).parallelism, 1);
  assert.equal(parseArgs(["--project", "demo", "--parallelism", "2"]).parallelism, 2);
});

test("visible CLI dispatch is the default and headless settings are explicit", () => {
  for (const flags of [[], ["--execute"], ["--native-effort", "high"], ["--native-permission-mode", "default"], ["--native-auto-compact-tokens", "200000"], ["--native-codex-effort", "xhigh"]]) {
    assert.equal(parseArgs(["--project", "demo", ...flags]).native, true);
  }
  assert.equal(parseArgs(["--project", "demo", "--headless"]).native, false);
  const options = parseArgs(["--project", "demo", "--native-effort", "max", "--native-codex-effort", "xhigh", "--native-sandbox", "read-only", "--native-approval-policy", "on-request"]);
  assert.deepEqual([options.nativeEffort, options.nativeCodexEffort, options.nativeSandbox, options.nativeApprovalPolicy], ["max", "xhigh", "read-only", "on-request"]);
  assert.equal(parseArgs(["--project", "demo", "--native-codex-effort", "max"]).nativeCodexEffort, "max");
  assert.equal(parseArgs(["--project", "demo"]).nativeEffort, null);
  assert.equal(parseArgs(["--project", "demo"]).nativeCodexEffort, null);
  for (const [flag, value] of [["--native-effort", "extreme"], ["--native-permission-mode", "yolo"], ["--native-codex-effort", "extreme"], ["--native-sandbox", "default"], ["--native-approval-policy", "auto"], ["--native-approval-policy", "untrusted"], ["--native-approval-policy", "on-failure"]]) {
    assert.throws(() => parseArgs(["--project", "demo", flag, value]), /Invalid visible-window/);
    assert.throws(() => parseArgs(["--project", "demo", "--headless", flag, value]), /cannot be combined/);
  }
  assert.throws(() => parseArgs(["--project", "demo", "--native-auto-compact-tokens", "99999"]), /nativeAutoCompactTokens/);
});

test("the visible-window cap defaults to two and accepts 1 to 16", () => {
  const settings = ["--project", "demo", "--execute", "--native-effort", "high", "--native-permission-mode", "default"];
  assert.equal(parseArgs(settings).nativeMaxWindows, 2);
  assert.equal(parseArgs(["--project", "demo"]).nativeMaxWindows, 2);
  assert.equal(parseArgs([...settings, "--native-max-windows", "16"]).nativeMaxWindows, 16);
  for (const value of ["0", "17", "1.5", "many"]) assert.throws(() => parseArgs([...settings, "--native-max-windows", value]), /nativeMaxWindows/, value);
  assert.throws(() => parseArgs(["--project", "demo", "--execute", "--headless", "--native-max-windows", "2"]), /cannot be combined/);
  assert.equal(parseArgs(["--project", "demo", "--execute", "--native-max-windows", "2"]).native, true);
});

const nativeOptions = { execute: true, native: true, nativeEffort: "xhigh", nativePermissionMode: "bypassPermissions" };

async function nativeSetup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-coordinator-native-"));
  const source = await gitRepo();
  t.after(() => Promise.all([root, source].map(dir => rm(dir, { recursive: true, force: true }))));
  await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
  await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", displayName: "Claude", model: "claude-fixture" });
  await registerAgent(root, { project: "demo", agentId: "controller", agentType: "claude", runtime: "external" });
  await setAgentStatus(root, { project: "demo", agentId: "codex", status: "unavailable" });
  const launches = [];
  const deps = {
    codexQueueAvailable: true, installationRoot: path.join(root, "installation"), baseEnv: { USERPROFILE: path.join(root, "profile") },
    listChannels: async ({ agentType }) => agentType === "claude"
      ? [{ id: "claude-a", name: "Saved Claude A", agentType: "claude", host: "claude.example.invalid", model: "claude-fixture", protocol: "messages", isCurrent: true }] : [{ id: "codex-a", name: "Saved Codex A", agentType: "codex", model: "codex-fixture", isCurrent: true }],
    isAlive: () => false, readProcessStartTimes: async () => [],
    launch: async (record) => { launches.push(structuredClone(record)); return { accepted: true, pid: 300001 }; },
    runWorker: async () => { throw new Error("a visible task must not start a background worker"); },
  };
  const task = (input = {}) => createTask(root, { project: "demo", title: "visible", goal: "synthetic", cwd: source, checks: [], replyToAgentId: "controller", ...input });
  return { root, source, launches, deps, task };
}

test("each native coordinator forwards only that client's saved startup choices", async t => {
  for (const agentType of ["claude", "codex"]) {
    const f = await nativeSetup(t);
    const profile = path.join(f.root, "local-profile"), parent = path.join(f.root, "private-homes");
    f.deps.baseEnv.LOCALAPPDATA = profile;
    await mkdir(parent); await mkdir(path.join(profile, "CLI-Link"), { recursive: true });
    await writeFile(path.join(profile, "CLI-Link", "terminal-homes.json"), JSON.stringify({ schemaVersion: 1, roots: { [f.root]: parent } }));
    await setAgentStatus(f.root, { project: "demo", agentId: agentType, status: "available" });
    await f.task({ targetAgentId: agentType });
    const nativeClaudeStartup = { mode: "saved", trustWorkspace: true, skipWelcome: true };
    const nativeCodexStartup = { mode: "saved", useWindowsSandbox: true };
    const result = await schedulePass({ root: f.root, project: "demo", ...nativeOptions,
      nativeClaudeStartup, nativeCodexStartup }, f.deps);
    assert.equal(result.action, "opened_native");
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].homeDirectory, path.join(parent, f.launches[0].id));
    assert.deepEqual(f.launches[0].startup, { mode: "saved", trustWorkspace: agentType === "claude",
      skipWelcome: agentType === "claude", useWindowsSandbox: agentType === "codex", confirmFullAccess: false });
  }
});

test("explicit ultra and ultracode dispatch reach only their own native CLI without changing defaults", async t => {
  for (const [agentType, effort] of [["codex", "ultra"], ["claude", "ultracode"]]) {
    const f = await nativeSetup(t);
    await setAgentStatus(f.root, { project: "demo", agentId: agentType, status: "available" });
    await f.task({ targetAgentId: agentType });
    const options = parseArgs(["--project", "demo", "--execute", "--native-effort", "ultracode", "--native-codex-effort", "ultra"]);
    assert.equal(options.parallelism, 1);
    assert.equal(options.nativeMaxWindows, 2);
    assert.equal((await schedulePass({ ...options, root: f.root }, f.deps)).action, "opened_native");
    const [record] = f.launches;
    assert.equal(record.effort, effort);
    const { args } = nativeCliCommand(record, { executable: "fixture-cli", channel: { model: "fixture" } });
    if (agentType === "codex") {
      assert.ok(args.includes('model_reasoning_effort="ultra"'));
      assert.ok(!args.includes("--effort") && !args.includes("ultracode"));
      assert.equal(record.sandbox, "workspace-write");
      assert.equal(record.approvalPolicy, "on-request");
    } else {
      assert.equal(args[args.indexOf("--effort") + 1], "ultracode");
      assert.ok(!args.some(value => value.startsWith("model_reasoning_effort=")));
      assert.equal(record.permissionMode, "default");
    }
  }
});

test("an unreserved Claude task for a controller opens one visible window that claims it itself", async t => {
  const f = await nativeSetup(t);
  const created = await f.task({ kind: "research" });
  assert.deepEqual(await schedulePass({ root: f.root, project: "demo", native: true }, f.deps), { action: "would_open_native", taskId: created.id });
  assert.equal(f.launches.length, 0, "a preview opens nothing");
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.equal(opened.action, "opened_native");
  assert.equal(f.launches.length, 1);
  const [launch] = f.launches;
  assert.equal(launch.launchTaskId, created.id);
  assert.equal(launch.autoReceive, true);
  assert.equal(launch.effort, "xhigh");
  assert.equal(launch.permissionMode, "bypassPermissions");
  assert.equal(launch.selectedChannelId, "claude-a");
  assert.equal(launch.model, "claude-fixture");
  assert.equal(launch.autoCompactTokens, 200000, "an omitted threshold uses the shared new-window default");
  const task = await getTask(f.root, "demo", created.id);
  assert.equal(task.status, "pending", "the window claims the task, not the coordinator");
  assert.equal(task.targetAgentId, opened.agentId);
  assert.equal(task.attempts, 0);
  assert.equal(task.execution, null);
  assert.equal(path.resolve(launch.cwd), path.resolve(task.workspacePath), "the window opens in the task worktree");
  assert.equal((await listAgents(f.root, "demo")).find(agent => agent.agentId === opened.agentId).runtime, "external");
  const again = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.equal(again.action, "waiting_for_channel", "a reserved window task is never taken again");
  assert.equal(f.launches.length, 1);
});

test("an explicit compaction threshold reaches the visible window", async t => {
  const f = await nativeSetup(t);
  await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions, nativeAutoCompactTokens: 200000 }, f.deps);
  assert.equal(opened.action, "opened_native");
  assert.equal(f.launches[0].autoCompactTokens, 200000);
});

test("default dispatch opens each CLI, task role and CLI-profile assignment without a controller", async t => {
  for (const agentType of ["claude", "codex"]) for (const kind of ["implementation", "review", "research", "coordination"]) for (const targeted of [false, true]) {
    const f = await nativeSetup(t);
    await setAgentStatus(f.root, { project: "demo", agentId: agentType, status: "available" });
    await setAgentStatus(f.root, { project: "demo", agentId: agentType === "claude" ? "codex" : "claude", status: "unavailable" });
    const created = await f.task({ kind, replyToAgentId: undefined, ...(targeted ? { targetAgentId: agentType } : {}) });
    const options = { root: f.root, project: "demo" };
    assert.equal((await schedulePass(options, f.deps)).action, "would_open_native");
    const result = await schedulePass({ ...options, execute: true }, f.deps);
    assert.equal(result.action, "opened_native", `${agentType}/${kind}/${targeted}`);
    const [record] = f.launches;
    assert.equal(record.agentType, agentType);
    assert.equal(record.launchTaskId, created.id);
    assert.equal(record.fullAccess, undefined);
    if (agentType === "claude") assert.equal(record.permissionMode, kind === "review" ? "plan" : "default");
    else assert.deepEqual([record.sandbox, record.approvalPolicy, record.permissionMode], [kind === "review" ? "read-only" : "workspace-write", "on-request", undefined]);
    const task = await getTask(f.root, "demo", created.id);
    assert.deepEqual([task.status, task.attempts, task.execution, task.targetAgentId], ["pending", 0, null, record.agentId]);
    const terminals = (await listTerminals(f.root, "demo", f.deps)).terminals;
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].agentId, task.targetAgentId, "the CLI list points at the executing window");
    assert.equal((await schedulePass({ ...options, execute: true }, f.deps)).action, "waiting_for_channel");
    assert.equal(f.launches.length, 1);
  }
});

test("only explicit headless dispatch runs a background worker", async t => {
  const f = await nativeSetup(t);
  const task = await f.task({ targetAgentId: "claude" });
  let ran = 0;
  const result = await schedulePass({ root: f.root, project: "demo", execute: true, native: false },
    { ...f.deps, runWorker: async () => { ran++; return doneResult(); } });
  assert.deepEqual([result.action, ran, f.launches.length], ["completed", 1, 0]);
  assert.equal((await getTask(f.root, "demo", task.id)).attempts, 1);
});

test("existing interactive and Desktop assignments never open replacement windows", async t => {
  for (const runtime of ["external", "desktop"]) {
    const f = await nativeSetup(t);
    await registerAgent(f.root, { project: "demo", agentId: "owner", agentType: "codex", runtime });
    const task = await f.task({ targetAgentId: "owner" });
    assert.equal((await schedulePass({ root: f.root, project: "demo", execute: true }, f.deps)).action, "waiting_for_channel");
    assert.equal(f.launches.length, 0);
    assert.deepEqual(await getTask(f.root, "demo", task.id), task);
  }
});

test("Codex settings stay separate from Claude flags and startup works without the queue addon", async t => {
  const f = await nativeSetup(t);
  await setAgentStatus(f.root, { project: "demo", agentId: "codex", status: "available" });
  await f.task({ targetAgentId: "codex" });
  const result = await schedulePass({ root: f.root, project: "demo", ...nativeOptions,
    nativeCodexEffort: "high", nativeSandbox: "read-only", nativeApprovalPolicy: "on-request" }, { ...f.deps, codexQueueAvailable: false });
  assert.equal(result.action, "opened_native");
  const [record] = f.launches;
  assert.deepEqual([record.effort, record.sandbox, record.approvalPolicy, record.permissionMode, record.autoReceive], ["high", "read-only", "on-request", undefined, false]);
  const { args } = nativeCliCommand(record, { executable: "fixture-cli", channel: { model: "fixture" } });
  assert.ok(args.includes("--sandbox") && args.includes("read-only") && args.includes("on-request"));
  assert.ok(args.at(-1).includes(record.launchTaskId) && args.at(-1).includes(record.agentId));
  assert.ok(!args.includes("bypassPermissions") && !args.includes("xhigh"));
});

test("a changed task or CLI registration cannot transfer its reservation or launch a window", async t => {
  for (const change of ["target", "task", "agent"]) {
    const f = await nativeSetup(t);
    const task = await f.task({ targetAgentId: "claude" });
    let changed = false;
    const deps = { ...f.deps, getTask: async (...args) => {
      if (!changed) {
        changed = true;
        const current = await getTask(...args);
        if (change === "agent") await registerAgent(f.root, { project: "demo", agentId: "claude", agentType: "claude", model: "changed-model" });
        else await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: current.revision,
          ...(change === "target" ? { targetAgentId: "controller" } : { summary: "Changed by controller" }) });
      }
      return getTask(...args);
    } };
    const result = await schedulePass({ root: f.root, project: "demo", execute: true }, deps);
    assert.equal(result.action, "contended", change);
    assert.equal(f.launches.length, 0);
    const current = await getTask(f.root, "demo", task.id);
    assert.deepEqual([current.status, current.attempts, current.targetAgentId], ["pending", 0, change === "target" ? "controller" : "claude"]);
    const retried = await schedulePass({ root: f.root, project: "demo", execute: true }, deps);
    assert.equal(retried.action, change === "target" ? "waiting_for_channel" : "opened_native", change);
    assert.equal(f.launches.length, change === "target" ? 0 : 1, change);
    if (change === "agent") assert.equal(f.launches[0].model, "changed-model");
  }
});

test("concurrent default dispatches reserve one window for a selected CLI profile", async t => {
  const f = await nativeSetup(t);
  const task = await f.task({ targetAgentId: "claude" });
  const options = { root: f.root, project: "demo", execute: true };
  const results = await Promise.all([schedulePass(options, f.deps), schedulePass(options, f.deps)]);
  assert.equal(results.filter(result => result.action === "opened_native").length, 1);
  assert.equal(f.launches.length, 1);
  assert.equal((await getTask(f.root, "demo", task.id)).targetAgentId, f.launches[0].agentId);
});

test("native dispatch rejects a changed fallback channel revision even when restored", async t => {
  const f = await nativeSetup(t);
  const task = await f.task({ targetAgentId: "claude" });
  const channels = await f.deps.listChannels({ agentType: "claude" });
  let changed = false;
  const deps = { ...f.deps, getTask: async (...args) => {
    if (!changed) {
      changed = true;
      await setCliChannel(f.root, { project: "demo", agentType: "claude", channelId: "claude-a", expectedRevision: 0, requestId: "select-race" }, { listCliChannels: async () => channels });
      await setCliChannel(f.root, { project: "demo", agentType: "claude", channelId: null, expectedRevision: 1, requestId: "restore-race" }, { listCliChannels: async () => channels });
    }
    return getTask(...args);
  } };
  assert.equal((await schedulePass({ root: f.root, project: "demo", execute: true }, deps)).action, "contended");
  assert.equal(f.launches.length, 0);
  const current = await getTask(f.root, "demo", task.id);
  assert.deepEqual([current.status, current.targetAgentId, current.attempts], ["pending", "claude", 0]);
  assert.equal((await schedulePass({ root: f.root, project: "demo", execute: true }, deps)).action, "opened_native");
  assert.equal(f.launches.length, 1, "the fresh selection must not reuse the rejected launch receipt");
});

test("a known launch failure retains the explicit CLI profile and consumes no attempt", async t => {
  const f = await nativeSetup(t);
  const task = await f.task({ targetAgentId: "claude" });
  const result = await schedulePass({ root: f.root, project: "demo", execute: true },
    { ...f.deps, launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.equal(result.action, "blocked");
  const current = await getTask(f.root, "demo", task.id);
  assert.deepEqual([current.status, current.targetAgentId, current.attempts], ["blocked", "claude", 0]);
});

test("native reviews retain cross-client selection, execution ownership and the implementation snapshot", async t => {
  for (const reviewer of ["claude", "codex"]) {
    const f = await nativeSetup(t);
    const implementer = reviewer === "claude" ? "codex" : "claude";
    await setAgentStatus(f.root, { project: "demo", agentId: "codex", status: "available" });
    const workflow = await createWorkflow(f.root, { project: "demo", title: "Review native", goal: "Synthetic only", cwd: f.source,
      implementationAgentId: implementer, requireCrossReview: true, checks: [] });
    assert.equal((await schedulePass({ root: f.root, project: "demo", execute: true, native: false },
      { ...f.deps, runWorker: async () => doneResult() })).action, "completed");
    const opened = await schedulePass({ root: f.root, project: "demo", execute: true }, f.deps);
    assert.equal(opened.action, "opened_native");
    const [record] = f.launches;
    assert.equal(record.agentType, reviewer);
    let task = await getTask(f.root, "demo", workflow.review.id);
    await editTerminal(f, record.id, { status: "running", runnerPid: 300020, cliPid: 300021 });
    await setAgentStatus(f.root, { project: "demo", agentId: record.agentId, status: "available" });
    const deps = { isAlive: () => true, env: { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: "demo", KELIVO_BRIDGE_AGENT_ID: record.agentId,
      KELIVO_BRIDGE_TERMINAL_ID: record.id, KELIVO_BRIDGE_RUN_ID: record.runId } };
    const claim = () => claimTerminalTask(f.root, { project: "demo", taskId: task.id, agentId: record.agentId, expectedRevision: task.revision }, deps);
    const changed = path.join(task.cwd, "changed.txt");
    await writeFile(changed, "Changed before review");
    await assert.rejects(claim(), /Implementation changed/);
    await rm(changed);
    task = await claim();
    assert.equal(task.execution.runtime, "external");
    assert.equal(task.run.terminalId, record.id);
    assert.equal(task.desktopReviewSnapshot, (await getTask(f.root, "demo", workflow.implementation.id)).workspaceSnapshot);
    const report = { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "completed", reviewDecision: "approved", summary: "Synthetic review" };
    await assert.rejects(updateTerminalTask(f.root, report, { ...deps, env: { ...deps.env, KELIVO_BRIDGE_RUN_ID: "00000000-0000-4000-8000-000000000000" } }), { code: "terminal_identity_unconfirmed" });
    await writeFile(changed, "Changed during review");
    await assert.rejects(updateTerminalTask(f.root, report, deps), /snapshot changed/);
    await rm(changed);
    assert.equal((await updateTerminalTask(f.root, report, deps)).task.status, "completed");
  }
});

test("an unconfirmed Codex launch is reserved once and becomes blocked without a duplicate window", async t => {
  const f = await nativeSetup(t);
  await setAgentStatus(f.root, { project: "demo", agentId: "codex", status: "available" });
  const task = await f.task({ targetAgentId: "codex" });
  let calls = 0;
  const deps = { ...f.deps, launch: async () => { calls++; return { accepted: false, code: "launch_unconfirmed" }; } };
  const options = { root: f.root, project: "demo", execute: true };
  const opened = await schedulePass(options, deps);
  assert.equal(opened.action, "needs_attention");
  await age(f, task.id, opened.terminalId, 120001);
  await schedulePass(options, deps);
  const current = await getTask(f.root, "demo", task.id);
  assert.deepEqual([current.status, current.attempts, calls], ["blocked", 0, 1]);
  assert.match(current.targetAgentId, /^terminal-codex-/);
});

test("an unusable window setting blocks the task without spending an attempt", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const result = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, { ...f.deps, listChannels: async () => [] });
  assert.deepEqual([result.action, result.code], ["blocked", "channel_unavailable"]);
  assert.equal(f.launches.length, 0);
  const task = await getTask(f.root, "demo", created.id);
  assert.equal(task.status, "blocked");
  assert.equal(task.needsInput, true);
  assert.equal(task.targetAgentId, null);
  assert.equal(task.attempts, 0);
  assert.match(task.summary, /No model was started and no attempt was spent/);
});

test("an unconfirmed window launch stays reserved to that window for inspection", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const result = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, { ...f.deps, launch: async () => ({ accepted: false, code: "launch_unconfirmed" }) });
  assert.equal(result.action, "needs_attention");
  assert.equal(result.code, "native_launch_unconfirmed");
  const task = await getTask(f.root, "demo", created.id);
  assert.equal(task.status, "pending");
  assert.match(task.targetAgentId, /^terminal-claude-/);
  assert.equal(task.attempts, 0);
  assert.equal((await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps)).action, "waiting_for_channel", "no second window is opened");
  const notices = await readMessages(f.root, { project: "demo", toAgentId: "controller", taskId: created.id });
  assert.ok(notices.some(message => message.kind === "question" && message.body.includes(result.terminalId)), "the controller is told to inspect the window");
});

test("a window that is known not to start releases the task to the controller, and setting it back to pending opens a fresh window", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const failed = await schedulePass({ root: f.root, project: "demo", ...nativeOptions },
    { ...f.deps, launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.deepEqual([failed.action, failed.code], ["blocked", "native_not_launched"]);
  let task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.needsInput, task.targetAgentId, task.attempts], ["blocked", true, null, 0]);
  ({ task } = await updateTask(f.root, { project: "demo", taskId: created.id, expectedRevision: task.revision, status: "pending" }));
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.equal(opened.action, "opened_native", "the reopened task is not answered with the failed window");
  assert.notEqual(opened.terminalId, failed.terminalId);
  assert.equal(f.launches.length, 1);
  assert.equal((await getTask(f.root, "demo", created.id)).targetAgentId, opened.agentId);
});

test("the visible-window cap leaves further tasks pending without a window, worker or attempt", async t => {
  const f = await nativeSetup(t);
  const created = [await f.task(), await f.task(), await f.task()];
  const opened = [];
  for (let pass = 0; pass < 2; pass++) {
    const result = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
    assert.equal(result.action, "opened_native", "the default cap allows two windows");
    opened.push(result.taskId);
  }
  const [waiting] = created.filter(task => !opened.includes(task.id));
  assert.deepEqual(await schedulePass({ root: f.root, project: "demo", native: true }, f.deps), { action: "native_window_limit", taskId: waiting.id }, "a preview reports the cap");
  assert.deepEqual(await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps), { action: "native_window_limit", taskId: waiting.id });
  assert.equal(f.launches.length, 2);
  const task = await getTask(f.root, "demo", waiting.id);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts, task.execution], ["pending", null, 0, null]);
  const other = await f.task({ replyToAgentId: undefined });
  let ran = 0;
  const next = await schedulePass({ root: f.root, project: "demo", ...nativeOptions, native: false, taskId: other.id }, { ...f.deps, runWorker: async () => { ran++; return doneResult(); } });
  assert.deepEqual([next.action, next.taskId, ran], ["completed", other.id, 1], "background work still runs at the cap");
  assert.equal((await getTask(f.root, "demo", waiting.id)).status, "pending");
});

test("a window slot frees when its task completes or its window exits, not when it is blocked", async t => {
  const f = await nativeSetup(t);
  const options = { root: f.root, project: "demo", ...nativeOptions, nativeMaxWindows: 1 };
  await f.task(); await f.task(); await f.task();
  const first = await schedulePass(options, f.deps);
  assert.equal(first.action, "opened_native");
  assert.equal((await schedulePass(options, f.deps)).action, "native_window_limit");
  await setAgentStatus(f.root, { project: "demo", agentId: first.agentId, status: "available" });
  let task = await getTask(f.root, "demo", first.taskId);
  task = await claimTask(f.root, { project: "demo", taskId: task.id, agentId: first.agentId, expectedRevision: task.revision });
  assert.equal((await schedulePass(options, f.deps)).action, "native_window_limit", "a claimed window keeps its slot");
  await updateTask(f.root, { project: "demo", taskId: task.id, agentId: first.agentId, expectedRevision: task.revision, status: "completed", summary: "Synthetic result", sender: "claude" });
  const second = await schedulePass(options, f.deps);
  assert.equal(second.action, "opened_native", "a completed task frees its window's slot");
  task = await getTask(f.root, "demo", second.taskId);
  await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "blocked", needsInput: true, summary: "Synthetic question" });
  const limited = await schedulePass(options, f.deps);
  assert.equal(limited.action, "native_window_limit", "a blocked task keeps its live window's slot");
  const file = path.join(f.root, ".runtime", "terminals", "demo", second.terminalId + ".json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), status: "exited" }));
  const third = await schedulePass(options, f.deps);
  assert.deepEqual([third.action, third.taskId], ["opened_native", limited.taskId], "an exited window frees its slot");
  assert.equal(f.launches.length, 3);
});

test("parallel passes never open more visible windows than the cap", async t => {
  for (const [cap, expected] of [[2, 2], [1, 1]]) {
    const f = await nativeSetup(t);
    // A second Claude channel, so the parallel pass may pick two tasks at once.
    const second = { id: "claude-b", name: "Saved Claude B", agentType: "claude", host: "claude.example.invalid", model: "claude-fixture", protocol: "messages" };
    await registerAgent(f.root, { project: "demo", agentId: "claude-2", agentType: "claude", displayName: "Claude 2", model: "claude-fixture", channel: second });
    const listChannels = f.deps.listChannels;
    f.deps.listChannels = async input => [...await listChannels(input), ...(input.agentType === "claude" ? [second] : [])];
    await f.task(); await f.task(); await f.task();
    // Both selections run together; the count is checked again inside the serialized slot.
    const result = await scheduleParallelPass({ root: f.root, project: "demo", ...nativeOptions, nativeMaxWindows: cap, parallelism: 2 }, f.deps);
    assert.equal(result.action, "parallel", "cap " + cap);
    assert.equal(result.results.length, 2, "cap " + cap + " selects two tasks");
    assert.equal(f.launches.length, expected, "cap " + cap);
    assert.equal(result.results.filter(r => r.action === "opened_native").length, expected);
    const tasks = await listTasks(f.root, "demo");
    assert.equal(tasks.filter(task => task.targetAgentId?.startsWith("terminal-claude-")).length, expected);
    assert.ok(tasks.every(task => task.status === "pending" && task.attempts === 0));
  }
});

async function editTerminal(f, terminalId, change) {
  const file = path.join(f.root, ".runtime", "terminals", "demo", terminalId + ".json");
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), ...change }));
}

// Moves a pending task's wait and its window's launch into the past, as if that time had passed.
async function age(f, taskId, terminalId, ms) {
  const file = path.join(f.root, "demo", "workflow-state.json");
  const at = new Date(Date.now() - ms).toISOString();
  const state = JSON.parse(await readFile(file, "utf8"));
  Object.assign(state.tasks.find(task => task.id === taskId), { pendingSince: at, updatedAt: at });
  await writeFile(file, JSON.stringify(state));
  if (terminalId) await editTerminal(f, terminalId, { launchRequestedAt: at });
}

test("a window that exits before claiming its task releases the task and slot to the controller", async t => {
  const f = await nativeSetup(t);
  const options = { root: f.root, project: "demo", ...nativeOptions, nativeMaxWindows: 1 };
  const created = await f.task(); await f.task();
  const opened = await schedulePass(options, f.deps);
  assert.equal(opened.action, "opened_native");
  await editTerminal(f, opened.terminalId, { status: "running", runnerPid: 424242 });
  await schedulePass({ root: f.root, project: "demo", native: true, nativeMaxWindows: 1 }, f.deps);
  assert.equal((await getTask(f.root, "demo", created.id)).status, "pending", "a preview changes nothing");
  const next = await schedulePass(options, f.deps);
  let task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.needsInput, task.targetAgentId, task.attempts], ["blocked", true, null, 0]);
  assert.match(task.summary, /exited without claiming this task. No attempt was spent/);
  assert.match(task.nextAction, /pending with targetAgentId null/);
  assert.equal(next.action, "opened_native", "the exited window's slot is free for the next task");
  assert.notEqual(next.taskId, created.id);
  const notices = await readMessages(f.root, { project: "demo", toAgentId: "controller", taskId: created.id });
  assert.ok(notices.some(message => message.taskStatus === "blocked"), "the controller receives the blocked result");
  await editTerminal(f, next.terminalId, { status: "exited" });
  ({ task } = await updateTask(f.root, { project: "demo", taskId: created.id, expectedRevision: task.revision, status: "pending" }));
  const reopened = await schedulePass(options, f.deps);
  assert.deepEqual([reopened.action, reopened.taskId], ["opened_native", created.id], "setting it back to pending opens a new window");
  assert.notEqual(reopened.terminalId, opened.terminalId);
});

for (const parallelism of [1, 2]) test(`a scoped pass with parallelism ${parallelism} only releases its selected stalled window`, async t => {
  const f = await nativeSetup(t);
  const tasks = [await f.task(), await f.task()];
  const options = { root: f.root, project: "demo", ...nativeOptions, parallelism };
  for (const task of tasks) {
    const opened = await schedulePass({ ...options, taskId: task.id }, f.deps);
    assert.equal(opened.action, "opened_native");
    await editTerminal(f, opened.terminalId, { status: "exited" });
  }
  const otherBefore = await getTask(f.root, "demo", tasks[1].id);
  const messagesBefore = await readMessages(f.root, { project: "demo", toAgentId: "controller", taskId: tasks[1].id });
  await scheduleParallelPass({ ...options, taskId: tasks[0].id }, f.deps);
  const selected = await getTask(f.root, "demo", tasks[0].id);
  assert.deepEqual([selected.status, selected.targetAgentId, selected.dispatchBlocks], ["blocked", null, 1]);
  assert.deepEqual(await getTask(f.root, "demo", tasks[1].id), otherBefore, "another task keeps its reservation, revision and state");
  assert.deepEqual(await readMessages(f.root, { project: "demo", toAgentId: "controller", taskId: tasks[1].id }), messagesBefore,
    "another controller receives no new notice");
});

test("a window that cannot be confirmed as started is blocked for its controller but stays reserved", async t => {
  const f = await nativeSetup(t);
  let offset = 0;
  const deps = { ...f.deps, now: () => Date.now() + offset };
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  assert.equal(opened.action, "opened_native");
  offset = 60000;
  assert.equal((await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps)).action, "waiting_for_channel");
  assert.equal((await getTask(f.root, "demo", created.id)).status, "pending", "a slow start gets a grace period");
  offset = 121000;
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  const task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.needsInput, task.targetAgentId, task.attempts], ["blocked", true, opened.agentId, 0]);
  assert.match(task.summary, /could not be confirmed as running and has not claimed this task/);
  assert.match(task.nextAction, new RegExp(opened.terminalId));
  assert.equal(f.launches.length, 1, "no second window is opened for a window that may still be running");
});

test("a running window that never claims its task is blocked after fifteen minutes but stays reserved", async t => {
  const f = await nativeSetup(t);
  let offset = 0;
  const pids = [424242, 424243];
  const deps = { ...f.deps, now: () => Date.now() + offset, isAlive: pid => pids.includes(pid) };
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  const beat = async () => editTerminal(f, opened.terminalId, { status: "running", runnerPid: pids[0], cliPid: pids[1],
    lastHeartbeatAt: new Date(Date.now() + offset).toISOString() });
  offset = 600000; await beat();
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  assert.equal((await getTask(f.root, "demo", created.id)).status, "pending");
  offset = 901000; await beat();
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  const task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.needsInput, task.targetAgentId, task.attempts], ["blocked", true, opened.agentId, 0]);
  assert.match(task.summary, /has not claimed this task/);
  assert.match(task.nextAction, /without changing targetAgentId so it can claim it/);
  assert.equal(f.launches.length, 1);
});

test("a parallel pass releases a stalled window even when no other work can be selected", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.equal(opened.action, "opened_native");
  await editTerminal(f, opened.terminalId, { status: "exited" });
  let sub = 0;
  const result = await scheduleParallelPass({ root: f.root, project: "demo", ...nativeOptions, parallelism: 2 },
    { ...f.deps, schedulePass: async () => { sub++; return { action: "idle" }; } });
  assert.equal(result.action, "idle");
  assert.equal(sub, 0);
  const task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts, task.dispatchBlocks], ["blocked", null, 0, 1]);
  assert.match(task.summary, /exited without claiming this task/);
});

test("work the window claimed and that came back to pending keeps its next action when the window exits", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  await setAgentStatus(f.root, { project: "demo", agentId: opened.agentId, status: "available" });
  let task = await getTask(f.root, "demo", created.id);
  task = await claimTask(f.root, { project: "demo", taskId: task.id, agentId: opened.agentId, expectedRevision: task.revision });
  ({ task } = await updateTask(f.root, { project: "demo", taskId: task.id, agentId: opened.agentId, expectedRevision: task.revision, status: "pending",
    summary: "Synthetic interrupted lease", nextAction: "Inspect the synthetic partial work, then continue." }));
  assert.equal(task.targetAgentId, opened.agentId, "returning to pending keeps the window's reservation");
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.equal((await getTask(f.root, "demo", created.id)).status, "pending", "a live window may still claim it again");
  await editTerminal(f, opened.terminalId, { status: "exited" });
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts], ["blocked", null, 1]);
  assert.match(task.summary, /worked on attempt 1 and exited after it returned to pending/);
  assert.doesNotMatch(task.summary, /No attempt was spent/);
  assert.match(task.summary, /To open a new window, set this task back to pending with targetAgentId null/);
  assert.equal(task.nextAction, "Inspect the synthetic partial work, then continue.");
  // Blocking it again does not repeat or truncate the next action.
  ({ task } = await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "pending", targetAgentId: opened.agentId }));
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.nextAction], ["blocked", "Inspect the synthetic partial work, then continue."]);
});

test("a window that exits before claiming work with earlier attempts keeps the task's next action", async t => {
  const f = await nativeSetup(t);
  const created = await f.task();
  const first = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  await setAgentStatus(f.root, { project: "demo", agentId: first.agentId, status: "available" });
  let task = await claimTask(f.root, { project: "demo", taskId: created.id, agentId: first.agentId, expectedRevision: (await getTask(f.root, "demo", created.id)).revision });
  ({ task } = await updateTask(f.root, { project: "demo", taskId: task.id, agentId: first.agentId, expectedRevision: task.revision, status: "pending",
    nextAction: "Address synthetic review finding X." }));
  ({ task } = await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, targetAgentId: null }));
  await editTerminal(f, first.terminalId, { status: "exited" });
  const second = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  assert.deepEqual([second.action, second.taskId], ["opened_native", created.id]);
  await editTerminal(f, second.terminalId, { status: "exited" });
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, f.deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts], ["blocked", null, 1]);
  assert.equal(task.nextAction, "Address synthetic review finding X.");
  assert.match(task.summary, /exited without claiming this task\. 1 earlier attempt is recorded\. To open a new window/);
  assert.doesNotMatch(task.summary, /No attempt was spent/);
});

test("the grace period counts from the launch and each return to pending, not from later notes on the task", async t => {
  const f = await nativeSetup(t);
  const pids = [424242, 424243];
  const deps = { ...f.deps, isAlive: pid => pids.includes(pid) };
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  const beat = () => editTerminal(f, opened.terminalId, { status: "running", runnerPid: pids[0], cliPid: pids[1], lastHeartbeatAt: new Date().toISOString() });
  let task = await getTask(f.root, "demo", created.id);
  await age(f, created.id, opened.terminalId, 901000); await beat();
  await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, nextAction: "Synthetic controller note" });
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId], ["blocked", opened.agentId], "a note does not restart the fifteen minutes after launch");
  // Following the guidance for a running window gives it a fresh wait to claim the task.
  ({ task } = await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "pending" }));
  await beat();
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId, task.dispatchBlocks], ["pending", opened.agentId, 1]);
  await age(f, created.id, opened.terminalId, 901000); await beat();
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.dispatchBlocks, f.launches.length], ["blocked", 2, 1], "fifteen more minutes without a claim blocks it again");
});

test("work reserved to a window that is busy with another task waits for it", async t => {
  const f = await nativeSetup(t);
  const pids = [424242, 424243];
  const deps = { ...f.deps, isAlive: pid => pids.includes(pid) };
  const first = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  await setAgentStatus(f.root, { project: "demo", agentId: opened.agentId, status: "available" });
  await claimTask(f.root, { project: "demo", taskId: first.id, agentId: opened.agentId, expectedRevision: (await getTask(f.root, "demo", first.id)).revision });
  const later = await f.task({ targetAgentId: opened.agentId });
  await editTerminal(f, opened.terminalId, { status: "running", runnerPid: pids[0], cliPid: pids[1], lastHeartbeatAt: new Date().toISOString() });
  await age(f, later.id, null, 901000);
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  assert.deepEqual([(await getTask(f.root, "demo", later.id)).status, (await getTask(f.root, "demo", first.id)).status], ["pending", "in_progress"]);
});

test("a window whose running state cannot be confirmed is blocked after the grace period but stays reserved", async t => {
  const f = await nativeSetup(t);
  const pids = [424242, 424243];
  const deps = { ...f.deps, isAlive: pid => pids.includes(pid) };
  const created = await f.task();
  const opened = await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  await editTerminal(f, opened.terminalId, { status: "running", runnerPid: pids[0], cliPid: pids[1],
    lastHeartbeatAt: new Date(Date.now() - 600000).toISOString() });
  await age(f, created.id, opened.terminalId, 121000);
  const [terminal] = (await listTerminals(f.root, "demo", deps)).terminals;
  assert.equal(terminal.observation.state, "unknown");
  assert.notEqual(terminal.observation.code, "launch_unconfirmed");
  await schedulePass({ root: f.root, project: "demo", ...nativeOptions }, deps);
  const task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.targetAgentId, task.attempts], ["blocked", opened.agentId, 0]);
});

test("a coordinator block before any claim wakes a Desktop controller each time it happens", async t => {
  const f = await nativeSetup(t);
  await registerAgent(f.root, { project: "demo", agentId: "desktop", agentType: "codex", runtime: "desktop" });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "SYNTHETIC_PIPE", nodePath: "SYNTHETIC_NODE", serverPath: "SYNTHETIC_ADAPTER" };
  const sends = [];
  const connectApp = async () => ({ readThread: async () => ({ id: context.threadId, title: "Synthetic Desktop", state: "idle" }),
    send: async text => { sends.push(text); }, close: async () => {} });
  await configureDesktopWake(f.root, { project: "demo", agentId: "desktop", enabled: true, expectedRevision: 0 }, { context, connectApp });
  const pump = () => deliverDesktopResults(f.root, { project: "demo", agentId: "desktop" }, { connectApp, retryMs: 0 });
  const options = { root: f.root, project: "demo", ...nativeOptions };
  const created = await f.task({ replyToAgentId: "desktop" });
  const failed = await schedulePass(options, { ...f.deps, launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.equal(failed.code, "native_not_launched");
  await pump();
  assert.equal(sends.length, 1);
  assert.match(sends[0], new RegExp(created.id));
  let task = await getTask(f.root, "demo", created.id);
  await updateTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "pending" });
  const opened = await schedulePass(options, f.deps);
  assert.equal(opened.action, "opened_native");
  await editTerminal(f, opened.terminalId, { status: "exited" });
  await schedulePass(options, f.deps);
  task = await getTask(f.root, "demo", created.id);
  assert.deepEqual([task.status, task.attempts, task.dispatchBlocks], ["blocked", 0, 2]);
  await pump();
  assert.equal(sends.length, 2, "the second failed window wakes the controller again");
  assert.match(sends[1], new RegExp(created.id));
});

test("bootstrap marks CLI agents unavailable when their executable disappears", async () => {
  const { root, source } = await setup();
  const previousCodexBin = process.env.CODEX_BIN;
  const previousClaudeBin = process.env.CLAUDE_BIN;
  try {
    await setAgentStatus(root, { project: "demo", agentId: "codex", status: "unavailable", quality: "degraded", note: "Operator paused this agent." });
    process.env.CODEX_BIN = path.join(root, "missing-codex.exe");
    process.env.CLAUDE_BIN = path.join(root, "missing-claude.exe");
    const result = await schedulePass({ root, project: "demo", execute: true, native: false, bootstrap: true }, { runWorker: async () => { throw new Error("must not run"); } });
    assert.equal(result.action, "waiting_for_channel");
    const agents = await listAgents(root, "demo");
    const codex = agents.find((agent) => agent.agentId === "codex");
    const claude = agents.find((agent) => agent.agentId === "claude");
    assert.equal(codex.status, "unavailable");
    assert.equal(codex.note, "Operator paused this agent.");
    assert.equal(claude.status, "unavailable");
    assert.equal(claude.note, "Local CLI executable is unavailable.");
  } finally {
    if (previousCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousCodexBin;
    if (previousClaudeBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousClaudeBin;
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("bootstrap restores its CLI-unavailable state for historical and custom unbound agents after the executable returns", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-bootstrap-restore-root-"));
  const profile = path.join(root, "profile");
  const codexBin = path.join(root, "codex.exe");
  const claudeBin = path.join(root, "claude.exe");
  const previousUserProfile = process.env.USERPROFILE;
  const previousCodexBin = process.env.CODEX_BIN;
  const previousClaudeBin = process.env.CLAUDE_BIN;
  try {
    await registerAgent(root, { project: "demo", agentId: "codex-cli", agentType: "codex", runtime: "cli", status: "unavailable", note: "Local CLI executable is unavailable." });
    await registerAgent(root, { project: "demo", agentId: "claude-code", agentType: "claude", runtime: "cli", status: "unavailable", note: "Local CLI executable is unavailable." });
    await registerAgent(root, { project: "demo", agentId: "custom-fallback", agentType: "codex", runtime: "cli" });
    await registerAgent(root, { project: "demo", agentId: "manual-fallback", agentType: "codex", runtime: "cli", status: "unavailable", note: "Operator paused this agent." });
    process.env.USERPROFILE = profile;
    process.env.CODEX_BIN = codexBin;
    process.env.CLAUDE_BIN = claudeBin;
    await bootstrap(root, "demo");
    const missing = (await listAgents(root, "demo")).find((agent) => agent.agentId === "custom-fallback");
    assert.equal(missing.status, "unavailable");
    assert.equal(missing.note, "Local CLI executable is unavailable.");
    await writeFile(codexBin, "synthetic");
    await writeFile(claudeBin, "synthetic");
    await bootstrap(root, "demo");
    const agents = await listAgents(root, "demo");
    assert.equal(agents.find((agent) => agent.agentId === "codex-cli").status, "available");
    assert.equal(agents.find((agent) => agent.agentId === "claude-code").status, "available");
    const restored = agents.find((agent) => agent.agentId === "custom-fallback");
    assert.equal(restored.status, "available");
    assert.equal(restored.channel, null);
    const manual = agents.find((agent) => agent.agentId === "manual-fallback");
    assert.equal(manual.status, "unavailable");
    assert.equal(manual.note, "Operator paused this agent.");
    await setAgentStatus(root, { project: "demo", agentId: "codex-cli", status: "unavailable", note: "CC Switch channel catalog is unavailable; inspect before retrying." });
    await bootstrap(root, "demo");
    const catalogUnavailable = (await listAgents(root, "demo")).find((agent) => agent.agentId === "codex-cli");
    assert.equal(catalogUnavailable.status, "unavailable");
    assert.equal(catalogUnavailable.note, "CC Switch channel catalog is unavailable; inspect before retrying.");
  } finally {
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousCodexBin;
    if (previousClaudeBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousClaudeBin;
    await rm(root, { recursive: true, force: true });
  }
});

test("bootstrap preserves a missing historical channel while restoring active custom bindings", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-bootstrap-rebind-root-"));
  const profile = path.join(root, "profile");
  const databasePath = path.join(profile, ".cc-switch", "cc-switch.db");
  const codexBin = path.join(root, "codex.exe");
  const claudeBin = path.join(root, "claude.exe");
  const previousUserProfile = process.env.USERPROFILE;
  const previousCodexBin = process.env.CODEX_BIN;
  const previousClaudeBin = process.env.CLAUDE_BIN;
  const activeChannel = { id: "active-channel", name: "Fixture Any", agentType: "codex", host: "codex.example.invalid", model: "fixture-model", protocol: "responses" };
  const oldChannel = { id: "old-channel", name: "Old", agentType: "codex", host: "old.example.invalid", model: "old-model", protocol: "responses" };
  try {
    await mkdir(path.dirname(databasePath), { recursive: true });
    const db = new DatabaseSync(databasePath);
    db.exec("CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, is_current INTEGER, PRIMARY KEY(id, app_type))");
    db.prepare("INSERT INTO providers VALUES (?, ?, ?, ?, ?)").run(activeChannel.id, activeChannel.name, "codex", JSON.stringify({
      config: 'model_provider = "fixture"\nmodel = "fixture-model"\n[model_providers.fixture]\nbase_url = "https://codex.example.invalid/v1"\nwire_api = "responses"\n',
      auth: { OPENAI_API_KEY: "synthetic" },
    }), 0);
    db.close();
    await writeFile(codexBin, "synthetic");
    await writeFile(claudeBin, "synthetic");
    await registerAgent(root, { project: "demo", agentId: "codex-cli", agentType: "codex", runtime: "cli", channel: oldChannel, status: "unavailable", note: "Local CLI executable is unavailable." });
    await registerAgent(root, { project: "demo", agentId: "codex-custom", agentType: "codex", runtime: "cli", channel: activeChannel, status: "unavailable", note: "Local CLI executable is unavailable." });
    await registerAgent(root, { project: "demo", agentId: "codex-stale", agentType: "codex", runtime: "cli", channel: oldChannel, status: "available" });
    await registerAgent(root, { project: "demo", agentId: "codex-manual", agentType: "codex", runtime: "cli", channel: activeChannel, status: "unavailable", note: "Operator paused this agent." });
    const reserved = await createTask(root, { project: "demo", taskId: "reserved-old-channel", title: "Reserved channel", goal: "Keep the explicitly selected channel", cwd: root, targetAgentId: "codex-cli" });
    process.env.USERPROFILE = profile;
    process.env.CODEX_BIN = codexBin;
    process.env.CLAUDE_BIN = claudeBin;
    await bootstrap(root, "demo");
    const agents = await listAgents(root, "demo");
    const historical = agents.find((agent) => agent.agentId === "codex-cli");
    assert.equal(historical.status, "unavailable");
    assert.equal(historical.note, "Saved channel is no longer available in CC Switch.");
    assert.deepEqual(historical.channel, oldChannel);
    assert.ok(agents.some((agent) => agent.agentId.startsWith("codex-cli-") && agent.channel?.id === activeChannel.id));
    assert.equal(agents.find((agent) => agent.agentId === "codex-custom").status, "available");
    const stale = agents.find((agent) => agent.agentId === "codex-stale");
    assert.equal(stale.status, "unavailable");
    assert.equal(stale.note, "Saved channel is no longer available in CC Switch.");
    const manual = agents.find((agent) => agent.agentId === "codex-manual");
    assert.equal(manual.status, "unavailable");
    assert.equal(manual.note, "Operator paused this agent.");
    const scheduled = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async () => { throw new Error("The reserved task must not move to another channel"); },
    });
    assert.equal(scheduled.action, "waiting_for_channel");
    const pending = await getTask(root, "demo", reserved.id);
    assert.equal(pending.status, "pending");
    assert.equal(pending.attempts, 0);
    assert.equal(pending.execution, null);
  } finally {
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousCodexBin;
    if (previousClaudeBin === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previousClaudeBin;
    await rm(root, { recursive: true, force: true });
  }
});

test("coordinator fails over from a channel error and then activates cross-provider review", async () => {
  const { root, source, workflow } = await setup();
  try {
    let calls = 0;
    const implementation = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, {
      runWorker: async ({ onSpawn }) => {
        calls += 1;
        await onSpawn?.(999991);
        return calls === 1
          ? { ok: false, code: "channel_unavailable" }
          : { ok: true, result: { outcome: "done", summary: "implemented", verification: "fake check", reviewedSnapshot: "" } };
      },
    });
    assert.equal(implementation.action, "retry_scheduled");
    const failover = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, {
      runWorker: async ({ onSpawn }) => {
        await onSpawn?.(999992);
        return { ok: true, result: { outcome: "done", summary: "implemented", verification: "fake check", reviewedSnapshot: "" } };
      },
    });
    assert.equal(failover.action, "completed");
    await setAgentStatus(root, { project: "demo", agentId: "codex", status: "available", quality: "normal", note: "test restored channel" });
    const review = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, {
      runWorker: async ({ task, prompt, onSpawn }) => {
        await onSpawn?.(999993);
        const context = JSON.parse(prompt.slice(prompt.indexOf("{")));
        assert.equal(task.kind, "review");
        return { ok: true, result: { outcome: "approved", summary: "reviewed", verification: "fake review", reviewedSnapshot: context.snapshot } };
      },
    });
    assert.equal(review.action, "completed");
    assert.equal(review.reviewMode, "cross_provider");
    assert.equal((await listTasks(root, "demo", { workflowId: workflow.workflowId })).every((task) => task.status === "completed"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("retry budget blocks repeated failures without starting another worker", async () => {
  const { root, source, workflow } = await setup({ maxAttempts: 1 });
  try {
    let calls = 0;
    const dependencies = { runWorker: async () => { calls++; return { ok: false, code: "channel_unavailable" }; } };
    assert.equal((await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies)).action, "blocked");
    await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies);
    assert.equal(calls, 1);
    const task = (await listTasks(root, "demo")).find((item) => item.id === workflow.implementation.id);
    assert.equal(task.attempts, 1);
    assert.equal(task.status, "blocked");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("a finished worker releases its task lease while the coordinator stays available to claim an explicit continuation", async () => {
  for (const outcome of ["needs_input", "channel_unavailable"]) {
    const { root, source, workflow } = await setup({ maxAttempts: 1, implementationAgentId: "codex" });
    try {
      const stopped = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        runWorker: async ({ onSpawn }) => {
          await onSpawn(999996);
          return outcome === "needs_input"
            ? { ok: true, result: { outcome, summary: "A decision is required.", verification: "Synthetic fixture", reviewedSnapshot: "" } }
            : { ok: false, code: outcome };
        },
      });
      assert.equal(stopped.action, "blocked");
      const task = await getTask(root, "demo", workflow.implementation.id);
      assert.equal(task.run, null);
      assert.equal(task.attempts, 1);
      assert.equal(task.maxAttempts, 1);
      assert.doesNotThrow(() => process.kill(process.pid, 0));
      const handoff = await getTaskHandoff(root, "demo", task.id);
      assert.equal(handoff.execution.observation.state, "idle");
      assert.equal(handoff.continuation.allowed, true);
      const next = handoff.continuation.agents.find((agent) => agent.agentId === "claude");
      const queued = await queueTaskContinuation(root, {
        project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "continue-finished-worker",
        targetAgentId: next.agentId, expectedAgentRevision: next.revision, allowAdditionalAttempt: true,
        body: "Continue only this fixture.",
      });
      assert.equal(queued.task.attempts, 1);
      assert.equal(queued.task.maxAttempts, 2);
      const continued = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        runWorker: async ({ agent, task: claimed, prompt }) => {
          assert.equal(agent.agentId, "claude");
          assert.equal(claimed.attempts, 2);
          assert.equal(claimed.cwd, task.cwd);
          assert.equal(contextFrom(prompt).instructions[0].body, "Continue only this fixture.");
          return doneResult();
        },
      });
      assert.equal(continued.action, "completed");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("unconfirmed termination and a live worker keep their task lease and reject continuation", async () => {
  for (const [code, workerPid] of [["termination_unconfirmed", 999997], ["channel_unavailable", process.pid]]) {
    const { root, source, workflow } = await setup({ maxAttempts: 1, implementationAgentId: "codex" });
    try {
      const stopped = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        runWorker: async ({ onSpawn }) => { await onSpawn(workerPid); return { ok: false, code }; },
      });
      assert.equal(stopped.action, "blocked");
      const task = await getTask(root, "demo", workflow.implementation.id);
      assert.equal(task.run.runnerPid, process.pid);
      assert.equal(task.run.workerPid, workerPid);
      const handoff = await getTaskHandoff(root, "demo", task.id);
      assert.equal(handoff.continuation.reason, "execution_running");
      const next = (await listAgents(root, "demo")).find((agent) => agent.agentId === "claude");
      const statePath = path.join(root, "demo", "workflow-state.json");
      const before = await readFile(statePath);
      await assert.rejects(queueTaskContinuation(root, {
        project: "demo", taskId: task.id, expectedRevision: task.revision, requestId: "do-not-take-live-work",
        targetAgentId: next.agentId, expectedAgentRevision: next.revision, allowAdditionalAttempt: true,
      }), { code: "execution_running" });
      assert.deepEqual(await readFile(statePath), before);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("concurrent scheduling passes start only one worker for a task", async () => {
  const { root, source } = await setup();
  try {
    let calls = 0;
    const dependencies = { runWorker: async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { ok: true, result: { outcome: "done", summary: "implemented", verification: "fake", reviewedSnapshot: "" } };
    } };
    const results = await Promise.all([
      schedulePass({ root, project: "demo", execute: true, native: false }, dependencies),
      schedulePass({ root, project: "demo", execute: true, native: false }, dependencies),
    ]);
    assert.equal(calls, 1);
    assert.equal(results.some((item) => item.action === "completed"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("opt-in parallel scheduling runs independent provider workflows concurrently", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-root-"));
  const source = await gitRepo();
  let overlapDeadline;
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", displayName: "Claude" });
    await createTask(root, { project: "demo", taskId: "codex-task", title: "Codex task", goal: "Run the Codex fixture", cwd: source, targetAgentId: "codex" });
    await createTask(root, { project: "demo", taskId: "claude-task", title: "Claude task", goal: "Run the Claude fixture", cwd: source, targetAgentId: "claude" });
    let active = 0;
    let maxActive = 0;
    const seen = [];
    let bothStarted, overlapFailed;
    const overlap = new Promise((resolve, reject) => { bothStarted = resolve; overlapFailed = reject; });
    const result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
      runWorker: async ({ agent }) => {
        active++;
        maxActive = Math.max(maxActive, active);
        seen.push(agent.agentType);
        if (seen.length === 1) overlapDeadline = setTimeout(() => overlapFailed(new Error("The second independent worker did not start")), 15000);
        if (seen.length === 2) { clearTimeout(overlapDeadline); bothStarted(); }
        // Require real overlap without making Git/worktree startup finish within one second.
        try { await overlap; } finally { active--; }
        return doneResult(`${agent.agentType} completed`);
      },
    });
    assert.equal(result.action, "parallel");
    assert.equal(result.results.length, 2);
    assert.equal(maxActive, 2);
    assert.deepEqual(seen.sort(), ["claude", "codex"]);
    assert.equal((await getTask(root, "demo", "codex-task")).status, "completed");
    assert.equal((await getTask(root, "demo", "claude-task")).status, "completed");
  } finally {
    clearTimeout(overlapDeadline);
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("parallel scheduling keeps tasks in the same workflow serial", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-workflow-root-"));
  const source = await gitRepo();
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    await registerAgent(root, { project: "demo", agentId: "claude", agentType: "claude", displayName: "Claude" });
    await createTask(root, { project: "demo", taskId: "same-workflow-a", title: "Shared workflow A", goal: "Run fixture A", cwd: source, targetAgentId: "codex" });
    await createTask(root, { project: "demo", taskId: "same-workflow-b", title: "Shared workflow B", goal: "Run fixture B", cwd: source, targetAgentId: "claude" });
    const statePath = path.join(root, "demo", "workflow-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    for (const task of state.tasks) task.workflowId = "shared-workflow";
    await writeFile(statePath, JSON.stringify(state));
    let calls = 0;
    const result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
      runWorker: async () => { calls++; return doneResult(); },
    });
    assert.equal(result.action, "parallel");
    assert.equal(result.results.length, 1);
    assert.equal(calls, 1);
    const tasks = await listTasks(root, "demo");
    assert.equal(tasks.filter((task) => task.status === "completed").length, 1);
    assert.equal(tasks.filter((task) => task.status === "pending").length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("parallel scheduling does not overlap two tasks on the same provider channel", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-single-provider-root-"));
  const source = await gitRepo();
  try {
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", displayName: "Codex" });
    await createTask(root, { project: "demo", taskId: "codex-task-a", title: "Codex task A", goal: "Run fixture A", cwd: source, targetAgentId: "codex" });
    await createTask(root, { project: "demo", taskId: "codex-task-b", title: "Codex task B", goal: "Run fixture B", cwd: source, targetAgentId: "codex" });
    let calls = 0;
    const result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
      runWorker: async () => { calls++; return doneResult(); },
    });
    assert.equal(result.action, "parallel");
    assert.equal(result.results.length, 1);
    assert.equal(calls, 1);
    assert.equal((await getTask(root, "demo", "codex-task-a")).status, "completed");
    assert.equal((await getTask(root, "demo", "codex-task-b")).status, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("parallel scheduling skips duplicate-channel identities to reach another available channel", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-bound-channels-root-"));
  const source = await gitRepo();
  const channels = [
    { id: "codex-any", name: "Any", agentType: "codex", host: "anyrouter.top", model: "gpt-6-astra", protocol: "responses" },
    { id: "codex-qiandao", name: "Qiandao", agentType: "codex", host: "api.zzzcoding.org", model: "gpt-6-astra", protocol: "responses" },
  ];
  try {
    await registerAgent(root, { project: "demo", agentId: "codex-any", agentType: "codex", runtime: "cli", channel: channels[0], displayName: "Codex Any" });
    await registerAgent(root, { project: "demo", agentId: "codex-any-copy", agentType: "codex", runtime: "cli", channel: channels[0], displayName: "Codex Any second identity" });
    await registerAgent(root, { project: "demo", agentId: "codex-qiandao", agentType: "codex", runtime: "cli", channel: channels[1], displayName: "Codex Qiandao" });
    await createTask(root, { project: "demo", taskId: "bound-any-task", title: "Any task", goal: "Run the Any fixture", cwd: source });
    await createTask(root, { project: "demo", taskId: "bound-qiandao-task", title: "Qiandao task", goal: "Run the Qiandao fixture", cwd: source });
    let active = 0;
    let maxActive = 0;
    const seen = [];
    let releaseWorkers;
    const bothStarted = new Promise(resolve => { releaseWorkers = resolve; });
    // Verify overlap without assuming another Git worktree is ready in 1.5s.
    // A broken scheduler still releases the fixture and fails maxActive below.
    const timer = setTimeout(releaseWorkers, 30000);
    let result;
    try { result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
      prepareCliChannel: async ({ channelId }) => ({ channel: channels.find((channel) => channel.id === channelId), executable: "synthetic-cli.exe", env: {} }),
      runWorker: async ({ agent }) => {
        active++;
        maxActive = Math.max(maxActive, active);
        seen.push(agent.channel.id);
        if (active === 2) releaseWorkers();
        await bothStarted;
        active--;
        return doneResult(`${agent.channel.name} completed`);
      },
    }); } finally { clearTimeout(timer); releaseWorkers(); }
    assert.equal(result.action, "parallel");
    assert.equal(result.results.length, 2);
    assert.equal(maxActive, 2);
    assert.deepEqual(seen.sort(), ["codex-any", "codex-qiandao"]);
    assert.equal((await getTask(root, "demo", "bound-any-task")).execution.channel.id, "codex-any");
    assert.equal((await getTask(root, "demo", "bound-qiandao-task")).execution.channel.id, "codex-qiandao");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("parallel scheduling serializes separate agents that share one bound channel", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-shared-channel-root-"));
  const source = await gitRepo();
  const channel = { id: "codex-any", name: "Any", agentType: "codex", host: "anyrouter.top", model: "gpt-6-astra", protocol: "responses" };
  try {
    await registerAgent(root, { project: "demo", agentId: "codex-one", agentType: "codex", runtime: "cli", channel, displayName: "Codex one" });
    await registerAgent(root, { project: "demo", agentId: "codex-two", agentType: "codex", runtime: "cli", channel, displayName: "Codex two" });
    await createTask(root, { project: "demo", taskId: "shared-channel-a", title: "Shared channel A", goal: "Run fixture A", cwd: source });
    await createTask(root, { project: "demo", taskId: "shared-channel-b", title: "Shared channel B", goal: "Run fixture B", cwd: source });
    const result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
      prepareCliChannel: async () => ({ channel, executable: "synthetic-cli.exe", env: {} }),
      runWorker: async () => doneResult(),
    });
    assert.equal(result.action, "parallel");
    assert.equal(result.results.length, 1);
    assert.equal((await listTasks(root, "demo")).filter((task) => task.status === "pending").length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("parallel preselection rejects changed bindings and fallback revisions without spending another attempt", async () => {
  const channels = [
    { id: "channel-a", name: "Channel A", agentType: "codex", host: "a.example.invalid", model: "fixture-a", protocol: "responses" },
    { id: "channel-b", name: "Channel B", agentType: "codex", host: "b.example.invalid", model: "fixture-b", protocol: "responses" },
  ];
  for (const change of ["binding", "fallback", "fallback-revision"]) {
    const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-parallel-selection-race-"));
    const source = await gitRepo();
    try {
      await registerAgent(root, { project: "demo", agentId: "worker-a", agentType: "codex", runtime: "cli", channel: channels[0] });
      await registerAgent(root, { project: "demo", agentId: "worker-b", agentType: "codex", runtime: "cli", channel: change === "binding" ? channels[1] : null });
      const select = (channel, expectedRevision, requestId) => setCliChannel(root, {
        project: "demo", agentType: "codex", channelId: channel.id, expectedRevision, requestId,
      }, { listCliChannels: async () => channels });
      if (change !== "binding") await select(channels[1], 0, "initial-b");
      const first = await createTask(root, { project: "demo", taskId: "selected-first", title: "First channel", goal: "Synthetic work A", cwd: source, targetAgentId: "worker-a" });
      const second = await createTask(root, { project: "demo", taskId: "selected-second", title: "Second channel", goal: "Synthetic work B", cwd: source, targetAgentId: "worker-b" });
      const calls = [];
      const prepared = [];
      const dependencies = {
        prepareCliChannel: async ({ channelId, freshHome }) => {
          assert.equal(freshHome, true);
          prepared.push(channelId);
          return { channel: channels.find((channel) => channel.id === channelId), executable: "synthetic-cli.exe", env: {} };
        },
        runWorker: async ({ task, preparedChannel }) => {
          calls.push(task.id);
          assert.equal(task.execution.channel.id, preparedChannel.channel.id);
          return doneResult();
        },
      };
      let changed;
      const changeSelection = async () => {
        if (change === "binding") {
          await registerAgent(root, { project: "demo", agentId: "worker-b", agentType: "codex", runtime: "cli", channel: channels[0] });
        } else {
          await select(channels[0], 1, "changed-a");
          if (change === "fallback-revision") await select(channels[1], 2, "restored-b");
        }
      };
      const result = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
        ...dependencies,
        schedulePass: async (selectedOptions, passDependencies) => {
          // Change settings after the whole batch has selected, before either
          // real child pass reads its current agent and channel settings.
          changed ??= changeSelection();
          await changed;
          return schedulePass(selectedOptions, passDependencies);
        },
      });
      assert.equal(result.action, "parallel", change);
      assert.equal(result.results.length, 2, change);
      assert.equal(result.results.find((item) => item.taskId === first.id).action, "completed", change);
      assert.equal(result.results.find((item) => item.taskId === second.id).action, "contended", change);
      assert.deepEqual(calls, [first.id], change);
      assert.deepEqual(prepared, [channels[0].id], change);
      const pending = await getTask(root, "demo", second.id);
      assert.equal(pending.status, "pending", change);
      assert.equal(pending.attempts, 0, change);
      assert.equal(pending.execution, null, change);
      const next = await scheduleParallelPass({ root, project: "demo", execute: true, native: false, parallelism: 2 }, dependencies);
      assert.equal(next.results[0].action, "completed", change);
      assert.deepEqual(calls, [first.id, second.id], change);
      const completed = await getTask(root, "demo", second.id);
      assert.equal(completed.attempts, 1, change);
      assert.equal(completed.execution.channel.id, channels[change === "fallback-revision" ? 1 : 0].id, change);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("review findings return the implementation to its queue and respect the review round budget", async () => {
  const { root, source } = await setup({ maxReviewRounds: 1 });
  try {
    await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async () => ({ ok: true, result: { outcome: "done", summary: "implemented", verification: "fake", reviewedSnapshot: "" } }),
    });
    const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ prompt }) => ({ ok: true, result: {
        outcome: "changes_requested", summary: "Fix missing edge case.", verification: "Reviewed the diff.",
        reviewedSnapshot: JSON.parse(prompt.slice(prompt.indexOf("{"))).snapshot,
      } }),
    });
    assert.equal(result.action, "changes_requested");
    assert.equal((await listTasks(root, "demo")).every((task) => task.status === "blocked"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("coordinator waits when both channels are unavailable", async () => {
  const { root, source } = await setup();
  try {
    await setAgentStatus(root, { project: "demo", agentId: "codex", status: "unavailable", quality: "degraded", note: "down" });
    await setAgentStatus(root, { project: "demo", agentId: "claude", status: "unavailable", quality: "degraded", note: "down" });
    const result = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, { runWorker: async () => { throw new Error("must not run"); } });
    assert.equal(result.action, "waiting_for_channel");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("review changes are rejected when the reviewer modifies the isolated worktree", async () => {
  const { root, source } = await setup();
  try {
    const first = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, {
      runWorker: async ({ onSpawn }) => { await onSpawn?.(999994); return { ok: true, result: { outcome: "done", summary: "implemented", verification: "fake", reviewedSnapshot: "" } }; },
    });
    assert.equal(first.action, "completed");
    const changed = await schedulePass({ root, project: "demo", execute: true, native: false, once: true }, {
      runWorker: async ({ task, onSpawn }) => {
        await onSpawn?.(999995);
        await writeFile(path.join(task.cwd, "reviewer-wrote.txt"), "reviewer must be read-only\n");
        return { ok: true, result: { outcome: "approved", summary: "bad", verification: "bad", reviewedSnapshot: "" } };
      },
    });
    assert.equal(changed.action, "blocked");
    assert.equal(changed.code, "review_snapshot_mismatch");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("live task progress is readable before worker exit and keeps execution metadata and opt-in output", async () => {
  for (const terminalOutput of [false, true]) {
    const { root, source, workflow } = await setup({ implementationAgentId: "codex", reviewAgentId: "claude" });
    try {
      await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex", model: "gpt-5.4" });
      let workerFailure;
      const result = await schedulePass({ root, project: "demo", execute: true, native: false, terminalOutput }, {
        runWorker: async ({ agent, task, onProgress, terminalOutput: enabled }) => {
          try {
          assert.equal(agent.agentType, "codex");
          assert.equal(enabled, terminalOutput);
          const at = new Date().toISOString();
          const progress = progressSnapshot(task, { reportedModel: "gpt-5.5", rawEvent: "private-fixture-event",
            terminalOutput: { schemaVersion: 1, stdout: "private-fixture-stdout", entries: [
              { sequence: 1, at, category: "assistant", text: "A short public update. password=private-fixture-password" },
            ] },
          });
          onProgress(progress);
          const live = await waitForTask(root, task.id, (current) => current.progress?.stage === "tool_use");
          assert.equal(live.status, "in_progress");
          assert.equal(live.revision, task.revision);
          assert.equal(live.progress.toolCalls, 1);
          assert.equal(live.execution.model, "gpt-5.4");
          assert.equal(live.execution.outputEnabled, terminalOutput);
          assert.equal(live.progress.terminalOutput, undefined);
          assert.equal(live.progress.reportedModel, "gpt-5.5");
          if (terminalOutput) assert.equal(live.terminalOutput.entries[0].text, "A short public update. password=[redacted]");
          else assert.equal(live.terminalOutput, null);
          assert.doesNotMatch(JSON.stringify(live), /private-fixture/);
          return { ...doneResult(), progress: { ...progress, stage: "result", resultSeen: true } };
          } catch (error) { workerFailure = error; throw error; }
        },
      });
      assert.ifError(workerFailure);
      assert.equal(result.action, "completed");
      const completed = await getTask(root, "demo", workflow.implementation.id);
      assert.equal(completed.progress.stage, "completed");
      assert.equal(completed.progress.resultSeen, true);
      assert.ok(completed.progress.events.some((event) => event.category === "verifying"));
      assert.equal(completed.progress.events.at(-1).category, "completed");
      assert.equal(completed.execution.runtime, "cli");
      assert.equal(completed.execution.agentType, "codex");
      assert.equal(completed.execution.model, "gpt-5.4");
      assert.equal(completed.execution.outputEnabled, terminalOutput);
      assert.equal(completed.progress.reportedModel, "gpt-5.5");
      assert.equal(completed.resultHistory.at(-1).execution.model, "gpt-5.4");
      assert.equal(Boolean(completed.terminalOutput), terminalOutput);
      assert.doesNotMatch(JSON.stringify(completed), /private-fixture/);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("rejected progress does not turn a valid worker result into a provider failure", async () => {
  const { root, source, workflow } = await setup({ implementationAgentId: "codex" });
  try {
    const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ task, onProgress, terminalOutput }) => {
        assert.equal(terminalOutput, false);
        const invalid = progressSnapshot(task, { schemaVersion: 99 });
        onProgress(invalid);
        return { ...doneResult(), progress: invalid };
      },
    });
    assert.equal(result.action, "completed");
    assert.equal((await getTask(root, "demo", workflow.implementation.id)).status, "completed");
    const agent = (await listAgents(root, "demo")).find((item) => item.agentId === "codex");
    assert.equal(agent.failureCount, 0);
    assert.equal(agent.lastFailureCode, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("instructions added during execution defer completion and appear in the next actual prompt", async () => {
  const { root, source, workflow } = await setup({ implementationAgentId: "codex", reviewAgentId: "claude", maxAttempts: 1 });
  try {
    const instructionBody = "Include the terminal and model in a concise result.";
    const first = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ task, prompt }) => {
        assert.deepEqual(contextFrom(prompt).instructions, []);
        const added = await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
          requestId: "during-implementation", body: instructionBody });
        assert.equal(added.task.status, "in_progress");
        assert.equal(added.task.revision, task.revision);
        assert.equal(added.instruction.status, "queued");
        assert.equal(added.instruction.receivedAttempt, null);
        return doneResult("Initial result before the extra instruction");
      },
    });
    assert.equal(first.action, "pending");
    const queued = await getTask(root, "demo", workflow.implementation.id);
    assert.equal(queued.status, "pending");
    assert.equal(queued.attempts, 1);
    assert.equal(queued.maxAttempts, 2);
    assert.equal(queued.instructions[0].status, "queued");
    assert.equal(queued.lastPacketId, null);
    assert.equal(queued.resultHistory.at(-1).summary, "Initial result before the extra instruction");
    assert.equal(queued.resultHistory.at(-1).superseded, true);
    assert.equal((await getTask(root, "demo", workflow.review.id)).status, "waiting_on_implementation");
    const second = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ task, prompt }) => {
        const context = contextFrom(prompt);
        assert.equal(task.attempts, 2);
        assert.deepEqual(context.instructions, [{ body: instructionBody, receivedAttempt: 2 }]);
        assert.equal(context.previousResult.summary, "Initial result before the extra instruction");
        const received = await getTask(root, "demo", task.id);
        assert.equal(received.instructions[0].status, "received");
        assert.equal(received.instructions[0].receivedBy, "codex");
        assert.equal(received.instructions[0].receivedAttempt, 2);
        assert.equal("applied" in received.instructions[0], false);
        return doneResult("The follow-up is reflected in this result");
      },
    });
    assert.equal(second.action, "completed");
    const completed = await getTask(root, "demo", workflow.implementation.id);
    assert.equal(completed.instructions[0].status, "received");
    assert.equal(completed.instructions[0].receivedAttempt, 2);
    assert.equal(completed.resultHistory.length, 2);
    assert.equal((await getTask(root, "demo", workflow.review.id)).status, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("a superseded review verdict does not penalize the implementation or claim completion", async () => {
  const { root, source, workflow } = await setup({ implementationAgentId: "codex", reviewAgentId: "claude", maxAttempts: 1 });
  try {
    assert.equal((await schedulePass({ root, project: "demo", execute: true, native: false }, { runWorker: async () => doneResult() })).action, "completed");
    const firstReview = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ task, prompt }) => {
        assert.equal(task.kind, "review");
        await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
          requestId: "during-review", body: "Also review the failure path before giving a final verdict." });
        return { ok: true, result: { outcome: "changes_requested", summary: "Provisional findings before the extra check", verification: "Synthetic review", reviewedSnapshot: contextFrom(prompt).snapshot } };
      },
    });
    assert.equal(firstReview.action, "pending");
    const queued = await getTask(root, "demo", workflow.review.id);
    assert.equal(queued.status, "pending");
    assert.equal(queued.reviewDecision, null);
    assert.equal(queued.lastPacketId, null);
    assert.equal(queued.instructions[0].status, "queued");
    assert.equal(queued.resultHistory.at(-1).superseded, true);
    assert.equal((await getTask(root, "demo", workflow.implementation.id)).status, "completed");
    assert.equal((await listAgents(root, "demo")).find((agent) => agent.agentId === "codex").failureCount, 0);
    const finalReview = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ task, prompt }) => {
        assert.equal(task.kind, "review");
        assert.equal(contextFrom(prompt).instructions[0].receivedAttempt, 2);
        return { ok: true, result: { outcome: "approved", summary: "The current review is complete", verification: "Synthetic review", reviewedSnapshot: contextFrom(prompt).snapshot } };
      },
    });
    assert.equal(finalReview.action, "completed");
    assert.equal((await getTask(root, "demo", workflow.review.id)).reviewDecision, "approved");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("Codex and Claude can exchange implementation and independent review roles", async () => {
  for (const [implementationAgentId, reviewAgentId] of [["codex", "claude"], ["claude", "codex"]]) {
    const { root, source, workflow } = await setup({ implementationAgentId, reviewAgentId, requireCrossReview: true });
    try {
      const seen = [];
      const dependencies = { runWorker: async ({ task, agent, prompt, terminalOutput }) => {
        seen.push({ role: task.kind, provider: agent.agentType });
        assert.equal(terminalOutput, false);
        return task.kind === "implementation" ? doneResult() : { ok: true, result: {
          outcome: "approved", summary: "Cross-provider review finished", verification: "Synthetic review", reviewedSnapshot: contextFrom(prompt).snapshot,
        } };
      } };
      assert.equal((await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies)).action, "completed");
      const review = await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies);
      assert.equal(review.action, "completed");
      assert.equal(review.reviewMode, "cross_provider");
      assert.deepEqual(seen, [{ role: "implementation", provider: implementationAgentId }, { role: "review", provider: reviewAgentId }]);
      assert.equal((await getTask(root, "demo", workflow.implementation.id)).execution.agentType, implementationAgentId);
      assert.equal((await getTask(root, "demo", workflow.review.id)).execution.agentType, reviewAgentId);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("review routing uses the implementation's recorded provider after an agent registration changes", async () => {
  const { root, source, workflow } = await setup({ implementationAgentId: "codex", reviewAgentId: "claude", requireCrossReview: true });
  try {
    assert.equal((await schedulePass({ root, project: "demo", execute: true, native: false }, { runWorker: async () => doneResult() })).action, "completed");
    await registerAgent(root, { project: "demo", agentId: "codex", agentType: "claude", model: "claude-sonnet-4-6" });
    const review = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      runWorker: async ({ agent, prompt }) => {
        assert.equal(agent.agentId, "claude");
        assert.equal(agent.agentType, "claude");
        return { ok: true, result: { outcome: "approved", summary: "Reviewed the recorded Codex execution", verification: "Synthetic review", reviewedSnapshot: contextFrom(prompt).snapshot } };
      },
    });
    assert.equal(review.action, "completed");
    assert.equal(review.reviewMode, "cross_provider");
    assert.equal((await getTask(root, "demo", workflow.implementation.id)).execution.agentType, "codex");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

test("registration changes between selection and claim cannot start a stale provider, model, or runtime", async () => {
  for (const registration of [
    { agentType: "claude", runtime: "cli", model: "claude-sonnet-4-6" },
    { agentType: "codex", runtime: "desktop", model: "gpt-5.5" },
  ]) {
    const { root, source, workflow } = await setup({ implementationAgentId: "codex" });
    try {
      let calls = 0;
      const runWorker = async ({ agent, task }) => {
        calls++;
        assert.equal(agent.agentType, registration.agentType);
        assert.equal(agent.runtime, "cli");
        assert.equal(agent.model, registration.model);
        assert.equal(task.execution.agentType, agent.agentType);
        assert.equal(task.execution.runtime, agent.runtime);
        assert.equal(task.execution.model, agent.model);
        return doneResult();
      };
      const first = await schedulePass({ root, project: "demo", execute: true, native: false }, {
        claimTask: async (store, input) => {
          await registerAgent(store, { project: "demo", agentId: "codex", ...registration });
          return claimTask(store, input);
        },
        runWorker,
      });
      assert.equal(first.action, "contended");
      assert.equal(calls, 0);
      const pending = await getTask(root, "demo", workflow.implementation.id);
      assert.equal(pending.status, "pending");
      assert.equal(pending.attempts, 0);
      assert.equal(pending.execution, null);
      const second = await schedulePass({ root, project: "demo", execute: true, native: false }, { runWorker });
      assert.equal(second.action, registration.runtime === "cli" ? "completed" : "waiting_for_channel");
      assert.equal(calls, registration.runtime === "cli" ? 1 : 0);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  }
});

test("legacy cross-provider reviews block explicitly without stopping later task scheduling", async () => {
  const { root, source, workflow } = await setup({ implementationAgentId: "codex", reviewAgentId: "claude", requireCrossReview: true });
  try {
    await schedulePass({ root, project: "demo", execute: true, native: false }, { runWorker: async () => doneResult() });
    const statePath = path.join(root, "demo", "workflow-state.json");
    const state = JSON.parse(await readFile(statePath, "utf8"));
    delete state.tasks.find((task) => task.id === workflow.implementation.id).execution;
    await writeFile(statePath, JSON.stringify(state));
    let calls = 0;
    const dependencies = { runWorker: async () => { calls++; return doneResult(); } };
    const result = await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies);
    assert.equal(result.action, "blocked");
    assert.equal(result.code, "missing_execution_metadata");
    assert.equal(calls, 0);
    const review = await getTask(root, "demo", workflow.review.id);
    assert.equal(review.status, "blocked");
    assert.equal(review.needsInput, true);
    assert.equal(review.attempts, 0);
    assert.equal(review.execution, null);
    assert.match(review.nextAction, /Rerun the implementation/);
    await createTask(root, { project: "demo", taskId: "unrelated-next-task", title: "Independent task", goal: "Continue scheduling", cwd: source, targetAgentId: "codex" });
    const next = await schedulePass({ root, project: "demo", execute: true, native: false }, dependencies);
    assert.equal(next.action, "completed");
    assert.equal(next.taskId, "unrelated-next-task");
    assert.equal(calls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
});

for (const schedule of [schedulePass, scheduleParallelPass]) {
  test(`${schedule.name} recovers only taskId and preserves unrelated work, messages and budgets`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-scoped-recovery-root-"));
    const source = await gitRepo();
    try {
      await registerAgent(root, { project: "demo", agentId: "codex", agentType: "codex" });
      const pending = await createTask(root, { project: "demo", taskId: "older-pending", title: "Older pending task",
        goal: "Leave this higher-priority task queued.", cwd: source, targetAgentId: "codex", priority: 5, maxAttempts: 4 });
      for (const kind of ["implementation", "review"]) {
        const agentId = `claude-${kind}`;
        await registerAgent(root, { project: "demo", agentId, agentType: "claude" });
        const orphan = await createTask(root, { project: "demo", taskId: `unrelated-${kind}`, kind,
          title: `Unrelated ${kind}`, goal: "Preserve this interrupted task.", cwd: source,
          targetAgentId: agentId, replyToAgentId: "codex", maxAttempts: 3, maxReviewRounds: 2 });
        await claimTask(root, { project: "demo", taskId: orphan.id, expectedRevision: orphan.revision,
          agentId, runnerPid: 2147483647 });
        await sendMessage(root, { project: "demo", fromAgentId: agentId, toAgentId: "codex", taskId: orphan.id,
          body: "An existing message for this unrelated task must remain unread." });
      }
      const target = await createTask(root, { project: "demo", taskId: "selected-interrupted", title: "Selected task",
        goal: "Continue this task only.", cwd: source, targetAgentId: "codex", maxAttempts: 2, maxReviewRounds: 2 });
      const prepared = await prepareTaskWorkspace(root, { project: "demo", taskId: target.id });
      await writeFile(path.join(prepared.cwd, "partial.txt"), "Preserve the interrupted implementation.\n");
      const interrupted = await claimTask(root, { project: "demo", taskId: target.id,
        expectedRevision: prepared.revision, agentId: "codex", runnerPid: 2147483647 });
      assert.equal(interrupted.attempts, 1);
      const statePath = path.join(root, "demo", "workflow-state.json");
      const before = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(before.messages.length, 2);
      const calls = [];
      const result = await schedule({ root, project: "demo", execute: true, native: false, taskId: target.id, parallelism: 2 }, {
        runWorker: async ({ agent, task }) => {
          calls.push(task.id);
          assert.equal(agent.agentId, "codex");
          assert.equal(task.id, target.id);
          assert.equal(task.attempts, 2);
          assert.equal(task.maxAttempts, interrupted.maxAttempts);
          assert.equal(task.cwd, prepared.cwd);
          assert.equal(await readFile(path.join(task.cwd, "partial.txt"), "utf8"), "Preserve the interrupted implementation.\n");
          return doneResult("Completed only the selected task.");
        },
      });
      if (schedule === scheduleParallelPass) {
        assert.equal(result.action, "parallel");
        assert.equal(result.results.length, 1);
        assert.equal(result.results[0].action, "completed");
      } else assert.equal(result.action, "completed");
      assert.deepEqual(calls, [target.id]);
      const after = JSON.parse(await readFile(statePath, "utf8"));
      assert.deepEqual(after.tasks.filter((task) => task.id !== target.id), before.tasks.filter((task) => task.id !== target.id));
      assert.deepEqual(after.messages, before.messages);
      assert.deepEqual(after.agents.filter((agent) => agent.agentId !== "codex"), before.agents.filter((agent) => agent.agentId !== "codex"));
      assert.equal(after.tasks.find((task) => task.id === pending.id).status, "pending");
      const completed = after.tasks.find((task) => task.id === target.id);
      assert.equal(completed.status, "completed");
      assert.equal(completed.attempts, 2);
      assert.equal(completed.maxAttempts, interrupted.maxAttempts);
      assert.equal(completed.maxReviewRounds, interrupted.maxReviewRounds);
      assert.equal(completed.cwd, prepared.cwd);
      assert.equal(completed.run, null);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  });

  test(`${schedule.name} retains global recovery without taskId and does not replenish attempts`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-global-recovery-root-"));
    const source = await gitRepo();
    try {
      for (const [kind, agentId] of [["implementation", "codex"], ["review", "claude"]]) {
        await registerAgent(root, { project: "demo", agentId, agentType: agentId });
        const task = await createTask(root, { project: "demo", taskId: `interrupted-${kind}`, kind,
          title: `Interrupted ${kind}`, goal: "Recover the stopped worker.", cwd: source,
          targetAgentId: agentId, maxAttempts: 3, maxReviewRounds: 2 });
        await claimTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
          agentId, runnerPid: 2147483647 });
        await setAgentStatus(root, { project: "demo", agentId, status: "unavailable" });
      }
      const statePath = path.join(root, "demo", "workflow-state.json");
      const before = JSON.parse(await readFile(statePath, "utf8"));
      const result = await schedule({ root, project: "demo", execute: true, native: false, parallelism: 2 }, {
        runWorker: async () => { assert.fail("Recovery must not start an unavailable worker"); },
      });
      assert.equal(result.action, "waiting_for_channel");
      const after = JSON.parse(await readFile(statePath, "utf8"));
      for (const previous of before.tasks) {
        const recovered = after.tasks.find((task) => task.id === previous.id);
        assert.equal(recovered.status, previous.kind === "review" ? "blocked" : "pending");
        assert.equal(recovered.revision, previous.revision + 1);
        assert.equal(recovered.attempts, 1);
        assert.equal(recovered.maxAttempts, previous.maxAttempts);
        assert.equal(recovered.maxReviewRounds, previous.maxReviewRounds);
        assert.equal(recovered.progress.stage, "interrupted");
      }
      assert.deepEqual(after.agents, before.agents);
      assert.deepEqual(after.messages, before.messages);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(source, { recursive: true, force: true });
    }
  });
}

async function nativeResultAwaitingChecks(t, { agentType = "claude", replyToAgentId, failCheck = false } = {}) {
  const f = await nativeSetup(t);
  await setAgentStatus(f.root, { project: "demo", agentId: "codex", status: "available" });
  const workflow = await createWorkflow(f.root, { project: "demo", title: "Native checked workflow", goal: "Synthetic settlement",
    cwd: f.source, implementationAgentId: agentType, requireCrossReview: true, replyToAgentId,
    checks: [{ command: process.execPath, args: ["-e", `process.exit(${failCheck ? 1 : 0})`] }] });
  const options = { root: f.root, project: "demo", execute: true };
  assert.equal((await schedulePass(options, f.deps)).action, "opened_native");
  const record = f.launches[0];
  await editTerminal(f, record.id, { status: "running", runnerPid: 300020, cliPid: 300021 });
  await setAgentStatus(f.root, { project: "demo", agentId: record.agentId, status: "available" });
  const deps = { isAlive: () => true, env: { KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: "demo", KELIVO_BRIDGE_AGENT_ID: record.agentId,
    KELIVO_BRIDGE_TERMINAL_ID: record.id, KELIVO_BRIDGE_RUN_ID: record.runId } };
  let task = await getTask(f.root, "demo", workflow.implementation.id);
  task = await claimTerminalTask(f.root, { project: "demo", taskId: task.id, agentId: record.agentId, expectedRevision: task.revision }, deps);
  task = (await updateTerminalTask(f.root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
    status: "completed", summary: "Synthetic implementation", verification: "Executor report only" }, deps)).task;
  assert.equal(task.status, "awaiting_review");
  assert.equal(task.settlement.state, "checks_pending");
  return { ...f, workflow, task, options };
}

for (const schedule of [schedulePass, scheduleParallelPass]) {
  test(`${schedule.name} settles unowned native checks before starting cross-client review`, async t => {
    for (const agentType of ["claude", "codex"]) {
      const f = await nativeResultAwaitingChecks(t, { agentType });
      const result = await schedule({ ...f.options, parallelism: 2 }, f.deps);
      assert.equal(result.action, "completed");
      assert.equal(result.checks.length, 1);
      assert.equal(result.checks[0].exitCode, 0);
      const implementation = await getTask(f.root, "demo", f.task.id);
      assert.equal(implementation.settlement.state, "passed");
      assert.equal(implementation.attempts, 1);
      assert.equal((await getTask(f.root, "demo", f.workflow.review.id)).status, "pending");
      assert.equal((await schedulePass(f.options, f.deps)).action, "opened_native");
      assert.equal(f.launches.at(-1).agentType, agentType === "claude" ? "codex" : "claude");
    }
  });
}

test("background passes leave old pending tasks and unowned checks untouched after downtime", async context => {
  const state = await nativeResultAwaitingChecks(context);
  const waiting = await createTask(state.root, { project: "demo", title: "Waiting", goal: "Synthetic", cwd: state.source });
  const deps = { ...state.deps, now: () => Date.now() + 86400001,
    settleNativeTask: async () => assert.fail("Stale checks must not start review") };
  for (const schedule of [schedulePass, scheduleParallelPass]) {
    assert.equal((await schedule({ ...state.options, parallelism: 2 }, deps)).action, "idle");
  }
  assert.equal(state.launches.length, 1);
  assert.deepEqual(await getTask(state.root, "demo", waiting.id), waiting);
  assert.deepEqual(await getTask(state.root, "demo", state.task.id), state.task);
  assert.equal((await schedulePass({ ...state.options, taskId: waiting.id, execute: false }, deps)).action, "would_open_native");
});

test("unowned native settlement preserves dry-run, task scope and explicit controller ownership", async t => {
  const f = await nativeResultAwaitingChecks(t);
  const deps = { ...f.deps, runChecks: async () => assert.fail("No check should run") };
  assert.deepEqual(await schedulePass({ ...f.options, execute: false }, deps), { action: "would_settle_native", taskId: f.task.id });
  for (const schedule of [schedulePass, scheduleParallelPass]) {
    await schedule({ ...f.options, taskId: "unrelated-task", parallelism: 2 }, deps);
  }
  assert.deepEqual(await getTask(f.root, "demo", f.task.id), f.task);
  const owned = await nativeResultAwaitingChecks(t, { replyToAgentId: "controller" });
  assert.equal((await schedulePass(owned.options, { ...owned.deps, runChecks: deps.runChecks })).action, "idle");
  assert.deepEqual(await getTask(owned.root, "demo", owned.task.id), owned.task);
});

test("unowned native settlement blocks failed checks or a changed report snapshot", async t => {
  for (const changed of [false, true]) {
    const f = await nativeResultAwaitingChecks(t, { failCheck: !changed });
    if (changed) await writeFile(path.join(f.task.cwd, "changed-after-report.txt"), "Requires a new report");
    const result = await schedulePass(f.options, f.deps);
    assert.equal(result.action, "blocked");
    assert.equal(result.code, changed ? "workspace_changed_after_report" : "checks_failed");
    assert.notEqual((await getTask(f.root, "demo", f.workflow.review.id)).status, "pending");
    assert.equal(f.launches.length, 1);
  }
});

test("unowned native settlement preserves a live check lease and schedules unrelated work", async t => {
  const { recordSettlementCheck } = await import("../src/workflow.mjs");
  const f = await nativeResultAwaitingChecks(t);
  await recordSettlementCheck(f.root, { project: "demo", taskId: f.task.id, expectedRevision: f.task.revision,
    runnerPid: process.pid, workerPid: process.pid });
  const task = await getTask(f.root, "demo", f.task.id);
  const unrelated = await createTask(f.root, { project: "demo", title: "Independent work", goal: "Synthetic", cwd: f.source, checks: [] });
  const result = await scheduleParallelPass({ ...f.options, parallelism: 2 }, { ...f.deps,
    runChecks: async () => assert.fail("The live check lease cannot be retried") });
  assert.equal(result.action, "parallel");
  assert.equal(result.results[0].action, "opened_native");
  assert.equal(result.results[0].taskId, unrelated.id);
  assert.deepEqual(await getTask(f.root, "demo", task.id), task);
});

test("concurrent unowned native settlement runs configured checks once", async t => {
  const f = await nativeResultAwaitingChecks(t);
  const started = deferred(), finish = deferred();
  let checks = 0;
  const deps = { ...f.deps, runChecks: async () => {
    checks++;
    started.resolve();
    await finish.promise;
    return [{ code: "ok", exitCode: 0 }];
  } };
  const first = schedulePass(f.options, deps);
  await started.promise;
  const second = await schedulePass(f.options, deps);
  finish.resolve();
  assert.equal((await first).action, "completed");
  assert.equal(second.action, "contended");
  assert.equal(checks, 1);
});
