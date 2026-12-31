import assert from "node:assert/strict";
import test from "node:test";
import { canRetryInvalidReasoning, canRetrySessionBinding, omitReasoningCiphertext, omitFunctionOutputCiphertext,
  canRetryInvalidToolType, serializeWebSearchHistory, canRetryMissingCallId, serializeUnsolicitedToolOutputs, ReplayFailureReader, hasReplayCiphertext } from "../src/response-replay-fallback.mjs";

const message = "The encrypted content for item rs_fixture could not be verified. Reason: Encrypted content could not be decrypted or parsed.";
const failure = { status: 400, responseStarted: false, attempts: 0, errorBody: JSON.stringify({ error: { type: "invalid_request_error", message } }) };

test("missing-call recovery requires the exact HTTP rejection, no client output, and its first attempt", () => {
  const error = { type: "invalid_request_error", message: "function_call_output requires call_id on HTTP requests; continuation via previous_response_id is only supported on Responses WebSocket v2" };
  const options = { status: 400, responseStarted: false, attempts: 0, errorBody: JSON.stringify({ error }) };
  assert.equal(canRetryMissingCallId(options), true);
  assert.equal(canRetryMissingCallId({ ...options, errorBody: Buffer.from(options.errorBody) }), true);
  for (const change of [
    ...[200, 401, 403, 409, 429, 500].map(status => ({ status })),
    { responseStarted: true }, { attempts: 1 }, { attempts: 2 }, { errorBody: error.message },
    { errorBody: JSON.stringify({ output: error.message }) },
    ...["invalid_api_key", "permission_denied", "insufficient_quota"].map(code => ({ errorBody: JSON.stringify({ error: { ...error, code } }) })),
    { errorBody: JSON.stringify({ error: { ...error, type: "authentication_error" } }) },
    { errorBody: JSON.stringify({ error: { ...error, message: error.message + "; quota exhausted" } }) },
    { errorBody: JSON.stringify({ error: { ...error, message: "function_call_output requires call_id" } }) },
  ]) assert.equal(canRetryMissingCallId({ ...options, ...change }), false);
  assert.equal(canRetryMissingCallId({ status: 400, errorBody: options.errorBody }), false);
});

test("unsolicited notifications keep full content, provenance and order without fabricating tool calls", () => {
  const notifications = [
    { type: "function_call_output", id: "NOTICE_ID", name: "send_message_to_thread", namespace: "codex_app", output: "PRIVATE_CROSS_CHAT", internal_chat_message_metadata_passthrough: { sender: "SOURCE_KEEP" } },
    { type: "function_call_output", name: "browser_tabs", namespace: "agent", output: "PRIVATE_TAB_LIST" },
    { type: "function_call_output", name: "browser_tabs", output: "", call_id: null },
  ];
  const untouched = [
    { type: "function_call", call_id: "call_KEEP", name: "tool", arguments: "{}" },
    { type: "function_call_output", name: "tool", call_id: "call_KEEP", output: "RESULT_KEEP" },
    { type: "function_call_output", output: "ORPHAN_KEEP" },
    { type: "function_call_output", name: "tool", encrypted_content: "OPAQUE_KEEP", output: "KEEP" },
    { type: "function_call_output", name: "tool", output: [{ type: "input_image", image_url: "IMAGE_KEEP" }] },
    { type: "custom_tool_call_output", name: "tool", output: "KEEP" },
  ];
  const original = { previous_response_id: "resp_KEEP", model: "MODEL_KEEP", tools: [{ type: "function", name: "tool" }], input: [notifications[0], ...untouched, ...notifications.slice(1)] };
  const before = structuredClone(original), result = serializeUnsolicitedToolOutputs(original);
  assert.equal(result.convertedItems, 3); assert.deepEqual(original, before);
  assert.equal(result.request.previous_response_id, original.previous_response_id);
  assert.equal(result.request.tools, original.tools);
  for (let i = 0; i < original.input.length; i++) {
    const old = original.input[i], next = result.request.input[i];
    if (notifications.includes(old)) {
      assert.equal(next.type, "message"); assert.equal(next.role, "assistant");
      assert.deepEqual(JSON.parse(next.content[0].text.split("\n").slice(1).join("\n")), old);
    } else assert.equal(next, old);
  }
  assert.deepEqual(serializeUnsolicitedToolOutputs(result.request), { request: result.request, convertedItems: 0 });
});

test("tool history recovery requires the observed 400 envelope before output and runs once", () => {
  const error = { type: "new_api_error", code: "invalid_responses_request", message: "invalid tool type (request id: 202611231141365894794313YrFYRzn)" };
  const options = { status: 400, responseStarted: false, attempts: 0, errorBody: JSON.stringify({ error }) };
  assert.equal(canRetryInvalidToolType(options), true);
  assert.equal(canRetryInvalidToolType({ ...options, errorBody: Buffer.from(options.errorBody) }), true);
  assert.equal(canRetryInvalidToolType({ ...options, errorBody: JSON.stringify({ error: { ...error, message: "invalid tool type" } }) }), true);
  for (const change of [
    ...[200, 401, 402, 403, 409, 429, 500].map(status => ({ status })),
    { responseStarted: true }, { attempts: 1 }, { attempts: 2 }, { errorBody: "invalid tool type" },
    { errorBody: JSON.stringify({ output: error.message }) },
    ...["invalid_api_key", "insufficient_quota", "permission_denied"].map(code => ({ errorBody: JSON.stringify({ error: { ...error, code } }) })),
    ...["invalid tool type: function", "invalid tool type; quota exhausted", "invalid tool type; permission denied", "invalid tool type; authentication failed"].map(message => ({ errorBody: JSON.stringify({ error: { ...error, message } }) })),
  ]) assert.equal(canRetryInvalidToolType({ ...options, ...change }), false, JSON.stringify(change));
  assert.equal(canRetryInvalidToolType({ status: 400, errorBody: options.errorBody }), false);
});

test("completed web actions remain exact readable history without dropping tools or rewriting native input", () => {
  const completed = [
    { type: "web_search_call", id: "ws_KEEP_IN_RECORD", status: "completed", action: { type: "search", query: "PRIVATE_QUERY", queries: ["PRIVATE_QUERY"], sources: [{ url: "https://source.invalid/", id: "SOURCE_KEEP" }] } },
    { type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://page.invalid/" } },
    { type: "web_search_call", status: "completed", action: { type: "find_in_page", url: "https://page.invalid/", pattern: "PRIVATE_PATTERN" } },
  ];
  const retained = [
    { type: "web_search_call", status: "in_progress", action: { type: "search", query: "KEEP" } },
    { type: "web_search_call", status: "completed" },
    { type: "web_search_call", status: "completed", action: { type: "search", queries: [] } },
    { type: "web_search_call", status: "completed", action: { type: "future", data: "KEEP" } },
    { type: "item_reference", id: "REF_KEEP" },
    { type: "compaction", encrypted_content: "OPAQUE_KEEP" },
    { type: "function_call", call_id: "CALL_KEEP", name: "tool", arguments: "{}" },
    { type: "function_call_output", call_id: "CALL_KEEP", output: "RESULT_KEEP" },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "CITED_ANSWER_KEEP", annotations: [{ type: "url_citation", url: "https://source.invalid/" }] }] },
    { type: "reasoning", encrypted_content: "PRIVATE_REASONING_KEEP" },
  ];
  const original = { model: "MODEL_KEEP", tools: [{ type: "web_search" }], input: [...completed, ...retained] }, before = structuredClone(original);
  const result = serializeWebSearchHistory(original);
  assert.equal(result.convertedItems, 3); assert.equal(result.request.tools, original.tools); assert.equal(result.request.model, original.model);
  for (let i = 0; i < completed.length; i++) {
    const item = result.request.input[i]; assert.equal(item.type, "message"); assert.equal(item.role, "assistant");
    assert.deepEqual(JSON.parse(item.content[0].text.slice(item.content[0].text.indexOf("\n") + 1)), completed[i]);
  }
  for (let i = 0; i < retained.length; i++) assert.equal(result.request.input[completed.length + i], retained[i]);
  assert.deepEqual(original, before);
  assert.deepEqual(serializeWebSearchHistory(result.request), { request: result.request, convertedItems: 0 });
  for (const value of [null, {}, { input: "text" }]) assert.deepEqual(serializeWebSearchHistory(value), { request: value, convertedItems: 0 });
});

test("session binding recovery requires the exact 409 and one unexposed attempt, with no quota or auth refusal", () => {
  const message = "session binding invalidated: the model this session is bound to can no longer serve it; restart the task with a new session id [trace_id=PRIVATE code=30013]";
  const options = { status: 409, responseStarted: false, attempts: 0, errorBody: message };
  assert.equal(canRetrySessionBinding(options), true);
  for (const code of [null, 30013, "30013", "session_binding_invalidated"]) {
    const body = JSON.stringify({ error: { type: "invalid_request_error", code, message } });
    assert.equal(canRetrySessionBinding({ ...options, errorBody: body }), true);
    assert.equal(canRetrySessionBinding({ ...options, errorBody: Buffer.from(body) }), true);
  }
  for (const change of [
    ...[200, 400, 401, 402, 403, 429, 500].map(status => ({ status })),
    { responseStarted: true }, { attempts: 1 }, { attempts: 2 },
    { errorBody: "Conflict code=30013" }, { errorBody: "session binding invalidated" },
    { errorBody: JSON.stringify({ message }) }, { errorBody: JSON.stringify({ output: message }) },
    ...["authentication_error", "permission_denied"].map(type => ({ errorBody: JSON.stringify({ error: { type, message } }) })),
    ...[30014, "insufficient_quota", "invalid_api_key"].map(code => ({ errorBody: JSON.stringify({ error: { code, message } }) })),
    ...["insufficient_quota", "authentication failed", "permission denied", "额度耗尽"].map(text => ({ errorBody: message + " " + text })),
  ]) assert.equal(canRetrySessionBinding({ ...options, ...change }), false, JSON.stringify(change));
  assert.equal(canRetrySessionBinding({ status: 409, errorBody: message }), false);
});

test("encrypted function output rejection uses only the bounded ciphertext fallback", () => {
  const message = "Encrypted function output content could not be decrypted or decoded.";
  const observed = { ...failure, errorBody: JSON.stringify({ error: { type: "invalid_request_error", message } }) };
  assert.equal(canRetryInvalidReasoning(observed), true);
  for (const change of [{ status: 200 }, { status: 401 }, { status: 429 }, { responseStarted: true }, { attempts: 1 }])
    assert.equal(canRetryInvalidReasoning({ ...observed, ...change }), false);
  const original = { input: [{ type: "function_call", call_id: "call_KEEP", name: "tool", arguments: "{}" },
    { type: "function_call_output", call_id: "call_KEEP", output: [{ type: "input_text", text: "RESULT_KEEP" }] }] };
  assert.deepEqual(omitReasoningCiphertext(original), { request: original, removedCiphertexts: 0 });
});

test("SSE ciphertext recovery requires an empty terminal failure and rejects refused or already exposed responses", () => {
  const error = { code: "server_error", message: "Encrypted function output content could not be decrypted or decoded." };
  const body = { type: "response.failed", response: { status: "failed", output: [], error } };
  const options = { status: 200, responseStarted: false, attempts: 0, errorBody: JSON.stringify(body) };
  assert.equal(canRetryInvalidReasoning(options), true);
  const sparse = structuredClone(body); delete sparse.response.output;
  assert.equal(canRetryInvalidReasoning({ ...options, errorBody: JSON.stringify(sparse) }), true);
  for (const change of [{ responseStarted: true }, { attempts: 1 }, { status: 401 }, { status: 429 }])
    assert.equal(canRetryInvalidReasoning({ ...options, ...change }), false);
  for (const value of [
    { error }, { ...body, type: "response.completed" },
    { ...body, response: { ...body.response, status: "completed" } },
    { ...body, response: { ...body.response, output: [{ type: "function_call", name: "already_started" }] } },
    ...[null, {}, ""].map(output => ({ ...body, response: { ...body.response, output } })),
    ...["insufficient_quota", "invalid_api_key", "permission_denied", "policy_violation"].map(code => ({
      ...body, response: { ...body.response, error: { ...error, code } },
    })),
    ...["quota exhausted", "authentication failed", "permission denied", "policy violation"].map(text => ({
      ...body, response: { ...body.response, error: { ...error, message: error.message + " " + text } },
    })),
  ]) assert.equal(canRetryInvalidReasoning({ ...options, errorBody: JSON.stringify(value) }), false);
});

test("SSE prelude parsing tolerates byte splits but never treats output or an incomplete frame as retryable", () => {
  const created = 'event: response.created\r\ndata: {"type":"response.created","response":{"status":"in_progress","output":[]}}\r\n\r\n';
  const failed = 'event: response.failed\r\ndata: {"type":"response.failed","response":{"status":"failed","output":[],"error":{"code":"server_error","message":"Encrypted function output content could not be decrypted or decoded. 中文🙂"}}}\r\n\r\n';
  const reader = new ReplayFailureReader();
  for (const byte of Buffer.from(created + failed)) reader.feed(Buffer.from([byte]));
  reader.end(); assert.equal(reader.passthrough, false); assert.equal(reader.failure.type, "response.failed");
  for (const raw of [created + failed.trimEnd(), created + failed + 'data: {"type":"response.output_text.delta","delta":"LATE"}\n\n',
    created + 'data: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n' + failed,
    created + failed.replace("event: response.failed", "event: response.completed")]) {
    const next = new ReplayFailureReader(); next.feed(Buffer.from(raw)); next.end();
    assert.equal(next.passthrough, true); assert.equal(next.failure, null);
  }
});

test("function-output fallback keeps readable cross-chat messages and all original history; opaque-only content remains", () => {
  const visible = { type: "input_text", text: "A cross-chat result that must remain readable." };
  const seal = { type: "encrypted_content", encrypted_content: "OLD_ACCOUNT_SEAL" };
  const original = { input: [
    { type: "reasoning", id: "rs_REMOVE", encrypted_content: "OLD_REASONING", summary: [] },
    { type: "agent_message", id: "agent_REMOVE", author: { id: "AUTHOR_KEEP" }, recipient: "RECIPIENT_KEEP",
      content: [visible, seal], internal_chat_message_metadata_passthrough: { fixture: "KEEP" } },
    { type: "agent_message", id: "opaque_KEEP", content: [seal] },
    { type: "agent_message", id: "unknown_KEEP", content: [visible, seal, { type: "future_block", value: "KEEP" }] },
    { type: "function_call_output", id: "tool_KEEP", call_id: "CALL_KEEP", output: "TOOL_RESULT_KEEP", encrypted_content: "UNKNOWN_KEEP" },
    { type: "compaction", id: "compact_KEEP", encrypted_content: "COMPACT_KEEP" },
  ] };
  const before = structuredClone(original), result = omitFunctionOutputCiphertext(original);
  assert.equal(result.removedCiphertexts, 2); assert.deepEqual(original, before);
  const expected = structuredClone(original);
  delete expected.input[0].id; delete expected.input[0].encrypted_content;
  delete expected.input[1].id; expected.input[1].content.pop();
  assert.deepEqual(result.request, expected); assert.equal(result.request.input[1].content[0], visible);
  for (let i = 2; i < original.input.length; i++) assert.equal(result.request.input[i], original.input[i]);
  assert.deepEqual(omitFunctionOutputCiphertext(result.request), { request: result.request, removedCiphertexts: 0 });
  assert.deepEqual(omitFunctionOutputCiphertext(null), { request: null, removedCiphertexts: 0 });
});

test("tool envelopes need a typed rejection and a complete readable substitute, never arbitrary nested JSON", () => {
  const failure = { error: { message: "Encrypted function output content could not be decrypted or decoded." } };
  const envelope = { type: "encrypted_content", encrypted_content: "opaque" };
  const text = { type: "input_text", text: "result", metadata: { encrypted_content: "business data" } };
  const output = { type: "function_call_output", call_id: "result", output: [text, envelope] };
  const unsafe = [
    { ...output, output: [envelope] }, { ...output, output: [{ ...text, text: " " }, envelope] },
    { ...output, output: [text, { ...envelope, extra: true }] }, { ...output, output: [text, envelope, { type: "future" }] },
    { ...output, output: "Message Type: Result\nTask name: Task\nSender: Tool\nPayload: ", encrypted_content: "opaque" },
    { ...output, output: { content: [text, envelope] } }, { ...output, call_id: null },
    { ...output, type: "custom_tool_call_output", call_id: null, name: "tool" },
    { ...output, type: "future_output" }, { type: "compaction", encrypted_content: "opaque" }, { type: "item_reference", id: "ref" },
  ];
  const request = { input: [output, { type: "function_call_output", name: "notice", output: "visible", encrypted_content: "opaque" },
    { type: "custom_tool_call_output", call_id: "other", output: [{ ...text, encrypted_content: "opaque" }] }, ...unsafe] };
  const before = structuredClone(request);
  assert.ok(hasReplayCiphertext({ input: [output] }));
  assert.equal(hasReplayCiphertext({ input: [{ ...output, output: [text] }, { type: "compaction", encrypted_content: "opaque" }] }), false);
  assert.equal(omitFunctionOutputCiphertext(request, { error: { message } }).request, request);
  const result = omitFunctionOutputCiphertext(request, failure);
  assert.equal(result.removedCiphertexts, 3);
  assert.deepEqual(result.request.input, [{ ...output, output: [text] }, { type: "function_call_output", name: "notice", output: "visible" },
    { type: "custom_tool_call_output", call_id: "other", output: [text] }, ...unsafe]);
  assert.deepEqual(request, before);
  assert.equal(omitFunctionOutputCiphertext(result.request, failure).removedCiphertexts, 0);
});

test("native notification headers and blank text cannot replace an encrypted agent payload", () => {
  const header = "Message Type: FINAL_ANSWER\nTask name: /root/review\nSender: /root/review\nPayload:\n";
  const seal = { type: "encrypted_content", encrypted_content: "ONLY_PAYLOAD_KEEP" };
  const contents = [
    [{ type: "input_text", text: header }, seal],
    [{ type: "input_text", text: header.replaceAll("\n", "\r\n") }, seal],
    [{ type: "input_text", text: header + " \t\n" }, seal],
    [{ type: "input_text", text: header }, seal, { type: "input_text", text: " \t" }],
    [{ type: "input_text", text: "Message Type: MESSAGE\nTask name: /root/review" }, seal],
    [{ type: "input_text", text: " \t\r\n" }, seal],
  ];
  for (const content of contents) {
    const original = { model: "MODEL_KEEP", input: [{ type: "agent_message", id: "agent_KEEP",
      author: "/root/review", recipient: "/root", content, internal_chat_message_metadata_passthrough: { source: "KEEP" } }] };
    const before = structuredClone(original), result = omitFunctionOutputCiphertext(original);
    assert.equal(result.removedCiphertexts, 0);
    assert.equal(result.request, original);
    assert.deepEqual(original, before);
  }
});

test("native notifications with readable payloads retain their exact text and provenance during fallback", () => {
  for (const type of ["MESSAGE", "NEW_TASK", "FINAL_ANSWER"]) {
    const content = [
      { type: "input_text", text: `Message Type: ${type}\r\nTask name: /root/review\r\nSender: /root/review\r\nPayload:\r\n` },
      { type: "input_text", text: "完整结果 中文🙂\nSecond line." },
      { type: "encrypted_content", encrypted_content: "REDUNDANT_SEAL" },
    ];
    const agent = { type: "agent_message", id: "agent_REMOVE", author: "/root/review", recipient: "/root",
      content, internal_chat_message_metadata_passthrough: { source: "KEEP" } };
    const original = { input: [agent] }, before = structuredClone(original);
    const result = omitFunctionOutputCiphertext(original);
    assert.equal(result.removedCiphertexts, 1);
    const expected = structuredClone(agent); delete expected.id; expected.content.pop();
    assert.deepEqual(result.request.input, [expected]);
    assert.deepEqual(original, before);
    assert.deepEqual(omitFunctionOutputCiphertext(result.request), { request: result.request, removedCiphertexts: 0 });
  }
});

test("only the exact upstream encrypted-content failure before response exposure permits one retry", () => {
  assert.equal(canRetryInvalidReasoning(failure), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: Buffer.from(failure.errorBody) }), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: '{"error":{"code":"invalid_encrypted_content"}}' }), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: JSON.stringify({ error: {
    message: "bad response status code 400 (request id: fixture)", type: "invalid_request_error", param: "", code: "invalid_encrypted_content",
  } }) }), true);
  for (const change of [{ status: 200 }, { status: 401 }, { status: 403 }, { status: 429 }, { status: 503 },
    { responseStarted: true }, { attempts: 1 }, { attempts: 2 }, { errorBody: "not JSON" },
    { errorBody: JSON.stringify({ error: { type: "authentication_error", message } }) },
    { errorBody: JSON.stringify({ error: { code: "insufficient_quota", message } }) },
    { errorBody: JSON.stringify({ output: message }) }, { errorBody: JSON.stringify({ error: { message: "Upstream rejected the request as invalid" } }) },
    { errorBody: JSON.stringify({ error: { message: "The requested item was created under a different Azure OpenAI resource. Use the same resource that created the item to access it." } }) }])
    assert.equal(canRetryInvalidReasoning({ ...failure, ...change }), false);
  assert.equal(canRetryInvalidReasoning({ status: 400, errorBody: failure.errorBody }), false);
});

test("the hub's unavailable bound account permits the same single ciphertext retry", () => {
  const hub = "the upstream account bound to this conversation is unavailable; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=fixture]";
  const body = text => JSON.stringify({ error: { message: text, type: "invalid_request_error", param: "", code: null } });
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(hub) }), true);
  for (const change of [{ status: 401 }, { status: 429 }, { status: 503 }, { responseStarted: true }, { attempts: 1 }])
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(hub), ...change }), false);
  for (const text of ["the upstream account bound to this conversation is unavailable", "start a new conversation without previous encrypted reasoning items"])
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(text) }), false);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: JSON.stringify({ error: { message: hub, type: "authentication_error" } }) }), false);
});

test("a proxy's thinking signature code requires the ciphertext message and the existing retry boundaries", () => {
  const body = overrides => JSON.stringify({ error: { type: "invalid_request_error", code: "thinking_signature_invalid", message, ...overrides } });
  const observed = { ...failure, errorBody: body({}) };
  assert.equal(canRetryInvalidReasoning(observed), true);
  for (const change of [{ status: 401 }, { status: 402 }, { status: 403 }, { status: 429 }, { status: 500 }, { responseStarted: true }, { attempts: 1 }])
    assert.equal(canRetryInvalidReasoning({ ...observed, ...change }), false);
  for (const error of [{ message: "Invalid thinking signature" }, { message: "Authentication failed" }, { type: "authentication_error" }, { code: "insufficient_quota" }])
    assert.equal(canRetryInvalidReasoning({ ...observed, errorBody: body(error) }), false);
});

test("an unclassified error needs a decryption reason, the first HTTP 400 and no exposed output", () => {
  const error = { type: "invalid_request_error", code: "invalid_request_unclassified", message };
  const observed = { ...failure, errorBody: JSON.stringify({ error }) };
  assert.equal(canRetryInvalidReasoning(observed), true);
  for (const change of [{ status: 401 }, { status: 429 }, { responseStarted: true }, { attempts: 1 }])
    assert.equal(canRetryInvalidReasoning({ ...observed, ...change }), false);
  for (const change of [{ type: null }, { type: "authentication_error" }, { message: "Unclassified error [code=30000]" },
    { message: "The encrypted content could not be verified." }, { message: message + " Permission denied." },
    { message: message + " Insufficient_quota." }, { message: message + " Policy violation." }])
    assert.equal(canRetryInvalidReasoning({ ...observed, errorBody: JSON.stringify({ error: { ...error, ...change } }) }), false);
  const sse = { type: "response.failed", response: { status: "failed", output: [], error } };
  assert.equal(canRetryInvalidReasoning({ ...observed, status: 200, errorBody: JSON.stringify(sse) }), false);
});

test("the hub's mixed historical accounts permit only the existing single ciphertext retry", () => {
  const hub = "historical encrypted reasoning belongs to multiple upstream accounts; start a new conversation without previous encrypted reasoning items [hub-] [trace_id=PRIVATE]";
  const body = overrides => JSON.stringify({ error: { message: hub, type: "invalid_request_error", param: "", code: null, ...overrides } });
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body() }), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body({ message: hub.toUpperCase() }) }), true);
  for (const change of [{ status: 200 }, { status: 401 }, { status: 402 }, { status: 403 }, { status: 429 }, { status: 503 },
    { responseStarted: true }, { attempts: 1 }])
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(), ...change }), false);
  for (const error of [{ type: "authentication_error" }, { code: "insufficient_quota" },
    { message: "historical encrypted reasoning belongs to multiple upstream accounts" },
    { message: "start a new conversation without previous encrypted reasoning items" },
    { message: hub.replace("multiple upstream accounts", "a different resource") }])
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(error) }), false);
});

test("pooled relay refusal notice with an explicit decryption failure permits one bounded ciphertext repair", () => {
  const prefix = "The upstream refused this session recently: openai_incomplete_details=content_filter | ";
  const body = (overrides = {}) => JSON.stringify({
    error: {
      type: "invalid_request_error",
      param: "",
      code: "invalid_encrypted_content",
      message: prefix + "The encrypted content gAAA...7GE= could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
      ...overrides,
    },
  });
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body() }), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body({ message: prefix + message }) }), true);
  assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body({ message }) }), true);
  for (const change of [{ status: 200 }, { status: 401 }, { status: 403 }, { status: 429 }, { status: 500 },
    { responseStarted: true }, { attempts: 1 }]) {
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(), ...change }), false);
  }
  for (const err of [
    { message: "The upstream refused this session recently: openai_incomplete_details=content_filter" },
    { message: prefix + "Upstream rejected the request as invalid." },
    { message: prefix + "invalid_encrypted_content" },
    { message: prefix + "The encrypted content for item rs_fixture could not be verified." },
    { message: prefix + "The encrypted content gAAA...7GE= could not be verified. Policy violation." },
    { message: prefix + "The encrypted content gAAA...7GE= could not be verified. Insufficient quota." },
    { code: "" },
    { code: "policy_violation" },
    { code: "invalid_request_unclassified" },
    { type: "authentication_error" },
  ]) {
    assert.equal(canRetryInvalidReasoning({ ...failure, errorBody: body(err) }), false);
  }
});

test("ciphertext fallback preserves messages, summaries, tool links, schemas, compaction, references and original input", () => {
  const input = { previous_response_id: "resp_KEEP", include: ["reasoning.encrypted_content"], input: [
    { type: "reasoning", id: "rs_REMOVE", encrypted_content: "OLD_CACHE", summary: [{ type: "summary_text", text: "Visible summary" }] },
    { type: "message", role: "assistant", id: "msg_KEEP", phase: "commentary", content: [{ type: "output_text", text: "Visible history" }] },
    { type: "function_call", call_id: "call_KEEP", name: "fixture", arguments: '{"id":"business_KEEP"}' },
    { type: "function_call_output", call_id: "call_KEEP", output: "Saved result" },
    { type: "compaction", id: "compact_KEEP", encrypted_content: "COMPACT_KEEP" },
    { type: "item_reference", id: "reference_KEEP" },
    { type: "additional_tools", tools: [{ parameters: { properties: { id: { type: "string" } }, required: ["id"] } }] },
    { type: "future_item", id: "future_KEEP", encrypted_content: "FUTURE_KEEP" },
  ] };
  const before = structuredClone(input), result = omitReasoningCiphertext(input);
  assert.equal(result.removedCiphertexts, 1);
  const expected = structuredClone(input);
  delete expected.input[0].id; delete expected.input[0].encrypted_content;
  assert.deepEqual(result.request, expected); assert.deepEqual(input, before);
  assert.equal(result.request.input[0].summary, input.input[0].summary);
  assert.equal(result.request.input[1], input.input[1]);
  assert.deepEqual(omitReasoningCiphertext(result.request), { request: result.request, removedCiphertexts: 0 });
  for (const value of [null, {}, { input: "text" }, { input: [{ type: "reasoning", summary: [] }] }])
    assert.equal(omitReasoningCiphertext(value).request, value);
});
