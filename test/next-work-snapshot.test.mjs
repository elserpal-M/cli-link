import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { acknowledgeMessage, createTask, getNextWork, readWorkflowSnapshot, registerAgent, sendMessage, setAgentStatus } from "../src/workflow.mjs";

test("next work uses one committed view and reloads on the following request", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-next-work-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "snapshot";
  await registerAgent(root, { project, agentId: "worker", agentType: "codex", runtime: "external" });
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop", status: "unavailable" });
  const task = await createTask(root, { project, taskId: "first", kind: "research", title: "First", goal: "Fixture", targetAgentId: "worker" });
  const message = await sendMessage(root, { project, fromAgentId: "controller", toAgentId: "worker", kind: "question", body: "One committed question" });
  let reads = 0;
  const view = await getNextWork(root, { project, agentId: "worker" }, {
    readWorkflowSnapshot: async (...args) => {
      reads++;
      const state = await readWorkflowSnapshot(...args);
      await acknowledgeMessage(root, { project, agentId: "worker", messageId: message.id });
      await setAgentStatus(root, { project, agentId: "worker", status: "unavailable" });
      await createTask(root, { project, taskId: "later", kind: "research", title: "Later", goal: "Next revision", targetAgentId: "worker" });
      return state;
    },
  });
  assert.equal(reads, 1);
  assert.deepEqual(view.tasks.map(row => row.id), [task.id]);
  assert.ok(view.messages.some(row => row.id === message.id));
  assert.ok(view.messages.every(row => row.taskId === task.id || row.id === message.id));
  for (const role of ["implementer", "reviewer", "coordinator"]) assert.equal(view.recommendations[role].selected?.agentId, "worker");
  const fresh = await getNextWork(root, { project, agentId: "worker" });
  assert.deepEqual(new Set(fresh.tasks.map(row => row.id)), new Set([task.id, "later"]));
  assert.equal(fresh.messages.some(row => row.id === message.id), false);
  for (const role of ["implementer", "reviewer", "coordinator"]) assert.equal(fresh.recommendations[role].selected, null);
});

test("next-work return values do not mutate a supplied snapshot and preserve mailbox scope", async () => {
  const timestamp = new Date().toISOString();
  const state = { schemaVersion: 2, revision: 5, agents: [], tasks: [
    { id: "own", project: "p", status: "pending", targetAgentId: "worker", priority: 3, createdAt: timestamp, instructions: [] },
    { id: "other", project: "p", status: "pending", targetAgentId: "someone-else", priority: 3, createdAt: timestamp },
  ], messages: [
    { id: "own-message", toAgentId: "worker", status: "unread", createdAt: timestamp, body: "Own", targetSessionId: "session-one" },
    { id: "other-session", toAgentId: "worker", status: "unread", createdAt: timestamp, body: "Other session", targetSessionId: "session-two" },
    { id: "other-agent", toAgentId: "someone-else", status: "unread", createdAt: timestamp, body: "Other agent" },
  ] };
  const original = structuredClone(state);
  const result = await getNextWork("unused", { project: "p", agentId: "worker", targetSessionId: "session-one" }, { readWorkflowSnapshot: async () => state });
  assert.deepEqual(result.tasks.map(row => row.id), ["own"]);
  assert.deepEqual(result.messages.map(row => row.id), ["own-message"]);
  result.tasks[0].instructions.push({ requestId: "caller-change" }); result.messages[0].body = "caller-change";
  assert.deepEqual(state, original);
});
