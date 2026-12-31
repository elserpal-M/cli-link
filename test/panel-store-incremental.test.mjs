import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { emptyPanelState, normalizePanelState } from "../web/panel-order.js";

const source = (await readFile(new URL("../web/panel-state.js", import.meta.url), "utf8"))
  .replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, "");
test("unchanged presentation revisions retain objects without repainting; newer writes and busy state still notify", async () => {
  let value = { ...emptyPanelState(), revision: 2 }, paints = 0;
  const context = vm.createContext({ emptyPanelState, normalizePanelState,
    readPanelState: async () => structuredClone(value), writePanelState: async () => ({ ...value, revision: 4 }) });
  vm.runInContext(source, context);
  const panel = context.createPanelStore({ onChange: () => paints++ });
  await panel.load(); const saved = panel.state;
  await panel.load(); await panel.load();
  assert.equal(paints, 1); assert.equal(panel.state, saved);
  await panel.archive("work", "synthetic", true);
  assert.equal(panel.state.revision, 4); assert.equal(paints, 4, "busy, new revision, and released busy state");
  const written = panel.state;
  await panel.load();
  assert.equal(panel.state, written); assert.equal(paints, 4, "an older response cannot repaint or roll back a write");
  value = { ...value, revision: 5 };
  await panel.load(); assert.equal(panel.state.revision, 5); assert.equal(paints, 5);
});
