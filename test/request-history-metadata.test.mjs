import assert from "node:assert/strict";
import test from "node:test";
import { projectRequestMetadata, requestMetadata } from "../src/capture-metadata.mjs";

const inspect = (value, protocol = "responses") => {
  const body = Buffer.from(JSON.stringify(value)), before = Buffer.from(body);
  const metadata = requestMetadata(body, false, protocol);
  assert.deepEqual(body, before);
  assert.doesNotMatch(JSON.stringify(metadata), /PRIVATE/);
  return metadata.history;
};

test("Responses groups model items and parallel results without inventing user inputs", () => {
  const value = { instructions: "PRIVATE_INSTRUCTIONS", tools: [{ type: "function", name: "PRIVATE_TOOL" }], input: [
    { role: "user", content: "PRIVATE_TASK" },
    { type: "reasoning", encrypted_content: "PRIVATE_CIPHER" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "PRIVATE_PLAN" }] },
    { type: "function_call", call_id: "PRIVATE_CALL_1", name: "PRIVATE_TOOL", arguments: "PRIVATE_ARGS" },
    { type: "custom_tool_call", call_id: "PRIVATE_CALL_2", name: "PRIVATE_TOOL", input: "PRIVATE_ARGS" },
    { type: "function_call_output", call_id: "PRIVATE_CALL_1", output: "PRIVATE_RESULT" },
    { type: "custom_tool_call_output", call_id: "PRIVATE_CALL_2", output: "PRIVATE_RESULT" },
    { role: "developer", content: "PRIVATE_UPDATE" },
    { role: "assistant", content: "PRIVATE_ANSWER" },
    { role: "user", content: [{ type: "input_text", text: "PRIVATE_FOLLOWUP" }] },
    { type: "additional_tools", tools: [{ name: "PRIVATE_OTHER_TOOL" }] },
  ] };
  assert.deepEqual(inspect(value), { user_inputs: 2, assistant_groups: 2, tool_calls: 2, tool_results: 2,
    tool_definitions: 2, instructions_present: true, server_context: false, compacted: false });
});

test("Responses exposes delta and compacted context without counting hidden history or trusting supplied counts", () => {
  const value = { previous_response_id: "PRIVATE_RESPONSE", history: { user_inputs: 100, tool_calls: 200 }, input: [
    { type: "item_reference", id: "PRIVATE_ITEM" },
    { type: "compaction", encrypted_content: "PRIVATE_CIPHER" },
    { type: "function_call_output", call_id: "PRIVATE_CALL", output: "PRIVATE_RESULT" },
  ] };
  assert.deepEqual(inspect(value), { user_inputs: 0, assistant_groups: 0, tool_calls: 0, tool_results: 1,
    tool_definitions: 0, instructions_present: false, server_context: true, compacted: true });
  assert.equal(inspect({ conversation: { id: "PRIVATE_CONVERSATION" }, input: "PRIVATE_FOLLOWUP" }).server_context, true);
  assert.equal(inspect({ input: "PRIVATE_TASK" }).user_inputs, 1);
  assert.equal(inspect({ input: "  " }).user_inputs, 0);
  assert.equal(inspect({ input: [{ type: "item_reference", id: "PRIVATE_ITEM" }] }).server_context, true);
});

test("Messages tool-only user entries do not satisfy the user-input count", () => {
  const value = { system: [{ type: "text", text: "PRIVATE_RULES" }], tools: [{ name: "PRIVATE_TOOL" }], messages: [
    { role: "user", content: [{ type: "text", text: "PRIVATE_TASK" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "PRIVATE_CALL", name: "PRIVATE_TOOL", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "PRIVATE_CALL", content: "PRIVATE_RESULT" }] },
    { role: "assistant", content: [{ type: "text", text: "PRIVATE_PLAN" }, { type: "server_tool_use", id: "PRIVATE_SERVER" }] },
    { role: "user", content: [{ type: "tool_result", content: "PRIVATE_RESULT" }, { type: "text", text: "PRIVATE_FOLLOWUP" }] },
  ] };
  assert.deepEqual(inspect(value, "messages"), { user_inputs: 2, assistant_groups: 2, tool_calls: 2, tool_results: 2,
    tool_definitions: 1, instructions_present: true, server_context: false, compacted: false });
});

test("Gemini counts function responses separately and marks cached server context", () => {
  const value = { cachedContent: "PRIVATE_CACHE", systemInstruction: { parts: [{ text: "PRIVATE_RULES" }] },
    tools: [{ functionDeclarations: [{ name: "PRIVATE_TOOL_A" }, { name: "PRIVATE_TOOL_B" }] }], contents: [
      { parts: [{ text: "PRIVATE_TASK" }] },
      { role: "model", parts: [{ functionCall: { name: "PRIVATE_TOOL_A", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { name: "PRIVATE_TOOL_A", response: { text: "PRIVATE_RESULT" } } }] },
      { role: "model", parts: [{ text: "PRIVATE_ANSWER" }] },
      { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "PRIVATE_IMAGE" } }] },
    ] };
  assert.deepEqual(inspect(value, "gemini"), { user_inputs: 2, assistant_groups: 2, tool_calls: 1, tool_results: 1,
    tool_definitions: 2, instructions_present: true, server_context: true, compacted: false });
});

test("Chat Completions preserves modern and legacy tool counts without exposing their names", () => {
  const value = { tools: [{ type: "function", function: { name: "PRIVATE_MODERN" } }], functions: [{ name: "PRIVATE_LEGACY" }], messages: [
    { role: "system", content: "PRIVATE_RULES" },
    { role: "user", content: "PRIVATE_TASK" },
    { role: "assistant", content: null, tool_calls: [{ id: "PRIVATE_CALL", type: "function", function: { name: "PRIVATE_MODERN" } }] },
    { role: "tool", tool_call_id: "PRIVATE_CALL", content: "PRIVATE_RESULT" },
    { role: "assistant", content: null, function_call: { name: "PRIVATE_LEGACY", arguments: "PRIVATE_ARGS" } },
    { role: "function", name: "PRIVATE_LEGACY", content: "PRIVATE_RESULT" },
  ] };
  assert.deepEqual(inspect(value, "chat-completions"), { user_inputs: 1, assistant_groups: 2, tool_calls: 2, tool_results: 2,
    tool_definitions: 2, instructions_present: true, server_context: false, compacted: false });
});

test("history projection accepts only safe counts and booleans, and missing history remains unknown", () => {
  assert.deepEqual(projectRequestMetadata({ history: { user_inputs: 2, assistant_groups: -1, tool_calls: 1.5,
    tool_results: Infinity, tool_definitions: Number.MAX_SAFE_INTEGER + 1, instructions_present: "PRIVATE", server_context: true,
    compacted: false, raw: "PRIVATE", call_id: "PRIVATE", input: "PRIVATE" } }).history,
  { user_inputs: 2, server_context: true, compacted: false });
  for (const value of [null, [], {}, { input: null }, { history: { user_inputs: 99 } }]) {
    assert.equal(inspect(value), undefined);
  }
  assert.equal(inspect({ input: "PRIVATE", history: { user_inputs: 99 } }).user_inputs, 1);
  assert.equal(inspect({ input: [null, false, "PRIVATE", {}] }).user_inputs, 0);
  assert.equal(inspect({ history: { user_inputs: 99 }, messages: [] }, "unsupported"), undefined);
  assert.equal(projectRequestMetadata({ history: [] }).history, undefined);
  assert.equal(projectRequestMetadata({ history: { raw: "PRIVATE" } }).history, undefined);
});
