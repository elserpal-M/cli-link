import { request } from "/client.js";
import { isDialogBackdrop } from "/sheets.js";

export const incidentTranslations = {
  "Policy events": "拦截记录", "Cyber policy": "Cyber 拦截", "Policy refusal": "策略拒绝",
  "Safety policy": "安全策略", "Content filter": "内容过滤", "Reason not provided": "未提供具体原因",
  "No policy events recorded.": "暂无拦截记录", "All channels": "全部渠道", "All windows": "全部窗口",
  "Channel not confirmed": "渠道未确认", "Observed channel": "观察时渠道",
  "Loading records…": "正在读取…", "Unable to read records.": "暂时无法读取记录",
  "Window": "窗口", "Channel": "渠道", "Reason": "原因",
  "{count} recorded events": "已记录 {count} 次",
  "Older records omitted: {count}": "已超出保留上限：{count} 条",
  "Provider content filter": "提供方内容过滤", "Model refusal": "模型拒绝",
  "Safety filter": "安全过滤", "Blocklist match": "命中屏蔽词规则", "Prohibited content": "禁止内容",
  "Sensitive personal information": "敏感个人信息", "Recitation filter": "引用内容过滤",
  "Image safety filter": "图片安全过滤", "Prohibited image content": "禁止的图片内容", "Image recitation filter": "图片引用过滤",
};
const labels = { cyber_policy: "Cyber policy", misalignment_policy: "Policy refusal", policy_violation: "Policy refusal",
  safety_policy: "Safety policy", content_filter: "Content filter" };
const reasons = { content_filter: "Provider content filter", refusal: "Model refusal", SAFETY: "Safety filter",
  BLOCKLIST: "Blocklist match", PROHIBITED_CONTENT: "Prohibited content", SPII: "Sensitive personal information",
  RECITATION: "Recitation filter", IMAGE_SAFETY: "Image safety filter", IMAGE_PROHIBITED_CONTENT: "Prohibited image content",
  IMAGE_RECITATION: "Image recitation filter" };
const node = (tag, className, text) => {
  const value = document.createElement(tag); if (className) value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
};
let dialog, target, generation = 0, rows = [], translate;
let channel, windowChoice, list, status;
function paint() {
  const t = translate, filtered = rows.filter(row => (!channel.value || row.channel?.id === channel.value)
    && (!windowChoice.value || `${row.client}:${row.windowId}` === windowChoice.value));
  list.replaceChildren();
  if (!filtered.length) list.append(node("p", "muted", t("No policy events recorded.")));
  for (const row of filtered) {
    const card = node("article", "diagnostic-record");
    const heading = node("div", "diagnostic-record-heading");
    heading.append(node("span", "", t(labels[row.code] ?? "Policy refusal")),
      node("time", "", new Date(row.at).toLocaleString()));
    const values = node("dl", "diagnostic-values");
    for (const [name, value] of [["Window", row.title || row.windowId], ["Channel", row.channel
      ? `${row.channel.name}${row.channelSource === "observed" ? ` · ${t("Observed channel")}` : ""}` : t("Channel not confirmed")],
      ["Reason", t(Object.hasOwn(reasons, row.reason) ? reasons[row.reason] : "Reason not provided")]]) {
      const pair = node("div"); pair.append(node("dt", "", t(name)), node("dd", "", value)); values.append(pair);
    }
    card.append(heading, values); list.append(card);
  }
}
async function refresh() {
  const current = ++generation, t = translate;
  status.textContent = t("Loading records…");
  try {
    const data = await request(`/api/guard-incidents?${new URLSearchParams(target ?? {})}`);
    if (current !== generation || !dialog.open) return;
    rows = [...(data.records ?? [])].sort((a, b) => b.at.localeCompare(a.at));
    for (const [select, pairs, label] of [[channel, rows.filter(row => row.channel).map(row => [row.channel.id, row.channel.name]), "All channels"],
      [windowChoice, rows.map(row => [`${row.client}:${row.windowId}`, row.title || row.windowId]), "All windows"]]) {
      const chosen = select.value;
      select.replaceChildren(...[["", t(label)], ...new Map(pairs)].map(([id, title]) => {
        const option = node("option", "", title); option.value = id; return option;
      }));
      if ([...select.options].some(option => option.value === chosen)) select.value = chosen;
    }
    windowChoice.hidden = Boolean(target?.windowId);
    status.textContent = t("{count} recorded events").replace("{count}", rows.length)
      + (data.dropped ? ` · ${t("Older records omitted: {count}").replace("{count}", data.dropped)}` : "");
    paint();
  } catch { if (current === generation) status.textContent = t("Unable to read records."); }
}
export function openGuardIncidents(t, scope = {}) {
  translate = t; target = scope; rows = [];
  if (!dialog) {
    dialog = node("dialog", "recovery-guard-dialog diagnostic-dialog"); dialog.id = "guard-incidents";
    const heading = node("header", "recovery-guard-header"), title = node("h2", ""); title.id = "guard-incidents-heading";
    dialog.setAttribute("aria-labelledby", title.id);
    const close = node("button", "icon-button", "×"); close.type = "button"; close.onclick = () => dialog.close();
    heading.append(title, close);
    const controls = node("div", "diagnostic-actions"), refreshButton = node("button", "text-action"); refreshButton.type = "button";
    refreshButton.onclick = () => void refresh();
    channel = node("select"); windowChoice = node("select"); channel.onchange = paint; windowChoice.onchange = paint;
    controls.append(channel, windowChoice, refreshButton);
    status = node("p", "diagnostic-status"); status.setAttribute("role", "status"); list = node("div", "diagnostic-list");
    dialog.append(heading, controls, status, list); document.body.append(dialog);
    dialog.addEventListener("click", event => { if (isDialogBackdrop(event, dialog)) dialog.close(); });
    dialog.addEventListener("close", () => { generation++; });
  }
  dialog.querySelector("h2").textContent = t("Policy events");
  dialog.querySelector(".icon-button").setAttribute("aria-label", t("Close"));
  dialog.querySelector(".text-action").textContent = t("Refresh");
  channel.setAttribute("aria-label", t("Channel")); windowChoice.setAttribute("aria-label", t("Window"));
  list.replaceChildren(); channel.replaceChildren(); windowChoice.replaceChildren();
  if (!dialog.open) dialog.showModal();
  void refresh();
}
