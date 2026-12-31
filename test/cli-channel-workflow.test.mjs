import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  claimTask, createTask, getCliChannelSettings, getTask, getTaskContinuationOptions,
  getTaskHandoff, prepareTaskWorkspace, registerAgent, saveTaskCheckpoint, setCliChannel, updateTask,
} from "../src/workflow.mjs";
import { schedulePass } from "../src/coordinator.mjs";
import { executeWorker } from "../src/worker.mjs";

const channels = [
  { id: "provider-a", name: "Channel A", agentType: "codex", host: "a.example.invalid", model: "saved-a", protocol: "responses" },
  { id: "provider-b", name: "Channel B", agentType: "codex", host: "b.example.invalid", model: "saved-b", protocol: "responses" },
  { id: "中文渠道", name: "CC saved channel", agentType: "claude", host: "cc.example.invalid", model: "saved-cc", protocol: "messages" },
];
const catalog = { listCliChannels: async () => channels };
const select = (root, channel, expectedRevision, requestId) => setCliChannel(root, {
  project: "demo", agentType: channel.agentType, channelId: channel.id, expectedRevision, requestId,
}, catalog);
const stateFile = (root) => path.join(root, "demo", "workflow-state.json");
const done = { ok: true, result: { outcome: "done", summary: "Synthetic result", verification: "Fixture passed", reviewedSnapshot: "" } };

async function fixture(t, { repo = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-channel-flow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "store");
  const cwd = path.join(directory, "workspace");
  await mkdir(cwd);
  if (repo) {
    for (const args of [["init", "--quiet"], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "fixture"]]) {
      assert.equal(spawnSync("git", ["-C", cwd, ...args], { windowsHide: true }).status, 0);
    }
  }
  return { directory, root, cwd };
}

test("channel defaults are read-only, independent of agents, revision checked and idempotent without a catalog", async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(await getCliChannelSettings(root, "demo"), { revision: 0, selections: { codex: null, claude: null } });
  await assert.rejects(readFile(stateFile(root)), { code: "ENOENT" });
  await registerAgent(root, { project: "demo", agentId: "worker", agentType: "codex" });
  await createTask(root, { project: "demo", taskId: "old-task", title: "Keep history", goal: "Fixture", maxAttempts: 1 });
  const original = JSON.parse(await readFile(stateFile(root), "utf8"));
  const selected = await select(root, channels[0], 0, "first");
  assert.equal(selected.revision, 1);
  const firstBytes = await readFile(stateFile(root));
  let reads = 0;
  const retry = await setCliChannel(root, {
    project: "demo", agentType: "codex", channelId: channels[0].id, expectedRevision: 0, requestId: "first",
  }, { listCliChannels: async () => { reads++; throw new Error("private catalog detail"); } });
  assert.equal(retry.duplicate, true);
  assert.equal(reads, 0);
  assert.deepEqual(await readFile(stateFile(root)), firstBytes);
  await assert.rejects(select(root, channels[1], 0, "first"), { code: "channel_request_conflict" });
  const results = await Promise.allSettled([
    select(root, channels[1], 1, "choose-b"),
    select(root, channels[2], 1, "choose-cc"),
  ]);
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(results.find((item) => item.status === "rejected").reason.code, "channel_revision_conflict");
  const currentBytes = await readFile(stateFile(root));
  await assert.rejects(select(root, channels[0], 0, "first"), { code: "channel_revision_conflict" });
  assert.deepEqual(await readFile(stateFile(root)), currentBytes);
  const current = JSON.parse(currentBytes);
  for (const key of ["agents", "tasks", "messages", "packets"]) assert.deepEqual(current[key], original[key]);
  await assert.rejects(setCliChannel(root, { project: "demo", agentType: "claude", channelId: channels[0].id,
    expectedRevision: 2, requestId: "wrong-client" }, catalog), { code: "channel_not_found" });
  await setCliChannel(root, { project: "demo", agentType: "codex", channelId: null, expectedRevision: 2, requestId: "clear" });
  assert.equal((await getCliChannelSettings(root, "demo")).selections.codex, null);
});

test("a disabled CCS route cannot be saved as a worker default", async t => {
  const { root } = await fixture(t);
  const route = { ...channels[0], id: "ccs-routing:codex", source: "ccs-routing", available: false };
  await assert.rejects(setCliChannel(root, { project: "demo", agentType: "codex", channelId: route.id,
    expectedRevision: 0, requestId: "inactive-route" }, { listCliChannels: async () => [route] }), { code: "channel_not_found" });
  assert.equal((await getCliChannelSettings(root, "demo")).revision, 0);
});

test("a run, checkpoint and result keep their public channel identity after settings change", async (t) => {
  const { root } = await fixture(t);
  const channel = { ...channels[0], env: { API_KEY: "fixture-private-secret" }, baseUrl: "https://private.invalid/path" };
  await registerAgent(root, { project: "demo", agentId: "window-a", agentType: "codex", runtime: "external", channel, model: "window-override" });
  const refreshed = await registerAgent(root, { project: "demo", agentId: "window-a", agentType: "codex", runtime: "external" });
  assert.equal(refreshed.model, "window-override");
  assert.deepEqual(refreshed.channel, channels[0]);
  let task = await createTask(root, { project: "demo", taskId: "identity", title: "Identity", goal: "Fixture" });
  task = await claimTask(root, { project: "demo", taskId: task.id, agentId: refreshed.agentId, expectedRevision: task.revision });
  const execution = structuredClone(task.execution);
  assert.equal(execution.modelSource, "agent");
  await saveTaskCheckpoint(root, { project: "demo", taskId: task.id, agentId: refreshed.agentId,
    expectedRevision: task.revision, attempt: task.attempts, summary: "Checkpoint", verification: "Fixture", nextAction: "Finish" });
  await select(root, channels[1], 0, "later-selection");
  const completed = await updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision,
    status: "completed", summary: "Saved result", verification: "Fixture evidence" });
  assert.deepEqual(completed.task.execution, execution);
  assert.deepEqual(completed.packet.metadata.execution, execution);
  assert.deepEqual(completed.task.checkpoint.execution.channel, channels[0]);
  const handoff = await getTaskHandoff(root, "demo", task.id);
  assert.deepEqual(handoff.execution.recorded.channel, channels[0]);
  assert.deepEqual(handoff.latestResult.execution.channel, channels[0]);
  assert.doesNotMatch(await readFile(stateFile(root), "utf8"), /fixture-private-secret|baseUrl|private.invalid/);
});

test("changing a selected channel before claim does not spend an attempt or start a worker", async (t) => {
  const { root, cwd } = await fixture(t, { repo: true });
  await registerAgent(root, { project: "demo", agentId: "codex-worker", agentType: "codex" });
  const task = await createTask(root, { project: "demo", title: "Race", goal: "Fixture", cwd });
  await select(root, channels[0], 0, "start-a");
  let calls = 0;
  const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
    prepareCliChannel: async () => {
      await select(root, channels[1], 1, "race-b");
      return { env: { PRIVATE_KEY: "fixture-secret-a" }, channel: channels[0], executable: "unused" };
    },
    runWorker: async () => { calls++; return done; },
  });
  assert.equal(result.action, "contended");
  assert.equal(calls, 0);
  const current = await getTask(root, "demo", task.id);
  assert.equal(current.status, "pending");
  assert.equal(current.attempts, 0);
  assert.equal(current.execution, null);
});

test("the coordinator freezes its prepared environment and model while other selections change", async (t) => {
  const { root, cwd } = await fixture(t, { repo: true });
  await registerAgent(root, { project: "demo", agentId: "codex-worker", agentType: "codex" });
  const task = await createTask(root, { project: "demo", title: "Freeze", goal: "Fixture", cwd });
  await select(root, channels[0], 0, "start-a");
  const prepared = { env: { PRIVATE_KEY: "fixture-secret-a" }, channel: channels[0], executable: "unused" };
  const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
    prepareCliChannel: async ({ agentType, channelId, freshHome }) => {
      assert.equal(agentType, "codex");
      assert.equal(channelId, channels[0].id);
      assert.equal(freshHome, true);
      return prepared;
    },
    runWorker: async ({ agent, task: claimed, preparedChannel }) => {
      await select(root, channels[1], 1, "while-running");
      assert.equal(preparedChannel, prepared);
      assert.equal(agent.model, "saved-a");
      assert.equal(claimed.execution.modelSource, "channel");
      assert.deepEqual(claimed.execution.channel, channels[0]);
      return done;
    },
  });
  assert.equal(result.action, "completed");
  const completed = await getTask(root, "demo", task.id);
  assert.equal(completed.execution.channel.id, channels[0].id);
  assert.equal(completed.resultHistory.at(-1).execution.model, "saved-a");
  assert.doesNotMatch(await readFile(stateFile(root), "utf8"), /fixture-secret-a|PRIVATE_KEY/);
});

test("coordinator releases only unused or stopped worker homes, independent of task outcome", async context => {
  for (const [scenario, expected, releases] of [
    ["contended", "contended", 1], ["done", "completed", 1], ["cancelled", "blocked", 1],
    ["termination_unconfirmed", "blocked", 0], ["exception", "blocked", 0], ["retained", "completed", 1],
  ]) {
    const { root, cwd } = await fixture(context, { repo: true });
    await registerAgent(root, { project: "demo", agentId: "worker", agentType: "codex" });
    const task = await createTask(root, { project: "demo", title: scenario, goal: "Fixture", cwd, maxAttempts: 1 });
    await select(root, channels[0], 0, "first");
    let released = 0;
    const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
      prepareCliChannel: async () => {
        if (scenario === "contended") await select(root, channels[1], 1, "other");
        return { channel: channels[0], releaseWorkerHome: async () => { released++; return scenario !== "retained"; } };
      },
      runWorker: async () => {
        assert.equal(released, 0);
        if (scenario === "exception") throw new Error("unknown exit");
        return ["done", "retained"].includes(scenario) ? done : { ok: false, code: scenario };
      },
    });
    assert.equal(result.action, expected, scenario);
    assert.equal(released, releases, scenario);
    assert.equal(Boolean(result.workerHomeRetained), !releases || scenario === "retained", scenario);
    assert.equal((await getTask(root, "demo", task.id)).attempts, scenario === "contended" ? 0 : 1, scenario);
  }
});

test("a channel preparation failure is safe and leaves the attempt budget intact", async (t) => {
  const { root, cwd } = await fixture(t, { repo: true });
  await registerAgent(root, { project: "demo", agentId: "codex-worker", agentType: "codex" });
  const task = await createTask(root, { project: "demo", title: "Unavailable", goal: "Fixture", cwd });
  await select(root, channels[0], 0, "start-a");
  const result = await schedulePass({ root, project: "demo", execute: true, native: false }, {
    prepareCliChannel: async () => { throw new Error("private-db-detail secret-fixture"); },
    runWorker: async () => assert.fail("No CLI should start"),
  });
  assert.equal(result.code, "invalid_cli_configuration");
  const current = await getTask(root, "demo", task.id);
  assert.equal(current.status, "blocked");
  assert.equal(current.attempts, 0);
  assert.doesNotMatch(await readFile(stateFile(root), "utf8"), /private-db-detail|secret-fixture/);
});

test("interactive windows are manual participants and external reviews require a stable workspace", async (t) => {
  const { root, cwd } = await fixture(t, { repo: true });
  await registerAgent(root, { project: "demo", agentId: "cc-window", agentType: "claude", runtime: "external", channel: channels[2] });
  let task = await createTask(root, { project: "demo", title: "Manual review", goal: "Fixture", cwd, kind: "review", targetAgentId: "cc-window" });
  const preview = await schedulePass({ root, project: "demo", execute: true, native: false }, { runWorker: async () => assert.fail("Interactive windows are not workers") });
  assert.equal(preview.action, "waiting_for_channel");
  await assert.rejects(claimTask(root, { project: "demo", taskId: task.id, agentId: "cc-window", expectedRevision: task.revision }), /Prepare.*workspace/);
  task = await prepareTaskWorkspace(root, { project: "demo", taskId: task.id });
  const options = await getTaskContinuationOptions(root, "demo", task.id);
  assert.equal(options.agents[0].runtime, "external");
  task = await claimTask(root, { project: "demo", taskId: task.id, agentId: "cc-window", expectedRevision: task.revision });
  assert.match(task.desktopReviewSnapshot, /^[a-f0-9]{64}$/);
  const running = await getTaskContinuationOptions(root, "demo", task.id);
  assert.equal(running.reason, "execution_unknown");
  await writeFile(path.join(task.cwd, "changed.txt"), "Changed after review began");
  await assert.rejects(updateTask(root, { project: "demo", taskId: task.id, expectedRevision: task.revision, status: "completed",
    reviewDecision: "approved", summary: "Not stable" }), /snapshot changed/);
  assert.equal((await getTask(root, "demo", task.id)).status, "in_progress");
});

test("both CLI invocations get the same isolated environment; credentials never enter arguments or receipts", async (t) => {
  const { directory } = await fixture(t);
  const script = path.join(directory, "fake-cli.mjs");
  const observations = path.join(directory, "observations.jsonl");
  const report = { outcome: "done", summary: "Synthetic result", verification: "Fixture only", reviewedSnapshot: "" };
  await writeFile(script, [
    'import { appendFileSync } from "node:fs";',
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.FIXTURE_OBSERVATIONS, JSON.stringify({args, home: process.env.CODEX_HOME, keyMatches: process.env.CODEX_CLI_CHANNEL_KEY === "fixture-private-key", inherited: process.env.OPENAI_API_KEY ?? null}) + "\\n");',
    'if (args[0] === "mcp") { console.log("[]"); process.exit(0); }',
    'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:' + JSON.stringify(JSON.stringify(report)) + '}})));',
  ].join("\n"));
  const shim = path.join(directory, process.platform === "win32" ? "fake-cli.cmd" : "fake-cli");
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(shim, process.platform === "win32"
    ? '@echo off\r\n"' + process.execPath.replaceAll("%", "%%") + '" "%~dp0' + path.basename(script) + '" %*\r\n'
    : "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(script) + ' "$@"\n');
  if (process.platform !== "win32") await chmod(shim, 0o700);
  const env = { ...process.env, CODEX_HOME: path.join(directory, "isolated-home"), CODEX_CLI_CHANNEL_KEY: "fixture-private-key", FIXTURE_OBSERVATIONS: observations };
  delete env.OPENAI_API_KEY;
  const result = await executeWorker({ agent: { agentType: "codex" }, task: { kind: "implementation", cwd: directory },
    prompt: "Local fake CLI only", timeoutMs: 10000,
    preparedChannel: { env, channel: channels[0], executable: shim, sandboxMode: "workspace-write" } });
  assert.equal(result.ok, true);
  const received = (await readFile(observations, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(received.length, 2);
  for (const entry of received) {
    assert.equal(entry.home, env.CODEX_HOME);
    assert.ok(entry.args.includes("features.plugins=false"));
    assert.equal(entry.keyMatches, true);
    assert.equal(entry.inherited, null);
    assert.doesNotMatch(JSON.stringify(entry.args), /fixture-private-key/);
  }
  assert.equal(received[1].args[received[1].args.indexOf("--model") + 1], "saved-a");
  assert.ok(received[1].args.includes("--ephemeral"));
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-key|CODEX_CLI_CHANNEL_KEY/);
});
