import { isArchived, latest, sortEntries } from "./panel-order.js";

const rowKey = (entity, project, id) => `${entity}:${project}:${id}`;
const waiting = ["pending", "waiting_on_implementation", "awaiting_review"];
const displayStatus = item => item.status === "in_progress" && item.executionObservation?.state === "interrupted" ? "interrupted" : item.status;

// Shared by the browser and the paged display API. Reviews and reports remain
// in their original project and keep both directions of legacy associations.
export function groupWorkRecords(data) {
  const projectOf = item => item?.project || data.project || "";
  const tasks = data.tasks.map(task => ({ ...task, key: rowKey("task", projectOf(task), task.id), entity: "task" }));
  const packets = (data.packets ?? []).map(packet => ({ ...packet, key: rowKey("packet", projectOf(packet), packet.id),
    entity: "packet", status: packet.kind, updatedAt: packet.createdAt }));
  if (data.recordPage) {
    // A page can omit the first parent of an ambiguous old review link. Use the
    // server's complete-catalog associations instead of regrouping that subset.
    const entries = new Map([...tasks, ...packets].map(item => [item.key, item]));
    return data.recordPage.groups.map(group => {
      const item = entries.get(group.key);
      return group.members ? { ...item, members: group.members.map(key => entries.get(key)),
        reports: group.reports.map(key => entries.get(key)), focus: entries.get(group.focus),
        workStatus: group.status, updatedAt: group.updatedAt } : item;
    });
  }
  const taskPositions = new Map(), reviewPositions = new Map();
  for (const [position, task] of tasks.entries()) {
    if (task.kind === "review") continue;
    if (!taskPositions.has(task.key)) taskPositions.set(task.key, position);
    if (task.reviewTaskId == null) continue;
    const reviewKey = rowKey("task", projectOf(task), task.reviewTaskId);
    if (!reviewPositions.has(reviewKey)) reviewPositions.set(reviewKey, position);
  }
  const reviewsByParent = new Map(), attached = new Set();
  for (const task of tasks) {
    if (task.kind !== "review") continue;
    const direct = task.parentTaskId == null ? undefined : taskPositions.get(rowKey("task", projectOf(task), task.parentTaskId));
    const position = Math.min(direct ?? Infinity, reviewPositions.get(task.key) ?? Infinity);
    if (position === Infinity) continue;
    const parent = tasks[position]; attached.add(task.key);
    if (!reviewsByParent.has(parent.key)) reviewsByParent.set(parent.key, []);
    reviewsByParent.get(parent.key).push(task);
  }
  const work = tasks.filter(task => !attached.has(task.key)).map(task => {
    const members = [task, ...(reviewsByParent.get(task.key) ?? [])];
    const focus = task.status === "completed" || task.status === "awaiting_review"
      ? members.find(entry => entry.id === task.reviewTaskId) || members.find(entry => entry.kind === "review") || task : task;
    const status = focus.kind === "review" && waiting.includes(focus.status) && task.kind !== "review" && task.status === "completed"
      ? "awaiting_review" : displayStatus(focus);
    return { ...task, members, reports: [], focus, workStatus: status };
  });
  const byTask = new Map(), byLastPacket = new Map();
  for (const group of work) for (const member of group.members) {
    byTask.set(member.key, group);
    if (!member.lastPacketId) continue;
    const key = rowKey("packet", projectOf(member), member.lastPacketId);
    if (!byLastPacket.has(key)) byLastPacket.set(key, new Set());
    byLastPacket.get(key).add(group);
  }
  const unlinked = [];
  for (const packet of packets) {
    const owner = packet.taskId && byTask.get(rowKey("task", projectOf(packet), packet.taskId));
    const otherOwners = byLastPacket.get(packet.key);
    if (owner) owner.reports.push(packet);
    for (const other of otherOwners ?? []) if (other !== owner) other.reports.push(packet);
    if (!owner && !otherOwners) unlinked.push(packet);
  }
  for (const group of work)
    group.updatedAt = [...group.members, ...group.reports].map(entry => entry.updatedAt).filter(Boolean).sort().at(-1) || group.updatedAt;
  return [...work, ...unlinked];
}

export function matchesRecordStatus(item, filter) {
  const status = item.workStatus || displayStatus(item);
  return filter === "all" || (filter === "attention" ? ["blocked", "interrupted"].includes(status) || Boolean(item.focus?.needsInput)
    : filter === "waiting" ? waiting.includes(status) : status === filter);
}

const ownerIndexes = new WeakMap();
// Reopening a task keeps the last execution for history. A new dispatch has no
// executor yet. Conversely, closing a review can put the reviewer in assignedAgentId.
const waitingForClaim = item => item.status === "pending" || item.status === "waiting_on_implementation"
  || (item.status === "blocked" && item.targetAgentId && item.targetAgentId !== item.execution?.agentId);
function idFor(item) {
  if (waitingForClaim(item)) return item.targetAgentId || item.assignedAgentId;
  if (item.status && item.execution?.agentId) return item.execution.agentId;
  return item.assignedAgentId || item.targetAgentId || item.execution?.agentId;
}

function recordOwner(records, id, project, allowUnscoped) {
  if (!records || !id) return undefined;
  let index = ownerIndexes.get(records);
  if (!index) {
    index = new Map();
    for (const [position, record] of records.entries()) {
      const { agentId, project } = record;
      if (!agentId) continue;
      let owner = index.get(agentId);
      if (!owner) index.set(agentId, owner = { projects: new Map() });
      const entry = { record, position };
      if (!owner.projects.has(project)) owner.projects.set(project, entry);
      if (!project && !owner.unscoped) owner.unscoped = entry;
    }
    ownerIndexes.set(records, index);
  }
  const owner = index.get(id), exact = owner?.projects.get(project), fallback = allowUnscoped && owner?.unscoped;
  return exact && (!fallback || exact.position < fallback.position) ? exact.record : fallback?.record;
}

export function recordExecutor(item, data) {
  const id = idFor(item);
  if (!id) return null;
  return recordOwner(data?.agents, id, item.project || data?.project || "", true)
    || (!waitingForClaim(item) && item.execution?.agentId === id ? item.execution : null);
}

export function recordWindow(item, data, windows) {
  const id = idFor(item);
  return id ? recordOwner(windows ?? data?.terminals, id, item.project || data?.project || "", false) : null;
}

export function recordEntries(item) {
  const members = item.members?.[0]?.key && item.members[0].key === item.key ? item.members : [item, ...(item.members ?? [])];
  return item.reports?.length ? [...members, ...item.reports] : members;
}

// Executions only persist the stable ID and runtime, not registration capabilities.
export function isGeminiWebExecutor(executor, id = executor?.agentId) {
  return /^gemini-[a-f0-9]{24}$/.test(id)
    && (!executor?.agentType || executor.agentType === "system")
    && (!executor?.runtime || executor.runtime === "external");
}

export function matchesRecordClient(item, client, data, windows) {
  if (client === "all") return true;
  return recordEntries(item).some(entry => {
    const executor = (!waitingForClaim(entry) && entry.execution) || recordExecutor(entry, data) || recordWindow(entry, data, windows);
    const agentId = executor?.agentId || idFor(entry);
    const type = executor?.runtime === "desktop" ? "desktop"
      : executor?.agentType === "antigravity" && agentId?.startsWith("agy-app-") ? "antigravity-app"
      : isGeminiWebExecutor(executor, agentId) ? "gemini-web"
      : executor?.agentType;
    return type === client;
  });
}

export function orderWorkRecords(items, panelState) {
  return sortEntries(items, { state: panelState, scope: "work", keyOf: item => item.key,
    activityOf: item => latest([item.updatedAt, ...(item.members ?? []).map(entry => entry.updatedAt), ...(item.reports ?? []).map(entry => entry.createdAt)]) });
}

export function recordFilterFromParams(params) {
  return { query: params.get("recordQuery") ?? "", client: params.get("recordClient") ?? "all",
    status: params.get("recordStatus") ?? "all", type: params.get("recordType") ?? "all",
    project: params.get("recordProject") ?? "", archived: params.get("recordArchived") === "true" };
}

export function filterWorkRecords(ordered, data, panelState, filter, windows) {
  const projectOf = item => item.project || data.project || "";
  const query = filter.query.toLowerCase();
  return ordered.filter(item => (filter.archived || !isArchived(panelState, "work", item.key))
      && (!filter.project || projectOf(item) === filter.project)
      && (filter.type === "all" || (filter.type === "with_review" ? item.members?.some(entry => entry.kind === "review") && item.kind !== "review"
        : filter.type === "standalone_reviews" ? item.entity === "task" && item.kind === "review" : item.entity === "packet"))
      && matchesRecordClient(item, filter.client, data, windows)
      && (!query || recordEntries(item).flatMap(entry => {
        const terminal = recordWindow(entry, data, windows);
        return [entry.title, entry.summary, entry.bodyPreview, entry.id, idFor(entry), projectOf(entry), terminal?.title, terminal?.nativeSessionId];
      }).filter(Boolean).join(" ").toLowerCase().includes(query)));
}

export function selectWorkRecords(data, panelState, filter, windows = []) {
  const ordered = orderWorkRecords(groupWorkRecords(data), panelState);
  const matching = filterWorkRecords(ordered, data, panelState, filter, windows);
  return { ordered, matching, filtered: matching.filter(item => matchesRecordStatus(item, filter.status)),
    attention: matching.filter(item => matchesRecordStatus(item, "attention")).length,
    projects: [...new Set([...ordered.map(item => item.project || data.project), ...windows.map(item => item.project)].filter(Boolean))].sort() };
}

export function projectRecordPage(snapshot, selection, { offset, limit, version, filter }) {
  const page = selection.filtered.slice(offset, offset + limit), keys = new Set();
  for (const item of page) for (const entry of recordEntries(item)) keys.add(entry.key);
  return { ...snapshot,
    tasks: snapshot.tasks.filter(item => keys.has(rowKey("task", item.project || snapshot.project, item.id))),
    packets: (snapshot.packets ?? []).filter(item => keys.has(rowKey("packet", item.project || snapshot.project, item.id))),
    recordPage: { offset, limit, version, filter, total: selection.filtered.length, attention: selection.attention,
      hasMore: offset + page.length < selection.filtered.length, projects: selection.projects,
      ...(offset === 0 ? { orderKeys: selection.ordered.map(item => item.key) } : {}),
      groups: page.map(item => ({ key: item.key, ...(item.members ? { members: item.members.map(entry => entry.key),
        reports: item.reports.map(entry => entry.key), focus: item.focus.key, status: item.workStatus, updatedAt: item.updatedAt } : {}) })) } };
}

export function appendRecordPage(current, next) {
  if (!current?.recordPage || !next?.recordPage || current.recordPage.version !== next.recordPage.version
    || current.recordPage.groups.length !== next.recordPage.offset
    || JSON.stringify(current.recordPage.filter) !== JSON.stringify(next.recordPage.filter)) return null;
  const merge = (first, second) => [...new Map([...first, ...second].map(item => [`${item.project}:${item.id}`, item])).values()];
  return { ...next, tasks: merge(current.tasks, next.tasks), packets: merge(current.packets ?? [], next.packets ?? []),
    recordPage: { ...next.recordPage, offset: 0, groups: [...current.recordPage.groups, ...next.recordPage.groups],
      orderKeys: current.recordPage.orderKeys } };
}
