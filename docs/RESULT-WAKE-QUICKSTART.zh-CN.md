# CLI Link 结果唤醒快速上手（Windows）

装好 CLI Link 和 Codex Desktop 后，可以让 Desktop 派活给 CLI，结束本回合，再由真实结果通知它继续。日常操作不需要自己调用 MCP 接口，也不依赖 Claude Channels。

## 最短接入方式（便携版）

先双击安装目录的 `Start.cmd`，然后把下面这段话发给要担任主控的 Codex Desktop 聊天，只替换安装路径：

> 请把当前聊天接入 `D:\Apps\CLI Link`。读取这个安装的 `config.json` 和 `active.json`，沿用其数据目录和协作空间，配置或复用 CLI Link MCP 固定入口，并启用当前聊天的结果唤醒。需要连接上下文时，在本聊天环境运行当前 release 的 `connect-desktop.mjs`。保留已有模型、渠道和会话守护设置；完成后读回连接状态。

接入后，把具体工作交给这个主控，并说明要用的客户端、渠道、模型和权限。让它通过 CLI Link 开窗派活，最后回到这个聊天收取、检查结果。第一次可用小任务验证整条流程。

**结果唤醒**负责新消息和任务结果；**会话守护**负责故障后继续，两者分别开关。需要守护时在面板勾选当前聊天，新窗口可跟随默认设置，特殊渠道的限制自动叠加。

自动收件只提醒最近 24 小时的新消息、任务结果和派发。新派发、新指令和执行人刚提交的结果按各自的时间计算。普通备注不会让旧任务重新启动。Desktop 和 agy App 的新会话派发请求也有 24 小时有效期。

开启或恢复收件时，最近 24 小时内尚未通知的未读消息仍会提醒。主动跳过未读或解除消息循环暂停时，积压消息留在历史里。已通知、送达不确定和过期的消息不会重发。

通知列出收件人、`afterCreatedAt` 和消息编号。按这些条件读取，处理后只确认列出的 `messageIds`。同一窗口的主控与桌面地址可互查和签收。更新后若旧 MCP 连接还在使用，请在当前工作结束后重连。

**没有未读时**，查看 `latestAcked` 中最近一封直达消息的编号、收到时间和签收时间。要核对原文，用同一 `toAgentId`、该 `messageIds` 和 `includeAcked=true` 查询。签收记录不代表任务已经完成。

下面保留手动连接和排查步骤。一般不需要自己填写内部空间 ID 或 release 路径。

## 1. 保持面板服务运行

**便携版**：完整解压后双击安装目录的 `Start.cmd`。再次启动沿用保存的项目和数据目录；停止用同一目录的 `Stop.cmd`。无需另装 Node 或 npm。首次接入已有数据时，先停止旧面板，再执行 `Start.cmd --project <项目名> --data-root "<Bridge 数据目录>"`。详见[便携包说明](PORTABLE.zh-CN.md)。

**源码版**：在 CLI Link 源码目录启动，填入自己的项目名和数据目录：

```text
npm run dashboard -- --project <项目名> --root "<Bridge 数据目录>"
```

源码版保留这个终端，按 `Ctrl+C` 停止；便携版默认在后台运行，只有 `--foreground` 模式需要保留终端。浏览器标签可以关闭；负责唤醒的是面板进程。同一数据目录只运行一份面板。

## 2. 连接当前 Desktop 任务

把下面这段话发给准备接收结果的 Desktop 任务，替换其中的项目名和路径：

> 请启用当前任务的 CLI Link 结果唤醒。项目是 <项目名>，数据目录是 <CLI Link 数据目录>，源码目录是 <CLI Link 源码目录>。请复用或注册本任务独有的 Desktop 身份，读取当前连接版本，再绑定到本任务。保持本任务的模型、渠道、推理设置和工作目录；完成后告诉我连接状态。若 MCP 提示缺少 Desktop 连接上下文，请在本任务的命令环境使用仓库现有的 connect:desktop 命令重连。

源码版重连命令由目标 Desktop 任务在源码目录执行：

```text
npm run connect:desktop -- --project <项目名> --root "<Bridge 数据目录>"
```

便携版在目标 Desktop 聊天的命令环境执行下面的 PowerShell。先启动过面板，然后把第一行换成实际安装目录。命令从该安装的配置读取协作空间、数据目录和当前版本。

```powershell
$bridgeInstall = 'D:\Apps\CLI Link'
$bridgeConfig = Get-Content -LiteralPath "$bridgeInstall\config.json" -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
$bridgeProject = $bridgeConfig.project
$bridgeData = [IO.Path]::GetFullPath([IO.Path]::Combine($bridgeInstall, $bridgeConfig.dataRoot))
$bridgeRelease = (Get-Content -LiteralPath "$bridgeInstall\active.json" -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json).releaseId
$bridgeVersion = Join-Path $bridgeInstall "releases\$bridgeRelease"
& "$bridgeVersion\runtime\node.exe" "$bridgeVersion\app\scripts\connect-desktop.mjs" --project $bridgeProject --root $bridgeData
```

如果当前 Desktop 聊天找不到 CLI Link 工具，先按 [MCP 固定入口](MCP-STABLE-ENTRY.zh-CN.md#一次性安装)安装或复用该入口，并按该文的“客户端登记与迁移”配置连接。提示缺少 Desktop 连接上下文时，让负责收件的聊天执行上面的命令。

## 首次使用缺件检查

源码版可运行 `npm run doctor -- --project <项目名> --root "<Bridge 数据目录>"`。便携版复用上面的路径变量，运行 `& "$bridgeVersion\runtime\node.exe" "$bridgeVersion\app\src\doctor.mjs" --json --project $bridgeProject --root $bridgeData`。体检检查本机工具版本和记录，不发模型请求。

- 缺少包内 Node：重新完整解压可信便携包，不单独复制 `Start.cmd`。
- 缺 Git 或所选 Claude/Codex CLI：按[快速上手](QUICKSTART.zh-CN.md)安装所需工具；只查看面板不要求全部 CLI 都齐全。
- CLI 已安装但版本检查失败：先在本机确认该 CLI 能正常启动，再刷新体检；不要把安装成功当作渠道、登录或额度已通过验证。

普通外部终端没有所需的 Desktop 上下文。已有连接在首页该 Desktop 对话行的 ⋯ 菜单里，用 **有消息或结果时通知** 暂停或恢复；需要处理的状态显示在开关下方。尚未连接的对话在同一菜单用 **连接唤醒** 复制连接请求。离线、没有工作且开关都已关闭的对话不在首页显示；该对话再次登记或发送心跳后重新出现。

## 3. 让 Desktop 派活

首次试用请按[快速上手](QUICKSTART.zh-CN.md)打开没有私人资料的练习仓库。用 Codex CLI 试读时，先在原生窗口确认只读权限。无法确认就暂停派工。

在刚接入的 Desktop 聊天里发送一次下面这句话，把“窗口名”换成实际名称。

> 通过 CLI Link 把一项只读任务派给“窗口名”，把结果回传给当前聊天。请执行窗口在任务工作区读取当前 Git 提交的短号和标题，作为一份结果交付，保留原有文件。

待执行窗口领取后，在原 Desktop 聊天核对收到的短号和标题。在任务工作区运行 `git log -1 --format="%h %s"` 可以对照。若面板已有结果而聊天尚未收到，先按文末的收件步骤检查原任务和连接，避免重复派活。

告诉它要完成的具体工作、执行方、渠道和模型，并要求把结果回传给当前 Desktop。沿用已有的派活方式，给任务设定明确范围和尝试上限。若派给可见 CLI 窗口，按任务卡片的接活指令操作，见[快速上手](QUICKSTART.zh-CN.md)。

Codex CLI 的首项任务优先随开窗一起交付：`POST /api/terminals` 带 `taskId`。如果要先登记窗口、稍后派任务，创建时用 `deferOpen: true`，拿到任务后再用 `POST /api/terminals/{id}/open`，带当前 `expectedRevision`、独立 `requestId` 和 `taskId`。这两条入口只传领取指令，实际 attempt 仍由原生 CLI 成功领取后产生。

已经打开、但尚无已保存会话的空白 Codex CLI，不能直接接收首条自动队列消息。原生 0.153.4 会延迟保存空会话；进程存在或两分钟未出现会话文件，都不能单独证明启动失败或工具就绪。人可以在原窗口输入真实领取指令；支持 `initial_task` 的新 runner 另提供[明确重启空进程并交首任务](initial-task.zh-CN.md)的受控入口。该操作会丢弃未发送草稿，不能隐式执行或用于已有工作。旧 runner 不支持时明确拒绝，不模拟键盘，不补发测试提示。投递诊断保留首轮未确认与收件 hold；带任务启动、恢复旧会话和明确故障仍按各自规则处理。

有副手分管执行者时，任务的 `replyToAgentId` 指向负责核收的副手。副手先收自己负责的结果，主控收跨组问题和集中结论；不需要两边再各收一次完整交付。

副手可以是 CLI 窗口、独立 Desktop 聊天或主控的原生子代理，先区分其实际收件入口。CLI 使用该窗口的 agent 与自动收件；独立 Desktop 使用自己登记的 agent 和结果唤醒绑定。原生子代理若没有独立的 CLI Link 收件入口，仍由父主控作为 `replyToAgentId`，再通过原生子代理消息通道交给副手；不能把子代理的显示名、任务路径或父聊天 ID 当作已建立的独立收件地址。只有确认了独立 agent 和可达入口，才把结果直接路由给该副手。

换副手时，按当前 revision 转交仍需处理的准确任务，保留执行者、session、attempt 和已有结果包。旧通知保持可查；不向新旧副手各发送一份相同结果，不因换人重跑已完成工作。

执行者中途保存 checkpoint，等代码、验证和产物清单都完成后，再通过 `cli_link_update_task` 交付一次。CLI Link 会自动向负责的协调者发送结果，执行者无需另发相同 handoff。结果带产物路径、提交或含文件大小/散列的清单、验证结果及未完成项。后续有改动时明确说明修订并引用前一结果包，保留原验收证据；独立问题仍单独提问。

## 4. 结束本回合，等待结果

没有其它独立工作时，让 Desktop 正常结束回合。面板每 5 秒检查本地结果；Desktop 正忙时，最多每 30 秒检查一次，等它空闲再通知。模型不需要循环等待。

如果 Goal 自动接续一直让任务保持忙碌，可暂时暂停自动接续，再等待结果唤醒。完成、待审查或受阻的新结果都可通知；启用前的历史结果不会补发。

## 5. 验收并确认阅读

Desktop 收到通知后，应读取对应任务与结果包、核对实际产物，再确认阅读。通知成功不代表内容已验收；未确认的结果仍保存在 CLI Link。

**收件后没有动静时**，在面板中打开收件方的 Desktop 窗口详情，进入「诊断」。按来信来源选「核对最近一次 CLI Link 通知」或「核对最近一次聊天直发」。有多个协作空间时选择任务所在的空间。有较早记录可查时，用「上一条通知」或「上一个收到直发的回合」回看。先核对收件时间，再看这个回合有哪些助手消息或工具动作，以及是否明确提示「未记录最终回复」。

若回合已经结束，先核对原任务的检查点、结果包和已生成的文件。会话守护开启且显示正在等待重试时，可以查看它接下来的投递记录。若面板提示「请核对任务，在原聊天输入框继续」，且任务确实还有工作，请在收件方原聊天的输入框输入一次「继续」。以新的助手回复或工具动作确认续接。守护关闭时也可以按这一步手动继续。「尚未确认」表示当前可读记录不足。

从另一个聊天发来的「继续」在接收端记为聊天直发；在原窗输入框发送会留下用户消息。面板的「重连并继续」使用 Desktop 发送接口。反馈时写明用了哪个入口、当地时间，以及之后看到的第一条进度或工具动作。

若回合出现正文片段解析错误，可在「诊断」中选中相应的兼容转发，核对它报告的正文修复能力及本聊天最近请求的路径。选中收件回合后，已记录且经过正文检查的请求会显示「正文流」结果。导出的 `response_text_repaired` 为 `true` 表示该代理补齐了缺失的消息事件，`false` 表示本次检查后原样转发。字段缺失时，本次是否修复仍待确认。事件位置来自上游，正文是否保存可再查同一原生回合。

## 日常恢复

- **浏览器关闭**：重新打开面板地址，默认 `http://127.0.0.1:4318`。
- **面板重启**：便携版使用同一安装目录的 `Stop.cmd`、`Start.cmd`；源码版在原终端按 `Ctrl+C`，再用同一命令和数据目录启动。关闭浏览器不等于停止服务。
- **Desktop 重启**：保持面板后台运行，Windows 会自动重新查找连接，并处理旧 Node 或 App Tools 版本被更新移除的情况；仍绑定原任务，不重复发送送达不明的通知。只有自动重连仍不可用时，才回到同一任务重新发送第 2 步的连接请求。
- **换主控任务**：在新任务注册独有身份并连接，暂停旧连接；新派工作回传给新主控。已有任务的回传目标不会自动迁移，历史通知不会重播。
- **提示“通知送达情况待核对”**：先查看目标 Desktop 是否已收到，再决定是否人工继续；不要直接重复派活。

完整行为见 [Desktop 结果唤醒](desktop-wake.md)和 [Desktop 协作流程](../DESKTOP_WORKFLOW.md)。这里是使用步骤；完整 Desktop 重启和独立 Windows 桌面安装仍需各自的实际验收。
