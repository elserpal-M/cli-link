import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { schedulePass } from "../src/coordinator.mjs";
import { createWorkflow, listTasks, registerAgent } from "../src/workflow.mjs";
import { resolveCli } from "../src/worker.mjs";
import { isProcessAlive } from "../src/lock.mjs";

if (process.argv[2] !== "--live") throw new Error("Pass --live to authorize two bounded CLI worker attempts on a synthetic repository.");
const temporary = await mkdtemp(path.join(os.tmpdir(), "kelivo-live-smoke-"));
const source = path.join(temporary, "source");
const root = path.join(temporary, "bridge");
const project = "live-smoke";
const reportPath = fileURLToPath(new URL("../.local/live-smoke-report.json", import.meta.url));
const report = { at: new Date().toISOString(), syntheticRepository: true, maxWorkerAttempts: 2, actions: [], passed: false };
function git(args) {
  const result = spawnSync("git", ["-C", source, "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", windowsHide: true, timeout: 30000 });
  if (result.status !== 0 || result.error) throw new Error("Fixture Git command failed: " + args[0]);
  return result.stdout.trim();
}

try {
  await mkdir(source);
  const baseline = "export function sum(a, b) { return a - b; }\n";
  await writeFile(path.join(source, "sum.mjs"), baseline);
  await writeFile(path.join(source, "sum.test.mjs"), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { sum } from './sum.mjs';\ntest('sum', () => { assert.equal(sum(2, 3), 5); assert.equal(sum(-2, 3), 1); assert.equal(sum(0, 0), 0); });\n");
  git(["init", "--quiet"]);
  git(["add", "sum.mjs", "sum.test.mjs"]);
  git(["-c", "user.name=bridge-smoke", "-c", "user.email=bridge-smoke@example.invalid", "commit", "--quiet", "-m", "Synthetic smoke baseline"]);
  for (const [agentId, agentType] of [["codex-cli", "codex"], ["claude-code", "claude"]]) {
    if (!resolveCli(agentType)) throw new Error("Missing local CLI: " + agentType);
    await registerAgent(root, { project, agentId, agentType, capabilities: ["implement", "review"], quality: "unknown" });
  }
  await createWorkflow(root, {
    project, title: "Synthetic sum fix", cwd: source,
    goal: "Fix sum.mjs so sum returns the arithmetic sum of its two numeric inputs. Change only sum.mjs, preserve the tests, and run node --test sum.test.mjs. This repository is a synthetic bridge smoke fixture.",
    reviewGoal: "Review the cumulative change to sum.mjs against the baseline. Confirm only the arithmetic defect was fixed and sum.test.mjs is unchanged. Use the supplied implementation check evidence; do not edit files or run write-producing commands.",
    requireCrossReview: true, maxAttempts: 2, maxReviewRounds: 1,
    checks: [{ command: "node", args: ["--test", "sum.test.mjs"], timeoutMs: 30000 }],
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const action = await schedulePass({ root, project, execute: true, native: false, timeoutMs: 120000 });
    report.actions.push(action);
    console.log(JSON.stringify(action));
    if (["waiting_for_channel", "blocked", "needs_attention"].includes(action.action)) break;
  }
  const tasks = await listTasks(root, project);
  report.tasks = tasks.map(({ kind, status, attempts, assignedAgentId, reviewDecision }) => ({ kind, status, attempts, assignedAgentId, reviewDecision }));
  report.sourceUnchanged = git(["status", "--porcelain"]) === "" && await readFile(path.join(source, "sum.mjs"), "utf8") === baseline;
  report.passed = tasks.every((task) => task.status === "completed") && tasks.find((task) => task.kind === "review")?.reviewDecision === "approved" && report.sourceUnchanged;
  if (tasks.some((task) => isProcessAlive(task.run?.workerPid))) report.retainedWorkspace = temporary;
} catch (error) {
  report.error = error.message;
} finally {
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
  if (!report.retainedWorkspace) await rm(temporary, { recursive: true, force: true });
}
console.log(JSON.stringify({ passed: report.passed, reportPath }));
if (!report.passed) process.exitCode = 1;
