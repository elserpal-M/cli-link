import { stat } from "node:fs/promises";
import { resolveNativeExecutable } from "./cli-installation.mjs";
import { runProcess } from "./process-runner.mjs";

const probes = new Map();
export async function codexQueueAvailable(deps = {}) {
  if (deps.codexQueueAvailable !== undefined) return deps.codexQueueAvailable;
  const executable = await resolveNativeExecutable("codex", { env: deps.baseEnv ?? process.env, installationRoot: deps.installationRoot });
  if (!executable) return false;
  const modified = await stat(executable.path).then(s => s.mtimeMs, () => null);
  const key = `${executable.path}:${modified}`;
  if (!probes.has(key)) probes.set(key, runProcess({ command: executable.path, args: ["queue", "--help"], timeoutMs: 5000 })
    .then(result => result.exitCode === 0 && /--thread/.test(result.stdout) && /--message/.test(result.stdout)));
  return probes.get(key);
}

export async function queueCodexMessage(record, message, deps = {}) {
  const baseEnv = deps.baseEnv ?? process.env;
  const executable = await resolveNativeExecutable("codex", { installationRoot: record.installationRoot, env: baseEnv });
  if (!executable || !await codexQueueAvailable({ ...deps, installationRoot: record.installationRoot })) return { state: "unconfirmed", code: "codex_queue_unavailable" };
  // Address the existing native session's queue; this never resumes another process.
  const env = codexSessionEnvironment(record, baseEnv);
  const result = await (deps.runQueueProcess ?? runProcess)({ command: executable.path,
    args: ["queue", "--thread", record.nativeSessionId, "--message", message, "-c", "features.plugins=false"], cwd: record.cwd, env, timeoutMs: 20000 });
  return { state: result.code === "ok" && result.exitCode === 0 ? "queued" : "unconfirmed",
    code: result.code === "ok" && result.exitCode === 0 ? null : "codex_queue_unconfirmed" };
}

export function codexSessionEnvironment(record, baseEnv = process.env) {
  const env = { ...baseEnv, CODEX_HOME: record.homeDirectory };
  for (const key of Object.keys(env)) if (/^(?:OPENAI_|ANTHROPIC_|CODEX_CLI_CHANNEL_KEY$|CODEX_THREAD_ID$|CODEX_BIN$|CODEX_APP_)/i.test(key)) delete env[key];
  return env;
}
