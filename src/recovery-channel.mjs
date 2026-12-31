import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "smol-toml";
import { readActiveConfig, readCatalog, sameUrl, activeConfigPath } from "./codex-routes.mjs";
import { readSettings, serviceIdFor } from "./desktop-diagnostics.mjs";
import { ccsRecoveryRoute, ccsCliRecoveryRoute } from "./ccs-recovery-route.mjs";

const publicChannel = row => row ? { id: row.id, name: row.name, agentType: "codex" } : null;
async function resolveRoutingCopies(root, route, catalog, settings) {
  if (!route?.candidates) return route;
  const candidates = [];
  for (const candidate of route.candidates) {
    const row = catalog.rows.find(row => row.id === candidate.id);
    if (row?.kind !== "copy") { candidates.push(candidate); continue; }
    const service = row.marker ? await settings(serviceIdFor(root, row.marker)) : null;
    if (!service || row.id !== "cli-link-diagnostics-" + service.serviceId || service.channel.id !== row.marker)
      return { ...route, candidates: null };
    candidates.push(publicChannel(service.channel));
  }
  return { ...route, candidates };
}
function inlineCredential(text, providerKey) {
  const provider = parse(text).model_providers?.[providerKey];
  // A Desktop process's environment or command-backed credentials cannot be
  // inferred from the panel process. Preserve the last confirmed restriction.
  if (provider?.env_key || provider?.auth) return null;
  return provider?.experimental_bearer_token;
}
export function createRecoveryChannelReader(root, deps = {}, readRoundCatalog = readCatalog) {
  const catalogs = new Map(), services = new Map(), routes = new Map(), desktopHomes = new Map();
  const once = (cache, key, read) => {
    if (!cache.has(key)) cache.set(key, Promise.resolve().then(read));
    return cache.get(key);
  };
  // A listing may contain many windows on the same observed route. Share only
  // its read promises; a control or a later listing always reads afresh.
  const reads = {
    catalog: options => once(catalogs, options.includeRecoveryRouting === true, () => readRoundCatalog(options)),
    settings: serviceId => once(services, serviceId, () => readSettings(root, serviceId)),
    cliRoute: (channel, app) => once(routes, JSON.stringify([app, channel.id, channel.host, channel.protocol]),
      () => ccsCliRecoveryRoute(channel, app, deps)),
  };
  return (input = {}) => {
    const read = () => readRecoveryChannel(root, input, deps, reads);
    // Share the resolved public route only within this listing and exact profile.
    return !input.terminal && typeof input.desktopHome === "string" && path.isAbsolute(input.desktopHome)
      ? once(desktopHomes, input.desktopHome, read) : read();
  };
}

export async function recoveryChannel(root, input = {}, deps = {}) {
  return readRecoveryChannel(root, input, deps);
}

async function readRecoveryChannel(root, { terminal, desktopHome } = {}, deps = {}, reads = {
  catalog: readCatalog,
  settings: serviceId => readSettings(root, serviceId),
  cliRoute: (channel, app) => ccsCliRecoveryRoute(channel, app, deps),
}) {
  if (deps.recoveryChannel) return deps.recoveryChannel({ terminal, desktopHome });
  if (!terminal && desktopHome === null) return null;
  try {
    if (terminal) {
      const channel = terminal.channelSwitch?.runId === terminal.runId ? terminal.channelSwitch.channel : terminal.channel ?? terminal.recordedChannel;
      if (!channel || channel.id !== terminal.selectedChannelId) return null;
      if (!channel.id.startsWith("cli-link-diagnostics-")) {
        const route = await reads.cliRoute(channel, terminal.agentType);
        if (route !== undefined) {
          if (route?.candidates?.some(row => row.id.startsWith("cli-link-diagnostics-")))
            return resolveRoutingCopies(root, route, await reads.catalog(deps), reads.settings);
          return route;
        }
        return { id: channel.id, name: channel.name, agentType: terminal.agentType };
      }
      const service = await reads.settings(channel.id.slice("cli-link-diagnostics-".length));
      if (!service) return null;
      // The supported CCS listener is HTTP. A relay forwarding to HTTPS is
      // still the selected direct channel; resolving every CCS provider cannot
      // change that answer. Read the relay settings afresh on the next check.
      if (new URL(service.upstream).protocol === "https:") return publicChannel(service.channel);
      const catalog = await reads.catalog({ ...deps, includeRecoveryRouting: true });
      const route = ccsRecoveryRoute(service.upstream, catalog.routing);
      return route ? resolveRoutingCopies(root, route, catalog, reads.settings) : publicChannel(service.channel);
    }
    const options = { ...deps, includeRecoveryRouting: true, ...(desktopHome ? { desktopHome } : {}) };
    const [active, catalog] = await Promise.all([readActiveConfig(options), reads.catalog(options)]);
    if (active.status !== "available" || catalog.status !== "available" || !active.base) return null;
    const routing = ccsRecoveryRoute(active.base, catalog.routing);
    if (routing) return resolveRoutingCopies(root, routing, catalog, reads.settings);
    // CCS selection alone is not the sending route. Confirm the selected provider,
    // exact address and account credential from the active Desktop home as well.
    const candidates = catalog.rows.filter(r => r.config === "recognized" && r.providerKey === active.providerKey && sameUrl(r.base, active.base));
    let credential = inlineCredential(active.text, active.providerKey);
    if (credential === undefined) {
      try { credential = JSON.parse(await readFile(path.join(desktopHome ?? path.dirname(activeConfigPath(options)), "auth.json"), "utf8")).OPENAI_API_KEY; }
      catch { return null; }
    }
    if (typeof credential !== "string" || !credential.length) return null;
    const matches = candidates.filter(row => {
      try {
        const settings = JSON.parse(row.raw), inline = inlineCredential(settings.config, row.providerKey);
        return (inline === undefined ? settings.auth?.OPENAI_API_KEY : inline) === credential;
      }
      catch { return false; }
    });
    const selected = matches.filter(r => r.isCurrent);
    const row = selected.length === 1 ? selected[0] : matches.length === 1 ? matches[0] : null;
    if (!row) return null;
    if (row.kind !== "copy") return publicChannel(row);
    if (!row.marker) return null;
    const service = await reads.settings(serviceIdFor(root, row.marker));
    if (!service || row.id !== "cli-link-diagnostics-" + service.serviceId || service.channel.id !== row.marker) return null;
    const route = ccsRecoveryRoute(service.upstream, catalog.routing);
    return route ? resolveRoutingCopies(root, route, catalog, reads.settings) : publicChannel(service.channel);
  } catch { return null; }
}
