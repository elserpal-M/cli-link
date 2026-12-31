#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { startChannelDiagnostics, requestSession } from "../src/channel-diagnostics.mjs";
import { acquireDirectoryLock } from "../src/lock.mjs";

// Settings contain a loopback access token and public upstream identity, never
// the provider API key. Original client authorization is forwarded by the relay.
if (process.argv.length !== 4 || process.argv[2] !== "--config" || !path.isAbsolute(process.argv[3])) {
  process.stderr.write("Usage: node response-replay-relay.mjs --config <absolute settings path>\n");
  process.exit(2);
}
let release, relay;
const stop = () => { relay?.close().catch(() => {}); };
try {
  const configFile = process.argv[3];
  const settings = JSON.parse(await readFile(configFile, "utf8"));
  const upstream = new URL(settings.upstream);
  if (upstream.protocol !== "https:" || upstream.hostname !== "agentrouter.org" || upstream.username || upstream.password
    || upstream.search || upstream.hash || !path.isAbsolute(settings.root)) throw new Error("invalid_settings");
  release = await acquireDirectoryLock(configFile + ".owner", { waitMs: 1000 });
  relay = await startChannelDiagnostics({ root: settings.root, project: "desktop", client: "codex-desktop",
    serviceId: settings.serviceId, runId: randomUUID(), channel: settings.channel, upstream: upstream.href,
    connection: settings.connection, replayCompatibility: true, canStop: async () => true,
    context: async headers => ({ sessionId: requestSession(headers), taskAssociation: "none" }) });
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  // Do not print the token-bearing connection URL.
  process.stdout.write(JSON.stringify({ state: "running", serviceId: settings.serviceId, pid: process.pid, replayCompatibility: true }) + "\n");
  await relay.closed;
} catch {
  process.stderr.write("The AG replay compatibility relay could not start. Check its local settings and port.\n");
  process.exitCode = 1;
} finally {
  process.off("SIGINT", stop); process.off("SIGTERM", stop);
  await relay?.close().catch(() => {});
  await release?.();
}
