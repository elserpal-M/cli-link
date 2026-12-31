# Antigravity 接入

CLI Link 为 Antigravity App 和 CLI 提供标准 MCP 配置。CLI 托管与 App 协作分别验收；登录和模型选择继续由 Antigravity 管理。

## 用 agy 指挥 Codex Desktop

1. 在 CLI Link 面板选 **agy App → 接入 App 聊天**，把复制的指令发到要当主控的 agy Desktop 聊天。接入后确认这个聊天的 **有消息或结果时通知** 已开启。使用 agy CLI 当主控时，沿用该 CLI 的会话身份，结果可在当前回合或下一次输入时读取。
2. 在负责执行的 Codex Desktop 聊天启用同一协作空间的 **有消息或结果时通知**。在 agy 聊天里说“把这项工作交给 Codex Desktop 的〈聊天名〉，结果回到这里”，并说明要做的工作。主控通过 MCP 核对两个聊天的登记身份，创建任务时用 `targetAgentId` 指定执行聊天，用 `replyToAgentId` 指向自己。重名时用聊天 ID 核对。
3. 目标聊天收到通知后读取并领取任务，完成时提交一次结果。agy 主控用原任务号核对结果包并签收。面板显示待领取时，attempt 仍为 0。已绑定的 App 空闲时可自动收结果，待批准或手动停止的聊天保留其原生状态。

已有 Codex 聊天的定向建单通知属于 0.3.110 安装后的源码修正。在此前的安装包上，已经建好的定向任务可在指定的 Codex 聊天里要求“读取并领取原任务〈任务号〉，完成后回传给派单者”。需要单独新建 Codex 执行聊天时可用[新建 Desktop 聊天并派工](DESKTOP-CREATION.zh-CN.md)。

## App 协作状态（2026-12-07）

App 的 MCP 配置可以长期保存，不需要每个新聊天重新添加服务器。原生工具加载、CLI Link 对当前聊天的身份绑定、把指定聊天显示到前台是三个独立步骤。以下历史失败不能合并成“App 不支持 MCP”。

- 已有普通聊天和由产品创建的新聊天，都已有领取、检查点及回传证据；新聊天的首轮 MCP 加载缺口已补交互式默认代理初始化。相关代码已随0.3.105安装，不再是仅开发稿。
- 自 0.3.106 起，CLI Link 创建的新聊天使用首轮原生 Hook 核对身份并接收定向任务。12 月 7 日核对的 0.3.108 安装目录中，App 连接、创建聊天和服务模块与已验证文件一致。普通手动聊天可使用显式连接入口，终端命令和 MCP 工具分别遵循其已授予的权限。
- 全局权限预设和项目覆盖已由官方支持；个人账号自 App 2.30.0 起，在输入框选择权限档位只改变当前对话，不等同于修改全局默认。全局入口在设置中。本机已有 MCP 与具体连接命令的长期允许记录；新建聊天实际继承、独立 App 自动显示指定聊天和自然故障恢复的完整组合仍分别待验。

产品新建聊天的首轮 `PreInvocation` Hook 核对原生对话ID、工作目录和创建回执，复用同一绑定及收件流程。普通手动聊天不会因此自动接入；原MCP权限和工具审批不改变。2026-12-05在App2.38.0、Gemini4 Neon Low和原Default权限下，新小会话已真实完成自动绑定、领取、检查点与唯一结果（attempt1），未新增权限批准。临时Hook和测试Sidecar已撤下，原MCP、其他Hook、服务定义和配置核验一致。实现随后已随0.3.106安装；这不代表所有长期连接或旧App进程都已刷新。权限匹配依据见[官方权限说明](https://antigravity.google/docs/permissions/)。

第一轮真实验证中，模型先报告MCP工具尚未出现，再在同一会话完成任务。717只读轨迹确认原生配置`nonBlockingTurnLoad=true`，首段有两次终端检查；不能据模型这句话推定权限失效。后继实现只在产品新建聊天的首次发送中设置`toolConfig.mcp.nonBlockingTurnLoad=false`，让原生MCP初始化完成后再开始规划，不增加固定等待或复制工具配置。718新小会话回读确认该值为false，直接读原生工具schema并完成同一闭环，终端命令0次；Default权限和配置保持，73项相关测试通过。此实现已随0.3.106安装，受控样本仍不保证所有启动耗时或新账号默认权限。

App2.38.0当前前端的普通深链仍仅处理prompt/project/section，指定聊天没有自动切到前台；两次测试均经侧栏人工式导航打开。保留该限制，不把背景执行成功当成前台显示成功。当前首轮加载修补不改普通用户聊天、运行中会话或CLI的原生命令备用入口。

## 连接

使用 `terminalConnectionInfo(root, { project, agentType: "antigravity" })` 生成当前安装对应的 `configs.antigravityJson`。将其中 `mcpServers.cli_link` 合并到 `~/.gemini/config/mcp_config.json`，或仅用于某个工作目录的 `.agents/mcp_config.json`。保留其他服务器、登录配置和权限设置。

配置包含 Node 路径、CLI Link 的 `src/server.mjs`、共享数据根目录与协作空间，以及 `CLI_LINK_CLIENT=antigravity`。不要在共享配置中固定 agentId：每个 App/CLI 对话各用一个身份；同一对话续接继续使用原身份。

在 Antigravity 的 MCP 管理器重新加载 `cli_link`。CLI 中可使用 `/mcp`；App 中在 MCP Servers 管理连接。工具目录能加载后，让当前对话按连接信息中的 `context` 注册。当前采用 `agentType=antigravity`、`runtime=external`；`runtime=desktop` 是 Codex Desktop 的原生唤醒接口，`runtime=cli` 是托管执行器，两者不用于此阶段的 Antigravity。

## 协作

1. 主控读取该对话的注册信息，派任务时指定其 `targetAgentId`，并将 `replyToAgentId` 设为主控身份。
2. Antigravity 读取自己的消息、准确任务和交接；用当前 revision 领取任务。仅连接 MCP 不自动接单。
3. 执行中保留工作目录、任务 ID、attempt 和主控归属；追加要求通过现有指令领取机制处理。
4. 代码、验证及产物清单完成后，用 `cli_link_update_task`、`sender=antigravity` 交付一次；它自动发送结果回执，无需再发相同 handoff。中途用 checkpoint，后续修订引用前一结果包。`replyToAgentId` 对应的主控或副手核收，集中结论再交上一级。

需要独立审查时，仍先准备隔离工作树。阻塞后的新增尝试仍需主控显式允许，不因重连或模型变化而清零。已领取任务记录其开始时的模型，注册元数据变化不重写执行历史。

## 原生 CLI 托管与接续

agy 已随0.3.77加入正式的窗口列表、新建、接入已有窗口、详情设置和守护入口。新建选择 CCS 的 agy 渠道和原生模型名称，例如 `Gemini 4 Neon (High)`，模型标签与接口模型 ID 不能直接互换。主控使用现有 `openNativeTask(..., { agentType: "antigravity" })` 派工，窗口身份为 `terminal-antigravity-<windowId>`；领取、检查点、追加要求和一次最终回传仍使用原工作流。原有维护入口继续保留。

Windows 托管启动只给该子进程设置隔离的 `USERPROFILE`，数据位于 `<windowHome>/.gemini/antigravity-cli`，MCP 与 hooks 位于 `<windowHome>/.gemini/config`。明确设置 `modelProvider=gemini`，API 密钥只在子进程环境中传递。普通 CLI 不接受 ACP 的 `--gemini-dir`、`--app-data-dir` 参数。2026-11-28 的本机纯本地检查确认：保留原 `HOMEDRIVE`/`HOMEPATH` 时 Git 配置仍可找到，Windows OpenSSH 的 `ssh -G` 仍使用原用户的配置目录；未复制凭据或修改全局配置。其他依赖用户目录的工具不由这两项检查代替验收。

CCS agy 渠道的 `config.customModelsConfig` 随该渠道加载，包括原生模型标签、API模型映射和能力。仅复制模型定义，不继承该渠道其他权限或登录设置。换到未配置自定义模型的渠道时移除旧渠道定义；原有会话、窗口权限与信任目录保持。面板显示的名称不代替上游实际调用验证。

本机1.5.18的API-key模式实测：`modelName` 使用 `gemini-api://<API模型ID>`，地址由渠道的 `GOOGLE_GEMINI_BASE_URL` 提供。官方settings schema所写的带地址完整URI，在该版本会成为模型路径的一部分；该形式没有通过本地准确路径验证。CLI Link保留渠道原配置，不猜测或自动改写模型名。

### agy CLI 跨会话只读

在窗口菜单点「复制对话引用」，再到「设置 → 跨会话只读」粘贴 `antigravity-cli:<UUID>` 并点「共享会话」。若要共享全部 agy CLI 会话，勾选 agy CLI 并开启按客户端共享。该权限与 agy App 独立，复制引用不会授权，旧设置也不会自动扩大共享范围。

用 `cli_link_list_sessions` 指定 `client="antigravity-cli"` 查找，或将引用作为 `sessionId` 传给 `cli_link_read_session`。只读取本地导出，不会启动、恢复或接管窗口。导出目录如下：

- 独立安装：`<用户目录>/.gemini/antigravity-cli/brain`
- 托管窗口：`<窗口主目录>/.gemini/antigravity-cli/brain`，Google 账号也可能使用 `<窗口主目录>/google-account/.gemini/antigravity-cli/brain`。指向同一目录的入口会去重。

各目录下的 `<UUID>/.system_generated/logs/` 中，优先读取 `transcript_full.jsonl`，按与 agy App 相同的规则用 `transcript.jsonl` 补读。导出缺失或不一致时请查原生历史。长消息续读请传回 `continueAt` 中的全部字段。

### CCS 4.0.47 网关与路由

新建 agy CLI 可选择“跟随 CCS 路由”，使用窗口自己的配置连接 CCS 的 `/agy` 入口。CCS 决定请求内的上游与故障转移；CLI Link 保留该窗口的会话、任务和守护，不改 App 的共享网关或 Google 登录。

直连渠道保留 CCS 模型的显示名、上下文、输出上限和思考能力；直连不生成 `@high` 等路由专用模型。路由的思考档位沿 CCS 的模型变体，Genai 从 CCS 发现模型，OpenAI 协议在开窗时写入带完整选项的模型表；聚合成员复用 CCS 已登记的 key。更换协议或 OpenAI 模型表后，要重新加载窗口才会采用新契约。

4.0.47 新增的 `modelOptions.<模型>.supportsImages: true` 随 Genai 直连模型写入窗口配置；OpenAI 协议不写该能力，Genai 路由及聚合仍使用 CCS 的模型发现，不额外注入模型表。这项补充已随0.3.103安装，通过配置落盘不等于真实模型已读图；只有上游本身支持图片时才应在 CCS 开启。既有窗口在下一次加载渠道配置时采用新值，不修改正在使用的 App 账号或全局网关。

守护只合并实际可用的同协议成员规则：官方登录、无 Key、自定义 CA 或不发布模型的聚合成员不会冒充路由候选。CCS 退出或配置暂不可读时保留已确认的渠道限制。CCS 内部故障转移仍独立于 CLI Link 的继续间隔；这不代表能阻止 CCS 自身的下一次尝试。

这部分已通过配置准备、模型表、全局文件保护和守护的合成回归；实际 CCS 服务与原生 CLI 的新组合尚待验收。原生账号与已有 App 协作证据保持。

### 交互终端当前限制（2026-11-29）

真实 Windows Terminal 能打开并续接原会话，但 agy 的交互首轮可能先于 MCP 工具加载。可见终端的本地固定接口复现了首轮没有 `call_mcp_tool`；加载完成后同一任务能够领取、保存检查点并回传。官方仓库 `google-antigravity/antigravity-cli` issue #845 也记录了这一交互启动问题。交互首派与续接已有下述实际证据，不以 `--print` 成功代替交互验收。

当 `call_mcp_tool` 尚未出现时，托管窗口可通过原生 `run_command` 调用 `scripts/native-tool.mjs`，用原窗口的配置连接 CLI Link。参数写入 JSON 文件，工具名和参数格式可用 `--list` 和 `<工具名> --schema` 查询。0.3.108 使用 UTF-8 参数文件。后续 109 源码还接受带字节序标记的 UTF-16，支持 Windows PowerShell 5.1 和 PowerShell 7 用 `ConvertTo-Json` 配合 `>` 写出的默认格式。输入有损坏时，用有效 JSON 重新保存再提交。

在 PowerShell 中读取返回对象时，将备用命令的输出传给 `ConvertFrom-Json`。Windows 管道中的非 ASCII 字符使用 JSON 转义，解析后即可读取原文，无须调整控制台代码页。备用入口遵循原生命令权限，服务端仍核对窗口身份、run 和任务 revision。原生工具加载后可在同一任务上继续使用 MCP。

原生schema文件存在、SessionStart/PreInvocation等待和按工具设置 `eager` 均未保证工具进入首轮快照；这些实验没有加入产品。2026-11-28 经正式派工入口、真实 Windows Terminal 和一个已配置的 API 渠道完成全新小任务。2026-11-29 渠道恢复后，已安装0.3.78接续原小测试：保存检查点、关闭重开同一原生聊天、核收追加指令并交付；execution、attempt=1、检查点保持，最终回执一次。首段实际采用备用入口，续接段使用原生MCP。旧渠道故障记录保留，不把隔离任务回执入箱当作正式Desktop自动唤醒验收。

`scripts/native-tool.mjs --list`仅返回当前MCP公布的工具名；再用准确名称查询schema，减少工具名猜测。该补充已随0.3.79安装，相关16项本地检查通过，未额外调用模型或推算账单节省；运行中的旧入口仍按自身加载版本判断。

新建agy窗口的首次配置提供“跳过首次设置”；Full access的新窗口默认勾选，也可以取消。颜色默认跟随终端，已有配色保留；所选目录的信任沿用原设置。实现只在该窗口隔离配置中保存原生向导完成状态，不复制App登录。原生1.5.18的全新API-key窗口已经实际验证：通过CLI Link准备后直接进入输入界面，无配色/数据使用向导，`/config`显示`Enable Telemetry off`，没有模型请求。没有设置无效的`enableTelemetry`字段，也不替用户同意收集互动数据。这个结果限于新的隔离API配置，不覆盖用户另行修改过的账号偏好；API服务商的数据保留也由其自身设置决定。

运行中修改压缩阈值已观察到原会话重新启动，但空闲加载不一定发出 SessionStart/PreInvocation 回执。未收到新进程的原生回执时显示“等待 CLI 确认”，稍后显示“等待下次输入时确认”；数值仍保留原来已确认的值。正常输入后的原生回执才能改为已应用，不为了确认阈值额外请求模型。精确触发量与全部原生组合仍待验。

原生标题由 CLI Link 管理，配色继承终端，信任仅作用于所选工作目录；Full access 传原生 `--dangerously-skip-permissions`。运行中压缩阈值沿现有入口排队，确认本轮空闲后重新加载原会话，保留任务/attempt/渠道/权限/检查点；新进程的原生 hook 回执确认生效。它不是原进程即时热更新。默认值移除窗口的 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，不改用户 Desktop 的阈值。精准触发 token 数和完整可见 TUI 重载仍待验证。

共用派工入口曾把未填写的权限字段当作显式设置，导致 `fullAccess` 被忽略；源码已修正。新建原生交互会话已在固定本地接口下实际执行 `write_file`，没有人工批准，目录信任与API渠道保持。内部检查请求仍执行；该结果不代替首次MCP派工或真实供应商兼容验收。

守护消费原生 `Stop(ERROR)`，使用同一默认/窗口/渠道规则；只对已分类的暂时错误返回一次 `continue`。当前原生 hook 使用 `transcript_full.jsonl` 和 `ERROR`/`NO_TOOL_CALL` 等枚举，适配器也接受公开示例中的形式。额度、认证、手动停止和执行上限不自动续发。回合中的待办提醒按消息 ID 去重，不把每次 `PreInvocation` 当作新用户输入。尚无已验的原生空闲推送入口，因此不提供 agy 空闲自动接单开关；已有会话可在下次输入或正常回合结束时接收新提醒。原生归档/删除也未开放。

本地固定Gemini接口已验证真实CLI生成、准确会话回执、同一会话续接及一次503自动恢复，该组没有付费模型请求。托管任务领取/完成通过原生print模式；200k→300k→默认也在真实托管stream模式完成，正常输入后确认，原session/run保持。另已核原生触发：报告250k时200k压缩、300k不压缩；声明128k的自定义模型在1M覆盖、报告140k时仍压缩。该 API 渠道的真实冷启动和原聊天续接另有上述实际证据，账单未测；可见TUI阈值、其他真实渠道故障与App能力分别验收。

CLI Link 的维护入口 `node scripts/run-antigravity-task.mjs <absolute-request.json>` 可连接一个准确的既有 agy CLI 会话，通过 ACP 加载原会话并派发一个已建立的定向任务。请求包含 `root`、`project`、`taskId`、`agentId`、`sessionId`、`expectedRevision`、`profileDir`、`nativeDataDir`、`channelId` 与可选 `model`；同一执行接续增加 `expectedAttempt`。身份固定为 `agy-cli-<sessionId>`，任务必须定向到它并设置 `replyToAgentId`。

入口从 CCS 的 agy 渠道读取配置，通过 ACP `authenticate(gemini-api-key)` 明确选择 API 认证。密钥只放子进程环境，不写入请求文件。ACP 不接收普通终端的 `--settings`；只传终端设置可能继续使用缓存的 Google 登录。独立 `profileDir` 仅保存 ACP 认证方式并联接原会话目录和准确 brain 目录，不复制登录或数据库。清理时不能跟随这些目录联接删除原会话。

实际任务领取、追加要求领取、检查点、完成与结果包都通过已有 MCP/工作流完成。同一执行接续保持原 attempt、开始时间和检查点；不重新 claim。入口以逐行 JSON 输出消息、工具状态、权限请求和最终结果，控制端用 stdin 的 `permission` 或 `cancel` 回应。权限默认保留 agy 原生确认，未提供选择时不自动同意。进程结束后本会话登记为 unavailable，任务/会话仍保留。

可见原生终端使用 `node scripts/run-antigravity-native-task.mjs <absolute-request.json>`，在 Windows Terminal 里运行这个维护入口。它复用同一任务校验与简短交接，使用 agy 的 `--conversation` 和 `--prompt-interactive` 继续准确原会话；CCS 渠道仍由 CLI Link 读取。请求另含 `executable`、`receiptFile`，不需要 ACP 的 profile。原生 MCP 配置应已连接此 CLI Link。一次只让 ACP 或可见原生进程占用这个会话。

用户明确选择 Full access 时，请求可设置 `fullAccess: true`，仅给本次原生进程传入 `--dangerously-skip-permissions` 并在启动回执记录权限模式；省略时仍保留原生批准，不改全局配置。

原生 TUI 默认按需加载 MCP 工具，通过 `call_mcp_tool` 调用；不能沿用 ACP 已直接注册的 `mcp_cli_link_*` 名称。原生启动提示补一句调用入口，工具参数从原生缓存的 schema 读取，不将整套工具声明重复贴进任务提示。官方说明：`https://antigravity.google/docs/mcp`（Tool loading）。

该维护入口仅为本次进程预设 `modelProvider=gemini`、匹配深色终端的配色及当前任务目录的 `trustedWorkspaces`；权限按明确选择设置。`--dangerously-skip-permissions` 自动批准工具请求，不等于关闭内部检查模型。共用协作规则放在 MCP 连接说明，首次派工只给身份、任务和领取/回传入口；后续接续只给原任务、attempt/revision，并要求先读检查点与新指令。任务要求由 `cli_link_get_task` 读取，不重复注入整段流程约束。早期开发入口的文件编辑、追加要求与四版预览证据保留；日常开窗使用已安装的正式面板和托管runner，当前App能力见下节。

### 检查模型兼容

agy 1.5.18 的官方配置表没有单独替换内部检查模型的选项。2026-11-27 对受验 API 渠道的实测中，主模型 `gemini-4-neon` 返回 200，但 `gemini-3.1-flash-lite-preview` 和 `gemini-3.8-flash` 两项检查返回 404。主任务完成不能作为检查正常的证明。

曾通过临时兼容原型仅替换这两项请求的模型路径，保留提示、参数、响应、错误及原生权限。原生验证发现两项检查分别受约 8 秒、10 秒的截止时间限制；Neon 在这条连接中未及时完成，八次检查均超时，含两次已收到 HTTP 200 的流式响应。因此映射实验未通过，不作为可用选项交付；没有关闭检查或自动切回 Google 登录，兼容原型已移至阶段证据。这是当前连接的实测结果，不证明 Neon 在任何渠道都无法完成检查。

检查兼容与任务执行分别验收。官方仓库 issue #1660（2026-11-19，App共享执行引擎、官方额度429）也有检查失败后主任务继续且界面未提示的用户报告；它不是本机 any/ACP 404 的同一复现，也没有官方结论证明检查可忽略。本机派工、读文件、检查点接续、定向回传、文件修改和预览交付已经实际完成，内部检查兼容仍未通过。后续验证保留原生检查及用户选定的工具权限，分别记录两类结果。

当前公开设置没有发现独立的检查模型或超时选项。若要修复检查本身，优先核渠道能否提供 agy 实际请求的两项模型；切到支持完整请求的渠道或 Google 官方认证也是候选，但需显式选定并实测，官方额度同样可能触发429。来源：`https://github.com/google-antigravity/antigravity-cli/issues/1660`、`https://antigravity.google/schemas/v1/settings.json`、`https://antigravity.google/docs/ide/extensions/acp/`。2026-11-27检索；未找到当前 any/Neon 检查映射的官方修复。

## 当前边界

Gemini 主控需要新开 Codex Desktop 执行聊天时，可以在 `scripts/open-desktop-task.mjs` 的创建请求中同时指定模型和思考等级，例如 `"model": "gpt-6.2-sol", "thinking": "xhigh"`。原生聊天的 `reasoningEffort` 显示当前设置。核对已经完成的工作时，以执行那一轮实际使用的等级为准。

已验证标准任务、定向消息、结果包、原生 CLI 派工和同 attempt 接续。面板托管与守护已随0.3.77安装；0.3.78已完成真实any渠道原会话接续。App的空闲自动收件和错误守护已进入安装版本，产品创建的新聊天在用户批准后完成连接、领取、检查点和唯一回传；原生自动前台及真实故障恢复仍单列，实际范围见下文。原有后台协调器仍只自动执行受支持的Codex/Claude任务。

MCP 初始化、工具目录和隔离任务测试与 Gemini 实际调用工具是不同验收层次；只有 App/CLI 中真正调用后，才记录该原生客户端验证通过。无需提取登录令牌。

官方 App 的 Sidecars 提供 `agentapi new-conversation`、`send-message` 和 `get-conversation-metadata`。2026-11-28，本机 App 2.34.0 已验证一次性 sidecar、创建聊天及读取元数据。Windows 的入口是 `language_server.exe agentapi <command>`；使用 App 原有登录，无需复制凭据。

同聊天消息已做原生验证：App重启后，`agentapi send-message <conversation_id> <content>` 将消息送入测试聊天，模型在原聊天返回指定短回复，没有新建聊天。产品显式投递和本轮空闲自动收件复用这个入口，见下方已有聊天连接流程。

App 全局连接已由用户确认：Customizations → Installed → MCP Servers 显示 `cli_link` 连接正常、42 个工具启用。2.36.0普通新聊天已实际完成 MCP 注册、读取、领取、交付，最终结果包由主控核收。默认 Allow 按具体工具保存；用户另行明确批准后，可以在全局允许列表加入 `mcp(cli_link/*)`，仅允许这个服务的全部工具。本机已保存这条规则；后续用户自行选择 Turbo，原聊天收发测试成功，但不能用它单独证明服务级规则的免提示效果。

App 2.34.0 的 sidecar 新建聊天未加载 MCP：默认、指定工作目录及项目配置、全局插件、原生默认模型几个小测试中，工具均不可用，任务未领取。元数据的 `mcpServers`、`launchedMcpServers` 为空，`customizationDiscoveryConfig` 为 null；全局插件的原生发现检查单独通过。当前不使用这个创建入口自动派正式工作。`--profile` 虽在原生帮助中存在，其加载契约尚未确认，不能直接当作自定义 agent 配置使用。测试配置已恢复，未领取的隔离任务已取消，失败证据保留。

2026-11-28 用户将 App 升至2.36.0，运行文件、快捷方式和安装记录仍指向原D盘目录；原C盘程序目录为指向D盘的联接。新版官方 `ConversationService.CreateConversation` 的空聊天创建/读取通过；另一个新聊天经过一次真实 Flash Lite 首轮回复后仍没有 MCP，并明确报告工具不可用。该入口不用于自动派正式任务，不以付费预热掩盖加载问题。普通已有聊天的协作与此自动创建入口分别成立。

### 已有 App 聊天的显式连接入口

让选中的 App 聊天执行 `node scripts/connect-antigravity-app.mjs connect --root <协作数据目录> --project <项目ID>` 即可连接，不用手写请求文件、聊天ID或revision。可通过 `npm run connect:app --` 使用同一入口；便携包使用随包的Node和该脚本的绝对路径。数据目录须明确提供或来自 `KELIVO_BRIDGE_ROOT`，不会猜源码目录。入口从原生命令环境的 `ANTIGRAVITY_CONVERSATION_ID` 取得当前ID，登记为 `agy-app-<原生UUID>`、`runtime=external`；再次连接保留原身份与投递记录。共享MCP环境不能用来猜当前聊天，连接不读取聊天正文。

同一命令的 `status` 查询连接、`disconnect` 断开、`deliver` 显式投递。Sidecar等没有当前聊天ID的入口须指定 `--conversation <ID>`；可选 `--revision <N>` 保留调用者的版本校验，省略时先读取当前版本再操作。原来的绝对JSON请求文件方式仍保留。

新接入的聊天默认开启回合内收件和空闲通知。重新连接保留原开关。用 `connect --auto-receive off` 关闭回合内收件，用 `--auto-wake off` 关闭空闲通知。断开连接会停止两种收件。回合内收件使用项目的 `PreInvocation` 和 `Stop` Hook，保留已有 Hook。

该路径复用显式投递的事件去重、任务归属、发送预留、同聊天串行、心跳和结果不确定保护。Hook只有当前聊天ID，没有Sidecar连接凭据，因此以当前原生回合为触发依据，不在后台查询或唤醒。注入只有身份、任务与读取入口，不包含任务正文或聊天历史；不会代替领取、ACK或增加attempt。`sent` 对Hook表示输出已写到原生管道，仍不代表模型已处理；管道失败保留不确定记录，不自动重发。

2026-11-29，本机2.36.0的新Flash Lite小聊天确认：正常结束发出`Stop(NO_TOOL_CALL, fullyIdle=true)`，此时公开状态可能尚为running；批准等待仍显示running，无Stop；原生取消后记录`USER_CANCELED`，且不发Stop。0.3.79只在`PreInvocation`和正常Stop收件，不在工具边界、错误、额度/执行上限、取消或未知停止时注入待办。诊断调用的内部取消接口未加入产品。

同日另一个新Flash Lite小聊天验证了模型读取通知：第一轮正常Stop时加入合成消息，产品Hook只输出一次continue通知；模型第二次公开回复包含准确project，之后正常停下，没有再次注入。测试共两次生成、0工具调用，只证明通知被模型读取，不代表完整任务领取、ACK和交付。使用App登录额度，未调用any API；临时配置恢复，隔离绑定关闭。这个收件改动已包含在安装的0.3.79中。

开启收件时，最近 24 小时内符合条件的未读消息仍可提醒。同一聊天的别名共享收件箱。通知不会代替领取、签收或改变尝试次数。自动收件还会核对原生执行结束原因，保留手动停止和工具批准等待。

发送前两次核对准确聊天、未归档、空闲及状态更新时间，确认在线后刷新该身份的心跳，再在工作流锁内确认归属并记录发送预留。刷新不撤销手动停用、降级或冷却。不同项目指向同一聊天也串行发送；发送中或结果不确定的任务不能被提前删除。不确定的投递保留待核，不自动重发。`sent` 仅代表原生发送命令成功，不代表模型已经处理。CSRF 和连接环境只在进程内使用，不写入绑定或回执。

收件只用事件元数据发现待办。显式传入 `skipUnread=true` 开启收件时，系统才用一次快照标记要跳过的旧事件，保留原未读状态。之后到达的消息照常处理。发送前会在锁内复核归属。

2026-11-28，用户保留的普通聊天已完成真实连接→原聊天投递→领取→回传，主控核收准确结果包。一次性 Sidecar 在运行中的 App 加载，测试没有重启 App 或另建聊天，原生记录模型为 `gemini-3.8-flash-medium`；本次未测试 any API。测试暴露空闲后身份心跳过期，原生模型重新登记后完成；上述发送前心跳刷新已补实现并通过本地回归，未再增加付费重测。

此命令入口已随0.3.77安装；原生App启动已实际经固定MCP入口加载该版本并刷新42个工具目录，此次没有发模型请求。0.3.78的[App连接面板](app-panel.zh-CN.md)已通过用户Chrome验收并安装，回合内收件随后随0.3.79安装。

### App 空闲自动收件与会话守护

首次接入使用 `connect --auto-receive on --auto-wake on --recover on`，之后在面板编辑开关和守护设置。一个协作数据根目录共用一个 App 管理的 Sidecar，通过文件变更发现待办，15秒后备检查；无变化时原生状态约60秒检查一次。它只保留事件编号及少量状态，不缓存工作流正文。旧连接不会自动开启新增开关。

空闲投递要求原聊天仍在线、未归档、原生执行正常结束。运行中的任务在原生收件点处理追加信息。错误守护复用现有错误分类以及默认/单窗间隔和持续失败上限；明确的瞬时故障才继续，手动取消、等待批准、额度/认证错误与未知结束保持停止。不确定投递不自动重复；归档和明确删除后从面板隐藏，工作记录仍保留。App 当前没有已验证的渠道身份读取，所以这里使用默认/单窗设置，不承诺自动叠加 CCS 渠道规则。

2026-11-29，真实普通 App 聊天经一次接入后，由 CLI Link 文件监听自动送达新任务，原聊天实际读取、领取、ACK并回传completed；同一attempt从0到1，revision从1到3，主控核收准确结果包。没有手动投递、另建聊天或运行文件命令。此次证明 App 原聊天可以自动担任执行者；CLI与App主控都使用相同的targetAgentId/replyToAgentId路由。原生故障自动恢复的分类/时限/停止边界已有本地契约检查，未用自然真实渠道故障逐项验收。自动新建聊天的后继MCP加载证据见本页“App当前状态”，不由这次旧样本代替。

API/中转接入单独验证其协议、模型、工具调用和流式结束；改变认证方式不应重新创建 CLI Link 的任务或协作身份。未来开放方案以官方实际契约为准。

### App 近期聊天发现、自动压缩与上下文用量

开启 agy App 协作服务后，CLI Link 会从 App 的非归档聊天列表发现近期聊天：每 15 秒刷新一次，按最近 14 天和最多 40 个聊天保留。发现不按项目过滤，因此同一协作数据根目录下的近期聊天都可出现在 **agy App** 页面；只保存聊天 ID、标题、运行状态和更新时间，不读取或保存聊天正文、摘要或凭据。已接入的聊天仍按其连接单独显示。

近期聊天支持实时显示当前上下文用量，并按阈值在聊天空闲时自动压缩：

- **默认关闭，按需开启**：顶栏 **自动压缩** 中可输入 `100,000`–`1,000,000` tokens，并直接选择 `200k`、`320k` 或 `500k` 预设；勾选 **管理所有近期与新开聊天** 后，默认阈值作用于所有近期和之后发现的新聊天，不受项目切换影响。全新安装默认关闭。
- **单窗口设置**：每个连接或近期聊天都有 **Default / Custom / Off** 三段式开关。`Default` 使用全局设置，`Custom` 输入该聊天自己的阈值并点 **Apply**，`Off` 禁用该聊天的自动压缩；菜单或详情页的 **Compact now / 立即压缩** 可手动执行一次。
- **安全边界**：只读取本地 `transcript.jsonl` 尾部缓存计算上下文用量，不额外调用模型；只在聊天处于空闲且上一轮正常结束（或触及上下文上限）时发送原生结构化 `/compact`，并显式锁定该对话当前启用的原生模型，模型无法确认时跳过而不乱切模型。开启阈值后不会回填压缩此前早已结束的历史旧聊天；压缩生成 `CHECKPOINT` 后自动复位，不循环触发。

### 由 CLI Link 新建 App 聊天

`scripts/open-antigravity-app-task.mjs <数据根> <请求JSON>` 接收已有任务的 `project`、`taskId`、`expectedRevision` 和明确 `model`；`--status <数据根> <项目> <任务>` 读取创建回执。复用每个数据根已有的 App Sidecar，不为每个聊天增加进程。模型标识从当前原生模型目录解析，停用或不存在的型号不替换为默认型号。

创建与发送各有持久记录；重复请求共用一次创建，结果不明时不自动重发，任务取消后不继续派发。当前正式0.3.106通过上述原生首轮Hook绑定产品创建的聊天，随后使用已有任务收件和回传路径；不复制其他聊天的环境，不把Sidecar持有的通用凭据冒充当前聊天身份。已有手动聊天的 `--connect` 入口保持。

创建回执的 `focusState` 单独记录前台请求：`requested` 仅代表原生接口接受请求，`unconfirmed` 表示未取得确认，两者都不证明界面已显示。前台请求在连接提示发送前完成，避免其等待占住新聊连接所需的锁；前台回执失败不会重复创建或重复发送。

默认创建方式按 agy 原生权限自动发送首条派工提示。需要先选权限时，使用 `open-antigravity-app-task.mjs --choose-permissions <数据根> <请求JSON>`。通过 `--status` 读到 `awaiting_user_start` 后，打开该 agy 聊天，在输入框的权限菜单选择所需档位，例如 **Turbo**，然后发送“接单”。首条消息通过原生 Hook 接回同一任务。实际生效的权限档位以 agy 界面为准。安装版是否支持此启动方式可从脚本 `--help` 核对。

个人账号自 App 2.30.0 起，输入框的权限选择只作用于当前对话。要给同一项目的新聊天统一设定默认档位，可在 agy 的 **Settings → Projects** 选择该项目并设置 **Permission Preset**。业务和企业账号受其权限策略约束，已有的 Allow、Ask、Deny 规则优先。见[官方权限说明](https://antigravity.google/docs/permissions/)与[版本记录](https://antigravity.google/docs/changelog/)。

2026-12-01只读核查时，本机全局配置未保存permissionPreset，但长期允许 `mcp(cli_link/*)` 的规则仍在。新聊天的实际Default与连接命令批准记录保留；命令写协作目录与MCP工具是不同权限。已保存的allow/ask/deny规则仍优先于预设，因此不能保证选择Turbo后任何操作都不再询问。用户批准后的从零MCP闭环已核收；设定全局预设后的自动新聊继承仍待独立验证。不自动切Turbo、复制其他聊天权限或关闭沙箱。

以下保留2026-12-01的历史过程；当时的失败或“未安装”不覆盖上文已安装的0.3.106实现与12月5日后继证据。

2026-12-01，本机2.36.0的 `StartCascade` 新建聊天可在原生列表看到，首轮 `SendUserCascadeMessage` 明确选定 Flash Low 后界面也显示该型号。真实连接命令在 Default 沙箱内返回文件权限不足；任务仍未领取，没有结果包，不能称完整新建/MCP流程通过。`SmartFocusConversation` 调用未让当前窗口显示新聊天，主动展示仍待修正。原生权限未扩大，旧普通聊天的成功证据不受影响；当时此入口仍为开发稿，未纳入正式安装或面板。

后续核对本机 App 的首次发送契约，补上交互式默认代理 `customAgentSpec.builtinAgent.defaultAgent`（`isInteractive=true`、`surface=AGENT_SURFACE_HUB`），保留真实来源 `AGENT_API`，不复制其他聊天的配置或权限。新的 Flash Low / Default 聊天已在首轮通过原生 `cli_link_get_task` 读到测试任务的 `cancelled` / revision 2；此前同一只读请求没有加载 MCP。此证据仅确认新聊天首轮 MCP 可用；没有执行连接命令、领取任务或更改权限，自动绑定、完整回传与前台展示仍分别待验。

同日通过产品入口冷启动的新聊天已发起自身连接。Default 沙箱内命令返回 `antigravity_connection_permission_required`，随后原生界面等待用户批准；创建回执保持 `awaiting_connection`，任务仍为 pending、attempts=0，没有重发。批准前保留原聊天与原任务，不能把它算作领取或回传成功。静态核查发现前端 `openConversation` RPC 只在 `extensionView=true` 的 IDE 内嵌通信中注册，尚未确认独立 App 的等效入口；未采用猜测的深链或聊天面板命令。

用户随后批准了原连接命令，同一聊天完成自身连接、领取、保存 `native MCP connected` 检查点和一次最终回传。原任务变为completed/revision4/attempt1/max1，创建回执为dispatched，运行记录正常释放；唯一结果包、定向消息和原生正常结束Hook均已核收。没有重新创建聊天或重发测试。此结果补齐产品冷启动到任务回传的链路，仍不证明独立App已自动把目标聊天显示到前台，也不代表所有新聊天长期免批准。源码与正式安装仍分别记录。

官方配置参考：`https://antigravity.google/docs/mcp/`。2026-11-27 核对 App/CLI 标准 MCP 配置结构；后续版本可能调整加载入口。
