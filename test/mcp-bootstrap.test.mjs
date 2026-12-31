import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, lstat, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { temporary } from "../fixtures/portable-package.mjs";
import { finalizePackage } from "../scripts/build-portable.mjs";
import { installMcpEntry } from "../scripts/install-mcp-entry.mjs";
import { fileHash, listFiles, readJson, removeOwned, stageRelease, validatePortablePackage, validateRelease } from "../src/portable-package.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";

async function copyTree(from, to) {
  // The real server does not load the dashboard's thousands of Lucide assets.
  // Keep this fixture focused on executable server code and its dependencies.
  const files = (await listFiles(from)).filter(name => !name.startsWith("lucide/"));
  const folders = [...new Set(files.map(name => path.dirname(path.join(to, name))))];
  for (const folder of folders) await mkdir(folder, { recursive: true });
  await Promise.all(Array.from({ length: 16 }, async (_, start) => {
    for (let i = start; i < files.length; i += 16) await copyFile(path.join(from, files[i]), path.join(to, files[i]));
  }));
}

async function makeRunnable(directory, version) {
  const payload = path.join(directory, "payload");
  await mkdir(path.join(payload, "runtime"), { recursive: true });
  await copyFile(process.execPath, path.join(payload, "runtime/node.exe"));
  await writeFile(path.join(payload, "runtime/LICENSE"), "Test fixture uses the host Node runtime.\n");
  for (const folder of ["src", "node_modules"]) await copyTree(path.join(source, folder), path.join(payload, "app", folder));
  for (const name of ["scripts/start-portable.mjs", "scripts/apply-portable-update.mjs", "scripts/install-mcp-entry.mjs", "portable/MCP.cmd", "portable/mcp-runtime.ps1", "portable/mcp-launcher.mjs"]) {
    const target = path.join(payload, "app", name);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(source, name), target);
  }
  const metadata = await readJson(path.join(source, "package.json"));
  await writeFile(path.join(payload, "app/package.json"), JSON.stringify({ ...metadata, version }));
  return finalizePackage(directory, { version, nodeVersion: process.version });
}

function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^KELIVO_|^CLI_LINK_MCP_|^NODE_OPTIONS$/i.test(key)));
  // Neither a global Node nor PowerShell on PATH is available to the wrapper.
  for (const key of Object.keys(env)) if (/^path$/i.test(key)) delete env[key];
  return { ...env, PATH: path.join(process.env.SystemRoot, "System32"), ...extra };
}

async function connect(command, cwd, env = cleanEnv()) {
  const transport = new StdioClientTransport({ command: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", "call", command], cwd, env, stderr: "pipe" });
  let stderr = "";
  transport.stderr.on("data", chunk => { stderr += chunk; });
  const client = new Client({ name: "stable-entry-test", version: "1.0.0" });
  const protocolErrors = [];
  client.onerror = error => protocolErrors.push(error);
  let stage = "initialize";
  try {
    // Allow complete release hashing and cold Windows executable/module loading.
    await client.connect(transport, { timeout: 60000 });
    stage = "tools/list";
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === "cli_link_get_task"));
    stage = "cli_link_list_tasks";
    const result = await client.callTool({ name: "cli_link_list_tasks", arguments: { project: "mcp-test" } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(protocolErrors, [], "stdout must contain only MCP messages");
    return { version: client.getServerVersion().version, stderr, result, client, transport };
  } catch (error) { await client.close(); throw new Error(`${stage}: ${error.message}\n${stderr}`, { cause: error }); }
}

async function runCommand(command, cwd, env = cleanEnv()) {
  const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", "call", command],
    { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill(), 30000);
  try { child.stdin.end(); const [code] = await once(child, "close"); return { code, stdout, stderr }; }
  finally { clearTimeout(timer); }
}

test("stable MCP entry installs once, follows upgrades/rollback and fails closed", { skip: !windows, timeout: 600000 }, async t => {
  const scratch = await temporary(t), root = path.join(scratch, "中文 MCP & portable"), next = path.join(root, ".updates/next");
  const original = await makeRunnable(root, "1.0.0");
  const originalPointer = { releaseId: original.releaseId, manifestSha256: original.manifestSha256 };
  const firstDirectory = path.join(root, "releases", original.releaseId);
  const activePath = path.join(root, "active.json");
  await validatePortablePackage(root, "1.0.0");
  await writeFile(path.join(root, "config.json"), JSON.stringify({ schemaVersion: 1, dataRoot: "data/中文 history" }));
  const configBefore = await readFile(path.join(root, "config.json"));
  const setPointer = pointer => writeFile(activePath, JSON.stringify(pointer));
  const planned = await installMcpEntry(root);
  assert.equal(planned.status, "planned");
  await assert.rejects(lstat(path.join(root, "mcp")), { code: "ENOENT" });
  assert.equal((await installMcpEntry(root, { install: true })).status, "installed");
  assert.equal((await installMcpEntry(root, { install: true })).status, "unchanged");
  const entryBefore = await Promise.all(["MCP.cmd", "mcp-runtime.ps1", "mcp-launcher.mjs", "portable-release.mjs"].map(name => fileHash(path.join(root, "mcp", name))));
  const { prepareMcp } = await import(pathToFileURL(path.join(root, "mcp/mcp-launcher.mjs")).href);

  await t.test("read-only setup preserves config and explicit identities/data bindings", async () => {
    const configured = await prepareMcp(root, originalPointer, {});
    assert.equal(configured.dataRoot, path.join(root, "data/中文 history"));
    const external = path.join(scratch, "external data");
    assert.equal((await prepareMcp(root, originalPointer, { KELIVO_BRIDGE_ROOT: external })).dataRoot, external);
    await assert.rejects(prepareMcp(root, originalPointer, { KELIVO_BRIDGE_ROOT: "relative" }), { code: "invalid_mcp_data_root" });
    await assert.rejects(prepareMcp(root, originalPointer, { KELIVO_BRIDGE_ROOT: firstDirectory }), { code: "program_data_overlap" });
    assert.deepEqual(await readFile(path.join(root, "config.json")), configBefore);
    await assert.rejects(lstat(path.join(root, "data")), { code: "ENOENT" });
  });

  await t.test("real MCP handshake uses bundled Node with clean stdout and caller bindings", async () => {
    const projectRoot = path.join(root, "data/中文 history/mcp-test");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(path.join(projectRoot, "project-state.md"), "Synthetic original project state\n");
    const connection = await connect(planned.command, scratch, cleanEnv({ KELIVO_BRIDGE_PROJECT: "mcp-test", KELIVO_BRIDGE_AGENT_ID: "stable-fixture" }));
    try {
      assert.equal(connection.version, "1.0.0");
      assert.doesNotMatch(connection.stderr, /CLI Link MCP .*failed/);
      assert.match(connection.client.getInstructions(), /agentId=stable-fixture/);
      const state = await connection.client.callTool({ name: "cli_link_get_project_state", arguments: { project: "mcp-test" } });
      assert.equal(state.structuredContent.result.content, "Synthetic original project state\n");
    } finally { await connection.client.close(); }
  });

  await t.test("new connections follow upgrade and rollback; an existing connection stays on its release", async () => {
    const old = await connect(planned.command, scratch);
    try {
      const updated = await makeRunnable(next, "1.1.0");
      const nextRelease = await stageRelease(root, next, "1.1.0");
      await setPointer(nextRelease.pointer);
      const current = await connect(planned.command, scratch);
      try { assert.equal(current.version, "1.1.0"); } finally { await current.client.close(); }
      assert.equal(old.version, "1.0.0");
      assert.ok((await old.client.listTools()).tools.length);
      await setPointer(originalPointer);
      const restored = await connect(planned.command, scratch);
      try { assert.equal(restored.version, "1.0.0"); } finally { await restored.client.close(); }
      assert.notEqual(updated.releaseId, original.releaseId);
      const entryAfter = await Promise.all(["MCP.cmd", "mcp-runtime.ps1", "mcp-launcher.mjs", "portable-release.mjs"].map(name => fileHash(path.join(root, "mcp", name))));
      assert.deepEqual(entryAfter, entryBefore);
      assert.deepEqual(await readFile(path.join(root, "config.json")), configBefore);
    } finally { await old.client.close(); }
  });

  await t.test("bad pointers and damaged runtime/manifest/server produce no stdout", async () => {
    for (const pointer of [null, {}, { ...originalPointer, releaseId: "../outside" }, { ...originalPointer, releaseId: "D:/outside" },
      { ...originalPointer, releaseId: [original.releaseId] }, { ...originalPointer, releaseId: "A".repeat(20) },
      { ...originalPointer, manifestSha256: "0".repeat(64) }]) {
      await setPointer(pointer);
      const result = await runCommand(planned.command, scratch);
      assert.notEqual(result.code, 0, JSON.stringify(pointer));
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /CLI Link MCP/);
    }
    await writeFile(activePath, "{broken-private-value");
    let result = await runCommand(planned.command, scratch);
    assert.notEqual(result.code, 0); assert.equal(result.stdout, ""); assert.doesNotMatch(result.stderr, /broken-private-value/);
    await setPointer(originalPointer);
    for (const relative of ["release.json", "runtime/node.exe", "app/src/server.mjs"]) {
      const file = path.join(firstDirectory, relative), saved = await readFile(file);
      try {
        await writeFile(file, "damaged-private-content");
        result = await runCommand(planned.command, scratch);
        assert.notEqual(result.code, 0, relative); assert.equal(result.stdout, "");
        assert.doesNotMatch(result.stderr, /damaged-private-content/);
      } finally { await writeFile(file, saved); }
    }
  });

  await t.test("release junctions and nested links cannot escape validation", async () => {
    await setPointer(originalPointer);
    const moved = path.join(scratch, "outside-release");
    await rename(firstDirectory, moved);
    try {
      await symlink(moved, firstDirectory, "junction");
      await assert.rejects(validateRelease(root, originalPointer), { code: "invalid_package_link" });
      const result = await runCommand(planned.command, scratch);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, "");
    } finally { await removeOwned(root, firstDirectory); await rename(moved, firstDirectory); }
    const app = path.join(firstDirectory, "app"), movedApp = path.join(scratch, "outside-app");
    await rename(app, movedApp);
    try {
      await symlink(movedApp, app, "junction");
      await assert.rejects(validateRelease(root, originalPointer), { code: "invalid_package_link" });
      const result = await runCommand(planned.command, scratch);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, "");
    } finally { await removeOwned(root, app); await rename(movedApp, app); }
  });

  await t.test("foreign entry files and corrupt config are preserved and rejected", async () => {
    await setPointer(originalPointer);
    const file = path.join(root, "mcp/MCP.cmd"), originalEntry = await readFile(file);
    try {
      await writeFile(file, "user-owned entry");
      await assert.rejects(installMcpEntry(root, { install: true }), { code: "mcp_entry_conflict" });
      assert.equal(await readFile(file, "utf8"), "user-owned entry");
    } finally { await writeFile(file, originalEntry); }
    await writeFile(path.join(root, "config.json"), "{broken-private-config");
    try {
      const result = await runCommand(planned.command, scratch);
      assert.notEqual(result.code, 0); assert.equal(result.stdout, ""); assert.doesNotMatch(result.stderr, /broken-private-config/);
    } finally { await writeFile(path.join(root, "config.json"), configBefore); }
  });
});
