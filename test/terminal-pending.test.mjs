import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { terminalPending } from "../web/terminal-pending.js";

const scope = "a".repeat(64);
function storage() {
  const values = new Map();
  return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

test("reload recovers the exact creation and configuration requests including startup choices", () => {
  const saved = storage();
  const first = terminalPending(scope, saved);
  const request = { requestId: "create-original", requestScope: scope, agentType: "codex", channelId: "fixture-channel", cwd: "C:/fixture", channelDiagnostics: true, startup: { mode: "saved", trustWorkspace: true } };
  first.write("create", request);
  const configuration = { requestId: "configure-original", requestScope: scope, project: "fixture", expectedRevision: 7, startup: { mode: "manual" } };
  first.write("configure:fixture/window", configuration);
  const refreshed = terminalPending(scope, saved);
  assert.deepEqual(refreshed.read("create"), request);
  assert.deepEqual(refreshed.read("configure:fixture/window"), configuration);
  refreshed.write("create", null);
  assert.equal(terminalPending(scope, saved).read("create"), null);
  assert.deepEqual(refreshed.read("configure:fixture/window"), configuration);
});

test("a different panel and malformed storage cannot turn an old request into new work", () => {
  const saved = storage(), first = terminalPending(scope, saved), other = terminalPending("b".repeat(64), saved);
  const request = { requestId: "original", requestScope: scope, startup: { mode: "saved" } };
  first.write("create", request);
  assert.equal(other.read("create"), null);
  assert.throws(() => other.write("create", request), { pendingStorage: true });
  saved.values.set(`cli-link-terminal-request:${scope}:create`, "not JSON");
  assert.throws(() => first.read("create"), { pendingStorage: true });
  assert.throws(() => first.write("create", { ...request, controlToken: "never-save-this" }), { pendingStorage: true });
});

test("browser storage failures are visible to the caller before it sends a request", () => {
  const pending = terminalPending(scope, { getItem() { throw new Error(); }, setItem() { throw new Error(); }, removeItem() { throw new Error(); } });
  assert.throws(() => pending.read("create"), { pendingStorage: true });
  assert.throws(() => pending.write("create", { requestScope: scope, requestId: "original" }), { pendingStorage: true });
  assert.throws(() => pending.write("create", null), { pendingStorage: true });
});

async function submissionFixture(saved, call) {
  const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
  const start = source.indexOf("  async function submit("), end = source.indexOf("  function paintDefaults(", start);
  assert.ok(start >= 0 && end > start);
  const recoveryStart = source.indexOf("  function recoverRequest("), recoveryEnd = source.indexOf("  function recoverConfiguration(", recoveryStart);
  assert.ok(recoveryStart >= 0 && recoveryEnd > recoveryStart);
  const fields = Object.fromEntries(["agentType", "cwd", "title", "model", "autoCompactTokens", "sandbox", "fullAccess", "autoReceive", "recover", "channelDiagnostics", "nativeContact", "effort", "permissionMode"].map(name => [name, {}]));
  let sequence = 0;
  const context = vm.createContext({ pendingStore: terminalPending(scope, saved), isReadOnly: () => false,
    crypto: { randomUUID: () => `request-${++sequence}` }, confirmedRefusals: new Set(), localRefusals: new Set(),
    creation: { pendingKey: "create" }, createForm: { elements: fields }, creationRecoveryEnabled: true, creationReceiveEnabled: true,
    recoveredMessage: "Confirm the saved request", preferenceOptions() {}, efforts: { codex: [] }, modes: [],
    t: text => text, creationStartup: { set() {} } });
  vm.runInContext(source.slice(recoveryStart, recoveryEnd) + source.slice(start, end) + "\nglobalThis.run = submit; globalThis.restoreCreation = recoverCreation;", context);
  const submit = (action, input = {}) => context.run(action, input, call, () => {}, () => {});
  submit.recoverCreation = () => {
    context.restoreCreation();
    return { action: context.creation, recoveryChecked: fields.recover.checked, sandbox: fields.sandbox.value };
  };
  submit.recover = pendingKey => {
    const action = { pendingKey };
    context.recoverRequest(action);
    return action;
  };
  submit.refresh = action => { context.recoverRequest(action); return action; };
  return submit;
}

test("window request recovery unlocks after storage recovers and confirms only the saved request", async () => {
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const deletion = { action: "delete", sessionId, confirmSessionId: sessionId, expectedSessionVersion: "original-version" };
  for (const [key, fields] of [
    ["create", { agentType: "codex", channelId: "original-channel", cwd: "C:/fixture", recover: true }],
    ["configure:fixture/window", { channelId: "original-channel", applyToRunning: true }],
    ["session:fixture/window", deletion], ["history:fixture/window", deletion],
    ["native-contact:fixture/window", { enabled: true, expectedNativeSessionId: sessionId, expectedRunId: "22222222-2222-4222-8222-222222222222" }],
  ]) {
    const saved = storage(), sent = [], read = saved.getItem;
    const original = { requestScope: scope, requestId: "original-before-read-failure", project: "fixture", expectedRevision: 7,
      ...fields };
    terminalPending(scope, saved).write(key, original);
    let unavailable = true;
    saved.getItem = name => { if (unavailable) throw new Error("temporary storage failure"); return read(name); };
    const submit = await submissionFixture(saved, async input => { sent.push(JSON.parse(JSON.stringify(input))); return {}; });
    const action = submit.recover(key);
    assert.equal(action.storageBlocked, true);
    await submit(action, { project: "different", expectedRevision: 99 });
    assert.equal(sent.length, 0);
    submit.refresh(action);
    assert.equal(action.storageBlocked, true, "a failed refresh cannot authorize a new request");
    unavailable = false;
    submit.refresh(action);
    assert.equal(action.storageBlocked, false);
    assert.equal(action.uncertain, true);
    assert.deepEqual(action.request, original);
    assert.equal(sent.length, 0, "reading storage never dispatches the recovered request");
    await submit(action, { project: "different", expectedRevision: 99 });
    assert.deepEqual(sent, [original]);
    assert.equal(terminalPending(scope, saved).read(key), null);
    assert.equal(action.request, null);
  }
});

test("an empty recovered window-request store clears its old failure before allowing a new submission", async () => {
  const saved = storage(), sent = [], read = saved.getItem;
  let unavailable = true;
  saved.getItem = name => { if (unavailable) throw new Error("temporary storage failure"); return read(name); };
  const submit = await submissionFixture(saved, async input => { sent.push(JSON.parse(JSON.stringify(input))); return {}; });
  const action = submit.recover("configure:fixture/window");
  assert.equal(action.storageBlocked, true); assert.equal(action.failed, true);
  await submit(action, { project: "fixture", expectedRevision: 2 });
  assert.equal(sent.length, 0);
  unavailable = false;
  submit.refresh(action);
  assert.equal(action.storageBlocked, false); assert.equal(action.failed, false); assert.equal(action.message, "");
  assert.equal(action.request, undefined);
  assert.equal(sent.length, 0);
  await submit(action, { project: "fixture", expectedRevision: 2 });
  assert.equal(sent.length, 1); assert.equal(sent[0].expectedRevision, 2);
  assert.equal(action.request, null);
});

test("session and history operations survive reload with their exact destructive confirmation", async () => {
  for (const pendingKey of ["session:fixture/window", "history:fixture/window"]) {
    const saved = storage(), sent = [];
    const scopeFlag = pendingKey.startsWith("session:") ? "deleteWindow" : "removeEmptyWindow";
    const input = { project: "fixture", expectedRevision: 7, sessionId: "11111111-1111-4111-8111-111111111111",
      [scopeFlag]: true, expectedSessionVersion: "selected-version", action: "delete", confirmSessionId: "11111111-1111-4111-8111-111111111111" };
    const submit = await submissionFixture(saved, async value => { sent.push({ ...value }); throw new Error("response lost"); });
    await submit({ pendingKey }, input);
    assert.equal(sent.length, 1);
    const reloaded = await submissionFixture(saved, async value => { sent.push({ ...value }); return {}; });
    const action = reloaded.recover(pendingKey);
    assert.equal(action.uncertain, true);
    await reloaded(action, { ...input, sessionId: "22222222-2222-4222-8222-222222222222" });
    assert.deepEqual(sent[1], sent[0]);
    assert.equal(terminalPending(scope, saved).read(pendingKey), null);
  }
});

test("an unsent legacy creation retries with its disabled recovery choice and original request identity", async () => {
  for (const choice of [undefined, false, true]) {
    const saved = storage(), sent = [];
    const request = { requestId: "not-yet-sent", requestScope: scope, agentType: "codex", channelId: "fixture-channel", cwd: "C:/fixture",
      ...(choice === undefined ? {} : { recover: choice }) };
    terminalPending(scope, saved).write("create", request);
    const submit = await submissionFixture(saved, async input => {
      // Submission crosses the JSON boundary; VM objects have a different prototype.
      sent.push(JSON.parse(JSON.stringify(input)));
      assert.deepEqual(terminalPending(scope, saved).read("create"), { ...request, recover: choice === true, autoReceive: false, startup: { mode: "manual" } });
      return {};
    });
    const restored = submit.recoverCreation();
    assert.equal(restored.recoveryChecked, choice === true);
    assert.equal(restored.sandbox, "workspace-write");
    assert.equal(sent.length, 0, "this request has no server-side record before confirmation");
    await submit(restored.action, { agentType: "claude", recover: choice !== true });
    assert.deepEqual(sent, [{ ...request, recover: choice === true, autoReceive: false, startup: { mode: "manual" } }], "the retry preserves the old choice, regardless of the current form or server default");
    assert.equal(terminalPending(scope, saved).read("create"), null);
  }
});

test("failed local persistence prevents submission and keeps an already sent request for confirmation", async () => {
  const sent = [];
  const saved = storage(), baseWrite = saved.setItem;
  saved.setItem = () => { throw new Error("storage unavailable"); };
  const submit = await submissionFixture(saved, async input => { sent.push({ ...input }); return {}; });
  const action = { pendingKey: "create" };
  await submit(action, { agentType: "codex", startup: { mode: "saved", trustWorkspace: true } });
  assert.equal(sent.length, 0, "a request that cannot be remembered must not create a window");
  assert.ok(!action.uncertain, "without a sent request there is no uncertain submission to retry");
  assert.equal(action.request, null);
  saved.setItem = baseWrite;
  const baseRemove = saved.removeItem;
  saved.removeItem = () => { throw new Error("storage unavailable"); };
  await submit(action, { agentType: "codex", startup: { mode: "saved", trustWorkspace: true } });
  assert.equal(sent.length, 1);
  assert.equal(action.uncertain, true);
  const restored = { pendingKey: "create", request: terminalPending(scope, saved).read("create"), uncertain: true };
  saved.removeItem = baseRemove;
  await submit(restored, { agentType: "claude", startup: { mode: "manual" } });
  assert.deepEqual(sent[1], sent[0], "confirmation ignores a new form draft and sends the persisted request");
  assert.equal(restored.uncertain, false);
  assert.equal(terminalPending(scope, saved).read("create"), null);
});
