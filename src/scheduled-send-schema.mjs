import { z } from "zod";

const projectPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const idPattern = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const id = z.string().regex(idPattern);
const nativeText = maximum => z.string().trim().min(1).max(maximum).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const timestamp = z.iso.datetime({ offset: true });
const startup = z.object({
  mode: z.enum(["manual", "saved"]).optional(),
  trustWorkspace: z.boolean().optional(),
  skipWelcome: z.boolean().optional(),
  useWindowsSandbox: z.boolean().optional(),
  confirmFullAccess: z.boolean().optional(),
  panelApprovals: z.boolean().optional(),
}).strict();

export const scheduledActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("message"),
    terminalId: z.string().uuid(),
    nativeSessionId: z.string().uuid(),
    body: z.string().trim().min(1).max(20000).refine(value => !value.includes("\0")),
  }).strict(),
  z.object({
    type: z.literal("task"),
    agentType: z.enum(["codex", "claude"]),
    channelId: nativeText(256),
    model: z.string().trim().min(1).max(120).optional(),
    cwd: z.string().min(1).max(500),
    baseRef: z.string().min(1).max(200).default("HEAD"),
    kind: z.enum(["implementation", "review", "research"]).default("research"),
    goal: z.string().trim().min(1).max(20000),
    replyToAgentId: id.optional(),
    sourcePacketId: id.optional(),
    effort: z.string().max(40).optional(),
    sandbox: z.string().max(40).optional(),
    approvalPolicy: z.string().max(40).optional(),
    permissionMode: z.string().max(40).optional(),
    recover: z.boolean().default(true),
    startup: startup.optional(),
  }).strict(),
]);

export const scheduleSendSchema = z.object({
  project: z.string().regex(projectPattern),
  requestId: id,
  title: nativeText(160),
  scheduledAt: timestamp,
  fromAgentId: id,
  action: scheduledActionSchema,
}).strict();
