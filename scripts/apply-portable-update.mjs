import { applyPreparedUpdate } from "../src/portable-update.mjs";

const args = process.argv.slice(2), values = {};
for (let i = 0; i < args.length; i += 2) {
  if (!["--install-root", "--operation-id"].includes(args[i]) || !args[i + 1]) throw new Error("Invalid update invocation");
  values[args[i]] = args[i + 1];
}
try { process.exitCode = await applyPreparedUpdate({ installRoot: values["--install-root"], operationId: values["--operation-id"] }) ? 0 : 1; }
catch { process.exitCode = 1; }
finally { if (process.connected) process.disconnect(); }
