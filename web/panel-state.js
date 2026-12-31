// Client store for the presentation-only panel state: recent-use ordering,
// manual order and archived rows. Writes are desired-state and idempotent; they
// never start, stop or mutate a task.
import { readPanelState, writePanelState } from "/client.js";
import { emptyPanelState, normalizePanelState } from "/panel-order.js";

export function createPanelStore({ onChange, onError }) {
  let state = emptyPanelState();
  let loaded = false;
  let loading = null;
  let writeError = null;
  const busy = new Set();
  const notify = () => onChange?.();
  const adopt = (value) => {
    const next = normalizePanelState(value);
    // A stale response must not roll back a newer confirmed write.
    const changed = !loaded || next.revision > state.revision;
    if (changed) state = next;
    loaded = true;
    if (changed) notify();
  };

  function load() {
    if (loading) return loading;
    loading = (async () => {
      try {
        adopt(await readPanelState());
        onError?.(writeError);
        return true;
      } catch (failure) {
        onError?.(failure.message);
        return false;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  async function send(scope, body) {
    if (busy.has(scope)) return false;
    busy.add(scope);
    notify();
    try {
      adopt(await writePanelState({ scope, ...body }));
      writeError = null;
      onError?.(null);
      return true;
    } catch (failure) {
      // Never show an unconfirmed archive or order: report it and re-read the
      // authoritative state.
      writeError = failure.message;
      onError?.(writeError);
      await load();
      return false;
    } finally {
      busy.delete(scope);
      notify();
    }
  }

  return {
    get state() {
      return state;
    },
    get loaded() {
      return loaded;
    },
    isBusy: (scope) => busy.has(scope),
    load,
    ensure: () => (loaded || loading ? loading : load()),
    touch: (scope, key) => send(scope, { action: "touch", key, usedAt: new Date().toISOString() }),
    archive: (scope, key, archived) => send(scope, { action: "archive", key, archived }),
    order: (scope, order) => send(scope, { action: "order", order }),
    recent: (scope) => send(scope, { action: "recent" }),
    range: (days) => send("work", { action: "range", days }),
  };
}
