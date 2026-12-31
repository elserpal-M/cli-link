import { createInterface } from "node:readline";

// Only the synthetic Desktop side is tiny. The adapter still uses the SDK client,
// real pipes and a separate process, without loading a second SDK on every spawn.
export function serveDesktopTools(listTools, callTool) {
  let catalog;
  // A deliberately hung read must not serialize other requests on the same pipe.
  createInterface({ input: process.stdin }).on("line", async line => {
    const request = JSON.parse(line);
    const { id, method, params } = request;
    if (id == null) return; // Notifications have no response.
    let result;
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: "synthetic-desktop", version: "1" } };
    } else if (method === "tools/list") {
      result = await listTools();
      catalog = result.tools;
    } else if (method === "tools/call" && catalog?.some(tool => tool.name === params.name)) {
      result = await callTool(request);
    } else throw new Error("Unexpected Desktop fixture request: " + method);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  });
}
