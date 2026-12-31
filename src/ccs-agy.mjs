const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const text = value => typeof value === "string" && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const levels = ["low", "medium", "high", "xhigh", "max"];
const labels = { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" };
const splitLabel = name => /^(.*?)( \((?:Low|Medium|High|XHigh|Max)\))$/i.exec(name);

// Match CCS 4.0.47's gateway projection; only routing interprets @effort IDs.
export function ccsAgyModels(options = {}, { variants = false } = {}) {
  const ids = [...new Set((Array.isArray(options.models) ? options.models : []).filter(text).map(id => id.trim()))];
  if (!ids.length) return undefined;
  let defaultModelId = ids.includes(options.defaultModel?.trim()) ? options.defaultModel.trim() : ids[0];
  const allowed = options.wireProtocol === "openai" ? levels : levels.slice(0, 3);
  const list = ids.flatMap(modelId => {
    const own = options.modelOptions?.[modelId], entry = { modelId };
    if (text(own?.displayName)) entry.displayName = own.displayName.trim();
    if (positive(own?.maxTokens)) {
      entry.maxTokens = own.maxTokens;
      if (positive(own.maxOutputTokens)) entry.maxOutputTokens = own.maxOutputTokens;
    }
    if (own?.supportsThinking === true) entry.supportsThinking = true;
    if (options.wireProtocol !== "openai" && own?.supportsImages === true) entry.supportsImages = true;
    const chosen = variants ? allowed.filter(level => Array.isArray(own?.effortVariants) && own.effortVariants.includes(level)) : [];
    if (!chosen.length) return [entry];
    if (modelId === defaultModelId) {
      const selected = [own?.defaultEffort, "medium", "high"].find(level => chosen.includes(level)) ?? chosen[0];
      defaultModelId = `${modelId}@${selected}`;
    }
    const name = entry.displayName ?? modelId, stem = splitLabel(name)?.[1] || name;
    return chosen.map(level => ({ ...entry, modelId: `${modelId}@${level}`, displayName: `${stem} (${labels[level]})` }));
  });
  return { defaultModelId, list };
}

export function ccsAgyRouteProtocol(row) {
  try {
    if (!row || row.category === "official") return null;
    const settings = JSON.parse(row.settings_config), options = settings.gateway ?? {};
    if (!text(settings.env?.GEMINI_API_KEY) || text(options.caCertPath)) return null;
    const protocol = options.wireProtocol ?? "genai";
    return ["genai", "openai"].includes(protocol) ? protocol : null;
  } catch { return null; }
}

export function ccsAgyRouteSettings(rows, routing) {
  const selected = rows.find(row => row.id === routing.selectedId);
  const wireProtocol = ccsAgyRouteProtocol(selected);
  if (!wireProtocol) return null;
  const options = JSON.parse(selected.settings_config).gateway ?? {};
  const models = ccsAgyModels(options, { variants: true });
  const nativeGateway = { gateway: { enabled: true, url: routing.endpoint + "/agy", wireProtocol } };
  // Genai discovers the current list from CCS. OpenAI discovery drops metadata,
  // so preserve the snapshot for this launch without changing the user's App.
  if (wireProtocol === "openai" && models) {
    nativeGateway.models = models;
    const stack = routing.stack;
    if (stack?.enabled && Array.isArray(stack.members) && object(stack.keys)) {
      for (const id of stack.members) {
        if (id === selected.id) continue;
        const row = rows.find(candidate => candidate.id === id);
        const key = Object.keys(stack.keys).find(key => stack.keys[key] === id);
        if (!key || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || ccsAgyRouteProtocol(row) !== wireProtocol) continue;
        const member = ccsAgyModels(JSON.parse(row.settings_config).gateway, { variants: true });
        for (const entry of member?.list ?? []) {
          const name = entry.displayName ?? entry.modelId, split = splitLabel(name);
          models.list.push({ ...entry, modelId: `ccs-${key}--${entry.modelId}`,
            displayName: `${split?.[1] || name}（${row.name}）${split?.[2] || ""}` });
        }
      }
    }
  }
  return { model: models?.defaultModelId ?? null, protocol: wireProtocol === "openai" ? "chat-completions" : "gemini",
    baseUrl: nativeGateway.gateway.url, key: "PROXY_MANAGED", gatewayHeaders: {}, settings: { nativeGateway } };
}
