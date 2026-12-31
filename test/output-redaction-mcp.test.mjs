import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

async function serverClient(redact) {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-output-redaction-"));
  const env = { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: "", KELIVO_BRIDGE_AGENT_ID: "", CLI_LINK_CLIENT: "" };
  delete env.CLI_LINK_OUTPUT_REDACTION;
  if (redact) env.CLI_LINK_OUTPUT_REDACTION = "true";
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve("src/server.mjs")], cwd: root, env });
  const client = new Client({ name: "output-redaction", version: "0.1.0" });
  await client.connect(transport);
  return { root, client };
}

test("MCP output redaction is opt-in and covers structured tool results", async () => {
  const token = ["sk", "proj", "B".repeat(32)].join("-");
  for (const enabled of [false, true]) {
    const { root, client } = await serverClient(enabled);
    try {
      const created = await client.callTool({ name: "cli_link_publish_packet", arguments: {
        project: "redaction", kind: "note", title: "Fixture " + token, body: "fixture", sender: "codex",
      } });
      assert.equal(created.isError, undefined);
      const output = JSON.stringify(created);
      assert.equal(output.includes(token), !enabled);
      if (enabled) assert.match(output, /\[REDACTED\]/);
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});
