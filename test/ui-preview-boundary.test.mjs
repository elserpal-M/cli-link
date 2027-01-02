import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createDemoPreview } from "../scripts/ui-preview-server.mjs";
import { createPreviewState, previewRequest } from "../fixtures/ui-preview-data.mjs";

test("preview serves the actual frontend and rejects all service traffic and writes", async t => {
  const server = createDemoPreview();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const index = await fetch(base);
  assert.equal(index.status, 200);
  const markup = await index.text();
  assert.match(markup, /__preview\/boot.js/);
  assert.match(markup, /src="\/app.js"/);
  const css = await fetch(`${base}/dashboard.css`);
  assert.equal(await css.text(), await readFile(new URL("../web/dashboard.css", import.meta.url), "utf8"));
  const font = await fetch(`${base}/lunar-ui.woff2`);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.deepEqual(Buffer.from(await font.arrayBuffer()), await readFile(new URL("../web/lunar-ui.woff2", import.meta.url)));
  assert.match(index.headers.get("content-security-policy"), /connect-src 'self'/);
  for (const [route, name] of [["/codex-relay-rules.js", "codex-relay-rules.mjs"], ["/recovery-errors.mjs", "recovery-errors.mjs"]]) {
    const module = await fetch(base + route);
    assert.match(module.headers.get("content-type"), /javascript/);
    assert.equal(await module.text(), await readFile(new URL("../src/" + name, import.meta.url), "utf8"));
  }
  assert.equal((await fetch(base + "/src/recovery-errors.mjs")).status, 404);
  assert.equal((await fetch(base + "/codex-handoff-pipeline.mjs")).status, 404);
  for (const route of ["/api/snapshot", "/api/session", "/api/terminals", "/api/panel-state", "/api/cli-channels"]) {
    assert.equal((await fetch(base + route)).status, 403, `GET ${route}`);
    assert.equal((await fetch(base + route, { method: "POST", body: "{}" })).status, 403, `POST ${route}`);
  }
  assert.equal((await fetch(base, { method: "POST" })).status, 403);
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
  assert.equal((await fetch(`${base}/%2e%2e%5cpackage.json`)).status, 404);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = httpRequest(base, { headers: { Host: "untrusted.invalid" } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end();
  });
  assert.equal(wrongHost, 403);
});

test("preview scopes mixed clients and keeps edits inside one disposable state", () => {
  const one = createPreviewState(), two = createPreviewState();
  const get = url => previewRequest(one, url).body;
  const post = (url, body) => previewRequest(one, url, { method: "POST", body: JSON.stringify(body) });
  assert.ok(get("/api/terminals?client=claude").terminals.every(row => row.agentType === "claude"));
  assert.ok(get("/api/conversations?client=codex").sessions.every(row => row.agentType === "codex"));
  assert.ok(get("/api/conversations?client=claude&query=Claude").sessions.length > 0);
  const row = one.terminals[0], original = row.selectedChannelId;
  assert.equal(post(`/api/terminals/${row.id}/configure`, { expectedRevision: row.revision, channelId: "demo-claude-main" }).status, 400);
  assert.equal(row.selectedChannelId, original);
  assert.equal(post(`/api/terminals/${row.id}/configure`, { expectedRevision: 999, channelId: "demo-codex-backup" }).status, 409);
  assert.equal(post(`/api/terminals/${row.id}/configure`, { expectedRevision: row.revision, channelId: "demo-codex-backup" }).status, 200);
  assert.equal(two.terminals[0].selectedChannelId, original);
  const switched = row.selectedChannelId;
  assert.equal(post(`/api/terminals/${row.id}/configure`, { expectedRevision: row.revision, applyToRunning: true, autoCompactTokens: 300000 }).body.action, "compaction_change_requested");
  assert.equal(row.autoCompactTokens, 300000);
  assert.equal(row.compactionChange.state, "queued", "demo settings do not pretend to be native confirmation");
  assert.equal(row.selectedChannelId, switched, "compaction keeps the selected channel");
  const stopped = one.terminals.find(row => row.observation.state === "exited");
  assert.equal(post(`/api/terminals/${stopped.id}/session`, { action: "archive", expectedRevision: stopped.revision }).body.action, "session_archived");
  assert.equal(stopped.session.state, "archived");
  assert.equal(post(`/api/terminals/${stopped.id}/session`, { action: "restore", expectedRevision: stopped.revision }).body.action, "session_restored");
  assert.equal(post("/api/updates/install", {}).status, 400);
});

test("comparison serves only explicitly bound public assets and keeps relative imports rooted", async t => {
  const server = createDemoPreview({ comparison: {
    app: fileURLToPath(new URL("../web/appearance.js", import.meta.url)), css: fileURLToPath(new URL("../web/style.css", import.meta.url)),
  } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await (await fetch(base + "/?version=before")).text();
  assert.match(page, /name="preview-comparison"/);
  assert.match(page, /src="\/app.js\?version=before"/);
  assert.match(page, /href="\/lunar.css\?version=before"/);
  assert.equal(await (await fetch(base + "/app.js?version=before")).text(), await readFile(new URL("../web/appearance.js", import.meta.url), "utf8"));
  assert.equal(await (await fetch(base + "/app.js?version=after")).text(), await readFile(new URL("../web/app.js", import.meta.url), "utf8"));
  assert.equal((await fetch(base + "/api/snapshot?version=before")).status, 403);
  assert.equal((await fetch(base + "/package.json?version=before")).status, 404);
});

test("before detail comparison keeps nested client imports in the same baseline module graph", async t => {
  const server = createDemoPreview({ comparison: {
    app: fileURLToPath(new URL("../web/app.js", import.meta.url)), css: fileURLToPath(new URL("../web/lunar.css", import.meta.url)),
    html: fileURLToPath(new URL("../web/index.html", import.meta.url)), detail: fileURLToPath(new URL("../web/window-detail.js", import.meta.url)),
  } });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const app = await (await fetch(base + "/app.js?version=before")).text();
  const cli = await (await fetch(base + "/cli-controls.js?version=before")).text();
  for (const source of [app, cli]) assert.match(source, /from "\/window-detail\.js\?version=before"/);
  assert.match(app, /from "\/cli-controls\.js\?version=before"/);
  assert.equal((await fetch(base + "/api/snapshot?version=before")).status, 403);
});
