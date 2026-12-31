import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

// Load the production dictionaries without browser-root imports or UI setup.
const definitions = await Promise.all(["app-diagnostics.js", "antigravity-app.js", "gemini-web.js", "guard-incidents.js"].map(async file => {
  const source = await readFile(new URL("../../web/" + file, import.meta.url), "utf8");
  const declaration = source.match(/export const \w+Translations = \{[\s\S]*?\n\};/);
  assert.ok(declaration, `Missing translation dictionary: ${file}`);
  return declaration[0].replace(/^export /, "");
}));
export const { appTranslations, geminiWebTranslations, incidentTranslations } =
  vm.runInNewContext(definitions.join("\n") + "\n({ appTranslations, geminiWebTranslations, incidentTranslations });");
