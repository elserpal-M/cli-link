import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { antigravityCommand, antigravityHookEvent, prepareAntigravityTerminal, discoverAntigravitySession, antigravityNativeToolEnv } from "../src/antigravity-terminal.mjs";
import { installTerminalHooks, observeAntigravityEvent, readTerminalActivity, remainingResumeWait, confirmResume } from "../src/terminal-activity.mjs";
import { configureRecoveryPolicy } from "../src/recovery-policy.mjs";
import { createTerminal, runOwnedTerminal, configureTerminal, listTerminals, claimTerminalTask, updateTerminalTask, openTerminal, nativeCliCommand, readAntigravityTerminalModels } from "../src/terminals.mjs";
import { createTask, registerAgent, getTask, saveTaskCheckpoint, readMessages, acknowledgeMessage } from "../src/workflow.mjs";

const json = async file => JSON.parse(await readFile(file, "utf8"));
const channel = { id: "agy-test", name: "Fixture API", agentType: "antigravity", host: "fixture.invalid", model: "fixture-model", protocol: "gemini", isCurrent: true };
test("agy native Stop failures obey channel categories and cancel pending custom recovery", async t => {
  const f = await fixture(t);
  const defaults = { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false,
    errorRules: { builtin: ["rate_limit"], custom: [{ text: "temporary pool busy", enabled: true }] } };
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, defaults });
  const { resume } = await f.observe("Stop", { terminationReason: "ERROR", fullyIdle: true, error: "temporary pool busy" });
  assert.ok(resume); f.advance(1000);
  await configureRecoveryPolicy(f.root, { expectedRevision: 1, rules: [{ id: "limit", enabled: true, channelKeys: ["antigravity:" + channel.id],
    intervalSeconds: 180, maxMinutes: 30, disableGoal: true, errorRules: { builtin: ["rate_limit"], custom: [] } }] }, { listChannels: async () => [channel] });
  assert.equal(await remainingResumeWait(f.root, f.identity, resume, f.deps), null);
  assert.equal(await confirmResume(f.root, f.identity, resume, f.deps), false);
  const next = await f.observe("Stop", { terminationReason: "ERROR", fullyIdle: true, error: "Error 429, Message: too many requests" });
  assert.equal(next.resume.waitMs, 180000);
  assert.equal((await f.observe("Stop", { terminationReason: "USER_CANCELED", fullyIdle: true, error: "temporary pool busy" })).resume, null);
});
async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-agy-"));
  t.after(async () => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); await rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, "store"), cwd = path.join(directory, "source"); await mkdir(cwd);
  const record = { schemaVersion: 1, id: randomUUID(), project: "agy-test", agentId: "terminal-antigravity-test", runId: randomUUID(), root,
    agentType: "antigravity", nativeSessionId: randomUUID(), candidateSessionId: null, homeDirectory: path.join(directory, "home"), cwd,
    status: "running", recover: true, recoverySettings: { settingsSource: "default" }, recordedChannel: channel, selectedChannelId: channel.id,
    nativeProcessToken: randomUUID(), nativeProcessStartedAt: "2026-11-28T00:00:00.000Z" };
  const file = path.join(root, ".runtime", "terminals", record.project, record.id + ".json");
  await mkdir(path.dirname(file), { recursive: true }); await mkdir(record.homeDirectory);
  const save = () => writeFile(file, JSON.stringify(record)); await save();
  const identity = { project: record.project, terminalId: record.id, runId: record.runId };
  const brain = path.join(record.homeDirectory, ".gemini/antigravity-cli", "brain", record.nativeSessionId);
  const event = extra => ({ conversationId: record.nativeSessionId, workspacePaths: [cwd], artifactDirectoryPath: brain,
    transcriptPath: path.join(brain, ".system_generated/logs/transcript.jsonl"), ...extra });
  const messages = [], tasks = []; let clock = Date.parse(record.nativeProcessStartedAt);
  const deps = { now: () => clock, nativeProcessToken: record.nativeProcessToken, listTasks: async () => tasks, readMessages: async () => messages };
  const observe = (name, extra) => observeAntigravityEvent(root, identity, name, event(extra), deps);
  return { directory, root, cwd, record, file, save, identity, event, messages, tasks, deps, observe, advance: ms => { clock += ms; } };
}

test("Google account and API windows share the original conversation while both login caches stay private", async t => {
  const f = await fixture(t), r = f.record, bridge = { command: "fixture", env: {} };
  const apiHome = path.join(r.homeDirectory, ".gemini/antigravity-cli");
  await mkdir(path.join(apiHome, "conversations"), { recursive: true });
  await writeFile(path.join(apiHome, "conversations", r.nativeSessionId + ".db"), "original");
  await writeFile(path.join(apiHome, "settings.json"), JSON.stringify({ modelProvider: "gemini", colorScheme: "light" }));
  r.selectedChannelId = "agy:google-account";
  r.recordedChannel = { id: r.selectedChannelId }; r.status = "exited"; r.revision = 7; await f.save();
  const accountHome = path.join(r.homeDirectory, "google-account/.gemini");
  await prepareAntigravityTerminal(r, bridge, { authMethod: "oauth-personal" });
  const loginCache = path.join(accountHome, "antigravity-cli", "cache");
  await mkdir(loginCache, { recursive: true }); await writeFile(path.join(loginCache, "auth-marker"), "synthetic-login");
  assert.equal(await readFile(path.join(accountHome, "antigravity-cli/conversations", r.nativeSessionId + ".db"), "utf8"), "original");
  const command = nativeCliCommand(r, { executable: "agy.exe", channel: { model: null }, settings: { authMethod: "oauth-personal" } });
  assert.equal(JSON.parse(command.args[command.args.indexOf("--settings") + 1]).modelProvider, undefined);
  assert.equal((await json(path.join(apiHome, "settings.json"))).modelProvider, "gemini");
  let closed = 0;
  const deps = { prepareChannel: async () => ({ executable: "agy.exe", env: {} }), startAcp: args => {
    assert.equal(args.geminiDir, accountHome);
    return { load: async request => {
      assert.equal(request.authMethod, "oauth-personal"); assert.equal(request.sessionId, r.nativeSessionId);
      assert.equal(request.interactiveLogin, undefined); return { sessionId: request.sessionId, model: "sample", models: [{ id: "sample", name: "Sample" }] };
    }, close: async () => { closed++; } };
  } };
  const input = { ...f.identity, expectedRevision: 7, sessionId: r.nativeSessionId };
  assert.equal((await readAntigravityTerminalModels(f.root, input, deps)).model, "sample");
  await assert.rejects(readAntigravityTerminalModels(f.root, { ...input, sessionId: randomUUID() }, deps), { code: "session_unavailable" });
  assert.equal(closed, 1);
  r.selectedChannelId = channel.id;
  await prepareAntigravityTerminal(r, bridge);
  await assert.rejects(readFile(path.join(apiHome, "cache/auth-marker")), { code: "ENOENT" });
  assert.equal(await readFile(path.join(loginCache, "auth-marker"), "utf8"), "synthetic-login");
});

test("quick account switches clear source-only settings and keep an explicitly selected destination model", async t => {
  const f = await fixture(t);
  const account = { id: "agy:google-account", name: "Google account", host: "antigravity.google", agentType: "antigravity", protocol: "antigravity", model: null };
  const deps = { ...f.deps, listChannels: async () => [channel, account], isAlive: () => false };
  Object.assign(f.record, { requests: [], history: [], status: "exited", revision: 1,
    title: "Account switch", model: "api-only", channelDiagnostics: true });
  await f.save();
  const configure = (revision, channelId, settings = {}) => configureTerminal(f.root, { ...f.identity,
    requestId: randomUUID(), expectedRevision: revision, channelId, ...settings }, deps);
  await assert.rejects(configure(1, account.id, { channelDiagnostics: true }), { code: "agy_account_diagnostics_unavailable" });
  const first = (await configure(1, account.id)).terminal;
  assert.equal(first.model, null); assert.equal(first.channelDiagnostics, false);
  assert.equal(first.nativeSessionId, f.record.nativeSessionId);
  const back = (await configure(first.revision, channel.id, { model: "new-api-model" })).terminal;
  assert.equal(back.model, "new-api-model");
  assert.equal(back.nativeSessionId, first.nativeSessionId);
});

test("agy prepares an isolated API profile, native trust, theme, title and MCP without storing its API key", async t => {
  const f = await fixture(t), r = f.record;
  r.startup = { mode: "saved", trustWorkspace: true };
  await mkdir(path.join(r.homeDirectory, ".gemini/config"), { recursive: true });
  await writeFile(path.join(r.homeDirectory, ".gemini/config/mcp_config.json"), JSON.stringify({ mcpServers: { other: { command: "fixture" } } }));
  const bridge = { command: process.execPath, args: ["fixture-server.mjs"], env: { KELIVO_BRIDGE_RUN_ID: r.runId } };
  await prepareAntigravityTerminal(r, bridge); await installTerminalHooks(r);
  const settings = await json(path.join(r.homeDirectory, ".gemini/antigravity-cli/settings.json"));
  assert.equal(settings.modelProvider, "gemini"); assert.equal(settings.colorScheme, "terminal");
  assert.deepEqual(settings.title, { enabled: false }); assert.deepEqual(settings.trustedWorkspaces, [f.cwd]);
  const config = await json(path.join(r.homeDirectory, ".gemini/config/mcp_config.json"));
  assert.ok(config.mcpServers.other); assert.equal(config.mcpServers.cli_link.env.CLI_LINK_CLIENT, "antigravity");
  const hooks = (await json(path.join(r.homeDirectory, ".gemini/config/hooks.json")))["cli-link-window"];
  assert.equal(hooks.Stop[0].timeout, 3605); assert.match(hooks.PreInvocation[0].command, /--agy-event.*PreInvocation/);
  const args = antigravityCommand({ ...r, model: "Neon (High)", effort: "max", fullAccess: true }, "agy.exe", "Task fixture").args;
  assert.equal(args[args.indexOf("--conversation") + 1], r.nativeSessionId);
  assert.ok(args.includes("--dangerously-skip-permissions")); assert.ok(args.includes("Neon (High)"));
  assert.match(args.at(-1), /call_mcp_tool/); assert.doesNotMatch(JSON.stringify({ settings, config, hooks }), /GEMINI_API_KEY/);
  assert.match(args.at(-1), /If it is missing.*CLI_LINK_NATIVE_TOOL/);
  assert.match(args.at(-1), /--list shows names/);
  const nativeEnv = antigravityNativeToolEnv(r);
  assert.equal(nativeEnv.CLI_LINK_NATIVE_RUN_ID, r.runId);
  assert.equal(nativeEnv.CLI_LINK_NATIVE_MCP_CONFIG, path.join(r.homeDirectory, ".gemini/config/mcp_config.json"));
  assert.equal(antigravityCommand({ ...r, fullAccess: true, permissionMode: "default" }, "agy.exe").args.includes("--dangerously-skip-permissions"), false);
});

test("agy channel changes replace model definitions while retaining this window's native preferences", async t => {
  const f = await fixture(t), file = path.join(f.record.homeDirectory, ".gemini/antigravity-cli/settings.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ colorScheme: "light", toolPermission: "request-review",
    customModelsConfig: { customModels: { old: { modelName: "gemini-api://old.invalid/models/old" } } } }));
  const modelSettings = { customModelsConfig: { customModels: { current: { modelName: "gemini-api://current.invalid/models/new", label: "New" } } } };
  await prepareAntigravityTerminal(f.record, { command: "fixture" }, modelSettings);
  const selected = await json(file); assert.deepEqual(selected.customModelsConfig, modelSettings.customModelsConfig);
  assert.equal(selected.colorScheme, "light"); assert.equal(selected.toolPermission, "request-review");
  await prepareAntigravityTerminal(f.record, { command: "fixture" });
  const cleared = await json(file); assert.deepEqual(cleared.customModelsConfig, { customModels: {} });
  assert.equal(cleared.toolPermission, "request-review");
});

test("native gateway replaces only connection settings and removes legacy model overrides across resume and channel changes", async t => {
  const f = await fixture(t), r = f.record;
  const file = path.join(r.homeDirectory, ".gemini/antigravity-cli/settings.json"), gatewayFile = path.join(r.homeDirectory, ".gemini/config/config.json");
  await mkdir(path.dirname(file), { recursive: true }); await mkdir(path.dirname(gatewayFile), { recursive: true });
  await writeFile(file, JSON.stringify({ modelProvider: "gemini", model: "Old display", colorScheme: "light", toolPermission: "request-review", trustedWorkspaces: [f.cwd],
    customModelsConfig: { customModels: { old: {} } } }));
  await writeFile(gatewayFile, JSON.stringify({ plugins: { enabled: true }, userSettings: { theme: "saved" }, gateway: { url: "https://old.invalid", apiKey: "old-key" },
    models: { defaultModelId: "old" }, caCertPath: "old.pem" }));
  const nativeGateway = { gateway: { enabled: true, url: "https://new.invalid", wireProtocol: "openai" }, models: { defaultModelId: "real-id", list: [{ modelId: "real-id" }] } };
  await prepareAntigravityTerminal(r, { command: "fixture" }, { nativeGateway });
  const settings = await json(file), config = await json(gatewayFile);
  assert.equal(settings.modelProvider, undefined); assert.equal(settings.model, undefined); assert.equal(settings.customModelsConfig, undefined);
  assert.equal(settings.toolPermission, "request-review"); assert.equal(settings.colorScheme, "light"); assert.deepEqual(settings.trustedWorkspaces, [f.cwd]);
  assert.deepEqual(config, { plugins: { enabled: true }, userSettings: { theme: "saved" }, ...nativeGateway });
  const command = nativeCliCommand({ ...r, model: null }, { channel: { ...channel, model: "real-id", protocol: "chat-completions" }, executable: "agy.exe", settings: { nativeGateway } });
  assert.equal(command.args[command.args.indexOf("--conversation") + 1], r.nativeSessionId);
  assert.equal(command.args[command.args.indexOf("--model") + 1], "real-id");
  assert.equal(JSON.parse(command.args[command.args.indexOf("--settings") + 1]).modelProvider, undefined);
  await prepareAntigravityTerminal(r, { command: "fixture" });
  assert.deepEqual(await json(gatewayFile), { plugins: { enabled: true }, userSettings: { theme: "saved" } });
  assert.equal((await json(file)).modelProvider, "gemini");
});

test("OpenAI gateway windows register their actual protocol and allow opt-in diagnostics", async t => {
  const f = await fixture(t), gateway = { ...channel, protocol: "chat-completions" };
  const deps = { installationRoot: path.join(f.directory, "installation"), listChannels: async () => [gateway],
    isAlive: () => false, readProcessStartTimes: async () => [], baseEnv: { USERPROFILE: f.directory } };
  const input = { project: f.record.project, agentType: "antigravity", channelId: gateway.id, cwd: f.cwd, requestId: "gateway-create", deferOpen: true };
  const created = (await createTerminal(f.root, { ...input, channelDiagnostics: true }, deps)).terminal;
  assert.equal(created.canCaptureDiagnostics, true); assert.equal(created.channelDiagnostics, true);
  const changed = (await configureTerminal(f.root, { project: created.project, terminalId: created.id, requestId: "gateway-diagnostics",
    expectedRevision: created.revision, channelDiagnostics: false }, deps)).terminal;
  assert.equal(changed.channelDiagnostics, false); assert.equal(changed.canCaptureDiagnostics, true);
  const registered = await registerAgent(f.root, { project: created.project, agentId: created.agentId, agentType: "antigravity", runtime: "external",
    displayName: "Gateway test", channel: gateway, status: "available" });
  assert.equal(registered.channel.protocol, "chat-completions");
});

test("agy first-run choices keep native theme and account state while skipping only selected onboarding", async t => {
  const f = await fixture(t), r = f.record;
  const settingsFile = path.join(r.homeDirectory, ".gemini/antigravity-cli/settings.json");
  const onboardingFile = path.join(r.homeDirectory, ".gemini/antigravity-cli/cache/onboarding.json");
  r.startup = { mode: "manual", skipWelcome: true };
  await prepareAntigravityTerminal(r, { command: "fixture" });
  await assert.rejects(readFile(onboardingFile), { code: "ENOENT" });
  r.startup = { mode: "saved", skipWelcome: false };
  await prepareAntigravityTerminal(r, { command: "fixture" });
  await assert.rejects(readFile(onboardingFile), { code: "ENOENT" });
  const settings = await json(settingsFile);
  await writeFile(settingsFile, JSON.stringify({ ...settings, colorScheme: "light" }));
  await mkdir(path.dirname(onboardingFile), { recursive: true });
  await writeFile(onboardingFile, JSON.stringify({ enterpriseOnboardingComplete: false, futurePreference: "keep" }));
  r.startup = { mode: "saved", skipWelcome: true };
  assert.deepEqual((await prepareAntigravityTerminal(r, { command: "fixture" })).applied, ["skipWelcome"]);
  assert.deepEqual(await json(onboardingFile), { enterpriseOnboardingComplete: false, futurePreference: "keep", consumerOnboardingComplete: true, onboardingComplete: true });
  const first = await readFile(onboardingFile, "utf8");
  await prepareAntigravityTerminal(r, { command: "fixture" });
  assert.equal(await readFile(onboardingFile, "utf8"), first);
  const saved = await json(settingsFile);
  assert.equal(saved.colorScheme, "light");
  assert.equal(Object.hasOwn(saved, "enableTelemetry"), false);
});

test("agy reports only owned activity and does not reset reminders on every model invocation", async t => {
  const f = await fixture(t);
  f.messages.push({ id: "message-one", project: f.record.project, toAgentId: f.record.agentId, status: "unread", body: "private-body" });
  const first = await f.observe("PreInvocation"); assert.equal(first.output.injectSteps.length, 1);
  assert.doesNotMatch(JSON.stringify(first), /private-body/);
  for (let i = 0; i < 4; i++) assert.deepEqual((await f.observe("PreInvocation")).output, {});
  assert.deepEqual((await f.observe("PreToolUse", { toolCall: { name: "run_command" } })).output, { decision: "allow" });
  assert.equal((await readTerminalActivity(f.record, f.deps)).phase, "working");
  await f.observe("Stop", { terminationReason: "model_stop", fullyIdle: false });
  assert.equal((await readTerminalActivity(f.record, f.deps)).phase, "working");
  assert.equal((await f.observe("Stop", { terminationReason: "model_stop", fullyIdle: true })).output.decision, "continue");
  assert.deepEqual((await f.observe("Stop", { terminationReason: "model_stop", fullyIdle: true })).output, {});
  const before = await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"));
  assert.deepEqual((await observeAntigravityEvent(f.root, f.identity, "Stop", f.event(), { ...f.deps, nativeProcessToken: "old-process" })).output, {});
  assert.equal(antigravityHookEvent(f.record, "Stop", f.event({ artifactDirectoryPath: f.cwd })), null);
  assert.deepEqual(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json")), before);
});

test("agy recovery follows channel timing, consumes once and excludes quota and manual stops", async t => {
  const f = await fixture(t);
  await configureRecoveryPolicy(f.root, { expectedRevision: 0, rules: [{ id: "site", channelKeys: ["antigravity:agy-test"], enabled: true,
    intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] }, { listChannels: async () => [channel] });
  const { resume } = await f.observe("Stop", { terminationReason: "ERROR", fullyIdle: true, error: "Error 429, Message: rate limited private-detail, Status: RESOURCE_EXHAUSTED" });
  assert.equal(resume.waitMs, 180000); assert.doesNotMatch(JSON.stringify(await json(path.join(f.record.homeDirectory, "bridge-activity.json"))), /private-detail/);
  f.advance(180000); assert.equal(await remainingResumeWait(f.root, f.identity, resume, f.deps), 0);
  assert.equal(await confirmResume(f.root, f.identity, resume, f.deps), true);
  assert.equal(await confirmResume(f.root, f.identity, resume, f.deps), false);
  for (const extra of [{ terminationReason: "error", error: "HTTP 429 quota exhausted" }, { terminationReason: "user_cancelled", error: "HTTP 429" },
    { terminationReason: "error", error: "HTTP 401 unauthorized" }]) {
    const result = await f.observe("Stop", { fullyIdle: true, ...extra }); assert.equal(result.resume, null); assert.deepEqual(result.output, {});
  }
});

test("agy initial session discovery pins one owned session without scanning other histories", async t => {
  const f = await fixture(t), id = f.record.nativeSessionId;
  f.record.nativeSessionId = null; await f.save();
  await f.observe("SessionStart", { conversationId: id, transcriptPath: f.event().transcriptPath.replace("transcript.jsonl", "transcript_full.jsonl") });
  const folder = path.join(f.record.homeDirectory, ".gemini/antigravity-cli/conversations"); await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, id + ".db"), "opaque fixture DB");
  assert.equal((await discoverAntigravitySession(f.record)).id, id);
  assert.deepEqual((await f.observe("PreInvocation", { conversationId: randomUUID() })).output, {});
  assert.equal((await readTerminalActivity(f.record, f.deps)).sessionId, id);
});

test("agy managed runner keeps its task, session and channel through compaction reload and returns one result", async t => {
  const f = await fixture(t); await rm(f.file);
  const alive = new Set([300002]); const calls = []; let done, runError, clock = Date.parse("2026-11-28T00:00:00Z");
  const closed = new Promise(resolve => { done = resolve; });
  const deps = { installationRoot: path.join(f.directory, "installation"), baseEnv: { USERPROFILE: path.join(f.directory, "profile") },
    now: () => ++clock, pid: 300002, heartbeatMs: 50, announce: () => {}, listChannels: async () => [channel],
    launch: async () => ({ accepted: true, pid: 300001 }), isAlive: pid => alive.has(pid), readProcessStartTimes: async () => [],
    prepareChannel: async ({ homeDirectory }) => { await mkdir(homeDirectory, { recursive: true }); return { channel, executable: "fixture.exe", env: { GEMINI_API_KEY: "fixture-key" } }; } };
  const terminal = (await createTerminal(f.root, { project: f.record.project, requestId: "create", agentType: "antigravity", cwd: f.cwd,
    fullAccess: true, model: "fixture-model", effort: "max", autoCompactTokens: 200000 }, deps)).terminal;
  assert.equal(terminal.autoReceive, false); assert.equal(terminal.canManageSession, false);
  const file = path.join(f.root, ".runtime/terminals", terminal.project, terminal.id + ".json"), sessionId = randomUUID();
  const identity = { project: terminal.project, terminalId: terminal.id, runId: terminal.runId };
  const hook = async (name, extra = {}) => {
    const record = await json(file), brain = path.join(record.homeDirectory, ".gemini/antigravity-cli/brain", sessionId);
    return observeAntigravityEvent(f.root, identity, name, { conversationId: sessionId, workspacePaths: [f.cwd], artifactDirectoryPath: brain,
      transcriptPath: path.join(brain, ".system_generated/logs/transcript.jsonl"), ...extra }, { ...deps, nativeProcessToken: record.nativeProcessToken });
  };
  const running = runOwnedTerminal(f.root, identity, { ...deps, runCli: async options => {
    const index = calls.length; calls.push({ ...options, env: { ...options.env } });
    const pid = 300003 + index; alive.add(pid); await options.onSpawn(pid);
    const record = await json(file), folder = path.join(record.homeDirectory, ".gemini/antigravity-cli/conversations");
    await mkdir(folder, { recursive: true }); await writeFile(path.join(folder, sessionId + ".db"), "opaque fixture DB");
    await hook("SessionStart");
    if (!index) await hook("PreInvocation");
    await Promise.race([closed, new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }))]);
    alive.delete(pid); options.onExit?.(); return { exitCode: 0 };
  } }); running.catch(error => { runError = error; });
  t.after(async () => { done(); await running.catch(() => {}); });
  const wait = async check => { const end = Date.now() + 10000; while (!await check()) {
    if (runError) throw runError;
    if (Date.now() >= end) { const r = await json(file); assert.fail(JSON.stringify({ status: r.status, change: r.compactionChange,
      activity: await readTerminalActivity(r, deps), calls: calls.length })); }
    await new Promise(resolve => setTimeout(resolve, 25)); } };
  await wait(async () => (await json(file)).nativeSessionId === sessionId);
  await registerAgent(f.root, { project: terminal.project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  let task = await createTask(f.root, { project: terminal.project, taskId: "owned-task", title: "Fixture", goal: "Local test only", cwd: f.cwd,
    targetAgentId: terminal.agentId, replyToAgentId: "controller" });
  const configPath = path.join((await json(file)).homeDirectory, ".gemini/config/mcp_config.json");
  const config = await json(configPath), env = config.mcpServers.cli_link.env;
  config.mcpServers.other = { command: "keep" };
  await writeFile(configPath, JSON.stringify(config));
  task = await claimTerminalTask(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision }, { ...deps, env });
  await saveTaskCheckpoint(f.root, { project: task.project, taskId: task.id, agentId: terminal.agentId, expectedRevision: task.revision,
    attempt: 1, summary: "Retain this checkpoint", nextAction: "Finish fixture" });
  const before = await getTask(f.root, task.project, task.id);
  for (const message of await readMessages(f.root, { project: task.project, toAgentId: terminal.agentId }))
    await acknowledgeMessage(f.root, { project: task.project, messageId: message.id, agentId: terminal.agentId });
  const configure = async (value, requestId) => { const record = await json(file); return configureTerminal(f.root, { project: record.project, terminalId: record.id,
    expectedRevision: record.revision, requestId, applyToRunning: true, autoCompactTokens: value }, deps); };
  await configure(300000, "300k"); await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(calls.length, 1);
  await hook("Stop", { terminationReason: "model_stop", fullyIdle: true });
  await wait(async () => (await json(file)).compactionChange.state === "applied");
  assert.equal(calls[1].env.AGY_CLI_AUTO_COMPACT_OVERRIDE, "300000"); assert.ok(calls[1].args.includes(sessionId));
  const firstReload = (await json(configPath)).mcpServers.cli_link.env;
  assert.equal(firstReload.KELIVO_BRIDGE_CHILD_ID, calls[1].env.KELIVO_BRIDGE_CHILD_ID);
  assert.equal(calls[1].args.includes("--prompt-interactive"), false); assert.ok(calls[1].args.includes("--dangerously-skip-permissions"));
  await configure(null, "default"); await wait(async () => (await json(file)).compactionChange.state === "applied");
  assert.equal(calls[2].env.AGY_CLI_AUTO_COMPACT_OVERRIDE, undefined);
  const after = await getTask(f.root, task.project, task.id); assert.equal(after.attempts, 1); assert.deepEqual(after.checkpoint, before.checkpoint);
  assert.equal(after.run.runId, terminal.runId); assert.equal(after.replyToAgentId, "controller");
  const finalConfig = await json(configPath), current = finalConfig.mcpServers.cli_link.env;
  assert.deepEqual(finalConfig.mcpServers.other, config.mcpServers.other);
  const report = { project: task.project, taskId: task.id, expectedRevision: after.revision, status: "completed", summary: "Fixture done", verification: "Local simulation" };
  for (const stale of [env, firstReload])
    await assert.rejects(updateTerminalTask(f.root, report, { ...deps, env: stale }), { code: "terminal_identity_unconfirmed" });
  assert.equal(current.KELIVO_BRIDGE_CHILD_ID, calls[2].env.KELIVO_BRIDGE_CHILD_ID);
  assert.notEqual(current.KELIVO_BRIDGE_CHILD_ID, firstReload.KELIVO_BRIDGE_CHILD_ID);
  await updateTerminalTask(f.root, report, { ...deps, env: current });
  assert.equal((await readMessages(f.root, { project: task.project, toAgentId: "controller" })).length, 1);
  done(); await running;
  const card = (await listTerminals(f.root, task.project, deps, { client: "antigravity" })).terminals[0];
  assert.equal(card.nativeSessionId, sessionId); assert.equal(card.canAutoReceive, false); assert.equal(card.selectedChannelId, channel.id);
  const waitForExit = await openTerminal(f.root, { project: task.project, terminalId: card.id, expectedRevision: card.revision, requestId: "runner-still-live" }, deps);
  assert.equal(waitForExit.action, "attention_required");
  assert.equal((await json(file)).mcpChildId, current.KELIVO_BRIDGE_CHILD_ID);
  alive.delete(deps.pid);
  const reopened = await openTerminal(f.root, { project: task.project, terminalId: card.id, expectedRevision: waitForExit.terminal.revision, requestId: "reopen" }, deps);
  assert.equal(reopened.action, "launched");
  assert.notEqual(reopened.terminal.runId, terminal.runId);
  assert.equal(reopened.terminal.nativeSessionId, sessionId);
  assert.equal((await json(file)).mcpChildId, undefined);
});
