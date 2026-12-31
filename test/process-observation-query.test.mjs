import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import test from "node:test";
import { readWindowsProcessStartTimes, processStartedAfter } from "../src/process-observation.mjs";

test("Windows process creation times identify an owned child and omit it after exit", { skip: process.platform !== "win32" }, async t => {
  const before = Date.now();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  await once(child, "spawn");
  const after = Date.now();
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit"); child.kill(); await exited;
  });
  const starts = await readWindowsProcessStartTimes([process.pid, child.pid]);
  const birth = Date.parse(starts.find(row => row.pid === child.pid)?.startedAt);
  assert.ok(birth >= before && birth <= after, "creation time belongs to the actual spawn interval");
  assert.ok(starts.some(row => row.pid === process.pid));
  assert.equal(processStartedAfter(child.pid, new Date(before - 5000).toISOString(), starts), true);
  assert.equal(processStartedAfter(child.pid, new Date(after).toISOString(), starts), false);
  const exited = once(child, "exit"); child.kill(); await exited;
  for (const order of [[process.pid, child.pid], [child.pid, process.pid]]) {
    const remaining = await readWindowsProcessStartTimes(order);
    assert.deepEqual(remaining, starts.filter(row => row.pid === process.pid));
    assert.equal(processStartedAfter(child.pid, new Date(before - 5000).toISOString(), remaining), false);
  }
});

test("a stalled process-query child is terminated by the caller's shorter timeout", async () => {
  let child, timeoutError, queryBudget;
  const result = await readWindowsProcessStartTimes([process.pid], {
    platform: "win32", timeoutMs: 100, clock: () => 0,
    exec: async (_file, _args, options) => {
      queryBudget = options.timeout;
      const execution = promisify(execFile)(process.execPath, ["-e", "setTimeout(() => process.stdout.write('[]'), 30000)"], options);
      child = execution.child;
      try { return await execution; }
      catch (error) { timeoutError = error; throw error; }
    },
  });
  assert.equal(queryBudget, 100);
  assert.equal(timeoutError?.killed, true);
  assert.ok(child.exitCode !== null || child.signalCode !== null);
  assert.deepEqual(result, [], "A timeout supplies no evidence that a lock owner died");
});

test("an exhausted process-query budget does not start an unbounded child", async () => {
  let started = false;
  assert.deepEqual(await readWindowsProcessStartTimes([process.pid], {
    platform: "win32", timeoutMs: 0, exec: async () => { started = true; return { stdout: "[]" }; },
  }), []);
  assert.equal(started, false, "No time remains to observe process identity");
});

test("ordinary process queries keep the existing five-second ceiling", async () => {
  const budgets = [];
  for (const timeoutMs of [undefined, 15000]) {
    assert.deepEqual(await readWindowsProcessStartTimes([process.pid], {
      platform: "win32", timeoutMs, clock: () => 0, exec: async (_file, _args, options) => {
        budgets.push(options.timeout);
        return { stdout: "[]" };
      },
    }), []);
  }
  assert.deepEqual(budgets, [5000, 5000]);
});
