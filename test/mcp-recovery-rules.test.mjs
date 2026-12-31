import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { connectAntigravityApp } from "../src/antigravity-app.mjs";

test("MCP recovery rules preserve disabled App guards and accept their complete session IDs", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "mcp-recovery-rules-"));
  const profile = path.join(root, "profile"), project = "guard-contract-with-long-project", conversationId = randomUUID();
  const client = new Client({ name: "guard-contract", version: "1.0.0" });
  t.after(async () => { await client.close(); await rm(root, { recursive: true, force: true }); });
  await mkdir(profile);
  await connectAntigravityApp(root, { project, conversationId, enabled: true, autoReceive: false,
    autoWake: false, recover: false, expectedRevision: 0 }, {
    env: { ANTIGRAVITY_CONVERSATION_ID: conversationId }, configurationDirectory: path.join(profile, ".gemini", "config"),
    client: { readConversation: async () => ({ id: conversationId, title: "Synthetic", runState: "RUN_STATE_IDLE", archived: false }) },
  });
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [path.resolve("src/server.mjs")], cwd: root,
    env: { ...process.env, USERPROFILE: profile, KELIVO_BRIDGE_ROOT: root } }));
  const sessionId = `antigravity-app:${project}:${conversationId}`;
  assert.ok(sessionId.length > 60);
  const tools = await client.listTools();
  const schema = tools.tools.find(tool => tool.name === "cli_link_configure_recovery_sessions").inputSchema;
  assert.equal(schema.properties.sessionIds.items.maxLength, 128);
  assert.ok(schema.properties.errorRules.properties.custom.items.properties.enabled);
  const file = path.join(root, ".runtime", "antigravity-app", project, `agy-app-${conversationId}.json`);
  const read = async () => JSON.parse(await readFile(file, "utf8"));
  const rules = { builtin: ["connection"], custom: [{ text: "temporary pool busy", enabled: false }] };
  const input = { project, sessionIds: [sessionId], expectedRevisions: { [sessionId]: 1 }, errorRules: rules };
  const response = await client.callTool({ name: "cli_link_configure_recovery_sessions", arguments: input });
  assert.notEqual(response.isError, true, response.content?.[0]?.text);
  assert.deepEqual(response.structuredContent.result.results, [{ id: sessionId, ok: true, enabled: false, revision: 2 }]);
  const saved = await read();
  assert.deepEqual(saved.recoverySettings.errorRules, rules); assert.equal(saved.recover, false);
  assert.equal(saved.autoWake, false); assert.equal(saved.recoverySettings.settingsSource, "custom");
  const before = await readFile(file);
  for (const errorRules of [
    { builtin: ["unknown"], custom: [] }, { builtin: ["connection", "connection"], custom: [] },
    { builtin: [], custom: [{ text: "temporary", enabled: "false" }] },
  ]) {
    const invalid = await client.callTool({ name: "cli_link_configure_recovery_sessions",
      arguments: { ...input, expectedRevisions: { [sessionId]: 2 }, errorRules } });
    assert.equal(invalid.isError, true); assert.deepEqual(await readFile(file), before);
  }
  const restored = await client.callTool({ name: "cli_link_configure_recovery_sessions", arguments: {
    project, sessionIds: [sessionId], expectedRevisions: { [sessionId]: 2 }, settingsSource: "default", retryableErrors: [],
  } });
  assert.notEqual(restored.isError, true, restored.content?.[0]?.text);
  assert.equal(restored.structuredContent.result.results[0].ok, true);
  assert.equal((await read()).recoverySettings.errorRules, undefined); assert.equal((await read()).recover, false);
});
