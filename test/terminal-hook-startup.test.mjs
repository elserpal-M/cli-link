import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { runHookWithBudget } from "../src/hook-budget.mjs";

const execute = promisify(execFile);
const hookScript = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));

async function fixture(t, agentType, { imageOnly = false, routine = false } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-hook-startup-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    return rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "data");
  const record = {
    schemaVersion: 1, root, id: randomUUID(), runId: randomUUID(), project: "hook-fixture",
    agentType, agentId: `terminal-${agentType}-fixture`, nativeSessionId: randomUUID(),
    homeDirectory: path.join(directory, "home"), cwd: path.join(directory, "workspace"),
  };
  const recordPath = path.join(root, ".runtime", "terminals", record.project, `${record.id}.json`);
  const workflowPath = path.join(root, record.project, "workflow-state.json");
  await mkdir(path.dirname(recordPath), { recursive: true });
  await mkdir(path.dirname(workflowPath), { recursive: true });
  await mkdir(record.homeDirectory);
  await mkdir(record.cwd);
  await writeFile(recordPath, JSON.stringify(record));
  const task = {
    id: "task-current", project: record.project, status: "in_progress", revision: 1,
    assignedAgentId: record.agentId, targetAgentId: record.agentId, attempts: 1, maxAttempts: 1,
    execution: { agentId: record.agentId, attempt: 1 }, instructions: [],
  };
  const message = {
    id: "message-current", project: record.project, taskId: task.id, toAgentId: record.agentId,
    fromAgentId: "desktop-fixture", status: "unread", createdAt: new Date().toISOString(),
    body: "fixture-private-message-body",
  };
  const workflow = JSON.stringify({ schemaVersion: 2, revision: 1, agents: [], tasks: [task], messages: [message], packets: [] });
  await writeFile(workflowPath, workflow);
  // The real loader rejects transitive imports, so a new heavy dependency cannot
  // silently return to every synchronous hook. No product module is replaced.
  const loader = `
    const forbidden = ${JSON.stringify(["worker.mjs", "codex-hook-trust.mjs", "codex-recovery.mjs", "recovery-policy.mjs", "recovery-channel.mjs", "cli-channels.mjs", "zod", "cross-spawn",
      ...(imageOnly ? ["terminal-activity.mjs", "workflow.mjs", "lock.mjs", "sharp"] : []),
      ...(routine ? ["terminal-activity.mjs", "workflow.mjs", "channel-inbox.mjs", "handoff.mjs", "process-observation.mjs"] : []),
      "node:sqlite", "session-reader.mjs", "terminals.mjs"])};
    export async function resolve(specifier, context, next) {
      if (forbidden.some(name => specifier === name || specifier.endsWith("/" + name)))
        throw new Error("unexpected_hook_import:" + specifier);
      return next(specifier, context);
    }
  `;
  const preload = path.join(directory, "preload.mjs");
  await writeFile(preload, `import { register } from "node:module"; register(${JSON.stringify("data:text/javascript," + encodeURIComponent(loader))}, import.meta.url);`);
  const invoke = async (eventName, extra = {}, mode = [], { openInput = false } = {}) => {
    const result = execute(process.execPath, ["--no-warnings", "--import", pathToFileURL(preload).href, hookScript,
      "--root", root, "--project", record.project, "--terminal-id", record.id, "--run-id", record.runId, ...mode], {
      cwd: record.cwd, windowsHide: true, timeout: openInput ? 5000 : 15000, maxBuffer: 64 * 1024,
    });
    if (openInput) result.child.stdin.write("{");
    else result.child.stdin.end(JSON.stringify({ hook_event_name: eventName, session_id: record.nativeSessionId,
      cwd: record.cwd, tool_name: "Bash", ...extra }));
    const { stdout, stderr } = await result;
    assert.equal(stderr, "");
    assert.equal(stdout.includes(message.body), false);
    assert.equal(await readFile(workflowPath, "utf8"), workflow);
    return JSON.parse(stdout);
  };
  const activity = async () => JSON.parse(await readFile(path.join(record.homeDirectory, "bridge-activity.json"), "utf8"));
  return { invoke, activity, record, workflowPath };
}

for (const agentType of ["codex", "claude"]) {
  test(`${agentType} real hook records activity and feedback without loading worker or trust modules`, async t => {
    const f = await fixture(t, agentType);
    await f.invoke("UserPromptSubmit");
    assert.equal((await f.activity()).phase, "working");
    assert.deepEqual((await f.activity()).pendingMessageIds, ["message-current"]);
    await f.invoke("PostToolUse");
    const before = await f.activity();
    assert.equal(before.event, "PostToolUse");
    assert.equal(before.sessionId, f.record.nativeSessionId);
    assert.deepEqual(await f.invoke("PostToolUse", { session_id: randomUUID() }), {});
    assert.deepEqual(await f.activity(), before);
    assert.deepEqual(await f.invoke("PermissionRequest"), {});
    const approval = await f.activity();
    assert.equal(approval.phase, "needs_input");
    assert.equal(approval.approval, undefined);
    assert.deepEqual(approval.pendingMessageIds, ["message-current"]);
  });
}

test("Codex observation imports no workflow, recovery, process or approval orchestration", async t => {
  const f = await fixture(t, "codex", { routine: true });
  for (const name of ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact", "Interrupt", "SessionEnd"]) {
    assert.deepEqual(await f.invoke(name, { trigger: "auto" }), {});
    const state = await f.activity();
    assert.equal(state.event, name);
    assert.deepEqual(state.pendingMessageIds, ["message-current"]);
  }
});

test("image-only hook skips activity and codec imports for text reads and unrelated events", async t => {
  const f = await fixture(t, "claude", { imageOnly: true });
  assert.deepEqual(await f.invoke("PostToolUse", { tool_name: "Read", tool_response: {
    type: "text", file: { content: "private fixture text" },
  } }, ["--image"]), {});
  assert.deepEqual(await f.invoke("PostToolUse", { tool_name: "Bash", tool_response: { type: "image" } }, ["--image"]), {});
  assert.deepEqual(await f.invoke("PostToolUseFailure", { tool_name: "Read", tool_response: { type: "image" } }, ["--image"]), {});
  await assert.rejects(f.activity(), { code: "ENOENT" });
});

test("a foreground hook exits with neutral output even if the native pipe is left open", async t => {
  const f = await fixture(t, "codex");
  assert.deepEqual(await f.invoke("SessionEnd", {}, [], { openInput: true }), {});
  await assert.rejects(f.activity(), { code: "ENOENT" });
});

test("foreground lock contention leaves an old live owner intact without a process query", async t => {
  const f = await fixture(t, "codex");
  const lock = path.join(f.record.homeDirectory, ".bridge-activity.lock");
  await mkdir(lock);
  const owner = { pid: process.ppid, createdAt: new Date(Date.now() - 120000).toISOString(), token: randomUUID() };
  const file = path.join(lock, "owner.json");
  await writeFile(file, JSON.stringify(owner));
  let queries = 0;
  await assert.rejects(runHookWithBudget(performance.now() + 1000, () =>
    acquireDirectoryLock(lock, { readProcessStartTimes: async () => { queries++; return []; } })), { code: "LOCK_BUSY" });
  assert.equal(queries, 0);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), owner);
});

test("a busy Windows project defers feedback and preserves the last IDs and Stop observation", { skip: process.platform !== "win32" }, async t => {
  const f = await fixture(t, "claude");
  await f.invoke("UserPromptSubmit");
  const previous = await f.activity();
  const lock = path.join(path.dirname(f.workflowPath), ".workflow.lock");
  const release = await acquireDirectoryLock(lock);
  try {
    assert.deepEqual(await f.invoke("Stop"), {});
    const current = await f.activity();
    assert.equal(current.phase, "idle");
    assert.equal(current.event, "Stop");
    assert.deepEqual(current.pendingMessageIds, previous.pendingMessageIds);
    assert.equal(current.mailboxCheckedAt, previous.mailboxCheckedAt);
  } finally { await release(); }
  assert.match((await f.invoke("Stop")).hookSpecificOutput.additionalContext, /message-current/);
});
