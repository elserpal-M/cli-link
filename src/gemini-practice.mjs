import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const filename = z.string().regex(/^[a-zA-Z0-9\u4e00-\u9fff_-]{1,48}\.txt$/)
  .refine(name => !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])\.txt$/i.test(name));
const reply = (text, isError = false) => ({ content: [{ type: "text", text }], isError });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

// This is a short-lived, separate process. Keep the original handles to at most
// eight small files. Never open an existing path supplied by the caller for reading.
export async function startGeminiPractice({ baseDir = tmpdir(), durationMs = 30 * 60_000 } = {}) {
  const directory = mkdtempSync(path.join(baseDir, "cli-link-practice-"));
  const root = lstatSync(directory, { bigint: true });
  const files = new Map();
  // The bundled extension masks this local address and disables browser tools.
  const endpoint = "/mcp/" + randomBytes(24).toString("hex");
  const deadline = Date.now() + durationMs;
  let owner, closing;
  const active = () => !closing && Date.now() < deadline;
  function useFile(operation) {
    try {
      const current = lstatSync(directory, { bigint: true });
      if (active() && current.isDirectory() && sameFile(current, root)) return operation();
    } catch { /* Do not send system errors or local paths to a model. */ }
    return reply("Practice file unavailable. Check the practice window.", true);
  }
  function write({ name, text }) {
    return useFile(() => {
      if (files.size >= 8 || files.has(name.toLowerCase()) || !text.isWellFormed() || text.includes("\0") || Buffer.byteLength(text) > 4096)
        return reply("Use a new .txt name, at most 8 files and 4096 UTF-8 bytes per file.", true);
      const fd = openSync(path.join(directory, name), "wx+", 0o600);
      try {
        const bytes = Buffer.from(text);
        writeFileSync(fd, bytes);
        files.set(name.toLowerCase(), { fd, bytes, name });
        return reply("Created " + name);
      } catch (error) {
        closeSync(fd);
        throw error;
      }
    });
  }
  function read({ name }) {
    return useFile(() => {
      const file = files.get(name.toLowerCase());
      if (!file) return reply("Only files created in this practice session can be read.", true);
      const info = lstatSync(path.join(directory, file.name), { bigint: true });
      const data = Buffer.alloc(file.bytes.length);
      if (!info.isFile() || info.nlink !== 1n || !sameFile(info, fstatSync(file.fd, { bigint: true }))
        || info.size !== BigInt(data.length) || readSync(file.fd, data, 0, data.length, 0) !== data.length || !data.equals(file.bytes))
        return reply("The practice file changed.", true);
      return reply(data.toString("utf8"));
    });
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    const end = status => { res.writeHead(status); res.end(); };
    const origin = req.headers.origin ?? "";
    if (req.headers.host !== "127.0.0.1:" + server.address()?.port || req.url !== endpoint
      || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin) || (owner && origin !== owner)) return end(403);
    if (!active()) return end(410);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "accept, content-type, mcp-protocol-version");
      return end(204);
    }
    if (req.method !== "POST") { res.setHeader("Allow", "POST, OPTIONS"); return end(405); }
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") return end(415);
    const length = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length <= 0 || length > 32768) return end(413);
    owner ??= origin;
    const mcp = new McpServer({ name: "cli-link-practice", version: "1.0.0" });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    mcp.registerTool("write_file", { description: "Create a new practice .txt file, e.g. sample.txt. No paths or overwrite. Up to 4096 UTF-8 bytes.",
      inputSchema: z.strictObject({ name: filename, text: z.string().min(1).max(4096) }) }, write);
    mcp.registerTool("read_file", { description: "Read back an unchanged .txt file created in this practice session.",
      inputSchema: z.strictObject({ name: filename }) }, read);
    res.once("close", () => { void mcp.close().catch(() => {}); });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch {
      if (!res.headersSent) end(400);
      else res.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const timer = setTimeout(close, durationMs);
  function close() {
    if (closing) return closing;
    clearTimeout(timer);
    closing = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    for (const { fd } of files.values()) closeSync(fd);
    files.clear();
    return closing;
  }
  return { uri: "http://127.0.0.1:" + server.address().port + endpoint, directory, close, server };
}
