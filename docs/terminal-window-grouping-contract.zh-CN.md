# Windows Terminal 分组与标签定位合同

## 范围与证据

新启动按创建主控或用户保存的分组归组，并为运行记录原生内容标记。“显示窗口”核对准确标签与键盘焦点。任务、窗口身份、会话、claim、attempt按各自记录管理。正式安装与每个runner的加载版本另行核验。

2026-10-28 只读 `Get-AppxPackage -Name Microsoft.WindowsTerminal` 核对安装版本为 **1.24.12741.0**。官方依据：

- [命令行参数](https://learn.microsoft.com/windows/terminal/command-line-arguments)：`wt --window <name> new-tab` 向同名窗口增加标签；不存在该窗口时创建。`focus-tab --target` 接受当前位置索引，不是稳定会话身份。
- [原生动作](https://learn.microsoft.com/windows/terminal/customize-settings/actions)：`moveTab` 可重排，也可用 `window` 目标跨窗口移动。Bridge 不修改设置或安装新快捷键。
- [微软 Preview 1.18 公告](https://devblogs.microsoft.com/commandline/windows-terminal-preview-1-18-release/) 明确宣布 tab tearout；安装版本的 [TabRowControl.xaml](https://github.com/microsoft/terminal/blob/v1.24.12741.0/src/cascadia/TerminalApp/TabRowControl.xaml) 启用 `CanDragTabs`、`CanReorderTabs` 和 `AllowDropTabs`。这是原生能力证据，不是已操作当前窗口的实机验收，也不把未验行为归因于权限。
- [安装版本官方 release](https://github.com/microsoft/terminal/releases/tag/v1.24.12741.0)，对应源码 tree `7ff11ee107c984e236960ec948b450ccbc10187b`。
- [AppCommandlineArgs.cpp](https://github.com/microsoft/terminal/blob/v1.24.12741.0/src/cascadia/TerminalApp/AppCommandlineArgs.cpp) 的 `focus-pane` 只接受数字 pane ID；[AppActionHandlers.cpp](https://github.com/microsoft/terminal/blob/v1.24.12741.0/src/cascadia/TerminalApp/AppActionHandlers.cpp) 的 `_HandleFocusPane` 明确仅在当前已聚焦标签内寻找 pane，不能据此选中另一个不活动标签。

目前核验的官方命令没有提供terminalId/runId/WT_SESSION直接定位标签的接口，不能用WT命令退出码或索引0证明聚焦。候选通过runner当前控制台owner找宿主，再用UIA检查原始StartingTitle。该标记独立于显示标题；非活动内容在本机UIA树中不可直接读取，需要选择标签后核对。

## 归属解析

在已确认可启动的新运行预留阶段解析归属。用户可通过窗口菜单的“窗口分组…”保存下次重开的分组，运行中的窗口位置按当前run读取。

配置接口 `POST /api/terminals/:id/configure` 接受单独的 `windowGroup: { desktopAgentId, expectedThreadId }`，同时携带原有 `project`、`expectedRevision`、`requestId` 和可选 `requestScope`。保存时核对同项目Desktop注册、唯一有效绑定及明确的thread身份。回执为 `window_group_configured`。原请求重放先回读回执，载荷变化报冲突。明确偏好保存在 `windowGroupPreference`，下次启动优先采用其稳定thread组。后来移除或改绑Desktop时，已保存的明确选择继续指向原thread。用户可再次选择另一分组。

1. 保留来源为`task_reply`且带有效原始taskId的可信创建归属。读取、关联、切换或移除其他Desktop上下文，不改变创建主控。
2. 没有有效的已存归属时，读取当前已验证启动任务的`replyToAgentId`，核对同项目已注册agent。Desktop使用`runtime=desktop`，不解析agent名称去猜thread；CLI主控按第6条处理。不能确认时退回独立窗口。
3. 存在唯一正式wake/thread绑定时用准确thread UUID；暂停wake不改变身份，不启用wake。缺少绑定时按已注册Desktop agent身份归组；冲突或不可读时退回独立窗口。
4. 组key由CLI Link root、归属种类和thread UUID生成；仅agent fallback额外纳入项目，防止同名混组。不同主控/root分别成窗，目录、标题、渠道和模型不决定分组。
5. 普通重开保留可信的创建归属，原任务后来改派或删除不会把窗口归到另一个主控；CLI主控须重新核对其当前窗口。恢复保留原claim/attempt。
6. CLI主控必须是同项目已注册的`runtime=external`，`terminal-<claude|codex>-<terminalId>`、类型及窗口记录一致，且已有有效原生窗口目标。新标签加入该主控当前记录的组；主控重开后后续标签跟随新目标，不移动已存在标签。不允许自归属。公开mode仍为desktop_tabs，各任务依各自runner/CLI退出回执结算。

私有nativeWindowGroup只记录启动位置。每运行保留独立windowKey、terminalId、runId、session和agent；WT的--window目标取组key或独立key，旧历史不重写。新运行另保存`nativeTabIdentity={schemaVersion:1,runId}`，以唯一StartingTitle启动，runner先用OSC设置经控制字符清理的友好标题，再启动CLI；应用可继续更新显示标题。无匹配记录的旧运行不补造标记。

## 聚焦与公开状态

create/open沿用原有参数。普通回执、列表和snapshot公开mode/canFocus/canGroup/code/message。存在用户选择时，`groupPreference`公开desktopAgentId、threadId和pending。pending表示下次启动目标与当前run记录的目标不同，实际同窗还须核对原生窗口。新标记运行可请求定位，最终成功仍看回执。以下是旧分组运行无标记时的状态。

```json
{
  "nativeWindow": {
    "mode": "desktop_tabs",
    "canFocus": false,
    "canGroup": true,
    "code": "native_tab_focus_unavailable",
    "message": "当前无法核验此 CLI 标签的精确聚焦，请在 Windows Terminal 中手动选择对应标签；不会重复启动或关闭现有运行。"
  }
}
```

组key和私有路径留在内部记录。`nativeWindow.group`公开已保存的ownerKind、ownerId、来源与原taskId，供主控区分原组归属和当前任务的replyToAgentId；不据此搬动标签或改owner。`mode` 可为 `desktop_tabs`、`independent` 或 `background`。后台任务按原有后台执行方式管理。

- 新运行通过持有runner句柄核创建时间和console owner，按当前UIA对象选择标签并读TermControl原始Name。遍历当前宿主确认只有一个匹配；复制标签可能复制标记，重复时拒绝。再次核标签集合、选择、用户输入、生命周期和owner，然后确认匹配内容的键盘焦点，准确回执才返回focused。
- 同宿主的定位请求互斥；用户产生输入或目标改变时停止。没有匹配或存在歧义时，在原宿主和用户选择保持的情况下恢复原选择；超时不回退新建或自动重发。查找期间短暂切换同窗标签，当前实测约3至7秒，包含PowerShell启动成本。
- 无标记的旧共窗运行保持attention_required/native_tab_focus_unavailable；旧独立运行只显示宿主，返回focus_requested，不声称选中标签。旧活窗口不迁组或重开，新标记只在确认停止后的新启动生成。
- 同一 requestId 重放使用已有请求回执；不再次启动、聚焦、移动或关闭。不同载荷仍 request conflict。
- 排序、邻居退出、改名或移动后不按旧位置、旧组窗口或友好标题猜目标；当前宿主和标记必须重新核对。实现路径不能代替对应场景的原生验收。
- 2026-11-10的原独立窗口证据仍有效：匹配runId/PID和出生时间后，由AttachConsole读取当前GW_OWNER并显示宿主；不存在的旧windowKey不新增窗口，旧runner退出后拒绝。这仅证明宿主显示。新标记运行在同一身份检查后追加上文标签确认；不会把旧宿主证据当新标签或跨窗拖动验收。
- 恢复、重排和人工移动不修改 task 的 claim/attempt/session 身份。用户可以用 Windows Terminal 原生标签点击和拖动管理窗口；本批没有 Bridge 自动跨窗口移动接口。

前端已区分同run存活的定位失败与启动失败；原生无法确认时提示在WT手动选择标签。该逻辑不要求UI模型协作者，不改变待用户认可的页面布局。

## 生命周期与验证边界

组只决定新标签的原生启动目标，不作为进程/任务存活来源。每个 runner 及 CLI 的启动、心跳、退出、停止、恢复和未知回执依旧按其自己的 terminalId/runId/PID 检查。共享组内别的标签已经启动，不代表本标签启动成功；WT launcher 退出不是整组任务退出。

关闭单标签不能改写另一个标签的记录；关闭整组也必须等待各个 runner/CLI 的独立退出回执，不能由组窗口消失推断其他任务失败。手动退出不启动新窗口补位，未知送达不自动重试。重开只发生在现有显式启动/恢复授权路径。

从「退出此 CLI…」确认后，面板提示暂缓键鼠操作。检查期间在其他应用里的操作也可能让本次退出停止。助手在原生输入前发现输入时间变化时返回 `quit_input_changed`，目标窗口或标签变化另行提示。已发送的退出指令保留发送状态，授权后失去回执时只查看原请求。CLI 是否正常退出和标签是否关闭分别核验。

合成回归覆盖主控归属、重开/恢复、任务预算、旧记录、公开投影、请求重放及runner先发友好标题。2026-11-11的WT1.24.12741.0无模型原生fixture另验实际启动参数和助手：同名标签、应用改名、邻居退出、标记缺失恢复、旧进程退出拒绝、另一同名窗口保持；最终助手还验证重复标记拒绝及重复标签退出后恢复定位。

2026-12-03的598隔离验收通过配置接口和Chrome菜单保存旧副主控窗口的新分组。保存期间三个自有进程的控制台owner句柄和标签归属一致。实验进程退出后，按C/B/A和A/B/C两种顺序重开，分别核到同一个owner句柄与三个UIA标签。两次HTTP发送使用同一请求，服务端只保存一条分组回执。此实验运行无模型的占位进程，原生业务CLI迁移与正式安装继续单独验收。相关339项回归覆盖原会话、claim、attempt、聚焦身份、重放、错误绑定及面板草稿。证据在阶段根 `window-group-598`。

**仍未验：**人工重排、跨窗拖动后的现场跟随、不同完整性级别和生产使用/安装激活。使用当前owner不等于移动已经实测。CLI主控归属解析仍以合成证据为准；新建的独立fixture已证明实际同窗标签及精确焦点，但不替代所有真实工作流程。

### 原始实机方案记录（历史）

原计划使用独立fixture、随机窗口名称及准确PID，不连接真实渠道。后续已按当前主线授权完成上文的独立无模型原生验证，原始参数示例保留作范围记录：

```text
wt --window bridge-grouping-validation-<UUID> new-tab --title grouping-fixture-A <absolute-node> <temp-fixture>/sleep-fixture.mjs
wt --window bridge-grouping-validation-<same-UUID> new-tab --title grouping-fixture-B <absolute-node> <temp-fixture>/sleep-fixture.mjs
```

后续重排/tearout只作用于自建实验对象，不向生产CLI发输入、不改全局快捷键/profile。结束由fixture自身stop退出并核准确PID/窗口，不杀共享WT宿主。原方案包含的拖动部分尚未执行，不能把本次已验项目外推为拖动通过。
