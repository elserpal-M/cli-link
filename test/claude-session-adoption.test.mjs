import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTerminal, adoptClaudeSession, openTerminal, runOwnedTerminal } from "../src/terminals.mjs";
import { installTerminalHooks } from "../src/terminal-activity.mjs";
import { inspectClaudeHistorySession } from "../src/claude-history.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-session-join-"));
  t.after(async () => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true }); });
  const userHome = path.join(root, "user"), cwd = path.join(root, "workspace"), source = path.join(userHome, ".claude/projects/fixture");
  await mkdir(cwd, { recursive: true }); await mkdir(source, { recursive: true });
  const sessionId = randomUUID(), file = path.join(source, sessionId + ".jsonl");
  const original = JSON.stringify({ type: "user", sessionId, cwd, message: { content: "SYNTHETIC_HISTORY" } }) + "\n";
  await writeFile(file, original);
  const alive = new Set(), launched = [];
  const deps = { baseEnv: { USERPROFILE: userHome }, installationRoot: path.join(root, "cli"), isAlive: pid => alive.has(pid),
    listChannels: async () => [{ id: "any", name: "Synthetic", agentType: "claude", host: "anyrouter.top", protocol: "messages", model: "gemini-4-neon-cc-format" }],
    launch: async record => { launched.push(record); return { accepted: true, pid: 500003 }; } };
  const create = async (project = "fixture", requestId = "create") => (await createTerminal(root, { project, requestId, agentType: "claude", channelId: "any",
    cwd, title: "Synthetic joined session", model: "gemini-4-neon-cc-format", effort: "xhigh", permissionMode: "bypassPermissions", deferOpen: true }, deps)).terminal;
  const terminal = await create();
  const session = await inspectClaudeHistorySession(source, sessionId);
  const input = { project: "fixture", terminalId: terminal.id, requestId: "join", expectedRevision: terminal.revision,
    sessionId, confirmSessionId: sessionId, confirmedStopped: true, sourceDirectory: source,
    expectedSessionVersion: session.version, sourceProcessIds: [500001, 500002] };
  return { root, deps, alive, launched, terminal, create, input, file, original };
}

test("joining keeps the exact session and original history without launching or fabricating a task run", async t => {
  const f = await fixture(t);
  const joined = await adoptClaudeSession(f.root, f.input, f.deps);
  assert.equal(joined.terminal.nativeSessionId, f.input.sessionId);
  assert.equal(joined.launched, false); assert.equal(joined.taskClaimed, false); assert.equal(joined.recoveryActive, false);
  assert.equal(f.launched.length, 0); assert.equal(await readFile(f.file, "utf8"), f.original);
  assert.equal((await adoptClaudeSession(f.root, f.input, f.deps)).duplicate, true);
  await openTerminal(f.root, { project: f.input.project, terminalId: f.terminal.id, expectedRevision: joined.terminal.revision, requestId: "open" }, f.deps);
  assert.equal(f.launched.length, 1); assert.equal(f.launched[0].nativeSessionId, f.input.sessionId);
  assert.equal(f.launched[0].candidateSessionId, null); assert.equal(f.launched[0].launchTaskId, null);
  assert.equal(f.launched[0].effort, "xhigh"); assert.equal(f.launched[0].permissionMode, "bypassPermissions");
});

test("external import requires confirmation, exited source PIDs, a matching version and the original cwd", async t => {
  const f = await fixture(t);
  await assert.rejects(adoptClaudeSession(f.root, { ...f.input, confirmedStopped: false }, f.deps), { code: "invalid_request" });
  f.alive.add(500001);
  await assert.rejects(adoptClaudeSession(f.root, f.input, f.deps), { code: "external_session_busy" });
  f.alive.clear();
  await assert.rejects(adoptClaudeSession(f.root, { ...f.input, expectedSessionVersion: "stale" }, f.deps), { code: "session_conflict" });
  await assert.rejects(adoptClaudeSession(f.root, { ...f.input, sourceDirectory: f.root }, f.deps), { code: "external_session_source_mismatch" });
  await writeFile(f.file, JSON.stringify({ sessionId: f.input.sessionId, cwd: f.root }) + "\n");
  const changed = await inspectClaudeHistorySession(f.input.sourceDirectory, f.input.sessionId);
  await assert.rejects(adoptClaudeSession(f.root, { ...f.input, expectedSessionVersion: changed.version }, f.deps), { code: "task_workspace_mismatch" });
  assert.equal(f.launched.length, 0);
});

test("an already owned session cannot be imported into another project, and first launch rechecks the external source", async t => {
  const f = await fixture(t), joined = await adoptClaudeSession(f.root, f.input, f.deps);
  const other = await f.create("other");
  await assert.rejects(adoptClaudeSession(f.root, { ...f.input, project: "other", terminalId: other.id, expectedRevision: other.revision }, f.deps), { code: "session_already_owned" });
  const open = { project: f.input.project, terminalId: f.terminal.id, expectedRevision: joined.terminal.revision, requestId: "open" };
  await assert.rejects(openTerminal(f.root, { ...open, taskId: "completed-external-design" }, f.deps), { code: "invalid_request" });
  await assert.rejects(openTerminal(f.root, { ...open, allowNewSession: true }, f.deps), { code: "invalid_request" });
  await writeFile(f.file, f.original + JSON.stringify({ type: "assistant", sessionId: f.input.sessionId }) + "\n");
  await assert.rejects(openTerminal(f.root, open, f.deps), { code: "session_conflict" });
  assert.equal(f.launched.length, 0);
});

test("the joined session goes through the ordinary runner, MCP and native hooks without a paid prompt", async t => {
  const f = await fixture(t), joined = await adoptClaudeSession(f.root, f.input, f.deps);
  const opened = await openTerminal(f.root, { project: f.input.project, terminalId: f.terminal.id,
    expectedRevision: joined.terminal.revision, requestId: "open" }, f.deps);
  const seen = [], hooks = [];
  await runOwnedTerminal(f.root, { project: f.input.project, terminalId: f.terminal.id, runId: opened.terminal.runId }, {
    ...f.deps, pid: 500003, announce: () => {}, registerAgent: async () => {}, setAgentStatus: async () => {},
    prepareStartup: async () => ({ mode: "manual", applied: [] }),
    prepareChannel: async input => {
      await mkdir(input.homeDirectory, { recursive: true }); await writeFile(path.join(input.homeDirectory, "settings.json"), "{}");
      assert.equal(typeof input.adapterConnection, "function"); assert.equal(typeof input.routeConnection, "function");
      return { executable: "synthetic-never-spawn.exe", env: { CLAUDE_CONFIG_DIR: input.homeDirectory },
        channel: { id: "any", name: "Synthetic", host: "anyrouter.top", model: "gemini-4-neon-cc-format", protocol: "messages" },
        modelAdapter: { protocol: "messages", model: "gemini-4-neon-cc-format" } };
    },
    installHooks: async record => { hooks.push({ id: record.id, runId: record.runId, sessionId: record.nativeSessionId }); return installTerminalHooks(record); },
    runCli: async command => { seen.push(command); await command.onSpawn(500004); command.onExit(); return { exitCode: 0 }; },
  });
  assert.equal(seen.length, 1); assert.equal(hooks.length, 1);
  assert.deepEqual(seen[0].args.slice(0, 2), ["--resume", f.input.sessionId]);
  const mcp = JSON.parse(seen[0].args[seen[0].args.indexOf("--mcp-config") + 1]).mcpServers.cli_link;
  assert.ok(!seen[0].args.includes("--strict-mcp-config"), "the imported conversation retains its workspace MCP configuration");
  assert.equal(mcp.env.KELIVO_BRIDGE_RUN_ID, opened.terminal.runId); assert.equal(mcp.env.KELIVO_BRIDGE_TERMINAL_ID, f.terminal.id);
  assert.equal(hooks[0].sessionId, f.input.sessionId);
  assert.equal(await readFile(f.file, "utf8"), f.original);
  assert.ok(!seen[0].args.some(arg => arg.includes("cli_link_claim_task")), "joining never re-dispatches the already delivered design");
  const home = seen[0].env.CLAUDE_CONFIG_DIR, settings = JSON.parse(await readFile(path.join(home, "settings.json"), "utf8"));
  assert.ok(settings.hooks.SessionStart); assert.ok(settings.hooks.StopFailure);
  const record = JSON.parse(await readFile(path.join(f.root, ".runtime/terminals/fixture", f.terminal.id + ".json"), "utf8"));
  assert.equal(record.status, "exited"); assert.equal(record.nativeSessionId, f.input.sessionId);
});

test("a known failed first launcher can retry joining the same session without inventing a replacement conversation", async t => {
  const f = await fixture(t), joined = await adoptClaudeSession(f.root, f.input, f.deps);
  const input = { project: f.input.project, terminalId: f.terminal.id, expectedRevision: joined.terminal.revision, requestId: "failed-launch" };
  const failed = await openTerminal(f.root, input, { ...f.deps, launch: async () => ({ accepted: false, knownNotLaunched: true, code: "terminal_host_missing" }) });
  assert.equal(failed.terminal.status, "error");
  const retried = await openTerminal(f.root, { ...input, requestId: "retry-launch", expectedRevision: failed.terminal.revision }, f.deps);
  assert.equal(retried.action, "launched"); assert.equal(f.launched.length, 1);
  assert.equal(f.launched[0].nativeSessionId, f.input.sessionId); assert.equal(f.launched[0].candidateSessionId, null);
});

test("a source cwd longer than a display title is preserved exactly when joining", async t => {
  const f = await fixture(t), cwd = path.join(f.root, "project-".repeat(20));
  await mkdir(cwd);
  await writeFile(f.file, JSON.stringify({ type: "user", sessionId: f.input.sessionId, cwd }) + "\n");
  const source = await inspectClaudeHistorySession(f.input.sourceDirectory, f.input.sessionId);
  assert.equal(source.cwd, cwd);
  const terminal = (await createTerminal(f.root, { project: "fixture", requestId: "long-cwd", agentType: "claude", channelId: "any",
    cwd, deferOpen: true }, f.deps)).terminal;
  const joined = await adoptClaudeSession(f.root, { ...f.input, terminalId: terminal.id, expectedRevision: terminal.revision,
    expectedSessionVersion: source.version }, f.deps);
  assert.equal(joined.terminal.nativeSessionId, f.input.sessionId);
});
