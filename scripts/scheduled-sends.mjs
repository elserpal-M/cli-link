import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cancelScheduledSend, getScheduledSend, listScheduledSends, runDueScheduledSends, scheduleSend, startScheduledSendMonitor } from "../src/scheduled-sends.mjs";

export async function runScheduledSends(options) {
  const { root, project } = options;
  if (options.createFile) return scheduleSend(root, { ...JSON.parse(await readFile(options.createFile, "utf8")), project });
  if (options.cancel) return cancelScheduledSend(root, { project, scheduleId: options.cancel, expectedRevision: Number(options.revision) });
  if (options.once) return runDueScheduledSends(root, { project, scheduleId: options.scheduleId }, options);
  if (!options.watch) return listScheduledSends(root, project);
  if (options.scheduleId) await getScheduledSend(root, { project, scheduleId: options.scheduleId });
  const monitor = startScheduledSendMonitor(root, { ...options, keepAlive: true });
  let ending = false;
  const stop = async () => {
    if (ending) return;
    ending = true; clearInterval(statusTimer);
    process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal);
    await monitor.close();
  };
  const onSignal = () => { stop().catch(() => { process.exitCode = 1; }); };
  const statusTimer = setInterval(async () => {
    if (!options.scheduleId || ending) return;
    try {
      const record = await getScheduledSend(root, { project, scheduleId: options.scheduleId });
      if (["sent", "failed", "uncertain", "cancelled"].includes(record.status)) {
        console.log(JSON.stringify({ scheduleId: record.id, status: record.status, delivery: record.delivery, code: record.code }));
        await stop();
      }
    } catch { /* The pending schedule is retained; a state read never resends it. */ }
  }, 1000);
  process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
  try { await monitor.tick(); }
  catch (error) { await stop(); throw error; }
  return { watching: true, project, scheduleId: options.scheduleId ?? null, pid: process.pid };
}

function parseArgs(argv) {
  const options = { root: process.env.KELIVO_BRIDGE_ROOT || path.resolve(import.meta.dirname, "../../shared") };
  const names = { "--root": "root", "--project": "project", "--schedule-id": "scheduleId", "--create-file": "createFile",
    "--cancel": "cancel", "--revision": "revision", "--installation-root": "installationRoot" };
  for (let i = 0; i < argv.length; i++) {
    if (["--watch", "--once", "--help"].includes(argv[i])) { options[argv[i].slice(2)] = true; continue; }
    if (!names[argv[i]] || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Error("invalid_schedule_arguments");
    options[names[argv[i]]] = argv[++i];
  }
  if (options.help) return options;
  if (!options.project || [options.watch, options.once, options.createFile, options.cancel].filter(Boolean).length > 1) throw new Error("invalid_schedule_arguments");
  options.root = path.resolve(options.root); return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) console.log("node scripts/scheduled-sends.mjs --root PATH --project ID [--create-file JSON | --cancel ID --revision N | --once | --watch [--schedule-id ID]] [--installation-root PATH]\nSchedules persist locally. Keep this runner or a writable CLI Link panel running; Desktop is not required. No automatic replay follows uncertain delivery.");
    else console.log(JSON.stringify(await runScheduledSends(options)));
  } catch (error) { console.error(/^(?:invalid_schedule|schedule_)[a-z_]+$/.test(error.code ?? error.message ?? "") ? error.code ?? error.message : "scheduled_send_unavailable"); process.exitCode = 1; }
}
