import assert from "node:assert/strict";
import test from "node:test";
import { transformDesktopWakeTargetOwners, transformPanelProjectReferences } from "../src/project-shared-transform.mjs";

const change = { fromProject: "source", toProject: "New-Project" };
const thread = "cafebeef-1111-4222-8333-123456789abc";
const secondThread = "dabbfeed-1111-4222-8333-123456789abc";
const panel = (work = {}, terminals = {}) => ({ schemaVersion: 1, revision: 7,
  work: { sortMode: "manual", items: {}, order: [], ...work },
  terminals: { sortMode: "recent", items: {}, order: [], ...terminals },
});
const owner = (project, id = thread, fields = {}) => ({ fileName: `${id}.json`,
  value: { schemaVersion: 1, project, agentId: "source-agent", ...fields },
});

test("move exact task, packet and terminal keys without changing panel values, revision or ordering", () => {
  const first = "task:source:source-task", pinned = "packet:source:packet-a", second = `terminal:source:${thread}`;
  const neighbor = "task:source-other:source-task", otherTerminal = `terminal:other:${secondThread}`;
  const item = { archived: true, lastUsedAt: "2026-12-29T13:00:00.000Z", extra: { label: "task:source:source-task" } };
  const original = { ...panel({ items: { [first]: item, [neighbor]: { archived: false } },
    order: [neighbor, pinned, first], recentDays: 7, note: "source" }, {
    items: { [otherTerminal]: { archived: true }, [second]: { archived: false, lastUsedAt: null } },
    order: [second, otherTerminal],
  }), extra: { userText: "source" } };
  const before = structuredClone(original);
  const { state, count } = transformPanelProjectReferences(original, change);
  assert.equal(count, 3);
  assert.equal(state.revision, 7);
  assert.deepEqual(state.work, { sortMode: "manual", items: {
    "task:New-Project:source-task": item, [neighbor]: { archived: false },
  }, order: [neighbor, "packet:New-Project:packet-a", "task:New-Project:source-task"], recentDays: 7, note: "source" });
  assert.deepEqual(Object.keys(state.work.items), ["task:New-Project:source-task", neighbor]);
  assert.deepEqual(state.terminals, { sortMode: "recent", items: {
    [otherTerminal]: { archived: true }, [`terminal:New-Project:${thread}`]: { archived: false, lastUsedAt: null },
  }, order: [`terminal:New-Project:${thread}`, otherTerminal] });
  assert.deepEqual(Object.keys(state.terminals.items), [otherTerminal, `terminal:New-Project:${thread}`]);
  assert.deepEqual(state.extra, { userText: "source" });
  state.work.items["task:New-Project:source-task"].extra.label = "changed";
  assert.deepEqual(original, before);
});

test("do not normalize absent preferences or touch another project's keys on a no-op", () => {
  const state = panel({ order: ["task:source-other:source-task"] });
  const result = transformPanelProjectReferences(state, change);
  assert.deepEqual(result, { count: 0, state });
  assert.equal(Object.hasOwn(result.state.work, "recentDays"), false);
});

test("reject destination project references and source case aliases in either panel scope", () => {
  const source = "task:source:task-a";
  const target = panel({ items: { [source]: {} } }, { order: [`terminal:NEW-PROJECT:${thread}`] });
  const before = structuredClone(target);
  assert.throws(() => transformPanelProjectReferences(target, change), { code: "target_project_exists" });
  assert.deepEqual(target, before);
  const alias = panel({ order: ["task:SOURCE:task-a"] });
  assert.throws(() => transformPanelProjectReferences(alias, change), { code: "project_name_case_conflict" });
  assert.throws(() => transformPanelProjectReferences(panel(), { ...change, toProject: "SOURCE" }), { code: "invalid_project_rename" });
  assert.throws(() => transformPanelProjectReferences(panel(), { ...change, toProject: "COM1.txt" }), { code: "invalid_project_rename" });
});

test("invalid saved panel schema, item and key shapes block conversion", () => {
  for (const state of [null, { ...panel(), revision: -1 }, panel({ sortMode: "other" }),
    panel({ order: ["task:source:one", "task:source:one"] }), panel({ order: ["packet:source:not_a_packet_id"] }),
    panel({}, { order: ["terminal:source:not-a-native-id"] }), panel({ order: ["task:source.:one"] }),
    panel({ items: { "task:source:one": [] } }), panel({ items: { "task:source:one": { archived: "false" } } }),
    panel({ items: { "task:source:one": { lastUsedAt: "yesterday" } } }), panel({ recentDays: 3651 })])
    assert.throws(() => transformPanelProjectReferences(state, change), { code: "invalid_project_state" });
});

test("retarget only the exact Desktop owner while preserving its native file and payload", () => {
  const original = [owner("other", secondThread, { note: "source" }), owner("source", thread.toUpperCase(), {
    threadId: thread, future: { caption: "source", project: "source" },
  })];
  const before = structuredClone(original);
  const { records, count } = transformDesktopWakeTargetOwners(original, change);
  assert.equal(count, 1);
  assert.deepEqual(records, [original[0], { ...original[1], value: { ...original[1].value, project: "New-Project" } }]);
  records[1].value.future.caption = "changed";
  assert.deepEqual(original, before);
  assert.deepEqual(transformDesktopWakeTargetOwners([], change), { count: 0, records: [] });
});

test("reject destination owners, case aliases, ambiguous thread keys and malformed Desktop owners", () => {
  assert.throws(() => transformDesktopWakeTargetOwners([owner("source"), owner("new-project", secondThread)], change),
    { code: "target_project_exists" });
  assert.throws(() => transformDesktopWakeTargetOwners([owner("SOURCE")], change), { code: "project_name_case_conflict" });
  assert.throws(() => transformDesktopWakeTargetOwners([owner("source"), owner("other", thread.toUpperCase())], change),
    { code: "desktop_wake_target_case_conflict" });
  for (const records of [null, [owner("source"), owner("other")], [owner("source", "../" + thread)],
    [owner("source", thread, { agentId: "../agent" })], [owner("source", thread, { schemaVersion: 2 })], [owner([])]])
    assert.throws(() => transformDesktopWakeTargetOwners(records, change), { code: "invalid_project_state" });
});
