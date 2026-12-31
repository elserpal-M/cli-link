import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { sessionIdentityFromFile, sessionMetadataFromFile } from "./claude-history.mjs";

export const claudeMetadataKey = file => createHash("sha256").update(path.resolve(file)).digest("hex");
export const reusableClaudeMetadata = (entry, sessionId, version) => entry?.version === version && entry.sessionId === sessionId
  && typeof entry.valid === "boolean" && [entry.title, entry.cwd].every(value => value === null || typeof value === "string" && value.length <= 160)
  && [null, "custom", "ai"].includes(entry.titleSource);

export async function readClaudeDisplayCache(file) {
  if (file) {
    try {
      const value = JSON.parse(await readFile(file, "utf8"));
      if (value.schemaVersion === 1 && Array.isArray(value.entries) && value.entries.length <= 500) return value;
    } catch { /* Optional display metadata never prevents native discovery. */ }
  }
  return { schemaVersion: 1, entries: [] };
}

export async function createClaudeDisplayMetadataReader(file) {
  const saved = await readClaudeDisplayCache(file);
  const entries = new Map(saved.entries.filter(entry => entry && typeof entry.key === "string").map(entry => [entry.key, entry]));
  return async (nativeFile, sessionId, version) => {
    const entry = entries.get(claudeMetadataKey(nativeFile));
    if (!reusableClaudeMetadata(entry, sessionId, version)) return sessionMetadataFromFile(nativeFile, sessionId, version);
    // Cached titles are display data, never proof of native identity. Read the
    // original first identity field freshly without scanning the remaining body.
    const identity = await sessionIdentityFromFile(nativeFile, sessionId);
    return { ...entry, valid: identity.valid };
  };
}
