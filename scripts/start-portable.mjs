import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isProcessAlive, isRecordedProcessAlive } from "../src/lock.mjs";
import { fail, inside, readJson, validateRelease } from "../src/portable-package.mjs";
import { delay, healthy, optionalJson } from "../src/portable-state.mjs";
import { startIndependentProcess } from "../src/portable-process.mjs";
import { recordLifecycle } from "../src/portable-lifecycle.mjs";
import { tryOpenAppWindow } from "../src/portable-browser.mjs";
import { createPortableShortcuts } from "../src/portable-shortcuts.mjs";

function options(args) {
  const result = { overrides: {} };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (["--foreground", "--app", "--no-open", "--strict-port", "--stop", "--create-shortcuts"].includes(key)) { result[key] = true; continue; }
    if (!["--install-root", "--port", "--project", "--data-root", "--update-repository", "--instance-id", "--startup-deadline"].includes(key) || args[i + 1] === undefined) throw fail("invalid_launch_options");
    result[key] = args[++i];
  }
  if (!result["--install-root"]) throw fail("invalid_launch_options");
  if (result["--stop"] && result["--foreground"]) throw fail("invalid_launch_options");
  if (result["--create-shortcuts"] && (result["--stop"] || result["--foreground"])) throw fail("invalid_launch_options");
  for (const [argument, name] of [["--project", "project"], ["--data-root", "dataRoot"], ["--update-repository", "updateRepository"]]) if (result[argument] !== undefined) result.overrides[name] = result[argument];
  if (result["--port"] !== undefined) {
    result.port = Number(result["--port"]);
    if (!Number.isInteger(result.port) || result.port < 0 || result.port > 65535) throw fail("invalid_launch_options");
    if (!result["--strict-port"]) result.overrides.port = result.port;
  }
  return result;
}

function openBrowser(port) {
  const child = spawn("explorer.exe", [`http://127.0.0.1:${port}/`], { windowsHide: true, stdio: "ignore" });
  child.on("error", () => {}); child.unref();
}

async function practice(args) {
  if (args.length !== 4 || args[0] !== "--install-root" || !args[1] || !args.slice(2).includes("--foreground")
    || !args.slice(2).includes("--gemini-practice")) throw fail("invalid_launch_options");
  const root = path.resolve(args[1]);
  const release = await validateRelease(root, await readJson(path.join(root, "active.json")));
  if (path.relative(release.directory, fileURLToPath(import.meta.url)) !== path.join("app", "scripts", "start-portable.mjs"))
    throw fail("invalid_active_release");
  const { startGeminiPractice } = await import("../src/gemini-practice.mjs");
  const service = await startGeminiPractice();
  const stop = () => service.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("data", stop);
  console.log("练习目录 " + service.directory);
  console.log("仅粘贴到扩展的 Streamable HTTP 配置。请勿分享地址。");
  console.log(service.uri);
  console.log("按回车结束，30 分钟后自动关闭。练习文件会保留。");
  await new Promise(resolve => service.server.once("close", resolve));
  process.stdin.off("data", stop).pause();
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  console.log("练习服务已关闭。请切回原配置并删除临时配置。");
}

export async function main(args = process.argv.slice(2), dependencies = {}) {
  if (args.includes("--gemini-practice")) return practice(args);
  const input = options(args), installRoot = path.resolve(input["--install-root"]);
  process.env.PATH = path.dirname(process.execPath) + path.delimiter + (process.env.PATH ?? "");
  const app = Boolean(input["--app"]);
  const openPanel = async port => {
    if (input["--no-open"]) return;
    if (app && await (dependencies.tryOpenAppWindow ?? tryOpenAppWindow)(port)) return;
    await (dependencies.openBrowser ?? openBrowser)(port);
  };
  if (input["--create-shortcuts"]) {
    const shortcuts = await (dependencies.createShortcuts ?? createPortableShortcuts)(installRoot, { app });
    console.log(`CLI Link shortcuts: ${shortcuts.created} created, ${shortcuts.updated} updated, ${shortcuts.skipped} kept for another installation.`);
    if (shortcuts.skipped) {
      const name = app ? "CLI Link (App)" : "CLI Link";
      console.log(`Rename the existing ${name} shortcut if you want this installation to use that name, then run --create-shortcuts${app ? " --app" : ""} again.`);
    }
  }
  if (!input["--foreground"]) {
    const config = await optionalJson(path.join(installRoot, "config.json"));
    const existing = await optionalJson(inside(installRoot, "state/instance.json"));
    if (config && await healthy(existing, config.installationId)) {
      if (Object.keys(input.overrides).some((key) => key === "dataRoot"
        ? path.resolve(installRoot, config[key]) !== path.resolve(installRoot, input.overrides[key])
        : config[key] !== input.overrides[key])) throw fail("host_running");
      if (input["--stop"]) {
        const url = `http://127.0.0.1:${existing.port}`;
        const session = await (await fetch(`${url}/api/session`, { signal: AbortSignal.timeout(3000) })).json();
        const response = await fetch(`${url}/api/portable/stop`, { method: "POST", headers: { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken }, body: "{}", signal: AbortSignal.timeout(3000) });
        if (!response.ok) throw fail("stop_failed");
        const deadline = Date.now() + 15000;
        while (isProcessAlive(existing.pid) && Date.now() < deadline) await delay(100);
        if (await isRecordedProcessAlive(existing.pid, existing.startedAt, { staleMs: 0 })) throw fail("stop_failed");
        return null;
      }
      await openPanel(existing.port);
      return existing;
    }
    const owner = await optionalJson(inside(installRoot, "state/host.lock/owner.json"));
    if (await isRecordedProcessAlive(existing?.pid, existing?.startedAt)
      || await isRecordedProcessAlive(owner?.pid, owner?.createdAt)) throw fail("host_not_ready");
    if (input["--stop"]) return null;
    if (existing?.instanceId) recordLifecycle(installRoot, "previous_exit_unobserved", existing);
    const instanceId = randomUUID(), deadline = Date.now() + 60000;
    const launchArgs = args.filter(arg => arg !== "--create-shortcuts");
    const pid = await startIndependentProcess(process.execPath, [fileURLToPath(import.meta.url), ...launchArgs, "--foreground", "--instance-id", instanceId, "--startup-deadline", String(deadline)], { cwd: installRoot });
    while (Date.now() < deadline + 3000) {
      if (!isProcessAlive(pid)) throw fail("host_start_failed");
      const instance = await optionalJson(inside(installRoot, "state/instance.json"));
      if (instance?.instanceId === instanceId && instance.pid === pid) {
        const currentConfig = await optionalJson(path.join(installRoot, "config.json"));
        if (await healthy(instance, currentConfig?.installationId)) {
          await openPanel(instance.port);
          return instance;
        }
      }
      await delay(150);
    }
    // The foreground host checks the same deadline before publishing readiness.
    // Do not kill a PID that could have been recycled after an early failure.
    recordLifecycle(installRoot, "startup_timeout", { instanceId, pid });
    throw fail("host_not_ready");
  }
  const instanceId = input["--instance-id"] ?? randomUUID();
  if (input["--startup-deadline"] !== undefined && !Number.isSafeInteger(Number(input["--startup-deadline"]))) throw fail("invalid_launch_options");
  recordLifecycle(installRoot, "starting", { instanceId });
  const host = await import("../src/portable-host.mjs")
    .then(({ runPortableHost }) => runPortableHost({ installRoot, port: input.port, strictPort: Boolean(input["--strict-port"]), instanceId, startupDeadline: Number(input["--startup-deadline"]) || undefined, overrides: input.overrides, ...dependencies }))
    .catch((error) => { recordLifecycle(installRoot, "start_failed", { instanceId }); throw error; });
  process.send?.({ type: "ready", instance: host.instance });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => host.close().then(() => process.exit(0), () => process.exit(1)));
  return host.instance;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootIndex = process.argv.indexOf("--install-root"), idIndex = process.argv.indexOf("--instance-id");
  const practicing = process.argv.includes("--gemini-practice");
  if (process.argv.includes("--foreground") && !practicing && rootIndex > 0) {
    const installRoot = path.resolve(process.argv[rootIndex + 1]), instanceId = idIndex > 0 ? process.argv[idIndex + 1] : undefined;
    process.on("uncaughtExceptionMonitor", (_error, origin) => recordLifecycle(installRoot, origin === "unhandledRejection" ? "unhandled_rejection" : "uncaught_exception", { instanceId }));
    process.on("exit", (exitCode) => recordLifecycle(installRoot, "process_exit", { instanceId, exitCode }));
  }
  main().then((instance) => { if (!practicing) console.log(instance ? `CLI Link: http://127.0.0.1:${instance.port}/` : "The portable panel is stopped."); })
    .catch((error) => { console.error(practicing ? "练习服务未启动。请检查便携包和启动参数。" : `Unable to start or stop the portable panel (${error.code ?? "launch_failed"}).`); process.exitCode = 1; });
}
