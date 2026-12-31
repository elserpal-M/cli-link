import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDashboard } from "../src/dashboard.mjs";
import { isPortableSourceFile, writePackageZip } from "../scripts/build-portable.mjs";
import { extractZip, listFiles, removeOwned } from "../src/portable-package.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const resources = [
  ["lunar.css", "text/css; charset=utf-8"],
  ["lunar-fonts.css", "text/css; charset=utf-8"],
  ["lunar-moon-light.png", "image/png"],
  ["lunar-moon-dark.png", "image/png"],
  ...["serif", "serif-sc", "ui", "mono"].map(name => [`lunar-${name}.woff2`, "font/woff2"]),
];
const notices = ["serif", "serif-sc", "ui", "mono"].map(name => `licenses/lunar-${name}-OFL.txt`);
const previewOnly = ["scripts/serve-ui-candidate.mjs", "scripts/ui-preview-server.mjs", "scripts/ui-preview-browser.js",
  "scripts/verify-ui-preview.mjs", "scripts/verify-windows-ci.mjs", "web/review-before-524.css"];

test("dashboard serves the lunar assets with exact MIME and the existing local boundary", async t => {
  // The approved assets are integrated: exercise their actual bytes over HTTP.
  const originalRead = fs.readFile;
  const bytes = new Map(await Promise.all(resources.map(async ([name]) => [path.resolve(root, "web", name), await originalRead(path.join(root, "web", name))])));
  const noMonitor = { monitor: () => assert.fail("static read must not start native monitors") };
  const server = createDashboard({ root: path.join(os.tmpdir(), "unused-lunar-assets"), project: "assets", readOnly: true,
    terminalService: noMonitor, desktopWakeService: noMonitor, diagnosticsService: noMonitor, scheduleService: noMonitor,
    updateService: { getStatus: () => ({}), check: () => assert.fail("static read must not check updates"), close() {} },
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await server.closeBackground();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, type] of resources) {
    const response = await fetch(`${base}/${name}?v=fixture`);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("content-type"), type, name);
    assert.equal(response.headers.get("cache-control"), "private, no-cache");
    const etag = response.headers.get("etag");
    assert.ok(etag);
    const unchanged = await fetch(`${base}/${name}`, { headers: { "If-None-Match": etag } });
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.get(path.resolve(root, "web", name)), name);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
    const policy = response.headers.get("content-security-policy");
    assert.match(policy, /(?:^|; )font-src 'self'(?:;|$)/);
    assert.doesNotMatch(policy, /https?:|font-src[^;]*(?:data:|\*)/);
    const head = await fetch(`${base}/${name}`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), type);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
  }
  for (const route of ["/lunar-unpublished.woff2", "/licenses/lunar-ui-OFL.txt", "/src/dashboard.mjs"]) {
    assert.equal((await fetch(base + route)).status, 404, route);
  }
  // This public URL is intentionally supplied by the installed dependency,
  // not by a duplicate web/icons.js file.
  const icons = await fetch(base + "/icons.js");
  for (const route of ["/", "/api/session"]) {
    const fresh = await fetch(base + route, { headers: { "If-None-Match": icons.headers.get("etag") } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("cache-control"), "no-store");
    assert.equal(fresh.headers.get("etag"), null);
    await fresh.arrayBuffer();
  }
  assert.equal(icons.status, 200);
  assert.equal(icons.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.deepEqual(Buffer.from(await icons.arrayBuffer()), await originalRead(path.join(root, "node_modules/lucide/dist/umd/lucide.js")));
  assert.equal((await fetch(base + "/lunar-ui.woff2", { headers: { Origin: "https://outside.invalid" } })).status, 403);
  assert.equal((await fetch(base + "/lunar-ui.woff2", { method: "POST" })).status, 405);
});

test("portable selection includes local artwork and font notices without build-only files", async () => {
  const included = [...resources.map(([name]) => "web/" + name), ...notices];
  for (const name of included) assert.equal(isPortableSourceFile(name), true, name);
  for (const name of [".local/lunar-copy.png", "test/lunar-assets.test.mjs", "fixtures/ui-preview-data.mjs", "scripts/build-portable.mjs", "scripts/smoke-live.mjs", "scripts/validate-windows.ps1", ...previewOnly]) {
    assert.equal(isPortableSourceFile(name), false, name);
  }
  for (const name of ["src/dashboard.mjs", "scripts/start-portable.mjs", "portable/MCP.cmd", "package.json", "NOTICE.md"]) {
    assert.equal(isPortableSourceFile(name), true, name);
  }
  const metadata = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(metadata.files.includes("web/"));
  assert.ok(metadata.files.includes("licenses/"));
});

test("portable ZIP preserves selected binary artwork, WOFF2 and separate OFL notices", async t => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "lunar-assets-package-"));
  t.after(() => removeOwned(os.tmpdir(), temporary));
  const input = path.join(temporary, "input"), output = path.join(temporary, "output"), archive = path.join(temporary, "assets.zip");
  const files = new Map([...resources.map(([name]) => ["web/" + name, Buffer.from([0, 255, 31, ...Buffer.from(name)])]),
    ...notices.map(name => [name, Buffer.from("Synthetic OFL notice: " + name)])]);
  const sourceFiles = new Map([...files, ...previewOnly.map(name => [name, Buffer.from("Development-only fixture")])]);
  for (const [name, bytes] of sourceFiles) {
    if (!isPortableSourceFile(name)) continue;
    const file = path.join(input, "app", name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, bytes, { flag: "wx" });
  }
  await writePackageZip(input, archive);
  await extractZip(archive, output);
  assert.deepEqual((await listFiles(output)).sort(), [...files.keys()].map(name => "app/" + name).sort());
  for (const [name, bytes] of files) assert.deepEqual(await fs.readFile(path.join(output, "app", name)), bytes, name);
});
