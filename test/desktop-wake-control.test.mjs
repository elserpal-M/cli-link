import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { appTranslations, geminiWebTranslations, incidentTranslations } from "./support/app-translations.mjs";

const appSource = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
const guardSource = await readFile(new URL("../web/recovery-guard.js", import.meta.url), "utf8");
const between = (start, end) => {
  const from = appSource.indexOf(start), to = appSource.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return appSource.slice(from, to);
};

// Run the real Desktop row switches with the save boundaries recorded. These
// checks cover wording, capability fallback and which save each switch makes,
// not browser layout.
function load() {
  const state = { data: { readOnly: false, desktopWake: [] }, desktopWakeSaves: new Map(), desktopArchive: new Map() }, runs = [];
  const context = vm.createContext({ state, language: "zh", appTranslations, geminiWebTranslations, incidentTranslations,
    workDeletionTranslations: {}, conversationTranslations: {}, diagnosticTranslations: {}, nativeApprovalTranslations: {},
    desktopBinding: agent => ({ project: "fixture", key: agent.agentId, binding: agent.binding, save: agent.save }),
    desktopArchiveAttempt: key => state.desktopArchive.get(key),
    saveDesktopSwitch: (agent, row, action, input) => runs.push([action, JSON.parse(JSON.stringify(input))]),
    copyDesktopSetup: () => runs.push(["setup"]) });
  vm.runInContext(guardSource.replace(/^import .*$/gm, "").replace(/^export /gm, ""), context);
  vm.runInContext([between("const translations = {", "const locale ="), "const recoveryStates = stateLabels;",
    between("function desktopOperations(", "function reconcileDesktopArchiveAttempts("),
    between("// The switches in a Desktop row's menu.", "// A Desktop chat is listed once")].join("\n")
    + "\nglobalThis.api = { switches: desktopSwitches };", context);
  return { switches: context.api.switches, state, runs };
}
const app = load();
// One Desktop row's menu switches, read as a user sees them.
// Copied out of the page's realm so the entries compare as plain values.
const menu = (binding, save) => {
  if (save) app.state.desktopWakeSaves.set("desktop-fixture", save);
  else app.state.desktopWakeSaves.delete("desktop-fixture");
  return [...app.switches({ agentId: "desktop-fixture", save, binding: binding === null ? null : { threadId: "thread-1",
  threadTitle: "Fixture", revision: 1, enabled: true, state: "ready", recovery: { enabled: false, state: "disabled" }, ...binding } }, {})]
  .filter(Boolean).map(entry => ({ label: entry.label, checked: entry.checked, disabled: entry.disabled, title: entry.title, note: entry.note, run: entry.run }));
};
const notes = entries => entries.map(entry => entry.note);
const count = (text, value) => text.split(value).length - 1;
const hint = "收到发给这个 Desktop 任务的消息或任务结果时，让它自动运行一轮来处理。广播不会唤醒它。";

test("Desktop notifications keep results-only wording until the service reports message wakeup", () => {
  for (const capabilities of [undefined, {}, { messageWake: false }, { messageWake: "true" }]) {
    const [guard, wake] = menu({ capabilities });
    assert.deepEqual([guard.label, guard.checked, guard.note], ["会话守护", false, ""]);
    assert.deepEqual([wake.label, wake.checked, wake.title, wake.note], ["有结果时唤醒", true, "", ""]);
  }
  for (const [state, note] of [["sent", ""], ["waiting_for_desktop", ""], ["waiting_for_user", "等你处理"], ["uncertain", "通知送达情况待核对"]])
    assert.equal(menu({ state }).at(-1).note, note, state);
  assert.deepEqual([menu({ enabled: false, state: "paused" }).at(-1).checked, menu({ enabled: false, state: "paused" }).at(-1).note], [false, ""]);
});

test("message wakeup capability switches the label and hint; only states that need you leave a note", () => {
  const capabilities = { messageWake: true };
  const wake = menu({ capabilities }).at(-1);
  assert.deepEqual([wake.label, wake.title], ["有消息或结果时通知", hint]);
  const states = { ready: "", waiting_for_desktop: "", sent: "", paused: "", waiting_for_user: "等你处理",
    uncertain: "通知送达情况待核对", unavailable: "请在 Desktop 重新连接", future_state: "请在 Desktop 重新连接" };
  for (const [value, text] of Object.entries(states)) assert.equal(menu({ capabilities, state: value, enabled: value !== "paused" }).at(-1).note, text, value);
  // A save in flight holds both switches; only the one saving says so, and it shows the requested state.
  const saving = menu({ capabilities }, { action: "wake", pending: true, enabled: false });
  assert.deepEqual(saving.map(entry => [entry.checked, entry.disabled, entry.title]), [[false, true, ""], [false, true, "正在保存唤醒设置…"]]);
  const guarding = menu({ capabilities }, { action: "recovery", pending: true, enabled: true });
  assert.deepEqual(guarding.map(entry => [entry.checked, entry.disabled, entry.title]), [[true, true, "正在保存守护设置…"], [true, true, ""]]);
  app.state.data.readOnly = true;
  try {
    assert.deepEqual(menu({ capabilities }).map(entry => [entry.disabled, entry.title]), [[true, ""], [true, ""]]);
    assert.deepEqual(menu(null).map(entry => [entry.label, entry.disabled]), [["连接唤醒", true]]);
  } finally { app.state.data.readOnly = false; }
});

test("each switch saves its own setting, and a stopped guard offers one reconnect", () => {
  app.runs.length = 0;
  const [guard, wake] = menu({ capabilities: { messageWake: true } });
  guard.run();
  wake.run();
  assert.deepEqual(app.runs, [["recovery", { enabled: true }], ["wake", { enabled: false }]]);
  // Only a guard that is on and stopped offers Reconnect and continue.
  for (const [value, note] of [["paused", "守护已暂停"], ["unavailable", "暂时无法读取状态"], ["waiting_for_user", "等待你操作，守护开关仍保留"]]) {
    const entries = menu({ recovery: { enabled: true, state: value } });
    assert.deepEqual(entries.map(entry => entry.label), ["会话守护", "重连并继续", "有结果时唤醒"], value);
    assert.deepEqual([entries[0].checked, entries[0].note], [true, note], value);
    assert.match(entries[1].title, /^重新连接原 Desktop 对话/);
    app.runs.length = 0;
    entries[1].run();
    assert.deepEqual(app.runs, [["recovery", { enabled: true, continueNow: true }]]);
  }
  for (const value of ["watching", "waiting_for_retry", "running", "waiting_for_turn"]) {
    const entries = menu({ recovery: { enabled: true, state: value } });
    assert.deepEqual([entries.length, entries[0].note], [2, ""], value);
  }
  // A stop reason says what happened, even after the guard turned itself off.
  const quota = menu({ recovery: { enabled: false, state: "disabled", code: "desktop_quota_exhausted" } });
  assert.deepEqual([quota.length, quota[0].note], [2, "渠道报告额度或付费限制，请确认后再继续。"]);
  // Without a binding, the conversation connects itself from a copied request.
  app.runs.length = 0;
  const [connect, ...rest] = menu(null);
  assert.deepEqual([connect.label, connect.disabled, rest.length], ["连接唤醒", false, 0]);
  connect.run();
  assert.deepEqual(app.runs, [["setup"]]);
});

test("loop pause, archive and delete are explained once in the Desktop menu", () => {
  const capabilities = { messageWake: true };
  const loop = "消息往来过于频繁，消息通知已暂停，结果通知照常；关闭再开启通知可重新开始。";
  assert.deepEqual(notes(menu({ capabilities, code: "desktop_message_loop_paused" })), ["", loop]);
  assert.deepEqual(notes(menu({ capabilities, state: "uncertain", code: "desktop_message_loop_paused" })), ["", loop + " · 通知送达情况待核对"]);
  const archived = "对话已归档，守护和通知已自动关闭；取消归档不会自动重新开启。", deleted = "对话已删除，守护和通知已自动关闭。";
  for (const [code, text] of [["desktop_archived", archived], ["desktop_deleted", deleted]]) {
    assert.deepEqual(notes(menu({ capabilities, enabled: false, state: "paused", code })), ["", text]);
    const both = notes(menu({ capabilities, enabled: false, state: "paused", code, recovery: { enabled: false, state: "disabled", code } }));
    assert.deepEqual(both, [text, ""]);
    assert.equal(count(both.join("\n"), text), 1);
    assert.equal(count(notes(menu({ recovery: { enabled: false, state: "disabled", code } })).join("\n"), text), 1);
  }
  assert.deepEqual(notes(menu({ code: "desktop_connection_unavailable" })), ["", ""]);
});
