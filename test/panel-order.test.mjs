import assert from "node:assert/strict";
import test from "node:test";
import {
  completeKeys,
  emptyPanelState,
  insertKey,
  isArchived,
  latest,
  mergeVisibleOrder,
  moveKey,
  normalizePanelState,
  sortEntries,
  sortMode,
} from "../web/panel-order.js";

const work = (state) => ({ state, scope: "work", keyOf: (entry) => entry.key, activityOf: (entry) => entry.updatedAt });
const keys = (entries) => entries.map((entry) => entry.key);

test("sorting reads a row's activity at most once and a fully ranked manual list needs no timestamps", () => {
  const state = emptyPanelState();
  const records = Array.from({ length: 80 }, (_, i) => ({ key: String(i), updatedAt: i % 3 ? new Date((i * 37 % 80) * 1000).toISOString() : null }));
  const seen = new Set();
  const options = { ...work(state), activityOf(entry) {
    assert.ok(!seen.has(entry.key));
    seen.add(entry.key);
    return entry.updatedAt;
  } };
  assert.deepEqual(keys(sortEntries(records, options)), keys(sortEntries(records, work(state))));
  state.work.sortMode = "manual";
  state.work.order = keys(records).reverse();
  seen.clear();
  assert.deepEqual(keys(sortEntries(records, options)), state.work.order);
  assert.equal(seen.size, 0);
});

test("a partial or hostile panel state falls back to the automatic order instead of hiding rows", () => {
  assert.deepEqual(normalizePanelState(null), emptyPanelState());
  assert.deepEqual(normalizePanelState({ work: "broken", revision: -3 }), emptyPanelState());
  const state = normalizePanelState({
    revision: 4,
    work: {
      sortMode: "unknown",
      order: ["task:alpha:one", "task:alpha:one", "", 7],
      items: {
        "task:alpha:one": { archived: "yes", lastUsedAt: "" },
        "task:alpha:two": { archived: true, lastUsedAt: "2026-09-12T00:00:00.000Z" },
        "": { archived: true },
      },
    },
  });
  assert.equal(state.revision, 4);
  assert.equal(sortMode(state, "work"), "recent");
  assert.deepEqual(state.work.order, ["task:alpha:one"]);
  // A non-boolean archived flag must never hide a row.
  assert.equal(isArchived(state, "work", "task:alpha:one"), false);
  assert.equal(state.work.items["task:alpha:one"].lastUsedAt, null);
  assert.equal(isArchived(state, "work", "task:alpha:two"), true);
  assert.equal(Object.hasOwn(state.work.items, ""), false);
  assert.deepEqual(state.terminals, emptyPanelState().terminals);
});

test("latest ignores unparseable timestamps and keeps the original string", () => {
  assert.equal(latest("not-a-date", null, undefined), null);
  assert.equal(latest("2026-09-11T00:00:00.000Z", "2026-09-13T00:00:00.000Z", "x"), "2026-09-13T00:00:00.000Z");
});

test("window order uses activity and presentation use together, with deterministic ties", () => {
  const state = normalizePanelState({
    terminals: { items: { "task:alpha:stale": { lastUsedAt: "2026-09-13T00:00:00.000Z" } } },
  });
  const options = { ...work(state), scope: "terminals" };
  const entries = [
    { key: "task:alpha:fresh", updatedAt: "2026-09-12T00:00:00.000Z" },
    { key: "task:alpha:stale", updatedAt: "2026-09-01T00:00:00.000Z" },
    { key: "task:alpha:never", updatedAt: null },
  ];
  // Opening the older row moves it to the top; a row without any timestamp sinks.
  assert.deepEqual(keys(sortEntries(entries, options)), ["task:alpha:stale", "task:alpha:fresh", "task:alpha:never"]);

  const tied = [
    { key: "task:beta:b", updatedAt: "2026-09-12T00:00:00.000Z" },
    { key: "task:alpha:a", updatedAt: "2026-09-12T00:00:00.000Z" },
  ];
  const once = keys(sortEntries(tied, options));
  assert.deepEqual(once, ["task:alpha:a", "task:beta:b"]);
  // Repeated renders must not reshuffle equal timestamps.
  assert.deepEqual(keys(sortEntries(tied, options)), once);
});

test("record order ignores previous reads, follows real updates and preserves explicit manual order", () => {
  const state = normalizePanelState({ work: { items: {
    older: { lastUsedAt: "2026-12-04T14:00:00.000Z" },
  } } });
  const entries = [
    { key: "older", updatedAt: "2026-12-03T12:00:00.000Z" },
    { key: "newer", updatedAt: "2026-12-04T12:00:00.000Z" },
  ];
  assert.deepEqual(keys(sortEntries(entries, work(state))), ["newer", "older"]);
  entries[0].updatedAt = "2026-12-04T15:00:00.000Z";
  assert.deepEqual(keys(sortEntries(entries, work(state))), ["older", "newer"]);
  state.work.sortMode = "manual";
  state.work.order = ["newer", "older"];
  assert.deepEqual(keys(sortEntries(entries, work(state))), ["newer", "older"]);
});

test("manual order leads, and rows missing from it fall back to recent order at the end", () => {
  const state = normalizePanelState({
    work: { sortMode: "manual", order: ["task:alpha:third", "task:alpha:first"] },
  });
  const entries = [
    { key: "task:alpha:first", updatedAt: "2026-09-01T00:00:00.000Z" },
    { key: "task:alpha:new", updatedAt: "2026-09-13T00:00:00.000Z" },
    { key: "task:alpha:third", updatedAt: "2026-09-02T00:00:00.000Z" },
    { key: "task:alpha:older", updatedAt: "2026-09-03T00:00:00.000Z" },
  ];
  assert.deepEqual(keys(sortEntries(entries, work(state))), [
    "task:alpha:third",
    "task:alpha:first",
    "task:alpha:new",
    "task:alpha:older",
  ]);
});

test("reordering a filtered subset keeps hidden entries in their own slots", () => {
  const all = completeKeys(["visible:a", "visible:b"], ["visible:a", "hidden:x", "visible:b", "hidden:y"]);
  assert.deepEqual(all, ["visible:a", "visible:b", "hidden:x", "hidden:y"]);

  const complete = ["visible:a", "hidden:x", "visible:b", "hidden:y"];
  const merged = mergeVisibleOrder(complete, ["visible:b", "visible:a"]);
  // The two visible rows swap; the archived rows never move.
  assert.deepEqual(merged, ["visible:b", "hidden:x", "visible:a", "hidden:y"]);
  assert.equal(new Set(merged).size, merged.length);
  assert.deepEqual([...merged].sort(), [...complete].sort());
});

test("mergeVisibleOrder drops unknown keys from its slots and appends genuinely new ones", () => {
  assert.deepEqual(mergeVisibleOrder(["a", "b"], ["b", "gone", "a"]), ["b", "a", "gone"]);
  assert.deepEqual(mergeVisibleOrder([], []), []);
});

test("keyboard move clamps at both ends and leaves an unknown key alone", () => {
  assert.deepEqual(moveKey(["a", "b", "c"], "c", -1), ["a", "c", "b"]);
  assert.deepEqual(moveKey(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moveKey(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.deepEqual(moveKey(["a", "b", "c"], "missing", 1), ["a", "b", "c"]);
});

test("drag insert places the row before or after its target without duplicating it", () => {
  assert.deepEqual(insertKey(["a", "b", "c"], "a", "c"), ["b", "a", "c"]);
  assert.deepEqual(insertKey(["a", "b", "c"], "a", "c", true), ["b", "c", "a"]);
  assert.deepEqual(insertKey(["a", "b", "c"], "c", "a"), ["c", "a", "b"]);
  assert.deepEqual(insertKey(["a", "b", "c"], "a", "missing"), ["a", "b", "c"]);
});
