# 中转路由约定（后端 → 前端 / 主控）

合同版本 3，2026-10-28。分支 `cc/relay-routing-backend-20261027`，基线 d25f522。

版本 3 相对版本 2：前端字段和取值都没变。中转自己回的 502/504，`message` 结尾从 `（channel_diagnostics_transport_error）` 改成带错误码的 `（channel_diagnostics_transport_error: <code>）`（§1.2）；Desktop 会话守护只把带 `upstream_timeout` 这个结尾的 504 按断流算，别的 504 和 502 不放宽（§1.7）。

版本 2 相对版本 1（b7a1763）对前端有影响的变化，其余都是按实现补清楚的说明，取值没变：

- 新字段 `relay.replayCompatibilityVersion`（§2.2）。
- `failed` 新增 `active_config_write_failed`：数据库这次不用改，`config.toml` 没写成且读回还是原样，什么都没写（§2.7）。`partial` 里的同名值不变。
- `clients.desktop`、`manualCli` 的 `unknown` 也包括本渠道的中转设置读不了，不只是 `config.toml` 读不了（§2.4）。
- 非 200 新增 413（正文超过 4096 字节），保证没写（§2.7）。
- `partial` 之后先补完再在 CC Switch 里切渠道（§2.9 第 6 条），提示文字可以带上这一句。

| 部分 | 状态 |
| --- | --- |
| §1 中转连不上上游时的 502/504 | 已实现 |
| §2 渠道路由列表、恢复、重新接入 | 已实现；写路径只在测试夹具上跑过 |
| §3 诊断接口新增的拒绝 | 已实现 |
| §4~§6 | 只评估，本轮不实现 |

字段或取值要变时，先改本文，再通过 Bridge 通知前端和主控。前端以本文为准，不要从代码 diff 推断。

## 0. 总则

- 新接口、新字段都不含：中转令牌、含令牌的完整回环地址、渠道 key 或 Authorization、本地文件路径、原始异常文字、请求或响应内容。由后端投影保证，不靠前端截断或遮罩。
- 枚举都是闭合的，前端逐个翻译。遇到本文没有的值显示「未分类」，不要猜。
- 地址只给 origin，即 `scheme://host[:port]`：取 `URL.origin`，协议和主机小写，默认端口省略，IPv6 带方括号；不含路径、查询、用户名和密码。
- 旧的「查看接入配置」（`POST /api/channel-diagnostics/desktop/<serviceId>`，`action: "connection"`）仍返回含令牌的地址。本文的接口都不返回它；旧动作留不留由主控定。
- 单个诊断服务读取、CLI 诊断读取和 runner 的公开快照都不含 `storagePath`；`off`、`running`、`stopped`、存储失败及中转不可达的 `unavailable` 状态一致。文件位置只在内部使用。

## 1. 中转连不上上游（需求 2）

适用于 `startChannelDiagnostics` 起的所有本地中转：CLI 窗口诊断代理、Desktop 诊断服务，以及按 [Persistent provider routing](ag-response-replay-compatibility.md#persistent-provider-routing) 接入的 any/ag 兼容中转。

### 1.1 客户端看到什么

| 情况 | 客户端收到 | 记录 `records[].result` |
| --- | --- | --- |
| 响应头前连不上或网络出错 | 中转回 502 JSON（§1.2） | `transport_error: upstream_connection_failed`、`relay_status: 502`，没有 `http_status` |
| 响应头前超时 | 中转回 504 JSON | `transport_error: upstream_timeout`、`relay_status: 504`，没有 `http_status` |
| 收到响应头后出错或超时 | 连接被断开；不追加 JSON，不补完成事件，不重试 | `transport_error` 是 `upstream_interrupted` 或 `upstream_timeout`，`transport_phase: response`，有 `http_status`，没有 `relay_status` |
| 上游正常回了 4xx/5xx | 原样转发 | 只有 `http_status` |
| 客户端先断开 | — | `transport_error: client_disconnected` |

Codex 的报错形如 `unexpected status 504 Gateway Timeout: <message>, url: …`，界面只显示 `<message>`。504 的 `message` 例子：「中转等上游 https://agentrouter.org 超时：等待响应时，600 秒内没有收到数据（channel_diagnostics_transport_error: upstream_timeout）」。超时指这次请求的连接上持续 `timeoutMs`（默认 600 秒）没有任何收发；建连卡住时通常先由系统报错（§1.8）。

### 1.2 错误正文

```json
{ "error": {
  "type": "channel_diagnostics_transport_error",
  "code": "upstream_connection_failed",
  "reason": "reset",
  "phase": "tls",
  "node_code": "ECONNRESET",
  "upstream": "https://upstream.example",
  "message": "中转访问上游 https://upstream.example 失败：TLS 握手时连接被断开（channel_diagnostics_transport_error: upstream_connection_failed）"
} }
```

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `type` | 固定 `channel_diagnostics_transport_error` | 同样的字样也写在 `message` 结尾；可重试错误规则匹配的是 `message`（§1.7） |
| `code` | `upstream_connection_failed`（502）/ `upstream_timeout`（504） | 和 HTTP 状态一一对应 |
| `reason` | §1.3 | 为什么失败 |
| `phase` | §1.4 | 卡在哪一步 |
| `node_code` | §1.5 的白名单，或 `null` | 中转自己的 504 计时器固定 `null` |
| `upstream` | origin | 只有配置的上游，没有路径和令牌 |
| `message` | 中文一句话，固定以 `（channel_diagnostics_transport_error: <code>）` 结尾，`<code>` 和 `code` 字段相同 | 给 Codex 界面显示；Desktop 会话守护按这个结尾归类（§1.7）；前端不必解析 |

响应头：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`。客户端还在上传正文时，中转把剩余正文读完丢弃，不转给上游。

### 1.3 `reason`

| 值 | 含义 | 来源 |
| --- | --- | --- |
| `refused` | 连接被拒绝 | `ECONNREFUSED` |
| `dns_failed` | 域名解析失败 | `ENOTFOUND`、`EAI_AGAIN`、`EAI_FAIL`、`EAI_NODATA` |
| `unreachable` | 网络不可达 | `ENETUNREACH`、`EHOSTUNREACH`、`ENETDOWN`、`EHOSTDOWN`、`EADDRNOTAVAIL` |
| `timeout` | 超时 | 系统超时码，或中转自己的计时器 |
| `reset` | 连接被断开 | `ECONNRESET`、`EPIPE`、`ECONNABORTED`；响应中途没有错误码的中断也算 |
| `tls_failed` | 证书或加密协商失败 | `ERR_TLS_*`、`ERR_SSL_*`、`ERR_OSSL_*`、`EPROTO`、`CERT_*`、`UNABLE_TO_*`、`DEPTH_ZERO_*`、`SELF_SIGNED_*` |
| `unknown` | 未分类 | 其他情况 |

早期草稿里的 `other` 已改名为 `unknown`，`other` 不会出现。

### 1.4 `phase`

| 值 | 含义 | 分组 | 已发给上游 |
| --- | --- | --- | --- |
| `connect` | 建立 TCP 连接时 | 发出前 | 什么都没发 |
| `tls` | TLS 握手时 | 发出前 | 没发请求 |
| `awaiting_response` | 连接已建立，等响应头时 | 响应头前 | 请求可能已部分或全部送达 |
| `response` | 已收到响应头 | 响应已开始 | 上游已在回复 |

- 正文里通常只有前三种，客户端遇到 `response` 时看到的是断开。例外：兼容模式会先把上游的「无效推理」400 收进内存，再决定是否重试；如果在这段时间超时，客户端还没收到任何东西，会拿到 `phase: "response"` 的 504，记录里同时有 `http_status: 400`。
- 经 Clash TUN 时本地连接总是成功，节点挂了一般表现为 `tls` + `reset`。

### 1.5 `node_code`

白名单（不在其中一律 `null`，`reason` 照 §1.3 归类）：

- 网络：`ECONNREFUSED`、`ECONNRESET`、`ECONNABORTED`、`EPIPE`、`ETIMEDOUT`、`ERR_SOCKET_CONNECTION_TIMEOUT`、`ENOTFOUND`、`EAI_AGAIN`、`EAI_FAIL`、`EAI_NODATA`、`ENETUNREACH`、`EHOSTUNREACH`、`ENETDOWN`、`EHOSTDOWN`、`EADDRNOTAVAIL`
- TLS：`EPROTO`、`ERR_SSL_WRONG_VERSION_NUMBER`、`ERR_SSL_PACKET_LENGTH_TOO_LONG`、`ERR_TLS_CERT_ALTNAME_INVALID`、`ERR_TLS_HANDSHAKE_TIMEOUT`、`CERT_HAS_EXPIRED`、`CERT_NOT_YET_VALID`、`DEPTH_ZERO_SELF_SIGNED_CERT`、`SELF_SIGNED_CERT_IN_CHAIN`、`UNABLE_TO_VERIFY_LEAF_SIGNATURE`、`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`

### 1.6 记录字段（`records[].result`）

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `http_status` | 数字 | 只记上游真实回的状态。中转自己回的 502/504 不写这里；兼容模式重试前上游回过的 400 也会清掉，只看最后一次 |
| `relay_status` | `502` / `504` | 中转自己回了 §1.2 的 JSON 才有 |
| `transport_error` | 下表 | 出错才有 |
| `transport_reason` | §1.3 | 只跟 `upstream_*` 一起出现 |
| `transport_phase` | §1.4 | 同上 |
| `transport_node_code` | §1.5 | 同上，可以没有 |

`transport_error` 的取值（闭合）：

| 值 | 含义 |
| --- | --- |
| `upstream_connection_failed` | 中转连不上上游，或响应头前网络出错 |
| `upstream_timeout` | 中转等上游超时；看 `transport_phase` 区分响应头前后 |
| `upstream_interrupted` | 已收到响应头，上游中途断开 |
| `client_disconnected` | 客户端先断开或取消 |
| `window_closed` | 所属窗口或诊断服务关闭，中转主动结束 |

和需求里的四类对应：超时 = `upstream_timeout`；上游状态 = `http_status`；客户端取消 = `client_disconnected` 或 `window_closed`；未分类 = `transport_reason: unknown` 或本表以外的值。

判断谁的问题：

- 有 `relay_status`：客户端收到的是中转自己的错误，上游的内容一点都没转出去。只有 §1.4 说的「缓冲 400 时超时」会同时有 `http_status`。
- 有 `transport_error`、有 `http_status`、没有 `relay_status`：上游开始回了，之后出问题。
- 只有 `http_status`：上游原样回的错误，不是中转故障。

兼容模式重试过的请求，`records[].request.replay_fallback_attempts` 大于 0。旧记录没有 `relay_status`、`transport_reason` 这些字段，不要从别的字段反推。

### 1.7 和以前比，以及会话守护怎么归类

| 情况 | 以前 | 现在 |
| --- | --- | --- |
| 响应头前连不上 | 502，正文只有 `type` | 502，正文见 §1.2 |
| 响应头前超时 | 直接断开 | 504，正文见 §1.2 |
| 收到响应头后出错 | 断开 | 不变 |

| 客户端收到 | Desktop 会话守护 | Bridge CLI 恢复 |
| --- | --- | --- |
| 中转 504，`message` 带 `（channel_diagnostics_transport_error: upstream_timeout）` | `stream_disconnected`，和以前断开时一样自动继续 | 看 Codex 给的结构化错误，见下文 |
| 中转 502，`message` 带 `（channel_diagnostics_transport_error: upstream_connection_failed）` | 默认 `other`，不自动继续；可重试错误里加了 `channel_diagnostics_transport_error` 时为 `custom_retry` | 看 Codex 给的结构化错误，见下文 |
| 别的 504：上游自己回的、只带类型字样的、带别的错误码的 | 默认 `other`，和以前一样 | 不变 |
| 收到响应头后断开 | 按断流，不变 | 不变 |

Desktop 这样归类是维持原来的超时守护，没有新加自动重试：以前中转超时直接断开，会话守护按断流自动继续；现在中转回 504 说明原因，分类器只把 `message` 里带中转超时标记的 504 仍按断流算，结果和以前一样。502、上游自己的 504、只带类型字样或带别的错误码的 504 都还是默认 `other`，没有放宽成所有 504/502 都自动继续。这个标记只有中转自己写；上游如果也是一个超时的 Bridge 中转、把它的 504 原样传回来，正文里有同样的标记，也按断流算，含义一致。Codex 的报错里如果没有中转的 `message`，标记匹配不上，按 `other` 算，只会少自动继续，不会多。

Bridge CLI 恢复不看这个标记，只看 Codex 给的结构化错误（`src/codex-recovery.mjs`），这一轮没改。中转 502/504 在那里算不算暂时性错误、等多久再继续，取决于 Codex 报成哪种结构化错误，没有核实（§7）。超时这一种以前是断开、没有状态码，现在带 504，CLI 的归类和等待时间可能跟着变。

### 1.8 已知限制

- 令牌仍在 Codex 报错的 `url:` 部分。那段是 Codex 自己拼的，中转改不了；界面不显示，但日志和复制出来的完整报错里有。迁到请求头的评估见 §5。
- 中转没有单独的建连超时。建连卡住时等系统报错，10-26 观察到最长约 35 秒；10-27 10:47~10:48Z 有 15 次约 5 秒就失败。
- 10-27 09:43Z 端口 53175 出现过一次 408，来源未查明。当时那个中转只记录选中的对话，有 109076 次转发没有记录，所以「没有记录」不等于「没经过中转」。
- Desktop 和 CLI 对 502 的默认处理不一致，见 §1.7。

## 2. 渠道路由：列表、恢复、重新接入（需求 1）

### 2.1 读列表 `GET /api/channel-routes`

全局接口，不带 project；只读面板也能读。

```json
{ "readOnly": false, "catalog": "available", "activeConfig": "available", "channels": [ … ] }
```

- `catalog`：`available` / `missing`（没有 CC Switch 数据库）/ `unavailable`（读不了）。不是 `available` 时 `channels` 为空。
- `activeConfig`：`~/.codex/config.toml` 的状态，`available` / `missing` / `unavailable`（读不了、不是文件、超过 1 MiB 或解析失败）。
- id 为空、超过 200 字或含控制字符的渠道不列出，也不能写。
- 每个有中转设置的渠道都会实时探测一次中转（单个最多约 1 秒，并行），中转不响应时这个请求会慢一些。
- 列表本身读不了：503，`errorCode: "channel_routes_unavailable"`。

### 2.2 每个渠道

```json
{ "id": "primary", "name": "Primary", "kind": "source", "sourceId": null, "isCurrent": true,
  "route": "relay", "routeDetail": null, "upstream": "https://agentrouter.org",
  "endpoints": { "total": 1, "relay": 1 },
  "clients": { "desktop": "relay", "manualCli": "relay", "bridgeCli": "relay" },
  "relay": { "serviceId": "…", "revision": 4, "state": "running", "replayCompatibility": true, "replayCompatibilityVersion": 1,
             "compatibilityClose": { "allowed": false, "reason": "route_in_use", "references": { "catalog": 1, "activeConfig": true } } },
  "restore": { "allowed": true, "reason": null, "writes": ["catalog", "activeConfig"], "kept": ["supports_websockets"] },
  "reconnect": { "allowed": false, "reason": "already_routed", "writes": [], "kept": [] },
  "routeRevision": "3f0c…（32 位十六进制）" }
```

| 字段 | 说明 |
| --- | --- |
| `id` | CC Switch 渠道 id，写接口用它 |
| `name` | 显示名，已去掉控制字符，最长 120 字 |
| `kind` | `source` 用户渠道；`diagnostic_copy` 诊断复制出来的渠道，id 以 `cli-link-diagnostics-` 开头 |
| `sourceId` | 诊断副本对应的用户渠道 id；`source` 为 `null` |
| `isCurrent` | 是不是 CC Switch 当前 Codex 渠道；只有当前渠道会写到 `config.toml` |
| `route`、`routeDetail` | 按 CC Switch 里这个渠道的 `base_url` 判断，见 §2.3 |
| `upstream` | 原地址的 origin，来自中转设置；没有中转设置、设置读不了时为 `null` |
| `endpoints` | CC Switch 里这个渠道的备选地址条数；`relay` 是其中带本渠道中转令牌的条数，不看端口 |
| `clients` | 各类客户端现在实际走哪里，见 §2.4 |
| `relay` | 本渠道的中转设置；从没开过诊断或兼容、设置文件读不了、诊断副本时为 `null` |
| `relay.revision` | 诊断设置版本，关兼容时作 `expectedRevision`（§2.10） |
| `relay.state` | `running` / `stopped` / `unavailable`（进程不响应）/ `off`（从没启动过） |
| `relay.replayCompatibilityVersion` | `1` 中转支持兼容模式；`0` 没启动过或是旧版中转。兼容开着时遇到 `0` 且中转在运行，重新接入会回 `relay_restart_required` |
| `relay.compatibilityClose` | 现在能不能关兼容。`reason` 按顺序取第一个成立的：`compatibility_off`、`route_unverified`、`route_in_use`、`read_only`。`references.catalog` 是 `settings_config` 全文或备选地址含本中转令牌的渠道条数（诊断副本只在被选为当前渠道时算）；`references.activeConfig` 是整份 `config.toml` 文字里有没有这个令牌，不只看选中的 provider |
| `restore`、`reconnect` | 能不能做；不能时 `reason` 见 §2.5；`writes` 是会写的位置（`catalog` = CC Switch 数据库，`activeConfig` = `config.toml`）；`kept` 是原值不明、保持现状的字段。只读面板上，本来能做的显示 `read_only`，本来就不能做的仍显示原因 |
| `routeRevision` | 本渠道路由版本，不透明。CC Switch 这一行（含是否当前、备选地址）、它当前时 `config.toml` 选中 provider 的地址和 WebSocket 设置、中转设置（令牌、原地址、兼容开关）、中转端口、恢复用的原值，任何一个变了都会变。中转在不在运行不算 |

### 2.3 `route` 和 `routeDetail`

中转地址指 `http://127.0.0.1:<端口>/<64 位令牌>/v1`（主机也可以是 `localhost`、`[::1]`），结尾斜杠不计。按 `base_url` 判断：

| `route` | 条件 | `routeDetail` |
| --- | --- | --- |
| `relay` | 令牌属于本渠道的中转；诊断副本属于源渠道的中转 | `null`；端口和中转当前端口不同、或中转端口未知时 `port_mismatch`；诊断副本端口对得上时为 `copy_relay` |
| `direct` | 等于中转设置记录的原地址（按规范化 URL 比，结尾斜杠不计） | `null`；还有备选地址带本中转令牌时 `endpoint_leftover` |
| `none` | 没有中转设置，也不是中转地址 | `null`；本机地址（如抓包、CPA）时 `local_proxy`；没有自定义地址时 `no_base_url` |
| `unknown` | 判断不了 | `foreign_relay` 令牌属于别的渠道的中转；`orphan_relay` 是中转地址但找不到对应设置；`upstream_changed` 有中转设置，但地址既不是原地址也不是中转；`unrecognized` `settings_config` 不是 JSON 对象、TOML 解析不了、`base_url` 不是 http(s) 地址，或本渠道的中转设置文件读不了 |

诊断副本的 `relay` 为 `null`，`upstream` 取源渠道的；源渠道的中转状态看 `sourceId` 对应的那一项。

本渠道的中转设置文件存在但读不了时：`route: "unknown"`、`routeDetail: "unrecognized"`，`upstream`、`relay` 为 `null`，恢复和重新接入都是 `original_unknown`，`clients.bridgeCli` 为 `unavailable`，是当前渠道时 `desktop`、`manualCli` 为 `unknown`。这时的写请求不记 `requestId`。设置文件修好后，恢复用的原值仍在。

### 2.4 `clients`

| 字段 | 看哪里 | 取值 |
| --- | --- | --- |
| `desktop`、`manualCli` | `~/.codex/config.toml` 选中 provider（照顾 `profile`）的 `base_url`。两者读同一份文件，取值相同 | `relay` 本渠道中转，端口也是当前端口；`direct` 原地址（有中转设置时是记录的原地址，没有时是 CC Switch 里这个渠道的地址）；`other` 别的地址（如旧端口、别的中转），或 `config.toml` 不存在、没选 provider；`not_selected` 不是当前渠道；`unknown` `config.toml` 读不了或解析失败，或本渠道的中转设置读不了 |
| `bridgeCli` | Bridge 启动 Codex CLI 时用的地址 | `relay` 兼容开着，且 CC Switch 地址逐字等于原地址或当前中转地址；兼容关着或诊断副本时，CC Switch 地址本身是本渠道中转也算 `relay`；`direct` 兼容关着，用 CC Switch 地址直连；`unavailable` 这个渠道 Bridge CLI 用不了（缺 key、不是 responses 协议、中转设置读不了），或兼容开着但 CC Switch 地址两者都不是（Bridge CLI 会拒绝启动） |

每个 CLI 窗口自己的诊断代理不在这里，它跟着窗口走。

### 2.5 不能做的原因（`reason`，闭合）

| 值 | 用于 | 含义 |
| --- | --- | --- |
| `read_only` | 恢复、重新接入、关兼容 | 面板只读。只在本来能做时显示 |
| `catalog_unavailable` | 只在写结果里 | CC Switch 数据库不存在或读不到。这时列表为空，所以列表里不会出现 |
| `diagnostic_copy` | 恢复、重新接入 | 诊断副本不能单独操作，在 CC Switch 里删掉即可 |
| `relay_not_configured` | 恢复、重新接入 | 这个渠道没有中转设置 |
| `channel_unsupported` | 重新接入 | 渠道没有自定义地址（`base_url`），没法接入 |
| `config_unsupported` | 恢复、重新接入 | 这一行或 `config.toml` 的写法没法只改相关字段（点分键、内联表、重复段、多行字符串等），或 `config.toml` 读不了、不是 UTF-8。恢复时 `config.toml` 读不了、而它可能含本中转令牌，也是这个 |
| `not_routed` | 恢复 | 没有任何位置指向本中转，无需恢复 |
| `original_unknown` | 恢复、重新接入 | 原地址不明，不凭空还原：`foreign_relay`、`orphan_relay`，记录的原地址本身是中转地址或不是 http(s) 地址，或本渠道的中转设置文件读不了 |
| `route_unknown` | 重新接入 | 有位置的值既不是原地址也不是当前中转地址（如 `port_mismatch`、带旧端口的备选地址、别的中转、手改过的 `config.toml`），不覆盖 |
| `already_routed` | 重新接入 | 所有位置都已经指向当前中转 |
| `compatibility_off` | 重新接入、关兼容 | 兼容开关是关的。先在诊断里打开兼容，再重新接入 |
| `upstream_changed` | 重新接入 | 设置中转后渠道地址改过，中转还指着旧地址，接入会把请求发错地方 |
| `route_in_use` | 关兼容 | 还有渠道或 `config.toml` 指向本中转 |
| `route_unverified` | 关兼容 | 读不了数据库或 `config.toml`，确认不了有没有引用 |

`port_mismatch` 和带旧端口的 `endpoint_leftover`：先恢复（恢复按令牌认，不看端口），再重新接入。

### 2.6 写接口 `POST /api/channel-routes`

走现有 `controlRequest`：带 `X-Bridge-Token`、同源、`content-type: application/json`。只读面板回 403。

```json
{ "channelId": "primary", "intent": "restore", "expectedRouteRevision": "3f0c…", "requestId": "route-…" }
```

- `channelId`：§2.2 的 `id`。
- `intent`：`restore`（恢复原地址）/ `reconnect`（重新接入中转）。
- `expectedRouteRevision`：列表里的 `routeRevision`。
- `requestId`：`/^[a-z0-9][a-z0-9._-]{0,95}$/i`，每次新操作新生成。
- 不认识的键、缺键、格式不对：400 `invalid_route_request`。正文超过 4096 字节：413。

恢复做的事：

- 数据库：`base_url` 和带本中转令牌的备选地址（不看端口）改回原地址；原地址已经在备选列表里时，那条中转备选地址直接删掉，不改成重复的一条。`supports_websockets` 只在现在是 `false` 时处理：有重新接入时记下的原值就还原（原来没有这一行就删掉），没有就保持现状并列入 `kept`。
- `config.toml`：只有这个渠道是当前渠道、而且选中 provider 正指向本中转时，才改这个 provider 的 `base_url`，`supports_websockets` 同上。`config.toml` 读不了、又可能含本中转令牌时整体拒绝（`config_unsupported`）；读得了但不含令牌就只改数据库。
- 此前受验的四个手工接入渠道没有原值记录，恢复后 `supports_websockets` 仍是 `false`（`kept`）。只是不走 WebSocket，普通 HTTP 流式照常可用。

重新接入：要求有中转设置、兼容开着、各位置的值都是原地址或当前中转地址。中转没在运行就先启动；启动后仍不知道这个令牌对应的端口，回 `failed` / `relay_start_failed`，什么都不写。数据库 `base_url` 改成中转地址，`supports_websockets = false`；备选地址里还没有指向当前中转的，就把第一条等于原地址的改过去；有备选地址带着旧端口的本中转令牌时回 `route_unknown`，先恢复。是当前渠道时 `config.toml` 同样改。每个字段第一次改之前把原值和「这个字段原来有没有」记下来，供以后恢复；再次接入不覆盖已有记录，`config.toml` 换了 provider 时按新 provider 重记。

完整接入 = 在诊断里打开兼容（会建中转设置），再重新接入。

### 2.7 结果

业务结果一律 HTTP 200（`request()` 遇到非 2xx 只保留 `errorCode`，带不出写到哪一步）：

```json
{ "outcome": "partial", "reason": "active_config_write_failed", "duplicate": false,
  "intent": "restore", "channelId": "primary",
  "written": { "catalog": "written", "activeConfig": "failed" },
  "kept": ["supports_websockets"], "backupId": "20261028T201500Z-1a2b3c",
  "channel": { …§2.2，写完后重新读取，读不了为 null… } }
```

| `outcome` | 含义 | `reason` |
| --- | --- | --- |
| `completed` | 全部写完并读回确认 | `null` |
| `conflict` | `expectedRouteRevision` 过期、渠道已不在，或写入时发现被别人改过（数据库事务里核对不上；数据库这次不用改、`config.toml` 在这期间被改过）；数据库和 `config.toml` 都没写，备份可能已做 | `revision_conflict` |
| `rejected` | 现在不能做；什么都没写 | §2.5 里用于恢复、重新接入的值（`read_only` 除外，只读面板直接 403），或 `request_conflict`（同一个 `requestId` 内容不同） |
| `failed` | 失败，确认什么都没写 | `lock_busy` 同一渠道有别的操作在进行；`backup_failed` 写前备份或保存原值失败；`relay_start_failed` 中转启动失败，或启动后仍不知道端口；`relay_restart_required` 中转版本旧，要先重启；`catalog_busy` 数据库被占用；`catalog_write_failed` 数据库写入失败已回滚；`active_config_write_failed` 数据库这次不用改，`config.toml` 没写成且读回还是原样 |
| `partial` | 部分写了，或写没写确认不了 | `active_config_write_failed` 数据库已写、`config.toml` 没写成（读回还是原样）；`active_config_changed` 数据库已写，`config.toml` 在这期间被别人改过所以没动；`unconfirmed` 有一边写后读不回来，或读回既不是原值也不是目标值 |

`written.catalog` / `written.activeConfig`：

| 值 | 含义 |
| --- | --- |
| `written` | 写了并读回确认 |
| `unchanged` | 这一边这次不用改，没写 |
| `skipped` | 只用于 `activeConfig`：不是当前渠道，或 `config.toml` 不存在、读不了，不碰它 |
| `not_attempted` | 前面出错、被拒绝或有冲突，没走到这一步；`config.toml` 在写入期间被改过（`active_config_changed`）时也是这个 |
| `failed` | 写了但没成功，读回确认还是原值 |
| `unconfirmed` | 写了，读不回来或读回对不上，不知道成没成 |

- `conflict` 时两边都是 `not_attempted`；只有数据库这次不用改时，`catalog` 为 `unchanged`。
- `backupId`：做过写前备份才有，否则 `null`。`kept` 走到备份之后才填，之前为 `[]`。
- `channel`：写完后重新读取的 §2.2 列表项，读不了或渠道不在了为 `null`。

非 200：400 `invalid_route_request`（含正文不是合法 JSON）；403 只读或令牌失效（沿用 `controlRequest` 的处理）；413 正文超过 4096 字节；415 不是 JSON。这四种保证没写。503 `channel_routes_unavailable` 表示意外错误、结果未确认：重新读列表，看 `routeRevision` 变没变。

### 2.8 重试和 `requestId`

- 同一个 `requestId` + 同样内容重发是安全的：有记录就返回原结果（`duplicate: true`）；没记录就重新执行，但会先比对 `expectedRouteRevision`，已经写过的话版本已变，回 `conflict`，不会写第二次。适用于 503、网络错误、`lock_busy`。
- 同一个 `requestId` 内容不同（`channelId`、`intent`、`expectedRouteRevision` 任一不同）：`rejected` / `request_conflict`。
- 不记录、重发会重新判断的结果：`lock_busy`、`request_conflict`、`diagnostic_copy`，以及中转设置文件读不了时的所有结果。
- `partial` 之后：不要用原 `requestId` 重发（只会拿回同一个结果）。先重读列表，用新的 `routeRevision` 和新的 `requestId` 再做一次；已经是目标值的那边显示 `unchanged`，只补剩下的。
- 每个渠道保留最近 20 个 `requestId` 的结果。

### 2.9 写入顺序和备份

1. 同一渠道的恢复、重新接入、诊断设置修改共用一把锁，依次执行；最多等 5 秒，等不到回 `lock_busy`。
2. 锁内重读数据库和 `config.toml`，算出 `routeRevision` 和期望值比对；两边的修改先全部算好，每处改法都要解析比对、确认只差这两项，任何一处没法只改相关字段就整体拒绝，什么都不写。
3. 写前先验证路由私有目录和既有 route-state，再备份：数据库以只读连接生成 SQLite 一致性副本（`VACUUM INTO`），要写 `config.toml` 时再按字节复制它，放在 Bridge 数据根 `.runtime/channel-routes/backups/<backupId>/`。目录和空目标文件必须在任何敏感字节写入前建立并验证私有访问权限。备份里有和原文件一样的 key，接口只给 `backupId`，不给路径；权限建立或验证失败返回 `backup_failed`，不写数据库或 `config.toml`。
4. 数据库：`providers` 和 `provider_endpoints` 在一个事务里改；事务里再核对一次这一行的 `settings_config`、是否当前和全部备选地址，不对就整体回滚，结果为 `conflict`。
5. `config.toml`：写前再按字节读一次，必须和第 2 步读到的一样；只改所属 provider 的 `base_url`、`supports_websockets`，原子替换。注释、顺序、其他 provider、换行风格、BOM 不动，写后按字节读回。
6. 两边读回确认，按 §2.7 分类。不做补偿回滚，中间状态都能用：数据库直连而 `config.toml` 还指中转时，中转照常转发；反过来就是普通直连。但之前观察到 CC Switch 切走当前渠道时，会先把 `config.toml` 里的地址写回这个渠道的数据库行（没读过它的源码），所以 `partial` 之后要先按 §2.8 补完，再在 CC Switch 里切渠道，否则数据库这一行会被改成 `config.toml` 里的地址。

重新接入时记的原值存在 Bridge 数据根 `.runtime/channel-routes/<serviceId>.json`（和最近 20 个 `requestId` 的结果放在一起），只用于本渠道、同一个令牌下的恢复；令牌变了（中转设置重建）旧记录就不再用，恢复成功后清掉。原始 URL 可能含路径、查询和凭据，所以 route-state 与备份采用相同私有存储。恢复和重新接入都必须在真实配置写入前成功保存 route-state；没有记录的不猜。

私有存储仅限 `.runtime/channel-routes/`，不修改共享数据根或已有 `.runtime/` 的权限：

- POSIX：目录 0700、文件 0600，读回核对权限和当前 UID；使用独占创建，文件读取核对普通文件、单一硬链接和打开句柄的 inode，支持的平台使用 `O_NOFOLLOW`。
- Windows：使用系统 Windows PowerShell 5.1 的 `DirectorySecurity` 在创建目录时设置当前用户所有者和受保护 DACL，唯一当前用户 SID 的 `FullControl` 规则（目录向子目录/文件传播）。新文件先独占建立为空，再设置并读回当前用户所有者、受保护 DACL 和唯一用户规则，验证成功后才向已打开句柄写入；不把 `chmod` 或 `mode` 当作 Windows ACL。
- 既有目录或文件只验证，不自动重设权限；遇到不私有的 ACL/mode、重解析点/符号链接、硬链接、未知格式/身份的 state 等，保留现场并拒绝写入。GET 将不可用 state 当作没有可信原值，不返回路径或私有异常。
- state 使用同一私有目录中的独占临时文件，权限验证后写入，提交前复验临时文件的权限、链接和句柄身份，再核对既有 state 身份和字节未变。`rename` 原子替换是最终提交边界，成功后不再执行可能把已提交结果误报为普通保存失败的验权；提交前失败保留旧文件及私有临时现场，不删除不属于本动作的内容。
- 成功备份最后生成私有 `complete.json` 标记。仅保留最近 10 份带有效标记、目录和所有文件均验证私有、文件集合精确匹配的备份；不递归删除，仅删除核对过的文件再删除空目录。未标记旧备份、失败现场、意外额外文件、链接和未知内容保留，可能使总目录数超过 10。
- 这是当前用户的本地自主访问控制，不声称隔离同一用户、管理员或能接管权限的主体；数据根及其祖先路径绑定仍需可信，不声称抵抗具有祖先目录修改能力的并发恶意路径替换。无法验证的平台/文件系统失败关闭。

### 2.10 关兼容分两步

1. 恢复：Desktop、手动 CLI 改为直连，不再经中转（区域报错不再清理）。中间状态：`route: "direct"`、`relay.replayCompatibility: true`、`clients.bridgeCli: "relay"`。
2. `relay.compatibilityClose.allowed` 为 `true` 后，调现有的 `POST /api/channel-diagnostics/desktop`：`{ "channelId": …, "threadIds": [], "enabled": false, "replayCompatibility": false, "expectedRevision": relay.revision, "requestId": … }`。

关兼容后：中转不再清理区域报错，Bridge CLI 改为直连，电脑重启后不再自动拉起中转；还有地方指向它就会连不上，所以后端会拒绝（§3）。确认框需要说明这几点。

再次开启时，前端对已有 `relay` 且 `replayCompatibility: false` 的源渠道提供“开启兼容处理”确认，调用同一诊断接口，设置 `threadIds: []`、`enabled: false`、`replayCompatibility: true` 和当前 `relay.revision`。它只保存兼容设置并恢复服务，不隐含调用路由写入。响应 `serviceError` 非空时明确显示服务未就绪；要改 Desktop / 手动 CLI 地址，必须在刷新后另行确认“重新接入本地代理”。未知投递重试复用同一个完整请求与 `requestId`。

### 2.11 范围和限制

- 只改 CC Switch 数据库和默认位置的 `~/.codex/config.toml`。不碰 Clash、release，不重启 Codex 或 CC Switch。
- 看不到 `CODEX_HOME`、命令行 `-c` 覆盖和 `--profile` 指定的配置。`config.toml` 里写的 `profile` 会照顾到。
- 未验证：CC Switch 开着时外部改了数据库，它会不会在下次切换时用内存里的旧值覆盖；已经打开的 Desktop 会话什么时候改用新地址，可能要新开会话。
- 观察到、没读源码确认：CC Switch 切走当前渠道前，会把 `config.toml` 里的地址写回这个渠道的数据库行。两边不一致（`partial`）时切渠道，数据库这一行会变成 `config.toml` 里的地址，见 §2.9 第 6 条。
- `config.toml` 选中的是没有 `[model_providers.<名字>]` 段的 provider（如内置 provider）时，渠道本身有自定义地址的话 `clients.desktop` 为 `other`，重新接入回 `route_unknown`。Bridge 不替用户新建 provider 段。
- 写路径只在测试夹具和临时副本上验证，没有对真实数据跑过。

## 3. 诊断接口新增的拒绝

`POST /api/channel-diagnostics/desktop`（configure）新增三个 409，和 §2 共用同一把锁：

| `errorCode` | 什么时候 |
| --- | --- |
| `diagnostics_route_in_use` | 要把兼容从开改成关，但还有引用：任何用户渠道（包括列表里不显示的）的 `settings_config` 全文或备选地址含本中转令牌、当前选中的诊断副本含本中转令牌、`config.toml` 全文含本中转令牌。只认令牌，不看端口 |
| `diagnostics_route_unverified` | 同上，但数据库或 `config.toml` 存在却读不了（不是文件、打不开、表结构不对、`config.toml` 超过 1 MiB），确认不了。`config.toml` 解析失败但文字读得到时照样按全文检查，不算读不了；两个文件都不存在算没有引用 |
| `diagnostics_upstream_is_relay` | 第一次开诊断或兼容（要建中转设置）时，渠道地址本身就是中转地址。拒绝，免得把中转记成原地址 |

已经记录过的 `requestId` 重发不重新检查，直接返回原结果。前端按 `errorCode` 显示原因；引用条数看 §2.2 的 `relay.compatibilityClose.references`。没有被选中的诊断副本不算引用：它们本来就要先启动诊断服务才能用。

## 4. 未发出请求的重试（需求 3，只评估，本轮不启用）

结论：只有「请求还没发出」的失败（`connect`、`tls`），在新建连接、正文已缓存时，重试一次不会造成重复提交。其他阶段都不能自动重试。

| 失败 | 上游可能收到 | 能否重试 |
| --- | --- | --- |
| `connect`（拒绝、域名、不可达、系统超时） | 什么都没有 | 可以 |
| `tls`（握手被断开、证书错误） | 只有握手，没有请求。Node 在 `secureConnect` 之前不发请求字节 | 可以；证书错误重试也没用，只对 `reset` 有意义 |
| `awaiting_response`，新建连接 | 请求可能已全部送达，上游可能已开始执行 | 不行 |
| `awaiting_response`，复用的长连接 | 可能是旧连接已失效、请求根本没到，也可能是上游收完才断；中转分不清 | 不行 |
| 响应头前超时 | 请求已送达 | 不行 |
| `response` | 上游已在回复 | 绝对不行 |

还要满足：

- 只有兼容模式把正文读进内存，才能重发；其他情况边收边转，正文已经交出去了。
- 和现有「无效推理 400」重试共用次数：一个请求最多多发一次。
- Bridge CLI 把 Codex 的 `request_max_retries`、`stream_max_retries` 设为 0，重试交给 Bridge 恢复；Desktop 的 Codex 自己会重试 5xx，次数没核实，叠加会拉长等待。

切节点时，已建立的连接通常直接被关，落在 `awaiting_response` 或 `response`，不能重试；能救的是切换那一两秒里新建连接失败的请求。

以后要启用，建议：开关默认关；只对 `connect`、`tls` 阶段的 `refused` / `reset` / `unreachable` / `dns_failed`，并且是新建连接；正文已缓存；客户端还连着；等 1 秒；剩余时间从原超时扣；记录里加 `transport_retry`。

合成证据 `test/relay-retry-evidence.test.mjs`：用假上游数它实际收到、处理了几个请求，四种都已跑通。中转现在不做任何重试，测试里上游收到的连接数、请求数都和下表一致，没有第二次。

| 断开时机 | 记录的 phase / reason | 上游处理的请求数 |
| --- | --- | --- |
| 端口拒绝连接 | `connect` / `refused` | 0 |
| 收到 TLS ClientHello 就断开 | `tls` / `reset` | 0（上游只收到一条连接的握手字节，没有明文请求） |
| 读完整个请求再断开 | `awaiting_response` / `reset` | 1（重试会重复） |
| 复用长连接，收到请求就断开、不处理 | `awaiting_response` / `reset` | 0（和上一行的 phase、reason 完全一样，所以分不清） |

## 5. 令牌从路径移到请求头（只评估）

现在令牌在路径里，出现在 Codex 报错的 `url:`、`config.toml`、CC Switch 数据库、备份、截图和日志。可行做法：`base_url` 改成不含令牌的 `http://127.0.0.1:<端口>/v1`，令牌放进 provider 的 `http_headers`，比如 `x-cli-link-relay-token`。中转已经会去掉 `x-cli-link-*` 请求头，不会转给上游。

动手前要确认：

- 本机 Codex（Desktop 和 CLI）的版本支持 provider `http_headers`。
- CC Switch 编辑、切换渠道时保留 `http_headers`。
- 过渡期中转两种都认；Bridge CLI 生成的配置同步改。
- §2.3 的识别改成「端口 + 请求头令牌」。

`/snapshot`、`/stop` 这些 Bridge 内部接口不经过 Codex，可以继续用路径令牌。

收益只是报错和地址里不再出现令牌；令牌仍明文存在 `config.toml` 和 CC Switch 里，本机安全性没有本质变化。建议单独立项。

## 6. 后续批次：B 窗口互联、C 自动标题（只列能力和风险）

### B：CLI Link 窗口和面板外的 CC 窗口互相看得见

- 现状：CLI Link 给每个窗口独立的 `CLAUDE_CONFIG_DIR`。`src/claude-history.mjs` 的 `createSharedLink` 只把 `projects` 接到共享位置，`sessions` 没接，所以 ListAgents 里互相看不到。
- 能力：每个窗口可选把 `sessions` 也接到 `~/.claude/sessions`。交互窗口默认开，Bridge 任务 worker 默认关，只能在窗口没运行时切换，给前端一个开关字段。
- 风险：
  - 接上后所有 CC 窗口能互相发消息。worker 默认关，就是为了不让别的窗口往无人值守的任务里塞指令。
  - Windows 上是 junction。归档、删除窗口目录时只能删联接本身，不能删到真正的 `sessions` 内容。这段删除逻辑属于主控正在改的 `src/terminals.mjs` 会话管理段，要一起改。
  - 窗口目录里已经有真实 `sessions` 目录或手建的联接时，切换前要先处理，不能丢运行状态。前端窗口现在有一个手建的联接用于验证，正式方案落地后撤掉。
  - `sessions` 的格式是 CC 内部的，升级可能变。

### C：CLI Link 新建窗口按内容自动起标题

- 现状：不填标题时默认「Claude Code · 渠道名」/「Codex CLI · 渠道名」，每次启动都带 `--name <标题>`，把标题锁死，CC 没法按内容起名。
- 能力：默认标题不传 `--name`，也不覆盖终端标签标题。面板显示顺序：custom-title、ai-title、默认标题。手动改名仍写 custom-title。返回标题和来源（`custom` / `ai` / `default`）。
- 风险：
  - 不能把自动标题当用户标题存回去，否则下次启动又带 `--name` 锁死。
  - 已经有 custom-title 的老窗口能不能回到自动标题要实测，可能只对新窗口有效。
  - custom-title、ai-title 都是 CC 内部记录，可能变。现在 `src/claude-history.mjs` 的 `sessionMetadataFromFile` 只认 custom-title，而且只取文件最后 30 行里的；ai-title 还没读，它的记录格式也还没核对。
  - Codex CLI 会不会按内容起名、存在哪，还没查。
  - 要改 `src/terminals.mjs` 的启动参数和标题显示，和主控的会话管理段相邻，需要先协调。

## 7. 未验证

- 真实 CC Switch、`config.toml`、Clash、release 都没碰；所有写路径只在测试夹具和临时副本上跑。
- Desktop 里 Codex 对 502/504 自己重试几次、响应头前有没有自己的超时。
- 中转 504 在 Desktop 里的报错格式是按观察到的 502 格式推的，没有真实超时实测；格式不同时标记匹配不上，按 `other` 算（§1.7）。
- Codex 对中转 502/504 报成哪种结构化错误，因而 Bridge CLI 恢复会不会自动继续、等多久（§1.7）。
- CC Switch 开着时外部改数据库或 `config.toml` 的反应；已开的 Desktop 会话何时用新地址。
- CC Switch 切渠道时把 `config.toml` 写回数据库（§2.9 第 6 条）只是之前观察到的，没读源码，`partial` 之后它实际怎么处理没实测。
- 私有存储回归使用合成 SQLite/配置/URL。Windows 临时夹具验证受保护 DACL 和真实 restricted-token 文件读取：广泛可读父目录中的公开夹具可读，私有空文件（写入敏感字节前）、数据库副本、配置副本和 route-state 均拒绝读取；不读取真实凭据或改真实共享根 ACL。POSIX 回归需在对应主机运行；管理员及并发恶意祖先路径替换不在该夹具保证范围。
- `dns_failed`、`unreachable`、`tls_failed` 没有专门的测试；测过的是 `refused`、`reset`（含 TLS 握手中断、响应中途正常关闭和 RST）、`timeout`、`unknown`。
- 10-27 那次 408 的来源。
