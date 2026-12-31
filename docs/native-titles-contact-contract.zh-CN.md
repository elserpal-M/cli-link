# 原生标题与窗口联络合同

标题与逐窗口本机联络均已有实现。联络的完整接口、身份校验和文件操作边界见[Claude 原生窗口本机联络合同](native-contact-contract.zh-CN.md)。

## 标题

新建窗口的 `title` 仍为可选项。Claude 窗口未填写人工名称时，保存 `titleSource=default` 并在新建、恢复时省略 `--name`，让原生客户端自动命名；显式填写则保存 `titleSource=custom`。Codex CLI 的窗口标题保留当前行为，不宣称其具有 Claude 的同一自动命名协议。

Claude 历史读取识别本会话的 `{type: "ai-title", aiTitle, sessionId}` 与 `{type: "custom-title", customTitle, sessionId}`。最新有效人工标题优先于任何 AI 标题，且不会因后续消息超过 30 行而丢失。空白、损坏或其他会话的标题不能覆盖已知有效值。读取仅缓存标题、来源与身份等元数据，不保存消息或推理。

窗口及会话列表公开 `titleSource`：`custom`、`ai`、`default` 或 `null`。`null` 表示缺少来源证据；旧窗口的已有名称保留，不能靠名称字符串猜测用户是否主动命名。原生明确的人工改名可以成为新的来源证据。AI 标题用于显示，不写入人工启动名称。

窗口设置仅在用户实际编辑名称时发送 `title`；保存模型、权限等其他选项不能把显示中的 AI 标题变成人工名。人工改名仍走已有停止检查、窗口 revision、原生历史 version 与追加 `custom-title` 流程；明确把当前 AI 名设为人工名时，同样写入人工来源。未知请求的重试保留原请求是否含有 `title` 的意图。暂不提供清除人工名称来伪造原生重置的操作。

## 窗口联络

每个普通 Claude 原生窗口通过独立 `POST /api/terminals/:terminalId/native-contact` 操作明确选择；复用 CC Switch 的 Claude 配置目录解析，只在停止且窗口 revision、session、run 和目录版本匹配时操作该窗口的 `sessions` 链接。原已授权链接保留；非空目录、未知链接及共享目标均不可被删除或静默迁移，后台 task worker 不隐式加入。

目录配置成功不代表原生消息已送达。真实 Claude 原生 ListAgents、跨窗口可发现性和消息回执仍须单独验收，不能用目录链接或合成测试结果替代。
