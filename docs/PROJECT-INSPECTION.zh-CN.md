# 检查便携安装的项目

在 PowerShell 中把 `$installRoot` 改成实际的便携安装根目录。命令使用 `active.json` 所指版本的程序和 Node。

```powershell
$installRoot = 'D:\Apps\CLI Link'
$active = Get-Content -LiteralPath (Join-Path $installRoot 'active.json') -Raw | ConvertFrom-Json
$release = Join-Path $installRoot "releases\$($active.releaseId)"
$node = Join-Path $release 'runtime\node.exe'
$projectCli = Join-Path $release 'app\scripts\cli-link-project.mjs'

& $node $projectCli inspect --install-root $installRoot
& $node $projectCli migrate --dry-run --install-root $installRoot --from old-project --to new-project
```

从源码目录也可直接运行。

```powershell
node scripts/cli-link-project.mjs inspect --install-root 'D:\Apps\CLI Link'
node scripts/cli-link-project.mjs migrate --dry-run --install-root 'D:\Apps\CLI Link' --from old-project --to new-project
```

`inspect` 列出默认项目、数据所在位置和各项目的存储目录。它会校验已登记的窗口及移除回执，不读取任务正文。`migrate --dry-run` 还会检查指定项目的数据和关联记录。输出限于项目、位置、计数和状态代码。若窗口中仍有整组删除的保留记录，当前版本会暂停改名检查，保留原始记录供核对。

单独存放的终端沿用原目录。检查只核对登记路径与窗口 ID 是否相符，不访问外置目录或读取会话。改名前须保留能识别该目录的程序版本。

Antigravity App 已发出压缩命令时，等它确认进度再检查。待执行的手动压缩、等待恢复和送达情况不明的消息也会阻止改名。已解除送达疑问的通知仍须逐条核对回执。

命令不启动 CLI Link，也不创建配置、目录或锁。缺少 `config.json` 时会直接退出，此时数据目录里仍可能有 MCP 写入的项目。两个命令都不支持实际改名或切换项目。

退出码 `0` 表示检查完成且没有发现阻塞项，`2` 表示 JSON 中有阻塞项，`1` 表示参数或读取错误。干跑只反映读取时的磁盘记录，无法确认运行中的进程已停止写入。
