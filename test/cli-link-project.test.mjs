import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/cli-link-project.mjs", import.meta.url));
const config = { schemaVersion: 1, project: "old", dataRoot: "data", port: 4318,
  installationId: "11111111-1111-4111-8111-111111111111" };
const workflow = status => ({ schemaVersion: 2, revision: 1, agents: [], packets: [],
  tasks: [{ schemaVersion: 1, project: "old", id: "private-task", status }],
  messages: [{ schemaVersion: 1, project: "old", id: "private-message", body: "private-text" }] });

function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-inspection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const at = relative => path.join(root, relative);
  const write = async (relative, value) => {
    await mkdir(path.dirname(at(relative)), { recursive: true });
    await writeFile(at(relative), JSON.stringify(value));
  };
  const tree = async (relative = "") => {
    const results = [];
    const entries = await readdir(at(relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) results.push([name, await tree(name)]);
      else results.push([name, await readFile(at(name), "utf8")]);
    }
    return results;
  };
  await write("installed/install.json", { bootstrapVersion: 1, product: "agent-bridge-portable" });
  const args = ["--install-root", at("installed")];
  return { at, write, tree, args,
    inspect: () => run("inspect", ...args),
    migrate: (...extra) => run("migrate", "--dry-run", ...args, "--from", "old", "--to", "new", ...extra) };
}

test("inspect lists only supported project storage in the configured external root", async t => {
  const f = await fixture(t);
  await f.write("installed/config.json", { ...config, dataRoot: "../private external" });
  await f.write("private external/old/workflow-state.json", "malformed private-text and not read");
  await f.write("private external/.runtime/terminals/old/" + config.installationId + ".json", {
    schemaVersion: 1, project: "old", id: config.installationId, agentType: "codex", revision: 1, status: "exited",
    runId: null, history: [], requests: [], title: "private-terminal",
  });
  await f.write("private external/.runtime/scheduled-sends/other/records.json", "not read");
  await f.write("private external/.runtime/antigravity-app/chats/unknown/private-thread.json", "not read");
  const before = await f.tree();
  const result = f.inspect();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), { defaultProject: "old", dataLocation: "external", projects: [
    { project: "old", locations: ["workflow", "terminals"], receiptCounts: { terminalRequests: 0, terminalDeletions: 0 } },
    { project: "other", locations: ["scheduledSends"] },
  ], blockers: [] });
  assert.doesNotMatch(result.out, /private|11111111/);
  assert.deepEqual(await f.tree(), before);
});

test("dry run reports review and destination conflicts without moving or revealing task records", async t => {
  const f = await fixture(t);
  await f.write("installed/config.json", config);
  const taskFile = "installed/data/old/workflow-state.json";
  await f.write(taskFile, workflow("completed"));
  let before = await f.tree();
  const ready = f.migrate();
  assert.equal(ready.code, 0, ready.err);
  assert.deepEqual(JSON.parse(ready.out).directories, [{ kind: "workflow", from: "old", to: "new" }]);
  assert.equal(JSON.parse(ready.out).dryRun, true);
  assert.deepEqual(await f.tree(), before);
  await f.write(taskFile, workflow("awaiting_review"));
  await mkdir(f.at("installed/data/NEW"));
  before = await f.tree();
  const blocked = f.migrate();
  assert.equal(blocked.code, 2, blocked.err);
  assert.deepEqual(JSON.parse(blocked.out).blockers, [
    { code: "target_project_exists", location: "new" }, { code: "active_project_task", location: "old" },
  ]);
  assert.doesNotMatch(blocked.out, /private-|11111111/);
  assert.deepEqual(await f.tree(), before);
});

test("commands reject missing config or data without initializing either", async t => {
  const f = await fixture(t);
  let before = await f.tree();
  for (const result of [f.inspect(), f.migrate()])
    assert.deepEqual(result, { code: 1, out: "", err: "installation_config_missing\n" });
  assert.deepEqual(await f.tree(), before);
  await f.write("installed/config.json", config);
  before = await f.tree();
  for (const result of [f.inspect(), f.migrate()]) {
    assert.equal(result.code, 2, result.err);
    assert.deepEqual(JSON.parse(result.out).blockers, [{ code: "data_root_missing", location: "" }]);
  }
  assert.deepEqual(await f.tree(), before);
  assert.deepEqual(run("inspect", "--install-root", f.at("absent")), { code: 1, out: "", err: "installation_not_found\n" });
  assert.deepEqual(await f.tree(), before);
});

test("command rejects mutation flags and an invalid or overlapping configuration", async t => {
  const f = await fixture(t);
  await f.write("installed/config.json", { ...config, project: ["old"] });
  const before = await f.tree();
  for (const args of [["inspect"], ["inspect", ...f.args, "--install-root", f.at("absent")],
    ["inspect", ...f.args, "--dry-run"], ["inspect", ...f.args, "extra"], ["switch", ...f.args],
    ["migrate", ...f.args, "--from", "old", "--to", "new"],
    ["migrate", "--dry-run", ...f.args, "--from", "old", "--to", "new", "--apply"]]) {
    const result = run(...args);
    assert.equal(result.code, 1);
    assert.equal(result.out, "");
    assert.match(result.err, /^invalid_project_arguments\n/);
  }
  assert.deepEqual(f.inspect(), { code: 1, out: "", err: "invalid_installation_config\n" });
  assert.deepEqual(await f.tree(), before);
  await f.write("installed/config.json", { ...config, dataRoot: "state" });
  assert.deepEqual(f.inspect(), { code: 1, out: "", err: "program_data_overlap\n" });
  await f.write("installed/config.json", config);
  for (const target of ["../other", "OLD", "COM1"]) {
    const result = run("migrate", "--dry-run", ...f.args, "--from", "old", "--to", target);
    assert.deepEqual(result, { code: 1, out: "", err: "invalid_project_rename\n" });
  }
});

test("inspection rejects linked installation and configuration paths and linked storage", async t => {
  const f = await fixture(t);
  await mkdir(f.at("external"));
  await symlink(f.at("installed"), f.at("linked"), "junction");
  assert.deepEqual(run("inspect", "--install-root", f.at("linked")), { code: 1, out: "", err: "unsafe_installation_path\n" });
  await symlink(f.at("external"), f.at("installed/config.json"), "junction");
  assert.deepEqual(f.inspect(), { code: 1, out: "", err: "unsafe_installation_path\n" });
  await rm(f.at("installed/config.json"));
  await f.write("installed/config.json", config);
  await symlink(f.at("external"), f.at("installed/data"), "junction");
  const result = f.inspect();
  assert.equal(result.code, 2, result.err);
  assert.deepEqual(JSON.parse(result.out).blockers, [{ code: "unsafe_project_path", location: "" }]);
  assert.deepEqual(await readdir(f.at("external")), []);
});

test("inspect and dry run count terminal receipts, block unsettled or malformed records, and never publish rewrites", async t => {
  const f = await fixture(t), base = "installed/data/.runtime/terminals/old/";
  await f.write("installed/config.json", config);
  const id = config.installationId, deleted = "22222222-2222-4222-8222-222222222222";
  const fingerprint = "a".repeat(64);
  const terminal = { schemaVersion: 1, id, project: "old", agentType: "codex", revision: 1, status: "exited",
    history: [], runId: null, requests: [{ id: "private-action", action: "recovery_configured", runId: null, fingerprint }] };
  const removal = { requestId: "private-removal", fingerprint, terminal: { id: deleted, project: "old", agentType: "codex",
    revision: 2, nativeSessionId: id, status: "exited" } };
  await f.write(base + id + ".json", terminal);
  await f.write(base + deleted + ".deleted", removal);
  const check = async code => {
    const before = await f.tree();
    for (const run of [f.inspect, f.migrate]) {
      const result = run();
      assert.equal(result.code, code ? 2 : 0, result.err);
      assert.doesNotMatch(result.out, /private-|11111111|22222222|a{64}|fingerprint|rewrites|sha256/);
      const report = JSON.parse(result.out);
      if (code) assert.ok(report.blockers.some(row => row.code === code && row.location === ".runtime/terminals/old"));
      else {
        const counts = report.receiptCounts ?? report.projects[0].receiptCounts;
        assert.equal(counts.terminalRequests, 1);
        assert.equal(counts.terminalDeletions, 1);
        assert.deepEqual(report.blockers, []);
      }
    }
    assert.deepEqual(await f.tree(), before);
  };
  await check();
  await f.write(base + id + ".json", { ...terminal, requests: [{ ...terminal.requests[0], action: "session_pending" }] });
  await check("active_terminal_request_receipt");
  await f.write(base + id + ".json", terminal);
  await f.write(base + deleted + ".deleted", { ...removal, terminal: { ...removal.terminal, status: "running" } });
  await check("unsettled_terminal_deletion_receipt");
  await writeFile(f.at(base + deleted + ".deleted"), "{");
  await check("invalid_terminal_deletion_receipt");
});
