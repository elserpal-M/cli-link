import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DIAGNOSTIC_FILE_LIMIT } from "../src/channel-diagnostics-storage.mjs";
import { inspectProjectStorage, preflightProjectRename } from "../src/project-rename-preflight.mjs";

const rename = { fromProject: "source", toProject: "target" };
const threadId = "11111111-1111-4111-8111-111111111111";
const terminalId = "22222222-2222-4222-8222-222222222222";
const recoveryDatabase = ".cli-link-recovery.sqlite";
const diagnosticRunId = "33333333-3333-4333-8333-333333333333";
const diagnostics = { schemaVersion: 1, project: "source", terminalId, runId: diagnosticRunId, client: "codex-cli",
  state: "stopped", inflight: 0, records: [{ label: "Private diagnostics" }] };
const schedule = {
  schemaVersion: 1, id: "schedule-private-id", project: "source", requestId: "private-request",
  title: "Private title", scheduledAt: "2026-12-29T12:00:00.000Z", fromAgentId: "private-from",
  fingerprint: "a".repeat(64), status: "sent", revision: 3,
  createdAt: "2026-12-29T11:00:00.000Z", updatedAt: "2026-12-29T12:00:00.000Z",
  terminalId, action: { type: "message", terminalId, nativeSessionId: threadId, body: "Private message" },
};
const desktop = {
  schemaVersion: 1, project: "source", taskId: "private-task", agentId: "private-agent", fingerprint: "b".repeat(64),
  threadId, messageId: "private-message", state: "dispatched",
};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-rename-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const folder = name => mkdir(file(name), { recursive: true });
  const write = async (name, value) => {
    await mkdir(path.dirname(file(name)), { recursive: true });
    await writeFile(file(name), JSON.stringify(value));
  };
  const tree = async relative => {
    const list = [];
    for (const entry of await readdir(file(relative), { withFileTypes: true })) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) list.push([name, ...await tree(name)]);
      else list.push([name, await readFile(file(name), "utf8")]);
    }
    return list;
  };
  return { root, file, folder, write, tree: () => tree(""), run: () => preflightProjectRename(root, rename) };
}
const at = "2026-12-29T11:00:00.000Z";
const workflowRow = value => ({ schemaVersion: 1, project: "source", ...value });
const agent = workflowRow({ agentId: "private-agent", runtime: "desktop", agentType: "codex", status: "available",
  revision: 1, registeredAt: at, lastSeenAt: at });
const task = (extra = {}) => workflowRow({ id: "private-task", workflowId: "private-task", kind: "implementation",
  title: "Private title", goal: "Private goal", status: "completed", createdAt: at, updatedAt: at, revision: 1, ...extra });
const message = workflowRow({ id: "private-message", taskId: "private-task", fromAgentId: "other-agent",
  toAgentId: "private-agent", kind: "status", body: "Private message", status: "unread", createdAt: at });
const packet = workflowRow({ id: "20261229110000000-33333333-3333-4333-8333-333333333333", kind: "implementation_result",
  title: "Private report", body: "Private result", sender: "codex", createdAt: at, metadata: { taskId: "private-task" } });
const workflow = (tasks = [], extra = {}) => ({ schemaVersion: 2, revision: 1, agents: [agent], packets: [packet],
  messages: [message], tasks, ...extra });
const hasBlocker = (result, code, location) => result.blockers.some(row => row.code === code && row.location === location);

test("preflight inventories real project and shared shapes without saving or returning private data", async t => {
  const f = await fixture(t);
  await f.write("source/workflow-state.json", workflow([task({ continuationRequests: [{ requestId: "private-retry",
    payload: { project: "source", taskId: "private-task", expectedRevision: 2, targetAgentId: "private-agent",
      expectedAgentRevision: 1, body: "Private continuation", allowAdditionalAttempt: false }, taskRevision: 3,
  }] })]));
  await f.write(".runtime/desktop-creations/source/private-task.json", desktop);
  await f.write(".runtime/scheduled-sends/source/records.json", [schedule]);
  await f.write(".runtime/desktop-wake/.targets/" + threadId + ".json", { schemaVersion: 1, project: "source", agentId: "private-agent" });
  await f.write(".runtime/panel-state.json", { schemaVersion: 1, revision: 4,
    work: { sortMode: "manual", items: { "task:source:private-task": { archived: true } }, order: ["task:source:private-task"] },
    terminals: { sortMode: "recent", items: {}, order: [] } });
  await f.write(".runtime/channel-diagnostics/cli/source/" + terminalId + ".json", diagnostics);
  await f.write("unrelated/workflow-state.json", "malformed and ignored");
  await f.write(".runtime/antigravity-app/chats/ignored.json", "malformed and ignored");
  const original = await f.tree();
  const result = await f.run();
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.directories, [
    { kind: "workflow", from: "source", to: "target" },
    { kind: "scheduledSends", from: ".runtime/scheduled-sends/source", to: ".runtime/scheduled-sends/target" },
    { kind: "desktopCreations", from: ".runtime/desktop-creations/source", to: ".runtime/desktop-creations/target" },
    { kind: "cliDiagnostics", from: ".runtime/channel-diagnostics/cli/source", to: ".runtime/channel-diagnostics/cli/target" },
  ]);
  assert.deepEqual(result.receiptCounts, { desktopCreations: 1, scheduledSends: 1, terminalRequests: 0, terminalDeletions: 0 });
  assert.deepEqual(result.shared, [
    { location: ".runtime/desktop-wake/.targets", count: 1 },
    { location: ".runtime/panel-state.json", count: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /Private|private-|11111111|22222222|[ab]{64}/);
  assert.deepEqual(await f.tree(), original);
});

test("preflight detects conflicting destinations, unsupported storage, and interrupted receipt compatibility", async t => {
  const f = await fixture(t);
  await f.folder("source");
  await f.folder("TARGET");
  await f.folder(".runtime/future-feature/source");
  await f.folder(".runtime/channel-diagnostics/future-feature/source");
  await f.write(".runtime/desktop-creations/source/private-task.json", { ...desktop, state: "awaiting_connection" });
  await f.write(".runtime/scheduled-sends/source/records.json", [{ ...schedule, status: "dispatching" }]);
  await f.write(".runtime/antigravity-app/creations/source/private-task.json", { project: "source" });
  await f.write(".runtime/antigravity-app/creations/.native/" + threadId + ".json", { project: "source" });
  await f.write(".runtime/conversation-operations/private-request.json", { items: [{ target: { project: "source" } }] });
  await f.write(".runtime/project-migrations/previous-to-source-112233/receipt.json", { status: "prepared" });
  await f.write(".runtime/project-migrations/unrelated-to-other-112233/receipt.json", "not read");
  await f.write(".runtime/desktop-wake/.targets/" + threadId + ".json", { schemaVersion: 1, project: "target", agentId: "private-agent" });
  const result = await f.run();
  for (const [code, location] of [
    ["target_project_exists", "target"],
    ["target_project_exists", ".runtime/desktop-wake/.targets"],
    ["unsupported_project_data", ".runtime/future-feature"],
    ["unsupported_project_data", ".runtime/channel-diagnostics/future-feature"],
    ["invalid_project_state", ".runtime/antigravity-app/creations/source"],
    ["invalid_project_state", ".runtime/antigravity-app/creations/.native"],
    ["invalid_project_state", ".runtime/conversation-operations"],
    ["unresolved_project_migration", ".runtime/project-migrations"],
    ["unsupported_desktop_creation_state", ".runtime/desktop-creations/source"],
    ["unsupported_scheduled_send_state", ".runtime/scheduled-sends/source"],
  ]) assert.equal(hasBlocker(result, code, location), true, location);
  assert.deepEqual(result.receiptCounts, { desktopCreations: 0, scheduledSends: 0, terminalRequests: 0, terminalDeletions: 0 });
});

test("preflight recognizes persisted task and terminal activity and repository lock variants without changing them", async t => {
  const f = await fixture(t);
  await f.write("source/workflow-state.json", workflow([task({ status: "in_progress" })],
    { workDeletions: [{ state: "cleanup_pending" }] }));
  await f.folder("source/.workflow.lock");
  await f.folder(".runtime/desktop-creations/source/private-task.json.lock");
  await f.folder(".runtime/desktop-wake/.targets/" + threadId + ".json.lock");
  await f.folder(".runtime/terminals/.session-lifecycle.lock");
  await f.folder(".runtime/terminals/source/" + terminalId + ".recovery.lock");
  await f.write(".runtime/terminals/source/" + terminalId + ".json", {
    id: terminalId, project: "source", status: "exited", sessionRecovery: { state: "starting" },
    requests: [{ id: "private-request", action: "turn_continued", fingerprint: "c".repeat(64) }],
  });
  await f.write(".runtime/desktop-wake/source/window.json", { project: "source", deliveries: { event: { state: "sending" } } });
  const original = await f.tree();
  const result = await f.run();
  for (const location of ["source", ".runtime/desktop-creations/source", ".runtime/desktop-wake/.targets", ".runtime/terminals", ".runtime/terminals/source"])
    assert.equal(hasBlocker(result, "project_write_lock_present", location), true, location);
  assert.equal(hasBlocker(result, "active_project_task", "source"), true);
  assert.equal(hasBlocker(result, "active_project_terminal", ".runtime/terminals/source"), true);
  assert.equal(hasBlocker(result, "invalid_terminal_request_receipt", ".runtime/terminals/source"), true);
  assert.equal(hasBlocker(result, "active_desktop_delivery", ".runtime/desktop-wake/source"), true);
  assert.equal(hasBlocker(result, "unsupported_work_deletion_receipts", "source"), true);
  assert.deepEqual(await f.tree(), original);
});

test("global writers, retained leases and unknown process exits block even without a running task", async t => {
  const f = await fixture(t);
  await f.folder(".coordinator.lock");
  await f.folder(".runtime/terminals/.session-lifecycle.lock");
  await f.write("source/workflow-state.json", workflow([task({ status: "cancelled", run: { workerPid: 18 } })]));
  const result = await f.run();
  for (const location of [".coordinator.lock", ".runtime/terminals"])
    assert.ok(hasBlocker(result, "project_write_lock_present", location));
  assert.ok(hasBlocker(result, "active_project_task", "source"));
  for (const row of [{ status: "launch_unknown" }, { status: "error", lastError: "termination_unconfirmed" }]) {
    await f.write(".runtime/terminals/source/" + terminalId + ".json", { project: "source", ...row });
    assert.ok(hasBlocker(await f.run(), "active_project_terminal", ".runtime/terminals/source"));
  }
});

test("shared case aliases and unsettled Desktop recovery or delivery stop preflight", async t => {
  const f = await fixture(t);
  const wake = ".runtime/desktop-wake";
  await f.write(wake + "/.targets/" + threadId + ".json", { schemaVersion: 1, project: "TARGET", agentId: "private-agent" });
  await f.write(".runtime/panel-state.json", { schemaVersion: 1, revision: 1,
    work: { sortMode: "manual", items: {}, order: ["task:SOURCE:old"] }, terminals: { sortMode: "recent", items: {}, order: [] } });
  for (const value of [{ recovery: { lastAttempt: { state: "sending" } } },
    { recovery: { lastAttempt: { state: "uncertain" } } }, { deliveries: { message: { state: "uncertain" } } }]) {
    await f.write(wake + "/source/window.json", { project: "source", ...value });
    const result = await f.run();
    assert.equal(hasBlocker(result, "target_project_exists", wake + "/.targets"), true);
    assert.equal(hasBlocker(result, "project_name_case_conflict", ".runtime/panel-state.json"), true);
    assert.equal(hasBlocker(result, "active_desktop_delivery", wake + "/source"), true);
  }
});

test("preflight reads source legacy work and does not traverse a junction", async t => {
  const f = await fixture(t);
  await f.write("source/tasks/private-task.json", task({ status: "in_progress" }));
  await f.write("elsewhere/records.json", "must not parse");
  await f.folder(".runtime/scheduled-sends");
  await symlink(f.file("elsewhere"), f.file(".runtime/scheduled-sends/source"), "junction");
  const result = await f.run();
  assert.equal(hasBlocker(result, "active_project_task", "source"), true);
  assert.equal(hasBlocker(result, "unsafe_project_path", ".runtime/scheduled-sends/source"), true);
  assert.equal(hasBlocker(result, "invalid_project_state", ".runtime/scheduled-sends/source"), false);
  assert.deepEqual(result.directories.map(row => row.kind), ["workflow"]);
});

test("preflight validates complete source snapshots and keeps private identities out of blockers", async t => {
  const f = await fixture(t);
  const file = "source/workflow-state.json";
  for (const [state, code] of [
    [null, "invalid_project_state"],
    [workflow([task()], { agents: [{ ...agent, project: "SOURCE" }] }), "project_name_case_conflict"],
    [workflow([task()], { messages: [{ ...message, project: "target" }] }), "target_project_exists"],
    [workflow([task()], { packets: [{ ...packet, project: "different" }] }), "invalid_project_state"],
    [workflow([task({ continuationRequests: [{ requestId: "private-retry", payload: { project: "SOURCE", taskId: "private-task" } }] })]),
      "project_name_case_conflict"],
  ]) {
    await f.write(file, state);
    const original = await f.tree();
    const result = await f.run();
    assert.ok(hasBlocker(result, code, "source"));
    assert.doesNotMatch(JSON.stringify(result), /Private|private-/);
    assert.deepEqual(await f.tree(), original);
  }
});

test("legacy work requires exact filenames and projects, and packets remain visible beside a snapshot", async t => {
  const f = await fixture(t);
  await f.write("source/project-state.md", "Private notes for source");
  await f.write("source/agents/private-agent.json", agent);
  await f.write("source/tasks/private-task.json", task());
  await f.write("source/messages/private-message.json", message);
  const packetFile = "source/packets/" + packet.id + ".json";
  await f.write(packetFile, packet);
  const original = await f.tree();
  assert.deepEqual((await f.run()).blockers, []);
  assert.deepEqual(await f.tree(), original);

  await f.write("source/messages/private-message.json", { ...message, id: "different" });
  assert.ok(hasBlocker(await f.run(), "invalid_project_state", "source/messages"));
  await f.write("source/workflow-state.json", workflow([task()], { packets: [] }));
  assert.deepEqual((await f.run()).blockers, []);

  await f.write(packetFile, { ...packet, project: "target" });
  assert.ok(hasBlocker(await f.run(), "target_project_exists", "source"));
  await f.write("source/unknown.data", "Private unknown data");
  await f.write("source/packets/unrecognized/record.txt", "Private unknown data");
  const unknown = await f.run();
  assert.ok(hasBlocker(unknown, "unsupported_project_data", "source"));
  assert.ok(hasBlocker(unknown, "unsupported_project_data", "source/packets"));
  assert.doesNotMatch(JSON.stringify(unknown), /Private|private-|unrecognized|unknown\.data/);
});

test("CLI diagnostics preflight accepts past runs and excludes independent Desktop and other projects", async t => {
  const f = await fixture(t), base = ".runtime/channel-diagnostics", fileName = terminalId + ".json";
  await f.write(`${base}/cli/desktop/${fileName}`, { ...diagnostics, project: "desktop" });
  await f.write(`${base}/cli/unrelated/${fileName}`, { ...diagnostics, project: "target", state: "running" });
  await f.write(`${base}/desktop/${terminalId}.json`, { ...diagnostics, project: "desktop", client: "codex-desktop",
    terminalId: undefined, serviceId: terminalId, state: "running" });
  const original = await f.tree();
  const result = await preflightProjectRename(f.root, { ...rename, fromProject: "desktop" });
  assert.deepEqual(result.blockers, []);
  assert.deepEqual(result.directories, [{ kind: "cliDiagnostics", from: `${base}/cli/desktop`, to: `${base}/cli/target` }]);
  assert.doesNotMatch(JSON.stringify(result), /Private|22222222|33333333/);
  assert.deepEqual(await f.tree(), original);
});

test("CLI diagnostics preflight checks service activity and matches the saved window client", async t => {
  const f = await fixture(t), location = ".runtime/channel-diagnostics/cli/source", fileName = terminalId + ".json";
  await f.write(".runtime/terminals/source/" + fileName,
    { schemaVersion: 1, project: "source", id: terminalId, status: "exited", agentType: "claude", runId: threadId,
      revision: 1, history: [], requests: [] });
  for (const [extra, code] of [
    [{ client: "claude", state: "running" }, "active_cli_diagnostics"],
    [{ client: "claude", inflight: 1 }, "active_cli_diagnostics"],
    [{ client: "claude", state: "unknown" }, "invalid_project_state"],
    [{ client: "codex-cli" }, "invalid_project_state"],
    [{ client: "claude", terminalId: threadId }, "invalid_project_state"],
    [{ client: "claude", project: "TARGET" }, "target_project_exists"],
  ]) {
    await f.write(`${location}/${fileName}`, { ...diagnostics, ...extra });
    const before = await f.tree();
    const result = await f.run();
    assert.ok(hasBlocker(result, code, location), code);
    assert.doesNotMatch(JSON.stringify(result), /Private|22222222|33333333/);
    assert.deepEqual(await f.tree(), before);
  }
  await f.write(`${location}/${fileName}`, { ...diagnostics, client: "claude" });
  assert.deepEqual((await f.run()).blockers, []);
});

test("CLI diagnostics preflight blocks locks, excess data, unrecognized entries and directory links", async t => {
  const f = await fixture(t), location = ".runtime/channel-diagnostics/cli/source", fileName = terminalId + ".json";
  await f.write(`${location}/${fileName}`, { ...diagnostics, oversized: "x".repeat(DIAGNOSTIC_FILE_LIMIT) });
  await f.folder(`${location}/${fileName}.lock`);
  await f.folder(`${location}/unrecognized`);
  await f.folder("elsewhere");
  await symlink(f.file("elsewhere"), f.file(`${location}/${diagnosticRunId}.json`), "junction");
  const result = await f.run();
  for (const code of ["project_write_lock_present", "invalid_project_state", "unsupported_project_data", "unsafe_project_path"])
    assert.ok(hasBlocker(result, code, location), code);
});

test("empty recovery bases remain untouched in source and shared lock directories", async t => {
  const f = await fixture(t);
  for (const location of ["", "source", ".runtime/terminals", ".runtime/terminals/source", ".runtime/scheduled-sends/source",
    ".runtime/channel-diagnostics/cli/source", ".runtime", ".runtime/desktop-wake/.targets", ".runtime/conversation-operations"]) {
    await f.folder(location);
    await writeFile(f.file(path.join(location, recoveryDatabase)), "");
  }
  await f.folder("source-neighbor/.workflow.lock");
  await f.write(`source-neighbor/${recoveryDatabase}-wal`, "unrelated recovery sidecar");
  await f.folder(".runtime/terminals/target-neighbor/.lock");
  await f.folder(".runtime/terminals/source.lock");
  const before = await f.tree();
  assert.deepEqual((await f.run()).blockers, []);
  assert.deepEqual(await f.tree(), before);

  await f.folder(".runtime/terminals/target");
  await f.folder("source/.workflow.lock/.recovery");
  const blocked = await f.run();
  assert.ok(hasBlocker(blocked, "target_project_exists", ".runtime/terminals/target"));
  assert.ok(hasBlocker(blocked, "project_write_lock_present", "source"));
});

test("preflight blocks unopened recovery sidecars, unexpected names and nonempty bases", async t => {
  const f = await fixture(t), shared = ".runtime/conversation-operations";
  await f.write(`source/${recoveryDatabase}`, "Private state");
  await f.folder(shared);
  for (const name of [`${recoveryDatabase}-journal`, `${recoveryDatabase}-wal`, `${recoveryDatabase}-shm`,
    `${recoveryDatabase}-extra.json`, recoveryDatabase.toUpperCase()]) {
    const file = f.file(`${shared}/${name}`);
    await writeFile(file, "");
    const before = await f.tree();
    const result = await f.run();
    assert.ok(hasBlocker(result, "unsupported_project_data", "source"));
    assert.ok(hasBlocker(result, "unsupported_project_data", shared));
    assert.equal(hasBlocker(result, "invalid_project_state", shared), false);
    assert.doesNotMatch(JSON.stringify(result), /Private state|cli-link-recovery/i);
    assert.deepEqual(await f.tree(), before);
    await rm(file);
  }
});

test("preflight rejects linked recovery bases and reports detached locks separately", async t => {
  const f = await fixture(t), shared = ".runtime/desktop-wake/.targets";
  await f.folder("source");
  await f.folder(shared);
  await f.folder("elsewhere");
  await writeFile(f.file("elsewhere/file"), "");
  await link(f.file("elsewhere/file"), f.file(`source/${recoveryDatabase}`));
  await symlink(f.file("elsewhere"), f.file(`${shared}/${recoveryDatabase}`), "junction");
  await f.folder(".coordinator.lock.release-" + threadId);
  await f.folder("source/.workflow.lock.release-" + terminalId);
  const result = await f.run();
  for (const location of ["source", shared]) assert.ok(hasBlocker(result, "unsafe_project_path", location));
  for (const location of ["source", ".coordinator.lock"]) {
    assert.ok(hasBlocker(result, "project_lock_cleanup_pending", location));
    assert.equal(hasBlocker(result, "project_write_lock_present", location), false);
  }
});

test("preflight fails closed for unsafe names, case aliases, missing source and unreadable record shape", async t => {
  const f = await fixture(t);
  await assert.rejects(preflightProjectRename(f.root, { ...rename, toProject: "SOURCE" }), { code: "invalid_project_rename" });
  await assert.rejects(preflightProjectRename(f.root, { ...rename, toProject: "../escape" }), { code: "invalid_project_rename" });
  await assert.rejects(preflightProjectRename(f.root, { ...rename, toProject: "COM1" }), { code: "invalid_project_rename" });
  await f.folder("SOURCE");
  await mkdir(f.file(".runtime/scheduled-sends/source"), { recursive: true });
  await writeFile(f.file(".runtime/scheduled-sends/source/records.json"), "{");
  let result = await f.run();
  assert.equal(hasBlocker(result, "project_name_case_conflict", "source"), true);
  assert.equal(hasBlocker(result, "invalid_project_state", ".runtime/scheduled-sends/source"), true);
  result = await preflightProjectRename(f.root, { ...rename, fromProject: "missing" });
  assert.equal(hasBlocker(result, "source_project_not_found", ""), true);
});

test("runtime-only projects are discoverable and CLI dry run reports counts, not private identities or bodies", async t => {
  const f = await fixture(t), base = "installed/data/.runtime", agentId = "agy-app-" + threadId;
  await f.write("installed/install.json", { bootstrapVersion: 1, product: "agent-bridge-portable" });
  await f.write("installed/config.json", { schemaVersion: 1, project: "source", dataRoot: "data", port: 4318, installationId: threadId });
  const app = `${base}/antigravity-app`, taskId = "private-task", fingerprint = "a".repeat(64);
  const index = { project: "source", taskId, conversationId: threadId, fingerprint };
  await f.write(`${app}/source/${agentId}.json`, { schemaVersion: 1, project: "source", agentId, conversationId: threadId,
    enabled: false, deliveries: {}, revision: 1, title: "private-title" });
  await f.write(`${app}/creations/source/${taskId}.json`, { ...index, schemaVersion: 1, expectedRevision: 1,
    agentId, state: "dispatched", cwd: f.root, model: "private-model", requestedAt: at });
  await f.write(`${app}/creations/.native/${threadId}.json`, index);
  await f.write(`${base}/native-delegations/source/${taskId}.json`, { project: "source", taskId, terminalId, fingerprint,
    agentId: "terminal-claude-" + terminalId, action: "launched", state: "opened", at });
  await f.write(`${base}/native-settlements/source/${taskId}.json`, { project: "source", taskId, status: "completed",
    revision: 3, code: null, checks: [] });
  await f.folder(`${base}/image-assets/source/batch-Abc123`);
  await writeFile(f.file(`${base}/image-assets/source/batch-Abc123/1.webp`), "private-image");
  const locations = ["antigravityApp", "antigravityCreations", "imageAssets", "nativeDelegations", "nativeSettlements"];
  const run = expected => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dirname, "../scripts/cli-link-project.mjs"),
      "migrate", "--dry-run", "--install-root", f.file("installed"), "--from", "source", "--to", "target"], { encoding: "utf8" });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    assert.doesNotMatch(result.stdout, /private-|11111111|22222222|a{64}|Abc123|webp/);
    return JSON.parse(result.stdout);
  };
  const original = await f.tree();
  assert.deepEqual(await inspectProjectStorage(f.file("installed/data")), { projects: [{ project: "source", locations }], blockers: [] });
  const ready = run(0);
  assert.equal(ready.dryRun, true);
  assert.deepEqual(ready.blockers, []);
  assert.deepEqual(ready.directories.map(row => row.kind), locations);
  assert.deepEqual(ready.shared, [{ location: ".runtime/antigravity-app/creations/.native", count: 1 }]);
  assert.deepEqual(ready.runtimeCounts, { antigravityApp: 1, antigravityCreations: 1, imageAssets: 1, imageBytes: 13,
    imageBatches: 1, nativeDelegations: 1, nativeSettlements: 1 });
  assert.deepEqual(await f.tree(), original);
  await f.folder(`${base}/native-settlements/source/${taskId}.lock`);
  await f.folder(`${base}/image-assets/TARGET`);
  const locked = await f.tree(), blocked = run(2);
  assert.ok(hasBlocker(blocked, "project_write_lock_present", ".runtime/native-settlements/source"));
  assert.ok(hasBlocker(blocked, "target_project_exists", ".runtime/image-assets/target"));
  assert.deepEqual(await f.tree(), locked);
});
