import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readPanelState, updatePanelState } from "../src/panel-state.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { createTask, getTask, registerAgent } from "../src/workflow.mjs";
import { publishPacket } from "../src/store.mjs";

const terminalId = "11111111-1111-4111-8111-111111111111";
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-panel-state-"));
  const servers = [];
  t.after(async () => {
    for (const server of servers) await new Promise((resolve) => server.close(resolve));
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const listen = async (options = {}) => {
    const server = createDashboard({ root, project: "first", ...options });
    servers.push(server);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}`;
    const session = await (await fetch(url + "/api/session")).json();
    const headers = { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
    return { url, headers,
      get: async (route) => (await fetch(url + route)).json(),
      post: (route, body, customHeaders = headers) => fetch(url + route, { method: "POST", headers: customHeaders, body: JSON.stringify(body) }) };
  };
  return { root, listen };
}

test("panel preferences are read-only until an explicit action and remain independent of task state", async (t) => {
  const { root } = await fixture(t);
  const initial = await readPanelState(root);
  assert.equal(initial.revision, 0);
  await assert.rejects(stat(path.join(root, ".runtime")), { code: "ENOENT" });
  await createTask(root, { project: "first", taskId: "same", title: "Keep execution", goal: "Synthetic work", kind: "research" });
  const statePath = path.join(root, "first", "workflow-state.json");
  const original = await readFile(statePath);
  const key = "task:first:same";
  const archive = { scope: "work", action: "archive", key, archived: true };
  const archived = await updatePanelState(root, archive);
  assert.equal(archived.work.items[key].archived, true);
  assert.deepEqual(await updatePanelState(root, archive), archived, "Retrying an explicit state is idempotent");
  await Promise.all([
    updatePanelState(root, { scope: "work", action: "touch", key, usedAt: "2026-09-13T08:00:00Z" }),
    updatePanelState(root, { scope: "work", action: "order", order: ["task:second:same", key] }),
    updatePanelState(root, { scope: "terminals", action: "archive", key: `terminal:first:${terminalId}`, archived: true }),
  ]);
  const result = await readPanelState(root);
  assert.equal(result.work.items[key].archived, true);
  assert.equal(result.work.items[key].lastUsedAt, "2026-09-13T08:00:00.000Z");
  assert.deepEqual(result.work.order, ["task:second:same", key]);
  assert.equal(result.work.sortMode, "manual");
  assert.equal(result.terminals.items[`terminal:first:${terminalId}`].archived, true);
  const oldTouch = await updatePanelState(root, { scope: "work", action: "touch", key, usedAt: "2026-09-12T08:00:00Z" });
  assert.equal(oldTouch.revision, result.revision, "Late retries must not move use time backwards");
  await updatePanelState(root, { ...archive, archived: false });
  const recent = await updatePanelState(root, { scope: "work", action: "recent" });
  assert.equal(recent.work.sortMode, "recent");
  assert.equal(recent.work.items[key].archived, false);
  assert.deepEqual(await readFile(statePath), original, "Archive/order/use never claim, finish or cancel work");
});

test("panel state rejects wrong identities and corrupt saved preferences without replacing data", async (t) => {
  const { root } = await fixture(t);
  for (const input of [
    { scope: "work", action: "archive", key: "task:../first:same", archived: true },
    { scope: "terminals", action: "archive", key: "task:first:same", archived: true },
    { scope: "work", action: "archive", key: "task:first:same", archived: "true" },
    { scope: "work", action: "touch", key: "task:first:same", usedAt: "not-a-date" },
    { scope: "work", action: "order", order: ["task:first:same", "task:first:same"] },
    { scope: "work", action: "recent", archived: true },
  ]) await assert.rejects(updatePanelState(root, input), { code: "invalid_panel_request" });
  await mkdir(path.join(root, ".runtime"), { recursive: true });
  const file = path.join(root, ".runtime", "panel-state.json");
  await writeFile(file, "{broken}");
  await assert.rejects(updatePanelState(root, { scope: "work", action: "archive", key: "task:first:same", archived: true }));
  assert.equal(await readFile(file, "utf8"), "{broken}");
});

test("recent work range is a persisted display preference independent of native history and work", async t => {
  const { root, listen } = await fixture(t);
  await createTask(root, { project: "first", taskId: "keep", title: "Keep task", goal: "Synthetic" });
  const file = path.join(root, "first", "workflow-state.json"), before = await readFile(file);
  const initial = await readPanelState(root); assert.equal(initial.work.recentDays, 30);
  const saved = await updatePanelState(root, { scope: "work", action: "range", days: 7 });
  assert.equal(saved.work.recentDays, 7);
  assert.deepEqual(await updatePanelState(root, { scope: "work", action: "range", days: 7 }), saved);
  assert.deepEqual(await readFile(file), before);
  for (const days of [-1, 1.5, "30", null, 3651])
    await assert.rejects(updatePanelState(root, { scope: "work", action: "range", days }), { code: "invalid_panel_request" });
  await assert.rejects(updatePanelState(root, { scope: "terminals", action: "range", days: 30 }), { code: "invalid_panel_request" });
  const api = await listen({ readOnly: false });
  const result = await api.post("/api/panel-state", { scope: "work", action: "range", days: 90 });
  assert.equal(result.status, 200); assert.equal((await result.json()).work.recentDays, 90);
  assert.deepEqual(await readFile(file), before);
});

test("all-project work and CLI links preserve exact project identity and project-scoped controls", async (t) => {
  const { root, listen } = await fixture(t);
  for (const project of ["first", "second"]) {
    await registerAgent(root, { project, agentId: "worker", agentType: "claude", runtime: "external" });
    await createTask(root, { project, taskId: "same-task", title: project + " work", goal: "Synthetic only", kind: "research", targetAgentId: "worker" });
    await publishPacket(root, { project, title: project + " report", kind: "progress", body: "Synthetic report", sender: "system" });
  }
  await mkdir(path.join(root, "not-a-project"));
  const terminals = ["first", "second"].map((project) => ({ id: terminalId, project, agentId: "worker", title: project + " CLI", agentType: "codex",
    observation: { state: "exited" }, lastUsedAt: "2026-09-13T08:00:00Z" }));
  const terminalService = { list: async (_root, project) => ({ terminals: project === null ? terminals : terminals.filter((entry) => entry.project === project) }) };
  const api = await listen({ terminalService });
  const originals = await Promise.all(["first", "second"].map((project) => readFile(path.join(root, project, "workflow-state.json"))));
  const local = await api.get("/api/snapshot");
  assert.deepEqual(local.tasks.map((task) => task.project), ["first"]);
  const all = await api.get("/api/snapshot?scope=all");
  assert.deepEqual(all.projects, ["first", "second"]);
  assert.deepEqual(all.tasks.map((task) => task.project).sort(), ["first", "second"]);
  assert.deepEqual(all.packets.map((packet) => packet.project).sort(), ["first", "second"]);
  assert.deepEqual(all.agents.map((agent) => agent.project).sort(), ["first", "second"]);
  const windows = await api.get("/api/terminals?scope=all");
  for (const window of windows.terminals) {
    assert.equal(window.lastUsedAt, "2026-09-13T08:00:00Z");
    assert.deepEqual(window.relatedWork.map((work) => [work.project, work.id]), [[window.project, "same-task"]]);
  }
  const target = await api.get("/api/task?project=second&id=same-task");
  assert.equal(target.project, "second");
  assert.equal(target.title, "second work");
  assert.equal((await api.get("/api/handoff?project=second&id=same-task")).task.project, "second");
  assert.equal((await fetch(api.url + "/api/task?project=..%2Fsecond&id=same-task")).status, 400);
  assert.equal((await fetch(api.url + "/api/snapshot?scope=invalid")).status, 400);
  for (let i = 0; i < 2; i++) assert.deepEqual(await readFile(path.join(root, ["first", "second"][i], "workflow-state.json")), originals[i]);
  const response = await api.post("/api/instructions?project=second", { taskId: target.id, expectedRevision: target.revision, requestId: "second-feedback", body: "Synthetic project-scoped instruction" });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).task.project, "second");
  assert.equal((await getTask(root, "second", "same-task")).instructions.length, 1);
  assert.deepEqual(await readFile(path.join(root, "first", "workflow-state.json")), originals[0]);
});

test("panel controls require local authorization and leave native shared-session archives to their validated endpoint", async (t) => {
  const { root, listen } = await fixture(t);
  await createTask(root, { project: "first", taskId: "one", title: "Synthetic task", goal: "Keep result" });
  let window = { id: terminalId, project: "first", agentType: "codex", observation: { state: "exited" } };
  const terminalService = { list: async () => ({ terminals: [window] }) };
  const api = await listen({ terminalService });
  const ro = await listen({ terminalService, readOnly: true });
  const action = { scope: "work", action: "archive", key: "task:first:one", archived: true };
  assert.equal((await api.post("/api/panel-state", action, { Origin: api.url, "Content-Type": "application/json" })).status, 403);
  assert.equal((await api.post("/api/panel-state", action, { ...api.headers, Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await ro.post("/api/panel-state", action)).status, 403);
  assert.equal((await api.post("/api/panel-state", action)).status, 200);
  assert.equal((await api.get("/api/panel-state")).work.items[action.key].archived, true);
  const terminalAction = { scope: "terminals", action: "archive", key: `terminal:first:${terminalId}`, archived: true };
  window = { ...window, agentType: "claude", session: { state: "shared" } };
  let refused = await api.post("/api/panel-state", terminalAction);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).errorCode, "shared_session_archive_required");
  window = { ...window, agentType: "codex", session: null, observation: { state: "running" } };
  refused = await api.post("/api/panel-state", terminalAction);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).errorCode, "terminal_running");
  window = { ...window, observation: { state: "exited" } };
  assert.equal((await api.post("/api/panel-state", terminalAction)).status, 200);
  assert.equal((await api.get("/api/panel-state")).terminals.items[terminalAction.key].archived, true);
});
