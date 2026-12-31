import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile, readFile } from "node:fs/promises";
import { configureSessionAccessPolicy, listReadableSessions, readReadableSession } from "../src/session-reader.mjs";
import { connectAntigravityApp } from "../src/antigravity-app.mjs";
import { acknowledgeMessage, registerAgent, sendMessage } from "../src/workflow.mjs";

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), "cli-link-agy-status-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, "shared"), brainDir = path.join(base, "brain");
  const conversationId = randomUUID(), project = "status", agentId = "agy-app-" + conversationId;
  await mkdir(path.join(brainDir, conversationId, ".system_generated", "logs"), { recursive: true });
  await writeFile(path.join(brainDir, conversationId, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-20T00:00:00Z", content: "Status lookup fixture" }) + "\n");
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  await connectAntigravityApp(root, { project, conversationId, enabled: true, autoReceive: true, expectedRevision: 0 }, {
    env: { ANTIGRAVITY_CONVERSATION_ID: conversationId },
    client: { readConversation: async () => ({ id: conversationId, title: "Status fixture", runState: "RUN_STATE_IDLE", archived: false, updateTime: "2026-12-20T00:00:00Z" }) },
    configurationDirectory: path.join(base, "config"),
  });
  await configureSessionAccessPolicy(root, { expectedRevision: 0, enabled: true, allowedClients: ["antigravity-app"] });
  return { root, brainDir, project, conversationId, agentId, deps: { antigravityBrainDir: brainDir, currentSessionPanel: async () => "test-panel" } };
}

test("exact App status distinguishes unbound, delivered-unacked, and acknowledged messages", async t => {
  const f = await fixture(t);
  const message = await sendMessage(f.root, { project: f.project, fromAgentId: "controller", toAgentId: f.agentId, kind: "question", body: "private fixture body" });
  const query = () => listReadableSessions(f.root, { client: "antigravity-app", query: f.conversationId, messageId: message.id }, f.deps);
  const bindingFile = path.join(f.root, ".runtime", "antigravity-app", f.project, f.agentId + ".json");
  const binding = JSON.parse(await readFile(bindingFile, "utf8"));
  binding.deliveries["message:" + message.id] = { state: "sent", at: "2026-12-20T00:01:00Z" };
  await writeFile(bindingFile, JSON.stringify(binding));

  let row = (await query()).sessions[0].cliLink.projects[0];
  assert.equal(row.bindingState, "enabled");
  assert.equal(row.autoReceive, true);
  assert.equal(row.inboxStatus, "unread");
  assert.equal(row.ackedAt, null);
  assert.equal(row.deliveryState, "sent");

  await rm(bindingFile);
  row = (await query()).sessions[0].cliLink.projects[0];
  assert.equal(row.bindingState, "unbound");
  assert.equal(row.autoReceive, null);
  assert.equal(row.inboxStatus, "unread");
  assert.equal(row.deliveryState, "none");
  await writeFile(bindingFile, JSON.stringify(binding));

  await acknowledgeMessage(f.root, { project: f.project, messageId: message.id, agentId: f.agentId });
  row = (await query()).sessions[0].cliLink.projects[0];
  assert.equal(row.inboxStatus, "acked");
  assert.equal(row.ackedBy, f.agentId);
  assert.equal(row.deliveryState, "sent");
});

test("exact App status supports antigravity-app: prefix, disabled binding, missing messageId, and rejects invalid messageId", async t => {
  const f = await fixture(t);
  const { disconnectAntigravityApp } = await import("../src/antigravity-app.mjs");
  await disconnectAntigravityApp(f.root, { project: f.project, conversationId: f.conversationId, expectedRevision: 1 });
  const prefixed = await listReadableSessions(f.root, { client: "antigravity-app", query: `antigravity-app:${f.conversationId}`, messageId: "message-missing-001" }, f.deps);
  const agent = `agy-app-${f.conversationId}`.toUpperCase();
  assert.deepEqual(await listReadableSessions(f.root, { query: agent, messageId: "message-missing-001" }, f.deps), prefixed);
  assert.equal((await readReadableSession(f.root, { sessionId: agent }, f.deps)).id, `antigravity-app:${f.conversationId}`);
  assert.equal(prefixed.sessions.length, 1);
  assert.equal(prefixed.sessions[0].cliLink.partial, false);
  const row = prefixed.sessions[0].cliLink.projects[0];
  assert.equal(row.bindingState, "disabled");
  assert.equal(row.autoReceive, false);
  assert.equal(row.messageId, null);
  assert.equal(row.inboxStatus, null);
  assert.equal(row.deliveryState, "none");
  await assert.rejects(
    listReadableSessions(f.root, { client: "antigravity-app", query: "not-a-uuid", messageId: "message-1" }, f.deps),
    { code: "invalid_session_request" },
  );
});

test("authorized exact App lookup distinguishes a missing local recording from a missing source", async t => {
  const f = await fixture(t);
  const missingId = randomUUID();
  const list = query => listReadableSessions(f.root, { client: "antigravity-app", query, includeArchived: true }, f.deps);
  const read = id => readReadableSession(f.root, { sessionId: `antigravity-app:${id}` }, f.deps);
  const notFound = {
    code: "session_not_found",
    status: 404,
    message: "No readable local recording was found for this Antigravity App session. Try the app's native history.",
  };

  assert.deepEqual(await list(`antigravity-app:${missingId}`), {
    sessions: [], sources: [{ client: "antigravity-app", available: true, exactLookupStatus: "recording_unavailable" }], truncated: false,
  });
  await assert.rejects(read(missingId), notFound);

  await rename(f.brainDir, `${f.brainDir}-offline`);
  assert.deepEqual(await list(f.conversationId), {
    sessions: [], sources: [{ client: "antigravity-app", available: false, exactLookupStatus: "source_unavailable" }], truncated: false,
  });
  await assert.rejects(read(f.conversationId), notFound);
});

test("App exact lookup does not disclose whether an unshared session has a local recording", async t => {
  const f = await fixture(t);
  const shared = `antigravity-app:${randomUUID()}`;
  await configureSessionAccessPolicy(f.root, { expectedRevision: 1, enabled: false, allowSessionId: shared });

  const byId = query => listReadableSessions(f.root, { client: "antigravity-app", query }, f.deps);
  assert.deepEqual((await byId(shared)).sources, [
    { client: "antigravity-app", available: true, exactLookupStatus: "recording_unavailable" },
  ]);
  for (const id of [f.conversationId, randomUUID()]) {
    assert.deepEqual(await byId(id), {
      sessions: [], sources: [{ client: "antigravity-app", available: true }], truncated: false,
    });
    await assert.rejects(readReadableSession(f.root, { sessionId: `antigravity-app:${id}` }, f.deps), {
      code: "cross_session_read_disabled", status: 403,
    });
  }
});
