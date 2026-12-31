import "./support/test-temp.mjs";
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { connectCreatedDesktopTask, openDesktopTask } from '../src/desktop-create.mjs';
import { createTask, readMessages, registerAgent } from '../src/workflow.mjs';

const sourceId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
const projectId = '33333333-3333-4333-8333-333333333333';
const uiProjectId = '44444444-4444-4444-8444-444444444444';

function mockServer(onRequest) {
  const calls = [];
  const spawnProject = (_file, args, options) => {
    assert.deepEqual(args, ['app-server', '--listen', 'stdio://', '-c', 'features.plugins=false']);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.CODEX_APP_TOOLS_PIPE_PATH, undefined);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    const lines = createInterface({ input: child.stdin });
    lines.on('line', line => {
      const request = JSON.parse(line);
      calls.push(request);
      if (request.id === undefined) return;
      const reply = request.method === 'initialize' ? { result: {} } : onRequest(request);
      child.stdout.write(JSON.stringify({ id: request.id, ...reply }) + '\n');
    });
    child.kill = () => {
      lines.close();
      child.stdout.end();
      child.emit('exit');
      child.emit('close');
    };
    return child;
  };
  return { spawnProject, calls };
}

async function fixture(t, { uiId = uiProjectId, queued = false, scenario } = {}) {
  const temp = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temp, 'cli-link-native-project-'));
  t.after(async () => {
    const resolved = await realpath(root);
    assert.equal(path.dirname(resolved), temp);
    assert.match(path.basename(resolved), /^cli-link-native-project-[a-z0-9]{6}$/iu);
    await rm(resolved, { recursive: true, force: true });
  });
  const cwd = path.join(root, 'workspace');
  const home = path.join(root, 'profile');
  const serverPath = path.join(home, 'plugins/cache/openai-bundled/codex-app-tools/1/server.mjs');
  await mkdir(cwd);
  await mkdir(path.dirname(serverPath), { recursive: true });
  await writeFile(serverPath, '// Synthetic adapter');
  const project = 'project-fixture';
  await registerAgent(root, { project, agentId: 'controller', agentType: 'antigravity', runtime: 'external', status: 'available' });
  const task = await createTask(root, { project, taskId: 'child-task', title: 'Fixture', goal: 'Synthetic work',
    replyToAgentId: 'controller', cwd });
  const input = { project, taskId: task.id, sourceAgentId: 'source', expectedSourceRevision: 1, expectedRevision: task.revision };
  const created = [];
  const opened = await openDesktopTask(root, input, { connectSource: async () => ({
    context: { threadId: sourceId },
    listProjects: async () => [{ projectId: uiId, projectKind: 'local', hostId: 'local', path: cwd }],
    createThread: async input => {
      created.push(input);
      return queued ? { clientThreadId: 'queued-fixture' } : { threadId: childId, hostId: 'local' };
    },
    close: async () => {},
  }) });
  const native = { id: childId, cwd: path.toNamespacedPath(cwd), createdAt: Math.floor(Date.now() / 1000), projectId: null };
  const fake = mockServer(({ method, params }) => {
    switch (method) {
      case 'project/list':
        if (scenario === 'unsupported') return { error: { code: -32601 } };
        if (!params.cursor) return { result: { data: [{ id: 'other', roots: [{ path: path.join(cwd, 'child') }] }], nextCursor: 'next' } };
        return { result: { data: [{ id: projectId, roots: [{ path: cwd }] },
          ...(scenario === 'ambiguous' ? [{ id: 'another', roots: [{ path: cwd }] }] : [])] } };
      case 'thread/read':
        return { result: { thread: { ...native,
          ...(scenario === 'old' ? { createdAt: 0 } : scenario === 'foreign' ? { projectId: 'manually-assigned' } : {}) } } };
      case 'thread/metadata/update':
        native.projectId = params.projectId;
        return scenario === 'unconfirmed' ? { error: { code: -32603 } } : { result: { thread: native } };
      default: throw new Error('Unexpected native method ' + method);
    }
  });
  const env = { CODEX_HOME: home, CODEX_THREAD_ID: childId, CODEX_APP_TOOLS_PIPE_PATH: 'fixture-pipe',
    CODEX_APP_RUNTIME_CLI_PATH: process.execPath, OPENAI_API_KEY: 'fixture-only' };
  const connectApp = async ({ threadId }) => ({
    readThread: async () => ({ id: threadId, state: 'active', archived: false }),
    close: async () => {},
  });
  const receiptPath = path.join(root, '.runtime', 'desktop-creations', project, task.id + '.json');
  return { created, opened, calls: fake.calls, receiptPath,
    connect: () => connectCreatedDesktopTask(root, { project, taskId: task.id }, { cwd, env, connectApp, spawnProject: fake.spawnProject }),
    messages: () => readMessages(root, { project, taskId: task.id, toAgentId: opened.agentId, includeBroadcast: false }),
  };
}

test('a queued named project uses the child native identity and confirms project metadata before one dispatch', async t => {
  const f = await fixture(t, { queued: true });
  assert.equal(f.opened.threadId, null);
  assert.equal(f.opened.clientThreadId, 'queued-fixture');
  assert.deepEqual(f.created[0].target, { type: 'project', projectId: uiProjectId, environment: { type: 'local' } });
  const result = await f.connect();
  assert.deepEqual(result.nativeProject, { state: 'confirmed', projectId });
  assert.equal(result.state, 'dispatched');
  assert.deepEqual(f.calls.filter(call => call.method.startsWith('thread/')).map(({ method, params }) => [method, params]), [
    ['thread/read', { threadId: childId, includeTurns: false }],
    ['thread/metadata/update', { threadId: childId, projectId }],
    ['thread/read', { threadId: childId, includeTurns: false }],
  ]);
  assert.deepEqual(JSON.parse(await readFile(f.receiptPath, 'utf8')).nativeProject, result.nativeProject);
  assert.equal((await f.connect()).messageId, result.messageId);
  assert.equal(f.calls.filter(call => call.method === 'thread/metadata/update').length, 1);
  assert.equal((await f.messages()).length, 1);
});

test('inferred directory projects retain their existing App Tools dispatch', async t => {
  const f = await fixture(t, { uiId: 'local-inferred-fixture' });
  const result = await f.connect();
  assert.equal(result.state, 'dispatched');
  assert.equal(result.nativeProject, undefined);
  assert.deepEqual(f.calls, []);
});

test('uncertain or ineligible project metadata preserves the original chat and receipt', async t => {
  for (const scenario of ['old', 'foreign', 'ambiguous', 'unsupported', 'unconfirmed']) {
    await t.test(scenario, async sub => {
      const f = await fixture(sub, { scenario });
      const result = await f.connect();
      const duplicate = await f.connect();
      assert.equal(result.state, 'dispatched');
      assert.deepEqual(result.nativeProject, { state: 'unconfirmed' });
      assert.equal(duplicate.messageId, result.messageId);
      assert.equal(f.calls.filter(call => call.method === 'thread/metadata/update').length, scenario === 'unconfirmed' ? 1 : 0);
      assert.equal((await f.messages()).length, 1);
    });
  }
});
