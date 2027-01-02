import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createOutboundRedactor } from "../src/outbound-redaction.mjs";
import { startChannelDiagnostics, diagnosticLocation } from "../src/channel-diagnostics.mjs";
import { channelOutboundRedaction, configureDesktopDiagnostics, readDesktopDiagnostics } from "../src/desktop-diagnostics.mjs";

const makeSampleKey = () => ["sk", "1234567890abcdef1234567890"].join("-");

test("outbound redactor scrubs all four protocols while preserving reasoning ciphertext, call IDs, and cache stability", () => {
  const redactor = createOutboundRedactor();
  const key = makeSampleKey();
  const encrypted = "gAAAAAB_OPAQUE_REASONING_CIPHERTEXT_" + key;

  // 1. OpenAI Responses API
  const responsesReq = {
    model: "gpt-test",
    prompt_cache_key: "sess-1",
    instructions: `Use ${key} carefully`,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: `Authorization: Bearer ${key}` }] },
      { type: "reasoning", id: "rs_1", encrypted_content: encrypted },
      { type: "function_call", call_id: "call_abc", name: "read_file", arguments: JSON.stringify({ path: "a.txt", api_key: "secret-arg" }) },
      { type: "function_call_output", call_id: "call_abc", output: `[2026-12-25] password=my-pass-123 and ${key}` },
    ],
  };
  const r1 = redactor.redactRequest(responsesReq, "responses");
  assert.equal(r1.changed, true);
  assert.equal(r1.redactions, 5);
  assert.equal(r1.request.prompt_cache_key, "sess-1");
  assert.equal(r1.request.input[1].encrypted_content, encrypted);
  assert.equal(r1.request.input[2].call_id, "call_abc");
  assert.equal(r1.request.input[3].call_id, "call_abc");
  assert.doesNotMatch(JSON.stringify(r1.request.input[0]), /sk-|Bearer/);
  assert.doesNotMatch(r1.request.input[3].output, /my-pass-123|sk-/);
  assert.equal(JSON.parse(r1.request.input[2].arguments).path, "a.txt");
  // Same key maps to identical placeholder across turns and positions (prompt cache friendly)
  const tagFromInstructions = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(r1.request.instructions)?.[0];
  const tagFromUser = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(r1.request.input[0].content[0].text)?.[0];
  const tagFromTool = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(r1.request.input[3].output)?.[0];
  assert.ok(tagFromInstructions);
  assert.equal(tagFromInstructions, tagFromUser);
  assert.equal(tagFromInstructions, tagFromTool);

  // 2. OpenAI Chat Completions
  const chatReq = {
    model: "gpt-test",
    messages: [
      { role: "user", content: `Check ${key}` },
      { role: "assistant", content: null, tool_calls: [{ id: "tc_1", type: "function", function: { name: "run", arguments: JSON.stringify({ token: "tok-val" }) } }] },
      { role: "tool", tool_call_id: "tc_1", content: "postgres://u:p@db.example:5432/demo" },
    ],
  };
  const r2 = redactor.redactRequest(chatReq, "chat-completions");
  assert.equal(r2.redactions, 3);
  assert.equal(r2.request.messages[2].tool_call_id, "tc_1");
  assert.ok(!JSON.stringify(r2.request).includes(key));
  assert.doesNotMatch(JSON.stringify(r2.request), /tok-val|u:p@/);

  // 3. Anthropic Messages
  const claudeReq = {
    model: "claude-test",
    system: [{ type: "text", text: `sys ${key}` }],
    messages: [
      { role: "assistant", content: [
        { type: "thinking", thinking: `do not touch ${key}`, signature: "sig-xyz" },
        { type: "tool_use", id: "tu_1", name: "bash", input: { cmd: `echo ${key}`, apiKey: "k-val" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345" }] },
    ],
  };
  const r3 = redactor.redactRequest(claudeReq, "messages");
  assert.equal(r3.redactions, 4);
  assert.equal(r3.request.messages[0].content[0].thinking, `do not touch ${key}`);
  assert.equal(r3.request.messages[0].content[0].signature, "sig-xyz");
  assert.equal(r3.request.messages[1].content[0].tool_use_id, "tu_1");
  assert.doesNotMatch(JSON.stringify(r3.request.messages[1]), /abcdefghijklmnopqrstuvwxyz012345|Bearer/);

  // 4. Gemini generateContent
  const geminiReq = {
    systemInstruction: { parts: [{ text: `hint ${key}` }] },
    contents: [{ role: "user", parts: [
      { thought: true, text: `thought ${key}`, thoughtSignature: "tsig" },
      { text: `password=gem-pass` },
      { functionResponse: { name: "read", response: { access_token: "gem-tok" } } },
    ] }],
  };
  const r4 = redactor.redactRequest(geminiReq, "gemini");
  assert.equal(r4.redactions, 3);
  assert.equal(r4.request.contents[0].parts[0].text, `thought ${key}`);
  assert.equal(r4.request.contents[0].parts[0].thoughtSignature, "tsig");
  assert.doesNotMatch(r4.request.contents[0].parts[1].text, /gem-pass/);
  assert.doesNotMatch(JSON.stringify(r4.request.contents[0].parts[2]), /gem-tok/);
});

test("JSON in tool content arrays is structurally redacted without mutating associations or non-text blocks", () => {
  const redactor = createOutboundRedactor();
  const text = JSON.stringify({ auth: { clientSecret: "fixture-array-secret" }, tokenCount: 42 });
  const parts = [{ type: "text", text }, { type: "image", data: "OPAQUE_IMAGE", mimeType: "image/png" }];
  const cases = [
    ["responses", { input: [{ type: "function_call_output", call_id: "call_array", output: parts }] }, value => value.input[0].output],
    ["responses", { input: [{ type: "custom_tool_call_output", call_id: "call_array", output: parts }] }, value => value.input[0].output],
    ["chat-completions", { messages: [{ role: "tool", tool_call_id: "call_array", content: parts }] }, value => value.messages[0].content],
    ["messages", { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_array", content: parts }] }] }, value => value.messages[0].content[0].content],
  ];
  for (const [protocol, request, content] of cases) {
    const before = structuredClone(request);
    const result = redactor.redactRequest(request, protocol);
    assert.equal(result.redactions, 1);
    const cleaned = content(result.request);
    const parsed = JSON.parse(cleaned[0].text);
    assert.match(parsed.auth.clientSecret, /^\[REDACTED_SECRET_[a-f0-9]{8}\]$/);
    assert.equal(parsed.tokenCount, 42);
    assert.equal(cleaned[1], parts[1]);
    assert.match(JSON.stringify(result.request), /call_array/);
    assert.deepEqual(request, before);
    assert.deepEqual(redactor.redactRequest(result.request, protocol), { request: result.request, changed: false, redactions: 0 });
  }
});

test("channel diagnostics local proxy redacts outbound requests when enabled, fails closed on bad bodies, and stays off by default", async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cli-link-outbound-proxy-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const received = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      received.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "resp_1", status: "completed", model: "gpt-test", usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }));
    });
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const key = makeSampleKey();

  // 1. Default off -> forwards body byte-for-byte unchanged
  const offId = randomUUID();
  const offProxy = await startChannelDiagnostics({
    root: base, project: "demo", terminalId: offId, runId: randomUUID(),
    channel: { id: "ch1", name: "Relay", host: "127.0.0.1", model: "gpt-test", protocol: "responses" },
    upstream: upstreamUrl,
  });
  t.after(() => offProxy.close());
  const rawPayload = JSON.stringify({ model: "gpt-test", input: [{ type: "function_call_output", call_id: "c1", output: `Authorization: Bearer ${key}` }] });
  const offRes = await fetch(offProxy.baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: rawPayload });
  assert.equal(offRes.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].body, rawPayload);

  // 2. Enabled -> strips secret before upstream, keeps deterministic placeholder across turns, records count without secret
  const onId = randomUUID();
  const onProxy = await startChannelDiagnostics({
    root: base, project: "demo", terminalId: onId, runId: randomUUID(),
    channel: { id: "ch1", name: "Relay", host: "127.0.0.1", model: "gpt-test", protocol: "responses" },
    upstream: upstreamUrl,
    outboundRedaction: true,
    replayCompatibility: true,
  });
  t.after(() => onProxy.close());
  const turn1 = JSON.stringify({ model: "gpt-test", input: [{ id: "item_1", type: "function_call_output", call_id: "c1", output: `Authorization: Bearer ${key}` }] });
  const turn2 = JSON.stringify({ model: "gpt-test", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: `Again: ${key}` }] }] });
  assert.equal((await fetch(onProxy.baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: turn1 })).status, 200);
  assert.equal((await fetch(onProxy.baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: turn2 })).status, 200);
  assert.equal(received.length, 3);
  const parsed1 = JSON.parse(received[1].body);
  const parsed2 = JSON.parse(received[2].body);
  assert.equal(parsed1.input[0].id, undefined, "replayCompatibility item ID stripping still works alongside outbound redaction");
  assert.ok(!received[1].body.includes(key));
  assert.doesNotMatch(received[1].body, /Bearer/);
  assert.ok(!received[2].body.includes(key));
  const tag1 = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(parsed1.input[0].output)?.[0];
  const tag2 = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(parsed2.input[0].content[0].text)?.[0];
  assert.ok(tag1);
  assert.equal(tag1, tag2);

  // 3. Fail closed when outboundRedaction is on and request body is malformed JSON (must NOT reach upstream!)
  const badRes = await fetch(onProxy.baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: `{ not valid json ${key}` });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.equal(badBody.error.code, "outbound_redaction_failed");
  assert.equal(received.length, 3, "malformed request must be blocked locally without reaching upstream");

  // A valid JSON tool result whose structural redaction fails must also stay local.
  let nested = { token: "fixture-depth-secret" };
  for (let i = 0; i < 70; i++) nested = { value: nested };
  const deepRes = await fetch(onProxy.baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: [{ type: "function_call_output", call_id: "c1", output: [{ type: "text", text: JSON.stringify(nested) }] }] }) });
  assert.equal(deepRes.status, 400);
  assert.equal((await deepRes.json()).error.code, "outbound_redaction_failed");
  assert.equal(received.length, 3, "redaction failure must not forward partially cleaned tool content");

  // 4. Verify diagnostics snapshot & disk file retain counts only, zero raw secrets
  await onProxy.flush();
  const snap = onProxy.snapshot();
  assert.equal(snap.outboundRedaction, true);
  assert.equal(snap.records.at(-1).request.outbound_redaction_applied, true);
  assert.equal(snap.records.at(-1).request.outbound_redactions, 1);
  const disk = await readFile(diagnosticLocation(base, { client: "codex-cli", project: "demo", terminalId: onId }), "utf8");
  assert.ok(!disk.includes(key));
});

test("outbound auth fields use a plain marker and keep surrounding tool output intact", () => {
  const redactor = createOutboundRedactor();
  const input = [
    { type: "function_call_output", call_id: "a", output: "{'Authorization':'Test local-synthetic', 'safe':42}" },
    { type: "function_call_output", call_id: "b", output: JSON.stringify({
      headers: { "Proxy-Authorization": "Basic YQ==", authorization: "Test other-demo", accept: "*/*" }, next_page_token: "keep",
    }) },
    { type: "message", role: "user", content: "b'\\r\\nauthorization:' and 'Bearer tiny'" },
  ];
  const original = structuredClone(input);
  const result = redactor.redactRequest({ input }, "responses");
  assert.equal(result.redactions, 5);
  assert.deepEqual(input, original);
  assert.equal(result.request.input[0].output, "{'Authorization':'[REDACTED]', 'safe':42}");
  assert.deepEqual(JSON.parse(result.request.input[1].output), {
    headers: { "Proxy-Authorization": "[REDACTED]", authorization: "[REDACTED]", accept: "*/*" }, next_page_token: "keep",
  });
  assert.match(result.request.input[2].content, /^b'\\r\\n\[REDACTED\]' and '\[REDACTED_KEY_[a-f0-9]{8}\]'$/);
  const repeat = redactor.redactRequest(result.request, "responses");
  assert.equal(repeat.changed, false);
  assert.equal(repeat.redactions, 0);
  assert.deepEqual(repeat.request, result.request);
});

test("outbound redactor keeps ordinary code snippets intact while scrubbing embedded credentials", () => {
  const redactor = createOutboundRedactor();
  const key = makeSampleKey();
  const snippet = [
    "const token = createToken(user);",
    "input.token = currentNode.value;",
    "return { token: nextToken, count: 5 };",
    'let next_page_token = "cursor_page_2";',
    "const secret = getSecretName();",
  ].join("\n");
  const req = {
    model: "gpt-test",
    input: [
      { type: "function_call_output", call_id: "c_code", output: snippet },
      { type: "function_call_output", call_id: "c_mixed", output: `${snippet}\nSERVICE_API_KEY=${key}` },
    ],
  };
  const res = redactor.redactRequest(req, "responses");
  assert.equal(res.changed, true);
  assert.equal(res.redactions, 1);
  assert.equal(res.request.input[0].output, snippet);
  assert.ok(res.request.input[1].output.startsWith(snippet + "\nSERVICE_API_KEY=[REDACTED_KEY_"));
  assert.ok(!res.request.input[1].output.includes(key));
});

test("desktop diagnostics settings persist opt-in outboundRedaction and expose channelOutboundRedaction helper", async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), "cli-link-desktop-redaction-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const deps = {
    channel: ({ channelId }) => ({ channel: { id: channelId, name: "ThirdParty", host: "relay.example", model: "gpt-test", protocol: "responses" }, baseUrl: "https://relay.example/v1" }),
    startService: async () => {},
    startTimeoutMs: 50,
  };
  assert.equal(await channelOutboundRedaction(base, { channelId: "third-party" }), false);
  const saved = await configureDesktopDiagnostics(base, {
    project: "demo", channelId: "third-party", enabled: false, threadIds: [],
    outboundRedaction: true, expectedRevision: 0, requestId: "req-1",
  }, deps);
  assert.equal(saved.outboundRedaction, true);
  assert.equal(await channelOutboundRedaction(base, { channelId: "third-party" }), true);
  const readBack = await readDesktopDiagnostics(base, { serviceId: saved.serviceId });
  assert.equal(readBack.outboundRedaction, true);
});
