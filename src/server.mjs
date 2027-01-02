import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CompatibleStdioTransport } from "./mcp-tool-aliases.mjs";
import { z } from "zod";
import { redactMcpResponse } from "./output-redaction.mjs";

import {
  acceptStateUpdate,
  getPacket,
  getProjectState,
  listPackets,
  proposeStateUpdate,
  publishPacket,
} from "./store.mjs";
import {
  addTaskInstruction,
  createTask,
  createWorkflow,
  getNextWork,
  getTask,
  getTaskHandoff,
  listAgentPage,
  listTaskPage,
  receiveExternalTaskResult,
  prepareTaskWorkspace,
  queueTaskContinuation,
  heartbeatAgent,
  recordAgentFailure,
  recoverInterruptedTasks,
  readInbox,
  recommendAgent,
  registerAgent,
  setAgentStatus,
  waitForMessage,
} from "./workflow.mjs";
import { scheduleSend, listScheduledSends, getScheduledSend, cancelScheduledSend } from "./scheduled-sends.mjs";
import { scheduleSendSchema } from "./scheduled-send-schema.mjs";
import { imagePreparationSchema, prepareImages } from "./image-assets.mjs";
import { checkpointMutationSummary, updateMutationSummary } from "./mcp-mutation-receipts.mjs";
import {
  CHANNEL_CAPABILITY,
  CHANNEL_NOTIFICATION,
  createChannelInbox,
  readChannelIdentity,
  readNativeIdentity,
  verifyNativeRun,
  verifyOwnedRun,
} from "./channel-inbox.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const root = process.env.KELIVO_BRIDGE_ROOT || path.resolve(directory, "..", "..", "shared");
const packetKinds = [
  "review_request",
  "review_result",
  "implementation_result",
  "decision",
  "note",
];
const senders = ["codex", "claude", "antigravity", "kelivo", "user", "system"];
const agentTypes = ["codex", "claude", "antigravity", "kelivo", "system"];
const agentStatuses = ["available", "degraded", "unavailable"];
const agentQualities = ["normal", "degraded", "unknown"];
const taskKinds = ["implementation", "review", "research", "coordination"];
const taskStatuses = [
  "pending",
  "waiting_on_implementation",
  "in_progress",
  "awaiting_review",
  "completed",
  "blocked",
  "cancelled",
];
const messageKinds = ["handoff", "question", "review", "status", "system"];
const sessionProject = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(process.env.KELIVO_BRIDGE_PROJECT ?? "") ? process.env.KELIVO_BRIDGE_PROJECT : null;
const sessionAgentId = /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(process.env.KELIVO_BRIDGE_AGENT_ID ?? "") ? process.env.KELIVO_BRIDGE_AGENT_ID : null;
const sessionContext = sessionProject && sessionAgentId
  ? ` Current window: project=${sessionProject}, agentId=${sessionAgentId}, runtime=external. Retain this identity.`
  : `${sessionProject ? ` project=${sessionProject}.` : ""} Register a unique agentId per conversation: runtime=desktop for Desktop, external for interactive clients; cli is coordinator-only.`;
const clientContext = process.env.CLI_LINK_CLIENT === "antigravity"
  ? " Antigravity uses agentType=antigravity and runtime=external; sender=antigravity. App and CLI conversations have separate identities. Call cli_link_get_connection(agentType=antigravity) for App auto-wake/open-task scripts."
  : "";
const redactOutput = process.env.CLI_LINK_OUTPUT_REDACTION === "true";

// A channel is advertised only for a window that opted in and still owns this exact run.
// Desktop conversations and unrelated MCP clients resolve no identity and stay manual.
const channelIdentity = readChannelIdentity(process.env, root);
const nativeIdentity = readNativeIdentity(process.env, root);
const channelOwned = channelIdentity ? Boolean(await verifyOwnedRun(root, channelIdentity)) : false;
async function nativeMessageScope(input, recipientField) {
  if (!nativeIdentity || input.project !== nativeIdentity.project
    || input[recipientField] && input[recipientField] !== nativeIdentity.agentId) return input;
  const record = await verifyNativeRun(root, nativeIdentity);
  if (!record) throw new Error("This native CLI run is no longer current.");
  return { ...input, [recipientField]: nativeIdentity.agentId,
    targetSessionId: record.nativeSessionId ?? record.candidateSessionId ?? null };
}

const server = new McpServer(
  { name: "cli-link", version: metadata.version },
  {
    ...(channelOwned ? { capabilities: { experimental: { [CHANNEL_CAPABILITY]: {} } } } : {}),
    instructions:
      "Work only on assigned tasks in their saved workspace. Read the task and receive queued instructions before acting. Keep the claim and attempt on resume. Share no secrets or private transcripts." + sessionContext + clientContext + (channelOwned
        ? " Inbox notices require explicit claim or instruction/message receipt."
        : ""),
  },
);

function response(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: { result: value },
  };
}

function failure(error) {
  return {
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    isError: true,
  };
}

const legacyToolNames = new Map();
function register(name, definition, handler, format = response) {
  legacyToolNames.set(name.replace(/^cli_link_/, "bridge_"), name);
  server.registerTool(name, definition, async (input, extra) => {
    let result;
    try {
      result = format(await handler(input, extra));
    } catch (error) {
      result = failure(error);
    }
    if (!redactOutput) return result;
    try { return redactMcpResponse(result); }
    catch { return failure(new Error("credential_redaction_failed")); }
  });
}

const scheduleCall = handler => async input => {
  try { return await handler(input); }
  catch (error) { throw new Error(/^(?:invalid_schedule_request|schedule_[a-z_]+)$/.test(error.code ?? "") ? error.code : "scheduled_send_unavailable"); }
};
register("cli_link_prepare_images", {
  description: "Convert selected PNG/JPEG/WebP to WebP locally, keeping originals. Returns paths, sizes and dimensions only. Quality 90 by default, maxDimension never upscales. Read only needed images. Count, attachments and history unchanged.",
  inputSchema: imagePreparationSchema.shape,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, input => prepareImages(root, input));
register("cli_link_schedule_send", {
  description: "Explicit user authorization required. Schedule one CLI task or exact-chat message at ISO time with UTC offset. Keep host and scheduler running. No early model start. Expires 24h after due time. Tasks pin channel/model, commit, guard and one attempt. Queueing does not confirm execution. Never retry uncertain delivery.",
  inputSchema: scheduleSendSchema.shape,
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, scheduleCall(input => scheduleSend(root, input)));
register("cli_link_list_scheduled_sends", {
  description: "List due times, targets, status and receipts without message bodies.",
  inputSchema: { project: z.string().min(1).max(64) },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, scheduleCall(input => listScheduledSends(root, input.project)));
register("cli_link_get_scheduled_send", {
  description: "Read a timed send and its instructions before cancellation.",
  inputSchema: { project: z.string().min(1).max(64), scheduleId: z.string().min(1).max(96) },
  annotations: { readOnlyHint: true, openWorldHint: false },
}, scheduleCall(input => getScheduledSend(root, input)));
register("cli_link_cancel_scheduled_send", {
  description: "Cancel by revision before dispatch only. Never requeue uncertain sends.",
  inputSchema: { project: z.string().min(1).max(64), scheduleId: z.string().min(1).max(96), expectedRevision: z.number().int().min(1) },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, scheduleCall(input => cancelScheduledSend(root, input)));

register(
  "cli_link_read_desktop_context",
  {
    description: "Read Desktop history explicitly linked to this CLI run as context only. Use default or linked threadId and its own nextCursor. No storage or resume. For stale MCP use the panel's read command.",
    inputSchema: { threadId: z.string().uuid().optional(), cursor: z.string().max(1024).optional(), limit: z.number().int().min(1).max(50).optional(), maxChars: z.number().int().min(1000).max(64000).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).readTerminalDesktopContext(root,
    { ...input, project: sessionProject, terminalId: process.env.KELIVO_BRIDGE_TERMINAL_ID }, { requireIdentity: true }),
);

register(
  "cli_link_list_sessions",
  {
    description: "Prefer native same-app lookup. Shared chats; full UUID exact. includeArchived: Codex only. Claude/App: exactLookupStatus. App receipts: optional messageId.",
    inputSchema: z.strictObject({
      query: z.string().max(200).optional(),
      client: z.enum(["all", "codex-desktop", "codex-cli", "claude", "antigravity-app", "antigravity-cli"]).optional(),
      messageId: z.string().min(1).max(96).optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./session-reader.mjs")).listReadableSessions(root, input),
);

register(
  "cli_link_read_session",
  {
    description: "Prefer native same-app reads. Read shared chats before computer use. agentId: agy-app-, agy-cli-, codex-desktop- + UUID. No model turn. Follow continueAt for long messages. sourceTruncated means incomplete recording. Check native history for gaps.",
    inputSchema: {
      sessionId: z.string().min(1).max(128),
      client: z.enum(["all", "codex-desktop", "codex-cli", "claude", "antigravity-app", "antigravity-cli"]).optional(),
      mode: z.enum(["messages", "outline", "search"]).optional(),
      query: z.string().min(1).max(200).optional(),
      role: z.enum(["all", "user", "assistant"]).optional(),
      fromIndex: z.number().int().min(0).optional(),
      charOffset: z.number().int().min(0).optional(),
      expectedRecording: z.enum(["transcript.jsonl", "transcript_full.jsonl"]).optional(),
      beforeIndex: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200).optional().describe("Max 50 for messages/search, max 200 for outline."),
      maxChars: z.number().int().min(1000).max(64000).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./session-reader.mjs")).readReadableSession(root, input),
);

register(
  "cli_link_get_desktop_wake",
  {
    description: "List wake bindings. With agentId and threadId read receiptId or source=direct (optional turnId/itemId).",
    inputSchema: { project: z.string().min(1).max(64), agentId: z.string().min(1).max(96).optional(), threadId: z.string().uuid().optional(),
      receiptId: z.string().uuid().optional(), source: z.literal("direct").optional(), turnId: z.string().uuid().optional(), itemId: z.string().min(1).max(256).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => {
    const { listDesktopWake, readDesktopDelivery } = await import("./desktop-wake.mjs");
    return [input.agentId, input.threadId, input.receiptId, input.source, input.turnId, input.itemId].every(value => value === undefined)
      ? listDesktopWake(root, input.project) : readDesktopDelivery(root, input);
  },
);

register(
  "cli_link_configure_desktop_wake",
  {
    description: "Toggle/bind Desktop wake (bound chat or threadId) with user auth. Read revision (0=new).",
    inputSchema: { project: z.string().min(1).max(64), agentId: z.string().min(1).max(96),
      enabled: z.boolean(), expectedRevision: z.number().int().min(0),
      threadId: z.string().uuid().optional(), skipUnread: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async (input, extra) => (await import("./desktop-wake.mjs")).configureDesktopWakeFromMcp(root, input, { metadata: extra?._meta ?? {} }),
);

register(
  "cli_link_configure_antigravity_app",
  {
    description: "Toggle connected Antigravity App autoReceive/autoWake/recover with user auth. Read revision first.",
    inputSchema: { project: z.string().min(1).max(64), conversationId: z.string().uuid(),
      expectedRevision: z.number().int().min(1), autoReceive: z.boolean().optional(),
      autoWake: z.boolean().optional(), recover: z.boolean().optional(), skipUnread: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async input => {
    if (process.env.KELIVO_BRIDGE_AGENT_ID) throw new Error("antigravity_control_denied");
    return (await import("./antigravity-app.mjs")).configureAntigravityApp(root, input);
  },
);

register(
  "cli_link_list_recovery_sessions",
  {
    description: "Read Desktop/owned CLI guard settings, status, IDs and revisions without a model turn.",
    inputSchema: { project: z.string().min(1).max(64), query: z.string().max(200).optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./recovery-guard.mjs")).listRecoverySessions(root, input),
);

register(
  "cli_link_configure_recovery_sessions",
  {
    description: "User authorization required. Read exact session revisions (null only for unbound Desktop). Omitted settings persist. Case-insensitive literal rules cannot override auth, payment, permission, policy or non-retryable HTTP. Owned Codex can start a bounded fresh chat for resource/encryption errors unless restartOnResourceMismatch=false. Never retry unknown delivery.",
    inputSchema: { project: z.string().min(1).max(64), sessionIds: z.array(z.string().min(1).max(128)).min(1).max(20),
      enabled: z.boolean().optional(), expectedRevisions: z.record(z.string(), z.number().int().min(1).nullable()),
      settingsSource: z.enum(["default", "custom"]).optional().describe("default follows shared settings; custom keeps window settings. Omit enabled to save without toggling or rearming."),
      intervalSeconds: z.number().int().min(1).max(3600).optional(), maxMinutes: z.number().int().min(0).max(120).optional(),
      resumeGoal: z.boolean().optional(),
      continueNow: z.boolean().optional().describe("true only for Desktop. Omit for CLI; its guard retries eligible failures on the configured interval."),
      retryableErrors: z.array(z.string().min(1).max(300)).max(20).optional(),
      errorRules: z.object({ builtin: z.array(z.enum(["rate_limit", "capacity", "connection", "server", "request", "session", "quota"])).max(7),
        custom: z.array(z.object({ text: z.string().min(1).max(300), enabled: z.boolean() })).max(20) }).optional(),
      restartOnResourceMismatch: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  async input => (await import("./recovery-guard.mjs")).configureRecoverySessions(root, input),
);

register(
  "cli_link_read_session_handoff",
  {
    description: "Read recovered Codex history, constraints, checkpoint and remaining work via sourceSessionId and nextBefore. Only the native run confirms pickup. Never publish private context.",
    inputSchema: { project: z.string().min(1).max(64), terminalId: z.string().uuid(), before: z.number().int().min(0).optional(), sourceSessionId: z.string().uuid().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).readTerminalSessionHandoff(root, input),
);

register(
  "cli_link_get_project_state",
  {
    description: "Read user-accepted project state.",
    inputSchema: { project: z.string().min(1).max(64) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ project }) => getProjectState(root, project),
);

register(
  "cli_link_list_packets",
  {
    description: "List recent packet summaries.",
    inputSchema: {
      project: z.string().min(1).max(64),
      kind: z.enum([...packetKinds, "state_proposal", "state_update_applied"]).optional(),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ project, kind, limit }) => listPackets(root, project, { kind, limit }),
);

register(
  "cli_link_get_packet",
  {
    description: "Read one complete handoff packet by id.",
    inputSchema: {
      project: z.string().min(1).max(64),
      packetId: z.string().min(1).max(80),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ project, packetId }) => getPacket(root, project, packetId),
);

register(
  "cli_link_publish_packet",
  {
    description:
      "Publish a concise handoff packet of the chosen kind. Exclude secrets, private transcripts and hidden reasoning.",
    inputSchema: {
      project: z.string().min(1).max(64),
      kind: z.enum(packetKinds),
      title: z.string().min(1).max(160),
      body: z.string().min(1).max(100000),
      sender: z.enum(senders),
      parentId: z.string().min(1).max(80).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  (input) => publishPacket(root, input),
);

// Enrich successful mutations only, outside the workflow lock. An optional
// App integration failure must never turn committed work into a retry.
const withAppBinding = action => async input => {
  const result = await action(root, input);
  const agentId = input.agentId ?? input.replyToAgentId;
  if (!agentId?.startsWith("agy-app-")) return result;
  try {
    const { ensureAntigravityAutoWakeBinding } = await import("./antigravity-app.mjs");
    const newTaskIds = result.implementation ? [result.implementation.id, result.review.id] : result.id ? [result.id] : [];
    const antigravityBinding = await ensureAntigravityAutoWakeBinding(root, {
      project: input.project, agentId, agentType: input.agentType, newTaskIds,
    });
    return antigravityBinding ? { ...result, antigravityBinding } : result;
  } catch { return { ...result, antigravityBinding: { state: "unavailable" } }; }
};

register(
  "cli_link_register_agent",
  {
    description: "Register/refresh a unique chat agent. Desktop uses desktop, interactive clients external, coordinator workers cli. Antigravity App/CLI use agentType=antigravity and runtime=external. Public channel metadata only, no credentials or endpoint paths.",
    inputSchema: {
      project: z.string().min(1).max(64),
      agentId: z.string().min(1).max(96),
      agentType: z.enum(agentTypes),
      runtime: z.enum(["cli", "desktop", "external"]).optional(),
      displayName: z.string().min(1).max(120).optional(),
      capabilities: z.array(z.string().min(1).max(80)).max(20).optional(),
      model: z.string().min(1).max(120).nullable().optional(),
      channel: z.object({
        id: z.string().min(1).max(256), name: z.string().min(1).max(256),
        agentType: z.enum(["codex", "claude", "antigravity"]), host: z.string().min(1).max(255),
        model: z.string().min(1).max(120).nullable(), protocol: z.enum(["responses", "messages", "gemini", "chat-completions", "antigravity"]),
      }).strict().nullable().optional(),
      status: z.enum(agentStatuses).optional(),
      quality: z.enum(agentQualities).optional(),
      note: z.string().max(1000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  withAppBinding(registerAgent),
);

register(
  "cli_link_set_agent_status",
  {
    description: "Update agent availability or model quality.",
    inputSchema: {
      project: z.string().min(1).max(64),
      agentId: z.string().min(1).max(96),
      status: z.enum(agentStatuses),
      quality: z.enum(agentQualities).optional(),
      note: z.string().max(1000).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (input) => setAgentStatus(root, input),
);

register(
  "cli_link_heartbeat_agent",
  {
    description: "Refresh an agent heartbeat for scheduler liveness.",
    inputSchema: {
      project: z.string().min(1).max(64),
      agentId: z.string().min(1).max(96),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (input) => heartbeatAgent(root, input),
);

register(
  "cli_link_record_agent_failure",
  {
    description: "Record a bounded channel failure and apply its retry cooldown.",
    inputSchema: {
      project: z.string().min(1).max(64),
      agentId: z.string().min(1).max(96),
      code: z.string().min(1).max(40),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  (input) => recordAgentFailure(root, input),
);

register(
  "cli_link_list_agents",
  {
    description: "Page agents by recent heartbeat. Filter by effective status. Keep filters with nextCursor; compact=false for full records.",
    inputSchema: {
      project: z.string().min(1).max(64),
      status: z.enum(agentStatuses).optional(),
      nameContains: z.string().min(1).max(120).optional(),
      lastSeenAfter: z.iso.datetime({ offset: true }).optional(),
      limit: z.number().int().min(1).max(500).default(50),
      cursor: z.string().min(1).max(1024).optional(),
      compact: z.boolean().default(true),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  (input) => listAgentPage(root, input.project, input),
);

register(
  "cli_link_get_connection",
  {
    description: "Read existing-window MCP config and Antigravity App auto-wake/open-task scripts. Merge with other servers, reload MCP or resume via native launcher. No launch, history copy or takeover.",
    inputSchema: { project: z.string().min(1).max(64), agentType: z.enum(["claude", "codex", "desktop", "antigravity"]) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).terminalConnectionInfo(root, input),
);

register(
  "cli_link_list_terminals",
  {
    description: "Managed CLI windows: project + terminalIds. sessionIds: current native UUIDs only, not history. summary adds claims/activity; full reads history/config. Check hasMore.",
    inputSchema: z.strictObject({
      project: z.string().min(1).max(64).optional(),
      client: z.enum(["all", "claude", "codex", "antigravity"]).optional(),
      limit: z.number().int().min(1).max(2000).default(20),
      terminalIds: z.array(z.string().uuid()).min(1).max(50).optional(),
      sessionIds: z.array(z.string().uuid()).min(1).max(20).optional(),
      projection: z.enum(["brief", "summary", "full"]).default("brief"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ project, ...options }) => (await import("./terminals.mjs")).listTerminals(root, project, {}, options),
);

register(
  "cli_link_get_terminal_delivery",
  {
    description: "Read Codex queue, recovery, claim and receipts (messageId for ACK). Prepare preparationRequiredTasks first. nativeTurn is historical, working_confirmed_by_hook is live. activityLock marks stranded recovery, holdReason gates auto-delivery only. claim confirms pickup, reopenPickup requests it. Never resend on unknown receipt.",
    inputSchema: {
      project: z.string().min(1).max(64),
      terminalId: z.string().uuid(),
      messageId: z.string().min(1).max(96).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).readTerminalDelivery(root, input),
);

register(
  "cli_link_recommend_agent",
  {
    description: "Choose the healthiest agent for a role.",
    inputSchema: {
      project: z.string().min(1).max(64),
      role: z.enum(["implementer", "reviewer", "coordinator"]).optional(),
      excludeAgentType: z.enum(agentTypes).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  (input) => recommendAgent(root, input),
);

register(
  "cli_link_create_task",
  {
    description: "Assign targetAgentId. Route results/questions to replyToAgentId (group deputy). Prepare isolated reviews first and use returned workspacePath/revision. CLI workers need a running coordinator.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96).optional(),
      kind: z.enum(taskKinds).optional(),
      targetAgentId: z.string().min(1).max(96).optional(),
      replyToAgentId: z.string().min(1).max(96).optional(),
      title: z.string().min(1).max(160),
      goal: z.string().min(1).max(20000),
      cwd: z.string().max(500).optional(),
      workspaceMode: z.enum(["isolated"]).optional(),
      baseRef: z.string().min(1).max(200).optional(),
      priority: z.number().int().min(1).max(5).optional(),
      sourcePacketId: z.string().max(100).optional(),
      requireCrossReview: z.boolean().optional(),
      maxAttempts: z.number().int().min(1).max(20).optional(),
      maxReviewRounds: z.number().int().min(1).max(10).optional(),
      checks: z.array(z.object({ command: z.string().min(1).max(120), args: z.array(z.string().max(500)).max(30).optional(), timeoutMs: z.number().int().min(1000).max(7200000).optional() })).max(20).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  withAppBinding(createTask),
);

register(
  "cli_link_prepare_task",
  {
    description: "Prepare and announce an isolated review from explicit baseRef. Dispatch/claim with returned workspacePath and revision.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (input) => prepareTaskWorkspace(root, input),
);

register(
  "cli_link_recover_tasks",
  {
    description: "Recover only after coordinator and worker exit. Optional taskId. No launch or attempt reset.",
    inputSchema: { project: z.string().min(1).max(64), taskId: z.string().min(1).max(96).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  ({ project, taskId }) => recoverInterruptedTasks(root, project, { taskId }),
);

register(
  "cli_link_create_workflow",
  {
    description: "Create implementation and dependent review. Set reviewAgentId to review here, replyToAgentId for results. Omit roles for CLI failover.",
    inputSchema: {
      project: z.string().min(1).max(64),
      workflowId: z.string().min(1).max(96).optional(),
      implementationAgentId: z.string().min(1).max(96).optional(),
      reviewAgentId: z.string().min(1).max(96).optional(),
      replyToAgentId: z.string().min(1).max(96).optional(),
      title: z.string().min(1).max(160),
      goal: z.string().min(1).max(20000),
      reviewGoal: z.string().max(20000).optional(),
      cwd: z.string().max(500).optional(),
      priority: z.number().int().min(1).max(5).optional(),
      sourcePacketId: z.string().max(100).optional(),
      workspaceMode: z.enum(["isolated"]).optional(),
      baseRef: z.string().min(1).max(200).optional(),
      requireCrossReview: z.boolean().optional(),
      maxAttempts: z.number().int().min(1).max(20).optional(),
      maxReviewRounds: z.number().int().min(1).max(10).optional(),
      checks: z.array(z.object({ command: z.string().min(1).max(120), args: z.array(z.string().max(500)).max(30).optional(), timeoutMs: z.number().int().min(1000).max(7200000).optional() })).max(20).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  withAppBinding(createWorkflow),
);

register(
  "cli_link_list_tasks",
  {
    description: "Page tasks and claims. Check executionState for in_progress. Keep filters with nextCursor. Read cli_link_get_task before acting.",
    inputSchema: {
      project: z.string().min(1).max(64),
      status: z.enum(taskStatuses).optional(),
      agentId: z.string().min(1).max(96).optional(),
      workflowId: z.string().min(1).max(96).optional(),
      replyToAgentId: z.string().min(1).max(96).optional(),
      taskIds: z.array(z.string().min(1).max(96)).min(1).max(50).optional(),
      limit: z.number().int().min(1).max(100).default(20),
      cursor: z.string().min(1).max(1024).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  (input) => listTaskPage(root, input.project, input),
);

register(
  "cli_link_receive_external_result",
  {
    description: "Authorized reply coordinator only. Move unclaimed attempt 0 pending/blocked to awaiting_review without execution or completion. Supply reviewed manifest path/hash, verification limits and all queued IDs. Retain receipts. Read task before replaying requestId.",
    inputSchema: { project: z.string().min(1).max(64), taskId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1), requestId: z.string().min(1).max(96),
      controllerAgentId: z.string().min(1).max(96), agentType: z.enum(["claude", "codex", "antigravity"]),
      sessionId: z.string().uuid(), evidencePath: z.string().min(1).max(1000), evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/i),
      reviewedInstructionIds: z.array(z.string().min(1).max(96)).max(32).optional(),
      summary: z.string().min(1).max(1600), verification: z.string().min(1).max(4000) },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  input => receiveExternalTaskResult(root, input),
);

register(
  "cli_link_get_task",
  {
    description: "Read full task, workspace, checkpoint and instructions before claim/resume/update.",
    inputSchema: { project: z.string().min(1).max(64), taskId: z.string().min(1).max(96) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ project, taskId }) => getTask(root, project, taskId),
);

register(
  "cli_link_get_handoff",
  {
    description: "Checkpoint, results, processes, local autoHandoff if any. If requiresFullTaskBeforeAction, call cli_link_get_task first. No auto-retry.",
    inputSchema: { project: z.string().min(1).max(64), taskId: z.string().min(1).max(96) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  ({ project, taskId }) => getTaskHandoff(root, project, taskId),
);

register(
  "cli_link_add_task_instruction",
  {
    description: "Queue authorized instructions by revision and idempotent requestId. Receipt on current claim/attempt required before completion. Set preserveAttemptBudget=true for clarification only. Continuation rules apply. No live takeover.",
    inputSchema: { project: z.string().min(1).max(64), taskId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1), requestId: z.string().min(1).max(96), body: z.string().min(1).max(4000), preserveAttemptBudget: z.boolean().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  input => addTaskInstruction(root, input),
);

register(
  "cli_link_continue_task",
  {
    description: "Read handoff first. For continuation.resumeCurrentAttempt use the original native executor, claim, attempt and workspace. Receive instructions without reclaiming. Otherwise queue stopped/pending work only. allowAdditionalAttempt=true grants one needed retry. Reuse identical requestId and payload on uncertainty.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1),
      requestId: z.string().min(1).max(96),
      targetAgentId: z.string().min(1).max(96),
      expectedAgentRevision: z.number().int().min(1),
      body: z.string().max(4000).optional(),
      allowAdditionalAttempt: z.boolean().default(false),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  (input) => queueTaskContinuation(root, input),
);

register(
  "cli_link_receive_task_instructions",
  {
    description: "After incorporation receive exact instruction IDs on current claim, revision and attempt. No restart. ACK mail separately.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      agentId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1),
      expectedAttempt: z.number().int().min(1),
      instructionIds: z.array(z.string().min(1).max(96)).min(1).max(32),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).receiveTerminalTaskInstructions(root, input),
);

register(
  "cli_link_save_checkpoint",
  {
    description: "Save public progress, verification limits and next step on current attempt. Keeps status, revision and budget. No raw logs, secrets or hidden reasoning. Supports projection=summary.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      agentId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1),
      attempt: z.number().int().min(1),
      summary: z.string().min(1).max(1600),
      verification: z.string().max(1000).optional(),
      nextAction: z.string().max(700).optional(),
      projection: z.enum(["summary", "full"]).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async input => {
    const { projection, ...mutation } = input;
    const task = await (await import("./terminals.mjs")).saveTerminalTaskCheckpoint(root, mutation);
    return projection === "summary" ? checkpointMutationSummary(task) : task;
  },
);

register(
  "cli_link_claim_task",
  {
    description: "Claim a pending task once using expectedRevision.",
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      agentId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1),
      expectedAgentRevision: z.number().int().min(1).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).claimTerminalTask(root, input),
);

register(
  "cli_link_update_task",
  {
    description: 'Report once with expectedRevision. Native success uses status="completed". Omit agentId/sender/replyToAgentId for bound route. Include artifacts, commit or manifest, sizes/hashes, checks, remaining work and prior packet for revisions. Only controller may transfer work/replies or cap attempts at spent. Supports projection=summary.',
    inputSchema: {
      project: z.string().min(1).max(64),
      taskId: z.string().min(1).max(96),
      expectedRevision: z.number().int().min(1),
      status: z.enum(taskStatuses).optional(),
      agentId: z.string().min(1).max(96).optional(),
      sender: z.enum(senders).optional(),
      summary: z.string().max(20000).optional(),
      nextAction: z.string().max(4000).optional(),
      needsInput: z.boolean().optional(),
      verification: z.string().max(12000).optional(),
      reviewDecision: z.enum(["approved", "changes_requested"]).optional(),
      resetAttempts: z.boolean().optional(),
      maxAttempts: z.number().int().min(1).max(20).optional(),
      targetAgentId: z.string().min(1).max(96).nullable().optional(),
      replyToAgentId: z.string().min(1).max(96).nullable().optional(),
      projection: z.enum(["summary", "full"]).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async input => {
    const { projection, ...mutation } = input;
    const result = await (await import("./terminals.mjs")).updateTerminalTask(root, mutation);
    return projection === "summary" ? updateMutationSummary(result) : result;
  },
);

register(
  "cli_link_send_message",
  {
    description: "Send a question/review to toAgentId (omission broadcasts). Owned CLIs use own fromAgentId. Report final results once via cli_link_update_task.",
    inputSchema: {
      project: z.string().min(1).max(64),
      fromAgentId: z.string().min(1).max(96),
      toAgentId: z.string().min(1).max(96).optional(),
      taskId: z.string().min(1).max(96).optional(),
      kind: z.enum(messageKinds).optional(),
      body: z.string().min(1).max(20000),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).sendTerminalMessage(root, input),
);

register(
  "cli_link_read_messages",
  {
    description: "Unread by default. For history use includeAcked=true with toAgentId and optional messageIds. ACK after use.",
    inputSchema: z.strictObject({
      project: z.string().min(1).max(64),
      toAgentId: z.string().min(1).max(96).optional(),
      taskId: z.string().min(1).max(96).optional(),
      messageIds: z.array(z.string().min(1).max(96)).min(1).max(100).optional(),
      afterCreatedAt: z.string().optional(),
      includeAcked: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (input) => readInbox(root, await nativeMessageScope(input, "toAgentId")),
  ({ messages, latestAcked }) => {
    const result = response(messages);
    if (latestAcked) {
      result.structuredContent.latestAcked = latestAcked;
      result.content.push({ type: "text", text: JSON.stringify({ latestAcked }) });
    }
    return result;
  },
);

register(
  "cli_link_wait_for_message",
  {
    description: "Wait up to 20s for Desktop mail (optional taskId). task_terminal/task_ready/task_interrupted return early. Read handoff before takeover. ACK after use. Timeout is not completion. Cancellation leaves workers running.",
    inputSchema: {
      project: z.string().min(1).max(64),
      toAgentId: z.string().min(1).max(96),
      taskId: z.string().min(1).max(96).optional(),
      timeoutMs: z.number().int().min(0).max(45000).default(20000),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (input, extra) => waitForMessage(root, {
    ...await nativeMessageScope(input, "toAgentId"),
    // The Desktop MCP transport expires at 30 seconds, before a 45-second wait can answer.
    timeoutMs: Math.min(input.timeoutMs, 20000),
  }, { signal: extra.signal }),
);

register(
  "cli_link_ack_message",
  {
    description: "ACK as the recipient after incorporating the message.",
    inputSchema: {
      project: z.string().min(1).max(64),
      messageId: z.string().min(1).max(96),
      agentId: z.string().min(1).max(96),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async input => (await import("./terminals.mjs")).acknowledgeTerminalMessage(root, input),
);

register(
  "cli_link_get_next_work",
  {
    description: "Read work, mail and recommendations. For interruptedTasks read cli_link_get_handoff before explicit continuation.",
    inputSchema: {
      project: z.string().min(1).max(64),
      agentId: z.string().min(1).max(96).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async (input) => getNextWork(root, await nativeMessageScope(input, "agentId")),
);

register(
  "cli_link_propose_state_update",
  {
    description:
      "Propose a complete replacement for project-state.md. Accepted state changes only after confirmation.",
    inputSchema: {
      project: z.string().min(1).max(64),
      title: z.string().min(1).max(160),
      proposedState: z.string().min(1).max(50000),
      reason: z.string().min(1).max(1000),
      sender: z.enum(senders),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  (input) => proposeStateUpdate(root, input),
);

register(
  "cli_link_accept_state_update",
  {
    description:
      "Apply a pending state proposal only after explicit confirmation from the current user. Pass exactly USER_CONFIRMED.",
    inputSchema: {
      project: z.string().min(1).max(64),
      packetId: z.string().min(1).max(80),
      confirmation: z.literal("USER_CONFIRMED"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  (input) => acceptStateUpdate(root, input),
);

if (channelOwned) {
  const inbox = createChannelInbox({
    root,
    identity: channelIdentity,
    // One-way event. A resolved send means written to the transport; a busy or unapproved
    // native session may queue or drop it, and no bridge state changes either way.
    notify: (params) => server.server.notification({ method: CHANNEL_NOTIFICATION, params }),
  });
  // A connected transport is not yet a session: an event written before the client's
  // `notifications/initialized` can be discarded by it and would still be remembered as
  // announced here, so the first poll waits for the completed handshake.
  server.server.oninitialized = () => inbox.start();
  // Transport or stdin close ends the poll; no second listener is installed.
  server.server.onclose = () => inbox.stop();
}

await server.connect(new CompatibleStdioTransport(legacyToolNames, { client: process.env.CLI_LINK_CLIENT }));
