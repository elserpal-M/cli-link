import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listRecoverySessions, configureRecoverySessions } from "../src/recovery-guard.mjs";
import { listDesktopWake, configureDesktopWake, configureDesktopRecovery } from "../src/desktop-wake.mjs";
import { registerAgent } from "../src/workflow.mjs";

const threadId = "11111111-1111-4111-8111-111111111111", id = `desktop:${threadId}`;
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-recovery-control-")), project = "recovery";
  t.after(async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); await rm(root, { recursive: true, force: true }); });
  const session = { id, client: "codex-desktop", sessionId: threadId, title: "Unregistered conversation", archived: false };
  let sends = 0, available = true;
  const deps = { catalog: async () => ({ sessions: [session], sources: [], truncated: false }), codexRows: () => [session],
    inspectThread: async () => ({ threadId }), findPipes: async () => ["official-pipe"],
    discoverContext: async () => ({ threadId, nodePath: "trusted-node", serverPath: "trusted-adapter", pipePath: "official-pipe" }),
    connectApp: async context => { if (!available) throw Object.assign(new Error("PRIVATE_ERROR"), { code: "desktop_connection_unavailable" });
      return { context, readThread: async () => ({ id: threadId, title: session.title, state: "active", archived: false }),
        send: async () => { sends++; }, close: async () => {} }; } };
  const configure = input => configureRecoverySessions(root, { project, sessionIds: [id], enabled: true, expectedRevisions: { [id]: null }, ...input }, deps);
  return { root, project, deps, configure, offline: () => { available = false; }, sends: () => sends };
}

test("Desktop discovery does not wait for terminal observation; a CLI scope does not reconcile Desktop bindings", async t => {
  const f = await fixture(t);
  await f.configure({ resumeGoal: false });
  const visited = [];
  const deps = { ...f.deps,
    catalog: async ({ client }) => ({ sessions: client === "codex-desktop" ? [f.deps.codexRows()[0]] : [], sources: [], truncated: false }),
    readDesktopLifecycle: () => { visited.push("desktop"); return { state: "present" }; },
    listTerminals: async (_root, _project, _deps, { client }) => { visited.push(client); return { terminals: [] }; },
  };
  const result = await listRecoverySessions(f.root, { project: f.project, client: "codex-desktop" }, deps);
  assert.deepEqual(result.sessions.map(row => [row.enabled, row.resumeGoal]), [[true, false]]);
  assert.deepEqual(visited, ["desktop"]);
  for (const client of ["claude", "codex-cli"]) {
    assert.deepEqual((await listRecoverySessions(f.root, { project: f.project, client }, deps)).sessions, []);
  }
  assert.deepEqual(visited, ["desktop", "claude", "codex"]);
});

test("a listing without Desktop rows does not read the default Desktop channel", async t => {
  const f = await fixture(t);
  const result = await listRecoverySessions(f.root, { project: f.project }, { ...f.deps,
    catalog: async () => ({ sessions: [], sources: [], truncated: false }),
    listTerminals: async () => ({ terminals: [] }),
    recoveryChannel: () => assert.fail("there is no Desktop row whose channel needs reading"),
  });
  assert.deepEqual(result.sessions, []);
  assert.equal(f.sends(), 0);
});

test("guard catalogs start owned CLI observation while global history is still pending", { timeout: 10000 }, async t => {
  const f = await fixture(t), catalog = Promise.withResolvers(), terminal = Promise.withResolvers();
  const catalogStarted = Promise.withResolvers(), terminalStarted = Promise.withResolvers();
  const visited = [];
  const result = listRecoverySessions(f.root, { project: f.project, client: "codex-cli" }, { ...f.deps,
    catalog: async () => { visited.push("catalog"); catalogStarted.resolve(); return catalog.promise; },
    listTerminals: async (_root, project, _deps, options) => {
      assert.equal(project, null); assert.deepEqual(options, { client: "codex", projection: "recovery" });
      visited.push("terminal"); terminalStarted.resolve(); return terminal.promise;
    },
  });
  try {
    await Promise.all([catalogStarted.promise, terminalStarted.promise]);
    assert.deepEqual(visited, ["catalog", "terminal"]);
    terminal.resolve({ terminals: [] });
    let completed = false; void result.then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false, "both sources must confirm before publishing a full catalog");
    catalog.resolve({ sessions: [], sources: [{ client: "codex-cli", available: true }], truncated: false });
    assert.deepEqual((await result).sessions, []);
    assert.equal(f.sends(), 0);
  } finally { catalog.resolve({ sessions: [], sources: [], truncated: false }); terminal.resolve({ terminals: [] }); await result; }
});

test("one registered Desktop guard reads only its indexed binding and reconciles only that conversation", async t => {
  const f = await fixture(t), initial = await f.configure({ resumeGoal: false });
  const unrelated = path.join(f.root, ".runtime/desktop-wake", f.project, "unrelated.json");
  await writeFile(unrelated, "unrelated unreadable binding");
  const visited = [];
  f.deps.readDesktopLifecycle = async value => { visited.push(value); return { state: "present", row: f.deps.codexRows()[0] }; };
  const listed = await listRecoverySessions(f.root, { project: f.project, client: "codex-desktop", query: threadId }, f.deps);
  assert.deepEqual(listed.sessions.map(row => row.id), [id]);
  assert.deepEqual(visited, [threadId]);
  const result = await f.configure({ enabled: false, expectedRevisions: { [id]: initial.results[0].revision } });
  assert.equal(result.results[0].ok, true); assert.equal(result.results[0].enabled, false);
  assert.equal(await readFile(unrelated, "utf8"), "unrelated unreadable binding");
  assert.equal(f.sends(), 0);
});

test("batched lifecycle reads keep the target owner's profile when the same conversation has a retired binding", async t => {
  const f = await fixture(t); await f.configure({ resumeGoal: false });
  const binding = (await listDesktopWake(f.root, f.project))[0];
  const file = path.join(f.root, ".runtime/desktop-wake", f.project, binding.agentId + ".json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  const ownHome = path.join(f.root, "owner-profile"), oldHome = path.join(f.root, "retired-profile");
  saved.context.goalControl = { executablePath: "never-executed", homeDirectory: ownHome };
  await writeFile(file, JSON.stringify(saved));
  const retiredProject = "zz-retired", retiredAgent = "retired-desktop";
  await mkdir(path.join(f.root, ".runtime/desktop-wake", retiredProject), { recursive: true });
  await writeFile(path.join(f.root, ".runtime/desktop-wake", retiredProject, retiredAgent + ".json"), JSON.stringify({
    ...saved, project: retiredProject, agentId: retiredAgent, revision: 99,
    context: { ...saved.context, goalControl: { executablePath: "never-executed", homeDirectory: oldHome } },
  }));
  f.deps.readDesktopLifecycle = async () => ({ state: "present", row: f.deps.codexRows()[0] });
  f.deps.recoveryChannel = ({ desktopHome }) => ({ id: desktopHome === ownHome ? "owner-channel" : "other-channel", name: "Synthetic", agentType: "codex" });
  for (const profile of [ownHome, oldHome]) {
    await mkdir(profile);
    const db = new DatabaseSync(path.join(profile, "goals_1.sqlite"));
    try {
      db.exec("CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY, status TEXT, updated_at_ms INTEGER)");
      db.prepare("INSERT INTO thread_goals VALUES (?, ?, 1000)").run(threadId, profile === ownHome ? "active" : "blocked");
    } finally { db.close(); }
  }
  const listed = await listRecoverySessions(f.root, { project: f.project, client: "codex-desktop" }, f.deps);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].revision, binding.revision);
  assert.equal(listed.sessions[0].channel.id, "owner-channel");
  assert.equal(listed.sessions[0].goalStatus, undefined, "a retired binding cannot supply the Goal status");
});

test("confirmed archive and deletion close both controls, hide inactive rows, and do not rearm after restoration", async t => {
  for (const state of ["archived", "deleted"]) {
    const f = await fixture(t); await f.configure({ intervalSeconds: 7, maxMinutes: 0 });
    let binding = (await listDesktopWake(f.root, f.project))[0];
    binding = await configureDesktopWake(f.root, { project: f.project, agentId: binding.agentId,
      expectedRevision: binding.revision, enabled: true }, f.deps);
    const file = path.join(f.root, ".runtime/desktop-wake", f.project, binding.agentId + ".json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    saved.deliveries["kept:1:completed"] = { state: "uncertain", receiptId: "keep-receipt" };
    await writeFile(file, JSON.stringify(saved));
    const row = { id, sessionId: threadId, client: "codex-desktop", title: "Saved conversation", archived: state === "archived" };
    f.deps.catalog = async () => ({ sessions: [], sources: [], truncated: false });
    f.deps.readDesktopLifecycle = async () => ({ state, ...(state === "archived" ? { row } : {}) });
    const listed = await listRecoverySessions(f.root, { project: f.project }, f.deps);
    assert.equal(listed.sessions.length, 0);
    const closed = (await listDesktopWake(f.root, f.project))[0];
    assert.equal(closed.enabled, false); assert.equal(closed.recovery.enabled, false);
    assert.equal(closed.recovery.intervalSeconds, 7); assert.equal(closed.recovery.maxMinutes, 0);
    assert.equal(closed.code, "desktop_" + state); assert.equal(closed.revision, binding.revision + 1);
    assert.equal(closed.deleted, state === "deleted"); assert.equal(closed.archived, state === "archived");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).deliveries, saved.deliveries);
    await listRecoverySessions(f.root, { project: f.project }, f.deps);
    assert.equal((await listDesktopWake(f.root, f.project))[0].revision, closed.revision, "repeat discovery is idempotent");
    f.deps.readDesktopLifecycle = async () => ({ state: "present", row: { ...row, archived: false } });
    const restored = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
    assert.equal(restored.enabled, false); assert.equal(restored.canEnable, true); assert.equal(restored.reason, null);
    assert.equal((await listDesktopWake(f.root, f.project))[0].enabled, false);
    assert.equal(f.sends(), 0);
  }
});

test("filtered, truncated and unavailable catalogs cannot close a guard or prove a chat was deleted", async t => {
  const f = await fixture(t); await f.configure();
  const before = (await listDesktopWake(f.root, f.project))[0];
  f.deps.catalog = async () => ({ sessions: [], sources: [{ client: "codex-desktop", available: false }], truncated: true });
  f.deps.readDesktopLifecycle = async () => ({ state: "unknown" });
  let row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.enabled, true); assert.equal(row.canDisable, true); assert.equal(row.historyMissing, true);
  assert.equal((await listDesktopWake(f.root, f.project))[0].revision, before.revision);
  assert.equal((await listRecoverySessions(f.root, { project: f.project, query: "does-not-match" }, f.deps)).sessions.length, 0);
  f.deps.readDesktopLifecycle = async () => ({ state: "present", row: { id, sessionId: threadId, client: "codex-desktop", title: "Old but present", archived: false } });
  row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.enabled, true); assert.equal(row.canEnable, true); assert.equal(row.historyMissing, undefined);
  assert.equal((await listDesktopWake(f.root, f.project))[0].revision, before.revision);
});

async function desktopRuntimeFixture(f) {
  const home = path.join(f.root, "desktop-profile"), adapter = path.join(home, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs");
  await mkdir(path.dirname(adapter), { recursive: true }); await writeFile(adapter, "Synthetic adapter; never executed.");
  f.deps.desktopHome = home; f.deps.env = { USERPROFILE: f.root }; delete f.deps.discoverContext;
  f.deps.readRunning = async () => [];
  const seed = async (agentId, { adapterHome = home, goalHome = adapterHome, executablePath = path.join(adapterHome, "desktop-cli.exe") } = {}) => {
    await mkdir(adapterHome, { recursive: true }); await mkdir(goalHome, { recursive: true });
    await writeFile(executablePath, "Synthetic desktop CLI; never executed.");
    const project = "runtime-source", context = { threadId: "22222222-2222-4222-8222-222222222222",
      pipePath: "SOURCE_ONLY_PIPE", nodePath: "SOURCE_ONLY_NODE", serverPath: path.join(adapterHome, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs"),
      goalControl: { executablePath, homeDirectory: goalHome } };
    await registerAgent(f.root, { project, agentId, runtime: "desktop", agentType: "codex" });
    await configureDesktopWake(f.root, { project, agentId, expectedRevision: 0, enabled: false }, { context });
    const file = path.join(f.root, ".runtime/desktop-wake", project, `${agentId}.json`);
    return { file, before: await readFile(file), control: { executablePath, homeDirectory: goalHome } };
  };
  return { home, seed };
}

test("a standalone panel reuses only Goal runtime paths from a saved same-profile Desktop binding", async t => {
  const f = await fixture(t), runtime = await desktopRuntimeFixture(f), source = await runtime.seed("source-desktop");
  const response = await f.configure({ intervalSeconds: 7, maxMinutes: 0 });
  assert.equal(response.results[0].ok, true);
  const binding = JSON.parse(await readFile(path.join(f.root, ".runtime/desktop-wake", f.project, `codex-desktop-${threadId}.json`), "utf8"));
  assert.deepEqual(binding.context.goalControl, source.control);
  assert.equal(binding.context.threadId, threadId); assert.equal(binding.context.pipePath, "official-pipe");
  assert.equal(binding.context.nodePath, process.execPath);
  assert.equal(binding.recovery.resumeGoal, true); assert.equal(binding.recovery.intervalSeconds, 7); assert.equal(binding.recovery.maxMinutes, 0);
  assert.deepEqual(await readFile(source.file), source.before, "the source binding is not reconfigured or handed over");
  assert.doesNotMatch(JSON.stringify(await listRecoverySessions(f.root, { project: f.project }, f.deps)), /SOURCE_ONLY_|goalControl|executablePath|homeDirectory/);
  assert.equal(f.sends(), 0);
});

test("a standalone panel falls back to its one installed cache when no Desktop runtime is running", async t => {
  const f = await fixture(t), runtime = await desktopRuntimeFixture(f);
  const executablePath = path.join(f.root, "AppData", "Local", "OpenAI", "Codex", "bin", "1111111111111111", "codex.exe");
  await mkdir(path.dirname(executablePath), { recursive: true }); await writeFile(executablePath, "Synthetic installed runtime; never executed.");
  f.deps.platform = "win32";
  let reads = 0;
  f.deps.readRunning = async () => { reads++; return []; };
  assert.equal((await f.configure({ intervalSeconds: 7, maxMinutes: 0 })).results[0].ok, true);
  assert.equal(reads, 1, "check for a current packaged runtime before choosing an extracted cache");
  const saved = JSON.parse(await readFile(path.join(f.root, ".runtime/desktop-wake", f.project, `codex-desktop-${threadId}.json`), "utf8"));
  assert.deepEqual(saved.context.goalControl, { executablePath, homeDirectory: runtime.home });
  assert.equal(saved.context.threadId, threadId); assert.equal(saved.context.pipePath, "official-pipe");
  assert.equal(saved.enabled, true); assert.equal(saved.recovery.intervalSeconds, 7); assert.equal(saved.recovery.maxMinutes, 0);
  assert.equal(f.sends(), 0, "discovering a runtime does not start a model turn");
});

test("runtime reuse rejects other profiles, conflicting paths and missing files while preferring explicit Desktop context", async t => {
  for (const scenario of ["other-profile", "mismatched-home", "conflicting", "removed", "same-path-copies", "explicit"]) await t.test(scenario, async t => {
    const f = await fixture(t), runtime = await desktopRuntimeFixture(f), other = path.join(f.root, "other-profile");
    const first = await runtime.seed("source-one", scenario === "other-profile" ? { adapterHome: other }
      : scenario === "mismatched-home" ? { goalHome: other } : {});
    const sources = [first];
    if (["conflicting", "explicit"].includes(scenario)) sources.push(await runtime.seed("source-two", { executablePath: path.join(runtime.home, "other-desktop-cli.exe") }));
    if (scenario === "same-path-copies") sources.push(await runtime.seed("source-two"));
    if (scenario === "removed") await rm(first.control.executablePath);
    const explicit = path.join(runtime.home, "current-desktop-cli.exe");
    if (scenario === "explicit") { await writeFile(explicit, "Synthetic explicit CLI."); f.deps.env.CODEX_CLI_PATH = explicit; }
    assert.equal((await f.configure()).results[0].ok, true);
    const saved = JSON.parse(await readFile(path.join(f.root, ".runtime/desktop-wake", f.project, `codex-desktop-${threadId}.json`), "utf8"));
    assert.deepEqual(saved.context.goalControl, scenario === "explicit" ? { executablePath: explicit, homeDirectory: runtime.home }
      : scenario === "same-path-copies" ? first.control : undefined);
    for (const source of sources) assert.deepEqual(await readFile(source.file), source.before);
    assert.equal(f.sends(), 0);
  });
});

test("listing external Desktop tasks is read-only; selection enables default wake without sending and preserves explicit wake opt-out", async t => {
  const f = await fixture(t), before = await readdir(f.root);
  const catalog = await listRecoverySessions(f.root, { project: f.project }, f.deps);
  assert.equal(catalog.sessions[0].canEnable, true); assert.equal(catalog.sessions[0].revision, null);
  assert.equal(catalog.sessions[0].intervalSeconds, 1); assert.equal(catalog.sessions[0].maxMinutes, 0);
  assert.equal(catalog.sessions[0].resumeGoal, true);
  assert.deepEqual(await readdir(f.root), before);
  const result = await f.configure({ intervalSeconds: 7, maxMinutes: 12 }); assert.equal(result.results[0].ok, true);
  let binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(binding.enabled, true); assert.equal(binding.recovery.enabled, true);
  assert.equal(binding.recovery.intervalSeconds, 7); assert.equal(binding.recovery.maxMinutes, 12); assert.equal(f.sends(), 0);
  // Explicitly turning off message wake must be preserved across later recovery-guard updates.
  binding = await configureDesktopWake(f.root, { project: f.project, agentId: binding.agentId, expectedRevision: binding.revision, enabled: false }, f.deps);
  assert.equal(binding.enabled, false);
  const updated = await f.configure({ expectedRevisions: { [id]: binding.revision }, intervalSeconds: 9 });
  assert.equal(updated.results[0].ok, true);
  assert.equal((await listDesktopWake(f.root, f.project))[0].enabled, false, "explicit wake off must survive recovery updates");
  const row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.intervalSeconds, 9); assert.equal(row.maxMinutes, 12); assert.equal(row.resumeGoal, true);
  assert.doesNotMatch(JSON.stringify(await listRecoverySessions(f.root, { project: f.project }, f.deps)), /official-pipe|trusted-adapter|trusted-node/);
});
test("stale revisions cannot rewrite settings; stopping works offline and preserves intervals", async t => {
  const f = await fixture(t); const first = await f.configure({ intervalSeconds: 9, maxMinutes: 15 });
  const revision = first.results[0].revision;
  assert.equal((await f.configure({ enabled: false })).results[0].code, "desktop_wake_revision_conflict");
  f.offline();
  const result = await f.configure({ enabled: false, expectedRevisions: { [id]: revision } }); assert.equal(result.results[0].ok, true);
  const binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(binding.recovery.enabled, false); assert.equal(binding.recovery.intervalSeconds, 9); assert.equal(binding.recovery.maxMinutes, 15);
  assert.equal(binding.recovery.resumeGoal, true, "the guard switch stops recovery without discarding the Goal preference");
});
test("batch toggles preserve an existing Goal opt-out, while an explicit choice updates only that preference", async t => {
  const f = await fixture(t); await f.configure({ intervalSeconds: 7, maxMinutes: 0 });
  let binding = (await listDesktopWake(f.root, f.project))[0];
  binding = await configureDesktopRecovery(f.root, { project: f.project, agentId: binding.agentId,
    expectedRevision: binding.revision, enabled: true, resumeGoal: false }, f.deps);
  assert.equal(binding.recovery.resumeGoal, false);
  const result = await f.configure({ expectedRevisions: { [id]: binding.revision } });
  assert.equal(result.results[0].ok, true);
  let row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.resumeGoal, false); assert.equal(row.intervalSeconds, 7); assert.equal(row.maxMinutes, 0);
  await f.configure({ expectedRevisions: { [id]: row.revision }, resumeGoal: true });
  row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.resumeGoal, true); assert.equal(row.intervalSeconds, 7); assert.equal(row.maxMinutes, 0);
  await f.configure({ enabled: false, expectedRevisions: { [id]: row.revision }, resumeGoal: false });
  assert.equal((await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0].resumeGoal, true, "disable preserves the saved Goal choice");
  assert.equal(f.sends(), 0, "configuration must not send a model prompt or resume a Goal immediately");
});
test("batch defaults apply to new bindings while omitted settings preserve explicit unlimited recovery", async t => {
  const f = await fixture(t);
  let result = await f.configure();
  let binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(binding.recovery.intervalSeconds, 1); assert.equal(binding.recovery.maxMinutes, 0);
  result = await f.configure({ expectedRevisions: { [id]: result.results[0].revision }, intervalSeconds: 11, maxMinutes: 0 });
  assert.equal(result.results[0].ok, true);
  result = await f.configure({ expectedRevisions: { [id]: result.results[0].revision }, enabled: false, intervalSeconds: 3, maxMinutes: 20 });
  assert.equal(result.results[0].ok, true);
  result = await f.configure({ expectedRevisions: { [id]: result.results[0].revision } });
  assert.equal(result.results[0].ok, true);
  binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(binding.recovery.enabled, true); assert.equal(binding.recovery.intervalSeconds, 11); assert.equal(binding.recovery.maxMinutes, 0);
  result = await f.configure({ expectedRevisions: { [id]: result.results[0].revision }, intervalSeconds: 8 });
  binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(result.results[0].ok, true); assert.equal(binding.recovery.intervalSeconds, 8); assert.equal(binding.recovery.maxMinutes, 0);
  assert.equal(f.sends(), 0);
});
test("invalid optional recovery preferences fail before creating or changing any binding", async t => {
  const f = await fixture(t);
  for (const input of [{ intervalSeconds: null }, { intervalSeconds: "3" }, { intervalSeconds: 0 },
    { maxMinutes: null }, { maxMinutes: false }, { maxMinutes: -1 }, { maxMinutes: 121 }, { maxMinutes: 1.5 },
    { resumeGoal: null }, { resumeGoal: "true" }, { resumeGoal: 1 }]) {
    await assert.rejects(f.configure(input), { code: "invalid_recovery_request" });
    assert.deepEqual(await readdir(f.root), []);
  }
});
test("a new Desktop guard can opt out of Goal recovery immediately and keeps that choice across reopening", async t => {
  const f = await fixture(t);
  let result = await f.configure({ resumeGoal: false });
  assert.equal((await listDesktopWake(f.root, f.project))[0].recovery.resumeGoal, false);
  result = await f.configure({ enabled: false, expectedRevisions: { [id]: result.results[0].revision } });
  await f.configure({ expectedRevisions: { [id]: result.results[0].revision } });
  assert.equal((await listDesktopWake(f.root, f.project))[0].recovery.resumeGoal, false);
  assert.equal(f.sends(), 0);
});
test("batch reports partial results, refuses unsupported clients and never sends a prompt", async t => {
  const f = await fixture(t), unsupported = `claude:${threadId}`;
  const result = await f.configure({ sessionIds: [id, unsupported], expectedRevisions: { [id]: null, [unsupported]: null } });
  assert.deepEqual(result.results.map(row => row.ok), [true, false]); assert.equal(result.results[1].code, "client_recovery_unavailable");
  assert.equal(f.sends(), 0);
  await assert.rejects(f.configure({ sessionIds: [id, id] }), { code: "invalid_recovery_request" });
  await assert.rejects(f.configure({ expectedRevisions: {} }), { code: "invalid_recovery_request" });
});
test("failed target validation cannot create an agent or saved binding", async t => {
  const f = await fixture(t); f.offline();
  assert.equal((await f.configure()).results[0].code, "desktop_connection_unavailable");
  assert.deepEqual(await readdir(f.root), []);
});
test("new panel bindings retain trusted Goal runtime discovery without accepting request paths", async t => {
  for (const choice of ["runtime", "desktop", "fallback", "missing", "relative"]) await t.test(choice, async t => {
    const f = await fixture(t), desktopHome = path.join(f.root, "desktop-profile");
    const adapter = path.join(desktopHome, "plugins/cache/openai-bundled/codex-app-tools/1.0/server.mjs");
    const desktopCli = path.join(desktopHome, "bundled-desktop-cli.exe");
    await mkdir(path.dirname(adapter), { recursive: true });
    await writeFile(adapter, "Synthetic adapter path; never executed.");
    await writeFile(desktopCli, "Synthetic CLI path; never executed.");
    f.deps.desktopHome = desktopHome;
    f.deps.env = { USERPROFILE: f.root, CODEX_HOME: path.join(f.root, "unrelated-worker-home"),
      ...(choice === "runtime" ? { CODEX_APP_RUNTIME_CLI_PATH: desktopCli, CODEX_CLI_PATH: process.execPath }
        : choice === "desktop" ? { CODEX_CLI_PATH: desktopCli, CODEX_BIN: process.execPath }
        : choice === "fallback" ? { CODEX_BIN: process.execPath }
          : choice === "relative" ? { CODEX_CLI_PATH: "codex", CODEX_BIN: "codex.exe" } : {}) };
    delete f.deps.discoverContext;
    const response = await f.configure({ CODEX_APP_RUNTIME_CLI_PATH: "REQUEST_PATH", CODEX_CLI_PATH: "REQUEST_PATH", goalControl: { executablePath: "REQUEST_PATH" } });
    assert.equal(response.results[0].ok, true);
    const binding = JSON.parse(await readFile(path.join(f.root, ".runtime/desktop-wake", f.project, `codex-desktop-${threadId}.json`), "utf8"));
    assert.equal(binding.context.threadId, threadId);
    assert.equal(binding.context.serverPath, adapter);
    assert.deepEqual(binding.context.goalControl, ["missing", "relative"].includes(choice) ? undefined
      : { executablePath: ["runtime", "desktop"].includes(choice) ? desktopCli : process.execPath, homeDirectory: desktopHome });
    assert.equal(binding.recovery.resumeGoal, true);
    assert.doesNotMatch(JSON.stringify(binding), /REQUEST_PATH|unrelated-worker-home/);
    assert.doesNotMatch(JSON.stringify(await listRecoverySessions(f.root, { project: f.project }, f.deps)), /goalControl|executablePath|homeDirectory/);
    assert.equal(f.sends(), 0);
  });
});
test("a guard can be stopped from another project without replacing its recorded owner", async t => {
  const f = await fixture(t); const first = await f.configure();
  const result = await f.configure({ project: "other", enabled: false, expectedRevisions: { [id]: first.results[0].revision } });
  assert.equal(result.results[0].ok, true);
  const owner = JSON.parse(await readFile(path.join(f.root, ".runtime/desktop-wake/.targets", threadId + ".json"), "utf8"));
  assert.equal(owner.project, f.project); assert.equal((await listDesktopWake(f.root, "other")).length, 0);
});

test("registered isolated CLI sessions join the catalog and configuration pins their exact live ownership", async t => {
  const f = await fixture(t), sessionId = "22222222-2222-4222-8222-222222222222", cliId = `codex-cli:${sessionId}`;
  const terminal = { id: "33333333-3333-4333-8333-333333333333", nativeSessionId: sessionId,
    runId: "44444444-4444-4444-8444-444444444444", project: "own-project", agentType: "codex", title: "Isolated CLI",
    cwd: f.root, homeDirectory: "PRIVATE_HOME", recover: false, canRecover: true, revision: 9, observation: { state: "running" },
    recoverySettings: { intervalSeconds: 7, maxMinutes: 0, enabledAt: "PRIVATE_TIMESTAMP" } };
  const changes = [], reads = [];
  f.deps.listTerminals = async (_root, _project, _deps, options) => { reads.push(options); return { terminals: [terminal] }; };
  f.deps.configureTerminalRecovery = async (_root, input) => {
    changes.push(input); terminal.recover = input.enabled; terminal.revision++;
    return { terminal };
  };
  const listed = await listRecoverySessions(f.root, { project: f.project }, f.deps), row = listed.sessions.find(row => row.id === cliId);
  assert.equal(row.canEnable, true); assert.equal(row.revision, 9);
  assert.equal(row.intervalSeconds, 7); assert.equal(row.maxMinutes, 0);
  assert.doesNotMatch(JSON.stringify(listed), /PRIVATE_HOME|PRIVATE_TIMESTAMP/);
  f.deps.catalog = async () => { assert.fail("a registered exact CLI lookup must not scan the global history"); };
  const targeted = await listRecoverySessions(f.root, { project: f.project, client: "codex-cli", query: sessionId }, f.deps);
  assert.deepEqual(targeted.sessions.map(item => item.id), [cliId]);
  assert.deepEqual(reads.at(-1), { client: "codex", sessionIds: [sessionId], projection: "recovery" });
  const result = await f.configure({ sessionIds: [cliId], expectedRevisions: { [cliId]: 9 } });
  assert.deepEqual(reads.at(-1), { client: "codex", sessionIds: [sessionId], projection: "recovery" });
  assert.equal(result.results[0].enabled, true);
  assert.equal(changes[0].project, "own-project"); assert.equal(changes[0].expectedRunId, terminal.runId);
  assert.equal(changes[0].expectedSessionId, sessionId); assert.equal(f.sends(), 0);
  assert.equal(Object.hasOwn(changes[0], "intervalSeconds"), false);
  assert.equal(Object.hasOwn(changes[0], "maxMinutes"), false, "the native owner retains its own settings when none were supplied");
  assert.equal((await f.configure({ sessionIds: [cliId], expectedRevisions: { [cliId]: 9 } })).results[0].code, "revision_conflict");
  terminal.observation.state = "unknown";
  const stopped = await f.configure({ sessionIds: [cliId], enabled: false, expectedRevisions: { [cliId]: 10 }, intervalSeconds: 3, maxMinutes: 20 });
  assert.equal(stopped.results[0].enabled, false, "disabling uses the owner even when live observation is unavailable");
  assert.equal(Object.hasOwn(changes.at(-1), "intervalSeconds"), false);
  assert.equal(Object.hasOwn(changes.at(-1), "maxMinutes"), false, "batch disable does not rewrite native preferences");
});

test("archived and deleted CLI history stays hidden with a residual guard; unknown history stays visible", async t => {
  for (const client of ["codex-cli", "claude"]) {
    const f = await fixture(t), sessionId = "22222222-2222-4222-8222-222222222222", cliId = `${client}:${sessionId}`;
    const terminal = { id: "33333333-3333-4333-8333-333333333333", nativeSessionId: sessionId,
      runId: "44444444-4444-4444-8444-444444444444", project: f.project, agentType: client === "codex-cli" ? "codex" : client,
      title: "Old CLI", recover: true, canRecover: true, revision: 4, observation: { state: "exited" } };
    f.deps.listTerminals = async () => ({ terminals: [terminal] });
    for (const cached of [false, true]) for (const state of ["archived", "missing", "unknown"]) {
      terminal.session = { state };
      f.deps.catalog = async () => ({ sessions: cached ? [{ id: cliId, client, sessionId, title: terminal.title }] : [], sources: [], truncated: false });
      const listed = await listRecoverySessions(f.root, { project: f.project, client }, f.deps);
      assert.deepEqual(listed.sessions.map(row => row.id), state === "unknown" ? [cliId] : []);
      assert.equal(terminal.recover, true, "listing does not rewrite the original window's settings");
    }
  }
});

test("the Codex CLI catalog preserves fresh-session preferences while its guard is off", async t => {
  const f = await fixture(t), sessionId = "66666666-6666-4666-8666-666666666666", cliId = `codex-cli:${sessionId}`;
  const terminal = { id: "77777777-7777-4777-8777-777777777777", nativeSessionId: sessionId,
    runId: "88888888-8888-4888-8888-888888888888", project: f.project, agentType: "codex", title: "Enabled Codex CLI",
    cwd: f.root, homeDirectory: "PRIVATE_HOME", recover: true, canRecover: true, revision: 4,
    observation: { state: "running" }, recoverySettings: { intervalSeconds: 3, maxMinutes: 0 } };
  f.deps.listTerminals = async () => ({ terminals: [terminal] });
  const row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions.find(item => item.id === cliId);
  assert.equal(row.enabled, true);
  assert.equal(row.restartOnResourceMismatch, true);
  terminal.recover = false;
  const disabled = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions.find(item => item.id === cliId);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.restartOnResourceMismatch, true);
  terminal.recoverySettings.restartOnResourceMismatch = false;
  const optedOut = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions.find(item => item.id === cliId);
  assert.equal(optedOut.restartOnResourceMismatch, false);
});

test("ambiguous live CLI copies cannot enable recovery or silently choose another owner", async t => {
  const f = await fixture(t), cliId = `claude:${threadId}`;
  const terminal = { id: "33333333-3333-4333-8333-333333333333", nativeSessionId: threadId,
    runId: "44444444-4444-4444-8444-444444444444", project: "one", agentType: "claude", title: "Shared CLI",
    recover: true, canRecover: true, revision: 3, observation: { state: "running" } };
  f.deps.listTerminals = async () => ({ terminals: [terminal, { ...terminal, id: "55555555-5555-4555-8555-555555555555", project: "two" }] });
  f.deps.configureTerminalRecovery = async () => { assert.fail("ambiguous sessions must never be configured"); };
  const row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions.find(row => row.id === cliId);
  assert.equal(row.enabled, true); assert.equal(row.canEnable, false); assert.equal(row.reason, "cli_session_ambiguous");
  const targeted = (await listRecoverySessions(f.root, { project: f.project, client: "claude", query: threadId }, f.deps)).sessions[0];
  assert.equal(targeted.canEnable, false); assert.equal(targeted.reason, "cli_session_ambiguous");
  assert.equal((await f.configure({ sessionIds: [cliId], expectedRevisions: { [cliId]: null } })).results[0].code, "cli_session_ambiguous");
});

test("shared recovery keeps ordinary enable separate from an explicit Desktop continuation", async t => {
  const f = await fixture(t);
  const initial = await f.configure({ resumeGoal: false, maxMinutes: 0 });
  assert.equal(f.sends(), 0);
  const result = await f.configure({ continueNow: true, expectedRevisions: { [id]: initial.results[0].revision } });
  assert.equal(result.results[0].ok, true); assert.equal(result.results[0].continuation.state, "running");
  assert.equal(result.results[0].continuation.sent, false); assert.equal(f.sends(), 0);
  const row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.resumeGoal, false); assert.equal(row.maxMinutes, 0); assert.ok(row.checkedAt);
  for (const input of [{ continueNow: true, enabled: false }, { continueNow: "true" }, { continueNow: true },
    { continueNow: true, sessionIds: [`claude:${threadId}`], expectedRevisions: { [`claude:${threadId}`]: null } }])
    await assert.rejects(f.configure(input), { code: "invalid_recovery_request" });
});

test("shared reconnect reports a partial Goal success as failed when Continue delivery is unknown", async t => {
  const f = await fixture(t), initial = await f.configure();
  const connect = f.deps.connectApp;
  f.deps.connectApp = async (...args) => {
    const app = await connect(...args);
    return { ...app, readThread: async () => ({ id: threadId, state: "idle", archived: false,
      latestTurn: { id: "stopped-turn", status: "interrupted", failureKind: null } }),
      send: async prompt => { await app.send(prompt); throw new Error("PRIVATE_SEND_FAILURE"); } };
  };
  let resumes = 0;
  f.deps.openGoalClient = async () => ({ read: async () => ({ status: "paused", tokenBudget: null }),
    resume: async () => { resumes++; return { state: "resumed" }; }, close: async () => {} });
  const result = (await f.configure({ continueNow: true, expectedRevisions: { [id]: initial.results[0].revision } })).results[0];
  assert.equal(result.ok, false); assert.equal(result.code, "desktop_delivery_unconfirmed");
  assert.equal(result.enabled, false); assert.equal(result.continuation.goalResumed, true);
  assert.equal(result.continuation.sent, false); assert.equal(f.sends(), 1); assert.equal(resumes, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SEND_FAILURE|official-pipe/);
  const row = (await listRecoverySessions(f.root, { project: f.project }, f.deps)).sessions[0];
  assert.equal(row.revision, result.revision); assert.equal(row.reason, result.code);
  const retry = (await f.configure({ continueNow: true, expectedRevisions: { [id]: row.revision } })).results[0];
  assert.equal(retry.ok, false); assert.equal(retry.code, result.code);
  assert.equal(f.sends(), 1); assert.equal(resumes, 1, "a new click does not clear the uncertain receipt");
});

test("shared reconnect can continue a newer turn after an older unknown send without replaying that send", async t => {
  const f = await fixture(t), initial = await f.configure({ resumeGoal: false, intervalSeconds: 7, maxMinutes: 0 });
  const connect = f.deps.connectApp;
  let turnId = "old-failure", failSend = true;
  f.deps.connectApp = async context => {
    const app = await connect(context);
    return { ...app, readThread: async () => ({ state: "idle", archived: false,
      latestTurn: { id: turnId, status: "failed", failureKind: "rate_limit" } }),
    send: async prompt => { await app.send(prompt); if (failSend) throw new Error("PRIVATE_ERROR"); } };
  };
  const first = (await f.configure({ continueNow: true, expectedRevisions: { [id]: initial.results[0].revision } })).results[0];
  assert.equal(first.ok, false); assert.equal(first.code, "desktop_delivery_unconfirmed");
  const again = (await f.configure({ continueNow: true, expectedRevisions: { [id]: first.revision } })).results[0];
  assert.equal(again.ok, false); assert.equal(again.code, first.code); assert.equal(f.sends(), 1);
  turnId = "new-user-failure"; failSend = false;
  const next = (await f.configure({ continueNow: true, expectedRevisions: { [id]: again.revision } })).results[0];
  assert.equal(next.ok, true); assert.equal(next.enabled, true); assert.equal(next.continuation.sent, true);
  assert.equal(f.sends(), 2, "one original unknown attempt and one request for the newer turn");
  const binding = (await listDesktopWake(f.root, f.project))[0];
  assert.equal(binding.recovery.intervalSeconds, 7); assert.equal(binding.recovery.maxMinutes, 0);
  assert.equal(binding.recovery.resumeGoal, false);
});
