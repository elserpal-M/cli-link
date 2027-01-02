# CLI Link Windows 便携包

Windows x64 便携包自带 Node。解压后用本机浏览器打开面板，无需安装桌面程序、另装 Node 或运行 npm。

## 第一次打开

1. 公开测试版发布后，在 [CLI Link Releases](https://github.com/elserpal-M/cli-link/releases) 打开标有 **Pre-release** 的版本，从 **Assets** 手动下载 `cli-link-<版本>-windows-x64.zip` 及同批 `.zip.sha256`、`.zip.build.json`。跳过 GitHub 自动生成的 **Source code**。受邀试用时也可从维护者处取得同一构建的这三个文件。
2. 在下载目录用 PowerShell 运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '.\cli-link-0.3.111-windows-x64.zip'`，按实际下载的文件名替换示例。确认 `.zip.build.json` 的 `output` 是该 ZIP 的文件名，哈希值应与 `.zip.sha256` 首列和 `.zip.build.json` 的 `sha256` 一致。校验后完整解压到一个长期保留、当前用户有写入权限的文件夹。试用新版时请用独立目录，保留原安装。
3. 双击解压目录里的 `Start.cmd`。首次启动需要校验文件，请等浏览器打开面板。若浏览器没有自动打开，在该目录的 PowerShell 运行 `./Start.cmd`，打开终端显示的实际地址。首选端口是 `4318`，被占用时会改用备用端口。再次打开同一目录的 `Start.cmd` 会复用这份面板。

   如果系统 WMI 不可用，无法后台启动，可在解压目录的 PowerShell 运行 `.\Start.cmd --foreground`。看到本机地址后手动用浏览器打开，使用时保留该终端。要停止面板，在该终端按 `Ctrl+C`。

只打开面板无需 Git、Windows Terminal、渠道工具或模型 CLI，也不会启动模型。配置了发行仓库的可写面板会在启动时及每 24 小时检查 GitHub 稳定版。实际开窗与派发任务请按[快速上手](QUICKSTART.zh-CN.md)准备所需客户端和渠道。

想固定入口，在解压目录的 PowerShell 运行 `./Start.cmd --create-shortcuts`。这会为当前用户创建桌面和开始菜单的 **CLI Link** 快捷方式，无需管理员权限。两个入口都指向根目录的 `Start.cmd`，升级后可以继续使用。其他安装的同名快捷方式会保留。

想用独立窗口，在带有新版根目录启动器的便携包中运行 `./Start.cmd --app`。启动器会用实际就绪的面板地址，依次尝试 Edge、Chrome 的无地址栏应用窗口；未找到或无法启动时，仍用系统默认浏览器。这样不会安装新运行时，也不改变普通双击的行为。运行 `./Start.cmd --create-shortcuts --app` 可另建桌面和开始菜单的 **CLI Link (App)** 入口，不覆盖普通入口。加 `--no-open` 只抑制本次打开，不影响以后双击快捷方式。

同一版本号可能有不同构建。用 **更多 → 版本更新** 或同批 `.zip.build.json` 查看 `releaseId`，反馈时一并提供。解压后的 `active.json` 指向对应构建，文件清单在 `releases/<releaseId>/release.json`。

## 随包 Gemini 插件

从面板顶部打开 **Gemini Web → 准备插件**。在浏览器扩展管理页开启开发者模式，选择 **加载已解压的扩展程序**，选中便携目录下的 `CLI-Link-Gemini`。

在插件设置里点 **选择本地文件夹**，授权一个可分享的专用目录，或连接自己的文件 MCP。**联动**默认关闭，本地读写无需保持面板运行。需要协作时，再启动面板，在当前 Gemini 标签页开启 **联动** 并确认项目。文件工具配置在插件内共用，工具结果可能进入 Gemini 对话。详见[首次加载与更新](GEMINI-WEB.zh-CN.md#首次加载与更新)。

## 停止和重开

双击同一目录的 `Stop.cmd`。它只停止这份安装的面板，确认进程退出后返回。已有模型 CLI 会继续运行；面板停着时不会投递 Desktop 唤醒。双击 `Start.cmd` 重开即可。

停止或升级交接时，面板会等待正在进行的守护、收信、诊断和定时发送完成收尾，再退出。后台收尾失败时不会报告正常停止。

0.3.0 起，Windows 的 `Start.cmd` 通过系统 WMI 创建独立隐藏后台，启动器确认对应实例健康后退出。关闭启动终端或 Desktop 不会因此结束面板；不用保留一个启动窗口。此能力不包含开机自启，重启电脑后双击同一个 `Start.cmd` 即可。显式 `--foreground` 仍随当前终端运行。

如果显示无法启动，查看安装目录 `state/lifecycle.jsonl`（及上一份 `.1`）。记录包括启动、就绪、停止、进程退出类别、实例身份及更新状态保存失败时的有限错误码，不含聊天、请求、凭据或原始异常。强制结束可能来不及写退出事件，下次启动会标记 `previous_exit_unobserved`，不能据此猜测退出原因。WMI 不可用时启动器会明确失败，不会悄悄退回仍受窗口生命周期影响的启动方式。

如果面板正在启动但尚未就绪，启动器会明确报错，不会按进程名称批量结束 Node。源码版和其它便携目录也不会被停止。

## 项目与数据目录

新安装将项目设为 `default`，并在安装目录生成 `config.json`、`data/` 和 `state/`。要连接已有记录，先停止旧面板，再在此目录的终端运行以下命令。

```text
Start.cmd --project my-project --data-root "<数据目录>"
```

选项会保存到 `config.json`。此后的双击启动沿用它们。已有面板运行时不允许改配置，请先停止；同一数据目录应只运行一份控制面板。

| 启动选项 | 用途 |
| --- | --- |
| `--project ID` | 默认项目名；数据目录内其它项目仍可查看。 |
| `--data-root PATH` | 数据位置，支持空格和中文；不允许与程序版本目录重叠。 |
| `--port 4319` | 首选端口；`0` 表示每次选择空闲端口。 |
| `--app` | 优先使用 Edge 或 Chrome 独立应用窗口；可与 `--create-shortcuts` 合用。 |
| `--no-open` | 启动而不自动打开浏览器或应用窗口，优先于 `--app`。 |
| `--create-shortcuts` | 创建或更新当前用户的桌面和开始菜单入口，然后启动面板；可与 `--no-open` 配合，不与 `--stop`、`--foreground` 合用。 |
| `--foreground` | 在当前终端运行；按 Ctrl+C 停止。 |
| `--update-repository OWNER/REPOSITORY` | 自建公开发行的更新来源。 |

需要命令行体检或配置 Desktop MCP 时，读取 `active.json` 的 `releaseId`；对应程序位于 `releases\<releaseId>\app`，Node 位于 `releases\<releaseId>\runtime\node.exe`。使用完整 Node 路径运行程序目录内的脚本。面板生成的 CLI 接入配置会使用包内运行时。不要依赖全局 `node` 命令指向本包。

便携版无需运行 `npm ci`。可用上述包内 Node 执行 `app/src/doctor.mjs` 做本地体检；要检查项目记录时，显式传入 `--root` 和 `--project`，数值沿用 `config.json`（相对数据目录以安装目录为基准）。doctor 的 `ok: true` 只说明 Node、Git 等其必需检查通过，不确认 Windows Terminal、CC Switch、原生可见窗口或模型渠道可用。

Desktop 已有的 MCP 配置不会因面板更新而自动换成新路径。包含安装脚本的候选可按 [MCP 固定入口](MCP-STABLE-ENTRY.zh-CN.md) 一次性安装并登记 `mcp/MCP.cmd`，以后新连接跟随当前 release。旧包仍可使用同一 release 的 Node、`app/src/server.mjs` 和 `app` 工作目录；两种方式都需保留原有超时、工具权限及数据/身份绑定，具体核对方式见[运行入口与重连](runtime-entrypoints.zh-CN.md)。

## 升级和备份

公开测试版需要按[第一次打开](#第一次打开)的步骤手动下载。面板的 **更多 → 版本更新** 会检查已配置仓库的稳定版，发现更高版本且提供可用的更新包时，由你点击 **一键升级**。运行中的任务会阻止切换。新版面板启动失败时，更新器会尝试恢复原版。详见[版本检测与升级](UPDATES.zh-CN.md)。

新版更新器优先选择 `cli-link-<版本>-windows-x64.zip`，没有这个文件时仍可识别历史的 `agent-bridge-<版本>-windows-x64.zip`。包内 `release.json` 的 `product` 仍为 `agent-bridge-portable`，升级和回退方式不变，无需改名或迁移配置与数据目录。

| 位置 | 内容与备份 |
| --- | --- |
| `config.json` | 此安装的项目、数据位置、端口和身份，升级保留。 |
| `data/` 或外部数据目录 | 任务、窗口、交接和结果，升级保留。 |
| `releases/` | 程序和运行时；保留旧版以便回退或供旧 CLI 使用。 |
| `state/`、`.updates/` | 本机运行与更新记录、临时包；不随公开包发布。 |

手动升级时，先停掉旧面板，备份 `config.json` 和实际数据目录。把新版完整解压到新目录后，再复制配置和安装内的数据。使用外部数据目录时，请保留那个目录，并核对新配置仍指向原位置。确认任务记录可读且所需客户端已重新连接后，再考虑移除旧安装。各 CLI 自身的会话与凭据仍在原 CLI 的目录，按各客户端的方式备份。通过面板升级也会保留旧版程序目录，供旧进程继续使用。

正常的新版本启动失败会自动恢复旧版。断电或外部强制结束更新进程不等于普通启动失败：先重新双击 `Start.cmd` 查看状态；`state/update.json` 留有更新阶段。若程序仍损坏，保留整个旧目录，确认旧面板已停止后，将可信包解压到新目录并复制 `config.json` 及实际数据；外部数据目录无需重复搬移。不要删除原目录，直到相关 CLI/MCP 已重连且记录核对无误。

未配置发行来源的包可以正常启动，更新页会显示“尚未设置更新来源”。

## 卸载

1. 保存未完成的任务，并退出仍使用这份安装的 CLI 和独立 MCP 客户端连接。双击同目录的 `Stop.cmd`，确认面板已停止。`Stop.cmd` 不会退出模型 CLI。
2. 备份安装目录的 `config.json` 和实际数据目录。若配置使用外部数据目录，请保留它，也请保留各模型 CLI 的会话和凭据。移除指向这份安装的桌面和开始菜单快捷方式，以及你在客户端添加的对应 MCP 登记。
3. 如不再使用 Gemini 插件，在浏览器的扩展管理页移除它。若只想继续使用 Gemini 本地读写，关闭联动，并保留浏览器当前加载的扩展目录及其路径。
4. 确认备份可读，而且没有客户端或插件继续使用这份安装后，可删除便携目录。若仍有上述依赖，先保留目录。

## 当前验收范围

便携包发布前应以同一构建的 `.zip`、`.zip.sha256` 和 `.zip.build.json` 互相核对，并按[整体发布验收](RELEASE-ACCEPTANCE.zh-CN.md)检查以下项目：

- `Start.cmd`、`Stop.cmd`、端口选择和浏览器入口；
- `config.json`、数据目录和正在运行的任务在升级、失败回退后仍可读取；
- 面板显示的版本、`releaseId`、渠道连接、窗口创建、任务领取和结果回传；
- 更新包校验失败、运行中任务和服务未就绪时的明确提示。

历史构建的局部检查不能替代当前构建的公开下载、首次双击和真实客户端验收。功能范围与已知限制以[当前版本说明](CURRENT-RELEASE.zh-CN.md)、[快速上手](QUICKSTART.zh-CN.md)和[0.3.111 发行说明](release-0.3.111.zh-CN.md)为准。
