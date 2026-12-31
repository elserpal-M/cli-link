import { request, decideNativeApproval } from "/client.js";

export const nativeApprovalTranslations = {
  "Pending approvals": "待审批",
  "Handle tool approvals in the panel": "在面板处理工具审批",
  "Native tool approvals wait here for up to 10 minutes, then return to the CLI. Each decision applies to one request only.": "原生工具审批在此最多等待 10 分钟，之后回到 CLI；每个决定仅用于当前请求。",
  "No pending tool approvals.": "暂无待处理的工具审批。",
  "Some window lists are still unconfirmed.": "部分窗口列表尚未确认。",
  "View approval request": "查看审批请求",
  "Allow once": "仅允许本次",
  "Deny": "拒绝",
  "Choose in CLI": "回原生 CLI 处理",
  "Request expired or already handled. Refresh to check.": "请求已过期或已处理，请刷新核对。",
  "Approval details unavailable. Refresh or use the native CLI.": "无法读取审批详情，请刷新或回原生 CLI 处理。",
  "Decision saved. Check the CLI for the execution result.": "决定已保存；执行结果请以 CLI 为准。",
  "Decision delivery is unconfirmed. Refresh before trying again.": "尚未确认决定是否送达，请先刷新再重试。",
  "Arguments were hidden or shortened. Review and approve in the native CLI.": "参数已隐藏或截短，请在原生 CLI 中查看并批准。",
  "Approval list unavailable. Refresh before deciding.": "审批列表不可用，请先刷新再决定。",
};

const node = (tag, text = "", className = "") => {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
};

export function createNativeApprovals({ t, isReadOnly, refresh }) {
  const trigger = document.querySelector("#open-native-approvals");
  const section = document.querySelector("#native-approvals");
  const list = node("div", "", "native-approval-list"), detail = node("div");
  const heading = node("h3"), help = node("p", "", "muted"), status = node("p");
  status.setAttribute("role", "status");
  const close = node("button"), reload = node("button");
  close.type = reload.type = "button";
  close.className = reload.className = "text-action";
  const toolbar = node("div", "", "terminal-window-actions");
  toolbar.append(reload, close);
  section.append(heading, help, toolbar, status, list, detail);
  let terminals = [], available = false, complete = false, selected = null, current = null, busy = false, message = "";
  let detailFeedback = null;
  let inView = true;
  let listKey = "";
  const pending = () => terminals.filter(item => item.activity?.approval?.state === "pending"
    && Date.parse(item.activity.approval.expiresAt) > Date.now()
    && ["running", "starting"].includes(item.observation?.state));
  const live = () => available && pending().some(item => item.activity.approval.id === selected);
  const identity = item => ({ project: item.project, runId: item.runId,
    sessionId: item.activity.approval.sessionId, approvalId: item.activity.approval.id });
  function paintDetail() {
    detail.replaceChildren();
    detailFeedback = null;
    if (!selected) return;
    if (!current) { detail.append(node("p", t(message || "Loading..."))); return; }
    detail.append(node("h4", current.title), node("p", current.data.tool || ""),
      node("p", current.data.cwd || "", "muted"), node("pre", current.data.preview || "", "native-approval-preview"));
    if (!current.data.canAllow) detail.append(node("p", t("Arguments were hidden or shortened. Review and approve in the native CLI."), "muted"));
    const actions = node("div", "", "terminal-window-actions");
    for (const [choice, caption] of [["allow", "Allow once"], ["deny", "Deny"], ["native", "Choose in CLI"]]) {
      const button = node("button", t(caption), choice === "allow" ? "primary-button" : "text-action");
      button.type = "button";
      button.disabled = busy || isReadOnly() || !live() || (choice === "allow" && !current.data.canAllow);
      button.addEventListener("click", async () => {
        if (busy || isReadOnly() || !live()) return;
        const target = current;
        busy = true; message = ""; paintDetail();
        try {
          await decideNativeApproval(target.item.id, {
            ...identity(target.item), choice, requestId: "approval-" + target.data.id + "-" + choice,
          });
          message = "Decision saved. Check the CLI for the execution result.";
          available = false;
        } catch { message = "Decision delivery is unconfirmed. Refresh before trying again."; available = false; }
        finally { busy = false; paintDetail(); await refresh(); }
      });
      actions.append(button);
    }
    detail.append(actions);
    const feedback = node("p", t(message || (!live() ? "Request expired or already handled. Refresh to check." : "")));
    feedback.setAttribute("role", "status"); detail.append(feedback);
    detailFeedback = feedback;
  }
  async function select(item) {
    if (busy) return;
    selected = item.activity.approval.id; current = null; message = ""; paintDetail();
    const captured = selected;
    try {
      const data = await request("/api/terminals/" + item.id + "/approval?" + new URLSearchParams(identity(item)));
      if (selected !== captured) return;
      current = { item, data, title: item.title };
    } catch { if (selected === captured) message = "Approval details unavailable. Refresh or use the native CLI."; }
    if (selected === captured) paintDetail();
  }
  function paintTrigger(rows) {
    const totalKnown = available && complete;
    trigger.textContent = t("Pending approvals") + " (" + (totalKnown ? rows.length : "?") + ")";
    trigger.hidden = !inView || (totalKnown && rows.length === 0);
  }
  function paint(force = false) {
    const rows = pending();
    paintTrigger(rows);
    heading.textContent = t("Pending approvals");
    help.textContent = t("Native tool approvals wait here for up to 10 minutes, then return to the CLI. Each decision applies to one request only.");
    close.textContent = t("Close"); reload.textContent = t("Refresh");
    status.textContent = t(!available ? "Approval list unavailable. Refresh before deciding." : !complete ? "Some window lists are still unconfirmed." : !rows.length ? "No pending tool approvals." : "");
    const key = rows.map(item => item.activity.approval.id).join("|");
    if (force || key !== listKey) {
      listKey = key; list.replaceChildren();
      for (const item of rows) {
        const button = node("button", item.title + " · " + (item.activity.tool || "") + " · " + t("View approval request"), "text-action");
        button.type = "button";
        button.addEventListener("click", () => select(item));
        list.append(button);
      }
    }
    // Polling changes action availability without replacing the focused command details.
    if (current) detail.querySelectorAll("button").forEach((button, index) => {
      button.disabled = busy || isReadOnly() || !live() || index === 0 && !current.data.canAllow;
    });
    if (detailFeedback) detailFeedback.textContent = t(message || (!live() ? "Request expired or already handled. Refresh to check." : ""));
    if (force) paintDetail();
  }
  trigger.addEventListener("click", async () => { section.hidden = false; paint(); await refresh(); });
  close.addEventListener("click", () => { section.hidden = true; trigger.focus(); });
  reload.addEventListener("click", () => refresh());
  return {
    setVisible(visible) {
      inView = visible;
      if (!visible) section.hidden = true;
      paintTrigger(pending());
    },
    setTerminals(items, { complete: allClients = true } = {}) {
      available = Array.isArray(items);
      complete = allClients;
      if (available) terminals = items;
      paint();
    },
    translate() { paint(true); },
  };
}
