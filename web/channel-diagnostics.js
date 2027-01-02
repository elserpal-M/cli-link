import { readDesktopDiagnostics, readDesktopDiagnosticRecords, readDesktopDelivery, setDesktopDiagnostics, desktopDiagnosticAction, readChannelRoutes, setChannelRoute, checkTerminalHandoff, saveTerminalHandoff } from "/client.js";

export const diagnosticTranslations = {
  "Check handoff": "检查接力",
  "Test handoff rules": "试判接力规则",
  "Close rule test": "收起试判",
  "Paste an error or JSON. Checked only on this page.": "粘贴报错或 JSON，仅在本页试判",
  "Unable to load rules": "暂时无法加载规则",
  "Match · Session limit": "匹配 · 会话达到上限",
  "Match · Compaction unsupported": "匹配 · 不支持上下文压缩",
  "No handoff · Rate limit": "不接力 · 请求限流",
  "No handoff · Connection failure or timeout": "不接力 · 连接失败或超时",
  "No handoff · Service error": "不接力 · 服务异常",
  "No handoff · Quota or billing": "不接力 · 额度或计费问题",
  "No handoff · Access or policy restriction": "不接力 · 权限或策略限制",
  "No matching rule": "未匹配接力规则",
  "Invalid error format": "报错格式无法识别",
  "Error too long to check": "报错过长，无法试判",
  "Checking handoff…": "正在检查接力…",
  "Unable to check handoff.": "暂时无法检查接力。",
  "Completed turns": "已完成轮数",
  "Estimated turns": "估计轮数",
  "Incomplete turn history": "历史不完整，轮数待核实",
  "Last input tokens": "最近输入 token",
  "No data": "暂无数据",
  "Automatic handoff is off": "自动接力未开启",
  "CLI Link handoff is off for this session": "此会话已停用 CLI Link 接力",
  "Invalid handoff thresholds": "接力阈值无效",
  "Below threshold": "未达到接力阈值",
  "Turn threshold reached": "已达到轮数阈值",
  "Input threshold reached": "已达到输入量阈值",
  "Both thresholds reached": "两项阈值均已达到",
  "Input count unavailable": "暂无最近输入量",
  "Window is not running": "窗口未运行",
  "Window identity unconfirmed": "窗口身份待确认",
  "Handoff history unavailable": "接力历史暂不可读",
  "Handoff already requested": "已申请接力",
  "Automatic handoff limit reached": "已达自动接力次数上限",
  "Manual stop requested": "已请求手动停止",
  "Pending work": "有待处理工作",
  "Activity unconfirmed": "窗口活动待确认",
  "Window is busy": "窗口忙碌中",
  "Task ownership unconfirmed": "任务归属待确认",
  "Linked task is inactive": "关联任务未在执行",
  "Queue state unconfirmed": "队列状态待确认",
  "Pending delivery": "有待处理的投递",
  "CLI state unconfirmed": "CLI 状态待确认",
  "Session data unavailable": "会话数据暂不可读",
  "Session changed. Check again.": "会话已变化，请重新检查。",
  "Session log unavailable": "会话记录暂不可读",
  "Session log exceeds the read limit": "会话记录超出读取上限",
  "Turn in progress": "本回合进行中",
  "Turn interrupted": "本回合已中断",
  "Turn status unconfirmed": "回合状态待确认",
  "Check last CLI Link notification": "核对最近一次 CLI Link 通知",
  "Check last incoming chat message": "核对最近一次聊天直发",
  "Recent incoming chat message unconfirmed.": "尚未确认最近的聊天直发。",
  "Codex reported a text fragment with no active message.": "Codex 收到文字片段时找不到对应消息。",
  "Previous notification": "上一条通知",
  "Previous turn with a chat message": "上一个收到直发的回合",
  "Previous incoming chat message": "上一条聊天直发",
  "This was the first recorded item in the turn.": "这是该回合的第一条记录。",
  "The turn already had tool activity.": "收件前，本回合已有工具活动。",
  "Activity shown up to the next input at {time}.": "活动统计截至下一条输入（{time}）前。",
  "Assistant message recorded in the receiving chat.": "接收聊天中已记录助手消息。",
  "Turn ended at {time}.": "回合于 {time} 结束。",
  "Notification binding": "通知所属协作空间",
  "Received at {time}.": "收件时间 {time}。",
  "Send started at {time}.": "开始发送时间 {time}。",
  "Reading notification receipt…": "正在读取通知回执…",
  "Notification receipt unavailable.": "通知回执暂时无法读取。",
  "No notification on record.": "尚无通知记录。",
  "Desktop accepted the notification. Receiving turn unconfirmed.": "Desktop 已接受通知，收件回合尚未确认。",
  "Notification delivery unconfirmed.": "通知是否送达尚未确认。",
  "The receiving turn is running.": "收件回合正在运行。",
  "The receiving turn was interrupted.": "收件回合已中断。",
  "The receiving turn failed.": "收件回合已失败。",
  "The receiving turn ended.": "收件回合已结束。",
  "Assistant reply recorded after receipt.": "收到通知后，该回合有助手回复。",
  "Tool activity recorded after receipt.": "收到通知后，该回合有工具动作。",
  "Assistant messages recorded after receipt. The turn ended without a final reply.": "收件后有助手消息，回合结束时未记录最终回复。",
  "Tool activity recorded after receipt. The turn ended without a final reply.": "收件后有工具动作，回合结束时未记录最终回复。",
  "No assistant reply or tool action recorded after receipt.": "收到通知后，该回合未记录助手回复或工具动作。",
  "Assistant activity unconfirmed.": "助手活动尚未确认。",
  "Cyber policy": "Cyber 拦截", "Policy refusal": "策略拒绝", "Safety policy": "安全策略", "Content filter": "内容过滤",
  "The provider reported a policy refusal.": "提供方返回了策略拒绝。",
  "Thinking budget": "思考预算", "Thinking mode": "思考模式", "Returned model": "返回模型", "Stop reason": "结束原因",
  "Channel diagnostics": "渠道诊断",
  "Record channel metadata": "记录渠道诊断元数据",
  "Request diagnostics are unavailable for Magpie.": "Magpie 暂不支持请求诊断。",
  "Google account requests are handled by Antigravity.": "Google 账号请求由 Antigravity 处理。",
  "Codex HTTP/SSE only": "支持 Codex HTTP/SSE",
  "The window's diagnostic proxy could not start. Check Channel diagnostics, or disable recording in next launch settings and reopen.": "该窗口的诊断代理未能启动。可查看“渠道诊断”，或在下次启动设置中关闭记录后重新打开。",
  "Desktop channel diagnostics": "Desktop 渠道诊断",
  "Diagnostic settings": "诊断设置",
  "Record source": "记录来源",
  "Filter requests by turn": "按回合筛选请求",
  "Requests from the receiving turn": "收件回合的请求",
  "All requests in this conversation": "此聊天的全部请求",
  "No request in the available records matches this turn ID.": "现有记录中没有能匹配此回合编号的请求。",
  "Choose a record source": "选择记录来源",
  "How to connect Desktop": "Desktop 接入说明",
  "Create a diagnostic copy, then select it in CC Switch. The copy keeps your authentication and settings; creating it does not switch the active channel.": "创建诊断渠道副本后，在 CC Switch 中选择该副本。副本保留认证和其他设置；创建时不会切换当前渠道。",
  "Desktop conversations sharing a channel use one local proxy. Only selected conversation IDs are recorded. Requests without a usable conversation ID are listed separately as unconfirmed.": "共用渠道的 Desktop 对话使用同一个本地代理。仅记录已选对话 ID；请求未携带可用对话 ID 时，单独列为归属未确认。",
  "The proxy stays running when recording is disabled, so connected conversations can continue.": "关闭记录后代理继续转发，已接入的对话可以继续工作。",
  "CLI diagnostics are in each window's Settings and Channel diagnostics tabs.": "CLI 诊断位于各窗口详情的“设置”和“渠道诊断”中。",
  "Record selected": "记录所选对话",
  "Pause selected": "暂停所选对话记录",
  "{count} of 20 selected": "已选 {count} / 20",
  "Connection and service": "接入与服务",
  "Restore service": "恢复服务",
  "Create channel copy": "创建诊断渠道副本",
  "Show connection settings": "查看接入配置",
  "Stop service": "停止服务",
  "I have switched connected clients back to their original channel.": "我已将接入的客户端切回原渠道。",
  "Stop recording all conversations and switch back to the original channel before stopping this proxy.": "停止服务前，请暂停所有对话记录，并将客户端切回原渠道。",
  "Channel copy ready: {name}. Select it in CC Switch when ready.": "渠道副本已就绪：{name}。准备好后可在 CC Switch 中选择。",
  "Use these two settings in a separate copy of the selected provider. Keep its original authentication and other settings.": "将这两项配置用于所选渠道的独立副本，保留原认证和其他设置。",
  "Manual connection address": "手动接入地址",
  "The address contains the local proxy's access token. I will only paste it into my own client settings, not share it or paste it into a conversation.": "地址里带本地代理的访问令牌。我只把它填进自己的客户端设置，不发给别人，也不贴进对话。",
  "Copy manual connection address": "复制手动接入地址",
  "Copied": "已复制",
  "Could not copy to the clipboard.": "没能复制到剪贴板。",
  "Local proxy running": "本地代理运行中",
  "Local proxy stopped": "本地代理已停止",
  "Local proxy unavailable": "本地代理不可用",
  "This proxy supports recording message event positions.": "此代理支持记录消息事件位置。",
  "This proxy does not support recording message event positions.": "此代理不支持记录消息事件位置。",
  "Message event recording support is unconfirmed for this proxy.": "此代理能否记录消息事件位置尚未确认。",
  "This proxy supports text message repair.": "此代理支持补齐缺失的正文消息事件。",
  "Text message repair is unsupported by this proxy.": "此代理不支持正文消息修复。",
  "Text message repair support is unconfirmed for this proxy.": "此代理的正文消息修复能力尚未确认。",
  "Text stream": "正文流", "Missing message events restored": "已补齐缺失的消息事件", "Forwarded without repair": "原样转发",
  "Last observed Responses request: this proxy · {time}": "最近可核实的 Responses 请求经过此代理 · {time}",
  "Last observed Responses request: another route · {time}": "最近可核实的 Responses 请求经过其他地址 · {time}",
  "This conversation’s last request route is unconfirmed.": "此聊天最近的请求路径尚未确认。",
  "Enable compatibility forwarding for encrypted history": "开启兼容转发（修复加密历史报错）",
  "Also enable compatibility forwarding when recording for the first time": "首次记录时同时开启兼容转发",
  "Starts the local proxy without recording or changing CC Switch. For Desktop, reconnect or select a diagnostic copy afterwards.": "只启动本地代理，不记录对话，也不改 CC Switch。Desktop 还需确认接入或选用诊断副本。",
  "Compatibility on": "兼容已开",
  "Compatibility off": "兼容未开",
  "Desktop connects directly. Encrypted history errors cannot be repaired on this route.": "Desktop 仍直连上游，无法在此路径修复加密历史报错。",
  "Desktop points to the running compatibility proxy. Check the conversation's last request to confirm use.": "Desktop 地址已指向运行中的兼容代理。请核对该对话最近的请求，确认实际接入。",
  "Compatibility is ready, but Desktop use is unconfirmed. Reconnect or select the diagnostic copy in CC Switch.": "兼容代理已就绪，尚未确认 Desktop 接入。请重新接入或在 CC Switch 中选择诊断副本。",
  "This proxy does not repair encrypted history yet.": "此代理尚未开启加密历史修复。",
  "Compatibility processing enabled": "兼容处理已开启",
  "Compatibility processing is waiting for the service": "兼容处理正在等待服务恢复",
  "Compatibility processing is not enabled for this channel": "此渠道尚未开启兼容处理",
  "Connected clients keep compatibility processing when this page is closed or recording is paused. Enable each conversation's Recovery guard to continue automatically after supported errors.": "关闭此页面或暂停记录后，已接入的客户端仍会经过兼容处理。为对应对话开启“会话守护”，即可在支持的报错后自动继续。",
  "Only clients using this local channel route are covered. Separate homes, profiles or explicit addresses need their own connection check.": "仅使用此本地渠道地址的客户端会经过兼容处理；独立配置目录、profile 或显式指定地址需要另行确认接入。",
  "If your channel is already connected, keep using it. Otherwise create a diagnostic copy and select it in CC Switch; the copy preserves authentication and other settings.": "渠道已接入时继续使用即可，无需重复创建。尚未接入时，创建诊断渠道副本并在 CC Switch 中选择；副本保留认证和其他设置。",
  "Diagnostics not configured": "尚未配置渠道诊断",
  "No diagnostic records yet.": "暂无诊断记录。",
  "Channel diagnostics are off. Enable them in this window's next launch settings.": "该窗口尚未开启诊断，可在下次启动设置中开启。",
  "Loading diagnostic records...": "正在读取诊断记录…",
  "Diagnostic records could not be read. Refresh to check the service.": "诊断记录暂不可读，请刷新检查服务状态。",
  "Recording enabled for {count} Desktop conversations": "已开启记录：{count} 个 Desktop 对话",
  "Recording enabled": "已开启记录",
  "Recording paused": "已暂停记录",
  "Disk writes failed. The current service may still hold recent records in memory.": "记录写盘失败，当前服务内存中可能仍有近期记录。",
  "Proxy PID {pid} · Port {port} · In flight {count}": "代理 PID {pid} · 端口 {port} · 在途请求 {count}",
  "Older records discarded: {count}": "已淘汰旧记录：{count} 条",
  "Forwarded without recording: {count}": "只转发未记录：{count} 条",
  "Previous run records": "此前运行的记录",
  "Export visible metadata": "导出当前元数据",
  "All recorded requests": "全部已记录请求",
  "Unconfirmed conversation": "归属未确认",
  "Filter by conversation": "按对话筛选",
  "Sent": "发出设置",
  "First response": "首次响应",
  "Final response": "终态响应",
  "Transport and outcome": "传输与结果",
  "No final event": "未收到终态事件",
  "Not reported": "未报告",
  "More metadata": "更多元数据",
  "User inputs in request": "请求内用户输入",
  "Assistant reply groups": "模型回复组",
  "Tool calls in request": "请求内工具调用",
  "Tool results in request": "请求内工具结果",
  "Tool definitions": "工具定义",
  "Instructions in request": "请求内系统指令",
  "Included": "已携带", "Not included": "未携带",
  "History source": "历史来源",
  "Server-linked history": "还引用了服务端历史",
  "Compaction included": "含压缩记录",
  "Runner-owned window": "由此 CLI 窗口发出",
  "Matched request header": "请求会话标识匹配",
  "Codex subagent": "Codex 子代理",
  "Client disconnected": "客户端断开",
  "Upstream interrupted": "上游中断",
  "Upstream timeout": "上游超时",
  "Upstream connection failed": "上游连接失败",
  "Window closed": "窗口已关闭",
  "Select up to 20 conversations.": "每次最多选择 20 个对话。",
  "Settings saved. The service could not start; use Restore service.": "设置已保存，但服务未能启动；可点击“恢复服务”。",
  "Diagnostic settings saved": "诊断设置已保存",
  "Desktop history is unavailable. Existing recording selections can still be paused.": "Desktop 历史暂不可读，仍可暂停已选对话的记录。",
  "Showing the latest 300 matching conversations. Search by title or conversation ID to find others.": "当前显示最近 300 个匹配对话，可按标题或对话 ID 搜索其他记录。",
  "Saved channels are unavailable.": "保存的渠道暂不可读。",
  "The source channel changed. Prepare a new diagnostic connection before using it.": "原渠道配置已变化，请重新准备诊断连接。",
  "Select the original channel before updating an active diagnostic copy.": "更新当前正在使用的诊断副本前，请先切回原渠道。",
  "Diagnostic settings changed. Refresh and try again.": "诊断设置已变化，请刷新后重试。",
  "Unable to confirm the change. Refresh to inspect the saved settings before retrying.": "未能确认修改结果，请先刷新核对已保存设置，再决定是否重试。",
  "Unclassified": "未分类",
  "The local proxy could not reach the provider. Check the network or proxy node first.": "本地代理没能连上上游，可先检查网络或节点。",
  "The provider did not respond in time, so the local proxy ended the request.": "上游没有在时限内响应，本地代理结束了这次请求。",
  "The connection to the provider broke.": "与上游的连接中断。",
  "The client disconnected or cancelled before the request finished. This is not an error from the provider or the local proxy.": "客户端在请求完成前断开或取消，不是上游或本地代理的错误。",
  "The local proxy stopped, or its window closed, before the request finished.": "本地代理停止或所属窗口关闭，结束了未完成的请求。",
  "The provider started responding, then sent nothing for too long, so the local proxy ended the request.": "上游开始响应后长时间没有数据，本地代理结束了这次请求。",
  "The connection broke after the provider started responding; the answer may be incomplete.": "上游开始响应后连接中断，回答可能不完整。",
  "The connection to the provider failed after it started responding.": "上游开始响应后，与上游的连接出错。",
  "The provider reported rate limiting or high load. The local proxy forwarded it unchanged.": "上游表示限流或繁忙，本地代理只是原样转发。",
  "The provider returned a server error (for example overload or high demand). The local proxy forwarded it unchanged.": "上游返回服务端错误（例如过载或 high demand），本地代理只是原样转发。",
  "The provider rejected the request (for example authentication, quota, parameters or region). The local proxy forwarded it unchanged.": "上游拒绝了请求（例如认证、额度、参数或地区限制），本地代理只是原样转发。",
  "The provider reported an error inside its response.": "上游在响应中报告了错误。",
  "Local proxy {status}": "本地代理 {status}",
  "The request was not sent to the provider. Check the network or proxy node first.": "请求还没发到上游，可先检查网络或节点。",
  "The request may have reached the provider, but no response came back.": "请求可能已经到了上游，但没有收到响应。",
  "While connecting": "建立连接时",
  "During TLS handshake": "TLS 握手时",
  "While waiting for a response": "等待响应时",
  "While receiving the response": "接收响应时",
  "Connection refused": "连接被拒绝",
  "DNS lookup failed": "域名解析失败",
  "Network unreachable": "网络不可达",
  "Timed out": "超时",
  "Connection reset": "连接被断开",
  "Certificate or encryption negotiation failed": "证书或加密协商失败",
  "Route": "路由",
  "Original address": "原地址",
  "Desktop and manual CLI": "Desktop 和手动 CLI",
  "CLI Link windows": "CLI Link 窗口",
  "Not recorded": "未记录",
  "Through the local proxy": "经本地代理",
  "Direct to the original address": "直连原地址",
  "Not connected": "未接入",
  "Cannot determine": "无法判断",
  "The address uses an old proxy port.": "地址里是旧的代理端口。",
  "This diagnostic copy uses the source channel's local proxy.": "这个诊断副本走源渠道的本地代理。",
  "Some backup addresses still point to the local proxy.": "还有备选地址指向本地代理。",
  "Another local proxy on this computer.": "本机的其他代理。",
  "No custom address.": "没有自定义地址。",
  "The address points to another channel's local proxy.": "地址指向别的渠道的本地代理。",
  "The address is a local proxy without matching settings.": "地址是本地代理，但找不到对应设置。",
  "The address is neither the original address nor the local proxy.": "地址既不是原地址，也不是本地代理。",
  "The setting could not be read or is not supported.": "设置读不了或不受支持。",
  "Another address": "别的地址",
  "Not the current channel": "不是当前渠道",
  "config.toml or this channel's local proxy settings could not be read": "config.toml 或本渠道的本地代理设置读不了",
  "Not usable": "用不了",
  "The channel has no key, or does not use the Responses API.": "渠道缺 key，或不是 Responses 协议。",
  "Channel routes could not be read. Refresh to try again.": "渠道路由读不了，可刷新重试。",
  "Restore original address": "改回原地址",
  "Reconnect to the local proxy": "重新接入本地代理",
  "Turn off compatibility processing": "关闭兼容处理",
  "Confirm restore": "确认改回",
  "Confirm reconnect": "确认接入",
  "Confirm turning off": "确认关闭",
  "Retry the same request": "重试同一请求",
  "Desktop and manually launched CLIs will use the original provider address. Region error cleanup will stop for those clients. Managed CLI windows will keep their own local proxy for channel switching.": "Desktop 和手动启动的 CLI 将直连供应商原地址，区域报错也会原样返回。普通托管 CLI 仍通过窗口自己的本机代理切换渠道。",
  "Desktop, manual CLI and CLI Link windows will all use the local proxy, so it must keep running. The original values are recorded for a later restore.": "Desktop、手动 CLI 和 CLI Link 窗口都会经过本地代理，本地代理需要一直运行。改之前会记下原值，供以后改回。",
  "Region error cleanup and automatic startup of this channel proxy will stop. Managed Codex and Claude windows will still use their own local proxy to reach the selected CC Switch address. Disconnect all clients from the channel proxy first.": "此渠道将停用区域报错清理，重启电脑后也不再自动启动渠道代理。普通托管 Codex 和 Claude 窗口仍经各自的本机代理访问 CC Switch 所选地址。请先将所有引用此渠道代理的客户端切回原地址。",
  "Changes the CC Switch database and config.toml. A backup is made first.": "会改 CC Switch 数据库和 config.toml，改前先备份。",
  "Changes the CC Switch database. A backup is made first.": "会改 CC Switch 数据库，改前先备份。",
  "Changes config.toml. A backup is made first.": "会改 config.toml，改前先备份。",
  "supports_websockets has no recorded original value and stays as it is. Normal HTTP streaming still works.": "supports_websockets 没有记录原值，保持现状；普通 HTTP 流式照常可用。",
  "Open Desktop conversations may need a new conversation before they use the new address.": "已打开的 Desktop 对话可能要新开对话才会用新地址。",
  "Restoring the original address...": "正在改回原地址…",
  "Reconnecting to the local proxy...": "正在重新接入本地代理…",
  "Turning off compatibility processing...": "正在关闭兼容处理…",
  "Original address restored.": "已改回原地址。",
  "Reconnected to the local proxy.": "已重新接入本地代理。",
  "Compatibility processing turned off.": "兼容处理已关闭。",
  "Turn on compatibility processing": "开启兼容处理",
  "Confirm turning on": "确认开启",
  "Turning on compatibility processing...": "正在开启兼容处理…",
  "Compatibility processing turned on. To connect Desktop and manual CLI, choose Reconnect to the local proxy.": "兼容处理已开启。要让 Desktop 和手动 CLI 接入，请选择“重新接入本地代理”。",
  "Start compatibility processing for CLI Link windows. To connect Desktop and manual CLI, confirm Reconnect to the local proxy afterwards.": "开启供 CLI Link 窗口使用的兼容处理。要让 Desktop 和手动 CLI 接入，请接着确认“重新接入本地代理”。",
  "Compatibility settings were saved, but the service is not ready. Check Channel diagnostics before reconnecting.": "兼容设置已保存，但服务尚未就绪。重新接入前请先检查渠道诊断。",
  "The route changed while this was waiting. Nothing was written. Check the refreshed route and confirm again.": "等待期间路由变了，什么都没写。请看刷新后的路由再确认。",
  "This request ID was already used with different content.": "这个请求 ID 已用于不同内容。",
  "The panel is read only.": "面板是只读的。",
  "This channel has no local proxy settings.": "这个渠道没有本地代理设置。",
  "Nothing points to the local proxy, so there is nothing to restore.": "没有地方指向本地代理，不用改回。",
  "Every address already points to the local proxy.": "所有地址都已经指向本地代理。",
  "Via the window proxy to the CC Switch address": "经窗口代理发往 CC Switch 地址",
  "Failed (unclassified).": "失败（未分类）。",
  "Nothing was written.": "什么都没写。",
  "Another change to this channel is in progress. Try again shortly.": "这个渠道有别的操作在进行，稍后再试。",
  "The backup before writing failed.": "写前备份失败。",
  "The local proxy could not start.": "本地代理没能启动。",
  "The local proxy is an older version and must restart first.": "本地代理版本旧，要先重启。",
  "The CC Switch database is busy.": "CC Switch 数据库被占用。",
  "Writing the CC Switch database failed and was rolled back.": "CC Switch 数据库写入失败，已回滚。",
  "config.toml could not be written; the CC Switch database needed no change.": "config.toml 没写成；CC Switch 数据库这次不用改。",
  "Only part was written: the CC Switch database changed, but config.toml could not be written.": "只写了一部分：CC Switch 数据库已改，config.toml 没写成。",
  "Only part was written: the CC Switch database changed, but config.toml changed elsewhere meanwhile, so it was left alone.": "只写了一部分：CC Switch 数据库已改，config.toml 在这期间被别处改过，所以没动。",
  "The write could not be confirmed: one side could not be read back.": "写入未确认：有一边写后读不回来。",
  "The write could not be confirmed.": "写入未确认。",
  "Check the refreshed route, then run it again; do not switch channels in CC Switch until it is finished. Finished parts are not repeated.": "请看刷新后的路由再做一次，补完之前不要在 CC Switch 里切换渠道；已完成的部分不会重复写。",
  "CC Switch database: {catalog} · config.toml: {config}": "CC Switch 数据库：{catalog} · config.toml：{config}",
  "Backup {id}": "备份 {id}",
  "written": "已写入",
  "already the target value": "本来就是目标值",
  "not needed": "不需要改",
  "not reached": "没走到这一步",
  "not written": "没写成",
  "unconfirmed": "未确认",
  "The request was not accepted. Nothing was written. Refresh and try again.": "请求没被接受，什么都没写。请刷新后再试。",
  "The panel is read only or its session expired. Nothing was written.": "面板只读或会话已过期，什么都没写。",
  "The result is unconfirmed. Check the refreshed route; retrying the same request is safe.": "结果未确认。请看刷新后的路由；重试同一请求是安全的。",
  "The CC Switch database cannot be read.": "读不到 CC Switch 数据库。",
  "Diagnostic copies are not changed here. Delete the copy in CC Switch.": "诊断副本不在这里改，在 CC Switch 里删掉即可。",
  "The channel has no usable custom address.": "渠道没有可用的自定义地址。",
  "This channel or config.toml is written in a form that cannot be changed field by field.": "这个渠道或 config.toml 的写法没法只改相关字段。",
  "The original address is unknown, so it is not guessed.": "原地址不明，不凭空还原。",
  "Some address is neither the original nor the current local proxy, so it is not overwritten.": "有地址既不是原地址也不是当前本地代理，不覆盖。",
  "Restore the original address first, then reconnect.": "先改回原地址，再重新接入。",
  "Compatibility processing is off, so this channel cannot be reconnected.": "兼容处理是关的，不能重新接入。",
  "The channel address changed after the proxy was set up; reconnecting would send requests to the old address.": "设置本地代理后渠道地址改过，接入会把请求发到旧地址。",
  "Something still points to this local proxy, so compatibility processing stays on.": "还有地方指向这个本地代理，兼容处理不能关。",
  "Cannot confirm whether anything still points to this local proxy, so compatibility processing stays on.": "确认不了还有没有地方指向这个本地代理，兼容处理不能关。",
  "Not available now (unclassified).": "现在不能做（未分类）。",
  "The channel address is already a local proxy address, so it is not recorded as the original address.": "渠道地址本身就是本地代理地址，不会把它记成原地址。",
  "Local outbound redaction": "本地出站脱敏",
  "Antigravity (third-party)": "Antigravity（第三方）",
  "Show manual connection settings": "查看手动接入配置",
  "Set this address in a separate copy. Keep the original authentication.": "在独立副本中设置此地址，保留原认证。",
  "Switch clients back and turn off redaction before stopping the proxy.": "停止服务前，请将客户端切回原渠道并关闭脱敏。",
  "Remove saved references to this proxy before turning off redaction.": "请先移除仍指向此代理的渠道配置或副本，再关闭脱敏。",
  "Could not verify the proxy references. Redaction stays on.": "无法核实代理引用，脱敏仍开启。",
  "Outbound redaction": "本地脱敏",
  "Redacted {count}": "已替换 {count} 处",
  "Checked (0 replaced)": "已检查（0 处）",
};
const node = (tag, text, className) => {
  const value = document.createElement(tag);
  if (text != null) value.textContent = text;
  if (className) value.className = className;
  return value;
};
const button = (text, action) => { const value = node("button", text, "text-action"); value.type = "button"; value.onclick = action; return value; };
const states = { running: "Local proxy running", stopped: "Local proxy stopped", unavailable: "Local proxy unavailable", off: "Diagnostics not configured" };
const problems = { client_disconnected: "Client disconnected", upstream_interrupted: "Upstream interrupted", upstream_timeout: "Upstream timeout",
  upstream_connection_failed: "Upstream connection failed", window_closed: "Window closed" };
const transportNotes = {
  upstream_connection_failed: "The local proxy could not reach the provider. Check the network or proxy node first.",
  upstream_timeout: "The provider did not respond in time, so the local proxy ended the request.",
  upstream_interrupted: "The connection to the provider broke.",
  client_disconnected: "The client disconnected or cancelled before the request finished. This is not an error from the provider or the local proxy.",
  window_closed: "The local proxy stopped, or its window closed, before the request finished.",
};
const startedNotes = {
  upstream_timeout: "The provider started responding, then sent nothing for too long, so the local proxy ended the request.",
  upstream_interrupted: "The connection broke after the provider started responding; the answer may be incomplete.",
  upstream_connection_failed: "The connection to the provider failed after it started responding.",
};
// Closed enums from docs/relay-routing-contract.zh-CN.md §1.3-1.4, in the words the proxy's
// own 502/504 message uses. Anything else, including reason "unknown", shows as Unclassified.
const phases = { connect: "While connecting", tls: "During TLS handshake", awaiting_response: "While waiting for a response",
  response: "While receiving the response" };
const reasons = { refused: "Connection refused", dns_failed: "DNS lookup failed", unreachable: "Network unreachable", timeout: "Timed out",
  reset: "Connection reset", tls_failed: "Certificate or encryption negotiation failed" };
const policyLabels = { cyber_policy: "Cyber policy", misalignment_policy: "Policy refusal", policy_violation: "Policy refusal",
  safety_policy: "Safety policy", content_filter: "Content filter" };
const known = (labels, value) => typeof value === "string" && Object.hasOwn(labels, value) ? labels[value] : null;
const label = (labels, value) => value ? known(labels, value) ?? "Unclassified" : null;
// relay_status is set only when the proxy answered with its own 502/504 JSON; http_status
// only ever holds the provider's status. Records without these fields are not reinterpreted.
const relayStatus = result => [502, 504].includes(result.relay_status) ? result.relay_status : null;

// Forwarded provider errors (only http_status) are never described as proxy failures.
export function transportExplanation(result = {}) {
  const status = Number.isInteger(result.http_status) ? result.http_status : null;
  const problem = known(transportNotes, result.transport_error) ? result.transport_error : null;
  if (relayStatus(result)) {
    // connect and tls end before any request byte is sent; awaiting_response may follow a partial or full send.
    if (["connect", "tls"].includes(result.transport_phase)) return "The request was not sent to the provider. Check the network or proxy node first.";
    if (result.transport_phase === "awaiting_response") return "The request may have reached the provider, but no response came back.";
    // A buffered compatibility 400 that then stalls answers 504 in phase "response".
    return result.transport_phase === "response" && problem ? startedNotes[problem] ?? null : null;
  }
  if (problem) return (status !== null && startedNotes[problem]) || transportNotes[problem];
  if (result.transport_error) return null;
  if (known(policyLabels, result.policy_code)) return "The provider reported a policy refusal.";
  if (status === 429) return "The provider reported rate limiting or high load. The local proxy forwarded it unchanged.";
  if (status >= 500) return "The provider returned a server error (for example overload or high demand). The local proxy forwarded it unchanged.";
  if (status >= 400) return "The provider rejected the request (for example authentication, quota, parameters or region). The local proxy forwarded it unchanged.";
  return result.upstream_error ? "The provider reported an error inside its response." : null;
}
// "Local proxy 502 · Upstream connection failed · During TLS handshake · Connection reset".
// A timeout reason repeats "Upstream timeout", so it is left out there.
function transportOutcome(result, t) {
  const relay = relayStatus(result);
  const reason = result.transport_error === "upstream_timeout" && result.transport_reason === "timeout" ? null : label(reasons, result.transport_reason);
  const policy = known(policyLabels, result.policy_code);
  const labels = [relay ? t("Local proxy {status}", { status: relay }) : null, result.http_status ? `HTTP ${result.http_status}` : null, policy ? t(policy) : result.response_state,
    ...[label(problems, result.transport_error), label(phases, result.transport_phase), reason].map(value => value && t(value))];
  return [...new Set(labels.filter(Boolean))].join(" · ") || t("Not reported");
}

const handoffReasons = {
  external_handoff: "CLI Link handoff is off for this session",
  thresholds_disabled: "Automatic handoff is off", thresholds_invalid: "Invalid handoff thresholds",
  limit_error: "Confirmed session limit or unsupported compaction", below_threshold: "Below threshold", turn_threshold: "Turn threshold reached", token_threshold: "Input threshold reached",
  turn_and_token_threshold: "Both thresholds reached", token_usage_unavailable: "Input count unavailable",
  terminal_unavailable: "Window is not running", terminal_unconfirmed: "Window identity unconfirmed",
  requests_unconfirmed: "Handoff history unavailable", already_requested: "Handoff already requested",
  auto_handoff_limit: "Automatic handoff limit reached", manual_stop: "Manual stop requested", work_waiting: "Pending work",
  activity_unconfirmed: "Activity unconfirmed", not_idle: "Window is busy", claim_unconfirmed: "Task ownership unconfirmed",
  bound_task_inactive: "Linked task is inactive", queue_unconfirmed: "Queue state unconfirmed",
  queue_pending: "Pending delivery", native_unconfirmed: "CLI state unconfirmed", metrics_unconfirmed: "Session data unavailable",
  metrics_changed: "Session changed. Check again.", observation_changed: "Session changed. Check again.",
  terminal_changed: "Session changed. Check again.", session_unavailable: "Session data unavailable",
  rollout_unavailable: "Session log unavailable", rollout_changed: "Session changed. Check again.",
  rollout_too_large: "Session log exceeds the read limit", turn_in_progress: "Turn in progress",
  turn_interrupted: "Turn interrupted", turn_unconfirmed: "Turn status unconfirmed",
};

const ruleLabels = {
  session_turn_limit: "Match · Session limit", unsupported_compact: "Match · Compaction unsupported",
  rate_limit: "No handoff · Rate limit", transport: "No handoff · Connection failure or timeout",
  upstream: "No handoff · Service error", quota: "No handoff · Quota or billing",
  access: "No handoff · Access or policy restriction", no_match: "No matching rule",
  invalid_error: "Invalid error format", too_long: "Error too long to check",
};

// Load the exact matcher before accepting input. The sample never goes to
// an API or into a diagnostic record. Discard the editor with its undo history.
function createRuleTest(t, loadRules) {
  const area = node("div", null, "handoff-rule-test"), toggle = button("", change);
  const verdict = node("p", "", "diagnostic-status");
  verdict.setAttribute("role", "status");
  let owner, pending, editor, label;
  function render() {
    toggle.textContent = t(area.hidden ? "Test handoff rules" : "Close rule test");
    toggle.setAttribute("aria-expanded", String(!area.hidden));
    if (editor) {
      editor.placeholder = t("Paste an error or JSON. Checked only on this page.");
      editor.setAttribute("aria-label", editor.placeholder);
    }
    verdict.textContent = label ? t(label) : "";
    verdict.hidden = !label;
  }
  function close() {
    if (editor) editor.value = "";
    editor = pending = label = null;
    area.replaceChildren();
    area.hidden = true;
    render();
  }
  async function change() {
    if (!area.hidden) return close();
    if (!owner) return;
    const marker = pending = {};
    area.hidden = false;
    render();
    try {
      const { previewCodexRelayError } = await loadRules();
      if (marker !== pending) return;
      const input = editor = node("textarea");
      input.rows = 3;
      input.spellcheck = false;
      input.autocomplete = "off";
      input.setAttribute("autocorrect", "off");
      input.setAttribute("translate", "no");
      input.oninput = () => {
        if (input !== editor) return;
        const result = input.value.trim() && previewCodexRelayError(input.value);
        label = result && known(ruleLabels, result.ruleId ?? result.reason);
        render();
      };
      area.replaceChildren(input, verdict);
      render();
      input.focus();
    } catch {
      if (marker !== pending) return;
      label = "Unable to load rules";
      area.replaceChildren(verdict);
      render();
    }
  }
  function show(record) {
    const next = record && JSON.stringify([record.project, record.id, record.runId, record.nativeSessionId]);
    if (next !== owner) close();
    else render();
    owner = next;
  }
  return { toggle, area, show };
}

// One explicit read for the selected window. Channel refresh and list polling never trigger it.
function handoffEditor(t, isReadOnly, refresh) {
  const form = node("form", null, "diagnostic-actions");
  const enabled = node("input"), caption = node("span"), toggle = node("label"), turns = node("input");
  const label = node("label"), turnCaption = node("span"), hint = node("p", null, "diagnostic-info");
  const save = node("button", null, "text-action"), status = node("span");
  const turnOnly = node("input"), turnOnlyLabel = node("label"), turnOnlyCaption = node("span");
  status.setAttribute("role", "status");
  enabled.type = turnOnly.type = "checkbox";
  turnOnlyLabel.append(turnOnly, turnOnlyCaption);
  Object.assign(turns, { type: "number", min: "10", max: "500", step: "1", placeholder: "111" });
  toggle.append(enabled, caption);
  label.append(turnCaption, turns);
  form.append(toggle, label, turnOnlyLabel, save, status, hint);
  let current, key, saving = false;
  const disabled = () => saving || isReadOnly() || current?.agentType !== "codex" || current.kind === "background"
    || current.handoffOwner !== "cli-link";
  function paint() {
    enabled.disabled = save.disabled = disabled();
    turns.disabled = disabled() || !enabled.checked;
    turnOnlyLabel.hidden = !turns.value;
    turnOnly.disabled = turns.disabled || turnOnlyLabel.hidden;
    turnOnlyCaption.textContent = t("Use the turn threshold only");
    caption.textContent = t("Auto-handoff on limit / no-compact");
    turnCaption.textContent = t("Optional turn threshold (10–500)");
    save.textContent = t("Save auto-handoff");
    hint.textContent = t("Off by default. Reopen for managed control. Leave turns blank for limits only. Review or uncertain delivery stops automation; no automatic retry.");
  }
  enabled.onchange = turns.oninput = paint;
  form.onsubmit = async event => {
    event.preventDefault();
    if (disabled() || !form.reportValidity()) return;
    const record = current, expected = key;
    saving = true;
    paint();
    status.textContent = t("Submitting...");
    try {
      const result = await saveTerminalHandoff(record, { enabled: enabled.checked, onLimitError: !turns.value || !turnOnly.checked,
        maxTurns: turns.value === "" ? null : turns.valueAsNumber });
      if (result?.terminal?.id !== record.id || result.terminal.project !== record.project) throw new Error();
      if (key === expected) { show(result.terminal); status.textContent = t("Auto-handoff settings saved."); }
    } catch {
      if (key === expected) status.textContent = t("Check the saved auto-handoff settings before trying again.");
    } finally {
      saving = false;
      paint();
      await refresh();
    }
  };
  function show(record) {
    current = record;
    const next = record && JSON.stringify([record.project, record.id, record.revision, record.handoffOwner]);
    if (key !== next) {
      key = next;
      enabled.checked = record?.handoffSettings?.enabled === true;
      turns.value = record?.handoffSettings?.maxTurns ?? "";
      turnOnly.checked = record?.handoffSettings?.onLimitError === false;
      status.textContent = "";
    }
    paint();
  }
  return { form, show };
}

export function createHandoffCheck({ t, isReadOnly = () => true, refresh, load = checkTerminalHandoff, loadRules = () => import("/codex-relay-rules.js") }) {
  const element = node("div", null, "diagnostic-actions"), check = button("", inspect);
  const status = node("div", null, "diagnostic-info");
  const rules = createRuleTest(t, loadRules);
  const editor = refresh && handoffEditor(t, isReadOnly, refresh);
  if (editor) element.append(editor.form);
  status.setAttribute("role", "status");
  element.append(check, rules.toggle, status, rules.area);
  let target, key, loading, result, language;
  function render() {
    language = document.documentElement.lang;
    check.disabled = !target || loading || !!editor && (!target.nativeSessionId || isReadOnly());
    check.textContent = t(loading ? "Checking handoff…" : "Check handoff");
    status.replaceChildren();
    if (!result) return;
    const { metrics, thresholds, reason } = result;
    if (metrics) {
      const number = value => Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString(language || undefined) : t("No data");
      const count = (value, limit) => number(value) + (limit == null ? "" : " / " + number(limit));
      const turns = metrics.turnsConfidence === "incomplete" ? t("Incomplete turn history")
        : metrics.turnsConfidence === "estimated" ? t("Estimated turns") + " " + number(metrics.turns)
        : t("Completed turns") + " " + count(metrics.turns, thresholds?.maxTurns);
      status.append(node("p", turns + " · " + t("Last input tokens") + " " + count(metrics.lastInputTokens, thresholds?.maxInputTokens)));
      if (reason === "metrics_unconfirmed" && !metrics.reason && ["estimated", "incomplete"].includes(metrics.turnsConfidence)) return;
    }
    const detail = known(handoffReasons, metrics?.reason);
    const state = known(handoffReasons, reason) ?? "Unable to check handoff.";
    status.append(node("p", detail && state !== detail
      ? (reason === "metrics_unconfirmed" ? t(detail) : t(state) + " · " + t(detail)) : t(state)));
  }
  async function inspect() {
    if (!target || loading) return;
    const current = target;
    loading = true;
    result = null;
    render();
    let response;
    try { response = await load(current); }
    catch (error) { response = { reason: error?.code === "terminal_changed" ? "terminal_changed" : "diagnostics_unavailable" }; }
    if (current !== target) return;
    result = response;
    loading = false;
    render();
  }
  function show(record) {
    editor?.show(record);
    const next = record && JSON.stringify([record.project, record.id, record.runId, record.nativeSessionId,
      record.revision, record.status, record.activity?.updatedAt]);
    if (key === next && language === document.documentElement.lang) return;
    rules.show(record);
    if (key !== next) {
      key = next;
      target = record && { id: record.id, project: record.project, runId: record.runId, nativeSessionId: record.nativeSessionId };
      result = null;
      loading = false;
    }
    element.hidden = !target;
    render();
  }
  return { element, show };
}

export function createDiagnosticRecords({ t, load, isBusy = () => false, conversation = false }) {
  let snapshot, generation = 0, loading = false, failed = false, language;
  let receivingTurn = null, onlyReceivingTurn = false;
  const element = node("div", null, "diagnostic-records"), status = node("p", "", "diagnostic-status"), controls = node("div", null, "diagnostic-actions");
  const compatibility = node("p", "", "diagnostic-status");
  const filter = node("select"), info = node("div", null, "diagnostic-info"), list = node("div", null, "diagnostic-list");
  status.setAttribute("role", "status");
  const refreshButton = button("", () => refresh()), download = button("", () => {
    const rows = visible();
    const url = URL.createObjectURL(new Blob([rows.map(row => JSON.stringify(row)).join("\n") + "\n"], { type: "application/x-ndjson" }));
    const anchor = node("a"); anchor.href = url; anchor.download = "cli-link-diagnostic-metadata.jsonl"; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  controls.append(refreshButton, filter, download); element.append(status, compatibility, controls, info, list);
  filter.onchange = () => {
    if (conversation) onlyReceivingTurn = filter.value === "turn";
    render();
  };
  const visible = () => {
    const rows = snapshot?.records ?? [];
    if (conversation) return onlyReceivingTurn ? rows.filter(row => row.turnId === receivingTurn) : rows;
    return rows.filter(row => !filter.value || (filter.value === "unconfirmed" ? !row.sessionId : row.sessionId === filter.value));
  };
  function render() {
    language = document.documentElement.lang;
    refreshButton.textContent = t("Refresh"); refreshButton.disabled = loading || isBusy();
    download.textContent = t("Export visible metadata");
    filter.hidden = conversation ? !(receivingTurn && snapshot?.serviceId) : !(snapshot?.records?.length);
    download.hidden = !(snapshot?.records?.length);
    filter.setAttribute("aria-label", t(conversation && receivingTurn ? "Filter requests by turn" : "Filter by conversation"));
    status.textContent = t(loading || isBusy() ? "Loading diagnostic records..." : failed ? "Diagnostic records could not be read. Refresh to check the service." : states[snapshot?.state] ?? "Diagnostics not configured");
    compatibility.hidden = conversation || !snapshot || snapshot.replayCompatibility === undefined;
    compatibility.textContent = t(snapshot?.replayCompatibility
      ? snapshot.state === "running" && snapshot.replayCompatibilityVersion === 1 ? "Compatibility processing enabled" : "Compatibility processing is waiting for the service"
      : "Compatibility processing is not enabled for this channel");
    const chosen = conversation ? (onlyReceivingTurn ? "turn" : "") : filter.value;
    const options = conversation ? [["", t("All requests in this conversation")], ["turn", t("Requests from the receiving turn")]]
      : [["", t("All recorded requests")], ["unconfirmed", t("Unconfirmed conversation")],
        ...[...new Set((snapshot?.records ?? []).map(row => row.sessionId).filter(Boolean))].map(id => [id, id])];
    filter.replaceChildren(...options.map(([id, title]) => {
      const option = node("option", title); option.value = id; return option;
    }));
    if ([...filter.options].some(option => option.value === chosen)) filter.value = chosen;
    info.replaceChildren();
    if (snapshot) {
      if (snapshot.replayCompatibility && !conversation) {
        info.append(node("p", t("Connected clients keep compatibility processing when this page is closed or recording is paused. Enable each conversation's Recovery guard to continue automatically after supported errors.")));
        info.append(node("p", t("Only clients using this local channel route are covered. Separate homes, profiles or explicit addresses need their own connection check."), "muted"));
      }
      if (snapshot.enabledThreads && !conversation) info.append(node("p", t("Recording enabled for {count} Desktop conversations", { count: snapshot.enabledThreads.length })));
      else if (snapshot.supported === false) info.append(node("p", t(snapshot.reason === "google_account"
        ? "Google account requests are handled by Antigravity." : "Request diagnostics are unavailable for Magpie.")));
      else if (snapshot.enabled !== undefined) info.append(node("p", t(snapshot.enabled ? "Recording enabled" : "Recording paused")));
      if (snapshot.replayCompatibility && snapshot.state === "running" && !loading && !failed && !isBusy()) {
        const repair = snapshot.responseTextRepairSupported;
        info.append(node("p", t(repair === true ? "This proxy supports text message repair." : repair === false
          ? "Text message repair is unsupported by this proxy." : "Text message repair support is unconfirmed for this proxy.")));
      }
      if (snapshot.serviceId && snapshot.state === "running" && !loading && !failed && !isBusy()) {
        const capability = snapshot.messageEventCapture;
        info.append(node("p", t(capability === true ? "This proxy supports recording message event positions."
          : capability === false ? "This proxy does not support recording message event positions."
          : "Message event recording support is unconfirmed for this proxy.")));
        if (conversation) {
          const route = snapshot.lastResponseRoute;
          const text = route ? t(route.matches ? "Last observed Responses request: this proxy · {time}" : "Last observed Responses request: another route · {time}",
            { time: new Date(route.at).toLocaleString(language) }) : t("This conversation’s last request route is unconfirmed.");
          info.append(node("p", text, "muted"));
        }
      }
      if (snapshot.pid && !conversation) info.append(node("p", t("Proxy PID {pid} · Port {port} · In flight {count}", { pid: snapshot.pid, port: snapshot.port ?? "?", count: snapshot.inflight ?? "?" }), "muted"));
      if (snapshot.currentRun === false) info.append(node("p", t("Previous run records"), "muted"));
      if (snapshot.storageFailed) info.append(node("p", t("Disk writes failed. The current service may still hold recent records in memory."), "form-error"));
      if (snapshot.droppedRecords) info.append(node("p", t("Older records discarded: {count}", { count: snapshot.droppedRecords }), "muted"));
      if (snapshot.passedWithoutRecording && !conversation) info.append(node("p", t("Forwarded without recording: {count}", { count: snapshot.passedWithoutRecording }), "muted"));
      // storagePath is a local file path and stays off the page (relay contract §0).
    }
    list.replaceChildren();
    const rows = visible();
    download.disabled = !rows.length || loading;
    if (!rows.length && !loading && !failed && onlyReceivingTurn && snapshot?.serviceId)
      list.append(node("p", t("No request in the available records matches this turn ID."), "muted"));
    else if (!rows.length && !loading && !failed && (snapshot?.enabled === false || snapshot?.state === "running"))
      list.append(node("p", t(snapshot?.enabled === false && !conversation ? "Channel diagnostics are off. Enable them in this window's next launch settings." : "No diagnostic records yet."), "muted"));
    for (const row of rows.slice().reverse()) {
      const result = row.result ?? {}, card = node("article", null, "diagnostic-record"), heading = node("div", null, "diagnostic-record-heading");
      heading.append(node("strong", row.at ?? ""), node("span", row.channel?.name ?? "", "muted"));
      const association = row.windowAssociation === "runner" ? "Runner-owned window"
        : row.windowAssociation === "request_header" ? "Matched request header"
          : row.windowAssociation === "subagent" ? "Codex subagent" : "Unconfirmed conversation";
      card.append(heading);
      if (!conversation || row.windowAssociation === "subagent")
        card.append(node("p", `${t(association)}${row.sessionId ? " · " + row.sessionId : ""}`, "diagnostic-path"));
      if (row.taskId) card.append(node("p", `${row.taskId} · ${row.attempt ?? "?"}`, "muted"));
      const values = node("dl", null, "diagnostic-values");
      const pair = (label, value) => { const group = node("div"); group.append(node("dt", t(label)), node("dd", value)); values.append(group); };
      const protocol = row.channel?.protocol;
      const sentEffort = row.request?.reasoning?.effort ?? row.request?.reasoning_effort;
      pair("Sent", `${row.request?.model ?? t("Not reported")}${sentEffort ? " · " + sentEffort : ""}`);
      if (["messages", "gemini"].includes(protocol)) {
        if (row.request?.thinking_budget_tokens !== undefined) pair("Thinking budget", String(row.request.thinking_budget_tokens));
        else if (row.request?.thinking_mode) pair("Thinking mode", row.request.thinking_mode);
        if (result.response_model) pair("Returned model", result.response_model);
        if (result.stop_reason) pair("Stop reason", result.stop_reason);
      } else {
        pair("First response", result.response_first_reasoning_effort ?? t("Not reported"));
        pair("Final response", result.response_terminal_received ? result.response_final_reasoning_effort ?? t("Not reported") : t("No final event"));
      }
      pair("Transport and outcome", transportOutcome(result, t));
      if (result.response_text_repaired === true || onlyReceivingTurn && result.response_text_repaired === false)
        pair("Text stream", t(result.response_text_repaired ? "Missing message events restored" : "Forwarded without repair"));
      if (row.request?.outbound_redaction_applied === true) {
        const count = row.request.outbound_redactions ?? 0;
        pair("Outbound redaction", count > 0 ? t("Redacted {count}", { count }) : t("Checked (0 replaced)"));
      }
      const note = transportExplanation(result);
      const details = node("details"); details.append(node("summary", t("More metadata")));
      if (row.request?.history) {
        const history = row.request.history, counts = node("dl", null, "diagnostic-values");
        const count = (label, value) => { const group = node("div"); group.append(node("dt", t(label)), node("dd", value)); counts.append(group); };
        for (const [key, label] of [["user_inputs", "User inputs in request"], ["assistant_groups", "Assistant reply groups"],
          ["tool_calls", "Tool calls in request"], ["tool_results", "Tool results in request"], ["tool_definitions", "Tool definitions"]])
          if (Number.isSafeInteger(history[key]) && history[key] >= 0) count(label, String(history[key]));
        if (typeof history.instructions_present === "boolean") count("Instructions in request", t(history.instructions_present ? "Included" : "Not included"));
        const sources = [history.server_context === true ? t("Server-linked history") : "", history.compacted === true ? t("Compaction included") : ""].filter(Boolean);
        if (sources.length) count("History source", sources.join(" · "));
        details.append(counts);
      }
      details.append(node("pre", JSON.stringify(row, null, 2)));
      card.append(values, ...(note ? [node("p", t(note), "muted")] : []), details); list.append(card);
    }
  }
  async function refresh() {
    if (loading || isBusy()) return;
    const current = ++generation; loading = true; failed = false; render();
    try { const value = await load(); if (current !== generation) return; snapshot = value; }
    catch { if (current === generation) failed = true; }
    finally { if (current === generation) { loading = false; render(); } }
  }
  return { element, refresh, set(value) { generation++; loading = false; failed = false; snapshot = value; render(); },
    setReceivingTurn(id) {
      if (receivingTurn === id) return;
      receivingTurn = id; onlyReceivingTurn = Boolean(id); render();
    },
    reset() { generation++; snapshot = null; loading = false; failed = false; render(); },
    translate() { if (language !== document.documentElement.lang) render(); } };
}

export function createDesktopConversationDiagnostics({ t, openSettings, loadDelivery = target => readDesktopDelivery(target),
  loadCatalog = threadId => readDesktopDiagnostics(threadId, { servicesOnly: true }), loadRecords = readDesktopDiagnosticRecords }) {
  let target = null, generation = 0, chosen = "", services = [], loaded = false;
  const element = node("div", null, "desktop-conversation-diagnostics");
  const actions = node("div", null, "diagnostic-actions"), channel = node("select");
  const receipt = node("p", null, "muted");
  receipt.setAttribute("role", "status");
  const scope = node("select");
  let delivery = null, reading = false, sources = [], selectedSource = null;
  const sourceKey = source => source ? `${source.project}:${source.agentId}` : "";
  function selectSource(source) {
    selectedSource = source?.agentId && target?.threadId
      ? { project: source.project, agentId: source.agentId, threadId: target.threadId } : null;
    reading = false; delivery = null;
  }
  async function inspect(options = {}) {
    if (reading || !selectedSource) return;
    const selected = selectedSource;
    reading = true; paint();
    try { const result = await loadDelivery({ ...selected, ...options }); if (selectedSource === selected) delivery = result; }
    catch { if (selectedSource === selected) delivery = { state: "unavailable" }; }
    finally { if (selectedSource === selected) { reading = false; paint(); } }
  }
  const check = button("", () => inspect());
  const direct = button("", () => inspect({ source: "direct" }));
  const previous = button("", () => {
    if (delivery?.turn?.previousDirectItemId) return inspect({ source: "direct", turnId: delivery.turn.id, itemId: delivery.turn.previousDirectItemId });
    if (delivery?.turn?.previousDirectTurnId) return inspect({ source: "direct", turnId: delivery.turn.previousDirectTurnId });
    if (delivery?.previousReceiptId) return inspect({ receiptId: delivery.previousReceiptId });
  });
  const settings = button("", () => openSettings({ ...target, channelId: services.find(row => row.serviceId === chosen)?.channel.id }));
  const records = createDiagnosticRecords({ t, conversation: true, load: async () => {
    const current = generation, threadId = target?.threadId;
    if (!threadId) return null;
    const catalog = await loadCatalog(threadId);
    if (generation !== current) return null;
    services = catalog.services;
    const configured = services.filter(row => row.enabledThreads.includes(threadId));
    if (!services.some(row => row.serviceId === chosen)) chosen = configured.length === 1 ? configured[0].serviceId : "";
    paint();
    if (!chosen) return { state: "off", records: [] };
    return loadRecords(chosen, threadId);
  } });
  function paint() {
    channel.setAttribute("aria-label", t("Record source"));
    channel.replaceChildren(...[["", t("Choose a record source")], ...services.map(row => [row.serviceId, row.channel.name])].map(([id, title]) => {
      const option = node("option", title); option.value = id; return option;
    }));
    channel.value = chosen; channel.hidden = !services.length;
    settings.textContent = t("Diagnostic settings"); settings.disabled = !target?.threadId;
    scope.setAttribute("aria-label", t("Notification binding")); scope.hidden = sources.length < 2;
    scope.replaceChildren(...sources.map(source => {
      const sharedProject = sources.some(other => other !== source && other.project === source.project);
      const option = node("option", sharedProject ? `${source.project} · ${source.agentId}` : source.project);
      option.value = sourceKey(source); return option;
    }));
    scope.value = sourceKey(selectedSource);
    check.textContent = t("Check last CLI Link notification"); check.hidden = !selectedSource; check.disabled = reading;
    direct.textContent = t("Check last incoming chat message"); direct.hidden = !selectedSource; direct.disabled = reading;
    previous.textContent = t(delivery?.source !== "direct" ? "Previous notification"
      : delivery.turn?.itemId ? "Previous incoming chat message" : "Previous turn with a chat message");
    previous.hidden = !delivery?.previousReceiptId && !delivery?.turn?.previousDirectTurnId && !delivery?.turn?.previousDirectItemId;
    receipt.hidden = !delivery && !reading;
    if (reading) receipt.textContent = t("Reading notification receipt…");
    else if (delivery) {
      const turn = delivery.turn;
      const state = turn ? { inProgress: "The receiving turn is running.", completed: "The receiving turn ended.",
        interrupted: "The receiving turn was interrupted.", failed: "The receiving turn failed." }[turn.status]
        : delivery.source === "direct" ? "Recent incoming chat message unconfirmed."
        : { none: "No notification on record.", sent: "Desktop accepted the notification. Receiving turn unconfirmed.",
          unavailable: "Notification receipt unavailable." }[delivery.state];
      const activity = turn && ({ reply: turn.finalReplyRecorded === false ? "Assistant messages recorded after receipt. The turn ended without a final reply."
          : delivery.source === "direct" ? "Assistant message recorded in the receiving chat." : "Assistant reply recorded after receipt.",
        action: turn.finalReplyRecorded === false ? "Tool activity recorded after receipt. The turn ended without a final reply." : "Tool activity recorded after receipt.",
        none_recorded: "No assistant reply or tool action recorded after receipt.", unconfirmed: "Assistant activity unconfirmed." }[turn.activity]);
      const at = turn?.receivedAt ?? delivery.at;
      const ended = turn?.status === "completed" && turn.completedAt;
      const arrival = { first_recorded_item: "This was the first recorded item in the turn.", after_tool_activity: "The turn already had tool activity." }[turn?.arrival];
      receipt.textContent = [at && t(turn ? "Received at {time}." : "Send started at {time}.", { time: new Date(at).toLocaleString(document.documentElement.lang) }),
        ended ? t("Turn ended at {time}.", { time: new Date(ended).toLocaleString(document.documentElement.lang) }) : t(state || "Notification delivery unconfirmed."),
        arrival && t(arrival), activity && t(activity), turn?.nextInputAt && t("Activity shown up to the next input at {time}.", { time: new Date(turn.nextInputAt).toLocaleString(document.documentElement.lang) }),
        turn?.clientError === "output_text_delta_without_active_item" && t("Codex reported a text fragment with no active message.")].filter(Boolean).join(" ");
    } else receipt.textContent = "";
    records.setReceivingTurn(delivery?.turn?.id ?? null);
    records.translate();
  }
  channel.onchange = () => { generation++; chosen = channel.value; records.reset(); void records.refresh(); };
  scope.onchange = () => { selectSource(sources.find(source => sourceKey(source) === scope.value)); paint(); };
  actions.append(channel, settings, scope, check, direct); element.append(actions, receipt, previous, records.element); paint();
  return { element,
    setTarget(value, associations) {
      const next = value?.threadId && value?.agentId ? associations ?? [value] : [];
      if (value?.threadId === target?.threadId && value?.project === target?.project && value?.agentId === target?.agentId
        && next.length === sources.length && next.every((source, i) => sourceKey(source) === sourceKey(sources[i]))) return;
      generation++; target = value; chosen = ""; services = []; loaded = false; sources = next;
      selectSource(value); records.reset(); paint();
    },
    activate() { if (!loaded) { loaded = true; void records.refresh(); } paint(); },
    reset() { generation++; target = null; chosen = ""; services = []; sources = []; loaded = false; selectSource(null); records.reset(); paint(); },
    translate: paint,
  };
}

// Closed enums from docs/relay-routing-contract.zh-CN.md §2. Unlisted values show as Unclassified.
const routeStates = { relay: "Through the local proxy", direct: "Direct to the original address", none: "Not connected", unknown: "Cannot determine" };
const routeDetails = { port_mismatch: "The address uses an old proxy port.", copy_relay: "This diagnostic copy uses the source channel's local proxy.",
  endpoint_leftover: "Some backup addresses still point to the local proxy.", local_proxy: "Another local proxy on this computer.",
  no_base_url: "No custom address.", foreign_relay: "The address points to another channel's local proxy.",
  orphan_relay: "The address is a local proxy without matching settings.", upstream_changed: "The address is neither the original address nor the local proxy.",
  unrecognized: "The setting could not be read or is not supported." };
const clientRoutes = { relay: "Through the local proxy", direct: "Direct to the original address", other: "Another address",
  not_selected: "Not the current channel", unknown: "config.toml or this channel's local proxy settings could not be read" };
// The route plan describes the selected channel. Managed windows still use their own proxy for hot switching.
const bridgeRoutes = { relay: "Through the local proxy", direct: "Via the window proxy to the CC Switch address", unavailable: "Not usable" };
const routeReasons = { catalog_unavailable: "The CC Switch database cannot be read.",
  diagnostic_copy: "Diagnostic copies are not changed here. Delete the copy in CC Switch.",
  channel_unsupported: "The channel has no usable custom address.",
  config_unsupported: "This channel or config.toml is written in a form that cannot be changed field by field.",
  original_unknown: "The original address is unknown, so it is not guessed.",
  route_unknown: "Some address is neither the original nor the current local proxy, so it is not overwritten.",
  compatibility_off: "Compatibility processing is off, so this channel cannot be reconnected.",
  upstream_changed: "The channel address changed after the proxy was set up; reconnecting would send requests to the old address.",
  route_in_use: "Something still points to this local proxy, so compatibility processing stays on.",
  route_unverified: "Cannot confirm whether anything still points to this local proxy, so compatibility processing stays on.",
  request_conflict: "This request ID was already used with different content.", read_only: "The panel is read only.",
  relay_not_configured: "This channel has no local proxy settings.", not_routed: "Nothing points to the local proxy, so there is nothing to restore.",
  already_routed: "Every address already points to the local proxy." };
const failedReasons = { lock_busy: "Another change to this channel is in progress. Try again shortly.", backup_failed: "The backup before writing failed.",
  relay_start_failed: "The local proxy could not start.", relay_restart_required: "The local proxy is an older version and must restart first.",
  catalog_busy: "The CC Switch database is busy.", catalog_write_failed: "Writing the CC Switch database failed and was rolled back.",
  active_config_write_failed: "config.toml could not be written; the CC Switch database needed no change." };
const partialReasons = { active_config_write_failed: "Only part was written: the CC Switch database changed, but config.toml could not be written.",
  active_config_changed: "Only part was written: the CC Switch database changed, but config.toml changed elsewhere meanwhile, so it was left alone.",
  unconfirmed: "The write could not be confirmed: one side could not be read back." };
const writtenStates = { written: "written", unchanged: "already the target value", skipped: "not needed", not_attempted: "not reached",
  failed: "not written", unconfirmed: "unconfirmed" };
// Nothing to do here, so the button is hidden; a diagnostic copy still says where to change it.
const hiddenReasons = ["not_routed", "already_routed", "relay_not_configured", "diagnostic_copy"];
const intentText = {
  restore: { action: "Restore original address", confirm: "Confirm restore", working: "Restoring the original address...", done: "Original address restored.",
    impact: "Desktop and manually launched CLIs will use the original provider address. Region error cleanup will stop for those clients. Managed CLI windows will keep their own local proxy for channel switching." },
  reconnect: { action: "Reconnect to the local proxy", confirm: "Confirm reconnect", working: "Reconnecting to the local proxy...", done: "Reconnected to the local proxy.",
    impact: "Desktop, manual CLI and CLI Link windows will all use the local proxy, so it must keep running. The original values are recorded for a later restore." },
  close: { action: "Turn off compatibility processing", confirm: "Confirm turning off", working: "Turning off compatibility processing...", done: "Compatibility processing turned off.",
    impact: "Region error cleanup and automatic startup of this channel proxy will stop. Managed Codex and Claude windows will still use their own local proxy to reach the selected CC Switch address. Disconnect all clients from the channel proxy first." },
  enable: { action: "Turn on compatibility processing", confirm: "Confirm turning on", working: "Turning on compatibility processing...",
    done: "Compatibility processing turned on. To connect Desktop and manual CLI, choose Reconnect to the local proxy.",
    impact: "Start compatibility processing for CLI Link windows. To connect Desktop and manual CLI, confirm Reconnect to the local proxy afterwards." },
};

// Diagnostics configure errors, shared by recording changes and turning compatibility off (§3).
const diagnosticErrors = { revision_conflict: "Diagnostic settings changed. Refresh and try again.",
  diagnostics_copy_active: "Select the original channel before updating an active diagnostic copy.",
  diagnostics_channel_changed: "The source channel changed. Prepare a new diagnostic connection before using it.",
  diagnostics_in_use: "Stop recording all conversations and switch back to the original channel before stopping this proxy.",
  diagnostics_route_in_use: routeReasons.route_in_use, diagnostics_route_unverified: routeReasons.route_unverified,
  diagnostics_upstream_is_relay: "The channel address is already a local proxy address, so it is not recorded as the original address." };
// Only the origin is shown, even if a path or credentials are ever sent.
const origin = value => {
  try { const url = new URL(value); return /^https?:$/.test(url.protocol) ? url.origin : null; } catch { return null; }
};
const unconfirmed = "The result is unconfirmed. Check the refreshed route; retrying the same request is safe.";
// Write results (§2.7). Only "completed" reads as success; partial is never shown as done.
function routeNotice(t, response, done) {
  const reason = response?.reason;
  if (response?.outcome === "completed") return { lines: [t(done)] };
  if (response?.outcome === "conflict") return { lines: [t("The route changed while this was waiting. Nothing was written. Check the refreshed route and confirm again.")] };
  if (response?.outcome === "rejected") return { lines: [t(known(routeReasons, reason) ?? "Not available now (unclassified)."), t("Nothing was written.")] };
  if (response?.outcome === "failed") {
    return { lines: [t(known(failedReasons, reason) ?? "Failed (unclassified)."), t("Nothing was written.")], retry: reason === "lock_busy" };
  }
  if (response?.outcome === "partial") {
    const state = value => t(known(writtenStates, value) ?? "Unclassified");
    const backup = typeof response.backupId === "string" && /^[\w.-]{1,80}$/.test(response.backupId) ? t("Backup {id}", { id: response.backupId }) : null;
    return { lines: [t(known(partialReasons, reason) ?? "The write could not be confirmed."),
      t("Check the refreshed route, then run it again; do not switch channels in CC Switch until it is finished. Finished parts are not repeated."),
      t("CC Switch database: {catalog} · config.toml: {config}", { catalog: state(response.written?.catalog), config: state(response.written?.activeConfig) }),
      backup].filter(Boolean) };
  }
  return { lines: [t(unconfirmed)], retry: true };
}
// Non-200 replies: 4xx (the contract names 400, 403, 413 and 415) guarantee nothing was written; anything else is unconfirmed.
function routeError(t, error) {
  if (error?.status === 403 || error?.message === "Dashboard is read only") return { lines: [t("The panel is read only or its session expired. Nothing was written.")] };
  if (error?.status >= 400 && error?.status < 500) return { lines: [t("The request was not accepted. Nothing was written. Refresh and try again.")] };
  return { lines: [t(unconfirmed)], retry: true };
}
const closeError = (t, error) => known(diagnosticErrors, error?.code) ? { lines: [t(diagnosticErrors[error.code])] } : routeError(t, error);

const asArray = value => Array.isArray(value) ? value : [];

// Route block for the selected channel (§2). Every write is confirmed first, ends with one
// notice, then re-reads the list; a retry reuses the same request and requestId (§2.8).
export function createChannelRoutes({ t, load, write, configureCompatibility, isReadOnly, isBusy = () => false, onBusy = () => {}, afterChange = () => {} }) {
  let data = null, channelId = "", pending = null, working = null, notice = null, last = null, loading = false, failed = false, turn = 0;
  const element = node("div", null, "channel-route"), values = node("dl", null, "diagnostic-values"), actions = node("div", null, "diagnostic-actions");
  const hints = node("div"), confirmBox = node("div", null, "diagnostic-stop"), status = node("div", null, "diagnostic-status");
  const coverage = node("p", "", "diagnostic-status");
  status.setAttribute("role", "status"); element.append(values, actions, hints, confirmBox, status, coverage);
  const selectedRow = () => asArray(data?.channels).find(row => row?.id === channelId) ?? null;
  const locked = () => Boolean(working) || loading || isBusy() || isReadOnly() || data?.readOnly === true;
  const allowed = (row, intent) => intent === "enable" ? row.kind === "source" && row.relay?.replayCompatibility === false
    : (intent === "close" ? row.relay?.compatibilityClose : row[intent])?.allowed === true;
  const request = (row, intent) => intent === "close" || intent === "enable"
    ? { channelId: row.id, threadIds: [], enabled: false, replayCompatibility: intent === "enable", expectedRevision: row.relay.revision, requestId: crypto.randomUUID() }
    : { channelId: row.id, intent, expectedRouteRevision: row.routeRevision, requestId: crypto.randomUUID() };
  async function refresh() {
    if (working) return; // run() re-reads once the write has ended.
    const current = ++turn;
    loading = true; paint();
    try {
      const value = await load();
      if (current === turn) { data = value; failed = false; }
    } catch (error) {
      // An older backend without this endpoint answers 404: the block stays hidden.
      if (current === turn) { data = null; failed = error?.status !== 404; }
    } finally { if (current === turn) { loading = false; paint(); } }
  }
  async function run(job) {
    if (working || locked()) return;
    working = job; pending = null; notice = null; last = job; paint(); onBusy(true);
    try {
      if (job.intent === "close" || job.intent === "enable") {
        const response = await configureCompatibility(job.input);
        notice = { lines: [t(response?.serviceError ? "Compatibility settings were saved, but the service is not ready. Check Channel diagnostics before reconnecting." : intentText[job.intent].done)] };
      }
      else notice = routeNotice(t, await write(job.input), intentText[job.intent].done);
    } catch (error) { notice = (job.intent === "close" || job.intent === "enable" ? closeError : routeError)(t, error); }
    finally {
      working = null; paint(); onBusy(false); afterChange();
      await refresh();
    }
  }
  function select(id) {
    if (working || id === channelId) return;
    channelId = id; pending = null; notice = null; last = null; paint();
  }
  function paint() {
    const row = selectedRow(), lines = working ? [t(intentText[working.intent].working)] : [...(notice?.lines ?? [])];
    if (!working && failed) lines.push(t("Channel routes could not be read. Refresh to try again."));
    for (const part of [values, actions, hints, confirmBox, status]) part.replaceChildren();
    for (const line of lines) status.append(node("p", line));
    element.hidden = !channelId || !row && !lines.length;
    values.hidden = actions.hidden = hints.hidden = !row; confirmBox.hidden = !row || !pending;
    coverage.hidden = loading || !row || row.kind !== "source";
    if (!row) return;
    // A selected diagnostic copy uses its source relay. A running service by
    // itself is not evidence that Desktop points there, let alone sent a turn.
    const copy = asArray(data.channels).find(item => item?.kind === "diagnostic_copy" && item.sourceId === row.id && item.isCurrent);
    const desktop = (copy ?? row).clients?.desktop;
    coverage.textContent = t(desktop === "direct" ? "Desktop connects directly. Encrypted history errors cannot be repaired on this route."
      : !row.relay?.replayCompatibility ? "This proxy does not repair encrypted history yet."
      : row.relay.state !== "running" || row.relay.replayCompatibilityVersion !== 1 ? "Compatibility processing is waiting for the service"
      : desktop === "relay" ? "Desktop points to the running compatibility proxy. Check the conversation's last request to confirm use."
      : "Compatibility is ready, but Desktop use is unconfirmed. Reconnect or select the diagnostic copy in CC Switch.");
    const pair = (name, value, detail) => {
      const group = node("div"), text = node("dd", value);
      if (detail) text.append(node("span", detail, "channel-route-detail"));
      group.append(node("dt", t(name)), text); values.append(group);
    };
    const detail = label(routeDetails, row.routeDetail);
    pair("Route", t(label(routeStates, row.route) ?? "Unclassified"), detail && t(detail));
    pair("Original address", origin(row.upstream) ?? t("Not recorded"));
    pair("Desktop and manual CLI", t(label(clientRoutes, row.clients?.desktop) ?? "Unclassified"));
    pair("CLI Link windows", t(label(bridgeRoutes, row.clients?.bridgeCli) ?? "Unclassified"),
      row.clients?.bridgeCli === "unavailable" ? t("The channel has no key, or does not use the Responses API.") : null);
    const notes = new Set();
    for (const intent of ["restore", "reconnect", "close", "enable"]) {
      const reason = (intent === "close" ? row.relay?.compatibilityClose : row[intent])?.reason;
      // Turning compatibility off is offered only after Desktop and manual CLI left the proxy (§2.10).
      if (intent === "enable" ? !allowed(row, intent) : intent === "close" ? row.relay?.replayCompatibility !== true || row.route === "relay" : hiddenReasons.includes(reason)) {
        if (reason === "diagnostic_copy") notes.add(t(routeReasons.diagnostic_copy));
        continue;
      }
      const open = allowed(row, intent);
      if (!open && reason !== "read_only") notes.add(t(intent === "reconnect" && row.routeDetail === "port_mismatch"
        ? "Restore the original address first, then reconnect." : known(routeReasons, reason) ?? "Not available now (unclassified)."));
      const control = button(t(intentText[intent].action), () => { pending = intent; notice = null; paint(); });
      control.disabled = !open || locked() || Boolean(pending); actions.append(control);
    }
    if (notice?.retry && last) {
      const retry = button(t("Retry the same request"), () => run(last));
      retry.disabled = locked() || Boolean(pending); actions.append(retry);
    }
    for (const text of notes) hints.append(node("p", text, "muted"));
    if (!pending) return;
    const plan = pending === "close" || pending === "enable" ? null : row[pending], steps = new Set(asArray(plan?.writes));
    const writes = steps.has("catalog") && steps.has("activeConfig") ? "Changes the CC Switch database and config.toml. A backup is made first."
      : steps.has("catalog") ? "Changes the CC Switch database. A backup is made first." : steps.has("activeConfig") ? "Changes config.toml. A backup is made first." : null;
    for (const text of [intentText[pending].impact, writes,
      pending === "restore" && asArray(plan?.kept).includes("supports_websockets") ? "supports_websockets has no recorded original value and stays as it is. Normal HTTP streaming still works." : null,
      steps.has("activeConfig") ? "Open Desktop conversations may need a new conversation before they use the new address." : null].filter(Boolean)) confirmBox.append(node("p", t(text)));
    const yes = button(t(intentText[pending].confirm), () => run({ intent: pending, input: request(row, pending) }));
    yes.disabled = locked() || !allowed(row, pending);
    confirmBox.append(yes, button(t("Cancel"), () => { pending = null; paint(); }));
  }
  return { element, paint, refresh, select, busy: () => Boolean(working) };
}

// No fallback that would put the text on the page to copy by hand.
async function copyText(text) {
  try { if (typeof text !== "string" || !text) return false; await navigator.clipboard.writeText(text); return true; }
  catch { return false; }
}

export function createDesktopDiagnosticsPanel({ t, project, isReadOnly }) {
  let dialog, catalog, selected = new Set(), scope, busy = false, loading = false, generation = 0, state;
  let channel, query, list, status, records, count, connectionBox, agree, stopBox, disconnected, routes, preferredChannel, redactToggle;
  let guidance, more, proxyState, connectionHelp, connectionPreview, stopHelp, setup, includeReplay;
  const channels = new Map();
  const controls = {};
  const service = () => channels.get(channel.value)?.serviceId;
  const client = () => channels.get(channel.value)?.agentType ?? "codex";
  const clientName = type => type === "claude" ? "Claude Code" : type === "antigravity" ? t("Antigravity (third-party)") : "Codex";
  const selectable = row => ["codex", "claude", "antigravity"].includes(row.agentType ?? "codex")
    && !["google-account", "ccs-routing", "magpie"].includes(row.source) && row.category !== "official"
    && !row.caCertPath && !/^(?:agy:google-account$|cli-link-diagnostics-|magpie:|ccs-routing:)/.test(row.id);
  const message = error => t(known(diagnosticErrors, error?.code) ?? "Unable to confirm the change. Refresh to inspect the saved settings before retrying.");
  const newReplayChannel = () => client() === "codex" && channels.get(channel.value)?.replayCompatibilityDefault === true
    && state?.revision === 0;
  function channelLabel(row, saved) {
    const label = `${clientName(row.agentType)} · ${row.name}`;
    if ((row.agentType ?? "codex") !== "codex" || row.replayCompatibilityDefault === undefined) return label;
    return `${label} · ${t(saved?.replayCompatibility ? "Compatibility on" : "Compatibility off")}`;
  }
  function selectChannel() {
    includeReplay.checked = true;
    const codex = client() === "codex";
    for (const element of [guidance, query, count, controls.enable, controls.disable, list, records.element]) element.hidden = !codex;
    routes.select(codex ? channel.value : "");
    proxyState.hidden = codex;
    if (!codex) more.open = true;
    controls.connection.textContent = t(codex ? "Show connection settings" : "Show manual connection settings");
    connectionHelp.textContent = t(codex ? "Use these two settings in a separate copy of the selected provider. Keep its original authentication and other settings."
      : "Set this address in a separate copy. Keep the original authentication.");
    const address = `"<${t("Manual connection address")}>"`;
    connectionPreview.textContent = codex ? `base_url = ${address}\nsupports_websockets = false`
      : `${client() === "claude" ? "ANTHROPIC_BASE_URL" : "GOOGLE_GEMINI_BASE_URL"} = ${address}`;
    stopHelp.textContent = t(codex ? "Stop recording all conversations and switch back to the original channel before stopping this proxy."
      : "Switch clients back and turn off redaction before stopping the proxy.");
  }
  function paint() {
    const enabled = new Set(state?.enabledThreads ?? []);
    list.replaceChildren();
    for (const row of list.hidden ? [] : catalog?.windows ?? []) {
      const label = node("label", null, "recovery-session"), box = node("input"); box.type = "checkbox";
      box.checked = selected.has(row.sessionId); box.disabled = busy || loading || isReadOnly() || (row.archived || row.historyMissing) && !enabled.has(row.sessionId);
      box.setAttribute("aria-label", row.title || row.sessionId);
      box.onchange = () => {
        if (box.checked && selected.size >= 20) { box.checked = false; status.textContent = t("Select up to 20 conversations."); return; }
        if (box.checked) selected.add(row.sessionId); else selected.delete(row.sessionId);
        updateControls();
      };
      const info = node("div", null, "recovery-session-info");
      info.append(node("strong", row.title || row.sessionId), node("code", row.sessionId),
        node("span", t(enabled.has(row.sessionId) ? "Recording enabled" : "Recording paused"), "muted"));
      label.append(box, info); list.append(label);
    }
    if (!list.hidden && !catalog?.windows.length) list.append(node("p", t("No conversations match."), "muted"));
    proxyState.textContent = state ? t(states[state.state] ?? "Local proxy unavailable") : "";
    updateControls(); routes.paint();
  }
  function updateControls() {
    channel.disabled = busy || loading; query.disabled = busy || loading;
    const label = t("{count} of 20 selected", { count: selected.size });
    if (count.textContent !== label) count.textContent = label;
    const locked = busy || loading || isReadOnly() || !service();
    for (const control of Object.values(controls)) control.disabled = locked || !state?.revision;
    setup.hidden = !newReplayChannel();
    controls.compatibility.disabled = includeReplay.disabled = locked || setup.hidden;
    if (state && service()) {
      const current = Array.from(channel.options).find(option => option.value === channel.value);
      if (current) current.textContent = channelLabel(channels.get(channel.value), state);
    }
    controls.enable.disabled = locked || !selected.size || (catalog?.windows ?? []).some(row => selected.has(row.sessionId) && (row.archived || row.historyMissing));
    controls.disable.disabled ||= !selected.size;
    disconnected.disabled = agree.disabled = busy || loading || isReadOnly();
    redactToggle.disabled = locked;
    redactToggle.checked = state?.outboundRedaction === true;
    connectionBox.querySelector("button").disabled = busy || loading || isReadOnly() || !agree.checked || !state?.revision || !service();
    stopBox.querySelector("button").disabled = busy || loading || isReadOnly() || !disconnected.checked || !state?.revision || Boolean(state?.enabledThreads?.length) || state?.replayCompatibility === true || state?.outboundRedaction === true;
  }
  async function refreshRecords() {
    const id = service(), current = ++generation;
    loading = true; state = null; connectionBox.hidden = stopBox.hidden = true; agree.checked = disconnected.checked = false; records.reset(); paint();
    try {
      if (!id) return;
      const value = await readDesktopDiagnosticRecords(id);
      if (!dialog?.open || current !== generation || service() !== id) return;
      state = value; records.set(value); paint();
    } catch (error) { if (current === generation) status.textContent = message(error); }
    finally { if (current === generation) { loading = false; records.set(state); paint(); } }
  }
  async function refresh() {
    const current = ++generation;
    loading = true; selected.clear(); paint(); routes.refresh();
    try {
      const value = await readDesktopDiagnostics(query.value);
      if (!dialog?.open || current !== generation) return;
      catalog = value;
      const chosen = preferredChannel || channel.value;
      preferredChannel = null;
      channels.clear();
      for (const row of value.channels) if (selectable(row)) channels.set(row.id, row);
      for (const saved of value.services) {
        // Keep saved Codex services accessible for pausing recording and restoring routes.
        if ((!value.channelsAvailable || (saved.channel.agentType ?? "codex") === "codex") && !channels.has(saved.channel.id) && selectable(saved.channel))
          channels.set(saved.channel.id, { ...saved.channel, serviceId: saved.serviceId });
      }
      const order = { codex: 0, claude: 1, antigravity: 2 };
      const rows = [...channels.values()].sort((a, b) => (order[a.agentType] ?? 0) - (order[b.agentType] ?? 0));
      channel.replaceChildren(...rows.map(row => {
        const option = node("option", channelLabel(row, value.services.find(saved => saved.serviceId === row.serviceId))); option.value = row.id; return option;
      }));
      channel.value = channels.has(chosen) ? chosen : rows[0]?.id ?? "";
      selectChannel();
      status.textContent = [client() === "codex" && !value.historyAvailable ? t("Desktop history is unavailable. Existing recording selections can still be paused.") : "",
        !value.channelsAvailable ? t("Saved channels are unavailable.") : "",
        client() === "codex" && value.truncated ? t("Showing the latest 300 matching conversations. Search by title or conversation ID to find others.") : ""].filter(Boolean).join(" ");
      paint(); await refreshRecords();
    } catch (error) { if (current === generation) status.textContent = message(error); }
    finally { if (current === generation) { loading = false; records.set(state); paint(); } }
  }
  async function perform(action, outboundRedaction) {
    if (busy || loading || isReadOnly() || !service() || action === "connection" && !agree.checked) return;
    const id = service(), pickedChannel = channel.value;
    busy = true; generation++; status.textContent = t("Submitting..."); records.set(state); paint();
    try {
      if (action === "enable" || action === "disable" || action === "compatibility") {
        const standalone = action === "compatibility";
        if (standalone && !newReplayChannel()) return;
        const firstRecording = action === "enable" && newReplayChannel();
        const response = await setDesktopDiagnostics({ channelId: pickedChannel, threadIds: standalone ? [] : [...selected], enabled: !standalone && action === "enable",
          ...(standalone || firstRecording ? { replayCompatibility: standalone || includeReplay.checked } : {}),
          expectedRevision: state?.revision ?? 0, requestId: crypto.randomUUID() }, scope);
        state = response; records.set(response);
        if (!standalone) selected.clear();
        status.textContent = t(response.serviceError ? "Settings saved. The service could not start; use Restore service."
          : (standalone || firstRecording) && response.replayCompatibility ? intentText.enable.done : "Diagnostic settings saved");
        await routes.refresh();
      } else if (action === "redaction") {
        const response = await setDesktopDiagnostics({ channelId: pickedChannel, threadIds: [], enabled: false,
          outboundRedaction, expectedRevision: state?.revision ?? 0, requestId: crypto.randomUUID() }, scope);
        state = response; records.set(response);
        await routes.refresh();
        status.textContent = t(response.serviceError ? "Settings saved. The service could not start; use Restore service." : "Diagnostic settings saved");
      } else if (action === "connection") {
        // The address carries the proxy token: it goes straight to the clipboard, never to the page, state or a log.
        const { baseUrl } = await desktopDiagnosticAction(id, { action });
        status.textContent = t(await copyText(baseUrl) ? "Copied" : "Could not copy to the clipboard.");
        agree.checked = false;
      } else if (action === "copy") {
        const response = await desktopDiagnosticAction(id, { action });
        status.textContent = t("Channel copy ready: {name}. Select it in CC Switch when ready.", { name: response.name });
      } else {
        await desktopDiagnosticAction(id, { action, ...(action === "stop" ? { disconnected: disconnected.checked } : {}) });
        await refreshRecords(); await routes.refresh();
        status.textContent = t(states[state?.state] ?? "Local proxy unavailable");
      }
    } catch (error) {
      if (action === "redaction" && error.code === "diagnostics_route_in_use") status.textContent = t("Remove saved references to this proxy before turning off redaction.");
      else if (action === "redaction" && error.code === "diagnostics_route_unverified") status.textContent = t("Could not verify the proxy references. Redaction stays on.");
      else status.textContent = message(error);
    } finally { busy = false; records.set(state); paint(); }
  }
  function open(options = {}) {
    if (dialog?.open) return;
    scope = options.project || project(); catalog = null; selected = new Set(); state = null; loading = false;
    preferredChannel = options.channelId; channels.clear();
    dialog = node("dialog", null, "recovery-guard-dialog diagnostic-dialog");
    const title = node("h2", t("Channel diagnostics")); title.id = "desktop-diagnostics-heading"; dialog.setAttribute("aria-labelledby", title.id);
    const header = node("div", null, "recovery-guard-header");
    header.append(title, button(t("Close"), () => { if (!busy) dialog.close(); })); dialog.append(header);
    guidance = node("details", null, "diagnostic-guide");
    guidance.append(node("summary", t("How to connect Desktop")));
    for (const text of ["If your channel is already connected, keep using it. Otherwise create a diagnostic copy and select it in CC Switch; the copy preserves authentication and other settings.",
      "Desktop conversations sharing a channel use one local proxy. Only selected conversation IDs are recorded. Requests without a usable conversation ID are listed separately as unconfirmed.",
      "The proxy stays running when recording is disabled, so connected conversations can continue.", "CLI diagnostics are in each window's Settings and Channel diagnostics tabs."])
      guidance.append(node("p", t(text), "muted"));
    dialog.append(guidance);
    const search = node("form", null, "recovery-guard-search");
    channel = node("select"); channel.setAttribute("aria-label", t("Channel"));
    channel.onchange = () => { selected.clear(); status.textContent = ""; selectChannel(); return refreshRecords(); };
    query = node("input"); query.type = "search"; query.maxLength = 200; query.placeholder = t("Search conversations"); query.setAttribute("aria-label", t("Search conversations"));
    query.value = options.threadId || "";
    search.append(channel, query, button(t("Refresh"), () => { if (!busy) refresh(); }));
    search.onsubmit = event => { event.preventDefault(); if (!busy) refresh(); };
    const actions = node("div", null, "diagnostic-actions"), serviceActions = node("div", null, "diagnostic-actions");
    more = node("details", null, "diagnostic-guide");
    proxyState = node("span", "", "diagnostic-status"); proxyState.hidden = true;
    serviceActions.append(proxyState);
    count = node("span", "", "muted"); count.setAttribute("role", "status");
    setup = node("div");
    controls.compatibility = button(t("Enable compatibility forwarding for encrypted history"), () => {
      if (!controls.compatibility.disabled) return perform("compatibility");
    });
    controls.compatibility.dataset.action = "compatibility";
    includeReplay = node("input"); includeReplay.type = "checkbox";
    const includeLabel = node("label");
    includeLabel.append(includeReplay, node("span", t("Also enable compatibility forwarding when recording for the first time")));
    setup.append(controls.compatibility, node("p", t("Starts the local proxy without recording or changing CC Switch. For Desktop, reconnect or select a diagnostic copy afterwards."), "muted"), includeLabel);
    actions.append(setup, count);
    for (const [key, caption] of [["enable", "Record selected"], ["disable", "Pause selected"], ["start", "Restore service"], ["copy", "Create channel copy"],
      ["connection", "Show connection settings"], ["stop", "Stop service"]]) {
      const control = button(t(caption), () => {
        if (control.disabled) return;
        if (key !== "connection" && key !== "stop") return perform(key);
        connectionBox.hidden = key !== "connection";
        stopBox.hidden = key !== "stop";
        agree.checked = disconnected.checked = false;
        updateControls();
        (key === "connection" ? agree : disconnected).focus();
      });
      controls[key] = control;
      control.dataset.action = key;
      (key === "enable" || key === "disable" ? actions : serviceActions).append(control);
    }
    status = node("span", "", "diagnostic-status"); status.setAttribute("role", "status");
    redactToggle = node("input"); redactToggle.type = "checkbox";
    redactToggle.onchange = () => perform("redaction", redactToggle.checked);
    const redactWrap = node("label", null, "diagnostic-toggle");
    redactWrap.append(redactToggle, node("span", t("Local outbound redaction")));
    actions.append(redactWrap, status);
    list = node("div", null, "recovery-guard-list diagnostic-windows");
    // Only a placeholder is shown; the real address is fetched when the user copies it.
    connectionBox = node("div", null, "diagnostic-connection"); connectionBox.hidden = true;
    agree = node("input"); agree.type = "checkbox"; agree.onchange = updateControls;
    const purpose = node("label"); purpose.append(agree, node("span", t("The address contains the local proxy's access token. I will only paste it into my own client settings, not share it or paste it into a conversation.")));
    connectionHelp = node("p"); connectionPreview = node("pre");
    connectionBox.append(connectionHelp, connectionPreview, purpose,
      button(t("Copy manual connection address"), () => perform("connection")));
    stopBox = node("div", null, "diagnostic-stop"); stopBox.hidden = true;
    disconnected = node("input"); disconnected.type = "checkbox"; disconnected.onchange = updateControls;
    const confirm = node("label"); confirm.append(disconnected, node("span", t("I have switched connected clients back to their original channel.")));
    stopHelp = node("p");
    stopBox.append(stopHelp, confirm,
      button(t("Stop service"), () => perform("stop")));
    records = createDiagnosticRecords({ t, isBusy: () => busy || loading, load: async () => {
      const id = service(), current = generation; const result = await readDesktopDiagnosticRecords(id);
      if (dialog?.open && current === generation && service() === id && !busy) { state = result; paint(); }
      return result;
    } });
    // Route writes share the panel's busy flag, so the dialog cannot close and other actions wait.
    routes = createChannelRoutes({ t, isReadOnly, isBusy: () => busy || loading, load: readChannelRoutes, write: setChannelRoute,
      configureCompatibility: input => setDesktopDiagnostics(input, scope), afterChange: () => refreshRecords(),
      onBusy: value => { busy = value; if (value) status.textContent = ""; records.set(state); paint(); } });
    more.append(node("summary", t("Connection and service")), serviceActions, connectionBox, stopBox);
    dialog.append(search, routes.element, actions, list, more, records.element);
    dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
    dialog.addEventListener("close", () => { generation++; records.reset(); dialog.remove(); });
    document.body.append(dialog); dialog.showModal(); refresh();
  }
  return { open };
}
