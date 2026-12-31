import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";

function gate() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("dashboard drain waits for every monitor and shares repeated close calls", { timeout: 10000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-dashboard-drain-"));
  const names = ["wake", "inbox", "diagnostics", "schedule", "updates"], calls = [];
  const gates = Object.fromEntries(names.map(name => [name, gate()]));
  const service = name => ({ close() { calls.push(name); return gates[name].promise; } });
  const server = createDashboard({ root, project: "drain",
    desktopWakeService: { monitor: () => service("wake") }, terminalService: { monitor: () => service("inbox") },
    diagnosticsService: { monitor: () => service("diagnostics") }, scheduleService: { monitor: () => service("schedule") },
    updateService: { getStatus: () => ({ configured: false }), ...service("updates") },
  });
  t.after(async () => {
    for (const current of Object.values(gates)) current.resolve();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await server.closeBackground();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => server.close(resolve));
  const drain = server.closeBackground();
  assert.equal(server.closeBackground(), drain);
  assert.deepEqual(calls, names);
  let finished = false; drain.then(() => { finished = true; });
  for (const name of names.slice(0, -1)) {
    gates[name].resolve(); await new Promise(setImmediate);
    assert.equal(finished, false, "HTTP close and partial drains must not finish background shutdown");
  }
  gates.updates.resolve(); await drain;
  assert.equal(finished, true); assert.deepEqual(calls, names);
});

test("sync and async close failures are collected only after the remaining services drain", { timeout: 10000 }, async t => {
  const held = gate(), calls = [], syncError = new Error("synthetic sync close"), asyncError = new Error("synthetic async close");
  const server = createDashboard({ root: "unused-synthetic-drain", project: "drain",
    desktopWakeService: { monitor: () => ({ close() { calls.push("wake"); throw syncError; } }) },
    terminalService: { monitor: () => ({ close() { calls.push("inbox"); return held.promise; } }) },
    diagnosticsService: { monitor: () => ({ async close() { calls.push("diagnostics"); throw asyncError; } }) },
    scheduleService: { monitor: () => ({ close() { calls.push("schedule"); } }) },
    updateService: { getStatus: () => ({}), close() { calls.push("updates"); } },
  });
  t.after(async () => { held.resolve(); if (server.listening) await new Promise(resolve => server.close(resolve)); await server.closeBackground().catch(() => {}); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => server.close(resolve));
  let settled = false;
  const result = server.closeBackground().catch(error => { settled = true; return error; });
  await new Promise(setImmediate);
  assert.deepEqual(calls, ["wake", "inbox", "diagnostics", "schedule", "updates"]); assert.equal(settled, false);
  held.resolve(); const error = await result;
  assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, [syncError, asyncError]);
  await assert.rejects(server.closeBackground(), error);
});

test("read-only and never-listened dashboards close only their existing services", async () => {
  for (const listen of [false, true]) {
    let updates = 0;
    const neverStart = { monitor: () => assert.fail("read-only monitor must not start") };
    const server = createDashboard({ root: "unused-readonly-drain", project: "drain", readOnly: true,
      desktopWakeService: neverStart, terminalService: neverStart, diagnosticsService: neverStart, scheduleService: neverStart,
      updateService: { getStatus: () => ({}), close() { updates++; } },
    });
    if (listen) await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    await new Promise(resolve => server.close(resolve));
    await server.closeBackground(); await server.closeBackground(); assert.equal(updates, 1);
  }
});
