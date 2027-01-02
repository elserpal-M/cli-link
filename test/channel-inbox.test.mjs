import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

import {
  CHANNEL_CAPABILITY, CHANNEL_NOTIFICATION, composeChannelNotification, createChannelInbox,
  readChannelIdentity, selectInboxEvents, supportsNativeInbox, verifyOwnedRun,
} from "../src/channel-inbox.mjs";
import { addTaskInstruction, acknowledgeMessage, claimTask, createTask, getTask, readMessages, registerAgent, sendMessage } from "../src/workflow.mjs";

const PROJECT = "inbox-fixture";
const AGENT = "terminal-claude-inbox";

async function fixture(t, agentType = "claude") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-channel-inbox-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    return rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "store");
  const terminalId = randomUUID();
  const runId = randomUUID();
  const file = path.join(root, ".runtime", "terminals", PROJECT, `${terminalId}.json`);
  const write = async (patch = {}) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      schemaVersion: 1, id: terminalId, project: PROJECT, agentType, agentId: AGENT,
      runId, autoReceive: true, status: "running", ...patch,
    }));
  };
  await write();
  await registerAgent(root, { project: PROJECT, agentId: AGENT, agentType, runtime: "external" });
  const identity = { project: PROJECT, agentId: AGENT, terminalId, runId, pollMs: 250 };
  return { root, terminalId, runId, identity, file, write };
}

const inbox = (f, sent, overrides = {}) => createChannelInbox({
  root: f.root, identity: f.identity, notify: async (params) => { sent.push(params); }, ...overrides,
});

test("Claude auto-receive withholds old assignments and mail until an explicit new instruction", async context => {
  const state = await fixture(context), sent = [];
  const task = await createTask(state.root, { project: PROJECT, title: "Existing work", goal: "Synthetic", targetAgentId: AGENT });
  await sendMessage(state.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT, body: "Old" });
  const now = Date.now() + 86400001;
  const poll = inbox(state, sent, { deps: { now: () => now } }); context.after(() => poll.stop());
  await poll.schedule(); assert.equal(sent.length, 0);
  context.mock.timers.enable({ apis: ["Date"], now });
  await addTaskInstruction(state.root, { project: PROJECT, taskId: task.id, expectedRevision: task.revision, requestId: "new", body: "Resume" });
  await poll.schedule(); assert.equal(sent.length, 1);
  assert.ok(sent[0].content.includes(task.id)); assert.doesNotMatch(sent[0].content, /Mailbox/);
});

test("session-pinned scheduled mail is filtered before paging and never enters a replacement conversation", async t => {
  const f = await fixture(t), sent = [], sessionId = randomUUID(), oldId = randomUUID();
  await f.write({ nativeSessionId: sessionId });
  for (let i = 0; i < 55; i++) await sendMessage(f.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT,
    targetSessionId: oldId, body: "Old conversation instruction" });
  const current = await sendMessage(f.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT,
    targetSessionId: sessionId, body: "Current conversation instruction" });
  const poll = inbox(f, sent); t.after(() => poll.stop());
  await poll.schedule();
  assert.equal(sent.length, 1); assert.match(sent[0].content, /Mailbox: 1 unread message/);
  const matching = await readMessages(f.root, { project: PROJECT, toAgentId: AGENT, targetSessionId: sessionId, limit: 50 });
  assert.deepEqual(matching.map(value => value.id), [current.id]);
  await f.write({ nativeSessionId: randomUUID() });
  const replacementSent = [], replacement = inbox(f, replacementSent); t.after(() => replacement.stop());
  await replacement.schedule(); assert.equal(replacementSent.length, 0);
  assert.equal((await readMessages(f.root, { project: PROJECT, toAgentId: AGENT, limit: 100 })).length, 56, "history is not acknowledged or removed");
});

test("native MCP reads, waits, next-work and acknowledgement respect pinned mail with auto-receive disabled", async t => {
  const f = await fixture(t), sessionId = randomUUID();
  const processes = { runnerPid: process.ppid, cliPid: process.pid };
  await f.write({ ...processes, nativeSessionId: sessionId });
  const old = await sendMessage(f.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT,
    targetSessionId: randomUUID(), body: "Old synthetic instruction" });
  const current = await sendMessage(f.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT,
    targetSessionId: sessionId, body: "Current synthetic instruction" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
    env: { ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
      KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_RUN_ID: f.runId, KELIVO_BRIDGE_AUTO_RECEIVE: "0" } });
  const client = new Client({ name: "scheduled-session-test", version: "1" });
  t.after(() => client.close()); await client.connect(transport);
  const call = async (name, input = {}) => {
    const result = await client.callTool({ name, arguments: { project: PROJECT, ...input } });
    assert.notEqual(result.isError, true, JSON.stringify(result)); return result.structuredContent.result;
  };
  assert.deepEqual((await call("cli_link_read_messages", { toAgentId: AGENT })).map(value => value.id), [current.id]);
  assert.deepEqual(await call("cli_link_read_messages", { toAgentId: AGENT, messageIds: [old.id] }), []);
  assert.deepEqual((await call("cli_link_read_messages", { toAgentId: AGENT, messageIds: [old.id, current.id] })).map(row => row.id), [current.id]);
  assert.deepEqual((await call("cli_link_wait_for_message", { toAgentId: AGENT, timeoutMs: 0 })).messages.map(value => value.id), [current.id]);
  assert.deepEqual((await call("cli_link_get_next_work", { agentId: AGENT })).messages.map(value => value.id), [current.id]);
  const ack = messageId => client.callTool({ name: "cli_link_ack_message", arguments: { project: PROJECT, agentId: AGENT, messageId } });
  const file = path.join(f.root, PROJECT, "workflow-state.json"), before = await readFile(file);
  assert.equal((await ack(old.id)).isError, true);
  assert.deepEqual(await readFile(file), before);
  const general = await sendMessage(f.root, { project: PROJECT, fromAgentId: "controller", toAgentId: AGENT, body: "Agent-wide instruction" });
  assert.equal((await call("cli_link_ack_message", { agentId: AGENT, messageId: general.id })).status, "acked");
  assert.equal((await call("cli_link_ack_message", { agentId: AGENT, messageId: current.id })).status, "acked");
  await f.write({ nativeSessionId: randomUUID() });
  assert.deepEqual(await call("cli_link_read_messages", { toAgentId: AGENT }), []);
  await f.write({ runId: randomUUID() });
  const stale = await client.callTool({ name: "cli_link_read_messages", arguments: { project: PROJECT, toAgentId: AGENT } });
  assert.equal(stale.isError, true, "a superseded run must not fall back to unfiltered mail");
  assert.equal((await ack(old.id)).isError, true);
  assert.equal((await readMessages(f.root, { project: PROJECT, toAgentId: AGENT })).some(value => value.id === old.id), true);
  await f.write({ ...processes, nativeSessionId: old.targetSessionId });
  assert.equal((await call("cli_link_ack_message", { agentId: AGENT, messageId: old.id })).status, "acked");
});

for (const agentType of ["codex", "claude", "antigravity"]) {
  test(`native mailbox binds acknowledgement to the live ${agentType} launch before task pickup`, async t => {
    const f = await fixture(t, agentType), sessionId = randomUUID(), other = "other-agent";
    const running = { runnerPid: process.ppid, cliPid: process.pid, nativeSessionId: sessionId };
    await f.write(running);
    if (agentType !== "claude") assert.equal(await verifyOwnedRun(f.root, f.identity), null);
    const mail = (toAgentId, targetSessionId) => sendMessage(f.root, { project: PROJECT, fromAgentId: "sender",
      toAgentId, targetSessionId, body: "Synthetic mail" });
    const current = await mail(AGENT, sessionId), general = await mail(AGENT), different = await mail(other);
    const client = new Client({ name: "native-mail", version: "1" });
    t.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")],
      env: { ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
        KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_RUN_ID: f.runId, KELIVO_BRIDGE_AUTO_RECEIVE: "0" } }));
    const call = (name, args) => client.callTool({ name, arguments: { project: PROJECT, ...args } });
    const ack = (prefix, message) => call(prefix + "ack_message", { agentId: message.toAgentId, messageId: message.id });
    const state = () => readFile(path.join(f.root, PROJECT, "workflow-state.json"));
    const before = await state();
    const read = await call("cli_link_read_messages", { toAgentId: AGENT });
    assert.notEqual(read.isError, true, read.content[0].text);
    assert.deepEqual(read.structuredContent.result.map(row => row.id).sort(), [current.id, general.id].sort());
    for (const prefix of ["cli_link_", "bridge_"]) {
      for (const patch of [{ runnerPid: null }, { cliPid: null }, { status: "starting" }, { runId: randomUUID() }]) {
        await f.write({ ...running, ...patch });
        assert.equal((await ack(prefix, general)).isError, true);
      }
      await f.write(running);
      assert.match((await ack(prefix, different)).content[0].text, /does not match this native terminal launch/);
      await f.write({ ...running, nativeSessionId: randomUUID() });
      assert.match((await ack(prefix, current)).content[0].text, /addressed native session/);
      const waiting = await call(prefix + "wait_for_message", { toAgentId: AGENT, timeoutMs: 0 });
      assert.deepEqual(waiting.structuredContent.result.messages.map(row => row.id), [general.id]);
    }
    assert.deepEqual(await state(), before);
    await f.write(agentType === "claude" ? { ...running, nativeSessionId: null, candidateSessionId: sessionId } : running);
    assert.equal((await ack("bridge_", current)).structuredContent.result.status, "acked");
    const after = await state();
    assert.equal((await ack("cli_link_", current)).structuredContent.result.status, "acked");
    assert.deepEqual(await state(), after);
    await f.write({ ...running, nativeSessionId: null });
    assert.equal((await ack("cli_link_", general)).structuredContent.result.status, "acked");
    assert.equal((await readMessages(f.root, { project: PROJECT, toAgentId: other }))[0].id, different.id);
  });
}

test("a page of stale reply notices cannot hide later direct mail from the channel inbox", async t => {
  const f = await fixture(t), sent = [];
  await registerAgent(f.root, { project: PROJECT, agentId: "new-controller", agentType: "claude", runtime: "external" });
  const task = await createTask(f.root, { project: PROJECT, title: "Transferred task", goal: "Synthetic only", replyToAgentId: "new-controller" });
  for (let i = 0; i < 50; i++) await sendMessage(f.root, { project: PROJECT, taskId: task.id,
    fromAgentId: "bridge-coordinator", toAgentId: AGENT, event: i % 2 ? "question" : "task_updated", body: "Historical notice" });
  const direct = await sendMessage(f.root, { project: PROJECT, fromAgentId: "new-controller", toAgentId: AGENT, body: "Later direct mail" });
  const poll = inbox(f, sent);
  t.after(() => poll.stop());
  await poll.schedule();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, /Mailbox: 1 unread message/);
  await poll.schedule();
  assert.equal(sent.length, 1, "the later unread message is not announced twice");
  const history = await readMessages(f.root, { project: PROJECT, toAgentId: AGENT, includeBroadcast: false, limit: 100 });
  assert.equal(history.length, 51);
  assert.ok(history.every(message => message.status === "unread"), "filtering never acknowledges history");
  assert.equal(history.at(-1).id, direct.id);
});

test("selects only work this window could act on right now", async () => {
  const base = { maxAttempts: 3, attempts: 0, revision: 1, workflowId: "w-solo" };
  const tasks = [
    { ...base, id: "mine", status: "pending", targetAgentId: AGENT },
    { ...base, id: "available", status: "pending", targetAgentId: null },
    { ...base, id: "other-owner", status: "pending", targetAgentId: "someone-else" },
    { ...base, id: "exhausted", status: "pending", targetAgentId: AGENT, attempts: 3, workflowId: "w-exhausted" },
    { ...base, id: "blocked", status: "blocked", targetAgentId: AGENT, workflowId: "w-blocked" },
    { ...base, id: "completed", status: "completed", targetAgentId: AGENT, workflowId: "w-completed" },
    { ...base, id: "cancelled", status: "cancelled", targetAgentId: AGENT, workflowId: "w-cancelled" },
    { ...base, id: "waiting", status: "pending", targetAgentId: AGENT, dependsOnTaskId: "unfinished", workflowId: "w-waiting" },
    { ...base, id: "unfinished", status: "in_progress", targetAgentId: "someone-else", assignedAgentId: "someone-else", workflowId: "w-unfinished" },
  ];
  const events = selectInboxEvents({ tasks, messages: [], agentId: AGENT });
  assert.deepEqual(events.map((event) => event.taskId), ["mine"]);
});

test("instructions follow the owned execution while all directly addressed mail is received", async () => {
  const owned = {
    id: "owned", status: "in_progress", assignedAgentId: AGENT, targetAgentId: AGENT, revision: 4, attempts: 2,
    maxAttempts: 3, workflowId: "w-owned", execution: { agentId: AGENT, attempt: 2 },
    instructions: [{ requestId: "queued-now", status: "queued" }, { requestId: "already", status: "received" }],
  };
  const stale = {
    id: "stale", status: "in_progress", assignedAgentId: AGENT, targetAgentId: AGENT, revision: 2, attempts: 3,
    maxAttempts: 3, workflowId: "w-stale", execution: { agentId: AGENT, attempt: 1 },
    instructions: [{ requestId: "old-attempt", status: "queued" }],
  };
  const foreign = {
    id: "foreign", status: "in_progress", assignedAgentId: "someone-else", revision: 2, attempts: 1, maxAttempts: 3,
    workflowId: "w-foreign", execution: { agentId: "someone-else", attempt: 1 },
    instructions: [{ requestId: "not-mine", status: "queued" }],
  };
  const messages = [
    { id: "m-owned", status: "unread", toAgentId: AGENT, taskId: "owned" },
    { id: "m-acked", status: "acked", toAgentId: AGENT, taskId: "owned" },
    { id: "m-stale", status: "unread", toAgentId: AGENT, taskId: "stale" },
    { id: "m-foreign", status: "unread", toAgentId: AGENT, taskId: "foreign" },
    { id: "m-broadcast", status: "unread", toAgentId: null, taskId: "owned" },
  ];
  const events = selectInboxEvents({ tasks: [owned, stale, foreign], messages, agentId: AGENT });
  assert.deepEqual(events.map((event) => event.key), ["instruction:owned:queued-now", "message:m-owned", "message:m-stale", "message:m-foreign"]);
});

test("notification carries short directions and string metadata, never task content", () => {
  const identity = { project: PROJECT, agentId: AGENT, terminalId: randomUUID(), runId: randomUUID() };
  const { content, meta, events } = composeChannelNotification([
    { kind: "task_ready", key: "task:t-1:0", taskId: "t-1" },
    { kind: "message", key: "message:m-1", taskId: "t-2" },
    { kind: "instruction", key: "instruction:t-2:i-1", taskId: "t-2" },
  ], identity);
  assert.equal(events.length, 3);
  assert.ok(content.startsWith(`CLI Link: project=${PROJECT}, agentId=${AGENT}.`));
  assert.match(content, /Task t-1: read cli_link_get_task; claim pending work once/);
  assert.doesNotMatch(content, /cli_link_get_handoff/);
  assert.match(content, /cli_link_claim_task/);
  assert.match(content, /1 unread message/);
  assert.ok(content.includes(`cli_link_read_messages(toAgentId=${AGENT})`));
  assert.match(content, /Message IDs: m-1\./);
  assert.match(content, /cli_link_ack_message after incorporating/);
  assert.match(content, /cli_link_receive_task_instructions/);
  assert.match(content, /exact IDs after incorporating; use current revision\/attempt/);
  assert.ok(content.length < 900, "the notice stays short");
  for (const [key, value] of Object.entries(meta)) {
    assert.match(key, /^[A-Za-z0-9_]+$/, `metadata key ${key} uses letters, digits and underscores`);
    assert.equal(typeof value, "string", `metadata value ${key} is a string`);
  }
  assert.equal(meta.bridge_run_id, identity.runId);
  assert.equal(meta.bridge_event_count, "3");
});

test("the compatibility cutoff follows the earliest included message, never deferred mail", () => {
  const identity = { project: PROJECT, agentId: AGENT };
  const messages = [14, 12, 12, 3, 19, 16, 17, 18, 1].map((time, index) => ({
    status: "unread", toAgentId: AGENT, id: `mail-${index}`, taskId: `task-${index % 3}`,
    createdAt: new Date(1700000000000 + time).toISOString(),
  }));
  messages[3].taskId = "deferred";
  const events = selectInboxEvents({ tasks: [], messages, agentId: AGENT });
  const first = composeChannelNotification(events, identity);
  assert.match(first.content, /afterCreatedAt=2023-11-14T22:13:20\.011Z/);
  assert.match(first.content, /Message IDs: mail-0, mail-1, mail-2, mail-4, mail-5, mail-6, mail-7\.$/);
  const next = composeChannelNotification(events.filter(event => !first.events.includes(event)), identity);
  assert.match(next.content, /afterCreatedAt=2023-11-14T22:13:20\.000Z/);
  assert.match(next.content, /Message IDs: mail-3, mail-8\.$/);
});

test("an opted-out, foreign or mismatched launch resolves no identity", async (t) => {
  const f = await fixture(t);
  const full = {
    KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
    KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_RUN_ID: f.runId, KELIVO_BRIDGE_AUTO_RECEIVE: "1",
  };
  assert.ok(readChannelIdentity(full, f.root), "a complete opted-in launch resolves");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_AUTO_RECEIVE: undefined }, f.root), null, "opted out");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_RUN_ID: undefined }, f.root), null, "no run binding");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_TERMINAL_ID: undefined }, f.root), null, "no window binding");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_AGENT_ID: undefined }, f.root), null, "no agent binding");
  assert.equal(readChannelIdentity({ KELIVO_BRIDGE_ROOT: f.root }, f.root), null, "a Desktop or plain MCP connection");
  assert.equal(readChannelIdentity(full, path.join(f.root, "other")), null, "a root outside the trusted launch");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_TERMINAL_ID: "not-a-uuid" }, f.root), null, "malformed window id");
  assert.equal(readChannelIdentity({ ...full, KELIVO_BRIDGE_CHANNEL_POLL_MS: "5" }, f.root).pollMs, 250, "poll interval is clamped");
});

test("ownership is re-checked against the live record on every cycle", async (t) => {
  const f = await fixture(t);
  assert.ok(await verifyOwnedRun(f.root, f.identity));
  await f.write({ runId: randomUUID() });
  assert.equal(await verifyOwnedRun(f.root, f.identity), null, "a superseded run loses the channel");
  await f.write({ autoReceive: false });
  assert.equal(await verifyOwnedRun(f.root, f.identity), null, "a revoked opt-in loses the channel");
  await f.write({ status: "exited" });
  assert.equal(await verifyOwnedRun(f.root, f.identity), null, "a stopped window loses the channel");
  await f.write({ agentId: "another-window" });
  assert.equal(await verifyOwnedRun(f.root, f.identity), null, "another window's record is refused");
  await rm(f.file);
  assert.equal(await verifyOwnedRun(f.root, f.identity), null, "a deleted record is refused");
  assert.equal(supportsNativeInbox("codex"), false, "no native inbox is claimed for other clients");
});

test("an unresolved event is announced once and claiming it is still explicit", async (t) => {
  const f = await fixture(t);
  const sent = [];
  const poll = inbox(f, sent);
  const task = await createTask(f.root, { project: PROJECT, title: "Synthetic pending work", goal: "Synthetic goal body that must never be sent over the channel.", targetAgentId: AGENT, maxAttempts: 2 });

  await poll.schedule();
  assert.equal(sent.length, 1);
  assert.match(sent[0].content, new RegExp(task.id));
  assert.equal(sent[0].content.includes("must never be sent"), false, "no task body crosses the channel");

  await poll.schedule();
  await poll.schedule();
  assert.equal(sent.length, 1, "an unresolved event is not repeated");

  const stored = await getTask(f.root, PROJECT, task.id);
  assert.equal(stored.status, "pending", "notifying does not change task status");
  assert.equal(stored.attempts, 0, "notifying does not consume an attempt");
  assert.equal(stored.assignedAgentId, null, "notifying does not claim the task");

  await claimTask(f.root, { project: PROJECT, taskId: task.id, agentId: AGENT, expectedRevision: stored.revision });
  for (const message of await readMessages(f.root, { project: PROJECT, toAgentId: AGENT })) {
    await acknowledgeMessage(f.root, { project: PROJECT, messageId: message.id, agentId: AGENT });
  }
  await poll.schedule();
  assert.equal(sent.length, 1, "a claimed task with nothing pending stops being announced");
  poll.stop();
});

test("queued feedback for the owned execution announces once per item", async (t) => {
  const f = await fixture(t);
  const sent = [];
  const poll = inbox(f, sent);
  const task = await createTask(f.root, { project: PROJECT, title: "Owned execution", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  const claimed = await claimTask(f.root, { project: PROJECT, taskId: task.id, agentId: AGENT, expectedRevision: task.revision });
  // Its system ready notice is unread history after claim, not new feedback.
  await poll.schedule();
  assert.equal(sent.length, 0, "claim supersedes the old ready notice without acknowledging it");
  assert.equal((await readMessages(f.root, { project: PROJECT, toAgentId: AGENT }))[0].status, "unread");
  await poll.schedule();
  assert.equal(sent.length, 0, "an owned in-progress task with nothing pending is not news");

  await addTaskInstruction(f.root, { project: PROJECT, taskId: task.id, requestId: "instruction-one", body: "Synthetic queued instruction body.", expectedRevision: claimed.revision });
  await sendMessage(f.root, { project: PROJECT, fromAgentId: "codex-desktop-fixture", toAgentId: AGENT, taskId: task.id, body: "Synthetic private reviewer note.", kind: "review" });
  await poll.schedule();
  assert.equal(sent.length, 1, "both new facts arrive in one notice");
  assert.match(sent[0].content, /1 unread message/);
  assert.match(sent[0].content, /1 queued instruction/);
  assert.equal(sent[0].content.includes("Synthetic private reviewer note"), false, "no message body crosses the channel");
  assert.equal(sent[0].content.includes("Synthetic queued instruction body"), false, "no instruction body crosses the channel");

  await poll.schedule();
  assert.equal(sent.length, 1, "unresolved feedback is not repeated");
  poll.stop();
});

test("the poll serializes, stops on a superseded run and survives a busy transport", async (t) => {
  const f = await fixture(t);
  await createTask(f.root, { project: PROJECT, title: "Pending work", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  let active = 0;
  let overlapped = false;
  const sent = [];
  const poll = createChannelInbox({
    root: f.root, identity: f.identity,
    notify: async (params) => {
      active += 1;
      if (active > 1) overlapped = true;
      // A busy native session keeps the write pending; the next tick must wait for it.
      await new Promise((resolve) => setTimeout(resolve, 30));
      active -= 1;
      sent.push(params);
    },
  });
  await Promise.all([poll.schedule(), poll.schedule(), poll.schedule()]);
  assert.equal(overlapped, false, "only one poll runs at a time");
  assert.equal(sent.length, 1, "a queued write is not duplicated by the following tick");

  await f.write({ runId: randomUUID() });
  await poll.schedule();
  assert.equal(poll.stopped, true, "a superseded run stops the poll");
  assert.equal(sent.length, 1);
});

test("a failing transport stops the poll instead of retrying forever", async (t) => {
  const f = await fixture(t);
  await createTask(f.root, { project: PROJECT, title: "Pending work", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  let attempts = 0;
  const poll = createChannelInbox({
    root: f.root, identity: f.identity,
    notify: async () => { attempts += 1; throw new Error("Not connected"); },
  });
  await poll.schedule();
  assert.equal(poll.stopped, true, "a closed transport stops the poll");
  await poll.schedule();
  assert.equal(attempts, 1, "a stopped poll does not keep writing");
  assert.equal(poll.tracked, 0, "a failed write is not remembered as sent");
});

test("advertises the channel and delivers one notice over a real stdio session", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f.root, { project: PROJECT, title: "Native inbox smoke", goal: "Synthetic goal body that must stay out of the channel.", targetAgentId: AGENT, maxAttempts: 2 });
  const events = [];
  const arrived = new Promise((resolve) => events.push(resolve));
  const received = [];
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve("src/server.mjs")],
    env: {
      ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
      KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_RUN_ID: f.runId, KELIVO_BRIDGE_AUTO_RECEIVE: "1",
      KELIVO_BRIDGE_CHANNEL_POLL_MS: "250",
    },
  });
  const client = new Client({ name: "channel-smoke", version: "0.1.0" });
  client.fallbackNotificationHandler = async (notification) => {
    if (notification.method !== CHANNEL_NOTIFICATION) return;
    received.push(notification);
    events.shift()?.();
  };
  try {
    await client.connect(transport);
    assert.deepEqual(client.getServerCapabilities()?.experimental?.[CHANNEL_CAPABILITY], {}, "the channel is advertised");
    await arrived;
    assert.equal(received.length, 1);
    assert.match(received[0].params.content, new RegExp(task.id));
    assert.equal(received[0].params.content.includes("must stay out of the channel"), false);
    assert.equal(received[0].params.meta.bridge_run_id, f.runId);
    const stored = await getTask(f.root, PROJECT, task.id);
    assert.equal(stored.status, "pending", "a delivered notice is not a receipt");
    assert.equal(stored.attempts, 0);
  } finally {
    await client.close().catch(() => {});
  }
});

test("an opted-out session advertises no channel and sends nothing", async (t) => {
  const f = await fixture(t);
  await createTask(f.root, { project: PROJECT, title: "Pending work", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  const received = [];
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve("src/server.mjs")],
    // The same window without the opt-in: exactly what a manual launch passes today.
    env: {
      ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
      KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_CHANNEL_POLL_MS: "250",
    },
  });
  const client = new Client({ name: "channel-optout", version: "0.1.0" });
  client.fallbackNotificationHandler = async (notification) => {
    if (notification.method === CHANNEL_NOTIFICATION) received.push(notification);
  };
  try {
    await client.connect(transport);
    assert.equal(client.getServerCapabilities()?.experimental?.[CHANNEL_CAPABILITY], undefined, "no channel is advertised");
    const tools = await client.listTools();
    assert.ok(tools.tools.length > 0, "the ordinary bridge contract is unchanged");
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.deepEqual(received, [], "an opted-out window receives no events");
  } finally {
    await client.close().catch(() => {});
  }
});

// The tests below cover the six reproduced lifecycle defects. The handshake and mailbox cases
// use the real transport and store; the races inject sources so each one stays deterministic.

const mailboxStart = Date.now() - 3600000;
const stamp = (index) => new Date(mailboxStart + index * 1000).toISOString();
const ownedTask = (patch = {}) => ({
  id: "owned", status: "in_progress", assignedAgentId: AGENT, targetAgentId: AGENT, revision: 4,
  attempts: 1, maxAttempts: 3, workflowId: "w-owned", execution: { agentId: AGENT, attempt: 1 }, ...patch,
});
const pendingTask = (index) => ({
  id: `task-${index}`, status: "pending", targetAgentId: AGENT, attempts: 0, maxAttempts: 2,
  revision: 1, workflowId: `w-${index}`,
});
const counts = (sent) => sent.map((params) => params.meta.bridge_event_count);

// Seed only this test's disposable store so large mailboxes and identical timestamps remain
// deterministic. Selection and acknowledgements still use the real workflow implementation.
async function fixtureMail(f, mail) {
  const file = path.join(f.root, PROJECT, "workflow-state.json");
  const state = JSON.parse(await readFile(file, "utf8"));
  state.messages = mail.map((message) => ({
    schemaVersion: 1, project: PROJECT, fromAgentId: "codex-desktop-fixture",
    kind: "review", body: "Synthetic feedback.", ...message,
  }));
  await writeFile(file, JSON.stringify(state));
}

const mailbox = (count, sameTimestamp = false) => Array.from({ length: count }, (_, index) => ({
  id: `m-${String(index).padStart(4, "0")}`, status: "unread", toAgentId: AGENT, taskId: "owned",
  createdAt: stamp(sameTimestamp ? 0 : index),
}));

test("nothing is written before the client finishes the MCP handshake", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f.root, { project: PROJECT, title: "Handshake gate", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  const received = [];
  const replies = new Map();
  let announce;
  const announced = new Promise((resolve) => { announce = resolve; });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve("src/server.mjs")],
    env: {
      ...process.env, KELIVO_BRIDGE_ROOT: f.root, KELIVO_BRIDGE_PROJECT: PROJECT, KELIVO_BRIDGE_AGENT_ID: AGENT,
      KELIVO_BRIDGE_TERMINAL_ID: f.terminalId, KELIVO_BRIDGE_RUN_ID: f.runId, KELIVO_BRIDGE_AUTO_RECEIVE: "1",
      KELIVO_BRIDGE_CHANNEL_POLL_MS: "250",
    },
  });
  transport.onmessage = (message) => {
    if (message.method === CHANNEL_NOTIFICATION) { received.push(message); announce(); }
    if (message.id !== undefined) replies.get(message.id)?.(message);
  };
  try {
    await transport.start();
    // A connected stdio transport is not a session yet. Several poll intervals pass here, and
    // an event written now could be discarded by the client while counting as announced.
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.deepEqual(received, [], "a launched but unhandshaked session is never notified");

    const initialized = new Promise((resolve) => replies.set(1, resolve));
    await transport.send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "handshake-probe", version: "0.1.0" } },
    });
    const response = await initialized;
    assert.deepEqual(response.result?.capabilities?.experimental?.[CHANNEL_CAPABILITY], {}, "the channel is advertised");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.deepEqual(received, [], "an initialize request without its notification is not a ready session");

    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await announced;
    assert.equal(received.length, 1, "one notice arrives once the session is ready");
    assert.match(received[0].params.content, new RegExp(task.id));
    assert.equal(received[0].params.meta.bridge_run_id, f.runId);
  } finally {
    await transport.close().catch(() => {});
  }
});

test("more eligible tasks than one notice holds are announced across later notices", async (t) => {
  const f = await fixture(t);
  const tasks = Array.from({ length: 12 }, (_, index) => pendingTask(index + 1));
  const sent = [];
  const poll = inbox(f, sent, { deps: { listTasks: async () => tasks, readMessages: async () => [] } });
  for (let cycle = 0; cycle < 8; cycle += 1) await poll.schedule();
  const announced = sent.flatMap((params) => params.meta.bridge_task_ids.split(","));
  assert.equal(sent.length, 4, "twelve tasks need four bounded notices");
  assert.equal(announced.length, new Set(announced).size, "no task is announced twice");
  assert.deepEqual(new Set(announced), new Set(tasks.map((task) => task.id)), "every eligible task is announced");
  poll.stop();
});

test("feedback beyond one notice is deferred, not suppressed", async (t) => {
  const f = await fixture(t);
  const mail = Array.from({ length: 12 }, (_, index) => ({
    id: `m-${index + 1}`, status: "unread", toAgentId: AGENT, taskId: "owned", createdAt: stamp(index),
  }));
  await fixtureMail(f, mail);
  const sent = [];
  const poll = inbox(f, sent, { deps: { listTasks: async () => [ownedTask()] } });
  await poll.schedule();
  await poll.schedule();
  await poll.schedule();
  assert.deepEqual(counts(sent), ["8", "4"], "the first notice is bounded and the rest follow once");

  mail.push({ id: "m-13", status: "unread", toAgentId: AGENT, taskId: "owned", createdAt: stamp(12) });
  await fixtureMail(f, mail);
  await poll.schedule();
  assert.deepEqual(counts(sent), ["8", "4", "1"], "an older announced batch does not hide newer feedback");
  assert.equal(poll.tracked, 13, "every announced item is remembered exactly once");
  poll.stop();
});

test("current feedback is not hidden behind an unrelated mailbox", async (t) => {
  const f = await fixture(t);
  const task = await createTask(f.root, { project: PROJECT, title: "Owned execution", goal: "Synthetic goal.", targetAgentId: AGENT, maxAttempts: 2 });
  const other = await createTask(f.root, { project: PROJECT, title: "Another conversation", goal: "Synthetic goal.", maxAttempts: 2 });
  await claimTask(f.root, { project: PROJECT, taskId: task.id, agentId: AGENT, expectedRevision: task.revision });
  for (const message of await readMessages(f.root, { project: PROJECT, toAgentId: AGENT })) {
    await acknowledgeMessage(f.root, { project: PROJECT, messageId: message.id, agentId: AGENT });
  }
  // A mailbox longer than one page, addressed to another window.
  for (let index = 0; index < 51; index += 1) {
    await sendMessage(f.root, {
      project: PROJECT, fromAgentId: "codex-desktop-fixture", toAgentId: "other-window", taskId: other.id,
      body: `Synthetic unrelated note ${index}.`, kind: "status",
    });
  }
  const sent = [];
  const poll = inbox(f, sent);
  await poll.schedule();
  assert.deepEqual(sent, [], "unrelated conversations are not news for this window");

  await sendMessage(f.root, {
    project: PROJECT, fromAgentId: "codex-desktop-fixture", toAgentId: AGENT, taskId: task.id,
    body: "Synthetic current reviewer note.", kind: "review",
  });
  await poll.schedule();
  assert.equal(sent.length, 1, "current feedback is announced despite the older mailbox");
  assert.match(sent[0].content, new RegExp(task.id));
  assert.equal(sent[0].content.includes(other.id), false, "the unrelated task is not mentioned");
  assert.equal(sent[0].content.includes("Synthetic current reviewer note"), false, "no message body crosses the channel");
  poll.stop();
});

test("mail past an already-announced page is still found", async (t) => {
  const f = await fixture(t);
  await fixtureMail(f, mailbox(60));
  const reads = [];
  const sent = [];
  const poll = inbox(f, sent, {
    deps: {
      listTasks: async () => [ownedTask()],
      readMessages: async (_root, input) => {
        reads.push(input);
        return readMessages(_root, input);
      },
    },
  });
  for (let cycle = 0; cycle < 12; cycle += 1) await poll.schedule();
  assert.ok(reads.every((input) => input.toAgentId === AGENT && input.includeBroadcast === false), "the recipient is filtered before the page limit");
  assert.ok(reads.every((input) => input.limit <= 100), "each source read remains bounded");
  assert.equal(counts(sent).reduce((total, count) => total + Number(count), 0), 60, "all sixty items are announced");
  assert.equal(poll.tracked, 60, "each item is remembered once, so none repeats");
  poll.stop();
});

for (const [name, count, sameTimestamp] of [
  ["same-timestamp mail beyond one page", 60, true],
  ["mail beyond the old four-page budget", 260, false],
]) {
  test(`${name} is all announced once without a receipt`, async (t) => {
    const f = await fixture(t);
    await fixtureMail(f, mailbox(count, sameTimestamp));
    const sent = [];
    const poll = inbox(f, sent, { deps: { listTasks: async () => [ownedTask()] } });
    for (let cycle = 0; cycle < Math.ceil(count / 8) + 3; cycle += 1) await poll.schedule();
    assert.equal(counts(sent).reduce((total, value) => total + Number(value), 0), count);
    assert.equal(poll.tracked, count, "all unresolved mail keeps its dedupe key");
    assert.ok(counts(sent).every((value) => Number(value) <= 8), "each notice stays small");
    poll.stop();
  });
}

test("a full inbox defers new mail until receipts free space without repeating old mail", async (t) => {
  const f = await fixture(t);
  const mail = mailbox(520, true);
  await fixtureMail(f, mail);
  const sent = [];
  const poll = inbox(f, sent, { deps: { listTasks: async () => [ownedTask()] } });
  for (let cycle = 0; cycle < 72; cycle += 1) {
    await poll.schedule();
    assert.ok(poll.tracked <= 512, "tracking never exceeds capacity, including after a send");
  }
  const announcedCount = () => counts(sent).reduce((total, value) => total + Number(value), 0);
  assert.equal(announcedCount(), 512, "unresolved keys are kept instead of evicted and re-announced");
  const state = JSON.parse(await readFile(path.join(f.root, PROJECT, "workflow-state.json"), "utf8"));
  assert.equal(state.messages.filter((message) => message.status === "unread").length, 520,
    "notifications neither acknowledge old mail nor discard the waiting items");

  for (const message of mail.slice(0, 8)) {
    await acknowledgeMessage(f.root, { project: PROJECT, messageId: message.id, agentId: AGENT });
  }
  await poll.schedule();
  assert.equal(announcedCount(), 520, "the remaining eight items arrive after explicit receipts");
  assert.equal(poll.tracked, 512);
  await poll.schedule();
  assert.equal(announcedCount(), 520, "still-pending mail is not repeated after capacity is released");
  poll.stop();
});

test("a run superseded while a read is pending never announces", async (t) => {
  const f = await fixture(t);
  const sent = [];
  const poll = inbox(f, sent, {
    deps: {
      // The relaunch lands while this read is still pending, exactly as a slow store would.
      listTasks: async () => { await f.write({ runId: randomUUID() }); return [pendingTask(1)]; },
      readMessages: async () => [],
    },
  });
  const result = await poll.schedule();
  assert.equal(result.state, "superseded", "the replaced run gives up the channel");
  assert.deepEqual(sent, [], "no late notice is written for a run that no longer owns the window");
  assert.equal(poll.stopped, true);
  assert.equal(poll.tracked, 0, "nothing unsent is remembered as announced");
});

test("stopping while a read is pending cancels the notice", async (t) => {
  const f = await fixture(t);
  const sent = [];
  let poll;
  poll = inbox(f, sent, {
    deps: { listTasks: async () => { poll.stop(); return [pendingTask(1)]; }, readMessages: async () => [] },
  });
  const result = await poll.schedule();
  assert.equal(result.state, "stopped", "a closed session is not notified after its read resolves");
  assert.deepEqual(sent, []);
  assert.equal(poll.tracked, 0);
});

test("an ambiguous write failure is terminal for the run and never resent", async (t) => {
  const f = await fixture(t);
  let attempts = 0;
  const poll = createChannelInbox({
    root: f.root, identity: f.identity,
    // No 'closed' or 'not connected' text: the delivery is simply unknown.
    notify: async () => { attempts += 1; throw new Error("write failed"); },
    deps: { listTasks: async () => [pendingTask(1)], readMessages: async () => [] },
  });
  const result = await poll.schedule();
  assert.equal(result.state, "undelivered");
  assert.equal(attempts, 1, "an ambiguously delivered notice is written once");
  assert.equal(poll.stopped, true, "the run stops instead of retrying");
  assert.equal(poll.tracked, 0, "a failed write is not remembered as sent");
  await poll.schedule();
  assert.equal(attempts, 1, "a stopped poll does not keep writing");
});

test("a slow read cannot queue a backlog of polls", async (t) => {
  const f = await fixture(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let reads = 0;
  const sent = [];
  const poll = inbox(f, sent, {
    deps: {
      listTasks: async () => { reads += 1; if (reads === 1) await gate; return []; },
      readMessages: async () => [],
    },
  });
  const pending = Array.from({ length: 6 }, () => poll.schedule());
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(reads, 1, "only one poll is in flight while the source is blocked");
  release();
  await Promise.all(pending);
  assert.equal(reads, 2, "six ticks behind a blocked read collapse into one follow-up");
  poll.stop();
  await poll.schedule();
  assert.equal(reads, 2, "a stopped poll schedules no further work");
});

test("the timer rests between polls and stop cancels future work", async (t) => {
  const f = await fixture(t);
  let reads = 0;
  const sent = [];
  const poll = inbox(f, sent, {
    deps: {
      listTasks: async () => { reads += 1; await new Promise((resolve) => setTimeout(resolve, 200)); return []; },
      readMessages: async () => [],
    },
  });
  // Reads take longer than the 250 ms interval, so a ticking timer would outrun them.
  await poll.start();
  await new Promise((resolve) => setTimeout(resolve, 700));
  const ticked = reads;
  assert.ok(ticked >= 2, "the timer keeps polling");
  assert.ok(ticked <= 3, `the interval measures rest between polls, not a backlog (${ticked})`);
  poll.stop();
  await poll.settled();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(reads, ticked, "stop cancels the next tick");
});
