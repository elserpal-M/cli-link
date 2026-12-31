import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import path from "node:path";
import { currentHookBudget, requireHookTime } from "./hook-budget.mjs";

// Most acquisitions never examine a stale PID. Avoid loading process and
// shell discovery on every hook just to take an uncontended activity lock.
const readWindowsProcessStartTimes = async (...args) =>
  (await import("./process-observation.mjs")).readWindowsProcessStartTimes(...args);
const DEFAULT_WAIT_MS = 15000;
const POLL_MS = 100;
const HOOK_LOCK_WAIT_MS = 200;
const HOOK_SNAPSHOT_WAIT_MS = 750;
// Only releases that this process already attempted can be retried here. A
// live owner's age alone never authorizes another caller to remove its lock.
const failedReleases = new Map();

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function ownerAlive(owner, staleMs, readProcessStartTimes, deadline, confirmedAlive) {
  if (!processAlive(owner.pid)) return false;
  const recordedAt = Date.parse(owner.createdAt);
  // Short-lived locks must keep their cheap polling path. Only old live PIDs need
  // the Windows query; dead owners can still be reclaimed immediately.
  if (!Number.isFinite(recordedAt) || Date.now() - recordedAt <= staleMs) return true;
  if (!readProcessStartTimes) return true;
  const confirmed = confirmedAlive?.owner;
  if (confirmed && confirmed.pid === owner.pid && confirmed.token === owner.token
    && confirmed.createdAt === owner.createdAt) return true;
  let starts;
  if (owner.pid === process.pid) {
    starts = [{ pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() }];
  } else {
    const timeoutMs = deadline === undefined ? undefined : deadline - Date.now();
    if (timeoutMs <= 0) return true;
    try { starts = await readProcessStartTimes([owner.pid], { timeoutMs }); }
    catch { return true; }
  }
  const { processStartedAfter } = await import("./process-observation.mjs");
  const alive = !processStartedAfter(owner.pid, owner.createdAt, starts);
  // Repeated busy polls only need positive evidence for the same owner. A new
  // acquisition and every reclamation check query afresh. Missing evidence is
  // never retained, and processAlive above still runs on each poll.
  if (alive && confirmedAlive && starts.some(row => row.pid === owner.pid && Number.isFinite(Date.parse(row.startedAt))))
    confirmedAlive.owner = owner;
  return alive;
}

async function readOwner(lockPath) {
  try { return JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8")); }
  catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

// An old empty reservation has no reclaimer PID. Report only evidence that
// can be checked without touching the reservation or probing a live process.
export async function readLegacyRecoveryReservation(lockPath, time = Date.now()) {
  try {
    const file = path.join(lockPath, ".recovery"), before = await lstat(file);
    if (!before.isDirectory() || !(time - before.mtimeMs >= 60000)) return null;
    const owner = await readOwner(lockPath);
    if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !Number.isFinite(Date.parse(owner.createdAt))
      || processAlive(owner.pid) || (await readdir(file)).length) return null;
    const after = await lstat(file);
    if (before.ino !== after.ino || before.birthtimeMs !== after.birthtimeMs || before.mtimeMs !== after.mtimeMs) return null;
    return { state: "legacy_recovery_pending", ownerExited: true, ownerCreatedAt: owner.createdAt,
      reservationCreatedAt: before.birthtime.toISOString() };
  } catch { return null; }
}

const workflowPin = ".cli-link-workflow-pin.sqlite";
const lockEntry = file => lstat(file, { bigint: true });
const sameEntry = (a, b) => a.ino > 0n && a.ino === b?.ino && a.dev === b.dev && a.birthtimeNs === b.birthtimeNs;
const isWorkflowPin = info => info.isFile() && info.size === 0n && info.nlink === 1n;

// A legacy reclaimer can wake up after checking the dead owner's token and
// recursively remove the shared name. On Windows, SQLite's read-only handles
// deny deletion of the exact opened names. Pin both the original owner record
// (open only, no SQL) and an empty file inside its reservation. The existing
// recovery database serializes every upgraded project transaction while pinned.
async function pinLegacyWorkflow(DatabaseSync, lockPath, marker, names) {
  if (names.length && (names.length !== 1 || names[0] !== workflowPin)) return null;
  const ownerFile = path.join(lockPath, "owner.json"), pinFile = path.join(marker, workflowPin);
  let ownerHandle, pinHandle, ownedEntry, transferred = false;
  async function close() {
    try {
      pinHandle?.close();
      if (ownedEntry) {
        const current = await lockEntry(pinFile).catch(error => { if (error.code !== "ENOENT") throw error; });
        if (sameEntry(ownedEntry, current) && isWorkflowPin(current)) {
          await unlink(pinFile).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
      }
    } finally { ownerHandle?.close(); }
  }
  try {
    const parent = await lockEntry(lockPath), observed = await lockEntry(marker), ownerInfo = await lockEntry(ownerFile);
    if (!parent.isDirectory() || !observed.isDirectory() || observed.birthtimeMs <= 0n
      || Date.now() - Number(observed.birthtimeMs) < 60000 || !ownerInfo.isFile() || ownerInfo.nlink !== 1n) return null;
    ownerHandle = new DatabaseSync(ownerFile, { readOnly: true });
    if (!sameEntry(ownerInfo, await lockEntry(ownerFile)) || !sameEntry(observed, await lockEntry(marker))) return null;
    if (!names.length) {
      const handle = await open(pinFile, "wx", 0o600);
      try { ownedEntry = await handle.stat({ bigint: true }); } finally { await handle.close(); }
    }
    const info = await lockEntry(pinFile);
    if (!isWorkflowPin(info) || ownedEntry && !sameEntry(ownedEntry, info)) return null;
    pinHandle = new DatabaseSync(pinFile, { readOnly: true });
    if (!sameEntry(info, await lockEntry(pinFile)) || !sameEntry(observed, await lockEntry(marker)) || !sameEntry(parent, await lockEntry(lockPath))) return null;
    const pinnedNames = await readdir(marker);
    if (pinnedNames.length !== 1 || pinnedNames[0] !== workflowPin) return null;
    ownedEntry = info;
    transferred = true;
    return close;
  } catch (error) {
    if (!["ENOENT", "EEXIST", "EBUSY", "EPERM", "EACCES", "ERR_SQLITE_ERROR"].includes(error.code)) throw error;
    return null;
  } finally { if (!transferred) await close(); }
}

// A killed reclaimer must release exclusivity even if no finally block ran.
// Only the slow path opens this per-directory OS lock. Old clients still see
// the occupied .recovery name and cannot enter while a new client reclaims.
async function reserveRecovery(lockPath, workflowOwner) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(path.dirname(lockPath), ".cli-link-recovery.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if ((error.errcode & 255) === 5 || (error.errcode & 255) === 6) return null;
    throw error;
  }
  const file = path.join(lockPath, ".recovery");
  try {
    const marker = "cli-link recovery\n";
    try { await writeFile(file, marker, { flag: "wx", mode: 0o600 }); }
    catch (error) {
      // Windows may report EISDIR or EPERM when an old client owns a directory.
      if (!["EEXIST", "EISDIR", "EPERM"].includes(error.code)) throw error;
      const entry = await lstat(file);
      if (entry.isDirectory()) {
        // A reboot proves the legacy reclaimer exited. Within this boot a
        // verified project transaction can instead leave its reservation in place.
        const boot = Date.now() - uptime() * 1000;
        const names = await readdir(file);
        const oldBoot = entry.birthtimeMs > 0 && Math.max(entry.birthtimeMs, entry.mtimeMs) < boot - 60000;
        const knownPin = oldBoot && workflowOwner && names.length === 1 && names[0] === workflowPin && isWorkflowPin(await lockEntry(path.join(file, workflowPin)));
        if (!oldBoot || names.length && !knownPin) {
          const unpin = workflowOwner && await pinLegacyWorkflow(DatabaseSync, lockPath, file, names);
          if (!unpin) { db.close(); return null; }
          let closing;
          return { entry, inPlace: true, close: () => closing ??= unpin().finally(() => db.close()) };
        }
        // Keep the legacy directory in place until the parent is reclaimed;
        // removing it separately would let an older client reserve the name.
      } else if (!entry.isFile() || entry.size > marker.length
        || !(marker.startsWith(await readFile(file, "utf8")))) { db.close(); return null; }
    }
    const entry = await lstat(file);
    return { entry, close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}

export async function acquireDirectoryLock(lockPath, {
  waitMs = DEFAULT_WAIT_MS, staleMs = 60000, metadata = {}, retryReleaseWithinWait = false,
  preserveLegacyWorkflow = false, skipRecovery = false, readProcessStartTimes = readWindowsProcessStartTimes, snapshotSignal,
} = {}) {
  const hook = currentHookBudget();
  requireHookTime();
  const snapshot = hook ? snapshotSignal : undefined;
  if (hook) {
    waitMs = Math.min(waitMs, snapshot ? HOOK_SNAPSHOT_WAIT_MS : HOOK_LOCK_WAIT_MS, hook.remaining());
    // An exited PID is still detected. A live PID with ambiguous ownership is
    // left for a regular caller to inspect, without starting PowerShell here.
    readProcessStartTimes = null;
  }
  const lockKey = path.resolve(lockPath);
  const limit = Date.now() + waitMs;
  let deadline = snapshot ? Math.min(limit, Date.now() + HOOK_LOCK_WAIT_MS) : limit;
  // Short first retries serve brief writes; independently jitter longer waits
  // so a burst of windows doesn't keep waking on the same 100 ms boundary.
  let backoff = 12;
  const pause = () => {
    const poll = Math.floor(backoff * (0.5 + Math.random()));
    backoff = Math.min(hook ? 16 : POLL_MS, backoff * 1.5);
    return new Promise(resolve => setTimeout(resolve, Math.min(poll, Math.max(0, deadline - Date.now()))));
  };
  let observed, nextOwnerCheck = 0;
  await failedReleases.get(lockKey)?.(deadline);
  // Positive waits include Windows PID queries. A nonwaiting acquisition still
  // gets its existing single stale-owner recovery attempt.
  const ownerDeadline = waitMs > 0 ? deadline : undefined;
  const confirmedAlive = {};
  const token = randomUUID();
  while (true) {
    // A foreground snapshot can expire before the enclosing activity write.
    // Stop between attempts, never abandon a lock that has been created.
    snapshot?.throwIfAborted();
    let created = false;
    try {
      await mkdir(lockPath);
      created = true;
      await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ ...metadata, pid: process.pid, token, createdAt: new Date().toISOString() }), { encoding: "utf8", flag: "wx" });
      // Time spent doing the protected work does not consume the remaining lock wait.
      const releaseWaitMs = retryReleaseWithinWait ? Math.max(0, deadline - Date.now()) : undefined;
      let releasing;
      let detached = false;
      let retryTimer, retryDelayMs = 1000;
      const releasedPath = `${lockPath}.release-${token}`;
      // A contender must keep its own wait budget while an explicit retry is
      // already running. It can use the ordinary busy-lock path in that case.
      const retryRelease = deadline => releasing ? undefined : release(deadline);
      const release = (retryDeadline) => releasing ??= (async () => {
        if (!detached) {
          const owner = await readOwner(lockPath);
          if (owner?.token !== token) return;
          // Keep the live owner intact until its directory leaves the shared
          // name. Cleanup can then pause or retry without touching a successor.
          for (let attempt = 0; ; attempt++) {
            try { await rename(lockPath, releasedPath); break; }
            catch (error) {
              // A Windows reader of owner.json can block the directory rename.
              if (process.platform !== "win32" || error.code !== "EPERM" || (!retryReleaseWithinWait && attempt === 10)) throw error;
              const remaining = retryDeadline === undefined ? Infinity : retryDeadline - Date.now();
              if (remaining <= 0) throw error;
              const delay = Math.min(200, 10 * 2 ** Math.min(attempt, 5)) * (0.75 + Math.random() * 0.5);
              await new Promise(resolve => setTimeout(resolve, Math.min(delay, remaining)));
              // The handle may have closed during the last workflow wait.
              if (!retryReleaseWithinWait && retryDeadline !== undefined && Date.now() >= retryDeadline) throw error;
              if ((await readOwner(lockPath))?.token !== token) return;
            }
          }
          detached = true;
        }
        try {
          await unlink(path.join(releasedPath, "owner.json"));
          await rmdir(releasedPath);
        } catch { await rm(releasedPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 10 }); }
      })().then(() => {
        if (retryTimer) clearTimeout(retryTimer);
        if (failedReleases.get(lockKey) === retryRelease) failedReleases.delete(lockKey);
      }, error => {
        // The protected operation has ended. Remember the exact token's release
        // so the next local acquisition can finish it after a sharing failure.
        // Detached cleanup never blocks or removes a successor's shared path.
        if (!detached) {
          failedReleases.set(lockKey, retryRelease);
          // Other processes cannot finish a live owner's release. Retry a Windows
          // workflow detach even when this owner receives no further requests.
          if (!retryTimer && (retryReleaseWithinWait || hook) && process.platform === "win32" && error.code === "EPERM" && error.syscall === "rename") {
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (failedReleases.get(lockKey) === retryRelease) retryRelease(Date.now())?.catch(() => {});
            }, retryDelayMs).unref();
            retryDelayMs = Math.min(2 * retryDelayMs, DEFAULT_WAIT_MS);
          }
        } else if (failedReleases.get(lockKey) === retryRelease) failedReleases.delete(lockKey);
        releasing = undefined;
        throw error;
      });
      return () => {
        const remaining = hook ? Math.min(HOOK_LOCK_WAIT_MS, hook.remaining()) : releaseWaitMs;
        const result = release(remaining === undefined ? undefined : Date.now() + remaining);
        if (!hook) return result;
        // The activity or workflow operation has already finished. A blocked
        // detach keeps the original owner token and must not suppress its reply.
        return result.catch(error => {
          if (error.code !== "EPERM" || error.syscall !== "rename") throw error;
        });
      };
    } catch (error) {
      if (error.code !== "EEXIST") {
        if (created) await rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      if (skipRecovery && waitMs === 0) break;
      // Opening owner.json can itself block a Windows directory rename. For
      // ordinary Windows contention, probe only the directory until the same owner
      // has persisted for a normal poll. Progress can renew the 200 ms wait,
      // but never beyond the snapshot or foreground deadline. Only the usual
      // token/PID checks below can authorize stale lock recovery.
      if ((snapshot || process.platform === "win32" && waitMs >= 1000) && waitMs > POLL_MS) {
        const now = Date.now();
        if (now >= deadline) break;
        if (now < nextOwnerCheck) {
          await pause();
          continue;
        }
        const current = await lockEntry(lockPath).catch(error => {
          // A simultaneous detach can make the directory briefly unreadable.
          if (error.code !== "ENOENT" && error.code !== "EPERM") throw error;
        });
        if (!current) { await pause(); continue; }
        nextOwnerCheck = now + POLL_MS;
        if (current.ino > 0n && !sameEntry(current, observed)) {
          if (snapshot && observed) deadline = Math.min(limit, now + HOOK_LOCK_WAIT_MS);
          observed = current;
          await pause();
          continue;
        }
      }
      let owner;
      try { owner = await readOwner(lockPath); }
      catch (ownerError) {
        // Windows can reject an open while another owner removes its lock file.
        // An unreadable owner is busy, never evidence that the lock is abandoned.
        if (process.platform !== "win32" || ownerError.code !== "EPERM") throw ownerError;
        if (Date.now() >= deadline) break;
        await pause();
        continue;
      }
      const details = await stat(lockPath).catch((statError) => {
        if (statError.code === "ENOENT") return null;
        throw statError;
      });
      if (!details) {
        if (hook && Date.now() >= deadline) break;
        continue;
      }
      let stale = false;
      if (owner?.pid && !await ownerAlive(owner, staleMs, readProcessStartTimes, ownerDeadline, confirmedAlive)) stale = true;
      if (!owner) {
        stale = Date.now() - details.mtimeMs > staleMs;
      }
      snapshot?.throwIfAborted();
      if (stale && (!hook || hook.remaining() > 0)) {
        const recoveryPath = path.join(lockPath, ".recovery");
        let reclaimed = false;
        let reservation;
        try {
          const workflowOwner = preserveLegacyWorkflow && process.platform === "win32" && path.basename(lockPath) === ".workflow.lock"
            && Number.isSafeInteger(owner?.pid) && owner.pid > 0 && typeof owner.token === "string" && owner.token.length > 0
            && Number.isFinite(Date.parse(owner.createdAt));
          reservation = await reserveRecovery(lockPath, workflowOwner);
          if (reservation) {
            const latest = await readOwner(lockPath);
            const current = await stat(lockPath);
            const sameDirectory = current.ino === details.ino && current.birthtimeMs === details.birthtimeMs;
            const sameOrphan = latest && owner && latest.pid === owner.pid && latest.token === owner.token
              && latest.createdAt === owner.createdAt && !await ownerAlive(latest, staleMs, readProcessStartTimes, ownerDeadline);
            if (reservation.inPlace) {
              if (sameDirectory && sameOrphan) {
                const release = reservation.close;
                reservation = null;
                return release;
              }
            } else if (sameDirectory && (sameOrphan || !latest && owner === null)) {
              await rm(lockPath, { recursive: true, force: true });
              reclaimed = true;
            }
          }
        } catch (recoveryError) {
          if (recoveryError.code !== "EEXIST" && recoveryError.code !== "ENOENT") throw recoveryError;
        } finally {
          // Other contenders can reconcile a leftover file once the OS lock is released.
          try {
            if (reservation?.entry.isFile() && !reclaimed) {
              const current = await lstat(recoveryPath).catch(error => {
                if (error.code === "ENOENT") return null;
                throw error;
              });
              if (current?.isFile() && current.ino === reservation.entry.ino && current.birthtimeMs === reservation.entry.birthtimeMs) {
                await unlink(recoveryPath).catch(error => { if (error.code !== "ENOENT") throw error; });
              }
            }
          } finally { await reservation?.close(); }
        }
        if (reclaimed && (!hook || hook.remaining() > 0)) continue;
      }
      if (Date.now() >= deadline) break;
      await pause();
    }
  }
  const error = new Error("CLI Link lock is busy; retry shortly");
  error.code = "LOCK_BUSY";
  throw error;
}

export function isProcessAlive(pid) { return processAlive(pid); }

export function isRecordedProcessAlive(pid, recordedAt, { staleMs = 60000, readProcessStartTimes = readWindowsProcessStartTimes } = {}) {
  return ownerAlive({ pid, createdAt: recordedAt }, staleMs, readProcessStartTimes);
}
