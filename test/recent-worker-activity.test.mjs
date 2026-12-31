import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listTerminals } from "../src/terminals.mjs";
import { createProgressTracker } from "../src/progress.mjs";
import { workerActivityAt } from "../src/worker-terminals.mjs";

test("recent background selection and last-used projection follow actual progress activity", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-recent-worker-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const startedAt = "2026-11-06T10:00:00.000Z", progressAt = "2026-11-06T10:30:00.000Z";
  let time = Date.parse(startedAt);
  const tracker = createProgressTracker({ now: () => time });
  time = Date.parse(progressAt);
  tracker.write(JSON.stringify({ type: "item.started", item: { id: "tool-1", type: "command_execution" } }) + "\n");
  const active = { id: "active", project: "recent", title: "Active", cwd: root, revision: 1,
    status: "in_progress", updatedAt: startedAt, progress: tracker.snapshot(),
    execution: { runtime: "cli", agentId: "active-worker", agentType: "codex", startedAt },
    run: { runnerPid: 900001, workerPid: 900002, startedAt } };
  const older = { ...active, id: "older", status: "completed", updatedAt: "2026-11-06T10:15:00.000Z", progress: null,
    execution: { ...active.execution, agentId: "older-worker" } };
  const deps = { listTasks: async () => [active, older], readWorkerProcesses: async () => [], isAlive: () => true };
  const recent = await listTerminals(root, "recent", deps, { client: "codex", limit: 1 });
  assert.equal(recent.total, 2); assert.equal(recent.terminals[0].taskId, active.id);
  assert.equal(recent.terminals[0].lastUsedAt, progressAt);
  const full = await listTerminals(root, "recent", deps, { client: "codex" });
  assert.equal(full.terminals.find(row => row.taskId === active.id).lastUsedAt, progressAt);
});

test("worker activity excludes invalid progress and heartbeat timestamps", () => {
  const updatedAt = "2026-11-06T10:15:00.000Z";
  assert.equal(workerActivityAt({ updatedAt, progress: { updatedAt: "invalid" }, lastHeartbeatAt: "2026-11-06T12:00:00Z" }), updatedAt);
  assert.equal(workerActivityAt({ updatedAt, progress: { updatedAt: "2026-11-06T10:00:00Z" } }), updatedAt);
});
