import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
function controls() {
  const state = { data: { readOnly: false } };
  const context = vm.createContext({ state });
  vm.runInContext(source.slice(source.indexOf("const continuationMessages ="), source.indexOf("function syncContinuationForm("))
    + "\nthis.controls = { continuationBlock, continuationHint, confirmedContinuationRejections };", context);
  return { ...context.controls, state };
}

test("the panel allows a fresh same-window continuation without allowing live-task takeover", () => {
  const ui = controls();
  const item = { revision: 3, status: "blocked", executionObservation: { state: "running" } };
  const entry = { packet: { task: { revision: 3 }, continuation: { allowed: true, resumeCurrentAttempt: true } } };
  assert.equal(ui.continuationBlock(item, entry), null);
  assert.match(ui.continuationHint({ runtime: "external" }, entry.packet.continuation), /current CLI window/);
  delete entry.packet.continuation.resumeCurrentAttempt;
  assert.match(ui.continuationBlock(item, entry), /still running/);
  entry.packet.continuation.resumeCurrentAttempt = true;
  entry.packet.continuation.allowed = false;
  entry.packet.continuation.reason = "native_executor_busy";
  assert.match(ui.continuationBlock(item, entry), /another task/);
  assert.equal(ui.confirmedContinuationRejections.has("native_executor_busy"), true);
});

test("same-window continuation still requires current context, known ownership and a writable panel", () => {
  const ui = controls();
  const item = { revision: 3, status: "blocked", executionObservation: { state: "unknown" } };
  const entry = { packet: { task: { revision: 3 }, continuation: { allowed: true, resumeCurrentAttempt: true } } };
  assert.match(ui.continuationBlock(item, entry), /ownership needs confirmation/);
  item.executionObservation.state = "running";
  entry.packet.task.revision = 2;
  assert.match(ui.continuationBlock(item, entry), /Task changed/);
  entry.packet.task.revision = 3;
  entry.loading = true;
  assert.match(ui.continuationBlock(item, entry), /fresh handoff/);
  entry.loading = false;
  ui.state.data.readOnly = true;
  assert.match(ui.continuationBlock(item, entry), /read only/);
});
