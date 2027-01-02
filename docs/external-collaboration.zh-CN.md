# 已有原生会话与外部成果

## 保留原会话接入

已有 CC、Codex 或 agy 不必重做已经完成的工作。面板“从已有窗口接入”调用 `GET /api/terminals/connection?agentType=claude`，返回该项目的 MCP 配置；新工具 `cli_link_get_connection({project, agentType})` 复用同一入口。此操作只生成配置文字，不读取聊天、不复制历史、不打开或接管窗口。

对 CC，把返回的 `configs.claudeJson` 合并到它已有的 MCP 配置。原启动器支持透传原生参数时，可在获得退出/恢复授权后，以原 cwd、原渠道和模型参数，追加 `--resume <原session UUID> --mcp-config <合并后的配置文件>` 恢复同一会话。保留原来的 effort/权限选项和其他 MCP；不要另加 `--strict-mcp-config` 排除原工具。原启动器不透传参数时，先查它的正式配置入口，不把自定义命令导入 CLI Link。

连接成功后，由该原生会话自己用唯一 `agentId`、`runtime=external` 注册，读取准确任务与交接，并使用领取、收件、检查点、回传工具。已经在外部完成的历史工作走下面的核收入口，不倒填一次 claim。

**能力边界：**MCP 连接不是托管 runner。它支持主动回合内的任务和消息工具，但不因此获得面板窗口身份、自动空闲收件、原生标签定位或会话守护。当前没有热接管任意正在运行的外部进程的入口；不得伪造 run/PID/lease，也不能为补守护新建替代会话。已有受托管窗口的 `open` 只恢复它自己记录过的 session；停止后的外部 CC 按下列显式入口加入，特殊模型仍须经过已支持的协议适配及原生生命周期核验。

### 将已停止的 CC 原会话交给托管 runner

1. 获得原窗口退出/恢复授权后，确认原 CLI 和启动器都已退出。保存准确 PID、原 sessionId、cwd，以及共享 Claude 历史中该会话的 `sourceDirectory/version`。PID 消失不代替用户对原窗口已经退出的确认。
2. 用既有 `POST /api/terminals` 创建 `agentType=claude, deferOpen=true` 的未使用窗口，保留原 cwd、渠道、模型、effort、权限。此时不派旧任务。
3. 调用 `POST /api/terminals/:id/adopt-session`，传 `project/expectedRevision/requestId/sessionId/confirmSessionId/confirmedStopped:true/sourceDirectory/expectedSessionVersion/sourceProcessIds`。接口只登记身份，核实准确共享存储、cwd、版本和源进程退出，并拒绝重复登记到其他项目。它不复制聊天、不启动进程、不领取任务、不证明守护已生效。
4. 再用返回的 revision 调用已有 `open`，第一次只恢复原会话，不带 taskId 或 allowNewSession。启动前再次核源版本和原 PID，沿原 runner 注入 MCP、hooks 和收件；以后沿普通受托管会话接续。必须进一步核原生 SessionStart、实际 session/run 和守护回执，才可宣布纳管完成。

这不是热接管运行中的外部进程，也不是任意 launcher 导入。仅支持配置的共享 Claude 历史；独立私有 store 需保留，不能复制整份历史绕过来源验证。外部已完成设计仍走下面的成果核收，不倒填历史执行。

### AnyRouter Neon 原生开窗

原生窗口选择 any 的准确渠道及 `gemini-4-neon-cc-format`（CC）或 `gemini-4-neon`（agy）后，runner 复用窗口自己的渠道代理，把上游请求转成非流式 JSON，等待时发 SSE 保活，完整响应再转回原生事件。不启动独立 Python launcher；原有进程、任务、收件和守护生命周期继续由同一 runner 管理。

适配只匹配 `anyrouter.top`、准确模型及 Messages/Gemini 协议；CC 的角色模型映射、Tool Search/Artifact 兼容参数只通过本次进程参数覆盖。其他模型/渠道不启用此转换。本次所测 Gemini Native 渠道接入 CC 仍须通过 CCS 转换为 Messages。自动重试仍由原守护规则决定，此转换本身不重试、不把 ping 当成生成成功。已有网络代理设置继续生效。本次验证通过已配置的本地代理完成，直连环境仍待验证。

## 接收已经完成的外部成果

`cli_link_receive_external_result` 供任务的 `replyToAgentId` 协调者使用。先读准确任务、核实外部成果，再提交当前 `expectedRevision`、稳定 `requestId`、`controllerAgentId`、真实 `agentType/sessionId`、已核证据清单的绝对路径/SHA256，以及公开 `summary/verification`。不要填私人聊天或密钥。

仅未领取、attempt0、无执行 lease 的 pending/blocked 工作可接收。若有 queued 指令，协调者须逐条对照外部成果，并通过 `reviewedInstructionIds` 列出全部准确ID；保留执行器原来的未接收记录，单独记协调者的外部审阅，不伪造 receive/attempt。任务进入 `awaiting_review`，从待派集合移出；`externalResult.nativeManaged=false` 保存外部来源。attempt、预算、原任务、检查项及成果路径保留，execution/run 仍为空，不触发模型或检查，也不声称原生执行成功。

这是“成果已收到”，不是用户验收或检查通过。协调者完成原定检查与审阅后，再按现有 `cli_link_update_task` 明确结算；完成 packet 保留 `externalResult` 来源。已有执行/领取的任务继续用原来的核收与恢复路径。送达不确定时先读原任务，再核对同一个 requestId；改变载荷或另建请求不能解决未知结果。

## 同窗分组与当前协调者

`nativeWindow.group` 显示本次运行保存的组 owner、来源和原任务；`work.current.replyToAgentId` 表示当前任务的协调者。这两个身份可以不同。主控分支接手或旧聊天归档不自动搬动、重启或改写正在运行的标签。

查询窗口时，`status` 随本次进程观测更新。摘要里 `work.current.status` 表示任务认领状态，`work.current.executionState` 表示该次执行是否还在运行。若已认领的窗口被关闭，任务可能仍为 `in_progress`，执行状态为 `interrupted`。进程身份不确定或正在切换时返回 `unknown`。接手前请核对原任务、检查点和结果回执。

受托管 CC/Codex 可沿用已有 `POST /api/terminals/:id/configure`，单独提交 `windowGroup: {desktopAgentId, expectedThreadId}`，加上 project、expectedRevision、requestId。选原组时引用它原来注册的主控与准确 thread；选新主控则是下次启动的新组。原绑定必须仍存在且未 deleted。配置只保存下次启动偏好，`groupPreference.pending` 区分已存偏好与本次运行位置。CC/Codex 混合标签已有共同分组机制。此接口不移动现有标签，不直接接受内部 WT group 字符串。

## 轻量状态查询

- `cli_link_list_tasks` 返回 `{tasks, total, hasMore, nextCursor}`，默认20条，可按 taskIds、status、agentId、replyToAgentId、workflowId筛选。摘要最多240字，不含完整目标、验证、指令正文或历史。继续翻页需保留筛选；相关任务变更后 cursor 拒绝并要求重读第一页。需要操作时仍调用 `cli_link_get_task`。
- `cli_link_list_agents` 默认按最近心跳返回 50 条精简记录（含 `runtime`），从 `.agents` 取列表。`status` 按有效状态筛选，`nameContains` 不区分大小写匹配 ID 或显示名，`lastSeenAfter` 严格晚于指定 ISO 时间。翻页时保留筛选与 `compact`，把 `nextCursor` 传给 `cursor`。读取 revision 等完整字段需用 `compact=false`。
- `cli_link_list_terminals` 默认 `projection=brief`，返回窗口身份、时间和进程观察。支持 `project + terminalIds` 精确取窗，或用 `sessionIds` 查当前绑定。候选和历史会话不参与匹配。参见[会话与窗口核对](CLI-REFERENCE.zh-CN.md)。
- `projection=summary` 还返回公开活动、当前领取、最近 packet、待派数量、守护回执和组归属。`work.current` 只认本次运行唯一且身份一致的领取。冲突时返回 `work.state=unknown` 和 `claim_inconsistent`。同一次运行更换进程时保留领取，执行状态待核实。退出后领取仍可为 `in_progress`，执行状态为 `interrupted`。最近回报和派发目标都不能证明当前在执行。
- 这两种查询均不读取原生历史、模型或权限配置，也不扫描后台 worker。需要原生详情时显式用 `projection=full`。控制前仍需重新核对身份和 revision。
- 摘要复用现有 workflow metadata 读取器。它减少输出及保留的历史对象，仍可能读取底层 workflow 文件；分页不等于底层存储已经分片，也不能以合成验证冒充实际30秒问题已消失。

## 宿主工具连接中断

Desktop 的 `exec` / `write_stdin` 句柄由宿主工具管理。`Unknown process id` 不能证明外部操作失败，也不是 CLI Link 的 runner/run 回执。保留原 operation、intent、最近确认步骤和真实进程证据，沿原 inspect/stop 接续；不重放未确认请求、不更换 session/operation ID 猜测结果。CLI Link 自己的未知投递/生命周期保护仍按原规则生效。
