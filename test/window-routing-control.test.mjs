import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { configureDesktopWake, configureDesktopWakeFromMcp, deliverDesktopResults, listDesktopWake } from "../src/desktop-wake.mjs";
import { configureRecoverySessions } from "../src/recovery-guard.mjs";
import { antigravitySessionStatus, connectAntigravityApp, deliverAntigravityAppHook, deliverAntigravityAppInbox } from "../src/antigravity-app.mjs";
import { sendTerminalMessage } from "../src/terminals.mjs";
import { acknowledgeMessage, claimTask, createTask, extractWindowUuid, getTask, readMessages, registerAgent, sameWindowAgentIds, sendMessage, updateTask } from "../src/workflow.mjs";

test("same-thread Codex Desktop multi-identity delivers pre-existing unread mail once without duplicate delivery or auto-ACK, and preserves explicit off", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-window-routing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "routing-case";
  const threadId = randomUUID(), otherThreadId = randomUUID();
  const boundId = `codex-desktop-${threadId}`;
  const aliasId = `cli-link-controller-${threadId}`;
  const otherId = `codex-desktop-${otherThreadId}`;
  const cliSpoofId = `cli-worker-${threadId}`;
  const senderId = `agy-app-${randomUUID()}`;

  await registerAgent(root, { project, agentId: boundId, agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: aliasId, agentType: "codex", runtime: "desktop" });
  // The custom alias heartbeat expired while the canonical Desktop binding stayed online.
  const stateFile = path.join(root, project, "workflow-state.json");
  const workflowState = JSON.parse(await readFile(stateFile, "utf8"));
  const staleAlias = workflowState.agents.find(a => a.agentId === aliasId);
  staleAlias.lastSeenAt = new Date(Date.now() - 3600_000).toISOString();
  await writeFile(stateFile, JSON.stringify(workflowState, null, 2) + "\n");
  await registerAgent(root, { project, agentId: otherId, agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: cliSpoofId, agentType: "codex", runtime: "cli" });
  await registerAgent(root, { project, agentId: senderId, agentType: "antigravity", runtime: "external" });

  assert.equal(extractWindowUuid(aliasId), threadId);
  assert.equal(extractWindowUuid(`two-${threadId}-${otherThreadId}`), null);

  const sends = [];
  let turn = 0;
  const thread = { id: threadId, title: "Synthetic controller", state: "idle", archived: false, latestTurn: { id: "turn-0", status: "completed" } };
  const context = { threadId, pipePath: "PRIVATE_PIPE", serverPath: "PRIVATE_SERVER", nodePath: "PRIVATE_NODE" };
  const connectApp = async () => ({
    readThread: async () => structuredClone(thread),
    send: async prompt => { sends.push(prompt); },
    close: async () => {},
  });

  // Start with wake explicitly disabled (mirroring recovery-only bound state).
  await configureDesktopWake(root, { project, agentId: boundId, enabled: false, expectedRevision: 0 }, { context, connectApp });

  // Send unread mail to BOTH the custom alias and the canonical ID, plus an unrelated thread, a self-send, and a completed task for aliasId.
  const mAlias = await sendMessage(root, { project, fromAgentId: senderId, toAgentId: aliasId, kind: "handoff", body: "PRIVATE_ALIAS_MAIL" });
  const mBound = await sendMessage(root, { project, fromAgentId: senderId, toAgentId: boundId, kind: "status", body: "PRIVATE_BOUND_MAIL" });
  const mSelf = await sendMessage(root, { project, fromAgentId: aliasId, toAgentId: boundId, kind: "status", body: "SELF_LOOP" });
  const mOther = await sendMessage(root, { project, fromAgentId: senderId, toAgentId: otherId, kind: "status", body: "OTHER_THREAD" });
  const task = await createTask(root, { project, taskId: "alias-task", title: "Alias result", goal: "g", targetAgentId: cliSpoofId, replyToAgentId: aliasId, maxAttempts: 1 });
  await claimTask(root, { project, taskId: task.id, agentId: cliSpoofId, expectedRevision: task.revision });
  await updateTask(root, { project, taskId: task.id, expectedRevision: (await getTask(root, project, task.id)).revision, status: "completed", summary: "PRIVATE_DONE" });

  // Explicit off must remain silent.
  assert.equal((await deliverDesktopResults(root, { project, agentId: boundId }, { connectApp, retryMs: 0 })).enabled, false);
  assert.equal(sends.length, 0);

  // External controller (AGY App, no Codex Desktop env) turns wake ON cross-window.
  const enabled = await configureDesktopWakeFromMcp(root, { project, agentId: boundId, enabled: true, expectedRevision: 1 }, { env: {}, metadata: {}, connectApp });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.revision, 2);

  // Pump delivers pre-existing unread alias mail, bound mail, and alias task result ONCE without leaking bodies or self/other mail.
  const delivered = await deliverDesktopResults(root, { project, agentId: boundId }, { connectApp, retryMs: 0 });
  assert.equal(delivered.state, "sent");
  assert.equal(sends.length, 1);
  const [prompt] = sends;
  assert.ok(prompt.includes(mAlias.id), "must include unread mail sent to custom alias");
  assert.ok(prompt.includes(mBound.id), "must include unread mail sent to canonical binding ID");
  assert.match(prompt, /Task alias-task: completed/);
  assert.ok(prompt.includes(`cli_link_read_messages(toAgentId=${aliasId})`));
  assert.ok(prompt.includes(`cli_link_read_messages(toAgentId=${boundId})`));
  assert.ok(!prompt.includes(mSelf.id), "same-window alias self-message must not wake");
  assert.ok(!prompt.includes(mOther.id), "different thread mail must never leak across windows");
  assert.doesNotMatch(prompt, /PRIVATE_/);

  // Next turn must NOT duplicate-deliver anything.
  thread.latestTurn = { id: `turn-${++turn}`, status: "completed" };
  await deliverDesktopResults(root, { project, agentId: boundId }, { connectApp, retryMs: 0 });
  assert.equal(sends.length, 1);

  // Messages are NOT auto-ACKed and manual read/ACK works cleanly from either same-window identity.
  const aliasInbox = await readMessages(root, { project, toAgentId: aliasId, includeBroadcast: false });
  const ids = new Set(aliasInbox.map(row => row.id));
  assert.ok(ids.has(mAlias.id) && ids.has(mBound.id), "manual inbox under custom alias sees both same-thread identities");
  assert.ok(!ids.has(mOther.id), "manual inbox never leaks another thread");
  assert.equal(aliasInbox.find(row => row.id === mAlias.id).status, "unread");
  assert.equal(aliasInbox.find(row => row.id === mBound.id).status, "unread");

  // Unrelated thread and CLI worker with same UUID token cannot ACK this Desktop window's mail.
  await assert.rejects(acknowledgeMessage(root, { project, messageId: mAlias.id, agentId: otherId }), /Only the addressed agent/);
  await assert.rejects(acknowledgeMessage(root, { project, messageId: mAlias.id, agentId: cliSpoofId }), /Only the addressed agent/);

  // Same-window alias CAN explicitly ACK mail addressed to canonical boundId (and vice versa),
  // and once ACKed from either identity, unread counts clear on BOTH entrypoints.
  const ackedBound = await acknowledgeMessage(root, { project, messageId: mBound.id, agentId: aliasId });
  assert.equal(ackedBound.status, "acked");
  assert.equal(ackedBound.ackedBy, aliasId);
  const ackedAlias = await acknowledgeMessage(root, { project, messageId: mAlias.id, agentId: boundId });
  assert.equal(ackedAlias.status, "acked");
  assert.equal(ackedAlias.ackedBy, boundId);
  const remainingAlias = await readMessages(root, { project, toAgentId: aliasId, includeBroadcast: false });
  const remainingBound = await readMessages(root, { project, toAgentId: boundId, includeBroadcast: false });
  assert.deepEqual(remainingAlias.map(row => row.id), remainingBound.map(row => row.id));
  assert.ok(!remainingAlias.some(row => row.id === mAlias.id || row.id === mBound.id));
});

test("two separate Desktop wake bindings on the same thread never duplicate-deliver or bypass an explicit pause", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-dual-binding-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "dual", threadId = randomUUID();
  const a = `codex-desktop-${threadId}`, b = `cli-link-controller-${threadId}`, sender = "agy-sender";
  await registerAgent(root, { project, agentId: a, agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: b, agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: sender, agentType: "antigravity", runtime: "external" });

  const sentA = [], sentB = [];
  const context = { threadId, pipePath: "PIPE" };
  const makeApp = sink => async () => ({
    readThread: async () => ({ id: threadId, title: "Dual", state: "idle", archived: false, latestTurn: { id: "t0", status: "completed" } }),
    send: async prompt => sink.push(prompt),
    close: async () => {},
  });

  // Binding A is enabled; Binding B is explicitly paused.
  await configureDesktopWake(root, { project, agentId: a, enabled: true, expectedRevision: 0 }, { context, connectApp: makeApp(sentA) });
  await configureDesktopWake(root, { project, agentId: b, enabled: false, expectedRevision: 0 }, { context, connectApp: makeApp(sentB) });

  const mA = await sendMessage(root, { project, fromAgentId: sender, toAgentId: a, kind: "status", body: "for A" });
  const mB = await sendMessage(root, { project, fromAgentId: sender, toAgentId: b, kind: "status", body: "for B" });

  await deliverDesktopResults(root, { project, agentId: a }, { connectApp: makeApp(sentA), retryMs: 0 });
  await deliverDesktopResults(root, { project, agentId: b }, { connectApp: makeApp(sentB), retryMs: 0 });
  assert.equal(sentA.length, 1);
  assert.ok(sentA[0].includes(mA.id));
  assert.ok(!sentA[0].includes(mB.id), "enabled binding must never hijack mail belonging to an explicitly paused sibling binding");
  assert.equal(sentB.length, 0);

  // Enabling B delivers only mB once; neither binding duplicates the other.
  await configureDesktopWake(root, { project, agentId: b, enabled: true, expectedRevision: 1 }, { context, connectApp: makeApp(sentB) });
  await deliverDesktopResults(root, { project, agentId: b }, { connectApp: makeApp(sentB), retryMs: 0 });
  assert.equal(sentB.length, 1);
  assert.ok(sentB[0].includes(mB.id));
  assert.ok(!sentB[0].includes(mA.id));
});

test("Antigravity App same-window alias delivers once via Hook/Sidecar without auto-ACK, exposes revision and supports cross-window MCP toggle", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cli-link-agy-alias-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = path.join(dir, "shared"), configDir = path.join(dir, "config");
  const project = "agy-routing", conversationId = randomUUID(), otherConversationId = randomUUID();
  const canonicalId = `agy-app-${conversationId}`;
  const aliasId = `agy-main-${conversationId}`;
  const otherId = `agy-app-${otherConversationId}`;

  await registerAgent(root, { project, agentId: "codex-controller", agentType: "codex", runtime: "desktop" });
  await registerAgent(root, { project, agentId: aliasId, agentType: "antigravity", runtime: "external" });
  await registerAgent(root, { project, agentId: otherId, agentType: "antigravity", runtime: "external" });

  const native = { id: conversationId, title: "AGY Main", runState: "RUN_STATE_IDLE", archived: false, updateTime: "2026-12-29T05:00:00Z" };
  const sidecarSends = [];
  const deps = {
    env: { ANTIGRAVITY_CONVERSATION_ID: conversationId },
    client: { readConversation: async () => ({ ...native }), send: async (id, text) => sidecarSends.push({ id, text }) },
    configurationDirectory: configDir,
  };

  // Unread mail sent to custom AGY alias before connect (also checks deliveryHint when Sidecar is offline).
  const msg = await sendTerminalMessage(root, { project, fromAgentId: "codex-controller", toAgentId: aliasId, kind: "question", body: "PRIVATE_AGY_ALIAS" });
  await sendMessage(root, { project, fromAgentId: "codex-controller", toAgentId: otherId, kind: "question", body: "OTHER_AGY" });

  // Connect defaults to autoReceive: true and autoWake: true without swallowing msg.
  const bound = await connectAntigravityApp(root, { project, conversationId, enabled: true, expectedRevision: 0 }, deps);
  assert.equal(bound.autoReceive, true);
  assert.equal(bound.autoWake, true);
  assert.equal(bound.revision, 1);

  // After connect (Sidecar offline), sendTerminalMessage to alias returns deliveryHint.
  const msg2 = await sendTerminalMessage(root, { project, fromAgentId: "codex-controller", toAgentId: aliasId, kind: "status", body: "SECOND" });
  assert.match(msg2.deliveryHint ?? "", /No recent agy App service heartbeat/);

  // Hook delivers both alias messages ONCE with exact aliasId read hint, no auto-ACK, and Sidecar does not duplicate.
  const hookOutputs = [];
  const hookRes = await deliverAntigravityAppHook(root, { project, conversationId }, "PreInvocation", { conversationId }, {
    ...deps, emit: async output => hookOutputs.push(output),
  });
  assert.equal(hookRes.state, "sent");
  assert.equal(hookOutputs.length, 1);
  const injected = hookOutputs[0].injectSteps[0].systemMessage.systemMessage;
  assert.ok(injected.includes(msg.id) && injected.includes(msg2.id));
  assert.ok(injected.includes(`cli_link_read_messages(toAgentId=${aliasId})`));
  assert.doesNotMatch(injected, /PRIVATE_AGY_ALIAS|OTHER_AGY/);
  assert.equal((await deliverAntigravityAppInbox(root, { project, conversationId, expectedRevision: 1 }, deps)).state, "empty");
  assert.equal(sidecarSends.length, 0);

  // antigravitySessionStatus exposes revision and sees alias mail.
  const status = await antigravitySessionStatus(root, conversationId, msg.id);
  assert.equal(status.projects[0].revision, 1);
  assert.equal(status.projects[0].messageId, msg.id);
  assert.equal(status.projects[0].inboxStatus, "unread");

  // Manual read/ACK from canonicalId works for aliasId mail, while otherId is blocked.
  const inbox = await readMessages(root, { project, toAgentId: canonicalId, includeBroadcast: false });
  assert.ok(inbox.some(row => row.id === msg.id));
  await assert.rejects(acknowledgeMessage(root, { project, messageId: msg.id, agentId: otherId }), /Only the addressed agent/);
  assert.equal((await acknowledgeMessage(root, { project, messageId: msg.id, agentId: canonicalId })).status, "acked");

  // Real MCP stdio server supports cross-window cli_link_configure_antigravity_app and blocks subordinate CLI workers.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:CODEX_|KELIVO_BRIDGE_|ANTIGRAVITY_)/i.test(k)));
  const client = new Client({ name: "cross-window-agy-test", version: "0.1.0" });
  const workerClient = new Client({ name: "worker-blocked-test", version: "0.1.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("src/server.mjs")],
      env: { ...cleanEnv, KELIVO_BRIDGE_ROOT: root, HOME: dir, USERPROFILE: dir },
    }));
    const paused = await client.callTool({
      name: "cli_link_configure_antigravity_app",
      arguments: { project, conversationId, expectedRevision: 1, autoReceive: false, autoWake: false },
    });
    assert.notEqual(paused.isError, true, paused.content[0]?.text);
    assert.equal(paused.structuredContent.result.autoReceive, false);
    assert.equal(paused.structuredContent.result.autoWake, false);
    assert.equal(paused.structuredContent.result.revision, 2);

    const stale = await client.callTool({
      name: "cli_link_configure_antigravity_app",
      arguments: { project, conversationId, expectedRevision: 1, autoReceive: true },
    });
    assert.equal(stale.isError, true);

    await workerClient.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("src/server.mjs")],
      env: { ...cleanEnv, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_AGENT_ID: "worker-cli-1", HOME: dir, USERPROFILE: dir },
    }));
    const denied = await workerClient.callTool({
      name: "cli_link_configure_antigravity_app",
      arguments: { project, conversationId, expectedRevision: 2, autoReceive: true },
    });
    assert.equal(denied.isError, true);
  } finally {
    await client.close().catch(() => {});
    await workerClient.close().catch(() => {});
  }
});

test("recovery-guard binds systemError Desktop chats without failing guard setup, and MCP cross-window threadId binding works", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-system-error-bind-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = "guard-err", threadId = randomUUID(), sessionKey = `desktop:${threadId}`;
  const session = { id: sessionKey, client: "codex-desktop", sessionId: threadId, title: "Errored chat", archived: false };
  let threadState = "systemError";
  const deps = {
    catalog: async () => ({ sessions: [session], sources: [], truncated: false }),
    codexRows: () => [session],
    inspectThread: async () => ({ threadId }),
    findPipes: async () => ["official-pipe"],
    discoverContext: async () => ({ threadId, nodePath: "node", serverPath: "server", pipePath: "official-pipe" }),
    connectApp: async context => ({
      context,
      readThread: async () => ({ id: context.threadId, title: session.title, state: threadState, archived: false,
        latestTurn: { id: randomUUID(), status: "failed", failureKind: "rate_limit" } }),
      send: async () => {},
      close: async () => {},
    }),
  };

  // systemError thread still binds cleanly for Recovery Guard with wake off (not blocked by desktop_target_unavailable).
  const res = await configureRecoverySessions(root, { project, sessionIds: [sessionKey], enabled: true, expectedRevisions: { [sessionKey]: null } }, deps);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[0].enabled, true);
  const binding = (await listDesktopWake(root, project))[0];
  assert.equal(binding.enabled, false);
  assert.equal(binding.recovery.enabled, true);

  // Cross-window MCP binding via explicit threadId on a fresh unbound agent works when thread is idle.
  const freshThreadId = randomUUID(), freshAgentId = `codex-desktop-${freshThreadId}`;
  await registerAgent(root, { project, agentId: freshAgentId, agentType: "codex", runtime: "desktop" });
  threadState = "idle";
  const bound = await configureDesktopWakeFromMcp(root, { project, agentId: freshAgentId, threadId: freshThreadId, enabled: true, expectedRevision: 0 }, {
    env: {}, metadata: {},
    findPipes: async () => ["official-pipe"],
    discoverContext: async input => ({ threadId: input.CODEX_THREAD_ID, nodePath: "node", serverPath: "server", pipePath: "official-pipe" }),
    connectApp: async context => ({
      context,
      readThread: async () => ({ id: freshThreadId, title: "Fresh chat", state: "idle", archived: false }),
      send: async () => {},
      close: async () => {},
    }),
  });
  assert.equal(bound.enabled, true);
  assert.equal(bound.threadId, freshThreadId);
  assert.equal(bound.revision, 1);

  const activeCaller = randomUUID(), explicitTarget = randomUUID();
  const explicitAgent = `codex-desktop-${explicitTarget}`;
  await registerAgent(root, { project, agentId: explicitAgent, agentType: "codex", runtime: "desktop" });
  const appHome = path.join(root, "home");
  const adapter = path.join(appHome, "plugins", "cache", "openai-bundled", "codex-app-tools", "1.0.0");
  await mkdir(adapter, { recursive: true });
  await writeFile(path.join(adapter, "server.mjs"), "");
  const liveCaller = {
    env: { CODEX_HOME: appHome, CODEX_APP_TOOLS_PIPE_PATH: "fixture-pipe" },
    metadata: { "openai/threadId": activeCaller }, connectApp: deps.connectApp,
  };
  const request = { project, agentId: explicitAgent, enabled: true, expectedRevision: 0 };
  await assert.rejects(configureDesktopWakeFromMcp(root, request, liveCaller), { code: "desktop_target_mismatch" });
  await assert.rejects(configureDesktopWakeFromMcp(root, { ...request, threadId: explicitTarget }, {
    ...liveCaller, connectApp: async () => deps.connectApp({ threadId: activeCaller }),
  }), { code: "desktop_target_mismatch" });
  assert.equal((await listDesktopWake(root, project)).some(row => row.agentId === explicitAgent), false);
  const target = await configureDesktopWakeFromMcp(root, { ...request, threadId: explicitTarget }, liveCaller);
  assert.equal(target.threadId, explicitTarget);
  await assert.rejects(configureDesktopWakeFromMcp(root, {
    ...request, enabled: false, expectedRevision: 1, threadId: activeCaller,
  }, liveCaller), { code: "desktop_target_mismatch" });
  assert.equal((await listDesktopWake(root, project)).find(row => row.agentId === explicitAgent).enabled, true);

  // Verify sameWindowAgentIds isolates runtime/type strictly.
  assert.deepEqual(sameWindowAgentIds([
    { agentId: `cli-${threadId}`, agentType: "codex", runtime: "cli" },
  ], `cli-${threadId}`), [`cli-${threadId}`]);
});
