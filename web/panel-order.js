// Presentation ordering and archive helpers for the workbench and CLI lists.
// Pure functions only, with no imports, so the same logic runs in the browser
// and in a focused test.

const SCOPES = ["work", "terminals"];

export function emptyScope() {
  return { sortMode: "recent", order: [], items: {} };
}

export function emptyPanelState() {
  return { revision: 0, work: { ...emptyScope(), recentDays: 30 }, terminals: emptyScope() };
}

// The dashboard never trusts a partial response for presentation state: an
// unreadable field falls back to the automatic order instead of hiding rows.
export function normalizePanelState(value) {
  const state = emptyPanelState();
  if (!value || typeof value !== "object") return state;
  if (Number.isSafeInteger(value.revision) && value.revision >= 0) state.revision = value.revision;
  for (const scope of SCOPES) {
    const source = value[scope];
    if (!source || typeof source !== "object") continue;
    const target = state[scope];
    if (scope === "work" && Number.isSafeInteger(source.recentDays) && source.recentDays >= 0 && source.recentDays <= 3650)
      target.recentDays = source.recentDays;
    if (source.sortMode === "manual") target.sortMode = "manual";
    if (Array.isArray(source.order))
      target.order = [...new Set(source.order.filter((key) => typeof key === "string" && key))];
    if (source.items && typeof source.items === "object")
      for (const [key, entry] of Object.entries(source.items)) {
        if (!key || !entry || typeof entry !== "object") continue;
        target.items[key] = {
          archived: entry.archived === true,
          lastUsedAt: typeof entry.lastUsedAt === "string" && entry.lastUsedAt ? entry.lastUsedAt : null,
        };
      }
  }
  return state;
}

export function panelEntry(state, scope, key) {
  return state?.[scope]?.items?.[key] || null;
}

export function isArchived(state, scope, key) {
  return panelEntry(state, scope, key)?.archived === true;
}

export function presentationUsedAt(state, scope, key) {
  return panelEntry(state, scope, key)?.lastUsedAt || null;
}

export function sortMode(state, scope) {
  return state?.[scope]?.sortMode === "manual" ? "manual" : "recent";
}

export function timeValue(value) {
  const parsed = typeof value === "string" && value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(parsed) ? null : parsed;
}

// Latest of the given timestamps, ignoring anything unparseable.
export function latest(...values) {
  let best = null;
  let bestValue = null;
  for (const value of values.flat()) {
    const parsed = timeValue(value);
    if (parsed === null) continue;
    if (bestValue === null || parsed > bestValue) {
      best = value;
      bestValue = parsed;
    }
  }
  return best;
}

// Work records follow their actual updates; opening a record cannot reorder the
// journal. Windows also include recent use. Ties stay stable by key.
export function sortEntries(entries, { state, scope, keyOf, activityOf }) {
  const mode = sortMode(state, scope);
  const rank = new Map((mode === "manual" ? state[scope].order : []).map((key, index) => [key, index]));
  const usedTime = row => {
    if (row.time === undefined) row.time = timeValue(latest(activityOf(row.entry),
      scope === "work" ? null : presentationUsedAt(state, scope, row.key)));
    return row.time;
  };
  return entries
    .map((entry, index) => ({ entry, index, key: keyOf(entry) }))
    .sort((a, b) => {
      if (mode === "manual") {
        const left = rank.has(a.key) ? rank.get(a.key) : Number.MAX_SAFE_INTEGER;
        const right = rank.has(b.key) ? rank.get(b.key) : Number.MAX_SAFE_INTEGER;
        if (left !== right) return left - right;
      }
      const first = usedTime(a);
      const second = usedTime(b);
      if (first !== second) return (second ?? -1) - (first ?? -1);
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return a.index - b.index;
    })
    .map((item) => item.entry);
}

// Every key the panel should keep, in display order: what is on screen now,
// then entries the saved order still remembers.
export function completeKeys(currentKeys, storedOrder = []) {
  return [...new Set([...currentKeys, ...storedOrder.filter((key) => typeof key === "string" && key)])];
}

// Reordering a filtered subset only moves that subset: hidden and archived
// entries keep their slots in the complete order.
export function mergeVisibleOrder(allKeys, visibleOrder) {
  const complete = [...new Set(allKeys)];
  const known = new Set(complete);
  const moved = [...new Set(visibleOrder)].filter((key) => known.has(key));
  const slots = new Set(moved);
  let next = 0;
  const result = complete.map((key) => (slots.has(key) ? moved[next++] : key));
  return [...new Set([...result, ...visibleOrder.filter((key) => !known.has(key))])];
}

export function moveKey(keys, key, delta) {
  const order = [...keys];
  const from = order.indexOf(key);
  if (from < 0) return order;
  const to = Math.min(order.length - 1, Math.max(0, from + delta));
  if (to === from) return order;
  order.splice(from, 1);
  order.splice(to, 0, key);
  return order;
}

// Drop "before" the target row, or after it when the pointer is past its middle.
export function insertKey(keys, key, targetKey, after = false) {
  const order = keys.filter((entry) => entry !== key);
  const index = order.indexOf(targetKey);
  if (index < 0) return [...keys];
  order.splice(after ? index + 1 : index, 0, key);
  return order;
}
