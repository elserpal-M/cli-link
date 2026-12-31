import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { temporaryDirectory } from "./support/temporary-directory.mjs";

test("fixture and child process tests load the temp setup before their other imports", () => {
  for (const name of readdirSync(import.meta.dirname, { recursive: true })) {
    if (!name.endsWith(".test.mjs")) continue;
    const source = readFileSync(path.join(import.meta.dirname, name), "utf8");
    if (!/\b(?:tmpdir|mkdtemp(?:Sync)?|node:child_process)\b|support\/temporary-directory|fixtures\/portable-package/.test(source)) continue;
    const first = source.match(/^import\s+["']([^"']+)["']/m);
    assert.ok(first && !/^import\s/m.test(source.slice(0, first.index)), name);
    assert.equal(path.resolve(import.meta.dirname, path.dirname(name), first[1]), path.join(import.meta.dirname, "support/test-temp.mjs"), name);
  }
});

test("the worker and its children share the same isolated temporary directory", () => {
  const root = tmpdir();
  assert.match(path.basename(root), /^run-[a-zA-Z0-9]{6}$/);
  const child = spawnSync(process.execPath, ["-e", 'console.log(JSON.stringify([require("node:os").tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]))'],
    { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [root, root, root, root]);
});

test("a test process cleans only its own directory on success and failure", async () => {
  const parent = await temporaryDirectory("test root 目录-");
  const setup = new URL("./support/test-temp.mjs", import.meta.url).href;
  writeFileSync(path.join(parent, "keep"), "sibling");
  const runs = new Set();
  for (const code of [0, 1]) {
    const child = spawnSync(process.execPath, ["--import", setup, "-e", [
      'const dir = require("node:os").tmpdir()',
      'require("node:fs").writeFileSync(require("node:path").join(dir, "fixture"), "test")',
      'console.log(dir)',
      'process.exitCode = ' + code,
    ].join("\n")], { env: { ...process.env, CLI_LINK_TEST_TEMP_ROOT: parent }, encoding: "utf8", windowsHide: true });
    assert.equal(child.status, code, child.stderr);
    const dir = child.stdout.trim();
    assert.equal(path.dirname(dir), realpathSync.native(parent));
    assert.deepEqual(readdirSync(parent), ["keep"]);
    runs.add(dir);
  }
  assert.equal(runs.size, 2);
});
