import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createTask, registerAgent } from "../src/workflow.mjs";
import { nativeWindowCommand } from "../src/terminals.mjs";
import { isGroupedTerminalWindow, projectTerminalWindow, resolveTerminalWindowGroup,
  selectTerminalWindowGroup, terminalWindowTarget, NATIVE_TAB_FOCUS_UNAVAILABLE } from "../src/terminal-window-grouping.mjs";

const root = path.resolve("synthetic-app-window-store");
const appId = `agy-app-${randomUUID()}`;

function fixture({ project = "app-project", ownerId = appId, agentType = "codex", taskId = "work-one" } = {}) {
  const id = randomUUID(), runId = randomUUID();
  const record = { id, project, agentType, agentId: `terminal-${agentType}-${id}`, launchTaskId: taskId,
    runId, windowKey: `bridge-${id}-${runId.slice(0, 8)}`, nativeTabIdentity: { schemaVersion: 1, runId } };
  const task = { id: taskId, project, replyToAgentId: ownerId };
  const agents = [{ project, agentId: ownerId, agentType: "antigravity", runtime: "external" }];
  const deps = { getTask: async () => task, listAgents: async () => agents,
    listDesktopWake: async () => [] };
  return { record, task, agents, deps };
}

function launchArgs(record) {
  return nativeWindowCommand({ root, ...record }, { terminalExecutable: "synthetic-wt.exe", nodeExecutable: "synthetic-node.exe" }).args;
}

test("one registered Antigravity App opens different CLI tasks as tabs with separate run identities", async () => {
  const first = fixture(), second = fixture({ taskId: "work-two", agentType: "claude" });
  second.deps.taskId = second.task.id;
  delete second.record.launchTaskId;
  second.record.cwd = path.resolve("another-directory");
  for (const { record, task, deps } of [first, second]) {
    deps.listDesktopWake = async () => { throw new Error("App tabs do not require Desktop bindings"); };
    const group = await resolveTerminalWindowGroup(root, record, deps);
    record.nativeWindowGroup = group;
    assert.match(group.key, /^bridge-desktop-[0-9a-f]{32}$/);
    assert.equal(isGroupedTerminalWindow(record), true);
    assert.equal(terminalWindowTarget(record), group.key);
    assert.deepEqual(launchArgs(record).slice(0, 3), ["--window", group.key, "new-tab"]);
    assert.deepEqual(projectTerminalWindow(record, { state: "running" }), {
      mode: "desktop_tabs", canGroup: true, canFocus: true, code: null, message: null,
      group: { ownerKind: "antigravity_app", ownerId: appId, source: "task_reply", taskId: task.id },
    });
    const legacy = projectTerminalWindow({ ...record, nativeTabIdentity: null }, { state: "running" });
    assert.equal(legacy.canFocus, false);
    assert.equal(legacy.code, NATIVE_TAB_FOCUS_UNAVAILABLE);
  }
  assert.notEqual(first.record.windowKey, second.record.windowKey);
  assert.equal(terminalWindowTarget(first.record), terminalWindowTarget(second.record));
});

test("persisted project registrations and tasks resolve to the same App target without lookup stubs", async context => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-app-group-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const store = path.join(directory, "store"), project = "app-registration";
  await registerAgent(store, { project, agentId: appId, agentType: "antigravity", runtime: "external" });
  const keys = [];
  for (const taskId of ["first-app-task", "second-app-task"]) {
    await createTask(store, { project, taskId, cwd: directory, kind: "coordination", title: "Synthetic App dispatch",
      goal: "Verify a synthetic App group", replyToAgentId: appId });
    const { record } = fixture({ project, taskId });
    const group = await resolveTerminalWindowGroup(store, record);
    assert.equal(group.ownerKind, "antigravity_app");
    assert.equal(group.taskId, taskId);
    keys.push(group.key);
  }
  assert.equal(keys[0], keys[1]);
});

test("App window identity is scoped to the store, exact project and App conversation", async () => {
  const { record, deps } = fixture();
  const original = await resolveTerminalWindowGroup(root, record, deps);
  const otherRoot = await resolveTerminalWindowGroup(root + "-other", record, deps);
  const keys = [original.key, otherRoot.key];
  for (const other of [fixture({ project: "different-project" }), fixture({ project: record.project.toUpperCase() }),
    fixture({ ownerId: `agy-app-${randomUUID()}` })]) {
    keys.push((await resolveTerminalWindowGroup(root, other.record, other.deps)).key);
  }
  assert.equal(new Set(keys).size, keys.length);
});

test("App-like IDs must be canonical strings, even when the same value is registered", async () => {
  for (const ownerId of ["agy-app-invalid", appId.toUpperCase(), "agy-app-A" + appId.slice(9), appId.slice(0, -1), appId + "0", appId + "\n",
    appId.replace("agy-app-", "agy-cli-"), appId + " ; new-tab", [appId]]) {
    const { record, deps } = fixture({ ownerId });
    assert.equal(await resolveTerminalWindowGroup(root, record, deps), null, String(ownerId));
  }
});

test("only a matching task and same-project external App registration authorize grouping", async () => {
  const cases = {
    "unregistered": ({ agents }) => { agents.length = 0; },
    "different controller": ({ agents }) => { agents[0].agentId = `agy-app-${randomUUID()}`; },
    "different agent type": ({ agents }) => { agents[0].agentType = "codex"; },
    "CLI worker": ({ agents }) => { agents[0].runtime = "cli"; },
    "wrong Desktop runtime": ({ agents }) => { agents[0].runtime = "desktop"; },
    "foreign registration": ({ agents }) => { agents[0].project = "other-project"; },
    "foreign task": ({ task }) => { task.project = "other-project"; },
    "different task": ({ task }) => { task.id = "another-task"; },
    "no launching task": ({ record }) => { delete record.launchTaskId; },
    "background": ({ record }) => { record.kind = "background"; },
    "unsupported CLI": ({ record }) => { record.agentType = "antigravity"; },
  };
  for (const [name, change] of Object.entries(cases)) {
    const data = fixture();
    change(data);
    assert.equal(await resolveTerminalWindowGroup(root, data.record, data.deps), null, name);
  }
});

test("a registered Codex Desktop controller is not reclassified by its name alone", async () => {
  const { record, agents, deps } = fixture();
  Object.assign(agents[0], { agentType: "codex", runtime: "desktop" });
  const group = await resolveTerminalWindowGroup(root, record, deps);
  assert.equal(group?.ownerKind, "desktop_agent");
  assert.equal(group.ownerId, appId);
});

test("a saved App group survives changed routing and removal of the original task and registration", async () => {
  const { record, task, agents, deps } = fixture();
  const group = await resolveTerminalWindowGroup(root, record, deps);
  const reopened = JSON.parse(JSON.stringify({ ...record, nativeWindowGroup: group }));
  task.replyToAgentId = `agy-app-${randomUUID()}`;
  agents[0].agentId = task.replyToAgentId;
  assert.deepEqual(await resolveTerminalWindowGroup(root, reopened, deps), group);
  delete reopened.launchTaskId;
  agents.length = 0;
  deps.getTask = async () => null;
  assert.deepEqual(await resolveTerminalWindowGroup(root, reopened, { ...deps, taskId: "later-task" }), group);
  assert.equal(await resolveTerminalWindowGroup(root + "-other", reopened, deps), null);
  assert.equal(await resolveTerminalWindowGroup(root, { ...reopened, project: "other-project" }, deps), null);
});

test("an explicit verified Desktop thread takes precedence over both new and saved App groups", async () => {
  const { record, agents, deps } = fixture();
  const app = await resolveTerminalWindowGroup(root, record, deps);
  const desktopAgentId = "desktop-controller", threadId = randomUUID();
  agents.push({ agentId: desktopAgentId, runtime: "desktop", project: record.project });
  deps.listDesktopWake = async () => [{ agentId: desktopAgentId, threadId, project: record.project }];
  record.windowGroupPreference = await selectTerminalWindowGroup(root, record, { desktopAgentId, expectedThreadId: threadId }, deps);
  for (const nativeWindowGroup of [undefined, app]) {
    const selected = await resolveTerminalWindowGroup(root, { ...record, nativeWindowGroup }, deps);
    assert.equal(selected.source, "explicit");
    assert.equal(selected.ownerKind, "desktop_thread");
    assert.equal(selected.ownerId, threadId);
    assert.equal(selected.key, record.windowGroupPreference.key);
    assert.notEqual(selected.key, app.key);
  }
});

test("invalid or copied App groups cannot target another window or appear as grouped tabs", async () => {
  const { record, deps } = fixture();
  const group = await resolveTerminalWindowGroup(root, record, deps);
  deps.getTask = async () => null;
  for (const changes of [{ schemaVersion: 2 }, { ownerId: "agy-app-bad" }, { ownerId: [appId] }, { source: "explicit" },
    { taskId: null }, { key: [group.key] }, { key: record.windowKey }, { key: group.key + " ; new-tab" },
    { key: group.key + "\n" }, { key: `bridge-desktop-${"0".repeat(32)}` }, { project: "other-project" }]) {
    const invalid = { ...record, root, nativeWindowGroup: { ...group, ...changes } };
    assert.equal(isGroupedTerminalWindow(invalid), false);
    assert.equal(terminalWindowTarget(invalid), record.windowKey);
    assert.equal(projectTerminalWindow(invalid, { state: "running" }).mode, "independent");
    assert.deepEqual(launchArgs(invalid).slice(0, 3), ["--window", record.windowKey, "new-tab"]);
    assert.equal(await resolveTerminalWindowGroup(root, invalid, deps), null);
  }
  assert.equal(terminalWindowTarget({ ...record, project: "other-project", nativeWindowGroup: group }), record.windowKey);
});

test("delegation through a CLI in an App tab inherits only the current project's window", async () => {
  const parent = fixture(), child = fixture({ agentType: "claude", taskId: "child-task" });
  const group = await resolveTerminalWindowGroup(root, parent.record, parent.deps);
  child.task.replyToAgentId = parent.record.agentId;
  child.agents.push({ agentId: parent.record.agentId, project: parent.record.project, agentType: "codex", runtime: "external" });
  child.deps.readTerminalRecord = async () => ({ ...parent.record, nativeWindowGroup: group });
  const inherited = await resolveTerminalWindowGroup(root, child.record, child.deps);
  assert.equal(inherited.ownerKind, "terminal_agent");
  assert.equal(inherited.key, group.key);
  const other = await resolveTerminalWindowGroup(root + "-other", child.record, child.deps);
  assert.equal(other.key, parent.record.windowKey);
});
