import assert from "node:assert/strict";
import test from "node:test";
import { classifyCodexLimit, countCodexRelayTurns, evaluateCodexRelayError, nextCodexRelayTitle, previewCodexRelayError } from "../src/codex-relay-rules.mjs";

const noRelay = { shouldRelay: false, ruleId: null, category: null, matchedBy: null, diagnostics: [] };
const turnLimit = { shouldRelay: true, ruleId: "session_turn_limit", category: "turn_limit",
  matchedBy: "error.message", diagnostics: [] };
const unsupported = { ...turnLimit, ruleId: "unsupported_compact", category: "compact_unsupported" };

test("recognizes reached session turn and cumulative call limits, not thresholds or quotas", () => {
  for (const message of ["当前会话已达 100 轮上限", "本会话累计调用已达 100 次上限，请开启新会话。",
    "该对话已达到20轮的上限", "Session turn limit exceeded", "This session has reached its limit of 100 turns."])
    assert.deepEqual(evaluateCodexRelayError(message), turnLimit);
  for (const message of ["当前会话未达 100 轮上限", "本会话接近 100 次上限", "每天已达 100 次上限",
    "会话已达 100 字上限", "session turn limit is 100", "context length exceeded", "已达 100 次上限"])
    assert.deepEqual(evaluateCodexRelayError(message), noRelay);
});

test("recognizes unsupported compaction but not unrelated compact or context errors", () => {
  for (const message of ["本站不支持上下文压缩", "上下文压缩暂不支持", "unsupported compact",
    "Context compaction is NOT supported.", "This site doesn't support compact."])
    assert.deepEqual(evaluateCodexRelayError(new Error(message)), unsupported);
  for (const message of ["本站支持上下文压缩", "压缩请求失败", "Failed to compact", "unsupported compact format",
    "compact", "unsupported content", "compact is supported"])
    assert.deepEqual(evaluateCodexRelayError(message), noRelay);
});

test("recognizes a leading model family before session turn limits and unsupported compaction", () => {
  for (const message of [
    "GPT 当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。",
    "Gemini 当前会话累计调用已达 140 次上限，请新开会话继续。",
    "Codex 当前单会话已达 100 轮上限",
    "Claude 本会话助手轮数已达 100 轮上限",
    "GPT 该对话调用次数已达到 100 次上限",
    "GPT session turn limit reached",
    "Codex this session has reached its limit of 100 turns.",
    "Gemini Session turn limit has been exceeded!",
    "Claude session exceeded its limit of 100 calls.",
  ]) assert.deepEqual(evaluateCodexRelayError(message), turnLimit, message);
  for (const message of ["GPT 本站不支持上下文压缩", "Gemini 当前渠道暂不支持上下文压缩。",
    "Codex unsupported compact", "Claude Context compaction is NOT supported.", "GPT This site doesn't support compact."])
    assert.deepEqual(evaluateCodexRelayError(message), unsupported, message);
  // Only the four known model families may lead; thresholds, other prefixes and
  // quoted log sentences stay unmatched.
  for (const message of ["GPT 当前会话未达 100 轮上限", "Gemini 会话已达 100 轮上限值的 80%",
    "OpenAI 当前会话已达 100 轮上限", "GPT-4 当前会话已达 100 轮上限", "Gpt 当前会话已达 0 轮上限",
    "GPT session turn limit is 100", "日志示例：GPT 当前会话已达 100 轮上限", "GPT 本站支持上下文压缩",
    "Previous message said: GPT session turn limit reached", "GPT unsupported compact format", "GPT 不支持上下文压缩的提示已关闭"])
    assert.deepEqual(previewCodexRelayError(message), { ...noRelay, reason: "no_match" }, message);
});

test("model-prefixed limits survive bare JSON and HTTP 400 wrapping but stay vetoed by failures", () => {
  const real = "GPT 当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。";
  const calls = "Gemini 当前会话累计调用已达 140 次上限，请新开会话继续。";
  const native = (message, extra = {}) => ({ codex_error_info: "other", ...extra,
    message: JSON.stringify({ error: { code: "invalid_request_error", message } }) + "\n" });
  assert.deepEqual(evaluateCodexRelayError(native(real)), turnLimit);
  assert.equal(classifyCodexLimit(native(real)).category, "turn_limit");
  assert.equal(classifyCodexLimit(native(calls)).ruleId, "session_turn_limit");
  assert.equal(classifyCodexLimit(native("GPT 本站不支持上下文压缩")).category, "compaction_unsupported");
  for (const message of [real, calls, "GPT session turn limit reached", "GPT 本站不支持上下文压缩"]) {
    for (const prefix of ["HTTP 400: ", "unexpected status 400 Bad Request: "])
      assert.deepEqual(evaluateCodexRelayError({ code: "invalid_request_error", message: prefix + JSON.stringify({ error: { message } }) + "\n" }),
        message.includes("压缩") ? unsupported : turnLimit, prefix + message.slice(0, 16));
  }
  for (const [input, reason] of [
    [{ status: 429, error: { message: real } }, "rate_limit"],
    [{ status: 503, error: { message: real, code: "session_turn_limit" } }, "upstream"],
    [{ status: 401, error: { code: "unsupported_compact", message: real } }, "access"],
    [{ status: 402, error: { message: calls } }, "quota"],
    [{ code: "content_filter", error: { message: real } }, "access"],
    [{ error: { message: real, type: "content_filter" } }, "access"],
    [{ error: { message: calls, code: "insufficient_quota" } }, "quota"],
    [native(real, { status: 429 }), "rate_limit"],
    [native(real, { status: 401 }), "access"],
    [{ message: "HTTP 429", error: native(real) }, "rate_limit"],
    [{ status: 403, error: { message: calls, code: "session_turn_limit" } }, "access"],
    [{ status: 418, error: { message: calls, type: "content_filter" } }, "access"],
    [{ error: { message: calls, policy_code: "safety_policy" } }, "access"],
  ]) {
    assert.deepEqual(previewCodexRelayError(input), { ...noRelay, reason }, JSON.stringify(input).slice(0, 80));
    assert.deepEqual(evaluateCodexRelayError(input), noRelay);
    assert.equal(classifyCodexLimit(input), null);
  }
  assert.equal(classifyCodexLimit(native(real), { codexErrorInfo: { cyberPolicy: {} } }), null);
});

test("uses only typed error fields in parsed objects and serialized JSON", () => {
  const input = { status: 400, error: { message: "当前会话已达 100 轮上限" } };
  assert.deepEqual(evaluateCodexRelayError(input), turnLimit);
  assert.deepEqual(evaluateCodexRelayError(JSON.stringify(input)), turnLimit);
  assert.deepEqual(evaluateCodexRelayError({ error: { code: "SESSION_TURN_LIMIT_REACHED" } }),
    { ...turnLimit, matchedBy: "error.code" });
  assert.deepEqual(evaluateCodexRelayError({ code: "context_compaction_not_supported" }),
    { ...unsupported, matchedBy: "error.code" });
  for (const value of [null, 42, [], {}, { description: "unsupported compact" }, { error: { message: ["unsupported compact"] } },
    { status: "unsupported compact" }, '{"error":{"message":"unsupported compact"', JSON.stringify([input]),
    "unsupported compact." + "x".repeat(2048)]) assert.deepEqual(evaluateCodexRelayError(value), noRelay);
});

test("ordinary rate limits and transport failures veto both default and custom matches", () => {
  const custom = [{ id: "any-message", pattern: ".+" }, { id: "too-many", field: "status", pattern: "^429$" }];
  for (const input of ["429", "HTTP 429 Too Many Requests", "timeout", "read ECONNRESET", "socket timed out",
    "请求超时", "普通限流", "HTTP_429", "request_timed_out", "ETIMEDOUT: unsupported compact", { error: { code: "rate_limit_exceeded", message: "unsupported compact" } },
    { status: 429, error: { message: "当前会话已达 100 轮上限" } }, { status: "429", error: { code: "unsupported_compact" } },
    { code: "ECONNRESET", error: { message: "unsupported compact" } },
    { status: 408, message: "blocked" }, { status: 504, message: "blocked" }, { code: "ECONNRESET", message: "blocked" }]) {
    assert.deepEqual(evaluateCodexRelayError(input), noRelay);
    assert.deepEqual(evaluateCodexRelayError(input, custom), noRelay);
  }
  assert.deepEqual(evaluateCodexRelayError("当前会话已达 429 轮上限"), turnLimit);
});

test("a shadowed transient code or status can veto a relay but cannot supply a positive match", () => {
  const custom = [{ id: "all", pattern: ".+" }];
  for (const input of [
    { code: "ECONNRESET", error: { code: "session_turn_limit" } },
    { code: "rate_limit_exceeded", error: { code: "unsupported_compact" } },
    { status: 400, error: { status: "429", message: "unsupported compact" } },
    { status: 500, error: { status: 408, message: "ordinary" } },
    { status: 400, error: { status: 504, message: "Session turn limit reached" } },
  ]) {
    assert.deepEqual(evaluateCodexRelayError(input), noRelay);
    assert.deepEqual(evaluateCodexRelayError(JSON.stringify(input), custom), noRelay);
  }
  assert.deepEqual(evaluateCodexRelayError({ code: "session_turn_limit", error: { code: "other" } }), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ status: 400, error: { status: 451 } },
    [{ id: "inner", field: "status", pattern: "^451$" }]), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ code: "upstream", error: { code: "session_turn_limit" } }),
    { ...turnLimit, matchedBy: "error.code" });
});

test("outer and nested failures veto quoted limits in the preview and the actual rule engine", () => {
  const hit = { code: "session_turn_limit", message: "Session turn limit reached" };
  const rules = [{ id: "any", pattern: ".+" }];
  for (const [fields, reason] of [
    [{ message: "HTTP 429: too many requests" }, "rate_limit"], [{ statusCode: 429 }, "rate_limit"],
    [{ status_code: 408 }, "transport"], [{ http_status: 502 }, "upstream"], [{ relay_status: 504 }, "transport"],
    [{ type: "channel_diagnostics_transport_error" }, "transport"], [{ node_code: "ENOTFOUND" }, "transport"],
    [{ transport_error: "client_disconnected" }, "transport"], [{ code: "upstream_connection_failed" }, "transport"],
    [{ message: "unexpected status 504 Gateway Timeout: upstream_timeout" }, "transport"],
    [{ message: "unexpected status 502: Session turn limit reached" }, "upstream"],
    [{ status: 503 }, "upstream"], [{ status: 401 }, "access"], [{ code: "invalid_api_key" }, "access"],
    [{ message: "无效的令牌" }, "access"], [{ status: 402 }, "quota"], [{ code: "insufficient_quota" }, "quota"],
    [{ type: "content_filter" }, "access"], [{ policy_code: "safety_policy" }, "access"],
    [{ message: "x".repeat(2049) }, "too_long"], [{ status: [429] }, "invalid_error"],
  ]) {
    for (const input of [{ ...fields, error: hit }, { status: 400, error: { ...hit, ...fields } }]) {
      for (const payload of [input, JSON.stringify(input)]) {
        assert.deepEqual(previewCodexRelayError(payload, rules), { ...noRelay, reason });
        assert.deepEqual(evaluateCodexRelayError(payload, rules), noRelay);
        assert.deepEqual(evaluateCodexRelayError(payload), noRelay);
      }
    }
  }
});

test("a plain limit and HTTP 400 cannot mask a later explicit failure", () => {
  const prefix = "Session turn limit reached. HTTP 400; ";
  assert.deepEqual(evaluateCodexRelayError(prefix), turnLimit);
  for (const [marker, reason] of [["HTTP 503", "upstream"], ["HTTP 401", "access"], ["HTTP/1.1 504", "transport"],
    ["status code: 408", "transport"], ["unexpected status 403", "access"], ["402 Payment Required", "quota"],
    ["HTTP 400; status=407", "access"], ["HTTP 429", "rate_limit"]]) {
    const message = prefix + marker;
    assert.deepEqual(previewCodexRelayError(message), { ...noRelay, reason }, marker);
    assert.deepEqual(evaluateCodexRelayError(message, [{ id: "all", pattern: ".+" }]), noRelay, marker);
    assert.deepEqual(evaluateCodexRelayError({ status: "400; " + marker, error: { code: "session_turn_limit" } }), noRelay);
  }
});

test("a diagnostic sentence, quoted error or incidental substring cannot trigger a default handoff", () => {
  for (const text of ["Previous message said: Session turn limit reached", "Site says 'unsupported compact'",
    "The service does not support compaction plugins", "This site does not support compact requests",
    "日志示例：当前会话已达 100 轮上限", "不支持上下文压缩的提示已关闭", "会话已达 100 轮上限值的 80%",
    "This session has reached its limit of 0 turns", "Please check whether this session turn limit exceeded"]) {
    assert.deepEqual(previewCodexRelayError(text), { ...noRelay, reason: "no_match" });
    assert.deepEqual(evaluateCodexRelayError(text), noRelay);
  }
  assert.deepEqual(evaluateCodexRelayError({ message: "unsupported compact", error: { message: "ordinary failure" } }), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ type: "session_turn_limit", error: { message: "ordinary failure" } }), noRelay);
  for (const text of ["当前会话已达 504 轮上限", "本会话累计调用已达 100 次上限，请开启新会话。",
    "This session has reached its limit of 429 turns.", "The session turn limit has been reached!",
    "HTTP 400: 本会话已达 100 轮上限", "unexpected status 400 Bad Request: Session turn limit reached"])
    assert.deepEqual(previewCodexRelayError(text), { ...turnLimit, reason: "matched" });
  for (const text of ["本站不支持上下文压缩。", "当前渠道暂不支持上下文压缩", "This model does not support context compaction."])
    assert.deepEqual(evaluateCodexRelayError(text), unsupported);
});

test("native error.message unwraps one bare JSON object without inventing a status or bypassing vetoes", () => {
  const error = { code: "invalid_request_error", message: "本站不支持上下文压缩，请直接新开一个会话继续" };
  const native = body => ({ message: JSON.stringify(body) + "\n", codex_error_info: "other" });
  const sample = native({ error });
  assert.deepEqual(evaluateCodexRelayError(sample), unsupported);
  assert.equal(classifyCodexLimit(sample).category, "compaction_unsupported");
  for (const status of [401, 429, 503]) {
    assert.deepEqual(evaluateCodexRelayError(native({ status, error })), noRelay);
    assert.equal(classifyCodexLimit({ ...sample, status }), null);
  }
  assert.equal(classifyCodexLimit(native({ error: { ...error, code: "insufficient_quota" } })), null);
  assert.deepEqual(evaluateCodexRelayError(native({ error: sample })), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ message: "log: " + sample.message }), noRelay);
  const byStatus = [{ id: "bad_request", field: "status", pattern: "^400$" }];
  const plain = native({ error: { message: "ordinary" } });
  assert.deepEqual(evaluateCodexRelayError(plain, byStatus), noRelay);
  assert.equal(evaluateCodexRelayError({ ...plain, status: 400 }, byStatus).ruleId, "bad_request");
});

test("only a complete HTTP 400 wrapper can supply an inner error and it cannot hide another failure", () => {
  const body = JSON.stringify({ error: { message: "当前会话已达 100 轮上限" } });
  for (const prefix of ["unexpected status 400 Bad Request: ", "HTTP/1.1 400: ", "HTTP 400: "]) {
    const line = prefix + body + ", url: https://fixture.invalid/PRIVATE";
    assert.deepEqual(evaluateCodexRelayError(line), turnLimit);
    assert.deepEqual(evaluateCodexRelayError({ message: line }), turnLimit);
    assert.deepEqual(evaluateCodexRelayError({ status: "502 Bad Gateway", message: line }), noRelay);
    assert.deepEqual(evaluateCodexRelayError({ message: "HTTP 429", error: { message: line } }), noRelay);
    assert.deepEqual(evaluateCodexRelayError(prefix + JSON.stringify({ error: { code: "unsupported_compact" } })),
      { ...unsupported, matchedBy: "error.code" });
    assert.deepEqual(evaluateCodexRelayError(prefix + JSON.stringify({ status: 504, error: { code: "session_turn_limit" } })), noRelay);
    assert.deepEqual(evaluateCodexRelayError(prefix + body.slice(0, -1)), noRelay);
    assert.deepEqual(evaluateCodexRelayError(prefix + body + " trailing text"), noRelay);
    assert.deepEqual(evaluateCodexRelayError(prefix + JSON.stringify({ error: { message: line } })), noRelay);
  }
  assert.deepEqual(evaluateCodexRelayError("Log example: " + body), noRelay);
  assert.deepEqual(evaluateCodexRelayError("unexpected status 504 Gateway Timeout: " + body), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ error: { message: "HTTP 400: " + body, type: "authentication_error" } }), noRelay);
});

test("rule preview reports only the bounded decision and diagnostics, without the sample or rule body", () => {
  const sample = { error: { code: "VENDOR_PRIVATE_DATA", message: "PRIVATE_ERROR" }, url: "PRIVATE_URL" };
  const rules = [{ id: "candidate", field: "error.code", pattern: "^VENDOR_PRIVATE_DATA$" }];
  const before = structuredClone({ sample, rules });
  const preview = previewCodexRelayError(sample, rules);
  assert.deepEqual(preview, { shouldRelay: true, category: "custom", ruleId: "candidate", matchedBy: "error.code",
    reason: "matched", diagnostics: [] });
  assert.doesNotMatch(JSON.stringify(preview), /PRIVATE/);
  assert.deepEqual({ sample, rules }, before);
  assert.deepEqual(previewCodexRelayError(sample), { ...noRelay, reason: "no_match" });
  for (const invalid of [null, "[", '{"error":', { error: "unsupported compact" }])
    assert.deepEqual(previewCodexRelayError(invalid), { ...noRelay, reason: "invalid_error" });
  assert.deepEqual(previewCodexRelayError("x".repeat(65537)), { ...noRelay, reason: "too_long" });
});

test("custom patterns match exactly the selected field, in priority order after defaults", () => {
  const rules = [
    { id: "tenant", field: "error.code", pattern: "^tenant_(?:full|closed)$" },
    { id: "count", field: "error.message", pattern: "^calls: [0-9]{1,3}$", flags: "u" },
    { id: "site", field: "status", pattern: "^451$" },
  ];
  for (const [input, rule] of [[{ error: { code: "TENANT_FULL", message: "calls: 90" }, status: 451 }, rules[0]],
    [{ error: { message: "calls: 91" }, status: 451 }, rules[1]], [{ status: 451 }, rules[2]]]) {
    assert.deepEqual(evaluateCodexRelayError(JSON.stringify(input), rules),
      { shouldRelay: true, ruleId: rule.id, category: "custom", matchedBy: rule.field, diagnostics: [] });
  }
  for (const input of ["tenant_closed", "CALLS: 100", { error: { code: 451 } }, { status: [451] }])
    assert.deepEqual(evaluateCodexRelayError(input, rules), noRelay);
  assert.deepEqual(evaluateCodexRelayError({ message: "unsupported compact", status: 451 }, rules), unsupported);
});

test("invalid rules produce bounded index/code diagnostics without disabling valid rules", () => {
  const rules = [null, {}, { id: "unknown", field: "details", pattern: "abc" }, { id: "invalid", pattern: "[" },
    { id: "long", pattern: "x".repeat(257) }, { id: "flags", pattern: "x", flags: "g" }, { id: "all", pattern: ".*" },
    { id: "blank", pattern: "   " }, { id: "valid", pattern: "^full$" }, { id: "valid", pattern: "x" },
    { id: "unsupported_compact", pattern: "x" }, { id: "extra", pattern: "x", other: true }];
  const codes = ["invalid_rule", "invalid_rule", "invalid_rule", "invalid_regex", "regex_too_long", "invalid_flags",
    "empty_match", "invalid_rule", null, "invalid_rule", "invalid_rule", "invalid_rule"];
  const diagnostics = codes.flatMap((code, index) => code ? [{ index, code }] : []);
  assert.deepEqual(evaluateCodexRelayError("full", rules), { ...turnLimit, ruleId: "valid", category: "custom", diagnostics });
  assert.deepEqual(evaluateCodexRelayError("unsupported compact", rules), { ...unsupported, diagnostics });
  assert.deepEqual(evaluateCodexRelayError("x", rules), { ...noRelay, diagnostics });
  assert.deepEqual(evaluateCodexRelayError("x", "x").diagnostics, [{ index: null, code: "invalid_rules" }]);
  const many = Array.from({ length: 33 }, (_, i) => ({ id: `r${i}`, pattern: `^${i}$` }));
  assert.deepEqual(evaluateCodexRelayError("32", many), { ...noRelay, diagnostics: [{ index: 32, code: "too_many_rules" }] });
  const boundary = "x".repeat(256);
  assert.equal(evaluateCodexRelayError(boundary, [{ id: "limit", pattern: boundary }]).ruleId, "limit");
});

test("rejects nested, ambiguous and excessive repetitions before executing them", () => {
  const patterns = ["(a+)+$", "(?:a*){1,9}", "((a{2,})b)+", "(a|aa)*b", "(a?)+", "([a-z]+)+",
    "(a[)]*)+", "(a\\)+)+", "(?=a)a", "(a)\\1", "a{100000}", "a{1,50}", "a*a*a*b"];
  for (const pattern of patterns) {
    const result = evaluateCodexRelayError("aaaa!", [{ id: "bad", pattern }]);
    assert.deepEqual(result, { ...noRelay, diagnostics: [{ index: 0, code: "unsafe_regex" }] }, pattern);
  }
  for (const [pattern, text] of [["^\\(a\\+\\)\\+$", "(a+)+"], ["^[()+*]+$", "()+*"], ["^第\\d+轮$", "第100轮"]])
    assert.equal(evaluateCodexRelayError(text, [{ id: "literal", pattern }]).ruleId, "literal");
});

test("increments a single leading continuation number without changing the original title", () => {
  const first = nextCodexRelayTitle("  原标题 \t");
  assert.equal(first, "续01 · 原标题");
  assert.equal(nextCodexRelayTitle(first), "续02 · 原标题");
  assert.equal(nextCodexRelayTitle(" 续9·  题目  "), "续10 · 题目");
  assert.equal(nextCodexRelayTitle("续99 ・ 原标题"), "续100 · 原标题");
  assert.equal(nextCodexRelayTitle("续9007199254740992 · 题目"), "续9007199254740993 · 题目");
  assert.equal(nextCodexRelayTitle("正文 续02 · 补充"), "续01 · 正文 续02 · 补充");
  assert.equal(nextCodexRelayTitle("   "), "续01 · 未命名");
});

test("title truncation respects UTF-8 bytes and never splits supplementary characters", () => {
  const title = "中𠀀文".repeat(5000);
  assert.equal(nextCodexRelayTitle(title, { maxBytes: 15 }), "续01 · 中");
  assert.equal(nextCodexRelayTitle(title, { maxBytes: 16 }), "续01 · 中𠀀");
  for (const maxBytes of [1, 3, 8, 9, 10, 11, 12, 17, 160]) {
    const result = nextCodexRelayTitle(title, { maxBytes });
    assert.ok(Buffer.byteLength(result) <= maxBytes);
    assert.ok(result.isWellFormed());
    assert.ok(`续01 · ${title}`.startsWith(result));
  }
  assert.ok(Buffer.byteLength(nextCodexRelayTitle(title)) <= 160);
  for (const maxBytes of [0, -1, "3", 3.5]) assert.throws(() => nextCodexRelayTitle(title, { maxBytes }), RangeError);
});

const event = (type, response_id, extra = {}) => ({ type: "event_msg", payload: { type, response_id, ...extra } });
const message = (role, response_id, extra = {}) => ({ type: "response_item", payload: { type: "message", role, response_id, ...extra } });

test("counts each effective response_id once across rollout forms and repeated completions", () => {
  const entries = [message("assistant", "a"), event("agent_message", "a"), event("task_complete", "a"),
    { type: "response.completed", response_id: "b" }, { ...event("task_complete"), response_id: " b " },
    event("task_complete", "c", { turn_id: "same" }), event("task_complete", "d", { turn_id: "same" })];
  assert.equal(countCodexRelayTurns(entries), 4);
  assert.equal(countCodexRelayTurns(entries.map(JSON.stringify).join("\r\n")), 4);
  assert.equal(countCodexRelayTurns(["bad line", ...entries, "{"]), 4);
});

test("does not count steering, partial, failed, foreign or unidentified responses", () => {
  const entries = [{ type: "session_meta", payload: { id: "local" } }, event("turn_aborted", "a"),
    message("user", "b"), event("task_started", "c"), event("task_complete", "d", { thread_id: "foreign" }),
    message("assistant", "e", { phase: "commentary" }), message("assistant", "f", { status: "in_progress" }),
    event("task_complete", "g", { error: "failed" }), event("task_complete", null, { turn_id: "other" }),
    { ...event("task_complete", "i"), thread_id: "foreign" }, { ...message("assistant", "j"), status: "failed" },
    { type: "response.failed", response_id: "h" }, event("task_complete", 42), event("task_complete", "  "), null];
  assert.equal(countCodexRelayTurns(entries), 0);
  assert.equal(countCodexRelayTurns([...entries, event("task_complete", "ok", { thread_id: "local" }),
    { type: "session_meta", payload: { id: "next" } }, event("task_complete", "next")]), 1);
  assert.equal(countCodexRelayTurns(null), 0);
});
