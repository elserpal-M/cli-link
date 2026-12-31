import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { registerAgent } from "../src/workflow.mjs";

const config = id => `model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "https://${id}.invalid/v1"\nwire_api = "responses"\nexperimental_bearer_token = "synthetic-${id}"\n`;
async function until(check) {
  const end = performance.now() + 10000;
  while (!check()) {
    assert.ok(performance.now() < end, "monitor did not settle");
    await delay(5);
  }
}

async function fixture(t, names = ["a", "b", "c"]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-channel-observation-"));
  const root = path.join(directory, "data"), project = "channel-observation";
  const databasePath = path.join(directory, "cc-switch.db"), db = new DatabaseSync(databasePath);
  const f = { time: Date.parse("2026-11-07T12:00:00Z"), rows: [], providers: 0, sends: [], gates: [] };
  let monitor;
  t.after(async () => {
    for (const gate of f.gates) gate.resolve();
    await monitor?.close();
    db.close();
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.equal((await fs.lstat(directory)).isSymbolicLink(), false);
    await fs.rm(directory, { recursive: true, force: true });
  });
  db.exec("CREATE TABLE providers (id TEXT, name TEXT, app_type TEXT, settings_config TEXT, meta TEXT, is_current INTEGER)");
  for (const id of ["first", "second"]) db.prepare("INSERT INTO providers VALUES (?, ?, 'codex', ?, '{}', 0)")
    .run(id, id, JSON.stringify({ config: config(id) }));
  const sourceUrl = new URL("../src/desktop-wake.mjs", import.meta.url);
  let source = await fs.readFile(sourceUrl, "utf8");
  const marker = "  const lifecycleChecked = new Map();";
  assert.equal(source.split(marker).length, 2);
  source = "export const observedMonitors = [];\n" + source.replace(marker,
    marker + "\n  observedMonitors.push({ pending, get running() { return running; } });");
  source = source.replace(/from (["'])\.\/([^"']+)\1/g,
    (_, quote, relative) => "from " + JSON.stringify(new URL(relative, sourceUrl).href));
  const instrumented = path.join(directory, "monitor.mjs");
  await fs.writeFile(instrumented, source);
  const product = await import(pathToFileURL(instrumented));
  const deps = { databasePath, now: () => f.time, pollMs: 0, env: {},
    readDesktopLifecycle: async () => ({ state: "present" }),
    openGoalClient: async () => assert.fail("fixture does not resume Goals"),
    connectApp: async context => {
      const row = f.rows.find(row => row.context.threadId === context.threadId);
      await row.onConnect?.();
      return { context,
        readThread: async () => { row.reads++; await row.onRead?.(); return structuredClone(row.thread); },
        send: async prompt => f.sends.push(prompt), close: async () => {},
      };
    },
  };
  for (const name of names) {
    const homeDirectory = path.join(directory, name);
    await fs.mkdir(homeDirectory);
    await fs.writeFile(path.join(homeDirectory, "config.toml"), config(name === "b" ? "second" : "first"));
    const context = { threadId: `11111111-1111-4111-8111-${String(f.rows.length + 1).padStart(12, "0")}`,
      pipePath: "SYNTHETIC_ONLY", goalControl: { executablePath: process.execPath, homeDirectory } };
    const row = { agentId: name, context, homeDirectory, reads: 0,
      file: path.join(root, ".runtime/desktop-wake", project, name + ".json"),
      thread: { id: context.threadId, state: "active", latestTurn: { id: "active-turn", status: "inProgress" } } };
    f.rows.push(row);
    await registerAgent(root, { project, agentId: name, agentType: "codex", runtime: "desktop" });
    const binding = await product.configureDesktopWake(root, { project, agentId: name, enabled: false, expectedRevision: 0 }, { ...deps, context });
    await product.configureDesktopRecovery(root, { project, agentId: name, enabled: true, expectedRevision: binding.revision, resumeGoal: false }, deps);
    await product.deliverDesktopRecovery(root, { project, agentId: name }, deps);
  }
  const schedules = [];
  t.mock.method(Date, "now", () => f.time);
  t.mock.method(globalThis, "setInterval", callback => { schedules.push(callback); return { unref() {} }; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function(sql, ...args) {
    if (/FROM providers WHERE/u.test(sql)) f.providers++;
    return prepare.call(this, sql, ...args);
  });
  f.settle = () => until(() => product.observedMonitors.every(value => !value.running && value.pending.size === 0));
  f.discovery = () => until(() => product.observedMonitors.every(value => !value.running));
  f.schedule = () => { f.time += 1000; schedules.at(-1)(); };
  f.tick = async () => { f.schedule(); await f.settle(); };
  f.saved = row => fs.readFile(row.file, "utf8").then(JSON.parse);
  f.select = (row, id) => fs.writeFile(path.join(row.homeDirectory, "config.toml"), config(id));
  f.restrictSecond = () => fs.writeFile(path.join(root, ".runtime/recovery-policy.json"), JSON.stringify({ schemaVersion: 1, revision: 1,
    defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: false },
    rules: [{ id: "restricted", enabled: true, channelKeys: ["codex:second"], intervalSeconds: 180, maxMinutes: 30,
      disableGoal: true, errorRules: { builtin: [], custom: [] } }] }));
  monitor = product.startDesktopWakeMonitor(root, deps);
  await f.settle();
  f.providers = 0;
  for (const row of f.rows) row.reads = 0;
  return f;
}

test("one monitor observation round shares its catalog and the next round reads it again", async t => {
  const f = await fixture(t), before = await Promise.all(f.rows.map(f.saved));
  await f.tick();
  assert.equal(f.providers, 1);
  assert.ok(f.rows.every(row => row.reads === 1));
  assert.deepEqual(await Promise.all(f.rows.map(f.saved)), before);
  await f.tick();
  assert.equal(f.providers, 2);
  assert.ok(f.rows.every(row => row.reads === 2));
  assert.deepEqual(f.sends, []);
});

for (const changeAt of [1, 3]) test(`a channel change at native observation ${changeAt} is rechecked before sending`, async t => {
  const f = await fixture(t, ["a"]), row = f.rows[0];
  await f.restrictSecond();
  row.thread.state = "idle";
  row.thread.latestTurn = { id: "failed-turn", status: "failed", failureKind: "rate_limit" };
  row.onRead = async () => { if (row.reads === changeAt) await f.select(row, "second"); };
  await f.tick();
  const saved = await f.saved(row);
  assert.equal(saved.recovery.state, "waiting_for_user");
  assert.equal(saved.recovery.code, "recovery_rule_disabled");
  assert.equal(saved.recovery.attempts, 0);
  assert.ok(f.providers >= 2, "a potential retry must read channels outside its shared observation");
  assert.deepEqual(f.sends, []);
});

test("a delayed observer from an older round resolves its channel again", async t => {
  const f = await fixture(t, ["a", "b"]), row = f.rows[1];
  const reached = Promise.withResolvers(), released = Promise.withResolvers();
  f.gates.push(released);
  row.onConnect = async () => { row.onConnect = null; reached.resolve(); await released.promise; };
  f.schedule();
  await reached.promise;
  await until(() => f.rows[0].reads === 1 && f.providers === 1);
  await f.discovery();
  await f.select(row, "first");
  f.schedule();
  await until(() => f.rows[0].reads === 2);
  const readsBeforeRelease = f.providers;
  released.resolve();
  await f.settle();
  assert.ok(f.providers > readsBeforeRelease, "the old round cannot reuse its captured catalog");
  assert.equal((await f.saved(row)).recovery.policyMemory.channel.id, "first");
  assert.deepEqual(f.sends, []);
});
