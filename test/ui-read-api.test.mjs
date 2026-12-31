import assert from "node:assert/strict";
import test from "node:test";
import { loadOverview, loadTaskDetail, taskKey, terminalKey } from "../ui-candidate/read-api.js";

const panelState = () => ({
  schemaVersion: 1, revision: 1,
  work: { sortMode: "recent", order: [], items: {} },
  terminals: { sortMode: "recent", order: [], items: {} },
});
const task = (project, id, extra = {}) => ({ project, id, status: "pending", revision: 1, ...extra });
const terminal = (project, id, extra = {}) => ({ project, id, agentType: "claude", ...extra });

async function withResponses(responses, run) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    assert.ok(Object.hasOwn(responses, url), `Unexpected endpoint: ${url}`);
    const value = typeof responses[url] === "function" ? await responses[url]() : responses[url];
    return new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    await run(requests);
    for (const { url, options } of requests) {
      assert.equal(options?.method ?? "GET", "GET");
      assert.equal(options?.headers?.["X-Bridge-Token"], undefined);
      assert.ok(!/\/api\/(session|packet|terminal\?)|\/sessions/.test(url));
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("overview counts confirmed visible rows with project-scoped archives and native session state", async () => {
  const panel = panelState();
  panel.work.items[taskKey("alpha", "same")] = { archived: true };
  panel.terminals.items[terminalKey("alpha", "native")] = { archived: true };
  panel.terminals.items[terminalKey("alpha", "hidden")] = { archived: true };
  await withResponses({
    "/api/snapshot?scope=all": { project: "alpha", projects: ["alpha", "beta"], observedAt: "2026-09-25T10:00:00Z",
      tasks: [task("alpha", "same"), task("beta", "same"), task("alpha", "review", { kind: "review" })] },
    "/api/terminals?scope=all": { project: "alpha", terminals: [
      terminal("alpha", "native", { session: { state: "shared" } }),
      terminal("alpha", "hidden"), terminal("beta", "hidden"),
      terminal("alpha", "archived", { session: { state: "archived" } }),
    ] },
    "/api/panel-state": panel,
  }, async (requests) => {
    const result = await loadOverview();
    assert.equal(requests.length, 3, "CLI counts load without opening the CLI page");
    assert.deepEqual(result.tasks.map((item) => taskKey(item.project, item.id)).sort(), ["task:alpha:review", "task:beta:same"]);
    assert.deepEqual(result.terminals.map((item) => terminalKey(item.project, item.id)).sort(), ["terminal:alpha:native", "terminal:beta:hidden"]);
    assert.deepEqual(result.counts, { tasks: 2, terminals: 2 });
    assert.deepEqual(result.projects, ["alpha", "beta"]);
    assert.deepEqual(result.errors, []);
  });
});

test("failed and malformed initial reads remain unknown while the other side confirms zero", async () => {
  for (const snapshot of [() => { throw new Error("private upstream failure"); }, {}]) {
    await withResponses({
      "/api/snapshot?scope=all": snapshot,
      "/api/terminals?scope=all": { project: "alpha", terminals: [] },
      "/api/panel-state": panelState(),
    }, async () => {
      const result = await loadOverview();
      assert.equal(result.tasks, null);
      assert.deepEqual(result.terminals, []);
      assert.deepEqual(result.counts, { tasks: null, terminals: 0 });
      assert.deepEqual(result.errors, [{ source: "tasks", message: "Task list is unavailable. Refresh to try again." }]);
      assert.ok(!JSON.stringify(result).includes("private"));
    });
  }
});

test("unconfirmed archive state cannot publish counts or restore hidden rows", async () => {
  await withResponses({
    "/api/snapshot?scope=all": { tasks: [task("alpha", "one")] },
    "/api/terminals?scope=all": { terminals: [terminal("alpha", "one")] },
    "/api/panel-state": () => { throw new Error("private panel path"); },
  }, async () => {
    const result = await loadOverview();
    assert.equal(result.tasks, null);
    assert.equal(result.terminals, null);
    assert.deepEqual(result.counts, { tasks: null, terminals: null });
    assert.deepEqual(result.errors.map((item) => item.source), ["panel"]);
    assert.ok(!JSON.stringify(result).includes("private"));
  });
});

test("detail preserves handoff state and associates CLI windows by exact project and task", async () => {
  const selected = task("alpha", "same", { assignedAgentId: "executor" });
  const handoff = { task: { ...selected, settlement: { state: "checks_pending" }, elapsedLimit: { overdue: true } } };
  await withResponses({
    "/api/task?id=same&project=alpha": selected,
    "/api/handoff?id=same&project=alpha": handoff,
    "/api/terminals?scope=all": { terminals: [
      terminal("beta", "wrong-project", { taskId: "same", agentId: "executor" }),
      terminal("alpha", "unrelated", { agentId: "other" }),
      terminal("alpha", "owner", { agentId: "executor" }),
      terminal("alpha", "exact-task", { taskId: "same" }),
    ] },
  }, async () => {
    const result = await loadTaskDetail("alpha", "same");
    assert.equal(result.terminal.id, "exact-task");
    assert.deepEqual(result.terminals.map((item) => item.id), ["owner", "exact-task"]);
    assert.deepEqual(result.handoff, handoff);
    assert.equal(result.task.settlement, undefined, "Separate response versions must not be merged");
    assert.equal(result.consistent, true);
    assert.deepEqual(result.errors, []);
  });
});

test("detail detects revision drift and exposes only fixed errors for failed optional reads", async () => {
  const selected = task("alpha", "one");
  await withResponses({
    "/api/task?id=one&project=alpha": selected,
    "/api/handoff?id=one&project=alpha": { task: { ...selected, revision: 2 } },
    "/api/terminals?scope=all": () => { throw new Error("private terminal context"); },
  }, async () => {
    const result = await loadTaskDetail("alpha", "one");
    assert.equal(result.consistent, false);
    assert.equal(result.terminals, null);
    assert.equal(result.terminal, null);
    assert.deepEqual(result.errors, [{ source: "terminals", message: "CLI window list is unavailable. Refresh to try again." }]);
  });
});

test("missing project never falls back to default and mismatched detail identities are rejected", async () => {
  await withResponses({}, async (requests) => {
    await assert.rejects(loadTaskDetail("", "one"), /project and task ID/);
    assert.equal(requests.length, 0);
  });
  await withResponses({
    "/api/task?id=one&project=alpha": task("beta", "one"),
    "/api/handoff?id=one&project=alpha": { task: task("alpha", "one") },
    "/api/terminals?scope=all": { terminals: [] },
  }, async () => {
    await assert.rejects(loadTaskDetail("alpha", "one"), { message: "Task details are unavailable. Refresh to try again." });
  });
  await withResponses({
    "/api/task?id=one&project=alpha": task("alpha", "one"),
    "/api/handoff?id=one&project=alpha": { task: task("beta", "one") },
    "/api/terminals?scope=all": { terminals: [] },
  }, async () => {
    const result = await loadTaskDetail("alpha", "one");
    assert.equal(result.handoff, null);
    assert.equal(result.consistent, null);
    assert.deepEqual(result.errors.map((item) => item.source), ["handoff"]);
  });
});
