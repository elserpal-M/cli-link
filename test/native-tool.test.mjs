import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { callNativeTool } from "../scripts/native-tool.mjs";
import { registerAgent, createTask, getTask } from "../src/workflow.mjs";

test("a Codex shell helper uses only its own current run and home", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-codex-shell-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const terminalId = randomUUID(), runId = randomUUID(), project = "shell", agentId = "terminal-codex-" + terminalId;
  const home = path.join(root, "home"), registry = path.join(root, ".runtime", "terminals", project);
  await mkdir(registry, { recursive: true }); await mkdir(home);
  const record = { schemaVersion: 1, id: terminalId, project, agentType: "codex", agentId, runId, status: "running",
    homeDirectory: home, runnerPid: process.ppid, cliPid: process.pid };
  await writeFile(path.join(registry, terminalId + ".json"), JSON.stringify(record));
  const env = { ...process.env, CODEX_HOME: home, KELIVO_BRIDGE_RUN_ID: runId };
  const codexWindow = { root, project, terminalId };
  await createTask(root, { project, taskId: "one", title: "Fixture", goal: "Original shell read" });
  const get = (environment, extra = {}) => callNativeTool("cli_link_get_task", { taskId: "one", ...extra }, { env: environment, codexWindow });
  assert.equal((await get(env)).result.result.id, "one");
  await assert.rejects(get({ ...env, KELIVO_BRIDGE_RUN_ID: undefined }), /native_tool_stale_run/);
  await assert.rejects(get({ ...env, KELIVO_BRIDGE_RUN_ID: randomUUID() }), /native_tool_stale_run/);
  await assert.rejects(get({ ...env, CODEX_HOME: path.join(root, "other") }), /native_tool_stale_run/);
  await assert.rejects(get(env, { project: "other" }), /native_tool_wrong_project/);
  const mcpChildId = randomUUID();
  await writeFile(path.join(registry, terminalId + ".json"), JSON.stringify({ ...record, mcpChildId }));
  await assert.rejects(get(env), /native_tool_stale_run/);
  assert.equal((await get({ ...env, KELIVO_BRIDGE_CHILD_ID: mcpChildId })).result.result.id, "one");
  await writeFile(path.join(registry, terminalId + ".json"), JSON.stringify({ ...record, status: "exited" }));
  await assert.rejects(get(env), error => error.code === "terminal_execution_unconfirmed");
});

test("native fallback reads the same task and schema while retaining stale revision and run checks", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-native-tool-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, "store"), project = "native-tool", agentId = "terminal-antigravity-fixture";
  await mkdir(root); await registerAgent(root, { project, agentId, agentType: "antigravity", runtime: "external" });
  await registerAgent(root, { project, agentId: "controller", agentType: "codex", runtime: "desktop" });
  const task = await createTask(root, { project, taskId: "one", title: "Fixture", goal: "Read only fixture",
    kind: "research", targetAgentId: agentId, replyToAgentId: "controller", maxAttempts: 1 });
  const configFile = path.join(directory, "mcp.json"), runId = randomUUID(), terminalId = randomUUID();
  const config = { mcpServers: { cli_link: { command: process.execPath, args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url))], env: {
    KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: project, KELIVO_BRIDGE_AGENT_ID: agentId,
    KELIVO_BRIDGE_TERMINAL_ID: terminalId, KELIVO_BRIDGE_RUN_ID: runId, CLI_LINK_CLIENT: "antigravity",
  } } } };
  await writeFile(configFile, JSON.stringify(config));
  const env = { ...process.env, CLI_LINK_NATIVE_MCP_CONFIG: configFile, CLI_LINK_NATIVE_RUN_ID: runId };
  const run = (...args) => promisify(execFile)(process.execPath, [fileURLToPath(new URL("../scripts/native-tool.mjs", import.meta.url)), ...args], { env, windowsHide: true });
  const read = await callNativeTool("cli_link_get_task", { taskId: task.id }, { env });
  assert.equal(read.isError, false); assert.equal(read.result.result.id, task.id);
  const argumentsFile = path.join(directory, "powershell-args.json");
  await writeFile(argumentsFile, "\uFEFF" + JSON.stringify({ taskId: task.id }));
  const cli = await run("cli_link_get_task", argumentsFile);
  assert.equal(JSON.parse(cli.stdout).result.result.id, task.id);
  const listing = await run("--list");
  const catalog = JSON.parse(listing.stdout);
  assert.equal(catalog.isError, false);
  assert.ok(catalog.result.tools.includes("cli_link_save_checkpoint"));
  assert.ok(catalog.result.tools.includes("cli_link_receive_task_instructions"));
  assert.ok(catalog.result.tools.every(name => typeof name === "string" && name.startsWith("cli_link_")));
  assert.deepEqual(Object.keys(catalog.result), ["tools"]);
  await assert.rejects(callNativeTool("--list", {}, { env: { ...env, CLI_LINK_NATIVE_RUN_ID: randomUUID() } }), /native_tool_stale_run/);
  const nextFile = path.join(directory, "reload.json"), replacement = structuredClone(config);
  const childId = replacement.mcpServers.cli_link.env.KELIVO_BRIDGE_CHILD_ID = randomUUID();
  await writeFile(nextFile, JSON.stringify(replacement));
  const oldShell = { ...env, CLI_LINK_NATIVE_MCP_CONFIG: nextFile };
  await assert.rejects(callNativeTool("--list", {}, { env: oldShell }), /native_tool_stale_run/);
  assert.equal((await callNativeTool("--list", {}, { env: { ...oldShell, KELIVO_BRIDGE_CHILD_ID: childId } })).isError, false);
  const schema = await callNativeTool("cli_link_claim_task", {}, { env, schema: true });
  assert.ok(schema.result.inputSchema.properties.expectedRevision);
  assert.equal(schema.result.name, "cli_link_claim_task");
  await assert.rejects(callNativeTool("cli_link_get_task", { taskId: task.id }, { env: { ...env, CLI_LINK_NATIVE_RUN_ID: randomUUID() } }), /native_tool_stale_run/);
  await assert.rejects(callNativeTool("cli_link_get_task", { project: "other", taskId: task.id }, { env }), /native_tool_wrong_project/);
  const claim = await callNativeTool("cli_link_claim_task", { taskId: task.id, agentId, expectedRevision: task.revision }, { env });
  assert.equal(claim.isError, true); // No live terminal/run exists; fallback must not weaken the server check.
  const unchanged = await getTask(root, project, task.id);
  assert.equal(unchanged.status, "pending"); assert.equal(unchanged.attempts, 0);

  await t.test("PowerShell JSON arguments preserve Unicode through the checkpoint and result", async () => {
    const registry = path.join(root, ".runtime", "terminals", project);
    await mkdir(registry, { recursive: true });
    await writeFile(path.join(registry, terminalId + ".json"), JSON.stringify({ schemaVersion: 1, id: terminalId,
      project, agentId, agentType: "antigravity", runId, status: "running", runnerPid: process.ppid, cliPid: process.pid }));
    await writeFile(argumentsFile, JSON.stringify({ taskId: task.id, expectedRevision: task.revision, agentId }));
    const claimed = JSON.parse((await run("cli_link_claim_task", argumentsFile)).stdout).result.result;
    const summary = "\u68c0\u67e5\u70b9 \u{1f319} \\u4e2d";
    const checkpoint = JSON.stringify({ taskId: task.id, agentId, expectedRevision: claimed.revision, attempt: 1, summary });
    const utf16le = Buffer.from("\uFEFF" + checkpoint, "utf16le"), invalidUtf8 = Buffer.from(checkpoint);
    const firstNonAscii = invalidUtf8.findIndex(byte => byte >= 0x80);
    assert.notEqual(firstNonAscii, -1);
    invalidUtf8[firstNonAscii] = 0xff;
    const stateFile = path.join(root, project, "workflow-state.json"), before = await readFile(stateFile);
    for (const damaged of [invalidUtf8, utf16le.subarray(0, -1), Buffer.from("{")]) {
      await writeFile(argumentsFile, damaged);
      await assert.rejects(run("cli_link_save_checkpoint", argumentsFile), error =>
        error.code === 1 && error.stderr.includes("native_tool_invalid_arguments_file"));
      assert.deepEqual(await readFile(stateFile), before);
    }
    await writeFile(argumentsFile, utf16le);
    await run("cli_link_save_checkpoint", argumentsFile);
    const held = await getTask(root, project, task.id);
    assert.equal(held.checkpoint.summary, summary); assert.equal(held.attempts, 1);
    const outcome = JSON.stringify({ taskId: task.id, expectedRevision: held.revision, status: "completed", summary });
    await writeFile(argumentsFile, Buffer.from("\uFEFF" + outcome, "utf16le").swap16());
    const { stdout } = await run("cli_link_update_task", argumentsFile);
    const captured = process.platform === "win32" ? new TextDecoder("gbk").decode(Buffer.from(stdout, "utf8")) : stdout;
    const finished = JSON.parse(captured).result.result;
    assert.equal(finished.task.status, "completed"); assert.equal(finished.task.attempts, 1);
    assert.equal(finished.task.summary, summary); assert.equal(finished.task.assignedAgentId, agentId);
    const state = JSON.parse(await readFile(stateFile, "utf8"));
    assert.deepEqual(state.packets.map(packet => packet.id), [finished.packet.id]);
    assert.deepEqual(state.messages.filter(row => row.packetId === finished.packet.id).map(row => row.toAgentId), ["controller"]);
  });
});
