import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";

const id = "11111111-2222-4333-8444-555555555555";
const version = "a".repeat(64);
const contact = { state: "legacy_link", enabled: true, version, canConfigure: true, code: null };
const body = { requestId: "native-contact-fixture", expectedRevision: 1, expectedNativeSessionId: null,
  expectedRunId: null, expectedNativeContactVersion: version, enabled: true };

async function fixture(context, { readOnly = false, service = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-native-contact-http-"));
  const project = "native-contact-http";
  const terminal = { id, project, agentType: "claude", revision: 1, nativeSessionId: null, runId: null,
    observation: { state: "idle" }, nativeContact: { ...contact, privateDirectory: "private-synthetic-directory", entries: ["private-synthetic-entry"], secret: "private-synthetic-secret" },
    homeDirectory: "private-synthetic-home", requests: [{ privateIntent: "private-synthetic-intent" }] };
  const calls = [];
  const terminalService = { list: async () => ({ project, terminals: [terminal] }),
    "native-contact": async (store, input) => {
      assert.equal(store, root);
      calls.push(input);
      return { terminal, action: "native_contact_enabled", duplicate: false };
    },
    create: async (store, input) => {
      assert.equal(store, root);
      calls.push(input);
      return { terminal, action: "created", duplicate: false };
    }, ...service };
  const server = createDashboard({ root, project, readOnly, terminalService, listChannels: async () => [],
    desktopWakeService: { list: async () => [], monitor: () => ({ close() {} }) },
    diagnosticsService: {}, scheduleService: {},
    updateService: { getStatus: () => ({ configured: false }), close() {} } });
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("bridge-native-contact-http-"));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const token = (await (await fetch(url + "/api/session")).json()).controlToken;
  const post = (input, { headers = {}, route = "/api/terminals/" + id + "/native-contact" } = {}) => fetch(url + route, {
    method: "POST", headers: Object.fromEntries(Object.entries({ Origin: url, "X-Bridge-Token": token,
      "Content-Type": "application/json", ...headers }).filter(([, value]) => value !== null)), body: JSON.stringify(input),
  });
  return { root, project, url, token, post, calls, terminal, terminalService };
}

test("native-contact HTTP uses existing local authentication, origin, JSON and read-only controls", async context => {
  const item = await fixture(context);
  assert.equal((await item.post(body, { headers: { "X-Bridge-Token": null } })).status, 403);
  assert.equal((await item.post(body, { headers: { Origin: "https://outside.invalid" } })).status, 403);
  assert.equal((await item.post(body, { headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal(item.calls.length, 0);
  const readOnly = await fixture(context, { readOnly: true });
  assert.equal((await readOnly.post(body)).status, 403);
  assert.equal(readOnly.calls.length, 0);
  const response = await item.post(body);
  assert.equal(response.status, 202);
  assert.deepEqual(item.calls, [{ ...body, project: item.project, terminalId: id }]);
  const result = await response.json();
  assert.equal(result.action, "native_contact_enabled");
  assert.equal(result.duplicate, false);
  assert.deepEqual(result.terminal.nativeContact, contact);
  assert.ok(!JSON.stringify(result).includes("private-synthetic"));
});

test("native-contact HTTP requires both nullable identities, a strict version and an explicit boolean", async context => {
  const item = await fixture(context);
  const invalid = [{ ...body, enabled: "true" }, { ...body, expectedNativeContactVersion: "not-a-version" },
    { ...body, expectedNativeSessionId: "not-a-session" }, { ...body, expectedRunId: false },
    { ...body, sessionsPath: "private-synthetic-path" }, { ...body, applyToRunning: true },
    { ...body, expectedRevision: 0 }];
  for (const field of ["expectedNativeSessionId", "expectedRunId", "expectedNativeContactVersion", "enabled"]) {
    const incomplete = { ...body };
    delete incomplete[field];
    invalid.push(incomplete);
  }
  for (const request of invalid) {
    const response = await item.post(request);
    assert.equal(response.status, 400);
  }
  assert.equal(item.calls.length, 0);
});

test("native-contact success, duplicate and public snapshots expose only the five contract fields", async context => {
  const item = await fixture(context);
  for (const endpoint of ["/api/terminals", "/api/snapshot"]) {
    const response = await fetch(item.url + endpoint);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.deepEqual(result.terminals[0].nativeContact, contact);
    assert.ok(!JSON.stringify(result).includes("private-synthetic"));
  }
  item.terminalService["native-contact"] = async () => ({ terminal: item.terminal, action: "native_contact_disabled", duplicate: true });
  const response = await item.post({ ...body, enabled: false });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.duplicate, true);
  assert.equal(result.action, "native_contact_disabled");
  assert.deepEqual(result.terminal.nativeContact, contact);
});

test("native-contact safety errors retain stable codes without exposing raw filesystem details", async context => {
  let errorCode;
  const item = await fixture(context, { service: { "native-contact": async () => { throw Object.assign(new Error("private-synthetic-path and content"), { code: errorCode }); } } });
  for (const suffix of ["unsupported", "identity_conflict", "version_conflict", "path_conflict", "directory_not_empty",
    "link_conflict", "unavailable", "operation_failed", "operation_unconfirmed"]) {
    errorCode = "native_contact_" + suffix;
    const response = await item.post(body);
    assert.equal(response.status, 409);
    const result = await response.json();
    assert.equal(result.errorCode, errorCode);
    assert.ok(!JSON.stringify(result).includes("private-synthetic"));
  }
  for (const [code, alias] of [["revision_conflict", "terminal_revision_conflict"], ["request_conflict", "terminal_request_conflict"], ["terminal_busy", "terminal_running"]]) {
    errorCode = code;
    const response = await item.post(body);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, alias);
  }
});

test("deferred creation is an explicit authenticated HTTP choice and unknown native-contact settings are rejected", async context => {
  const item = await fixture(context);
  const create = { requestId: "deferred-http-create", cwd: item.root, agentType: "claude", deferOpen: true };
  const response = await item.post(create, { route: "/api/terminals" });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).action, "created");
  assert.deepEqual(item.calls[0], { ...create, project: item.project });
  assert.equal((await item.post({ ...create, deferOpen: "true" }, { route: "/api/terminals" })).status, 400);
  assert.equal((await item.post({ ...create, nativeContact: true }, { route: "/api/terminals" })).status, 400);
  assert.equal(item.calls.length, 1);
});
