import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { startTerminalTitleActivity } from "../src/terminal-title-activity.mjs";

async function fixture(t) {
  const runId = randomUUID();
  const record = { id: randomUUID(), runId, nativeSessionId: randomUUID(), agentType: "codex",
    title: "自定义窗口名", homeDirectory: "D:/synthetic-title", nativeTabIdentity: { schemaVersion: 1, runId } };
  const frames = new Set(), titles = [], settledRepaints = new Set();
  let changes, reads = 0, activity = null, watchClosed = false, waitForRead;
  t.mock.method(globalThis, "setInterval", callback => { frames.add(callback); return { callback, unref() {} }; });
  t.mock.method(globalThis, "clearInterval", timer => { if (timer) frames.delete(timer.callback); });
  t.mock.method(globalThis, "setTimeout", callback => { settledRepaints.add(callback); return { callback, unref() {} }; });
  t.mock.method(globalThis, "clearTimeout", timer => { if (timer) settledRepaints.delete(timer.callback); });
  const handle = startTerminalTitleActivity(record, {
    writeTitle: title => titles.push(title),
    readActivity: async () => { reads++; if (waitForRead) await waitForRead; return activity; },
    watchDirectory: (_path, options, callback) => {
      assert.equal(options.persistent, false); changes = callback;
      return Object.assign(new EventEmitter(), { close() { watchClosed = true; } });
    },
  });
  t.after(() => handle.close());
  return { handle, record, frames, titles, changes, settledRepaints,
    setActivity: value => { activity = value; }, setWait: value => { waitForRead = value; },
    reads: () => reads, watchClosed: () => watchClosed,
    settle: () => new Promise(resolve => setImmediate(resolve)),
    tick: () => { for (const callback of frames) callback(); },
    settleTitle: () => { for (const callback of [...settledRepaints]) { settledRepaints.delete(callback); callback(); } } };
}

test("custom names retain a working spinner with no file reads during animation", async t => {
  const f = await fixture(t);
  assert.equal(f.titles.at(-1), "\x1b]0;自定义窗口名\x07"); assert.equal(f.frames.size, 0);
  f.setActivity({ phase: "working", event: "UserPromptSubmit" }); await f.handle.setRunning(true);
  const reads = f.reads();
  assert.equal(f.frames.size, 1); assert.match(f.titles.at(-1), /^\x1b\]0;⠋ 自定义窗口名\x07$/);
  for (let i = 0; i < 25; i++) f.tick();
  assert.equal(f.reads(), reads); assert.ok(new Set(f.titles.slice(-20)).size > 1);
  assert.ok(f.titles.every(title => title.endsWith("自定义窗口名\x07")));
});

test("idle, permissions, errors, interruptions and exit stop the animation", async t => {
  const f = await fixture(t); await f.handle.setRunning(true);
  for (const state of [{ phase: "idle" }, { phase: "needs_input" }, { phase: "error" }, { phase: "working", event: "Interrupt" }, null]) {
    f.setActivity({ phase: "working" }); f.changes("rename", "bridge-activity.json"); await f.settle();
    assert.equal(f.frames.size, 1);
    f.setActivity(state); f.changes("rename", "bridge-activity.json"); await f.settle();
    assert.equal(f.frames.size, 0); assert.equal(f.titles.at(-1), "\x1b]0;自定义窗口名\x07");
  }
  f.setActivity({ phase: "working" }); await f.handle.update(f.record);
  assert.equal(f.frames.size, 1); await f.handle.setRunning(false); assert.equal(f.frames.size, 0);
  f.changes("rename", "bridge-activity.json"); await f.settle(); assert.equal(f.frames.size, 0);
});

test("activity reads coalesce, ignore unrelated files and cannot paint after close", async t => {
  const f = await fixture(t); await f.handle.setRunning(true); const reads = f.reads();
  f.changes("change", "unrelated.log"); await f.settle(); assert.equal(f.reads(), reads);
  let release; f.setWait(new Promise(resolve => { release = resolve; })); f.setActivity({ phase: "working" });
  f.changes("rename", "bridge-activity.json"); await f.settle();
  for (let i = 0; i < 50; i++) f.changes("rename", "bridge-activity.json");
  await f.settle(); assert.equal(f.reads(), reads + 1);
  const closing = f.handle.close(), count = f.titles.length; release(); await closing;
  assert.equal(f.titles.length, count); assert.equal(f.frames.size, 0); assert.equal(f.watchClosed(), true);
});

test("names and guard waits follow the runner without creating another animation", async t => {
  const f = await fixture(t); f.setActivity({ phase: "working" }); await f.handle.setRunning(true);
  await f.handle.update({ ...f.record, title: "另一个名字" });
  assert.equal(f.frames.size, 1); assert.match(f.titles.at(-1), /另一个名字\x07$/);
  await f.handle.update({ ...f.record, codexRecovery: { runId: f.record.runId, state: "waiting_for_retry" } });
  assert.equal(f.frames.size, 0); assert.equal(f.titles.at(-1), "\x1b]0;自定义窗口名\x07");
});

test("a newer native hook restores the spinner while an older guard poll still reports a wait", async t => {
  const f = await fixture(t);
  const old = "2026-11-29T12:00:00.000Z", resumed = "2026-11-29T12:00:01.000Z";
  f.setActivity({ phase: "working", event: "PreToolUse", updatedAt: old });
  await f.handle.setRunning(true);
  for (const state of ["waiting_for_retry", "waiting_for_turn", "waiting_for_user", "unavailable"]) {
    await f.handle.update({ ...f.record, codexRecovery: { runId: f.record.runId, state, checkedAt: old } });
    f.setActivity({ phase: "working", event: "PreToolUse", updatedAt: resumed });
    f.changes("rename", "bridge-activity.json"); await f.settle();
    assert.equal(f.frames.size, 1, state);
    const reads = f.reads(); f.tick(); f.tick(); assert.equal(f.reads(), reads);
    f.setActivity({ phase: "working", event: "PreToolUse", updatedAt: old });
    await f.handle.update({ ...f.record, codexRecovery: { runId: f.record.runId, state, checkedAt: resumed } });
    assert.equal(f.frames.size, 0, "a later real wait still stops the spinner");
  }
});

test("idle title is repainted after a hook restores a captured spinner and on the existing heartbeat", async t => {
  const f = await fixture(t); f.setActivity({ phase: "working" }); await f.handle.setRunning(true);
  const captured = f.titles.at(-1), base = "\x1b]0;自定义窗口名\x07";
  f.setActivity({ phase: "idle", event: "Stop" }); f.changes("rename", "bridge-activity.json"); await f.settle();
  assert.equal(f.titles.at(-1), base); assert.equal(f.frames.size, 0);
  const reads = f.reads();
  f.titles.push(captured); f.settleTitle();
  assert.equal(f.titles.at(-1), base); assert.equal(f.settledRepaints.size, 0); assert.equal(f.reads(), reads);
  f.titles.push(captured);
  await f.handle.update(f.record, undefined, { reassertIdle: true, refreshActivity: false });
  assert.equal(f.titles.at(-1), base); assert.equal(f.reads(), reads); assert.equal(f.frames.size, 0);
});

test("a new turn and closing cancel the delayed idle repaint", async t => {
  const f = await fixture(t); f.setActivity({ phase: "working" }); await f.handle.setRunning(true);
  f.setActivity({ phase: "idle" }); await f.handle.update(f.record);
  assert.equal(f.settledRepaints.size, 1);
  f.setActivity({ phase: "working" }); await f.handle.update(f.record);
  assert.equal(f.settledRepaints.size, 0); assert.equal(f.frames.size, 1);
  f.settleTitle(); assert.match(f.titles.at(-1), /⠋ 自定义窗口名/);
  await f.handle.close(); assert.equal(f.settledRepaints.size, 0);
});
