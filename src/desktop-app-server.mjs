import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { endMetadataInput } from "./process-runner.mjs";

export async function desktopAppServerAvailable(control) {
  const { executablePath, homeDirectory } = control ?? {};
  return typeof executablePath === "string" && path.isAbsolute(executablePath)
    && typeof homeDirectory === "string" && path.isAbsolute(homeDirectory)
    && (await stat(executablePath).catch(() => null))?.isFile() === true
    && (await stat(homeDirectory).catch(() => null))?.isDirectory() === true;
}

// A bounded, metadata-only connection to the installed Desktop runtime.
export async function openDesktopAppServerMetadata(control, {
  baseEnv, signal, spawnAppServer = spawn, timeoutMs = 10000, clientName, methods, errorCode,
}) {
  const fail = () => Object.assign(new Error(errorCode), { code: errorCode });
  if (!await desktopAppServerAvailable(control) || signal?.aborted) throw fail();
  const { executablePath, homeDirectory } = control;
  const env = { ...(baseEnv ?? process.env), CODEX_HOME: homeDirectory };
  for (const key of Object.keys(env)) if (/^(?:OPENAI_|ANTHROPIC_|CODEX_APP_|CODEX_THREAD_ID$|CODEX_BIN$|CODEX_API_KEY$|CODEX_CLI_CHANNEL_KEY$)/i.test(key)) delete env[key];
  let child;
  try { child = spawnAppServer(executablePath, ["app-server", "--listen", "stdio://", "-c", "features.plugins=false"], {
    cwd: homeDirectory, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
  }); } catch { throw fail(); }
  let sequence = 0, buffer = "", bytes = 0, closed = false, exited = false, stdioClosed = false;
  const pending = new Map();
  const rejectAll = () => { closed = true; for (const p of pending.values()) p.reject(fail()); pending.clear(); };
  // Output can still be buffered when the process exits.
  const exit = new Promise(resolve => child.once("exit", () => { exited = true; resolve(); }));
  const stdioClose = new Promise(resolve => child.once("close", () => { exited = stdioClosed = true; rejectAll(); resolve(); }));
  const abort = () => { rejectAll(); if (!exited) child.kill(); };
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  child.on("error", rejectAll); child.stdin.on("error", rejectAll);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", data => {
    bytes += Buffer.byteLength(data);
    if (bytes > 256 * 1024) { abort(); return; }
    buffer += data;
    let end;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      let value; try { value = JSON.parse(line); } catch { continue; }
      const p = pending.get(value?.id); if (!p) continue; pending.delete(value.id);
      if (value.error || !Object.hasOwn(value, "result")) p.reject(fail()); else p.resolve(value.result);
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    if (closed || signal?.aborted || method !== "initialize" && !methods.includes(method)) { reject(fail()); return; }
    const id = ++sequence; pending.set(id, { resolve, reject });
    try { child.stdin.write(JSON.stringify({ id, method, params }) + "\n"); } catch { rejectAll(); }
  });
  const close = async () => {
    clearTimeout(timer); signal?.removeEventListener("abort", abort); rejectAll();
    if (stdioClosed) return;
    let shutdown;
    const limit = new Promise(resolve => { shutdown = setTimeout(resolve, 2000); });
    try {
      if (!exited && !child.killed) await endMetadataInput(child);
      await Promise.race([exit, stdioClose, limit]);
      if (exited && !stdioClosed) { child.stdout.destroy(); await Promise.race([stdioClose, limit]); }
    } finally { clearTimeout(shutdown); }
    if (!exited) throw fail();
  };
  try {
    await request("initialize", { clientInfo: { name: clientName, version: "0.3.13" }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
  } catch { await close(); throw fail(); }
  return { request, close };
}
