import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { accountConcurrencyLimit, azureResourceMismatch, customRetryRule, failureHttpStatus, imageCountLimit, incompleteStream, invalidEncryptedContent, overloadedStream, recoveryBlockReason, relayUpstreamTimeout, serviceTemporarilyUnavailable, sessionBindingInvalidated, sseIdleTimeout, upstreamInvalidRequest, upstreamRequestFailed } from "./recovery-errors.mjs";
import { policyRejection, policyReason } from "./recovery-errors.mjs";
import { recoveryRulePhrases, normalizeRecoveryRules, recoveryRuleEvidence } from "./recovery-rules.mjs";

const THREAD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const desktopError = (code) => Object.assign(new Error(code), { code });
const isFile = file => typeof file === "string" && file
  ? stat(file).then(value => value.isFile(), () => false) : Promise.resolve(false);

async function installedAppAdapter(cache) {
  const entries = await readdir(cache, { withFileTypes: true }).catch(() => []);
  const versions = entries.filter(entry => entry.isDirectory()).map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const serverPath = path.join(cache, version, "server.mjs");
    if (await isFile(serverPath)) return serverPath;
  }
  return null;
}

async function refreshMissingRuntime(context) {
  const next = { ...context };
  // App updates may remove the bundled Node used when this binding was created.
  // The running Bridge already has a usable Node; do not depend on PATH/global installs.
  if (context.nodePath && !await isFile(context.nodePath)) next.nodePath = process.execPath;
  if (context.serverPath && !await isFile(context.serverPath)) {
    const cache = path.dirname(path.dirname(context.serverPath));
    // Reuse this binding's official adapter cache, including a custom CODEX_HOME.
    if (path.basename(cache) === "codex-app-tools" && path.basename(path.dirname(cache)) === "openai-bundled")
      next.serverPath = await installedAppAdapter(cache) ?? context.serverPath;
  }
  return next;
}

export function latestTurnEvidence(result, retryableErrors = []) {
  const rules = Array.isArray(retryableErrors) ? null : retryableErrors;
  const phrases = rules ? recoveryRulePhrases(rules) : retryableErrors;
  // read_thread returns newest-first summaries. Never infer failures from the
  // conversation items: a user can discuss 429s in a successfully completed turn.
  if (!Array.isArray(result?.turns) || result.turns.length !== 1 ||
    (result.page?.order && result.page.order !== "newest_first")) return null;
  const turn = result.turns[0];
  if (typeof turn?.id !== "string" || !turn.id ||
    !["inProgress", "completed", "interrupted", "failed"].includes(turn.status)) return null;
  const progress = Array.isArray(turn.items) ? turn.items.findLast(item =>
    ["commandExecution", "mcpToolCall", "fileChange", "webSearch"].includes(item?.type)
      && item.status === "completed" && typeof item.id === "string" && item.id.length <= 200) : null;
  let failureKind = null, rule = null;
  const policyCode = turn.status === "failed" ? policyRejection(turn.error?.codexErrorInfo, turn.error?.message) : null;
  if (policyCode) {
    const reason = policyReason(turn.error?.codexErrorInfo, turn.error?.message);
    return { id: turn.id, status: turn.status, failureKind: "policy_rejection", policyCode,
      ...(reason ? { policyReason: reason } : {}),
      ...(Number.isFinite(turn.completedAt) ? { failureAt: new Date(turn.completedAt * 1000).toISOString() } : {}) };
  }
  if (turn.status === "failed" && typeof turn.error?.message === "string") {
    // Current Desktop summarizes failed-turn errors as message + additionalDetails.
    // Prefer an explicit HTTP status phrase. Desktop also reports a failed turn
    // as "rate limit exceeded" without a status; a generic quota is insufficient.
    // The exact incomplete-response transport error is separately recoverable.
    // An explicit HTTP status still takes precedence. Only the classification leaves this adapter.
    const status = failureHttpStatus(turn.error.message);
    if (imageCountLimit(turn.error.message)) return { id: turn.id, status: turn.status,
      failureKind: status === 402 ? "quota_exhausted" : [401, 403].includes(status) ? "other"
        : recoveryBlockReason(turn.error.message) ?? "image_limit" };
    // Explicit 524 timeouts and recognized disconnects are recoverable. Other 502/504
    // responses still require a recognized service error, relay marker or saved custom rule.
    const codexErrorInfo = turn.error?.codexErrorInfo;
    const genericNativeFailure = codexErrorInfo == null || codexErrorInfo === "other";
    failureKind = status === 429 ? "rate_limit" : status === 402 ? "quota_exhausted"
      : !status && /\brate[\s_-]+limit[\s_-]+exceeded\b/i.test(turn.error.message) ? "rate_limit"
        : status === 524 || (!status && (incompleteStream(turn.error.message) || overloadedStream(turn.error.message)
          || genericNativeFailure && upstreamRequestFailed(turn.error.message)))
          || serviceTemporarilyUnavailable(turn.error.message)
          || (status === 504 && relayUpstreamTimeout(turn.error.message))
          ? "stream_disconnected" : "other";
    if (failureKind === "other" && (!status || status === 400) && azureResourceMismatch(turn.error.message)) failureKind = "azure_resource_mismatch";
    if (failureKind === "other" && (!status || status === 400) && invalidEncryptedContent(turn.error.message)) failureKind = "invalid_encrypted_content";
    if (failureKind === "other" && (!status || status === 409) && sessionBindingInvalidated(turn.error.message))
      failureKind = recoveryBlockReason(turn.error.message) ?? "session_binding_invalidated";
    if (failureKind === "other" && (accountConcurrencyLimit(turn.error.message) || sseIdleTimeout(turn.error.message))) failureKind = "rate_limit";
    if (failureKind === "other" && customRetryRule(turn.error.message, ["high demand", "high_demand", "high-demand"]) !== null) failureKind = "high_demand";
    if (failureKind === "other" && (!status || status === 400) && !invalidEncryptedContent(turn.error.message) && upstreamInvalidRequest(turn.error.message)) failureKind = "custom_retry";
    if (failureKind === "other" && (rule = customRetryRule(turn.error.message, phrases)) !== null) failureKind = "custom_retry";
    if (["rate_limit", "stream_disconnected", "high_demand", "custom_retry", "azure_resource_mismatch", "invalid_encrypted_content"].includes(failureKind))
      failureKind = recoveryBlockReason(turn.error.message) ?? failureKind;
  }
  const recovery = ["azure_resource_mismatch", "invalid_encrypted_content", "session_binding_invalidated"].includes(failureKind) ? "new_session"
    : ["rate_limit", "stream_disconnected", "high_demand", "custom_retry"].includes(failureKind) ? "transient" : "blocked";
  // The app returns only a page of items. A missing final on that page is a
  // reason to check the native index, never a failure classification by itself.
  let reply;
  if (turn.status === "completed" && turn.error == null && Number.isSafeInteger(turn.completedAt) && Array.isArray(turn.items)) {
    reply = turn.items.some(item => item?.type === "agentMessage" && item.phase === "final_answer")
      ? { finalReplyRecorded: true } : { replyCheckAt: turn.completedAt };
  }
  return { id: turn.id, status: turn.status, failureKind,
    ...(turn.status === "failed" && Number.isSafeInteger(turn.completedAt) && turn.completedAt > 0 ? { completedAt: turn.completedAt } : {}),
    ...reply,
    ...(rules ? recoveryRuleEvidence({ recovery, error: rule !== null ? "custom" : failureKind, rule,
      highDemand: failureKind === "high_demand" }, turn.error?.message, rules) : {}),
    ...(progress ? { modelProgressId: `${turn.id}:${progress.id}` } : {}) };
}

function recentPolicyEvents(result) {
  if (!Array.isArray(result?.turns) || result.page?.order && result.page.order !== "newest_first") return [];
  return result.turns.slice(0, 3).map(turn => latestTurnEvidence({ turns: [turn] })).filter(turn => turn?.policyCode);
}

function needsAttention(thread) {
  const flags = thread.status?.activeFlags;
  return thread.needsAttention === true ||
    ["waitingOnApproval", "waitingOnUserInput"].includes(thread.status?.type) ||
    (Array.isArray(flags) && flags.some(flag => ["waitingOnApproval", "waitingOnUserInput"].includes(flag)));
}

// The calling Desktop task, from its request metadata or command environment. A
// window launched by CLI Link can inherit a Desktop parent's variables, so it has none.
export function desktopCallerThreadId(env = process.env, metadata = {}) {
  let turn = metadata["x-codex-turn-metadata"];
  if (typeof turn === "string") { try { turn = JSON.parse(turn); } catch { turn = null; } }
  const threadId = metadata["openai/threadId"] ?? turn?.thread_id ?? env.CODEX_THREAD_ID;
  return THREAD.test(threadId ?? "") && !env.KELIVO_BRIDGE_AGENT_ID ? threadId : null;
}

// Use the installed app's MCP adapter for live state and messages. Goal control
// may use the public metadata API, but never load this conversation in another server.
export async function discoverCodexAppContext(env = process.env, metadata = {}) {
  const threadId = desktopCallerThreadId(env, metadata);
  if (!threadId || !env.CODEX_APP_TOOLS_PIPE_PATH) throw desktopError("desktop_connection_required");
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || "", ".codex");
  const cache = path.join(home, "plugins", "cache", "openai-bundled", "codex-app-tools");
  const serverPath = await installedAppAdapter(cache);
  if (!serverPath) throw desktopError("desktop_app_tools_missing");
  // Desktop exports its bundled CLI under the runtime name in current builds.
  // The former names remain compatible; CODEX_BIN may identify a worker CLI.
  let executablePath;
  for (const candidate of [env.CODEX_APP_RUNTIME_CLI_PATH, env.CODEX_CLI_PATH, env.CODEX_BIN]) {
    if (path.isAbsolute(candidate ?? "") && await isFile(candidate)) { executablePath = candidate; break; }
  }
  return { threadId, serverPath, nodePath: env.CODEX_MCP_NODE_PATH || env.CODEX_BROWSER_USE_NODE_PATH || process.execPath,
    pipePath: env.CODEX_APP_TOOLS_PIPE_PATH,
    ...(executablePath ? { goalControl: { executablePath, homeDirectory: path.resolve(home) } } : {}) };
}

export async function discoverCodexAppPipes({ env = process.env, platform = process.platform, list = readdir } = {}) {
  if (platform !== "win32") return [];
  const directory = "\\\\.\\pipe\\";
  const valid = value => typeof value === "string" && value.startsWith(directory)
    && /^codex-(?:app-tools|browser-use)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.slice(directory.length));
  const names = await list(directory).catch(() => []);
  const candidates = [env.CODEX_APP_TOOLS_PIPE_PATH,
    ...names.filter(name => name.startsWith("codex-app-tools-")).map(name => directory + name),
    ...names.filter(name => !name.startsWith("codex-app-tools-")).map(name => directory + name)];
  return [...new Set(candidates.filter(valid))];
}

// Saved adapter + thread -> { at, last } for the last scan that found nothing. Monitors poll about
// once a second, and every candidate starts an adapter process while the binding locks are held.
// The key includes the adapter paths: another binding of the same task may still have usable ones.
const failedScans = new Map();

// Reconnect only status reads. A lost send response must never send the prompt twice.
// Candidates still use the installed official adapter and must return this exact local task.
export async function connectCodexApp(context, { signal, findPipes = discoverCodexAppPipes, connect = connectAt,
  scanBudgetMs = 10000, scanBackoffMs = 15000, now = Date.now } = {}) {
  if (!THREAD.test(context?.threadId ?? "")) throw desktopError("desktop_target_unavailable");
  let current = context, app;
  try { app = await connect(current, { signal }); }
  catch {
    if (signal?.aborted) throw desktopError("desktop_connection_unavailable");
    const refreshed = await refreshMissingRuntime(current);
    if (refreshed.nodePath !== current.nodePath || refreshed.serverPath !== current.serverPath) {
      current = refreshed;
      try { app = await connect(current, { signal }); }
      catch { if (signal?.aborted) throw desktopError("desktop_connection_unavailable"); }
    }
  }
  return {
    get context() { return current; },
    async readThread(options) {
      if (signal?.aborted) throw desktopError("desktop_connection_unavailable");
      if (app) {
        try { return await app.readThread(options); }
        catch (error) {
          await app.close().catch(() => {}); app = null;
          // The saved pipe answered, so the app is still there; a scan would only repeat the refusal.
          if (["desktop_target_unavailable", "desktop_request_rejected"].includes(error.code) || signal?.aborted) throw error;
        }
      }
      const key = JSON.stringify([context.threadId, context.nodePath, context.serverPath]);
      const failed = failedScans.get(key);
      if (failed && now() - failed.at < scanBackoffMs) throw desktopError("desktop_connection_unavailable");
      // The scan itself is bounded (the saved pipe's own attempt above is bounded only by the adapter's
      // request timeout). The timer is cleared before returning, so it never cuts off a later send.
      const budget = new AbortController();
      const timer = setTimeout(() => budget.abort(), scanBudgetMs);
      const scanSignal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
      let tried = 0, last;
      try {
        const pipes = (await findPipes()).filter(pipePath => pipePath !== current.pipePath);
        // Continue after the last candidate tried, so one that never answers cannot hide the rest.
        const start = pipes.indexOf(failed?.last) + 1;
        for (const pipePath of [...pipes.slice(start), ...pipes.slice(0, start)]) {
          if (scanSignal.aborted) break;
          const candidate = { ...current, pipePath };
          let next;
          tried++; last = pipePath;
          try {
            next = await connect(candidate, { signal: scanSignal });
            const thread = await next.readThread(options);
            if (scanSignal.aborted) throw desktopError("desktop_connection_unavailable");
            if (thread.id !== context.threadId) throw desktopError("desktop_target_unavailable");
            app = next; current = candidate;
            failedScans.delete(key);
            return thread;
          } catch { await next?.close().catch(() => {}); }
        }
      } finally { clearTimeout(timer); }
      if (tried && !signal?.aborted) failedScans.set(key, { at: now(), last });
      throw desktopError("desktop_connection_unavailable");
    },
    async send(prompt) {
      if (!app || signal?.aborted) throw desktopError("desktop_connection_unavailable");
      return app.send(prompt);
    },
    async setArchived(archived) {
      if (!app || signal?.aborted) throw desktopError("desktop_connection_unavailable");
      return app.setArchived(archived);
    },
    async listProjects() {
      if (!app || signal?.aborted) throw desktopError("desktop_connection_unavailable");
      return app.listProjects();
    },
    async createThread(input) {
      if (!app || signal?.aborted) throw desktopError("desktop_connection_unavailable");
      // Like sends, creation is never retried after losing the native response.
      return app.createThread(input);
    },
    close: async () => { await app?.close(); app = null; },
  };
}

// Overlapping observations may use the same official adapter across timer ticks.
// Share only the transport/catalog; each call keeps its own task metadata and
// fresh identity/state checks. Monitors may retain an idle transport briefly
// for the next tick; scope shutdown still drains every group immediately.
export function createCodexAppRound({ signal, adapterNodePath, idleMs = 0 } = {}) {
  const connections = new Map(), disposals = new Set();
  let closed = false, closing;
  const closeGroup = (key, entry) => {
    clearTimeout(entry.idleTimer);
    if (!entry.closing) {
      if (connections.get(key) === entry) connections.delete(key);
      entry.closing = entry.pending.then(transport => transport.close(), () => {}).catch(() => {});
      disposals.add(entry.closing);
      entry.closing.then(() => disposals.delete(entry.closing));
    }
    return entry.closing;
  };
  const connect = async (context, options = {}) => {
    if (closed) throw desktopError("desktop_connection_unavailable");
    // The monitor can run the official adapter with its own bundled Node.
    // Keep the caller's saved runtime and all custom adapter choices intact.
    const cache = path.dirname(path.dirname(context.serverPath ?? ""));
    const officialAdapter = path.basename(context.serverPath ?? "") === "server.mjs"
      && path.basename(cache) === "codex-app-tools" && path.basename(path.dirname(cache)) === "openai-bundled";
    const transportContext = adapterNodePath && officialAdapter ? { ...context, nodePath: adapterNodePath } : context;
    // A reconnect scan has its own deadline. Keep its independent cancellation
    // and cleanup instead of lending it another observation's transport.
    if (options.signal !== signal) return connectAt(transportContext, options);
    const key = JSON.stringify([transportContext.nodePath, context.serverPath, context.pipePath]);
    let entry = connections.get(key);
    // Do not lend a failed transport to another observer while an existing
    // borrower is still finishing. Its last release disposes it immediately.
    if (entry?.failed) return connectAt(transportContext, options);
    if (!entry) {
      entry = { pending: openAppTransport(transportContext, options), users: 0 };
      connections.set(key, entry);
    }
    clearTimeout(entry.idleTimer);
    entry.users++;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      if (--entry.users !== 0) return;
      if (closed || entry.failed || idleMs <= 0) return closeGroup(key, entry);
      entry.idleTimer = setTimeout(() => { void closeGroup(key, entry); }, idleMs);
      entry.idleTimer.unref();
    };
    try {
      const transport = await entry.pending;
      if (closed) throw desktopError("desktop_connection_unavailable");
      return appAt(context, { ...transport, close: release, call: async (...args) => {
        try { return await transport.call(...args); }
        catch (error) {
          if (error.code !== "desktop_request_rejected") entry.failed = true;
          throw error;
        }
      } });
    } catch (error) { entry.failed = true; await release(); throw error; }
  };
  return {
    connect: (context, options = {}) => {
      if (closed) throw desktopError("desktop_connection_unavailable");
      return connectCodexApp(context, { signal, ...options, connect });
    },
    close: () => closing ??= (async () => {
      closed = true;
      for (const [key, entry] of connections) closeGroup(key, entry);
      await Promise.allSettled([...disposals]);
    })(),
  };
}

async function connectAt(context, options) {
  return appAt(context, await openAppTransport(context, options));
}

async function openAppTransport(context, { signal } = {}) {
  // Status classifiers and the panel's startup graph do not need the SDK.
  // ESM shares these modules when a real connection first needs them.
  signal?.throwIfAborted();
  const [{ Client }, { StdioClientTransport, getDefaultEnvironment }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  signal?.throwIfAborted();
  const client = new Client({ name: "cli-link-desktop-results", version: "0.1.0" });
  const transport = new StdioClientTransport({ command: context.nodePath, args: [context.serverPath],
    env: { ...getDefaultEnvironment(), CODEX_APP_TOOLS_PIPE_PATH: context.pipePath }, stderr: "pipe" });
  // The SDK retains its request abort listener after settlement. Never attach
  // those listeners to the monitor's long-lived signal: it would retain every
  // closed client. Forward cancellation only while this request is pending.
  const request = async work => {
    if (!signal) return work({ timeout: 10000 });
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try { return await work({ timeout: 10000, signal: controller.signal }); }
    finally { signal.removeEventListener("abort", abort); }
  };
  const call = async (threadId, name, args) => {
    const result = await request(options => client.callTool({ name, arguments: args,
      _meta: { "openai/threadId": threadId } }, undefined, options));
    if (result.isError) throw desktopError("desktop_request_rejected");
    const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
    try { return JSON.parse(text); } catch { return null; }
  };
  let available;
  try {
    await request(options => client.connect(transport, options));
    const { tools } = await request(options => client.listTools({}, options));
    available = new Set(tools.map(tool => tool.name));
    const history = tools.find(tool => tool.name === "list_threads")?.inputSchema?.properties;
    if (!available.has("read_thread") || !available.has("send_message_to_thread") ||
      !available.has("list_archived_threads") && !(history?.mode && history.archived && history.source && history.hostId))
      throw desktopError("desktop_app_tools_missing");
  } catch {
    await client.close().catch(() => {});
    throw desktopError("desktop_connection_unavailable");
  }
  return { call, supports: name => available.has(name), close: () => client.close() };
}

function appAt(context, transport) {
  const call = (name, args) => transport.call(context.threadId, name, args);
  return {
    async readThread({ retryableErrors = [], errorRules, deferArchiveLookup = false, includePolicyEvents = false } = {}) {
      const result = await call("read_thread", { threadId: context.threadId, turnLimit: includePolicyEvents ? 3 : 1,
        includeOutputs: false, maxOutputCharsPerItem: 1 });
      const thread = result?.thread;
      if (thread?.id !== context.threadId || thread.kind !== "codex" || thread.hostId !== "local")
        throw desktopError("desktop_target_unavailable");
      let archived = thread.archived === true || thread.isArchived === true;
      // read_thread currently omits archive membership. Archived tasks can also
      // report notLoaded or systemError, so check the archive before any possible send.
      if (!archived && deferArchiveLookup && ["idle", "notLoaded", "systemError"].includes(thread.status?.type)) {
        // Automatic recovery discovery cannot send from this observation.
        // Its later send prechecks use the default, complete archive lookup.
        archived = null;
      } else if (!archived && ["idle", "notLoaded", "systemError"].includes(thread.status?.type)) {
        const legacy = transport.supports("list_archived_threads");
        let cursor;
        do {
          const page = await call(legacy ? "list_archived_threads" : "list_threads", { hostId: "local", limit: 50,
            ...(!legacy && { mode: "history", source: "codex", archived: true }), ...(cursor ? { cursor } : {}) });
          if (!Array.isArray(page?.threads) || (page.nextCursor != null && (!page.nextCursor || typeof page.nextCursor !== "string")) ||
            (cursor && page.nextCursor === cursor) || page.threads.some(item => typeof item?.id !== "string" || !item.id))
            throw desktopError("desktop_target_unavailable");
          archived = page.threads.some(item => item.id === context.threadId);
          cursor = page.nextCursor;
        } while (!archived && cursor);
      }
      return { id: thread.id, title: thread.title, state: thread.status?.type, archived,
        latestTurn: latestTurnEvidence(includePolicyEvents && Array.isArray(result.turns)
          ? { ...result, turns: result.turns.slice(0, 1) } : result, normalizeRecoveryRules(errorRules, retryableErrors)), needsAttention: needsAttention(thread),
        ...(includePolicyEvents ? { policyEvents: recentPolicyEvents(result) } : {}) };
    },
    async send(prompt) {
      // Keep the receiving task's model, reasoning level, provider and workspace.
      await call("send_message_to_thread", { threadId: context.threadId, prompt });
    },
    async setArchived(archived) {
      if (!transport.supports("set_thread_archived")) throw desktopError("desktop_archive_unsupported");
      await call("set_thread_archived", { threadId: context.threadId, hostId: "local", source: "codex", archived });
    },
    async listProjects() {
      if (!transport.supports("list_projects") || !transport.supports("create_thread"))
        throw desktopError("desktop_create_unsupported");
      const result = await call("list_projects", {});
      if (!Array.isArray(result?.projects)) throw desktopError("desktop_project_unavailable");
      return result.projects;
    },
    async createThread(input) {
      if (!transport.supports("create_thread")) throw desktopError("desktop_create_unsupported");
      const result = await call("create_thread", input);
      if (result?.threadId && THREAD.test(result.threadId) && result.hostId === "local")
        return { threadId: result.threadId, hostId: "local" };
      if (typeof result?.clientThreadId === "string" && result.clientThreadId && !result.threadId)
        return { clientThreadId: result.clientThreadId };
      throw desktopError("desktop_create_unconfirmed");
    },
    close: () => transport.close(),
  };
}
