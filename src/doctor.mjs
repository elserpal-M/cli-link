#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listAgents, listTasks } from "./workflow.mjs";
import { listPackets } from "./store.mjs";
import { resolveCli } from "./worker.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(directory, "..", "..", "shared");
const projectPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function version(command, args = ["--version"]) {
  if (!command) return { present: false, version: null, error: "executable_missing" };
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 10000 });
  if (result.error || result.status !== 0) {
    return { present: true, version: null, error: result.error?.code ?? `exit_${result.status}` };
  }
  const output = String(result.stdout || result.stderr || "").trim().split(/\r?\n/)[0].slice(0, 240);
  return { present: true, version: output || "unknown", error: null };
}

async function stateHealth(root, project) {
  const projectRoot = path.join(root, project);
  const statePath = path.join(projectRoot, "workflow-state.json");
  const result = { state: { present: existsSync(statePath), valid: null, revision: null }, agents: [], tasks: [], packets: 0 };
  if (result.state.present) {
    try {
      const state = JSON.parse(await readFile(statePath, "utf8"));
      result.state.valid = state.schemaVersion === 2 && Array.isArray(state.agents) && Array.isArray(state.tasks) && Array.isArray(state.messages) && Array.isArray(state.packets);
      result.state.revision = Number.isInteger(state.revision) ? state.revision : null;
    } catch {
      result.state.valid = false;
    }
  }
  result.agents = (await listAgents(root, project)).map(({ agentId, agentType, effectiveStatus, quality, stale, coolingDown, failureCount, lastFailureCode }) => ({ agentId, agentType, effectiveStatus, quality, stale, coolingDown, failureCount, lastFailureCode: lastFailureCode ?? null }));
  result.tasks = (await listTasks(root, project)).map(({ id, kind, status, attempts, maxAttempts, assignedAgentId, workflowId, run }) => ({ id, kind, status, attempts, maxAttempts, assignedAgentId, workflowId, hasRunLease: Boolean(run) }));
  result.packets = (await listPackets(root, project, { limit: 100 })).length;
  return result;
}

export async function runDoctor({ root = process.env.KELIVO_BRIDGE_ROOT || defaultRoot, project = null } = {}) {
  const git = version(process.platform === "win32" ? "git.exe" : "git");
  const checks = {
    node: { present: true, version: process.version, error: null },
    git,
    codex: version(resolveCli("codex")),
    claude: version(resolveCli("claude")),
  };
  const report = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    root: path.resolve(root),
    checks,
    project: null,
    ok: Boolean(checks.node.present && checks.git.present && checks.git.error === null),
    modelTraffic: "none",
  };
  if (project !== null) {
    if (typeof project !== "string" || !projectPattern.test(project)) throw new Error("Invalid project");
    report.project = { id: project, ...(await stateHealth(root, project)) };
    report.ok = report.ok && report.project.state.valid !== false;
  }
  return report;
}

function parseArgs(argv) {
  const options = { root: process.env.KELIVO_BRIDGE_ROOT || defaultRoot, project: null, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--root" || arg === "--project") options[arg.slice(2)] = argv[++index];
    else if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error("Unknown argument: " + arg);
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log("node src/doctor.mjs [--project ID] [--root PATH] [--json]");
    else {
      const report = await runDoctor(options);
      console.log(options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2));
      if (!report.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
