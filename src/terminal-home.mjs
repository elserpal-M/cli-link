import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const localRoot = value => typeof value === "string" && path.isAbsolute(value)
  && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value))
  && path.resolve(value) !== path.parse(path.resolve(value)).root;
const invalid = () => { throw Object.assign(new Error("Check the private terminal home root and the saved window directory."),
  { code: "invalid_cli_configuration" }); };

// A reader uses only the stored binding, even when another process created the window.
export function terminalHomeLayout({ installationRoot, terminalHomeRoot, id }) {
  if (!uuid.test(id ?? "") || !path.isAbsolute(installationRoot ?? "")) return null;
  const custom = terminalHomeRoot !== undefined;
  if (custom && !localRoot(terminalHomeRoot)) return null;
  const root = path.resolve(custom ? terminalHomeRoot : installationRoot);
  const tail = custom ? id : path.join("homes", "terminals", id);
  return { root, tail, expected: path.join(root, tail), custom };
}

async function checkCustomHome(binding, fresh) {
  const layout = terminalHomeLayout(binding);
  if (!layout?.custom || !path.isAbsolute(binding.homeDirectory ?? "") || path.relative(layout.expected, binding.homeDirectory))
    invalid();
  const { root, expected } = layout;
  try {
    if (!(await lstat(root)).isDirectory() || path.relative(root, await realpath(root))) invalid();
    const info = await lstat(expected).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info && (fresh || !info.isDirectory() || path.relative(expected, await realpath(expected)))) invalid();
    return expected;
  } catch { invalid(); }
}

// Launchers can have independent environments. Keep this opt-in on the
// machine, outside of downloaded releases, shared workflows and CLI homes.
async function localPreference(dataRoot, localAppData) {
  if (!dataRoot || !localRoot(localAppData)) return;
  const file = path.join(localAppData, "CLI-Link", "terminal-homes.json");
  try {
    const info = await lstat(file).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1 || info.size > 16384 || path.relative(file, await realpath(file))) invalid();
    const config = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    if (config?.schemaVersion !== 1 || !config.roots || typeof config.roots !== "object" || Array.isArray(config.roots)) invalid();
    const roots = Object.keys(config.roots);
    if (roots.some(key => !localRoot(key))) invalid();
    const matches = roots.filter(key => !path.relative(dataRoot, key));
    if (matches.length === 0) return;
    const selected = config.roots[matches[0]];
    if (matches.length !== 1 || !localRoot(selected)) invalid();
    return selected;
  } catch { invalid(); }
}

// Resolve once on a new reservation. A deferred window does not create an empty CLI profile.
export async function newTerminalHome(installationRoot, id, { terminalHomeRoot, baseEnv = process.env } = {}, dataRoot) {
  const selected = terminalHomeRoot ?? baseEnv.CLI_LINK_TERMINAL_HOME_ROOT ?? await localPreference(dataRoot, baseEnv.LOCALAPPDATA);
  if (selected == null || selected === "") return { homeDirectory: path.join(installationRoot, "homes", "terminals", id) };
  if (!localRoot(selected)) invalid();
  const root = path.resolve(selected);
  const fields = { terminalHomeRoot: root, homeDirectory: path.join(root, id) };
  await checkCustomHome({ installationRoot, id, ...fields }, true);
  return fields;
}

export function terminalChannelPaths(record) {
  const { installationRoot, homeDirectory, terminalHomeRoot } = record;
  return { installationRoot, homeDirectory, ...(terminalHomeRoot === undefined ? {} : { terminalHomeRoot, terminalId: record.id }) };
}

export function checkedTerminalHome({ terminalId, ...binding }) {
  return checkCustomHome({ ...binding, id: terminalId }, false);
}
