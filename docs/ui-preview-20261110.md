# CLI Link 窗口界面预览

本预览直接运行 `web/index.html`、`web/dashboard.css`、`web/app.js` 和原有业务控制器。以窗口为主要入口，CC、Codex CLI、Codex Desktop 各自筛选窗口、搜索与历史；任务记录和设置按需打开。使用纸白、石墨两种主题，保留 CLI Link 名称和图标。

新建与接入按钮同排靠左，渠道可直接展开并用方向键、Enter 选择。Ctrl+K 聚焦搜索，Enter 搜索所选客户端的历史，Escape 清空搜索或关闭当前弹窗。时间和其下方操作共用右边缘。宽屏内容限制在 1600px 内；缩窄后列表重排，保留标题与操作字号。

## 启动与体验

在有现有项目依赖的源码目录运行，回执目录须已存在：

```powershell
$receipt = Join-Path $env:TEMP "cli-link-preview-$PID.json"
node scripts/serve-ui-candidate.mjs --demo $receipt
```

隔离工作树没有 `node_modules` 时，可在末尾传入已有 Lucide UMD 文件的绝对路径。读取回执中的 `url` 打开预览；`pid` 是该预览服务的进程。它只绑定 `127.0.0.1`，不启动正式服务。停止时先核对 PID 和命令行属于这个回执，再结束该预览进程。

预览数据都是虚构的；新建、目录选择、显示窗口、渠道切换、归档/还原及守护操作仅在当前页面内模拟。刷新页面会重置数据；侧栏的“本地演示”按钮也可重置。主题、语言等界面偏好由原有前端保存。

`--demo` 不导入后端服务模块，浏览器内拦截 `/api/`；即使拦截未运行，预览 HTTP 服务也会拒绝全部 API 请求和写请求。生产 `web/client.js` 没有改动。

## 字体与验证

字体栈为 `Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI, sans-serif`。Windows 注册表和 Edge 的实际字形记录确认：英文使用本机 Segoe UI Variable，中文使用 Microsoft YaHei UI；窗口标题为 15.5px、400 字重。常规文字约 15px、辅助文字约 13.5px。没有下载字体，也不声称与 Claude 或 Bear 使用同款字体。

视觉参考是委托指定的 Claude Projects / Artifacts 原图和 Bear 官方原图；参考排版与控件节奏，没有采用米色或绿色主题。

已用 Windows Edge 检查 1485×770、2048×1051、900×800、680×820 的真实页面，包括宽屏深色与窄窗口深色弹窗。1485×770 可显示至少六个完整窗口行，无横向页面溢出。浏览器检查覆盖创建表单、搜索范围、历史详情与归档还原、任务详情、设置、渠道键盘操作、批量整理和守护；相关回归覆盖原有身份、版本、待确认请求及筛选边界。

复现浏览器验证（依赖现有的 Playwright Core 和 Edge，不自动下载浏览器）：

```powershell
node scripts/verify-ui-preview.mjs <绝对回执路径> <绝对产物目录> <playwright-core/index.mjs绝对路径> <msedge.exe绝对路径>
```

回归文件：`test/ui-preview-boundary.test.mjs`、`test/dashboard-counts.test.mjs`、`test/quick-channel-ui.test.mjs`、`test/panel-order.test.mjs`、`test/panel-state.test.mjs`、`test/conversation-state.test.mjs`、`test/session-history-ui.test.mjs`、`test/manual-connection-ui.test.mjs`。

## 交付边界

本文记录 2026 年 11 月 10 日的本地预览。浏览器验证覆盖的是界面在模拟数据下的操作。实际开窗、接续任务和升级的验证范围见[发布验收说明](RELEASE-ACCEPTANCE.zh-CN.md)。
