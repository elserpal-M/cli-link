import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finalizePackage, writePackageZip } from "../scripts/build-portable.mjs";
import { assetName, fileHash, inside, listFiles, removeOwned } from "../src/portable-package.mjs";

export async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-portable-test-"));
  t.after(() => removeOwned(os.tmpdir(), root));
  return root;
}

// Small real package/ZIP fixtures. The placeholder executable is never run;
// process acceptance uses a separately built package with official Node.
export async function makePackage(directory, version = "1.0.0") {
  const files = {
    "app/package.json": JSON.stringify({ name: "portable-test", version, type: "module" }),
    "app/src/portable-host.mjs": "// fixture\n",
    "app/scripts/start-portable.mjs": "// fixture\n",
    "app/scripts/apply-portable-update.mjs": "// fixture\n",
    "runtime/node.exe": "placeholder executable",
    "runtime/LICENSE": "fixture license",
  };
  for (const [name, content] of Object.entries(files)) {
    const file = inside(directory, "payload/" + name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, { flag: "wx" });
  }
  return finalizePackage(directory, { version, nodeVersion: "v22.22.1" });
}

export async function archivePackage(directory, destination, version) {
  const name = assetName(version);
  await writePackageZip(directory, destination);
  return {
    bytes: await readFile(destination),
    asset: { name, size: (await stat(destination)).size, sha256: await fileHash(destination),
      url: `https://github.com/sample/bridge/releases/download/v${version}/${name}` },
  };
}

export async function snapshot(directory) {
  const result = {};
  for (const name of await listFiles(directory)) result[name] = await fileHash(path.join(directory, name));
  return result;
}
