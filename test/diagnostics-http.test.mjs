import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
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
