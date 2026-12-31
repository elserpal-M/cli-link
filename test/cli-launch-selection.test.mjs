import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

// The browser module has only function definitions at module scope. Strip its
// browser-root imports so the pure form selection rule can run without a DOM.
const source = (await readFile(new URL("../web/cli-controls.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "");
const { chooseCreationChannel, desktopContextSources, desktopTakeoverInstruction, startupFailureMessage, windowExitMessage } = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);

test("exit guidance is localized and never suggests another exit on an uncertain send", async () => {
  const app = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
  for (const [code, hint] of [
    ["quit_input_changed", "Keyboard or mouse"], ["focus_target_changed", "original window and tab"],
    ["window_exit_recheck_failed", "queue"],
    ["process_identity_unconfirmed", "Refresh"], ["native_tab_focus_unavailable", "/quit"],
    ["focus_unavailable", "/quit"], ["quit_not_sent", "/quit"],
  ]) {
    const message = windowExitMessage({ delivery: "not_sent", code });
    assert.ok(message.includes(hint));
    assert.ok(app.includes(JSON.stringify(message) + ":"));
    assert.equal(windowExitMessage({ delivery: "unconfirmed", code }), "Exit is unconfirmed. Check the original CLI.");
  }
  for (const code of [undefined, "unrecognized"]) {
    assert.equal(windowExitMessage({ delivery: "not_sent", code }), "Exit was not sent. Check the original CLI.");
  }
  assert.equal(windowExitMessage({ delivery: "sent", cli: "exited_normally", tab: "closed" }), "CLI exited normally. Tab closed.");
});

test("startup guidance names the correct native CLI override and has a Chinese translation", async () => {
  const app = await readFile(new URL("../web/app.js", import.meta.url), "utf8");
  const terminal = { status: "error", observation: { state: "exited" }, startupFailure: "executable_missing" };
  for (const [agentType, variable] of [["claude", "KELIVO_BRIDGE_CLAUDE_BIN"], ["codex", "KELIVO_BRIDGE_CODEX_BIN"], ["antigravity", "CLI_LINK_AGY_BIN"]]) {
    const message = startupFailureMessage({ ...terminal, agentType });
    assert.ok(message.includes(variable));
    assert.match(message, /Install .*reopen this window/);
    const translatedLine = app.split(/\r?\n/).find(line => line.trim().startsWith(JSON.stringify(message) + ":"));
    assert.ok(translatedLine, "the message must participate in the existing language switch");
    assert.match(translatedLine, /请安装/);
    assert.ok(translatedLine.slice(translatedLine.indexOf(":") + 1).includes(variable));
  }
  const host = startupFailureMessage({ ...terminal, startupFailure: "terminal_host_missing" });
  assert.equal(host, "Windows Terminal could not be started. Check its installation, then reopen this window.");
  assert.ok(app.includes(JSON.stringify(host) + ":"));
  for (const code of ["unsupported_approval_policy", "invalid_cli_configuration", "terminal_task_resume_changed"]) {
    const guidance = startupFailureMessage({ ...terminal, startupFailure: code });
    assert.ok(guidance);
    assert.ok(app.includes(JSON.stringify(guidance) + ":"));
  }
  for (const change of [{ startupFailure: null }, { startupFailure: "private-error" },
    { observation: { state: "running" } }, { observation: { state: "starting" } }, { status: "running" }])
    assert.equal(startupFailureMessage({ ...terminal, agentType: "codex", ...change }), "");
  assert.match(source, /feedback\(card\.startupHint, startupFailureMessage\(item\) \|\| recoveryMessage,/);
  const overview = controllerSection("card.sections.overview.append(", "card.sections.settings.append(");
  assert.match(overview, /card\.startupHint/);
  assert.match(source, /card\.sections\.settings\.append\(card\.edit, card\.liveCompaction\)/);
  assert.doesNotMatch(controllerSection("card.edit.append(", "card.feedback = node("), /card\.startupHint/,
    "startup guidance stays in Overview rather than behind the settings disclosure");
});

test("the new-window draft follows current CCS until manually selected, across catalog refresh and client changes", () => {
  const catalog = { selections: { codex: "old-bridge" }, channels: [
    { agentType: "codex", id: "ccs-current", isCurrent: true },
    { agentType: "codex", id: "manual" },
    { agentType: "claude", id: "claude-current", isCurrent: true },
  ] };
  assert.equal(chooseCreationChannel(catalog, "codex"), "ccs-current");
  assert.equal(chooseCreationChannel(catalog, "claude"), "claude-current");
  assert.equal(chooseCreationChannel(catalog, "codex", "manual"), "manual");
  catalog.channels[0].id = "ccs-new";
  assert.equal(chooseCreationChannel(catalog, "codex"), "ccs-new");
  assert.equal(chooseCreationChannel(catalog, "codex", "manual"), "manual");
  assert.equal(chooseCreationChannel(catalog, "codex", "removed-channel"), "removed-channel", "do not silently replace a user's missing selection");
  assert.equal(chooseCreationChannel(catalog, "codex", ""), "");
  assert.equal(chooseCreationChannel(null, "codex"), "");
});

const desktopA = { threadId: "11111111-1111-4111-8111-111111111111", title: "Source A", link: "codex://threads/11111111-1111-4111-8111-111111111111", readCommand: "server-provided-command-A" };
const desktopB = { threadId: "22222222-2222-4222-8222-222222222222", title: "Source B", link: "codex://threads/22222222-2222-4222-8222-222222222222", readCommand: "server-provided-command-B" };

test("Desktop context lists retain legacy sources, deduplicate the default and never choose another default", () => {
  assert.deepEqual(desktopContextSources({ desktopSource: desktopA }), [desktopA]);
  assert.deepEqual(desktopContextSources({ desktopSources: [desktopA, desktopB], desktopSource: { ...desktopA, title: "Updated A" } }), [{ ...desktopA, title: "Updated A" }, desktopB]);
  const removedDefault = { desktopSources: [desktopB], desktopSource: null };
  assert.deepEqual(desktopContextSources(removedDefault), [desktopB]);
  assert.equal(removedDefault.desktopSource, null);
});

test("copied Desktop takeover fixes the exact thread and keeps the server-provided fallback command", () => {
  const prompt = desktopTakeoverInstruction(desktopA, text => text);
  const call = prompt.split("\n").find(line => line.startsWith("cli_link_read_desktop_context("));
  assert.deepEqual(JSON.parse(call.slice("cli_link_read_desktop_context(".length, -1)), { threadId: desktopA.threadId });
  assert.ok(prompt.includes(desktopA.readCommand));
  assert.ok(!prompt.includes(desktopB.threadId));
  assert.ok(!prompt.includes("cli_link_read_desktop_context({})"));
});

function controllerSection(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing controller section: ${start}`);
  return source.slice(from, to);
}

// Use the actual request/retry handler with inert display and HTTP boundaries.
// It must confirm the original selected source even if a newer card arrives.
function desktopActionFixture(call) {
  const card = { record: { id: "cli-one", project: "fixture", revision: 3, desktopSources: [desktopA, desktopB], desktopSource: desktopA }, desktopAction: {}, desktopDirty: false };
  const context = vm.createContext({ card, desktopContextSources, isReadOnly: () => false,
    crypto: { randomUUID: () => "stable-request" }, paintCard() {}, loadTerminals: async () => {}, linkTerminalDesktop: call });
  vm.runInContext([
    controllerSection("const confirmedRefusals", "const terminalKey"),
    controllerSection("function requireTerminalResult", "export function desktopContextSources"),
    controllerSection("  async function submit(", "  function paintDefaults("),
    controllerSection("  async function saveDesktopContext(", "  function paintCard("),
    "globalThis.save = input => saveDesktopContext(card, input);",
  ].join("\n"), context);
  return { card, save: context.save };
}

test("a refused native task resume clears its pending action and preserves the explanation", async () => {
  const action = { request: { requestId: "reserved-open" }, uncertain: false, pendingKey: "window/open" };
  const writes = [];
  const context = vm.createContext({ action, isReadOnly: () => false,
    pendingStore: { write: (key, value) => writes.push([key, value]) },
    call: async () => { throw Object.assign(new Error("The task changed. Refresh before reopening."), {
      status: 409, code: "terminal_task_resume_changed" }); }, paint() {}, success() {},
  });
  vm.runInContext([
    controllerSection("const confirmedRefusals", "const terminalKey"),
    controllerSection("  async function submit(", "  function paintDefaults("),
    "globalThis.run = () => submit(action, {}, call, success, paint);",
  ].join("\n"), context);
  await context.run();
  assert.equal(action.uncertain, false); assert.equal(action.request, null);
  assert.equal(action.message, "The task changed. Refresh before reopening.");
  assert.deepEqual(writes.at(-1), ["window/open", null]);
});

test("unconfirmed Desktop selection retries the same target and request without applying unrelated settings", async () => {
  const requests = [];
  let first = true;
  const f = desktopActionFixture(async (id, input) => {
    requests.push({ ...input });
    if (first) { first = false; throw new Error("connection lost"); }
    return { action: "desktop_selected", terminal: { id, project: "fixture", revision: 4, desktopSources: [desktopA, desktopB], desktopSource: desktopB } };
  });
  await f.save({ project: "fixture", expectedRevision: 3, action: "select", threadId: desktopB.threadId });
  assert.equal(f.card.desktopAction.uncertain, true);
  assert.equal(f.card.record.desktopSource.threadId, desktopA.threadId);
  await f.save({ project: "fixture", expectedRevision: 99, action: "remove", threadId: desktopA.threadId });
  assert.deepEqual(requests[0], requests[1]);
  assert.deepEqual(Object.keys(requests[0]).sort(), ["action", "expectedRevision", "project", "requestId", "threadId"]);
  assert.equal(requests[1].threadId, desktopB.threadId);
  assert.equal(f.card.desktopAction.uncertain, false);
  assert.equal(f.card.desktopAction.request, null);
  assert.equal(f.card.record.desktopSource.threadId, desktopB.threadId);
});

test("Desktop removal requires a receipt that removes the exact source and preserves remaining links", async () => {
  let confirmed = false;
  const f = desktopActionFixture(async id => ({ action: "desktop_removed", terminal: {
    id, project: "fixture", revision: 4, desktopSources: confirmed ? [desktopB] : [desktopA, desktopB], desktopSource: null,
  } }));
  const input = { project: "fixture", expectedRevision: 3, action: "remove", threadId: desktopA.threadId };
  await f.save(input);
  assert.equal(f.card.desktopAction.uncertain, true);
  assert.equal(f.card.record.desktopSource.threadId, desktopA.threadId, "do not adopt an unconfirmed response");
  confirmed = true;
  await f.save(input);
  assert.equal(f.card.desktopAction.uncertain, false);
  assert.equal(f.card.record.desktopSource, null);
  assert.deepEqual(desktopContextSources(f.card.record), [desktopB]);
});
