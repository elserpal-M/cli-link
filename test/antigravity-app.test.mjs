import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { antigravityAppClient, connectAntigravityApp, deliverAntigravityAppInbox, deliverAntigravityAppHook, getAntigravityAppConnection, listAntigravityAppConnections, disconnectAntigravityApp, saveAntigravityAppCatalog } from "../src/antigravity-app.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { createTask, getTask, registerAgent, sendMessage, readMessages, listAgents, claimTask, withProjectLock } from "../src/workflow.mjs";
import { deleteWork, previewWorkDeletion } from "../src/work-deletion.mjs";
import { parseAppConnectionArgs, runAppConnectionCommand } from "../scripts/connect-antigravity-app.mjs";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cli-link-app-"));
  t.after(async () => { assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); await rm(dir, { recursive: true, force: true }); });
  const root = path.join(dir, "store"); await mkdir(root);
  const conversationId = randomUUID(), project = "app", agentId = "agy-app-" + conversationId;
  const native = { id: conversationId, title: "App fixture", runState: "RUN_STATE_IDLE", archived: false, updateTime: "2026-11-28T00:00:00Z" };
  const sent = [], client = { readConversation: async () => ({ ...native }), send: async (id, text) => { sent.push({ id, text }); } };
  const input = { project, conversationId, enabled: true, expectedRevision: 0 };
  const deps = { env: { ANTIGRAVITY_CONVERSATION_ID: conversationId }, client, configurationDirectory: path.join(dir, "config") };
  const connect = () => connectAntigravityApp(root, input, deps);
  const deliver = () => deliverAntigravityAppInbox(root, { ...input, expectedRevision: 1 }, deps);
  const file = path.join(root, ".runtime/antigravity-app", project, agentId + ".json");
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  return { root, input, deps, conversationId, project, agentId, native, client, sent, connect, deliver, file };
}
const mail = f => sendMessage(f.root, { project: f.project, fromAgentId: "controller", toAgentId: f.agentId, kind: "question", body: "Please inspect the new result" });

test("App catalog reads only saved bindings and omits delivery bodies and private fields", async t => {
  const f = await fixture(t); await f.connect();
  await connectAntigravityApp(f.root, { ...f.input, project: "second" }, f.deps);
  const raw = JSON.parse(await readFile(f.file, "utf8"));
  raw.privateFixture = "private-sentinel"; raw.deliveries.secret = { body: "private-message" };
  await writeFile(f.file, JSON.stringify(raw));
  const all = await listAntigravityAppConnections(f.root);
  assert.equal(all.length, 2);
  assert.equal((await listAntigravityAppConnections(f.root, { project: f.project })).length, 1);
  assert.doesNotMatch(JSON.stringify(all), /private-sentinel|private-message|deliveries/);
  await assert.rejects(listAntigravityAppConnections(f.root, { project: "../escape" }), { code: "invalid_antigravity_connection" });
  assert.equal(f.sent.length, 0);
});

test("panel disconnection preserves tasks, unread messages and other project bindings", async t => {
  const f = await fixture(t); await f.connect();
  await connectAntigravityApp(f.root, { ...f.input, project: "second" }, f.deps);
  const task = await createTask(f.root, { project: f.project, taskId: "keep-work", title: "Keep task", goal: "Fixture", kind: "research", targetAgentId: f.agentId, maxAttempts: 1 });
  const message = await mail(f);
  await assert.rejects(disconnectAntigravityApp(f.root, { ...f.input, expectedRevision: 2 }), { code: "antigravity_connection_revision_conflict" });
  const result = await disconnectAntigravityApp(f.root, { ...f.input, expectedRevision: 1 });
  assert.equal(result.enabled, false); assert.equal(result.revision, 2);
  assert.equal((await getAntigravityAppConnection(f.root, { ...f.input, project: "second" })).enabled, true);
  const after = await getTask(f.root, f.project, task.id);
  assert.equal(after.revision, task.revision); assert.equal(after.attempts, task.attempts);
  assert.ok((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).some(row => row.id === message.id));
  await assert.rejects(f.deliver(), { code: "antigravity_connection_disabled" });
  assert.equal(f.sent.length, 0);
});

test("App panel API scopes reads, requires local control for disconnect and keeps read-only mode", async t => {
  const f = await fixture(t); await f.connect();
  const servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); } });
  const open = async readOnly => {
    const server = createDashboard({ root: f.root, project: f.project, readOnly,
      desktopWakeService: { monitor: () => null }, terminalService: { monitor: () => null }, diagnosticsService: {}, scheduleService: {},
      updateService: { getStatus: () => ({ configured: false }), close: async () => {} } });
    servers.push(server); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const url = await open(false), readonlyUrl = await open(true);
  const catalog = await (await fetch(url + "/api/antigravity-app")).json();
  assert.equal(catalog.connections[0].conversationId, f.conversationId);
  assert.match(catalog.connectCommand, /connect --root '.+' --project 'app'/);
  assert.equal((await (await fetch(url + "/api/antigravity-app?project=second")).json()).connections.length, 0);
  assert.equal((await fetch(url + "/api/antigravity-app?project=../bad")).status, 400);
  const body = JSON.stringify({ project: f.project, conversationId: f.conversationId, expectedRevision: 1 });
  const post = (base, token, extra = {}) => fetch(base + "/api/antigravity-app/disconnect", { method: "POST", headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token, ...extra }, body });
  assert.equal((await post(url, "wrong")).status, 403);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  assert.equal((await post(url, token, { Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await post(readonlyUrl, token)).status, 403);
  const configure = (base, auth, origin = base) => fetch(base + "/api/antigravity-app/configure", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": auth },
    body: JSON.stringify({ project: f.project, conversationId: f.conversationId, expectedRevision: 99, recover: true }) });
  assert.equal((await configure(url, "wrong")).status, 403);
  assert.equal((await configure(url, token, "https://outside.invalid")).status, 403);
  const readToken = (await (await fetch(readonlyUrl + "/api/session")).json()).controlToken;
  assert.equal((await configure(readonlyUrl, readToken)).status, 403);
  assert.equal((await configure(url, token)).status, 409);
  assert.equal((await post(url, token)).status, 200);
  assert.equal((await post(url, token)).status, 409);
  assert.equal((await (await fetch(url + "/api/antigravity-app")).json()).connections[0].enabled, false);
  assert.equal(f.sent.length, 0);
});

test("native client returns matching public metadata and keeps connection credentials private", async () => {
  const id = randomUUID(), calls = [], commands = [];
  const env = { ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:12345", ANTIGRAVITY_CSRF_TOKEN: "fixture-secret", ANTIGRAVITY_AGENTAPI_EXE: path.resolve("language_server.exe") };
  const client = antigravityAppClient(env, { fetch: async (url, options) => { calls.push({ url, options }); return {
    ok: true, json: async () => ({ id, annotations: { title: "Selected App" }, state: { runState: "RUN_STATE_IDLE", updateTime: "2026-11-28T00:00:00Z", summary: "private summary" }, secret: "private payload" }) }; },
    execute: async (...args) => { commands.push(args); return { stdout: "private output" }; } });
  const value = await client.readConversation(id);
  assert.equal(value.id, id); assert.equal(value.runState, "RUN_STATE_IDLE");
  assert.doesNotMatch(JSON.stringify(value), /private|fixture-secret/);
  assert.equal(calls[0].options.headers["x-antigravity-csrf-token"], "fixture-secret");
  assert.deepEqual(JSON.parse(calls[0].options.body), { conversationId: id });
  await client.send(id, "short IDs only");
  assert.deepEqual(commands[0][1], ["agentapi", "send-message", id, "short IDs only"]);
  assert.equal(commands[0][2].windowsHide, true);
  assert.throws(() => antigravityAppClient({ ...env, ANTIGRAVITY_LS_ADDRESS: "remote.example:443" }), { code: "antigravity_app_environment_required" });
  const bad = antigravityAppClient(env, { fetch: async () => ({ ok: true, json: async () => ({ id: randomUUID() }) }) });
  await assert.rejects(bad.readConversation(id), { code: "antigravity_conversation_mismatch" });
});

test("connect binds the current native chat with default-on autoReceive/autoWake, delivers recent unread mail once, and supports skipUnread", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, { project: f.project, agentId: f.agentId, agentType: "antigravity", runtime: "external", model: "kept-model" });
  const pending = await mail(f);
  await assert.rejects(connectAntigravityApp(f.root, f.input, { ...f.deps, env: { ANTIGRAVITY_CONVERSATION_ID: randomUUID() } }), { code: "antigravity_current_conversation_required" });
  const bound = await f.connect();
  assert.equal(bound.agentId, f.agentId); assert.equal(bound.revision, 1);
  assert.equal(bound.autoReceive, true); assert.equal(bound.autoWake, true);
  assert.equal((await f.deliver()).state, "sent"); assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].text.includes(pending.id));
  assert.equal((await f.deliver()).state, "empty"); assert.equal(f.sent.length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId }))[0].id, pending.id);
  assert.equal((await listAgents(f.root, f.project)).find(a => a.agentId === f.agentId).model, "kept-model");
  assert.doesNotMatch(await readFile(f.file, "utf8"), /CSRF|LS_ADDRESS|private|Please inspect/);
  await assert.rejects(f.connect(), { code: "antigravity_connection_revision_conflict" });
});

test("explicit delivery sends directed work once without claiming or acknowledging it", async t => {
  const f = await fixture(t); await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "work", title: "App work", goal: "Private task text", kind: "research", targetAgentId: f.agentId, replyToAgentId: "controller", maxAttempts: 1 });
  const message = await mail(f);
  const result = await f.deliver(); assert.equal(result.state, "sent"); assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, f.conversationId); assert.match(f.sent[0].text, /claim pending work once/);
  assert.doesNotMatch(f.sent[0].text, /Private task|Please inspect/);
  assert.equal((await getTask(f.root, f.project, task.id)).attempts, 0);
  assert.ok((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).some(m => m.id === message.id));
  assert.equal((await f.deliver()).state, "empty"); assert.equal(f.sent.length, 1);
});

test("working, cancelling, archived and changed native conversations do not receive a send", async t => {
  const f = await fixture(t); await f.connect(); await mail(f);
  for (const state of ["RUN_STATE_RUNNING", "RUN_STATE_CANCELLING", "RUN_STATE_WAITING_FOR_USER", "unknown"]) {
    f.native.runState = state; assert.equal((await f.deliver()).state, "waiting_for_app");
  }
  f.native.runState = "RUN_STATE_IDLE"; f.native.archived = true;
  assert.equal((await f.deliver()).state, "waiting_for_app"); f.native.archived = false;
  let reads = 0; f.client.readConversation = async () => ({ ...f.native, updateTime: ++reads === 1 ? "2026-11-28T00:00:00Z" : "2026-11-28T00:00:01Z" });
  assert.equal((await f.deliver()).state, "waiting_for_app"); assert.equal(f.sent.length, 0);
});

test("work claimed during native recheck is not sent as a fresh assignment", async t => {
  const f = await fixture(t); await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "race", title: "App work", goal: "Small fixture", kind: "research", targetAgentId: f.agentId, replyToAgentId: "controller", maxAttempts: 1 });
  let reads = 0;
  f.client.readConversation = async () => {
    if (++reads === 2) await claimTask(f.root, { project: f.project, taskId: task.id, agentId: f.agentId, expectedRevision: task.revision });
    return { ...f.native };
  };
  assert.equal((await f.deliver()).state, "empty");
  assert.equal(f.sent.length, 0); assert.equal((await getTask(f.root, f.project, task.id)).attempts, 1);
});

test("unknown send stays uncertain across calls without retry or ACK", async t => {
  const f = await fixture(t); await f.connect(); const message = await mail(f); let count = 0;
  f.client.send = async () => { count++; throw new Error("private transport error"); };
  assert.equal((await f.deliver()).state, "uncertain");
  assert.equal((await f.deliver()).state, "uncertain"); assert.equal(count, 1);
  assert.doesNotMatch(await readFile(f.file, "utf8"), /private transport/);
  assert.ok((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).some(m => m.id === message.id));
});

test("disable preserves receipts and prevents delivery", async t => {
  const f = await fixture(t); await f.connect(); await mail(f); await f.deliver();
  const before = JSON.parse(await readFile(f.file, "utf8"));
  await connectAntigravityApp(f.root, { ...f.input, expectedRevision: 1, enabled: false }, f.deps);
  const after = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual(after.deliveries, before.deliveries); assert.equal(after.revision, 2);
  await assert.rejects(f.deliver(), { code: "antigravity_connection_disabled" });
  assert.equal((await getAntigravityAppConnection(f.root, f.input)).enabled, false);
});

test("two project bindings cannot send into the same native App conversation concurrently", async t => {
  const f = await fixture(t); await f.connect(); await mail(f);
  const second = { ...f.input, project: "other" };
  await connectAntigravityApp(f.root, second, f.deps);
  await registerAgent(f.root, { project: "other", agentId: "controller", agentType: "codex", runtime: "desktop" });
  await sendMessage(f.root, { project: "other", fromAgentId: "controller", toAgentId: f.agentId, kind: "question", body: "Other group" });
  let releaseSend, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  f.client.send = async () => { entered(); await new Promise(resolve => { releaseSend = resolve; }); };
  const first = f.deliver(); await waiting;
  try {
    const result = await deliverAntigravityAppInbox(f.root, { ...second, expectedRevision: 1 }, f.deps);
    assert.equal(result.state, "waiting_for_app");
  } finally { releaseSend(); }
  assert.equal((await first).state, "sent");
});

test("deleting work before the App reservation suppresses its delivery", async t => {
  const f = await fixture(t); await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "delete-before-send", title: "App work", goal: "Small fixture", kind: "research", targetAgentId: f.agentId, maxAttempts: 1 });
  const target = { kind: "task", id: task.id }; let reads = 0;
  f.client.readConversation = async () => {
    if (++reads === 2) {
      const plan = await previewWorkDeletion(f.root, { project: f.project, target });
      await deleteWork(f.root, { project: f.project, target, requestId: "delete-before-send", token: plan.token });
    }
    return { ...f.native };
  };
  assert.equal((await f.deliver()).state, "empty"); assert.equal(f.sent.length, 0);
});

test("App sending and uncertain reservations block deletion until delivery is confirmed", async t => {
  for (const mode of ["sent", "uncertain"]) {
    const f = await fixture(t); await f.connect();
    const task = await createTask(f.root, { project: f.project, taskId: "work", title: "App work", goal: "Small fixture", kind: "research", targetAgentId: f.agentId, maxAttempts: 1 });
    const target = { kind: "task", id: task.id };
    f.client.send = async () => {
      const plan = await previewWorkDeletion(f.root, { project: f.project, target });
      assert.ok(plan.blockers.some(item => item.code === "work_delivery_unconfirmed"));
      await assert.rejects(deleteWork(f.root, { project: f.project, target, requestId: "delete-during-send", token: plan.token }), { code: "work_delete_blocked" });
      if (mode === "uncertain") throw new Error("unknown send");
    };
    assert.equal((await f.deliver()).state, mode);
    const plan = await previewWorkDeletion(f.root, { project: f.project, target });
    assert.equal(plan.blockers.some(item => item.code === "work_delivery_unconfirmed"), mode === "uncertain");
  }
});

test("an uncertain taskless App message does not block deleting unrelated work", async t => {
  const f = await fixture(t); await f.connect(); await mail(f);
  f.client.send = async () => { throw new Error("unknown send"); };
  assert.equal((await f.deliver()).state, "uncertain");
  const task = await createTask(f.root, { project: f.project, taskId: "message", title: "Unrelated", goal: "Small fixture" });
  const plan = await previewWorkDeletion(f.root, { project: f.project, target: { kind: "task", id: task.id } });
  assert.equal(plan.blockers.some(item => item.code === "work_delivery_unconfirmed"), false);
});

test("an observed idle App refreshes its expired heartbeat so the original agent can claim", async t => {
  const f = await fixture(t); await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "idle-app", title: "App work", goal: "Small fixture", kind: "research", targetAgentId: f.agentId, maxAttempts: 1 });
  await withProjectLock(f.root, f.project, state => { state.agents.find(a => a.agentId === f.agentId).lastSeenAt = "2020-01-01T00:00:00Z"; });
  const before = (await listAgents(f.root, f.project)).find(a => a.agentId === f.agentId);
  assert.equal(before.effectiveStatus, "unavailable");
  let claimed;
  f.client.send = async () => { claimed = await claimTask(f.root, { project: f.project, taskId: task.id, agentId: f.agentId, expectedRevision: task.revision }); };
  assert.equal((await f.deliver()).state, "sent");
  assert.equal(claimed.assignedAgentId, f.agentId); assert.equal(claimed.attempts, 1);
  const after = (await listAgents(f.root, f.project)).find(a => a.agentId === f.agentId);
  assert.equal(after.revision, before.revision); assert.equal(after.model, before.model); assert.deepEqual(after.channel, before.channel);
});

test("observing an App does not undo manual unavailability, degradation or cooldown", async t => {
  for (const fields of [{ status: "unavailable" }, { quality: "degraded" }, { cooldownUntil: "2999-01-01T00:00:00Z" }]) {
    const f = await fixture(t); await f.connect(); await mail(f);
    await withProjectLock(f.root, f.project, state => { Object.assign(state.agents.find(a => a.agentId === f.agentId), fields); });
    await assert.rejects(f.deliver(), { code: "antigravity_agent_unavailable" });
    assert.equal(f.sent.length, 0);
    const current = (await listAgents(f.root, f.project)).find(a => a.agentId === f.agentId);
    for (const [key, value] of Object.entries(fields)) assert.equal(current[key], value);
  }
});

test("App command arguments use explicit data roots and reject ambiguous or malformed options", () => {
  const env = { KELIVO_BRIDGE_ROOT: path.resolve("data"), ANTIGRAVITY_CONVERSATION_ID: randomUUID() };
  assert.deepEqual(parseAppConnectionArgs(["status", "--project", "app"], env), { action: "status", project: "app", root: env.KELIVO_BRIDGE_ROOT, conversationId: env.ANTIGRAVITY_CONVERSATION_ID });
  for (const args of [["connect"], ["status", "--project", "app", "--project", "other"], ["status", "--project", "app", "--revision", "-1"], ["status", "--project", "app", "--root", "relative"], ["status", "--project", "app", "--unexpected", "value"]]) {
    assert.throws(() => parseAppConnectionArgs(args, env), { code: "invalid_app_connection_arguments" });
  }
  assert.throws(() => parseAppConnectionArgs(["connect", "--project", "app"], {}), { code: "invalid_app_connection_arguments" });
  assert.equal(parseAppConnectionArgs(["--help"], {}).help, true);
});

test("ordinary App commands connect and disconnect the same chat without hand-written revisions", async t => {
  const f = await fixture(t);
  const args = ["--root", f.root, "--project", f.project];
  const first = await runAppConnectionCommand(["connect", ...args], f.deps);
  assert.equal(first.revision, 1); assert.equal(first.conversationId, f.conversationId);
  await mail(f);
  const refreshed = await runAppConnectionCommand(["connect", ...args], f.deps);
  assert.equal(refreshed.agentId, first.agentId); assert.equal(refreshed.revision, 2);
  assert.equal((await runAppConnectionCommand(["status", ...args], f.deps)).enabled, true);
  await assert.rejects(runAppConnectionCommand(["disconnect", ...args, "--revision", "1"], f.deps), { code: "antigravity_connection_revision_conflict" });
  assert.equal((await runAppConnectionCommand(["deliver", ...args], f.deps)).state, "sent");
  assert.equal(f.sent.length, 1);
  const stopped = await runAppConnectionCommand(["disconnect", ...args], f.deps);
  assert.equal(stopped.enabled, false); assert.equal(stopped.agentId, first.agentId);
  assert.equal((await listAgents(f.root, f.project)).filter(a => a.agentType === "antigravity").length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).length, 1);
});

test("original absolute BOM JSON requests still connect the native current chat", async t => {
  const f = await fixture(t), file = path.join(f.root, "CONNECT.json");
  await writeFile(file, "\uFEFF" + JSON.stringify({ action: "connect", root: f.root, project: f.project, enabled: true, expectedRevision: 0 }));
  assert.equal((await runAppConnectionCommand([file], f.deps)).agentId, f.agentId);
  assert.match((await runAppConnectionCommand(["--help"], {})).help, /connect --root PATH --project ID/);
});

test("App native-turn receipt defaults on, preserves unrelated hooks, delivers recent unread once, and honors explicit opt-out across reconnects", async t => {
  const f = await fixture(t);
  const hookFile = path.join(f.deps.configurationDirectory, "hooks.json");
  await mkdir(f.deps.configurationDirectory, { recursive: true });
  const other = { Stop: [{ command: "keep-my-hook" }] };
  await writeFile(hookFile, JSON.stringify({ other }));
  await connectAntigravityApp(f.root, { ...f.input, autoReceive: false, autoWake: false }, f.deps);
  const pending = await mail(f);
  const args = ["connect", "--root", f.root, "--project", f.project, "--auto-receive", "on"];
  const enabled = await runAppConnectionCommand(args, f.deps);
  assert.equal(enabled.autoReceive, true); assert.equal(enabled.autoWake, false); assert.equal(enabled.revision, 2);
  const hooks = JSON.parse(await readFile(hookFile, "utf8"));
  assert.deepEqual(hooks.other, other);
  const names = Object.keys(hooks).filter(name => name.startsWith("cli-link-app-inbox-"));
  assert.equal(names.length, 1);
  assert.deepEqual(Object.keys(hooks[names[0]]), ["PreInvocation", "PreToolUse", "Stop"]);
  assert.match(hooks[names[0]].Stop[0].command, /antigravity-app-hook\.mjs/);
  let emitted = 0;
  const deps = { ...f.deps, emit: async () => { emitted++; } };
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", { conversationId: f.conversationId }, deps)).state, "sent");
  assert.equal(emitted, 1);
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", { conversationId: f.conversationId }, deps)).state, "empty");
  assert.equal(emitted, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: f.agentId }))[0].id, pending.id);
  const off = await runAppConnectionCommand([...args.slice(0, -1), "off"], f.deps);
  assert.equal(off.autoReceive, false); assert.equal(off.enabled, true);
  // Plain reconnect without flags must preserve explicit autoReceive: false / autoWake: false.
  const reconnected = await runAppConnectionCommand(["connect", "--root", f.root, "--project", f.project], f.deps);
  assert.equal(reconnected.autoReceive, false); assert.equal(reconnected.autoWake, false);
  await mail(f);
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", { conversationId: f.conversationId }, deps)).state, "ignored");
  assert.equal(emitted, 1);
});

test("a live App Hook injects one compact notice without claiming work or acknowledging mail", async t => {
  const f = await fixture(t); f.input.autoReceive = true; await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "hook-work", title: "App work", goal: "Private task body", targetAgentId: f.agentId, replyToAgentId: "controller", maxAttempts: 1 });
  const message = await mail(f), outputs = [];
  f.native.runState = "RUN_STATE_RUNNING";
  const deps = { ...f.deps, emit: async output => { outputs.push(output); } };
  const event = { conversationId: f.conversationId };
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps)).state, "sent");
  const text = outputs[0].injectSteps[0].systemMessage.systemMessage;
  assert.match(text, /hook-work/); assert.doesNotMatch(text, /Private task body|Please inspect/);
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps)).state, "empty");
  assert.equal(outputs.length, 1); assert.equal(f.sent.length, 0);
  assert.equal((await getTask(f.root, f.project, task.id)).attempts, 0);
  assert.ok((await readMessages(f.root, { project: f.project, toAgentId: f.agentId })).some(row => row.id === message.id));
  f.native.runState = "RUN_STATE_IDLE";
  assert.equal((await f.deliver()).state, "empty");
});

test("only a fully idle normal Stop can continue; error, limits, cancellation and approval stay stopped", async t => {
  const f = await fixture(t); f.input.autoReceive = true; await f.connect(); await mail(f);
  const output = [], deps = { ...f.deps, emit: async value => { output.push(value); } };
  for (const reason of ["ERROR", "USER_CANCELED", "MAX_INVOCATIONS", "MAX_TOKEN_BUDGET_EXCEEDED", undefined]) {
    assert.equal((await deliverAntigravityAppHook(f.root, f.input, "Stop", { conversationId: f.conversationId, fullyIdle: true, terminationReason: reason }, deps)).state, "ignored");
  }
  for (const [name, event] of [["PreToolUse", {}], ["PostToolUse", {}], ["Stop", { fullyIdle: false, terminationReason: "NO_TOOL_CALL" }]]) {
    assert.equal((await deliverAntigravityAppHook(f.root, f.input, name, { conversationId: f.conversationId, ...event }, deps)).state, "ignored");
  }
  assert.equal(output.length, 0);
  f.native.runState = "RUN_STATE_RUNNING";
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "Stop", { conversationId: f.conversationId, fullyIdle: true, terminationReason: "NO_TOOL_CALL" }, deps)).state, "sent");
  assert.equal(output[0].decision, "continue"); assert.equal(f.sent.length, 0);
});

test("Hook receipt rejects other native identities, disconnect and explicit unavailability", async t => {
  const f = await fixture(t); f.input.autoReceive = true; await f.connect(); await mail(f);
  const outputs = [], deps = { ...f.deps, emit: async value => outputs.push(value) };
  const event = { conversationId: f.conversationId };
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", { conversationId: randomUUID() }, deps)).state, "ignored");
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, { ...deps, env: {} })).state, "ignored");
  f.client.readConversation = async () => { throw Error("Hooks have no Sidecar credentials"); };
  await withProjectLock(f.root, f.project, state => { state.agents.find(a => a.agentId === f.agentId).status = "unavailable"; });
  await assert.rejects(deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps), { code: "antigravity_agent_unavailable" });
  assert.equal(outputs.length, 0);
  await disconnectAntigravityApp(f.root, { ...f.input, expectedRevision: 1 });
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps)).state, "ignored");
});

test("an uncertain Hook output preserves its reservation and never repeats it", async t => {
  const f = await fixture(t); f.input.autoReceive = true; await f.connect();
  const task = await createTask(f.root, { project: f.project, taskId: "uncertain-hook", title: "Work", goal: "Fixture", targetAgentId: f.agentId, maxAttempts: 1 });
  let count = 0;
  const deps = { ...f.deps, emit: async () => {
    count++;
    const plan = await previewWorkDeletion(f.root, { project: f.project, target: { kind: "task", id: task.id } });
    assert.ok(plan.blockers.some(row => row.code === "work_delivery_unconfirmed"));
    throw Error("pipe closed with private data");
  } };
  const event = { conversationId: f.conversationId };
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps)).state, "uncertain");
  assert.equal((await deliverAntigravityAppHook(f.root, f.input, "PreInvocation", event, deps)).state, "uncertain");
  assert.equal(count, 1); assert.doesNotMatch(await readFile(f.file, "utf8"), /private data/);
  assert.equal((await f.deliver()).state, "uncertain");
});

test("a revision conflict or failed hook installation does not enable automatic receipt", async t => {
  const f = await fixture(t);
  await connectAntigravityApp(f.root, { ...f.input, autoReceive: false, autoWake: false }, f.deps);
  await assert.rejects(connectAntigravityApp(f.root, { ...f.input, autoReceive: true }, f.deps), { code: "antigravity_connection_revision_conflict" });
  await assert.rejects(readFile(path.join(f.deps.configurationDirectory, "hooks.json")), { code: "ENOENT" });
  await mkdir(f.deps.configurationDirectory, { recursive: true }); await writeFile(path.join(f.deps.configurationDirectory, "hooks.json"), "[]");
  await assert.rejects(connectAntigravityApp(f.root, { ...f.input, autoReceive: true, expectedRevision: 1 }, f.deps), { code: "invalid_antigravity_hooks_config" });
  assert.equal((await getAntigravityAppConnection(f.root, f.input)).autoReceive, false);
  for (const args of [["status", "--auto-receive", "on"], ["connect", "--auto-receive", "yes"], ["connect", "--auto-compact-tokens", "50000"]]) {
    assert.throws(() => parseAppConnectionArgs([...args, "--root", f.root, "--project", f.project], f.deps.env), { code: "invalid_app_connection_arguments" });
  }
  const parsedCustom = parseAppConnectionArgs(["connect", "--root", f.root, "--project", f.project, "--auto-compact-tokens", "320000"], f.deps.env);
  assert.equal(parsedCustom.autoCompactSource, "custom");
  assert.equal(parsedCustom.autoCompactTokens, 320000);
  const parsedOff = parseAppConnectionArgs(["connect", "--root", f.root, "--project", f.project, "--auto-compact-tokens", "off"], f.deps.env);
  assert.equal(parsedOff.autoCompactSource, "off");
  assert.equal(parsedOff.autoCompactTokens, null);
});

test("App settings endpoint enforces local controls, revisions and validation", async t => {
  const f = await fixture(t); await f.connect();
  const server = createDashboard({ root: f.root, project: f.project, readOnly: false,
    desktopWakeService: { monitor: () => null }, terminalService: { monitor: () => null }, diagnosticsService: {}, scheduleService: {},
    updateService: { getStatus: () => ({ configured: false }), close: async () => {} } });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + "/api/session")).json()).controlToken;
  const postSettings = body => fetch(base + "/api/antigravity-app/settings", {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token },
    body: JSON.stringify(body),
  });
  assert.equal((await postSettings({ expectedRevision: 0, autoCompactTokens: 50000 })).status, 400);
  assert.equal((await postSettings({ expectedRevision: 0, autoCompactTokens: 320000, autoCompactAllRecent: "yes" })).status, 400);
  const ok = await postSettings({ expectedRevision: 0, autoCompactTokens: 320000 });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { schemaVersion: 1, revision: 1, autoCompactTokens: 320000, autoCompactAllRecent: false });
  assert.equal((await postSettings({ expectedRevision: 0, autoCompactTokens: 300000 })).status, 409);
  const enableAll = await postSettings({ expectedRevision: 1, autoCompactTokens: 320000, autoCompactAllRecent: true });
  assert.equal(enableAll.status, 200);
  assert.deepEqual(await enableAll.json(), { schemaVersion: 1, revision: 2, autoCompactTokens: 320000, autoCompactAllRecent: true });

  // Recent catalog lists unconnected recent chats without duplicating connected ones
  const recentId = randomUUID();
  const nowIso = new Date().toISOString();
  await saveAntigravityAppCatalog(f.root, [
    { id: f.conversationId, title: "Connected chat", runState: "RUN_STATE_IDLE", updateTime: nowIso },
    { id: recentId, title: "Planning chat", runState: "RUN_STATE_IDLE", updateTime: nowIso },
  ]);
  const catalog = await (await fetch(base + "/api/antigravity-app")).json();
  assert.equal(catalog.appSettings.autoCompactTokens, 320000);
  assert.equal(catalog.appSettings.autoCompactAllRecent, true);
  assert.equal(catalog.connections[0].effectiveAutoCompactTokens, 320000);
  assert.equal(catalog.recentChats.length, 1);
  assert.equal(catalog.recentChats[0].conversationId, recentId);
  assert.equal(catalog.recentChats[0].title, "Planning chat");
  assert.equal(catalog.recentChats[0].effectiveAutoCompactTokens, 320000);

  // Project-scoped query omits global recentChats
  const scoped = await (await fetch(base + `/api/antigravity-app?project=${f.project}`)).json();
  assert.deepEqual(scoped.recentChats, []);

  // Per-chat endpoint supports custom/off/compactNow and enforces revisions and validation
  const postChat = body => fetch(base + "/api/antigravity-app/chat", {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token },
    body: JSON.stringify(body),
  });
  assert.equal((await postChat({ conversationId: "bad", expectedRevision: 0, compactNow: true })).status, 400);
  assert.equal((await postChat({ conversationId: recentId, expectedRevision: 0 })).status, 400);
  const chatOff = await postChat({ conversationId: recentId, expectedRevision: 0, autoCompactSource: "off", autoCompactTokens: null });
  assert.equal(chatOff.status, 200);
  const offBody = await chatOff.json();
  assert.equal(offBody.revision, 1);
  assert.equal(offBody.autoCompactSource, "off");
  assert.equal(offBody.effectiveAutoCompactTokens, null);
  assert.equal((await postChat({ conversationId: recentId, expectedRevision: 0, compactNow: true })).status, 409);
  const chatCustom = await postChat({ conversationId: recentId, expectedRevision: 1, autoCompactSource: "custom", autoCompactTokens: 250000, compactNow: true });
  assert.equal(chatCustom.status, 200);
  const customBody = await chatCustom.json();
  assert.equal(customBody.revision, 2);
  assert.equal(customBody.effectiveAutoCompactTokens, 250000);
  assert.equal(customBody.compaction.pending, true);
});
