import './support/test-temp.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDashboard } from '../src/dashboard.mjs';
import { createGeminiLink } from '../src/gemini-link.mjs';
import { registerGeminiLink } from '../scripts/gemini-web-extension/link.mjs';
import { isGemini } from '../scripts/gemini-web-connection.mjs';
import { registerAgent, getTask, listAgents, createTask, claimTask, addTaskInstruction, updateTask, sendMessage, readMessages, withProjectLock } from '../src/workflow.mjs';

const project = 'sample', extension = 'a'.repeat(32);
const token = '8'.repeat(64), instance = '9'.repeat(64);
const challenge = createHash('sha256').update(token).digest('hex');
const origin = 'chrome-extension://' + extension;
async function fixture(t, readOnly = false, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'gemini-link-'));
  const server = createDashboard({ root, project, readOnly, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const { controlToken } = await (await fetch(url + '/api/session')).json();
  const approve = (overrides = {}, key = controlToken) => fetch(url + '/api/gemini/approve', {
    method: 'POST', headers: { origin: url, 'content-type': 'application/json', 'x-bridge-token': key },
    body: JSON.stringify({ project, extension, challenge, ...overrides }),
  });
  const post = (action, args, from = origin, secret = token) => fetch(url + '/api/gemini/link', {
    method: 'POST', headers: { origin: from }, body: JSON.stringify({ action, args, token: secret, instance }),
  });
  const call = async (action, args) => {
    const response = await post(action, args);
    assert.equal(response.status, 200, action);
    return response.json();
  };
  return { root, url, approve, post, call };
}

test('continuous pickup keeps tasks arriving while busy and advances only on a confirmed report', async t => {
  const { root, approve, call, post } = await fixture(t);
  const peer = 'issuer';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const create = targetAgentId => createTask(root, { project, targetAgentId, replyToAgentId: peer,
    title: 'New research', goal: 'Check one example', kind: 'research' });
  const old = await create(agentId);
  const wait = await call('watch', { continuous: true });
  assert.equal(wait.continuous, true);
  assert.equal((await post('watch', { since: wait.since })).status, 409);
  await sendMessage(root, { project, fromAgentId: peer, toAgentId: agentId, body: 'ordinary message' });
  await create(peer);
  assert.deepEqual(await call('watch', wait), { waiting: true });
  const first = await create(agentId);
  const pair = await Promise.all([call('watch', wait), call('watch', wait)]);
  assert.equal(pair.filter(r => r.taskId === first.id).length, 1);
  assert.equal(pair.filter(r => r.waiting).length, 1);
  const next = await create(agentId);
  assert.deepEqual(await call('watch', wait), { waiting: true });
  const claim = await call('claim', { taskId: first.id, revision: first.revision });
  const report = { taskId: first.id, revision: claim.revision, summary: 'done', verification: 'checked' };
  assert.equal((await post('report', { ...report, revision: first.revision })).status, 409);
  assert.deepEqual(await call('watch', wait), { waiting: true });
  assert.equal((await call('report', report)).status, 'awaiting_review');
  assert.deepEqual(await call('watch', wait), { taskId: next.id, revision: next.revision, status: 'pending' });
  assert.deepEqual(await call('watch', wait), { waiting: true });
  assert.equal((await getTask(root, project, old.id)).attempts, 0);
  await call('disconnect');
  assert.equal((await post('watch', wait)).status, 403);
});

test('a one-shot wait only signals a fresh research task for this tab and does not claim it', async t => {
  const { root, approve, post, call } = await fixture(t);
  const peer = 'origin';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const create = targetAgentId => createTask(root, { project, targetAgentId, replyToAgentId: peer,
    title: 'Private title', goal: 'Private task body', kind: 'research' });
  await create(agentId);
  const watch = await call('watch');
  assert.equal((await post('watch', { since: '2020-01-01T00:00:00.000Z' })).status, 409);
  await sendMessage(root, { project, fromAgentId: peer, toAgentId: agentId, body: 'ordinary message' });
  await create(peer);
  assert.deepEqual(await call('watch', watch), { waiting: true });
  const first = await create(agentId);
  await create(agentId);
  assert.deepEqual(await call('watch', watch), { taskId: first.id, revision: first.revision, status: 'pending' });
  assert.equal((await post('watch', watch)).status, 409);
  assert.equal((await getTask(root, project, first.id)).attempts, 0);
  await call('claim', { taskId: first.id, revision: first.revision });
  const busy = await call('watch');
  await create(agentId);
  assert.deepEqual(await call('watch', busy), { waiting: true });
  await call('disconnect');
  assert.equal((await post('watch', busy)).status, 403);
});

test('pairing requires the local panel, exact project, extension and unexpired challenge', async t => {
  const f = await fixture(t);
  assert.equal((await f.post('connect')).status, 403);
  assert.equal((await f.approve({}, 'invalid')).status, 403);
  assert.equal((await f.approve({ project: 'other' })).status, 400);
  assert.equal((await f.approve()).status, 200);
  for (const from of ['https://gemini.google.com', 'null', 'chrome-extension://' + 'b'.repeat(32)]) {
    assert.equal((await f.post('connect', {}, from)).status, 403);
  }
  assert.equal((await f.post('connect', {}, origin, instance)).status, 403);
  assert.equal((await fetch(f.url + '/api/session', { headers: { origin } })).status, 403);
  assert.equal((await f.post('connect')).headers.get('access-control-allow-origin'), origin);
  assert.equal((await f.post('connect')).status, 403);
  assert.equal((await f.post('shell')).status, 400);
  let at = 0;
  const link = createGeminiLink(f.root, () => at);
  link.approve({ extension, challenge, project });
  const connect = () => link.call(extension, { action: 'connect', instance, token });
  at = 120000;
  await assert.rejects(connect, { status: 403 });
  link.approve({ extension, challenge, project });
  await connect();
  at += 300000;
  await assert.rejects(() => link.call(extension, { action: 'status', token }), { status: 403 });
});

test('read-only panel does not authorize or register an agent', async t => {
  const f = await fixture(t, true);
  assert.equal((await f.approve()).status, 403);
  assert.equal((await f.post('probe')).status, 403);
  assert.deepEqual(await listAgents(f.root, project), []);
});

test('a companion panel serves only Gemini and does not start a second monitor', async t => {
  let monitors = 0;
  const service = { monitor: () => { monitors++; } };
  const f = await fixture(t, false, { geminiOnly: true, desktopWakeService: service,
    scheduleService: service, terminalService: service, diagnosticsService: service });
  assert.equal(monitors, 0);
  assert.match(await (await fetch(f.url)).text(), /gemini\.js/);
  assert.equal((await fetch(f.url + '/api/snapshot')).status, 404);
  assert.equal((await fetch(f.url + '/api/tasks', { method: 'POST' })).status, 404);
  assert.equal((await f.approve()).status, 200);
  assert.equal((await f.call('connect')).project, project);
  await f.call('disconnect');
});

test('two-way task, message and review handoff are scoped to the linked agent', async t => {
  const { root, approve, post, call } = await fixture(t);
  const peer = 'local-peer';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const agents = await call('agents');
  assert.equal(agents.agents[0].agentId, peer);
  await call('send', { body: 'check', to: peer, project: 'elsewhere', fromAgentId: peer });
  const messages = await readMessages(root, { project, toAgentId: peer });
  assert.equal(messages[0].fromAgentId, agentId);
  await sendMessage(root, { project, fromAgentId: peer, toAgentId: agentId, body: 'response' });
  const outgoing = await call('assign', { to: peer, title: 'Review', goal: 'Look at the local sample.' });
  assert.equal((await getTask(root, project, outgoing.taskId)).replyToAgentId, agentId);
  assert.equal((await post('claim', outgoing)).status, 409);
  const create = (targetAgentId, title) => createTask(root, { project, title, goal: 'Test only', kind: 'research',
    targetAgentId, replyToAgentId: peer });
  const other = await create(peer, 'private sample');
  assert.deepEqual((await call('inbox', { taskId: other.id })).tasks, []);
  assert.equal((await call('inbox', { taskId: outgoing.taskId })).tasks[0].instructions, undefined);
  const task = await create(agentId, 'Test');
  const inbox = await call('inbox');
  assert.equal(inbox.messages.some(m => m.body === 'response'), true);
  assert.equal(inbox.messages.some(m => m.body === 'check'), false);
  assert.equal(inbox.tasks.some(row => row.taskId === other.id), false);
  assert.equal(inbox.tasks.some(row => row.taskId === task.id), true);
  const claim = await call('claim', { taskId: task.id, revision: task.revision });
  const report = { ...claim, summary: 'result', verification: 'verified in fixture' };
  assert.equal((await post('report', { ...report, revision: 1 })).status, 409);
  assert.equal((await call('report', report)).status, 'awaiting_review');
  assert.equal((await post('report', report)).status, 409);
  const replies = await readMessages(root, { project, toAgentId: peer, taskId: task.id, includeBroadcast: false });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].taskStatus, 'awaiting_review');
  assert.match(replies[0].body, /verified in fixture/);
  await call('disconnect');
  assert.equal((await post('inbox')).status, 403);
  assert.equal((await listAgents(root, project)).find(a => a.agentId === agentId).status, 'unavailable');
});

test('the reply owner can open the full current report without acknowledging or exposing the executor context', async t => {
  const { root, approve, call } = await fixture(t);
  const peer = 'local-worker';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const sent = await call('assign', { to: peer, title: 'Read sample', goal: 'Check both ends' });
  const taskId = sent.taskId;
  const read = async () => (await call('inbox', { taskId })).tasks[0];
  const run = revision => claimTask(root, { project, taskId, agentId: peer, expectedRevision: revision });
  const note = (revision, requestId) => addTaskInstruction(root, { project, taskId, expectedRevision: revision,
    requestId, body: 'Private worker instruction' });
  const first = await run((await note(sent.revision, 'start')).task.revision);
  const sample = 'sk-' + 'x'.repeat(24);
  const summary = 'detail '.repeat(1050) + 'final summary';
  const verification = 'check '.repeat(1900) + sample + ' last check';
  const { task } = await updateTask(root, { project, taskId, agentId: peer, expectedRevision: first.revision,
    status: 'blocked', needsInput: true, summary, verification, nextAction: 'Ask about ' + sample });
  const mailbox = () => readMessages(root, { project, taskId, toAgentId: agentId });
  const before = await mailbox();
  assert.equal(before.length, 1);
  const page = await call('inbox');
  assert.equal(page.tasks[0].summary.length, 240);
  assert.equal(page.tasks[0].truncated, true);
  assert.equal(page.tasks[0].verification, undefined);
  assert.equal(page.tasks[0].nextAction, undefined);
  const messageId = page.messages[0].id;
  const notification = async () => (await call('inbox', { messageId })).messages[0];
  assert.equal((await notification()).superseded, undefined);
  assert.ok(!(await notification()).body.includes('last check'));
  const detail = await read();
  assert.deepEqual(Object.keys(detail).sort(), ['attempt', 'from', 'goal', 'needsInput', 'nextAction', 'revision',
    'status', 'summary', 'taskId', 'title', 'to', 'verification']);
  assert.equal(detail.summary, summary);
  assert.equal(detail.attempt, 1);
  assert.equal(detail.needsInput, true);
  assert.match(detail.verification, /\[REDACTED.* last check$/);
  assert.match(detail.nextAction, /^Ask about \[REDACTED/);
  assert.ok(!JSON.stringify(detail).includes(sample));
  assert.deepEqual(await getTask(root, project, taskId), task);
  assert.deepEqual(await mailbox(), before);

  const reopened = (await note(task.revision, 'again')).task;
  assert.equal((await notification()).superseded, true);
  assert.equal((await call('inbox')).messages[0].superseded, true);
  assert.equal((await read()).summary, null);
  assert.equal((await read()).verification, undefined);
  const second = await run(reopened.revision);
  assert.equal(second.verification, verification);
  assert.equal((await call('inbox')).tasks[0].summary, null);
  assert.equal((await read()).verification, undefined);
  const reported = await updateTask(root, { project, taskId, agentId: peer, expectedRevision: second.revision,
    status: 'awaiting_review', summary: 'Rechecked', verification: 'New evidence' });
  assert.equal((await call('inbox')).tasks[0].truncated, true);
  assert.equal((await read()).verification, 'New evidence');
  await updateTask(root, { project, taskId, expectedRevision: reported.task.revision, status: 'completed' });
  const final = await read();
  assert.equal(final.status, 'completed');
  assert.equal(final.attempt, 2);
  assert.equal(final.summary, 'Rechecked');
  assert.equal(final.needsInput, false);
  assert.equal(final.nextAction, null);
  assert.equal(final.verification, 'New evidence');
  assert.equal((await notification()).superseded, true);
});

test('legacy reports distinguish repeated fields from new ones without rewriting stored records or ordinary mail', async t => {
  const { root, approve, call } = await fixture(t);
  const peer = 'older-peer';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  for (const status of ['completed', 'awaiting_review']) {
    const sent = await call('assign', { to: peer, title: 'Read result', goal: 'Check the sample' });
    const { taskId } = sent;
    const base = { project, taskId, agentId: peer };
    const run = await claimTask(root, { ...base, expectedRevision: sent.revision });
    const old = { summary: 'Old text', verification: 'Old check' };
    const first = await updateTask(root, { ...base, expectedRevision: run.revision, status: 'blocked', ...old });
    const reopened = await addTaskInstruction(root, { project, taskId, expectedRevision: first.task.revision,
      requestId: 'repeat', body: 'Private worker note' });
    const retry = await claimTask(root, { ...base, expectedRevision: reopened.task.revision });
    const repeated = status === 'completed' ? 'summary' : 'verification';
    const fresh = repeated === 'summary' ? 'verification' : 'summary';
    const result = await updateTask(root, { ...base, expectedRevision: retry.revision, status,
      ...old, [fresh]: 'Latest' });
    // Model both an older claimant and the intermediate version's boolean flag.
    await withProjectLock(root, project, state => {
      const task = state.tasks.find(t => t.id === taskId);
      delete task.resultOrigin;
      if (status === 'awaiting_review') task.resultCarriedOver = true;
    });
    await sendMessage(root, { ...base, fromAgentId: peer, toAgentId: agentId, body: 'Normal message' });
    const read = async () => (await call('inbox', { taskId })).tasks[0];
    const saved = await getTask(root, project, taskId);
    const mail = await readMessages(root, { project, taskId, toAgentId: agentId });
    const inbox = await call('inbox');
    const row = inbox.tasks.find(t => t.taskId === taskId);
    assert.deepEqual(row.unconfirmed, [repeated]);
    assert.equal(row.summary, repeated === 'summary' ? null : 'Latest');
    const latest = inbox.messages.find(m => m.taskId === taskId && m.from === 'bridge-coordinator' && !m.superseded);
    assert.match(latest.body, /任务详情/);
    assert.doesNotMatch(latest.body, /Old|Private/);
    assert.equal((await call('inbox', { messageId: latest.id })).messages[0].body, latest.body);
    assert.ok(inbox.messages.some(m => m.taskId === taskId && m.body === 'Normal message'));
    assert.ok(inbox.messages.some(m => m.taskId === taskId && m.superseded && m.body.includes('Old check')));
    const detail = await read();
    assert.deepEqual(detail.unconfirmed, [repeated]);
    assert.equal(detail[repeated], null);
    assert.equal(detail[fresh], 'Latest');
    assert.doesNotMatch(JSON.stringify(detail), /Private|Old|resultOrigin|resultHistory/);
    assert.deepEqual(await getTask(root, project, taskId), saved);
    assert.deepEqual(await readMessages(root, { project, taskId, toAgentId: agentId }), mail);
    if (status === 'completed') continue;
    const done = await updateTask(root, { project, taskId, expectedRevision: result.task.revision, status: 'completed' });
    assert.equal(done.packet.body, 'Latest');
    assert.equal(done.task.resultHistory[0].verification, 'Old check');
    assert.equal(done.task.resultHistory[1].verification, null);
    assert.deepEqual((await read()).unconfirmed, ['verification']);
  }
});

test('result details follow the reply route and are never added to the executor view', async t => {
  const { root, approve, call } = await fixture(t);
  const peer = 'controller';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const sent = await call('assign', { to: peer, title: 'Original route', goal: 'Check' });
  const { taskId } = sent;
  const claimed = await claimTask(root, { project, agentId: peer, taskId, expectedRevision: sent.revision });
  const { task } = await updateTask(root, { project, taskId, expectedRevision: claimed.revision, status: 'awaiting_review',
    agentId: peer, summary: 'Done', verification: 'Only for the current owner' });
  assert.equal((await call('inbox', { taskId })).tasks[0].verification, task.verification);
  await updateTask(root, { project, taskId, expectedRevision: task.revision, replyToAgentId: null });
  assert.deepEqual((await call('inbox', { taskId })).tasks, []);
  const incoming = await createTask(root, { project, targetAgentId: agentId, replyToAgentId: peer, kind: 'research',
    title: 'Incoming', goal: 'Check' });
  const claim = await call('claim', { taskId: incoming.id, revision: incoming.revision });
  await call('report', { ...claim, summary: 'Sent', verification: 'Evidence' });
  const row = (await call('inbox', { taskId: incoming.id })).tasks[0];
  assert.equal(row.verification, undefined);
  assert.deepEqual(row.instructions, []);
});

test('Gemini reads every instruction and submits once on the original claim, even after a late append', async t => {
  const { root, approve, post, call } = await fixture(t);
  const peer = 'controller';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const created = await createTask(root, { project, targetAgentId: agentId, replyToAgentId: peer,
    kind: 'research', title: 'Brief', goal: 'Read all notes', maxAttempts: 1 });
  const taskId = created.id;
  let revision = created.revision;
  async function append(n) {
    const { task } = await addTaskInstruction(root, { project, taskId, expectedRevision: revision,
      requestId: 'note-' + n, body: 'note ' + n, preserveAttemptBudget: true });
    revision = task.revision;
  }
  for (let i = 1; i <= 6; i++) await append(i);
  const claim = await call('claim', { taskId, revision });
  revision = claim.revision;
  assert.equal(claim.attempt, 1);
  assert.deepEqual(claim.instructions.map(i => i.body), ['note 1', 'note 2', 'note 3', 'note 4', 'note 5', 'note 6']);
  assert.ok(claim.instructions.every(i => i.status === 'received' && i.receivedAttempt === 1));
  const read = async () => (await call('inbox', { taskId })).tasks[0];
  assert.ok(claim.instructionRef);
  assert.equal((await read()).instructionRef, claim.instructionRef);
  const report = { taskId, revision, summary: 'all eight', verification: 'counted' };
  assert.equal((await post('report', report)).status, 409);
  await append(7);
  const preview = (await call('inbox')).tasks[0];
  assert.equal(preview.instructionCount, 7);
  assert.equal(preview.queued, 1);
  assert.equal(preview.instructions, undefined);
  assert.equal(preview.instructionRef, undefined);
  assert.equal((await post('report', { ...report, instructionRef: claim.instructionRef })).status, 409);
  const seventh = await read();
  assert.equal(seventh.instructions[6].status, 'queued');
  await append(8);
  assert.equal(revision, claim.revision);
  assert.equal((await post('report', { ...report, instructionRef: seventh.instructionRef })).status, 409);
  // Simulate an append after the HTTP adapter read the task, before the workflow write.
  const update = { project, taskId, agentId, expectedRevision: revision, status: 'awaiting_review' };
  for (const externalReview of [
    { attempt: 1, instructionIds: ['note-7'] }, { attempt: 1, instructionIds: ['note-7', 'unknown'] },
    { attempt: 2, instructionIds: ['note-7', 'note-8'] },
  ]) await assert.rejects(updateTask(root, update, { externalReview }), /claim or instructions changed/);
  await assert.rejects(updateTask(root, { ...update, agentId: peer }, {
    externalReview: { attempt: 1, instructionIds: ['note-7', 'note-8'] },
  }), /no longer belongs/);
  const latest = await read();
  assert.equal(latest.status, 'in_progress');
  assert.equal(latest.attempt, 1);
  assert.deepEqual(latest.instructions.filter(i => i.status === 'queued').map(i => i.body), ['note 7', 'note 8']);
  const replies = () => readMessages(root, { project, toAgentId: peer, taskId, includeBroadcast: false });
  assert.equal((await replies()).length, 0);
  const finalReport = { ...report, instructionRef: latest.instructionRef };
  const submissions = await Promise.all([post('report', finalReport), post('report', finalReport)]);
  assert.deepEqual(submissions.map(r => r.status).sort(), [200, 409]);
  const task = await getTask(root, project, taskId);
  assert.equal(task.status, 'awaiting_review');
  assert.equal((await replies()).length, 1);
  assert.ok(task.instructions.every(i => i.status === 'received' && i.receivedBy === agentId &&
    i.receivedAttempt === 1 && i.receivedExecutionStartedAt === task.execution.startedAt));
  const done = await updateTask(root, { project, taskId, expectedRevision: task.revision, status: 'completed' });
  assert.equal(done.task.status, 'completed');
  assert.equal(done.task.attempts, 1);
  assert.equal(done.task.maxAttempts, 1);
});

test('a resumed task stays visible among new replies and its detail includes the entire goal', async t => {
  const { root, approve, call } = await fixture(t);
  const peer = 'sample-controller';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const goal = 'read the brief. '.repeat(260) + 'check the last line';
  const task = await createTask(root, { project, title: 'In hand', goal, kind: 'research',
    targetAgentId: agentId, replyToAgentId: peer });
  await call('claim', { taskId: task.id, revision: task.revision });
  for (let n = 0; n < 20; n++)
    await call('assign', { to: peer, title: 'Other ' + n, goal: 'Another task' });
  const summary = (await call('inbox')).tasks;
  assert.equal(summary.length, 20);
  assert.equal(summary[0].taskId, task.id);
  assert.equal(summary[0].goal.length, 240);
  assert.equal(summary[0].truncated, true);
  const detail = await call('inbox', { taskId: task.id });
  assert.equal(detail.tasks.length, 1);
  assert.equal(detail.tasks[0].goal, goal);
  assert.equal(detail.tasks[0].truncated, undefined);
});

test('inbox pages find old pending work and long messages without leaking other recipients or sessions', async t => {
  const { root, approve, post, call } = await fixture(t);
  const peer = 'peer';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  const send = (body, fields) => sendMessage(root, { project, fromAgentId: peer, toAgentId: agentId, body, ...fields });
  const body = 'x'.repeat(239) + '🌙' + 'read on. '.repeat(500) + 'the very end';
  const saved = await send(body);
  const task = await createTask(root, { project, title: 'Old request', goal: 'Please answer', kind: 'research',
    targetAgentId: agentId, replyToAgentId: peer });
  const ids = [task.id];
  for (let i = 0; i < 21; i++)
    ids.push((await call('assign', { to: peer, title: 'Sent ' + i, goal: 'Please read' })).taskId);
  for (let i = 0; i < 39; i++) await send('message ' + i);
  const first = await call('inbox');
  assert.equal(first.tasks[0].taskId, task.id);
  assert.equal(first.tasks.length, 20);
  assert.equal(first.messages.length, 20);
  assert.ok(first.nextCursor);
  const hidden = [
    await send('session only', { targetSessionId: '01234567-89ab-4def-89ab-0123456789ab' }),
    await send('another agent', { toAgentId: peer }),
    await send('broadcast', { toAgentId: null }),
  ];
  for (const item of hidden) {
    const result = await call('inbox', { messageId: item.id });
    assert.deepEqual([result.messages, result.tasks], [[], []]);
  }
  const second = await call('inbox', { cursor: first.nextCursor });
  assert.equal(second.tasks.length, 2);
  assert.deepEqual([...first.tasks, ...second.tasks].map(x => x.taskId).sort(), ids.sort());
  assert.equal(second.messages.length, 20);
  const last = await call('inbox', { cursor: second.nextCursor });
  assert.deepEqual(last.tasks, []);
  assert.equal(last.messages.length, 1);
  assert.equal(last.nextCursor, undefined);
  const all = [...last.messages, ...second.messages, ...first.messages];
  assert.equal(new Set(all.map(m => m.id)).size, 41);
  assert.ok(!all.some(m => hidden.some(h => h.id === m.id)));
  assert.equal(all[0].id, saved.id);
  assert.equal(all[0].body, 'x'.repeat(239));
  assert.equal(all[0].truncated, true);
  const detail = await call('inbox', { messageId: saved.id });
  assert.equal(detail.messages.length, 1);
  assert.equal(detail.messages[0].body, body);
  assert.equal(detail.messages[0].truncated, undefined);
  assert.deepEqual(detail.tasks, []);
  assert.equal(detail.nextCursor, undefined);
  const unread = await readMessages(root, { project, toAgentId: agentId, messageIds: [saved.id] });
  assert.equal(unread[0].status, 'unread');
  for (const args of [{ taskId: task.id, cursor: first.nextCursor }, { messageId: saved.id, taskId: task.id },
    { cursor: first.nextCursor, messageId: saved.id }, { cursor: '' }, { messageId: 7 }])
    assert.equal((await post('inbox', args)).status, 400);
  assert.equal((await post('inbox', { cursor: 'not-a-page' })).status, 409);
  await send('new mail');
  assert.equal((await post('inbox', { cursor: first.nextCursor })).status, 409);
  const refreshed = await call('inbox');
  assert.equal(refreshed.messages.at(-1).body, 'new mail');
  assert.notEqual(refreshed.nextCursor, first.nextCursor);
  assert.equal((await getTask(root, project, task.id)).attempts, 0);
});

test('inbox paging keeps task-only pages and discards cursors after a new approval', async t => {
  const { root, approve, call, post } = await fixture(t);
  const peer = 'reader';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  for (let i = 0; i < 21; i++)
    await call('assign', { to: peer, title: 'Item ' + i, goal: 'Follow-up' });
  const first = await call('inbox');
  const older = await call('inbox', { cursor: first.nextCursor });
  assert.equal(older.tasks.length, 1);
  assert.deepEqual(older.messages, []);
  assert.equal(older.nextCursor, undefined);
  await call('disconnect');
  const fresh = '3'.repeat(64);
  await approve({ challenge: createHash('sha256').update(fresh).digest('hex') });
  assert.equal((await (await post('connect', {}, origin, fresh)).json()).agentId, agentId);
  assert.equal((await post('inbox', { cursor: first.nextCursor }, origin, fresh)).status, 409);
  const page = await (await post('inbox', {}, origin, fresh)).json();
  assert.notEqual(page.nextCursor, first.nextCursor);
  assert.deepEqual(page.tasks, first.tasks);
  assert.equal((await post('inbox', { cursor: page.nextCursor }, origin, fresh)).status, 200);
});

test('a pending task can be claimed from the last page and redaction precedes preview slicing', async t => {
  const { root, approve, call, post } = await fixture(t);
  const peer = 'sender';
  await registerAgent(root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  await approve();
  const { agentId } = await call('connect');
  for (let i = 0; i < 21; i++)
    await createTask(root, { project, title: 'Pending ' + i, goal: 'Check ' + i, kind: 'research',
      targetAgentId: agentId, replyToAgentId: peer, maxAttempts: 1 });
  const sample = 'sk-' + 'x'.repeat(24);
  const body = 'a'.repeat(226) + ' ' + sample + ' ' + 'read on. '.repeat(500) + sample + ' end';
  const saved = await sendMessage(root, { project, fromAgentId: peer, toAgentId: agentId, body });
  const first = await call('inbox');
  const preview = first.messages.find(m => m.id === saved.id);
  assert.match(preview.body, /\[REDACTED/);
  assert.ok(!preview.body.includes('sk-'));
  const full = (await call('inbox', { messageId: saved.id })).messages[0];
  assert.equal(full.body.match(/\[REDACTED/g).length, 2);
  assert.ok(!full.body.includes('sk-'));
  assert.ok(full.body.endsWith(' end'));
  const last = await call('inbox', { cursor: first.nextCursor });
  assert.equal(last.tasks.length, 1);
  const { taskId, revision } = last.tasks[0];
  const claim = await call('claim', { taskId, revision });
  assert.equal(claim.attempt, 1);
  assert.equal((await post('inbox', { cursor: first.nextCursor })).status, 409);
  assert.equal((await call('inbox')).tasks[0].taskId, taskId);
  assert.equal((await call('report', { taskId, revision: claim.revision,
    summary: 'Done', verification: 'Checked' })).status, 'awaiting_review');
  assert.equal((await getTask(root, project, taskId)).attempts, 1);
});

test('extension leaves MCP untouched and binds tools only to the approved document', async t => {
  const f = await fixture(t);
  const nativeFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => nativeFetch(url, options?.body && !options.headers ?
    { ...options, headers: { origin } } : options));
  const event = () => ({ addListener(fn) { this.emit = fn; } });
  const tab = { id: 1, url: 'https://gemini.google.com/app', active: true, windowId: 1 };
  const sender = { tab, id: extension, url: tab.url, frameId: 0, documentId: 'doc' };
  const data = {}, notices = [];
  let next;
  const api = { action: { onClicked: event() }, runtime: { id: extension, onMessage: event() },
    storage: { session: {
      get: async key => structuredClone(key ? { [key]: data[key] } : data),
      set: async values => Object.assign(data, structuredClone(values)), remove: async key => delete data[key],
    } },
    tabs: { onUpdated: event(), onRemoved: event(), get: async id => id === 1 ? tab : next,
      query: async () => [],
      create: async opts => (next = { id: 2, ...opts }),
      remove: async id => { assert.equal(id, 2); },
      sendMessage: async (_id, msg, options) => {
        notices.push(msg);
        return !options?.documentId || options.documentId === sender.documentId;
      } } };
  registerGeminiLink(api, isGemini, Number(new URL(f.url).port));
  const send = (action, extras, who = sender) => new Promise(resolve => {
    const ok = api.runtime.onMessage.emit({ type: 'cli-link:' + action, ...extras }, who, resolve);
    if (!ok) resolve(undefined);
  });
  assert.equal((await send('status')).state, 'off');
  assert.equal(await send('enable', {}, { ...sender, frameId: 1 }), undefined);
  await api.action.onClicked.emit(tab);
  assert.equal(notices[0].type, 'cli-link:panel');
  assert.equal((await send('enable')).state, 'pending');
  await api.tabs.onRemoved.emit(2);
  assert.equal((await send('status')).state, 'off');
  assert.equal((await send('enable')).state, 'pending');
  await f.approve({ challenge: new URL(next.url).hash.split('.')[1] });
  await api.tabs.onUpdated.emit(2, { url: 'http://127.0.0.1:1/gemini#connected' });
  assert.equal((await send('status')).state, 'pending');
  next.url = f.url + '/gemini#connected';
  await api.tabs.onUpdated.emit(2, { url: next.url });
  const linked = await send('status');
  assert.equal(linked.state, 'on');
  assert.equal((await send('status', {}, { ...sender, documentId: 'other' })).state, 'off');
  assert.equal((await send('call', { action: 'agents', agentId: linked.agentId })).result.project, project);
  assert.equal((await send('call', { action: 'disconnect', agentId: linked.agentId })).state, 'denied');
  assert.equal((await send('call', { action: 'watch', agentId: linked.agentId })).state, 'denied');
  assert.equal((await send('watch', { agentId: 'other' })).state, 'denied');
  assert.ok((await send('watch', { agentId: linked.agentId })).result.since);
  assert.equal((await send('watch', { agentId: linked.agentId, continuous: true })).result.continuous, true);
  tab.url += '/conversation';
  await api.tabs.onUpdated.emit(1, { status: 'loading', url: tab.url });
  await api.tabs.onUpdated.emit(1, { status: 'complete' });
  assert.equal((await send('status')).agentId, linked.agentId);
  const previous = { ...sender };
  const peer = 'new-controller';
  await registerAgent(f.root, { project, agentId: peer, agentType: 'codex', runtime: 'desktop' });
  const task = await createTask(f.root, { project, kind: 'research', title: 'Continue', goal: 'Keep the same attempt',
    targetAgentId: linked.agentId, replyToAgentId: peer, maxAttempts: 1 });
  const invoke = (action, args) => send('call', { agentId: linked.agentId, action, args });
  const { result: claim } = await invoke('claim', { taskId: task.id, revision: task.revision });
  const reconnect = async () => {
    assert.equal((await send('enable')).state, 'pending');
    assert.equal((await invoke('inbox')).state, 'pending');
    await f.approve({ challenge: new URL(next.url).hash.split('.')[1] });
    next.url = f.url + '/gemini#connected';
    await api.tabs.onUpdated.emit(2, { url: next.url });
    return send('status');
  };
  sender.documentId = 'after-reload';
  assert.equal((await invoke('inbox')).state, 'off');
  await api.tabs.onUpdated.emit(1, { status: 'complete' });
  assert.deepEqual(Object.keys(data['cli-link:gemini:1']).sort(), ['account', 'instance', 'origin', 'tabId']);
  assert.equal((await listAgents(f.root, project)).find(a => a.agentId === linked.agentId).status, 'unavailable');
  assert.equal((await invoke('inbox')).state, 'off');
  assert.equal((await reconnect()).agentId, linked.agentId);
  assert.equal((await send('enable', {}, previous)).state, 'off');
  assert.equal((await send('disable', {}, previous)).state, 'off');
  assert.equal((await send('call', { action: 'inbox', agentId: linked.agentId }, previous)).state, 'off');
  // Early click before a later reload's completion event.
  sender.documentId = 'early-reconnect';
  assert.equal((await reconnect()).agentId, linked.agentId);
  await api.tabs.onUpdated.emit(1, { status: 'complete' });
  const current = (await invoke('inbox', { taskId: task.id })).result.tasks[0];
  assert.equal(current.status, 'in_progress');
  assert.equal(current.attempt, 1);
  assert.equal(current.revision, claim.revision);
  assert.equal((await invoke('report', { taskId: task.id, revision: claim.revision,
    summary: 'Done', verification: 'After reload' })).result.status, 'awaiting_review');
  assert.equal((await getTask(f.root, project, task.id)).attempts, 1);
  tab.url = 'https://gemini.google.com/u/1/app';
  await api.tabs.onUpdated.emit(1, { url: tab.url });
  assert.equal((await send('status')).state, 'off');
  assert.equal((await send('enable')).state, 'pending');
  await f.approve({ challenge: new URL(next.url).hash.split('.')[1] });
  next.url = f.url + '/gemini#connected';
  await api.tabs.onUpdated.emit(2, { url: next.url });
  const relinked = await send('status');
  assert.equal(relinked.state, 'on');
  assert.notEqual(relinked.agentId, linked.agentId);
  assert.equal((await send('call', { action: 'inbox', agentId: linked.agentId })).state, 'denied');
  assert.equal((await send('disable')).state, 'off');
  assert.equal((await send('call', { action: 'agents', agentId: linked.agentId })).state, 'off');
  tab.url = 'https://gemini.google.com/app';
  await api.tabs.onUpdated.emit(1, { url: tab.url });
  assert.equal(data['cli-link:gemini:1'], undefined);
  const another = await reconnect();
  assert.notEqual(another.agentId, linked.agentId);
  await api.tabs.onRemoved.emit(1);
  assert.equal(data['cli-link:gemini:1'], undefined);
  assert.equal(JSON.stringify(notices).includes('token'), false);
});
