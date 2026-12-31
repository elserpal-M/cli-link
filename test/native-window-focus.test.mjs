import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";
import { focusNativeWindow, nativeWindowFocusCommand } from "../src/terminals.mjs";

const runId = "11111111-2222-4333-8444-555555555555";
const launched = "2026-11-10T00:00:00.000Z", recorded = "2026-11-10T00:00:01.000Z";
const fixture = () => ({ agentType: "codex", runId, runnerPid: 1234, launchRequestedAt: launched,
  title: "Same title ; new-tab", windowKey: "stale-window-name",
  history: [{ event: "runner_started", runId, runnerPid: 1234, at: recorded }] });
const commandOptions = { powershellExecutable: "fixture-powershell.exe" };

test("showing a run targets its recorded process, never a window name or tab index", () => {
  const original = fixture(), renamed = { ...original, title: "Changed title", windowKey: "new-window-name" };
  const command = nativeWindowFocusCommand(original, commandOptions);
  assert.deepEqual(command, nativeWindowFocusCommand(renamed, commandOptions));
  assert.equal(command.command, "fixture-powershell.exe");
  for (const [flag, value] of [["-RunnerProcessId", "1234"], ["-LaunchRequestedAt", launched], ["-RunnerRecordedAt", recorded]])
    assert.equal(command.args[command.args.indexOf(flag) + 1], value);
  assert.doesNotMatch(JSON.stringify(command), /wt\.exe|--window|focus-tab|new-window-name|stale-window-name|Same title/);
});

test("missing, stale, or inconsistent runner identity cannot produce a native command", () => {
  for (const change of [{ runnerPid: null }, { runnerPid: -1 }, { runnerPid: 1.5 }, { history: [] }, { runId: "unknown" },
    { launchRequestedAt: "invalid" }, { launchRequestedAt: "2026-11-11T00:00:00Z" },
    { history: [{ event: "runner_started", runId, runnerPid: 9999, at: recorded }] },
    { history: [{ event: "runner_started", runId: "66666666-2222-4333-8444-555555555555", runnerPid: 1234, at: recorded }] }])
    assert.throws(() => nativeWindowFocusCommand({ ...fixture(), ...change }, commandOptions), { code: "focus_unavailable" });
});

test("grouped runs still require exact tab identity without invoking a helper", async () => {
  const record = { ...fixture(), nativeWindowGroup: { schemaVersion: 1, ownerKind: "desktop_agent", ownerId: "controller", key: "bridge-desktop-" + "a".repeat(32) } };
  assert.throws(() => nativeWindowFocusCommand(record, commandOptions), { code: "native_tab_focus_unavailable" });
  assert.deepEqual(await focusNativeWindow(record, { ...commandOptions, platform: "win32", execFile: () => assert.fail("No grouped focus") }),
    { accepted: false, focused: false, code: "native_tab_focus_unavailable" });
});

test("identified grouped runs require a receipt for the same original content and actual focus", async () => {
  const record = { ...fixture(), nativeTabIdentity: { schemaVersion: 1, runId },
    nativeWindowGroup: { schemaVersion: 1, ownerKind: "desktop_agent", ownerId: "controller", key: "bridge-desktop-" + "a".repeat(32) } };
  const startingTitle = `CLI Link run ${runId}`;
  const command = nativeWindowFocusCommand(record, commandOptions);
  assert.equal(command.args[command.args.indexOf("-StartingTitle") + 1], startingTitle);
  assert.deepEqual(command, nativeWindowFocusCommand({ ...record, title: "Renamed", nativeTabSnapshot: { index: 18 }, windowKey: "moved" }, commandOptions));
  const options = { ...commandOptions, platform: "win32" };
  assert.deepEqual(await focusNativeWindow(record, { ...options, execFile: async () => ({ stdout: JSON.stringify({ shown: true, focused: true, code: "tab_focused", startingTitle }) }) }),
    { accepted: true, focused: true, code: null });
  for (const reply of [{ shown: true, code: "window_shown" }, { shown: true, focused: true, code: "tab_focused" },
    { shown: true, focused: true, code: "tab_focused", startingTitle: "another run" }, { shown: true, focused: false, code: "tab_focused", startingTitle }])
    assert.deepEqual(await focusNativeWindow(record, { ...options, execFile: async () => ({ stdout: JSON.stringify(reply) }) }),
      { accepted: false, focused: false, code: "focus_unconfirmed" });
  assert.deepEqual(await focusNativeWindow(record, { ...options, execFile: async () => ({ stdout: '{"shown":false,"code":"native_tab_focus_unavailable"}' }) }),
    { accepted: false, focused: false, code: "native_tab_focus_unavailable" });
});

test("a confirmed host display does not claim verified tab selection", async () => {
  let calls = 0;
  const result = await focusNativeWindow(fixture(), { ...commandOptions, platform: "win32", execFile: async (command, args, options) => {
    calls++;
    assert.equal(command, "fixture-powershell.exe");
    assert.ok(args.includes("-File"));
    assert.equal(options.windowsHide, true);
    assert.equal(options.timeout, 10000);
    return { stdout: '{"shown":true,"code":"window_shown"}' };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { accepted: true, focused: false, code: null });
});

test("zero exit or incomplete receipts cannot claim a displayed window", async () => {
  for (const stdout of ["", "{}", "null", "0", '{"shown":"true","code":"window_shown"}', '{"shown":true}',
    '{"shown":true,"code":"foreground_denied"}', '{"shown":false,"code":"private native details"}', "not-json"])
    assert.deepEqual(await focusNativeWindow(fixture(), { ...commandOptions, platform: "win32", execFile: async () => ({ stdout }) }),
      { accepted: false, focused: false, code: "focus_unconfirmed" });
});

test("native process and foreground refusal codes remain bounded without retries", async () => {
  for (const code of ["focus_unavailable", "process_identity_unconfirmed", "focus_target_changed", "foreground_denied"]) {
    let calls = 0;
    const result = await focusNativeWindow(fixture(), { ...commandOptions, platform: "win32", execFile: async () => {
      calls++; return { stdout: JSON.stringify({ shown: false, code }) };
    } });
    assert.equal(calls, 1);
    assert.deepEqual(result, { accepted: false, focused: false, code });
  }
});

test("helper failure leaves uncertainty without a fallback launch", async () => {
  let calls = 0;
  const result = await focusNativeWindow(fixture(), { ...commandOptions, platform: "win32", execFile: async () => {
    calls++; throw new Error("private timeout details");
  } });
  assert.equal(calls, 1);
  assert.deepEqual(result, { accepted: false, focused: false, code: "focus_unconfirmed" });
});

test("unsupported hosts and missing identities never execute a helper", async () => {
  for (const [record, options] of [[fixture(), { platform: "linux" }], [{ ...fixture(), history: [] }, { platform: "win32" }],
    [fixture(), { platform: "win32", powershellExecutable: null }]])
    assert.deepEqual(await focusNativeWindow(record, { ...commandOptions, ...options, execFile: () => assert.fail("No native command") }),
      { accepted: false, code: "focus_unavailable" });
});

test("real Windows helper compiles and rejects mismatched process lifetimes before console access", { skip: process.platform !== "win32" }, async () => {
  for (const at of ["2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"]) {
    const record = { ...fixture(), runnerPid: process.pid, launchRequestedAt: at,
      history: [{ event: "runner_started", runId, runnerPid: process.pid, at }] };
    const command = nativeWindowFocusCommand(record);
    const { stdout } = await promisify(execFile)(command.command, command.args,
      { windowsHide: true, timeout: 15000, encoding: "utf8", maxBuffer: 4096 });
    assert.deepEqual(JSON.parse(stdout), { shown: false, code: "process_identity_unconfirmed" });
  }
});

