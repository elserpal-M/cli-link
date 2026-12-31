import { groupWorkRecords, orderWorkRecords } from "../web/work-records.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { emptyPanelState, latest, sortEntries } from '../web/panel-order.js';

const recordsSource = (await readFile(new URL('../web/work-records.js', import.meta.url), 'utf8')).replace(/^import .*$/gm, '').replace(/^export /gm, '');
const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const refreshCode = source.slice(source.indexOf('function refresh('), source.indexOf('function setView('));
function fixture() {
  const requests = [], calls = [], details = [];
  const state = { view: 'terminals', client: 'all', data: null, loading: null, detailOpen: false, detail: null };
  const yes = async () => true;
  const context = vm.createContext({ groupWorkRecords, state, AbortController, currentRecordFilter: () => ({ query: '', client: state.client, status: 'all', type: 'all', project: '', archived: false }), recordPageQuery: () => '&recordLimit=50&recordOffset=0', request: (url, options) => {
    const deferred = Promise.withResolvers(); requests.push({ url, ...options, ...deferred }); return deferred.promise;
  }, reconcileDesktopArchiveAttempts: () => {}, renderOverview: () => {}, renderList: () => calls.push('renderList'),
  readTask: (id, project, options) => { const d = Promise.withResolvers(); details.push({ id, project, options, ...d }); return d.promise; },
  itemProject: item => item.project,
  renderUpdated: () => {}, renderDetail: () => {}, finishLaunchScene: () => {}, updateLaunchProgress: () => {}, error: value => calls.push(value), connectionError: 'Unavailable',
  panel: { loaded: true, load: yes }, cliControls: { refresh: yes, repaint: () => {} }, updateControls: { load: yes },
  conversations: { refresh: yes, paint: () => {} }, recoveryGuard: { refresh: yes }, historyShown: false, historyQuery: null });
  vm.runInContext(refreshCode + '\nglobalThis.refresh = refresh;', context);
  const home = () => ({ tasks: [], agents: [], desktopWake: [], packetsIncluded: false, taskTextIncluded: false });
  const full = () => ({ ...home(), recordsIncluded: true, taskTextIncluded: true, tasks: [{ id: 'task' }] });
  return { state, requests, calls, details, refresh: context.refresh, home, full };
}

test('window and recent-task refresh omit historical reports until explicitly requested', async () => {
  const f = fixture();
  const home = f.refresh();
  assert.match(f.requests[0].url, /includePackets=false/);
  assert.match(f.requests[0].url, /includeTaskText=false/);
  f.requests[0].resolve(f.home()); await home;
  assert.equal(f.state.data.packetsIncluded, false);
  f.state.view = 'tasks';
  const records = f.refresh();
  assert.match(f.requests[1].url, /includePackets=false/);
  assert.match(f.requests[1].url, /taskRange=recent/);
  assert.match(f.requests[1].url, /includeTaskText=records/);
  f.requests[1].resolve(f.full()); await records;
  assert.equal(f.state.data.tasks[0].id, 'task');
  f.state.view = 'terminals';
  const again = f.refresh();
  assert.match(f.requests[2].url, /includePackets=false/);
  assert.match(f.requests[2].url, /includeTaskText=false/);
  f.requests[2].resolve(f.home()); await again;
  assert.equal(f.state.data.packets, undefined, 'old reports are not misrepresented as freshly read');
});

test('records supersede a pending home read, share repeated refreshes, and keep their own result', async () => {
  const f = fixture();
  const first = f.refresh();
  f.state.view = 'tasks';
  const second = f.refresh();
  assert.notEqual(second, first);
  assert.equal(f.refresh(), second);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].url, /includePackets=false/);
  assert.match(f.requests[1].url, /includeTaskText=records/);
  f.requests[1].resolve(f.full()); await second;
  f.requests[0].resolve(f.home()); await first;
  assert.equal(f.requests.length, 2);
  assert.equal(f.state.data.tasks[0].id, 'task');
});

test('a detail opened during a pending home read does not request every report', async () => {
  const f = fixture();
  const first = f.refresh();
  f.state.detailOpen = true;
  assert.equal(f.refresh(), first);
  f.requests[0].resolve(f.home()); await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.length, 1, 'the detail has its own exact read, not a global report reload');
  assert.equal(f.state.data.packetsIncluded, false);
});

test('records paint before their process reply and a cancelled or old stream cannot change the visible list', async () => {
  const f = fixture(), home = f.refresh();
  f.requests[0].onSnapshot(f.home());
  f.state.client = 'desktop'; f.state.view = 'tasks';
  const records = f.refresh(), current = f.full();
  f.requests[1].onSnapshot(current);
  assert.equal(f.state.data, current);
  assert.equal(f.state.loading, records);
  f.requests[0].onSnapshot(f.home());
  f.requests[0].resolve(f.home()); await home;
  assert.equal(f.state.data, current);
  const confirmed = { ...current, observedAt: 'confirmed' };
  f.requests[1].resolve(confirmed); await records;
  const next = f.refresh(); f.requests[2].onSnapshot(current);
  assert.equal(f.state.data, confirmed, 'an ordinary refresh retains the confirmed observations');
  f.requests[2].reject(new Error('incomplete observations')); await next;
  assert.equal(f.state.connectionFailed, true); assert.equal(f.state.data, confirmed);
});

test('failed report demand stays unconfirmed, renders feedback and waits for ordinary retry', async () => {
  const f = fixture();
  const first = f.refresh(); f.requests[0].resolve(f.home()); await first;
  f.state.view = 'tasks';
  const failed = f.refresh(); f.requests[1].reject(new Error('synthetic failure')); await failed;
  assert.equal(f.state.connectionFailed, true);
  assert.equal(f.state.data.packetsIncluded, false);
  assert.equal(f.requests.length, 2, 'no immediate retry loop');
  assert.ok(f.calls.includes('Unavailable')); assert.ok(f.calls.includes('renderList'));
  const retry = f.refresh(); f.requests[2].resolve(f.full()); await retry;
  assert.equal(f.state.connectionFailed, false);
  assert.equal(f.state.data.recordsIncluded, true);
});

test('an explicit history read supersedes a pending recent read without losing its response', async () => {
  const f = fixture(); f.state.view = 'tasks';
  const recent = f.refresh(); f.state.workHistory = true;
  const history = f.refresh();
  assert.match(f.requests[1].url, /taskRange=all/);
  assert.equal(f.requests[1].url.includes('includePackets=false'), false);
  const full = { ...f.full(), packetsIncluded: true, packets: [{ id: 'old-report' }] };
  f.requests[1].resolve(full); await history;
  f.requests[0].resolve(f.full()); await recent;
  assert.equal(f.state.data, full);
});

test('a passive detail read preserves newly opened history, removes retired reports and never rescans legacy reports', async () => {
  const f = fixture();
  Object.assign(f.state, { detailOpen: true, detailRequest: 1, detail: { id: 'task', project: 'one', entity: 'task', revision: 1,
    related: { reports: [], historyIncluded: false } } });
  const refreshing = f.refresh();
  assert.equal(f.details[0].options.includeRelatedReports, 'linked');
  f.state.detail.related = { historyIncluded: true, reports: [{ id: 'earlier' }, { id: 'retired' }] };
  f.details[0].resolve({ id: 'task', project: 'one', revision: 2,
    related: { reports: [{ id: 'current' }], historyIncluded: false, retiredReportIds: ['retired'] } });
  f.requests[0].resolve(f.home()); await refreshing;
  assert.equal(f.state.detail.revision, 2);
  assert.deepEqual(Array.from(f.state.detail.related.reports, report => report.id), ['current', 'earlier']);
  assert.equal(f.state.detail.related.historyIncluded, true);
});

test('an earlier-report response cannot roll back a newer task detail', async () => {
  const item = { id: 'task', project: 'one', entity: 'task', revision: 1, related: { members: [], reports: [], historyIncluded: false } };
  const state = { detail: item, detailOpen: true, detailRequest: 1 };
  const children = [], pending = Promise.withResolvers();
  const context = vm.createContext({ groupWorkRecords, state, workGroup: () => null, t: value => value, itemProject: row => row.project,
    detailKey: row => row.id, rowKey: (...values) => values.join(':'),
    disclosure: () => ({ wrapper: {}, body: { append: child => children.push(child) } }),
    element: (_tag, _style, text) => ({ textContent: text, isConnected: true, addEventListener(_event, fn) { this.click = fn; } }),
    readTask: () => pending.promise, renderDetail: () => { throw new Error('stale detail must not render'); } });
  vm.runInContext(source.slice(source.indexOf('function workStageDetails('), source.indexOf('function renderDetail(')), context);
  context.workStageDetails(item); const button = children[0], read = button.click();
  state.detail = { ...item, revision: 2 };
  pending.resolve({ ...item, related: { members: [], reports: [{ id: 'old' }], historyIncluded: true } });
  await read;
  assert.equal(state.detail.revision, 2); assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Unable to load earlier reports. Retry.');
});

test('grouping is reused per snapshot, preserves legacy review and report links, and applies live panel order', () => {
  const tasks = [
    { project: 'one', id: 'a', status: 'completed', reviewTaskId: 'r', lastPacketId: 'shared' },
    { project: 'one', id: 'r', kind: 'review', status: 'pending', parentTaskId: 'b', lastPacketId: 'shared' },
    { project: 'one', id: 'b', lastPacketId: 'shared' },
    { project: 'two', id: 'a', lastPacketId: 'shared' },
    { project: 'one', id: 'orphan', kind: 'review' },
  ];
  const packets = [
    { project: 'one', id: 'for-review', taskId: 'r' }, { project: 'one', id: 'shared', taskId: 'a' },
    { project: 'two', id: 'shared', taskId: 'a' }, { project: 'two', id: 'loose' },
  ];
  let groupReads = 0;
  const state = { data: { get tasks() { groupReads++; return tasks; }, packets } };
  const panel = { state: emptyPanelState() };
  const context = vm.createContext({ groupWorkRecords, orderWorkRecords, state, panel, latest, sortEntries, waiting: ['pending'], displayStatus: item => item.status });
  vm.runInContext('globalThis.groupWorkRecords = (() => {\n' + recordsSource + '\nreturn groupWorkRecords; })();', context);
  vm.runInContext(source.slice(source.indexOf('const rowKey ='), source.indexOf('function includesSelection(')), context);
  const groups = context.rows();
  const group = key => groups.find(item => item.key === key);
  assert.deepEqual(Array.from(group('task:one:a').members, row => row.id), ['a', 'r'], 'the first existing parent still wins a historical conflict');
  assert.equal(group('task:one:a').workStatus, 'awaiting_review');
  assert.deepEqual(Array.from(group('task:one:a').reports, row => row.id), ['for-review', 'shared']);
  assert.deepEqual(Array.from(group('task:one:b').reports, row => row.id), ['shared']);
  assert.deepEqual(Array.from(group('task:two:a').reports, row => row.project), ['two']);
  assert.ok(group('task:one:orphan')); assert.ok(group('packet:two:loose'));
  panel.state.work.sortMode = 'manual'; panel.state.work.order = ['task:two:a'];
  assert.equal(context.rows()[0].key, 'task:two:a');
  assert.equal(groupReads, 1);
  state.data = { tasks: [], packets: [] };
  assert.equal(context.rows().length, 0);
});

test('one thousand tasks group reviews by the first matching parent in the same project', () => {
  const all = Array.from({ length: 250 }, (_, index) => {
    const project = index % 2 ? 'one' : 'two';
    const shared = String(Math.floor(index / 2));
    const direct = { project, id: 'direct-' + shared };
    const reverse = { project, id: 'reverse-' + shared, reviewTaskId: 'review-' + shared };
    const review = { project, id: 'review-' + shared, kind: 'review', parentTaskId: direct.id };
    const orphan = { project, id: 'orphan-' + shared, kind: 'review', parentTaskId: 'missing' };
    return index % 2 ? [direct, reverse, review, orphan] : [reverse, direct, review, orphan];
  });
  const tasks = all.flat();
  let previousChecks = 0;
  const oldLinks = tasks.filter(task => task.kind === 'review').flatMap(review => {
    const parent = tasks.find(task => {
      previousChecks++;
      return task.kind !== 'review' && task.project === review.project &&
        (task.id === review.parentTaskId || task.reviewTaskId === review.id);
    });
    return parent ? [`${review.project}:${review.id}:${parent.id}`] : [];
  });
  const state = { data: { tasks } };
  const context = vm.createContext({ groupWorkRecords, state, displayStatus: task => task.status, waiting: [] });
  vm.runInContext('globalThis.groupWorkRecords = (() => {\n' + recordsSource + '\nreturn groupWorkRecords; })();', context);
  vm.runInContext(source.slice(source.indexOf('const rowKey ='), source.indexOf('function includesSelection(')), context);
  vm.runInContext(`
    globalThis.searchChecks = 0;
    const find = Array.prototype.find;
    Array.prototype.find = function(predicate) {
      return find.call(this, (...args) => {
        searchChecks++;
        return predicate(...args);
      });
    };
  `, context);
  const groups = context.groupWork(state.data);
  const links = Array.from(groups, group => Array.from(group.members.slice(1), review =>
    `${review.project}:${review.id}:${group.id}`)).flat();
  assert.deepEqual(links, oldLinks);
  assert.equal(groups.length, 750);
  assert.equal(previousChecks, 374750);
  assert.equal(context.searchChecks, 0, 'grouping no longer scans parent candidates per review');
});
