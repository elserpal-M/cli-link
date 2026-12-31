import { stripVTControlCharacters } from "node:util";

const STAGES = new Set(["starting", "initialized", "model_response", "tool_use", "result", "verifying", "completed", "failed", "interrupted"]);
const CATEGORIES = new Set(["initialization", "response", "read", "search", "edit", "command", "tool", "other", "result", "verifying", "completed", "failed", "interrupted"]);
const MAX_EVENTS = 80;
const MAX_OUTPUT_CHARS = 24000;
const MAX_LINE_CHARS = 1024 * 1024;
const CHECKPOINT_LIMITS = { summary: 1600, verification: 1000, nextAction: 700 };
const MAX_CHECKPOINT_TEXT_CHARS = 24000;
const OUTCOMES = new Set(["done", "approved", "changes_requested", "needs_input", "blocked"]);

export function redact(text) {
  return String(text)
    .replace(/\b(?:sk-|ghp_|github_pat_|xox[bp]-)[A-Za-z0-9_-]{12,}/g, "[redacted-token]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|password|access_token|secret)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]");
}

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const publicChannel = (channel) => channel == null || ["final", "commentary"].includes(channel);
const cleanText = (text) => redact(stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")).trim();
function timestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function normalizeModel(value) {
  if (typeof value !== "string") return null;
  const model = value.trim();
  if (model.length > 120 || redact(model) !== model) return null;
  // Report public model identifiers only; unknown provider metadata stays out of state.
  return /^(?:claude|gpt|codex|gemini|deepseek|qwen|llama|mistral|glm|kimi|o[134]|opus|sonnet|haiku)(?:[._-][a-z0-9]+)*$|^(?:auto|default)$/i.test(model) ? model : null;
}

export function projectCheckpoint(input) {
  if (!object(input)) return null;
  const checkpoint = {};
  for (const [key, limit] of Object.entries(CHECKPOINT_LIMITS)) {
    const value = input[key] === undefined && key !== "summary" ? "" : input[key];
    if (typeof value !== "string" || value.length > limit) return null;
    const text = cleanText(value);
    if (text.length > limit || (key === "summary" && !text)) return null;
    checkpoint[key] = text;
  }
  return checkpoint;
}

// This is also the storage boundary: callers cannot smuggle raw event fields into state.
export function projectProgress(input) {
  if (!object(input) || input.schemaVersion !== 1 || !STAGES.has(input.stage)) return null;
  const startedAt = timestamp(input.startedAt);
  const updatedAt = timestamp(input.updatedAt);
  if (!startedAt || !updatedAt) return null;
  const events = (Array.isArray(input.events) ? input.events : []).flatMap((event) => {
    const at = timestamp(event?.at);
    return object(event) && Number.isSafeInteger(event.sequence) && event.sequence > 0 && at && CATEGORIES.has(event.category)
      ? [{ sequence: event.sequence, at, category: event.category }] : [];
  }).slice(-MAX_EVENTS);
  const reportedModel = normalizeModel(input.reportedModel);
  return {
    schemaVersion: 1, startedAt, updatedAt,
    elapsedMs: Math.max(0, Date.parse(updatedAt) - Date.parse(startedAt)),
    stage: input.stage, assistantMessages: count(input.assistantMessages), toolCalls: count(input.toolCalls),
    resultSeen: input.resultSeen === true, events,
    ...(reportedModel ? { reportedModel } : {}),
  };
}

export function projectTerminalOutput(input) {
  if (!object(input) || input.schemaVersion !== 1) return null;
  const entries = (Array.isArray(input.entries) ? input.entries : []).flatMap((entry) => {
    const at = timestamp(entry?.at);
    if (!object(entry) || !Number.isSafeInteger(entry.sequence) || entry.sequence <= 0 || !at
      || !["assistant", "result"].includes(entry.category) || typeof entry.text !== "string") return [];
    const text = cleanText(entry.text);
    return text ? [{ sequence: entry.sequence, at, category: entry.category, text }] : [];
  }).slice(-MAX_EVENTS);
  let remaining = MAX_OUTPUT_CHARS;
  for (let index = entries.length - 1; index >= 0; index--) {
    entries[index].text = entries[index].text.slice(-remaining).replace(/^[\uDC00-\uDFFF]/, "");
    remaining -= entries[index].text.length;
    if (!remaining) { entries.splice(0, index); break; }
  }
  return { schemaVersion: 1, entries };
}

function toolCategory(name) {
  switch (name) {
    case "Read": return "read";
    case "Glob": case "Grep": case "WebSearch": case "WebFetch": return "search";
    case "Edit": case "MultiEdit": case "Write": return "edit";
    case "Bash": return "command";
    case "Task": case "Agent": return "tool";
    default: return "other";
  }
}

function codexToolCategory(type) {
  switch (type) {
    case "command_execution": return "command";
    case "file_change": return "edit";
    case "web_search": return "search";
    case "mcp_tool_call": return "other";
    default: return null;
  }
}

function publicText(value) {
  if (typeof value !== "string") return "";
  try {
    const payload = JSON.parse(value);
    return object(payload) && OUTCOMES.has(payload.outcome) && typeof payload.summary === "string" ? payload.summary : value;
  } catch {
    return value;
  }
}

function checkpointText(value) {
  if (typeof value !== "string" || value.length > MAX_CHECKPOINT_TEXT_CHARS) return null;
  try {
    const payload = JSON.parse(value);
    return object(payload) && payload.type === "bridge_checkpoint" ? projectCheckpoint(payload) : null;
  } catch {
    return null;
  }
}

export function createProgressTracker({ onProgress, terminalOutput = false, now = Date.now } = {}) {
  const startedAt = new Date(now()).toISOString();
  const state = { schemaVersion: 1, startedAt, updatedAt: startedAt, elapsedMs: 0, stage: "starting", assistantMessages: 0, toolCalls: 0, resultSeen: false, events: [] };
  let output = { schemaVersion: 1, entries: [] };
  let checkpoint = null;
  let sequence = 0;
  let outputSequence = 0;
  let checkpointSequence = 0;
  let buffer = "";
  let droppingLine = false;
  let ended = false;
  const toolIds = new Set();
  const messageIds = new Set();
  const checkpointMessages = new Set();

  const snapshot = () => ({ ...projectProgress(state), ...(checkpoint ? { checkpoint: { ...checkpoint } } : {}),
    ...(terminalOutput ? { terminalOutput: projectTerminalOutput(output) } : {}) });
  const notify = () => {
    if (!onProgress) return;
    try { Promise.resolve(onProgress(snapshot())).catch(() => {}); } catch { /* Telemetry never changes the worker result. */ }
  };
  const touch = () => { state.updatedAt = new Date(Math.max(Date.parse(state.updatedAt), now())).toISOString(); };
  const activity = (stage, category) => {
    touch();
    state.stage = stage;
    state.events.push({ sequence: ++sequence, at: state.updatedAt, category });
    if (state.events.length > MAX_EVENTS) state.events.shift();
  };
  const appendOutput = (category, text) => {
    if (!terminalOutput || !text) return false;
    touch();
    output.entries.push({ sequence: ++outputSequence, at: state.updatedAt, category, text });
    output = projectTerminalOutput(output);
    return true;
  };
  const assistantText = (text, messageId) => {
    const projected = checkpointText(text);
    let changed = false;
    if (projected) {
      const key = messageId ? JSON.stringify([messageId, projected]) : null;
      if (!key || !checkpointMessages.has(key)) {
        if (key) checkpointMessages.add(key);
        touch();
        checkpoint = { ...projected, sequence: ++checkpointSequence, at: state.updatedAt };
        changed = true;
      }
    }
    return appendOutput("assistant", projected ? projected.summary : publicText(text)) || changed;
  };
  const tool = (id, category) => {
    if (typeof id === "string" && id) {
      if (toolIds.has(id)) return false;
      toolIds.add(id);
    }
    state.toolCalls++;
    activity("tool_use", category);
    return true;
  };
  const assistant = (id) => {
    if (typeof id === "string" && id) {
      if (messageIds.has(id)) return false;
      messageIds.add(id);
    }
    state.assistantMessages++;
    return true;
  };
  const accept = (event) => {
    if (!object(event)) return;
    let changed = false;
    const reportedModel = normalizeModel(event.model ?? event.message?.model);
    if (reportedModel && reportedModel !== state.reportedModel) { state.reportedModel = reportedModel; touch(); changed = true; }
    if ((event.type === "system" && event.subtype === "init") || event.type === "thread.started") {
      activity("initialized", "initialization"); changed = true;
    }
    if (event.type === "assistant" && (!event.message?.role || event.message.role === "assistant")) {
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      const newMessage = assistant(event.message?.id);
      const hasTool = content.some((part) => part?.type === "tool_use");
      let newTool = false;
      for (const part of content) {
        if (part?.type === "tool_use") newTool = tool(part.id, toolCategory(part.name)) || newTool;
      }
      if (newMessage && !hasTool) activity("model_response", "response");
      for (const part of content) {
        if (part?.type === "text" && publicChannel(event.channel) && publicChannel(event.message.channel))
          changed = assistantText(part.text, typeof event.message.id === "string" && event.message.id ? `claude:${event.message.id}` : null) || changed;
      }
      changed = newMessage || newTool || changed;
    }
    if (["item.started", "item.updated", "item.completed"].includes(event.type)) {
      const item = event.item;
      const category = codexToolCategory(item?.type);
      if (category && (item.id || event.type === "item.completed")) changed = tool(item.id, category) || changed;
      if (event.type === "item.completed" && item?.type === "agent_message" && assistant(item.id)) {
        activity("model_response", "response");
        if (publicChannel(event.channel) && publicChannel(item.channel))
          assistantText(item.text, typeof item.id === "string" && item.id ? `codex:${item.id}` : null);
        changed = true;
      }
    }
    // Partial Claude stream events expose tool starts without keeping their input deltas.
    if (event.type === "stream_event" && event.event?.type === "content_block_start" && event.event.content_block?.type === "tool_use") {
      const block = event.event.content_block;
      changed = tool(block.id, toolCategory(block.name)) || changed;
    }
    if (event.type === "result" || event.type === "turn.completed" || event.type === "turn.failed") {
      state.resultSeen = true;
      activity("result", "result");
      if (event.type === "result" && !event.is_error) {
        const payload = event.structured_output;
        appendOutput("result", object(payload) && OUTCOMES.has(payload.outcome) && typeof payload.summary === "string" ? payload.summary : publicText(event.result));
      }
      changed = true;
    }
    if (changed) notify();
  };
  const line = (value) => {
    if (!value.trim()) return;
    try { accept(JSON.parse(value)); } catch { /* A damaged telemetry line must not stop execution. */ }
  };
  const write = (text) => {
    if (ended || typeof text !== "string") return;
    for (const part of text.split(/(?<=\n)/)) {
      const complete = part.endsWith("\n");
      if (!droppingLine) {
        if (buffer.length + part.length > MAX_LINE_CHARS) { buffer = ""; droppingLine = true; }
        else buffer += part;
      }
      if (complete) {
        if (!droppingLine) line(buffer);
        buffer = ""; droppingLine = false;
      }
    }
  };
  const end = () => {
    if (ended) return snapshot();
    if (!droppingLine) line(buffer);
    buffer = ""; ended = true; toolIds.clear(); messageIds.clear(); checkpointMessages.clear();
    return snapshot();
  };
  const mark = (stage) => {
    if (!STAGES.has(stage)) return snapshot();
    const category = { starting: "initialization", initialized: "initialization", model_response: "response", tool_use: "other" }[stage] ?? stage;
    activity(stage, category); notify();
    return snapshot();
  };
  notify();
  return { write, end, mark, snapshot };
}
