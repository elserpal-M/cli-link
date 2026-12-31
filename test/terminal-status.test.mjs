import test from "node:test";
import assert from "node:assert/strict";
import { terminalActivityState, taskWindowStatus, placeWork } from "../web/terminal-status.js";

const now = Date.parse("2026-09-25T00:00:00Z");
const terminal = (phase, age = 1000, state = "running") => ({
  observation: { state }, activity: { phase, updatedAt: new Date(now - age).toISOString() },
});

test("silent CLI activity becomes unconfirmed without changing the observed process state", () => {
  const item = terminal("working", 120000);
  const before = structuredClone(item);
  assert.equal(terminalActivityState(item, now), "unconfirmed");
  assert.deepEqual(item, before);
  assert.equal(terminalActivityState(terminal("working", 119999), now), "working");
  for (const activity of [null, { phase: "working" }, { phase: "working", updatedAt: "bad" }, terminal("working", -1).activity])
    assert.equal(terminalActivityState({ observation: { state: "running" }, activity }, now), "unconfirmed");
  for (const state of ["unknown", "exited", "starting"])
    assert.equal(terminalActivityState(terminal("working", 1000, state), now), state);
});

test("permission, idle and failed-turn events retain the last observed stop reason", () => {
  for (const phase of ["needs_input", "idle", "error"])
    assert.equal(terminalActivityState(terminal(phase, 3600000), now), phase);
});

test("window activity never counts as this task's pickup receipt", () => {
  const task = { status: "pending" };
  for (const phase of ["working", "needs_input", "idle", "error"])
    assert.equal(taskWindowStatus(task, terminal(phase), now).receipt, "This task has no pickup receipt yet.");
  assert.equal(taskWindowStatus(task, terminal("working", 120000), now).label, "CLI activity is unconfirmed");
  assert.equal(taskWindowStatus(task, terminal("needs_input"), now).label, "CLI is waiting for permission or input");
  assert.equal(taskWindowStatus(task, terminal("working", 1, "exited"), now).label, "CLI is closed");
  assert.equal(task.status, "pending");
});

test("a claimed task can wait for input without being reported complete", () => {
  const status = taskWindowStatus({ status: "in_progress" }, terminal("idle"), now);
  assert.equal(status.label, "CLI is waiting for input");
  assert.equal(status.receipt, "Task claimed; no completion receipt yet.");
});

test("a recorded panel decision is distinct from a pending permission and never completes the task", () => {
  const task = { status: "in_progress" };
  for (const state of ["decided", "consumed"]) {
    const item = terminal("needs_input", 3600000);
    item.activity.event = "PermissionRequest";
    item.activity.approval = { state };
    const before = structuredClone(item);
    assert.equal(terminalActivityState(item, now), "approval_recorded");
    const shown = taskWindowStatus(task, item, now);
    assert.equal(shown.label, "Approval decision recorded; execution unconfirmed");
    assert.equal(shown.receipt, "Task claimed; no completion receipt yet.");
    assert.match(shown.hint, /does not confirm tool execution/);
    assert.equal(taskWindowStatus({ status: "pending" }, item, now).receipt, "This task has no pickup receipt yet.");
    assert.deepEqual(item, before);
    assert.equal(task.status, "in_progress");
  }
});

test("new permission requests and later lifecycle observations override the recorded decision", () => {
  const item = terminal("needs_input");
  item.activity.event = "PermissionRequest";
  item.activity.approval = { state: "pending" };
  assert.equal(taskWindowStatus({ status: "in_progress" }, item, now).label, "CLI is waiting for permission or input");
  item.activity.approval.state = "consumed";
  for (const state of ["exited", "unknown", "starting"]) {
    item.observation.state = state;
    assert.equal(terminalActivityState(item, now), state);
  }
  item.observation.state = "running";
  for (const phase of ["working", "idle", "error"]) {
    item.activity.phase = phase;
    assert.equal(terminalActivityState(item, now), phase);
  }
  item.activity.phase = "needs_input"; item.activity.event = "Notification";
  assert.equal(terminalActivityState(item, now), "needs_input");
});

// Where open work goes on the window list: to the window or chat that ran or
// claimed it, wherever that row is; only work nothing has taken is unpicked.
test("work stays with its executor; a reply destination, a title or an unread row never takes or lifts it", () => {
  const window = (id, extra = {}) => ({ project: "p", id, agentType: "claude", runId: "r-" + id, observation: { state: "running" }, ...extra });
  const desktop = { project: "p", agentId: "desk", agentType: "codex", runtime: "desktop" };
  const group = (id, member) => ({ project: "p", open: true, item: { key: "task:p:" + id, title: id }, focus: null,
    members: [{ id, project: "p", title: id, status: "in_progress", executionObservation: { state: "running" }, ...member }] });
  const groups = [
    group("current", { run: { terminalId: "w1", runId: "r-w1" } }),
    group("older-run", { run: { terminalId: "w1", runId: "r-old" } }),
    group("archived-window", { run: { terminalId: "w-archived", runId: "r-gone" } }),
    group("gone-window", { run: { terminalId: "w-unread", runId: "r-x" }, replyToAgentId: "desk" }),
    group("desktop-ran", { execution: { agentId: "desk" } }),
    group("claimed", { assignedAgentId: "agent-2" }),
    group("claimed-twice", { assignedAgentId: "agent-dup" }),
    group("reserved", { status: "pending", targetAgentId: "agent-2" }),
    group("reserved-unread", { status: "pending", targetAgentId: "agent-later" }),
    group("reply-only", { status: "pending", replyToAgentId: "desk" }),
    group("blocked", { status: "blocked", needsInput: true, replyToAgentId: "desk" }),
    { ...group("done", { status: "completed" }), open: false },
  ];
  const windows = [window("w1"), window("w-archived", { session: { state: "archived" } }), window("w2", { agentId: "agent-2" }),
    window("twin-a", { agentId: "agent-dup" }), window("twin-b", { agentId: "agent-dup" })];
  const { rows, unpicked } = placeWork(groups, windows, [desktop]);
  const placed = Object.fromEntries([...rows].map(([key, entries]) => [key, entries.map(entry => [entry.member.id, entry.kind])]));
  assert.deepEqual(placed, {
    "terminal:p:w1": [["current", "current"], ["older-run", "owned"]],
    "terminal:p:w-archived": [["archived-window", "owned"]],
    "desktop:p:desk": [["desktop-ran", "owned"]],
    "terminal:p:w2": [["reserved", "pickup"], ["claimed", "owned"]],
  });
  // The task whose window was not read, the one claimed on two windows and the
  // one reserved for an agent not read yet belong to their executors; they are
  // on no row and not unpicked. Only work nothing has taken or reserved is.
  assert.deepEqual(unpicked.map(entry => entry.member.id), ["reply-only", "blocked"]);
  // Without any window read, a run's window is unknown, never unpicked.
  const early = placeWork(groups.slice(0, 4), [], [desktop]);
  assert.deepEqual([[...early.rows.keys()], early.unpicked.length], [[], 0]);
});
