import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../web/app-diagnostics.js", import.meta.url), "utf8");
const recovery = (await readFile(new URL("../web/recovery-guard.js", import.meta.url), "utf8")).replace(/^export /gm, "");
function fixture(load) {
  class Element {
    constructor(tag) { Object.assign(this, { tag, children: [], textContent: "", attributes: {} }); }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute(key, value) { this.attributes[key] = value; }
  }
  const context = vm.createContext({ document: { createElement: tag => new Element(tag) } });
  vm.runInContext(recovery + "\n" + source.replace(/^import .*$/gm, "").replace(/^export /gm, "") + "\nthis.api = { createAppDiagnostics, appDiagnosticTranslations: { ...recoveryTranslations, ...appDiagnosticTranslations } };", context);
  const { createAppDiagnostics, appDiagnosticTranslations: zh } = context.api;
  return createAppDiagnostics({ t: (value, params = {}) => (zh[value] ?? value).replace(/\{(\w+)\}/g, (_, key) => params[key] ?? "?"), formatTime: value => value, load });
}
const walk = node => [node, ...node.children.flatMap(walk)];
const texts = panel => walk(panel.element).map(node => node.textContent).filter(Boolean);
const snapshot = (extra = {}) => ({ connected: true, service: { recent: true }, native: { runState: "RUN_STATE_IDLE" },
  recovery: { enabled: true, state: "watching" }, delivery: null, ...extra });
const target = id => ({ project: "app", conversationId: id });

test("a linked chat without a recent service heartbeat gives a precise recovery action", async () => {
  const panel = fixture(async () => snapshot({ service: { recent: false } }));
  panel.setTarget(target("offline"));
  await panel.refresh();
  assert.ok(texts(panel).includes("聊天已接入"));
  assert.ok(texts(panel).includes("暂无近期心跳，请打开 agy App。"));
});

test("App diagnostics load on demand and repeated painting adds no requests", async () => {
  let reads = 0;
  const panel = fixture(async () => { reads++; return snapshot(); });
  panel.setTarget(target("one")); panel.paint(); assert.equal(reads, 0);
  await panel.refresh(); assert.equal(reads, 1);
  for (let i = 0; i < 10; i++) { panel.setTarget(target("one")); panel.paint(); }
  assert.equal(reads, 1); assert.ok(texts(panel).includes("暂无投递记录"));
});

test("guard settings show their source and effective timing in one line even while disabled", async () => {
  const recovery = { enabled: false, settingsSource: "default", effectiveSettings: { intervalSeconds: 1, maxMinutes: 0 } };
  const panel = fixture(async () => snapshot({ recovery })); panel.setTarget(target("one")); await panel.refresh();
  assert.ok(texts(panel).includes("默认设置 · 每1秒 · 不限时"));
  Object.assign(recovery, { settingsSource: "custom", channel: { name: "示例渠道" }, channelRule: { id: "limited" },
    effectiveSettings: { intervalSeconds: 180, maxMinutes: 30 } });
  await panel.refresh();
  assert.ok(texts(panel).includes("单独设置 + 示例渠道规则 · 每3分钟 · 连续失败30分钟后停止"));
  recovery.channel = null; await panel.refresh();
  assert.ok(texts(panel).includes("单独设置 + 渠道规则 · 每3分钟 · 连续失败30分钟后停止"));
});

test("switching windows and closing invalidate late responses", async () => {
  const pending = [];
  const panel = fixture(id => new Promise(resolve => pending.push({ id, resolve })));
  panel.setTarget(target("one")); const old = panel.refresh();
  panel.setTarget(target("two")); const current = panel.refresh();
  pending[1].resolve(snapshot({ connected: false })); await current;
  pending[0].resolve(snapshot()); await old;
  assert.ok(texts(panel).includes("已断开")); assert.ok(!texts(panel).includes("Connected"));
  const closing = panel.refresh(); panel.reset(); pending[2].resolve(snapshot()); await closing;
  assert.ok(!texts(panel).includes("Connection")); assert.ok(!texts(panel).includes("Connected"));
});

test("uncertain delivery, generic blocking and disabled guards do not imply policy refusal or retry", async () => {
  let value = snapshot({ recovery: { enabled: true, state: "stopped", code: "blocked", nextAttemptAt: "PAST_DUE" },
    delivery: { state: "uncertain", kind: "notification" } });
  const panel = fixture(async () => value); panel.setTarget(target("one")); await panel.refresh();
  assert.ok(texts(panel).includes("Needs attention")); assert.ok(texts(panel).includes("Not confirmed"));
  assert.ok(!texts(panel).includes("策略拒绝")); assert.ok(!texts(panel).includes("PAST_DUE"));
  value.recovery.policyCode = "cyber_policy"; await panel.refresh();
  assert.ok(texts(panel).includes("策略拒绝"));
  value.recovery.enabled = false; await panel.refresh();
  assert.ok(texts(panel).includes("已关闭")); assert.ok(!texts(panel).includes("策略拒绝"));
});

test("delivered means sent into the App, and read failures remain visible until refreshed", async () => {
  let broken = false;
  const panel = fixture(async () => { if (broken) throw Error("PRIVATE_TOKEN"); return snapshot({ delivery: { state: "sent", kind: "in_turn" } }); });
  panel.setTarget(target("one")); await panel.refresh();
  assert.ok(texts(panel).includes("已送入 App")); assert.ok(texts(panel).includes("回合内通知"));
  assert.doesNotMatch(texts(panel).join(" "), /已处理|已读取|completed/i);
  broken = true; await panel.refresh();
  assert.ok(texts(panel).includes("Diagnostic records could not be read. Refresh to check the service."));
  assert.doesNotMatch(texts(panel).join(" "), /PRIVATE/);
  broken = false; await panel.refresh();
  assert.ok(!texts(panel).includes("Diagnostic records could not be read. Refresh to check the service."));
});
