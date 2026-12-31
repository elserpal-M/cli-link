import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createDashboard } from "../src/dashboard.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";
import { approvalPreview, APPROVAL_HOOK_TIMEOUT_S } from "../src/native-approvals.mjs";
import { startupChoices } from "../src/cli-startup.mjs";
import { observeTerminalEvent, readTerminalActivity, readNativeApproval, respondNativeApproval,
  waitForNativeApproval, installTerminalHooks, clearStaleNativeApproval } from "../src/terminal-activity.mjs";

async function fixture(t, agentType = "codex") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-approval-"));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });
  const record = { schemaVersion: 1, id: randomUUID(), runId: randomUUID(), project: "approval-fixture",
    agentType, agentId: "terminal-fixture", nativeSessionId: randomUUID(), status: "running", cliPid: process.pid,
    startup: { mode: "saved", panelApprovals: true }, cwd: path.join(directory, "workspace"),
    homeDirectory: path.join(directory, "home"), root: path.join(directory, "data") };
  const file = path.join(record.root, ".runtime", "terminals", record.project, record.id + ".json");
  await mkdir(path.dirname(file), { recursive: true });
  await mkdir(record.homeDirectory); await mkdir(record.cwd);
  const save = () => writeFile(file, JSON.stringify(record));
  await save();
  let clock = Date.now();
  const identity = { project: record.project, terminalId: record.id, runId: record.runId };
  const event = { hook_event_name: "PermissionRequest", session_id: record.nativeSessionId, cwd: record.cwd,
    tool_name: "Bash", tool_input: { command: "git status --short", description: "Inspect the workspace" } };
  const deps = { now: () => clock, listTasks: async () => [], readMessages: async () => [] };
  const begin = (extra = {}) => observeTerminalEvent(record.root, identity, { ...event, ...extra }, deps);
  const input = pending => ({ ...identity, sessionId: pending.sessionId, approvalId: pending.id,
    requestId: "approval-click", choice: "allow" });
  return { directory, record, file, identity, event, deps, begin, input, save, advance: ms => { clock += ms; } };
}

for (const client of ["codex", "claude"]) test(client + " panel decision reaches only the waiting hook once", async t => {
  const f = await fixture(t, client), { approval } = await f.begin();
  const item = await readNativeApproval(f.record.root, f.input(approval), f.deps);
  assert.equal(item.canAllow, true); assert.match(item.preview, /git status/);
  const activity = await readTerminalActivity(f.record, f.deps);
  assert.equal(activity.approval.id, approval.id);
  assert.doesNotMatch(JSON.stringify(activity), /git status|Inspect the workspace/);
  const saved = await respondNativeApproval(f.record.root, f.input(approval), f.deps);
  assert.equal(saved.duplicate, false);
  assert.equal((await respondNativeApproval(f.record.root, f.input(approval), f.deps)).duplicate, true);
  const output = await waitForNativeApproval(f.record.root, f.identity, approval, f.deps);
  assert.deepEqual(output, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
  assert.deepEqual(await waitForNativeApproval(f.record.root, f.identity, approval, f.deps), {});
  assert.doesNotMatch(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"), /git status/);
});

test("native and denied choices do not grant a permission or change its mode", async t => {
  for (const choice of ["native", "deny"]) {
    const f = await fixture(t), { approval } = await f.begin();
    await respondNativeApproval(f.record.root, { ...f.input(approval), choice }, f.deps);
    const output = await waitForNativeApproval(f.record.root, f.identity, approval, f.deps);
    assert.deepEqual(output, choice === "native" ? {} : { hookSpecificOutput: { hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: "Denied in CLI Link." } } });
    assert.deepEqual(JSON.parse(await readFile(f.file, "utf8")), f.record);
  }
});

test("manual windows keep short nonblocking hooks and no panel request", async t => {
  const f = await fixture(t); f.record.startup.mode = "manual"; await f.save();
  assert.equal((await f.begin()).approval, undefined);
  await installTerminalHooks(f.record);
  const hooks = JSON.parse(await readFile(path.join(f.record.homeDirectory, "hooks.json"), "utf8"));
  assert.equal(hooks.hooks.PermissionRequest[0].hooks[0].timeout, 15);
  f.record.startup.mode = "saved"; await f.save(); await installTerminalHooks(f.record);
  const enabled = JSON.parse(await readFile(path.join(f.record.homeDirectory, "hooks.json"), "utf8"));
  assert.equal(enabled.hooks.PermissionRequest[0].hooks[0].timeout, APPROVAL_HOOK_TIMEOUT_S);
  assert.equal(enabled.hooks.PermissionRequest[0].hooks[0].async, undefined);
  assert.throws(() => startupChoices("codex", { panelApprovals: "yes" }), { code: "invalid_request" });
});

test("later stop, another request, run change, expiry and dead hook invalidate a decision", async t => {
  for (const change of ["stop", "request", "run", "expiry", "dead"]) {
    const f = await fixture(t), { approval } = await f.begin();
    if (change === "stop") await f.begin({ hook_event_name: "Interrupt" });
    if (change === "request") await f.begin({ tool_input: { command: "different" } });
    if (change === "run") { f.record.runId = randomUUID(); await f.save(); }
    if (change === "expiry") f.advance(600001);
    const deps = change === "dead" ? { ...f.deps, isAlive: () => false } : f.deps;
    await assert.rejects(respondNativeApproval(f.record.root, f.input(approval), deps), { code: "approval_expired" }, change);
    assert.deepEqual(await waitForNativeApproval(f.record.root, f.identity, approval, deps), {}, change);
  }
});

test("a decision saved before interruption is not consumed after interruption", async t => {
  const f = await fixture(t), { approval } = await f.begin();
  await respondNativeApproval(f.record.root, f.input(approval), f.deps);
  await f.begin({ hook_event_name: "Interrupt" });
  assert.deepEqual(await waitForNativeApproval(f.record.root, f.identity, approval, f.deps), {});
});

test("only one concurrent decision wins and the same id cannot be reused with a different choice", async t => {
  const f = await fixture(t), { approval } = await f.begin(), input = f.input(approval);
  const results = await Promise.allSettled([respondNativeApproval(f.record.root, input, f.deps),
    respondNativeApproval(f.record.root, { ...input, requestId: "other-click", choice: "deny" }, f.deps)]);
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(results.find(x => x.status === "rejected").reason.code, "approval_already_answered");
  await assert.rejects(respondNativeApproval(f.record.root, { ...input, sessionId: randomUUID() }, f.deps), { code: "approval_expired" });
});

test("redacted, oversized and unavailable arguments require native approval", async t => {
  const f = await fixture(t);
  for (const input of [{ command: "echo sk-" + "X".repeat(25) }, { password: "private-fixture" }, { command: "X".repeat(9000) }, null]) {
    const { approval } = await f.begin({ tool_input: input });
    const item = await readNativeApproval(f.record.root, f.input(approval), f.deps);
    assert.equal(item.canAllow, false);
    assert.doesNotMatch(item.preview, /private-fixture|sk-XXX/);
    await assert.rejects(respondNativeApproval(f.record.root, f.input(approval), f.deps), { code: "approval_native_required" });
  }
  assert.equal(approvalPreview({ command: "git status" }).canAllow, true);
});

test("credential fields and shell assignments never leave any of the value in a persisted preview", async t => {
  const f = await fixture(t);
  const secret = "CREDENTIAL_FIXTURE first second";
  for (const input of [
    { refresh_token: secret }, { refreshToken: secret }, { AWS_SECRET_ACCESS_KEY: secret },
    { environment: { clientSecret: secret } }, { headers: { Authorization: secret } },
    { command: `AWS_SECRET_ACCESS_KEY='${secret}' run` },
    { command: `$env:AWS_SECRET_ACCESS_KEY = "${secret}"` },
    { command: `run password="${secret}"` }, { command: `run --refresh-token '${secret}'` },
    { command: `run --password "${secret}\nthird"` },
    { command: `curl --data token=${secret} https://example.invalid` },
    { command: `curl --header Authorization:Basic-${secret} https://example.invalid` },
    { command: `curl --data --header api_key=${secret} https://example.invalid` },
  ]) {
    const { approval } = await f.begin({ tool_input: input });
    const detail = await readNativeApproval(f.record.root, f.input(approval), f.deps);
    assert.equal(detail.canAllow, false);
    assert.doesNotMatch(detail.preview, /CREDENTIAL_FIXTURE|first|second|third/);
    assert.doesNotMatch(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"), /CREDENTIAL_FIXTURE|first|second|third/);
    await assert.rejects(respondNativeApproval(f.record.root, f.input(approval), f.deps), { code: "approval_native_required" });
  }
  assert.equal(approvalPreview({ command: "git status --short", description: "Inspect files" }).canAllow, true);
});

test("timeout and early hook errors clear only the waiting request's preview", async t => {
  for (const scenario of ["already-expired", "timeout", "error"]) await t.test(scenario, async t => {
    const f = await fixture(t), { approval } = await f.begin();
    if (scenario === "already-expired") f.advance(600001);
    const waiting = waitForNativeApproval(f.record.root, f.identity, approval, { ...f.deps, sleep: async () => {
      if (scenario === "error") throw new Error("synthetic wait failed");
      f.advance(600001);
    } });
    if (scenario === "error") await assert.rejects(waiting, /synthetic wait failed/);
    else assert.deepEqual(await waiting, {});
    const persisted = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"));
    assert.equal(persisted.approval.state, "native");
    assert.equal(persisted.approval.preview, undefined);
    assert.equal(persisted.approval.canAllow, false);
    assert.equal((await readTerminalActivity(f.record, f.deps)).approval.state, "native");
    await assert.rejects(readNativeApproval(f.record.root, f.input(approval), f.deps), { code: "approval_expired" });
  });
});

test("late hook cleanup preserves a newer request, session or run", async t => {
  for (const change of ["request", "session", "run"]) await t.test(change, async t => {
    const f = await fixture(t), { approval } = await f.begin();
    let later;
    await waitForNativeApproval(f.record.root, f.identity, approval, { ...f.deps, sleep: async () => {
      if (change === "run") f.record.runId = randomUUID();
      if (change === "session") f.record.nativeSessionId = randomUUID();
      await f.save();
      later = await observeTerminalEvent(f.record.root, { ...f.identity, runId: f.record.runId },
        { ...f.event, session_id: f.record.nativeSessionId, tool_input: { command: "new-request-marker" } }, f.deps);
      f.advance(600001);
    } });
    const persisted = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"));
    assert.equal(persisted.approval.id, later.approval.id);
    assert.equal(persisted.approval.state, "pending");
    assert.match(persisted.approval.preview, /new-request-marker/);
  });
});

test("the local monitor removes expired or abandoned previews and leaves a live request untouched", async t => {
  const f = await fixture(t), { approval } = await f.begin();
  const file = path.join(f.record.homeDirectory, "bridge-activity.json");
  const before = await readFile(file, "utf8");
  await clearStaleNativeApproval(f.record, f.deps);
  assert.equal(await readFile(file, "utf8"), before);
  f.advance(600001);
  await clearStaleNativeApproval(f.record, f.deps);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.approval.id, approval.id);
  assert.equal(stored.approval.state, "native");
  assert.equal(stored.approval.preview, undefined);
  await f.begin();
  await clearStaleNativeApproval(f.record, { ...f.deps, isAlive: () => false });
  assert.doesNotMatch(await readFile(file, "utf8"), /git status|Inspect the workspace/);
});

test("monitor clears an orphaned approval after the terminal changes run or session", async t => {
  for (const change of ["run", "session"]) for (const reason of ["dead-hook", "expired"]) await t.test(`${change}/${reason}`, async t => {
    const f = await fixture(t), { approval } = await f.begin();
    const oldRunId = f.record.runId, oldSessionId = f.record.nativeSessionId;
    if (change === "run") f.record.runId = randomUUID();
    else f.record.nativeSessionId = randomUUID();
    f.record.status = "error"; // The replacement never reached its first lifecycle hook.
    await f.save();
    if (reason === "expired") f.advance(600001);
    const deps = reason === "dead-hook" ? { ...f.deps, isAlive: () => false } : f.deps;
    assert.equal(await readTerminalActivity(f.record, deps), null);
    await clearStaleNativeApproval(f.record, deps);
    const stored = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"));
    assert.equal(stored.runId, oldRunId); assert.equal(stored.sessionId, oldSessionId);
    assert.equal(stored.approval.id, approval.id); assert.equal(stored.approval.state, "native");
    assert.equal(stored.approval.preview, undefined); assert.equal(stored.approval.canAllow, false);
    assert.equal(await readTerminalActivity(f.record, deps), null);
  });
});

test("a stale monitor record cannot clear a live request after a lifecycle change", async t => {
  for (const change of ["status", "run", "session"]) await t.test(change, async t => {
    const f = await fixture(t); await f.begin();
    const previous = { ...f.record, status: "exited", cliPid: null };
    if (change === "run") f.record.runId = randomUUID();
    else if (change === "session") f.record.nativeSessionId = randomUUID();
    await f.save();
    await observeTerminalEvent(f.record.root, { ...f.identity, runId: f.record.runId },
      { ...f.event, session_id: f.record.nativeSessionId, tool_input: { command: "new-request-marker" } }, f.deps);
    const file = path.join(f.record.homeDirectory, "bridge-activity.json"), before = await readFile(file, "utf8");
    await clearStaleNativeApproval(previous, f.deps);
    assert.equal(await readFile(file, "utf8"), before);
  });
});

async function dashboard(t, f, readOnly = false) {
  const server = createDashboard({ root: f.record.root, project: f.record.project, readOnly });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const session = await fetch(origin + "/api/session").then(r => r.json());
  return { origin, headers: { Origin: origin, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken } };
}

test("HTTP approval enforces local token, readonly, exact identity and lost response replay", async t => {
  const f = await fixture(t), { approval } = await f.begin();
  const { terminalId, ...input } = f.input(approval);
  const { origin, headers } = await dashboard(t, f);
  const endpoint = origin + "/api/terminals/" + f.record.id + "/approval";
  const get = new URLSearchParams(Object.fromEntries(["project", "runId", "sessionId", "approvalId"].map(k => [k, input[k]])));
  assert.equal((await fetch(endpoint + "?" + get)).status, 200);
  assert.equal((await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })).status, 403);
  const ro = await dashboard(t, f, true);
  assert.equal((await fetch(ro.origin + "/api/terminals/" + f.record.id + "/approval",
    { method: "POST", headers: ro.headers, body: JSON.stringify(input) })).status, 403);
  for (let n = 0; n < 2; n++) {
    const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).duplicate, n === 1);
  }
  assert.equal((await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ ...input, choice: "deny" }) })).status, 409);
});

test("real hook subprocess waits for panel input and prints native decision JSON", async t => {
  const f = await fixture(t, "claude");
  const script = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
  const child = spawn(process.execPath, [script, "--root", f.record.root, "--project", f.record.project,
    "--terminal-id", f.record.id, "--run-id", f.record.runId], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = ""; child.stdout.on("data", data => { stdout += data; });
  const exit = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", code => resolve(code)); });
  child.stdin.end(JSON.stringify(f.event));
  let pending;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const observed = await readTerminalActivity(f.record);
    if (observed?.approval) { pending = observed.approval; break; }
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(pending); assert.equal(stdout, "");
  await respondNativeApproval(f.record.root, f.input(pending));
  assert.equal(await exit, 0);
  assert.equal(JSON.parse(stdout).hookSpecificOutput.decision.behavior, "allow");
});

test("an abruptly killed hook's preview is removed by the existing monitor cleanup", async t => {
  const f = await fixture(t, "claude");
  const script = fileURLToPath(new URL("../scripts/terminal-hook.mjs", import.meta.url));
  const child = spawn(process.execPath, [script, "--root", f.record.root, "--project", f.record.project,
    "--terminal-id", f.record.id, "--run-id", f.record.runId], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exit = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  child.stdin.end(JSON.stringify(f.event));
  let pending;
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    pending = (await readTerminalActivity(f.record))?.approval;
    if (pending) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(pending);
  // Pin a known lock owner before killing the child. A scan while that owner still
  // holds the lock must defer; the next scan may clean up after the owner releases it.
  const release = await acquireDirectoryLock(path.join(f.record.homeDirectory, ".bridge-activity.lock"), { waitMs: 1500 });
  try {
    child.kill("SIGKILL");
    await exit;
    await assert.rejects(clearStaleNativeApproval(f.record), { code: "LOCK_BUSY" });
    assert.equal((await readTerminalActivity(f.record)).approval.state, "pending");
  } finally { await release(); }
  await clearStaleNativeApproval(f.record);
  const persisted = JSON.parse(await readFile(path.join(f.record.homeDirectory, "bridge-activity.json"), "utf8"));
  assert.equal(persisted.approval.id, pending.id);
  assert.equal(persisted.approval.state, "native");
  assert.equal(persisted.approval.preview, undefined);
});
