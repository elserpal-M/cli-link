# MCP 固定入口验证记录

本次验证使用 Windows x64、Node v22.22.1，以及隔离的临时目录、npm 缓存和合成安装。

## 结果

- `npm run check:portable`、PowerShell 语法解析、`git diff --check` 通过。
- 既有 `portable-package`、`portable-update`、`portable-launcher`、`portable-process`、`mcp` 五个测试文件共 37 项通过。首轮 MCP 合约测试继承了执行窗口的身份环境而失败；隔离测试子进程的 `KELIVO_*` 后，该文件 4/4 通过，其余 33 项原通过结果保留。
- 新增 `test/mcp-bootstrap.test.mjs` 最终 7/7，通过 6 个场景与其父测试，0 失败、取消或跳过；260.416 秒。

新增测试使用真实 `src/server.mjs`、MCP SDK 和复制到合成 release 的 Node；只省略服务不会加载的 Lucide 图标文件。覆盖一次性安装的计划、执行、重复和冲突保护；无全局 Node 的中文/空格/`&` 路径；初始化、工具发现、会话身份和原项目只读查询；升级、回滚与既有连接继续服务；损坏指针、非法 release ID、损坏清单/运行时/服务、release 与内部目录 junction 的拒绝；数据绑定和损坏配置保护。成功输出由 MCP 客户端解析检查，失败输出断言 stdout 为空、进程非零退出。

Windows 包装器将选择器的 stdin 接到 `nul`，以保留客户端已发送的初始化消息；选择器只在私有输出管道返回已校验的指针。Node 启动前使用 .NET SHA-256，避免父 PowerShell 7 的模块路径影响 Windows PowerShell 的 `Get-FileHash` 自动加载。完整 release 校验后，服务在同一 Node 进程中运行。

## 交付边界

未构建公开发行 ZIP、执行真实安装或迁移、修改 Codex/CC Switch/Claude 登记、调用模型 API，亦未停止既有 CLI 或共享服务。测试成功证明代码与隔离 stdio 入口；最终发布包的构建、真实客户端重连和原聊天验收由主控完成。冷启动包括完整 release 校验，隔离夹具的握手场景约 23–31 秒；正式完整包需保留足够启动超时。

安装、三处登记迁移和回退步骤见 [MCP 固定入口](MCP-STABLE-ENTRY.zh-CN.md)。入口资产位于 versioned app 内，ZIP 顶层仍使用原 bootstrap v1 格式；维护者运行一次 `install-mcp-entry.mjs --install-root ... --install` 后，长期登记固定的 `mcp/MCP.cmd`。
