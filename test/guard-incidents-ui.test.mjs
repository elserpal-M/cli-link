import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../web/guard-incidents.js", import.meta.url), "utf8");
test("incident cards translate known causes and never render an unknown provider description", () => {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.textContent = ""; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
  }
  const context = vm.createContext({ document: { createElement: tag => new Element(tag) }, URLSearchParams });
  vm.runInContext(source.replace(/^import .*$/gm, "").replace(/^export /gm, "") + `
    globalThis.render = values => {
      rows = values; channel = {value: ""}; windowChoice = {value: ""};
      list = document.createElement("div"); translate = text => incidentTranslations[text] ?? text;
      paint(); return list;
    };`, context);
  const values = ["IMAGE_SAFETY", "BLOCKLIST", null, "PRIVATE<script>", "constructor"].map((reason, index) => ({
    id: String(index), at: "2026-11-30T00:00:00Z", client: "antigravity-cli", windowId: "demo", code: "safety_policy", reason }));
  const walk = node => [node.textContent, ...node.children.flatMap(walk)];
  const text = walk(context.render(values));
  assert.ok(text.includes("图片安全过滤")); assert.ok(text.includes("命中屏蔽词规则"));
  assert.equal(text.filter(value => value === "未提供具体原因").length, 3);
  assert.doesNotMatch(text.join("\n"), /PRIVATE|<script>|constructor/);
});
