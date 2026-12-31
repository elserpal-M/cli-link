import { createPreviewState, previewRequest } from "/__preview/data.mjs";
import { projectRecordPage, recordFilterFromParams, selectWorkRecords } from "/work-records.js";

// This module is injected only by the standalone preview server. Production
// client.js is unchanged. No API call, including a GET, reaches any service.
const parameters = new URLSearchParams(location.search);
const comparison = document.querySelector('meta[name="preview-comparison"]')?.content;
const state = createPreviewState(comparison ? Date.parse("2026-12-04T05:00:00Z") : Date.now(), { largeChannelCatalog: parameters.get("catalog") === "multi-client",
  workReview: parameters.get("review")?.startsWith("work-records-") === true });
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
  if (url.origin !== location.origin) throw new Error("The local preview cannot connect to external services.");
  if (!url.pathname.startsWith("/api/")) return nativeFetch(input, options);
  const request = input instanceof Request ? { method: input.method, body: input.method === "GET" ? undefined : await input.clone().text(), ...options } : options;
  const result = previewRequest(state, url.href, request);
  if (url.pathname === "/api/snapshot" && result.status === 200 && url.searchParams.has("recordLimit")) {
    const filter = recordFilterFromParams(url.searchParams);
    const selected = selectWorkRecords(result.body, state.panel, filter, state.terminals);
    result.body = projectRecordPage(result.body, selected, { filter, version: "demo",
      offset: Number(url.searchParams.get("recordOffset")), limit: Number(url.searchParams.get("recordLimit")) });
  }
  if (String(request.method || "GET").toUpperCase() === "POST") {
    document.dispatchEvent(new CustomEvent("preview-change", { detail: result.status === 200 ? "演示操作已保存 · 刷新页面即可重置" : "演示操作未执行" }));
  }
  return new Response(JSON.stringify(result.body), { status: result.status, headers: { "Content-Type": "application/json" } });
};

function mount() {
  const note = document.createElement("div");
  note.className = "preview-indicator";
  note.innerHTML = '<span title="示例数据；所有操作只在当前页面内演示。">本地演示</span><button type="button" title="重置演示数据" aria-label="重置演示数据">↺</button>';
  note.querySelector("button").addEventListener("click", () => { sessionStorage.clear(); location.reload(); });
  if (comparison) {
    const nav = document.createElement("nav"); nav.className = "preview-comparison"; nav.setAttribute("aria-label", "改版对比");
    for (const [version, label] of [["before", "改版前"], ["after", "改版后"]]) {
      const link = document.createElement("a"), url = new URL(location.href);
      url.searchParams.set("version", version); url.searchParams.set("review", comparison);
      link.href = url.href; link.textContent = label;
      link.addEventListener("click", () => {
        url.hash = document.body.classList.contains("task-view") ? "records" : "";
        link.href = url.href;
      });
      if ((parameters.get("version") || "after") === version) link.setAttribute("aria-current", "page");
      nav.append(link);
    }
    document.body.prepend(nav);
  }
  document.body.append(note);
  const toast = document.createElement("div"); toast.className = "preview-toast"; toast.hidden = true; toast.setAttribute("role", "status");
  document.body.append(toast);
  let timer;
  document.addEventListener("preview-change", event => {
    clearTimeout(timer); toast.textContent = event.detail; toast.hidden = false;
    timer = setTimeout(() => { toast.hidden = true; }, 2800);
  });
}
document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", mount) : mount();

// A direct review link opens the same controls as a user on the demo dashboard.
function openReviewLink() {
  if (location.hash === "#records") {
    document.querySelector('#client-switch [data-client="codex"]').click();
    document.querySelector("#open-task-records").click();
    return;
  }
  if (location.hash !== "#guard" || document.querySelector(".guard-policy[open]")) return;
  document.querySelector('#client-switch [data-client="desktop"]').click();
  document.querySelector("#open-recovery-guard").click();
  document.querySelector(".guard-policy[open]")?.addEventListener("close", () => {
    if (location.hash === "#guard") history.replaceState(history.state, "", location.pathname + location.search);
  }, { once: true });
}
window.addEventListener("hashchange", openReviewLink);
if (document.readyState === "complete") openReviewLink();
else window.addEventListener("load", openReviewLink, { once: true });
