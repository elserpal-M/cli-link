import "./support/test-temp.mjs";
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDesktopTask, connectCreatedDesktopTask } from '../src/desktop-create.mjs';
import { transformDesktopCreationReceipt } from '../src/project-receipt-transform.mjs';
import { configureDesktopWake, connectDesktopCreationSource, deliverDesktopResults, listDesktopWake } from '../src/desktop-wake.mjs';
import { claimTask, createTask, getTask, registerAgent, readMessages, updateTask } from '../src/workflow.mjs';
import { launchCodexDesktop, launchAntigravityApp } from '../src/desktop-launch.mjs';

const sourceId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-desktop-create-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = 'desktop-create', cwd = path.join(root, 'workspace');
  const home = path.join(root, 'home'), serverPath = path.join(home, 'plugins/cache/openai-bundled/codex-app-tools/1/server.mjs');
  await mkdir(path.dirname(serverPath), { recursive: true }); await writeFile(serverPath, '// Synthetic adapter path.');
  await mkdir(cwd);
  const sent = [], created = [];
  let sourceState = { id: sourceId, title: 'Source', state: 'idle', archived: false };
  const connectApp = async context => ({ context,
    readThread: async () => context.threadId === sourceId ? sourceState : { id: context.threadId, title: 'New chat', state: 'idle', archived: false },
    listProjects: async () => [{ projectId: 'native-project', projectKind: 'local', hostId: 'local', path: cwd }],
    createThread: async input => { created.push(input); return { threadId: childId, hostId: 'local' }; },
    send: async prompt => { sent.push({ threadId: context.threadId, prompt }); }, close: async () => {} });
  for (const [agentId, runtime] of [['source', 'desktop'], ['controller', 'external']])
    await registerAgent(root, { project, agentId, agentType: 'codex', runtime, status: 'available', capabilities: ['implement'] });
  const context = { threadId: sourceId, serverPath, nodePath: process.execPath, pipePath: 'synthetic-pipe' };
  const binding = await configureDesktopWake(root, { project, agentId: 'source', enabled: true, expectedRevision: 0 }, { context, connectApp });
  const task = await createTask(root, { project, taskId: 'one-task', kind: 'coordination', title: 'One task',
    goal: 'Synthetic task only', cwd, replyToAgentId: 'controller', maxAttempts: 1 });
  const input = { project, taskId: task.id, sourceAgentId: 'source', expectedSourceRevision: binding.revision, expectedRevision: task.revision };
  const env = { CODEX_HOME: home, CODEX_THREAD_ID: childId, CODEX_APP_TOOLS_PIPE_PATH: 'synthetic-child-pipe', CODEX_MCP_NODE_PATH: process.execPath };
  const receiptPath = path.join(root, '.runtime/desktop-creations', project, task.id + '.json');
  return { root, cwd, project, input, env, sent, created, context, connectApp, receiptPath,
    sourceState: value => { sourceState = { ...sourceState, ...value }; },
    complete: extra => connectCreatedDesktopTask(root, { project, taskId: task.id }, { connectApp, env, cwd, ...extra }) };
}

test('a stale connection request never dispatches a task to a late Desktop chat', async context => {
  const state = await fixture(context);
  await openDesktopTask(state.root, state.input, { connectApp: state.connectApp });
  const receipt = JSON.parse(await readFile(state.receiptPath, 'utf8'));
  receipt.requestedAt = new Date(Date.now() - 86400000).toISOString();
  await writeFile(state.receiptPath, JSON.stringify(receipt));
  await assert.rejects(state.complete(), { code: 'desktop_request_expired' });
  assert.equal((await getTask(state.root, state.project, state.input.taskId)).attempts, 0);
  assert.equal((await listDesktopWake(state.root, state.project)).length, 1);
  assert.equal(state.sent.length, 0);
});

test('CLI controller opens one App chat, connects its own identity and uses the normal inbox once', async t => {
  const f = await fixture(t);
  const first = await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  assert.equal(first.state, 'awaiting_connection');
  assert.equal(first.threadId, childId); assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0].target, { type: 'project', projectId: 'native-project', environment: { type: 'local' } });
  assert.equal(f.created[0].model, undefined); assert.equal(f.created[0].thinking, undefined);
  assert.match(f.created[0].prompt, /--connect/); assert.doesNotMatch(f.created[0].prompt, /Synthetic task only|synthetic-pipe/);
  let task = await getTask(f.root, f.project, f.input.taskId);
  assert.equal(task.targetAgentId, first.agentId); assert.equal(task.attempts, 0); assert.equal(task.replyToAgentId, 'controller');
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: first.agentId, includeBroadcast: false })).length, 0);
  const connected = await f.complete();
  assert.equal(connected.state, 'dispatched'); assert.ok(connected.messageId);
  const binding = (await listDesktopWake(f.root, f.project)).find(value => value.agentId === first.agentId);
  assert.equal(binding.threadId, childId); assert.equal(binding.enabled, true);
  const duplicate = await f.complete();
  assert.equal(duplicate.duplicate, true); assert.equal(duplicate.messageId, connected.messageId);
  assert.equal((await openDesktopTask(f.root, f.input, { connectApp: f.connectApp })).duplicate, true);
  assert.equal(f.created.length, 1);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: first.agentId, includeBroadcast: false })).length, 1);
  await deliverDesktopResults(f.root, { project: f.project, agentId: first.agentId }, { connectApp: f.connectApp });
  await deliverDesktopResults(f.root, { project: f.project, agentId: first.agentId }, { connectApp: f.connectApp });
  assert.equal(f.sent.length, 1); assert.equal(f.sent[0].threadId, childId); assert.match(f.sent[0].prompt, new RegExp(connected.messageId));
  task = await getTask(f.root, f.project, f.input.taskId);
  assert.equal(task.status, 'pending'); assert.equal(task.attempts, 0, 'Only the new chat may claim the work');
  const claimed = await claimTask(f.root, { project: f.project, taskId: task.id, agentId: first.agentId, expectedRevision: task.revision });
  const result = await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: claimed.revision,
    status: 'completed', sender: 'codex', summary: 'Synthetic task completed', verification: 'Local contract fixture' });
  assert.equal(result.task.attempts, 1); assert.equal(result.task.execution.runtime, 'desktop');
  const messages = await readMessages(f.root, { project: f.project, taskId: task.id, toAgentId: 'controller', includeBroadcast: false });
  assert.equal(messages.filter(message => message.taskStatus === 'completed').length, 1);
  assert.equal(messages.find(message => message.taskStatus === 'completed').packetId, result.packet.id);
});

test('concurrent identical creation requests share one receipt; changed options conflict', async t => {
  const f = await fixture(t);
  const results = await Promise.all([openDesktopTask(f.root, f.input, { connectApp: f.connectApp }), openDesktopTask(f.root, f.input, { connectApp: f.connectApp })]);
  assert.equal(f.created.length, 1); assert.equal(results.filter(item => item.duplicate).length, 1);
  await assert.rejects(openDesktopTask(f.root, { ...f.input, model: 'another' }, { connectApp: f.connectApp }), { code: 'desktop_create_conflict' });
});

test('a moved Desktop receipt compares the original request across two project renames', async t => {
  const f = await fixture(t);
  const request = { ...f.input, model: 'fixture-model', thinking: 'xhigh' };
  await openDesktopTask(f.root, { ...request, fingerprintProject: 'caller-chosen' }, { connectApp: f.connectApp });
  const complete = await f.complete();
  assert.equal(complete.state, 'dispatched');
  let receipt = JSON.parse(await readFile(f.receiptPath, 'utf8'));
  assert.equal(receipt.fingerprintProject, undefined);
  assert.equal(receipt.appProjectId, 'native-project');
  const originalFingerprint = receipt.fingerprint;
  const deps = { connectSource: async () => assert.fail('A migrated receipt must never open Desktop') };
  for (const project of ['renamed', 'renamed-again']) {
    const source = receipt, before = structuredClone(source);
    receipt = transformDesktopCreationReceipt(source, { fromProject: source.project, toProject: project, taskId: request.taskId });
    assert.deepEqual(source, before);
    assert.deepEqual(receipt, { ...before, project, fingerprintProject: f.project });
    const folder = path.join(f.root, '.runtime', 'desktop-creations', project);
    await mkdir(folder);
    const file = path.join(folder, request.taskId + '.json');
    const saved = JSON.stringify(receipt);
    await writeFile(file, saved);
    const retry = { ...request, project };
    assert.deepEqual(await openDesktopTask(f.root, retry, deps), { ...complete, project, duplicate: true });
    for (const changed of [{ expectedRevision: request.expectedRevision + 1 }, { expectedSourceRevision: request.expectedSourceRevision + 1 },
      { appProjectId: receipt.appProjectId }, { model: 'different' }, { thinking: 'medium' }]) {
      await assert.rejects(openDesktopTask(f.root, { ...retry, ...changed, fingerprintProject: f.project }, deps),
        { code: 'desktop_create_conflict' });
    }
    assert.equal(await readFile(file, 'utf8'), saved);
    assert.equal(receipt.fingerprint, originalFingerprint);
  }
  assert.equal(f.created.length, 1);
  assert.equal(f.sent.length, 0);
});

test('unfinished Desktop receipts are refused for conversion and an already marked receipt remains read-only', async t => {
  const f = await fixture(t);
  let attempts = 0;
  const connectApp = async context => ({ ...await f.connectApp(context),
    createThread: async () => { attempts++; throw new Error('Synthetic lost response'); } });
  await assert.rejects(openDesktopTask(f.root, f.input, { connectApp }), { code: 'desktop_create_unconfirmed' });
  const original = JSON.parse(await readFile(f.receiptPath, 'utf8'));
  const project = 'renamed';
  const folder = path.join(f.root, '.runtime', 'desktop-creations', project);
  await mkdir(folder);
  const file = path.join(folder, f.input.taskId + '.json');
  const retry = { ...f.input, project };
  const deps = { connectSource: async () => assert.fail('A migrated receipt must never open Desktop') };
  for (const state of ['preparing', 'creating', 'awaiting_connection', 'connected', original.state]) {
    assert.throws(() => transformDesktopCreationReceipt({ ...original, state },
      { fromProject: original.project, toProject: project, taskId: original.taskId }),
      { code: 'unsupported_desktop_creation_state' });
  }
  // Exercise the reader's guard with already marked data, which this converter would refuse.
  for (const state of [original.state, 'preparing']) {
    const saved = JSON.stringify({ ...original, project, state, fingerprintProject: original.project });
    await writeFile(file, saved);
    assert.equal((await openDesktopTask(f.root, retry, deps)).state, state);
    assert.equal(await readFile(file, 'utf8'), saved);
  }
  await writeFile(file, JSON.stringify({ ...original, project, fingerprintProject: null }));
  await assert.rejects(openDesktopTask(f.root, retry, deps), { code: 'desktop_create_conflict' });
  assert.equal(attempts, 1);
});

test('Desktop conversion requires stored request, thread and dispatch identities', async t => {
  const f = await fixture(t);
  await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  await f.complete();
  const receipt = JSON.parse(await readFile(f.receiptPath, 'utf8'));
  const move = { fromProject: f.project, toProject: 'renamed', taskId: f.input.taskId };
  for (const invalid of [
    { schemaVersion: 2 }, { project: 'other' }, { taskId: 'other' }, { agentId: '' },
    { fingerprint: undefined }, { fingerprint: 'invalid' }, { fingerprintProject: null },
    { threadId: 'unknown' }, { messageId: undefined },
  ]) {
    assert.throws(() => transformDesktopCreationReceipt({ ...receipt, ...invalid }, move), { code: 'invalid_desktop_creation_receipt' });
  }
  for (const toProject of [f.project, '../escape'])
    assert.throws(() => transformDesktopCreationReceipt(receipt, { ...move, toProject }), { code: 'invalid_receipt_project_change' });
});

test('an explicit Sol model and xhigh effort reach the new Desktop chat together', async t => {
  const f = await fixture(t);
  const request = { ...f.input, model: 'gpt-6.2-sol', thinking: 'xhigh' };
  const result = await openDesktopTask(f.root, request, { connectApp: f.connectApp });
  assert.equal(result.threadId, childId);
  assert.equal(f.created[0].model, 'gpt-6.2-sol');
  assert.equal(f.created[0].thinking, 'xhigh');
  await assert.rejects(openDesktopTask(f.root, { ...request, thinking: 'medium' }, { connectApp: f.connectApp }), { code: 'desktop_create_conflict' });
  assert.equal(f.created.length, 1);
});

test('lost create response is not retried; the original chat can finish its connection', async t => {
  const f = await fixture(t); let calls = 0;
  const connectApp = async context => ({ ...await f.connectApp(context), createThread: async () => { calls++; throw new Error('Transport closed'); } });
  await assert.rejects(openDesktopTask(f.root, f.input, { connectApp }), { code: 'desktop_create_unconfirmed' });
  assert.equal((await openDesktopTask(f.root, f.input, { connectApp })).state, 'unconfirmed'); assert.equal(calls, 1);
  assert.equal((await f.complete()).state, 'dispatched');
  assert.equal(calls, 1);
});

test('queued client ID is never used as a native chat ID', async t => {
  const f = await fixture(t);
  const connectApp = async context => ({ ...await f.connectApp(context), createThread: async () => ({ clientThreadId: 'pending-client' }) });
  const result = await openDesktopTask(f.root, f.input, { connectApp });
  assert.equal(result.threadId, null); assert.equal(result.clientThreadId, 'pending-client');
  assert.equal((await f.complete()).threadId, childId);
});

test('creation preflight rejects stale source, archived source and unmatched projects without reserving work', async t => {
  const f = await fixture(t);
  await assert.rejects(openDesktopTask(f.root, { ...f.input, expectedSourceRevision: 999 }, { connectApp: f.connectApp }), { code: 'desktop_wake_revision_conflict' });
  f.sourceState({ archived: true });
  await assert.rejects(openDesktopTask(f.root, f.input, { connectApp: f.connectApp }), { code: 'desktop_target_unavailable' });
  f.sourceState({ archived: false });
  await assert.rejects(openDesktopTask(f.root, { ...f.input, appProjectId: 'different' }, { connectApp: f.connectApp }), { code: 'desktop_project_unavailable' });
  assert.equal(f.created.length, 0); assert.equal((await getTask(f.root, f.project, f.input.taskId)).targetAgentId, null);
  await assert.rejects(readFile(f.receiptPath), { code: 'ENOENT' });
});

test('a missing Desktop binding or a reserved task cannot create a chat', async t => {
  const f = await fixture(t);
  await assert.rejects(connectDesktopCreationSource(f.root, { ...f.input, sourceAgentId: 'missing' }), { code: 'desktop_connection_required' });
  await updateTask(f.root, { project: f.project, taskId: f.input.taskId, expectedRevision: 1, targetAgentId: 'controller' });
  await assert.rejects(openDesktopTask(f.root, { ...f.input, expectedRevision: 2 }, { connectApp: f.connectApp }), { code: 'desktop_task_reserved' });
  assert.equal(f.created.length, 0);
});

test('only the new native chat in its saved workspace can connect', async t => {
  const f = await fixture(t); await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  for (const threadId of [sourceId, '33333333-3333-4333-8333-333333333333'])
    await assert.rejects(f.complete({ env: { ...f.env, CODEX_THREAD_ID: threadId } }), { code: 'desktop_target_mismatch' });
  await assert.rejects(f.complete({ env: { ...f.env, KELIVO_BRIDGE_AGENT_ID: 'inherited-cli' } }), { code: 'desktop_connection_required' });
  await assert.rejects(f.complete({ cwd: f.root }), { code: 'desktop_workspace_mismatch' });
  assert.equal((await listDesktopWake(f.root, f.project)).length, 1);
});

test('cancelling before connection leaves the new chat unbound and the task unclaimed', async t => {
  const f = await fixture(t); await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  const task = await getTask(f.root, f.project, f.input.taskId);
  await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'cancelled' });
  await assert.rejects(f.complete(), { code: 'desktop_task_not_ready' });
  assert.equal((await listDesktopWake(f.root, f.project)).length, 1);
});

test('a cancelled queued task is not sent by the Desktop monitor', async t => {
  const f = await fixture(t); const created = await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  await f.complete();
  const task = await getTask(f.root, f.project, f.input.taskId);
  await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'cancelled' });
  await deliverDesktopResults(f.root, { project: f.project, agentId: created.agentId }, { connectApp: f.connectApp });
  assert.equal(f.sent.length, 0);
});

test('recovery after the final receipt write deduplicates the already queued message', async t => {
  const f = await fixture(t); const created = await openDesktopTask(f.root, f.input, { connectApp: f.connectApp });
  const completed = await f.complete();
  const receipt = JSON.parse(await readFile(f.receiptPath, 'utf8'));
  receipt.state = 'connected'; delete receipt.messageId;
  await writeFile(f.receiptPath, JSON.stringify(receipt));
  const task = await getTask(f.root, f.project, f.input.taskId);
  await claimTask(f.root, { project: f.project, taskId: task.id, agentId: created.agentId, expectedRevision: task.revision });
  assert.equal((await f.complete()).messageId, completed.messageId);
  assert.equal((await readMessages(f.root, { project: f.project, toAgentId: created.agentId, includeBroadcast: false })).length, 1);
});

test('explicit creation reopens the App once, reconnects, then creates one chat', async t => {
  const f = await fixture(t); let launched = 0, reads = 0, closed = 0;
  const connectApp = async context => ({ ...await f.connectApp(context), close: async () => { closed++; }, readThread: async () => {
    reads++;
    if (reads <= 2) throw Object.assign(new Error('offline'), { code: 'desktop_connection_unavailable' });
    return { id: sourceId, archived: false, state: 'idle' };
  } });
  const result = await openDesktopTask(f.root, f.input, { connectApp,
    launchApp: async id => { assert.equal(id, sourceId); launched++; }, waitForApp: async () => {} });
  assert.equal(result.state, 'awaiting_connection'); assert.equal(launched, 1);
  assert.equal(f.created.length, 1); assert.equal(closed, 3);
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).attempts, 0);
});

test('read-only preflight and an already open App do not launch a process', async t => {
  const f = await fixture(t); let launched = 0;
  const deps = { launchApp: async () => { launched++; }, connectApp: async () => {
    throw Object.assign(new Error('offline'), { code: 'desktop_connection_unavailable' });
  } };
  await assert.rejects(connectDesktopCreationSource(f.root, f.input, deps), { code: 'desktop_connection_unavailable' });
  await openDesktopTask(f.root, f.input, { ...deps, connectApp: f.connectApp });
  assert.equal(launched, 0);
});

test('startup timeout leaves the task unreserved and does not create a receipt', async t => {
  const f = await fixture(t); let time = 0, launched = 0;
  await assert.rejects(openDesktopTask(f.root, f.input, {
    connectApp: async () => { throw Object.assign(new Error('offline'), { code: 'desktop_connection_unavailable' }); },
    launchApp: async () => { launched++; }, waitForApp: async () => { time += 1000; },
    now: () => time, startupTimeoutMs: 3000,
  }), { code: 'desktop_startup_timeout' });
  assert.equal(launched, 1); assert.equal(f.created.length, 0);
  const task = await getTask(f.root, f.project, f.input.taskId);
  assert.equal(task.targetAgentId, null); assert.equal(task.attempts, 0);
  await assert.rejects(readFile(f.receiptPath), { code: 'ENOENT' });
});

test('an archived or approval-waiting source is not reopened', async t => {
  const f = await fixture(t); let launched = 0;
  for (const state of [{ archived: true }, { archived: false, needsAttention: true }]) {
    f.sourceState(state);
    await assert.rejects(openDesktopTask(f.root, f.input, { connectApp: f.connectApp,
      launchApp: async () => { launched++; } }), { code: 'desktop_target_unavailable' });
  }
  assert.equal(launched, 0); assert.equal(f.created.length, 0);
});

test('launch failure stops before task reservation and is not retried', async t => {
  const f = await fixture(t); let launched = 0;
  await assert.rejects(openDesktopTask(f.root, f.input, {
    connectApp: async () => { throw Object.assign(new Error('offline'), { code: 'desktop_connection_unavailable' }); },
    launchApp: async () => { launched++; throw Object.assign(new Error('failed'), { code: 'desktop_launch_failed' }); },
  }), { code: 'desktop_launch_failed' });
  assert.equal(launched, 1); assert.equal((await getTask(f.root, f.project, f.input.taskId)).targetAgentId, null);
});

test('the Windows launcher rejects an invalid native target before running a command', async () => {
  let ran = false;
  const run = async () => { ran = true; };
  await assert.rejects(launchCodexDesktop("'; Start-Process invalid", { platform: 'win32', run }), { code: 'desktop_target_unavailable' });
  await assert.rejects(launchCodexDesktop(sourceId, { platform: 'linux', run }), { code: 'desktop_launch_unsupported' });
  assert.equal(ran, false);
});

test('App launcher errors remain bounded and omit native command output', async () => {
  let calls = 0;
  const options = { platform: 'win32', run: async () => { calls++; throw new Error('unfiltered command output'); } };
  await assert.rejects(launchCodexDesktop(sourceId, options), error => error.code === 'desktop_launch_failed'
    && !error.message.includes('unfiltered'));
  await assert.rejects(launchAntigravityApp(options), error => error.code === 'antigravity_launch_failed'
    && !error.message.includes('unfiltered'));
  assert.equal(calls, 2);
  await assert.rejects(launchAntigravityApp({ platform: 'linux' }), { code: 'antigravity_launch_unsupported' });
});

test('opening an App does not inherit the CLI home, credentials or conversation identity', async () => {
  const source = { CODEX_HOME: 'test-cli-home', CODEX_THREAD_ID: sourceId, CODEX_CLI_CHANNEL_KEY: 'synthetic-key',
    CODEX_APP_TOOLS_PIPE_PATH: 'synthetic-old-pipe', KELIVO_BRIDGE_RUN_ID: 'test-run', GEMINI_API_KEY: 'synthetic-key',
    ANTIGRAVITY_CSRF_TOKEN: 'synthetic-token', HOME: 'test-cli-home', NO_COLOR: '1', PATH: 'saved-path', HTTPS_PROXY: 'saved-proxy' };
  const launched = [];
  const run = async (_command, _args, options) => { launched.push(options.env); };
  await launchCodexDesktop(sourceId, { platform: 'win32', run, env: source, codexHome: 'saved-desktop-home' });
  await launchAntigravityApp({ platform: 'win32', run, env: source });
  assert.deepEqual(launched, [
    { PATH: 'saved-path', HTTPS_PROXY: 'saved-proxy', CODEX_HOME: 'saved-desktop-home' },
    { PATH: 'saved-path', HTTPS_PROXY: 'saved-proxy' },
  ]);
  assert.equal(source.CODEX_HOME, 'test-cli-home');
});
