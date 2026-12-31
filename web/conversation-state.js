// Selection is a reviewed snapshot. Refreshes must never substitute new versions
// or add newly matching conversations to an operation already being confirmed.
export function planConversationOperation(rows, action, requestId) {
  if (!["archive", "restore", "delete"].includes(action)) throw new Error("invalid_operation");
  const chosen = rows.filter(row => row.canManage && row.target &&
    (action === "delete" || (action === "archive" ? row.state !== "archived" : row.state === "archived")));
  if (!chosen.length || chosen.length > 50 || new Set(chosen.map(row => row.key)).size !== chosen.length) throw new Error("invalid_selection");
  return { input: { requestId, action, targets: chosen.map(row => structuredClone(row.target)),
    ...(action === "delete" ? { confirmation: "DELETE_CONVERSATIONS" } : {}) },
    labels: chosen.map(row => ({ key: row.key, sessionId: row.sessionId, title: row.title || row.sessionId })) };
}

export function checkedConversationResult(plan, result) {
  if (!result || result.requestId !== plan.input.requestId || result.action !== plan.input.action ||
    !Array.isArray(result.items) || result.items.length !== plan.input.targets.length) return null;
  const seen = new Set();
  for (const item of result.items) {
    const target = plan.input.targets.find(target => target.key === item.key);
    if (!target || target.sessionId !== item.sessionId || seen.has(item.key) ||
      !["completed", "failed", "pending", "prepared", "uncertain"].includes(item.state)) return null;
    seen.add(item.key);
  }
  const done = result.items.filter(item => item.state === "completed").length;
  const unresolved = result.items.some(item => !["completed", "failed"].includes(item.state));
  const state = done === result.items.length ? "completed" : unresolved ? "unconfirmed" : done ? "partial" : "failed";
  return { ...result, state, done, total: result.items.length };
}

export function readSavedConversationOperation(value) {
  try {
    const saved = JSON.parse(value);
    if (!saved || typeof saved.input?.requestId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(saved.input.requestId)
      || !["archive", "restore", "delete"].includes(saved.input.action) || !Array.isArray(saved.input.targets)
      || saved.input.targets.length < 1 || saved.input.targets.length > 50 || !Array.isArray(saved.labels)
      || saved.labels.length !== saved.input.targets.length) return null;
    if (saved.input.action === "delete" && saved.input.confirmation !== "DELETE_CONVERSATIONS") return null;
    if (new Set(saved.input.targets.map(target => target.key)).size !== saved.input.targets.length
      || new Set(saved.labels.map(label => label.key)).size !== saved.labels.length) return null;
    if (saved.input.targets.some(target => !/^[a-f0-9]{64}$/.test(target.key ?? "") || typeof target.sessionId !== "string"
      || typeof target.version !== "string" || !target.version || !Number.isInteger(target.expectedRevision) || target.expectedRevision < 1
      || typeof target.project !== "string" || !target.project || typeof target.terminalId !== "string" || !target.terminalId
      || !saved.labels.some(label => label.key === target.key && label.sessionId === target.sessionId && typeof label.title === "string"))) return null;
    return saved;
  } catch { return null; }
}
