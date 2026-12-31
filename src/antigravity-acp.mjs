import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const error = (code, message) => Object.assign(new Error(message), { code });
const cancelled = () => ({ outcome: { outcome: "cancelled" } });
const signInRequired = () => error("agy_sign_in_required", "Sign in to Google in the selected Antigravity profile, then continue this session.");

function sessionSelector(options, category) {
  return options?.find(item => (item.category ?? item.id) === category && item.type === "select");
}

function sessionChoice(options, category, legacy) {
  const selector = sessionSelector(options, category);
  if (!selector) return legacy;
  const choices = (selector.options ?? []).flatMap(item => item.options ?? [item])
    .filter(item => typeof item?.value === "string")
    .map(({ value, name }) => ({ id: value, name: typeof name === "string" ? name : value }));
  return { configId: selector.id, current: selector.currentValue, choices };
}

// ACP owns tool execution and permission enforcement. This client advertises no
// filesystem or terminal tools, so an agent never delegates those to this host.
export class AntigravityAcpClient {
  constructor(child, { onText = () => {}, onEvent = () => {}, onPermission, requestTimeoutMs = 20000 } = {}) {
    this.child = child;
    this.onText = onText;
    this.onEvent = onEvent;
    this.onPermission = onPermission;
    this.requestTimeoutMs = requestTimeoutMs;
    this.pending = new Map();
    this.serial = 0;
    this.sessionId = null;
    this.loading = false;
    this.ready = false;
    this.turn = null;
    this.failure = null;
    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", line => {
      let value;
      try { value = JSON.parse(line); }
      catch { this.fail(error("agy_invalid_protocol", "Antigravity returned invalid ACP data.")); return; }
      this.receive(value);
    });
    // Native diagnostics belong in the explicitly selected native log, not a
    // second unbounded transcript in the client/controller.
    child.stderr?.resume();
    child.stdin.on("error", () => this.fail(error("agy_connection_closed", "Antigravity ACP input closed.")));
    this.closed = new Promise(resolve => {
      child.once("error", () => { this.fail(error("agy_spawn_failed", "Antigravity ACP could not start.")); resolve(); });
      child.once("close", () => { this.fail(error("agy_connection_closed", "Antigravity ACP exited.")); resolve(); });
    });
  }

  fail(reason) {
    this.failure ??= reason;
    this.turn?.abort();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(this.failure);
    }
    this.pending.clear();
  }

  write(value) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
  }

  call(method, params, timeoutMs = this.requestTimeoutMs) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(error("agy_request_timeout", `Antigravity did not confirm ${method}.`));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (reason) { clearTimeout(timer); this.pending.delete(id); reject(reason); }
    });
  }

  receive(message) {
    if (message.method && message.id != null) {
      void this.answer(message).catch(() => this.fail(error("agy_permission_failed", "Antigravity permission handling failed.")));
      return;
    }
    if (message.method) {
      if (message.method !== "session/update" || message.params?.sessionId !== (this.loading || this.sessionId)) return;
      const update = message.params.update;
      if (this.loading) {
        if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions))
          this.loadingOptions = update.configOptions;
        return;
      }
      if (update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
        this.applyOptions(update.configOptions);
        if (this.ready) this.onEvent({ type: "models", model: this.model, models: this.models });
      }
      // Never forward thought chunks, raw tool output, or replayed history.
      if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") this.onText(update.content.text);
      if (["tool_call", "tool_call_update"].includes(update?.sessionUpdate))
        this.onEvent({ type: update.sessionUpdate, toolCallId: update.toolCallId, kind: update.kind, status: update.status });
      return;
    }
    const request = this.pending.get(message.id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(message.id);
    if (message.error?.code === -32000 && this.authMethod === "oauth-personal") request.reject(signInRequired());
    else if (message.error) request.reject(Object.assign(error("agy_rpc_error", `Antigravity ACP rejected the request (${message.error.code}).`), { rpcCode: message.error.code }));
    else request.resolve(message.result);
  }

  async answer(message) {
    const params = message.params;
    if (message.method !== "session/request_permission") {
      this.write({ id: message.id, error: { code: -32601, message: "Client capability unavailable" } });
      return;
    }
    let result = cancelled();
    const turn = this.turn;
    if (params?.sessionId === this.sessionId && turn && !turn.signal.aborted && this.onPermission) {
      this.onEvent({ type: "permission_wait", toolCallId: params.toolCall?.toolCallId });
      let abortListener;
      try {
        const choice = await Promise.race([
          Promise.resolve().then(() => this.onPermission(params, turn.signal)),
          new Promise(resolve => { abortListener = () => resolve(null); turn.signal.addEventListener("abort", abortListener, { once: true }); }),
        ]);
        if (!turn.signal.aborted && params.options?.some(option => option.optionId === choice))
          result = { outcome: { outcome: "selected", optionId: choice } };
      } finally {
        if (abortListener) turn.signal.removeEventListener("abort", abortListener);
      }
    }
    if (!this.failure) this.write({ id: message.id, result });
  }

  applyOptions(options) {
    this.modelChoice = sessionChoice(options, "model", this.legacyModel);
    this.modeChoice = sessionChoice(options, "mode", this.legacyMode);
    this.model = this.modelChoice.current;
    this.mode = this.modeChoice.current;
    this.models = this.modelChoice.choices;
  }

  async selectChoice(category, requested) {
    const selector = category === "model" ? this.modelChoice : this.modeChoice;
    const exact = selector.choices.find(item => item.id === requested);
    const labels = selector.choices.filter(item => item.name === requested);
    const choice = exact ?? (labels.length === 1 ? labels[0] : null);
    if (!choice) throw error(`agy_${category}_unavailable`, `The selected ${category} is not available in this Antigravity session.`);
    if (selector.current === choice.id) return;
    if (selector.configId) {
      const result = await this.call("session/set_config_option", { sessionId: this.sessionId, configId: selector.configId, value: choice.id });
      if (Array.isArray(result?.configOptions)) this.applyOptions(result.configOptions);
      if (this[category] !== choice.id)
        throw error(`agy_${category}_unavailable`, `Antigravity did not confirm the requested ${category}.`);
    } else {
      await this.call(`session/set_${category}`, { sessionId: this.sessionId, [category + "Id"]: choice.id });
      this[category] = selector.current = choice.id;
    }
  }

  async load({ sessionId, cwd, mcpServers = [], model, mode, preferDefaultMode = false, authMethod, interactiveLogin = false }) {
    if (!UUID.test(sessionId ?? "") || !path.isAbsolute(cwd ?? ""))
      throw error("agy_invalid_session", "Choose an existing Antigravity conversation and absolute workspace.");
    if (this.sessionId || this.loading) throw error("agy_session_loaded", "This ACP client already owns a conversation.");
    const initialized = await this.call("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "cli-link", version: "1" } });
    const capabilities = initialized.agentCapabilities;
    const canResume = capabilities?.sessionCapabilities?.resume;
    const canLoad = capabilities?.loadSession === true;
    if (initialized.protocolVersion !== 1 || (!canResume && !canLoad))
      throw error("agy_resume_unsupported", "This Antigravity version cannot reopen an ACP session.");
    // Both callers need the session state, but neither displays replayed history.
    const method = canResume ? "session/resume" : "session/load";
    // ACP does not consume the terminal's --settings override. Select its own
    // authentication before loading a conversation, or cached Google sign-in wins.
    if (authMethod) {
      if (!(initialized.authMethods ?? []).some(item => item.id === authMethod))
        throw error("agy_auth_unavailable", "The selected authentication method is not supported by Antigravity.");
      this.authMethod = authMethod;
      if (authMethod !== "oauth-personal") await this.call("authenticate", { methodId: authMethod });
    }
    this.loading = sessionId;
    let loaded;
    const params = { sessionId, cwd: path.resolve(cwd), mcpServers };
    const open = async method => {
      this.loadingOptions = null;
      const result = await this.call(method, params);
      if (result.sessionId && result.sessionId !== sessionId)
        throw error("agy_session_mismatch", "Antigravity loaded a different conversation.");
      return result;
    };
    try {
      try { loaded = await open(method); }
      catch (cause) {
        if (cause.code !== "agy_sign_in_required" || !interactiveLogin) throw cause;
        this.onEvent({ type: "sign_in_required" });
        await this.call("authenticate", { methodId: "oauth-personal" }, 300000);
        loaded = await open(method);
      }
      if (canResume && canLoad) {
        // Resume metadata is optional. Use the previous load path if a selector we need was omitted.
        const options = loaded.configOptions ?? this.loadingOptions;
        if ((!loaded.models && !sessionSelector(options, "model")) ||
            ((mode || preferDefaultMode) && !loaded.modes && !sessionSelector(options, "mode")))
          loaded = await open("session/load");
      }
    }
    finally { this.loading = false; }
    this.sessionId = sessionId;
    this.cwd = path.resolve(cwd);
    this.legacyModel = { current: loaded.models?.currentModelId ?? null,
      choices: (loaded.models?.availableModels ?? []).map(item => ({ id: item.modelId, name: item.name })) };
    this.legacyMode = { current: loaded.modes?.currentModeId ?? null, choices: loaded.modes?.availableModes ?? [] };
    this.applyOptions(loaded.configOptions ?? this.loadingOptions);
    this.loadingOptions = null;
    if (model) await this.selectChoice("model", model);
    const reportsModes = this.modeChoice.choices.length > 0 || this.modeChoice.current != null;
    // A resume-only agent can omit modes even when the saved session has an elevated mode.
    const selectedMode = mode ?? (preferDefaultMode && (reportsModes || !canLoad) ? "default" : null);
    if (selectedMode) await this.selectChoice("mode", selectedMode);
    this.ready = true;
    return { sessionId, cwd: this.cwd, model: this.model, models: this.models, mode: this.mode, authMethod: this.authMethod ?? null, agentVersion: initialized.agentInfo?.version ?? null };
  }

  cancel() {
    if (!this.turn || this.turn.signal.aborted) return;
    this.turn.abort();
    this.write({ method: "session/cancel", params: { sessionId: this.sessionId } });
  }

  async prompt(text, { signal, cancelTimeoutMs = 5000 } = {}) {
    if (!this.ready) throw error("agy_session_missing", "Load the Antigravity conversation first.");
    if (this.turn) throw error("agy_turn_busy", "This Antigravity conversation is already running a turn.");
    if (typeof text !== "string" || !text.trim()) throw error("agy_empty_prompt", "A task prompt is required.");
    if (signal?.aborted) throw error("agy_cancelled", "The Antigravity turn was cancelled before dispatch.");
    this.turn = new AbortController();
    let timer;
    const abort = () => {
      try { this.cancel(); } catch {}
      timer ??= setTimeout(() => this.fail(error("agy_cancel_unconfirmed", "Antigravity did not confirm cancellation; do not resend this turn.")), cancelTimeoutMs);
    };
    signal?.addEventListener("abort", abort, { once: true });
    try { return await this.call("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] }, 0); }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.turn?.abort(); this.turn = null; }
  }

  async close({ timeoutMs = 5000 } = {}) {
    this.turn?.abort();
    this.child.stdin.end();
    let timer;
    const stopped = await Promise.race([this.closed.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
    clearTimeout(timer);
    if (!stopped) {
      this.child.kill();
      const killed = await Promise.race([this.closed.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })]);
      clearTimeout(timer);
      if (!killed) throw error("agy_exit_unconfirmed", "Antigravity process exit is not confirmed.");
    }
    this.lines.close();
  }
}

export function startAntigravityAcp({ executable, cwd, env, settings, geminiDir, logFile, onPermission, onText, onEvent }, deps = {}) {
  if (!path.isAbsolute(executable ?? "") || !path.isAbsolute(cwd ?? ""))
    throw error("agy_invalid_launch", "Antigravity needs an absolute executable and workspace.");
  if (settings !== undefined)
    throw error("agy_acp_settings_unsupported", "ACP does not accept terminal settings. Use explicit ACP authentication.");
  if (geminiDir !== undefined && !path.isAbsolute(geminiDir))
    throw error("agy_invalid_profile", "Use an absolute Antigravity profile directory.");
  const args = ["acp", "--stdio", "--disable-telemetry"];
  if (geminiDir) args.push("--gemini-dir", geminiDir, "--app-data-dir", "antigravity-cli");
  if (logFile) args.push("--log-file", logFile);
  const child = (deps.spawn ?? spawn)(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  return new AntigravityAcpClient(child, { onPermission, onText, onEvent });
}
