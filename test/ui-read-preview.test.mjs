import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { get } from "node:http";
import { createReadPreview } from "../scripts/serve-ui-candidate.mjs";

test("candidate serves isolated assets with CSP and exposes no write token", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-read-preview-"));
  const server = createReadPreview({ root, project: "preview-test" });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const route of ["/", "/ui-candidate/read-api.js", "/ui-candidate/read-app.js", "/web/client.js", "/web/panel-order.js", "/web/terminal-status.js"]) {
    const response = await fetch(base + route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
  }
  const session = await (await fetch(base + "/api/session")).json();
  assert.equal(session.readOnly, true);
  assert.equal(session.controlToken, null);
  const write = await fetch(base + "/api/tasks", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(write.status, 403);
  assert.equal((await fetch(base + "/ui-candidate/read-app.js", { method: "POST" })).status, 403);
  const wrongHostStatus = await new Promise((resolve, reject) => {
    get(base + "/", { headers: { host: "example.invalid" } }, response => {
      response.resume(); resolve(response.statusCode);
    }).on("error", reject);
  });
  assert.equal(wrongHostStatus, 403);
});
