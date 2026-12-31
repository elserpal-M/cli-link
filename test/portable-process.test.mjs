import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { temporary } from "../fixtures/portable-package.mjs";
import { startIndependentProcess } from "../src/portable-process.mjs";
import { recordLifecycle } from "../src/portable-lifecycle.mjs";
import { delay } from "../src/portable-state.mjs";
import { isProcessAlive } from "../src/lock.mjs";

test("Windows independent launch preserves literal arguments and the current user's home", { skip: process.platform !== "win32" }, async (t) => {
  const root = await temporary(t), cwd = path.join(root, "中文 空格 & literal");
  await mkdir(cwd);
  const output = path.join(cwd, "result.json"), script = path.join(cwd, "child.mjs");
  await writeFile(script, 'import fs from "node:fs"; import os from "node:os"; fs.writeFileSync(process.argv[2], JSON.stringify({args:process.argv.slice(3),home:os.homedir(),user:os.userInfo().username,cwd:process.cwd()})); setTimeout(() => {}, 250);');
  const args = ["空格 value", 'literal"quote', "trailing\\", "$(literal)&%PATH%", ""];
  const account = os.userInfo();
  const callerProfile = path.join(root, "temporary caller profile");
  await mkdir(callerProfile);
  const run = promisify(execFile);
  const pid = await startIndependentProcess(process.execPath, [script, output, ...args], { cwd,
    exec: (program, argv, options) => run(program, argv, { ...options, env: { ...process.env, USERPROFILE: callerProfile } }),
  });
  assert.ok(Number.isInteger(pid) && pid > 0);
  let data;
  for (let i = 0; i < 100; i++) {
    try { data = JSON.parse(await readFile(output, "utf8")); break; } catch { await delay(100); }
  }
  // Writing the result does not release the detached process's working directory.
  // Wait for exit before temporary() removes it; the fixture keeps that gap observable.
  const exitDeadline = Date.now() + 10000;
  while (isProcessAlive(pid) && Date.now() < exitDeadline) await delay(25);
  assert.equal(isProcessAlive(pid), false, "the detached fixture exits before its directory is removed");
  assert.deepEqual(data?.args, args);
  assert.equal(data.user, account.username);
  assert.equal(data.home.toLowerCase(), account.homedir.toLowerCase());
  assert.equal(data.cwd, cwd);
});

test("independent launch errors do not leak command lines or system errors", async () => {
  await assert.rejects(startIndependentProcess("private-program", ["private-argument"], { cwd: "private-folder", platform: "win32", exec: async () => { throw new Error("private-error"); } }), { code: "host_start_failed" });
});

test("lifecycle diagnostics whitelist fields and bound the retained log", async (t) => {
  const root = await temporary(t), instanceId = randomUUID();
  recordLifecycle(root, "private-event", { instanceId });
  recordLifecycle(root, "ready", { instanceId, error: "private-error", command: "private-command", writeCode: "EPERM" });
  const file = path.join(root, "state/lifecycle.jsonl"), row = JSON.parse((await readFile(file, "utf8")).trim());
  assert.deepEqual(Object.keys(row).sort(), ["at", "event", "instanceId", "pid"]);
  recordLifecycle(root, "update_state_write_failed", { writeCode: "private-content" });
  const failure = JSON.parse((await readFile(file, "utf8")).trim().split("\n").at(-1));
  assert.equal(failure.writeCode, "other");
  assert.doesNotMatch(JSON.stringify(failure), /private-content/);
  await writeFile(file, "x".repeat(256 * 1024));
  recordLifecycle(root, "process_exit", { instanceId, exitCode: 1 });
  assert.equal((await readFile(file + ".1")).length, 256 * 1024);
  assert.equal(JSON.parse((await readFile(file, "utf8")).trim()).exitCode, 1);
});
