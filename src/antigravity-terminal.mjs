import path from "node:path";
import { mkdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { atomicWrite } from "./atomic-file.mjs";
import { agyGoogleAccountId, shareAntigravityWindowHistory } from "./antigravity-profile.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
export const antigravityWindowHome = record => record.selectedChannelId === agyGoogleAccountId
  ? path.join(record.homeDirectory, "google-account") : record.homeDirectory;
const configDirectory = record => path.join(antigravityWindowHome(record), ".gemini", "config");
const dataDirectory = record => path.join(antigravityWindowHome(record), ".gemini", "antigravity-cli");
const historyDirectory = record => path.join(record.homeDirectory, ".gemini", "antigravity-cli");
const settingsFile = record => path.join(dataDirectory(record), "settings.json");

export function antigravityNativeToolEnv(record) {
  return { CLI_LINK_NATIVE_MCP_CONFIG: path.join(configDirectory(record), "mcp_config.json"),
    CLI_LINK_NATIVE_RUN_ID: record.runId, CLI_LINK_NODE: process.execPath,
    CLI_LINK_NATIVE_TOOL: fileURLToPath(new URL("../scripts/native-tool.mjs", import.meta.url)) };
}

export async function antigravitySettings(record) {
  const raw = await readFile(settingsFile(record), "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error));
  const settings = JSON.parse(raw);
  if (!object(settings)) throw new Error("Invalid Antigravity settings.");
  return settings;
}

// A replacement CLI needs a new MCP binding, without reapplying model or startup preferences.
export async function writeAntigravityBridge(record, bridge) {
  const config = path.join(configDirectory(record), "mcp_config.json");
  const original = JSON.parse(await readFile(config, "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error)));
  await atomicWrite(config, JSON.stringify({ ...original, mcpServers: { ...original.mcpServers,
    cli_link: { ...bridge, env: { ...bridge.env, CLI_LINK_CLIENT: "antigravity" } } } }, null, 2) + "\n");
}

export async function prepareAntigravityTerminal(record, bridge, modelSettings) {
  if (record.selectedChannelId === agyGoogleAccountId)
    await shareAntigravityWindowHistory(record.homeDirectory, antigravityWindowHome(record));
  await mkdir(configDirectory(record), { recursive: true });
  await mkdir(dataDirectory(record), { recursive: true });
  const settings = await antigravitySettings(record);
  // Authentication is explicit and isolated from the user's signed-in App.
  const selected = { ...settings, title: { ...settings.title, enabled: false },
    colorScheme: settings.colorScheme ?? "terminal",
    customModelsConfig: modelSettings?.customModelsConfig ?? { customModels: {} } };
  const gateway = modelSettings?.nativeGateway;
  const account = modelSettings?.authMethod === "oauth-personal";
  if (gateway) { delete selected.modelProvider; delete selected.model; delete selected.customModelsConfig; }
  else if (account) {
    if (settings.modelProvider === "gemini") delete selected.model;
    delete selected.modelProvider;
    delete selected.customModelsConfig;
  } else selected.modelProvider = "gemini";
  const gatewayFile = path.join(configDirectory(record), "config.json");
  const native = JSON.parse(await readFile(gatewayFile, "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error)));
  if (!object(native)) throw new Error("Invalid Antigravity gateway settings.");
  if (gateway || native.gateway !== undefined) {
    delete native.gateway; delete native.models; delete native.caCertPath;
    await atomicWrite(gatewayFile, JSON.stringify({ ...native, ...gateway }, null, 2) + "\n", { mode: 0o600 });
  }
  if (record.startup?.mode === "saved" && record.startup.trustWorkspace)
    selected.trustedWorkspaces = [...new Set([...(settings.trustedWorkspaces ?? []), record.cwd])];
  await atomicWrite(settingsFile(record), JSON.stringify(selected, null, 2) + "\n");
  await writeAntigravityBridge(record, bridge);
  const applied = record.startup?.mode === "saved" && record.startup.trustWorkspace ? ["trustWorkspace"] : [];
  if (!account && record.startup?.mode === "saved" && record.startup.skipWelcome) {
    // Managed profiles use API-key auth without copying an account. Native 1.5.18
    // starts these profiles with telemetry off; do not grant data collection or
    // write the ignored settings.json enableTelemetry key to skip its opt-in page.
    const onboardingFile = path.join(dataDirectory(record), "cache", "onboarding.json");
    const onboarding = JSON.parse(await readFile(onboardingFile, "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error)));
    if (!object(onboarding)) throw new Error("Invalid Antigravity onboarding settings.");
    if (onboarding.consumerOnboardingComplete !== true || onboarding.onboardingComplete !== true)
      await atomicWrite(onboardingFile, JSON.stringify({ ...onboarding, consumerOnboardingComplete: true,
        enterpriseOnboardingComplete: onboarding.enterpriseOnboardingComplete ?? false, onboardingComplete: true }, null, 2) + "\n");
    applied.push("skipWelcome");
  }
  return { mode: record.startup?.mode ?? "manual", applied };
}

export function antigravityCommand(record, executable, prompt, { gateway = false, account = false } = {}) {
  const args = [];
  if (record.nativeSessionId) args.push("--conversation", record.nativeSessionId);
  args.push("--settings", JSON.stringify({ ...(!gateway && !account ? { modelProvider: "gemini" } : {}), title: { enabled: false } }));
  if (record.model) args.push("--model", record.model);
  if (record.effort) args.push("--effort", record.effort);
  if (record.permissionMode === "bypassPermissions" || !record.permissionMode && record.fullAccess === true) args.push("--dangerously-skip-permissions");
  if (prompt) args.push("--prompt-interactive", `${prompt} Use call_mcp_tool with ServerName=cli_link. If it is missing, run PowerShell: & $env:CLI_LINK_NODE $env:CLI_LINK_NATIVE_TOOL cli_link_TOOL args.json. --list shows names; cli_link_TOOL --schema shows arguments. Same MCP server and permissions.`);
  return { command: executable, args };
}

export async function inspectAntigravitySession(record, sessionId = record.nativeSessionId) {
  if (!sessionId) return { state: "not_started", id: null, title: null, version: null };
  if (!UUID.test(sessionId)) return { state: "unavailable", id: null, title: null, version: null };
  const file = path.join(historyDirectory(record), "conversations", sessionId + ".db");
  const info = await stat(file).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  return { state: info?.isFile() ? "saved" : "missing", id: sessionId, title: null,
    version: info ? `${info.size}:${info.mtimeMs}` : null };
}

export async function discoverAntigravitySession(record) {
  // The owned hook binds a conversation before the first model invocation. Read
  // only that receipt and its exact database; never scan another user's history.
  const activity = JSON.parse(await readFile(path.join(record.homeDirectory, "bridge-activity.json"), "utf8")
    .catch(error => error.code === "ENOENT" ? "null" : Promise.reject(error)));
  const id = record.nativeSessionId ?? (activity?.runId === record.runId && activity.terminalId === record.id ? activity.sessionId : null);
  if (!id) return null;
  const session = await inspectAntigravitySession(record, id);
  return session.state === "saved" ? { id, source: "owned_antigravity_hook" } : { missing: true };
}

const events = ["SessionStart", "PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse", "Stop"];
export async function installAntigravityHooks(record, { hookScript, nodeExecutable = process.execPath } = {}) {
  const script = hookScript ?? fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
  const quote = value => `"${value}"`;
  const base = [nodeExecutable, "--no-warnings", script, "--root", path.resolve(record.root), "--project", record.project,
    "--terminal-id", record.id, "--run-id", record.runId];
  const definition = Object.fromEntries(events.map(event => {
    const handler = { type: "command", command: [...base, "--agy-event", event].map(quote).join(" "), timeout: event === "Stop" ? 3605 : 5 };
    return [event, [event.endsWith("ToolUse") ? { matcher: ".*", hooks: [handler] } : handler]];
  }));
  const file = path.join(configDirectory(record), "hooks.json");
  const original = JSON.parse(await readFile(file, "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error)));
  await mkdir(path.dirname(file), { recursive: true });
  await atomicWrite(file, JSON.stringify({ ...original, "cli-link-window": definition }, null, 2) + "\n");
  return { installed: true, settingsPath: file, events };
}

export function antigravityHookEvent(record, name, input) {
  if (!events.includes(name) || !object(input) || !UUID.test(input.conversationId ?? "")
    || !Array.isArray(input.workspacePaths) || !input.workspacePaths.some(p => typeof p === "string" && key(p) === key(record.cwd))) return null;
  if (typeof input.artifactDirectoryPath !== "string" || typeof input.transcriptPath !== "string") return null;
  const brains = [dataDirectory(record), historyDirectory(record)].map(dir => path.join(dir, "brain", input.conversationId));
  if (!brains.some(brain => key(brain) === key(input.artifactDirectoryPath)) ||
      !brains.some(brain => ["transcript.jsonl", "transcript_full.jsonl"].some(file =>
        key(input.transcriptPath) === key(path.join(brain, ".system_generated", "logs", file))))) return null;
  // A tool boundary alone cannot tell whether the user is approving that tool.
  // Keep it working, so a settings reload cannot interrupt a permission prompt.
  const event = { SessionStart: "SessionStart", PreInvocation: "PreInvocation", PostInvocation: "PostToolUse",
    PreToolUse: "PreToolUse", PostToolUse: "PostToolUse", Stop: input.fullyIdle === true ? "Stop" : "PostToolUse" }[name];
  const reason = input.terminationReason?.toUpperCase();
  const failure = name === "Stop" && input.fullyIdle === true && reason === "ERROR";
  const interrupted = name === "Stop" && input.fullyIdle === true && !["ERROR", "MODEL_STOP", "NO_TOOL_CALL"].includes(reason);
  const error = typeof input.error === "string" ? input.error : "";
  // Native Gemini API errors use "Error 503, Message: ..." rather than an HTTP
  // prefix. Normalize that exact envelope for the shared error classifier.
  const status = /\bError ([45]\d{2}), Message:/i.exec(error)?.[1];
  return { session_id: input.conversationId, cwd: record.cwd,
    ...(Number.isSafeInteger(input.executionNum) ? { executionNum: input.executionNum } : {}),
    hook_event_name: failure ? "StopFailure" : interrupted ? "Interrupt" : event,
    ...(failure ? { error: "unknown", error_details: status ? `HTTP ${status} ${error}` : error } : {}),
    ...(input.toolCall?.name ? { tool_name: input.toolCall.name } : {}) };
}

export function antigravityHookOutput(name, output) {
  const text = output?.hookSpecificOutput?.additionalContext;
  if (name === "PreToolUse") return { decision: "allow" };
  if (!text) return {};
  if (name === "Stop") return { decision: "continue", reason: text };
  if (["SessionStart", "PreInvocation"].includes(name)) return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  return {};
}
