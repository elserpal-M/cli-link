import { randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { currentHookBudget } from "./hook-budget.mjs";

// The shared file writer must not load workflows, channels or native clients.
export async function atomicWrite(filePath, content, { mode, signal } = {}) {
  const hook = currentHookBudget(), started = performance.now();
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    const options = { encoding: "utf8", flag: "wx", ...(mode === undefined ? {} : { mode }), ...(signal ? { signal } : {}) };
    try { await writeFile(temporaryPath, content, options); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(temporaryPath, content, options);
    }
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        await rename(temporaryPath, filePath);
        break;
      } catch (error) {
        if (process.platform !== "win32" || error.code !== "EPERM" || attempt === 10) throw error;
        const delay = Math.min(20 * 2 ** attempt, 160);
        if (hook && delay > Math.min(hook.remaining(), 200 - (performance.now() - started))) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}
