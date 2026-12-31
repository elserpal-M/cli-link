import "./support/test-temp.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { antigravityAppClient, connectAntigravityApp, disconnectAntigravityApp, getAntigravityAppConnection, deliverAntigravityAppInbox } from '../src/antigravity-app.mjs';
import { createAntigravityAppService } from '../src/antigravity-app-service.mjs';
import { openAntigravityAppTask, getAntigravityAppCreation, processAntigravityAppCreation, connectCreatedAntigravityAppTask, connectCreatedAntigravityAppFromHook } from '../src/antigravity-app-create.mjs';
import { registerAgent, createTask, getTask, updateTask, claimTask, readMessages } from '../src/workflow.mjs';

async function fixture(t, { title = 'Small check' } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'app-create-'));
  t.after(async () => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); await rm(directory, { recursive: true, force: true }); });
  const root = path.join(directory, 'store'), cwd = path.join(directory, 'workspace'); await mkdir(cwd);
  const project = 'app-create', id = randomUUID(), created = [], renamed = [], initial = [], sent = [], focused = [];
  await registerAgent(root, { project, agentId: 'controller', agentType: 'codex', runtime: 'external' });
  const task = await createTask(root, { project, taskId: 'small-check', kind: 'research', title, goal: 'Private fixture task', cwd,
    replyToAgentId: 'controller', maxAttempts: 1 });
  const input = { project, taskId: task.id, expectedRevision: task.revision, model: 'native-flash' };
  const native = { id, archived: false, runState: 'RUN_STATE_IDLE', updateTime: '2026-12-01T00:00:00Z', title: 'Small check' };
  const client = { listModels: async () => [{ id: 'native-flash', disabled: false }],
    createConversation: async value => { created.push(value); return { id, requestedModel: value.model }; },
    renameConversation: async (id, title) => { renamed.push([id, title]); native.title = title; },
    sendInitial: async (...args) => { initial.push(args); }, focusConversation: async value => { focused.push(value); },
    readConversation: async () => ({ ...native }), readExecution: async () => ({ executionId: randomUUID(), reason: 'NO_TOOL_CALL' }),
    send: async (...args) => { sent.push(args); } };
  let installs = 0, launches = 0;
  const deps = { client, cwd, env: { ANTIGRAVITY_CONVERSATION_ID: id }, configurationDirectory: path.join(directory, 'config'),
    installService: async () => { installs++; }, launchApp: async () => { launches++; } };
  const receiptFile = path.join(root, '.runtime/antigravity-app/creations', project, task.id + '.json');
  return { root, cwd, project, id, input, client, native, deps, created, renamed, initial, sent, focused, receiptFile,
    counts: () => ({ installs, launches }), open: () => openAntigravityAppTask(root, input, deps),
    process: () => processAntigravityAppCreation(root, input, deps),
    connect: extra => connectCreatedAntigravityAppTask(root, input, { ...deps, ...extra }) };
}

test('a queued App launch cannot start a conversation after a day offline', async context => {
  const state = await fixture(context);
  await state.open();
  const receipt = JSON.parse(await readFile(state.receiptFile, 'utf8'));
  receipt.requestedAt = new Date(Date.now() - 86400000).toISOString();
  await writeFile(state.receiptFile, JSON.stringify(receipt));
  const result = await state.process();
  assert.deepEqual([result.state, result.code], ['cancelled', 'antigravity_request_expired']);
  assert.equal((await state.process()).duplicate, true);
  assert.equal(state.created.length + state.initial.length, 0);
  assert.equal((await getTask(state.root, state.project, state.input.taskId)).attempts, 0);
});

test('CLI controller creates, connects the exact native chat, and receives one ordinary task result', async t => {
  const f = await fixture(t);
  assert.equal((await f.open()).state, 'queued');
  const started = await f.process(); assert.equal(started.state, 'awaiting_connection');
  assert.equal(started.title, 'workspace · Small check');
  assert.equal(started.titleState, 'requested');
  assert.deepEqual(f.renamed, [[f.id, started.title]]);
  assert.equal(started.focusState, 'requested');
  assert.equal(started.conversationId, f.id); assert.equal(f.created.length, 1);
  assert.deepEqual(f.created[0], { cwd: f.cwd, model: 'native-flash' });
  assert.equal(f.initial[0][0], f.id); assert.equal(f.initial[0][2].model, 'native-flash');
  assert.match(f.initial[0][1], /native inbox notice/); assert.doesNotMatch(f.initial[0][1], /Private fixture task|--connect|\.mjs|permission|powershell/i);
  assert.deepEqual(f.focused, [f.id]);
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).attempts, 0);
  assert.equal((await f.connect()).state, 'dispatched');
  const identity = { project: f.project, conversationId: f.id };
  const binding = await getAntigravityAppConnection(f.root, identity);
  assert.equal(binding.autoReceive, true); assert.equal(binding.autoWake, true);
  assert.equal((await f.connect()).duplicate, true);
  await deliverAntigravityAppInbox(f.root, { ...identity, expectedRevision: binding.revision }, f.deps);
  await deliverAntigravityAppInbox(f.root, { ...identity, expectedRevision: binding.revision }, f.deps);
  assert.equal(f.sent.length, 1);
  let task = await getTask(f.root, f.project, f.input.taskId);
  task = await claimTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, agentId: binding.agentId });
  await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'completed',
    sender: 'antigravity', summary: 'Synthetic roundtrip', verification: 'Contract only' });
  const messages = await readMessages(f.root, { project: f.project, toAgentId: 'controller', taskId: task.id, includeBroadcast: false });
  assert.equal(messages.filter(message => message.taskStatus === 'completed').length, 1);
});

test('identical concurrent requests share one queue and changed options cannot overwrite it', async t => {
  const f = await fixture(t), results = await Promise.all([f.open(), f.open()]);
  assert.equal(results.filter(result => result.duplicate).length, 1);
  assert.deepEqual(f.counts(), { installs: 1, launches: 1 });
  await assert.rejects(openAntigravityAppTask(f.root, { ...f.input, model: 'another-model' }, f.deps), { code: 'antigravity_create_conflict' });
  await f.process(); await f.process(); assert.equal(f.created.length, 1); assert.equal(f.initial.length, 1);
});

test('creation titles normalize whitespace, avoid a repeated project prefix and bound the full title', async t => {
  const cases = [
    { title: 'Fix\n  sign-in', input: {}, expected: 'workspace · Fix sign-in' },
    { title: 'Fix sign-in', input: { projectShortName: '  Client\n App  ' }, expected: 'Client App · Fix sign-in' },
    { title: 'CLIENT APP · Fix sign-in', input: { projectShortName: 'Client App' }, expected: 'CLIENT APP · Fix sign-in' },
    { title: 'Fix sign-in', input: { projectShortName: 'Client App', title: '  手动\n  标题  ' }, expected: '手动 标题' },
    { title: 'Fix sign-in', input: { title: '界'.repeat(118) + '📱尾' }, expected: '界'.repeat(118) + '…' },
  ];
  for (const sample of cases) {
    const f = await fixture(t, { title: sample.title });
    const input = { ...f.input, ...sample.input };
    assert.equal((await openAntigravityAppTask(f.root, input, f.deps)).title, sample.expected);
    await f.process();
    assert.deepEqual(f.renamed, [[f.id, sample.expected]]);
    assert.equal((await openAntigravityAppTask(f.root, input, f.deps)).duplicate, true);
    await assert.rejects(openAntigravityAppTask(f.root, { ...input, title: 'Different title' }, f.deps), { code: 'antigravity_create_conflict' });
  }
});

test('the script combines --title with --choose-permissions and overrides the JSON title', async t => {
  const f = await fixture(t), title = '客户 · 权限检查';
  await openAntigravityAppTask(f.root, { ...f.input, title, permissionMode: 'choose_in_app' }, f.deps);
  const requestFile = path.join(path.dirname(f.root), 'request.json');
  await writeFile(requestFile, JSON.stringify({ ...f.input, title: 'Title from JSON' }));
  const script = fileURLToPath(new URL('../scripts/open-antigravity-app-task.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath,
    [script, '--choose-permissions', '--title', title, f.root, requestFile], { windowsHide: true, timeout: 10000 });
  const result = JSON.parse(stdout);
  assert.equal(result.duplicate, true);
  assert.equal(result.title, title);
  assert.equal(result.permissionMode, 'choose_in_app');
});

test('an uncertain title update leaves creation and dispatch available', async t => {
  const f = await fixture(t); await f.open(); let attempts = 0;
  f.client.renameConversation = async () => { attempts++; throw Error('private native title error'); };
  assert.equal((await f.process()).state, 'awaiting_connection');
  const receipt = await getAntigravityAppCreation(f.root, f.input);
  assert.equal(receipt.title, 'workspace · Small check');
  assert.equal(receipt.titleState, 'unconfirmed');
  assert.doesNotMatch(await readFile(f.receiptFile, 'utf8'), /private native title error/);
  await f.process();
  assert.equal(attempts, 1);
  assert.equal(f.initial.length, 1);
});

test('unknown create response or bootstrap send never creates or sends twice', async t => {
  for (const at of ['create', 'send']) {
    const f = await fixture(t); await f.open(); let attempts = 0;
    if (at === 'create') f.client.createConversation = async () => { attempts++; throw Error('private native error'); };
    else f.client.sendInitial = async () => { attempts++; throw Error('private native error'); };
    assert.equal((await f.process()).state, 'unconfirmed');
    await f.open(); await f.process(); assert.equal(attempts, 1);
    assert.doesNotMatch(await readFile(f.receiptFile, 'utf8'), /private native error/);
    if (at === 'send') assert.equal((await f.connect()).state, 'dispatched', 'The exact chat may confirm a lost send reply');
  }
});

test('focus uncertainty stays separate from delivery and never repeats the bootstrap', async t => {
  const f = await fixture(t); await f.open(); let calls = 0;
  f.client.focusConversation = async () => { calls++; throw Error('private native focus error'); };
  const result = await f.process();
  assert.equal(result.state, 'awaiting_connection'); assert.equal(result.focusState, 'unconfirmed');
  assert.equal((await getAntigravityAppCreation(f.root, f.input)).focusState, 'unconfirmed');
  assert.doesNotMatch(await readFile(f.receiptFile, 'utf8'), /private native focus error/);
  await f.process(); await f.open();
  assert.equal(calls, 1); assert.equal(f.initial.length, 1);
  assert.equal((await f.connect()).state, 'dispatched');
});

test('title and focus finish before bootstrap starts the native connection command', async t => {
  const f = await fixture(t); await f.open(); const order = [];
  const create = f.client.createConversation;
  f.client.createConversation = async input => { order.push('create'); return create(input); };
  f.client.renameConversation = async () => { order.push('rename'); };
  f.client.focusConversation = async () => { order.push('focus'); };
  f.client.sendInitial = async () => { order.push('send'); };
  await f.process(); assert.deepEqual(order, ['create', 'rename', 'focus', 'send']);
});

test('cancelled, revised or retargeted work is not sent to a new App conversation', async t => {
  for (const at of ['queued', 'created', 'focus', 'connect']) {
    const f = await fixture(t); await f.open();
    const cancel = async () => { const task = await getTask(f.root, f.project, f.input.taskId);
      await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'cancelled' }); };
    if (at === 'queued') await cancel();
    if (at === 'created') f.client.createConversation = async () => { await cancel(); return { id: f.id }; };
    if (at === 'focus') f.client.focusConversation = cancel;
    const result = await f.process();
    if (at !== 'connect') { assert.equal(result.state, 'cancelled'); assert.equal(f.initial.length, 0); }
    else { await cancel(); await assert.rejects(f.connect(), { code: 'antigravity_task_not_ready' }); }
    if (at === 'queued' || at === 'created') assert.equal(f.focused.length, 0);
    assert.equal(await getAntigravityAppConnection(f.root, { project: f.project, conversationId: f.id }), null);
  }
});

test('a Sidecar, wrong conversation or changed workspace cannot bind the new chat', async t => {
  const f = await fixture(t); await f.open(); await f.process();
  for (const env of [{}, { ANTIGRAVITY_CONVERSATION_ID: randomUUID() }])
    await assert.rejects(f.connect({ env }), { code: 'antigravity_current_conversation_required' });
  await assert.rejects(f.connect({ cwd: path.dirname(f.cwd) }), { code: 'antigravity_workspace_mismatch' });
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).targetAgentId, null);
});

test('unavailable requested model stops before creating or sending', async t => {
  const f = await fixture(t); await f.open(); f.client.listModels = async () => [{ id: 'native-flash', disabled: true }];
  assert.equal((await f.process()).code, 'antigravity_model_unavailable');
  assert.equal(f.created.length, 0); assert.equal(f.initial.length, 0);
});

test('the existing App service processes queued creation without a prior chat binding', async t => {
  const f = await fixture(t); await f.open();
  const service = createAntigravityAppService(f.root, { ...f.deps, watch: false }); t.after(() => service.close());
  await service.tick(); await service.tick();
  assert.equal((await getAntigravityAppCreation(f.root, f.input)).state, 'awaiting_connection');
  assert.equal(f.created.length, 1); assert.equal(f.initial.length, 1);
});

test('native creation and first send select the live model and leave permissions/config discovery native', async () => {
  const id = randomUUID(), messageId = randomUUID(), calls = [];
  const client = antigravityAppClient({ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:12345', ANTIGRAVITY_CSRF_TOKEN: 'private-fixture' }, {
    fetch: async (url, options) => { calls.push({ url: url.pathname, body: JSON.parse(options.body) });
      return { ok: true, json: async () => url.pathname.endsWith('GetCascadeModelConfigData')
        ? { clientModelConfigs: [{ label: 'Flash', modelId: 'native-flash', modelOrAlias: { model: 'MODEL_PLACEHOLDER_LIVE' } }] }
        : url.pathname.endsWith('StartCascade') ? { cascadeId: id } : {} }; } });
  const created = await client.createConversation({ cwd: process.cwd(), model: 'native-flash' });
  await client.renameConversation(created.id, 'Workspace · Connect');
  await client.sendInitial(created.id, 'Connect', { model: 'native-flash', messageId });
  await client.focusConversation(created.id);
  const started = calls.find(row => row.url.endsWith('StartCascade')).body;
  assert.equal(started.requestedModel, 'MODEL_PLACEHOLDER_LIVE');
  assert.equal(started.source, 'CORTEX_TRAJECTORY_SOURCE_AGENT_API');
  const renamed = calls.find(row => row.url === '/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations').body;
  assert.deepEqual(renamed, { cascadeId: id, annotations: { title: 'Workspace · Connect' }, mergeAnnotations: true });
  const sent = calls.find(row => row.url.endsWith('SendUserCascadeMessage')).body;
  assert.deepEqual(sent, { cascadeId: id, items: [{ text: 'Connect' }], clientMessageId: messageId,
    cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PLACEHOLDER_LIVE' },
      toolConfig: { mcp: { nonBlockingTurnLoad: false } } } },
    customAgentSpec: { builtinAgent: { defaultAgent: { isInteractive: true, surface: 'AGENT_SURFACE_HUB' } } } });
  assert.doesNotMatch(JSON.stringify(calls), /staticConfig|permission|private-fixture/);
  const count = calls.length;
  await assert.rejects(client.createConversation({ cwd: process.cwd(), model: 'removed' }), { code: 'antigravity_model_unavailable' });
  assert.equal(calls.length, count + 1);
});

async function runNativeHook(f, event, envExtra = {}) {
  const env = { ...process.env, NODE_NO_WARNINGS: '1', ANTIGRAVITY_CONVERSATION_ID: f.id, ...envExtra };
  delete env.ANTIGRAVITY_LS_ADDRESS; delete env.ANTIGRAVITY_CSRF_TOKEN;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../scripts/antigravity-app-hook.mjs', import.meta.url)),
    '--root', f.root, '--project', f.project, '--event', event.hookEventName], { env, cwd: f.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill(), 10000);
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); child.stdin.end(JSON.stringify(event)); }).finally(() => clearTimeout(timeout));
  assert.equal(code, 0, stderr || 'native Hook timed out'); assert.equal(stderr, '');
  return JSON.parse(stdout);
}
const preInvocation = f => ({ hookEventName: 'PreInvocation', conversationId: f.id, cwd: f.cwd, invocationNum: 0 });

test('choosing permissions in the App waits for its first user turn and binds the original task once', async t => {
  const f = await fixture(t);
  const input = { ...f.input, permissionMode: 'choose_in_app' };
  assert.equal((await openAntigravityAppTask(f.root, input, f.deps)).permissionMode, 'choose_in_app');
  const creation = await f.process();
  assert.equal(creation.state, 'awaiting_user_start');
  assert.equal(creation.conversationId, f.id);
  assert.equal(creation.titleState, 'requested');
  assert.deepEqual(f.renamed, [[f.id, 'workspace · Small check']]);
  assert.deepEqual(f.focused, [f.id]);
  assert.equal((await f.process()).state, 'awaiting_user_start');
  assert.equal((await openAntigravityAppTask(f.root, input, f.deps)).duplicate, true);
  await assert.rejects(f.open(), { code: 'antigravity_create_conflict' });
  assert.equal(f.created.length, 1);
  assert.equal(f.initial.length, 0);
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).targetAgentId, null);
  const first = await runNativeHook(f, preInvocation(f));
  assert.match(JSON.stringify(first.injectSteps), /small-check/);
  assert.equal((await getAntigravityAppCreation(f.root, input)).state, 'dispatched');
  assert.deepEqual(await runNativeHook(f, preInvocation(f)), {});
  assert.equal(f.initial.length, 0);
});

test('the explicit native mode reuses earlier requests and unsupported permission modes cannot launch', async t => {
  const f = await fixture(t);
  await assert.rejects(openAntigravityAppTask(f.root, { ...f.input, permissionMode: 'unknown' }, f.deps), { code: 'invalid_antigravity_create_request' });
  await assert.rejects(openAntigravityAppTask(f.root, { ...f.input, title: ' \n ' }, f.deps), { code: 'invalid_antigravity_create_request' });
  await assert.rejects(openAntigravityAppTask(f.root, { ...f.input, projectShortName: 123 }, f.deps), { code: 'invalid_antigravity_create_request' });
  assert.equal(f.counts().launches, 0);
  await f.open();
  const oldReceipt = JSON.parse(await readFile(f.receiptFile, 'utf8'));
  delete oldReceipt.title;
  await writeFile(f.receiptFile, JSON.stringify(oldReceipt));
  const duplicate = await openAntigravityAppTask(f.root, { ...f.input, permissionMode: 'native' }, f.deps);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.permissionMode, 'native');
  assert.equal(f.counts().launches, 1);
  assert.equal((await f.process()).title, 'workspace · Small check');
  assert.deepEqual(f.renamed, [[f.id, 'workspace · Small check']]);
});

test('native first-turn Hook binds and injects the assigned task before send returns without a model command or RPC credentials', async t => {
  const f = await fixture(t); await f.open();
  const configFile = path.join(f.deps.configurationDirectory, 'config.json');
  const config = JSON.stringify({ userSettings: { globalPermissionGrants: { deny: ['command(*)'], allow: ['mcp(cli_link/*)'] } } });
  await mkdir(path.dirname(configFile), { recursive: true }); await writeFile(configFile, config);
  let hooksBeforeCreate = false, first, hookError;
  const create = f.client.createConversation;
  f.client.createConversation = async input => {
    const hooks = JSON.parse(await readFile(path.join(f.deps.configurationDirectory, 'hooks.json'), 'utf8'));
    hooksBeforeCreate = Object.values(hooks).some(group => group.PreInvocation?.length);
    return create(input);
  };
  f.client.sendInitial = async (...args) => {
    f.initial.push(args);
    try { first = await runNativeHook(f, preInvocation(f)); } catch (error) { hookError = error; throw error; }
  };
  assert.equal((await f.process()).state, 'dispatched'); assert.equal(hooksBeforeCreate, true);
  assert.ifError(hookError);
  assert.match(JSON.stringify(first.injectSteps), /small-check/);
  const task = await getTask(f.root, f.project, f.input.taskId);
  assert.equal(task.targetAgentId, 'agy-app-' + f.id); assert.equal(task.attempts, 0);
  assert.equal(await readFile(configFile, 'utf8'), config, 'native permission rules unchanged');
  await assert.rejects(readFile(path.join(f.root, '.runtime/antigravity-app/creations/.native', f.id + '.json')), { code: 'ENOENT' });
  assert.deepEqual(await runNativeHook(f, preInvocation(f)), {}, 'same task notification is not reinjected');
  assert.equal(f.initial.length, 1); assert.equal(f.sent.length, 0);
});

test('native confirmed binding survives a lost send response without a second bootstrap', async t => {
  const f = await fixture(t); await f.open(); let calls = 0;
  f.client.sendInitial = async () => { calls++; await runNativeHook(f, preInvocation(f)); throw Error('lost response'); };
  assert.equal((await f.process()).state, 'dispatched');
  await f.process(); assert.equal(calls, 1);
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).attempts, 0);
});

test('native bootstrap ignores ordinary chats, another project and other native identities', async t => {
  const f = await fixture(t); await f.open(); await f.process();
  for (const [project,event,env] of [
    [f.project, preInvocation(f), {}],
    [f.project, { ...preInvocation(f), conversationId: randomUUID() }, f.deps.env],
    ['other-project', preInvocation(f), f.deps.env],
    [f.project, { ...preInvocation(f), hookEventName: 'Stop' }, f.deps.env],
  ]) assert.equal((await connectCreatedAntigravityAppFromHook(f.root, project, event, { ...f.deps, env })).state, 'ignored');
  const ordinary = { ...preInvocation(f), conversationId: randomUUID() };
  assert.equal((await connectCreatedAntigravityAppFromHook(f.root, f.project, ordinary, { ...f.deps, env: { ANTIGRAVITY_CONVERSATION_ID: ordinary.conversationId } })).state, 'ignored');
  await assert.rejects(connectCreatedAntigravityAppFromHook(f.root, f.project, { ...preInvocation(f), cwd: path.dirname(f.cwd) }, f.deps), { code: 'antigravity_workspace_mismatch' });
  assert.equal((await getTask(f.root, f.project, f.input.taskId)).targetAgentId, null);
});

test('cancelled tasks and changed creation receipts cannot be bound by a native Hook', async t => {
  for (const change of ['cancel', 'fingerprint']) {
    const f = await fixture(t); await f.open(); await f.process();
    if (change === 'cancel') {
      const task = await getTask(f.root, f.project, f.input.taskId);
      await updateTask(f.root, { project: f.project, taskId: task.id, expectedRevision: task.revision, status: 'cancelled' });
    } else { const receipt = JSON.parse(await readFile(f.receiptFile, 'utf8')); receipt.fingerprint = 'changed'; await writeFile(f.receiptFile, JSON.stringify(receipt)); }
    await assert.rejects(connectCreatedAntigravityAppFromHook(f.root, f.project, preInvocation(f), f.deps));
    assert.equal(await getAntigravityAppConnection(f.root, { project: f.project, conversationId: f.id }), null);
    assert.equal((await getTask(f.root, f.project, f.input.taskId)).attempts, 0);
  }
});

test('native bootstrap finishes an interrupted registration but respects an explicitly disconnected binding', async t => {
  for (const disabled of [false, true]) {
    const f = await fixture(t); await f.open(); await f.process();
    const identity = { project: f.project, conversationId: f.id };
    await connectAntigravityApp(f.root, { ...identity, expectedRevision: 0, enabled: true, autoReceive: true, autoWake: true }, f.deps);
    if (disabled) await disconnectAntigravityApp(f.root, { ...identity, expectedRevision: 1 });
    const output = await runNativeHook(f, preInvocation(f));
    const binding = await getAntigravityAppConnection(f.root, identity);
    const task = await getTask(f.root, f.project, f.input.taskId);
    if (disabled) {
      assert.deepEqual(output, {}); assert.equal(binding.enabled, false); assert.equal(task.targetAgentId, null);
    } else {
      assert.match(JSON.stringify(output), /small-check/); assert.equal(task.targetAgentId, binding.agentId);
      assert.equal((await getAntigravityAppCreation(f.root, f.input)).state, 'dispatched');
    }
    assert.equal(task.attempts, 0);
  }
});
