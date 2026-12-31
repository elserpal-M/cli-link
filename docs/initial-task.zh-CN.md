# 已打开空窗的首任务

已有任务可在创建窗口时带 `taskId`。需要先确定执行窗口时，先 `deferOpen:true`，以返回的 `agentId` 定向创建任务，再带 `taskId` 正常打开；这不需要替换进程。

保存窗口会登记 `runtime=external/status=unavailable/quality=unknown` 的身份，供定向创建任务使用。此时没有 runner、原生 session 或 claim；实际 runner 启动后才更新登记。重复创建请求复用原窗口，不覆盖后来运行中的 agent。

旧版本已经保存但未登记的窗口，可先鲜核准确 agent 不存在，再用 `cli_link_register_agent` 登记该窗口返回的 `agentId` 和实际客户端类型，指定 `runtime=external/status=unavailable/quality=unknown`，随后创建任务。不要把它登记为已就绪，不覆盖已有 agent。若创建返回 `isError`，读取 `content` 中的错误；没有 `structuredContent` 不代表成功。未登记的拒绝发生在任务写入前；确认准确任务不存在后可沿原任务 ID 创建。

已经运行的空白 Codex CLI 若始终没有持久化会话，自动队列没有可确认的原生目标。新 runner 支持在明确授权后替换自己的空子进程，以既有启动参数传入真实任务；原 terminal、run、Windows Terminal 标签与组、runner、home、渠道、模型、权限和守护配置保留。它不是向当前 TUI 模拟输入，也不沿日志里的内存 UUID 绑定会话。

**此操作会丢弃尚未发送的输入草稿。** 调用者必须确认要重启这一个空进程，且用户没有正在输入或执行工作；不得因启动超时、暂时空闲、没有读到 Hook 就自动调用。Windows 沿现有 owned-child 终止机制结束该子进程树，收到实际退出后才启动替换进程，并非原生优雅退出。

## 入口

沿用面板的本地授权 `POST /api/terminals/{terminalId}/open`：

```json
{
  "project": "your-project",
  "expectedRevision": 12,
  "requestId": "unique-first-task-request",
  "restartEmpty": true,
  "expectedRunId": "准确当前 run UUID",
  "taskId": "准确新任务 ID",
  "expectedTaskRevision": 1
}
```

先鲜读准确窗口和任务。任务必须为该窗口定向的 `pending/attempt0`，cwd 对应原窗口，没有 execution、run、assignedAgent 或其他已领取工作；review 仍须准备合法工作树。不能同时传 `allowNewSession` 或 `sessionId`。该入口不是通用停止或任意命令执行接口。

投递诊断的 `startup.supportedEntry=open_with_task_and_explicit_restartEmpty` 表示当前 runner 支持。旧 runner 返回 `initial_task_requires_runner`；面板升级不会改写运行中的旧 runner。等已授权维护后新开的窗口使用新版。人仍可在旧空窗手动输入真实领取指令；代理不得绕过终端自动化限制。

## 核收

- `initial_task_requested` / `initialTask.state=queued`：请求已保存，尚未停止或领取。
- `stopping`：已经持久记录停止意图，等待自有子进程真实退出。
- `starting` / `launched`：开始启动 / 子进程已出现；没有凭此制造 session、claim 或 attempt。
- `failed`：本次不再自动重试。读取准确回执和现状；同一 `requestId` 只返回旧回执，不补发。

请求30秒内有效；停止前和退出后重核任务版本、窗口版本和原生记录。会话/历史/Hook文件、符号链接、不可读历史、既有领取、权限或人工停止、未知发送均不按空窗处理。停止后任务变动或出现保存内容则不启动第二进程，保留证据与任务。退出未知沿原停止约束保持，不据此重放。每个run只接受一次这种显式请求；发生失败后先查证据，再沿正常维护/开窗流程处理。

最终仍以原生 Hook、session 绑定和真实 `claim_task` 回执确认接活。守护的等待、失败重试及 Goal 设置没有因首任务入口而被改写。
