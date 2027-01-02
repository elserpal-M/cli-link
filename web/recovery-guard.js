function recoveryTimingParts(settings, t, goal = false) {
  const seconds = settings.intervalSeconds;
  const interval = seconds % 60 === 0 ? t("{count} minutes", { count: seconds / 60 }) : t("{count} seconds", { count: seconds });
  return [t("Every {interval}", { interval }),
    settings.maxMinutes ? t("Stop after {count} minutes of failures", { count: settings.maxMinutes }) : t("No time limit"),
    goal ? t(settings.resumeGoal ? "Restores Goal" : "Does not restore Goal") : ""].filter(Boolean);
}

export function recoveryTimingSummary(settings, t, goal = false) {
  return recoveryTimingParts(settings, t, goal).join(" · ");
}

export function recoverySettingsParts(item, t, { channelShown = false } = {}) {
  if (!item.effectiveSettings) return [];
  const source = t(item.settingsSource === "default" ? "Default settings" : "Custom settings");
  const channel = channelShown ? null : item.channel?.name;
  const rule = item.channelRule ? t(channel ? "{channel} rule" : "Channel rules", { channel }) : "";
  return [source + (rule ? " + " + rule : ""), ...recoveryTimingParts(item.effectiveSettings, t)];
}

export function recoverySettingsSummary(item, t) {
  return recoverySettingsParts(item, t).join(" · ");
}

export function recoveryFailureSummary(origin, t) {
  if (!origin) return "";
  const period = origin.historical === true ? "Historical failed turn" : origin.historical === false ? "Failed turn in this run" : "Failed turn, timing unconfirmed";
  const categories = { misalignment_policy: "Policy refusal (misalignmentPolicyViolation)", cyber_policy: "Cyber policy",
    content_filter: "Content filter", safety_policy: "Safety policy", policy_violation: "Policy refusal", quota: "Quota exhausted",
    upstreamRequestFailed: "Upstream request failed during streaming", rate_limit: "Rate limit", other: "Failure type unconfirmed" };
  const channel = origin.channel ? t(origin.channelSource === "at_failure" ? "Failure channel {channel}" : "Observed channel {channel}", { channel: origin.channel.name })
    : t("Failure channel unconfirmed");
  const time = origin.at ? new Date(origin.at).toLocaleString() : t("Failure time unconfirmed");
  return [t(period), origin.timeSource === "observed" ? t("Observed at {time}", { time }) : time,
    t(categories[origin.category] ?? origin.category), channel].join(" · ");
}

export const recoveryTranslations = {
  "Historical failed turn": "历史失败回合", "Failed turn in this run": "本次运行的失败回合", "Failed turn, timing unconfirmed": "失败回合（归属时间待确认）",
  "Failure time unconfirmed": "失败时间未确认", "Failure type unconfirmed": "失败类别未确认",
  "Pickup requested at launch: {task}": "启动时提示领取 {task}", "Rate limit": "限流",
  "Observed at {time}": "观察时间 {time}",
  "Quota exhausted": "额度已用尽",
  "Policy refusal (misalignmentPolicyViolation)": "策略拒绝（misalignmentPolicyViolation）",
  "Failure channel {channel}": "失败请求渠道 {channel}", "Observed channel {channel}": "观察时渠道 {channel}", "Failure channel unconfirmed": "失败渠道未确认",
  "Auto": "自动", "Auto-switch channels": "自动切换渠道", "Auto-switch channels · Set up": "自动切换渠道 · 待设置",
  "Auto-switch settings": "切换设置", "Set up auto-switch channels first.": "请先设置参与自动切换的渠道。",
  "Automatic selection": "自动选择", "Fixed channels": "固定渠道",
  "Add channel": "添加渠道", "Move up": "上移", "Move down": "下移", "Remove": "移除",
  "Quota exhausted · auto-switch only": "额度耗尽（自动切换渠道）",
  "On a final failure, selected CLI windows switch to the next available channel. Healthy windows stay on their current channel.": "报错停止后，按列表顺序切换渠道。",
  "All auto-switch channels have been tried. Edit the list or select a channel.": "列表中的渠道已用尽，请调整列表或指定渠道。",
  "Reopen this window with the current runner first.": "请更新后重新打开此窗口。",
  "Default settings": "默认设置", "Custom settings": "单独设置", "{channel} rule": "{channel}规则", "Channel rules": "渠道规则", "Windows": "窗口",
  "Edit settings": "编辑设置", "Edit rule": "编辑规则", "Add rule": "新增规则",
  "Using defaults": "使用默认设置", "Restore defaults": "恢复默认", "Effective settings": "生效设置",
  "Restore defaults in bulk": "批量恢复默认", "Use defaults for {count} windows": "恢复默认（{count}）",
  "Restore defaults in this list ({count})": "批量恢复默认（{count}）",
  "Channel rules still apply.": "渠道规则继续生效。", "Recent matches only": "仅含当前显示的近期窗口",
  "{count} now use defaults": "已恢复默认 {count} 个", "{count} failed": "失败 {count} 个",
  "{count} unconfirmed": "待核对 {count} 个", "{count} not sent": "未提交 {count} 个",
  "Guard off": "守护已关闭", "Rule disabled": "渠道规则已停用",
  "Resume recovery": "恢复守护",
  "Current channel": "当前渠道", "Channel unconfirmed": "渠道待确认", "Unavailable channel": "不可用渠道",
  "Channel catalog unavailable. Refresh to retry.": "暂时无法读取渠道，请刷新重试。",
  "Choose at least one channel.": "请选择适用渠道", "Applies to channels": "适用渠道",
  "Search channels": "搜索渠道", "Selected ({count})": "已选 {count}", "In another rule": "其他规则中",
  "No matching channels": "没有匹配的渠道", "No channels selected": "还未选择渠道",
  "Retry interval": "重试间隔", "Minimum retry interval": "最短重试间隔", "Continuous failure limit": "连续失败时限",
  "Automatically restore Goal": "自动恢复 Goal", "Prevent automatic Goal restore": "禁止自动恢复 Goal",
  "Does not restore Goal": "不恢复 Goal", "More settings": "更多设置",
  "Interval unit": "间隔单位", "Failure limit unit": "失败时限单位", "Seconds": "秒", "Minutes": "分钟",
  "{count} seconds": "{count}秒", "{count} minutes": "{count}分钟", "Every {interval}": "每{interval}", "At least {interval}": "至少间隔{interval}",
  "Stop after {count} minutes of failures": "连续失败{count}分钟后停止",
  "Recovery guard": "会话守护",
  "Guard settings": "守护设置",
  "Save": "保存", "Back": "返回",
  "Couldn't load conversations. Refresh to try again.": "未能读取对话，点刷新重试。",
  "Custom retryable errors": "自定义可重试报错",
  "Retry these errors": "遇到这些报错时重试", "Custom errors": "自定义报错",
  "This error is disabled in the recovery rules.": "此类报错未启用自动重试。",
  "Set channel error rules": "设置渠道报错规则",
  "Rate limits (429)": "429 限流", "Busy or concurrency limit": "繁忙或并发已满",
  "Disconnections and timeouts": "断流或连接超时", "Temporary server errors": "服务端临时错误",
  "Recoverable request errors": "可恢复的请求错误", "Session binding and encrypted content": "会话绑定或密文错误",
  "Select all": "全选", "Clear all": "全不选", "Add error": "添加报错",
  "Enable custom error": "启用这条报错", "Error text": "报错文字", "Remove error": "删除这条报错",
  "Paste distinctive error text": "粘贴报错中的关键文字",
  "Enter one error phrase per row.": "请每行填写一个报错片段。", "This error is already listed.": "这条报错已经在列表中。",
  "One literal phrase per line": "每行一个原文片段",
  "Use up to 20 phrases, 300 characters each. Authentication, payment, policy and non-retryable HTTP errors still require your action.": "最多 20 条，每条 300 字。认证、付费、策略与不可重试的 HTTP 错误仍需你处理。",
  "Start a fresh Codex CLI chat after resource or encrypted-content errors": "资源不匹配或加密内容错误时，新开 Codex CLI 会话接续",
  "The owned runner retains visible progress, the task attempt, workspace, guard and Desktop bindings. Original history is kept.": "由原运行器保留可见进度、任务轮次、工作区、守护和 Desktop 绑定；原会话历史保留。",
  "With a working compatibility route, resource and encrypted-content errors continue once in the original conversation. Fresh CLI sessions are used only without that route.": "兼容路由可用时，资源或密文错误会先在原对话自动继续一次；未接入时才按此选项新开 CLI 会话。",
  "This conversation's compatibility route is unavailable. Check Channel diagnostics before continuing.": "此对话的兼容路由未就绪，请在“渠道诊断”中确认接入和服务状态后继续。",
  "The same error returned after compatibility recovery. Automatic Continue is paused; check the channel before continuing.": "兼容续行后仍出现同类错误，已停止自动发送；请检查渠道后再继续。",
  "Preparing a fresh CLI session; existing progress is retained.": "正在准备新 CLI 会话，保留已有进度。",
  "Fresh CLI session ready; waiting for progress pickup.": "新 CLI 会话已启动，等待读取原进度。",
  "Continued in a fresh CLI session with the original progress and bindings.": "已在新 CLI 会话接续，保留原进度与绑定。",
  "Fresh-session recovery failed; inspect the original history and current window.": "新会话接续失败，请检查原历史和当前窗口。",
  "Waiting for the CLI to create its native session.": "等待 CLI 建立原生会话。",
  "No first conversation is saved yet. Enter the task in this window; automatic intake becomes available after the native session is confirmed.": "尚未保存首轮会话，请在原窗口输入真实任务；确认会话后再自动收件。",
  "CLI startup has not created a session within two minutes. Open the window to check its startup prompt.": "CLI 启动两分钟仍未建立会话，请打开窗口检查启动提示。",
  "This runner needs the updated fresh-session recovery support before it can restart a chat.": "此运行器尚不支持新会话接续，请在更新后使用。",
  "Reconnect and continue": "重连并继续",
  "Reconnect the original Desktop conversation, enable its guard and continue once if it has stopped. Running turns are not interrupted.": "重新连接原 Desktop 对话，启用会话守护；对话已停下时继续一次，正在运行时不重复发送。",
  "Guard connected; this conversation is already running.": "守护已连接，对话正在运行。",
  "Guard enabled and Continue sent.": "会话守护已开启，已发送“继续”。",
  "Guard enabled and Goal restored; no duplicate Continue was sent.": "会话守护已开启，Goal 已恢复，未重复发送“继续”。",
  "Guard connected; an earlier continuation is awaiting a new turn.": "守护已连接，先前的续跑请求正在等待新回合。",
  "The conversation changed or is not ready. Its guard is enabled; check its current state before continuing.": "对话状态已变化或尚未就绪；守护已开启，请核对当前状态后再继续。",
  "Guard paused": "守护已暂停",
  "Checked: {time}": "状态更新：{time}",
  "No new turn was observed. Check the conversation before sending again.": "尚未观察到新回合，请先核对原对话，避免重复发送。",
  "Desktop received Continue but recorded no work or final reply. Check the task and continue in the original chat input.": "Desktop 已收到「继续」，这一轮仍无工具进展或最终回复。请核对任务，在原聊天输入框继续。",
  "Mixed values": "混合值",
  "Unedited fields keep each conversation's saved settings. New guards use 1 second and no time limit.": "未编辑的字段保留各对话已有设置；新守护默认每秒补查，不限恢复时长。",
  "Desktop retries confirmed rate limits and incomplete-response disconnects. CLI retries follow the confirmed failure type and saved limits. Your stop, approval and input requests remain in control.": "Desktop 可续跑明确的限流和响应未完成断流；CLI 按已确认的故障类型和保存的限制重试。手动停止、批准和输入请求仍由你控制。",
  "Also restore Goal (Desktop only)": "同时恢复 Goal（仅 Desktop）",
  "Clear this option for ordinary continuation only. To keep a paused Goal stopped, clear this option or turn off the guard. Completed or limited Goals are never restored.": "取消此项后仅普通续聊，不主动改变 Goal 状态。要让暂停的 Goal 保持暂停，请取消此项或关闭守护；已完成或达到限制的 Goal 不会被恢复。",
  "The interval sets Desktop retries and Codex CLI checks. CLI retry limits depend on the confirmed failure type.": "间隔用于 Desktop 重试和 Codex CLI 状态检查；CLI 的重试限制取决于已确认的故障类型。",
  "Continuous recovery time limit reached; waiting for your action.": "已达到连续恢复时限，等待你操作。",
  "Too many images. Continue in a fresh conversation with a text handoff and only the images needed.": "图片数量超限。请用文字交接到新会话，只读取仍需要的图片。",
  "This Goal is completed or limited; automatic recovery is stopped.": "此 Goal 已完成或达到限制，自动恢复已停止。",
  "Request refused by policy. Review it in Codex.": "请求被策略拒绝，请在 Codex 检查请求。",
  "Goal blocked. Review the conversation in Codex before resuming the Goal.": "Goal 已阻塞，请在 Codex 检查对话后恢复 Goal。",
  "Goal blocked after a policy refusal. Review the request in Codex before resuming the Goal.": "请求被策略拒绝，Goal 已阻塞。请在 Codex 检查请求后恢复 Goal。",
  "Goal state is unavailable; automatic recovery is waiting.": "暂时无法读取 Goal 状态，自动恢复正在等待。",
  "The Goal changed before recovery; check this conversation.": "恢复前 Goal 已发生变化，请检查此对话。",
  "Recovery delivery is unconfirmed; check this conversation before retrying.": "恢复请求的送达尚未确认，请先检查此对话再重试。",
  "The channel reports a quota or billing limit. Check it before continuing.": "渠道报告额度或付费限制，请确认后再继续。",
  "This conversation needs your input or approval.": "此对话需要你输入或批准。",
  "This turn was interrupted; continue manually when ready.": "此回合已被中断，请在准备好后手动继续。",
  "Recovery stops after this continuous duration; 0 means no limit. A completed turn resets the timer.": "达到此连续恢复时限后会停止；0 为不限时。回合正常完成后计时归零。",
  "Search conversations": "搜索对话",
  "All clients": "所有客户端",
  "Retry interval (seconds)": "重试间隔（秒）",
  "Continuous retry limit (minutes)": "连续重试时限（分钟）",
  "Loading conversations...": "正在读取会话目录…",
  "No conversations match.": "没有匹配的对话。",
  "Discovery unavailable for: {clients}": "以下来源暂时无法读取：{clients}",
  "Showing recent conversations. Search by title or ID to narrow the list.": "当前显示近期会话，可按标题或 ID 缩小范围。",
  "Use a CLI Link window to enable recovery for this conversation.": "使用 CLI Link 窗口后，可为此会话开启守护。",
  "Open this conversation in its registered CLI window.": "请在对应的 CLI 窗口中打开此会话。",
  "This conversation has more than one possible CLI owner.": "此会话有多个可能的 CLI 窗口，暂时无法确定守护目标。",
  "Native recovery is unavailable for this CLI version.": "此 CLI 版本暂不支持原生恢复。",
  "Monitoring": "监测中",
  "Turn running": "运行中",
  "Waiting before retry": "等待重试",
  "Recovery sent; waiting for a new turn": "已发送恢复请求，等待新回合",
  "Waiting for your action; guard remains enabled": "等待你操作，守护开关仍保留",
  "Recovery temporarily unavailable": "暂时无法读取状态",
  "Archived conversation": "已归档对话", "App offline": "App 离线",
  "History unavailable; an existing guard can still be stopped.": "历史暂不可读，仍可关闭已有守护。",
  "On": "已开启",
  "Off": "已关闭",
  "Saving recovery settings...": "正在保存守护设置…",
  "Saved": "已保存",
  "Settings saved. Refresh to update their effective values.": "已保存，生效设置待刷新。",
  "{success} saved, {failed} failed. Applying again retries only the failed ones.": "成功 {success} 个，失败 {failed} 个；再次应用只重试失败的。",
  "Settings changed. Refresh and try again.": "设置已变化，请刷新后重试。",
  "Open Codex Desktop and retry.": "请打开 Codex Desktop 后重试。",
  "This conversation is unavailable for recovery.": "当前无法为此对话开启守护。",
  "Recovery settings could not be saved. Refresh to check their current state.": "未能确认守护设置，请刷新核对当前状态。",
  "Finish the current save before closing.": "请等待当前保存结束再关闭。",
  "This conversation was archived, so its guard and notifications were turned off. Unarchiving does not turn them back on.": "对话已归档，守护和通知已自动关闭；取消归档不会自动重新开启。",
  "This conversation was deleted, so its guard and notifications were turned off.": "对话已删除，守护和通知已自动关闭。",
  "{count} guarded": "{count} 个对话开着守护",
  "Opened outside the panel": "面板外打开",
  "History unavailable": "历史暂不可读",
  "Every {count} s": "间隔 {count} 秒",
  "Mixed intervals": "间隔不一",
  "No time limit": "不限时",
  "{count} min limit": "限时 {count} 分钟",
  "Mixed limits": "时限不一",
  "Restores Goal": "恢复 Goal",
  "Apply to guarded conversations": "应用到开着守护的对话",
};
export const recoveryMessages = {
  shared_fallback_exhausted: "All auto-switch channels have been tried. Edit the list or select a channel.",
  shared_fallback_requires_runner: "Reopen this window with the current runner first.",
  recovery_rule_disabled: "This error is disabled in the recovery rules.",
  antigravity_connection_revision_conflict: "Settings changed. Refresh and try again.",
  antigravity_app_unavailable: "App offline",
  antigravity_delivery_unconfirmed: "Recovery delivery is unconfirmed; check this conversation before retrying.",
  recovery_limit_reached: "Continuous recovery time limit reached; waiting for your action.",
  desktop_wake_revision_conflict: "Settings changed. Refresh and try again.",
  revision_conflict: "Settings changed. Refresh and try again.",
  terminal_identity_unconfirmed: "Settings changed. Refresh and try again.",
  desktop_connection_unavailable: "Open Codex Desktop and retry.",
  desktop_target_unavailable: "This conversation is unavailable for recovery.",
  client_recovery_unavailable: "Use a CLI Link window to enable recovery for this conversation.",
  terminal_not_ready: "Open this conversation in its registered CLI window.",
  cli_session_ambiguous: "This conversation has more than one possible CLI owner.",
  recovery_unsupported: "Native recovery is unavailable for this CLI version.",
  recovery_time_limit: "Continuous recovery time limit reached; waiting for your action.",
  desktop_rate_limit_limit: "Continuous recovery time limit reached; waiting for your action.",
  codex_retry_limit: "Continuous recovery time limit reached; waiting for your action.",
  desktop_image_limit: "Too many images. Continue in a fresh conversation with a text handoff and only the images needed.",
  codex_image_limit: "Too many images. Continue in a fresh conversation with a text handoff and only the images needed.",
  codex_startup_wait: "Waiting for the CLI to create its native session.",
  codex_initial_input_unconfirmed: "No first conversation is saved yet. Enter the task in this window; automatic intake becomes available after the native session is confirmed.",
  codex_startup_timeout: "CLI startup has not created a session within two minutes. Open the window to check its startup prompt.",
  codex_session_recovery_pending: "Preparing a fresh CLI session; existing progress is retained.",
  external_handoff: "Check the external handoff before continuing.",
  codex_restart_requires_runner_update: "This runner needs the updated fresh-session recovery support before it can restart a chat.",
  codex_session_recovery_timeout: "Fresh-session recovery failed; inspect the original history and current window.",
  desktop_replay_route_unavailable: "This conversation's compatibility route is unavailable. Check Channel diagnostics before continuing.",
  codex_replay_route_unavailable: "This conversation's compatibility route is unavailable. Check Channel diagnostics before continuing.",
  desktop_replay_recovery_failed: "The same error returned after compatibility recovery. Automatic Continue is paused; check the channel before continuing.",
  codex_replay_recovery_failed: "The same error returned after compatibility recovery. Automatic Continue is paused; check the channel before continuing.",
  desktop_goal_inactive: "This Goal is completed or limited; automatic recovery is stopped.",
  desktop_policy_rejection: "Request refused by policy. Review it in Codex.",
  desktop_goal_unavailable: "Goal state is unavailable; automatic recovery is waiting.",
  desktop_goal_changed: "The Goal changed before recovery; check this conversation.",
  desktop_delivery_unconfirmed: "Recovery delivery is unconfirmed; check this conversation before retrying.",
  codex_delivery_unconfirmed: "Recovery delivery is unconfirmed; check this conversation before retrying.",
  desktop_quota_exhausted: "The channel reports a quota or billing limit. Check it before continuing.",
  desktop_attention_required: "This conversation needs your input or approval.",
  desktop_interrupted: "This turn was interrupted; continue manually when ready.",
  codex_interrupted: "This turn was interrupted; continue manually when ready.",
  desktop_continuation_changed: "The conversation changed or is not ready. Its guard is enabled; check its current state before continuing.",
  desktop_no_new_turn: "No new turn was observed. Check the conversation before sending again.",
  desktop_continue_missing_reply: "Desktop received Continue but recorded no work or final reply. Check the task and continue in the original chat input.",
  codex_no_new_turn: "No new turn was observed. Check the conversation before sending again.",
  desktop_archived: "This conversation was archived, so its guard and notifications were turned off. Unarchiving does not turn them back on.",
  desktop_deleted: "This conversation was deleted, so its guard and notifications were turned off.",
  LOCK_BUSY: "Settings changed. Refresh and try again.",
};
export const stateLabels = { watching: "Monitoring", idle: "Monitoring", running: "Turn running",
  waiting: "Waiting before retry", waiting_for_retry: "Waiting before retry", waiting_for_turn: "Recovery sent; waiting for a new turn",
  waiting_for_user: "Waiting for your action; guard remains enabled", waiting_for_session: "Preparing a fresh CLI session; existing progress is retained.", unavailable: "Recovery temporarily unavailable", paused: "Guard paused" };

export function continuationMessage(result) {
  const action = result.continuation;
  if (!action) return result.ok === false ? recoveryMessages[result.code] || "Recovery settings could not be saved. Refresh to check their current state." : "Saved";
  if (action.code) return recoveryMessages[action.code] || "Recovery settings could not be saved. Refresh to check their current state.";
  if (action.sent) return "Guard enabled and Continue sent.";
  if (action.goalResumed) return "Guard enabled and Goal restored; no duplicate Continue was sent.";
  if (action.state === "running") return "Guard connected; this conversation is already running.";
  if (action.state === "waiting_for_turn") return "Guard connected; an earlier continuation is awaiting a new turn.";
  return recoveryMessages[action.code] || "The conversation changed or is not ready. Its guard is enabled; check its current state before continuing.";
}
