// Stable bootstrap. Keep the versioned host's complete release verification.
import { mkdir, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

async function optionalJson(file) {
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function ready(root, fetchImpl) {
  const config = await optionalJson(path.join(root, "config.json"));
  const instance = await optionalJson(path.join(root, "state/instance.json"));
  if (!config?.installationId || !instance?.instanceId || !Number.isInteger(instance.port)
    || instance.port < 1 || instance.port > 65535) return null;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${instance.port}/api/portable/health`, { signal: AbortSignal.timeout(3000) });
    const health = response.ok ? await response.json() : null;
    return health?.installationId === config.installationId && health.instanceId === instance.instanceId
      && health.releaseId === instance.releaseId ? instance : null;
  } catch { return null; }
}

function runVersioned(directory, root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(directory, "runtime/node.exe"),
      [path.join(directory, "app/scripts/start-portable.mjs"), "--install-root", root, ...args],
      { cwd: root, windowsHide: true, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("versioned_launcher_failed")));
  });
}

function openBrowser(port) {
  // The URL contains only a validated numeric port. Let Windows use the user's
  // registered browser, and keep an explicit URL when that association fails.
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `$ErrorActionPreference='Stop'; Start-Process -FilePath 'http://127.0.0.1:${port}/'`], { windowsHide: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("browser_open_failed")));
  });
}

export async function runBootstrap(root, args = [], deps = {}) {
  const log = deps.log ?? console.log;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const clock = deps.now ?? Date.now;
  const active = await optionalJson(path.join(root, "active.json"));
  if (!/^[a-f0-9]{20}$/.test(active?.releaseId ?? "")) throw new Error("invalid_active_release");
  const directory = path.join(root, "releases", active.releaseId);
  const launch = deps.launch ?? runVersioned;
  if (args.includes("--foreground")) return launch(directory, root, args);
  const locks = deps.locks ?? await import(pathToFileURL(path.join(directory, "app/src/lock.mjs")).href);
  const stopping = args.includes("--stop");
  log(stopping ? "正在停止 CLI Link 面板…" : "正在打开 CLI Link 面板。首次启动需要校验程序，请稍候…");
  const began = clock();
  const timer = setInterval(() => log(`仍在${stopping ? "停止" : "准备"}，已等待 ${Math.round((clock() - began) / 1000)} 秒。请保留此窗口，无需重复点击。`), 5000);
  let release;
  try {
    await mkdir(path.join(root, "state"), { recursive: true });
    // Two double-clicks share one startup. Neither opens a second host nor
    // mistakes the first host's verification phase for a permanent failure.
    release = await locks.acquireDirectoryLock(path.join(root, "state/open.lock"), { waitMs: 90000 });
    let instance = await ready(root, deps.fetchImpl ?? fetch);
    const deadline = clock() + 90000;
    // The stable launcher must still work after rollback to an older lock module.
    const ownerAlive = locks.isRecordedProcessAlive ?? locks.isProcessAlive;
    while (!instance && !stopping) {
      const owner = await optionalJson(path.join(root, "state/host.lock/owner.json"));
      if (!await ownerAlive(owner?.pid, owner?.createdAt)) break;
      if (clock() >= deadline) throw new Error("existing_host_not_ready");
      await sleep(500);
      instance = await ready(root, deps.fetchImpl ?? fetch);
    }
    // Configuration overrides still go through the versioned launcher's normal
    // validation. Only an ordinary Open can reuse a confirmed healthy instance.
    const ordinaryOpen = args.every(arg => ["--app", "--no-open", "--strict-port"].includes(arg));
    if (!instance || !ordinaryOpen) {
      // Older releases need not understand --app for a plain open. Forward
      // shortcut creation and configuration arguments intact for validation.
      const hostArgs = ordinaryOpen ? args.filter(arg => arg !== "--app") : args;
      await launch(directory, root, hostArgs.includes("--no-open") ? hostArgs : [...hostArgs, "--no-open"]);
      if (stopping) { log("CLI Link 面板已停止。"); return null; }
      instance = await ready(root, deps.fetchImpl ?? fetch);
    }
    if (!instance) throw new Error("host_not_ready");
    log(`面板已就绪：http://127.0.0.1:${instance.port}/`);
    if (!args.includes("--no-open")) {
      if (args.includes("--app")) {
        try {
          const browser = pathToFileURL(path.join(directory, "app/src/portable-browser.mjs"));
          const openApp = deps.tryOpenAppWindow ?? (await import(browser.href)).tryOpenAppWindow;
          if (await openApp(instance.port)) return instance;
        } catch { /* A rolled-back release may not provide app windows. */ }
      }
      try { await (deps.openBrowser ?? openBrowser)(instance.port); }
      catch { log(`浏览器未能自动打开。请复制此地址打开面板：http://127.0.0.1:${instance.port}/`); }
    }
    return instance;
  } finally {
    clearInterval(timer);
    await release?.();
  }
}

function waitForEnter() {
  console.log("按 Enter 关闭此窗口。");
  return new Promise(resolve => {
    const done = () => { process.stdin.pause(); resolve(); };
    process.stdin.once("data", done).once("end", done).resume();
  });
}

// Start.cmd pauses after a nonzero exit. A ready panel whose browser did not
// open exits 0, so only an interactive console waits to keep the printed
// address visible; --no-open never opens a browser and redirected input never waits.
export async function runLauncher(root, args = [], deps = {}) {
  const openBrowserImpl = deps.openBrowser ?? openBrowser;
  let browserFailed = false;
  try {
    await runBootstrap(root, args, { ...deps, openBrowser: async port => {
      try { await openBrowserImpl(port); } catch (error) { browserFailed = true; throw error; }
    } });
  } catch {
    (deps.error ?? console.error)(`面板未能就绪。请保留上方提示；诊断记录：${path.join(root, "state/lifecycle.jsonl")}。请勿删除配置或历史。`);
    return 1;
  }
  const interactive = deps.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (browserFailed && interactive) await (deps.waitForEnter ?? waitForEnter)();
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  runLauncher(root, process.argv.slice(2)).then(code => { process.exitCode = code; });
}
