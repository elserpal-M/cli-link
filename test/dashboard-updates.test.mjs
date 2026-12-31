import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDashboard } from "../src/dashboard.mjs";

async function fixture(t, { readOnly = false, configured = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-update-panel-"));
  let checks = 0, closes = 0;
  const getStatus = () => ({ currentVersion: "0.1.0", configured, status: configured ? "up_to_date" : "not_configured", checkedAt: null, release: null });
  const updateService = { getStatus, check: async () => { checks++; return getStatus(); }, close: () => { closes++; } };
  const server = createDashboard({ root, project: "updates", readOnly, updateService });
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true }); assert.equal(closes, 1); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const session = await (await fetch(url + "/api/session")).json();
  const headers = { Origin: url, "Content-Type": "application/json", "X-Bridge-Token": session.controlToken };
  const post = (body = {}, override = {}) => fetch(url + "/api/updates/check", { method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(body) });
  return { url, checks: () => checks, post };
}

test("version reads and assets are local; manual checks require the existing control boundary", async (t) => {
  const panel = await fixture(t);
  assert.equal(panel.checks(), 1, "one automatic startup check");
  const state = await (await fetch(panel.url + "/api/updates")).json();
  assert.equal(state.currentVersion, "0.1.0");
  assert.equal(state.readOnly, false);
  assert.equal((await fetch(panel.url + "/api/updates", { method: "HEAD" })).status, 200);
  assert.equal(panel.checks(), 1, "GET and HEAD never contact GitHub");
  assert.equal((await panel.post({}, { "X-Bridge-Token": "invalid" })).status, 403);
  assert.equal((await panel.post({}, { Origin: "https://outside.invalid" })).status, 403);
  assert.equal((await panel.post({}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await panel.post({ repository: "untrusted/other" })).status, 400);
  assert.equal(panel.checks(), 1);
  assert.equal((await panel.post()).status, 200);
  assert.equal(panel.checks(), 2);
  const module = await fetch(panel.url + "/updates.js");
  assert.equal(module.status, 200);
  assert.match(await module.text(), /updates-notes.*textContent/);
  const html = await (await fetch(panel.url)).text();
  assert.match(html, /id="updates-dialog"/);
  // An installed dashboard must serve every stylesheet its entry point uses.
  for (const [, route] of html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)) {
    const response = await fetch(panel.url + route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get("content-type"), /text\/css/);
    assert.equal(await response.text(), await readFile(new URL("../web" + route, import.meta.url), "utf8"));
  }
});

test("read-only and unconfigured panels never start automatic update checks", async (t) => {
  const readOnly = await fixture(t, { readOnly: true });
  assert.equal(readOnly.checks(), 0);
  assert.equal((await readOnly.post()).status, 403);
  assert.equal(readOnly.checks(), 0);
  const unconfigured = await fixture(t, { configured: false });
  assert.equal(unconfigured.checks(), 0);
  const state = await (await fetch(unconfigured.url + "/api/updates")).json();
  assert.equal(state.status, "not_configured");
});
