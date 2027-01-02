import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { listRecoveryCatalog, codexRecoveryRows, createDesktopLifecycleReader, addBlockedDesktopGoals, recoveryCatalogError as fail } from "./recovery-catalog.mjs";
import { listDesktopWake, readDesktopWake, configureDesktopWake, configureDesktopRecovery, resolveDesktopGoalContext, reconcileDesktopLifecycle, readDesktopLifecycleForDisplay, desktopRecoveryHome } from "./desktop-wake.mjs";
import { inspectDesktopThread } from "./desktop-context.mjs";
import { connectCodexApp, discoverCodexAppContext, discoverCodexAppPipes } from "./codex-app-client.mjs";
import { listAgents, registerAgent } from "./workflow.mjs";
import { listTerminals, configureTerminalRecovery } from "./terminals.mjs";
import { normalizeRetryableErrors } from "./recovery-errors.mjs";
import { normalizeRecoveryRules } from "./recovery-rules.mjs";
import { resourceMismatchRecoveryEnabled } from "./codex-recovery.mjs";
import { readRecoveryPolicy, effectiveRecoverySettings } from "./recovery-policy.mjs";
import { recoveryChannel, createRecoveryChannelReader } from "./recovery-channel.mjs";
import { listAntigravityAppConnections, configureAntigravityApp } from "./antigravity-app.mjs";

const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const ID = /^desktop:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const CLI_ID = /^(claude|codex-cli|antigravity):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const APP_ID = /^antigravity-app:([a-z0-9][a-z0-9._-]{0,63}):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const terminalSessionKey = terminal => `${terminal.agentType === "codex" ? "codex-cli" : terminal.agentType}:${terminal.nativeSessionId}`;
async function cliTerminals(root, deps, client = "all", sessionIds = null, projection = null) {
  const windowClient = client === "codex-cli" ? "codex" : client;
  return (await (deps.listTerminals ?? listTerminals)(root, null, deps, { client: windowClient,
    ...(sessionIds ? { sessionIds } : {}), ...(projection ? { projection } : {}) })).terminals.filter(terminal =>
    ["codex", "claude", "antigravity"].includes(terminal.agentType) && CLI_ID.test(terminalSessionKey(terminal))
      && CLI_ID.test(`claude:${terminal.id}`) && CLI_ID.test(`claude:${terminal.runId}`));
}
function terminalOwner(terminals, id) {
  const copies = terminals.filter(terminal => terminalSessionKey(terminal) === id);
  if (copies.length === 1) return copies[0];
  const active = copies.filter(terminal => !["idle", "exited"].includes(terminal.observation.state) || terminal.recover);
  return active.length === 1 ? active[0] : null;
}
async function optionalJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}
async function bindings(root) {
  const projects = await readdir(path.join(root, ".runtime/desktop-wake"), { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return []; throw error;
  });
  return (await Promise.all(projects.filter(item => item.isDirectory() && PROJECT.test(item.name))
    .map(item => listDesktopWake(root, item.name)))).flat();
}
async function bindingFor(root, rows, threadId, project) {
  const owner = await optionalJson(path.join(root, ".runtime/desktop-wake/.targets", `${threadId}.json`));
  const same = rows.filter(row => row.threadId === threadId);
  if (owner) return same.find(row => row.project === owner.project && row.agentId === owner.agentId) ?? null;
  return same.find(row => row.project === project) ?? same[0] ?? null;
}
async function exactBinding(root, threadId, project) {
  const owner = await optionalJson(path.join(root, ".runtime/desktop-wake/.targets", `${threadId}.json`));
  if (owner) {
    const binding = await readDesktopWake(root, owner);
    return binding?.threadId === threadId ? binding : null;
  }
  // Old bindings may predate the target index. Preserve their ownership rather
  // than making a second registration just to avoid this one migration read.
  return bindingFor(root, await bindings(root), threadId, project);
}

export async function listRecoverySessions(root, { project, query = "", client = "all" }, deps = {}) {
  if (!PROJECT.test(project)) throw fail("invalid_recovery_request");
  const exactThread = ID.exec(`desktop:${query}`)?.[1]?.toLowerCase();
  const targetedTerminals = exactThread && ["claude", "codex-cli", "antigravity"].includes(client)
    ? await cliTerminals(root, deps, client, [exactThread], "recovery") : null;
  // Global history and owned CLI observations are independent. A slow history
  // catalog must not postpone starting the exact native-window reads.
  const [catalog, desktopBindings, terminals] = await Promise.all([
    targetedTerminals?.length ? { sessions: [], sources: [{ client, available: true }], truncated: false }
      : (deps.catalog ?? listRecoveryCatalog)({ query, client }, { ...deps,
        claudeMetadataCacheFile: path.join(root, ".runtime", "claude-recovery-metadata.json") }),
    client === "all" || client === "codex-desktop"
      ? exactThread ? exactBinding(root, exactThread, project).then(binding => [binding].filter(Boolean)) : bindings(root) : [],
    targetedTerminals ?? (["codex-desktop", "antigravity-app"].includes(client) ? []
      : cliTerminals(root, deps, client, exactThread ? [exactThread] : null, "recovery")),
  ]);
  const lifecycleReader = createDesktopLifecycleReader();
  let reconciled;
  try {
    const readDeps = { ...deps, readDesktopLifecycle: deps.readDesktopLifecycle ?? lifecycleReader.read };
    reconciled = await Promise.all(desktopBindings.map(async binding =>
      await readDesktopLifecycleForDisplay(root, binding, readDeps) ?? { binding, lifecycle: { state: "unknown" } }));
  } finally { lifecycleReader.close(); }
  const existing = reconciled.map(item => item.binding);
  const boundThreads = new Set(existing.map(binding => binding.threadId));
  const entries = new Map(catalog.sessions.filter(row => !row.archived).map(row => [row.id, row]));
  // Isolated CLI homes are not in Desktop's or CC Switch's global history catalogs.
  for (const terminal of terminals) {
    const id = terminalSessionKey(terminal);
    if (["missing", "archived"].includes(terminal.session?.state)) continue;
    if (entries.has(id) || query && !`${terminal.title} ${terminal.nativeSessionId}`.toLowerCase().includes(query.toLowerCase())) continue;
    entries.set(id, { id, client: terminal.agentType === "codex" ? "codex-cli" : terminal.agentType, sessionId: terminal.nativeSessionId,
      title: terminal.title, cwd: terminal.cwd, updatedAt: terminal.updatedAt, archived: terminal.session?.state === "archived" });
  }
  // A filtered catalog is not deletion evidence. Read the exact saved profile;
  // only a successful lookup can remove a deleted row or close its guard.
  for (const { binding, lifecycle } of reconciled) {
    const id = `desktop:${binding.threadId}`;
    if (binding.archived || binding.deleted || ["archived", "deleted"].includes(lifecycle.state)) { entries.delete(id); continue; }
    if (entries.has(id)) {
      if (lifecycle.row) entries.set(id, { ...entries.get(id), ...lifecycle.row, updatedAt: entries.get(id).updatedAt });
      continue;
    }
    const row = lifecycle.row ?? { id, client: "codex-desktop", sessionId: binding.threadId,
      title: binding.threadTitle, updatedAt: null, cwd: null, archived: false, historyMissing: true };
    if (!query || `${row.title ?? ""} ${row.sessionId}`.toLowerCase().includes(query.toLowerCase())) entries.set(id, row);
  }
  const sessions = [];
  const policy = await readRecoveryPolicy(root);
  if (client === "all" || client === "antigravity-app") {
    try {
      const appConnections = await (deps.listAppConnections ?? listAntigravityAppConnections)(root);
      for (const binding of appConnections) {
        if (!binding.enabled || ["archived", "deleted"].includes(binding.lifecycle?.state)
          || query && !`${binding.title ?? ""} ${binding.conversationId}`.toLowerCase().includes(query.toLowerCase())) continue;
        const resolved = effectiveRecoverySettings(binding.recoverySettings, policy);
        const recovery = binding.recovery ?? {};
        sessions.push({ id: `antigravity-app:${binding.project}:${binding.conversationId}`, client: "antigravity-app",
          project: binding.project, sessionId: binding.conversationId, title: binding.title, cwd: null,
          updatedAt: binding.lastSentAt ?? binding.updatedAt, archived: false, enabled: binding.recover,
          revision: binding.revision, settingsSource: resolved.settingsSource, baseSettings: resolved.base,
          effectiveSettings: resolved.effective, channel: null, channelSupported: false, channelKnown: false, channelRule: null,
          canEdit: true, canEnable: true, canDisable: true, checkedAt: binding.lifecycle?.checkedAt ?? null,
          state: !binding.recover ? "disabled" : !binding.serviceOnline ? "unavailable" : binding.lifecycle?.runState === "RUN_STATE_RUNNING" ? "running"
            : ({ sent: "waiting_for_turn", stopped: "waiting_for_user", uncertain: "waiting_for_user" })[recovery.state] ?? recovery.state ?? "watching",
          reason: !binding.serviceOnline ? "antigravity_app_unavailable" : recovery.state === "uncertain" ? "antigravity_delivery_unconfirmed"
            : recovery.state === "stopped" ? recovery.code : null });
      }
      catalog.sources.push({ client: "antigravity-app", available: true });
    } catch { catalog.sources.push({ client: "antigravity-app", available: false }); }
  }
  const readChannel = createRecoveryChannelReader(root, deps);
  let desktopChannel;
  const desktopChannels = new Map();
  const bindingKey = binding => `${binding.project}:${binding.agentId}`;
  const desktopBindingsByOwner = new Map(reconciled.map(item => [bindingKey(item.binding), item]));
  const goalTargets = [];
  for (const row of entries.values()) {
    if (row.client !== "codex-desktop") {
      const terminal = terminalOwner(terminals, row.id), copies = terminals.filter(item => terminalSessionKey(item) === row.id);
      if (copies.length && copies.every(item => ["missing", "archived"].includes(item.session?.state))) continue;
      const running = terminal?.observation.state === "running";
      const resolved = effectiveRecoverySettings(terminal?.recoverySettings, policy,
        terminal ? await readChannel({ terminal }) : null, terminal?.recoverySettings?.policyMemory);
      sessions.push({ ...row, enabled: copies.some(item => item.recover), revision: terminal?.revision ?? null,
        intervalSeconds: terminal ? terminal.recoverySettings?.intervalSeconds ?? 1 : null,
        maxMinutes: terminal ? terminal.recoverySettings?.maxMinutes ?? 0 : null,
        settingsSource: resolved.settingsSource, baseSettings: resolved.base, effectiveSettings: resolved.effective,
        channel: resolved.channel, channelKnown: resolved.channelKnown, channelRule: resolved.rule, canEdit: Boolean(terminal),
        retryableErrors: terminal?.recoverySettings?.retryableErrors ?? [],
        restartOnResourceMismatch: resourceMismatchRecoveryEnabled(terminal),
        sessionRecovery: terminal?.sessionRecovery ?? null,
        checkedAt: terminal?.recovery?.checkedAt ?? null,
        ...(terminal?.recovery?.failureOrigin ? { failureOrigin: terminal.recovery.failureOrigin } : {}),
        state: terminal?.recover ? !running ? "unavailable" : terminal.recovery?.state ?? "watching" : "disabled",
        canEnable: Boolean(terminal?.canRecover && running && !row.archived), canDisable: Boolean(terminal),
        reason: !terminal ? copies.length ? "cli_session_ambiguous" : "client_recovery_unavailable"
          : row.archived ? "archived" : !running ? "terminal_not_ready" : !terminal.canRecover ? "recovery_unsupported" : terminal.recovery?.code ?? null });
      continue;
    }
    const binding = boundThreads.has(row.sessionId) ? await bindingFor(root, existing, row.sessionId, project) : null;
    const owner = binding && desktopBindingsByOwner.get(bindingKey(binding));
    let channel;
    if (binding) {
      const home = Object.hasOwn(owner, "desktopHome") ? owner.desktopHome : await desktopRecoveryHome(root, binding);
      if (!desktopChannels.has(home)) desktopChannels.set(home, await readChannel({ desktopHome: home }));
      channel = desktopChannels.get(home);
    } else channel = await (desktopChannel ??= readChannel({ desktopHome: deps.desktopHome }));
    const resolved = effectiveRecoverySettings(binding?.recovery ?? { settingsSource: "default" }, policy, channel, binding?.recovery.policyMemory);
    const session = { ...row, enabled: binding?.recovery.enabled === true, revision: binding?.revision ?? null,
      intervalSeconds: binding?.recovery.intervalSeconds ?? 1, maxMinutes: binding?.recovery.maxMinutes ?? 0,
      resumeGoal: binding ? binding.recovery.resumeGoal === true : true,
      settingsSource: resolved.settingsSource, baseSettings: resolved.base, effectiveSettings: resolved.effective,
      channel: resolved.channel, channelKnown: resolved.channelKnown, channelRule: resolved.rule, canEdit: Boolean(binding) || !row.archived && !row.historyMissing,
      retryableErrors: binding?.recovery.retryableErrors ?? [],
      checkedAt: binding?.recovery.checkedAt ?? null,
      state: binding?.recovery.state ?? "disabled", canEnable: !row.archived && !row.historyMissing,
      canDisable: !row.archived || Boolean(binding), reason: row.archived ? "archived" : row.historyMissing ? "history_unavailable" : binding?.recovery.code ?? null };
    sessions.push(session);
    if (session.enabled && owner.lifecycle.state === "present" && !row.historyMissing && !row.archived)
      goalTargets.push({ desktopHome: owner.desktopHome, session, failure: binding.recovery.lastFailure?.observation });
  }
  addBlockedDesktopGoals(goalTargets);
  return { ...catalog, sessions };
}

async function newBinding(root, project, threadId, deps) {
  const rows = (deps.codexRows ?? codexRecoveryRows)({ query: threadId, limit: 2 }, deps);
  if (!rows.some(row => row.sessionId === threadId && row.client === "codex-desktop" && !row.archived)) throw fail("desktop_target_unavailable");
  await (deps.inspectThread ?? inspectDesktopThread)(threadId, deps);
  const pipes = await (deps.findPipes ?? discoverCodexAppPipes)();
  if (!pipes.length) throw fail("desktop_connection_unavailable");
  const env = deps.env ?? process.env;
  const userHome = env.USERPROFILE || os.homedir();
  const context = await resolveDesktopGoalContext(root, await (deps.discoverContext ?? discoverCodexAppContext)({ USERPROFILE: userHome,
    CODEX_HOME: deps.desktopHome ?? path.join(userHome, ".codex"), CODEX_THREAD_ID: threadId,
    CODEX_APP_RUNTIME_CLI_PATH: env.CODEX_APP_RUNTIME_CLI_PATH,
    CODEX_CLI_PATH: env.CODEX_CLI_PATH, CODEX_BIN: env.CODEX_BIN,
    CODEX_APP_TOOLS_PIPE_PATH: pipes[0], CODEX_MCP_NODE_PATH: process.execPath }), deps);
  const app = await (deps.connectApp ?? connectCodexApp)(context, { scanBackoffMs: 0 });
  let connected, wakeEligible = false;
  try {
    const thread = await app.readThread();
    if (thread.id !== threadId || thread.archived) throw fail("desktop_target_unavailable");
    wakeEligible = ["active", "idle", "notLoaded"].includes(thread.state);
    connected = app.context ?? context;
  } finally { await app.close(); }
  const agentId = `codex-desktop-${threadId}`;
  const agent = (await listAgents(root, project)).find(row => row.agentId === agentId);
  if (agent && (agent.agentType !== "codex" || agent.runtime !== "desktop")) throw fail("desktop_agent_required");
  if (!agent) await registerAgent(root, { project, agentId, agentType: "codex", runtime: "desktop", displayName: `Codex Desktop ${threadId}` });
  return configureDesktopWake(root, { project, agentId, expectedRevision: 0, enabled: wakeEligible }, { context: connected, connectApp: deps.connectApp });
}

const publicCodes = new Set(["desktop_target_unavailable", "desktop_connection_unavailable", "desktop_wake_revision_conflict",
  "desktop_recovery_already_bound", "desktop_agent_required", "client_recovery_unavailable", "desktop_history_unavailable", "LOCK_BUSY",
  "cli_session_ambiguous", "terminal_not_ready", "terminal_identity_unconfirmed", "revision_conflict", "recovery_unsupported",
  "antigravity_connection_disabled", "antigravity_connection_revision_conflict", "antigravity_conversation_unavailable"]);
export async function configureRecoverySessions(root, input, deps = {}) {
  const { project, sessionIds, enabled, expectedRevisions } = input;
  if (!PROJECT.test(project) || !Array.isArray(sessionIds) || sessionIds.length < 1 || sessionIds.length > 20 ||
    sessionIds.some(id => typeof id !== "string" || id.length > 128) || new Set(sessionIds).size !== sessionIds.length ||
    (enabled !== undefined && typeof enabled !== "boolean") || !expectedRevisions || typeof expectedRevisions !== "object" || Array.isArray(expectedRevisions) ||
    sessionIds.some(id => !Object.hasOwn(expectedRevisions, id) || !(expectedRevisions[id] === null || Number.isSafeInteger(expectedRevisions[id]) && expectedRevisions[id] > 0)))
    throw fail("invalid_recovery_request");
  const preferences = {};
  if (input.settingsSource !== undefined) {
    if (!["default", "custom"].includes(input.settingsSource) || input.settingsSource === "default"
      && (["intervalSeconds", "maxMinutes", "resumeGoal", "errorRules"].some(key => input[key] !== undefined)
        || input.retryableErrors !== undefined && (!Array.isArray(input.retryableErrors) || input.retryableErrors.length))) throw fail("invalid_recovery_request");
    preferences.settingsSource = input.settingsSource;
  }
  if (enabled === undefined && !["settingsSource", "intervalSeconds", "maxMinutes", "resumeGoal", "retryableErrors", "errorRules", "restartOnResourceMismatch"].some(key => input[key] !== undefined))
    throw fail("invalid_recovery_request");
  if (input.retryableErrors !== undefined) {
    try { preferences.retryableErrors = normalizeRetryableErrors(input.retryableErrors); }
    catch { throw fail("invalid_recovery_request"); }
  }
  if (input.errorRules !== undefined) {
    if (input.retryableErrors !== undefined) throw fail("invalid_recovery_request");
    try { preferences.errorRules = normalizeRecoveryRules(input.errorRules); }
    catch { throw fail("invalid_recovery_request"); }
  }
  if (input.restartOnResourceMismatch !== undefined) {
    if (typeof input.restartOnResourceMismatch !== "boolean" || sessionIds.some(id => !id.startsWith("codex-cli:"))) throw fail("invalid_recovery_request");
    preferences.restartOnResourceMismatch = input.restartOnResourceMismatch;
  }
  if (input.resumeGoal !== undefined && typeof input.resumeGoal !== "boolean") throw fail("invalid_recovery_request");
  if (input.continueNow !== undefined && (typeof input.continueNow !== "boolean" || input.continueNow && (!enabled
    || sessionIds.some(id => !ID.test(id) || expectedRevisions[id] === null))))
    throw fail("invalid_recovery_request");
  for (const [key, min, max] of [["intervalSeconds", 1, 3600], ["maxMinutes", 0, 120]]) {
    if (input[key] === undefined) continue;
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) throw fail("invalid_recovery_request");
    preferences[key] = input[key];
  }
  const results = [];
  const cliReads = new Map();
  for (const id of sessionIds) {
    try {
      const app = APP_ID.exec(id);
      if (app) {
        if (input.resumeGoal !== undefined || input.restartOnResourceMismatch !== undefined)
          throw fail("recovery_unsupported");
        const result = await (deps.configureAppConnection ?? configureAntigravityApp)(root, {
          project: app[1], conversationId: app[2], expectedRevision: expectedRevisions[id],
          ...(enabled !== undefined ? { recover: enabled } : {}), ...(enabled === false ? {} : preferences),
        }, deps);
        results.push({ id, ok: true, enabled: result.recover, revision: result.revision });
        continue;
      }
      if (CLI_ID.test(id)) {
        const client = CLI_ID.exec(id)[1];
        if (!cliReads.has(client)) cliReads.set(client, cliTerminals(root, deps, client,
          sessionIds.map(value => CLI_ID.exec(value)).filter(match => match?.[1] === client).map(match => match[2]), "recovery"));
        const terminals = await cliReads.get(client), terminal = terminalOwner(terminals, id);
        if (!terminal) throw fail(terminals.some(item => terminalSessionKey(item) === id) ? "cli_session_ambiguous" : "client_recovery_unavailable");
        if (terminal.revision !== expectedRevisions[id]) throw fail("revision_conflict");
        const configured = await (deps.configureTerminalRecovery ?? configureTerminalRecovery)(root, {
          project: terminal.project, terminalId: terminal.id, requestId: `recovery-${randomUUID()}`, expectedRevision: terminal.revision,
          expectedSessionId: terminal.nativeSessionId, expectedRunId: terminal.runId, ...(enabled !== undefined ? { enabled } : {}), ...(enabled === false ? {} : preferences),
        }, deps, { receiptOnly: true });
        results.push({ id, ok: true, enabled: configured.terminal.recover, revision: configured.terminal.revision });
        continue;
      }
      const match = ID.exec(id);
      if (!match) throw fail("client_recovery_unavailable");
      const threadId = match[1].toLowerCase();
      let binding = await exactBinding(root, threadId, project);
      if ((binding?.revision ?? null) !== expectedRevisions[id]) throw fail("desktop_wake_revision_conflict");
      if (!binding && enabled === false && !Object.keys(preferences).length && input.resumeGoal === undefined) { results.push({ id, ok: true, enabled: false, revision: null }); continue; }
      if (!binding) binding = await newBinding(root, project, threadId, deps);
      const result = await configureDesktopRecovery(root, { project: binding.project, agentId: binding.agentId,
        expectedRevision: binding.revision, ...(enabled !== undefined ? { enabled } : {}), ...(enabled === false ? {} : preferences),
          ...(enabled !== false && input.resumeGoal !== undefined ? { resumeGoal: input.resumeGoal } : {}),
          ...(input.continueNow ? { continueNow: true } : {}) }, deps);
      const continuation = result.continuation;
      const ok = !input.continueNow || Boolean(continuation && !continuation.code && (continuation.sent || continuation.goalResumed
        || ["running", "waiting_for_turn"].includes(continuation.state)));
      results.push({ id, ok, enabled: result.recovery.enabled, revision: result.revision,
        ...(continuation ? { continuation, ...(ok ? {} : { code: continuation.code ?? "desktop_continuation_changed" }) } : {}) });
    } catch (error) { results.push({ id, ok: false, code: publicCodes.has(error.code) ? error.code : "recovery_configuration_failed" }); }
  }
  return { results };
}
