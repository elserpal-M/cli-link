import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";

test("recovery discovery is read-only and batch controls require the panel token and exact project", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-recovery-http-")), calls = [], desktopCalls = [];
  const options = { root, project: "default", terminalService: {}, desktopWakeService: { monitor: () => ({ close() {} }),
    configureRecovery: async (_root, input) => { desktopCalls.push(input); return { revision: 5 }; } },
    updateService: { getStatus: () => ({ configured: false }), close() {} },
    listChannels: async () => [{id:"limited",name:"Limited",agentType:"codex"}],
    recoveryService: { list: async (_root, input) => ({ ...input, sessions: [], sources: [] }),
      configure: async (_root, input) => { calls.push(input); return { results: [{ id: "fixture", ok: true }] }; } } };
  const servers = [createDashboard(options), createDashboard({ ...options, readOnly: true })];
  t.after(async () => { for (const server of servers) await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  for (const server of servers) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const [url, readOnly] = servers.map(server => `http://127.0.0.1:${server.address().port}`);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const input = { sessionIds: ["fixture"], enabled: true, expectedRevisions: { fixture: null } };
  const post = (base, headers = {}, body = input, route = "/api/recovery-sessions") => fetch(base + route + "?project=other", { method: "POST",
    headers: { Origin: base, "Content-Type": "application/json", "X-Bridge-Token": token, ...headers }, body: JSON.stringify(body) });
  assert.equal((await (await fetch(url + "/api/recovery-sessions?project=other&query=term")).json()).project, "other");
  const scoped = await (await fetch(url + "/api/recovery-sessions?project=other&query=term&client=codex-desktop")).json();
  assert.deepEqual([scoped.project, scoped.query, scoped.client], ["other", "term", "codex-desktop"]);
  assert.equal(calls.length, 0);
  assert.equal((await post(url, { "X-Bridge-Token": "missing" })).status, 403);
  assert.equal((await post(url, { Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await post(readOnly)).status, 403);
  assert.equal((await post(url, {}, { ...input, context: { serverPath: "untrusted" } })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal((await post(url)).status, 200); assert.equal(calls.length, 1); assert.equal(calls[0].project, "other");
  assert.equal((await post(url, {}, { ...input, resumeGoal: false })).status, 200);
  assert.equal(calls[1].resumeGoal, false, "the shared endpoint forwards an explicit Goal opt-out");
  assert.equal((await post(readOnly, {}, { ...input, resumeGoal: true })).status, 403);
  const reconnect = { ...input, continueNow: true };
  assert.equal((await post(url, {}, reconnect)).status, 200);
  assert.deepEqual(calls[2], { ...reconnect, project: "other" });
  for (const [route, body] of [["/api/recovery-sessions", reconnect],
    ["/api/desktop-recovery", { agentId: "fixture", enabled: true, expectedRevision: 4, continueNow: true, resumeGoal: false }]]) {
    assert.equal((await post(url, { "X-Bridge-Token": "missing" }, body, route)).status, 403);
    assert.equal((await post(url, { Origin: "https://outside.invalid" }, body, route)).status, 403);
    assert.equal((await post(readOnly, {}, body, route)).status, 403);
    assert.equal((await post(url, {}, { ...body, context: { serverPath: "untrusted" } }, route)).status, 400);
  }
  assert.equal(calls.length, 3); assert.equal(desktopCalls.length, 0);
  const desktopInput = { agentId: "fixture", enabled: true, expectedRevision: 4, continueNow: true, resumeGoal: false };
  assert.equal((await post(url, {}, desktopInput, "/api/desktop-recovery")).status, 200);
  assert.deepEqual(desktopCalls, [{ ...desktopInput, project: "other" }]);
  const policy = await (await fetch(url+"/api/recovery-policy")).json(); assert.equal(policy.revision,0);
  const defaults={expectedRevision:0,defaults:{intervalSeconds:180,maxMinutes:30,resumeGoal:false}};
  for (const [base,headers] of [[url,{"X-Bridge-Token":"missing"}],[url,{Origin:"https://outside.invalid"}],[readOnly,{}]])
    assert.equal((await post(base,headers,defaults,"/api/recovery-policy")).status,403);
  assert.equal((await post(url,{},defaults,"/api/recovery-policy")).status,200);
  assert.equal((await post(url,{},defaults,"/api/recovery-policy")).status,409);
  assert.equal((await (await fetch(url+"/api/recovery-policy")).json()).defaults.intervalSeconds,180);
  const rules = { builtin: ["rate_limit"], custom: [{ text: "temporary pool busy", enabled: false }] };
  assert.equal((await post(url, {}, { ...input, errorRules: rules })).status, 200);
  assert.deepEqual(calls.at(-1).errorRules, rules);
  assert.equal((await post(url, {}, { expectedRevision: 1, defaults: { ...defaults.defaults, errorRules: rules } }, "/api/recovery-policy")).status, 200);
  const saved = await (await fetch(url + "/api/recovery-policy")).json();
  assert.equal(saved.errorRulesSupported, true); assert.deepEqual(saved.defaults.errorRules, rules);
  assert.equal((await post(url, {}, { expectedRevision: 2, defaults: { ...defaults.defaults, errorRules: { builtin: ["cyber"], custom: [] } } }, "/api/recovery-policy")).status, 400);
});
