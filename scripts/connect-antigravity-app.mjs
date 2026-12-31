import path from "node:path";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { connectAntigravityApp, deliverAntigravityAppInbox, getAntigravityAppConnection } from "../src/antigravity-app.mjs";

const invalid = () => Object.assign(new Error("invalid_app_connection_arguments"), { code: "invalid_app_connection_arguments" });
export const appConnectionHelp = "From the intended App chat: node connect-antigravity-app.mjs connect --root PATH --project ID\nActions: connect, status, disconnect, deliver. Optional: --conversation ID --revision N.\nConnect --auto-receive on|off controls in-turn notices; --auto-wake on|off receives new work while idle; --recover on|off retries transient failures under saved recovery defaults; --auto-compact-tokens N|default|off sets idle auto-compaction threshold (100000-1000000). An absolute JSON request file is also accepted. Deliver requires the App command or Sidecar environment.";

export function parseAppConnectionArgs(args, env = process.env) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) return { help: true };
  if (args.length === 1 && path.isAbsolute(args[0])) return { requestFile: args[0] };
  if (!["connect", "status", "disconnect", "deliver"].includes(args[0])) throw invalid();
  const result = { action: args[0] }, seen = new Set();
  const keys = { "--root": "root", "--project": "project", "--conversation": "conversationId", "--revision": "expectedRevision", "--auto-receive": "autoReceive", "--auto-wake": "autoWake", "--recover": "recover", "--auto-compact-tokens": "autoCompactTokens" };
  for (let i = 1; i < args.length; i += 2) {
    const name = keys[args[i]], value = args[i + 1];
    if (!name || seen.has(name) || !value || value.startsWith("--")) throw invalid();
    seen.add(name);
    if (["autoReceive", "autoWake", "recover"].includes(name)) {
      if (result.action !== "connect" || !["on", "off"].includes(value)) throw invalid();
      result[name] = value === "on";
    } else if (name === "autoCompactTokens") {
      if (result.action !== "connect") throw invalid();
      if (value === "default" || value === "off") {
        result.autoCompactSource = value;
        result.autoCompactTokens = null;
      } else if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 100000 && Number(value) <= 1000000) {
        result.autoCompactSource = "custom";
        result.autoCompactTokens = Number(value);
      } else throw invalid();
    } else if (name === "expectedRevision") {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw invalid();
      result[name] = Number(value);
    } else result[name] = value;
  }
  result.root ??= env.KELIVO_BRIDGE_ROOT;
  result.conversationId ??= env.ANTIGRAVITY_CONVERSATION_ID;
  if (!path.isAbsolute(result.root ?? "") || !result.project || !result.conversationId) throw invalid();
  return result;
}

export async function runAppConnectionCommand(args, deps = {}) {
  const request = parseAppConnectionArgs(args, deps.env ?? process.env);
  if (request.help) return { help: appConnectionHelp };
  if (request.requestFile) return runAppConnection(JSON.parse((await readFile(request.requestFile, "utf8")).replace(/^\uFEFF/, "")), deps);
  if (request.action !== "status" && request.expectedRevision === undefined) {
    const current = await getAntigravityAppConnection(request.root, request);
    request.expectedRevision = current?.revision ?? 0;
    if (request.action === "disconnect" && !current) return null;
  }
  if (["connect", "disconnect"].includes(request.action)) {
    request.enabled = request.action === "connect";
    request.action = "connect";
  }
  return runAppConnection(request, deps);
}

export async function runAppConnection(request, deps = {}) {
  if (!request || !path.isAbsolute(request.root ?? "")) throw new Error("absolute_root_required");
  const input = { ...request, conversationId: request.conversationId ?? (deps.env ?? process.env).ANTIGRAVITY_CONVERSATION_ID };
  if (request.action === "status") return getAntigravityAppConnection(request.root, input);
  if (request.action === "connect") return connectAntigravityApp(request.root, input, deps);
  if (request.action === "deliver") return deliverAntigravityAppInbox(request.root, input, deps);
  throw new Error("invalid_app_connection_action");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await runAppConnectionCommand(process.argv.slice(2));
    console.log(result?.help ?? JSON.stringify(result));
  } catch (error) { console.error(JSON.stringify({ error: error.code ?? "antigravity_app_request_failed" })); process.exitCode = 1; }
}
