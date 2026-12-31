import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";
import { removeOwned } from "../src/portable-package.mjs";
import { delay } from "../src/portable-state.mjs";
import { claimTask, createTask, getTask, registerAgent, saveTaskCheckpoint, setAgentStatus } from "../src/workflow.mjs";

async function fixture(t, { readOnly = false, source = false, geminiOnly = false, check } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-portable-http-"));
  const installs = [];
  let stops = 0;
  const portable = source ? null : {
    restarting: false, health: { installationId: "test-install", instanceId: "test-instance", releaseId: "test-release" },
    installer: {
      getStatus: async () => ({ supported: true, phase: "idle", canInstall: true }),
      install: async (version) => { installs.push(version); return { phase: "downloading", targetVersion: version, supported: true, canInstall: false }; },
    },
    stop: () => { stops++; },
  };
  const getStatus = () => ({ currentVersion: "1.0.0", configured: false, status: "not_configured" });
  const server = createDashboard({ root, project: "fixture", readOnly, portable, geminiOnly,
    desktopWakeService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus, check: check ?? (async () => getStatus()), close() {} },
  });
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeIdleConnections(); });
    await removeOwned(os.tmpdir(), root);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port;
  const session = await (await fetch(url + "/api/session")).json();
  const headers = { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
  const post = (route, body = {}, override = {}) => fetch(url + route, { method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body) });
  return { root, url, headers, server, portable, post, installs, stops: () => stops };
}

test("the panel links a standalone manifest with locally served icons", async t => {
  const { url } = await fixture(t);
  const page = await (await fetch(url + "/")).text();
  assert.match(page, /<link rel="manifest" href="\/manifest\.webmanifest"/);
  const response = await fetch(url + "/manifest.webmanifest");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/manifest+json");
  const manifest = await response.json();
  assert.equal(manifest.name, "CLI Link");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.ok(manifest.icons.length);
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\/icon\.(png|svg)$/);
    const asset = await fetch(url + icon.src);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("content-type"), icon.type);
    const bytes = Buffer.from(await asset.arrayBuffer());
    if (icon.type === "image/png") assert.equal(icon.sizes, `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`);
    else assert.equal(icon.sizes, "any");
  }
});

test("only a writable full portable panel can manage the bundled Gemini extension", async t => {
  const route = "/api/portable/gemini";
  const p = await fixture(t);
  const calls = [], revision = "1".repeat(64);
  const status = { action: "status" };
  const check = async panel => (await (await fetch(panel.url + "/api/updates")).json()).geminiExtension;
  assert.equal(await check(p), undefined);
  assert.equal((await p.post(route, status)).status, 404);
  p.portable.geminiExtension = async input => { calls.push(input); return { ready: true, revision }; };
  assert.equal(await check(p), true);
  assert.equal((await fetch(p.url + route)).status, 405);
  assert.equal((await p.post(route, status, { Origin: "https://example.invalid" })).status, 403);
  assert.equal((await p.post(route, status, { "X-Bridge-Token": "" })).status, 403);
  assert.equal((await p.post(route, status, { "Content-Type": "text/plain" })).status, 415);
  for (const body of [{}, { action: "open" }, { ...status, revision }, { action: "prepare" },
    { action: "prepare", revision, path: "other" }, { action: "rollback", revision: [revision] }])
    assert.equal((await p.post(route, body)).status, 400);
  assert.equal((await p.post(route + "?path=other", status)).status, 400);
  const locked = await fixture(t, { readOnly: true });
  locked.portable.geminiExtension = p.portable.geminiExtension;
  assert.equal(await check(locked), undefined);
  assert.equal((await locked.post(route, status)).status, 403);
  const trial = await fixture(t, { geminiOnly: true });
  trial.portable.geminiExtension = p.portable.geminiExtension;
  assert.equal((await trial.post(route, status)).status, 404);
  p.portable.restarting = true;
  assert.equal((await p.post(route, status)).status, 503);
  p.portable.restarting = false;
  assert.deepEqual(calls, []);
  const expected = [status, { action: "prepare", revision }, { action: "rollback", revision }];
  for (const body of expected) assert.equal((await p.post(route, body)).status, 200);
  assert.deepEqual(calls, expected);
  p.portable.geminiExtension = async () => { throw new Error("private path"); };
  const failure = await p.post(route, status);
  assert.equal(failure.status, 503);
  assert.doesNotMatch(await failure.text(), /private path/);
});

test("only fresh explicit confirmation can pause an unavailable external or Desktop claim without dispatch", async context => {
  for (const runtime of ["desktop", "external"]) await context.test(runtime, async subtest => {
    const panel = await fixture(subtest), project = "fixture", taskId = "pending-owner", agentId = "previous";
    await registerAgent(panel.root, { project, agentId, agentType: "codex", runtime });
    const task = await createTask(panel.root, { project, taskId, title: "Interrupted work", goal: "Preserve work", maxAttempts: 1 });
    const claim = await claimTask(panel.root, { project, taskId, expectedRevision: task.revision, agentId });
    const handoff = async () => (await (await fetch(panel.url + "/api/handoff?project=fixture&id=" + taskId)).json()).continuation;
    assert.equal((await handoff()).pauseEvidence, undefined);
    await setAgentStatus(panel.root, { project, agentId, status: "unavailable" });
    const route = "/api/pause-claim?project=fixture";
    const input = { taskId, expectedRevision: claim.revision, confirmStopped: true, evidence: (await handoff()).pauseEvidence };
    assert.match(input.evidence, /^[a-f0-9]{64}$/);
    assert.equal((await panel.post(route, { ...input, confirmStopped: false })).status, 400);
    assert.equal((await panel.post(route, { ...input, status: "completed" })).status, 400);
    assert.equal((await panel.post(route, input, { "X-Bridge-Token": "wrong" })).status, 403);
    assert.equal((await panel.post(route, input, { Origin: "https://outside.invalid" })).status, 403);
    await saveTaskCheckpoint(panel.root, { project, taskId, expectedRevision: claim.revision, agentId,
      attempt: 1, summary: "Work arrived during the dialog", nextAction: "Keep changes" });
    assert.equal((await panel.post(route, input)).status, 409);
    const before = await getTask(panel.root, project, taskId);
    input.evidence = (await handoff()).pauseEvidence;
    assert.equal((await panel.post(route, input)).status, 200);
    assert.equal((await panel.post(route, input)).status, 409);
    const after = await getTask(panel.root, project, taskId);
    assert.equal(after.status, "blocked"); assert.equal(after.revision, before.revision + 1);
    for (const key of ["assignedAgentId", "checkpoint", "attempts", "maxAttempts", "execution", "lastPacketId", "instructions"])
      assert.deepEqual(after[key], before[key], key);
  });
});

test("installer returns only the project, task ID and process state of a valid blocker", async context => {
  const panel = await fixture(context);
  const blocker = { project: "fixture", taskId: "busy", state: "unknown" };
  panel.portable.installer.install = async () => { throw Object.assign(new Error("private"), {
    code: "work_in_progress", blocker: { ...blocker, body: "private" } }); };
  const response = await panel.post("/api/updates/install", { version: "1.1.0" });
  assert.equal(response.status, 409); assert.deepEqual((await response.json()).blocker, blocker);
  blocker.project = "../bad";
  assert.equal((await (await panel.post("/api/updates/install", { version: "1.1.0" })).json()).blocker, undefined);
});

test("portable install and stop enforce same-origin, token, JSON and exact input fields", async (t) => {
  const panel = await fixture(t);
  for (const route of ["/api/updates/install", "/api/portable/stop"]) {
    const body = route.endsWith("install") ? { version: "1.1.0" } : {};
    assert.equal((await panel.post(route, body, { "X-Bridge-Token": "wrong" })).status, 403);
    assert.equal((await panel.post(route, body, { Origin: "https://outside.invalid" })).status, 403);
    assert.equal((await panel.post(route, body, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await panel.post(route, { ...body, repository: "other/repo" })).status, 400);
  }
  assert.deepEqual(panel.installs, []); assert.equal(panel.stops(), 0);
  assert.deepEqual(await (await fetch(panel.url + "/api/portable/health")).json(), panel.portable.health);
  const installedId = panel.portable.health.releaseId;
  assert.equal((await (await fetch(panel.url + "/api/updates")).json()).releaseId, installedId);
  assert.equal((await (await panel.post("/api/updates/check")).json()).releaseId, installedId);
  const installing = await panel.post("/api/updates/install", { version: "1.1.0" });
  assert.equal(installing.status, 202);
  const state = await installing.json();
  assert.equal(state.releaseId, installedId);
  assert.equal(state.installation.targetVersion, "1.1.0");
  assert.deepEqual(panel.installs, ["1.1.0"]);
  assert.equal((await panel.post("/api/portable/stop")).status, 202);
  assert.equal(panel.stops(), 1);
});

test("read-only controls and source checkouts cannot install or stop a portable instance", async (t) => {
  const readOnly = await fixture(t, { readOnly: true });
  for (const route of ["/api/updates/install", "/api/portable/stop", "/api/pause-claim"]) assert.equal((await readOnly.post(route)).status, 403);
  assert.deepEqual(readOnly.installs, []); assert.equal(readOnly.stops(), 0);
  const source = await fixture(t, { source: true });
  assert.equal((await source.post("/api/updates/install", { version: "1.1.0" })).status, 409);
  assert.equal((await source.post("/api/portable/stop")).status, 404);
  assert.equal((await fetch(source.url + "/api/portable/health")).status, 404);
  const state = await (await fetch(source.url + "/api/updates")).json();
  assert.equal(state.releaseId, null);
  assert.deepEqual(state.installation, { supported: false, phase: "source_checkout", canInstall: false });
});

test("restarting gates every POST while update status remains readable", async (t) => {
  const panel = await fixture(t);
  panel.portable.restarting = true;
  for (const route of ["/api/updates/install", "/api/updates/check", "/api/portable/stop", "/api/tasks"]) {
    const response = await panel.post(route);
    assert.equal(response.status, 503); assert.equal((await response.json()).errorCode, "update_restarting");
  }
  assert.equal((await fetch(panel.url + "/api/updates")).status, 200);
  assert.deepEqual(panel.installs, []); assert.equal(panel.stops(), 0);
  assert.equal(panel.server.activeControls(), 0);
});

test("disconnecting a client does not mark its still-running control as finished", async (t) => {
  let release, entered;
  const waiting = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const panel = await fixture(t, { check: async () => { entered(); await waiting; } });
  const client = request(panel.url + "/api/updates/check", { method: "POST", headers: panel.headers });
  client.on("error", () => {});
  client.end("{}");
  try {
    await started;
    client.destroy();
    await delay(30);
    assert.equal(panel.server.activeControls(), 1);
  } finally { release(); client.destroy(); }
  const deadline = Date.now() + 1000;
  while (panel.server.activeControls() && Date.now() < deadline) await delay(10);
  assert.equal(panel.server.activeControls(), 0);
});
