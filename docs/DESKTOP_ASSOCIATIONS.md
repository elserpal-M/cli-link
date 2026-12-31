# 多个 Desktop 关联同一个 CLI

同一个 CC / Codex CLI 可以保留多个 Desktop 上下文来源。Desktop 换窗口或换渠道后，在 CLI 卡片的「Desktop 上下文」中添加新任务链接；原来的关联仍然保留。选择「设为当前来源」即可切换默认读取来源，不会重启 CLI 或改变原生会话、渠道、模型与权限。

每个关联显示来源标题和任务 ID。移除关联不删除 Desktop 聊天；移除当前来源后，默认来源为空，其余关联保留，需显式选择下一个来源。

## 上下文来源与任务回信

上下文关联用于让 CLI 读取指定 Desktop 的聊天。它不会把多个聊天自动拼接，也不会把所有任务的结果改投新窗口。

Windows Terminal 按创建 CLI 的主控聊天归组。添加、切换或移除上下文来源不改变这个分组，关闭后续开也仍由启动任务确认主控。只有上下文关联、没有可验证创建主控的手动 CLI 保持独立。

新 Desktop 的 CLI Link 身份与回传连接应独立建立。需要交接执行中的任务时，先读取该任务的 handoff，再按当前 revision 明确转交选中的任务。其他任务继续使用原来的 `replyToAgentId`。本关联功能不改变任务回信与唤醒路径；这些路径的现状见 [CC 主控说明](cc-controller.md)：CC 空闲收件和 coordinator 执行中转交回信已有真实验证，Desktop 唤醒的转交竞态只有单元测试。

## 固定读取来源

复制的接手指令和本地读取命令固定包含来源 ID。因此复制 A 的指令后，即使默认切换到 B，该指令仍读取 A；如果 A 已被移除，则读取会被拒绝。分页 cursor 也属于原来源，不能在 B 上继续使用 A 的 cursor。

```js
cli_link_read_desktop_context({ threadId: "<已关联的 Desktop 任务 UUID>" })
```

省略 `threadId` 时读取当前默认来源。0.3.10 之前启动的 MCP 进程不认识 `threadId`，可改用面板给出的完整 PowerShell 读取命令，其中 `--thread` 固定同一来源（需要 0.3.10 及以后的本地脚本）。恢复同一会话后，MCP 即加载新版本。

## 本地接口

CLI 公开记录增加 `desktopSources` 数组；每项只包含 `threadId`、`title`、`link`、`linkedAt`、`readCommand`。`desktopSource` 保留当前默认来源，旧单值记录无需迁移即可读取。CLI Link 不复制聊天正文到关联记录。

现有 `POST /api/terminals/:id/desktop` 继续要求本地控制令牌、`project`、`expectedRevision` 和 `requestId`：

| 操作 | 额外字段 | 行为 |
| --- | --- | --- |
| 添加并选中（默认） | `threadLink`（链接或 UUID），或 `threadId` | 去重保存并设为默认；其他关联保留 |
| 选择 | `action: "select"`、`threadId` | 选择已有的关联 |
| 移除 | `action: "remove"`、`threadId` | 移除已有的关联；当前来源被移除时清空默认 |

旧 `threadLink: null` 调用只移除当前关联。旧添加接口的显式 `autoReceive` 仍兼容；选择和移除不接受此字段，也不会改变自动收件配置。陈旧 revision 拒绝执行；同一 requestId 只确认原请求，不能换一个目标重试。

现有 takeover 接口也可携带已关联 `threadId`，不传则捕获请求时的默认来源。未确认的投递保留原请求回执，不能通过切换来源重放。

## 验证范围

`test/desktop-context.test.mjs` 覆盖旧单值读取、多个来源的添加/去重/切换/移除、显式读取与分页隔离、原生身份和配置保留、固定接手指令、API 本地控制和元数据投影。正式面板的选择/移除复用原来的请求去重与不确定结果处理；只读候选只展示关联。

2026-09-25：相关 8 个测试文件共 130 项通过，`npm run check` 通过。隔离的正式面板浏览器验证了添加 A、添加 B 后保留 A、切回 A、移除当前 A 后默认清空且 B 保留、显式选择 B。最终 revision 为 6，合成 CC 的会话/运行/进程记录和设置哈希与初态一致，浏览器无 warning/error。首次测试发现本地依赖未安装及 HTTP 添加参数未与核心的 `threadId` 对齐，修正后重跑通过。

这证明的是本地关联功能与界面行为；没有修改真实窗口关联，没有调用模型或唤醒真实 Desktop。该功能包含在 0.3.10 中，但尚未在真实 Desktop 上完成添加、切换、移除验收。结算与回信转交的验证情况见 [CC 主控说明](cc-controller.md)。
