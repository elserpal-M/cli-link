import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { acquireDirectoryLock } from './lock.mjs';
import { atomicWrite } from './atomic-file.mjs';
import { automaticDeliveryAfter, getTask, requiresTaskPreparation, updateTask } from './workflow.mjs';
import { ANTIGRAVITY_APP_TITLE_LIMIT, antigravityAppClient, connectAntigravityApp, getAntigravityAppConnection, installAntigravityAppService, installAntigravityAppInboxHooks } from './antigravity-app.mjs';
import { launchAntigravityApp } from './desktop-launch.mjs';

const ID = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const PROJECT = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const failure = code => Object.assign(new Error(code), { code });
const now = () => new Date().toISOString();
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string'
  && (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const load = file => readFile(file, 'utf8').then(JSON.parse).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
const save = (file, value) => atomicWrite(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
const folder = root => path.join(root, '.runtime', 'antigravity-app', 'creations');
const nativeIndex = (root, id) => path.join(folder(root), '.native', id.toLowerCase() + '.json');
function location(root, input) {
  if (!path.isAbsolute(root ?? '') || !PROJECT.test(input.project ?? '') || !ID.test(input.taskId ?? ''))
    throw failure('invalid_antigravity_create_request');
  return path.join(folder(root), input.project, input.taskId + '.json');
}
const view = (receipt, duplicate = false) => receipt && ({ project: receipt.project, taskId: receipt.taskId,
  conversationId: receipt.conversationId ?? null, agentId: receipt.agentId ?? null, state: receipt.state,
  title: receipt.title ?? null, titleState: receipt.titleState ?? 'not_requested',
  requestedModel: receipt.model, permissionMode: receipt.permissionMode ?? 'native', focusState: receipt.focus?.state ?? 'not_requested',
  code: receipt.code ?? null, duplicate });

const normalizeTitle = title => title.replace(/\s+/gu, ' ').trim();

function titleOption(value) {
  if (value === undefined) return undefined;
  const title = typeof value === 'string' ? normalizeTitle(value) : '';
  if (!title) throw failure('invalid_antigravity_create_request');
  return title;
}

function creationTitle(task, cwd, { title, projectShortName } = {}) {
  const shortName = projectShortName ?? normalizeTitle(path.basename(cwd));
  const taskTitle = normalizeTitle(task.title);
  const fullTitle = title ?? (shortName && !taskTitle.toLowerCase().startsWith(shortName.toLowerCase())
    ? `${shortName} · ${taskTitle}` : taskTitle);
  if (fullTitle.length <= ANTIGRAVITY_APP_TITLE_LIMIT) return fullTitle;
  return fullTitle.slice(0, ANTIGRAVITY_APP_TITLE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

function ready(task, receipt, { checkRevision = false } = {}) {
  if (!(Date.parse(receipt.requestedAt) > automaticDeliveryAfter(Date.now()))) throw failure('antigravity_request_expired');
  if (task.status !== 'pending' || task.attempts >= task.maxAttempts || requiresTaskPreparation(task))
    throw failure('antigravity_task_not_ready');
  if (checkRevision && task.revision !== receipt.expectedRevision) throw failure('antigravity_task_revision_conflict');
  if (task.targetAgentId && task.targetAgentId !== receipt.agentId) throw failure('antigravity_task_reserved');
  if (!task.replyToAgentId || task.replyToAgentId === receipt.agentId) throw failure('antigravity_controller_required');
  if (!samePath(task.workspacePath ?? task.cwd, receipt.cwd)) throw failure('antigravity_workspace_mismatch');
}

export async function getAntigravityAppCreation(root, input) {
  return view(await load(location(root, input)));
}

// Controllers save one request. Only the App-managed service holds the native
// credentials and creates the chat; no new per-chat resident process is needed.
export async function openAntigravityAppTask(root, input, deps = {}) {
  const file = location(root, input);
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
    || (input.permissionMode !== undefined && !['native', 'choose_in_app'].includes(input.permissionMode))
    || typeof input.model !== 'string' || !/^[^\s\x00-\x1f]{1,120}$/.test(input.model))
    throw failure('invalid_antigravity_create_request');
  const options = [input.project, input.taskId, input.expectedRevision, input.model];
  // Keep the default identical to requests already saved by earlier releases.
  if (input.permissionMode === 'choose_in_app') options.push(input.permissionMode);
  const title = titleOption(input.title), projectShortName = titleOption(input.projectShortName);
  if (title) options.push({ title });
  else if (projectShortName) options.push({ projectShortName });
  const fingerprint = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + '.lock');
  try {
    const previous = await load(file);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw failure('antigravity_create_conflict');
      return view(previous, true);
    }
    const task = await getTask(root, input.project, input.taskId);
    const cwd = task.workspacePath ?? task.cwd;
    if (!path.isAbsolute(cwd ?? '')) throw failure('antigravity_workspace_mismatch');
    const receipt = { schemaVersion: 1, project: input.project, taskId: input.taskId, expectedRevision: input.expectedRevision,
      ...(input.permissionMode === 'choose_in_app' ? { permissionMode: input.permissionMode } : {}),
      fingerprint, cwd, model: input.model, title: creationTitle(task, cwd, { title, projectShortName }),
      state: 'queued', requestedAt: now() };
    ready(task, receipt, { checkRevision: true });
    await (deps.installService ?? installAntigravityAppService)(root, deps);
    await save(file, receipt);
    await (deps.launchApp ?? launchAntigravityApp)(deps);
    return view(receipt);
  } finally { await release(); }
}

export async function listPendingAntigravityAppCreations(root) {
  const entries = await readdir(folder(root), { withFileTypes: true }).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const requests = [];
  for (const entry of entries.filter(entry => entry.isDirectory() && PROJECT.test(entry.name))) {
    const names = await readdir(path.join(folder(root), entry.name));
    for (const name of names.filter(name => name.endsWith('.json') && ID.test(name.slice(0, -5)))) {
      const input = { project: entry.name, taskId: name.slice(0, -5) };
      const receipt = await load(location(root, input));
      if (['queued', 'created'].includes(receipt?.state)) requests.push(input);
    }
  }
  return requests;
}

// Re-enter only before an external operation or after its confirmed receipt.
// A creating/sending record without a reply is retained, never repeated blindly.
export async function processAntigravityAppCreation(root, input, deps = {}) {
  const file = location(root, input);
  let release = await acquireDirectoryLock(file + '.lock', { waitMs: 0 });
  try {
    const receipt = await load(file);
    if (!receipt || !['queued', 'created'].includes(receipt.state)) return view(receipt, true);
    const client = deps.client ?? antigravityAppClient(deps.env ?? process.env);
    try {
      const task = await getTask(root, input.project, input.taskId);
      ready(task, receipt, { checkRevision: true });
      if (receipt.state === 'queued') receipt.title ??= creationTitle(task, receipt.cwd);
    } catch (error) {
      receipt.state = 'cancelled'; receipt.code = error.code ?? 'antigravity_task_not_ready';
      await save(file, receipt); return view(receipt);
    }
    if (receipt.state === 'queued') {
      const models = await client.listModels();
      if (!models.some(model => model.id === receipt.model && !model.disabled)) {
        receipt.state = 'failed'; receipt.code = 'antigravity_model_unavailable'; await save(file, receipt); return view(receipt);
      }
      // Install before native creation so its initial configuration includes
      // the Hook; this also works when there are no existing App bindings.
      await installAntigravityAppInboxHooks(root, { project: input.project }, deps);
      receipt.state = 'creating'; await save(file, receipt);
      try {
        const created = await client.createConversation({ cwd: receipt.cwd, model: receipt.model });
        receipt.conversationId = created.id; receipt.agentId = 'agy-app-' + created.id.toLowerCase();
        receipt.state = 'created'; receipt.createdAt = now(); await save(file, receipt);
      } catch {
        receipt.state = 'unconfirmed'; receipt.code = 'antigravity_create_unconfirmed'; await save(file, receipt); return view(receipt);
      }
    }
    try { ready(await getTask(root, input.project, input.taskId), receipt, { checkRevision: true }); }
    catch (error) { receipt.state = 'cancelled'; receipt.code = error.code ?? 'antigravity_task_not_ready'; await save(file, receipt); return view(receipt); }
    // Install only this project's existing Hook before the first native turn.
    // The small lookup avoids scanning old creation receipts for unrelated chats.
    await installAntigravityAppInboxHooks(root, { project: input.project, conversationId: receipt.conversationId }, deps);
    const index = { project: input.project, taskId: input.taskId, conversationId: receipt.conversationId, fingerprint: receipt.fingerprint };
    const indexFile = nativeIndex(root, receipt.conversationId), previousIndex = await load(indexFile);
    if (previousIndex && JSON.stringify(previousIndex) !== JSON.stringify(index)) throw failure('antigravity_create_conflict');
    if (!previousIndex) { await mkdir(path.dirname(indexFile), { recursive: true }); await save(indexFile, index); }
    if (receipt.title && !receipt.titleState) {
      // A lost response may already have applied the title. Preserve the receipt
      // and let the user rename the chat in the App if it still needs a title.
      receipt.titleState = 'unconfirmed'; await save(file, receipt);
      try { await client.renameConversation(receipt.conversationId, receipt.title); receipt.titleState = 'requested'; } catch {}
      await save(file, receipt);
    }
    // Request focus before the Hook can start connecting. A successful RPC
    // confirms only the request, not that the native UI displayed the chat.
    if (!receipt.focus) {
      receipt.focus = { state: 'unconfirmed', requestedAt: now() };
      try { await client.focusConversation(receipt.conversationId); receipt.focus.state = 'requested'; } catch {}
      await save(file, receipt);
    }
    try { ready(await getTask(root, input.project, input.taskId), receipt, { checkRevision: true }); }
    catch (error) { receipt.state = 'cancelled'; receipt.code = error.code ?? 'antigravity_task_not_ready'; await save(file, receipt); return view(receipt); }
    if (receipt.permissionMode === 'choose_in_app') {
      // The operator chooses the native preset while the chat is idle. Its
      // first user message runs the same identity-checked assignment Hook.
      receipt.state = 'awaiting_user_start'; await save(file, receipt); return view(receipt);
    }
    const prompt = 'CLI Link: read the native inbox notice, assigned task and queued instructions before claiming. If no assignment is available, report connection pending.';
    receipt.messageId ??= randomUUID(); receipt.state = 'sending'; await save(file, receipt);
    // The native PreInvocation Hook may finish binding before this RPC returns.
    // Keep the durable send reservation, but do not hold its lock across the RPC.
    await release(); release = null;
    let sent = false;
    try {
      await client.sendInitial(receipt.conversationId, prompt, { model: receipt.model, messageId: receipt.messageId });
      sent = true;
    } catch { /* The saved reservation remains uncertain unless the native Hook confirmed it. */ }
    release = await acquireDirectoryLock(file + '.lock');
    const current = await load(file);
    if (current?.state === 'sending' && current.messageId === receipt.messageId) {
      if (sent) { current.state = 'awaiting_connection'; current.sentAt = now(); }
      else { current.state = 'unconfirmed'; current.code = 'antigravity_delivery_unconfirmed'; }
      await save(file, current);
    }
    return view(current);
  } finally { await release?.(); }
}

// A native command or the exact chat's PreInvocation Hook supplies identity.
// A Sidecar or another chat cannot substitute its own environment.
export async function connectCreatedAntigravityAppTask(root, input, deps = {}) {
  const file = location(root, input), release = await acquireDirectoryLock(file + '.lock', { waitMs: 15000 });
  try {
    const receipt = await load(file), env = deps.env ?? process.env;
    if (!receipt?.conversationId || !['sending', 'awaiting_connection', 'awaiting_user_start', 'unconfirmed', 'connected', 'dispatched'].includes(receipt.state))
      throw failure('antigravity_create_receipt_missing');
    if (!env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_CONVERSATION_ID !== receipt.conversationId)
      throw failure('antigravity_current_conversation_required');
    if (deps.nativeHook && (deps.nativeHook.hookEventName !== 'PreInvocation'
      || deps.nativeHook.conversationId !== receipt.conversationId || deps.creationFingerprint !== receipt.fingerprint))
      throw failure('antigravity_current_conversation_required');
    if (!samePath(deps.cwd ?? process.cwd(), receipt.cwd)) throw failure('antigravity_workspace_mismatch');
    if (receipt.state === 'dispatched') return view(receipt, true);
    let task = await getTask(root, input.project, input.taskId);
    if (receipt.state === 'connected' && task.targetAgentId === receipt.agentId) {
      receipt.state = 'dispatched'; await save(file, receipt); return view(receipt, true);
    }
    ready(task, receipt, { checkRevision: true });
    const connection = { project: input.project, conversationId: receipt.conversationId };
    let binding = await getAntigravityAppConnection(root, connection);
    if (binding && !binding.enabled) throw failure('antigravity_connection_disabled');
    binding ??= await connectAntigravityApp(root, { ...connection, expectedRevision: 0, enabled: true, autoReceive: true, autoWake: true }, deps);
    receipt.state = 'connected'; receipt.connectedAt = now(); await save(file, receipt);
    task = await getTask(root, input.project, input.taskId);
    ready(task, receipt, { checkRevision: true });
    await updateTask(root, { project: input.project, taskId: input.taskId, expectedRevision: task.revision, targetAgentId: receipt.agentId });
    receipt.state = 'dispatched'; await save(file, receipt);
    return view(receipt);
  } finally { await release(); }
}

// This is called by the installed native Hook, never by an MCP model tool.
// Match a product-created receipt before allowing any registration or task write.
export async function connectCreatedAntigravityAppFromHook(root, project, event, deps = {}) {
  const env = deps.env ?? process.env;
  if (!path.isAbsolute(root ?? '') || !PROJECT.test(project ?? '') || event?.hookEventName !== 'PreInvocation'
    || !UUID.test(event?.conversationId ?? '') || event.conversationId !== env.ANTIGRAVITY_CONVERSATION_ID
    || !path.isAbsolute(event.cwd ?? '')) return { state: 'ignored' };
  const index = await load(nativeIndex(root, event.conversationId));
  if (!index || index.project !== project || index.conversationId !== event.conversationId) return { state: 'ignored' };
  const result = await connectCreatedAntigravityAppTask(root, { project, taskId: index.taskId }, {
    ...deps, cwd: event.cwd, nativeHook: event, creationFingerprint: index.fingerprint,
  });
  // The creation receipt remains the audit trail. Later native turns need only
  // the existing binding, not another lock/read of this one-time bootstrap.
  if (result.state === 'dispatched') await unlink(nativeIndex(root, event.conversationId)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return result;
}
