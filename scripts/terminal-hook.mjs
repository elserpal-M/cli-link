#!/usr/bin/env node
import { writeSync } from "node:fs";
import { currentHookBudget, readHookEvent, requireHookTime, runHookWithBudget } from "../src/hook-budget.mjs";

// import() does not accept an AbortSignal. A stalled loader can keep Node
// alive past the native timeout even when the foreground budget has expired.
// Only during import are we certain no observation, lock or write has begun.
function exitStalledImport() {
  try { writeSync(1, "{}"); }
  finally { process.exit(0); }
}

async function loadForegroundActivity(observation = false) {
  requireHookTime();
  const { signal } = currentHookBudget();
  signal.addEventListener("abort", exitStalledImport, { once: true });
  try {
    return observation ? await import("../src/terminal-observation.mjs") : await import("../src/terminal-activity.mjs");
  }
  finally { signal.removeEventListener("abort", exitStalledImport); }
}

const names = { "--root": "root", "--project": "project", "--terminal-id": "terminalId", "--run-id": "runId" };
async function main() {
  const input = {};
  let inbox = false;
  let image = false;
  let agyEvent = null;
  for (let index = 2; index < process.argv.length; index++) {
    if (process.argv[index] === "--inbox" && !inbox) { inbox = true; continue; }
    if (process.argv[index] === "--image" && !image) { image = true; continue; }
    if (process.argv[index] === "--agy-event" && !agyEvent) { agyEvent = process.argv[++index]; continue; }
    const name = names[process.argv[index]];
    const value = process.argv[++index];
    if (!name || !value || value.startsWith("--") || input[name]) throw new Error("Invalid hook arguments.");
    input[name] = value;
  }
  // A Codex hook command omits the run so its trusted hash survives a resume. That CLI carries
  // the run it was launched with in its own environment; a later launch never relabels it.
  input.runId ??= process.env.KELIVO_BRIDGE_RUN_ID;
  if (Object.keys(input).length !== 4 || !input.runId) throw new Error("Missing hook arguments.");
  if ([inbox, image, Boolean(agyEvent)].filter(Boolean).length > 1) throw new Error("Conflicting hook modes.");
  // Deadlines count from process launch. A burst of cold starts can spend the
  // input budget before JS runs. Credit only startup beyond the first second,
  // once, leaving 400 ms to drain queued input even after a 4 s cold start.
  const startupGrace = Math.min(3000, Math.max(0, performance.now() - 1000));
  const event = await readHookEvent(image
    ? { ms: 7500, limit: (await import("../src/claude-image-hook.mjs")).IMAGE_HOOK_INPUT_BYTES }
    : inbox ? undefined : { ms: 1400 + startupGrace });
  const identity = { project: input.project, terminalId: input.terminalId, runId: input.runId };
  if (image) {
    // Read also handles ordinary text. Those calls need neither the terminal
    // registry/workflow modules nor an image codec in this separate hook.
    let output = {};
    if (event?.hook_event_name === "PostToolUse" && event.tool_name === "Read" && event.tool_response?.type === "image") {
      output = await runHookWithBudget(11500, async () => {
        const { transformTerminalImage } = await import("../src/terminal-activity.mjs");
        return transformTerminalImage(input.root, identity, event);
      });
    }
    process.stdout.write(JSON.stringify(output));
    return;
  }
  if (inbox) {
    const { waitForTerminalInbox } = await import("../src/terminal-activity.mjs");
    const notice = await waitForTerminalInbox(input.root, identity, event);
    if (notice) { process.stderr.write(notice); process.exitCode = 2; }
    return;
  }
  // Native lifecycle handlers allow 15s (3s for Codex SessionEnd/Interrupt).
  // The shorter Node budgets leave time for the Windows shell and pipe exit.
  const fast = ["SessionEnd", "Interrupt"].includes(event?.hook_event_name);
  const { activity, result } = await runHookWithBudget(fast ? 1700 : 2800 + startupGrace, async () => {
    let activity;
    const loadLifecycle = async () => (activity ??= await loadForegroundActivity()).lifecycle;
    if (agyEvent) activity = await loadForegroundActivity();
    const observer = agyEvent ? null : await loadForegroundActivity(true);
    requireHookTime();
    const result = agyEvent
      ? await activity.observeAntigravityEvent(input.root, identity, agyEvent, event)
      : await observer.observeTerminalEvent(input.root, identity, event, {}, loadLifecycle);
    return { activity, result };
  });
  const { output, resume, approval } = result;
  if (approval) {
    process.stdout.write(JSON.stringify(await activity.waitForNativeApproval(input.root, identity, approval)));
    return;
  }
  if (!agyEvent) process.stdout.write(JSON.stringify(output));
  // Opt-in recovery, only from the failure event this process accepted and planned for itself. An
  // event that was rejected — another run, another session, a subagent, a directory this window does
  // not own — is given no plan and never picks one up from disk. The wait happens here in the
  // background hook process, so nothing polls, no timer service is involved, and no model turn is
  // spent deciding. An opted-out window is not planned for at all, and exits exactly as before.
  if (resume) {
    try {
      await new Promise((resolve) => setTimeout(resolve, resume.waitMs));
      for (;;) {
        const remaining = await activity.remainingResumeWait(input.root, identity, resume);
        if (remaining === null) return;
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, remaining));
      }
      // Exit code 2 from an asyncRewake hook is what starts the next turn in an idle session, and
      // confirming consumes the plan once, so a duplicate or late hook cannot start a second one.
      // The fixed reminder never includes the provider's raw error or repeats task context.
      if (await activity.confirmResume(input.root, identity, resume)) {
        if (agyEvent) process.stdout.write(JSON.stringify({ decision: "continue", reason: activity.resumeReminder() }));
        else { process.stderr.write(activity.resumeReminder()); process.exitCode = 2; }
        return;
      }
    } catch { /* a window that cannot be resumed safely is simply left alone */ }
  }
  if (agyEvent) process.stdout.write(JSON.stringify(output));
}

try {
  await main();
} catch {
  // Hook failures must neither block the user's terminal nor print private input/errors.
  process.stdout.write("{}");
}

