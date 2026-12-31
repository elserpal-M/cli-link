import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, unlink } from "node:fs/promises";
import path from "node:path";
import { createDashboard } from "./dashboard.mjs";
import { acquireDirectoryLock } from "./lock.mjs";
import { createUpdateService } from "./updates.mjs";
import { fail, inside, readJson, validateRelease } from "./portable-package.mjs";
import { assertUpdateIdle, configuration, listenPanel, optionalJson, writeJson } from "./portable-state.mjs";
import { createPortableInstaller } from "./portable-update.mjs";
import { createGeminiExtension } from "./portable-gemini.mjs";
import { recordLifecycle } from "./portable-lifecycle.mjs";
import { installAntigravityAppService, refreshAntigravityAppIntegration } from "./antigravity-app.mjs";

export async function runPortableHost({ installRoot, port, strictPort = false, instanceId = randomUUID(), startupDeadline, overrides = {}, updateServiceFactory, dashboardFactory = createDashboard, refreshAppIntegration = refreshAntigravityAppIntegration, fetchImpl, exit = (code) => process.exit(code) }) {
  await mkdir(inside(installRoot, "state"), { recursive: true });
  const releaseHostLock = await acquireDirectoryLock(inside(installRoot, "state/host.lock"), { waitMs: 0 });
  let server, updateService, closing;
  const portable = { restarting: false };
  const instanceFile = inside(installRoot, "state/instance.json");
  async function closeServices({ transferring = false } = {}) {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => { if (!transferring) return portable.installer?.close(); }),
      (async () => {
        if (server) {
          await new Promise((resolve) => { server.close(resolve); server.closeIdleConnections(); });
          await server.closeBackground();
        } else await updateService?.close();
      })(),
    ]);
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Portable host shutdown failed");
  }
  async function shutdown({ transferring = false } = {}) {
    closing ??= (async () => {
      portable.restarting = true;
      recordLifecycle(installRoot, transferring ? "update_handoff" : "stop_requested", { instanceId });
      await closeServices({ transferring });
      const current = await optionalJson(instanceFile);
      if (current?.instanceId === instanceId) await unlink(instanceFile).catch((error) => { if (error.code !== "ENOENT") throw error; });
      await releaseHostLock();
      recordLifecycle(installRoot, "stopped", { instanceId });
    })();
    return closing;
  }
  try {
  // configuration can persist overrides. Finish release validation before making changes.
  const release = await validateRelease(installRoot, await readJson(path.join(installRoot, "active.json")));
  const config = await configuration(installRoot, overrides);
  updateService = updateServiceFactory ? updateServiceFactory(config) : createUpdateService({ repository: config.updateRepository });
  portable.health = { installationId: config.installationId, instanceId, releaseId: release.pointer.releaseId };
  portable.installer = createPortableInstaller({ installRoot, config, release, updateService, fetchImpl,
    restart: async (record) => {
      portable.restarting = true;
      let child;
      try {
        if (server.activeControls()) throw fail("controls_busy");
        await assertUpdateIdle(config.dataRoot);
        record.port = server.address().port;
        await writeJson(inside(installRoot, "state/update.json"), record);
        child = spawn(process.execPath, [path.join(release.directory, "app/scripts/apply-portable-update.mjs"), "--install-root", installRoot, "--operation-id", record.id], { cwd: installRoot, detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(fail("restart_failed")), 10000);
          const failed = () => { clearTimeout(timeout); reject(fail("restart_failed")); };
          child.once("error", failed);
          child.once("exit", failed);
          child.on("message", (message) => {
            if (message?.type === "prepared" && message.id === record.id) {
              clearTimeout(timeout); child.off("exit", failed); resolve();
            }
          });
        });
      } catch (error) {
        // The helper is owned by this attempt; the live host is left running.
        portable.restarting = false;
        if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
        throw error;
      }
      child.unref();
      await shutdown({ transferring: true });
      exit(0);
    },
  });
  portable.geminiExtension = createGeminiExtension(installRoot, release);
  portable.stop = () => setImmediate(() => shutdown().then(() => exit(0), () => exit(1)));
  portable.ensureAppService = () => installAntigravityAppService(config.dataRoot);
  server = dashboardFactory({ root: config.dataRoot, project: config.project, updateService, portable });
    await listenPanel(server, { port: port ?? config.port, strictPort,
      fallbackFile: inside(installRoot, "state/alternate-port.json") });
    if (startupDeadline && Date.now() > startupDeadline) throw fail("host_not_ready");
    const instance = { ...portable.health, pid: process.pid, port: server.address().port, version: release.manifest.version, startedAt: new Date().toISOString() };
    await writeJson(instanceFile, instance);
    recordLifecycle(installRoot, "ready", { instanceId });
    // Keep the existing App entry paths if this candidate cannot start.
    try { await refreshAppIntegration(config.dataRoot); }
    catch { recordLifecycle(installRoot, "app_integration_refresh_failed", { instanceId }); }
    return { server, instance, config, release, close: shutdown };
  } catch (error) {
    try { await closeServices(); }
    finally { await releaseHostLock(); }
    throw error;
  }
}
