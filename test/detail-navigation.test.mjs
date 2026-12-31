import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
function fixture() {
  const state = { detail: null, detailOpen: false, detailRequest: 0, detailTrail: [], expanded: {}, data: {}, drafts: new Map() };
  const items = new Map(["a", "b", "c"].map(id => [id, { id, project: "sample", entity: "task", revision: 1 }]));
  let focused, sections = [], read = id => Promise.resolve({ ...items.get(id) });
  const touches = [];
  const dialog = { open: false, close() { this.open = false; } };
  const close = { focus() { focused = this; } };
  const links = new Map();
  const detail = { scrollTop: 0, replaceChildren() { sections = []; this.scrollTop = 0; },
    querySelectorAll() { return sections; },
    querySelector(selector) { return links.get(selector.match(/"(.*)"/)?.[1]); } };
  const listTrigger = { isConnected: true, closest: () => null, focus() { focused = this; } };
  const context = vm.createContext({ state, document: { activeElement: listTrigger }, CSS: { escape: value => value },
    $: selector => ({ "#detail-dialog": dialog, "#detail": detail, "#detail-close": close, "#items": { children: [] } })[selector],
    itemProject: item => item.project, detailKey: item => `${item.project}:${item.entity}:${item.id}`,
    rowKey: (entity, project, id) => `${entity}:${project}:${id}`,
    rows: () => [], panel: { touch(scope, key) { touches.push([scope, key]); } }, recordDetailSheet: { open: () => { dialog.open = true; } },
    renderList() {}, renderDetail() { sections = Object.entries(state.expanded).map(([key, open]) => ({ dataset: { resultExpansion: key }, open })); },
    readTask: id => read(id), readPacket: id => read(id), error() {}, connectionError: "unavailable",
  });
  vm.runInContext(source.slice(source.indexOf("async function openDetail("), source.indexOf("// Opening a task from a window"))
    + source.slice(source.indexOf("async function select(item"), source.indexOf("\nlet launchEndTimer"))
    + "\nthis.api = { openDetail, backDetail, closeDetail };", context);
  const link = id => {
    const key = `sample:task:${id}`;
    const result = { dataset: { detailTarget: key }, closest: selector => selector === "dialog[open]" ? dialog : null,
      focus() { focused = this; } };
    links.set(key, result); return result;
  };
  return { state, items, detail, dialog, listTrigger, close, link, touches, ...context.api,
    focused: () => focused, setRead: fn => { read = fn; },
    expand(key) { sections.push({ dataset: { resultExpansion: key }, open: true }); } };
}

test("related task returns to fresh parent data with its expansion, scroll, draft and outer origin", async () => {
  const f = fixture();
  await f.openDetail(f.items.get("a"), f.listTrigger);
  f.expand("history"); f.detail.scrollTop = 260; f.state.drafts.set("sample:a", "unsent draft");
  const related = f.link("b"); await f.openDetail(f.items.get("b"), related);
  assert.equal(f.state.detail.id, "b"); assert.equal(f.state.detailTrail.length, 1);
  f.items.get("a").revision = 2;
  await f.backDetail();
  assert.equal(f.state.detail.id, "a"); assert.equal(f.state.detail.revision, 2);
  assert.equal(f.state.expanded.history, true); assert.equal(f.detail.scrollTop, 260);
  assert.equal(f.state.drafts.get("sample:a"), "unsent draft");
  assert.equal(f.focused(), related); assert.equal(f.state.detailTrigger, f.listTrigger);
  await f.backDetail(); assert.equal(f.dialog.open, false); assert.equal(f.focused(), f.listTrigger);
});

test("reading a task or related report does not touch the journal order", async () => {
  const f = fixture(), report = { id: "report", project: "sample", entity: "packet", key: "packet:sample:report" };
  await f.openDetail(f.items.get("a"), f.listTrigger);
  f.state.detail.related = { members: [f.items.get("a")], reports: [report] };
  f.items.set("report", report);
  await f.openDetail(report, f.link("report"));
  assert.deepEqual(f.touches, []);
  assert.equal(f.state.detail.id, "report");
});

test("related links back to an ancestor reuse that level instead of growing a loop", async () => {
  const f = fixture();
  await f.openDetail(f.items.get("a"), f.listTrigger);
  await f.openDetail(f.items.get("b"), f.link("b"));
  await f.openDetail(f.items.get("c"), f.link("c"));
  assert.equal(f.state.detailTrail.length, 2);
  await f.openDetail(f.items.get("a"), f.link("a"));
  assert.equal(f.state.detail.id, "a"); assert.equal(f.state.detailTrail.length, 0);
  f.closeDetail(); assert.equal(f.dialog.open, false);
});

test("closing while a parent reload is pending cannot reopen or refocus stale details", async () => {
  const f = fixture();
  await f.openDetail(f.items.get("a"), f.listTrigger);
  await f.openDetail(f.items.get("b"), f.link("b"));
  let release; f.setRead(() => new Promise(resolve => { release = resolve; }));
  const returning = f.backDetail();
  f.closeDetail(); release(f.items.get("a")); await returning;
  assert.equal(f.dialog.open, false); assert.equal(f.state.detail, null);
  assert.equal(f.state.detailTrail.length, 0); assert.equal(f.focused(), f.listTrigger);
});

test("closing a related-task view leaves all task history at once and keeps its unsent draft", async () => {
  const f = fixture();
  await f.openDetail(f.items.get("a"), f.listTrigger);
  await f.openDetail(f.items.get("b"), f.link("b"));
  await f.openDetail(f.items.get("c"), f.link("c"));
  f.state.drafts.set("sample:c", "keep this draft");
  f.closeDetail();
  assert.equal(f.dialog.open, false); assert.equal(f.state.detailTrail.length, 0);
  assert.equal(f.state.drafts.get("sample:c"), "keep this draft");
  assert.equal(f.focused(), f.listTrigger);
});

test("row shortcuts reveal their folded process controls without submitting them", async () => {
  for (const focus of ["reply", "continue", "start"]) {
    const state = { detailOpen: true, detail: { id: "task", project: "sample" }, expanded: {} };
    let focused = false;
    const control = { disabled: false, scrollIntoView() {}, focus() {
      assert.equal(state.expanded.trace, true);
      if (focus === "reply") assert.equal(state.expanded.instructions, true);
      if (focus === "continue") assert.equal(state.expanded.handoff, true);
      focused = true;
    } };
    const context = vm.createContext({ state, itemProject: item => item.project,
      $: () => ({ querySelector: selector => selector === ".continuation-panel" ? { querySelectorAll: () => [control] } : control }),
      renderDetail() {}, loadHandoff: async () => {},
    });
    vm.runInContext(source.slice(source.indexOf("async function focusDetail("), source.indexOf("// Rows the user has not archived."))
      + "\nthis.focusDetail = focusDetail;", context);
    await context.focusDetail("sample", "task", focus);
    assert.equal(focused, true, focus);
  }
});

test("only explicitly superseded results receive a previous-run heading", () => {
  const context = vm.createContext({});
  vm.runInContext(source.slice(source.indexOf("function resultHeading("), source.indexOf("function renderDetail("))
    + "\nthis.resultHeading = resultHeading;", context);
  for (const status of ["blocked", "awaiting_review", "checks_pending", "completed"]) {
    assert.equal(context.resultHeading({ entity: "task", status, summary: "Current result" }), "RESULT");
  }
  const resumed = { entity: "task", status: "in_progress", summary: "Old result", resultHistory: [{ superseded: true, summary: "Old result", packetId: "old" }] };
  assert.equal(context.resultHeading(resumed), "Previous run");
  assert.equal(context.resultHeading({ ...resumed, lastPacketId: "new" }), "RESULT");
  assert.equal(context.resultHeading({ ...resumed, summary: "New result" }), "RESULT");
  assert.equal(context.resultHeading({ entity: "packet" }), "REPORT");
});
