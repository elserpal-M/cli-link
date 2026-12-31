import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { isProcessAlive } from "../src/lock.mjs";
import { executeWorker, parseWorkerResult, runChecks, runProcess, snapshotWorkspace, workerDiagnostics } from "../src/worker.mjs";

const report = { outcome: "done", summary: "Implemented the task.", verification: "Tests passed.", reviewedSnapshot: "" };
const codex = (result) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(result) } });
const jsonEvent = (event) => JSON.stringify(event) + "\n";

test("worker parses both CLI result formats and requires a review verdict", () => {
  assert.deepEqual(parseWorkerResult(codex(report), "codex", "implementation"), report);
  assert.deepEqual(parseWorkerResult(JSON.stringify({ type: "result", structured_output: report }), "claude", "implementation"), report);
  assert.throws(() => parseWorkerResult(codex(report), "codex", "review"), /verdict/);
  const approved = { ...report, outcome: "approved", reviewedSnapshot: "a".repeat(64) };
  assert.equal(parseWorkerResult(codex(approved), "codex", "review").outcome, "approved");
  assert.throws(() => parseWorkerResult(JSON.stringify({ type: "result", is_error: true, result: "failed" }), "claude", "review"));
  const question = { ...report, outcome: "needs_input", summary: "Which output format is required?" };
  assert.deepEqual(parseWorkerResult(JSON.stringify({ type: "result", structured_output: question }), "claude", "implementation"), question);
  assert.deepEqual(parseWorkerResult(codex(question), "codex", "review"), question);
});

test("worker termination completes before a timed-out run can be retried", async () => {
  const result = await runProcess({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], timeoutMs: 200 });
  assert.equal(result.code, "timeout");
  assert.notEqual(result.exitCode, 0);
});

test("worker timeout remains bounded while its process lease is pending", { timeout: 3000 }, async () => {
  let releaseLease;
  const lease = new Promise((resolve) => { releaseLease = resolve; });
  try {
    const result = await runProcess({ command: process.execPath, args: ["-e", "process.exit(0)"],
      timeoutMs: 200, onSpawn: () => lease });
    assert.equal(result.code, "timeout");
  } finally {
    releaseLease();
  }
});

test("checks preserve the first worker lease when timeout termination cannot be confirmed", async () => {
  const signal = new AbortController().signal;
  const checks = [
    { command: "node", args: ["-e", "void 0"], timeoutMs: 25 },
    { command: "node", args: ["-e", "void 1"], timeoutMs: 25 },
  ];
  const started = [];
  const firstPid = 2147483646;
  let workerPid = null;
  const results = await runChecks({ cwd: process.cwd(), checks }, signal, {
    onSpawn: async (pid) => { workerPid = pid; },
    runProcess: async (options) => {
      started.push(options.args);
      await options.onSpawn(firstPid + started.length - 1);
      assert.equal(options.signal.aborted, false);
      assert.equal(options.timeoutMs, 25);
      return started.length === 1
        ? { exitCode: null, code: "termination_unconfirmed" }
        : { exitCode: 0, code: "ok" };
    },
  });
  assert.equal(signal.aborted, false);
  assert.deepEqual(started, [checks[0].args]);
  assert.equal(workerPid, firstPid);
  assert.deepEqual(results, [{ command: checks[0].command, args: checks[0].args, exitCode: null, code: "termination_unconfirmed" }]);
});

const snapshotGit = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], {
  encoding: "buffer", windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
});

async function snapshotFixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-snapshot-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = path.join(directory, "workspace");
  await mkdir(cwd);
  snapshotGit(cwd, ["init", "--quiet"]);
  snapshotGit(cwd, ["config", "--local", "core.autocrlf", "false"]);
  snapshotGit(cwd, ["config", "--local", "core.fsmonitor", "false"]);
  await writeFile(path.join(cwd, ".gitignore"), "ignored.txt\n");
  await writeFile(path.join(cwd, "tracked.txt"), "base\n");
  await writeFile(path.join(cwd, "tracked.bin"), Buffer.from([0, 1, 2, 255]));
  snapshotGit(cwd, ["add", "--all"]);
  snapshotGit(cwd, ["-c", "core.hooksPath=", "-c", "commit.gpgsign=false",
    "-c", "user.name=Bridge fixture", "-c", "user.email=bridge-fixture@example.invalid", "commit", "--quiet", "-m", "Base fixture"]);
  const baseCommit = snapshotGit(cwd, ["rev-parse", "HEAD"]).toString("utf8").trim();
  return { directory, cwd, baseCommit };
}

test("workspace snapshots preserve the byte hash and detect staged, unstaged, and untracked changes", async (t) => {
  const task = await snapshotFixture(t);
  const { directory, cwd, baseCommit } = task;
  await writeFile(path.join(cwd, "tracked.txt"), "staged\r\n");
  snapshotGit(cwd, ["add", "tracked.txt"]);
  await writeFile(path.join(cwd, "tracked.txt"), "working\r\n");
  await writeFile(path.join(cwd, "tracked.bin"), Buffer.from([0, 7, 2, 254]));
  const firstBytes = Buffer.from([255, 0, 128, 13, 10]);
  const lastBytes = Buffer.from("末尾\r\n", "utf8");
  await writeFile(path.join(cwd, "z-last.txt"), lastBytes);
  await writeFile(path.join(cwd, "a-first.bin"), firstBytes);
  // The previous snapshot contract hashes raw Git output, then sorted untracked names and bytes.
  const expected = createHash("sha256").update(Buffer.concat([
    snapshotGit(cwd, ["rev-parse", "HEAD"]),
    snapshotGit(cwd, ["diff", "--binary", "--no-ext-diff", "--no-textconv", baseCommit]),
    snapshotGit(cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", baseCommit]),
    snapshotGit(cwd, ["status", "--porcelain=v1", "-z"]),
    Buffer.from("\0a-first.bin\0"), firstBytes,
    Buffer.from("\0z-last.txt\0"), lastBytes,
  ])).digest("hex");
  const indexPath = path.join(cwd, ".git", "index");
  const indexBefore = await readFile(indexPath);
  assert.equal(await snapshotWorkspace(task), expected);
  assert.equal(await snapshotWorkspace(task), expected);
  assert.deepEqual(await readFile(indexPath), indexBefore);
  snapshotGit(cwd, ["add", "tracked.txt"]);
  const staged = await snapshotWorkspace(task);
  assert.notEqual(staged, expected);
  await writeFile(path.join(cwd, "tracked.txt"), "next working change\n");
  const unstaged = await snapshotWorkspace(task);
  assert.notEqual(unstaged, staged);
  await writeFile(path.join(cwd, "a-first.bin"), Buffer.from([254, 0, 128, 13, 10]));
  const untracked = await snapshotWorkspace(task);
  assert.notEqual(untracked, unstaged);
  await writeFile(path.join(cwd, "ignored.txt"), "This ignored content is outside the snapshot.");
  assert.equal(await snapshotWorkspace(task), untracked);
  await assert.rejects(snapshotWorkspace({ cwd: path.join(directory, "private-fixture-missing"), baseCommit }), { message: "Git snapshot failed" });
});

test("workspace snapshot waits for Git without blocking other event-loop work", async (t) => {
  const task = await snapshotFixture(t);
  const startedPath = path.join(task.directory, "git-hook-started");
  const releasePath = path.join(task.directory, "release-git-hook");
  const hookPath = path.join(task.directory, "fsmonitor.mjs");
  await writeFile(hookPath, [
    'import { existsSync, writeFileSync } from "node:fs";',
    'if (process.env.GIT_OPTIONAL_LOCKS !== "0") process.exit(2);',
    "writeFileSync(" + JSON.stringify(startedPath) + ', "started");',
    "const deadline = Date.now() + 5000;",
    "while (!existsSync(" + JSON.stringify(releasePath) + ")) {",
    "  if (Date.now() >= deadline) process.exit(1);",
    "  await new Promise((resolve) => setTimeout(resolve, 10));",
    "}",
    'process.stdout.write("fixture-token\\0/\\0");',
  ].join("\n") + "\n");
  const quote = (value) => "'" + value.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
  snapshotGit(task.cwd, ["config", "--local", "core.fsmonitorHookVersion", "2"]);
  snapshotGit(task.cwd, ["config", "--local", "core.fsmonitor", quote(process.execPath) + " " + quote(hookPath)]);
  let settled = false;
  const snapshot = snapshotWorkspace(task);
  snapshot.then(() => { settled = true; }, () => { settled = true; });
  try {
    const deadline = Date.now() + 10000;
    while (!existsSync(startedPath) && !settled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(existsSync(startedPath), true, "The real Git command must reach its local hook");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "Other local work must run while Git is still waiting");
    await writeFile(releasePath, "continue");
    assert.match(await snapshot, /^[a-f0-9]{64}$/);
  } finally {
    await writeFile(releasePath, "continue");
    await snapshot.catch(() => {});
  }
});

test("Claude streaming results retain a final verdict and expose only diagnostic metadata", () => {
  const events = [
    { type: "system", subtype: "init", apiKey: "private-fixture-secret" },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "private-fixture-path" } }] } },
    { type: "result", structured_output: report },
  ];
  const stdout = events.map((event) => JSON.stringify(event)).join("\n");
  assert.deepEqual(parseWorkerResult(stdout, "claude", "implementation"), report);
  const diagnostics = workerDiagnostics({ stdout, stderr: "private-fixture-stderr", exitCode: 0, durationMs: 42 });
  assert.equal(diagnostics.stage, "result");
  assert.equal(diagnostics.resultSeen, true);
  assert.equal(diagnostics.assistantMessages, 1);
  assert.equal(diagnostics.toolCalls, 1);
  assert.equal(diagnostics.durationMs, 42);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-fixture|file_path|apiKey/);
  const interrupted = events.slice(0, 2).map((event) => JSON.stringify(event)).join("\n") + '\n{"type":"result"';
  assert.equal(workerDiagnostics({ stdout: interrupted, stderr: "", exitCode: null }).stage, "tool_use");
  assert.throws(() => parseWorkerResult(interrupted, "claude", "implementation"));
  assert.throws(() => parseWorkerResult(stdout + '\n{"type":"result","is_error":true}', "claude", "implementation"));
});

test("Codex diagnostics identify tool activity once per item without exposing event content", () => {
  const events = [
    { type: "thread.started", thread_id: "private-fixture-thread" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_0", type: "command_execution", command: "private-fixture-command" } },
    { type: "item.updated", item: { id: "item_0", type: "command_execution", aggregated_output: "private-fixture-output" } },
    { type: "item.completed", item: { id: "item_0", type: "command_execution", status: "completed" } },
    { type: "item.started", item: { id: "item_1", type: "mcp_tool_call", arguments: { secret: "private-fixture-secret" } } },
    { type: "item.completed", item: { id: "item_1", type: "mcp_tool_call", result: "private-fixture-result" } },
    { type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "private-fixture-path" }] } },
    { type: "item.completed", item: { id: "item_3", type: "web_search", query: "private-fixture-query" } },
    { type: "item.completed", item: { id: "item_4", type: "reasoning", text: "private-fixture-reasoning" } },
  ];
  const stdout = events.map((event) => JSON.stringify(event)).join("\n");
  const processResult = { stdout, stderr: "private-fixture-stderr", exitCode: 1, durationMs: 42 };
  const interrupted = workerDiagnostics({ ...processResult, stdout: stdout + '\n{"type":"item.updated"' });
  assert.equal(interrupted.stage, "tool_use");
  assert.equal(interrupted.toolCalls, 4);
  assert.equal(interrupted.assistantMessages, 0);
  assert.equal(interrupted.resultSeen, false);
  assert.doesNotMatch(JSON.stringify(interrupted), /private-fixture|command_execution|aggregated_output|secret|query/);

  const completed = workerDiagnostics({ ...processResult, exitCode: 0,
    stdout: stdout + "\n" + codex(report) + '\n{"type":"turn.completed"}',
  });
  assert.equal(completed.stage, "result");
  assert.equal(completed.resultSeen, true);
  assert.equal(completed.assistantMessages, 1);
  assert.equal(completed.toolCalls, 4);
  assert.doesNotMatch(JSON.stringify(completed), /private-fixture/);
});

test("worker receives its prompt only after its process lease is recorded", async () => {
  let persisted = false;
  const result = await runProcess({
    command: process.execPath,
    args: ["-e", "process.stdin.pipe(process.stdout)"], input: "bounded fixture",
    onSpawn: async (pid) => { assert.ok(pid > 0); persisted = true; },
  });
  assert.equal(persisted, true);
  assert.equal(result.stdout, "bounded fixture");
  assert.equal(result.exitCode, 0);
});

test("worker command shims preserve spaced Unicode paths, quoted arguments and stdin", async (t) => {
  if (process.platform !== "win32") return t.skip("Windows shim behavior is platform-specific");
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo worker 中文 shim-"));
  try {
    const shim = path.join(directory, "echo.cmd");
    const node = process.execPath.replaceAll("%", "%%");
    await writeFile(path.join(directory, "echo.mjs"), 'let input=""; for await (const chunk of process.stdin) input+=chunk; console.log(JSON.stringify({args:process.argv.slice(2),input}));\n');
    await writeFile(shim, `@echo off\r\n"${node}" "%~dp0echo.mjs" %*\r\n`, "utf8");
    const args = ["argument with spaces", "中文参数", "", 'mcp_servers."quoted key".enabled=false', "literal&pipe|caret^paren()"];
    const result = await runProcess({ command: shim, args, cwd: directory, input: "shim input 中文", timeoutMs: 5000 });
    assert.equal(result.code, "ok", result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { args, input: "shim input 中文" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("incremental stdout keeps split UTF-8 intact and ignores observer failures", async () => {
  const expected = jsonEvent({ type: "item.completed", item: { type: "agent_message", text: "可见进度 🙂" } });
  const chunks = [];
  const script = `const bytes = Buffer.from(${JSON.stringify(expected)}); let index = 0;
    const timer = setInterval(() => { process.stdout.write(bytes.subarray(index, ++index)); if (index === bytes.length) clearInterval(timer); }, 1);`;
  const result = await runProcess({ command: process.execPath, args: ["-e", script], timeoutMs: 5000,
    onStdout: (text) => { chunks.push(text); throw new Error("observer failed"); },
  });
  assert.equal(result.code, "ok");
  assert.equal(result.stdout, expected);
  assert.equal(chunks.join(""), expected);
  assert.doesNotMatch(result.stdout, /\uFFFD/);
  const uncaptured = [];
  const check = await runProcess({ command: process.execPath, args: ["-e", "process.stdout.write('visible');"], capture: false,
    onStdout: async (text) => { uncaptured.push(text); throw new Error("observer failed"); },
  });
  assert.equal(check.stdout, "");
  assert.equal(check.code, "ok");
  assert.equal(uncaptured.join(""), "visible");
});

test("worker publishes public progress before exit and keeps a valid result when observers fail", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-worker-progress-"));
  const previous = process.env.CODEX_BIN;
  try {
    const release = path.join(directory, "progress-received");
    const script = path.join(directory, "fake-cli.mjs");
    const visible = { type: "item.completed", model: "gpt-5.5", item: { id: "visible", type: "agent_message", text: "可见进度 🙂" } };
    await writeFile(script, `import { existsSync } from "node:fs";
      if (process.argv[2] === 'mcp') { console.log('[]'); process.exit(0); }
      const bytes = Buffer.from(${JSON.stringify(jsonEvent(visible))});
      for (let index = 0; index < bytes.length; index++) {
        process.stdout.write(bytes.subarray(index, index + 1));
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const deadline = Date.now() + 5000;
      while (!existsSync(${JSON.stringify(release)})) {
        if (Date.now() > deadline) process.exit(2);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      process.stdout.write(${JSON.stringify(codex(report) + "\n" + jsonEvent({ type: "turn.completed" }))});
    `, "utf8");
    const shim = path.join(directory, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(shim, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0${path.basename(script)}" %*\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, "utf8");
    if (process.platform !== "win32") await chmod(shim, 0o700);
    process.env.CODEX_BIN = shim;
    const snapshots = [];
    const result = await executeWorker({ agent: { agentType: "codex" }, task: { kind: "implementation", cwd: directory },
      prompt: "local fixture only", timeoutMs: 10000, terminalOutput: true,
      onProgress: async (progress) => {
        snapshots.push(progress);
        if (progress.assistantMessages === 1 && !progress.resultSeen) {
          assert.equal(progress.terminalOutput.entries[0].text, "可见进度 🙂");
          // The fake CLI cannot emit a result or exit until this live callback runs.
          await writeFile(release, "received", "utf8");
        }
        throw new Error("observer failed after reading progress");
      },
    });
    assert.equal(result.ok, true, result.code);
    assert.deepEqual(result.result, report);
    assert.equal(result.diagnostics.resultSeen, true);
    assert.equal(result.progress.stage, "result");
    assert.equal(result.progress.reportedModel, "gpt-5.5");
    assert.ok(snapshots.some((snapshot) => snapshot.assistantMessages === 1 && !snapshot.resultSeen));
    assert.equal(result.progress.terminalOutput.entries[0].text, "可见进度 🙂");
  } finally {
    if (previous === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Codex workers honor explicit sandbox settings and disable existing MCP servers safely", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-codex-config-"));
  const previous = process.env.CODEX_BIN;
  const previousSandbox = process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
  try {
    const configPath = path.join(directory, "servers.json");
    const argsPath = path.join(directory, "worker-args.json");
    const script = path.join(directory, "fake-cli.mjs");
    await writeFile(script, `import { readFileSync, writeFileSync } from 'node:fs';
      if (process.argv[2] === 'mcp') { process.stdout.write(readFileSync(${JSON.stringify(configPath)})); process.exit(0); }
      writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2)));
      if (process.argv.includes('fixture-busy')) {
        console.error('Featured plugin cache: 401 Unauthorized');
        console.log(JSON.stringify({type:'turn.failed',error:{message:'Currently experiencing high demand.'}}));
        process.exit(1);
      }
      process.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(codex(report))}));
    `);
    const shim = path.join(directory, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(shim, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0${path.basename(script)}" %*\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
    if (process.platform !== "win32") await chmod(shim, 0o700);
    process.env.CODEX_BIN = shim;
    delete process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
    for (const servers of [[], [
      { name: "kelivo_bridge", enabled: true, transport: { type: "stdio", env: { KEY: "private-fixture-key" } } },
      { name: "other_http", enabled: true, transport: { type: "streamable_http", url: "https://private-fixture.invalid" } },
      { name: "already_disabled", enabled: false },
    ]]) {
      await writeFile(configPath, JSON.stringify(servers));
      const pids = [];
      const snapshots = [];
      const result = await executeWorker({ agent: { agentType: "codex" }, task: { kind: "review", cwd: directory },
        prompt: "local fixture", timeoutMs: 10000, onSpawn: pid => pids.push(pid), onProgress: value => snapshots.push(value) });
      const args = JSON.parse(await readFile(argsPath, "utf8"));
      assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
      assert.deepEqual(args.filter(arg => arg.startsWith("mcp_servers.")), servers.filter(server => server.enabled).map(server => `mcp_servers.${server.name}.enabled=false`));
      assert.equal(pids.length, 2);
      assert.doesNotMatch(JSON.stringify({ result, snapshots }), /private-fixture|transport|KEY/);
      assert.equal(result.code, "invalid_worker_result", "A review must still require a review verdict after configuration succeeds");
    }
    await writeFile(configPath, '[]');
    for (const [kind, override, expected] of [
      ["implementation", undefined, "workspace-write"],
      ["review", "danger-full-access", "danger-full-access"],
      ["implementation", "read-only", "read-only"],
      ["review", "workspace-write", "workspace-write"],
    ]) {
      if (override === undefined) delete process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
      else process.env.KELIVO_BRIDGE_CODEX_SANDBOX = override;
      const result = await executeWorker({ agent: { agentType: "codex" }, task: { kind, cwd: directory },
        prompt: "local permission fixture", timeoutMs: 10000 });
      const args = JSON.parse(await readFile(argsPath, "utf8"));
      assert.equal(args[args.indexOf("--sandbox") + 1], expected);
      assert.equal(args.filter(arg => arg === "--sandbox").length, 1);
      assert.deepEqual(args.filter(arg => arg.startsWith("approval_policy=")).map(arg => arg.replaceAll('"', '')), ["approval_policy=never"]);
      assert.equal(result.code, kind === "review" ? "invalid_worker_result" : undefined);
    }
    for (const invalid of ["", "invalid-private-fixture"]) {
      process.env.KELIVO_BRIDGE_CODEX_SANDBOX = invalid;
      const pids = [];
      const failed = await executeWorker({ agent: { agentType: "codex" }, task: { kind: "review", cwd: directory },
        prompt: "must not start", timeoutMs: 10000, onSpawn: pid => pids.push(pid) });
      assert.equal(failed.code, "invalid_cli_configuration");
      assert.deepEqual(pids, [], "An invalid sandbox must not start even the MCP preflight");
      assert.doesNotMatch(JSON.stringify(failed), /private-fixture/);
    }
    delete process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
    const busy = await executeWorker({ agent: { agentType: "codex", model: "fixture-busy" },
      task: { kind: "review", cwd: directory }, prompt: "local fixture", timeoutMs: 10000 });
    assert.equal(busy.code, "channel_unavailable", "The model failure takes precedence over an unrelated stderr authentication warning");
    await writeFile(configPath, "not valid JSON: private-fixture-key");
    const pids = [];
    const failed = await executeWorker({ agent: { agentType: "codex" }, task: { kind: "implementation", cwd: directory },
      prompt: "must not start", timeoutMs: 10000, onSpawn: pid => pids.push(pid) });
    assert.equal(failed.code, "invalid_cli_configuration");
    assert.equal(pids.length, 1);
    assert.doesNotMatch(JSON.stringify(failed), /private-fixture/);
  } finally {
    if (previous === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previous;
    if (previousSandbox === undefined) delete process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
    else process.env.KELIVO_BRIDGE_CODEX_SANDBOX = previousSandbox;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Codex preflight waits for its exited process lease before starting another worker", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-codex-lease-"));
  const previous = process.env.CODEX_BIN;
  try {
    const script = path.join(directory, "fake-cli.mjs");
    await writeFile(script, `import { writeFileSync } from 'node:fs';
      if (process.argv[2] === 'mcp') { console.log('[]'); process.exit(0); }
      writeFileSync('worker-started', 'started');
      process.stdin.resume(); process.stdin.on('end', () => console.log(${JSON.stringify(codex(report))}));
    `);
    const shim = path.join(directory, process.platform === "win32" ? "fake-codex.cmd" : "fake-codex");
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(shim, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0${path.basename(script)}" %*\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`);
    if (process.platform !== "win32") await chmod(shim, 0o700);
    process.env.CODEX_BIN = shim;
    for (const outcome of ["recorded", "rejected", "cancelled"]) {
      await t.test(outcome, async () => {
        const cwd = path.join(directory, outcome);
        await mkdir(cwd);
        let completeLease;
        const lease = new Promise((resolve, reject) => {
          completeLease = (error) => error ? reject(error) : resolve();
        });
        const controller = new AbortController();
        const spawnedPids = [];
        const recordedPids = [];
        let workerPid = null;
        let settled = false;
        const running = executeWorker({ agent: { agentType: "codex" }, task: { kind: "implementation", cwd },
          prompt: "local fixture", timeoutMs: 10000, signal: controller.signal,
          onSpawn: async (pid) => {
            spawnedPids.push(pid);
            if (spawnedPids.length === 1) await lease;
            workerPid = pid;
            recordedPids.push(pid);
          },
        });
        running.then(() => { settled = true; }, () => { settled = true; });
        try {
          const deadline = Date.now() + 5000;
          while ((!spawnedPids.length || isProcessAlive(spawnedPids[0])) && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assert.ok(spawnedPids[0] > 0);
          assert.equal(isProcessAlive(spawnedPids[0]), false, "The preflight must actually exit before its lease is released");
          await new Promise((resolve) => setTimeout(resolve, 100));
          assert.equal(settled, false);
          assert.equal(spawnedPids.length, 1, "A second process must not overtake the first lease write");
          assert.deepEqual(recordedPids, []);
          assert.equal(existsSync(path.join(cwd, "worker-started")), false);

          if (outcome === "cancelled") controller.abort();
          else completeLease(outcome === "rejected" ? new Error("private-fixture-lease-failure") : undefined);
          const result = await running;
          if (outcome === "recorded") {
            assert.equal(result.ok, true, result.code);
            assert.equal(spawnedPids.length, 2);
            assert.deepEqual(recordedPids, spawnedPids);
            assert.equal(workerPid, spawnedPids[1], "The registered PID must remain the execution worker PID");
            assert.equal(existsSync(path.join(cwd, "worker-started")), true);
          } else {
            assert.equal(result.ok, false);
            assert.equal(result.code, outcome === "rejected" ? "lease_failed" : "cancelled");
            assert.equal(spawnedPids.length, 1);
            assert.equal(existsSync(path.join(cwd, "worker-started")), false);
            assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
          }
        } finally {
          completeLease();
          await running.catch(() => {});
        }
      });
    }
  } finally {
    if (previous === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test("Claude retains an interrupted checkpoint and ignores Codex sandbox settings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kelivo-worker-checkpoint-"));
  const previous = process.env.CLAUDE_BIN;
  const previousSandbox = process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
  try {
    const checkpoint = { type: "bridge_checkpoint", summary: "Partial change is ready for inspection.",
      verification: "Tests have not run.", nextAction: "Inspect the remaining diff.", thinking: "private-fixture-extra" };
    const event = { type: "assistant", message: { id: "checkpoint", role: "assistant", content: [
      { type: "text", text: JSON.stringify(checkpoint) },
      { type: "thinking", thinking: "private-fixture-hidden" },
    ] } };
    const script = path.join(directory, "fake-cli.mjs");
    await writeFile(script, `process.stdout.write(${JSON.stringify(jsonEvent(event))}); process.exitCode = 1;\n`, "utf8");
    const shim = path.join(directory, process.platform === "win32" ? "fake-claude.cmd" : "fake-claude");
    const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(shim, process.platform === "win32"
      ? `@echo off\r\n"${process.execPath.replaceAll("%", "%%")}" "%~dp0${path.basename(script)}"\r\n`
      : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}\n`, "utf8");
    if (process.platform !== "win32") await chmod(shim, 0o700);
    process.env.CLAUDE_BIN = shim;
    process.env.KELIVO_BRIDGE_CODEX_SANDBOX = "invalid-for-codex";
    const snapshots = [];
    const result = await executeWorker({ agent: { agentType: "claude" }, task: { kind: "implementation", cwd: directory },
      prompt: "local fixture only", timeoutMs: 5000, onProgress: (progress) => snapshots.push(progress),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "worker_error");
    assert.equal(result.result, undefined);
    assert.equal(result.diagnostics.resultSeen, false);
    assert.equal(result.progress.stage, "failed");
    assert.equal(result.progress.checkpoint.sequence, 1);
    assert.equal(result.progress.checkpoint.summary, checkpoint.summary);
    assert.equal(result.progress.checkpoint.verification, checkpoint.verification);
    assert.equal(result.progress.checkpoint.nextAction, checkpoint.nextAction);
    assert.ok(snapshots.some((snapshot) => snapshot.checkpoint && snapshot.stage !== "failed"));
    assert.equal("terminalOutput" in result.progress, false);
    assert.doesNotMatch(JSON.stringify({ result, snapshots }), /private-fixture|thinking|terminalOutput/);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_BIN;
    else process.env.CLAUDE_BIN = previous;
    if (previousSandbox === undefined) delete process.env.KELIVO_BRIDGE_CODEX_SANDBOX;
    else process.env.KELIVO_BRIDGE_CODEX_SANDBOX = previousSandbox;
    await rm(directory, { recursive: true, force: true });
  }
});
