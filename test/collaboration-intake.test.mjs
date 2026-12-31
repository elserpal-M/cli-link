import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addTaskInstruction, claimTask, createTask, getNextWork, getTask, listTaskPage, receiveExternalTaskResult,
  registerAgent, sendMessage, updateTask } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-external-intake-")), project = "intake";
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  await registerAgent(root, { project, agentId: "controller", runtime: "desktop", agentType: "codex" });
  await registerAgent(root, { project, agentId: "designer", runtime: "external", agentType: "claude" });
  const task = await createTask(root, { project, taskId: "design", title: "External design", goal: "Private full task", cwd: root,
    targetAgentId: "designer", replyToAgentId: "controller", checks: [{ command: "never-run-me", args: [] }] });
  const input = { project, taskId: task.id, expectedRevision: task.revision, requestId: "external-once", controllerAgentId: "controller",
    agentType: "claude", sessionId: randomUUID(), evidencePath: path.join(root, "manifest.json"), evidenceSha256: "f".repeat(64),
    summary: "Offline artifacts received", verification: "Manifest compared; runtime and user acceptance not performed." };
  return { root, project, task, input, receive: (patch = {}, env = {}) => receiveExternalTaskResult(root, { ...input, ...patch }, { env }) };
}

test("external intake removes pending work without a native claim, checks, history copy or fabricated completion", async t => {
  const f = await fixture(t);
  const result = await f.receive();
  assert.equal(result.task.status, "awaiting_review");
  assert.equal(result.task.attempts, 0); assert.equal(result.task.maxAttempts, f.task.maxAttempts);
  assert.equal(result.task.execution, null); assert.equal(result.task.run, null); assert.equal(result.task.assignedAgentId, null);
  assert.deepEqual(result.task.checks, f.task.checks); assert.equal(result.task.externalResult.nativeManaged, false);
  assert.equal(result.task.lastPacketId, null);
  const work = await getNextWork(f.root, { project: f.project, agentId: "designer" });
  assert.equal(work.tasks.some(task => task.id === f.task.id), false);
  const file = path.join(f.root, f.project, "workflow-state.json"), bytes = await readFile(file);
  assert.equal((await f.receive()).duplicate, true);
  assert.deepEqual(await readFile(file), bytes, "same request does not commit another revision");
  await assert.rejects(f.receive({ verification: "Different evidence" }), /request conflict/);
  const completed = await updateTask(f.root, { project: f.project, taskId: f.task.id, expectedRevision: result.task.revision,
    status: "completed", sender: "codex", verification: "Controller inspected the externally produced files; native execution remains unclaimed." });
  assert.equal(completed.task.attempts, 0); assert.equal(completed.task.execution, null);
  assert.equal(completed.packet.metadata.execution, null);
  assert.equal(completed.packet.metadata.externalResult.sessionId, f.input.sessionId);
});

test("intake rejects another coordinator, a native lease, changed revisions, queued work and a claimed execution", async t => {
  const f = await fixture(t);
  await assert.rejects(f.receive({ controllerAgentId: "designer" }), /reply coordinator/);
  await assert.rejects(f.receive({}, { KELIVO_BRIDGE_RUN_ID: randomUUID() }), /task controller/);
  await assert.rejects(f.receive({}, { KELIVO_BRIDGE_AGENT_ID: "designer" }), /coordinator identity/);
  await assert.rejects(f.receive({}, { KELIVO_BRIDGE_PROJECT: "other-project" }), /coordinator identity/);
  await assert.rejects(f.receive({ expectedRevision: 99 }), /revision conflict/);
  const instructed = await addTaskInstruction(f.root, { project: f.project, taskId: f.task.id, expectedRevision: f.task.revision,
    requestId: "one-more", body: "Unincorporated requirement", preserveAttemptBudget: true });
  const current = await getTask(f.root, f.project, f.task.id);
  assert.ok(instructed);
  await assert.rejects(f.receive({ expectedRevision: current.revision }), /Review every queued instruction/);
  const received = await f.receive({ expectedRevision: current.revision, reviewedInstructionIds: ["one-more"] });
  assert.deepEqual(received.task.instructions, current.instructions, "external review never fabricates the executor's receive receipt");
  const finished = await updateTask(f.root, { project: f.project, taskId: f.task.id, expectedRevision: received.task.revision,
    status: "completed", verification: "External evidence and every instruction reviewed by controller" });
  assert.equal(finished.task.status, "completed"); assert.equal(finished.task.attempts, 0);
  const clean = await createTask(f.root, { project: f.project, taskId: "claimed", title: "Claimed work", goal: "Keep native attempt",
    targetAgentId: "designer", replyToAgentId: "controller" });
  const claimed = await claimTask(f.root, { project: f.project, taskId: clean.id, expectedRevision: clean.revision, agentId: "designer" });
  await assert.rejects(f.receive({ taskId: clean.id, expectedRevision: claimed.revision }), /unclaimed work/);
  assert.deepEqual(await getTask(f.root, f.project, clean.id), claimed);
});

test("paged task discovery omits full text and keeps cursor scope and concurrent changes explicit", async t => {
  const f = await fixture(t);
  for (let index = 0; index < 5; index++) await createTask(f.root, { project: f.project, taskId: "page-" + index,
    title: "Page " + index, goal: "Never print the private goal", replyToAgentId: "controller" });
  const first = await listTaskPage(f.root, f.project, { limit: 2, replyToAgentId: "controller" });
  assert.equal(first.tasks.length, 2); assert.equal(first.total, 6); assert.equal(first.hasMore, true);
  assert.doesNotMatch(JSON.stringify(first), /private goal|Private full task|never-run-me/);
  await sendMessage(f.root, { project: f.project, fromAgentId: "designer", toAgentId: "controller", kind: "status", body: "Private message body" });
  const second = await listTaskPage(f.root, f.project, { limit: 2, replyToAgentId: "controller", cursor: first.nextCursor });
  assert.equal(new Set([...first.tasks, ...second.tasks].map(task => task.id)).size, 4);
  await assert.rejects(listTaskPage(f.root, f.project, { cursor: first.nextCursor, status: "pending" }), /page changed/);
  const exact = await listTaskPage(f.root, f.project, { taskIds: ["page-4"] });
  assert.equal(exact.total, 1); assert.equal(exact.tasks[0].id, "page-4");
  const task = await getTask(f.root, f.project, "page-4");
  await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, summary: "Changed since first page" });
  await assert.rejects(listTaskPage(f.root, f.project, { limit: 2, replyToAgentId: "controller", cursor: first.nextCursor }), /page changed/);
  const received = await f.receive();
  const final = await listTaskPage(f.root, f.project, { taskIds: [received.task.id] });
  assert.equal(final.tasks[0].externalResult.nativeManaged, false);
});

test("an external receipt cannot consume an instruction added after its reviewed snapshot", async t => {
  const f = await fixture(t);
  const received = await f.receive();
  await addTaskInstruction(f.root, { project: f.project, taskId: f.task.id, expectedRevision: received.task.revision,
    requestId: "after-intake", body: "New work after the external review", preserveAttemptBudget: true });
  const current = await getTask(f.root, f.project, f.task.id);
  assert.equal(current.status, "pending", "the existing instruction path reopens newly requested work");
  await assert.rejects(updateTask(f.root, { project: f.project, taskId: f.task.id, expectedRevision: current.revision,
    status: "completed", summary: "Only the earlier artifacts were reviewed" }), /Invalid task transition/);
  assert.equal(current.instructions.find(row => row.requestId === "after-intake").status, "queued");
  assert.equal(current.attempts, 0);
});
