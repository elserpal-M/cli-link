import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "./atomic-file.mjs";
import { acquireDirectoryLock } from "./lock.mjs";

const scopes = new Set(["work", "terminals"]);
const actions = new Set(["touch", "archive", "order", "recent", "range"]);
const keyPattern = /^(task|packet|terminal):([A-Za-z0-9][A-Za-z0-9._-]{0,63}):([A-Za-z0-9][A-Za-z0-9._-]{0,95})$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message) => { throw Object.assign(new Error(message), { code: "invalid_panel_request", status: 400 }); };
const location = (root) => path.resolve(root, ".runtime", "panel-state.json");
const emptyList = () => ({ sortMode: "recent", order: [], items: {} });
const emptyState = () => ({ schemaVersion: 1, revision: 0, work: { ...emptyList(), recentDays: 30 }, terminals: emptyList() });
const validDays = days => Number.isSafeInteger(days) && days >= 0 && days <= 3650;

export function parsePanelKey(key, scope) {
  const match = typeof key === "string" && keyPattern.exec(key);
  if (!match || (scope === "terminals") !== (match[1] === "terminal") ||
    (match[1] === "terminal" && !uuidPattern.test(match[3])) ||
    (match[1] === "packet" && !/^[a-z0-9-]{1,80}$/i.test(match[3]))) fail("Invalid panel item.");
  return { kind: match[1], project: match[2], id: match[3] };
}

export async function readPanelState(root) {
  const content = await readFile(location(root), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (content === null) return emptyState();
  const state = JSON.parse(content);
  if (state?.schemaVersion !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 ||
    [...scopes].some((scope) => !["recent", "manual"].includes(state[scope]?.sortMode) ||
      !Array.isArray(state[scope]?.order) || !state[scope]?.items || typeof state[scope].items !== "object" || Array.isArray(state[scope].items))) {
    throw Object.assign(new Error("Saved panel preferences are unavailable."), { code: "panel_state_unavailable", status: 503 });
  }
  if (state.work.recentDays !== undefined && !validDays(state.work.recentDays))
    throw Object.assign(new Error("Saved panel preferences are unavailable."), { code: "panel_state_unavailable", status: 503 });
  state.work.recentDays ??= 30;
  return state;
}

// Layout preferences are independent of task execution and native transcripts.
// Set operations are idempotent; concurrent changes to different items survive.
export async function updatePanelState(root, input, { validateTarget } = {}) {
  if (!input || !scopes.has(input.scope) || !actions.has(input.action)) fail("Invalid panel action.");
  const allowed = new Set(["scope", "action", ...(input.action === "touch" ? ["key", "usedAt"] :
    input.action === "archive" ? ["key", "archived"] : input.action === "order" ? ["order"] : input.action === "range" ? ["days"] : [])]);
  if (Object.keys(input).some((key) => !allowed.has(key))) fail("Invalid panel action.");
  if (["touch", "archive"].includes(input.action)) {
    parsePanelKey(input.key, input.scope);
    if (input.action === "archive" && typeof input.archived !== "boolean") fail("Choose an archive state.");
    if (input.action === "touch" && (typeof input.usedAt !== "string" || !Number.isFinite(Date.parse(input.usedAt)))) fail("Invalid use time.");
  }
  if (input.action === "order") {
    if (!Array.isArray(input.order) || input.order.length > 2000 || new Set(input.order).size !== input.order.length) fail("Invalid panel order.");
    for (const key of input.order) parsePanelKey(key, input.scope);
  }
  if (input.action === "range" && (input.scope !== "work" || !validDays(input.days))) fail("Invalid task range.");
  const file = location(root);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireDirectoryLock(file + ".lock");
  try {
    if (validateTarget && ["touch", "archive"].includes(input.action)) await validateTarget(parsePanelKey(input.key, input.scope), input);
    const state = await readPanelState(root);
    const list = state[input.scope];
    const before = JSON.stringify(list);
    if (input.action === "order") { list.order = [...input.order]; list.sortMode = "manual"; }
    else if (input.action === "recent") list.sortMode = "recent";
    else if (input.action === "range") list.recentDays = input.days;
    else {
      const item = list.items[input.key] ??= { archived: false, lastUsedAt: null };
      if (input.action === "archive") item.archived = input.archived;
      else {
        const usedAt = new Date(input.usedAt).toISOString();
        if (!item.lastUsedAt || usedAt > item.lastUsedAt) item.lastUsedAt = usedAt;
      }
    }
    if (before !== JSON.stringify(list)) {
      state.revision++;
      await atomicWrite(file, JSON.stringify(state, null, 2) + "\n");
    }
    return state;
  } finally { await release(); }
}
