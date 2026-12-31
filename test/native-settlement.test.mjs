import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { elapsedLimit } from "../src/handoff.mjs";
import { claimTask, createTask, getTask, getTaskHandoff, listTasks, prepareTaskWorkspace, readMessages, recordSettlementCheck, registerAgent, updateTask, withProjectLock } from "../src/workflow.mjs";
import { openClaudeTask } from "../scripts/open-claude-task.mjs";
import { settleNativeTask } from "../scripts/settle-native-task.mjs";

const project = "native-settle";
const terminalRun = { agentId: "executor", agentType: "claude", terminalId: "11111111-1111-4111-8111-111111111111",
  runId: "22222222-2222-4222-8222-222222222222", runnerPid: 2147480001, workerPid: 2147480002 };

async function fixture(t, taskInput = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-native-settle-"));
  const source = await mkdtemp(path.join(os.tmpdir(), "bridge-native-source-"));
  t.after(() => Promise.all([root, source].map(dir => rm(dir, { recursive: true, force: true }))));
  const git = (...args) => assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid", ...args], { encoding: "utf8" }).status, 0);
  git("init", "--quiet"); git("commit", "--allow-empty", "-m", "baseline", "--quiet");
  await registerAgent(root, { project, agentId: "executor", agentType: "claude", runtime: "external" });
  await registerAgent(root, { project, agentId: "controller", agentType: "claude", runtime: "external" });
  let task = await createTask(root, { project, title: "native work", goal: "synthetic", cwd: source, targetAgentId: "executor",
    replyToAgentId: "controller", maxAttempts: 1, checks: [{ command: "node", args: ["--version"] }], ...taskInput });
  task = await prepareTaskWorkspace(root, { project, taskId: task.id });
  task = await claimTask(root, { project, taskId: task.id, agentId: "executor", expectedRevision: task.revision }, { terminalRun });
  const report = (input = {}) => updateTask(root, { project, taskId: task.id, agentId: "executor", expectedRevision: task.revision,
    status: "completed", summary: "Executor finished", verification: "Executor ran unit tests", ...input }, { terminalRun });
  return { root, task, report };
}

const passing = async () => [{ command: "node", args: ["--version"], exitCode: 0, code: "ok" }];

test("a native completion with checks waits for controller settlement, then completes with checks recorded", async t => {
  const f = await fixture(t);
  const { task: reported, packet } = await f.report();
  assert.equal(reported.status, "awaiting_review");
  assert.equal(packet, null, "no completion packet before checks");
  assert.equal(reported.settlement.state, "checks_pending");
  assert.match(reported.workspaceSnapshot, /^[a-f0-9]{64}$/);
  const notices = await readMessages(f.root, { project, toAgentId: "controller", taskId: f.task.id });
  assert.ok(notices.some(message => message.taskStatus === "awaiting_review"), "the controller is notified");
  assert.match((await getTaskHandoff(f.root, project, f.task.id)).nextStep, /settle-native-task/);

  let ran = 0;
  const settled = await settleNativeTask(f.root, { project, taskId: f.task.id, expectedRevision: reported.revision }, { runChecks: async () => { ran++; return passing(); } });
  assert.equal(ran, 1);
  assert.equal(settled.status, "completed");
  const final = await getTask(f.root, project, f.task.id);
  assert.equal(final.settlement.state, "passed");
  assert.match(final.verification, /Executor ran unit tests[\s\S]*Controller checks: .*"exitCode":0/);
  assert.ok(final.lastPacketId, "completion publishes the result packet");
  await assert.rejects(settleNativeTask(f.root, { project, taskId: f.task.id }), /completed; only a native result/);
});

test("a legacy retry cannot prepend its previous verification to new controller checks", async t => {
  const f = await fixture(t);
  const { task } = await f.report();
  await withProjectLock(f.root, project, state => {
    const history = state.tasks[0].resultHistory;
    history.unshift({ ...history[0], summary: "Earlier result", status: "blocked", superseded: true });
  });
  const before = await getTaskHandoff(f.root, project, task.id);
  assert.deepEqual(before.latestResult.unconfirmed, ["verification"]);
  assert.equal(before.latestResult.summary, "Executor finished");
  assert.equal(before.latestResult.verification, "");
  await settleNativeTask(f.root, { project, taskId: task.id }, { runChecks: passing });
  const done = await getTask(f.root, project, task.id);
  assert.equal(done.status, "completed");
  assert.match(done.verification, /^Controller checks:/);
  assert.equal(done.resultHistory[0].verification, task.verification);
  assert.equal(done.resultHistory[1].verification, done.verification);
});

test("failed checks and later worktree edits block the task without touching the executor", async t => {
  const failed = await fixture(t);
  await failed.report();
  const result = await settleNativeTask(failed.root, { project, taskId: failed.task.id },
    { runChecks: async () => [{ command: "npm", args: ["test"], exitCode: 1, code: "ok" }] });
  assert.deepEqual([result.status, result.code], ["blocked", "checks_failed"]);
  const blocked = await getTask(failed.root, project, failed.task.id);
  assert.equal(blocked.settlement.state, "failed");
  assert.match(blocked.nextAction, /Fix the failing configured checks/);
  assert.equal(blocked.lastPacketId, null);

  const edited = await fixture(t);
  await edited.report();
  const worktree = (await getTask(edited.root, project, edited.task.id)).cwd;
  await writeFile(path.join(worktree, "late-edit.txt"), "changed after the report");
  let ran = false;
  const late = await settleNativeTask(edited.root, { project, taskId: edited.task.id }, { runChecks: async () => { ran = true; return passing(); } });
  assert.deepEqual([late.status, late.code, ran], ["blocked", "workspace_changed_after_report", false]);
});

test("checks that modify the worktree do not count as a pass", async t => {
  const f = await fixture(t);
  await f.report();
  const worktree = (await getTask(f.root, project, f.task.id)).cwd;
  const result = await settleNativeTask(f.root, { project, taskId: f.task.id },
    { runChecks: async () => { await writeFile(path.join(worktree, "generated.txt"), "x"); return passing(); } });
  assert.deepEqual([result.status, result.code], ["blocked", "checks_changed_workspace"]);
});

test("native completion without checks is unchanged, and executors cannot pick the settlement state themselves", async t => {
  const plain = await fixture(t, { checks: [] });
  const { task } = await plain.report();
  assert.equal(task.status, "completed");
  assert.equal(task.settlement, undefined);
  assert.match(task.workspaceSnapshot, /^[a-f0-9]{64}$/, "the reported code state is still recorded");

  const f = await fixture(t);
  await assert.rejects(f.report({ status: "awaiting_review" }), error => error.code === "terminal_task_scope"
    && /status="completed"/.test(error.message) && /preserving this claim and attempt/.test(error.message));
  await assert.rejects(settleNativeTask(f.root, { project, taskId: f.task.id }), /in_progress; only a native result/);
  const { task: corrected } = await f.report();
  assert.equal(corrected.attempts, 1, "correcting the report does not reclaim the task");
  assert.equal(corrected.status, "awaiting_review");
  assert.equal(corrected.settlement.state, "checks_pending");
});

test("the elapsed limit is reported for running native work but never stops it", async t => {
  const f = await fixture(t, { timeoutMs: 60000 });
  await assert.rejects(createTask(f.root, { project, title: "x", goal: "x", timeoutMs: 1000 }), /timeoutMs/);
  const startedAt = Date.parse(f.task.execution.startedAt);
  assert.deepEqual(elapsedLimit(f.task, startedAt + 1000), { timeoutMs: 60000, deadlineAt: new Date(startedAt + 60000).toISOString(), overdue: false });
  assert.equal(elapsedLimit(f.task, startedAt + 60001).overdue, true);
  assert.equal(elapsedLimit({ ...f.task, status: "completed" }), null);
  const handoff = await getTaskHandoff(f.root, project, f.task.id);
  assert.equal(handoff.task.elapsedLimit.timeoutMs, 60000);
  assert.equal((await getTask(f.root, project, f.task.id)).status, "in_progress");
});

test("open-claude-task rejects malformed checks and still refuses cross-review", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-native-open-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = { project, taskId: "native-open", title: "open", goal: "synthetic", cwd: root, kind: "coordination",
    replyToAgentId: "controller", channelId: "c", model: "m", effort: "xhigh", permissionMode: "default" };
  await assert.rejects(openClaudeTask(root, { ...base, checks: [{ command: "rm -rf /" }] }), /Checks must be/);
  await assert.rejects(openClaudeTask(root, { ...base, checks: "npm test" }), /Checks must be/);
  await assert.rejects(openClaudeTask(root, { ...base, requireCrossReview: true }), /review workflow/);
  // Unusable window settings fail before a task exists that no window could claim.
  const deps = { listChannels: async () => [{ id: "c", name: "C", agentType: "claude", host: "c.invalid", model: "m", protocol: "messages" }] };
  await assert.rejects(openClaudeTask(root, { ...base, effort: "extreme" }, deps), { code: "invalid_request" });
  await assert.rejects(openClaudeTask(root, { ...base, autoCompactTokens: 99999 }, deps), { code: "invalid_request" });
  await assert.rejects(openClaudeTask(root, base, { listChannels: async () => [] }), { code: "channel_unavailable" });
  assert.deepEqual(await listTasks(root, project), []);
});

test("settlement finalizes the same execution's result history entry", async t => {
  const passed = await fixture(t);
  await passed.report();
  await settleNativeTask(passed.root, { project, taskId: passed.task.id }, { runChecks: passing });
  const done = await getTask(passed.root, project, passed.task.id);
  assert.equal(done.resultHistory.length, 1);
  assert.equal(done.resultHistory[0].status, "completed");
  assert.equal(done.resultHistory[0].packetId, done.lastPacketId);
  assert.match(done.resultHistory[0].verification, /Controller checks/);

  const failed = await fixture(t);
  await failed.report();
  await settleNativeTask(failed.root, { project, taskId: failed.task.id }, { runChecks: async () => [{ command: "npm", exitCode: 1, code: "ok" }] });
  const blocked = await getTask(failed.root, project, failed.task.id);
  assert.equal(blocked.resultHistory.at(-1).status, "blocked");
  assert.match(blocked.resultHistory.at(-1).verification, /Settlement: checks_failed/);
  assert.match((await getTaskHandoff(failed.root, project, failed.task.id)).latestResult.verification, /checks_failed/);
});

test("a git-backed report without its code snapshot cannot pass settlement", async t => {
  const f = await fixture(t);
  // Hide the worktree's git link so the snapshot taken with the report fails.
  const gitLink = path.join(f.task.cwd, ".git");
  await rename(gitLink, gitLink + ".hidden");
  const { task } = await f.report();
  await rename(gitLink + ".hidden", gitLink);
  assert.equal(task.workspaceSnapshot, null);
  let ran = false;
  const result = await settleNativeTask(f.root, { project, taskId: task.id }, { runChecks: async () => { ran = true; return passing(); } });
  assert.deepEqual([result.status, result.code, ran], ["blocked", "report_snapshot_missing", false]);
});

test("a check process with unconfirmed exit keeps the task protected from continuation", async t => {
  const f = await fixture(t);
  await f.report();
  const result = await settleNativeTask(f.root, { project, taskId: f.task.id }, { runChecks: async (task, signal, { onSpawn }) => {
    await onSpawn(process.pid); // stands in for a check that may still be running
    return [{ command: "npm", exitCode: null, code: "termination_unconfirmed" }];
  } });
  assert.deepEqual([result.status, result.code], ["blocked", "checks_termination_unconfirmed"]);
  const blocked = await getTask(f.root, project, f.task.id);
  assert.equal(blocked.run.workerPid, process.pid);
  assert.equal((await getTaskHandoff(f.root, project, f.task.id)).continuation.reason, "execution_running");

  const exited = await fixture(t);
  await exited.report();
  await settleNativeTask(exited.root, { project, taskId: exited.task.id }, { runChecks: async (task, signal, { onSpawn }) => {
    await onSpawn(2147480003);
    return [{ command: "npm", exitCode: 1, code: "ok" }];
  } });
  assert.equal((await getTask(exited.root, project, exited.task.id)).run, null, "an exited check releases its lease");
});

test("a replacement controller cannot repeat checks while the previous check process survives", async t => {
  const f = await fixture(t);
  const { task: reported } = await f.report();
  // The controller has exited (no settlement lock), but its persisted child is alive.
  const orphaned = await recordSettlementCheck(f.root, { project, taskId: f.task.id,
    expectedRevision: reported.revision, runnerPid: 2147480003, workerPid: process.pid });
  let ran = false;
  await assert.rejects(settleNativeTask(f.root, { project, taskId: f.task.id }, {
    runChecks: async () => { ran = true; return passing(); },
  }), /previous check process is still running/);
  assert.equal(ran, false, "a surviving check must not run concurrently with replacement checks");
  const retained = await getTask(f.root, project, f.task.id);
  assert.equal(retained.status, "awaiting_review");
  assert.equal(retained.revision, reported.revision);
  assert.equal(retained.lastPacketId, null);
  assert.deepEqual(retained.run, orphaned.run, "the old check lease stays available to the next controller");

  // Once the old child has exited, a replacement controller may settle normally.
  await recordSettlementCheck(f.root, { project, taskId: f.task.id,
    expectedRevision: reported.revision, runnerPid: 2147480003, workerPid: 2147480004 });
  const settled = await settleNativeTask(f.root, { project, taskId: f.task.id }, {
    runChecks: async () => { ran = true; return passing(); },
  });
  assert.equal(ran, true);
  assert.equal(settled.status, "completed");
  assert.equal((await getTask(f.root, project, f.task.id)).run, null);
});

test("reply transfer retains a live settlement check after its controller exits", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project, agentId: "next-controller", agentType: "claude", runtime: "external" });
  const { task: reported } = await f.report();
  const controller = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const check = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const controllerExit = once(controller, "exit"), checkExit = once(check, "exit");
  t.after(async () => {
    controller.stdin.end(); check.stdin.end();
    await Promise.all([controllerExit, checkExit]);
  });
  await Promise.all([once(controller, "spawn"), once(check, "spawn")]);
  const recorded = await recordSettlementCheck(f.root, { project, taskId: f.task.id,
    expectedRevision: reported.revision, runnerPid: controller.pid, workerPid: check.pid });
  const { task: transferred } = await updateTask(f.root, { project, taskId: f.task.id,
    expectedRevision: recorded.revision, replyToAgentId: "next-controller" });
  assert.equal(transferred.replyToAgentId, "next-controller");
  assert.equal(transferred.revision, recorded.revision + 1);
  assert.equal(transferred.status, "awaiting_review");
  assert.deepEqual(transferred.run, recorded.run, "routing preserves the pending check's process lease");
  assert.deepEqual(transferred.execution, recorded.execution);
  assert.deepEqual(transferred.settlement, recorded.settlement);
  assert.equal(transferred.attempts, recorded.attempts);
  assert.equal(transferred.workspaceSnapshot, recorded.workspaceSnapshot);
  assert.equal(transferred.routingRevisions, recorded.routingRevisions, "only in-progress executor reports need routing revision allowances");
  // A transfer that also leaves a note is not routing-only; the check lease still stays.
  const { task: noted } = await updateTask(f.root, { project, taskId: f.task.id, expectedRevision: transferred.revision,
    replyToAgentId: "next-controller", sender: "claude", nextAction: "Waiting for the running check." });
  assert.deepEqual(noted.run, recorded.run, "a note while checks are pending keeps the check lease");
  assert.deepEqual(noted.settlement, recorded.settlement);

  // The controller exits after handoff; its independently running check survives.
  controller.stdin.end(); await controllerExit;
  let runs = 0;
  const runChecks = async () => { runs++; return passing(); };
  await assert.rejects(settleNativeTask(f.root, { project, taskId: f.task.id,
    expectedRevision: noted.revision }, { runChecks }), /previous check process is still running/);
  assert.equal(runs, 0);
  assert.deepEqual((await getTask(f.root, project, f.task.id)).run, recorded.run);

  check.stdin.end(); await checkExit;
  const settled = await settleNativeTask(f.root, { project, taskId: f.task.id,
    expectedRevision: noted.revision }, { runChecks });
  assert.equal(runs, 1);
  assert.equal(settled.status, "completed");
  const completed = await getTask(f.root, project, f.task.id);
  assert.equal(completed.run, null);
  assert.equal(completed.replyToAgentId, "next-controller");
  assert.ok(completed.lastPacketId);
});
