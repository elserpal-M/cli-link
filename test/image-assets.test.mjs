import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MAX_IMAGE_BYTES, prepareImages } from "../src/image-assets.mjs";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-images-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^cli-link-images-/);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
const solid = (width = 800, height = 400) => sharp({ create: { width, height, channels: 4,
  background: { r: 20, g: 50, b: 80, alpha: 0.5 } } });
async function png(root) {
  const file = path.join(root, "原图.png");
  await solid().png().toFile(file);
  return file;
}

test("prepares actual WebP paths at original resolution and preserves source bytes and alpha", async t => {
  const root = await fixture(t), source = await png(root), before = await readFile(source);
  const result = await prepareImages(root, { project: "images", paths: [source] });
  assert.equal(result.addedImageInputs, 0);
  assert.equal(result.quality, 90); assert.equal(result.maxDimension, null);
  const item = result.images[0];
  assert.equal(item.ok, true); assert.notEqual(item.path, source);
  assert.equal(item.sourcePath, source); assert.equal(item.mimeType, "image/webp");
  assert.deepEqual([item.width, item.height], [800, 400]);
  assert.deepEqual(await readFile(source), before);
  const output = await readFile(item.path), meta = await sharp(output).metadata();
  assert.equal(meta.format, "webp"); assert.equal(meta.hasAlpha, true);
  assert.equal(item.sourceBytes, before.length); assert.equal(item.bytes, output.length);
  assert.equal(item.reductionPercent, Math.round((1 - output.length / before.length) * 10000) / 100);
  assert.equal(path.dirname(path.dirname(item.path)), path.join(root, ".runtime", "image-assets", "images"));
});

test("optional resizing honors JPEG orientation, removes metadata and never enlarges", async t => {
  const root = await fixture(t), source = path.join(root, "rotated.jpg");
  await solid().jpeg().withMetadata({ orientation: 6 }).toFile(source);
  const result = await prepareImages(root, { project: "images", paths: [source], maxDimension: 400 });
  const item = result.images[0];
  assert.equal(item.ok, true); assert.deepEqual([item.width, item.height], [200, 400]);
  const meta = await sharp(item.path).metadata();
  assert.equal(meta.orientation, undefined); assert.equal(meta.exif, undefined);
  assert.equal((await sharp(source).metadata()).orientation, 6);
  const small = path.join(root, "small.webp");
  await solid(40, 20).webp().toFile(small);
  const kept = await prepareImages(root, { project: "images", paths: [small], maxDimension: 1024 });
  assert.deepEqual([kept.images[0].width, kept.images[0].height], [40, 20]);
});

test("a mixed batch reports unavailable, corrupt, non-file, unsupported and oversized inputs individually", async t => {
  const root = await fixture(t), source = await png(root);
  const corrupt = path.join(root, "bad.png"), gif = path.join(root, "static.gif"), huge = path.join(root, "huge.png");
  await writeFile(corrupt, "not an image");
  await writeFile(gif, Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"));
  const handle = await open(huge, "wx");
  try { await handle.truncate(MAX_IMAGE_BYTES + 1); } finally { await handle.close(); }
  const result = await prepareImages(root, { project: "images",
    paths: [source, path.join(root, "missing.png"), corrupt, root, gif, huge] });
  assert.equal(result.images[0].ok, true);
  assert.deepEqual(result.images.slice(1).map(row => row.code), ["image_file_unavailable", "image_preparation_failed",
    "image_file_required", "image_format_unsupported", "image_too_large"]);
  for (const item of result.images.slice(1)) assert.equal(item.path, undefined);
  assert.equal((await sharp(result.images[0].path).metadata()).format, "webp");
});

test("invalid paths, project traversal and out-of-range options are rejected before writing", async t => {
  const root = await fixture(t);
  for (const input of [
    { project: "../outside", paths: [path.join(root, "a.png")] },
    { project: "images", paths: ["relative.png"] },
    { project: "images", paths: [path.join(root, "a.png")], quality: 101 },
    { project: "images", paths: [] },
  ]) await assert.rejects(prepareImages(root, input), { code: "invalid_image_preparation_request" });
  assert.deepEqual(await readdir(root), []);
});

test("concurrent preparation calls keep independent output files", async t => {
  const root = await fixture(t), source = await png(root);
  const results = await Promise.all([70, 90].map(quality => prepareImages(root, { project: "images", paths: [source], quality })));
  assert(results.every(result => result.images[0].ok));
  assert.notEqual(results[0].images[0].path, results[1].images[0].path);
  for (const result of results) assert.equal((await sharp(result.images[0].path).metadata()).format, "webp");
});

test("the real MCP tool returns text and paths without adding image or base64 content", { timeout: 20000 }, async t => {
  const root = await fixture(t), source = await png(root);
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], cwd: root,
    env: { ...process.env, KELIVO_BRIDGE_ROOT: root } });
  const client = new Client({ name: "image-path-test", version: "1.0.0" });
  try {
    await client.connect(transport);
    const definition = (await client.listTools()).tools.find(tool => tool.name === "cli_link_prepare_images");
    assert.equal(definition.annotations.openWorldHint, false);
    const result = await client.callTool({ name: "cli_link_prepare_images", arguments: { project: "images", paths: [source] } });
    assert.notEqual(result.isError, true);
    assert(result.content.every(item => item.type === "text"));
    assert.doesNotMatch(JSON.stringify(result), /data:image|base64,/);
    assert.equal(result.structuredContent.result.addedImageInputs, 0);
    const file = result.structuredContent.result.images[0].path;
    assert.equal((await sharp(file).metadata()).format, "webp");
  } finally { await client.close(); }
});
