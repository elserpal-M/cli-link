import { readFile } from "node:fs/promises";

const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
const packages = Object.entries(lock.packages ?? {})
  .filter(([name]) => name.startsWith("node_modules/"))
  .map(([name, metadata]) => ({ name, version: metadata.version, license: metadata.license ?? null }));
const missing = packages.filter((item) => !item.license);
const licenses = Object.groupBy(packages, (item) => item.license ?? "UNKNOWN");
const counts = Object.fromEntries(Object.entries(licenses).map(([license, entries]) => [license, entries.length]));
console.log(JSON.stringify({ packageCount: packages.length, licenses: counts, missing: missing.map(({ name, version }) => ({ name, version })) }, null, 2));
if (missing.length) process.exitCode = 1;
