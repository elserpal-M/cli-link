import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";

const EVENTS = new Set(["starting", "ready", "stop_requested", "stopped", "update_handoff", "update_state_write_failed", "start_failed", "startup_timeout", "previous_exit_unobserved", "uncaught_exception", "unhandled_rejection", "process_exit", "app_integration_refresh_failed"]);
const WRITE_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOSPC", "EROFS", "EIO", "ENOENT"]);

// Best-effort diagnostics: fixed event names, identity, exit code and known write codes.
// Never persist errors, request bodies, configuration, or CLI/model output.
export function recordLifecycle(installRoot, event, { instanceId, pid = process.pid, exitCode, writeCode } = {}) {
  if (!EVENTS.has(event)) return;
  try {
    const directory = path.join(installRoot, "state"), file = path.join(directory, "lifecycle.jsonl");
    mkdirSync(directory, { recursive: true });
    try { if (statSync(file).size >= 256 * 1024) renameSync(file, file + ".1"); } catch (error) { if (error.code !== "ENOENT") return; }
    const row = { at: new Date().toISOString(), event, pid: Number.isInteger(pid) && pid > 0 ? pid : process.pid };
    if (/^[a-f0-9-]{36}$/.test(instanceId ?? "")) row.instanceId = instanceId;
    if (Number.isInteger(exitCode)) row.exitCode = exitCode;
    if (event === "update_state_write_failed") row.writeCode = WRITE_CODES.has(writeCode) ? writeCode : "other";
    appendFileSync(file, JSON.stringify(row) + "\n");
  } catch { /* Diagnostics must not take down a healthy panel. */ }
}
