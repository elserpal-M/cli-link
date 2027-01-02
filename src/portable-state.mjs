import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fail, inside, PRODUCT, readJson } from "./portable-package.mjs";

export const writeJson = (file, value) => {
  const content = JSON.stringify(value, null, 2) + "\n";
  return import("./atomic-file.mjs").then(({ atomicWrite }) => atomicWrite(file, content));
};
export async function optionalJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw fail("invalid_installation_state"); }
}

// Use an alternate port consistently across restarts. The hint is only a
// number to bind locally, never an address to connect to or a saved approval.
export async function listenPanel(server, { port, strictPort = false, fallbackFile }) {
  const listen = selected => once(server.listen(selected, "127.0.0.1"), "listening");
  if (port !== undefined) {
    try { await listen(port); return; }
    catch (error) {
      if (strictPort || port === 0 || error.code !== "EADDRINUSE") throw error;
    }
  }
  const prior = await readJson(fallbackFile, 32).catch(() => null);
  if (Number.isInteger(prior) && prior >= 1024 && prior <= 65535 && prior !== port) {
    try { await listen(prior); return; }
    catch (error) {
      if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
    }
  }
  await listen(0);
  // Failure to save a preference must not take down a working panel.
  await writeJson(fallbackFile, server.address().port).catch(() => {});
}

function validateMarker(marker) {
  if (marker?.product !== PRODUCT || marker.bootstrapVersion !== 1) throw fail("incompatible_package");
}

function validateConfiguration(installRoot, config) {
  if (!config || config.schemaVersion !== 1 || typeof config.installationId !== "string" || !/^[a-f0-9-]{36}$/.test(config.installationId) || typeof config.project !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(config.project) || typeof config.dataRoot !== "string" || !config.dataRoot || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw fail("invalid_installation_config");
  const dataRoot = path.resolve(installRoot, config.dataRoot), dataWithinInstall = path.relative(installRoot, dataRoot), installWithinData = path.relative(dataRoot, installRoot);
  const ownData = dataWithinInstall === "data" || dataWithinInstall.startsWith(`data${path.sep}`);
  const outside = (relative) => relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  if (!ownData && (!outside(dataWithinInstall) || !outside(installWithinData))) throw fail("program_data_overlap");
  return { ...config, dataRoot };
}

// An inspection must be possible without starting the panel or initializing
// an unconfigured installation. Do not follow a linked installation or file.
export async function readExistingConfiguration(installRoot) {
  const requireEntry = async (file, kind, missing) => {
    const info = await lstat(file).catch(error => {
      throw fail(error.code === "ENOENT" ? missing : "installation_unreadable");
    });
    if (!info[kind]()) throw fail("unsafe_installation_path");
  };
  const root = path.resolve(installRoot), anchor = path.parse(root).root;
  let current = anchor;
  for (const component of path.relative(anchor, root).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    await requireEntry(current, "isDirectory", "installation_not_found");
  }
  const marker = path.join(root, "install.json"), file = path.join(root, "config.json");
  await requireEntry(marker, "isFile", "installation_not_found");
  validateMarker(await readJson(marker));
  await requireEntry(file, "isFile", "installation_config_missing");
  return validateConfiguration(root, await readJson(file).catch(() => { throw fail("invalid_installation_config"); }));
}

export async function configuration(installRoot, overrides = {}) {
  validateMarker(await readJson(path.join(installRoot, "install.json")));
  await mkdir(inside(installRoot, "state"), { recursive: true });
  const file = path.join(installRoot, "config.json");
  const existing = await optionalJson(file);
  const config = { schemaVersion: 1, installationId: randomUUID(), project: "default", dataRoot: "data", port: 4318, ...existing, ...overrides };
  const validated = validateConfiguration(installRoot, config);
  if (!existing || Object.keys(overrides).length) await writeJson(file, config);
  await mkdir(validated.dataRoot, { recursive: true });
  return validated;
}

export async function updateBlocker(dataRoot, deps = {}) {
  const { readWorkflowSnapshot } = await import("./workflow.mjs");
  const { observeTaskExecutions } = await import("./handoff.mjs");
  for (const entry of await readdir(dataRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)) continue;
    const { tasks } = await readWorkflowSnapshot(dataRoot, entry.name, { metadataOnly: true });
    const claimed = tasks.filter(task => task.status === "in_progress");
    if (!claimed.length) continue;
    const observed = await observeTaskExecutions(dataRoot, claimed, deps);
    const index = observed.findIndex(row => row.state !== "interrupted");
    if (index !== -1) return { project: entry.name, taskId: claimed[index].id, state: observed[index].state };
  }
  return null;
}

export async function activeWork(dataRoot, deps) {
  return Boolean(await updateBlocker(dataRoot, deps));
}

export async function assertUpdateIdle(dataRoot) {
  const blocker = await updateBlocker(dataRoot);
  if (blocker) throw Object.assign(fail("work_in_progress"), { blocker });
}

export async function healthy(instance, installationId, { fetchImpl = fetch } = {}) {
  if (!instance || !Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535 || typeof instance.instanceId !== "string") return false;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetchImpl(`http://127.0.0.1:${instance.port}/api/portable/health`, { signal: controller.signal });
    if (!response.ok) return false;
    const state = await response.json();
    return state.installationId === installationId && state.instanceId === instance.instanceId && state.releaseId === instance.releaseId;
  } catch { return false; }
  finally { clearTimeout(timeout); }
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
