import path from "node:path";
import { queueCodexMessage } from "./codex-queue.mjs";
import { withCodexMetadataClient } from "./codex-recovery.mjs";
import { ownedCodexThreadSource } from "./codex-live-control.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const pathKey = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const unavailable = () => Object.assign(new Error("codex_receipt_unavailable"), { code: "codex_receipt_unavailable" });

async function confirmThread(record, request) {
  if (!UUID.test(record.nativeSessionId ?? "")) throw unavailable();
  const { thread } = await request("thread/read", { threadId: record.nativeSessionId, includeTurns: false });
  if (thread?.id !== record.nativeSessionId || !ownedCodexThreadSource(record, thread) || thread.archived
    || typeof thread.cwd !== "string" || pathKey(thread.cwd) !== pathKey(record.cwd)) throw unavailable();
}

// The client ID has already been reserved durably by the guard or explicit control. A lost response
// is reconciled against this ID, never by sending it again or by comparing times.
export async function queueCodexRecoveryMessage(record, message, deps = {}) {
  return queueReservedMessage(record, message, record.codexRecovery?.lastAttempt, "recovery", deps);
}

export async function queueCodexInboxMessage(record, message, attempt, deps = {}) {
  return queueReservedMessage(record, message, attempt, "inbox", deps);
}

async function queueReservedMessage(record, message, attempt, kind, deps) {
  const clientUserMessageId = attempt?.clientUserMessageId;
  if (!UUID.test(clientUserMessageId ?? "")) return { state: "not_sent", code: "codex_receipt_unavailable" };
  let addInvoked = false, legacy = false, legacyInvoked = false;
  try {
    const result = await (deps.withMetadataClient ?? withCodexMetadataClient)(record, async request => {
      await confirmThread(record, request);
      let queue;
      try { queue = await request("thread/queue/list", { threadId: record.nativeSessionId, limit: 1 }); }
      catch (error) {
        // Older native CLIs keep their existing queue command. Fallback is only
        // possible before any add request, after an explicit unsupported-method response.
        if (error.rpcCode !== -32601) throw error;
        if (deps.requireReceipt) return { state: "not_sent", code: "codex_receipt_unavailable" };
        legacy = true; return null;
      }
      if (!Array.isArray(queue?.data)) throw unavailable();
      if (queue.data.length || queue.nextCursor) return { state: "not_sent", code: "codex_queue_pending" };
      const turns = await request("thread/turns/list", { threadId: record.nativeSessionId, limit: 1,
        sortDirection: "desc", itemsView: "notLoaded" });
      if (!Array.isArray(turns?.data) || turns.data.length > 1) throw unavailable();
      const latest = turns.data[0];
      // The caller rechecks either a matching working Hook or a newly dispatched
      // task after reopening, with no prior receipt or current native activity.
      const unfinishedInbox = kind === "inbox" && latest?.status === "interrupted" && latest.completedAt == null
        && Number.isFinite(latest.startedAt) && !latest.error && !latest.failure && typeof deps.beforeInboxAdd === "function";
      const allowed = kind === "recovery"
        ? latest?.id === attempt.turnId && latest?.status === "failed"
        : (latest?.id ?? null) === attempt.turnId && (!latest || ["inProgress", "completed"].includes(latest.status) || unfinishedInbox);
      if (!allowed) return { state: "not_sent", code: kind === "recovery" ? "codex_recovery_superseded" : "codex_inbox_superseded" };
      const observedTurn = latest ? { id: latest.id, status: latest.status,
        startedAt: Number.isFinite(latest.startedAt) ? latest.startedAt * 1000 : null,
        completedAt: Number.isFinite(latest.completedAt) ? latest.completedAt * 1000 : null,
        failure: latest.error ?? latest.failure ?? null } : null;
      if (kind === "inbox" && deps.beforeInboxAdd && !await deps.beforeInboxAdd(observedTurn))
        return { state: "not_sent", code: "codex_inbox_superseded" };
      if (kind === "recovery" && deps.beforeRecoveryAdd && !await deps.beforeRecoveryAdd(observedTurn))
        return { state: "not_sent", code: "codex_recovery_superseded" };
      addInvoked = true;
      const result = await request("thread/queue/add", { threadId: record.nativeSessionId, clientUserMessageId,
        input: [{ type: "text", text: message, text_elements: [] }] });
      const item = result?.queuedSubmission;
      if (item?.clientUserMessageId !== clientUserMessageId || !UUID.test(item.id ?? "")) throw unavailable();
      return { state: "queued", queueId: item.id, clientUserMessageId, receiptProtocol: "native_client_id" };
    }, deps);
    if (legacy) {
      if (kind === "inbox" && deps.beforeInboxAdd && !await deps.beforeInboxAdd())
        return { state: "not_sent", code: "codex_inbox_superseded" };
      legacyInvoked = true;
      return { ...await (deps.queueLegacyMessage ?? queueCodexMessage)(record, message, deps), receiptProtocol: "legacy" };
    }
    return result;
  } catch {
    return { state: addInvoked || legacyInvoked ? "unconfirmed" : "not_sent", code: "codex_queue_unconfirmed",
      ...(legacy ? { receiptProtocol: "legacy" } : {}) };
  }
}

// Bound reads to this conversation's pending queue and recent turn summaries.
// A missing receipt is uncertainty, not evidence that the message was never sent.
export async function readCodexRecoveryReceipt(record, attempt, deps = {}) {
  return readReservedReceipt(record, attempt, false, deps);
}

export async function readCodexInboxReceipt(record, attempt, deps = {}) {
  return readReservedReceipt(record, attempt, true, deps);
}

async function readReservedReceipt(record, attempt, allowSameTurn, deps) {
  const clientId = attempt?.clientUserMessageId;
  if (!UUID.test(clientId ?? "")) return { state: "unconfirmed" };
  try {
    return await (deps.withMetadataClient ?? withCodexMetadataClient)(record, async request => {
      await confirmThread(record, request);
      let cursor;
      for (let page = 0; page < 4; page++) {
        const result = await request("thread/queue/list", { threadId: record.nativeSessionId, limit: 50, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(result?.data)) throw unavailable();
        const item = result.data.find(value => value.clientUserMessageId === clientId);
        if (item && UUID.test(item.id ?? "")) return { state: "pending", clientUserMessageId: clientId, queueId: item.id };
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      cursor = undefined;
      for (let page = 0; page < 4; page++) {
        const result = await request("thread/turns/list", { threadId: record.nativeSessionId, limit: 20,
          sortDirection: "desc", itemsView: "summary", ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(result?.data)) throw unavailable();
        for (const turn of result.data) {
          if (!UUID.test(turn.id ?? "") || turn.itemsView !== "summary" || !Array.isArray(turn.items)) throw unavailable();
          const item = turn.items.find(value => value.type === "userMessage" && value.clientId === clientId);
          if (item && UUID.test(item.id ?? "") && (allowSameTurn || turn.id !== attempt.turnId))
            return { state: "received", clientUserMessageId: clientId, turnId: turn.id, itemId: item.id };
          if (turn.id === attempt.turnId) return { state: "unconfirmed" };
        }
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return { state: "unconfirmed" };
    }, deps);
  } catch { return { state: "unconfirmed" }; }
}
