import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { selectInboxEvents } from "../src/channel-inbox.mjs";
import { registerAgent, createTask, claimTask, updateTask, readMessages, sendMessage, selectWorkflowMessages, staleReplyNotice } from "../src/workflow.mjs";

test("a claimed task no longer wakes its executor with the old ready notice; history and new questions survive", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-ready-"));
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); return rm(root, { recursive: true, force: true }); });
  const project = "ready-test", agentId = "worker"; await mkdir(path.join(root, "work"));
  await registerAgent(root, { project, agentId, agentType: "antigravity", runtime: "external" });
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  let task = await createTask(root, { project, taskId: "ready-task", title: "Synthetic task", goal: "Fixture only", cwd: path.join(root, "work"), targetAgentId: agentId, replyToAgentId: "controller" });
  const scope = { project, toAgentId: agentId, includeBroadcast: false };
  const original = (await readMessages(root, scope))[0];
  assert.equal(original.event, "task_ready");
  assert.equal((await readMessages(root, { ...scope, excludeStaleReplyNotices: true })).length, 1);
  task = await claimTask(root, { project, taskId: task.id, agentId, expectedRevision: task.revision });
  assert.deepEqual(await readMessages(root, { ...scope, excludeStaleReplyNotices: true }), []);
  const question = await sendMessage(root, { project, toAgentId: agentId, fromAgentId: "controller", taskId: task.id, kind: "question", body: "Check the revised requirement" });
  assert.deepEqual((await readMessages(root, { ...scope, excludeStaleReplyNotices: true })).map(m => m.id), [question.id]);
  await updateTask(root, { project, taskId: task.id, agentId, expectedRevision: task.revision, status: "completed", summary: "Done", verification: "Fixture" });
  assert.deepEqual((await readMessages(root, { ...scope, excludeStaleReplyNotices: true })).map(m => m.id), [question.id]);
  assert.equal((await readMessages(root, scope)).find(m => m.id === original.id).status, "unread");
});

test("ready suppression is limited to the coordinator event and the current pending recipient", () => {
  const task = { id: "task", status: "pending", targetAgentId: "new-worker" };
  const ready = { taskId: "task", kind: "status", event: "task_ready", fromAgentId: "bridge-coordinator", toAgentId: "old-worker" };
  assert.equal(staleReplyNotice(ready, [task]), true);
  assert.equal(staleReplyNotice({ ...ready, toAgentId: "new-worker" }, [task]), false);
  for (const change of [{ fromAgentId: "controller" }, { kind: "question" }, { event: "revision" }, { taskId: "unknown" }])
    assert.equal(staleReplyNotice({ ...ready, ...change }, [task]), false);
});

test("an empty inbox skips task history even when another window has many notices", () => {
  const ready = { fromAgentId: "bridge-coordinator", kind: "status", event: "task_ready", taskId: "unrelated",
    status: "unread", createdAt: "2026-12-01T00:00:00Z", toAgentId: "elsewhere" };
  const messages = Array.from({ length: 200 }, (_, index) => ({ ...ready, id: "notice-" + index }));
  messages.push({ ...ready, id: "seen", toAgentId: "worker", status: "acked" },
    { ...ready, id: "other-session", toAgentId: "worker", targetSessionId: "previous" });
  const state = { messages, get tasks() { assert.fail("No eligible notice needs a task lookup"); } };
  const query = { toAgentId: "worker", targetSessionId: "current", includeBroadcast: false, excludeStaleReplyNotices: true };
  assert.deepEqual(selectWorkflowMessages(state, { ...query, excludeStaleTaskReplies: true, coalesceTaskResults: true }), []);
  const direct = { ...ready, id: "question", kind: "question", fromAgentId: "controller", event: "message", toAgentId: "worker" };
  messages.push(direct);
  assert.deepEqual(selectWorkflowMessages(state, query), [direct]);
});

test("a page of addressed notices checks ownership using one task index and keeps the original first match", () => {
  let idReads = 0;
  const tasks = Array.from({ length: 200 }, (_, index) => ({ get id() { idReads++; return "task-" + index; }, status: "completed" }));
  tasks.push({ id: "duplicate", status: "pending", targetAgentId: "worker" }, { id: "duplicate", status: "completed" });
  const ready = { fromAgentId: "bridge-coordinator", kind: "status", event: "task_ready",
    status: "unread", createdAt: "2026-12-01T00:00:00Z", toAgentId: "worker" };
  const messages = Array.from({ length: 200 }, (_, index) => ({ ...ready, id: "old-" + index, taskId: "task-" + index }));
  const current = { ...ready, id: "current", taskId: "duplicate" }, missing = { ...ready, id: "legacy", taskId: "missing" };
  messages.push(current, missing);
  const query = { toAgentId: "worker", includeBroadcast: false, excludeStaleReplyNotices: true, limit: 2 };
  assert.deepEqual(selectWorkflowMessages({ tasks, messages }, query), [current, missing]);
  assert.ok(idReads <= 2 * tasks.length, "One pass builds the index before selecting the first two eligible notices");
  assert.equal(messages.length, 202);
});

test("automatic inbox keeps only the latest coordinator result before paging even after acknowledgement", () => {
  const createdAt = "2026-12-22T00:00:00.000Z";
  const query = { toAgentId: "owner", automaticAfter: Date.parse(createdAt) - 1, limit: 1 };
  const task = { id: "work", status: "blocked", replyToAgentId: "owner", readyRevision: 1, revision: 6, attempts: 1, outcomeAt: createdAt };
  const first = { id: "first", taskId: task.id, taskRevision: 4, taskStatus: task.status, fromAgentId: "bridge-coordinator",
    toAgentId: "owner", event: "question", kind: "question", status: "unread", createdAt };
  const last = { ...first, id: "last", taskRevision: 6 };
  const state = { tasks: [task], messages: [first, last] };
  const events = () => selectInboxEvents({ ...state, agentId: "owner" }).map(event => event.key);
  assert.deepEqual(selectWorkflowMessages(state, query), [last]);
  assert.deepEqual(selectWorkflowMessages(state, { ...query, excludeMessageIds: [last.id] }), []);
  assert.deepEqual(events(), ["message:last"]);
  last.status = "acked";
  assert.deepEqual(selectWorkflowMessages(state, { ...query, coalesceTaskResults: true }), []);
  assert.deepEqual(events(), []);
  assert.deepEqual(selectWorkflowMessages(state, { toAgentId: "owner" }), [first]);
  assert.deepEqual(selectWorkflowMessages(state, { toAgentId: "owner", includeAcked: true }), [first, last]);
  assert.equal(first.status, "unread");
});

test("result filtering needs a newer matching receipt, not just a newer task revision", () => {
  const task = { id: "work", status: "blocked", replyToAgentId: "owner", revision: 7 };
  const first = { id: "first", taskId: task.id, taskRevision: 4, taskStatus: task.status, fromAgentId: "bridge-coordinator",
    toAgentId: "owner", event: "task_updated", kind: "status", status: "unread", createdAt: "2026-12-22T00:00:00.000Z" };
  const query = { toAgentId: "owner", excludeStaleReplyNotices: true };
  const newer = { ...first, id: "newer", taskRevision: 6, status: "acked" };
  const read = messages => selectWorkflowMessages({ tasks: [task], messages }, query);
  for (const change of [{ taskRevision: 8 }, { toAgentId: "another" }, { taskStatus: "completed" },
    { taskId: "another" }, { fromAgentId: "worker" }, { event: "task_ready" }]) {
    assert.deepEqual(read([first, { ...newer, ...change }]), [first]);
  }
  const legacy = { ...first, id: "legacy", taskRevision: undefined };
  const human = { ...first, id: "direct", fromAgentId: "worker", kind: "question", event: "question" };
  const recovery = { ...first, id: "recovery", fromAgentId: "bridge-recovery", event: "session_recovery" };
  assert.deepEqual(read([first, legacy, human, recovery, newer]), [legacy, human, recovery]);
});
