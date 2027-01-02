import { execFileSync, spawn } from "node:child_process";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { panelFontScript } from "./prepare-gemini-web-extension.mjs";
import { assetName, downloadVerified, extractZip, fileHash, hash, inside, listFiles, PRODUCT, readJson, removeOwned, validatePortablePackage } from "../src/portable-package.mjs";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE_VERSION = "22.22.1";
const portableFiles = new Set([
  "package.json", "package-lock.json", "README.md", "README.en.md", "LICENSE", "NOTICE.md", "DEPENDENCY_LICENSES.md", "DESKTOP_WORKFLOW.md",
  "run-bridge-mcp.cmd", "run-coordinator.cmd", "manage-coordinator.ps1", "src/worker-mcp.json", "src/worker-result.schema.json",
  "web/manifest.webmanifest",
  "portable/MCP.cmd", "portable/mcp-runtime.ps1", "portable/mcp-launcher.mjs",
]);
const geminiSharedScripts = new Set(["gemini-web-connection.mjs", "gemini-web-extension.mjs", "gemini-web-first-send.mjs"]);
const portableScripts = new Set([
  "antigravity-app-hook.mjs", "antigravity-app-service.mjs", "apply-portable-update.mjs", "cli-link-project.mjs", "connect-antigravity-app.mjs",
  "connect-desktop.mjs", "create-shortcuts.ps1", "desktop-diagnostics-runner.mjs", "focus-terminal.ps1", "install-mcp-entry.mjs",
  ...geminiSharedScripts, "gemini-web-task.mjs",
  "prepare-gemini-web-extension.mjs", "start-gemini-web.mjs",
  "gemini-web-extension/background.mjs", "gemini-web-extension/content.js", "gemini-web-extension/popup.html",
  "gemini-web-extension/popup.css", "gemini-web-extension/popup.mjs", "gemini-web-extension/lunar.css",
  "gemini-web-extension/task-options.mjs", "gemini-web-extension/link.mjs", "gemini-web-extension/NOTICE.md",
  "native-tool.mjs", "open-antigravity-app-task.mjs", "open-claude-task.mjs", "open-desktop-task.mjs", "read-desktop-context.mjs",
  "response-replay-relay.mjs", "run-antigravity-native-task.mjs", "run-antigravity-task.mjs", "scheduled-sends.mjs",
  "select-directory.ps1", "settle-native-task.mjs", "start-independent.ps1", "start-portable.mjs", "terminal-hook.mjs", "terminal-runner.mjs",
]);
const portableGuides = new Set([
  "images/windows.png", "images/review.png",
  "ANTIGRAVITY.zh-CN.md", "CHANNEL-DIAGNOSTICS.zh-CN.md", "CLI-HISTORY.zh-CN.md", "CLI-REFERENCE.zh-CN.md",
  "CURRENT-RELEASE.zh-CN.md", "DESKTOP-CREATION.zh-CN.md", "DESKTOP-CLI-LINK.zh-CN.md", "DESKTOP_ASSOCIATIONS.md", "GEMINI-WEB.zh-CN.md", "IMAGE-PATH-WORKFLOW.zh-CN.md",
  "MCP-STABLE-ENTRY.zh-CN.md", "NAMING.zh-CN.md", "PORTABLE.zh-CN.md", "PROJECT-INSPECTION.zh-CN.md", "QUICKSTART.zh-CN.md", "RELEASE-ACCEPTANCE.zh-CN.md",
  "RESULT-WAKE-QUICKSTART.zh-CN.md", "SCHEDULED-SENDS.zh-CN.md", "STARTUP-CHOICES.zh-CN.md", "TECHNICAL-REFERENCE.en.md", "UPDATES.zh-CN.md",
  "WINDOWS-VALIDATION.zh-CN.md", "app-panel.zh-CN.md", "cc-controller.md", "desktop-recovery.md", "desktop-wake.md",
  "external-collaboration.zh-CN.md", "initial-task.zh-CN.md", "magpie-channels.zh-CN.md", "native-task-results.md",
  "recovery-guard.md", "relay-routing-contract.zh-CN.md", "runtime-entrypoints.zh-CN.md", "shared-fallback.zh-CN.md", "terminal-interruption.md",
  "ag-response-replay-compatibility.md",
]);

export function isPortableSourceFile(name, version) {
  if (name.startsWith("scripts/")) return portableScripts.has(name.slice(8));
  if (name.startsWith("docs/")) return portableGuides.has(name.slice(5)) || Boolean(version && name === `docs/release-${version}.zh-CN.md`);
  return portableFiles.has(name) || /^src\/[a-z0-9-]+\.mjs$/.test(name)
    || /^web\/(?!review-before-)[a-z0-9-]+\.(?:js|css|html)$/.test(name)
    || /^web\/(?:icon(?:-dark|-small)?\.(?:ico|svg|png)|lunar-moon-(?:light|dark)\.png|lunar-[a-z-]+\.woff2)$/.test(name)
    || /^licenses\/[A-Za-z0-9_-]+\.(?:txt|md)$/.test(name);
}

async function installDependencies(cwd) {
  await new Promise((resolve, reject) => {
    const child = spawn("npm.cmd", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd, windowsHide: true, stdio: "inherit", shell: true });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Dependency installation failed")));
  });
}

export async function trimPortableIcons(appDirectory) {
  const icons = inside(appDirectory, "node_modules/lucide");
  // The panel serves the prebuilt UMD bundle. Keep it, the CommonJS entry and
  // upstream notices; individual ESM icons add thousands of startup hash reads.
  // Declaration and source-map trimming for all dependencies is handled below.
  for (const name of ["dist/umd/lucide.js", "LICENSE"]) {
    if (!(await stat(inside(icons, name))).isFile()) throw new Error("Required portable icon asset missing");
  }
  for (const name of ["dist/esm", "dist/lucide.d.ts"]) await removeOwned(icons, inside(icons, name));
}

const portableDevelopmentPackages = new Set([
  "call-bind-apply-helpers", "call-bound", "dunder-proto", "es-define-property", "es-errors", "es-object-atoms",
  "express-rate-limit", "fast-uri", "function-bind", "get-intrinsic", "get-proto", "gopd", "has-symbols", "hasown", "isexe",
  "json-schema-traverse", "math-intrinsics", "object-inspect", "qs", "setprototypeof", "side-channel", "side-channel-list",
  "side-channel-map", "side-channel-weakmap", "zod-to-json-schema",
]);

function developmentArtifact(name) {
  const [dependency, folder] = name.split("/", 2);
  if (folder === "test" && portableDevelopmentPackages.has(dependency)) return /\.js$/.test(name)
    || /^fast-uri\/test\/fixtures\/uri-js-(?:parse|serialize)\.json$/.test(name);
  return (portableDevelopmentPackages.has(dependency)
      && /^[^/]+\/(?:\.editorconfig|\.eslintrc(?:\.yml)?|\.nycrc|tsconfig\.json|\.github\/(?:workflows\/[^/]+|dependabot|FUNDING)\.yml)$/.test(name))
    || /^(?:json-schema-traverse\/spec|object-inspect\/example)\/.*\.js$/.test(name)
    || /^fast-uri\/benchmark\/[^/]+\.mjs$/.test(name)
    || ["ajv/.runkit_example.js", "object-inspect/test-core-js.js", "pend/test.js", "safer-buffer/tests.js"].includes(name);
}

export async function trimPortableDependencyArtifacts(appDirectory) {
  const dependencies = inside(appDirectory, "node_modules");
  // Portable Node uses the compiled Zod/Ajv exports; their TypeScript development
  // sources and the SDK's runnable examples are not part of this application's
  // runtime. Preserve both module formats, JSON schemas, licenses and unrelated
  // package sources. Validate the tree before changing the owned build copy.
  const files = await listFiles(dependencies);
  for (const name of files) {
    if (/\.(?:d\.[cm]?ts|(?:[cm]?js|d\.[cm]?ts)\.map)$/.test(name)
      || /^(?:zod\/src\/|ajv\/lib\/).*\.ts$/.test(name)
      || /^@modelcontextprotocol\/sdk\/dist\/(?:esm|cjs)\/examples\/.*\.js$/.test(name)
      || developmentArtifact(name)) {
      await removeOwned(dependencies, inside(dependencies, name));
    }
  }
}

// A completed build record reserves the entire candidate. Earlier files may
// be reused after interruption only when their exact staged bytes match.
async function existingArtifact(file, expected) {
  let entry;
  try { entry = await lstat(file); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  if (expected && entry.isFile() && entry.size === expected.size && await fileHash(file, entry.size) === expected.sha256) return true;
  throw Object.assign(new Error("Release file already exists: " + path.basename(file)), { code: "EEXIST", path: file });
}

async function publishArtifact(staged, destination, expected) {
  try { await link(staged, destination); return; }
  catch (error) {
    if (await existingArtifact(destination, expected)) return;
    if (process.platform !== "win32" || error.code === "EEXIST") throw error;
  }
  // Windows volumes without hard links can still move a complete file on
  // the same volume without replacing an existing destination.
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  try {
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; [IO.File]::Move($env:CLI_LINK_BUILD_STAGED,$env:CLI_LINK_BUILD_DESTINATION)"], {
      windowsHide: true, stdio: "pipe", env: { ...process.env,
        CLI_LINK_BUILD_STAGED: path.resolve(staged), CLI_LINK_BUILD_DESTINATION: path.resolve(destination) },
    });
  } catch (error) { if (!await existingArtifact(destination, expected)) throw error; }
}

const textDigest = text => ({ size: Buffer.byteLength(text), sha256: hash(text) });

export async function prepareNodeRuntime(cacheDirectory) {
  await mkdir(cacheDirectory, { recursive: true });
  const prefix = "node-v" + NODE_VERSION + "-win-x64", name = prefix + ".zip";
  const url = "https://nodejs.org/dist/v" + NODE_VERSION + "/" + name;
  const archive = path.join(cacheDirectory, name), sumsFile = path.join(cacheDirectory, "SHASUMS256.txt");
  let staging, downloadedSums = false;
  async function stagePath(file) {
    staging ??= await mkdtemp(path.join(cacheDirectory, ".download-"));
    return path.join(staging, file);
  }
  try {
    let sums;
    try { sums = await readFile(sumsFile, "utf8"); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const response = await fetch("https://nodejs.org/dist/v" + NODE_VERSION + "/SHASUMS256.txt", { redirect: "error", signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error("Official Node checksums unavailable");
      sums = await response.text();
      if (sums.length > 1024 * 1024) throw new Error("Invalid Node checksum listing");
      downloadedSums = true;
    }
    const entry = sums.split(/\r?\n/).map(line => line.trim().split(/\s+/)).find(parts => parts[1] === name);
    if (!entry || !/^[a-f0-9]{64}$/.test(entry[0])) throw new Error("Official Node archive checksum missing");
    const sha256 = entry[0];
    if (downloadedSums) {
      const staged = await stagePath("SHASUMS256.txt");
      await writeFile(staged, sums, { flag: "wx" });
      await publishArtifact(staged, sumsFile, textDigest(sums));
    }
    try { if (await fileHash(archive) !== sha256) throw new Error("Cached Node archive checksum differs"); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(300000) });
      if (!response.ok) throw new Error("Official Node archive unavailable");
      const size = Number(response.headers.get("content-length")), staged = await stagePath(name);
      await downloadVerified({ url, size, sha256 }, staged, { fetchImpl: async () => response, allowedHosts: ["nodejs.org"] });
      await publishArtifact(staged, archive, { size, sha256 });
    }
    return { archive, sha256, version: "v" + NODE_VERSION, prefix };
  } finally { if (staging) await removeOwned(cacheDirectory, staging); }
}

export async function writePackageZip(packageDirectory, destination) {
  const zip = new yazl.ZipFile();
  for (const name of await listFiles(packageDirectory)) zip.addFile(path.join(packageDirectory, name), name, { mtime: new Date("2026-01-01T00:00:00Z"), mode: 0o100644 });
  const writing = pipeline(zip.outputStream, createWriteStream(destination, { flags: "wx" }));
  zip.on("error", error => zip.outputStream.destroy(error));
  zip.end();
  await writing;
}

export async function writePortableArtifacts(packageDirectory, destination, {
  manifest, sourceCommit, repository, nodeVersion, nodeArchiveSha256,
}, buildWork) {
  const directory = path.dirname(path.resolve(destination)), name = path.basename(destination);
  const buildFile = destination + ".build.json", checksumFile = destination + ".sha256";
  await existingArtifact(buildFile);
  const staging = buildWork ?? await mkdtemp(path.join(directory, ".artifacts-"));
  try {
    const zip = path.join(staging, name), checksum = zip + ".sha256", build = zip + ".build.json";
    await writePackageZip(packageDirectory, zip);
    const size = (await stat(zip)).size, sha256 = await fileHash(zip, size);
    const record = { ...manifest, sourceCommit, repository, output: name, size, sha256, nodeVersion, nodeArchiveSha256 };
    const sumText = sha256 + "  " + name + "\n", buildText = JSON.stringify(record, null, 2) + "\n";
    await writeFile(checksum, sumText, { flag: "wx" });
    await writeFile(build, buildText, { flag: "wx" });
    const sumDigest = textDigest(sumText);
    const haveZip = await existingArtifact(destination, record);
    const haveChecksum = await existingArtifact(checksumFile, sumDigest);
    if (!haveChecksum) await publishArtifact(checksum, checksumFile, sumDigest);
    if (!haveZip) await publishArtifact(zip, destination, record);
    await publishArtifact(build, buildFile, textDigest(buildText));
    return { ...record, output: destination };
  } finally { if (buildWork === undefined) await removeOwned(directory, staging); }
}

export async function finalizePackage(packageDirectory, { version, nodeVersion, bootstrap = null } = {}) {
  const payload = path.join(packageDirectory, "payload");
  const files = [];
  for (const name of await listFiles(payload)) {
    const file = path.join(payload, name);
    files.push({ path: name, size: (await stat(file)).size, sha256: await fileHash(file) });
  }
  const manifest = { product: PRODUCT, schemaVersion: 1, bootstrapVersion: 1, platform: "win32", arch: "x64", version, nodeVersion, files };
  const text = JSON.stringify(manifest, null, 2) + "\n", manifestSha256 = hash(text), releaseId = manifestSha256.slice(0, 20);
  const releaseDirectory = inside(packageDirectory, "releases/" + releaseId);
  await mkdir(path.dirname(releaseDirectory), { recursive: true });
  inside(packageDirectory, path.relative(packageDirectory, payload));
  await rename(payload, releaseDirectory);
  await writeFile(path.join(releaseDirectory, "release.json"), text, { flag: "wx" });
  for (const name of ["Start.cmd", "Stop.cmd", "launcher.mjs"]) {
    if (bootstrap) await writeFile(path.join(packageDirectory, name), bootstrap[name], { flag: "wx" });
    else await copyFile(path.join(source, "portable", name), path.join(packageDirectory, name));
  }
  await writeFile(path.join(packageDirectory, "install.json"), JSON.stringify({ product: PRODUCT, bootstrapVersion: 1 }) + "\n", { flag: "wx" });
  await writeFile(path.join(packageDirectory, "active.json"), JSON.stringify({ releaseId, manifestSha256 }) + "\n", { flag: "wx" });
  await validatePortablePackage(packageDirectory, version);
  return { releaseId, manifestSha256, version, files: files.length };
}

// Two local candidates can share a version while speaking different protocols.
// Compare the copies made by prepare-gemini-web-extension against the staged Git
// blobs, allowing only checkout line endings. Keep the exact checked bytes.
async function pairedGeminiFiles(appDirectory, directory, files, manifest) {
  const prefix = "gemini-web-extension/";
  const sources = new Map([["cli-link/LICENSE", "LICENSE"]]);
  for (const script of portableScripts) {
    if (!script.startsWith(prefix) && !geminiSharedScripts.has(script)) continue;
    sources.set("cli-link/" + (script.startsWith(prefix) ? script.slice(prefix.length) : script), "scripts/" + script);
  }
  const paired = new Map();
  for (const font of ["lunar-ui.woff2", "lunar-serif.woff2"]) {
    const name = "cli-link/assets/" + font;
    const bytes = await readFile(inside(appDirectory, "web/" + font));
    if (!files.includes(name) || !bytes.equals(await readFile(inside(directory, name))))
      throw new Error("Gemini extension font differs from the selected CLI Link source: " + name);
    paired.set(name, bytes);
  }
  const normalized = bytes => bytes.toString("latin1").replaceAll("\r\n", "\n");
  for (const [name, sourceFile] of sources) {
    if (!files.includes(name)) throw new Error("Required Gemini extension file missing: " + name);
    const payload = await readFile(inside(directory, name));
    const staged = await readFile(inside(appDirectory, sourceFile));
    const suffix = name === "cli-link/content.js" ? await panelFontScript(manifest, path.join(appDirectory, "web")) : "";
    if (normalized(payload) !== normalized(staged) + suffix) throw new Error("Gemini extension differs from the selected CLI Link source: " + name);
    paired.set(name, payload);
  }
  for (const name of files) {
    if (name.startsWith("cli-link/") && !name.startsWith("cli-link/assets/") && !paired.has(name))
      throw new Error("Unexpected Gemini extension integration file: " + name);
  }
  return paired;
}

export async function includeGeminiExtension(appDirectory, extensionDirectory) {
  const directory = path.resolve(extensionDirectory);
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Expected an unpacked Gemini extension directory");
  const files = await listFiles(directory);
  if (files.some(name => name.split("/").some(part => part.startsWith(".") || part === "node_modules")))
    throw new Error("Gemini extension contains development or private files");
  const manifest = await readJson(path.join(directory, "manifest.json"));
  const receipt = await readJson(path.join(directory, "CLI-LINK-CANDIDATE.json"));
  const sourceRecord = await readJson(path.join(directory, "SOURCE-CODE.json"));
  if (manifest.manifest_version !== 3 || manifest.action?.default_title !== "CLI Link · Gemini" || manifest.action.default_popup
    || manifest.background?.type !== "module" || manifest.background?.service_worker !== "background.js"
    || receipt.schemaVersion !== 1 || receipt.sourceVersion !== manifest.version || receipt.versionName !== manifest.version_name
    || !/^[a-f0-9]{64}$/.test(receipt.integrationSha256 ?? "")
    || receipt.versionName !== `G ${manifest.version} · CLI Link ${receipt.cliLinkVersion} · ${receipt.integrationSha256.slice(0, 8)}`
    || receipt.cliLinkVersion !== (await readJson(path.join(appDirectory, "package.json"))).version
    || receipt.sourceDirectory !== undefined || receipt.outputDirectory !== undefined)
    throw new Error("Expected a prepared CLI Link Gemini extension with a portable receipt");
  if (sourceRecord.archive !== "SOURCE-CODE.zip" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceRecord.commit ?? "")
    || !Number.isSafeInteger(sourceRecord.size) || sourceRecord.size < 1
    || (await stat(path.join(directory, "SOURCE-CODE.zip"))).size !== sourceRecord.size
    || await fileHash(path.join(directory, "SOURCE-CODE.zip"), sourceRecord.size) !== sourceRecord.sha256)
    throw new Error("Gemini extension source archive does not match its receipt");
  for (const required of ["LICENSE", "background.js", "cli-link/assets/lunar-ui-OFL.txt", "cli-link/assets/lunar-serif-OFL.txt"]) {
    if (!files.includes(required)) throw new Error("Required Gemini extension file missing: " + required);
  }
  const paired = await pairedGeminiFiles(appDirectory, directory, files, manifest);
  const destination = inside(appDirectory, "extensions/superassistant");
  await mkdir(path.dirname(destination), { recursive: true });
  await mkdir(destination);
  for (const name of files) {
    const target = inside(destination, name);
    await mkdir(path.dirname(target), { recursive: true });
    if (paired.has(name)) await writeFile(target, paired.get(name), { flag: "wx" });
    else await copyFile(path.join(directory, name), target);
  }
  return { version: manifest.version, files: files.length, sourceCommit: sourceRecord.commit };
}

export async function buildPortable({ sourceDirectory = source, outputDirectory, cacheDirectory = path.join(source, ".local/node-runtime"), repository = null, sourceCommit = null, geminiExtensionDirectory = null } = {}) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build the Windows x64 package on Windows x64");
  if (!outputDirectory) throw new Error("An output directory is required");
  if (repository !== null && !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d][a-z\d._-]{0,99}$/i.test(repository)) throw new Error("Invalid public release repository");
  const git = (...args) => execFileSync("git", args, { cwd: sourceDirectory, windowsHide: true, maxBuffer: 20 * 1024 * 1024 });
  if (git("status", "--porcelain").toString().trim()) throw new Error("Commit the intended source before building a release");
  const head = git("rev-parse", "HEAD").toString().trim();
  let commit = head;
  if (sourceCommit !== null) {
    if (typeof sourceCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sourceCommit))
      throw new Error("Pass the full Git commit ID for --source-commit");
    commit = git("rev-parse", "--verify", sourceCommit + "^{commit}").toString().trim();
    if (commit !== sourceCommit.toLowerCase()) throw new Error("--source-commit must identify a commit directly");
    const [reviewed, selected] = git("rev-parse", head + "^{tree}", commit + "^{tree}").toString().trim().split(/\s+/);
    if (selected !== reviewed) throw new Error("The selected source commit must have the same tree as the reviewed HEAD");
  }
  const tracked = git("ls-tree", "-rz", "--name-only", commit).toString().split("\0").filter(Boolean);
  const blob = (name) => git("show", commit + ":" + name);
  const metadata = JSON.parse(blob("package.json").toString());
  outputDirectory = path.resolve(outputDirectory);
  const destination = path.join(outputDirectory, assetName(metadata.version));
  await existingArtifact(destination + ".build.json");
  await mkdir(outputDirectory, { recursive: true });
  const work = await mkdtemp(path.join(outputDirectory, ".build-"));
  const packageDirectory = path.join(work, "package"), appDirectory = path.join(packageDirectory, "payload/app");
  try {
    await mkdir(appDirectory, { recursive: true });
    for (const name of tracked) {
      if (!isPortableSourceFile(name, metadata.version)) continue;
      const target = inside(appDirectory, name);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, blob(name), { flag: "wx" });
    }
    if (repository !== null) {
      metadata.bridgeUpdates = { repository };
      await writeFile(path.join(appDirectory, "package.json"), JSON.stringify(metadata, null, 2) + "\n");
    }
    await installDependencies(appDirectory);
    await trimPortableIcons(appDirectory);
    await trimPortableDependencyArtifacts(appDirectory);
    if (geminiExtensionDirectory !== null) await includeGeminiExtension(appDirectory, geminiExtensionDirectory);
    const runtime = await prepareNodeRuntime(cacheDirectory);
    const extracted = path.join(work, "node");
    await extractZip(runtime.archive, extracted, { filter: (name) => ["node.exe", "LICENSE"].some((file) => name === runtime.prefix + "/" + file) });
    const runtimeDirectory = path.join(packageDirectory, "payload/runtime");
    await mkdir(runtimeDirectory);
    for (const name of ["node.exe", "LICENSE"]) await copyFile(path.join(extracted, runtime.prefix, name), path.join(runtimeDirectory, name));
    const bootstrap = Object.fromEntries(["Start.cmd", "Stop.cmd", "launcher.mjs"].map((name) => [name, blob("portable/" + name)]));
    const manifest = await finalizePackage(packageDirectory, { version: metadata.version, nodeVersion: runtime.version, bootstrap });
    return await writePortableArtifacts(packageDirectory, destination, {
      manifest, sourceCommit: commit, repository, nodeVersion: runtime.version, nodeArchiveSha256: runtime.sha256,
    }, work);
  } finally { await removeOwned(outputDirectory, work); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), input = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = { "--out": "outputDirectory", "--node-cache": "cacheDirectory", "--repository": "repository", "--source-commit": "sourceCommit", "--gemini-extension": "geminiExtensionDirectory" }[args[i]];
    if (!key || !args[i + 1]) throw new Error("Usage: npm run build:portable -- --out DIRECTORY [--node-cache DIRECTORY] [--repository OWNER/REPO] [--source-commit FULL_COMMIT_ID] [--gemini-extension PREPARED_DIRECTORY]");
    input[key] = args[i + 1];
  }
  try { console.log(JSON.stringify(await buildPortable(input), null, 2)); }
  catch (error) {
    const detail = error.code === "EEXIST" && error.path ? "EEXIST: " + path.basename(error.path) : error.code ?? error.message;
    console.error("Portable build failed (" + detail + ")."); process.exitCode = 1;
  }
}
