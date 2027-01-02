import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireDirectoryLock } from './lock.mjs';
import { atomicWrite } from './atomic-file.mjs';
import { desktopError, discoverCodexAppContext } from './codex-app-client.mjs';
import { openDesktopAppServerMetadata } from './desktop-app-server.mjs';
import { connectDesktopCreationSource, listDesktopWake } from './desktop-wake.mjs';
import { connectCurrentDesktop } from '../scripts/connect-desktop.mjs';
import { automaticDeliveryAfter, getTask, listAgents, queueDesktopTask, readMessages, registerAgent, requiresTaskPreparation, updateTask } from './workflow.mjs';

const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const comparablePath = value => process.platform === 'win32'
  ? path.toNamespacedPath(path.resolve(value)).toLowerCase() : path.resolve(value);
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string'
  && path.isAbsolute(a) && path.isAbsolute(b) && comparablePath(a) === comparablePath(b);
const now = () => new Date().toISOString();
function receiptFile(root, project, taskId) {
  if (!PROJECT.test(project ?? '') || !ID.test(taskId ?? ''))
    throw desktopError('invalid_desktop_create_request');
  return path.join(path.resolve(root), '.runtime', 'desktop-creations', project, `${taskId}.json`);
}
const load = file => readFile(file, 'utf8').then(JSON.parse).catch(error => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const save = (file, receipt) => atomicWrite(file, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
const view = (receipt, duplicate = false) => ({ project: receipt.project, taskId: receipt.taskId,
  agentId: receipt.agentId, state: receipt.state, threadId: receipt.threadId ?? null,
  clientThreadId: receipt.clientThreadId ?? null, messageId: receipt.messageId ?? null, duplicate,
  ...(receipt.nativeProject ? { nativeProject: receipt.nativeProject } : {}) });

async function syncNativeProject(context, receipt, deps) {
  const unconfirmed = { state: 'unconfirmed' };
  let app;
  try {
    app = await openDesktopAppServerMetadata(context.goalControl, {
      baseEnv: deps.env, signal: deps.signal, spawnAppServer: deps.spawnProject,
      clientName: 'cli_link_project_assignment', errorCode: 'desktop_native_project_unavailable',
      methods: ['project/list', 'thread/read', 'thread/metadata/update'],
    });
    let projectId, cursor;
    do {
      const page = await app.request('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page?.data) || page.nextCursor != null && typeof page.nextCursor !== 'string'
        || cursor && page.nextCursor === cursor) return unconfirmed;
      for (const project of page.data) {
        if (!Array.isArray(project?.roots) || !project.roots.some(root => samePath(root?.path, receipt.cwd))) continue;
        if (projectId || typeof project.id !== 'string' || !project.id) return unconfirmed;
        projectId = project.id;
      }
      cursor = page.nextCursor;
    } while (cursor);
    if (!projectId) return unconfirmed;

    const threadId = context.threadId;
    const requestedAt = Math.floor(Date.parse(receipt.requestedAt) / 1000);
    const read = async () => (await app.request('thread/read', { threadId, includeTurns: false }))?.thread;
    const matches = thread => thread?.id === threadId && samePath(thread.cwd, receipt.cwd)
      && Number.isSafeInteger(thread.createdAt) && thread.createdAt >= requestedAt;
    const before = await read();
    if (!matches(before) || before.projectId != null && before.projectId !== '' && before.projectId !== projectId) return unconfirmed;
    if (before.projectId !== projectId) {
      await app.request('thread/metadata/update', { threadId, projectId });
      const after = await read();
      if (!matches(after) || after.projectId !== projectId) return unconfirmed;
    }
    return { state: 'confirmed', projectId };
  } catch { return unconfirmed; }
  finally { await app?.close().catch(() => {}); }
}

function pendingTask(task, receipt) {
  if (receipt.requestedAt && !(Date.parse(receipt.requestedAt) > automaticDeliveryAfter(Date.now())))
    throw desktopError('desktop_request_expired');
  if (task.status !== 'pending' || task.attempts >= task.maxAttempts || requiresTaskPreparation(task))
    throw desktopError('desktop_task_not_ready');
  if (task.targetAgentId && task.targetAgentId !== receipt.agentId) throw desktopError('desktop_task_reserved');
  if (!task.replyToAgentId || task.replyToAgentId === receipt.agentId) throw desktopError('desktop_controller_required');
  if (!samePath(task.workspacePath ?? task.cwd, receipt.cwd)) throw desktopError('desktop_workspace_mismatch');
}

// A stable task ID owns one creation receipt, including an uncertain native reply.
// This is the maintained CLI Link entry for controllers running in either CLI or App.
export async function openDesktopTask(root, input, deps = {}) {
  const file = receiptFile(root, input.project, input.taskId);
  if (!ID.test(input.sourceAgentId ?? '') || !Number.isSafeInteger(input.expectedSourceRevision) || input.expectedSourceRevision < 1
    || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
    || input.appProjectId !== undefined && (typeof input.appProjectId !== 'string' || !input.appProjectId)
    || input.model !== undefined && (typeof input.model !== 'string' || !/^[^\s\x00-\x1f]{1,120}$/.test(input.model))
    || input.thinking !== undefined && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(input.thinking))
    throw desktopError('invalid_desktop_create_request');
  const fields = ['project', 'taskId', 'sourceAgentId', 'expectedSourceRevision', 'expectedRevision', 'appProjectId', 'model', 'thinking'];
  const fingerprintInput = Object.fromEntries(fields.map(key => [key, input[key]]));
  await mkdir(path.dirname(file), { recursive: true });
  const unlock = await acquireDirectoryLock(file + '.lock', { waitMs: 15000 });
  let app;
  try {
    let receipt = await load(file);
    // A migration can preserve the original request fingerprint without saving its inputs.
    const fingerprintProject = receipt?.fingerprintProject;
    const migrated = fingerprintProject !== undefined;
    if (receipt && (receipt.project !== fingerprintInput.project || receipt.taskId !== fingerprintInput.taskId
      || migrated && (typeof fingerprintProject !== 'string' || !PROJECT.test(fingerprintProject))))
      throw desktopError('desktop_create_conflict');
    if (migrated) fingerprintInput.project = fingerprintProject;
    const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintInput)).digest('hex');
    if (receipt && receipt.fingerprint !== fingerprint) throw desktopError('desktop_create_conflict');
    // A migrated receipt only answers the retry. It cannot start native work.
    if (receipt && (migrated || receipt.state !== 'preparing')) return view(receipt, true);
    let task = await getTask(root, input.project, input.taskId);
    if (!receipt && task.revision !== input.expectedRevision) throw desktopError('desktop_task_revision_conflict');
    const cwd = task.workspacePath ?? task.cwd;
    if (!path.isAbsolute(cwd ?? '')) throw desktopError('desktop_workspace_mismatch');
    const agentId = receipt?.agentId ?? `codex-desktop-created-${fingerprint.slice(0, 32)}`;
    pendingTask(task, receipt ?? { agentId, cwd });
    app = await (deps.connectSource ?? connectDesktopCreationSource)(root, input, { ...deps, launchIfUnavailable: true });
    const projects = await app.listProjects();
    const matches = projects.filter(project => project.projectKind === 'local' && project.hostId === 'local'
      && samePath(project.path, cwd) && (!input.appProjectId || project.projectId === input.appProjectId));
    if (matches.length !== 1 || typeof matches[0].projectId !== 'string' || !matches[0].projectId)
      throw desktopError('desktop_project_unavailable');
    receipt ??= { schemaVersion: 1, project: input.project, taskId: input.taskId, fingerprint, agentId, cwd,
      sourceAgentId: input.sourceAgentId, sourceThreadId: app.context.threadId,
      appProjectId: matches[0].projectId, state: 'preparing', requestedAt: now(),
      ...(!matches[0].projectId.startsWith('local-') ? { nativeProject: { state: 'pending' } } : {}) };
    await save(file, receipt);
    const agents = await listAgents(root, input.project);
    if (!agents.some(agent => agent.agentId === agentId)) await registerAgent(root, { project: input.project, agentId,
      agentType: 'codex', runtime: 'desktop', displayName: task.title.slice(0, 120), capabilities: ['implement', 'review'], status: 'unavailable' });
    if (!task.targetAgentId) task = (await updateTask(root, { project: input.project, taskId: input.taskId,
      expectedRevision: task.revision, targetAgentId: agentId })).task;
    pendingTask(task, receipt);
    const helper = fileURLToPath(new URL('../scripts/open-desktop-task.mjs', import.meta.url));
    const command = [process.execPath, helper, '--connect', path.resolve(root), input.project, input.taskId];
    const prompt = `Connect this new chat to its authorized CLI Link task. In ${JSON.stringify(cwd)} run this exact argument array:\n${JSON.stringify(command)}\nReply only with the connection result; wait for CLI Link to deliver the task.`;
    receipt.state = 'creating';
    await save(file, receipt);
    try {
      const created = await app.createThread({ target: { type: 'project', projectId: receipt.appProjectId, environment: { type: 'local' } },
        title: task.title, prompt, ...(input.model ? { model: input.model } : {}), ...(input.thinking ? { thinking: input.thinking } : {}) });
      Object.assign(receipt, created, { state: 'awaiting_connection', createdAt: now() });
      await save(file, receipt);
    } catch (error) {
      receipt.state = 'unconfirmed';
      await save(file, receipt);
      throw desktopError(error.code === 'desktop_create_unsupported' ? error.code : 'desktop_create_unconfirmed');
    }
    return view(receipt);
  } finally { await app?.close().catch(() => {}); await unlock(); }
}

// Executed only inside the newly created chat. Its own App Tools environment
// provides identity; the controller's saved context is never copied to it.
export async function connectCreatedDesktopTask(root, input, deps = {}) {
  const file = receiptFile(root, input.project, input.taskId);
  const context = await discoverCodexAppContext(deps.env ?? process.env);
  const unlock = await acquireDirectoryLock(file + '.lock', { waitMs: 15000 });
  try {
    const receipt = await load(file);
    if (!receipt || receipt.state === 'preparing') throw desktopError('desktop_create_receipt_missing');
    if (context.threadId === receipt.sourceThreadId || receipt.threadId && context.threadId !== receipt.threadId)
      throw desktopError('desktop_target_mismatch');
    if (!samePath(deps.cwd ?? process.cwd(), receipt.cwd)) throw desktopError('desktop_workspace_mismatch');
    if (receipt.state === 'dispatched') return view(receipt, true);
    if (receipt.state === 'connected') {
      const previous = await readMessages(root, { project: input.project, taskId: input.taskId, toAgentId: receipt.agentId,
        event: 'desktop_task_ready', includeBroadcast: false, includeAcked: true, limit: 1 });
      if (previous[0]) {
        receipt.state = 'dispatched'; receipt.messageId = previous[0].id;
        await save(file, receipt);
        return view(receipt, true);
      }
    }
    pendingTask(await getTask(root, input.project, input.taskId), receipt);
    const bindings = await listDesktopWake(root, input.project);
    let binding = bindings.find(value => value.agentId === receipt.agentId);
    if (binding && (binding.threadId !== context.threadId || !binding.enabled)) throw desktopError('desktop_target_mismatch');
    binding ??= await connectCurrentDesktop({ root, project: input.project, agentId: receipt.agentId, env: deps.env ?? process.env }, deps);
    receipt.threadId = context.threadId;
    // Record the canonical project of a new explicitly registered chat before dispatch.
    if (receipt.nativeProject?.state === 'pending') receipt.nativeProject = await syncNativeProject(context, receipt, deps);
    receipt.state = 'connected';
    await save(file, receipt);
    const task = await getTask(root, input.project, input.taskId);
    pendingTask(task, receipt);
    const message = await queueDesktopTask(root, { project: input.project, taskId: task.id,
      agentId: receipt.agentId, expectedRevision: task.revision });
    receipt.state = 'dispatched';
    receipt.messageId = message.id;
    receipt.connectedAt = now();
    await save(file, receipt);
    return view(receipt);
  } finally { await unlock(); }
}
