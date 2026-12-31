<a name="cli-link-03110--windows-x64-测试候选"></a><a name="cli-link-03110-·-windows-x64-测试候选"></a>

# CLI Link 0.3.110 · Windows x64 公开预发行版

[下载便携包](https://github.com/elserpal-M/cli-link/releases) · [完整变更与已知限制](release-0.3.110.zh-CN.md) · [问题反馈](https://github.com/elserpal-M/cli-link/issues)

同一个版本号可能有多次构建。请从同一条发布记录的 **Assets** 手动下载 `cli-link-0.3.110-windows-x64.zip` 及同名的 `.zip.sha256` 和 `.zip.build.json`，不要混用不同批次的文件。面板的自动更新检查只查稳定版。

## 从第一份结果开始

1. **核对并启动。** 在下载目录用 PowerShell 运行 `Get-FileHash -Algorithm SHA256 -LiteralPath .\cli-link-0.3.110-windows-x64.zip`。结果与 `.zip.sha256` 首列和 `.zip.build.json` 的 `sha256` 一致后，完整解压到可写目录，双击 `Start.cmd`。在「更多 → 版本更新」核对运行中的构建标识与 `.zip.build.json` 的 `releaseId`。换包前先[备份配置和数据](PORTABLE.zh-CN.md#升级和备份)。
2. **开一个只读窗口。** 按[快速上手](QUICKSTART.zh-CN.md)选择不含私人资料、至少有一次提交的练习仓库。用 Codex CLI 试读时，先选「只读」，再到原生窗口确认 `read-only` 和 `never`。派发任务会使用所选模型渠道，可能产生费用。
3. **只派一次。** 试试「列出仓库顶层目录并简述用途，不修改文件」。在面板派发，就到「任务记录」查看结果；希望在 Codex Desktop 原聊天收件，就先[连接该聊天](RESULT-WAKE-QUICKSTART.zh-CN.md)，改由它派发。收到提醒后再核对领取和交付回执。

只想先试网页读写？在面板点「Gemini Web → 准备插件」，按[加载说明](GEMINI-WEB.zh-CN.md#首次加载与更新)安装随包插件。选一个可完整分享的专用空目录，或沿用已有文件 MCP。只用文件工具时不需要开启「联动」。

## 稳定性改进

- **多窗口并发**：常规 Hook 走快速路径，收件箱无需加锁即可读取已提交的消息，减少 32 个窗口并发时的等待。连接池复用空闲连接，TLS 握手瞬断时可在请求发出前重试。
- **终端分组**：由 Antigravity App（agy App）主控在同一项目打开的受管 CLI 自动合并到一个 Windows Terminal 窗口，每个终端独占一个标签页，会话和任务仍各自独立。
- **结果收件**：agy App 聊天登记或派活时，自动绑定收件与空闲唤醒。发现近期聊天不等于接入项目；等待审批或手动停止的聊天仍需人工处理。
- **压缩后唤醒**：agy App 自动执行 `/compact` 后，聊天回到空闲状态即可再次接收唤醒提醒。
- **投递状态恢复**：若送达情况不明（`uncertain`），检测到新的聊天活动、任务进展或签收后会恢复后续投递，不会重发旧消息。

## 这次可以重点试什么

- **核对一次补充要求。** 在任务执行中追加一条要求，查看执行方是否签收。交付后核对复核针对的代码版本。原聊天收件箱为空时，也可以查最近一次签收时间。
- **试一次连续接单。** 在可信项目里[连接当前 Gemini 标签页](GEMINI-WEB.zh-CN.md#自动接下一项实验)，选择「自动接下一项」或「连续接单」，再派新的研究任务。每项都可能消耗模型额度；结束后检查自动执行和自动发送开关。
- **管理近期聊天。** 启用 [agy App 协作服务](ANTIGRAVITY.zh-CN.md)后，面板跨项目发现最近 14 天内最多 40 个非归档聊天。空闲自动压缩在新安装中默认关闭；可选 `200k / 320k / 500k` 预设，也可为单个聊天单独设置。
- **打开桌面窗口。** 面板支持轻量 PWA。用 `--app` 启动便携版，可在独立窗口打开面板。
- **用 Claude Code 读图。** 静态图片达到 64 KB 或长边超过 1280 像素时，原生 `Read` 会尝试转为 WebP（最长边 1280 像素，质量 80），跳过 APNG。
- **试读一段聊天。** 跨会话只读支持 Codex Desktop、Codex CLI、Claude Code、agy App 和 agy CLI。在 agy CLI 窗口的三点菜单复制对话引用，授权后从另一个窗口试读。只读 MCP 的 `list_agents` 支持分页，`list_terminals` 默认返回 `brief`；`read_session` 可识别带客户端前缀的 UUID 型 `agentId`，并流式读取 `.jsonl.zst` 历史。
- **核对窗口操作。** 关闭受管 Claude Code 或 Codex CLI 终端后，可选择只删一条会话，或彻底删除窗口及其自有会话历史。项目文件和任务报告保留。会话失效、窗口未启动或使用 agy CLI 时，仍可只移除卡片。全站弹窗内拖选文字后在外侧松开，不再误关弹窗。
- **开启兼容转发。** 新 Codex 渠道可在「渠道诊断」中一键开启。遇到明确的加密工具输出拒绝时，只回退重试一次。
- **检查渠道设置。** 在「渠道诊断」中按第三方渠道开启[本地出站脱敏](CHANNEL-DIAGNOSTICS.zh-CN.md)（默认关闭）。受管 Codex CLI、Claude Code 和 Antigravity CLI 自动应用；Codex Desktop、Antigravity App 和手动启动的 CLI 需先接入本地代理。Google 官方账号登录不受影响。Claude Code 新建或重开窗口时，面板显式选择的思考强度优先于渠道默认值。
- **查看窗口与历史。** 按项目、客户端和状态筛选任务，切换到历史记录，核对自动刷新前后的窗口、焦点和滚动位置。使用前请留意[受管 Codex CLI 的插件设置](release-0.3.110.zh-CN.md#受管窗口与任务执行)。

## 已验证与仍需反馈的场景

已在**真实、已登录的 Gemini Web** 上走通连续接单：当前对话逐项领取新派的研究任务并交回复核。这不代表每种浏览器、模型或外部文件服务都已验证。

仍想了解：完全退出并重启浏览器后，插件能否恢复目录句柄，是否提示重新授权？在第二台 Windows 电脑上，从匿名下载、首次解压到收到第一份结果，哪一步需要额外操作？Desktop 空闲收件、自然空回复和故障续接的反馈也很有帮助。

请按[试用反馈清单](release-0.3.110.zh-CN.md#试用反馈)在 [GitHub Issues](https://github.com/elserpal-M/cli-link/issues) 报告问题。面板打不开时，请附同批 `.zip.build.json` 的 `releaseId`，不必上传文件。请勿发送密钥、完整配置、聊天正文、数据目录或未经脱敏的日志。
