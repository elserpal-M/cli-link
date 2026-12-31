import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// The helper holds the original Windows process and UIA handles while the
// service rechecks the session. No key or command text is accepted from a caller.
export async function quitNativeCodex(command, { beforeQuit, afterInput, afterCliExit }) {
  const helper = spawn(command.command, command.args, {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: 22000,
  });
  const closed = new Promise(resolve => {
    helper.once("error", () => resolve(false));
    helper.once("close", code => resolve(code === 0));
  });
  helper.stdin.on("error", () => {}); // A closed helper cannot confirm a send.
  let rechecked = false, approved = false, sent = false, code;
  try {
    for await (const line of createInterface({ input: helper.stdout, crlfDelay: Infinity })) {
      if (line === "ready" && !rechecked) {
        rechecked = true;
        approved = await beforeQuit().catch(() => false);
        helper.stdin.end(approved ? "quit\n" : "cancel\n");
      } else if (line === "sent" && approved) {
        sent = true;
        await afterInput();
      } else if (line === "cli_exited" && sent) {
        await afterCliExit();
      } else if (line.startsWith("{")) {
        code = JSON.parse(line).code;
      }
    }
  } finally {
    helper.stdin.end();
  }
  const finished = await closed;
  const tab = sent && finished && code === "quit_tab_closed" ? "closed"
    : sent && finished && code === "quit_tab_retained" ? "retained" : "unknown";
  const refused = finished && (code === "quit_not_sent" || code === "quit_input_changed");
  const delivery = sent ? "sent" : !approved || refused ? "not_sent" : "unconfirmed";
  if (delivery === "not_sent") {
    if (rechecked && !approved) return { delivery, tab, code: "window_exit_recheck_failed" };
    if (refused || finished && ["focus_target_changed", "native_tab_focus_unavailable", "process_identity_unconfirmed", "focus_unavailable"].includes(code))
      return { delivery, tab, code };
  }
  return { delivery, tab };
}
