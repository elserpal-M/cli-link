import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createDashboard } from "../src/dashboard.mjs";
import { registerAgent, createTask, claimTask, saveTaskCheckpoint, withProjectLock } from "../src/workflow.mjs";

const source = await fs.readFile(new URL("../web/app.js", import.meta.url), "utf8");
const context = vm.createContext({});
vm.runInContext(source.slice(source.indexOf("function taskProcessEvents("), source.indexOf("function taskProcessTimeline("))
  + "\nthis.events = taskProcessEvents;", context);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-checkpoint-http-")), project = "checkpoint";
  let server;
  t.after(async () => {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await server.closeBackground(); }
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await fs.rm(root, { recursive: true, force: true });
  });
  await registerAgent(root, { project, agentId: "author", runtime: "desktop", agentType: "codex", model: "gpt-fixture" });
  let task = await createTask(root, { project, taskId: "work", title: "Checkpoint detail", goal: "Synthetic boundary verification" });
  task = await claimTask(root, { project, taskId: task.id, agentId: "author", expectedRevision: task.revision });
  task = await saveTaskCheckpoint(root, { project, taskId: task.id, agentId: "author", expectedRevision: task.revision,
    attempt: task.attempts, summary: "Saved progress", verification: "Local evidence", nextAction: "Finish review" });
  const noop = { monitor: () => ({ close: async () => {} }), list: async () => [] };
  server = createDashboard({ root, project, readOnly: true, listChannels: async () => [], terminalService: { list: async () => ({ terminals: [] }) },
    desktopWakeService: noop, diagnosticsService: noop, scheduleService: noop, updateService: { getStatus: () => ({}), close() {} } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const get = async route => { const response = await fetch(origin + route); assert.equal(response.status, 200); return response.json(); };
  return { root, project, task, get, file: path.join(root, project, "workflow-state.json") };
}

test("selected task HTTP reads expose the saved checkpoint to the timeline without changing its original execution", async t => {
  const f = await fixture(t), saved = f.task.checkpoint;
  await withProjectLock(f.root, f.project, state => {
    const task = state.tasks.find(row => row.id === f.task.id);
    task.execution = { ...task.execution, attempt: 2, startedAt: "2030-01-01T00:00:00.000Z" };
    task.attempts = 2;
  });
  const before = await fs.readFile(f.file);
  for (const suffix of ["", "&includeRelatedReports=linked", "&includeRelatedReports=true"]) {
    const detail = await f.get("/api/task?id=work" + suffix);
    assert.equal(detail.checkpoint.summary, saved.summary);
    assert.equal(detail.checkpoint.verification, saved.verification);
    assert.equal(detail.checkpoint.nextAction, saved.nextAction);
    assert.equal(detail.checkpoint.at, saved.at);
    assert.equal(detail.checkpoint.attempt, 1);
    assert.equal(detail.checkpoint.execution.startedAt, saved.execution.startedAt);
    assert.equal(detail.checkpoint.execution.attempt, 1);
    assert.equal(detail.execution.attempt, 2);
    const events = Array.from(context.events({ ...detail, entity: "task" }));
    const checkpoint = events.find(event => event.kind === "checkpoint");
    assert.equal(checkpoint.at, saved.at);
    assert.equal(checkpoint.value.summary, saved.summary);
    assert.equal(events.filter(event => event.kind === "start" && event.at === saved.execution.startedAt).length, 1);
    assert.ok(events.some(event => event.kind === "start" && event.at === detail.execution.startedAt));
  }
  assert.deepEqual(await fs.readFile(f.file), before);
});

test("checkpoint detail projects persisted legacy text and execution fields without exposing payload extras", async t => {
  const f = await fixture(t);
  await withProjectLock(f.root, f.project, state => {
    const checkpoint = state.tasks[0].checkpoint;
    checkpoint.summary = "\u001b[31mSaved\u001b[0m password=synthetic-secret";
    checkpoint.body = "synthetic-private-body";
    checkpoint.thinking = "synthetic-private-thinking";
    checkpoint.execution.connection = "synthetic-private-connection";
    checkpoint.execution.channel = { id: "channel", name: "Fixture", apiKey: "synthetic-private-key" };
    checkpoint.reportedModel = "gpt-fixture";
  });
  const before = await fs.readFile(f.file), detail = await f.get("/api/task?id=work&includeRelatedReports=linked");
  assert.equal(detail.checkpoint.summary, "Saved password=[redacted]");
  assert.equal(detail.checkpoint.reportedModel, "gpt-fixture");
  assert.equal(detail.checkpoint.execution.channel.name, "Fixture");
  assert.doesNotMatch(JSON.stringify(detail), /synthetic-secret|synthetic-private-|\\u001b/);
  assert.deepEqual(await fs.readFile(f.file), before);
});

test("window and record snapshots and related task members remain lightweight without checkpoint contents", async t => {
  const f = await fixture(t);
  for (const mode of ["false", "summary", "records", "true"]) {
    const snapshot = await f.get("/api/snapshot?includeTerminals=false&includeTaskText=" + mode + "&includeExecutionObservations=false");
    assert.equal(snapshot.tasks.length, 1);
    assert.equal(snapshot.tasks[0].checkpoint, undefined);
    assert.doesNotMatch(JSON.stringify(snapshot), /Saved progress|Local evidence|Finish review/);
  }
  const detail = await f.get("/api/task?id=work&includeRelatedReports=linked");
  assert.ok(detail.checkpoint);
  assert.ok(detail.related.members.length);
  assert.ok(detail.related.members.every(member => member.checkpoint === undefined));
  assert.equal((await f.get("/api/terminal?id=work")).task.checkpoint, undefined);
});

test("missing or invalid checkpoints are not fabricated and an undated legacy checkpoint gets no guessed event time", async t => {
  const f = await fixture(t);
  for (const checkpoint of [null, { summary: "x".repeat(1601) }, { summary: "Valid", verification: 42 }]) {
    await withProjectLock(f.root, f.project, state => { state.tasks[0].checkpoint = checkpoint; });
    assert.equal((await f.get("/api/task?id=work")).checkpoint, null);
  }
  await withProjectLock(f.root, f.project, state => { state.tasks[0].checkpoint = { summary: "Old progress without time" }; });
  const detail = await f.get("/api/task?id=work");
  assert.equal(detail.checkpoint.summary, "Old progress without time");
  assert.equal(detail.checkpoint.at, null);
  assert.equal(Array.from(context.events({ ...detail, entity: "task" })).some(event => event.kind === "checkpoint"), false);
});
