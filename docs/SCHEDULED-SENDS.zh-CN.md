# 定时发送

CLI Link 可持久化一次性定时发送：到时派发一个新 CLI 任务，或向准确的已有 CLI 会话发送消息。人可用本地 HTTP／命令行设置，agent 可用 MCP 设置；均沿用用户授权。首版提供后台接口，面板操作入口待后续 UI 讨论。

调度由本地可写面板服务或独立 runner 执行，不依赖 Codex Desktop。电脑必须开机且调度进程运行。服务停止期间不会发送。恢复后只补发逾期不足 24 小时的项目。到期已满 24 小时且尚未派发的任务和消息会标记为 `failed`，原因是 `schedule_expired`。原记录仍可查询，确认仍需发送时请新建计划。已开始派发但回执不明的项目仍按 `uncertain` 处理，不自动重试。

## 创建和查询

MCP 工具：`cli_link_schedule_send`、`cli_link_list_scheduled_sends`、`cli_link_get_scheduled_send`、`cli_link_cancel_scheduled_send`。

人工命令行使用与 MCP 相同的 JSON，先将发送者登记为本项目 agent（人工可使用独立的 `local-user`，`runtime=external`）。项目和会话标识来自现有任务／会话记录。时间必须显式带 `Z` 或 UTC offset，且首次创建时为未来时间。

```json
{
  "project": "my-project",
  "requestId": "review-20261021",
  "title": "定时审查",
  "scheduledAt": "2026-10-21T03:00:00+08:00",
  "fromAgentId": "local-user",
  "action": {
    "type": "task",
    "agentType": "codex",
    "channelId": "saved-channel-id",
    "cwd": "D:/Projects/my-repo",
    "baseRef": "HEAD",
    "kind": "review",
    "goal": "审查指定变更并报告发现。",
    "replyToAgentId": "my-controller",
    "recover": true
  }
}
```

已有会话的 `action` 改为：

```json
{
  "type": "message",
  "terminalId": "11111111-2222-4333-8444-555555555555",
  "nativeSessionId": "22222222-2222-4333-8444-555555555555",
  "body": "到时发送的指令，支持多行。"
}
```

```text
npm run schedules -- --root D:/BridgeData --project my-project --create-file D:/requests/send.json
npm run schedules -- --root D:/BridgeData --project my-project
npm run schedules -- --root D:/BridgeData --project my-project --watch
npm run schedules -- --root D:/BridgeData --project my-project --cancel schedule-UUID --revision 1
```

`--watch --schedule-id ID` 只执行一个已保存项目，进入送达、失败、不确定或取消后退出；`--once` 扫描一次。独立运行时可传 `--installation-root PATH` 使用指定安装的 CLI 运行环境。保持进程运行；关闭 Desktop 不会关闭独立进程。

HTTP 在现有本地面板地址上提供：`GET /api/schedules?project=ID`、`GET /api/schedule?project=ID&id=ID`、`POST /api/schedules?project=ID`、`POST /api/schedules/cancel?project=ID`。创建正文省略 `project`，取消正文使用 `scheduleId` 和 `expectedRevision`。POST 需现有 `/api/session` 的控制 token、准确 Origin 及 JSON Content-Type；只读面板禁止变更。列表不含指令正文，详情可读正文。

## 身份、回执和取消

- `requestId` 在项目内去重：相同规范化输入重复确认原记录，不同输入冲突。取消后重排用新 requestId；首版不提供编辑时间。
- 新任务在到期前不创建、不请求模型。创建定时时固定 Git commit 和渠道／模型，到期时使用隔离工作树、全新原生会话、专属 agent 和一次任务 attempt。保存渠道身份发生变化则拒绝派发。`recover` 默认开启；Codex 审查默认 `read-only`，其他权限沿用显式设置或原生配置。
- 消息绑定 `terminalId + nativeSessionId`，到期时会话必须仍在运行。换到其他会话、停止或身份不明不会转投。Codex 使用原生队列；Claude 写入绑定该会话的持久 mailbox，自动接收关闭时须人工领取。
- `sent` 表示队列接受或新窗口启动请求已确认，**不代表模型领取、执行或审查完成**。任务领取／结果沿用原有 task、packet 和结果唤醒回执。
- 状态为 `scheduled / dispatching / sent / failed / uncertain / cancelled`。进程中断留下 `dispatching` 或送达回执丢失会进入 `uncertain`，不会自动重发。核查原会话和记录后由人决定下一步。
- 仅 `scheduled` 可按当前 revision 取消。取消不能撤回已派发消息或已启动任务。记录保存于数据根 `.runtime/scheduled-sends/<project>/records.json`，包含私有指令，按现有本地数据边界保护，勿提交到公开仓库。
