# CLI Link 名称与兼容说明

CLI Link 是本项目的产品展示名，用于面板、CLI 输出页、启动提示、教程和发行标题。早期界面使用 Agent Bridge，源码 README 曾使用 Kelivo Project Context MCP。当前使用指南与 agent 提示统一称为 CLI Link；早期记录中的旧称及 Kelivo 客户端本身的名称保留。

MCP 服务名为 `cli_link`（服务标识 `cli-link`），公开工具统一使用 `cli_link_*`，例如 `cli_link_get_task`。工具列表只展示这套名称；旧客户端缓存的 `bridge_*` 调用仍经过同一校验和处理入口，不额外展示一套工具。升级后需要客户端重新连接 MCP 才能刷新其工具列表；已经发生的调用记录保留原样。自己登记过旧服务名 `kelivo_bridge` 的，可以改成 `cli_link` 后重连。

Windows x64 便携包默认命名为 `cli-link-<版本>-windows-x64.zip`，校验文件和构建记录分别在 ZIP 文件名后追加 `.sha256` 和 `.build.json`。新版更新器优先查找新文件名，仅在新名缺失时兼容历史的 `agent-bridge-<版本>-windows-x64.zip`。只识别旧名的更新器（如 0.2.0）无法自动发现仅提供新名的包，可按[便携包说明](PORTABLE.zh-CN.md#升级和备份)手动升级。

文件名变更不迁移历史记录，也不要求修改安装目录或配置。以下标识仍使用原值：

| 兼容项 | 保留原因 |
| --- | --- |
| 包内 `product=agent-bridge-portable`、manifest/launcher 版本 | 保持安装校验及普通升级、回退契约。 |
| npm 包名 `kelivo-project-context-mcp`、旧 `bridge_*` 调用入口 | 安装身份及旧调用保持有效；新工具列表和使用说明采用 `cli_link_*`。 |
| `KELIVO_BRIDGE_*` 环境变量、`bridgeUpdates` 配置 | 继续读取已有配置，不增加一套竞争的新配置。 |
| `.agent-bridge`、原安装目录、数据目录和 `agent-bridge-language` | 保留 CLI 会话、渠道配置、任务、安装身份及语言偏好。 |
| 项目、任务和 agent ID、结果回传目标 | 展示改名不更换执行身份、不迁移唤醒绑定、不重播历史结果。 |

新安装的示例目录可用 `D:\Apps\CLI Link`；已有目录不必改名。公开仓库为 [elserpal-M/cli-link](https://github.com/elserpal-M/cli-link)。私有 CI 仓库不会因改名自动成为更新源。

## Windows 进程显示

便携版面板由随包的 `node.exe` 承载，其文件描述为 `Node.js JavaScript Runtime`。第三方进程管理器的分组和显示名由该工具决定；目前没有直接验证联想电脑管家的命名规则，不能仅凭安装路径含有 Kelivo 就断定显示名的来源，也不能保证改成 `CLI Link` 目录后显示名会随之改变。

识别运行中的面板时，应将安装根 `state/instance.json` 的 PID、端口和 releaseId，与实际监听端口、进程可执行文件路径及面板启动入口核对。路径中的旧目录名或管家的显示标签，单独都不能证明 Kelivo 客户端已经启动；是否存在 Kelivo 客户端进程应另行核对。

已有安装不必为显示名改目录。不要在面板或 CLI 运行时直接重命名旧目录；如确需迁移，应按便携包说明停止、备份并重新核对 MCP 路径。

上游 AgentBridge 的名称、链接、许可及来源说明按 [NOTICE.md](../NOTICE.md) 保留，依赖许可见 [DEPENDENCY_LICENSES.md](../DEPENDENCY_LICENSES.md)。产品改名不改变来源署名。
