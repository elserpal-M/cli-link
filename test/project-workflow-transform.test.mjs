import assert from "node:assert/strict";
import test from "node:test";
import { transformProjectWorkflow } from "../src/project-workflow-transform.mjs";

const change = { fromProject: "source", toProject: "New-Project" };
const snapshot = (fields = {}) => ({ schemaVersion: 2, revision: 11, agents: [], tasks: [], messages: [], packets: [], ...fields });
const record = (fields = {}) => ({ schemaVersion: 1, project: "source", ...fields });
const task = (fields = {}) => record({ id: "source-task", workflowId: "source-workflow", status: "completed", ...fields });
const continuation = (fields = {}) => ({ requestId: "source-request", taskRevision: 7, recovered: true, budgetAdded: 1,
  payload: { project: "source", taskId: "source-task", expectedRevision: 6, targetAgentId: "source-agent",
    expectedAgentRevision: 3, body: "Continue work on source", allowAdditionalAttempt: true, ...fields },
});

test("rename workflow identities and retry payloads while keeping saved work and routing intact", () => {
  const externalResult = { requestId: "source-external", controllerAgentId: "source-agent", agentType: "claude",
    evidencePath: "D:/work/source/evidence.json", fingerprint: "d".repeat(64), summary: "source result" };
  const original = snapshot({
    agents: [record({ agentId: "source-agent", displayName: "source", note: "project=source" })],
    tasks: [task({ title: "Source task", goal: "Read source before continuing", cwd: "D:/work/source",
      workspacePath: "D:/work/source/.isolated", baseRef: "source/branch", baseCommit: "a".repeat(40),
      lastPacketId: "source-packet", attempts: 2, revision: 9, assignedAgentId: "source-agent",
      execution: { agentId: "source-agent", runtime: "external", attempt: 2 }, run: null,
      continuationRequests: [continuation()], instructions: [{ requestId: "source-request", body: "source" }],
      panelRequestFingerprint: "b".repeat(64), externalResult,
      resultHistory: [{ summary: "source", execution: { agentId: "source-agent", attempt: 2 } }],
      resultOrigin: { scope: '[0,2,null,"source-request"]', unconfirmed: ["summary"] },
      extension: { project: "source" },
    }), task({ id: "source-review", status: "waiting_on_implementation", dependsOnTaskId: "source-task" })],
    messages: [record({ id: "source-message", taskId: "source-task", body: "project=source", status: "unread",
      targetSessionId: "cafebeef-1111-4222-8333-123456789abc", ackedByAgents: ["source-agent"] })],
    packets: [record({ id: "source-packet", title: "source", body: "source", metadata: { project: "source", externalResult } })],
    cliChannelSettings: { revision: 2, selections: { codex: "source" }, lastRequest: { requestId: "source" } },
    extension: { project: "source" },
  });
  const before = structuredClone(original);
  const expected = structuredClone(original);
  for (const kind of ["agents", "tasks", "messages", "packets"]) {
    for (const row of expected[kind]) row.project = "New-Project";
  }
  expected.tasks[0].continuationRequests[0].payload.project = "New-Project";

  const { state, count } = transformProjectWorkflow(original, change);
  assert.deepEqual(state, expected);
  assert.equal(count, 6);
  state.tasks[0].externalResult.summary = "edited";
  assert.deepEqual(original, before);
});

test("accept the old per-record reader's snapshot and retain its zero revision", () => {
  const old = snapshot({ revision: 0,
    agents: [record({ agentId: "agent-one" })], tasks: [task()], messages: [record({ id: "message-old" })],
  });
  const { state, count } = transformProjectWorkflow(old, change);
  assert.equal(count, 3);
  assert.equal(state.revision, 0);
  assert.deepEqual(state.packets, []);
  assert.equal(Object.hasOwn(state, "workDeletions"), false);
  const empty = snapshot({ workDeletions: [] });
  assert.deepEqual(transformProjectWorkflow(empty, change), { state: empty, count: 0 });
});

test("reject destination collisions, aliases and mixed-owner records before changing input", () => {
  for (const [project, code] of [["new-project", "target_project_exists"], ["SOURCE", "project_name_case_conflict"],
    ["source-other", "invalid_project_state"]]) {
    for (const state of [snapshot({ tasks: [task({ project })] }),
      snapshot({ tasks: [task({ continuationRequests: [continuation({ project })] })] })]) {
      const before = structuredClone(state);
      assert.throws(() => transformProjectWorkflow(state, change), { code });
      assert.deepEqual(state, before);
    }
  }
  for (const toProject of ["SOURCE", "COM1.txt", "../outside"])
    assert.throws(() => transformProjectWorkflow(snapshot(), { ...change, toProject }), { code: "invalid_project_rename" });
});

test("reject invalid workflow and receipt identities", () => {
  for (const state of [null, snapshot({ schemaVersion: 1 }), snapshot({ revision: -1 }), snapshot({ packets: null }),
    snapshot({ messages: [record({ id: "../message" })] }), snapshot({ agents: [record({ id: "missing-agent-key" })] }),
    snapshot({ messages: [record({ id: "message" }), record({ id: "MESSAGE" })] }),
    snapshot({ tasks: [task({ schemaVersion: 9 })] }), snapshot({ tasks: [task({ status: null })] }),
    snapshot({ tasks: [task({ continuationRequests: {} })] }),
    snapshot({ tasks: [task({ continuationRequests: [continuation({ taskId: "other-task" })] })] }),
    snapshot({ tasks: [task({ continuationRequests: [continuation(), continuation()] })] }),
    snapshot({ workDeletions: {} })])
    assert.throws(() => transformProjectWorkflow(state, change), { code: "invalid_project_state" });
});

test("block active work and project-bound work deletion receipts", () => {
  for (const value of [task({ status: "in_progress" }), task({ status: "awaiting_review" }),
    task({ status: "blocked", run: { workerPid: 90 } })])
    assert.throws(() => transformProjectWorkflow(snapshot({ tasks: [value] }), change), { code: "active_project_task" });
  for (const state of ["deleted", "cleanup_pending"])
    assert.throws(() => transformProjectWorkflow(snapshot({ workDeletions: [{ state }] }), change),
      { code: "unsupported_work_deletion_receipts" });
});
