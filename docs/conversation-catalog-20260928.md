# 跨窗口 CLI 对话管理接口（2026-09-28）

基线68e1f7f。本阶段实现后端，真实面板的全局会话页尚未接入；UI4仍由原作者完成草稿。不能把草稿里的模拟操作说成正式数据已可管理。

## 发现与权限

目录合并所有已登记窗口的历史，以及当前用户的Codex CLI和Claude原生历史。按客户端、真实存储目录和会话ID去重，Claude共享历史关联全部已登记窗口；Codex的desktop/vscode来源不进入CLI目录。搜索标题、ID、项目、窗口和工作目录，不把对话正文装进目录。

返回明确total、nextOffset与sources/incomplete；查询先过滤后分页，未将有限最近切片称为全部。预览按不透明key重新定位原生记录、核版本，读取后再核版本，只返回可见用户/助手文字，排除思考和工具内容。请求不接受文件路径或任意home。

面板所属会话继续使用原有manageTerminalSession及其版本、revision、存活状态和其他登记窗口保护。外部会话仅可发现/搜索/预览：没有可靠结束证据，返回external_session_unverified、canManage=false，不伪造terminal record取得删除权。运行中或状态不明对象仍禁止变更；源不可读明确标为不完整。这些限制也适用于批量操作。

## HTTP 接口与 UI 接入

```text
GET /api/conversations?query=...&client=all|codex|claude&state=all|current|saved|archived
    &origin=all|panel|external&project=...&terminalId=...&offset=0&limit=50
GET /api/conversations/<key>?version=<encoded version>&before=<optional index>
POST /api/conversations
GET /api/conversations/operations/<requestId>
```

POST使用既有同源、JSON、X-Bridge-Token校验，只读服务拒绝。body为`{requestId,action,targets,confirmation}`；action为archive/restore/delete，删除确认值必须为DELETE_CONVERSATIONS。targets为用户已查看的1至50条目录行的target对象，含key/sessionId/version/project/terminalId/expectedRevision；不允许附加路径。

批次固定目标集合和顺序，不因搜索刷新扩展选区。各项沿用单会话接口，保留独立精确请求；同窗口后续项仅继承本批已确认写入造成的revision推进。每次发送前先持久保存原始调用；遇未确认响应停止后续项，重试同一body/requestId先恢复原调用。返回逐项completed/failed/pending/uncertain及整批completed/partial/failed/unconfirmed，不能把部分成功显示为全部成功。失败项需刷新后重新选择发起新批次；未确认项保持原请求重试。GET operations可在页面刷新后恢复回执，回执不保存正文。

UI4接入时替换数据适配层，复用其视觉与交互；目录来源/运行未知提示、分页、外部只读、失败/未确认及固定选择确认必须真实呈现。单项操作也是targets长度1的同一接口。真实UI宽窄屏、双语、深浅色、只读和失败矩阵尚待接入后验证。

## 验证

- session-catalog、session-history、claude-sessions、claude-history、terminals、dashboard六组 **148/148**，0失败/取消/跳过，26.566秒。
- 补充Claude目录身份跨归档/恢复保持不变、删除只影响所选原生会话的测试 **1/1**；之后没有功能代码变化。
- npm run check、npm run check:conversations通过。新增覆盖去重、Desktop排除、源边界、搜索分页、可见文字预览/版本冲突、同窗口批次、部分成功、丢失响应恢复、其他项目的未知运行副本、确认与HTTP权限。

全部使用隔离合成home和CLI命令替身，未删除真实会话、未调用真实渠道，尚无独立模型审查或真实全局UI验收。项目文件、渠道、模型、权限、恢复与工作项记录保持既有语义；未安装、重启、打包或发布。
