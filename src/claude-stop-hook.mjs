import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";

const scriptName = "stop_early_end.py";

function utf8Invocation(hook, script) {
  const index = hook.args?.indexOf(script) ?? -1;
  if (index >= 0) {
    if (hook.args.slice(0, index).some((value, i, args) => value === "-X" && args[i + 1] === "utf8")) return hook;
    return { ...hook, args: [...hook.args.slice(0, index), "-X", "utf8", ...hook.args.slice(index)] };
  }
  if (/(?:^|\s)-X\s+utf8(?:\s|$)/.test(hook.command)) return hook;
  return { ...hook, command: hook.command.replace('"' + script + '"', '-X utf8 "' + script + '"') };
}

function relocate(hook, source, destination) {
  if (hook?.type !== "command" || typeof hook.command !== "string") return null;
  const variants = [...new Set([source, source.replaceAll("\\", "/")])];
  let found = false;
  let command = hook.command;
  for (const variant of variants) {
    const quoted = `"${variant}"`;
    if (command.includes(quoted)) {
      command = command.replaceAll(quoted, `"${destination}"`);
      found = true;
    }
  }
  const args = hook.args?.map((value) => {
    if (!variants.includes(value)) return value;
    found = true;
    return destination;
  });
  return found ? utf8Invocation({ ...hook, command, ...(args ? { args } : {}) }, destination) : null;
}

async function configuredHook(configDirectory, destination) {
  const source = path.join(configDirectory, "hooks", scriptName);
  const sourceSettings = await readFile(path.join(configDirectory, "settings.json"), "utf8")
    .catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (sourceSettings === null) return null;
  let settings;
  try { settings = JSON.parse(sourceSettings); }
  catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  const configured = settings?.hooks?.Stop ?? [];
  if (!Array.isArray(configured)) return null;
  const handler = configured.flatMap((group) => Array.isArray(group?.hooks) ? group.hooks : [])
    .filter((hook) => hook?.args == null || Array.isArray(hook.args))
    .map((hook) => relocate(hook, source, destination)).find(Boolean);
  if (!handler) return null;
  const script = await stat(source).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  return script?.isFile() ? { source, handler } : null;
}

// Reuse this explicitly installed user add-on without importing channel secrets,
// unrelated hooks or its shared counter. A caller may supply an authorized Bridge
// template as fallback; the script's presence alone never enables it.
export async function installClaudeStopHook({ homeDirectory, userConfigDirectory, fallbackConfigDirectory }) {
  const destination = path.join(homeDirectory, "hooks", scriptName);
  const selected = await configuredHook(userConfigDirectory, destination)
    ?? (fallbackConfigDirectory ? await configuredHook(fallbackConfigDirectory, destination) : null);
  if (!selected) return { installed: false, reason: "not_configured" };
  const { source, handler } = selected;
  const sourceScripts = [userConfigDirectory, fallbackConfigDirectory].filter(Boolean)
    .map((directory) => path.join(directory, "hooks", scriptName));
  await mkdir(homeDirectory, { recursive: true });
  const release = await acquireDirectoryLock(path.join(homeDirectory, ".bridge-hook-settings.lock"), { waitMs: 3000 });
  try {
    const settingsPath = path.join(homeDirectory, "settings.json");
    const original = await readFile(settingsPath, "utf8").catch((error) => error.code === "ENOENT" ? "{}" : Promise.reject(error));
    const settings = JSON.parse(original);
    const groups = settings.hooks?.Stop ?? [];
    await mkdir(path.dirname(destination), { recursive: true });
    // Never overwrite a user's existing local customization or copy its counter.
    await copyFile(source, destination, constants.COPYFILE_EXCL).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    const hasLocal = groups.some((group) => (group.hooks ?? []).some((hook) => relocate(hook, destination, destination)));
    let changed = false;
    let retained = false;
    const isolated = groups.flatMap((group) => {
      const hooks = (group.hooks ?? []).flatMap((hook) => {
        const local = relocate(hook, destination, destination);
        const external = sourceScripts.map((script) => relocate(hook, script, destination)).find(Boolean);
        if (!local && !external) return [hook];
        if (retained || (external && hasLocal)) { changed = true; return []; }
        retained = true;
        const normalized = local ?? external;
        if (JSON.stringify(normalized) !== JSON.stringify(hook)) changed = true;
        return [normalized];
      });
      return hooks.length || !(group.hooks ?? []).length ? [{ ...group, hooks }] : [];
    });
    if (!retained || changed) {
      const hooks = { ...settings.hooks, Stop: retained ? isolated : [...groups, { hooks: [handler] }] };
      await atomicWrite(settingsPath, JSON.stringify({ ...settings, hooks }, null, 2) + "\n");
    }
    return { installed: true, scriptPath: destination };
  } finally { await release(); }
}
