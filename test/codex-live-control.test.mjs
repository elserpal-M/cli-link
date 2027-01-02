import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { readCodexHandoffDelivery, withCodexHandoffTarget } from "../src/codex-live-control.mjs";

function fixture() {
  const runId = randomUUID(), threadId = randomUUID(), clientUserMessageId = randomUUID();
  const record = { id: randomUUID(), runId, nativeSessionId: threadId, cwd: path.resolve("fixture"), cliPid: 700,
    nativeControlEnabled: true, nativeControl: { id: randomUUID(), runId, state: "ready", pid: 700 } };
  const input = [{ type: "text", text: "Continue", text_elements: [] }];
  const queued = { id: randomUUID(), threadId, clientUserMessageId, input };
  const turn = { id: randomUUID(), threadId, itemsView: "summary", status: "inProgress",
    items: [{ type: "userMessage", id: randomUUID(), clientId: clientUserMessageId, content: input }] };
  const queue = { data: [], nextCursor: null }, turns = { data: [], nextCursor: null };
  const ack = { queuedSubmission: queued }, calls = [];
  const replies = { "thread/read": { thread: { id: threadId, source: "cli", cwd: record.cwd,
    status: { type: "idle" }, canAcceptDirectInput: true } }, "thread/queue/add": ack,
    "thread/queue/list": queue, "thread/turns/list": turns };
  const deps = { signal: new AbortController().signal, withLiveControl: (_, work) => work(async method => {
    calls.push(method);
    return replies[method];
  }) };
  const read = () => readCodexHandoffDelivery(record, deps);
  const send = () => withCodexHandoffTarget(record, { ...deps, observe: () => true }, async (_, add) =>
    Boolean(await add({ clientUserMessageId, prompt: "Continue" })));
  return { queue, turns, turn, queued, ack, calls, read, send };
}

const changed = { code: "native_control_changed" };

test("incomplete empty pages and queue cursors are not proof of first delivery", async () => {
  for (const queued of [true, false]) {
    for (const page of ["queue", "turns"]) {
      for (const cursor of ["prevCursor", "backwardsCursor", "nextCursor"]) {
        const f = fixture();
        if (queued) f.queue.data.push(f.queued);
        else f.turns.data.push(f.turn);
        f[page][cursor] = "anchor";
        if (!queued && page === "turns" && cursor === "backwardsCursor") {
          assert.equal((await f.read()).firstTurn.id, f.turn.id);
        } else await assert.rejects(f.read(), changed);
      }
    }
  }
});

test("queue/add rejects a conflicting envelope or submission identity without resending", async () => {
  for (const field of ["ack", "queued"]) {
    const f = fixture();
    f[field].threadId = randomUUID();
    assert.equal(await f.send(), false);
    assert.equal(f.calls.filter(method => method === "thread/queue/add").length, 1);
  }
});

test("readback never overwrites conflicting queue, page, turn or user item identities", async () => {
  for (const field of ["queue", "queued", "turns", "turn", "message"]) {
    const f = fixture();
    if (field.startsWith("queue")) f.queue.data.push(f.queued);
    else f.turns.data.push(f.turn);
    (field === "message" ? f.turn.items[0] : f[field]).threadId = randomUUID();
    await assert.rejects(f.read(), changed);
    assert.ok(!f.calls.includes("thread/queue/add"));
  }
});
