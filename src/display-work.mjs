// A display range never changes task state, mail receipts or native history.
export function selectRecentWork(snapshot, { cutoff, items = {}, limit = 50 } = {}) {
  const tasks = snapshot.tasks.filter(Boolean);
  const questions = new Set((snapshot.messages ?? []).filter(message => message.kind === "question"
    && message.status === "unread").map(message => message.taskId));
  const selected = new Set();
  const recent = [];
  const links = new Map();
  const connect = (a, b) => {
    if (!b) return;
    if (!links.has(a)) links.set(a, new Set());
    if (!links.has(b)) links.set(b, new Set());
    links.get(a).add(b); links.get(b).add(a);
  };
  for (const task of tasks) {
    connect(task.id, task.parentTaskId); connect(task.id, task.reviewTaskId);
    const times = [task.updatedAt, task.createdAt, task.progress?.updatedAt,
      items[`task:${task.project}:${task.id}`]?.lastUsedAt].map(Date.parse).filter(Number.isFinite);
    if (!["completed", "cancelled"].includes(task.status) || task.needsInput || questions.has(task.id)
      || Array.isArray(task.instructions) && task.instructions.some(item => item.status === "queued") || !times.length) selected.add(task.id);
    else if (!cutoff || Math.max(...times) >= cutoff) recent.push({ task, at: Math.max(...times) });
  }
  recent.sort((a, b) => b.at - a.at || a.task.id.localeCompare(b.task.id));
  for (const { task } of recent.slice(0, limit)) selected.add(task.id);
  // Keep both sides of an implementation/review group. An old parent can still
  // own a new review, and an old review can carry an unresolved decision.
  for (const id of selected) for (const linked of links.get(id) ?? []) selected.add(linked);
  return { tasks: tasks.filter(task => selected.has(task.id)), hasMore: recent.some(({ task }) => !selected.has(task.id)) };
}
