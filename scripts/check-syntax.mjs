import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
let checked = 0;
for (const directory of ["src", "web", "scripts", "portable"]) {
  const files = readdirSync(path.join(root, directory), { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (!file.isFile() || !/\.[cm]?js$/.test(file.name)) continue;
    const result = spawnSync(process.execPath, ["--check", path.join(file.parentPath, file.name)], { stdio: "inherit", windowsHide: true });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
    checked++;
  }
}
console.log(`Checked ${checked} JavaScript files.`);
