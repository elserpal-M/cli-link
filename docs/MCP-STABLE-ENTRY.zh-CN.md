# MCP 固定入口

便携安装可提供固定的 `mcp/MCP.cmd`。它读取本安装的 `active.json`，先校验所选 Node，再用同一 release 的完整文件清单校验并启动 `app/src/server.mjs`。无需全局 Node，也不启动或停止面板。MCP 的标准输出只用于协议；启动失败在标准错误输出简短诊断并以非零状态退出，不暂停等待输入，也不自动选择其它 release。

每次建立新连接时选择一次版本。升级或回退后，下一次连接使用当时的指针；已有连接继续使用原版本。因此必须保留仍被窗口或 MCP 使用的 release 目录。

## 一次性安装

这些命令供安装维护者在核对候选后执行。开发、测试通过不代表已经修改了真实安装或客户端登记。

1. 按原更新流程安装包含 `scripts/install-mcp-entry.mjs` 的可信 release，并核对 ZIP、清单和 `.build.json`。包的顶层格式保持 bootstrap v1：新入口资产位于 release 内，旧更新器仍可校验和暂存。不要把 ZIP 覆盖到旧安装目录。
2. 读取目标安装的 `active.json`，用其 bundled Node 执行安装脚本。首次不带 `--install` 只校验并输出计划；确认路径后带该参数，原子创建四个文件组成的 `mcp` 目录。

```powershell
$installRoot = 'D:\Apps\CLI Link'
$active = Get-Content -LiteralPath (Join-Path $installRoot 'active.json') -Raw | ConvertFrom-Json
# releaseId 须为 20 位小写十六进制，并与可信交付记录一致。
if ($active.releaseId -cnotmatch '^[a-f0-9]{20}$') { throw 'Invalid release ID' }
$releaseRoot = Join-Path $installRoot ('releases/' + $active.releaseId)
$bundledNode = Join-Path $releaseRoot 'runtime/node.exe'
$installer = Join-Path $releaseRoot 'app/scripts/install-mcp-entry.mjs'
& $bundledNode $installer --install-root $installRoot
& $bundledNode $installer --install-root $installRoot --install
```

脚本不改 `active.json`、`config.json`、数据目录、原 Start/Stop 入口或客户端登记。重复运行相同版本返回 `unchanged`；已有 `mcp` 中任一文件不同、额外文件或目录链接都会拒绝覆盖。日常升级无需重装该入口。未来若需要更新 bootstrap 本身，由维护者保存并移开旧 `mcp` 后再执行上述安装，不在连接运行中覆盖这些文件。

## 客户端登记与迁移

Codex、CC Switch 和 Claude 对应的这条 MCP 登记都改为同一个固定入口。Windows 客户端需要可执行文件时，使用系统 `cmd.exe`，参数按顺序为 `/d`、`/c`、`call`、固定入口的完整路径；将路径作为一个参数传入。`call` 保留含空格和中文路径的命令边界。支持直接运行 `.cmd` 的客户端也可直接使用 `mcp/MCP.cmd`。无需指定版本目录作为工作目录。

```json
{
  "command": "C:\\Windows\\System32\\cmd.exe",
  "args": ["/d", "/c", "call", "D:\\Apps\\CLI Link\\mcp\\MCP.cmd"],
  "env": { "KELIVO_BRIDGE_ROOT": "D:\\Bridge Data" }
}
```

使用当前 Windows 的实际系统路径。CC Switch 的管理登记和它同步出的客户端登记都需保持一致；只替换 `cli_link` 这一项的 command/args，保留既有启动超时、工具权限、project/agent/terminal 等环境绑定。删除同数据根的重复旧连接前保留该条配置片段，不复制或覆盖其它服务器、模型渠道和密钥。完整 release 校验会增加启动时间；建议至少预留 60 秒，已有更长超时则保留。具体启动时间取决于包大小、磁盘和 Windows 扫描。

`KELIVO_BRIDGE_ROOT` 若设置，必须是绝对路径；否则使用 `config.json` 中的 `dataRoot`，相对路径以安装根为准。尚未生成 config 的新安装使用 `<install>/data`。损坏的配置会拒绝启动，不悄悄创建另一个数据根。项目和窗口身份环境变量原样保留，不用 config 的默认项目替换已有会话绑定。

先用固定入口完成 MCP 初始化、工具发现和原项目的只读查询，再在各客户端正常重连时加载新登记，记录客户端和实际 release。无需为入口安装停止现有 CLI 或共享面板。独立 MCP 客户端通过不能代替 Codex/Claude 原聊天的重连验收。

## 升级、回退和恢复

- 正常更新器改变 `active.json` 后，新连接使用新版；回退恢复旧指针后，新连接使用旧版。固定登记不变。
- 入口支持 bootstrap v1 的旧 release，只要其清单完整并包含 `app/src/server.mjs`。旧 release 无需带有本次安装脚本，回退时保留已安装的 `mcp` 目录即可。
- 损坏/缺失指针、非法 release ID、release 或内部目录链接、清单/文件不一致、缺失 Node 均拒绝启动。先按原便携恢复流程修复安装，不通过任选其它目录启动来掩盖问题。
- 若撤回客户端迁移，仅恢复保存的这条 MCP 配置并正常重连；保留对应旧 release。删除稳定入口不是恢复数据或回退版本的必要步骤。

Node 与应用文件的完整性由本机清单及指针校验，发行来源仍由可信 ZIP/交付记录保证。入口不提供签名信任，也不把已取得本安装写权限的攻击者排除在本机信任边界外。
