import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { checkedTerminalHome, newTerminalHome, terminalChannelPaths, terminalHomeLayout } from "../src/terminal-home.mjs";
import { prepareCliStartup } from "../src/cli-startup.mjs";
import { inspectCodexSession } from "../src/codex-history.mjs";

const inspectScript = fileURLToPath(new URL("../scripts/inspect-terminal-homes.mjs", import.meta.url));
const invalid = { code: "invalid_cli_configuration" };
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "home-layout-"));
  const installationRoot = path.join(root, "cli"), parent = path.join(root, "new homes");
  await mkdir(installationRoot); await mkdir(parent);
  return { root, installationRoot, parent, id: randomUUID() };
}

test("the private path must exist, be absolute and be bound to one new ID", async () => {
  const { parent, installationRoot, id } = await fixture();
  const options = { terminalHomeRoot: parent, baseEnv: { CLI_LINK_TERMINAL_HOME_ROOT: "wrong" } };
  const legacy = await newTerminalHome(installationRoot, id, { baseEnv: {} });
  assert.deepEqual(legacy, { homeDirectory: path.join(installationRoot, "homes", "terminals", id) });
  const fields = await newTerminalHome(installationRoot, id, options);
  const request = terminalChannelPaths({ installationRoot, id, ...fields });
  assert.deepEqual(await readdir(parent), []);
  assert.equal(fields.homeDirectory, path.join(parent, id));
  for (const terminalHomeRoot of [".", path.parse(parent).root, path.join(parent, "missing")])
    await assert.rejects(newTerminalHome(installationRoot, id, { terminalHomeRoot }), invalid);
  await assert.rejects(checkedTerminalHome({ ...request, terminalId: randomUUID() }), invalid);
  await assert.rejects(checkedTerminalHome({ ...request, homeDirectory: installationRoot }), invalid);
  await mkdir(fields.homeDirectory);
  await assert.rejects(newTerminalHome(installationRoot, id, options), invalid);
  assert.equal(await checkedTerminalHome(request), fields.homeDirectory);
  const foreign = randomUUID(), alias = path.join(parent, foreign);
  await symlink(installationRoot, alias, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(checkedTerminalHome({ ...request, terminalId: foreign, homeDirectory: alias }), invalid);
  await assert.rejects(newTerminalHome(installationRoot, id, { terminalHomeRoot: alias }), invalid);
  assert.deepEqual(await readdir(installationRoot), []);
});

test("independent launchers share only the local choice for their exact data root", async () => {
  const { root, installationRoot, parent, id } = await fixture();
  const profile = path.join(root, "local profile"), data = path.join(root, "shared"), alt = path.join(root, "separate");
  const file = path.join(profile, "CLI-Link", "terminal-homes.json");
  const pick = (dataRoot, env = {}, extra = {}) => newTerminalHome(installationRoot, id,
    { baseEnv: { LOCALAPPDATA: profile, ...env }, ...extra }, dataRoot);
  const legacy = await pick(data);
  assert.equal(legacy.terminalHomeRoot, undefined);
  assert.deepEqual(await readdir(root), ["cli", "new homes"]);
  await mkdir(path.dirname(file), { recursive: true }); await mkdir(alt);
  const key = process.platform === "win32" ? data.toUpperCase().replaceAll("\\", "/") : data;
  const config = "\uFEFF" + JSON.stringify({ schemaVersion: 1, roots: { [key]: parent, [data + "2"]: alt } });
  await writeFile(file, config);
  assert.equal((await pick(data)).homeDirectory, path.join(parent, id));
  assert.equal((await pick(data + "2")).homeDirectory, path.join(alt, id));
  assert.deepEqual(await pick(path.join(data, "other")), legacy);
  assert.deepEqual(await pick(data, { LOCALAPPDATA: path.join(root, "another profile") }), legacy);
  assert.equal((await pick(data, { CLI_LINK_TERMINAL_HOME_ROOT: alt })).terminalHomeRoot, alt);
  assert.deepEqual(await pick(data, { CLI_LINK_TERMINAL_HOME_ROOT: "" }), legacy);
  assert.equal((await pick(data, { CLI_LINK_TERMINAL_HOME_ROOT: "unused" }, { terminalHomeRoot: alt })).terminalHomeRoot, alt);
  assert.equal(await readFile(file, "utf8"), config);
  for (const bad of ["{", "{}", "x".repeat(16385), JSON.stringify({ schemaVersion: 1, roots: { relative: parent } }),
    JSON.stringify({ schemaVersion: 1, roots: { [key]: "missing" } }),
    JSON.stringify({ schemaVersion: 1, roots: { [key]: parent, [data + path.sep]: alt } })]) {
    await writeFile(file, bad);
    await assert.rejects(pick(data), invalid);
    assert.equal((await pick(data, { CLI_LINK_TERMINAL_HOME_ROOT: parent })).terminalHomeRoot, parent);
  }
  assert.deepEqual(await readdir(parent), []);
  assert.deepEqual(await readdir(installationRoot), []);
});

test("saved startup settings and Codex session lookup follow the recorded custom root only", async () => {
  const { root, installationRoot, parent, id } = await fixture();
  const fields = await newTerminalHome(installationRoot, id, { terminalHomeRoot: parent });
  const record = { id, installationRoot, ...fields, agentType: "codex", cwd: root, nativeSessionId: randomUUID(),
    startup: { mode: "saved", trustWorkspace: true }, sandbox: "workspace-write", approvalPolicy: "on-request" };
  const dir = path.join(record.homeDirectory, "sessions", "2026", "12", "10");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(record.homeDirectory, "config.toml"), "");
  await prepareCliStartup(record);
  assert.match(await readFile(path.join(record.homeDirectory, "config.toml"), "utf8"), /trusted/);
  await writeFile(path.join(dir, "rollout-" + record.nativeSessionId + ".jsonl"),
    JSON.stringify({ type: "session_meta", payload: { id: record.nativeSessionId, cwd: root, source: "cli" } }) + "\n");
  assert.equal((await inspectCodexSession(record)).state, "saved");
  assert.equal(terminalHomeLayout(record).expected, fields.homeDirectory);
  await assert.rejects(inspectCodexSession({ ...record, terminalHomeRoot: installationRoot }), { code: "invalid_session" });
  assert.deepEqual(await readdir(installationRoot), []);
});

test("offline inventory keeps every directory, including referenced, unregistered and removed windows", async () => {
  const { root, parent, installationRoot } = await fixture(), project = "fixture";
  const data = path.join(root, "data"), registry = path.join(data, ".runtime", "terminals", project);
  await mkdir(registry, { recursive: true }); await mkdir(path.join(data, project));
  const rows = [];
  for (const patch of [{ status: "running" }, { nativeSessionId: randomUUID() }, { recover: true }, {}, {}, {}, {}]) {
    const id = randomUUID();
    const row = { schemaVersion: 1, project, id, installationRoot, terminalHomeRoot: parent, homeDirectory: path.join(parent, id),
      agentId: "agent-" + rows.length, status: "exited", ...patch };
    await mkdir(row.homeDirectory);
    if (rows.length < 5) await writeFile(path.join(registry, id + ".json"), JSON.stringify(row));
    if (rows.length === 5) await writeFile(path.join(registry, id + ".deleted"), "opaque");
    rows.push(row);
  }
  const marker = path.join(rows[1].homeDirectory, "state_5.sqlite-wal");
  await writeFile(marker, "opaque-marker");
  const workflow = path.join(data, project, "workflow-state.json");
  await writeFile(workflow, JSON.stringify({ schemaVersion: 2, revision: 1, agents: [], packets: [],
    tasks: [{ id: "t", status: "blocked", assignedAgentId: rows[3].agentId }],
    messages: [{ toAgentId: rows[4].agentId, body: "private-payload" }] }));
  const before = await readFile(workflow);
  const run = async () => (await promisify(execFile)(process.execPath, [inspectScript, "--data-root", data, "--terminals", parent],
    { windowsHide: true })).stdout;
  const raw = await run();
  assert.doesNotMatch(raw, /private-payload|opaque-marker|homeDirectory|nativeSessionId|agent-\d/);
  const report = JSON.parse(raw);
  const evidence = i => report.entries.find(e => e.terminalId === rows[i].id).evidence;
  assert.equal(report.readOnly, true);
  assert.equal(report.entries.length, 7);
  assert.ok(report.entries.every(e => e.retain === true));
  for (const [i, expected] of ["process_check", "session_binding", "reference", "task_or_mail", "task_or_mail", "removal_receipt", "unknown"].entries())
    assert.ok(evidence(i).includes(expected), expected);
  assert.ok(evidence(1).includes("native_data"));
  assert.deepEqual(await readFile(workflow), before);
  assert.equal(await readFile(marker, "utf8"), "opaque-marker");
  assert.deepEqual(await readdir(path.join(data, project)), ["workflow-state.json"]);
  await writeFile(workflow, "{");
  assert.ok(JSON.parse(await run()).entries.every(row => row.evidence.includes("unknown")));
});
