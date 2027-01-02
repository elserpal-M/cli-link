import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createCodexRelayJournal } from "../src/codex-relay-journal.mjs";

const identity = { relayId: "relay-one", sourceTurnId: "turn-one" };
const stages = ["claimed", "submitting", "waking", "waiting"];
const outcomes = ["confirmed", "not_sent", "unknown"];
const invalidStep = { code: "invalid_relay_transition" };
const corrupt = { code: "corrupt_relay_journal" };

async function fixture(t) {
  const parent = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(parent, "cli-link-relay-"));
  t.after(async () => {
    const target = await realpath(root);
    assert.equal(path.dirname(target), parent);
    assert.equal(target, root);
    await rm(target, { recursive: true, force: true });
  });
  return { root, directory: path.join(root, ".relay"), journal: createCodexRelayJournal(root) };
}

async function toWaiting(journal, input = identity) {
  assert.equal((await journal.claim(input)).claimed, true);
  for (const state of stages.slice(1)) await journal.transition(input.relayId, state);
}

test("persists each step and all three terminal outcomes across fresh journal instances", async t => {
  const { root, directory, journal } = await fixture(t);
  assert.deepEqual(await journal.recover(), []);
  assert.equal(await journal.get(identity.relayId), null);
  for (const outcome of outcomes) {
    const input = { relayId: `relay-${outcome}`, sourceTurnId: `turn-${outcome}` };
    const { claimed, receipt } = await journal.claim({ ...input, ignored: "not persisted" });
    assert.equal(claimed, true);
    assert.deepEqual(receipt, { ...input, state: "claimed", updatedAt: receipt.updatedAt });
    assert.ok(Number.isFinite(Date.parse(receipt.updatedAt)));
    for (const state of [...stages.slice(1), outcome]) {
      const next = await journal.transition(input.relayId, state);
      assert.deepEqual(next, { ...input, state, updatedAt: next.updatedAt });
      assert.deepEqual(await createCodexRelayJournal(root).get(input.relayId), next);
    }
    const final = await journal.get(input.relayId);
    for (const state of [...outcomes, ...stages]) await assert.rejects(journal.transition(input.relayId, state), invalidStep);
    assert.deepEqual(await journal.get(input.relayId), final);
    assert.deepEqual(await journal.claim(input), { claimed: false, receipt: final });
  }
  assert.equal((await readdir(directory)).length, 15);
  const recovered = await createCodexRelayJournal(root).recover();
  assert.deepEqual(recovered.map(item => item.outcome), outcomes);
  assert.deepEqual(recovered.map(item => item.needsReview), [false, false, true]);
});

test("the optional task key belongs to the first slot and survives cold replay without reassignment", async t => {
  const { journal, directory, root } = await fixture(t);
  const taskKey = "a".repeat(64);
  await assert.rejects(journal.claim({ ...identity, taskKey: "arbitrary text" }), { code: "invalid_relay_id" });
  await toWaiting(journal, { ...identity, taskKey });
  const fresh = createCodexRelayJournal(root);
  assert.equal((await fresh.get(identity.relayId)).taskKey, taskKey);
  assert.equal((await fresh.recover())[0].taskKey, taskKey);
  const file = path.join(directory, "2", "receipt.json");
  const slot = JSON.parse(await readFile(file, "utf8"));
  assert.equal(slot.taskKey, undefined);
  await writeFile(file, JSON.stringify({ ...slot, taskKey: "b".repeat(64) }));
  await assert.rejects(fresh.recover(), corrupt);
});

test("rejects skipping, repeating, reversing or inventing states without changing the receipt", async t => {
  const { journal, directory } = await fixture(t);
  const id = identity.relayId;
  await assert.rejects(journal.transition(id, "submitting"), { code: "relay_not_found" });
  await journal.claim(identity);
  for (const [i, state] of stages.entries()) {
    const before = await journal.get(id);
    assert.equal(before.state, state);
    const allowed = state === "waiting" ? outcomes : [stages[i + 1]];
    for (const next of [...stages, ...outcomes, "sent", undefined, null]) {
      if (!allowed.includes(next)) await assert.rejects(journal.transition(id, next), invalidStep);
    }
    assert.deepEqual(await journal.get(id), before);
    assert.equal((await readdir(directory)).length, i + 1);
    if (stages[i + 1]) await journal.transition(id, stages[i + 1]);
  }
});

test("both identities survive restart; a relay ID cannot be reassigned to another turn", async t => {
  const { root, journal } = await fixture(t);
  const first = await journal.claim(identity);
  const restarted = createCodexRelayJournal(root);
  assert.deepEqual(await restarted.claim(identity), { claimed: false, receipt: first.receipt });
  const next = await restarted.transition(identity.relayId, "submitting");
  assert.deepEqual(await journal.claim({ ...identity, relayId: "another" }), { claimed: false, receipt: next });
  assert.equal(await journal.get("another"), null);
  await assert.rejects(restarted.claim({ ...identity, sourceTurnId: "another" }), { code: "relay_id_conflict" });
  assert.equal((await journal.recover()).length, 1);
});

test("rejects missing, oversized and path-like identifiers before writing", async t => {
  const { root, journal } = await fixture(t);
  const error = { code: "invalid_relay_id" };
  await assert.rejects(journal.claim(), error);
  for (const bad of [null, undefined, "", " ", "../path", "bad\\path", "a".repeat(129), 123, {}]) {
    await assert.rejects(journal.claim({ ...identity, relayId: bad }), error);
    await assert.rejects(journal.claim({ ...identity, sourceTurnId: bad }), error);
    await assert.rejects(journal.transition(bad, "submitting"), error);
    await assert.rejects(journal.get(bad), error);
  }
  assert.deepEqual(await readdir(root), []);
});

test("cold recovery classifies only a pre-submit claim as safely unsent and never advances or retries", async t => {
  const { root, journal } = await fixture(t);
  await journal.claim(identity);
  for (const state of stages) {
    if (state !== "claimed") await journal.transition(identity.relayId, state);
    const receipt = await journal.get(identity.relayId);
    const restarted = createCodexRelayJournal(root);
    const expected = { ...receipt, outcome: state === "claimed" ? "not_sent" : "unknown", needsReview: state !== "claimed" };
    assert.deepEqual(await restarted.recover(), [expected]);
    assert.deepEqual(await restarted.recover(), [expected]);
    assert.deepEqual(await restarted.claim(identity), { claimed: false, receipt });
    assert.deepEqual(await restarted.get(identity.relayId), receipt);
  }
});

test("concurrent claims on one turn elect one writer and leave no partial publications", async t => {
  const { root, directory, journal } = await fixture(t);
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    createCodexRelayJournal(root).claim({ ...identity, relayId: `relay-${i}` })));
  const winners = results.filter(result => result.claimed);
  assert.equal(winners.length, 1);
  for (const { receipt } of results) assert.deepEqual(receipt, winners[0].receipt);
  assert.deepEqual(await readdir(directory), ["1"]);
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, "1", "receipt.json"), "utf8")), winners[0].receipt);
  assert.equal((await journal.recover()).length, 1);
});

test("concurrent sessions on one claim can reserve only once even when the turns differ", async t => {
  const { journal, root } = await fixture(t);
  const taskKey = "1".repeat(64);
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
    createCodexRelayJournal(root).claim({ relayId: "request-" + index, sourceTurnId: "turn-" + index, taskKey })));
  assert.equal(results.filter(item => item.claimed).length, 1);
  const [only] = await journal.recover();
  assert.equal(only.taskKey, taskKey);
  assert.ok(results.every(item => item.receipt.relayId === only.relayId));
  for (const state of [...stages.slice(1), "confirmed"]) await journal.transition(only.relayId, state);
  const fresh = createCodexRelayJournal(root);
  assert.equal((await fresh.claim({ ...identity, taskKey })).claimed, false);
  assert.equal((await fresh.claim({ ...identity, taskKey: "2".repeat(64) })).claimed, true);
  assert.equal((await fresh.recover()).length, 2);
});

test("unrelated concurrent claims are retained and competing terminal writes cannot overwrite one another", async t => {
  const { root, journal } = await fixture(t);
  const other = createCodexRelayJournal(root);
  const results = await Promise.all([journal.claim(identity), other.claim({ relayId: "two", sourceTurnId: "turn-two" })]);
  assert.ok(results.every(result => result.claimed));
  assert.equal((await journal.recover()).length, 2);
  await toWaiting(journal, { relayId: "three", sourceTurnId: "turn-three" });
  const writes = await Promise.allSettled(outcomes.map(state => createCodexRelayJournal(root).transition("three", state)));
  const winners = writes.filter(result => result.status === "fulfilled");
  assert.equal(winners.length, 1);
  assert.deepEqual(await other.get("three"), winners[0].value);
  for (const result of writes.filter(result => result.status === "rejected")) assert.equal(result.reason.code, invalidStep.code);
});

test("an interrupted staging write is invisible; a malformed published record blocks further claims", async t => {
  const { root, directory, journal } = await fixture(t);
  const temp = path.join(directory, ".tmp-interrupted");
  await mkdir(temp, { recursive: true });
  await writeFile(path.join(temp, "receipt.json"), "{");
  assert.deepEqual(await journal.recover(), []);
  await journal.claim(identity);
  assert.equal((await journal.get(identity.relayId)).state, "claimed");
  await writeFile(path.join(directory, "1", "receipt.json"), "{");
  await assert.rejects(journal.recover(), corrupt);
  await assert.rejects(journal.transition(identity.relayId, "submitting"), corrupt);
  const restarted = createCodexRelayJournal(root);
  await assert.rejects(restarted.recover(), corrupt);
  await assert.rejects(restarted.claim(identity), corrupt);
  await assert.rejects(restarted.transition(identity.relayId, "submitting"), corrupt);
});

test("replay rejects a gap, an impossible transition, a changed turn or a duplicate identity", async t => {
  const { directory, journal } = await fixture(t);
  const { receipt } = await journal.claim(identity);
  await mkdir(path.join(directory, "3"));
  await assert.rejects(journal.recover(), corrupt);
  await mkdir(path.join(directory, "2"));
  await writeFile(path.join(directory, "3", "receipt.json"), JSON.stringify({ ...receipt, state: "waking" }));
  const second = path.join(directory, "2", "receipt.json");
  for (const changes of [{ state: "confirmed" }, { state: "submitting", sourceTurnId: "other" },
    { state: "claimed", relayId: "other" }, { state: "submitting", updatedAt: "invalid" }]) {
    await writeFile(second, JSON.stringify({ ...receipt, ...changes }));
    await assert.rejects(journal.recover(), corrupt);
  }
  await writeFile(second, JSON.stringify({ ...receipt, state: "submitting" }));
  assert.equal((await journal.get(identity.relayId)).state, "waking");
});

test("overlapping operations on a warm handle cannot grant a second claim or start submission twice", async t => {
  const { journal, root } = await fixture(t);
  await journal.recover();
  const claims = await Promise.all([journal.claim(identity), journal.claim(identity)]);
  assert.equal(claims.filter(item => item.claimed).length, 1);
  const enter = () => journal.transition(identity.relayId, "submitting");
  const attempts = await Promise.allSettled([enter(), enter()]);
  assert.equal(attempts.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(attempts.find(item => item.status === "rejected").reason.code, invalidStep.code);
  const external = createCodexRelayJournal(root);
  await external.transition(identity.relayId, "waking");
  assert.equal((await journal.get(identity.relayId)).state, "waking");
  assert.equal((await journal.claim(identity)).claimed, false);
});
