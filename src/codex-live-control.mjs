import { spawn } from "node:child_process";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { readFile, writeFile, unlink } from "node:fs/promises";
import path from "node:path";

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
