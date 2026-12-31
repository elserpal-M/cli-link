import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";
import { configureDesktopRecovery } from "../src/desktop-wake.mjs";
import { withProjectLock, invalidateWorkflowProjections } from "../src/workflow.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-preference-reuse-")), project = "synthetic";
  const workflowFile = path.join(root, project, "workflow-state.json"), bindings = new Map();
  const originalRead = fs.readFile;
  const f = { root, project, workflowFile, reads: 0, nativeReads: 0, archived: false, beforeNativeRead: null };
  await withProjectLock(root, project, state => {
    state.agents = ["desktop-a", "desktop-b"].map(agentId => ({ agentId, agentType: "codex", runtime: "desktop",
      status: "idle", lastSeenAt: new Date().toISOString() }));
    state.tasks = [{ id: "work", title: "Before", status: "in_progress", attempts: 1, assignedAgentId: "worker",
      goal: "PRIVATE_SYNTHETIC_HISTORY ".repeat(10000), priority: 0, createdAt: new Date().toISOString() }];
  });
  for (const agentId of ["desktop-a", "desktop-b"]) {
    const threadId = randomUUID(), file = path.join(root, ".runtime/desktop-wake", project, agentId + ".json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const value = { schemaVersion: 1, project, agentId, threadId, revision: 1, enabled: true,
      context: { threadId, pipePath: "SYNTHETIC" }, deliveries: { "old:1:completed": { state: "sent", receiptId: "retained" } },
      recovery: { enabled: false, state: "disabled", resumeGoal: false, intervalSeconds: 180, maxMinutes: 30,
        lastAttempt: { state: "uncertain", turnId: "old-turn" } } };
    await fs.writeFile(file, JSON.stringify(value)); bindings.set(agentId, { file, value });
  }
  const noop = { monitor: () => ({ close() {} }), list: async () => [] };
  const server = createDashboard({ root, project, listChannels: async () => [], terminalService: noop,
    diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} },
    desktopWakeService: { ...noop,
      configureRecovery: (root, input, deps) => configureDesktopRecovery(root, input, { ...deps, recoveryChannel: async () => null }),
      monitor: () => ({ close() {}, async connectApp(context) { return {
        async readThread() {
          f.nativeReads++; await f.beforeNativeRead?.();
          return { id: context.threadId, state: "active", archived: f.archived, latestTurn: { id: "new-turn", status: "inProgress" } };
        }, async send() { assert.fail("normal guard saves must not send Continue"); }, async close() {},
      }; } }),
    },
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  f.get = route => fetch(origin + route).then(async response => ({ status: response.status, body: await response.json() }));
  const token = (await f.get("/api/session")).body.controlToken;
  f.post = input => fetch(origin + "/api/desktop-recovery", { method: "POST",
    headers: { Origin: origin, "X-Bridge-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify(input) }).then(async response => ({ status: response.status, body: await response.json() }));
  f.display = () => f.get("/api/snapshot?includeTerminals=false&includePackets=false&includeTaskText=false&includeExecutionObservations=false");
  f.binding = async agentId => JSON.parse(await originalRead(bindings.get(agentId).file, "utf8"));
  fs.readFile = async (file, ...args) => {
    if (path.resolve(String(file)) === workflowFile) f.reads++;
    return originalRead(file, ...args);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground();
    fs.readFile = originalRead; syncBuiltinESMExports(); invalidateWorkflowProjections(root);
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
    await fs.rm(root, { recursive: true });
  });
  return f;
}

test("separate Desktop guard saves preserve warm task metadata, Goal choice and old delivery receipts", async t => {
  const f = await fixture(t);
  assert.equal((await f.display()).body.tasks[0].title, "Before"); assert.equal(f.reads, 1);
  for (const agentId of ["desktop-a", "desktop-b"]) {
    const saved = await f.post({ agentId, expectedRevision: 1, intervalSeconds: 120 });
    assert.equal(saved.status, 200);
    const current = await f.binding(agentId);
    assert.equal(current.revision, 2); assert.equal(current.recovery.intervalSeconds, 120);
    assert.equal(current.enabled, true); assert.equal(current.recovery.enabled, false);
    assert.equal(current.recovery.resumeGoal, false); assert.equal(current.recovery.maxMinutes, 30);
    assert.equal(current.recovery.lastAttempt.state, "uncertain");
    assert.equal(current.deliveries["old:1:completed"].receiptId, "retained");
    assert.equal((await f.display()).body.tasks[0].attempts, 1);
  }
  const conflict = await f.post({ agentId: "desktop-a", expectedRevision: 1, enabled: true });
  assert.equal(conflict.status, 409); assert.equal(conflict.body.errorCode, "desktop_wake_revision_conflict");
  assert.equal(f.nativeReads, 0);
  assert.equal(f.reads, 1, "two settings saves and their display refreshes do not reread workflow history");
  t.diagnostic(JSON.stringify({ settingsSaves: 2, staleSaveRejected: 1, warmWorkflowReads: 1, additionalWorkflowReads: 0,
    scope: "Synthetic HTTP plus real settings writer; not production timing" }));
});

test("guard enable retains fresh native checks and notices concurrent task and registration changes", { timeout: 15000 }, async t => {
  const f = await fixture(t); await f.display();
  const arrived = Promise.withResolvers(), proceed = Promise.withResolvers();
  f.beforeNativeRead = async () => { arrived.resolve(); await proceed.promise; };
  const saving = f.post({ agentId: "desktop-a", expectedRevision: 1, enabled: true });
  try {
    await arrived.promise;
    assert.equal((await f.display()).body.tasks[0].title, "Before");
    await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Committed while saving"; });
    assert.equal((await f.display()).body.tasks[0].title, "Committed while saving");
  } finally { proceed.resolve(); }
  assert.equal((await saving).status, 200); assert.equal(f.nativeReads, 1);
  assert.equal(f.reads, 2, "only the concurrent writer reads history; both display reads reuse verified data");
  assert.equal((await f.binding("desktop-a")).recovery.lastAttempt.rearmedOnTurnId, "new-turn");
  f.beforeNativeRead = null; f.archived = true;
  const archived = await f.post({ agentId: "desktop-b", expectedRevision: 1, enabled: true });
  assert.equal(archived.status, 409); assert.equal(archived.body.errorCode, "desktop_target_unavailable");
  assert.equal((await f.binding("desktop-b")).revision, 1); assert.equal(f.nativeReads, 2);
  await withProjectLock(f.root, f.project, state => { state.agents.find(agent => agent.agentId === "desktop-b").runtime = "external"; });
  const replaced = await f.post({ agentId: "desktop-b", expectedRevision: 1, enabled: true });
  assert.equal(replaced.status, 409); assert.equal(replaced.body.errorCode, "desktop_agent_required");
  assert.equal(f.nativeReads, 2, "changed registration fails before native access");
});
