import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";

test("diagnostic discovery is read-only; mutations, connection access and channel copies require local control authorization", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-diagnostics-http-")), calls = [], id = randomUUID();
  const options = { root, project: "default", terminalService: { diagnostics: async (_root, input) => ({ ...input, state: "off", records: [] }) },
    desktopWakeService: { monitor: () => ({ close() {} }) }, updateService: { getStatus: () => ({ configured: false }), close() {} },
    diagnosticsService: {
      list: async (_root, input) => ({ ...input, windows: [], services: [], channels: [] }),
      read: async (_root, input) => ({ ...input, revision: 1, state: "running", records: [] }),
      configure: async (_root, input) => { calls.push(input); return { revision: 1, enabledThreads: input.threadIds }; },
      action: async (_root, input) => { calls.push(input);
        if (input.action === "failure") throw Object.assign(new Error("PRIVATE_DATABASE_ERROR"), { code: "PRIVATE_ERROR_CODE" });
        return { state: "running" }; },
    } };
  const servers = [createDashboard(options), createDashboard({ ...options, readOnly: true })];
  t.after(async () => { for (const server of servers) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  for (const server of servers) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const [url, readonly] = servers.map(server => "http://127.0.0.1:" + server.address().port);
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const base = "/api/channel-diagnostics/desktop";
  const post = (endpoint, body, { origin = url, headers = {} } = {}) => fetch(origin + endpoint, { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": token, ...headers }, body: JSON.stringify(body) });
  assert.equal((await (await fetch(url + base + "?query=fixture")).json()).query, "fixture");
  assert.equal((await (await fetch(url + base + "?servicesOnly=true")).json()).servicesOnly, true);
  assert.equal((await fetch(url + base + "?servicesOnly=maybe")).status, 400);
  assert.equal((await (await fetch(url + base + "/" + id)).json()).serviceId, id);
  const scoped = await (await fetch(url + base + "/" + id + "?threadId=" + id)).json();
  assert.equal(scoped.threadId, id);
  assert.equal(scoped.serviceId, id);
  assert.equal((await (await fetch(url + "/api/terminals/" + id + "/diagnostics?project=other")).json()).project, "other");
  assert.equal((await fetch(url + "/channel-diagnostics.js")).status, 200);
  for (const name of ["codex-relay-rules", "recovery-errors"]) {
    const path = "/" + name + (name === "codex-relay-rules" ? ".js" : ".mjs");
    const module = await fetch(url + path);
    assert.match(module.headers.get("content-type"), /javascript/);
    assert.equal(await module.text(), await readFile(new URL("../src/" + name + ".mjs", import.meta.url), "utf8"));
    assert.equal((await fetch(url + path, { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
  }
  assert.equal((await fetch(url + "/src/codex-relay-rules.mjs")).status, 404);
  assert.equal((await fetch(url + "/codex-handoff-pipeline.mjs")).status, 404);
  assert.equal(calls.length, 0, "GET requests never create services or copy channels");
  const input = { channelId: "fixture", threadIds: [id], enabled: true, expectedRevision: 0, requestId: "fixture-request" };
  for (const [endpoint, body] of [[base, input], [base + "/" + id, { action: "copy" }], [base + "/" + id, { action: "connection" }]]) {
    assert.equal((await post(endpoint, body, { headers: { "X-Bridge-Token": "wrong" } })).status, 403);
    assert.equal((await post(endpoint, body, { headers: { Origin: "https://outside.invalid" } })).status, 403);
    assert.equal((await post(endpoint, body, { origin: readonly })).status, 403);
    assert.equal((await post(endpoint, { ...body, root: "untrusted" })).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await post(base + "?project=other", input)).status, 200); assert.equal(calls[0].project, "other");
  assert.equal((await post(base + "/" + id, { action: "connection" })).status, 200); assert.equal(calls[1].serviceId, id);
  const failed = await post(base + "/" + id, { action: "failure" });
  assert.equal(failed.status, 409); assert.doesNotMatch(await failed.text(), /PRIVATE_/);
  assert.equal((await fetch(url + "/api/terminals/" + id + "/diagnostics?project=..%2Foutside")).status, 400);
});

test("an explicit handoff read requires local control and the displayed window, without invalidating dashboard reads", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-handoff-check-"));
  const id = randomUUID(), calls = [];
  const input = { project: "other", expectedRunId: randomUUID(), expectedSessionId: randomUUID() };
  let result = { eligible: true, reason: "turn_threshold", request: input, evidence: { message: "PRIVATE_MESSAGE" },
    thresholds: { maxTurns: 5, id }, metrics: { reason: null, turns: 7, turnsConfidence: "verified", lastInputTokens: 21000, source: "PRIVATE_PATH" } };
  const options = { root, project: "default", desktopWakeService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus: () => ({ configured: false }), close() {} },
    terminalService: {
      diagnostics: async () => ({ records: [], state: "off" }),
      handoffCheck: async (directory, target) => {
        calls.push({ directory, target, controls: server.activeControls() });
        if (result instanceof Error) throw result;
        return result;
      },
    } };
  const server = createDashboard(options), readOnly = createDashboard({ ...options, readOnly: true });
  t.after(async () => {
    for (const item of [server, readOnly]) await new Promise(resolve => { item.close(resolve); item.closeAllConnections(); });
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  for (const item of [server, readOnly]) await new Promise(resolve => item.listen(0, "127.0.0.1", resolve));
  const [url, locked] = [server, readOnly].map(item => "http://127.0.0.1:" + item.address().port);
  const route = "/api/terminals/" + id, endpoint = route + "/handoff-check";
  const { controlToken } = await (await fetch(url + "/api/session")).json();
  const post = (body, headers = {}, origin = url, query = "") => fetch(origin + endpoint + query, { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": controlToken, ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(url + route + "/diagnostics?project=other")).status, 200);
  assert.equal((await fetch(url + endpoint)).status, 405);
  assert.equal((await post(input, {}, locked)).status, 403);
  assert.equal((await post(input, { "X-Bridge-Token": "" })).status, 403);
  assert.equal((await post(input, { Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await post(input, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await post(input, {}, url, "?project=default")).status, 400);
  for (const body of [{}, { ...input, project: "../other" }, { ...input, root }, { ...input, expectedRunId: undefined },
    { ...input, expectedSessionId: undefined }, { ...input, handoffSettings: {} }])
    assert.equal((await post(body)).status, 400);
  assert.equal(calls.length, 0);
  const first = await post(input);
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { eligible: true, reason: "turn_threshold", thresholds: { maxTurns: 5, maxInputTokens: null },
    metrics: { turns: 7, turnsConfidence: "verified", lastInputTokens: 21000, reason: null } });
  assert.deepEqual(calls, [{ directory: root, controls: 0, target: { ...input, terminalId: id } }]);
  assert.equal(server.activeControls(), 0);
  for (const confidence of ["estimated", "incomplete", "PRIVATE_VALUE", undefined]) {
    result = { eligible: true, reason: "turn_threshold", metrics: { turns: 999, turnsConfidence: confidence, reason: null } };
    const projection = await (await post(input)).json();
    assert.equal(projection.eligible, false);
    assert.equal(projection.metrics.turns, confidence === "estimated" ? 999 : null);
    assert.doesNotMatch(JSON.stringify(projection), /PRIVATE/);
  }
  result = { eligible: true, reason: "PRIVATE_REASON", metrics: { turns: { id }, reason: "PRIVATE_ERROR" } };
  const unknown = await (await post(input)).json();
  assert.equal(unknown.eligible, false);
  assert.equal(unknown.metrics.turns, null);
  assert.doesNotMatch(JSON.stringify(unknown), /PRIVATE/);
  for (const [code, status] of [["invalid_request", 400], ["terminal_changed", 409], ["terminal_not_found", 404], ["PRIVATE_CODE", 503]]) {
    result = Object.assign(new Error("PRIVATE_ERROR"), { code, status: 400 });
    const response = await post(input);
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /PRIVATE/);
  }
  assert.equal(server.activeControls(), 0);
});
