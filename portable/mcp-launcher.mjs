// Installed beside portable-release.mjs in <install>/mcp; built-ins only until
// the complete selected release has passed the same verification as the host.
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fail, PRODUCT, readJson, validateRelease } from "./portable-release.mjs";

export async function prepareMcp(installRoot, pointer, env = process.env) {
  const marker = await readJson(path.join(installRoot, "install.json"));
  if (marker.product !== PRODUCT || marker.bootstrapVersion !== 1) throw fail("incompatible_package");
  const release = await validateRelease(installRoot, pointer);
  if (!release.manifest.files.some(entry => entry.path === "app/src/server.mjs")) throw fail("invalid_package");
  let config;
  try { config = await readJson(path.join(installRoot, "config.json")); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (config !== undefined && (!config || config.schemaVersion !== 1 || typeof config.dataRoot !== "string" || !config.dataRoot.trim())) throw fail("invalid_installation_config");
  // Explicit client bindings survive migration; otherwise use the installation's
  // data directory, never server.mjs's source-checkout fallback.
  const explicitRoot = env.KELIVO_BRIDGE_ROOT;
  if (explicitRoot !== undefined && (typeof explicitRoot !== "string" || !explicitRoot.trim() || !path.isAbsolute(explicitRoot))) throw fail("invalid_mcp_data_root");
  const dataRoot = path.resolve(installRoot, explicitRoot ?? config?.dataRoot ?? "data");
  const within = path.relative(installRoot, dataRoot), containing = path.relative(dataRoot, installRoot);
  const outside = value => value === ".." || value.startsWith(`..${path.sep}`) || path.isAbsolute(value);
  if (within !== "data" && !within.startsWith(`data${path.sep}`) && (!outside(within) || !outside(containing))) throw fail("program_data_overlap");
  return { ...release, dataRoot, cwd: path.join(release.directory, "app"), server: path.join(release.directory, "app/src/server.mjs") };
}

export async function main(args = process.argv.slice(2)) {
  if (args.length !== 2) throw fail("invalid_mcp_launch_options");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const release = await prepareMcp(root, { releaseId: args[0], manifestSha256: args[1] });
  // Run the server in this process. There is no detached worker to outlive the
  // client's stdin/termination, and stdout belongs exclusively to MCP.
  process.env.KELIVO_BRIDGE_ROOT = release.dataRoot;
  process.env.PATH = path.join(release.directory, "runtime") + path.delimiter + (process.env.PATH ?? "");
  process.chdir(release.cwd);
  await import(pathToFileURL(release.server).href);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    console.error("CLI Link MCP startup failed. Check the selected release and data configuration.");
    process.exitCode = 1;
  });
}
