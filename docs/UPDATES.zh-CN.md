# CLI Link 版本检测与升级

从面板的 **更多 / More → 版本更新 / Updates** 查看当前版本、最近一次检查时间和新版说明。发现新版时会显示 **有新版 / New version**。

配置正式发行仓库后，服务启动时自动检查一次，之后每 24 小时检查一次；也可以点 **检查更新 / Check for updates**。一分钟内的重复检查共用最近结果，多个同时点击只发一个请求。页面刷新只读取本地检查结果。

检测读取 GitHub 的公开稳定发行版。网络错误、访问限制、没有公开发行版和版本信息异常均单独显示，不会误报为“已是最新版”。没有设置发行仓库时显示“此版本尚未设置更新来源”。本地开发版本高于发行版时也会明确提示。

## 在便携包内升级

1. 等正在执行的任务完成，从 **更多 → 版本更新** 查看版本和说明。
2. 点 **一键升级 / Install update**。只有发行版提供合格的 Windows x64 包时按钮才可用。
3. 面板显示下载、校验和重启进度；重启期间连接会短暂中断。
4. 新版启动成功后页面自动刷新。新版无法启动时，升级器先确认自己启动的进程已退出，再恢复旧版和原端口，并显示回退结果。

重复点击不会再开一个更新；任务仍在执行或其它面板操作未完成时会拒绝切换，请待其结束后手动重试。更新器不会终止已有模型 CLI。已打开的 CLI/MCP 仍可能使用旧程序目录，结束任务后重新启动或连接即可加载新版；旧版本目录会保留。

原窗口断线后，若已确认记录的执行进程全部退出，且没有正在重开的对应窗口，保留的领取记录不再阻止升级。进程仍在运行或归属待确认时，从升级提示点击“查看任务”打开接手资料。对无法核实进程的 Desktop 或外部任务，只有原执行人已离线或不可用，且你确认它已停止工作，才可选择“暂停任务并保留进度”。这一步不会终止进程、增加执行次数或派发任务。若进度发生变化，请重新核实后再操作。

`config.json`、`data/`（或指定的外部数据目录）和用户的 CLI home 不在替换范围。校验失败不会修改当前版本。若无法确认新进程已经退出，升级停止并保留失败记录，不会并行启动另一个版本。日常启停、备份和断电后的手动恢复见[便携包说明](PORTABLE.zh-CN.md)。

源码版支持版本检测和 **查看新版与下载**，不会自动覆盖 Git 工作目录。要使用面板一键升级，请用便携包。打开发布页本身不等于安装。

## 核对升级与回退结果

操作前保留原 `config.json`、实际数据目录备份和交付记录，记下原 `active.json` 的 `releaseId`、`manifestSha256` 及面板端口。新包核对 `.build.json` 的 `sourceCommit`、ZIP `sha256` 与目标 release；不能仅凭同一个版本号确认包含某项修复。

| 本次更新状态 | 如何确认 |
| --- | --- |
| `complete` | `state/update.json` 记录完成；`active.json` 指向目标 release；运行中面板的健康身份与这份安装、实例、release 一致。 |
| `rolled_back` | 记录明确为已回退；指针恢复原 release，旧面板在原端口恢复健康。下载失败或仅显示连接断开不算回退成功。 |
| `failed` / `interrupted` | 保留失败类别和更新记录，确认现有实例/指针后处理。不能按“页面又能打开”推断已经运行目标版本。 |

需要技术核对时，本机 `GET /api/portable/health` 返回 `installationId`、`instanceId`、`releaseId`，与 `config.json`、`state/instance.json` 和 `active.json` 对照。健康通过只确认面板实例；再按[运行入口与重连](runtime-entrypoints.zh-CN.md)核对 Desktop MCP 和后续 CLI 窗口的程序路径，并读取同一数据目录的原项目记录。

自动回退处理本次新版面板启动失败，恢复程序指针和面板实例；它不会撤销使用期间的任务、会话或用户数据变更。当前面板没有任意选择旧版本的降级按钮。断电、更新进程被外部终止或需要人工恢复时，按[便携包说明](PORTABLE.zh-CN.md#升级和备份)保留原目录并恢复，不把手改 `active.json` 当成已经完成回退。

## 发布者配置

`elserpal-M/cli-link` 已公开发布测试版（Pre-release），供手动下载，不进入稳定版自动更新通道。稳定版将于后续提供。

构建公开包时传入 `--repository elserpal-M/cli-link`，构建器会把仓库名写入包内 `package.json` 的 `bridgeUpdates.repository` 和包外 `.zip.build.json` 的 `repository`。源码目录的 `package.json` 保持原样。

开发或自建发行可用启动参数覆盖：

```text
npm run dashboard -- --project <项目名> --root "<数据目录>" --update-repository OWNER/REPOSITORY
```

源码版也支持环境变量 `KELIVO_BRIDGE_UPDATE_REPOSITORY`，优先级为启动参数、环境变量、包内配置。便携包在停止后可用 `Start.cmd --update-repository OWNER/REPOSITORY` 保存覆盖配置，优先于包内来源。只接受 `OWNER/REPOSITORY`，不接受自定义 API 地址。不要把私有 CI 测试仓库误配为面向用户的更新源。

使用 `package.json` 的 `version` 与 GitHub 稳定 Release 的 `v主版本.次版本.补丁版本` 标签比较。预发布和草稿不作为稳定更新；仅推送代码但不发布 Release，不会出现新版提示。检查不需要 GitHub 登录，不读取或发送用户的渠道凭据、任务内容或本机路径。

公开测试版在 [Releases](https://github.com/elserpal-M/cli-link/releases) 标记 **Pre-release**，供用户手动下载。仓库只有预发布时，面板没有可用的稳定更新。面板只比较版本号，若稳定版改了内容，使用高于测试包的版本号才能提示测试者升级。

发布页同时提供 `cli-link-<版本>-windows-x64.zip` 及同名的 `.zip.sha256` 和 `.zip.build.json`，根据[整体验收要求](RELEASE-ACCEPTANCE.zh-CN.md)注明已通过和待验证的范围。公开反馈使用同仓库的 [Issues](https://github.com/elserpal-M/cli-link/issues)。

只读面板显示本地更新状态。自动联网检查、手动检查、安装和停止操作均需可写面板。更新说明按纯文本展示。发行包的默认来源见 `.zip.build.json` 的 `repository` 字段，`null` 表示构建时未指定仓库。已有安装可能保存了自己的更新来源，实际使用值以面板为准。

## 构建与上传便携包

在 Windows x64 上准备 Git、Node.js 22.13 或更新版本，以及获取锁定 npm 依赖和官方 Node.js 运行时的网络或缓存。

重建某一发行包时，使用同批 `.zip.build.json` 的 `sourceCommit` 核对源码。发行仓库与对应标签公开后，可用 PowerShell 浅克隆。将示例中的仓库和标签换成目标发行的实际值。

```powershell
git clone --depth 1 --branch vX.Y.Z https://github.com/OWNER/REPOSITORY.git cli-link-src
Set-Location cli-link-src
git rev-parse HEAD
```

确认最后一行与 `sourceCommit` 一致。仓库尚未公开时，请向构建提供者取得含该提交的 Git 工作副本。构建只需要对应的提交和干净工作树，无需更早的历史。GitHub 的 **Source code** 压缩包没有 `.git`，解压后无法直接运行便携构建。

在源码根目录执行以下命令构建普通便携包。需要随包 Gemini 扩展时，请按[扩展构建说明](GEMINI-WEB.zh-CN.md#从源码构建扩展和便携包)准备扩展并传入 `--gemini-extension`。将 `OWNER/REPOSITORY` 换成要使用的更新来源。重建已有发行时，可从其 `.zip.build.json` 的 `repository` 读取原设置。

```powershell
npm ci
npm run build:portable -- --out "D:\Releases\CLI Link" --repository OWNER/REPOSITORY
```

构建使用提交中的源码和锁定的运行依赖，下载官方 Node.js 22.22.1 并核对官方 SHA256。输出 ZIP、`.sha256` 和 `.build.json`；包中不包含本机配置、工作记录、Git 历史或开发依赖。`--node-cache DIRECTORY` 可指定官方运行时缓存；每次使用仍核对 SHA256。没有正式来源时省略 `--repository`，该包不会向 GitHub 查询新版。

每个候选使用单独输出目录并保存三份输出。构建器默认使用干净工作树的 HEAD。维护者从其他提交构建公开快照时，可加 `--source-commit <公开提交的完整哈希>`。这个提交须在本地，且 Git 文件树与 HEAD 一致。构建器从选定提交读取源码和启动文件，并把完整哈希写入 `.zip.build.json` 的 `sourceCommit`。发布标签应指向这个提交。解压后核对 `active.json`、`release.json` 与清单哈希，分别记录源码检查、包内验证、正式安装和真实模型协作的结果。

`.zip.build.json` 最后写入。若构包中断且缺少这份记录，在同一输出目录重跑原命令即可核对已有 ZIP 和校验和，并补齐内容匹配的那一组。遇到 `EEXIST` 时检查报出的文件名。已有构建记录或同名文件内容不同，可保留原目录并为新候选指定另一个输出目录。交付前将 ZIP 的文件名、大小和 SHA256 分别与构建记录的 `output`、`size` 和 `sha256` 核对，并核对 `.zip.sha256` 中的摘要。强制退出留下的 `.build-*` 临时目录可在原构包进程结束后清理。

基于公开仓库当前的 `main` 增量提交并保留已有历史。每次公开更新都使用新的版本号、标签和 Release，已发布的附件保持原样。获得本次发布许可后，发行标题使用 `CLI Link <版本>`，标签 `v主版本.次版本.补丁版本` 与包内版本一致。小范围测试选择 Pre-release，面向稳定更新器发布时使用正式 Release。两种发行都上传同一构建的三个文件。上传后通过匿名入口重新下载，在下载目录运行 `Get-FileHash -Algorithm SHA256 -LiteralPath '.\cli-link-0.3.111-windows-x64.zip'`（替换为实际文件名），再次核对摘要。

新版更新器优先匹配 `cli-link-<版本>-windows-x64.zip`，仅在新名不存在时才查找 `agent-bridge-<版本>-windows-x64.zip`。所选文件名必须恰好匹配一个资产，状态为 `uploaded`，大小在允许范围内，且 GitHub 提供有效的 `sha256:...` 摘要。新名重复或校验不通过时，不会改用旧名。包内 `product=agent-bridge-portable`、配置和数据目录、升级与回退规则保持不变。旧版更新器的限制见[名称与兼容说明](NAMING.zh-CN.md)。

下载只访问配置仓库的固定发行地址及 GitHub 资产主机，限制为 HTTPS。包外 SHA256、包内每个文件的 SHA256、路径、版本和平台均须通过。v1 启动器支持当前包结构；不兼容的新启动器结构须另行迁移，不能冒充普通更新。

每次更新都要核对原配置、面板和客户端连接。历史构建的更新和回退结果见[便携包验收范围](PORTABLE.zh-CN.md#当前验收范围)。本次构建以随附的 `.zip.build.json` 和[当前版本说明](CURRENT-RELEASE.zh-CN.md)为准。
