import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock, isProcessAlive, isRecordedProcessAlive } from "./lock.mjs";
import { downloadVerified, extractZip, fail, hash, inside, readJson, removeOwned, stageRelease, validateRelease } from "./portable-package.mjs";
import { assertUpdateIdle, configuration, delay, healthy, optionalJson, writeJson } from "./portable-state.mjs";
import { recordLifecycle } from "./portable-lifecycle.mjs";

const ACTIVE = new Set(["downloading", "validating", "restarting"]);
const PUBLIC_ERRORS = new Set(["work_in_progress", "controls_busy", "update_not_available", "release_changed", "package_missing", "download_failed", "package_checksum_failed", "package_too_large", "invalid_archive", "invalid_package", "invalid_package_path", "invalid_package_link", "invalid_package_size", "invalid_download_source", "incompatible_package", "update_interrupted", "restart_failed", "rollback_failed", "LOCK_BUSY"]);
const publicError = (error) => PUBLIC_ERRORS.has(error?.code) ? error.code : "update_failed";

function taskReference(value) {
  const { project, taskId, state } = value ?? {};
  if (typeof project !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(project)
    || typeof taskId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(taskId)
    || !["running", "unknown"].includes(state)) return null;
  return { project, taskId, state };
}

const blockerScope = (id, config) => hash(JSON.stringify([id, config.installationId, config.dataRoot]));

function failureDetails(error, id, config) {
  const errorCode = publicError(error);
  const blocker = errorCode === "work_in_progress" && taskReference(error.blocker);
  return blocker ? { errorCode, blocker, blockerScope: blockerScope(id, config) } : { errorCode };
}

export function createPortableInstaller({ installRoot, config, release, updateService, isBusy, restart, fetchImpl = fetch, readProcessStartTimes }) {
  const stateFile = inside(installRoot, "state/update.json");
  let interruptedReceipt;
  async function ownerRunning(record, display = false) {
    const recordedAt = (await stat(stateFile)).mtime.toISOString();
    const identity = JSON.stringify([record.id, record.ownerPid, record.phase, recordedAt]);
    if (display && interruptedReceipt === identity) return false;
    if (await isRecordedProcessAlive(record.ownerPid, recordedAt, { readProcessStartTimes })) return true;
    const latest = await optionalJson(stateFile);
    if (latest?.id !== record.id || latest?.ownerPid !== record.ownerPid || latest?.phase !== record.phase) return true;
    if (display) interruptedReceipt = identity;
    return false;
  }
  let checkingVersion = null, blockedCheck = null, ownedProgress = null;
  let running = null, controller = null, closed = false, unsavedFailure = null;
  const ensureOpen = () => { if (closed) throw fail("update_interrupted"); };
  const checkWork = async () => {
    ensureOpen();
    if (!isBusy) await assertUpdateIdle(config.dataRoot);
    else if (await isBusy()) throw fail("work_in_progress");
    ensureOpen();
  };
  const save = (value) => writeJson(stateFile, { ...value, updatedAt: new Date().toISOString() });
  async function status() {
    // The stored receipt belongs to the previous update until this one is saved.
    if (checkingVersion) return { supported: true, phase: "preparing", targetVersion: checkingVersion, canInstall: false };
    // A Windows reader can block replacement of update.json. While we hold
    // the update lock, answer polls from the last phase we actually saved.
    if (ownedProgress) return { ...ownedProgress };
    const stored = await optionalJson(stateFile);
    // A failed final write must not leave this process reporting its old download
    // as active. Only overlay the exact operation we still own; a helper or newer
    // operation remains authoritative. Keep installation blocked until restart.
    const failed = unsavedFailure && stored?.id === unsavedFailure.id && stored.ownerPid === unsavedFailure.ownerPid
      && ACTIVE.has(stored.phase) ? unsavedFailure : null;
    const observed = failed ?? stored;
    const interrupted = observed && ACTIVE.has(observed.phase) && !await ownerRunning(observed, true);
    const phase = interrupted ? "interrupted" : observed?.phase ?? "idle";
    // A refused retry can follow an interrupted receipt still marked as restarting on disk.
    if (blockedCheck && !failed && !ACTIVE.has(phase) && blockedCheck.previousId === stored?.id
      && blockedCheck.previousPhase === stored?.phase && blockedCheck.previousOwner === stored?.ownerPid
      && blockedCheck.version === updateService.getStatus().release?.version) {
      return { supported: true, phase: "failed", targetVersion: blockedCheck.version, errorCode: "work_in_progress",
        blocker: blockedCheck.blocker, canInstall: !running && !closed };
    }
    const blocker = (phase === "failed" || phase === "rolled_back") && observed.errorCode === "work_in_progress"
      && observed.blockerScope === blockerScope(observed.id, config) && taskReference(observed.blocker);
    return { supported: true, phase, targetVersion: observed?.targetVersion ?? null, previousVersion: observed?.previousVersion ?? null,
      errorCode: interrupted ? "update_interrupted" : observed?.errorCode ?? null,
      ...(blocker ? { blocker } : {}),
      ...(failed ? { stateErrorCode: "update_state_write_failed" } : {}),
      canInstall: !failed && !running && !closed && !ACTIVE.has(phase) };
  }
  return {
    getStatus: status,
    async install(version) {
      if (closed || running) throw fail("LOCK_BUSY");
      const latest = updateService.getStatus();
      if (latest.status !== "update_available" || !latest.release) throw fail("update_not_available");
      if (typeof version !== "string" || version !== latest.release.version) throw fail("release_changed");
      if (!latest.release.package) throw fail("package_missing");
      const asset = { ...latest.release.package };
      // Occupy this instance before awaiting the shared installation lock.
      let releaseLock, previousState, ownedWork;
      const operation = Promise.withResolvers();
      running = operation.promise;
      const finish = async () => {
        ownedProgress = null;
        try { await releaseLock?.(); }
        finally {
          controller = null;
          running = null;
          operation.resolve();
        }
      };
      blockedCheck = null;
      checkingVersion = version;
      try {
        releaseLock = await acquireDirectoryLock(inside(installRoot, "state/update.lock"), { waitMs: 0 });
        previousState = await optionalJson(stateFile);
        if (previousState && ACTIVE.has(previousState.phase) && await ownerRunning(previousState)) throw fail("LOCK_BUSY");
        await checkWork();
        const previous = await readJson(path.join(installRoot, "active.json"));
        if (previous.manifestSha256 !== release.pointer.manifestSha256) throw fail("release_changed");
        const id = randomUUID(), work = inside(installRoot, `.updates/${id}`);
        await mkdir(path.dirname(work), { recursive: true });
        await mkdir(work);
        ownedWork = work;
        ensureOpen();
        const record = { id, ownerPid: process.pid, phase: "downloading", previous, previousVersion: release.manifest.version, targetVersion: version, errorCode: null };
        const saveProgress = async () => {
          await save(record);
          ownedProgress = { supported: true, phase: record.phase, targetVersion: version,
            previousVersion: record.previousVersion, errorCode: null, canInstall: false };
        };
        await saveProgress();
        checkingVersion = null;
        unsavedFailure = null;
        controller = new AbortController();
        const download = (async () => {
          try {
            ensureOpen();
            const archive = path.join(work, "package.zip"), extracted = path.join(work, "extracted");
            await downloadVerified(asset, archive, { fetchImpl, signal: controller.signal });
            record.phase = "validating";
            await saveProgress();
            await extractZip(archive, extracted);
            const next = await stageRelease(installRoot, extracted, version, checkWork);
            ensureOpen();
            record.next = next.pointer;
            record.phase = "restarting";
            await saveProgress();
            await removeOwned(installRoot, work);
            ownedProgress = null;
            await releaseLock(); releaseLock = null;
            ensureOpen();
            await restart(record);
          } catch (error) {
            record.phase = "failed";
            Object.assign(record, failureDetails(controller?.signal.aborted ? fail("update_interrupted") : error, id, config));
            try { await save(record); }
            catch (writeError) {
              unsavedFailure = { ...record };
              recordLifecycle(installRoot, "update_state_write_failed", { writeCode: writeError?.code });
            }
            ownedProgress = null;
            await removeOwned(installRoot, work).catch(() => {});
          } finally { await finish(); }
        })();
        // Avoid carrying the download or its raw errors into an HTTP response.
        download.catch(() => {});
        return { supported: true, phase: "downloading", targetVersion: version, canInstall: false };
      } catch (error) {
        if (error.code === "work_in_progress") blockedCheck = { version, previousId: previousState?.id,
          previousPhase: previousState?.phase, previousOwner: previousState?.ownerPid, blocker: taskReference(error.blocker) ?? undefined };
        checkingVersion = null;
        if (ownedWork) await removeOwned(installRoot, ownedWork).catch(() => {});
        await finish();
        throw error;
      }
    },
    async close() { closed = true; controller?.abort(); await running; },
  };
}

function launchHost(installRoot, selected, config, port) {
  const instanceId = randomUUID();
  const child = spawn(path.join(selected.directory, "runtime/node.exe"), [path.join(selected.directory, "app/scripts/start-portable.mjs"), "--install-root", installRoot, "--foreground", "--no-open", "--strict-port", "--port", String(port), "--instance-id", instanceId], { cwd: installRoot, windowsHide: true, detached: true, stdio: "ignore" });
  let launchError = false;
  child.on("error", () => { launchError = true; });
  return { child, instance: { pid: child.pid, port, instanceId, releaseId: selected.pointer.releaseId }, config, errored: () => launchError };
}

async function waitHealthy(started, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (started.errored() || started.child.exitCode !== null || started.child.signalCode !== null) return false;
    if (await healthy(started.instance, started.config.installationId)) return true;
    await delay(150);
  }
  return false;
}

async function stopOwned(started) {
  if (started.child.pid && started.child.exitCode === null && started.child.signalCode === null && !started.errored()) {
    started.child.kill();
    const deadline = Date.now() + 5000;
    while (started.child.exitCode === null && started.child.signalCode === null && Date.now() < deadline) await delay(100);
    if (started.child.exitCode === null && started.child.signalCode === null) throw fail("rollback_failed");
  }
}

// Runs in its own process after the old host has agreed to close. It never kills
// the old host or any worker; only a new child that this operation started.
export async function applyPreparedUpdate({ installRoot, operationId, startupTimeoutMs = 60000 }, { launch = launchHost, waitForHealth = waitHealthy, stop = stopOwned } = {}) {
  if (!/^[a-f0-9-]{36}$/.test(operationId)) throw fail("invalid_installation_state");
  const stateFile = inside(installRoot, "state/update.json");
  const record = await readJson(stateFile);
  if (record.id !== operationId || record.phase !== "restarting" || !record.next || !record.previous || !Number.isInteger(record.ownerPid) || record.ownerPid < 1 || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535) throw fail("invalid_installation_state");
  const oldPid = record.ownerPid;
  const recordedAt = (await stat(stateFile)).mtime.toISOString();
  record.ownerPid = process.pid;
  await writeJson(stateFile, record);
  process.send?.({ type: "prepared", id: operationId });
  const deadline = Date.now() + 15000;
  while (isProcessAlive(oldPid) && Date.now() < deadline) await delay(100);
  const hostRunning = await isRecordedProcessAlive(oldPid, recordedAt, { staleMs: 0 });
  const ownsUpdate = async () => {
    const latest = await readJson(stateFile);
    return latest.id === operationId && latest.phase === "restarting" && latest.ownerPid === process.pid;
  };
  if (hostRunning) {
    if (!await ownsUpdate()) return false;
    await writeJson(stateFile, { ...record, phase: "failed", errorCode: "restart_failed", updatedAt: new Date().toISOString() });
    return false;
  }
  const releaseLock = await acquireDirectoryLock(inside(installRoot, "state/update.lock"), { waitMs: 0 });
  let started, switched = false, config, previous;
  try {
    if (!await ownsUpdate()) return false;
    const current = await readJson(path.join(installRoot, "active.json"));
    if (current.manifestSha256 !== record.previous.manifestSha256) throw fail("release_changed");
    config = await configuration(installRoot);
    previous = await validateRelease(installRoot, record.previous, record.previousVersion);
    const next = await validateRelease(installRoot, record.next, record.targetVersion);
    await assertUpdateIdle(config.dataRoot);
    await writeJson(path.join(installRoot, "active.json"), next.pointer);
    switched = true;
    started = launch(installRoot, next, config, record.port);
    if (!await waitForHealth(started, startupTimeoutMs)) throw fail("restart_failed");
    await writeJson(stateFile, { ...record, phase: "complete", errorCode: null, updatedAt: new Date().toISOString() });
    started.child.unref();
    return true;
  } catch (error) {
    let restored = false;
    try {
      // Do not change the active pointer or start another host until the new
      // child is confirmed stopped. A failed stop is terminal for this attempt.
      if (started) await stop(started);
      if (switched) await writeJson(path.join(installRoot, "active.json"), previous.pointer);
      if (config && previous) {
        const current = await readJson(path.join(installRoot, "active.json"));
        if (current.manifestSha256 === previous.pointer.manifestSha256) {
          const rollback = launch(installRoot, previous, config, record.port);
          restored = await waitForHealth(rollback, startupTimeoutMs);
          if (restored) rollback.child.unref();
          else { await stop(rollback); error = fail("rollback_failed"); }
        }
      }
    } catch { error = fail("rollback_failed"); }
    await writeJson(stateFile, { ...record, phase: restored ? "rolled_back" : "failed", ...failureDetails(error, operationId, config), updatedAt: new Date().toISOString() });
    return false;
  } finally { await releaseLock(); }
}
