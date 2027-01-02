import { spawn } from "node:child_process";
import { settledHandoffTurn } from "./codex-handoff-parity.mjs";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

// Only an owned server used by the TUI can control that TUI's turn. A metadata
// helper with the same CODEX_HOME is a different server and is never a fallback.
const descriptorPath = record => path.join(record.homeDirectory, ".bridge-native-control.json");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = code => { throw Object.assign(new Error(code), { code }); };
export const manualStopHeld = record => record.manualStop?.hold === true
  && record.manualStop.runId === record.runId && record.manualStop.sessionId === record.nativeSessionId;
export const controlledCodexRun = record => record.nativeControlEnabled === true
  && record.nativeControl?.runId === record.runId && record.nativeControl.state === "ready";
export const ownedCodexThreadSource = (record, thread) => thread?.source === "cli"
  || thread?.source === "vscode" && thread.id === record.nativeSessionId
    && (controlledCodexRun(record) || record.controlledNativeSessionIds?.includes(thread.id));

export async function connectCodexControl(url, token, { WebSocketClass = globalThis.WebSocket, timeoutMs = 10000 } = {}) {
  if (!/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(url) || !/^[0-9a-f]{64}$/.test(token)) fail("native_control_unavailable");
  // Node's WebSocketInit supports headers. Never put the capability in the URL,
  // terminal record, public projection, logs, or the TUI's command line.
  const socket = new WebSocketClass(url, { headers: { Authorization: `Bearer ${token}` } });
  const pending = new Map();
  let sequence = 0, closed = false;
  const rejectAll = () => {
    closed = true;
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(Object.assign(new Error("native_control_unconfirmed"), { code: "native_control_unconfirmed" })); }
    pending.clear();
  };
  socket.addEventListener("close", rejectAll);
  socket.addEventListener("error", rejectAll);
  socket.addEventListener("message", event => {
    if (typeof event.data !== "string" || Buffer.byteLength(event.data) > 2 * 1024 * 1024) { socket.close(); rejectAll(); return; }
    let message;
    try { message = JSON.parse(event.data); } catch { socket.close(); rejectAll(); return; }
    const entry = pending.get(message.id);
    if (!entry) return; // No event bodies or private transcript retained.
    clearTimeout(entry.timer); pending.delete(message.id);
    if (message.error) entry.reject(Object.assign(new Error("native_control_rejected"), { code: "native_control_rejected", rpcCode: message.error.code }));
    else entry.resolve(message.result);
  });
  const close = () => { rejectAll(); socket.close(); };
  try {
    await new Promise((resolve, reject) => {
      const done = fn => () => { clearTimeout(timer); socket.removeEventListener("open", opened); socket.removeEventListener("error", failed); socket.removeEventListener("close", failed); fn(); };
      const opened = done(resolve), failed = done(() => reject(Object.assign(new Error("native_control_unavailable"), { code: "native_control_unavailable" })));
      const timer = setTimeout(failed, timeoutMs);
      socket.addEventListener("open", opened, { once: true }); socket.addEventListener("error", failed, { once: true }); socket.addEventListener("close", failed, { once: true });
    });
    const request = (method, params = {}) => new Promise((resolve, reject) => {
      if (closed || socket.readyState !== 1) { reject(Object.assign(new Error("native_control_unavailable"), { code: "native_control_unavailable" })); return; }
      const id = ++sequence, timer = setTimeout(() => {
        pending.delete(id); reject(Object.assign(new Error("native_control_unconfirmed"), { code: "native_control_unconfirmed" }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { socket.send(JSON.stringify({ id, method, params })); }
      catch { clearTimeout(timer); pending.delete(id); reject(Object.assign(new Error("native_control_unconfirmed"), { code: "native_control_unconfirmed" })); }
    });
    const handshake = await request("initialize", { clientInfo: { name: "cli-link-control", version: "1" }, capabilities: { experimentalApi: true } });
    socket.send(JSON.stringify({ method: "initialized" }));
    return { request, close, userAgent: handshake?.userAgent };
  } catch (error) { close(); throw error; }
}

export async function withCodexLiveControl(record, work, deps = {}) {
  const control = record.nativeControl;
  if (!control || control.state !== "ready" || control.runId !== record.runId || !UUID.test(control.id ?? "")) fail("native_control_unsupported");
  let descriptor;
  try { descriptor = JSON.parse(await readFile(descriptorPath(record), "utf8")); } catch { fail("native_control_unavailable"); }
  if (descriptor.id !== control.id || descriptor.runId !== record.runId || descriptor.terminalId !== record.id
    || descriptor.pid !== control.pid) fail("native_control_changed");
  const client = await connectCodexControl(descriptor.url, descriptor.token, deps);
  try { return await work(client.request); } finally { client.close(); }
}

const directoryKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function verifyControlThread(record, thread, states) {
  if (thread?.id !== record.nativeSessionId || !ownedCodexThreadSource(record, thread) || thread.archived
    || typeof thread.cwd !== "string" || directoryKey(thread.cwd) !== directoryKey(record.cwd)
    || !states.includes(thread.status?.type)) fail("native_control_changed");
}

// Metadata from the SAME live server, without thread/resume or loading history.
// A persisted interrupted turn from another helper must never satisfy this read.
export async function inspectCodexLiveTurn(record, deps = {}) {
  return (deps.withLiveControl ?? withCodexLiveControl)(record, async request => {
    const { thread } = await request("thread/read", { threadId: record.nativeSessionId, includeTurns: false });
    verifyControlThread(record, thread, ["active", "idle"]);
    const page = await request("thread/turns/list", { threadId: record.nativeSessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    const turn = page.data?.[0];
    if (!UUID.test(turn?.id ?? "")) fail("native_control_changed");
    return { source: "owned_live_server", threadId: thread.id, threadStatus: thread.status.type,
      id: turn.id, status: turn.status, controlId: record.nativeControl.id };
  }, deps);
}

// A handoff requires an idle thread and an empty queue on the same owned
// server. This snapshot still has to be rechecked before any stop is committed.
export async function inspectCodexHandoffTurn(record, deps = {}) {
  if (!record || !controlledCodexRun(record)) fail("native_control_unsupported");
  const { id: terminalId, runId, nativeSessionId: sessionId, nativeControl: control } = record;
  const { id: controlId, pid } = control;
  if (![terminalId, runId, sessionId, controlId].every(id => UUID.test(id ?? ""))
    || !Number.isSafeInteger(pid) || pid <= 0 || pid !== record.cliPid || typeof record.cwd !== "string")
    fail("native_control_changed");

  return (deps.withLiveControl ?? withCodexLiveControl)(record, async request => {
    const identity = { terminalId, runId, sessionId };
    const verifyIdle = async () => {
      const response = await request("thread/read", { threadId: sessionId, includeTurns: false });
      if (response?.partial === true) fail("native_control_changed");
      verifyControlThread(record, response?.thread, ["idle"]);
    };
    await verifyIdle();
    const queue = await request("thread/queue/list", { threadId: sessionId, limit: 1 });
    if (!Array.isArray(queue?.data) || queue.data.length > 1 || queue.partial === true
      || queue.nextCursor != null && (typeof queue.nextCursor !== "string" || !queue.nextCursor)) fail("native_control_changed");
    if (queue.data.length || queue.nextCursor) return { ...identity, queueEmpty: false };
    if (!emptyHandoffPage(queue)) fail("native_control_changed");

    const page = await request("thread/turns/list", { threadId: sessionId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    if (!Array.isArray(page?.data) || page.data.length !== 1 || page.partial === true) fail("native_control_changed");
    const turn = page.data[0];
    const startedAt = Number.isFinite(turn?.startedAt) ? turn.startedAt * 1000 : null;
    // Reconstructed failures may omit the end time. Only the same verified
    // limit stop may supply it; settledHandoffTurn still binds ID and status.
    const stop = deps.limitStop;
    const completedAt = typeof turn?.completedAt === "number" ? turn.completedAt * 1000
      : turn?.completedAt == null && stop && (turn?.startedAt == null || startedAt !== null && startedAt <= stop.completedAt)
        ? stop.completedAt : null;
    if (!UUID.test(turn?.id ?? "") || !settledHandoffTurn({ ...turn, completedAt }, deps.limitStop) || turn.itemsView !== "notLoaded"
      || !Array.isArray(turn.items) || turn.items.length || !Number.isSafeInteger(completedAt) || completedAt <= 0)
      fail("native_control_changed");
    await verifyIdle();
    return { ...identity, queueEmpty: true, turn: { source: "owned_live_server", threadId: sessionId,
      threadStatus: "idle", id: turn.id, status: turn.status, controlId, completedAt,
      ...(Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= completedAt ? { startedAt } : {}) } };
  }, deps);
}

// v2 requires a null next cursor at the end. A missing cursor or a
// truncated empty page cannot prove there is no outstanding work.
function emptyHandoffPage(page) {
  return Array.isArray(page?.data) && !page.data.length && page.nextCursor === null
    && page.prevCursor == null && page.backwardsCursor == null && page.partial !== true;
}

// Older replies omit threadId. An explicit identity cannot be overwritten
// with the requested one when converting native rows into handoff evidence.
const conflictingThread = (row, threadId) => row?.threadId != null && row.threadId !== threadId;

function verifyHandoffTarget(record) {
  if (!controlledCodexRun(record) || ![record.id, record.runId, record.nativeSessionId, record.nativeControl.id]
    .every(value => typeof value === "string" && UUID.test(value))
    || !Number.isSafeInteger(record.cliPid) || record.cliPid < 1 || record.cliPid !== record.nativeControl.pid
    || typeof record.cwd !== "string" || !path.isAbsolute(record.cwd)) fail("native_control_changed");
}

function verifyTargetThread(record, reply, states) {
  const thread = reply?.thread;
  verifyControlThread(record, thread, states);
  if (conflictingThread(reply, record.nativeSessionId) || conflictingThread(thread, record.nativeSessionId)
    || reply.partial === true || thread.turns?.length || thread.forkedFromId || thread.parentThreadId
    || thread.attachedToThreadId || thread.ephemeral) fail("native_control_changed");
}

// A fresh target has no prior turns at all. Check this through its own
// control connection, never the stopped source's endpoint or a history helper.
export async function inspectCodexHandoffTarget(record, { withLiveControl, observe, signal }) {
  verifyHandoffTarget(record);
  const threadId = record.nativeSessionId;
  return withLiveControl(record, async request => {
    const idle = async () => {
      signal.throwIfAborted();
      const reply = await request("thread/read", { threadId, includeTurns: false });
      verifyTargetThread(record, reply, ["idle"]);
      // An idle thread need not accept direct input. This is a preflight
      // requirement only: the destination may be busy at readback.
      if (reply.thread.canAcceptDirectInput !== true) fail("native_control_changed");
    };
    await idle();
    signal.throwIfAborted();
    const proof = observe && await observe(request);
    signal.throwIfAborted();
    const queue = await request("thread/queue/list", { threadId, limit: 1 });
    if (!emptyHandoffPage(queue) || conflictingThread(queue, threadId)) fail("native_control_changed");
    signal.throwIfAborted();
    const turns = await request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
    if (!emptyHandoffPage(turns) || conflictingThread(turns, threadId)) fail("native_control_changed");
    await idle();
    signal.throwIfAborted();
    return { empty: true, proof };
  });
}

// Never release the checked connection and re-resolve a destination for
// queue/add. Host return values cannot substitute for the verified callback.
export async function withCodexHandoffTarget(record, { withLiveControl, observe, signal }, work) {
  verifyHandoffTarget(record);
  let open = true, entered = false, submitted = false, confirmed = false;
  const check = async request => {
    let checked;
    try {
      checked = await inspectCodexHandoffTarget(record, { withLiveControl: (_, read) => read(request), observe, signal });
    } catch (error) {
      // Return a preflight refusal only before the sender has been invoked.
      if (error?.code === "native_control_changed") return false;
      throw error;
    }
    if (!open) return false;
    const queue = async ({ clientUserMessageId, prompt }) => {
      if (!open || submitted || !observe || signal.aborted) return false;
      submitted = true;
      const result = await request("thread/queue/add", { threadId: record.nativeSessionId, clientUserMessageId,
        input: [{ type: "text", text: prompt, text_elements: [] }] });
      const item = result?.queuedSubmission;
      if (signal.aborted || result?.partial === true || conflictingThread(result, record.nativeSessionId)
        || conflictingThread(item, record.nativeSessionId) || !UUID.test(item?.id ?? "") || item.clientUserMessageId !== clientUserMessageId
        || handoffText(item.input) !== prompt) return false;
      return { queueId: item.id };
    };
    confirmed = await work(checked.proof, queue) === true;
    return confirmed;
  };
  try {
    await withLiveControl(record, request => {
      if (!open || entered || signal.aborted) return false;
      entered = true;
      const operation = check(request);
      operation.catch(() => {}); // A host can abandon the callback.
      return operation;
    });
  } finally { open = false; }
  return confirmed;
}

// Only a single, literal text input can be the instruction sent by the
// handoff executor. Do not concatenate fragments or strip attachments.
function handoffText(parts) {
  const part = Array.isArray(parts) && parts.length === 1 && parts[0];
  if (part?.type !== "text" || typeof part.text !== "string" || !Array.isArray(part.text_elements)
    || part.text_elements.length) fail("native_control_changed");
  return part.text;
}

// App-server v2 uses clientUserMessageId/input in the queue and clientId/content
// on the first user item. The executor compares both ID and text in memory.
// Never return the rest of the thread, assistant items, error or settings.
export async function readCodexHandoffDelivery(record, { withLiveControl, signal }) {
  verifyHandoffTarget(record);
  signal.throwIfAborted();
  const threadId = record.nativeSessionId;
  const identity = { source: "owned_live_server", terminalId: record.id, runId: record.runId,
    sessionId: threadId, controlId: record.nativeControl.id };
  return withLiveControl(record, async request => {
    const read = async (method, options) => {
      signal.throwIfAborted();
      const reply = await request(method, { threadId, ...options });
      signal.throwIfAborted();
      if (!reply || reply.partial === true || conflictingThread(reply, threadId)) fail("native_control_changed");
      return reply;
    };
    const verify = async () => verifyTargetThread(record, await read("thread/read", { includeTurns: false }), ["idle", "active"]);
    const single = (page, allowTurnAnchor = false) => {
      // A backwards anchor on the oldest actual turn is not a continuation
      // page. Neither an empty result nor a queue can have such an anchor.
      const anchor = page.backwardsCursor;
      if (!Array.isArray(page.data) || page.data.length > 1 || page.nextCursor !== null || page.prevCursor != null
        || anchor != null && !(allowTurnAnchor && page.data.length && typeof anchor === "string" && anchor.trim())
        || page.data.length && (!UUID.test(page.data[0]?.id ?? "") || conflictingThread(page.data[0], threadId)))
        fail("native_control_changed");
      return page.data[0];
    };
    const queue = async () => {
      const item = single(await read("thread/queue/list", { limit: 1 }));
      if (!item) return null;
      if (!UUID.test(item.clientUserMessageId ?? "")) fail("native_control_changed");
      return { id: item.id, clientUserMessageId: item.clientUserMessageId, text: handoffText(item.input), threadId, status: "queued" };
    };
    await verify();
    const firstQueuedTurn = await queue();
    const turn = single(await read("thread/turns/list",
      { limit: 1, sortDirection: "asc", itemsView: "summary", deferImages: true }), true);
    if (!isDeepStrictEqual(firstQueuedTurn, await queue())) fail("native_control_changed");
    await verify();
    if (!turn) return { ...identity, firstTurn: null, firstQueuedTurn };
    if (firstQueuedTurn || turn.itemsView !== "summary" || !Array.isArray(turn.items)
      || turn.items.slice(1).some(item => item?.type === "userMessage")) fail("native_control_changed");
    const message = turn.items[0];
    if (message?.type !== "userMessage" || conflictingThread(message, threadId)
      || !UUID.test(message.id ?? "") || !UUID.test(message.clientId ?? ""))
      fail("native_control_changed");
    return { ...identity, firstTurn: { id: turn.id, threadId, status: turn.status,
      items: [{ type: "userMessage", id: message.id, clientUserMessageId: message.clientId, text: handoffText(message.content) }] } };
  });
}

export function ownedIdleHandoffTurn(record, turn) {
  return controlledCodexRun(record) && UUID.test(record.nativeControl.id ?? "")
    && Number.isSafeInteger(record.cliPid) && record.cliPid > 0 && record.nativeControl.pid === record.cliPid
    && turn?.source === "owned_live_server" && turn.controlId === record.nativeControl.id
    && turn.threadId === record.nativeSessionId && turn.threadStatus === "idle" && UUID.test(turn.id ?? "");
}

export async function interruptCodexLiveTurn(record, target, deps = {}) {
  return (deps.withLiveControl ?? withCodexLiveControl)(record, async request => {
    // The server checks the active turn atomically. Do not send empty turnId,
    // which has weaker startup-cancellation acknowledgement semantics.
    if (!UUID.test(target.turnId ?? "") || target.sessionId !== record.nativeSessionId) fail("native_control_changed");
    if (deps.beforeInterrupt && !await deps.beforeInterrupt()) return { state: "not_sent", code: "native_control_changed" };
    try {
      await request("turn/interrupt", { threadId: target.sessionId, turnId: target.turnId });
    } catch (error) {
      // An explicit protocol rejection is not a transport timeout. A timeout
      // may have taken effect and must remain held without an automatic retry.
      return { state: error.code === "native_control_rejected" && error.rpcCode === -32600 ? "not_sent" : "unconfirmed", code: error.code };
    }
    // rust-v0.153.4 delays this response until TurnAborted for an exact turn ID.
    const result = { state: "confirmed", confirmation: "native_turn_aborted", background: { state: "unknown" } };
    try {
      const page = await request("thread/backgroundTerminals/list", { threadId: target.sessionId, limit: 1 });
      if (Array.isArray(page.data)) result.background = { state: page.data.length || page.nextCursor ? "running" : "none" };
    } catch { /* A stopped turn is not proof that independent background shells stopped. */ }
    return result;
  }, deps);
}

// Convert the EXISTING launch options. Both sides retain the same CODEX_HOME,
// channel, model, MCP, hooks, cwd and permissions. No provider credentials copied.
export function codexControlArgs(args) {
  const server = [], client = [], permissions = {};
  const fields = { "--model": "model", "--sandbox": "sandbox_mode", "--ask-for-approval": "approval_policy" };
  const resuming = args[0] === "resume";
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (Object.hasOwn(fields, flag)) {
      const value = args[++index];
      server.push("-c", `${fields[flag]}=${JSON.stringify(value)}`);
      if (!resuming || flag === "--model") client.push(flag, value);
      else if (flag === "--sandbox") permissions.sandbox = value;
      else permissions.approvalPolicy = value;
    } else if (flag === "-c") {
      const config = args[++index];
      server.push(flag, config);
      client.push(flag, config);
    } else if (flag === "--cd" || flag === "resume") client.push(flag, args[++index]);
    else if (flag.startsWith("-")) fail("native_control_launch_unsupported");
    else client.push(flag);
  }
  return { server, client, permissions };
}

export async function controlledClientArgs(record, args, parsed, connection) {
  const version = /^cli-link-control\/(\d+)\.(\d+)\.\d+\b/.exec(connection.userAgent);
  if (args[0] !== "resume" || !version || Number(version[1]) === 0 && Number(version[2]) < 177) return args;
  const { client, permissions } = parsed;
  if (!permissions.sandbox && !permissions.approvalPolicy) return client;
  const threadId = record.nativeSessionId;
  if (!UUID.test(threadId) || args[1] !== threadId) fail("native_control_changed");
  const { thread } = await connection.request("thread/read", { threadId, includeTurns: false });
  verifyControlThread(record, thread, ["notLoaded", "idle"]);
  const resumed = await connection.request("thread/resume", { threadId, excludeTurns: true, cwd: record.cwd, ...permissions });
  verifyControlThread(record, resumed.thread, ["idle"]);
  const policies = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
  if (typeof resumed.cwd !== "string" || directoryKey(resumed.cwd) !== directoryKey(record.cwd)
    || permissions.approvalPolicy && resumed.approvalPolicy !== permissions.approvalPolicy
    || permissions.sandbox && resumed.sandbox?.type !== policies[permissions.sandbox]) fail("native_control_changed");
  return client;
}

// Explicit opt-in at the next stopped-window launch; never hot-convert a TUI.
// The upstream WS/TUI transport is experimental, so ordinary launches retain
// their existing in-process backend until this mode is selected deliberately.
export async function startCodexLiveControl(record, command, env, deps = {}) {
  const token = randomBytes(32).toString("hex"), id = randomUUID();
  const parsed = codexControlArgs(command.args);
  const args = ["app-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token",
    "--ws-token-sha256", createHash("sha256").update(token).digest("hex"), ...parsed.server];
  const child = (deps.spawn ?? spawn)(command.command, args, { cwd: record.cwd, env,
    windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  child.stdin?.on("error", () => {});
  let exited = false;
  const exit = new Promise(resolve => { child.once("exit", () => { exited = true; resolve(); }); child.once("error", () => { exited = true; resolve(); }); });
  const close = async () => {
    // Lifecycle shutdown only, after the TUI exits. This is NOT a turn interrupt.
    child.stdin?.end();
    if (!exited) {
      if ((deps.platform ?? process.platform) === "win32") {
        const killer = (deps.spawn ?? spawn)("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", () => {});
      } else child.kill("SIGTERM");
      let timer;
      await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); clearTimeout(timer);
      if (!exited) fail("termination_unconfirmed");
    }
    const current = await readFile(descriptorPath(record), "utf8").then(JSON.parse).catch(() => null);
    if (current?.id === id) await unlink(descriptorPath(record));
  };
  try {
    const url = await new Promise((resolve, reject) => {
      let tail = "";
      const timer = setTimeout(() => finish(false), deps.startTimeoutMs ?? 10000);
      const finish = url => { clearTimeout(timer); child.stderr.off("data", data); child.off("error", failed); child.off("exit", failed); url ? resolve(url) : reject(Object.assign(new Error("native_control_start_failed"), { code: "native_control_start_failed" })); };
      const failed = () => finish(false);
      const data = chunk => {
        tail = (tail + chunk.toString().replace(/\x1b\[[0-9;]*m/g, "")).slice(-4096);
        const found = tail.match(/listening on:\s*(ws:\/\/127\.0\.0\.1:[1-9][0-9]{0,4})\b/);
        if (found) finish(found[1]);
      };
      child.stderr.on("data", data); child.once("error", failed); child.once("exit", failed);
    });
    child.stderr.resume();
    const connection = await connectCodexControl(url, token, deps);
    let remoteArgs;
    try { remoteArgs = await controlledClientArgs(record, command.args, parsed, connection); }
    finally { connection.close(); }
    await writeFile(descriptorPath(record), JSON.stringify({ id, runId: record.runId, terminalId: record.id, pid: child.pid, url, token }), { mode: 0o600 });
    return { public: { id, runId: record.runId, pid: child.pid, state: "ready", protocol: "codex_app_server_v2" },
      command: { ...command, args: ["--remote", url, "--remote-auth-token-env", "CLI_LINK_CODEX_CONTROL_TOKEN", ...remoteArgs] },
      env: { ...env, CLI_LINK_CODEX_CONTROL_TOKEN: token }, close };
  } catch (error) { await close(); throw error; }
}
