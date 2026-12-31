import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const directEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const demoMode = directEntry && process.argv[2] === "--demo";
// Demo mode must not initialize or import the real service graph.
const { createDashboard } = demoMode ? {} : await import("../src/dashboard.mjs");

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const names = ["index.html", "design.css", "read-view.css", "read-app.js", "read-api.js"];
const helpers = ["client.js", "terminal-status.js", "panel-order.js", "panel-state.js"];
const assets = new Map(names.map(name => [`/ui-candidate/${name}`, path.join(workspace, "ui-candidate", name)]));
assets.set("/", assets.get("/ui-candidate/index.html"));
for (const name of helpers) assets.set(`/web/${name}`, path.join(workspace, "web", name));

export function createReadPreview(options) {
  const server = createDashboard({ ...options, readOnly: true });
  const fallback = server.listeners("request")[0];
  server.removeListener("request", fallback);
  server.on("request", async (request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    const asset = assets.get(pathname);
    if (!asset) return fallback(request, response);
    const host = `127.0.0.1:${server.address().port}`;
    if (request.headers.host !== host || !["GET", "HEAD"].includes(request.method)) {
      response.writeHead(403); response.end(); return;
    }
    try {
      const content = await readFile(asset);
      const type = asset.endsWith(".html") ? "text/html" : asset.endsWith(".css") ? "text/css" : "text/javascript";
      response.writeHead(200, { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch { response.writeHead(404); response.end("Candidate asset unavailable."); }
  });
  return server;
}

if (directEntry) {
  if (demoMode) {
    const { startDemoPreview } = await import("./ui-preview-server.mjs");
    await startDemoPreview(process.argv[3], process.argv[4]);
  } else {
    const [root, project, receipt] = process.argv.slice(2);
    if (!root || !path.isAbsolute(root) || !project || !receipt || !path.isAbsolute(receipt)) {
      throw new Error("Usage: node scripts/serve-ui-candidate.mjs <absolute data root> <project> <absolute receipt path>");
    }
    const server = createReadPreview({ root, project });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const state = { url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, readOnly: true, startedAt: new Date().toISOString(), workspace };
    await writeFile(receipt, JSON.stringify(state, null, 2));
    console.log(JSON.stringify(state));
  }
}
