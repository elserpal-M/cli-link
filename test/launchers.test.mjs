import "./support/test-temp.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, realpath, rm } from "node:fs/promises";

// The Windows wrappers must resolve their entry point next to themselves and use
// the Node on PATH, so a checkout works on any machine and drive. These tests run
// the real wrapper files against local stub entry points: no provider traffic, no
// bridge store, and no coordinator scheduling.

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const skip = windows ? false : "The .cmd wrappers only apply to Windows.";
const prefix = "kelivo launchers ";

const stub = `import { writeFileSync } from "node:fs";
writeFileSync(process.env.LAUNCHER_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
if (process.env.LAUNCHER_STDOUT) process.stdout.write(process.env.LAUNCHER_STDOUT);
process.exit(Number(process.env.LAUNCHER_EXIT ?? "0"));
`;

// Only ever delete a directory this test created inside the real temporary root.
async function removeTemporary(directory) {
  const [target, root] = await Promise.all([realpath(directory), realpath(os.tmpdir())]);
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to remove ${target}: it is outside the temporary root.`);
  }
  if (!path.basename(target).startsWith(prefix)) {
    throw new Error(`Refusing to remove ${target}: it is not one of this test's directories.`);
  }
  await rm(target, { recursive: true, force: true });
}

// A copy of the wrapper in a path containing spaces, beside a stub src/ entry point.
async function installation(wrapper, entry) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(directory, "src"));
  await Promise.all([
    copyFile(path.join(repository, wrapper), path.join(directory, wrapper)),
    writeFile(path.join(directory, "src", entry), stub),
  ]);
  return { directory, wrapper: path.join(directory, wrapper), record: path.join(directory, "record.json") };
}

// cmd.exe /s /c strips one surrounding pair of quotes and runs the rest verbatim,
// so quoted arguments survive without Node's backslash escaping.
function run(target, args, { cwd, env } = {}) {
  const line = [`"${target.wrapper}"`, ...args.map((value) => `"${value}"`)].join(" ");
  return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
    cwd: cwd ?? repository,
    encoding: "utf8",
    windowsVerbatimArguments: true,
    env: { ...process.env, LAUNCHER_RECORD: target.record, ...env },
  });
}

test("the wrappers carry no absolute machine path", async () => {
  for (const wrapper of ["run-bridge-mcp.cmd", "run-coordinator.cmd"]) {
    const content = await readFile(path.join(repository, wrapper), "utf8");
    assert.doesNotMatch(content, /[A-Za-z]:[\\/]/, `${wrapper} still pins an absolute path.`);
    assert.match(content, /%~dp0/, `${wrapper} does not resolve its own directory.`);
  }
});

test("the coordinator wrapper runs the entry beside it from any working directory", { skip }, async () => {
  const target = await installation("run-coordinator.cmd", "coordinator.mjs");
  try {
    const result = run(target, ["--project", "a project id"], { cwd: os.tmpdir() });
    assert.equal(result.status, 0, result.stderr);
    const record = JSON.parse(await readFile(target.record, "utf8"));
    assert.deepEqual(record.argv, ["--project", "a project id"]);
    assert.equal(await realpath(record.cwd), await realpath(os.tmpdir()));
  } finally {
    await removeTemporary(target.directory);
  }
});

test("the coordinator wrapper forwards flags, values and spaces unchanged", { skip }, async () => {
  const target = await installation("run-coordinator.cmd", "coordinator.mjs");
  const args = ["--project", "existing-workspace", "--root", "C:\\a root with spaces\\shared", "--once", "--execute"];
  try {
    const result = run(target, args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(target.record, "utf8")).argv, args);
  } finally {
    await removeTemporary(target.directory);
  }
});

test("the wrappers return the entry point's own nonzero exit code", { skip }, async () => {
  for (const [wrapper, entry] of [["run-coordinator.cmd", "coordinator.mjs"], ["run-bridge-mcp.cmd", "server.mjs"]]) {
    const target = await installation(wrapper, entry);
    try {
      assert.equal(run(target, [], { env: { LAUNCHER_EXIT: "3" } }).status, 3, `${wrapper} lost the exit code.`);
    } finally {
      await removeTemporary(target.directory);
    }
  }
});

test("the Bridge MCP wrapper adds nothing of its own to stdout", { skip }, async () => {
  const target = await installation("run-bridge-mcp.cmd", "server.mjs");
  try {
    const result = run(target, [], { env: { LAUNCHER_STDOUT: '{"jsonrpc":"2.0"}' } });
    assert.equal(result.status, 0, result.stderr);
    // A wrapper banner or echoed command line here would corrupt the MCP stdio stream.
    assert.equal(result.stdout, '{"jsonrpc":"2.0"}');
  } finally {
    await removeTemporary(target.directory);
  }
});
