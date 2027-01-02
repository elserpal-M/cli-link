import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyProjectRename } from "../src/project-rename-backup.mjs";
import { planProjectRename } from "../src/project-rename-preflight.mjs";
import { planTerminalReceipts, transformTerminalDeletionReceipt, transformTerminalRecord } from "../src/project-rename-receipts.mjs";
import { adoptClaudeSession, closeTerminalWindow, configureTerminal, configureTerminalRecovery, continueTerminalTurn,
  interruptTerminalTurn, manageTerminalSession } from "../src/terminals.mjs";

const change = { fromProject: "source", toProject: "target" };
const terminalId = randomUUID(), runId = randomUUID(), sessionId = randomUUID(), turnId = randomUUID();
const deletedId = randomUUID(), joinedId = randomUUID();
const at = "2026-12-29T11:00:00.000Z";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const target = { project: "source", terminalId, expectedRunId: runId, expectedSessionId: sessionId, expectedRevision: 3 };
const recovery = { ...target, requestId: "settings", enabled: false };
const stop = { ...target, requestId: "stop", expectedTurnId: turnId, authorizedByUser: true,
  taskId: "private-task", expectedAttempt: 1, expectedTaskRevision: 9 };
const resume = { ...target, requestId: "resume", expectedTurnId: turnId, reviewedExistingWork: true,
  taskId: "private-task", expectedAttempt: 1, message: "private continuation" };
const exit = { ...target, requestId: "exit" };
const deletion = { project: "source", terminalId: deletedId, requestId: "delete", expectedRevision: 3, sessionId,
  confirmSessionId: sessionId, expectedSessionVersion: "private-version", removeEmptyWindow: true, action: "delete" };
const turn = { source: "manual", runId, sessionId, turnId, taskId: "private-task", attempt: 1 };
const neutral = { id: "configure", runId, action: "configured", fingerprint: hash("neutral") };
const requests = [neutral,
  { id: recovery.requestId, runId, action: "recovery_configured", fingerprint: hash({ action: "recovery", ...recovery }) },
  { id: exit.requestId, runId, action: "close_window", fingerprint: hash(["quit_codex_window", "source", terminalId, 3, runId, sessionId]),
    windowExit: { sessionId, turnId, delivery: "sent", tab: "closed", requestedAt: at } },
  { id: stop.requestId, runId, action: "turn_interrupted", interruption: { ...turn, state: "confirmed", scope: "native_turn",
    background: { state: "none" }, controlId: randomUUID(), confirmation: "native_turn_aborted", requestedAt: at, observedAt: at },
    fingerprint: hash(["interrupt_turn", "source", terminalId, runId, sessionId, turnId, stop.taskId, 1, 9]) },
  { id: resume.requestId, runId, action: "turn_continued", continuation: { ...turn, state: "received", at,
    clientUserMessageId: randomUUID(), receivedTurnId: randomUUID(), receivedItemId: randomUUID() },
    fingerprint: hash(["continue_turn", "source", terminalId, runId, sessionId, turnId, resume.taskId, 1, resume.message]) },
];
const record = { schemaVersion: 1, project: "source", id: terminalId, status: "exited", agentType: "codex", revision: 7,
  history: [{ event: "cli_exited", runId, nativeSessionId: sessionId, at, exitCode: 0 }], runId, nativeSessionId: sessionId,
  title: "private source", createRequestId: "create", createFingerprint: hash("creation"), requests };
const removed = { requestId: deletion.requestId, fingerprint: hash({ action: "session", terminalId: deletedId,
  expectedRevision: 3, operation: "delete", expectedSessionVersion: deletion.expectedSessionVersion, sessionId,
  removeEmptyWindow: true }), terminal: { id: deletedId, project: "source", agentType: "codex", revision: 4,
  nativeSessionId: sessionId, status: "exited" } };
const transform = value => transformTerminalRecord(value, { ...change, terminalId });

test("a stopped session keeps its scoped handoff choice and project-neutral receipt after rename", () => {
  const choice = { id: "select-external", runId, action: "handoff_owner_configured", fingerprint: hash("session") };
  const original = { ...record, externalHandoffSessions: { [sessionId]: runId }, requests: [choice] };
  assert.deepEqual(transform(original), { ...original, project: "target" });
  for (const data of [{ externalHandoffSessions: { [sessionId]: "invalid" } }, { agentType: "claude" },
    { requests: [{ ...choice, extra: "private" }] }, { requests: [{ ...choice, runId: null }] }]) {
    assert.throws(() => transform({ ...original, ...data }), { code: "invalid_terminal_request_receipt" });
  }
});

async function fixture() {
  const temp = await mkdtemp(path.join(os.tmpdir(), "rename-receipts-"));
  const root = path.join(temp, "data"), backupRoot = path.join(temp, "snapshots");
  const folder = project => path.join(root, ".runtime/terminals", project);
  const file = (name, project = "source") => path.join(folder(project), name);
  await mkdir(backupRoot);
  await mkdir(folder("source"), { recursive: true });
  const write = (name, value) => writeFile(file(name), JSON.stringify(value, null, 2) + "\r\n");
  const read = async (name, project) => JSON.parse(await readFile(file(name, project), "utf8"));
  const plan = () => planTerminalReceipts(root, change);
  return { root, backupRoot, folder, file, write, read, plan };
}

const liveName = `${terminalId}.json`, deletedName = `${deletedId}.deleted`;

test("planning is read-only, redacts the inventory and preserves unrelated projects byte for byte", async () => {
  const f = await fixture();
  await f.write(liveName, record);
  await f.write(deletedName, removed);
  await writeFile(f.file(".cli-link-recovery.sqlite"), "");
  await mkdir(f.folder("other"));
  const other = Buffer.from('{  "project":"other", "opaque":"source"  }\r\n');
  await writeFile(f.file(liveName, "other"), other);
  const before = await readFile(f.file(liveName)), deletedBefore = await readFile(f.file(deletedName));
  const plan = await f.plan();
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.receiptCounts, { terminalRequests: requests.length, terminalDeletions: 1 });
  assert.equal(plan.rewrites.length, 2);
  assert.doesNotMatch(JSON.stringify(plan), /private|[a-f0-9]{64}|[a-f0-9]{8}-/);
  assert.deepEqual(await readFile(f.file(liveName)), before);
  assert.deepEqual(await readFile(f.file(deletedName)), deletedBefore);
  assert.deepEqual(await readdir(f.backupRoot), []);
  await applyProjectRename(f.root, plan, f);
  await assert.rejects(mkdir(path.join(f.root, "source"), { recursive: true }));
  assert.deepEqual(await readFile(f.file(liveName, "other")), other);
  const moved = await f.read(liveName, "target");
  assert.deepEqual(moved, { ...record, project: "target", requests: requests.map((row, index) =>
    index === 0 ? row : { ...row, fingerprintProject: "source" }) });
  assert.deepEqual(await f.read(deletedName, "target"), { ...removed, terminal: { ...removed.terminal, project: "target" } });
  assert.deepEqual(await readFile(f.file(".cli-link-recovery.sqlite", "target")), Buffer.alloc(0));
});

test("the actual terminal services replay only identical inputs after two renames, with no native effects", async () => {
  const f = await fixture();
  const adoption = { project: "source", terminalId: joinedId, sessionId, confirmSessionId: sessionId,
    sourceDirectory: f.root, sourceProcessIds: [99], confirmedStopped: true, requestId: "join", expectedSessionVersion: "version" };
  await f.write(`${joinedId}.json`, { ...record, id: joinedId, agentType: "claude", runId: null, status: "created", history: [],
    requests: [{ id: "join", action: "session_joined", runId: null, fingerprint: hash({ action: "adopt-session", ...adoption }) }] });
  await f.write(liveName, record);
  await f.write(deletedName, removed);
  await applyProjectRename(f.root, await f.plan(), f);
  const next = await planTerminalReceipts(f.root, { fromProject: "target", toProject: "final" });
  await applyProjectRename(f.root, next, f);
  const saved = await f.read(liveName, "final");
  assert.deepEqual(saved.requests, transform(record).requests);
  const retry = [
    [closeTerminalWindow, exit, { expectedRevision: 10 }],
    [interruptTerminalTurn, stop, { expectedAttempt: 2 }],
    [continueTerminalTurn, resume, { message: "different" }],
    [configureTerminalRecovery, recovery, { enabled: true }],
    [adoptClaudeSession, adoption, { expectedSessionVersion: "changed" }],
    [manageTerminalSession, deletion, { expectedSessionVersion: "changed" }],
  ];
  for (const [operation, input, other] of retry) {
    const run = fields => operation(f.root, { ...input, project: "final", ...fields }, {}, { receiptOnly: true });
    const replay = await run({});
    assert.equal(replay.duplicate, true, operation.name);
    assert.equal(replay.project ?? replay.terminal.project, "final");
    await assert.rejects(run(other), { code: "request_conflict" });
  }
  assert.deepEqual(await f.read(liveName, "final"), saved);
});

test("removing a never-started window survives offline rename and only replays the original request", async () => {
  const f = await fixture();
  const input = { project: "source", terminalId, requestId: "remove-before-start", action: "remove_window", expectedRevision: 7 };
  await f.write(liveName, { ...record, status: "created", nativeSessionId: null, runId: null, agentId: "empty-terminal",
    cwd: f.root, requests: [], history: [] });
  const deps = { isAlive: () => false, readProcessStartTimes: async () => [], readActivity: async () => null,
    runHistoryProcess: () => assert.fail("unexpected native command") };
  const removedWindow = await manageTerminalSession(f.root, input, deps);
  assert.equal(removedWindow.action, "window_removed");
  const receipt = await f.read(terminalId + ".deleted");
  assert.equal(receipt.terminal.nativeSessionId, null);
  assert.equal(receipt.fingerprint, hash({ action: "session", terminalId, expectedRevision: 7, operation: "remove_window" }));
  const plan = await planProjectRename(f.root, change);
  assert.deepEqual(plan.blockers, []);
  await applyProjectRename(f.root, plan, f);
  const replay = await manageTerminalSession(f.root, { ...input, project: "target" }, deps);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.terminal.project, "target");
  await assert.rejects(manageTerminalSession(f.root, { ...input, project: "target", expectedRevision: 8 }, deps),
    { code: "request_conflict" });
});

test("a final retained sibling decision survives, while multi-session deletion reservations block migration", () => {
  const saved = { ...neutral, action: "session_deleted", nativeSessionId: sessionId,
    recoveryClosed: true, windowRemoved: false, windowKeptReason: "owned_sessions" };
  assert.deepEqual(transform({ ...record, requests: [saved] }).requests, [saved]);
  assert.throws(() => transform({ ...record, requests: [{ ...saved, windowSessions: [] }] }),
    { code: "active_terminal_request_receipt" });
});

test("completed neutral actions retain their hashes and cloned nested data; negative receipts are final", () => {
  const input = { ...record, requests: [neutral,
    { ...neutral, id: "a", action: "session_deleted", nativeSessionId: sessionId, recoveryClosed: true, windowRemoved: false },
    { ...neutral, id: "b", action: "native_contact_enabled", contact: { enabled: true, state: "completed" } },
    { ...neutral, id: "c", action: "compaction_change_requested" },
    { ...neutral, id: "d", action: "initial_task_requested" },
    { ...requests[4], continuation: { ...turn, at, state: "not_sent" } }],
    compactionChange: { runId, requestId: "c", state: "applied" }, initialTask: { runId, requestId: "d", state: "failed" } };
  const copy = transform(input);
  assert.deepEqual(copy.requests.slice(0, -1), input.requests.slice(0, -1));
  copy.requests[2].contact.enabled = false;
  assert.equal(input.requests[2].contact.enabled, true);
  assert.equal(input.requests.at(-1).fingerprintProject, undefined);
});

test("running, ambiguous and partially completed reservations block even in an exited terminal", () => {
  for (const patch of [{ status: "running" }, { status: "launch_unknown" }, { lastError: "termination_unconfirmed" },
    { manualStop: { hold: true } }, { codexRecovery: { lastAttempt: { state: "unconfirmed" } } }])
    assert.throws(() => transform({ ...record, ...patch }), { code: "active_project_terminal" });
  for (const patch of [{ sessionRecovery: { state: "ready" } }, { initialTask: { state: "queued" } },
    { compactionChange: { state: "unconfirmed" } }, { history: [] }])
    assert.throws(() => transform({ ...record, ...patch }), { code: "active_terminal_request_receipt" });
  for (const row of [
    ...["session_pending", "desktop_queue_unconfirmed", "launch_requested", "initial_task_requested"].map(action => ({ ...neutral, action })),
    { ...neutral, action: "session_archived", nativeSessionId: sessionId },
    { ...neutral, action: "native_contact_pending", contact: { state: "pending", enabled: false } },
    { ...requests[2], windowExit: { ...requests[2].windowExit, delivery: "unconfirmed" } },
    { ...requests[3], interruption: { ...requests[3].interruption, state: "unconfirmed" } },
    ...["pending", "queued", "unconfirmed"].map(state => ({ ...requests[4], continuation: { ...turn, state } })),
  ]) assert.throws(() => transform({ ...record, requests: [row] }), { code: "active_terminal_request_receipt" });
});

test("malformed identity, provenance, unknown fields, inconsistent associations and duplicate IDs fail closed", () => {
  for (const patch of [{ project: "other" }, { schemaVersion: 2 }, { revision: 0 }, { id: randomUUID() }, { agentType: "new" },
    { requests: {} }, { runId: "invalid" }, { status: "unknown" }, { createFingerprint: undefined }, { requests: [neutral, neutral] }])
    assert.throws(() => transform({ ...record, ...patch }), { code: "invalid_terminal_request_receipt" });
  for (const row of [{ ...neutral, id: "../escape" }, { ...neutral, fingerprint: "bad" }, { ...neutral, state: "pending" },
    { ...neutral, project: "other" }, { ...requests[1], fingerprintProject: "../outside" }, { ...requests[2], windowExit: null },
    { ...requests[3], runId: randomUUID() }, { ...requests[4], continuation: { ...turn, state: "received" } }])
    assert.throws(() => transform({ ...record, requests: [row] }), { code: "invalid_terminal_request_receipt" });
  assert.throws(() => transform({ ...record, requests: [{ ...neutral, action: "future_action" }] }),
    { code: "unsupported_terminal_request_receipt" });
  const moveDeleted = receipt => transformTerminalDeletionReceipt(receipt, { ...change, terminalId: deletedId });
  for (const patch of [{ fingerprint: "bad" }, { requestId: null }, { state: "pending" }, { terminal: null },
    ...[{ project: "other" }, { id: terminalId }, { nativeSessionId: null }].map(row => ({ terminal: { ...removed.terminal, ...row } }))])
    assert.throws(() => moveDeleted({ ...removed, ...patch }), { code: "invalid_terminal_deletion_receipt" });
  assert.throws(() => moveDeleted({ ...removed, terminal: { ...removed.terminal, status: "running" } }),
    { code: "unsettled_terminal_deletion_receipt" });
});

test("bad UTF-8, truncated JSON, unknown files and locks suppress the whole plan without leaking contents", async () => {
  const f = await fixture();
  await f.write(liveName, record);
  await writeFile(f.file(deletedName), '{"requestId":"private');
  await writeFile(f.file(`${randomUUID()}.json`), Buffer.from([0xfd]));
  await f.write("private.tmp", {});
  await mkdir(f.file(".lock"));
  await mkdir(f.folder(".session-lifecycle.lock"));
  const plan = await f.plan();
  assert.deepEqual(plan.directories, []);
  assert.deepEqual(plan.rewrites, []);
  assert.doesNotMatch(JSON.stringify(plan), /private|[a-f0-9]{8}-/);
  for (const code of ["invalid_terminal_request_receipt", "invalid_terminal_deletion_receipt", "unsupported_project_data", "project_write_lock_present"])
    assert.ok(plan.blockers.some(row => row.code === code), code);
  assert.equal(plan.blockers.filter(row => row.code === "project_write_lock_present").length, 2);
  await assert.rejects(applyProjectRename(f.root, plan, f), { code: "invalid_project_rename_plan" });
  assert.deepEqual(await readdir(f.backupRoot), []);
});

test("dual live/deleted identities, target aliases, mixed projects and links are not migratable", async () => {
  const f = await fixture();
  await f.write(liveName, record);
  await f.write(terminalId + ".deleted", { ...removed, terminal: { ...removed.terminal, id: terminalId } });
  await f.write(deletedName, { ...removed, terminal: { ...removed.terminal, project: "other" } });
  await mkdir(f.folder("TARGET"));
  await link(f.file(liveName), f.file("linked"));
  await symlink(f.backupRoot, f.file(randomUUID() + ".json"), "junction");
  const plan = await f.plan();
  for (const code of ["unsafe_project_path", "target_project_exists", "invalid_terminal_deletion_receipt"])
    assert.ok(plan.blockers.some(row => row.code === code), code);
  assert.deepEqual(plan.rewrites, []);
  const clean = await fixture();
  await clean.write(liveName, record);
  await clean.write(terminalId + ".deleted", { ...removed, terminal: { ...removed.terminal, id: terminalId } });
  assert.equal((await clean.plan()).blockers[0].code, "conflicting_terminal_receipts");
  await assert.rejects(planTerminalReceipts(f.root, { ...change, fromProject: "../escape" }), { code: "invalid_project_rename" });
});

test("escaped duplicate keys and stale receipt sets cannot be published", async () => {
  const f = await fixture();
  await writeFile(f.file(liveName), '{"pro\\u006aect":"other",' + JSON.stringify(record).slice(1));
  assert.deepEqual((await f.plan()).blockers, [{ code: "invalid_terminal_request_receipt", location: ".runtime/terminals/source" }]);
  await f.write(liveName, record);
  const plan = await f.plan();
  await f.write(deletedName, removed);
  await assert.rejects(applyProjectRename(f.root, plan, f), { code: "project_rename_source_changed" });
  const fresh = await f.plan();
  await mkdir(f.folder(".session-lifecycle.lock"));
  await assert.rejects(applyProjectRename(f.root, fresh, f), { code: "project_write_lock_present" });
  assert.deepEqual(await readdir(f.backupRoot), []);
  assert.deepEqual(await f.read(liveName), record);
});

test("the project-neutral recovery API still compares its original configure hash", async () => {
  const f = await fixture();
  const input = { project: "target", terminalId, expectedRevision: 3, recover: false, requestId: "settings" };
  const fingerprint = hash({ action: "configure", terminalId, expectedRevision: 3, recover: false });
  const saved = { ...record, homeDirectory: path.join(f.root, "homes/terminals", terminalId), installationRoot: f.root,
    cwd: f.root, nativeSessionId: null, requests: [{ id: input.requestId, runId, action: "recovery_configured", fingerprint }] };
  await f.write(liveName, saved);
  await applyProjectRename(f.root, await f.plan(), f);
  const deps = { codexQueueAvailable: false, readActivity: async () => null, baseEnv: { USERPROFILE: f.root } };
  const replay = await configureTerminal(f.root, input, deps);
  assert.equal(replay.duplicate, true);
  await assert.rejects(configureTerminal(f.root, { ...input, recover: true }, deps), { code: "request_conflict" });
  await assert.rejects(configureTerminalRecovery(f.root, { ...recovery, project: "target" }, deps, { receiptOnly: true }),
    { code: "request_conflict" });
});

test("terminal-only rollback releases the extra old workflow slot and all moved directory guards", async () => {
  const f = await fixture();
  await f.write(liveName, record);
  const original = await readFile(f.file(liveName));
  await assert.rejects(applyProjectRename(f.root, await f.plan(), { backupRoot: f.backupRoot, afterStep({ kind }) {
    if (kind === "rewrite") throw new Error("simulated");
  } }), { rolledBack: true });
  assert.deepEqual(await readdir(f.root), [".runtime"]);
  assert.deepEqual(await readdir(path.join(f.root, ".runtime")), ["terminals"]);
  assert.deepEqual(await readFile(f.file(liveName)), original);
});
