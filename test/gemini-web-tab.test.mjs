import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";
import { createGeminiLink } from "../src/gemini-link.mjs";
import { removeOwned } from "../src/portable-package.mjs";
import { claimTask, createTask, listAgents, registerAgent, sendMessage, withProjectLock } from "../src/workflow.mjs";
import { matchesRecordClient } from "../web/work-records.js";
import { geminiWebTranslations } from "./support/app-translations.mjs";

const EXTENSION_ID = "a".repeat(32);
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
const sha256 = text => createHash("sha256").update(text).digest("hex");

async function fixture(t, { readOnly = false, geminiOnly = false, withExtension = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-gemini-tab-"));
  const portable = withExtension ? {
    restarting: false,
    health: { installationId: "inst-1", instanceId: "run-1", releaseId: "rel-1" },
    geminiExtension: async ({ action }) => ({
      folder: path.join(root, "CLI-Link-Gemini"),
      ready: action !== "status",
      update: false,
      rollback: false,
      revision: "1".repeat(64),
    }),
  } : null;
  const server = createDashboard({
    root,
    project: "demo",
    readOnly,
    geminiOnly,
    portable,
    desktopWakeService: { monitor: () => ({ close() {} }), list: async () => [] },
    terminalService: { monitor: () => ({ close() {} }), list: async () => ({ terminals: [] }) },
    diagnosticsService: { monitor: () => ({ close() {} }) },
    scheduleService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus: () => ({ currentVersion: "0.3.110", configured: false, status: "not_configured" }), check: async () => ({}), close() {} },
  });
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    await removeOwned(os.tmpdir(), root);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(`${url}/api/session`)).json();
  const headers = { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
  const post = (route, body = {}, override = {}) => fetch(`${url}${route}`, {
    method: "POST",
    headers: { ...headers, ...override },
    body: JSON.stringify(body),
  });
  return { root, url, post };
}

async function pair(panel, project = "demo", instance = randomBytes(32).toString("hex")) {
  const token = randomBytes(32).toString("hex");
  const approval = await panel.post("/api/gemini/approve", { project, extension: EXTENSION_ID, challenge: sha256(token) });
  assert.equal(approval.status, 200);
  const call = (action, args) => fetch(panel.url + "/api/gemini/link", {
    method: "POST", headers: { Origin: EXTENSION_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ action, token, instance, args }),
  });
  const connection = await call("connect");
  assert.equal(connection.status, 200);
  return { ...await connection.json(), instance, call };
}

async function rows(panel, project = "") {
  const result = await fetch(panel.url + "/api/gemini/sessions" + (project && "?project=" + project));
  assert.equal(result.status, 200);
  return (await result.json()).sessions;
}

test("restart and expiry leave only history even with a fresh workflow heartbeat", async t => {
  const panel = await fixture(t);
  let now = Date.now();
  const previous = createGeminiLink(panel.root, () => now);
  const project = "demo", token = randomBytes(32).toString("hex");
  previous.approve({ project, extension: EXTENSION_ID, challenge: sha256(token) });
  const owner = await previous.call(EXTENSION_ID, { action: "connect", token, instance: "1".repeat(64) });
  now += 60000;
  await previous.call(EXTENSION_ID, { action: "status", token });
  assert.equal(previous.listSessions()[0].lastSeenAt, new Date(now).toISOString());
  const [recent] = await rows(panel);
  assert.equal(recent.agentId, owner.agentId);
  assert.equal(recent.connected, false);
  assert.equal(recent.expiresAt, null);
  const before = await readFile(path.join(panel.root, project, "workflow-state.json"));
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { ...owner, revision: 1 })).status, 404);
  now += 300000;
  assert.deepEqual(previous.listSessions(), []);
  await assert.rejects(previous.disconnectSession(owner), { status: 404 });
  assert.deepEqual(await readFile(path.join(panel.root, project, "workflow-state.json")), before);
  await withProjectLock(panel.root, project, state => { state.agents[0].lastSeenAt = new Date(now - 31 * 86400000).toISOString(); });
  assert.deepEqual(await rows(panel), []);
});

test("a saved Gemini heartbeat cannot accept messages or tasks after a panel restart", async t => {
  const panel = await fixture(t);
  const old = createGeminiLink(panel.root);
  const project = "demo", token = randomBytes(32).toString("hex");
  old.approve({ project, extension: EXTENSION_ID, challenge: sha256(token) });
  const { agentId: to } = await old.call(EXTENSION_ID, { action: "connect", token, instance: "1".repeat(64) });
  const sender = await pair(panel);
  const peer = await pair(panel);
  await registerAgent(panel.root, { project, agentId: "peer", agentType: "codex", runtime: "external" });
  const members = async () => (await (await sender.call("agents")).json()).agents.map(a => a.agentId).sort();
  assert.deepEqual(await members(), [peer.agentId, "peer"].sort());
  const before = await readFile(path.join(panel.root, project, "workflow-state.json"));
  assert.equal((await sender.call("send", { to, body: "hello" })).status, 409);
  assert.equal((await sender.call("assign", { to, title: "Review", goal: "Review" })).status, 409);
  assert.deepEqual(await readFile(path.join(panel.root, project, "workflow-state.json")), before);
  const returned = await pair(panel, project, "1".repeat(64));
  assert.equal(returned.agentId, to);
  assert.equal((await sender.call("send", { to, body: "hello" })).status, 200);
  assert.equal((await returned.call("disconnect")).status, 200);
  assert.deepEqual(await members(), [peer.agentId, "peer"].sort());
});

test("names and capabilities cannot authorize a disconnect, including an ID reused in a different project", async t => {
  const panel = await fixture(t);
  const { project, agentId, call } = await pair(panel);
  for (const [name, id, type] of [["demo", "gemini-helper", "codex"], ["demo", "manual", "system"],
    ["demo", "gemini-" + "f".repeat(24), "claude"], ["other", agentId, "system"]]) {
    await registerAgent(panel.root, { project: name, agentId: id, agentType: type, runtime: "external", capabilities: ["gemini-web"] });
    assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project: name, agentId: id, revision: 1 })).status, 404);
    const agent = (await listAgents(panel.root, name)).find(a => a.agentId === id);
    assert.equal(agent.status, "available");
    assert.equal(agent.revision, 1);
  }
  assert.deepEqual((await rows(panel, project)).map(r => r.agentId), [agentId]);
  assert.equal((await rows(panel, "other"))[0].connected, false);
  assert.equal((await call("status")).status, 200);
  // The grant can be revoked, but it does not own a replacement registration.
  await registerAgent(panel.root, { project, agentId, agentType: "codex", displayName: "Replacement", runtime: "external" });
  const [grant] = await rows(panel, project);
  assert.equal(grant.connected, true);
  assert.notEqual(grant.displayName, "Replacement");
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project, agentId, revision: grant.revision })).status, 200);
  assert.equal((await call("status")).status, 403);
  assert.equal((await listAgents(panel.root, project)).find(a => a.agentId === agentId).status, "available");
});

test("a stale row cannot disconnect a reconnected tab, a sibling or another project", async t => {
  const panel = await fixture(t);
  await registerAgent(panel.root, { project: "second", agentId: "peer", agentType: "codex" });
  const first = await pair(panel), sibling = await pair(panel), elsewhere = await pair(panel, "second", first.instance);
  const before = (await rows(panel)).find(row => row.agentId === first.agentId);
  const replacement = await pair(panel, "demo", first.instance);
  assert.equal(replacement.agentId, first.agentId);
  const disconnect = revision => panel.post("/api/gemini/sessions/disconnect", { project: first.project, agentId: first.agentId, revision });
  assert.equal((await disconnect()).status, 400);
  assert.equal((await disconnect(0)).status, 400);
  assert.equal((await disconnect(before.revision)).status, 409);
  assert.equal((await first.call("status")).status, 403);
  assert.equal((await replacement.call("status")).status, 200);
  const after = (await rows(panel)).find(row => row.agentId === first.agentId);
  assert.equal((await disconnect(after.revision)).status, 200);
  assert.equal((await disconnect(after.revision)).status, 404);
  assert.equal((await replacement.call("status")).status, 403);
  assert.equal((await sibling.call("status")).status, 200);
  assert.equal((await elsewhere.call("status")).status, 200);
});

test("session metadata and paged records stay in sync across claim, refresh and a new message", async t => {
  const panel = await fixture(t);
  const { project, agentId } = await pair(panel);
  await registerAgent(panel.root, { project, agentId: "peer", agentType: "codex", runtime: "desktop" });
  const task = await createTask(panel.root, { project, targetAgentId: agentId, replyToAgentId: "peer", kind: "research",
    title: "Check password=synthetic-value", goal: "never-project-this-goal" });
  assert.equal((await rows(panel))[0].unreadCount, 1);
  const route = panel.url + "/api/snapshot?scope=all&includeTerminals=false&includeTaskText=records&includeExecutionObservations=false&recordLimit=1&recordClient=gemini-web";
  const page = async () => {
    const result = await fetch(route);
    assert.equal(result.status, 200);
    const data = await result.json();
    assert.equal(data.recordPage.total, 1);
    assert.deepEqual(data.tasks.map(item => item.id), [task.id]);
  };
  await page();
  await claimTask(panel.root, { project, agentId, taskId: task.id, expectedRevision: task.revision });
  await withProjectLock(panel.root, project, state => {
    state.messages.push({ project, toAgentId: agentId, status: "unread", targetSessionId: "private-session", body: "hidden-body" });
  });
  assert.equal((await rows(panel))[0].unreadCount, 0);
  await sendMessage(panel.root, { project, fromAgentId: "peer", toAgentId: agentId, kind: "status", body: "hidden-body" });
  const [row] = await rows(panel);
  assert.equal(row.unreadCount, 1);
  assert.equal(row.relatedWork.length, 1);
  assert.equal(row.relatedWork[0].status, "in_progress");
  assert.doesNotMatch(JSON.stringify(row), /synthetic-value|hidden-body|never-project-this-goal|private-session/);
  await page();
});

test("GET /api/gemini/sessions lists live connected Gemini Web tabs, unread counts and related tasks without leaking secrets", async t => {
  const panel = await fixture(t);
  await registerAgent(panel.root, { project: "demo", agentId: "codex-main", agentType: "codex", runtime: "desktop" });

  const token = randomBytes(32).toString("hex");
  const challenge = sha256(token);
  const instance = randomBytes(32).toString("hex");
  const approve = await panel.post("/api/gemini/approve", { project: "demo", extension: EXTENSION_ID, challenge });
  assert.equal(approve.status, 200);

  const connectRes = await fetch(`${panel.url}/api/gemini/link`, {
    method: "POST",
    headers: { Origin: EXTENSION_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ token, instance, action: "connect" }),
  });
  assert.equal(connectRes.status, 200);
  const { agentId } = await connectRes.json();
  assert.match(agentId, /^gemini-[a-f0-9]{24}$/);

  await sendMessage(panel.root, { project: "demo", fromAgentId: "codex-main", toAgentId: agentId, kind: "status", body: "Hello Gemini tab" });
  const task = await createTask(panel.root, { project: "demo", targetAgentId: agentId, replyToAgentId: "codex-main", kind: "research", title: "Gemini review", goal: "Check layout" });

  const res = await fetch(`${panel.url}/api/gemini/sessions`);
  assert.equal(res.status, 200);
  const raw = await res.text();
  for (const secret of [token, challenge, EXTENSION_ID]) assert.equal(raw.includes(secret), false, `must not leak ${secret}`);
  const payload = JSON.parse(raw);
  assert.equal(payload.readOnly, false);
  assert.equal(payload.extensionSupported, true);
  assert.equal(payload.sessions.length, 1);
  const [row] = payload.sessions;
  assert.equal(row.project, "demo");
  assert.equal(row.agentId, agentId);
  assert.equal(row.connected, true);
  assert.equal(row.liveLink, true);
  assert.equal(row.unreadCount, 2); // 1 direct message + 1 task assignment notice
  assert.equal(row.relatedWork.length, 1);
  assert.equal(row.relatedWork[0].id, task.id);

  assert.equal((await fetch(`${panel.url}/api/gemini/sessions?project=other`)).status, 200);
  assert.equal((await (await fetch(`${panel.url}/api/gemini/sessions?project=other`)).json()).sessions.length, 0);
  assert.equal((await fetch(`${panel.url}/api/gemini/sessions?project=../bad`)).status, 400);

  // Disconnect enforces CSRF/token/type safety and actually terminates the live session
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project: "demo", agentId }, { Origin: "https://evil.invalid" })).status, 403);
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project: "demo", agentId }, { "X-Bridge-Token": "0".repeat(64) })).status, 403);
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project: "demo", agentId: "codex-main", revision: 1 })).status, 404);
  assert.equal((await panel.post("/api/gemini/sessions/disconnect", { project: "../bad", agentId })).status, 400);

  const disc = await panel.post("/api/gemini/sessions/disconnect", { project: "demo", agentId, revision: row.revision });
  assert.equal(disc.status, 200);
  assert.deepEqual(await disc.json(), { disconnected: true, project: "demo", agentId });

  const afterStatus = await fetch(`${panel.url}/api/gemini/link`, {
    method: "POST",
    headers: { Origin: EXTENSION_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ token, action: "status" }),
  });
  assert.equal(afterStatus.status, 403);

  const afterList = await (await fetch(`${panel.url}/api/gemini/sessions`)).json();
  assert.equal(afterList.sessions[0].connected, false);
  assert.equal(afterList.sessions[0].liveLink, false);
});

test("readOnly and geminiOnly panels enforce strict access on Gemini Web session routes", async t => {
  const locked = await fixture(t, { readOnly: true });
  const list = await fetch(`${locked.url}/api/gemini/sessions`);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).readOnly, true);
  assert.equal((await locked.post("/api/gemini/sessions/disconnect", { project: "demo", agentId: "gemini-1234" })).status, 403);

  const trial = await fixture(t, { geminiOnly: true });
  assert.equal((await fetch(`${trial.url}/api/gemini/sessions`)).status, 404);
  assert.equal((await trial.post("/api/gemini/sessions/disconnect", { project: "demo", agentId: "gemini-1234" })).status, 404);
});

test("dashboard topbar, workspace and work-record client filter include Gemini Web", async () => {
  const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
  const app = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
  assert.match(html, /id="client-switch"[\s\S]*data-client="gemini-web"/);
  assert.match(html, /id="gemini-web-workspace"/);
  assert.equal(geminiWebTranslations["Gemini Web"], "Gemini Web");
  assert.match(app, /clientKeys\s*=\s*\[[^\]]*"gemini-web"/);

  const agentId = "gemini-abcdef123456abcdef123456";
  const geminiTask = { id: "t1", project: "demo", targetAgentId: agentId, status: "pending" };
  const data = { project: "demo", agents: [{ agentId, project: "demo", agentType: "system", runtime: "external", capabilities: ["gemini-web"] }] };
  assert.equal(matchesRecordClient({ ...geminiTask, targetAgentId: "gemini-helper" }, "gemini-web", data, []), false);
  assert.equal(matchesRecordClient(geminiTask, "gemini-web", { agents: [{ agentId, project: "demo", agentType: "codex" }] }, []), false);
  assert.equal(matchesRecordClient(geminiTask, "gemini-web", data, []), true);
  assert.equal(matchesRecordClient(geminiTask, "codex", data, []), false);
  assert.equal(matchesRecordClient(geminiTask, "antigravity-app", data, []), false);
});
