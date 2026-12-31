import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { temporary } from "../fixtures/portable-package.mjs";
import { trimPortableDependencyArtifacts } from "../scripts/build-portable.mjs";

test("portable dependencies still execute ESM and CommonJS exports with runtime assets and notices intact", async t => {
  const root = await temporary(t), app = path.join(root, "app");
  const files = {
    "node_modules/fixture/package.json": JSON.stringify({
      name: "fixture", type: "module",
      exports: { types: "./index.d.ts", import: "./index.mjs", require: "./index.cjs" },
    }),
    "node_modules/fixture/index.mjs": 'export default "esm";\n//# sourceMappingURL=index.mjs.map\n',
    "node_modules/fixture/index.cjs": 'module.exports = "cjs";\n//# sourceMappingURL=index.cjs.map\n',
    "node_modules/fixture/index.ts": "export default 'source';",
    "node_modules/fixture/data.map": "runtime asset",
    "node_modules/fixture/LICENSE": "upstream notice",
    "node_modules/fixture/test/index.js": "public test helper",
    "node_modules/fixture/dist/example.js": "runtime example",
    "node_modules/fixture/lib/tsconfig.json": "runtime data",
    "node_modules/fixture/tsconfig.json": "public configuration",
    "node_modules/fixture/.github/workflows/test.yml": "public workflow",
    "node_modules/fixture/.nycrc": "public fixture",
    "node_modules/qs/test/LICENSE": "third party notice",
    "node_modules/qs/.github/SECURITY.md": "reporting instructions",
    "node_modules/fast-uri/lib/utils.js": "runtime library",
    "node_modules/fast-uri/benchmark/package.json": "{}",
    "node_modules/fixture/versions.json": '{"native":"1.0.0"}',
    "node_modules/ajv/package.json": '{"name":"ajv","main":"dist/index.js"}',
    "node_modules/ajv/dist/index.js": 'module.exports = require("../lib/refs/fixture.json").value;',
    "node_modules/ajv/lib/refs/fixture.json": '{"value":"schema-kept"}',
    "node_modules/zod/package.json": '{"name":"zod","type":"module","exports":{"import":"./index.js","require":"./index.cjs"}}',
    "node_modules/zod/index.js": 'export default "compiled-zod";',
    "node_modules/zod/index.cjs": 'module.exports = "compiled-zod-cjs";',
    "node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js": 'export const transport = "kept";',
    "node_modules/@modelcontextprotocol/sdk/LICENSE": "SDK notice",
    "web/app.js.map": '{"sources":["app.js"]}',
    "web/app.d.ts": "declare const app: string;",
    "run.mjs": 'import value from "fixture"; import zod from "zod"; import {createRequire} from "node:module"; import {readFileSync} from "node:fs"; const require=createRequire(import.meta.url); console.log(JSON.stringify([value,require("fixture"),readFileSync(new URL("./node_modules/fixture/data.map",import.meta.url),"utf8"),zod,require("zod"),require("ajv")]));',
  };
  const removed = ["index.d.ts", "index.d.cts", "index.d.mts", "index.js.map", "index.cjs.map", "index.mjs.map", "index.d.ts.map", "index.d.cts.map", "index.d.mts.map"];
  const development = ["zod/src/index.ts", "zod/src/v4/classic/tests/fixture.ts", "ajv/lib/compile.ts",
    "qs/test/parse.js", "fast-uri/test/fixtures/uri-js-parse.json", "fast-uri/benchmark/equal.mjs",
    "qs/.github/FUNDING.yml", "fast-uri/.github/workflows/ci.yml", "fast-uri/tsconfig.json", "object-inspect/.nycrc",
    "json-schema-traverse/spec/index.spec.js", "object-inspect/example/all.js", "pend/test.js", "safer-buffer/tests.js",
    "@modelcontextprotocol/sdk/dist/esm/examples/server/fixture.js", "@modelcontextprotocol/sdk/dist/cjs/examples/client/fixture.js"];
  for (const [name, content] of Object.entries({ ...files, ...Object.fromEntries(removed.map(name => ["node_modules/fixture/" + name, "compiler metadata"])),
    ...Object.fromEntries(development.map(name => ["node_modules/" + name, "unused development file"])) })) {
    const file = path.join(app, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  await trimPortableDependencyArtifacts(app);
  for (const [name, content] of Object.entries(files)) assert.equal(await readFile(path.join(app, name), "utf8"), content);
  for (const name of removed) await assert.rejects(readFile(path.join(app, "node_modules/fixture", name)), { code: "ENOENT" });
  for (const name of development) await assert.rejects(readFile(path.join(app, "node_modules", name)), { code: "ENOENT" });
  const { stdout } = await promisify(execFile)(process.execPath, [path.join(app, "run.mjs")], { cwd: app, windowsHide: true, timeout: 10000 });
  assert.deepEqual(JSON.parse(stdout), ["esm", "cjs", "runtime asset", "compiled-zod", "compiled-zod-cjs", "schema-kept"]);
});
