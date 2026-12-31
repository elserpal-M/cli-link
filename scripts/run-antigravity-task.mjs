import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { openAntigravitySession, runAntigravityTask } from "../src/antigravity-runner.mjs";

// CLI Link's native agy runner. Requests contain IDs/paths, never API keys.
// Permission decisions use this stdio protocol, never simulated terminal input.
const requestPath = process.argv[2];
if (!path.isAbsolute(requestPath ?? "")) throw new Error("Usage: node scripts/run-antigravity-task.mjs <absolute request.json>");
const { root, ...request } = JSON.parse(await readFile(requestPath, "utf8"));
if (!path.isAbsolute(root ?? "")) throw new Error("An absolute CLI Link data root is required.");
const abort = new AbortController();
const pending = new Map(); let nextPermission = 0;
const emit = event => process.stdout.write(JSON.stringify(event) + "\n");
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  let value; try { value = JSON.parse(line); } catch { return; }
  if (value.type === "cancel") { abort.abort(); return; }
  if (value.type === "permission") pending.get(value.requestId)?.(value.optionId);
});
input.on("close", () => { for (const resolve of pending.values()) resolve(null); });
process.once("SIGINT", () => abort.abort());
try {
  if (["models", "login"].includes(request.action)) {
    const connection = await openAntigravitySession(root, { ...request, interactiveLogin: request.action === "login",
      model: undefined, mode: undefined, useChannelModel: false, onEvent: emit });
    try { emit({ type: "session", sessionId: connection.loaded.sessionId, model: connection.loaded.model, models: connection.loaded.models }); }
    finally { await connection.session.close(); }
  } else {
    if (request.action !== undefined && request.action !== "task") throw new Error("Unknown Antigravity session action.");
    const result = await runAntigravityTask(root, { ...request, interactiveLogin: false, signal: abort.signal,
      onText: text => emit({ type: "message", text }), onEvent: event => emit(event),
      onPermission: (params, signal) => new Promise(resolve => {
        const requestId = ++nextPermission;
        const finish = option => { pending.delete(requestId); signal.removeEventListener("abort", cancel); resolve(option); };
        const cancel = () => finish(null);
        pending.set(requestId, finish);
        signal.addEventListener("abort", cancel, { once: true });
        if (signal.aborted || input.closed) { finish(null); return; }
        emit({ type: "permission", requestId, title: params.toolCall?.title, kind: params.toolCall?.kind,
          locations: params.toolCall?.locations, input: params.toolCall?.rawInput, options: params.options });
      }),
    });
    emit({ type: "result", sessionId: result.sessionId, status: result.task.status, revision: result.task.revision,
      attempt: result.task.attempts, packetId: result.packet?.id ?? null, completed: result.completed,
      authMethod: result.loaded.authMethod, channel: result.channel });
  }
} catch (error) {
  emit({ type: "error", code: error.code ?? "agy_run_failed", message: error.message });
  process.exitCode = 1;
} finally { input.close(); }
