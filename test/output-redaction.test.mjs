import assert from "node:assert/strict";
import test from "node:test";
import { createSecretRedactor, redactMcpResponse } from "../src/output-redaction.mjs";

const makeProjKey = (ch = "A") => ["sk", "proj", ch.repeat(32)].join("-");
const makeRelayKey = () => ["sk", "1234567890abcdef1234567890"].join("-");

test("redacts named and recognized credentials from text and structured MCP output while preserving key names", () => {
  const token = makeProjKey("A");
  const shortRelayKey = makeRelayKey();
  const result = redactMcpResponse({
    content: [{ type: "text", text: JSON.stringify({ detail: `provider returned ${token} and ${shortRelayKey}`, apiKey: "fixture-key-value", safe: "ordinary text", enabled: true }) }],
    structuredContent: { result: { detail: `provider returned ${token}`, apiKey: "fixture-key-value", safe: "ordinary text", tokenCount: 42 } },
  });
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(token));
  assert.ok(!serialized.includes(shortRelayKey));
  assert.doesNotMatch(serialized, /fixture-key-value/);
  assert.match(serialized, /\[REDACTED\]/);
  assert.match(serialized, /ordinary text/);
  assert.equal(result.structuredContent.result.tokenCount, 42);
  assert.equal(JSON.parse(result.content[0].text).enabled, true);
});

test("handles non-JSON text starting with braces or brackets cleanly and passes safe image/audio MCP blocks", () => {
  const relayKey = makeRelayKey();
  const bracketed = redactMcpResponse({
    content: [
      { type: "text", text: "[2026-12-25] Status OK; password=fixture-secret-val." },
      { type: "text", text: `{ not json: ${relayKey}` },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
      { type: "resource", resource: { uri: "file:///demo.txt", text: "api_key=super-secret-value" } },
    ],
  });
  assert.equal(bracketed.content[0].text, "[2026-12-25] Status OK; password=[REDACTED].");
  assert.equal(bracketed.content[1].text, "{ not json: [REDACTED]");
  assert.deepEqual(bracketed.content[2], { type: "image", data: "aW1hZ2U=", mimeType: "image/png" });
  assert.equal(bracketed.content[3].resource.text, "api_key=[REDACTED]");
});

test("fails closed on genuinely malformed content blocks or non-plain objects", () => {
  assert.throws(() => redactMcpResponse({ content: [{ type: "image", data: "missing-mime" }] }), { message: "credential_redaction_failed" });
  assert.throws(() => redactMcpResponse({ content: [{ type: "unknown", value: "x" }] }), { message: "credential_redaction_failed" });
  assert.throws(() => redactMcpResponse({ content: [{ type: "text", text: "ok" }], structuredContent: new Date() }), { message: "credential_redaction_failed" });
});

test("preserves labelled secret key names, URI structure, JWTs, PEM keys, and leaves safe literals intact", () => {
  const jwtHeader = ["eyJ", "hbGciOiJIUzI1NiJ9"].join("");
  const jwt = [jwtHeader, ["eyJ", "zdWIiOiIxMjM0NTY3ODkwIn0"].join(""), "abcDEF1234567890"].join(".");
  const pem = [
    ["-----BEGIN", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
    "SECRETKEYDATA",
    ["-----END", "OPENSSH", "PRIVATE", "KEY-----"].join(" "),
  ].join("\n");
  const bearerToken = "abcdef" + "ghijklmnopqrstuvwxyz0123456789";
  const input = [
    `Authorization: Bearer ${bearerToken}`,
    "password=fixture-password-value.",
    'const api_key = "quoted-secret-123";',
    "postgres://admin:topsecret@db.example:5432/app",
    `jwt=${jwt}`,
    pem,
    "password=null authorization=true Status is ready.",
  ].join("\n");
  const result = redactMcpResponse({ content: [{ type: "text", text: input }] });
  const text = result.content[0].text;
  assert.ok(!text.includes(bearerToken));
  assert.ok(!text.includes(jwtHeader));
  assert.doesNotMatch(text, /fixture-password-value|quoted-secret-123|topsecret|SECRETKEYDATA/);
  assert.match(text, /Authorization: \[REDACTED\]/);
  assert.match(text, /password=\[REDACTED\]\./);
  assert.match(text, /api_key = "\[REDACTED\]"/);
  assert.match(text, /postgres:\/\/\[REDACTED\]@db\.example:5432\/app/);
  assert.match(text, /password=null authorization=true Status is ready\./);
});

test("deterministic redactor maps identical secrets (bare or Bearer) to stable non-triggering placeholders", () => {
  const redactor = createSecretRedactor({ deterministic: true });
  const key = makeRelayKey();
  const first = redactor.redactText(`Key is ${key}`);
  const second = redactor.redactText(`Authorization: Bearer ${key}`);
  assert.equal(first.redactions, 1);
  assert.equal(second.redactions, 1);
  assert.ok(!first.value.includes(key));
  assert.ok(!second.value.includes(key));
  assert.doesNotMatch(second.value, /Bearer/);
  const tag1 = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(first.value)?.[0];
  const tag2 = /\[REDACTED_KEY_[a-f0-9]{8}\]/.exec(second.value)?.[0];
  assert.ok(tag1);
  assert.equal(tag1, tag2);
  // Idempotent on re-redaction
  const third = redactor.redactText(second.value);
  assert.equal(third.redactions, 0);
  assert.equal(third.value, second.value);
});

test("masks environment and namespaced credentials, including escaped quotes and truncated values", () => {
  const redactor = createSecretRedactor();
  const doubleValue = 'fixture-start"private-tail';
  const singleValue = "fixture-start\\'private-tail";
  const lines = [
    "SERVICE_API_KEY=fixture-env-value",
    "config.auth.token: fixture-token-value",
    'DB_PASSWORD=' + JSON.stringify(doubleValue) + '; ordinary=visible',
    "client_secret='" + singleValue + "'; ordinary=visible",
    'password="fixture-unclosed secret',
    "credential='fixture-unclosed secret\\",
    "token=null secret=false password=[REDACTED] tokenCount=42 max_tokens=4096",
  ];
  const result = redactor.redactText(lines.join("\n"));
  assert.equal(result.redactions, 6);
  assert.doesNotMatch(result.value, /fixture-|private-tail|unclosed/);
  assert.match(result.value, /SERVICE_API_KEY=\[REDACTED\]/);
  assert.match(result.value, /config\.auth\.token: \[REDACTED\]/);
  assert.match(result.value, /DB_PASSWORD="\[REDACTED\]"; ordinary=visible/);
  assert.match(result.value, /client_secret='\[REDACTED\]'; ordinary=visible/);
  assert.match(result.value, /token=null secret=false password=\[REDACTED\] tokenCount=42 max_tokens=4096/);
  assert.deepEqual(redactor.redactText(result.value), { value: result.value, redactions: 0 });
});

test("preserves ordinary source code expressions, type annotations, comparisons, and pagination tokens", () => {
  const redactor = createSecretRedactor({ deterministic: true });
  const code = [
    "const token = createToken(user);",
    "input.token = currentNode.value;",
    "return { token: nextToken, count: 5 };",
    'let next_page_token = "cursor_page_2";',
    'const cancel_token = "req_cancel_123";',
    "const secret = getSecretName();",
    "const api_key = process.env.OPENAI_API_KEY;",
    "const password = req.body.password;",
    "if (token === expectedToken || password == other) return token => token.trim();",
    "type AuthShape = { api_key: string; password: string; token: string | null; };",
    'const delimiter = { token: ";" };',
  ].join("\n");
  assert.deepEqual(redactor.redactText(code), { value: code, redactions: 0 });

  const jsonPayload = JSON.stringify({
    next_page_token: "cursor_page_2",
    pageToken: "cursor_page_3",
    cancel_token: "req_cancel_123",
    continuationToken: "cont_456",
    token: "real-secret-tok-999",
  });
  const redactedJson = redactor.redactTextOrJson(jsonPayload);
  assert.equal(redactedJson.redactions, 1);
  const parsed = JSON.parse(redactedJson.value);
  assert.equal(parsed.next_page_token, "cursor_page_2");
  assert.equal(parsed.pageToken, "cursor_page_3");
  assert.equal(parsed.cancel_token, "req_cancel_123");
  assert.equal(parsed.continuationToken, "cont_456");
  assert.match(parsed.token, /^\[REDACTED_SECRET_[a-f0-9]{8}\]$/);
});

test("structured redaction failure propagates instead of falling back to plain text", () => {
  let nested = { token: "fixture-depth-secret" };
  for (let i = 0; i < 70; i++) nested = { value: nested };
  const text = JSON.stringify(nested);
  const expected = { message: "credential_redaction_failed" };
  assert.throws(() => createSecretRedactor().redactTextOrJson(text), expected);
  assert.throws(() => redactMcpResponse({ content: [{ type: "text", text }] }), expected);
  const benign = '  { "ordinary": "visible", "tokenCount": 42 }';
  assert.deepEqual(createSecretRedactor().redactTextOrJson(benign), { value: benign, redactions: 0 });
});
