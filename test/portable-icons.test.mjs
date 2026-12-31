import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { temporary } from "../fixtures/portable-package.mjs";
import { trimPortableIcons } from "../scripts/build-portable.mjs";

const retained = ["LICENSE", "README.md", "package.json", "dist/umd/lucide.js", "dist/umd/lucide.js.map", "dist/umd/lucide.min.js", "dist/umd/lucide.min.js.map", "dist/cjs/lucide.js", "dist/cjs/lucide.js.map"];
const omitted = ["dist/esm/lucide.mjs", "dist/esm/icons/workflow.mjs", "dist/esm/icons/workflow.mjs.map", "dist/lucide.d.ts"];

async function fixture(app, skip) {
  const files = [...retained, ...omitted].map((name) => "node_modules/lucide/" + name);
  files.push("node_modules/another-package/dist/esm/index.mjs", "node_modules/another-package/dist/types.d.ts", "web/app.js");
  for (const name of files) {
    if (name === "node_modules/lucide/" + skip) continue;
    const target = path.join(app, name);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, "unchanged " + name, { flag: "wx" });
  }
  return files;
}

test("portable icon trimming preserves runtime bundles, licenses and unrelated dependencies", async (t) => {
  const root = await temporary(t), app = path.join(root, "staged"), development = path.join(root, "development");
  const files = await fixture(app);
  await fixture(development);
  await trimPortableIcons(app);
  for (const name of files) {
    const expected = "unchanged " + name;
    assert.equal(await readFile(path.join(development, name), "utf8"), expected);
    if (omitted.some((entry) => name === "node_modules/lucide/" + entry)) {
      await assert.rejects(readFile(path.join(app, name)), { code: "ENOENT" });
    } else assert.equal(await readFile(path.join(app, name), "utf8"), expected);
  }
});

test("missing runtime icon bundle or license stops trimming before any source is removed", async (t) => {
  const root = await temporary(t);
  for (const [index, missing] of ["dist/umd/lucide.js", "LICENSE"].entries()) {
    const app = path.join(root, "staged-" + index);
    await fixture(app, missing);
    await assert.rejects(trimPortableIcons(app), { code: "ENOENT" });
    for (const name of omitted) assert.equal(await readFile(path.join(app, "node_modules/lucide", name), "utf8"), "unchanged node_modules/lucide/" + name);
  }
});
