import { createServer } from "node:http";
import { readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const previewCss = `.preview-indicator{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px 0;color:var(--muted);font:12px var(--font)}.preview-indicator button{border:0;background:transparent;color:inherit;cursor:pointer;font-size:17px}.preview-toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:100;padding:11px 17px;background:var(--raised);color:var(--text);border:1px solid var(--line);border-radius:8px;box-shadow:var(--shadow-pop);font:14px var(--font)}.preview-comparison{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);z-index:90;display:flex;gap:4px;padding:5px;border:1px solid var(--line-strong);border-radius:999px;background:var(--floating-bg);backdrop-filter:blur(16px);box-shadow:var(--shadow-pop);font:16px var(--font)}.preview-comparison a{padding:10px 18px;border-radius:999px;text-decoration:none;color:var(--muted)}.preview-comparison a[aria-current]{background:var(--tab-bg);color:var(--ink)}@media(max-width:759px){.preview-indicator{display:none}}`;

// The same loopback Host/method/CSP boundary as serve-ui-candidate. This mode
// deliberately imports no dashboard/backend service and has no control token.
export function createDemoPreview({ iconsPath = path.join(workspace, "node_modules/lucide/dist/umd/lucide.js"), comparison = null } = {}) {
  const server = createServer(async (request, response) => {
    const send = (status, value, type = "text/plain; charset=utf-8") => {
      response.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
      response.end(request.method === "HEAD" ? undefined : value);
    };
    if (request.headers.host !== `127.0.0.1:${server.address().port}` || !["GET", "HEAD"].includes(request.method)) return send(403, "Local preview is read only.");
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname); } catch { return send(400, "Invalid preview path."); }
    if (pathname.startsWith("/api/")) return send(403, "No service APIs are connected to this preview.");
    try {
      if (pathname === "/__preview/preview.css") return send(200, previewCss, "text/css; charset=utf-8");
      const extras = { "/__preview/boot.js": "scripts/ui-preview-browser.js", "/__preview/data.mjs": "fixtures/ui-preview-data.mjs",
        "/codex-relay-rules.js": "src/codex-relay-rules.mjs", "/recovery-errors.mjs": "src/recovery-errors.mjs" };
      let file;
      const before = comparison && new URL(request.url, "http://127.0.0.1").searchParams.get("version") === "before";
      if (before && pathname === "/app.js") file = comparison.app;
      else if (before && pathname === "/lunar.css") file = comparison.css;
      else if (before && pathname === "/window-detail.js" && comparison.detail) file = comparison.detail;
      else if (before && pathname === "/" && comparison.html) file = comparison.html;
      else if (pathname === "/icons.js") file = path.resolve(iconsPath);
      else if (extras[pathname]) file = path.join(workspace, extras[pathname]);
      else if (pathname === "/") file = path.join(workspace, "web/index.html");
      else {
        // Only flat, public frontend assets. No worktree or arbitrary-file route.
        if (!/^\/[a-z0-9-]+\.(?:js|css|svg|png|ico|woff2)$/.test(pathname)) return send(404, "Preview asset unavailable.");
        file = path.join(workspace, "web", pathname.slice(1));
      }
      let content = await readFile(file);
      const extension = path.extname(file);
      // Preserve one module graph for the baseline as well: nested client
      // imports must share the same old sidebar/pin module as app.js.
      if (before && extension === ".js" && comparison.detail)
        content = content.toString().replace(/from "(\/[a-z0-9-]+\.js)"/g, 'from "$1?version=before"');
      if (extension === ".html") {
        content = content.toString().replace('<script src="/appearance.js">', '<link rel="stylesheet" href="/__preview/preview.css" /><script src="/__preview/boot.js" type="module"></script><script src="/appearance.js">');
        if (comparison) {
          content = content.replace('<head>', `<head><meta name="preview-comparison" content="${comparison.name ?? "work-records-638"}" />`);
          if (before)
            content = content.replace('src="/app.js"', 'src="/app.js?version=before"').replace('href="/lunar.css"', 'href="/lunar.css?version=before"');
        }
      }
      const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2" };
      send(200, content, `${types[extension] || "application/octet-stream"}${[".js", ".mjs", ".html", ".css"].includes(extension) ? "; charset=utf-8" : ""}`);
    } catch { send(404, "Preview asset unavailable."); }
  });
  return server;
}

export async function startDemoPreview(receipt, iconsPath) {
  if (!receipt || !path.isAbsolute(receipt)) throw new Error("Usage: node scripts/serve-ui-candidate.mjs --demo <absolute receipt path> [absolute lucide UMD path]");
  const vendor = iconsPath || path.join(workspace, "node_modules/lucide/dist/umd/lucide.js");
  await stat(vendor);
  const server = createDemoPreview({ iconsPath: vendor });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const state = { url: `http://127.0.0.1:${server.address().port}`, pid: process.pid, readOnly: true, mode: "local-demo", entry: "web/index.html", workspace, startedAt: new Date().toISOString() };
  await writeFile(receipt, JSON.stringify(state, null, 2));
  console.log(JSON.stringify(state));
  return server;
}
