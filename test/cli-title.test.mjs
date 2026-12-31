import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing controller section: ${start}`);
  return source.slice(from, to);
}

// Exercise the production input, recovery and save handlers with inert DOM/HTTP
// boundaries. The fixture never opens a native CLI or writes conversation data.
function fixture() {
  const element = (value = "") => {
    const listeners = new Map();
    return { value, checked: false, disabled: false,
      setAttribute() {},
      addEventListener(type, listener) { listeners.set(type, listener); },
      emit(type) {
        const result = listeners.get(type)?.({ preventDefault() {} });
        if (type !== "submit") this.parent?.emit(type);
        return result;
      },
    };
  };
  const startup = { mode: "manual", trustWorkspace: false, skipWelcome: false, useWindowsSandbox: false, confirmFullAccess: false };
  const record = { id: "title-fixture", project: "fixture", revision: 4, agentType: "claude",
    title: "Original AI title", titleSource: "ai", model: "fixture-model", selectedChannelId: "fixture-channel",
    canConfigure: true, canAutoReceive: true, canRecover: true, canConfigureCompaction: true,
    autoCompactTokens: 200000, startup, session: { state: "shared", version: "session-v1" } };
  const card = { record, revision: record.revision, sessionVersion: record.session.version, titleDirty: false,
    channelId: record.selectedChannelId, channel: element(record.selectedChannelId), model: element(record.model),
    effort: element(), permissionMode: element(), sandbox: element(), approvalPolicy: element(),
    autoReceive: element(), recover: element(), channelDiagnostics: element(), autoCompactTokens: element("200000"),
    startup: { read: () => startup, set() {} }, form: element(), save: element(), configure: {}, open: {}, dirty: false };
  const requests = [];
  const context = vm.createContext({ card, record, node: element, t: text => text,
    efforts: { claude: ["low", "medium", "high"] }, modes: ["default", "bypassPermissions"],
    recoverRequest: state => Boolean(state.request),
    preferenceOptions: (control, values, value) => { control.value = value ?? ""; },
    paintCard() {}, rowNote() {}, loadTerminals: async () => {}, requireTerminalResult() {}, actionMessage: () => "configured",
    configureTerminal: async (id, input) => {
      requests.push(structuredClone(input));
      return { terminal: { ...card.record, revision: card.record.revision + 1,
        ...(Object.hasOwn(input, "title") ? { title: input.title, titleSource: "custom" } : {}) }, action: "configured" };
    },
    submit: async (state, input, call, success) => success(await call({ ...input, requestId: "title-save-fixture" })),
  });
  vm.runInContext([
    section("const diagnosticsClient =", "function preferenceOptions("),
    section("  function recoverConfiguration(", "  function fillChannels("),
    section("  async function saveConfiguration(card, input)", "  function channelMenu(card)"),
    section('      card.titleInput = node("input");', '      card.autoReceive = node("input");'),
    section("      const changed = () => {", "      card.edit.append(card.editSummary, card.form);"),
    "globalThis.recover = () => recoverConfiguration(card);",
  ].join("\n"), context);
  card.titleInput.value = record.title;
  card.titleInput.parent = card.form;
  return { card, requests, recover: context.recover, save: () => card.form.emit("submit") };
}

test("saving another preference never freezes the AI title, even if it changed while the form was open", async () => {
  const f = fixture();
  f.card.model.value = "new-model";
  f.card.form.emit("input");
  f.card.record = { ...f.card.record, title: "Newer AI title" };
  assert.equal(f.card.titleInput.value, "Original AI title");
  await f.save();
  assert.equal(f.requests[0].model, "new-model");
  assert.equal(Object.hasOwn(f.requests[0], "title"), false);
  assert.equal(Object.hasOwn(f.requests[0], "expectedSessionVersion"), false);
  for (const key of ["enabled", "expectedNativeContactVersion", "expectedNativeSessionId", "expectedRunId"])
    assert.equal(Object.hasOwn(f.requests[0], key), false, "saving settings never sends native contact");
});

test("editing a title explicitly sends the native history version and clears the edit flag after success", async () => {
  const f = fixture();
  f.card.titleInput.value = "Manual name";
  f.card.titleInput.emit("input");
  assert.equal(f.card.titleDirty, true);
  assert.equal(f.card.dirty, true);
  await f.save();
  assert.equal(f.requests[0].title, "Manual name");
  assert.equal(f.requests[0].expectedSessionVersion, "session-v1");
  assert.equal(f.card.titleDirty, false);
  assert.equal(f.card.record.titleSource, "custom");
});

test("restored settings requests keep their original title intent", async () => {
  for (const title of [undefined, "Explicit name in saved request"]) {
    const f = fixture();
    f.card.titleDirty = true;
    f.card.configure.request = { expectedRevision: 4, channelId: "fixture-channel", model: "new-model",
      ...(title === undefined ? {} : { title, expectedSessionVersion: "session-v1" }) };
    f.recover();
    await f.save();
    assert.equal(Object.hasOwn(f.requests[0], "title"), title !== undefined);
    if (title !== undefined) assert.equal(f.requests[0].title, title);
  }
});
