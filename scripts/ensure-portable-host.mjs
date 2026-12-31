// Standalone companion for the portable launcher, outside the release it guards.
import { access, readFile, readdir, writeFile, rename, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

async function optionalJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function alive(pid, recordedAt) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  // On this Windows host signal 0 has reported exited PIDs as present before.
  // Ask the process provider; a failed observation must never mean "safe to start".
  if (process.platform === 'win32') {
    const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; $p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if (!$p) { 'absent' } else { $p.CreationDate.ToUniversalTime().ToString('o') }`],
    { windowsHide: true, timeout: 5000, maxBuffer: 4096 });
    if (stdout.trim() === 'absent') return false;
    const born = Date.parse(stdout.trim());
    if (!Number.isFinite(born)) throw new Error('process_observation_failed');
    // Match processStartedAfter in CLI Link. A later process can reuse a PID
    // after a reboot. Without a valid record time, keep the live PID protected.
    const recorded = Date.parse(recordedAt);
    return !Number.isFinite(recorded) || born <= recorded + 2000;
  }
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

async function enabledRecovery(installRoot, config) {
  const directory = path.resolve(installRoot, config.dataRoot, '.runtime/desktop-wake');
  const projects = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []; throw error;
  });
  for (const project of projects.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))) {
    const folder = path.join(directory, project.name);
    for (const name of (await readdir(folder)).filter(name => name.endsWith('.json'))) {
      if ((await optionalJson(path.join(folder, name)))?.recovery?.enabled === true) return true;
    }
  }
  return false;
}

async function installerOwnsRestart(installRoot) {
  try { await access(path.join(installRoot, 'state/update.lock')); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function ensurePortableHost(installRoot, { isAlive = alive, fetchImpl = fetch, launch } = {}) {
  // Offline installers own update.lock without creating online update.json.
  // Leave their stop/switch/rollback interval alone, including lock creation.
  if (await installerOwnsRestart(installRoot)) return { state: 'updating', starts: 0 };
  const config = await optionalJson(path.join(installRoot, 'config.json'));
  const file = path.join(installRoot, 'state/instance.json');
  const instance = await optionalJson(file);
  // The authenticated Stop removes instance.json before the host exits.
  // Never turn a deliberate Stop, or a never-started installation, into a Start.
  if (!instance) return { state: 'stopped', starts: 0 };
  if (!config?.installationId || typeof config.dataRoot !== 'string' ||
    instance.installationId !== config.installationId || !instance.instanceId ||
    !Number.isInteger(instance.port) || instance.port < 1 || instance.port > 65535 ||
    !Number.isInteger(instance.pid) || instance.pid < 1) throw new Error('invalid_state');
  let health;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${instance.port}/api/portable/health`, { signal: AbortSignal.timeout(2000) });
    health = response.ok ? await response.json() : null;
  } catch { /* A missing host is expected after an unexpected exit. */ }
  if (health?.installationId === config.installationId && health.instanceId === instance.instanceId &&
    health.releaseId === instance.releaseId) return { state: 'healthy', starts: 0, instanceId: instance.instanceId };
  const owner = await optionalJson(path.join(installRoot, 'state/host.lock/owner.json'));
  if (await isAlive(instance.pid, instance.startedAt) || await isAlive(owner?.pid, owner?.createdAt))
    return { state: 'process_present', starts: 0 };
  const updateFile = path.join(installRoot, 'state/update.json');
  const update = await optionalJson(updateFile);
  if (['downloading', 'validating', 'restarting'].includes(update?.phase)) {
    // The updater records its last activity in the file mtime (portable-update.mjs).
    const recordedAt = (await stat(updateFile)).mtime.toISOString();
    if (await isAlive(update.ownerPid, recordedAt)) return { state: 'updating', starts: 0 };
    const latest = await optionalJson(updateFile);
    if (latest?.id !== update.id || latest?.ownerPid !== update.ownerPid || latest?.phase !== update.phase)
      return { state: 'updating', starts: 0 };
  }
  if (!await enabledRecovery(installRoot, config)) return { state: 'recovery_disabled', starts: 0 };
  const current = await optionalJson(file);
  if (current?.instanceId !== instance.instanceId || current.pid !== instance.pid || current.port !== instance.port)
    return { state: 'instance_changed', starts: 0 };
  // Reuse package verification, open.lock, host.lock and health identity checks.
  const start = launch ?? (await import(pathToFileURL(path.join(installRoot, 'launcher.mjs')))).runBootstrap;
  if (await installerOwnsRestart(installRoot)) return { state: 'updating', starts: 0 };
  // A previous Open may have chosen an alternate. Recover that address without changing config.json.
  const started = await start(installRoot, ['--no-open', '--strict-port', '--port', String(instance.port)]);
  return { state: 'restarted', starts: 1, previousInstanceId: instance.instanceId, instanceId: started.instanceId };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [option, value, ...rest] = process.argv.slice(2);
  if (option !== '--install-root' || !value || rest.length) throw new Error('invalid_arguments');
  const installRoot = path.resolve(value);
  let result;
  try { result = await ensurePortableHost(installRoot); }
  catch { result = { state: 'check_failed', starts: null }; process.exitCode = 1; }
  const receipt = { checkedAt: new Date().toISOString(), ...result };
  const file = path.join(installRoot, 'state/recovery-host-guard.json'), temporary = file + `.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(receipt) + '\n');
  await rename(temporary, file);
  console.log(JSON.stringify(receipt));
}
