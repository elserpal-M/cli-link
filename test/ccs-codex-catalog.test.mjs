import assert from "node:assert/strict";
import test from "node:test";
import { buildCcsCodexCatalog, ccsCodexCatalogFormat, ccsCodexModelSpecs, readCcsCodexCatalog } from "../src/ccs-codex-catalog.mjs";

const official = [
  { slug: "gpt-fixture", display_name: "Native fixture", base_instructions: "native fixture instructions", model_messages: { instructions_template: "fixture tool contract" },
    apply_patch_tool_type: "freeform", shell_type: "unified_exec", context_window: 272000, max_context_window: 1000000,
    auto_compact_token_limit: 244800, default_reasoning_level: "medium", supported_reasoning_levels: [{ effort: "medium", description: "Native medium" }],
    input_modalities: ["text", "image"], service_tiers: [{ id: "priority", name: "Native Fast", description: "Native tier" }], additional_speed_tiers: ["fast"], use_responses_lite: true },
  { slug: "gpt-fixture-mini", display_name: "Native mini", base_instructions: "mini fixture instructions", context_window: 128000, max_context_window: 128000,
    supports_reasoning_summaries: false, supports_parallel_tool_calls: true, service_tiers: [], additional_speed_tiers: [], use_responses_lite: false },
  { slug: "gpt-5.5", display_name: "Classic fixture", base_instructions: "classic fixture", shell_type: "unified_exec", apply_patch_tool_type: "freeform", context_window: 272000 },
];
const build = (models, extra = {}) => buildCcsCodexCatalog({ catalog: { models }, bundledModels: official, ...extra });

test("CCS explicit models keep ordering and first duplicate; empty catalogs do not start native metadata commands", async () => {
  const rows = [{ model: " first " }, null, { model: "first", fast: true }, { model: "second", fast: false }, { model: "" }];
  assert.deepEqual(ccsCodexModelSpecs({ models: rows }), [{ model: "first" }, { model: "second", fast: false }]);
  assert.equal(build([]), null);
  assert.equal(await readCcsCodexCatalog({ catalog: {}, exec: () => assert.fail("No catalog means no subprocess") }), null);
});

test("official aliases retain native prompts and tools while account speed defaults are removed", () => {
  const before = structuredClone(official);
  const { models } = build([{ model: "gpt-fixture" }, { model: "openai/gpt-fixture-mini-v2", displayName: "Small" }]);
  assert.equal(models[0].base_instructions, official[0].base_instructions);
  assert.deepEqual(models[0].model_messages, official[0].model_messages);
  assert.equal(models[0].apply_patch_tool_type, "freeform");
  assert.equal(models[0].max_context_window, 1000000);
  assert.equal(models[0].auto_compact_token_limit, 244800);
  assert.equal(models[0].use_responses_lite, false);
  assert.deepEqual(models[0].service_tiers, []);
  assert.equal(models[1].base_instructions, official[1].base_instructions);
  assert.equal(models[1].display_name, "Small");
  assert.equal(models[1].supports_reasoning_summaries, false);
  assert.equal(models[1].supports_parallel_tool_calls, true);
  assert.deepEqual(official, before);
});

test("explicit context changes update both the maximum and compaction threshold", () => {
  const model = { model: "gpt-fixture", contextWindow: "1000000" };
  let row = build([model]).models[0];
  assert.equal(row.context_window, 1000000); assert.equal(row.max_context_window, 1000000);
  assert.equal(row.auto_compact_token_limit, 900000);
  row = build([model], { config: { model_context_window: 600000, model_auto_compact_token_limit: 300000 } }).models[0];
  assert.equal(row.context_window, 600000); assert.equal(row.max_context_window, 600000);
  assert.equal(row.auto_compact_token_limit, 300000);
});

test("per-model Fast and Lite retain explicit false and override legacy official tiers", () => {
  const catalog = { officialSpeedTiers: true, models: [
    { model: "gpt-fixture", fast: false, lite: false },
    { model: "gpt-fixture-mini", fast: true, lite: true },
    { model: "custom", fast: true },
  ] };
  const { models } = buildCcsCodexCatalog({ catalog, bundledModels: official });
  assert.deepEqual(models[0].additional_speed_tiers, []); assert.equal(models[0].use_responses_lite, false);
  assert.deepEqual(models[1].additional_speed_tiers, ["fast"]); assert.equal(models[1].use_responses_lite, true);
  assert.deepEqual(models[2].service_tiers, [{ id: "priority", name: "Fast", description: "Faster responses" }]);
  assert.equal(models[2].use_responses_lite, false);
  const legacy = buildCcsCodexCatalog({ catalog: { officialSpeedTiers: true, models: [{ model: "gpt-fixture" }] }, bundledModels: official });
  assert.deepEqual(legacy.models[0].service_tiers, official[0].service_tiers);
});

test("unknown Responses models preserve declared capabilities without inheriting another model identity", () => {
  const row = build([{ model: "vendor-custom", display_name: "Vendor model", context_window: 500000,
    input_modalities: ["text"], supports_parallel_tool_calls: false, base_instructions: "Fixture vendor identity",
    reasoning_levels: ["low", "high", "invalid"], default_reasoning_level: "low" }]).models[0];
  assert.equal(row.base_instructions, "Fixture vendor identity"); assert.equal(row.shell_type, "shell_command");
  assert.equal(row.apply_patch_tool_type, undefined); assert.deepEqual(row.input_modalities, ["text"]);
  assert.equal(row.supports_parallel_tool_calls, false); assert.equal(row.default_reasoning_level, "low");
  assert.deepEqual(row.supported_reasoning_levels.map(x => x.effort), ["low", "high"]);
  assert.equal(row.auto_compact_token_limit, 450000);
});

test("converted protocols do not advertise Responses Lite or native Fast", () => {
  for (const format of ["openai_chat", "anthropic"]) {
    const row = build([{ model: "gpt-fixture", fast: true, lite: true }], { format }).models[0];
    assert.equal(row.use_responses_lite, false); assert.deepEqual(row.service_tiers, []);
    assert.equal(row.supports_image_detail_original, false);
    if (format === "anthropic") { assert.equal(row.apply_patch_tool_type, undefined); assert.equal(row.shell_type, "shell_command"); }
    else assert.equal(row.apply_patch_tool_type, "freeform");
  }
  assert.equal(build([{ model: "custom" }], { format: "openai_chat" }).models[0].base_instructions, "classic fixture");
});

test("catalog format follows CCS metadata, snake-case settings, then camel-case settings", () => {
  assert.equal(ccsCodexCatalogFormat({}, '{"apiFormat":"anthropic"}'), "anthropic");
  assert.equal(ccsCodexCatalogFormat({ apiFormat: "openai_responses" }, '{"apiFormat":"anthropic"}'), "anthropic");
  assert.equal(ccsCodexCatalogFormat({ api_format: "anthropic", apiFormat: "openai_responses" }, null), "anthropic");
  assert.equal(ccsCodexCatalogFormat({}, "not json"), "openai_chat");
  assert.equal(ccsCodexCatalogFormat({}, "null"), "openai_chat");
});

test("metadata reader pins bundled mode and isolated home, with sanitized failures", async () => {
  let calls = 0;
  const params = { catalog: { models: [{ model: "gpt-fixture", lite: false }] }, executable: "fixture-codex", home: "fixture-home", env: { CODEX_HOME: "wrong-home" } };
  const result = await readCcsCodexCatalog({ ...params, exec: async (executable, args, options) => {
    calls++; assert.equal(executable, "fixture-codex");
    assert.deepEqual(args, ["-c", "features.plugins=false", "debug", "models", "--bundled"]);
    assert.equal(options.env.CODEX_HOME, "fixture-home"); assert.equal(options.cwd, "fixture-home");
    assert.equal(options.windowsHide, true); assert.equal(options.timeout, 10000);
    return { stdout: JSON.stringify({ models: official }) };
  } });
  assert.equal(calls, 1); assert.equal(result.models[0].use_responses_lite, false);
  await assert.rejects(readCcsCodexCatalog({ ...params, exec: async () => { throw new Error("private-synthetic-secret"); } }), error => {
    assert.equal(error.code, "codex_model_catalog_unavailable"); assert.doesNotMatch(error.message, /private-synthetic/); return true;
  });
});
