# 从 CLI Link 新建 Codex Desktop 聊天并派工

主控可以是 CC、Codex CLI、agy CLI 或已连接的 App。先用现有任务工具建立任务，再调用 CLI Link 的 `scripts/open-desktop-task.mjs`；需要一个已保存、仍有效的 Codex Desktop 聊天连接，以及与任务工作目录相同的本地 App 项目。Windows 上如果 App 已退出，这个显式新建入口会按已安装包的应用身份启动 Codex，再核对原连接。通过 Windows 的应用激活接口保留任务栏分组，不直接运行包内 exe。普通通知和守护不会因此自动打开已退出的 App。

```json
{
  "project": "your-project",
  "taskId": "your-task",
  "expectedRevision": 1,
  "sourceAgentId": "your-connected-desktop-agent",
  "expectedSourceRevision": 1
}
```

`expectedRevision` 来自 `cli_link_get_task`；`sourceAgentId` 和 `expectedSourceRevision` 来自 `cli_link_get_desktop_wake`。任务应处于待领取状态，已设置主控 `replyToAgentId`；评审任务先完成既有工作区准备。默认沿用 App 模型设置；显式选择模型/思考等级时，才在 JSON 中加入 `model` / `thinking`。同目录对应多个 App 项目时，用 `appProjectId` 指定其中一个。

```text
node scripts/open-desktop-task.mjs <CLI Link 数据目录> <input.json>
```

新聊天先执行一次连接命令，用自己的原生身份接入，再通过现有收件机制收到任务。主控不代替领取，任务和 attempt 保持；执行者正常使用任务/检查点/结果工具。连接命令沿用 App 自己的批准设置，可能需要允许一次命令。接入及后续消息需要本地 CLI Link 面板服务在运行。

同一任务只创建一次。`awaiting_connection` 表示已获得建聊回执、尚未自绑定；`dispatched` 表示任务通知已入队，仍需看任务实际是否领取；`unconfirmed` 表示创建回复不明确，重放只读原回执，不另建聊天。请查看原生 App 中的创建结果；新聊天执行原连接命令后可继续完成接入。排队创建返回的 `clientThreadId` 不是原生聊天 ID。

启动最多等待约一分钟；超时保留任务待领取，不猜新聊天是否已创建。创建收到不明确回复仍沿用上面的回执处理。独立 CLI 已验证真实退出后的启动、单次建聊、自连接及新聊天自行领取和回传；本次使用源码的收件逻辑补完投递。后继按 Windows 应用身份启动也已通过本机包身份检查，用户确认任务栏恢复为原来的一个图标；尚未正式安装。新建与收件必须来自同一兼容版本；0.3.79 的旧面板不识别新聊天的待领取通知，源码连接成功不代表旧面板会投递它。没有任何已保存 Desktop 连接的首次使用仍需连接一次。agy App 的后继源码已完成产品冷启动、新聊首轮MCP及用户批准后的自身连接、领取、检查点和唯一回传；独立App自动展示指定聊天仍未验证，见 [Antigravity 接入](ANTIGRAVITY.zh-CN.md)。
