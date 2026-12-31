import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { atomicWrite } from "./atomic-file.mjs";
import { withCodexMetadataClient } from "./codex-recovery.mjs";

const key = value => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const failed = () => Object.assign(new Error("The CLI Link hooks could not be trusted. Check this CLI version and this window's hook configuration."),
  { code: "invalid_cli_configuration" });

// Trust only exact Bridge-owned handlers in this window's hooks.json, using hashes reported
// by the native client. No blanket bypass, project hook, policy hook or enabled=false override.
export async function trustCodexHooks(record, commands, deps = {}) {
  const read = deps.readHooks ?? (() => withCodexMetadataClient(record,
    request => request("hooks/list", { cwds: [record.cwd] }), deps));
  let result;
  try { result = await read(); } catch { throw failed(); }
  const entry = result?.data?.find(item => typeof item.cwd === "string" && key(item.cwd) === key(record.cwd));
  if (!entry || !Array.isArray(entry.hooks) || entry.errors?.length) throw failed();
  const source = path.join(record.homeDirectory, "hooks.json");
  const hooks = entry.hooks.filter(hook => hook.handlerType === "command" && !hook.isManaged
    && typeof hook.sourcePath === "string" && key(hook.sourcePath) === key(source) && commands.includes(hook.command));
  if (!hooks.some(hook => hook.eventName === "permissionRequest") || hooks.some(hook =>
    typeof hook.key !== "string" || !hook.key || !/^sha256:[0-9a-f]{64}$/i.test(hook.currentHash))) throw failed();
  const file = path.join(record.homeDirectory, "config.toml");
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw failed();
  const settings = parse(await readFile(file, "utf8"));
  if (settings.hooks !== undefined && !object(settings.hooks)
    || settings.hooks?.state !== undefined && !object(settings.hooks.state)) throw failed();
  const state = { ...settings.hooks?.state };
  for (const hook of hooks) {
    const previous = state[hook.key];
    if (previous !== undefined && !object(previous)) throw failed();
    state[hook.key] = { ...previous, trusted_hash: hook.currentHash };
  }
  settings.hooks = { ...settings.hooks, state };
  await atomicWrite(file, stringify(settings), { mode: 0o600 });
  return { trusted: hooks.length };
}
