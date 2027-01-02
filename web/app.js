import { request, readTask, readPacket, readHandoff, addInstruction, continueTask, pauseClaim, createTask, pickDirectory, submission, setDesktopWake, setDesktopRecovery, openTerminal, archiveDesktopThread, readSessionAccess, setSessionAccess } from "/client.js";
import { renderIcons } from "/icon-render.js";
import { createCliControls, refreshWithFeedback, closeRowMenu, toggleRowMenu, copyIdentifier, chatReferenceAction, rowNote, desktopContextSources, paintWorkCell, paintWorkList } from "/cli-controls.js";
import { taskWindowStatus, terminalNeedsAttention, desktopIdentity, desktopConversationStatus, groupDesktopAgents, placeWork, windowRowKey, desktopRowKey } from "/terminal-status.js";
import { createUpdateControls } from "/updates.js";
import { recoveryTranslations, recoveryMessages, continuationMessage, stateLabels as recoveryStates } from "/recovery-guard.js";
import { createRecoveryGuard } from "/recovery-guard-panel.js";
import { createDesktopDiagnosticsPanel, createDesktopConversationDiagnostics, diagnosticTranslations } from "/channel-diagnostics.js";
import { createNativeApprovals, nativeApprovalTranslations } from "/native-approvals.js";
import { createPanelStore } from "/panel-state.js";
import { createWorkDeletion, workDeletionTranslations } from "/work-delete.js";
import { createConversations, conversationTranslations } from "/conversations.js";
import { createAppConnections, appTranslations } from "/antigravity-app.js";
import { createGeminiWeb, geminiWebTranslations } from "/gemini-web.js";
import { attachReorderDrag } from "/panel-drag.js";
import { openSheet, isDialogBackdrop } from "/sheets.js";
import { createWindowDetail, attachDetailSheet, clearPinnedWindowDetails, windowSettings } from "/window-detail.js";
import { openGuardIncidents, incidentTranslations } from "/guard-incidents.js";
import { completeKeys, insertKey, isArchived, latest, mergeVisibleOrder, moveKey, sortMode } from "/panel-order.js";
import { groupWorkRecords, appendRecordPage, orderWorkRecords, filterWorkRecords, matchesRecordClient, matchesRecordStatus,
  recordExecutor, recordWindow, isGeminiWebExecutor } from "/work-records.js";
const $ = (selector) => document.querySelector(selector);
let language = navigator.language.toLowerCase().startsWith("zh") ? "zh" : "en";
// The client switch is a local view preference, like the language.
const clientKeys = ["claude", "desktop", "codex", "antigravity-app", "antigravity", "gemini-web"];
let savedClient = "codex";
try {
  const value = localStorage.getItem("cli-link-client");
  if (clientKeys.includes(value)) savedClient = value;
} catch {}
try {
  const savedLanguage = localStorage.getItem("agent-bridge-language");
  if (["zh", "en"].includes(savedLanguage)) language = savedLanguage;
} catch {
  // Language selection still works when browser storage is disabled.
}
const translations = {
  "Add window": "添加窗口",
  "Create new": "新建",
  "Connect existing": "接入已有",
  "Recent activity": "最近活动",
  "Organize windows": "批量整理",
  "ultracode (dynamic workflow)": "ultracode（动态工作流）",
  "ultracode requests Claude's dynamic workflow, not deeper single-turn reasoning. Availability depends on the model and native CLI settings.": "ultracode 请求启用 Claude 动态工作流，并非加深单轮思考；是否可用取决于模型和原生 CLI 设置。",
  "Startup choices": "启动选择",
  "Startup mode": "启动方式",
  "Choose in the native CLI": "在原生 CLI 中手动选择",
  "Use saved choices at launch": "启动时使用保存的选择",
  "Trust this directory and its Git repository": "信任此目录及其 Git 仓库",
  "Skip the Claude welcome screen": "跳过 Claude 欢迎引导",
  "Skip first-run setup": "跳过首次设置",
  "Use Windows sandbox without administrator setup": "使用无需管理员设置的 Windows 沙箱",
  "Confirm the warning when full access is selected": "选择完全访问时，确认其风险提示",
  "Saved choices apply only to this window on launch, resume or task dispatch. Execution permissions stay as selected. Login and account confirmations remain in the native CLI.": "保存的选择仅用于此窗口的启动、恢复和任务派发。执行权限仍按所选设置；登录和账户确认仍在原生 CLI 中处理。",
  "Choices already saved in the native CLI remain in place.": "原生 CLI 中已经保存的选择会保留。",
  "The browser could not save or read the pending window request. Check the window list before trying again.": "浏览器无法保存或读取待确认的窗口请求。请先核对窗口列表，再重试。",
  "Refresh channels before saving window settings.": "请先刷新渠道，再保存窗口设置。",
  "This saved request belongs to another panel. Open the original panel to confirm it.": "此请求属于另一个面板，请回到原面板确认。",
  "Filters": "筛选", "More": "更多", "Project": "项目", "All projects": "所有项目",
  "Collaboration space": "协作空间", "All spaces": "全部空间", "Default space": "默认协作空间", "Connection details": "连接详情",
  "Work summary": "工作概况", "Dark mode": "深色模式", "Light mode": "浅色模式", "Toggle color theme": "切换颜色主题",
  "Search CLI windows": "搜索 CLI 窗口", "All clients": "所有客户端", "Background": "后台",
  "Overview": "概览", "Settings": "设置", "Status": "状态", "Run settings": "运行参数",
  "Window information": "窗口信息", "Task records ({count})": "任务记录（{count}）",
  "No current task": "当前没有派发任务", "View task": "查看任务", "Show tasks": "展开任务",
  "Linked Desktop chats": "关联对话", "Diagnostics": "诊断",
  "Using {tool}": "正在使用 {tool}",
  "No CLI windows match these filters.": "没有符合筛选条件的 CLI 窗口。",
  "Windows": "窗口", "Conversation history": "历史会话", "All": "全部", "Default project": "默认项目",
  "Session windows": "会话窗口", "Chat history": "聊天记录", "Tasks & results": "任务与结果",
  "Open and manage connected sessions. A window can contain several saved chats.": "打开和管理已接入的会话窗口。一个窗口可以有多段聊天记录。",
  "Browse saved CLI chats, including archived ones. Desktop history is viewed in Codex Desktop.": "查看 CLI 保存的聊天正文和归档记录；Desktop 的聊天记录在 Codex Desktop 中查看。",
  "Track assigned tasks, progress, reviews and results. One chat can handle several tasks.": "查看派发任务的进度、评审和交付结果。一段聊天可以处理多个任务。",
  "Start with a CLI window": "从一个 CLI 窗口开始",
  "Create a CLI window and choose its channel.": "新建 CLI 窗口，选择要使用的渠道。",
  "Dispatch a focused task to that window.": "把一项明确的工作派给这个窗口。",
  "Review its result in your controller conversation.": "回到主控对话，接收并验收结果。",
  "Guard conversations": "守护对话",
  "Unlinked work": "未关联工作", "Window actions for {title}": "“{title}”的窗口操作",
  "Copy window ID": "复制窗口 ID", "Window ID copied.": "窗口 ID 已复制。",
  "Window group…": "窗口分组…", "Group on reopen": "下次重开时归组",
  "Window group saved for reopening.": "分组已保存，下次重开时生效。", "Applies on reopen.": "下次重开时生效。",
  "Window group was changed by a later action. Check the saved selection.": "分组已被后续操作修改，请核对当前选择。",
  "No registered Desktop conversations": "暂无已登记的 Desktop 对话",
  "Select a registered Desktop conversation for this window group.": "请选择已登记的 Desktop 对话作为窗口分组。",
  "No saved conversation to guard yet.": "还没有可守护的会话。", "Rename…": "重命名…",
  "Rename after this window exits.": "请先关闭此 CLI，再重命名。",
  "Status is unconfirmed. Refresh status first.": "运行状态无法确认，请先刷新状态。",
  "Refresh status": "刷新状态", "Continue task…": "继续任务…", "Reply": "回复", "Start window…": "启动窗口…",
  "Awaiting pickup": "待领取", "Needs your reply": "等你回复",
  "Reminds when the window is idle": "等窗口空闲后提醒", "Pick up manually in that window": "需在该窗口手动领取",
  "Waiting for an available executor": "等待可用执行者",
  "This conversation's ID is unavailable.": "读不到这段对话的 ID。",
  "No Codex Desktop conversations yet.": "还没有 Codex Desktop 对话。",
  "No Codex Desktop conversations are available.": "现在没有可用的 Codex Desktop 对话。",
  "No windows match these filters.": "没有符合筛选条件的窗口。",
  "Search windows or work": "搜索窗口或工作", "Connected to {windows}": "连着 {windows}",
  "Show {count} more": "再显示 {count} 项",
  // One list of windows; task records open from the topbar menu.
  "Task records": "任务记录", "Last used": "最近使用",
  "Code & verification": "代码与验证", "Process & receipts": "过程与回执",
  "Task created": "创建任务", "Execution started": "开始执行", "Execution {attempt} started": "第 {attempt} 次执行",
  "Checkpoint saved": "保存检查点", "Result recorded": "结果记录", "Review recorded": "复核记录",
  "Time not recorded": "时间未记录", "Task information": "任务资料",
  "Code location": "代码位置", "Copy reference": "复制位置或提交号", "Copied.": "已复制。",
  "Cross-session read": "跨会话只读",
  "Clients": "协作连接", "Workers": "后台执行", "Sharing": "跨会话只读",
  "Share all chats in selected clients": "共享所选客户端的全部会话",
  "All connected windows can read shared chats across projects. Messages may contain sensitive information.": "所有接入窗口均可跨项目读取共享会话。正文可能含有敏感信息。",
  "Client selection": "客户端选择",
  "Antigravity CLI": "agy CLI",
  "Individual access (independent of the switch)": "单独共享（不受上方开关影响）",
  "Not sharing": "当前未共享",
  "Clients: {clients} · Individual chats: {chats}": "已共享 {clients} 个客户端 · 单独授权 {chats} 条",
  "Only individual chats: {chats}": "仅单独共享 {chats} 条",
  "Checking access…": "正在核对共享范围…",
  "Sharing paused. You can still remove access.": "共享已暂停，仍可移除授权。",
  "Access unconfirmed": "共享状态未确认",
  "Reload settings": "重新读取设置",
  "Saving access…": "正在保存…",
  "Individual access removed. Still shared by client.": "已移除单独授权，该会话仍通过客户端共享。",
  "Save unconfirmed. Current settings reloaded.": "未收到保存确认，已重新读取当前设置。",
  "Chat reference": "会话引用",
  "Share chat": "共享会话",
  "Paste a chat reference or a Desktop link.": "请粘贴带客户端前缀的会话引用或 Desktop 链接。",
  "Sharing settings changed. Check the refreshed list.": "设置已被更改，请核对刷新后的列表。",
  "Remove": "移除",
  "Unable to update cross-session read settings. Refresh and retry.": "无法保存跨会话只读设置，请刷新后重试。",
  "Directory": "目录",
  "day": "天", "days": "天",
  "Recent work": "近期任务", "7 days": "7 天", "30 days": "30 天", "90 days": "90 天",
  "No time limit": "不限时间", "Search older records": "查询更早记录", "Recent records": "返回近期记录",
  "Searching older records…": "正在查询更早记录…", "No matches in recent records": "近期记录中没有匹配项",
  "Earlier reports": "更早的报告", "Loading earlier reports…": "正在读取更早的报告…",
  "Unable to load earlier reports. Retry.": "暂时无法读取更早的报告，请重试。",
  "No related reports": "暂无关联报告",
  "Loading task records…": "正在读取任务记录…",
  "Unable to load task records. Refresh to retry.": "暂时无法读取任务记录，请刷新重试。",
  "Loading windows...": "正在读取窗口…", "Reading {clients}...": "正在读取 {clients}…",
  "No windows yet.": "还没有窗口。",
  "Older conversations": "更早的对话", "Hide older conversations": "收起更早的对话",
  "Older Codex Desktop chats stay in Codex Desktop.": "更早的 Codex Desktop 对话在 Codex Desktop 里查看。",
  "{count} windows: conversation deleted outside CLI Link.": "{count} 个窗口的对话已在 CLI Link 外删除。",
  "{client}: refresh failed ({message}). Showing the list read at {time}.": "{client}：刷新失败（{message}），下面是 {time} 读取的列表。",
  "{client}: windows could not be read ({message}).": "{client}：读不到窗口（{message}）。",
  "Tasks no window has taken: {count}": "{count} 个任务还没有窗口接手",
  "Select": "选择", "Done": "完成", "Select all": "全选", "{count} selected": "已选 {count} 项",
  "Working on {index} of {total}...": "正在处理第 {index}/{total} 项…",
  "Archive {count}": "归档 {count} 项", "Restore {count}": "还原 {count} 项",
  "Done {done}/{total}.": "已完成 {done}/{total}。",
  "Done {done}/{total}; some were not completed.": "已完成 {done}/{total}，有的未完成。",
  "Restored": "已还原", "Not completed.": "未完成。", "Read-only": "只读",
  "Archiving...": "正在归档…", "Restoring...": "正在还原…",
  "Unconfirmed: refresh to check before trying again.": "结果未确认：先刷新核对，再决定是否重试。",
  "Same chat as an earlier row; not sent again.": "与前面一行是同一段对话，未重复发送。",
  "A request for this window is still unconfirmed.": "这个窗口还有未确认的请求。",
  "This conversation can't be managed here.": "这段对话不能在这里管理。",
  "Close this window before archiving it.": "先关闭这个窗口再归档。",
  "Finish this window's open edit or action first.": "先完成这个窗口正在进行的编辑或操作。",
  "Another request for this window is in progress.": "这个窗口的另一个请求正在进行。",
  "The window list is saving. Try again shortly.": "窗口列表正在保存，请稍后再试。",
  "Not saved. Refresh and try again.": "未保存，请刷新后重试。",
  "Not available for this row.": "这一行不能这样操作。",
  "Connect this chat to CLI Link before archiving it here.": "先把这段对话接入 CLI Link，才能在这里归档。",
  "This service can't archive Codex Desktop chats yet.": "当前服务还不能归档 Codex Desktop 对话。",
  "Wait for this chat's turn to finish before archiving it.": "等这段对话的回合结束再归档。",
  "Archives this chat in Codex Desktop and turns off its wakeup and guard.": "在 Codex Desktop 中归档这段对话，并关闭它的唤醒和守护。",
  "Restores this chat in Codex Desktop. Wakeup and guard stay off.": "在 Codex Desktop 中还原这段对话，唤醒和守护保持关闭。",
  "This chat changed after it was selected. Refresh and select it again.": "选中后这段对话有变化，请刷新后重新选择。",
  "Wait for this Desktop chat to finish and resolve pending actions before archiving it.": "等这段 Desktop 对话结束并处理完待办，再归档。",
  "This Codex Desktop version does not expose chat archiving.": "这个 Codex Desktop 版本不支持归档对话。",
  "This Desktop chat is handling another action. Refresh and try again.": "这段 Desktop 对话正在处理别的操作，请刷新后重试。",
  "Invalid Desktop archive request.": "Desktop 归档请求无效。",
  "Check result": "核对结果",
  "The original archive request is not recorded yet. Check again later.": "原归档请求暂时没有回执，请稍后再核对。",
  "Confirm this window's current task before reopening it.": "当前任务绑定尚未确认，请刷新窗口状态后再重开。",
  "This window's running task changed or could not be confirmed. Refresh before reopening it.": "此窗口的执行任务已变化或尚未确认，请刷新状态后再重开。",
  "The session recovery changed. Refresh and check its handoff before reopening.": "会话恢复状态已变化，请刷新并核对恢复记录后再重开。",
  "The original task must be stopped and belong to this conversation before it can resume.": "原任务仍在运行或已更换绑定，请刷新窗口状态后再接续。",
  "The original task changed before the pending launch could resume.": "等待启动期间原任务已变化，请刷新后重新选择。",
  "Open a fresh conversation to finish this session recovery.": "此次恢复需要新会话，请使用新会话接续入口。",
  "The task changed before its reserved process could start.": "启动前任务已变化，请刷新窗口状态后再接续。",
  "The conversation changed before its task could resume.": "接续前会话已变化，请刷新窗口状态后再重试。",
  "The Codex Desktop task is unavailable.": "读不到这个 Codex Desktop 任务。",
  "This connection belongs to another Codex Desktop task.": "这个连接属于另一个 Codex Desktop 任务。",
  "Select a registered Codex Desktop task.": "请选择已登记的 Codex Desktop 任务。",
  "Wait for the current batch or history action to finish.": "请等当前的批量或历史操作完成。",
  ...workDeletionTranslations,
  ...conversationTranslations,
  ...appTranslations,
  ...geminiWebTranslations,
  ...recoveryTranslations,
  ...diagnosticTranslations,
  ...incidentTranslations,
  ...nativeApprovalTranslations,
  "Reopen CLI with this task": "恢复 CLI 并接收此任务",
  "Startup requested with the task. Waiting for the CLI pickup receipt.": "已请求携带任务启动，等待 CLI 领取回执。",
  "Startup was not confirmed. Refresh before trying again.": "尚未确认启动，请先刷新查看状态。",
  "Claude Code CLI was not found. Install Claude Code, or set KELIVO_BRIDGE_CLAUDE_BIN to the full path of its native executable, then reopen this window.": "未找到 Claude Code CLI。请安装 Claude Code，或将 KELIVO_BRIDGE_CLAUDE_BIN 设为其原生可执行文件的完整路径，然后重新打开此窗口。",
  "Codex CLI was not found. Install Codex CLI, or set KELIVO_BRIDGE_CODEX_BIN to the full path of its native executable, then reopen this window.": "未找到 Codex CLI。请安装 Codex CLI，或将 KELIVO_BRIDGE_CODEX_BIN 设为其原生可执行文件的完整路径，然后重新打开此窗口。",
  "Antigravity CLI was not found. Install Antigravity CLI, or set the user environment variable CLI_LINK_AGY_BIN to the full path of agy.exe, then reopen this window.": "未找到 Antigravity CLI。请安装 Antigravity CLI，或将用户环境变量 CLI_LINK_AGY_BIN 设为 agy.exe 的完整路径，然后重新打开此窗口。",
  "Windows Terminal could not be started. Check its installation, then reopen this window.": "无法启动 Windows Terminal。请检查安装是否正常，然后重新打开此窗口。",
  "Choose on-request or never in window settings; current Codex CLI no longer accepts untrusted or on-failure.": "请在窗口设置中选择 on-request 或 never；当前 Codex CLI 已不再接受 untrusted 或 on-failure。",
  "Choose on-request or never; current Codex CLI no longer accepts untrusted or on-failure.": "请选择 on-request 或 never；当前 Codex CLI 已不再接受 untrusted 或 on-failure。",
  "The window's startup settings could not be prepared. Check its CLI version and isolated configuration, or choose native approvals, then reopen.": "无法准备窗口启动设置。请核对 CLI 版本及独立配置，或改回原生审批，再重新打开。",
  "This task is no longer pending for this CLI window.": "此任务已不再等待该 CLI 领取，请刷新。",
  "Open this task from its saved working directory.": "CLI 工作目录与任务不一致，请使用任务的工作目录。",
  "You": "你",
  "Assistant": "助手",
  "CLI conversation history": "CLI 会话历史",
  "Manage conversations belonging to this panel window. Deletion frees disk space; close the CLI to release running memory.": "管理此面板窗口的会话。删除历史可释放磁盘空间；关闭 CLI 可释放运行内存。",
  "Search title or session ID": "搜索标题或会话 ID",
  "Earlier messages": "更早的消息",
  "Close preview": "关闭预览",
  "No visible messages in this conversation.": "此会话暂无可显示的消息。",
  "Long message shortened.": "长消息已截短显示。",
  "Unable to load conversation history.": "无法加载会话历史，请刷新重试。",
  "Close this CLI before archiving, restoring or deleting its conversations.": "请先关闭此 CLI，再归档、恢复或删除会话。",
  "No saved conversations match.": "没有匹配的会话历史。",
  "Current conversation": "当前会话",
  "Conversation information": "会话信息",
  "Conversation link": "对话链接",
  "Link conversation": "关联",
  "Auto-handoff on limit / no-compact": "撞限或禁压缩时自动换窗接续",
  "Optional turn threshold (10–500)": "可选轮次阈值（10–500）",
  "Use the turn threshold only": "仅按轮次阈值接续",
  "Auto-handoff settings saved.": "已保存自动接续设置。",
  "Save auto-handoff": "保存自动接续设置",
  "Confirmed session limit or unsupported compaction": "已确认会话撞限或不支持压缩",
  "Off by default. Reopen for managed control. Leave turns blank for limits only. Review or uncertain delivery stops automation; no automatic retry.": "默认关闭。重开窗口后启用托管控制。轮次留空时仅在撞限或禁压缩时接续。需要核对或投递不确定时即停止，不会自动重试。",
  "Check the saved auto-handoff settings before trying again.": "请先核对已保存的自动接续设置，再决定是否重试。",
  "Conversation handoff": "接续操作",
  "In use": "当前使用",
  "Use conversation": "使用",
  "Unlink conversation": "取消关联",
  "Conversation ID": "会话编号",
  "Applies to the next request. Continue a paused window after switching.": "下次请求生效；若窗口已暂停，切换后继续任务。",
  "Applies on resume.": "继续会话时生效。",
  "Saved conversation": "已保存会话",
  "View conversation": "查看聊天",
  "Delete permanently": "彻底删除",
  "Remove window": "移除窗口",
  "Close this CLI before removing the window.": "请先关闭此 CLI 窗口。",
  "Remove “{title}” from the CLI Link list? Native conversation files and task history are kept.": "仅从 CLI Link 列表中移除“{title}”？原生会话文件和任务历史会保留。",
  "Window removed.": "窗口已移除。",
  "This window has a saved conversation. Use Delete permanently instead.": "此窗口有已保存的会话，请改用“彻底删除”。",
  "Complete or cancel linked tasks and acknowledge pending messages first.": "请先完成或取消关联任务，并签收待处理消息。",
  "Confirm permanent deletion": "确认彻底删除",
  "Conversation permanently deleted.": "会话已彻底删除。",
  "Delete only this conversation? The window will be removed if it is empty. This cannot be undone. Project files and task reports are kept.": "仅彻底删除这条会话？如果窗口中不再有会话，将一并移除窗口。此操作无法撤销。项目文件和任务报告会保留。",
  "Delete this window and all its saved conversations? This cannot be undone. Project files and task reports are kept.": "彻底删除此窗口及其所有已保存的会话？此操作无法撤销。项目文件和任务报告会保留。",
  "Window and saved conversations permanently deleted.": "窗口及其已保存的会话已彻底删除。",
  "Conversation deleted. The window still has other saved conversations.": "会话已删除。窗口中还有其他已保存的会话，因此保留窗口。",
  "Conversation deleted. To remove the window, finish or cancel linked tasks and acknowledge pending messages.": "会话已删除。窗口仍有未完成的任务或未签收的消息。请完成或取消关联任务、签收消息后，再删除窗口。",
  "Conversation deleted. Close all other windows using the remaining conversations, then retry.": "会话已删除。请关闭正在使用其余会话的其他窗口，再重试。",
  "Conversation deleted. The window was kept because CLI exit could not be confirmed. Refresh its status before retrying.": "会话已删除。无法确认 CLI 已退出，已保留窗口。请刷新状态后重试。",
  "Conversation deleted. The window changed and was kept. Refresh it before retrying.": "会话已删除。窗口状态已变更，已保留窗口。请刷新后重试。",
  "Conversation deleted. The history location changed. Check it before deleting the window.": "会话已删除。历史记录的存储位置已变更，请核对后再删除窗口。",
  "Conversation deleted. The remaining history changed or could not be verified. Review it before deleting the window.": "会话已删除。其余历史记录已变更或无法核实，请核对后再删除窗口。",
  "Conversation deleted. The window was kept because automatic recovery may still be enabled.": "会话已删除。无法确认自动恢复已关闭，已保留窗口。",
  "Conversation deleted. The window was kept. Refresh its status before retrying.": "会话已删除，窗口已保留。请刷新状态后重试。",
  "Conversation restored.": "会话已恢复。",
  "Window action submitted.": "已提交打开会话，请查看窗口状态。",
  "Saved in this CLI window": "保存在此 CLI 窗口中",
  "Saved conversation not found": "未找到已保存的会话",
  "Codex CLI history is stored separately from Desktop history.": "此 Codex CLI 的历史与 Desktop 历史分开保存。",
  "Archiving hides this conversation. You can restore it from CLI history.": "归档后隐藏此会话，可从 CLI 会话历史中恢复。",
  "Archive this conversation? You can restore it here. Task results and project files are kept.": "归档此会话？之后可在这里恢复，任务结果和项目文件会保留。",
  "This conversation is not available in this CLI window's history.": "此 CLI 窗口的历史中没有这条会话。",
  "Confirm the exact conversation to delete.": "请确认要删除的具体会话。",
  "Codex history management is unavailable. Check the local CLI installation.": "Codex 历史管理不可用，请检查本机 CLI 安装。",
  "The history action was not confirmed. Refresh the conversation before trying again.": "未能确认历史操作结果，请刷新会话后重试。",
  "Send takeover to CLI": "发送接手指令到 CLI",
  "Automatically remind this CLI about new tasks": "有新任务时自动提醒此 CLI（保存后生效）",
  "Use the native queue to remind this Codex session about work and messages. Keep the panel service running; you can close the browser tab.": "通过原生队列提醒此 Codex 会话处理工作与消息。请保持面板服务运行，浏览器标签可以关闭。",
  "Takeover queued in this CLI. Follow its task receipts for completion.": "接手指令已排入该 CLI，请查看它的任务回执确认完成情况。",
  "Delivery is unconfirmed. Check this CLI before sending another instruction.": "无法确认是否送达，请先检查这个 CLI，再决定是否发送新指令。",
  "Link a Desktop task to this CLI window in the panel first.": "请先为此 CLI 关联 Desktop 任务。",
  "This Codex version does not support native message queues.": "此 Codex 版本不支持原生消息队列，可复制接手指令。",
  "Desktop context": "Desktop 接手关联",
  "Desktop task link": "添加 Desktop 任务链接",
  "Paste the task link to connect this CLI. Linking works while the window is running.": "粘贴要接手的任务链接。CLI 正在运行时也能关联。",
  "No Desktop task linked": "尚未关联 Desktop 任务",
  "Add a Desktop task without removing other links. Selecting context does not change where task replies are sent.": "可关联多个 Desktop 任务。切换当前上下文不会改变任务回信的接收窗口。",
  "Default Desktop context: {title}": "当前上下文：{title}",
  "No default Desktop context": "尚未选择当前上下文",
  "Current context": "当前上下文",
  "Use this context": "切换到此上下文",
  "Remove this link": "移除此关联",
  "Use Desktop context {title}": "切换到 Desktop 上下文 {title}",
  "Remove Desktop link {title}": "移除 Desktop 关联 {title}",
  "Default Desktop context selected. Task replies are unchanged.": "当前上下文已切换，任务回信接收窗口保持原样。",
  "Desktop context removed. Other links and task replies are unchanged.": "已移除此关联，其他关联和任务回信接收窗口保持原样。",
  "Save Desktop link": "保存关联",
  "Copy CLI takeover instruction": "复制 CLI 接手指令",
  "Desktop task linked. Send or copy the takeover instruction for this CLI.": "已关联。可直接发送接手指令，也可以复制后粘贴到这个 CLI。",
  "Desktop task unlinked.": "已解除 Desktop 关联。",
  "Takeover instruction copied. Paste it into this CLI.": "接手指令已复制，请粘贴到这个 CLI。",
  "Read the linked Desktop context, then continue only the work assigned to this CLI.": "先读取已关联的 Desktop 聊天上下文，再继续分配给这个 CLI 的工作。",
  "If that tool is not loaded, run this PowerShell command:": "如果尚未加载这个工具，运行以下 PowerShell 命令：",
  "Use nextCursor for older context. Keep this CLI identity and check CLI Link tasks and handoff before editing.": "需要更早记录时使用 nextCursor 翻页。保留当前 CLI 身份，先检查 CLI Link 任务与交接再修改文件。",
  "Paste a Codex Desktop task link or task ID.": "请粘贴 Codex Desktop 任务链接或任务 ID。",
  "This Desktop task is not in this Windows user's local history.": "当前 Windows 用户的本地记录中没有这个 Desktop 任务。",
  "The Desktop history is unavailable or its format has changed. Open the task in Desktop and try again.": "本地聊天记录不可读或格式已变化，请在 Desktop 打开该任务后重试。",
  "Install update": "一键升级",
  "Retry update": "重试升级",
  "Updating...": "正在升级…",
  "Checking for running tasks before updating...": "正在检查是否有在办任务…",
  "Checking the update status...": "正在重新确认更新状态…",
  "Downloading the update package...": "正在下载更新包…",
  "Checking the package before switching versions...": "正在校验更新包，校验通过后再切换版本…",
  "Restarting the panel. Your configuration and tasks are kept.": "正在重启面板，配置和任务数据会保留。",
  "The update has been installed.": "新版本已安装完成。",
  "The new version could not start. The previous version has been restored.": "新版本未能启动，已恢复到之前的版本。",
  "The update was interrupted. Start the panel again to check its status.": "更新已中断，请重新启动面板查看状态。",
  "The update failed. Your configuration and task data have been kept.": "更新失败，配置和任务数据已保留。",
  "Finish running tasks before installing an update.": "请等正在执行的任务结束后再升级。",
  "Confirm the previous window has stopped before updating.": "更新前，请先核实原窗口是否已停止。",
  "View task · {project} / {taskId}": "查看任务 · {project} / {taskId}",
  "Another panel action is still running. Try the update when it finishes.": "面板还有操作未完成，请完成后再升级。",
  "The available release changed. Check for updates again.": "可用发行版已发生变化，请重新检查更新。",
  "This release has no Windows package with a verified checksum.": "此发行版没有带校验信息的 Windows 安装包。",
  "The package checksum did not match. The active version was kept.": "更新包校验失败，当前版本保持不变。",
  "Another update is already running.": "已有更新正在执行，请稍候。",
  "Automatic installation requires the Windows portable package.": "一键安装更新需使用 Windows 便携包。",
  "Installing an update briefly restarts this panel and preserves configuration and tasks.": "安装更新会短暂重启面板，并保留配置和任务数据。",
  "The update status is unavailable. Reopen the panel to check before retrying.": "暂时无法确认更新状态，请重新打开面板检查后再决定是否重试。",
  "The update could not start. Refresh its status and try again.": "无法开始更新，请刷新状态后重试。",
  "The panel is restarting for an update. Please wait.": "面板正在重启以完成更新，请稍候。",
  "Updates": "版本更新",
  "New version": "有新版",
  "Gemini extension": "Gemini 插件",
  "The last saved version is ready. Reload the extension and refresh Gemini.": "已恢复到最后保存的版本。请重新加载原扩展，再刷新 Gemini。",
  "First time? Enable Developer mode and choose Load unpacked. Already installed? Reload the existing extension.": "首次使用请打开开发者模式，选择「加载已解压的扩展程序」。已安装时只需重新加载原扩展。",
  "Prepare extension": "准备插件",
  "Copy path": "复制路径",
  "Update extension": "更新插件",
  "Roll back": "回退到上一版",
  "Checking the extension…": "正在检查插件…",
  "Preparing the extension…": "正在准备插件…",
  "Switching versions…": "正在切换版本…",
  "Create a fixed folder in this portable installation. If you already use another folder, keep using that path.": "将在便携目录下创建固定文件夹。已从其他目录加载过插件，请继续用原路径更新。",
  "In your browser’s Extensions page, enable Developer mode, choose Load unpacked and select this folder.": "在浏览器扩展管理页打开开发者模式，点「加载已解压的扩展程序」，选择这个文件夹。",
  "Reload CLI Link · Gemini on the Extensions page, then refresh Gemini.": "请在扩展管理页重新加载插件，再刷新 Gemini。",
  "Update this folder to the bundled version. Your previous copy will be saved.": "用随包版本更新这个文件夹，当前版本会保留一份备份。",
  "The extension was rolled back. Reload it on the Extensions page and refresh Gemini.": "已回退。请在扩展管理页重新加载插件，再刷新 Gemini。",
  "Keep the original folder. CLI Link could not verify the extension or its backup.": "插件目录或备份与记录不符。请保留原文件，核对目录后再试。",
  "The version changed. Reopen this dialog to check it.": "版本已变化，请重新打开这个窗口核对。",
  "Could not confirm the extension status. Reopen this dialog to check it.": "无法确认插件状态，请重新打开这个窗口核对。",
  "Select the path and copy it manually.": "请选中路径手动复制。",
  "Version & updates": "版本与更新",
  "Current version: {version}": "当前版本：{version}",
  "Current version: {version} (build {releaseId})": "当前版本：{version}（构建 {releaseId}）",
  "Latest stable version: {version}": "最新稳定版：{version}",
  "Version unavailable": "版本暂不可用",
  "Loading version information...": "正在读取版本信息…",
  "Check for updates": "检查更新",
  "Checking for updates...": "正在检查更新…",
  "An update source has not been set for this build.": "此版本尚未设置更新来源。",
  "The update source is invalid. Check the release configuration.": "更新来源无效，请检查发行配置。",
  "Updates have not been checked yet.": "尚未检查更新。",
  "A new version is available.": "发现可用的新版本。",
  "A task blocked the last update.": "上次升级被任务拦截。",
  "You are using the latest stable version.": "当前已是最新稳定版。",
  "This build is newer than the latest published stable version.": "当前版本比已发布的最新稳定版更新。",
  "No public stable release is available, or the release source cannot be accessed.": "暂无可用的公开稳定版，或无法访问发行来源。",
  "GitHub has limited update checks. Try again later.": "GitHub 暂时限制了更新检查，请稍后再试。",
  "Unable to check for updates. Check your connection and try again.": "未能检查更新，请检查网络后重试。",
  "The release information could not be verified.": "无法确认返回的版本信息。",
  "Last checked: {time}": "上次检查：{time}",
  "No release notes were provided.": "此版本没有提供更新说明。",
  "Open the release page for the complete notes.": "完整更新说明请查看发布页。",
  "View release & download": "查看新版与下载",
  "Update checks do not install software or stop running work.": "检查更新不会安装软件或停止正在执行的工作。",
  "Automatic installation is not available in this build.": "此版本暂不支持自动安装更新。",
  "Read-only panels show version information but cannot start an update check.": "只读面板可查看版本信息，但不能发起更新检查。",
  "Wake on results": "有结果时唤醒",
  "Check notification delivery": "通知送达情况待核对",
  "Reconnect from Desktop": "请在 Desktop 重新连接",
  "Notify on messages or results": "有消息或结果时通知",
  "When a message or task result is sent to this Desktop task, it runs one turn to handle it. Broadcasts do not wake it.": "收到发给这个 Desktop 任务的消息或任务结果时，让它自动运行一轮来处理。广播不会唤醒它。",
  "Waiting for your action": "等你处理",
  "Message notifications paused after a rapid back-and-forth; result notifications continue. Turn notifications off and on to restart.": "消息往来过于频繁，消息通知已暂停，结果通知照常；关闭再开启通知可重新开始。",
  "Connect wakeup": "连接唤醒",
  "Setup request copied; paste it into this Desktop task.": "连接指令已复制，请粘贴到对应的 Desktop 任务。",
  "Saving wakeup settings...": "正在保存唤醒设置…",
  "Unable to copy setup request.": "未能复制连接指令。",
  "Connect wakeup from this Codex Desktop task first.": "请先从对应的 Codex Desktop 任务连接唤醒。",
  "Wakeup settings changed. Refresh before saving.": "唤醒设置已变化，请刷新后再保存。",
  "Reconnect wakeup from Codex Desktop.": "请从 Codex Desktop 重新连接唤醒。",
  "Resume after 429": "429 自动续跑",
  "Watching for rate limits": "等待限流时自动续跑",
  "The update stopped, but its final status could not be saved. Restart CLI Link before retrying.": "更新已停止，但最终状态未能保存。请重启 CLI Link 后再重试。",
  "Enable again": "重新开启",
  "Continuous rate-limit timeout; automatic resume has stopped.": "连续限流已达到时限，停止自动重试。",
  "Sends one Continue only when this task's latest failed turn reports HTTP 429 or rate limit exceeded. Keep the panel running. Running tasks and approval requests are left for you.": "仅在此任务最新一轮已明确失败，且错误报告 HTTP 429 或 rate limit exceeded 时发送一条“继续”。请保持面板运行；任务正在执行或等待授权时不会发送。",
  "Retries pause after continuous 429 failures reach this duration; 0 means no time limit. A completed turn resets the timer. 402 and other stop conditions still pause retries.": "连续 429 达到时限后暂停；0 表示不限时长。真正完成一轮后计时清零。402 及其他停止条件仍会暂停自动续跑。",
  "Invalid retry settings. Use 2–3600 seconds and 0–120 minutes (0 means no time limit).": "间隔应为 2–3600 秒，连续失败时限应为 0–120 分钟（0 表示不限时长）。",
  "This Desktop task already has retry controls in another connection. Use that connection.": "这个 Desktop 任务已在另一条连接中设置自动续跑，请从那条连接管理。",
  "Last run: {identity}": "上次运行：{identity}",
  "Conversation": "会话",
  "Conversation name": "会话名称",
  "Archived": "已归档",
  "Show archived": "显示已归档",
  "Cancel": "取消",
  "Shared with CC Switch": "与 CC Switch 共用记录",
  "Archived in CLI Link; hidden from CC Switch": "已归档，CC Switch 中暂不显示",
  "Not found in shared history": "共享记录中已找不到此会话",
  "History will be shared on the next launch": "下次启动时接入共享记录",
  "Conversation status is unconfirmed": "会话状态待确认",
  "No saved conversation yet": "尚未保存会话",
  "Archive conversation": "归档会话",
  "Restore conversation": "还原会话",
  "Names are shared with CC Switch. Close all copies of this conversation before renaming or archiving. Refresh each app to see changes.": "会话名称与 CC Switch 共用。改名或归档前，请关闭使用此会话的所有窗口；另一边刷新后显示更改。",
  "Hide this conversation from CLI Link and CC Switch? You can restore it in CLI Link. Task results and project files are kept.": "将此会话从 CLI Link 和 CC Switch 列表中收起？可以在 CLI Link 还原，任务结果和项目文件会保留。",
  "Conversation archived.": "会话已归档。",
  "Conversation restored. Refresh CC Switch to see it.": "会话已还原，CC Switch 刷新后可见。",
  "This conversation is no longer in shared history. Opening a new session does not restore it.": "共享记录中已找不到此会话。新建会话不会恢复原记录。",
  "The saved conversation does not match its native identity.": "会话记录与原生身份不符，暂时无法管理。",
  "This conversation is not available in the shared CC Switch history.": "CC Switch 共享目录中没有可管理的此会话。",
  "The conversation changed. Refresh before trying again.": "会话已发生变化，请刷新后重试。",
  "Window focus requested. Check Windows Terminal.": "已请求显示窗口，请查看 Windows Terminal。",
  "Associated window: {title}": "关联窗口：{title}",
  "Confirm channel switch": "确认切换",
  "Save settings": "保存设置",
  "Discard changes": "取消更改",
  "Unsaved changes. Confirm below to apply them.": "尚未保存，请点击下方按钮确认。",
  "Save the changes below before resuming this session.": "请先保存下方更改，再恢复此会话。",
  "Next launch channel: {channel}": "下次启动渠道：{channel}",
  "Channel settings saved: {channel}. Continue in the same window.": "已保存渠道设置：{channel}。在原窗口输入“继续”使用新渠道。",
  "Saved for next launch: {channel}. Resume this session to use it.": "已保存：{channel}。点击“恢复会话”后使用该渠道。",
  "Switch channel": "切换渠道",
  "Channel switched to {channel}. The next request uses it.": "已切换到 {channel}，下次请求生效。",
  "Switch channel for {title}: {channel}": "切换 {title} 的渠道：{channel}",
  "Switch channel · next request": "切换渠道，下次请求生效",
  "Current channel": "当前渠道",
  "Review unsaved settings": "查看未保存的设置",
  "Save or discard the settings draft before switching channels.": "请先保存或放弃设置草稿，再切换渠道。",
  "Reopen this older Codex window once to enable live channel switching.": "这个 Codex 窗口使用旧版启动器，重新打开一次后即可热切换。",
  "Channel changes are unavailable in this window's current state. Refresh its status first.": "此窗口当前状态暂不能切换渠道，请先刷新状态。",
  "Reopen this window to change a Magpie channel.": "切换 Magpie 渠道需要重新打开这个窗口。",
  "Unable to load channels. Try again.": "渠道列表加载失败，请重试。",
  "Keeps this window, conversation and model. Applies to the next request; send Continue if the CLI is paused.": "保留当前窗口、会话和模型。下次请求使用新渠道；若已暂停，在原窗口输入“继续”。",
  "Channel updated for this session. If paused, send Continue in the same window.": "已更新本会话的渠道。若已暂停，在原窗口输入“继续”。",
  "Live channel changes require a running window with channel reload support. Reopen an older Codex window once to enable it.": "热切换需要正在运行的受支持窗口；旧版 Codex 窗口重新打开一次后即可使用。",
  "The window's isolated settings are invalid. Repair them before switching channels.": "此窗口的独立配置无效，请修复后再切换渠道。",
  "Check the new terminal directory and local CLI settings.": "请检查新终端目录和本机 CLI 设置。",
  WORKSPACE: "工作区",
  "LOCAL WORKSPACE": "本地工作区",
  AGENTS: "执行端",
  Tasks: "任务",
  Workbench: "工作台",
  "Progress, reviews and results in one place.": "查看进展、审查与结果。",
  "All CLI Link windows in one place, across projects.": "统一管理各个项目的 CLI Link 窗口。",
  "Open a CLI": "打开 CLI",
  "Dispatch work": "派发工作",
  "Dispatch a task": "派发一项任务",
  "Send one focused task to an existing CLI window.": "把一项明确任务交给已有 CLI 窗口。",
  "Task title": "任务标题",
  "A short name for this work": "为这项工作写一个简短名称",
  Goal: "目标",
  "What should the CLI complete?": "希望 CLI 完成什么？",
  "Execution CLI window": "执行 CLI 窗口",
  "Reviewer (optional)": "审查者（可选）",
  "No reviewer": "不指定审查者",
  "Review focus (optional)": "审查重点（可选）",
  "Check the implementation and tests": "检查实现和测试",
  "Dispatch task": "派发任务",
  Close: "关闭",
  "Loading CLI windows...": "正在读取 CLI 窗口…",
  "No active CLI windows": "暂无可用 CLI 窗口",
  "Choose an execution window first.": "请先选择执行窗口。",
  "Selected window unavailable": "已选窗口不可用",
  "Select an available execution window before dispatching.": "请重新选择可用的执行窗口后再派发。",
  "Select an available review window or choose no reviewer.": "请重新选择可用的审查窗口，或选择不指定审查者。",
  "Task dispatched to {agent}.": "任务已派给 {agent}。",
  "Workflow dispatched to {agent}; review queued for {reviewer}.": "任务已派给 {agent}；审查已排队给 {reviewer}。",
  "Dispatch request is unconfirmed. Retry the same request before changing it.": "派发结果尚未确认。请先重试原请求，再修改内容。",
  "Unable to dispatch this task. Your draft is kept.": "暂时无法派发任务，草稿已保留。",
  "No compatible CLI window": "没有可用的 CLI 窗口",
  "Task dispatched": "任务已派发",
  "{title} is queued for its CLI window to claim.": "“{title}”已排队，等待 CLI 窗口领取。",
  "Task confirmed for {title}.": "已确认“{title}”的派发请求。",
  "Invalid task request": "任务请求无效",
  "The selected CLI window is not connected to this project yet.": "所选 CLI 窗口尚未接入此项目。",
  "Choose a different review CLI window.": "请选择另一个 CLI 窗口作为审查者。",
  "This request ID was already used for a different task.": "该请求标识已用于另一项任务。",
  "Unable to create this task. Refresh and try again.": "暂时无法创建任务，请刷新后重试。",
  "This older task cannot confirm the original request. Check the existing task before sending new work.": "这项旧任务无法确认原请求，请先检查已有任务，再派发新工作。",
  "Unable to confirm this task. Retry the same request.": "暂时无法确认这项任务，请重试原请求。",
  "Search work": "搜索工作",
  "Work type": "工作类型",
  "All work": "全部工作",
  "Your work": "我的工作",
  "With review": "含审查的工作",
  "Standalone reviews": "独立审查",
  "Standalone reports": "独立报告",
  "Standalone report": "独立报告",
  "External windows & channels": "协作设置",
  "External collaborators": "外部协作窗口",
  "Default channels for background tasks": "后台任务默认渠道",
  "Window status": "当前状态",
  "Pin": "固定",
  "Pinned": "已固定",
  "Pin sidebar": "固定侧栏",
  "Unpin sidebar": "取消固定侧栏",
  "Select a window": "选择一个窗口",
  "No external collaborators are connected.": "还没有从面板外接入的协作窗口。",
  "Manage windows": "管理窗口",
  "Open CLI windows keep their own channels. App channels are managed in CC Switch.": "已打开的 CLI 使用各自渠道；App 渠道在 CC Switch 中管理。",
  "Windows joined outside the panel": "面板外接入的窗口",
  "Background CLI channels": "后台 CLI 渠道",
  "{count} available": "{count} 个可用",
  "{count} need attention": "{count} 项需关注",
  "Latest result": "最近结果",
  "Read full result": "展开完整结果",
  "Show less": "收起",
  "Close details": "收起详情",
  "Next step": "下一步",
  "Read full next step": "展开下一步",
  "Work stages": "工作阶段",
  "Related reports": "相关报告",
  "Read report": "查看报告",
  "Full report": "报告全文",
  "This conversation's owner is unconfirmed. Refresh before changing it.": "尚未确认这条会话的管理归属，请刷新后再操作。",
  "Waiting for a result": "等待结果",
  "Waiting for CLI pickup": "等待 CLI 窗口领取",
  "Open the CLI window and send it this pickup instruction.": "打开 CLI 窗口，输入这条接活指令即可领取任务。",
  "Pickup instruction": "接活指令",
  "Copy pickup instruction": "复制接活指令",
  "Pickup instruction copied.": "接活指令已复制。",
  "CLI Link project={project}, agentId={agentId}, taskId={taskId}. Read cli_link_get_task. Check cli_link_get_handoff for prior or unclear execution. If pending and eligible, use cli_link_claim_task, work in the saved scope and report the result.": "CLI Link project={project}、agentId={agentId}、taskId={taskId}。先读 cli_link_get_task。任务执行过或归属不明时，再查 cli_link_get_handoff。确认待执行且本窗口可领取后，用 cli_link_claim_task 领取，按已保存的范围执行并回传结果。",
  "This CLI window is no longer registered. Refresh windows or open a new CLI.": "未找到这个 CLI 窗口，请刷新窗口列表或打开新的 CLI。",
  "Your instruction stays queued until this CLI window next claims the task.": "补充指令会保存在队列中，等待这个 CLI 窗口下次领取任务。",
  "Submitting saves a follow-up for this CLI window to claim.": "提交后保存后续任务，等待这个 CLI 窗口主动领取。",
  "Your instruction stays queued until the selected Desktop client next claims the task.": "补充指令会保存在队列中，等待所选 Desktop 客户端下次领取任务。",
  "Submitting saves a follow-up for the selected Desktop client to claim.": "提交后保存后续任务，等待所选 Desktop 客户端主动领取。",
  "Queue follow-up": "排队后续任务",
  "Work in progress": "正在执行",
  "Choose work to see its result.": "选择一项工作，查看结果与下一步。",
  "Start in a CLI window. Its CLI Link tasks will appear here.": "从 CLI 窗口开始工作；登记到 CLI Link 的任务会出现在这里。",
  "This task will be queued for the existing CLI window to claim. Open that window and ask it to receive the task.": "提交后任务等待已有 CLI 窗口主动领取；请打开该窗口，让它接收任务。",
  Reviews: "审查",
  Reports: "报告",
  Views: "视图",
  Language: "界面语言",
  "Connecting...": "正在连接...",
  "Connecting windows": "正在连接窗口",
  "Startup animation": "开屏动效",
  "Checking coordinator": "正在检查协调器",
  "Coordinator running": "协调器运行中",
  "Coordinator stopped": "协调器已停止",
  "Read only": "只读",
  Live: "自动刷新",
  Refresh: "刷新",
  "Refreshing...": "正在刷新…",
  Refreshed: "已刷新",
  "Refresh failed. Try again.": "刷新失败，请重试。",
  "Task totals": "任务统计",
  "In progress": "进行中",
  Waiting: "等待中",
  Pending: "待执行",
  "Awaiting review": "待审查",
  Blocked: "已阻塞",
  Completed: "已完成",
  Cancelled: "已取消",
  Approved: "已通过",
  "Changes requested": "需修改",
  "Needs input": "待补充信息",
  "Needs attention": "需关注",
  Available: "可用",
  Unavailable: "不可用",
  Degraded: "已降级",
  Stale: "心跳已过期",
  "Conversation state unconfirmed": "会话状态未确认",
  "Unconfirmed": "未确认",
  "Conversation archived": "会话已归档",
  "No active turn observed": "当前无运行回合",
  "Waiting for next turn": "等待下一回合",
  "Waiting to retry": "等待恢复",
  "Conversation unavailable": "暂时无法连接会话",
  "Agent registration heartbeat": "协作登记心跳",
  "Task dispatch status": "任务调度状态",
  "Last conversation check": "最近会话检查",
  "Degraded quality": "质量已降级",
  Unknown: "未知",
  Implementation: "实现",
  Review: "审查",
  "Review request": "审查请求",
  Result: "结果",
  Research: "研究",
  Coordination: "协调",
  Decision: "决策",
  Note: "备注",
  System: "系统",
  User: "用户",
  "Google account": "Google 账号",
  "Saved API channels could not be read.": "暂时无法读取已保存的 API 渠道。",
  "Loading models…": "正在读取模型…",
  "No models reported by this session.": "本会话尚未返回可用模型。",
  "Could not read this session’s models.": "暂时无法读取本会话的模型。",
  "Open this agy window and sign in to Google.": "请打开这个 agy 窗口，登录 Google 账号。",
  "State proposal": "状态提案",
  "State update applied": "状态已更新",
  "Search tasks and reports": "搜索任务与报告",
  "Task status": "任务状态",
  "All statuses": "全部状态",
  "Awaiting data": "正在等待数据",
  "Updated {time}": "更新于 {time}",
  "Connection unavailable": "连接不可用",
  "CLI Link service is unavailable. Retry after checking its process.":
    "CLI Link 服务不可用，请检查服务后重试。",
  Items: "条目",
  "Selected item": "所选条目",
  "TASK / OWNER": "任务 / 执行者",
  "REPORT / AUTHOR": "报告 / 作者",
  STATUS: "状态",
  "No matching items": "没有匹配的条目",
  "No items yet": "暂无条目",
  "No item selected": "尚未选择条目",
  "Loading report": "正在加载报告",
  "{count} item": "{count} 项",
  "{count} items": "{count} 项",
  " / latest {count}": " / 最近 {count} 条",
  "Download report": "下载报告",
  Unassigned: "未分配",
  Summary: "摘要",
  Verification: "验证记录",
  "History & identity": "历史与版本",
  REPORT: "报告",
  RESULT: "结果",
  "NEXT ACTION": "下一步",
  TASK: "任务目标",
  VERIFICATION: "验证记录",
  REVIEW: "审查",
  "No result recorded yet.": "暂无结果记录。",
  "Approval decision recorded; execution unconfirmed": "审批决定已保存，执行结果待确认",
  "The saved decision does not confirm tool execution. Open the CLI to check its result.": "保存审批决定不代表工具已经执行，请打开 CLI 核对结果。",
  "No verification recorded yet.": "暂无验证记录。",
  "Not recorded": "未记录",
  ID: "标识",
  Created: "创建时间",
  Reviewed: "审查时间",
  Source: "来源",
  Revision: "修订号",
  Attempts: "尝试次数",
  "Base commit": "基准提交",
  Candidate: "候选版本",
  Snapshot: "快照",
  "Worker PID": "执行进程 PID",
  Started: "开始时间",
  "CLI Link / Local": "CLI Link / 本地",
  "Local controls": "本地操作",
  "Execution": "执行过程",
  "Task & history": "任务与历史",
  "Add instruction": "追加指令",
  "CLI output": "CLI 输出",
  "Open CLI output": "打开 CLI 输出窗口",
  "Show terminal": "显示执行终端",
  "CLI default": "CLI 默认模型",
  "Execution not recorded": "执行端未记录",
  "Model reported by CLI": "CLI 回报的模型",
  "Model requested for this run": "本轮指定的模型",
  "Model identity was not recorded": "未记录模型身份",
  "Configured model": "指定模型",
  "Reported model": "CLI 回报模型",
  "Terminal": "执行终端",
  "No activity recorded for this run.": "本轮没有执行过程记录。",
  "Recent operations": "最近操作",
  "Elapsed": "耗时",
  "Responses": "回复次数",
  "Tool calls": "工具调用",
  "Starting": "正在启动",
  "Initialized": "已初始化",
  "Responding": "正在回复",
  "Using tools": "正在调用工具",
  "Reading": "读取文件",
  "Searching": "搜索",
  "Editing": "修改文件",
  "Running command": "运行命令",
  "Tool operation": "工具操作",
  "Other operation": "其他操作",
  "Result received": "收到结果",
  "Verifying": "正在验证",
  "Run finished": "本轮已完成",
  "Run failed": "本轮未完成",
  "Interrupted": "已中断",
  "Queued": "等待接收",
  "Received": "已领取",
  "{count} queued": "{count} 条待接收",
  "Received by {agent}, run {attempt}": "{agent} 已领取 · 第 {attempt} 轮",
  "Queue instruction": "排入下一轮",
  "Run follow-up": "开始后续一轮",
  "Save instruction": "保存指令",
  "Submitting...": "正在提交…",
  "Instruction": "补充指令",
  "Describe the next change, review focus, or missing information.": "补充修改要求、审查重点或缺失的信息。",
  "Your instruction stays queued until the executor confirms receipt.": "补充指令会保留在队列中，直到执行端确认接收。",
  "Submitting starts one follow-up run when the coordinator is available.": "提交后，协调器可用时会执行后续一轮。",
  "Your instruction will be included when this task is next claimed.": "任务下次被领取时，会一并收到这条指令。",
  "Coordinator is stopped. Instructions stay queued until it resumes.": "协调器已停止，指令会保留在队列中等待恢复。",
  "Instruction queued. It has not been received yet.": "指令已排队，尚未被执行端领取。",
  "Instruction saved. Delivery status appears below.": "指令已保存，接收状态见下方记录。",
  "Instruction saved for {title}.": "已为“{title}”保存指令。",
  "Dismiss notification": "关闭提示",
  "Delivery paused": "接收已暂停",
  "Task is blocked. Saved instructions stay queued until the task is resumed.": "任务已阻塞，已保存的指令暂停接收，等待任务恢复。",
  "Task changed. Refresh and try again.": "任务状态已变化，请刷新后重试。草稿已保留。",
  "Wait for the current review to finish before reopening implementation.": "请等当前审查结束，再追加实现要求。",
  "Instruction limit reached. Create a new task.": "该任务的指令记录已达上限，请创建新任务。",
  "Cancelled tasks cannot receive instructions.": "已取消的任务无法接收追加指令。",
  "This request ID was already used for a different instruction.": "该请求标识已被另一条指令使用。",
  "Unable to queue this instruction in the current task state.": "当前任务状态暂时无法追加指令。",
  "Refresh the dashboard before submitting an instruction.": "请刷新面板后再次提交指令。",
  "Dashboard is read only": "当前面板为只读模式",
  "Invalid instruction request": "指令请求无效",
  "Unable to submit. Your draft is kept; retry to check the same request.": "提交未得到确认，草稿已保留；重试会核对同一请求，避免重复提交。",
  "Earlier results": "之前的结果",
  "Previous run": "上一轮结果",
  "Historical result": "历史结果",
  "Open related task": "打开关联任务",
  "More history": "更多历史",
  "No model calls are started by opening this panel.": "打开面板本身不会启动模型任务。",
  "Handoff": "接手资料",
  "Copy handoff": "复制接手资料",
  "Refresh handoff": "刷新资料",
  "Loading handoff...": "正在读取接手资料…",
  "Preview context": "查看可复制内容",
  "Handoff context": "接手上下文",
  "Checkpoint": "进度检查点",
  "No checkpoint was saved for this task.": "此任务尚未保存检查点。",
  "Reading or copying this context does not start a run.": "读取或复制资料不会启动新一轮执行。",
  "Handoff copied for {title}.": "已复制“{title}”的接手资料。",
  "Select the text below to copy.": "可选中下方文本手动复制。",
  "Unable to load handoff. Refresh to try again.": "接手资料读取失败，请刷新后重试。",
  "Read at {time}": "读取于 {time}",
  "Checkpoint from run {attempt}. Current files may have changed.": "第 {attempt} 次执行的记录，文件可能已变动。",
  "Task changed since this context was read. Refresh before using it.": "资料读取后任务已有变化，使用前请刷新。",
  "Some context was shortened. The next agent must read the full task before acting.": "部分内容已缩短，接手端执行前须读取完整任务。",
  "Execution is still running. Follow its output before handing over.": "执行进程仍在运行，请先跟进输出再接手。",
  "This task already has a result. Reuse it; another run needs a new request.": "此任务已有结果，可直接复用；新一轮执行需要新的请求。",
  "The recorded processes have exited. Review the context before continuing.": "已记录的进程均已退出，继续前请先查看接手资料。",
  "Execution ownership needs confirmation before takeover.": "执行归属尚待确认，确认后再接手。",
  "Review the existing handoff before continuing.": "请先核对上次接力。",
  "Check the external handoff before continuing.": "请先核对外部工具的接力进度。",
  "Handoff records conflict. Check the new session.": "接力记录有冲突，请核对新会话。",
  "The checkpoint changed. Review the previous handoff.": "检查点已更新，请核对上次接力。",
  "The task changed. Review the previous handoff.": "任务已更新，请核对上次接力。",
  "Handoff cancelled before sending.": "接力已取消，指令未发送。",
  "New session opened. The instruction was not sent.": "新会话已打开，指令未发送。",
  "Handoff delivery is uncertain. Do not resend.": "接力是否送达还未确认，请勿重发。",
  "Handoff queued. First turn not yet confirmed.": "接力指令已排队，首轮待确认。",
  "Handoff delivered. First turn settings differ.": "已送达，首轮设置与原会话不一致。",
  "Handoff delivered. The first turn failed.": "接力指令已送达，首轮执行失败。",
  "Handoff delivered. The first turn was interrupted.": "接力指令已送达，首轮已中断。",
  "Handoff delivered. Check first turn settings.": "接力指令已送达，首轮设置待核实。",
  "First handoff turn finished. Check the task result.": "接力首轮已结束，请核对任务结果。",
  "First handoff turn started with matching settings.": "接力首轮已开始，设置与原会话一致。",
  "Handoff delivered. Check the new session.": "接力指令已送达，请核对新会话。",
  "I confirmed the original window has stopped working on this task.": "我已确认原窗口停止执行这项任务。",
  "Pause and keep progress": "暂停任务并保留进度",
  "Paused. Choose an executor when ready.": "任务已暂停，可选择接手窗口。",
  "Pause unconfirmed. Check the latest handoff.": "暂停结果未确认，请核对最新交接。",
  "The attempt budget is exhausted. Another run needs explicit authorization.": "尝试预算已用完，新一轮执行需要明确授权。",
  "Claim the task before continuing from its saved workspace and checkpoint.": "领取任务后，可从已有工作区和检查点继续。",
  "Inspect the result and blocking reason before resuming.": "恢复前请先查看结果和阻塞原因。",
  "Execution status is unconfirmed": "执行状态待确认",
  "Execution has stopped. Read the handoff before resuming.": "执行已中断，恢复前请先读取接手资料。",
  "Continue task": "继续任务",
  "Next executor": "接手执行端",
  "Choose an executor": "选择接手执行端",
  "Additional instruction (optional)": "补充指令（可选）",
  "Continue from the saved context, with any changes described here.": "从已有资料继续，可在此补充新的要求。",
  "Add one execution attempt": "追加 1 次执行额度",
  "The existing {count} remaining attempts are retained.": "保留现有剩余的 {count} 次执行额度。",
  "Queue continuation": "排队继续",
  "Submitting queues this task for the selected executor.": "提交后，任务进入待执行，等待所选执行端领取。",
  "The running coordinator can start the selected CLI after submission.": "提交后任务进入待执行，运行中的协调器可启动所选 CLI。",
  "The coordinator is stopped. This task will stay queued until it resumes.": "协调器已停止；提交后任务保留在待执行队列，等待协调器恢复。",
  "This task will be queued for the selected Desktop agent to claim.": "提交后任务进入待执行，等待所选 Desktop 执行端主动领取。",
  "Continuation queued for {agent}.": "已为 {agent} 排队继续任务。",
  "Continue in the current CLI window, keeping the saved progress.": "在当前 CLI 窗口继续，保留已有进度。",
  "Continuation requested in {agent}.": "已请 {agent} 继续原任务。",
  "This CLI window is working on another task. Wait for it to finish before continuing this one.": "此 CLI 窗口正在执行另一项任务，请等它结束后再继续当前任务。",
  "Continuation confirmed for {title}.": "已确认“{title}”的接手请求。",
  "The original request is confirmed. No duplicate budget was added.": "已确认原接手请求，未重复增加执行额度。",
  "Submission is unconfirmed. Retry the same request before changing it.": "提交结果尚未确认。请先重试核对原请求，再修改接手安排。",
  "Access could not be confirmed. The original request is kept; retry to refresh access.": "访问授权尚未确认，原请求已保留；再次重试会刷新访问会话。",
  "Dashboard is read only. The original request is kept for later confirmation.": "面板当前为只读，原请求已保留，恢复可写后可继续确认。",
  "Retry confirmation": "重试确认",
  "Executor details changed. Select an executor again.": "执行端信息已有变化，请重新选择。",
  "Read fresh handoff context before continuing.": "请先刷新接手资料，再排队继续。",
  "This task cannot be continued from here.": "当前任务状态不支持在此排队继续。",
  "Another task in this workflow is running.": "同一协作流程中的其他任务仍在执行。",
  "The implementation must finish before this review can continue.": "实现任务完成后，才能继续此审查。",
  "This review no longer matches the latest implementation result.": "此审查已不对应最新的实现结果。",
  "Execution identity is missing for this review.": "此审查缺少所需的执行身份记录。",
  "No registered executor currently meets this task's requirements.": "当前没有符合此任务要求的已注册执行端。",
  "The selected executor is no longer eligible. Refresh and select again.": "所选执行端已不符合接手条件，请刷新后重新选择。",
  "The attempt budget is exhausted. Authorize one additional attempt to continue.": "执行额度已用完；继续前需明确授权追加 1 次。",
  "This request ID was already used for a different continuation.": "该请求标识已用于另一份接手安排。",
  "The continuation record limit was reached. Create a new task.": "接手记录已达上限，请创建新任务。",
  "Invalid continuation request": "接手请求无效",
  "Refresh the dashboard before continuing a task.": "请刷新面板后再继续任务。",
  "Current blocking reason": "当前阻塞原因",
  "Task not found": "任务不存在",
  "Unable to continue this task. Refresh and inspect its state.": "暂时无法继续此任务，请刷新后查看当前状态。",
  "CLI windows": "CLI 窗口",
  "CLI channels": "CLI 渠道",
  "Defaults for new background CLI attempts. Each window can choose its own channel.": "用于后台 CLI 的新一轮执行。每个窗口可以独立选择渠道。",
  "Desktop channels are managed in CC Switch.": "Desktop 的渠道仍由 CC Switch 管理。",
  "Codex CLI channel": "Codex CLI 渠道",
  "Claude Code channel": "Claude Code 渠道",
  "Save channel": "保存渠道",
  "Refresh channels": "刷新渠道",
  "Follow CCS routing": "跟随 CCS 路由",
  "Follow CCS routing · Enabled": "跟随 CCS 路由 · 已开启",
  "Follow CCS routing · Not enabled": "跟随 CCS 路由 · 未开启",
  "Start the routing service in CC Switch, then refresh channels.": "请先在 CCS 启动路由服务，再刷新渠道。",
  "Channel saved for future background attempts.": "渠道已保存，将用于后续后台执行。",
  "Use launcher configuration": "使用启动环境配置",
  "Choose a channel": "选择渠道",
  "No compatible channels": "暂无兼容渠道",
  "Channel unavailable": "渠道不可用",
  "Channel unavailable. Choose another channel before opening this window.": "渠道已不可用，请先选择其他渠道再打开窗口。",
  "Settings saved. Choose an available channel before opening this window.": "设置已保存。请先选择可用渠道，再打开窗口。",
  "Channel not recorded": "渠道未记录",
  "Channel settings changed. Refresh before saving.": "渠道设置已变化，请刷新后保存。草稿已保留。",
  "Channel settings were changed by a later action. Check the saved selection before saving again.": "渠道设置已被后续操作更改，请检查当前选择后重新保存。",
  "Model from the selected channel": "所选渠道提供的模型",
  "This request ID was already used for different channel settings.": "该请求标识已用于不同的渠道设置。",
  "This channel is no longer available. Refresh channels.": "此渠道已不可用，请刷新渠道列表。",
  "Saved channels are unavailable. Check CC Switch and refresh.": "暂时无法读取已保存的渠道，请检查 CC Switch 后刷新。",
  "CLI channels are unavailable. Check CC Switch or the local Magpie gateway and refresh.": "暂时无法读取渠道，请检查 CC Switch 或本地 Magpie 网关后刷新。",
  "Close and reopen this Claude Code window to change a Magpie channel or model. Settings reload cannot confirm the running model.": "切换 Magpie 渠道或模型需要关闭并重新打开此 Claude Code 窗口，仅重载设置无法确认模型已更换。",
  "Magpie's local model catalog is unavailable. Check the running gateway and its Codex model selection, then reopen the window.": "无法读取 Magpie 本地模型目录，请检查网关及其 Codex 模型选择，再重新打开窗口。",
  "Magpie channels use their local gateway directly. Turn off this window's channel diagnostics before reopening it.": "Magpie 渠道直接使用本地网关，请关闭此窗口的渠道诊断后重新打开。",
  "Invalid channel request": "渠道请求无效",
  "Unable to update the CLI channel.": "暂时无法更新 CLI 渠道。",
  "Refresh the dashboard before using local controls.": "请刷新面板后再操作。",
  "Invalid local control request": "本地操作请求无效",
  "JSON request required": "请使用 JSON 格式提交请求。",
  "Request too large": "请求内容过大",
  "Invalid JSON": "JSON 格式无效",
  "The response was incomplete. Confirm the original request before making changes.": "响应不完整。请先确认原请求，再进行修改。",
  "Invalid wakeup request.": "唤醒请求无效。",
  "Choose shared backup channels first.": "请先设置参与自动切换的渠道。",
  "Saved panel preferences are unavailable.": "暂时无法读取已保存的面板偏好设置。",
  "Unable to save panel preferences. Refresh and retry.": "无法保存面板偏好设置，请刷新后重试。",
  "Invalid panel item.": "面板条目无效。",
  "Invalid panel action.": "面板操作无效。",
  "Choose an archive state.": "请选择归档状态。",
  "Invalid use time.": "使用时间无效。",
  "Invalid panel order.": "面板排序无效。",
  "Invalid task range.": "任务时间范围无效。",
  "Close this CLI window before archiving it.": "请先关闭此 CLI 窗口，再归档。",
  "Use the shared conversation archive action for this window.": "请在共享会话中归档此窗口。",
  "Submission is unconfirmed. Confirm the same request before making changes.": "提交结果尚未确认。请先确认原请求，再修改设置。",
  "New CLI window": "新建 CLI",
  Client: "客户端",
  Channel: "渠道",
  Model: "模型",
  "Project directory": "项目目录",
  "Choose folder": "选择文件夹",
  "Choosing...": "选择中…",
  "Invalid folder selection request": "文件夹选择请求无效",
  "A folder dialog is already open. Finish or cancel it first.": "已有文件夹选择窗口，请先完成或取消。",
  "Folder selection is available on Windows. You can enter the path manually.": "系统文件夹选择暂仅支持 Windows，也可以手动输入路径。",
  "Folder selection timed out. Choose again or enter the path manually.": "文件夹选择已超时，请重新选择或手动输入路径。",
  "Unable to open the folder dialog. You can enter the path manually.": "暂时无法打开文件夹选择窗口，可以手动输入路径。",
  "More settings": "更多设置",
  "Auto-compaction window (tokens)": "自动压缩窗口（token）",
  "Compaction threshold applied.": "压缩阈值已应用",
  "Apply": "应用",
  "Reopen this window with the current runner to apply compaction settings while it runs.": "用新版重新打开此窗口后，即可在使用中调整压缩阈值。",
  "Claude's environment overrides this threshold. Remove that override before applying a window value.": "Claude 环境变量优先于窗口阈值，请先移除该覆盖。",
  "Compaction threshold will apply after this turn.": "压缩阈值将在本轮结束后应用",
  "Waiting for this turn to finish": "等待本轮结束后应用",
  "Reloading this conversation": "正在重新加载当前会话",
  "Compaction application is unconfirmed": "压缩阈值的应用结果待确认",
  "Waiting for CLI confirmation": "等待 CLI 确认",
  "Confirmation pending until next input": "等待下次输入时确认",
  "Compaction threshold was not applied": "压缩阈值未应用",
  "Allow full local access": "允许完全访问本机",
  "Skips permission approval and can access files outside the workspace.": "跳过权限审批，可访问工作区外的文件。",
  "Records request/response settings and status, without keys, prompts, answers or reasoning text.": "记录请求和响应的设置与状态，不含密钥、提示词、回答或推理文本。",
  "Full local access enabled": "已启用完全访问本机",
  "Standard native permissions": "使用标准原生权限",
  "Choose a fixed channel, or follow CCS routing to let CC Switch select the provider.": "选择固定渠道，或选择“跟随 CCS 路由”，由 CC Switch 选择供应商。",
  "This window option is available for Claude Code. Codex uses the selected channel's native compaction settings.": "此窗口选项适用于 Claude Code。Codex 沿用所选渠道的原生压缩配置。",
  "Native default": "CLI 默认值",
  "Leave blank for CLI defaults; 100,000–1,000,000 tokens. Codex uses a launch override; Claude environment overrides and compaction disables still apply.": "留空沿用 CLI 默认值，可填 100,000–1,000,000。Codex 使用本次启动覆盖；Claude 环境变量覆盖与禁用压缩设置仍然有效。",
  "New windows suggest 200,000 tokens. Leave blank for CLI defaults; 100,000–1,000,000 tokens. Codex uses a launch override; Claude environment overrides and compaction disables still apply.": "新窗口建议 200,000 token。留空沿用 CLI 默认值，可填 100,000–1,000,000。Codex 使用本次启动覆盖；Claude 环境变量覆盖与禁用压缩设置仍然有效。",
  "Native automatic compaction completed": "已观察到原生自动压缩完成",
  "Native manual compaction completed": "已观察到手动压缩完成",
  "Context compaction completed": "已观察到上下文压缩完成",
  "Compacting context...": "正在压缩上下文…",
  "Compaction started; completion has not been observed.": "已开始压缩，尚未观察到完成。",
  "Notify the AI about new tasks": "有新任务时自动提醒 AI",
  "Remind this Claude window about assigned tasks and added instructions.": "提醒此 Claude 窗口查看分配给它的任务和补充指令。",
  "Automatic reminders are not available for this client. Paste the pickup instruction into its CLI.": "此客户端暂不支持自动提醒，请将接活指令粘贴到 CLI。",
  "Feature support has not been confirmed. Refresh channels to check.": "尚未确认是否支持，请刷新渠道后重试。",
  "No Codex CLI with automatic reminder support was detected. Check its installation, version and path, then refresh.": "未检测到支持自动提醒的 Codex CLI，请检查安装、版本和路径后刷新。",
  "No Codex CLI with native recovery support was detected. Check its installation, version and path, then refresh.": "未检测到支持原生恢复的 Codex CLI，请检查安装、版本和路径后刷新。",
  "How task reminders work": "任务提醒说明",
  "While this Claude session is idle, CLI Link checks locally for new work and messages and asks the session to handle new items. A reminder does not confirm that the agent picked up the task or read the message.": "此 Claude 会话空闲时，CLI Link 在本地检查新工作与消息，有新事项才请求该会话处理。提醒已送出，不代表智能体已领取任务或阅读消息。",
  "Task reminders: on for this run": "自动提醒：本次运行已开启",
  "Task reminders: on at next launch": "自动提醒：下次启动开启",
  "Continue a turn this window lost to a provider error": "让该窗口自动续跑被服务商异常打断的一轮",
  "Recoverable errors retry using this window's recovery settings. Sign-in, exhausted quota and manual stops need your attention.": "可恢复错误会按此窗口的守护设置继续；登录问题、额度耗尽或手动停止需你处理。",
  "Claude Code only. The window waits, then asks the agent to continue, at most twice. Sign-in, quota and stopping it yourself are never resumed.": "仅 Claude Code 支持。窗口先等待，再提示智能体继续，最多两次。登录问题、额度用尽以及你自己停止的一轮都不会自动续跑。",
  "After a provider error the window waits, then asks the agent to continue, at most twice. Sign-in, quota and stopping it yourself are never resumed.": "服务商异常后窗口先等待，再提示智能体继续，最多两次。登录问题、额度用尽以及你自己停止的一轮都不会自动续跑。",
  "This client reports no turn failures yet. Continue an interrupted turn yourself.": "该客户端暂不上报本轮失败，被打断的一轮请自己继续。",
  "Interrupted-turn recovery: on for this run": "断点续跑：本次运行已开启",
  "Interrupted-turn recovery: on at next launch": "断点续跑：下次启动开启",
  "Recovery does not resume this failure. Handle the reported problem, then continue.": "这次失败不在自动续跑范围内。请先处理上报的问题，然后继续。",
  "Window title": "窗口标题",
  "Leave blank for Claude to name this conversation": "留空，由 Claude 自动为会话命名",
  "Optional window title": "窗口标题（可选）",
  "Claude generated this title. Editing it sets a manual name.": "此标题由 Claude 自动生成。编辑后将使用人工名称。",
  "Claude names this conversation automatically until you enter a name.": "未填写人工名称时，由 Claude 自动为此会话命名。",
  "Default window title.": "默认窗口标题。",
  "Manual name. Saving other settings keeps it.": "人工名称。保存其他设置时会保留。",
  "Title source was not recorded. The existing name is preserved.": "旧记录未注明标题来源，继续保留现有名称。",
  "Channel default": "渠道默认模型",
  "Create and open window": "新建并打开窗口",
  "Join from an existing window…": "接入已有窗口…",
  "CLI window created.": "CLI 窗口已创建。",
  "Your CLI windows": "我的 CLI 窗口",
  "Space: {project}": "协作空间：{project}",
  "Refresh windows": "刷新窗口",
  "No CLI windows yet.": "暂无 CLI 窗口。",
  "{count} windows": "{count} 个窗口",
  "Ready to open": "待打开",
  Running: "运行中",
  Exited: "已退出",
  "Window status is unconfirmed": "窗口状态待确认",
  Working: "正在执行",
  "Process running; activity unconfirmed": "进程运行中，执行活动待确认",
  "Activity unconfirmed": "活动待确认",
  "Window startup needs a check. Open the window to see the prompt.": "启动尚未完成，请打开窗口检查提示。",
  "Display options": "显示选项",
  "Window layout": "窗口布局",
  "List": "列表",
  "Cards": "卡片",
  "Transparency": "透明度",
  "Frost": "磨砂",
  "Reset layout and glass": "还原布局与当前主题的玻璃效果",
  "Last observed: {status}": "上次观察：{status}",
  "CLI has recent activity": "CLI 近期有执行活动",
  "CLI is waiting for permission or input": "CLI 等待授权或输入",
  "CLI is waiting for input": "CLI 等待输入",
  "CLI reported a failed turn": "CLI 上一轮执行失败",
  "CLI is closed": "CLI 已关闭",
  "CLI is starting": "CLI 正在启动",
  "CLI activity is unconfirmed": "CLI 执行活动待确认",
  "This task has no pickup receipt yet.": "本任务尚无领取回执。",
  "Task claimed; no completion receipt yet.": "任务已领取，尚无完成回执。",
  "Window activity alone does not confirm task pickup. Do not resend or restart an active CLI.": "窗口活动不能单独证明已领取本任务，请勿重复发送或重启正在工作的 CLI。",
  "The process may still be working. Open the window to check; no automatic restart was requested.": "进程可能仍在工作，请打开窗口查看；面板没有自动重启它。",
  "Open the CLI window to inspect its latest prompt.": "打开 CLI 窗口查看最新提示。",
  "Last activity: {time}": "最近活动：{time}",
  "Waiting for input": "空闲",
  "Needs your input": "需要你的输入",
  "Run failed: provider error": "本轮未完成：服务商异常",
  "Run failed: rate limited or out of quota": "本轮未完成：触发限流或额度已用尽",
  "Run failed: account or key needs attention": "本轮未完成：账号或密钥需要处理",
  "Run failed: the request was rejected": "本轮未完成：请求被拒绝",
  "Run failed: output token limit reached": "本轮未完成：单次输出达到上限",
  "Run failed: reason not recognized": "本轮未完成：原因无法识别",
  "Reported as {error}": "上报类型：{error}",
  "{count} failed turns in the last two minutes": "两分钟内 {count} 轮未完成",
  "{count} instructions awaiting receipt": "{count} 条补充消息待接收",
  "Show window": "显示窗口",
  "Open CLI": "打开 CLI",
  "Inspect CLI": "查看 CLI",
  "Effort": "思考强度",
  "Permissions": "权限",
  "Sandbox": "文件访问范围",
  "Workspace write": "工作区写入",
  "Full access": "完全访问",
  "Approval policy": "授权方式",
  "Read from this CLI's saved preferences and session metadata.": "来自此 CLI 保存的设置和会话元数据。",
  "Recorded window settings": "窗口保存的设置",
  "Observed launch arguments; later in-session changes are not confirmed.": "已核对启动参数；尚不能确认会话中后来的修改。",
  "This background run has no interactive window. You cannot attach while it runs.": "此次后台执行没有交互窗口，运行中无法接入。",
  "CLI is working; pickup receipt pending": "CLI 正在执行，领取回执待同步",
  "The CLI has recent execution activity. Do not resend or restart it while the task receipt is being synchronized.": "CLI 已有近期执行活动。等待任务回执同步期间，请勿重复发送或重启。",
  "Open CLI for {title}": "打开 {title} 的 CLI",
  "Resume session": "继续会话",
  "Open window": "打开窗口",
  "Open new session": "打开新会话",
  "Recover a failed task…": "接续失败的任务…",
  "Close this CLI…": "退出此 CLI…",
  "Close {title}": "退出「{title}」",
  "Check exit receipt": "查看退出回执",
  "CLI exited normally. Tab closed.": "CLI 已正常退出，标签已关闭。",
  "CLI exited normally. The tab remains open.": "CLI 已正常退出，标签仍在。",
  "CLI exited normally. Tab closure is unconfirmed.": "CLI 已正常退出，标签状态待确认。",
  "CLI stopped without a normal exit receipt.": "CLI 已结束，退出码或信号显示异常。",
  "Exit is unconfirmed. Check the original CLI.": "退出尚未确认，请查看原 CLI。",
  "Exit was not sent. Check the original CLI.": "退出指令未发送，请查看原 CLI。",
  "Closing CLI… Pause keyboard and mouse input.": "正在退出 CLI，请暂时不要操作键鼠。",
  "Keyboard or mouse activity detected. Exit was not sent. Use /quit in the original tab if needed.": "检测到键鼠操作，未发送退出指令。可在原标签页输入 /quit 退出。",
  "Exit was not sent. Check that the original window and tab are still open.": "退出指令未发送。请核对原窗口和标签页是否仍在。",
  "Exit was not sent. Check the latest turn and queue in the original CLI.": "退出指令未发送。请检查原 CLI 的最新回合和排队消息。",
  "Exit was not sent. Refresh to verify the running CLI.": "退出指令未发送。请刷新后核对运行中的 CLI。",
  "Exit was not sent. Check the original tab in Windows Terminal and use /quit there.": "退出指令未发送。请在 Windows Terminal 核对原标签页，再输入 /quit 退出。",
  "Use /quit in the original CLI window.": "请在原 CLI 窗口输入 /quit 退出。",
  "Select the original window, run and session.": "请选择原窗口及其当前运行和会话。",
  "The window or session changed. Refresh its current state.": "窗口或会话已变化，请刷新。",
  "Wait for the original turn to finish before closing this window.": "请在当前回合结束后退出此窗口。",
  "No exit request was recorded with this ID.": "未查到这个请求的退出记录。",
  "Exit could not be confirmed. Check the original request.": "退出尚未确认，请核对原请求。",
  "Upstream request failed during streaming": "流式响应期间上游请求失败",
  "Continue task in a new session": "用新会话接续任务",
  "Task {task}, attempt {attempt}.": "任务 {task}，第 {attempt} 次领取。",
  "Exit this CLI with /quit to continue task {task}, attempt {attempt}.": "在这个 CLI 输入 /quit 正常退出，即可接续任务 {task} 的第 {attempt} 次领取。",
  "No matching failed task in this window.": "当前窗口没有符合条件的失败任务。",
  "The native turn could not be verified.": "暂时无法确认原生回合。",
  "The previous native session was not recorded. This opens a new conversation.": "未记录上次原生会话，此操作会开始新对话。",
  "Next launch settings": "下次启动设置",
  "Save the channel here, then resume this session. CC Switch does not change open CLI Link windows.": "在这里保存渠道，再恢复此会话。CC Switch 不会切换已打开的 CLI Link 窗口。",
  "Save for next launch": "保存下次启动设置",
  "Settings saved for the next launch.": "已保存下次启动设置。",
  "Window brought to front.": "已请求显示窗口。",
  "CLI window opened.": "已请求打开 CLI 窗口。",
  "Window launch needs confirmation. Check the window before retrying.": "窗口启动状态待确认，请先检查窗口后再操作。",
  "Join from an existing window": "接入已有窗口",
  "Connect through MCP, then let that window register itself with CLI Link.": "配置 MCP 后，让该窗口主动向 CLI Link 注册并参与协作。",
  "Copy connection instructions": "复制接入说明",
  "Copy setup for this window": "复制接入指令",
  "View setup instructions": "查看接入步骤",
  "Connection instructions": "接入说明",
  "Connection instructions copied.": "接入说明已复制。",
  "MCP participation does not give CLI Link control of an existing window's keyboard input.": "MCP 用于协作通信，已有窗口的键盘输入仍由你操作。",
  "Invalid terminal request": "窗口请求无效",
  "Choose an existing absolute project directory.": "请输入已存在的项目目录完整路径。",
  "Windows Terminal could not be found.": "未找到 Windows Terminal。",
  "CLI window not found.": "CLI 窗口不存在。",
  "The selected CLI window is not ready. Show or reopen it before dispatching.": "所选 CLI 窗口当前不可用，请先显示或重新打开窗口再派发。",
  "Window settings changed. Refresh before trying again.": "窗口设置已变化，请刷新后重试。草稿已保留。",
  "This request ID was already used for a different window action.": "该请求标识已用于不同的窗口操作。",
  "Wait for this CLI window to exit before changing its settings.": "请等此 CLI 窗口退出后，再修改设置。",
  "Unable to manage this CLI window. Refresh its state before trying again.": "暂时无法操作此 CLI 窗口，请刷新状态后重试。",
  Order: "排序",
  "Recent use": "最近使用",
  "Recent update": "最近更新",
  "Manual order": "手动排序",
  "Work order": "工作排序方式",
  "Window order": "窗口排序方式",
  "Reorder": "调整顺序",
  "Reorder {title}": "调整“{title}”的顺序",
  "Drag the handle to reorder, or focus it and press the up or down arrow key.": "拖动左侧手柄可调整顺序；也可以选中手柄后按上下方向键。",
  "Open details": "查看详情",
  "Open details for {title}": "查看“{title}”的详情",
  "Double-click or press Enter to open details.": "双击或按回车键查看详情。",
  "Archive": "归档",
  "Restore": "还原",
  "Archive {title}": "归档“{title}”",
  "Restore {title}": "还原“{title}”",
  "Archived work can be restored; execution continues.": "归档只收起工作，可随时还原，不影响执行。",
  "Manage saved CLI conversations in each window's history. Show archived to restore a hidden window.": "在各窗口的会话历史中管理聊天；勾选显示已归档可找回隐藏的窗口。",
  "Work archived. Enable Show archived to restore it.": "工作已归档。勾选“显示已归档”可还原。",
  "Work restored.": "工作已还原。",
  "Window archived. Enable Show archived to restore it.": "窗口已归档。勾选“显示已归档”可还原。",
  "Window restored.": "窗口已还原。",
  "Archive window": "归档窗口",
  "Restore window": "还原窗口",
  "Hidden in CLI Link only": "仅在 CLI Link 中收起",
  "No visible work. Show archived to restore it.": "暂无显示的工作，可勾选“显示已归档”还原。",
  "Related work": "相关工作",
  "{count} more": "还有 {count} 项",
  "Unable to save the order. The saved state was reloaded.": "顺序未能保存，已重新读取已保存的状态。",
  "Window: {title}": "窗口：{title}",
  "Window hidden here. Enable Show archived to restore it.": "窗口已在这里收起。勾选“显示已归档”可还原。",
  "Archiving hides this conversation in CLI Link and CC Switch. Nothing is deleted.": "归档会在 CLI Link 和 CC Switch 中隐藏该会话，不会删除任何记录。",
  "Archiving hides this window here only. The conversation and any running CLI are untouched.": "归档只在这里收起该窗口，不影响会话记录，也不会停止运行中的 CLI。",
  "No visible windows. Show archived to restore them.": "暂无显示的窗口，可勾选“显示已归档”还原。",
  Details: "详情",
  "Work actions": "工作操作",
  "Work actions for {title}": "“{title}”的工作操作",
  "Native contact with other Claude windows": "与本机其他 Claude 窗口原生联络",
  "Shares only this window's native sessions folder, so Claude windows on this computer can find each other. CLI Link does not confirm native message delivery.": "只共享此窗口的原生 sessions 目录，让本机 Claude 窗口能互相发现；CLI Link 不确认原生消息是否送达。",
  "Native contact: Off": "原生联络：未开启",
  "Native contact: On": "原生联络：已开启",
  "Native contact: Existing link kept": "原生联络：保留已有链接",
  "Native contact: Result unknown": "原生联络：结果未确认",
  "Native contact: Needs attention": "原生联络：需要处理",
  "Native contact: Unavailable": "原生联络：暂不可用",
  "This window already links its native sessions folder from an earlier setup. CLI Link keeps that link as it is.": "此窗口的原生 sessions 目录已有早先建立的链接，CLI Link 会原样保留。",
  "The result of the last change is unconfirmed. Refresh and check the current state before deciding whether to confirm.": "上次操作结果未确认；请刷新并核对当前状态，再决定是否确认。",
  "Native contact cannot be changed right now.": "暂时无法更改原生联络。",
  "Restore this conversation before changing native contact.": "请先还原此会话，再更改原生联络。",
  "Wait for this CLI window to exit before changing native contact.": "请等此 CLI 窗口退出后，再更改原生联络。",
  "Refresh this window's state before changing native contact.": "请先刷新此窗口状态，再更改原生联络。",
  "Confirm existing link": "确认已有链接",
  "Turn on native contact": "开启原生联络",
  "Turn off native contact": "关闭原生联络",
  "Native contact on: this window's sessions folder is linked for the next launch.": "原生联络已开启：此窗口的 sessions 目录已链接，下次启动生效。",
  "Native contact off: this window uses its own sessions folder.": "原生联络已关闭：此窗口使用自己的 sessions 目录。",
  "Window created and not opened. Check native contact in the window's settings.": "窗口已创建但未打开，请在窗口设置中查看原生联络。",
  "Window created. Check native contact and launch status on its card.": "窗口已创建，请在其卡片中查看原生联络和启动状态。",
  "CLI window created with native contact on.": "CLI 窗口已创建，原生联络已开启。",
  "Native contact is on. Check the window's card for its launch status.": "原生联络已开启，请在窗口卡片中查看启动状态。",
  "CLI Link cannot verify exact focus for this CLI tab. Select its tab in Windows Terminal yourself; the current run is not restarted or closed.": "当前无法核验此 CLI 标签的精确聚焦，请在 Windows Terminal 中手动选择对应标签；不会重复启动或关闭现有运行。",
  "CLI Link could not bring this terminal window to front. Select it in Windows Terminal.": "未能将这个终端窗口显示到前台，请在 Windows Terminal 中选择它。",
  "Native contact is available only for registered Claude Code windows, not background workers.": "原生联络只适用于已注册的 Claude Code 窗口，不适用于后台任务。",
  "The window's native session or run changed. Refresh before changing native contact.": "此窗口的原生会话或运行已变化，请刷新后再更改原生联络。",
  "The native contact directory or configured target changed. Refresh before trying again.": "原生联络目录或配置的目标已变化，请刷新后重试。",
  "Native contact paths overlap or leave this window's private home. Existing paths were preserved.": "原生联络路径互相包含或超出此窗口的私有目录，现有路径已保留。",
  "This window has a nonempty sessions directory. Existing content was preserved; no migration was attempted.": "此窗口的 sessions 目录不为空，已保留现有内容，没有尝试迁移。",
  "This window's sessions link does not match its verified configured target. The link was preserved.": "此窗口的 sessions 链接与核验过的配置目标不一致，链接已保留。",
  "Native contact directories or CC Switch settings are unavailable. Existing paths were preserved.": "原生联络目录或 CC Switch 设置不可用，现有路径已保留。",
  "The native contact directory action failed. No successful configuration was recorded.": "原生联络的目录操作失败，没有记录成功配置。",
  "The native contact action was not confirmed. Refresh its state; the same request will not repeat file actions.": "原生联络操作未得到确认。请刷新状态；同一请求不会重复执行文件操作。",
};
function t(text, values = {}) {
  let translated = language === "zh" ? translations[text] || text : text;
  for (const [key, value] of Object.entries(values))
    translated = translated.replaceAll(`{${key}}`, () => String(value));
  return translated;
}
const locale = () => (language === "zh" ? "zh-CN" : "en-US");
const connectionError =
  "CLI Link service is unavailable. Retry after checking its process.";
const state = {
  view: "terminals",
  workHistory: false,
  workReadLimit: 50,
  client: savedClient,
  windows: null,
  // The global activity catalog confirms registered identities for work links.
  windowsComplete: false,
  data: null,
  selected: null,
  expanded: {},
  drafts: new Map(),
  submissions: new Map(),
  submitting: new Set(),
  instructionFeedback: new Map(),
  instructionNotice: null,
  handoffs: new Map(),
  continuations: new Map(),
  desktopWakeSaves: new Map(),
  // Desktop archive requests by binding key: { pending, action } or { uncertain, at }.
  desktopArchive: loadDesktopArchiveAttempts(),
  detail: null,
  detailOpen: false,
  detailTrigger: null,
  detailTrail: [],
  panelFeedback: null,
  reorderFocus: null,
  loading: null,
  detailRequest: 0,
  detailLoading: false,
  error: null,
  connectionFailed: false,
  dispatch: {
    open: false,
    terminals: [],
    loading: false,
    busy: false,
    uncertain: false,
    request: null,
    feedback: null,
    failed: false,
    directoryController: null,
  },
};
function panelFeedback(message) {
  state.panelFeedback = message || null;
  for (const selector of ["#panel-feedback", "#terminal-panel-feedback"]) {
    const node = $(selector);
    node.hidden = !state.panelFeedback;
    node.textContent = state.panelFeedback ? t(state.panelFeedback) : "";
  }
}
const recentDaysLabel = days => `${days} ${days === "1" ? t("day") : t("days")}`;
let recordPresentation = null;
const panel = createPanelStore({
  onChange: () => {
    const range = $("#work-recent-days");
    const days = String(panel.state.work.recentDays);
    if (!range.querySelector(`option[value="${days}"]`)) range.add(new Option(recentDaysLabel(days), days));
    range.value = days;
    range.disabled = Boolean(state.data?.readOnly) || panel.isBusy("work");
    const work = panel.state.work;
    const presentation = JSON.stringify([work.sortMode, work.order, Object.entries(work.items).filter(([, value]) => value.archived).map(([key]) => key).sort()]);
    const changed = recordPresentation !== null && recordPresentation !== presentation;
    recordPresentation = presentation;
    renderList();
    if (changed && state.workHistory) scheduleRecordRead();
    cliControls.repaint();
  },
  onError: (message) => panelFeedback(message),
});
// Older conversations open under the window list on demand. A search blocked by
// an unconfirmed write waits in historyQuery until that operation is resolved.
let historyShown = false, historyQuery = null;
const cliControls = createCliControls({
  t,
  isReadOnly: () => Boolean(state.data?.readOnly),
  panel,
  initialClient: savedClient,
  openWork: (project, taskId, trigger, focus) => openWorkItem(project, taskId, trigger, focus),
  openRecovery: row => recoveryGuard.open({ client: row.agentType === "codex" ? "codex-cli" : row.agentType, project: row.project, search: row.nativeSessionId }),
  openSharedFallback: () => recoveryGuard.open({ tab: "fallback" }),
  // A listed window is repainted by its own card update right after this; a
  // failed list repaints every row so none keeps work it can no longer prove.
  // complete is false while only one CLI's windows are known.
  onTerminals: (items, { complete = true } = {}) => {
    state.windows = items;
    state.windowsComplete = Boolean(items) && complete;
    nativeApprovals.setTerminals(items, { complete: state.windowsComplete });
    if (state.data && state.view === "tasks") renderList();
    else renderHome({ cards: !items });
    if (historyShown) conversations.paint();
    if (state.detailOpen && state.detail) renderDetail();
  },
  onHistory: open => {
    historyShown = open;
    if (open) searchHistory(cliControls.getQuery());
    conversations.setView(open ? "conversations" : "none");
  },
  onVisibleWindows: () => { if (historyShown) conversations.paint(); },
  onSessionsChanged: client => conversations.invalidate(client),
  onBatchDone: () => refresh(),
  describeWindow: terminal => describeWindow(terminal),
  windowGroups: project => {
    const bindings = state.data?.desktopWake ?? [];
    const agents = (state.data?.agents ?? []).filter(agent => agent.runtime === "desktop" && (agent.project || state.data.project) === project)
      .map(agent => ({ ...agent, project }));
    return groupDesktopAgents(agents, bindings).flatMap(agent => {
      const identity = desktopIdentity(bindings, project, agent.agentId);
      const binding = bindings.find(value => value.project === project && value.agentId === agent.agentId);
      return identity && !binding.deleted ? [{ desktopAgentId: agent.agentId, threadId: identity.threadId,
        title: identity.title || agent.agentId }] : [];
    });
  },
  formatTime: (value, full) => shortTime(value, full),
});
// The status filters sit in the list heading after Select; the line for work
// no window has taken sits right above the list it belongs to.
$("#terminal-select").after($("#terminal-fleet"));
$("#terminal-cards").before($("#unlinked-work"));
const nativeApprovals = createNativeApprovals({ t, isReadOnly: () => !state.data || Boolean(state.data.readOnly), refresh: () => cliControls.refresh() });
// Deduplicate only against rows actually shown above. A loaded window hidden by
// the recent cut, filters or archive state must still be discoverable in history.
const conversations = createConversations({
  container: $("#conversation-workspace"), count: null, t,
  externalSearch: true,
  externalClient: true,
  initialClient: savedClient,
  compact: true,
  exclude: row => cliControls.isSessionListed(row.agentType, row.sessionId),
  isReadOnly: () => !state.data || Boolean(state.data.readOnly),
  onChanged: () => cliControls.refresh(),
  openWindow: (window) => showTaskTerminal(window.agentId, window.project, window.agentType),
});
const updateControls = createUpdateControls({ t, locale, openWork: openWorkItem });
const appConnections = createAppConnections({ container: $("#antigravity-app-workspace"), t,
  openWork: (project, taskId, trigger) => openWorkItem(project, taskId, trigger), formatTime: (value, full) => shortTime(value, full),
  openRecovery: row => recoveryGuard.open({ client: "antigravity-app", project: row.project, search: row.conversationId }) });
const geminiWeb = createGeminiWeb({ container: $("#gemini-web-workspace"), t,
  statusLabel: value => label(value),
  openWork: (project, taskId, trigger) => openWorkItem(project, taskId, trigger), formatTime: (value, full) => shortTime(value, full) });
const recoveryGuard = createRecoveryGuard({ t, project: () => state.data?.project, isReadOnly: () => !state.data || Boolean(state.data.readOnly) });
// The guard dialog opens on the current client's conversations.
const guardClients = { claude: "claude", codex: "codex-cli", antigravity: "antigravity", desktop: "codex-desktop", "antigravity-app": "antigravity-app" };
$("#open-recovery-guard").addEventListener("click", () => recoveryGuard.open({ client: guardClients[state.client] || "all" }));
const channelDiagnostics = createDesktopDiagnosticsPanel({ t, project: () => state.data?.project, isReadOnly: () => !state.data || Boolean(state.data.readOnly) });
$("#open-channel-diagnostics").addEventListener("click", () => channelDiagnostics.open());
$("#open-guard-incidents").addEventListener("click", () => openGuardIncidents(t));
const displayStatus = (item) => item.status === "in_progress" && item.executionObservation?.state === "interrupted" ? "interrupted" : item.status;
const isRunning = (item) => item?.status === "in_progress" && item.executionObservation?.state === "running";
const labels = {
  in_progress: "In progress",
  waiting_on_implementation: "Waiting",
  awaiting_review: "Awaiting review",
  changes_requested: "Changes requested",
  review_result: "Review",
  implementation_result: "Result",
  needs_input: "Needs input",
};
const label = (value) =>
  t(
    labels[value] ||
      String(value || "Unknown")
        .replaceAll("_", " ")
        .replace(/^./, (character) => character.toUpperCase()),
  );
const dates = new Map();
const date = (value) => {
  if (!value) return t("Not recorded");
  const language = locale(), stamp = new Date(value);
  if (!dates.has(language)) dates.set(language, new Intl.DateTimeFormat(language, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  }));
  return Number.isNaN(stamp.getTime()) ? stamp.toString() : dates.get(language).format(stamp);
};
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function icon(name) {
  const node = element("i");
  node.dataset.lucide = name;
  return node;
}
function icons() {
  renderIcons();
}
function badge(status) {
  const node = element("span", `badge ${status}`, label(status));
  return node;
}
function empty(title, symbol = "inbox", className = "empty-list") {
  const node = element("div", className);
  node.append(icon(symbol), element("h3", "", t(title)));
  return node;
}
function action(name, symbol, handler) {
  const button = element("button", "icon-button");
  button.title = t(name);
  button.setAttribute("aria-label", t(name));
  button.append(icon(symbol));
  button.addEventListener("click", handler);
  return button;
}
function error(message) {
  state.error = message;
  $("#error").hidden = !message;
  $("#error").textContent = message ? t(message) : "";
}
function renderInstructionNotice() {
  const notice = $("#instruction-notice");
  notice.hidden = !state.instructionNotice;
  notice.querySelector("span").textContent = state.instructionNotice
    ? t(state.instructionNotice.text || "Instruction saved for {title}.", { title: state.instructionNotice.title }) : "";
}
// Client scope remains visible beside both windows and task records.
function renderViewLabels() {
  const tasks = state.view === "tasks";
  for (const button of document.querySelectorAll("#client-switch [data-client]"))
    button.setAttribute("aria-pressed", String(button.dataset.client === state.client));
  $("#view-title").textContent = t(tasks ? "Task records" : "Windows");
  $("#view-client").textContent = ({ claude: "CC", codex: "Codex CLI", antigravity: "agy CLI", "antigravity-app": "agy App", desktop: "Codex Desktop", "gemini-web": t("Gemini Web") })[state.client] || "";
  $("#open-task-records").setAttribute("aria-pressed", String(tasks));
  $("#back-to-windows").hidden = !tasks;
  $("#back-to-windows").setAttribute("aria-label", t("Windows"));
  $("#back-to-windows").title = t("Windows");
  $("#view-description").textContent = "";
  $("#view-description").hidden = true;
  $("#list-label").textContent = t("Your work");
  // Task records are an optional review surface. Manual dispatch stays in
  // display options alongside the existing less-frequent controls.
  $("#open-cli").hidden = true;
  const externalSurface = state.client === "antigravity-app" || state.client === "gemini-web";
  $("#dispatch-work").hidden = externalSurface;
  nativeApprovals.setVisible(!tasks && !externalSurface);
  $("#open-recovery-guard").hidden = tasks || state.client === "gemini-web";
  $("#dispatch-work").className = "text-action";
  const searchLabel = tasks ? "Search work" : "Search windows or work";
  $("#global-search").placeholder = t(searchLabel);
  $("#global-search").setAttribute("aria-label", t(searchLabel));
}
function renderUpdated() {
  const updated = $("#updated");
  updated.hidden = Boolean(state.data && !state.connectionFailed);
  updated.textContent = updated.hidden ? "" : t(state.connectionFailed ? "Connection unavailable" : "Awaiting data");
  $("#refresh").title = updated.hidden
    ? t("Refresh") + " · " + t("Updated {time}", { time: new Date(state.data.observedAt).toLocaleTimeString(locale()) })
    : t("Refresh");
}
function applyLanguage() {
  document.documentElement.lang = locale();
  $("#language").value = language;
  document.querySelectorAll("[data-i18n]").forEach((node) => {
    node.textContent = t(node.dataset.i18n);
  });
  for (const option of document.querySelectorAll("#work-recent-days option:not([data-i18n])"))
    option.textContent = recentDaysLabel(option.value);
  for (const attribute of ["title", "aria-label", "placeholder"]) {
    document.querySelectorAll(`[data-i18n-${attribute}]`).forEach((node) => {
      node.setAttribute(
        attribute,
        t(node.getAttribute(`data-i18n-${attribute}`)),
      );
    });
  }
  renderViewLabels();
  if (state.data) renderOverview();
  renderUpdated();
  error(state.error);
  renderInstructionNotice();
  panelFeedback(state.panelFeedback);
  renderList();
  renderDetail(true);
  if (state.detail?.entity === "task") paintSelectedHandoff(state.detail);
  cliControls.translate();
  nativeApprovals.translate();
  conversations.paint();
  appConnections.paint();
  geminiWeb.paint();
  updateControls.render();
  renderDispatch();
}

function dispatchTerminalLabel(terminal) {
  const client = terminal.agentType === "claude" ? "Claude Code" : "Codex CLI";
  const channel = terminal.channel?.name || terminal.recordedChannel?.name || t("Channel not recorded");
  const model = terminal.model || terminal.recordedModel || t("CLI default");
  const status = terminal.observation?.state === "running" ? t("Running") : terminal.status === "exited" ? t("Exited") : "";
  return [terminal.title || terminal.agentId, client, channel, model, status].filter(Boolean).join(" · ");
}

function dispatchableTerminal(terminal) {
  return Boolean(terminal?.id && terminal.agentId && ["codex", "claude", "antigravity"].includes(terminal.agentType)
    && !["exited", "unknown"].includes(terminal.observation?.state));
}

function dispatchSelectionIssue() {
  const form = $("#dispatch-form");
  const terminals = state.dispatch.terminals;
  const execution = terminals.find((terminal) => terminal.id === form.elements.terminalId.value);
  if (!dispatchableTerminal(execution)) return form.elements.terminalId.value
    ? "Select an available execution window before dispatching." : "Choose an execution window first.";
  const reviewerId = form.elements.reviewerTerminalId.value;
  const reviewer = terminals.find((terminal) => terminal.id === reviewerId);
  if (reviewerId && (!dispatchableTerminal(reviewer) || reviewer.agentId === execution.agentId))
    return "Select an available review window or choose no reviewer.";
  return null;
}

function dispatchTerminalOptions(select, { reviewer = false } = {}) {
  const dispatch = state.dispatch;
  const form = $("#dispatch-form");
  if (!form || !select) return;
  const current = select.value;
  const previousLabel = select.selectedOptions[0]?.dataset.terminalLabel;
  const executionId = form.elements.terminalId.value;
  const execution = dispatch.terminals.find((terminal) => terminal.id === executionId);
  const terminals = dispatch.terminals.filter((terminal) => dispatchableTerminal(terminal)
    && (!reviewer || (terminal.id !== executionId && terminal.agentId !== execution?.agentId)));
  const placeholder = element("option", "", t(reviewer ? "No reviewer" : dispatch.loading ? "Loading CLI windows..." : terminals.length ? "Choose an execution window first." : "No active CLI windows"));
  placeholder.value = "";
  const options = terminals.map((terminal) => {
    const option = element("option", "", dispatchTerminalLabel(terminal));
    option.value = terminal.id;
    option.dataset.terminalLabel = dispatchTerminalLabel(terminal);
    return option;
  });
  if (current && !terminals.some((terminal) => terminal.id === current)) {
    const previous = dispatch.terminals.find((terminal) => terminal.id === current);
    const label = previous ? dispatchTerminalLabel(previous) : previousLabel || current;
    const unavailable = element("option", "", `${t("Selected window unavailable")} · ${label}`);
    unavailable.value = current;
    unavailable.disabled = true;
    unavailable.dataset.terminalLabel = label;
    options.push(unavailable);
  }
  select.replaceChildren(placeholder, ...options);
  if (current) select.value = current;
  else if (!reviewer && terminals.length === 1) select.value = terminals[0].id;
  else select.value = "";
}

function renderDispatch() {
  const dispatchPanel = $("#dispatch-panel");
  const form = $("#dispatch-form");
  if (!dispatchPanel || !form) return;
  const dispatch = state.dispatch;
  dispatchPanel.hidden = !dispatch.open;
  const dialog = $("#dispatch-dialog");
  if (dialog && dispatch.open && !dialog.open) dialog.showModal();
  if (dialog && !dispatch.open && dialog.open) dialog.close();
  if (!dispatch.open) return;
  const locked = Boolean(state.data?.readOnly || dispatch.loading || dispatch.busy || dispatch.uncertain || dispatch.directoryController);
  for (const input of form.querySelectorAll("input, textarea, select")) input.disabled = locked;
  dispatchTerminalOptions(form.elements.terminalId);
  dispatchTerminalOptions(form.elements.reviewerTerminalId, { reviewer: true });
  const hasReviewer = Boolean(form.elements.reviewerTerminalId.value);
  $(".dispatch-review-goal").hidden = !hasReviewer;
  $("#dispatch-directory-picker").disabled = locked;
  const submit = $("#dispatch-submit");
  submit.disabled = Boolean(state.data?.readOnly || dispatch.loading || dispatch.busy || dispatch.directoryController) ||
    (!dispatch.uncertain && (!form.elements.title.value.trim() || !form.elements.goal.value.trim() || !form.elements.cwd.value.trim() || Boolean(dispatchSelectionIssue())));
  submit.querySelector("span").textContent = t(dispatch.busy ? "Submitting..." : dispatch.uncertain ? "Retry confirmation" : "Dispatch task");
  const feedback = $("#dispatch-feedback");
  feedback.hidden = !dispatch.feedback;
  feedback.textContent = dispatch.feedback ? t(dispatch.feedback.text, dispatch.feedback.values) : "";
  feedback.classList.toggle("form-error", Boolean(dispatch.feedback && !dispatch.feedback.ok));
  $("#dispatch-directory-picker").setAttribute("aria-busy", String(Boolean(dispatch.directoryController)));
  icons();
}

async function loadDispatchTerminals() {
  const dispatch = state.dispatch;
  if (dispatch.loading) return;
  dispatch.loading = true;
  renderDispatch();
  try {
    const result = await request("/api/terminals");
    dispatch.terminals = Array.isArray(result.terminals) ? result.terminals : [];
    renderDispatch();
    const form = $("#dispatch-form");
    if (form && !form.elements.cwd.value.trim()) {
      const preferred = dispatch.terminals.find((terminal) => terminal.id === form.elements.terminalId.value);
      if (preferred?.cwd) form.elements.cwd.value = preferred.cwd;
    }
    if (!dispatch.uncertain) dispatch.feedback = null;
  } catch (failure) {
    dispatch.terminals = [];
    dispatch.feedback = { ok: false, text: failure.message || "Unable to dispatch this task. Your draft is kept." };
  } finally {
    dispatch.loading = false;
    renderDispatch();
  }
}

function resetDispatchForm() {
  const form = $("#dispatch-form");
  if (!form) return;
  form.reset();
  state.dispatch.request = null;
  state.dispatch.uncertain = false;
  state.dispatch.feedback = null;
  state.dispatch.failed = false;
  renderDispatch();
}

const confirmedDispatchRejections = new Set([
  "invalid_task_request", "invalid_workspace", "terminal_not_found", "terminal_not_ready",
  "terminal_agent_unavailable", "terminal_selection_conflict", "task_request_conflict",
]);
const localDispatchRejections = new Set([
  "Dashboard is read only", "Refresh the dashboard before using local controls.", "JSON request required",
  "Request too large", "Invalid JSON", "Invalid local control request",
]);

async function submitDispatch(event) {
  event.preventDefault();
  const dispatch = state.dispatch;
  if (!dispatch.open || dispatch.busy || dispatch.loading || dispatch.directoryController || state.data?.readOnly) return;
  const form = $("#dispatch-form");
  if (!form) return;
  if (!dispatch.uncertain) {
    const fields = form.elements;
    const selectionIssue = dispatchSelectionIssue();
    if (selectionIssue) {
      dispatch.feedback = { ok: false, text: selectionIssue };
      renderDispatch();
      return;
    }
    dispatch.request = {
      title: fields.title.value.trim(), goal: fields.goal.value.trim(), cwd: fields.cwd.value.trim(),
      terminalId: fields.terminalId.value,
      ...(fields.reviewerTerminalId.value ? { reviewerTerminalId: fields.reviewerTerminalId.value } : {}),
      ...(fields.reviewerTerminalId.value && fields.reviewGoal.value.trim() ? { reviewGoal: fields.reviewGoal.value.trim() } : {}),
      requestId: crypto.randomUUID(),
    };
  }
  const confirming = dispatch.uncertain;
  dispatch.busy = true;
  dispatch.feedback = null;
  renderDispatch();
  try {
    const result = await createTask(dispatch.request);
    const task = result.task || result.implementation || result.workflow?.implementation;
    if (!task?.id || typeof task.id !== "string") {
      const error = new Error("Dispatch response was not confirmed.");
      error.unconfirmed = true;
      throw error;
    }
    resetDispatchForm();
    state.dispatch.open = false;
    setView("tasks");
    await refresh();
    // A dispatched task belongs to the default project. Highlight its row
    // instead of opening the overlay, so the notice stays readable.
    const project = state.data?.project || "";
    const row = rows().find((item) => item.entity === "task" && itemProject(item) === project &&
      (item.id === task.id || item.members?.some((member) => member.id === task.id)));
    if (row) { revealWorkTarget(row); selectRow(row); }
    state.instructionNotice = { text: task.status === "pending" ? "{title} is queued for its CLI window to claim." : "Task confirmed for {title}.", title: task.title };
    renderInstructionNotice();
  } catch (failure) {
    const confirmed = !failure.unconfirmed && (confirming
      ? failure.code === "task_request_conflict"
      : (failure.status >= 400 && failure.status < 500 && confirmedDispatchRejections.has(failure.code)) || localDispatchRejections.has(failure.message));
    dispatch.uncertain = !confirmed;
    dispatch.feedback = { ok: false, text: dispatch.uncertain ? "Dispatch request is unconfirmed. Retry the same request before changing it." : failure.message || "Unable to dispatch this task. Your draft is kept." };
    if (confirmed) dispatch.request = null;
  } finally {
    dispatch.busy = false;
    renderDispatch();
  }
}

async function pickDispatchDirectory() {
  const dispatch = state.dispatch;
  const form = $("#dispatch-form");
  if (!form || dispatch.directoryController || dispatch.busy || dispatch.uncertain || state.data?.readOnly) return;
  const controller = new AbortController();
  dispatch.directoryController = controller;
  renderDispatch();
  try {
    const result = await pickDirectory({ initialPath: form.elements.cwd.value.trim(), language: document.documentElement.lang.startsWith("zh") ? "zh" : "en" }, controller.signal);
    if (!controller.signal.aborted && dispatch.open && result?.cancelled === false && typeof result.path === "string" && result.path) {
      form.elements.cwd.value = result.path;
      form.elements.cwd.dispatchEvent(new Event("input", { bubbles: true }));
    }
  } catch (failure) {
    if (!controller.signal.aborted) dispatch.feedback = { ok: false, text: failure.message || "Unable to dispatch this task. Your draft is kept." };
  } finally {
    dispatch.directoryController = null;
    renderDispatch();
  }
}
// Keys are namespaced by project so linked work, reviews and reports from
// different projects never merge into one row.
const rowKey = (entity, project, id) => `${entity}:${project}:${id}`;
const itemProject = (item) => item?.project || state.data?.project || "";
let workGroups = null;
function groupWork(data) {
  return groupWorkRecords(data);
}
function rows() {
  if (!state.data) return [];
  // Work associations follow the snapshot. Ordering follows current presentation state.
  if (workGroups?.data !== state.data) workGroups = { data: state.data, items: groupWork(state.data) };
  return orderWorkRecords(workGroups.items, panel.state);
}
function includesSelection(item, key = state.selected) {
  return item.key === key || [...(item.members || []), ...(item.reports || [])].some((entry) => entry.key === key);
}
function workStatus(item) {
  return item.workStatus || displayStatus(item);
}
function currentBadge(item) {
  return item.status === "completed" && item.reviewDecision ? item.reviewDecision : displayStatus(item) || item.kind;
}
function agentName(id, execution) {
  const agent = state.data?.agents.find((entry) => entry.agentId === id);
  return agent?.displayName || (execution ? terminalName(execution) : agent ? terminalName(agent) : t("Unassigned"));
}
function desktopBinding(agent) {
  const project = agent.project || state.data.project;
  const key = `${project}:${agent.agentId}`;
  const save = state.desktopWakeSaves.get(key);
  let binding = state.data.desktopWake?.find(value => value.agentId === agent.agentId && value.project === project);
  if (save?.result && save.result.revision > (binding?.revision ?? 0)) binding = save.result;
  return { project, key, save, binding };
}
async function saveDesktopBinding(agent, action, input) {
  const { project, key, save, binding } = desktopBinding(agent);
  const operations = desktopOperations(agent);
  if (state.data.readOnly || agent.desktopOwnerUnconfirmed || save?.pending || operations.saving || operations.requests.length || !binding) return null;
  state.desktopWakeSaves.set(key, { result: binding, pending: true, action, enabled: input.enabled });
  renderHome();
  try {
    const configure = action === "recovery" ? setDesktopRecovery : setDesktopWake;
    const saved = await configure({ agentId: agent.agentId, ...input, expectedRevision: binding.revision }, project);
    const current = state.data.desktopWake?.find(value => value.agentId === agent.agentId && value.project === project);
    if (current && saved.revision >= current.revision) Object.assign(current, saved);
    state.desktopWakeSaves.set(key, { result: saved, action });
    return saved;
  } catch (error) {
    state.desktopWakeSaves.set(key, { result: binding, action });
    throw error;
  } finally {
    renderHome();
  }
}
// A Desktop switch saves from the row menu; its result shows under the row.
async function saveDesktopSwitch(agent, row, action, input) {
  rowNote(row.copy, t(action === "recovery" ? "Saving recovery settings..." : "Saving wakeup settings..."), { keep: true });
  try {
    const saved = await saveDesktopBinding(agent, action, input);
    if (!saved) { row.copy.replaceChildren(); row.copy.hidden = true; return; }
    if (saved.continuation) { rowNote(row.copy, t(continuationMessage(saved)), { error: Boolean(saved.continuation.code) }); return; }
    const name = action === "recovery" ? "Recovery guard" : saved.capabilities?.messageWake === true ? "Notify on messages or results" : "Wake on results";
    rowNote(row.copy, `${t(name)} · ${t((action === "recovery" ? saved.recovery?.enabled : saved.enabled) ? "On" : "Off")}`);
  } catch (error) {
    rowNote(row.copy, t(error.message), { error: true });
  }
}
// Without a binding, the conversation connects itself: the copied request is
// pasted into that Desktop conversation.
async function copyDesktopSetup(agent, row) {
  const project = agent.project || state.data.project;
  const prompt = language === "zh"
    ? `请为当前 Codex Desktop 任务启用 CLI Link 结果唤醒。项目 ${project}，Desktop agent ${agent.agentId}。先确认此身份属于当前任务，再用 cli_link_get_desktop_wake 读取 revision，用 cli_link_configure_desktop_wake 连接；保留本任务的模型、渠道、推理设置和工作目录。若提示 desktop_connection_required，请在目标 Desktop 任务的命令环境使用 connect:desktop 重连；便携版读取安装目录 active.json 的 releaseId，用对应包内 runtime/node.exe 执行 app/scripts/connect-desktop.mjs，传入相同项目和实际数据目录 --root。路径不明确时先核对安装配置，不猜测数据目录。普通 CLI 不能代替 Desktop 连接。保持面板服务运行，完成后报告连接状态。`
    : `Enable CLI Link result wakeup for this Codex Desktop task. Project ${project}, Desktop agent ${agent.agentId}. Confirm this identity belongs to the current task, read cli_link_get_desktop_wake for the revision, then connect with cli_link_configure_desktop_wake. Preserve its model, provider, reasoning settings and workspace. If desktop_connection_required is reported, run connect:desktop in the intended Desktop task's command environment. For a portable installation, read releaseId from active.json and use that release's runtime/node.exe to run app/scripts/connect-desktop.mjs with the same project and actual data directory via --root. Check the installation configuration if paths are unknown; do not guess the data directory. An ordinary CLI cannot supply Desktop context. Keep the panel service running and report the connection status.`;
  try {
    await navigator.clipboard.writeText(prompt);
    rowNote(row.copy, t("Setup request copied; paste it into this Desktop task."));
  } catch {
    rowNote(row.copy, t("Unable to copy setup request."), { error: true });
  }
}
// The switches in a Desktop row's menu. A note shows under a switch only for a
// state that needs you; interval, limit and Goal live in the Recovery guard dialog.
function desktopSwitches(agent, row) {
  const { save, binding } = desktopBinding(agent);
  const readOnly = Boolean(state.data.readOnly) || agent.desktopOwnerUnconfirmed === true;
  if (!binding) return [{ label: t("Connect wakeup"), disabled: readOnly, run: () => copyDesktopSetup(agent, row) }];
  // An archive request in flight holds the switches too: both save the binding.
  const operations = desktopOperations(agent);
  const busy = operations.saving || operations.requests.length > 0;
  const pending = action => Boolean(save?.pending) && save.action === action;
  const recovery = binding.recovery || { enabled: false, state: "disabled" };
  const stuck = recovery.enabled && ["paused", "unavailable", "waiting_for_user"].includes(recovery.state);
  const limited = !recovery.enabled && recovery.state === "paused" && recovery.code === "desktop_rate_limit_limit";
  const guardNote = recoveryMessages[recovery.code] || (stuck ? recoveryStates[recovery.state] : "");
  // Older services without capabilities.messageWake only wake on task results.
  // Archive and delete closures are explained once; the guard note shows the same code when it has it.
  const notices = { desktop_message_loop_paused: "Message notifications paused after a rapid back-and-forth; result notifications continue. Turn notifications off and on to restart.",
    desktop_archived: recoveryMessages.desktop_archived, desktop_deleted: recoveryMessages.desktop_deleted };
  const wakeStates = { waiting_for_user: "Waiting for your action", uncertain: "Check notification delivery" };
  const associations = agent.desktopAssociations ?? [agent];
  const wakeOptions = associations.flatMap(association => {
    const { binding: source, save: sourceSave } = desktopBinding(association);
    if (!source) return [];
    const messageWake = source.capabilities?.messageWake === true;
    const saving = sourceSave?.pending && sourceSave.action === "wake";
    const notice = source.code !== source.recovery?.code ? notices[source.code] : null;
    const wakeState = ["ready", "waiting_for_desktop", "sent", "paused"].includes(source.state) ? "" : wakeStates[source.state] || "Reconnect from Desktop";
    return [{ label: t(messageWake ? "Notify on messages or results" : "Wake on results") + (associations.length > 1 ? ` · ${association.project}` : ""),
      checked: Boolean(saving ? sourceSave.enabled : source.enabled), disabled: readOnly || busy,
      title: saving ? t("Saving wakeup settings...") : messageWake && !readOnly && !busy
        ? t("When a message or task result is sent to this Desktop task, it runs one turn to handle it. Broadcasts do not wake it.") : "",
      note: [notice, wakeState].filter(Boolean).map(text => t(text)).join(" · "),
      run: () => saveDesktopSwitch({ ...association, desktopOwnerUnconfirmed: agent.desktopOwnerUnconfirmed }, row, "wake", { enabled: !source.enabled }) }];
  });
  return [
    { label: t("Recovery guard"), checked: pending("recovery") ? save.enabled : Boolean(recovery.enabled), disabled: readOnly || busy,
      title: pending("recovery") ? t("Saving recovery settings...") : "", note: guardNote ? t(guardNote) : "",
      run: () => saveDesktopSwitch(agent, row, "recovery", { enabled: !recovery.enabled }) },
    limited || stuck ? { label: t(limited ? "Resume recovery" : "Reconnect and continue"), disabled: readOnly || busy,
      title: readOnly || busy || limited ? "" : t("Reconnect the original Desktop conversation, enable its guard and continue once if it has stopped. Running turns are not interrupted."),
      run: () => saveDesktopSwitch(agent, row, "recovery", limited ? { enabled: true } : { enabled: true, continueNow: true }) } : null,
    ...wakeOptions,
  ];
}
// A Desktop chat is listed once it is connected (it has a binding), has work
// or is online now. Its place comes from desktopUsedAt, never from guard checks
// or heartbeats, so an old connected chat sinks below the recent cut.
function desktopListed(agent, entries) {
  const { save, binding } = desktopBinding(agent);
  if (binding?.deleted) return false;
  return Boolean(binding) || entries.length > 0 || Boolean(save) || (agent.effectiveStatus === "available" && !agent.stale);
}
// When a Desktop chat was last really used: its last wake delivery, the last
// change of work it ran or claimed, or the last task it requested.
let desktopUseCache = null;
function desktopUsedAt(agent) {
  if (desktopUseCache?.tasks !== state.data?.tasks) {
    const activity = new Map();
    const add = (project, agentId, at) => {
      if (!agentId || !at) return;
      const key = `${project}:${agentId}`;
      activity.set(key, latest(activity.get(key), at));
    };
    for (const task of state.data?.tasks ?? []) {
      const project = task.project || state.data.project;
      add(project, task.execution?.agentId, task.updatedAt);
      if (task.status !== "pending") add(project, task.assignedAgentId, task.updatedAt);
      add(project, task.replyToAgentId, task.createdAt);
    }
    desktopUseCache = { tasks: state.data?.tasks, activity };
  }
  return latest((agent.desktopAssociations ?? [agent]).map(association =>
    latest(desktopBinding(association).binding?.lastSentAt, desktopUseCache.activity.get(`${association.project}:${association.agentId}`))));
}
const requestToken = () => globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
// A conflict means the binding changed after the row was selected.
const desktopArchiveErrors = {
  desktop_wake_revision_conflict: "This chat changed after it was selected. Refresh and select it again.",
  desktop_archive_busy: "Wait for this Desktop chat to finish and resolve pending actions before archiving it.",
  desktop_archive_unsupported: "This Codex Desktop version does not expose chat archiving.",
  LOCK_BUSY: "This Desktop chat is handling another action. Refresh and try again.",
};
// Keep the original request across a page reload. Rechecking can only observe
// that request; it cannot submit another native archive action.
function loadDesktopArchiveAttempts() {
  try {
    const entries = JSON.parse(localStorage.getItem("cli-link-desktop-archive") || "[]");
    return new Map(entries.filter(([key, entry]) => entry?.lock && key === `${entry.lock.project}:${entry.lock.agentId}`)
      .map(([key, entry]) => [key, { ...entry, pending: false, uncertain: true }]));
  } catch { return new Map(); }
}
function saveDesktopArchiveAttempts() {
  try { localStorage.setItem("cli-link-desktop-archive", JSON.stringify([...state.desktopArchive])); } catch {}
}
function desktopArchiveAttempt(key, binding) {
  const current = state.desktopArchive.get(key);
  if (current) return current;
  const receipt = binding?.archiveReceipt;
  if (receipt?.state !== "pending") return null;
  return { uncertain: true, lock: { project: binding.project, agentId: binding.agentId, threadId: binding.threadId,
    expectedRevision: receipt.expectedRevision, requestId: receipt.requestId, archived: receipt.archived } };
}
// All project bindings address one native chat. Preserve each original receipt
// and hold changes while any request for that chat is still unresolved.
function desktopOperations(agent) {
  const { key, binding } = desktopBinding(agent);
  const threadId = binding?.threadId;
  const bindings = threadId ? (state.data.desktopWake ?? []).filter(value => value.threadId === threadId) : binding ? [binding] : [];
  const attempts = new Map();
  let saving = Boolean(state.desktopWakeSaves.get(key)?.pending);
  for (const source of bindings) {
    const value = desktopBinding(source);
    const request = desktopArchiveAttempt(value.key, value.binding);
    if (request) attempts.set(value.key, request);
    saving ||= Boolean(value.save?.pending);
  }
  for (const [sourceKey, request] of state.desktopArchive)
    if (sourceKey === key || threadId && request.lock?.threadId === threadId) attempts.set(sourceKey, request);
  return { saving, requests: [...attempts.values()].sort((a, b) => Number(Boolean(b.pending)) - Number(Boolean(a.pending))) };
}
function reconcileDesktopArchiveAttempts(bindings) {
  for (const [key, entry] of state.desktopArchive) {
    if (!entry.uncertain || !entry.lock) continue;
    const lock = entry.lock;
    const binding = bindings?.find(value => value.project === lock.project && value.agentId === lock.agentId && value.threadId === lock.threadId);
    if (binding?.archiveReceipt?.requestId === lock.requestId && binding.archiveReceipt.state === "confirmed"
      && binding.archived === lock.archived && binding.revision > lock.expectedRevision) state.desktopArchive.delete(key);
  }
  saveDesktopArchiveAttempts();
}
// What archiving or restoring one Desktop chat needs, locked when it is chosen:
// the binding's thread and revision and a request id of its own. Only a
// connected chat whose service supports it can be chosen.
function desktopBatch(agent) {
  const { project, key, save, binding } = desktopBinding(agent);
  const identity = desktopIdentity(state.data?.desktopWake, project, agent.agentId);
  if (state.data?.readOnly) return { reason: "Read-only" };
  if (agent.desktopOwnerUnconfirmed) return { reason: "This conversation's owner is unconfirmed. Refresh before changing it." };
  if (!binding || !identity || identity.threadId !== binding.threadId) return { reason: "Connect this chat to CLI Link before archiving it here." };
  if (binding.capabilities?.archive !== true) return { reason: "This service can't archive Codex Desktop chats yet." };
  const operations = desktopOperations(agent);
  const request = operations.requests[0];
  if (request?.pending) return { reason: "Another request for this window is in progress." };
  if (request?.uncertain) return { reason: "A request for this window is still unconfirmed." };
  if (operations.saving) return { reason: "Finish this window's open edit or action first." };
  const restore = binding.archived === true;
  if (!restore && desktopConversationStatus(state.data.desktopWake, project, agent.agentId).tone === "running")
    return { reason: "Wait for this chat's turn to finish before archiving it." };
  const lock = { project, agentId: agent.agentId, threadId: binding.threadId, expectedRevision: binding.revision,
    requestId: `ui-archive-${requestToken()}`, archived: !restore };
  return { restore, title: identity.title || agent.displayName || "Codex Desktop", dedupe: `desktop-thread:${binding.threadId}`,
    run: () => runDesktopArchive(lock) };
}
// One archive or restore request. A result counts only for the same chat and
// state. An unconfirmed one stays on the row until a snapshot asked for after
// it shows the real state, and is never sent again by itself.
async function runDesktopArchive(lock, confirmOnly = false) {
  const key = `${lock.project}:${lock.agentId}`;
  const earlier = state.desktopArchive.get(key);
  if (earlier && !(confirmOnly && earlier.uncertain && earlier.lock?.requestId === lock.requestId))
    return earlier.uncertain ? { ok: false, uncertain: true } : { ok: false, message: "Another request for this window is in progress." };
  state.desktopArchive.set(key, { pending: true, action: lock.archived ? "archive" : "restore", lock });
  saveDesktopArchiveAttempts();
  renderHome();
  try {
    const result = await archiveDesktopThread({ agentId: lock.agentId, threadId: lock.threadId, expectedRevision: lock.expectedRevision,
      requestId: lock.requestId, archived: lock.archived, ...(confirmOnly ? { confirmOnly: true } : {}) }, lock.project);
    const binding = result?.binding;
    const changed = confirmOnly && result?.changed === true;
    const archived = changed ? result.archived : lock.archived;
    if (result?.threadId !== lock.threadId || typeof archived !== "boolean" || result.archived !== archived || binding?.project !== lock.project
      || binding.agentId !== lock.agentId || binding.threadId !== lock.threadId || binding.archived !== archived
      || !Number.isInteger(binding.revision)) {
      state.desktopArchive.set(key, { uncertain: true, at: Date.now(), lock });
      return { ok: false, uncertain: true };
    }
    // The returned binding is newer than any snapshot already in flight.
    const current = state.data?.desktopWake?.find(value => value.agentId === lock.agentId && value.project === lock.project);
    if (current && binding.revision >= current.revision) Object.assign(current, binding);
    const saved = state.desktopWakeSaves.get(key);
    if (!saved?.pending && !(saved?.result?.revision > binding.revision)) state.desktopWakeSaves.set(key, { result: binding, action: "archive" });
    state.desktopArchive.delete(key);
    return changed ? { ok: false, message: "This chat changed after it was selected. Refresh and select it again." } : { ok: true };
  } catch (error) {
    // No answer, a server failure or an unreadable reply may still have
    // changed the chat.
    const uncertain = error?.unconfirmed === true || ["desktop_archive_unconfirmed", "desktop_archive_receipt_missing"].includes(error?.code) || error?.status >= 500
      || !error?.status && error?.message !== "Dashboard is read only";
    if (uncertain) {
      state.desktopArchive.set(key, { uncertain: true, at: Date.now(), lock });
      return { ok: false, uncertain: true };
    }
    state.desktopArchive.delete(key);
    return { ok: false, message: desktopArchiveErrors[error?.code] || error?.message || "Not completed." };
  } finally {
    saveDesktopArchiveAttempts();
    renderHome();
  }
}
function renderWorkCounts(matching, ordered) {
  if (!state.data || !panel.loaded) {
    $("#work-summary").textContent = "";
    $("#work-summary").hidden = true;
    return;
  }
  const page = currentRecordPage();
  const attention = page ? page.attention : filteredRows("attention", matching).length;
  const shortcut = $("#work-summary");
  const caption = attention ? t("{count} need attention", { count: attention }) : "";
  if (shortcut.textContent !== caption) shortcut.textContent = caption;
  shortcut.hidden = !attention;
  shortcut.setAttribute("aria-pressed", String($("#status-filter").value === "attention"));
  const projects = [...new Set([...(state.data.recordPage?.projects ?? (ordered ?? rows()).map(itemProject)),
    ...(state.windows ?? []).map(terminal => terminal.project)].filter(Boolean))].sort();
  const projectSelect = $("#project-filter");
  const projectSignature = JSON.stringify([projects, language]);
  if (projectSelect.dataset.signature !== projectSignature) {
    const selected = projectSelect.value;
    projectSelect.replaceChildren(new Option(t("All spaces"), ""), ...projects.map(project => new Option(project, project)));
    if (selected && !projects.includes(selected)) projectSelect.add(new Option(selected, selected));
    projectSelect.value = selected;
    projectSelect.dataset.signature = projectSignature;
  }
  $("#project-filter-field").hidden = projects.length <= 1 && !projectSelect.value;
}
// Windows that joined from outside the panel. Panel windows and Desktop
// conversations already have their own rows on the home page.
function outsideAgents(agents, windows) {
  const panelAgents = new Set((windows ?? []).map(terminal => terminal.agentId));
  return agents.filter(agent => agent.runtime === "external" && !panelAgents.has(agent.agentId) && !/^terminal-(claude|codex|antigravity)-/.test(agent.agentId));
}
function renderOverview() {
  const data = state.data;
  $("#project").textContent = data.project;
  $("#connection-summary").textContent = t("{count} available", { count: data.agents.filter((agent) => agent.effectiveStatus === "available" && !agent.stale).length });
  $("#coordinator-dot").classList.toggle("online", data.coordinator.running);
  $("#coordinator").textContent = t(
    data.coordinator.running ? "Coordinator running" : "Coordinator stopped",
  );
  $("#access-mode").textContent = t(data.readOnly ? "Read only" : "Local controls");
  renderUpdated();
  const outside = outsideAgents(data.agents, state.windows);
  $("#outside-windows-heading").hidden = false;
  $("#external-connections-empty").hidden = outside.length > 0;
  $("#agents").hidden = !outside.length;
  $("#agents").replaceChildren(
    ...outside.sort((a, b) => Number(b.effectiveStatus === "available" && !b.stale) - Number(a.effectiveStatus === "available" && !a.stale)).map((agent) => {
      const row = element("div", "agent");
      const dot = element(
        "span",
        "dot" + (agent.effectiveStatus === "available" ? " online" : ""),
      );
      row.title = agent.agentId;
      const text = element("div");
      text.append(
        element("div", "agent-name", agent.displayName || terminalName(agent)),
        element(
          "div",
          "agent-meta",
          [
            agent.model || label(agent.agentType),
            agent.stale ? t("Stale") : label(agent.effectiveStatus),
            agent.quality === "degraded" ? t("Degraded quality") : null,
          ]
            .filter(Boolean)
            .join(" / "),
        ),
      );
      row.append(dot, text);
      return row;
    }),
  );
}
// Home page: one row per window, by client, with Desktop chats in the same
// list. Work stays with the window or chat that ran or claimed it (see
// placeWork), even when that row is archived or not read yet; only pending
// work nothing has taken shows behind one line above the list.
function shortTime(value, full = false) {
  if (!value) return "";
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return "";
  if (full) return at.toLocaleString(locale());
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleDateString(locale(), { month: "short", day: "numeric" });
}
let homeCache = null, homePainted = null, unpickedOpen = false;
const homeRows = new Map(), homeExpanded = new Set();
let desktopDetail = null;
function openDesktopDetail(agent, trigger) {
  if (!desktopDetail) {
    const shell = createWindowDetail({ id: "desktop-window-detail", t, tabs: [["overview", "Window status"], ["settings", "Settings"], ["diagnostics", "Diagnostics"]],
      onSelect: tab => {
        desktopDetail.tab = tab; desktopDetail.signature = null;
        const current = desktopAgents().find(item => desktopRowKey(item) === desktopDetail.key);
        if (current) paintDesktopDetail(current, homeModel().rows.get(desktopDetail.key) ?? []);
        desktopDetail.body.scrollTop = 0;
      } });
    const { dialog, title, close, body } = shell;
    const diagnostics = createDesktopConversationDiagnostics({ t, openSettings: options => channelDiagnostics.open(options) });
    desktopDetail = { shell, dialog, title, close, body, diagnostics, key: null, trigger: null, signature: null, tab: "overview" };
    dialog.addEventListener("close", () => {
      if (dialog.open) return;
      desktopDetail.key = null; desktopDetail.signature = null;
      desktopDetail.diagnostics.reset();
      if (dialog.dataset.detailReplacing !== "true") desktopDetail.trigger?.focus({ preventScroll: true });
    });
  }
  if (desktopDetail.key !== desktopRowKey(agent) && !desktopDetail.shell.pinned) desktopDetail.tab = "overview";
  desktopDetail.key = desktopRowKey(agent); desktopDetail.trigger = trigger; desktopDetail.signature = null;
  desktopDetail.shell.selectRow(homeRows.get(desktopDetail.key));
  paintDesktopDetail(agent, homeModel().rows.get(desktopDetail.key) ?? []);
  desktopDetail.shell.open();
}
function paintDesktopDetail(agent, entries) {
  const view = desktopDetail;
  if (!view || view.key !== desktopRowKey(agent)) return;
  const identity = desktopIdentity(state.data.desktopWake, agent.project, agent.agentId);
  const title = identity?.title || agent.displayName || "Codex Desktop";
  const observed = desktopConversationStatus(state.data.desktopWake, agent.project, agent.agentId);
  const work = entries.map(homeWork);
  const facts = [["Conversation ID", identity?.threadId], ["Model", agent.model], ["Channel", agent.channel?.name],
    ["Collaboration space", [...new Set((agent.desktopAssociations ?? [agent]).map(value => value.project))].join(" · ")]];
  const { binding, save } = desktopBinding(agent);
  const operations = desktopOperations(agent);
  const settingsState = [binding?.revision, binding?.enabled, binding?.state, binding?.code, binding?.archived,
    binding?.recovery?.enabled, binding?.recovery?.state, binding?.recovery?.code, binding?.capabilities?.messageWake,
    save?.pending, save?.action, save?.enabled, operations,
    (agent.desktopAssociations ?? []).map(value => { const source = desktopBinding(value); return [source.key, source.binding?.revision, source.save]; })];
  const signature = JSON.stringify([title, observed.label, work, facts, settingsState, agent.desktopOwnerUnconfirmed, state.data.readOnly, view.tab, language]);
  if (view.signature === signature) return;
  const opened = [...view.body.querySelectorAll("details[open]")].map(item => item.dataset.section);
  const scroll = view.body.scrollTop;
  view.signature = signature; view.title.textContent = title; view.close.setAttribute("aria-label", t("Close"));
  view.dialog.dataset.agentId = agent.agentId; view.dialog.dataset.project = agent.project;
  const button = (label, action, style = "text-action") => {
    const value = element("button", style, label); value.type = "button"; value.addEventListener("click", action); return value;
  };
  const sections = { overview: element("section", "terminal-sheet-panel terminal-overview"),
    settings: element("section", "terminal-sheet-panel"), diagnostics: element("section", "terminal-sheet-panel") };
  for (const [key, section] of Object.entries(sections)) section.id = `desktop-window-panel-${key}`;
  const overview = element("div", "terminal-detail-activity-summary");
  if (work[0] && work[0].title !== title) {
    const current = button(work[0].title, event => openWorkItem(work[0].project, work[0].id, event.currentTarget), "text-action terminal-detail-work-title");
    overview.append(current);
  }
  const status = element("p", "terminal-detail-status", t(observed.label)); status.dataset.tone = observed.tone;
  overview.append(status);
  if (work[0]?.title === title) {
    const actions = element("div", "terminal-window-actions terminal-overview-actions");
    actions.append(button(t("View task"), event => openWorkItem(work[0].project, work[0].id, event.currentTarget))); overview.append(actions);
  }
  const controls = button(t("Guard settings"), () => recoveryGuard.open({ client: "codex-desktop", search: identity.threadId, project: agent.project }));
  controls.disabled = !identity || agent.desktopOwnerUnconfirmed === true || operations.saving || operations.requests.length > 0;
  const info = element("details", "terminal-disclosure"); info.dataset.section = "info";
  info.append(element("summary", "", t("Window information")));
  const values = element("dl", "app-connection-facts");
  for (const [label, value] of facts) if (value) values.append(element("dt", "", t(label)), element("dd", "", value));
  info.append(values);
  const history = element("details", "terminal-disclosure"); history.dataset.section = "work";
  history.append(element("summary", "", t("Task records")));
  const links = element("div", "app-connection-work");
  for (const item of work.slice(1)) links.append(button(item.title, event => openWorkItem(item.project, item.id, event.currentTarget), "text-action terminal-related-link"));
  history.append(links); history.hidden = work.length < 2;
  sections.overview.append(overview, history, info);
  const row = homeRows.get(view.key);
  if (row && !binding?.archived) sections.settings.append(windowSettings(desktopSwitches(agent, row)));
  sections.settings.append(controls);
  view.diagnostics.setTarget({ threadId: identity?.threadId, project: agent.project, agentId: binding?.agentId },
    agent.desktopAssociations);
  sections.diagnostics.append(view.diagnostics.element);
  if (!identity && view.tab === "diagnostics") view.tab = "overview";
  const detail = element("div", "terminal-window-detail"); detail.append(...Object.values(sections)); view.body.replaceChildren(detail);
  view.shell.render({ heading: title, selected: view.tab, sections, hidden: identity ? [] : ["diagnostics"],
    incidentScope: identity ? { client: "codex-desktop", windowId: identity.threadId } : undefined });
  if (view.tab === "diagnostics") view.diagnostics.activate();
  for (const item of view.body.querySelectorAll("details")) item.open = opened.includes(item.dataset.section);
  view.body.scrollTop = scroll;
}
function desktopAgents() {
  const agents = (state.data?.agents ?? []).filter(agent => agent.agentType === "codex" && agent.runtime === "desktop")
    .map(agent => ({ ...agent, project: agent.project || state.data.project }));
  return groupDesktopAgents(agents, state.data?.desktopWake, state.data?.desktopOwners ?? []);
}
// Rebuilt only when the work, the window list or the archive state changes.
function homeModel(ordered, agents) {
  const inputs = [state.data, state.windows, panel.state];
  if (homeCache?.inputs.every((value, index) => value === inputs[index])) return homeCache.model;
  const groups = (ordered ?? rows()).filter(item => item.entity === "task").map(item => ({
    item, project: itemProject(item), members: item.members, focus: item.focus,
    open: !isArchived(panel.state, "work", item.key) && !["completed", "cancelled"].includes(workStatus(item)),
  }));
  homeCache = { inputs, model: placeWork(groups, state.windows ?? [], agents ?? desktopAgents()) };
  return homeCache.model;
}
const pickupHints = { remind: "Reminds when the window is idle", manual: "Pick up manually in that window", waiting: "Waiting for an available executor" };
const attentionAction = attention => attention === "reply" ? { label: "Reply", focus: "reply" }
  : attention ? { label: "Continue task…", focus: "continue" } : null;
// How one placed entry reads. Only a Bridge claim moves a task out of pending,
// so pickup wording never says the task was received.
function homeWork(entry) {
  const { member, group } = entry;
  const confirmed = entry.kind === "current" || entry.kind === "owned" && isRunning(member);
  const statusLabel = entry.attention === "reply" ? t("Needs your reply") : entry.attention ? label(entry.attention)
    : member.status === "pending" ? t("Awaiting pickup") : label(member === group.focus ? workStatus(group.item) : displayStatus(member));
  const tone = entry.attention === "reply" ? "attention" : entry.attention ? "error" : confirmed ? "running" : "idle";
  let hint = "";
  if (entry.pickup) hint = [t(pickupHints[entry.pickup]), entry.pickup === "waiting" && !member.assignedAgentId && !member.targetAgentId
    && state.data?.coordinator && !state.data.coordinator.running ? t("Coordinator stopped") : null].filter(Boolean).join(" · ");
  else if (member.status === "in_progress" && !entry.attention && !confirmed) hint = t("Execution status is unconfirmed");
  return { project: group.project, id: member.id, title: member.title || group.item.title, statusLabel, tone, hint,
    activity: confirmed && member.progress ? stageLabel(member.progress.stage) : "",
    updatedAt: member.progress?.updatedAt || member.updatedAt };
}
// What a CLI window row shows. The window keeps its own status unless its own
// run stopped for the user; one action at most, and starting a window only
// opens the task detail, where the existing start control asks again.
function describeWindow(terminal) {
  if (!state.data) return null;
  const entries = homeModel().rows.get(windowRowKey(terminal)) ?? [];
  if (!entries.length) return null;
  const [main, ...rest] = entries;
  const work = homeWork(main);
  const paused = main.kind === "attention";
  let action = paused ? attentionAction(main.attention) : null;
  if (main.kind === "pickup" && terminal.canOpen && ["idle", "exited"].includes(terminal.observation?.state)
    && !terminal.requiresNewSession && taskExecutor(main.member)?.runtime === "external") action = { label: "Start window…", focus: "start" };
  return {
    work, owned: rest.map(homeWork),
    attention: entries.some(entry => entry.attention),
    status: paused ? work.statusLabel : null, tone: paused ? work.tone : null,
    chip: !paused && main.kind !== "current",
    primary: action ? t(action.label) : null, focus: action?.focus || null,
  };
}
// Desktop and unlinked rows keep their nodes across refreshes, so focus and an
// open menu stay put.
function homeRow(key, host) {
  let row = homeRows.get(key);
  if (row) return row;
  row = { key };
  row.node = element("article", "terminal-window-row home-row");
  row.node.dataset.rowKey = key;
  row.node.setAttribute("role", "listitem");
  const lead = element("div", "terminal-row-lead"), main = element("div", "terminal-row-main");
  const title = element("h4", "terminal-row-title");
  row.hit = element("button", "terminal-row-hit");
  row.hit.type = "button";
  if (key.startsWith("desktop:")) row.hit.setAttribute("aria-expanded", "false");
  row.hit.addEventListener("click", () => row.open?.());
  title.append(row.hit);
  row.indicator = element("span", "terminal-row-indicator");
  row.indicator.setAttribute("aria-hidden", "true");
  lead.append(main);
  const status = element("div", "terminal-row-status");
  row.status = element("span", "terminal-window-status");
  status.append(row.indicator, row.status);
  main.append(title);
  row.cell = element("div", "terminal-row-work");
  row.link = element("button", "text-action terminal-row-work-link");
  row.link.type = "button";
  row.link.addEventListener("click", () => { if (row.work) openWorkItem(row.work.project, row.work.id, row.link); });
  row.text = element("span", "terminal-row-work-text");
  row.cell.append(row.link, row.text);
  main.append(row.cell);
  row.time = element("time", "terminal-row-time");
  row.primary = element("button", "text-action terminal-row-open");
  row.primary.type = "button";
  row.primary.addEventListener("click", () => row.primaryAction?.());
  const activity = element("div", "terminal-row-activity");
  activity.append(row.time, row.primary);
  const footer = element("div", "terminal-row-footer");
  const meta = element("div", "terminal-row-meta");
  meta.append(status);
  footer.append(meta, activity);
  row.menu = element("button", "icon-button terminal-row-menu" + (key.startsWith("desktop:") ? "" : " work-menu-trigger"), "⋯");
  row.menu.type = "button";
  row.menu.setAttribute("aria-haspopup", "menu");
  row.menu.setAttribute("aria-expanded", "false");
  row.menu.addEventListener("click", () => row.toggleMenu?.());
  row.copy = element("p", "terminal-row-feedback terminal-row-copy");
  row.copy.hidden = true;
  row.owned = element("div", "terminal-row-owned");
  row.owned.hidden = true;
  row.node.append(lead, footer, row.menu, row.copy, row.owned);
  homeRows.set(key, row);
  host?.append(row.node);
  return row;
}
function setHomePrimary(row, entry) {
  const action = entry ? attentionAction(entry.attention) : null;
  const work = entry ? homeWork(entry) : null;
  row.primaryAction = action ? () => openWorkItem(work.project, work.id, row.primary, action.focus) : null;
  row.primary.hidden = !action;
  row.primary.textContent = action ? t(action.label) : "";
  // A home row's only action is for work that needs you, so it always shows.
  row.node.classList.toggle("needs-attention", Boolean(action));
}
function paintHomeTime(row, value) {
  row.time.textContent = shortTime(value);
  row.time.dateTime = value || "";
  row.time.title = shortTime(value, true);
}
function paintUnlinkedRow(entry, host) {
  const { group, member } = entry;
  const row = homeRow(group.item.key, host);
  const work = homeWork(entry);
  row.open = () => openDetail(member, row.hit);
  row.hit.textContent = group.item.title;
  row.hit.title = [group.item.title, member.title !== group.item.title ? member.title : null, group.project,
    group.members.length > 1 ? `${t("Implementation")} · ${t("Review")}` : label(group.item.kind)].filter(Boolean).join(" · ");
  row.status.textContent = work.statusLabel;
  row.status.className = "terminal-window-status " + (work.tone === "idle" ? "" : work.tone);
  row.indicator.dataset.tone = work.tone;
  row.work = null;
  paintWorkCell({ link: row.link, text: row.text }, null, work.hint || agentName(member.assignedAgentId || member.targetAgentId));
  paintHomeTime(row, group.item.updatedAt);
  setHomePrimary(row, entry);
  row.menu.title = t("Work actions");
  row.menu.setAttribute("aria-label", t("Work actions for {title}", { title: group.item.title }));
  row.toggleMenu = () => workMenu?.key === group.item.key ? closeWorkMenu(true) : openWorkMenu(group.item, row.menu);
  return row;
}
// A Desktop conversation can't be started or stopped here. Its identity comes
// only from one explicit wake binding; without it, copy and archive stay
// unavailable. Its title and Details action open the same sheet as other clients.
function paintDesktopRow(agent, entries) {
  const row = homeRow(desktopRowKey(agent));
  if (desktopDetail?.key === row.key && desktopDetail.dialog.open) desktopDetail.shell.selectRow(row);
  const { key, binding } = desktopBinding(agent);
  const identity = desktopIdentity(state.data.desktopWake, agent.project, agent.agentId);
  const title = identity?.title || agent.displayName || "Codex Desktop";
  const operations = desktopOperations(agent);
  const request = operations.requests[0];
  const archived = binding?.archived === true;
  row.open = () => openDesktopDetail(agent, row.hit);
  row.hit.textContent = title;
  row.node.dataset.kind = "desktop";
  row.hit.title = [title, "Codex Desktop", agent.project, agent.agentId].join(" · ");
  const observed = desktopConversationStatus(state.data.desktopWake, agent.project, agent.agentId);
  // An archive request speaks first; an archived chat is not described by an
  // older guard observation.
  const shown = request?.pending ? { label: request.action === "restore" ? "Restoring..." : "Archiving...", tone: "idle" }
    : request?.uncertain ? { label: "Unconfirmed", tone: "attention" }
    : archived ? { label: "Archived", tone: "off" }
    : { label: observed.label === "Conversation state unconfirmed" ? "Unconfirmed" : observed.label, tone: observed.tone };
  row.tone = shown.tone;
  row.status.textContent = t(shown.label);
  row.status.className = "terminal-window-status " + (shown.tone === "idle" || shown.tone === "off" ? "" : shown.tone);
  row.status.title = request?.uncertain ? t("Unconfirmed: refresh to check before trying again.")
    : `${t(observed.label)} · ${t("Task dispatch status")}: ${label(agent.effectiveStatus)}${agent.stale ? ` · ${t("Stale")}` : ""}${agent.quality === "degraded" ? ` · ${t("Degraded quality")}` : ""}`;
  row.indicator.dataset.tone = shown.tone;
  row.node.classList.toggle("archived", archived);
  const projects = [...new Set((agent.desktopAssociations ?? [agent]).map(value => value.project))];
  const connected = identity ? (state.windows ?? []).filter(terminal => projects.includes(terminal.project) && !cliControls.isArchivedWindow(terminal)
    && !cliControls.isGoneWindow(terminal) && desktopContextSources(terminal).some(source => source.threadId === identity.threadId)).map(terminal => terminal.title) : [];
  const linked = connected.length ? t("Connected to {windows}", { windows: new Intl.ListFormat(locale(), { type: "conjunction" }).format(connected) }) : "";
  const [main, ...rest] = entries;
  row.work = main ? homeWork(main) : null;
  paintWorkCell({ link: row.link, text: row.text }, row.work, "", true);
  row.cell.hidden = !homeExpanded.has(row.key);
  row.cell.title = linked;
  if (linked) row.hit.title += ` · ${linked}`;
  // Real use only: never a guard check or a registration heartbeat.
  row.usedAt = desktopUsedAt(agent);
  paintHomeTime(row, row.usedAt);
  row.time.title = row.usedAt ? `${t("Last used")}: ${shortTime(row.usedAt, true)}` : "";
  setHomePrimary(row, main);
  paintWorkList(row.owned, rest.map(homeWork), homeExpanded.has(row.key), (project, id, trigger) => openWorkItem(project, id, trigger), t, () => {
    if (homeExpanded.has(row.key)) homeExpanded.delete(row.key); else homeExpanded.add(row.key);
    renderHome();
  });
  row.owned.hidden = !homeExpanded.has(row.key) || !rest.length;
  row.menu.title = t("More");
  row.menu.setAttribute("aria-label", t("Window actions for {title}", { title }));
  row.toggleMenu = () => {
    const action = desktopBatch(agent);
    const restore = action.run ? action.restore : desktopBinding(agent).binding?.archived === true;
    toggleRowMenu(row.menu, t("Window actions for {title}", { title }), [
      { label: t("Details"), run: () => openDesktopDetail(agent, row.menu) },
      ...(main ? [{ label: t(homeExpanded.has(row.key) ? "Show less" : "Show tasks"), run: () => {
        if (homeExpanded.has(row.key)) homeExpanded.delete(row.key); else homeExpanded.add(row.key);
        renderHome();
      } }] : []),
      { label: t("Copy window ID"), disabled: !identity, title: identity ? "" : t("This conversation's ID is unavailable."),
        run: () => copyIdentifier(identity.threadId, row.copy, t) },
      ...[chatReferenceAction("codex-desktop", identity?.threadId, row.copy, t)].filter(Boolean),
      // An archived chat keeps its switches off until it is restored.
      ...(restore ? [] : desktopSwitches(agent, row)),
      ...(!restore && identity ? [{ label: t("Guard settings"), disabled: agent.desktopOwnerUnconfirmed === true || operations.saving || operations.requests.length > 0,
        run: () => recoveryGuard.open({ client: "codex-desktop", search: identity.threadId, project: agent.project }) }] : []),
      ...operations.requests.filter(value => value.uncertain && value.lock).map(value => ({
        label: t("Check result") + (operations.requests.length > 1 ? ` · ${value.lock.project}` : ""), disabled: Boolean(state.data.readOnly) || operations.requests.some(item => item.pending),
        run: () => runDesktopRowArchive(row, { restore: !value.lock.archived, run: () => runDesktopArchive(value.lock, true) }) })),
      { label: t(restore ? "Restore" : "Archive"), disabled: !action.run,
        title: action.run ? t(restore ? "Restores this chat in Codex Desktop. Wakeup and guard stay off." : "Archives this chat in Codex Desktop and turns off its wakeup and guard.") : "",
        note: action.reason ? t(action.reason) : "",
        run: () => runDesktopRowArchive(row, action) },
    ]);
  };
  paintDesktopDetail(agent, entries);
  return row;
}
// One row's archive or restore runs the same locked request as a batch item.
async function runDesktopRowArchive(row, action) {
  if (!action?.run) return;
  rowNote(row.copy, t(action.restore ? "Restoring..." : "Archiving..."), { keep: true });
  const outcome = await action.run().catch(error => ({ ok: false, message: error?.message || "Not completed." }));
  if (outcome.ok) rowNote(row.copy, t(action.restore ? "Restored" : "Archived"));
  else rowNote(row.copy, t(outcome.uncertain ? "Unconfirmed: refresh to check before trying again." : outcome.message || "Not completed."), { error: true });
  refresh();
}
// Reorders only when the order changed, and keeps focus on the same control.
function placeHomeRows(host, rowsInOrder) {
  const nodes = rowsInOrder.map(row => row.node);
  if (nodes.length === host.children.length && nodes.every((node, index) => host.children[index] === node)) return;
  const focused = document.activeElement;
  host.replaceChildren(...nodes);
  if (focused?.isConnected && host.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
}
function paintClientSwitch(model, agents) {
  const attention = new Set();
  for (const terminal of state.windows ?? []) {
    if (cliControls.isArchivedWindow(terminal) || cliControls.isGoneWindow(terminal)) continue;
    const client = terminal.agentType;
    if (terminalNeedsAttention(terminal) || model.rows.get(windowRowKey(terminal))?.some(entry => entry.attention)) attention.add(client);
  }
  for (const agent of agents) {
    const entries = model.rows.get(desktopRowKey(agent)) ?? [];
    if (!desktopListed(agent, entries) || desktopBinding(agent).binding?.archived === true) continue;
    if (entries.some(entry => entry.attention)) attention.add("desktop");
  }
  const control = $("#client-switch");
  // This is the scope of every page, including clients with only saved history.
  control.hidden = false;
  for (const button of control.querySelectorAll("[data-client]")) {
    const client = button.dataset.client;
    const name = client === "all" ? t("All") : client === "claude" ? "Claude Code" : client === "codex" ? "Codex CLI" : client === "antigravity" ? "agy CLI" : client === "antigravity-app" ? "agy App" : client === "gemini-web" ? t("Gemini Web") : "Codex Desktop";
    const needsAttention = attention.has(client);
    button.dataset.attention = String(needsAttention);
    button.setAttribute("aria-label", needsAttention ? `${name} · ${t("Needs attention")}` : name);
  }
}
function renderHome({ cards = true, ordered } = {}) {
  const workspace = $("#terminal-workspace");
  workspace.dataset.client = state.client;
  const home = state.view === "terminals" && state.data;
  const agents = desktopAgents();
  const model = state.data ? homeModel(ordered, agents) : null;
  if (model && state.windows) paintClientSwitch(model, agents);
  const firstUse = Boolean(home && state.windowsComplete && !state.windows.length && !agents.length && !state.data.tasks?.length);
  $("#window-onboarding").hidden = !firstUse;
  workspace.dataset.empty = String(firstUse);
  if (!home) {
    if (homeRows.size) {
      if (workMenu && homeRows.has(workMenu.key)) closeWorkMenu();
      closeRowMenu();
      for (const row of homeRows.values()) row.node.remove();
      homeRows.clear();
    }
    // Until the snapshot is read the list does not know its Desktop chats.
    cliControls.setExternalRows([], { ready: false });
    $("#unlinked-work").hidden = true;
    return;
  }
  if (cards && homePainted !== model) cliControls.repaint();
  homePainted = model;
  const project = $("#project-filter").value;
  const needle = cliControls.getQuery().trim().toLowerCase();
  const matches = values => !needle || values.filter(Boolean).join(" ").toLowerCase().includes(needle);
  // Desktop chats join the window list; it applies the scope, filters, search
  // and the recent cut to them like any window.
  const desktops = agents.filter(agent => desktopListed(agent, model.rows.get(desktopRowKey(agent)) ?? []));
  // Only once both CLI lists are read is it known which pending work nothing
  // has taken; until then nothing is lifted here.
  const unpicked = (state.windowsComplete ? model.unpicked : []).filter(entry => (!project || entry.group.project === project)
    && matchesClient(entry.member)
    && matches([entry.group.item.title, entry.member.title, entry.group.project, entry.member.id]));
  if (!unpicked.length) unpickedOpen = false;
  const keep = new Set([...desktops.map(desktopRowKey), ...(unpickedOpen ? unpicked.map(entry => entry.group.item.key) : [])]);
  if (desktopDetail?.dialog.open && !keep.has(desktopDetail.key)
    && (!desktopDetail.shell.pinned || !agents.some(agent => desktopRowKey(agent) === desktopDetail.key))) desktopDetail.dialog.close();
  for (const [key, row] of homeRows) {
    if (keep.has(key)) continue;
    if (workMenu?.key === key) closeWorkMenu();
    if (row.menu.getAttribute("aria-expanded") === "true") closeRowMenu();
    row.node.remove();
    homeRows.delete(key);
  }
  cliControls.setExternalRows(desktops.map(agent => {
    const entries = model.rows.get(desktopRowKey(agent)) ?? [];
    const identity = desktopIdentity(state.data.desktopWake, agent.project, agent.agentId);
    const { key, binding } = desktopBinding(agent);
    const observed = desktopConversationStatus(state.data.desktopWake, agent.project, agent.agentId);
    const operations = desktopOperations(agent), attempt = operations.requests[0];
    return { key: desktopRowKey(agent), render: () => paintDesktopRow(agent, entries).node, project: agent.project,
      projects: [...new Set((agent.desktopAssociations ?? [agent]).map(value => value.project))], usedAt: desktopUsedAt(agent),
      archived: binding?.archived === true, pending: operations.requests.length > 0,
      status: observed.tone === "running" ? "running" : attempt?.uncertain || observed.tone === "attention" || entries.some(entry => entry.attention) ? "attention" : "idle",
      text: [agent.displayName, identity?.title, identity?.threadId, agent.agentId, agent.project,
        ...(agent.desktopAssociations ?? []).flatMap(value => [value.project, value.agentId]),
        ...entries.map(entry => entry.member.title || entry.group.item.title)].filter(Boolean).join(" "),
      batch: () => desktopBatch(agent) };
  }), { ready: true });
  const unpickedHost = $("#unlinked-rows");
  placeHomeRows(unpickedHost, unpickedOpen ? unpicked.map(entry => paintUnlinkedRow(entry, unpickedHost)) : []);
  if (workMenu && homeRows.has(workMenu.key) && (isArchived(panel.state, "work", workMenu.key) !== workMenu.archived
    || Boolean(state.data.readOnly) !== workMenu.readOnly || panel.isBusy("work"))) closeWorkMenu(true);
  const toggle = $("#unlinked-toggle");
  $("#unlinked-work").hidden = !unpicked.length;
  toggle.textContent = t("Tasks no window has taken: {count}", { count: unpicked.length });
  toggle.setAttribute("aria-expanded", String(unpickedOpen));
  unpickedHost.hidden = !unpickedOpen;
}
// The client switch is a view preference: it filters rows, never windows' state.
// A running batch or conversation request keeps its scope; then this is false.
function selectClient(value, save = true, { preserveDetail = false, deferCli = false } = {}) {
  const next = clientKeys.includes(value) ? value : "codex";
  const changed = next !== state.client;
  if (cliControls.isBusy?.() || conversations.setClient(next) === false) return false;
  if (next !== state.client) {
    closeWorkMenu(); closeRowMenu();
    if (!preserveDetail) clearPinnedWindowDetails(t, state.view === "tasks" ? "No item selected" : "Select a window");
    if (!preserveDetail && (state.detailOpen || state.selected || state.detailLoading)) closeDetail({ restoreFocus: false });
    if (!desktopDetail?.shell.pinned) desktopDetail?.dialog.close();
  }
  state.client = next;
  renderViewLabels();
  if (save) try { localStorage.setItem("cli-link-client", state.client); } catch {}
  for (const button of document.querySelectorAll("#client-switch [data-client]"))
    button.setAttribute("aria-pressed", String(button.dataset.client === state.client));
  cliControls.setClient(state.client, { deferLoad: deferCli });
  syncWindowSurface({ deferLoad: deferCli });
  if (state.view === "tasks") {
    renderList();
    if (changed && state.workHistory) scheduleRecordRead();
  }
  else {
    renderWorkCounts();
    renderHome();
  }
  if (state.loading && state.refreshScope.client !== next) void refresh({ reuseWindowLists: state.refreshScope.reuseWindowLists,
    passive: state.refreshScope.passive });
  return true;
}
function syncWindowSurface({ deferLoad = false } = {}) {
  const app = state.client === "antigravity-app";
  const gemini = state.client === "gemini-web";
  const externalSurface = app || gemini;
  $(".terminal-tools").hidden = externalSurface || state.view !== "terminals";
  $(".window-toolbar").hidden = externalSurface && state.view === "terminals";
  const options = $("#window-view-options");
  const actions = app && state.view === "terminals" ? appConnections.toolbar
    : gemini && state.view === "terminals" ? geminiWeb.toolbar : $(".page-actions");
  if (options && actions && options.parentNode !== actions) {
    options.open = false;
    actions.append(options);
  }
  cliControls.setView(externalSurface ? "none" : state.view, { deferLoad });
  if (externalSurface) cliControls.closeHistory();
  appConnections.setVisible(app && state.view === "terminals");
  geminiWeb.setVisible(gemini && state.view === "terminals");
  syncGlobalSearch();
}
// A row's action lands on the existing control in the detail; it never submits.
async function focusDetail(project, taskId, focus) {
  const current = () => state.detailOpen && state.detail?.id === taskId && itemProject(state.detail) === project;
  if (!focus || !current()) return;
  const detail = $("#detail");
  if (["reply", "continue", "start"].includes(focus)) state.expanded.trace = true;
  if (focus === "reply") {
    state.expanded.instructions = true;
    renderDetail(true);
    detail.querySelector(".instruction-input")?.focus({ preventScroll: false });
  } else if (focus === "continue") {
    state.expanded.handoff = true;
    renderDetail(true);
    await loadHandoff(state.detail);
    if (!current()) return;
    const block = detail.querySelector(".continuation-panel");
    const control = [...(block?.querySelectorAll("select, textarea, input, button") ?? [])].find(entry => !entry.disabled);
    (control || detail.querySelector('[data-disclosure="handoff"] summary'))?.focus({ preventScroll: false });
  } else if (focus === "start") {
    renderDetail(true);
    const start = detail.querySelector(".pickup-start");
    start?.scrollIntoView({ block: "nearest" });
    start?.focus({ preventScroll: true });
  }
}
// Rows the user has not archived. The count in the sidebar and the automatic
// selection both use this so an archived row never comes back on its own.
function visibleRows() {
  return rows().filter((item) => matchesClient(item) && !isArchived(panel.state, "work", item.key));
}
function matchesClient(item) {
  return matchesRecordClient(item, state.client, state.data, state.windows);
}
function filteredRows(filter = $("#status-filter").value, matching) {
  if (state.view !== "tasks" || !state.data) return [];
  const items = matching ?? matchingWorkRows();
  return filter === "all" ? items : items.filter(item => matchesRecordStatus(item, filter));
}
function matchingWorkRows(ordered = rows()) {
  if (currentRecordPage()) return ordered;
  return filterWorkRecords(ordered, state.data, panel.state, currentRecordFilter(), state.windows);
}
// Reordering a filtered subset must not drop the rows the filter is hiding, so
// the saved order always carries every known key.
function workOrderKeys(visibleOrder) {
  const all = completeKeys(state.data.recordPage?.orderKeys ?? rows().map((item) => item.key), panel.state.work.order);
  return mergeVisibleOrder(all, visibleOrder);
}
async function reorderWork(key, visibleOrder) {
  if (panel.isBusy("work")) return;
  state.reorderFocus = key;
  if (!(await panel.order("work", workOrderKeys(visibleOrder)))) panelFeedback("Unable to save the order. The saved state was reloaded.");
  $(`[data-row-key="${CSS.escape(key)}"] .row-handle`)?.focus({ preventScroll: true });
  state.reorderFocus = null;
}
function moveWorkRow(key, delta, visibleKeys) {
  const index = visibleKeys.indexOf(key);
  if (index < 0 || index + delta < 0 || index + delta >= visibleKeys.length) return;
  reorderWork(key, moveKey(visibleKeys, key, delta));
}
const workDeletion = createWorkDeletion({
  t, readOnly: () => Boolean(state.data?.readOnly),
  onDeleted: async () => { closeDetail(); await refresh(); setNotice("Work permanently deleted.", ""); },
});
async function archiveWork(item, archived) {
  if (state.data?.readOnly) return;
  if (archived && state.selected === item.key) closeDetail();
  if (await panel.archive("work", item.key, archived))
    setNotice(archived ? "Work archived. Enable Show archived to restore it." : "Work restored.", item.title);
}
function setNotice(text, title) {
  state.instructionNotice = { text, title };
  renderInstructionNotice();
}
function rowHandle(item, visibleKeys) {
  const handle = element("button", "row-handle icon-button");
  handle.type = "button";
  handle.title = t("Reorder");
  handle.setAttribute("aria-label", t("Reorder {title}", { title: item.title }));
  handle.append(icon("grip-vertical"));
  handle.disabled = Boolean(state.data?.readOnly) || panel.isBusy("work");
  handle.addEventListener("keydown", (event) => {
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    moveWorkRow(item.key, delta, visibleKeys);
  });
  attachReorderDrag(handle, {
    container: $("#items"), selector: ".item-row", keyOf: (row) => row.dataset.rowKey,
    onStart: () => { state.dragKey = item.key; },
    onFinish: (target, after) => {
      state.dragKey = null;
      if (target) reorderWork(item.key, insertKey(visibleKeys, item.key, target, after));
      else renderList();
    },
  });
  return handle;
}
let workMenu = null;
function workMenuTrigger(key) {
  return $(`[data-row-key="${CSS.escape(key)}"] .work-menu-trigger`);
}
function closeWorkMenu(restoreFocus = false) {
  if (!workMenu) return;
  const { node, key } = workMenu;
  workMenu = null;
  if (node.matches(":popover-open")) node.hidePopover();
  node.remove();
  workMenuTrigger(key)?.setAttribute("aria-expanded", "false");
  if (restoreFocus) workMenuTrigger(key)?.focus({ preventScroll: true });
}
function openWorkMenu(item, anchor, point) {
  closeWorkMenu();
  const archived = isArchived(panel.state, "work", item.key);
  const menu = element("div", "work-menu");
  menu.popover = "auto";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", t("Work actions for {title}", { title: item.title }));
  const target = { item };
  const actions = rowActions(target, archived);
  const buttons = [...actions.querySelectorAll("button")];
  for (const button of buttons) {
    button.setAttribute("role", "menuitem");
    button.tabIndex = -1;
    // Close before invoking the existing action, so opening details keeps its focus.
    button.addEventListener("click", () => closeWorkMenu(true), { capture: true });
  }
  menu.append(actions);
  menu.addEventListener("keydown", event => {
    const enabled = buttons.filter(button => !button.disabled);
    const index = enabled.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1
        : (index + (event.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
      enabled[next]?.focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      closeWorkMenu(true);
    }
  });
  menu.addEventListener("toggle", event => {
    if (event.newState === "closed" && workMenu?.node === menu) closeWorkMenu();
  });
  document.body.append(menu);
  workMenu = { node: menu, key: item.key, archived, readOnly: Boolean(state.data?.readOnly), target };
  anchor.setAttribute("aria-expanded", "true");
  const bounds = anchor.getBoundingClientRect();
  menu.showPopover();
  menu.style.left = `${Math.max(8, Math.min(point?.x ?? bounds.left, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(point?.y ?? bounds.bottom, innerHeight - menu.offsetHeight - 8))}px`;
  buttons.find(button => !button.disabled)?.focus();
}
const WORK_PAGE_SIZE = 50;
let workListScope = null, workListLimit = WORK_PAGE_SIZE;
const recordCards = new WeakMap();
const recordDates = new Map();
function recordDate(value) {
  const includeYear = value.getFullYear() !== new Date().getFullYear();
  const key = `${locale()}:${includeYear}`;
  if (!recordDates.has(key)) recordDates.set(key, new Intl.DateTimeFormat(locale(), {
    ...(includeYear ? { year: "numeric" } : {}), month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }));
  return recordDates.get(key).format(value);
}
function recordStatus(text) {
  const status = $("#result-count");
  if (status.textContent !== text) status.textContent = text;
}
function currentRecordFilter() {
  return { query: $("#search").value, client: state.client, status: $("#status-filter").value,
    type: $("#work-filter").value, project: $("#project-filter").value, archived: $("#work-show-archived").checked };
}
function currentRecordPage() {
  const page = state.data?.recordPage;
  return state.view === "tasks" && state.workHistory && page
    && JSON.stringify(page.filter) === JSON.stringify(currentRecordFilter()) ? page : null;
}
function recordPageQuery(filter, { offset = 0, limit = 50, version } = {}) {
  const values = { recordQuery: filter.query, recordClient: filter.client, recordStatus: filter.status,
    recordType: filter.type, recordProject: filter.project, recordArchived: filter.archived,
    recordOffset: offset, recordLimit: limit, ...(version ? { recordVersion: version } : {}) };
  return Object.entries(values).map(([key, value]) => `&${key}=${encodeURIComponent(value)}`).join("");
}
async function loadMoreRecordPage() {
  const page = currentRecordPage();
  if (!page?.hasMore || state.recordPageRead) return;
  const before = state.data, firstNew = page.groups.length, controller = new AbortController();
  state.recordPageRead = controller; renderList();
  try {
    const next = await request("/api/snapshot?scope=all&includeTerminals=false&includeTaskText=records&taskRange=all&includeExecutionObservations=active"
      + recordPageQuery(page.filter, { offset: firstNew, limit: WORK_PAGE_SIZE, version: page.version }), { signal: controller.signal });
    if (controller.signal.aborted || state.data !== before || currentRecordPage() !== page) return;
    const merged = appendRecordPage(before, next);
    if (!merged) { await refresh({ reuseWindowLists: true }); return; }
    state.data = merged;
    state.workReadLimit = merged.recordPage.groups.length;
    workListLimit = Math.max(workListLimit, firstNew + WORK_PAGE_SIZE);
    renderList();
    $("#items").children[firstNew]?.querySelector(".item")?.focus({ preventScroll: true });
  } catch (failure) {
    if (controller.signal.aborted || state.data !== before) return;
    if (failure.code === "record_page_changed") await refresh({ reuseWindowLists: true });
    else error(connectionError);
  } finally {
    if (state.recordPageRead === controller) { state.recordPageRead = null; renderList(); }
  }
}
function visibleWorkRows(filtered) {
  const scope = JSON.stringify([state.client, $("#search").value, $("#status-filter").value,
    $("#work-filter").value, $("#project-filter").value, $("#work-show-archived").checked, sortMode(panel.state, "work")]);
  if (scope !== workListScope) {
    workListScope = scope;
    workListLimit = WORK_PAGE_SIZE;
  }
  // Background updates may move a focused row or an open menu down the list.
  const retainedKey = document.activeElement?.closest(".item-row")?.dataset.rowKey || workMenu?.key || state.detailReturn?.key;
  const retainedIndex = retainedKey ? filtered.findIndex(item => item.key === retainedKey) : -1;
  if (retainedIndex >= workListLimit) workListLimit = Math.ceil((retainedIndex + 1) / WORK_PAGE_SIZE) * WORK_PAGE_SIZE;
  return filtered.slice(0, workListLimit);
}
$("#work-more").addEventListener("click", async () => {
  if (currentRecordPage()) return loadMoreRecordPage();
  const firstNew = workListLimit;
  workListLimit += WORK_PAGE_SIZE;
  if (state.data?.recentHasMore && filteredRows().length <= firstNew) {
    state.workReadLimit = Math.min(2000, (state.workReadLimit ?? WORK_PAGE_SIZE) + WORK_PAGE_SIZE);
    await refresh({ reuseWindowLists: true });
  }
  renderList();
  $("#items").children[firstNew]?.querySelector(".item")?.focus({ preventScroll: true });
});
function renderList() {
  const ordered = state.data ? rows() : [];
  renderHome({ ordered });
  const page = currentRecordPage();
  const changingRange = state.workHistory ? !page : Boolean(state.data?.recordPage);
  const matching = state.view === "tasks" && state.data && !changingRange && (state.data.recordsIncluded || state.data.packetsIncluded !== false) ? matchingWorkRows(ordered) : [];
  renderWorkCounts(matching, ordered);
  workDeletion.renderPending($("#work-delete-pending"), state.view !== "tasks" ? [] : state.data?.pendingWorkDeletions ?? []);
  if (state.view !== "tasks" || state.dragKey) return;
  const history = $("#work-load-history"), historyLabel = t(state.workHistory ? "Recent records" : "Search older records");
  if (history.textContent !== historyLabel) history.textContent = historyLabel;
  if (changingRange || !state.data || !state.data.recordsIncluded && state.data.packetsIncluded === false) {
    const message = t(state.connectionFailed ? "Unable to load task records. Refresh to retry."
      : state.workHistory ? "Searching older records…" : "Loading task records…");
    recordStatus(message);
    $("#work-more").hidden = true;
    const list = $("#items");
    if (list.children[0]?.className !== "empty" || list.children[0].textContent !== message)
      list.replaceChildren(element("p", "empty", message));
    return;
  }
  const focused = document.activeElement;
  const focusedRow = focused?.closest(".item-row");
  const focusedKey = focusedRow?.dataset.rowKey;
  const focusedSelector = focused?.matches(".row-handle") ? ".row-handle" : focused?.matches(".item") ? ".item" :
    focused?.closest(".item-actions") ? `.item-actions button:nth-child(${[...focused.parentElement.children].indexOf(focused) + 1})` : null;
  const filtered = filteredRows($("#status-filter").value, matching);
  if (workMenu) {
    const item = filtered.find(entry => entry.key === workMenu.key);
    if (!item || isArchived(panel.state, "work", workMenu.key) !== workMenu.archived
      || Boolean(state.data?.readOnly) !== workMenu.readOnly || panel.isBusy("work")) closeWorkMenu(true);
    else if (workMenu.target) workMenu.target.item = item;
  }
  // A row that a filter or an archive has removed loses its highlight, but an
  // open overlay is never closed by a background refresh.
  if (state.selected && !state.detailOpen && !filtered.some((item) => includesSelection(item))) {
    state.selected = null;
    state.detail = null;
  }
  const resultCount = page?.total ?? filtered.length;
  recordStatus(t(resultCount === 1 ? "{count} item" : "{count} items", { count: resultCount }));
  const manual = sortMode(panel.state, "work") === "manual";
  const recentOption = $("#work-sort").querySelector('[value="recent"]');
  if (recentOption && recentOption.textContent !== t("Recent update")) {
    recentOption.dataset.i18n = "Recent update"; recentOption.textContent = t("Recent update");
  }
  $("#work-sort").value = manual ? "manual" : "recent";
  $("#work-sort").disabled = Boolean(state.data?.readOnly) || panel.isBusy("work");
  $("#reorder-hint").hidden = !manual || Boolean(state.data?.readOnly);
  const visible = visibleWorkRows(filtered);
  const visibleKeys = visible.map((item) => item.key);
  const more = $("#work-more");
  more.hidden = visible.length >= filtered.length && !state.data.recentHasMore && !page?.hasMore;
  const moreLabel = t("Show {count} more", { count: page ? Math.min(WORK_PAGE_SIZE, page.total - visible.length)
    : state.data.recentHasMore ? WORK_PAGE_SIZE : Math.min(WORK_PAGE_SIZE, filtered.length - visible.length) });
  if (more.textContent !== moreLabel) more.textContent = moreLabel;
  more.disabled = Boolean(state.recordPageRead) || state.data.recentHasMore && state.workReadLimit >= 2000 && visible.length >= filtered.length;
  const showProject = new Set(filtered.map(itemProject)).size > 1;
  const list = $("#items"), current = Array.from(list.children);
  const sameOrder = current.length === visible.length && visibleKeys.every((key, index) => current[index].dataset.rowKey === key);
  const year = new Date().getFullYear(), reorderDisabled = manual && $("#work-sort").disabled;
  const cards = visible.map((item, index) => {
    const archived = isArchived(panel.state, "work", item.key);
    const focus = item.focus || item;
    const changedAt = item.updatedAt || item.createdAt || focus.updatedAt || focus.createdAt;
    const status = focus.status === "completed" && focus.reviewDecision ? focus.reviewDecision : workStatus(item);
    const selected = includesSelection(item), attention = matchesRecordStatus(item, "attention");
    const project = showProject ? itemProject(item) : null;
    const signature = JSON.stringify([language, year, item.title, project, changedAt, status, attention, archived, selected,
      manual, reorderDisabled]);
    const previous = sameOrder && recordCards.get(current[index]);
    if (previous && previous.signature === signature) {
      previous.item = item;
      return current[index];
    }
    const record = { item, signature };
    const container = element("article", "item-row record-card" + (archived ? " archived" : ""));
    recordCards.set(container, record);
    container.dataset.rowKey = item.key;
    container.dataset.tone = attention ? "attention" : status === "in_progress" ? "running" : "idle";
    const changed = new Date(changedAt), hasDate = Boolean(changedAt) && Number.isFinite(changed.getTime());
    container.addEventListener("contextmenu", event => {
      event.preventDefault();
      openWorkMenu(record.item, workMenuTrigger(record.item.key), { x: event.clientX, y: event.clientY });
    });
    container.addEventListener("keydown", event => {
      if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
        event.preventDefault();
        openWorkMenu(record.item, workMenuTrigger(record.item.key));
      }
    });
    if (manual) container.append(rowHandle(item, visibleKeys));
    const row = element("button", "item" + (selected ? " selected" : ""));
    row.setAttribute("aria-pressed", String(selected));
    row.setAttribute("aria-label", t("Open details for {title}", { title: item.title }));
    row.title = [item.title, project, archived ? t("Archived") : null].filter(Boolean).join(" · ");
    const info = element("div", "work-row-info");
    info.append(element("h3", "item-title", item.title));
    row.append(info);
    const meta = element("div", "record-card-meta");
    if (hasDate) {
      const time = element("time", "work-row-time", recordDate(changed));
      time.dateTime = changedAt; time.title = date(changedAt); time.setAttribute("aria-label", time.title);
      meta.append(time);
    }
    if (!["completed", "approved"].includes(status)) meta.append(badge(status));
    if (meta.children.length) row.append(meta);
    row.addEventListener("click", () => openDetail(record.item, row));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      openDetail(record.item, row);
    });
    container.append(row, recordMenuTrigger(record));
    return container;
  });
  if (cards.length && cards.every((card, index) => card === current[index])) return;
  if (!filtered.length) {
    const { query, client, status, type, project } = currentRecordFilter();
    const scoped = query || client !== "all" || project || status !== "all" || type !== "all";
    const message = scoped ? (page ? "No matching items" : "No matches in recent records")
      : ordered.length ? "No visible work. Show archived to restore it." : "No items yet";
    if (current[0]?.className === "empty-list" && current[0].textContent === t(message)) return;
    list.replaceChildren(empty(message));
  } else list.replaceChildren(...cards);
  icons();
  if (focusedKey && focusedSelector && (document.activeElement !== focused || !focused.isConnected))
    $(`[data-row-key="${CSS.escape(focusedKey)}"] ${focusedSelector}`)?.focus({ preventScroll: true });
}
function recordMenuTrigger(record) {
  const actions = element("div", "item-actions");
  const more = element("button", "icon-button work-menu-trigger", "⋯");
  more.type = "button";
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", String(workMenu?.key === record.item.key));
  more.setAttribute("aria-label", t("Work actions for {title}", { title: record.item.title }));
  more.title = t("Work actions");
  more.addEventListener("click", () => workMenu?.key === record.item.key ? closeWorkMenu(true) : openWorkMenu(record.item, more));
  actions.append(more);
  return actions;
}
function rowActions(target, archived) {
  const { item } = target;
  const actions = element("div", "item-actions");
  const associatedWindow = item.entity === "packet" ? null : taskWindow(item.focus || item);
  if (associatedWindow) {
    const open = element("button", "text-action", t(associatedWindow.kind === "background" ? "Inspect CLI" : "Open CLI"));
    open.type = "button";
    open.setAttribute("aria-label", t("Open CLI for {title}", { title: item.title }));
    open.title = associatedWindow.title;
    open.disabled = Boolean(state.data?.readOnly);
    open.addEventListener("click", () => {
      const latest = taskWindow(target.item.focus || target.item);
      if (latest && latest.agentId === associatedWindow.agentId && latest.project === associatedWindow.project &&
          latest.agentType === associatedWindow.agentType && !state.data?.readOnly)
        showTaskTerminal(latest.agentId, latest.project, latest.agentType);
    });
    actions.append(open);
  }
  const details = element("button", "text-action", t("Open details"));
  details.type = "button";
  details.setAttribute("aria-label", t("Open details for {title}", { title: item.title }));
  details.addEventListener("click", () => openDetail(target.item, workMenuTrigger(target.item.key)));
  actions.append(details);
  if (!state.data?.readOnly) {
    const archive = element("button", "text-action", t(archived ? "Restore" : "Archive"));
    archive.type = "button";
    archive.setAttribute("aria-label", t(archived ? "Restore {title}" : "Archive {title}", { title: item.title }));
    archive.disabled = panel.isBusy("work");
    archive.addEventListener("click", () => archiveWork(target.item, !archived));
    actions.append(archive);
    const remove = element("button", "text-action danger-action", t("Delete permanently"));
    remove.type = "button";
    remove.setAttribute("aria-label", t("Delete work {title} permanently", { title: item.title }));
    remove.addEventListener("click", () => workDeletion.open({ project: itemProject(target.item),
      target: { kind: target.item.entity, id: target.item.id }, title: target.item.title }, workMenuTrigger(target.item.key) || remove));
    actions.append(remove);
  }
  return actions;
}
function section(container, title, text, evidence = false) {
  if (!text) return;
  if (title) container.append(element("h4", "section-label", t(title)));
  container.append(element("div", evidence ? "prose evidence" : "prose", text));
}
function expandableSection(container, title, text, evidence = false) {
  if (!text) return;
  const value = String(text);
  const lines = value.split(/\r?\n/);
  if (lines.length <= 4 && value.length <= 720) {
    section(container, title, text, evidence);
    return;
  }
  const expansionKey = `result:${state.selected}:${title}`;
  const sectionNode = element("section", "result-expand-section");
  const previewText = lines.slice(0, 4).join("\n").slice(0, 720).trimEnd();
  const preview = element("div", evidence ? "prose evidence result-preview" : "prose result-preview", `${previewText}…`);
  const wrapper = element("details", "result-expand");
  wrapper.dataset.resultExpansion = expansionKey;
  wrapper.open = Boolean(state.expanded[expansionKey]);
  preview.hidden = wrapper.open;
  const summary = element("summary");
  summary.append(element("span", "text-action", t(wrapper.open ? "Show less" : "Read full result")));
  const full = element("div", "result-full");
  full.append(element("div", evidence ? "prose evidence" : "prose", text));
  wrapper.append(summary, full);
  wrapper.addEventListener("toggle", () => {
    state.expanded[expansionKey] = wrapper.open;
    preview.hidden = wrapper.open;
    summary.querySelector(".text-action").textContent = t(wrapper.open ? "Show less" : "Read full result");
  });
  if (title) sectionNode.append(element("h4", "section-label", t(title)));
  sectionNode.append(preview, wrapper);
  container.append(sectionNode);
}
const stageLabels = {
  starting: "Starting", initialized: "Initialized", initialization: "Initialized",
  model_response: "Responding", response: "Responding", tool_use: "Using tools",
  read: "Reading", search: "Searching", edit: "Editing", command: "Running command",
  tool: "Tool operation", other: "Other operation", result: "Result received",
  verifying: "Verifying", completed: "Run finished", failed: "Run failed", interrupted: "Interrupted",
};
const stageLabel = (stage) => t(stageLabels[stage] || "Other operation");
function terminalName(execution) {
  if (!execution) return t("Execution not recorded");
  if (isGeminiWebExecutor(execution)) return t("Gemini Web");
  if (execution.agentType === "codex") return execution.runtime === "desktop" ? "Codex Desktop" : "Codex CLI";
  if (execution.agentType === "claude") return "Claude Code";
  if (execution.agentType === "antigravity") return execution.agentId?.startsWith("agy-app-") ? "agy App" : "agy CLI";
  return execution.agentId || label(execution.runtime);
}
// Drafts, handoffs and continuations are kept per project + task, never by a
// bare id that another project could reuse.
const taskRef = (item) => `${itemProject(item)}/${item.id}`;
const detailKey = (item) => rowKey(item.entity, itemProject(item), item.id);
function taskExecutor(item) {
  return recordExecutor(item, state.data);
}
function taskWindow(item) {
  return recordWindow(item, state.data, state.windows);
}
// Shows one window in the list. The scope stays when it already includes the
// window's client; otherwise it moves to that client, without saving.
async function showTaskTerminal(agentId, project, client = null) {
  const taskDialog = $("#detail-dialog"), origin = document.activeElement;
  const returning = state.detailOpen && taskDialog.open;
  let restoreParent = null;
  const parent = state.detailTrigger?.closest("dialog[open]");
  if (returning && parent && parent !== taskDialog) {
    if (parent.dataset.agentId === agentId && parent.dataset.project === project) { closeDetail(); return; }
    if (parent.id === "terminal-detail") restoreParent = cliControls.captureDetail();
    else if (parent.id === "app-connection-detail") restoreParent = appConnections.captureDetail();
    else if (parent.id === "gemini-web-detail") restoreParent = geminiWeb.captureDetail();
    else if (parent === desktopDetail?.dialog) {
      const saved = { key: desktopDetail.key, trigger: desktopDetail.trigger, scroll: desktopDetail.body.scrollTop, tab: desktopDetail.tab,
        opened: [...desktopDetail.body.querySelectorAll("details[open]")].map(item => item.dataset.section) };
      restoreParent = () => {
        const agent = desktopAgents().find(item => desktopRowKey(item) === saved.key);
        if (!agent) return;
        openDesktopDetail(agent, saved.trigger);
        desktopDetail.tab = saved.tab; desktopDetail.signature = null;
        paintDesktopDetail(agent, homeModel().rows.get(saved.key) ?? []);
        for (const item of desktopDetail.body.querySelectorAll("details")) item.open = saved.opened.includes(item.dataset.section);
        desktopDetail.body.scrollTop = saved.scroll;
      };
    }
    await new Promise(resolve => { parent.addEventListener("close", resolve, { once: true }); parent.close(); });
  }
  const before = { view: state.view, client: state.client, project: $("#project-filter").value, request: state.detailRequest };
  setView("terminals", { preserveDetail: returning });
  // Locating a window clears the filters that could hide it, without saving.
  $("#project-filter").value = "";
  const known = (state.windows ?? []).find(terminal => terminal.agentId === agentId && terminal.project === project)
    || state.data?.agents?.find(agent => agent.agentId === agentId && (agent.project || state.data.project) === project && agent.runtime !== "desktop");
  const windowClient = ["claude", "codex", "antigravity"].includes(known?.agentType) ? known.agentType : ["claude", "codex", "antigravity"].includes(client) ? client : null;
  const app = agentId?.startsWith("agy-app-");
  const gemini = isGeminiWebExecutor(known ?? { agentType: client }, agentId);
  const scope = app ? "antigravity-app" : gemini ? "gemini-web" : windowClient || state.client;
  const restore = () => {
    if (!returning || !state.detailOpen || state.detailRequest !== before.request) return;
    $("#project-filter").value = before.project;
    selectClient(before.client, false, { preserveDetail: true });
    setView(before.view, { preserveDetail: true });
    if (restoreParent) {
      taskDialog.close(); restoreParent(); openSheet(taskDialog);
    }
    (origin?.isConnected ? origin : $("#detail-close"))?.focus({ preventScroll: true });
  };
  if (scope !== state.client && !selectClient(scope, false, { preserveDetail: returning })) {
    restore();
    error("Wait for the current batch or history action to finish.");
    return;
  }
  const current = () => state.view === "terminals" && state.client === scope &&
    (!returning || state.detailOpen && state.detailRequest === before.request);
  const opened = app ? await appConnections.showAgent(project, agentId)
    : gemini ? await geminiWeb.showAgent(project, agentId, current)
    : await cliControls.showAgentTerminal(agentId, project, { client: windowClient });
  if (gemini && !current()) return;
  if (opened && returning) $(app ? "#app-connection-detail" : gemini ? "#gemini-web-detail" : "#terminal-detail").addEventListener("close", restore, { once: true });
  else if (!opened) {
    restore();
    error(gemini ? "This Gemini tab is no longer listed." : "This CLI window is no longer registered. Refresh windows or open a new CLI.");
  }
  syncGlobalSearch();
}
function terminalPickupDetails(item, executor) {
  if (isGeminiWebExecutor(executor)) return null;
  if (executor?.agentType === "antigravity" && executor.agentId?.startsWith("agy-app-")) return null;
  if (!["pending", "in_progress"].includes(item.status) || executor?.runtime !== "external") return null;
  const pickup = element("div", "terminal-pickup");
  const terminal = taskWindow(item);
  const observed = taskWindowStatus(item, terminal);
  const startingTask = terminal?.launchTaskId === item.id && ["starting", "running"].includes(terminal.observation?.state);
  pickup.append(element("p", "terminal-pickup-status", `${t(observed.label)} · ${t(observed.receipt)}`));
  if (observed.updatedAt) pickup.append(element("p", "muted", t("Last activity: {time}", { time: date(observed.updatedAt) })));
  if (observed.hint) pickup.append(element("p", "muted", t(observed.hint)));
  if (item.status !== "pending") return pickup;
  if (startingTask) pickup.append(element("p", "muted", t("Startup requested with the task. Waiting for the CLI pickup receipt.")));
  const { wrapper, body } = disclosure(`pickup:${taskRef(item)}`, "Pickup instruction");
  const input = element("textarea", "handoff-text");
  input.readOnly = true;
  input.setAttribute("aria-label", t("Pickup instruction"));
  input.value = t("CLI Link project={project}, agentId={agentId}, taskId={taskId}. Read cli_link_get_task. Check cli_link_get_handoff for prior or unclear execution. If pending and eligible, use cli_link_claim_task, work in the saved scope and report the result.", {
    project: itemProject(item), agentId: executor.agentId, taskId: item.id,
  });
  body.append(input);
  const actions = element("div", "handoff-actions");
  const copy = element("button", "text-action", t("Copy pickup instruction"));
  copy.type = "button";
  const feedback = element("span", "form-feedback");
  feedback.setAttribute("role", "status");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      feedback.textContent = t("Pickup instruction copied.");
    } catch {
      if (state.selected !== detailKey(item)) return;
      wrapper.open = true;
      input.focus();
      input.select();
      feedback.textContent = t("Select the text below to copy.");
    }
  });
  actions.append(copy, feedback);
  if (terminal?.canOpen && ["idle", "exited"].includes(terminal.observation?.state) && !terminal.requiresNewSession) {
    const start = element("button", "text-action pickup-start", t("Reopen CLI with this task"));
    start.type = "button";
    start.disabled = Boolean(state.data?.readOnly);
    const requestId = crypto.randomUUID();
    start.addEventListener("click", async () => {
      start.disabled = true;
      try {
        const result = await openTerminal(terminal.id, { project: itemProject(item), taskId: item.id,
          expectedRevision: terminal.revision, requestId });
        const confirmed = result.terminal?.id === terminal.id && result.terminal?.project === itemProject(item)
          && ["launched", "launch_requested"].includes(result.action);
        feedback.textContent = t(confirmed ? "Startup requested with the task. Waiting for the CLI pickup receipt." : "Startup was not confirmed. Refresh before trying again.");
        await refresh();
      } catch (failure) {
        feedback.textContent = t(failure.message || "Startup was not confirmed. Refresh before trying again.");
      }
    });
    actions.prepend(start);
  }
  pickup.append(actions, wrapper);
  return pickup;
}
function identity(item) {
  const reported = item.progress?.reportedModel || item.reportedModel;
  const model = reported || item.execution?.model;
  const node = element("span", "execution-identity", [terminalName(item.execution), model || (item.execution?.runtime === "cli" ? t("CLI default") : null), item.execution?.channel?.name].filter(Boolean).join(" · "));
  node.title = t(reported ? "Model reported by CLI" : item.execution?.modelSource === "channel" ? "Model from the selected channel" : model ? "Model requested for this run" : "Model identity was not recorded");
  return node;
}
function duration(progress, live = false) {
  let ms = progress?.elapsedMs || 0;
  if (live && progress?.updatedAt && !["completed", "failed", "interrupted"].includes(progress.stage))
    ms += Math.max(0, Date.now() - Date.parse(progress.updatedAt));
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function disclosure(id, title, hint) {
  const wrapper = element("details", "disclosure");
  wrapper.dataset.disclosure = id;
  wrapper.open = Boolean(state.expanded[id]);
  const heading = element("summary");
  heading.append(element("span", "", t(title)));
  if (hint) heading.append(element("span", "disclosure-hint", hint));
  const body = element("div", "disclosure-body");
  wrapper.append(heading, body);
  wrapper.addEventListener("toggle", () => { state.expanded[id] = wrapper.open; });
  return { wrapper, body };
}
function executionDetails(item) {
  const progress = item.progress;
  const interrupted = displayStatus(item) === "interrupted";
  const unconfirmed = item.status === "in_progress" && item.executionObservation?.state === "unknown";
  const { wrapper, body } = disclosure("execution", "Execution", interrupted ? t("Interrupted") : unconfirmed ? t("Execution status is unconfirmed") : progress ? stageLabel(progress.stage) : "");
  if (!progress) body.append(element("p", "muted", t("No activity recorded for this run.")));
  else {
    const stats = element("div", "execution-stats");
    for (const [name, value] of [["Elapsed", duration(progress, isRunning(item))], ["Responses", progress.assistantMessages], ["Tool calls", progress.toolCalls]]) {
      const cell = element("span");
      cell.append(element("small", "", t(name)), element("strong", name === "Elapsed" ? "live-duration" : "", value));
      stats.append(cell);
    }
    const list = element("ol", "activity-list");
    for (const event of [...(progress.events || [])].reverse()) {
      const row = element("li");
      row.append(element("time", "", new Date(event.at).toLocaleTimeString(locale())), element("span", "", stageLabel(event.category)));
      list.append(row);
    }
    body.append(stats, list);
  }
  if (item.execution?.runtime === "cli") {
    const link = element("a", "text-action", t("Open CLI output"));
    link.href = `/terminal?id=${encodeURIComponent(item.id)}&project=${encodeURIComponent(itemProject(item))}`;
    link.target = "_blank";
    link.rel = "noopener";
    body.append(link);
  }
  return wrapper;
}

const continuationMessages = {
  handoff_review_required: "Review the existing handoff before continuing.",
  execution_running: "Execution is still running. Follow its output before handing over.",
  execution_unknown: "Execution ownership needs confirmation before takeover.",
  native_executor_busy: "This CLI window is working on another task. Wait for it to finish before continuing this one.",
  task_not_continuable: "This task cannot be continued from here.",
  workflow_busy: "Another task in this workflow is running.",
  implementation_not_ready: "The implementation must finish before this review can continue.",
  review_not_current: "This review no longer matches the latest implementation result.",
  missing_execution_metadata: "Execution identity is missing for this review.",
  no_eligible_agent: "No registered executor currently meets this task's requirements.",
  task_revision_conflict: "Task changed. Refresh and try again.",
  agent_revision_conflict: "Executor details changed. Select an executor again.",
  agent_not_eligible: "The selected executor is no longer eligible. Refresh and select again.",
  attempt_budget_exhausted: "The attempt budget is exhausted. Authorize one additional attempt to continue.",
  continuation_request_conflict: "This request ID was already used for a different continuation.",
  continuation_request_limit: "The continuation record limit was reached. Create a new task.",
  instruction_request_conflict: "This request ID was already used for a different instruction.",
  instruction_limit_reached: "Instruction limit reached. Create a new task.",
  invalid_continuation_request: "Invalid continuation request",
  task_not_found: "Task not found",
  continuation_failed: "Unable to continue this task. Refresh and inspect its state.",
};
// These refusals occur in the transaction only after looking up the original request.
const confirmedContinuationRejections = new Set([
  "handoff_review_required",
  "execution_running", "execution_unknown", "native_executor_busy", "task_not_continuable", "workflow_busy",
  "implementation_not_ready", "review_not_current", "missing_execution_metadata", "no_eligible_agent",
  "task_revision_conflict", "agent_revision_conflict", "agent_not_eligible", "attempt_budget_exhausted",
  "continuation_request_conflict", "continuation_request_limit", "instruction_request_conflict", "instruction_limit_reached",
]);
function continuationDraft(ref) {
  if (!state.continuations.has(ref)) state.continuations.set(ref, {
    targetAgentId: "", expectedAgentRevision: null, body: "", allowAdditionalAttempt: false,
    contextRevision: null, request: null, pending: false, uncertain: false, feedback: null,
  });
  return state.continuations.get(ref);
}
function handoffChanged(item, packet) {
  return packet.task.revision !== item.revision || Boolean(packet.task.updatedAt && packet.task.updatedAt !== item.updatedAt);
}
function continuationBlock(item, entry) {
  if (state.data?.readOnly) return "Dashboard is read only";
  if (!entry?.packet || entry.loading || entry.error) return "Read fresh handoff context before continuing.";
  if (handoffChanged(item, entry.packet)) return "Task changed since this context was read. Refresh before using it.";
  const continuation = entry.packet.continuation;
  if (continuation?.reason === "handoff_review_required") return continuationMessages.handoff_review_required;
  if (item.executionObservation?.state === "running" && !continuation?.resumeCurrentAttempt) return continuationMessages.execution_running;
  if (item.executionObservation?.state === "unknown") return continuationMessages.execution_unknown;
  return continuation?.allowed ? null : continuationMessages[continuation?.reason] || continuationMessages.task_not_continuable;
}
function continuationAgentLabel(agent) {
  return [agent.displayName || agent.agentId, terminalName(agent), agent.channel?.name, agent.model || t(agent.runtime === "cli" ? "CLI default" : "Model identity was not recorded")]
    .filter((value, index, values) => values.indexOf(value) === index).join(" · ");
}
function continuationHint(agent, continuation) {
  if (continuation?.resumeCurrentAttempt) return "Continue in the current CLI window, keeping the saved progress.";
  if (!agent) return "Submitting queues this task for the selected executor.";
  if (agent.runtime === "desktop") return "This task will be queued for the selected Desktop agent to claim.";
  if (agent.runtime === "external") return "This task will be queued for the existing CLI window to claim. Open that window and ask it to receive the task.";
  return state.data?.coordinator.running
    ? "The running coordinator can start the selected CLI after submission."
    : "The coordinator is stopped. This task will stay queued until it resumes.";
}
function syncContinuationForm(form) {
  const ref = form.dataset.continuationTask;
  if (!state.detail || taskRef(state.detail) !== ref || state.selected !== detailKey(state.detail)) return;
  const saved = continuationDraft(ref);
  const entry = state.handoffs.get(ref);
  const blocked = continuationBlock(state.detail, entry);
  const continuation = entry?.packet?.continuation;
  const selectedAgent = continuation?.agents.find((agent) => agent.agentId === saved.targetAgentId && agent.revision === saved.expectedAgentRevision);
  // Refreshing context blocks submission while the task's local draft stays editable.
  const disabled = Boolean(state.data?.readOnly || saved.pending || saved.uncertain);
  for (const input of form.querySelectorAll("select, textarea, input")) input.disabled = disabled;
  form.querySelector("button").disabled = disabled || Boolean(blocked) || !selectedAgent || Boolean(continuation?.requiresAdditionalAttempt && !saved.allowAdditionalAttempt);
  const availability = form.querySelector(".continuation-availability");
  availability.hidden = !blocked;
  availability.textContent = blocked ? t(blocked) : "";
  form.querySelector(".continuation-hint").textContent = t(continuationHint(selectedAgent, continuation));
  const identity = form.querySelector(".continuation-identity");
  identity.hidden = !selectedAgent;
  identity.textContent = selectedAgent ? [terminalName(selectedAgent), selectedAgent.channel?.name, selectedAgent.model || t(selectedAgent.runtime === "cli" ? "CLI default" : "Model identity was not recorded")].filter(Boolean).join(" · ") : "";
}
function continuationControls(item, entry) {
  const saved = continuationDraft(taskRef(item));
  const block = element("div", "continuation-panel");
  if (saved.feedback) {
    const feedback = element("p", saved.feedback.ok ? "form-feedback" : "form-feedback form-error", t(saved.feedback.text, saved.feedback.values));
    feedback.setAttribute("role", "status");
    block.append(feedback);
  }
  if (saved.pending || saved.uncertain) {
    block.append(element("p", "muted", saved.agentLabel));
    const retry = element("button", "primary-button continuation-submit", t(saved.pending ? "Submitting..." : "Retry confirmation"));
    retry.disabled = saved.pending || state.data?.readOnly;
    retry.addEventListener("click", () => submitContinuation(item));
    block.append(retry);
    return block;
  }
  if (!["pending", "blocked", "in_progress"].includes(item.status)) return saved.feedback ? block : null;
  if (entry.packet.continuation?.reason === "handoff_review_required") return saved.feedback ? block : null;
  block.append(element("h4", "section-label", t("Continue task")));
  const continuation = entry.packet.continuation;
  if (state.data?.readOnly || !continuation?.allowed) {
    block.append(element("p", "muted", t(continuationBlock(item, entry))));
    const executor = entry.packet.execution?.recorded;
    if (!state.data?.readOnly && executor?.runtime === "external" && continuation?.reason === "execution_running") {
      const open = element("button", "text-action", t("Open window"));
      open.type = "button";
      open.addEventListener("click", () => showTaskTerminal(executor.agentId, itemProject(item), executor.agentType));
      block.append(open);
    }
    if (continuation?.pauseEvidence && !state.data?.readOnly && !entry.loading && !entry.error && !handoffChanged(item, entry.packet)) {
      const consent = element("label", "continuation-consent"), confirmed = element("input", "continuation-budget");
      confirmed.type = "checkbox";
      consent.append(confirmed, element("span", "", t("I confirmed the original window has stopped working on this task.")));
      const pause = element("button", "primary-button continuation-submit", t("Pause and keep progress"));
      pause.type = "button";
      pause.addEventListener("click", async () => {
        if (!confirmed.checked || saved.pausing || state.data?.readOnly || state.handoffs.get(taskRef(item)) !== entry
          || state.selected !== detailKey(item) || !state.detail || handoffChanged(state.detail, entry.packet)) return;
        const selection = state.detailRequest;
        saved.pausing = true;
        pause.disabled = confirmed.disabled = true;
        try {
          const result = await pauseClaim({ taskId: item.id, expectedRevision: entry.packet.task.revision,
            evidence: continuation.pauseEvidence, confirmStopped: true }, itemProject(item));
          if (result.id !== item.id || result.status !== "blocked") throw new Error();
          saved.feedback = { ok: true, text: "Paused. Choose an executor when ready." };
        } catch {
          saved.feedback = { ok: false, text: "Pause unconfirmed. Check the latest handoff." };
        } finally {
          saved.pausing = false;
          await refresh();
          if (state.selected === detailKey(item) && state.detailRequest === selection && state.detail?.id === item.id) await loadHandoff(state.detail);
        }
      });
      confirmed.disabled = Boolean(saved.pausing);
      pause.disabled = true;
      confirmed.addEventListener("change", () => { pause.disabled = !confirmed.checked || saved.pausing; });
      block.append(consent, pause);
    }
    return block;
  }
  if (saved.contextRevision !== entry.packet.task.revision) {
    saved.contextRevision = entry.packet.task.revision;
    saved.allowAdditionalAttempt = false;
  }
  if (saved.targetAgentId && !continuation.agents.some((agent) => agent.agentId === saved.targetAgentId && agent.revision === saved.expectedAgentRevision)) {
    saved.targetAgentId = "";
    saved.expectedAgentRevision = null;
    saved.allowAdditionalAttempt = false;
    block.append(element("p", "form-feedback form-error", t("Executor details changed. Select an executor again.")));
  }
  if (continuation.resumeCurrentAttempt && continuation.agents.length === 1 && !saved.targetAgentId) {
    saved.targetAgentId = continuation.agents[0].agentId;
    saved.expectedAgentRevision = continuation.agents[0].revision;
  }
  const form = element("form", "instruction-form continuation-form");
  form.dataset.continuationTask = taskRef(item);
  const agentLabel = element("label", "continuation-field");
  agentLabel.append(element("span", "", t("Next executor")));
  const select = element("select", "continuation-select");
  select.required = true;
  const placeholder = element("option", "", t("Choose an executor"));
  placeholder.value = "";
  select.append(placeholder);
  for (const agent of continuation.agents) {
    const option = element("option", "", continuationAgentLabel(agent));
    option.value = agent.agentId;
    select.append(option);
  }
  select.value = saved.targetAgentId;
  agentLabel.append(select);
  const instructionLabel = element("label", "continuation-field");
  instructionLabel.append(element("span", "", t("Additional instruction (optional)")));
  const input = element("textarea", "continuation-input");
  input.rows = 2;
  input.maxLength = 4000;
  input.placeholder = t("Continue from the saved context, with any changes described here.");
  input.value = saved.body;
  instructionLabel.append(input);
  form.append(agentLabel, element("p", "muted continuation-identity"), instructionLabel);
  let consent;
  if (continuation.requiresAdditionalAttempt) {
    const label = element("label", "continuation-consent");
    consent = element("input", "continuation-budget");
    consent.type = "checkbox";
    consent.required = true;
    consent.checked = saved.allowAdditionalAttempt;
    label.append(consent, element("span", "", t("Add one execution attempt")));
    form.append(label);
    consent.addEventListener("change", () => { saved.allowAdditionalAttempt = consent.checked; syncContinuationForm(form); });
  } else if (!continuation.resumeCurrentAttempt) form.append(element("p", "muted", t("The existing {count} remaining attempts are retained.", { count: Math.max(0, entry.packet.task.maxAttempts - entry.packet.task.attempts) })));
  const button = element("button", "primary-button continuation-submit", t(continuation.resumeCurrentAttempt ? "Continue task" : "Queue continuation"));
  button.type = "submit";
  form.append(element("p", "muted continuation-hint"), element("p", "form-feedback form-error continuation-availability"), button);
  select.addEventListener("change", () => {
    saved.targetAgentId = select.value;
    saved.expectedAgentRevision = continuation.agents.find((agent) => agent.agentId === select.value)?.revision ?? null;
    saved.allowAdditionalAttempt = false;
    if (consent) consent.checked = false;
    syncContinuationForm(form);
  });
  input.addEventListener("input", () => { saved.body = input.value; syncContinuationForm(form); });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener("submit", (event) => { event.preventDefault(); submitContinuation(item); });
  block.append(form);
  syncContinuationForm(form);
  return block;
}
async function submitContinuation(item) {
  const key = detailKey(item);
  const ref = taskRef(item);
  if (state.selected !== key || state.detail?.id !== item.id || state.data?.readOnly) return;
  const saved = continuationDraft(ref);
  if (saved.pending) return;
  if (!saved.uncertain) {
    const entry = state.handoffs.get(ref);
    const blocked = continuationBlock(state.detail, entry);
    const continuation = entry?.packet?.continuation;
    const agent = continuation?.agents.find((candidate) => candidate.agentId === saved.targetAgentId && candidate.revision === saved.expectedAgentRevision);
    if (blocked || !agent || (continuation.requiresAdditionalAttempt && !saved.allowAdditionalAttempt)) {
      paintSelectedHandoff(item);
      return;
    }
    saved.request = {
      taskId: item.id, expectedRevision: entry.packet.task.revision, requestId: crypto.randomUUID(),
      targetAgentId: agent.agentId, expectedAgentRevision: agent.revision,
      ...(saved.body.trim() ? { body: saved.body.trim() } : {}),
      allowAdditionalAttempt: continuation.requiresAdditionalAttempt && saved.allowAdditionalAttempt,
    };
    saved.agentLabel = continuationAgentLabel(agent);
  }
  const selection = state.detailRequest;
  const confirming = saved.uncertain;
  saved.pending = true;
  saved.feedback = null;
  paintSelectedHandoff(item);
  try {
    const result = await continueTask(saved.request, itemProject(item));
    if (result.task?.id !== item.id) throw new Error("Continuation response was not confirmed");
    saved.feedback = { ok: true, text: result.duplicate ? "The original request is confirmed. No duplicate budget was added."
      : result.resumedCurrentAttempt ? "Continuation requested in {agent}." : "Continuation queued for {agent}.", values: { agent: saved.agentLabel } };
    saved.targetAgentId = "";
    saved.expectedAgentRevision = null;
    saved.body = "";
    saved.allowAdditionalAttempt = false;
    saved.request = null;
    saved.uncertain = false;
    if (state.selected === key && state.detailRequest === selection) state.detail = { ...result.task, project: itemProject(item), entity: "task" };
    state.instructionNotice = { text: "Continuation confirmed for {title}.", title: item.title };
    renderInstructionNotice();
  } catch (failure) {
    const readOnly = failure.message === "Dashboard is read only";
    const rejected = confirming ? confirmedContinuationRejections.has(failure.code)
      : failure.status >= 400 && failure.status < 500 || readOnly;
    saved.uncertain = !rejected;
    saved.feedback = { ok: false, text: rejected ? continuationMessages[failure.code] || failure.message
      : readOnly ? "Dashboard is read only. The original request is kept for later confirmation."
        : failure.status === 401 || failure.status === 403 ? "Access could not be confirmed. The original request is kept; retry to refresh access."
          : "Submission is unconfirmed. Retry the same request before changing it." };
    if (rejected) {
      saved.request = null;
      saved.allowAdditionalAttempt = false;
      if (["agent_revision_conflict", "agent_not_eligible"].includes(failure.code)) {
        saved.targetAgentId = "";
        saved.expectedAgentRevision = null;
      }
    }
  } finally {
    saved.pending = false;
    paintSelectedHandoff(item);
    await refresh();
    if (state.selected === key && state.detail?.id === item.id && state.detailRequest === selection) await loadHandoff(state.detail);
  }
}

function handoffGuidance(packet) {
  const task = packet.task;
  const observed = packet.execution?.observation?.state;
  const receipt = packet.autoHandoff;
  if (task.status === "in_progress" && receipt) {
    if (receipt.reason === "external_handoff") return "Check the external handoff before continuing.";
    if (receipt.reason === "multiple_requests") return "Handoff records conflict. Check the new session.";
    if (receipt.recordedDelivery === "not_sent") return receipt.stage === "stop_source"
      ? "Handoff cancelled before sending." : "New session opened. The instruction was not sent.";
    if (receipt.recordedDelivery !== "confirmed") return "Handoff delivery is uncertain. Do not resend.";
    if (receipt.settingsAtReadback === "mismatch") return "Handoff delivered. First turn settings differ.";
    if (receipt.reason === "checkpoint_changed") return "The checkpoint changed. Review the previous handoff.";
    if (receipt.reason === "task_changed") return "The task changed. Review the previous handoff.";
    if (receipt.proof === "first_turn_queued") return "Handoff queued. First turn not yet confirmed.";
    if (receipt.firstTurnAtReadback === "failed") return "Handoff delivered. The first turn failed.";
    if (receipt.firstTurnAtReadback === "interrupted") return "Handoff delivered. The first turn was interrupted.";
    if (receipt.settingsAtReadback !== "matched") return "Handoff delivered. Check first turn settings.";
    if (receipt.firstTurnAtReadback === "completed") return "First handoff turn finished. Check the task result.";
    if (receipt.firstTurnAtReadback === "inProgress") return "First handoff turn started with matching settings.";
    return "Handoff delivered. Check the new session.";
  }
  if (packet.continuation?.reason === "handoff_review_required") return continuationMessages.handoff_review_required;
  if (observed === "running") return "Execution is still running. Follow its output before handing over.";
  if (task.status === "completed") return "This task already has a result. Reuse it; another run needs a new request.";
  if (observed === "unknown") return "Execution ownership needs confirmation before takeover.";
  if (task.attempts >= task.maxAttempts) return "The attempt budget is exhausted. Another run needs explicit authorization.";
  if (observed === "interrupted") return "The recorded processes have exited. Review the context before continuing.";
  return task.status === "pending" ? "Claim the task before continuing from its saved workspace and checkpoint." : "Inspect the result and blocking reason before resuming.";
}
function paintHandoff(body, item) {
  const entry = state.handoffs.get(taskRef(item));
  const focused = body.contains(document.activeElement) ? document.activeElement : null;
  const focusSelector = [".handoff-text", ".continuation-select", ".continuation-input", ".continuation-budget", ".continuation-submit"].find((selector) => focused?.matches(selector));
  const selection = focused?.matches("textarea") ? {
    start: focused.selectionStart, end: focused.selectionEnd,
    all: focused.selectionStart === 0 && focused.selectionEnd === focused.value.length,
    direction: focused.selectionDirection, scrollTop: focused.scrollTop,
  } : null;
  body.replaceChildren();
  if (!entry?.packet?.autoHandoff)
    body.append(element("p", "muted", t("Reading or copying this context does not start a run.")));
  const actions = element("div", "handoff-actions");
  for (const [title, copy] of [["Copy handoff", true], ["Refresh handoff", false]]) {
    const button = element("button", copy ? "primary-button" : "text-action", t(entry?.loading ? "Loading handoff..." : title));
    button.disabled = Boolean(entry?.loading);
    button.addEventListener("click", () => loadHandoff(item, copy));
    actions.append(button);
  }
  body.append(actions);
  if (entry?.feedback) {
    const feedback = element("p", entry.error ? "form-feedback form-error" : "form-feedback", t(entry.feedback, { title: item.title }));
    feedback.setAttribute("role", "status");
    body.append(feedback);
  }
  if (!entry?.packet) return;
  const packet = entry.packet;
  body.append(element("p", "muted", t("Read at {time}", { time: date(entry.fetchedAt) })));
  if (handoffChanged(item, packet))
    body.append(element("p", "form-feedback form-error", t("Task changed since this context was read. Refresh before using it.")));
  else if (!entry.loading && !entry.error)
    body.append(element("p", "prose handoff-guidance", t(handoffGuidance(packet))));
  if (packet.truncatedPaths?.length || packet.requiresFullTaskBeforeAction && !packet.autoHandoff)
    body.append(element("p", "form-feedback form-error", t("Some context was shortened. The next agent must read the full task before acting.")));
  section(body, "Current blocking reason", packet.task.blockedReason);
  if (packet.checkpoint) {
    section(body, "Checkpoint", packet.checkpoint.summary);
    section(body, "NEXT ACTION", packet.checkpoint.nextAction);
    body.append(element("p", "muted", t("Checkpoint from run {attempt}. Current files may have changed.", { attempt: packet.checkpoint.attempt })));
    if (packet.checkpoint.execution) body.append(identity(packet.checkpoint));
  } else body.append(element("p", "muted", t("No checkpoint was saved for this task.")));
  const continuation = continuationControls(item, entry);
  if (continuation) body.append(continuation);
  const preview = element("details", "handoff-preview");
  preview.open = Boolean(entry.previewOpen);
  preview.append(element("summary", "text-action", t("Preview context")));
  const text = element("textarea", "handoff-text");
  text.rows = 10;
  text.readOnly = true;
  text.setAttribute("aria-label", t("Handoff context"));
  text.value = entry.text;
  preview.append(text);
  preview.addEventListener("toggle", () => { entry.previewOpen = preview.open; });
  body.append(preview);
  const nextFocus = focusSelector ? body.querySelector(focusSelector) : null;
  if (nextFocus && !nextFocus.disabled) {
    nextFocus.focus({ preventScroll: true });
    if (selection && nextFocus.matches("textarea")) {
      nextFocus.setSelectionRange(selection.start, selection.all ? nextFocus.value.length : selection.end, selection.direction);
      nextFocus.scrollTop = selection.scrollTop;
    }
  }
}
function paintSelectedHandoff(item) {
  const ref = typeof item === "string" ? item : item && taskRef(item);
  const body = $("[data-handoff-task]");
  if (body?.dataset.handoffTask === ref && state.detail && taskRef(state.detail) === ref) paintHandoff(body, state.detail);
}
async function loadHandoff(item, copy = false) {
  const ref = taskRef(item);
  const key = detailKey(item);
  if (state.handoffs.get(ref)?.loading) return;
  const selection = state.detailRequest;
  const entry = { ...state.handoffs.get(ref), loading: true, feedback: null, error: false };
  state.handoffs.set(ref, entry);
  paintSelectedHandoff(ref);
  try {
    entry.packet = await readHandoff(item.id, itemProject(item));
    entry.text = JSON.stringify(entry.packet, null, 2);
    entry.fetchedAt = new Date().toISOString();
    if (state.selected === key && state.detailRequest === selection && handoffChanged(state.detail, entry.packet)) {
      const current = await readTask(item.id, itemProject(item));
      if (state.selected === key && state.detailRequest === selection) state.detail = { ...current, project: itemProject(item), entity: "task" };
    }
    if (copy && state.selected === key && state.detailRequest === selection && !handoffChanged(state.detail, entry.packet)) {
      try {
        await navigator.clipboard.writeText(entry.text);
        entry.feedback = "Handoff copied for {title}.";
      } catch {
        entry.previewOpen = true;
        entry.feedback = "Select the text below to copy.";
      }
    }
  } catch (error) {
    entry.feedback = error.code === "task_revision_conflict" ? "Task changed. Refresh and try again." : "Unable to load handoff. Refresh to try again.";
    entry.error = true;
  } finally {
    entry.loading = false;
    paintSelectedHandoff(ref);
  }
}
function handoffDetails(item) {
  const { wrapper, body } = disclosure("handoff", "Handoff");
  body.dataset.handoffTask = taskRef(item);
  wrapper.querySelector("summary").addEventListener("click", () => {
    if (!wrapper.open) loadHandoff(item);
  });
  paintHandoff(body, item);
  return wrapper;
}
async function submitInstruction(item) {
  const ref = taskRef(item);
  const text = (state.drafts.get(ref) || "").trim();
  if (!text || state.submitting.has(ref)) return;
  const input = submission(state.submissions.get(ref), text);
  state.submissions.set(ref, input);
  state.submitting.add(ref);
  state.instructionFeedback.delete(ref);
  renderDetail(true);
  try {
    await addInstruction({ taskId: item.id, expectedRevision: item.revision, ...input }, itemProject(item));
    state.drafts.delete(ref);
    state.submissions.delete(ref);
    state.instructionFeedback.set(ref, { text: "Instruction saved. Delivery status appears below.", ok: true });
    state.instructionNotice = { title: item.title };
    renderInstructionNotice();
  } catch (failure) {
    state.instructionFeedback.set(ref, { text: failure.status || failure.message === "Dashboard is read only" ? failure.message : "Unable to submit. Your draft is kept; retry to check the same request.", ok: false });
  } finally {
    state.submitting.delete(ref);
    await refresh();
    if (state.selected === detailKey(item) && state.detail?.id === item.id) renderDetail(true);
  }
}
function instructionDetails(item) {
  const ref = taskRef(item);
  const deliveryPaused = item.status === "blocked" && item.queuedInstructions > 0;
  const hint = item.queuedInstructions ? [t("{count} queued", { count: item.queuedInstructions }), deliveryPaused ? t("Delivery paused") : null].filter(Boolean).join(" · ") : "";
  const { wrapper, body } = disclosure("instructions", "Add instruction", hint);
  if (state.data?.readOnly || item.status === "cancelled") {
    body.append(element("p", "muted", t(state.data?.readOnly ? "Dashboard is read only" : "Cancelled tasks cannot receive instructions.")));
    return wrapper;
  }
  const executor = taskExecutor(item);
  const external = executor?.runtime === "external";
  const desktop = executor?.runtime === "desktop";
  const inProgress = item.status === "in_progress";
  const followUp = ["completed", "blocked"].includes(item.status);
  body.append(element("p", "muted instruction-help", t(displayStatus(item) === "interrupted"
    ? "Execution has stopped. Read the handoff before resuming."
    : deliveryPaused
    ? "Task is blocked. Saved instructions stay queued until the task is resumed."
    : inProgress
    ? "Your instruction stays queued until the executor confirms receipt."
    : isGeminiWebExecutor(executor) ? "Your instruction will be included when this task is next claimed."
    : external ? (followUp ? "Submitting saves a follow-up for this CLI window to claim." : "Your instruction stays queued until this CLI window next claims the task.")
    : desktop ? (followUp ? "Submitting saves a follow-up for the selected Desktop client to claim." : "Your instruction stays queued until the selected Desktop client next claims the task.")
    : followUp ? "Submitting starts one follow-up run when the coordinator is available."
      : "Your instruction will be included when this task is next claimed.")));
  if (!state.data?.coordinator.running && !["external", "desktop"].includes(executor?.runtime))
    body.append(element("p", "muted", t("Coordinator is stopped. Instructions stay queued until it resumes.")));
  const form = element("form", "instruction-form");
  const input = element("textarea", "instruction-input");
  input.rows = 3;
  input.maxLength = 4000;
  input.setAttribute("aria-label", t("Instruction"));
  input.placeholder = t("Describe the next change, review focus, or missing information.");
  input.value = state.drafts.get(ref) || "";
  const button = element("button", "primary-button", t(state.submitting.has(ref) ? "Submitting..." : inProgress ? "Queue instruction" : followUp ? (external || desktop ? "Queue follow-up" : "Run follow-up") : "Save instruction"));
  button.type = "submit";
  button.disabled = state.submitting.has(ref) || !input.value.trim();
  input.disabled = state.submitting.has(ref);
  input.addEventListener("input", () => {
    state.drafts.set(ref, input.value);
    button.disabled = !input.value.trim();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); form.requestSubmit(); }
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitInstruction(state.detail?.id === item.id ? state.detail : item);
  });
  form.append(input, button);
  body.append(form);
  const feedback = state.instructionFeedback.get(ref);
  if (feedback) {
    const status = element("p", feedback.ok ? "form-feedback" : "form-feedback form-error", t(feedback.text));
    status.setAttribute("role", "status");
    body.append(status);
  }
  for (const instruction of [...(item.instructions || [])].slice(-6).reverse()) {
    const row = element("div", "instruction-entry");
    row.append(badge(instruction.status), element("time", "", date(instruction.createdAt)), element("p", "prose", instruction.body));
    if (instruction.receivedAt) row.append(element("small", "muted", t("Received by {agent}, run {attempt}", { agent: instruction.receivedBy, attempt: instruction.receivedAttempt })));
    body.append(row);
  }
  return wrapper;
}
// Use recorded events only: an updatedAt or current status is not a past
// completion time. Reading a timeline must not fetch all historical reports.
function taskProcessEvents(item) {
  if (item.entity !== "task") return [];
  const events = [];
  const starts = new Set();
  const add = (kind, at, value = null) => {
    const timestamp = typeof at === "string" ? Date.parse(at) : NaN;
    if (!Number.isFinite(timestamp) && kind !== "result") return;
    events.push({ kind, at: Number.isFinite(timestamp) ? at : null, timestamp, value });
  };
  const start = execution => {
    if (!execution?.startedAt) return;
    const key = execution.startedAt;
    if (starts.has(key)) return;
    starts.add(key);
    add("start", execution.startedAt, execution);
  };
  add("created", item.createdAt);
  const histories = item.resultHistory?.length ? item.resultHistory
    : (item.reviewAttempts || []).map(entry => ({ ...entry, reviewDecision: entry.decision }));
  for (const entry of histories) {
    start(entry.execution);
    add("result", entry.createdAt, entry);
  }
  const latestReport = item.related?.reports?.find(report => report.id === item.lastPacketId
    && (!report.taskId || report.taskId === item.id)
    && (!report.project || !item.project || report.project === item.project));
  if (latestReport && !histories.some(entry => entry.packetId === latestReport.id))
    add("result", latestReport.createdAt, { ...latestReport, packetId: latestReport.id });
  start(item.checkpoint?.execution);
  start(item.execution);
  if (item.checkpoint) add("checkpoint", item.checkpoint.at, item.checkpoint);
  return events.sort((a, b) => (Number.isFinite(a.timestamp) ? a.timestamp : Infinity)
    - (Number.isFinite(b.timestamp) ? b.timestamp : Infinity));
}
function taskProcessTimeline(item) {
  const events = taskProcessEvents(item);
  if (!events.length) return null;
  const list = element("ol", "record-process");
  for (const event of events) {
    const row = element("li", "record-event" + (event.at ? "" : " record-event-undated"));
    const expandable = event.kind === "result" || event.kind === "checkpoint";
    const content = element(expandable ? "details" : "div", "record-event-content");
    const label = event.kind === "created" ? t("Task created") : event.kind === "start"
      ? t(event.value.attempt > 1 ? "Execution {attempt} started" : "Execution started", { attempt: event.value.attempt })
      : event.kind === "checkpoint" ? t("Checkpoint saved") : t(item.kind === "review" ? "Review recorded" : "Result recorded");
    const heading = element(expandable ? "summary" : "div", "record-event-heading");
    heading.append(element("span", "record-event-label", label));
    const time = element("time", "record-event-time", event.at ? date(event.at) : t("Time not recorded"));
    if (event.at) time.dateTime = event.at;
    heading.append(time);
    content.append(heading);
    if (expandable) {
      const expansionKey = `process:${event.kind}:${event.value.packetId || event.at || list.children.length}:${event.value.attempt ?? ""}`;
      content.dataset.resultExpansion = expansionKey;
      content.open = Boolean(state.expanded[expansionKey]);
      if (event.value.reviewDecision) content.append(badge(event.value.reviewDecision));
      section(content, null, event.value.summary);
      section(content, "NEXT ACTION", event.kind === "checkpoint" && event.value.nextAction);
      section(content, "VERIFICATION", event.value.verification, true);
      if (event.value.execution) content.append(identity(event.value));
    }
    row.append(content);
    list.append(row);
  }
  return list;
}
function historyDetails(item) {
  const { wrapper, body } = disclosure("history", "Task information");
  section(body, "TASK", item.goal);
  const facts = element("dl", "facts");
  for (const [key, value] of [
    ["ID", item.id], ["Created", date(item.createdAt)], ["Reviewed", item.reviewedAt && date(item.reviewedAt)],
    ["Terminal", item.execution && terminalName(item.execution)], ["Configured model", item.execution?.model],
    ["Reported model", item.progress?.reportedModel || item.reportedModel], ["Source", item.sourceMethod], ["Revision", item.revision],
    ["Attempts", item.attempts == null ? null : `${item.attempts} / ${item.maxAttempts}`],
    ["Base commit", item.baseCommit], ["Candidate", item.candidateCommit], ["Snapshot", item.workspaceSnapshot],
    ["Worker PID", item.run?.workerPid], ["Started", item.execution?.startedAt && date(item.execution.startedAt)],
  ]) if (value != null) facts.append(element("dt", "", t(key)), element("dd", "", String(value)));
  body.append(facts);
  // A related task always belongs to the same project as the task that names it.
  const project = itemProject(item);
  for (const id of [item.parentTaskId, item.reviewTaskId].filter(Boolean)) {
    const related = state.data?.tasks.find((task) => task.id === id && (task.project || project) === project);
    if (!related) continue;
    const button = element("button", "text-action", `${t("Open related task")}: ${related.title}`);
    button.dataset.detailTarget = rowKey("task", project, id);
    button.addEventListener("click", () => openWorkItem(project, id, button));
    body.append(button);
  }
  return wrapper;
}
function workGroup(item) {
  if (item.entity !== "task") return null;
  const key = detailKey(item);
  return rows().find((candidate) => candidate.entity === "task" && includesSelection(candidate, key)) || null;
}
function workStageDetails(item) {
  const group = workGroup(item);
  const members = item.related?.members?.map(value => ({ ...value, entity: "task", key: rowKey("task", itemProject(value), value.id) })) ?? group?.members ?? [];
  const reports = item.related?.reports?.map(value => ({ ...value, entity: "packet", key: rowKey("packet", itemProject(value), value.id) })) ?? group?.reports ?? [];
  const historyAvailable = item.related?.historyIncluded === false;
  if (members.length < 2 && !reports.length && !item.related) return null;
  const { wrapper, body } = disclosure("stages", members.length > 1 ? "Work stages" : "Related reports",
    reports.length ? String(reports.length) : undefined);
  if (members.length > 1) {
    for (const member of members) {
      const row = element("div", "stage-entry");
      const open = element("button", "text-action", member.title);
      open.type = "button";
      open.dataset.detailTarget = detailKey(member);
      open.addEventListener("click", () => openDetail(member, open));
      row.append(badge(member.reviewDecision || displayStatus(member)), open, identity(member));
      body.append(row);
    }
  }
  if (reports.length) {
    body.append(element("h4", "section-label", t("Related reports")));
    for (const report of reports) {
      const row = element("div", "related-report");
      const open = element("button", "text-action", report.title || t("Full report"));
      open.type = "button";
      open.dataset.detailTarget = detailKey(report);
      open.addEventListener("click", () => openDetail(report, open));
      row.append(badge(report.kind), open, element("time", "muted", date(report.createdAt)));
      body.append(row);
    }
  }
  if (historyAvailable) {
    const load = element("button", "text-action", t("Earlier reports"));
    load.type = "button";
    load.addEventListener("click", async () => {
      const sequence = state.detailRequest;
      load.disabled = true; load.textContent = t("Loading earlier reports…");
      try {
        const selected = await readTask(item.id, itemProject(item), { includeRelatedReports: true });
        if (sequence !== state.detailRequest || !state.detailOpen || detailKey(state.detail) !== detailKey(item)) return;
        if (selected.revision < state.detail.revision) throw new Error("Task changed while reading earlier reports");
        state.detail = { ...selected, entity: "task", project: itemProject(item) }; renderDetail(true);
      } catch {
        if (load.isConnected) { load.disabled = false; load.textContent = t("Unable to load earlier reports. Retry."); }
      }
    });
    body.append(load);
  } else if (!reports.length && item.related?.historyIncluded) body.append(element("p", "muted", t("No related reports")));
  return wrapper;
}
function resultHeading(item) {
  if (item.entity === "packet") return "REPORT";
  const previous = item.resultHistory?.at(-1);
  return item.summary && previous?.superseded && previous.summary === item.summary
    && (!item.lastPacketId || item.lastPacketId === previous.packetId) ? "Previous run" : "RESULT";
}
function renderDetail(force = false) {
  const detail = $("#detail");
  for (const wrapper of detail.querySelectorAll("[data-result-expansion]"))
    state.expanded[wrapper.dataset.resultExpansion] = wrapper.open;
  const item = state.detail;
  const key = item ? detailKey(item) : "";
  recordDetailSheet.paintPin();
  $("#detail-back").hidden = !state.detailTrail.length && !state.detailTrigger?.closest("dialog[open]");
  if (!force && detail.dataset.itemKey === key && document.activeElement?.matches(".instruction-input, .handoff-text, .continuation-select, .continuation-input, .continuation-budget")) {
    const form = detail.querySelector(".continuation-form");
    if (form) syncContinuationForm(form);
    return;
  }
  detail.dataset.itemKey = key;
  const scrollTop = detail.scrollTop;
  const documentTitle = element("h2", "record-document-title", item ? item.title : t(state.detailLoading ? "Loading report" : "Details"));
  documentTitle.id = "detail-dialog-title";
  if (!item) {
    detail.replaceChildren(
      documentTitle,
      empty(
        state.detailLoading ? "Loading report" : "No item selected",
        state.detailLoading ? "loader-circle" : "panel-right",
        "empty-detail",
      ),
    );
    icons();
    return;
  }
  const top = element("div", "detail-top");
  top.append(element("time", "detail-time", date(item.updatedAt || item.createdAt)), badge(item.reviewDecision || displayStatus(item) || item.kind));
  const documentHead = element("header", "record-document-head");
  documentHead.append(top, documentTitle);
  const processActions = element("div", "detail-actions");
  if (item.entity === "task" && !state.data?.readOnly && item.status !== "cancelled") {
    const add = element("button", "text-action", t("Add instruction"));
    add.addEventListener("click", () => {
      state.expanded.instructions = true;
      state.expanded.trace = true;
      renderDetail(true);
      detail.querySelector(".instruction-input")?.focus({ preventScroll: false });
    });
    processActions.append(add);
  }
  const executor = item.entity === "task" ? taskExecutor(item) : null;
  if (executor?.runtime === "external" && executor.agentId && !taskWindow(item)) {
    const terminal = element("button", "text-action", t(isGeminiWebExecutor(executor) ? "Show Gemini tab" : "Show terminal"));
    terminal.type = "button";
    terminal.addEventListener("click", () => showTaskTerminal(executor.agentId, itemProject(item), executor.agentType));
    processActions.append(terminal);
  }
  processActions.append(
    action("Download report", "download", () => {
      const blob = new Blob([JSON.stringify(item, null, 2) + "\n"], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const link = element("a");
      link.href = url;
      link.download = `${item.id}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }),
  );
  const meta = element("div", "detail-meta");
  const associatedWindow = taskWindow(item);
  if (associatedWindow) {
    const link = element("button", "text-action task-window-link", t("Associated window: {title}", { title: associatedWindow.title }));
    link.type = "button";
    link.addEventListener("click", () => showTaskTerminal(associatedWindow.agentId, itemProject(item), associatedWindow.agentType));
    meta.append(link);
  }
  const content = element("div", "result-content");
  const summary = element("section", "record-summary");
  const heading = resultHeading(item);
  expandableSection(
    summary,
    heading === "RESULT" ? null : heading,
    (item.entity === "packet" ? item.body || item.summary : item.summary || item.body) || t("No result recorded yet."),
  );
  content.append(summary);
  if (item.nextAction && item.nextAction !== item.summary) {
    const next = element("section", "record-next");
    expandableSection(next, "NEXT ACTION", item.nextAction);
    content.append(next);
  }
  const latestReport = item.entity === "task" && item.related?.reports?.find(report => report.id === item.lastPacketId);
  if (latestReport) {
    const report = { ...latestReport, entity: "packet", project: itemProject(item) };
    const open = element("button", "text-action delivery-report-link", t("Full report"));
    open.type = "button"; open.dataset.detailTarget = detailKey(report);
    open.addEventListener("click", () => openDetail(report, open));
    content.append(open);
  }
  const review = disclosure("review", "Code & verification");
  if (item.cwd || item.candidateCommit || item.baseCommit) {
    const references = element("section", "result-references");
    references.append(element("h4", "section-label", t("Code location")));
    for (const [label, value] of [["Directory", item.cwd], ["Candidate", item.candidateCommit], ["Base commit", item.baseCommit]]) {
      if (!value) continue;
      const row = element("div", "result-reference");
      const code = element("code", "", value); code.title = t(label) + ": " + value;
      const feedback = element("div", "form-feedback"); feedback.hidden = true; feedback.setAttribute("role", "status");
      const copy = action("Copy reference", "copy", () => copyIdentifier(String(value), feedback,
        key => t(key === "Window ID copied." ? "Copied." : key)));
      row.append(element("span", "muted", t(label)), code, copy); references.append(row, feedback);
    }
    review.body.append(references);
  }
  if (!item.summary && item.resultHistory?.length) {
    const previous = element("details", "previous-result");
    previous.append(element("summary", "", t("Previous run")), element("div", "prose", item.resultHistory.at(-1).summary));
    content.append(previous);
  }
  const evidence = item.verification;
  if (evidence || ["completed", "awaiting_review"].includes(item.status) || item.reviewDecision) {
    section(review.body, "Verification", evidence || t("No verification recorded yet."), true);
  }
  if (review.body.childElementCount) content.append(review.wrapper);
  const trace = disclosure("trace", "Process & receipts");
  const process = taskProcessTimeline(item);
  if (process) trace.body.append(process);
  trace.body.append(meta, identity(item), processActions);
  if (item.entity === "task") {
    const pickup = terminalPickupDetails(item, executor);
    if (pickup) trace.body.append(pickup);
    const stages = workStageDetails(item);
    if (stages) trace.body.append(stages);
    trace.body.append(handoffDetails(item), executionDetails(item));
  }
  trace.body.append(historyDetails(item));
  if (item.entity === "task") trace.body.append(instructionDetails(item));
  content.append(trace.wrapper);
  // Read a record as a document; the shared toolbar carries navigation only.
  detail.replaceChildren(documentHead, content);
  detail.scrollTop = scrollTop;
  icons();
}
// Selecting a row only highlights it; the detail overlay opens on demand.
function selectRow(item) {
  state.selected = item.key;
  // Keep the clicked node in place so the browser can dispatch its second click.
  for (const container of $("#items").children) {
    const selected = container.dataset.rowKey === item.key;
    const row = container.querySelector(".item");
    row?.classList.toggle("selected", selected);
    row?.setAttribute("aria-pressed", String(selected));
  }
}
// Reading a record keeps its position in the update-time journal.
async function openDetail(item, trigger) {
  const dialog = $("#detail-dialog");
  const child = trigger?.closest("dialog[open]");
  let fromWindow = false;
  if (dialog.open && child && child !== dialog && state.detailTrigger?.closest("dialog[open]") !== child) {
    await new Promise(resolve => { child.addEventListener("close", resolve, { once: true }); child.close(); });
    if (state.detail?.id === item.id && itemProject(state.detail) === itemProject(item)) return;
    fromWindow = true;
  }
  const nested = dialog.open && state.detail && (child === dialog || fromWindow);
  if (nested) {
    if (detailKey(state.detail) === detailKey(item)) return;
    const previous = state.detailTrail.findIndex(entry => detailKey(entry.item) === detailKey(item));
    if (previous >= 0) {
      const entry = state.detailTrail[previous]; state.detailTrail.splice(previous);
      await restoreTaskDetail(entry); return;
    }
    const expanded = { ...state.expanded };
    for (const section of $("#detail").querySelectorAll("[data-result-expansion]")) expanded[section.dataset.resultExpansion] = section.open;
    state.detailTrail.push({ item: state.detail, expanded, scrollTop: $("#detail").scrollTop, focus: trigger?.dataset.detailTarget });
  } else {
    state.detailTrail = [];
    if (trigger) state.detailTrigger = trigger;
    else if (!state.detailOpen) state.detailTrigger = document.activeElement;
  }
  const origin = state.detailTrigger?.closest(".item-row");
  if (origin) state.detailReturn = { key: origin.dataset.rowKey,
    selector: state.detailTrigger.matches(".item") ? ".item" : ".item-actions button" };
  state.detailOpen = true;
  if (!dialog.open) recordDetailSheet.open({ keepParent: Boolean(child && child !== dialog) });
  const selection = select(item);
  await selection;
}
async function restoreTaskDetail(entry) {
  const request = state.detailRequest + 1;
  await select(entry.item, entry);
  if (!state.detailOpen || request !== state.detailRequest) return;
  $("#detail").scrollTop = entry.scrollTop;
  const focus = entry.focus && $("#detail").querySelector(`[data-detail-target="${CSS.escape(entry.focus)}"]`);
  (focus || $("#detail-close")).focus({ preventScroll: true });
}
function backDetail() {
  const entry = state.detailTrail.pop();
  if (entry) return restoreTaskDetail(entry);
  closeDetail();
}
function closeDetail({ restoreFocus = true } = {}) {
  const dialog = $("#detail-dialog");
  state.detailTrail = [];
  state.detailOpen = false;
  state.selected = null;
  state.detail = null;
  state.detailLoading = false;
  state.detailRequest++;
  if (dialog.open) dialog.close();
  const trigger = state.detailTrigger;
  const returnTo = state.detailReturn;
  state.detailTrigger = null;
  state.detailReturn = null;
  renderList();
  renderDetail(true);
  const target = trigger?.isConnected ? trigger : returnTo ? $(`[data-row-key="${CSS.escape(returnTo.key)}"] ${returnTo.selector}`) : null;
  if (restoreFocus) target?.focus({ preventScroll: true });
}
// Opening a task from a window row or a related link shows the same overlay
// over the windows page, so closing it returns to that row. Elsewhere it
// switches to the work list and finds the row that owns it.
async function openWorkItem(project, taskId, trigger, focus = null) {
  const home = state.view === "terminals";
  const key = rowKey("task", project || state.data?.project || "", taskId);
  const group = rows().find((candidate) => candidate.entity === "task" && includesSelection(candidate, key));
  if (!home) {
    if (state.view !== "tasks") setView("tasks");
    if (group) revealWorkTarget(group);
    if (group && isArchived(panel.state, "work", group.key)) $("#work-show-archived").checked = true;
  }
  await openDetail(group?.members?.find((member) => member.key === key) || group || { id: taskId, project, entity: "task", key }, trigger);
  await focusDetail(project || state.data?.project || "", taskId, focus);
}
function revealWorkTarget(item) {
  if (!filteredRows().some(row => row.key === item.key)) {
    $("#search").value = "";
    $("#status-filter").value = "all";
    $("#work-filter").value = "all";
    $("#project-filter").value = "";
    $("#work-show-archived").checked = isArchived(panel.state, "work", item.key);
    syncGlobalSearch();
  }
  const filtered = filteredRows();
  visibleWorkRows(filtered);
  const index = filtered.findIndex(row => row.key === item.key);
  if (index >= workListLimit) workListLimit = Math.ceil((index + 1) / WORK_PAGE_SIZE) * WORK_PAGE_SIZE;
  renderList();
}
async function select(item, { expanded = {} } = {}) {
  state.selected = item.key || detailKey(item);
  state.detail = null;
  state.detailLoading = true;
  $("#detail").replaceChildren();
  state.expanded = { ...expanded };
  const sequence = ++state.detailRequest;
  state.detailReadError = null;
  renderList();
  renderDetail();
  const project = itemProject(item);
  try {
    const selected = item.entity === "packet" ? await readPacket(item.id, project) : await readTask(item.id, project, { includeRelatedReports: "linked" });
    if (sequence !== state.detailRequest) return;
    state.detail = { ...selected, project: selected.project || project, entity: item.entity };
  } catch {
    if (sequence !== state.detailRequest) return;
    state.detail = null;
    state.detailReadError = sequence;
    error(connectionError);
  }
  state.detailLoading = false;
  renderDetail();
}
let launchEndTimer = null;
let launchProgress = 0;
function updateLaunchProgress(value) {
  const scene = document.getElementById("launch-scene");
  if (!scene || value <= launchProgress) return;
  launchProgress = Math.min(1, value);
  scene.setAttribute("aria-valuenow", String(Math.round(launchProgress * 100)));
}
function finishLaunchScene({ failed = false } = {}) {
  const root = document.documentElement;
  const scene = document.getElementById("launch-scene");
  if (!scene && root.dataset.initialView === "ready") return;
  root.dataset.initialView = "ready";
  if (scene && !failed && root.dataset.launchAnimation === "true" &&
    !matchMedia("(prefers-reduced-motion: reduce)").matches) {
    if (launchEndTimer !== null) return;
    // The first view is ready while the launch art fades away.
    scene.animate([{ opacity: getComputedStyle(scene).opacity }, { opacity: 0 }],
      { duration: 180, easing: "ease-in", fill: "forwards" });
    launchEndTimer = setTimeout(() => { launchEndTimer = null; scene.remove(); }, 180);
    return;
  }
  clearTimeout(launchEndTimer);
  launchEndTimer = null;
  scene?.remove();
}
function refresh({ reuseWindowLists = false, passive = false, windowRead = null } = {}) {
  const { view, client } = state;
  if (passive && (state.recordPageRead || recordReadTimer && view === "tasks" && state.workHistory)) return Promise.resolve(true);
  if (state.recordPageRead) { state.recordPageRead.abort(); state.recordPageRead = null; }
  const previous = state.loading && state.refreshScope;
  const workHistory = view === "tasks" && state.workHistory;
  const workReadLimit = view === "tasks" ? state.workReadLimit ?? 50 : 50;
  const recordFilter = workHistory ? currentRecordFilter() : null, recordFilterKey = JSON.stringify(recordFilter);
  if (previous && previous.view === view && previous.client === client && previous.workHistory === workHistory
    && previous.workReadLimit === workReadLimit && previous.recordFilterKey === recordFilterKey) return state.loading;
  // Clients share the same snapshot. Records and window lists need different
  // projections, so switching pages starts the requested read immediately.
  const shared = previous?.view === view && previous.workHistory === workHistory && previous.workReadLimit === workReadLimit
    && previous.recordFilterKey === recordFilterKey ? previous : null;
  if (!shared) state.refreshScope?.controller.abort();
  const scope = { view, client, workHistory, workReadLimit, recordFilterKey, recordFilter, reuseWindowLists, passive,
    controller: shared?.controller ?? new AbortController() };
  state.refreshScope = scope;
  state.refreshStartedAt = Date.now();
  const current = () => state.refreshScope === scope;
  state.loading = (async () => {
    try {
      // Capture only the detail already open at the start of this refresh.
      // Its exact read is independent of global discovery. A new selection has
      // its own read and must not be fetched again when those lists settle.
      const detail = state.detailOpen && state.detail;
      const detailSequence = state.detailRequest;
      const detailRead = detail ? (detail.entity === "packet" ? readPacket(detail.id, itemProject(detail)) : readTask(detail.id, itemProject(detail), { includeRelatedReports: "linked" }))
        .then(value => {
          if (!current() || detailSequence !== state.detailRequest || !state.detailOpen) return true;
          // An explicitly loaded history is retained; passive refresh never
          // scans old report files again. Reopening it provides a fresh read.
          const history = state.detail?.related;
          if (history?.historyIncluded && value.related) value.related = { ...value.related,
            reports: [...value.related.reports, ...history.reports.filter(report => !value.related.retiredReportIds?.includes(report.id)
              && !value.related.reports.some(current => current.id === report.id))],
            historyIncluded: true };
          state.detail = { ...value, project: value.project || itemProject(detail), entity: detail.entity };
          state.detailReadError = null;
          if (!state.connectionFailed) error(null);
          renderDetail();
          return true;
        }, () => {
          if (!current() || detailSequence !== state.detailRequest || !state.detailOpen) return true;
          state.detailReadError = detailSequence;
          error(connectionError);
          return false;
        }) : Promise.resolve(true);
      const deferCli = client === "desktop" && (!state.data || view === "tasks" && !state.data.recordsIncluded && state.data.packetsIncluded === false);
      let publishFirst;
      const firstSnapshot = scope.firstSnapshot = shared?.firstSnapshot ?? new Promise(resolve => { publishFirst = resolve; });
      const snapshot = scope.snapshot = shared?.snapshot ?? readViewSnapshot(view, scope.controller, publishFirst, scope);
      // Native CLI history shares the server with the Desktop list and records.
      // Let the first requested Desktop projection finish before starting it.
      // A failed snapshot must still allow CLI data and approvals to load.
      const loadCli = () => {
        if (!current()) return true;
        return client === "antigravity-app" ? appConnections.refresh({ passive: true })
          : client === "gemini-web" ? geminiWeb.refresh({ passive: true })
          : cliControls.refresh({ foregroundOnly: true,
            reuseFresh: reuseWindowLists || passive && view === "tasks" });
      };
      const cli = windowRead ?? (deferCli ? snapshot.then(loadCli, loadCli) : loadCli());
      const panelRead = panel.load();
      // Advance only when a startup dependency finishes. Later process
      // observations and unopened panels do not extend the opening scene.
      const launchReads = [Promise.race([firstSnapshot, snapshot]), panelRead, ...(["all", "desktop"].includes(client) ? [] : [cli])];
      let launchCompleted = 1; // The UI shell and its modules are already ready.
      updateLaunchProgress(launchCompleted / (launchReads.length + 1));
      const launchReady = Promise.all(launchReads.map(read => Promise.resolve(read).then(value => {
        if (current() && value !== false) updateLaunchProgress(++launchCompleted / (launchReads.length + 1));
        return value;
      })))
        .then(values => current() && finishLaunchScene({ failed: values.includes(false) }), () => current() && finishLaunchScene({ failed: true }));
      // Each auxiliary panel publishes its own result. A queued history search
      // can resume as soon as its own read reconciles the outstanding operation.
      void launchReady.then(() => {
        if (!current()) return;
        return Promise.allSettled([updateControls.load(), recoveryGuard.refresh({ passive: true }),
          conversations.refresh({ passive: true }).then(() => {
            if (historyShown && historyQuery !== null) searchHistory(historyQuery);
          })]);
      });
      const [, panelLoaded, cliLoaded, detailLoaded] = await Promise.all([snapshot, panelRead, cli, detailRead, launchReady]);
      if (!current()) return true;
      cliControls.repaint();
      if (historyShown) conversations.paint();
      return panelLoaded !== false && cliLoaded !== false && detailLoaded !== false;
    } catch {
      if (!current()) return true;
      state.connectionFailed = true;
      finishLaunchScene({ failed: true });
      error(connectionError);
      renderList();
      renderUpdated();
      return false;
    } finally {
      if (current()) {
        state.refreshedAt = Date.now();
        state.loading = null;
        state.refreshScope = null;
      }
    }
  })();
  return state.loading;
}
function readViewSnapshot(view, controller, onFirstSnapshot, scope) {
  const { signal } = controller;
  const path = "/api/snapshot?scope=all&includeTerminals=false" + (view === "tasks"
    ? "&includeTaskText=records" + (scope.workHistory ? "&taskRange=all" + recordPageQuery(scope.recordFilter, { limit: scope.workReadLimit })
      : `&taskRange=recent&includePackets=false&recentLimit=${scope.workReadLimit}`)
    : "&includePackets=false&includeTaskText=false&taskRange=recent");
  function publish(data) {
    if (signal.aborted) return;
    state.data = data;
    state.connectionFailed = false;
    reconcileDesktopArchiveAttempts(data.desktopWake);
    error(state.detailOpen && state.detailReadError === state.detailRequest ? connectionError : null);
    renderOverview();
    if (panel.loaded) renderList();
    onFirstSnapshot?.(data);
  }
  return request(path + "&includeExecutionObservations=active", { signal, onSnapshot(data) {
    // Show a newly opened list before process inspection finishes. An ordinary
    // refresh keeps the last confirmed statuses on screen until the final frame.
    if (!state.data || view === "tasks" && !state.data.recordsIncluded && state.data.packetsIncluded === false) publish(data);
  } }).then(publish).finally(() => controller.abort());
}
function setView(view, { deferCli = false, preserveDetail = false } = {}) {
    clearTimeout(recordReadTimer);
    recordReadTimer = null;
    state.recordPageRead?.abort(); state.recordPageRead = null;
    closeWorkMenu();
    closeRowMenu();
    state.view = view;
    if (view !== "tasks") { state.workHistory = false; state.workReadLimit = 50; }
    if (view !== "terminals" && !desktopDetail?.shell.pinned) desktopDetail?.dialog.close();
    const tasks = view === "tasks";
    document.body.classList.toggle("task-view", tasks);
    // Records read as a journal. Reuse the same search and filters in one bar,
    // and put the return action beside the heading rather than above the list.
    if (tasks) {
      $(".view-heading").prepend($("#back-to-windows"));
      $(".window-toolbar").prepend($("#global-search-form"));
    } else {
      $(".page-header").prepend($("#back-to-windows"));
      $(".page-header").append($("#global-search-form"));
    }
    $("#window-view-options").open = false;
    $(".window-view-panel").append($("#dispatch-work"));
    $("#window-list-options").hidden = tasks;
    $("#task-list-options").hidden = !tasks;
    if (view !== "tasks") {
      state.dispatch.open = false;
      state.dispatch.directoryController?.abort();
    }
    renderDispatch();
    if (!preserveDetail) {
      clearPinnedWindowDetails(t, tasks ? "No item selected" : "Select a window");
      state.detailTrail = [];
      if ($("#detail-dialog").open) $("#detail-dialog").close();
      state.detailOpen = false;
      state.detailTrigger = null;
      state.detailReturn = null;
      state.selected = null;
      state.detail = null;
      state.detailLoading = false;
      state.detailRequest++;
    }
    for (const selector of [".workbench", "#work-metrics"]) $(selector).hidden = view !== "tasks";
    // Older conversations belong to the window list and close with it.
    if (view !== "terminals") cliControls.closeHistory();
    syncWindowSurface({ deferLoad: deferCli });
    renderViewLabels();
    renderList();
    if (!preserveDetail) renderDetail(true);
    if ((state.loading && state.refreshScope.view !== view) || (tasks && (!state.data || !state.data.recordsIncluded && state.data.packetsIncluded === false))
      || !tasks && state.data?.taskRange === "all")
      void refresh({ reuseWindowLists: true });
}
$("#open-task-records").addEventListener("click", () => {
  $("#topbar-options").open = false;
  setView("tasks");
});
$("#back-to-windows").addEventListener("click", () => setView("terminals"));
$("#unlinked-toggle").addEventListener("click", () => {
  unpickedOpen = !unpickedOpen;
  renderHome();
});
$("#open-cli").addEventListener("click", () => {
  setView("terminals");
  showWindowSetup("create");
  $("#terminal-create-form")?.elements.agentType?.focus();
});
$("#dispatch-work").addEventListener("click", async () => {
  state.dispatch.open = !state.dispatch.open;
  if (!state.dispatch.uncertain) state.dispatch.feedback = null;
  renderDispatch();
  if (state.dispatch.open) {
    $("#dispatch-form")?.elements.title?.focus();
    await loadDispatchTerminals();
  }
});
$("#dispatch-close").addEventListener("click", () => {
  state.dispatch.open = false;
  state.dispatch.directoryController?.abort();
  renderDispatch();
});
$("#dispatch-form").addEventListener("input", () => {
  if (!state.dispatch.uncertain) renderDispatch();
});
$("#dispatch-form").addEventListener("change", (event) => {
  const form = $("#dispatch-form");
  if (event.target === form.elements.terminalId && !form.elements.cwd.value.trim()) {
    const terminal = state.dispatch.terminals.find((candidate) => candidate.id === form.elements.terminalId.value);
    if (terminal?.cwd) form.elements.cwd.value = terminal.cwd;
  }
  renderDispatch();
});
$("#dispatch-form").addEventListener("submit", submitDispatch);
$("#dispatch-directory-picker").addEventListener("click", pickDispatchDirectory);
let recordReadTimer = null;
function scheduleRecordRead(delay = 0) {
  clearTimeout(recordReadTimer);
  recordReadTimer = null;
  if (state.view !== "tasks" || !state.workHistory) return;
  state.workReadLimit = WORK_PAGE_SIZE;
  state.refreshScope?.controller.abort(); state.refreshScope = null; state.loading = null;
  state.recordPageRead?.abort(); state.recordPageRead = null;
  recordReadTimer = setTimeout(() => {
    recordReadTimer = null;
    if (state.view === "tasks" && state.workHistory) void refresh({ reuseWindowLists: true });
  }, delay);
}
$("#search").addEventListener("input", () => { renderList(); scheduleRecordRead(180); });
$("#status-filter").addEventListener("change", () => { renderList(); scheduleRecordRead(); });
$("#work-filter").addEventListener("change", () => { renderList(); scheduleRecordRead(); });
$("#project-filter").addEventListener("change", () => {
  cliControls.setProject($("#project-filter").value);
  renderList(); scheduleRecordRead();
});
$("#work-show-archived").addEventListener("change", () => {
  if ($("#work-show-archived").checked && !state.workHistory) {
    state.workHistory = true;
  }
  renderList(); scheduleRecordRead();
});
$("#work-recent-days").addEventListener("change", async event => {
  if (await panel.range(Number(event.target.value))) {
    state.workHistory = false;
    state.workReadLimit = 50;
    state.refreshScope?.controller.abort(); state.loading = null;
    await refresh({ reuseWindowLists: true });
  }
});
$("#work-load-history").addEventListener("click", () => {
  clearTimeout(recordReadTimer);
  recordReadTimer = null;
  state.workHistory = !state.workHistory;
  state.workReadLimit = WORK_PAGE_SIZE;
  renderList();
  void refresh({ reuseWindowLists: true });
});
$("#work-sort").addEventListener("change", async (event) => {
  if (panel.isBusy("work")) return renderList();
  const manual = event.target.value === "manual";
  // Switching to manual starts from what is on screen, so the first drag moves a
  // row the user can actually see.
  const saved = manual
    ? await panel.order("work", workOrderKeys(filteredRows().map((item) => item.key)))
    : await panel.recent("work");
  if (!saved) panelFeedback("Unable to save the order. The saved state was reloaded.");
  renderList(); scheduleRecordRead();
});
const recordDetailSheet = attachDetailSheet({ dialog: $("#detail-dialog"), close: $("#detail-close"), pin: $("#detail-pin"), t, record: true });
$("#detail-back").addEventListener("click", backDetail);
$("#detail-close").addEventListener("click", () => closeDetail());
$("#detail-dialog").addEventListener("close", () => {
  if (!$("#detail-dialog").open && state.detailOpen && $("#detail-dialog").dataset.detailReplacing) closeDetail({ restoreFocus: false });
});
$("#detail-dialog").addEventListener("cancel", (event) => {
  event.preventDefault();
  closeDetail();
});
$("#detail-dialog").addEventListener("click", (event) => {
  if (isDialogBackdrop(event, $("#detail-dialog"))) closeDetail();
});
$("#refresh").addEventListener("click", (event) => refreshWithFeedback(event.currentTarget, t, async () => {
  const windowRead = state.client === "antigravity-app" ? appConnections.refresh()
    : state.client === "gemini-web" ? geminiWeb.refresh()
    : cliControls.refresh({ forceChannels: true });
  const results = await Promise.all([refresh({ windowRead }), windowRead, historyShown ? conversations.refresh() : true]);
  return results.every((result) => result !== false);
}));
$("#dismiss-instruction-notice").addEventListener("click", () => {
  state.instructionNotice = null;
  renderInstructionNotice();
});
$("#language").addEventListener("change", (event) => {
  closeWorkMenu();
  language = event.target.value;
  try {
    localStorage.setItem("agent-bridge-language", language);
  } catch {}
  applyLanguage();
});
// Pause background polling while a blocking modal dialog (such as New Window)
// is open so the underlying list does not repeatedly repaint or shift behind it.
const modalDialogOpen = () => Boolean(document.querySelector("dialog:modal"));
setInterval(() => {
  if (!$("#auto-refresh").checked || document.hidden || modalDialogOpen()) return;
  if (!state.loading && state.client !== "antigravity-app" && state.client !== "gemini-web") cliControls.syncChannels();
  const running = state.data?.tasks.some(isRunning);
  const interval = running ? 1000 : 5000;
  if (!state.loading && Date.now() - (running ? state.refreshStartedAt : state.refreshedAt) >= interval) refresh({ passive: true });
  const clock = $(".live-duration");
  if (clock && state.detail?.progress) clock.textContent = duration(state.detail.progress, isRunning(state.detail) && !state.connectionFailed);
}, 1000);
function syncGlobalSearch() {
  const windows = state.client === "gemini-web" ? geminiWeb : state.client === "antigravity-app" ? appConnections : cliControls;
  $("#global-search").value = state.view === "tasks" ? $("#search").value : windows.getQuery();
}
// Typing filters the loaded windows. Enter also opens and searches older saved
// conversations on demand, without first requiring the user to expand history.
function searchCurrentView({ submit = false } = {}) {
  const query = $("#global-search").value;
  if (state.view === "tasks") {
    $("#search").value = query;
    if (submit && query.trim()) state.workHistory = true;
    renderList();
    scheduleRecordRead(submit ? 0 : 180);
    return;
  }
  if (state.client === "antigravity-app") { appConnections.setQuery(query); return; }
  if (state.client === "gemini-web") { geminiWeb.setQuery(query); return; }
  cliControls.setQuery(query);
  renderHome();
  if (submit && query.trim() && state.client !== "desktop" && !historyShown) cliControls.openHistory();
  else if (historyShown && (submit || !query)) searchHistory(query);
}
// A pending write keeps its original selection. Its next search waits until the
// operation is confirmed; ordinary reads can be superseded immediately.
function searchHistory(query) {
  historyQuery = conversations.setQuery(query) === false ? query : null;
}
$("#global-search-form").addEventListener("submit", event => { event.preventDefault(); searchCurrentView({ submit: true }); });
$("#global-search").addEventListener("input", () => searchCurrentView());
document.addEventListener("keydown", event => {
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
    !document.querySelector("dialog[open]") && !event.target.closest("input, select, textarea, [contenteditable]")) {
    event.preventDefault(); $("#global-search").focus();
  }
});
$("#work-metrics").append($("#status-filter"), $("#work-summary"));
$("#work-summary").addEventListener("click", () => {
  const status = $("#status-filter");
  status.value = status.value === "attention" ? "all" : "attention";
  renderList(); scheduleRecordRead();
});
const settingsDialog = element("dialog", "settings-dialog");
settingsDialog.id = "settings-dialog";
settingsDialog.setAttribute("aria-labelledby", "settings-title");
const settingsHead = element("header", "sheet-head");
const settingsTitle = element("h2"); settingsTitle.id = "settings-title"; settingsTitle.dataset.i18n = "External windows & channels";
const settingsClose = element("button", "icon-button", "×"); settingsClose.type = "button"; settingsClose.dataset.i18nAriaLabel = "Close";
settingsClose.addEventListener("click", () => settingsDialog.close());
settingsHead.append(settingsTitle, settingsClose);
const settings = $("#workspace-settings"); settings.open = true;
const settingsNav = element("nav", "settings-navigation"); settingsNav.setAttribute("aria-label", t("External windows & channels"));
const settingsPanels = [
  [$(".connected-clients"), "Clients", "External collaborators"],
  [$("#cli-settings"), "Workers", "Default channels for background tasks"],
  [$("#session-access-settings"), "Sharing", "Cross-session read"],
];
for (const [index, [section, label, title]] of settingsPanels.entries()) {
  const tab = element("button", "text-action"); tab.type = "button"; tab.dataset.i18n = label;
  tab.dataset.i18nAriaLabel = title;
  tab.dataset.i18nTitle = title;
  if (!section.id) section.id = "external-connections";
  tab.setAttribute("aria-controls", section.id);
  tab.setAttribute("aria-current", index === 0 ? "page" : "false");
  section.hidden = index !== 0;
  tab.addEventListener("click", () => {
    for (const [target] of settingsPanels) target.hidden = target !== section;
    for (const item of settingsNav.children) item.setAttribute("aria-current", String(item === tab ? "page" : "false"));
    settings.scrollTop = 0;
    if (section.id === "session-access-settings") void loadSessionAccess();
  });
  settingsNav.append(tab);
}
$("#cli-settings").open = true;
settingsDialog.append(settingsHead, settingsNav, settings); document.body.append(settingsDialog);
$("#settings-manage-windows").addEventListener("click", () => { settingsDialog.close(); setView("terminals"); });
function showSettings() {
  settingsDialog.showModal();
  if (!$("#session-access-settings").hidden) void loadSessionAccess();
}
$("#show-workspace-settings").addEventListener("click", showSettings);
$("#onboarding-settings").addEventListener("click", showSettings);
$("#onboarding-create").addEventListener("click", () => $("#open-cli").click());
settingsDialog.addEventListener("click", event => { if (isDialogBackdrop(event, settingsDialog)) settingsDialog.close(); });

const sessionAccessState = { data: null, loading: false, saving: false };
const sessionAccessForm = $("#session-access-add");
const sessionAccessId = $("#session-access-id");
const sessionAccessEnabled = $("#session-access-enabled");
const sessionAccessClients = $("#session-access-clients");
const agyCliLabel = element("label", sessionAccessClients.querySelector("label")?.className);
const agyCliBox = element("input");
agyCliBox.type = "checkbox";
agyCliBox.value = "antigravity-cli";
agyCliBox.disabled = true;
const agyCliName = element("span", "", t("Antigravity CLI"));
agyCliName.dataset.i18n = "Antigravity CLI";
agyCliLabel.append(agyCliBox, agyCliName);
sessionAccessClients.append(agyCliLabel);
const sessionAccessAllowedList = $("#session-access-allowed-list");
const sessionAccessFeedback = $("#session-access-feedback");
const sessionAccessSummary = $("#session-access-summary");
const sessionAccessRetry = $("#session-access-retry");
sessionAccessRetry.addEventListener("click", loadSessionAccess);

function paintSessionAccess(message = "", isError = false) {
  const { loading, saving, data: policy } = sessionAccessState;
  const locked = !policy || loading || saving || policy.readOnly || state.data?.readOnly;
  const clients = policy?.enabled ? policy.allowedClients.length : 0;
  const chats = policy?.allowedSessionIds.length ?? 0;
  sessionAccessSummary.textContent = loading ? t("Checking access…") : saving ? t("Saving access…")
    : !policy ? t("Access unconfirmed")
    : clients ? t("Clients: {clients} · Individual chats: {chats}", { clients, chats })
    : chats ? t("Only individual chats: {chats}", { chats }) : t("Not sharing");
  sessionAccessSummary.toggleAttribute("data-active", !loading && !saving && !policy?.panelUnavailable && Boolean(clients || chats));
  sessionAccessRetry.hidden = loading || saving || Boolean(policy);
  sessionAccessEnabled.indeterminate = !policy || loading;
  if (!sessionAccessState.saving) sessionAccessEnabled.checked = Boolean(policy?.enabled);
  sessionAccessClients.toggleAttribute("data-inactive", !sessionAccessEnabled.checked);
  sessionAccessEnabled.disabled = Boolean(locked);
  sessionAccessClients.disabled = Boolean(locked);
  for (const input of sessionAccessForm.elements) input.disabled = Boolean(locked);
  if (sessionAccessClients) {
    const allowed = new Set(policy?.allowedClients ?? []);
    for (const box of sessionAccessClients.querySelectorAll("input[type=checkbox]")) {
      if (!sessionAccessState.saving) box.checked = allowed.has(box.value);
      box.disabled = Boolean(locked);
    }
  }
  if (sessionAccessAllowedList) {
    const ids = policy?.allowedSessionIds ?? [];
    sessionAccessAllowedList.replaceChildren();
    for (const id of ids) {
      const li = element("li");
      const code = element("code", "mono", id);
      const revoke = element("button", "text-action", t("Remove"));
      revoke.type = "button";
      revoke.disabled = Boolean(locked);
      revoke.addEventListener("click", () => void saveSessionAccess({ revokeSessionId: id }));
      li.append(code, revoke);
      sessionAccessAllowedList.append(li);
    }
  }
  if (sessionAccessFeedback) {
    if (!loading && !saving && policy?.panelUnavailable && !isError) {
      message = t("Sharing paused. You can still remove access.");
      isError = true;
    }
    sessionAccessFeedback.hidden = !message;
    sessionAccessFeedback.textContent = message;
    sessionAccessFeedback.classList.toggle("form-error", Boolean(isError));
  }
}

async function loadSessionAccess() {
  if (sessionAccessState.loading || sessionAccessState.saving) return;
  sessionAccessState.loading = true;
  paintSessionAccess();
  try { sessionAccessState.data = await readSessionAccess(); }
  catch { sessionAccessState.data = null; }
  finally {
    sessionAccessState.loading = false;
    paintSessionAccess(sessionAccessState.data ? "" : t("Unable to update cross-session read settings. Refresh and retry."), !sessionAccessState.data);
  }
}

async function saveSessionAccess(patch) {
  const policy = sessionAccessState.data;
  if (sessionAccessState.loading || sessionAccessState.saving || !policy || policy.readOnly || state.data?.readOnly) return;
  sessionAccessState.saving = true;
  paintSessionAccess();
  let problem;
  try {
    sessionAccessState.data = await setSessionAccess({ expectedRevision: policy.revision, ...patch });
    if (patch.allowSessionId) sessionAccessId.value = "";
  } catch (error) {
    problem = error?.code === "invalid_session_access_policy" ? "Paste a chat reference or a Desktop link."
      : "Unable to update cross-session read settings. Refresh and retry.";
    if (error?.code === "session_access_conflict" || error?.unconfirmed || !error?.status || error.status >= 500) {
      try {
        sessionAccessState.data = await readSessionAccess();
        problem = error?.code === "session_access_conflict" ? "Sharing settings changed. Check the refreshed list."
          : "Save unconfirmed. Current settings reloaded.";
      } catch {
        sessionAccessState.data = null;
        problem = "Access unconfirmed";
      }
    }
  } finally {
    sessionAccessState.saving = false;
    const current = sessionAccessState.data;
    const stillShared = patch.revokeSessionId && current?.enabled && current.allowedClients.includes(patch.revokeSessionId.split(":")[0]);
    paintSessionAccess(t(problem || (stillShared ? "Individual access removed. Still shared by client." : "Saved")), Boolean(problem));
  }
}

$("#open-session-access").addEventListener("click", () => {
  $("#topbar-options").open = false;
  settingsDialog.showModal();
  settingsNav.querySelector('[aria-controls="session-access-settings"]').click();
});
sessionAccessForm.addEventListener("submit", event => {
  event.preventDefault();
  void saveSessionAccess({ allowSessionId: sessionAccessId.value.trim() });
});
sessionAccessEnabled.addEventListener("change", () => void saveSessionAccess({ enabled: sessionAccessEnabled.checked }));
sessionAccessClients?.addEventListener("change", () => {
  const allowedClients = [...sessionAccessClients.querySelectorAll("input[type=checkbox]")].filter(box => box.checked).map(box => box.value);
  void saveSessionAccess({ allowedClients });
});
// Reuse each form intact inside its sheet, including its pending request and draft.
const dispatchDialog = element("dialog", "form-sheet"); dispatchDialog.id = "dispatch-dialog";
dispatchDialog.setAttribute("aria-label", t("Dispatch a task")); dispatchDialog.dataset.i18nAriaLabel = "Dispatch a task";
dispatchDialog.append($("#dispatch-panel")); document.body.append(dispatchDialog);
dispatchDialog.addEventListener("cancel", event => { event.preventDefault(); $("#dispatch-close").click(); });
dispatchDialog.addEventListener("click", event => { if (isDialogBackdrop(event, dispatchDialog)) $("#dispatch-close").click(); });
const windowSetupDialog = element("dialog", "form-sheet"); windowSetupDialog.id = "create-window-dialog";
const setupHeader = element("header", "sheet-head"), setupTitle = element("h2");
setupTitle.id = "create-window-dialog-title"; setupTitle.dataset.i18n = "Add window";
windowSetupDialog.setAttribute("aria-labelledby", setupTitle.id);
const setupClose = element("button", "icon-button", "×"); setupClose.type = "button"; setupClose.dataset.i18nAriaLabel = "Close";
setupClose.addEventListener("click", () => windowSetupDialog.close()); setupHeader.append(setupTitle, setupClose);
const setupTabs = element("div", "terminal-sheet-tabs window-setup-tabs"); setupTabs.setAttribute("role", "tablist");
setupTabs.dataset.i18nAriaLabel = "Add window";
windowSetupDialog.append(setupHeader, setupTabs);
const setupModes = new Map(), preparedSetupModes = new Set();
for (const [mode, selector, caption] of [["create", ".terminal-create", "Create new"], ["join", "#terminal-connection", "Connect existing"]]) {
  const contents = $(selector), label = mode === "create" ? "New CLI window" : "Join from an existing window";
  if (!contents.id) contents.id = "window-setup-create";
  const tab = element("button", "terminal-sheet-tab"); tab.type = "button"; tab.id = `window-setup-tab-${mode}`;
  tab.dataset.i18n = caption; tab.setAttribute("role", "tab"); tab.setAttribute("aria-controls", contents.id);
  contents.setAttribute("role", "tabpanel"); contents.setAttribute("aria-labelledby", tab.id);
  tab.addEventListener("click", () => showWindowSetup(mode));
  tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? "create" : event.key === "End" ? "join" : mode === "create" ? "join" : "create";
    showWindowSetup(next); setupModes.get(next).tab.focus();
  });
  const trigger = element("button", mode === "create" ? "primary-button" : "text-action secondary-button");
  trigger.id = mode === "create" ? "new-window" : "join-window"; trigger.type = "button";
  trigger.dataset.i18nTitle = trigger.dataset.i18nAriaLabel = label;
  const name = element("span"); name.dataset.i18n = label;
  trigger.append(icon(mode === "create" ? "plus" : "link"), name); contents.before(trigger);
  trigger.addEventListener("click", () => showWindowSetup(mode));
  setupTabs.append(tab); windowSetupDialog.append(contents); setupModes.set(mode, { contents, tab });
}
document.body.append(windowSetupDialog);
function showWindowSetup(mode) {
  if (!preparedSetupModes.has(mode)) {
    if (mode === "create") cliControls.prepareCreation();
    else cliControls.prepareConnection(windowSetupDialog.open ? $("#terminal-create-form").elements.agentType.value : undefined);
    preparedSetupModes.add(mode);
  }
  for (const [key, { contents, tab }] of setupModes) {
    const current = key === mode;
    contents.hidden = !current; contents.open = current;
    tab.setAttribute("aria-selected", String(current)); tab.tabIndex = current ? 0 : -1;
  }
  if (!windowSetupDialog.open) windowSetupDialog.showModal();
}
windowSetupDialog.addEventListener("close", () => {
  preparedSetupModes.clear();
  for (const { contents } of setupModes.values()) contents.open = false;
  if (typeof refresh === "function" && $("#auto-refresh")?.checked && !document.hidden && !state?.loading && !modalDialogOpen())
    void refresh({ passive: true });
});
windowSetupDialog.addEventListener("click", event => { if (isDialogBackdrop(event, windowSetupDialog)) windowSetupDialog.close(); });
// One shell for both the installed page and the local preview. Controllers keep
// their original form nodes, drafts, revision guards and focus handling.
$(".page-header").prepend($(".terminal-tools"));
$(".page-header").prepend(geminiWeb.toolbar);
$(".page-header").prepend(appConnections.toolbar);
$(".page-header").append($("#global-search-form"));
const listToolbar = element("div", "window-toolbar");
listToolbar.append($("#terminal-fleet"), $("#work-metrics"), $(".page-actions"));
$(".page-header").after(listToolbar);
$(".page-actions").prepend($("#terminal-select"));
const utilities = element("div", "sidebar-utilities");
utilities.append($("#theme-toggle"), $("#topbar-options"));
$(".sidebar-actions").append(utilities);
$("#window-list-options").append($("#terminal-sort").closest("label"), $("#terminal-show-archived").closest("label"));
$("#task-list-options").append($("#work-sort").closest("label"), $("#work-show-archived").closest("label"));
const workTypeField = element("label", "window-view-field");
const workTypeLabel = element("span", "", t("Work type")); workTypeLabel.dataset.i18n = "Work type";
workTypeField.append(workTypeLabel, $("#work-filter")); $("#task-list-options").prepend(workTypeField);
$(".terminal-list-heading").hidden = true;
// Keep the page when changing the client scope.
for (const button of document.querySelectorAll("#client-switch [data-client]"))
  button.addEventListener("click", () => {
    selectClient(button.dataset.client);
  });
// Windows shortcuts work from text fields too. Escape clears only the search;
// dialogs and menus retain their own Escape handling.
document.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
    event.preventDefault(); $("#global-search").focus(); $("#global-search").select();
  } else if (event.key === "Escape" && event.target === $("#global-search")) {
    event.preventDefault(); $("#global-search").value = ""; searchCurrentView();
  }
});
setView(state.view, { deferCli: true });
selectClient(state.client, false, { deferCli: true });
applyLanguage();
// Translate and move the existing form nodes before exposing their first layout.
document.documentElement.dataset.uiReady = "true";
refresh();
