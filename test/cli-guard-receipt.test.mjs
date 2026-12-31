import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from); return source.slice(from, to);
};
function fixture() {
  const record = id => ({ id, project: "fixture", agentType: "codex", revision: 3, nativeSessionId: "session-" + id,
    runId: "run-" + id, recover: false, model: "unchanged", observation: { state: "running" } });
  const cards = ["one", "two"].map(id => ({ record: record(id), rowCopy: {} }));
  const portions = { codex: { records: cards.map(card => card.record), sequence: 0, limit: 20, request: null } };
  const saves = [], reads = [], notes = [], pendingSaves = [], pendingReads = [];
  const context = vm.createContext({ portions, Number, Date, Map, isReadOnly: () => false, t: text => text,
    terminalKey: item => `${item.project}/${item.id}`, recoveryMessages: {},
    rowNote: (element, text) => { element.text = text; notes.push(text); }, paintCard() {}, announce() {}, onSessionsChanged() {},
    paintCreateContext() {}, syncPortionCards() {}, applyOrder() {}, applyFilters() {},
    setRecoverySessions: (input, project) => {
      saves.push({ input, project }); const pending = Promise.withResolvers(); pendingSaves.push(pending); return pending.promise;
    }, request: url => { reads.push(url); const pending = Promise.withResolvers(); pendingReads.push(pending); return pending.promise; },
  });
  vm.runInContext(section("  async function setGuard(", "  function cardMenu(") + "\n"
    + section("  function loadPortion(", "  function loadActivity(")
    + "\nglobalThis.save = setGuard; globalThis.load = loadPortion;", context);
  const reply = (index, overrides = {}) => pendingSaves[index].resolve({ results: [{ id: saves[index].input.sessionIds[0],
    ok: true, enabled: true, revision: 4, ...overrides }] });
  return { context, cards, portions, saves, reads, notes, pendingSaves, pendingReads, reply };
}

test("a confirmed guard receipt updates only its row without loading any window list", async () => {
  const f = fixture(), pending = f.context.save(f.cards[0], true);
  assert.equal(f.cards[0].record.recover, false, "do not show success before a receipt");
  f.reply(0); await pending;
  assert.equal(f.cards[0].record.recover, true); assert.equal(f.cards[0].record.revision, 4);
  assert.equal(f.portions.codex.records[0].revision, 4); assert.equal(f.cards[0].record.model, "unchanged");
  assert.equal(f.cards[1].record.recover, false); assert.equal(f.cards[1].record.revision, 3);
  assert.equal(f.reads.length, 0); assert.equal(f.saves.length, 1);
  assert.equal(f.cards[0].rowCopy.text, "Recovery guard · On");
});

test("separate rows may save concurrently while repeated clicks on one row stay blocked", async () => {
  const f = fixture(), first = f.context.save(f.cards[0], true), second = f.context.save(f.cards[1], true);
  await f.context.save(f.cards[0], false);
  assert.equal(f.saves.length, 2); f.reply(1); await second;
  assert.equal(f.cards[0].guardSaving, true); assert.equal(f.cards[1].guardSaving, false);
  f.reply(0); await first; assert.equal(f.reads.length, 0);
});

test("unknown or malformed receipts reconcile only the affected client and never resubmit a write", async () => {
  for (const outcome of ["error", "missing-revision", "refused"]) {
    const f = fixture(), pending = f.context.save(f.cards[0], true);
    if (outcome === "error") f.pendingSaves[0].reject(new Error("synthetic disconnect"));
    else f.reply(0, outcome === "refused" ? { ok: false, code: "revision_conflict" } : { revision: undefined });
    await pending;
    assert.equal(f.cards[0].record.recover, false); assert.equal(f.saves.length, 1);
    assert.deepEqual(f.reads, ["/api/terminals?scope=all&client=codex&limit=20"]);
    f.pendingReads[0].resolve({ terminals: f.cards.map(card => card.record) }); await f.portions.codex.request;
  }
});

test("an older in-flight list cannot erase a newer successful guard receipt", async () => {
  const f = fixture(), old = structuredClone(f.portions.codex.records), list = f.context.load("codex");
  const save = f.context.save(f.cards[0], true); f.reply(0); await save;
  f.pendingReads[0].resolve({ terminals: old }); await list;
  assert.equal(f.portions.codex.records[0].recover, true); assert.equal(f.portions.codex.records[0].revision, 4);
  assert.equal(f.reads.length, 1);
});

test("an uncertain save starts a fresh read instead of joining a list opened before the write", async () => {
  const f = fixture(), old = structuredClone(f.portions.codex.records), first = f.context.load("codex");
  const save = f.context.save(f.cards[0], true); f.pendingSaves[0].reject(new Error("unconfirmed")); await save;
  assert.equal(f.reads.length, 2);
  const second = f.portions.codex.request;
  f.pendingReads[1].resolve({ terminals: [{ ...old[0], revision: 4, recover: true }, old[1]] }); await second;
  f.pendingReads[0].resolve({ terminals: old }); await first;
  assert.equal(f.portions.codex.records[0].recover, true); assert.equal(f.portions.codex.records[0].revision, 4);
  assert.equal(f.portions.codex.request, null); assert.equal(f.saves.length, 1);
});

test("a delayed saved receipt cannot overwrite a replacement run already observed by the card", async () => {
  const f = fixture(), save = f.context.save(f.cards[0], true);
  const replacement = { ...f.cards[0].record, revision: 6, runId: "replacement", nativeSessionId: "new-session", recover: false };
  f.cards[0].record = replacement; f.portions.codex.records[0] = replacement;
  f.reply(0); await save;
  assert.equal(f.cards[0].record, replacement); assert.equal(f.portions.codex.records[0], replacement);
  assert.equal(f.reads.length, 0);
});
