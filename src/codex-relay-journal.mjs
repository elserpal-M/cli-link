import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const terminal = ["confirmed", "not_sent", "unknown"];
const edges = new Map([
  ["claimed", ["submitting"]],
  ["submitting", ["waking"]],
  ["waking", ["waiting"]],
  ["waiting", terminal],
]);
const validId = id => typeof id === "string" && /^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(id);
const validTaskKey = key => typeof key === "string" && /^[a-f0-9]{64}$/.test(key);
const canAdvance = (state, next) => edges.get(state)?.includes(next) === true;
const failure = code => Object.assign(new Error(code), { code });

// Recovery is a read-only assessment, not a shortcut through the live state
// machine. The caller MUST persist submitting before attempting any delivery.
function classify(receipt) {
  const { state } = receipt;
  const outcome = terminal.includes(state) ? state : state === "claimed" ? "not_sent" : "unknown";
  return { ...receipt, outcome, needsReview: outcome === "unknown" };
}

async function load(directory, prefix, replay) {
  // A cold recovery probe must not create a journal before the stop guards pass.
  const folder = await lstat(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (folder && !folder.isDirectory()) throw failure("corrupt_relay_journal");
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const slots = entries
    .filter(entry => !entry.name.startsWith(".tmp-"))
    .sort((a, b) => Number(a.name) - Number(b.name));
  // A gap, truncation or bad record could conceal an earlier send.
  const next = slots.length + 1;
  if (next < (prefix?.next ?? 1) || slots.some((slot, i) => !slot.isDirectory() || slot.name !== String(i + 1)))
    throw failure("corrupt_relay_journal");
  if (replay) prefix = undefined;
  if (prefix?.next === next) return prefix;

  const byId = new Map(prefix?.byId), byTurn = new Map(prefix?.byTurn);
  for (let i = prefix?.next ?? 1; i < next; i++) {
    let receipt;
    try {
      const file = path.join(directory, String(i), "receipt.json");
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw failure("corrupt_relay_journal");
      receipt = JSON.parse(await readFile(file, "utf8"));
    }
    catch { throw failure("corrupt_relay_journal"); }
    const { relayId, sourceTurnId, state, updatedAt } = receipt ?? {};
    const previous = byId.get(relayId);
    const validStep = previous ? previous.sourceTurnId === sourceTurnId && canAdvance(previous.state, state)
      : state === "claimed" && !byTurn.has(sourceTurnId);
    if (!validStep || !validId(relayId) || !validId(sourceTurnId) || typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt)))
      throw failure("corrupt_relay_journal");
    if (receipt.taskKey !== undefined && (previous || !validTaskKey(receipt.taskKey))) throw failure("corrupt_relay_journal");
    const taskKey = previous?.taskKey ?? receipt.taskKey;
    byId.set(relayId, Object.freeze({ relayId, sourceTurnId, state, updatedAt, ...(taskKey && { taskKey }) }));
    byTurn.set(sourceTurnId, relayId);
  }
  return { byId, byTurn, next };
}

// Publish the flushed temporary file with its containing directory. Unlike a
// rename over a regular file, rename cannot replace a non-empty slot. Concurrent
// processes thus compete for one log position without a crash-prone lock file.
export async function publishRelaySlot(directory, next, receipt) {
  if (!Number.isSafeInteger(next) || next < 1) throw failure("invalid_relay_slot");
  if (next === 1) await mkdir(directory, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(path.join(directory, ".tmp-"));
  const file = path.join(staging, "receipt.json");
  const target = path.join(directory, String(next));
  try {
    await writeFile(file, JSON.stringify(receipt) + "\n", { flag: "wx", mode: 0o600, flush: true });
    await rename(staging, target);
    return true;
  } catch (error) {
    await unlink(file).catch(() => {});
    await rmdir(staging).catch(() => {});
    // Windows may report EPERM rather than ENOTEMPTY on a lost race.
    if (["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)
      && (await stat(target).catch(() => null))?.isDirectory()) return false;
    throw error;
  }
}

/** One append-only .relay journal per caller-owned directory. Only a fresh
 * { claimed: true } authorizes the caller to begin the submission sequence. */
export function createCodexRelayJournal(root) {
  const directory = path.resolve(root, ".relay");
  let index, replayRequired = false;

  // Warm callers only replay new slots. A failed verification invalidates
  // that shortcut, and an overlapping read cannot roll the index back.
  async function refresh(replay = false) {
    const full = replay || replayRequired;
    try {
      const snapshot = await load(directory, index, full);
      if (!index || snapshot.next >= index.next) index = snapshot;
      if (full) replayRequired = false;
      return index;
    } catch (error) {
      replayRequired = true;
      throw error;
    }
  }

  async function write(relayId, state, sourceTurnId = null, taskKey) {
    const claiming = sourceTurnId !== null;
    if (!validId(relayId)) throw failure("invalid_relay_id");
    for (;;) {
      const { byId, byTurn, next } = await refresh();
      const current = byId.get(relayId);
      if (claiming) {
        if (current && current.sourceTurnId !== sourceTurnId) throw failure("relay_id_conflict");
        const existing = byId.get(byTurn.get(sourceTurnId));
        if (existing) return { claimed: false, receipt: existing };
        // A changed conversation may still be serving the original attempt.
        // Repeat after every lost append race, not just at discovery.
        if (taskKey) {
          for (const row of byId.values()) if (row.taskKey === taskKey) return { claimed: false, receipt: row };
        }
      } else {
        if (!current) throw failure("relay_not_found");
        if (!canAdvance(current.state, state)) throw failure("invalid_relay_transition");
      }
      const receipt = { relayId, sourceTurnId: sourceTurnId ?? current.sourceTurnId, state, updatedAt: new Date().toISOString(),
        ...(taskKey && { taskKey }) };
      if (await publishRelaySlot(directory, next, receipt)) return claiming ? { claimed: true, receipt } : receipt;
      // Another writer won the slot. Recheck both identities and the state.
    }
  }

  return {
    async claim(input) {
      const { relayId, sourceTurnId, taskKey } = input ?? {};
      if (!validId(sourceTurnId)) throw failure("invalid_relay_id");
      if (taskKey !== undefined && !validTaskKey(taskKey)) throw failure("invalid_relay_id");
      return write(relayId, "claimed", sourceTurnId, taskKey);
    },
    transition: (relayId, state) => write(relayId, state),
    async get(relayId) {
      if (!validId(relayId)) throw failure("invalid_relay_id");
      return (await refresh()).byId.get(relayId) ?? null;
    },
    // Resolve both identities from one snapshot. After an external read
    // only appended slots need replaying. A turn under a different request
    // is a conflict, never a reason to consult a second provider.
    async lookupSource(relayId, sourceTurnId, taskKey) {
      if (!validId(relayId) || !validId(sourceTurnId) || taskKey !== undefined && !validTaskKey(taskKey))
        throw failure("invalid_relay_id");
      const { byId } = await refresh();
      const turn = sourceTurnId.toLowerCase();
      const row = byId.get(relayId);
      if (row && row.sourceTurnId.toLowerCase() !== turn) throw failure("relay_id_conflict");
      for (const other of byId.values()) {
        if (other !== row && (other.sourceTurnId.toLowerCase() === turn || taskKey && other.taskKey === taskKey))
          throw failure("relay_id_conflict");
      }
      return row ?? null;
    },
    async recover() {
      return Array.from((await refresh(true)).byId.values(), classify);
    },
  };
}
