import { readAppDiagnostics } from "/client.js";
import { recoverySettingsSummary } from "/recovery-guard.js";

export const appDiagnosticTranslations = {
  "Connection": "连接", "Time": "时间", "Updated": "更新时间", "Disconnected": "已断开", "Idle": "空闲",
  "Chat linked": "聊天已接入", "Collaboration service": "协作服务", "Recently responsive": "近期有响应", "No recent heartbeat": "暂无近期响应",
  "No recent heartbeat. Open agy App.": "暂无近期心跳，请打开 agy App。",
  "Deleted": "已删除",
  "Last observed chat state": "最近聊天状态", "Observed at": "观察时间", "No observation yet": "尚无观察记录",
  "Guard decision": "守护状态", "Next retry": "下次重试", "Failure began": "故障开始",
  "Latest delivery": "最近投递", "Delivered to App": "已送入 App", "Sending": "正在发送",
  "In-turn notification": "回合内通知", "Message or result notification": "消息或结果通知", "Recovery continuation": "故障续行",
  "Delivery method": "投递方式", "The native execution changed": "原回合已变化",
  "Policy refusal": "策略拒绝", "Manual stop": "手动停止", "Native execution limit": "原生执行上限",
  "Reason": "原因", "No delivery yet": "暂无投递记录",
  "Compaction threshold": "压缩阈值", "Current context": "当前上下文", "Compaction status": "压缩状态",
  "Compaction sent": "已发送压缩", "Model unavailable": "模型不可用", "Compaction skipped": "已跳过压缩",
  "Waiting for idle turn": "等待正常空闲回合",
};
const node = (tag, className = "", text) => { const e = document.createElement(tag); e.className = className; if (text !== undefined) e.textContent = text; return e; };
const states = { watching: "Monitoring", waiting: "Waiting to retry", stopped: "Stopped", sent: "Recovery sent; waiting for a new turn",
  uncertain: "Not confirmed", sending: "Sending", RUN_STATE_IDLE: "Idle", RUN_STATE_RUNNING: "Running", RUN_STATE_WAITING_FOR_USER: "Needs attention" };
const reasons = { recovery_rule_disabled: "This error is disabled in the recovery rules.", recovery_limit_reached: "Continuous recovery time limit reached; waiting for your action.",
  native_execution_changed: "The native execution changed", blocked: "Needs attention", rejected: "Needs attention", USER_CANCELED: "Manual stop",
  MAX_INVOCATIONS: "Native execution limit", MAX_TOKEN_BUDGET_EXCEEDED: "Native execution limit" };

export function createAppDiagnostics({ t, formatTime, load = readAppDiagnostics }) {
  let target, snapshot, generation = 0, loading = false, failed = false;
  const element = node("div", "app-diagnostics"), actions = node("div", "diagnostic-actions");
  const refreshButton = node("button", "text-action"), feedback = node("p", "form-feedback"), body = node("div", "app-diagnostic-sections");
  refreshButton.type = "button"; refreshButton.onclick = () => refresh(); feedback.setAttribute("role", "status");
  actions.append(refreshButton); element.append(actions, feedback, body);
  function section(title, entries) {
    const group = node("section"), heading = node("h3", "", t(title)), facts = node("dl", "app-connection-facts");
    for (const [label, value] of entries) if (value) facts.append(node("dt", "", t(label)), node("dd", "", value));
    group.append(heading, facts); body.append(group);
  }
  const time = value => value ? formatTime(value, true) : null;
  function paint() {
    refreshButton.textContent = t("Refresh"); refreshButton.disabled = loading || !target;
    feedback.textContent = loading ? t("Loading diagnostic records...") : failed ? t("Diagnostic records could not be read. Refresh to check the service.") : "";
    feedback.hidden = !feedback.textContent; body.replaceChildren();
    if (!snapshot) return;
    const { service, native, recovery, compaction, delivery } = snapshot;
    section("Connection", [["Status", t(snapshot.connected ? "Chat linked" : "Disconnected")],
      ["Collaboration service", t(service.recent ? "Recently responsive" : snapshot.connected ? "No recent heartbeat. Open agy App." : "No recent heartbeat")],
      ["Observed at", time(service.checkedAt)],
      ["Last observed chat state", t(states[native.runState] ?? (native.state === "archived" ? "Archived" : native.state === "deleted" ? "Deleted" : "No observation yet"))],
      ["Updated", time(native.checkedAt)]]);
    section("Recovery guard", [["Effective settings", recoverySettingsSummary(recovery, t)],
      ["Guard decision", t(recovery.enabled ? states[recovery.state] ?? "No observation yet" : "Off")],
      ["Reason", recovery.enabled && recovery.state === "stopped" ? recovery.policyCode ? t("Policy refusal") : reasons[recovery.code] ? t(reasons[recovery.code]) : null : null],
      ["Failure began", time(recovery.firstFailureAt)], ["Next retry", recovery.enabled && recovery.state === "waiting" ? time(recovery.nextAttemptAt) : null]]);
    if (compaction) {
      const thresholdText = compaction.effectiveTokens ? `${Math.round(compaction.effectiveTokens / 1000)}k` : t("Off");
      const usageText = compaction.compacted ? t("Compacted") : Number.isSafeInteger(compaction.tokens) ? `${Math.round(compaction.tokens / 1000)}k` : null;
      const stateText = compaction.pending ? t("Compacting")
        : compaction.state === "sent" ? t("Compaction sent")
        : compaction.state === "sending" ? t("Sending")
        : compaction.state === "uncertain" ? t("Not confirmed")
        : compaction.state === "skipped" ? t("Compaction skipped")
        : t("Idle");
      const reasonText = compaction.code === "model_unavailable" ? t("Model unavailable")
        : compaction.code === "execution_not_idle" ? t("Waiting for idle turn")
        : compaction.code === "compaction_unconfirmed" ? t("Not confirmed") : null;
      section("Auto-compaction", [
        ["Compaction threshold", thresholdText],
        ["Current context", usageText],
        ["Compaction status", stateText],
        ["Reason", reasonText],
        ["Last compacted", time(compaction.lastCompactedAt || compaction.lastCheckpointAt)],
      ]);
    }
    section("Latest delivery", delivery ? [["Status", t(delivery.state === "sent" ? "Delivered to App" : states[delivery.state] ?? "Not confirmed")],
      ["Time", time(delivery.at)], ["Delivery method", t(delivery.kind === "recovery" ? "Recovery continuation" : delivery.kind === "in_turn" ? "In-turn notification" : "Message or result notification")]]
      : [["Status", t("No delivery yet")]]);
  }
  async function refresh() {
    if (!target || loading) return;
    const current = ++generation, selected = target; loading = true; failed = false; paint();
    try { const result = await load(selected.conversationId, selected.project); if (current === generation) snapshot = result; }
    catch { if (current === generation) failed = true; }
    finally { if (current === generation) { loading = false; paint(); } }
  }
  return { element, refresh, paint,
    setTarget(value) {
      if (value?.conversationId === target?.conversationId && value?.project === target?.project) return;
      target = value; generation++; snapshot = null; loading = failed = false; paint();
    },
    reset() { target = null; generation++; snapshot = null; loading = failed = false; paint(); } };
}
