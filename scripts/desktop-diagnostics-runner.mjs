#!/usr/bin/env node
import { runDesktopDiagnostics } from "../src/desktop-diagnostics.mjs";

try {
  const args = process.argv.slice(2);
  if (args.length !== 4 || args[0] !== "--root" || args[2] !== "--service-id") throw new Error();
  await runDesktopDiagnostics(args[1], args[3]);
} catch {
  // No paths, request data, upstream errors or credentials in helper output.
  process.exitCode = 1;
}
