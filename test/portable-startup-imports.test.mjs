import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { promisify } from "node:util";
import path from "node:path";
import { makePackage, temporary } from "../fixtures/portable-package.mjs";
import { writeJson } from "../src/portable-state.mjs";

const execute = promisify(execFile);
const moduleUrl = relative => new URL(relative, import.meta.url).href;

// Real ESM resolution in a fresh process catches transitive eager imports too.
// The foreground test substitutes only the host, never starting a real panel.
async function isolated(root, body, { forbid = [], hostSource, modules = {} } = {}) {
  const loader = `
    const forbidden = ${JSON.stringify(forbid)};
    const modules = ${JSON.stringify(modules)};
    export async function resolve(specifier, context, next) {
      if (specifier.endsWith("/portable-host.mjs") && ${hostSource !== undefined})
        return { url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(hostSource ?? ""))}, shortCircuit: true };
      if (Object.hasOwn(modules, specifier))
        return { url: "data:text/javascript," + encodeURIComponent(modules[specifier]), shortCircuit: true };
      if (forbidden.some(name => specifier === name || specifier.endsWith("/" + name)))
        throw new Error("unexpected_eager_import:" + specifier);
      return next(specifier, context);
    }`;
  const code = `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import path from "node:path";
    import { register } from "node:module";
    register(${JSON.stringify("data:text/javascript," + encodeURIComponent(loader))}, import.meta.url);
    const root = ${JSON.stringify(root)};
    ${body}
  `;
  return execute(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: root, windowsHide: true, timeout: 60000, maxBuffer: 256 * 1024,
  });
}

test("versioned launcher reuses, validates and stops without loading the host or work graph", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const { main } = await import(${JSON.stringify(moduleUrl("../scripts/start-portable.mjs"))});
    const config = { installationId: "fixture-install", project: "fixture", port: 4318, dataRoot: "data" };
    const instance = { installationId: config.installationId, instanceId: "fixture-instance", releaseId: "fixture-release", pid: 0, port: 4318 };
    await fs.mkdir(path.join(root, "state"));
    await fs.writeFile(path.join(root, "config.json"), JSON.stringify(config));
    await fs.writeFile(path.join(root, "state/instance.json"), JSON.stringify(instance));
    const calls = [];
    globalThis.fetch = async (url, options) => {
      calls.push([new URL(url).pathname, options?.method ?? "GET"]);
      if (url.endsWith("/api/portable/health")) return Response.json(instance);
      if (url.endsWith("/api/session")) return Response.json({ controlToken: "fixture-only" });
      assert.equal(options.method, "POST");
      assert.equal(options.headers["X-Bridge-Token"], "fixture-only");
      assert.equal(options.headers.Origin, "http://127.0.0.1:4318");
      assert.equal(options.body, "{}");
      return new Response(null, { status: 202 });
    };
    const args = ["--install-root", root, "--no-open"];
    assert.deepEqual(await main(args), instance);
    assert.deepEqual(await main([...args, "--project", "fixture"]), instance);
    await assert.rejects(main([...args, "--project", "different"]), { code: "host_running" });
    await assert.rejects(main([...args, "--port", "4000"]), { code: "host_running" });
    assert.equal(await main([...args, "--stop"]), null);
    assert.deepEqual(calls.slice(-3), [["/api/portable/health", "GET"], ["/api/session", "GET"], ["/api/portable/stop", "POST"]]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, "config.json"), "utf8")), config);
    await fs.rm(path.join(root, "state/instance.json"));
    assert.equal(await main([...args, "--stop"]), null);
  `, { forbid: ["portable-host.mjs", "dashboard.mjs", "store.mjs", "workflow.mjs", "worker.mjs", "yauzl"] });
});

test("foreground waits for its host before ready and retains startup options and failure diagnostics", async t => {
  const root = await temporary(t);
  const hostSource = `
    globalThis.hostImported = true;
    export async function runPortableHost(options) {
      globalThis.hostOptions = options;
      if (options.failFixture) throw Object.assign(new Error("fixture_failure"), { code: "fixture_failure" });
      globalThis.hostStarted = true;
      return { instance: { instanceId: options.instanceId, port: 4318 }, close: async () => {} };
    }`;
  await isolated(root, `
    const { main } = await import(${JSON.stringify(moduleUrl("../scripts/start-portable.mjs"))});
    assert.equal(globalThis.hostImported, undefined);
    const ready = [];
    process.send = value => { assert.equal(globalThis.hostStarted, true); ready.push(value); };
    const instanceId = "11111111-1111-4111-8111-111111111111";
    const deadline = Date.now() + 60000;
    const args = ["--install-root", root, "--foreground", "--no-open", "--strict-port", "--port", "4318",
      "--project", "fixture", "--instance-id", instanceId, "--startup-deadline", String(deadline)];
    const instance = await main(args);
    assert.equal(globalThis.hostImported, true);
    assert.equal(globalThis.hostOptions.installRoot, root);
    assert.equal(globalThis.hostOptions.startupDeadline, deadline);
    assert.equal(globalThis.hostOptions.strictPort, true);
    assert.equal(globalThis.hostOptions.port, 4318);
    assert.deepEqual(globalThis.hostOptions.overrides, { project: "fixture" });
    assert.deepEqual(ready, [{ type: "ready", instance }]);
    await assert.rejects(main(args, { failFixture: true }), { code: "fixture_failure" });
    assert.equal(ready.length, 1);
    const rows = (await fs.readFile(path.join(root, "state/lifecycle.jsonl"), "utf8")).trim().split("\\n").map(JSON.parse);
    assert.deepEqual(rows.map(row => row.event), ["starting", "starting", "start_failed"]);
  `, { forbid: ["dashboard.mjs", "store.mjs", "workflow.mjs", "worker.mjs", "yauzl"], hostSource });
});

test("complete release verification does not load ZIP extraction and still rejects damage", async t => {
  const root = await temporary(t), install = path.join(root, "install");
  await makePackage(install);
  await isolated(root, `
    const { validateRelease } = await import(${JSON.stringify(moduleUrl("../src/portable-package.mjs"))});
    const install = path.join(root, "install");
    const pointer = JSON.parse(await fs.readFile(path.join(install, "active.json"), "utf8"));
    const verified = await validateRelease(install, pointer, "1.0.0");
    assert.equal(verified.manifest.version, "1.0.0");
    await fs.appendFile(path.join(verified.directory, "runtime/node.exe"), "damage");
    await assert.rejects(validateRelease(install, pointer, "1.0.0"), { code: "package_checksum_failed" });
  `, { forbid: ["yauzl"] });
});

test("JSON writes retain eager serialization and finish through the existing atomic writer", async t => {
  const root = await temporary(t), file = path.join(root, "state.json"), value = { selected: "original" };
  const writing = writeJson(file, value);
  assert.equal(typeof writing.then, "function");
  value.selected = "changed";
  await writing;
  assert.equal(await readFile(file, "utf8"), '{\n  "selected": "original"\n}\n');
  assert.deepEqual(await readdir(root), ["state.json"]);
  const circular = {}; circular.self = circular;
  assert.throws(() => writeJson(file, circular), TypeError);
  assert.equal(JSON.parse(await readFile(file, "utf8")).selected, "original");
});

test("small state writes finish without loading workflows, channel catalogs or workers", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const { atomicWrite } = await import(${JSON.stringify(moduleUrl("../src/atomic-file.mjs"))});
    const { writeJson } = await import(${JSON.stringify(moduleUrl("../src/portable-state.mjs"))});
    const file = path.join(root, "state", "fixture.json");
    await atomicWrite(file, "old", { mode: 0o600 });
    const value = { selected: "original" };
    const writing = writeJson(file, value);
    value.selected = "changed";
    await writing;
    assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { selected: "original" });
    assert.deepEqual(await fs.readdir(path.dirname(file)), ["fixture.json"]);
  `, { forbid: ["store.mjs", "workflow.mjs", "cli-channels.mjs", "worker.mjs", "smol-toml", "zod"] });
});

test("diagnostic relay startup validation does not load workflow or native-client modules", async t => {
  const root = await temporary(t);
  await assert.rejects(isolated(root, `
    process.argv = [process.execPath, "response-replay-relay.mjs"];
    await import(${JSON.stringify(moduleUrl("../scripts/response-replay-relay.mjs"))});
  `, { forbid: ["store.mjs", "workflow.mjs", "cli-channels.mjs", "worker.mjs", "terminals.mjs", "smol-toml", "zod"] }), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /Usage: node response-replay-relay\.mjs/);
    assert.doesNotMatch(error.stderr, /unexpected_eager_import/);
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});

test("an independent Desktop relay serves metadata and stops without loading management catalogs", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const { randomUUID } = await import("node:crypto");
    const { setTimeout: delay } = await import("node:timers/promises");
    const diagnostics = await import(${JSON.stringify(moduleUrl("../src/desktop-diagnostics.mjs"))});
    const serviceId = diagnostics.serviceIdFor(root, "synthetic-channel");
    const file = diagnostics.settingsPath(root, serviceId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const settings = { schemaVersion: 1, serviceId, project: "synthetic", revision: 1,
      enabledThreads: [], replayCompatibility: false, token: "a".repeat(64),
      upstream: "http://127.0.0.1:1/v1", channel: { id: "synthetic-channel", name: "Synthetic", protocol: "responses" } };
    await fs.writeFile(file, JSON.stringify(settings));
    const original = await fs.readFile(file);
    const running = diagnostics.runDesktopDiagnostics(root, serviceId);
    let status;
    try {
      const deadline = Date.now() + 5000;
      do {
        status = await diagnostics.readDesktopDiagnostics(root, { serviceId });
        if (status.state === "running") break;
        assert.ok(Date.now() < deadline, "synthetic relay startup timed out");
        await delay(10);
      } while (true);
      assert.equal(status.inflight, 0); assert.equal(status.records.length, 0);
      assert.equal((await diagnostics.listDesktopDiagnostics(root, { servicesOnly: true })).services.length, 1);
      const reused = await diagnostics.desktopDiagnosticAction(root, { serviceId, action: "start" });
      assert.equal(reused.runId, status.runId, "already-running service is not restarted");
      settings.enabledThreads = [randomUUID()]; await fs.writeFile(file, JSON.stringify(settings));
      await assert.rejects(diagnostics.desktopDiagnosticAction(root, { serviceId, action: "stop", disconnected: true }),
        { code: "diagnostics_in_use" });
      await fs.writeFile(file, original);
      assert.equal((await diagnostics.desktopDiagnosticAction(root, { serviceId, action: "stop", disconnected: true })).stopped, true);
      await running;
      assert.deepEqual(await fs.readFile(file), original);
      assert.equal((await diagnostics.readDesktopDiagnostics(root, { serviceId })).state, "stopped");
    } finally {
      await fs.writeFile(file, original);
      await diagnostics.desktopDiagnosticAction(root, { serviceId, action: "stop", disconnected: true });
      await running;
    }
  `, { forbid: ["cli-channels.mjs", "recovery-catalog.mjs", "codex-routes.mjs", "portable-process.mjs",
    "workflow.mjs", "store.mjs", "worker.mjs", "terminals.mjs", "smol-toml", "zod", "sharp"] });
});

test("Desktop management loads native catalogs only when their view is requested", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const diagnostics = await import(${JSON.stringify(moduleUrl("../src/desktop-diagnostics.mjs"))});
    const list = await diagnostics.listDesktopDiagnostics(root, { servicesOnly: true });
    assert.equal(globalThis.fixtureCatalogReads, undefined); assert.equal(list.servicesOnly, true);
    const full = await diagnostics.listDesktopDiagnostics(root);
    assert.equal(globalThis.fixtureCatalogReads, 1); assert.equal(globalThis.fixtureChannelReads, 1);
    assert.equal(full.historyAvailable, true); assert.equal(full.channelsAvailable, true);
  `, { modules: {
    "./recovery-catalog.mjs": `export function codexRecoveryRows() { globalThis.fixtureCatalogReads = (globalThis.fixtureCatalogReads ?? 0) + 1; return []; }`,
    "./cli-channels.mjs": `export function listDiagnosticChannels() { globalThis.fixtureChannelReads = (globalThis.fixtureChannelReads ?? 0) + 1; return []; }`,
  } });
});

test("terminal, history, queue and panel imports do not need worker result schemas", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const processTools = await import(${JSON.stringify(moduleUrl("../src/process-runner.mjs"))});
    assert.equal(processTools.findExecutable(process.execPath), process.execPath);
    const history = await import(${JSON.stringify(moduleUrl("../src/codex-history.mjs"))});
    const queue = await import(${JSON.stringify(moduleUrl("../src/codex-queue.mjs"))});
    const terminals = await import(${JSON.stringify(moduleUrl("../src/terminals.mjs"))});
    assert.equal(typeof history.listCodexHistory, "function");
    assert.equal(typeof queue.queueCodexMessage, "function");
    assert.equal(typeof terminals.listTerminals, "function");
    const result = await processTools.runProcess({ command: process.execPath,
      args: ["-e", "process.stdin.pipe(process.stdout)"], input: "fixture only", cwd: root });
    assert.equal(result.code, "ok");
    assert.equal(result.stdout, "fixture only");
    assert.deepEqual(await fs.readdir(root), []);
  `, { forbid: ["worker.mjs", "zod"] });
  // Schedule creation loads Zod on demand; panel startup needs neither worker nor Zod.
  await isolated(root, `
    await import(${JSON.stringify(moduleUrl("../src/dashboard.mjs"))});
    assert.deepEqual(await fs.readdir(root), []);
  `, { forbid: ["worker.mjs", "zod"] });
});

test("existing store and worker imports keep the identical shared utility exports", async () => {
  const [atomic, store, runner, worker] = await Promise.all([
    import("../src/atomic-file.mjs"), import("../src/store.mjs"),
    import("../src/process-runner.mjs"), import("../src/worker.mjs"),
  ]);
  assert.equal(store.atomicWrite, atomic.atomicWrite);
  assert.equal(worker.findExecutable, runner.findExecutable);
  assert.equal(worker.runProcess, runner.runProcess);
});

test("importing the portable host and using local Desktop evidence does not load the connection SDK", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const { runPortableHost } = await import(${JSON.stringify(moduleUrl("../src/portable-host.mjs"))});
    assert.equal(typeof runPortableHost, "function");
    const { latestTurnEvidence, createCodexAppRound } = await import(${JSON.stringify(moduleUrl("../src/codex-app-client.mjs"))});
    assert.deepEqual(latestTurnEvidence({ turns: [{ id: "fixture-turn", status: "failed", error: { message: "HTTP 429" } }] }),
      { id: "fixture-turn", status: "failed", failureKind: "rate_limit" });
    await createCodexAppRound().close();
  `, { forbid: ["@modelcontextprotocol/sdk/client/index.js", "@modelcontextprotocol/sdk/client/stdio.js"] });
});

test("cancellation during the first SDK load prevents constructing or launching an adapter", async t => {
  const root = await temporary(t);
  await isolated(root, `
    const { connectCodexApp } = await import(${JSON.stringify(moduleUrl("../src/codex-app-client.mjs"))});
    assert.equal(globalThis.sdkLoaded, undefined);
    const controller = globalThis.fixtureController = new AbortController();
    const context = { threadId: "11111111-1111-4111-8111-111111111111" };
    await assert.rejects(connectCodexApp(context, { signal: controller.signal, findPipes: async () => [] }),
      { code: "desktop_connection_unavailable" });
    assert.equal(globalThis.sdkLoaded, true);
    assert.equal(controller.signal.aborted, true);
    assert.equal(globalThis.adapterConstructed, undefined);
  `, { modules: {
    "@modelcontextprotocol/sdk/client/index.js": `
      globalThis.sdkLoaded = true;
      globalThis.fixtureController.abort(new Error("fixture_cancel"));
      export class Client { constructor() { globalThis.adapterConstructed = true; } }
    `,
    "@modelcontextprotocol/sdk/client/stdio.js": `
      export class StdioClientTransport { constructor() { globalThis.adapterConstructed = true; } }
      export const getDefaultEnvironment = () => ({});
    `,
  } });
});
