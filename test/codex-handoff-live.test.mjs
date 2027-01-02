import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { inspectCodexHandoffTurn } from "../src/codex-live-control.mjs";

function fixture() {
  const runId = randomUUID();
  const record = { id: randomUUID(), runId, nativeSessionId: randomUUID(), cwd: path.resolve("fixture-work"),
    cliPid: 703, nativeControlEnabled: true, nativeControl: { state: "ready", id: randomUUID(), runId, pid: 703 } };
  const identity = { terminalId: record.id, runId, sessionId: record.nativeSessionId };
  const thread = { id: record.nativeSessionId, source: "vscode", status: { type: "idle" }, archived: false, cwd: record.cwd };
  const turn = { id: randomUUID(), status: "completed", itemsView: "notLoaded", items: [], completedAt: 123 };
  const calls = [], connections = [];
  const responses = [{ thread }, { data: [], nextCursor: null }, { data: [turn] }, { thread: structuredClone(thread) }];
  const deps = { withLiveControl: async (bound, work) => {
    connections.push(bound);
    return work(async (method, params) => {
      calls.push({ method, params });
      return responses[calls.length - 1];
    });
  } };
  return { record, identity, thread, turn, calls, connections, responses, deps };
}

test("reads idle, empty queue, latest completed turn and idle again in one owned connection", async () => {
  const { record, identity, turn, calls, connections, deps } = fixture();
  assert.deepEqual(await inspectCodexHandoffTurn(record, deps), { ...identity, queueEmpty: true,
    turn: { source: "owned_live_server", threadId: identity.sessionId, threadStatus: "idle", id: turn.id,
      status: "completed", controlId: record.nativeControl.id, completedAt: 123_000 } });
  assert.deepEqual(connections, [record]);
  const read = { method: "thread/read", params: { threadId: identity.sessionId, includeTurns: false } };
  assert.deepEqual(calls, [read, { method: "thread/queue/list", params: { threadId: identity.sessionId, limit: 1 } },
    { method: "thread/turns/list", params: { threadId: identity.sessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" } }, read]);
});

test("a queue item or queue cursor prevents idle proof without reading turn history", async () => {
  for (const queue of [{ data: [{ id: randomUUID() }] }, { data: [], nextCursor: "more" }]) {
    const { record, identity, responses, calls, deps } = fixture();
    responses[1] = queue;
    assert.deepEqual(await inspectCodexHandoffTurn(record, deps), { ...identity, queueEmpty: false });
    assert.deepEqual(calls.map(call => call.method), ["thread/read", "thread/queue/list"]);
  }
});

test("rejects unrelated control identities before connecting", async () => {
  for (const [code, change] of [
    ["native_control_unsupported", record => { record.nativeControlEnabled = false; }],
    ["native_control_unsupported", record => { record.nativeControl.runId = randomUUID(); }],
    ["native_control_changed", record => { record.nativeControl.id = "unknown"; }],
    ["native_control_changed", record => { record.nativeControl.pid++; }],
    ["native_control_changed", record => { record.nativeSessionId = "unknown"; }],
  ]) {
    const { record, connections, deps } = fixture();
    change(record);
    await assert.rejects(inspectCodexHandoffTurn(record, deps), { code });
    assert.deepEqual(connections, []);
  }
});

test("both thread reads must remain idle and owned by this session", async () => {
  for (const index of [0, 3]) for (const change of [
    thread => { thread.status.type = "active"; },
    thread => { thread.status.type = "notLoaded"; },
    thread => { thread.id = randomUUID(); },
    thread => { thread.cwd = path.resolve("other-workspace"); },
    thread => { thread.source = "unknown"; },
    thread => { thread.archived = true; },
  ]) {
    const { record, responses, deps } = fixture();
    change(responses[index].thread);
    await assert.rejects(inspectCodexHandoffTurn(record, deps), { code: "native_control_changed" });
  }
});

test("native acceptance refuses partial source snapshots and incomplete empty queues before stopping", async () => {
  for (const index of [0, 1, 2, 3]) {
    const { record, responses, deps } = fixture();
    responses[index].partial = true;
    await assert.rejects(inspectCodexHandoffTurn(record, deps), { code: "native_control_changed" });
  }
  for (const queue of [{ data: [] }, { data: [], nextCursor: null, prevCursor: "earlier" }]) {
    const { record, responses, deps } = fixture();
    responses[1] = queue;
    await assert.rejects(inspectCodexHandoffTurn(record, deps), { code: "native_control_changed" });
  }
});

test("unknown queue or newest turn cannot authorize a handoff", async () => {
  for (const change of [
    ({ responses }) => { responses[1] = {}; },
    ({ responses }) => { responses[1].nextCursor = {}; },
    ({ responses }) => { responses[2] = { data: [] }; },
    ({ responses, turn }) => { responses[2].data.push(turn); },
    ({ turn }) => { turn.id = "unknown"; },
    ({ turn }) => { turn.status = "inProgress"; },
    ({ turn }) => { turn.status = "interrupted"; },
    ({ turn }) => { turn.itemsView = "summary"; },
    ({ turn }) => { turn.items = [{}]; },
    ({ turn }) => { turn.completedAt = null; },
    ({ turn }) => { turn.completedAt = Infinity; },
  ]) {
    const row = fixture();
    change(row);
    await assert.rejects(inspectCodexHandoffTurn(row.record, row.deps), { code: "native_control_changed" });
  }
});
