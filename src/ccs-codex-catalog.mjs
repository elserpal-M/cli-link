import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = value => typeof value === "string" && value.trim() ? value.trim() : null;
const positive = value => {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};
const field = (row, camel, snake) => row[camel] ?? row[snake];
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const unavailable = () => Object.assign(new Error("The selected channel's Codex model catalog could not be prepared. Check its model settings and installed Codex CLI."), { code: "codex_model_catalog_unavailable" });

export function ccsCodexCatalogFormat(settings, storedMeta) {
  let meta;
  try { meta = JSON.parse(storedMeta || "{}"); } catch { /* Older optional metadata may be absent. */ }
  return meta?.apiFormat ?? meta?.api_format ?? settings.api_format ?? settings.apiFormat ?? "openai_chat";
}

export function ccsCodexModelSpecs(catalog) {
  const seen = new Set();
  return (Array.isArray(catalog?.models) ? catalog.models : []).filter(row => {
    const model = object(row) && text(row.model);
    if (!model || seen.has(model)) return false;
    seen.add(model); return true;
  }).map(row => ({ ...row, model: row.model.trim() }));
}

function officialModel(model, models) {
  const find = name => models.filter(row => text(row.slug) && name.startsWith(row.slug))
    .sort((a, b) => b.slug.length - a.slug.length)[0];
  const direct = find(model);
  if (direct) return direct;
  const namespaced = /^[A-Za-z0-9_-]+\/([^/]+)$/.exec(model);
  return namespaced ? find(namespaced[1]) : undefined;
}

// Neutral Responses fields follow CCS's catalog contract. GPT entries instead retain
// the installed CLI's own instructions and tools, including model_messages.
function neutralModel() {
  return {
    base_instructions: "You are a coding assistant. Help the user complete their software tasks accurately.",
    default_reasoning_level: "high",
    supported_reasoning_levels: [{ effort: "none", description: "Disable Thinking" }, { effort: "high", description: "Enabled Thinking" }],
    shell_type: "shell_command", supported_in_api: true, supports_reasoning_summaries: true,
    default_reasoning_summary: "none", support_verbosity: false,
    truncation_policy: { mode: "bytes", limit: 10000 }, supports_parallel_tool_calls: false,
    supports_image_detail_original: false, effective_context_window_percent: 95,
    experimental_supported_tools: [], input_modalities: ["text", "image"], supports_search_tool: false,
  };
}

function reasoningOverride(entry, spec) {
  const requested = field(spec, "reasoningLevels", "reasoning_levels");
  if (!Array.isArray(requested)) return;
  const supported = levels.filter(level => requested.some(value => text(value) === level));
  if (!supported.length) return;
  const descriptions = new Map((entry.supported_reasoning_levels ?? []).map(row => [row.effort, row.description]));
  entry.supported_reasoning_levels = supported.map(effort => ({ effort, description: descriptions.get(effort) ?? effort }));
  const preferred = text(field(spec, "defaultReasoningLevel", "default_reasoning_level"));
  entry.default_reasoning_level = supported.includes(preferred) ? preferred
    : supported.includes(entry.default_reasoning_level) ? entry.default_reasoning_level : supported.at(-1);
}

export function buildCcsCodexCatalog({ catalog, config = {}, bundledModels, format = "openai_responses" }) {
  const specs = ccsCodexModelSpecs(catalog);
  if (!specs.length) return null;
  if (!Array.isArray(bundledModels) || !bundledModels.length || bundledModels.some(row => !object(row) || !text(row.slug))) throw unavailable();
  const window = positive(config.model_context_window), limit = positive(config.model_auto_compact_token_limit);
  const nativeResponses = format === "openai_responses";
  const classic = officialModel("gpt-5.5", bundledModels);
  return { models: specs.map((spec, index) => {
    const official = format === "anthropic" ? undefined : officialModel(spec.model, bundledModels);
    const entry = structuredClone(official ?? (!nativeResponses && format !== "anthropic" && classic ? classic : neutralModel()));
    entry.slug = spec.model;
    const display = text(field(spec, "displayName", "display_name"));
    entry.display_name = display ?? (official?.slug === spec.model ? official.display_name : spec.model);
    if (!official) entry.description = entry.display_name;
    entry.priority = 1000 + index; entry.visibility = "list";
    entry.availability_nux = null; entry.upgrade = null;
    entry.supports_reasoning_summaries ??= true;
    entry.supports_parallel_tool_calls ??= false;
    const rowWindow = positive(field(spec, "contextWindow", "context_window"));
    const contextWindow = window ?? rowWindow ?? (!official ? 128000 : null);
    if (contextWindow !== null) {
      entry.context_window = contextWindow;
      entry.max_context_window = contextWindow;
    }
    if (window !== null || rowWindow !== null || limit !== null) {
      entry.auto_compact_token_limit = limit ?? Math.floor(entry.context_window * .9);
    }
    if (!official) {
      const modalities = field(spec, "inputModalities", "input_modalities");
      if (Array.isArray(modalities) && modalities.some(value => ["text", "image"].includes(value))) entry.input_modalities = [...new Set(modalities.filter(value => ["text", "image"].includes(value)))];
      const parallel = field(spec, "supportsParallelToolCalls", "supports_parallel_tool_calls");
      if (typeof parallel === "boolean") entry.supports_parallel_tool_calls = parallel;
      const instructions = text(field(spec, "baseInstructions", "base_instructions"));
      if ((nativeResponses || format === "anthropic") && instructions) entry.base_instructions = instructions;
    }
    reasoningOverride(entry, spec);
    entry.service_tiers = []; entry.additional_speed_tiers = []; entry.use_responses_lite = false;
    if (!nativeResponses) entry.supports_image_detail_original = false;
    const fast = typeof spec.fast === "boolean" ? spec.fast : catalog.officialSpeedTiers === true && Boolean(official?.service_tiers?.length);
    if (nativeResponses && fast) {
      entry.service_tiers = official?.service_tiers?.length ? structuredClone(official.service_tiers)
        : [{ id: "priority", name: "Fast", description: "Faster responses" }];
      entry.additional_speed_tiers = official?.additional_speed_tiers?.length ? [...official.additional_speed_tiers] : ["fast"];
    }
    if (nativeResponses && typeof spec.lite === "boolean") entry.use_responses_lite = spec.lite;
    return entry;
  }) };
}

// One metadata command at window preparation, only for an explicit catalog.
// It never reads account model caches or starts an app-server/polling process.
export async function readCcsCodexCatalog({ catalog, config, format, executable, home, env, exec = execute }) {
  if (!ccsCodexModelSpecs(catalog).length) return null;
  try {
    const output = await exec(executable, ["-c", "features.plugins=false", "debug", "models", "--bundled"], {
      env: { ...env, CODEX_HOME: home }, cwd: home, windowsHide: true, timeout: 10000, maxBuffer: 8 * 1024 * 1024,
    });
    const bundled = JSON.parse(output.stdout);
    return buildCcsCodexCatalog({ catalog, config, format, bundledModels: bundled.models });
  } catch { throw unavailable(); }
}
