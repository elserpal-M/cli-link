# 单个原生回合中断

本入口用于用户明确要求某个工作窗口停下。取消工作流任务只改变任务状态，定向停工消息只入收件箱，均不保证运行回合立即停止。本入口不取消任务、不重派、不改 attempt、检查点、文件、渠道、权限、守护偏好或独立 Goal。

## 当前支持边界

只支持由 CLI Link 启动并明确选择原生控制连接的 Codex CLI。原生契约按 `codex-cli 0.153.4` 核实：`turn/interrupt` 必须交给运行该回合的同一 app-server，带准确 threadId/非空 turnId；响应在原生 TurnAborted 后返回。另开同 CODEX_HOME 的读历史 helper 不能替代运行服务。

Windows 默认 TUI 使用进程内服务，没有可供桥接接入的控制端点。已运行的普通 TUI 返回 `native_control_unsupported`，不模拟键盘、不强杀、不另载同会话。CC/agy 不冒称支持这个 Codex 入口。

原生 WebSocket/TUI remote 模式仍属上游实验接口，**默认不开启**。在获准开窗的安全窗口，受支持的 `POST /api/terminals/<id>/open` 增加 `nativeControl:true`，其他字段仍按原 open 接口。仅 idle/exited Codex 窗口可选；后续保存该启动选择，`nativeControl:false` 在下一次停止后恢复普通启动。它使用同一个 home、配置、渠道、MCP、Hook、权限和原 session；额外启动一个窗口自有 app-server，由原 TUI通过本机回环连接使用。模型执行在服务进程中，TUI只显示和输入；桥接不会把任务提示词发送两遍。原生仍可能发起独立的标题生成请求，隔离验证已观察到，不能把停止回合等同于取消这些原生后台请求。能力与资源必须单独验收，不能把隔离测试当生产验收。

该模式的原生会话来源为 `vscode`。桥接仅对本run自有控制服务或已记录的准确受控session接受这一来源，仍核home、cwd、session/run，不放开任意外部Desktop会话。守护和收件在该模式复用已运行的原生服务，不再短命启动metadata helper；默认模式保持原路径。

启动前的 Hook 哈希确认仍使用一次禁止插件的 metadata helper，因为此时窗口自有服务尚未建立；服务开始后不允许借该 helper 回退控制。Windows 已明确选择信任此工作区时，同时保存原生远程查找所需的准确路径大小写，权限仍按原选择，不扩展到父目录或其他项目。已记录的受控历史会话在关闭后可再次选择，通用外部历史目录仍不接纳任意 `vscode` 来源。

2026-12-07 本地固定响应的真实 0.153.4 TUI 验证已覆盖：正式 runner 启动、原生 MCP 领取、attempt1 检查点、一次定向回传、Hook 状态、历史识别、精确中断/幂等回读、自动恢复与收件阻挡、TUI 保留及最终自有进程退出。该样本为已授权 Full Access 合成工作区；其他批准/权限组合、真实渠道自然使用与新增进程资源开销仍待验证。不能把隔离成功用于自动启用旧业务窗口。

监听仅绑定 `127.0.0.1` 随机端口，每次启动生成能力令牌；令牌不进入命令行、API返回、日志或历史，仅在所属home的私有 `.bridge-native-control.json` 与 TUI环境中存在。服务关闭后删除自身对应描述文件。安装包更新不会给旧进程增加通道，不能只看面板版本判断可中断。

## 调用与回执

沿用面板本地控制令牌、同源和只读限制。没有新增后台轮询或模型工具目录条目。

1. `GET /api/terminals/<id>/interrupt?project=<project>` 只读同一 live server 的最新回合元数据，取得 `revision/runId/sessionId/turn.id`。不调用 thread/resume；不读取对话正文。
2. 读取准确任务获得当前 `revision/attempts`。`POST` 同一URL传入：

```json
{
  "project": "project-id",
  "requestId": "unique-user-stop-id",
  "expectedRevision": 8,
  "expectedRunId": "exact-run-uuid",
  "expectedSessionId": "exact-session-uuid",
  "expectedTurnId": "exact-live-turn-uuid",
  "taskId": "exact-task-id",
  "expectedAttempt": 1,
  "expectedTaskRevision": 2,
  "authorizedByUser": true
}
```

`authorizedByUser` 必须来自已有明确人类停工授权，不能由执行者自行推断。只接受这个 run 正在执行或已取消但仍保留执行lease的准确任务。服务原子检查 active turn；竞争产生新回合时，旧请求拒绝，不停新回合。

发送前持久记录请求并挡自动守护和收件。相同 requestId/载荷只回读原回执；改载荷冲突。状态含义：

- `confirmed / native_turn_aborted`：准确回合原生已确认中断。
- `not_sent`：发送前状态变化或原生明确拒绝；解除本次新设的自动投递阻挡。
- `unconfirmed`：请求可能已生效，保留阻挡，不自动重试或另发同类停止。

`GET .../interrupt?project=<project>&requestId=<requestId>` 读取回执；不发送。未知结果只在同一控制服务、同一会话、同一回合被观察为 interrupted 时补记 `confirmed / observed_interrupted`，不虚构因果。若原服务退出或目标已换代，保留未知证据。

回执 `scope=native_turn` 仅表示本轮生成停止。`background.state` 区分 `none/running/unknown`：原生独立后台终端不会随 turn/interrupt 自动结束。本入口不停止它们；因此 `confirmed` 不能用作“全部后台进程已退出”或“可安全转交文件”的证明。

## 明确解除自动投递阻挡

中断后守护开关和原设置保持。`manual_stop` 阻挡自动收件/错误重试，用户仍可在原生窗口手动输入。需要恢复桥接自动投递时，先确认停止回执，再向同一URL `POST`：

```json
{
  "project": "project-id",
  "action": "release",
  "requestId": "unique-release-id",
  "stopRequestId": "unique-user-stop-id",
  "expectedRevision": 8,
  "expectedRunId": "exact-run-uuid",
  "expectedSessionId": "exact-session-uuid",
  "authorizedByUser": true
}
```

它只解除这一停止请求的阻挡，本身不发送继续、不改守护规则。原有 interrupted/权限/未知送达等独立门槛仍生效。未知停止回执不能由此跳过。新run由已有显式开窗流程管理，旧回执保留。
