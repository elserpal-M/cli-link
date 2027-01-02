// Native-turn callbacks record state and optionally inject fresh inbox notices.
import { readHookEvent, runHookWithBudget } from "../src/hook-budget.mjs";

let emitted = false;
async function handleEvent(options, event) {
  const { readFile, access } = await import("node:fs/promises"), { default: path } = await import("node:path");
  if (!path.isAbsolute(options.root ?? "") || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(options.project ?? "")
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(event.conversationId ?? "")) throw new Error("invalid_hook_identity");
  // Most App chats are not connected. Avoid loading the workflow modules for
  // those callbacks, and never enumerate conversations or their transcripts.
  const file = path.join(options.root, ".runtime", "antigravity-app", options.project, "agy-app-" + event.conversationId.toLowerCase() + ".json");
  let binding = await readFile(file, "utf8").then(JSON.parse).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
  if (options.event === "PreInvocation" && event.hookEventName === "PreInvocation"
    && event.conversationId === process.env.ANTIGRAVITY_CONVERSATION_ID) {
    const index = path.join(options.root, ".runtime", "antigravity-app", "creations", ".native", event.conversationId.toLowerCase() + ".json");
    const pending = await access(index).then(() => true, error => error.code === "ENOENT" ? false : Promise.reject(error));
    if (pending) {
      const { connectCreatedAntigravityAppFromHook } = await import("../src/antigravity-app-create.mjs");
      await connectCreatedAntigravityAppFromHook(options.root, options.project, event);
      binding = await readFile(file, "utf8").then(JSON.parse);
    }
  }
  if (!binding) throw new Error("inbox_disabled");
  if (!binding.enabled || !binding.autoReceive && !binding.autoWake && !binding.recover) throw new Error("inbox_disabled");
  const { deliverAntigravityAppHook, observeAntigravityAppHook } = await import("../src/antigravity-app.mjs");
  const observation = await observeAntigravityAppHook(options.root, { project: options.project, conversationId: event.conversationId }, options.event, event);
  if (observation?.state === "ignored") return;
  if (!binding.autoReceive) throw new Error("inbox_disabled");
  await deliverAntigravityAppHook(options.root, { project: options.project, conversationId: event.conversationId }, options.event, event, {
    emit: output => new Promise((resolve, reject) => {
      emitted = true;
      process.stdout.write(JSON.stringify(output), error => error ? reject(error) : resolve());
    }),
  });
}

try {
  const options = {}, keys = { "--root": "root", "--project": "project", "--event": "event" };
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = keys[process.argv[index]], value = process.argv[index + 1];
    if (!key || !value || options[key]) throw new Error("invalid_hook_arguments");
    options[key] = value;
  }
  const event = await readHookEvent();
  // App callbacks have a separate native 40s limit and can bind new chats.
  await runHookWithBudget(5000, () => handleEvent(options, event));
} catch { /* Leave the native turn alone; never print private Hook input. */ }
if (!emitted) process.stdout.write("{}");
