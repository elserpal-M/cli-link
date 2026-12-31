import assert from "node:assert/strict";
import test from "node:test";
import { groupWorkRecords, selectWorkRecords, projectRecordPage, appendRecordPage, recordEntries, filterWorkRecords,
  recordExecutor, recordWindow, isGeminiWebExecutor } from "../web/work-records.js";
import { emptyPanelState } from "../web/panel-order.js";

const filter = overrides => ({ query: "", client: "all", status: "all", type: "all", project: "", archived: false, ...overrides });
const fixture = () => ({ project: "one", agents: [{ project: "one", agentId: "worker", agentType: "claude", runtime: "external" }],
  tasks: [{ project: "one", id: "first", title: "First parent", status: "completed", reviewTaskId: "review", lastPacketId: "shared", updatedAt: "2026-12-01T00:00:00Z" },
    { project: "one", id: "second", title: "Second parent", status: "completed", lastPacketId: "shared", updatedAt: "2026-12-04T00:00:00Z" },
    { project: "one", id: "review", title: "Review", kind: "review", parentTaskId: "second", status: "blocked", needsInput: {}, assignedAgentId: "worker", summary: "Unicode 中文 result" },
    { project: "two", id: "first", title: "Other project", status: "in_progress", executionObservation: { state: "interrupted" },
      execution: { runtime: "desktop", agentType: "codex", agentId: "desktop" }, updatedAt: "2026-12-03T00:00:00Z" }],
  packets: [{ project: "one", id: "shared", title: "Shared report", taskId: "review", kind: "result", createdAt: "2026-12-02T00:00:00Z", bodyPreview: "Report search needle" },
    { project: "two", id: "loose", kind: "handoff", createdAt: "2026-12-01T00:00:00Z", title: "Loose report" }] });

test("pages preserve complete-catalog links even when a report has owners outside the current page", () => {
  const data = fixture(), panel = emptyPanelState();
  const selected = selectWorkRecords(data, panel, filter());
  const first = projectRecordPage(data, selected, { offset: 0, limit: 1, version: "one", filter: filter() });
  assert.equal(first.recordPage.total, 4); assert.equal(first.tasks.length, 1);
  assert.equal(first.recordPage.groups[0].key, "task:one:second");
  assert.equal(groupWorkRecords(first)[0].reports[0].id, "shared");
  assert.equal(groupWorkRecords(first)[0].members.length, 1);
  assert.equal(first.recordPage.hasMore, true);
  const second = projectRecordPage(data, selected, { offset: 1, limit: 3, version: "one", filter: filter() });
  const merged = appendRecordPage(first, second);
  assert.deepEqual(groupWorkRecords(merged), selected.filtered);
  assert.equal(merged.tasks.length, data.tasks.length); assert.equal(merged.packets.length, data.packets.length);
  assert.equal(appendRecordPage(first, { ...second, recordPage: { ...second.recordPage, version: "changed" } }), null);
  assert.equal(appendRecordPage(first, first), null);
});

test("search, client, status and archived filters apply before pagination using every linked item", () => {
  const data = fixture(), panel = emptyPanelState();
  const windows = [{ project: "one", agentId: "worker", title: "Design window", nativeSessionId: "native-123", agentType: "claude" }];
  const select = overrides => selectWorkRecords(data, panel, filter(overrides), windows);
  assert.deepEqual(select({ query: "中文", client: "claude", status: "attention" }).filtered.map(item => item.id), ["first"]);
  assert.deepEqual(select({ query: "design window" }).filtered.map(item => item.id), ["first"]);
  assert.deepEqual(select({ query: "native-123" }).filtered.map(item => item.id), ["first"]);
  assert.deepEqual(select({ query: "needle" }).filtered.map(item => item.id), ["second", "first"]);
  assert.equal(select({ client: "desktop", status: "attention" }).filtered[0].project, "two");
  panel.work.items["task:one:first"] = { archived: true };
  assert.equal(select({ query: "中文" }).filtered.length, 0);
  assert.equal(select({ query: "中文", archived: true }).filtered.length, 1);
  assert.deepEqual(select({ type: "standalone_reports" }).filtered.map(item => item.id), ["loose"]);
  assert.deepEqual(select({ type: "with_review", archived: true }).filtered.map(item => item.id), ["first"]);
});

test("manual order and hidden keys survive pages and search without increasing a page's item count", () => {
  const data = fixture(), panel = emptyPanelState(); panel.work.sortMode = "manual";
  panel.work.order = ["packet:two:loose", "task:one:first", "task:two:first", "task:one:second"];
  const selected = selectWorkRecords(data, panel, filter({ query: "parent" }));
  const page = projectRecordPage(data, selected, { offset: 0, limit: 1, version: "v", filter: filter({ query: "parent" }) });
  assert.equal(page.recordPage.groups.length, 1); assert.equal(page.recordPage.groups[0].key, "task:one:first");
  assert.deepEqual(page.recordPage.orderKeys, panel.work.order);
  assert.equal(page.recordPage.total, 2);
});

test("matching visits the original task once alongside its review and report", () => {
  const data = fixture(), panel = emptyPanelState();
  const group = groupWorkRecords(data).find(item => item.key === "task:one:first");
  let reads = 0;
  for (const row of [group, group.members[0]]) Object.defineProperty(row, "summary", { get() { reads++; return "result"; } });
  assert.deepEqual(recordEntries(group).map(entry => entry.id), ["first", "review", "shared"]);
  assert.equal(filterWorkRecords([group], data, panel, filter({ query: "needle" })).length, 1);
  assert.equal(reads, 1);
});

test("identical task and window IDs remain scoped to a project and recorded App executions stay distinct from CLI", () => {
  const data = { tasks: ["one", "two"].map(project => ({ id: "same", project, assignedAgentId: "worker", status: "completed" })) };
  const windows = ["one", "two"].map(project => ({ project, title: `window ${project}`, agentId: "worker", agentType: "antigravity" }));
  data.tasks[0].execution = { agentType: "antigravity", agentId: "agy-app-demo", runtime: "external" };
  const select = overrides => selectWorkRecords(data, emptyPanelState(), filter(overrides), windows).filtered.map(item => item.project);
  assert.deepEqual(select({ client: "antigravity-app" }), ["one"]);
  assert.deepEqual(select({ client: "antigravity", query: "window two" }), ["two"]);
  assert.deepEqual(select({ client: "antigravity-app", query: "window two" }), []);
});

test("review by Desktop keeps Gemini Web as the executor in search, details and window navigation", () => {
  const agentId = "gemini-0123456789abcdef01234567";
  const execution = { agentId, agentType: "system", runtime: "external" };
  const task = { id: "checked", project: "one", status: "completed", execution, targetAgentId: agentId, assignedAgentId: "reviewer" };
  const reviewer = { project: "one", agentId: "reviewer", runtime: "desktop" };
  const other = { project: "two", agentId, runtime: "desktop" };
  const data = { tasks: [task], agents: [other, reviewer] };
  const windows = [other, reviewer];
  const select = overrides => selectWorkRecords(data, emptyPanelState(), filter(overrides), windows).filtered;
  assert.equal(select({ client: "desktop" }).length, 0);
  assert.equal(select({ query: "reviewer" }).length, 0);
  const [row] = select({ client: "gemini-web", query: agentId });
  assert.equal(recordExecutor(row, data), execution);
  assert.ok(isGeminiWebExecutor(recordExecutor(row, data)));
  assert.equal(recordWindow(row, data, windows), undefined);
  const tab = { ...execution, project: "one" };
  assert.equal(recordExecutor(row, { agents: [other, tab, reviewer] }), tab);
  assert.equal(recordWindow(row, data, [...windows, tab]), tab);
});

test("a reopened task follows its new dispatch without reviving the previous executor", () => {
  const execution = { agentId: "gemini-0123456789abcdef01234567", agentType: "system", runtime: "external" };
  const target = { project: "one", agentId: "new-owner", agentType: "codex", runtime: "desktop" };
  for (const status of ["pending", "waiting_on_implementation", "blocked"]) {
    const task = { project: "one", id: "rerouted", status, execution, targetAgentId: target.agentId };
    const data = { tasks: [task], agents: [target] };
    const select = overrides => selectWorkRecords(data, emptyPanelState(), filter(overrides), [target]).filtered;
    assert.equal(select({ client: "gemini-web" }).length, 0);
    assert.equal(select({ query: execution.agentId }).length, 0);
    const [row] = select({ client: "desktop", query: target.agentId });
    assert.equal(recordExecutor(row, data), target);
    assert.equal(recordWindow(row, data, [target]), target);
  }
  assert.equal(recordExecutor({ status: "pending", execution }, {}), null);
});
