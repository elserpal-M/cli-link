import assert from "node:assert/strict";
import test from "node:test";
import { matchesStoredDiagnostics } from "../src/channel-diagnostics-storage.mjs";
import { transformProjectCliDiagnostics } from "../src/project-cli-diagnostics-transform.mjs";

const terminalId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const serviceId = "33333333-3333-4333-8333-333333333333";
const change = { fromProject: "source", toProject: "New-Project", fileName: terminalId + ".json" };
const saved = (extra = {}) => ({ schemaVersion: 1, project: "source", terminalId, runId, state: "stopped", inflight: 0,
  records: [{ id: "row", title: "source", future: { project: "source" } }], channel: { id: "source" }, ...extra });

test("retarget stopped CLI diagnostics without changing log data or guessing a legacy client", () => {
  for (const [fields, expectedClient] of [[{}, "codex-cli"], [{ client: "claude" }, "claude"],
    [{ client: "antigravity-cli" }, "antigravity-cli"]]) {
    const original = saved(fields), before = structuredClone(original);
    const result = transformProjectCliDiagnostics(original, { ...change, expectedClient });
    assert.deepEqual(result, { ...before, project: "New-Project" });
    assert.ok(matchesStoredDiagnostics(result, { terminalId, client: expectedClient, project: "New-Project" }));
    result.records[0].future.project = "edited";
    assert.deepEqual(original, before);
  }
});

test("reject invalid files, project and runtime identities, and loads that could still be active", () => {
  for (const [value, options, code] of [
    [saved({ project: "new-project" }), change, "target_project_exists"],
    [saved({ project: "SOURCE" }), change, "project_name_case_conflict"],
    [saved({ project: "other" }), change, "invalid_project_state"],
    [saved({ terminalId: runId }), change, "invalid_project_state"],
    [saved({ runId: "missing" }), change, "invalid_project_state"],
    [saved({ records: {} }), change, "invalid_project_state"],
    [saved({ serviceId }), change, "invalid_project_state"],
    [saved({ state: "unknown" }), change, "invalid_project_state"],
    [saved({ state: "running" }), change, "active_cli_diagnostics"],
    [saved({ inflight: 1 }), change, "active_cli_diagnostics"],
    [saved({ inflight: "1" }), change, "invalid_project_state"],
    [saved({ client: "claude" }), { ...change, expectedClient: "codex-cli" }, "invalid_project_state"],
    [saved(), { ...change, fileName: "unrecognized.json" }, "invalid_project_state"],
    [saved(), { ...change, toProject: "SOURCE" }, "invalid_project_rename"],
  ]) assert.throws(() => transformProjectCliDiagnostics(value, options), { code });
});

test("Desktop loader accepts its service identity while the CLI converter excludes that scope", () => {
  const desktop = saved({ client: "codex-desktop", project: "desktop", terminalId: undefined, serviceId });
  const identity = { client: "codex-desktop", project: "desktop", serviceId };
  assert.ok(matchesStoredDiagnostics(desktop, identity));
  assert.equal(matchesStoredDiagnostics(desktop, { ...identity, serviceId: runId }), false);
  assert.throws(() => transformProjectCliDiagnostics(desktop, { ...change, fileName: serviceId + ".json", fromProject: "desktop" }),
    { code: "invalid_project_state" });
});
