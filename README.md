<div align="center">

# CLI Link

**面向 Windows 的本地多 AI 编程助手协作面板**

协调本机已有的 Codex Desktop、Codex CLI、Claude Code、Antigravity 与 Gemini Web，保留原生窗口、渠道与订阅，在同一工作台完成并行开发、会话守护、自动唤醒、快照审阅与跨会话上下文共享。

**简体中文** | [English](README.en.md)

`Windows x64` · [`0.3.111 版本说明`](docs/release-0.3.111.zh-CN.md) · [`MIT`](LICENSE) · `Portable ZIP (Node.js bundled)`

[下载便携包](https://github.com/elserpal-M/cli-link/releases) · [核心能力](#核心能力) · [支持客户端](#支持客户端) · [快速开始](#quick-start) · [文档](#文档) · [问题反馈](#test-feedback)

</div>

![CLI Link 主面板：按项目查看各原生窗口、渠道与运行状态（示例数据）](docs/images/windows.png)

## 核心能力

- **跨客户端异步协同**：在 Codex Desktop、Antigravity App（agy App）或 Claude Code 中拆解派发任务，子终端基于指定提交创建独立 Git worktree 并行修改与测试；支持中途追加要求、按交付快照审阅，完成后自动唤醒主控原会话，也支持接入面板外已打开的原生窗口。
- **会话守护与自动切换渠道**：面向 Codex Desktop、Codex CLI 与 Claude Code 提供三层[会话守护](docs/recovery-guard.md)（全局默认 / 单窗口 / 渠道规则），可配置重试间隔、连续失败时限及内置/自定义报错匹配（自动避开人工中断、认证与策略拒绝）。支持 Desktop Goal 恢复与重连继续、CLI [自动切换渠道](docs/shared-fallback.zh-CN.md)（报错或额度耗尽后按序换下一家继续）、失效推理密文/资源错配兼容处理，以及受管 Codex CLI 的自动新会话交接。
- **原生窗口与多渠道热切换**：不替换原生客户端；直接读取 CC Switch（CCS）与本地网关渠道及网络代理配置，按窗口独立指定渠道、模型、推理/思考强度与沙盒权限，支持运行中渠道热切换与跟随 CCS 路由。agy App 主控在同一项目打开的受管 CLI 自动合并为单个 Windows Terminal 多标签页；面板提供按项目检索[会话历史](docs/CLI-HISTORY.zh-CN.md)、全局搜索（`Ctrl K`）、批量整理与统一窗口清理。
- **五端跨会话只读共享**：默认关闭、按需授权。授权后可跨 Codex Desktop、Codex CLI、Claude Code、agy App、agy CLI 只读检索历史对话并一键复制引用，便于切换模型或跨工具接续进度。
- **Gemini Web 本地扩展（实验）**：随包附带基于 MCP SuperAssistant G 集成的浏览器扩展，无需额外文件服务或 API Key 即可授权本地目录读写文本；接入项目后支持单次或连续自动承接研究任务并交回复核。
- **[本地出站脱敏](docs/CHANNEL-DIAGNOSTICS.zh-CN.md)**：按第三方渠道开启，支持 Codex Desktop、Codex CLI、Claude Code、Antigravity CLI 与 Antigravity App，不介入 Google 官方账号登录。受管 CLI 自动应用；桌面应用和手动启动的 CLI 需接入本地代理。Codex 另支持 SSE 流兼容修复。
- **自动压缩与图片优化**：Codex CLI 与 agy App 近期聊天（近 14 天）可配置空闲自动压缩（`200k / 320k / 500k`，压缩完成后恢复自动唤醒）；内置[定时发送](docs/SCHEDULED-SENDS.zh-CN.md)、[图片预处理](docs/IMAGE-PATH-WORKFLOW.zh-CN.md)（WebP 转换）与 Claude Code 读取大图自动压缩 Hook。
- **绿色便携、本地优先**：Windows x64 单 ZIP 内置 Node.js，解压双击即用，提供亮/暗双主题、[版本检测与安全回退](docs/UPDATES.zh-CN.md)；任务、消息、检查点与审阅记录全部保存在本机数据目录。

## 协作流程

```mermaid
flowchart LR
    C["主控会话<br/>Codex Desktop / agy App / Claude Code"] -->|"派发任务 · 追加要求"| M["CLI Link 本地服务<br/>任务流 · 快照 · 渠道 · 会话守护"]
    M -->|"独立 Git Worktree"| W1["Codex CLI"]
    M -->|"独立 Git Worktree"| W2["Claude Code"]
    M -->|"受管终端"| W3["Antigravity CLI"]
    M -->|"随包扩展（实验）"| W4["Gemini Web"]
    W1 -->|"交付快照与验证记录"| M
    W2 -->|"交付快照与验证记录"| M
    W3 -->|"交付结果与检查点"| M
    W4 -->|"调研结果"| M
    M -->|"空闲自动唤醒复核"| C
```

![任务记录与审阅视图（暗色主题，示例数据）](docs/images/review.png)

每次交付都会记录对应的 Git 快照、验证输出与审阅意见；后续继续修改时，历史审阅仍绑定在原快照上，便于逐轮核对后决定是否合入。

## 支持客户端

| 客户端 | 主要角色 | 支持特性 |
| --- | --- | --- |
| Codex Desktop | 主控 / 审阅 | 原会话派发、空闲自动唤醒、会话守护与 Goal 恢复、渠道诊断与本地出站脱敏、跨会话只读 |
| Codex CLI | 并行实现 / 独立复核 | 独立渠道/模型/强度/沙盒、运行中热切与自动换渠道、worktree 隔离、会话守护与新会话交接、空闲自动压缩 |
| Claude Code | 实现 / 复核 / 主控 | 原生 Hook 自动提醒、会话守护与自动换渠道、独立渠道与思考强度覆盖、大图自动压缩、跨会话只读与会话删除 |
| Antigravity App（agy App） | 主控 / 多终端调度 | 自动发现近 14 天聊天、自动绑定收件与唤醒、空闲自动压缩、同项目多标签页分组 |
| Antigravity CLI（agy CLI） | 受管终端执行 | 领取任务、保存检查点、回传结果、跨会话只读与对话引用复制 |
| Gemini Web（实验） | 调研 / 文本整理 | 随包扩展直连本地目录读写，支持单次或连续自动接取研究任务 |

<a name="quick-start"></a>

## 快速开始

### 1. 下载便携包

在 [GitHub Releases](https://github.com/elserpal-M/cli-link/releases) 选择已发布的版本，从 **Assets** 下载 `cli-link-<版本>-windows-x64.zip`。包内已带 Node.js。下面以 0.3.111 为例，校验时请使用实际下载的文件名。

<details>
<summary>可选：核对 SHA-256 校验值</summary>

从同一条发布记录下载配套的 `.zip.sha256` 和 `.zip.build.json` 放到同目录，在 PowerShell 中执行：

```powershell
$zip = 'cli-link-0.3.111-windows-x64.zip'
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
$expected = ((Get-Content -LiteralPath "$zip.sha256" -Raw).Trim() -split '\s+')[0]
$build = Get-Content -LiteralPath "$zip.build.json" -Raw | ConvertFrom-Json
if ($actual -and $actual -eq $expected -and $actual -eq $build.sha256 -and $build.output -eq $zip) {
    'SHA-256 OK'
} else {
    throw '校验失败，请从同一条发布记录重新下载这三个文件。'
}
```

</details>

### 2. 解压并启动

将压缩包完整解压到固定的可写目录，双击 `Start.cmd` 打开本地面板。`Stop.cmd` 仅停止面板服务，不会关闭运行中的终端窗口。

### 3. 接入客户端

- **受管终端**：点击「新建 CLI」，选择渠道、模型与 Git 仓库目录；派发任务后可在「任务记录」查看领取与交付回执（详见[快速上手](docs/QUICKSTART.zh-CN.md)）。
- **桌面端主控**：接入 [Codex Desktop](docs/RESULT-WAKE-QUICKSTART.zh-CN.md) 或 [agy App](docs/ANTIGRAVITY.zh-CN.md)，即可由原聊天派活并在空闲时自动接收结果。
- **Gemini Web**：点击「Gemini Web → 准备插件」，按[扩展指南](docs/GEMINI-WEB.zh-CN.md#首次加载与更新)加载到浏览器并授权专用目录。

## 本地边界与平台范围

- 任务、消息、检查点与审阅记录均保存在本机数据目录；仅启动面板不会发起模型请求。
- 实际派活与自动接单会将上下文发往所选模型服务商并按服务商规则计费；本地出站脱敏默认关闭，不能替代人工检查。
- [跨会话只读](docs/DESKTOP-CLI-LINK.zh-CN.md#跨会话只读)默认关闭，需手动授权；同一数据目录下不同项目的 MCP 窗口按授权策略读取。
- 当前版本面向 **Windows x64** 预览，其他平台与 ARM 架构尚未验证。

## 文档

| 主题 | 文档 |
| --- | --- |
| 安装与升级 | [便携包与备份](docs/PORTABLE.zh-CN.md) · [升级与回退](docs/UPDATES.zh-CN.md) · [当前预览版](docs/CURRENT-RELEASE.zh-CN.md) · [0.3.111 发行说明](docs/release-0.3.111.zh-CN.md) |
| 客户端接入 | [开窗与派活](docs/QUICKSTART.zh-CN.md) · [结果唤醒](docs/RESULT-WAKE-QUICKSTART.zh-CN.md) · [Antigravity](docs/ANTIGRAVITY.zh-CN.md) · [Gemini Web](docs/GEMINI-WEB.zh-CN.md) |
| 守护与渠道 | [会话守护](docs/recovery-guard.md) · [Desktop 恢复](docs/desktop-recovery.md) · [自动切换渠道](docs/shared-fallback.zh-CN.md) · [渠道诊断与脱敏](docs/CHANNEL-DIAGNOSTICS.zh-CN.md) |
| 进阶与协议 | [跨会话只读](docs/DESKTOP-CLI-LINK.zh-CN.md#跨会话只读) · [会话历史](docs/CLI-HISTORY.zh-CN.md) · [定时发送](docs/SCHEDULED-SENDS.zh-CN.md) · [图片优化](docs/IMAGE-PATH-WORKFLOW.zh-CN.md) · [CLI 参考](docs/CLI-REFERENCE.zh-CN.md) · [英文技术参考](docs/TECHNICAL-REFERENCE.en.md) |

<a name="test-feedback"></a>

## 问题反馈

请在 [GitHub Issues](https://github.com/elserpal-M/cli-link/issues) 提交问题或建议，附带构建版本（面板「更多 → 版本更新」可复制）、Windows 与客户端版本及复现步骤，截图注意隐藏敏感信息。

## 开源协议

CLI Link 主项目采用 [MIT 许可证](LICENSE)。随包扩展与第三方依赖的完整许可见 [NOTICE.md](NOTICE.md) 和 [DEPENDENCY_LICENSES.md](DEPENDENCY_LICENSES.md)。

## 社区与致谢

特别感谢 [LINUX DO](https://linux.do/) 社区，以及为本项目提供大量公益算力支持的**刀哥**。

- 随包的 **CLI Link · Gemini** 扩展基于社区版 [**MCP SuperAssistant G**](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/tree/v0.3.7)（`v0.3.7`，GPL-3.0-or-later）集成，按 GPL-3.0 随附源码 `SOURCE-CODE.zip` 与完整许可声明；感谢 Saurabh Patel 开发的上游项目 [**MCP SuperAssistant**](https://github.com/srbhptl39/MCP-SuperAssistant)（MIT）。
- [**AgentBridge**](https://github.com/raysonmeng/agent-bridge)（`raysonmeng/agent-bridge`，MIT）启发了 CLI Link 早期的多助手协作流程与兼容包命名。
- 感谢 Model Context Protocol SDK、Node.js、Sharp / libvips、Lucide 与开源字体的贡献者。
