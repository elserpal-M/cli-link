let session;

// The first line holds the list. The second contains only fresh process
// observations for that list's in-progress tasks, in the same order.
async function readSnapshotFrames(response, onSnapshot) {
  const chunks = [];
  let snapshot;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const boundary = snapshot ? -1 : chunk.indexOf("\n");
    if (boundary < 0) { chunks.push(chunk); continue; }
    chunks.push(chunk.slice(0, boundary));
    snapshot = JSON.parse(chunks.join(""));
    if (!Array.isArray(snapshot?.tasks)) throw new Error("Incomplete task list");
    chunks.length = 0;
    chunks.push(chunk.slice(boundary + 1));
    onSnapshot(snapshot);
  }
  const observations = JSON.parse(chunks.join(""));
  if (!Array.isArray(observations)) throw new Error("Incomplete task observations");
  let index = 0;
  const tasks = snapshot.tasks.map(task => task.status === "in_progress"
    ? { ...task, executionObservation: observations[index++] } : task);
  if (index !== observations.length)
    throw new Error("Incomplete task observations");
  return { ...snapshot, tasks };
}

export async function request(url, { onSnapshot, ...options } = {}) {
  const response = await fetch(url, { cache: "no-store", ...options,
    ...(onSnapshot ? { headers: { ...options.headers, Accept: "application/x-ndjson" } } : {}) });
  if (onSnapshot && response.ok && response.headers.get("Content-Type")?.startsWith("application/x-ndjson"))
    return readSnapshotFrames(response, onSnapshot);
  let body;
  try {
    body = await response.json();
  } catch {
    if (response.ok) {
      const error = new Error("The response was incomplete. Confirm the original request before making changes.");
      error.unconfirmed = true;
      throw error;
    }
    body = {};
  }
  if (!response.ok) {
    const error = new Error(body?.error || "CLI Link service is unavailable. Retry after checking its process.");
    error.status = response.status;
    error.code = body?.errorCode;
    if (error.code === "work_in_progress") error.blocker = body.blocker;
    if (typeof body?.sessionOperationNotApplied === "boolean") error.sessionOperationNotApplied = body.sessionOperationNotApplied;
    throw error;
  }
  return body;
}

async function controlRequest(url, input, signal) {
  session ??= await request("/api/session");
  if (session.readOnly) {
    session = null;
    throw new Error("Dashboard is read only");
  }
  try {
    return await request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Bridge-Token": session.controlToken },
      body: JSON.stringify(input),
      signal,
    });
  } catch (error) {
    if (error.status === 401 || error.status === 403) session = null;
    throw error;
  }
}

// Task GETs and task-control POSTs stay addressed to the item's own project, so
// reading or acting on another project's task never changes the default one.
const scoped = (url, project) =>
  project ? `${url}${url.includes("?") ? "&" : "?"}project=${encodeURIComponent(project)}` : url;

export const readTask = (id, project, { includeRelatedReports = false } = {}) => request(scoped(`/api/task?id=${encodeURIComponent(id)}${includeRelatedReports ? `&includeRelatedReports=${includeRelatedReports === "linked" ? "linked" : "true"}` : ""}`, project));
export const readPacket = (id, project) => request(scoped(`/api/packet?id=${encodeURIComponent(id)}`, project));
export const readHandoff = (id, project) => request(scoped(`/api/handoff?id=${encodeURIComponent(id)}`, project));
export const addInstruction = (input, project) => controlRequest(scoped("/api/instructions", project), input);
export const continueTask = (input, project) => controlRequest(scoped("/api/continue", project), input);
export const pauseClaim = (input, project) => controlRequest(scoped("/api/pause-claim", project), input);
export const createTask = (input) => controlRequest("/api/tasks", input);
export const readPanelState = () => request("/api/panel-state");
export const writePanelState = (input) => controlRequest("/api/panel-state", input);
export const readWorkDeletion = (target, project) => request(scoped(`/api/work/delete-preview?kind=${encodeURIComponent(target.kind)}&id=${encodeURIComponent(target.id)}`, project));
export const deleteWork = (input, project) => controlRequest(scoped("/api/work/delete", project), input);
export const setDesktopWake = (input, project) => controlRequest(scoped("/api/desktop-wake", project), input);
export const readDesktopDelivery = ({ project, agentId, threadId, receiptId, source, turnId, itemId }) =>
  request(scoped(`/api/desktop-wake?${new URLSearchParams({ agentId, threadId, ...(receiptId ? { receiptId } : {}), ...(source ? { source } : {}), ...(turnId ? { turnId } : {}), ...(itemId ? { itemId } : {}) })}`, project));
export const setDesktopRecovery = (input, project) => controlRequest(scoped("/api/desktop-recovery", project), input);
export const disconnectAppConnection = input => controlRequest("/api/antigravity-app/disconnect", input);
export const configureAppConnection = input => controlRequest("/api/antigravity-app/configure", input);
export const configureAppSettings = input => controlRequest("/api/antigravity-app/settings", input);
export const configureAppChat = input => controlRequest("/api/antigravity-app/chat", input);
// Archives or restores one connected Codex Desktop chat through the official app.
export const archiveDesktopThread = (input, project) => controlRequest(scoped("/api/desktop-archive", project), input);
export const readRecoverySessions = (query, project, client = "all") => request(scoped(`/api/recovery-sessions?${new URLSearchParams({ query, client })}`, project));
export const readRecoveryPolicy = () => request("/api/recovery-policy");
export const setRecoveryPolicy = input => controlRequest("/api/recovery-policy", input);
export const readSessionAccess = () => request("/api/session-access");
export const setSessionAccess = input => controlRequest("/api/session-access", input);
export const readConversations = (filters = {}) => request(`/api/conversations?${new URLSearchParams(filters)}`);
export const readConversation = (key, version, before) => request(`/api/conversations/${encodeURIComponent(key)}?${new URLSearchParams({ version, ...(before == null ? {} : { before }) })}`);
export const manageConversations = (input) => controlRequest("/api/conversations", input);
export const readConversationOperation = (id) => request(`/api/conversations/operations/${encodeURIComponent(id)}`);
export const setRecoverySessions = (input, project) => controlRequest(scoped("/api/recovery-sessions", project), input);
export const readDesktopDiagnostics = (query, { servicesOnly = false } = {}) => request(`/api/channel-diagnostics/desktop?query=${encodeURIComponent(query ?? "")}${servicesOnly ? "&servicesOnly=true" : ""}`);
export const readDesktopDiagnosticRecords = (id, threadId) => request(`/api/channel-diagnostics/desktop/${encodeURIComponent(id)}${threadId ? "?threadId=" + encodeURIComponent(threadId) : ""}`);
export const setDesktopDiagnostics = (input, project) => controlRequest(scoped("/api/channel-diagnostics/desktop", project), input);
export const desktopDiagnosticAction = (id, input) => controlRequest(`/api/channel-diagnostics/desktop/${encodeURIComponent(id)}`, input);
export const readChannelRoutes = () => request("/api/channel-routes");
export const setChannelRoute = (input) => controlRequest("/api/channel-routes", input);
export const readTerminalDiagnostics = (id, project) => request(scoped(`/api/terminals/${encodeURIComponent(id)}/diagnostics`, project));
export const saveTerminalHandoff = ({ id, project, revision }, handoffSettings) =>
  controlRequest(`/api/terminals/${encodeURIComponent(id)}`,
    { project, expectedRevision: revision, requestId: crypto.randomUUID(), handoffSettings });
export const checkTerminalHandoff = ({ id, project, runId, nativeSessionId }) =>
  controlRequest(`/api/terminals/${encodeURIComponent(id)}/handoff-check`, { project, expectedRunId: runId ?? null, expectedSessionId: nativeSessionId ?? null });
export const readAppDiagnostics = (conversationId, project) => request(`/api/antigravity-app/diagnostics?project=${encodeURIComponent(project)}&conversationId=${encodeURIComponent(conversationId)}`);
export const manageGeminiExtension = (action, revision) => controlRequest("/api/portable/gemini", { action, revision }, AbortSignal.timeout(15000));
export const readGeminiSessions = () => request("/api/gemini/sessions", { signal: AbortSignal.timeout(15000) });
export const disconnectGeminiSession = input => controlRequest("/api/gemini/sessions/disconnect", input, AbortSignal.timeout(15000));
export const readUpdates = () => request("/api/updates", { signal: AbortSignal.timeout(5000) });
export const checkUpdates = () => controlRequest("/api/updates/check", {});
export const installUpdate = (version) => controlRequest("/api/updates/install", { version }, AbortSignal.timeout(10000));
export const setCliChannel = (input) => controlRequest("/api/cli-channels", input);
export const createTerminal = (input) => controlRequest("/api/terminals", input);
export const pickDirectory = (input, signal) => controlRequest("/api/directories/pick", input, signal);
export const openTerminal = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/open`, input);
export const closeTerminal = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/close`, input);
export const readTerminalModels = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/models`, input);
export const configureTerminal = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/configure`, input);
export const configureTerminalNativeContact = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/native-contact`, input);
export const linkTerminalDesktop = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/desktop`, input);
export const queueTerminalDesktop = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/takeover`, input);
export const manageTerminalSession = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/session`, input);

export function submission(previous, body) {
  return previous?.body === body ? previous : { requestId: crypto.randomUUID(), body };
}
export const decideNativeApproval = (id, input) => controlRequest(`/api/terminals/${encodeURIComponent(id)}/approval`, input);
