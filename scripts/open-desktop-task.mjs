#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDesktopTask, connectCreatedDesktopTask } from '../src/desktop-create.mjs';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--connect' && args.length === 4) {
      console.log(JSON.stringify(await connectCreatedDesktopTask(args[1], { project: args[2], taskId: args[3] })));
    } else if (args.length === 2 && args[0] !== '--connect') {
      console.log(JSON.stringify(await openDesktopTask(args[0], JSON.parse(await readFile(args[1], 'utf8')))));
    } else throw new Error('Usage: node open-desktop-task.mjs <CLI Link root> <input.json>');
  } catch (error) {
    console.error(/^(?:desktop_|invalid_desktop_)/.test(error.code ?? '') ? error.code : 'desktop_create_failed');
    process.exitCode = 1;
  }
}
