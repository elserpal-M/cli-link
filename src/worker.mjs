import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, lstat, readlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import path from "node:path";
import { z } from "zod";
import { createProgressTracker, redact } from "./progress.mjs";
import { findExecutable, runProcess } from "./process-runner.mjs";

export { redact } from "./progress.mjs";
export { findExecutable, runProcess } from "./process-runner.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(directory, "worker-result.schema.json");
const emptyMcpPath = path.join(directory, "worker-mcp.json");
const resultSchema = z.object({
  outcome: z.enum(["done", "approved", "changes_requested", "needs_input", "blocked"]),
  summary: z.string().trim().min(1).max(6000),
  verification: z.string().trim().min(1).max(5000),
  reviewedSnapshot: z.string().max(64),
}).strict();

function nativeShimTarget(command) {
  if (process.platform !== "win32" || !command || !/\.(cmd|bat|ps1)$/i.test(command)) return command;
  const extension = path.extname(command);
  const base = path.basename(command, extension);
  const candidates = [
    path.join(path.dirname(command), `${base}.exe`),
    path.join(path.dirname(command), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? command;
}

export function resolveCli(type, env = process.env) {
  const configured = env[type === "codex" ? "CODEX_BIN" : "CLAUDE_BIN"];
  if (configured) return nativeShimTarget(findExecutable(configured));
  const direct = nativeShimTarget(findExecutable(type === "codex" ? "codex" : "claude"));
  if (direct) return direct;
  if (type === "claude" && process.platform === "win32" && env.APPDATA) {
    const native = path.join(env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    if (existsSync(native)) return native;
  }
  return null;
}

function failureCode(result) {
  if (result.code !== "process_error") return result.code;
  const errors = result.stdout.split(/\r?\n/).flatMap((line) => {
    try {
      const event = JSON.parse(line);
      const message = event.type === "error" ? event.message
        : event.type === "turn.failed" ? event.error?.message
        : event.type === "result" && event.is_error ? event.result : null;
      return typeof message === "string" && message ? [message] : [];
    } catch { return []; }
  });
  const evidence = errors.length ? errors.join("\n") : result.stderr + "\n" + result.stdout.slice(-20000);
  if (/429|rate.limit|quota|usage.limit/i.test(evidence)) return "rate_limit";
  if (/401|403|unauthori[sz]ed|authentication|invalid.api.key/i.test(evidence)) return "authentication";
  if (/502|503|504|connect|network|fetch failed|overloaded|high demand|temporarily unavailable/i.test(evidence)) return "channel_unavailable";
  return "worker_error";
}

function workerEvents(stdout) {
  try { return [JSON.parse(stdout)]; }
  catch { return stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); }
}

// Persist only counters and fixed stage names, never event bodies or command output.
export function workerDiagnostics(result) {
  let events;
  try { events = workerEvents(result.stdout); }
  catch {
    events = result.stdout.split(/\r?\n/).flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }
  let stage = result.stdout ? "startup_output" : "no_output";
  let assistantMessages = 0;
  let toolCalls = 0;
  const codexToolIds = new Set();
  let resultSeen = false;
  for (const event of events) {
    if ((event?.type === "system" && event.subtype === "init") || event?.type === "thread.started") stage = "initialized";
    if (event?.type === "assistant") {
      assistantMessages++;
      const content = event.message?.content;
      if (Array.isArray(content)) toolCalls += content.filter((part) => part?.type === "tool_use").length;
      stage = toolCalls ? "tool_use" : "model_response";
    }
    if (["item.started", "item.updated", "item.completed"].includes(event?.type)
      && ["command_execution", "file_change", "mcp_tool_call", "web_search"].includes(event.item?.type)) {
      if (!codexToolIds.has(event.item.id)) {
        codexToolIds.add(event.item.id);
        toolCalls++;
      }
      stage = "tool_use";
    }
    if (event?.type === "item.completed" && event.item?.type === "agent_message") {
      assistantMessages++;
      stage = "model_response";
    }
    if (event?.type === "result" || event?.type === "turn.completed" || event?.type === "turn.failed") {
      resultSeen = true;
      stage = "result";
    }
  }
  return {
    durationMs: result.durationMs ?? 0, exitCode: result.exitCode,
    stdoutBytes: Buffer.byteLength(result.stdout), stderrBytes: Buffer.byteLength(result.stderr),
    stage, assistantMessages, toolCalls, resultSeen,
  };
}

export function parseWorkerResult(stdout, type, kind) {
  let payload;
  if (type === "claude") {
    const envelope = workerEvents(stdout).findLast((event) => event?.type === "result");
    if (!envelope || envelope.is_error) throw new Error("Worker did not return a result");
    payload = envelope.structured_output ?? JSON.parse(envelope.result);
  } else {
    let text;
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text;
      if (event.type === "turn.failed") throw new Error("Worker turn failed");
    }
    payload = JSON.parse(text);
  }
  const result = resultSchema.parse(payload);
  if (kind === "review" && result.outcome === "done") throw new Error("Review verdict missing");
  if (kind !== "review" && !["done", "needs_input", "blocked"].includes(result.outcome)) throw new Error("Implementation outcome invalid");
  return { ...result, summary: redact(result.summary), verification: redact(result.verification) };
}

export async function executeWorker({ agent, task, prompt, preparedChannel, timeoutMs = 1800000, signal, onSpawn, onProgress, terminalOutput = false }) {
  const progress = createProgressTracker({ onProgress, terminalOutput });
  const env = preparedChannel?.env ?? process.env;
  let codexSandbox;
  if (agent.agentType === "codex") {
    codexSandbox = preparedChannel?.sandboxMode ?? env.KELIVO_BRIDGE_CODEX_SANDBOX ?? (task.kind === "review" ? "read-only" : "workspace-write");
    if (!["read-only", "workspace-write", "danger-full-access"].includes(codexSandbox)) {
      return { ok: false, code: "invalid_cli_configuration", progress: progress.mark("failed") };
    }
  }
  const command = preparedChannel?.executable ?? resolveCli(agent.agentType, env);
  if (!command) return { ok: false, code: "executable_missing", progress: progress.mark("failed") };
  const startedAt = Date.now();
  const codexConfig = ["-c", "features.plugins=false"];
  if (agent.agentType === "codex") {
    // Disabling an absent server creates an invalid transport in Codex's merged config.
    const probe = await runProcess({ command, args: ["mcp", "list", "--json", ...codexConfig], cwd: task.cwd, env,
      timeoutMs: Math.min(timeoutMs, 10000), signal, onSpawn });
    if (probe.code !== "ok" || probe.exitCode !== 0) {
      return { ok: false, code: failureCode(probe), diagnostics: workerDiagnostics(probe),
        progress: progress.mark(["cancelled", "termination_unconfirmed"].includes(probe.code) ? "interrupted" : "failed") };
    }
    try {
      const servers = JSON.parse(probe.stdout);
      if (!Array.isArray(servers)) throw new Error("Invalid server list");
      for (const server of servers) {
        if (server.enabled === false) continue;
        if (typeof server.name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(server.name)) throw new Error("Invalid server name");
        codexConfig.push("-c", `mcp_servers.${server.name}.enabled=false`);
      }
    } catch {
      return { ok: false, code: "invalid_cli_configuration", progress: progress.mark("failed") };
    }
  }
  const args = agent.agentType === "codex"
    ? ["exec", "--json", "--ephemeral", "--sandbox", codexSandbox, "-c", 'approval_policy="never"',
      ...codexConfig, "--output-schema", schemaPath, "-"]
    : ["-p", "--safe-mode", "--no-session-persistence", "--output-format", "stream-json", "--verbose", "--json-schema", await readFile(schemaPath, "utf8"),
      "--permission-mode", "dontAsk", "--strict-mcp-config", "--mcp-config", emptyMcpPath,
      "--tools", task.kind === "review" ? "Read,Glob,Grep,Bash" : "Read,Glob,Grep,Edit,Write,Bash",
      "--allowedTools", task.kind === "review" ? "Read,Glob,Grep,Bash(git diff *),Bash(git status *),Bash(git show *)" : "Read,Glob,Grep,Edit,Write,Bash",
      "--disallowedTools", "Bash(git push*),Bash(ssh*),Bash(scp*)"];
  const model = agent.model ?? preparedChannel?.channel?.model;
  if (model) args.push("--model", model);
  const processResult = await runProcess({ command, args, cwd: task.cwd, env, input: prompt,
    timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)), signal,
    onSpawn: pid => onSpawn?.(pid, { model: model ?? null, effort: null,
      permissionMode: agent.agentType === "claude" ? "dontAsk" : null,
      sandbox: codexSandbox ?? null, approvalPolicy: agent.agentType === "codex" ? "never" : null }), onStdout: progress.write });
  progress.end();
  const diagnostics = workerDiagnostics(processResult);
  if (processResult.code !== "ok" || processResult.exitCode !== 0) {
    return { ok: false, code: failureCode(processResult), diagnostics, progress: progress.mark(["cancelled", "termination_unconfirmed"].includes(processResult.code) ? "interrupted" : "failed") };
  }
  try {
    return { ok: true, result: parseWorkerResult(processResult.stdout, agent.agentType, task.kind), diagnostics, progress: progress.snapshot() };
  } catch {
    return { ok: false, code: "invalid_worker_result", diagnostics, progress: progress.mark("failed") };
  }
}

const execFileAsync = promisify(execFile);

async function git(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.longpaths=true", "-C", cwd, ...args], { encoding: "buffer", windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    return stdout;
  } catch {
    throw new Error("Git snapshot failed");
  }
}

export async function snapshotWorkspace(task) {
  const hash = createHash("sha256");
  hash.update(await git(task.cwd, ["rev-parse", "HEAD"]));
  hash.update(await git(task.cwd, ["diff", "--binary", "--no-ext-diff", "--no-textconv", task.baseCommit]));
  hash.update(await git(task.cwd, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", task.baseCommit]));
  hash.update(await git(task.cwd, ["status", "--porcelain=v1", "-z"]));
  const files = (await git(task.cwd, ["ls-files", "--others", "--exclude-standard", "-z"])).toString("utf8").split("\0").filter(Boolean).sort();
  for (const file of files) {
    const target = path.resolve(task.cwd, file);
    if (!target.startsWith(path.resolve(task.cwd) + path.sep)) throw new Error("Snapshot path outside workspace");
    hash.update("\0" + file + "\0");
    const details = await lstat(target);
    hash.update(details.isSymbolicLink() ? await readlink(target) : await readFile(target));
  }
  return hash.digest("hex");
}

export async function runChecks(task, signal, { onSpawn, runProcess: executeProcess = runProcess } = {}) {
  const results = [];
  for (const check of task.checks ?? []) {
    let command = check.command === "node" ? process.execPath : findExecutable(check.command);
    let args = check.args ?? [];
    if (!command && check.command === "npm") {
      const npm = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
      if (existsSync(npm)) { command = process.execPath; args = [npm, ...args]; }
    }
    if (!command) { results.push({ command: check.command, exitCode: null, code: "executable_missing" }); continue; }
    const result = await executeProcess({ command, args, cwd: task.cwd, timeoutMs: check.timeoutMs ?? 120000, signal, capture: false, onSpawn });
    results.push({ command: check.command, args: check.args, exitCode: result.exitCode, code: result.code });
    // A later check must not replace the lease of a worker whose exit is unconfirmed.
    if (result.code === "termination_unconfirmed" || signal?.aborted) break;
  }
  return results;
}
