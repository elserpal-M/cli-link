# Magpie 渠道来源

当前交付状态：渠道接入实现已随便携包提供。2026-11-08 在 Windows 的真实 Magpie 0.1.3327 与已安装 CLI Link 0.3.53 上，已验证渠道发现、Codex 原生模型目录、不依赖 CC Switch 数据库的渠道准备、一次真实 Codex 回复，以及进程退出后同会话接续。2026-11-28 候选源码另验真实 Magpie 与原生 Claude 的启动、响应及同会话续接，使用本地固定接口、非交互模式且没有 CCS 数据库。完整面板交互关闭重开、Claude 真实渠道、自然故障恢复和完全干净的 Windows 环境仍待验收。

CLI Link 可同时列出 CC Switch 与 Magpie 渠道，也可在没有 CC Switch 数据库时使用正在运行的本地 Magpie。每个 Magpie 模型提供 Codex、Claude 两个渠道项，名称以 `Magpie ·` 开头。已有 CCS 渠道 ID、当前渠道选择和隔离 home 规则保持不变；Magpie 不自动取代 CCS 的当前渠道，需要明确选择。

## 发现与配置

默认只尝试一个官方本地网关地址：读取 `~/.config/magpie/settings.json` 的数字 `port`，缺省为 `3425`，连接 `http://127.0.0.1:<port>`。Windows 使用用户目录下同一路径；有 `XDG_CONFIG_HOME` 时使用其 `magpie/settings.json`。仅只读该设置文件，不读取 providers、logins、caller-keys 或会话文件。

Magpie 便携模式优先读取程序旁的 `data/settings.json`，会覆盖其自身的 `XDG_CONFIG_HOME` 选择。CLI Link 不扫描程序目录；便携模式改过端口时，用下方 `KELIVO_BRIDGE_MAGPIE_SETTINGS` 指向该文件，或设置 `KELIVO_BRIDGE_MAGPIE_URL`。隔离测试也须先核对实际数据目录，不能仅凭设置 XDG 变量认定已隔离。

可在启动 CLI Link 的进程环境中明确配置：

| 环境变量 | 用途 |
| --- | --- |
| `KELIVO_BRIDGE_MAGPIE_URL` | 本地网关根 URL，例如 `http://127.0.0.1:3425`；也接受末尾 `/v1` 并规范化到根 URL |
| `KELIVO_BRIDGE_MAGPIE_SETTINGS` | 明确指定 Magpie `settings.json` 的绝对路径 |
| `KELIVO_BRIDGE_MAGPIE_URL=off` | 停用 Magpie 发现 |

URL 优先于设置路径。只接受 HTTP/HTTPS 下的 `127.0.0.1`、`localhost`、`[::1]`；`localhost` 固定为 `127.0.0.1`，不解析其他主机。拒绝远程地址、URL 认证信息、查询、片段和任意路径前缀。无端口扫描、网络扫描、代理或重定向跟随。明确配置无效时不改试其他地址。每个本地请求默认最多 1 秒。

先请求 `GET /api/hello`，仅在返回 `name: "magpie"` 后读取 `GET /v1/models`。请求使用官方约定的本地应用标识 `magpie-cli-link`，无需用户 token；不会生成模型请求、安装 Magpie 或写其配置。离线、缺失、错误响应、超时或无效配置仅移除 Magpie 项，CCS 继续可用；两来源均不可用时返回脱敏错误。

内部调用可通过已有渠道函数的 `baseEnv` 和可选 `magpie: { baseUrl, settingsPath, timeoutMs }` 提供相同配置，或用 `magpie: false` 禁用。`timeoutMs` 仅接受 1–5000 毫秒，主要用于本地集成测试。

## 隔离启动与模型

模型 ID 视为不透明字符串：保留 provider 前缀、路由组名、大小写、Unicode、空格及 `[1m]` 等后缀，不做别名替换。遵循现有工作流模型字段的 120 字符上限，忽略空白、控制字符或超长 ID，不截断后启动。`magpie:` 加网关、CLI 类型与原始模型 ID 的 SHA-256 构成稳定渠道 ID；重命名和排序不改变 ID，网关地址/端口或模型 ID 改变会改变 ID。`magpie:` 是保留命名空间，CCS 同前缀记录不会被解析为普通 CLI 渠道。

- Codex：只在已有隔离 home 内写 `[model_providers.magpie]`，Responses 地址为网关 `/v1`，认证通过子进程环境变量，关闭 WebSocket。读取 Magpie 官方 `GET /v1/codex/models` 原生目录，写入 home 内的 `magpie-models.json`，并设置绝对路径 `model_catalog_json`。不把 OpenAI 格式的 `/v1/models` 当作 Codex 目录，也不依赖新版 CLI 才支持的 `model_catalog_url`。
- Claude：根 URL 不带 `/v1`；在隔离设置和子进程环境中写入所选原始模型 ID，并刷新各模型档位及子代理的模型映射，避免旧设置优先于环境变量。保留本窗口权限、hooks、压缩设置和历史。重开并切回 CCS 时移除 Magpie 留下的模型映射。
- 仍复用现有原生可执行文件发现、窗口/worker home、任务和身份机制。不安装或升级 CLI，不切全局渠道，不修改全局 Codex/Claude 配置，不复制登录凭据。

Codex 的原生目录必须包含所选模型；不包含、格式错误、超过 1 MiB 或获取失败时，保留原配置并明确报错。在 Magpie 为 Codex 启用所选模型、减少目录选项后重试。官方文档说明原生目录可能按 Codex 的模型选择及大小限制截断；旧版 Magpie 缺少该端点时也会拒绝启动 Codex，不猜测目录结构。

## 热切换与诊断边界

涉及 Magpie 的 Claude 热切换一律要求关闭并重开该窗口，包括同一 URL 下改模型、切入或切出 Magpie。设置重载无法证明运行中的模型已更换，因此返回 `magpie_restart_required`，不写入设置或记录成功。普通 CCS 到 CCS 的现有仅地址/认证热切换逻辑保持不变。

Magpie 渠道不可用于 CCS 诊断复制、CCS 全局路由改写或窗口诊断/兼容中转；开启窗口诊断时需先关闭该选项再启动。CCS 专用路由目录仍只读 CCS 数据库。公开渠道结构保持原样，仅含 ID、名称、客户端、host、model、protocol、isCurrent；不公开完整 URL、认证字段、模型原生目录或完整连接配置。

## 来源与验证范围

实现于 2026-11-01 实际读取以下官方资料后完成：

- [Magpie integrating.md](https://raw.githubusercontent.com/yetone/magpie/main/docs/integrating.md)：设置位置、`/api/hello`、本地应用 key、模型原样 ID、两种协议的 base URL，以及保留用户原有 providers。
- [Magpie reference.md](https://raw.githubusercontent.com/yetone/magpie/main/docs/reference.md)：Connecting anything else、Codex 原生目录端点和 1 MiB 限制、`model_catalog_json`、启动时加载目录及 Claude 设置方式。
- [OpenAI Codex 配置参考](https://developers.openai.com/codex/config-reference/)：`model_catalog_json`、`model_providers.<id>.env_key`、`wire_api` 和认证字段。

自动化验证使用任务临时目录中的合成 CCS 数据库、隔离 home、原生可执行文件占位符和真实 loopback HTTP 测试服务，覆盖发现、脱敏、两来源并存、离线降级、URL/模型边界、配置与热切换。该能力已整合进 CLI Link；安装时仍应按交付记录核对准确源码和文件。现有这组测试没有实机运行 Magpie、启动真实 Codex/Claude或调用模型 API，不能据此宣称干净机器上的完整流程已验收。

2026-11-08 的另一次实机验证使用 Magpie 0.1.3327、Codex CLI 0.153.4、已安装 CLI Link 0.3.53 的渠道准备和执行模块，以及不存在的 CC Switch 数据库路径。两次 Codex 进程均 exit 0、返回 `turn.completed`，第二次接续同一原生会话。第二条回答多了一个句号，原严格文本断言失败记录保留，连接与接续的成功另行记录。通过正式面板 API 创建的测试窗口仅证实原生进程和选定配置，未完成交互关闭重开；本机已有 CLI，也不能用它代替完全干净环境验收。

2026-11-28 的 Claude 验证经过候选的 `createTerminal`、渠道准备、托管 runner 和 `openTerminal`：真实 Magpie 转发两次本地 Messages 请求，Claude 原生进程均 exit 0，续接请求实际含上一轮 assistant 内容，session、所选模型、Full access 与守护设置保持。两次 runner 间确认原进程退出；第一次夹具在自己的 runner 仍存活时重开，被产品正确拒绝，原失败记录保留。使用非交互输出和替代的系统开窗动作，不是可见 TUI、真实供应商或正式包加载证明。

同日升级 Magpie 至 0.1.4987，官方 Windows 文件 SHA-256 核验通过。新版本通过现有 CLI Link 适配器的渠道发现和一次本地固定 Messages 响应；原安装的渠道、设置及启动入口保持。该增量检查不包含新的原生 CLI 启动或真实供应商请求。

“只使用 Magpie”是指渠道来源不依赖 CC Switch。实际打开窗口仍需 Windows Terminal 和对应的原生 Codex CLI / Claude Code；CLI Link不安装或升级它们。独立环境验收须分别核对网关发现、原生模型目录、所选渠道/模型/权限、一次真实响应以及关闭后恢复，见[发布验收](RELEASE-ACCEPTANCE.zh-CN.md)。
