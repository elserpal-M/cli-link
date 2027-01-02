import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { projectRequestMetadata, requestMetadata } from "../src/capture-metadata.mjs";
import { previewCodexRelayError } from "../src/codex-relay-rules.mjs";

const source = await readFile(new URL("../web/channel-diagnostics.js", import.meta.url), "utf8");

// Run the real browser module with an inert DOM. These checks cover wording and
// text-only rendering of record cards, not browser layout or visual acceptance.
function load(api = {}) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.textContent = ""; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    setAttribute(key, value) { this.attributes[key] = value; }
    get options() { return this.children; }
    querySelector(tag) { return walk(this).find(item => item.tag === tag); }
    focus() {}
    addEventListener() {}
    showModal() { this.open = true; }
  }
  const document = { createElement: tag => new Element(tag), documentElement: { lang: "zh" }, body: new Element("body") };
  const context = vm.createContext({ document, crypto, ...api });
  vm.runInContext(`${source.replace(/^import .*$/gm, "").replace(/^export /gm, "")}
globalThis.api = { document, diagnosticTranslations, transportExplanation, createDiagnosticRecords,
  createDesktopConversationDiagnostics, createDesktopDiagnosticsPanel, createHandoffCheck, handoffReasons };`, context);
  return context.api;
}
const walk = node => [node, ...node.children.flatMap(walk)];
const { diagnosticTranslations: zh, transportExplanation: explain, createDiagnosticRecords } = load();
const t = (text, values = {}) => {
  let value = zh[text] || text;
  for (const [key, item] of Object.entries(values)) value = value.replaceAll(`{${key}}`, String(item));
  return value;
};

test("handoff checks read only on click, distinguish unknown from zero and translate without re-reading", async () => {
  const api = load(), calls = [];
  const window = { id: "a", project: "p", runId: "run", nativeSessionId: "session", revision: 1 };
  let result = { reason: "thresholds_disabled", metrics: { turns: 0, lastInputTokens: null, reason: "turn_in_progress" } };
  const view = api.createHandoffCheck({ t: key => api.document.documentElement.lang === "zh" ? t(key) : key,
    load: async target => { calls.push(target); return result; } });
  const button = view.element.children[0], text = () => walk(view.element).map(node => node.textContent).join(" ");
  for (const key of Object.values(api.handoffReasons)) assert.ok(zh[key], key);
  view.show(window);
  view.show({ ...window });
  assert.equal(calls.length, 0);
  assert.equal(button.textContent, "检查接力");
  await button.onclick();
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0] }, { id: "a", project: "p", runId: "run", nativeSessionId: "session" });
  assert.match(text(), /已完成轮数 0 · 最近输入 token 暂无数据/);
  assert.match(text(), /自动接力未开启 · 本回合进行中/);
  api.document.documentElement.lang = "en";
  view.show(window);
  assert.match(text(), /Automatic handoff is off/);
  assert.equal(calls.length, 1);
  result = { reason: "below_threshold", thresholds: { maxTurns: 5, maxInputTokens: 40000 },
    metrics: { turns: 4, lastInputTokens: 21000, reason: null } };
  await button.onclick();
  assert.match(text(), /Completed turns 4 \/ 5 · Last input tokens 21,000 \/ 40,000/);
  assert.match(text(), /Below threshold/);
  api.document.documentElement.lang = "zh";
  for (const [turnsConfidence, label] of [["estimated", /估计轮数 999/], ["incomplete", /历史不完整，轮数待核实/]]) {
    result = { reason: "metrics_unconfirmed", thresholds: { maxTurns: 100 }, metrics: { turnsConfidence, turns: 999, reason: null } };
    await button.onclick();
    assert.match(text(), label);
    assert.doesNotMatch(text(), /已完成轮数|已达到|\/ 100|会话数据暂不可读/);
  }
  api.document.documentElement.lang = "en";
  result = { reason: "PRIVATE_REASON", metrics: { turns: null, lastInputTokens: "PRIVATE_VALUE", reason: "PRIVATE_ERROR" } };
  await button.onclick();
  assert.match(text(), /Unable to check handoff/);
  assert.doesNotMatch(text(), /PRIVATE|Below threshold/);
});

test("the on-demand rule preview stays in the page and discards samples when closed or reassigned", async () => {
  const api = load();
  let imports = 0, reads = 0;
  const view = api.createHandoffCheck({ t: key => api.document.documentElement.lang === "zh" ? t(key) : key,
    loadRules: async () => { imports++; return { previewCodexRelayError }; }, load: () => { reads++; } });
  const row = { project: "p", id: "a", runId: "r", nativeSessionId: "s", revision: 5 };
  const [, toggle, , area] = view.element.children;
  view.show(row);
  assert.equal(imports, 0);
  assert.equal(toggle.textContent, "试判接力规则");
  assert.equal(area.hidden, true);
  await toggle.onclick();
  const [input, result] = area.children;
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(input.autocomplete, "off");
  assert.equal(input.spellcheck, false);
  assert.equal(input.attributes["aria-label"], input.placeholder);
  for (const [sample, message] of [["当前会话已达 100 轮上限", "匹配 · 会话达到上限"],
    ['{"message":"upstream_timeout PRIVATE","error":{"code":"session_turn_limit"}}', "不接力 · 连接失败或超时"],
    ["unsupported compact", "匹配 · 不支持上下文压缩"], ["HTTP 429", "不接力 · 请求限流"],
    ['{"status":401}', "不接力 · 权限或策略限制"], ['{"status":402}', "不接力 · 额度或计费问题"],
    ['{"status":503}', "不接力 · 服务异常"], ["{", "报错格式无法识别"],
    ["x".repeat(65537), "报错过长，无法试判"], ["<img src=PRIVATE>", "未匹配接力规则"], ["", ""]]) {
    input.value = sample;
    input.oninput();
    assert.equal(result.textContent, message);
    assert.equal(result.hidden, !sample);
    assert.doesNotMatch(walk(area).map(x => x.textContent).join(" "), /PRIVATE/);
  }
  input.value = "HTTP 429 PRIVATE";
  input.oninput();
  api.document.documentElement.lang = "en";
  view.show({ ...row, revision: 6 });
  assert.equal(result.textContent, "No handoff · Rate limit");
  assert.equal(imports, 1);
  await toggle.onclick();
  assert.equal(input.value, "");
  assert.equal(area.children.length, 0);
  for (const next of [{ ...row, nativeSessionId: "other" }, { ...row, runId: "other" }, { ...row, project: "other" }, null]) {
    view.show(row);
    await toggle.onclick();
    const [field] = area.children;
    field.value = "PRIVATE";
    field.oninput();
    view.show(next);
    assert.equal(field.value, "");
    assert.equal(area.hidden, true);
    assert.equal(area.children.length, 0);
  }
  assert.equal(reads, 0);
});

test("a delayed or failed module load cannot open a rule preview in another window", async () => {
  const pending = [];
  const view = load().createHandoffCheck({ t, load: () => assert.fail("no dashboard read"),
    loadRules: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  const [, toggle, , area] = view.element.children;
  view.show({ id: "one" });
  const first = toggle.onclick();
  view.show({ id: "two" });
  pending[0].resolve({ previewCodexRelayError });
  await first;
  assert.equal(area.hidden, true);
  assert.equal(area.children.length, 0);
  const failed = toggle.onclick();
  pending[1].reject(new Error("PRIVATE"));
  await failed;
  assert.equal(area.children[0].textContent, "暂时无法加载规则");
  assert.equal(area.children.length, 1);
});

test("late handoff checks cannot cross windows, reopened details or session changes", async () => {
  const pending = [], window = { id: "first", project: "a", runId: "run", nativeSessionId: "session" };
  const view = load().createHandoffCheck({ t, load: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) });
  const button = view.element.children[0], text = () => walk(view.element).map(node => node.textContent).join(" ");
  view.show(window);
  const first = button.onclick();
  assert.equal(button.disabled, true);
  await button.onclick();
  assert.equal(pending.length, 1);
  view.show({ ...window, project: "b" });
  const second = button.onclick();
  pending[0].resolve({ reason: "token_threshold" });
  await first;
  assert.equal(button.disabled, true);
  assert.doesNotMatch(text(), /已达到/);
  pending[1].resolve({ reason: "metrics_unconfirmed", metrics: { reason: "rollout_too_large" } });
  await second;
  assert.match(text(), /会话记录超出读取上限/);
  view.show({ ...window, project: "b", nativeSessionId: "new" });
  assert.doesNotMatch(text(), /读取上限/);
  const third = button.onclick();
  view.show(null);
  assert.equal(view.element.hidden, true);
  view.show(window);
  pending[2].reject(new Error("PRIVATE_ERROR"));
  await third;
  assert.doesNotMatch(text(), /PRIVATE|暂时无法/);
  const fourth = button.onclick();
  pending[3].reject(Object.assign(new Error("PRIVATE_ERROR"), { code: "terminal_changed" }));
  await fourth;
  assert.match(text(), /会话已变化/);
  assert.doesNotMatch(text(), /PRIVATE/);
});

test("diagnostics name a reported policy category without exposing raw or unknown values", () => {
  for (const [code, label] of [["cyber_policy", "Cyber 拦截"], ["content_filter", "内容过滤"], ["safety_policy", "安全策略"],
    ["misalignment_policy", "策略拒绝"], ["policy_violation", "策略拒绝"]]) {
    const result = { http_status: 403, response_state: "failed", upstream_error: true, policy_code: code };
    assert.equal(t(explain(result)), "提供方返回了策略拒绝。");
    assert.equal(outcome(render([result]).cards[0]), `HTTP 403 · ${label}`);
  }
  const result = { http_status: 403, policy_code: "PRIVATE_POLICY" };
  assert.doesNotMatch(outcome(render([result]).cards[0]), /PRIVATE/);
  assert.match(explain(result), /provider rejected the request/);
});

test("diagnostic cards identify confirmed Desktop subagents and keep unknown associations unconfirmed", () => {
  const associations = [
    ["subagent", "Codex subagent"], ["runner", "Runner-owned window"],
    ["request_header", "Matched request header"], ["future-association", "Unconfirmed conversation"],
  ];
  const snapshot = { state: "running", records: associations.map(([windowAssociation]) => ({
    windowAssociation, sessionId: windowAssociation + "-session", channel: { name: "fixture" },
    request: projectRequestMetadata({ model: "fixture-model", input_text: "PRIVATE_MESSAGE_BODY" }),
    result: { http_status: 200, response_state: "completed" },
  })) };
  for (const translate of [t, text => text]) {
    for (const conversation of [false, true]) {
      const records = createDiagnosticRecords({ t: translate, conversation, load: async () => null });
      records.set(snapshot);
      const text = walk(records.element).map(node => node.textContent);
      for (const [association, label] of associations)
        assert.equal(text.includes(translate(label) + " · " + association + "-session"), !conversation || association === "subagent");
      assert.ok(!text.join("\n").includes("PRIVATE_MESSAGE_BODY"));
    }
  }
});
// Cards come back in the order the results were given.
function render(results, name = "relay") {
  const records = createDiagnosticRecords({ t, load: async () => null });
  records.set({ state: "running", records: results.map((result, index) => ({
    at: `2026-10-28T${String(index).padStart(2, "0")}:00:00Z`, channel: { name }, sessionId: `session-${index}`, taskId: "task-1", result })) });
  const nodes = walk(records.element);
  return { nodes, cards: nodes.filter(item => item.tag === "article").reverse() };
}
const outcome = card => walk(card).find(item => item.tag === "div" && item.children[0]?.textContent === zh["Transport and outcome"]).children[1].textContent;
const note = card => {
  const index = card.children.findIndex(item => item.tag === "dl"), next = card.children[index + 1];
  return next.tag === "p" ? next.textContent : undefined;
};
const neutral = "The local proxy could not reach the provider. Check the network or proxy node first.";

test("Messages and Gemini show available metadata without empty reasoning comparison rows", () => {
  const records = createDiagnosticRecords({ t, load: async () => null });
  for (const protocol of ["messages", "gemini"]) {
    records.set({ state: "running", records: [{ at: "2026-11-30T00:00:00Z", channel: { name: "fixture", protocol },
      request: { model: "fixture-model", thinking_budget_tokens: 8000 },
      result: { http_status: 200, response_model: "returned-model", response_state: "completed", stop_reason: "STOP" } }] });
    const text = walk(records.element).map(node => node.textContent);
    assert.ok(text.includes(zh["Thinking budget"])); assert.ok(text.includes("8000")); assert.ok(text.includes("returned-model"));
    assert.ok(!text.includes(zh["First response"])); assert.ok(!text.includes(zh["Final response"]));
  }
});

test("history counts stay in metadata details and do not claim a provider quality result", () => {
  const request = requestMetadata(Buffer.from(JSON.stringify({ previous_response_id: "PRIVATE_RESPONSE",
    input: [{ role: "user", content: "PRIVATE_TASK" }, { type: "compaction", encrypted_content: "PRIVATE_CIPHER" }] })));
  for (const translate of [t, text => text]) {
    const records = createDiagnosticRecords({ t: translate, load: async () => null });
    const record = { request, result: { http_status: 200, response_state: "completed" } };
    records.set({ state: "running", records: [record] });
    const card = walk(records.element).find(item => item.tag === "article");
    const details = card.children.find(item => item.tag === "details");
    const text = walk(details).map(item => item.textContent).join("\n");
    assert.ok(text.includes(translate("User inputs in request")));
    assert.ok(text.includes(translate("Server-linked history")));
    assert.ok(text.includes(translate("Compaction included")));
    assert.doesNotMatch(text, /PRIVATE/);
    assert.ok(!walk(card.children.find(item => item.tag === "dl")).some(item => item.textContent === translate("User inputs in request")));
    records.set({ state: "running", records: [{ ...record, request: { model: "old-record" } }] });
    assert.ok(!walk(records.element).some(item => item.textContent === translate("User inputs in request")));
  }
});

test("an unsupported current channel retains previous records without claiming recording is enabled", () => {
  const records = createDiagnosticRecords({ t, load: async () => null });
  records.set({ supported: false, enabled: true, records: [{ at: "2026-11-30T00:00:00Z", channel: { name: "previous-channel" },
    result: { http_status: 200, response_state: "completed" } }] });
  const text = walk(records.element).map(node => node.textContent);
  assert.ok(text.includes(zh["Request diagnostics are unavailable for Magpie."]));
  assert.ok(text.includes("previous-channel"));
  assert.ok(!text.includes(zh["Recording enabled"]));
  records.set({ supported: false, enabled: false, reason: "google_account", records: [] });
  assert.ok(walk(records.element).some(node => node.textContent === zh["Google account requests are handled by Antigravity."]));
});

test("Desktop diagnostics distinguish live capture support, the chat's last route and paused recording in both languages", () => {
  for (const translate of [t, (text, values = {}) => text.replace("{time}", values.time ?? "")]) {
    const records = createDiagnosticRecords({ t: translate, load: async () => null, conversation: true });
    const state = { serviceId: "source", state: "running", enabled: false, records: [] };
    const text = () => walk(records.element).map(node => node.textContent).join("\n");
    records.set(state);
    assert.ok(text().includes(translate("Recording paused")));
    assert.ok(text().includes(translate("Message event recording support is unconfirmed for this proxy.")));
    assert.ok(text().includes(translate("This conversation’s last request route is unconfirmed.")));
    for (const matches of [true, false]) {
      records.set({ ...state, messageEventCapture: true, lastResponseRoute: { at: "2026-12-08T09:00:00Z", matches } });
      assert.ok(text().includes(translate("This proxy supports recording message event positions.")));
      assert.ok(text().includes(translate(matches ? "Last observed Responses request: this proxy · {time}"
        : "Last observed Responses request: another route · {time}", { time: "" })));
    }
    records.set({ ...state, state: "stopped", messageEventCapture: true });
    assert.ok(!text().includes(translate("This proxy supports recording message event positions.")));
  }
});

test("text repair support comes from the live service and request outcomes from the selected records", () => {
  for (const translate of [t, s => s]) {
    const records = createDiagnosticRecords({ t: translate, conversation: true, load: async () => null });
    const state = { serviceId: "fixture", state: "running", replayCompatibility: true, records: [
      { turnId: "selected", result: { response_text_repaired: true } },
      { turnId: "selected", result: { response_text_repaired: false } },
      { turnId: "old", result: {} },
    ] };
    const has = value => walk(records.element).some(item => item.textContent === translate(value));
    records.set(state);
    assert.ok(has("Text message repair support is unconfirmed for this proxy."));
    assert.ok(has("Missing message events restored"));
    assert.ok(!has("Forwarded without repair"));
    records.setReceivingTurn("selected");
    assert.ok(has("Forwarded without repair"));
    records.set({ ...state, responseTextRepairSupported: true });
    assert.ok(has("This proxy supports text message repair."));
    records.setReceivingTurn("old");
    assert.ok(!has("Text stream"));
    records.set({ ...state, responseTextRepairSupported: false });
    assert.ok(has("Text message repair is unsupported by this proxy."));
    records.set({ ...state, state: "unavailable", responseTextRepairSupported: true });
    assert.ok(!has("This proxy supports text message repair."));
    records.set({ ...state, replayCompatibility: false, responseTextRepairSupported: true });
    assert.ok(!has("This proxy supports text message repair."));
  }
});

test("forwarded provider statuses are never described as proxy failures", () => {
  for (const status of [500, 502, 503, 504, 529]) {
    const text = explain({ http_status: status });
    assert.match(text, /provider returned a server error .*high demand.*forwarded it unchanged/);
    assert.doesNotMatch(text, /could not reach|not sent/);
  }
  assert.match(explain({ http_status: 429 }), /rate limiting or high load\. The local proxy forwarded it unchanged/);
  for (const status of [400, 401, 403, 404]) assert.match(explain({ http_status: status }), /provider rejected the request/);
  assert.equal(explain({ http_status: 200, upstream_error: true }), "The provider reported an error inside its response.");
  assert.equal(explain({ http_status: 200 }), null);
  assert.equal(explain({ http_status: "503" }), null);
  assert.equal(explain(), null);
});

test("only relay_status marks the proxy's own 502/504, and the phase says whether the request left", () => {
  for (const relay_status of [502, 504]) {
    for (const transport_phase of ["connect", "tls"])
      assert.equal(explain({ relay_status, transport_phase, transport_reason: "reset" }), "The request was not sent to the provider. Check the network or proxy node first.");
    assert.equal(explain({ relay_status, transport_phase: "awaiting_response" }), "The request may have reached the provider, but no response came back.");
    // relay_status wins over a provider status and never falls back to forwarded wording.
    assert.doesNotMatch(explain({ relay_status, transport_phase: "tls", http_status: 503 }) ?? "", /forwarded/);
    assert.equal(explain({ relay_status, transport_phase: "later", http_status: 503 }), null);
  }
  // A buffered compatibility 400 that then stalls: the proxy answers 504 in phase "response".
  assert.match(explain({ relay_status: 504, transport_error: "upstream_timeout", transport_phase: "response", http_status: 400 }), /started responding, then sent nothing/);
  for (const relay_status of ["502", 503, 0, true]) assert.equal(explain({ relay_status, transport_phase: "tls" }), null);
});

test("records without relay_status are not reinterpreted from other fields", () => {
  assert.equal(explain({ transport_error: "upstream_connection_failed" }), neutral);
  assert.equal(explain({ transport_error: "upstream_connection_failed", transport_phase: "tls", transport_reason: "reset" }), neutral);
  assert.equal(explain({ transport_error: "upstream_timeout" }), "The provider did not respond in time, so the local proxy ended the request.");
  assert.match(explain({ transport_error: "upstream_timeout", transport_phase: "response", http_status: 200 }), /started responding, then sent nothing/);
  assert.equal(explain({ transport_error: "upstream_connection_failed", http_status: 200 }), "The connection to the provider failed after it started responding.");
  assert.equal(explain({ transport_error: "upstream_interrupted" }), "The connection to the provider broke.");
  assert.match(explain({ transport_error: "upstream_interrupted", http_status: 200 }), /may be incomplete/);
  assert.match(explain({ transport_error: "client_disconnected", http_status: 200 }), /client disconnected or cancelled/);
  assert.match(explain({ transport_error: "window_closed" }), /stopped, or its window closed/);
  for (const transport_error of ["future_reason", "toString", "__proto__", "constructor"]) assert.equal(explain({ transport_error, http_status: 503 }), null);
  for (const transport_error of ["upstream_connection_failed", "upstream_timeout"])
    for (const transport_phase of [undefined, "connect", "tls", "awaiting_response"])
      assert.doesNotMatch(explain({ transport_error, transport_phase }), /forwarded it unchanged|not an error from the provider|itself/);
});

test("every transport note and outcome label has Chinese text", () => {
  const notes = new Set();
  for (const relay_status of [undefined, 502, 504])
    for (const transport_error of [undefined, "upstream_connection_failed", "upstream_timeout", "upstream_interrupted", "client_disconnected", "window_closed"])
      for (const http_status of [undefined, 200, 401, 429, 503])
        for (const transport_phase of [undefined, "connect", "tls", "awaiting_response", "response", "later"])
          for (const upstream_error of [false, true]) notes.add(explain({ relay_status, transport_error, http_status, transport_phase, upstream_error }));
  notes.delete(null);
  assert.equal(notes.size, 14);
  for (const text of [...notes, "Unclassified", "Local proxy {status}"]) assert.ok(zh[text], text);
  assert.match(zh[explain({ http_status: 503 })], /本地代理只是原样转发/);
  assert.doesNotMatch(zh[explain({ http_status: 503 })], /本地代理(?:故障|出错)/);
});

test("record cards show the outcome and its explanation as plain text", () => {
  const hostile = `<img src=x onerror="alert(1)">`;
  const results = [
    { relay_status: 502, transport_error: "upstream_connection_failed", transport_reason: "reset", transport_phase: "tls" },
    { http_status: 503, response_state: "completed", upstream_error: true },
    { http_status: 200, response_state: "completed" },
    { http_status: 200, transport_error: "future_reason" },
  ];
  const { nodes, cards } = render(results, hostile);
  assert.equal(cards.length, 4);
  assert.equal(outcome(cards[0]), "本地代理 502 · 上游连接失败 · TLS 握手时 · 连接被断开");
  assert.equal(note(cards[0]), "请求还没发到上游，可先检查网络或节点。");
  assert.equal(outcome(cards[1]), "HTTP 503 · completed");
  assert.match(note(cards[1]), /上游返回服务端错误/);
  assert.equal(outcome(cards[2]), "HTTP 200 · completed");
  assert.equal(note(cards[2]), undefined);
  assert.equal(outcome(cards[3]), `HTTP 200 · ${zh.Unclassified}`);
  assert.equal(note(cards[3]), undefined);
  const names = nodes.filter(item => item.textContent === hostile);
  assert.equal(names.length, 4);
  assert.ok(names.every(item => item.tag === "span" && item.children.length === 0));
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test("relay cards use the proxy's own Chinese wording and show unknown values as unclassified", () => {
  // Same words as REASON_TEXT / PHASE_TEXT in the proxy's 502/504 message, so the card matches what Codex shows.
  const reasonText = { refused: "连接被拒绝", dns_failed: "域名解析失败", unreachable: "网络不可达", timeout: "超时",
    reset: "连接被断开", tls_failed: "证书或加密协商失败", unknown: "未分类" };
  const phaseText = { connect: "建立连接时", tls: "TLS 握手时", awaiting_response: "等待响应时", response: "接收响应时" };
  const failed = "本地代理 502 · 上游连接失败";
  const reasonCards = render(Object.keys(reasonText).map(transport_reason => ({ relay_status: 502, transport_error: "upstream_connection_failed", transport_reason, transport_phase: "tls" }))).cards;
  Object.values(reasonText).forEach((text, index) => assert.equal(outcome(reasonCards[index]), `${failed} · TLS 握手时 · ${text}`));
  const phaseCards = render(Object.keys(phaseText).map(transport_phase => ({ relay_status: 502, transport_error: "upstream_connection_failed", transport_reason: "reset", transport_phase }))).cards;
  Object.values(phaseText).forEach((text, index) => assert.equal(outcome(phaseCards[index]), `${failed} · ${text} · 连接被断开`));
  const { cards } = render([
    { relay_status: 504, transport_error: "upstream_timeout", transport_reason: "timeout", transport_phase: "awaiting_response" },
    { relay_status: 504, transport_error: "upstream_timeout", transport_reason: "timeout", transport_phase: "response", http_status: 400 },
    { transport_error: "upstream_timeout", transport_reason: "timeout", transport_phase: "response", http_status: 200 },
    { relay_status: 502, transport_error: "upstream_connection_failed", transport_reason: "<b>new</b>", transport_phase: "later" },
    { relay_status: 502, transport_error: "upstream_connection_failed", transport_reason: "constructor", transport_phase: "__proto__" },
    { transport_error: "upstream_interrupted", transport_reason: "reset", transport_phase: "response", http_status: 200 },
    { relay_status: 503, transport_error: "upstream_connection_failed" },
  ]);
  assert.equal(outcome(cards[0]), "本地代理 504 · 上游超时 · 等待响应时");
  assert.equal(note(cards[0]), "请求可能已经到了上游，但没有收到响应。");
  assert.equal(outcome(cards[1]), "本地代理 504 · HTTP 400 · 上游超时 · 接收响应时");
  assert.equal(note(cards[1]), zh["The provider started responding, then sent nothing for too long, so the local proxy ended the request."]);
  assert.equal(outcome(cards[2]), "HTTP 200 · 上游超时 · 接收响应时");
  assert.equal(outcome(cards[3]), `${failed} · 未分类`);
  assert.equal(note(cards[3]), undefined);
  assert.equal(outcome(cards[4]), `${failed} · 未分类`);
  assert.equal(outcome(cards[5]), "HTTP 200 · 上游中断 · 接收响应时 · 连接被断开");
  assert.equal(outcome(cards[6]), "上游连接失败");
  assert.equal(note(cards[6]), zh[neutral]);
  for (const card of [...reasonCards, ...phaseCards, ...cards]) assert.doesNotMatch(outcome(card), /HTTP 50[24]|<b>|function|undefined|null/);
});

test("the service summary leaves out the local storage path", () => {
  // Synthetic path. The service read has carried storagePath since the baseline; the relay contract §0 keeps it off the page.
  const storagePath = "C:\\Users\\sample-user\\.agent-bridge\\.runtime\\channel-diagnostics\\desktop\\sample.jsonl";
  const records = createDiagnosticRecords({ t, load: async () => null });
  records.set({ state: "running", enabled: true, droppedRecords: 2, storagePath, records: [] });
  const text = walk(records.element).map(item => item.textContent).join("\n");
  assert.match(text, new RegExp(zh["Recording enabled"]));
  assert.match(text, /已淘汰旧记录：2 条/);
  assert.equal(text.includes(storagePath), false);
  assert.doesNotMatch(text, /sample-user|\.jsonl|\.runtime/);
});

test("Desktop details load only on demand, scope reads to the conversation and open the same settings", async () => {
  const { createDesktopConversationDiagnostics } = load();
  const reads = [], settings = [], threadId = "saved-conversation";
  const panel = createDesktopConversationDiagnostics({ t, openSettings: input => settings.push(input),
    loadCatalog: async query => {
      reads.push(["catalog", query]);
      return { services: [{ serviceId: "service-one", channel: { id: "channel-one", name: "Saved channel" }, enabledThreads: [threadId] }] };
    },
    loadRecords: async (serviceId, selected) => {
      reads.push([serviceId, selected]);
      return { state: "running", enabled: true, records: [{ at: "test-time", sessionId: threadId, channel: { name: "Saved channel" }, result: { http_status: 429 } }] };
    } });
  panel.setTarget({ threadId, project: "sample" });
  assert.deepEqual(reads, [], "opening the overview must not read diagnosis or history");
  panel.activate(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [["catalog", threadId], ["service-one", threadId]]);
  panel.activate(); assert.equal(reads.length, 2, "list refresh and tab repaint do not poll diagnostics");
  const nodes = walk(panel.element), cards = nodes.filter(item => item.tag === "article");
  assert.equal(cards.length, 1);
  assert.ok(!nodes.some(item => item.className === "diagnostic-path"), "single conversation view does not repeat its ID on every card");
  assert.equal(nodes.find(item => item.attributes["aria-label"] === t("Filter by conversation")).hidden, true);
  nodes.find(item => item.textContent === t("Diagnostic settings")).onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(settings)), [{ threadId, project: "sample", channelId: "channel-one" }]);
});

test("receiving turn selection keeps all its requests, switches history and leaves old records in the chat view", async () => {
  const { createDesktopConversationDiagnostics } = load();
  let releasePrevious;
  const older = new Promise(resolve => { releasePrevious = resolve; });
  const results = [{ source: "direct", turn: { id: "new", status: "completed", previousDirectTurnId: "old" } }, older,
    { source: "direct", turn: { id: "absent", status: "completed" } }];
  const panel = createDesktopConversationDiagnostics({ t, openSettings() {},
    loadCatalog: async () => ({ services: [{ serviceId: "src", channel: { id: "channel", name: "Fixture" }, enabledThreads: ["chat"] }] }),
    loadRecords: async () => ({ serviceId: "src", threadId: "chat", state: "running",
      records: ["old", "new", undefined, "new"].map((turnId, n) => ({ at: "request-" + n, sessionId: "chat", turnId })) }),
    loadDelivery: async () => results.shift() });
  panel.setTarget({ threadId: "chat", project: "fixture", agentId: "agent" });
  panel.activate(); await new Promise(resolve => setImmediate(resolve));
  const find = value => walk(panel.element).find(item => item.textContent === value);
  const cards = () => walk(panel.element).filter(item => item.tag === "article").map(card => walk(card).find(item => item.tag === "strong").textContent);
  const direct = find(t("Check last incoming chat message"));
  await direct.onclick();
  assert.deepEqual(cards(), ["request-3", "request-1"]);
  const previous = find(t("Previous turn with a chat message")).onclick();
  assert.deepEqual(cards(), ["request-3", "request-1"], "reading the previous receipt cannot broaden the export");
  releasePrevious({ source: "direct", turn: { id: "old", status: "completed" } });
  await previous;
  assert.deepEqual(cards(), ["request-0"]);
  await direct.onclick();
  assert.deepEqual(cards(), []);
  assert.ok(find(t("No request in the available records matches this turn ID.")));
  assert.equal(find(t("Export visible metadata")).disabled, true);
  const filter = walk(panel.element).find(item => item.attributes["aria-label"] === t("Filter requests by turn"));
  filter.value = ""; filter.onchange();
  assert.deepEqual(cards(), ["request-3", "request-2", "request-1", "request-0"]);
  assert.equal(find(t("Export visible metadata")).disabled, false);
});

test("a late diagnostic catalog cannot replace the next window or pick an unrelated channel", async () => {
  const { createDesktopConversationDiagnostics } = load();
  let release;
  const reads = [], first = new Promise(resolve => { release = resolve; });
  const panel = createDesktopConversationDiagnostics({ t, openSettings() {},
    loadCatalog: async id => id === "first" ? first : { services: [
      { serviceId: "unrelated", channel: { id: "elsewhere", name: "Other channel" }, enabledThreads: ["other"] },
    ] }, loadRecords: async (...args) => { reads.push(args); return { state: "running", records: [] }; } });
  panel.setTarget({ threadId: "first", project: "sample" }); panel.activate();
  panel.setTarget({ threadId: "second", project: "sample" }); panel.activate();
  await new Promise(resolve => setImmediate(resolve));
  release({ services: [{ serviceId: "old", channel: { id: "old", name: "Old channel" }, enabledThreads: ["first"] }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [], "no inferred channel reads for an unrelated or superseded target");
  const selector = walk(panel.element).find(item => item.attributes["aria-label"] === t("Record source"));
  assert.deepEqual(selector.options.map(item => item.value), ["", "unrelated"]);
  assert.equal(selector.value, "");
  panel.reset();
});

test("the last-notification check is manual and never displays another binding's late receipt", async () => {
  const { createDesktopConversationDiagnostics } = load();
  const calls = [];
  let finish;
  const first = new Promise(resolve => { finish = resolve; });
  const results = [first, { state: "sent", previousReceiptId: "older", turn: { status: "completed",
    activity: "none_recorded", receivedAt: "2026-01-02T03:04:05Z", completedAt: "2026-01-02T03:04:16Z" } },
    { state: "sent", turn: { status: "completed", activity: "action" } }, { state: "sent", turn: null }];
  const panel = createDesktopConversationDiagnostics({ t, openSettings() {},
    loadCatalog: async () => ({ services: [] }), loadRecords: async () => ({}),
    loadDelivery: async target => { calls.push(target); return results.shift(); } });
  const one = { project: "one", agentId: "first", threadId: "shared-chat" };
  const two = { project: "two", agentId: "second", threadId: "shared-chat" };
  const check = walk(panel.element).find(item => item.textContent === "核对最近一次 CLI Link 通知");
  const note = walk(panel.element).find(item => item.attributes.role === "status");
  panel.setTarget(one, [one, two]); panel.activate();
  assert.equal(calls.length, 0); assert.equal(note.hidden, true);
  const pending = check.onclick();
  assert.equal(check.disabled, true); assert.equal(note.textContent, "正在读取通知回执…");
  const scope = walk(panel.element).find(item => item.attributes["aria-label"] === "通知所属协作空间");
  assert.equal(scope.hidden, false); assert.equal(scope.options.length, 2);
  scope.value = "two:second"; scope.onchange();
  panel.setTarget(one, [one, two]); panel.activate();
  await check.onclick();
  const visible = note.textContent;
  assert.match(visible, /收件时间 .+。 回合于 .+ 结束。 收到通知后，该回合未记录助手回复或工具动作。/);
  finish({ state: "sent", turn: { status: "completed", activity: "reply" } }); await pending;
  assert.equal(note.textContent, visible);
  panel.activate(); assert.equal(calls.length, 2);
  const previous = walk(panel.element).find(item => item.textContent === "上一条通知");
  assert.equal(previous.hidden, false); await previous.onclick();
  assert.match(note.textContent, /有工具动作/); assert.equal(previous.hidden, true);
  await check.onclick(); assert.equal(note.textContent, "Desktop 已接受通知，收件回合尚未确认。");
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [one, two, { ...two, receiptId: "older" }, two]);
  const direct = walk(panel.element).find(item => item.textContent === "核对最近一次聊天直发");
  results.push({ source: "direct", state: "received", turn: { status: "completed", activity: "none_recorded",
    clientError: "output_text_delta_without_active_item" } }, { source: "direct", state: "unconfirmed", turn: null });
  await direct.onclick();
  assert.match(note.textContent, /Codex 收到文字片段时找不到对应消息/);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { ...two, source: "direct" });
  await direct.onclick(); assert.equal(note.textContent, "尚未确认最近的聊天直发。");
  for (const [activity, phrase] of [["reply", "收件后有助手消息"], ["action", "收件后有工具动作"]]) {
    results.push({ source: "direct", state: "received", turn: { status: "completed", activity, finalReplyRecorded: false, previousDirectTurnId: "older-turn",
      clientError: "output_text_delta_without_active_item" } });
    await direct.onclick();
    assert.ok(note.textContent.includes(phrase + "，回合结束时未记录最终回复。"));
    assert.match(note.textContent, /Codex 收到文字片段时找不到对应消息/);
  }
  assert.equal(previous.textContent, "上一个收到直发的回合"); assert.equal(previous.hidden, false);
  results.push({ source: "direct", state: "received", turn: { status: "completed", activity: "action" } });
  await previous.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { ...two, source: "direct", turnId: "older-turn" });
  assert.equal(previous.hidden, true);
  results.push({ source: "direct", state: "received", turn: { id: "shared", itemId: "item-b", previousDirectItemId: "item-a",
    previousDirectTurnId: "older-turn", status: "inProgress", arrival: "after_tool_activity", activity: "reply" } },
    { source: "direct", state: "received", turn: { id: "shared", itemId: "item-a", status: "inProgress", arrival: "first_recorded_item",
      nextInputAt: "2026-01-02T01:03:04Z", activity: "none_recorded" } });
  await direct.onclick();
  assert.equal(previous.textContent, "上一条聊天直发"); assert.equal(previous.hidden, false);
  assert.match(note.textContent, /收件前，本回合已有工具活动/); assert.match(note.textContent, /接收聊天中已记录助手消息/);
  await previous.onclick();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { ...two, source: "direct", turnId: "shared", itemId: "item-a" });
  assert.match(note.textContent, /这是该回合的第一条记录/); assert.match(note.textContent, /活动统计截至下一条输入/);
  assert.equal(previous.hidden, true);
  panel.reset(); assert.equal(note.hidden, true); assert.equal(check.hidden, true);
});

for (const [agentType, protocol, label, variable] of [
  ["claude", "messages", "Claude Code", "ANTHROPIC_BASE_URL"],
  ["antigravity", "gemini", "Antigravity（第三方）", "GOOGLE_GEMINI_BASE_URL"],
  ["antigravity", "chat-completions", "Antigravity（第三方）", "GOOGLE_GEMINI_BASE_URL"],
]) test(`${protocol} panel switches client controls, saves redaction and keeps the connection private`, async () => {
  const changes = [], actions = [], clipboard = [];
  const cards = [{ id: "demo", serviceId: "service", name: "Sample", agentType, protocol },
    { id: "codex", serviceId: "desktop", name: "Sample", agentType: "codex", protocol: "responses" },
    ...["ccs-routing", "magpie", "google-account"].map(source => ({ id: source, source })),
    { id: "agy:google-account" }, { id: "cli-link-diagnostics-copy" }, { id: "official", category: "official" }];
  const initial = { state: "off", revision: 0, records: [], enabledThreads: [] };
  const { document, createDesktopDiagnosticsPanel } = load({
    readDesktopDiagnostics: async () => ({ channels: cards, services: [], windows: [{ title: "Desktop chat", sessionId: "chat" }],
      channelsAvailable: true, historyAvailable: true }),
    readDesktopDiagnosticRecords: async id => id === "desktop" ? { ...initial, replayCompatibility: false } : initial,
    readChannelRoutes: async () => ({ channels: [{ id: "codex", kind: "source", relay: { replayCompatibility: false } }] }),
    setChannelRoute: async () => assert.fail("unexpected route write"),
    setDesktopDiagnostics: async (input, project) => {
      changes.push({ input, project });
      if (!input.outboundRedaction) throw Object.assign(new Error(), { code: "diagnostics_route_in_use" });
      return { ...initial, revision: 1, state: "running", outboundRedaction: true };
    },
    desktopDiagnosticAction: async (id, { action }) => {
      actions.push([id, action]); return { name: "Copy", baseUrl: "demo-local-address" };
    },
    navigator: { clipboard: { writeText: async text => clipboard.push(text) } },
  });
  createDesktopDiagnosticsPanel({ t, project: () => "demo-space", isReadOnly: () => false }).open();
  await new Promise(resolve => setImmediate(resolve));
  const nodes = () => walk(document.body);
  const selector = nodes().find(item => item.attributes["aria-label"] === t("Channel"));
  const action = key => nodes().find(item => item.dataset.action === key);
  const toggle = nodes().find(item => item.className === "diagnostic-toggle").children[0];
  const desktopOnly = () => [action("enable"), action("disable"), nodes().find(item => item.type === "search"),
    ...["diagnostic-windows", "channel-route", "diagnostic-records"].map(name => nodes().find(item => item.className?.split(" ").includes(name)))];
  assert.deepEqual(Array.from(selector.options, row => row.textContent), ["Codex · Sample", `${label} · Sample`]);
  assert.equal(selector.value, "codex");
  assert.ok(desktopOnly().every(item => !item.hidden));
  selector.value = "demo"; await selector.onchange();
  assert.ok(desktopOnly().every(item => item.hidden));
  assert.equal(toggle.disabled, false);
  assert.equal(action("copy").disabled, true);
  toggle.checked = true; await toggle.onchange();
  assert.equal(changes[0].project, "demo-space");
  const { input } = changes[0];
  assert.equal(input.channelId, "demo"); assert.equal(input.expectedRevision, 0);
  assert.equal(input.outboundRedaction, true); assert.equal(input.threadIds.length, 0);
  assert.equal(Object.hasOwn(input, "replayCompatibility"), false);
  assert.equal(toggle.checked, true);
  for (const key of ["start", "stop", "copy", "connection"]) assert.equal(action(key).disabled, false);
  assert.ok(nodes().some(item => !item.hidden && item.textContent === t("Local proxy running")));
  await action("copy").onclick(); action("connection").onclick();
  const box = nodes().find(item => item.className === "diagnostic-connection");
  assert.equal(box.hidden, false);
  assert.equal(box.querySelector("pre").textContent, `${variable} = "<${t("Manual connection address")}>"`);
  assert.deepEqual(actions, [["service", "copy"]]);
  const consent = box.querySelector("input"); consent.checked = true; consent.onchange();
  await box.querySelector("button").onclick();
  assert.deepEqual(clipboard, ["demo-local-address"]);
  assert.equal(nodes().some(item => item.textContent.includes("demo-local-address")), false);
  toggle.checked = false; await toggle.onchange();
  assert.equal(changes[1].input.outboundRedaction, false); assert.equal(changes[1].input.expectedRevision, 1);
  assert.equal(toggle.checked, true);
  assert.ok(nodes().some(item => item.textContent.includes("关闭脱敏")));
  selector.value = "codex"; await selector.onchange();
  assert.ok(desktopOnly().every(item => !item.hidden));
  assert.equal(box.hidden, true); assert.equal(toggle.checked, false);
  assert.match(box.querySelector("pre").textContent, /supports_websockets = false/);
});


async function replayPanel({ readOnly = false, saved = false, viaCopy = false } = {}) {
  const calls = [];
  let state = { revision: saved ? 1 : 0, state: saved ? "running" : "off", replayCompatibility: false, records: [], enabledThreads: [] };
  const channel = { id: "original", name: "Original", serviceId: "service", agentType: "codex", protocol: "responses", replayCompatibilityDefault: !saved };
  const { document, createDesktopDiagnosticsPanel } = load({
    readDesktopDiagnostics: async () => ({ channels: [channel], services: [], windows: [{ title: "Chat", sessionId: "chat" }],
      channelsAvailable: true, historyAvailable: true }),
    readDesktopDiagnosticRecords: async () => state,
    readChannelRoutes: async () => ({ channels: [{ id: channel.id, kind: "source", clients: { desktop: viaCopy ? "not_selected" : "direct" },
      relay: state.revision ? state : null }, ...(viaCopy ? [{ id: "copy", kind: "diagnostic_copy", sourceId: channel.id,
        isCurrent: true, clients: { desktop: "relay" } }] : [])] }),
    setDesktopDiagnostics: async input => {
      calls.push(input);
      state = { ...state, revision: state.revision + 1, state: "running", replayCompatibilityVersion: 1,
        replayCompatibility: input.replayCompatibility ?? state.replayCompatibility, enabledThreads: input.threadIds };
      return state;
    },
    setChannelRoute: async () => assert.fail("no automatic route change"),
    desktopDiagnosticAction: async () => assert.fail("no automatic copy"),
  });
  createDesktopDiagnosticsPanel({ t, project: () => "demo", isReadOnly: () => readOnly }).open();
  await new Promise(resolve => setImmediate(resolve));
  const nodes = () => walk(document.body);
  const action = key => nodes().find(node => node.dataset.action === key);
  const setup = nodes().find(node => node.children.includes(action("compatibility")));
  return { calls, nodes, action, setup, toggle: setup.querySelector("input"), select() {
    const box = nodes().find(node => node.attributes["aria-label"] === "Chat"); box.checked = true; box.onchange();
  } };
}

test("a new Codex channel starts compatibility without recording or switching, and distinguishes the actual Desktop address", async () => {
  for (const viaCopy of [false, true]) {
    const panel = await replayPanel({ viaCopy });
    assert.equal(panel.setup.hidden, false); assert.equal(panel.toggle.checked, true);
    assert.equal(panel.calls.length, 0);
    panel.select();
    await panel.action("compatibility").onclick();
    assert.equal(panel.calls.length, 1);
    const { requestId, ...input } = JSON.parse(JSON.stringify(panel.calls[0]));
    assert.ok(requestId);
    assert.deepEqual(input, { channelId: "original", threadIds: [], enabled: false, replayCompatibility: true, expectedRevision: 0 });
    assert.equal(panel.setup.hidden, true);
    assert.ok(panel.nodes().some(node => node.tag === "option" && node.textContent.endsWith("兼容已开")));
    assert.ok(panel.nodes().some(node => node.textContent.includes(viaCopy ? "Desktop 地址已指向运行中的兼容代理" : "Desktop 仍直连上游")));
    await panel.action("enable").onclick();
    assert.equal(Object.hasOwn(panel.calls[1], "replayCompatibility"), false);
  }
});

test("first recording uses the visible default or opt-out, never overriding existing or read-only settings", async () => {
  for (const checked of [true, false]) {
    const panel = await replayPanel();
    panel.toggle.checked = checked; panel.select(); await panel.action("enable").onclick();
    assert.equal(panel.calls[0].replayCompatibility, checked);
    assert.deepEqual(Array.from(panel.calls[0].threadIds), ["chat"]);
  }
  const saved = await replayPanel({ saved: true });
  assert.equal(saved.setup.hidden, true); saved.select(); await saved.action("enable").onclick();
  assert.equal(Object.hasOwn(saved.calls[0], "replayCompatibility"), false);
  const locked = await replayPanel({ readOnly: true });
  assert.equal(locked.action("compatibility").disabled, true);
  await locked.action("compatibility").onclick(); assert.equal(locked.calls.length, 0);
});
