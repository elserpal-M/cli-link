# 干净 Windows 安装验收

完整桌面验收应在全新 Windows 机器或新建虚拟机中执行。开发机的隔离目录/用户配置、键盘停止及独立可见终端已有记录，独立托管 Windows 的自动化验收也已通过；这些证据不能替代同一干净 Windows 环境中的实际 Desktop 连接和完整交互验收。

云服务器只有在运行可用的 Windows 桌面环境、并能启动本次所需客户端时，才能承担相应桌面验收。Linux 云服务器可以验证部分 Node/MCP 服务行为，不能替代 Windows 安装、原生终端与桌面连接的实测。

## 无需本机虚拟机的 Windows CI

2026-09-21 的 GitHub Actions 验收已在 `windows-2022`、Node 22.23.2 上通过，对应提交 `6e5e4f5b6371b886e1aeeb6014eaa6f89cf52a61`，详细运行回执仅在本机保留。锁文件安装、语法、402/402 离线测试（0跳过）、许可、面板两轮生命周期和真实 stdio MCP 查询均通过，下载报告的运行/提交/脚本哈希及清理结果已核对。首次运行暴露的 Windows 短路径比较问题已修复，保留了错误提交基线的拒绝检查；首次失败记录没有被覆盖。

可在 GitHub Actions 中手动运行 `Windows installation acceptance`。工作流使用独立的 `windows-2022` 托管运行器、Node 22、含空格和中文的源码目录及新 npm 缓存，执行锁文件安装、语法、离线测试、许可检查和 Dashboard/MCP 生命周期验收。工作流仅支持 `workflow_dispatch` 手动触发，单个作业最多运行 45 分钟。离线测试最多并发运行 4 个测试文件。整个作业无需模型凭据，也不会调用模型。

生命周期脚本两次使用同一临时数据目录和端口启动面板，核对HTTP资源和空项目，停止自有进程并确认端口释放；通过真实stdio MCP完成初始化、工具发现和只读任务查询。JSON报告记录提交、脚本哈希、检查与清理结果，作为7天保留的运行产物。也可在Windows源码目录执行 `node scripts/verify-windows-ci.mjs --report C:/temp/bridge-ci-report.json`，每次使用一个新的报告文件。

托管运行器预装了工具，因此这能证明独立Windows运行器上的自动化路径，不证明从空白系统安装全部前置软件。脚本的进程终止不是实际键盘Ctrl+C，也不覆盖真实Desktop连接、可见终端、UI语言切换或CLI渠道。下述完整桌面与键盘验收仍单独保留；CI成功不能直接勾选全部干净机器验收。

开发机交互补充：2026-09-21，用户在独立 Windows Terminal 中观察到 Claude 自动压缩完成，随后原任务恢复执行。产品记录了压缩完成和上下文恢复，原任务/交接读取及正式提交均成功；但一个核验字段未符合预期整数要求，该轮完整业务结果验收仍失败。此前本机两次键盘Ctrl+C停止及重启的记录也独立保留。上述结果不属于干净机器验收，不与CI证据拼接为完整桌面通过；详细回执仅本地保存。

该字段是 `verification.categorySubtotalCheckCents`，契约应明确为**一个 JSON 整数**，数值由 `categoryTotalsCents` 各分类金额相加得到。本轮固定输入的独立复算值为 18144；分类对象应留在 `summary.categoryTotalsCents`。保存的诊断只证明该字段存在、值不匹配且不符合允许的整数投影，原值及精确类型未保留；诊断中的 `null` 是占位值，不能反推模型原来返回了 `null`。

后续补验须在新的有界任务中写明整数与求和契约，再由控制端独立计算；不把预期答案写进模型输入，不覆盖旧失败、不放宽断言，也不为这一标量字段重复长会话压缩测试。旧输入只列了字段名，未明确这一标量定义；这说明后续任务应补清契约，不证明旧失败的具体成因。

## 准备

以下安装命令用于源码发行。验收便携包时，按[便携包第一次打开](PORTABLE.zh-CN.md#第一次打开)解压并运行 `Start.cmd`，无需安装全局 Node 或执行 `npm ci`；另记录包的 SHA-256、releaseId、空白用户配置和缺少渠道时的实际提示。

1. 记录 Windows 版本、物理机或虚拟机类型，以及源码的提交或压缩包 SHA-256。
2. 按[快速上手](QUICKSTART.zh-CN.md#1-前置条件)安装 Node.js、Git 和 Windows Terminal。记录 `node --version`、`npm --version`、`git --version` 与 `Get-Command wt.exe` 的结果。
3. 将同一份公开源码放到包含空格和中文的目录，例如 `C:\Bridge 验收\source`。源码应包含 `package-lock.json`，不带开发机的 `node_modules`、`.local`、CLI Link 数据或 CLI 用户配置。
4. 为本次验收单独指定数据目录，例如 `C:\Bridge 验收\data`。真实渠道与模型测试单列记录；下面的基础安装检查只访问 npm 以安装依赖，不调用模型。

## 安装与检查

在源码目录的 PowerShell 中运行：

```powershell
$bridgeVerifyCache = Join-Path $env:TEMP ('bridge-npm-' + [guid]::NewGuid())
npm ci --cache $bridgeVerifyCache
npm run check
npm test
npm run licenses
node src/doctor.mjs --json
```

逐条检查退出码。源码依赖应实际安装在本机，不复用开发机目录或 junction。未安装 Codex 或 Claude 时，doctor 报告对应 CLI 缺失是预期结果。要验收真实 CLI 开窗，安装 Windows Terminal 和对应原生客户端；渠道可只来自 CC Switch，也可只来自运行中的本地 Magpie，无需同时安装两者。仅 Magpie 环境须按[整体发布验收](RELEASE-ACCEPTANCE.zh-CN.md#独立环境)核对发现、模型目录、真实响应及关闭后接续。

## 启动与连接

在可见 PowerShell 终端运行：

```powershell
node src/dashboard.mjs --project windows-install-check --root 'C:\Bridge 验收\data' --port 4319
```

1. 打开 `http://127.0.0.1:4319/`，确认首页和引用的静态资源正常加载，任务列表可读取。保存 HTTP 状态码、监听 PID 和启动时间。
2. 切换中文与英文，确认面板显示同一项目。新数据目录应没有开发机的任务或窗口记录。
3. 按 [CLI 与协议参考](CLI-REFERENCE.zh-CN.md)中的连接说明，把该源码的 MCP 入口接入验收客户端，显式使用同一个数据目录和 `windows-install-check` 项目。
4. 确认 MCP 初始化、工具列表及只读项目/任务查询成功。退出客户端，确认其自有 server 和命令包装进程已退出；不要把启动提示写到 MCP 的 stdout。

连接结果需记录客户端类型和版本。独立 MCP 测试客户端的成功只能证明协议入口；声称 Desktop 连接成功时，须由实际 Desktop 客户端完成连接和查询。

## 停止与重启

1. 在启动面板的原终端按 `Ctrl+C`，确认命令返回，4319 端口不再监听，自有面板进程退出。
2. 用相同命令和数据目录重启，确认首页、任务列表及静态资源再次可用。
3. 再按 `Ctrl+C` 结束。检查本次验收的自有进程及端口已释放；按 PID 强制停止的结果须单列，不能记为键盘停止通过。

如果测试了 CLI 开窗，关闭本次新建的 CLI 后确认其 runner 和原生客户端均退出。只操作已核实属于本次验收的进程，不按进程名批量结束。

## 验收记录

| 项目 | 必需证据 |
| --- | --- |
| 环境 | Windows 版本、虚拟机类型或新机器说明、依赖版本 |
| 源码 | 同一份源码的提交或压缩包 SHA-256 |
| 安装与检查 | 安装及相关检查的退出码、测试统计 |
| 面板 | 首次启动和重启的 HTTP 状态、资源核对、监听 PID |
| MCP | 客户端版本、初始化、工具列表与只读查询结果 |
| 停止 | 两次 Ctrl+C 后的退出及端口释放；自有辅助进程清理 |
| 真实 CLI（如执行） | 所选渠道与请求模型、同任务/尝试身份、结果与独立验收 |

记录状态、计数、退出码与哈希即可。不要附凭据、用户配置、原始模型流、工具参数或私人任务正文。缺少实测的项目保留待验证状态，写明缺少的证据，并按[发布验收](RELEASE-ACCEPTANCE.zh-CN.md)汇总。
