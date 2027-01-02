import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { temporary } from "../fixtures/portable-package.mjs";
import { panelFontScript } from "../scripts/prepare-gemini-web-extension.mjs";
import { buildPortable, includeGeminiExtension, isPortableSourceFile, writePackageZip } from "../scripts/build-portable.mjs";
import { assetName, extractZip, fileHash, readJson, validatePortablePackage } from "../src/portable-package.mjs";

const projectInspectionFiles = ["scripts/cli-link-project.mjs", "docs/PROJECT-INSPECTION.zh-CN.md",
  "src/project-rename-preflight.mjs", "src/project-receipt-transform.mjs", "src/project-shared-transform.mjs",
  "src/project-workflow-transform.mjs", "src/project-cli-diagnostics-transform.mjs", "src/channel-diagnostics-storage.mjs",
  "src/conversation-operation-schema.mjs"];
const projectInspectionTests = ["test/cli-link-project.test.mjs", "test/project-rename-preflight.test.mjs", "test/project-shared-transform.test.mjs",
  "test/project-workflow-transform.test.mjs", "test/project-cli-diagnostics-transform.test.mjs", "test/session-catalog.test.mjs"];

test("portable guides, runtime modules and notices travel together without release history or development files", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const { version } = await readJson(path.join(root, "package.json"));
  const included = name => isPortableSourceFile(name, version);
  for (const name of ["LICENSE", "NOTICE.md", "DEPENDENCY_LICENSES.md", "licenses/GPL-3.txt", "licenses/LGPL-3.txt",
    "README.md", "README.en.md", "docs/TECHNICAL-REFERENCE.en.md", "docs/shared-fallback.zh-CN.md",
    "web/manifest.webmanifest", "web/icon.svg", "web/icon.png",
    "src/hook-budget.mjs", "src/desktop-app-server.mjs", "docs/images/windows.png", "docs/images/review.png",
    "src/worker-mcp.json", "src/worker-result.schema.json", "scripts/create-shortcuts.ps1", "scripts/terminal-hook.mjs",
    "scripts/antigravity-app-hook.mjs", "docs/CURRENT-RELEASE.zh-CN.md", `docs/release-${version}.zh-CN.md`, ...projectInspectionFiles]) {
    assert.ok(included(name), name);
    assert.ok((await stat(path.join(root, name))).isFile(), name);
  }
  for (const name of ["docs/release-0.0.1.zh-CN.md", "docs/notes.md", "docs/backup/QUICKSTART.zh-CN.md", "scripts/check-syntax.mjs",
    "scripts/verify-windows-ci.mjs", "scripts/serve-ui-candidate.mjs", "src/local.json", "src/archive.tgz", "web/export.json", "web/other.webmanifest",
    "src/.local/test.mjs", "config.json", ".env", "state/workflow-state.json", "docs/images/private.png", ...projectInspectionTests])
    assert.equal(included(name), false, name);
  for (const folder of ["src", "web", "licenses"]) {
    for (const file of await readdir(path.join(root, folder))) {
      if (folder === "licenses" || /\.(m?js|html|css)$/.test(file) && !file.startsWith("review-before-"))
        assert.ok(included(`${folder}/${file}`), file);
    }
  }
  for (const folder of ["", "docs"]) {
    for (const file of await readdir(path.join(root, folder))) {
      const name = path.posix.join(folder, file);
      if (!included(name) || !name.endsWith(".md")) continue;
      const text = await readFile(path.join(root, name), "utf8");
      for (const [, link] of text.matchAll(/\]\(([^#:)]+)(?:#[^)]*)?\)/g)) {
        const target = path.posix.join(folder, link);
        assert.ok(included(target), `${name} → ${target}`);
        assert.ok((await stat(path.join(root, target))).isFile(), target);
      }
    }
  }
});

test("portable Gemini commands prepare an extension using only packaged scripts and assets", async t => {
  const source = path.resolve(import.meta.dirname, ".."), root = await temporary(t), app = path.join(root, "app");
  const metadata = await readJson(path.join(source, "package.json"));
  async function stage(folder) {
    for (const entry of await readdir(path.join(source, folder), { withFileTypes: true })) {
      const name = path.posix.join(folder, entry.name);
      if (entry.isDirectory()) await stage(name);
      else if (isPortableSourceFile(name, metadata.version)) {
        await mkdir(path.dirname(path.join(app, name)), { recursive: true });
        await copyFile(path.join(source, name), path.join(app, name));
      }
    }
  }
  for (const folder of ["scripts", "web", "licenses"]) await stage(folder);
  for (const name of ["package.json", "LICENSE"]) await copyFile(path.join(source, name), path.join(app, name));
  const entry = script => {
    const [, filename] = /^node ([^ ]+)$/.exec(metadata.scripts[script]);
    return path.join(app, filename);
  };
  assert.ok((await stat(entry("gemini:web"))).isFile());
  const original = path.join(root, "original-extension"), candidate = path.join(root, "candidate-extension");
  await mkdir(original);
  await mkdir(path.join(original, "options"));
  await writeFile(path.join(original, "options/index.html"), "<html><body></body></html>");
  const manifest = { manifest_version: 3, name: "Fixture", version: "0.3.7", options_page: "options/index.html",
    background: { type: "module", service_worker: "background.js" }, permissions: ["storage"] };
  await writeFile(path.join(original, "manifest.json"), JSON.stringify(manifest));
  await writeFile(path.join(original, "background.js"), "// Original background\n");
  await writeFile(path.join(original, "LICENSE"), "Fixture license\n");
  const receipt = JSON.parse(execFileSync(process.execPath, [entry("prepare:gemini-web-extension"), original, candidate], {
    cwd: app, encoding: "utf8", windowsHide: true, timeout: 15000,
  }));
  assert.equal(receipt.installed, false);
  assert.equal(receipt.sourceModified, false);
  const prepared = await readJson(path.join(candidate, "manifest.json"));
  assert.deepEqual(prepared.permissions, manifest.permissions);
  assert.equal(prepared.name, "CLI Link · Gemini");
  assert.match(await readFile(path.join(candidate, "options/index.html"), "utf8"), /cli-link\/task-options.mjs/);
  assert.equal(prepared.action.default_popup, undefined);
  for (const filename of [prepared.background.service_worker,
    ...prepared.content_scripts.flatMap(script => script.js),
    ...prepared.web_accessible_resources.flatMap(resource => resource.resources)]) {
    assert.ok((await stat(path.join(candidate, filename))).isFile(), filename);
  }
  for (const filename of await readdir(path.join(source, "scripts/gemini-web-extension"))) {
    const sourceBytes = await readFile(path.join(source, "scripts/gemini-web-extension", filename));
    const suffix = filename === "content.js" ? await panelFontScript(prepared, path.join(app, "web")) : "";
    assert.deepEqual(await readFile(path.join(candidate, "cli-link", filename)), Buffer.concat([sourceBytes, Buffer.from(suffix)]));
  }
  assert.deepEqual(await readJson(path.join(original, "manifest.json")), manifest);
  assert.equal(await readFile(path.join(candidate, "LICENSE"), "utf8"), "Fixture license\n");
  const sourceArchive = path.join(candidate, "SOURCE-CODE.zip");
  await writePackageZip(original, sourceArchive);
  const sourceRecord = { schemaVersion: 1, archive: "SOURCE-CODE.zip", commit: "1".repeat(40),
    size: (await stat(sourceArchive)).size, sha256: await fileHash(sourceArchive) };
  const sourceReceipt = path.join(candidate, "SOURCE-CODE.json");
  await writeFile(sourceReceipt, JSON.stringify({ ...sourceRecord, sha256: "0".repeat(64) }));
  await assert.rejects(includeGeminiExtension(app, candidate), /source archive/);
  await writeFile(sourceReceipt, JSON.stringify(sourceRecord));
  const candidateReceipt = path.join(candidate, "CLI-LINK-CANDIDATE.json");
  const savedReceipt = await readJson(candidateReceipt);
  await writeFile(candidateReceipt, JSON.stringify({ ...savedReceipt, sourceDirectory: original }));
  await assert.rejects(includeGeminiExtension(app, candidate), /portable receipt/);
  await writeFile(candidateReceipt, JSON.stringify({ ...savedReceipt, cliLinkVersion: "0.0.0" }));
  await assert.rejects(includeGeminiExtension(app, candidate), /portable receipt/);
  await writeFile(candidateReceipt, JSON.stringify({ ...savedReceipt, integrationSha256: "0".repeat(64) }));
  await assert.rejects(includeGeminiExtension(app, candidate), /portable receipt/);
  await writeFile(candidateReceipt, JSON.stringify(savedReceipt));
  const fontPath = path.join(candidate, "cli-link/assets/lunar-ui.woff2");
  const font = await readFile(fontPath);
  await writeFile(fontPath, "different font");
  await assert.rejects(includeGeminiExtension(app, candidate), /font differs.*lunar-ui/);
  await writeFile(fontPath, font);
  const contentPath = path.join(candidate, "cli-link/content.js");
  const content = await readFile(contentPath, "utf8");
  await writeFile(contentPath, content.replace("CLI Link Serif", "Other Serif"));
  await assert.rejects(includeGeminiExtension(app, candidate), /differs.*content\.js/);
  await writeFile(contentPath, content);
  const overlayLicense = path.join(candidate, "cli-link/LICENSE");
  const license = await readFile(overlayLicense);
  await unlink(overlayLicense);
  await assert.rejects(includeGeminiExtension(app, candidate), /missing: cli-link\/LICENSE/);
  await writeFile(overlayLicense, "Wrong license");
  await assert.rejects(includeGeminiExtension(app, candidate), /differs.*cli-link\/LICENSE/);
  await writeFile(overlayLicense, license);
  // An intact older extension must not be bundled with a different bridge at
  // the same CLI Link version. The staging area represents the selected commit.
  const adapter = path.join(app, "scripts/gemini-web-extension/link.mjs");
  const current = await readFile(adapter, "utf8");
  await writeFile(adapter, current + "\n// different protocol");
  await assert.rejects(includeGeminiExtension(app, candidate), /differs from the selected CLI Link source: cli-link\/link\.mjs/);
  await writeFile(adapter, current.replace(/\r?\n/g, current.includes("\r\n") ? "\n" : "\r\n"));
  const helper = path.join(candidate, "cli-link/gemini-web-first-send.mjs");
  const data = await readFile(helper);
  await writeFile(helper, "// stale helper");
  await assert.rejects(includeGeminiExtension(app, candidate), /differs.*first-send/);
  await unlink(helper);
  await assert.rejects(includeGeminiExtension(app, candidate), /missing.*first-send/);
  await writeFile(helper, data);
  const extra = path.join(candidate, "cli-link/obsolete.mjs");
  await writeFile(extra, "// old file");
  await assert.rejects(includeGeminiExtension(app, candidate), /Unexpected.*obsolete/);
  await unlink(extra);
  await assert.rejects(stat(path.join(app, "extensions")), { code: "ENOENT" });
  const included = await includeGeminiExtension(app, candidate);
  assert.equal(included.version, "0.3.7");
  assert.equal(included.sourceCommit, sourceRecord.commit);
  const bundled = path.join(app, "extensions/superassistant");
  for (const filename of ["manifest.json", "background.js", "LICENSE", "SOURCE-CODE.json", "SOURCE-CODE.zip", "cli-link/LICENSE", "cli-link/NOTICE.md", "cli-link/popup.html", "cli-link/link.mjs",
    "cli-link/gemini-web-connection.mjs", "cli-link/lunar.css", "cli-link/task-options.mjs", "cli-link/assets/lunar-ui.woff2"])
    assert.deepEqual(await readFile(path.join(bundled, filename)), await readFile(path.join(candidate, filename)));
  assert.equal((await readFile(path.join(bundled, "CLI-LINK-CANDIDATE.json"), "utf8")).includes(original), false);
});

test("Windows portable builds pin the reviewed snapshot in the ZIP and its public record", {
  skip: process.platform !== "win32" || process.arch !== "x64",
}, async t => {
  const root = await temporary(t), repo = path.join(root, "source"), cache = path.join(root, "runtime-cache");
  const write = async (name, data) => {
    const file = path.join(root, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  };
  // Both npm operations use only the tiny local tarball. The runtime is inert.
  const settings = { npm_config_offline: "true", npm_config_cache: path.join(root, "npm-cache"),
    npm_config_userconfig: path.join(root, "user.npmrc"), npm_config_globalconfig: path.join(root, "global.npmrc"),
    npm_config_update_notifier: "false", GIT_CONFIG_GLOBAL: path.join(root, "gitconfig") };
  for (const [key, value] of Object.entries(settings)) {
    const prior = process.env[key]; process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  await write("dependency/package.json", JSON.stringify({ name: "lucide", version: "1.0.0" }));
  await write("dependency/LICENSE", "Fixture notice"); await write("dependency/dist/umd/lucide.js", "// Fixture");
  execFileSync("cmd.exe", ["/d", "/c", "npm.cmd pack --offline --ignore-scripts --silent"], {
    cwd: path.join(root, "dependency"), windowsHide: true, stdio: "pipe",
  });
  const resolved = pathToFileURL(path.join(root, "dependency/lucide-1.0.0.tgz")).href;
  const metadata = { name: "fixture", version: "1.0.0", dependencies: { lucide: "1.0.0" } };
  await write("source/package.json", JSON.stringify(metadata));
  await write("source/package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {
    "": metadata, "node_modules/lucide": { version: "1.0.0", resolved },
  } }));
  for (const name of ["src/portable-host.mjs", "scripts/start-portable.mjs", "scripts/apply-portable-update.mjs",
    "web/manifest.webmanifest", "portable/Start.cmd", "portable/Stop.cmd", "portable/launcher.mjs", "docs/QUICKSTART.zh-CN.md", "docs/release-1.0.0.zh-CN.md",
    "docs/release-0.9.0.zh-CN.md", "docs/说明.md", "scripts/verify-windows-ci.mjs", "src/local.json", ...projectInspectionFiles, ...projectInspectionTests])
    await write("source/" + name, "测试文件: " + name);
  const prefix = "node-v22.22.1-win-x64";
  await write("runtime/" + prefix + "/node.exe", "inert runtime");
  await write("runtime/" + prefix + "/LICENSE", "Fixture notice");
  await mkdir(cache);
  const archive = path.join(cache, prefix + ".zip");
  await writePackageZip(path.join(root, "runtime"), archive);
  await write("runtime-cache/SHASUMS256.txt", await fileHash(archive) + "  " + prefix + ".zip\n");
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", ...args], { cwd: repo, encoding: "utf8", windowsHide: true }).trim();
  git("init", "--quiet", "--template=");
  git("commit", "--quiet", "--allow-empty", "-m", "Original tree");
  const earlier = git("rev-parse", "HEAD");
  git("add", "."); git("commit", "--quiet", "-m", "Reviewed files");
  const head = git("rev-parse", "HEAD"), snapshot = git("commit-tree", "HEAD^{tree}", "-m", "Public snapshot");
  assert.notEqual(head, snapshot); assert.equal(git("rev-list", "--parents", "-1", snapshot), snapshot);

  const options = { sourceDirectory: repo, cacheDirectory: cache, repository: "example/fixture" };
  for (const [folder, selected] of [["default", head], ["snapshot", snapshot]]) {
    const build = await buildPortable({ ...options, outputDirectory: path.join(root, folder),
      ...(folder === "snapshot" ? { sourceCommit: snapshot } : {}) });
    assert.equal(path.basename(build.output), `cli-link-${metadata.version}-windows-x64.zip`);
    const published = await readJson(build.output + ".build.json");
    assert.equal(published.sourceCommit, selected); assert.equal(published.output, path.basename(build.output));
    assert.equal(published.sha256, await fileHash(build.output));
    assert.equal(await readFile(build.output + ".sha256", "utf8"), published.sha256 + "  " + published.output + "\n");
    const unpacked = path.join(root, folder, "unpacked"); await extractZip(build.output, unpacked);
    const { directory, pointer, manifest } = await validatePortablePackage(unpacked, metadata.version);
    assert.equal(manifest.product, "agent-bridge-portable");
    assert.equal(pointer.releaseId, published.releaseId); assert.equal(pointer.manifestSha256, published.manifestSha256);
    assert.equal((await readJson(path.join(directory, "app/package.json"))).bridgeUpdates.repository, options.repository);
    for (const [source, packaged] of [["portable/Start.cmd", path.join(unpacked, "Start.cmd")],
      ["web/manifest.webmanifest", path.join(directory, "app/web/manifest.webmanifest")],
      ["docs/QUICKSTART.zh-CN.md", path.join(directory, "app/docs/QUICKSTART.zh-CN.md")],
      ["docs/release-1.0.0.zh-CN.md", path.join(directory, "app/docs/release-1.0.0.zh-CN.md")],
      ...projectInspectionFiles.map(name => [name, path.join(directory, "app", name)])])
      assert.equal(await readFile(packaged, "utf8"), git("show", selected + ":" + source));
    for (const excluded of ["docs/release-0.9.0.zh-CN.md", "docs/说明.md", "scripts/verify-windows-ci.mjs", "src/local.json", ...projectInspectionTests])
      await assert.rejects(stat(path.join(directory, "app", excluded)), { code: "ENOENT" });
  }
  const outputDirectory = path.join(root, "rejected");
  const reserved = path.join(root, "reserved"), marker = assetName(metadata.version) + ".build.json";
  await mkdir(reserved); await writeFile(path.join(reserved, marker), "Previous build");
  t.mock.method(globalThis, "fetch", () => assert.fail("Occupied output must not request downloads"));
  const unusedCache = path.join(root, "unused-cache");
  await assert.rejects(buildPortable({ ...options, sourceCommit: snapshot, cacheDirectory: unusedCache, outputDirectory: reserved }),
    { code: "EEXIST", path: path.join(reserved, marker) });
  assert.deepEqual(await readdir(reserved), [marker]);
  assert.equal(await readFile(path.join(reserved, marker), "utf8"), "Previous build");
  await assert.rejects(stat(unusedCache), { code: "ENOENT" });
  await assert.rejects(buildPortable({ ...options, outputDirectory, sourceCommit: earlier }), /same tree/);
  await assert.rejects(buildPortable({ ...options, outputDirectory, sourceCommit: head.slice(0, 8) }), /full Git commit ID/);
  await write("source/portable/Start.cmd", "Uncommitted edit");
  await assert.rejects(buildPortable({ ...options, outputDirectory, sourceCommit: snapshot }), /Commit the intended source/);
  await assert.rejects(stat(outputDirectory), { code: "ENOENT" });
});
