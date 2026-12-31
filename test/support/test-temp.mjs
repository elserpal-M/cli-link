import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Load before fixture imports, even for a single file run directly with node --test.
const config = new URL("../../.local/test-temp-root.txt", import.meta.url);
const root = process.env.CLI_LINK_TEST_TEMP_ROOT || (existsSync(config)
  ? readFileSync(config, "utf8").trim()
  : path.join(tmpdir(), "cli-link-tests"));
if (!path.isAbsolute(root)) throw new Error("CLI Link test temp root must be an absolute path");
mkdirSync(root, { recursive: true, mode: 0o700 });
const parent = realpathSync.native(root);
const directory = mkdtempSync(path.join(parent, "run-"));

// Existing per-case cleanup runs first. Never sweep sibling or interrupted runs.
process.once("exit", () => {
  if (!existsSync(directory)) return;
  if (path.dirname(directory) !== parent || realpathSync.native(directory) !== directory) {
    throw new Error("Refusing to remove a redirected test directory");
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
});
process.env.TEMP = process.env.TMP = process.env.TMPDIR = directory;
