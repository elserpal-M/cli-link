#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openAntigravityAppTask, connectCreatedAntigravityAppTask, getAntigravityAppCreation } from '../src/antigravity-app-create.mjs';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const usage = 'Usage: open-antigravity-app-task.mjs [--choose-permissions] [--title <title>] <CLI Link root> <input.json> | --status <root> <project> <task> | --connect <root> <project> <task>';
    if (args.length === 1 && args[0] === '--help') {
      console.log(usage);
    } else if (['--connect', '--status'].includes(args[0]) && args.length === 4) {
      const action = args[0] === '--connect' ? connectCreatedAntigravityAppTask : getAntigravityAppCreation;
      console.log(JSON.stringify(await action(args[1], { project: args[2], taskId: args[3] })));
    } else {
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
        'choose-permissions': { type: 'boolean' }, title: { type: 'string' },
      } });
      if (positionals.length !== 2) throw new Error(usage);
      const [root, requestFile] = positionals;
      const input = JSON.parse(await readFile(requestFile, 'utf8'));
      console.log(JSON.stringify(await openAntigravityAppTask(root, { ...input,
        ...(values['choose-permissions'] ? { permissionMode: 'choose_in_app' } : {}),
        ...(values.title !== undefined ? { title: values.title } : {}),
      })));
    }
  } catch (error) {
    const publicCode = { EACCES: 'antigravity_connection_permission_required', EPERM: 'antigravity_connection_permission_required',
      LOCK_BUSY: 'antigravity_connection_busy', ENOENT: 'antigravity_create_path_missing' }[error.code];
    console.error(publicCode ?? (/^(?:antigravity_|invalid_antigravity_)/.test(error.code ?? '') ? error.code : 'antigravity_create_failed'));
    process.exitCode = 1;
  }
}
