import http from "node:http";
import https from "node:https";

const keys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
const endpoints = keys.slice(0, 3);
const localHosts = "localhost,127.0.0.1,::1";
const local = host => host === "localhost" || host === "[::1]" || /^127\./.test(host);

// Only network settings cross the CCS boundary. Credentials stay in the child
// environment or the request's private route, never public channel metadata.
export function proxyEnvironment(source = {}) {
  if (!source || typeof source !== "object") return {};
  const env = {};
  for (const key of keys) {
    const lower = key.toLowerCase();
    const name = Object.hasOwn(source, lower) ? lower : Object.keys(source).find(name => name.toUpperCase() === key);
    if (name !== undefined && typeof source[name] === "string") env[key] = env[lower] = source[name];
  }
  return env;
}

export function readCcsGlobalProxy(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get()) return null;
  return db.prepare("SELECT value FROM settings WHERE key = 'global_proxy_url'").get()?.value ?? null;
}

export function ccsProxyEnvironment(agentType, network = {}, inherited = {}, override = {}) {
  let env = proxyEnvironment(inherited);
  const card = proxyEnvironment(network.cardEnv), own = proxyEnvironment(override);
  let url;
  try {
    const raw = network.globalProxy?.trim();
    if (raw && !/[\r\n\u0000]/.test(raw)) {
      const parsed = new URL(raw);
      if (["http:", "https:"].includes(parsed.protocol)) url = raw;
      else if (agentType === "antigravity" && ["socks5:", "socks5h:"].includes(parsed.protocol)) url = raw.replace(/^socks5h:/i, "socks5:");
    }
  } catch { /* CCS leaves unsupported global schemes out of the child environment. */ }
  if (url) env = { ...proxyEnvironment({ NO_PROXY: env.NO_PROXY }), ...proxyEnvironment({ HTTP_PROXY: url, HTTPS_PROXY: url }) };
  for (const selected of [card, own]) {
    if (endpoints.some(key => Object.hasOwn(selected, key))) {
      for (const key of endpoints) { delete env[key]; delete env[key.toLowerCase()]; }
    }
    Object.assign(env, selected);
  }
  if (url && agentType !== "antigravity" && !Object.hasOwn(env, "NO_PROXY")) Object.assign(env, proxyEnvironment({ NO_PROXY: localHosts }));
  return env;
}

export function applyProxyEnvironment(env, network, bypassLocal = false) {
  for (const key of Object.keys(env)) if (keys.includes(key.toUpperCase())) delete env[key];
  Object.assign(env, network);
  if (bypassLocal && endpoints.some(key => env[key])) {
    const noProxy = [...new Set([...localHosts.split(","), ...(env.NO_PROXY ?? "").split(",").filter(Boolean)])].join(",");
    env.NO_PROXY = env.no_proxy = noProxy;
  }
}

export function relayProxyEnvironment(source = {}, target) {
  if (target && local(new URL(target).hostname)) return {};
  const env = proxyEnvironment(source);
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY"]) {
    if (!Object.hasOwn(env, key) && Object.hasOwn(env, "ALL_PROXY")) env[key] = env[key.toLowerCase()] = env.ALL_PROXY;
    if (!env[key]) continue;
    let valid = false;
    try { valid = !/[\r\n\u0000]/.test(env[key]) && ["http:", "https:"].includes(new URL(env[key]).protocol); } catch {}
    if (!valid) {
      const error = new Error("This window's relay requires an HTTP or HTTPS network proxy. Antigravity can use SOCKS5 directly with diagnostics off.");
      error.code = "network_proxy_unsupported";
      throw error;
    }
  }
  delete env.ALL_PROXY; delete env.all_proxy;
  return env;
}

export function proxySecrets(env = {}) {
  const values = Object.values(proxyEnvironment(env)).filter(Boolean);
  for (const value of [...values]) try {
    const url = new URL(value), user = decodeURIComponent(url.username), password = decodeURIComponent(url.password);
    if (password) values.push(password, url.password);
    if (user || password) values.push(Buffer.from(`${user}:${password}`).toString("base64"));
  } catch {}
  return values;
}

// Keep one idle network configuration. A previous configuration lives only
// until its accepted requests finish, so switching cannot abort their streams.
export function createProxyAgents() {
  const entries = new Set();
  const pool = { keepAlive: true, keepAliveMsecs: 10000, maxFreeSockets: 16, timeout: 60000 };
  let current;
  const dispose = entry => {
    entry.http.destroy(); entry.https.destroy();
    for (const agent of entry.retries) agent.destroy();
    entry.retries.clear();
    entries.delete(entry);
  };
  return {
    acquire(source, target) {
      const env = source === undefined ? undefined : relayProxyEnvironment(source, target);
      const key = JSON.stringify(env) ?? "default";
      const secure = new URL(target).protocol === "https:";
      if (current?.key !== key) {
        const next = { key, users: 0, retries: new Set(),
          http: new http.Agent({ ...(env ? { proxyEnv: env } : http.globalAgent.options), ...pool }),
          https: new https.Agent({ ...(env ? { proxyEnv: env } : https.globalAgent.options), ...pool }) };
        const previous = current;
        current = next; entries.add(next);
        if (previous && !previous.users) dispose(previous);
      }
      const entry = current;
      entry.users++;
      const agent = secure ? entry.https : entry.http;
      let released = false, retryAgent;
      const discardRetry = () => {
        if (retryAgent && entry.retries.delete(retryAgent)) retryAgent.destroy();
      };
      return { agent,
        // A failed handshake must not draw another idle socket. Keep the
        // original proxy selection even if the current route has since changed.
        freshAgent() {
          if (released || !entries.has(entry)) throw new Error("Network route closed");
          discardRetry();
          const Agent = secure ? https.Agent : http.Agent;
          retryAgent = new Agent({ ...agent.options, keepAlive: false });
          entry.retries.add(retryAgent);
          return retryAgent;
        },
        release() {
          if (released) return;
          released = true;
          discardRetry();
          entry.users--;
          if (entry !== current && !entry.users) dispose(entry);
        } };
    },
    close() { for (const entry of entries) dispose(entry); current = undefined; },
  };
}
