import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { schedulePass } from "../src/coordinator.mjs";
import { getPacket } from "../src/store.mjs";
import { addTaskInstruction, createWorkflow, getTask, getTaskHandoff, queueTaskContinuation, readMessages, registerAgent } from "../src/workflow.mjs";

// Serialized into a disposable executable: this is a synthetic CLI, never a provider client.
async function syntheticCodex(fixture) {
  const assert = (await import("node:assert/strict")).default;
  const { appendFile, readFile, writeFile } = await import("node:fs/promises");
  const args = process.argv.slice(2);
  assert.equal(process.env.CODEX_HOME, fixture.cliHome);
  await appendFile(fixture.calls, JSON.stringify({ command: args[0] }) + "\n");
  if (args[0] === "mcp") {
    assert.deepEqual(args, ["mcp", "list", "--json", "-c", "features.plugins=false"]);
    console.log("[]");
    return;
  }
  assert.equal(args[0], "exec");
  assert.equal(args[args.indexOf("features.plugins=false") - 1], "-c");
  const model = args[args.indexOf("--model") + 1];
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const context = JSON.parse(prompt.slice(prompt.indexOf("{")));
  const emit = (event) => console.log(JSON.stringify(event));
  const message = (id, payload) => emit({ type: "item.completed", item: { id, type: "agent_message", text: JSON.stringify(payload) } });
  emit({ type: "thread.started", thread_id: "synthetic-thread", model });
  emit({ type: "item.completed", item: { id: "hidden", type: "reasoning", text: "private-fixture-thinking" } });
  console.error("private-fixture-stderr");
  if (model === fixture.firstModel) {
    await writeFile("partial.txt", fixture.partial);
    message("checkpoint", fixture.checkpoint);
    await writeFile(fixture.emitted, "checkpoint");
    const deadline = Date.now() + 10000;
    while (!(await readFile(fixture.release, "utf8").catch(() => ""))) {
      assert.ok(Date.now() < deadline, "The test must observe the saved checkpoint before releasing the failure");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    emit({ type: "turn.failed", error: { message: "Synthetic fixture: high demand." } });
    process.exitCode = 1;
    return;
  }
  assert.equal(model, fixture.nextModel);
  await writeFile(fixture.nextContext, JSON.stringify(context));
  const partial = await readFile("partial.txt", "utf8");
  await writeFile("result.txt", partial + fixture.followup + "\n");
  emit({ type: "item.completed", item: { id: "read", type: "command_execution", exit_code: 0, aggregated_output: "private-fixture-tool-output" } });
  message("final", { outcome: "done", summary: "Synthetic continuation completed.",
    verification: "Read the preserved file and wrote result.txt in the isolated worktree.", reviewedSnapshot: "" });
  emit({ type: "turn.completed" });
}

test("synthetic Codex CLI checkpoint survives failure, explicit continuation returns its result and packet", async () => {
  const temporaryRoot = path.resolve(os.tmpdir());
  const directory = await mkdtemp(path.join(temporaryRoot, "kelivo-codex-roundtrip-"));
  const root = path.join(directory, "store");
  const source = path.join(directory, "source");
  const project = "synthetic-codex";
  const fixture = {
    cliHome: path.join(directory, "cli-home"),
    calls: path.join(directory, "calls.jsonl"),
    emitted: path.join(directory, "checkpoint-emitted"),
    release: path.join(directory, "release-failure"),
    nextContext: path.join(directory, "next-context.json"),
    firstModel: "gpt-fixture-first", nextModel: "gpt-fixture-next",
    partial: "Preserved synthetic work.\n",
    followup: "Finish from partial.txt and keep the existing content.",
    checkpoint: { type: "bridge_checkpoint", summary: "partial.txt is ready.",
      verification: "Synthetic fixture; completion has not been verified.", nextAction: "Read partial.txt, then finish." },
  };
  const environmentKeys = ["CODEX_BIN", "CODEX_HOME", "KELIVO_BRIDGE_CODEX_SANDBOX"];
  const previous = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
  const controller = new AbortController();
  let running;
  try {
    await mkdir(fixture.cliHome);
    assert.equal(spawnSync("git", ["init", "--quiet", source], { windowsHide: true }).status, 0);
    assert.equal(spawnSync("git", ["-C", source, "-c", "user.name=bridge-test", "-c", "user.email=bridge-test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "synthetic baseline"], { windowsHide: true }).status, 0);
    const script = path.join(directory, "synthetic-cli.mjs");
    await writeFile(script, "await (" + syntheticCodex.toString() + ")(" + JSON.stringify(fixture) + ");\n");
    const command = path.join(directory, process.platform === "win32" ? "synthetic-codex.cmd" : "synthetic-codex");
    const quoteSh = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(command, process.platform === "win32"
      ? '@echo off\r\n"' + process.execPath.replaceAll("%", "%%") + '" "%~dp0' + path.basename(script) + '" %*\r\n'
      : "#!/bin/sh\nexec " + quoteSh(process.execPath) + " " + quoteSh(script) + ' "$@"\n', { mode: 0o700 });
    process.env.CODEX_BIN = command;
    process.env.CODEX_HOME = fixture.cliHome;
    process.env.KELIVO_BRIDGE_CODEX_SANDBOX = "danger-full-access";
    await registerAgent(root, { project, agentId: "desktop", agentType: "codex", runtime: "desktop" });
    await registerAgent(root, { project, agentId: "first", agentType: "codex", runtime: "cli", model: fixture.firstModel });
    await registerAgent(root, { project, agentId: "next", agentType: "codex", runtime: "cli", model: fixture.nextModel });
    const workflow = await createWorkflow(root, { project, title: "Synthetic Codex handoff", goal: "Preserve partial work and return one result.",
      cwd: source, implementationAgentId: "first", reviewAgentId: "desktop", replyToAgentId: "desktop", maxAttempts: 1 });
    const taskId = workflow.implementation.id;
    const initialInstruction = "Keep all work inside the isolated synthetic workspace.";
    await addTaskInstruction(root, { project, taskId, expectedRevision: workflow.implementation.revision,
      requestId: "original-scope", body: initialInstruction });
    const statePath = path.join(root, project, "workflow-state.json");
    // No runWorker injection: schedulePass invokes the real executeWorker adapter and its process leases.
    const run = () => (running = schedulePass({ root, project, execute: true, native: false, timeoutMs: 20000, signal: controller.signal }));
    const startupDeadline = Date.now() + 30000;
    let firstResult;
    run().then(result => { firstResult = result; }, error => { firstResult = error; });
    while (!existsSync(fixture.emitted)) {
      assert.equal(firstResult, undefined, "The worker exited before emitting its checkpoint");
      assert.ok(Date.now() < startupDeadline, "The synthetic worker did not start and emit a checkpoint");
      await delay(50);
    }
    const deadline = Date.now() + 10000;
    let live;
    for (;;) {
      live = await getTask(root, project, taskId);
      if (live.checkpoint) break;
      assert.ok(Date.now() < deadline, "The real worker must persist a checkpoint while the fixture process is still running");
      assert.notEqual(live.status, "blocked", live.summary);
      await delay(20);
    }
    assert.equal(live.status, "in_progress");
    assert.equal(live.checkpoint.agentId, "first");
    assert.equal(live.checkpoint.attempt, 1);
    assert.equal(live.checkpoint.execution.runtime, "cli");
    assert.equal(live.checkpoint.execution.model, fixture.firstModel);
    assert.equal(live.checkpoint.reportedModel, fixture.firstModel);
    assert.equal(live.terminalOutput, null, "Checkpoints must not require public terminal output");
    const liveBytes = await readFile(statePath);
    const liveHandoff = await getTaskHandoff(root, project, taskId);
    assert.equal(liveHandoff.execution.observation.state, "running");
    assert.equal(liveHandoff.checkpoint.summary, fixture.checkpoint.summary);
    assert.deepEqual(await readFile(statePath), liveBytes);
    await writeFile(fixture.release, "fail");
    const first = await running;
    assert.equal(first.action, "blocked");
    assert.equal(first.code, "channel_unavailable");
    const blocked = await getTask(root, project, taskId);
    assert.equal(blocked.run, null);
    assert.deepEqual([blocked.attempts, blocked.maxAttempts], [1, 1]);
    assert.deepEqual(blocked.checkpoint, live.checkpoint);
    const handoff = await getTaskHandoff(root, project, taskId);
    assert.equal(handoff.execution.observation.state, "idle");
    const next = handoff.continuation.agents.find((agent) => agent.agentId === "next");
    assert.ok(next);
    const request = { project, taskId, expectedRevision: blocked.revision, requestId: "continue-synthetic",
      targetAgentId: next.agentId, expectedAgentRevision: next.revision, body: fixture.followup };
    const blockedBytes = await readFile(statePath);
    await assert.rejects(queueTaskContinuation(root, request), { code: "attempt_budget_exhausted" });
    assert.deepEqual(await readFile(statePath), blockedBytes);
    request.allowAdditionalAttempt = true;
    const queued = await queueTaskContinuation(root, request);
    assert.equal(queued.budgetAdded, 1);
    assert.deepEqual([queued.task.attempts, queued.task.maxAttempts], [1, 2]);
    assert.deepEqual(queued.task.checkpoint, blocked.checkpoint);
    assert.deepEqual(queued.task.execution, blocked.execution);
    assert.equal(queued.task.resultHistory[0].superseded, true);
    assert.equal((await run()).action, "completed");
    const completed = await getTask(root, project, taskId);
    assert.equal(completed.run, null);
    assert.deepEqual([completed.attempts, completed.maxAttempts], [2, 2]);
    assert.equal(completed.cwd, blocked.cwd);
    assert.equal(completed.execution.agentId, "next");
    assert.equal(completed.execution.model, fixture.nextModel);
    assert.equal(completed.progress.reportedModel, fixture.nextModel);
    assert.deepEqual(completed.checkpoint, blocked.checkpoint);
    assert.deepEqual(completed.resultHistory.map((result) => [result.attempt, result.execution.agentId, result.superseded]),
      [[1, "first", true], [2, "next", false]]);
    const context = JSON.parse(await readFile(fixture.nextContext, "utf8"));
    assert.deepEqual(context.checkpoint, blocked.checkpoint);
    assert.deepEqual(context.instructions, [{ body: initialInstruction, receivedAttempt: 1 }, { body: fixture.followup, receivedAttempt: 2 }]);
    assert.equal(context.previousResult.execution.agentId, "first");
    assert.equal(await readFile(path.join(completed.cwd, "result.txt"), "utf8"), fixture.partial + fixture.followup + "\n");
    const completedBytes = await readFile(statePath);
    const finalHandoff = await getTaskHandoff(root, project, taskId);
    const packet = await getPacket(root, project, completed.lastPacketId);
    const messages = await readMessages(root, { project, toAgentId: "desktop", taskId });
    const returned = messages.filter((message) => message.taskStatus === "completed");
    assert.equal(finalHandoff.latestResult.summary, "Synthetic continuation completed.");
    assert.equal(finalHandoff.latestResult.execution.agentId, "next");
    assert.equal(finalHandoff.checkpoint.execution.agentId, "first");
    assert.equal(finalHandoff.packetRefs.lastPacketId, packet.id);
    assert.equal(packet.kind, "implementation_result");
    assert.equal(packet.metadata.execution.agentId, "next");
    assert.equal(packet.metadata.reportedModel, fixture.nextModel);
    assert.equal(returned.length, 1);
    assert.equal(returned[0].packetId, packet.id);
    assert.match(returned[0].body, /Synthetic continuation completed/);
    const review = await getTask(root, project, workflow.review.id);
    assert.deepEqual([review.status, review.attempts], ["pending", 0]);
    assert.equal((await queueTaskContinuation(root, request)).duplicate, true);
    assert.deepEqual(await readFile(statePath), completedBytes, "Readback and replay must neither mutate state nor spend another attempt");
    assert.doesNotMatch(completedBytes.toString("utf8"), /private-fixture/);
    const calls = (await readFile(fixture.calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line).command);
    assert.deepEqual(calls, ["mcp", "exec", "mcp", "exec"], "Exactly two explicit synthetic worker attempts, each with its local preflight");
    assert.equal(spawnSync("git", ["-C", source, "status", "--porcelain"], { encoding: "utf8", windowsHide: true }).stdout, "");
  } finally {
    controller.abort();
    await running?.catch(() => {});
    for (const key of environmentKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    assert.equal(path.dirname(path.resolve(directory)), temporaryRoot);
    await rm(directory, { recursive: true, force: true });
  }
});
