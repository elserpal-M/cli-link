import path from "node:path";
import { readTerminalDesktopContext } from "../src/terminals.mjs";

// A running CLI can use this exact command before its long-lived MCP reloads.
// No chat export or temporary prompt file is written.
try {
  const options = {};
  const argv = process.argv.slice(2);
  if (argv.includes("--help")) {
    console.log("node scripts/read-desktop-context.mjs --root PATH --project ID --terminal ID [--thread UUID] [--cursor VALUE] [--limit 20] [--max-chars 24000]");
  } else {
    for (let i = 0; i < argv.length; i++) {
      const key = { "--root": "root", "--project": "project", "--terminal": "terminalId", "--thread": "threadId", "--cursor": "cursor", "--limit": "limit", "--max-chars": "maxChars" }[argv[i]];
      if (!key || !argv[i + 1] || options[key] !== undefined) throw new Error();
      options[key] = ["limit", "maxChars"].includes(key) ? Number(argv[++i]) : argv[++i];
    }
    if (!options.root || !options.project || !options.terminalId || !path.isAbsolute(options.root)) throw new Error();
    console.log(JSON.stringify(await readTerminalDesktopContext(options.root, options), null, 2));
  }
} catch (error) {
  console.error(/^(?:desktop_|invalid_desktop_|terminal_identity_)/.test(error.code ?? "") ? error.code : "desktop_context_read_failed");
  process.exitCode = 1;
}
