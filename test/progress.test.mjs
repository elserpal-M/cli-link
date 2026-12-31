import assert from "node:assert/strict";
import test from "node:test";
import { createProgressTracker, normalizeModel, projectCheckpoint, projectProgress, projectTerminalOutput } from "../src/progress.mjs";

const report = { outcome: "done", summary: "The local change is ready.", verification: "private-fixture-verification", reviewedSnapshot: "private-fixture-snapshot" };
const jsonl = (...events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const at = "2026-09-08T00:00:00.000Z";
const checkpoint = { type: "bridge_checkpoint", summary: "修复已完成 🙂", verification: "Local checks passed.", nextAction: "Review the remaining diff." };
const checkpointSources = {
  Claude: (text, id, channel) => ({ type: "assistant", message: { id, role: "assistant", channel, content: [{ type: "text", text }] } }),
  Codex: (text, id, channel) => ({ type: "item.completed", item: { id, type: "agent_message", channel, text } }),
};

test("Codex progress arrives incrementally and persists only safe categories and counters", () => {
  let time = Date.parse(at);
  const snapshots = [];
  const progress = createProgressTracker({ now: () => time, onProgress: (snapshot) => snapshots.push(snapshot) });
  progress.write('{"type":"thread.started","model":"gpt-5.5","thread_id":"private-fixture-thread"');
  assert.equal(snapshots.length, 1);
  time += 20;
  progress.write('}\n');
  assert.equal(snapshots.at(-1).stage, "initialized");
  progress.write(jsonl(
    { type: "item.started", item: { id: "private-fixture-id", type: "command_execution", command: "private-fixture-command" } },
    { type: "item.updated", item: { id: "private-fixture-id", type: "command_execution", aggregated_output: "private-fixture-output" } },
    { type: "item.completed", item: { id: "private-fixture-id", type: "command_execution", status: "completed" } },
    { type: "item.completed", item: { id: "change", type: "file_change", changes: [{ path: "private-fixture-path" }] } },
    { type: "item.started", item: { id: "search", type: "web_search", query: "private-fixture-query" } },
    { type: "item.completed", item: { id: "reason", type: "reasoning", text: "private-fixture-reasoning" } },
    { type: "item.completed", item: { id: "answer", type: "agent_message", text: JSON.stringify(report) } },
  ));
  progress.write('{"type":"turn.completed"}');
  assert.equal(progress.snapshot().resultSeen, false);
  time += 40;
  const result = progress.end();
  assert.equal(result.stage, "result");
  assert.equal(result.elapsedMs, 60);
  assert.equal(result.assistantMessages, 1);
  assert.equal(result.toolCalls, 3);
  assert.equal(result.resultSeen, true);
  assert.equal(result.reportedModel, "gpt-5.5");
  assert.equal("terminalOutput" in result, false);
  assert.deepEqual(result.events.map((event) => event.category), ["initialization", "command", "edit", "search", "response", "result"]);
  for (const event of result.events) assert.deepEqual(Object.keys(event), ["sequence", "at", "category"]);
  assert.doesNotMatch(JSON.stringify(snapshots), /private-fixture|command_execution|aggregated_output|changes|query|reasoning/);
  result.events[0].category = "private-fixture-mutation";
  assert.equal(progress.snapshot().events[0].category, "initialization");
});

test("Claude tool starts and repeated assistant envelopes share transient deduplication", () => {
  const progress = createProgressTracker();
  const toolMessage = { type: "assistant", message: { id: "message1", model: "claude-opus-4-6", role: "assistant", content: [
    { type: "thinking", thinking: "private-fixture-hidden" },
    { type: "tool_use", id: "tool1", name: "Read", input: { file_path: "private-fixture-path" } },
  ] } };
  progress.write(jsonl(
    { type: "system", subtype: "init", session_id: "private-fixture-session" },
    { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "tool1", name: "Read" } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "private-fixture-input" } } },
    toolMessage, toolMessage,
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool1", content: "private-fixture-tool-result" }] } },
  ));
  assert.equal(progress.snapshot().stage, "tool_use");
  assert.equal(progress.snapshot().assistantMessages, 1);
  assert.equal(progress.snapshot().toolCalls, 1);
  progress.write(jsonl(
    { type: "assistant", message: { id: "message2", content: [{ type: "tool_use", id: "tool2", name: "private-fixture-unknown-tool" }] } },
    { type: "assistant", message: { id: "message3", content: [{ type: "text", text: "private-fixture-public-text-not-enabled" }] } },
    { type: "result", structured_output: report },
  ));
  const result = progress.end();
  assert.equal(result.toolCalls, 2);
  assert.equal(result.assistantMessages, 3);
  assert.equal(result.reportedModel, "claude-opus-4-6");
  assert.deepEqual(result.events.map((event) => event.category), ["initialization", "read", "other", "response", "result"]);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture|tool1|tool2|message1|thinking|input_json/);
});

test("damaged and oversized JSONL lines are skipped without hiding later activity", () => {
  const progress = createProgressTracker();
  progress.write("bad JSON\n");
  progress.write("x".repeat(1024 * 1024));
  progress.write("private-fixture-too-long\n");
  progress.write(jsonl(
    null, ["private-fixture-array"],
    { type: "item.completed", item: { id: "unexpected", type: "toString", text: "private-fixture-prototype" } },
    { type: "item.completed", item: { id: "tool", type: "mcp_tool_call", arguments: { secret: "private-fixture-arguments" } } },
  ));
  progress.write('{"type":"turn.completed"');
  const result = progress.end();
  assert.equal(result.stage, "tool_use");
  assert.equal(result.toolCalls, 1);
  assert.equal(result.resultSeen, false);
  assert.deepEqual(result.events.map((event) => event.category), ["other"]);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  assert.equal(progress.mark("verifying").stage, "verifying");
  assert.equal(progress.mark("completed").stage, "completed");
  assert.equal(progress.mark("private-fixture-stage").stage, "completed");
});

test("output is opt in and contains public assistant text and result summaries only", () => {
  const progress = createProgressTracker({ terminalOutput: true });
  progress.write(jsonl(
    { type: "system", subtype: "init", prompt: "private-fixture-prompt" },
    { type: "assistant", message: { id: "visible", role: "assistant", content: [
      { type: "text", text: "可见回复 🙂 api_\u001b[31mkey=private-fixture-key\u001b[0m sk-privateFixtureToken123456" },
      { type: "thinking", thinking: "private-fixture-thinking" },
      { type: "tool_use", id: "read", name: "Read", input: { file_path: "private-fixture-path" } },
    ] } },
    { type: "assistant", message: { id: "visible", role: "assistant", content: [{ type: "text", text: "[Update](https://example.com) A later public block in the same message." }] } },
    { type: "assistant", message: { id: "hidden-channel", channel: "analysis", content: [{ type: "text", text: "private-fixture-analysis" }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: "private-fixture-tool-output" }] } },
    { type: "item.completed", item: { id: "hidden", type: "reasoning", text: "private-fixture-reasoning" } },
    { type: "item.completed", item: { id: "hidden2", type: "agent_message", channel: "analysis", text: "private-fixture-analysis2" } },
    { type: "item.completed", item: { id: "json", type: "agent_message", text: JSON.stringify(report) } },
    { type: "result", structured_output: report, result: "private-fixture-raw-result", stderr: "private-fixture-stderr" },
  ));
  const result = progress.end();
  const text = result.terminalOutput.entries.map((entry) => entry.text).join("\n");
  assert.match(text, /可见回复 🙂/);
  assert.match(text, /api_key=\[redacted\]/);
  assert.match(text, /\[redacted-token\]/);
  assert.match(text, /The local change is ready/);
  assert.match(text, /\[Update\]\(https:\/\/example.com\) A later public block/);
  assert.doesNotMatch(text, /private-fixture|privateFixtureToken|\u001b|"outcome"|reviewedSnapshot/);
  assert.doesNotMatch(JSON.stringify(projectProgress(result)), /可见|terminalOutput|local change/);
});

test("progress history and public output stay bounded independently", () => {
  const progress = createProgressTracker({ terminalOutput: true });
  for (let index = 0; index < 100; index++) {
    progress.write(jsonl({ type: "item.completed", item: { id: String(index), type: "agent_message", text: `message ${index}: ` + "a".repeat(400) } }));
  }
  let result = progress.snapshot();
  assert.equal(result.events.length, 80);
  assert.equal(result.events[0].sequence, 21);
  assert.equal(result.assistantMessages, 100);
  assert.ok(result.terminalOutput.entries.length <= 80);
  assert.ok(result.terminalOutput.entries.reduce((sum, entry) => sum + entry.text.length, 0) <= 24000);
  progress.write(jsonl({ type: "result", structured_output: { ...report, summary: "x".repeat(30000) + " final summary" } }));
  result = progress.end();
  assert.equal(result.events.length, 80);
  assert.equal(result.terminalOutput.entries.length, 1);
  assert.equal(result.terminalOutput.entries[0].text.length, 24000);
  assert.ok(result.terminalOutput.entries[0].text.endsWith("final summary"));
});

test("storage projections drop unrecognized fields and reject invalid metadata", () => {
  const progress = projectProgress({ schemaVersion: 1, startedAt: at, updatedAt: "2026-09-08T00:00:03.000Z", elapsedMs: -1,
    stage: "interrupted", assistantMessages: -4, toolCalls: "private-fixture-count", resultSeen: "true", reportedModel: "private-fixture-model",
    terminalOutput: { secret: "private-fixture-output" }, stderr: "private-fixture-stderr", events: [
      { sequence: 1, at, category: "read", args: "private-fixture-args" },
      { sequence: 2, at, category: "private-fixture-category" },
      { sequence: 3, at: "private-fixture-time", category: "read" },
    ],
  });
  assert.equal(progress.elapsedMs, 3000);
  assert.equal(progress.assistantMessages, 0);
  assert.equal(progress.toolCalls, 0);
  assert.equal(progress.resultSeen, false);
  assert.deepEqual(progress.events, [{ sequence: 1, at, category: "read" }]);
  assert.doesNotMatch(JSON.stringify(progress), /private-fixture|terminalOutput|stderr|args|reportedModel/);
  assert.equal(projectProgress({ ...progress, stage: "private-fixture-stage" }), null);
  assert.equal(projectProgress({ ...progress, startedAt: "invalid" }), null);
  assert.equal(projectProgress(null), null);
  const output = projectTerminalOutput({ schemaVersion: 1, stdout: "private-fixture-stdout", entries: [
    { sequence: 1, at, category: "assistant", text: "Bearer \u001b[31mprivate-fixture-bearer\u001b[0m\u0000", raw: "private-fixture-raw" },
    { sequence: 2, at, category: "thinking", text: "private-fixture-thinking" },
  ] });
  assert.deepEqual(output.entries, [{ sequence: 1, at, category: "assistant", text: "Bearer [redacted]" }]);
  assert.equal(projectTerminalOutput(null), null);
  assert.equal(normalizeModel("claude-opus-4-6"), "claude-opus-4-6");
  assert.equal(normalizeModel("gpt-6-astra"), "gpt-6-astra");
  assert.equal(normalizeModel("private-fixture-model"), null);
  assert.equal(normalizeModel("gpt-5.5\nsecret=value"), null);
});

test("checkpoint projection accepts only bounded explicit text and masks after removing controls", () => {
  const projected = projectCheckpoint({
    summary: " \u001b[32mReady\u001b[0m\u0000 ",
    verification: "api_\u001b[31mkey=private-fixture-key\u001b[0m",
    nextAction: "Bearer \u001b[31mprivate-fixture-bearer\u001b[0m\u009f",
    type: "bridge_checkpoint", sequence: 999, at: "private-fixture-time",
    thinking: "private-fixture-thinking", stdout: "private-fixture-stdout",
  });
  assert.deepEqual(projected, { summary: "Ready", verification: "api_key=[redacted]", nextAction: "Bearer [redacted]" });
  assert.doesNotMatch(JSON.stringify(projected), /private-fixture|thinking|stdout|sequence|\u001b|\u0000|\u009f/);
  assert.deepEqual(projectCheckpoint({ summary: " Ready " }), { summary: "Ready", verification: "", nextAction: "" });
  for (const input of [null, [], "Ready", 42, {}, { summary: "" }, { summary: " \n\t " }, { summary: "\u001b[31m\u0000\u001b[0m" }])
    assert.equal(projectCheckpoint(input), null);
  for (const [key, limit] of Object.entries({ summary: 1600, verification: 1000, nextAction: 700 })) {
    assert.equal(projectCheckpoint({ summary: "Ready", [key]: "a".repeat(limit) })[key].length, limit);
    assert.equal(projectCheckpoint({ summary: "Ready", [key]: "a".repeat(limit + 1) }), null);
    assert.equal(projectCheckpoint({ summary: "Ready", [key]: " ".repeat(limit) + "x" }), null);
    for (const value of [null, false, 1, [], {}])
      assert.equal(projectCheckpoint({ summary: "Ready", [key]: value }), null);
  }
  // Masking must not expand an otherwise valid input beyond the saved field budget.
  assert.equal(projectCheckpoint({ summary: "a".repeat(1591) + " secret=x" }), null);
});

for (const [provider, message] of Object.entries(checkpointSources)) {
  test(`${provider} checkpoints survive chunked input and later progress with public output disabled`, () => {
    let time = Date.parse(at);
    const snapshots = [];
    const progress = createProgressTracker({ now: () => time, onProgress: (snapshot) => snapshots.push(snapshot) });
    const event = jsonl(message(JSON.stringify({ ...checkpoint, sequence: 400, at: "private-fixture-time", thinking: "private-fixture-hidden" }), "checkpoint-1", "commentary"));
    const split = event.indexOf("🙂") + 1;
    progress.write(event.slice(0, split));
    assert.equal(progress.snapshot().checkpoint, undefined);
    progress.write(event.slice(split, -1));
    assert.equal(progress.snapshot().checkpoint, undefined);
    time += 50;
    progress.write("\n");
    const expected = { summary: checkpoint.summary, verification: checkpoint.verification, nextAction: checkpoint.nextAction,
      sequence: 1, at: "2026-09-08T00:00:00.050Z" };
    assert.deepEqual(progress.snapshot().checkpoint, expected);
    assert.deepEqual(snapshots.at(-1).checkpoint, expected);
    time += 100;
    progress.write(jsonl(message("private-fixture-ordinary-chat", "ordinary"), { type: "turn.failed", error: "private-fixture-error" }));
    assert.deepEqual(progress.end().checkpoint, expected);
    assert.deepEqual(progress.mark("failed").checkpoint, expected);
    const saved = progress.snapshot();
    assert.equal("terminalOutput" in saved, false);
    assert.doesNotMatch(JSON.stringify(snapshots), /private-fixture|thinking|terminalOutput/);
    assert.equal("checkpoint" in projectProgress(saved), false);
    saved.checkpoint.summary = "private-fixture-mutation";
    assert.deepEqual(progress.snapshot().checkpoint, expected);
  });

  test(`${provider} checkpoint sequences ignore replayed messages and restart for a new attempt`, () => {
    let time = Date.parse(at);
    const progress = createProgressTracker({ now: () => time });
    const first = message(JSON.stringify(checkpoint), "checkpoint-1");
    progress.write(jsonl(first));
    time += 100;
    progress.write(jsonl(first));
    assert.equal(progress.snapshot().checkpoint.sequence, 1);
    assert.equal(progress.snapshot().checkpoint.at, at);
    const second = message(JSON.stringify({ ...checkpoint, summary: "Second milestone" }), "checkpoint-2");
    progress.write(jsonl(second, first));
    assert.equal(progress.snapshot().checkpoint.sequence, 2);
    assert.equal(progress.snapshot().checkpoint.summary, "Second milestone");
    assert.equal(progress.snapshot().checkpoint.at, "2026-09-08T00:00:00.100Z");
    progress.write(jsonl(message(JSON.stringify(checkpoint), "checkpoint-3")));
    assert.equal(progress.end().checkpoint.sequence, 3);
    const nextAttempt = createProgressTracker({ now: () => time });
    assert.equal(nextAttempt.snapshot().checkpoint, undefined);
    nextAttempt.write(jsonl(first));
    assert.equal(nextAttempt.end().checkpoint.sequence, 1);
  });
}

test("Claude accepts a later complete checkpoint block without treating earlier text as a checkpoint", () => {
  const progress = createProgressTracker();
  const message = checkpointSources.Claude;
  progress.write(jsonl(message("private-fixture-earlier-text", "same-message")));
  assert.equal(progress.snapshot().checkpoint, undefined);
  progress.write(jsonl(message(JSON.stringify(checkpoint), "same-message")));
  assert.equal(progress.snapshot().checkpoint.sequence, 1);
  progress.write(jsonl(message(JSON.stringify({ ...checkpoint, nextAction: "Run the final check." }), "same-message")));
  assert.equal(progress.end().checkpoint.sequence, 2);
  assert.equal(progress.snapshot().checkpoint.nextAction, "Run the final check.");
});

test("checkpoints cannot be inferred from private channels, tool data, results, or ordinary chat", () => {
  const progress = createProgressTracker();
  const privateCheckpoint = { ...checkpoint, summary: "private-fixture-summary" };
  const text = JSON.stringify(privateCheckpoint);
  const events = [
    { type: "system", subtype: "init", checkpoint: privateCheckpoint },
    { type: "assistant", message: { role: "user", content: [{ type: "text", text }] } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: text }, { type: "tool_use", name: "Read", input: privateCheckpoint }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: text }] } },
    { type: "item.completed", item: { id: "reasoning", type: "reasoning", text } },
    { type: "item.completed", item: { id: "command", type: "command_execution", aggregated_output: text } },
    { type: "item.completed", item: { id: "mcp", type: "mcp_tool_call", result: privateCheckpoint } },
    { type: "item.updated", item: { id: "partial", type: "agent_message", text } },
    { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text", text } } },
    { type: "result", structured_output: privateCheckpoint, result: text },
  ];
  for (const [provider, message] of Object.entries(checkpointSources)) {
    events.push(message(text, `${provider}-analysis`, "analysis"), message(text, `${provider}-unknown`, "private"));
    events.push({ ...message(text, `${provider}-outer-analysis`, "final"), channel: "analysis" });
    for (const [index, value] of [
      `Checkpoint example: ${text}`, `\`\`\`json\n${text}\n\`\`\``, `${text}\nContinue later.`,
      JSON.stringify([privateCheckpoint]), JSON.stringify({ ...privateCheckpoint, type: "other" }),
      JSON.stringify({ summary: "private-fixture-unmarked" }), JSON.stringify(report), "private-fixture-ordinary-chat",
    ].entries()) events.push(message(value, `${provider}-ordinary-${index}`));
  }
  for (const event of events) {
    progress.write(jsonl(event));
    assert.equal(progress.snapshot().checkpoint, undefined);
  }
  assert.doesNotMatch(JSON.stringify(progress.end()), /private-fixture|checkpoint|thinking|terminalOutput/);
});

test("invalid and oversized checkpoint text cannot overwrite the last valid milestone", () => {
  const progress = createProgressTracker({ now: () => Date.parse(at) });
  const message = checkpointSources.Claude;
  progress.write(jsonl(message(JSON.stringify(checkpoint), "valid")));
  const saved = progress.snapshot().checkpoint;
  for (const [index, text] of [
    JSON.stringify({ ...checkpoint, summary: "x".repeat(1601) }),
    JSON.stringify({ ...checkpoint, verification: "x".repeat(1001) }),
    JSON.stringify({ ...checkpoint, nextAction: "x".repeat(701) }),
    JSON.stringify({ ...checkpoint, verification: null }),
    JSON.stringify({ ...checkpoint, summary: "\u0000" }),
    JSON.stringify({ ...checkpoint, ignored: "x".repeat(24000) }),
    '{"type":"bridge_checkpoint","summary":"unfinished',
  ].entries()) {
    progress.write(jsonl(message(text, `invalid-${index}`)));
    assert.deepEqual(progress.snapshot().checkpoint, saved);
  }
  assert.deepEqual(progress.end().checkpoint, saved);
});

test("checkpoint transport bounds permit fully escaped text at the decoded field limits", () => {
  const text = '{"type":"bridge_checkpoint","summary":"' + "\\u4e2d".repeat(1600)
    + '","verification":"' + "\\u9a8c".repeat(1000) + '","nextAction":"' + "\\u7eed".repeat(700) + '"}';
  for (const message of Object.values(checkpointSources)) {
    const progress = createProgressTracker();
    progress.write(jsonl(message(text, "escaped")));
    const saved = progress.end().checkpoint;
    assert.equal(saved.summary, "中".repeat(1600));
    assert.equal(saved.verification, "验".repeat(1000));
    assert.equal(saved.nextAction, "续".repeat(700));
  }
});

test("opt-in output renders checkpoint summaries without copying protocol extras", () => {
  const progress = createProgressTracker({ terminalOutput: true });
  progress.write(jsonl(checkpointSources.Claude(JSON.stringify({ ...checkpoint,
    thinking: "private-fixture-hidden", raw: { stdout: "private-fixture-raw" },
  }), "visible-checkpoint")));
  const saved = progress.end();
  assert.deepEqual(saved.terminalOutput.entries.map((entry) => entry.text), [checkpoint.summary]);
  assert.equal(saved.checkpoint.summary, checkpoint.summary);
  assert.doesNotMatch(JSON.stringify(saved), /private-fixture|bridge_checkpoint|thinking|stdout/);
});

test("synchronous and asynchronous observers cannot break progress parsing", async () => {
  for (const onProgress of [() => { throw new Error("observer failed"); }, async () => { throw new Error("observer failed"); }]) {
    const progress = createProgressTracker({ onProgress });
    progress.write(jsonl({ type: "thread.started" }, { type: "turn.completed" }));
    assert.equal(progress.end().resultSeen, true);
    await new Promise((resolve) => setImmediate(resolve));
  }
});
