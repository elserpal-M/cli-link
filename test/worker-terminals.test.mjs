import assert from "node:assert/strict";
import test from "node:test";
import { listWorkerTerminals, projectWorkerTerminal, workerLaunchSettings } from "../src/worker-terminals.mjs";

const task = { id: "review", title: "Background review", project: "fixture", cwd: "fixture", revision: 2, status: "in_progress", updatedAt: "2026-09-25T00:00:05Z",
  execution: { runtime: "cli", agentId: "background-cc", agentType: "claude", model: "requested-model", startedAt: "2026-09-25T00:00:00Z" },
  run: { runnerPid: 1, workerPid: 2, startedAt: "2026-09-25T00:00:00Z" }, progress: { updatedAt: "2026-09-25T00:00:05Z" } };
const processInfo = { pid: 2, parentPid: 1, startedAt: "2026-09-25T00:00:01Z", name: "claude.exe",
  settings: { model: "claude-opus-5-5[1M]", effort: "xhigh", permissionMode: "dontAsk" } };

test("a check worker keeps process identity checks without requiring a model CLI executable name", () => {
  const check = { ...task, run: { ...task.run, workerRole: "check", workerRecordedAt: "2026-09-25T00:00:02Z" } };
  const powershell = { ...processInfo, name: "powershell.exe" };
  const projected = projectWorkerTerminal(check, powershell, () => true);
  assert.equal(projected.observation.state, "running"); assert.equal(projected.workerPid, 2);
  assert.equal(projected.settingsSource, "unknown"); assert.equal(projected.effort, null);
  for (const invalid of [{ ...powershell, parentPid: 77 }, { ...powershell, startedAt: "2026-09-25T01:00:00Z" }])
    assert.equal(projectWorkerTerminal(check, invalid, () => true).observation.state, "exited");
});

test("background runs appear in the CLI list and do not pretend to have an attachable native window", async () => {
  const result = await listWorkerTerminals("unused", "fixture", [], { listTasks: async () => [task], readWorkerProcesses: async () => [processInfo], isAlive: () => true });
  assert.equal(result.length, 1);
  assert.equal(result[0].agentId, "background-cc");
  assert.equal(result[0].permissionMode, "dontAsk");
  assert.equal(result[0].effort, "xhigh");
  assert.equal(result[0].canOpen, false);
  assert.equal(result[0].canManageSession, false);
  assert.equal(result[0].kind, "background");
  assert.equal(result[0].taskId, "review");
  assert.match(result[0].id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, "background identity must work with shared panel ordering and archive keys");
});

test("an existing native window owns its agent entry; older worker attempts do not create duplicates", async () => {
  const deps = { listTasks: async () => [task, { ...task, id: "old", status: "completed", updatedAt: "2026-09-24T00:00:00Z" }], readWorkerProcesses: async () => [], isAlive: () => false };
  assert.equal((await listWorkerTerminals("unused", "fixture", [{ project: "fixture", agentId: "background-cc" }], deps)).length, 0);
  const result = await listWorkerTerminals("unused", "fixture", [], deps);
  assert.equal(result.length, 1);
  assert.equal(result[0].taskId, "review");
});

test("client-scoped background listing omits unrelated workers before process inspection", async () => {
  const codex = { ...task, id: "codex", execution: { ...task.execution, agentId: "background-codex", agentType: "codex" },
    run: { ...task.run, workerPid: 3 } };
  const seen = [];
  const result = await listWorkerTerminals("unused", "fixture", [], {
    listTasks: async () => [task, codex], readWorkerProcesses: async pids => { seen.push(...pids); return [processInfo]; }, isAlive: () => true,
  }, { client: "claude" });
  assert.deepEqual(seen, [2]);
  assert.deepEqual(result.map(row => row.agentType), ["claude"]);
});

test("reused or unrelated PIDs cannot supply the worker's settings", () => {
  for (const row of [{ ...processInfo, parentPid: 22 }, { ...processInfo, startedAt: "2026-09-25T01:00:00Z" }, { ...processInfo, name: "unrelated.exe" }]) {
    const projected = projectWorkerTerminal(task, row, () => true);
    assert.equal(projected.settingsSource, "unknown");
    assert.equal(projected.permissionMode, null);
    assert.equal(projected.effort, null);
  }
});

test("a proven unrelated process cannot keep a background task looking active", () => {
  const recorded = { ...task, run: { ...task.run, workerRecordedAt: "2026-09-25T00:00:02Z" } };
  for (const row of [{ ...processInfo, name: "svchost.exe" }, { ...processInfo, parentPid: 77 }, { ...processInfo, startedAt: "2026-09-25T01:00:00Z" }]) {
    const projected = projectWorkerTerminal(recorded, row, () => true);
    assert.equal(projected.observation.state, "exited");
    assert.notEqual(projected.status, "running");
    assert.equal(projected.workerPid, null);
    assert.equal(projected.settingsSource, "unknown");
  }
  assert.equal(projectWorkerTerminal(recorded, processInfo, () => true).observation.state, "running");
  assert.equal(projectWorkerTerminal(recorded, undefined, () => true).observation.state, "running", "Missing identity evidence stays protected");
});

test("tasks without a process record remain listable and cannot supply launch settings", () => {
  for (const status of ["in_progress", "completed"]) {
    const projected = projectWorkerTerminal({ ...task, status, run: null }, undefined, () => assert.fail("No PID to inspect"));
    assert.equal(projected.observation.state, status === "in_progress" ? "unknown" : "exited");
    assert.equal(projected.workerPid, null);
    assert.equal(projected.settingsSource, "unknown");
  }
});

test("launch metadata includes only whitelisted option values, never prompt or credential text", () => {
  const projected = workerLaunchSettings('"C:\\Program Files\\claude.exe" -p --model "claude-opus-5-5[1M]" --effort xhigh --permission-mode dontAsk --prompt "private data" --api-key secret');
  assert.deepEqual(projected, { model: "claude-opus-5-5[1M]", effort: "xhigh", permissionMode: "dontAsk", sandbox: null, approvalPolicy: null });
  assert.doesNotMatch(JSON.stringify(projected), /private|secret/);
});

test("live and completed Codex cards retain the launch receipt when process options are incomplete", () => {
  const settings = { model: "gpt-6-astra", effort: "xhigh", sandbox: "workspace-write", approvalPolicy: "never", permissionMode: null };
  const codex = { ...task, execution: { ...task.execution, agentType: "codex", settings } };
  const process = { ...processInfo, name: "codex.exe", settings: workerLaunchSettings('codex.exe exec --json --sandbox workspace-write -c approval_policy=never --model gpt-6-astra -') };
  for (const state of ["in_progress", "completed"]) {
    const projected = projectWorkerTerminal({ ...codex, status: state }, process, () => state === "in_progress");
    assert.equal(projected.recordedModel, settings.model);
    assert.equal(projected.modelSource, "launch_record");
    assert.equal(projected.effort, "xhigh");
    assert.equal(projected.sandbox, "workspace-write");
    assert.equal(projected.approvalPolicy, "never");
    assert.equal(projected.settingsSource, "launch_record");
  }
});

test("only an identity-confirmed process fills settings absent from the launch receipt", () => {
  const partial = { ...task, execution: { ...task.execution, settings: { model: "recorded-model", effort: null } } };
  const selected = projectWorkerTerminal(partial, processInfo, () => true);
  assert.equal(selected.recordedModel, "recorded-model");
  assert.equal(selected.effort, "xhigh");
  const unrelated = projectWorkerTerminal(partial, { ...processInfo, parentPid: 42 }, () => true);
  assert.equal(unrelated.recordedModel, "recorded-model");
  assert.equal(unrelated.effort, null);
  assert.equal(unrelated.permissionMode, null);
});

test("legacy process inspection exposes explicit Codex approval without leaking other arguments", () => {
  const settings = workerLaunchSettings('codex.exe --model gpt-6-astra --sandbox read-only --ask-for-approval on-request --prompt "private data" --api-key secret');
  const projected = projectWorkerTerminal({ ...task, execution: { ...task.execution, agentType: "codex" } },
    { ...processInfo, name: "codex.exe", settings }, () => true);
  assert.equal(projected.approvalPolicy, "on-request");
  assert.equal(projected.sandbox, "read-only");
  assert.equal(projected.effort, null);
  assert.equal(projected.settingsSource, "process_arguments");
  assert.doesNotMatch(JSON.stringify(projected), /private|secret/);
});
test("Antigravity native windows never need Codex and Claude worker histories", async () => {
  const rows = await listWorkerTerminals("unused", "fixture", [], {
    listTasks: () => assert.fail("unrelated worker discovery"),
  }, { client: "antigravity" });
  assert.deepEqual(rows, []);
});
