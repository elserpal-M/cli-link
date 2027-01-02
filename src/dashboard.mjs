#!/usr/bin/env node
import { createServer } from "node:http";
import { createGeminiLink, isGeminiWebRegistration } from "./gemini-link.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { currentNoticeFilter, listAgents, listTasks, getTask, readTaskSnapshot, getTaskHandoff, addTaskInstruction, queueTaskContinuation, pauseUnverifiedClaim, selectCliChannelSettings, setCliChannel, createTask, createWorkflow, readWorkflowSnapshot, readWorkflowProjection, invalidateWorkflowProjections, selectTasks, selectAgents } from "./workflow.mjs";
import { retiredWorkIds } from "./work-delete-plan.mjs";
import { listCliChannels } from "./cli-channels.mjs";
import { normalizeHandoffSettings, projectHandoffSettings } from "./codex-session-metrics.mjs";
import { readTerminalAutoHandoffDiagnostics, projectTerminalAutoHandoffDiagnostics } from "./terminals.mjs";
import { listTerminals, listTerminalSessions, scanTerminalRegistry, createTerminal, openTerminal, closeTerminalWindow, readTerminalWindowExit, readFailedTaskTarget, adoptClaudeSession, configureTerminal, configureTerminalNativeContact, manageTerminalSession, terminalConnectionInfo, linkTerminalDesktop, queueTerminalDesktop, startCodexInboxMonitor, readTerminalDiagnostics, readAntigravityTerminalModels, createTerminalDisplayObserver, continueTerminalTurn, readTerminalContinuation, interruptTerminalTurn, readTerminalInterruption, releaseTerminalInterruption } from "./terminals.mjs";
import { listDesktopDiagnostics, readDesktopDiagnostics, configureDesktopDiagnostics, desktopDiagnosticAction, startDesktopDiagnosticsMonitor } from "./desktop-diagnostics.mjs";
import { listChannelRoutes, applyChannelRoute } from "./channel-routes.mjs";
import { readGuardIncidents } from "./guard-incidents.mjs";
import { codexQueueAvailable } from "./codex-queue.mjs";
import { createDirectoryPicker } from "./directory-picker.mjs";
import { observeExecution, observeTaskExecutions, createDisplayExecutionObserver, taskInstructionRows } from "./handoff.mjs";
import { listPackets, getPacket, createPacketSummaryReader } from "./store.mjs";
import { isProcessAlive } from "./lock.mjs";
import { redact, projectCheckpoint, projectProgress, projectTerminalOutput, normalizeModel } from "./progress.mjs";
import { readPanelState, updatePanelState } from "./panel-state.mjs";
import { selectRecentWork } from "./display-work.mjs";
import { selectWorkRecords, projectRecordPage, recordEntries, recordFilterFromParams } from "../web/work-records.js";
import { listDesktopWake, readDesktopDelivery, desktopDisplayOwners, configureDesktopWake, configureDesktopRecovery, archiveDesktopThread, startDesktopWakeMonitor } from "./desktop-wake.mjs";
import { createUpdateService } from "./updates.mjs";
import { listRecoverySessions, configureRecoverySessions } from "./recovery-guard.mjs";
import { getRecoveryPolicy, readRecoveryPolicy, configureRecoveryPolicy } from "./recovery-policy.mjs";
import { previewWorkDeletion, deleteWork, listPendingWorkDeletions, selectPendingWorkDeletions } from "./work-deletion.mjs";
import { listConversations, previewConversation, manageConversations, readConversationOperation } from "./session-catalog.mjs";
import { createTerminalActivityDisplayReader, readNativeApproval, respondNativeApproval } from "./terminal-activity.mjs";
import { createDisplayProcessQuery, createDisplayProcessStartReader } from "./process-observation.mjs";
import { publicApproval } from "./native-approvals.mjs";
import { scheduleSend, listScheduledSends, getScheduledSend, cancelScheduledSend, startScheduledSendMonitor } from "./scheduled-sends.mjs";
import { listAntigravityAppConnections, listAntigravityAppRecentChats, disconnectAntigravityApp, configureAntigravityApp, configureAntigravityAppChat, getAntigravityAppDiagnostics, getAntigravityAppServiceStatus, readAntigravityAppSettings, configureAntigravityAppSettings } from "./antigravity-app.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const assets = new Map([
  ["/gemini", ["../web/gemini.html", "text/html; charset=utf-8"]],
  ["/gemini.js", ["../web/gemini.js", "text/javascript; charset=utf-8"]],
  ["/gemini.css", ["../web/gemini.css", "text/css; charset=utf-8"]],
  ["/gemini-web.js", ["../web/gemini-web.js", "text/javascript; charset=utf-8"]],
  ["/", ["../web/index.html", "text/html; charset=utf-8"]],
  ["/manifest.webmanifest", ["../web/manifest.webmanifest", "application/manifest+json"]],
  ["/app.js", ["../web/app.js", "text/javascript; charset=utf-8"]],
  ["/icon-render.js", ["../web/icon-render.js", "text/javascript; charset=utf-8"]],
  ["/appearance.js", ["../web/appearance.js", "text/javascript; charset=utf-8"]],
  ["/sheets.js", ["../web/sheets.js", "text/javascript; charset=utf-8"]],
  ["/window-detail.js", ["../web/window-detail.js", "text/javascript; charset=utf-8"]],
  ["/dashboard.css", ["../web/dashboard.css", "text/css; charset=utf-8"]],
  ["/layout.css", ["../web/layout.css", "text/css; charset=utf-8"]],
  ["/lunar.css", ["../web/lunar.css", "text/css; charset=utf-8"]],
  ["/lunar-fonts.css", ["../web/lunar-fonts.css", "text/css; charset=utf-8"]],
  ["/lunar-moon-light.png", ["../web/lunar-moon-light.png", "image/png"]],
  ["/lunar-moon-dark.png", ["../web/lunar-moon-dark.png", "image/png"]],
  ["/lunar-serif.woff2", ["../web/lunar-serif.woff2", "font/woff2"]],
  ["/lunar-serif-sc.woff2", ["../web/lunar-serif-sc.woff2", "font/woff2"]],
  ["/lunar-ui.woff2", ["../web/lunar-ui.woff2", "font/woff2"]],
  ["/lunar-mono.woff2", ["../web/lunar-mono.woff2", "font/woff2"]],
  ["/client.js", ["../web/client.js", "text/javascript; charset=utf-8"]],
  ["/updates.js", ["../web/updates.js", "text/javascript; charset=utf-8"]],
  ["/cli-controls.js", ["../web/cli-controls.js", "text/javascript; charset=utf-8"]],
  ["/startup-options.js", ["../web/startup-options.js", "text/javascript; charset=utf-8"]],
  ["/native-approvals.js", ["../web/native-approvals.js", "text/javascript; charset=utf-8"]],
  ["/terminal-pending.js", ["../web/terminal-pending.js", "text/javascript; charset=utf-8"]],
  ["/session-history.js", ["../web/session-history.js", "text/javascript; charset=utf-8"]],
  ["/conversations.js", ["../web/conversations.js", "text/javascript; charset=utf-8"]],
  ["/antigravity-app.js", ["../web/antigravity-app.js", "text/javascript; charset=utf-8"]],
  ["/app-diagnostics.js", ["../web/app-diagnostics.js", "text/javascript; charset=utf-8"]],
  ["/conversation-state.js", ["../web/conversation-state.js", "text/javascript; charset=utf-8"]],
  ["/work-delete.js", ["../web/work-delete.js", "text/javascript; charset=utf-8"]],
  ["/recovery-guard.js", ["../web/recovery-guard.js", "text/javascript; charset=utf-8"]],
  ["/recovery-guard-panel.js", ["../web/recovery-guard-panel.js", "text/javascript; charset=utf-8"]],
  ["/recovery-guard.css", ["../web/recovery-guard.css", "text/css; charset=utf-8"]],
  ["/channel-diagnostics.js", ["../web/channel-diagnostics.js", "text/javascript; charset=utf-8"]],
  ["/codex-relay-rules.js", ["./codex-relay-rules.mjs", "text/javascript; charset=utf-8"]],
  ["/recovery-errors.mjs", ["./recovery-errors.mjs", "text/javascript; charset=utf-8"]],
  ["/guard-incidents.js", ["../web/guard-incidents.js", "text/javascript; charset=utf-8"]],
  ["/terminal-status.js", ["../web/terminal-status.js", "text/javascript; charset=utf-8"]],
  ["/panel-order.js", ["../web/panel-order.js", "text/javascript; charset=utf-8"]],
  ["/work-records.js", ["../web/work-records.js", "text/javascript; charset=utf-8"]],
  ["/panel-drag.js", ["../web/panel-drag.js", "text/javascript; charset=utf-8"]],
  ["/panel-state.js", ["../web/panel-state.js", "text/javascript; charset=utf-8"]],
  ["/terminal", ["../web/terminal.html", "text/html; charset=utf-8"]],
  ["/terminal.js", ["../web/terminal.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["../web/style.css", "text/css; charset=utf-8"]],
  ["/icon.png", ["../web/icon.png", "image/png"]],
  ["/icon-dark.png", ["../web/icon-dark.png", "image/png"]],
  ["/icon.svg", ["../web/icon.svg", "image/svg+xml"]],
  ["/icon-small.svg", ["../web/icon-small.svg", "image/svg+xml"]],
  ["/icon-dark.svg", ["../web/icon-dark.svg", "image/svg+xml"]],
  ["/icon.ico", ["../web/icon.ico", "image/x-icon"]],
  ["/icon-dark.ico", ["../web/icon-dark.ico", "image/x-icon"]],
  [
    "/icons.js",
    [
      "../node_modules/lucide/dist/umd/lucide.js",
      "text/javascript; charset=utf-8",
    ],
  ],
]);
const clean = (text) => (text == null ? null : redact(text));
const localControlMessages = new Set(["Dashboard is read only", "Refresh the dashboard before using local controls.", "JSON request required", "Request too large", "Invalid JSON", "Invalid local control request"]);
const fields = (value, keys) =>
  Object.fromEntries(
    keys.map((key) => [
      key,
      typeof value[key] === "string"
        ? clean(value[key])
        : ["number", "boolean"].includes(typeof value[key])
          ? value[key]
          : null,
    ]),
  );
const taskFields = [
  "id",
  "project",
  "kind",
  "title",
  "goal",
  "status",
  "assignedAgentId",
  "targetAgentId",
  "replyToAgentId",
  "summary",
  "verification",
  "nextAction",
  "needsInput",
  "attempts",
  "maxAttempts",
  "reviewDecision",
  "revision",
  "createdAt",
  "updatedAt",
  "cwd",
  "baseCommit",
  "workspaceSnapshot",
  "lastPacketId",
  "workflowId",
  "parentTaskId",
  "reviewTaskId",
];
// Home needs identity/status; the records list also needs searchable summaries.
// Instructions and full verification belong to the selected task detail.
const windowTaskFields = taskFields.filter(key => !["goal", "summary", "verification", "nextAction"].includes(key));
const summaryTaskFields = taskFields.filter(key => !["goal", "verification"].includes(key));
const recordTaskFields = ["id", "project", "kind", "title", "status", "assignedAgentId", "targetAgentId",
  "replyToAgentId", "summary", "needsInput", "reviewDecision", "revision", "createdAt", "updatedAt",
  "lastPacketId", "parentTaskId", "reviewTaskId"];
const channelIdentity = (channel) => channel ? fields(channel, ["id", "name", "agentType", "host", "model", "protocol"]) : null;
const desktopIdentity = source => fields(source, ["threadId", "title", "link", "linkedAt", "readCommand"]);
const publicNativeWindow = value => value ? {
  ...fields(value, ["mode", "canFocus", "canGroup", "canClose", "code", "message"]),
  ...(value.groupPreference ? { groupPreference: fields(value.groupPreference, ["desktopAgentId", "threadId", "pending"]) } : {}),
} : null;
// Only a client whose hooks report API failures carries these keys, so one that reports none keeps
// its previous shape exactly. What crosses the boundary is the closed enum and its label; the
// recurrence travels as a count, because the panel has to show that a window keeps failing without
// republishing a log of what each turn said. Recovery travels as its bounded state and attempt
// count for the same reason: enough to show a waiting window or ask for a manual compaction.
const activityFailure = (activity) => "failure" in activity ? {
  failure: activity.failure ? fields(activity.failure, ["error", "recovery"]) : null,
  recentFailureCount: Array.isArray(activity.recentFailures) ? activity.recentFailures.length : 0,
  ...("recovery" in activity ? { recovery: activity.recovery ? fields(activity.recovery, ["state", "attempts"]) : null } : {}),
} : {};
const publicTerminal = (terminal) => ({
  ...projectHandoffSettings(terminal),
  ...fields(terminal, [
    "id", "project", "title", "titleSource", "agentType", "cwd", "selectedChannelId", "channelMode", "model", "revision", "agentId", "status",
    "nativeSessionId", "runId", "canOpen", "canConfigure", "canHotSwitch", "canManageSession", "canRemoveDeletedWindow", "requiresNewSession", "createdAt", "updatedAt", "lastUsedAt", "recordedModel", "modelSource",
    "autoReceive", "canAutoReceive", "recover", "canRecover", "autoCompactTokens", "canConfigureCompaction", "fullAccess",
    "channelDiagnostics", "canCaptureDiagnostics",
    "canQueueDesktop", "inboxState", "launchTaskId", "reopenPickupTaskId",
    "kind", "taskId", "taskTitle", "effort", "permissionMode", "sandbox", "approvalPolicy", "settingsSource", "workerPid", "reportedModel",
  ]),
  canRemoveWindow: terminal.kind !== "background" && terminal.canRemoveWindow === true,
  startupFailure: terminal.status === "error" && !["running", "starting"].includes(terminal.observation?.state) &&
    ["executable_missing", "terminal_host_missing", "unsupported_approval_policy", "invalid_cli_configuration", "diagnostics_start_failed", "terminal_task_resume_changed"].includes(terminal.startupFailure) ? terminal.startupFailure : null,
  session: terminal.session ? fields(terminal.session, ["state", "title", "titleSource", "version"]) : null,
  nativeContact: terminal.nativeContact ? fields(terminal.nativeContact, ["state", "enabled", "version", "canConfigure", "code"]) : null,
  nativeWindow: publicNativeWindow(terminal.nativeWindow),
  preferenceSources: terminal.preferenceSources ? fields(terminal.preferenceSources, ["model", "effort", "permissionMode", "sandbox", "approvalPolicy"]) : null,
  startup: terminal.startup ? { ...fields(terminal.startup, ["mode", "trustWorkspace", "skipWelcome", "useWindowsSandbox", "confirmFullAccess"]),
    ...(terminal.startup.panelApprovals === true ? { panelApprovals: true } : {}) } : null,
  desktopSource: terminal.desktopSource ? desktopIdentity(terminal.desktopSource) : null,
  desktopSources: (terminal.desktopSources ?? (terminal.desktopSource ? [terminal.desktopSource] : [])).map(desktopIdentity),
  channel: channelIdentity(terminal.channel),
  recordedChannel: channelIdentity(terminal.recordedChannel),
  channelSwitch: terminal.channelSwitch ? fields(terminal.channelSwitch, ["mode", "requestedAt"]) : null,
  initialTask: terminal.initialTask ? fields(terminal.initialTask, ["requestId", "runId", "taskId", "taskRevision", "state", "requestedAt", "launchedAt", "code"]) : null,
  observation: terminal.observation ? fields(terminal.observation, ["state", "code"]) : null,
  recovery: terminal.recovery ? { ...fields(terminal.recovery, ["state", "code", "attempts", "checkedAt", "lastSentAt"]),
    ...(terminal.recovery.failureOrigin ? { failureOrigin: { ...fields(terminal.recovery.failureOrigin, ["turnId", "at", "timeSource", "category", "historical", "channelSource"]),
      channel: terminal.recovery.failureOrigin.channel ? fields(terminal.recovery.failureOrigin.channel, ["id", "name"]) : null } } : {}) } : null,
  activity: terminal.activity ? {
    ...fields(terminal.activity, ["source", "phase", "event", "updatedAt", "tool", "mailboxCheckedAt", "lastReminderAt"]),
    ...activityFailure(terminal.activity),
    ...(terminal.activity.compaction ? { compaction: fields(terminal.activity.compaction, ["state", "trigger", "updatedAt"]) } : {}),
    ...(terminal.activity.approval ? { approval: publicApproval(terminal.activity.approval) } : {}),
    pendingFeedbackCount: [terminal.activity.pendingMessageIds, terminal.activity.pendingInstructionIds]
      .reduce((count, items) => count + (Array.isArray(items) ? items.length : 0), 0),
  } : null,
});
const defaultTerminalService = { list: listTerminals, history: listTerminalSessions, create: createTerminal, open: openTerminal, failedTask: readFailedTaskTarget, "adopt-session": adoptClaudeSession, configure: configureTerminal, "native-contact": configureTerminalNativeContact, session: manageTerminalSession, connection: terminalConnectionInfo, desktop: linkTerminalDesktop, takeover: queueTerminalDesktop, monitor: startCodexInboxMonitor, diagnostics: readTerminalDiagnostics, models: readAntigravityTerminalModels, continue: continueTerminalTurn, continuation: readTerminalContinuation, interrupt: interruptTerminalTurn, interruption: readTerminalInterruption, releaseInterruption: releaseTerminalInterruption };
const defaultDiagnosticsService = { list: listDesktopDiagnostics, read: readDesktopDiagnostics, configure: configureDesktopDiagnostics, action: desktopDiagnosticAction, monitor: startDesktopDiagnosticsMonitor };
const defaultRouteService = { list: listChannelRoutes, apply: applyChannelRoute };
const defaultConversationService = { list: listConversations, preview: previewConversation, manage: manageConversations, operation: readConversationOperation };
const defaultDesktopWakeService = { list: listDesktopWake, delivery: readDesktopDelivery, owners: desktopDisplayOwners, configure: configureDesktopWake, configureRecovery: configureDesktopRecovery, archive: archiveDesktopThread, monitor: startDesktopWakeMonitor };
const defaultScheduleService = { create: scheduleSend, list: listScheduledSends, get: getScheduledSend, cancel: cancelScheduledSend, monitor: startScheduledSendMonitor };
const executionIdentity = (execution) => execution ? {
  ...fields(execution, ["agentId", "agentType", "runtime", "model", "modelSource", "attempt", "startedAt", "outputEnabled"]),
  channel: channelIdentity(execution.channel),
  settings: execution.settings ? fields(execution.settings, ["model", "effort", "permissionMode", "sandbox", "approvalPolicy"]) : null,
} : null;
const packetIdentity = (packet) => ({
  ...fields(packet.metadata ?? {}, [
    "taskId",
    "reviewDecision",
    "workspaceSnapshot",
    "baseCommit",
    "candidateCommit",
    "sourceMethod",
    "reviewedAt",
    "summary",
    "verification",
  ]),
  execution: executionIdentity(packet.metadata?.execution),
  reportedModel: normalizeModel(packet.metadata?.reportedModel) || null,
});

function recordExecution(execution) {
  return execution ? { ...fields(execution, ["agentId", "agentType", "runtime", "model", "modelSource"]),
    channel: execution.channel ? fields(execution.channel, ["name"]) : null } : null;
}

const recordPacketIdentity = packet => ({ ...fields(packet.metadata ?? {}, ["taskId", "summary", "reviewDecision"]),
  execution: recordExecution(packet.metadata?.execution) });

function recordTask(task, observation) {
  const row = fields(task, recordTaskFields);
  // An attention row can show the next action when it has no summary.
  if (!row.summary && row.status !== "in_progress" && task.nextAction) Object.assign(row, fields(task, ["nextAction"]));
  const progress = projectProgress(task.progress);
  return { ...row, execution: recordExecution(task.execution), executionObservation: observation,
    ...(task.externalResult ? { externalResult: { nativeManaged: false, agentType: task.externalResult.agentType,
      receivedAt: task.externalResult.receivedAt } } : {}),
    run: task.run ? fields(task.run, ["terminalId", "runId"]) : null,
    progress: progress ? fields(progress, ["stage", "updatedAt", "reportedModel"]) : null };
}

async function projectTask(task, detailed = false, observation = null, includeText = true) {
  const progress = projectProgress(task.progress);
  const checkpoint = detailed ? projectCheckpoint(task.checkpoint) : null;
  const instructions = taskInstructionRows(task);
  return {
    ...fields(task, includeText === "summary" ? summaryTaskFields : includeText ? taskFields : windowTaskFields),
    ...(task.externalResult ? { externalResult: fields(task.externalResult, ["agentType", "sessionId", "controllerAgentId", "receivedAt", "evidencePath", "evidenceSha256", "nativeManaged"]) } : {}),
    execution: executionIdentity(task.execution),
    executionObservation: observation ?? await observeExecution(task),
    progress: progress && (detailed ? progress : { ...progress, events: undefined }),
    run: task.run ? fields(task.run, ["terminalId", "runId", "startedAt", "workerPid"]) : null,
    instructionCount: instructions.length,
    queuedInstructions: instructions.filter((item) => item.status === "queued").length,
    ...(detailed ? {
      checkpoint: checkpoint ? {
        ...checkpoint, ...fields(task.checkpoint, ["at", "attempt", "sequence", "source", "agentId"]),
        execution: executionIdentity(task.checkpoint.execution),
        reportedModel: normalizeModel(task.checkpoint.reportedModel) || null,
      } : null,
      instructions: instructions.map((item) => fields(item, [
        "requestId", "body", "status", "createdAt", "receivedAt", "receivedAttempt", "receivedBy",
      ])),
      resultHistory: (task.resultHistory ?? []).slice(-20).map((item) => ({
        ...fields(item, ["attempt", "status", "summary", "verification", "reviewDecision", "packetId", "workspaceSnapshot", "superseded", "createdAt"]),
        execution: executionIdentity(item.execution),
        reportedModel: normalizeModel(item.reportedModel) || null,
      })),
      reviewAttempts: (task.reviewAttempts ?? []).map((item) => fields(item, [
        "decision", "summary", "verification", "createdAt", "packetId",
      ])),
    } : {}),
  };
}

function readBody(request, maximumBytes = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    request.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes <= maximumBytes) chunks.push(chunk);
    });
    request.on("end", () => {
      if (bytes > maximumBytes) return reject(Object.assign(new Error("Request too large"), { status: 413 }));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(Object.assign(new Error("Invalid JSON"), { status: 400 })); }
    });
    request.on("error", reject);
  });
}

function instructionError(error) {
  if (error.status) return [error.status, "Invalid instruction request"];
  if (/revision conflict/i.test(error.message)) return [409, "Task changed. Refresh and try again."];
  if (/already in progress|review.*running|running review|review.*in progress|active review|active worker/i.test(error.message)) return [409, "Wait for the current review to finish before reopening implementation."];
  if (/limit reached/i.test(error.message)) return [409, "Instruction limit reached. Create a new task."];
  if (/cancelled/i.test(error.message)) return [409, "Cancelled tasks cannot receive instructions."];
  if (/request.*different|requestId.*reused|request.*conflict/i.test(error.message)) return [409, "This request ID was already used for a different instruction."];
  if (/does not exist|identity does not match/i.test(error.message)) return [404, "Task not found"];
  if (/required|invalid|must|too long|unsupported/i.test(error.message)) return [400, "Invalid instruction request"];
  return [409, "Unable to queue this instruction in the current task state."];
}

function continuationError(error) {
  const messages = {
    execution_running: "Execution is still running. Wait before continuing.",
    execution_unknown: "Execution ownership is unknown. Verify the previous owner first.",
    handoff_review_required: "Review the existing handoff before continuing.",
    native_executor_busy: "This CLI window is working on another task. Wait for it to finish before continuing this one.",
    task_not_continuable: "This task cannot be continued in its current state.",
    workflow_busy: "Another task in this workflow is still running.",
    implementation_not_ready: "The implementation is not ready for this review.",
    review_not_current: "This review no longer matches the current implementation.",
    missing_execution_metadata: "The implementation has no recorded executor for independent review.",
    no_eligible_agent: "No available executor can continue this task. Refresh after registering one.",
    task_revision_conflict: "Task changed. Refresh and try again.",
    agent_revision_conflict: "Executor settings changed. Refresh and choose again.",
    agent_not_eligible: "The selected executor is no longer available for this task.",
    attempt_budget_exhausted: "The attempt budget is exhausted. Authorize one additional attempt to continue.",
    continuation_request_conflict: "This request ID was already used for a different continuation.",
    continuation_request_limit: "Continuation limit reached. Create a new task.",
    instruction_request_conflict: "This request ID was already used for a different instruction.",
    instruction_limit_reached: "Instruction limit reached. Create a new task.",
    invalid_continuation_request: "Invalid continuation request",
  };
  if (messages[error.code]) return [error.code === "invalid_continuation_request" ? 400 : 409, messages[error.code], error.code];
  if (error.status) return [error.status, "Invalid continuation request", "invalid_continuation_request"];
  if (/does not exist|identity does not match/i.test(error.message)) return [404, "Task not found", "task_not_found"];
  if (/required|invalid|must|too long|unsupported/i.test(error.message)) return [400, "Invalid continuation request", "invalid_continuation_request"];
  return [409, "Unable to continue this task. Refresh and inspect its state.", "continuation_failed"];
}

function taskCreationError(error) {
  if (error?.status) return [error.status, "Invalid task request", "invalid_task_request"];
  if (error?.code === "terminal_not_found") return [404, "CLI window not found.", "terminal_not_found"];
  if (error?.code === "terminal_agent_unavailable") return [409, "The selected CLI window is not connected to this project yet.", "terminal_agent_unavailable"];
  if (error?.code === "terminal_not_ready") return [409, "The selected CLI window is not ready. Show or reopen it before dispatching.", "terminal_not_ready"];
  if (error?.code === "terminal_selection_conflict") return [400, "Choose a different review CLI window.", "terminal_selection_conflict"];
  if (error?.code === "task_request_conflict") return [409, "This request ID was already used for a different task.", "task_request_conflict"];
  if (error?.code === "task_confirmation_unavailable") return [409, "This older task cannot confirm the original request. Check the existing task before sending new work.", "task_confirmation_unavailable"];
  if (/already exists/i.test(error?.message ?? "")) return [409, "This request ID was already used for a different task.", "task_request_conflict"];
  if (/does not exist|identity does not match/i.test(error?.message ?? "")) return [404, "Task not found", "task_not_found"];
  if (/required|invalid|must|too long|unsupported|workspace|directory/i.test(error?.message ?? "")) return [400, "Invalid task request", "invalid_task_request"];
  if (/not registered/i.test(error?.message ?? "")) return [409, "The selected CLI window is not connected to this project yet.", "terminal_agent_unavailable"];
  return [503, "Unable to confirm this task. Retry the same request.", "task_creation_failed"];
}

const panelRequestId = (requestId) => `panel-${createHash("sha256").update(requestId).digest("hex").slice(0, 48)}`;

function taskRequestMatches(task, input, targetAgentId, title, cwd) {
  return task?.title === title && task?.goal === input.goal && (task?.cwd === cwd || task?.sourceCwd === cwd) && task?.targetAgentId === targetAgentId;
}

async function taskCreationResponse(result, duplicate = false) {
  if (result.review) {
    return {
      workflowId: result.workflowId,
      task: await projectTask(result.implementation, true),
      review: await projectTask(result.review, true),
      duplicate,
    };
  }
  return { workflowId: result.task.workflowId, task: await projectTask(result.task, true), review: null, duplicate };
}

async function dashboardProjects(root, defaultProject, terminals) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const candidates = entries.filter((entry) => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)).map((entry) => entry.name);
  const names = (await Promise.all(candidates.map(async (name) => {
    const stored = await Promise.all(["workflow-state.json", "packets", "tasks"].map((entry) => stat(path.join(root, name, entry))
      .then(() => true, (error) => error.code === "ENOENT" ? false : Promise.reject(error))));
    return stored.some(Boolean) ? name : null;
  }))).filter(Boolean);
  // The web page reads CLI cards separately. Discover their project names
  // without waiting for native conversation metadata to fill those cards.
  const terminalProjects = terminals ? terminals.map((terminal) => terminal.project)
    : (await readdir(path.join(root, ".runtime", "terminals"), { withFileTypes: true })
      .catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)))
      .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)).map(entry => entry.name);
  return [...new Set([defaultProject, ...terminalProjects, ...names])].sort();
}

async function terminalReadGeneration(root, project) {
  const directories = async folder => (await readdir(folder, { withFileTypes: true }).catch(error => error.code === "ENOENT" ? [] : Promise.reject(error)))
    .filter(entry => entry.isDirectory() && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(entry.name)).map(entry => entry.name);
  const [registry, names] = await Promise.all([scanTerminalRegistry(root, project), project === null ? directories(root) : [project]]);
  const projects = [...new Set([...names, ...registry.map(entry => entry.project)])].sort();
  const workflows = await Promise.all(projects.map(async name => {
    const file = path.join(root, name, "workflow-state.json");
    const value = await stat(file, { bigint: true }).catch(error => error.code === "ENOENT" ? null : Promise.reject(error));
    return [name, value && [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String)];
  }));
  return { generation: JSON.stringify([registry, workflows]), registry };
}

// Window discovery and related-work labels need metadata, not task histories.
// Clone only this small view so overlapping display readers remain independent.
function windowTaskMetadata(task) {
  const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
  return structuredClone({
    ...pick(task, ["id", "project", "title", "status", "kind", "parentTaskId", "reviewTaskId", "revision", "cwd",
      "priority", "createdAt", "updatedAt", "targetAgentId", "assignedAgentId"]),
    needsInput: Boolean(task.needsInput),
    execution: task.execution && pick(task.execution, ["agentId", "agentType", "runtime", "startedAt", "model", "modelSource", "channel", "settings"]),
    run: task.run && pick(task.run, ["workerRole", "workerPid", "runnerPid", "workerRecordedAt", "startedAt"]),
    progress: task.progress && pick(task.progress, ["updatedAt", "reportedModel"]),
  });
}

// Each list can use a richer projection of the same generation. Full reads
// always go to the store and only share their raw snapshot while in flight.
const workflowView = { windows: 1, records: 2, summary: 3 };

function geminiUnreadCounts(snapshot) {
  const counts = new Map();
  for (const agent of snapshot.agents) {
    if (isGeminiWebRegistration(agent)) counts.set(`${agent.project}:${agent.agentId}`, 0);
  }
  if (!counts.size) return counts;
  const current = currentNoticeFilter(snapshot);
  for (const message of snapshot.messages ?? []) {
    if (message?.status !== "unread" || message.targetSessionId) continue;
    const key = `${message.project}:${message.toAgentId}`;
    if (counts.has(key) && current(message)) counts.set(key, counts.get(key) + 1);
  }
  return counts;
}

function windowWorkflowSnapshot(snapshot, view, range = null) {
  // The shared reader clones this selected view once at its caller boundary.
  // Direct reads already own their snapshot; neither needs a second clone here.
  const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value[key]]));
  const withRecords = view >= workflowView.records;
  const fullSummary = view === workflowView.summary;
  const taskKeys = [...(fullSummary ? summaryTaskFields : windowTaskFields), "priority"];
  if (withRecords && !fullSummary) taskKeys.push("summary");
  const includeReports = withRecords && !range;
  const retiredPackets = includeReports ? retiredWorkIds(snapshot, "packetIds") : null;
  const reportRows = includeReports ? (snapshot.packets ?? []).filter(packet => !retiredPackets.has(packet.id)) : null;
  const recent = range ? selectRecentWork(snapshot, range) : null;
  return {
    ...(recent ? { recentHasMore: recent.hasMore } : {}),
    agents: snapshot.agents,
    geminiUnread: geminiUnreadCounts(snapshot),
    // Retain only question identities so a later recent view can keep unresolved
    // work without rereading message bodies or the full workflow history.
    messages: (snapshot.messages ?? []).filter(message => message.kind === "question" && message.status === "unread")
      .map(message => ({ kind: "question", status: "unread", taskId: message.taskId })),
    cliChannelSettings: selectCliChannelSettings(snapshot),
    tasks: (recent?.tasks ?? snapshot.tasks.filter(Boolean)).map(task => ({
      ...pick(task, taskKeys),
      ...(task.externalResult ? { externalResult: task.externalResult } : {}),
      ...(view === workflowView.records && !task.summary && task.status !== "in_progress" && task.nextAction ? { nextAction: task.nextAction } : {}),
      needsInput: task.needsInput && typeof task.needsInput === "object" ? {} : task.needsInput,
      execution: task.execution && pick(task.execution, ["agentId", "agentType", "runtime", "model", "modelSource",
        "attempt", "startedAt", "outputEnabled", "channel", "settings"]),
      run: task.run && pick(task.run, ["terminalId", "runId", "runnerPid", "workerPid", "workerRole",
        "runnerRecordedAt", "workerRecordedAt", "startedAt"]),
      progress: task.progress && pick(task.progress, ["schemaVersion", "startedAt", "updatedAt", "stage",
        "assistantMessages", "toolCalls", "resultSeen", "reportedModel"]),
      instructions: taskInstructionRows(task).map(item => ({ status: item.status })),
    })),
    workDeletions: includeReports ? [...selectPendingWorkDeletions(snapshot), { packetIds: [...retiredPackets] }]
      : selectPendingWorkDeletions(snapshot),
    ...(includeReports ? { completeReportSet: !fullSummary || reportRows.length <= 100, packets: reportRows
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, fullSummary ? 100 : undefined).map(packet => ({
        ...pick(packet, ["id", "project", "kind", "title", "sender", "createdAt"]),
        body: packet.body.slice(0, 240), metadata: fullSummary ? packetIdentity(packet) : recordPacketIdentity(packet),
      })) } : {}),
  };
}

function reviewParentLookup(tasks) {
  const byTask = new Map(), byReview = new Map();
  for (const [position, task] of tasks.entries()) {
    if (task.kind === "review") continue;
    if (!byTask.has(task.id)) byTask.set(task.id, position);
    if (task.reviewTaskId != null && !byReview.has(task.reviewTaskId)) byReview.set(task.reviewTaskId, position);
  }
  // Older links can disagree. Both directions compete in the original list order.
  return review => tasks[Math.min(byTask.get(review.parentTaskId) ?? Infinity, byReview.get(review.id) ?? Infinity)];
}

async function readRelatedWork(root, windows, readTasks) {
  const projects = new Map();
  for (const { project, agentId } of windows) {
    if (!agentId) continue;
    if (!projects.has(project)) projects.set(project, new Map());
    const agents = projects.get(project);
    if (!agents.has(agentId)) agents.set(agentId, new Map());
  }
  await Promise.all([...projects].map(async ([project, agents]) => {
    const tasks = (await readTasks(root, project)).filter(task => task.project === project);
    const parentOf = reviewParentLookup(tasks);
    for (const task of tasks) {
      for (const id of new Set([task.targetAgentId, task.assignedAgentId, task.execution?.agentId])) {
        const work = agents.get(id);
        if (!work) continue;
        const primary = task.kind === "review" ? parentOf(task) ?? task : task;
        const updatedAt = [primary.updatedAt, task.updatedAt, work.get(primary.id)?.updatedAt].filter(Boolean).sort().at(-1);
        work.set(primary.id, { ...fields(primary, ["id", "project", "title", "status"]), updatedAt });
      }
    }
    for (const [id, work] of agents) {
      agents.set(id, [...work.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)));
    }
  }));
  return row => projects.get(row.project)?.get(row.agentId) ?? [];
}

export function createDashboard({ root, project: defaultProject, readOnly = false, geminiOnly = false, listChannels = listCliChannels, terminalService = defaultTerminalService, conversationService = defaultConversationService, desktopWakeService = defaultDesktopWakeService, recoveryService = { list: listRecoverySessions, configure: configureRecoverySessions }, diagnosticsService = defaultDiagnosticsService, routeService = defaultRouteService, scheduleService = defaultScheduleService, pickDirectory = createDirectoryPicker(), updateRepository = process.env.KELIVO_BRIDGE_UPDATE_REPOSITORY, updateService = createUpdateService({ repository: updateRepository }), portable = null }) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(defaultProject))
    throw new Error("Invalid project");
  const controlToken = randomBytes(32).toString("hex");
  const gemini = createGeminiLink(root);
  const sessionPanelId = randomBytes(16).toString("hex");
  let sessionPanelReady = false, sessionPanelStart;
  const prepareSessionPanel = async () => {
    if (sessionPanelReady) return;
    const { publishSessionPanel } = await import("./session-reader.mjs");
    await publishSessionPanel(root, server.address().port, sessionPanelId);
    sessionPanelReady = true;
  };
  const terminalRequestScope = createHash("sha256").update(JSON.stringify([path.resolve(root), defaultProject])).digest("hex");
  let activeControls = 0;
  let activeWorkflowControls = 0;
  let terminalReadEpoch = 0;
  let workflowReadEpoch = 0;
  const terminalReads = new Map();
  const terminalGenerationReads = new Map();
  const windowWorkflows = new Map();
  const channelCatalogReads = new Map();
  const desktopControlDeps = () => wakeMonitor?.connectApp ? { connectApp: wakeMonitor.connectApp } : {};
  const readLegacyPacket = createPacketSummaryReader();
  const displayProcesses = createDisplayProcessQuery();
  let readDisplayProcessStarts = createDisplayProcessStartReader(displayProcesses.read);
  let observeDisplayExecutions = createDisplayExecutionObserver({ readProcessStartTimes: readDisplayProcessStarts });
  let readDisplayActivity = createTerminalActivityDisplayReader();
  let observeDisplayTerminal = createTerminalDisplayObserver();
  const invalidateTerminalReads = (workflow = true, keepSettled = false) => {
    terminalReadEpoch++; terminalReads.clear(); terminalGenerationReads.clear(); channelCatalogReads.clear();
    readDisplayActivity = createTerminalActivityDisplayReader();
    observeDisplayTerminal = createTerminalDisplayObserver();
    readDisplayProcessStarts = createDisplayProcessStartReader(displayProcesses.read);
    observeDisplayExecutions = createDisplayExecutionObserver({ readProcessStartTimes: readDisplayProcessStarts });
    if (workflow) { workflowReadEpoch++; windowWorkflows.clear(); invalidateWorkflowProjections(root, { keepSettled }); }
  };
  const readDisplayChannels = async (options = {}) => {
    // Menu and guard discovery often overlap. Share only their public catalog
    // while it is being read; controls and later reads still resolve afresh.
    if (activeControls || Object.keys(options).some(key => key !== "agentType" && options[key] !== undefined))
      return listChannels(options);
    const key = options.agentType;
    let pending = channelCatalogReads.get(key);
    if (!pending) {
      pending = Promise.resolve().then(() => listChannels(options)).finally(() => {
        if (channelCatalogReads.get(key) === pending) channelCatalogReads.delete(key);
      });
      channelCatalogReads.set(key, pending);
    }
    return structuredClone(await pending);
  };
  const readDisplayWorkflow = async (taskRoot, project, view = 0, range = null) => {
    const read = () => readWorkflowSnapshot(taskRoot, project);
    const fresh = () => read().then(snapshot => view ? windowWorkflowSnapshot(snapshot, view, range) : snapshot);
    // The home range, worker discovery and channel menus need the same small
    // metadata. Select the current range from that base instead of caching and
    // decoding a separate workflow for every range or panel preference revision.
    const cacheRange = view === workflowView.windows ? null : range;
    const present = value => {
      if (view !== workflowView.windows || !range) return value;
      const recent = selectRecentWork(value, range);
      return { ...value, tasks: recent.tasks, recentHasMore: recent.hasMore };
    };
    if (activeWorkflowControls) return fresh();
    const epoch = workflowReadEpoch;
    const file = path.join(taskRoot, project, "workflow-state.json");
    const signature = async () => {
      const details = await stat(file, { bigint: true }).catch(() => null);
      return details?.isFile() ? [details.dev, details.ino, details.size, details.mtimeNs, details.ctimeNs].map(String).join(":") : null;
    };
    // Only work use-times affect recent membership. Window order, archives and
    // unrelated projects can change the panel revision without changing it.
    const recentUses = cacheRange ? Object.entries(cacheRange.items ?? {})
      .filter(([key, item]) => key.startsWith(`task:${project}:`) && Number.isFinite(Date.parse(item?.lastUsedAt)))
      .map(([key, item]) => [key, Date.parse(item.lastUsedAt)]).sort(([a], [b]) => a.localeCompare(b)) : null;
    const rangeKey = cacheRange ? [cacheRange.cutoff, cacheRange.limit,
      createHash("sha256").update(JSON.stringify(recentUses)).digest("hex")] : null;
    const key = JSON.stringify([path.resolve(file), rangeKey]), generation = await signature();
    if (!generation || activeWorkflowControls || epoch !== workflowReadEpoch) {
      windowWorkflows.delete(key);
      return fresh();
    }
    const cached = windowWorkflows.get(key);
    // Windows can reuse either record shape. Legacy summaries cap their report
    // set, so they cannot satisfy an all-history search even with richer fields.
    if (view && cached?.epoch === epoch && cached.generation === generation && (cached.view === view || view === workflowView.windows
      || cached.view === workflowView.summary && view === workflowView.records && cached.value.completeReportSet)) {
      // These views are read only in the dashboard. Window service callers
      // receive their own windowTaskMetadata copies at the boundary below.
      return present(cached.value);
    }
    if (cached?.generation !== generation) windowWorkflows.delete(key);
    // Share the pending decode with background discovery as well as other
    // panel requests. Each caller gets only its own projection, not a copy of
    // all historical bodies. The small completed cache still checks the file.
    let readGeneration;
    const value = await readWorkflowProjection(taskRoot, project, (snapshot, actualGeneration) => {
      readGeneration = actualGeneration;
      return view ? windowWorkflowSnapshot(snapshot, view, cacheRange) : snapshot;
    }, { generation, readOnlySelection: true, metadataOnly: view === workflowView.records && !cacheRange ? "records"
      : view === workflowView.windows || view === workflowView.records && Boolean(cacheRange) });
    if (view && readGeneration && await signature() === readGeneration && !activeWorkflowControls && epoch === workflowReadEpoch) {
      const current = windowWorkflows.get(key);
      if (current?.epoch !== epoch || current.generation !== readGeneration || current.view !== view && view !== workflowView.windows)
        windowWorkflows.set(key, { epoch, generation: readGeneration, view, value });
      if (windowWorkflows.size > 32) windowWorkflows.delete(windowWorkflows.keys().next().value);
    }
    return present(value);
  };
  const readWindowTasks = (taskRoot, name) => readDisplayWorkflow(taskRoot, name, workflowView.windows).then(snapshot => selectTasks(snapshot.tasks));
  const readTerminalGeneration = (project, key) => {
    const read = async () => terminalService.readGeneration
      ? { generation: await terminalService.readGeneration(root, project) } : terminalReadGeneration(root, project);
    // Only the initiating display may use the scan's file identities. Later views
    // can share the comparison key, but must discover their own current records.
    const pending = terminalGenerationReads.get(project);
    if (terminalReads.has(key) || pending?.key === key) return read();
    if (pending) return pending.promise.then(({ generation }) => ({ generation }));
    const entry = { key };
    entry.promise = read().finally(() => {
      if (terminalGenerationReads.get(project) === entry) terminalGenerationReads.delete(project);
    });
    terminalGenerationReads.set(project, entry);
    return entry.promise;
  };
  const readTerminals = async (project, client = "all", limit = null, projection = "full") => {
    // Only overlapping display reads may share work. Controls and their fresh
    // prechecks always call the original service directly.
    const read = async displayRegistry => {
      // Worker discovery and the window's related-work projection use the same
      // task observation. Keep it inside this display read, never a control.
      const tasks = new Map();
      const projectTasks = (taskRoot, name) => {
        const key = JSON.stringify([path.resolve(taskRoot), name]);
        if (!tasks.has(key)) tasks.set(key, { rows: readWindowTasks(taskRoot, name) });
        return tasks.get(key);
      };
      const discoveryTasks = (taskRoot, name) => {
        const entry = projectTasks(taskRoot, name);
        return entry.metadata ??= entry.rows.then(rows => rows.map(windowTaskMetadata));
      };
      const windows = await terminalService.list(root, project, { listTasks: discoveryTasks,
        ...(!activeControls ? { displayRegistry, readActivity: readDisplayActivity, observeDisplayTerminal, readProcessStartTimes: readDisplayProcessStarts } : {}) },
        { client, limit, ...(projection !== "full" ? { projection } : {}) });
      return { ...windows, readTasks: (taskRoot, name) => projectTasks(taskRoot, name).rows };
    };
    if (activeControls || client === "desktop") return read();
    const epoch = terminalReadEpoch;
    const key = JSON.stringify([project, client, limit, projection]);
    let scan;
    try { scan = await readTerminalGeneration(project, key); }
    catch { return read(); }
    if (activeControls || epoch !== terminalReadEpoch) return read();
    const { generation, registry } = scan;
    const existing = terminalReads.get(key);
    if (existing?.generation === generation && existing.epoch === epoch) return existing.promise;
    const entry = { generation, epoch };
    entry.promise = Promise.resolve().then(() => read(registry)).finally(() => {
      if (terminalReads.get(key) === entry) terminalReads.delete(key);
    });
    terminalReads.set(key, entry);
    return entry.promise;
  };
  const updateStatus = async () => ({
    readOnly, ...updateService.getStatus(), releaseId: portable?.health?.releaseId ?? null,
    ...(!readOnly && portable?.geminiExtension ? { geminiExtension: true } : {}),
    installation: portable ? await portable.installer.getStatus() : { supported: false, phase: "source_checkout", canInstall: false },
  });
  const server = createServer(async (request, response) => {
    const port = server.address().port;
    const origin = `http://127.0.0.1:${port}`;
    const permittedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const permittedOrigins = new Set([origin, `http://localhost:${port}`]);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const send = (status, data, type = "application/json; charset=utf-8") => {
      response.writeHead(status, { "Content-Type": type });
      response.end(
        request.method === "HEAD"
          ? undefined
          : type.startsWith("application/json")
            ? JSON.stringify(data)
            : data,
      );
    };
    // Only this narrow extension endpoint accepts a cross-origin request.
    // It cannot use the panel token or call the panel's control routes.
    if (request.url === "/api/gemini/link" && request.method === "POST" &&
        request.headers.host === "127.0.0.1:" + port &&
        /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? "")) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      if (readOnly || portable?.restarting) return send(403, { error: "unavailable" });
      try {
        const input = await readBody(request, 32768);
        const result = await gemini.call(request.headers.origin.slice("chrome-extension://".length), input);
        return send(200, result);
      } catch (error) {
        return send(error.status ?? 409, { error: "gemini_link_unavailable" });
      }
    }
    if (
      !permittedHosts.has(request.headers.host) ||
      (request.headers.origin &&
        !permittedOrigins.has(request.headers.origin)) ||
      request.headers["sec-fetch-site"] === "cross-site"
    )
      return send(403, { error: "Local access only" });
    let url;
    try { url = new URL(request.url, origin); }
    catch { return send(400, { error: "Invalid request URL" }); }
    const control = request.method === "POST";
    // Run alongside an older installation without taking over its control routes or monitors.
    if (geminiOnly) {
      if (url.pathname === "/") url.pathname = "/gemini";
      const allowed = control ? url.pathname === "/api/gemini/approve"
        : ["GET", "HEAD"].includes(request.method) && ["/api/session", "/api/gemini/projects", "/gemini", "/gemini.css",
          "/gemini.js", "/icon-small.svg", "/lunar-fonts.css", "/lunar-ui.woff2", "/lunar-serif.woff2",
          "/lunar-serif-sc.woff2", "/lunar-moon-light.png", "/lunar-moon-dark.png"].includes(url.pathname);
      if (!allowed) return send(404, { error: "Not found" });
    }
    const handoffConfig = control && /^\/api\/terminals\/([0-9a-f-]{36})$/i.exec(url.pathname);
    const terminalAction = handoffConfig ? [null, handoffConfig[1], "configure"] : control ? /^\/api\/terminals\/([a-z0-9][a-z0-9._-]{0,95})\/(open|adopt-session|configure|native-contact|session|desktop|takeover|models)$/i.exec(url.pathname) : null;
    // These preferences write their own files. Desktop guard actions retain
    // fresh registration/native checks; a heartbeat still changes the verified
    // workflow generation. Do not discard unchanged task history for each save.
    // Reading the selected session requires local authorization but changes no dashboard state.
    const handoffCheck = /^\/api\/terminals\/([0-9a-f-]{36})\/handoff-check$/i.exec(url.pathname);
    const mutation = control && !handoffCheck;
    const workflowControl = mutation && !["/api/panel-state", "/api/recovery-policy", "/api/desktop-recovery", "/api/session-access", "/api/portable/gemini"].includes(url.pathname);
    // A window settings save changes its card. A live channel switch also
    // updates the agent registration, so invalidate workflow reads before that write.
    let keepSettled = terminalAction?.[2] === "configure";
    if (mutation) {
      activeControls++;
      if (workflowControl) activeWorkflowControls++;
      invalidateTerminalReads(workflowControl, keepSettled);
    }
    try {
      if (request.method === "POST" && portable?.restarting) return send(503, { error: "The panel is restarting for an update. Please wait.", errorCode: "update_restarting" });
      const projectRoutes = ["/api/snapshot", "/api/task", "/api/packet", "/api/handoff", "/api/terminal", "/api/tasks", "/api/instructions", "/api/continue", "/api/pause-claim", "/api/desktop-wake", "/api/desktop-recovery", "/api/desktop-archive", "/api/recovery-sessions", "/api/channel-diagnostics/desktop", "/api/work/delete-preview", "/api/work/delete", "/api/schedules", "/api/schedule", "/api/schedules/cancel"];
      const project = projectRoutes.includes(url.pathname) ? url.searchParams.get("project") ?? defaultProject : defaultProject;
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(project)) return send(400, { error: "Invalid project" });
      const controlInput = async (keys, maximumBytes) => {
        if (readOnly) throw Object.assign(new Error("Dashboard is read only"), { status: 403 });
        const token = request.headers["x-bridge-token"];
        if (request.headers.origin !== "http://" + request.headers.host || typeof token !== "string" ||
          !/^[0-9a-f]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(controlToken)))
          throw Object.assign(new Error("Refresh the dashboard before using local controls."), { status: 403 });
        if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? ""))
          throw Object.assign(new Error("JSON request required"), { status: 415 });
        const input = await readBody(request, maximumBytes);
        if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some((key) => !keys.includes(key)))
          throw Object.assign(new Error("Invalid local control request"), { status: 400 });
        return input;
      };
      if (url.pathname === "/api/gemini/approve" && control) {
        try {
          const input = await controlInput(["project", "extension", "challenge"], 1024);
          if (!(await dashboardProjects(root, defaultProject)).includes(input.project))
            return send(400, { error: "Invalid project" });
          return send(200, gemini.approve(input));
        } catch (error) { return send(error.status ?? 500, { error: "gemini_approval_unavailable" }); }
      }
      if (url.pathname === "/api/gemini/sessions/disconnect" && control) {
        try {
          const input = await controlInput(["project", "agentId", "revision"], 512);
          if (typeof input.project !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.project)
            || !Number.isSafeInteger(input.revision) || input.revision < 1
            || typeof input.agentId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.agentId))
            return send(400, { error: "Invalid Gemini session target" });
          return send(200, await gemini.disconnectSession(input));
        } catch (error) {
          if (error.status === 404) return send(404, { error: "Gemini session not found" });
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          return send(error.status ?? 409, { error: "Unable to disconnect Gemini Web session.", errorCode: "gemini_disconnect_unavailable" });
        }
      }
      const channelSettings = async (settings) => {
        let partial = false;
        const catalog = Promise.resolve().then(() => readDisplayChannels({})).catch(error => {
          if (error.code !== "channel_catalog_unavailable") throw error;
          partial = true;
          return readDisplayChannels({ agentType: "antigravity" });
        });
        const [saved, queueAvailable, channels, policy] = await Promise.all([settings, codexQueueAvailable(), catalog, readRecoveryPolicy(root)]);
        return {
          readOnly, revision: saved.revision,
          selections: { codex: saved.selections.codex ?? null, claude: saved.selections.claude ?? null, antigravity: saved.selections.antigravity ?? null },
          codexQueueAvailable: queueAvailable, partial,
          channels: channels.map(channel => ({ ...channelIdentity(channel), isCurrent: channel.isCurrent === true,
            ...(channel.source ? { source: channel.source, available: channel.available } : {}) })),
          fallbackChannelKeys: policy.fallbackChannelKeys ?? [],
        };
      };
      if (["/api/antigravity-app", "/api/antigravity-app/disconnect", "/api/antigravity-app/configure", "/api/antigravity-app/settings", "/api/antigravity-app/chat", "/api/antigravity-app/diagnostics"].includes(url.pathname)) {
        try {
          const appControlDeps = portable?.ensureAppService ? { onEnableSidecar: portable.ensureAppService } : {};
          if (request.method === "GET" && url.pathname === "/api/antigravity-app/diagnostics") {
            if ([...url.searchParams.keys()].some(key => !["project", "conversationId"].includes(key)))
              return send(400, { error: "Invalid App diagnostic target" });
            return send(200, await getAntigravityAppDiagnostics(root, {
              project: url.searchParams.get("project"), conversationId: url.searchParams.get("conversationId"),
            }));
          }
          if (request.method === "GET" && url.pathname === "/api/antigravity-app") {
            const ownProject = url.searchParams.get("project");
            const [connections, appSettings, service] = await Promise.all([
              listAntigravityAppConnections(root, { project: ownProject, includeUsage: true }),
              readAntigravityAppSettings(root),
              getAntigravityAppServiceStatus(root),
            ]);
            const visible = connections.filter(row => !["archived", "deleted"].includes(row.lifecycle?.state));
            const connectedIds = connections.filter(row => row.enabled).map(row => row.conversationId);
            const [relatedWork, recentChats] = await Promise.all([
              readRelatedWork(root, visible, readWindowTasks),
              ownProject ? [] : listAntigravityAppRecentChats(root, { includeUsage: true, connectedIds }),
            ]);
            const quote = value => "'" + value.replaceAll("'", "''") + "'";
            const command = `& ${quote(process.execPath)} ${quote(path.resolve(directory, "../scripts/connect-antigravity-app.mjs"))} connect --root ${quote(root)} --project ${quote(ownProject ?? defaultProject)}`;
            return send(200, {
              readOnly,
              connectCommand: command,
              appSettings,
              serviceOnline: service.recent,
              connections: visible.map(row => ({ ...row, title: clean(row.title), relatedWork: relatedWork(row) })),
              recentChats: recentChats.map(row => ({ ...row, title: clean(row.title) })),
            });
          }
          if (request.method === "POST" && url.pathname === "/api/antigravity-app/disconnect") {
            const input = await controlInput(["project", "conversationId", "expectedRevision"]);
            return send(200, await disconnectAntigravityApp(root, input));
          }
          if (request.method === "POST" && url.pathname === "/api/antigravity-app/configure") {
            const input = await controlInput(["project", "conversationId", "expectedRevision", "autoReceive", "autoWake", "recover", "skipUnread", "autoCompactSource", "autoCompactTokens", "compactNow", "settingsSource", "intervalSeconds", "maxMinutes", "errorRules"], 16384);
            return send(200, await configureAntigravityApp(root, input));
          }
          if (request.method === "POST" && url.pathname === "/api/antigravity-app/settings") {
            const input = await controlInput(["expectedRevision", "autoCompactTokens", "autoCompactAllRecent"]);
            return send(200, await configureAntigravityAppSettings(root, input, appControlDeps));
          }
          if (request.method === "POST" && url.pathname === "/api/antigravity-app/chat") {
            const input = await controlInput(["conversationId", "expectedRevision", "autoCompactSource", "autoCompactTokens", "compactNow"]);
            return send(200, await configureAntigravityAppChat(root, input, appControlDeps));
          }
          return send(405, { error: "Method not allowed" });
        } catch (error) {
          return send(error.status ?? (error.code === "invalid_antigravity_connection" ? 400 : 409), {
            error: "Unable to read or change this App connection.", errorCode: error.code ?? "antigravity_connection_unavailable" });
        }
      }
      if (["/api/schedules", "/api/schedule", "/api/schedules/cancel"].includes(url.pathname)) {
        try {
          if (url.pathname === "/api/schedules" && request.method === "GET") return send(200, { schedules: await scheduleService.list(root, project) });
          if (url.pathname === "/api/schedule" && request.method === "GET")
            return send(200, await scheduleService.get(root, { project, scheduleId: url.searchParams.get("id") }));
          if (request.method === "POST" && url.pathname === "/api/schedules") {
            const input = await controlInput(["requestId", "title", "scheduledAt", "fromAgentId", "action"], 64000);
            return send(202, await scheduleService.create(root, { ...input, project }));
          }
          if (request.method === "POST" && url.pathname === "/api/schedules/cancel") {
            const input = await controlInput(["scheduleId", "expectedRevision"]);
            return send(200, await scheduleService.cancel(root, { ...input, project }));
          }
          return send(405, { error: "Method not allowed" });
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const code = /^(?:invalid_schedule_request|schedule_[a-z_]+)$/.test(error.code ?? "") ? error.code : "scheduled_send_unavailable";
          return send(code === "schedule_not_found" ? 404 : /conflict|already_dispatched/.test(code) ? 409 : code === "scheduled_send_unavailable" ? 503 : 400,
            { error: code, errorCode: code });
        }
      }
      if (url.pathname === "/api/portable/gemini") {
        if (!control) return send(405, { error: "Method not allowed" });
        try {
          const input = await controlInput(["action", "revision"], 256);
          if (!portable?.geminiExtension) return send(404, { error: "Not found" });
          if (url.search || !["status", "prepare", "rollback"].includes(input.action) ||
              (input.action === "status" ? "revision" in input : typeof input.revision !== "string" || !/^[a-f0-9]{64}$/.test(input.revision)))
            return send(400, { error: "Invalid local control request" });
          return send(200, await portable.geminiExtension(input));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["LOCK_BUSY", "release_changed", "gemini_folder_changed"].includes(error.code);
          return send(known ? 409 : 503, { error: "Extension unavailable", errorCode: known ? error.code : "extension_unavailable" });
        }
      }
      if (url.pathname === "/api/updates/check" && request.method === "POST") {
        try {
          await controlInput([]);
          await updateService.check();
          return send(200, await updateStatus());
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          return send(503, { error: "Unable to check for updates. Try again later." });
        }
      }
      if (url.pathname === "/api/updates/install" && request.method === "POST") {
        try {
          const input = await controlInput(["version"]);
          if (!portable) return send(409, { error: "Automatic installation requires the Windows portable package.", errorCode: "portable_only" });
          const installation = await portable.installer.install(input.version);
          return send(202, { ...await updateStatus(), installation });
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["work_in_progress", "controls_busy", "release_changed", "package_missing", "update_not_available", "LOCK_BUSY"].includes(error.code);
          const blocker = error.code === "work_in_progress" && error.blocker;
          const show = blocker && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(blocker.project ?? "")
            && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(blocker.taskId ?? "") && ["running", "unknown"].includes(blocker.state);
          return send(known ? 409 : 503, { error: "The update could not start. Refresh its status and try again.", errorCode: known ? error.code : "update_failed",
            ...(show ? { blocker: fields(blocker, ["project", "taskId", "state"]) } : {}) });
        }
      }
      if (url.pathname === "/api/portable/stop" && request.method === "POST") {
        try {
          await controlInput([]);
          if (!portable) return send(404, { error: "Portable installation unavailable" });
          send(202, { stopping: true });
          portable.stop();
          return;
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          return send(503, { error: "Unable to stop the portable panel." });
        }
      }
      if (["/api/work/delete-preview", "/api/work/delete"].includes(url.pathname)) {
        try {
          if (url.pathname === "/api/work/delete-preview" && request.method === "GET") {
            return send(200, await previewWorkDeletion(root, { project,
              target: { kind: url.searchParams.get("kind"), id: url.searchParams.get("id") } }));
          }
          if (url.pathname !== "/api/work/delete" || request.method !== "POST") return send(405, { error: "Method not allowed" });
          const input = await controlInput(["target", "requestId", "token", "confirmation"], 4096);
          if (input.confirmation !== "DELETE_WORK") return send(400, { error: "Confirm permanent deletion.", errorCode: "invalid_work_delete_request" });
          const result = await deleteWork(root, { project, ...input });
          return send(result.state === "deleted" ? 200 : 202, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["invalid_work_target", "invalid_work_delete_request", "work_not_found", "work_deleted",
            "work_delete_request_conflict", "work_delete_preview_changed", "work_delete_blocked",
            "work_identity_mismatch", "work_cleanup_identity_changed"].includes(error.code);
          return send(known ? error.status ?? 409 : 503, { error: "Unable to delete this work item. Refresh the preview and check its status.",
            errorCode: known ? error.code : "work_delete_unavailable" });
        }
      }
      if (url.pathname === "/api/panel-state" && request.method === "POST") {
        try {
          const input = await controlInput(["scope", "action", "key", "archived", "order", "usedAt", "days"], 524288);
          const result = await updatePanelState(root, input, { validateTarget: async (target, change) => {
            if (target.kind === "task") return getTask(root, target.project, target.id);
            if (target.kind === "packet") return getPacket(root, target.project, target.id);
            const windows = await terminalService.list(root, target.project);
            const terminal = windows.terminals.find((entry) => entry.id === target.id && entry.project === target.project);
            if (!terminal) throw Object.assign(new Error("CLI window not found."), { status: 404, code: "terminal_not_found" });
            if (change.action === "archive" && change.archived) {
              if (!["idle", "exited"].includes(terminal.observation?.state))
                throw Object.assign(new Error("Close this CLI window before archiving it."), { status: 409, code: "terminal_running" });
              if (terminal.agentType === "claude" && ["shared", "archived"].includes(terminal.session?.state))
                throw Object.assign(new Error("Use the shared conversation archive action for this window."), { status: 409, code: "shared_session_archive_required" });
            }
          } });
          return send(200, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["invalid_panel_request", "panel_state_unavailable", "terminal_not_found", "terminal_running", "shared_session_archive_required"].includes(error.code);
          return send(known ? error.status : 503, { error: known ? error.message : "Unable to save panel preferences. Refresh and retry.", errorCode: known ? error.code : "panel_state_unavailable" });
        }
      }
      if (url.pathname === "/api/guard-incidents" && request.method === "GET") {
        try { return send(200, await readGuardIncidents(root, {
          client: url.searchParams.get("client") || undefined, windowId: url.searchParams.get("windowId") || undefined })); }
        catch (error) { return send(error.code === "invalid_incident_identity" ? 400 : 503, { error: "Incident records unavailable." }); }
      }
      const desktopDiagnosticRoute = /^\/api\/channel-diagnostics\/desktop(?:\/([a-f0-9-]{36}))?$/.exec(url.pathname);
      if (desktopDiagnosticRoute && request.method === "POST") {
        try {
          const action = Boolean(desktopDiagnosticRoute[1]);
          const input = await controlInput(action ? ["action", "disconnected"]
            : ["channelId", "threadIds", "enabled", "replayCompatibility", "outboundRedaction", "expectedRevision", "requestId"], 16384);
          return send(200, await diagnosticsService[action ? "action" : "configure"](root,
            { ...input, project, ...(action ? { serviceId: desktopDiagnosticRoute[1] } : {}) }));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const codes = ["invalid_diagnostics_request", "revision_conflict", "request_conflict", "desktop_target_unavailable", "diagnostics_in_use", "diagnostics_not_configured",
            "diagnostics_window_limit", "diagnostics_start_failed", "diagnostics_channel_changed", "diagnostics_copy_conflict", "diagnostics_copy_active", "diagnostics_copy_unavailable", "channel_unavailable",
            "diagnostics_route_in_use", "diagnostics_route_unverified", "diagnostics_upstream_is_relay"];
          const code = codes.includes(error.code) ? error.code : "diagnostics_unavailable";
          return send(code === "invalid_diagnostics_request" ? 400 : 409, { error: "Unable to update channel diagnostics. Refresh and check the selected channel.", errorCode: code });
        }
      }
      // 渠道路由写入口：业务结果都是 200；只有格式不对、只读、令牌失效和意外错误不是 200。
      if (url.pathname === "/api/channel-routes" && request.method === "POST") {
        try {
          return send(200, await routeService.apply(root, await controlInput(["channelId", "intent", "expectedRouteRevision", "requestId"], 4096)));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message))
            return send(error.status, { error: error.message, ...(error.status === 400 ? { errorCode: "invalid_route_request" } : {}) });
          if (error.code === "invalid_route_request") return send(400, { error: "Invalid channel route request.", errorCode: "invalid_route_request" });
          return send(503, { error: "Channel routes are unavailable. Refresh and check the route revision.", errorCode: "channel_routes_unavailable" });
        }
      }
      if (url.pathname === "/api/recovery-policy") {
        try {
          if (request.method === "GET") return send(200, await getRecoveryPolicy(root, { listChannels: readDisplayChannels }));
          if (request.method === "POST") return send(200, await configureRecoveryPolicy(root,
            await controlInput(["expectedRevision", "defaults", "rules", "fallbackChannelKeys"], 65536), { listChannels }));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["invalid_recovery_policy", "recovery_policy_conflict", "recovery_channel_unavailable"].includes(error.code);
          return send(error.code === "invalid_recovery_policy" ? 400 : known ? 409 : 503,
            { error: "Unable to save recovery policy. Refresh and retry.", errorCode: known ? error.code : "recovery_policy_unavailable" });
        }
      }
      if (url.pathname === "/api/session-access") {
        try {
          await sessionPanelStart;
          if (request.method === "HEAD") {
            if (readOnly || portable?.restarting || !server.listening || !sessionPanelReady) return send(503);
            response.setHeader("X-CLI-Link-Session-Panel", sessionPanelId);
            return send(204);
          }
          const { readSessionAccessPolicy, configureSessionAccessPolicy, sharingActive } = await import("./session-reader.mjs");
          const settings = policy => ({ ...policy, readOnly, panelUnavailable: !readOnly && sharingActive(policy) && !sessionPanelReady });
          if (request.method === "GET") return send(200, settings(await readSessionAccessPolicy(root)));
          if (request.method === "POST") {
            const input = await controlInput(["expectedRevision", "enabled", "allowedClients", "allowedSessionIds", "allowSessionId", "revokeSessionId"], 16384);
            return send(200, settings(await configureSessionAccessPolicy(root, input, prepareSessionPanel)));
          }
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["invalid_session_access_policy", "session_access_conflict", "session_access_unavailable"].includes(error.code);
          return send(error.code === "invalid_session_access_policy" ? 400 : error.code === "session_access_conflict" ? 409 : 503,
            { error: "Unable to update cross-session read settings. Refresh and retry.", errorCode: known ? error.code : "session_access_unavailable" });
        }
      }
      if (url.pathname === "/api/recovery-sessions" && request.method === "POST") {
        try {
          const input = await controlInput(["sessionIds", "enabled", "expectedRevisions", "settingsSource", "intervalSeconds", "maxMinutes", "resumeGoal", "continueNow", "retryableErrors", "errorRules", "restartOnResourceMismatch"], 16384);
          return send(200, await recoveryService.configure(root, { ...input, project }, desktopControlDeps()));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const invalid = error.code === "invalid_recovery_request";
          return send(invalid ? 400 : 503, { error: "Unable to save recovery settings. Refresh and retry.", errorCode: invalid ? error.code : "recovery_configuration_failed" });
        }
      }
      if (["/api/desktop-wake", "/api/desktop-recovery", "/api/desktop-archive"].includes(url.pathname) && request.method === "POST") {
        try {
          const recovery = url.pathname === "/api/desktop-recovery";
          if (url.pathname === "/api/desktop-archive") {
            const input = await controlInput(["agentId", "threadId", "expectedRevision", "requestId", "archived", "confirmOnly"]);
            return send(200, await desktopWakeService.archive(root, { ...input, project }));
          }
          const input = await controlInput(["agentId", "enabled", "expectedRevision", ...(recovery ? ["settingsSource", "intervalSeconds", "maxMinutes", "resumeGoal", "continueNow", "retryableErrors", "errorRules"] : ["skipUnread"])], 16384);
          return send(200, await desktopWakeService[recovery ? "configureRecovery" : "configure"](root, { ...input, project }, desktopControlDeps()));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            invalid_desktop_wake_request: "Invalid wakeup request.",
            invalid_desktop_recovery_request: "Invalid retry settings. Use 2–3600 seconds and 0–120 minutes (0 means no time limit).",
            desktop_recovery_already_bound: "This Desktop task already has retry controls in another connection. Use that connection.",
            desktop_connection_required: "Connect wakeup from this Codex Desktop task first.",
            desktop_wake_revision_conflict: "Wakeup settings changed. Refresh before saving.",
            desktop_agent_required: "Select a registered Codex Desktop task.",
            desktop_target_unavailable: "The Codex Desktop task is unavailable.",
            desktop_target_mismatch: "This connection belongs to another Codex Desktop task.",
            invalid_desktop_archive_request: "Invalid Desktop archive request.",
            desktop_archive_busy: "Wait for this Desktop chat to finish and resolve pending actions before archiving it.",
            desktop_archive_unsupported: "This Codex Desktop version does not expose chat archiving.",
            desktop_archive_unconfirmed: "The Desktop archive result is unconfirmed. Refresh its state before retrying.",
            desktop_archive_receipt_missing: "The original archive request is not recorded yet. Check again later.",
            LOCK_BUSY: "This Desktop chat is handling another action. Refresh and try again.",
          };
          const known = Object.hasOwn(messages, error.code);
          return send(["invalid_desktop_wake_request", "invalid_desktop_recovery_request", "invalid_desktop_archive_request"].includes(error.code) ? 400
            : error.code === "desktop_archive_unconfirmed" ? 503 : known ? 409 : 503,
            { error: messages[error.code] ?? "Reconnect wakeup from Codex Desktop.", errorCode: known ? error.code : "desktop_connection_unavailable" });
        }
      }
      if (url.pathname === "/api/cli-channels" && request.method === "POST") {
        try {
          const input = await controlInput(["agentType", "channelId", "expectedRevision", "requestId"]);
          if (!["codex", "claude", "antigravity"].includes(input.agentType) || (input.channelId !== null && typeof input.channelId !== "string") ||
            !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
            typeof input.requestId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.requestId))
            return send(400, { error: "Invalid channel request", errorCode: "invalid_channel_request" });
          const result = await setCliChannel(root, { ...input, project }, { listCliChannels: listChannels });
          return send(result.duplicate ? 200 : 202, {
            readOnly, revision: result.revision, selections: result.selections, duplicate: result.duplicate,
          });
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            channel_revision_conflict: "Channel settings changed. Refresh before saving.",
            channel_request_conflict: "This request ID was already used for different channel settings.",
            channel_not_found: "This channel is no longer available. Refresh channels.",
            channel_catalog_unavailable: "CLI channels are unavailable. Check CC Switch or the local Magpie gateway and refresh.",
            invalid_channel_request: "Invalid channel request",
          };
          const code = Object.hasOwn(messages, error.code) ? error.code : "channel_update_failed";
          return send(["channel_catalog_unavailable", "channel_update_failed"].includes(code) ? 503 : ["invalid_channel_request", "channel_not_found"].includes(code) ? 400 : 409, { error: messages[code] || "Unable to update the CLI channel.", errorCode: code });
        }
      }
      if (url.pathname === "/api/directories/pick" && request.method === "POST") {
        const controller = new AbortController();
        const disconnected = () => controller.abort();
        try {
          const input = await controlInput(["initialPath", "language"]);
          if ((input.initialPath !== undefined && (typeof input.initialPath !== "string" || input.initialPath.length > 500 || /[\0\r\n]/.test(input.initialPath))) ||
            (input.language !== undefined && !["zh", "en"].includes(input.language)))
            return send(400, { error: "Invalid folder selection request", errorCode: "invalid_directory_request" });
          response.once("close", disconnected);
          if (response.destroyed) controller.abort();
          const result = await pickDirectory({ ...input, signal: controller.signal });
          if (!response.destroyed) return send(200, { cancelled: result.cancelled, path: result.path });
        } catch (error) {
          if (response.destroyed) return;
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            directory_picker_busy: "A folder dialog is already open. Finish or cancel it first.",
            directory_picker_unavailable: "Folder selection is available on Windows. You can enter the path manually.",
            directory_picker_timeout: "Folder selection timed out. Choose again or enter the path manually.",
          };
          const code = Object.hasOwn(messages, error.code) ? error.code : "directory_picker_failed";
          return send(code === "directory_picker_busy" ? 409 : 503, {
            error: messages[code] || "Unable to open the folder dialog. You can enter the path manually.", errorCode: code,
          });
        } finally {
          response.off("close", disconnected);
        }
        return;
      }
      const approvalAction = /^\/api\/terminals\/([0-9a-f-]{36})\/approval$/i.exec(url.pathname);
      if (approvalAction && ["GET", "POST"].includes(request.method)) {
        try {
          const keys = ["project", "runId", "sessionId", "approvalId"];
          const input = request.method === "POST" ? await controlInput([...keys, "requestId", "choice"])
            : Object.fromEntries(keys.map(key => [key, url.searchParams.get(key)]));
          const result = await (request.method === "POST" ? respondNativeApproval : readNativeApproval)(root,
            { ...input, terminalId: approvalAction[1] });
          return send(200, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const known = ["approval_expired", "approval_already_answered", "approval_native_required", "invalid_approval_request"].includes(error.code);
          return send(error.code === "invalid_approval_request" ? 400 : known ? 409 : 503,
            { error: "This approval is no longer available. Refresh the panel.", errorCode: known ? error.code : "approval_unavailable" });
        }
      }
      const interruptAction = /^\/api\/terminals\/([0-9a-f-]{36})\/interrupt$/i.exec(url.pathname);
      if (interruptAction && ["GET", "POST"].includes(request.method)) {
        try {
          const input = request.method === "POST" ? await controlInput(["project", "requestId", "expectedRevision",
            "expectedRunId", "expectedSessionId", "expectedTurnId", "taskId", "expectedAttempt", "expectedTaskRevision", "authorizedByUser", "action", "stopRequestId"], 4096)
            : { project: url.searchParams.get("project"), requestId: url.searchParams.get("requestId") };
          if (input.action !== undefined && input.action !== "release") return send(400, { error: "Invalid interruption action.", errorCode: "invalid_request" });
          const method = request.method === "GET" ? "interruption" : input.action === "release" ? "releaseInterruption" : "interrupt";
          const result = await terminalService[method](root, { ...input, project: input.project ?? project, terminalId: interruptAction[1] });
          return send(request.method === "POST" && !result.duplicate ? 202 : 200, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            invalid_request: "Confirm the user-authorized stop and the exact running turn and task attempt.",
            revision_conflict: "The window changed. Read its current state before stopping.",
            request_conflict: "This request ID belongs to another action or payload.",
            terminal_not_found: "CLI window not found.",
            native_control_unsupported: "This run has no owned native control connection; it cannot be interrupted through this entry.",
            native_control_changed: "The native run, turn or task changed. Read its current state.",
            native_interrupt_pending: "Read the earlier stop receipt before another action.",
            native_interrupt_not_found: "Stop receipt not found.",
          };
          const code = Object.hasOwn(messages, error.code) ? error.code : "native_control_unavailable";
          return send(code === "invalid_request" ? 400 : code.endsWith("not_found") ? 404 : code === "native_control_unavailable" ? 503 : 409,
            { error: messages[code] ?? "Native control is unavailable. Read the saved receipt; do not repeat an uncertain stop.", errorCode: code });
        }
      }
      if (handoffCheck) {
        if (!control) return send(405, { error: "Method not allowed" });
        try {
          const input = await controlInput(["project", "expectedRunId", "expectedSessionId"], 512);
          if (url.search || typeof input.project !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.project)
            || input.expectedRunId === undefined || input.expectedSessionId === undefined)
            return send(400, { error: "Invalid local control request" });
          const check = terminalService.handoffCheck ?? readTerminalAutoHandoffDiagnostics;
          const result = await check(root, { ...input, terminalId: handoffCheck[1] });
          return send(200, projectTerminalAutoHandoffDiagnostics(result));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const code = ["invalid_request", "terminal_not_found", "terminal_changed"].includes(error.code) ? error.code : "diagnostics_unavailable";
          return send(code === "invalid_request" ? 400 : code === "terminal_not_found" ? 404 : code === "terminal_changed" ? 409 : 503,
            { error: "Unable to check handoff.", errorCode: code });
        }
      }
      const windowExit = /^\/api\/terminals\/([0-9a-f-]{36})\/close$/i.exec(url.pathname);
      if (windowExit && ["GET", "POST"].includes(request.method)) {
        try {
          const input = control ? await controlInput(["project", "requestId", "expectedRunId", "expectedSessionId", "expectedRevision", "requestScope"], 4096)
            : { project: url.searchParams.get("project"), requestId: url.searchParams.get("requestId") };
          if (control && input.requestScope !== undefined && input.requestScope !== terminalRequestScope)
            return send(409, { error: "This request belongs to another panel.", errorCode: "terminal_scope_conflict" });
          const action = control ? terminalService.close ?? closeTerminalWindow : terminalService.readExit ?? readTerminalWindowExit;
          const result = await action(root, { ...input, project: input.project ?? project, terminalId: windowExit[1] });
          return send(200, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            invalid_request: [400, "Select the original window, run and session."],
            terminal_not_found: [404, "CLI window not found."],
            window_exit_not_found: [404, "No exit request was recorded with this ID."],
            window_exit_check_pending: [409, "The window is busy. Check this request ID again."],
            window_exit_busy: [409, "Wait for the original turn to finish before closing this window."],
            window_exit_changed: [409, "The window or session changed. Refresh its current state."],
            revision_conflict: [409, "Window settings changed. Refresh before trying again."],
            request_conflict: [409, "This request ID was already used for a different window action."],
            window_exit_unsupported: [409, "Use /quit in the original CLI window."],
          };
          const code = Object.hasOwn(messages, error.code) ? error.code : "window_exit_unavailable";
          const [status, message] = messages[code] ?? [503, "Exit could not be confirmed. Check the original request."];
          return send(status, { error: message, errorCode: code });
        }
      }
      const failedTaskAction = /^\/api\/terminals\/([0-9a-f-]{36})\/failed-task$/i.exec(url.pathname);
      if (failedTaskAction && request.method === "GET") {
        const owner = url.searchParams.get("project") ?? project;
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(owner)) return send(400, { error: "Invalid project" });
        try { return send(200, await terminalService.failedTask(root, { project: owner, terminalId: failedTaskAction[1] })); }
        catch (error) {
          const missing = error.code === "terminal_not_found", changed = error.code === "codex_session_recovery_changed";
          return send(missing ? 404 : changed ? 409 : 503, { errorCode: missing || changed ? error.code : "codex_history_unavailable",
            error: missing ? "CLI window not found." : changed ? "No matching failed task in this window." : "The native turn could not be verified." });
        }
      }
      const continuationAction = /^\/api\/terminals\/([0-9a-f-]{36})\/continue$/i.exec(url.pathname);
      if (continuationAction && ["GET", "POST"].includes(request.method)) {
        try {
          const input = request.method === "POST" ? await controlInput(["project", "requestId", "expectedRevision",
            "expectedRunId", "expectedSessionId", "expectedTurnId", "taskId", "expectedAttempt", "reviewedExistingWork", "message"], 16384)
            : { project: url.searchParams.get("project"), requestId: url.searchParams.get("requestId") };
          const result = await terminalService[request.method === "POST" ? "continue" : "continuation"](root,
            { ...input, project: input.project ?? project, terminalId: continuationAction[1] });
          return send(request.method === "POST" && !result.duplicate && result.continuation?.state !== "not_sent" ? 202 : 200, result);
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const messages = {
            invalid_request: "Select the exact failed turn and confirm its existing work before continuing.",
            revision_conflict: "Window settings changed. Refresh before continuing.",
            request_conflict: "This request ID already belongs to another action or payload.",
            terminal_not_found: "CLI window not found.",
            unsupported_terminal_type: "Explicit turn continuation is available for Codex CLI windows.",
            codex_continuation_not_found: "This request ID has no send reservation. A finished request on this window would have recorded one before sending.",
            codex_continuation_check_pending: "The window is busy. Check this same request ID again.",
            codex_continuation_receipt_changed: "The saved receipt changed during the native check. Confirm delivery before continuing.",
            codex_continuation_changed: "The failed turn, original task or native activity changed. Refresh before continuing.",
            codex_continuation_pending: "Resolve the earlier delivery before continuing again.",
          };
          const code = Object.hasOwn(messages, error.code) ? error.code : "codex_continuation_unavailable";
          const unavailable = code === "codex_continuation_unavailable" || code === "codex_continuation_check_pending";
          return send(code === "invalid_request" ? 400 : code.endsWith("not_found") ? 404 : unavailable ? 503 : 409,
            { error: messages[code] ?? "Continuation could not be confirmed. Check the same request ID.", errorCode: code,
              ...(code === "codex_continuation_not_found" ? { deliveryState: "not_recorded" }
                : unavailable || code === "codex_continuation_receipt_changed" ? { deliveryState: "unconfirmed" } : {}) });
        }
      }
      if (request.method === "POST" && (url.pathname === "/api/terminals" || terminalAction)) {
        try {
          const action = terminalAction?.[2] || "create";
          const keys = action === "create" ? ["agentType", "channelId", "channelMode", "cwd", "title", "model", "effort", "permissionMode", "sandbox", "approvalPolicy", "autoReceive", "recover", "channelDiagnostics", "handoffSettings", "autoCompactTokens", "fullAccess", "startup", "requestScope", "requestId", "taskId", "deferOpen"]
            : action === "models" ? ["project", "expectedRevision", "requestId", "sessionId"]
            : action === "adopt-session" ? ["project", "expectedRevision", "requestId", "sessionId", "confirmSessionId", "confirmedStopped", "sourceDirectory", "expectedSessionVersion", "sourceProcessIds"]
            : action === "native-contact" ? ["project", "expectedRevision", "requestId", "requestScope", "enabled", "expectedNativeSessionId", "expectedRunId", "expectedNativeContactVersion"]
            : action === "desktop" ? ["project", "expectedRevision", "requestId", "action", "threadLink", "threadId", "autoReceive"]
            : action === "takeover" ? ["project", "expectedRevision", "requestId", "threadId"]
            : action === "open" ? ["project", "expectedRevision", "requestId", "requestScope", "allowNewSession", "failedTask", "sessionId", "expectedSessionVersion", "taskId", "restartEmpty", "expectedRunId", "expectedTaskRevision", "nativeControl"]
            : action === "session" ? ["project", "expectedRevision", "requestId", "requestScope", "action", "expectedSessionVersion", "sessionId", "confirmSessionId", "removeEmptyWindow", "deleteWindow"]
            : ["project", "expectedRevision", "requestId", "title", "channelId", "channelMode", "model", "effort", "permissionMode", "sandbox", "approvalPolicy", "autoReceive", "recover", "channelDiagnostics", "handoffSettings", "autoCompactTokens", "fullAccess", "startup", "requestScope", "applyToRunning", "expectedSessionVersion", "windowGroup"];
          const input = await controlInput(keys);
          if (input.requestScope !== undefined && input.requestScope !== terminalRequestScope)
            return send(409, { error: "This saved request belongs to another panel. Open the original panel to confirm it.", errorCode: "terminal_scope_conflict" });
          delete input.requestScope;
          if (handoffConfig && (!input.handoffSettings || Object.keys(input).some(key =>
            !["project", "expectedRevision", "requestId", "handoffSettings"].includes(key))))
            return send(400, { error: "Invalid auto-handoff settings.", errorCode: "invalid_request" });
          if (input.handoffSettings !== undefined) normalizeHandoffSettings(input.handoffSettings);
          const desktopAction = input.action ?? "link";
          if (typeof input.requestId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.requestId) ||
            (action !== "create" && (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)) ||
            (action === "create" && (!["codex", "claude", "antigravity"].includes(input.agentType) || (input.channelId !== undefined && typeof input.channelId !== "string") || typeof input.cwd !== "string")) ||
            (input.title !== undefined && typeof input.title !== "string") ||
            (input.model !== undefined && input.model !== null && typeof input.model !== "string") ||
            (["effort", "permissionMode", "sandbox", "approvalPolicy"].some(field => input[field] !== undefined && input[field] !== null && typeof input[field] !== "string")) ||
            (input.allowNewSession !== undefined && typeof input.allowNewSession !== "boolean") ||
            (input.restartEmpty !== undefined && typeof input.restartEmpty !== "boolean") ||
            (input.expectedTaskRevision !== undefined && (!Number.isSafeInteger(input.expectedTaskRevision) || input.expectedTaskRevision < 1)) ||
            (input.deferOpen !== undefined && typeof input.deferOpen !== "boolean") ||
            (input.taskId !== undefined && (typeof input.taskId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.taskId))) ||
            (input.applyToRunning !== undefined && typeof input.applyToRunning !== "boolean") ||
            (input.autoReceive !== undefined && typeof input.autoReceive !== "boolean") ||
            (input.recover !== undefined && typeof input.recover !== "boolean") ||
            (input.channelDiagnostics !== undefined && typeof input.channelDiagnostics !== "boolean") ||
            (input.fullAccess !== undefined && typeof input.fullAccess !== "boolean") ||
            (input.startup !== undefined && (input.startup === null || typeof input.startup !== "object" || Array.isArray(input.startup))) ||
            (input.autoCompactTokens !== undefined && input.autoCompactTokens !== null
              && (!Number.isInteger(input.autoCompactTokens) || input.autoCompactTokens < 100000 || input.autoCompactTokens > 1000000)) ||
            (input.project !== undefined && (typeof input.project !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(input.project))) ||
            (input.channelId !== undefined && typeof input.channelId !== "string") ||
            (input.channelMode !== undefined && !["fixed", "shared-fallback"].includes(input.channelMode)) ||
            (input.expectedSessionVersion !== undefined && (typeof input.expectedSessionVersion !== "string" || input.expectedSessionVersion.length > 200)) ||
            ([input.sessionId, input.confirmSessionId].some(id => id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))) ||
            (input.sessionId !== undefined && input.allowNewSession === true) ||
            (input.threadId !== undefined && (typeof input.threadId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.threadId))) ||
            (action === "desktop" && (!['link', 'select', 'remove'].includes(desktopAction) ||
              (desktopAction === "link" ? (input.threadLink === undefined ? input.threadId === undefined : input.threadLink !== null && (typeof input.threadLink !== "string" || input.threadLink.length > 200))
                : input.threadId === undefined || input.threadLink !== undefined || input.autoReceive !== undefined))) ||
            (action === "session" && !["archive", "restore", "delete", "remove_window"].includes(input.action)) ||
            (action === "native-contact" && (typeof input.enabled !== "boolean"
              || typeof input.expectedNativeContactVersion !== "string" || !/^[0-9a-f]{64}$/.test(input.expectedNativeContactVersion)
              || ["expectedNativeSessionId", "expectedRunId"].some(field => !Object.hasOwn(input, field)
                || input[field] !== null && (typeof input[field] !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input[field]))))))
            return send(400, { error: "Invalid terminal request", errorCode: "invalid_terminal_request" });
          if (action === "configure" && input.applyToRunning === true) {
            keepSettled = false;
            invalidateWorkflowProjections(root);
          }
          const result = await terminalService[action](root, {
            ...input, project: input.project ?? project, ...(terminalAction ? { terminalId: terminalAction[1] } : {}),
          });
          if (["models", "adopt-session"].includes(action)) return send(200, result);
          return send(result.duplicate ? 200 : 202, {
            terminal: publicTerminal(result.terminal), duplicate: Boolean(result.duplicate), action: result.action,
            ...(result.windowRemoved === true ? { windowRemoved: true } : {}),
            ...(typeof result.windowKeptReason === "string" ? { windowKeptReason: result.windowKeptReason } : {}),
            ...(result.attentionReason === "native_session_missing" ? { attentionReason: result.attentionReason } : {}),
          });
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          if (error.code === "invalid_request" && (handoffConfig || error.message?.includes("auto-handoff")))
            return send(400, { error: "Invalid auto-handoff settings.", errorCode: "invalid_request" });
          const alias = {
            invalid_request: "invalid_terminal_request", revision_conflict: "terminal_revision_conflict",
            request_conflict: "terminal_request_conflict", terminal_busy: "terminal_running", channel_unavailable: "channel_not_found",
          };
          const candidate = alias[error.code] || error.code;
          const messages = {
            shared_fallback_unavailable: "Choose shared backup channels first.",
            shared_fallback_requires_runner: "Reopen this window with the current runner first.",
            invalid_terminal_request: "Invalid terminal request",
            invalid_desktop_link: "Paste a Codex Desktop task link or task ID.",
            desktop_not_linked: "Link a Desktop task to this CLI window in the panel first.",
            codex_queue_unavailable: "This Codex version does not support native message queues.",
            terminal_not_ready: "The selected CLI window is not ready. Show or reopen it before dispatching.",
            terminal_task_resume_changed: "This window's running task changed or could not be confirmed. Refresh before reopening it.",
            initial_task_changed: "The empty window or its first task changed. Existing files and task were preserved; refresh the original request.",
            initial_task_requires_runner: "This running CLI predates the first-task entry. Use the current runner on the next approved launch.",
            initial_task_unavailable: "The first-task request could not be confirmed. Inspect its receipt before retrying.",
            native_control_requires_stopped: "Choose native control only for a stopped Codex CLI window.",
            codex_session_recovery_changed: "The session recovery changed. Refresh and check its handoff before reopening.",
            codex_claim_unconfirmed: "Confirm this window's current task before reopening it.",
            task_not_available: "This task is no longer pending for this CLI window.",
            task_workspace_mismatch: "Open this task from its saved working directory.",
            desktop_thread_not_found: "This Desktop task is not in this Windows user's local history.",
            desktop_history_unavailable: "The Desktop history is unavailable or its format has changed. Open the task in Desktop and try again.",
            invalid_workspace: "Choose an existing absolute project directory.",
            terminal_not_found: "CLI window not found.",
            terminal_revision_conflict: "Window settings changed. Refresh before trying again.",
            terminal_request_conflict: "This request ID was already used for a different window action.",
            terminal_running: "Wait for this CLI window to exit before changing its settings.",
            external_session_busy: "Close the original CLI and launcher before joining its conversation.",
            external_session_source_mismatch: "Select the existing shared Claude conversation directory.",
            external_session_target_used: "Use a deferred, unused Claude window to join an external conversation.",
            session_already_owned: "This conversation already belongs to a registered window.",
            window_group_unavailable: "Select a registered Desktop conversation for this window group.",
            hot_switch_unavailable: "Live channel changes require a running window with channel reload support. Reopen an older Codex window once to enable it.",
            hot_compaction_unavailable: "Reopen this window with the current runner to apply compaction settings while it runs.",
            compaction_override_active: "Claude's environment overrides this threshold. Remove that override before applying a window value.",
            magpie_restart_required: "Reopen this window to change a Magpie channel.",
            magpie_unavailable: "Magpie's local model catalog is unavailable. Check the running gateway and its Codex model selection, then reopen the window.",
            magpie_route_unsupported: "Magpie channels use their local gateway directly. Turn off this window's channel diagnostics before reopening it.",
            auto_receive_unsupported: "This client has no native inbox yet. Pick up its work manually.",
            recovery_unsupported: "Native recovery is unavailable for this CLI version.",
            compaction_unsupported: "This window option is available for Claude Code. Codex uses the selected channel's native compaction settings.",
            invalid_cli_configuration: !terminalAction ? "Check the new terminal directory and local CLI settings."
              : "The window's isolated settings are invalid. Repair them before switching channels.",
            unsupported_approval_policy: "Choose on-request or never; current Codex CLI no longer accepts untrusted or on-failure.",
            channel_not_found: "This channel is no longer available. Refresh channels.",
            channel_catalog_unavailable: "CLI channels are unavailable. Check CC Switch or the local Magpie gateway and refresh.",
            agy_sign_in_required: "Open this agy window and sign in to Google.",
            agy_auth_unavailable: "This version of Antigravity does not offer Google account sign-in.",
            agy_account_diagnostics_unavailable: "Google account connections are managed by Antigravity. Turn off channel diagnostics for this window.",
            terminal_host_missing: "Windows Terminal could not be found.",
            invalid_session: "The saved conversation does not match its native identity.",
            session_unavailable: "This conversation is not available in this CLI window's history.",
            session_conflict: "The conversation changed. Refresh before trying again.",
            window_has_session: "This window has a saved conversation. Use Delete permanently instead.",
            window_in_use: "Complete or cancel linked tasks and acknowledge pending messages first.",
            delete_confirmation_required: "Confirm the exact conversation to delete.",
            codex_history_unavailable: "Codex history management is unavailable. Check the local CLI installation.",
            session_operation_unconfirmed: "The history action was not confirmed. Refresh the conversation before trying again.",
            native_contact_unsupported: "Native contact is available only for registered Claude Code windows, not background workers.",
            native_contact_identity_conflict: "The window's native session or run changed. Refresh before changing native contact.",
            native_contact_version_conflict: "The native contact directory or configured target changed. Refresh before trying again.",
            native_contact_path_conflict: "Native contact paths overlap or leave this window's private home. Existing paths were preserved.",
            native_contact_directory_not_empty: "This window has a nonempty sessions directory. Existing content was preserved; no migration was attempted.",
            native_contact_link_conflict: "This window's sessions link does not match its verified configured target. The link was preserved.",
            native_contact_unavailable: "Native contact directories or CC Switch settings are unavailable. Existing paths were preserved.",
            native_contact_operation_failed: "The native contact directory action failed. No successful configuration was recorded.",
            native_contact_operation_unconfirmed: "The native contact action was not confirmed. Refresh its state; the same request will not repeat file actions.",
          };
          const code = Object.hasOwn(messages, candidate) ? candidate : "terminal_action_failed";
          return send(code === "terminal_not_found" ? 404 : ["invalid_terminal_request", "invalid_workspace", "channel_not_found"].includes(code) ? 400 : ["channel_catalog_unavailable", "terminal_action_failed"].includes(code) ? 503 : 409, {
            error: messages[code] || "Unable to manage this CLI window. Refresh its state before trying again.", errorCode: code,
            ...(terminalAction?.[2] === "session" ? { sessionOperationNotApplied: error.sessionOperationNotApplied === true } : {}),
          });
        }
      }
      if (url.pathname === "/api/tasks" && request.method === "POST") {
        try {
          const input = await controlInput(["requestId", "title", "goal", "cwd", "terminalId", "reviewerTerminalId", "reviewGoal"]);
          const idPattern = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
          if (typeof input.requestId !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,95}$/i.test(input.requestId) ||
            (input.title !== undefined && (typeof input.title !== "string" || !input.title.trim() || input.title.length > 160)) ||
            typeof input.goal !== "string" || !input.goal.trim() || input.goal.length > 20000 ||
            typeof input.cwd !== "string" || !input.cwd.trim() || input.cwd.length > 500 || /[\0\r\n]/.test(input.cwd) ||
            !path.isAbsolute(input.cwd) ||
            typeof input.terminalId !== "string" || !idPattern.test(input.terminalId) ||
            (input.reviewerTerminalId !== undefined && (typeof input.reviewerTerminalId !== "string" || !idPattern.test(input.reviewerTerminalId))) ||
            (input.reviewGoal !== undefined && (typeof input.reviewGoal !== "string" || !input.reviewGoal.trim() || input.reviewGoal.length > 20000)))
            return send(400, { error: "Invalid task request", errorCode: "invalid_task_request" });

          const cwd = path.resolve(input.cwd.trim());
          const title = (input.title?.trim() || input.goal.trim().split(/\r?\n/, 1)[0].trim().slice(0, 160) || "CLI Link task");
          const requestTaskId = panelRequestId(input.requestId);
          const hasReview = input.reviewerTerminalId !== undefined;
          const expectedReviewGoal = hasReview
            ? input.reviewGoal ?? `Review the implementation for ${title}. Check the diff, tests, safety boundaries, and remaining risks.`
            : null;
          const panelRequestFingerprint = createHash("sha256").update(JSON.stringify({
            title, goal: input.goal, cwd, terminalId: input.terminalId,
            reviewerTerminalId: input.reviewerTerminalId ?? null, reviewGoal: expectedReviewGoal,
          })).digest("hex");
          const existing = async () => {
            const candidates = await listTasks(root, project, { workflowId: requestTaskId });
            if (!candidates.length) return null;
            const task = hasReview
              ? candidates.find((candidate) => candidate.kind === "implementation" && !candidate.parentTaskId)
              : candidates.find((candidate) => candidate.id === requestTaskId);
            const review = hasReview ? candidates.find((candidate) => candidate.kind === "review") : null;
            const fingerprint = candidates.find((candidate) => candidate.panelRequestFingerprint)?.panelRequestFingerprint;
            if (fingerprint) {
              if (fingerprint !== panelRequestFingerprint || !task || (hasReview && !review))
                throw Object.assign(new Error("Request ID conflict"), { code: "task_request_conflict" });
            } else {
              // Older requests have no immutable receipt. Confirm only when their original
              // fields still match; never infer a new request from a retargeted task.
              if (!task || task.revision !== 1 || (hasReview && review?.revision !== 1))
                throw Object.assign(new Error("Original task request cannot be confirmed"), { code: "task_confirmation_unavailable" });
              const terminals = (await terminalService.list(root, project)).terminals ?? [];
              const selected = terminals.find((terminal) => terminal.id === input.terminalId);
              const reviewer = hasReview ? terminals.find((terminal) => terminal.id === input.reviewerTerminalId) : null;
              if (!selected || !taskRequestMatches(task, input, selected.agentId, title, cwd) ||
                (hasReview && (!reviewer || !review || review.targetAgentId !== reviewer.agentId || review.goal !== expectedReviewGoal)))
                throw Object.assign(new Error("Original task request cannot be confirmed"), { code: "task_confirmation_unavailable" });
            }
            return hasReview
              ? taskCreationResponse({ workflowId: requestTaskId, implementation: task, review }, true)
              : taskCreationResponse({ task }, true);
          };
          // A successful request remains confirmable after its directory, window or
          // current executor changes. Only new work requires those resources now.
          const prior = await existing();
          if (prior) return send(200, prior);
          const directory = await stat(cwd).catch(() => null);
          if (!directory?.isDirectory()) {
            return send(400, { error: "Choose an existing absolute project directory.", errorCode: "invalid_workspace" });
          }
          const terminals = (await terminalService.list(root, project)).terminals ?? [];
          const agents = await listAgents(root, project);
          const agentById = new Map(agents.map((agent) => [agent.agentId, agent]));
          const selected = terminals.find((terminal) => terminal.id === input.terminalId);
          if (!selected || !["codex", "claude", "antigravity"].includes(selected.agentType)) {
            throw Object.assign(new Error("CLI window not found"), { code: "terminal_not_found" });
          }
          if (typeof selected.agentId !== "string" || !selected.agentId) {
            throw Object.assign(new Error("Selected CLI window is not connected"), { code: "terminal_agent_unavailable" });
          }
          let reviewer = null;
          let reviewerAgent = null;
          if (input.reviewerTerminalId !== undefined) {
            reviewer = terminals.find((terminal) => terminal.id === input.reviewerTerminalId);
            if (!reviewer || !["codex", "claude", "antigravity"].includes(reviewer.agentType)) {
              throw Object.assign(new Error("CLI window not found"), { code: "terminal_not_found" });
            }
            if (typeof reviewer.agentId !== "string" || !reviewer.agentId) {
              throw Object.assign(new Error("Selected CLI window is not connected"), { code: "terminal_agent_unavailable" });
            }
            reviewerAgent = agentById.get(reviewer.agentId);
            if (reviewer.id === selected.id || reviewer.agentId === selected.agentId) {
              throw Object.assign(new Error("The implementation and review windows must differ"), { code: "terminal_selection_conflict" });
            }
          }
          const common = {
            project, title, goal: input.goal, cwd, workspaceMode: "isolated", panelRequestFingerprint,
          };
          const unavailable = [selected, reviewer].find((terminal) => ["exited", "unknown"].includes(terminal?.observation?.state));
          if (unavailable) {
            throw Object.assign(new Error("Selected CLI window is not ready"), { code: "terminal_not_ready" });
          }
          const selectedAgent = agentById.get(selected.agentId);
          if (!selectedAgent || selectedAgent.effectiveStatus === "unavailable" ||
            (reviewer && (!reviewerAgent || reviewerAgent.effectiveStatus === "unavailable"))) {
            throw Object.assign(new Error("Selected CLI window is not connected"), { code: "terminal_agent_unavailable" });
          }
          let result;
          try {
            result = reviewer
              ? await createWorkflow(root, {
                ...common, workflowId: requestTaskId,
                implementationAgentId: selected.agentId, reviewAgentId: reviewer.agentId,
                ...(input.reviewGoal !== undefined ? { reviewGoal: input.reviewGoal } : {}),
              })
              : { task: await createTask(root, { ...common, taskId: requestTaskId, targetAgentId: selected.agentId }) };
          } catch (error) {
            if (/already exists/i.test(error?.message ?? "")) {
              const duplicate = await existing();
              if (duplicate) return send(200, duplicate);
            }
            throw error;
          }
          return send(202, await taskCreationResponse(result));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          const [status, message, errorCode] = taskCreationError(error);
          return send(status, { error: message, errorCode });
        }
      }
      if (request.method === "POST" && url.pathname === "/api/pause-claim") {
        try {
          const input = await controlInput(["taskId", "expectedRevision", "confirmStopped", "evidence"], 1024);
          if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 || input.confirmStopped !== true
            || typeof input.taskId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(input.taskId)
            || typeof input.evidence !== "string" || !/^[a-f0-9]{64}$/.test(input.evidence)) return send(400, { error: "Invalid confirmation" });
          return send(200, await pauseUnverifiedClaim(root, { project, ...input }));
        } catch (error) {
          if (error.status && localControlMessages.has(error.message)) return send(error.status, { error: error.message });
          return send(409, { error: "Read fresh handoff context before continuing.", errorCode: "pause_unconfirmed" });
        }
      }
      if (request.method === "POST" && ["/api/instructions", "/api/continue"].includes(url.pathname)) {
        const continuing = url.pathname === "/api/continue";
        const invalidRequest = continuing ? "Invalid continuation request" : "Invalid instruction request";
        if (readOnly) return send(403, { error: "Dashboard is read only" });
        const token = request.headers["x-bridge-token"];
        if (request.headers.origin !== `http://${request.headers.host}` || typeof token !== "string" ||
          !/^[0-9a-f]{64}$/.test(token) ||
          !timingSafeEqual(Buffer.from(token), Buffer.from(controlToken)))
          return send(403, { error: continuing ? "Refresh the dashboard before continuing a task." : "Refresh the dashboard before submitting an instruction." });
        if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] ?? ""))
          return send(415, { error: "JSON request required" });
        try {
          const input = await readBody(request);
          const keys = continuing
            ? ["taskId", "expectedRevision", "requestId", "targetAgentId", "expectedAgentRevision", "body", "allowAdditionalAttempt"]
            : ["taskId", "expectedRevision", "requestId", "body", "preserveAttemptBudget"];
          if (!input || typeof input !== "object" || Array.isArray(input) ||
            Object.keys(input).some((key) => !keys.includes(key)) ||
            !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1 ||
            (continuing && (!Number.isSafeInteger(input.expectedAgentRevision) || input.expectedAgentRevision < 1 ||
              (input.allowAdditionalAttempt !== undefined && typeof input.allowAdditionalAttempt !== "boolean"))))
            return send(400, { error: invalidRequest });
          const result = await (continuing ? queueTaskContinuation : addTaskInstruction)(root, { ...input, project });
          return send(result.duplicate ? 200 : 202, {
            task: await projectTask(result.task, true),
            duplicate: result.duplicate,
            ...(continuing ? { recovered: result.recovered, budgetAdded: result.budgetAdded,
              ...(result.resumedCurrentAttempt ? { resumedCurrentAttempt: true } : {}) } : { reopened: result.reopened }),
          });
        } catch (error) {
          const [status, message, errorCode] = continuing ? continuationError(error) : instructionError(error);
          return send(status, { error: message, ...(errorCode ? { errorCode } : {}) });
        }
      }
      if (url.pathname === "/api/conversations" && request.method === "POST") {
        try {
          const input = await controlInput(["action", "requestId", "targets", "confirmation"], 65536);
          return send(200, await conversationService.manage(root, input));
        } catch (error) {
          return send(error.status ?? 409, { error: "Unable to manage the selected conversations.",
            errorCode: /^[a-z][a-z0-9_]{0,79}$/.test(error.code ?? "") ? error.code : "session_operation_unconfirmed" });
        }
      }
      if (!["GET", "HEAD"].includes(request.method)) {
        response.setHeader("Allow", "GET, HEAD");
        return send(405, { error: "Unsupported method" });
      }
      if (assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        const content = await readFile(path.resolve(directory, file));
        if (url.pathname !== "/") {
          const etag = `"${createHash("sha256").update(content).digest("base64url")}"`;
          response.setHeader("Cache-Control", "private, no-cache");
          response.setHeader("ETag", etag);
          if (request.headers["if-none-match"] === etag) return send(304, undefined, type);
        }
        return send(200, content, type);
      }
      if (url.pathname === "/api/gemini/projects")
        return send(200, { defaultProject, projects: await dashboardProjects(root, defaultProject) });
      if (url.pathname === "/api/gemini/sessions") {
        const ownProject = url.searchParams.get("project");
        if (ownProject !== null && !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ownProject))
          return send(400, { error: "Invalid project" });
        const projects = await dashboardProjects(root, defaultProject);
        const names = ownProject ? projects.filter(name => name === ownProject) : projects;
        // Reuse the versioned window projection. Never cache the actual grants
        // or derive their liveness from the workflow's last saved heartbeat.
        const snapshots = await Promise.all(names.map(name => readDisplayWorkflow(root, name, workflowView.windows)));
        const active = new Map(gemini.listSessions().map(row => [`${row.project}:${row.agentId}`, row]));
        const cutoff = Date.now() - 30 * 86400000;
        const rows = [];
        for (const [index, snapshot] of snapshots.entries()) {
          const project = names[index], byId = new Map();
          for (const agent of snapshot.agents) {
            if (agent?.project !== project || !isGeminiWebRegistration(agent)) continue;
            const { agentId } = agent, key = `${project}:${agentId}`, live = active.get(key);
            active.delete(key);
            const lastSeenAt = live?.lastSeenAt ?? agent.lastSeenAt ?? agent.registeredAt;
            if (!live && !(Date.parse(lastSeenAt) >= cutoff)) continue;
            const row = {
              project, agentId, displayName: clean(agent.displayName || "Gemini Web"),
              connected: Boolean(live), liveLink: Boolean(live), lastSeenAt,
              revision: live?.revision ?? null, expiresAt: live?.expiresAt ?? null,
              unreadCount: snapshot.geminiUnread.get(key) ?? 0, relatedWork: [],
            };
            rows.push(row);
            byId.set(agentId, row);
          }
          if (!byId.size) continue;
          for (const task of snapshot.tasks) {
            if (task.project !== project) continue;
            for (const id of new Set([task.targetAgentId, task.assignedAgentId, task.replyToAgentId])) {
              byId.get(id)?.relatedWork.push(task);
            }
          }
          for (const row of byId.values()) {
            row.relatedWork = row.relatedWork
              .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "") || a.id.localeCompare(b.id))
              .slice(0, 10).map(task => fields(task, ["id", "project", "title", "status", "updatedAt"]));
          }
        }
        // A live grant remains revocable even if the registration was replaced.
        // Do not attach the replacement member's name, messages or tasks.
        for (const live of active.values()) {
          if (ownProject && live.project !== ownProject) continue;
          rows.push({ ...live, displayName: "Gemini Web · " + live.agentId.slice(-6),
            connected: true, liveLink: true, unreadCount: 0, relatedWork: [] });
        }
        rows.sort((a, b) => Number(b.connected) - Number(a.connected)
          || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.project.localeCompare(b.project)
          || a.agentId.localeCompare(b.agentId));
        return send(200, { readOnly, extensionSupported: Boolean(portable?.geminiExtension), sessions: rows });
      }
      if (url.pathname === "/api/session")
        return send(200, { readOnly, controlToken: readOnly ? null : controlToken });
      if (url.pathname === "/api/portable/health" && portable) return send(200, portable.health);
      if (url.pathname === "/api/updates") return send(200, await updateStatus());
      if (url.pathname === "/api/panel-state") return send(200, await readPanelState(root));
      if (url.pathname === "/api/conversations" || url.pathname.startsWith("/api/conversations/")) {
        try {
          if (url.pathname === "/api/conversations") {
            const result = await conversationService.list(root, {
              query: url.searchParams.get("query") ?? "", client: url.searchParams.get("client") ?? "all",
              state: url.searchParams.get("state") ?? "all", origin: url.searchParams.get("origin") ?? "all",
              project: url.searchParams.get("project"), terminalId: url.searchParams.get("terminalId"),
              offset: Number(url.searchParams.get("offset") ?? 0), limit: Number(url.searchParams.get("limit") ?? 50),
            });
            return send(200, { ...result, readOnly, sessions: result.sessions.map(row => ({ ...row,
              title: clean(row.title), cwd: clean(row.cwd), windows: row.windows.map(window => ({ ...window, title: clean(window.title), cwd: clean(window.cwd) })) })) });
          }
          const operation = /^\/api\/conversations\/operations\/([a-z0-9][a-z0-9._-]{0,79})$/i.exec(url.pathname);
          if (operation) return send(200, await conversationService.operation(root, operation[1]));
          const preview = /^\/api\/conversations\/([a-f0-9]{64})$/.exec(url.pathname);
          if (!preview) return send(404, { error: "Conversation not found." });
          const result = await conversationService.preview(root, { key: preview[1], version: url.searchParams.get("version"),
            ...(url.searchParams.has("before") ? { before: Number(url.searchParams.get("before")) } : {}) });
          return send(200, { ...result, messages: result.messages.map(message => ({ ...message, text: clean(message.text) })) });
        } catch (error) {
          return send(error.status ?? 409, { error: "Unable to read this conversation catalog. Refresh and try again.",
            errorCode: /^[a-z][a-z0-9_]{0,79}$/.test(error.code ?? "") ? error.code : "session_unavailable" });
        }
      }
      if (desktopDiagnosticRoute) {
        try {
          if (desktopDiagnosticRoute[1]) return send(200, { ...await diagnosticsService.read(root, {
            serviceId: desktopDiagnosticRoute[1], ...(url.searchParams.has("threadId") ? { threadId: url.searchParams.get("threadId") } : {}),
          }), readOnly });
          const servicesOnly = url.searchParams.get("servicesOnly") ?? "false";
          if (!["true", "false"].includes(servicesOnly)) return send(400, { error: "Invalid diagnostic scope" });
          const result = await diagnosticsService.list(root, { query: url.searchParams.get("query") ?? "", ...(servicesOnly === "true" ? { servicesOnly: true } : {}) });
          return send(200, { ...result, readOnly, windows: result.windows.map(row => ({ ...row, title: clean(row.title), cwd: clean(row.cwd) })) });
        } catch { return send(503, { error: "Channel diagnostics are unavailable.", errorCode: "diagnostics_unavailable" }); }
      }
      if (url.pathname === "/api/channel-routes") {
        try { return send(200, { ...await routeService.list(root, { readOnly }), readOnly }); }
        catch { return send(503, { error: "Channel routes are unavailable.", errorCode: "channel_routes_unavailable" }); }
      }
      const terminalDiagnosticsRoute = /^\/api\/terminals\/([a-f0-9-]{36})\/diagnostics$/.exec(url.pathname);
      if (terminalDiagnosticsRoute) {
        const ownProject = url.searchParams.get("project") ?? project;
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(ownProject)) return send(400, { error: "Invalid project" });
        try { return send(200, { ...await terminalService.diagnostics(root, { project: ownProject, terminalId: terminalDiagnosticsRoute[1] }), readOnly }); }
        catch { return send(409, { error: "This window's diagnostics are unavailable.", errorCode: "diagnostics_unavailable" }); }
      }
      if (url.pathname === "/api/desktop-wake") {
        const { agentId, threadId, receiptId, source, turnId, itemId } = Object.fromEntries(url.searchParams);
        if ([agentId, threadId, receiptId, source, turnId, itemId].every(value => value === undefined)) return send(200, await desktopWakeService.list(root, project));
        try { return send(200, await desktopWakeService.delivery(root, { project, agentId, threadId, receiptId, source, turnId, itemId })); }
        catch (error) {
          const status = { invalid_desktop_wake_request: 400, desktop_target_unavailable: 404, desktop_notification_not_found: 404 }[error.code] ?? 503;
          return send(status, { error: "Notification receipt unavailable.", errorCode: status === 503 ? "desktop_wake_unavailable" : error.code });
        }
      }
      if (url.pathname === "/api/recovery-sessions") {
        try { return send(200, { ...await recoveryService.list(root, { project, query: url.searchParams.get("query") ?? "", client: url.searchParams.get("client") ?? "all" }), readOnly }); }
        catch (error) { return send(error.code === "invalid_recovery_request" ? 400 : 503, { error: "Conversation discovery is unavailable.", errorCode: "history_unavailable" }); }
      }
      if (url.pathname === "/api/cli-channels") {
        const settings = readDisplayWorkflow(root, project, workflowView.windows).then(selectCliChannelSettings);
        try { return send(200, { ...await channelSettings(settings), terminalRequestScope }); }
        catch { return send(503, { error: "CLI channels are unavailable. Check CC Switch or the local Magpie gateway and refresh.", errorCode: "channel_catalog_unavailable" }); }
      }
      if (url.pathname === "/api/terminals") {
        const scope = url.searchParams.get("scope") ?? "project";
        if (!["project", "all"].includes(scope)) return send(400, { error: "Invalid window scope" });
        const client = url.searchParams.get("client") ?? "all";
        if (!["all", "claude", "codex", "antigravity", "desktop"].includes(client)) return send(400, { error: "Invalid window client" });
        const projection = url.searchParams.get("projection") ?? "full";
        if (!["full", "activity"].includes(projection)) return send(400, { error: "Invalid window projection" });
        const limitText = url.searchParams.get("limit");
        const limit = limitText === null ? null : Number(limitText);
        if (limit !== null && (!/^[1-9][0-9]*$/.test(limitText) || !Number.isSafeInteger(limit) || limit > 2000))
          return send(400, { error: "Invalid window limit" });
        const requestedProject = scope === "all" ? null : project;
        const result = request.method === "GET" ? await readTerminals(requestedProject, client, limit, projection)
          : await terminalService.list(root, requestedProject, {}, { client, limit, projection });
        if (projection === "activity") return send(200, { project, scope, client, projection, readOnly,
          terminals: result.terminals.map(terminal => {
            const value = publicTerminal(terminal);
            return { ...fields(value, ["id", "project", "agentId", "agentType", "title", "revision", "status", "nativeSessionId",
              "runId", "kind", "taskId", "autoReceive", "launchTaskId", "createdAt", "updatedAt", "lastUsedAt"]),
              observation: value.observation, activity: value.activity, desktopSources: value.desktopSources };
          }) });
        const relatedWork = await readRelatedWork(root, result.terminals, result.readTasks ?? listTasks);
        return send(200, { project, scope, client, limit, total: result.total ?? result.terminals.length,
          hasMore: result.hasMore ?? false, readOnly, terminals: result.terminals.map((terminal) => ({
          ...publicTerminal(terminal), relatedWork: relatedWork(terminal),
        })) });
      }
      if (url.pathname === "/api/terminals/connection") {
        const agentType = url.searchParams.get("agentType");
        if (!["codex", "claude", "antigravity", "desktop"].includes(agentType))
          return send(400, { error: "Invalid terminal request", errorCode: "invalid_terminal_request" });
        const result = await terminalService.connection(root, { project, agentType });
        return send(200, {
          project, agentType, context: typeof result.context === "string" ? clean(result.context) : null,
          instructions: (result.instructions || []).filter((item) => typeof item === "string").map(clean),
          configs: fields(result.configs || {}, ["codexToml", "claudeJson", "antigravityJson"]),
        });
      }
      const historyRoute = /^\/api\/terminals\/([0-9a-f-]{36})\/sessions(?:\/([0-9a-f-]{36}))?$/.exec(url.pathname);
      if (historyRoute) {
        const historyProject = url.searchParams.get("project") ?? project;
        if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(historyProject)) return send(400, { error: "Invalid project" });
        try {
          const history = await terminalService.history(root, { project: historyProject, terminalId: historyRoute[1], sessionId: historyRoute[2],
            ...(url.searchParams.has("before") ? { before: Number(url.searchParams.get("before")) } : {}) });
          return send(200, history.messages ? { sessionId: history.sessionId, nextBefore: history.nextBefore,
            messages: history.messages.map(message => ({ ...message, text: clean(message.text) })) }
            : { ...history, sessions: history.sessions.map(session => ({ ...session, title: clean(session.title) })) });
        } catch { return send(409, { error: "Unable to read this CLI window's history. Refresh and try again.", errorCode: "session_unavailable" }); }
      }
      if (["/api/task", "/api/terminal", "/api/handoff"].includes(url.pathname)) {
        const id = url.searchParams.get("id");
        if (!id || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(id))
          return send(400, { error: "Invalid task ID" });
        if (url.pathname === "/api/handoff") {
          try { return send(200, await getTaskHandoff(root, project, id, { dashboardControl: !readOnly })); }
          catch (error) {
            if (error.code === "task_revision_conflict") return send(409, { error: "Task changed. Refresh and try again.", errorCode: error.code });
            return send(404, { error: "Task not found" });
          }
        }
        const related = url.pathname === "/api/task" ? url.searchParams.get("includeRelatedReports") ?? "false" : "false";
        if (!["true", "false", "linked"].includes(related)) return send(400, { error: "Invalid related report inclusion" });
        let task, taskState;
        try {
          if (related !== "false") ({ task, state: taskState } = await readTaskSnapshot(root, project, id));
          else task = await getTask(root, project, id);
        }
        catch { return send(404, { error: "Task not found" }); }
        if (taskState) {
          // Reuse the selected project's fresh read. A detail never needs the
          // other projects' report bodies or long task text.
          const retired = retiredWorkIds(taskState, "taskIds");
          const tasks = selectTasks(taskState.tasks).filter(value => value.project === project && !retired.has(value.id));
          const parentOf = reviewParentLookup(tasks);
          const parent = task.kind === "review" ? parentOf(task) ?? task : task;
          const members = [parent, ...tasks.filter(value => value.kind === "review" && parentOf(value)?.id === parent.id)];
          const [reports, observations] = await Promise.all([
            listPackets(root, project, { limit: 100, taskIds: members.map(value => value.id),
              packetIds: members.flatMap(value => [value.lastPacketId, ...(value.resultHistory ?? []).slice(-20).map(result => result.packetId),
                ...(value.reviewAttempts ?? []).slice(-20).map(result => result.packetId)]).filter(Boolean),
              exactPacketIdsOnly: related === "linked", includeBodyPreview: false }, taskState),
            observeTaskExecutions(root, members),
          ]);
          return send(200, { ...await projectTask(task, true, observations[members.findIndex(value => value.id === task.id)]),
            related: {
              historyIncluded: related === "true",
              retiredReportIds: [...retiredWorkIds(taskState, "packetIds")],
              members: await Promise.all(members.map((value, index) => projectTask(value, false, observations[index], false))),
              reports: reports.map(value => ({ ...fields(value, ["id", "project", "title", "kind", "createdAt"]), ...packetIdentity(value) })),
            } });
        }
        const [observation] = await observeTaskExecutions(root, [task]);
        if (url.pathname === "/api/task") return send(200, await projectTask(task, true, observation));
        return send(200, {
          project, readOnly,
          task: { ...fields(task, ["id", "title", "kind", "status", "revision", "summary"]), execution: executionIdentity(task.execution), executionObservation: observation },
          progress: projectProgress(task.progress),
          output: task.execution?.outputEnabled ? projectTerminalOutput(task.terminalOutput) : null,
        });
      }
      if (url.pathname === "/api/snapshot") {
        const scope = url.searchParams.get("scope") ?? "project";
        if (!["project", "all"].includes(scope)) return send(400, { error: "Invalid work scope" });
        const includeTerminals = url.searchParams.get("includeTerminals") ?? "true";
        if (!["true", "false"].includes(includeTerminals)) return send(400, { error: "Invalid window inclusion" });
        const includePackets = url.searchParams.get("includePackets") ?? "true";
        if (!["true", "false"].includes(includePackets)) return send(400, { error: "Invalid report inclusion" });
        const includeTaskText = url.searchParams.get("includeTaskText") ?? "true";
        if (!["true", "false", "summary", "records"].includes(includeTaskText)) return send(400, { error: "Invalid task text inclusion" });
        const records = includeTaskText === "records";
        const summaries = records || includeTaskText === "summary";
        const taskRange = url.searchParams.get("taskRange") ?? "all";
        if (!["recent", "all"].includes(taskRange) || taskRange === "recent" && !["false", "records"].includes(includeTaskText))
          return send(400, { error: "Invalid task range" });
        const pagedRecords = url.searchParams.has("recordLimit");
        const recordLimit = Number(url.searchParams.get("recordLimit") ?? 50), recordOffset = Number(url.searchParams.get("recordOffset") ?? 0);
        const recordFilter = recordFilterFromParams(url.searchParams);
        if (pagedRecords && (!records || taskRange !== "all" || includePackets === "false"
          || !Number.isSafeInteger(recordLimit) || recordLimit < 1 || !Number.isSafeInteger(recordOffset) || recordOffset < 0
          || !["all", "codex", "claude", "antigravity", "desktop", "antigravity-app", "gemini-web"].includes(recordFilter.client)
          || !["all", "attention", "waiting", "in_progress", "completed", "blocked", "cancelled", "interrupted", "pending", "awaiting_review", "waiting_on_implementation", "result", "review", "handoff", "question"].includes(recordFilter.status)
          || !["all", "with_review", "standalone_reviews", "standalone_reports"].includes(recordFilter.type)
          || ![null, "true", "false"].includes(url.searchParams.get("recordArchived"))
          || recordFilter.project && !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(recordFilter.project)))
          return send(400, { error: "Invalid record page" });
        const panelRange = taskRange === "recent" || pagedRecords ? await readPanelState(root) : null;
        const recentLimit = Number(url.searchParams.get("recentLimit") ?? 50);
        if (!Number.isSafeInteger(recentLimit) || recentLimit < 1 || recentLimit > 2000) return send(400, { error: "Invalid recent task limit" });
        // Day boundaries keep an unchanged display projection reusable. This is
        // a list preference; no native archive or task execution is changed.
        const range = taskRange === "recent" && panelRange ? { revision: panelRange.revision, days: panelRange.work.recentDays, limit: recentLimit,
          cutoff: panelRange.work.recentDays ? Math.floor(Date.now() / 86400000) * 86400000 - panelRange.work.recentDays * 86400000 : 0,
          items: panelRange.work.items } : null;
        const loadPackets = includePackets !== "false" && !range;
        const includeExecutionObservations = url.searchParams.get("includeExecutionObservations") ?? "true";
        if (!["true", "false", "active"].includes(includeExecutionObservations)) return send(400, { error: "Invalid execution observation inclusion" });
        const requestedProject = scope === "all" ? null : project;
        const windows = includeTerminals === "false" ? null
          : request.method === "GET" ? await readTerminals(requestedProject) : await terminalService.list(root, requestedProject);
        const projects = scope === "all" ? await dashboardProjects(root, project, windows?.terminals) : [project];
        const [collections, ownerText, recordWindows] = await Promise.all([
          Promise.all(projects.map(async (name) => {
            // Window-only refreshes reuse unchanged metadata. Process liveness,
            // agent freshness, full details and controls are still read afresh.
            const view = workflowView[includeTaskText] ?? (!loadPackets && includeTaskText === "false" ? workflowView.windows : 0);
            const workflow = request.method === "GET" ? readDisplayWorkflow(root, name, view, range) : null;
            const [snapshot, packets, desktopWake] = await Promise.all([
              workflow,
              !loadPackets ? [] : listPackets(root, name,
                { limit: pagedRecords ? Number.MAX_SAFE_INTEGER : 100, ...(workflow && !activeControls ? { readLegacyPacket } : {}) }, workflow),
              (request.method === "GET" && !activeControls && wakeMonitor?.listForDisplay
                ? wakeMonitor.listForDisplay(name) : desktopWakeService.list(root, name)),
            ]);
            const [tasks, agents, pendingDeletions] = snapshot
              ? [selectTasks(snapshot.tasks), selectAgents(snapshot.agents), selectPendingWorkDeletions(snapshot)]
              : await Promise.all([listTasks(root, name), listAgents(root, name), listPendingWorkDeletions(root, name)]);
            return { tasks, desktopWake, recentHasMore: snapshot?.recentHasMore === true,
              pendingDeletions: pendingDeletions.map(item => ({ ...item, project: name })),
              agents: agents.map((agent) => ({ ...agent, project: name })), packets: packets.map((packet) => ({ ...packet, project: name })) };
          })),
          readFile(
            path.join(root, ".coordinator.lock/owner.json"),
            "utf8",
          ).catch((error) =>
            error.code === "ENOENT" ? null : Promise.reject(error),
          ),
          pagedRecords && (recordFilter.query || recordFilter.client !== "all")
            ? readTerminals(requestedProject, "all", null, "identity").then(value => value.terminals) : [],
        ]);
        const tasks = collections.flatMap((collection) => collection.tasks).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        // Window identities can paint while Windows checks the recorded task
        // processes. This display-only projection never asserts liveness;
        // normal snapshots, details and control prechecks still observe it.
        // List status uses process evidence only for unfinished work. Exact
        // details and ordinary snapshots keep the complete fresh observation.
        const observedTasks = includeExecutionObservations === "false" ? []
          : includeExecutionObservations === "active" ? tasks.filter(task => task.status === "in_progress") : tasks;
        if (response.destroyed) return;
        const display = request.method === "GET" && !activeControls ? observeDisplayExecutions : undefined;
        const observe = items => observeTaskExecutions(root, items, {}, display);
        const progressive = !pagedRecords && request.method === "GET" && includeExecutionObservations === "active" && observedTasks.length > 0
          && request.headers.accept === "application/x-ndjson";
        const observed = progressive ? [] : await observe(observedTasks);
        const byTask = new Map(observed.map((value, index) => [observedTasks[index], value]));
        const observations = tasks.map(task => byTask.get(task) ?? ({ state: "unknown", observedAt: null,
            runner: { pid: task.run?.runnerPid ?? null, alive: null },
            worker: { pid: task.run?.workerPid ?? null, alive: null } }));
        const desktopWake = collections.flatMap(collection => collection.desktopWake);
        const desktopOwners = desktopWakeService.owners ? await desktopWakeService.owners(root, desktopWake) : [];
        const agents = collections.flatMap((collection) => collection.agents);
        const packets = collections.flatMap((collection) => collection.packets);
        const owner = ownerText ? JSON.parse(ownerText) : null;
        const snapshot = {
          project, scope, projects,
          observedAt: new Date().toISOString(),
          readOnly,
          desktopWake, desktopOwners,
          pendingWorkDeletions: collections.flatMap(collection => collection.pendingDeletions),
          terminals: windows?.terminals.map((terminal) => ({ ...fields(terminal, ["id", "project", "agentId", "agentType", "title", "titleSource", "nativeSessionId", "runId", "kind", "taskId", "revision", "canOpen", "requiresNewSession", "launchTaskId", "autoReceive", "canAutoReceive"]),
            nativeContact: terminal.nativeContact ? fields(terminal.nativeContact, ["state", "enabled", "version", "canConfigure", "code"]) : null,
            nativeWindow: publicNativeWindow(terminal.nativeWindow),
            observation: terminal.observation ? fields(terminal.observation, ["state", "code"]) : null,
            activity: terminal.activity ? {
              ...fields(terminal.activity, ["phase", "event", "updatedAt"]),
              ...(terminal.activity.approval ? { approval: fields(terminal.activity.approval, ["state"]) } : {}),
            } : null })),
          coordinator: {
            running: Boolean(
              owner?.pid &&
              isProcessAlive(owner.pid) &&
              (owner.allProjects || projects.includes(owner.project)),
            ),
          },
          agents: agents.map((agent) => ({
            ...fields(agent, [
              "agentId",
              "project",
              "agentType",
              "displayName",
              "runtime",
              "model",
              "effectiveStatus",
              "quality",
              "stale",
              "lastSeenAt",
            ]),
            channel: channelIdentity(agent.channel),
          })),
          tasks: records ? tasks.map((task, index) => recordTask(task, observations[index]))
            : await Promise.all(tasks.map((task, index) => projectTask(task, false, observations[index], summaries ? "summary" : includeTaskText !== "false"))),
          taskTextIncluded: includeTaskText !== "false",
          recordsIncluded: records,
          taskRange, recentDays: range?.days,
          ...(range ? { recentHasMore: collections.some(collection => collection.recentHasMore), recentLimit } : {}),
          executionObservationsIncluded: includeExecutionObservations === "true",
          packetsIncluded: loadPackets,
          packets: !loadPackets ? undefined : packets.map((packet) => ({
            ...fields(packet, [
              "id",
              "project",
              "kind",
              "title",
              "sender",
              "createdAt",
              "bodyPreview",
            ]),
            ...(records ? recordPacketIdentity(packet) : packetIdentity(packet)),
          })),
          packetLimit: !loadPackets || pagedRecords ? undefined : 100,
        };
        if (pagedRecords) {
          const selection = selectWorkRecords(snapshot, panelRange, recordFilter, recordWindows);
          // Ignore observation timestamps and agent heartbeats. Changes to rows,
          // grouping, search matches or presentation order invalidate an append.
          const digest = createHash("sha256");
          for (const item of selection.ordered) {
            digest.update(JSON.stringify([item.key, item.updatedAt, item.focus?.key, item.workStatus,
              recordEntries(item).map(entry => [entry.key, entry.revision, entry.title, entry.status,
                entry.summary, entry.bodyPreview, entry.reviewDecision, entry.execution, entry.needsInput, entry.run, entry.progress])]));
          }
          const version = digest.update(JSON.stringify([selection.filtered.map(item => item.key), selection.attention, recordFilter])).digest("hex");
          if (recordOffset && url.searchParams.get("recordVersion") !== version)
            return send(409, { error: "Task records changed. Refresh before loading the next page.", errorCode: "record_page_changed" });
          return send(200, projectRecordPage(snapshot, selection, { offset: recordOffset, limit: recordLimit, version, filter: recordFilter }));
        }
        if (!progressive) return send(200, snapshot);
        if (response.destroyed) return;
        // Both frames describe the same sorted task list. Only in-progress
        // tasks have a second observation, in their original order.
        response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8" });
        response.write(JSON.stringify(snapshot) + "\n");
        const activeObservations = await observe(observedTasks);
        if (!response.destroyed) response.end(JSON.stringify(activeObservations) + "\n");
        return;
      }
      if (url.pathname === "/api/packet") {
        const id = url.searchParams.get("id");
        if (!id || !/^[a-z0-9-]{1,80}$/i.test(id))
          return send(400, { error: "Invalid packet ID" });
        const packet = await getPacket(root, project, id);
        return send(200, {
          ...fields(packet, [
            "id",
            "project",
            "kind",
            "title",
            "sender",
            "createdAt",
            "body",
          ]),
          ...packetIdentity(packet),
        });
      }
      send(404, { error: "Not found" });
    } catch {
      if (response.headersSent) response.destroy();
      else send(500, { error: "Unable to read local CLI Link state" });
    } finally {
      if (mutation) {
        activeControls--;
        if (workflowControl) activeWorkflowControls--;
        invalidateTerminalReads(workflowControl, keepSettled);
      }
    }
  });
  let wakeMonitor, inboxMonitor, diagnosticsMonitor, scheduleMonitor, updateTimer;
  server.once("listening", () => {
    if (readOnly || geminiOnly) return;
    sessionPanelStart = stat(path.join(root, ".runtime", "session-access.json"))
      .then(() => import("./session-reader.mjs"))
      .then(async reader => {
        if (reader.sharingActive(await reader.readSessionAccessPolicy(root))) await prepareSessionPanel();
      }).catch(() => {});
    wakeMonitor = desktopWakeService.monitor(root);
    inboxMonitor = terminalService.monitor?.(root);
    diagnosticsMonitor = diagnosticsService.monitor?.(root);
    scheduleMonitor = scheduleService.monitor?.(root);
    if (updateService.getStatus().configured) {
      updateService.check();
      updateTimer = setInterval(() => updateService.check(), 24 * 60 * 60 * 1000);
      updateTimer.unref();
    }
  });
  let backgroundClose;
  // HTTP close callbacks do not wait for async event listeners. The host awaits
  // this same drain before releasing its identity or exiting.
  server.closeBackground = () => backgroundClose ??= (async () => {
    clearInterval(updateTimer);
    invalidateTerminalReads();
    const drains = [wakeMonitor, inboxMonitor, diagnosticsMonitor, scheduleMonitor, updateService, displayProcesses]
      .map(async service => { await service?.close(); });
    const results = await Promise.allSettled([...drains, sessionPanelStart]);
    const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, "Dashboard background shutdown failed");
  })();
  server.once("close", () => { server.closeBackground().catch(() => {}); });
  server.requestTimeout = 15000;
  server.activeControls = () => activeControls;
  return server;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const options = {
    root:
      process.env.KELIVO_BRIDGE_ROOT || path.resolve(directory, "../../shared"),
    project: "default",
    port: 4318,
    readOnly: false,
  };
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    if (key === "--read-only") { options.readOnly = true; continue; }
    if (key === "--update-repository" && args[index + 1]) { options.updateRepository = args[++index]; continue; }
    if (!["--root", "--project", "--port"].includes(key) || !args[index + 1])
      throw new Error(
        "Usage: node src/dashboard.mjs [--root PATH] [--project ID] [--port NUMBER] [--read-only] [--update-repository OWNER/REPO]",
      );
    options[key.slice(2)] =
      key === "--port" ? Number(args[++index]) : args[++index];
  }
  if (
    !Number.isInteger(options.port) ||
    options.port < 1 ||
    options.port > 65535
  )
    throw new Error("Invalid port");
  const server = createDashboard(options);
  server.on("error", (error) => {
    console.error(
      error.code === "EADDRINUSE"
        ? "Port is in use; choose another --port."
        : "Dashboard failed to start.",
    );
    process.exitCode = 1;
  });
  server.listen(options.port, "127.0.0.1", () =>
    console.log(
      JSON.stringify({
        url: `http://127.0.0.1:${options.port}`,
        project: options.project,
        readOnly: options.readOnly,
      }),
    ),
  );
}
