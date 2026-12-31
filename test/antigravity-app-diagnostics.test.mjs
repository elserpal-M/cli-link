import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { temporaryDirectory } from "./support/temporary-directory.mjs";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, readdir, stat } from "node:fs/promises";
import { getAntigravityAppDiagnostics } from "../src/antigravity-app.mjs";
import { createDashboard } from "../src/dashboard.mjs";

const at = "2026-11-29T00:00:00.000Z", now = Date.parse(at);
async function fixture() {
  const root = await temporaryDirectory("app-diagnostics-");
  const input = { project: "app", conversationId: randomUUID() };
  const agentId = "agy-app-" + input.conversationId, base = path.join(root, ".runtime", "antigravity-app");
  const file = path.join(base, input.project, agentId + ".json"), service = path.join(base, "service.json");
  const raw = { ...input, agentId, enabled: true, recover: true,
    lifecycle: { state: "available", runState: "RUN_STATE_IDLE", checkedAt: at },
    recovery: { state: "waiting", firstFailureAt: at, failureAt: at, nextAttemptAt: "2026-11-29T00:03:00.000Z", attempts: 2, failure: { category: "rate_limit" } },
    delivery: { state: "sent", at, via: "recovery" }, revision: 8 };
  await mkdir(path.dirname(file), { recursive: true });
  const save = () => writeFile(file, JSON.stringify(raw));
  await save(); await writeFile(service, JSON.stringify({ checkedAt: at }));
  return { root, input, base, file, service, raw, save,
    read: (extra = {}) => getAntigravityAppDiagnostics(root, input, { now: () => now, ...extra }) };
}
async function tree(root) {
  const result = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else { const info = await stat(file); result.push({ file, bytes: await readFile(file, "utf8"), mtime: info.mtimeMs }); }
    }
  }
  await visit(root); return result.sort((a, b) => a.file.localeCompare(b.file));
}

test("App diagnostics read the exact saved receipts without native calls, writes, or private text", async () => {
  const f = await fixture();
  f.raw.credentials = { token: "PRIVATE_TOKEN" }; f.raw.recovery.error = "PRIVATE_ERROR";
  f.raw.recovery.failure.body = "PRIVATE_BODY";
  f.raw.delivery.events = ["PRIVATE_TASK"]; f.raw.deliveries = { old: { body: "PRIVATE_MESSAGE" } };
  await f.save();
  await writeFile(path.join(path.dirname(f.file), "agy-app-" + randomUUID() + ".json"), "invalid other binding");
  const before = await tree(f.root);
  let nativeCalls = 0;
  const result = await f.read({ client: new Proxy({}, { get() { nativeCalls++; throw Error("native call forbidden"); } }) });
  assert.equal(result.conversationId, f.input.conversationId); assert.equal(result.connected, true);
  assert.deepEqual(result.service, { recent: true, checkedAt: at });
  assert.equal(result.native.runState, "RUN_STATE_IDLE");
  assert.equal(result.recovery.category, "rate_limit"); assert.equal(result.recovery.attempts, 2);
  assert.deepEqual(result.delivery, { state: "sent", at, kind: "recovery" });
  assert.equal(nativeCalls, 0); assert.deepEqual(await tree(f.root), before);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|credentials|deliveries|events|failure"/);
});

test("diagnostics reject missing, mismatched and invalid targets instead of selecting another binding", async () => {
  const f = await fixture();
  for (const input of [{ ...f.input, project: "../escape" }, { ...f.input, conversationId: "../escape" }])
    await assert.rejects(getAntigravityAppDiagnostics(f.root, input), { code: "invalid_antigravity_connection" });
  await assert.rejects(getAntigravityAppDiagnostics(f.root, { ...f.input, project: "other" }), { code: "antigravity_connection_unavailable" });
  f.raw.conversationId = randomUUID(); await f.save();
  await assert.rejects(f.read(), { code: "antigravity_connection_unavailable" });
});

test("diagnostics reflect the current default or window policy without exposing custom error text", async () => {
  const f = await fixture(); f.raw.recoverySettings = { settingsSource: "default" }; await f.save();
  const file = path.join(f.root, ".runtime", "recovery-policy.json");
  const policy = { schemaVersion: 1, revision: 1, defaults: { intervalSeconds: 60, maxMinutes: 20, resumeGoal: true }, rules: [] };
  await writeFile(file, JSON.stringify(policy));
  const first = await f.read(); assert.equal(first.recovery.settingsSource, "default");
  assert.deepEqual(first.recovery.effectiveSettings, { intervalSeconds: 60, maxMinutes: 20 });
  policy.defaults.intervalSeconds = 180; await writeFile(file, JSON.stringify(policy));
  assert.equal((await f.read()).recovery.effectiveSettings.intervalSeconds, 180);
  f.raw.recoverySettings = { settingsSource: "custom", intervalSeconds: 10, maxMinutes: 0, retryableErrors: ["PRIVATE_CUSTOM"] };
  await f.save(); const custom = await f.read(); assert.equal(custom.recovery.settingsSource, "custom");
  assert.deepEqual(custom.recovery.effectiveSettings, { intervalSeconds: 10, maxMinutes: 0 });
  assert.doesNotMatch(JSON.stringify(custom), /PRIVATE/);
});

test("service heartbeat ages never imply that a particular App chat is running", async () => {
  const f = await fixture();
  for (const [age, recent] of [[0, true], [44999, true], [45000, false], [600000, false], [-1, false]]) {
    await writeFile(f.service, JSON.stringify({ checkedAt: new Date(now - age).toISOString() }));
    const value = await f.read(); assert.equal(value.service.recent, recent);
    assert.equal(value.native.runState, "RUN_STATE_IDLE");
  }
  await writeFile(f.service, JSON.stringify({ checkedAt: "PRIVATE_TIME" }));
  assert.deepEqual((await f.read()).service, { recent: false, checkedAt: null });
});

test("only explicit policy codes describe a policy refusal; unknown fields remain unavailable", async () => {
  const f = await fixture();
  f.raw.recovery = { state: "stopped", code: "blocked" };
  for (const policyCode of ["cyber_policy", "misalignment_policy", "content_filter", "safety_policy", "policy_violation", "PRIVATE_REASON", undefined]) {
    f.raw.nativeActivity = { policyCode }; await f.save();
    assert.equal((await f.read()).recovery.policyCode, policyCode === "PRIVATE_REASON" || !policyCode ? null : policyCode);
  }
  f.raw.recovery = { state: "watching", code: "PRIVATE_REASON", attempts: -1, failureAt: "PRIVATE_TIME" };
  f.raw.nativeActivity = { policyCode: "cyber_policy" };
  f.raw.lifecycle = { state: "PRIVATE_STATE", runState: "PRIVATE_STATE", checkedAt: "PRIVATE_TIME" };
  await f.save(); const result = await f.read();
  assert.equal(result.recovery.policyCode, null); assert.equal(result.recovery.attempts, null);
  assert.deepEqual(result.native, { state: null, runState: null, checkedAt: null });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("uncertain, in-turn and recovery delivery receipts retain their distinct meanings", async () => {
  const f = await fixture();
  for (const [via, kind] of [["recovery", "recovery"], ["hook", "in_turn"], [undefined, "notification"]]) {
    for (const state of ["sending", "sent", "uncertain"]) {
      f.raw.delivery = { state, via, at }; await f.save();
      assert.deepEqual((await f.read()).delivery, { state, at, kind });
    }
  }
  delete f.raw.delivery; f.raw.recover = false; await f.save();
  assert.equal((await f.read()).delivery, null); assert.equal((await f.read()).recovery.enabled, false);
});

test("read-only panel serves scoped diagnostics and rejects cross-origin and write requests", async t => {
  const f = await fixture();
  const server = createDashboard({ root: f.root, project: f.input.project, readOnly: true,
    desktopWakeService: { monitor: () => null }, terminalService: { monitor: () => null }, diagnosticsService: {}, scheduleService: {},
    updateService: { getStatus: () => ({ configured: false }), close: async () => {} } });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`, query = new URLSearchParams(f.input);
  const url = `${base}/api/antigravity-app/diagnostics?${query}`, before = await tree(f.root);
  const response = await fetch(url); assert.equal(response.status, 200);
  assert.equal((await response.json()).conversationId, f.input.conversationId);
  assert.equal((await fetch(url, { headers: { Origin: "https://outside.invalid" } })).status, 403);
  assert.equal((await fetch(url, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await fetch(url, { method: "POST" })).status, 405);
  assert.equal((await fetch(url + "&file=elsewhere")).status, 400);
  assert.equal((await fetch(base + "/api/antigravity-app/diagnostics?project=../bad&conversationId=" + f.input.conversationId)).status, 400);
  assert.equal((await fetch(base + "/api/antigravity-app/diagnostics?project=other&conversationId=" + f.input.conversationId)).status, 409);
  const script = await fetch(base + "/app-diagnostics.js"); assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);
  assert.deepEqual(await tree(f.root), before);
});
