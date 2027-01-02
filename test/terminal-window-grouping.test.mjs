import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createDashboard } from "../src/dashboard.mjs";
import { openNativeTask } from "../src/native-dispatch.mjs";
import { createTask, getTask, registerAgent } from "../src/workflow.mjs";
import { createTerminal, openTerminal, configureTerminal, listTerminals, linkTerminalDesktop, runOwnedTerminal,
  nativeWindowCommand, nativeWindowFocusCommand, nativeCliCommand } from "../src/terminals.mjs";
import { defaultTerminalTitle, terminalDisplayTitle } from "../src/terminal-titles.mjs";
import { resolveTerminalWindowGroup, selectTerminalWindowGroup, isGroupedTerminalWindow, terminalWindowTarget,
  projectTerminalWindow, nativeTabStartingTitle, nativeTabTitleSequence, NATIVE_TAB_FOCUS_UNAVAILABLE, NATIVE_TAB_FOCUS_NOTICE } from "../src/terminal-window-grouping.mjs";

function resolverFixture() {
  const root = path.resolve("synthetic-grouping-store");
  const project = "grouping-fixture";
  const record = { id: randomUUID(), agentType: "codex", project, runId: randomUUID(), launchTaskId: "parent-task" };
  record.windowKey = `bridge-${record.id}-${record.runId.slice(0, 8)}`;
  const task = { id: record.launchTaskId, project, replyToAgentId: "desktop-controller" };
  const agents = [{ agentId: task.replyToAgentId, project, runtime: "desktop" }];
  const bindings = [];
  const deps = { getTask: async () => structuredClone(task), listAgents: async () => agents,
    listDesktopWake: async () => bindings, inspectDesktopThread: async threadId => ({ threadId }) };
  return { root, record, task, agents, bindings, deps };
}

test("one verified Desktop controller shares a WT target across tasks, runs and CLI types", async () => {
  const fixture = resolverFixture();
  const first = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const second = await resolveTerminalWindowGroup(fixture.root,
    { ...fixture.record, id: randomUUID(), runId: randomUUID(), agentType: "claude" }, fixture.deps);
  assert.deepEqual(first, second);
  assert.match(first.key, /^bridge-desktop-[0-9a-f]{32}$/);
  assert.equal(first.ownerKind, "desktop_agent");
  assert.doesNotMatch(first.key, /desktop-controller/);
});

test("different registered Desktop identities never share a WT target", async () => {
  const fixture = resolverFixture();
  const first = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  fixture.task.replyToAgentId = "another-desktop";
  fixture.agents.push({ agentId: "another-desktop", project: fixture.record.project, runtime: "desktop" });
  const second = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.notEqual(first.key, second.key);
});

test("display titles preserve CJK and emoji while trimming channel suffixes and default names", () => {
  const custom = { agentType: "codex", cwd: "C:\\synthetic\\工作区", title: "  研究 🚀 · CC 频道  ", titleSource: "custom",
    recordedChannel: { name: " CC 频道 " } };
  assert.equal(terminalDisplayTitle(custom), "研究 🚀");
  assert.equal(terminalDisplayTitle({ ...custom, title: "   " }), defaultTerminalTitle(custom));

  const claude = { agentType: "claude", cwd: "C:\\synthetic\\日本語", title: "Claude Code", titleSource: "default",
    recordedChannel: { name: "频道" } };
  assert.equal(terminalDisplayTitle(claude, { title: "  共有 🧪 · 频道  ", titleSource: "custom" }), "共有 🧪");
  assert.equal(defaultTerminalTitle(claude), "Claude Code · 日本語");
});

test("thread UUID casing normalizes to one explicit group key without colliding distinct threads", async () => {
  const fixture = resolverFixture();
  const threadId = randomUUID();
  fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, threadId });
  const upper = await selectTerminalWindowGroup(fixture.root, fixture.record,
    { desktopAgentId: fixture.task.replyToAgentId, expectedThreadId: threadId.toUpperCase() }, fixture.deps);
  const lower = await selectTerminalWindowGroup(fixture.root, fixture.record,
    { desktopAgentId: fixture.task.replyToAgentId, expectedThreadId: threadId.toLowerCase() }, fixture.deps);
  assert.deepEqual(upper, lower);
  assert.equal(upper.ownerId, threadId.toLowerCase());

  const otherThread = randomUUID();
  fixture.agents.push({ agentId: "other-desktop-controller", project: fixture.record.project, runtime: "desktop" });
  fixture.bindings.push({ project: fixture.record.project, agentId: "other-desktop-controller", threadId: otherThread });
  const other = await selectTerminalWindowGroup(fixture.root, fixture.record,
    { desktopAgentId: "other-desktop-controller", expectedThreadId: otherThread }, fixture.deps);
  assert.notEqual(other.key, upper.key);
});
test("the grouping namespace isolates Bridge roots and projects", async () => {
  const fixture = resolverFixture();
  const first = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const anotherRoot = await resolveTerminalWindowGroup(fixture.root + "-other", fixture.record, fixture.deps);
  assert.notEqual(first.key, anotherRoot.key);
  fixture.record.project = fixture.task.project = fixture.agents[0].project = "another-project";
  const anotherProject = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.notEqual(first.key, anotherProject.key);
});

test("a verified controller chat shares a window across projects and directories but not data roots", async () => {
  const fixture = resolverFixture();
  const threadId = randomUUID();
  fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, threadId });
  const linked = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  fixture.record.project = fixture.task.project = fixture.agents[0].project = "another-project";
  fixture.bindings[0].project = fixture.record.project;
  fixture.record.cwd = path.resolve("another-repository", "worktree");
  const anotherProject = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.equal(linked.key, anotherProject.key);
  fixture.record.desktopSource = { threadId: randomUUID() };
  const delegated = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.equal(delegated.key, linked.key);
  const anotherRoot = await resolveTerminalWindowGroup(fixture.root + "-other", fixture.record, fixture.deps);
  assert.notEqual(anotherRoot.key, linked.key);
});

test("manual/AI titles, channel and model changes do not participate in group identity", async () => {
  const fixture = resolverFixture();
  const first = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const second = await resolveTerminalWindowGroup(fixture.root, { ...fixture.record,
    title: "User renamed; another tab", titleSource: "manual", selectedChannelId: "different-channel", model: "different-model" }, fixture.deps);
  assert.equal(first.key, second.key);
});

test("the launching controller owns the group even when another chat supplies context", async () => {
  const fixture = resolverFixture();
  const threadId = randomUUID();
  fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, threadId });
  fixture.record.desktopSource = { threadId: randomUUID(), linkedAt: new Date().toISOString() };
  const group = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.equal(group.ownerKind, "desktop_thread");
  assert.equal(group.ownerId, threadId);
  assert.equal(group.source, "task_reply");
  assert.equal(group.taskId, fixture.task.id);
});

test("a context-only Desktop link cannot identify who created a manual CLI", async () => {
  const fixture = resolverFixture();
  delete fixture.record.launchTaskId;
  fixture.record.desktopSource = { threadId: randomUUID() };
  assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
});

test("a paused formal Desktop binding identifies the controller without enabling wake", async () => {
  const fixture = resolverFixture();
  const threadId = randomUUID();
  fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, threadId, enabled: false });
  const before = structuredClone(fixture.bindings);
  const delegated = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const linked = await resolveTerminalWindowGroup(fixture.root, { ...fixture.record, desktopSource: { threadId } }, fixture.deps);
  assert.equal(delegated.key, linked.key);
  assert.equal(delegated.ownerId, threadId);
  assert.deepEqual(fixture.bindings, before);
});

test("Desktop-looking agent strings are never parsed into a thread or accepted without registration", async () => {
  const fixture = resolverFixture();
  fixture.task.replyToAgentId = `codex-desktop-${randomUUID()}`;
  assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
});

test("external CLI, coordinator workers and unknown runtimes cannot be Desktop owners", async context => {
  for (const runtime of ["external", "cli", undefined]) {
    await context.test(String(runtime), async () => {
      const fixture = resolverFixture();
      fixture.agents[0].runtime = runtime;
      assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
    });
  }
});

function cliOwnerFixture() {
  const fixture = resolverFixture();
  const id = randomUUID(), runId = randomUUID();
  const owner = { id, agentId: `terminal-claude-${id}`, agentType: "claude", project: fixture.record.project, runId,
    windowKey: `bridge-${id}-${runId.slice(0, 8)}` };
  fixture.task.replyToAgentId = owner.agentId;
  fixture.agents.splice(0, fixture.agents.length, { agentId: owner.agentId, project: owner.project, runtime: "external", agentType: "claude" });
  fixture.deps.readTerminalRecord = async (root, project, terminalId) => {
    if (terminalId !== owner.id) throw Object.assign(new Error("synthetic missing record"), { code: "ENOENT" });
    return structuredClone(owner);
  };
  return { ...fixture, owner };
}

test("work delegated by a CLI Link-managed CLI window opens as tabs in that window", async () => {
  const fixture = cliOwnerFixture();
  const group = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.deepEqual(group, { schemaVersion: 1, key: fixture.owner.windowKey, ownerKind: "terminal_agent",
    ownerId: fixture.owner.agentId, source: "task_reply", taskId: "parent-task" });
  const sibling = await resolveTerminalWindowGroup(fixture.root,
    { ...fixture.record, id: randomUUID(), runId: randomUUID(), agentType: "claude" }, fixture.deps);
  assert.equal(sibling.key, group.key);
  const record = { ...fixture.record, nativeWindowGroup: group };
  assert.equal(isGroupedTerminalWindow(record), true);
  assert.equal(terminalWindowTarget(record), fixture.owner.windowKey);
  assert.deepEqual(projectTerminalWindow(record, { state: "running" }),
    { mode: "desktop_tabs", canFocus: false, canGroup: true, code: NATIVE_TAB_FOCUS_UNAVAILABLE, message: NATIVE_TAB_FOCUS_NOTICE,
      group: { ownerKind: "terminal_agent", ownerId: fixture.owner.agentId, source: "task_reply", taskId: "parent-task" } });
  assert.throws(() => nativeWindowFocusCommand(record, { terminalExecutable: "synthetic-wt.exe" }), { code: NATIVE_TAB_FOCUS_UNAVAILABLE });
  // A relaunched owner has a new window; later launches follow it.
  fixture.owner.runId = randomUUID();
  fixture.owner.windowKey = `bridge-${fixture.owner.id}-${fixture.owner.runId.slice(0, 8)}`;
  assert.equal((await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps)).key, fixture.owner.windowKey);
});

test("a CLI owner's own group carries over, so a whole delegation tree shares one window", async () => {
  const fixture = cliOwnerFixture();
  const desktop = resolverFixture();
  const desktopGroup = await resolveTerminalWindowGroup(desktop.root, desktop.record, desktop.deps);
  fixture.owner.nativeWindowGroup = desktopGroup;
  const group = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.equal(group.key, desktopGroup.key);
  assert.equal(group.ownerKind, "terminal_agent");
  assert.equal(group.ownerId, fixture.owner.agentId);
  const grandOwnerWindow = `bridge-${randomUUID()}-${randomUUID().slice(0, 8)}`;
  fixture.owner.nativeWindowGroup = { schemaVersion: 1, key: grandOwnerWindow, ownerKind: "terminal_agent",
    ownerId: `terminal-codex-${randomUUID()}`, source: "task_reply", taskId: "grand-task" };
  assert.equal((await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps)).key, grandOwnerWindow);
  // An owner whose saved group is malformed was launched into its own window.
  fixture.owner.nativeWindowGroup = { schemaVersion: 1, ownerKind: "desktop_agent", ownerId: "desktop-controller", key: "last ; new-tab" };
  assert.equal((await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps)).key, fixture.owner.windowKey);
});

test("CLI owners must be the exact registered, launched, foreground window; otherwise work stays independent", async context => {
  const scenarios = {
    "unregistered owner": fixture => { fixture.agents.length = 0; },
    "registered as a coordinator worker": fixture => { fixture.agents[0].runtime = "cli"; },
    "registered with another CLI type": fixture => { fixture.agents[0].agentType = "codex"; },
    "registered in another project": fixture => { fixture.agents[0].project = "another-project"; },
    "missing owner record": fixture => { fixture.deps.readTerminalRecord = async () => { throw Object.assign(new Error("synthetic missing"), { code: "ENOENT" }); }; },
    "record of another agent": fixture => { fixture.owner.agentId = `terminal-claude-${randomUUID()}`; },
    "record of another project": fixture => { fixture.owner.project = "another-project"; },
    "record of another CLI type": fixture => { fixture.owner.agentType = "codex"; },
    "background owner": fixture => { fixture.owner.kind = "background"; },
    "never launched owner": fixture => { fixture.owner.windowKey = null; },
    "malformed owner window": fixture => { fixture.owner.windowKey = "last ; new-tab"; },
    "self-owned window": fixture => { fixture.record.agentId = fixture.owner.agentId; },
    "non-canonical owner id": fixture => { fixture.task.replyToAgentId = fixture.owner.agentId.toUpperCase(); },
  };
  for (const [name, change] of Object.entries(scenarios)) {
    await context.test(name, async () => {
      const fixture = cliOwnerFixture();
      change(fixture);
      assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
    });
  }
});

test("malformed CLI owner groups cannot redirect a launch", () => {
  const fixture = cliOwnerFixture();
  for (const nativeWindowGroup of [
    { schemaVersion: 1, ownerKind: "terminal_agent", ownerId: fixture.owner.agentId, key: "last ; new-tab" },
    { schemaVersion: 1, ownerKind: "terminal_agent", ownerId: "desktop-controller", key: fixture.owner.windowKey },
    { schemaVersion: 2, ownerKind: "terminal_agent", ownerId: fixture.owner.agentId, key: fixture.owner.windowKey },
  ]) {
    const record = { ...fixture.record, nativeWindowGroup };
    assert.equal(isGroupedTerminalWindow(record), false);
    assert.equal(terminalWindowTarget(record), fixture.record.windowKey);
  }
});

test("missing task, missing replyTo, mismatched project and unreadable registration fall back independently", async context => {
  for (const scenario of ["missing task", "missing replyTo", "wrong project", "unreadable agents", "unreadable wake"]) {
    await context.test(scenario, async () => {
      const fixture = resolverFixture();
      if (scenario === "missing task") fixture.deps.getTask = async () => null;
      if (scenario === "missing replyTo") delete fixture.task.replyToAgentId;
      if (scenario === "wrong project") fixture.task.project = "different-project";
      if (scenario === "unreadable agents") fixture.deps.listAgents = async () => { throw new Error("synthetic read denied"); };
      if (scenario === "unreadable wake") fixture.deps.listDesktopWake = async () => { throw new Error("synthetic read denied"); };
      assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
    });
  }
});

test("unreadable or malformed context sources do not disrupt the verified launching controller", async context => {
  for (const scenario of ["unreadable", "mismatched", "invalid"]) {
    await context.test(scenario, async () => {
      const fixture = resolverFixture();
      const original = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
      fixture.record.desktopSource = { threadId: randomUUID() };
      if (scenario === "unreadable") fixture.deps.inspectDesktopThread = async () => { throw new Error("synthetic unavailable"); };
      if (scenario === "mismatched") fixture.deps.inspectDesktopThread = async () => ({ threadId: randomUUID() });
      if (scenario === "invalid") fixture.record.desktopSource.threadId = "not-a-thread";
      assert.deepEqual(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), original);
    });
  }
});

test("ambiguous or malformed formal Desktop mappings cannot authorize a group", async context => {
  for (const scenario of ["ambiguous", "malformed"]) {
    await context.test(scenario, async () => {
      const fixture = resolverFixture();
      fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId,
        threadId: scenario === "malformed" ? "invalid" : randomUUID() });
      if (scenario === "ambiguous") fixture.bindings.push({ ...fixture.bindings[0], threadId: randomUUID() });
      assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
    });
  }
});

test("unselected historical Desktop links are not an implicit current binding", async () => {
  const fixture = resolverFixture();
  fixture.record.desktopSources = [{ threadId: randomUUID() }];
  delete fixture.record.launchTaskId;
  assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
});

test("a saved creator group survives changed reply routing, registration and deleted task records", async () => {
  const fixture = resolverFixture();
  const threadId = randomUUID();
  fixture.bindings.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, threadId });
  fixture.record.nativeWindowGroup = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const original = structuredClone(fixture.record.nativeWindowGroup);
  fixture.task.replyToAgentId = "another-controller";
  fixture.agents.push({ project: fixture.record.project, agentId: "another-controller", runtime: "desktop" });
  fixture.bindings[0].threadId = randomUUID();
  assert.deepEqual(await resolveTerminalWindowGroup(fixture.root, fixture.record,
    { ...fixture.deps, taskId: "later-task" }), original);
  delete fixture.record.launchTaskId;
  fixture.deps.getTask = async () => null;
  fixture.agents.length = 0;
  fixture.bindings.length = 0;
  assert.deepEqual(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), original);
});

test("saved Desktop groups still require their original namespace and task-creator provenance", async context => {
  for (const scenario of ["another root", "another unbound project", "context source", "missing task id", "malformed key", "old schema"]) {
    await context.test(scenario, async () => {
      const fixture = resolverFixture();
      fixture.record.nativeWindowGroup = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
      delete fixture.record.launchTaskId;
      fixture.deps.getTask = async () => null;
      if (scenario === "another root") fixture.root += "-other";
      if (scenario === "another unbound project") fixture.record.project = "other-project";
      if (scenario === "context source") fixture.record.nativeWindowGroup.source = "desktop_source";
      if (scenario === "missing task id") delete fixture.record.nativeWindowGroup.taskId;
      if (scenario === "malformed key") fixture.record.nativeWindowGroup.key = `bridge-desktop-${"0".repeat(32)}`;
      if (scenario === "old schema") fixture.record.nativeWindowGroup.schemaVersion = 0;
      assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
    });
  }
});

test("a saved CLI creator survives task reassignment and follows only that controller's current window", async () => {
  const fixture = cliOwnerFixture();
  fixture.record.nativeWindowGroup = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  fixture.task.replyToAgentId = "another-controller";
  fixture.agents.push({ project: fixture.record.project, agentId: fixture.task.replyToAgentId, runtime: "desktop" });
  fixture.deps.getTask = async () => null;
  fixture.owner.runId = randomUUID();
  fixture.owner.windowKey = `bridge-${fixture.owner.id}-${fixture.owner.runId.slice(0, 8)}`;
  const group = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.equal(group.ownerId, fixture.owner.agentId);
  assert.equal(group.key, fixture.owner.windowKey);
  fixture.owner.project = "other-project";
  assert.equal(await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps), null);
});

test("background tasks and Desktop clients cannot become native terminal tab members", async () => {
  const fixture = resolverFixture();
  const group = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  for (const record of [{ ...fixture.record, kind: "background" }, { ...fixture.record, agentType: "desktop" }]) {
    assert.equal(await resolveTerminalWindowGroup(fixture.root, record, fixture.deps), null);
    assert.equal(isGroupedTerminalWindow({ ...record, nativeWindowGroup: group }), false);
  }
  assert.deepEqual(projectTerminalWindow({ kind: "background" }, { state: "running" }),
    { mode: "background", canFocus: false, code: "focus_unavailable", message: null });
});

test("the public native-window projection exposes provenance without private launch keys", async () => {
  const fixture = resolverFixture();
  fixture.record.nativeWindowGroup = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  const projected = projectTerminalWindow(fixture.record, { state: "running" });
  assert.deepEqual(projected, { mode: "desktop_tabs", canFocus: false, canGroup: true, code: NATIVE_TAB_FOCUS_UNAVAILABLE, message: NATIVE_TAB_FOCUS_NOTICE,
    group: { ownerKind: "desktop_agent", ownerId: "desktop-controller", source: "task_reply", taskId: "parent-task" } });
  assert.deepEqual(Object.keys(projected).sort(), ["canFocus", "canGroup", "code", "group", "message", "mode"]);
  assert.equal(terminalWindowTarget(fixture.record), fixture.record.nativeWindowGroup.key);
  assert.doesNotMatch(JSON.stringify(projected), /bridge-desktop|windowKey|schemaVersion/);
});

test("legacy records retain independent launch targets and malformed group keys cannot redirect a launch", () => {
  const fixture = resolverFixture();
  assert.equal(terminalWindowTarget(fixture.record), fixture.record.windowKey);
  assert.deepEqual(projectTerminalWindow(fixture.record, { state: "running" }), { mode: "independent", canFocus: true, canGroup: true, code: null, message: null });
  const record = { ...fixture.record, nativeWindowGroup: { schemaVersion: 1, ownerKind: "desktop_agent",
    ownerId: "desktop-controller", key: "last ; new-tab" } };
  assert.equal(terminalWindowTarget(record), fixture.record.windowKey);
  assert.throws(() => nativeWindowFocusCommand(record, { powershellExecutable: "synthetic-powershell.exe" }),
    { code: "focus_unavailable" }, "an independent launch must register its runner before it can be shown");
});

test("the native focus-command builder refuses group targets instead of guessing tab zero", async () => {
  const fixture = resolverFixture();
  fixture.record.nativeWindowGroup = await resolveTerminalWindowGroup(fixture.root, fixture.record, fixture.deps);
  assert.throws(() => nativeWindowFocusCommand(fixture.record, { terminalExecutable: "synthetic-wt.exe" }),
    { code: NATIVE_TAB_FOCUS_UNAVAILABLE });
});

async function terminalFixture(context) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-window-grouping-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "store"), cwd = path.join(directory, "cwd"), project = "grouping-fixture";
  await mkdir(cwd, { recursive: true });
  const tasks = new Map(), agents = [], bindings = [], alive = new Set(), launches = [], focuses = [], statuses = [];
  const channel = { id: "codex-fixture", agentType: "codex", name: "Fixture channel", model: "fixture-model",
    protocol: "responses", host: "fixture.invalid" };
  const deps = { installationRoot: path.join(directory, "installation"), baseEnv: { USERPROFILE: path.join(directory, "profile") },
    now: () => Date.parse("2026-10-28T00:00:00Z"), listChannels: async () => [channel], isAlive: pid => alive.has(pid),
    getTask: async (store, owningProject, taskId) => structuredClone(tasks.get(taskId)),
    listTasks: async () => [...tasks.values()].map(task => structuredClone(task)), listAgents: async () => agents,
    listDesktopWake: async () => bindings, inspectDesktopThread: async threadId => ({ threadId, title: "Synthetic Desktop" }),
    launch: async record => { launches.push(structuredClone(record)); return { accepted: true }; },
    focus: async record => { focuses.push(record.id); return { focused: true }; },
    readProcessStartTimes: async () => [], registerAgent: async () => {}, heartbeatAgent: async () => {},
    setAgentStatus: async (store, input) => statuses.push(input), trustApprovalHooks: async () => {},
    announce: () => {}, heartbeatMs: 60000, codexQueueAvailable: false,
    prepareChannel: async ({ homeDirectory }) => { await mkdir(homeDirectory, { recursive: true });
      return { channel, executable: "synthetic-cli.exe", env: {}, sandboxMode: "danger-full-access", approvalPolicy: "never" }; } };
  const recordPath = terminalId => path.join(root, ".runtime", "terminals", project, terminalId + ".json");
  const readRecord = async terminalId => JSON.parse(await readFile(recordPath(terminalId), "utf8"));
  const changeRecord = async (terminalId, changes) => {
    const record = { ...await readRecord(terminalId), ...changes };
    await writeFile(recordPath(terminalId), JSON.stringify(record));
    return record;
  };
  const create = async ({ owner = "desktop-controller", title = "Friendly CLI", requestId = randomUUID(), withTask = true } = {}) => {
    const taskId = "task-" + randomUUID();
    if (withTask) {
      tasks.set(taskId, { id: taskId, project, replyToAgentId: owner, cwd, kind: "research", status: "pending", attempts: 0, maxAttempts: 1, revision: 1 });
      if (owner && !agents.some(agent => agent.agentId === owner)) agents.push({ agentId: owner, project, runtime: "desktop" });
    }
    const input = { project, requestId, agentType: "codex", channelId: channel.id, title, cwd,
      recover: false, autoReceive: false, ...(withTask ? { taskId } : {}) };
    const created = await createTerminal(root, input, deps);
    return { ...created, input, taskId };
  };
  const current = async terminalId => (await listTerminals(root, project, deps)).terminals.find(terminal => terminal.id === terminalId);
  return { directory, root, cwd, project, channel, tasks, agents, bindings, alive, launches, focuses, statuses, deps,
    create, recordPath, readRecord, changeRecord, current };
}

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function startSynthetic(fixture, terminal, runnerPid, cliPid) {
  const ready = deferred(), close = deferred();
  fixture.alive.add(runnerPid);
  const running = runOwnedTerminal(fixture.root, { project: fixture.project, terminalId: terminal.id, runId: terminal.runId }, {
    ...fixture.deps, pid: runnerPid, pollMs: 0,
    runCli: async options => {
      fixture.alive.add(cliPid);
      await options.onSpawn(cliPid);
      ready.resolve();
      await close.promise;
      fixture.alive.delete(cliPid);
      options.onExit?.();
      return { exitCode: 0, signal: null };
    },
  });
  running.catch(() => { ready.resolve(); });
  await ready.promise;
  return { running, finish: async () => { close.resolve(); await running; fixture.alive.delete(runnerPid); } };
}

test("native launches group the same Desktop without changing terminal, run, task or friendly title identities", async context => {
  const fixture = await terminalFixture(context);
  const first = await fixture.create({ title: "Friendly; user title" });
  const second = await fixture.create({ title: "Another friendly title" });
  const other = await fixture.create({ owner: "another-desktop" });
  const independent = await fixture.create({ withTask: false });
  const commands = fixture.launches.map(record => nativeWindowCommand(record,
    { terminalExecutable: "synthetic-wt.exe", nodeExecutable: "synthetic-node.exe" }));
  assert.equal(commands[0].args[1], commands[1].args[1]);
  assert.notEqual(commands[0].args[1], commands[2].args[1]);
  assert.equal(commands[3].args[1], fixture.launches[3].windowKey);
  assert.notEqual(fixture.launches[0].windowKey, fixture.launches[1].windowKey);
  assert.notEqual(first.terminal.id, second.terminal.id);
  assert.notEqual(first.terminal.runId, second.terminal.runId);
  assert.equal(commands[0].args[commands[0].args.indexOf("--title") + 1], nativeTabStartingTitle(fixture.launches[0]));
  assert.equal((await fixture.readRecord(first.terminal.id)).title, "Friendly; user title");
  for (const [index, created] of [first, second, other, independent].entries()) {
    assert.equal(commands[index].args[commands[index].args.indexOf("--terminal-id") + 1], created.terminal.id);
    assert.equal(commands[index].args[commands[index].args.indexOf("--run-id") + 1], created.terminal.runId);
  }
  assert.equal(first.terminal.nativeWindow.mode, "desktop_tabs");
  assert.equal(independent.terminal.nativeWindow.mode, "independent");
  assert.ok([...fixture.tasks.values()].every(task => task.status === "pending" && task.attempts === 0 && task.maxAttempts === 1));
});

test("the real native dispatch and registry group Desktop work without claiming or spending either task", async context => {
  const fixture = await terminalFixture(context);
  const desktopAgentId = "real-fixture-desktop";
  await registerAgent(fixture.root, { project: fixture.project, agentId: desktopAgentId, agentType: "codex", runtime: "desktop" });
  const deps = { ...fixture.deps, getTask: undefined, listAgents: undefined, listDesktopWake: undefined };
  for (const taskId of ["native-group-one", "native-group-two"]) {
    const task = await createTask(fixture.root, { project: fixture.project, taskId, title: "Synthetic dispatched task",
      goal: "Verify only synthetic grouping", kind: "coordination", cwd: fixture.cwd, replyToAgentId: desktopAgentId, maxAttempts: 1 });
    const result = await openNativeTask(fixture.root, { project: fixture.project, taskId: task.id, agentType: "codex",
      cwd: fixture.cwd,
      channelId: fixture.channel.id, model: "fixture-model", effort: "xhigh", approvalPolicy: "never", sandbox: "danger-full-access",
      recover: false }, deps);
    assert.equal(result.terminal.nativeWindow.mode, "desktop_tabs");
    const current = await getTask(fixture.root, fixture.project, task.id);
    assert.equal(current.status, "pending");
    assert.equal(current.attempts, 0);
    assert.equal(current.maxAttempts, 1);
    assert.equal(current.assignedAgentId, null);
    assert.equal(current.replyToAgentId, desktopAgentId);
    assert.equal(current.targetAgentId, result.terminal.agentId);
  }
  assert.equal(fixture.launches.length, 2);
  assert.equal(terminalWindowTarget(fixture.launches[0]), terminalWindowTarget(fixture.launches[1]));
});

test("the real native dispatch opens a CLI controller's delegated work as tabs in the controller's own window", async context => {
  const fixture = await terminalFixture(context);
  const controller = await fixture.create({ withTask: false, title: "CLI controller" });
  const ownerRecord = await fixture.readRecord(controller.terminal.id);
  assert.match(ownerRecord.windowKey, /^bridge-[0-9a-f-]{36}-[0-9a-f]{8}$/);
  await registerAgent(fixture.root, { project: fixture.project, agentId: ownerRecord.agentId, agentType: "codex", runtime: "external" });
  const deps = { ...fixture.deps, getTask: undefined, listAgents: undefined, listDesktopWake: undefined };
  const workers = [];
  for (const taskId of ["cli-owner-one", "cli-owner-two"]) {
    const task = await createTask(fixture.root, { project: fixture.project, taskId, title: "Synthetic delegated task",
      goal: "Verify only synthetic grouping", kind: "coordination", cwd: fixture.cwd, replyToAgentId: ownerRecord.agentId, maxAttempts: 1 });
    const result = await openNativeTask(fixture.root, { project: fixture.project, taskId: task.id, agentType: "codex",
      cwd: fixture.cwd, channelId: fixture.channel.id, model: "fixture-model", effort: "xhigh", approvalPolicy: "never",
      sandbox: "danger-full-access", recover: false }, deps);
    assert.equal(result.terminal.nativeWindow.mode, "desktop_tabs");
    const current = await getTask(fixture.root, fixture.project, task.id);
    assert.equal(current.status, "pending");
    assert.equal(current.attempts, 0);
    assert.equal(current.replyToAgentId, ownerRecord.agentId);
    workers.push(result.terminal.id);
  }
  const launched = fixture.launches.filter(record => workers.includes(record.id));
  assert.equal(launched.length, 2);
  for (const record of launched) {
    assert.equal(nativeWindowCommand(record, { terminalExecutable: "synthetic-wt.exe", nodeExecutable: "synthetic-node.exe" }).args[1],
      ownerRecord.windowKey);
    assert.notEqual(record.windowKey, ownerRecord.windowKey);
    assert.equal(record.nativeWindowGroup.ownerKind, "terminal_agent");
  }
  const owner = await fixture.readRecord(controller.terminal.id);
  assert.equal(owner.windowKey, ownerRecord.windowKey);
  assert.equal(owner.nativeWindowGroup, undefined);
});

test("legacy grouped focus stays unavailable through unknown order, neighbor exits, renames and manual window moves", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const original = await fixture.changeRecord(created.terminal.id, { nativeTabIdentity: null, status: "running", runnerPid: 600001, cliPid: 600002,
    lastHeartbeatAt: new Date(fixture.deps.now()).toISOString() });
  fixture.alive.add(600001); fixture.alive.add(600002);
  const snapshots = [null, { index: 3 }, { index: 2, neighborClosed: true }, { title: "Manual new title" },
    { title: "AI new title", titleSource: "ai" }, { window: "user-moved-window", index: 0 }];
  for (const [index, snapshot] of snapshots.entries()) {
    const current = await fixture.current(created.terminal.id);
    await fixture.changeRecord(current.id, { nativeTabSnapshot: snapshot, ...(snapshot?.title ? { title: snapshot.title } : {}) });
    const input = { project: fixture.project, terminalId: current.id, expectedRevision: current.revision, requestId: `safe-focus-${index}` };
    const result = await openTerminal(fixture.root, input, fixture.deps);
    assert.equal(result.action, "attention_required");
    assert.equal(result.terminal.nativeWindow.canFocus, false);
    assert.equal(result.terminal.nativeWindow.code, NATIVE_TAB_FOCUS_UNAVAILABLE);
    assert.equal((await openTerminal(fixture.root, input, fixture.deps)).duplicate, true);
    assert.equal(fixture.focuses.length, 0);
    assert.equal(fixture.launches.length, 1);
    const record = await fixture.readRecord(current.id);
    assert.equal(record.requests.at(-1).code, NATIVE_TAB_FOCUS_UNAVAILABLE);
    assert.equal(record.requests.at(-1).action, "attention_required");
  }
  const after = await fixture.readRecord(original.id);
  for (const field of ["id", "agentId", "runId", "windowKey", "nativeSessionId", "homeDirectory", "status"])
    assert.equal(after[field], original[field]);
  assert.deepEqual(after.nativeWindowGroup, original.nativeWindowGroup);
});

test("new grouped runs use the exact focus helper and a stopped relaunch replaces the tab identity", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const original = await fixture.changeRecord(created.terminal.id, { status: "running", runnerPid: 600021, cliPid: 600022,
    lastHeartbeatAt: new Date(fixture.deps.now()).toISOString() });
  fixture.alive.add(600021); fixture.alive.add(600022);
  assert.equal(original.nativeTabIdentity.runId, original.runId);
  const input = { project: fixture.project, terminalId: original.id, expectedRevision: original.revision, requestId: "select-current-tab" };
  const focused = await openTerminal(fixture.root, input, fixture.deps);
  assert.equal(focused.action, "focused");
  assert.equal(focused.terminal.nativeWindow.canFocus, true);
  assert.equal(focused.terminal.nativeWindow.code, null);
  assert.deepEqual(fixture.focuses, [original.id]);
  assert.equal((await openTerminal(fixture.root, input, fixture.deps)).duplicate, true);
  assert.equal(fixture.focuses.length, 1);
  assert.equal(fixture.launches.length, 1);
  fixture.alive.clear();
  const stopped = await fixture.changeRecord(original.id, { status: "exited" });
  await openTerminal(fixture.root, { project: fixture.project, terminalId: original.id, expectedRevision: stopped.revision, requestId: "new-tab-run" }, fixture.deps);
  const after = await fixture.readRecord(original.id);
  assert.notEqual(after.runId, original.runId);
  assert.equal(after.nativeTabIdentity.runId, after.runId);
  assert.notEqual(nativeTabStartingTitle(after), nativeTabStartingTitle(original));
});

test("native markers bind only the saved run and visible title escapes cannot become terminal commands", () => {
  const { record } = resolverFixture();
  record.nativeTabIdentity = { schemaVersion: 1, runId: record.runId };
  record.title = "Friendly\x07\x1b]52;clipboard\nname";
  assert.equal(nativeTabStartingTitle(record), `CLI Link run ${record.runId}`);
  assert.equal(nativeTabTitleSequence(record), "\x1b]0;Friendly  ]52;clipboard name\x07");
  for (const nativeTabIdentity of [undefined, {}, { schemaVersion: 2, runId: record.runId }, { schemaVersion: 1, runId: randomUUID() }]) {
    assert.equal(nativeTabStartingTitle({ ...record, nativeTabIdentity }), null);
    assert.equal(nativeTabTitleSequence({ ...record, nativeTabIdentity }), "");
  }
});

test("the owned runner sets its friendly title before starting a native child", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const events = [];
  const running = await runOwnedTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id, runId: created.terminal.runId }, {
    ...fixture.deps, pid: 600051, writeNativeTitle: value => events.push({ type: "title", value }),
    runCli: async options => {
      events.push({ type: "spawn" });
      assert.ok(options.args.includes("tui.terminal_title=[]"), "Codex cannot replace the managed name with its working directory");
      await options.onSpawn(600052); options.onExit?.(); return { exitCode: 0, signal: null };
    },
  });
  assert.equal(events[0].type, "title");
  assert.equal(events[0].value, `\x1b]0;${created.terminal.title}\x07`);
  assert.deepEqual(events.map(event => event.type), ["title", "spawn"]);
  assert.equal((await fixture.readRecord(created.terminal.id)).status, "exited");
});

test("live legacy windows keep their existing focus semantics and are grouped only on their next stopped launch", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create({ withTask: false });
  const source = await fixture.create();
  await fixture.changeRecord(created.terminal.id, { status: "running", runnerPid: 600011, cliPid: 600012, launchTaskId: source.taskId,
    lastHeartbeatAt: new Date(fixture.deps.now()).toISOString() });
  fixture.alive.add(600011); fixture.alive.add(600012);
  const current = await fixture.current(created.terminal.id);
  const focused = await openTerminal(fixture.root, { project: fixture.project, terminalId: current.id,
    expectedRevision: current.revision, requestId: "legacy-focus" }, fixture.deps);
  assert.equal(focused.action, "focused");
  assert.equal(focused.terminal.nativeWindow.mode, "independent");
  assert.equal((await fixture.readRecord(current.id)).nativeWindowGroup, undefined);
  fixture.alive.clear();
  const stopped = await fixture.changeRecord(current.id, { status: "exited" });
  const reopened = await openTerminal(fixture.root, { project: fixture.project, terminalId: current.id,
    expectedRevision: stopped.revision, requestId: "legacy-reopen" }, fixture.deps);
  assert.equal(reopened.action, "launched");
  assert.equal(reopened.terminal.nativeWindow.mode, "desktop_tabs");
  assert.equal(reopened.terminal.id, current.id);
  assert.equal(reopened.terminal.agentId, current.agentId);
  assert.notEqual(reopened.terminal.runId, current.runId);
  assert.equal(fixture.focuses.length, 1);
});

test("adding and removing another chat's context preserves the launching controller across reopens", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const before = await fixture.readRecord(created.terminal.id);
  const threadId = randomUUID();
  const linked = await linkTerminalDesktop(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: before.revision, requestId: "link-desktop", action: "link", threadId }, fixture.deps);
  assert.deepEqual((await fixture.readRecord(before.id)).nativeWindowGroup, before.nativeWindowGroup);
  assert.equal(fixture.launches.length, 1);
  const stopped = await fixture.changeRecord(before.id, { status: "exited" });
  const reopened = await openTerminal(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: stopped.revision, requestId: "new-bound-run" }, fixture.deps);
  const bound = await fixture.readRecord(before.id);
  assert.deepEqual(bound.nativeWindowGroup, before.nativeWindowGroup);
  assert.equal(bound.desktopSource.threadId, threadId);
  assert.equal(bound.title, before.title);
  assert.equal(linked.terminal.runId, before.runId);
  const removed = await linkTerminalDesktop(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: reopened.terminal.revision, requestId: "remove-desktop", action: "remove", threadId }, fixture.deps);
  await fixture.changeRecord(before.id, { status: "exited" });
  const unlinked = await openTerminal(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: removed.terminal.revision, requestId: "reopen-unbound" }, fixture.deps);
  assert.equal(unlinked.terminal.nativeWindow.mode, "desktop_tabs");
  assert.deepEqual((await fixture.readRecord(before.id)).nativeWindowGroup, before.nativeWindowGroup);
});

test("task reassignment and removal preserve the saved creator across real stopped reopens", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const original = await fixture.readRecord(created.terminal.id);
  fixture.tasks.get(created.taskId).replyToAgentId = "another-controller";
  fixture.agents.push({ project: fixture.project, agentId: "another-controller", runtime: "desktop" });
  let stopped = await fixture.changeRecord(original.id, { status: "exited" });
  const reassigned = await openTerminal(fixture.root, { project: fixture.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "reassigned-reopen" }, fixture.deps);
  assert.equal(reassigned.terminal.nativeWindow.mode, "desktop_tabs");
  assert.deepEqual((await fixture.readRecord(original.id)).nativeWindowGroup, original.nativeWindowGroup);
  fixture.tasks.delete(created.taskId);
  fixture.agents.length = 0;
  stopped = await fixture.changeRecord(original.id, { status: "exited" });
  const reopened = await openTerminal(fixture.root, { project: fixture.project, terminalId: stopped.id,
    expectedRevision: stopped.revision, requestId: "orphan-reopen" }, fixture.deps);
  const record = await fixture.readRecord(stopped.id);
  assert.equal(reopened.terminal.nativeWindow.mode, "desktop_tabs");
  assert.deepEqual(record.nativeWindowGroup, original.nativeWindowGroup);
  assert.equal(terminalWindowTarget(record), original.nativeWindowGroup.key);
  assert.equal(record.id, original.id);
  assert.equal(record.agentId, original.agentId);
  assert.notEqual(record.runId, original.runId);
});

async function writeSavedSession(fixture, terminalId, sessionId) {
  const record = await fixture.readRecord(terminalId);
  const folder = path.join(record.homeDirectory, "sessions", "2026", "10", "28");
  await mkdir(folder, { recursive: true });
  const file = path.join(folder, `rollout-${sessionId}.jsonl`);
  await writeFile(file, JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd: fixture.cwd } }) + "\n"
    + JSON.stringify({ type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "Synthetic saved conversation" }] } }) + "\n");
  return file;
}

test("a stopped session resume keeps its group, transcript and session while assigning a new run", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const sessionId = randomUUID(), sessionFile = await writeSavedSession(fixture, created.terminal.id, sessionId);
  const bytes = await readFile(sessionFile);
  const before = await fixture.readRecord(created.terminal.id);
  const stopped = await fixture.changeRecord(before.id, { status: "exited", nativeSessionId: sessionId,
    history: [...before.history, { event: "cli_started", runId: before.runId }] });
  const input = { project: fixture.project, terminalId: before.id, expectedRevision: stopped.revision, requestId: "resume-saved" };
  const resumed = await openTerminal(fixture.root, input, fixture.deps);
  const after = await fixture.readRecord(before.id);
  assert.equal(resumed.action, "launched");
  assert.equal(after.nativeSessionId, sessionId);
  assert.notEqual(after.runId, before.runId);
  assert.equal(after.nativeWindowGroup.key, before.nativeWindowGroup.key);
  assert.equal(after.nativeWindowGroup.taskId, created.taskId);
  assert.deepEqual(await readFile(sessionFile), bytes);
  const command = nativeCliCommand({ ...after, root: fixture.root }, { executable: "synthetic-cli.exe", env: {}, channel: fixture.channel });
  assert.ok(command.args.includes("resume"));
  assert.ok(command.args.includes(sessionId));
  assert.equal((await openTerminal(fixture.root, input, fixture.deps)).duplicate, true);
  assert.equal(fixture.launches.length, 2);
});

test("explicit grouping preserves a running session, focus, task and attempt, and applies on its next resume", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const sessionId = randomUUID(), threadId = randomUUID();
  const file = await writeSavedSession(fixture, created.terminal.id, sessionId), bytes = await readFile(file);
  const original = await fixture.readRecord(created.terminal.id);
  const before = await fixture.changeRecord(original.id, { status: "running", nativeSessionId: sessionId,
    runnerPid: 600081, cliPid: 600082, lastHeartbeatAt: new Date(fixture.deps.now()).toISOString(),
    history: [...original.history, { event: "runner_started", runId: original.runId, runnerPid: 600081, at: new Date(fixture.deps.now()).toISOString() },
      { event: "cli_started", runId: original.runId }] });
  fixture.alive.add(600081); fixture.alive.add(600082);
  fixture.agents.push({ agentId: "new-controller", project: fixture.project, runtime: "desktop" });
  fixture.bindings.push({ agentId: "new-controller", project: fixture.project, threadId });
  const task = fixture.tasks.get(created.taskId);
  Object.assign(task, { status: "in_progress", attempts: 1, maxAttempts: 1, targetAgentId: before.agentId,
    assignedAgentId: before.agentId, execution: { runtime: "external", agentId: before.agentId, attempt: 1 },
    run: { terminalId: before.id, runId: before.runId, runnerPid: before.runnerPid, workerPid: before.cliPid },
    checkpoint: { summary: "Keep completed work", attempt: 1 } });
  const taskBefore = structuredClone(task);
  const input = { project: fixture.project, terminalId: before.id, expectedRevision: before.revision, requestId: "select-new-group",
    windowGroup: { desktopAgentId: "new-controller", expectedThreadId: threadId } };
  const saved = await configureTerminal(fixture.root, input, fixture.deps);
  assert.equal(saved.action, "window_group_configured");
  assert.deepEqual(saved.terminal.nativeWindow.groupPreference, { desktopAgentId: "new-controller", threadId, pending: true });
  const after = await fixture.readRecord(before.id);
  for (const field of ["runId", "nativeSessionId", "runnerPid", "cliPid", "windowKey", "selectedChannelId", "model", "recover", "autoReceive"])
    assert.equal(after[field], before[field], field);
  assert.deepEqual(after.nativeWindowGroup, before.nativeWindowGroup);
  assert.deepEqual(after.nativeTabIdentity, before.nativeTabIdentity);
  assert.deepEqual(task, taskBefore);
  assert.deepEqual(nativeWindowFocusCommand(after, { powershellExecutable: "fixture.exe" }), nativeWindowFocusCommand(before, { powershellExecutable: "fixture.exe" }));
  const focused = await openTerminal(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: saved.terminal.revision, requestId: "focus-before-regroup" }, fixture.deps);
  assert.equal(focused.action, "focused");
  assert.equal(fixture.launches.length, 1);
  fixture.bindings.length = 0;
  assert.equal((await configureTerminal(fixture.root, input, fixture.deps)).duplicate, true);
  await assert.rejects(configureTerminal(fixture.root, { ...input, windowGroup: { ...input.windowGroup, expectedThreadId: randomUUID() } }, fixture.deps), { code: "request_conflict" });
  fixture.alive.clear();
  const stopped = await fixture.changeRecord(before.id, { status: "exited" });
  const resumed = await openTerminal(fixture.root, { project: fixture.project, terminalId: before.id,
    expectedRevision: stopped.revision, requestId: "resume-explicit-group" }, fixture.deps);
  assert.equal(resumed.action, "launched");
  const reopened = await fixture.readRecord(before.id);
  assert.equal(reopened.nativeWindowGroup.key, after.windowGroupPreference.key);
  assert.equal(reopened.nativeWindowGroup.ownerId, threadId);
  assert.equal(reopened.nativeSessionId, sessionId);
  assert.notEqual(reopened.runId, before.runId);
  assert.equal(resumed.terminal.nativeWindow.groupPreference.pending, false);
  assert.deepEqual(task, taskBefore);
  assert.deepEqual(await readFile(file), bytes);
});

test("explicit grouping rejects stale or ambiguous Desktop choices and unsupported windows before saving", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create(), threadId = randomUUID();
  const before = await readFile(fixture.recordPath(created.terminal.id));
  const input = { project: fixture.project, terminalId: created.terminal.id, expectedRevision: created.terminal.revision,
    requestId: "choose-group", windowGroup: { desktopAgentId: "desktop-controller", expectedThreadId: threadId } };
  for (const binding of [null, { threadId: randomUUID() }, { threadId, deleted: true }, { threadId, project: "other-project" }]) {
    fixture.bindings.splice(0, fixture.bindings.length, ...(binding ? [{ project: fixture.project, agentId: "desktop-controller", ...binding }] : []));
    await assert.rejects(configureTerminal(fixture.root, input, fixture.deps), { code: "window_group_unavailable" });
    assert.deepEqual(await readFile(fixture.recordPath(created.terminal.id)), before);
  }
  const binding = { threadId, agentId: "desktop-controller", project: fixture.project };
  fixture.bindings.splice(0, fixture.bindings.length, binding, binding);
  await assert.rejects(configureTerminal(fixture.root, input, fixture.deps), { code: "window_group_unavailable" });
  fixture.bindings.pop();
  for (const extra of [{ channelId: fixture.channel.id }, { recover: false }, { applyToRunning: true }])
    await assert.rejects(configureTerminal(fixture.root, { ...input, ...extra }, fixture.deps), { code: "invalid_request" });
  const record = await fixture.readRecord(created.terminal.id);
  for (const change of [{ kind: "background" }, { agentType: "antigravity" }])
    await assert.rejects(selectTerminalWindowGroup(fixture.root, { ...record, ...change }, input.windowGroup, fixture.deps), { code: "window_group_unavailable" });
  for (const selection of [null, [], { ...input.windowGroup, key: "raw-key" }, { ...input.windowGroup, expectedThreadId: [threadId] }])
    await assert.rejects(selectTerminalWindowGroup(fixture.root, record, selection, fixture.deps), { code: "window_group_unavailable" });
  fixture.agents[0].runtime = "external";
  await assert.rejects(configureTerminal(fixture.root, input, fixture.deps), { code: "window_group_unavailable" });
  assert.deepEqual(await readFile(fixture.recordPath(created.terminal.id)), before);
});

test("three explicitly grouped windows reopen in the same stable group in either order", async context => {
  const fixture = await terminalFixture(context);
  const threadId = randomUUID();
  fixture.agents.push({ agentId: "selected-controller", runtime: "desktop", project: fixture.project });
  fixture.bindings.push({ agentId: "selected-controller", project: fixture.project, threadId });
  const ids = [];
  for (const owner of ["old-deputy", "main-controller", "other-controller"]) {
    const created = await fixture.create({ owner });
    await configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
      expectedRevision: created.terminal.revision, requestId: "group-" + owner,
      windowGroup: { desktopAgentId: "selected-controller", expectedThreadId: threadId } }, fixture.deps);
    ids.push(created.terminal.id);
  }
  const keys = [];
  for (const order of [ids, [...ids].reverse()]) for (const id of order) {
    const stopped = await fixture.changeRecord(id, { status: "exited" });
    await openTerminal(fixture.root, { project: fixture.project, terminalId: id,
      expectedRevision: stopped.revision, requestId: randomUUID() }, fixture.deps);
    keys.push((await fixture.readRecord(id)).nativeWindowGroup.key);
  }
  assert.equal(new Set(keys).size, 1);
});

test("explicit fresh-session recovery revalidates the same Desktop group without resetting claim or attempt", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const sessionId = randomUUID();
  await writeSavedSession(fixture, created.terminal.id, sessionId);
  const original = await fixture.readRecord(created.terminal.id);
  const stopped = await fixture.changeRecord(original.id, { status: "exited", nativeSessionId: sessionId,
    runnerPid: 600021, cliPid: 600022, history: [...original.history, { event: "cli_started", runId: original.runId }] });
  const task = fixture.tasks.get(created.taskId);
  Object.assign(task, { status: "in_progress", attempts: 1, maxAttempts: 1, targetAgentId: original.agentId,
    assignedAgentId: original.agentId, execution: { runtime: "external", agentId: original.agentId, attempt: 1 },
    run: { terminalId: original.id, runId: original.runId, runnerPid: 600021, workerPid: 600022 },
    checkpoint: { summary: "Existing progress remains", attempt: 1 } });
  fixture.deps.readSessionHandoff = async () => ({ messages: [], task: structuredClone(task) });
  const before = structuredClone(task);
  const recovered = await openTerminal(fixture.root, { project: fixture.project, terminalId: original.id,
    expectedRevision: stopped.revision, requestId: "explicit-fresh-recovery", allowNewSession: true }, fixture.deps);
  const after = await fixture.readRecord(original.id);
  assert.equal(recovered.action, "launched");
  assert.equal(after.nativeWindowGroup.key, original.nativeWindowGroup.key);
  assert.equal(after.nativeSessionId, null);
  assert.ok(after.previousNativeSessionIds.includes(sessionId));
  assert.notEqual(after.runId, original.runId);
  assert.deepEqual(after.sessionRecovery.claim, { id: task.id, attempts: 1 });
  assert.deepEqual(after.sessionRecovery.previousRun, before.run);
  assert.deepEqual(task, before);
});

test("closing one synthetic grouped tab does not relabel or stop a sibling task", { timeout: 15000 }, async context => {
  const fixture = await terminalFixture(context);
  const first = await fixture.create(), second = await fixture.create();
  const firstProcess = await startSynthetic(fixture, first.terminal, 600031, 600032);
  const secondProcess = await startSynthetic(fixture, second.terminal, 600033, 600034);
  const tasks = structuredClone([...fixture.tasks.values()]);
  try {
    const before = await fixture.readRecord(second.terminal.id);
    assert.equal(before.status, "running");
    await firstProcess.finish();
    const exited = await fixture.current(first.terminal.id), sibling = await fixture.current(second.terminal.id);
    assert.equal(exited.observation.state, "exited");
    assert.equal(sibling.observation.state, "running");
    const after = await fixture.readRecord(second.terminal.id);
    for (const field of ["id", "agentId", "runId", "windowKey", "runnerPid", "cliPid", "status"])
      assert.equal(after[field], before[field]);
    assert.deepEqual(after.nativeWindowGroup, before.nativeWindowGroup);
    assert.equal(fixture.launches.length, 2);
    assert.deepEqual([...fixture.tasks.values()], tasks);
  } finally { await Promise.all([firstProcess.finish(), secondProcess.finish()]); }
});

test("closing a synthetic group settles each own runner without group-level failures or automatic replacements", { timeout: 15000 }, async context => {
  const fixture = await terminalFixture(context);
  const first = await fixture.create(), second = await fixture.create();
  const firstProcess = await startSynthetic(fixture, first.terminal, 600041, 600042);
  const secondProcess = await startSynthetic(fixture, second.terminal, 600043, 600044);
  const tasks = structuredClone([...fixture.tasks.values()]);
  await Promise.all([firstProcess.finish(), secondProcess.finish()]);
  for (const terminal of [first.terminal, second.terminal]) {
    const record = await fixture.readRecord(terminal.id);
    assert.equal(record.status, "exited");
    assert.equal(record.lastError, null);
    assert.equal(record.history.at(-1).event, "cli_exited");
    assert.equal((await fixture.current(terminal.id)).observation.state, "exited");
  }
  assert.deepEqual([...fixture.tasks.values()], tasks);
  assert.equal(fixture.launches.length, 2);
});

test("a running sibling in the same group cannot turn this tab's unknown launch delivery into success", async context => {
  const fixture = await terminalFixture(context);
  const first = await fixture.create();
  await fixture.changeRecord(first.terminal.id, { status: "running", runnerPid: 600051, cliPid: 600052,
    lastHeartbeatAt: new Date(fixture.deps.now()).toISOString() });
  fixture.alive.add(600051); fixture.alive.add(600052);
  fixture.deps.launch = async record => { fixture.launches.push(structuredClone(record)); return { accepted: false, code: "launch_unconfirmed" }; };
  const unknown = await fixture.create();
  const record = await fixture.readRecord(unknown.terminal.id);
  assert.equal(record.nativeWindowGroup.key, (await fixture.readRecord(first.terminal.id)).nativeWindowGroup.key);
  assert.equal(unknown.action, "attention_required");
  assert.equal(record.status, "launch_unknown");
  const replay = await createTerminal(fixture.root, unknown.input, fixture.deps);
  assert.equal(replay.duplicate, true);
  assert.equal(fixture.launches.length, 2);
  const unopened = await openTerminal(fixture.root, { project: fixture.project, terminalId: record.id,
    expectedRevision: replay.terminal.revision, requestId: "unknown-do-not-relaunch" }, fixture.deps);
  assert.equal(unopened.action, "attention_required");
  assert.equal(fixture.launches.length, 2);
  assert.equal(fixture.focuses.length, 0);
  assert.equal((await fixture.current(first.terminal.id)).observation.state, "running");
});

test("HTTP lists, snapshots and open receipts whitelist group capabilities and reject caller-supplied owner/index", async context => {
  const fixture = await terminalFixture(context);
  const terminalId = randomUUID();
  const preference = { desktopAgentId: "selected-controller", threadId: randomUUID(), pending: true };
  const terminal = { id: terminalId, project: fixture.project, agentType: "codex", title: "Friendly synthetic tab", revision: 1,
    nativeWindow: { mode: "desktop_tabs", canFocus: false, canGroup: true, code: NATIVE_TAB_FOCUS_UNAVAILABLE, message: NATIVE_TAB_FOCUS_NOTICE,
      groupPreference: { ...preference, key: "unpublished-group-key" },
      ownerId: "unpublished-owner", key: "unpublished-group-key", privatePath: "unpublished-private-path" },
    nativeWindowGroup: { ownerId: "unpublished-owner", key: "unpublished-group-key" } };
  let opens = 0;
  const service = { list: async () => ({ terminals: [terminal] }), monitor: () => ({ close: async () => {} }),
    open: async () => { opens++; return { terminal, action: "attention_required", duplicate: false }; } };
  const server = createDashboard({ root: fixture.root, project: fixture.project, terminalService: service });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  for (const route of ["/api/terminals", "/api/snapshot"]) {
    const response = await fetch(url + route);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.terminals[0].nativeWindow, { mode: "desktop_tabs", canFocus: false, canGroup: true, canClose: null, groupPreference: preference,
      code: NATIVE_TAB_FOCUS_UNAVAILABLE, message: NATIVE_TAB_FOCUS_NOTICE });
    assert.doesNotMatch(JSON.stringify(body), /unpublished-owner|unpublished-group-key|unpublished-private-path|nativeWindowGroup/);
  }
  const { controlToken } = await (await fetch(url + "/api/session")).json();
  const input = { project: fixture.project, expectedRevision: 1, requestId: "group-open" };
  const post = body => fetch(`${url}/api/terminals/${terminalId}/open`, { method: "POST",
    headers: { Origin: url, "X-Bridge-Token": controlToken, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  for (const extra of [{ tabIndex: 0 }, { nativeWindowGroup: "another-owner" }]) assert.equal((await post({ ...input, ...extra })).status, 400);
  assert.equal(opens, 0);
  const response = await post(input);
  assert.equal(response.status, 202);
  const body = await response.json();
  assert.equal(body.action, "attention_required");
  assert.deepEqual(body.terminal.nativeWindow, { mode: "desktop_tabs", canFocus: false, canGroup: true, canClose: null, groupPreference: preference,
    code: NATIVE_TAB_FOCUS_UNAVAILABLE, message: NATIVE_TAB_FOCUS_NOTICE });
  assert.doesNotMatch(JSON.stringify(body), /unpublished-owner|unpublished-group-key|unpublished-private-path|nativeWindowGroup/);
  assert.equal(opens, 1);
});

test("HTTP configure accepts explicit Desktop selection, replays the same request and reports invalid groups", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create(), threadId = randomUUID();
  fixture.bindings.push({ agentId: "desktop-controller", project: fixture.project, threadId });
  const service = { list: async () => ({ terminals: [] }), monitor: () => ({ close: async () => {} }),
    configure: (root, input) => configureTerminal(root, input, fixture.deps) };
  const server = createDashboard({ root: fixture.root, project: fixture.project, terminalService: service });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const { controlToken } = await (await fetch(url + "/api/session")).json();
  const post = body => fetch(`${url}/api/terminals/${created.terminal.id}/configure`, { method: "POST",
    headers: { Origin: url, "X-Bridge-Token": controlToken, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const input = { project: fixture.project, expectedRevision: created.terminal.revision, requestId: "http-group",
    windowGroup: { desktopAgentId: "desktop-controller", expectedThreadId: threadId } };
  const first = await post(input), saved = await first.json();
  assert.equal(first.status, 202);
  assert.equal(saved.action, "window_group_configured");
  assert.equal(saved.terminal.nativeWindow.groupPreference.threadId, threadId);
  assert.equal((await (await post(input)).json()).duplicate, true);
  const invalid = await post({ ...input, requestId: "http-invalid-group", expectedRevision: saved.terminal.revision,
    windowGroup: { ...input.windowGroup, expectedThreadId: randomUUID() } });
  assert.equal(invalid.status, 409);
  assert.equal((await invalid.json()).errorCode, "window_group_unavailable");
  assert.equal((await post({ ...input, requestId: "raw-owner", nativeWindowGroup: { key: "untrusted" } })).status, 400);
});

test("window listing keeps mixed client states and stable tie-breaking when timestamps are missing", async context => {
  const fixture = await terminalFixture(context);
  const specs = [
    { agentType: "codex", status: "running", title: "Active synthetic" },
    { agentType: "claude", status: "idle", title: "休眠 窗口" },
    { agentType: "antigravity", status: "exited", title: "Exited 🚪" },
    { agentType: "codex", status: "archived", title: "Pinned archive" },
  ];
  const rows = [];
  const running = { runnerPid: 600101, cliPid: 600102, lastHeartbeatAt: new Date(fixture.deps.now()).toISOString() };
  fixture.alive.add(running.runnerPid); fixture.alive.add(running.cliPid);
  for (const spec of specs) {
    const created = await fixture.create({ title: spec.title });
    rows.push({ ...created, ...spec });
    await fixture.changeRecord(created.terminal.id, { agentType: spec.agentType, status: spec.status,
      createdAt: null, updatedAt: null, lastUsedAt: null, launchRequestedAt: null,
      ...(spec.status === "running" ? running : { runnerPid: null, cliPid: null }) });
  }
  const pinnedId = rows[3].terminal.id;
  fixture.deps.readActivity = async () => null;
  fixture.deps.readPanelState = async () => ({ schemaVersion: 1, revision: 1,
    work: { sortMode: "recent", order: [], items: {} },
    terminals: { sortMode: "recent", order: [], items: {
      [`terminal:${fixture.project}:${pinnedId}`]: { archived: true, lastUsedAt: "2026-12-26T12:00:00.000Z" },
    } } });

  const listed = await listTerminals(fixture.root, fixture.project, fixture.deps, { projection: "activity", limit: 4 });
  assert.equal(listed.terminals.length, 4);
  assert.equal(listed.terminals[0].id, pinnedId);
  assert.equal(listed.terminals[0].status, "archived");
  assert.deepEqual(listed.terminals.map(terminal => terminal.status).sort((a, b) => a.localeCompare(b)),
    ["archived", "exited", "idle", "running"]);
  assert.deepEqual(listed.terminals.slice(1).map(terminal => terminal.id), rows.slice(0, 3).map(row => row.terminal.id).sort());
});

test("explicit groups can move on a later revision and remain intact through a stopped reopen", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create();
  const firstThread = randomUUID(), secondThread = randomUUID();
  fixture.agents.push(
    { agentId: "first-window-controller", project: fixture.project, runtime: "desktop" },
    { agentId: "second-window-controller", project: fixture.project, runtime: "desktop" },
  );
  fixture.bindings.push(
    { agentId: "first-window-controller", project: fixture.project, threadId: firstThread },
    { agentId: "second-window-controller", project: fixture.project, threadId: secondThread },
  );
  const first = await configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
    expectedRevision: created.terminal.revision, requestId: "move-to-first", windowGroup: {
      desktopAgentId: "first-window-controller", expectedThreadId: firstThread,
    } }, fixture.deps);
  const afterFirst = await fixture.readRecord(created.terminal.id);
  assert.equal(afterFirst.windowGroupPreference.ownerId, firstThread.toLowerCase());
  assert.ok(afterFirst.revision > created.terminal.revision);

  const beforeConflict = await readFile(fixture.recordPath(created.terminal.id));
  await assert.rejects(configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
    expectedRevision: afterFirst.revision - 1, requestId: "stale-move", windowGroup: {
      desktopAgentId: "second-window-controller", expectedThreadId: secondThread,
    } }, fixture.deps), { code: "revision_conflict" });
  assert.deepEqual(await readFile(fixture.recordPath(created.terminal.id)), beforeConflict);

  await configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
    expectedRevision: afterFirst.revision, requestId: "move-to-second", windowGroup: {
      desktopAgentId: "second-window-controller", expectedThreadId: secondThread,
    } }, fixture.deps);
  const moved = await fixture.readRecord(created.terminal.id);
  assert.equal(moved.windowGroupPreference.ownerId, secondThread.toLowerCase());
  assert.notEqual(moved.windowGroupPreference.key, afterFirst.windowGroupPreference.key);

  const stopped = await fixture.changeRecord(created.terminal.id, { status: "exited" });
  await openTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
    expectedRevision: stopped.revision, requestId: "reopen-second-group" }, fixture.deps);
  const reopened = await fixture.readRecord(created.terminal.id);
  assert.equal(reopened.nativeWindowGroup.key, moved.windowGroupPreference.key);
  assert.equal(reopened.nativeWindowGroup.ownerKind, "desktop_thread");
  assert.equal(reopened.nativeWindowGroup.ownerId, secondThread.toLowerCase());
  assert.equal(reopened.windowGroupPreference.ownerId, secondThread.toLowerCase());
  assert.equal(first.terminal.nativeWindow.groupPreference.threadId, firstThread.toLowerCase());
});

test("invalid titles and oversized Desktop group identifiers leave the existing record untouched", async context => {
  const fixture = await terminalFixture(context);
  const created = await fixture.create({ title: "Stable synthetic title" });
  await fixture.changeRecord(created.terminal.id, { status: "exited", runnerPid: 610001, cliPid: null });
  const before = await readFile(fixture.recordPath(created.terminal.id));
  for (const [requestId, title] of [["too-long-title", "x".repeat(161)], ["control-title", "safe\u0000name"]]) {
    await assert.rejects(configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
      expectedRevision: created.terminal.revision, requestId, title }, fixture.deps), { code: "invalid_request" });
    assert.deepEqual(await readFile(fixture.recordPath(created.terminal.id)), before);
  }
  await assert.rejects(configureTerminal(fixture.root, { project: fixture.project, terminalId: created.terminal.id,
    expectedRevision: created.terminal.revision, requestId: "oversized-group-name", windowGroup: {
      desktopAgentId: "x".repeat(97), expectedThreadId: randomUUID(),
    } }, fixture.deps), { code: "window_group_unavailable" });
  assert.deepEqual(await readFile(fixture.recordPath(created.terminal.id)), before);
});
