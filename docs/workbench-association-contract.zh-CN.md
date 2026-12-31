# 工作台运行关联合同

2026-10-28 制定，2026-10-31 更新。后端投影和窗口首页共同遵循以下运行关联、待领取提示和未关联工作要求；前端实现与验收矩阵见 workbench-proposal-revision-matrix.zh-CN.md。

## 公开字段

- `/api/snapshot.tasks[*].run` 与 `/api/task` 的任务 `run` 提供 `terminalId`、`runId`、`startedAt`、`workerPid`；没有记录的字段保持缺省，整个 run 也可能为 null。任务保留自己的 project、id、status、assignedAgentId、targetAgentId、replyToAgentId 和 executionObservation。
- `/api/snapshot.terminals[*]` 提供自身 `id`、`project`、`agentId`、`agentType`、`runId`、`nativeSessionId`、`observation`、`autoReceive` 与 `canAutoReceive`。窗口改名或复用 agent 不会改写旧任务的 run。
- `/api/terminals` 的 `relatedWork` 保留现有按工作归属生成的导航摘要。准确运行身份来自任务本身；子 review 的执行身份要读取该 review 任务，不能用 implementation 的身份代替。
- `desktopWake` 保存经过连接验证的 project、agentId 和 threadId。Desktop 定位应唯一匹配 project 与 agentId，再使用显式 threadId；agentId 的字符串前缀不构成绑定证据。

## 使用与验收边界

同一次执行必须同时匹配 project、任务 run.terminalId 与窗口 id、两侧非空 runId。显示“正在执行”还须检查对应执行和窗口的当前观察；相同 agentId 或 nativeSessionId 本身不足以确定新旧 run。观察不明时保留工作的归属、结果、回复和受控继续入口，不能据此显示或启动未经确认的进程。

一个 HTTP 快照内的任务、窗口与进程观察也分别读取，并非原子快照。observedAt 表示响应观察时点；写操作继续使用原有 revision、请求身份及实时进程检查，不把这次读回当作之后动作的许可。

旧 run 已停止、窗口已移除、后台／外部执行者或缺少绑定的工作继续出现在 tasks 中。前端必须为这些工作提供明确的未关联工作入口，并在覆盖真实状态矩阵前保留现有工作台入口。不能因匹配不到窗口而过滤掉任务。

待领取状态先检查窗口是否实际运行：运行中且 canAutoReceive 与 autoReceive 同为 true 才提示空闲后提醒，其余运行中窗口提示手动领取。关闭、启动尚未确认、不可用或未知时提示等待可用执行者，保留手动领取／选择执行者的路径。允许提醒／投递不代表领取；真正领取须有任务 claim 回执。coordinator.running 与 execution.runtime 用于说明执行机制，不能将 external 窗口视为必定自动领取的后台 worker。

窗口首页的“继续会话”沿用后端 canOpen 和原有提交控件；包括已退出会话与已获准重试的未领取启动。观察未知但未获准重试时只允许刷新；前端不自行推断进程已经退出。测试、真实浏览器和本地安装证据分别记录，不能相互替代原生聚焦或端到端工作领取验收。
