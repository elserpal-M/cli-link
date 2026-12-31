import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { planSharedFallback } from "../src/shared-fallback.mjs";
import { configureRecoveryPolicy, readRecoveryPolicy, effectiveRecoverySettings } from "../src/recovery-policy.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { classifyFailure } from "../src/terminal-activity.mjs";
import { sharedRecoveryFailure, normalizeRecoveryRules } from "../src/recovery-rules.mjs";

const channels = ["a", "b", "c"].map(id => ({ id, name: id, agentType: "codex" }));
const deps = { listChannels: async () => channels };
const defaults = { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true };
const policy = { revision: 1, defaults, rules: [], fallbackChannelKeys: channels.map(c => `codex:${c.id}`) };
const record = { agentType: "codex", channelMode: "shared-fallback", selectedChannelId: "a", runId: "run", runnerCapabilities: ["live_channel"], recoverySettings: { settingsSource: "default" } };
const event = { id: "one", episodeStartedAt: "2026-11-30T00:00:00Z", at: "2026-11-30T00:00:01Z" };
const plan = (r, p = policy, e = event) => planSharedFallback(r, p, effectiveRecoverySettings(r.recoverySettings, p, channels.find(c => c.id === r.selectedChannelId)), e, deps);

test("shared list is ordered, revision checked and survives unrelated guard edits", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "shared-fallback-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = await configureRecoveryPolicy(root, { expectedRevision: 0, fallbackChannelKeys: ["codex:c", "codex:a"] }, deps);
  assert.deepEqual(saved.fallbackChannelKeys, ["codex:c", "codex:a"]);
  await configureRecoveryPolicy(root, { expectedRevision: 1, defaults: { intervalSeconds: 10 } });
  assert.deepEqual((await readRecoveryPolicy(root)).fallbackChannelKeys, saved.fallbackChannelKeys);
  await assert.rejects(configureRecoveryPolicy(root, { expectedRevision: 1, fallbackChannelKeys: [] }, deps), { code: "recovery_policy_conflict" });
  for (const keys of [["codex:missing"], ["codex:a", "codex:a"], ["antigravity:a"], ["codex:ccs-routing:codex"], ["codex:magpie:a"]])
    await assert.rejects(configureRecoveryPolicy(root, { expectedRevision: 2, fallbackChannelKeys: keys }, deps));
  assert.equal((await readRecoveryPolicy(root)).revision, 2);
  const cleared = await configureRecoveryPolicy(root, { expectedRevision: 2, fallbackChannelKeys: [] },
    { listChannels: async () => { throw new Error("catalog offline"); } });
  assert.deepEqual(cleared.fallbackChannelKeys, []);
});

test("one failure consumes one candidate, duplicate sends preserve it, and exhaustion never circles", async () => {
  const r = structuredClone(record), before = structuredClone(r);
  const first = await plan(r); assert.deepEqual(r, before); assert.equal(first.channel.id, "b");
  Object.assign(r, { selectedChannelId: "b", channelFallback: first.state });
  const repeat = await plan(r); assert.equal(repeat.channel.id, "b"); assert.equal(repeat.repeated, true);
  const second = await plan(r, policy, { ...event, id: "two" }); assert.equal(second.channel.id, "c");
  Object.assign(r, { selectedChannelId: "c", channelFallback: second.state });
  assert.equal((await plan(r, policy, { ...event, id: "three" })).code, "shared_fallback_exhausted");
  assert.equal((await plan(r, policy, { ...event, id: "four", episodeStartedAt: "new" })).channel.id, "a");
});

test("editing the one list keeps failed candidates exhausted while admitting new choices", async () => {
  const first = await plan(record), r = { ...record, selectedChannelId: "b", channelFallback: first.state };
  assert.equal((await plan(r, { ...policy, fallbackChannelKeys: ["codex:b", "codex:a"] }, { ...event, id: "two" })).code, "shared_fallback_exhausted");
  assert.equal((await plan(r, { ...policy, fallbackChannelKeys: ["codex:c", "codex:b", "codex:a"] }, { ...event, id: "two" })).channel.id, "c");
  assert.equal(await plan({ ...record, channelMode: "fixed" }), null);
});

test("switching cannot erase the source or destination interval, deadline and error restrictions", async () => {
  const p = { ...policy, rules: [{ id: "slow", enabled: true, channelKeys: ["codex:a"], intervalSeconds: 180, maxMinutes: 30,
    disableGoal: true, errorRules: { builtin: ["rate_limit"], custom: [] } }] };
  const first = await plan(record, p);
  assert.equal(first.effective.intervalSeconds, 180); assert.equal(first.effective.maxMinutes, 30);
  assert.deepEqual(first.effective.errorRules.builtin, ["rate_limit"]);
  const second = await plan({ ...record, selectedChannelId: "b", channelFallback: first.state }, p, { ...event, id: "two" });
  assert.deepEqual(second.effective, first.effective);
  const target = await plan(record, { ...p, rules: [{ ...p.rules[0], channelKeys: ["codex:b"] }] });
  assert.equal(target.effective.intervalSeconds, 180);
});

test("only explicit exhausted balance is eligible in shared mode; fixed billing and refusals stay stopped", () => {
  const all = normalizeRecoveryRules();
  for (const message of ["HTTP 402: insufficient balance", "HTTP 429: insufficient_quota", "HTTP 403: 余额不足"]) {
    for (const failure of [classifyCodexFailure("other", message, all), classifyFailure("billing_error", message, all)]) {
      assert.equal(failure.recovery, "blocked");
      assert.equal(sharedRecoveryFailure(record, failure).recovery, "transient");
      assert.equal(sharedRecoveryFailure({ ...record, channelMode: "fixed" }, failure).recovery, "blocked");
    }
  }
  for (const message of ["HTTP 402 payment required", "HTTP 429 billing_error", "HTTP 401 insufficient_quota",
    "HTTP 403 forbidden insufficient balance", "HTTP 429 account suspended insufficient balance", "HTTP 429 cyber policy insufficient_quota"]) {
    for (const failure of [classifyCodexFailure("other", message, all), classifyFailure("billing_error", message, all)])
      assert.notEqual(sharedRecoveryFailure(record, failure).recovery, "transient", message);
  }
});
