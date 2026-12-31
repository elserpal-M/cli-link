import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf('function taskProcessEvents('), source.indexOf('function taskProcessTimeline('))
  + '\nthis.events = taskProcessEvents;', context);
const events = item => Array.from(context.events(item), event => ({ ...event }));
const at = minute => `2026-12-04T09:${String(minute).padStart(2, '0')}:00.000Z`;
const task = { entity: 'task', project: 'sample', id: 'a', createdAt: at(0), status: 'completed', updatedAt: at(59) };

test('one task shows recorded events across attempts in chronological order without using updatedAt as completion', () => {
  const first = { attempt: 1, startedAt: at(5), agentId: 'author' };
  const second = { attempt: 2, startedAt: at(30), agentId: 'author' };
  const item = { ...task, resultHistory: [{ attempt: 1, createdAt: at(20), summary: 'Needs revision', execution: first, superseded: true }],
    execution: second, checkpoint: { at: at(40), execution: second, summary: 'Revision in progress' },
    lastPacketId: 'final', related: { reports: [{ id: 'final', taskId: 'a', createdAt: at(50), summary: 'Revised result' }] } };
  const original = structuredClone(item);
  assert.deepEqual(events(item).map(event => [event.kind, event.at]), [
    ['created', at(0)], ['start', at(5)], ['result', at(20)], ['start', at(30)], ['checkpoint', at(40)], ['result', at(50)],
  ]);
  assert.deepEqual(item, original);
});

test('result and report references to the same delivery produce one event and retain verification', () => {
  const output = events({ ...task, resultHistory: [{ packetId: 'same', createdAt: at(10), verification: 'Original evidence', status: 'awaiting_review' }],
    lastPacketId: 'same', related: { reports: [{ id: 'same', taskId: 'a', createdAt: at(11) }] } });
  assert.equal(output.filter(event => event.kind === 'result').length, 1);
  assert.equal(output[1].value.verification, 'Original evidence');
  assert.equal(output[1].at, at(10));
});

test('review tasks and other windows in related data cannot become this task timeline', () => {
  for (const report of [
    { id: 'last', taskId: 'review-b', project: 'sample', createdAt: at(40) },
    { id: 'last', taskId: 'a', project: 'other', createdAt: at(40) },
  ]) {
    assert.deepEqual(events({ ...task, lastPacketId: 'last', related: {
      members: [{ id: 'review-b', createdAt: at(30) }], reports: [report],
    } }).map(event => event.kind), ['created']);
  }
});

test('unknown result dates remain accessible but do not gain invented chronology', () => {
  const output = events({ ...task, createdAt: null, execution: { startedAt: 'invalid' },
    checkpoint: { summary: 'No saved time' }, resultHistory: [
      { createdAt: null, summary: 'Undated evidence', verification: 'Keep me' },
      { createdAt: at(10), summary: 'Dated result' },
    ] });
  assert.equal(output.length, 2);
  assert.equal(output[0].at, at(10));
  assert.equal(output[1].at, null);
  assert.equal(output[1].value.verification, 'Keep me');
});

test('legacy review results preserve their decision and are not duplicated beside resultHistory', () => {
  const review = { ...task, kind: 'review', reviewAttempts: [{ createdAt: at(20), decision: 'changes_requested', summary: 'Revise' }] };
  assert.equal(events(review)[1].value.reviewDecision, 'changes_requested');
  assert.equal(events({ ...review, resultHistory: [{ createdAt: at(30), summary: 'Latest' }] }).length, 2);
});

test('multiple snapshots of one execution produce one start even with partial older identity', () => {
  const output = events({ ...task, execution: { startedAt: at(5), attempt: 1, agentId: 'author' },
    checkpoint: { at: at(10), execution: { startedAt: at(5) } },
    resultHistory: [{ createdAt: at(20), execution: { startedAt: at(5), attempt: 1 } }],
  });
  assert.equal(output.filter(event => event.kind === 'start').length, 1);
});

test('settled or blocked status alone never invents a completed or failure event', () => {
  for (const status of ['completed', 'blocked', 'in_progress', 'cancelled'])
    assert.deepEqual(events({ ...task, status }).map(event => [event.kind, event.at]), [['created', at(0)]]);
  assert.deepEqual(events({ ...task, entity: 'packet' }), []);
});
