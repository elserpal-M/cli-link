import path from "node:path";
import { lstat, mkdir, readFile, realpath, stat, symlink } from "node:fs/promises";
import { atomicWrite } from "./atomic-file.mjs";

export const agyGoogleAccountId = "agy:google-account";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const invalid = message => { throw Object.assign(new Error(message), { code: "agy_invalid_profile" }); };

async function linkDirectory(destination, source) {
  const target = await realpath(source);
  const existing = await lstat(destination).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing) {
    if (await realpath(destination) !== target)
      invalid("The managed profile already points to a different native data directory.");
    return;
  }
  try { await symlink(target, destination, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (error.code !== "EEXIST" || !(await lstat(destination)).isSymbolicLink() || await realpath(destination) !== target) throw error;
  }
}

export async function shareAntigravityWindowHistory(home, accountHome) {
  const accountData = path.join(accountHome, ".gemini", "antigravity-cli");
  await mkdir(accountData, { recursive: true });
  for (const name of ["conversations", "brain"]) {
    const source = path.join(home, ".gemini", "antigravity-cli", name);
    await mkdir(source, { recursive: true });
    await linkDirectory(path.join(accountData, name), source);
  }
}

// ACP persists its authentication choice in its own cache. Keep that cache away
// from the user's App/CLI login while reusing the original DB and artifact files.
// No conversation, login credential, runtime, or database is copied.
export async function prepareAntigravityProfile({ profileDir, nativeDataDir, sessionId, modelSettings }) {
  if (!UUID.test(sessionId ?? "") || !path.isAbsolute(profileDir ?? "") || !path.isAbsolute(nativeDataDir ?? ""))
    invalid("Choose an exact native conversation and absolute profile paths.");
  const original = await realpath(nativeDataDir);
  const base = path.resolve(profileDir);
  const account = modelSettings?.authMethod === "oauth-personal";
  const geminiDir = account ? path.join(base, "google-account", ".gemini") : base;
  const destination = path.join(geminiDir, "antigravity-cli");
  if (base === path.dirname(original) || destination === original)
    invalid("The managed authentication profile must be separate from the user's login.");
  const database = path.join(original, "conversations", `${sessionId}.db`);
  if (!(await stat(database)).isFile()) invalid("The selected native conversation does not exist.");
  const brain = path.join(original, "brain", sessionId);
  if (!(await stat(brain)).isDirectory()) invalid("The selected native conversation's artifacts do not exist.");
  await mkdir(path.join(destination, "brain"), { recursive: true });
  await linkDirectory(path.join(destination, "conversations"), path.join(original, "conversations"));
  await linkDirectory(path.join(destination, "brain", sessionId), brain);
  if (modelSettings && !account) {
    const file = path.join(destination, "settings.json");
    const settings = JSON.parse(await readFile(file, "utf8").catch(error => error.code === "ENOENT" ? "{}" : Promise.reject(error)));
    await atomicWrite(file, JSON.stringify({ ...settings, customModelsConfig: modelSettings.customModelsConfig }, null, 2) + "\n");
  }
  return { geminiDir, nativeDataDir: original, sessionId, database };
}
