import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { mkdtemp, mkdir, readFile, writeFile, rm, access, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTask, createWorkflow, listTasks, getTask, withProjectLock,
  sendMessage, waitForMessage, registerAgent, claimTask, updateTask } from "../src/workflow.mjs";
import { publishPacket, getPacket, listPackets, atomicWrite } from "../src/store.mjs";
import { previewWorkDeletion, deleteWork, listPendingWorkDeletions } from "../src/work-deletion.mjs";
import { configureDesktopWake, deliverDesktopResults } from "../src/desktop-wake.mjs";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t) {
  const prefix = path.join(os.tmpdir(), "cli-link-work-delete-");
  const root = await mkdtemp(prefix), project = "deletion";
  t.after(async () => {
    assert.ok(path.resolve(root).startsWith(path.resolve(prefix)));
    await rm(root, { recursive: true, force: true });
  });
  const f = { root, project, target: { kind: "task", id: "work" } };
  f.make = (extra = {}) => createTask(root, { project, taskId: "work", title: "Synthetic work", goal: "PRIVATE_WORK_BODY", ...extra });
  f.seed = operation => withProjectLock(root, project, operation);
  f.preview = () => previewWorkDeletion(root, { project, target: f.target });
  f.input = async (requestId = "delete-request") => ({ project, target: f.target, requestId, token: (await f.preview()).token });
  f.record = async (folder, id, value) => atomicWrite(path.join(root, project, folder, id + ".json"), JSON.stringify(value));
  return f;
}
const packet = (id, project, taskId) => ({ schemaVersion: 1, id, project, kind: "result", title: id,
  body: "PRIVATE_RESULT_BODY", createdAt: "2026-09-28T00:00:00.000Z", metadata: { taskId } });

test("deletes workflow, all results and messages in both stores; preserves files, sessions, inputs and other projects", async t => {
  const f = await fixture(t);
  const { implementation, review } = await createWorkflow(f.root, { project: f.project, workflowId: "flow",
    title: "Workflow", goal: "PRIVATE_WORK_BODY", cwd: f.root });
  f.target.id = implementation.id;
  const upstream = await publishPacket(f.root, { project: f.project, kind: "context", title: "Keep source", body: "KEEP", sender: "user" });
  await f.seed(state => {
    for (const task of state.tasks) {
      task.status = "completed";
      task.sourcePacketId = upstream.id;
      task.lastPacketId = task.id === implementation.id ? "result" : "review-result";
      state.packets.push(packet(task.lastPacketId, f.project, task.id));
    }
  });
  const notice = await sendMessage(f.root, { project: f.project, fromAgentId: "worker", taskId: review.id, body: "PRIVATE_NOTICE_BODY" });
  const stored = await getTask(f.root, f.project, implementation.id);
  await f.record("tasks", stored.id, stored);
  await f.record("messages", notice.id, notice);
  await f.record("packets", "old-result", packet("old-result", f.project, implementation.id));
  const kept = ["workspace/code.js", ".workspaces/tree/file.txt", ".runtime/session.json"];
  for (const name of kept) await atomicWrite(path.join(f.root, name), "KEEP");
  await createTask(f.root, { project: "other", taskId: stored.id, title: "Other", goal: "KEEP" });
  const plan = await f.preview();
  assert.equal(plan.tasks.length, 2); assert.equal(plan.packets.length, 3);
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE_|cwd|workspacePath/);
  const input = { project: f.project, target: f.target, requestId: "delete-workflow", token: plan.token };
  const deleted = await deleteWork(f.root, input);
  assert.equal(deleted.state, "deleted");
  assert.deepEqual(await listTasks(f.root, f.project), []);
  assert.deepEqual((await listPackets(f.root, f.project)).map(x => x.id), [upstream.id]);
  await assert.rejects(access(path.join(f.root, f.project, "tasks", stored.id + ".json")), { code: "ENOENT" });
  await assert.rejects(access(path.join(f.root, f.project, "packets/old-result.json")), { code: "ENOENT" });
  await assert.rejects(access(path.join(f.root, f.project, "messages", notice.id + ".json")), { code: "ENOENT" });
  assert.doesNotMatch(await readFile(path.join(f.root, f.project, "workflow-state.json"), "utf8"), /PRIVATE_/);
  for (const name of kept) assert.equal(await readFile(path.join(f.root, name), "utf8"), "KEEP");
  assert.equal((await getTask(f.root, "other", stored.id)).goal, "KEEP");
  assert.deepEqual(await deleteWork(f.root, input), deleted);
  await assert.rejects(deleteWork(f.root, { ...input, target: { kind: "task", id: "different" } }), { code: "work_delete_request_conflict" });
  await assert.rejects(createWorkflow(f.root, { project: f.project, workflowId: "flow", title: "New", goal: "new" }), { code: "work_deleted" });
});

test("late messages, packets, reused IDs and readers have explicit deleted outcomes", async t => {
  const f = await fixture(t);
  await f.make();
  const result = await publishPacket(f.root, { project: f.project, kind: "result", title: "Result", body: "body", metadata: { taskId: "work" } });
  const input = await f.input(); await deleteWork(f.root, input);
  await assert.rejects(f.make(), { code: "work_deleted" });
  await assert.rejects(getTask(f.root, f.project, "work"), { code: "work_deleted" });
  await assert.rejects(getPacket(f.root, f.project, result.id), { code: "work_deleted" });
  await assert.rejects(sendMessage(f.root, { project: f.project, taskId: "work", fromAgentId: "late", body: "late" }), { code: "work_deleted" });
  await assert.rejects(publishPacket(f.root, { project: f.project, kind: "review", title: "Late", body: "late", parentId: result.id }), { code: "work_deleted" });
  await assert.rejects(publishPacket(f.root, { project: f.project, kind: "result", title: "Late", body: "late", metadata: { taskId: "work" } }), { code: "work_deleted" });
  await assert.rejects(f.make({ taskId: "new", sourcePacketId: result.id }), { code: "work_deleted" });
  assert.deepEqual(await waitForMessage(f.root, { project: f.project, taskId: "work", toAgentId: "reader", timeoutMs: 0 }),
    { status: "task_deleted", messages: [], task: { id: "work", status: "deleted" } });
});

test("concurrent reference or content changes invalidate the reviewed deletion scope", async t => {
  const f = await fixture(t); await f.make();
  const input = await f.input();
  await f.seed(state => { state.tasks[0].goal = "Changed"; });
  await assert.rejects(deleteWork(f.root, input), { code: "work_delete_preview_changed" });
  const second = await f.input();
  await f.make({ taskId: "dependent" });
  await f.seed(state => { state.tasks.find(x => x.id === "dependent").dependsOnTaskId = "work"; });
  await assert.rejects(deleteWork(f.root, second), { code: "work_delete_preview_changed" });
  assert.ok((await f.preview()).blockers.some(x => x.code === "work_referenced"));
  assert.equal((await listTasks(f.root, f.project)).length, 2);
});

test("active tasks, review checks and live process leases cannot be deleted", async t => {
  for (const extra of [{ status: "in_progress" }, { status: "awaiting_review", settlement: { state: "checks_pending" } },
    { status: "completed", run: { runnerPid: process.pid } }]) {
    const f = await fixture(t); await f.make(); await f.seed(state => Object.assign(state.tasks[0], extra));
    const plan = await f.preview(); assert.ok(plan.blockers.length);
    await assert.rejects(deleteWork(f.root, { project: f.project, target: f.target, requestId: "active", token: plan.token }), { code: "work_delete_blocked" });
    assert.equal((await listTasks(f.root, f.project)).length, 1);
  }
});

test("unconfirmed reserved native windows block deletion without relying on stale activity", async t => {
  const f = await fixture(t); await f.make();
  const id = "11111111-1111-4111-8111-111111111111", agentId = "terminal-claude-" + id;
  await f.seed(state => { state.tasks[0].targetAgentId = agentId; });
  const record = { schemaVersion: 1, id, project: f.project, agentId, status: "launch_unknown",
    history: [], runnerPid: null, cliPid: null, launchTaskId: "work" };
  await atomicWrite(path.join(f.root, ".runtime/terminals", f.project, id + ".json"), JSON.stringify(record));
  const plan = await f.preview();
  assert.ok(plan.blockers.some(x => x.code === "work_terminal_reserved"));
  await assert.rejects(deleteWork(f.root, { project: f.project, target: f.target, requestId: "native", token: plan.token }), { code: "work_delete_blocked" });
});

test("cancelling a task keeps its live worker lease until execution has actually stopped", async t => {
  const f = await fixture(t); await f.make();
  await f.seed(state => Object.assign(state.tasks[0], { status: "in_progress", run: { runnerPid: process.pid, workerPid: process.pid } }));
  const cancelled = await updateTask(f.root, { project: f.project, taskId: "work", expectedRevision: 1, status: "cancelled" });
  assert.equal(cancelled.task.run.workerPid, process.pid);
  const plan = await f.preview();
  assert.ok(plan.blockers.some(x => x.code === "work_execution_active"));
  await assert.rejects(deleteWork(f.root, { project: f.project, target: f.target, requestId: "cancelled", token: plan.token }), { code: "work_delete_blocked" });
});

test("a held legacy file leaves a durable visible cleanup that retries after reload", async t => {
  const f = await fixture(t); await f.make();
  const old = packet("legacy", f.project, "work"); await f.record("packets", old.id, old);
  const input = await f.input();
  const original = fs.unlink;
  fs.unlink = async file => {
    if (file === path.join(f.root, f.project, "packets/legacy.json")) throw Object.assign(new Error("held"), { code: "EBUSY" });
    return original(file);
  };
  syncBuiltinESMExports();
  let result;
  try { result = await deleteWork(f.root, input); }
  finally { fs.unlink = original; syncBuiltinESMExports(); }
  assert.equal(result.state, "cleanup_pending");
  assert.equal((await listPendingWorkDeletions(f.root, f.project)).length, 1);
  assert.equal((await f.preview()).requestId, input.requestId);
  assert.deepEqual(await listPackets(f.root, f.project), [], "tombstone hides a body awaiting physical cleanup");
  await assert.rejects(getPacket(f.root, f.project, old.id), { code: "work_deleted" });
  await access(path.join(f.root, f.project, "packets/legacy.json"));
  assert.equal((await deleteWork(f.root, input)).state, "deleted");
  assert.deepEqual(await listPendingWorkDeletions(f.root, f.project), []);
  await assert.rejects(access(path.join(f.root, f.project, "packets/legacy.json")), { code: "ENOENT" });
});

test("a recovered cleanup receipt refuses a replaced file and resumes only for its exact identity", async t => {
  const f = await fixture(t); await f.make();
  const input = await f.input(), original = JSON.stringify(packet("legacy", f.project, "work"));
  const hash = value => createHash("sha256").update(value).digest("hex");
  await f.seed(state => {
    state.tasks = [];
    state.workDeletions = [{ ...input, fingerprint: hash(JSON.stringify({ project: f.project, target: input.target, token: input.token })),
      taskIds: ["work"], workflowIds: ["work"], packetIds: ["legacy"], messageIds: [],
      cleanup: [{ folder: "packets", id: "legacy", hash: hash(original) }], state: "cleanup_pending", deletedAt: "2026-09-28T00:00:00Z" }];
  });
  await f.record("packets", "legacy", { ...JSON.parse(original), body: "REPLACED" });
  await assert.rejects(deleteWork(f.root, input), { code: "work_cleanup_identity_changed" });
  assert.match(await readFile(path.join(f.root, f.project, "packets/legacy.json"), "utf8"), /REPLACED/);
  await writeFile(path.join(f.root, f.project, "packets/legacy.json"), original);
  assert.equal((await deleteWork(f.root, input)).state, "deleted");
});

test("duplicate packet identities and path traversal never cause cleanup", async t => {
  const f = await fixture(t); await f.make();
  await f.seed(state => state.packets.push(packet("duplicate", f.project, "work")));
  await f.record("packets", "duplicate", packet("duplicate", f.project, "work"));
  const plan = await f.preview();
  assert.ok(plan.blockers.some(x => x.code === "duplicate_work_identity"));
  await assert.rejects(deleteWork(f.root, { project: f.project, target: f.target, token: plan.token, requestId: "dup" }), { code: "work_delete_blocked" });
  await assert.rejects(previewWorkDeletion(f.root, { project: f.project, target: { kind: "task", id: "../outside" } }), { code: "invalid_work_target" });
});

test("standalone reports can be deleted but reports associated with any existing task cannot", async t => {
  const f = await fixture(t); await f.make();
  const kept = await publishPacket(f.root, { project: f.project, kind: "report", title: "Tied", body: "body", metadata: { taskId: "work" } });
  f.target = { kind: "packet", id: kept.id };
  assert.ok((await f.preview()).blockers.some(x => x.code === "work_referenced"));
  const free = await publishPacket(f.root, { project: f.project, kind: "report", title: "Free", body: "body" });
  f.target.id = free.id;
  assert.equal((await deleteWork(f.root, await f.input())).state, "deleted");
  assert.equal((await listTasks(f.root, f.project)).length, 1);
  assert.equal((await getPacket(f.root, f.project, kept.id)).title, "Tied");
});

test("legacy directories linked outside the project never delete their target files", async t => {
  const f = await fixture(t); await f.make();
  const outside = path.join(f.root, "keep-external");
  await mkdir(outside);
  await atomicWrite(path.join(outside, "outside.json"), JSON.stringify(packet("outside", f.project, "work")));
  await symlink(outside, path.join(f.root, f.project, "packets"), process.platform === "win32" ? "junction" : "dir");
  const input = await f.input();
  await assert.rejects(deleteWork(f.root, input), { code: "work_cleanup_identity_changed" });
  await access(path.join(outside, "outside.json"));
  assert.equal((await listTasks(f.root, f.project)).length, 1);
});

test("in-flight or uncertain Desktop deliveries block deletion, and a deleted pending result is never sent", async t => {
  const f = await fixture(t);
  for (const [agentId, agentType, runtime] of [["owner", "codex", "desktop"], ["worker", "claude", "external"]])
    await registerAgent(f.root, { project: f.project, agentId, agentType, runtime });
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "fixture", nodePath: "fixture", serverPath: "fixture" };
  let sends = 0, onRead = async () => {};
  const connectApp = async () => ({ readThread: async () => { await onRead(); return { id: context.threadId, state: "idle", title: "Fixture" }; },
    send: async () => { sends++; }, close: async () => {} });
  await configureDesktopWake(f.root, { project: f.project, agentId: "owner", enabled: true, expectedRevision: 0 }, { context, connectApp });
  const made = await f.make({ targetAgentId: "worker", replyToAgentId: "owner" });
  const claimed = await claimTask(f.root, { project: f.project, taskId: made.id, expectedRevision: made.revision, agentId: "worker" });
  await updateTask(f.root, { project: f.project, taskId: made.id, expectedRevision: claimed.revision, status: "completed", summary: "done" });
  const binding = path.join(f.root, ".runtime/desktop-wake", f.project, "owner.json");
  for (const state of ["sending", "uncertain"]) {
    const value = JSON.parse(await readFile(binding, "utf8"));
    value.deliveries["work:1:completed"] = { state };
    await atomicWrite(binding, JSON.stringify(value));
    const plan = await f.preview();
    assert.ok(plan.blockers.some(x => x.code === "work_delivery_unconfirmed"));
    await assert.rejects(deleteWork(f.root, { project: f.project, target: f.target, requestId: "wake", token: plan.token }), { code: "work_delete_blocked" });
  }
  const value = JSON.parse(await readFile(binding, "utf8")); value.deliveries = {};
  await atomicWrite(binding, JSON.stringify(value));
  let entered, resume;
  const atRead = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  onRead = async () => { entered(); await gate; };
  const delivery = deliverDesktopResults(f.root, { project: f.project, agentId: "owner" }, { connectApp, retryMs: 0 });
  await atRead;
  await deleteWork(f.root, await f.input());
  resume();
  await delivery;
  assert.equal(sends, 0);
});

test("HTTP deletion enforces origin, token, readonly, confirmation, project scope and retry identity", async t => {
  const f = await fixture(t); await f.make();
  await createTask(f.root, { project: "other", taskId: "work", title: "Other", goal: "KEEP" });
  const server = createDashboard({ root: f.root, project: f.project });
  const readonly = createDashboard({ root: f.root, project: f.project, readOnly: true });
  for (const item of [server, readonly]) {
    await new Promise(resolve => item.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => { item.closeAllConnections(); item.close(resolve); }));
  }
  const url = "http://127.0.0.1:" + server.address().port, ro = "http://127.0.0.1:" + readonly.address().port;
  const plan = await (await fetch(url + "/api/work/delete-preview?kind=task&id=work")).json();
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const body = { target: f.target, requestId: "http-delete", token: plan.token, confirmation: "DELETE_WORK" };
  const post = (base = url, extra = {}, headers = {}) => fetch(base + "/api/work/delete", {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token, ...headers },
    body: JSON.stringify({ ...body, ...extra }),
  });
  assert.equal((await post(url, {}, { Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await post(url, {}, { "X-Bridge-Token": "0".repeat(64) })).status, 403);
  assert.equal((await post(ro)).status, 403);
  assert.equal((await post(url, { confirmation: "" })).status, 400);
  assert.equal((await post(url, { path: "../outside" })).status, 400);
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  assert.equal((await getTask(f.root, "other", "work")).goal, "KEEP");
  assert.equal((await fetch(url + "/api/work/delete-preview?kind=task&id=work")).status, 410);
  assert.equal((await fetch(url + "/work-delete.js")).status, 200);
});
