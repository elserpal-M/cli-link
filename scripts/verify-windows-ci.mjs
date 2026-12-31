#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, access } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

assert.equal(process.argv.length, 4, 'Usage: node scripts/verify-windows-ci.mjs --report PATH');
assert.equal(process.argv[2], '--report');
const reportPath = path.resolve(process.argv[3]);
assert.equal(await access(reportPath).then(() => true, error => {
  if (error.code === 'ENOENT') return false; throw error;
}), false, 'Refusing to overwrite an existing report');
const source = path.resolve(import.meta.dirname, '..');
const project = `windows-ci-${randomUUID().slice(0, 8)}`;
const git = args => execFileSync('git', args, { cwd: source, windowsHide: true, encoding: 'utf8' }).trim();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const report = {
  schemaVersion: 1, startedAt: new Date().toISOString(), platform: process.platform,
  osRelease: os.release(), nodeVersion: process.version, architecture: process.arch,
  githubActions: process.env.GITHUB_ACTIONS === 'true', githubRunId: process.env.GITHUB_RUN_ID ?? null,
  checks: {}, dashboardRuns: [], modelCalls: 0, passed: false,
  limitations: ['Hosted runners include preinstalled software.', 'No real Desktop or CLI channel connection.',
    'Owned process termination is not keyboard Ctrl+C.', 'No visual UI acceptance.'],
};
const children = [];
let scratch, transport, client, mcpPid, stage = 'platform';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
async function until(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await delay(100); }
  throw new Error('Bounded wait expired');
}
async function freePort(port = 0) {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const chosen = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return chosen;
}
function startDashboard(port) {
  const processHandle = spawn(process.execPath, [path.join(source, 'src/dashboard.mjs'), '--root', scratch,
    '--project', project, '--port', String(port)], { cwd: source, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const child = { process: processHandle, exited: false, exitCode: null, signal: null, spawnError: false };
  processHandle.stdout.resume(); processHandle.stderr.resume();
  processHandle.once('error', () => { child.spawnError = true; child.exited = true; });
  processHandle.once('exit', (code, signal) => { child.exitCode = code; child.signal = signal; child.exited = true; });
  children.push(child);
  return child;
}
async function stopDashboard(child) {
  if (!child.exited) {
    assert.equal(child.process.kill(), true, 'Unable to stop owned dashboard');
    await until(() => child.exited);
  }
  if (child.process.pid) await until(() => !alive(child.process.pid));
}
async function response(url) {
  const result = await fetch(url, { signal: AbortSignal.timeout(2000) });
  assert.equal(result.status, 200); return result;
}
try {
  assert.equal(process.platform, 'win32'); report.checks.windowsHost = true;
  stage = 'source'; report.sourceCommit = git(['rev-parse', 'HEAD']); report.sourceDirty = git(['status', '--porcelain']) !== '';
  report.scriptSha256 = hash(await readFile(path.join(source, 'scripts/verify-windows-ci.mjs')));
  scratch = await mkdtemp(path.join(os.tmpdir(), 'Bridge 验收 '));
  report.checks.spaceAndNonAsciiDataDirectory = /\s/.test(scratch) && /[^\x00-\x7f]/.test(scratch);
  const port = await freePort();
  for (let index = 0; index < 2; index++) {
    stage = `dashboard_${index + 1}`;
    const child = startDashboard(port);
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
      assert.equal(child.exited, false, 'Dashboard exited before ready');
      return response(base + '/').then(result => result.arrayBuffer()).then(() => true, () => false);
    });
    for (const [route, file] of [['/', 'web/index.html'], ['/app.js', 'web/app.js'],
      ['/style.css', 'web/style.css'], ['/cli-controls.js', 'web/cli-controls.js']]) {
      assert.equal(hash(Buffer.from(await (await response(base + route)).arrayBuffer())), hash(await readFile(path.join(source, file))));
    }
    const snapshot = await (await response(`${base}/api/snapshot?project=${project}`)).json();
    assert.equal(snapshot.project, project); assert.deepEqual(snapshot.tasks, []); assert.deepEqual(snapshot.terminals, []);
    report.checks[`dashboard${index + 1}HttpAssetsAndEmptyProject`] = true;
    await stopDashboard(child); assert.equal(await freePort(port), port);
    report.dashboardRuns.push({ pid: child.process.pid, port, exitCode: child.exitCode, signal: child.signal,
      stopMethod: 'owned_child_process_termination', portReleased: true });
  }
  report.checks.sameDirectoryAndPortRestart = true;
  stage = 'mcp';
  transport = new StdioClientTransport({ command: process.execPath, args: [path.join(source, 'src/server.mjs')],
    cwd: source, env: { ...process.env, KELIVO_BRIDGE_ROOT: scratch }, stderr: 'pipe' });
  client = new Client({ name: 'bridge-windows-ci', version: '1.0.0' });
  transport.stderr?.resume();
  await client.connect(transport, { timeout: 10000 });
  mcpPid = transport.pid;
  assert.ok(Number.isSafeInteger(mcpPid) && mcpPid > 0);
  const tools = await client.listTools({}, { timeout: 10000 });
  for (const name of ['cli_link_list_tasks', 'cli_link_get_handoff']) assert.ok(tools.tools.some(tool => tool.name === name));
  const result = await client.callTool({ name: 'cli_link_list_tasks', arguments: { project } }, undefined, { timeout: 10000 });
  assert.notEqual(result.isError, true);
  const tasks = result.structuredContent?.result ?? JSON.parse(result.content.find(item => item.type === 'text').text);
  assert.equal(tasks.project, project);
  assert.deepEqual(tasks.tasks, []);
  assert.equal(tasks.total, 0);
  assert.equal(tasks.hasMore, false);
  report.checks.mcpInitializeToolsAndReadOnlyQuery = true;
  await client.close(); client = null; await until(() => !alive(mcpPid));
  report.checks.mcpProcessExited = true;
} catch (error) {
  report.failure = { stage, type: error.name, code: typeof error.code === 'string' ? error.code : null };
} finally {
  const cleanupErrors = [];
  try { await transport?.close(); if (mcpPid) await until(() => !alive(mcpPid)); } catch { cleanupErrors.push('mcp_process'); }
  for (const child of children) { try { await stopDashboard(child); } catch { cleanupErrors.push('dashboard_process'); } }
  if (scratch && cleanupErrors.length === 0) {
    try {
      const resolved = await realpath(scratch), temp = await realpath(os.tmpdir());
      assert.equal(path.dirname(resolved).toLowerCase(), temp.toLowerCase());
      assert.ok(path.basename(resolved).startsWith('Bridge 验收 '));
      await rm(resolved, { recursive: true });
    } catch { cleanupErrors.push('scratch'); }
  }
  report.cleanup = { ownedProcessesExited: cleanupErrors.every(item => !item.endsWith('_process')),
    scratchRemoved: !scratch || await access(scratch).then(() => false, error => error.code === 'ENOENT'), errors: cleanupErrors };
  report.passed = !report.failure && Object.values(report.checks).every(value => value === true)
    && report.cleanup.ownedProcessesExited && report.cleanup.scratchRemoved && cleanupErrors.length === 0;
  report.finishedAt = new Date().toISOString();
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
console.log(JSON.stringify({ passed: report.passed, report: reportPath, failedStage: report.failure?.stage ?? null }));
if (!report.passed) process.exitCode = 1;
