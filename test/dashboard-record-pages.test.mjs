import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";
import { withProjectLock } from "../src/workflow.mjs";
import { updatePanelState } from "../src/panel-state.mjs";
import { appendRecordPage, groupWorkRecords } from "../web/work-records.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cli-record-pages-")), project = "pages";
  await withProjectLock(root, project, state => {
    state.agents = [{ agentId: "worker", agentType: "codex", runtime: "external", displayName: "Worker", status: "available" }];
    state.tasks = Array.from({ length: 123 }, (_, i) => ({ id: `task-${i}`, project, kind: "implementation", title: `Work ${i}`,
      status: "completed", revision: 1, attempts: 1, maxAttempts: 1, assignedAgentId: "worker", instructions: [],
      createdAt: "2020-01-01T00:00:00Z", updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      summary: i === 3 ? "Unique oldest summary 中文" : "Synthetic summary ".repeat(20),
      goal: "NOT_IN_A_LIST", checkpoint: { summary: "Saved checkpoint" }, execution: { agentId: "worker", agentType: "codex", runtime: "external" } }));
    state.packets = Array.from({ length: 125 }, (_, i) => ({ id: `packet-${i}`, project, kind: "result", title: `Report ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), metadata: { taskId: `task-${i % 123}`, summary: i === 0 ? "Unique report zero" : "Report" },
      body: "SYNTHETIC REPORT BODY ".repeat(50) }));
  });
  const identityReads = [];
  const noop = { list: async () => [], monitor: () => { throw new Error("Unexpected monitor"); } };
  const server = createDashboard({ root, project, readOnly: true, listChannels: async () => [],
    terminalService: { list: async (_root, _project, _deps, options) => {
      identityReads.push(options); assert.equal(options.projection, "identity");
      return { terminals: [{ id: "window", project, agentId: "worker", title: "Special drawing window", nativeSessionId: "session-search", agentType: "codex" }] };
    } }, desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); await fs.rm(root, { recursive: true }); });
  const route = "/api/snapshot?scope=all&includeTerminals=false&includeTaskText=records&taskRange=all&includeExecutionObservations=false";
  const get = async (suffix, mode = "records") => { const response = await fetch(`http://127.0.0.1:${server.address().port}` + route.replace("includeTaskText=records", "includeTaskText=" + mode) + suffix);
    return { status: response.status, body: await response.json() }; };
  return { root, project, identityReads, get, file: path.join(root, project, "workflow-state.json") };
}

test("historical pages transfer only selected groups and can append the complete catalog without rereading task bodies", async t => {
  const f = await fixture(t), bytes = await fs.readFile(f.file);
  const full = await f.get(""), first = await f.get("&recordLimit=50");
  assert.equal(first.status, 200); assert.equal(first.body.recordPage.total, 123);
  assert.equal(first.body.recordPage.groups.length, 50); assert.equal(first.body.tasks.length, 50);
  assert.ok(first.body.packets.length < 60); assert.equal(f.identityReads.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(first.body)) < Buffer.byteLength(JSON.stringify(full.body)) * 0.65);
  assert.doesNotMatch(JSON.stringify(first.body), /NOT_IN_A_LIST|Saved checkpoint/);
  const second = await f.get(`&recordLimit=50&recordOffset=50&recordVersion=${first.body.recordPage.version}`);
  assert.equal(second.status, 200);
  const merged = appendRecordPage(first.body, second.body);
  const last = await f.get(`&recordLimit=50&recordOffset=100&recordVersion=${first.body.recordPage.version}`);
  const all = appendRecordPage(merged, last.body);
  assert.equal(groupWorkRecords(all).length, 123); assert.equal(all.recordPage.hasMore, false);
  assert.equal(all.packets.length, 125, "the paged search includes older reports beyond the legacy 100-report response");
  assert.deepEqual(await fs.readFile(f.file), bytes);
});

test("server searches all old task and report summaries, source windows, and returns correct filtered counts", async t => {
  const f = await fixture(t);
  await f.get("", "summary");
  const fromLegacy = await f.get("&recordLimit=1&recordQuery=" + encodeURIComponent("Unique report zero"));
  assert.equal(fromLegacy.body.recordPage.total, 1, "a legacy 100-report summary cache cannot truncate the paged search");
  const old = await f.get("&recordLimit=1&recordQuery=" + encodeURIComponent("oldest summary 中文"));
  assert.equal(old.status, 200); assert.equal(old.body.recordPage.total, 1); assert.equal(old.body.tasks[0].id, "task-3");
  const report = await f.get("&recordLimit=1&recordQuery=" + encodeURIComponent("Unique report zero"));
  assert.equal(report.body.recordPage.total, 1); assert.equal(report.body.tasks[0].id, "task-0");
  const window = await f.get("&recordLimit=7&recordClient=codex&recordQuery=" + encodeURIComponent("Special drawing window"));
  assert.equal(window.body.recordPage.total, 123); assert.equal(window.body.tasks.length, 7);
  assert.ok(f.identityReads.every(read => read.projection === "identity"));
  await updatePanelState(f.root, { scope: "work", action: "archive", key: "task:pages:task-3", archived: true });
  const hidden = await f.get("&recordLimit=1&recordQuery=oldest"); assert.equal(hidden.body.recordPage.total, 0);
  const archive = await f.get("&recordLimit=1&recordQuery=oldest&recordArchived=true"); assert.equal(archive.body.recordPage.total, 1);
});

test("changed source invalidates append without losing data or accepting a stale page", async t => {
  const f = await fixture(t), first = await f.get("&recordLimit=50");
  await withProjectLock(f.root, f.project, state => { state.tasks[0].title = "Changed title"; state.tasks[0].revision++; });
  const stale = await f.get(`&recordLimit=50&recordOffset=50&recordVersion=${first.body.recordPage.version}`);
  assert.equal(stale.status, 409); assert.equal(stale.body.errorCode, "record_page_changed");
  const fresh = await f.get("&recordLimit=100"); assert.equal(fresh.status, 200); assert.equal(fresh.body.recordPage.groups.length, 100);
  for (const suffix of ["&recordLimit=0", "&recordLimit=1.5", "&recordLimit=5&recordOffset=-1", "&recordLimit=5&recordClient=invalid", "&recordLimit=5&recordType=invalid", "&recordLimit=5&recordArchived=unknown"])
    assert.equal((await f.get(suffix)).status, 400, suffix);
});
