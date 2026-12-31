import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { acquireDirectoryLock } from "./lock.mjs";
import { atomicWrite } from "./atomic-file.mjs";

export const CORRELATION_HEADER = "x-cli-link-request-context";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const CLIENTS = new Set(["codex-cli", "claude", "codex-desktop"]);
const AAD = Buffer.from("cli-link-request-context:1");
const uuid = value => typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
function project(value) {
  if (!value || !CLIENTS.has(value.client) || !uuid(value.requestId) || !uuid(value.windowId) || !uuid(value.runId)) return null;
  return { requestId: uuid(value.requestId), client: value.client, windowId: uuid(value.windowId), runId: uuid(value.runId),
    sessionId: uuid(value.sessionId), nativeEventId: uuid(value.nativeEventId),
    title: typeof value.title === "string" && value.title.length <= 200 && !/[\u0000-\u001f\u007f]/u.test(value.title) ? value.title : null };
}

// One key per bridge root, loaded once by each existing relay. No per-request
// registry, extra server or plaintext window identifiers travel through CCS.
export function requestCorrelation(root) {
  const file = path.join(root, ".runtime", "request-correlation.key");
  let key;
  async function load(create) {
    if (key) return key;
    const read = async () => {
      try { const value = (await readFile(file, "utf8")).trim(); if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid correlation key."); return Buffer.from(value, "hex"); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    };
    key = await read();
    if (key || !create) return key;
    await mkdir(path.dirname(file), { recursive: true });
    const release = await acquireDirectoryLock(file + ".lock", { waitMs: 1000 });
    try {
      key = await read();
      if (!key) { const created = randomBytes(32); await atomicWrite(file, created.toString("hex") + "\n", { mode: 0o600 }); key = created; }
      return key;
    } finally { await release(); }
  }
  return {
    async seal(input) {
      const value = project(input);
      if (!value) return null;
      try {
        const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", await load(true), iv);
        cipher.setAAD(AAD);
        const bytes = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
        return "1." + Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
      } catch { return null; }
    },
    async open(token) {
      if (typeof token !== "string" || token.length > 2048 || !/^1\.[A-Za-z0-9_-]+$/.test(token)) return null;
      try {
        const material = await load(false);
        if (!material) return null;
        const bytes = Buffer.from(token.slice(2), "base64url");
        if (bytes.length < 29) return null;
        const decipher = createDecipheriv("aes-256-gcm", material, bytes.subarray(0, 12));
        decipher.setAAD(AAD); decipher.setAuthTag(bytes.subarray(12, 28));
        return project(JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")));
      } catch { return null; }
    },
  };
}

export function requestTurn(headers, sessionId) {
  const raw = headers["x-codex-turn-metadata"];
  if (typeof raw !== "string" || raw.length > 4096) return null;
  try { const value = JSON.parse(raw); return uuid(sessionId) && uuid(value?.thread_id) === uuid(sessionId) ? uuid(value.turn_id) : null; } catch { return null; }
}
