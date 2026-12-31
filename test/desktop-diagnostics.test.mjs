import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { parse, stringify } from "smol-toml";
import { diagnosticChannel, prepareDesktopDiagnosticChannel } from "../src/cli-channels.mjs";
import { diagnosticLocation, readChannelDiagnostics, stopChannelDiagnostics } from "../src/channel-diagnostics.mjs";
import { listDesktopDiagnostics, readDesktopDiagnostics, configureDesktopDiagnostics, desktopDiagnosticAction, runDesktopDiagnostics, startDesktopDiagnosticsMonitor, replayChannelConnection, readReplayCompatibilityRoute } from "../src/desktop-diagnostics.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { createDashboard } from "../src/dashboard.mjs";
import { quoteWindowsArgument } from "../src/portable-process.mjs";

const secret = "fixture-private-desktop-key";
const identity = serviceId => ({ client: "codex-desktop", project: "desktop", serviceId });
async function until(check, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) { assert.ok(Date.now() < deadline, "Desktop diagnostic state did not settle"); await new Promise(resolve => setTimeout(resolve, 20)); }
}
async function fixture(t, { detached = false, respond } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-desktop-diagnostics-"));
  const root = path.join(directory, "测试 store"), desktopHome = path.join(directory, "desktop"), databasePath = path.join(directory, "channels.db");
  const received = [], runs = [], errors = [];
  await mkdir(desktopHome); await mkdir(root);
  const upstream = http.createServer((req, res) => {
    const incoming = { sessionId: req.headers.session_id, authorization: req.headers.authorization, url: req.url };
    received.push(incoming);
    if (respond) return respond(req, res, incoming);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "fixture-model", status: "completed", reasoning: { effort: "max" }, output: "PRIVATE_OUTPUT" }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + upstream.address().port + "/v1";
  const sourceSettings = { auth: { OPENAI_API_KEY: secret }, config: stringify({
    model: "fixture-model", model_provider: "original", model_reasoning_effort: "xhigh",
    model_providers: { original: { name: "Original", base_url: baseUrl, wire_api: "responses", supports_websockets: true, request_max_retries: 3 } },
    sandbox_mode: "workspace-write", approval_policy: "on-request", mcp_servers: { fixture: { command: "never-execute" } },
  }), fixtureSetting: "preserve" };
  const db = new DatabaseSync(databasePath);
  db.exec("CREATE TABLE providers (id TEXT, app_type TEXT, name TEXT, settings_config TEXT, website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT, icon_color TEXT, meta TEXT NOT NULL DEFAULT '{}', is_current INTEGER NOT NULL DEFAULT 0, in_failover_queue INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(id, app_type)); CREATE TABLE provider_endpoints (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id TEXT NOT NULL, app_type TEXT NOT NULL, url TEXT NOT NULL, added_at INTEGER, UNIQUE(provider_id, app_type, url))");
  db.prepare("INSERT INTO providers (id, app_type, name, settings_config, meta, is_current, in_failover_queue, sort_index) VALUES (?, 'codex', ?, ?, ?, 1, 1, 10)")
    .run("fixture-any", "Fixture Any", JSON.stringify(sourceSettings), JSON.stringify({ cost: 1, kept: true }));
  db.prepare("INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES ('fixture-any', 'codex', ?, 1)").run(baseUrl); db.close();
  const threadIds = [randomUUID(), randomUUID(), randomUUID()];
  const history = new DatabaseSync(path.join(desktopHome, "state_5.sqlite"));
  history.exec("CREATE TABLE threads (id TEXT, title TEXT, name TEXT, source TEXT, cwd TEXT, archived INTEGER, updated_at INTEGER, updated_at_ms INTEGER)");
  const insert = history.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < threadIds.length; i++) insert.run(threadIds[i], "Desktop " + i, i === 1 ? "Renamed Desktop" : null, i === 1 ? "desktop" : "vscode", directory, i === 2 ? 1 : 0, 100 + i, null);
  const cliId = randomUUID(); insert.run(cliId, "CLI", null, "cli", directory, 0, 200, null); history.close();
  const configFile = path.join(desktopHome, "config.toml"); await writeFile(configFile, "model = \"original-desktop\"\n");
  const deps = { databasePath, desktopHome, baseEnv: { USERPROFILE: directory },
    ...(!detached ? { startService: async (serviceRoot, serviceId) => {
      const run = runDesktopDiagnostics(serviceRoot, serviceId, deps).catch(error => { errors.push(error.code); });
      runs.push(run);
    } } : {}) };
  t.after(async () => {
    const folder = path.join(root, ".runtime", "channel-diagnostics", "desktop");
    for (const file of await readdir(folder).catch(() => [])) if (file.endsWith(".settings.json")) {
      const target = path.join(folder, file), settings = JSON.parse(await readFile(target, "utf8"));
      settings.enabledThreads = []; settings.replayCompatibility = false; await writeFile(target, JSON.stringify(settings));
      try { await stopChannelDiagnostics(root, identity(settings.serviceId)); } catch {}
    }
    await Promise.all(runs);
    await new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections(); });
    if (detached) await until(async () => !(await readdir(folder).catch(() => [])).some(name => name.endsWith(".owner")));
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const configure = (input = {}) => configureDesktopDiagnostics(root, { project: "fixture", channelId: "fixture-any",
    threadIds: [threadIds[0]], enabled: true, expectedRevision: 0, requestId: randomUUID(), ...input }, deps);
  const act = (serviceId, action, rest = {}) => desktopDiagnosticAction(root, { serviceId, action, ...rest }, deps);
  const send = async (base, headers = {}) => {
    const response = await fetch(base + "/responses", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + secret, ...headers },
      body: JSON.stringify({ model: "fixture-model", reasoning: { effort: "xhigh" }, input: "PRIVATE_INPUT" }) });
    await response.text(); assert.equal(response.status, 200);
  };
  return { directory, root, desktopHome, databasePath, configFile, sourceSettings, baseUrl, threadIds, cliId, received, deps, errors, configure, act, send };
}

test("a conversation record selector does not discover unrelated history or channels", async t => {
  const f = await fixture(t);
  let historyReads = 0, channelReads = 0;
  const value = await listDesktopDiagnostics(f.root, { query: f.threadIds[0], servicesOnly: true }, {
    ...f.deps, codexRows: () => { historyReads++; return []; },
    listChannels: () => { channelReads++; return []; },
  });
  assert.deepEqual(value.services, []);
  assert.deepEqual(value.windows, []);
  assert.deepEqual(value.channels, []);
  assert.equal(value.servicesOnly, true);
  assert.equal(historyReads, 0);
  assert.equal(channelReads, 0);
});

test("Desktop selects exact request IDs, keeps unknown IDs unconfirmed, and pauses recording without interrupting forwarding", async t => {
  const f = await fixture(t, { respond(req, res) {
    req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
    res.end('data: {"type":"response.output_text.delta","output_index":0,"delta":"PRIVATE_OUTPUT"}\n\n'
      + 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  } }), requestId = randomUUID();
  const beforeHistory = await readFile(path.join(f.desktopHome, "state_5.sqlite"));
  const state = await f.configure({ requestId });
  assert.equal(state.state, "running"); assert.equal(state.revision, 1); assert.equal(state.currentRun, undefined); assert.ok(state.port > 0);
  assert.equal((await f.configure({ requestId })).revision, 1, "replaying a configure request starts no new revision");
  assert.equal((await f.configure({ requestId })).runId, state.runId);
  await assert.rejects(f.configure({ requestId, enabled: false }), { code: "request_conflict" });
  await assert.rejects(f.configure({ expectedRevision: 0 }), { code: "revision_conflict" });
  const connection = await f.act(state.serviceId, "connection");
  assert.equal(connection.activeChannelChanged, false); assert.match(connection.config, /supports_websockets = false/);
  await f.send(connection.baseUrl, { session_id: f.threadIds[0] });
  await f.send(connection.baseUrl, { session_id: f.threadIds[1] });
  await f.send(connection.baseUrl);
  await f.send(connection.baseUrl, { session_id: f.threadIds[0], "x-codex-session-id": f.threadIds[1] });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).records.length === 3);
  const captured = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId });
  assert.deepEqual(captured.records.map(row => row.sessionId), [f.threadIds[0], null, null]);
  assert.deepEqual(captured.records.map(row => row.windowAssociation), ["request_header", "unconfirmed", "unconfirmed"]);
  assert.deepEqual(captured.records.map(row => row.result.response_message_events),
    [[{ event: "response.output_text.delta", event_index: 1, output_index: 0 }], undefined, undefined]);
  assert.equal(captured.passedWithoutRecording, 1); assert.ok(captured.records.every(row => row.taskAssociation === "none" && row.taskId === null));
  assert.doesNotMatch(JSON.stringify(captured), /PRIVATE_|fixture-private-desktop-key|"token"|baseUrl/);
  const scoped = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: f.threadIds[0] }, f.deps);
  assert.equal(scoped.enabled, true);
  assert.deepEqual(scoped.enabledThreads, [f.threadIds[0]]);
  assert.deepEqual(scoped.records.map(row => row.sessionId), [f.threadIds[0]], "window detail omits other and unconfirmed requests");
  const other = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: f.threadIds[1] }, f.deps);
  assert.equal(other.enabled, false); assert.deepEqual(other.records, []);
  await assert.rejects(readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: "invalid" }), { code: "invalid_diagnostics_request" });
  await assert.rejects(f.act(state.serviceId, "stop", { disconnected: true }), { code: "diagnostics_in_use" });
  const paused = await f.configure({ enabled: false, expectedRevision: 1 });
  assert.equal(paused.revision, 2); assert.equal(paused.state, "running"); assert.equal(paused.enabledThreads.length, 0);
  await f.send(connection.baseUrl, { session_id: f.threadIds[0] });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).passedWithoutRecording === 2);
  assert.equal((await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).records.length, 3);
  await assert.rejects(f.act(state.serviceId, "stop"), { code: "diagnostics_in_use" });
  await f.act(state.serviceId, "stop", { disconnected: true });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "stopped");
  const restarted = await f.act(state.serviceId, "start");
  assert.equal(restarted.port, state.port); assert.notEqual(restarted.runId, state.runId); assert.equal(restarted.records.length, 3);
  assert.equal((await f.act(state.serviceId, "connection")).baseUrl, connection.baseUrl, "recovery preserves the client connection address");
  assert.equal(await readFile(f.configFile, "utf8"), "model = \"original-desktop\"\n");
  assert.deepEqual(await readFile(path.join(f.desktopHome, "state_5.sqlite")), beforeHistory);
  assert.ok(f.received.every(row => row.authorization === "Bearer " + secret));
});

test("Desktop request records keep the native turn for matching Responses requests and preserve unlabelled history", async t => {
  const f = await fixture(t);
  const { serviceId } = await f.configure();
  const { baseUrl } = await f.act(serviceId, "connection");
  const [selected, other] = f.threadIds, first = randomUUID(), next = randomUUID();
  const headers = (thread, turn) => ({
    "thread-id": thread, "x-codex-turn-metadata": JSON.stringify({ thread_id: thread, turn_id: turn, extra: "PRIVATE_HEADER" }),
  });
  await f.send(baseUrl, headers(selected, first));
  await f.send(baseUrl, headers(selected.toUpperCase(), first.toUpperCase()));
  await f.send(baseUrl, headers(selected, next));
  await f.send(baseUrl, { session_id: selected });
  await f.send(baseUrl, headers(selected, "invalid-turn"));
  await f.send(baseUrl, { ...headers(selected, first), "thread-id": other });
  await f.send(baseUrl, headers(other, randomUUID()));
  const read = () => readDesktopDiagnostics(f.root, { serviceId, threadId: selected }, f.deps);
  await until(async () => (await read()).records.length === 5);
  const snapshot = await readDesktopDiagnostics(f.root, { serviceId });
  assert.deepEqual((await read()).records.map(row => row.turnId), [first, first, next, undefined, undefined]);
  assert.equal(snapshot.records.length, 6);
  const unknown = snapshot.records.find(row => row.windowAssociation === "unconfirmed");
  assert.equal(unknown.sessionId, null);
  assert.equal(Object.hasOwn(unknown, "turnId"), false);
  assert.equal(snapshot.passedWithoutRecording, 1);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_HEADER|invalid-turn/);
  await f.configure({ enabled: false, expectedRevision: 1 });
  await f.send(baseUrl, headers(selected, first));
  await f.act(serviceId, "stop", { disconnected: true });
  await until(async () => (await read()).state === "stopped");
  assert.deepEqual((await read()).records.map(row => row.turnId), [first, first, next, undefined, undefined]);
  const restarted = await f.act(serviceId, "start");
  assert.deepEqual(restarted.records.map(row => row.turnId), snapshot.records.map(row => row.turnId));
});

test("Desktop records text repair on the exact request and keeps original upstream evidence", async t => {
  const nativeResponse = { id: "resp_fixture", status: "in_progress", output: [] };
  const delta = { type: "response.output_text.delta", item_id: "PRIVATE_ITEM", output_index: 0, content_index: 0, delta: "PRIVATE_TEXT" };
  const orphan = [{ type: "response.created", response: nativeResponse }, delta,
    { type: "response.completed", response: { ...nativeResponse, status: "completed" } }]
    .map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  let wire = orphan, compressed = false;
  const f = await fixture(t, { respond(req, res) {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", ...(compressed ? { "content-encoding": "gzip" } : {}) });
    res.end(compressed ? gzipSync(wire) : wire);
  } });
  const { serviceId } = await f.configure({ replayCompatibility: true });
  const { baseUrl } = await f.act(serviceId, "connection");
  const [selected, other] = f.threadIds, turn = randomUUID();
  const matching = { "thread-id": selected, "x-codex-turn-metadata": JSON.stringify({ thread_id: selected, turn_id: turn }) };
  const send = async headers => {
    const result = await fetch(baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ input: "PRIVATE_INPUT", model: "fixture-model", stream: true }) });
    assert.equal(result.status, 200);
    return result.text();
  };
  const repaired = await send(matching);
  assert.match(repaired, /response\.output_item\.done/);
  wire = repaired;
  assert.equal(await send(matching), repaired);
  wire = orphan;
  assert.equal(await send({ "thread-id": other }), repaired);
  assert.equal(await send({}), repaired);
  compressed = true;
  assert.equal(await send(matching), orphan);
  const read = () => readDesktopDiagnostics(f.root, { serviceId, threadId: selected }, f.deps);
  await until(async () => (await read()).records.length === 3);
  const selectedView = await read();
  assert.equal(selectedView.responseTextRepairSupported, true);
  assert.deepEqual(selectedView.records.map(row => [row.turnId, row.result.response_text_repaired]), [[turn, true], [turn, false], [turn, undefined]]);
  assert.deepEqual(selectedView.records[0].result.response_message_events, [{ event: delta.type, event_index: 2, output_index: 0 }]);
  const all = await readDesktopDiagnostics(f.root, { serviceId });
  assert.equal(all.records.length, 4);
  assert.equal(all.records.find(row => row.windowAssociation === "unconfirmed").result.response_text_repaired, undefined);
  assert.equal((await readDesktopDiagnostics(f.root, { serviceId, threadId: other }, f.deps)).records.length, 0);
  await f.configure({ enabled: false, expectedRevision: 1 });
  compressed = false;
  assert.equal(await send(matching), repaired);
  await until(async () => (await read()).passedWithoutRecording === 2);
  assert.equal((await read()).records.length, 3);
  assert.equal(f.received.length, 6);
  assert.doesNotMatch(JSON.stringify(all), /PRIVATE_|fixture-private-desktop-key/);
  const file = diagnosticLocation(f.root, identity(serviceId));
  await until(async () => JSON.parse(await readFile(file, "utf8")).records.length === 4);
  const stored = JSON.parse(await readFile(file, "utf8")).records;
  assert.deepEqual(stored.map(row => row.result.response_text_repaired), [true, false, undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_|fixture-private-desktop-key/);
});

test("Desktop repairs orphan text with interleaved frames and retains upstream failure bytes", async t => {
  const response = { id: "resp_fixture", status: "in_progress", output: [] };
  const where = { item_id: "PRIVATE_ITEM", output_index: 0, content_index: 0 };
  const text = "PRIVATE_TEXT";
  const created = { type: "response.created", response };
  const delta = { type: "response.output_text.delta", ...where, delta: text };
  const textDone = { type: "response.output_text.done", ...where, text };
  const partDone = { type: "response.content_part.done", ...where, part: { type: "output_text", text, annotations: [] } };
  const completed = { type: "response.completed", response: { ...response, status: "completed" } };
  const heartbeat = ": fixture heartbeat\n\n";
  const cases = [
    { name: "heartbeat", events: [created, delta, heartbeat, completed], repaired: true },
    { name: "text ending", events: [created, delta, textDone, completed], repaired: true },
    { name: "content ending", events: [created, delta, partDone, completed], repaired: true },
    { name: "combined", events: [created, delta, heartbeat, textDone, partDone, completed], repaired: true },
    { name: "failure", events: [created, delta, heartbeat, textDone, partDone,
      { type: "response.failed", response: { ...response, status: "failed", error: { code: "PRIVATE_ERROR" } } }], repaired: true },
    { name: "conflicting text", events: [created, delta, { ...textDone, text: "PRIVATE_OTHER" }, completed], repaired: false },
  ];
  let wire;
  const f = await fixture(t, { respond(req, res) {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(wire);
  } });
  const { serviceId } = await f.configure({ replayCompatibility: true });
  const { baseUrl } = await f.act(serviceId, "connection");
  const threadId = f.threadIds[0], turns = [];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    wire = scenario.events.map(event => typeof event === "string" ? event : "data: " + JSON.stringify(event) + "\n\n").join("");
    const turnId = randomUUID(); turns.push(turnId);
    const result = await fetch(baseUrl + "/responses", { method: "POST", headers: { "content-type": "application/json",
      "thread-id": threadId, "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turnId }) },
      body: JSON.stringify({ input: "PRIVATE_INPUT", model: "fixture-model", stream: true }) });
    assert.equal(result.status, 200);
    const received = await result.text();
    if (!scenario.repaired) return assert.equal(received, wire);
    const rows = received.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(rows.at(-1).response.output[0].content[0].text, text);
    if (scenario.name === "failure") assert.deepEqual(rows.at(-1).response.error, { code: "PRIVATE_ERROR" });
    for (const type of ["response.output_item.added", "response.output_text.done", "response.content_part.done", "response.output_item.done"])
      assert.equal(rows.filter(event => event.type === type).length, 1);
  });
  const read = () => readDesktopDiagnostics(f.root, { serviceId, threadId }, f.deps);
  await until(async () => (await read()).records.length === cases.length);
  const snapshot = await read();
  assert.equal(f.received.length, cases.length);
  assert.deepEqual(snapshot.records.map(row => [row.turnId, row.result.response_text_repaired]),
    cases.map((scenario, index) => [turns[index], scenario.repaired]));
  assert.ok(snapshot.records.every(row => !row.result.response_message_events.some(event => event.event === "response.output_item.added")));
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|fixture-private-desktop-key/);
});

test("a paused Desktop chat checks its last request against the live relay before recording", async t => {
  let db;
  t.after(() => db?.close());
  const f = await fixture(t);
  const { serviceId, startedAt } = await f.configure({ threadIds: [], replayCompatibility: true });
  const { baseUrl } = await f.act(serviceId, "connection");
  db = new DatabaseSync(path.join(f.desktopHome, "logs_2.sqlite"));
  db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, thread_id TEXT, ts INT, ts_nanos INT, target TEXT, feedback_log_body TEXT)");
  const insert = db.prepare("INSERT INTO logs (thread_id,ts,ts_nanos,target,feedback_log_body) VALUES (?,?,0,?,?)");
  const since = Math.ceil(Date.parse(startedAt) / 1000);
  const add = (thread, seconds, url) => insert.run(thread, since + seconds, "codex_http_client::client", `log method=POST url=${url} status=200`);
  const [selected, other] = f.threadIds;
  const scoped = () => readDesktopDiagnostics(f.root, { serviceId, threadId: selected }, f.deps);
  add(other, 2, baseUrl + "/responses");
  add(selected, -2, baseUrl + "/responses");
  assert.equal((await scoped()).lastResponseRoute, null);
  add(selected, 1, baseUrl + "/responses");
  const current = await scoped();
  assert.equal(current.messageEventCapture, true);
  assert.equal(current.enabled, false);
  assert.deepEqual(current.records, []);
  assert.deepEqual(current.lastResponseRoute, { at: new Date((since + 1) * 1000).toISOString(), matches: true });
  const address = new URL(baseUrl);
  add(selected, 2, address.origin + "/" + "a".repeat(64) + "/v1/responses");
  assert.equal((await scoped()).lastResponseRoute.matches, false, "the same port with another token is another route");
  add(selected, 3, baseUrl + "/responses/compact");
  assert.equal((await scoped()).lastResponseRoute, null, "a newer unknown POST cannot inherit an older match");
  add(selected, 4, baseUrl + "/responses");
  for (let i = 0; i < 128; i++) insert.run(selected, since + 5, "other", "");
  assert.equal((await scoped()).lastResponseRoute, null, "rotated observations stay unknown");
  assert.equal(Object.hasOwn(await readDesktopDiagnostics(f.root, { serviceId }, f.deps), "lastResponseRoute"), false);
  assert.doesNotMatch(JSON.stringify(current), new RegExp(address.pathname.split("/")[1]));
  assert.equal(f.received.length, 0);
});

test("recovery requires the client's exact selected HTTP route and a live compatible relay", async t => {
  const f = await fixture(t);
  const state = await f.configure({ threadIds: [], replayCompatibility: true });
  const route = await f.act(state.serviceId, "connection");
  const provider = { base_url: route.baseUrl, supports_websockets: false };
  const config = { model_provider: "direct", model_providers: { direct: { base_url: f.baseUrl }, replay: provider } };
  const read = () => readReplayCompatibilityRoute(f.root, f.desktopHome);
  const save = () => writeFile(f.configFile, stringify(config));
  await save(); assert.equal(await read(), null, "another configured relay is not this client's route");
  config.profile = "selected"; config.profiles = { selected: { model_provider: "replay" } };
  await save(); assert.equal(await read(), "ready", "the selected profile takes precedence");
  provider.supports_websockets = true; await save(); assert.equal(await read(), "unavailable");
  provider.supports_websockets = false;
  provider.base_url = route.baseUrl.replace(/\/[a-f0-9]{64}\//, "/" + "0".repeat(64) + "/");
  await save(); assert.equal(await read(), null, "the complete private route must match");
  provider.base_url = route.baseUrl + "/"; await save(); assert.equal(await read(), "ready");
  // config.toml 还指向中转时不能关兼容；先改走再关。
  await assert.rejects(f.configure({ threadIds: [], enabled: false, replayCompatibility: false, expectedRevision: 1 }), { code: "diagnostics_route_in_use" });
  await writeFile(f.configFile, "model = \"original-desktop\"\n");
  await f.configure({ threadIds: [], enabled: false, replayCompatibility: false, expectedRevision: 1 });
  await save();
  await f.act(state.serviceId, "stop", { disconnected: true });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "stopped");
  await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: [], enabled: true,
    replayCompatibility: true, expectedRevision: 2, requestId: randomUUID() },
  { ...f.deps, startService: async () => { throw new Error("Deferred fixture restart"); } });
  assert.equal(await read(), "unavailable", "checking eligibility never starts a stopped service");
  assert.equal(f.received.length, 0, "route checks send no model requests");
  assert.equal(await readReplayCompatibilityRoute(f.root, undefined), null);
  await writeFile(f.configFile, "invalid = ["); assert.equal(await read(), "unavailable");
});

test("new-channel defaults are read-only and live enablement updates replay eligibility before another request", async t => {
  const f = await fixture(t);
  const catalog = () => listDesktopDiagnostics(f.root, {}, f.deps);
  const before = await readFile(f.databasePath), config = await readFile(f.configFile);
  const initial = await catalog();
  assert.equal(initial.channels[0].replayCompatibilityDefault, true);
  assert.deepEqual(initial.services, []);
  const recording = await f.configure({ replayCompatibility: false });
  assert.equal((await catalog()).channels[0].replayCompatibilityDefault, false);
  const paused = await f.configure({ enabled: false, expectedRevision: recording.revision });
  assert.equal(paused.replayCompatibility, false);
  const enabled = await f.configure({ enabled: false, threadIds: [], expectedRevision: paused.revision, replayCompatibility: true });
  assert.equal(enabled.runId, recording.runId);
  assert.deepEqual(enabled.enabledThreads, []);
  assert.ok((await readFile(f.databasePath)).equals(before));
  assert.ok((await readFile(f.configFile)).equals(config));
  const { baseUrl } = await f.act(enabled.serviceId, "connection");
  await writeFile(f.configFile, stringify({ model_provider: "selected", model_providers: {
    selected: { base_url: baseUrl, supports_websockets: false } } }));
  assert.equal(await readReplayCompatibilityRoute(f.root, f.desktopHome), "ready");
  assert.equal(f.received.length, 0);
});

test("provider compatibility persists without selected Desktop threads or diagnostic capture", async t => {
  const f = await fixture(t);
  assert.equal(await replayChannelConnection(f.root, { channelId: "fixture-any" }, f.deps), null);
  const state = await f.configure({ threadIds: [], replayCompatibility: true });
  assert.equal(state.state, "running"); assert.equal(state.replayCompatibility, true); assert.deepEqual(state.enabledThreads, []);
  const route = await replayChannelConnection(f.root, { channelId: "fixture-any" }, f.deps);
  assert.equal(route.upstream, f.baseUrl);
  await f.send(route.baseUrl);
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).passedWithoutRecording === 1);
  assert.equal((await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).records.length, 0);
  await assert.rejects(f.act(state.serviceId, "stop", { disconnected: true }), { code: "diagnostics_in_use" });
  await f.configure({ enabled: false, threadIds: [], replayCompatibility: false, expectedRevision: 1 });
  assert.equal(await replayChannelConnection(f.root, { channelId: "fixture-any" }, f.deps), null);
  await f.act(state.serviceId, "stop", { disconnected: true });
});

test("the independent service monitor restarts a compatibility-only provider at its saved address", async t => {
  const f = await fixture(t);
  const state = await f.configure({ threadIds: [], replayCompatibility: true });
  const route = await replayChannelConnection(f.root, { channelId: "fixture-any" }, f.deps);
  await f.configure({ threadIds: [], enabled: false, replayCompatibility: false, expectedRevision: 1 });
  await f.act(state.serviceId, "stop", { disconnected: true });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "stopped");
  await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: [], enabled: true,
    replayCompatibility: true, expectedRevision: 2, requestId: randomUUID() }, { ...f.deps, startService: async () => { throw new Error("Deferred fixture start"); } });
  const monitor = startDesktopDiagnosticsMonitor(f.root, { ...f.deps, intervalMs: 20 });
  try {
    await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "running");
    assert.equal((await replayChannelConnection(f.root, { channelId: "fixture-any" }, f.deps)).baseUrl, route.baseUrl);
  } finally { await monitor.close(); }
});

test("Desktop catalog filters before pagination, uses current names and keeps missing enabled sessions pausable", async t => {
  const f = await fixture(t);
  const state = await f.configure();
  const db = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  const insert = db.prepare("INSERT INTO threads VALUES (?, ?, NULL, ?, '', 0, ?, NULL)");
  for (let i = 0; i < 320; i++) insert.run(randomUUID(), "Recent CLI " + i, "cli", 1000 + i);
  db.close();
  let catalog = await listDesktopDiagnostics(f.root, {}, f.deps);
  assert.equal(catalog.truncated, false); assert.equal(catalog.windows.length, 2);
  assert.ok(catalog.windows.every(row => row.sessionId !== f.threadIds[2]), "archived Desktop conversations stay out of the catalog");
  assert.ok(catalog.windows.every(row => row.client === "codex-desktop"));
  assert.equal(catalog.windows.find(row => row.sessionId === f.threadIds[1]).title, "Renamed Desktop");
  const history = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  history.prepare("DELETE FROM threads WHERE id = ?").run(f.threadIds[0]); history.close();
  catalog = await listDesktopDiagnostics(f.root, { query: f.threadIds[0] }, f.deps);
  assert.equal(catalog.windows.length, 1); assert.equal(catalog.windows[0].historyMissing, true);
  const paused = await f.configure({ enabled: false, expectedRevision: state.revision });
  assert.equal(paused.enabledThreads.length, 0);
  await assert.rejects(f.configure({ expectedRevision: paused.revision }), { code: "desktop_target_unavailable" });
  await assert.rejects(f.configure({ threadIds: [f.cliId], expectedRevision: paused.revision }), { code: "desktop_target_unavailable" });
  await assert.rejects(f.configure({ threadIds: [f.threadIds[2]], expectedRevision: paused.revision }), { code: "desktop_target_unavailable" });
  const more = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  const add = more.prepare("INSERT INTO threads VALUES (?, ?, NULL, 'desktop', '', 0, ?, NULL)");
  for (let i = 0; i < 301; i++) add.run(randomUUID(), "Additional Desktop " + i, 500 + i);
  more.close();
  catalog = await listDesktopDiagnostics(f.root, {}, f.deps);
  assert.equal(catalog.truncated, true); assert.equal(catalog.windows.length, 300);
  assert.equal((await listDesktopDiagnostics(f.root, { query: f.threadIds[1] }, f.deps)).windows[0].sessionId, f.threadIds[1]);
});

test("diagnostics can target an exact native Desktop child without adding it to recovery control", async t => {
  const f = await fixture(t);
  const childId = randomUUID(), unknownId = randomUUID();
  const db = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  db.exec("ALTER TABLE threads ADD COLUMN originator TEXT");
  const insert = db.prepare("INSERT INTO threads (id, title, source, cwd, archived, updated_at, originator) VALUES (?, ?, ?, '', 0, 300, ?)");
  insert.run(childId, "Child", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: f.threadIds[0] } } }), "Codex Desktop");
  insert.run(unknownId, "Unknown", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: randomUUID() } } }), "Codex Desktop");
  db.close();
  const { codexRecoveryRows } = await import("../src/recovery-catalog.mjs");
  assert.deepEqual(codexRecoveryRows({ query: childId, client: "codex-desktop" }, f.deps), []);
  assert.deepEqual(codexRecoveryRows({ query: "Child", client: "codex-desktop", diagnosticSubagent: true }, f.deps), []);
  const catalog = await listDesktopDiagnostics(f.root, { query: childId }, f.deps);
  assert.deepEqual(catalog.windows.map(row => row.sessionId), [childId]);
  const state = await f.configure({ threadIds: [childId] });
  assert.deepEqual(state.enabledThreads, [childId]);
  const connection = await f.act(state.serviceId, "connection");
  await f.send(connection.baseUrl, { session_id: childId });
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: childId }, f.deps)).records.length === 1);
  const captured = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: childId }, f.deps);
  assert.equal(captured.records[0].sessionId, childId);
  assert.doesNotMatch(JSON.stringify(captured), /PRIVATE_INPUT|PRIVATE_OUTPUT/);
  await assert.rejects(f.configure({ threadIds: [unknownId], expectedRevision: state.revision }), { code: "desktop_target_unavailable" });
  const changed = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  changed.prepare("UPDATE threads SET archived = 1 WHERE id = ?").run(childId);
  changed.close();
  await assert.rejects(f.configure({ threadIds: [childId], expectedRevision: state.revision }), { code: "desktop_target_unavailable" });
  const paused = await f.configure({ threadIds: [childId], enabled: false, expectedRevision: state.revision });
  assert.deepEqual(paused.enabledThreads, []);
});

test("a selected Desktop parent captures only its exact child stream", async t => {
  const events = [
    { type: "response.created", response: { id: "resp_fixture", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "item_fixture", role: "assistant", status: "in_progress", content: [] } },
    { type: "response.content_part.added", item_id: "item_fixture", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", item_id: "item_fixture", output_index: 0, content_index: 0, delta: "PRIVATE_OUTPUT" },
    { type: "response.output_text.done", item_id: "item_fixture", output_index: 0, content_index: 0, text: "PRIVATE_OUTPUT" },
    { type: "response.content_part.done", item_id: "item_fixture", output_index: 0, content_index: 0, part: { type: "output_text", text: "PRIVATE_OUTPUT", annotations: [] } },
    { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "item_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "PRIVATE_OUTPUT", annotations: [] }] } },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [{ type: "message", id: "item_fixture", role: "assistant", status: "completed", content: [{ type: "output_text", text: "PRIVATE_OUTPUT", annotations: [] }] }], usage: { output_tokens: 1 } } },
  ];
  const f = await fixture(t, { respond(req, res) {
    req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
  } });
  const [parentId, otherParentId] = f.threadIds;
  const childId = randomUUID(), otherChildId = randomUUID();
  const db = new DatabaseSync(path.join(f.desktopHome, "state_5.sqlite"));
  db.exec("ALTER TABLE threads ADD COLUMN originator TEXT");
  const insert = db.prepare("INSERT INTO threads (id, title, source, cwd, archived, updated_at, originator) VALUES (?, ?, ?, '', 0, 300, 'Codex Desktop')");
  insert.run(childId, "Child", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: parentId } } }));
  insert.run(otherChildId, "Other Child", JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: otherParentId } } }));
  db.close();

  const state = await f.configure();
  const { baseUrl } = await f.act(state.serviceId, "connection");
  const turnId = randomUUID();
  const send = (threadId, turn) => f.send(baseUrl, {
    session_id: threadId, "thread-id": threadId,
    "x-codex-turn-metadata": JSON.stringify({ thread_id: threadId, turn_id: turn }),
  });
  await send(childId, turnId);
  await send(otherChildId, randomUUID());
  const readParent = () => readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: parentId }, f.deps);
  await until(async () => (await readParent()).records.length === 1
    && (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId }, f.deps)).passedWithoutRecording === 1);
  const parent = await readParent();
  assert.equal(parent.enabled, true);
  assert.equal(parent.records[0].sessionId, childId);
  assert.equal(parent.records[0].parentThreadId, parentId);
  assert.equal(parent.records[0].windowAssociation, "subagent");
  assert.equal(parent.records[0].turnId, turnId);
  assert.ok(parent.records[0].result.response_message_events.some(event => event.event === "response.output_text.delta"));
  assert.doesNotMatch(JSON.stringify(parent), /PRIVATE_|fixture-private-desktop-key/);

  const child = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId, threadId: childId }, f.deps);
  assert.equal(child.enabled, false);
  assert.equal(child.records.length, 1);
  await f.configure({ enabled: false, expectedRevision: state.revision });
  await send(childId, randomUUID());
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId }, f.deps)).passedWithoutRecording === 2);
  assert.equal((await readParent()).records.length, 1);
});

test("concurrent revision changes cannot enable an unintended extra window and unavailable history still permits pause", async t => {
  const f = await fixture(t);
  const state = await f.configure();
  const choices = await Promise.allSettled([
    f.configure({ threadIds: [f.threadIds[1]], expectedRevision: state.revision }),
    f.configure({ enabled: false, expectedRevision: state.revision }),
  ]);
  assert.equal(choices.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(choices.find(row => row.status === "rejected").reason.code, "revision_conflict");
  const latest = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId });
  const broken = { ...f.deps, codexRows: () => { throw new Error("PRIVATE_HISTORY_ERROR"); } };
  const catalog = await listDesktopDiagnostics(f.root, {}, broken);
  assert.equal(catalog.historyAvailable, false); assert.doesNotMatch(JSON.stringify(catalog), /PRIVATE_HISTORY_ERROR/);
  if (latest.enabledThreads.length) {
    const paused = await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: latest.enabledThreads,
      enabled: false, expectedRevision: latest.revision, requestId: randomUUID() }, broken);
    assert.equal(paused.enabledThreads.length, 0);
  }
});

test("Desktop channel copies preserve source authentication and config, remain dormant and roll back failed writes", async t => {
  const f = await fixture(t), state = await f.configure(), connection = await f.act(state.serviceId, "connection");
  let db = new DatabaseSync(f.databasePath);
  const original = db.prepare("SELECT * FROM providers WHERE id = 'fixture-any'").get(); db.close();
  assert.doesNotMatch(JSON.stringify(diagnosticChannel({ channelId: "fixture-any", databasePath: f.databasePath })), /fixture-private-desktop-key|OPENAI_API_KEY/);
  const copy = await f.act(state.serviceId, "copy");
  assert.equal(copy.action, "created"); assert.equal(copy.isCurrent, false); assert.equal(copy.activeChannelChanged, false);
  db = new DatabaseSync(f.databasePath);
  const saved = db.prepare("SELECT * FROM providers WHERE id = ?").get(copy.id);
  assert.deepEqual(db.prepare("SELECT * FROM providers WHERE id = 'fixture-any'").get(), original);
  assert.equal(saved.is_current, 0); assert.equal(saved.in_failover_queue, 0);
  const settings = JSON.parse(saved.settings_config), expected = parse(f.sourceSettings.config);
  expected.model_providers.original.base_url = connection.baseUrl; expected.model_providers.original.supports_websockets = false;
  assert.deepEqual(parse(settings.config), expected); assert.deepEqual(settings.auth, f.sourceSettings.auth); assert.equal(settings.fixtureSetting, "preserve");
  assert.equal(db.prepare("SELECT url FROM provider_endpoints WHERE provider_id = ?").get(copy.id).url, connection.baseUrl);
  db.close();
  assert.equal((await f.act(state.serviceId, "copy")).action, "existing");
  db = new DatabaseSync(f.databasePath);
  const replacement = { ...f.sourceSettings, auth: { OPENAI_API_KEY: "replacement-fixture-key" } };
  db.prepare("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'").run(JSON.stringify(replacement));
  db.prepare("UPDATE providers SET is_current = 1 WHERE id = ?").run(copy.id); db.close();
  await assert.rejects(f.act(state.serviceId, "copy"), { code: "diagnostics_copy_active" });
  db = new DatabaseSync(f.databasePath);
  assert.equal(db.prepare("SELECT settings_config FROM providers WHERE id = ?").get(copy.id).settings_config, saved.settings_config);
  db.prepare("UPDATE providers SET is_current = 0 WHERE id = ?").run(copy.id); db.close();
  assert.equal((await f.act(state.serviceId, "copy")).action, "updated");
  db = new DatabaseSync(f.databasePath);
  db.exec("CREATE TRIGGER refuse_fixture_endpoint BEFORE INSERT ON provider_endpoints BEGIN SELECT RAISE(ABORT, 'PRIVATE_DB_ERROR'); END"); db.close();
  const failedId = randomUUID();
  assert.throws(() => prepareDesktopDiagnosticChannel({ channelId: "fixture-any", serviceId: failedId, baseUrl: connection.baseUrl,
    upstream: f.baseUrl, databasePath: f.databasePath }), error => error.code === "diagnostics_copy_unavailable" && !error.message.includes("PRIVATE_DB_ERROR"));
  db = new DatabaseSync(f.databasePath);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM providers WHERE id = ?").get("cli-link-diagnostics-" + failedId).n, 0);
  db.close(); assert.equal(await readFile(f.configFile, "utf8"), "model = \"original-desktop\"\n");
});

test("an upstream change cannot retarget a running Desktop proxy or a saved diagnostic copy", async t => {
  const f = await fixture(t), state = await f.configure();
  const connection = await f.act(state.serviceId, "connection");
  const db = new DatabaseSync(f.databasePath), config = parse(f.sourceSettings.config);
  config.model_providers.original.base_url = "https://new-upstream.example.invalid/v1";
  db.prepare("UPDATE providers SET settings_config = ? WHERE id = 'fixture-any'").run(JSON.stringify({ ...f.sourceSettings, config: stringify(config) })); db.close();
  await assert.rejects(f.act(state.serviceId, "copy"), { code: "diagnostics_channel_changed" });
  await f.send(connection.baseUrl, { session_id: f.threadIds[0] }); assert.equal(f.received.length, 1);
  const differentRoot = await listDesktopDiagnostics(path.join(f.directory, "another-store"), {}, f.deps);
  assert.notEqual(differentRoot.channels[0].serviceId, state.serviceId);
});

test("service launch failures keep recording choices and report unavailable without changing any channel", async t => {
  const f = await fixture(t), databaseBefore = await readFile(f.databasePath);
  const state = await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: [f.threadIds[0]],
    enabled: true, expectedRevision: 0, requestId: randomUUID() }, { ...f.deps, startService: async () => { throw new Error("PRIVATE_START_FAILURE"); } });
  assert.equal(state.serviceError, "diagnostics_start_failed"); assert.equal(state.revision, 1); assert.equal(state.state, "unavailable");
  assert.deepEqual(state.enabledThreads, [f.threadIds[0]]); assert.doesNotMatch(JSON.stringify(state), /PRIVATE_START_FAILURE/);
  assert.deepEqual(await readFile(f.databasePath), databaseBefore);
  assert.equal((await f.act(state.serviceId, "start")).state, "running");
});

test("a detached Desktop service outlives the panel, refuses a busy recovery port and later restores the same address", async t => {
  const f = await fixture(t, { detached: true }), state = await f.configure();
  assert.notEqual(state.pid, process.pid);
  const panel = createDashboard({ root: f.root, project: "fixture", terminalService: {}, desktopWakeService: { monitor: () => ({ close() {} }) },
    updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => panel.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => panel.close(resolve));
  assert.equal((await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state, "running");
  const connection = await f.act(state.serviceId, "connection");
  await f.configure({ enabled: false, expectedRevision: state.revision });
  await f.act(state.serviceId, "stop", { disconnected: true });
  await until(async () => !(await readdir(path.dirname(diagnosticLocation(f.root, identity(state.serviceId))))).some(file => file.endsWith(".owner")));
  const blocker = http.createServer((req, res) => { req.resume(); res.end("{}"); });
  await new Promise(resolve => blocker.listen(state.port, "127.0.0.1", resolve));
  try {
    await assert.rejects(desktopDiagnosticAction(f.root, { serviceId: state.serviceId, action: "start" }, { ...f.deps, startTimeoutMs: 400 }), { code: "diagnostics_start_failed" });
    assert.equal(blocker.listening, true);
    assert.equal((await readChannelDiagnostics(f.root, identity(state.serviceId))).port, state.port);
  } finally { await new Promise(resolve => blocker.close(resolve)); }
  const recovered = await f.act(state.serviceId, "start");
  assert.equal(recovered.state, "running"); assert.equal(recovered.port, state.port);
  assert.equal((await f.act(state.serviceId, "connection")).baseUrl, connection.baseUrl);
});

// Stop only a runner whose Windows process record shows this fixture launched it after launchedAt.
async function assertFixtureRunner(pid, { root, directory }, serviceId, launchedAt) {
  assert.equal(process.platform, "win32", "runner ownership needs Windows process records");
  assert.ok(Number.isInteger(pid) && pid > 1 && pid !== process.pid);
  const powershell = path.win32.join(process.env.SystemRoot || "C:/Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const query = "$ErrorActionPreference='Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
    + "Get-CimInstance Win32_Process -Filter 'ProcessId = " + pid + "' -Property ExecutablePath,CommandLine,CreationDate | ForEach-Object { [pscustomobject]@{ executablePath = $_.ExecutablePath; commandLine = $_.CommandLine; createdAt = $_.CreationDate.ToUniversalTime().ToString('o') } } | ConvertTo-Json -Compress";
  const { stdout } = await promisify(execFile)(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query], { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
  const owner = JSON.parse(stdout.trim());
  assert.equal(path.dirname(path.resolve(root)), path.resolve(directory));
  assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
  const runner = fileURLToPath(new URL("../scripts/desktop-diagnostics-runner.mjs", import.meta.url));
  assert.equal(owner.executablePath, process.execPath);
  assert.equal(owner.commandLine, [process.execPath, runner, "--root", path.resolve(root), "--service-id", serviceId].map(quoteWindowsArgument).join(" "));
  assert.ok(Date.parse(owner.createdAt) >= launchedAt, "runner predates this fixture launch");
}

test("ordinary panel and compatibility service restarts keep the web search cleanup, connection and protected state", async testContext => {
  const success = Buffer.from('data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  const fixtureState = await fixture(testContext, { detached: true, respond: async (request, response, incoming) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    incoming.body = JSON.parse(Buffer.concat(chunks).toString());
    incoming.contentEncoding = request.headers["content-encoding"];
    const rejected = incoming.body.input.some(item => item.type === "web_search_call" && item.id);
    response.writeHead(rejected ? 400 : 200, { "content-type": rejected ? "application/json" : "text/event-stream" });
    response.end(rejected ? '{"error":{"code":"invalid_request_error"}}' : success);
  } });
  let launchedAt = Date.now();
  const initial = await fixtureState.configure({ threadIds: [], enabled: false, replayCompatibility: true });
  assert.notEqual(initial.pid, process.pid);
  const connection = await fixtureState.act(initial.serviceId, "connection");
  const snapshotFile = diagnosticLocation(fixtureState.root, identity(initial.serviceId));
  const settingsFile = snapshotFile.replace(/\.json$/, ".settings.json");
  const protectedDirectory = path.join(fixtureState.root, "projects", "fixture", "tasks");
  await mkdir(protectedDirectory, { recursive: true });
  const taskFile = path.join(protectedDirectory, "protected.json");
  const pausedFile = path.join(fixtureState.root, "paused-guard.json");
  await writeFile(taskFile, JSON.stringify({ id: "protected", status: "in_progress", revision: 4, attempts: 1, maxAttempts: 1,
    assignedAgentId: "fixture-agent", run: { runId: randomUUID(), sessionId: randomUUID() }, checkpoint: { summary: "preserve" } }));
  await writeFile(pausedFile, JSON.stringify({ enabled: false, state: "stopped", resumeGoal: false, ui: "paused" }));
  const protectedFiles = [settingsFile, fixtureState.databasePath, fixtureState.configFile,
    path.join(fixtureState.desktopHome, "state_5.sqlite"), taskFile, pausedFile];
  const before = await Promise.all(protectedFiles.map(file => readFile(file)));
  const original = { model: "fixture-model", input: [
    { type: "web_search_call", id: "ws_search_REMOVE", status: "completed", action: { type: "search", queries: ["PRIVATE_RESTART_QUERY"], sources: [{ id: "source_KEEP" }] } },
    { type: "web_search_call", id: "ws_open_REMOVE", status: "completed", action: { type: "open_page", url: "https://example.invalid/page" } },
    { type: "web_search_call", id: "ws_find_REMOVE", status: "completed", action: { type: "find_in_page", url: "https://example.invalid/page", pattern: "PRIVATE_PATTERN" } },
    { type: "item_reference", id: "reference_KEEP" },
    { type: "reasoning", encrypted_content: "PRIVATE_RESTART_CIPHERTEXT" },
    { role: "user", content: "PRIVATE_RESTART_HISTORY" },
  ] };
  const expected = structuredClone(original);
  for (const item of expected.input.slice(0, 3)) delete item.id;
  const send = async () => {
    for (const route of ["/responses", "/responses/compact"]) {
      const response = await fetch(connection.baseUrl + route, { method: "POST", headers: {
        "content-type": "application/json", "content-encoding": "gzip", authorization: "Bearer " + secret,
        session_id: fixtureState.threadIds[0] }, body: gzipSync(Buffer.from(JSON.stringify(original))) });
      assert.equal(response.status, 200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), success);
    }
  };
  let panel, current = initial;
  const openPanel = async () => {
    panel = createDashboard({ root: fixtureState.root, project: "fixture", terminalService: {},
      desktopWakeService: { monitor: () => ({ close() {} }) },
      diagnosticsService: { monitor: root => startDesktopDiagnosticsMonitor(root, { intervalMs: 100 }) },
      updateService: { getStatus: () => ({}), close() {} } });
    await new Promise(resolve => panel.listen(0, "127.0.0.1", resolve));
  };
  try {
    await send();
    for (const restartIndex of [1, 2]) {
      assert.ok(current.pid > 1 && current.pid !== process.pid);
      await assertFixtureRunner(current.pid, fixtureState, initial.serviceId, launchedAt);
      process.kill(current.pid, "SIGKILL");
      launchedAt = Date.now();
      await until(async () => (await readDesktopDiagnostics(fixtureState.root, { serviceId: initial.serviceId })).state === "unavailable");
      await openPanel();
      await until(async () => {
        const recovered = await readDesktopDiagnostics(fixtureState.root, { serviceId: initial.serviceId });
        return recovered.state === "running" && recovered.runId !== current.runId;
      });
      const recovered = await readDesktopDiagnostics(fixtureState.root, { serviceId: initial.serviceId });
      assert.equal(recovered.port, initial.port);
      assert.equal(recovered.replayCompatibilityVersion, 1);
      assert.equal((await fixtureState.act(initial.serviceId, "connection")).baseUrl, connection.baseUrl);
      const settingsLock = path.basename(settingsFile) + ".lock";
      await until(async () => !(await readdir(path.dirname(settingsFile))).includes(settingsLock));
      await send();
      assert.equal(fixtureState.received.length, 2 + restartIndex * 2);
      await new Promise(resolve => panel.close(resolve)); panel = null;
      assert.equal((await readDesktopDiagnostics(fixtureState.root, { serviceId: initial.serviceId })).runId, recovered.runId);
      current = recovered;
    }
    for (const incoming of fixtureState.received) {
      assert.deepEqual(incoming.body, expected);
      assert.equal(incoming.authorization, "Bearer " + secret);
      assert.equal(incoming.sessionId, fixtureState.threadIds[0]);
      assert.equal(incoming.contentEncoding, undefined);
    }
    assert.deepEqual(await Promise.all(protectedFiles.map(file => readFile(file))), before);
    assert.doesNotMatch(await readFile(snapshotFile, "utf8"), /PRIVATE_RESTART|PRIVATE_PATTERN|source_KEEP|ws_search_REMOVE/);
  } finally {
    if (panel) await new Promise(resolve => panel.close(resolve));
  }
});

test("panel startup and its local monitor recover exited Desktop helpers at the original address without losing metadata", async t => {
  const f = await fixture(t, { detached: true }), state = await f.configure();
  const connection = await f.act(state.serviceId, "connection");
  await f.send(connection.baseUrl, { session_id: f.threadIds[0] });
  const snapshotFile = diagnosticLocation(f.root, identity(state.serviceId));
  await until(async () => JSON.parse(await readFile(snapshotFile, "utf8")).records.length === 1);
  const settingsBefore = await readFile(snapshotFile.replace(/\.json$/, ".settings.json"));
  const databaseBefore = await readFile(f.databasePath);
  process.kill(state.pid, "SIGKILL");
  await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "unavailable");
  let panel;
  const openPanel = async () => {
    panel = createDashboard({ root: f.root, project: "fixture", terminalService: {},
      desktopWakeService: { monitor: () => ({ close() {} }) },
      diagnosticsService: { monitor: root => startDesktopDiagnosticsMonitor(root, { intervalMs: 100 }) },
      updateService: { getStatus: () => ({}), close() {} } });
    await new Promise(resolve => panel.listen(0, "127.0.0.1", resolve));
  };
  const recoveredAfter = async runId => {
    await until(async () => {
      const current = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId });
      return current.state === "running" && current.runId !== runId;
    }, 10000);
    const current = await readDesktopDiagnostics(f.root, { serviceId: state.serviceId });
    assert.equal(current.port, state.port);
    assert.equal(current.records.length, 1);
    assert.equal(current.records[0].sessionId, f.threadIds[0]);
    assert.equal((await f.act(state.serviceId, "connection")).baseUrl, connection.baseUrl);
    // Let this launch handshake finish before deliberately killing the next helper.
    const settingsLock = path.basename(snapshotFile).replace(/\.json$/, ".settings.json.lock");
    await until(async () => !(await readdir(path.dirname(snapshotFile))).includes(settingsLock));
    return current;
  };
  try {
    await openPanel();
    const first = await recoveredAfter(state.runId);
    process.kill(first.pid, "SIGKILL");
    const second = await recoveredAfter(first.runId);
    await new Promise(resolve => panel.close(resolve));
    await panel.closeBackground();
    assert.equal((await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).runId, second.runId);
    process.kill(second.pid, "SIGKILL");
    await until(async () => (await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state === "unavailable");
    await openPanel();
    await recoveredAfter(second.runId);
    assert.deepEqual(await readFile(snapshotFile.replace(/\.json$/, ".settings.json")), settingsBefore);
    assert.deepEqual(await readFile(f.databasePath), databaseBefore);
    assert.equal(await readFile(f.configFile, "utf8"), "model = \"original-desktop\"\n");
    await f.configure({ enabled: false, expectedRevision: state.revision });
    await f.act(state.serviceId, "stop", { disconnected: true });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal((await readDesktopDiagnostics(f.root, { serviceId: state.serviceId })).state, "stopped");
  } finally {
    if (panel?.listening) await new Promise(resolve => panel.close(resolve));
    await panel?.closeBackground();
  }
});

test("a healthy Desktop service keeps its live checks without creating settings locks", async t => {
  const service = await fixture(t);
  const saved = await service.configure({ threadIds: [], replayCompatibility: true });
  const lock = diagnosticLocation(service.root, identity(saved.serviceId)).replace(/\.json$/, ".settings.json.lock");
  const originalMkdir = fs.mkdir, request = http.request;
  let locks = 0, checks = 0;
  const observeLocks = t.mock.method(fs, "mkdir", (directory, options) => {
    if (directory === lock) locks++;
    return originalMkdir(directory, options);
  });
  const observeChecks = t.mock.method(http, "request", (options, ...args) => {
    if (options.path?.endsWith("/snapshot?records=0")) checks++;
    return request(options, ...args);
  });
  syncBuiltinESMExports();
  const monitor = startDesktopDiagnosticsMonitor(service.root, { ...service.deps, intervalMs: 20 });
  try {
    await until(() => checks >= 5);
  } finally {
    await monitor.close();
    observeChecks.mock.restore();
    observeLocks.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(locks, 0);
  assert.equal((await readDesktopDiagnostics(service.root, { serviceId: saved.serviceId })).state, "running");
});

test("service recovery rechecks a paused selection under its settings lock", async t => {
  const f = await fixture(t);
  const saved = await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: [f.threadIds[0]],
    enabled: true, expectedRevision: 0, requestId: randomUUID() }, { ...f.deps, startService: async () => { throw new Error("fixture launch deferred"); } });
  const settingsFile = diagnosticLocation(f.root, identity(saved.serviceId)).replace(/\.json$/, ".settings.json");
  const release = await acquireDirectoryLock(settingsFile + ".lock");
  let starts = 0;
  const monitor = startDesktopDiagnosticsMonitor(f.root, { intervalMs: 20, startService: async () => { starts++; } });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    const settings = JSON.parse(await readFile(settingsFile, "utf8"));
    settings.enabledThreads = []; settings.revision++;
    await writeFile(settingsFile, JSON.stringify(settings));
  } finally { await release(); }
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(starts, 0);
  } finally { await monitor.close(); }
  assert.equal((await readDesktopDiagnostics(f.root, { serviceId: saved.serviceId })).enabledThreads.length, 0);
});

test("local service recovery does not overlap slow launches and stops retrying when the panel closes", async t => {
  const f = await fixture(t);
  await configureDesktopDiagnostics(f.root, { project: "fixture", channelId: "fixture-any", threadIds: [f.threadIds[0]],
    enabled: true, expectedRevision: 0, requestId: randomUUID() }, { ...f.deps, startService: async () => { throw new Error("fixture launch deferred"); } });
  let starts = 0, finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const monitor = startDesktopDiagnosticsMonitor(f.root, { intervalMs: 10, startService: async () => {
    starts++; await gate; throw new Error("PRIVATE_START_FAILURE");
  } });
  try {
    await until(() => starts === 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(starts, 1);
  } finally {
    const closed = monitor.close(); finish(); await closed;
  }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(starts, 1);
});

test("read-only panels never start the diagnostic service monitor", async () => {
  let starts = 0, closes = 0;
  for (const readOnly of [true, false]) {
    const panel = createDashboard({ root: "unused-readonly-monitor-fixture", project: "fixture", readOnly,
      terminalService: {}, desktopWakeService: { monitor: () => ({ close() {} }) },
      diagnosticsService: { monitor: () => { starts++; return { close() { closes++; } }; } },
      updateService: { getStatus: () => ({}), close() {} } });
    await new Promise(resolve => panel.listen(0, "127.0.0.1", resolve));
    await new Promise(resolve => panel.close(resolve));
    assert.equal(starts, readOnly ? 0 : 1); assert.equal(closes, starts);
  }
});
