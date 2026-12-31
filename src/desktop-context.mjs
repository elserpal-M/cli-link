import { DatabaseSync } from "node:sqlite";
import { createReadStream } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import os from "node:os";

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
export const contextError = code => Object.assign(new Error(code), { code });
export function desktopThreadId(value) {
  const match = typeof value === "string" && new RegExp(`^(?:codex://threads/)?(${UUID})/?$`, "i").exec(value.trim());
  if (!match) throw contextError("invalid_desktop_link");
  return match[1].toLowerCase();
}

// CLI windows have isolated CODEX_HOME directories. Desktop history belongs to the
// user's Desktop home, never to that isolated launch or an arbitrary supplied path.
const desktopHome = deps => deps.desktopHome ?? path.join((deps.env ?? process.env).USERPROFILE || os.homedir(), ".codex");
const within = (root, file) => { const relative = path.relative(root, file); return relative !== "" && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative); };
async function indexedThread(link, deps) {
  const id = desktopThreadId(link), home = await realpath(desktopHome(deps)).catch(() => { throw contextError("desktop_history_unavailable"); });
  let db;
  try {
    db = new DatabaseSync(path.join(home, "state_5.sqlite"), { readOnly: true });
    const columns = db.prepare("PRAGMA table_info(threads)").all().map(column => column.name);
    const row = db.prepare(`SELECT id, ${columns.includes("name") ? "COALESCE(NULLIF(name, ''), title)" : "title"} AS title, rollout_path FROM threads WHERE id = ?`).get(id);
    if (!row) throw contextError("desktop_thread_not_found");
    return { home, row };
  } catch (error) {
    throw contextError(error.code === "desktop_thread_not_found" ? error.code : "desktop_history_unavailable");
  } finally { db?.close(); }
}

async function historyFile(home, file) {
  const resolved = await realpath(file).catch(() => { throw contextError("desktop_history_unavailable"); });
  if (!["sessions", "archived_sessions"].some(folder => within(path.join(home, folder), resolved)))
    throw contextError("desktop_history_unavailable");
  return resolved;
}

export async function inspectDesktopThread(link, deps = {}) {
  const { home, row } = await indexedThread(link, deps);
  const file = await historyFile(home, row.rollout_path);
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type !== "session_meta" || entry.payload?.id !== row.id) throw contextError("desktop_history_unavailable");
      return { threadId: row.id, title: row.title ?? null, link: `codex://threads/${row.id}` };
    }
    throw contextError("desktop_history_unavailable");
  } catch { throw contextError("desktop_history_unavailable"); }
  finally { lines.close(); lines.input.destroy(); }
}

const envelopeStart = "<codex_delegation>\n  <source_thread_id>";
const envelopeInput = "</source_thread_id>\n  <input>";
const envelopeEnd = "</input>\n</codex_delegation>";
function directReceipt(db, threadId, turnId, itemId) {
  const anchor = turnId && db.prepare("SELECT rollout_ordinal FROM thread_turns WHERE thread_id=? AND turn_id=?").get(threadId, turnId);
  if (turnId && !anchor) return null;
  const selected = itemId && db.prepare("SELECT rollout_ordinal FROM thread_items WHERE thread_id=? AND turn_id=? AND item_id=?")
    .get(threadId, turnId, itemId);
  if (itemId && !selected) return null;
  // Bound this on-demand lookup by turns. Tool activity within one turn cannot
  // hide its earlier delivery. Only the sender ID and item coordinates leave SQLite.
  const turns = db.prepare(`SELECT turn_id FROM thread_turns WHERE thread_id=? ${anchor ? "AND rollout_ordinal<=?" : ""}
    ORDER BY rollout_ordinal DESC LIMIT 64`).all(threadId, ...(anchor ? [anchor.rollout_ordinal] : []));
  const incoming = db.prepare(`SELECT turn_id,item_id,created_at_ms,rollout_ordinal,
    substr(json_extract(item_json,'$.output'),length($start)+1,$idLength) AS sender FROM thread_items
    WHERE thread_id=? AND turn_id=? AND rollout_ordinal<=? AND item_type='functionCallOutput'
      AND json_extract(item_json,'$.name')='send_message_to_thread' AND json_extract(item_json,'$.namespace')='codex_app'
      AND substr(json_extract(item_json,'$.output'),1,length($start))=$start
      AND substr(json_extract(item_json,'$.output'),length($start)+$idLength+1,length($middle))=$middle
      AND substr(json_extract(item_json,'$.output'),-length($end))=$end ORDER BY rollout_ordinal DESC`);
  const params = { $start: envelopeStart, $middle: envelopeInput, $end: envelopeEnd, $idLength: threadId.length };
  const senderId = new RegExp(`^${UUID}$`, "i");
  let receipt = null;
  for (const turn of turns) {
    const until = selected && turn.turn_id === turnId ? selected.rollout_ordinal : Number.MAX_SAFE_INTEGER;
    for (const row of incoming.iterate(params, threadId, turn.turn_id, until)) {
      if (!senderId.test(row.sender) || row.sender.toLowerCase() === threadId.toLowerCase()) continue;
      if (receipt) {
        if (turn.turn_id !== receipt.turn_id) return { ...receipt, previousDirectTurnId: turn.turn_id };
        receipt.previousDirectItemId = row.item_id;
        break;
      }
      if (itemId && row.item_id !== itemId) return null;
      receipt = row;
    }
    if (turnId && !receipt) return null;
  }
  return receipt;
}

// Only the comparison and observation time leave SQLite. The client log's URL
// contains the relay token. A request predating this listener cannot identify it.
export function lastDesktopResponseRoute(threadId, expectedUrl, startedAt, deps = {}) {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return null;
  let logs;
  try {
    logs = new DatabaseSync(path.join(desktopHome(deps), "logs_2.sqlite"), { readOnly: true });
    const row = logs.prepare(`WITH recent AS MATERIALIZED (
      SELECT id FROM logs WHERE thread_id=? ORDER BY ts DESC,ts_nanos DESC,id DESC LIMIT 128
    ), last_post AS (
      SELECT ts,ts_nanos,CASE WHEN instr(feedback_log_body,$prefix)>0
        THEN substr(feedback_log_body,instr(feedback_log_body,$prefix)+length($prefix),2060) END AS tail
      FROM recent JOIN logs l ON l.id=recent.id
      WHERE target='codex_http_client::client' AND instr(feedback_log_body,' method=POST ')>0
      ORDER BY ts DESC,ts_nanos DESC,l.id DESC LIMIT 1
    ), endpoint AS (
      SELECT ts,ts_nanos,substr(tail,1,instr(tail,' status=')-1) AS url FROM last_post
      WHERE tail GLOB '* status=[0-9][0-9][0-9]*' AND instr(tail,' status=') BETWEEN 1 AND 2049
    ) SELECT ts,ts_nanos,url=$expected AS matches FROM endpoint
      WHERE (url GLOB 'https://*' OR url GLOB 'http://*') AND url NOT GLOB '* *' AND substr(url,-10)='/responses'
    `).get({ $prefix: " method=POST url=", $expected: expectedUrl }, threadId);
    if (!row) return null;
    const ms = row.ts * 1000 + Math.floor(row.ts_nanos / 1000000);
    return ms >= started ? { at: new Date(ms).toISOString(), matches: row.matches === 1 } : null;
  } catch { return null; }
  finally { logs?.close(); }
}

function streamErrorAt(home, threadId, turnId, fromMs, completedAt, requireHttpSuccess = false) {
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(completedAt)) return null;
  let logs;
  try {
    logs = new DatabaseSync(path.join(home, "logs_2.sqlite"), { readOnly: true });
    const firstSecond = Math.floor(fromMs / 1000);
    const error = logs.prepare(`WITH recent AS MATERIALIZED (
      SELECT id FROM logs WHERE thread_id=? AND ts BETWEEN ? AND ?
      ORDER BY ts DESC,ts_nanos DESC,id DESC LIMIT 128
    ), closing_error AS (
      SELECT l.ts,l.ts_nanos,l.id FROM recent JOIN logs l ON l.id=recent.id
      WHERE l.level='ERROR' AND l.target='codex_core::util' AND (l.ts>? OR l.ts_nanos>=?)
      AND instr(l.feedback_log_body,$turn)>0 AND substr(l.feedback_log_body,-length($suffix))=$suffix
      ORDER BY l.ts DESC,l.ts_nanos DESC,l.id DESC LIMIT 1
    ) SELECT e.ts,e.ts_nanos FROM closing_error e
      ${requireHttpSuccess ? `WHERE (SELECT instr(' ' || h.feedback_log_body || ' ', ' status=200 ')>0
        AND (h.ts,h.ts_nanos,h.id)<(e.ts,e.ts_nanos,e.id)
        FROM recent JOIN logs h ON h.id=recent.id WHERE h.target='codex_http_client::client'
        AND instr(h.feedback_log_body,$turn)>0 AND instr(' ' || h.feedback_log_body,' status=')>0
        ORDER BY h.ts DESC,h.ts_nanos DESC,h.id DESC LIMIT 1)` : ""}`).get(
      { $suffix: ": OutputTextDelta without active item", $turn: `turn.id="${turnId}"` },
      threadId, firstSecond, completedAt, firstSecond, fromMs % 1000 * 1000000);
    return error ? error.ts * 1000 + Math.floor(error.ts_nanos / 1000000) : null;
  } catch { return null; }
  finally { logs?.close(); }
}

// The live app supplies the latest turn and its closing second. Check only
// that projection and the exact client error. No conversation text leaves SQLite.
export function inspectDesktopTurnReply(home, threadId, turnId, completedAt, observedErrorAt) {
  if (typeof home !== "string" || !path.isAbsolute(home) || !Number.isSafeInteger(completedAt)) return null;
  let db;
  try {
    db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"), { readOnly: true });
    db.exec("BEGIN");
    const turn = db.prepare(`SELECT t.rollout_ordinal,t.final_agent_item_id FROM thread_turns t
      JOIN thread_history_projection_state s ON s.thread_id=t.thread_id
      WHERE t.thread_id=$thread AND t.turn_id=$turn AND t.status='completed' AND t.completed_at=$ended
      AND t.error_json IS NULL AND t.rollout_end_ordinal>=t.rollout_ordinal
      AND s.next_rollout_ordinal>t.rollout_end_ordinal
      AND t.rollout_ordinal=(SELECT rollout_ordinal FROM thread_turns WHERE thread_id=$thread ORDER BY rollout_ordinal DESC LIMIT 1)`)
      .get({ $thread: threadId, $turn: turnId, $ended: completedAt });
    if (!turn) return null;
    if (turn.final_agent_item_id != null) return { finalReplyRecorded: true };
    // A guarded retry can be scheduled later than the rolling log retains this
    // second. Recheck the complete native turn even when its error was saved.
    // The client can log the error just before the index's closing second.
    // Match the exact turn, its last HTTP outcome and the last finished item.
    const firstMs = (completedAt - 1) * 1000;
    const at = Number.isSafeInteger(observedErrorAt) && observedErrorAt >= firstMs && observedErrorAt < (completedAt + 1) * 1000
      ? observedErrorAt : streamErrorAt(home, threadId, turnId, firstMs, completedAt, true);
    if (at === null) return null;
    const input = db.prepare(`SELECT rollout_ordinal, CASE WHEN item_type='functionCallOutput'
        THEN substr(json_extract(item_json,'$.output'),length($start)+1,36) END AS sender,
      CASE WHEN item_type='functionCallOutput' THEN json_extract(item_json,'$.output')=$self END AS self_continue
      FROM thread_items WHERE thread_id=? AND turn_id=? AND (item_type='userMessage' OR (item_type='functionCallOutput'
      AND json_extract(item_json,'$.namespace')='codex_app' AND json_extract(item_json,'$.name') IN ('send_message_to_thread','create_thread')
      AND substr(json_extract(item_json,'$.output'),1,length($start))=$start
      AND substr(json_extract(item_json,'$.output'),length($start)+length($thread)+1,length($middle))=$middle
      AND substr(json_extract(item_json,'$.output'),-length($end))=$end)) ORDER BY rollout_ordinal DESC LIMIT 1`).get(
      { $start: envelopeStart, $middle: envelopeInput, $end: envelopeEnd, $thread: threadId,
        $self: envelopeStart + threadId + envelopeInput + "继续" + envelopeEnd }, threadId, turnId);
    if (!input || input.sender != null && !new RegExp(`^${UUID}$`, "i").test(input.sender)) return null;
    // Test the whole turn for unfinished activity. A reply/result already
    // sent after the last instruction leaves business completion to its owner.
    const row = db.prepare(`SELECT count(*)=count(completed_at_ms) AS finished, max(completed_at_ms) AS last_end,
      max(CASE
        WHEN item_type='agentMessage' THEN coalesce(json_extract(item_json,'$.phase'),'')!='commentary'
        WHEN item_type='mcpToolCall' AND rollout_ordinal>$input THEN
          (json_extract(item_json,'$.tool')='send_message_to_thread' AND ($sender IS NULL OR $sender=$thread OR json_extract(item_json,'$.arguments.threadId')=$sender))
          OR (json_extract(item_json,'$.tool') IN ('cli_link_update_task','bridge_update_task')
              AND json_extract(item_json,'$.arguments.status') IN ('completed','awaiting_review','blocked'))
        ELSE item_type NOT IN ('userMessage','functionCallOutput','reasoning','contextCompaction','commandExecution','mcpToolCall',
          'fileChange','webSearch','dynamicToolCall','imageView','imageGeneration','collabAgentToolCall') END) AS unresolved,
      max(CASE WHEN rollout_ordinal>$input AND item_type IN ('commandExecution','mcpToolCall','fileChange','webSearch','dynamicToolCall',
        'imageView','imageGeneration','collabAgentToolCall') AND json_extract(item_json,'$.status')='completed' THEN 1 ELSE 0 END) AS work
      FROM thread_items WHERE thread_id=? AND turn_id=?`).get(
      { $input: input.rollout_ordinal, $sender: input.sender ?? null, $thread: threadId }, threadId, turnId);
    if (!row.finished || row.last_end == null || row.last_end >= at || row.unresolved) return null;
    const previous = input.self_continue && !row.work ? db.prepare(`SELECT turn_id FROM thread_turns
      WHERE thread_id=? AND rollout_ordinal<? ORDER BY rollout_ordinal DESC LIMIT 1`).get(threadId, turn.rollout_ordinal) : null;
    return { at, ...(previous ? { emptyContinueAfter: previous.turn_id } : {}) };
  } catch { return null; }
  finally { db?.close(); }
}

// A later user turn cannot supply activity for the original receipt.
export function inspectDesktopDelivery({ home, threadId, sourceTurnId, reservedAt, header, footer, direct = false, turnId, itemId }) {
  if (typeof home !== "string" || !path.isAbsolute(home)) return null;
  let db;
  try {
    db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"), { readOnly: true });
    db.exec("BEGIN");
    const receipt = direct ? directReceipt(db, threadId, turnId, itemId) : notificationReceipt(db, { threadId, sourceTurnId, reservedAt, header, footer });
    if (!receipt) return null;
    const turn = db.prepare(`SELECT t.status, t.completed_at, t.rollout_end_ordinal, t.final_agent_item_id,
      s.next_rollout_ordinal FROM thread_turns t LEFT JOIN thread_history_projection_state s ON s.thread_id=t.thread_id
      WHERE t.thread_id=? AND t.turn_id=?`).get(threadId, receipt.turn_id);
    if (!turn || !["inProgress", "completed", "failed", "interrupted"].includes(turn.status)) return null;
    const context = direct ? directInputContext(db, threadId, receipt) : null;
    const { activity, progressWithoutFinal, errorFromMs } = activityAfterReceipt(db, threadId, receipt, turn, context?.next);
    const streamError = streamErrorAt(home, threadId, receipt.turn_id, errorFromMs, turn.completed_at);
    return { id: receipt.turn_id, status: turn.status, activity, receivedAt: new Date(receipt.created_at_ms).toISOString(),
      completedAt: Number.isFinite(turn.completed_at) ? new Date(turn.completed_at * 1000).toISOString() : null,
      ...(direct ? { itemId: receipt.item_id, senderThreadId: receipt.sender } : {}),
      ...(context?.arrival ? { arrival: context.arrival } : {}),
      ...(Number.isSafeInteger(context?.next?.created_at_ms) ? { nextInputAt: new Date(context.next.created_at_ms).toISOString() } : {}),
      ...(progressWithoutFinal ? { finalReplyRecorded: false } : {}),
      ...(receipt.previousDirectItemId ? { previousDirectItemId: receipt.previousDirectItemId } : {}),
      ...(receipt.previousDirectTurnId ? { previousDirectTurnId: receipt.previousDirectTurnId } : {}),
      ...(streamError !== null ? { clientError: "output_text_delta_without_active_item" } : {}) };
  } catch { return null; }
  finally { db?.close(); }
}

function notificationReceipt(db, { threadId, sourceTurnId, reservedAt, header, footer }) {
  let source = sourceTurnId && db.prepare("SELECT rollout_end_ordinal AS boundary FROM thread_turns WHERE thread_id=? AND turn_id=?").get(threadId, sourceTurnId);
  // Older bridge versions kept the preceding turn only for the newest send.
  // Time can position a bounded lookup, but only the envelope identifies a receipt.
  if (!Number.isSafeInteger(source?.boundary)) {
    source = db.prepare(`SELECT rollout_end_ordinal AS boundary FROM (
      SELECT completed_at, rollout_end_ordinal FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 64
    ) WHERE completed_at < ? AND rollout_end_ordinal IS NOT NULL ORDER BY rollout_end_ordinal DESC LIMIT 1`)
      .get(threadId, Math.floor(Date.parse(reservedAt) / 1000));
  }
  const anchored = Number.isSafeInteger(source?.boundary);
  const matches = db.prepare(`WITH page AS MATERIALIZED (
    SELECT turn_id, item_id, item_type FROM thread_items
    WHERE thread_id=? ${anchored ? "AND rollout_ordinal > ?" : ""}
    ORDER BY rollout_ordinal ${anchored ? "ASC" : "DESC"} LIMIT 128
  )
  SELECT i.turn_id, i.rollout_ordinal, i.created_at_ms FROM page p
  JOIN thread_items i ON i.thread_id=? AND i.turn_id=p.turn_id AND i.item_id=p.item_id
  WHERE p.item_type='functionCallOutput' AND json_extract(i.item_json,'$.name')='send_message_to_thread'
    AND json_extract(i.item_json,'$.namespace')='codex_app'
    AND substr(json_extract(i.item_json,'$.output'),1,length($header))=$header
    AND substr(json_extract(i.item_json,'$.output'),-length($footer))=$footer LIMIT 2`)
    .all({ $header: header, $footer: footer }, threadId, ...(anchored ? [source.boundary] : []), threadId);
  return matches.length === 1 ? matches[0] : null;
}

const actionTypes = "'commandExecution','mcpToolCall','fileChange','webSearch','dynamicToolCall','imageView','imageGeneration','collabAgentToolCall'";

function directInputContext(db, threadId, receipt) {
  const args = [threadId, receipt.turn_id, receipt.rollout_ordinal];
  const prior = "FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal<?";
  const hasWork = db.prepare(`SELECT 1 ${prior} AND item_type IN (${actionTypes}) LIMIT 1`).get(...args);
  const arrival = hasWork ? "after_tool_activity" : db.prepare(`SELECT 1 ${prior} LIMIT 1`).get(...args) ? null : "first_recorded_item";
  // A self-sent Continue, another peer's message, or a user input starts a new attribution interval.
  const next = db.prepare(`SELECT rollout_ordinal,created_at_ms FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal>?
    AND (item_type='userMessage' OR (item_type='functionCallOutput' AND json_extract(item_json,'$.name')='send_message_to_thread'
      AND json_extract(item_json,'$.namespace')='codex_app' AND substr(json_extract(item_json,'$.output'),1,length($start))=$start
      AND substr(json_extract(item_json,'$.output'),-length($end))=$end)) ORDER BY rollout_ordinal LIMIT 1`)
    .get({ $start: envelopeStart, $end: envelopeEnd }, ...args);
  return { arrival, next };
}

function activityAfterReceipt(db, threadId, receipt, turn, nextInput) {
  const ended = turn.status === "completed" && turn.final_agent_item_id === null && Number.isSafeInteger(turn.rollout_end_ordinal)
    && turn.next_rollout_ordinal > turn.rollout_end_ordinal && turn.rollout_end_ordinal >= receipt.rollout_ordinal;
  const spanClosed = nextInput ? turn.next_rollout_ordinal > nextInput.rollout_ordinal : ended;
  const hasItemTimes = spanClosed && db.prepare("SELECT 1 FROM pragma_table_info('thread_items') WHERE name='completed_at_ms'").get();
  // Short-circuit payload access by item type. Text, tool arguments and
  // incoming messages never leave SQLite. An unfamiliar item stays unknown.
  const items = db.prepare(`SELECT count(*) AS total, count(finished) AS timed, max(finished) AS last_end,
    max(kind='reply') AS reply, max(kind='progress') AS progress, max(kind='action') AS action, max(kind='unknown') AS unknown
    FROM (SELECT ${hasItemTimes ? "completed_at_ms" : "NULL"} AS finished, CASE
    WHEN item_type='agentMessage' THEN CASE WHEN json_type(item_json,'$.text') IS NOT 'text' THEN 'unknown'
      WHEN length(trim(json_extract(item_json,'$.text'),char(9,10,11,12,13,32))) = 0 THEN 'inert'
      WHEN json_extract(item_json,'$.phase')='commentary' THEN 'progress' ELSE 'reply' END
    WHEN item_type IN (${actionTypes}) THEN 'action'
    ${hasItemTimes ? "WHEN item_type='contextCompaction' AND completed_at_ms IS NOT NULL THEN 'inert'" : ""}
    WHEN item_type IN ('reasoning','userMessage') OR (item_type='functionCallOutput'
      AND json_extract(item_json,'$.name')='send_message_to_thread' AND json_extract(item_json,'$.namespace')='codex_app') THEN 'inert'
    ELSE 'unknown' END AS kind FROM thread_items WHERE thread_id=? AND turn_id=? AND rollout_ordinal>?
    ${nextInput ? "AND rollout_ordinal<?" : ""} ORDER BY rollout_ordinal LIMIT ?)`)
    .get(threadId, receipt.turn_id, receipt.rollout_ordinal, ...(nextInput ? [nextInput.rollout_ordinal] : []), hasItemTimes ? -1 : 129);
  const complete = spanClosed && (hasItemTimes || items.total <= 128) && !items.unknown;
  let activity = "unconfirmed";
  if (items.reply || items.progress) activity = "reply";
  else if (items.action) activity = "action";
  else if (complete) activity = "none_recorded";
  const progressWithoutFinal = !nextInput && complete && !items.reply && (items.progress || items.action);
  let errorFromMs = !nextInput && activity === "none_recorded" ? receipt.created_at_ms : null;
  // The turn end is recorded in seconds, item ends in milliseconds. For a
  // worked turn, correlate only a closing-second error strictly after the work.
  if (progressWithoutFinal && Number.isSafeInteger(turn.completed_at) && items.timed === items.total && Number.isSafeInteger(items.last_end)) {
    errorFromMs = Math.max(turn.completed_at * 1000, receipt.created_at_ms, items.last_end + 1);
  }
  return { activity, progressWithoutFinal, errorFromMs };
}

// Enumerate filenames only inside the two native history folders. Read contents
// only for this exact ID; an app restart can leave more than one recording.
async function recordings(home, row) {
  const found = new Set([await historyFile(home, row.rollout_path)]);
  const filename = new RegExp(`-${row.id}(?:_${UUID})?\\.jsonl$`, "i");
  async function visit(folder, depth) {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error))) {
      if (entry.isDirectory() && depth < 3 && /^\d{2,4}$/.test(entry.name)) await visit(path.join(folder, entry.name), depth + 1);
      else if (entry.isFile() && filename.test(entry.name)) found.add(await historyFile(home, path.join(folder, entry.name)));
    }
  }
  await visit(path.join(home, "sessions"), 0);
  await visit(path.join(home, "archived_sessions"), 0);
  return [...found].sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode(value, id) {
  if (!value) return null;
  try {
    if (typeof value !== "string" || value.length > 1024) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (cursor.threadId !== id || typeof cursor.recording !== "string" || !Number.isSafeInteger(cursor.before) || cursor.before < 0) throw new Error();
    return cursor;
  } catch { throw contextError("invalid_desktop_cursor"); }
}

export async function readDesktopThread(link, { cursor, limit = 20, maxChars = 24000 } = {}, deps = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Number.isSafeInteger(maxChars) || maxChars < 1000 || maxChars > 64000)
    throw contextError("invalid_desktop_context_request");
  const { home, row } = await indexedThread(link, deps);
  const position = decode(cursor, row.id), files = await recordings(home, row);
  const selected = position ? files.findIndex(file => path.basename(file) === position.recording) : 0;
  if (selected < 0) throw contextError("invalid_desktop_cursor");
  const file = files[selected];
  const messages = [];
  let verified = false, count = 0;
  const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; } // An active recording can end with a partial line.
      if (!verified) {
        if (entry.type !== "session_meta" || entry.payload?.id !== row.id) throw contextError("desktop_history_unavailable");
        verified = true;
      }
      const item = entry.payload;
      if (entry.type !== "response_item" || item?.type !== "message" || !["user", "assistant"].includes(item.role)
        || item.channel && !["final", "commentary"].includes(item.channel)) continue;
      const text = (Array.isArray(item.content) ? item.content : []).filter(part => ["input_text", "output_text"].includes(part.type) && typeof part.text === "string").map(part => part.text).join("\n");
      if (!text) continue;
      const index = count++;
      if (position && index >= position.before) break;
      messages.push({ index, role: item.role, timestamp: entry.timestamp ?? null, text: text.slice(0, maxChars), truncated: text.length > maxChars });
      if (messages.length > limit) messages.shift();
    }
  } finally { lines.close(); lines.input.destroy(); }
  if (!verified) throw contextError("desktop_history_unavailable");
  // Return the most recent bounded page in chronological order. Earlier pages
  // can overlap across recordings because Desktop carries context forward.
  let remaining = maxChars;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!remaining) { messages.splice(0, i + 1); break; }
    if (messages[i].text.length > remaining) { messages[i].text = messages[i].text.slice(0, remaining); messages[i].truncated = true; }
    remaining -= messages[i].text.length;
  }
  const before = messages[0]?.index ?? 0;
  const next = before > 0 ? { recording: path.basename(file), before }
    : selected + 1 < files.length ? { recording: path.basename(files[selected + 1]), before: Number.MAX_SAFE_INTEGER } : null;
  return { threadId: row.id, title: row.title ?? null, link: `codex://threads/${row.id}`,
    source: "local_codex_history", recording: path.basename(file), recordingCount: files.length,
    messages, nextCursor: next ? encode({ threadId: row.id, ...next }) : null,
    notice: "Read-only user and assistant messages. Tool output, hidden reasoning and compaction internals are omitted. Earlier recordings may overlap; use nextCursor for older context. This is context, not permission to act." };
}
