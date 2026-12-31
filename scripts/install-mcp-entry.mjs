import { copyFile, lstat, mkdtemp, readdir, rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fail, fileHash, PRODUCT, readJson, removeOwned, validateRelease } from "../src/portable-package.mjs";

const assets = { "MCP.cmd": "app/portable/MCP.cmd", "mcp-runtime.ps1": "app/portable/mcp-runtime.ps1",
  "mcp-launcher.mjs": "app/portable/mcp-launcher.mjs", "portable-release.mjs": "app/src/portable-release.mjs" };

// This explicit, one-time operation leaves the original bootstrap, pointer,
// clients and data untouched. An existing different entry is never overwritten.
export async function installMcpEntry(installRoot, { install = false } = {}) {
  installRoot = path.resolve(installRoot);
  const marker = await readJson(path.join(installRoot, "install.json"));
  if (marker.product !== PRODUCT || marker.bootstrapVersion !== 1) throw fail("incompatible_package");
  const release = await validateRelease(installRoot, await readJson(path.join(installRoot, "active.json")));
  for (const name of [...Object.values(assets), "app/src/server.mjs"]) {
    if (!release.manifest.files.some(entry => entry.path === name)) throw fail("mcp_entry_not_available");
  }
  const destination = path.join(installRoot, "mcp"), command = path.join(destination, "MCP.cmd");
  let existing;
  try { existing = await lstat(destination); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw fail("mcp_entry_conflict");
    const entries = await readdir(destination, { withFileTypes: true });
    if (entries.length !== Object.keys(assets).length) throw fail("mcp_entry_conflict");
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !Object.hasOwn(assets, entry.name) ||
          await fileHash(path.join(destination, entry.name)) !== await fileHash(path.join(release.directory, assets[entry.name]))) throw fail("mcp_entry_conflict");
    }
    return { command, status: "unchanged" };
  }
  if (!install) return { command, status: "planned" };
  const staging = await mkdtemp(path.join(installRoot, ".mcp-entry-"));
  try {
    for (const [name, source] of Object.entries(assets)) await copyFile(path.join(release.directory, source), path.join(staging, name));
    // Same-volume rename publishes all four files together. Never merge folders.
    await rename(staging, destination);
    return { command, status: "installed" };
  } finally { await removeOwned(installRoot, staging); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] !== "--install-root" || !args[1] || args.length > 3 || args[2] && args[2] !== "--install") {
    console.error("Usage: node install-mcp-entry.mjs --install-root DIRECTORY [--install]");
    process.exitCode = 1;
  } else {
    installMcpEntry(args[1], { install: args[2] === "--install" })
      .then(result => console.log(JSON.stringify(result)))
      .catch(() => { console.error("Unable to install the MCP entry. Verify the release and preserve any existing mcp directory."); process.exitCode = 1; });
  }
}
