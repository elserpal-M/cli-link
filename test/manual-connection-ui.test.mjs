import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import vm from "node:vm";

const source = await readFile(new URL("../web/channel-diagnostics.js", import.meta.url), "utf8");

// Opens the real diagnostics panel against an inert DOM and fake /client.js calls, to check when the
// manual connection address may be fetched and that it only reaches the clipboard. Browser layout,
// the real clipboard and the local proxy are not exercised.
const walk = item => [item, ...item.children.flatMap(walk)];
class Element {
  constructor(tag) { Object.assign(this, { tag, children: [], attributes: {}, dataset: {}, listeners: {}, textContent: "", hidden: false, disabled: false, checked: false, value: "" }); }
  get options() { return this.children; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); }
  querySelectorAll(selector) {
    const [, key, value] = selector.match(/^\[data-([a-z-]+)="([^"]*)"\]$/) ?? [];
    const name = key?.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return walk(this).slice(1).filter(item => key ? item.dataset[name] === value : item.tag === selector);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  showModal() { this.open = true; }
  focus() { this.focused = true; }
  remove() {}
}
// Like a browser select: with no valid choice, the first option is selected.
class Select extends Element {
  get value() { return this.children.some(option => option.value === this.chosen) ? this.chosen : this.children[0]?.value ?? ""; }
  set value(value) { this.chosen = value; }
}
const SERVICE = "11111111-1111-4111-8111-111111111111", TOKEN = "b".repeat(64), ADDRESS = `http://127.0.0.1:4319/${TOKEN}/v1`;
const answer = { serviceId: SERVICE, baseUrl: ADDRESS, config: `base_url = "${ADDRESS}"\nsupports_websockets = false` };
const settle = () => new Promise(resolve => setImmediate(resolve));
const find = (root, predicate) => walk(root).find(predicate);

async function mount({ readOnly = false, action = () => answer, clipboard, windows = [] } = {}) {
  const calls = [], copied = [], logs = [], flags = { readOnly }, body = new Element("body");
  const api = {
    readDesktopDiagnostics: async () => ({ channels: [{ id: "sample-a", name: "Sample A", serviceId: SERVICE }], services: [], windows,
      historyAvailable: true, channelsAvailable: true, truncated: false }),
    readDesktopDiagnosticRecords: async () => ({ state: "running", revision: 3, enabledThreads: [], records: [] }),
    desktopDiagnosticAction: async (id, input) => { calls.push([id, JSON.parse(JSON.stringify(input))]); return action(input); },
    readChannelRoutes: async () => { throw Object.assign(new Error("Not found"), { status: 404 }); },
    setDesktopDiagnostics: async () => { throw new Error("unexpected"); }, setChannelRoute: async () => { throw new Error("unexpected"); },
  };
  const console = Object.fromEntries(["log", "info", "warn", "error", "debug", "trace", "dir"].map(name => [name, (...args) => logs.push(name, ...args)]));
  const navigator = { clipboard: clipboard === undefined ? { writeText: async text => { copied.push(text); } } : clipboard };
  const document = { body, documentElement: { lang: "zh" }, createElement: tag => tag === "select" ? new Select(tag) : new Element(tag) };
  const context = vm.createContext({ document, navigator, console, crypto: { randomUUID }, URL, setTimeout, ...api });
  vm.runInContext(`${source.replace(/^import .*$/gm, "").replace(/^export /gm, "")}
globalThis.api = { diagnosticTranslations, createDesktopDiagnosticsPanel };`, context);
  const { diagnosticTranslations: zh, createDesktopDiagnosticsPanel } = context.api, shared = { "Submitting...": "正在提交…" };
  const t = (text, values = {}) => Object.entries(values).reduce((value, [key, item]) => value.replaceAll(`{${key}}`, String(item)), zh[text] || shared[text] || text);
  createDesktopDiagnosticsPanel({ t, project: () => "sample", isReadOnly: () => flags.readOnly }).open();
  await settle();
  const dialog = body.children[0], box = find(dialog, item => item.className === "diagnostic-connection");
  return { zh, dialog, box, calls, copied, logs, flags, show: find(dialog, item => item.tag === "button" && item.textContent === "查看接入配置"),
    agree: find(box, item => item.tag === "input"), copy: find(box, item => item.tag === "button"),
    // The route block and the record list reuse these classes, so take the panel's own row and status line.
    status: dialog.children.find(item => item.className === "diagnostic-actions").children.find(item => item.className === "diagnostic-status"),
    actions: walk(dialog).filter(item => item.dataset.action) };
}
const check = view => { view.agree.checked = true; view.agree.onchange(); };
function assertNoAddress({ dialog, logs }) {
  for (const item of walk(dialog))
    for (const value of [item.textContent, item.value, item.title, item.href, ...Object.values(item.attributes), ...Object.values(item.dataset)])
      assert.ok(!String(value ?? "").includes(TOKEN) && !String(value ?? "").includes("127.0.0.1"), `address shown: ${value}`);
  assert.deepEqual(logs, [], "nothing is logged");
}

test("Desktop diagnostics keep connection and recording scope in the guide, not an extra introduction", async () => {
  const { dialog } = await mount();
  assert.ok(!dialog.children.some(item => item.tag === "p" && item.className === "muted"));
  const guide = dialog.children.find(item => item.className === "diagnostic-guide");
  assert.equal(guide.querySelector("summary").textContent, "Desktop 接入说明");
  assert.ok(guide.querySelectorAll("p").some(item => item.textContent.includes("仅记录已选对话 ID")));
  assert.ok(guide.querySelectorAll("p").some(item => item.textContent.includes("关闭记录后代理继续转发")));
});

test("selection count tracks only the current list and switching service actions requires a fresh confirmation", async () => {
  const view = await mount({ windows: Array.from({ length: 21 }, (_, index) => ({ sessionId: `example-${index}` })) });
  const list = find(view.dialog, item => item.className === "recovery-guard-list diagnostic-windows");
  const count = find(view.dialog, item => item.textContent === "已选 0 / 20");
  const enable = view.actions.find(item => item.dataset.action === "enable");
  assert.ok(enable.disabled);
  for (const box of list.querySelectorAll("input")) { box.checked = true; box.onchange(); }
  assert.equal(count.textContent, "已选 20 / 20");
  assert.equal(list.querySelectorAll("input").at(-1).checked, false);
  assert.ok(!enable.disabled);
  view.show.onclick(); check(view);
  assert.ok(view.agree.focused);
  view.actions.find(item => item.dataset.action === "stop").onclick();
  assert.ok(view.box.hidden && !view.agree.checked && view.copy.disabled);
  assert.ok(find(view.dialog, item => item.className === "diagnostic-stop" && item.querySelector("input")?.focused));
  find(view.dialog, item => item.tag === "select").onchange(); await settle();
  assert.equal(count.textContent, "已选 0 / 20");
  assert.ok(enable.disabled);
  assert.deepEqual(view.calls, []);
});

test("the manual connection box shows a placeholder and copies the address only after the purpose is confirmed", async () => {
  let release;
  const view = await mount({ action: () => new Promise(resolve => { release = () => resolve(answer); }) });
  const { dialog, box, calls, copied, show, agree, copy, status, actions } = view;
  assert.equal(box.hidden, true); assert.equal(show.disabled, false);
  show.onclick();
  assert.equal(box.hidden, false);
  assert.deepEqual(walk(box).filter(item => ["p", "pre", "span", "button"].includes(item.tag)).map(item => item.textContent), [
    "将这两项配置用于所选渠道的独立副本，保留原认证和其他设置。", 'base_url = "<手动接入地址>"\nsupports_websockets = false',
    "地址里带本地代理的访问令牌。我只把它填进自己的客户端设置，不发给别人，也不贴进对话。", "复制手动接入地址"]);
  assert.equal(agree.checked, false); assert.equal(copy.disabled, true);
  copy.onclick(); await settle();
  assert.equal(calls.length, 0, "nothing is fetched before the purpose is confirmed");

  check(view); assert.equal(copy.disabled, false);
  copy.onclick();
  assert.equal(status.textContent, "正在提交…");
  assert.ok([...actions, copy, agree].every(item => item.disabled), "the panel waits while the address is fetched");
  const cancel = { prevented: false, preventDefault() { this.prevented = true; } };
  dialog.listeners.cancel[0](cancel); assert.equal(cancel.prevented, true, "the dialog stays open mid-copy");
  release(); await settle();
  assert.deepEqual(calls, [[SERVICE, { action: "connection" }]]);
  assert.deepEqual(copied, [ADDRESS]);
  assert.equal(status.textContent, "已复制");
  assert.equal(agree.checked, false, "each copy needs its own confirmation"); assert.equal(copy.disabled, true);
  assert.equal(box.hidden, false);
  assertNoAddress(view);

  check(view); find(dialog, item => item.tag === "select").onchange(); await settle();
  assert.equal(box.hidden, true, "changing the channel closes the box"); assert.equal(agree.checked, false);
});

test("a read-only panel cannot open the box or fetch the address, even from a stale click", async () => {
  const view = await mount({ readOnly: true });
  assert.ok([view.show, view.agree, view.copy].every(item => item.disabled));
  view.box.hidden = false; check(view); assert.equal(view.copy.disabled, true);
  view.copy.onclick(); await settle();
  assert.deepEqual(view.calls, []);

  const later = await mount();
  later.show.onclick(); check(later); assert.equal(later.copy.disabled, false);
  later.flags.readOnly = true; later.agree.onchange();
  assert.equal(later.copy.disabled, true, "turning read-only on locks an open box");
  later.copy.onclick(); await settle();
  assert.deepEqual(later.calls, []); assert.deepEqual(later.copied, []);
});

test("fetch and clipboard failures show fixed wording, never the raw error or the address", async () => {
  const raw = Object.assign(new Error(`raw detail ${ADDRESS}`), { status: 500, code: "mystery" });
  for (const [action, text] of [[() => { throw raw; }, "Unable to confirm the change. Refresh to inspect the saved settings before retrying."],
    [() => { throw Object.assign(new Error(ADDRESS), { code: "diagnostics_channel_changed" }); }, "The source channel changed. Prepare a new diagnostic connection before using it."],
    [() => null, "Unable to confirm the change. Refresh to inspect the saved settings before retrying."]]) {
    const view = await mount({ action });
    view.show.onclick(); check(view); view.copy.onclick(); await settle();
    assert.equal(view.status.textContent, view.zh[text]);
    assert.deepEqual(view.copied, []);
    assert.equal(view.agree.checked, true, "nothing was copied, so the confirmation stands for a retry"); assert.equal(view.copy.disabled, false);
    assertNoAddress(view);
  }
  for (const [name, options] of [["clipboard refuses", { clipboard: { writeText: async () => { throw new Error(`denied ${ADDRESS}`); } } }],
    ["no clipboard API", { clipboard: null }], ["no address in the answer", { action: () => ({ serviceId: SERVICE, config: answer.config }) }]]) {
    const view = await mount(options);
    view.show.onclick(); check(view); view.copy.onclick(); await settle();
    assert.equal(view.status.textContent, "没能复制到剪贴板。", name);
    assert.deepEqual(view.copied, [], name);
    assert.equal(view.agree.checked, false, name);
    assertNoAddress(view);
  }
});
