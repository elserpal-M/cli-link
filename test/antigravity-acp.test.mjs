import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AntigravityAcpClient, startAntigravityAcp } from "../src/antigravity-acp.mjs";
import { antigravityMcpServer, dispatchAntigravityTask, continueAntigravityTask } from "../src/antigravity-tasks.mjs";
import { claimTask, createTask, getTask, readMessages, registerAgent, updateTask, addTaskInstruction, receiveTaskInstructions, saveTaskCheckpoint } from "../src/workflow.mjs";

const sessionId = "00000000-1111-2222-3333-444444444444";
const cwd = path.resolve("fixture-workspace");
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { handler, capabilities = { loadSession: true }, ...options } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 200;
  const requests = [];
  const reply = (id, result) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const notify = update => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }) + "\n");
  child.stdin = new Writable({ write(bytes, encoding, done) {
    const message = JSON.parse(bytes.toString()); requests.push(message);
    if (handler?.(message, { child, reply, notify }) !== true) {
      if (message.method === "initialize") reply(message.id, { protocolVersion: 1, agentCapabilities: capabilities, authMethods: [{ id: "gemini-api-key" }], agentInfo: { version: "fixture" } });
      if (message.method === "authenticate") reply(message.id, {});
      if (["session/resume", "session/load"].includes(message.method)) {
        if (message.method === "session/load") notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old transcript" } });
        reply(message.id, { sessionId, models: { currentModelId: "first", availableModels: [{ modelId: "first", name: "First" }, { modelId: "chosen", name: "Chosen Model" }] }, modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] } });
      }
      if (["session/set_model", "session/set_mode"].includes(message.method)) reply(message.id, {});
    }
    done();
  } });
  child.stdin.on("finish", () => { child.stdout.end(); child.emit("close", 0, null); });
  child.kill = () => { child.emit("close", null, "SIGTERM"); return true; };
  const client = new AntigravityAcpClient(child, options);
  t.after(() => client.close());
  return { client, child, requests, reply, notify };
}

test("ACP loads the exact session, resolves a saved model label, and suppresses replay/thoughts", async t => {
  const texts = [], events = [];
  const f = fixture(t, { onText: value => texts.push(value), onEvent: value => events.push(value) });
  const loaded = await f.client.load({ sessionId, cwd, model: "Chosen Model", mode: "plan" });
  assert.equal(loaded.sessionId, sessionId); assert.equal(loaded.model, "chosen"); assert.equal(loaded.mode, "plan");
  assert.deepEqual(f.requests[0].params.clientCapabilities, {});
  assert.equal(f.requests.find(item => item.method === "session/set_model").params.modelId, "chosen");
  f.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "private thought" } });
  f.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "public answer" } });
  f.notify({ sessionUpdate: "tool_call", toolCallId: "x", kind: "read", status: "completed", rawInput: { secret: "private" }, content: ["private tool output"] });
  assert.deepEqual(texts, ["public answer"]);
  assert.deepEqual(events, [{ type: "tool_call", toolCallId: "x", kind: "read", status: "completed" }]);
  await assert.rejects(f.client.load({ sessionId, cwd }), { code: "agy_session_loaded" });
});

test("ACP selects the advertised reconnect method and preserves the workspace, MCP servers and model choice", async t => {
  const mcpServers = [{ name: "fixture", command: "node", args: ["fixture.mjs"], env: [] }];
  for (const [capabilities, method] of [
    [{ loadSession: true, sessionCapabilities: { resume: {} } }, "session/resume"],
    [{ sessionCapabilities: { resume: {} } }, "session/resume"],
    [{ loadSession: true, sessionCapabilities: {} }, "session/load"],
  ]) {
    const f = fixture(t, { capabilities });
    const loaded = await f.client.load({ sessionId, cwd, mcpServers, model: "Chosen Model" });
    assert.equal(loaded.model, "chosen");
    assert.deepEqual(f.requests.map(request => request.method), ["initialize", method, "session/set_model"]);
    assert.deepEqual(f.requests[1].params, { sessionId, cwd, mcpServers });
  }
  const f = fixture(t, { capabilities: {} });
  await assert.rejects(f.client.load({ sessionId, cwd }), { code: "agy_resume_unsupported" });
  assert.deepEqual(f.requests.map(request => request.method), ["initialize"]);
});

test("a rejected resume preserves the original error without replaying or creating a session", async t => {
  const f = fixture(t, { capabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, handler(message, { child }) {
    if (message.method !== "session/resume") return false;
    child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32002 } }) + "\n");
    return true;
  } });
  await assert.rejects(f.client.load({ sessionId, cwd }), { code: "agy_rpc_error", rpcCode: -32002 });
  await assert.rejects(f.client.prompt("do not send"), { code: "agy_session_missing" });
  assert.deepEqual(f.requests.map(request => request.method), ["initialize", "session/resume"]);
});

test("a confirmed resume can load missing selectors from the same session", async t => {
  const capabilities = { loadSession: true, sessionCapabilities: { resume: {} } };
  for (const response of [{}, { models: { currentModelId: "first", availableModels: [] } }]) {
    const f = fixture(t, { capabilities, handler(msg, { reply }) {
      if (msg.method !== "session/resume") return false;
      reply(msg.id, response); return true;
    } });
    const result = await f.client.load({ sessionId, cwd, preferDefaultMode: true });
    assert.equal(result.models.length, 2); assert.equal(result.mode, "default");
    assert.deepEqual(f.requests.map(request => request.method), ["initialize", "session/resume", "session/load"]);
    assert.deepEqual(f.requests[1].params, f.requests[2].params);
  }
  const f = fixture(t, { capabilities, handler(msg, { reply }) {
    if (msg.method !== "session/resume") return false;
    reply(msg.id, { sessionId: "other" }); return true;
  } });
  await assert.rejects(f.client.load({ sessionId, cwd }), { code: "agy_session_mismatch" });
  assert.deepEqual(f.requests.map(request => request.method), ["initialize", "session/resume"]);
});

test("resume-only dispatch requires confirmation of the default permission mode", async t => {
  const f = fixture(t, { capabilities: { sessionCapabilities: { resume: {} } }, handler(msg, { reply }) {
    if (msg.method !== "session/resume") return false;
    reply(msg.id, { sessionId }); return true;
  } });
  await assert.rejects(f.client.load({ sessionId, cwd, preferDefaultMode: true }), { code: "agy_mode_unavailable" });
  await assert.rejects(f.client.prompt("do not send"), { code: "agy_session_missing" });
  assert.deepEqual(f.requests.map(request => request.method), ["initialize", "session/resume"]);
});

for (const method of ["session/load", "session/resume"]) {
  test(`account login for ${method} is interactive only on demand and reuses a cached login`, async t => {
    let signedIn = false;
    const handler = (msg, { child, reply }) => {
      if (msg.method === "initialize") {
        const capabilities = method === "session/resume" ? { sessionCapabilities: { resume: {} } } : { loadSession: true };
        reply(msg.id, { protocolVersion: 1, agentCapabilities: capabilities, authMethods: [{ id: "oauth-personal" }] });
      } else if (msg.method === method && !signedIn) {
        child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }) + "\n");
      } else if (msg.method === "authenticate") {
        assert.equal(msg.params.methodId, "oauth-personal"); signedIn = true; reply(msg.id, {});
      } else return false;
      return true;
    };
    const args = { sessionId, cwd, authMethod: "oauth-personal" };
    const waiting = fixture(t, { handler });
    await assert.rejects(waiting.client.load(args), { code: "agy_sign_in_required" });
    assert.deepEqual(waiting.requests.map(x => x.method), ["initialize", method]);
    const login = fixture(t, { handler });
    assert.equal((await login.client.load({ ...args, interactiveLogin: true })).model, "first");
    assert.deepEqual(login.requests.map(x => x.method), ["initialize", method, "authenticate", method]);
    const resumed = fixture(t, { handler });
    assert.equal((await resumed.client.load(args)).models.length, 2);
    assert.deepEqual(resumed.requests.map(x => x.method), ["initialize", method]);
  });
}

test("ACP selects from the session's grouped config options and accepts updated model catalogs", async t => {
  const events = [], options = currentValue => [{ id: "agent.models", category: "model", type: "select", currentValue,
    options: [{ group: "available", options: [{ value: "m1", name: "First" }, { value: "m2", name: "Second" }] }] }];
  const f = fixture(t, { onEvent: event => events.push(event), handler(msg, { reply, notify }) {
    if (msg.method === "session/load") {
      notify({ sessionUpdate: "config_option_update", configOptions: options("m1") }); reply(msg.id, { sessionId }); return true;
    }
    if (msg.method === "session/set_config_option") {
      assert.deepEqual(msg.params, { sessionId, configId: "agent.models", value: "m2" });
      reply(msg.id, { configOptions: options("m2") }); return true;
    }
  } });
  const loaded = await f.client.load({ sessionId, cwd, model: "Second", preferDefaultMode: true });
  assert.equal(loaded.model, "m2"); assert.deepEqual(loaded.models.map(x => x.id), ["m1", "m2"]);
  f.notify({ sessionUpdate: "config_option_update", configOptions: options("m1") });
  assert.equal(f.client.model, "m1"); assert.equal(events.at(-1).model, "m1");
  assert.equal(f.requests.some(x => x.method === "session/prompt" || x.method === "session/set_model"), false);
});

test("dispatch does not inherit an elevated mode when the requested default is unavailable", async t => {
  const f = fixture(t, { handler(msg, { reply }) {
    if (msg.method !== "session/load") return false;
    reply(msg.id, { sessionId, modes: { currentModeId: "bypassPermissions", availableModes: [{ id: "bypassPermissions" }] } });
    return true;
  } });
  await assert.rejects(f.client.load({ sessionId, cwd, preferDefaultMode: true }), { code: "agy_mode_unavailable" });
  assert.equal(f.requests.some(msg => msg.method === "session/prompt"), false);
});

test("an unsupported model or a different returned conversation prevents prompting", async t => {
  const f = fixture(t);
  await assert.rejects(f.client.load({ sessionId, cwd, model: "unknown" }), { code: "agy_model_unavailable" });
  assert.equal(f.requests.some(item => item.method === "session/prompt"), false);
  const g = fixture(t, { handler(message, { reply }) {
    if (message.method === "session/load") { reply(message.id, { sessionId: "different" }); return true; }
  } });
  await assert.rejects(g.client.load({ sessionId, cwd }), { code: "agy_session_mismatch" });
  await assert.rejects(g.client.prompt("must not send"), { code: "agy_session_missing" });
});

test("permissions use only advertised choices; absent handlers deny and foreign sessions cannot execute", async t => {
  for (const choice of [undefined, "invented", "allow-once"]) {
    const f = fixture(t, { onPermission: choice === undefined ? undefined : async () => choice });
    await f.client.load({ sessionId, cwd });
    const turn = f.client.prompt("one task");
    const prompt = f.requests.find(item => item.method === "session/prompt");
    for (const [id, target] of [[70, sessionId], [71, "other"]]) {
      f.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: target,
        toolCall: { toolCallId: "tool" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }] } }) + "\n");
    }
    await tick();
    assert.equal(f.requests.find(item => item.id === 70 && item.result).result.outcome.outcome, choice === "allow-once" ? "selected" : "cancelled");
    assert.equal(f.requests.find(item => item.id === 71 && item.result).result.outcome.outcome, "cancelled");
    f.reply(prompt.id, { stopReason: "end_turn" }); await turn;
  }
});

test("cancelling a permission wait cancels the native turn without resending or accepting a late approval", async t => {
  let lateApproval;
  const f = fixture(t, { onPermission: () => new Promise(resolve => { lateApproval = resolve; }), handler(message, { reply }) {
    if (message.method === "session/cancel") {
      const prompt = f.requests.find(item => item.method === "session/prompt");
      reply(prompt.id, { stopReason: "cancelled" }); return true;
    }
  } });
  await f.client.load({ sessionId, cwd });
  const controller = new AbortController();
  const turn = f.client.prompt("bounded task", { signal: controller.signal });
  await assert.rejects(f.client.prompt("duplicate"), { code: "agy_turn_busy" });
  f.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 90, method: "session/request_permission", params: {
    sessionId, options: [{ optionId: "allow", kind: "allow_once" }], toolCall: { toolCallId: "tool" } } }) + "\n");
  await tick(); controller.abort();
  assert.equal((await turn).stopReason, "cancelled");
  lateApproval("allow"); await tick();
  assert.deepEqual(f.requests.find(item => item.id === 90 && item.result).result, { outcome: { outcome: "cancelled" } });
  assert.equal(f.requests.filter(item => item.method === "session/prompt").length, 1);
});

test("protocol/process failures reject active work and never retry the model implicitly", async t => {
  const f = fixture(t);
  await f.client.load({ sessionId, cwd });
  const turn = f.client.prompt("task");
  f.child.emit("close", 1, null);
  await assert.rejects(turn, { code: "agy_connection_closed" });
  await assert.rejects(f.client.prompt("again"), { code: "agy_connection_closed" });
  assert.equal(f.requests.filter(item => item.method === "session/prompt").length, 1);
});

test("launch keeps credentials out of arguments and keeps permission approval inside ACP", async t => {
  const f = fixture(t); let invocation;
  const client = startAntigravityAcp({ executable: path.resolve("agy.exe"), cwd,
    env: { GEMINI_API_KEY: "synthetic-secret" }, geminiDir: path.resolve("managed-auth") }, {
    spawn(command, args, options) { invocation = { command, args, options }; return f.child; },
  });
  t.after(() => client.close());
  assert.doesNotMatch(JSON.stringify(invocation.args), /synthetic-secret|dangerously-skip/);
  assert.equal(invocation.options.env.GEMINI_API_KEY, "synthetic-secret");
  assert.equal(invocation.options.windowsHide, true);
  assert.throws(() => startAntigravityAcp({ executable: path.resolve("agy.exe"), cwd, settings: { modelProvider: "gemini" } }), { code: "agy_acp_settings_unsupported" });
});

test("explicit API authentication precedes loading and never falls back to cached login", async t => {
  const f = fixture(t);
  const loaded = await f.client.load({ sessionId, cwd, authMethod: "gemini-api-key" });
  assert.equal(loaded.authMethod, "gemini-api-key");
  assert.deepEqual(f.requests.slice(0, 3).map(item => item.method), ["initialize", "authenticate", "session/load"]);
  const g = fixture(t, { handler(message, { child }) {
    if (message.method === "authenticate") {
      child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000 } }) + "\n"); return true;
    }
  } });
  await assert.rejects(g.client.load({ sessionId, cwd, authMethod: "gemini-api-key" }), { code: "agy_rpc_error" });
  assert.equal(g.requests.some(item => item.method === "session/load"), false);
  await assert.rejects(g.client.prompt("do not send"), { code: "agy_session_missing" });
});

test("unavailable authentication cannot load or prompt", async t => {
  const f = fixture(t);
  await assert.rejects(f.client.load({ sessionId, cwd, authMethod: "missing" }), { code: "agy_auth_unavailable" });
  assert.equal(f.requests.some(item => item.method === "session/load"), false);
});

async function workflowFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-agy-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await registerAgent(root, { project: "demo", agentId: "controller", agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project: "demo", agentId: "agy", agentType: "antigravity", runtime: "external", model: "fixture",
    channel: { id: "agy-only", name: "Fixture", agentType: "antigravity", host: "example.invalid", model: "fixture", protocol: "gemini" } });
  const task = await createTask(root, { project: "demo", taskId: "dispatch", kind: "research", title: "Fixture task", goal: "One result",
    cwd, workspaceMode: "shared", targetAgentId: "agy", replyToAgentId: "controller", maxAttempts: 1 });
  return { root, task };
}

test("dispatch preserves one task/attempt and reads the real packet and directed receipt", async t => {
  const { root, task } = await workflowFixture(t);
  const session = { cwd, sessionId, async prompt(prompt) {
    assert.match(prompt, /cli_link_get_task/); assert.match(prompt, /cli_link_update_task/);
    const claim = await claimTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision });
    await updateTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision, status: "completed",
      sender: "antigravity", summary: "Fixture result", verification: "Synthetic protocol test" });
    return { stopReason: "end_turn" };
  } };
  const result = await dispatchAntigravityTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision, session });
  assert.equal(result.completed, true); assert.equal(result.task.attempts, 1); assert.equal(result.task.maxAttempts, 1);
  assert.equal(result.packet.sender, "antigravity"); assert.equal(result.packet.metadata.execution.channel.protocol, "gemini");
  const receipts = await readMessages(root, { project: "demo", toAgentId: "controller", taskId: task.id });
  assert.equal(receipts.filter(item => item.taskStatus === "completed").length, 1);
  assert.equal(receipts.find(item => item.taskStatus === "completed").packetId, result.packet.id);
  await assert.rejects(dispatchAntigravityTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision, session }), { code: "agy_task_unavailable" });
});

test("a model saying done without a task report is not completion; wrong target/workspace is not dispatched", async t => {
  const { root, task } = await workflowFixture(t); let calls = 0;
  const session = { cwd, sessionId, async prompt() { calls++; return { stopReason: "end_turn", text: "done" }; } };
  const input = { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision, session };
  const result = await dispatchAntigravityTask(root, input);
  assert.equal(result.completed, false); assert.equal(result.reported, false); assert.equal(result.task.attempts, 0);
  await assert.rejects(dispatchAntigravityTask(root, { ...input, agentId: "other" }), { code: "agy_task_unavailable" });
  await assert.rejects(dispatchAntigravityTask(root, { ...input, session: { ...session, cwd: path.resolve("elsewhere") } }), { code: "agy_task_unavailable" });
  assert.equal(calls, 1); assert.equal((await getTask(root, "demo", task.id)).attempts, 0);
  const config = antigravityMcpServer(root, { project: "demo", agentId: "agy" });
  assert.equal(config.name, "cli_link");
  assert.equal(config.env.find(item => item.name === "KELIVO_BRIDGE_AGENT_ID").value, "agy");
  assert.equal(config.env.some(item => /KEY|TOKEN|TERMINAL|RUN_ID/.test(item.name)), false);
});

test("continuation reads its checkpoint and queued instruction without claiming another attempt", async t => {
  const { root, task } = await workflowFixture(t);
  const claim = await claimTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: task.revision });
  await saveTaskCheckpoint(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision,
    attempt: 1, summary: "First part finished; retain marker A." });
  await addTaskInstruction(root, { project: "demo", taskId: task.id, expectedRevision: claim.revision,
    requestId: "second-part", body: "Include marker B and finish.", preserveAttemptBudget: true });
  const session = { cwd, sessionId, async prompt(prompt) {
    assert.ok(prompt.includes(task.id)); assert.match(prompt, /attempt 1, revision 2 \(already claimed\)/);
    const current = await getTask(root, "demo", task.id);
    assert.match(current.checkpoint.summary, /marker A/);
    await receiveTaskInstructions(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision,
      expectedAttempt: 1, instructionIds: ["second-part"] });
    await updateTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision,
      status: "completed", sender: "antigravity", summary: "A and B", verification: "Synthetic continuation" });
    return { stopReason: "end_turn" };
  } };
  await assert.rejects(continueAntigravityTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision,
    expectedAttempt: 2, session }), { code: "agy_task_unavailable" });
  const result = await continueAntigravityTask(root, { project: "demo", taskId: task.id, agentId: "agy", expectedRevision: claim.revision,
    expectedAttempt: 1, session });
  assert.equal(result.completed, true);
  assert.equal(result.task.attempts, 1); assert.equal(result.task.maxAttempts, 1);
  assert.equal(result.task.execution.startedAt, claim.execution.startedAt);
  assert.equal(result.task.instructions[0].status, "received");
  const receipts = await readMessages(root, { project: "demo", toAgentId: "controller", taskId: task.id });
  assert.equal(receipts.filter(item => item.taskStatus === "completed").length, 1);
});
