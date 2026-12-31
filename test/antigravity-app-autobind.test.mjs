import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  configureAntigravityApp, disconnectAntigravityApp, ensureAntigravityAutoWakeBinding,
  getAntigravityAppConnection, listAntigravityAppConnections, saveAntigravityAppCatalog,
} from "../src/antigravity-app.mjs";
import { createAntigravityAppService } from "../src/antigravity-app-service.mjs";
import { getTask, readMessages, registerAgent, sendMessage, withProjectLock } from "../src/workflow.mjs";

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "app-autobind-"));
  const root = path.join(dir, "store"), home = path.join(dir, "home");
  await Promise.all([mkdir(root), mkdir(home)]);
  const project = "demo", conversationId = randomUUID(), agentId = "agy-app-" + conversationId;
  const identity = { project, conversationId };
  const agent = { project, agentId, agentType: "antigravity", runtime: "external" };
  const work = { title: "Fixture", goal: "Return a result", replyToAgentId: agentId };
  const native = { id: conversationId, title: "Fixture App", runState: "RUN_STATE_IDLE", updateTime: new Date().toISOString() };
  const deps = { watch: false, configurationDirectory: path.join(home, ".gemini", "config"),
    antigravityBrainDir: path.join(home, ".gemini", "antigravity", "brain") };
  const base = path.join(root, ".runtime", "antigravity-app");
  const raw = () => readFile(path.join(base, project, agentId + ".json"), "utf8");
  const record = async (name, contents) => {
    const logs = path.join(deps.antigravityBrainDir, conversationId, ".system_generated", "logs");
    await mkdir(logs, { recursive: true });
    await writeFile(path.join(logs, name), contents);
  };
  let client;
  t.after(async () => {
    await client?.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir()));
    await rm(dir, { recursive: true, force: true });
  });
  async function call(name, args) {
    if (!client) {
      client = new Client({ name: "autobind-fixture", version: "1.0.0" });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], cwd: root,
        env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: dir, TMP: dir, TMPDIR: dir,
          KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_AGENT_ID: "", CLI_LINK_CLIENT: "antigravity" } }));
    }
    const reply = await client.callTool({ name: "cli_link_" + name, arguments: { project, ...args } });
    assert.notEqual(reply.isError, true, reply.content[0].text);
    return reply.structuredContent.result;
  }
  return { root, base, identity, agent, work, native, deps, raw, record, call };
}

test("MCP registration binds once, skips historical IDs and an existing Sidecar wakes only for new mail", async t => {
  const f = await fixture(t), { project, agentId } = f.agent;
  await registerAgent(f.root, { project, agentId: "worker", agentType: "codex", runtime: "desktop" });
  await withProjectLock(f.root, project, state => {
    for (let i = 0; i < 105; i++) state.messages.push({ id: "old-" + i, project, fromAgentId: "worker", toAgentId: agentId,
      kind: "question", status: "unread", body: "Historical fixture", createdAt: new Date(Date.now() - (i ? 7 * 86400000 : 0)).toISOString() });
  });
  const sent = [];
  const service = createAntigravityAppService(f.root, { ...f.deps, client: {
    listConversations: async () => [f.native], readConversation: async () => f.native,
    readExecution: async () => ({ reason: "NO_TOOL_CALL" }), send: async (id, text) => sent.push({ id, text }),
  } });
  try {
    await service.tick();
    const agent = await f.call("register_agent", f.agent);
    assert.equal(agent.agentId, agentId);
    assert.deepEqual(agent.antigravityBinding, { state: "auto_bound", project, revision: 1, enabled: true, autoReceive: true, autoWake: true });
    const saved = await f.raw(), binding = JSON.parse(saved);
    assert.equal(binding.title, f.native.title);
    assert.equal(Object.values(binding.deliveries).filter(row => row.state === "historical").length, 105);
    assert.doesNotMatch(saved, /Historical fixture/);
    assert.match(await readFile(path.join(f.deps.configurationDirectory, "hooks.json"), "utf8"), /PreInvocation/);
    assert.match(await readFile(path.join(f.deps.configurationDirectory, "config.json"), "utf8"), /sidecars/);
    for (const name of ["register_agent", "create_task", "create_workflow"]) {
      const result = await f.call(name, name === "register_agent" ? f.agent : f.work);
      assert.equal(result.antigravityBinding.state, "already_bound");
      assert.equal(result.antigravityBinding.revision, 1);
    }
    assert.equal(await f.raw(), saved);
    await service.tick();
    assert.equal(sent.length, 0);
    const fresh = await sendMessage(f.root, { project, fromAgentId: "worker", toAgentId: agentId, kind: "question", body: "New fixture" });
    await service.tick(); await service.tick();
    assert.deepEqual(sent.map(item => item.id), [f.identity.conversationId]);
    assert.ok(sent[0].text.includes(fresh.id));
    assert.doesNotMatch(sent[0].text, /old-0/);
    assert.equal((await readMessages(f.root, { project, toAgentId: agentId, messageIds: ["old-0"] }))[0].status, "unread");
  } finally { await service.close(); }
});

for (const name of ["create_task", "create_workflow"]) {
  test(`MCP ${name} first binds a registered reply chat outside the recent catalog`, async t => {
    const f = await fixture(t);
    await registerAgent(f.root, f.agent);
    await f.record(name === "create_task" ? "transcript.jsonl" : "transcript_full.jsonl",
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 20 }) + "\n");
    const result = await f.call(name, { ...f.work, ...(name === "create_task" ? { targetAgentId: f.agent.agentId } : {}) });
    const task = result.implementation ?? result;
    assert.equal(result.antigravityBinding.state, "auto_bound");
    assert.equal(task.replyToAgentId, f.agent.agentId);
    const saved = await getTask(f.root, f.agent.project, task.id);
    assert.equal(saved.antigravityBinding, undefined);
    assert.equal((await getAntigravityAppConnection(f.root, f.identity)).revision, 1);
    assert.deepEqual(JSON.parse(await f.raw()).deliveries, {}, "the newly dispatched assignment is not historical");
  });
}

test("register and both dispatch paths respect disabled receipt, wake and disconnection", async t => {
  const f = await fixture(t);
  await saveAntigravityAppCatalog(f.root, [f.native]);
  await f.call("register_agent", f.agent);
  for (const [index, key] of ["autoReceive", "autoWake", "enabled"].entries()) {
    const input = { ...f.identity, expectedRevision: index + 1 };
    if (key === "enabled") await disconnectAntigravityApp(f.root, input);
    else await configureAntigravityApp(f.root, { ...input, autoReceive: true, autoWake: true, [key]: false }, f.deps);
    const before = await f.raw();
    for (const name of ["register_agent", "create_task", "create_workflow"]) {
      const result = await f.call(name, name === "register_agent" ? f.agent : f.work);
      assert.equal(result.antigravityBinding.state, "disabled");
      assert.equal(result.antigravityBinding[key], false);
    }
    assert.equal(await f.raw(), before);
  }
});

test("a different project gets a warning, not another binding, even if the original is disabled", async t => {
  const f = await fixture(t);
  await saveAntigravityAppCatalog(f.root, [f.native]);
  await f.call("register_agent", f.agent);
  for (const disabled of [false, true]) {
    if (disabled) await disconnectAntigravityApp(f.root, { ...f.identity, expectedRevision: 1 });
    const saved = await f.raw();
    for (const name of ["register_agent", "create_task", "create_workflow"]) {
      const result = await f.call(name, { ...(name === "register_agent" ? f.agent : f.work), project: "other" });
      assert.deepEqual(result.antigravityBinding, { state: "bound_other_project", boundProject: "demo", requestedProject: "other" });
    }
    assert.equal(await f.raw(), saved);
    assert.equal((await listAntigravityAppConnections(f.root)).length, 1);
  }
});

test("simultaneous first use in two projects creates exactly one binding", async t => {
  const f = await fixture(t);
  await saveAntigravityAppCatalog(f.root, [f.native]);
  const results = await Promise.all(["one", "two"].map(async project => {
    const agent = await registerAgent(f.root, { ...f.agent, project });
    return ensureAntigravityAutoWakeBinding(f.root, agent, f.deps);
  }));
  assert.deepEqual(results.map(row => row.state).sort(), ["auto_bound", "bound_other_project"]);
  const bindings = await listAntigravityAppConnections(f.root);
  assert.equal(bindings.length, 1);
  assert.equal(results.find(row => row.boundProject).boundProject, bindings[0].project);
});

test("registrations alone, empty recordings and non-App identities cannot create connections", async t => {
  const f = await fixture(t);
  const missing = await f.call("register_agent", { ...f.agent, agentId: "agy-app-" + randomUUID() });
  assert.deepEqual(missing.antigravityBinding, { state: "unavailable" });
  await f.record("transcript.jsonl", "");
  assert.deepEqual((await f.call("register_agent", f.agent)).antigravityBinding, { state: "unavailable" });
  assert.equal((await f.call("create_task", f.work)).antigravityBinding.state, "unavailable");
  await saveAntigravityAppCatalog(f.root, [f.native]);
  for (const agentId of ["terminal-antigravity-" + f.identity.conversationId, f.agent.agentId + "-other", "agy-app-invalid"]) {
    assert.equal((await f.call("register_agent", { ...f.agent, agentId })).antigravityBinding, undefined);
    assert.equal((await f.call("create_task", { ...f.work, replyToAgentId: agentId })).antigravityBinding, undefined);
  }
  assert.equal((await f.call("register_agent", { ...f.agent, agentType: "codex", runtime: "desktop" })).antigravityBinding, undefined);
  assert.equal((await f.call("create_workflow", f.work)).antigravityBinding, undefined);
  assert.deepEqual(await listAntigravityAppConnections(f.root), []);
});

test("saved preferences are not evidence and inactive chats cannot bind from stale local records", async t => {
  const f = await fixture(t);
  await registerAgent(f.root, f.agent);
  const chats = path.join(f.base, "chats");
  await mkdir(chats, { recursive: true });
  const save = lifecycle => writeFile(path.join(chats, f.identity.conversationId + ".json"),
    JSON.stringify({ conversationId: f.identity.conversationId, autoCompactSource: "custom", lifecycle }));
  const ensure = () => ensureAntigravityAutoWakeBinding(f.root, f.agent, f.deps);
  await save(null);
  assert.deepEqual(await ensure(), { state: "unavailable" });
  await f.record("transcript.jsonl", JSON.stringify({ type: "CHECKPOINT", step_index: 1 }));
  await saveAntigravityAppCatalog(f.root, [f.native]);
  for (const state of ["archived", "deleted"]) {
    await save({ state, checkedAt: new Date().toISOString() });
    assert.deepEqual(await ensure(), { state: "unavailable" });
  }
  assert.deepEqual(await listAntigravityAppConnections(f.root), []);
});

test("App discovery and installation errors leave successful MCP mutations intact", async t => {
  const f = await fixture(t);
  await mkdir(f.base, { recursive: true });
  await writeFile(path.join(f.base, "catalog.json"), "invalid fixture");
  const result = await f.call("register_agent", f.agent);
  assert.deepEqual(result.antigravityBinding, { state: "unavailable" });
  await writeFile(path.join(f.base, "catalog.json"), "{}");
  await saveAntigravityAppCatalog(f.root, [f.native]);
  await mkdir(f.deps.configurationDirectory, { recursive: true });
  await writeFile(path.join(f.deps.configurationDirectory, "hooks.json"), "[]");
  for (const name of ["create_task", "create_workflow"]) {
    const value = await f.call(name, f.work);
    assert.deepEqual(value.antigravityBinding, { state: "unavailable" });
    const task = value.implementation ?? value;
    assert.equal((await getTask(f.root, task.project, task.id)).status, "pending");
  }
  assert.equal(await getAntigravityAppConnection(f.root, f.identity), null);
});
