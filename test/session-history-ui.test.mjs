import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

test("a reloaded history deletion can confirm its original request without a remaining native row", async () => {
  const source = (await readFile(new URL("../web/session-history.js", import.meta.url), "utf8"))
    .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  const elements = [], calls = [];
  const createElement = tag => {
    const value = { tag, children: [], listeners: {}, hidden: false, disabled: false, value: "", textContent: "",
      append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
      setAttribute() {}, classList: { toggle() {}, add() {} }, addEventListener(type, listener) { this.listeners[type] = listener; } };
    elements.push(value); return value;
  };
  const pending = { action: "delete", sessionId: "original-session", expectedSessionVersion: "original-version", requestId: "same-request" };
  const action = { request: pending, uncertain: true };
  const context = vm.createContext({ document: { createElement }, request: async () => ({ sessions: [], canManage: true }) });
  vm.runInContext(source, context);
  const history = context.createSessionHistory({ t: text => text, record: () => ({ id: "window", project: "fixture" }),
    disabled: () => false, canResume: () => false, actionState: () => action,
    perform: async (operation, session) => { calls.push({ operation, session: { ...session }, request: { ...action.request } }); action.request = null; action.uncertain = false; } });
  history.paint();
  const retry = elements.find(element => element.tag === "button" && element.textContent === "Retry confirmation");
  assert(retry); assert.equal(retry.hidden, false); assert.equal(retry.disabled, false);
  action.busy = true; history.paint(); assert.equal(retry.disabled, true);
  action.busy = false; history.paint(); await retry.listeners.click();
  assert.deepEqual(calls, [{ operation: "delete", session: { id: "original-session", version: "original-version" }, request: pending }]);
  assert.equal(retry.hidden, true);
});

test("history is read only while open, releases closed content, and ignores an aborted older list", async () => {
  const source = (await readFile(new URL("../web/session-history.js", import.meta.url), "utf8"))
    .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
  const elements = [], requests = [];
  const createElement = tag => {
    const value = { tag, children: [], listeners: {}, hidden: false, disabled: false, open: false, value: "", textContent: "",
      append(...children) { this.children.push(...children); }, replaceChildren(...children) { this.children = children; },
      setAttribute() {}, classList: { toggle() {}, add() {} }, addEventListener(type, listener) { this.listeners[type] = listener; } };
    elements.push(value); return value;
  };
  const context = vm.createContext({ document: { createElement }, AbortController,
    request: (path, options) => { const gate = Promise.withResolvers(); requests.push({ path, options, ...gate }); return gate.promise; } });
  vm.runInContext(source, context);
  const history = context.createSessionHistory({ t: text => text, record: () => ({ id: "window", project: "fixture" }),
    disabled: () => false, canResume: () => true, actionState: () => ({}), perform: async () => {} });
  await history.load(); assert.equal(requests.length, 0);
  history.element.open = true; const first = history.load();
  history.element.open = false; history.element.listeners.toggle();
  assert.equal(requests[0].options.signal.aborted, true);
  history.element.open = true; const newer = history.load();
  requests[1].resolve({ sessions: [{ id: "newer", title: "Newer", updatedAt: "2026-12-03T00:00:00Z" }], canManage: true }); await newer;
  requests[0].resolve({ sessions: [{ id: "obsolete", title: "Obsolete" }], canManage: true }); await first;
  const list = elements.find(item => item.className === "cli-history-list");
  const text = value => [value.textContent, ...value.children.flatMap(child => text(child))].join(" ");
  assert.match(text(list), /Newer/); assert.doesNotMatch(text(list), /Obsolete/);
  history.element.open = false; history.element.listeners.toggle();
  assert.equal(list.children.length, 0);
  await history.load(); assert.equal(requests.length, 2, "closing never starts another history read");
});
