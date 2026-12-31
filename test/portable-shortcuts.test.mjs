import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { temporary } from "../fixtures/portable-package.mjs";
import { PRODUCT } from "../src/portable-package.mjs";
import { createPortableShortcuts } from "../src/portable-shortcuts.mjs";
import { main } from "../scripts/start-portable.mjs";
import { runBootstrap } from "../portable/launcher.mjs";
import * as locks from "../src/lock.mjs";

const execute = promisify(execFile);
const windows = { skip: process.platform !== "win32" };
const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

async function setup(t) {
  const scratch = await temporary(t), root = path.join(scratch, "CLI Link 中文 [portable] & literal");
  await mkdir(root);
  await writeFile(path.join(root, "Start.cmd"), "@echo off\r\nexit /b 0\r\n");
  await writeFile(path.join(root, "install.json"), JSON.stringify({ product: PRODUCT, bootstrapVersion: 1 }));
  await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: "a".repeat(20) }));
  const directories = { desktopDirectory: path.join(scratch, "Desktop 测试"), programsDirectory: path.join(scratch, "Start menu", "Programs") };
  const reader = path.join(scratch, "shortcut.ps1");
  await writeFile(reader, `param([string]$ShortcutPath, [string]$TargetPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($ShortcutPath)
if ($TargetPath) { $shortcut.TargetPath = $TargetPath; $shortcut.Save() }
@{ target = $shortcut.TargetPath; cwd = $shortcut.WorkingDirectory; arguments = $shortcut.Arguments; icon = $shortcut.IconLocation } | ConvertTo-Json -Compress
`);
  const inspect = async (file, target) => {
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", reader, "-ShortcutPath", file];
    if (target) args.push("-TargetPath", target);
    const { stdout } = await execute(powershell, args, { windowsHide: true, encoding: "utf8", timeout: 15000 });
    return JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
  };
  return { root, scratch, directories, inspect, links: Object.values(directories).map(folder => path.join(folder, "CLI Link.lnk")) };
}

function onePixelIcon(color) {
  const icon = Buffer.alloc(70);
  icon.writeUInt16LE(1, 2); icon.writeUInt16LE(1, 4);
  icon[6] = 1; icon[7] = 1;
  icon.writeUInt16LE(1, 10); icon.writeUInt16LE(32, 12);
  icon.writeUInt32LE(48, 14); icon.writeUInt32LE(22, 18);
  icon.writeUInt32LE(40, 22); icon.writeInt32LE(1, 26); icon.writeInt32LE(2, 30);
  icon.writeUInt16LE(1, 34); icon.writeUInt16LE(32, 36); icon.writeUInt32LE(4, 42);
  icon.set([...color, 255], 62);
  return icon;
}

test("native shortcuts keep their target across upgrade and rollback without touching installation data", windows, async t => {
  const f = await setup(t), start = path.join(f.root, "Start.cmd");
  const preserved = { "config.json": '{"project":"fixture"}\n', "data/task.json": '{"status":"running"}\n' };
  await mkdir(path.join(f.root, "data"));
  for (const [name, content] of Object.entries(preserved)) await writeFile(path.join(f.root, name), content);
  assert.deepEqual(await createPortableShortcuts(f.root, f.directories), { created: 2, updated: 0, skipped: 0 });
  const colors = [[10, 20, 30], [30, 20, 10]];
  for (const [index, releaseId] of ["a".repeat(20), "b".repeat(20)].entries()) {
    const web = path.join(f.root, "releases", releaseId, "app/web");
    await mkdir(web, { recursive: true });
    await writeFile(path.join(web, "icon.ico"), onePixelIcon(colors[index]));
  }
  const iconLocations = new Map();
  for (const releaseId of ["a".repeat(20), "b".repeat(20), "a".repeat(20)]) {
    await writeFile(path.join(f.root, "active.json"), JSON.stringify({ releaseId }));
    assert.deepEqual(await createPortableShortcuts(f.root, f.directories), { created: 0, updated: 2, skipped: 0 });
    for (const link of f.links) {
      const observed = await f.inspect(link);
      assert.equal(observed.target.toLowerCase(), start.toLowerCase());
      assert.equal(observed.cwd.toLowerCase(), f.root.toLowerCase());
      assert.equal(observed.arguments, "");
      assert.ok(observed.icon.endsWith(",0"));
      const iconFile = observed.icon.slice(0, -2);
      assert.equal(path.dirname(iconFile).toLowerCase(), f.root.toLowerCase());
      assert.deepEqual(await readFile(iconFile), await readFile(path.join(f.root, "releases", releaseId, "app/web/icon.ico")));
      if (iconLocations.has(releaseId)) assert.equal(observed.icon, iconLocations.get(releaseId));
      else {
        for (const previous of iconLocations.values()) assert.notEqual(observed.icon, previous, "changed icon bytes need a new Explorer cache location");
        iconLocations.set(releaseId, observed.icon);
      }
    }
    assert.deepEqual(await readFile(path.join(f.root, "CLI Link.ico")), await readFile(path.join(f.root, "releases", releaseId, "app/web/icon.ico")));
  }
  for (const [name, content] of Object.entries(preserved)) assert.equal(await readFile(path.join(f.root, name), "utf8"), content);
});

test("optional app shortcuts coexist with the ordinary desktop and Start menu links", windows, async t => {
  const f = await setup(t);
  await createPortableShortcuts(f.root, f.directories);
  const app = { ...f.directories, app: true };
  assert.deepEqual(await createPortableShortcuts(f.root, app), { created: 2, updated: 0, skipped: 0 });
  for (const link of f.links) {
    const shortcut = await f.inspect(path.join(path.dirname(link), "CLI Link (App).lnk"));
    assert.equal(shortcut.target.toLowerCase(), path.join(f.root, "Start.cmd").toLowerCase());
    assert.equal(shortcut.arguments, "--app");
    assert.equal((await f.inspect(link)).arguments, "");
  }
});

test("a shortcut owned by another installation is preserved byte for byte", windows, async t => {
  const f = await setup(t);
  await mkdir(f.directories.desktopDirectory, { recursive: true });
  await f.inspect(f.links[0], path.join(f.scratch, "another installation", "Start.cmd"));
  const previous = await readFile(f.links[0]);
  assert.deepEqual(await createPortableShortcuts(f.root, f.directories), { created: 1, updated: 0, skipped: 1 });
  assert.deepEqual(await readFile(f.links[0]), previous);
  assert.equal((await f.inspect(f.links[1])).target.toLowerCase(), path.join(f.root, "Start.cmd").toLowerCase());
});

test("invalid installation identity creates no shortcuts", windows, async t => {
  const f = await setup(t);
  await writeFile(path.join(f.root, "install.json"), JSON.stringify({ product: "another-app", bootstrapVersion: 1 }));
  await assert.rejects(createPortableShortcuts(f.root, f.directories), { code: "shortcut_creation_failed" });
  for (const link of f.links) await assert.rejects(readFile(link), { code: "ENOENT" });
});

test("the existing bootstrap forwards shortcut creation and reuses the same healthy panel", async t => {
  const root = await temporary(t), identity = { installationId: "shortcut-fixture", instanceId: "existing-panel", releaseId: "a".repeat(20) };
  const server = http.createServer((_req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(identity)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const instance = { ...identity, pid: process.pid, port: server.address().port };
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "active.json"), JSON.stringify({ releaseId: identity.releaseId }));
  await writeFile(path.join(root, "config.json"), JSON.stringify({ installationId: identity.installationId }));
  await writeFile(path.join(root, "state/instance.json"), JSON.stringify(instance));
  const created = [], opened = [];
  const beforePath = process.env.PATH;
  t.after(() => { process.env.PATH = beforePath; });
  await runBootstrap(root, ["--create-shortcuts"], { locks, log: () => {}, openBrowser: async port => opened.push(port),
    launch: async (_directory, installRoot, args) => main(["--install-root", installRoot, ...args], {
      createShortcuts: async target => { created.push(target); return { created: 2, updated: 0, skipped: 0 }; },
    }),
  });
  assert.deepEqual(created, [root]);
  assert.deepEqual(opened, [instance.port]);
  const apps = [];
  const deps = { tryOpenAppWindow: async port => { apps.push(port); return true; },
    openBrowser: async port => opened.push(port),
    createShortcuts: async (_root, { app }) => { assert.equal(app, true); created.push("app"); return { created: 2, updated: 0, skipped: 0 }; },
  };
  await runBootstrap(root, ["--create-shortcuts", "--app", "--no-open"], { ...deps, locks, log: () => {},
    launch: async (_directory, installRoot, args) => main(["--install-root", installRoot, ...args], deps),
  });
  assert.deepEqual(created, [root, "app"]);
  assert.deepEqual(apps, []);
  await main(["--install-root", root, "--app"], deps);
  assert.deepEqual(apps, [instance.port]);
  await main(["--install-root", root, "--app"], { ...deps, tryOpenAppWindow: async () => false });
  assert.deepEqual(opened, [instance.port, instance.port]);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, "state/instance.json"), "utf8")), instance);
});

test("shortcut creation cannot be combined with stop or foreground launch", async () => {
  for (const option of ["--stop", "--foreground"]) {
    await assert.rejects(main(["--install-root", ".", "--create-shortcuts", option], {
      createShortcuts: async () => assert.fail("invalid options must not write shortcuts"),
    }), { code: "invalid_launch_options" });
  }
});

test("shortcut errors are bounded and exclude raw process output", async () => {
  await assert.rejects(createPortableShortcuts(".", { platform: "win32", execute: async (_command, _args, options) => {
    assert.equal(options.windowsHide, true);
    assert.ok(options.timeout > 0);
    throw new Error("private command and profile data");
  } }), { code: "shortcut_creation_failed" });
});
