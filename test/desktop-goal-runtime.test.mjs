import "./support/test-temp.mjs";
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { findInstalledDesktopGoalControl, runningDesktopGoalExecutables } from '../src/desktop-goal.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-goal-runtime-'));
  t.after(async () => { assert.equal(path.dirname(root), path.normalize(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const home = path.join(root, 'custom-codex-home'), local = path.join(root, 'Local');
  const bin = path.join(local, 'OpenAI', 'Codex', 'bin');
  await mkdir(home, { recursive: true }); await mkdir(bin, { recursive: true });
  const executable = version => path.join(bin, version, 'codex.exe');
  const install = async version => {
    const file = executable(version); await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'Synthetic runtime; never executed.'); return file;
  };
  const previous = { executablePath: executable('0000000000000000'), homeDirectory: home };
  const options = { env: { LOCALAPPDATA: local }, platform: 'win32', readRunning: async () => [] };
  return { root, home, local, bin, executable, install, previous, options };
}

test('a removed Desktop version finds the sole installed replacement and retains the custom home without a process', async t => {
  const f = await fixture(t), executablePath = await f.install('1111111111111111');
  const env = { ...f.options.env, CODEX_BIN: path.join(f.root, 'global-codex.exe'), PATH: f.root };
  assert.deepEqual(await findInstalledDesktopGoalControl(f.home, f.previous, { ...f.options, env }), { executablePath, homeDirectory: f.home });
  assert.deepEqual(await findInstalledDesktopGoalControl(f.home, undefined, f.options), { executablePath, homeDirectory: f.home });
});

test('retained versions use the running Desktop path rather than hash ordering or an arbitrary global CLI', async t => {
  const f = await fixture(t), running = await f.install('1111111111111111'), other = await f.install('ffffffffffffffff');
  let reads = 0;
  const readRunning = async ({ env }) => { reads++; assert.equal(env, f.options.env); return [running.toUpperCase(), path.join(f.root, 'global-codex.exe')]; };
  assert.deepEqual(await findInstalledDesktopGoalControl(f.home, f.previous, { ...f.options, readRunning }), { executablePath: running, homeDirectory: f.home });
  assert.equal(reads, 1);
  for (const paths of [[], [running, other], [path.join(f.root, 'global-codex.exe')]]) {
    assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, { ...f.options, readRunning: async () => paths }), null);
  }
});

test('runtime discovery skips unknown layouts, external overrides and non-Windows hosts', async t => {
  const f = await fixture(t);
  await f.install('not-a-version');
  await mkdir(path.join(f.bin, '2222222222222222')); await writeFile(path.join(f.bin, '2222222222222222', 'node.exe'), 'Synthetic Node');
  assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, f.options), null);
  await f.install('1111111111111111');
  for (const previous of [{ executablePath: path.join(f.root, 'codex.exe') }, { executablePath: 'codex.exe' }]) {
    assert.equal(await findInstalledDesktopGoalControl(f.home, previous, f.options), null);
  }
  assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, { ...f.options, platform: 'linux' }), null);
  assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, { ...f.options, env: {} }), null);
  assert.equal(await findInstalledDesktopGoalControl(path.join(f.root, 'missing-home'), f.previous, f.options), null);
});

test('a version-directory junction cannot redirect automatic discovery outside the managed installation', async t => {
  const f = await fixture(t), outside = path.join(f.root, 'outside');
  await mkdir(outside); await writeFile(path.join(outside, 'codex.exe'), 'Synthetic external runtime');
  await symlink(outside, path.join(f.bin, '3333333333333333'), 'junction');
  assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, f.options), null);
});

test('a live Windows package replaces a removed extracted runtime without selecting retained caches', async t => {
  const f = await fixture(t), programFiles = path.join(f.root, 'Program Files');
  const executablePath = path.join(programFiles, 'WindowsApps', 'OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0', 'app/resources/codex.exe');
  await mkdir(path.dirname(executablePath), { recursive: true }); await writeFile(executablePath, 'Synthetic package runtime');
  const options = { ...f.options, env: { ...f.options.env, ProgramFiles: programFiles }, readRunning: async () => [executablePath, executablePath] };
  for (const count of [0, 1, 2]) {
    if (count) await f.install(String(count).repeat(16));
    assert.deepEqual(await findInstalledDesktopGoalControl(f.home, f.previous, options), { executablePath, homeDirectory: f.home });
  }
  const previous = { executablePath: executablePath.replace('26.1120.6357.0', '26.1110.1234.0'), homeDirectory: f.home };
  assert.deepEqual(await findInstalledDesktopGoalControl(f.home, previous, options), { executablePath, homeDirectory: f.home });
  const noCache = { ...options, env: { ...options.env, LOCALAPPDATA: path.join(f.root, 'empty-local') } };
  assert.deepEqual(await findInstalledDesktopGoalControl(f.home, previous, noCache), { executablePath, homeDirectory: f.home });
});

test('package discovery rejects unrelated runtimes, redirected files and ambiguous live packages', async t => {
  const f = await fixture(t), programFiles = path.join(f.root, 'Program Files');
  const packaged = name => path.join(programFiles, 'WindowsApps', name, 'app/resources/codex.exe');
  const first = packaged('OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0');
  const second = packaged('OpenAI.Codex_26.1123.915.0_x64__2p2nqsd0c76g0');
  const foreign = packaged('OpenAI.Codex_26.1120.6357.0_x64__otherpublisher');
  const global = path.join(f.root, 'global-cli', 'codex.exe');
  for (const file of [first, second, foreign, global]) {
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, 'Synthetic runtime');
  }
  const options = { ...f.options, env: { ...f.options.env, ProgramFiles: programFiles } };
  for (const running of [[foreign], [global], [first, second]])
    assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, { ...options, readRunning: async () => running }), null);
  const redirected = packaged('OpenAI.Codex_26.1129.999.0_arm64__2p2nqsd0c76g0');
  await mkdir(path.dirname(path.dirname(redirected)), { recursive: true });
  await symlink(path.dirname(global), path.dirname(redirected), 'junction');
  assert.equal(await findInstalledDesktopGoalControl(f.home, f.previous, { ...options, readRunning: async () => [redirected] }), null);
});

test('the bounded Windows process probe returns executable paths only and contains no caller-supplied script text', async t => {
  const f = await fixture(t), executable = f.executable('1111111111111111');
  let called = 0;
  const exec = async (command, args, options) => {
    called++;
    assert.match(command, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
    assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']);
    assert.match(args[4], /ChatGPT\.exe/); assert.doesNotMatch(args[4], /PRIVATE_TEST/);
    assert.deepEqual(options, { windowsHide: true, timeout: 5000, maxBuffer: 65536 });
    return { stdout: '\uFEFF' + JSON.stringify([executable, 123, null, 'relative.exe']) };
  };
  assert.deepEqual(await runningDesktopGoalExecutables({ env: { PRIVATE_TEST: 'PRIVATE_TEST' }, exec }), [executable]);
  assert.equal(called, 1);
  assert.deepEqual(await runningDesktopGoalExecutables({ exec: async () => { throw new Error('PRIVATE_TEST'); } }), []);
  assert.deepEqual(await runningDesktopGoalExecutables({ exec: async () => ({ stdout: 'PRIVATE_TEST' }) }), []);
});

test('the Windows process probe preserves Unicode paths on an OEM console', { skip: process.platform !== 'win32' }, async () => {
  const expected = 'C:\\Users\\\u5f20\u4e09\\AppData\\Local\\OpenAI\\Codex\\bin\\1111111111111111\\codex.exe';
  // Run the actual PowerShell transport with a synthetic process source. No
  // real process metadata or user directory is read, and no files are created.
  const fixture = [
    '[Console]::OutputEncoding=[Text.Encoding]::GetEncoding(936);',
    "$fixturePath='C:\\Users\\'+[char]0x5f20+[char]0x4e09+'\\AppData\\Local\\OpenAI\\Codex\\bin\\1111111111111111\\codex.exe';",
    "function Get-CimInstance { param($ClassName,$Filter,$Property) if ($Filter -eq \"Name = 'codex.exe'\") { [pscustomobject]@{ ExecutablePath=$fixturePath; CommandLine='codex.exe app-server'; ParentProcessId=4242 } } elseif ($Filter -eq 'ProcessId = 4242') { [pscustomobject]@{ Name='ChatGPT.exe' } } else { throw 'unexpected_synthetic_probe' } };",
  ].join(' ');
  const execute = promisify(execFile);
  let calls = 0;
  const exec = (command, args, options) => {
    calls++;
    return execute(command, [...args.slice(0, -1), fixture + args.at(-1)], options);
  };
  assert.deepEqual(await runningDesktopGoalExecutables({ exec }), [expected]);
  assert.equal(calls, 1);
});
