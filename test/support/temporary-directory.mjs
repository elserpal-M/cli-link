import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

const directories = [];

export async function temporaryDirectory(prefix) {
  const parent = path.resolve(os.tmpdir());
  const directory = await mkdtemp(path.join(parent, prefix));
  assert.equal(path.dirname(directory), parent);
  directories.push(directory);
  return directory;
}

after(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
});
