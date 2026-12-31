#!/usr/bin/env node
import { runOwnedTerminal } from "../src/terminals.mjs";

const names = { "--root": "root", "--project": "project", "--terminal-id": "terminalId", "--run-id": "runId" };
const input = {};
try {
  for (let index = 2; index < process.argv.length; index++) {
    const name = names[process.argv[index]];
    const value = process.argv[++index];
    if (!name || !value || value.startsWith("--") || input[name]) throw new Error("Invalid terminal runner arguments.");
    input[name] = value;
  }
  if (Object.keys(input).length !== 4) throw new Error("Missing terminal runner arguments.");
  await runOwnedTerminal(input.root, { project: input.project, terminalId: input.terminalId, runId: input.runId });
  // The CLI exit is recorded in Bridge. Let the terminal host close this finished tab normally.
  process.exitCode = 0;
} catch (error) {
  console.error(`CLI Link terminal stopped (${error.code ?? "invalid_arguments"}). Return to the CLI Link panel to inspect this window's status.`);
  process.exitCode = 1;
}
