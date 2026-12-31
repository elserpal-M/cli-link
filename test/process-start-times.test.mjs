import assert from "node:assert/strict";
import test from "node:test";
import { readWindowsProcessStartTimes, processStartedAfter } from "../src/process-observation.mjs";
import { installedPowerShellCandidates } from "../src/codex-shell.mjs";

const birth = "2026-12-07T01:02:03.1234567Z";
const alias = "C:\\Users\\user\\AppData\\Local\\Microsoft\\WindowsApps";
const modern = "D:\\Tools\\PowerShell\\pwsh.exe";

test("metadata queries prefer an existing executable without Store alias, registry scan or PATH mutation", async () => {
  const env = { Path: `${alias};"D:\\Tools\\PowerShell";relative`, ProgramFiles: "C:\\Program Files", KEEP: "same" };
  const before = structuredClone(env), checked = [], calls = [];
  const result = await readWindowsProcessStartTimes([101, 101, 102, "INVALID", -1, null], {
    platform: "win32", env, clock: () => 0,
    exists: async file => { checked.push(file); return file === modern; },
    exec: async (file, args, options) => {
      calls.push(file); assert.equal(options.windowsHide, true); assert.equal(options.timeout, 5000);
      assert.match(args.at(-1), /@\(101,102\)/);
      assert.doesNotMatch(args.at(-1), /Get-Process|ConvertTo-Json|Get-AppxPackage|CommandLine|Environment|Stop-Process|INVALID/);
      return { stdout: `101|${birth}\r\n102|${birth}\r\n` };
    },
  });
  assert.deepEqual(checked, [modern]); assert.deepEqual(calls, [modern]); assert.deepEqual(env, before);
  assert.deepEqual(result, [{ pid: 101, startedAt: birth }, { pid: 102, startedAt: birth }]);
});

test("new reads never reuse process identities and preserve native timestamps and PID-reuse evidence", async () => {
  let reads = 0;
  const options = { platform: "win32", env: {}, clock: () => 0, exec: async () => {
    reads++; return { stdout: reads === 1 ? `101|${birth}\n` : "101|2026-12-07T01:02:10.0000001Z\n" };
  } };
  const first = await readWindowsProcessStartTimes([101], options), second = await readWindowsProcessStartTimes([101], options);
  assert.equal(reads, 2); assert.equal(processStartedAfter(101, birth, first), false); assert.equal(processStartedAfter(101, birth, second), true);
});

test("exited/inaccessible PIDs and malformed/unrequested rows remain missing evidence", async () => {
  const result = await readWindowsProcessStartTimes([101, 102, 103], { platform: "win32", env: {}, clock: () => 0,
    exec: async () => ({ stdout: `\uFEFF101|${birth}\n101|${birth}\n102|garbage\n999|${birth}\n103|2026-99-99T01:02:03Z\nnull\n` }) });
  assert.deepEqual(result, [{ pid: 101, startedAt: birth }]);
  assert.equal(processStartedAfter(102, birth, result), false);
});

test("an unavailable modern shell falls back within one total deadline without a probe process", async () => {
  const calls = []; let elapsed = 0;
  const result = await readWindowsProcessStartTimes([101], { platform: "win32", env: { Path: "D:\\Tools\\PowerShell", SystemRoot: "C:\\WINDOWS" },
    clock: () => elapsed, exists: async () => true, timeoutMs: 1000,
    exec: async (file, _args, options) => {
      calls.push({ file, timeout: options.timeout });
      if (file === modern) { elapsed = 400; throw Object.assign(Error("unavailable"), { code: "EACCES" }); }
      return { stdout: `101|${birth}\n` };
    } });
  assert.deepEqual(result, [{ pid: 101, startedAt: birth }]);
  assert.deepEqual(calls.map(row => row.timeout), [1000, 600]); assert.match(calls[1].file, /WindowsPowerShell/);
});

test("an exhausted deadline never starts another shell and an invalid reply is not retried", async () => {
  for (const mode of ["timeout", "invalid"]) {
    let elapsed = 0, calls = 0;
    const result = await readWindowsProcessStartTimes([101], { platform: "win32", env: { Path: "D:\\Tools\\PowerShell" },
      clock: () => elapsed, exists: async () => true, timeoutMs: 300,
      exec: async () => { calls++; if (mode === "timeout") { elapsed = 301; throw Error("deadline"); } return { stdout: "untrusted output" }; } });
    assert.deepEqual(result, []); assert.equal(calls, 1);
  }
});

test("a killed or timed-out query never starts a fallback even before the clock advances", async () => {
  for (const failure of [{ killed: true }, { code: "ETIMEDOUT" }]) {
    let calls = 0;
    const result = await readWindowsProcessStartTimes([101], {
      platform: "win32", env: { Path: "D:\\Tools\\PowerShell" },
      clock: () => 0, exists: async () => true, timeoutMs: 750,
      exec: async (_file, _args, options) => {
        calls++;
        assert.equal(options.timeout, 750);
        throw Object.assign(new Error("Synthetic timeout"), failure);
      },
    });
    assert.deepEqual(result, []);
    assert.equal(calls, 1);
    assert.equal(processStartedAfter(101, birth, result), false);
  }
});

test("unsupported platforms and empty inputs do not even resolve an executable", async () => {
  for (const input of [{ platform: "linux", ids: [101] }, { platform: "win32", ids: [] }, { platform: "win32", ids: [101], timeoutMs: 0 }])
    assert.deepEqual(await readWindowsProcessStartTimes(input.ids, { ...input, exists: () => assert.fail("must not inspect PATH"), exec: () => assert.fail("must not launch") }), []);
});

test("installed candidates preserve order, quoted spaces and registered runtime binaries but exclude Store shims", () => {
  const runtime = "C:\\Program Files\\WindowsApps\\OpenAI.CodexPrimaryRuntime.fixture\\dependencies\\native\\powershell";
  const result = installedPowerShellCandidates({ Path: `${alias};"D:\\PowerShell 7";${runtime};relative`, PATH: "D:\\PowerShell 7",
    ProgramFiles: "C:\\Program Files" });
  assert.deepEqual(result, ["D:\\PowerShell 7\\pwsh.exe", runtime + "\\pwsh.exe", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"]);
});
