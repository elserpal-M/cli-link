import assert from "node:assert/strict";
import test from "node:test";
import { selectRecentWork } from "../src/display-work.mjs";

const cutoff = Date.parse("2026-11-01T00:00:00Z");
const row = (id, extra = {}) => ({ id, project: "work", status: "completed", createdAt: "2026-09-01T00:00:00Z",
  updatedAt: "2026-09-02T00:00:00Z", ...extra });

test("the recent display keeps unresolved work and linked reviews without changing source records", () => {
  const tasks = [row("old", { instructions: "Old textual instructions" }), row("recent", { updatedAt: "2026-11-20T00:00:00Z" }),
    ...["pending", "in_progress", "awaiting_review", "blocked", "waiting_on_implementation"].map(status => row(status, { status })),
    row("input", { needsInput: { reason: "synthetic" } }), row("question"),
    row("queued", { instructions: [{ status: "queued" }] }), row("parent", { reviewTaskId: "review" }),
    row("review", { kind: "review", status: "pending", parentTaskId: "parent" }),
    row("recent-parent", { updatedAt: "2026-11-20T00:00:00Z", reviewTaskId: "old-review" }), row("old-review", { kind: "review" }),
    row("touched"), row("cancelled", { status: "cancelled" }), row("unknown", { updatedAt: null, createdAt: null })];
  const snapshot = { tasks, messages: [{ kind: "question", status: "unread", taskId: "question", body: "Never projected" }] };
  const before = structuredClone(snapshot);
  const selected = selectRecentWork(snapshot, { cutoff, items: { "task:work:touched": { lastUsedAt: "2026-11-02T00:00:00Z" } } });
  assert.deepEqual(selected.tasks.map(task => task.id), tasks.filter(task => !["old", "cancelled"].includes(task.id)).map(task => task.id));
  assert.deepEqual(snapshot, before);
  assert.deepEqual(selectRecentWork(snapshot, { cutoff: 0 }).tasks, tasks);
});

test("age selection handles linked cycles, exact cutoff, and acknowledged questions", () => {
  const snapshot = { tasks: [row("a", { parentTaskId: "b" }), row("b", { parentTaskId: "a", needsInput: true }),
    row("cutoff", { updatedAt: new Date(cutoff).toISOString() }), row("acked")],
    messages: [{ kind: "question", status: "acked", taskId: "acked" }] };
  assert.deepEqual(selectRecentWork(snapshot, { cutoff }).tasks.map(task => task.id), ["a", "b", "cutoff"]);
});

test("recent completed work is paged before projection while every unresolved task remains", () => {
  const tasks = Array.from({ length: 70 }, (_, i) => row(`done-${i}`, { updatedAt: new Date(cutoff + (i + 1) * 1000).toISOString() }));
  tasks.push(row("pending", { status: "pending" }));
  const first = selectRecentWork({ tasks }, { cutoff, limit: 20 });
  assert.equal(first.tasks.length, 21); assert.equal(first.hasMore, true);
  assert.ok(first.tasks.some(row => row.id === "pending"));
  assert.equal(first.tasks.some(row => row.id === "done-49"), false);
  const second = selectRecentWork({ tasks }, { cutoff, limit: 70 });
  assert.equal(second.tasks.length, 71); assert.equal(second.hasMore, false);
});
