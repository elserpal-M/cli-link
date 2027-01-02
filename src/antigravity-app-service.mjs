import { watch } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomic-file.mjs";
import { automaticDeliveryAfter, readWorkflowProjection } from "./workflow.mjs";
import { inboxClaimPids, claimPidState } from "./channel-inbox.mjs";
import { antigravityAppClient, antigravityAppEvents, listAntigravityAppConnections, listAntigravityAppRecentChats, readAntigravityAppSettings, RECENT_APP_CHAT_LIMIT, saveAntigravityAppCatalog, tickAntigravityApp, tickAntigravityAppRecentChat } from "./antigravity-app.mjs";
import { listPendingAntigravityAppCreations, processAntigravityAppCreation } from "./antigravity-app-create.mjs";

// One App-managed Sidecar per bridge root, regardless of connected chat count.
// Watch the existing project files; keep event IDs, not workflow history, in RAM.
export function createAntigravityAppService(root, deps = {}) {
  const now = deps.now ?? Date.now, client = deps.client ?? antigravityAppClient(deps.env ?? process.env);
  const cache = new Map(), observed = new Map(), watchers = new Map(), bindingVersions = new Map(), chatVersions = new Map();
  let timer, dueAt = Infinity, inFlight, bindingWatcher, stopped = false, creationsDirty = true, settingsVersion = null, catalogRefreshedAt = 0;
  const directory = path.join(root, ".runtime", "antigravity-app");
  const optional = file => readFile(file, "utf8").then(JSON.parse).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  async function runPass() {
    if (!bindingWatcher && deps.watch !== false) {
      await mkdir(directory, { recursive: true });
      bindingWatcher = watch(directory, { recursive: true }, (event, name) => {
        const text = String(name ?? "");
        const base = path.basename(text).toLowerCase();
        if (base === "service.json" || base === "catalog.json") return;
        if (/^creations[\\/][^\\/]+[\\/][^\\/]+\.json$/.test(text)) {
          creationsDirty = true; schedule(150); return;
        }
        if (base === "settings.json") {
          observed.clear(); catalogRefreshedAt = 0; schedule(150); return;
        }
        if (/^chats[\\/][a-f0-9-]{36}\.json$/i.test(text)) {
          const file = path.join(directory, text);
          void optional(file).then(value => {
            if (!value) return;
            const version = `${value.revision}:${value.compaction?.pendingRequestId ?? ""}`;
            if (chatVersions.get(file) !== version) { chatVersions.set(file, version); schedule(150); }
          }).catch(() => {});
          return;
        }
        if (!/^agy-app-[a-f0-9-]{36}\.json$/i.test(base)) return;
        const file = path.join(directory, text);
        void optional(file).then(value => {
          if (!value) return;
          const version = `${value.revision}:${value.nativeActivity?.at ?? ""}:${value.compaction?.pendingRequestId ?? ""}`;
          if (bindingVersions.get(file) !== version) { bindingVersions.set(file, version); schedule(150); }
        }).catch(() => {});
      });
      bindingWatcher.on("error", () => { bindingWatcher?.close(); bindingWatcher = null; creationsDirty = true; });
    }
    if (creationsDirty || deps.watch === false) {
      creationsDirty = false;
      for (const request of await listPendingAntigravityAppCreations(root)) {
        try { await processAntigravityAppCreation(root, request, { ...deps, client }); }
        catch { creationsDirty = true; }
      }
    }
    const appSettings = await readAntigravityAppSettings(root);
    const currentSettingsVersion = `${appSettings.revision}:${appSettings.autoCompactTokens ?? ""}:${appSettings.autoCompactAllRecent === true}`;
    if (settingsVersion !== null && settingsVersion !== currentSettingsVersion) observed.clear();
    settingsVersion = currentSettingsVersion;
    if (typeof client.listConversations === "function" && (catalogRefreshedAt === 0 || now() - catalogRefreshedAt >= 15000)) {
      try {
        const listed = await client.listConversations({ pageSize: RECENT_APP_CHAT_LIMIT });
        await saveAntigravityAppCatalog(root, listed, { now });
        catalogRefreshedAt = now();
      } catch { /* Keep the last good catalog if ListConversations is temporarily unavailable. */ }
    }
    const bindings = (await listAntigravityAppConnections(root)).filter(row => row.enabled);
    const groups = new Map();
    for (const row of bindings) {
      if (!groups.has(row.project)) groups.set(row.project, []);
      groups.get(row.project).push(row);
    }
    for (const [project, watcher] of watchers) if (!groups.has(project)) { watcher.close(); watchers.delete(project); cache.delete(project); }
    let waitMs = 15000;
    const results = [];
    for (const [project, rows] of groups) {
      const folder = path.join(root, project), file = path.join(folder, "workflow-state.json");
      const receivers = rows.filter(row => row.autoWake);
      if (!receivers.length) { watchers.get(project)?.close(); watchers.delete(project); cache.delete(project); }
      if (receivers.length && !watchers.has(project) && deps.watch !== false) {
        try {
          const watcher = watch(folder, (event, name) => { if (String(name) === "workflow-state.json") schedule(150); });
          watcher.on("error", () => { watcher.close(); watchers.delete(project); }); watchers.set(project, watcher);
        } catch { /* The normal tick retries missing or temporarily unavailable directories. */ }
      }
      let entry = cache.get(project);
      if (receivers.length) {
        const info = await stat(file, { bigint: true }).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
        const version = info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null;
        const recipients = receivers.map(row => row.agentId).sort().join(",");
        if (!version || !entry || entry.version !== version || entry.recipients !== recipients) {
          const after = automaticDeliveryAfter(now());
          const select = snapshot => new Map(receivers.map(row => [row.agentId, {
            keys: antigravityAppEvents(snapshot, { ...row, deliveries: {} }, after).map(event => event.key),
            pids: inboxClaimPids(snapshot.tasks, row.agentId, after),
          }]));
          const events = deps.readSnapshot ? select(await deps.readSnapshot(root, project))
            : await readWorkflowProjection(root, project, select, { metadataOnly: true });
          entry = { version, recipients, events };
          cache.set(project, entry);
        }
      }
      for (const row of rows) {
        const bindingFile = path.join(directory, project, row.agentId + ".json");
        const binding = await optional(bindingFile);
        if (!binding?.enabled) continue;
        bindingVersions.set(bindingFile, `${binding.revision}:${binding.nativeActivity?.at ?? ""}:${binding.compaction?.pendingRequestId ?? ""}`);
        const events = entry?.events.get(row.agentId);
        const pending = binding.autoWake && (!events || events.keys.some(key => !binding.deliveries?.[key]));
        const retry = binding.recover && binding.recovery?.state === "waiting";
        const compactRequested = Boolean(binding.compaction?.pendingRequestId && binding.compaction.pendingRequestId !== binding.compaction.handledRequestId);
        const compacting = ["sending", "sent"].includes(binding.compaction?.state);
        if (compacting) waitMs = Math.min(waitMs, 2000);
        const key = project + ":" + row.agentId;
        const previous = observed.get(key), activity = binding.nativeActivity?.at;
        const watching = binding.autoWake && events?.pids.length > 0;
        const claim = watching ? entry.version + await claimPidState(events.pids, deps) : null;
        if (!pending && !retry && !compactRequested && !compacting && previous && previous.activity === activity
          && previous.claim === claim && now() - previous.at < 60000) continue;
        try {
          const result = await tickAntigravityApp(root, row, { ...deps, client, checkInbox: pending || watching });
          if (result.state === "compacted") waitMs = Math.min(waitMs, 2000);
          if (pending && result.state === "empty") cache.delete(project);
          observed.set(key, { at: now(), activity, claim }); results.push({ project, agentId: row.agentId, state: result.state });
          if (result.waitMs > 0) waitMs = Math.min(waitMs, Math.max(250, result.waitMs));
        } catch (error) {
          results.push({ project, agentId: row.agentId, state: error.code === "LOCK_BUSY" ? "busy" : "unavailable" });
        }
      }
    }
    const connectedIds = bindings.map(row => row.conversationId.toLowerCase());
    const recentChats = await listAntigravityAppRecentChats(root, { includeUsage: false, connectedIds, now }, deps);
    const liveChatFiles = new Set();
    for (const chat of recentChats) {
      const chatFile = path.join(directory, "chats", chat.conversationId + ".json");
      liveChatFiles.add(chatFile);
      const savedChat = await optional(chatFile);
      if (savedChat) chatVersions.set(chatFile, `${savedChat.revision}:${savedChat.compaction?.pendingRequestId ?? ""}`);
      const pending = chat.compaction?.pending === true;
      const reconcile = ["sending", "sent", "uncertain", "skipped"].includes(chat.compaction?.state);
      if (!pending && !reconcile && chat.effectiveAutoCompactTokens === null) continue;
      try {
        const result = await tickAntigravityAppRecentChat(root, chat, { ...deps, client, appSettings });
        if (result.state === "compacted" || ["sending", "sent"].includes(chat.compaction?.state)) waitMs = Math.min(waitMs, 2000);
        if (result.state !== "watching" || pending) {
          results.push({ scope: "recent", conversationId: chat.conversationId, state: result.state });
        }
      } catch (error) {
        results.push({ scope: "recent", conversationId: chat.conversationId, state: error.code === "LOCK_BUSY" ? "busy" : "unavailable" });
      }
    }
    const live = new Set(bindings.map(row => row.project + ":" + row.agentId));
    for (const key of observed.keys()) if (!live.has(key)) observed.delete(key);
    for (const file of bindingVersions.keys()) if (!bindings.some(row => file === path.join(directory, row.project, row.agentId + ".json"))) bindingVersions.delete(file);
    for (const file of chatVersions.keys()) if (!liveChatFiles.has(file)) chatVersions.delete(file);
    await mkdir(directory, { recursive: true });
    await atomicWrite(path.join(directory, "service.json"), JSON.stringify({ schemaVersion: 1, pid: process.pid,
      checkedAt: new Date(now()).toISOString(), connections: bindings.length, recentChats: recentChats.length }) + "\n");
    return { waitMs, results };
  }
  function tick() {
    if (stopped) return Promise.resolve({ waitMs: 15000, results: [] });
    if (!inFlight) inFlight = runPass().finally(() => { inFlight = null; });
    return inFlight;
  }
  function schedule(delay = 15000) {
    if (stopped) return;
    const next = now() + delay;
    if (timer && dueAt <= next) return;
    clearTimeout(timer);
    dueAt = next;
    timer = setTimeout(() => {
      timer = null; dueAt = Infinity;
      void tick().then(result => schedule(result.waitMs), () => schedule(15000));
    }, delay);
  }
  return { tick, start() { schedule(0); }, async close() {
    stopped = true; clearTimeout(timer);
    bindingWatcher?.close(); bindingWatcher = null;
    for (const watcher of watchers.values()) watcher.close(); watchers.clear();
    await inFlight?.catch(() => {}); cache.clear(); observed.clear(); bindingVersions.clear(); chatVersions.clear();
  } };
}
