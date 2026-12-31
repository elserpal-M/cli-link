import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectNativeContact, nativeContactSnapshot } from "../src/native-contact.mjs";
import { createTerminal, configureTerminal, configureTerminalNativeContact, listTerminals, manageTerminalSession, openTerminal } from "../src/terminals.mjs";
import { inspectClaudeSession, prepareClaudeHistory } from "../src/claude-history.mjs";
import { projectWorkerTerminal } from "../src/worker-terminals.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

const rejectsCode = code => error => error.code === code;
const linkDirectory = (source, destination) => symlink(source, destination, process.platform === "win32" ? "junction" : "dir");
const write = async (file, content) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content); };

async function fixture(context, { agentType = "claude", deferOpen = true } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-native-contact-"));
  context.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("bridge-native-contact-"));
    return rm(directory, { recursive: true, force: true });
  });
  const root = path.join(directory, "store"), cwd = path.join(directory, "workspace"), profile = path.join(directory, "profile");
  const shared = path.join(profile, ".claude", "sessions");
  await mkdir(cwd);
  await mkdir(shared, { recursive: true });
  const alive = new Set(), launches = [];
  const deps = { installationRoot: path.join(directory, "installation"), baseEnv: { USERPROFILE: profile },
    listChannels: async () => [{ id: "synthetic-channel", name: "Synthetic channel", agentType, model: null }],
    readActivity: async () => null, isAlive: pid => alive.has(pid), readProcessStartTimes: async () => [],
    launch: async record => { launches.push(record); return { accepted: true, pid: 710001 }; } };
  const createInput = { project: "native-contact", agentType, channelId: "synthetic-channel", cwd,
    recover: false, autoReceive: false, requestId: "synthetic-create", ...(deferOpen ? { deferOpen: true } : {}) };
  const created = await createTerminal(root, createInput, deps);
  const id = created.terminal.id;
  const file = path.join(root, ".runtime", "terminals", createInput.project, id + ".json");
  const record = async () => JSON.parse(await readFile(file, "utf8"));
  const update = async changes => { const current = await record(); await writeFile(file, JSON.stringify({ ...current, ...changes, revision: current.revision + 1 })); };
  const terminal = async () => (await listTerminals(root, createInput.project, deps)).terminals.find(item => item.id === id);
  const input = async (enabled, changes = {}) => {
    const current = await terminal();
    return { project: createInput.project, terminalId: id, requestId: "contact-" + randomUUID(), expectedRevision: current.revision,
      expectedNativeSessionId: current.nativeSessionId, expectedRunId: current.runId,
      expectedNativeContactVersion: current.nativeContact.version, enabled, ...changes };
  };
  const toggle = async (enabled, changes = {}) => configureTerminalNativeContact(root, await input(enabled, changes), deps);
  const home = (await record()).homeDirectory, local = path.join(home, "sessions");
  const persist = async (store, current) => { assert.equal(store, root); current.revision++; await writeFile(file, JSON.stringify(current)); };
  return { directory, root, cwd, profile, shared, home, local, created, createInput, id, file, deps, alive, launches,
    record, update, terminal, input, toggle, persist };
}

// The launched run records its runner/CLI start and exit as the runner would; the
// clock then moves past the heartbeat window, so only process evidence decides.
async function finishRun(item) {
  const current = await item.record(), launched = Date.parse(current.launchRequestedAt);
  assert.ok(current.runId && Number.isInteger(current.launcherPid));
  const at = offset => new Date(launched + offset).toISOString();
  await item.update({ status: "exited", runnerPid: 710002, cliPid: 710003, lastHeartbeatAt: at(3000), history: [...current.history,
    { event: "runner_started", runId: current.runId, at: at(1000), runnerPid: 710002 },
    { event: "cli_started", runId: current.runId, at: at(2000), cliPid: 710003 },
    { event: "cli_exited", runId: current.runId, at: at(3000), exitCode: 0, signal: null, nativeSessionId: null }] });
  item.deps.now = () => launched + 600000;
  return { launcherPid: current.launcherPid, runnerPid: 710002, cliPid: 710003,
    original: { runnerPid: at(1000), cliPid: at(2000) }, reused: at(300000) };
}

test("deferred creation reserves a stopped window without launch, configuration or implicit contact", async context => {
  const item = await fixture(context);
  assert.equal(item.created.action, "created");
  assert.equal(item.created.terminal.observation.state, "idle");
  assert.equal(item.created.terminal.nativeContact.state, "disabled");
  assert.equal(item.created.terminal.nativeContact.canConfigure, true);
  assert.match(item.created.terminal.nativeContact.version, /^[0-9a-f]{64}$/);
  assert.equal(item.launches.length, 0);
  assert.equal((await item.record()).nativeContact, undefined);
  await assert.rejects(lstat(item.home), { code: "ENOENT" });
  const replay = await createTerminal(item.root, item.createInput, item.deps);
  assert.equal(replay.duplicate, true);
  assert.equal(item.launches.length, 0);
  const { deferOpen, ...automatic } = item.createInput;
  assert.equal(deferOpen, true);
  await assert.rejects(createTerminal(item.root, automatic, item.deps), rejectsCode("request_conflict"));
  await assert.rejects(createTerminal(item.root, { ...item.createInput, requestId: "bad-defer", deferOpen: "true" }, item.deps), rejectsCode("invalid_request"));
});

test("ordinary creation still opens once and does not join native contact", async context => {
  const item = await fixture(context, { deferOpen: false });
  assert.equal(item.launches.length, 1);
  assert.equal(item.created.terminal.nativeContact.enabled, false);
  assert.equal(item.created.terminal.nativeContact.canConfigure, false);
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
  const replay = await createTerminal(item.root, { ...item.createInput, deferOpen: false }, item.deps);
  assert.equal(replay.duplicate, true);
  assert.equal(item.launches.length, 1);
});

test("completed native contact display releases both project and lifecycle locks", async context => {
  const item = await fixture(context), input = await item.input(true);
  let inspected = 0;
  const deps = { ...item.deps, readActivity: async record => {
    if (record.requests.some(request => request.id === input.requestId && request.contact?.state === "completed")) {
      for (const file of [path.join(item.root, ".runtime/terminals", input.project, ".lock"),
        path.join(item.root, ".runtime/terminals/.session-lifecycle.lock")]) {
        const release = await acquireDirectoryLock(file, { waitMs: 0 }); await release();
      }
      inspected++;
    }
    return null;
  } };
  const first = await configureTerminalNativeContact(item.root, input, deps);
  assert.equal(first.terminal.nativeContact.enabled, true);
  const replay = await configureTerminalNativeContact(item.root, input, deps);
  assert.equal(replay.duplicate, true); assert.equal(inspected, 2);
  assert.equal(await realpath(item.local), await realpath(item.shared));
  assert.equal(item.launches.length, 0);
});

test("a deferred create replay keeps its created receipt after contact and a later open", async context => {
  const item = await fixture(context);
  await item.toggle(true);
  const afterContact = await createTerminal(item.root, item.createInput, item.deps);
  assert.deepEqual([afterContact.action, afterContact.duplicate], ["created", true]);
  const opened = await openTerminal(item.root, { project: item.createInput.project, terminalId: item.id,
    expectedRevision: afterContact.terminal.revision, requestId: "deferred-later-open" }, item.deps);
  assert.equal(opened.action, "launched");
  const afterOpen = await createTerminal(item.root, item.createInput, item.deps);
  assert.deepEqual([afterOpen.action, afterOpen.duplicate], ["created", true]);
  assert.equal(item.launches.length, 1);
});

test("an immediate create replay keeps its own launch receipt after later contact", async context => {
  const item = await fixture(context, { deferOpen: false });
  assert.equal(item.created.action, "launched");
  await finishRun(item);
  await item.toggle(true);
  const replay = await createTerminal(item.root, item.createInput, item.deps);
  assert.deepEqual([replay.action, replay.duplicate], ["launched", true]);
  assert.equal(item.launches.length, 1);
});

test("actual junction enable and replay preserve private settings, hooks, credentials and shared target", async context => {
  const item = await fixture(context);
  for (const name of ["settings.json", ".credentials.json", "hooks/stop.mjs", "history.jsonl", "bridge-mcp.json"])
    await write(path.join(item.home, name), "private synthetic " + name);
  await write(path.join(item.shared, "shared-sentinel.json"), "shared synthetic contact data");
  const request = await item.input(true);
  let links = 0;
  item.deps.nativeContactFs = { symlink: async (...args) => { links++; return symlink(...args); } };
  const enabled = await configureTerminalNativeContact(item.root, request, item.deps);
  assert.equal(enabled.action, "native_contact_enabled");
  assert.equal(enabled.terminal.nativeContact.state, "enabled");
  assert.equal(enabled.terminal.nativeContact.enabled, true);
  assert.ok((await lstat(item.local)).isSymbolicLink());
  assert.equal(await realpath(item.local), await realpath(item.shared));
  const proof = (await item.record()).nativeContact;
  assert.match(proof.linkVersion, /^[0-9a-f]{64}$/);
  assert.match(proof.targetKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(enabled.terminal.nativeContact).sort(), ["canConfigure", "code", "enabled", "state", "version"]);
  assert.ok(!JSON.stringify(enabled.terminal.nativeContact).includes(item.directory));
  const replay = await configureTerminalNativeContact(item.root, request, item.deps);
  assert.equal(replay.duplicate, true);
  assert.equal(links, 1);
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, enabled: false }, item.deps), rejectsCode("request_conflict"));
  for (const name of ["settings.json", ".credentials.json", "hooks/stop.mjs", "history.jsonl", "bridge-mcp.json"])
    assert.equal(await readFile(path.join(item.home, name), "utf8"), "private synthetic " + name);
  assert.equal(await readFile(path.join(item.shared, "shared-sentinel.json"), "utf8"), "shared synthetic contact data");
  assert.equal(item.launches.length, 0);
});

test("an empty real directory can join and disable unlinks only its own junction exactly once", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  await write(path.join(item.home, "unrelated", "preserved.json"), "local sentinel");
  await write(path.join(item.shared, "subdirectory", "preserved.json"), "shared sentinel");
  await item.toggle(true);
  let removals = 0;
  item.deps.nativeContactFs = { unlink: async (...args) => { removals++; assert.equal(args[0], item.local); return unlink(...args); } };
  const request = await item.input(false);
  const disabled = await configureTerminalNativeContact(item.root, request, item.deps);
  assert.equal(disabled.action, "native_contact_disabled");
  assert.equal(disabled.terminal.nativeContact.enabled, false);
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
  assert.equal(await readFile(path.join(item.shared, "subdirectory", "preserved.json"), "utf8"), "shared sentinel");
  assert.equal(await readFile(path.join(item.home, "unrelated", "preserved.json"), "utf8"), "local sentinel");
  assert.ok((await lstat(item.shared)).isDirectory());
  assert.equal((await configureTerminalNativeContact(item.root, request, item.deps)).duplicate, true);
  await item.toggle(false);
  assert.equal(removals, 1);
});

test("missing legacy preference preserves an authorized link through ordinary configuration and open", async context => {
  const item = await fixture(context);
  await mkdir(item.home, { recursive: true });
  await linkDirectory(item.shared, item.local);
  const legacy = await item.terminal();
  assert.equal(legacy.nativeContact.state, "legacy_link");
  assert.equal(legacy.nativeContact.enabled, true);
  const before = await lstat(item.local);
  const configured = await configureTerminal(item.root, { project: item.createInput.project, terminalId: item.id,
    expectedRevision: legacy.revision, requestId: "ordinary-settings", autoReceive: false }, item.deps);
  assert.equal(configured.terminal.nativeContact.state, "legacy_link");
  assert.equal((await item.record()).nativeContact, undefined);
  await openTerminal(item.root, { project: item.createInput.project, terminalId: item.id,
    expectedRevision: configured.terminal.revision, requestId: "ordinary-open" }, item.deps);
  assert.equal((await lstat(item.local)).ino, before.ino);
  assert.equal(await realpath(item.local), await realpath(item.shared));
});

test("explicit legacy-link confirmation records ownership without recreating it", async context => {
  const item = await fixture(context);
  await mkdir(item.home, { recursive: true });
  await linkDirectory(item.shared, item.local);
  item.deps.nativeContactFs = { symlink: async () => assert.fail("a legacy link must not be recreated") };
  assert.equal((await item.toggle(true)).terminal.nativeContact.state, "enabled");
  await item.toggle(false);
  assert.ok((await lstat(item.shared)).isDirectory());
});

for (const kind of ["nonempty", "file", "other-link", "dangling-link"]) test("unsafe local " + kind + " is preserved and rejected", async context => {
  const item = await fixture(context);
  const request = await item.input(true);
  await mkdir(item.home, { recursive: true });
  if (kind === "nonempty") await write(path.join(item.local, "private-contact.json"), "must remain untouched");
  else if (kind === "file") await writeFile(item.local, "must remain untouched");
  else {
    const other = path.join(item.directory, "other-sessions");
    if (kind === "other-link") await mkdir(other);
    await linkDirectory(other, item.local);
  }
  const before = await lstat(item.local);
  item.deps.nativeContactFs = { symlink: async () => assert.fail("must not link"), unlink: async () => assert.fail("must not remove"), rmdir: async () => assert.fail("must not empty") };
  const code = kind === "nonempty" ? "native_contact_directory_not_empty" : "native_contact_link_conflict";
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode(code));
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, enabled: false }, item.deps), rejectsCode(code));
  assert.equal((await item.terminal()).nativeContact.canConfigure, false);
  assert.equal((await lstat(item.local)).ino, before.ino);
  assert.equal((await item.record()).nativeContact, undefined);
  if (kind === "nonempty") assert.equal(await readFile(path.join(item.local, "private-contact.json"), "utf8"), "must remain untouched");
  if (kind === "file") assert.equal(await readFile(item.local, "utf8"), "must remain untouched");
});

test("unreadable local and shared directories reject without disclosing their contents", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  const request = await item.input(true);
  item.deps.nativeContactFs = { readdir: async () => { throw Object.assign(new Error("private synthetic content"), { code: "EACCES" }); } };
  const local = (await item.terminal()).nativeContact;
  assert.equal(local.state, "unavailable");
  assert.equal(local.version, null);
  assert.ok(!JSON.stringify(local).includes("private synthetic"));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_unavailable"));
  item.deps.nativeContactFs = { opendir: async () => { throw Object.assign(new Error("private shared content"), { code: "EACCES" }); } };
  assert.equal((await item.terminal()).nativeContact.state, "unavailable");
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_unavailable"));
  assert.ok((await lstat(item.local)).isDirectory());
});

for (const override of ["absolute", "home-relative"]) test("contact resolves the same CCS " + override + " override as history", async context => {
  const item = await fixture(context);
  const custom = path.join(item.profile, "custom-claude");
  await mkdir(path.join(custom, "sessions"), { recursive: true });
  await write(path.join(item.profile, ".cc-switch", "settings.json"), JSON.stringify({ claudeConfigDir: override === "absolute" ? " " + custom + " " : "~\\custom-claude" }));
  await item.toggle(true);
  assert.equal(await realpath(item.local), await realpath(path.join(custom, "sessions")));
  assert.ok((await lstat(item.shared)).isDirectory());
});

test("bad CCS configuration and a missing shared root never create or repair global paths", async context => {
  const item = await fixture(context);
  const request = await item.input(true);
  const settings = path.join(item.profile, ".cc-switch", "settings.json");
  for (const content of ["private malformed json", "[]", '{"claudeConfigDir":42}', '{"claudeConfigDir":"relative/path"}']) {
    await write(settings, content);
    await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_unavailable"));
  }
  const absent = path.join(item.directory, "missing-shared-config");
  await write(settings, JSON.stringify({ claudeConfigDir: absent }));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_unavailable"));
  await assert.rejects(lstat(absent), { code: "ENOENT" });
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("configured shared sessions cannot be a redirected junction", async context => {
  const item = await fixture(context);
  const request = await item.input(true);
  const moved = path.join(item.directory, "moved-sessions");
  await rename(item.shared, moved);
  await linkDirectory(moved, item.shared);
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_unavailable"));
  assert.ok((await lstat(item.shared)).isSymbolicLink());
  assert.equal(await realpath(item.shared), await realpath(moved));
});

test("lexical containment and config-root aliases into the private home are rejected", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  const request = await item.input(true), settings = path.join(item.profile, ".cc-switch", "settings.json");
  await write(settings, JSON.stringify({ claudeConfigDir: item.home }));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_path_conflict"));
  const alias = path.join(item.directory, "config-alias");
  await linkDirectory(item.home, alias);
  await write(settings, JSON.stringify({ claudeConfigDir: alias }));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_path_conflict"));
  assert.ok((await lstat(item.local)).isDirectory());
  assert.ok(!(await lstat(item.local)).isSymbolicLink());
});

test("a saved link replaced with even the same target cannot be removed as the previously verified link", async context => {
  const item = await fixture(context);
  await item.toggle(true);
  const request = await item.input(false);
  await unlink(item.local);
  await new Promise(resolve => setTimeout(resolve, 15));
  await linkDirectory(item.shared, item.local);
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_link_conflict"));
  assert.equal((await item.terminal()).nativeContact.state, "blocked");
  assert.ok((await lstat(item.local)).isSymbolicLink());
});

test("changing CCS target does not retarget or detach an existing authorized legacy link", async context => {
  const item = await fixture(context);
  await mkdir(item.home, { recursive: true });
  await linkDirectory(item.shared, item.local);
  const request = await item.input(false), other = path.join(item.directory, "other-config");
  await mkdir(path.join(other, "sessions"), { recursive: true });
  await write(path.join(item.profile, ".cc-switch", "settings.json"), JSON.stringify({ claudeConfigDir: other }));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_link_conflict"));
  assert.equal(await realpath(item.local), await realpath(item.shared));
});

for (const field of ["nativeSessionId", "runId"]) test("current " + field + " must match explicitly", async context => {
  const item = await fixture(context);
  const request = await item.input(true);
  await item.update({ [field]: randomUUID() });
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRevision: (await item.record()).revision }, item.deps), rejectsCode("native_contact_identity_conflict"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("revision conflicts and omitted or malformed identity/version/choice fields do not authorize file actions", async context => {
  const item = await fixture(context), request = await item.input(true);
  for (const field of ["expectedNativeSessionId", "expectedRunId", "expectedNativeContactVersion", "enabled"]) {
    const incomplete = { ...request };
    delete incomplete[field];
    await assert.rejects(configureTerminalNativeContact(item.root, incomplete, item.deps), rejectsCode("invalid_request"));
  }
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRunId: "not-a-session" }, item.deps), rejectsCode("invalid_request"));
  await item.update({});
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("revision_conflict"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

for (const state of ["starting", "running", "unknown", "termination-unconfirmed", "created-live-pid"]) test("contact refuses " + state + " native windows", async context => {
  const item = await fixture(context), request = await item.input(true);
  const stamp = new Date().toISOString();
  const changes = state === "unknown" ? { status: "launch_unknown", runnerPid: null }
    : state === "starting" ? { status: "starting", launchRequestedAt: stamp }
    : state === "termination-unconfirmed" ? { status: "exited", lastError: "termination_unconfirmed" }
    : { status: state === "running" ? "running" : "created", runnerPid: 710002, cliPid: 710003, lastHeartbeatAt: stamp };
  if (["running", "created-live-pid"].includes(state)) { item.alive.add(710002); item.alive.add(710003); }
  await item.update(changes);
  const current = await item.terminal();
  assert.equal(current.nativeContact.canConfigure, false);
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRevision: current.revision }, item.deps), rejectsCode("terminal_busy"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("directory changes after intent persistence are rechecked before any file action", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  const request = await item.input(true);
  let replaced = false;
  item.deps.saveNativeContactRecord = async (...args) => {
    await item.persist(...args);
    if (!replaced) { replaced = true; await rename(item.local, item.local + "-preserved"); await mkdir(item.local); }
  };
  item.deps.nativeContactFs = { rmdir: async () => assert.fail("version must be rechecked before removal"), symlink: async () => assert.fail("must not publish") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_version_conflict"));
  assert.ok((await lstat(item.local)).isDirectory());
});

test("a process becoming live after intent persistence blocks the directory action", async context => {
  const item = await fixture(context);
  await item.update({ runnerPid: 710002 });
  const request = await item.input(true);
  item.deps.saveNativeContactRecord = async (...args) => { await item.persist(...args); item.alive.add(710002); };
  item.deps.nativeContactFs = { mkdir: async () => assert.fail("must not prepare a running window's home"), symlink: async () => assert.fail("must not publish") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("terminal_busy"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

for (const role of ["launcher", "runner", "cli"]) test("an exited window can configure contact after its " + role + " PID is reused", async context => {
  const item = await fixture(context, { deferOpen: false });
  const run = await finishRun(item), pid = run[role + "Pid"];
  item.alive.add(pid);
  item.deps.readProcessStartTimes = async () => role === "launcher" ? [] : [{ pid, startedAt: run.reused }];
  const current = await item.terminal();
  assert.deepEqual(current.observation, { state: "exited", code: "closed" });
  assert.equal(current.canConfigure, true);
  assert.equal(current.nativeContact.canConfigure, true);
  assert.equal((await item.toggle(true)).terminal.nativeContact.enabled, true);
  assert.equal(await realpath(item.local), await realpath(item.shared));
  assert.equal(item.launches.length, 1);
});

for (const role of ["runner", "cli"]) for (const evidence of ["original", "missing"]) test("an exited window with a live " + role
  + " PID and " + evidence + " start evidence refuses contact without file effects", async context => {
  const item = await fixture(context, { deferOpen: false });
  const run = await finishRun(item), pid = run[role + "Pid"];
  item.alive.add(pid);
  item.deps.readProcessStartTimes = async () => evidence === "original" ? [{ pid, startedAt: run.original[role + "Pid"] }] : [];
  const current = await item.terminal();
  assert.deepEqual(current.observation, { state: "unknown", code: "process_state_unconfirmed" });
  assert.equal(current.nativeContact.canConfigure, false);
  await assert.rejects(item.toggle(true), rejectsCode("terminal_busy"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
  await assert.rejects(lstat(item.home), { code: "ENOENT" });
  assert.equal((await item.record()).requests.filter(entry => entry.contact).length, 0);
});

test("reuse proof lost at the directory action boundary refuses without file effects", async context => {
  const item = await fixture(context, { deferOpen: false });
  const run = await finishRun(item);
  item.alive.add(run.runnerPid);
  item.deps.readProcessStartTimes = async () => [{ pid: run.runnerPid, startedAt: run.reused }];
  assert.equal((await item.terminal()).nativeContact.canConfigure, true);
  const request = await item.input(true);
  item.deps.saveNativeContactRecord = async (...args) => { await item.persist(...args); item.deps.readProcessStartTimes = async () => []; };
  item.deps.nativeContactFs = { mkdir: async () => assert.fail("must not prepare an unconfirmed window's home"), symlink: async () => assert.fail("must not publish") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("terminal_busy"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
  await assert.rejects(lstat(item.home), { code: "ENOENT" });
});

test("definite filesystem failure is persisted as failure and request replay never repeats it", async context => {
  const item = await fixture(context), request = await item.input(true);
  let attempts = 0;
  item.deps.nativeContactFs = { symlink: async () => { attempts++; throw Object.assign(new Error("private synthetic failure"), { code: "EACCES" }); } };
  for (const replay of [false, true]) {
    await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_failed"));
    assert.equal(attempts, 1, String(replay));
  }
  assert.equal((await item.record()).nativeContact, undefined);
  assert.equal((await item.terminal()).nativeContact.enabled, false);
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, enabled: false }, item.deps), rejectsCode("request_conflict"));
});

test("a file action with an uncertain receipt is not recorded successful or repeated", async context => {
  const item = await fixture(context), request = await item.input(true);
  let attempts = 0;
  item.deps.nativeContactFs = { symlink: async (...args) => { attempts++; await symlink(...args); throw Object.assign(new Error("synthetic lost receipt"), { code: "EIO" }); } };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_unconfirmed"));
  assert.equal((await item.record()).nativeContact, undefined);
  assert.equal((await item.terminal()).nativeContact.state, "unconfirmed");
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_unconfirmed"));
  assert.equal(attempts, 1);
  item.deps.nativeContactFs = { symlink: async () => assert.fail("explicit confirmation must not recreate the existing link") };
  assert.equal((await item.toggle(true)).terminal.nativeContact.state, "enabled");
});

for (const enabled of [true, false]) test("lost final persistence after " + (enabled ? "enable" : "disable") + " retains an unconfirmed intent without replaying writes", async context => {
  const item = await fixture(context);
  if (!enabled) await item.toggle(true);
  const request = await item.input(enabled);
  let writes = 0, actions = 0;
  item.deps.saveNativeContactRecord = async (...args) => { writes++; if (writes > 1) throw new Error("synthetic persistence outage"); await item.persist(...args); };
  item.deps.nativeContactFs = {
    symlink: async (...args) => { actions++; return symlink(...args); },
    unlink: async (...args) => { actions++; return unlink(...args); },
  };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_unconfirmed"));
  assert.equal((await item.terminal()).nativeContact.state, "unconfirmed");
  assert.equal((await item.terminal()).nativeContact.enabled, null);
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_unconfirmed"));
  assert.equal(actions, 1);
  delete item.deps.saveNativeContactRecord;
  assert.equal((await item.toggle(enabled)).terminal.nativeContact.enabled, enabled);
  assert.equal(actions, 1);
});

test("disabled contact cannot delete a real directory even on a request replay", async context => {
  const item = await fixture(context);
  const request = await item.input(false);
  await configureTerminalNativeContact(item.root, request, item.deps);
  await write(path.join(item.local, "private.json"), "private content");
  assert.equal((await configureTerminalNativeContact(item.root, request, item.deps)).duplicate, true);
  assert.equal(await readFile(path.join(item.local, "private.json"), "utf8"), "private content");
});

test("Codex and background task workers cannot acquire the native-contact capability", async context => {
  const item = await fixture(context, { agentType: "codex" });
  assert.equal(item.created.terminal.nativeContact.state, "unsupported");
  await assert.rejects(configureTerminalNativeContact(item.root, await item.input(true, { expectedNativeContactVersion: "a".repeat(64) }), item.deps), rejectsCode("native_contact_unsupported"));
  const stamp = new Date().toISOString();
  const worker = projectWorkerTerminal({ id: "background-task", project: "native-contact", title: "Synthetic background worker", revision: 1,
    status: "in_progress", cwd: item.cwd, execution: { runtime: "cli", agentId: "background-claude", agentType: "claude", startedAt: stamp },
    createdAt: stamp, updatedAt: stamp, nativeContact: { enabled: true } }, null, () => false);
  assert.deepEqual(worker.nativeContact, { state: "unsupported", enabled: false, version: null, canConfigure: false, code: "native_contact_unsupported" });
  assert.equal((await inspectNativeContact(worker, { stopped: true, nativeContactFs: { lstat: async () => assert.fail("worker contact must not inspect a home") } })).state, "unsupported");
});

test("archive, restore and delete leave the sessions junction and all shared contact content intact", async context => {
  const item = await fixture(context);
  await item.toggle(true);
  const options = { homeDirectory: item.home, userHomeDirectory: item.profile, sessionId: randomUUID() };
  const history = await prepareClaudeHistory(options), project = path.join(history.sharedProjectsDirectory, "synthetic-project");
  const transcript = path.join(project, options.sessionId + ".jsonl");
  await write(transcript, JSON.stringify({ type: "user", sessionId: options.sessionId, message: { role: "user", content: "synthetic transcript" } }) + "\n");
  await write(path.join(item.shared, options.sessionId, "do-not-delete.json"), "shared contact sentinel");
  await item.update({ nativeSessionId: options.sessionId });
  const link = await lstat(item.local);
  for (const action of ["archive", "restore", "delete"]) {
    const current = await item.terminal(), session = await inspectClaudeSession(options);
    const response = await manageTerminalSession(item.root, { project: item.createInput.project, terminalId: item.id,
      expectedRevision: current.revision, requestId: action + "-fixture-session", action, sessionId: options.sessionId,
      expectedSessionVersion: session.version, ...(action === "delete" ? { confirmSessionId: options.sessionId } : {}) }, item.deps);
    assert.equal(response.terminal.nativeContact.state, "enabled");
    assert.equal((await lstat(item.local)).ino, link.ino);
    assert.equal(await realpath(item.local), await realpath(item.shared));
    assert.equal(await readFile(path.join(item.shared, options.sessionId, "do-not-delete.json"), "utf8"), "shared contact sentinel");
    if (action === "archive") assert.equal(response.terminal.nativeContact.canConfigure, false);
  }
  await assert.rejects(lstat(transcript), { code: "ENOENT" });
});

test("session deletion refuses a sidecar junction into shared contact rather than following it", async context => {
  const item = await fixture(context);
  await item.toggle(true);
  const options = { homeDirectory: item.home, userHomeDirectory: item.profile, sessionId: randomUUID() };
  const history = await prepareClaudeHistory(options), project = path.join(history.sharedProjectsDirectory, "synthetic-project");
  const transcript = path.join(project, options.sessionId + ".jsonl");
  await write(transcript, JSON.stringify({ type: "user", sessionId: options.sessionId }) + "\n");
  await write(path.join(item.shared, "untouched.json"), "shared sentinel");
  await linkDirectory(item.shared, path.join(project, options.sessionId));
  await item.update({ nativeSessionId: options.sessionId });
  const current = await item.terminal(), session = await inspectClaudeSession(options);
  await assert.rejects(manageTerminalSession(item.root, { project: item.createInput.project, terminalId: item.id,
    expectedRevision: current.revision, requestId: "delete-sidecar-trap", action: "delete", sessionId: options.sessionId,
    confirmSessionId: options.sessionId, expectedSessionVersion: session.version }, item.deps), rejectsCode("invalid_session"));
  assert.equal(await readFile(path.join(item.shared, "untouched.json"), "utf8"), "shared sentinel");
  assert.ok((await lstat(transcript)).isFile());
  assert.ok((await lstat(item.local)).isSymbolicLink());
  assert.ok((await nativeContactSnapshot(await item.record(), item.deps)).linkVersion);
});

test("another registered owner of the same private home blocks contact even in a different project", async context => {
  const item = await fixture(context);
  const request = await item.input(true), otherId = randomUUID(), original = await item.record();
  await write(path.join(item.root, ".runtime", "terminals", "other-project", otherId + ".json"), JSON.stringify({
    ...original, id: otherId, project: "other-project", agentId: "terminal-claude-" + otherId,
  }));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_path_conflict"));
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("shared sessions cannot contain the window home or be nested inside its local sessions", async context => {
  const item = await fixture(context), request = await item.input(true);
  const installationRoot = path.join(item.shared, "private-installation");
  await item.update({ installationRoot, homeDirectory: path.join(installationRoot, "homes", "terminals", item.id) });
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRevision: (await item.record()).revision }, item.deps), rejectsCode("native_contact_path_conflict"));
  await item.update({ installationRoot: item.deps.installationRoot, homeDirectory: item.home });
  await write(path.join(item.profile, ".cc-switch", "settings.json"), JSON.stringify({ claudeConfigDir: path.join(item.local, "nested-config") }));
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRevision: (await item.record()).revision }, item.deps), rejectsCode("native_contact_path_conflict"));
  assert.ok((await lstat(item.shared)).isDirectory());
});

test("replacement of the configured shared directory invalidates its identity version", async context => {
  const item = await fixture(context), request = await item.input(true);
  await write(path.join(item.shared, "preserved.json"), "shared sentinel");
  await rename(item.shared, item.shared + "-preserved");
  await mkdir(item.shared);
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_version_conflict"));
  assert.equal(await readFile(path.join(item.shared + "-preserved", "preserved.json"), "utf8"), "shared sentinel");
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("a directory acquiring content at the empty-directory removal boundary is preserved", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  const request = await item.input(true);
  item.deps.nativeContactFs = { rmdir: async directory => {
    await writeFile(path.join(directory, "late-private.json"), "must remain untouched");
    throw Object.assign(new Error("synthetic directory is no longer empty"), { code: "ENOTEMPTY" });
  }, symlink: async () => assert.fail("must not link over new content") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_failed"));
  assert.equal(await readFile(path.join(item.local, "late-private.json"), "utf8"), "must remain untouched");
  assert.equal((await item.record()).nativeContact, undefined);
});

test("an intent persistence failure cannot perform a directory action or record success", async context => {
  const item = await fixture(context), request = await item.input(true);
  item.deps.saveNativeContactRecord = async () => { throw new Error("synthetic intent write failure"); };
  item.deps.nativeContactFs = { mkdir: async () => assert.fail("intent must be durable before preparing directories"), symlink: async () => assert.fail("must not link") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_operation_unconfirmed"));
  assert.equal((await item.record()).nativeContact, undefined);
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("a window revision changing after intent persistence is not overwritten by failure reporting", async context => {
  const item = await fixture(context), request = await item.input(true);
  item.deps.saveNativeContactRecord = async (...args) => { await item.persist(...args); await item.update({ model: "preserved-external-choice" }); };
  item.deps.nativeContactFs = { mkdir: async () => assert.fail("revision must be rechecked"), symlink: async () => assert.fail("must not publish") };
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("revision_conflict"));
  assert.equal((await item.record()).model, "preserved-external-choice");
  await assert.rejects(lstat(item.local), { code: "ENOENT" });
});

test("concurrent copies of one native-contact request execute only one file action", async context => {
  const item = await fixture(context), request = await item.input(true);
  let actions = 0;
  item.deps.nativeContactFs = { symlink: async (...args) => { actions++; return symlink(...args); } };
  const results = await Promise.all([configureTerminalNativeContact(item.root, request, item.deps), configureTerminalNativeContact(item.root, request, item.deps)]);
  assert.deepEqual(results.map(result => result.duplicate).sort(), [false, true]);
  assert.equal(actions, 1);
});

test("launch reservation waits for the contact lifecycle and cannot reuse its stale window revision", async context => {
  const item = await fixture(context);
  await mkdir(item.local, { recursive: true });
  const request = await item.input(true);
  let release, entered;
  const paused = new Promise(resolve => { release = resolve; });
  const publishing = new Promise(resolve => { entered = resolve; });
  item.deps.nativeContactFs = { symlink: async (...args) => { entered(); await paused; return symlink(...args); } };
  const contactOperation = configureTerminalNativeContact(item.root, request, item.deps);
  contactOperation.catch(() => entered());
  try {
    await publishing;
    const current = await item.record();
    const opening = openTerminal(item.root, { project: item.createInput.project, terminalId: item.id,
      requestId: "stale-concurrent-open", expectedRevision: current.revision }, item.deps).then(() => assert.fail("stale open must be rejected"), error => error);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(item.launches.length, 0);
    release();
    assert.equal((await contactOperation).terminal.nativeContact.enabled, true);
    assert.equal((await opening).code, "revision_conflict");
    const latest = await item.terminal();
    await openTerminal(item.root, { project: item.createInput.project, terminalId: item.id,
      requestId: "explicit-post-contact-open", expectedRevision: latest.revision }, item.deps);
    assert.equal(item.launches.length, 1);
    assert.equal(await realpath(item.local), await realpath(item.shared));
  } finally { release(); await contactOperation.catch(() => {}); }
});

test("a private-home ancestor junction cannot redirect contact writes outside its recorded home", async context => {
  const item = await fixture(context);
  const request = await item.input(true), outside = path.join(item.directory, "outside-homes");
  await mkdir(item.deps.installationRoot, { recursive: true });
  await mkdir(outside);
  await linkDirectory(outside, path.join(item.deps.installationRoot, "homes"));
  await assert.rejects(configureTerminalNativeContact(item.root, request, item.deps), rejectsCode("native_contact_path_conflict"));
  await assert.rejects(lstat(path.join(outside, "terminals", item.id)), { code: "ENOENT" });
});

test("recorded private-home ownership cannot be changed to an arbitrary directory", async context => {
  const item = await fixture(context);
  const request = await item.input(true);
  await item.update({ homeDirectory: path.join(item.directory, "other-home") });
  const current = await item.record();
  await assert.rejects(configureTerminalNativeContact(item.root, { ...request, expectedRevision: current.revision }, item.deps), rejectsCode("native_contact_path_conflict"));
  await assert.rejects(lstat(current.homeDirectory), { code: "ENOENT" });
});

test("replaced empty directories, homes and configured targets invalidate old directory versions", async context => {
  const item = await fixture(context);
  const beforeHome = await item.input(true);
  await mkdir(item.home, { recursive: true });
  await assert.rejects(configureTerminalNativeContact(item.root, beforeHome, item.deps), rejectsCode("native_contact_version_conflict"));
  await mkdir(item.local);
  const beforeDirectory = await item.input(true);
  await rename(item.local, item.local + "-preserved");
  await mkdir(item.local);
  await assert.rejects(configureTerminalNativeContact(item.root, beforeDirectory, item.deps), rejectsCode("native_contact_version_conflict"));
  const beforeTarget = await item.input(true), custom = path.join(item.directory, "another-config");
  await mkdir(path.join(custom, "sessions"), { recursive: true });
  await write(path.join(item.profile, ".cc-switch", "settings.json"), JSON.stringify({ claudeConfigDir: custom }));
  await assert.rejects(configureTerminalNativeContact(item.root, beforeTarget, item.deps), rejectsCode("native_contact_version_conflict"));
  assert.ok(!(await lstat(item.local)).isSymbolicLink());
});
