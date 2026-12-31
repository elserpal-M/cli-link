import "./support/test-temp.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { temporary, makePackage } from "../fixtures/portable-package.mjs";
import { startGeminiPractice } from "../src/gemini-practice.mjs";
import { main } from "../scripts/start-portable.mjs";

const origin = "chrome-extension://" + "a".repeat(32);
async function setup(t, options) {
  const baseDir = await temporary(t);
  const service = await startGeminiPractice({ baseDir, ...options });
  t.after(() => service.close());
  const request = (message, headers = {}, url = service.uri) => fetch(url, { method: "POST",
    headers: { origin, accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", ...message }) });
  async function call(name, args) {
    const response = await request({ method: "tools/call", params: { name, arguments: args } });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.ok(result);
    return result;
  }
  const write = (name, text = "蓝鲸 42") => call("write_file", { name, text });
  const read = name => call("read_file", { name });
  return { ...service, request, write, read, call, baseDir };
}

test("practice accepts only the temporary loopback endpoint and one extension, without granting tools on the web", async t => {
  const s = await setup(t);
  assert.equal(new URL(s.uri).hostname, "127.0.0.1");
  assert.equal(/^\/mcp\/[a-f0-9]{48}$/.test(new URL(s.uri).pathname), true);
  for (const value of ["", "null", "https://gemini.google.com", "chrome-extension://x"]) {
    const response = await s.request({}, { origin: value });
    assert.equal(response.status, 403);
    assert.equal(response.headers.has("access-control-allow-origin"), false);
  }
  assert.equal((await s.request({}, {}, s.uri + "/")).status, 403);
  assert.equal((await fetch(s.uri, { method: "OPTIONS", headers: { origin } })).status, 204);
  assert.equal((await fetch(s.uri, { headers: { origin } })).status, 405);
  assert.equal((await s.request({}, { "content-type": "text/plain" })).status, 415);
  assert.equal((await s.request({ params: { text: "x".repeat(32768) } })).status, 413);
  const discovery = await (await s.request()).json();
  assert.deepEqual(discovery.result.tools.map(tool => tool.name).sort(), ["read_file", "write_file"]);
  assert.equal(JSON.stringify(discovery).includes(new URL(s.uri).pathname), false);
  assert.equal((await s.request({}, { origin: "chrome-extension://" + "b".repeat(32) })).status, 403);
});

test("independent text files round trip on disk once, cannot be overwritten and survive shutdown", async t => {
  const s = await setup(t);
  assert.deepEqual(await readdir(s.directory), []);
  const name = "蓝鲸_42.txt";
  const attempts = await Promise.all([s.write(name), s.write(name)]);
  assert.equal(attempts.filter(r => !r.isError).length, 1);
  assert.equal((await s.read(name)).content[0].text, "蓝鲸 42");
  assert.equal((await s.write(name, "overwritten")).isError, true);
  await s.close();
  await s.close();
  assert.equal(s.server.listening, false);
  assert.equal(await readFile(path.join(s.directory, name), "utf8"), "蓝鲸 42");
  const next = await setup(t);
  assert.equal((await next.read(name)).isError, true);
});

test("only new single-level .txt files within count and UTF-8 size limits are accepted", async t => {
  const s = await setup(t);
  for (const name of ["..\\target.txt", "../target.txt", "C:\\target.txt", "a/b.txt", "aux.txt", "COM1.txt",
    "one.txt:two.txt", "one.cmd", ".txt", "foo.txt\n", "a".repeat(49) + ".txt"]) {
    assert.equal((await s.write(name)).isError, true, name);
  }
  assert.equal((await s.call("write_file", { name: "a.txt", text: "x", path: "other" })).isError, true);
  for (const text of ["", "\0", "\ud800", "中".repeat(1366)]) assert.equal((await s.write("a.txt", text)).isError, true);
  assert.deepEqual(await readdir(s.directory), []);
  const max = "中".repeat(1365) + "a";
  assert.equal((await s.write("a.txt", max)).isError, false);
  assert.equal((await s.read("a.txt")).content[0].text, max);
  assert.equal((await s.write("A.txt")).isError, true);
  for (let i = 0; i < 7; i++) assert.equal((await s.write(i + ".txt")).isError, false);
  assert.equal((await s.write("extra.txt")).isError, true);
  assert.equal((await readdir(s.directory)).length, 8);
});

test("never returns external data from existing, edited, linked or replaced files", async t => {
  const s = await setup(t);
  const file = name => path.join(s.directory, name);
  await writeFile(file("user.txt"), "private");
  assert.equal((await s.read("user.txt")).isError, true);
  assert.equal((await s.write("user.txt")).isError, true);
  assert.equal(await readFile(file("user.txt"), "utf8"), "private");
  await s.write("original.txt", "example");
  await writeFile(file("original.txt"), "private");
  await s.write("linked.txt");
  await link(file("linked.txt"), path.join(s.baseDir, "alias.txt"));
  await s.write("moved.txt");
  await rename(file("moved.txt"), file("elsewhere.txt"));
  await writeFile(file("moved.txt"), "private");
  for (const name of ["original.txt", "linked.txt", "moved.txt", "elsewhere.txt"]) {
    const result = await s.read(name);
    assert.equal(result.isError, true);
    assert.equal(JSON.stringify(result).includes("private"), false);
    assert.equal(JSON.stringify(result).includes("cli-link-practice-"), false);
  }
});

test("a replaced directory is left untouched and expiry stops the service", async t => {
  const s = await setup(t);
  await rename(s.directory, path.join(s.baseDir, "saved"));
  await mkdir(s.directory);
  assert.equal((await s.write("sample.txt")).isError, true);
  assert.deepEqual(await readdir(s.directory), []);
  const expiring = await setup(t, { durationMs: 40 });
  if (expiring.server.listening) await new Promise(resolve => expiring.server.once("close", resolve));
  assert.equal(expiring.server.listening, false);
});

test("the launcher requires explicit foreground mode, no overrides, and a verified active installation", async t => {
  const root = await temporary(t);
  const cmd = ["--install-root", root, "--gemini-practice"];
  for (const extra of [[], ["--foreground", "--stop"], ["--foreground", "--port", "4318"], ["--foreground", "--data-root", root]])
    await assert.rejects(main([...cmd, ...extra]), { code: "invalid_launch_options" });
  assert.deepEqual(await readdir(root), []);
  await makePackage(root);
  await assert.rejects(main([...cmd, "--foreground"]), { code: "invalid_active_release" });
  const active = JSON.parse(await readFile(path.join(root, "active.json")));
  await writeFile(path.join(root, "releases", active.releaseId, "app/package.json"), "x");
  await assert.rejects(main([...cmd, "--foreground"]), { code: "package_checksum_failed" });
  assert.equal((await readdir(root)).some(name => ["state", "data", "config.json"].includes(name)), false);
});
