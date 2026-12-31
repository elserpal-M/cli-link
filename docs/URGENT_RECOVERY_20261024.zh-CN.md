# 2026-10-24 紧急会话恢复修复

### 普通 Codex CLI 断流后换会话

原生回合以 `stream disconnected before completion: Upstream request failed` 结束，原任务仍在进行时，在该窗口菜单选择“接续失败的任务…”。核对任务和领取次数，在原 CLI 输入 `/quit` 正常退出。等面板看到退出后，点击“用新会话接续任务”。新会话先读取 `cli_link_read_session_handoff`，沿用检查点、领取次数和原结果收件人。回合、任务或进程归属变化后，需要重新查看当前窗口。

本地面板 `GET /api/terminals/<id>/failed-task?project=<project>` 返回 `exit_required` 或 `ready` 和准确的 `failedTask`。正常退出后，用现行终端 revision 向受认证的 `POST /api/terminals/<id>/open` 传 `allowNewSession: true`、此前核对的 `failedTask` 及唯一的 `requestId`。送达不确定时用原请求查重。此入口只读取原窗失败状态，启动由操作者选择；现有自动守护规则继续按原设置运行。

本批交付 CLI Link 守护与启动修复；UI 设计和 Desktop 自动新建聊天不在本批范围。

2026-10-26 兼容续行补充：已实际接入运行中兼容路由的 Desktop/受管 Codex CLI，区域资源或密文错误会由守护在原对话自动继续一次。后继仍出现同类错误则停止自动发送并显示原因。未接入的 Desktop 提示检查渠道；未接入的 CLI 按原新会话选项处理，已接入但服务不可用时等待。关闭面板网页或暂停诊断记录不关闭后台兼容服务；新 Desktop 对话仍需单独开启会话守护。

2026-10-26 恢复节奏更新：明确 high demand 的失败改为检测、复核后当轮发送“继续”，取消 1–3 秒随机等待；旧的待执行等待计划同样立即接续。运行中、同回合重复、未知送达、任务归属、人工停止及额度/鉴权边界保持。实际安装与运行版本另记，不能仅凭源码改动认为所有常驻进程均已加载。

2026-10-25 真实重开验收补充：显式换新会话会在清除旧会话 ID 前保存其实际模型、推理档位和权限，避免旧隔离配置中的渠道默认值覆盖选择。启动接口在保存接续计划后失败、且尚无 runner 领取时，可以用原请求 ID 续办超过 30 秒的待启动记录；保留同一新 run、原领取和历史，仅刷新本次启动期限。已确认启动、已有 runner 或原任务变化时不重复启动；runner 的原子领取阻止同一 run 执行两次。

2026-10-25 Desktop 兼容修复：识别可信启动环境的 `CODEX_APP_RUNTIME_CLI_PATH`，并保留旧 `CODEX_CLI_PATH` / `CODEX_BIN` 回退。此前新版 Desktop 可成功开启守护，但勾选 Goal 恢复时缺少运行路径，会以 `desktop_goal_unavailable` 阻止投递。本地连接刷新保留原设置和回执；不接受浏览器请求传入运行路径。

2026-10-25 接续补充：旧 runner 已确认退出后，显式以 `allowNewSession=true` 重开原 Codex 窗口，可将其仍在进行的原任务接到新版 runner。保留 terminal/agent、工作区、渠道、权限、Desktop 绑定、attempt/maxAttempts、检查点和原开始时间；新 run/PID 单独记录并保留旧运行身份。启动前验证原历史可读，新 CLI 纳入交接前不能更新任务；原进程仍活、身份不明或领取已变化时拒绝转移。此操作不关闭运行中的窗口，不增加尝试预算，也不把普通重新聚焦当作接续。

- 受管 Codex 启动时精确信任 CLI Link 自己的生命周期 hooks，保留其他 hooks 的审核。
- 三种明确的未完成响应断流、明确 token 限流，以及 `Upstream rejected the request as invalid` 自动继续；同一失败回合只投递一次，送达不确定时不重复发送。
- `Upstream rejected the request as invalid` 是普通重试；Azure 不同资源、`invalid_encrypted_content`、加密内容无法验证/解密在兼容路由可用时优先原对话续行，未接入的受管 CLI 保留全新会话处理。认证、额度和人工停止仍保持原边界。
- 新守护默认每秒检查，可保存 1 秒间隔。Desktop 发现可恢复错误时不再额外等首个间隔；失联的旧聊天不会串行阻塞其他聊天。CLI 保留完成事件触发，实际发送仍需要本地身份和状态核验。
- Desktop 的“同时恢复 Goal”默认开启且可取消；不创建新 Goal，不重置原目标、预算或计数。结果唤醒与会话守护是不同开关。
- CLI 自动换会话保持原任务 attempt、工作区、渠道、模型、权限和 Desktop 绑定，确认旧 child 退出后才启动新 child。每个连续故障阶段最多两次换会话，失败和未知送达保留。
- 启动提示仅提供接续入口。默认交接限制历史摘录与任务摘要长度，保留最初约束、最近进度及全部旧会话索引；有截断时须按 sourceSessionId 分页或读取完整任务。旧历史文件和工作树不被截断、替换或删除。

旧运行器需重新启动后才具备新启动和自动换会话逻辑。源码测试、安装核验及真实恢复观察分别记录；测试通过不代表提供方不会继续报错。
