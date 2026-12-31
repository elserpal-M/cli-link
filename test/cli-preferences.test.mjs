import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import { cliPreferenceArgs, readNativePreferences, resolvedPreferences, validateCliPreferences } from "../src/cli-preferences.mjs";

async function longCodexHistory(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-long-preferences-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    return rm(home, { recursive: true, force: true });
  });
  const file = path.join(home, "session.jsonl");
  const record = { agentType: "codex", homeDirectory: home, nativeSessionId: "2caf36e0-287d-4040-bede-9ba428c0cf98", model: "gpt-6-astra" };
  const context = { model: "gpt-6.1-sol", effort: "max", sandbox_policy: { type: "danger-full-access" }, approval_policy: "never" };
  await writeFile(path.join(home, "config.toml"), 'model = "gpt-6-astra"\nmodel_reasoning_effort = "low"\nsandbox_mode = "read-only"\napproval_policy = "on-request"\n');
  await writeFile(file, JSON.stringify({ type: "turn_context", timestamp: "2026-10-26T00:00:02.000Z", payload: context }) + "\n");
  const tail = JSON.stringify({ type: "response_item", payload: { type: "message", content: "private-body-" + "x".repeat(3 * 1024 * 1024) } }) + "\n";
  return { file, record, context, tail, read: () => readNativePreferences(record, { file }) };
}

test("Codex cold reads recover settings older than the final 2 MiB", async t => {
  const f = await longCodexHistory(t);
  await appendFile(f.file, f.tail);
  const observed = await f.read();
  const selected = resolvedPreferences(f.record, observed);
  assert.deepEqual([selected.model, selected.effort, selected.sandbox, selected.approvalPolicy],
    ["gpt-6.1-sol", "max", "danger-full-access", "never"]);
  for (const field of ["model", "effort", "sandbox", "approvalPolicy"]) assert.equal(selected.sources[field], "native_session");
  assert.doesNotMatch(JSON.stringify(observed), /private-body|gpt-6-astra/);
});

test("Codex preferences stay stable when a long active turn grows beyond the cached tail", async t => {
  const f = await longCodexHistory(t);
  const before = await f.read();
  for (let pass = 0; pass < 2; pass++) {
    await appendFile(f.file, f.tail);
    assert.deepEqual(await f.read(), before);
  }
});

test("Codex restores older fields across a single record spanning several backward chunks", async t => {
  const f = await longCodexHistory(t);
  await appendFile(f.file, JSON.stringify({ type: "response_item", payload: {
    type: "message", content: "private-私密".repeat(700000),
  } }) + "\r\n");
  const observed = await f.read();
  assert.deepEqual(Object.fromEntries(Object.entries(observed).map(([key, value]) => [key, value.value])),
    { model: "gpt-6.1-sol", effort: "max", sandbox: "danger-full-access", approvalPolicy: "never" });
  assert.doesNotMatch(JSON.stringify(observed), /private-|私密/);
});

test("newer partial Codex settings still supersede older settings outside the tail", async t => {
  const f = await longCodexHistory(t);
  await f.read();
  const latestAt = "2026-10-26T00:01:00.000Z";
  const settings = (threadId, values) => JSON.stringify({ type: "event_msg", timestamp: latestAt,
    payload: { type: "thread_settings_applied", thread_id: threadId, thread_settings: values } }) + "\n";
  await appendFile(f.file, settings(f.record.nativeSessionId, { model: "gpt-6-astra", reasoning_effort: "high" })
    + settings("another-thread", { model: "foreign-model", approval_policy: "on-request" }) + f.tail);
  const observed = await f.read();
  const panel = { ...f.record, model: "gpt-6.1-sol", preferenceOverrides: { model: "gpt-6-astra" },
    history: [{ event: "configured", at: "2026-10-26T00:00:01.000Z" }] };
  const selected = resolvedPreferences(panel, observed);
  assert.equal(selected.model, "gpt-6-astra", "a confirmed native change can still select the home default intentionally");
  assert.equal(selected.sources.model, "native_session");
  assert.equal(observed.model.observedAt, latestAt);
  assert.equal(selected.effort, "high");
  assert.equal(selected.sandbox, "danger-full-access");
  assert.equal(selected.approvalPolicy, "never", "missing newer fields keep the last same-session setting");
  assert.doesNotMatch(JSON.stringify(observed), /foreign-|private-body/);
});

test("Codex settings split across a backward read boundary survive CRLF and UTF-8 bodies", async t => {
  const f = await longCodexHistory(t);
  const line = JSON.stringify({ type: "event_msg", timestamp: "2026-10-26T00:02:00.000Z",
    payload: { type: "thread_settings_applied", thread_id: f.record.nativeSessionId,
      thread_settings: { ...f.context, instructions: "private-私密正文" } } }) + "\r\n";
  const splitAt = Buffer.byteLength(line.slice(0, line.indexOf("私"))) + 1;
  const prefix = '{"type":"response_item","payload":{"content":"private-tail-', suffix = '"}}\r\n';
  const tailLength = 2 * 1024 * 1024 - Buffer.byteLength(line) + splitAt;
  const history = line + prefix + "x".repeat(tailLength - Buffer.byteLength(prefix + suffix)) + suffix;
  assert.equal(Buffer.byteLength(history) - 2 * 1024 * 1024, splitAt);
  await writeFile(f.file, history);
  const observed = await f.read();
  assert.equal(observed.model.value, "gpt-6.1-sol");
  assert.equal(observed.effort.value, "max");
  assert.equal(observed.approvalPolicy.value, "never");
  assert.doesNotMatch(JSON.stringify(observed), /private-|私密/);
});

test("escaped Codex record types retain the latest restricted profile and per-field settings", async t => {
  const f = await longCodexHistory(t);
  const latest = JSON.stringify({ timestamp: "2026-11-02T00:00:00.000Z", type: "event_msg", payload: {
    type: "thread_settings_applied", thread_id: f.record.nativeSessionId,
    thread_settings: { permission_profile: { type: "future-profile" }, approval_policy: "on-request", reasoning_effort: "high" },
  } }).replaceAll('"type"', '"typ\\u0065"').replace("thread_settings_applied", "thread_settings_appli\\u0065d");
  await appendFile(f.file, latest + "\r\n" + JSON.stringify({ type: "response_item", payload: {
    type: "message", text: 'private-body with "turn_context" and "thread_settings_applied"',
    model: "unrelated-model", sandbox_policy: { type: "danger-full-access" },
  } }) + "\n" + '{"type":"turn_context","payload":');
  const observed = await f.read();
  assert.equal(observed.model.value, "gpt-6.1-sol");
  assert.equal(observed.effort.value, "high");
  assert.equal(observed.sandbox.value, "future-profile");
  assert.equal(observed.approvalPolicy.value, "on-request");
  assert.doesNotMatch(JSON.stringify(observed), /private-body|unrelated-model/);
});

test("Claude preference byte filtering preserves escaped keys, latest fields and sidechain isolation", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-claude-preference-bytes-"));
  t.after(() => { assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir())); return rm(home, { recursive: true, force: true }); });
  const file = path.join(home, "session.jsonl"), id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const rows = [
    { type: "permission-mode", sessionId: id, permissionMode: "bypassPermissions" },
    { type: "assistant", sessionId: id, message: { model: "old-model" }, effort: "low" },
    { type: "user", sessionId: id, permissionMode: "plan", message: { content: "私密正文" } },
    { type: "assistant", sessionId: id, message: { model: "new-model" }, perTurnEffort: "max" },
    { type: "assistant", sessionId: id, isSidechain: true, message: { model: "foreign-model" }, effort: "high" },
    { type: "permission-mode", sessionId: "another-session", permissionMode: "dontAsk" },
    { type: "progress", sessionId: id, permissionMode: "auto", model: "irrelevant", effort: "high" },
  ];
  await writeFile(file, rows.map(row => JSON.stringify(row)
    .replaceAll('"permissionMode"', '"permissionMod\\u0065"')
    .replaceAll('"model"', '"mod\\u0065l"')
    .replaceAll('"perTurnEffort"', '"perTurnEffor\\u0074"')).join("\r\n"));
  const observed = await readNativePreferences({ agentType: "claude", nativeSessionId: id, homeDirectory: home }, { file });
  assert.deepEqual(observed, {
    permissionMode: { value: "plan", source: "native_session" },
    reportedModel: { value: "new-model", source: "native_session" },
    effort: { value: "max", source: "native_session" },
  });
  assert.doesNotMatch(JSON.stringify(observed), /foreign|irrelevant|私密/);
});

test("Claude tail reads discard the partial first record and retain a final record without a newline", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-claude-preference-tail-"));
  t.after(() => { assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir())); return rm(home, { recursive: true, force: true }); });
  const file = path.join(home, "session.jsonl"), id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  await writeFile(file, JSON.stringify({ type: "permission-mode", sessionId: id, permissionMode: "bypassPermissions",
    content: "私密".repeat(400000) }) + "\r\n" + JSON.stringify({ type: "assistant", sessionId: id,
    effort: "high", message: { model: "last-model" } }));
  const observed = await readNativePreferences({ agentType: "claude", nativeSessionId: id, homeDirectory: home }, { file });
  assert.equal(observed.permissionMode, undefined, "a setting outside the original 2 MiB tail is not resurrected");
  assert.equal(observed.reportedModel.value, "last-model");
  assert.equal(observed.effort.value, "high");
  assert.doesNotMatch(JSON.stringify(observed), /私密/);
});

test("native transcript parsers ignore corrupted tails and foreign session metadata", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-cli-preference-corrupt-tail-"));
  t.after(() => { assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir())); return rm(home, { recursive: true, force: true }); });
  const codexFile = path.join(home, "codex.jsonl");
  const claudeFile = path.join(home, "claude.jsonl");
  const codexId = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const claudeId = "fa4fcdee-c6d1-4c17-8e24-e0dcd81dca41";
  await writeFile(codexFile, [
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: "foreign-thread",
      thread_settings: { model: "foreign.example/model", reasoning_effort: "low", permission_profile: { type: "disabled" }, approval_policy: "never" } } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: codexId,
      thread_settings: { model: "codex/o4-mini:v1.2[fast]", reasoning_effort: "high", permission_profile: { type: "managed" },
        active_permission_profile: { id: ":workspace" }, approval_policy: "on-request", instructions: "body.example" } } },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n" + '{"type":"event_msg","payload":{"type":"thread_settings_applied"');
  await writeFile(claudeFile, [
    { type: "assistant", sessionId: "foreign-session", effort: "low", message: { model: "foreign.example/model" } },
    { type: "permission-mode", sessionId: claudeId, permissionMode: "plan" },
    { type: "assistant", sessionId: claudeId, effort: "max", message: { model: "claude/sonnet:v2.1[1M]", content: "正文-私密" } },
  ].map(entry => JSON.stringify(entry)).join("\r\n") + '\r\n{"type":"assistant","sessionId":"' + claudeId + '","message":{"model":"truncated');

  const codex = await readNativePreferences({ agentType: "codex", homeDirectory: home, nativeSessionId: codexId }, { file: codexFile });
  assert.deepEqual(Object.fromEntries(Object.entries(codex).map(([key, value]) => [key, value.value])), {
    model: "codex/o4-mini:v1.2[fast]", effort: "high", sandbox: "workspace-write", approvalPolicy: "on-request",
  });
  assert.doesNotMatch(JSON.stringify(codex), /foreign\.example|body\.example/);

  const claude = await readNativePreferences({ agentType: "claude", homeDirectory: home, nativeSessionId: claudeId }, { file: claudeFile });
  assert.deepEqual(Object.fromEntries(Object.entries(claude).map(([key, value]) => [key, value.value])), {
    permissionMode: "plan", reportedModel: "claude/sonnet:v2.1[1M]", effort: "max",
  });
  assert.doesNotMatch(JSON.stringify(claude), /foreign\.example|truncated|私密/);
});

test("retired Codex policies remain readable but cannot silently turn into another launch policy", () => {
  for (const approvalPolicy of ["untrusted", "on-failure"]) {
    const saved = { agentType: "codex", approvalPolicy, sandbox: "read-only" };
    assert.equal(resolvedPreferences(saved, {}).approvalPolicy, approvalPolicy);
    assert.throws(() => validateCliPreferences("codex", { approvalPolicy }), { code: "unsupported_approval_policy" });
    assert.throws(() => cliPreferenceArgs("codex", saved), { code: "unsupported_approval_policy" });
    assert.equal(saved.approvalPolicy, approvalPolicy);
  }
});

test("supported effort and permission values retain their client's exact spelling", () => {
  const values = validateCliPreferences("claude", { model: "claude-opus-5-5[1M]", effort: "xhigh", permissionMode: "bypassPermissions" });
  assert.deepEqual(cliPreferenceArgs("claude", values), ["--effort", "xhigh", "--permission-mode", "bypassPermissions"]);
  assert.throws(() => validateCliPreferences("claude", { effort: "ultra" }), { code: "invalid_request" });
  assert.throws(() => cliPreferenceArgs("claude", { effort: "ultra" }), { code: "invalid_request" });
  assert.throws(() => validateCliPreferences("codex", { permissionMode: "bypassPermissions" }), { code: "invalid_request" });
  assert.deepEqual(cliPreferenceArgs("codex", { effort: "xhigh", sandbox: "read-only", approvalPolicy: "never" }),
    ["-c", 'model_reasoning_effort="xhigh"', "--sandbox", "read-only", "--ask-for-approval", "never"]);
  assert.deepEqual(cliPreferenceArgs("codex", validateCliPreferences("codex", { effort: "max" })),
    ["-c", 'model_reasoning_effort="max"']);
  assert.deepEqual(cliPreferenceArgs("codex", validateCliPreferences("codex", { effort: "ultra" })),
    ["-c", 'model_reasoning_effort="ultra"']);
  assert.deepEqual(cliPreferenceArgs("claude", validateCliPreferences("claude", { effort: "ultracode" })),
    ["--effort", "ultracode"]);
  assert.throws(() => validateCliPreferences("codex", { effort: "ultracode" }), { code: "invalid_request" });
  for (const agentType of ["claude", "codex"]) {
    assert.deepEqual(cliPreferenceArgs(agentType, validateCliPreferences(agentType, {})), []);
    assert.throws(() => validateCliPreferences(agentType, { effort: "PRIVATE_UNKNOWN" }), { code: "invalid_request" });
  }
});

test("preference validation keeps client-specific values, explicit clears and omitted fields separate", () => {
  const cases = [
    ["claude", {
      model: "claude/sonnet:v2.1[1M]", effort: "ultracode", permissionMode: "plan", sandbox: null, approvalPolicy: null,
    }, ["--effort", "ultracode", "--permission-mode", "plan"]],
    ["codex", {
      model: "codex/o4-mini:v1.2[fast]", effort: "ultra", permissionMode: null, sandbox: "read-only", approvalPolicy: "never",
    }, ["-c", 'model_reasoning_effort="ultra"', "--sandbox", "read-only", "--ask-for-approval", "never"]],
    ["antigravity", {
      model: "gemini/flash:v3.0[thinking]", effort: "max", permissionMode: "bypassPermissions", sandbox: null, approvalPolicy: null,
    }, ["--effort", "max"]],
  ];
  for (const [agentType, input, expectedArgs] of cases) {
    assert.deepEqual(validateCliPreferences(agentType, input), input);
    assert.deepEqual(cliPreferenceArgs(agentType, input), expectedArgs);
    assert.deepEqual(validateCliPreferences(agentType, {}), {}, `${agentType} must keep omitted fields omitted`);
    for (const field of Object.keys(input)) assert.equal(Object.hasOwn(input, field), true);
  }
});

test("model IDs accept documented punctuation but reject controls, empty values and overlength values", () => {
  const valid = ["claude/sonnet:v2.1[1M]", "codex/o4-mini:v1.2[fast]", "gemini/flash:v3.0[thinking]"];
  for (const agentType of ["claude", "codex", "antigravity"]) {
    assert.equal(validateCliPreferences(agentType, { model: valid[0] }).model, valid[0]);
    assert.equal(validateCliPreferences(agentType, { model: valid[1] }).model, valid[1]);
    assert.equal(validateCliPreferences(agentType, { model: valid[2] }).model, valid[2]);
    assert.equal(validateCliPreferences(agentType, { model: "m".repeat(120) }).model.length, 120);
    for (const model of ["", "   ", "model\u0000.example", "model\u001b[31m", "m".repeat(121)]) {
      assert.throws(() => validateCliPreferences(agentType, { model }), { code: "invalid_request" }, `${agentType} rejected ${JSON.stringify(model)}`);
    }
  }
});

test("cross-client fields and unknown effort levels are rejected by validation without leaking unsupported args", () => {
  for (const agentType of ["claude", "codex", "antigravity"]) {
    assert.throws(() => validateCliPreferences(agentType, { effort: "unknown-effort" }), { code: "invalid_request" });
    assert.throws(() => cliPreferenceArgs(agentType, { effort: "unknown-effort" }), { code: "invalid_request" });
  }
  assert.throws(() => validateCliPreferences("codex", { permissionMode: "bypassPermissions" }), { code: "invalid_request" });
  assert.deepEqual(cliPreferenceArgs("codex", { permissionMode: "bypassPermissions" }), []);
  assert.throws(() => validateCliPreferences("claude", { sandbox: "read-only" }), { code: "invalid_request" });
  assert.deepEqual(cliPreferenceArgs("claude", { sandbox: "read-only" }), []);
  assert.throws(() => validateCliPreferences("antigravity", { sandbox: "read-only" }), { code: "invalid_request" });
  assert.deepEqual(cliPreferenceArgs("antigravity", { sandbox: "read-only" }), []);
});

test("native ultra and ultracode selections remain launchable after preference recovery", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "cli-link-native-effort-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    return rm(home, { recursive: true, force: true });
  });
  const id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  for (const [agentType, effort, expected] of [["codex", "ultra", ["-c", 'model_reasoning_effort="ultra"']],
    ["claude", "ultracode", ["--effort", "ultracode"]]]) {
    const file = path.join(home, agentType + ".jsonl");
    const record = { agentType, homeDirectory: home, nativeSessionId: id, effort: "high" };
    const entry = agentType === "codex"
      ? { type: "turn_context", payload: { effort, instructions: "PRIVATE_BODY" } }
      : { type: "assistant", sessionId: id, effort, message: { content: "PRIVATE_BODY" } };
    await writeFile(file, JSON.stringify(entry) + "\n");
    const observed = await readNativePreferences(record, { file });
    const recovered = resolvedPreferences(record, observed);
    assert.equal(recovered.effort, effort);
    assert.equal(recovered.sources.effort, "native_session");
    assert.deepEqual(cliPreferenceArgs(agentType, validateCliPreferences(agentType, { effort: recovered.effort })), expected);
    assert.doesNotMatch(JSON.stringify(observed), /PRIVATE_BODY/);
  }
});

test("Codex reads opaque model IDs from defaults, turns and same-session changes without relaxing other preferences", async t => {
  const { file, record, read } = await longCodexHistory(t);
  const fallback = "Routing group / exact", model = "provider/模型:edition[1m]";
  await writeFile(path.join(record.homeDirectory, "config.toml"), 'model = "' + fallback + '"\n');
  assert.deepEqual((await readNativePreferences(record, null)).model, { value: fallback, source: "native_settings" });
  const append = entry => appendFile(file, JSON.stringify(entry) + "\n");
  await append({ type: "turn_context", payload: { model, effort: "bad/value", approval_policy: "never / other" } });
  const turn = await read();
  assert.deepEqual(turn.model, { value: model, source: "native_session" });
  assert.equal(turn.effort.value, "max");
  assert.equal(turn.approvalPolicy.value, "never");
  const panel = { ...record, model: fallback, preferenceOverrides: { model } };
  assert.equal(resolvedPreferences(panel, turn).model, fallback);
  const change = (value, threadId = record.nativeSessionId) => append({ type: "event_msg",
    payload: { type: "thread_settings_applied", thread_id: threadId, thread_settings: { model: value } } });
  const changed = "group / new";
  await change(changed);
  await change("another/model", "foreign-thread");
  for (const invalid of ["  ", "bad\nmodel", "bad\x7fmodel", "m".repeat(121), 123]) {
    assert.throws(() => validateCliPreferences("codex", { model: invalid }), { code: "invalid_request" });
    await change(invalid);
  }
  const selected = resolvedPreferences(panel, await read());
  assert.equal(selected.model, changed);
  assert.equal(selected.sources.model, "native_session");
});

test("an old window's pending model edit survives newly readable IDs until a newer native selection", () => {
  const record = { agentType: "codex", model: "new/choice", preferenceOverrides: { model: null },
    history: [{ event: "configured", at: "2026-10-11T02:14:37.000Z" }] };
  const model = { value: "old/choice", source: "native_session", observedAt: "2026-10-11T02:14:36.000Z" };
  assert.equal(resolvedPreferences(record, { model }).model, record.model);
  assert.equal(resolvedPreferences({ ...record, model: null }, { model }).model, null);
  assert.equal(resolvedPreferences(record, { model: { ...model, observedAt: "2026-10-11T02:14:38.000Z" } }).model, model.value);
  const settings = { model: { value: model.value, source: "native_settings" } };
  assert.equal(resolvedPreferences({ ...record, agentType: "claude" }, settings).model, record.model);
  assert.equal(resolvedPreferences({ ...record, preferenceOverrides: {} }, settings).model, model.value);
});

test("Claude and Antigravity keep configured model IDs separate from reported models and placeholders", async t => {
  const homeDirectory = await mkdtemp(path.join(os.tmpdir(), "bridge-model-preferences-"));
  t.after(() => rm(homeDirectory, { recursive: true, force: true }));
  const model = "group / 模型[1M]", reportedModel = "provider/模型";
  const record = { agentType: "claude", homeDirectory, nativeSessionId: "fixture" };
  const file = path.join(homeDirectory, "session.jsonl");
  await writeFile(file, [reportedModel, "<synthetic>"].map(value => JSON.stringify({ type: "assistant",
    sessionId: record.nativeSessionId, message: { model: value } })).join("\n"));
  await writeFile(path.join(homeDirectory, "settings.json"), JSON.stringify({ model, modelSettings: { [model]: { effortLevel: "high" } } }));
  const selected = resolvedPreferences(record, await readNativePreferences(record, { file }));
  assert.equal(selected.model, model);
  assert.equal(selected.reportedModel, reportedModel);
  assert.equal(selected.effort, "high");
  const directory = path.join(homeDirectory, ".gemini", "antigravity-cli");
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "settings.json"), JSON.stringify({ model, effort: "not/allowed" }));
  assert.deepEqual(await readNativePreferences({ agentType: "antigravity", homeDirectory }, null),
    { model: { value: model, source: "native_settings" } });
});

test("a later panel edit wins over old native metadata, then a new native change is retained", () => {
  const record = { agentType: "claude", model: "claude-opus-5-5[1M]", effort: "xhigh", permissionMode: "bypassPermissions",
    preferenceOverrides: { effort: "high", permissionMode: "plan", model: null } };
  const old = { effort: { value: "high", source: "native_session" }, permissionMode: { value: "plan", source: "native_session" }, reportedModel: { value: "claude-opus-5-5" } };
  const selected = resolvedPreferences(record, old);
  assert.equal(selected.effort, "xhigh");
  assert.equal(selected.permissionMode, "bypassPermissions");
  assert.equal(selected.model, "claude-opus-5-5[1M]", "reported model must not erase requested context suffix");
  assert.equal(resolvedPreferences(record, { ...old, effort: { value: "max", source: "native_settings" } }).effort, "max");
});

test("reads exact Claude session settings without including private bodies or sidechain preferences", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-preferences-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const folder = path.join(home, "projects", "fixture");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(home, "settings.json"), JSON.stringify({ model: "claude-opus-5-5[1M]", modelSettings: { "claude-opus-5-5[1M]": { effortLevel: "xhigh" } }, env: { ANTHROPIC_AUTH_TOKEN: "private-token" } }));
  await writeFile(path.join(folder, id + ".jsonl"), [
    { type: "assistant", sessionId: id, message: { model: "claude-opus-5-5", content: "private-body" }, effort: "high" },
    { type: "permission-mode", sessionId: id, permissionMode: "bypassPermissions" },
    { type: "assistant", sessionId: id, isSidechain: true, effort: "low", message: { model: "other-model" } },
    { type: "permission-mode", sessionId: "unrelated", permissionMode: "plan" },
  ].map(row => JSON.stringify(row)).join("\n"));
  const result = await readNativePreferences({ homeDirectory: home, nativeSessionId: id, agentType: "claude" }, null);
  assert.equal(result.model.value, "claude-opus-5-5[1M]");
  assert.equal(result.reportedModel.value, "claude-opus-5-5");
  assert.equal(result.effort.value, "xhigh");
  assert.equal(result.permissionMode.value, "bypassPermissions");
  assert.doesNotMatch(JSON.stringify(result), /private-|other-model/);
});

test("Codex turn context restores exact model, effort and separate sandbox and approval", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-preferences-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "session.jsonl");
  await writeFile(file, JSON.stringify({ type: "turn_context", payload: { model: "selected-model", effort: "xhigh", sandbox_policy: { type: "workspace-write" }, approval_policy: "on-request" } }) + "\n");
  await writeFile(path.join(home, "config.toml"), 'model = "channel-default"\nmodel_reasoning_effort = "low"');
  const result = resolvedPreferences({ agentType: "codex" }, await readNativePreferences({ agentType: "codex", homeDirectory: home }, { files: [{ file }] }));
  assert.equal(result.model, "selected-model");
  assert.equal(result.effort, "xhigh");
  assert.equal(result.sandbox, "workspace-write");
  assert.equal(result.approvalPolicy, "on-request");
});

test("a read-only Codex turn cannot inherit a writable settings refresh before its end", async context => {
  const scenario = await longCodexHistory(context);
  const turnId = "74df6d4d-8497-4be9-b15c-e4c20d17891c";
  const event = (type, fields = {}) => JSON.stringify({ type: "event_msg", payload: { type, ...fields } }) + "\n";
  const settings = (values, thread_id = scenario.record.nativeSessionId) =>
    event("thread_settings_applied", { thread_id, thread_settings: values });
  const readOnly = JSON.stringify({ type: "turn_context", timestamp: "2026-12-17T15:32:28.644Z", payload: {
    turn_id: turnId, model: "original", effort: "high", permission_profile: { type: "managed" },
    sandbox_policy: { type: "read-only" }, approval_policy: "never",
  } }) + "\n";
  const writable = settings({ model: "updated", reasoning_effort: "max", approval_policy: "on-request",
    permission_profile: { type: "managed" }, active_permission_profile: { id: ":workspace" } });
  const active = event("task_started", { turn_id: turnId }) + readOnly + writable;
  for (const end of ["", "task_complete", "turn_aborted"]) {
    await writeFile(scenario.file, active + (end ? event(end, { turn_id: turnId }) : ""));
    const observed = await scenario.read();
    assert.equal(observed.sandbox.value, "read-only");
    assert.equal(observed.sandbox.observedAt, "2026-12-17T15:32:28.644Z");
    assert.equal(observed.approvalPolicy.value, "never");
    assert.equal(observed.model.value, "updated");
    assert.equal(observed.effort.value, "max");
    if (end) {
      await appendFile(scenario.file, writable);
      const between = await scenario.read();
      assert.equal(between.sandbox.value, "workspace-write");
      assert.equal(between.approvalPolicy.value, "on-request");
    }
  }
  await writeFile(scenario.file, readOnly + scenario.tail + event("task_complete", { thread_id: "other", turn_id: turnId })
    + settings({ model: "changed", reasoning_effort: "high", permission_profile: { type: "disabled" }, approval_policy: "never" })
    + settings({ approval_policy: "on-request" }));
  const later = await scenario.read();
  assert.equal(later.sandbox.value, "read-only");
  assert.equal(later.approvalPolicy.value, "on-request");
  assert.equal(later.model.value, "changed");
  await appendFile(scenario.file, event("task_started", { turn_id: "next" }) + writable);
  assert.equal((await scenario.read()).sandbox.value, "workspace-write");
});

test("fresh Codex contexts confirm inherited max without reviving metadata before a later panel edit", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-preference-confirmation-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const record = { agentType: "codex", homeDirectory: home, nativeSessionId: id, effort: null,
    sandbox: "danger-full-access", approvalPolicy: "never",
    preferenceOverrides: { effort: "max", sandbox: "danger-full-access", approvalPolicy: "never" },
    history: [{ event: "channel_prepared", at: "2026-10-11T02:14:37.000Z" }] };
  const context = { model: "selected-model", effort: "max", sandbox_policy: { type: "danger-full-access" },
    approval_policy: "never", instructions: "private-turn-content" };
  await writeFile(path.join(home, "config.toml"), 'model_reasoning_effort = "max"');
  for (const type of ["turn_context", "thread_settings_applied"]) {
    const file = path.join(home, type + ".jsonl");
    const entry = type === "turn_context" ? { type, payload: context }
      : { type: "event_msg", payload: { type, thread_id: id, thread_settings: { ...context, effort: undefined, reasoning_effort: "max" } } };
    await writeFile(file, JSON.stringify({ ...entry, timestamp: "2026-10-11T02:14:39.000Z" }) + "\n");
    const observed = await readNativePreferences(record, { file });
    const result = resolvedPreferences(record, observed);
    assert.equal(result.effort, "max");
    assert.equal(result.sources.effort, "native_session");
    assert.deepEqual(cliPreferenceArgs("codex", result), ["-c", 'model_reasoning_effort="max"',
      "--sandbox", "danger-full-access", "--ask-for-approval", "never"]);
    assert.doesNotMatch(JSON.stringify(observed), /private-/);

    const edited = { ...record, effort: "high", sandbox: "read-only", approvalPolicy: "on-request",
      history: [...record.history, { event: "configured", at: "2026-10-11T02:15:00.000Z" }] };
    const pending = resolvedPreferences(edited, observed);
    assert.equal(pending.effort, "high", "a new panel edit still wins before another native acknowledgement");
    assert.equal(pending.sandbox, "read-only");
    assert.equal(pending.approvalPolicy, "on-request");
    assert.equal(pending.sources.effort, "panel");
  }
});

test("old, undated and invalid native timestamps cannot clear saved Codex overrides", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-preference-old-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const record = { agentType: "codex", homeDirectory: home, effort: "high", preferenceOverrides: { effort: "max" },
    history: [{ event: "channel_prepared", at: "2026-10-11T02:14:37.000Z" }] };
  for (const [index, timestamp] of [undefined, "invalid-time", "2026-10-10T12:09:12.000Z", "2026-10-11T02:14:37.000Z"].entries()) {
    const file = path.join(home, index + ".jsonl");
    await writeFile(file, JSON.stringify({ type: "turn_context", timestamp, payload: { effort: "max" } }) + "\n");
    const result = resolvedPreferences(record, await readNativePreferences(record, { file }));
    assert.equal(result.effort, "high");
    assert.equal(result.sources.effort, "panel");
  }
});

test("an unchanged recording keeps cached preferences separate for each session and CLI", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-preferences-identity-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "session.jsonl");
  const first = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const second = "fa4fcdee-c6d1-4c17-8e24-e0dcd81dca41";
  await writeFile(file, [
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: first,
      thread_settings: { permission_profile: { type: "managed" }, active_permission_profile: { id: ":read-only" }, approval_policy: "on-request" } } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_id: second,
      thread_settings: { permission_profile: { type: "disabled" }, approval_policy: "never" } } },
    { type: "permission-mode", sessionId: first, permissionMode: "plan" },
  ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const value = value => ({ value, source: "native_session" });
  for (const [agentType, nativeSessionId, expected] of [
    ["codex", second, { sandbox: value("danger-full-access"), approvalPolicy: value("never") }],
    ["codex", first, { sandbox: value("read-only"), approvalPolicy: value("on-request") }],
    ["claude", first, { permissionMode: value("plan") }],
    ["codex", second, { sandbox: value("danger-full-access"), approvalPolicy: value("never") }],
    ["codex", first, { sandbox: value("read-only"), approvalPolicy: value("on-request") }],
  ]) {
    assert.deepEqual(await readNativePreferences({ agentType, nativeSessionId, homeDirectory: home }, { files: [{ file }] }), expected);
  }
});

test("Codex settings changes supersede old turns, refresh the cache and preserve panel overrides", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-preferences-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "session.jsonl");
  const id = "2caf36e0-287d-4040-bede-9ba428c0cf98";
  const record = { agentType: "codex", homeDirectory: home, nativeSessionId: id, sandbox: "read-only", approvalPolicy: "on-request" };
  const read = async (current = record) => resolvedPreferences(current, await readNativePreferences(current, { files: [{ file }] }));
  const settings = (values, threadId) => ({ type: "event_msg", payload: { type: "thread_settings_applied", thread_id: threadId, thread_settings: values } });
  const append = entry => appendFile(file, JSON.stringify(entry) + "\n");
  await writeFile(path.join(home, "config.toml"), 'model = "old-config-model"\nsandbox_mode = "read-only"\napproval_policy = "on-request"');
  await writeFile(file, JSON.stringify({ type: "turn_context", payload: { model: "old-turn-model", effort: "high", sandbox_policy: { type: "read-only" }, approval_policy: "on-request" } }) + "\n");
  assert.equal((await read()).sandbox, "read-only");
  await append(settings({ model: "new-model", reasoning_effort: "xhigh", permission_profile: { type: "disabled" },
    active_permission_profile: { id: ":danger-full-access" }, approval_policy: "never", cwd: "private-path" }));
  await append(settings({ model: "foreign-model", permission_profile: { type: "managed" },
    active_permission_profile: { id: ":read-only" }, approval_policy: "untrusted" }, "another-thread"));
  const full = await read();
  assert.equal(full.model, "new-model");
  assert.equal(full.effort, "xhigh");
  assert.equal(full.sandbox, "danger-full-access");
  assert.equal(full.approvalPolicy, "never");
  assert.equal(full.sources.sandbox, "native_session");
  assert.deepEqual(cliPreferenceArgs("codex", full), ["-c", 'model_reasoning_effort="xhigh"', "--sandbox", "danger-full-access", "--ask-for-approval", "never"]);
  assert.doesNotMatch(JSON.stringify(full), /private-|foreign-/);
  const panel = { ...record, sandbox: "read-only", approvalPolicy: "untrusted",
    preferenceOverrides: { sandbox: "danger-full-access", approvalPolicy: "never" } };
  assert.equal((await read(panel)).sandbox, "read-only");
  assert.equal((await read(panel)).approvalPolicy, "untrusted");
  await append(settings({ permission_profile: { type: "managed" }, active_permission_profile: { id: ":workspace" }, approval_policy: "on-request" }, id));
  const changed = await read(panel);
  assert.equal(changed.sandbox, "workspace-write");
  assert.equal(changed.approvalPolicy, "on-request");
  await append({ type: "turn_context", payload: { sandbox_policy: { type: "read-only" }, approval_policy: "never" } });
  assert.equal((await read()).sandbox, "read-only", "later legacy turn context remains supported");
  assert.equal((await read()).approvalPolicy, "never");
});

test("native restricted and custom Codex profiles cannot fall back to an old full-access choice", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "bridge-codex-preferences-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, "session.jsonl");
  const record = { agentType: "codex", homeDirectory: home, sandbox: "danger-full-access", approvalPolicy: "never", fullAccess: true,
    preferenceOverrides: { sandbox: null, approvalPolicy: null } };
  const restricted = { type: "managed", network: "restricted", file_system: { type: "restricted",
    entries: [{ access: "read", path: { type: "special", value: { kind: "root" } } }] } };
  for (const [profile, active, expected] of [
    [restricted, undefined, "read-only"],
    [restricted, { id: ":read-only" }, "read-only"],
    [restricted, { id: "custom", extends: ":danger-full-access" }, "managed"],
    [{ type: "managed", network: "restricted", file_system: { type: "unrestricted" } }, undefined, "managed"],
    [{ type: "external", network: "restricted" }, undefined, "external"],
    [{ type: "future-profile", network: "restricted" }, undefined, "future-profile"],
  ]) {
    await appendFile(file, JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: {
      permission_profile: profile, active_permission_profile: active, approval_policy: "on-request" } } }) + "\n");
    const observed = await readNativePreferences(record, { files: [{ file }] });
    const result = resolvedPreferences(record, observed);
    assert.equal(result.sandbox, expected);
    assert.equal(result.approvalPolicy, "on-request");
    assert.deepEqual(cliPreferenceArgs("codex", result), [...(expected === "read-only" ? ["--sandbox", "read-only"] : []), "--ask-for-approval", "on-request"]);
    if (expected === "managed") {
      const panel = resolvedPreferences({ ...record, sandbox: "workspace-write", preferenceOverrides: { sandbox: "managed" } }, observed);
      assert.equal(panel.sandbox, "workspace-write", "an explicit later panel edit can still replace the native choice");
    }
  }
});
