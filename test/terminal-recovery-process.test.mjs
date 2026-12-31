import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { installTerminalHooks } from "../src/terminal-activity.mjs";
import { claimTask, createTask, getTask, registerAgent, updateTask } from "../src/workflow.mjs";

// Exercise the installed hook in a separate process, its real saved-interval timer,
// and durable workflow transitions. The input event and terminal identity are
// synthetic: this is not a Claude CLI or visible-terminal acceptance test.
test("installed recovery hooks respect task outcomes across the real wait", { concurrency: 4, timeout: 65000 }, async t => {
  await Promise.all(["unchanged", "cancelled", "completed", "billing_error"].map(scenario => t.test(scenario, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-recovery-process-"));
    let child;
    let closed;
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await closed?.catch(() => {});
      assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
      await rm(directory, { recursive: true, force: true });
    });
    const root = path.join(directory, "store"), project = "recovery-process";
    const record = { schemaVersion: 1, root, project, id: randomUUID(), runId: randomUUID(),
      agentId: "terminal-claude-fixture", agentType: "claude", nativeSessionId: randomUUID(),
      candidateSessionId: null, homeDirectory: path.join(directory, "synthetic-home"),
      cwd: path.join(directory, "workspace"), status: "running", recover: true,
      ...(scenario === "cancelled" || scenario === "completed" ? { recoverySettings: { intervalSeconds: 5 } } : {}) };
    const expectedWaitMs = (record.recoverySettings?.intervalSeconds ?? 1) * 1000;
    const recordPath = path.join(root, ".runtime", "terminals", project, record.id + ".json");
    await mkdir(path.dirname(recordPath), { recursive: true });
    await mkdir(record.cwd);
    await writeFile(recordPath, JSON.stringify(record));
    await registerAgent(root, { project, agentId: record.agentId, agentType: "claude", runtime: "external" });
    const created = await createTask(root, { project, taskId: "synthetic-task", kind: "implementation",
      title: "Synthetic recovery boundary", goal: "No native CLI or model execution", targetAgentId: record.agentId, maxAttempts: 1 });
    const claimed = await claimTask(root, { project, taskId: created.id, agentId: record.agentId, expectedRevision: created.revision });
    await installTerminalHooks(record);
    const settings = JSON.parse(await readFile(path.join(record.homeDirectory, "settings.json"), "utf8"));
    const hook = settings.hooks.StopFailure.at(-1).hooks[0];
    assert.equal(hook.asyncRewake, true);
    assert.equal(hook.timeout, 3605, "a rule can extend the pending wait to one hour without killing its owned hook");
    const startedAt = Date.now();
    child = spawn(hook.command, hook.args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, elapsedMs: Date.now() - startedAt }));
    });
    // Consume possible early spawn failures while the activity observation runs.
    closed.catch(() => {});
    child.stdin.end(JSON.stringify({ hook_event_name: "StopFailure", session_id: record.nativeSessionId,
      cwd: record.cwd, error: scenario === "billing_error" ? "billing_error" : "overloaded",
      error_details: "PRIVATE_SYNTHETIC_FAILURE", last_assistant_message: "PRIVATE_SYNTHETIC_MESSAGE" }));
    const activityPath = path.join(record.homeDirectory, "bridge-activity.json");
    let planned;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      planned = await readFile(activityPath, "utf8").then(JSON.parse).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (planned) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(planned, "the installed hook records its accepted failure");
    let changedAt = null;
    if (scenario !== "billing_error") {
      assert.equal(planned.recovery.state, "waiting");
      assert.equal(planned.recovery.waitMs, expectedWaitMs);
      assert.deepEqual(planned.recovery.claim, { id: claimed.id, attempts: 1 });
      assert.equal(planned.recovery.claimedAt, undefined);
      assert.equal(child.exitCode, null, "the hook must still be waiting before the task changes");
      if (scenario !== "unchanged") {
        const changed = await updateTask(root, { project, taskId: claimed.id, expectedRevision: claimed.revision,
          status: scenario, summary: "Synthetic controller transition during recovery wait", sender: "system" });
        assert.equal(changed.task.status, scenario);
        changedAt = Date.now();
      }
    } else {
      assert.deepEqual(planned.failure, { error: "billing_error", recovery: "blocked" });
      assert.deepEqual(planned.recovery, { state: "idle", attempts: 0 });
    }
    const execution = await closed;
    const after = JSON.parse(await readFile(activityPath, "utf8"));
    const current = await getTask(root, project, claimed.id);
    assert.equal(execution.signal, null);
    assert.equal(stdout, "{}");
    assert.doesNotMatch(JSON.stringify(after) + stdout + stderr, /PRIVATE_SYNTHETIC/);
    assert.equal(current.attempts, 1, "a hook never reclaims the task");
    assert.equal(current.revision, claimed.revision + (changedAt ? 1 : 0));
    assert.equal(current.status, changedAt ? scenario : "in_progress");
    if (scenario === "unchanged") {
      assert.equal(execution.code, 2, "the live claim is the positive control for the wake contract");
      assert.equal(stderr, "继续");
      assert.ok(Date.parse(after.recovery.claimedAt) >= Date.parse(planned.updatedAt) + expectedWaitMs - 100);
    } else {
      assert.equal(execution.code, 0, "blocked or finished work must not request a wake");
      assert.equal(stderr, "");
      assert.equal(after.recovery.claimedAt, undefined);
    }
    if (scenario !== "billing_error") assert.ok(execution.elapsedMs >= expectedWaitMs - 100, "the actual production wait must finish");
    else assert.ok(execution.elapsedMs < 20000, "billing must exit without the recovery wait");
    t.diagnostic(JSON.stringify({ scenario, hookExitCode: execution.code, elapsedMs: execution.elapsedMs,
      transitionBeforeExitMs: changedAt ? Date.now() - changedAt : null, recoveryConsumed: after.recovery.claimedAt !== undefined,
      taskStatus: current.status, attempts: current.attempts, modelCalls: 0, nativeCli: false }));
  })));
});
