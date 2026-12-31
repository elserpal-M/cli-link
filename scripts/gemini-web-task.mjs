import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createOutboundRedactor } from '../src/outbound-redaction.mjs';

const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const denied = () => reply('Not available. Check the local receipt; do not retry.', true);
const validId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value);
const validAccountState = value => value && Object.keys(value).length === 3
  && value.signedIn === true && value.proActive === true && value.userConfirmed === true;
const digest = data => createHash('sha256').update(data).digest('hex');
const htmlLimit = 96 * 1024;

// nameContains narrows discovery but is not an identity check. A page can
// contain only similar IDs or display names even when the exact agent exists.
export async function findWebAgent(client, project, agentId, { compact = true } = {}) {
  let cursor;
  do {
    const response = await client.callTool({ name: 'cli_link_list_agents', arguments: { project, nameContains: agentId, compact, cursor } });
    const page = response.structuredContent?.result;
    const agents = Array.isArray(page) ? page : page?.agents;
    if (response.isError || !Array.isArray(agents) || !Array.isArray(page) && page.project !== project)
      throw Error('Local CLI Link call not confirmed: list_agents');
    const agent = agents.find(row => row.agentId === agentId);
    if (agent || !page.hasMore) return agent;
    if (!page.nextCursor || page.nextCursor === cursor) throw Error('Incomplete agent page');
    cursor = page.nextCursor;
  } while (cursor);
}

export async function serveWebDraft({ client, project, controllerId, taskId, profileId, brief, directory, ticket,
  endpoint, format = 'javascript', filename: requestedFilename, port = 9494, durationMs = 900000, record = () => {},
  onHttpRequest = () => {}, firstSend = null }) {
  if (![project, controllerId, taskId].every(validId) || !path.isAbsolute(directory)
    || !['javascript', 'html'].includes(format) || profileId !== undefined && !validId(profileId)
    || typeof brief !== 'string' || !brief.trim() || brief.length > 4000 || brief.trim() !== brief
    || !/^[A-Z0-9-]{8,32}$/.test(ticket ?? '') || !/^\/mcp\/[a-f0-9]{48}$/.test(endpoint ?? '')
    || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > 900000) throw Error('Invalid local draft configuration');
  const redactedBrief = createOutboundRedactor().redactRequest({ contents: [{ role: 'user', parts: [{ text: brief }] }] }, 'gemini')
    .request?.contents?.[0]?.parts?.[0]?.text;
  if (typeof redactedBrief !== 'string') throw Error('Credential redaction failed');
  brief = redactedBrief;
  const target = firstSend && { ...firstSend };
  const validTarget = view => Number.isSafeInteger(view?.tabId) && view.tabId >= 0 && validAccountState(view.accountState)
    && validId(view.documentId) && typeof view.extensionId === 'string' && /^[a-p]{32}$/.test(view.extensionId);
  if (firstSend !== null && (format !== 'html' || target?.approved !== true || target.taskId !== taskId
    || !validId(target.profileId) || profileId !== undefined && target.profileId !== profileId
    || (target.bindOnConnect !== true && !validTarget(target))))
    throw Error('Invalid first-send binding');
  const cwd = path.join(await realpath(directory), taskId);
  const html = format === 'html';
  const filename = requestedFilename ?? (html ? 'parrot.html' : 'draft.js.txt');
  if (!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(filename) || !filename.endsWith(html ? '.html' : '.js.txt'))
    throw Error('Invalid draft filename');
  const file = path.join(cwd, filename);
  const requestLimit = html ? 6 * htmlLimit + 4096 : 65536;
  const agentId = 'web-draft-' + taskId;
  const registration = 'Web draft ' + randomUUID();
  const ownsAgent = agent => agent?.agentId === agentId && agent.project === project && agent.revision === 1
    && agent.runtime === 'external' && agent.agentType === 'system' && agent.note === registration;
  const identitiesAvailable = async () => {
    const [existing, controller] = await Promise.all([findWebAgent(client, project, agentId), findWebAgent(client, project, controllerId)]);
    return !existing && controller?.runtime === 'desktop';
  };
  const context = { taskId, agentId };
  const call = async (name, args) => {
    const response = await client.callTool({ name: 'cli_link_' + name, arguments: { project, ...args } });
    if (response.isError || !response.structuredContent) throw Error('Local CLI Link call not confirmed: ' + name);
    return response.structuredContent.result;
  };
  const owned = task => task?.id === taskId && task.project === project && task.targetAgentId === agentId
    && task.replyToAgentId === controllerId && task.kind === 'research' && task.goal === brief && task.cwd === cwd
    && task.maxAttempts === 1 && !task.run && !task.workspacePath && !task.checks.length && !task.instructions.length;
  const initial = task => owned(task) && task.status === 'pending' && task.revision === 1 && task.attempts === 0 && !task.execution;
  const claimed = task => owned(task) && task.status === 'in_progress' && task.revision === 2 && task.attempts === 1
    && task.assignedAgentId === agentId && task.execution?.agentId === agentId && task.execution.attempt === 1
    && task.execution.runtime === 'external' && task.execution.agentType === 'system';
  const read = () => call('get_task', { taskId });
  let deadline = 0, state = 'starting', owner, receipt, running, closing, timer;
  let registrationStarted = false, creationStarted = false, sendConfirmation, confirmSend;
  let saved, reservationId;
  const expired = () => Boolean(closing) || Date.now() >= deadline;
  const transition = (next, detail = {}) => {
    state = next;
    record({ state, ...detail });
  };
  const matchesTarget = view => validTarget(target) && view?.taskId === taskId && view.tabId === target.tabId
    && view.profileId === target.profileId && validAccountState(view.accountState)
    && view.documentId === target.documentId && view.extensionId === target.extensionId
    && view.origin === 'https://gemini.google.com' && view.active === true && view.newConversation === true;
  function bind(view, origin) {
    if (expired() || running || state !== 'ready' || !validTarget(view)
      || view.taskId !== taskId || view.profileId !== target.profileId
      || origin !== 'chrome-extension://' + view.extensionId || view.origin !== 'https://gemini.google.com'
      || view.active !== true || view.newConversation !== true) return false;
    if (target.bindOnConnect !== true) return matchesTarget(view);
    Object.assign(target, { tabId: view.tabId, documentId: view.documentId, extensionId: view.extensionId,
      accountState: view.accountState, bindOnConnect: false });
    record({ state: 'page_bound', profileId: target.profileId });
    return true;
  }
  function reserve(view, response) {
    if (expired() || running || state !== 'ready' || !matchesTarget(view)) return null;
    transition('reserving_send');
    running = reserveOnce(response).catch(() => {
      transition('unconfirmed');
      return null;
    }).finally(() => { running = null; });
    return running;
  }
  async function reserveOnce(response) {
    const [page, available, existing] = await Promise.all([
      call('list_tasks', { taskIds: [taskId], limit: 1 }), identitiesAvailable(),
      lstat(cwd).catch(error => { if (error.code !== 'ENOENT') throw error; return null; })
    ]);
    if (expired() || response?.destroyed || existing || page.project !== project || page.total !== 0 || page.tasks.length
      || !available) {
      transition('send_blocked');
      return null;
    }
    const marker = JSON.stringify({ taskId, profileId: target.profileId, accountState: target.accountState,
      at: new Date().toISOString(), state: 'reserved' });
    await writeFile(cwd + '.first-send.json', marker, { flag: 'wx', mode: 0o600, flush: true });
    if (expired() || response?.destroyed) {
      transition('unconfirmed');
      return null;
    }
    reservationId = randomUUID();
    sendConfirmation = new Promise(resolve => { confirmSend = resolve; });
    transition('send_reserved', { profileId: target.profileId, accountState: target.accountState });
    return { ticket, expiresAt: deadline, reservationId };
  }
  function settle(view) {
    if (expired() || state !== 'send_reserved' || !matchesTarget(view) || view.reservationId !== reservationId
      || !['submitted', 'cancelled', 'unconfirmed'].includes(view.outcome)) return false;
    reservationId = null;
    transition('send_' + view.outcome);
    confirmSend?.(view.outcome === 'submitted');
    confirmSend = null;
    return true;
  }
  async function waitForSubmittedSend() {
    if (state !== 'send_reserved') return state === 'send_submitted';
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !sendConfirmation) return false;
    let timeout;
    const confirmed = await Promise.race([sendConfirmation, new Promise(resolve => {
      timeout = setTimeout(() => resolve(false), remaining);
    })]);
    clearTimeout(timeout);
    return confirmed === true && state === 'send_submitted' && !expired();
  }
  async function assignmentNotices(task) {
    const notices = await call('read_messages', { taskId, toAgentId: agentId,
      afterCreatedAt: new Date(Date.parse(task.createdAt) - 1).toISOString() });
    return notices.filter(row => row.taskId === taskId && row.toAgentId === agentId && row.fromAgentId === 'bridge-coordinator'
      && row.event === 'task_ready' && row.taskStatus === 'pending' && row.taskRevision === 1);
  }
  async function take(origin) {
    if (target && state === 'send_reserved' && !await waitForSubmittedSend()) return denied();
    if (state !== (target ? 'send_submitted' : 'ready')) return denied();
    transition('reserving');
    await mkdir(cwd, { mode: 0o700 });
    const available = await identitiesAvailable();
    if (expired() || !available)
      throw Error('Check adapter and controller identities');
    registrationStarted = true;
    const agent = await call('register_agent', { agentId, agentType: 'system', runtime: 'external', note: registration,
      displayName: 'Gemini Web · ' + (profileId ?? target?.profileId ?? 'draft adapter'), capabilities: ['web-draft'], quality: 'unknown' });
    if (!ownsAgent(agent)) throw Error('Duplicate registration');
    if (expired()) throw Error('Expired before assignment');
    creationStarted = true;
    await call('create_task', { taskId, title: 'Gemini Web · ' + filename, goal: brief, kind: 'research',
      maxAttempts: 1, targetAgentId: agentId, replyToAgentId: controllerId, cwd });
    const task = await read();
    if (!initial(task) || expired()) throw Error('Assignment changed');
    const notices = await assignmentNotices(task);
    if (notices.length !== 1 || expired()) throw Error('Unconfirmed assignment notice');
    const claim = await call('claim_task', { ...context, expectedRevision: task.revision, expectedAgentRevision: agent.revision });
    if (!claimed(claim)) throw Error('Claim changed');
    await call('ack_message', { messageId: notices[0].id, agentId });
    if (!claimed(await read()) || expired()) throw Error('Claim no longer current');
    owner = origin;
    receipt = randomUUID();
    transition('claimed', { attempt: claim.attempts });
    return reply(JSON.stringify({ brief, receipt }));
  }
  async function checkClaim() {
    const task = await read();
    if (!claimed(task) || await realpath(cwd) !== cwd || expired()) throw Error('Draft out of scope');
    return task;
  }
  async function save(origin, input) {
    if (state !== 'claimed' || origin !== owner || input.receipt !== receipt) return denied();
    const source = html ? input.html : input.code;
    const bytes = Buffer.byteLength(source);
    if (!source.trim() || source.includes('\0') || !source.isWellFormed() || bytes > (html ? htmlLimit : 16384)) return denied();
    if (html && (!/^\s*(?:<!doctype\s+html\s*>\s*)?<html[\s>]/i.test(source) || !/<\/html>\s*$/i.test(source))) return denied();
    transition('receiving');
    await checkClaim();
    await writeFile(file, source, { flag: 'wx', mode: 0o600 });
    saved = { bytes, sha256: digest(source) };
    transition('saved', saved);
    if (html) {
      await checkClaim();
      return reply(JSON.stringify({ filename, bytes, next: 'Call cli_link_read_submit once with the same receipt.' }));
    }
    return submit(origin, input);
  }
  async function submit(origin, input) {
    if (state !== 'saved' || origin !== owner || input.receipt !== receipt) return denied();
    const { bytes, sha256 } = saved;
    if (html) {
      await checkClaim();
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || info.size !== bytes || expired()) throw Error('Unexpected local file');
      const data = await readFile(file);
      if (data.length !== bytes || digest(data) !== sha256 || expired()) throw Error('Read-back failed');
      transition('read_back', saved);
    }
    const task = await checkClaim();
    const result = await call('update_task', { ...context, expectedRevision: task.revision, status: 'awaiting_review', sender: 'system',
      summary: 'Gemini Web adapter received one untrusted ' + filename + ' (' + bytes + ' bytes).',
      verification: (html ? 'Disk read-back matched. ' : '') + 'SHA-256 ' + sha256 + '. Not executed, applied or independently verified.',
      nextAction: 'Review the isolated draft locally.' });
    if (!owned(result.task) || result.task.status !== 'awaiting_review' || result.task.assignedAgentId !== agentId
      || result.task.revision !== task.revision + 1 || result.task.attempts !== 1 || !result.task.verification?.includes(sha256)) throw Error('Unconfirmed result');
    transition('awaiting_review', saved);
    if (html) return reply(JSON.stringify({ filename, ...saved, readBack: 'matched', status: 'awaiting_review' }));
    return reply('Draft received for local review. Stop here.');
  }
  function run(operation) {
    if (expired() || running) return denied();
    running = operation().catch(() => {
      transition('unconfirmed');
      return denied();
    }).finally(() => { running = null; });
    return running;
  }
  const expectedPath = Buffer.from(endpoint);
  const reservationPath = target && Buffer.from(endpoint + '/first-send');
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (request, response) => {
    const origin = request.headers.origin || '';
    const url = Buffer.from(request.url || '');
    const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
    response.once('finish', () => onHttpRequest({ method: request.method, status: response.statusCode,
      originKind: extensionOrigin ? 'extension' : origin ? 'other' : 'missing',
      privateNetworkRequest: request.headers['access-control-request-private-network'] === 'true' }));
    const reject = status => { response.writeHead(status); response.end(); };
    const reserving = reservationPath && url.length === reservationPath.length && timingSafeEqual(url, reservationPath);
    if (request.headers.host !== '127.0.0.1:' + server.address()?.port || !extensionOrigin
      || (!reserving && (url.length !== expectedPath.length || !timingSafeEqual(url, expectedPath)))) return reject(403);
    if (target?.extensionId && origin !== 'chrome-extension://' + target.extensionId) return reject(403);
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Expose-Headers', 'Allow, MCP-Protocol-Version, MCP-Session-Id');
    if (expired()) return reject(410);
    if (request.method === 'OPTIONS') {
      const method = request.headers['access-control-request-method'];
      const headers = String(request.headers['access-control-request-headers'] || '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
      const allowedHeaders = ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id', 'last-event-id'];
      if (!['POST', 'GET', 'DELETE'].includes(method) || headers.some(header => !allowedHeaders.includes(header))) return reject(403);
      response.setHeader('Access-Control-Allow-Methods', 'POST, GET, DELETE, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', allowedHeaders.join(', '));
      response.writeHead(204);
      return response.end();
    }
    if (request.method !== 'POST') { response.setHeader('Allow', 'POST'); return reject(405); }
    const length = Number(request.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0 || length > requestLimit) return reject(413);
    if (reserving) {
      if (length > 1024 || request.headers['content-type'] !== 'application/json') return reject(400);
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        if (response.destroyed) return;
        const view = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = view?.action === 'bind' ? bind(view, origin)
          : view?.outcome !== undefined || view?.reservationId !== undefined ? settle(view) : await reserve(view, response);
        if (response.destroyed) return;
        if (state === 'unconfirmed' || expired()) return reject(503);
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        response.end(JSON.stringify(result));
      } catch {
        reject(400);
      }
      return;
    }
    const mcp = new McpServer({ name: 'cli-link-draft', version: '1.0.0' });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    mcp.registerTool('cli_link_take', { description: 'Take one authorized draft task using its ticket. Never repeat.',
      inputSchema: z.strictObject({ ticket: z.string().max(32) }) }, input => input.ticket === ticket ? run(() => take(origin)) : denied());
    if (html) {
      mcp.registerTool('cli_link_write_html', { description: 'Write ' + filename + ' once. Pass receipt and complete raw HTML (96 KiB max). No path or execution.',
        inputSchema: z.strictObject({ receipt: z.string().uuid(), html: z.string().min(1).max(htmlLimit) }) }, input => run(() => save(origin, input)));
      mcp.registerTool('cli_link_read_submit', { description: 'Read ' + filename + ' from disk, verify bytes, submit once for review and return the digest. No execution.',
        inputSchema: z.strictObject({ receipt: z.string().uuid() }) }, input => run(() => submit(origin, input)));
    } else {
      mcp.registerTool('cli_link_submit', { description: 'Return receipt and one JavaScript source string for review. No execution.',
        inputSchema: z.strictObject({ receipt: z.string().uuid(), code: z.string().min(1).max(16384) }) }, input => run(() => save(origin, input)));
    }
    response.once('close', () => { void mcp.close().catch(() => {}); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) reject(400);
      else response.end();
    }
  });
  async function cancelUnfinished() {
    const page = await call('list_tasks', { taskIds: [taskId], limit: 1 });
    if (page.project !== project || page.total !== 1 || page.tasks[0]?.id !== taskId) return;
    const current = await read();
    if (!initial(current) && !claimed(current)) return;
    const result = await call('update_task', { taskId, expectedRevision: current.revision, status: 'cancelled',
      summary: 'Web draft session closed without a confirmed submission. Do not redispatch.' });
    if (result.task?.status !== 'cancelled' || !owned(result.task)) return;
    const notices = await assignmentNotices(current);
    if (notices.length === 1) await call('ack_message', { messageId: notices[0].id, agentId });
  }
  const stop = () => closing ??= (async () => {
    clearTimeout(timer);
    confirmSend?.(false);
    confirmSend = null;
    const closed = new Promise(resolve => server.close(resolve));
    await running;
    try {
      if (creationStarted && state !== 'awaiting_review') await cancelUnfinished();
    } finally {
      try {
        if (registrationStarted && ownsAgent(await findWebAgent(client, project, agentId, { compact: false })))
          await call('set_agent_status', { agentId, status: 'unavailable' });
      } finally {
        await closed;
        record({ state: 'closed', outcome: state });
      }
    }
  })();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  deadline = Date.now() + durationMs;
  timer = setTimeout(() => stop().catch(() => record({ state: 'inspect_required' })), durationMs);
  transition('ready', { expires: new Date(deadline).toISOString() });
  return { port: server.address().port, stop, ...(target && { reserve, settle }) };
}
