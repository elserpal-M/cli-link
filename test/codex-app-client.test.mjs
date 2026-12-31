import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { connectCodexApp, discoverCodexAppPipes } from "../src/codex-app-client.mjs";

test("Desktop reconnection discovers current app-tools pipes before legacy browser pipes", async () => {
  const app = "codex-app-tools-11111111-1111-4111-8111-111111111111";
  const legacy = "codex-browser-use-22222222-2222-4222-8222-222222222222";
  const prefix = "\\\\.\\pipe\\";
  assert.deepEqual(await discoverCodexAppPipes({ env: {}, platform: "win32", list: async () => [legacy, "unrelated", app] }), [prefix + app, prefix + legacy]);
  assert.deepEqual(await discoverCodexAppPipes({ env: { CODEX_APP_TOOLS_PIPE_PATH: prefix + app }, platform: "win32", list: async () => [legacy, app] }), [prefix + app, prefix + legacy]);
});

async function fixture(t, options = {}) {
  const { archiveTool = false, creationTool = false, history = false, ...connectionOptions } = options;
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-app-evidence-"));
  const fixtureFile = path.join(root, "app.json"), traceFile = path.join(root, "calls.jsonl");
  const serverPath = path.join(root, "app.mjs");
  const threadId = "11111111-1111-4111-8111-111111111111";
  await writeFile(serverPath, `
import { readFile, appendFile, writeFile } from 'node:fs/promises';
import { serveDesktopTools } from ${JSON.stringify(import.meta.resolve("./support/desktop-stdio.mjs"))};
const listTools = () => ({ tools: ['read_thread', '${history ? "list_threads" : "list_archived_threads"}', 'send_message_to_thread'${archiveTool ? ", 'set_thread_archived'" : ""}${creationTool ? ", 'list_projects', 'create_thread'" : ""}]
  .map(name => ({ name, inputSchema: { type: 'object', properties: name === 'list_threads' ? ${JSON.stringify(history === "recent" ? { mode: {} } : { mode: {}, hostId: {}, source: {}, archived: {}, cursor: {} })} : {} } })) });
serveDesktopTools(listTools, async request => {
  const data = JSON.parse(await readFile(process.env.CODEX_APP_TOOLS_PIPE_PATH, 'utf8'));
  await appendFile(${JSON.stringify(traceFile)}, JSON.stringify(request.params) + '\\n');
  if (request.params.name === 'set_thread_archived') {
    data.archived = request.params.arguments.archived;
    await writeFile(process.env.CODEX_APP_TOOLS_PIPE_PATH, JSON.stringify(data));
  }
  if (data.hang && request.params.name === 'read_thread') await new Promise(() => {});
  const result = request.params.name === 'read_thread' ? data.result
    : request.params.name === 'list_threads' ? !request.params.arguments.cursor ? { threads: [], nextCursor: 'page2' }
      : { threads: data.archived ? [{ id: data.result.thread.id }] : [], nextCursor: null }
    : request.params.name === 'list_archived_threads' ? { threads: data.archived ? [{ id: data.result.thread.id }] : [], nextCursor: null }
    : request.params.name === 'list_projects' ? { projects: [{ projectId: 'local-project', projectKind: 'local', hostId: 'local', path: 'D:/example' }] }
    : request.params.name === 'create_thread' ? data.creation
    : { sent: true };
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
});
`);
  const set = async ({ turns = [], status = { type: "idle" }, archived = false, page = { order: "newest_first" }, thread = {}, hang = false,
    creation = { threadId: '22222222-2222-4222-8222-222222222222', hostId: 'local' } } = {}) =>
    writeFile(fixtureFile, JSON.stringify({ archived, hang, creation, result: { thread: { id: threadId, title: "Synthetic task", kind: "codex",
      hostId: "local", status, ...thread }, page, turns } }));
  await set();
  const app = await connectCodexApp({ threadId, serverPath, nodePath: process.execPath, pipePath: fixtureFile },
    { findPipes: async () => [], ...connectionOptions });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { app, set, threadId, root, context: { threadId, serverPath, nodePath: process.execPath, pipePath: fixtureFile },
    calls: async () => (await readFile(traceFile, "utf8")).trim().split("\n").map(line => JSON.parse(line)) };
}

test("Desktop reads local Codex archive history across pages when the separate archive tool is absent", async t => {
  const { app, set, calls } = await fixture(t, { history: true });
  assert.equal((await app.readThread()).archived, false);
  await set({ archived: true });
  assert.equal((await app.readThread()).archived, true);
  const history = { mode: "history", hostId: "local", source: "codex", archived: true, limit: 50 };
  const recorded = await calls();
  assert.deepEqual(recorded.filter(call => call.name === "list_threads").map(call => call.arguments),
    [history, { ...history, cursor: "page2" }, history, { ...history, cursor: "page2" }]);
  assert.ok(recorded.every(call => ["read_thread", "list_threads"].includes(call.name)));
});

test("Desktop cannot use recent threads as proof a chat is unarchived", async t => {
  const { app } = await fixture(t, { history: "recent", findPipes: async () => [] });
  await assert.rejects(app.readThread(), { code: "desktop_connection_unavailable" });
});

test("Desktop archive uses the advertised official tool for the exact bound local chat", async t => {
  const f = await fixture(t, { archiveTool: true });
  assert.equal((await f.app.readThread()).archived, false);
  await f.app.setArchived(true); assert.equal((await f.app.readThread()).archived, true);
  await f.app.setArchived(false); assert.equal((await f.app.readThread()).archived, false);
  const calls = await f.calls(), archives = calls.filter(call => call.name === "set_thread_archived");
  assert.deepEqual(archives.map(call => call.arguments), [true, false].map(archived => ({ threadId: f.threadId, hostId: "local", source: "codex", archived })));
  assert.ok(archives.every(call => call._meta["openai/threadId"] === f.threadId));
  assert.ok(calls.every(call => call.name !== "send_message_to_thread"));
});

test("Desktop archive does not call an unsupported tool", async t => {
  const f = await fixture(t); await f.app.readThread();
  await assert.rejects(f.app.setArchived(true), { code: "desktop_archive_unsupported" });
  assert.ok((await f.calls()).every(call => call.name !== "set_thread_archived" && call.name !== "send_message_to_thread"));
});

test('Desktop creation calls the official tools with the selected source identity', async t => {
  const f = await fixture(t, { creationTool: true });
  await f.app.readThread();
  const projects = await f.app.listProjects();
  const input = { target: { type: 'project', projectId: projects[0].projectId, environment: { type: 'local' } }, title: 'New task', prompt: 'Connect only.' };
  assert.deepEqual(await f.app.createThread(input), { threadId: '22222222-2222-4222-8222-222222222222', hostId: 'local' });
  const calls = await f.calls();
  assert.deepEqual(calls.find(call => call.name === 'create_thread').arguments, input);
  assert.ok(calls.every(call => call._meta['openai/threadId'] === f.threadId));
  assert.ok(!calls.some(call => call.name === 'send_message_to_thread'));
});

test('Desktop creation keeps queued IDs separate and does not retry malformed receipts', async t => {
  const f = await fixture(t, { creationTool: true });
  await f.set({ creation: { clientThreadId: 'queued-only' } });
  assert.deepEqual(await f.app.createThread({}), { clientThreadId: 'queued-only' });
  await f.set({ creation: { threadId: '22222222-2222-4222-8222-222222222222', hostId: 'remote' } });
  await assert.rejects(f.app.createThread({}), { code: 'desktop_create_unconfirmed' });
  assert.equal((await f.calls()).filter(call => call.name === 'create_thread').length, 2);
});

test('Desktop creation fails before calling unadvertised tools', async t => {
  const f = await fixture(t);
  await f.app.readThread();
  await assert.rejects(f.app.listProjects(), { code: 'desktop_create_unsupported' });
  await assert.rejects(f.app.createThread({}), { code: 'desktop_create_unsupported' });
  assert.ok((await f.calls()).every(call => !['create_thread', 'list_projects'].includes(call.name)));
});

test("repeated real SDK reads and client closes release the monitor abort signal", async t => {
  const controller = new AbortController();
  const options = { signal: controller.signal, findPipes: async () => [] };
  const f = await fixture(t, options);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "connect and tools/list settle cleanly");
  for (let cycle = 0; cycle < 4; cycle++) {
    const app = cycle ? await connectCodexApp(f.context, options) : f.app;
    try {
      for (let read = 0; read < 3; read++) {
        assert.equal((await app.readThread()).id, f.threadId);
        assert.equal(getEventListeners(controller.signal, "abort").length, 0, "settled read keeps no monitor listener");
      }
    } finally { await app.close(); }
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, "closed client is not retained");
  }
  assert.ok((await f.calls()).every(call => call.name !== "send_message_to_thread"));
});

test("the monitor still cancels an in-flight real SDK read and releases its listener", async t => {
  const controller = new AbortController();
  const f = await fixture(t, { signal: controller.signal, findPipes: async () => [] });
  await f.set({ hang: true });
  const pending = f.app.readThread();
  const rejected = assert.rejects(pending, /synthetic_monitor_cancel/);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1, "only pending work forwards cancellation");
  controller.abort(new Error("synthetic_monitor_cancel"));
  await rejected;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  await f.app.close();
});

test("failed real SDK connections release the monitor abort signal", async t => {
  const controller = new AbortController();
  const f = await fixture(t);
  const dead = path.join(f.root, "exits.mjs");
  await writeFile(dead, "process.exit(1);\n");
  const app = await connectCodexApp({ ...f.context, serverPath: dead }, { signal: controller.signal, findPipes: async () => [] });
  await assert.rejects(app.readThread(), { code: "desktop_connection_unavailable" });
  await app.close();
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("Desktop recovery reads only explicit failed-turn rate-limit and HTTP 402 evidence", async t => {
  const f = await fixture(t);
  const cases = [
    ["current Desktop error summary", { status: "failed", error: { message: "429 Too Many Requests: PRIVATE_UPSTREAM_BODY", additionalDetails: null } }, "rate_limit"],
    ["HTTP status", { status: "failed", error: { message: "HTTP 429: PRIVATE_UPSTREAM_BODY" } }, "rate_limit"],
    ["unexpected status", { status: "failed", error: { message: "unexpected status 429: PRIVATE_UPSTREAM_BODY" } }, "rate_limit"],
    ["exhausted retry summary", { status: "failed", error: { message: "exceeded retry limit, last status: 429 Too Many Requests, request id: PRIVATE_ID" } }, "rate_limit"],
    ...["insufficient_quota", "quota exhausted", "payment required", "insufficient balance", "余额不足",
      "You exceeded your current quota, please check your plan and billing details.", "You have exceeded your quota."].map(reason =>
      [`429 ${reason}`, { status: "failed", error: { message: `HTTP 429: high demand; ${reason}; PRIVATE_UPSTREAM_BODY` } }, "quota_exhausted"]),
    ...["authentication failed", "invalid_api_key", "permission denied"].map(reason =>
      [`429 ${reason}`, { status: "failed", error: { message: `HTTP 429: ${reason}; PRIVATE_UPSTREAM_BODY` } }, "other"]),
    ["429 policy violation", { status: "failed", error: { message: "HTTP 429: policy violation; PRIVATE_UPSTREAM_BODY" } }, "policy_rejection", "policy_violation"],
    ["429 wrapped quota", { status: "failed", error: { message: JSON.stringify({ error: { message: "HTTP 429: quota\nexhausted; PRIVATE_UPSTREAM_BODY" } }) } }, "quota_exhausted"],
    ["incomplete response stream", { status: "failed", error: { message: "stream disconnected before completion: stream closed before response.completed" } }, "stream_disconnected"],
    ["network response decode stream", { status: "failed", error: { message: "stream disconnected before completion: Transport error: network error: error decoding response body" } }, "stream_disconnected"],
    ["network request send stream", { status: "failed", error: { message: "stream disconnected before completion: error sending request for url (PRIVATE_ENDPOINT)" } }, "stream_disconnected"],
    ["relay timeout before response headers", { status: "failed", error: { message: "unexpected status 504 Gateway Timeout: 中转等上游 https://fixture.invalid 超时：等待响应时，600 秒内没有收到数据（channel_diagnostics_transport_error: upstream_timeout）, url: PRIVATE_ENDPOINT" } }, "stream_disconnected"],
    ["relay connection failure keeps its default", { status: "failed", error: { message: "unexpected status 502 Bad Gateway: 中转访问上游 https://fixture.invalid 失败：TLS 握手时连接被断开（channel_diagnostics_transport_error: upstream_connection_failed）, url: PRIVATE_ENDPOINT" } }, "other"],
    ["other gateway timeout", { status: "failed", error: { message: "unexpected status 504 Gateway Timeout: <html>PRIVATE_UPSTREAM_BODY</html>" } }, "other"],
    ["relay connection failure that timed out keeps its default", { status: "failed", error: { message: "unexpected status 502 Bad Gateway: 中转访问上游 https://fixture.invalid 失败：建立连接时超时（channel_diagnostics_transport_error: upstream_connection_failed）, url: PRIVATE_ENDPOINT" } }, "other"],
    ["gateway timeout naming only the relay type", { status: "failed", error: { message: "unexpected status 504 Gateway Timeout: 中转等上游 https://fixture.invalid 超时（channel_diagnostics_transport_error）, url: PRIVATE_ENDPOINT" } }, "other"],
    ["gateway timeout with a non-timeout relay code", { status: "failed", error: { message: "unexpected status 504 Gateway Timeout: PRIVATE_UPSTREAM_BODY（channel_diagnostics_transport_error: upstream_connection_failed）" } }, "other"],
    ["upstream gateway timeout body mentioning the relay type", { status: "failed", error: { message: "unexpected status 504 Gateway Timeout: {\"error\":{\"type\":\"channel_diagnostics_transport_error\",\"code\":\"upstream_timeout\",\"message\":\"PRIVATE_UPSTREAM_BODY\"}}" } }, "other"],
    ["relay timeout marker under a different status", { status: "failed", error: { message: "unexpected status 502 Bad Gateway: PRIVATE_UPSTREAM_BODY（channel_diagnostics_transport_error: upstream_timeout）" } }, "other"],
    ["wrapped incomplete stream", { status: "failed", error: { message: "PRIVATE_UPSTREAM_BODY: Stream disconnected before completion: stream closed before response.completed" } }, "stream_disconnected"],
    ["stream with explicit quota", { status: "failed", error: { message: "HTTP 402: stream disconnected before completion: stream closed before response.completed" } }, "quota_exhausted"],
    ["stream with explicit authorization failure", { status: "failed", error: { message: "HTTP 401: stream disconnected before completion: stream closed before response.completed" } }, "other"],
    ["stream with different explicit status", { status: "failed", error: { message: "HTTP 500: stream disconnected before completion: stream closed before response.completed" } }, "other"],
    ["different stream failure", { status: "failed", error: { message: "stream disconnected before completion: request rejected" } }, "other"],
    ["bare completed-event mention", { status: "failed", error: { message: "response.completed was missing from a fixture" } }, "other"],
    ["HTTP quota status", { status: "failed", error: { message: "HTTP 402: PRIVATE_UPSTREAM_BODY" } }, "quota_exhausted"],
    ["Desktop quota summary", { status: "failed", error: { message: "402 Payment Required: PRIVATE_UPSTREAM_BODY" } }, "quota_exhausted"],
    ["unexpected quota status", { status: "failed", error: { message: "unexpected status 402: PRIVATE_UPSTREAM_BODY" } }, "quota_exhausted"],
    ["Desktop rate limit exceeded", { status: "failed", error: { message: "Rate limit exceeded: PRIVATE_UPSTREAM_BODY" } }, "rate_limit"],
    ["outer status before rate limit text", { status: "failed", error: { message: "HTTP 500: Rate limit exceeded" } }, "other"],
    ["quota status before rate limit text", { status: "failed", error: { message: "HTTP 402: Rate limit exceeded" } }, "quota_exhausted"],
    ["different outer status", { status: "failed", error: { message: "HTTP 500: response mentions 429 Too Many Requests" } }, "other"],
    ["different outer quota status", { status: "failed", error: { message: "HTTP 500: response mentions 402 Payment Required" } }, "other"],
    ["generic quota message", { status: "failed", error: { message: "Rate limit reached" } }, "other"],
    ["bare number", { status: "failed", error: { message: "Build failed on line 429" } }, "other"],
    ["bare quota number", { status: "failed", error: { message: "Build failed on line 402" } }, "other"],
    ["unstructured error", { status: "failed", error: "HTTP 429" }, null],
    ["missing error", { status: "failed", error: null }, null],
    ["unknown error metadata", { status: "failed", error: { details: "HTTP 429", code: 429 } }, null],
    ["assistant and user mentions", { status: "failed", error: { message: "Build failed" }, items: [
      { type: "userMessage", text: "HTTP 429 and HTTP 402" }, { type: "agentMessage", text: "Rate limit exceeded, 429 Too Many Requests and 402 Payment Required" }] }, "other"],
    ["completed turn", { status: "completed", error: { message: "HTTP 429" } }, null],
    ["completed quota turn", { status: "completed", error: { message: "HTTP 402" } }, null],
    ["completed rate-limit text", { status: "completed", error: { message: "Rate limit exceeded" } }, null],
    ["completed stream text", { status: "completed", error: { message: "stream disconnected before completion: stream closed before response.completed" } }, null],
    ["interrupted stream text", { status: "interrupted", error: { message: "stream disconnected before completion: stream closed before response.completed" } }, null],
    ["active stream text", { status: "inProgress", error: { message: "stream disconnected before completion: stream closed before response.completed" } }, null],
    ["manual interruption", { status: "interrupted", error: { message: "HTTP 429" } }, null],
    ["active turn", { status: "inProgress", error: { message: "HTTP 429" } }, null],
  ];
  for (const [name, turn, failureKind, policyCode] of cases) await t.test(name, async () => {
    await f.set({ turns: [{ id: "latest-turn", ...turn }] });
    const state = await f.app.readThread();
    const category = failureKind === "rate_limit" ? "rate_limit" : failureKind === "stream_disconnected" ? "connection" : null;
    assert.deepEqual(state.latestTurn, { id: "latest-turn", status: turn.status, failureKind,
      ...(policyCode ? { policyCode } : {}), ...(category ? { category } : {}) });
    assert.doesNotMatch(JSON.stringify(state), /PRIVATE_UPSTREAM_BODY|items|additionalDetails|error/);
  });
});

test("Desktop systemError retains explicit failed-turn classification without chat content", async t => {
  const f = await fixture(t);
  await f.set({ status: { type: "systemError" }, turns: [{ id: "failed-rate-limit", status: "failed",
    error: { message: "Rate limit exceeded: PRIVATE_UPSTREAM_BODY" } }] });
  const state = await f.app.readThread();
  assert.equal(state.state, "systemError");
  assert.deepEqual(state.latestTurn, { id: "failed-rate-limit", status: "failed", failureKind: "rate_limit", category: "rate_limit" });
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE_UPSTREAM_BODY/);
});

test("incident observation includes a recently covered refusal without treating it as the latest turn", async t => {
  const f = await fixture(t);
  await f.set({ turns: [
    { id: "new-work", status: "inProgress", items: [{ type: "userMessage", text: "PRIVATE" }] },
    { id: "older-refusal", status: "failed", error: { codexErrorInfo: "cyberPolicy", message: "PRIVATE" } },
    { id: "done", status: "completed" },
  ] });
  const state = await f.app.readThread({ includePolicyEvents: true });
  assert.equal(state.latestTurn.id, "new-work"); assert.equal(state.latestTurn.status, "inProgress");
  assert.deepEqual(state.policyEvents.map(row => [row.id, row.policyCode]), [["older-refusal", "cyber_policy"]]);
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE/);
  const call = (await f.calls()).find(row => row.name === "read_thread");
  assert.equal(call.arguments.turnLimit, 3); assert.equal(call.arguments.includeOutputs, false);
});

test("missing, ambiguous, and unknown turn metadata never supplies recovery evidence", async t => {
  const f = await fixture(t);
  for (const input of [
    {}, { turns: null }, { turns: [{ status: "failed", error: { message: "HTTP 429" } }] },
    { turns: [{ id: "unknown", status: "unknown", error: { message: "HTTP 429" } }] },
    { turns: [{ id: "a", status: "failed" }, { id: "b", status: "completed" }] },
    { turns: [{ id: "a", status: "failed" }], page: { order: "oldest_first" } },
  ]) {
    await f.set(input);
    assert.equal((await f.app.readThread()).latestTurn, null);
  }
});

test("approval, user input, and archive state remain visible beside failure evidence", async t => {
  const f = await fixture(t);
  for (const flag of ["waitingOnApproval", "waitingOnUserInput"]) {
    await f.set({ status: { type: "active", activeFlags: [flag] } });
    assert.equal((await f.app.readThread()).needsAttention, true);
  }
  await f.set({ thread: { needsAttention: true } });
  assert.equal((await f.app.readThread()).needsAttention, true);
  for (const type of ["idle", "systemError"]) {
    await f.set({ archived: true, status: { type }, turns: [{ id: "archived-turn", status: "failed", error: { message: "HTTP 429" } }] });
    const state = await f.app.readThread();
    assert.equal(state.archived, true);
    assert.equal(state.needsAttention, false);
    assert.equal(state.latestTurn.failureKind, "rate_limit");
  }
});

test("the adapter limits history reads and sends without changing destination settings", async t => {
  const f = await fixture(t);
  await f.app.readThread();
  await f.app.send("Synthetic continue");
  const calls = await f.calls();
  assert.deepEqual(calls.map(call => call.name), ["read_thread", "list_archived_threads", "send_message_to_thread"]);
  assert.deepEqual(calls.find(call => call.name === "read_thread").arguments,
    { threadId: f.threadId, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 });
  assert.deepEqual(calls.at(-1).arguments, { threadId: f.threadId, prompt: "Synthetic continue" });
  assert.ok(calls.every(call => call._meta["openai/threadId"] === f.threadId));
});

test("a removed Desktop Node is replaced by Bridge's running Node for real adapter reads", async t => {
  const f = await fixture(t);
  const app = await connectCodexApp({ ...f.context, nodePath: path.join(f.root, "removed-app-node.exe") },
    { findPipes: async () => [] });
  try {
    assert.equal((await app.readThread()).id, f.threadId);
    assert.equal(app.context.nodePath, process.execPath);
    assert.equal(app.context.serverPath, f.context.serverPath);
    assert.equal(app.context.pipePath, f.context.pipePath);
    assert.ok((await f.calls()).every(call => call.name !== "send_message_to_thread"));
  } finally { await app.close(); }
});

test("a removed adapter version is rediscovered only inside its original official cache", async t => {
  const f = await fixture(t);
  const cache = path.join(f.root, "custom profile", "plugins/cache/openai-bundled/codex-app-tools");
  const newest = path.join(cache, "2.0", "server.mjs");
  await mkdir(path.dirname(newest), { recursive: true });
  await writeFile(newest, await readFile(f.context.serverPath));
  const app = await connectCodexApp({ ...f.context, serverPath: path.join(cache, "1.0", "server.mjs"),
    nodePath: path.join(f.root, "removed-app-node.exe") }, { findPipes: async () => [] });
  try {
    assert.equal((await app.readThread()).id, f.threadId);
    assert.equal(app.context.serverPath, newest);
    assert.equal(app.context.nodePath, process.execPath);
    assert.ok((await f.calls()).every(call => call._meta["openai/threadId"] === f.threadId && call.name !== "send_message_to_thread"));
  } finally { await app.close(); }
});

test("pipe discovery is local, exact and deduplicated", async () => {
  const name = "codex-browser-use-11111111-1111-4111-8111-111111111111";
  const pipe = "\\\\.\\pipe\\" + name;
  let reads = 0;
  const list = async directory => { reads++; assert.equal(directory, "\\\\.\\pipe\\");
    return [name, "unrelated", name + "-other", "codex-browser-use-invalid"]; };
  assert.deepEqual(await discoverCodexAppPipes({ env: { CODEX_APP_TOOLS_PIPE_PATH: pipe }, platform: "win32", list }), [pipe]);
  assert.equal(reads, 1);
  assert.deepEqual(await discoverCodexAppPipes({ env: {}, platform: "linux", list }), []);
  assert.equal(reads, 1, "other platforms do not scan Windows pipes");
});

test("an app restart reconnects status reads to the same task and rejects other targets", async () => {
  const context = { threadId: "11111111-1111-4111-8111-111111111111", pipePath: "old", serverPath: "adapter", nodePath: "node" };
  const connections = [], closed = [], sends = [];
  let live = "new";
  const connect = async candidate => {
    connections.push(candidate);
    return {
      async readThread() {
        if (candidate.pipePath === "wrong") return { id: "22222222-2222-4222-8222-222222222222" };
        if (candidate.pipePath !== live) throw new Error("closed app");
        return { id: context.threadId, state: "active", archived: false };
      },
      async send(prompt) { sends.push({ pipePath: candidate.pipePath, prompt }); },
      async close() { closed.push(candidate.pipePath); },
    };
  };
  const app = await connectCodexApp(context, { connect, findPipes: async () => ["old", "wrong", live] });
  assert.equal((await app.readThread()).id, context.threadId);
  assert.equal(app.context.pipePath, "new");
  assert.deepEqual(closed, ["old", "wrong"]);
  assert.deepEqual(sends, [], "discovery only reads state");
  live = "new-again";
  await app.readThread();
  assert.equal(app.context.pipePath, live, "another restart is also discovered");
  assert.ok(connections.every(candidate => candidate.threadId === context.threadId && candidate.nodePath === "node" && candidate.serverPath === "adapter"));
  await app.send("continue");
  assert.deepEqual(sends, [{ pipePath: live, prompt: "continue" }]);
  await app.close();
});

test("unavailable apps can recover later but uncertain sends are never retried", async () => {
  const context = { threadId: "66666666-6666-4666-8666-666666666666", pipePath: "old" };
  let available = false, discoveries = 0, sends = 0;
  const app = await connectCodexApp(context, {
    findPipes: async () => { discoveries++; return available ? ["new"] : []; },
    connect: async candidate => ({
      readThread: async () => {
        if (!available || candidate.pipePath === "old") throw new Error("not connected");
        return { id: context.threadId, state: "idle", archived: false };
      },
      send: async () => { sends++; throw new Error("response lost"); }, close: async () => {},
    }),
  });
  await assert.rejects(app.readThread(), { code: "desktop_connection_unavailable" });
  available = true;
  await app.readThread();
  const before = discoveries;
  await assert.rejects(app.send("continue"), /response lost/);
  assert.equal(sends, 1);
  assert.equal(discoveries, before, "send does not reconnect or repeat");
  await app.close();
});

test("a stale pipe that cannot be reached at all is replaced by the restarted app", async () => {
  const context = { threadId: "33333333-3333-4333-8333-333333333333", pipePath: "old" };
  const app = await connectCodexApp(context, { findPipes: async () => ["old", "new"],
    connect: async candidate => {
      if (candidate.pipePath === "old") throw Object.assign(new Error("gone"), { code: "desktop_connection_unavailable" });
      return { readThread: async () => ({ id: context.threadId }), send: async () => {}, close: async () => {} };
    },
  });
  assert.equal((await app.readThread()).id, context.threadId);
  assert.equal(app.context.pipePath, "new");
  await app.close();
});

test("a saved pipe that answers with a refusal is not replaced by scanning", async () => {
  for (const code of ["desktop_request_rejected", "desktop_target_unavailable"]) {
    const context = { threadId: "44444444-4444-4444-8444-444444444444", pipePath: "old" };
    let scans = 0;
    const app = await connectCodexApp(context, { findPipes: async () => { scans++; return ["new"]; },
      connect: async () => ({ readThread: async () => { throw Object.assign(new Error(code), { code }); },
        send: async () => {}, close: async () => {} }),
    });
    await assert.rejects(app.readThread(), { code });
    assert.equal(scans, 0, code + " keeps the real error and starts no adapters");
    assert.equal(app.context.pipePath, "old");
  }
});

test("a failed scan backs off, and one scan is bounded without cutting off the accepted connection", async () => {
  const context = { threadId: "55555555-5555-4555-8555-555555555555", pipePath: "old" };
  let clock = 1000, scans = 0, live = null;
  const signals = [];
  const connect = async (candidate, { signal } = {}) => {
    if (candidate.pipePath === "old") throw new Error("gone");
    signals.push(signal);
    return { readThread: async () => {
      if (candidate.pipePath === "hang" && !live) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      if (candidate.pipePath !== live) throw new Error("not this one");
      return { id: context.threadId };
    }, send: async () => signal.aborted, close: async () => {} };
  };
  const options = { connect, now: () => clock, scanBackoffMs: 15000, scanBudgetMs: 50,
    findPipes: async () => { scans++; return ["hang", "other", "new"]; } };
  const first = await connectCodexApp(context, options);
  const started = Date.now();
  await assert.rejects(first.readThread(), { code: "desktop_connection_unavailable" });
  assert.ok(Date.now() - started < 5000, "a hanging candidate ends the scan at its budget");
  assert.equal(scans, 1);
  live = "new";
  clock += 14999;
  await assert.rejects((await connectCodexApp(context, options)).readThread(), { code: "desktop_connection_unavailable" });
  assert.equal(scans, 1, "no adapters start during the backoff");
  clock += 1;
  const second = await connectCodexApp(context, options);
  assert.equal((await second.readThread()).id, context.threadId);
  assert.equal(scans, 2);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(await second.send("continue"), false, "the scan budget never aborts a later send");
  await second.close();
});

test("a failed scan with one saved adapter does not hold back another binding of the same task", async () => {
  const threadId = "88888888-8888-4888-8888-888888888888";
  const stale = { threadId, pipePath: "old", serverPath: "removed-adapter", nodePath: "node" };
  const valid = { threadId, pipePath: "old", serverPath: "adapter", nodePath: "node" };
  const options = { now: () => 1000, findPipes: async () => ["new"],
    connect: async candidate => {
      if (candidate.pipePath === "old" || candidate.serverPath === "removed-adapter") throw new Error("cannot start");
      return { readThread: async () => ({ id: threadId }), send: async () => {}, close: async () => {} };
    } };
  await assert.rejects((await connectCodexApp(stale, options)).readThread(), { code: "desktop_connection_unavailable" });
  const app = await connectCodexApp(valid, options);
  assert.equal((await app.readThread()).id, threadId);
  assert.equal(app.context.pipePath, "new");
});

test("a candidate that never answers cannot hide the ones listed after it", async () => {
  const context = { threadId: "99999999-9999-4999-8999-999999999999", pipePath: "old" };
  let clock = 0;
  const tried = [];
  const options = { now: () => clock, scanBudgetMs: 30, findPipes: async () => ["hang-1", "hang-2", "new"],
    connect: async (candidate, { signal } = {}) => {
      if (candidate.pipePath === "old") throw new Error("gone");
      tried.push(candidate.pipePath);
      return { readThread: async () => {
        if (candidate.pipePath !== "new") await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        if (signal.aborted) throw new Error("cut off");
        return { id: context.threadId };
      }, send: async () => {}, close: async () => {} };
    } };
  for (let scan = 0; scan < 2; scan++) {
    await assert.rejects((await connectCodexApp(context, options)).readThread(), { code: "desktop_connection_unavailable" });
    clock += 15000;
  }
  const app = await connectCodexApp(context, options);
  assert.equal((await app.readThread()).id, context.threadId);
  assert.deepEqual(tried, ["hang-1", "hang-2", "new"], "each scan continues after the last candidate tried");
});

test("cancelling a reconnect closes its candidate and does not expose a new connection", async () => {
  const controller = new AbortController();
  const context = { threadId: "77777777-7777-4777-8777-777777777777", pipePath: "old" };
  const closed = [];
  const app = await connectCodexApp(context, { signal: controller.signal, findPipes: async () => ["new"],
    connect: async candidate => ({
      readThread: async () => {
        if (candidate.pipePath === "old") throw new Error("not connected");
        controller.abort(); return { id: context.threadId };
      },
      send: async () => { throw new Error("must not send"); }, close: async () => { closed.push(candidate.pipePath); },
    }),
  });
  await assert.rejects(app.readThread(), { code: "desktop_connection_unavailable" });
  assert.equal(app.context.pipePath, "old");
  assert.deepEqual(closed, ["old", "new"]);
  await app.close();
});
