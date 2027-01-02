# CLI 与协议参考

[快速上手](QUICKSTART.zh-CN.md) 的补充材料：CLI 安装布局、渠道与会话记录的归属、以及 agent 在窗口里实际走的协议顺序。日常使用不需要读这一篇。

`cli_link_list_terminals` 默认返回最近 20 个受管窗口，可用 `project` 和 `client`（`claude`、`codex`、`antigravity`）缩小范围。`hasMore=true` 时可提高 `limit`，最多 2000。查询不打开或修改窗口。

从原生历史核对接力时，用 `cli_link_list_sessions` 的 `query` 查完整 UUID。Claude 精确查询不受最近 300 份记录的限制。对已授权的编号，`source_unavailable` 表示记录源不可用，`recording_unavailable` 表示当前没有可读记录。两者都不能证明会话从未存在。

再用 `cli_link_list_terminals` 的 `sessionIds` 查当前绑定，最多 20 个原生 UUID。与项目、客户端和窗口编号取交集。结果为空只能说明在所查范围内没有匹配的受管窗口。多个匹配时逐个核对窗口和运行编号，查询中换窗则重新查询。旧版服务可能忽略新参数，使用前检查工具声明，始终核对返回的 `nativeSessionId`。

`cli_link_get_terminal_delivery` 接受 `project`、`terminalId`，可加 `messageId` 定向查一条消息。它只读一个 Codex CLI 窗口的待收事件、原生排队与接收回执、任务领取、守护等待时间和当前原生失败分类。`message.status=acked` 表示执行方已确认消息，`claim.state=claimed` 表示任务已领取。原生回执的 `pending` 表示仍在原生队列，`received` 附准确 turn/item ID。没有查到准确回执时保留 `unconfirmed`，需结合消息 ACK 与任务领取判断。

若 `workflow.preparationRequiredTasks` 列出任务，分派方可用其 ID 和修订号调用 `cli_link_prepare_task`。工作区准备成功后才生成 `task_ready`，接收窗口随后按新修订号领取。诊断最多列出 20 项，超出时返回 `hasMorePreparationRequiredTasks`。

`recovery.checkedAt` 是上次守护检查时间，`observedAt` 与 `readCompletedAt` 分别是本次查询开始和完成时间。`nativeTurn.observedAt` 是原生历史读回时间；Hook 在历史与回执读取后取一次，`activity.updatedAt` 是最后事件时间，`ageMs` 是截至查询完成的事件年龄。它们不是同一时刻的原子快照。守护先前的 `codex_claim_unconfirmed` 可以与本次成功读出的 claim 并存，工作流锁忙返回 `workflow_locked`，其他读取失败返回 `workflow_unavailable`。

`nativeTurn.source=persisted_history` 表示落盘回合记录，不代表正在运行的 CLI 已中断。特别是 `status=interrupted`、`completedAt=null` 时，若同一 run/session 的工作中 Hook 在该回合开始后，`interpretation=working_confirmed_by_hook`；按这一解释判断仍在工作，原始 status 不改。没有匹配证据时为 `unfinished_turn_unconfirmed`，不能仅凭进程存活或旧 startedAt 推定正在工作。年龄供观察者判断，不设置任意过期阈值，也不把一次旧工具事件冒充持续心跳。

`inbox.holdReason` 只说明普通自动收件的等待条件，`holdScope=automatic_inbox_delivery`，`holdSource` 区分窗口/Hook、原生历史和工作流。0.3.106起，无失败且未结束的落盘 `interrupted` 回合，若符合上述准确工作中 Hook 条件，普通消息可以进入原生队列；预留回执和实际入队前都会重新核对，入队前另核同一个原生回合。真实中断、权限等待、失败、错误身份、已经结束的中断或缺少工作证据仍暂停；此规则不发送恢复指令、不改变守护开关。`nativeTurn.failure` 保留原生失败分类；未确认回执不重发。旧版本仍可能同时报告工作中解释与 `native_history` 来源的 `native_interrupted`，不能据此重启窗口。待收事件最多50项、近期回执最多5份，其余由 `hasMoreEvents`、`hasMoreReceipts` 标记。

启动后登记租约失败仍记为`lease_failed`，准确窗口历史中的`runner_failed`会附安全的`causeCode`和`leasePhase`。阶段`terminal_record`包含窗口锁、记录读取与保存；`task_read`是读取任务，`task_resume`是转移原租约，`worker_record`是登记新worker，`title_update`是随后更新标题。它只定位失败阶段，不证明具体锁持有者。`WORKFLOW_COMMITTED`意味着任务修改可能已保存，应鲜读原任务/attempt/run，不按未执行重放。旧记录缺少阶段时保持未知。

0.3.108 候选将完整报错 `stream disconnected before completion: Generation did not complete: waiting for the upstream response timed out.` 识别为“连接错误”，按现有默认、渠道和单窗设置决定是否恢复。自定义报错仍按字面匹配；只写“生成中断”或“请求超时”不扩大匹配。守护沿原会话发送一次继续，保留任务、检查点和回执；人工已继续、新回合、权限等待、明确拒绝或送达不明仍不重复发送。该识别需加载新版本后生效，源码验证不代表正式窗口已恢复。

## 在原 Codex CLI 里读取或上报任务

若托管 Codex CLI 仍连接旧版 MCP，可在**原窗口的 shell** 调用新版辅助脚本。命令从原窗口读取 run 和独立 home，再核对存活的 runner、CLI 进程和终端记录。任务上报沿用已有的领取、修订和原收件人。将实际 Node、脚本、数据根及参数文件路径填入下例。

```powershell
& $node $nativeTool --codex $dataRoot $project $terminalId cli_link_get_task $readArgs
& $node $nativeTool --codex $dataRoot $project $terminalId cli_link_update_task $reportArgs
```

先用只含 `taskId` 的 JSON 读取原任务。若原领取、run 和修订仍与已完成的工作一致，再提交现有报告。发送结果不明时先读回原任务和结果包。窗口和普通 shell 的权限按原配置执行。

## 显式接续一个失败的 Codex CLI 回合

正式 0.3.109 已有原回合接续入口。先核对原任务、投递状态和现有工作，再按用户的接续授权调用 `POST /api/terminals/<terminalId>/continue`。面板沿用本地 Origin 和 `X-Bridge-Token`，请求示例如下。

```json
{
  "project": "当前项目",
  "requestId": "一次接续的稳定请求ID",
  "expectedRevision": 8,
  "expectedRunId": "原run的UUID",
  "expectedSessionId": "原session的UUID",
  "expectedTurnId": "准确失败回合的UUID",
  "taskId": "原任务ID",
  "expectedAttempt": 1,
  "reviewedExistingWork": true,
  "message": "已核对现有文件与工具结果；只接续本任务未完成部分。"
}
```

仅接受确认仍在运行的原Codex窗口、当前未完成任务/attempt及同一个failed回合。已出现新回合或新Hook、人工中断、权限等待、明确blocked/rejected/new-session故障、原生队列已有内容和未知投递均不代续。它不重启、不重领任务、不改渠道或守护设置，也不清零自动恢复的故障时限；这是一条用户明确授权的单次输入，现有自动类别开关和时限不是它的授权来源。

请求先在当前窗口保存唯一 `clientUserMessageId`，然后才调用原生队列。通过 `GET /api/terminals/<terminalId>/continue?project=<project>&requestId=<requestId>` 查询同一请求。已有回执的重复 POST 会返回原回执，换正文会产生冲突。

| 查询结果 | 原窗口的情况与操作 |
| --- | --- |
| `queued`、`pending` | 原生队列已接受输入。继续查这个 ID。 |
| `received` | 后继回合里已有匹配的用户消息。按回合 ID 查工具、检查点或最终回复即可核实实际进展。 |
| `unconfirmed` | 送达待核。保留请求 ID，查原队列与原会话回执。 |
| `not_sent` | 已确认这次请求停在原生发送之前。旧 CLI 缺少客户端 ID 回执能力也会返回此状态。 |

维护版增加了活动锁超时的回执。POST 和同 ID 的 GET 都会返回 HTTP 200，内含 `continuation.state=not_sent`。普通占用的原因为 `activity_lock_busy`，确认有旧回收目录、持有者已退出时为 `activity_lock_recovery_pending`。这个 ID 的结果已经固定。沿原窗口接续时，先核用户授权、原会话、任务领取及当前队列，再在原生输入框提交一次并核对后继回合。

同 ID 查询得到 HTTP 503、`deliveryState=unconfirmed` 时，等待原操作结束再查。HTTP 404、`deliveryState=not_recorded` 表示观察时这个窗口没有该 ID 的发送预留。在相同安装、窗口记录完整且原 POST 已结束的前提下，可以据此确认那次 POST 没有进入原生发送。请求仍在传输时保留原 ID。回执只保存标识和状态，更换 run 或会话后仍可读原回执。

**没有键盘焦点时的原会话消息。** 正式 0.3.109 提供 `cli_link_schedule_send`。如果已获原会话发送授权，且已核实旧请求未送出，使用 `action.type="message"`、目标 `terminalId` 和 `nativeSessionId` 安排一条消息。提交时带已注册的 `fromAgentId`、稳定的 `requestId` 和含时区的未来 `scheduledAt`。到点重新核对窗口进程与会话，再向该会话的原生队列投递。用 `cli_link_get_scheduled_send` 按 `scheduleId` 查回执，随后查后继回合及原任务的实际进展。对 `uncertain` 的记录保留原 ID。这条消息按会话寻址。需要同时锁定原 run、失败回合和 attempt 时，使用上面的显式接续接口。

## 存储根目录与可执行文件发现

这是两件独立的事：CLI Link 自己的**存储根目录**，以及**原生可执行文件**的查找。两者由同一个解析器 `src/cli-installation.mjs` 提供，`createTerminal` 与 `prepareCliChannel` 使用同一份传入环境。

### 存储根目录

按优先级解析：显式传入的 `installationRoot` → `KELIVO_BRIDGE_CLI_HOME` → 默认 `%USERPROFILE%\.agent-bridge\cli`（取不到 `USERPROFILE` 时用 `os.homedir()`）。默认值只依赖当前用户目录，与盘符和具体机器无关。

它存放两样东西：

- **每个窗口自己的 CLI home**：`<根目录>\homes\...`，各窗口的渠道配置、凭据、hooks 与 CLI Link 身份彼此隔离。
- 受管 Codex 窗口和工作进程默认关闭原生插件，避免每次启动都同步插件市场并在 `.tmp` 建立 Git 临时库。需要插件时，在该窗口独立的 `config.toml` 的 `[features]` 下设置 `plugins = true` 后重开窗口。启用后原生同步会恢复。重开和切换渠道会保留本窗口显式开关、`[plugins]` 和 `[marketplaces]`，新窗口不继承旧渠道的插件。元数据查询始终关闭插件。CLI Link 不修改 Desktop 全局配置，也不删除已有缓存。
- **可选的 Claude Stop 附加组件回退目录**：`<根目录>\addons\claude-stop-hook`。

**已有窗口记录了它创建时的根目录。** 之后修改默认值或环境变量，不会迁移这些窗口的 home、原生会话记录或附加组件，也不会静默新建会话；只有新建的窗口才采用新的默认值。

### 单独指定新终端的目录

默认使用原存储根下的 `homes/terminals`。如果系统盘空间有限，可以给新窗口选一个私有目录。每个窗口使用其中自己的 UUID 子目录。可执行文件、附加组件、旧渠道目录和一次性后台 worker 保持原位。

**同一台 Windows 电脑上有多个启动入口时**，在当前用户的 `%LOCALAPPDATA%\CLI-Link\terminal-homes.json` 按协作数据根分别设置。左边填面板和派发脚本共用的实际数据目录，右边填准备好的私有目录。以下路径仅作示例。

```json
{
  "schemaVersion": 1,
  "roots": {
    "D:/Example/Collaboration": "D:/Example/Private/Terminals"
  }
}
```

独立启动的面板、原生任务脚本、协调器和定时派发在创建窗口时读取本机文件。只有数据根相同的入口会采用对应设置。不同用户、重定向后的本机配置目录或不同数据根需要分别核对。文件缺失或没有匹配项时保持默认。文件无法解析、被重定向、匹配到重复配置或指定目标不可用时会拒绝新建。请勿把这份文件放进项目、共享数据目录或分发包。

- 先准备私有目录并检查继承权限，避免使用共享盘、源码或临时清理目录。盘符根目录、相对路径、缺失目录、重定向目录及新建时已占用的窗口路径均会报错。
- 只对某个进程设置时使用 `CLI_LINK_TERMINAL_HOME_ROOT`，无需修改系统环境。嵌入调用方的 `deps.terminalHomeRoot` 优先，其次是进程变量，再次是本机文件。显式传入空字符串时使用默认位置。安装根仍由 `installationRoot` 或 `KELIVO_BRIDGE_CLI_HOME` 解析。
- MCP 创建任务只登记工作，由实际创建窗口的进程决定保存位置。定时派发以实际建窗时的设置为准。重开、故障恢复和重复请求使用原记录。
- 启用前先确认所有创建、读取和恢复窗口的组件兼容。撤销时移除对应数据根的设置及进程覆盖，只影响以后的新建窗口。保留两处数据及兼容的回退程序。旧版无法保证重开使用独立目录的窗口。

### 历史目录只读盘点

在源码目录运行 `node scripts/inspect-terminal-homes.mjs --data-root <协作数据根> --terminals <终端目录>`。请传入两个绝对路径。每次只核对一个协作数据根和一个终端目录。脚本只读取目录项、窗口登记文件和工作流快照，输出窗口 ID、登记次数及以下依据。它不进入原生聊天目录，不打开原生配置、数据库或 WAL，不触发客户端、不写锁、不删除文件。工作流快照可能包含任务和消息原文，请只在本机使用有权访问的资料。

| 依据 | 处理口径 |
| --- | --- |
| `process_check` | 运行状态或保存的进程号需要核实。结合原运行 ID、进程启动时间和最新观测判断。 |
| `task_or_mail` | 存在未完任务或未签收消息，保留原认领、尝试和检查点。 |
| `reference` | 存在守护、收件、接续或其他绑定，需核实定时派发、关联窗口和其他数据根。 |
| `session_binding` / `native_data` | 有会话标识或原生数据迹象，按可能可恢复处理。不能据此断定会话完整或只属于这个目录。 |
| `removal_receipt` / `linked_entry` / `unknown` | 移除卡片、链接、登记缺失或冲突、快照不可读等情况均保留。未识别的目录另计。 |

所有结果均为保留。脚本只看保存的状态，无法证明实时进程退出或所有外部引用已经解除。一次性执行另在 `homes/workers`，由协调器持有创建时的目录身份，在确认执行结束并检查无原生记录、链接和特殊文件后尝试回收。保留下来的 worker 也需复核，不能将该规则套在 `terminals`，更不能单独移除 WAL。

### 可执行文件发现

agy CLI 按顺序检查 `CLI_LINK_AGY_BIN`、`%USERPROFILE%\.local\bin\agy.exe` 及 PATH 绝对路径条目中的 `agy.exe`。Codex 和 Claude Code 按以下顺序查找，使用第一个存在的原生可执行文件。

1. CLI Link 专用覆盖：Codex 用 `KELIVO_BRIDGE_CODEX_BIN`，Claude Code 用 `KELIVO_BRIDGE_CLAUDE_BIN`；Claude 随后仍接受既有的 `CLAUDE_BIN`。
2. 存储根目录下的 npm 布局：`<根目录>\node_modules\...`。
3. Windows 上的 npm 全局前缀 `%APPDATA%\npm\node_modules\...`；Claude 另有 `%USERPROFILE%\.local\bin\claude.exe`。
4. PATH 上的绝对路径条目：既查该目录下的 `codex.exe` / `claude.exe`，也查该目录自己的 npm 布局——自定义 npm prefix 常常只在 PATH 上暴露一个 `.cmd` 包装，真正的可执行文件在其 `node_modules` 里。

npm 布局覆盖 Codex 平台包的打平与嵌套形式，即 `@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe` 与 `@openai\codex\node_modules\@openai\codex-win32-x64\vendor\...\codex.exe`。Claude 优先使用 `@anthropic-ai\claude-code\bin\claude.exe`；该入口不存在时，在同一 npm 布局内继续检查 `@anthropic-ai\claude-code-win32-x64\claude.exe` 及 `@anthropic-ai\claude-code\node_modules\@anthropic-ai\claude-code-win32-x64\claude.exe`。这覆盖原生平台包已经安装、主包的 bin 入口尚未就位的 Windows x64 安装。

约束与限制：

- **候选必须是绝对路径，且在 win32 上必须是真实的 `.exe` 文件**；`.cmd` / `.bat` / `.ps1` 这类 shell 包装既不会被解析也不会被启动。目录名恰好是 `codex.exe` 也不接受。
- **已知候选一律排在环境 PATH 之前**，并且 Codex Desktop 继承来的 `CODEX_BIN` 既不作为候选，也不会经由 PATH 被重新选中——CLI Link 窗口需要显式覆盖时请用 `KELIVO_BRIDGE_CODEX_BIN`。
- 查找过程只做有界的文件存在性检查：不扫描盘符、不列目录、不装包、不启动任何子进程。PATH 上的条目会全部考虑（仅按大小写不敏感去重），不会被人为截断。
- 全部候选都不存在时报 `executable_missing`，错误信息只提示应设置哪个覆盖变量，不回显候选路径或凭据。
- **只覆盖当前的 Windows x64 原生布局。** 其他平台与 ARM 的布局没有专门支持：非 win32 host 上沿用既有行为（候选按原样给出、不强制 `.exe`），但这不构成对这些平台的支持声明。
- 后台 worker 另有一套自己的可执行文件策略（`CODEX_BIN` / `CLAUDE_BIN`，见下文与 `src/worker.mjs`），本节不适用于它。

### 覆盖变量应该设置在哪里

两类变量的生效时机不同，原因是它们被读取的位置不同：

- **存储根目录**由创建窗口的进程（面板 / MCP 服务）解析，并写入该窗口的记录。因此在启动面板的那个会话里临时设置 `KELIVO_BRIDGE_CLI_HOME` 就够用，新建窗口会记住它。
- **可执行文件**由每个窗口自己的 runner 进程解析（`src/terminals.mjs` 中的 runner 路径调用 `prepareCliChannel`）。可见窗口是用 `wt.exe ... --reloadEnvironment` 启动的，读取的是用户/机器环境，**不会**继承面板所在会话的临时变量，`KELIVO_BRIDGE_CODEX_BIN` / `KELIVO_BRIDGE_CLAUDE_BIN` 也不会写进窗口记录。

在 PowerShell 中只执行对应客户端的一行，并换成机器上的实际路径。

```powershell
[Environment]::SetEnvironmentVariable('KELIVO_BRIDGE_CODEX_BIN', 'D:\tools\codex\codex.exe', 'User')
[Environment]::SetEnvironmentVariable('KELIVO_BRIDGE_CLAUDE_BIN', 'D:\tools\claude\claude.exe', 'User')
[Environment]::SetEnvironmentVariable('CLI_LINK_AGY_BIN', 'D:\tools\agy\agy.exe', 'User')
```

设置后对**下次启动或恢复会话**生效；正在运行的 CLI 不会重新解析可执行文件。

## 命令行入口

体检：

```text
node src/doctor.mjs [--project ID] [--root PATH] [--json]
```

`checks.node` / `checks.git` / `checks.codex` / `checks.claude` 表示各依赖是否可见；`ok` 只要求 node 与 git 正常。`modelTraffic` 恒为 `none`。

面板：

```text
node src/dashboard.mjs [--root PATH] [--project ID] [--port NUMBER] [--read-only]
```

- `--project` 默认为 `default`，指定工作台、派活及新建窗口的协作空间。旧源码安装请显式传入原空间 ID。窗口列表展示同一数据目录下的各个空间，显示、恢复和渠道设置沿用每张卡片自己的归属。
- `--port`：默认 `4318`。仅监听 IPv4 回环地址 `127.0.0.1`。
- `--root`：CLI Link 数据目录，默认取 `KELIVO_BRIDGE_ROOT`，否则是相对源码目录解析出的同级 `shared`。在 worktree 或非常规目录结构下建议显式传入。
- `--read-only`：只读围观面板，拒绝一切写入。

两个 Windows 入口脚本 `run-bridge-mcp.cmd`（MCP stdio 服务）与 `run-coordinator.cmd`（协调器）都按脚本自身所在目录定位 `src\`，并使用 PATH 上的 `node`，因此仓库可以放在任意盘任意目录；调用参数与真实退出码原样传递。

协调器默认只预览调度；加 `--execute` 后，当前源码会为选中的 CLI profile 打开原生可见窗口，由窗口自行领取任务。只有显式 `--headless` 才使用后台 worker。已有 external/Desktop 任务保留原归属，面板中已经打开的交互窗口不需要协调器。完整说明见[后台协调器（英文）](TECHNICAL-REFERENCE.en.md#background-coordinator)；旧安装是否包含默认可见行为须核对实际构建。

## 渠道与会话记录归谁管

- **渠道**：直接点击窗口列表中名称下方的渠道即可选择。面板读取 CC Switch 和 Magpie 中兼容的已保存连接，不改动两者的全局选择。凭据只供对应 CLI 及其窗口中转使用；面板与工作流存储只保留公开的渠道元数据。渠道管理器改选不会影响已经打开的 CLI Link 窗口；没有可用当前渠道时需要显式选择。
- **原窗口热切换**：运行中的 Claude，以及升级后新启动的 Codex，可在兼容的 CC Switch 渠道间直接切换。保留窗口、原生会话、模型、权限、任务及守护，下次请求使用新连接。Codex 中转与现有 runner 同进程；关闭诊断采集仍支持路由，不逐请求保存正文或写入诊断记录。已接受的请求及其一次兼容重试保持原渠道，新渠道不能加载时明确返回错误。旧版 Codex runner 需正常重开一次；涉及 Magpie 的切换也需退出 CLI 后恢复。切换不证明新渠道可用，本轮最初渠道与后续选择分开保留。
- **Claude 窗口的会话**：其 `projects` 目录与 CC Switch 中配置的 Claude 目录共享（Windows 上以 junction 实现），因此 CC Switch 能浏览和删除同一批会话文件，其中也包含 Claude 的按项目自动记忆。渠道设置、凭据、hooks 与 CLI Link 身份仍然各自独立。首次启动前会在检查冲突后迁移既有私有历史，并保留一份 `projects.bridge-backup` 副本；已在运行的窗口下次启动时才加入共享。
- **删除前先退出对应 CLI。** 删除共享会话不影响 CLI Link 已有的任务结果与接手资料，但该原生会话将无法再恢复，CLI Link 不会从迁移备份里恢复它；CC Switch 也不会删除这些迁移备份。
- **名称与整理**：停止 Claude 后，可在“下次启动设置”改会话名称，使用原生 `custom-title` 元数据；原生 `/rename` 的标题也会在刷新时读取，Windows Terminal 固定标题在下一次恢复时更新。CLI Link 归档可还原，Claude 原生记录改为 `.jsonl.bridge-archive`，附属文件与项目记忆保留。CC Switch 删除原生会话后，CLI Link 刷新时隐藏已退出且历史缺失的空壳；未确认进程状态不视为已退出。操作前关闭使用此会话的所有窗口。
- **窗口与任务记录**：窗口是主入口，历史在窗口详情中按需查看；“任务记录”按当前客户端范围展示任务与结果。一个会话可以做多项任务；归档或删除会话不会删除任务结果，也不会伪造新会话接替它。
- **Codex 窗口的会话**：CC Switch 管不到。CLI Link 为 Codex 写入的 `config.toml` 设置了 `history.persistence = "none"`（不保留跨会话输入历史），可恢复的会话记录写在该窗口自己的 CLI home 下 `sessions` 目录，不在 CC Switch 的管理范围内。

折叠的 **CLI channels** 为每类 CLI 设置协调器回退渠道。代理自身的渠道绑定优先，即使不带 `--bootstrap` 也不会改用回退项；无绑定时，回退项既用于协调器下一次新建原生窗口，也用于显式 `--headless` 任务。清空回退项后，新原生窗口采用 CC Switch 当前兼容渠道，只有 headless 回到协调器环境配置。它不修改已存在窗口、正在运行的进程或面板新建表单的独立选择。

## 原生自动压缩

新建或编辑已停止的 Codex / Claude 窗口时，可设置 **自动压缩窗口（token）**，范围 100,000–1,000,000。新建表单预填 200,000；接口新建时省略 `autoCompactTokens` 也采用 200,000，包括原生任务助手与协调器可见派发。清空表单字段或显式传 `autoCompactTokens: null` 才使用 CLI 原生默认。编辑时省略字段保留原值，`null` 清除覆盖；旧记录及旧创建请求的重放保留其原设置。Codex 启动通过 `-c model_auto_compact_token_limit=<值>` 覆盖；Claude 使用原生 `--autocompact`，要求 Claude Code 2.1.221 或更高版本。

当前源码候选的 Codex / Claude / agy 托管窗口可在运行中单独调整阈值：设置页点击“应用”后，CLI Link 等本轮结束，再在同一终端重新加载原会话。工作、审批等待和原生仍在执行的回合不会被打断；任务、attempt、检查点、渠道和权限保留。原生启动回执到达后才显示“已应用”，进程启动本身不作为确认。启动失败保留原保存值；不会因此额外发模型消息。旧 runner 需要先重新打开一次。Codex 复用已有检测循环，Claude/agy 复用已有心跳，因此空闲后可能最多等待一个心跳周期（默认15秒）。实际安装与原生验收范围见[当前版本](CURRENT-RELEASE.zh-CN.md)。

这条面板路径是原会话重载，并非在旧进程里即时改值。2026年11月28日本机Codex 0.153.4的隔离验证中，即使`config/batchWrite`带`reloadUserConfig: true`并且`config/read`已读回新值，现有会话仍按旧阈值压缩，所以不能仅凭保存成功标记生效。Claude 2.1.319的原生`/autocompact 300k`在stream-json进程中即时更新，命令本身不请求模型；但当前托管TUI没有接通此控制入口，CLI Link不把斜杠命令作为普通消息发给模型。仅改Claude settings文件也未使已加载的会话更新。

原生已禁用压缩时不会强行开启；环境变量覆盖仍优先，存在该覆盖时不开放或拒绝这项运行中修改。超过模型上下文上限的数值仍受原生客户端上限约束；“已应用”确认参数已随原会话加载，不表示模型上下文上限扩大。清空移除本窗口启动覆盖，仍遵循原生和渠道的默认配置。

本机Codex 0.153.4与agy的空闲重载没有立即确认hook，面板先显示“等待CLI确认”，再显示“等待下次输入时确认”。继续正常使用原窗口即可确认，不必额外请求模型。agy托管stream模式已验证同session/run的200k→300k→默认：普通输入前保留旧值并等待，输入后原生回执才标记已应用。它不代替可见TUI或真实渠道验收。

Claude 2.1.319已按产品实际15秒检查节奏，在交互终端连续完成200k→300k→默认：同会话/run、三次全屏启动，原生失败计数始终为0，没有额外模型请求。此前退回经典模式发生在3秒加速夹具中，第二次重载距新进程启动不足9秒。原生全屏启动有10秒健康观察期，过早强制结束会记为失败；测试加速不能当作生产体验。这里保留产品节奏，不改原生渲染设置或清除失败标记。见官方[全屏说明](https://code.claude.com/docs/en/fullscreen)。

固定本地接口报告的token用量还验证了两类边界：Codex的300k阈值在250k不压缩；1M阈值在700k不压缩、900k压缩，该测试模型报告有效窗口828,400。agy 1.5.18在报告250k时，200k阈值产生原生checkpoint，300k不产生；自定义模型声明128k窗口时，1M覆盖在报告140k后仍产生checkpoint。这些是当前原生分支的本地证据，不是实际供应商计量、精确临界值或所有模型统一上限。

此选项只设置窗口大小，不会强行开启 Claude 已禁用的压缩。Claude 的原生 `autoCompactEnabled`、`DISABLE_AUTO_COMPACT`、`DISABLE_COMPACT` 继续生效，`CLAUDE_CODE_AUTO_COMPACT_WINDOW` 仍优先于窗口参数；CLI Link 不改全局 Claude 或 CC Switch 设置。

Claude 和 Codex 主会话的 `PreCompact` / `PostCompact` 回执通过当前窗口、run、session 和工作目录归属检查后，只记录开始/完成、自动/手动来源和时间。摘要正文与自定义压缩指令不进入 CLI Link。压缩后的 `SessionStart(source=compact)` 仅为仍归属当前执行方的任务补入 task ID 与 attempt，并要求重新读取最新任务、交接与检查点，不重新领取，不增加预算。带有 `agent_id` 或独立子代理转录路径的事件会被拒绝，即使它与主会话共享 session ID，也不能修改主会话状态或取得任务恢复指引。Claude 的压缩开始还会作废待执行的续跑计划；完成可解除“需要压缩”的旧提示，但不会自行发起新回合。

这是按上下文用量触发的 CLI 原生压缩，不是“连续断流几次后强制 `/compact`”。429、认证、计费等错误保留原分类。Codex 保留渠道的 `model_context_window` 和 `model_auto_compact_token_limit_scope`；窗口阈值明确清空时，也保留渠道的 `model_auto_compact_token_limit`。不会因压缩回执增加重试、唤醒或自动接任务，压缩恢复指引不替它接收或确认消息。新增 hooks 仍遵守原生信任检查；可选的面板审批启动流程如何信任 CLI Link 自己的 hooks，见 [启动选择](STARTUP-CHOICES.zh-CN.md#工具审批)。保存阈值或看到启动参数只证明配置生效，实际压缩须以原生开始、完成回执确认。

Codex CLI 的 `Interrupt` 只表示人工中断；当前集成使用原生 App Server 的失败回合元数据及原生队列恢复。普通可恢复错误，包括限流、账号并发满、断流和明确 524，在检测并复核后当轮投递，不加30/90秒退避或普通两次上限。同一失败回合只发送一次；额度、认证、权限、策略、审批、人工中断和送达不明仍停止。密文/资源绑定的新会话接续继续保留独立次数限制，不受普通重试策略变化影响。

新配置默认1秒、连续恢复不限时长（`maxMinutes=0`）；已保存的间隔和主动设置的正时限保持。Codex runner 可由原生回合完成事件立即触发检查，实际延迟包含状态读取、复核和原生队列耗时。Claude 在异步失败 hook 内等待保存的间隔，默认1秒，可在运行中热开启该窗口的 hook。顶部“会话守护”汇总登记的 CLI 和外部 Desktop 会话；窗口行也有自己的守护开关。范围、回执及停止条件见 [恢复守护说明](recovery-guard.md)。

## 新建窗口的渠道与完全访问

面板新建表单默认选中 CC Switch 当前兼容渠道及其模型。本次手动选择渠道或填写模型优先；刷新渠道不覆盖已手选的渠道。未填写模型时采用所选渠道模型。选择具体卡片的窗口保持该卡片，之后在 CCS 改选不影响它。接口创建省略渠道时可采用当前 CCS 卡片；没有可用当前卡片时要求显式选择，不随意挑选其它渠道。

CC、Codex CLI、agy CLI 可选择“跟随 CCS 路由”（API ID 分别为 `ccs-routing:claude`、`ccs-routing:codex`、`ccs-routing:antigravity`）。先在 CCS 配好对应客户端的路由并启动服务，再在 CLI Link 新建或切换渠道时选择此项。CCS 注入上游密钥并选择实际渠道；窗口仍保留自己的模型、权限、任务和会话。停止服务后明确失败，不自动退回直连卡。

服务总开关与客户端接管分开：已经配置好的后台服务可以供部分 CLI 使用，Desktop 和选择固定卡片的 CLI 继续直连。接入同一客户端路由的 CLI 共用 CCS 的渠道组合及顺序；是否故障转移取决于 CCS 中该功能是否已开启。CLI Link 只读取这些设置，不在 CCS 创建卡片或队列。agy 路由沿用 CCS 网关协议，同一队列须为相同协议；官方账号、无密钥及自定义 CA 的卡不属于可路由网关。agy 网关协议改变需要按启动配置重新接续，不能等同于 CC/Codex 的原窗口渠道热切换。

例如主控可以要求“新开三个 Codex CLI，渠道选跟随 CCS 路由；其余窗口不变”。渠道组合及顺序在 CCS 维护，不限定 chat1／2／3。CCS 的聚合（Stack）把多家的模型放在一个列表供选择，不等同于自动故障转移。渠道列表的“已开启”来自 CCS 保存的服务开关或接管状态，实际连通情况以请求结果为准。

CCS 4.0.47 的常规“开启故障转移”命令仍要求应用已进入路由模式；仅点“设置 → 本地路由 → 服务 → 启动”不会启用故障转移。从未配置过故障转移、又要求 Desktop 始终保持直连时，这套首次配置入口尚未接通。退出最后一个路由客户端或重启 CCS 后，还须核服务是否继续运行，不能把一次启动当作持续可用。

CC 和 Codex CLI 在这种场景可用 CLI Link 的“自动切换渠道”：在会话守护设置中维护一套渠道组合和顺序，选用它的窗口在最终报错后换家并续接原会话；固定渠道窗口保持原选择。它复用现有 runner 和会话守护，与 CCS 的同一次请求内故障转移分开。两项择一；安全/策略拦截、人工停止与待批准不会靠换家继续，渠道间隔和本次故障时限仍适用。CLI Link 不会为了初始化 CCS 路由而改写其数据库或临时接管 Desktop。

新版 CC 和 Codex 的转发在原 runner 内运行，关闭诊断仍支持路由热切换，不新增常驻进程。选择路由后，下次请求会重新读取 CCS 的监听地址和路由状态；升级前启动的 CC 使用旧原生设置热更新，重开一次原会话后采用新版行为。守护按实际路由候选叠加特殊限制，但不能控制 CCS 在单次请求内部的换家间隔；不把最终成功当成此前没有拦截。所有 CCS 数据仅只读。

新建 Codex 窗口时，**Sandbox / 文件访问范围** 决定启动参数。

| 选择 | `--sandbox` | `--ask-for-approval` |
| --- | --- | --- |
| 只读 | `read-only` | `never` |
| 工作区写入（默认） | `workspace-write` | `on-request` |
| 完全访问 | `danger-full-access` | `never` |

完全访问允许在工作区外写入且不请求审批。用 Codex 试读前，请核对原生窗口的权限。Claude 使用 **权限** 选择器，可明确选择 `bypassPermissions`。接口与旧记录仍支持布尔型 `fullAccess`：没有显式权限设置时，Claude 的 true/false 分别对应 `bypassPermissions`/`default`；显式 `permissionMode`、`sandbox` 或 `approvalPolicy` 优先。旧记录未带字段则保持原生权限配置，重命名、恢复或省略该字段的设置更新不会降低或扩大旧权限。修改只作用于该窗口下次启动，运行中不能更改权限。

编辑已停止的 Codex 窗口时，“下次启动设置”分别提供 **Sandbox / 文件访问范围**（`read-only`、`workspace-write`、`danger-full-access`）和 **Approval policy / 授权方式**（`on-request`、`never`），保存后下次启动生效。原生 CLI 中后来调整的实际权限优先于窗口保存的旧设置。

## 保存启动选择与面板审批

新建明确选择 bypass / 完全访问时，“启动选择”默认保存目录信任和完全访问提示确认，Claude 同时跳过欢迎引导，Codex 不默认初始化 Windows 沙箱。其他权限默认手动；用户显式改选优先。已有窗口保持自己的选项，恢复或携带任务重开沿用同一组选项；切回手动不会清除原生已经保存的决定。

`createTerminal`、`configureTerminal`、`openNativeTask` 及原生任务脚本接受独立的 `startup` 对象；新建省略时按上述显式权限选择默认，更新省略时保留已有设置。`startup.confirmFullAccess` 仅确认已选择完全访问时的风险提示，执行权限仍由 `permissionMode`、`sandbox`、`approvalPolicy` 或兼容的 `fullAccess` 决定。`startup.panelApprovals` 在保存模式下可将受支持的工具请求交给面板处理，不改变权限或新增永久允许规则；“决定已保存”也不代表工具已经执行成功。字段、示例及失败处理见 [保存原生 CLI 的启动选择](STARTUP-CHOICES.zh-CN.md)。

支持原生接单的新窗口默认开启自动接单和会话守护，采用当前默认及渠道规则；显式 `autoReceive:false` / `recover:false`、旧窗口和旧请求重放保留原选择。简写示例：`CLI Link：Codex×2，渠道A，模型名 max，bypass。` 同一个主控聊天创建的 CLI 自动放进同一 Windows Terminal，各占一个标签；CC 与 Codex CLI 可以同窗，目录或代码仓库不同也按主控聊天归组。不同主控聊天各自成窗。关联或切换 Desktop 上下文来源不会改变创建主控的分组；手动新建且没有可验证主控的 CLI 保持独立。

## 渠道诊断

CC、Codex CLI、agy CLI 可在创建或已停止窗口的设置中开启“记录渠道诊断元数据”（`channelDiagnostics: true`），默认关闭，下次启动或恢复时生效。在窗口详情 → 诊断查看该窗口及各次运行的元数据；代理由对应 runner 管理，CLI 退出后停止。开启诊断的 CC 热切渠道后继续使用本窗口代理，原协议及在途请求保持。

Desktop 使用面板右上角“渠道诊断”中的独立渠道服务，选择对话并创建非活动诊断渠道副本后，还需让 Desktop 实际使用该副本。它不借用某个 CLI 窗口的诊断开关，也不会自动切换活动渠道。服务状态、真实请求接入及请求对话归属分别核对；服务恢复、暂停和停止流程见 [渠道诊断说明](CHANNEL-DIAGNOSTICS.zh-CN.md)。

## 权限模式的合法取值

窗口自身 `settings.json` 中 `permissions.defaultMode` 的合法取值为：`default`、`acceptEdits`、`plan`、`dontAsk`、`bypassPermissions`、`auto`；非法值会报 `invalid_cli_configuration`。CLI Link 安装 hooks 时会保留既有设置与各窗口的权限配置。

交互式 Claude 窗口的启动参数包含 `--allow-dangerously-skip-permissions`，因此模式选择器里可以选到 bypass permissions。没有显式 `fullAccess` 的旧窗口保留已保存的默认模式；新窗口的显式选择按上节设置。自定义启动器仍可指定初始模式。正在运行的 CLI 不会重新加载启动参数。

## 窗口里的 agent 实际走的顺序

面板的**接活指令**已经把下面这套顺序写好了，正常情况下你不需要自己调用这些工具。此处列出是为了便于排查问题，或让一个已有窗口手动接入：

`cli_link_list_terminals` 省略 `project` 可发现所有 CLI Link 窗口，指定 `project` 则只读该项目。统一列表不迁移窗口或合并任务；后续任务操作沿用各自的项目和 agent 身份。

1. `cli_link_get_next_work` / `cli_link_get_handoff` 读取精简上下文；
2. 需要完整上下文时（接手资料标记 `requiresFullTaskBeforeAction` 时必须）读 `cli_link_get_task`；
3. 新任务用 `cli_link_claim_task` 带当前 revision 领取一次，接力时沿用已有领取和尝试；
4. 里程碑处 `cli_link_save_checkpoint`；
5. 发布结果前先读队列中的追加指令并用 `cli_link_receive_task_instructions` 精确接收，再用 `cli_link_update_task` 回传结论与真实验证。原生执行者成功时提交 `status="completed"`；有配置检查时，由 CLI Link 转成 `awaiting_review/checks_pending` 等主控结算。不要直接提交 `awaiting_review`，也不要为纠正回报状态重新领取任务。

0.4 开发版中，受管 CLI 的检查点、指令签收和结果回传都要匹配当前运行和任务登记。原窗口重开或在窗口内重载 CLI 后，原领取可以保留，旧进程的连接不能继续写入进度。若提示运行已变更，在接手窗口重新读取任务和交接，核实当前领取。若要求先读会话交接，完成这一步再继续。无需重新领取。

普通来信可在领取任务前签收。受管的 Codex CLI、Claude Code 和 AGY CLI 只能用当前窗口的身份签收，指定会话的信还要匹配会话编号。接力时原窗口已经退出，未签收的定向信仍留给原会话。

在 0.4 开发版中，受管 Codex 窗口使用约定日志目录后，`cli_link_get_handoff` 可返回 `autoHandoff`。先读完整任务并核对这次领取和检查点。即使 `recordedDelivery` 为 `confirmed`，也只证明当时的投递。投递不明时不要重发。缺少该字段的旧记录仍需人工核对。参见[0.3.111 发行说明](release-0.3.111.zh-CN.md#受管-codex-cli-的限额告警与自动接力)。

升级后新启动的 CLI Link 自有窗口在领取任务时，会核对窗口、项目、agent 和当前启动身份，再关联 runner 与 CLI 进程。关闭自动接活也能使用。任一进程仍存活时不能接管。两者均退出后，先排除仍需复核的接力，再按原有预算恢复任务。旧的未绑定领取记录、手动加入的外部客户端仍需核实原执行者，不能仅凭缺少活动记录接管。已有窗口须在停止后重新启动或恢复，才能载入新的绑定配置。

后续源码将原生窗口已有的Windows进程创建时间核对复用于任务观察、交接、回收和继续条件。旧PID若对应在记录之后才创建的另一进程，不再当作原执行者仍活；检查失败、缺少时间或仍有任一原进程时继续保留保护。后台工作/检查进程另记PID收录时间，避免把晚于初始领取的正常进程误判为复用；旧后台记录缺少这项证据时不凭初始领取时间解除保护。观察只读取元数据，不停止任何进程，也不重置原attempt、会话、检查点或授权预算。

任务所有权、尝试次数预算、恢复与接管的完整规则见[故障转移与恢复（英文）](TECHNICAL-REFERENCE.en.md#failover-and-recovery)；Desktop 作为控制方时的工具顺序见 `DESKTOP_WORKFLOW.md`。
