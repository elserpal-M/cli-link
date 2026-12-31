import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { configureAntigravityApp, deliverAntigravityAppInbox } from "../src/antigravity-app.mjs";
import { createAntigravityAppService } from "../src/antigravity-app-service.mjs";
import { invalidateWorkflowProjections } from "../src/workflow.mjs";

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agy-workflow-reads-"));
  const root = path.join(directory, "store"), project = "app", conversationId = randomUUID(), agentId = `agy-app-${conversationId}`;
  const file = path.join(root, project, "workflow-state.json");
  const bindingFile = path.join(root, ".runtime/antigravity-app", project, agentId + ".json");
  const identity = { project, conversationId };
  const stamp = new Date().toISOString();
  const state = { schemaVersion: 2, revision: 1, agents: [{ agentId, project, runtime: "external", agentType: "antigravity",
    status: "available", quality: "normal", lastSeenAt: stamp, revision: 1 }], tasks: [], messages: [],
    packets: Array.from({ length: 80 }, (_, i) => ({ id: `old-${i}`, body: "Synthetic private report ".repeat(1000) })) };
  const binding = { schemaVersion: 1, ...identity, agentId, enabled: true, autoReceive: false, autoWake: false,
    recover: true, revision: 1, deliveries: {}, recovery: { state: "watching" } };
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.mkdir(path.dirname(bindingFile), { recursive: true });
  await fs.writeFile(file, JSON.stringify(state)); await fs.writeFile(bindingFile, JSON.stringify(binding));
  const read = fs.readFile;
  const f = { directory, root, project, identity, agentId, file, bindingFile, state, binding,
    reads: 0, decodedSizes: [], nativeReads: 0, sends: [], service: null };
  const client = { readConversation: async () => { f.nativeReads++; return { id: conversationId, title: "Synthetic App",
    archived: false, runState: "RUN_STATE_IDLE", updateTime: stamp }; },
    readExecution: async () => ({ reason: "NO_TOOL_CALL" }), send: async (id, text) => { f.sends.push({ id, text }); } };
  f.deps = { client, watch: false, configurationDirectory: path.join(directory, "config") };
  f.message = (id, fields = {}) => ({ id, fromAgentId: "controller", toAgentId: agentId, kind: "question", status: "unread",
    createdAt: stamp, body: "Synthetic private message", ...fields });
  fs.readFile = async (name, ...args) => {
    const bytes = await read(name, ...args);
    if (path.resolve(String(name)) === file) {
      f.reads++;
      if (Buffer.isBuffer(bytes)) {
        const toString = bytes.toString;
        bytes.toString = function (...args) { f.decodedSizes.push((args[2] ?? this.length) - (args[1] ?? 0)); return toString.apply(this, args); };
      }
    }
    return bytes;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    await f.service?.close(); fs.readFile = read; syncBuiltinESMExports(); invalidateWorkflowProjections(root);
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(directory)).isSymbolicLink(), false);
    await fs.rm(directory, { recursive: true });
  });
  return f;
}

test("enabling App receipt keeps existing unread mail without scanning or acknowledging it", async t => {
  const f = await fixture(t);
  f.state.messages.push(f.message("before-enable"));
  const bytes = JSON.stringify(f.state);
  await fs.writeFile(f.file, bytes);
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: true, autoReceive: true }, f.deps);
  assert.equal(f.reads, 0);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(JSON.parse(await fs.readFile(f.bindingFile, "utf8")).deliveries, {});
  const deliver = () => deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 2 }, { ...f.deps, automatic: true });
  assert.equal((await deliver()).state, "sent");
  assert.equal((await deliver()).state, "empty");
  assert.equal(f.sends.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(f.bindingFile, "utf8")).delivery.events, ["message:before-enable"]);
  const after = JSON.parse(await fs.readFile(f.file, "utf8"));
  assert.deepEqual(after.messages, f.state.messages);
});

test("explicit skipUnread marks historical IDs in one metadata read when enabling both App receipt modes", async t => {
  const f = await fixture(t);
  f.state.messages = Array.from({ length: 125 }, (_, i) => f.message(`old-${i}`));
  await fs.writeFile(f.file, JSON.stringify(f.state));
  const bytes = await fs.readFile(f.file, "utf8"); f.reads = 0;
  await configureAntigravityApp(f.root, { ...f.identity, expectedRevision: 1, autoWake: true, autoReceive: true, skipUnread: true }, f.deps);
  assert.equal(f.reads, 1); assert.equal(f.nativeReads, 0); assert.equal(f.sends.length, 0);
  const binding = JSON.parse(await fs.readFile(f.bindingFile, "utf8"));
  assert.equal(Object.keys(binding.deliveries).length, 125);
  assert.ok(Object.values(binding.deliveries).every(row => row.state === "historical"));
  assert.ok(Math.max(...f.decodedSizes) < Buffer.byteLength(bytes) / 50);
  assert.equal(await fs.readFile(f.file, "utf8"), bytes, "history remains unread and unmodified");
  f.state.messages.push(f.message("new-after-enable")); await fs.writeFile(f.file, JSON.stringify(f.state));
  assert.equal((await deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 2 }, f.deps)).state, "sent");
  const after = JSON.parse(await fs.readFile(f.bindingFile, "utf8"));
  assert.deepEqual(after.delivery.events, ["message:new-after-enable"]);
  assert.doesNotMatch(f.sends[0].text, /Synthetic private|old-/);
});

test("App with recovery only does not scan workflow history or depend on its availability", async t => {
  const f = await fixture(t); await fs.writeFile(f.file, "synthetic unavailable workflow");
  f.service = createAntigravityAppService(f.root, f.deps);
  const first = await f.service.tick(); await f.service.tick();
  assert.equal(first.results[0].state, "watching"); assert.equal(f.reads, 0); assert.equal(f.sends.length, 0);
  assert.equal(f.nativeReads, 1, "unchanged native lifecycle still uses the existing observation interval");
});

test("App service discovers IDs through metadata and reuses its unchanged event set", async t => {
  const f = await fixture(t); f.binding.autoWake = true;
  await fs.writeFile(f.bindingFile, JSON.stringify(f.binding));
  f.service = createAntigravityAppService(f.root, f.deps);
  await f.service.tick(); await f.service.tick();
  assert.equal(f.reads, 1);
  assert.ok(Math.max(...f.decodedSizes) < Buffer.byteLength(JSON.stringify(f.state)) / 50);
  f.state.messages.push(f.message("new-question")); await fs.writeFile(f.file, JSON.stringify(f.state));
  await f.service.tick(); assert.equal(f.sends.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(f.bindingFile, "utf8")).delivery.events, ["message:new-question"]);
  assert.doesNotMatch(f.sends[0].text, /Synthetic private/);
});

test("empty explicit App inbox checks identity and event IDs in one read", async t => {
  const f = await fixture(t);
  assert.equal((await deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 1 }, f.deps)).state, "empty");
  assert.equal(f.reads, 1); assert.equal(f.nativeReads, 0); assert.equal(f.sends.length, 0);
  f.state.agents[0].status = "unavailable"; await fs.writeFile(f.file, JSON.stringify(f.state));
  await assert.rejects(deliverAntigravityAppInbox(f.root, { ...f.identity, expectedRevision: 1 }, f.deps), { code: "antigravity_agent_unavailable" });
  assert.equal(f.sends.length, 0);
});
