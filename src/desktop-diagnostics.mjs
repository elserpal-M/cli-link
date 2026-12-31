import { randomUUID, randomBytes, createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWrite } from "./atomic-file.mjs";
import { acquireDirectoryLock } from "./lock.mjs";
import { diagnosticLocation, diagnosticConnection, readChannelDiagnostics, requestSession,
  startChannelDiagnostics, stopChannelDiagnostics } from "./channel-diagnostics.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const REQUEST = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const runner = fileURLToPath(new URL("../scripts/desktop-diagnostics-runner.mjs", import.meta.url));
const fail = code => Object.assign(new Error("Desktop diagnostics could not be updated. Refresh the diagnostic panel."), { code });
const identity = serviceId => ({ client: "codex-desktop", serviceId, project: "desktop" });
export const desktopIdentity = identity;
export const settingsPath = (root, serviceId) => diagnosticLocation(root, identity(serviceId)).replace(/\.json$/, ".settings.json");
const isCodex = channel => (channel.agentType ?? "codex") === "codex" && (channel.protocol ?? "responses") === "responses";
const publicSettings = settings => ({ serviceId: settings.serviceId,
  channel: Object.fromEntries(["id", "name", "host", "model", "protocol", "agentType"].map(key => [key, settings.channel[key] ?? null])), project: settings.project,
  revision: settings.revision, enabledThreads: settings.enabledThreads, replayCompatibility: settings.replayCompatibility === true,
  outboundRedaction: settings.outboundRedaction === true, updatedAt: settings.updatedAt });
export function serviceIdFor(root, channelId) {
  const directory = path.resolve(root);
  const hash = createHash("sha256").update(JSON.stringify(["cli-link-desktop-diagnostics", process.platform === "win32" ? directory.toLowerCase() : directory, channelId])).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}
export async function readSettings(root, serviceId) {
  const file = settingsPath(root, serviceId);
  try {
    if ((await stat(file)).size > 65536) throw fail("diagnostics_settings_unavailable");
    const value = JSON.parse(await readFile(file, "utf8"));
    if (value.schemaVersion !== 1 || value.serviceId !== serviceId || !PROJECT.test(value.project)
      || !Number.isSafeInteger(value.revision) || value.revision < 1 || !Array.isArray(value.enabledThreads)
      || value.enabledThreads.length > 100 || value.enabledThreads.some(id => !UUID.test(id))
      || value.replayCompatibility !== undefined && typeof value.replayCompatibility !== "boolean"
      || value.outboundRedaction !== undefined && typeof value.outboundRedaction !== "boolean"
      || value.privateHeaderNames !== undefined && (!Array.isArray(value.privateHeaderNames) || value.privateHeaderNames.some(name => typeof name !== "string"))
      || !/^[a-f0-9]{64}$/.test(value.token ?? "") || typeof value.upstream !== "string"
      || typeof value.channel?.id !== "string" || serviceIdFor(root, value.channel.id) !== serviceId) throw fail("diagnostics_settings_unavailable");
    return value;
  } catch (error) { if (error.code === "ENOENT") return null; throw fail("diagnostics_settings_unavailable"); }
}
async function allSettings(root) {
  const dir = path.dirname(settingsPath(root, "00000000-0000-0000-0000-000000000000"));
  const names = await readdir(dir).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  const rows = [];
  for (const name of names.filter(name => name.endsWith(".settings.json")).slice(0, 100)) {
    const id = name.slice(0, -14);
    if (UUID.test(id)) {
      const value = await readSettings(root, id);
      if (value) rows.push(publicSettings(value));
    }
  }
  return rows;
}
export async function listDesktopDiagnostics(root, { query = "", servicesOnly = false } = {}, deps = {}) {
  if (typeof query !== "string" || query.length > 200 || typeof servicesOnly !== "boolean") throw fail("invalid_diagnostics_request");
  const services = await allSettings(root);
  // A conversation's record selector needs saved service identities only. The
  // configuration page still discovers chats and available channels explicitly.
  if (servicesOnly) return { services: services.filter(row => isCodex(row.channel)), windows: [], channels: [], truncated: false,
    historyAvailable: false, channelsAvailable: false, servicesOnly: true };
  let windows = [], historyAvailable = true, channels = [], channelsAvailable = true;
  try { windows = (deps.codexRows ?? (await import("./recovery-catalog.mjs")).codexRecoveryRows)({ query, limit: 301, client: "codex-desktop", diagnosticSubagent: true }, deps).filter(row => row.client === "codex-desktop"); }
  catch { historyAvailable = false; }
  try {
    const { listDiagnosticChannels, supportsDiagnosticChannel } = await import("./cli-channels.mjs");
    const options = { databasePath: deps.databasePath, baseEnv: deps.baseEnv };
    const rows = deps.listChannels ? (await deps.listChannels(options)).filter(supportsDiagnosticChannel) : listDiagnosticChannels(options);
    // Suggest compatibility only for a new supported Responses service. Discovery
    // never starts a proxy, overrides a saved opt-out or edits a provider.
    const configured = new Set(services.map(row => row.serviceId));
    channels = rows.map(row => {
      const serviceId = serviceIdFor(root, row.id);
      return { ...row, serviceId, replayCompatibilityDefault: isCodex(row) && !configured.has(serviceId) };
    });
  } catch { channelsAvailable = false; }
  const known = new Set(windows.map(row => row.sessionId));
  for (const id of new Set(services.flatMap(row => row.enabledThreads))) if (!known.has(id) && (!query || id.includes(query))) {
    windows.push({ id: "desktop:" + id, client: "codex-desktop", sessionId: id, title: null, historyMissing: true });
  }
  return { windows: windows.slice(0, 300), truncated: windows.length > 300, historyAvailable, channelsAvailable, channels, services };
}
export async function readDesktopDiagnostics(root, { serviceId, threadId }, deps = {}) {
  if (threadId !== undefined && !UUID.test(threadId)) throw fail("invalid_diagnostics_request");
  const settings = await readSettings(root, serviceId);
  if (!settings) return { serviceId, revision: 0, enabledThreads: [], state: "off", records: [] };
  const status = await readChannelDiagnostics(root, identity(serviceId));
  const result = { ...status, ...publicSettings(settings), state: status.state === "off" ? "unavailable" : status.state };
  if (threadId === undefined) return result;
  if (!isCodex(settings.channel)) throw fail("invalid_diagnostics_request");
  const id = threadId.toLowerCase();
  const lastResponseRoute = status.state === "running" && status.port
    ? (await import("./desktop-context.mjs")).lastDesktopResponseRoute(id, `http://127.0.0.1:${status.port}/${settings.token}/v1/responses`, status.startedAt, deps)
    : null;
  return { ...result, threadId: id, enabled: result.enabledThreads.includes(id), lastResponseRoute,
    enabledThreads: result.enabledThreads.filter(value => value === id),
    records: result.records.filter(row => row.sessionId === id || row.parentThreadId === id) };
}
export function startDesktopDiagnosticsMonitor(root, { intervalMs = 10000, ...deps } = {}) {
  let stopped = false, running = false, inFlight = Promise.resolve();
  const pass = async () => {
    running = true;
    try {
      for (const service of await allSettings(root)) {
        if (stopped) break;
        if (!service.enabledThreads.length && !service.replayCompatibility && !service.outboundRedaction) continue;
        let release;
        try {
          if (await serviceRunning(root, service) || stopped) continue;
          // Serialize with pause/stop and re-read the saved selection before launch.
          release = await acquireDirectoryLock(settingsPath(root, service.serviceId) + ".lock", { waitMs: 1000 });
          const settings = await readSettings(root, service.serviceId);
          if (!stopped && (settings?.enabledThreads.length || settings?.replayCompatibility || settings?.outboundRedaction)) await ensureService(root, settings, deps);
        } catch { /* Keep the saved address and selection; a later local pass can retry. */ }
        finally { await release?.(); }
      }
    } finally { running = false; }
  };
  const schedule = () => { if (!stopped && !running) inFlight = pass().catch(() => {}); };
  const timer = setInterval(schedule, intervalMs);
  timer.unref();
  schedule();
  return { close() { stopped = true; clearInterval(timer); return inFlight; } };
}
async function serviceRunning(root, settings) {
  const current = await readChannelDiagnostics(root, identity(settings.serviceId), { includeRecords: false });
  if (current.state !== "running") return false;
  if (settings.replayCompatibility && current.replayCompatibilityVersion !== 1) throw fail("diagnostics_restart_required");
  if (settings.outboundRedaction && current.outboundRedactionVersion !== 1) throw fail("diagnostics_restart_required");
  return true;
}
export async function ensureService(root, settings, deps) {
  if (await serviceRunning(root, settings)) return;
  if (deps.startService) await deps.startService(root, settings.serviceId);
  else {
    // Use the portable host's launcher: detached children still belong to Codex's
    // Windows Job and can disappear when the application exits.
    const { startIndependentProcess } = await import("./portable-process.mjs");
    await startIndependentProcess(process.execPath, [runner, "--root", path.resolve(root), "--service-id", settings.serviceId],
      { cwd: path.dirname(runner) });
  }
  const deadline = Date.now() + (deps.startTimeoutMs ?? 8000);
  do {
    if (await serviceRunning(root, settings)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw fail("diagnostics_start_failed");
}
export async function configureDesktopDiagnostics(root, input, deps = {}) {
  const { project, channelId, enabled, expectedRevision, requestId, replayCompatibility, outboundRedaction } = input;
  const selectedThreads = input.threadIds ?? (typeof replayCompatibility === "boolean" || typeof outboundRedaction === "boolean" ? [] : undefined);
  const threadIds = Array.isArray(selectedThreads) ? selectedThreads.map(id => typeof id === "string" ? id.toLowerCase() : id) : selectedThreads;
  if (!PROJECT.test(project ?? "") || typeof channelId !== "string" || channelId.length > 200 || !channelId
    || !Array.isArray(threadIds) || !threadIds.length && replayCompatibility === undefined && outboundRedaction === undefined || threadIds.length > 20 || threadIds.some(id => !UUID.test(id))
    || replayCompatibility !== undefined && typeof replayCompatibility !== "boolean"
    || outboundRedaction !== undefined && typeof outboundRedaction !== "boolean"
    || new Set(threadIds).size !== threadIds.length || typeof enabled !== "boolean" || !REQUEST.test(requestId ?? "")
    || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw fail("invalid_diagnostics_request");
  const serviceId = serviceIdFor(root, channelId), file = settingsPath(root, serviceId);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  let settings;
  try {
    settings = await readSettings(root, serviceId);
    const fingerprint = createHash("sha256").update(JSON.stringify({ channelId, threadIds: [...threadIds].sort(), enabled, expectedRevision,
      ...(replayCompatibility !== undefined ? { replayCompatibility } : {}),
      ...(outboundRedaction !== undefined ? { outboundRedaction } : {}) })).digest("hex");
    const previous = settings?.requests?.find(row => row.id === requestId);
    if (previous) { if (previous.fingerprint !== fingerprint) throw fail("request_conflict"); }
    else {
      if ((settings?.revision ?? 0) !== expectedRevision) throw fail("revision_conflict");
      const options = { channelId, databasePath: deps.databasePath, baseEnv: deps.baseEnv };
      const selected = !settings || (!isCodex(settings.channel) && outboundRedaction === true)
        ? (deps.channel ?? (await import("./cli-channels.mjs")).diagnosticChannel)(options) : null;
      const codex = isCodex(settings?.channel ?? selected.channel);
      if (!codex && (replayCompatibility === true || threadIds.length)) throw fail("invalid_diagnostics_request");
      if (settings && selected && (selected.channel.agentType !== settings.channel.agentType
        || selected.channel.protocol !== settings.channel.protocol || selected.baseUrl !== settings.upstream)) throw fail("diagnostics_channel_changed");
      if (enabled && threadIds.length) {
        const codexRows = deps.codexRows ?? (await import("./recovery-catalog.mjs")).codexRecoveryRows;
        for (const id of threadIds) {
          const rows = codexRows({ query: id, limit: 2, client: "codex-desktop", diagnosticSubagent: true }, deps);
          if (!rows.some(row => row.client === "codex-desktop" && row.sessionId === id && !row.archived)) throw fail("desktop_target_unavailable");
        }
      }
      if (!settings) {
        if (!enabled && !replayCompatibility && !outboundRedaction) return { serviceId, revision: 0, enabledThreads: [], state: "off", records: [] };
        // Neither a Responses relay nor a bare Messages/Gemini relay is an original upstream.
        const { relayAddress } = await import("./codex-routes.mjs");
        if (relayAddress(selected.baseUrl) || relayAddress(selected.baseUrl.replace(/\/$/, "") + "/v1")) throw fail("diagnostics_upstream_is_relay");
        settings = { schemaVersion: 1, serviceId, project, channel: selected.channel, upstream: selected.baseUrl,
          token: randomBytes(32).toString("hex"), revision: 0, enabledThreads: [], requests: [] };
      }
      if (selected?.channel.agentType === "antigravity") settings.privateHeaderNames = selected.privateHeaderNames ?? [];
      // Before disabling the relay, check saved references. An unreadable catalog is not proof of disconnection.
      const closingReplay = settings.replayCompatibility === true && replayCompatibility === false;
      const closingRedaction = settings.outboundRedaction === true && outboundRedaction === false && !(replayCompatibility ?? settings.replayCompatibility);
      if (!codex && closingRedaction) {
        const { diagnosticTokenReferencedInCcs } = await import("./cli-channels.mjs");
        const references = diagnosticTokenReferencedInCcs({ ...options, token: settings.token,
          appType: settings.channel.agentType === "antigravity" ? "agy" : "claude" });
        if (!references.verified) throw fail("diagnostics_route_unverified");
        if (references.referenced) throw fail("diagnostics_route_in_use");
      } else if (closingReplay || closingRedaction) {
        const { referencesIn, readCatalog, readActiveConfig } = await import("./codex-routes.mjs");
        const references = referencesIn(settings.token, await readCatalog({ databasePath: deps.databasePath, baseEnv: deps.baseEnv }),
          await readActiveConfig({ desktopHome: deps.desktopHome, baseEnv: deps.baseEnv }));
        if (!references.verified) throw fail("diagnostics_route_unverified");
        if (references.catalog || references.activeConfig) throw fail("diagnostics_route_in_use");
      }
      const ids = new Set(settings.enabledThreads);
      for (const id of threadIds) { if (enabled) ids.add(id); else ids.delete(id); }
      if (ids.size > 100) throw fail("diagnostics_window_limit");
      settings.enabledThreads = [...ids]; settings.revision++; settings.updatedAt = new Date().toISOString();
      if (replayCompatibility !== undefined) settings.replayCompatibility = replayCompatibility;
      if (outboundRedaction !== undefined) settings.outboundRedaction = outboundRedaction;
      settings.requests = [...(settings.requests ?? []), { id: requestId, fingerprint }].slice(-20);
      const encoded = JSON.stringify(settings) + "\n";
      if (Buffer.byteLength(encoded) > 65536) throw fail("diagnostics_settings_unavailable");
      await atomicWrite(file, encoded, { mode: 0o600 });
    }
  } finally { await release(); }
  let serviceError = null;
  if (settings.enabledThreads.length || settings.replayCompatibility || settings.outboundRedaction) try { await ensureService(root, settings, deps); }
  catch (error) { serviceError = error.code === "diagnostics_restart_required" ? error.code : "diagnostics_start_failed"; }
  return { ...await readDesktopDiagnostics(root, { serviceId }), serviceError };
}
export async function desktopDiagnosticAction(root, input, deps = {}) {
  if (!UUID.test(input.serviceId ?? "") || !["start", "connection", "copy", "stop"].includes(input.action)) throw fail("invalid_diagnostics_request");
  if (input.action === "stop") {
    const file = settingsPath(root, input.serviceId);
    await mkdir(path.dirname(file), { recursive: true });
    const release = await acquireDirectoryLock(file + ".lock");
    try {
      const settings = await readSettings(root, input.serviceId);
      if (!settings) throw fail("diagnostics_not_configured");
      if (input.disconnected !== true || settings.enabledThreads.length || settings.replayCompatibility || settings.outboundRedaction) throw fail("diagnostics_in_use");
      return await stopChannelDiagnostics(root, identity(settings.serviceId));
    } finally { await release(); }
  }
  const settings = await readSettings(root, input.serviceId);
  if (!settings) throw fail("diagnostics_not_configured");
  await ensureService(root, settings, deps);
  if (input.action === "start") return readDesktopDiagnostics(root, { serviceId: settings.serviceId });
  const connection = await diagnosticConnection(root, identity(settings.serviceId));
  const protocol = settings.channel.protocol ?? "responses";
  const baseUrl = `http://127.0.0.1:${connection.port}/${connection.token}${protocol === "responses" ? "/v1" : ""}`;
  if (input.action === "copy") {
    return (deps.prepareCopy ?? (await import("./cli-channels.mjs")).prepareDesktopDiagnosticChannel)({ channelId: settings.channel.id, serviceId: settings.serviceId,
      baseUrl, upstream: settings.upstream, databasePath: deps.databasePath, baseEnv: deps.baseEnv });
  }
  const config = protocol === "responses" ? `base_url = ${JSON.stringify(baseUrl)}\nsupports_websockets = false`
    : `${protocol === "messages" ? "ANTHROPIC_BASE_URL" : "GOOGLE_GEMINI_BASE_URL"} = ${JSON.stringify(baseUrl)}`;
  return { serviceId: settings.serviceId, baseUrl, config,
    sourceChannel: settings.channel.name, activeChannelChanged: false };
}

export async function channelOutboundRedaction(root, { channelId, agentType } = {}) {
  if (typeof channelId !== "string" || !channelId) return false;
  try {
    const settings = await readSettings(root, serviceIdFor(root, channelId));
    return settings?.outboundRedaction === true && (!agentType || (settings.channel.agentType ?? "codex") === agentType);
  } catch {
    return false;
  }
}

// A configured provider route is independent of a terminal or diagnostic capture.
// Only this private connection result contains the local access token.
export async function replayChannelConnection(root, { channelId }, deps = {}) {
  const settings = await readSettings(root, serviceIdFor(root, channelId));
  if (!settings?.replayCompatibility) return null;
  await ensureService(root, settings, deps);
  const connection = await diagnosticConnection(root, identity(settings.serviceId));
  return { baseUrl: `http://127.0.0.1:${connection.port}/${connection.token}/v1`, upstream: settings.upstream };
}

// Read only the selected client's saved route. A running relay for a different
// channel does not make this client eligible for replay recovery.
export async function readReplayCompatibilityRoute(root, homeDirectory, terminal = null) {
  if (typeof homeDirectory !== "string" || !path.isAbsolute(homeDirectory)) return null;
  try {
    const { parse } = await import("smol-toml");
    const config = parse(await readFile(path.join(homeDirectory, "config.toml"), "utf8"));
    const selected = config.profiles?.[config.profile]?.model_provider ?? config.model_provider;
    const provider = config.model_providers?.[selected];
    if (typeof provider?.base_url !== "string") return null;
    const baseUrl = provider.base_url.replace(/\/$/, "");
    if (terminal?.runnerCapabilities?.includes("live_channel")) {
      const windowIdentity = { project: terminal.project, terminalId: terminal.id, runId: terminal.runId };
      const connection = await diagnosticConnection(root, windowIdentity);
      if (connection && baseUrl === `http://127.0.0.1:${connection.port}/${connection.token}/v1`) {
        if (provider.supports_websockets !== false) return "unavailable";
        const live = await readChannelDiagnostics(root, windowIdentity, { includeRecords: false });
        if (!live.currentRun || live.state !== "running" || live.replayCompatibilityVersion !== 1) return "unavailable";
        // A switch enables compatibility for the next request; the live snapshot
        // may still describe the preceding request until that request starts.
        if (terminal.channelSwitch?.runId === terminal.runId) return "ready";
        const settings = await readSettings(root, serviceIdFor(root, terminal.selectedChannelId));
        return settings?.replayCompatibility === true ? "ready" : null;
      }
    }
    for (const service of await allSettings(root)) {
      if (!service.replayCompatibility) continue;
      const connection = await diagnosticConnection(root, identity(service.serviceId));
      if (!connection || baseUrl !== `http://127.0.0.1:${connection.port}/${connection.token}/v1`) continue;
      if (provider.supports_websockets !== false) return "unavailable";
      const live = await readChannelDiagnostics(root, identity(service.serviceId), { includeRecords: false });
      return live.state === "running" && live.replayCompatibility === true && live.replayCompatibilityVersion === 1
        ? "ready" : "unavailable";
    }
    return null;
  } catch (error) { return error.code === "ENOENT" ? null : "unavailable"; }
}
export async function runDesktopDiagnostics(root, serviceId, deps = {}) {
  const file = settingsPath(root, serviceId);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".owner", { waitMs: 1000 });
  let relay, subagentParents;
  const stop = () => { relay?.close().catch(() => {}); };
  try {
    const settings = await readSettings(root, serviceId);
    if (!settings) throw fail("diagnostics_not_configured");
    const previous = await diagnosticConnection(root, identity(serviceId));
    let selectionRevision = settings.revision;
    const childParents = new Map(), parentLookups = new Map();
    const protocol = settings.channel.protocol ?? "responses";
    relay = await startChannelDiagnostics({ root, ...identity(serviceId), runId: randomUUID(), channel: settings.channel, upstream: settings.upstream,
      protocol, privateHeaderNames: settings.privateHeaderNames ?? [],
      ...(protocol === "responses" ? { replayCompatibility: settings.replayCompatibility === true,
        readReplayEnabled: async () => (await readSettings(root, serviceId))?.replayCompatibility === true } : {}),
      outboundRedaction: settings.outboundRedaction === true,
      connection: { port: previous?.port ?? 0, token: settings.token },
      protectedSessionRevision: settings.revision,
      context: async headers => {
        const current = await readSettings(root, serviceId);
        if (protocol !== "responses") return { capture: false, outboundRedaction: current?.outboundRedaction === true };
        const rawSessionId = requestSession(headers, { desktop: true });
        const sessionId = UUID.test(rawSessionId ?? "") ? rawSessionId.toLowerCase() : null;
        const enabledThreads = (current?.enabledThreads ?? []).map(id => id.toLowerCase());
        if (current && current.revision !== selectionRevision) {
          selectionRevision = current.revision;
          childParents.clear(); parentLookups.clear();
        }
        let parentThreadId = sessionId ? childParents.get(sessionId) ?? null : null;
        if (parentThreadId && !enabledThreads.includes(parentThreadId)) {
          childParents.delete(sessionId); parentThreadId = null;
        }
        if (sessionId && enabledThreads.length && !enabledThreads.includes(sessionId)) {
          let lookup = parentLookups.get(sessionId);
          if (!lookup || lookup.expiresAt <= Date.now()) {
            if (!subagentParents) {
              if (deps.readSubagentParent) subagentParents = { read: deps.readSubagentParent, close() {} };
              else {
                const { createDesktopSubagentParentReader } = await import("./recovery-catalog.mjs");
                subagentParents = createDesktopSubagentParentReader(deps);
              }
            }
            lookup = { parentId: await subagentParents.read(sessionId), expiresAt: Date.now() + 1000 };
            if (parentLookups.size >= 256) parentLookups.delete(parentLookups.keys().next().value);
            parentLookups.set(sessionId, lookup);
          }
          if (lookup.parentId && enabledThreads.includes(lookup.parentId)) {
            parentThreadId = lookup.parentId;
            childParents.delete(sessionId); childParents.set(sessionId, parentThreadId);
            if (childParents.size > 200) childParents.delete(childParents.keys().next().value);
          }
        }
        for (const [childId, parentId] of childParents) if (!enabledThreads.includes(parentId)) childParents.delete(childId);
        const protectedSessionIds = [...enabledThreads, ...childParents.keys()];
        return { capture: Boolean(enabledThreads.length && (!sessionId || enabledThreads.includes(sessionId) || parentThreadId)),
          replayCompatibility: current?.replayCompatibility === true,
          outboundRedaction: current?.outboundRedaction === true,
          protectedSessionIds,
          protectedSessionRevision: current?.revision,
          sessionId, ...(parentThreadId ? { parentThreadId, windowAssociation: "subagent" }
            : { windowAssociation: sessionId ? "request_header" : "unconfirmed" }), taskAssociation: "none" };
      }, protectedSessionIds: settings.enabledThreads, canStop: async () => { const current = await readSettings(root, serviceId); return current?.enabledThreads.length === 0 && !current.replayCompatibility && !current.outboundRedaction; } });
    process.once("SIGTERM", stop); process.once("SIGINT", stop);
    await relay.closed;
  } finally {
    process.off("SIGTERM", stop); process.off("SIGINT", stop);
    await relay?.close(); subagentParents?.close(); await release();
  }
}
