import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { recoveryMessages, stateLabels } from "../web/recovery-guard.js";

const web = new URL("../web/", import.meta.url);
const read = file => readFileSync(new URL(file, web), "utf8");
const scripts = new Map(readdirSync(web).filter(file => file.endsWith(".js")).map(file => [file, read(file)]));

// Evaluate only the dictionary literals, not browser imports or DOM setup. Follow
// the actual spreads (including appDiagnosticTranslations via appTranslations) in source order.
const definitions = new Map();
for (const [file, source] of scripts) {
  const declaration = /^(?:export )?const (translations|dictionary|\w+Translations) = (\{[\s\S]*?^\});/gm;
  for (const [, name, literal] of source.matchAll(declaration)) {
    assert.ok(!definitions.has(name), `Duplicate dictionary ${name} in ${file}`);
    definitions.set(name, { file, literal });
  }
}
function dictionary(name) {
  const definition = definitions.get(name);
  assert.ok(definition, `Missing dictionary: ${name}`);
  if (!definition.entries) {
    const imports = {};
    for (const [, dependency] of definition.literal.matchAll(/\.\.\.(\w+Translations)\b/g))
      imports[dependency] = dictionary(dependency);
    definition.entries = vm.runInNewContext(`(${definition.literal})`, imports, { filename: definition.file });
  }
  return definition.entries;
}
const dashboard = dictionary("translations");
const terminal = dictionary("dictionary");

test("static t() calls use keys in the dictionary active on their page", () => {
  const missing = [];
  const context = vm.createContext({});
  const call = /\bt\s*\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)\s*(?=[,)])/g;
  for (const [file, source] of scripts) {
    const table = file === "terminal.js" ? terminal : dashboard;
    for (const match of source.matchAll(call)) {
      const literal = match[1];
      if (literal.startsWith("`") && literal.includes("${")) continue;
      const key = vm.runInContext(literal, context);
      if (!Object.hasOwn(table, key)) missing.push(`${file}:${source.slice(0, match.index).split("\n").length}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("dashboard text and translated attributes have Chinese entries", () => {
  for (const [, key] of read("index.html").matchAll(/\bdata-i18n(?:-title|-aria-label|-placeholder)?="([^"]+)"/g))
    assert.ok(Object.hasOwn(dashboard, key), `index.html: ${key}`);
});

test("indirect status, recovery and instruction labels resolve on the correct page", () => {
  for (const key of ["Deleted", "JSON request required", "Request too large", "Invalid JSON",
    ...Object.values(recoveryMessages), ...Object.values(stateLabels)])
    assert.ok(Object.hasOwn(dashboard, key), `Dashboard: ${key}`);
  for (const key of ["Implementation", "Review", "Research", "Coordination", "Task not found", "JSON request required",
    "This request ID was already used for a different instruction."])
    assert.ok(Object.hasOwn(terminal, key), `Terminal: ${key}`);
});

test("a dictionary does not silently overwrite one of its own keys", () => {
  // Check explicit entries before evaluation merges quoted and bare property names.
  // Different modules may intentionally share a key.
  const property = /("(?:\\.|[^"\\])*"|\b\w+)\s*:\s*"(?:\\.|[^"\\])*"/g;
  for (const [name, { literal, file }] of definitions) {
    const keys = new Set();
    for (const [, propertyName] of literal.matchAll(property)) {
      const key = propertyName.startsWith('"') ? JSON.parse(propertyName) : propertyName;
      assert.ok(!keys.has(key), `Duplicate key in ${file} (${name}): ${key}`);
      keys.add(key);
    }
  }
});

test("each Chinese translation is nonempty and preserves the English placeholder set", () => {
  const placeholders = text => new Set(text.match(/\{[^{}]+\}/g));
  for (const [name, { file }] of definitions) {
    for (const [key, value] of Object.entries(dictionary(name))) {
      const location = `${file} (${name}): ${key}`;
      assert.ok(typeof value === "string" && value.trim(), `Empty translation in ${location}`);
      assert.deepEqual(placeholders(value), placeholders(key), `Placeholder mismatch in ${location}`);
    }
  }
});
