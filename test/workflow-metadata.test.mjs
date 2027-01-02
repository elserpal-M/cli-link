import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { parseWorkflowMetadata, parseWorkflowMetadataAsync, projectWorkflowMetadata } from "../src/workflow-metadata.mjs";

const fixture = () => ({
  schemaVersion: 2, revision: 8, agents: [{ agentId: "owner", displayName: "负责窗口" }],
  tasks: [{ id: "work", title: "中文😀 \\\" } ] , :", status: "blocked", attempts: 1, maxAttempts: 1,
    replyToAgentId: "owner", attemptGeneration: 4, dispatchBlocked: true, dispatchBlocks: [{ agentId: "owner", reason: "unconfirmed" }],
    workspacePath: "D:/synthetic", dependsOnTaskId: "parent", summary: "Current result", nextAction: "Needs a decision",
    needsInput: { question: "PRIVATE_QUESTION" }, goal: "PRIVATE_GOAL", verification: "PRIVATE_VERIFY",
    checkpoint: { summary: "PRIVATE_CHECKPOINT" }, resultHistory: [{ summary: "PRIVATE_OLD" }],
    terminalOutput: [{ text: "PRIVATE_OUTPUT" }], execution: { agentId: "worker", attempt: 1, model: "fixture", private: "PRIVATE" },
    run: { runId: "run", terminalId: "window", runnerPid: 123, private: "PRIVATE" },
    progress: { updatedAt: "2026-12-01T00:00:00Z", stage: "waiting", private: "PRIVATE" },
    instructions: [{ requestId: "instruction", status: "queued", body: "PRIVATE_INSTRUCTION" }] }, null],
  messages: [{ id: "message", status: "unread", kind: "question", taskId: "work", toAgentId: "owner", body: "PRIVATE_MESSAGE" }, null],
  packets: [{ id: "packet", metadata: { taskId: "work" }, body: "PRIVATE_REPORT" }],
  cliChannelSettings: { revision: 2, selections: { codex: "channel" } },
  workDeletions: [{ state: "complete", taskIds: ["deleted"], packetIds: ["old-packet"] }],
});

test("metadata keeps routing, pending input and state while releasing each saved body", () => {
  const state = fixture(), parsed = parseWorkflowMetadata(Buffer.from(JSON.stringify(state)));
  assert.equal(parsed.schemaVersion, 2); assert.equal(parsed.revision, 8);
  assert.equal(parsed.tasks[0].title, state.tasks[0].title);
  assert.deepEqual(parsed.tasks[0].needsInput, {});
  assert.deepEqual(parsed.tasks[0].instructions, [{ requestId: "instruction", status: "queued" }]);
  assert.deepEqual(parsed.tasks[0].dispatchBlocks, state.tasks[0].dispatchBlocks);
  assert.equal(parsed.tasks[0].attemptGeneration, 4);
  assert.equal(parsed.tasks[0].dependsOnTaskId, "parent");
  assert.equal(parsed.tasks[0].workspacePath, "D:/synthetic");
  assert.deepEqual(parsed.tasks[0].execution, { agentId: "worker", attempt: 1, model: "fixture" });
  assert.deepEqual(parsed.tasks[0].run, { runId: "run", terminalId: "window", runnerPid: 123 });
  assert.deepEqual(parsed.messages, [{ id: "message", status: "unread", kind: "question", taskId: "work", toAgentId: "owner" }, null]);
  assert.deepEqual(parsed.packets, []);
  assert.deepEqual(parsed.workDeletions, state.workDeletions);
  assert.deepEqual(parsed.cliChannelSettings, state.cliChannelSettings);
  assert.doesNotMatch(JSON.stringify(parsed), /PRIVATE/);
  assert.equal(state.tasks[0].goal, "PRIVATE_GOAL");
});

test("metadata binds the checkpoint sequence to this attempt without retaining its contents", () => {
  const state = fixture(), task = state.tasks[0];
  task.assignedAgentId = "worker";
  Object.assign(task.execution, { startedAt: "2026-01-01T00:00:00Z", agentType: "codex", runtime: "external" });
  Object.assign(task.checkpoint, { attempt: 1, agentId: "worker", execution: { ...task.execution }, sequence: 7 });
  const check = sequence => {
    const projection = parseWorkflowMetadata(Buffer.from(JSON.stringify(state)));
    assert.deepEqual(projection, projectWorkflowMetadata(state));
    assert.equal(projection.tasks[0].checkpointSequence, sequence);
    assert.doesNotMatch(JSON.stringify(projection), /PRIVATE/);
  };
  check(7);
  task.checkpoint.execution.agentId = "other";
  check(0);
  task.checkpoint.attempt = 0;
  check(null);
  delete task.checkpoint;
  check(undefined);
});

test("record splitting agrees with native JSON for whitespace, escapes, nested values and key order", () => {
  const values = ["", "\\", '\"', 'x\\\\\\\"y', "{}[],:", "中文😀", "\ud800", "\n\r\t\b\f\0", null, false, 0, -0, 1e-9,
    [1, { a: [true, null, "nested"] }]];
  for (const value of values) for (const indent of [undefined, 2, "\t"]) {
    const state = fixture(); state.tasks[0].title = value;
    state.packets[0].body = value; state.extra = { value, nested: [value] };
    const ordered = Object.fromEntries(Object.entries(state).reverse());
    const input = " \r\n" + JSON.stringify(ordered, null, indent) + "\t ";
    assert.deepEqual(parseWorkflowMetadata(Buffer.from(input)), projectWorkflowMetadata(JSON.parse(input)));
  }
  const repeated = '{"schemaVersion":1,"tasks":[{"id":"old"}],"schemaVersion":2,"tasks":[{"id":"new"}],"packets":[],"__proto__":{"safe":true}}';
  const parsed = parseWorkflowMetadata(Buffer.from(repeated));
  assert.deepEqual(parsed, projectWorkflowMetadata(JSON.parse(repeated)));
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  assert.equal(Object.hasOwn(parsed, "__proto__"), true); assert.equal(parsed.tasks[0].id, "new");
});

test("discarded collections are still validated and corrupt syntax cannot yield a display snapshot", () => {
  const invalid = ["", "{", '{"schemaVersion":2,}', '{"schemaVersion":2 "tasks":[]}', '{"schemaVersion":2}:',
    '{"schemaVersion":2,"packets":[,]}', '{"schemaVersion":2,"packets":[1,]}', '{"schemaVersion":2,"packets":[1 2]}',
    '{"schemaVersion":2,"packets":[{"body":tru}]}', '{"schemaVersion":2,"packets":[{"body":"raw\nline"}]}',
    '{"schemaVersion":2,"packets":[{"body":"\\q"}]}', '{"schemaVersion":2,"packets":[{"body":"\\uZZZZ"}]}',
    '{"schemaVersion":2,"packets":[[}]}', '{"schemaVersion":2,"packets":[{"body":01}]}',
    '{"schemaVersion":2,"packets":[{"body":NaN}]}', '{"schemaVersion":2,"packets":[{"body":Infinity}]}',
    '{"schemaVersion":2,"packets":[{"body":"unterminated}]}', '{"schemaVersion":2,"packets":[{}] /* comment */}',
    '{"schemaVersion":2,"tasks":[{}', '{"schemaVersion":2,"tasks" []}', '{"schemaVersion":2,1:2}',
    '{"schemaVersion":2}{}', '{"schemaVersion":2,"packets":[truefalse]}'];
  for (const input of invalid) {
    assert.throws(() => JSON.parse(input), SyntaxError, input);
    assert.throws(() => parseWorkflowMetadata(Buffer.from(input)), SyntaxError, input);
  }
  for (const value of [1, null, "2"]) assert.throws(() => parseWorkflowMetadata(Buffer.from(JSON.stringify({ schemaVersion: value, tasks: [] }))), /Unsupported workflow state version/);
});

test("metadata decoding never creates a whole-history string or retains report bodies", () => {
  const state = fixture(), body = "synthetic 中文😀".repeat(300);
  state.tasks = Array.from({ length: 80 }, (_, i) => ({ id: `task-${i}`, title: `Work ${i}`, goal: body }));
  state.messages = Array.from({ length: 80 }, (_, i) => ({ id: `msg-${i}`, kind: "status", body }));
  state.packets = Array.from({ length: 80 }, (_, i) => ({ id: `packet-${i}`, body }));
  const bytes = Buffer.from(JSON.stringify(state)), original = bytes.toString, sizes = [];
  bytes.toString = function (...args) { sizes.push((args[2] ?? this.length) - (args[1] ?? 0)); return original.apply(this, args); };
  const projected = parseWorkflowMetadata(bytes);
  assert.equal(projected.tasks.length, 80); assert.equal(projected.messages.length, 80); assert.deepEqual(projected.packets, []);
  assert.ok(sizes.length >= 240); assert.ok(Math.max(...sizes) < bytes.length / 100);
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) < bytes.length / 30);
});

test("unselected legacy instruction shapes do not break notification discovery", () => {
  const state = fixture(); state.tasks[0].instructions = "Old textual instructions";
  const metadata = parseWorkflowMetadata(Buffer.from(JSON.stringify(state)));
  assert.equal(metadata.tasks[0].replyToAgentId, "owner");
  assert.equal(metadata.tasks[0].instructions, state.tasks[0].instructions);
  assert.deepEqual(metadata.messages[0], { id: "message", status: "unread", kind: "question", taskId: "work", toAgentId: "owner" });
});

test("historical record metadata keeps searchable reports without their full body or verification", () => {
  const state = fixture();
  state.packets[0].body = "Synthetic report ".repeat(100);
  state.packets[0].metadata = { taskId: "work", summary: "Full searchable result", verification: "PRIVATE_VERIFY",
    execution: { agentId: "worker", runtime: "external", agentType: "codex" } };
  const result = parseWorkflowMetadata(Buffer.from(JSON.stringify(state)), { includePackets: true });
  assert.deepEqual(result, projectWorkflowMetadata(state, { includePackets: true }));
  assert.equal(result.packets[0].body.length, 240);
  assert.equal(result.packets[0].metadata.summary, state.packets[0].metadata.summary);
  assert.equal(Object.hasOwn(result.packets[0].metadata, "verification"), false);
  assert.deepEqual(projectWorkflowMetadata(result).packets, []);
});

test("large display projections let other callbacks run before decoding finishes without changing their data", async () => {
  const state = fixture(), body = "Synthetic 中文😀 \\\" [ ] }".repeat(100);
  state.tasks = Array.from({ length: 512 }, (_, index) => ({ ...state.tasks[0], id: `work-${index}`, goal: body }));
  state.messages = Array.from({ length: 512 }, (_, index) => ({ id: `message-${index}`, body }));
  state.packets = Array.from({ length: 512 }, (_, index) => ({ id: `packet-${index}`, body }));
  for (const includePackets of [false, true]) {
    const bytes = Buffer.from(JSON.stringify(state)), nativeToString = bytes.toString;
    let decoded = 0, done = false;
    bytes.toString = function (...args) { decoded += (args[2] ?? this.length) - (args[1] ?? 0); return nativeToString.apply(this, args); };
    const result = parseWorkflowMetadataAsync(bytes, { includePackets }).then(value => { done = true; return value; });
    await nextTurn();
    assert.equal(done, false, "unrelated event-loop work gets a turn while the large projection is pending");
    assert.ok(decoded > 0 && decoded < bytes.length);
    assert.deepEqual(await result, projectWorkflowMetadata(state, { includePackets }));
  }
});

test("small async metadata reads do not impose an extra event-loop turn", async () => {
  let callbackRan = false;
  const tick = nextTurn().then(() => { callbackRan = true; });
  const state = fixture();
  assert.deepEqual(await parseWorkflowMetadataAsync(Buffer.from(JSON.stringify(state))), projectWorkflowMetadata(state));
  assert.equal(callbackRan, false);
  await tick;
});

test("cooperative decoding retains native syntax errors, key semantics and full-file validation", async () => {
  const large = JSON.stringify({ schemaVersion: 2, tasks: Array.from({ length: 160 }, (_, index) => ({ id: String(index), goal: "x".repeat(4096) })) });
  for (const tail of ['"packets":[{"body":tru}]}', '"packets":[{"body":"\\q"}]}', '"extra":01}', '"extra":[1,]}']) {
    const bytes = Buffer.from(large.slice(0, -1) + ',' + tail);
    await assert.rejects(parseWorkflowMetadataAsync(bytes), SyntaxError);
  }
  const duplicate = large.slice(0, -1) + ',"tasks":[{"id":"last","title":"中文😀"}],"__proto__":{"safe":true}}';
  const parsed = await parseWorkflowMetadataAsync(Buffer.from(duplicate));
  assert.deepEqual(parsed, projectWorkflowMetadata(JSON.parse(duplicate)));
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype); assert.equal(Object.hasOwn(parsed, "__proto__"), true);
});

test("settings projection preserves every registration field while discarding unrelated records", async () => {
  const state = fixture(); state.agents[0].nested = { supported: [1, "original metadata"] };
  for (const ordered of [state, Object.fromEntries(Object.entries(state).reverse())]) {
    const bytes = Buffer.from(JSON.stringify(ordered));
    const expected = { schemaVersion: 2, revision: state.revision, agents: state.agents, cliChannelSettings: state.cliChannelSettings };
    assert.deepEqual(parseWorkflowMetadata(bytes, { settingsOnly: true }), expected);
    assert.deepEqual(await parseWorkflowMetadataAsync(bytes, { settingsOnly: true }), expected);
    assert.deepEqual(projectWorkflowMetadata(ordered, { settingsOnly: true }), expected);
  }
  const duplicate = '{"schemaVersion":2,"agents":[{"agentId":"old"}],"tasks":[],"agents":[{"agentId":"new"}]}';
  assert.deepEqual(parseWorkflowMetadata(Buffer.from(duplicate), { settingsOnly: true }).agents, [{ agentId: "new" }]);
  for (const tail of ['"packets":[{"body":tru}]}', '"messages":[1,]}', '"tasks":[{"goal":"\\q"}]}', '"extra":01}'])
    await assert.rejects(parseWorkflowMetadataAsync(Buffer.from('{"schemaVersion":2,"agents":[],' + tail), { settingsOnly: true }), SyntaxError);
});

test("dispatch metadata retains its timestamp without exposing the instruction body", async () => {
  const state = fixture();
  state.tasks[0].instructions[0].createdAt = "2026-12-06T00:00:00Z";
  const bytes = Buffer.from(JSON.stringify(state));
  const actual = await parseWorkflowMetadataAsync(bytes);
  assert.deepEqual(actual.tasks[0].instructions, [{ requestId: "instruction", status: "queued", createdAt: "2026-12-06T00:00:00Z" }]);
  assert.deepEqual(actual, projectWorkflowMetadata(state));
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE_INSTRUCTION/);
});

function incremental(input, previousRecords = null, options = {}) {
  const bytes = Buffer.from(typeof input === "string" ? input : JSON.stringify(input));
  const original = bytes.toString; let decodedBytes = 0, hashes;
  bytes.toString = function (...args) {
    decodedBytes += (args[2] ?? this.length) - (args[1] ?? 0);
    return original.apply(this, args);
  };
  const value = parseWorkflowMetadata(bytes, { previousRecords, onRecordHashes: value => { hashes = value; }, ...options });
  return { value, hashes, decodedBytes, bytes: bytes.length };
}

test("a changed heartbeat reuses validated records without decoding private history again", () => {
  const state = fixture(), body = "PRIVATE_SYNTHETIC_HISTORY".repeat(400);
  state.tasks = Array.from({ length: 12 }, (_, i) => ({ ...state.tasks[0], id: `task-${i}`, goal: body }));
  state.messages = Array.from({ length: 12 }, (_, i) => ({ id: `message-${i}`, kind: "status", body }));
  state.packets = Array.from({ length: 12 }, (_, i) => ({ id: `report-${i}`, body }));
  const first = incremental(state);
  const updated = structuredClone(state); updated.revision++; updated.agents[0].lastSeenAt = "2026-12-06T06:00:00Z";
  const next = incremental(updated, first);
  assert.deepEqual(next.value, projectWorkflowMetadata(updated));
  assert.deepEqual(next.hashes, first.hashes);
  assert.ok(next.decodedBytes < first.decodedBytes / 100, "only root settings/keys are decoded for an unchanged historical record");
  assert.doesNotMatch(JSON.stringify(next), /PRIVATE_SYNTHETIC_HISTORY/);
  next.value.tasks[0].execution.agentId = "caller-only";
  assert.equal(first.value.tasks[0].execution.agentId, "worker", "reused summaries remain independently mutable");
});

test("record changes, reordering and duplicate collections retain native JSON projection semantics", () => {
  const state = fixture(), first = incremental(state);
  const changed = structuredClone(state);
  changed.tasks.unshift({ id: "new", title: "Inserted" });
  changed.tasks[1].title = "Changed title";
  changed.messages[0].status = "read";
  changed.packets[0].body = "Changed report body";
  for (const value of [changed, { ...changed, tasks: changed.tasks.toReversed() },
    { ...changed, tasks: [false, 0, null, "legacy"] }, { ...changed, tasks: null }, { ...changed, tasks: [] }])
    assert.deepEqual(incremental(value, first).value, projectWorkflowMetadata(value));
  for (const tail of ['"tasks":[]', '"tasks":null', '"tasks":[{"id":"last","title":"中文😀"}]', '"__proto__":{"safe":true}']) {
    const input = JSON.stringify(state).slice(0, -1) + ',' + tail + '}';
    const next = incremental(input, first);
    assert.deepEqual(next.value, projectWorkflowMetadata(JSON.parse(input)));
    assert.deepEqual(incremental(input, next).value, next.value);
    assert.equal(Object.getPrototypeOf(next.value), Object.prototype);
  }
});

test("previously valid digests cannot hide changed malformed history or invalid surrounding JSON", async () => {
  const first = incremental({ schemaVersion: 2, tasks: [], messages: [], packets: [{ body: true }] });
  const inputs = [
    '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":trux}]}',
    '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":true},]}',
    '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":true}] trailing}',
    '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":"\\q"}]}',
    '{"schemaVersion":2,"tasks":[],"messages":[],"packets":[{"body":"\\uZZZZ"}]}',
  ];
  for (const input of inputs) {
    let published = false;
    assert.throws(() => JSON.parse(input), SyntaxError);
    await assert.rejects(parseWorkflowMetadataAsync(Buffer.from(input), {
      previousRecords: first, onRecordHashes: () => { published = true; },
    }), SyntaxError);
    assert.equal(published, false, "a failed read must not publish reusable record identities");
  }
  assert.deepEqual(incremental({ schemaVersion: 2, tasks: [], messages: [], packets: [{ body: true }] }, first).hashes, first.hashes);
});

test("record previews and settings do not reuse the ordinary metadata shape", () => {
  const state = fixture(), first = incremental(state);
  for (const options of [{ includePackets: true }, { settingsOnly: true }]) {
    const next = incremental(state, first, options);
    assert.deepEqual(next.value, projectWorkflowMetadata(state, options));
    assert.equal(next.hashes, undefined, "only the existing single ordinary metadata view retains record digests");
  }
});
