import { watch } from "node:fs";
import { activityFileName, readTerminalActivity } from "./terminal-activity.mjs";
import { nativeTabTitleSequence } from "./terminal-window-grouping.mjs";

const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// The runner already owns the display name. Only activity-file changes (plus
// its existing heartbeat) read state; animation frames perform no file I/O.
export function startTerminalTitleActivity(record, { writeTitle, readActivity = readTerminalActivity, watchDirectory = watch } = {}) {
  let current = record, session, base = nativeTabTitleSequence(record), last, activity;
  let running = false, closed = false, frame = 0, timer, settledRepaint, watcher;
  let requested = false, reading = false, inFlight = Promise.resolve();
  const working = () => {
    if (!running || activity?.phase !== "working" || activity.event === "Interrupt") return false;
    const recovery = current.codexRecovery;
    // A new hook can arrive while the previous recovery poll is still waiting.
    // That older observation must not hide work which has already resumed.
    return !(recovery?.runId === current.runId
      && ["waiting_for_retry", "waiting_for_turn", "waiting_for_user", "unavailable"].includes(recovery.state)
      && !(Date.parse(activity.updatedAt) > Date.parse(recovery.checkedAt)));
  };
  const paint = (force = false) => {
    const title = working() ? base.replace("\x1b]0;", `\x1b]0;${frames[frame]} `) : base;
    if (title && (force || title !== last)) { try { writeTitle(title, force); last = title; } catch {} }
  };
  const render = (reassertIdle = false) => {
    if (closed) return;
    if (base && working()) {
      clearTimeout(settledRepaint); settledRepaint = null;
      if (!timer) { frame = 0; timer = setInterval(() => { frame = (frame + 1) % frames.length; paint(); }, 100); timer.unref?.(); }
    } else if (timer) {
      clearInterval(timer); timer = null; frame = 0;
      // PowerShell restores the title captured before invoking a hook command.
      // Repaint once after it returns; the existing heartbeat also repairs a
      // later restore without keeping an idle animation or reading more files.
      settledRepaint = setTimeout(() => { settledRepaint = null; if (!closed && !working()) paint(true); }, 500);
      settledRepaint.unref?.();
    }
    paint(reassertIdle && !working());
  };
  const refresh = () => {
    if (closed) return inFlight;
    requested = true;
    if (reading) return inFlight;
    reading = true;
    inFlight = (async () => {
      while (requested && !closed) {
        requested = false;
        const observed = current;
        const next = await Promise.resolve().then(() => readActivity(observed)).catch(() => null);
        if (closed) return;
        if (observed.runId !== current.runId || observed.nativeSessionId !== current.nativeSessionId) continue;
        activity = next; render();
      }
    })().finally(() => { reading = false; });
    return inFlight;
  };
  try {
    // Atomic replacement changes the directory entry, so watch the parent.
    watcher = watchDirectory(record.homeDirectory, { persistent: false }, (_event, filename) => {
      if (filename == null || String(filename) === activityFileName(current)) void refresh();
    });
    watcher.on("error", () => { watcher.close(); activity = null; render(); });
  } catch { /* The existing runner heartbeat can still refresh activity. */ }
  render();
  return {
    update(value, nativeSession = session, { refreshActivity = true, reassertIdle = false } = {}) {
      current = value; session = nativeSession; base = nativeTabTitleSequence(current, session);
      render(reassertIdle); return refreshActivity ? refresh() : inFlight;
    },
    setRunning(value) { running = value; activity = null; render(); return value ? refresh() : inFlight; },
    async close() {
      running = false; render(); closed = true; requested = false;
      watcher?.close(); clearInterval(timer); clearTimeout(settledRepaint); await inFlight;
    },
  };
}
