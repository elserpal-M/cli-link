import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDirectoryPicker } from "../src/directory-picker.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-folder-picker-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const folder = path.join(root, "项目 space ; $(literal) ' [brackets] &");
  await mkdir(folder);
  return { root, folder };
}

test("the Windows folder chooser uses This PC for drive paths and retains the initial selection", async () => {
  const script = await readFile(new URL("../scripts/select-directory.ps1", import.meta.url), "utf8");
  assert.match(script, /if \(\$initial -notlike '\\\\\*'\) \{\s*\$dialog\.RootFolder = \[System\.Environment\+SpecialFolder\]::MyComputer\s*\}\s*\$dialog\.SelectedPath = \$initial/);
});

test("selected directories preserve Unicode and shell characters as data", async (t) => {
  const { folder } = await fixture(t);
  let invocation;
  const pick = createDirectoryPicker({ platform: "win32", run: (command, args, options, done) => {
    invocation = { command, args, options };
    queueMicrotask(() => done(null, JSON.stringify({ cancelled: false, path: folder })));
    return { kill() { throw new Error("Successful picker must not be killed"); } };
  } });
  assert.deepEqual(await pick({ initialPath: folder, language: "zh" }), { cancelled: false, path: folder });
  assert.match(invocation.command, /\\powershell\.exe$/);
  assert.equal(invocation.args.includes("-STA"), true);
  assert.equal(invocation.args.includes(folder), false, "User paths must not be interpolated into command text");
  assert.equal(invocation.args.at(-2), "-File");
  assert.equal(invocation.options.env.KELIVO_BRIDGE_DIRECTORY_INITIAL, folder);
  assert.equal(invocation.options.env.KELIVO_BRIDGE_DIRECTORY_TITLE, "选择项目文件夹");
  assert.equal(invocation.options.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(invocation.options.env.OPENAI_API_KEY, undefined);
});

test("cancel returns no path; invalid, relative, missing, and file results cannot replace a directory", async (t) => {
  const { root, folder } = await fixture(t);
  const file = path.join(root, "file.txt");
  await writeFile(file, "fixture");
  let output;
  const pick = createDirectoryPicker({ platform: "win32", run: (_command, _args, _options, done) => {
    queueMicrotask(() => done(null, output));
    return { kill() {} };
  } });
  output = JSON.stringify({ cancelled: true, path: null });
  assert.deepEqual(await pick(), { cancelled: true, path: null });
  for (const invalid of ["not json", null, { cancelled: true, path: folder },
    ...["", "relative/folder", path.join(root, "missing"), file].map((value) => ({ cancelled: false, path: value }))]) {
    output = typeof invalid === "string" ? invalid : JSON.stringify(invalid);
    await assert.rejects(pick(), { code: "directory_picker_failed" });
  }
  output = JSON.stringify({ cancelled: false, path: folder });
  assert.equal((await pick()).path, folder, "A failed selection must release the picker for retry");
});

test("an aborted picker stays busy until its own process callback completes", async () => {
  let finish;
  let kills = 0;
  const pick = createDirectoryPicker({ platform: "win32", run: (_command, _args, _options, done) => {
    finish = done;
    return { kill() { kills++; } };
  } });
  const controller = new AbortController();
  const pending = pick({ signal: controller.signal });
  const ended = assert.rejects(pending, { code: "directory_picker_cancelled" });
  await assert.rejects(pick(), { code: "directory_picker_busy" });
  controller.abort();
  assert.equal(kills, 1);
  await assert.rejects(pick(), { code: "directory_picker_busy" });
  finish(Object.assign(new Error("terminated fixture"), { killed: true }));
  await ended;
  const retry = pick();
  finish(null, JSON.stringify({ cancelled: true, path: null }));
  assert.equal((await retry).cancelled, true);
});

test("timeout and disconnect terminate real helper processes before releasing the picker", { timeout: 10000 }, async () => {
  for (const action of ["timeout", "abort"]) {
    let child;
    const controller = new AbortController();
    const pick = createDirectoryPicker({ platform: "win32", timeoutMs: action === "timeout" ? 80 : 5000,
      run: (_command, _args, options, done) => {
        child = execFile(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options, done);
        return child;
      },
    });
    const pending = pick({ signal: controller.signal });
    const ended = assert.rejects(pending, { code: action === "timeout" ? "directory_picker_timeout" : "directory_picker_cancelled" });
    await once(child, "spawn");
    if (action === "abort") controller.abort();
    await ended;
    assert.ok(child.exitCode !== null || child.signalCode !== null, `${action} must finish its own child`);
    assert.throws(() => process.kill(child.pid, 0), { code: "ESRCH" });
  }
});

test("unsupported systems do not start a native process", async () => {
  const pick = createDirectoryPicker({ platform: "linux", run() { throw new Error("Unexpected native process"); } });
  await assert.rejects(pick(), { code: "directory_picker_unavailable" });
});
