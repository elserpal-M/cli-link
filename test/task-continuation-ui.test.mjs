import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
function controls() {
  const state = { data: { readOnly: false } };
  const context = vm.createContext({ state });
  vm.runInContext(source.slice(source.indexOf("const continuationMessages ="), source.indexOf("function syncContinuationForm("))
    + source.slice(source.indexOf("function handoffGuidance("), source.indexOf("function paintHandoff("))
    + "\nthis.controls = { continuationBlock, continuationHint, handoffGuidance, confirmedContinuationRejections };", context);
  return { ...context.controls, state };
}

test("a handoff receipt takes precedence over generic process guidance and never offers a second launch", () => {
  const ui = controls();
  for (const observed of ["unknown", "interrupted", "running"]) {
    const task = { revision: 3, status: "in_progress", attempts: 1, maxAttempts: 1, executionObservation: { state: observed } };
    const packet = { task, execution: { observation: { state: observed } },
      autoHandoff: { recordedDelivery: "confirmed", proof: "first_turn_queued", stage: "readback" },
      continuation: { allowed: false, reason: "handoff_review_required" } };
    assert.match(ui.handoffGuidance(packet), /queued/i);
    assert.match(ui.continuationBlock(task, { packet }), /handoff/i);
    assert.ok(ui.confirmedContinuationRejections.has("handoff_review_required"));
    assert.match(ui.continuationBlock({ ...task, revision: 4 }, { packet }), /Task changed/);
  }
});

test("receipt guidance is bilingual and distinguishes delivery from first-turn checks", () => {
  const { handoffGuidance } = controls();
  const zh = vm.runInNewContext(source.slice(source.indexOf("const translations = {"), source.indexOf("const locale =")) + "\nt;", {
    language: "zh", recoveryTranslations: {}, appTranslations: {}, geminiWebTranslations: {}, incidentTranslations: {},
    workDeletionTranslations: {}, conversationTranslations: {}, diagnosticTranslations: {}, nativeApprovalTranslations: {},
  });
  for (const [receipt, en, translated] of [
    [{ reason: "multiple_requests" }, /conflict/, /接力记录有冲突/],
    [{ reason: "external_handoff", recordedDelivery: "unknown" }, /external handoff/, /外部工具的接力进度/],
    [{ recordedDelivery: "unknown" }, /Do not resend/, /请勿重发/],
    [{ recordedDelivery: "not_sent", stage: "submit" }, /New session opened/, /新会话已打开/],
    [{ recordedDelivery: "not_sent", stage: "stop_source" }, /cancelled/, /接力已取消/],
    [{ proof: "first_turn_queued" }, /queued/, /已排队/],
    [{ reason: "checkpoint_changed" }, /checkpoint changed/, /检查点已更新/],
    [{ reason: "task_changed" }, /task changed/, /任务已更新/],
    [{ firstTurnAtReadback: "interrupted" }, /interrupted/, /已中断/],
    [{ firstTurnAtReadback: "failed" }, /failed/, /执行失败/],
    [{ settingsAtReadback: "mismatch", firstTurnAtReadback: "completed" }, /settings differ/, /设置与原会话不一致/],
    [{ settingsAtReadback: "matched", firstTurnAtReadback: "completed" }, /Check the task result/, /请核对任务结果/],
    [{ settingsAtReadback: "matched", firstTurnAtReadback: "inProgress" }, /started/, /首轮已开始/],
    [{}, /Check first turn settings/, /设置待核实/],
  ]) {
    const packet = { task: { status: "in_progress" }, autoHandoff: { recordedDelivery: "confirmed", ...receipt } };
    const text = handoffGuidance(packet);
    assert.match(text, en);
    assert.match(zh(text), translated);
    packet.task.status = "completed";
    assert.match(handoffGuidance(packet), /already has a result/);
  }
});

test("the handoff section shows one review message, real truncation only and no stale success", () => {
  const item = { id: "one", revision: 2, status: "in_progress" };
  const packet = { task: { ...item }, continuation: { allowed: false, reason: "handoff_review_required" },
    requiresFullTaskBeforeAction: true, truncatedPaths: [],
    autoHandoff: { recordedDelivery: "confirmed", proof: "first_turn_queued" } };
  const entry = { packet, text: "{}" };
  const state = { data: { readOnly: false }, handoffs: new Map([[item.id, entry]]), continuations: new Map() };
  const element = (tag, cls, text) => ({ tag, cls, text, children: [], append(...nodes) { this.children.push(...nodes); },
    replaceChildren() { this.children = []; }, contains: () => false, addEventListener() {}, setAttribute() {} });
  const context = vm.createContext({ state, element, document: { activeElement: null }, t: key => key,
    taskRef: task => task.id, date: () => "fixture", section() {} });
  const render = vm.runInContext(source.slice(source.indexOf("const continuationMessages ="), source.indexOf("function paintSelectedHandoff("))
    + "\npaintHandoff;", context);
  const body = element("div");
  function text() {
    render(body, item);
    return body.children.map(row => row.text || row.cls).join("|");
  }
  for (const readOnly of [false, true]) {
    state.data.readOnly = readOnly;
    const shown = text();
    assert.equal(shown.match(/Handoff queued/g)?.length, 1);
    assert.doesNotMatch(shown, /shortened|continuation-panel|ownership|Continue task|Reading or copying/);
  }
  packet.truncatedPaths.push("task.goal");
  assert.match(text(), /shortened/);
  packet.task.revision = 1;
  assert.match(text(), /Task changed/);
  assert.doesNotMatch(text(), /Handoff queued/);
  packet.task.revision = 2;
  entry.error = true;
  assert.doesNotMatch(text(), /Handoff queued/);
  entry.error = false; entry.loading = true;
  assert.doesNotMatch(text(), /Handoff queued/);
  entry.loading = false;
  state.continuations.set(item.id, { uncertain: true, agentLabel: "existing request" });
  assert.match(text(), /continuation-panel/);
  delete packet.autoHandoff;
  assert.match(text(), /Reading or copying/);
});

test("the panel allows a fresh same-window continuation without allowing live-task takeover", () => {
  const ui = controls();
  const item = { revision: 3, status: "blocked", executionObservation: { state: "running" } };
  const entry = { packet: { task: { revision: 3 }, continuation: { allowed: true, resumeCurrentAttempt: true } } };
  assert.equal(ui.continuationBlock(item, entry), null);
  assert.match(ui.continuationHint({ runtime: "external" }, entry.packet.continuation), /current CLI window/);
  delete entry.packet.continuation.resumeCurrentAttempt;
  assert.match(ui.continuationBlock(item, entry), /still running/);
  entry.packet.continuation.resumeCurrentAttempt = true;
  entry.packet.continuation.allowed = false;
  entry.packet.continuation.reason = "native_executor_busy";
  assert.match(ui.continuationBlock(item, entry), /another task/);
  assert.equal(ui.confirmedContinuationRejections.has("native_executor_busy"), true);
});

test("same-window continuation still requires current context, known ownership and a writable panel", () => {
  const ui = controls();
  const item = { revision: 3, status: "blocked", executionObservation: { state: "unknown" } };
  const entry = { packet: { task: { revision: 3 }, continuation: { allowed: true, resumeCurrentAttempt: true } } };
  assert.match(ui.continuationBlock(item, entry), /ownership needs confirmation/);
  item.executionObservation.state = "running";
  entry.packet.task.revision = 2;
  assert.match(ui.continuationBlock(item, entry), /Task changed/);
  entry.packet.task.revision = 3;
  entry.loading = true;
  assert.match(ui.continuationBlock(item, entry), /fresh handoff/);
  entry.loading = false;
  ui.state.data.readOnly = true;
  assert.match(ui.continuationBlock(item, entry), /read only/);
});
