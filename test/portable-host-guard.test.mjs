import './support/test-temp.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensurePortableHost } from '../scripts/ensure-portable-host.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-host-guard-'));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith('bridge-host-guard-'));
    await rm(root, { recursive: true, force: true });
  });
  const save = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), JSON.stringify(value)); };
  const instance = { installationId: 'installation', instanceId: 'old', releaseId: 'release', pid: 123, port: 4318 };
  await save('config.json', { installationId: 'installation', dataRoot: 'data' });
  await save('state/instance.json', instance);
  await save('data/.runtime/desktop-wake/project/task.json', { recovery: { enabled: true } });
  const calls = [];
  const deps = { isAlive: () => false, fetchImpl: async () => { throw new Error('offline'); },
    launch: async (installRoot, args) => { calls.push({ installRoot, args }); return { instanceId: 'new' }; } };
  return { root, instance, save, calls, deps, run: () => ensurePortableHost(root, deps) };
}

test('healthy host is reused without starting or changing recovery', async t => {
  const f = await fixture(t);
  f.deps.fetchImpl = async () => ({ ok: true, json: async () => f.instance });
  assert.equal((await f.run()).state, 'healthy'); assert.equal(f.calls.length, 0);
});
test('unexpected dead host with enabled recovery uses the existing silent singleton launcher', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(), { state: 'restarted', starts: 1, previousInstanceId: 'old', instanceId: 'new' });
  assert.deepEqual(f.calls, [{ installRoot: f.root, args: ['--no-open', '--strict-port', '--port', '4318'] }]);
});
test('recovery keeps the last bound port even if the preferred port or hint differs', async t => {
  const f = await fixture(t);
  await f.save('config.json', { installationId: 'installation', dataRoot: 'data', port: 4318 });
  await f.save('state/alternate-port.json', 51002);
  await f.save('state/instance.json', { ...f.instance, port: 51001 });
  assert.equal((await f.run()).state, 'restarted');
  assert.deepEqual(f.calls, [{ installRoot: f.root, args: ['--no-open', '--strict-port', '--port', '51001'] }]);
});
test('a port change during health checks cancels recovery of the stale address', async t => {
  const f = await fixture(t);
  f.deps.fetchImpl = async () => {
    await f.save('state/instance.json', { ...f.instance, port: 51001 });
    return { ok: false };
  };
  assert.deepEqual(await f.run(), { state: 'instance_changed', starts: 0 });
  assert.equal(f.calls.length, 0);
});
test('deliberate Stop or never-started installation stays stopped', async t => {
  const f = await fixture(t); await rm(path.join(f.root, 'state/instance.json'));
  assert.equal((await f.run()).state, 'stopped'); assert.equal(f.calls.length, 0);
});
test('all recovery disabled, including an exhausted quota, never starts the host', async t => {
  const f = await fixture(t);
  await f.save('data/.runtime/desktop-wake/project/task.json', { recovery: { enabled: false, code: 'desktop_quota_exhausted' } });
  assert.equal((await f.run()).state, 'recovery_disabled'); assert.equal(f.calls.length, 0);
});
test('a live host or startup lock owner is left alone even if health fails', async t => {
  const f = await fixture(t); f.deps.isAlive = pid => pid === 123;
  assert.equal((await f.run()).state, 'process_present');
  await f.save('state/host.lock/owner.json', { pid: 456 }); f.deps.isAlive = pid => pid === 456;
  assert.equal((await f.run()).state, 'process_present'); assert.equal(f.calls.length, 0);
});
test('an active updater keeps ownership of restart', async t => {
  const f = await fixture(t); await f.save('state/update.json', { phase: 'restarting', ownerPid: 789 });
  f.deps.isAlive = pid => pid === 789;
  assert.equal((await f.run()).state, 'updating'); assert.equal(f.calls.length, 0);
});
test('a stale updater PID reused after the last update does not hold the host offline', async t => {
  const f = await fixture(t);
  await f.save('state/update.json', { id: 'old', phase: 'restarting', ownerPid: 789 });
  const old = new Date('2020-01-01T00:00:00Z');
  await utimes(path.join(f.root, 'state/update.json'), old, old);
  f.deps.isAlive = (pid, at) => pid === 789 && at !== old.toISOString();
  assert.equal((await f.run()).state, 'restarted');
  assert.equal(f.calls.length, 1);
});
test('a new updater taking over during observation keeps ownership of restart', async t => {
  const f = await fixture(t);
  await f.save('state/update.json', { id: 'old', phase: 'restarting', ownerPid: 789 });
  f.deps.isAlive = async pid => {
    if (pid === 789) await f.save('state/update.json', { id: 'new', phase: 'validating', ownerPid: 790 });
    return false;
  };
  assert.equal((await f.run()).state, 'updating');
  assert.equal(f.calls.length, 0);
});
test('an offline update directory lock blocks launch even before owner metadata is written', async t => {
  const f = await fixture(t), lock = path.join(f.root, 'state/update.lock');
  await mkdir(lock);
  assert.deepEqual(await f.run(), { state: 'updating', starts: 0 });
  assert.equal(f.calls.length, 0);
  await rm(lock, { recursive: true });
  assert.equal((await f.run()).state, 'restarted'); assert.equal(f.calls.length, 1);
});
test('a lock acquired during health checks retains installer ownership of restart', async t => {
  const f = await fixture(t);
  f.deps.fetchImpl = async () => { await mkdir(path.join(f.root, 'state/update.lock')); throw new Error('offline'); };
  assert.deepEqual(await f.run(), { state: 'updating', starts: 0 }); assert.equal(f.calls.length, 0);
});
test('native process observation preserves a live process even when HTTP is unavailable', async t => {
  const f = await fixture(t); await f.save('state/instance.json', { ...f.instance, pid: process.pid });
  delete f.deps.isAlive;
  assert.equal((await f.run()).state, 'process_present'); assert.equal(f.calls.length, 0);
});
test('Windows PID reuse after reboot leaves a newer process alone and restores the old host', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  delete f.deps.isAlive;
  const earlier = new Date(Date.now() - process.uptime() * 1000 - 60000).toISOString();
  await f.save('state/instance.json', { ...f.instance, pid: process.pid, startedAt: earlier });
  await f.save('state/host.lock/owner.json', { pid: process.pid, createdAt: earlier });
  assert.equal((await f.run()).state, 'restarted');
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].args, ['--no-open', '--strict-port', '--port', '4318']);
});
test('a current host lock or an unknown record time still blocks recovery', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  delete f.deps.isAlive;
  await f.save('state/instance.json', { ...f.instance, pid: process.pid, startedAt: '2020-01-01T00:00:00Z' });
  await f.save('state/host.lock/owner.json', { pid: process.pid, createdAt: new Date().toISOString() });
  assert.equal((await f.run()).state, 'process_present');
  await f.save('state/instance.json', { ...f.instance, pid: process.pid, startedAt: 'unknown' });
  await rm(path.join(f.root, 'state/host.lock/owner.json'));
  assert.equal((await f.run()).state, 'process_present');
  assert.equal(f.calls.length, 0);
});
test('an observation error cannot authorize a launch', async t => {
  const f = await fixture(t);
  f.deps.isAlive = () => { throw new Error('process_observation_failed'); };
  await assert.rejects(f.run(), /process_observation_failed/);
  assert.equal(f.calls.length, 0);
});
test('identity mismatch and an intervening Stop are not treated as a healthy instance or a restart request', async t => {
  const f = await fixture(t);
  f.deps.fetchImpl = async () => { await rm(path.join(f.root, 'state/instance.json'));
    return { ok: true, json: async () => ({ ...f.instance, instanceId: 'foreign' }) }; };
  assert.equal((await f.run()).state, 'instance_changed'); assert.equal(f.calls.length, 0);
});
