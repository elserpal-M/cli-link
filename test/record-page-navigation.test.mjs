import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import vm from "node:vm";
import { appendRecordPage, recordFilterFromParams } from "../web/work-records.js";
const source = await fs.readFile(new URL("../web/app.js", import.meta.url), "utf8");
const selected = source.slice(source.indexOf("const WORK_PAGE_SIZE ="), source.indexOf("function visibleWorkRows("));
const filter = { query: "", client: "all", status: "all", type: "all", project: "", archived: false };
const page = (start, count) => ({ tasks: Array.from({ length: count }, (_, i) => ({ id: String(i + start), project: "one" })), packets: [],
  recordPage: { filter: { ...filter }, offset: start, limit: 50, version: "v", total: 120, attention: 0, hasMore: start + count < 120,
    groups: Array.from({ length: count }, (_, i) => ({ key: `task:one:${i + start}` })), orderKeys: start === 0 ? ["keep-hidden"] : undefined } });
function fixture() {
  const state = { view: "tasks", client: "all", workHistory: true, data: page(0, 50), workReadLimit: 50 };
  const nodes = { "#search": { value: "" }, "#status-filter": { value: "all" }, "#work-filter": { value: "all" },
    "#project-filter": { value: "" }, "#work-show-archived": { checked: false }, "#items": { children: [] } };
  const request = Promise.withResolvers(), events = [], calls = [];
  const context = vm.createContext({ state, $: id => nodes[id], AbortController, appendRecordPage,
    request: (url, options) => { calls.push({ url, options }); return request.promise; },
    renderList: () => events.push("render"), error: value => events.push(value), connectionError: "unavailable",
    refresh: async () => { events.push("refresh"); } });
  vm.runInContext(selected + "\nglobalThis.api = { loadMoreRecordPage, currentRecordPage, recordPageQuery };", context);
  return { state, nodes, request, events, calls, ...context.api };
}

test("loading more appends only the new page and preserves the selected detail and hidden order keys", async () => {
  const f = fixture(); f.state.selected = "task:one:3"; f.state.detail = { id: "3", draft: "keep draft" };
  const loading = f.loadMoreRecordPage();
  assert.match(f.calls[0].url, /recordOffset=50/); assert.match(f.calls[0].url, /recordLimit=50/);
  assert.match(f.calls[0].url, /recordVersion=v/);
  await f.loadMoreRecordPage(); assert.equal(f.calls.length, 1, "concurrent click cannot duplicate a page");
  f.request.resolve(page(50, 50)); await loading;
  assert.equal(f.state.data.tasks.length, 100); assert.equal(f.state.workReadLimit, 100);
  assert.deepEqual(f.state.data.recordPage.orderKeys, ["keep-hidden"]);
  assert.equal(f.state.detail.draft, "keep draft"); assert.equal(f.state.selected, "task:one:3"); assert.equal(f.state.recordPageRead, null);
});

test("changing search or receiving a newer snapshot prevents an old append from replacing the page", async () => {
  for (const kind of ["filter", "snapshot", "abort"]) {
    const f = fixture(), before = f.state.data, loading = f.loadMoreRecordPage();
    if (kind === "filter") f.nodes["#search"].value = "new filter";
    else if (kind === "snapshot") f.state.data = page(0, 25);
    else f.state.recordPageRead.abort();
    const current = f.state.data;
    f.request.resolve(page(50, 50)); await loading;
    assert.equal(f.state.data, current); assert.notEqual(f.state.data.tasks.length, 100);
    if (kind !== "snapshot") assert.equal(f.state.data, before);
    assert.equal(f.state.recordPageRead, null);
  }
});

test("catalog changes refresh the known range once and network failures leave the old page available", async () => {
  for (const changed of [true, false]) {
    const f = fixture(), before = f.state.data, loading = f.loadMoreRecordPage();
    f.request.reject(Object.assign(new Error("Synthetic"), { code: changed ? "record_page_changed" : "offline" }));
    await loading;
    assert.equal(f.state.data, before); assert.equal(f.state.recordPageRead, null);
    assert.equal(f.events.filter(event => event === "refresh").length, changed ? 1 : 0);
    assert.equal(f.events.includes("unavailable"), !changed);
    assert.equal(f.calls.length, 1, "no automatic append retry");
  }
});

test("the page request preserves every active filter and cancels reads superseded by typing", () => {
  const view = fixture();
  const values = { query: "中文 + & #", client: "antigravity-app", status: "attention", type: "with_review", project: "one", archived: true };
  assert.deepEqual(recordFilterFromParams(new URLSearchParams(view.recordPageQuery(values))), values);
  const active = new AbortController(), pageRead = new AbortController(), scheduled = new Set();
  Object.assign(view.state, { refreshScope: { controller: active }, recordPageRead: pageRead, loading: Promise.resolve(), workReadLimit: 150 });
  const read = source.slice(source.indexOf("let recordReadTimer ="), source.indexOf('$("#search").addEventListener("input"'));
  const context = vm.createContext({ state: view.state, WORK_PAGE_SIZE: 50,
    clearTimeout: task => scheduled.delete(task), setTimeout: task => { scheduled.add(task); return task; },
    refresh: () => view.events.push("refresh") });
  vm.runInContext(read, context);
  context.scheduleRecordRead(180);
  context.scheduleRecordRead(180);
  assert.ok(active.signal.aborted && pageRead.signal.aborted);
  assert.equal(view.state.loading, null);
  assert.equal(view.state.refreshScope, null);
  assert.equal(view.state.workReadLimit, 50);
  assert.equal(scheduled.size, 1);
  for (const run of scheduled) run();
  assert.deepEqual(view.events, ["refresh"]);
});
