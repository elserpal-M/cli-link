# Claude 原生窗口本机联络合同

## 范围与授权

- 这是普通、已注册 Claude 原生窗口的逐窗口显式选择，不是 CLI Link 消息、agent 注册或 provider 可用性的证明。后台 task worker、Codex、Desktop 不加入。
- 唯一共享对象是该窗口私有 `CLAUDE_CONFIG_DIR` 下的 `sessions` 目录链接。配置、凭据、hooks、历史输入、CLI Link 身份和 `projects` 的现有机制不变。
- 目标复用现有 CC Switch `settings.json` 的 `claudeConfigDir` 解析，包括绝对路径、`~` 和 home-relative 路径；缺省行为与已有 Claude history 一致，不能硬编码目标为 `~/.claude`。
- 配置好的共享 `sessions` 必须已经是可读取的真实目录；本操作不创建、迁移、清空、删除或重定向共享目标。
- 缺少持久化 `nativeContact` 字段的旧记录不触发文件动作。已存在且确实指向当前配置目标的授权链接显示为 `legacy_link`，继续保留；普通配置、打开和 runner 不会隐式开关它。

## 公开投影

`GET /api/terminals`、`GET /api/snapshot`、`cli_link_list_terminals`（`projection=full`）和窗口操作回执中的每个窗口新增：

```json
{
  "nativeContact": {
    "state": "disabled",
    "enabled": false,
    "version": "64-character opaque sha256 or null",
    "canConfigure": true,
    "code": null
  }
}
```

- `state`：`disabled`（不存在或空真实目录）、`enabled`（已显式确认并且链接仍匹配）、`legacy_link`（旧记录的匹配链接）、`blocked`（目录/链接/路径冲突）、`unavailable`（不可读取或共享目标不可用）、`unconfirmed`（持久化操作未完成）、`unsupported`。
- `enabled`：只有实际匹配链接才为 `true`；安全确认未联络时为 `false`；不可判定、冲突或未确认操作为 `null`。不把已保存偏好当作成功的文件配置。
- `version` 是目录/配置/所有权快照的不透明版本，不含路径或目录条目；不可读取、不支持时为 `null`。共享目标身份、配置目标、窗口私有 home 或本地目录身份变化都会使旧版本失效。
- `canConfigure` 还要求观察结果为 `idle`/`exited`，并且会话未归档；`running`/`starting`/`unknown` 均为 `false`。`exited` 沿用观察结果按启动时间对 runner/CLI PID 复用的排除，缺少排除证据的存活 PID 仍为 `unknown`；WT launcher 的 PID 不作为 CLI 存活证据。能力为真不替代提交时再次核验。
- 公共字段严格限制为上述五项。不公开本地/共享路径、链接目标、目录文件名、文件内容、持久化操作明细或凭据。

## 新建窗口的分阶段选择

`POST /api/terminals` 新增可选布尔值 `deferOpen`，缺省为 `false`，旧调用和后台任务启动保持原样。

- `deferOpen: true` 只创建窗口记录，返回 `action: "created"` 和 `observation.state: "idle"`；不打开、重启或发原生消息，也不设置联络。之后即使已经联络或 `/open`，重放同一 create 仍返回 `created`；普通立即启动的 create 重放返回它自己的启动回执。
- 新窗口要选择联络时：创建 deferred 窗口 → 读取回执中的版本和身份 → 调用下述独立联络操作 → 用户原来请求启动时再调用既有 `/open`，使用最新窗口 revision。
- 现有窗口必须先由用户正常关闭，确认已退出，再改变联络。不能把联络操作捆绑进 live channel switch 或用恢复守护重启窗口。
- 新建/普通 `/configure` 未提交联络操作时绝不推导或覆盖已有链接。

## 独立本机操作

`POST /api/terminals/:terminalId/native-contact` 使用现有本地控制 token、同源校验、只读拒绝与 JSON 字段白名单。请求必须包含：

```json
{
  "project": "optional owning project",
  "requestId": "existing bounded request-id format",
  "expectedRevision": 7,
  "expectedNativeSessionId": null,
  "expectedRunId": null,
  "expectedNativeContactVersion": "opaque version copied from the latest window",
  "enabled": true
}
```

- 两个 identity 字段必须显式提供，值为当前 UUID 或 `null`；不能用遗漏表示任意会话。窗口 revision、session、run 和目录版本同时匹配才允许操作。
- 成功返回与其他 terminal control 相同的 envelope：`{ terminal, action, duplicate }`；`action` 为 `native_contact_enabled` 或 `native_contact_disabled`。首次成功 HTTP 202，同一成功请求重放 HTTP 200/`duplicate: true`。
- 仅显式 `enabled: true` 开通。只接受不存在或空真实本地 `sessions`；已匹配链接可显式确认/接管其管理记录而不重复建立链接。
- 开通遇到非空真实目录、文件、其他目标链接、悬空/未知链接、不可读、所有权越界、词法或真实路径包含关系，全部拒绝并保留现场，不静默迁移。
- 关闭仅移除提交时验证过、版本/目标/身份仍匹配的本窗口链接，使用单路径非递归 unlink；不跟随链接，不删除目标，不清空真实目录。已停用状态可显式确认而不执行删除。
- 操作持有已有跨项目 session lifecycle 锁与窗口项目锁；启动预留和会话操作不能同时改变这一窗口。文件动作前再次检查停止状态与路径快照。
- 文件动作前持久化 request intent，成功后才保存联络成功状态。已失败请求重放返回原错误，不重复文件动作；崩溃或结果落盘失败留下 `unconfirmed`，同一 request 只报告未知结果，不自动再操作。刷新并由用户用新 request/version 显式确认当前现场，可确认匹配链接或已停用状态，不能绕过冲突。
- 已用 requestId 对不同载荷返回 request conflict。联络操作不修改 task 的 claim、attempt、执行身份或预算。

## 错误与前端行为

既有错误继续使用 HTTP alias：`terminal_revision_conflict`、`terminal_request_conflict`、`terminal_running`、`terminal_not_found`、`invalid_terminal_request`。新增安全错误为 HTTP 409：

- `native_contact_unsupported`：仅普通 Claude 原生窗口可配置。
- `native_contact_identity_conflict`：当前 session/run 不匹配。
- `native_contact_version_conflict`：目录/配置/所有权快照已变。
- `native_contact_path_conflict`：私有 home 或共享目标越界/路径包含。
- `native_contact_directory_not_empty`：本地真实目录已有内容，不能迁移。
- `native_contact_link_conflict`：链接目标或已记录链接身份不匹配。
- `native_contact_unavailable`：目录/配置不可读取，或共享目标不是可用真实目录。
- `native_contact_operation_failed`：本机文件动作明确失败，没有保存成功。
- `native_contact_operation_unconfirmed`：动作或成功落盘未确认；保留现场，禁止相同 request 自动重做。

前端仅在 `canConfigure` 时提交，冲突后刷新而非篡改版本；未确认/失败不显示“已成功开通”。显示 `legacy_link` 时说明已有联络被保留，不能把缺少字段解释成关闭。不得在运行中自动重启或改变目录。

## 会话生命周期与验收边界

- 归档、恢复、删除单会话沿用现有 `projects` 中精确 transcript/sidecar 操作，不遍历或删除 home 下的 `sessions`，也不跟随其中的链接清理共享内容。
- 当前没有删除原生窗口 home 的控制接口。任何未来移除窗口必须先确认停止，并复用上述本窗口链接验证与非递归解除边界；不能递归删除带链接的 home 来实现“关闭联络”。
- 所有新增写路径仅在合成临时 fixture 验证，含 Windows 实际 junction、开关/重放、运行/身份/版本拒绝、目录/链接/不可读/路径冲突、旧授权链接保留、失败不记成功和会话操作不触及共享目标。
- “目录已共享”仅为本机目录配置证据。未重启真实窗口，未建立/切换真实 junction，未发真实原生消息；真实 Claude 原生 ListAgents、跨窗口可发现性与消息回执必须另行获授权后验收。
