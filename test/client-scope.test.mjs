import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import * as records from "../web/work-records.js";

const source = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
function fixture(input) {
  const state = input?.state ?? { view: "tasks", client: "all", data: { agents: [
    { project: "p", agentId: "desktop", agentType: "codex", runtime: "desktop" },
    { project: "p", agentId: "cc", agentType: "claude", runtime: "external" },
  ] }, windows: [{ project: "p", agentId: "cli", agentType: "codex" }, { project: "p", agentType: "claude" }] };
  const work = input?.work ?? [
    { key: "cc", project: "p", targetAgentId: "cc" },
    { key: "cli", project: "p", assignedAgentId: "cli", replyToAgentId: "desktop" },
    { key: "desktop", project: "p", execution: { agentType: "codex", runtime: "desktop" } },
    { key: "historical", project: "p", assignedAgentId: "desktop", execution: { agentType: "codex", runtime: "cli" } },
    { key: "reviewed", project: "p", members: [{ execution: { agentType: "claude", runtime: "cli" } }, { execution: { agentType: "codex", runtime: "desktop" } }] },
    { key: "report", project: "p", entity: "packet", execution: { agentType: "claude", runtime: "cli" } },
    { key: "unassigned", project: "p", replyToAgentId: "desktop" },
    { key: "other-project", project: "other", assignedAgentId: "desktop" },
  ];
  const context = vm.createContext({ state, rows: () => work, panel: { state: {} }, isArchived: () => false,
    ...records, itemProject: item => item.project,
    $: selector => ({ value: selector === "#search" ? input?.query ?? "" : ["#status-filter", "#work-filter"].includes(selector) ? "all" : "", checked: false }),
  });
  vm.runInContext(section("function visibleRows()", "// Reordering a filtered subset")
    + section("function currentRecordFilter(", "function recordPageQuery(")
    + section("function taskExecutor(", "async function showTaskTerminal(") + "\nglobalThis.api = {visibleRows,filteredRows,taskExecutor,taskWindow};", context);
  return { state, ...context.api, keys: method => Array.from(context.api[method](), item => item.key) };
}
test("client scope follows recorded executors, includes cross-client reviews, and never follows reply destinations", () => {
  const f = fixture();
  for (const [client, expected] of [
    ["claude", ["cc", "reviewed", "report"]], ["codex", ["cli", "historical"]], ["desktop", ["desktop", "reviewed"]],
  ]) {
    f.state.client = client;
    assert.deepEqual(f.keys("filteredRows"), expected);
    assert.deepEqual(f.keys("visibleRows"), expected, "navigation counts use the same scope");
  }
  f.state.client = "all";
  assert.equal(f.keys("filteredRows").length, 8);
});

test("client button changes the current page's scope without navigating to windows", () => {
  const handlers = [], calls = [], state = { view: "conversations" };
  const buttons = ["claude", "codex", "desktop"].map(client => ({ dataset: { client }, addEventListener: (_, handler) => handlers.push(handler) }));
  vm.runInNewContext(section("// Keep the page when changing the client scope.", "\nsetView(state.view"), {
    document: { querySelectorAll: () => buttons, addEventListener() {} }, state, selectClient: client => calls.push(client),
    setView: view => { state.view = view; },
  });
  handlers.forEach(handler => handler());
  assert.equal(state.view, "conversations"); assert.deepEqual(calls, ["claude", "codex", "desktop"]);
});

test("task search and client scope reuse window and executor lookups for a thousand rows", () => {
  let agentReads = 0, windowReads = 0;
  const agents = Array.from({ length: 80 }, (_, index) => ({
    project: index % 2 ? undefined : "p",
    get agentId() { agentReads++; return "agent-" + index; },
    agentType: index % 4 < 2 ? "codex" : "claude",
  }));
  const windows = Array.from({ length: 80 }, (_, index) => ({
    project: "p",
    get agentId() { windowReads++; return "agent-" + index; },
    nativeSessionId: index % 2 === 0 ? "matching-session-" + index : "other-session-" + index,
  }));
  const work = Array.from({ length: 1000 }, (_, index) => ({
    key: "task-" + index, project: "p", assignedAgentId: "agent-" + (index % 80),
  }));
  const state = { view: "tasks", client: "codex", data: { agents }, windows };
  const input = { state, work, query: "matching-session-" };
  const expected = work.filter(item =>
    agents.find(agent => agent.agentId === item.assignedAgentId && (!agent.project || agent.project === item.project))?.agentType === state.client
    && windows.find(window => window.agentId === item.assignedAgentId && window.project === item.project)?.nativeSessionId.includes(input.query));
  assert.equal(agentReads, 39700);
  assert.equal(windowReads, 19350);
  agentReads = windowReads = 0;
  const f = fixture(input);
  assert.deepEqual(f.keys("filteredRows"), expected.map(item => item.key));
  assert.deepEqual(f.keys("filteredRows"), expected.map(item => item.key));
  assert.equal(agentReads, agents.length + 2 * work.length,
    "one index pass plus the chosen executor's ID for each row on each search");
  assert.equal(windowReads, windows.length);
});

test("task owner lookups retain first-match priority and follow refreshed agent and window lists", () => {
  const execution = { agentId: "agent", agentType: "claude" };
  const unscoped = { agentId: "agent", agentType: "codex" };
  const scoped = { agentId: "agent", project: "p", agentType: "antigravity" };
  const other = { agentId: "agent", project: "other", agentType: "claude" };
  const firstWindow = { agentId: "agent", project: "p", title: "earlier window" };
  const nextWindow = { agentId: "agent", project: "p", title: "new window" };
  const work = [{ key: "task", project: "p", assignedAgentId: "agent", targetAgentId: "different", execution }];
  const state = { view: "tasks", client: "all", data: { agents: [other, unscoped, scoped], terminals: [other, firstWindow] }, windows: null };
  const { keys, taskExecutor, taskWindow } = fixture({ state, work, query: "new window" });
  const [task] = work;
  assert.equal(taskExecutor(task), unscoped);
  assert.equal(taskWindow(task), firstWindow);
  assert.deepEqual(keys("filteredRows"), []);
  state.data = { ...state.data, agents: [other, scoped, unscoped] };
  state.windows = [other, nextWindow, firstWindow];
  assert.equal(taskExecutor(task), scoped);
  assert.equal(taskWindow(task), nextWindow);
  assert.deepEqual(keys("filteredRows"), [task.key]);
  state.windows = [];
  state.data = { ...state.data, agents: [other] };
  assert.equal(taskExecutor(task), execution);
  assert.equal(taskWindow(task), undefined, "an empty confirmed window list overrides snapshot terminals");
  assert.equal(taskExecutor({ ...task, assignedAgentId: "missing" }), null);
});
