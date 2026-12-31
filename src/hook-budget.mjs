import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortSignal } from "node:stream";

const scope = new AsyncLocalStorage();
const remainingSinceLaunch = ms => Math.max(0, Math.floor(ms - performance.now()));

export const currentHookBudget = () => scope.getStore();

export function requireHookTime() {
  if (currentHookBudget()?.remaining() === 0)
    throw Object.assign(new Error("Foreground hook budget expired"), { code: "HOOK_BUDGET_EXPIRED" });
}

// performance.now() includes Node startup. The native shell and final cleanup
// have their own headroom outside this deadline.
export function runHookWithBudget(ms, operation) {
  const remaining = () => remainingSinceLaunch(ms);
  return scope.run({ remaining, signal: AbortSignal.timeout(remaining()) }, () => {
    requireHookTime();
    return operation();
  });
}

export async function readHookEvent({ ms = 1400, limit = 32 * 1024 * 1024 } = {}) {
  const signal = AbortSignal.timeout(remainingSinceLaunch(ms));
  const input = addAbortSignal(signal, process.stdin);
  input.setEncoding("utf8");
  const parts = [];
  let bytes = 0;
  for await (const part of input) {
    bytes += Buffer.byteLength(part);
    if (bytes > limit) throw new Error("Hook input exceeds its limit");
    parts.push(part);
  }
  return JSON.parse(parts.join(""));
}
