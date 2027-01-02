import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

async function readArguments(file) {
  const bytes = await readFile(file);
  // Windows PowerShell redirection writes a UTF-16 BOM. PowerShell 7 uses UTF-8.
  let encoding = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = "utf-16be";
  try {
    return JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(bytes));
  } catch {
    throw new Error("native_tool_invalid_arguments_file: use UTF-8 JSON or BOM-marked UTF-16 JSON");
  }
}

// The native shell remains subject to its normal permission checks. Calls use
// the same run-bound MCP server and its task/revision checks, not storage edits.
export async function callNativeTool(tool, args, { env = process.env, schema = false, codexWindow } = {}) {
  const listing = tool === "--list";
  if ((!listing && !/^cli_link_[a-z_]+$/.test(tool ?? "")) || !object(args)) throw new Error("native_tool_invalid_input");
  let config;
  if (codexWindow) {
    const { codexShellMcpConfig } = await import("../src/terminals.mjs");
    config = await codexShellMcpConfig(codexWindow.root, codexWindow.project, codexWindow.terminalId, env);
  } else {
    if (!path.isAbsolute(env.CLI_LINK_NATIVE_MCP_CONFIG ?? "")) throw new Error("native_tool_invalid_input");
    config = JSON.parse(await readFile(env.CLI_LINK_NATIVE_MCP_CONFIG, "utf8")).mcpServers?.cli_link;
  }
  const binding = config?.env;
  if (!config?.command || !binding?.KELIVO_BRIDGE_TERMINAL_ID || !binding?.KELIVO_BRIDGE_RUN_ID
    || binding.KELIVO_BRIDGE_CHILD_ID !== env.KELIVO_BRIDGE_CHILD_ID
    || binding.KELIVO_BRIDGE_RUN_ID !== (codexWindow ? env.KELIVO_BRIDGE_RUN_ID : env.CLI_LINK_NATIVE_RUN_ID)) throw new Error("native_tool_stale_run");
  if (args.project !== undefined && args.project !== binding.KELIVO_BRIDGE_PROJECT) throw new Error("native_tool_wrong_project");
  const client = new Client({ name: "cli-link-native-tool", version: "1" });
  const transport = new StdioClientTransport({ ...config, stderr: "ignore", env: { ...env, ...binding } });
  try {
    await client.connect(transport);
    if (listing) return { isError: false, result: { tools: (await client.listTools()).tools.map(item => item.name) } };
    if (schema) {
      const found = (await client.listTools()).tools.find(item => item.name === tool);
      if (!found) throw new Error("native_tool_unavailable");
      return { isError: false, result: { name: found.name, description: found.description, inputSchema: found.inputSchema } };
    }
    const result = await client.callTool({ name: tool, arguments: { project: binding.KELIVO_BRIDGE_PROJECT, ...args } });
    return { isError: result.isError === true, result: result.structuredContent ?? result.content };
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const input = process.argv.slice(2);
    const useCodex = input[0] === "--codex";
    const codexWindow = useCodex ? { root: input[1], project: input[2], terminalId: input[3] } : undefined;
    const [tool, file] = input.slice(useCodex ? 4 : 0);
    if (!tool || !file && tool !== "--list") throw new Error("native_tool_invalid_input");
    const args = tool === "--list" || file === "--schema" ? {} : await readArguments(file);
    const result = await callNativeTool(tool, args, { schema: file === "--schema", codexWindow });
    const json = JSON.stringify(result);
    // Windows shells can decode piped stdout using the console code page.
    // Escape UTF-16 code units so JSON readers recover the original strings.
    const output = process.platform === "win32" && !process.stdout.isTTY
      ? json.replace(/[^\x00-\x7f]/g, unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      : json;
    console.log(output);
    if (result.isError) process.exitCode = 1;
  } catch (error) {
    console.error(/^native_tool_/.test(error.message ?? "") ? error.message : "native_tool_failed");
    process.exitCode = 1;
  }
}
