import "./support/test-temp.mjs";
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { connectCurrentDesktop } from '../scripts/connect-desktop.mjs';
import { discoverCodexAppContext } from '../src/codex-app-client.mjs';
import { configureDesktopWake, configureDesktopRecovery } from '../src/desktop-wake.mjs';
import { createTask, getTask, listAgents, readMessages, registerAgent, updateTask } from '../src/workflow.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bridge-desktop-connect-'));
  t.after(async () => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); await rm(directory, { recursive: true, force: true }); });
  const cache = path.join(directory, 'profile/plugins/cache/openai-bundled/codex-app-tools/1');
  await mkdir(cache, { recursive: true });
  await writeFile(path.join(cache, 'server.mjs'), '// The test injects the App Tools transport.\n');
  const threadId = '11111111-2222-4333-8444-555555555555';
  const env = { CODEX_HOME: path.join(directory, 'profile'), CODEX_THREAD_ID: threadId, CODEX_APP_TOOLS_PIPE_PATH: 'PRIVATE_TEST_APP_PIPE' };
  const calls = { reads: 0, sends: 0, closes: 0 };
  const connectApp = async () => ({ readThread: async () => { calls.reads++; return { id: threadId, title: 'Fixture', state: 'active', archived: false }; },
    send: async () => { calls.sends++; }, close: async () => { calls.closes++; } });
  return { root: path.join(directory, 'store'), project: 'connect-fixture', env, threadId, calls, connectApp };
}

test('the Desktop command registers its current task and reports no private connection details', async t => {
  const f = await fixture(t);
  const connected = await connectCurrentDesktop(f, { connectApp: f.connectApp });
  assert.equal(connected.agentId, `codex-desktop-${f.threadId}`);
  assert.equal(connected.threadId, f.threadId); assert.equal(connected.enabled, true); assert.equal(connected.revision, 1);
  assert.equal(connected.recovery.enabled, false); assert.equal(connected.recovery.resumeGoal, true);
  assert.doesNotMatch(JSON.stringify(connected), /PRIVATE_TEST_APP_PIPE|server\.mjs|pipePath/);
  const agents = await listAgents(f.root, f.project);
  assert.equal(agents.length, 1); assert.equal(agents[0].runtime, 'desktop'); assert.equal(agents[0].agentType, 'codex');
  assert.deepEqual(f.calls, { reads: 1, sends: 0, closes: 1 });
});

test('same-task reconnect refreshes the endpoint while preserving pending results, identity and delivery records', async t => {
  const f = await fixture(t);
  const first = await connectCurrentDesktop(f, { connectApp: f.connectApp });
  await registerAgent(f.root, { project: f.project, agentId: 'fixture-cc', agentType: 'claude', runtime: 'cli', capabilities: ['implement'] });
  const task = await createTask(f.root, { project: f.project, taskId: 'pending-result', title: 'Fixture', goal: 'No model execution',
    targetAgentId: 'fixture-cc', replyToAgentId: first.agentId });
  await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'blocked', summary: 'Fixture result' });
  const beforeTask = await getTask(f.root, f.project, task.id);
  const beforeMessages = await readMessages(f.root, { project: f.project, taskId: task.id, toAgentId: first.agentId });
  const file = path.join(f.root, '.runtime/desktop-wake', f.project, first.agentId + '.json');
  const beforeBinding = JSON.parse(await readFile(file, 'utf8'));
  const second = await connectCurrentDesktop({ ...f, env: { ...f.env, CODEX_APP_TOOLS_PIPE_PATH: 'PRIVATE_RESTARTED_PIPE' } }, { connectApp: f.connectApp });
  const afterBinding = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(second.agentId, first.agentId); assert.equal(second.threadId, first.threadId); assert.equal(second.revision, 2);
  assert.equal(afterBinding.context.pipePath, 'PRIVATE_RESTARTED_PIPE');
  assert.deepEqual(afterBinding.deliveries, beforeBinding.deliveries);
  assert.deepEqual(await getTask(f.root, f.project, task.id), beforeTask);
  assert.deepEqual(await readMessages(f.root, { project: f.project, taskId: task.id, toAgentId: first.agentId }), beforeMessages);
  assert.equal((await listAgents(f.root, f.project)).filter(a => a.runtime === 'desktop').length, 1);
  assert.equal(f.calls.sends, 0);
});

test('missing Desktop context and a native CLI identity cannot create a wake binding', async t => {
  const f = await fixture(t);
  for (const env of [{}, { ...f.env, KELIVO_BRIDGE_AGENT_ID: 'native-cli' }]) {
    await assert.rejects(connectCurrentDesktop({ ...f, env }, { connectApp: f.connectApp }), error => error.code === 'desktop_connection_required');
  }
  await assert.rejects(stat(f.root), error => error.code === 'ENOENT');
  assert.deepEqual(f.calls, { reads: 0, sends: 0, closes: 0 });
});

test('trusted Desktop discovery saves the exact executable and custom home without publishing them', async t => {
  const f = await fixture(t);
  const env = { ...f.env, CODEX_BIN: process.execPath };
  const context = await discoverCodexAppContext(env);
  assert.deepEqual(context.goalControl, { executablePath: process.execPath, homeDirectory: f.env.CODEX_HOME });
  const desktopCli = path.join(f.env.CODEX_HOME, 'bundled-desktop-cli.exe');
  await writeFile(desktopCli, 'Synthetic executable path; never executed.');
  for (const CODEX_BIN of [undefined, process.execPath]) {
    const desktop = await discoverCodexAppContext({ ...f.env, CODEX_CLI_PATH: desktopCli, CODEX_BIN });
    assert.deepEqual(desktop.goalControl, { executablePath: desktopCli, homeDirectory: f.env.CODEX_HOME });
  }
  assert.equal((await discoverCodexAppContext({ ...env, CODEX_CLI_PATH: 'missing-relative-cli' })).goalControl.executablePath, process.execPath);
  const runtime = await discoverCodexAppContext({ ...env, CODEX_CLI_PATH: process.execPath, CODEX_APP_RUNTIME_CLI_PATH: desktopCli });
  assert.deepEqual(runtime.goalControl, { executablePath: desktopCli, homeDirectory: f.env.CODEX_HOME });
  assert.equal((await discoverCodexAppContext({ ...env, CODEX_APP_RUNTIME_CLI_PATH: 'missing-relative-cli' })).goalControl.executablePath, process.execPath);
  for (const CODEX_BIN of [undefined, 'codex', path.join(f.env.CODEX_HOME, 'missing.exe')]) {
    assert.equal((await discoverCodexAppContext({ ...f.env, CODEX_BIN })).goalControl, undefined);
  }
  const result = await connectCurrentDesktop({ ...f, env }, { connectApp: f.connectApp });
  assert.doesNotMatch(JSON.stringify(result), /goalControl|executablePath|homeDirectory|PRIVATE_TEST_APP_PIPE/);
});

test('refresh retains disabled result wake, recovery preferences and receipts when adding Goal control', async t => {
  const f = await fixture(t), first = await connectCurrentDesktop(f, { connectApp: f.connectApp });
  const disabled = await configureDesktopWake(f.root, { project: f.project, agentId: first.agentId, enabled: false, expectedRevision: first.revision });
  await configureDesktopRecovery(f.root, { project: f.project, agentId: first.agentId, enabled: true,
    expectedRevision: disabled.revision, resumeGoal: true, maxMinutes: 0 }, { connectApp: f.connectApp });
  const file = path.join(f.root, '.runtime/desktop-wake', f.project, first.agentId + '.json');
  const before = JSON.parse(await readFile(file, 'utf8'));
  const refreshed = await connectCurrentDesktop({ ...f, refreshOnly: true,
    env: { ...f.env, CODEX_APP_RUNTIME_CLI_PATH: process.execPath, CODEX_APP_TOOLS_PIPE_PATH: 'PRIVATE_REFRESHED_PIPE' } }, { connectApp: f.connectApp });
  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(refreshed.enabled, false); assert.equal(refreshed.revision, before.revision + 1);
  assert.equal(after.context.pipePath, 'PRIVATE_REFRESHED_PIPE');
  assert.equal(after.context.goalControl.executablePath, process.execPath);
  assert.equal(after.context.goalControl.homeDirectory, f.env.CODEX_HOME);
  assert.deepEqual(after.recovery, before.recovery); assert.deepEqual(after.deliveries, before.deliveries);
  assert.equal(after.threadId, before.threadId); assert.equal(f.calls.sends, 0);
  const other = await fixture(t);
  await assert.rejects(connectCurrentDesktop({ ...other, refreshOnly: true }, { connectApp: other.connectApp }), { code: 'desktop_connection_required' });
  assert.equal((await listAgents(other.root, other.project)).length, 0);
});
