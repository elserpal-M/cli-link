import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { terminalPending } from "../web/terminal-pending.js";

const source = await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8");
const section = (start, end) => {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
};
const scope = "e".repeat(64);
const storage = () => {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
};
const record = (overrides = {}) => ({ id: "window-fixture", project: "fixture", revision: 4, title: "Window", agentType: "codex",
  selectedChannelId: "codex-a", observation: { state: "running" }, canHotSwitch: true, canConfigure: false,
  nativeSessionId: "keep-session", runId: "keep-run", model: "keep-model", effort: "max", recover: true, ...overrides });

// Production menu, save and durable submission code; replies are local fixtures.
// Every mutation is counted, including retries and clicks on an outdated menu.
function harness({ saved = storage(), initial = record() } = {}) {
  const calls = [], replies = [], notes = [], focused = [], flags = { readOnly: false };
  const channels = [
    { id: "codex-a", agentType: "codex", name: "First", host: "first.invalid" },
    { id: "codex-b", agentType: "codex", name: "Same name", host: "second.invalid" },
    { id: "codex-c", agentType: "codex", name: "Same name", host: "third.invalid" },
    { id: "claude-a", agentType: "claude", name: "Claude" },
    { id: "claude-b", agentType: "claude", name: "Claude next" },
    { id: "magpie:codex", agentType: "codex", name: "Magpie" },
  ];
  const pendingStore = terminalPending(scope, saved);
  const catalog = { channels, fallbackChannelKeys: [] };
  const card = { record: initial, configure: { pendingKey: "configure:fixture/window-fixture" }, windowGroup: { pendingKey: "window-group:fixture/window-fixture" }, open: {}, contactAction: {}, sessionAction: {}, historyAction: {},
    dirty: false, rowCopy: {}, save: {}, rowChannel: { disabled: false }, node: { hidden: false, isConnected: true } };
  const groups = [{ desktopAgentId: "main-controller", threadId: "11111111-2222-4333-8444-555555555555", title: "Main" },
    { desktopAgentId: "other-controller", threadId: "22222222-2222-4333-8444-555555555555", title: "Other" }];
  let sequence = 0;
  const context = vm.createContext({ isReadOnly: () => flags.readOnly, t: (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values?.[key] ?? `{${key}}`),
    pendingStore, catalog, windowGroups: () => groups, openSharedFallback() {}, crypto: { randomUUID: () => `quick-${++sequence}` },
    compatible: type => channels.filter(channel => channel.agentType === type), paintCard() {}, loadTerminals: async () => {},
    rowNote: (_host, text) => notes.push(text), focusIn: (...args) => focused.push(args),
    configureTerminal: async (id, input) => {
      calls.push({ id, input: structuredClone(input) });
      assert.ok(replies.length, "unexpected settings mutation");
      const next = replies.shift();
      if (next instanceof Error) throw next;
      return structuredClone(next);
    } });
  vm.runInContext([
    section("const sharedChoice =", "function preferenceOptions("),
    section("  const automaticChannel =", "  // Cards the user"),
    section("const confirmedRefusals", "export function desktopContextSources"),
    section("  const recoveredMessage =", "  function recoverCreation("),
    section("  async function submit(", "  function paintDefaults("),
    section("  const actionMessage = (result) => {", "  async function saveDesktopContext("),
    section("  async function saveConfiguration(card, input)", "  // When a row goes away under focus"),
    "globalThis.menu = channelMenu;",
    "globalThis.groupMenu = windowGroupMenu; globalThis.recover = card => recoverRequest(card.windowGroup);",
  ].join("\n"), context);
  const menu = () => context.menu(card);
  return { card, calls, replies, channels, catalog, notes, focused, flags, saved, pendingStore, menu, groups,
    groupMenu: () => context.groupMenu(card), recover: () => context.recover(card),
    groupReply(index = 0, duplicate = false) { const choice = groups[index]; replies.push({ action: "window_group_configured", duplicate,
      terminal: { ...card.record, revision: card.record.revision + 1, nativeWindow: { canGroup: true,
        groupPreference: { desktopAgentId: choice.desktopAgentId, threadId: choice.threadId, pending: true } } } }); },
    reply(channelId, live = true, channelMode = "fixed") { replies.push({ action: live ? "channel_reload_requested" : "configured",
      terminal: { ...card.record, revision: card.record.revision + 1, selectedChannelId: channelId, channelMode } }); } };
}

test("the row selects a Codex or Claude channel directly without submitting model, permissions or recovery settings", async () => {
  for (const agentType of ["codex", "claude"]) {
    const h = harness({ initial: record({ agentType, selectedChannelId: `${agentType}-a` }) });
    const entries = h.menu();
    assert.ok(entries.filter(entry => entry.channelId && entry.channelId !== "@shared-fallback")
      .every(entry => h.channels.find(channel => channel.id === entry.channelId)?.agentType === agentType));
    assert.equal(entries.find(entry => entry.channelId === `${agentType}-a`).selected, true);
    assert.equal(entries.find(entry => entry.channelId === `${agentType}-a`).disabled, true);
    h.reply(`${agentType}-b`);
    await entries.find(entry => entry.channelId === `${agentType}-b`).run();
    assert.deepEqual(h.calls, [{ id: "window-fixture", input: { project: "fixture", expectedRevision: 4, channelId: `${agentType}-b`, channelMode: "fixed",
      applyToRunning: true, requestScope: scope, requestId: "quick-1" } }]);
    assert.equal(h.card.record.nativeSessionId, "keep-session");
    assert.equal(h.card.record.runId, "keep-run");
    assert.equal(h.pendingStore.read(h.card.configure.pendingKey), null);
    assert.match(h.notes.at(-1), /next request/i);
  }
});

test("window grouping uses a separate request and preserves an unsaved channel draft", async () => {
  const h = harness();
  Object.assign(h.card, { dirty: true, channelId: "codex-c", titleDirty: true, revision: 4 });
  const before = structuredClone(h.card.configure);
  h.groupReply();
  await h.groupMenu()[0].run();
  assert.deepEqual(h.calls[0].input, { project: "fixture", expectedRevision: 4,
    windowGroup: { desktopAgentId: h.groups[0].desktopAgentId, expectedThreadId: h.groups[0].threadId }, requestScope: scope, requestId: "quick-1" });
  assert.deepEqual(h.card.configure, before);
  assert.equal(h.card.channelId, "codex-c");
  assert.equal(h.card.dirty, true);
  assert.equal(h.card.titleDirty, true);
  assert.equal(h.card.record.runId, "keep-run");
  assert.equal(h.card.record.nativeSessionId, "keep-session");
  assert.equal(h.groupMenu()[0].note, "Applies on reopen.");
  assert.equal(h.pendingStore.read(h.card.windowGroup.pendingKey), null);
});

test("unknown grouping survives reload and confirms the original request despite a newer revision or choice", async () => {
  const h = harness();
  h.replies.push(new Error("Response lost"));
  await h.groupMenu()[0].run();
  const sent = h.calls[0].input;
  const reloaded = harness({ saved: h.saved, initial: record({ revision: 9 }) });
  assert.equal(reloaded.recover(), true);
  reloaded.groupReply(1, true);
  await reloaded.groupMenu()[0].run();
  assert.deepEqual(reloaded.calls[0].input, sent);
  assert.equal(reloaded.card.windowGroup.uncertain, false);
  assert.equal(reloaded.card.windowGroup.request, null);
  assert.equal(reloaded.groupMenu()[1].selected, true);
  assert.match(reloaded.notes.at(-1), /changed by a later action/);
  assert.equal(reloaded.pendingStore.read(reloaded.card.windowGroup.pendingKey), null);
});

test("grouping rechecks a stale menu, honors pending actions and releases confirmed refusals", async () => {
  const h = harness();
  const stale = h.groupMenu()[0];
  h.groups[0] = { ...h.groups[0], threadId: "33333333-2222-4333-8444-555555555555" };
  await stale.run();
  assert.equal(h.calls.length, 0);
  h.card.open.uncertain = true;
  assert.equal(h.groupMenu()[0].disabled, true);
  h.card.open.uncertain = false;
  h.flags.readOnly = true;
  assert.equal(h.groupMenu()[0].disabled, true);
  h.flags.readOnly = false;
  h.replies.push(Object.assign(new Error("Selection changed"), { status: 409, code: "window_group_unavailable" }));
  await h.groupMenu()[0].run();
  assert.equal(h.card.windowGroup.uncertain, false);
  assert.equal(h.card.windowGroup.request, null);
  assert.equal(h.pendingStore.read(h.card.windowGroup.pendingKey), null);
});

test("auto-switch uses its shared list, rechecks stale choices and can return to the current fixed channel", async () => {
  const h = harness();
  h.channels.push({ id: "ccs-routing:codex", agentType: "codex", source: "ccs-routing", name: "CCS", available: true });
  const automatic = () => h.menu().find(entry => entry.channelId === "@shared-fallback");
  assert.equal(automatic().disabled, true);
  await automatic().run(); assert.equal(h.calls.length, 0);
  h.catalog.fallbackChannelKeys = ["codex:codex-a", "codex:codex-b"];
  const entries = h.menu();
  assert.deepEqual(Array.from(entries.slice(0, 2), entry => entry.channelId), ["@shared-fallback", "ccs-routing:codex"]);
  assert.equal(entries[0].group, entries[1].group);
  assert.notEqual(entries[1].group, entries[2].group);
  const stale = automatic(); h.catalog.fallbackChannelKeys = [];
  await stale.run(); assert.equal(h.calls.length, 0);
  h.catalog.fallbackChannelKeys = ["codex:codex-a", "codex:codex-b"];
  h.reply("codex-a", true, "shared-fallback"); await stale.run();
  assert.deepEqual(h.calls[0].input, { project: "fixture", expectedRevision: 4, channelMode: "shared-fallback",
    applyToRunning: true, requestScope: scope, requestId: "quick-1" });
  assert.equal(automatic().selected, true);
  const fixed = h.menu().find(entry => entry.channelId === "codex-a");
  assert.equal(fixed.disabled, false);
  h.reply("codex-a"); await fixed.run();
  assert.deepEqual(h.calls[1].input, { project: "fixture", expectedRevision: 5, channelId: "codex-a", channelMode: "fixed",
    applyToRunning: true, requestScope: scope, requestId: "quick-2" });
  assert.equal(h.card.record.nativeSessionId, "keep-session");
  assert.equal(h.card.record.model, "keep-model");
  assert.equal(h.card.record.recover, true);
});

test("CCS routing is one explicit menu choice, and a stale menu cannot select it after routing is disabled", async () => {
  const h = harness();
  const channel = { id: "ccs-routing:codex", agentType: "codex", source: "ccs-routing", name: "CCS", host: "127.0.0.1:15721", available: false };
  h.channels.push(channel);
  const disabled = h.menu().find(entry => entry.channelId === channel.id);
  assert.equal(disabled.label, "Follow CCS routing · Not enabled"); assert.equal(disabled.disabled, true);
  assert.match(disabled.note, /Start the routing service in CC Switch/);
  await disabled.run(); assert.equal(h.calls.length, 0);
  channel.available = true;
  const active = h.menu().find(entry => entry.channelId === channel.id);
  assert.equal(active.label, "Follow CCS routing · Enabled");
  assert.equal(active.disabled, false);
  channel.available = false; await active.run(); assert.equal(h.calls.length, 0);
  channel.available = true; h.reply(channel.id); await active.run();
  assert.equal(h.calls[0].input.channelId, channel.id);
  assert.equal(h.calls[0].input.applyToRunning, true);
  assert.equal(h.card.record.model, "keep-model");
});

test("duplicate channel names still select the exact channel ID and stopped windows save for next launch", async () => {
  const h = harness({ initial: record({ canHotSwitch: false, canConfigure: true, observation: { state: "exited" } }) });
  h.reply("codex-c", false);
  await h.menu().find(entry => entry.channelId === "codex-c").run();
  assert.equal(h.calls[0].input.channelId, "codex-c");
  assert.equal(Object.hasOwn(h.calls[0].input, "applyToRunning"), false);
  assert.match(h.notes.at(-1), /next launch/i);
});

test("a lost reply and page reload confirm the same channel request rather than switching again", async () => {
  const h = harness();
  h.replies.push(new TypeError("Failed to fetch"));
  await h.menu().find(entry => entry.channelId === "codex-b").run();
  assert.equal(h.card.configure.uncertain, true);
  const pending = h.pendingStore.read(h.card.configure.pendingKey);
  assert.deepEqual(pending, h.calls[0].input);
  const reloaded = harness({ saved: h.saved, initial: record({ revision: 8, selectedChannelId: "codex-b" }) });
  reloaded.card.configure.request = pending;
  reloaded.card.configure.uncertain = true;
  assert.equal(reloaded.menu().length, 1);
  reloaded.reply("codex-b");
  await reloaded.menu()[0].run();
  assert.deepEqual(reloaded.calls[0].input, h.calls[0].input);
  assert.equal(reloaded.pendingStore.read(reloaded.card.configure.pendingKey), null);
});

test("drafts and pending full settings lead to their existing controls, never an implicit channel mutation", async () => {
  const h = harness();
  h.card.dirty = true;
  await h.menu()[0].run();
  assert.equal(h.focused.length, 1); assert.equal(h.calls.length, 0);
  h.card.dirty = false;
  h.card.configure.request = { project: "fixture", expectedRevision: 4, channelId: "codex-b", model: "draft-model", requestId: "old" };
  h.card.configure.uncertain = true;
  await h.menu()[0].run();
  assert.equal(h.focused.length, 2); assert.equal(h.calls.length, 0);
});

test("stale menu clicks recheck read-only, drafts, availability and the latest window revision", async () => {
  const h = harness();
  const stale = h.menu().find(entry => entry.channelId === "codex-b");
  h.flags.readOnly = true; await stale.run();
  h.flags.readOnly = false; h.card.dirty = true; await stale.run();
  h.card.dirty = false; h.card.record.canHotSwitch = false; await stale.run();
  assert.equal(h.calls.length, 0);
  h.card.record.canConfigure = true; h.card.record.observation.state = "exited"; h.card.record.revision = 9;
  h.reply("codex-b", false); await stale.run();
  assert.equal(h.calls[0].input.expectedRevision, 9);
  assert.equal(Object.hasOwn(h.calls[0].input, "applyToRunning"), false);
});

test("legacy live Codex and Magpie choices explain their one-time restart boundary", () => {
  const old = harness({ initial: record({ canHotSwitch: false }) });
  assert.equal(old.menu().length, 1); assert.equal(old.menu()[0].disabled, true);
  assert.match(old.menu()[0].note, /older Codex.*once/i);
  const current = harness();
  const magpie = current.menu().find(entry => entry.channelId === "magpie:codex");
  assert.equal(magpie.disabled, true); assert.match(magpie.note, /Magpie/);
});

test("a confirmed refusal clears the pending request, while an uncertain one remains recoverable", async () => {
  const h = harness();
  h.replies.push(Object.assign(new Error("Window settings changed."), { status: 409, code: "terminal_revision_conflict" }));
  await h.menu().find(entry => entry.channelId === "codex-b").run();
  assert.equal(h.card.configure.uncertain, false);
  assert.equal(h.pendingStore.read(h.card.configure.pendingKey), null);
  assert.equal(h.card.record.selectedChannelId, "codex-a");
});
