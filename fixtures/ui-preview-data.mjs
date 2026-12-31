// Fictional, memory-only data for the real dashboard. No filesystem, process,
// account or channel service is reachable from this fixture.
export function createPreviewState(now = Date.now(), { largeChannelCatalog = false, workReview = false } = {}) {
  const ago = minutes => new Date(now - minutes * 60000).toISOString();
  const project = "default";
  const channels = [
    { id: "demo-codex-main", agentType: "codex", name: "东京 A", model: "gpt-6-astra", host: "tokyo.example.invalid", isCurrent: true },
    { id: "demo-codex-backup", agentType: "codex", name: "香港 B", model: "gpt-6-astra", host: "hongkong.example.invalid" },
    { id: "demo-codex-local", agentType: "codex", name: "本地网关", model: "gpt-6-astra", host: "local.example.invalid" },
    { id: "demo-claude-main", agentType: "claude", name: "日常", model: "claude-sonnet-4-5", host: "primary.example.invalid", isCurrent: true },
    { id: "demo-claude-backup", agentType: "claude", name: "长任务", model: "claude-opus-4-1", host: "research.example.invalid" },
    { id: "demo-agy-main", agentType: "antigravity", name: "日常", model: "Gemini 4 Neon (High)", host: "gemini.example.invalid", isCurrent: true },
    { id: "ccs-routing:codex", agentType: "codex", name: "CCS", model: "gpt-6-astra", host: "127.0.0.1:15721", source: "ccs-routing", available: true },
    { id: "ccs-routing:claude", agentType: "claude", name: "CCS", model: null, host: "127.0.0.1:15721", source: "ccs-routing", available: false },
    { id: "ccs-routing:antigravity", agentType: "antigravity", name: "CCS", model: "gemini-4-neon@high", protocol: "gemini", host: "127.0.0.1:15721", source: "ccs-routing", available: true },
  ];
  if (largeChannelCatalog) {
    const names = ["日常", "设计", "长任务", "研究", "东京", "香港", "本地", "协作", "开发", "审查", "文档", "测试", "北区", "南区", "东区", "西区"];
    for (const agentType of ["codex", "claude"]) for (const [index, name] of names.entries()) {
      channels.push({ id: `demo-${agentType}-extra-${index}`, agentType, name: `${name}渠道`, host: "demo.example.invalid", model: agentType === "codex" ? "gpt-6-astra" : "claude-sonnet-4-5" });
    }
  }
  const samples = [
    ["codex", "窗口列表与键盘操作", "CLI Link/interface", "working", 0, 0, false],
    ["codex", "修复中文搜索：空格、标点与历史会话范围", "Kelivo/desktop", "idle", 0, 3, false],
    ["codex", "客户端启动失败后的恢复与重试边界", "CLI Link/recovery", "needs_input", 1, 8, false],
    ["codex", "整理 README 与 Windows 安装说明", "CLI Link/docs", "exited", 0, 24, false],
    ["codex", "会话归档与批量整理的交互细节", "Kelivo/client", "error", 1, 36, false],
    ["codex", "WebSocket reconnect · 弱网下的连接恢复、消息去重与状态同步", "Sandbox/network", "working", 2, 48, false],
    ["codex", "Sidebar spacing & typography review", "CLI Link/interface", "exited", 0, 78, false],
    ["codex", "API compatibility · 旧版本适配记录", "Kelivo/api", "exited", 1, 1440, true],
    ["claude", "阅读代码，梳理项目的启动流程", "CLI Link/startup", "working", 3, 1, false],
    ["claude", "导出 Markdown：中文文件名与图片引用", "Kelivo/export", "needs_input", 4, 14, false],
    ["claude", "补齐会话搜索的边界用例", "Kelivo/search", "idle", 3, 31, false],
    ["claude", "TypeScript SDK · 文档与示例", "SDK/examples", "exited", 4, 120, false],
    ["claude", "一次关于项目结构的讨论", "CLI Link/docs", "exited", 3, 2880, true],
    ["antigravity", "检查界面布局与浅深色可读性", "CLI Link/interface", "idle", 5, 4, false],
  ];
  const terminals = samples.map(([agentType, title, folder, phase, channelIndex, minutes, archived], index) => {
    const id = `demo-window-${index + 1}`;
    const channel = channels[channelIndex];
    return {
      id, project, title, agentType, agentId: `demo-agent-${index + 1}`, nativeSessionId: `demo-chat-${index + 1}`, runId: `demo-run-${index + 1}`,
      kind: "interactive", revision: 1, cwd: `D:/Projects/${folder}`, titleSource: "manual", model: channel.model,
      selectedChannelId: channel.id, channel: { ...channel }, recordedChannel: { ...channel },
      channelMode: [0, 8].includes(index) ? "shared-fallback" : "fixed",
      status: phase === "exited" ? "exited" : "running", observation: { state: phase === "exited" ? "exited" : "running" },
      activity: phase === "exited" ? null : { phase, event: phase === "needs_input" ? "PermissionRequest" : "Turn", updatedAt: phase === "working" ? ago(0) : ago(minutes), tool: "", ...(phase === "error" ? { failure: { recovery: "transient", error: "provider_error" } } : {}) },
      lastUsedAt: ago(minutes), createdAt: ago(2880), session: { state: archived ? "archived" : "saved", version: `demo-version-${index + 1}` },
      canOpen: !archived, canManageSession: agentType !== "antigravity", canConfigure: phase === "exited", canHotSwitch: agentType !== "antigravity" && phase !== "exited" && !archived,
      canAutoReceive: agentType !== "antigravity", autoReceive: agentType !== "antigravity", canRecover: true, recover: index % 3 !== 1,
      canConfigureCompaction: true, canHotConfigureCompaction: phase !== "exited" && !archived,
      autoCompactTokens: 200000, canCaptureDiagnostics: true, channelDiagnostics: false,
      effort: "high", sandbox: agentType === "codex" ? "workspace-write" : null, approvalPolicy: agentType === "codex" ? "on-request" : null, permissionMode: agentType !== "codex" ? "default" : null,
      nativeContact: { state: "disabled", enabled: false, version: "demo-contact-1", canConfigure: false },
      relatedWork: [], desktopSources: [], settingsSource: "native_preferences",
      recoverySettings: { settingsSource: index % 3 === 0 ? "custom" : "default", intervalSeconds: 45, maxMinutes: 15, restartOnResourceMismatch: true },
    };
  });
  const agents = terminals.map(window => ({ agentId: window.agentId, project, agentType: window.agentType, displayName: window.title,
    runtime: "external", effectiveStatus: "available", quality: "normal", model: window.model, channel: window.channel, lastSeenAt: ago(0) }));
  const desktopSamples = [
    ["窗口层级与交互细节", "running"],
    ["Kelivo · 会话历史、收藏与记忆之间的整理方案", "watching"],
    ["桌面启动失败：先定位实际进程，再检查恢复入口", "waiting_for_user"],
    ["Memory capture · 持久化与回放边界", "waiting_for_retry"],
    ["从一段长中文对话里提取稳定偏好，同时保留上下文与原始证据", "watching"],
    ["Windows keyboard & focus review", "unavailable"],
    ["安装包与发布说明", "watching"],
    ["对话记录整理", "running"],
    ["核对附件路径与目录结构", "watching"],
    ["中文标题换行和搜索结果的显示", "watching"],
    ["更新之后的窗口状态", "watching"],
    ["归档前的最后一次校对", "watching"],
  ];
  const desktopWake = desktopSamples.map(([title, phase], index) => {
    const agentId = `demo-desktop-${index + 1}`;
    agents.push({ agentId, project, agentType: "codex", runtime: "desktop", displayName: title, model: "gpt-6-astra",
      effectiveStatus: "available", quality: "normal", lastSeenAt: ago(0), channel: { name: "Desktop" } });
    return { project, agentId, threadId: `demo-thread-${index + 1}`, threadTitle: title, revision: 1, enabled: true, archived: false,
      state: "ready", capabilities: { messageWake: true },
      lastUsedAt: ago(index * 32 + 2), threadUpdatedAt: ago(index * 32 + 2),
      recovery: { enabled: index !== 4, state: phase, checkedAt: ago(0), revision: 1,
        settingsSource: index < 5 ? "custom" : "default", intervalSeconds: 180, maxMinutes: 30, resumeGoal: false } };
  });
  const tasks = [0, 2, 3, 8, 9].map((index, i) => {
    const window = terminals[index];
    const status = ["in_progress", "blocked", "completed", "in_progress", "blocked"][i];
    return { id: `demo-task-${i + 1}`, project, workflowId: `demo-task-${i + 1}`,
      title: i === 0 ? "检查列表筛选与键盘焦点" : i === 3 ? "梳理 Windows 启动与渠道加载流程" : window.title, kind: "implementation",
      status, assignedAgentId: window.agentId, targetAgentId: window.agentId,
      replyToAgentId: "demo-desktop-1", goal: "完成窗口管理的交互与验证，让多个会话的状态和下一步操作清晰可见。",
      summary: i === 2 ? "已整理说明文档，补齐 Windows 使用示例。" : null, nextAction: i === 1 ? "确认项目目录后继续。" : null,
      needsInput: false, revision: 2, attempts: 1, maxAttempts: 1, requireCrossReview: false, createdAt: ago(90), updatedAt: ago(i * 8),
      run: { terminalId: window.id, runId: window.runId }, execution: { agentId: window.agentId, agentType: window.agentType, runtime: "external", model: window.model, attempt: 1 },
      executionObservation: { state: status === "in_progress" ? "running" : "interrupted" }, instructions: [], checks: [], resultHistory: [], reviewAttempts: [],
      progress: status === "in_progress" ? { schemaVersion: 1, startedAt: ago(25), updatedAt: ago(0),
        stage: i === 0 ? "verifying" : "tool_use", elapsedMs: 1500000, assistantMessages: 4, toolCalls: 7, resultSeen: false, events: [] } : null,
    };
  });
  tasks[1].parentTaskId = tasks[0].id;
  const packets = [];
  if (workReview) {
    Object.assign(tasks[2], { title: "补齐 Windows 安装与首次使用说明", cwd: "D:/Projects/CLI Link",
      summary: "补齐安装、首次开窗和升级回退说明，交付 README.md 与 docs/windows.md。",
      verification: "文档中的相对链接检查通过；首次使用步骤已逐项核对。真实新电脑安装仍未验证。",
      nextAction: "发布前在一台新电脑完成首次安装验收。", lastPacketId: "demo-delivery-docs",
      baseCommit: "1111111111111111111111111111111111111111",
      resultHistory: [{ summary: "初稿：安装和启动说明。", verification: "相对链接检查通过。",
        createdAt: ago(1440), packetId: "demo-first-draft", superseded: true }] });
    packets.push({ id: "demo-delivery-docs", project, kind: "implementation_result", title: tasks[2].title,
      summary: tasks[2].summary, verification: tasks[2].verification, createdAt: tasks[2].updatedAt, taskId: tasks[2].id,
      candidateCommit: "2222222222222222222222222222222222222222",
      baseCommit: tasks[2].baseCommit, execution: tasks[2].execution,
      body: "交付文件\nREADME.md — 安装、启动与首次开窗。\ndocs/windows.md — 升级与回退步骤。\n\n验证\n相对链接检查通过；首次使用步骤已逐项核对。\n\n未完成\n真实新电脑安装验收。以上均为预览示例。" });
    tasks.push({ ...structuredClone(tasks[2]), id: "demo-search-fix", workflowId: "demo-search-fix", title: "修复中文搜索中的空格与标点",
      summary: "统一搜索词的空格与标点处理，旧会话标题也能正常匹配。",
      verification: "12 个相关用例通过，覆盖连续空格、中文标点和无匹配结果。", nextAction: null,
      lastPacketId: null, baseCommit: null, updatedAt: ago(180), createdAt: ago(300), resultHistory: [] });
    tasks.push({ ...structuredClone(tasks[2]), id: "demo-missing-evidence", workflowId: "demo-missing-evidence", title: "整理快捷键与操作说明",
      summary: "已整理常用快捷键，更新操作说明。", verification: null, nextAction: null,
      lastPacketId: null, baseCommit: null, updatedAt: ago(2880), createdAt: ago(3000), resultHistory: [] });
    // This one task has two recorded deliveries. Other task rows are independent.
    const firstExecution = { ...tasks[2].execution, attempt: 1, startedAt: ago(1480) };
    const finalExecution = { ...tasks[2].execution, attempt: 2, startedAt: ago(80) };
    Object.assign(tasks[2], { createdAt: ago(1500), attempts: 2, maxAttempts: 2, execution: finalExecution,
      checkpoint: { at: ago(60), attempt: 2, execution: finalExecution, summary: "补上升级回退说明，正在逐项核对文档链接。" },
      resultHistory: [
        { ...tasks[2].resultHistory[0], attempt: 1, execution: firstExecution },
        { attempt: 2, execution: finalExecution, createdAt: tasks[2].updatedAt, packetId: tasks[2].lastPacketId,
          status: "completed", summary: tasks[2].summary, verification: tasks[2].verification },
      ] });
    packets[0].execution = finalExecution;
    // Enough independent reports to review the gallery's density and docked layout.
    for (const [index, [title, summary]] of [
      ["修正渠道规则的保存提示", "保存后立即显示结果，切换窗口时保留当前选择。"],
      ["补齐浅色模式的键盘焦点", "菜单与输入框的焦点轮廓已统一。"],
      ["清理重复的窗口状态读取", "并行页面复用同一份登记，选中窗口仍读取最新设置。"],
      ["完善新窗口的首次配置", "模型、渠道和权限集中确认后再打开窗口。"],
      ["核对升级包与回退入口", "包内文件核对通过，回退步骤和检查清单已补齐。"],
    ].entries()) {
      const window = terminals[index];
      tasks.push({ ...structuredClone(tasks[2]), id: `demo-gallery-${index + 1}`, workflowId: `demo-gallery-${index + 1}`,
        title, summary, assignedAgentId: window.agentId, targetAgentId: window.agentId,
        run: { terminalId: window.id, runId: window.runId },
        execution: { agentId: window.agentId, agentType: window.agentType, runtime: "external", model: window.model, attempt: 1 },
        attempts: 1, maxAttempts: 1, checkpoint: null, resultHistory: [], lastPacketId: null, baseCommit: null,
        verification: "合成预览记录，用于检查布局。", nextAction: null,
        updatedAt: ago(240 + index * 100), createdAt: ago(400 + index * 100) });
    }
  }
  for (const window of terminals) window.relatedWork = tasks.filter(task => task.assignedAgentId === window.agentId)
    .map(({ id, project, title, status, updatedAt }) => ({ id, project, title, status, updatedAt }));
  const sessions = ["CLI Link 的第一轮交互草案", "搜索结果里的中文标点与空白字符", "Claude：导出格式与示例文件", "归档前的长标题与英文混排检查"].map((title, index) => ({
    key: String(index + 1).repeat(64), sessionId: `demo-history-chat-${index + 1}`, title,
    terminalId: `demo-window-${index === 2 ? 12 : 4}`,
    agentType: index === 2 ? "claude" : "codex", cwd: "D:/Projects/CLI Link", origin: "external", state: index === 3 ? "archived" : "saved",
    current: false, canManage: true, version: `history-version-${index}`, bytes: (index + 1) * 6144, updatedAt: ago(1500 + index * 120), windows: [],
  }));
  const recoveryPolicy = { revision: 1, errorRulesSupported: true, defaults: { intervalSeconds: 1, maxMinutes: 0, resumeGoal: true,
    errorRules: { builtin: ["rate_limit", "capacity", "connection", "server", "request", "session", "quota"], custom: [] } },
    fallbackChannelKeys: ["codex:demo-codex-main", "codex:demo-codex-backup", "claude:demo-claude-main", "claude:demo-claude-backup"],
    rules: [{ id: "backup", channelKeys: ["codex:demo-codex-backup"], enabled: true, intervalSeconds: 180, maxMinutes: 30, disableGoal: true }] };
  const appId = "11111111-2222-4333-8444-555555555555";
  const appTask = { ...structuredClone(tasks[2]), id: "demo-app-task", workflowId: "demo-app-task", title: "整理界面方案与待调整细节", targetAgentId: "agy-app-" + appId, assignedAgentId: "agy-app-" + appId,
    run: null, execution: { agentId: "agy-app-" + appId, agentType: "antigravity", runtime: "external", attempt: 1 }, updatedAt: ago(6) };
  tasks.push(appTask);
  agents.push({ agentId: "agy-app-" + appId, project, agentType: "antigravity", runtime: "external", displayName: "界面与交互评审", effectiveStatus: "available", quality: "normal", lastSeenAt: ago(6) });
  const appConnections = [{ project, agentId: "agy-app-" + appId, conversationId: appId, title: "界面与交互评审", revision: 1, enabled: true, deliveryState: "sent", lastSentAt: ago(8), updatedAt: ago(6),
    serviceOnline: true, autoReceive: true, autoWake: true, recover: true, recoverySettings: { settingsSource: "default" },
    effectiveRecovery: { intervalSeconds: 1, maxMinutes: 0 },
    relatedWork: [{ id: appTask.id, project, title: appTask.title, status: appTask.status, updatedAt: appTask.updatedAt }] }];
  return { project, channels, terminals, agents, desktopWake, tasks, packets, sessions, appConnections, operations: {}, recoveryPolicy,
    panel: { revision: 1, work: { sortMode: "recent", order: [], items: {} }, terminals: { sortMode: "recent", order: [], items: {} } },
    catalogRevision: 1, changes: 0 };
}

export function previewRequest(state, input, options = {}) {
  const url = new URL(input, "http://preview.invalid"), path = url.pathname, params = url.searchParams;
  const method = String(options.method || "GET").toUpperCase();
  const body = options.body ? JSON.parse(options.body) : {};
  const now = new Date().toISOString();
  const catalog = () => ({ readOnly: false, revision: state.catalogRevision, channels: state.channels,
    fallbackChannelKeys: state.recoveryPolicy.fallbackChannelKeys,
    selections: { codex: state.channels[0].id, claude: state.channels[3].id, antigravity: state.channels[5].id }, codexQueueAvailable: true, terminalRequestScope: "d".repeat(64) });
  function channelSelection(input, record) {
    const agentType = record?.agentType ?? input.agentType;
    const mode = input.channelMode ?? (input.channelId !== undefined ? "fixed" : record?.channelMode ?? "fixed");
    const channels = state.channels.filter(row => row.agentType === agentType && row.available !== false);
    if (mode === "fixed") return { mode, channel: channels.find(row => row.id === (input.channelId ?? record?.selectedChannelId)) };
    if (mode !== "shared-fallback" || !["codex", "claude"].includes(agentType)) return {};
    const direct = channels.filter(row => row.source !== "ccs-routing");
    const choices = state.recoveryPolicy.fallbackChannelKeys.map(key => direct.find(row => row.agentType + ":" + row.id === key)).filter(Boolean);
    if (!choices.length) return {};
    return { mode, channel: input.channelId !== undefined ? choices.find(row => row.id === input.channelId)
      : direct.find(row => row.id === record?.selectedChannelId) ?? choices[0] };
  }
  const guardRows = () => [
    ...state.terminals.filter(row => row.session.state !== "archived").map(row => ({
      id: (row.agentType === "antigravity" ? "antigravity:" : row.agentType === "claude" ? "claude:" : "codex-cli:") + row.nativeSessionId, sessionId: row.nativeSessionId,
      title: row.title, client: row.agentType === "antigravity" ? "antigravity" : row.agentType === "claude" ? "claude" : "codex-cli", channel: row.channel, enabled: row.recover,
      state: row.recover ? "watching" : "disabled", record: row, settings: row.recoverySettings })),
    ...state.desktopWake.filter(row => !row.archived).map(row => ({ id: "desktop:" + row.threadId, sessionId: row.threadId,
      title: row.threadTitle, client: "codex-desktop", channel: state.channels[0], enabled: row.recovery.enabled,
      state: row.recovery.enabled ? row.recovery.state : "disabled", record: row, settings: row.recovery })),
    ...state.appConnections.filter(row => row.enabled).map(row => ({ id: `antigravity-app:${row.project}:${row.conversationId}`, sessionId: row.conversationId,
      title: row.title, client: "antigravity-app", channel: null, channelSupported: false, enabled: row.recover,
      state: row.recover ? "watching" : "disabled", record: row, settings: row.recoverySettings }))];
  function guardView({ record, settings, ...row }) {
    const { defaults, rules } = state.recoveryPolicy;
    const baseSettings = Object.fromEntries(Object.entries(defaults).map(([key, value]) =>
      [key, settings.settingsSource === "default" ? value : settings[key] ?? value]));
    const channelRule = row.channel ? rules.find(rule => rule.enabled && rule.channelKeys.includes(row.channel.agentType + ":" + row.channel.id)) ?? null : null;
    const effectiveSettings = { ...baseSettings };
    if (channelRule) {
      effectiveSettings.intervalSeconds = Math.max(baseSettings.intervalSeconds, channelRule.intervalSeconds);
      effectiveSettings.maxMinutes = Math.min(baseSettings.maxMinutes || Infinity, channelRule.maxMinutes || Infinity);
      if (!Number.isFinite(effectiveSettings.maxMinutes)) effectiveSettings.maxMinutes = 0;
      effectiveSettings.resumeGoal &&= !channelRule.disableGoal;
      if (channelRule.errorRules) {
        const base = baseSettings.errorRules ?? { builtin: ["rate_limit", "capacity", "connection", "server", "request", "session"], custom: [] };
        effectiveSettings.errorRules = { builtin: base.builtin.filter(key => channelRule.errorRules.builtin.includes(key)),
          custom: base.custom.map(row => ({ ...row, enabled: row.enabled && channelRule.errorRules.custom.some(limit =>
            limit.enabled && limit.text.toLowerCase() === row.text.toLowerCase()) })) };
      }
    }
    return { ...row, project: record.project, canEdit: true, canEnable: true, canDisable: true, revision: record.revision,
      settingsSource: settings.settingsSource, baseSettings, effectiveSettings, channelRule, retryableErrors: settings.retryableErrors ?? [],
      restartOnResourceMismatch: settings.restartOnResourceMismatch };
  }
  const fail = (message, code = "preview_unsupported", status = 400) => ({ status, body: { error: message, errorCode: code, sessionOperationNotApplied: true } });
  const ok = body => ({ status: 200, body: structuredClone(body) });
  if (method === "GET") {
    if (path === "/api/guard-incidents") return ok({ records: [
      { id: "preview-policy-1", client: "codex-cli", windowId: state.terminals[0].id, title: state.terminals[0].title,
        at: now, code: "cyber_policy", channel: { id: "demo-codex-main", name: "东京 A" }, channelSource: "at_failure", reason: null },
      { id: "preview-policy-2", client: "antigravity-app", windowId: state.appConnections[0].conversationId, title: "界面与交互评审",
        at: now, code: "safety_policy", channel: { id: "account-login", name: "账号登录" }, channelSource: "observed", reason: "IMAGE_SAFETY" },
    ].filter(row => (!params.get("client") || params.get("client") === row.client) && (!params.get("windowId") || params.get("windowId") === row.windowId)), dropped: 0, limit: 200 });
    if (path === "/api/session") return ok({ readOnly: false, controlToken: "local-demo-only" });
    if (path === "/api/session-access") return ok(state.access ??= { enabled: false, revision: 0, readOnly: false,
      allowedClients: ["codex-desktop", "codex-cli", "claude", "antigravity-app"], allowedSessionIds: [] });
    if (path === "/api/cli-channels") return ok(catalog());
    if (path === "/api/panel-state") return ok(state.panel);
    if (path === "/api/antigravity-app") return ok({ readOnly: false, connections: state.appConnections,
      connectCommand: "# 本地预览：这里会生成当前安装的接入命令。" });
    if (path === "/api/antigravity-app/diagnostics") {
      const row = state.appConnections.find(item => item.project === params.get("project") && item.conversationId === params.get("conversationId"));
      if (!row) return fail("Unknown App chat");
      const guard = guardView({ record: row, settings: row.recoverySettings });
      return ok({ project: row.project, conversationId: row.conversationId, connected: row.enabled,
        service: { recent: true, checkedAt: now }, native: { state: "available", runState: "RUN_STATE_IDLE", checkedAt: now },
        recovery: { enabled: row.recover, settingsSource: guard.settingsSource, effectiveSettings: guard.effectiveSettings,
          state: row.recovery?.state ?? "watching", code: row.recovery?.code ?? null,
          policyCode: null, firstFailureAt: null, nextAttemptAt: null },
        delivery: { state: "sent", at: row.lastSentAt ?? now, kind: "notification" } });
    }
    if (path === "/api/snapshot") {
      for (const row of state.desktopWake) row.recovery.checkedAt = now;
      for (const row of state.terminals) if (row.activity?.phase === "working") row.activity.updatedAt = now;
      const recent = params.get("taskRange") === "recent", records = params.get("includeTaskText") === "records";
      return ok({ project: state.project, scope: "all", projects: [state.project], observedAt: now, readOnly: false,
        coordinator: { running: false }, agents: state.agents, tasks: state.tasks, desktopWake: state.desktopWake,
        pendingWorkDeletions: [], packets: recent ? [] : state.packets, packetsIncluded: !recent && params.get("includePackets") !== "false",
        recordsIncluded: records, taskRange: recent ? "recent" : "all", recentDays: state.panel.work.recentDays ?? 30,
        taskTextIncluded: params.get("includeTaskText") !== "false", packetLimit: 100 });
    }
    if (path === "/api/terminals") {
      const rows = state.terminals.filter(row => !params.get("client") || params.get("client") === "all" || row.agentType === params.get("client"));
      return ok({ project: state.project, readOnly: false, hasMore: false,
        terminals: params.get("projection") === "activity" ? rows.map(row => Object.fromEntries(["id", "project", "agentId", "agentType", "title",
          "revision", "status", "nativeSessionId", "runId", "kind", "taskId", "autoReceive", "launchTaskId", "createdAt", "updatedAt", "lastUsedAt", "observation", "activity", "desktopSources"]
          .map(key => [key, row[key]]))) : rows });
    }
    if (path === "/api/terminals/connection") return ok({ agentType: params.get("agentType"), configs: {}, instructions: [
      "这是接入已有窗口的演示说明。正式使用时，在原 CLI 会话中连接 CLI Link，然后按面板提供的指令登记窗口。",
      "本预览不生成可执行命令，也不会接入任何真实会话。" ] });
    if (path === "/api/updates") return ok({ readOnly: true, currentVersion: "0.3.65", status: "idle", installation: { supported: false, phase: "source_checkout", canInstall: false } });
    if (path === "/api/recovery-policy") return ok({ ...state.recoveryPolicy, channelsAvailable: true,
      channels: state.channels.filter(row => row.source !== "ccs-routing").map(({ id, agentType, name }) => ({ id, agentType, name, key: agentType + ":" + id,
        fallbackAvailable: ["codex", "claude"].includes(agentType) })) });
    if (path === "/api/recovery-sessions") {
      const client = params.get("client") || "all", term = (params.get("query") || "").toLowerCase();
      const clients = client === "all" ? ["claude", "codex-cli", "codex-desktop", "antigravity-app", "antigravity"] : [client];
      return ok({ readOnly: false, sessions: guardRows().filter(row => clients.includes(row.client) && (row.title.toLowerCase().includes(term) || row.id.toLowerCase().includes(term))).map(guardView),
        sources: clients.map(client => ({ client, available: true })), truncated: false });
    }
    if (path === "/api/task") {
      const task = state.tasks.find(task => task.id === params.get("id"));
      return ok(task ? { ...task, ...(params.get("includeRelatedReports") ? { related: { members: [task], reports: state.packets.filter(packet => packet.taskId === task.id),
        historyIncluded: params.get("includeRelatedReports") === "true" } } : {}) } : {});
    }
    if (path === "/api/packet") return ok(state.packets.find(packet => packet.id === params.get("id")) ?? {});
    if (path === "/api/handoff") {
      const task = state.tasks.find(task => task.id === params.get("id"));
      return ok({ task, continuation: { allowed: true, requiresAdditionalAttempt: false, agents: state.agents }, nextStep: "检查示例目录后继续任务。", instructions: [], code: {}, execution: { observation: { state: "idle" } } });
    }
    if (path === "/api/conversations") {
      const needle = (params.get("query") || "").toLowerCase();
      const rows = state.sessions.filter(row => (!params.get("client") || params.get("client") === "all" || row.agentType === params.get("client"))
        && (!needle || row.title.toLowerCase().includes(needle)) && (!params.get("state") || params.get("state") === "all" || row.state === params.get("state"))
        && (!params.get("origin") || params.get("origin") === "all" || row.origin === params.get("origin"))).map(row => {
          const terminal = state.terminals.find(window => window.id === row.terminalId);
          return { ...row, canManage: ["idle", "exited"].includes(terminal.observation.state),
            windows: [{ terminalId: terminal.id, title: terminal.title, project: terminal.project, agentId: terminal.agentId, current: false, state: terminal.observation.state }],
            target: { key: row.key, sessionId: row.sessionId, version: row.version, terminalId: terminal.id, project: terminal.project, expectedRevision: terminal.revision } };
        });
      return ok({ sessions: rows, total: rows.length, totalAvailable: rows.length, offset: 0, nextOffset: null, readOnly: false, incomplete: false });
    }
    if (path.startsWith("/api/conversations/operations/")) return state.operations[path.split("/").at(-1)] ? ok(state.operations[path.split("/").at(-1)]) : fail("未找到演示记录。");
    if (path.startsWith("/api/conversations/") || /^\/api\/terminals\/[^/]+\/sessions\/[^/]+$/.test(path)) return ok({ nextBefore: null, messages: [
      { role: "user", text: "想让窗口列表更清楚一些：标题有长有短，时间和操作也要容易找到。" },
      { role: "assistant", text: "可以。窗口名和状态放在一起，渠道直接切换，时间与操作保持对齐。目录和模型按需查看；窄窗口会重新排成完整卡片。" },
    ] });
    if (/\/api\/terminals\/[^/]+\/sessions$/.test(path)) {
      const window = state.terminals.find(row => row.id === path.split("/")[3]);
      const sessions = state.sessions.filter(row => row.terminalId === window?.id).map(row => ({ ...row, id: row.sessionId }));
      return ok({ sessions, canManage: ["idle", "exited"].includes(window?.observation.state), readOnly: false, total: sessions.length, nextOffset: null, terminal: window });
    }
    if (path === "/api/channel-routes") return ok({ readOnly: true, routes: [], providers: [], windows: [] });
    if (path.startsWith("/api/channel-diagnostics/desktop")) {
      const serviceId = "10000000-0000-4000-8000-000000000001", channel = { ...state.channels[0], serviceId };
      const threadId = state.desktopWake[0].threadId;
      const service = { serviceId, channel, revision: 1, enabledThreads: [threadId] };
      if (path === "/api/channel-diagnostics/desktop") return ok({ channels: [channel], services: [service],
        windows: guardRows().filter(row => row.client === "codex-desktop" && (!params.get("query") || row.sessionId.includes(params.get("query")))),
        historyAvailable: true, channelsAvailable: true, readOnly: true });
      const records = [
        { at: now, sessionId: threadId, windowAssociation: "request_header", channel, request: { model: channel.model, reasoning: { effort: "high" } },
          result: { http_status: 429, first_byte_ms: 260, elapsed_ms: 280 } },
        { at: now, sessionId: null, windowAssociation: "unconfirmed", channel, request: { model: channel.model }, result: { http_status: 200 } },
      ];
      const selected = params.get("threadId");
      return ok({ ...service, state: "running", enabled: !selected || selected === threadId,
        records: selected ? records.filter(row => row.sessionId === selected) : records, readOnly: true });
    }
    if (/^\/api\/terminals\/[^/]+\/diagnostics$/.test(path)) {
      const row = state.terminals.find(item => item.id === path.split("/")[3]);
      if (!row) return fail("Unknown window");
      const protocol = row.agentType === "claude" ? "messages" : row.agentType === "antigravity" ? "gemini" : "responses";
      return ok({ supported: true, enabled: true, state: "running", records: [{ id: "demo-record", at: now, runId: row.runId,
        windowAssociation: "runner", channel: { ...row.channel, protocol }, method: "POST", endpoint: protocol === "messages" ? "/messages" : protocol === "gemini" ? "/streamGenerateContent" : "/responses",
        request: { model: row.model, ...(protocol === "messages" ? { thinking_budget_tokens: 8000 } : { reasoning_effort: "high" }) },
        result: { http_status: 200, response_model: row.model, response_state: "completed", response_terminal_received: true,
          ...(protocol === "responses" ? { response_first_reasoning_effort: "high", response_final_reasoning_effort: "high" } : { stop_reason: protocol === "messages" ? "end_turn" : "STOP" }) } }] });
    }
    if (path.includes("diagnostics")) return ok({ readOnly: true, records: [], windows: [], sources: [], channels: [], services: [], supported: false });
    return fail("此预览没有该读取项。", "preview_not_found", 404);
  }
  if (method !== "POST") return fail("预览不支持此请求。", "preview_method", 405);
  state.changes++;
  if (path === "/api/session-access") {
    const access = state.access;
    if (!access || access.revision !== body.expectedRevision) return fail("Refresh", "session_access_conflict", 409);
    if (body.allowSessionId !== undefined) {
      const key = body.allowSessionId.toLowerCase().replace("codex://threads/", "codex-desktop:");
      if (!/^(codex-desktop|codex-cli|claude|antigravity-app):[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key))
        return fail("Invalid chat reference", "invalid_session_access_policy", 400);
      if (!access.allowedSessionIds.includes(key)) access.allowedSessionIds.push(key);
    }
    if (body.revokeSessionId) access.allowedSessionIds = access.allowedSessionIds.filter(id => id !== body.revokeSessionId);
    if (body.enabled !== undefined) access.enabled = body.enabled;
    if (body.allowedClients) access.allowedClients = body.allowedClients;
    access.revision++;
    return ok(access);
  }
  if (path === "/api/panel-state") {
    const scope = state.panel[body.scope];
    if (!scope) return fail("没有这个示例列表。");
    if (body.action === "order") { scope.sortMode = "manual"; scope.order = body.order; }
    if (body.action === "recent") scope.sortMode = "recent";
    if (body.action === "range") scope.recentDays = body.days;
    if (["touch", "archive"].includes(body.action)) scope.items[body.key] = { ...scope.items[body.key], ...(body.action === "archive" ? { archived: body.archived } : { lastUsedAt: now }) };
    state.panel.revision++;
    return ok(state.panel);
  }
  if (path === "/api/directories/pick") return ok({ path: "D:/Projects/CLI Link", cancelled: false });
  if (path === "/api/terminals") {
    const source = state.terminals.find(row => row.agentType === body.agentType);
    const { channel, mode } = channelSelection(body);
    if (!source || !channel) return fail("请选择示例客户端和渠道。", "invalid_terminal_request");
    const index = state.terminals.length + 1;
    const terminal = { ...structuredClone(source), ...body, id: `demo-window-${index}`, agentId: `demo-agent-${index}`, nativeSessionId: `demo-chat-${index}`,
      runId: `demo-run-${index}`, title: body.title || "新的 CLI 会话", revision: 1, status: "created", lastUsedAt: now,
      observation: { state: "idle" }, activity: null, channel, channelMode: mode, selectedChannelId: channel.id, model: body.model || channel.model,
      session: { state: "saved", version: `demo-version-${index}` }, canOpen: true, canConfigure: true, canHotSwitch: false };
    terminal.recoverySettings = { settingsSource: "default", restartOnResourceMismatch: true };
    state.terminals.unshift(terminal);
    return ok({ action: "created", terminal });
  }
  if (path === "/api/antigravity-app/configure") {
    const row = state.appConnections.find(row => row.project === body.project && row.conversationId === body.conversationId);
    if (!row || row.revision !== body.expectedRevision) return fail("连接已有变化。", "antigravity_connection_revision_conflict", 409);
    for (const key of ["autoReceive", "autoWake", "recover"]) if (body[key] !== undefined) row[key] = body[key];
    row.recoverySettings = body.settingsSource === "default" ? { settingsSource: "default" }
      : { settingsSource: "custom", intervalSeconds: body.intervalSeconds, maxMinutes: body.maxMinutes };
    row.effectiveRecovery = body.settingsSource === "default" ? state.recoveryPolicy.defaults : row.recoverySettings;
    row.revision++; row.updatedAt = now; return ok(row);
  }
  if (path === "/api/antigravity-app/disconnect") {
    const row = state.appConnections.find(row => row.project === body.project && row.conversationId === body.conversationId);
    if (!row || row.revision !== body.expectedRevision) return fail("连接已有变化。", "antigravity_connection_revision_conflict", 409);
    row.enabled = false; row.revision++; row.updatedAt = now;
    return ok(row);
  }
  const match = /^\/api\/terminals\/([^/]+)\/(configure|open|session|native-contact)$/.exec(path);
  if (match) {
    const terminal = state.terminals.find(row => row.id === match[1]);
    if (!terminal) return fail("未找到示例窗口。", "terminal_not_found");
    if (body.expectedRevision != null && body.expectedRevision !== terminal.revision) return fail("请刷新示例窗口。", "terminal_revision_conflict", 409);
    let action;
    if (match[2] === "configure") {
      if (body.applyToRunning && Object.hasOwn(body, "autoCompactTokens")) {
        terminal.autoCompactTokens = body.autoCompactTokens;
        terminal.compactionChange = { state: "queued", value: body.autoCompactTokens };
        terminal.revision++;
        return ok({ action: "compaction_change_requested", terminal });
      }
      const { channel, mode } = channelSelection(body, terminal);
      if (!channel || channel.agentType !== terminal.agentType) return fail("请选择兼容的示例渠道。", "channel_not_found");
      Object.assign(terminal, { selectedChannelId: channel.id, channel, channelMode: mode }, ...["title", "recover", "effort", "model"].filter(key => key in body).map(key => ({ [key]: body[key] })));
      action = terminal.canHotSwitch ? "channel_reload_requested" : "configured";
    } else if (match[2] === "session") {
      if (!["archive", "restore"].includes(body.action)) return fail("本预览保留示例历史，可演示归档与还原。", "invalid_session");
      const history = state.sessions.find(row => row.sessionId === body.sessionId && row.terminalId === terminal.id);
      const session = history || terminal.session;
      session.state = body.action === "archive" ? "archived" : "saved";
      session.version += "-next";
      if (!history) terminal.canOpen = body.action !== "archive";
      action = body.action === "archive" ? "session_archived" : "session_restored";
    } else if (match[2] === "native-contact") {
      terminal.nativeContact = { ...terminal.nativeContact, state: body.enabled ? "shared" : "disabled", enabled: body.enabled };
      action = body.enabled ? "native_contact_enabled" : "native_contact_disabled";
    } else {
      action = terminal.observation.state === "running" ? "focused" : "launched";
      terminal.observation.state = "running"; terminal.status = "running";
      terminal.activity = { phase: "idle", event: "Turn", updatedAt: now }; terminal.lastUsedAt = now;
    }
    terminal.revision++;
    return ok({ action, terminal });
  }
  if (path === "/api/recovery-policy") {
    const policy = state.recoveryPolicy;
    if (body.expectedRevision !== policy.revision) return fail("示例设置已变化", "recovery_policy_conflict", 409);
    if (body.defaults) policy.defaults = body.defaults;
    if (body.rules) policy.rules = body.rules;
    if (body.fallbackChannelKeys) { policy.fallbackChannelKeys = body.fallbackChannelKeys; state.catalogRevision++; }
    policy.revision++;
    return ok(policy);
  }
  if (path === "/api/recovery-sessions") {
    if (!Array.isArray(body.sessionIds) || !body.sessionIds.length || body.sessionIds.length > 20) return fail("无效的示例窗口选择");
    const rows = guardRows();
    const results = body.sessionIds.map(id => {
      const row = rows.find(item => item.id === id);
      if (!row || row.record.revision !== body.expectedRevisions?.[id]) return { id, ok: false, code: "revision_conflict" };
      if (typeof body.enabled === "boolean") {
        if (row.client === "codex-desktop") row.settings.enabled = body.enabled;
        else row.record.recover = body.enabled;
      }
      for (const key of ["settingsSource", "intervalSeconds", "maxMinutes", "resumeGoal", "errorRules", "retryableErrors", "restartOnResourceMismatch"]) {
        if (key in body) row.settings[key] = body[key];
      }
      if (body.settingsSource === "default") { delete row.settings.errorRules; delete row.settings.retryableErrors; }
      return { id, ok: true, revision: ++row.record.revision, enabled: body.enabled ?? row.enabled };
    });
    return ok({ results });
  }
  if (["/api/desktop-wake", "/api/desktop-recovery", "/api/desktop-archive"].includes(path)) {
    const row = state.desktopWake.find(row => row.agentId === body.agentId || row.threadId === body.threadId);
    if (!row) return fail("未找到示例 Desktop 会话。");
    if (path.endsWith("archive")) { row.archived = body.archived; row.enabled = false; row.recovery.enabled = false; }
    else if (path.endsWith("recovery")) row.recovery.enabled = body.enabled;
    else row.enabled = body.enabled;
    row.revision++;
    return ok({ ...row, binding: row, action: "saved", ok: true });
  }
  if (path === "/api/conversations") {
    if (state.operations[body.requestId]) return ok(state.operations[body.requestId]);
    const items = (body.targets || []).map(target => {
      const row = state.sessions.find(row => row.key === target.key);
      const result = { key: target.key, sessionId: target.sessionId };
      if (!row || body.action === "delete") return { ...result, state: "failed", code: "preview_unsupported" };
      if (row.version !== target.version) return { ...result, state: "failed", code: "session_conflict" };
      row.state = body.action === "restore" ? "saved" : "archived"; row.version += "-next";
      return { ...result, state: "completed" };
    });
    const report = { requestId: body.requestId, action: body.action, items };
    state.operations[body.requestId] = report;
    return ok(report);
  }
  return fail("本地演示：此操作未执行。可体验新建、切换渠道、显示窗口、归档和守护。", "invalid_local_control_request");
}
