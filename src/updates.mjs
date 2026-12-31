import { readFile } from "node:fs/promises";
import { releaseAsset } from "./portable-package.mjs";

const metadata = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const repositoryPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d][a-z\d._-]{0,99}$/i;
const versionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;

function parseVersion(value) {
  if (typeof value !== "string" || value.length > 200) return null;
  const match = versionPattern.exec(value);
  if (!match) return null;
  const pre = match[4]?.split(".") ?? [];
  if (pre.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return { core: match.slice(1, 4).map(BigInt), pre };
}

export function compareVersions(left, right) {
  const a = parseVersion(left), b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length ? -1 : b.pre.length ? 1 : 0;
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index], y = b.pre[index];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function createUpdateService({
  currentVersion = metadata.version,
  repository = metadata.bridgeUpdates?.repository ?? null,
  fetchImpl = fetch,
  now = Date.now,
  timeoutMs = 8000,
  minimumCheckIntervalMs = 60000,
} = {}) {
  const source = typeof repository === "string" ? repository.trim() : null;
  const configured = Boolean(source && repositoryPattern.test(source));
  const base = { currentVersion, configured, repository: configured ? source : null,
    releasesUrl: configured ? `https://github.com/${source}/releases` : null };
  let state = { ...base, status: source ? configured ? "not_checked" : "invalid_source" : "not_configured", checkedAt: null, release: null };
  let pending = null, controller = null, lastAttemptAt = null;
  const getStatus = () => ({ ...state, release: state.release ? { ...state.release, package: state.release.package ? { ...state.release.package } : null } : null });
  const finish = (status, release = null) => {
    state = { ...base, status, checkedAt: new Date(now()).toISOString(), release };
    return getStatus();
  };

  async function run() {
    controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(`https://api.github.com/repos/${source}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
        redirect: "error", signal: controller.signal,
      });
      if (response.status === 404) return finish("release_unavailable");
      if (response.status === 429 || response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") return finish("rate_limited");
      if (!response.ok) return finish("check_failed");
      const text = await response.text();
      if (text.length > 1024 * 1024) return finish("invalid_release");
      let release;
      try { release = JSON.parse(text); } catch { return finish("invalid_release"); }
      const comparison = compareVersions(release?.tag_name, currentVersion);
      if (comparison === null || parseVersion(release.tag_name).pre.length || release.draft !== false || release.prerelease !== false) return finish("invalid_release");
      const version = release.tag_name.replace(/^v/i, "");
      return finish(comparison > 0 ? "update_available" : comparison < 0 ? "ahead" : "up_to_date", {
        version,
        url: `https://github.com/${source}/releases/tag/${encodeURIComponent(release.tag_name)}`,
        notes: typeof release.body === "string" ? release.body.slice(0, 8000) : "",
        notesTruncated: typeof release.body === "string" && release.body.length > 8000,
        package: releaseAsset(source, release.tag_name, version, release.assets),
        publishedAt: typeof release.published_at === "string" && Number.isFinite(Date.parse(release.published_at)) ? new Date(release.published_at).toISOString() : null,
      });
    } catch {
      return finish("check_failed");
    } finally {
      clearTimeout(timer);
      controller = null;
    }
  }

  return {
    getStatus,
    check() {
      if (!configured) return Promise.resolve(getStatus());
      if (pending) return pending;
      if (lastAttemptAt !== null && now() - lastAttemptAt < minimumCheckIntervalMs) return Promise.resolve(getStatus());
      lastAttemptAt = now();
      state = { ...state, status: "checking" };
      pending = run().finally(() => { pending = null; });
      return pending;
    },
    close() { controller?.abort(); },
  };
}
