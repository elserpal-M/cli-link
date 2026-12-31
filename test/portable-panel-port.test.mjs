import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { temporary } from "../fixtures/portable-package.mjs";
import { listenPanel } from "../src/portable-state.mjs";

async function fixture(t) {
  const fallbackFile = path.join(await temporary(t), "state", "alternate-port.json");
  const servers = new Set();
  async function open(port, strictPort = false) {
    const server = createServer();
    servers.add(server);
    await listenPanel(server, { port, strictPort, fallbackFile });
    assert.equal(server.address().address, "127.0.0.1");
    return server;
  }
  const close = server => new Promise(resolve => server.close(resolve));
  t.after(async () => {
    for (const server of servers) if (server.listening) await close(server);
  });
  return { fallbackFile, open, close };
}

test("occupied primary keeps an alternate across restarts and returns to the configured port when free", async t => {
  const { open, close, fallbackFile } = await fixture(t);
  const neighbor = await open(0), preferred = neighbor.address().port;
  await assert.rejects(readFile(fallbackFile), { code: "ENOENT" });
  const first = await open(preferred), alternate = first.address().port;
  assert.notEqual(preferred, alternate);
  assert.equal(await readFile(fallbackFile, "utf8"), String(alternate) + "\n");
  await close(first);
  await assert.rejects(open(preferred, true), { code: "EADDRINUSE" });
  const second = await open(preferred);
  assert.equal(second.address().port, alternate);
  const next = await open(preferred);
  assert.ok(![preferred, alternate].includes(next.address().port));
  assert.equal(JSON.parse(await readFile(fallbackFile)), next.address().port);
  await close(neighbor);
  assert.equal((await open(preferred)).address().port, preferred);
  assert.equal(JSON.parse(await readFile(fallbackFile)), next.address().port);
});

test("preview reuses a local port without a configured primary and explicit zero never updates it", async t => {
  const { open, close, fallbackFile } = await fixture(t);
  const prior = await open(), port = prior.address().port;
  const explicit = await open(0);
  assert.notEqual(explicit.address().port, port);
  await close(prior);
  assert.equal((await open()).address().port, port);
  assert.equal(JSON.parse(await readFile(fallbackFile)), port);
});

test("missing, corrupt, invalid or unwritable port hints do not prevent a fresh local bind", async t => {
  const { open, close, fallbackFile } = await fixture(t);
  await mkdir(path.dirname(fallbackFile));
  for (const text of ["{}", "0", "-1", "not-json", "99999", "1.5", '"4318"', "1".repeat(33)]) {
    await writeFile(fallbackFile, text);
    const server = await open();
    assert.ok(server.address().port >= 1024);
    assert.equal(JSON.parse(await readFile(fallbackFile)), server.address().port);
    await close(server);
  }
  const server = createServer();
  try {
    await listenPanel(server, { fallbackFile: path.join(fallbackFile, "not-a-directory") });
    assert.equal(server.address().address, "127.0.0.1");
  } finally { await close(server); }
});
