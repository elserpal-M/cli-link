import test from "node:test";
import assert from "node:assert/strict";
import { planWorkDeletion } from "../src/work-delete-plan.mjs";

const task = (id, extra = {}) => ({ project: "p", id, title: id, workflowId: id, status: "completed", revision: 1, createdAt: "2026-09-28", ...extra });
const packet = (id, extra = {}) => ({ project: "p", id, title: id, createdAt: "2026-09-28", body: "private result", ...extra });
const base = () => ({ project: "p", tasks: [task("impl", { workflowId: "flow", reviewTaskId: "review", sourcePacketId: "source", lastPacketId: "result" }),
  task("review", { workflowId: "flow", parentTaskId: "impl", dependsOnTaskId: "impl", implementationPacketId: "result", lastPacketId: "review-result" })],
  packets: [packet("source"), packet("result", { metadata: { taskId: "impl" }, parentId: "source" }),
    packet("review-result", { metadata: { taskId: "review" }, parentId: "result" })],
  messages: [{ project: "p", id: "notice", taskId: "review", packetId: "review-result", body: "private notice" }] });
const target = { kind: "task", id: "impl" };

test("preview includes workflow results and notices but preserves upstream source and unrelated work", () => {
  const state = base();
  state.tasks.push(task("unrelated", { cwd: "C:/keep", workspacePath: "C:/keep-tree" }));
  const before = structuredClone(state);
  const plan = planWorkDeletion(state, target);
  assert.deepEqual(plan.tasks.map(item => item.id), ["impl", "review"]);
  assert.deepEqual(plan.packets.map(item => item.id), ["result", "review-result"]);
  assert.deepEqual(plan.messageIds, ["notice"]);
  assert.deepEqual(plan.blockers, []);
  assert.equal(JSON.stringify(plan).includes("private"), false);
  assert.deepEqual(state, before);
});

test("old result ownership survives bounded result histories", () => {
  const state = base();
  state.packets.push(packet("old", { metadata: { taskId: "impl" } }));
  assert.ok(planWorkDeletion(state, target).packets.some(item => item.id === "old"));
});

test("external dependencies, packet children and historical references block deletion", () => {
  for (const reference of [{ dependsOnTaskId: "impl" }, { sourcePacketId: "result" },
    { resultHistory: [{ implementationPacketId: "result" }] }, { reviewAttempts: [{ packetId: "review-result" }] }]) {
    const state = base();
    state.tasks.push(task("external", reference));
    assert.ok(planWorkDeletion(state, target).blockers.some(item => item.id === "external"));
  }
  const state = base();
  state.packets.push(packet("child", { parentId: "result" }));
  assert.ok(planWorkDeletion(state, target).blockers.some(item => item.id === "child"));
});

test("active review and unfinished settlement block the whole workflow", () => {
  for (const extra of [{ status: "in_progress" }, { status: "awaiting_review" }, { settlement: { state: "checks_pending" } }]) {
    const state = base(); Object.assign(state.tasks[1], extra);
    assert.ok(planWorkDeletion(state, target).blockers.some(item => item.code === "work_active"));
  }
});

test("packet-only preview cannot erase a result still referenced by its task", () => {
  assert.ok(planWorkDeletion(base(), { kind: "packet", id: "result" }).blockers.length);
  const state = { project: "p", tasks: [], packets: [packet("standalone")], messages: [] };
  assert.deepEqual(planWorkDeletion(state, { kind: "packet", id: "standalone" }).blockers, []);
});

test("token binds exact content and identity but ignores unrelated state changes and ordering", () => {
  const state = base(), original = planWorkDeletion(state, target).token;
  state.tasks.reverse(); state.packets.reverse();
  state.tasks.push(task("other"));
  assert.equal(planWorkDeletion(state, target).token, original);
  state.tasks.find(item => item.id === "impl").createdAt = "new-instance";
  assert.notEqual(planWorkDeletion(state, target).token, original);
  const changed = base(); changed.packets[1].body = "changed result";
  assert.notEqual(planWorkDeletion(changed, target).token, original);
});

test("ambiguous storage identities and foreign notices are blockers", () => {
  const state = base(); state.packets.push(structuredClone(state.packets[1]));
  assert.ok(planWorkDeletion(state, target).blockers.some(item => item.code === "duplicate_work_identity"));
  state.messages.push({ project: "p", id: "foreign", taskId: "elsewhere", packetId: "result" });
  assert.ok(planWorkDeletion(state, target).blockers.some(item => item.id === "foreign"));
});
